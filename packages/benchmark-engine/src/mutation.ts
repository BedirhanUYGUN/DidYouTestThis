import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isSourceFile, walkFiles } from '../../discovery/src/index.ts';
import { runTestCommandInSandbox } from '../../sandbox-runner/src/index.ts';
import type { IsolationMode } from '../../sandbox-runner/src/index.ts';

export interface MutantCandidate {
  id: string;
  file: string;
  line: number;
  operator: string;
  original_line: string;
  mutated_line: string;
}

export interface MutationReport {
  mutants_total: number;
  mutants_killed: number;
  mutants_survived: number;
  mutation_score_pct: number;
  duration_ms: number;
  surviving_mutants: MutantCandidate[];
}

const MUTATION_OPERATORS: Array<{ name: string; regex: RegExp; replace: string }> = [
  { name: 'rel_gte_to_gt', regex: />=/, replace: '>' },
  { name: 'rel_lte_to_lt', regex: /<=/, replace: '<' },
  { name: 'eq_strict_flip', regex: /===/, replace: '!==' },
  { name: 'neq_strict_flip', regex: /!==/, replace: '===' },
  { name: 'bool_true_to_false', regex: /\breturn\s+true\b/, replace: 'return false' },
  { name: 'bool_false_to_true', regex: /\breturn\s+false\b/, replace: 'return true' },
  { name: 'py_bool_true_to_false', regex: /\breturn\s+True\b/, replace: 'return False' },
  { name: 'py_bool_false_to_true', regex: /\breturn\s+False\b/, replace: 'return True' },
  { name: 'logical_and_to_or', regex: /&&/, replace: '||' },
];

export function generateMutantCandidates(rootDir: string, maxMutants = 20): MutantCandidate[] {
  const srcFiles = walkFiles(rootDir).filter(
    (f) => isSourceFile(f) && /\.(ts|js|mjs|cjs|py)$/.test(f.toLowerCase())
  );
  const candidates: MutantCandidate[] = [];
  let seq = 1;

  for (const rel of srcFiles) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (candidates.length >= maxMutants) return candidates;
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('#') || trimmed.startsWith('import ')) {
        continue;
      }

      for (const op of MUTATION_OPERATORS) {
        if (op.regex.test(line)) {
          const mutated = line.replace(op.regex, op.replace);
          if (mutated !== line) {
            candidates.push({
              id: `MUT-${String(seq).padStart(3, '0')}`,
              file: rel,
              line: i + 1,
              operator: op.name,
              original_line: trimmed,
              mutated_line: mutated.trim(),
            });
            seq += 1;
            break; // Max 1 mutant per line (Google Petrovic et al. anti-explosion rule!)
          }
        }
      }
    }
  }
  return candidates;
}

function copyTreeForMutation(src: string, dst: string): void {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.dytt') continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyTreeForMutation(s, d);
    else if (entry.isFile()) fs.copyFileSync(s, d);
  }
}

/**
 * Deterministic targeted mutation runner.
 * Copies armDir into a disposable temp workspace, injects 1 mutant at a time,
 * runs the test command, and measures exact killed vs surviving mutants.
 */
export async function runTargetedMutationCheck(params: {
  armDir: string;
  command: string;
  args: string[];
  isolationMode?: IsolationMode;
  maxMutants?: number;
  timeoutPerMutantMs?: number;
}): Promise<MutationReport> {
  const start = Date.now();
  const candidates = generateMutantCandidates(params.armDir, params.maxMutants ?? 15);
  if (candidates.length === 0) {
    return {
      mutants_total: 0,
      mutants_killed: 0,
      mutants_survived: 0,
      mutation_score_pct: 0,
      duration_ms: Date.now() - start,
      surviving_mutants: [],
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-mut-'));
  let killed = 0;
  const surviving: MutantCandidate[] = [];

  try {
    copyTreeForMutation(params.armDir, tmpDir);

    for (const mut of candidates) {
      const targetPath = path.join(tmpDir, mut.file);
      const originalContent = fs.readFileSync(targetPath, 'utf8');
      const lines = originalContent.split(/\r?\n/);
      const idx = mut.line - 1;
      const origLine = lines[idx];
      const op = MUTATION_OPERATORS.find((o) => o.name === mut.operator);
      if (!op || origLine === undefined) continue;

      lines[idx] = origLine.replace(op.regex, op.replace);
      fs.writeFileSync(targetPath, lines.join('\n'), 'utf8');

      try {
        const res = await runTestCommandInSandbox({
          cwd: tmpDir,
          command: params.command,
          args: params.args,
          isolationMode: params.isolationMode ?? 'local-sandbox',
          timeoutMs: params.timeoutPerMutantMs ?? 15_000,
        });
        if (res.exit_code !== 0) {
          killed += 1;
        } else {
          surviving.push(mut);
        }
      } finally {
        // Restore original file before next mutant
        fs.writeFileSync(targetPath, originalContent, 'utf8');
      }
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // ignore Windows cleanup tolerance
    }
  }

  const total = killed + surviving.length;
  const score = total > 0 ? Math.round((killed / total) * 1000) / 10 : 0;

  return {
    mutants_total: total,
    mutants_killed: killed,
    mutants_survived: surviving.length,
    mutation_score_pct: score,
    duration_ms: Date.now() - start,
    surviving_mutants: surviving,
  };
}
