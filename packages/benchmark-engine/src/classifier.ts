import type { BugShowcaseEntry, RoomStore } from '../../core/src/index.ts';
import { runTestCommandInSandbox } from '../../sandbox-runner/src/index.ts';
import type { IsolationMode, SandboxExecResult } from '../../sandbox-runner/src/index.ts';

export type NewTestVerdict =
  | 'ACCEPTED_HARDENING_TEST'
  | 'CONFIRMED_APP_BUG'
  | 'FLAKY_CANDIDATE'
  | 'INFRA_BLOCKED'
  | 'INVALID_GENERATED_TEST';

export interface CandidateSpecTest {
  test_file: string;
  spec_ref: string;
  affected_services: string[];
  expected_behavior: string;
  severity?: 'critical' | 'high' | 'medium';
  command: string;
  args: string[];
}

export interface NewTestClassification {
  test_file: string;
  spec_ref: string;
  verdict: NewTestVerdict;
  runs: number;
  pass_count: number;
  fail_count: number;
  reason: string;
  bug_entry?: BugShowcaseEntry;
}

const SYNTAX_OR_IMPORT_ERROR =
  /(SyntaxError|ERR_MODULE_NOT_FOUND|Cannot find module|ReferenceError|ImportError|ModuleNotFoundError|IndentationError)/;

const ZERO_TESTS_RAN = /((?:#|ℹ)\s*tests\s+0\b|collected\s+0\s+items|no\s+tests?\s+found)/i;

const INFRA_ERROR = /(ECONNREFUSED|ENOTFOUND|DYTT_SANDBOX_TIMEOUT|ENOSPC|EACCES)/;

function extractActualBehavior(res: SandboxExecResult): string {
  const combined = `${res.stderr}\n${res.stdout}`.trim();
  const lines = combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /(AssertionError|Error:|Expected|Actual|✖|FAIL|assert)/i.test(l));
  return (lines.slice(0, 3).join(' | ') || combined.slice(0, 240)).slice(0, 300);
}

/**
 * Meta ACH-style deterministic candidate test gate & Bug Showcase classifier.
 * Runs the candidate spec test N times in isolation:
 * - Consistent pass -> ACCEPTED_HARDENING_TEST
 * - Consistent deterministic assertion failure -> CONFIRMED_APP_BUG (recorded into Bug Showcase!)
 * - Mixed pass/fail -> FLAKY_CANDIDATE
 * - Syntax/import error -> INVALID_GENERATED_TEST
 * - Timeout/infra/egress error -> INFRA_BLOCKED
 */
export async function classifyCandidateSpecTest(params: {
  armBDir: string;
  candidate: CandidateSpecTest;
  store?: RoomStore;
  repeatRuns?: number;
  isolationMode?: IsolationMode;
}): Promise<NewTestClassification> {
  const runs = params.repeatRuns ?? 3;
  const results: SandboxExecResult[] = [];

  for (let i = 0; i < runs; i += 1) {
    const res = await runTestCommandInSandbox({
      cwd: params.armBDir,
      command: params.candidate.command,
      args: params.candidate.args,
      isolationMode: params.isolationMode ?? 'local-sandbox',
      timeoutMs: 30_000,
    });
    results.push(res);
  }

  const passCount = results.filter((r) => r.exit_code === 0).length;
  const failCount = runs - passCount;
  const lastFail = results.find((r) => r.exit_code !== 0);

  if (passCount === runs) {
    const firstOut = `${results[0]?.stdout ?? ''}\n${results[0]?.stderr ?? ''}`;
    if (ZERO_TESTS_RAN.test(firstOut)) {
      return {
        test_file: params.candidate.test_file,
        spec_ref: params.candidate.spec_ref,
        verdict: 'INVALID_GENERATED_TEST',
        runs,
        pass_count: 0,
        fail_count: runs,
        reason: 'Test komutu 0 test yürüttü (dosya adı kalıba uymuyor veya test bloğu boş).',
      };
    }
    return {
      test_file: params.candidate.test_file,
      spec_ref: params.candidate.spec_ref,
      verdict: 'ACCEPTED_HARDENING_TEST',
      runs,
      pass_count: passCount,
      fail_count: 0,
      reason: `${runs}/${runs} tekrarlı koşuda tutarlı biçimde geçti.`,
    };
  }

  if (passCount > 0 && failCount > 0) {
    return {
      test_file: params.candidate.test_file,
      spec_ref: params.candidate.spec_ref,
      verdict: 'FLAKY_CANDIDATE',
      runs,
      pass_count: passCount,
      fail_count: failCount,
      reason: `Kararsız sonuç: ${passCount} geçti, ${failCount} kaldı.`,
    };
  }

  // Consistently failed across all N runs -> distinguish Invalid vs Infra vs Real App Bug!
  const combinedOut = `${lastFail?.stdout ?? ''}\n${lastFail?.stderr ?? ''}`;
  if (SYNTAX_OR_IMPORT_ERROR.test(combinedOut)) {
    return {
      test_file: params.candidate.test_file,
      spec_ref: params.candidate.spec_ref,
      verdict: 'INVALID_GENERATED_TEST',
      runs,
      pass_count: 0,
      fail_count: failCount,
      reason: 'Üretilen testte sözdizimi/import hatası tespit edildi; B kolundan elenmelidir.',
    };
  }

  if (lastFail?.timed_out || INFRA_ERROR.test(combinedOut) || (lastFail?.egress_blocked_signals.length ?? 0) > 0) {
    return {
      test_file: params.candidate.test_file,
      spec_ref: params.candidate.spec_ref,
      verdict: 'INFRA_BLOCKED',
      runs,
      pass_count: 0,
      fail_count: failCount,
      reason: 'Altyapı/zaman aşımı veya engellenen dış ağ isteği nedeniyle ölçülemedi (BEKLET).',
    };
  }

  // Deterministic spec assertion failure -> CONFIRMED_APP_BUG!
  const bugId = `BUG-${params.candidate.spec_ref.replace(/[^A-Za-z0-9]+/g, '-')}`;
  const actualBehavior = lastFail ? extractActualBehavior(lastFail) : 'Assertion failed';
  let bugEntry: BugShowcaseEntry | undefined;

  if (params.store) {
    bugEntry = params.store.recordVerifiedBug('engine', {
      bug_id: bugId,
      severity: params.candidate.severity ?? 'critical',
      spec_ref: params.candidate.spec_ref,
      affected_services: params.candidate.affected_services,
      expected_behavior: params.candidate.expected_behavior,
      actual_behavior: actualBehavior,
      test_file: params.candidate.test_file,
      command: `${params.candidate.command} ${params.candidate.args.join(' ')}`,
      exit_code: lastFail?.exit_code ?? 1,
      evidence_excerpt: combinedOut.slice(0, 1000),
    });
  }

  return {
    test_file: params.candidate.test_file,
    spec_ref: params.candidate.spec_ref,
    verdict: 'CONFIRMED_APP_BUG',
    runs,
    pass_count: 0,
    fail_count: failCount,
    reason: `${runs}/${runs} koşuda tutarlı spec ihlali yakalandı -> Ayrı Bug Vitrini'ne eklendi (${bugId}).`,
    bug_entry: bugEntry,
  };
}
