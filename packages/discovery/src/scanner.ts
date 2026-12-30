import fs from 'node:fs';
import path from 'node:path';

export interface RepoDiscovery {
  name: string;
  root_path: string;
  languages: string[];
  frameworks: string[];
  test_runners: string[];
  db_orms: string[];
  ci_files: string[];
  contract_files: string[];
  spec_files: string[];
  env_files: string[];
  source_files: string[];
  test_files: string[];
  has_docker_compose: boolean;
  has_git: boolean;
}

export interface PreFlightLeakPoint {
  repo: string;
  file: string;
  line: number;
  boundary_kind: 'http_outbound' | 'database' | 'payment_or_email_sdk' | 'message_broker' | 'filesystem_write';
  evidence: string;
}

export interface PreFlightReport {
  layer1_external_services: string[];
  layer1_live_url_warnings: Array<{ repo: string; file: string; key: string; url_host: string }>;
  layer2_test_isolation_tools: string[];
  layer3_outbound_boundaries: PreFlightLeakPoint[];
  potential_unisolated_leaks: PreFlightLeakPoint[];
  requires_gate2_confirmation: boolean;
}

export interface BrokenDocReference {
  repo: string;
  doc_file: string;
  line: number;
  reference_kind: 'endpoint' | 'file_path' | 'symbol_or_field';
  reference: string;
  reason: string;
}

export interface DriftReport {
  spec_status: 'MISSING_SPECS' | 'HEALTHY' | 'DRIFT_WARNING' | 'HIGH_DRIFT';
  spec_files_scanned: string[];
  total_references: number;
  matched_references: number;
  broken_references: BrokenDocReference[];
  drift_ratio_pct: number;
  git_staleness: Array<{ repo: string; code_commits_since_last_doc_commit: number | null }>;
  gate3_recommendation: string;
}

export interface WorkspaceDiscoveryReport {
  discovered_at: string;
  repos: RepoDiscovery[];
  preflight: PreFlightReport;
  drift: DriftReport;
}

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.venv',
  'venv',
  '__pycache__',
  'dist',
  'build',
  '.next',
  '.turbo',
  '.dytt',
  'coverage',
  '.pytest_cache',
  'target',
  'bin',
]);

export function walkFiles(rootDir: string, maxFiles = 5000): string[] {
  const results: string[] = [];
  const resolvedRoot = path.resolve(rootDir);

  function visit(current: string): void {
    if (results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) return;
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        visit(path.join(current, entry.name));
      } else if (entry.isFile()) {
        const rel = path.relative(resolvedRoot, path.join(current, entry.name)).replace(/\\/g, '/');
        results.push(rel);
      }
    }
  }

  visit(resolvedRoot);
  return results.sort();
}

export function isTestFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  return (
    /(^|\/)(__tests__|tests?|spec|e2e)\//.test(lower) ||
    /\.(test|spec)\.(ts|tsx|js|jsx|mjs|cjs)$/.test(lower) ||
    /(^|\/)test_[^/]+\.py$/.test(lower) ||
    /_test\.py$/.test(lower)
  );
}

export function isSourceFile(relPath: string): boolean {
  if (isTestFile(relPath)) return false;
  return /\.(ts|tsx|js|jsx|mjs|cjs|py|sql|prisma)$/.test(relPath.toLowerCase());
}

export function isSpecOrDocFile(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  if (!lower.endsWith('.md') && !lower.endsWith('.mdx') && !lower.endsWith('.txt')) return false;
  return (
    lower === 'readme.md' ||
    /(^|\/)(docs?|specs?|adr|decisions?|rfc|prd)\//.test(lower) ||
    /(spec|adr|decision|requirements|architecture|prd)/i.test(path.basename(lower))
  );
}

export function discoverRepo(repoPath: string): RepoDiscovery {
  const rootPath = path.resolve(repoPath);
  const name = path.basename(rootPath);
  const files = walkFiles(rootPath);

  const languages = new Set<string>();
  const frameworks = new Set<string>();
  const testRunners = new Set<string>();
  const dbOrms = new Set<string>();
  const ciFiles: string[] = [];
  const contractFiles: string[] = [];
  const specFiles: string[] = [];
  const envFiles: string[] = [];
  const sourceFiles: string[] = [];
  const testFiles: string[] = [];
  let hasDockerCompose = false;

  for (const rel of files) {
    const lower = rel.toLowerCase();
    const base = path.basename(lower);

    if (/\.(ts|tsx)$/.test(lower)) languages.add('typescript');
    else if (/\.(js|jsx|mjs|cjs)$/.test(lower)) languages.add('javascript');
    else if (/\.py$/.test(lower)) languages.add('python');

    if (lower.startsWith('.github/workflows/') && /\.ya?ml$/.test(lower)) ciFiles.push(rel);
    if (base === '.gitlab-ci.yml' || base === 'jenkinsfile') ciFiles.push(rel);

    if (
      /(openapi|swagger|asyncapi).*\.(ya?ml|json)$/.test(lower) ||
      /\.(proto|graphql|gql)$/.test(lower)
    ) {
      contractFiles.push(rel);
    }

    if (isSpecOrDocFile(rel)) specFiles.push(rel);
    if (base === '.env' || base.startsWith('.env.')) envFiles.push(rel);
    if (/^docker-compose.*\.ya?ml$/.test(base) || base === 'compose.yml' || base === 'compose.yaml') {
      hasDockerCompose = true;
    }

    if (base === 'schema.prisma' || lower.endsWith('.prisma')) dbOrms.add('prisma');
    if (lower.includes('alembic')) dbOrms.add('alembic');
    if (lower.endsWith('.sql')) dbOrms.add('sql');

    if (isTestFile(rel)) testFiles.push(rel);
    else if (isSourceFile(rel)) sourceFiles.push(rel);
  }

  // Inspect package.json if present
  const pkgPath = path.join(rootPath, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
        scripts?: Record<string, string>;
      };
      const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
      const hasDep = (d: string) => Object.keys(allDeps).some((k) => k === d || k.startsWith(`${d}/`));
      if (hasDep('express')) frameworks.add('express');
      if (hasDep('fastify')) frameworks.add('fastify');
      if (hasDep('next')) frameworks.add('nextjs');
      if (hasDep('react')) frameworks.add('react');
      if (hasDep('vitest')) testRunners.add('vitest');
      if (hasDep('jest')) testRunners.add('jest');
      if (hasDep('@playwright/test') || hasDep('playwright')) testRunners.add('playwright');
      if (pkg.scripts?.test?.includes('node --test')) testRunners.add('node:test');
      if (hasDep('@prisma/client') || hasDep('prisma')) dbOrms.add('prisma');
      if (hasDep('drizzle-orm')) dbOrms.add('drizzle');
      if (hasDep('typeorm')) dbOrms.add('typeorm');
      if (hasDep('pg')) dbOrms.add('postgres');
      if (hasDep('better-sqlite3') || hasDep('sqlite3')) dbOrms.add('sqlite');
    } catch {
      // ignore malformed package.json
    }
  }

  // Inspect pyproject.toml / requirements.txt if present
  const pyManifests = ['pyproject.toml', 'requirements.txt', 'requirements-dev.txt'];
  for (const mf of pyManifests) {
    const full = path.join(rootPath, mf);
    if (!fs.existsSync(full)) continue;
    const text = fs.readFileSync(full, 'utf8').toLowerCase();
    languages.add('python');
    if (text.includes('fastapi')) frameworks.add('fastapi');
    if (text.includes('django')) frameworks.add('django');
    if (text.includes('flask')) frameworks.add('flask');
    if (text.includes('pytest')) testRunners.add('pytest');
    if (text.includes('sqlalchemy')) dbOrms.add('sqlalchemy');
    if (text.includes('alembic')) dbOrms.add('alembic');
    if (text.includes('psycopg')) dbOrms.add('postgres');
  }

  return {
    name,
    root_path: rootPath,
    languages: [...languages].sort(),
    frameworks: [...frameworks].sort(),
    test_runners: [...testRunners].sort(),
    db_orms: [...dbOrms].sort(),
    ci_files: ciFiles,
    contract_files: contractFiles,
    spec_files: specFiles,
    env_files: envFiles,
    source_files: sourceFiles,
    test_files: testFiles,
    has_docker_compose: hasDockerCompose,
    has_git: fs.existsSync(path.join(rootPath, '.git')),
  };
}
