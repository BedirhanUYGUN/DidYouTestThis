import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RoomStore, buildOracleStamp } from '../../core/src/index.ts';
import { createIsolatedABWorkspaces, writeTestPatchToArmB } from '../../sandbox-runner/src/index.ts';
import {
  analyzeTestHealth,
  classifyCandidateSpecTest,
  renderScorecardMarkdown,
  runABBenchmark,
} from '../src/index.ts';

test('BenchmarkEngine: Full 6D A/B Benchmark proves mutation gain, smell cleanup, Oracle Stamp, and separate CONFIRMED_APP_BUG showcase', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-bench-'));
  const origRepo = path.join(root, 'billing-auth-app');
  const sessionDir = path.join(root, 'session');
  const store = new RoomStore(path.join(root, 'room.db'));

  try {
    fs.mkdirSync(path.join(origRepo, 'docs'), { recursive: true });
    fs.mkdirSync(path.join(origRepo, 'src'), { recursive: true });
    fs.mkdirSync(path.join(origRepo, 'tests'), { recursive: true });

    // Spec defines BR-14 (7-day grace period) and BR-15 (active plan grants access)
    fs.writeFileSync(
      path.join(origRepo, 'docs/spec.md'),
      [
        '# Access Spec',
        '- BR-15: Active subscription with non-negative seats grants premium access.',
        '- BR-14: Expired subscription retains premium access for a 7-day grace period.',
      ].join('\n'),
      'utf8'
    );

    // Production code: implements BR-15, but has a REAL BUG on BR-14 (ignores grace period!)
    fs.writeFileSync(
      path.join(origRepo, 'src/access.mjs'),
      [
        'export function canAccessPremium(sub) {',
        '  if (sub.status === "active" && sub.seats >= 1) {',
        '    return true;',
        '  }',
        '  return false;',
        '}',
      ].join('\n'),
      'utf8'
    );

    // Arm A (Original): weak smelly test (SleepyTest + ConditionalTestLogic + weak assertion)
    fs.writeFileSync(
      path.join(origRepo, 'tests/access.test.mjs'),
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { canAccessPremium } from "../src/access.mjs";',
        'test("smoke active", async () => {',
        '  await new Promise((r) => setTimeout(r, 1));',
        '  if (true) {',
        '    assert.equal(typeof canAccessPremium({ status: "active", seats: 5 }), "boolean");',
        '  }',
        '});',
      ].join('\n'),
      'utf8'
    );

    // Record GATE-3 approval & Oracle Stamp
    const approval = store.recordApproval({
      gateId: 'GATE-3',
      decision: 'approved',
      selectedOption: 'spec_only',
      summary: 'Spec-first onaylandı',
    });
    store.setOracleStamp(
      buildOracleStamp({
        specSources: ['billing-auth-app/docs/spec.md'],
        driftSummary: '%0 drift',
        approvedAt: approval.decided_at,
      })
    );

    const pair = createIsolatedABWorkspaces(origRepo, sessionDir);

    // Arm B Optimizer: clean, smell-free, strong boundary tests for BR-15 (kills ===, >=, &&, return true/false mutants!)
    writeTestPatchToArmB(
      pair.arm_b_dir,
      'tests/access.test.mjs',
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { canAccessPremium } from "../src/access.mjs";',
        'test("[BR-15] active with 1 seat grants access", () => {',
        '  assert.equal(canAccessPremium({ status: "active", seats: 1 }), true, "active with exact boundary 1 seat");',
        '});',
        'test("[BR-15] active with 0 seats denied", () => {',
        '  assert.equal(canAccessPremium({ status: "active", seats: 0 }), false, "0 seats must deny");',
        '});',
        'test("[BR-15] canceled with 5 seats denied", () => {',
        '  assert.equal(canAccessPremium({ status: "canceled", seats: 5 }), false, "canceled must deny");',
        '});',
      ].join('\n')
    );

    // Arm B Spec-First Generator: BR-14 grace period test (catches real app bug!)
    writeTestPatchToArmB(
      pair.arm_b_dir,
      'tests/br14-grace.test.mjs',
      [
        'import assert from "node:assert/strict";',
        'import test from "node:test";',
        'import { canAccessPremium } from "../src/access.mjs";',
        'test("[BR-14] expired 3 days ago still retains grace access", () => {',
        '  assert.equal(canAccessPremium({ status: "expired", daysExpired: 3, seats: 1 }), true, "7-day grace period violated");',
        '});',
      ].join('\n')
    );

    // Also verify invalid syntax/import test is cleanly classified as INVALID_GENERATED_TEST
    writeTestPatchToArmB(pair.arm_b_dir, 'tests/invalid.test.mjs', 'import { missing } from "./does-not-exist.mjs";\n');
    const invalidCls = await classifyCandidateSpecTest({
      armBDir: pair.arm_b_dir,
      repeatRuns: 2,
      candidate: {
        test_file: 'tests/invalid.test.mjs',
        spec_ref: 'BR-99',
        affected_services: ['billing-auth-app'],
        expected_behavior: 'should import',
        command: process.execPath,
        args: ['--test', 'tests/invalid.test.mjs'],
      },
    });
    assert.equal(invalidCls.verdict, 'INVALID_GENERATED_TEST');
    fs.rmSync(path.join(pair.arm_b_dir, 'tests/invalid.test.mjs'));

    // Run full 6D A/B Benchmark (Arm A runs original test, Arm B runs optimized passing suite + classifies BR-14 bug test!)
    const scorecard = await runABBenchmark({
      armADir: pair.arm_a_dir,
      armBDir: pair.arm_b_dir,
      expectedProdManifest: pair.baseline_prod_manifest,
      command: process.execPath,
      armAArgs: ['--test', 'tests/access.test.mjs'],
      armBArgs: ['--test', 'tests/access.test.mjs'],
      repeatRuns: 2,
      maxMutants: 10,
      store,
      candidateSpecTests: [
        {
          test_file: 'tests/br14-grace.test.mjs',
          spec_ref: 'BR-14',
          affected_services: ['billing-api', 'auth-api'],
          expected_behavior: 'Süresi 3 gün önce dolan abonelikte 7 günlük grace period boyunca erişim true dönmelidir.',
          severity: 'critical',
          command: process.execPath,
          args: ['--test', 'tests/br14-grace.test.mjs'],
        },
      ],
    });

    // Dimension 1: Arm B kills dramatically more mutants than Arm A!
    assert.equal(scorecard.arm_a.mutation.mutants_killed, 0, 'Arm A weak typeof check should kill 0 mutants');
    assert.ok(scorecard.arm_b.mutation.mutation_score_pct >= 80, `Arm B mutation score should be >=80%, got ${scorecard.arm_b.mutation.mutation_score_pct}`);
    assert.ok(scorecard.deltas.mutation_score_delta_pct > 50);

    // Dimension 2: Spec coverage rises from 0% to 100%
    assert.equal(scorecard.arm_a.spec_coverage_pct, 0);
    assert.equal(scorecard.arm_b.spec_coverage_pct, 100);

    // Dimension 5: Smells drop from >=2 in Arm A to 0 in Arm B!
    assert.ok(scorecard.arm_a.health.total_smells >= 2);
    assert.equal(scorecard.arm_b.health.total_smells, 0);
    assert.ok(scorecard.deltas.smells_delta < 0);

    // Dimension 6: Both arms verified identical prod SHA-256 hash
    assert.equal(scorecard.arm_a.prod_hash_verified, true);
    assert.equal(scorecard.arm_b.prod_hash_verified, true);
    assert.equal(scorecard.arm_a.prod_sha256, scorecard.arm_b.prod_sha256);

    // Separate Bug Showcase captured BUG-BR-14 cleanly!
    assert.equal(scorecard.candidate_classifications[0].verdict, 'CONFIRMED_APP_BUG');
    assert.equal(scorecard.verified_bugs.length, 1);
    assert.equal(scorecard.verified_bugs[0].bug_id, 'BUG-BR-14');

    // Persisted into RoomStore by 'engine'
    assert.ok(store.readArtifact('benchmark:latest'));

    // Rendered Markdown carries Oracle Stamp, 6D table, and BUG-BR-14
    const md = renderScorecardMarkdown(scorecard);
    assert.match(md, /ORACLE MODU : SPEC_ONLY/);
    assert.match(md, /Mutation Score/);
    assert.match(md, /BUG-BR-14/);

    // Verify smell analyzer catches OverMocking too
    const healthCheck = analyzeTestHealth(pair.arm_a_dir);
    assert.ok(healthCheck.findings.some((f) => f.kind === 'SleepyTest'));
    assert.ok(healthCheck.findings.some((f) => f.kind === 'ConditionalTestLogic'));
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
