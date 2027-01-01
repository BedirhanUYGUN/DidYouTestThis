import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { RoomStore } from '../../core/src/index.ts';
import { dispatchSubAgent, parseTopBarInput } from '../src/index.ts';

test('Orchestrator: parseTopBarInput routes "docs/ içine bakar mısın?" to LEAD with referenced subfolder, and direct directories to scan', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-orch-'));
  const repoA = path.join(root, 'demo-app');
  fs.mkdirSync(path.join(repoA, 'docs'), { recursive: true });

  try {
    // 1. Natural language mentioning docs/ -> routes to LEAD + extracts "docs"
    const nl = parseTopBarInput('docs/ içine bakar mısın?', [repoA]);
    assert.equal(nl.kind, 'lead_instruction');
    assert.deepEqual(nl.referenced_subpaths, ['docs']);

    // 2. Direct directory path -> routes to direct_repo_paths
    const dirCmd = parseTopBarInput(repoA, []);
    assert.equal(dirCmd.kind, 'direct_repo_paths');
    assert.deepEqual(dirCmd.resolved_repo_paths, [path.resolve(repoA)]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Orchestrator: dispatchSubAgent uses target role own provider/model and records handoff + task ledger', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-orch-disp-'));
  const dbPath = path.join(root, 'room.db');
  const store = new RoomStore(dbPath);

  try {
    // LEAD on Codex, spec-analyst on OpenCode Go DeepSeek v4 Pro
    store.setProviderBinding('lead', 'codex-cli', 'codex-default');
    store.setProviderBinding('spec-analyst', 'opencode-go', 'opencode-go/deepseek-v4-pro');

    const res = await dispatchSubAgent({
      store,
      dbPath,
      targetRole: 'spec-analyst',
      brief: 'docs/ klasöründeki tüm iş kurallarını çıkar',
      repoRoots: [root],
      dryRun: true,
    });

    assert.equal(res.ok, true);
    assert.equal(res.target_role, 'spec-analyst');
    assert.equal(res.provider, 'opencode-go');
    assert.equal(res.model, 'opencode-go/deepseek-v4-pro');

    const msgs = store.readMessages();
    assert.ok(msgs.some((m) => m.sender_role === 'lead' && m.target_role === 'spec-analyst' && m.mode === 'handoff'));
    const ledger = store.getActiveTaskForRole('spec-analyst');
    assert.ok(ledger);
    assert.match(ledger.goal, /docs\//);
  } finally {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
