import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { BrokenDocReference, DriftReport, RepoDiscovery } from './scanner.ts';

const DOMAIN_TLDS = /\.(org|com|io|dev|net|ai|gov|edu|tr|md|txt|db|wal|shm)$/i;

function isDomainOrDocFile(ref: string): boolean {
  return DOMAIN_TLDS.test(ref);
}

function collectCodeIndex(repos: RepoDiscovery[]): {
  filePaths: Set<string>;
  endpoints: Set<string>;
  corpusLower: string;
} {
  const filePaths = new Set<string>();
  const endpoints = new Set<string>();
  const chunks: string[] = [];

  for (const repo of repos) {
    for (const rel of [...repo.source_files, ...repo.test_files, ...repo.contract_files]) {
      filePaths.add(rel.toLowerCase());
      filePaths.add(`${repo.name}/${rel}`.toLowerCase());
      try {
        const text = fs.readFileSync(path.join(repo.root_path, rel), 'utf8');
        chunks.push(text.toLowerCase());

        // Extract Express/Fastify/FastAPI/Flask routes
        const routeRegex =
          /\.(get|post|put|patch|delete)\s*\(\s*['"`](\/[^'"`\s]+)['"`]|@(?:app|router)\.(get|post|put|patch|delete)\s*\(\s*['"`](\/[^'"`\s]+)['"`]/gi;
        let m: RegExpExecArray | null = routeRegex.exec(text);
        while (m) {
          const routePath = (m[2] ?? m[4] ?? '').replace(/\$\{[^}]+\}/g, ':param').toLowerCase();
          if (routePath) endpoints.add(routePath);
          m = routeRegex.exec(text);
        }
      } catch {
        // ignore unreadable file
      }
    }
  }

  return { filePaths, endpoints, corpusLower: chunks.join('\n') };
}

function measureGitStaleness(repo: RepoDiscovery): number | null {
  if (!repo.has_git || repo.spec_files.length === 0) return null;
  try {
    const lastDocHash = execFileSync('git', ['-C', repo.root_path, 'log', '-n', '1', '--format=%H', '--', ...repo.spec_files], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!lastDocHash) return null;
    const countStr = execFileSync('git', ['-C', repo.root_path, 'rev-list', '--count', `${lastDocHash}..HEAD`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const count = Number(countStr);
    return Number.isFinite(count) ? count : null;
  } catch {
    return null;
  }
}

export function measureDocCodeDrift(repos: RepoDiscovery[]): DriftReport {
  const allSpecFiles: Array<{ repo: RepoDiscovery; rel: string }> = [];
  for (const repo of repos) {
    for (const rel of repo.spec_files) {
      allSpecFiles.push({ repo, rel });
    }
  }

  const gitStaleness = repos.map((repo) => ({
    repo: repo.name,
    code_commits_since_last_doc_commit: measureGitStaleness(repo),
  }));

  if (allSpecFiles.length === 0) {
    return {
      spec_status: 'MISSING_SPECS',
      spec_files_scanned: [],
      total_references: 0,
      matched_references: 0,
      broken_references: [],
      drift_ratio_pct: 0,
      git_staleness: gitStaleness,
      gate3_recommendation:
        'Hiç spec/karar dokümanı bulunamadı. LEAD kullanıcıdan doküman klasörünü göstermesini veya sohbet/dosya üzerinden spec oluşturmasını istemelidir (GATE-3).',
    };
  }

  const codeIndex = collectCodeIndex(repos);
  const broken: BrokenDocReference[] = [];
  let totalRefs = 0;
  let matchedRefs = 0;

  for (const { repo, rel } of allSpecFiles) {
    let text = '';
    try {
      text = fs.readFileSync(path.join(repo.root_path, rel), 'utf8');
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];

      // 1. Endpoint references like `POST /api/billing/subscribe` or `GET /auth/login`
      const epRegex = /\b(GET|POST|PUT|PATCH|DELETE)\s+(\/[A-Za-z0-9_/:{}-]+)/g;
      let epMatch: RegExpExecArray | null = epRegex.exec(line);
      while (epMatch) {
        const epPath = epMatch[2].toLowerCase();
        totalRefs += 1;
        if (codeIndex.endpoints.has(epPath) || codeIndex.corpusLower.includes(epPath)) {
          matchedRefs += 1;
        } else {
          broken.push({
            repo: repo.name,
            doc_file: rel,
            line: i + 1,
            reference_kind: 'endpoint',
            reference: `${epMatch[1]} ${epMatch[2]}`,
            reason: 'Dokümandaki endpoint yolu kaynak kodda bulunamadı.',
          });
        }
        epMatch = epRegex.exec(line);
      }

      // 2. Backtick code references: file paths or technical identifiers (snake_case / camelCase / table.col)
      const btRegex = /`([A-Za-z0-9_./:-]{3,80})`/g;
      let btMatch: RegExpExecArray | null = btRegex.exec(line);
      while (btMatch) {
        const ref = btMatch[1];
        const lowerRef = ref.toLowerCase();
        // Skip HTTP methods already checked, URLs, or trivial words
        if (ref.startsWith('http') || ref.startsWith('/')) {
          btMatch = btRegex.exec(line);
          continue;
        }

        const looksLikeFilePath = /\.(ts|tsx|js|jsx|py|sql|prisma|json|ya?ml)$/.test(lowerRef) && ref.includes('/');
        const looksLikeSymbol =
          !looksLikeFilePath &&
          !isDomainOrDocFile(ref) &&
          !ref.includes(' ') &&
          (/^[a-z]+_[a-z0-9_]+$/.test(ref) || /^[a-z]+[A-Z][A-Za-z0-9]+$/.test(ref) || /^[a-z_]+\.[a-z_]+$/.test(ref));

        if (looksLikeFilePath) {
          totalRefs += 1;
          if (codeIndex.filePaths.has(lowerRef)) {
            matchedRefs += 1;
          } else {
            broken.push({
              repo: repo.name,
              doc_file: rel,
              line: i + 1,
              reference_kind: 'file_path',
              reference: ref,
              reason: 'Dokümanda anılan dosya yolu bağlı repolarda bulunamadı.',
            });
          }
        } else if (looksLikeSymbol) {
          totalRefs += 1;
          const tailToken = lowerRef.includes('.') ? lowerRef.split('.').pop() ?? lowerRef : lowerRef;
          if (codeIndex.corpusLower.includes(lowerRef) || codeIndex.corpusLower.includes(tailToken)) {
            matchedRefs += 1;
          } else {
            broken.push({
              repo: repo.name,
              doc_file: rel,
              line: i + 1,
              reference_kind: 'symbol_or_field',
              reference: ref,
              reason: 'Dokümanda anılan teknik alan/sembol kaynak kodda veya şemada bulunamadı.',
            });
          }
        }

        btMatch = btRegex.exec(line);
      }
    }
  }

  const driftRatioPct = totalRefs > 0 ? Math.round(((totalRefs - matchedRefs) / totalRefs) * 1000) / 10 : 0;
  let specStatus: DriftReport['spec_status'] = 'HEALTHY';
  let recommendation = 'Dokümanlar kod yüzeyiyle uyumlu görünüyor; Spec-First akış için GATE-3 onayı alınabilir.';

  if (driftRatioPct >= 25) {
    specStatus = 'HIGH_DRIFT';
    recommendation = `Yüksek Doc–Code Drift (%${driftRatioPct}, ${broken.length} kırık referans). Kullanıcıya güncelleyip güncellemeyeceği veya mevcut spec ile devam onayı verip vermeyeceği sorulmalıdır (GATE-3).`;
  } else if (driftRatioPct > 0 || broken.length > 0) {
    specStatus = 'DRIFT_WARNING';
    recommendation = `Orta düzey Doc–Code Drift (%${driftRatioPct}, ${broken.length} kırık referans). Farklar kullanıcıya raporlanıp GATE-3 onayı alınmalıdır.`;
  }

  return {
    spec_status: specStatus,
    spec_files_scanned: allSpecFiles.map((s) => `${s.repo.name}/${s.rel}`),
    total_references: totalRefs,
    matched_references: matchedRefs,
    broken_references: broken,
    drift_ratio_pct: driftRatioPct,
    git_staleness: gitStaleness,
    gate3_recommendation: recommendation,
  };
}
