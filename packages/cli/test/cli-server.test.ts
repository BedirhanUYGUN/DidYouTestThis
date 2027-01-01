import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDashboardServer, runCli } from '../src/index.ts';

test('CLI + Web UI Server: Serves HTML/CSS/JS, runs multi-repo /api/scan, approves GATE-3, and executes live /api/hot-swap', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-ui-test-'));
  const billing = path.join(root, 'billing-api');
  const auth = path.join(root, 'auth-api');
  fs.mkdirSync(path.join(billing, 'src'), { recursive: true });
  fs.mkdirSync(path.join(billing, 'docs'), { recursive: true });
  fs.mkdirSync(path.join(auth, 'src'), { recursive: true });

  fs.writeFileSync(path.join(billing, 'docs/spec.md'), '# Spec\n- BR-14: `subscriptions` grace period 7 days.\n', 'utf8');
  fs.writeFileSync(path.join(billing, 'src/pay.ts'), 'db.query("UPDATE subscriptions SET status = \'active\'");\n', 'utf8');
  fs.writeFileSync(path.join(auth, 'src/login.ts'), 'db.query("SELECT status FROM subscriptions");\n', 'utf8');

  const dbPath = path.join(root, 'session', 'room.db');
  const srv = await createDashboardServer({ dbPath, port: 0, skipProviderProbe: true });

  try {
    // 1. Static Web UI assets served cleanly
    const htmlRes = await fetch(`${srv.url}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /DidYouTestThis/);
    assert.match(html, /oracle-stamp-bar/);

    const cssRes = await fetch(`${srv.url}/styles.css`);
    assert.equal(cssRes.status, 200);

    const jsRes = await fetch(`${srv.url}/app.js`);
    assert.equal(jsRes.status, 200);

    // 2. POST /api/scan discovers multi-repo + detects Billing -> Auth cross-boundary gap
    const scanRes = await fetch(`${srv.url}/api/scan`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo_paths: [billing, auth] }),
    });
    assert.equal(scanRes.status, 200);
    const scanData = (await scanRes.json()) as {
      discovery: { repos: unknown[] };
      graph: { cross_boundary_gaps: Array<{ boundary_node: string }> };
    };
    assert.equal(scanData.discovery.repos.length, 2);
    assert.ok(scanData.graph.cross_boundary_gaps.some((g) => g.boundary_node === 'table:subscriptions'));

    // 3. POST /api/gates/GATE-3 approves Spec-First Oracle Stamp
    const gateRes = await fetch(`${srv.url}/api/gates/GATE-3`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'approved', selected_option: 'spec_only', summary: 'Spec-only onaylandı' }),
    });
    assert.equal(gateRes.status, 200);

    // 4. POST /api/hot-swap swaps gen-integration provider to opencode-go & returns compiled Handoff Capsule
    const swapRes = await fetch(`${srv.url}/api/hot-swap`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role_id: 'gen-integration',
        provider: 'opencode-go',
        model: 'opencode-go/claude-haiku-5-5',
      }),
    });
    assert.equal(swapRes.status, 200);
    const swapData = (await swapRes.json()) as { ok: boolean; capsule_prompt: string };
    assert.equal(swapData.ok, true);
    assert.match(swapData.capsule_prompt, /HANDOFF CAPSULE FOR ROLE: gen-integration/);

    // 5. POST /api/command handles natural language ("docs/ içine bakar mısın?") -> routes to LEAD chat, NO error!
    const cmdRes = await fetch(`${srv.url}/api/command`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: 'docs/ içine bakar mısın?', invoke_lead: false }),
    });
    assert.equal(cmdRes.status, 200);
    const cmdData = (await cmdRes.json()) as { ok: boolean; kind: string; navigate_to: string; referenced_subpaths: string[] };
    assert.equal(cmdData.ok, true);
    assert.equal(cmdData.kind, 'lead_instruction');
    assert.equal(cmdData.navigate_to, 'team');
    assert.deepEqual(cmdData.referenced_subpaths, ['docs']);

    // 5b. POST /api/orchestrator/dispatch dispatches sub-agent on its own bound model
    const dispRes = await fetch(`${srv.url}/api/orchestrator/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target_role: 'gen-integration', brief: 'Çapraz boşluğu incele', dry_run: true }),
    });
    assert.equal(dispRes.status, 200);
    const dispData = (await dispRes.json()) as { ok: boolean; model: string };
    assert.equal(dispData.ok, true);
    assert.equal(dispData.model, 'opencode-go/claude-haiku-5-5');

    // 5c. POST /api/room/message posts user instruction to LEAD
    const msgRes = await fetch(`${srv.url}/api/room/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: 'Spec klasörü: billing-api/docs', invoke_lead: false }),
    });
    assert.equal(msgRes.status, 200);

    // 6. GET /api/state reflects default OpenCode Go bindings, OpenCode Go model list, and approved GATE-3
    const stateRes = await fetch(`${srv.url}/api/state`);
    const state = (await stateRes.json()) as {
      oracle_stamp: { approved_at: string | null };
      approvals: unknown[];
      provider_bindings: Array<{ role_id: string; provider: string; model: string }>;
      opencode_go_models: string[];
      messages: unknown[];
    };
    assert.ok(state.oracle_stamp.approved_at);
    assert.equal(state.approvals.length, 1);
    assert.equal(state.provider_bindings.length, 8);
    assert.equal(state.provider_bindings.find((b) => b.role_id === 'lead')?.provider, 'opencode-go');
    assert.equal(state.provider_bindings.find((b) => b.role_id === 'gen-integration')?.model, 'opencode-go/claude-haiku-5-5');
    assert.ok(state.opencode_go_models.length >= 1);
    assert.ok(state.messages.length >= 3);

    // 7. CLI `scan` command exits 0 cleanly
    const exitCode = await runCli(['scan', billing, auth, '--session', path.join(root, 'cli-sess'), '--json']);
    assert.equal(exitCode, 0);
  } finally {
    await srv.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
