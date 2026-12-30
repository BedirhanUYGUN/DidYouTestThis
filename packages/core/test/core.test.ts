import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  ForbiddenWriteError,
  GateNotApprovedError,
  RoomStore,
  assertGateApproved,
  buildOracleStamp,
  performHotSwap,
  redactSecrets,
  renderOracleStampBanner,
} from '../src/index.ts';

test('Core: Hard Approval Gates block until approved and persist durable audit log', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-core-'));
  const store = new RoomStore(path.join(dir, 'room.db'));

  try {
    assert.throws(() => assertGateApproved(store, 'GATE-1'), GateNotApprovedError);
    assert.throws(() => assertGateApproved(store, 'GATE-3'), GateNotApprovedError);

    const rec = store.recordApproval({
      gateId: 'GATE-3',
      decision: 'approved',
      selectedOption: 'proceed_with_current_specs',
      summary: 'Kullanıcı mevcut speclerle devam edilmesini onayladı.',
    });
    assert.equal(rec.gate_id, 'GATE-3');
    assert.doesNotThrow(() => assertGateApproved(store, 'GATE-3'));

    const stamp = buildOracleStamp({
      specSources: ['billing-api/docs/billing-spec.md'],
      driftSummary: '%12.5 drift — Kullanıcı onayladı',
      approvedAt: rec.decided_at,
    });
    store.setOracleStamp(stamp);
    const banner = renderOracleStampBanner(store.getOracleStamp());
    assert.match(banner, /SPEC_ONLY/);
    assert.match(banner, /oracle olarak incelenmemiştir/);
    assert.match(banner, /billing-api\/docs\/billing-spec\.md/);
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Core: Only engine may record verified bugs; secrets are redacted automatically', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-core-bugs-'));
  const store = new RoomStore(path.join(dir, 'room.db'));

  try {
    assert.throws(
      () =>
        store.recordVerifiedBug('lead', {
          bug_id: 'BUG-001',
          severity: 'critical',
          spec_ref: 'BR-14',
          affected_services: ['billing-api', 'auth-api'],
          expected_behavior: '7-day grace allows login',
          actual_behavior: '403 returned on day 2',
          test_file: 'tests/grace.spec.ts',
          command: 'npm test',
          exit_code: 1,
          evidence_excerpt: 'AssertionError: expected 200 got 403',
        }),
      ForbiddenWriteError
    );

    const saved = store.recordVerifiedBug('engine', {
      bug_id: 'BUG-001',
      severity: 'critical',
      spec_ref: 'BR-14',
      affected_services: ['billing-api', 'auth-api'],
      expected_behavior: '7-day grace allows login',
      actual_behavior: '403 returned on day 2',
      test_file: 'tests/grace.spec.ts',
      command: 'DATABASE_URL=postgres://user:pass@prod/db npm test',
      exit_code: 1,
      evidence_excerpt: 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
    });
    assert.equal(saved.bug_id, 'BUG-001');
    assert.equal(store.listVerifiedBugs().length, 1);
    assert.doesNotMatch(store.listVerifiedBugs()[0].command, /user:pass@prod/);
    assert.match(store.listVerifiedBugs()[0].evidence_excerpt, /\[REDACTED_SECRET\]/);

    const redacted = redactSecrets('STRIPE_SECRET=sk_live_abc123456789012345');
    assert.match(redacted, /STRIPE_SECRET=\[REDACTED_SECRET\]/);

    // Verify Hot-Swap capsule carries OracleStamp
    const { capsule } = performHotSwap({
      store,
      roleId: 'gen-unit',
      newProvider: 'opencode-run',
      newModel: 'opencode-go/deepseek-v4.1-flash-fast',
    });
    assert.equal(capsule.oracle_stamp.oracle_mode, 'SPEC_ONLY');
  } finally {
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
