import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { RoomStore } from '../../core/src/index.ts';
import { discoverWorkspace } from '../../discovery/src/index.ts';
import { buildSystemGraph } from '../../graph-engine/src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_PATH = path.resolve(__dirname, '../src/server.ts');

class McpClient {
  private child: ReturnType<typeof spawn>;
  private nextId = 1;
  private pending = new Map<number, (msg: Record<string, unknown>) => void>();
  private buffer = '';

  constructor(dbPath: string, role: string) {
    this.child = spawn(process.execPath, [SERVER_PATH, '--db', dbPath, '--role', role], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child.stdout?.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let idx = this.buffer.indexOf('\n');
      while (idx !== -1) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const resolver = this.pending.get(Number(parsed.id));
          if (resolver) {
            this.pending.delete(Number(parsed.id));
            resolver(parsed);
          }
        }
        idx = this.buffer.indexOf('\n');
      }
    });
  }

  request(method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout on ${method}`)), 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params: params ?? {} })}\n`);
    });
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<{ isError?: boolean; text: string }> {
    const res = await this.request('tools/call', { name, arguments: args });
    const result = res.result as { isError?: boolean; content: Array<{ text: string }> };
    return { isError: result.isError, text: result.content[0]?.text ?? '' };
  }

  close(): Promise<void> {
    return new Promise((resolve) => {
      if (this.child.exitCode !== null) return resolve();
      const timer = setTimeout(() => {
        this.child.kill('SIGTERM');
        resolve();
      }, 2000);
      this.child.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
      this.child.stdin?.end();
    });
  }
}

test('Room MCP: Exposes live graph_query (cross_boundary_gaps) and gate_status to agents', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dytt-mcp-graph-'));
  const dbPath = path.join(dir, 'room.db');
  const repoA = path.join(dir, 'payments');
  const repoB = path.join(dir, 'login');
  fs.mkdirSync(path.join(repoA, 'src'), { recursive: true });
  fs.mkdirSync(path.join(repoB, 'src'), { recursive: true });
  fs.writeFileSync(path.join(repoA, 'src/pay.ts'), 'db.query("UPDATE subscriptions SET active = true");\n', 'utf8');
  fs.writeFileSync(path.join(repoB, 'src/auth.ts'), 'db.query("SELECT active FROM subscriptions");\n', 'utf8');

  const store = new RoomStore(dbPath);
  const disc = discoverWorkspace([repoA, repoB]);
  const graph = buildSystemGraph(disc.repos);
  store.writeArtifact({ key: 'system:graph', kind: 'system_graph', authorRole: 'engine', content: graph });
  store.recordApproval({ gateId: 'GATE-3', decision: 'approved', selectedOption: 'spec_only', summary: 'OK' });
  store.close();

  const client = new McpClient(dbPath, 'graph-analyst');
  try {
    await client.request('initialize', { protocolVersion: '2024-11-05' });

    const gapsRes = await client.callTool('graph_query', { mode: 'cross_boundary_gaps' });
    assert.equal(gapsRes.isError, undefined);
    const parsedGaps = JSON.parse(gapsRes.text) as { count: number; gaps: Array<{ boundary_node: string }> };
    assert.equal(parsedGaps.count, 1);
    assert.equal(parsedGaps.gaps[0].boundary_node, 'table:subscriptions');

    const gateRes = await client.callTool('gate_status', { gate_id: 'GATE-3' });
    const parsedGate = JSON.parse(gateRes.text) as { latest: { decision: string } };
    assert.equal(parsedGate.latest.decision, 'approved');

    // Non-lead sub-agent MUST be blocked from calling room_dispatch_agent (prevents runaway recursion)
    const forbiddenDispatch = await client.callTool('room_dispatch_agent', {
      target_role: 'spec-analyst',
      brief: 'unauthorized',
      dry_run: true,
    });
    assert.equal(forbiddenDispatch.isError, true);
    assert.match(forbiddenDispatch.text, /ERR_FORBIDDEN_WRITE/);
  } finally {
    await client.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
