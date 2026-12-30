import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isTestFile, walkFiles } from '../../discovery/src/index.ts';

export class ProdCodeModifiedError extends Error {
  readonly code = 'INVALID_PROD_MODIFIED';
  readonly modifiedFiles: string[];

  constructor(modifiedFiles: string[]) {
    super(
      `INVALID_PROD_MODIFIED: Production source code was altered in isolated test arm: ${modifiedFiles.join(', ')}`
    );
    this.name = 'ProdCodeModifiedError';
    this.modifiedFiles = modifiedFiles;
  }
}

export class ProdWriteForbiddenError extends Error {
  readonly code = 'ERR_PROD_WRITE_FORBIDDEN';
  readonly targetPath: string;

  constructor(targetPath: string) {
    super(
      `ERR_PROD_WRITE_FORBIDDEN: Arm B agents may only write test files, not production path '${targetPath}'.`
    );
    this.name = 'ProdWriteForbiddenError';
    this.targetPath = targetPath;
  }
}

export interface ProdHashManifest {
  computed_at: string;
  file_count: number;
  combined_sha256: string;
  files: Record<string, string>;
}

export interface ABWorkspacePair {
  session_dir: string;
  original_repo: string;
  arm_a_dir: string;
  arm_b_dir: string;
  baseline_prod_manifest: ProdHashManifest;
}

const SKIP_COPY_DIRS = new Set(['.git', '.dytt', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build']);

function copyRepoClean(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (SKIP_COPY_DIRS.has(entry.name)) continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyRepoClean(srcPath, dstPath);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Computes a deterministic SHA-256 manifest of all non-test production files.
 * Used to prove mathematically that neither Arm A nor Arm B modified application code.
 */
export function computeProdSourceHash(repoDir: string): ProdHashManifest {
  const allFiles = walkFiles(repoDir);
  const prodFiles = allFiles.filter((rel) => !isTestFile(rel));
  const files: Record<string, string> = {};
  const combined = crypto.createHash('sha256');

  for (const rel of prodFiles) {
    const full = path.join(repoDir, rel);
    const buf = fs.readFileSync(full);
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    files[rel] = digest;
    combined.update(`${rel}:${digest}\n`);
  }

  return {
    computed_at: new Date().toISOString(),
    file_count: prodFiles.length,
    combined_sha256: combined.digest('hex'),
    files,
  };
}

/**
 * Verifies that production files in `armDir` match `expected` byte-for-byte.
 * Throws INVALID_PROD_MODIFIED if any production file was added, deleted, or modified.
 */
export function assertProdCodeUnchanged(expected: ProdHashManifest, armDir: string): ProdHashManifest {
  const current = computeProdSourceHash(armDir);
  if (current.combined_sha256 === expected.combined_sha256) {
    return current;
  }

  const changed: string[] = [];
  const allKeys = new Set([...Object.keys(expected.files), ...Object.keys(current.files)]);
  for (const key of allKeys) {
    if (expected.files[key] !== current.files[key]) {
      changed.push(key);
    }
  }
  throw new ProdCodeModifiedError(changed.sort());
}

/**
 * Creates completely isolated Arm A (Baseline) and Arm B (Candidate) copies.
 * The original repository is read-only and never modified.
 */
export function createIsolatedABWorkspaces(originalRepoPath: string, sessionDir: string): ABWorkspacePair {
  const resolvedOrig = path.resolve(originalRepoPath);
  const resolvedSession = path.resolve(sessionDir);
  const armADir = path.join(resolvedSession, 'arm-a');
  const armBDir = path.join(resolvedSession, 'arm-b');

  fs.rmSync(armADir, { recursive: true, force: true });
  fs.rmSync(armBDir, { recursive: true, force: true });

  copyRepoClean(resolvedOrig, armADir);
  copyRepoClean(resolvedOrig, armBDir);

  const baselineProdManifest = computeProdSourceHash(armADir);
  assertProdCodeUnchanged(baselineProdManifest, armBDir);

  return {
    session_dir: resolvedSession,
    original_repo: resolvedOrig,
    arm_a_dir: armADir,
    arm_b_dir: armBDir,
    baseline_prod_manifest: baselineProdManifest,
  };
}

/**
 * Writes a generated or optimized test file strictly inside Arm B.
 * Rejects path traversal and non-test production source paths deterministically.
 */
export function writeTestPatchToArmB(armBDir: string, relativeTestPath: string, content: string): string {
  const normalizedRel = relativeTestPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!isTestFile(normalizedRel)) {
    throw new ProdWriteForbiddenError(normalizedRel);
  }
  const resolvedRoot = path.resolve(armBDir);
  const target = path.resolve(resolvedRoot, normalizedRel);
  if (!target.startsWith(resolvedRoot + path.sep) && target !== resolvedRoot) {
    throw new ProdWriteForbiddenError(normalizedRel);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content, 'utf8');
  return target;
}

export interface ArmBDiffSummary {
  added_test_files: string[];
  modified_test_files: string[];
  removed_test_files: string[];
}

export function summarizeArmBTestDiff(armADir: string, armBDir: string): ArmBDiffSummary {
  const aTests = new Set(walkFiles(armADir).filter((f) => isTestFile(f)));
  const bTests = new Set(walkFiles(armBDir).filter((f) => isTestFile(f)));

  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const f of bTests) {
    if (!aTests.has(f)) {
      added.push(f);
    } else {
      const aBuf = fs.readFileSync(path.join(armADir, f));
      const bBuf = fs.readFileSync(path.join(armBDir, f));
      if (!aBuf.equals(bBuf)) {
        modified.push(f);
      }
    }
  }
  for (const f of aTests) {
    if (!bTests.has(f)) removed.push(f);
  }

  return {
    added_test_files: added.sort(),
    modified_test_files: modified.sort(),
    removed_test_files: removed.sort(),
  };
}
