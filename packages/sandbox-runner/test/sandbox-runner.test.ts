import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ProdCodeModifiedError,
  ProdWriteForbiddenError,
  assertProdCodeUnchanged,
  buildHardenedDockerArgs,
  createIsolatedABWorkspaces,
  runTestCommandInSandbox,
  summarizeArmBTestDiff,
  writeTestPatchToArmB,
} from '../src/index.ts';

test('SandboxRunner: Enforces zero prod modification, rejects prod writes in Arm B, and strips sensitive env vars', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-sbx-'));
  const repoDir = path.join(root, 'orig-repo');
  const sessionDir = path.join(root, 'session');

  try {
    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src/math.mjs'), 'export const add = (a, b) => a + b;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'tests/env.test.mjs'),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'test("sandbox strips secrets and enables egress guard", () => {',
        '  assert.equal(process.env.DYTT_EGRESS_BLOCKED, "1");',
        '  assert.equal(process.env.STRIPE_SECRET, undefined);',
        '});',
      ].join('\n'),
      'utf8'
    );

    const pair = createIsolatedABWorkspaces(repoDir, sessionDir);

    // 1. Arm B accepts valid test file writes
    writeTestPatchToArmB(pair.arm_b_dir, 'tests/extra.test.mjs', 'import test from "node:test"; test("ok", () => {});\n');
    const diff = summarizeArmBTestDiff(pair.arm_a_dir, pair.arm_b_dir);
    assert.deepEqual(diff.added_test_files, ['tests/extra.test.mjs']);
    assert.doesNotThrow(() => assertProdCodeUnchanged(pair.baseline_prod_manifest, pair.arm_b_dir));

    // 2. Arm B strictly rejects production source writes & path traversal
    assert.throws(() => writeTestPatchToArmB(pair.arm_b_dir, 'src/math.mjs', 'tampered'), ProdWriteForbiddenError);
    assert.throws(() => writeTestPatchToArmB(pair.arm_b_dir, '../escape.test.mjs', 'tampered'), ProdWriteForbiddenError);

    // 3. Direct prod tampering is caught mathematically by SHA-256 manifest
    fs.writeFileSync(path.join(pair.arm_b_dir, 'src/math.mjs'), 'export const add = () => 42;\n', 'utf8');
    assert.throws(() => assertProdCodeUnchanged(pair.baseline_prod_manifest, pair.arm_b_dir), ProdCodeModifiedError);

    // 4. Original repo was NEVER touched
    assert.equal(fs.existsSync(path.join(repoDir, 'tests/extra.test.mjs')), false);
    assert.match(fs.readFileSync(path.join(repoDir, 'src/math.mjs'), 'utf8'), /a \+ b/);

    // 5. Hardened Docker args verification
    const dockerArgs = buildHardenedDockerArgs({
      hostCwd: pair.arm_a_dir,
      image: 'node:24-alpine',
      command: 'node',
      args: ['--test'],
    });
    assert.ok(dockerArgs.includes('--network') && dockerArgs.includes('none'));
    assert.ok(dockerArgs.includes('--cap-drop') && dockerArgs.includes('ALL'));
    assert.ok(dockerArgs.includes('no-new-privileges:true'));

    // 6. Sandbox execution strips sensitive host env vars
    process.env.STRIPE_SECRET = 'sk_live_should_never_leak_1234567890';
    try {
      const execRes = await runTestCommandInSandbox({
        cwd: pair.arm_a_dir,
        command: process.execPath,
        args: ['--test', 'tests/env.test.mjs'],
      });
      assert.equal(execRes.exit_code, 0);
    } finally {
      delete process.env.STRIPE_SECRET;
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
