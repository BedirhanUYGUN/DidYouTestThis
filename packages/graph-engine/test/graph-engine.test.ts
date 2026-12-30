import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { discoverWorkspace } from '../../discovery/src/index.ts';
import { buildSystemGraph } from '../src/index.ts';

function writeTree(base: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(base, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

test('GraphEngine: Detects Billing <-> Login cross-boundary gaps across DB table, Event topic, and Auth claim, and clears gap when joint test is added', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-graph-'));
  const billingDir = path.join(root, 'billing-api');
  const authDir = path.join(root, 'auth-api');

  try {
    writeTree(billingDir, {
      'docs/spec.md': '# Billing Spec\n- BR-14: subscriptions table must reflect 7-day grace period.\n- FR-1.1: Billing writes must be audited.\n',
      'migrations/001.sql': 'CREATE TABLE subscriptions (id INT, user_id INT, is_premium BOOLEAN);\n',
      'src/subscribe.ts': [
        'const selectLabel = "SELECT from const should not become table:const";',
        'app.post("/api/billing/subscribe", async (req, res) => {',
        '  await db.query("UPDATE subscriptions SET status = \'active\'");',
        '  const is_premium = true;',
        '  bus.publish("subscription.updated", { is_premium });',
        '});',
      ].join('\n'),
      // Local unit test only tests billing in isolation
      'tests/billing.unit.test.ts': 'test("subscribe endpoint", () => { /* POST /api/billing/subscribe */ });\n',
    });

    writeTree(authDir, {
      'src/login.ts': [
        'app.post("/api/auth/login", async (req, res) => {',
        '  const row = await db.query("SELECT * FROM subscriptions WHERE user_id = $1");',
        '  if (row.is_premium) return res.json({ tier: "pro" });',
        '});',
        'bus.subscribe("subscription.updated", (evt) => refreshCache(evt));',
      ].join('\n'),
      // Local unit test only tests auth in isolation
      'tests/login.unit.test.ts': 'test("login route", () => { /* /api/auth/login */ });\n',
    });

    const disc1 = discoverWorkspace([billingDir, authDir]);
    const graph1 = buildSystemGraph(disc1.repos);

    assert.ok(graph1.summary.db_tables >= 1);
    assert.ok(graph1.summary.event_topics >= 1);
    assert.ok(graph1.summary.spec_rules >= 2, 'Must detect both BR-14 and FR-1.1 rules');
    assert.ok(!graph1.nodes.some((n) => n.id === 'table:const'), 'Reserved JS keyword const must never become a DB table');

    const gapBoundaries = graph1.cross_boundary_gaps.map((g) => g.boundary_node);
    assert.ok(gapBoundaries.includes('table:subscriptions'), 'Must catch Billing -> Auth DB table gap');
    assert.ok(gapBoundaries.includes('topic:subscription.updated'), 'Must catch Billing -> Auth event topic gap');
    assert.ok(gapBoundaries.includes('claim:is_premium'), 'Must catch Billing -> Auth shared claim gap');

    const subGap = graph1.cross_boundary_gaps.find((g) => g.boundary_node === 'table:subscriptions')!;
    assert.equal(subGap.writer_service, 'billing-api');
    assert.equal(subGap.reader_service, 'auth-api');
    assert.equal(subGap.severity, 'critical');

    // Now add a real joint cross-boundary integration test covering BOTH endpoints + subscriptions table
    writeTree(billingDir, {
      'tests/billing-auth.integration.test.ts': [
        'test("BR-14 joint flow: billing updates subscriptions and auth login reflects it", async () => {',
        '  await call("/api/billing/subscribe");',
        '  // verify subscriptions table state',
        '  await call("/api/auth/login");',
        '});',
      ].join('\n'),
    });

    const disc2 = discoverWorkspace([billingDir, authDir]);
    const graph2 = buildSystemGraph(disc2.repos);
    const remainingGapBoundaries = graph2.cross_boundary_gaps.map((g) => g.boundary_node);
    assert.ok(
      !remainingGapBoundaries.includes('table:subscriptions'),
      'table:subscriptions gap must clear once a joint cross-service test covers both sides'
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
