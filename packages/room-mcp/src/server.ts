import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { ForbiddenWriteError, RoomObserver, RoomStore, wrapUntrustedRepoData } from '../../core/src/index.ts';
import type { ArtifactKind, GateId, MessageMode, RoleId, TaskStep } from '../../core/src/index.ts';
import { DISPATCHABLE_SUBAGENTS, dispatchSubAgent } from '../../orchestrator/src/index.ts';

function parseArgs(argv: string[]): { dbPath: string; role: RoleId; repoRoots: string[] } {
  let dbPath = '';
  let role: RoleId = 'lead';
  const repoRoots: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--db' && argv[i + 1]) {
      dbPath = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--role' && argv[i + 1]) {
      role = argv[i + 1] as RoleId;
      i += 1;
    } else if (argv[i] === '--repo-root' && argv[i + 1]) {
      repoRoots.push(argv[i + 1]);
      i += 1;
    }
  }
  if (!dbPath) {
    throw new Error('Missing required argument: --db <path-to-room.db>');
  }
  return { dbPath, role, repoRoots };
}

const TOOLS = [
  {
    name: 'room_read_board',
    description: 'Read messages from the shared Blackboard room (public board or focused thread).',
    inputSchema: {
      type: 'object',
      properties: {
        thread_id: { type: 'string' },
        since_id: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'room_post',
    description: 'Post a structured message to the Blackboard room (handoff, query, answer, status, decision).',
    inputSchema: {
      type: 'object',
      required: ['target_role', 'mode', 'body'],
      properties: {
        thread_id: { type: 'string' },
        target_role: { type: 'string' },
        mode: { type: 'string', enum: ['handoff', 'query', 'answer', 'status', 'decision'] },
        body: { type: 'string' },
        evidence_refs: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'room_open_debate',
    description: 'Open a focused debate thread ONLY when a concrete conflict/challenge exists.',
    inputSchema: {
      type: 'object',
      required: ['debate_id', 'topic', 'conflict_summary', 'evidence_refs'],
      properties: {
        debate_id: { type: 'string' },
        topic: { type: 'string' },
        conflict_summary: { type: 'string' },
        evidence_refs: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'room_debate_reply',
    description: 'Reply to an open debate thread with concrete evidence references.',
    inputSchema: {
      type: 'object',
      required: ['debate_id', 'body'],
      properties: {
        debate_id: { type: 'string' },
        body: { type: 'string' },
        evidence_refs: { type: 'array', items: { type: 'string' } },
      },
    },
  },
  {
    name: 'artifact_read',
    description: 'Read a versioned artifact from the shared RoomStore.',
    inputSchema: {
      type: 'object',
      required: ['key'],
      properties: { key: { type: 'string' } },
    },
  },
  {
    name: 'artifact_write',
    description: 'Write a versioned artifact (strictly role-scoped; unauthorized kinds return ERR_FORBIDDEN_WRITE).',
    inputSchema: {
      type: 'object',
      required: ['key', 'kind', 'content'],
      properties: {
        key: { type: 'string' },
        kind: { type: 'string' },
        content: { type: 'object' },
      },
    },
  },
  {
    name: 'task_checkpoint',
    description: 'Persist durable Task Ledger checkpoint so hot-swapped providers continue with zero context loss.',
    inputSchema: {
      type: 'object',
      required: ['task_id', 'status', 'goal', 'completed_steps', 'current_step', 'remaining_steps'],
      properties: {
        task_id: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'in_progress', 'waiting', 'completed'] },
        goal: { type: 'string' },
        completed_steps: { type: 'array', items: { type: 'object' } },
        current_step: { type: 'string' },
        remaining_steps: { type: 'array', items: { type: 'string' } },
        open_questions: { type: 'array', items: { type: 'string' } },
        waiting_for_artifact: { type: 'string' },
      },
    },
  },
  {
    name: 'gate_status',
    description: 'Inspect approval status of hard gates (GATE-1..GATE-5) and current Oracle Stamp.',
    inputSchema: {
      type: 'object',
      properties: {
        gate_id: { type: 'string', enum: ['GATE-1', 'GATE-2', 'GATE-3', 'GATE-4', 'GATE-5'] },
      },
    },
  },
  {
    name: 'graph_query',
    description: 'Query the deterministic 4-layer system graph artifact (summary, cross_boundary_gaps, or symbol/table search).',
    inputSchema: {
      type: 'object',
      required: ['mode'],
      properties: {
        mode: { type: 'string', enum: ['summary', 'cross_boundary_gaps', 'search_node'] },
        term: { type: 'string', description: 'Node label/table/topic/route term when mode=search_node.' },
      },
    },
  },
  {
    name: 'repo_list_files',
    description: 'List files inside a subfolder (e.g. "docs/") of a linked target repository (read-only).',
    inputSchema: {
      type: 'object',
      properties: {
        repo_index: { type: 'number', description: 'Index into linked repo roots (default 0).' },
        relative_dir: { type: 'string', description: 'Relative directory path inside repo (default ".").' },
      },
    },
  },
  {
    name: 'repo_read_untrusted',
    description: 'Read a file from an inspected target repository wrapped in an untrusted_repo_data quarantine envelope.',
    inputSchema: {
      type: 'object',
      required: ['relative_path'],
      properties: {
        repo_index: { type: 'number', description: 'Index into linked repo roots (default 0).' },
        relative_path: { type: 'string' },
      },
    },
  },
  {
    name: 'room_dispatch_agent',
    description: 'LEAD-ONLY: Dispatch a specialized sub-agent (spec-analyst, graph-analyst, suite-auditor, gen-unit, gen-integration, gen-e2e, test-optimizer) on its configured provider/model to execute a brief and report back to the Shared Room.',
    inputSchema: {
      type: 'object',
      required: ['target_role', 'brief'],
      properties: {
        target_role: {
          type: 'string',
          enum: ['spec-analyst', 'graph-analyst', 'suite-auditor', 'gen-unit', 'gen-integration', 'gen-e2e', 'test-optimizer'],
        },
        brief: { type: 'string', description: 'Clear task objective and boundaries for the sub-agent.' },
        dry_run: { type: 'boolean', description: 'Optional: test handoff without spawning external LLM.' },
      },
    },
  },
];

function sendJson(msg: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

let dispatchCountInSession = 0;
const MAX_DISPATCHES_PER_TURN = 3;

async function handleToolCall(
  store: RoomStore,
  observer: RoomObserver,
  dbPath: string,
  role: RoleId,
  repoRoots: string[],
  name: string,
  args: Record<string, unknown>
): Promise<{ content: Array<{ type: 'text'; text: string }>; isError?: boolean }> {
  try {
    if (name === 'room_read_board') {
      const messages = store.readMessages({
        threadId: typeof args.thread_id === 'string' ? args.thread_id : undefined,
        sinceId: typeof args.since_id === 'number' ? args.since_id : 0,
        limit: typeof args.limit === 'number' ? args.limit : 30,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ role, messages }, null, 2) }] };
    }

    if (name === 'room_post') {
      const mode = String(args.mode) as MessageMode;
      if (mode === 'decision' && role !== 'lead') {
        return {
          isError: true,
          content: [{ type: 'text', text: `ERR_FORBIDDEN_WRITE: Only 'lead' can post mode='decision' (caller: ${role}).` }],
        };
      }
      const msg = store.postMessage({
        threadId: typeof args.thread_id === 'string' ? args.thread_id : 'public',
        senderRole: role,
        targetRole: String(args.target_role) as RoleId | 'all',
        mode,
        body: String(args.body),
        evidenceRefs: Array.isArray(args.evidence_refs) ? args.evidence_refs.map(String) : [],
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, message: msg }) }] };
    }

    if (name === 'room_open_debate') {
      const debate = store.createDebate({
        id: String(args.debate_id),
        topic: String(args.topic),
        openedBy: role,
        conflictSummary: String(args.conflict_summary),
        evidenceRefs: Array.isArray(args.evidence_refs) ? args.evidence_refs.map(String) : [],
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, debate }) }] };
    }

    if (name === 'room_debate_reply') {
      const result = observer.recordDebateReply({
        debateId: String(args.debate_id),
        senderRole: role,
        body: String(args.body),
        evidenceRefs: Array.isArray(args.evidence_refs) ? args.evidence_refs.map(String) : [],
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result }) }] };
    }

    if (name === 'artifact_read') {
      const art = store.readArtifact(String(args.key));
      return { content: [{ type: 'text', text: JSON.stringify({ found: Boolean(art), artifact: art }) }] };
    }

    if (name === 'artifact_write') {
      const art = store.writeArtifact({
        key: String(args.key),
        kind: String(args.kind) as ArtifactKind,
        authorRole: role,
        content: args.content ?? {},
      });
      const woken = observer.resolveWaitingTasksForArtifact(art.key);
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, artifact: art, woken_tasks: woken.map((t) => t.task_id) }) }],
      };
    }

    if (name === 'task_checkpoint') {
      const ledger = store.upsertTaskLedger({
        task_id: String(args.task_id),
        role_id: role,
        status: String(args.status) as 'pending' | 'in_progress' | 'waiting' | 'completed',
        goal: String(args.goal),
        completed_steps: Array.isArray(args.completed_steps) ? (args.completed_steps as TaskStep[]) : [],
        current_step: String(args.current_step),
        remaining_steps: Array.isArray(args.remaining_steps) ? args.remaining_steps.map(String) : [],
        open_questions: Array.isArray(args.open_questions) ? args.open_questions.map(String) : [],
        waiting_for_artifact: typeof args.waiting_for_artifact === 'string' ? args.waiting_for_artifact : null,
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ledger }) }] };
    }

    if (name === 'gate_status') {
      const oracleStamp = store.getOracleStamp();
      if (typeof args.gate_id === 'string') {
        const latest = store.getLatestApproval(args.gate_id as GateId);
        return { content: [{ type: 'text', text: JSON.stringify({ gate_id: args.gate_id, latest, oracle_stamp: oracleStamp }) }] };
      }
      return {
        content: [{ type: 'text', text: JSON.stringify({ approvals: store.listApprovals(), oracle_stamp: oracleStamp }) }],
      };
    }

    if (name === 'graph_query') {
      const art = store.readArtifact('system:graph');
      if (!art) {
        return { content: [{ type: 'text', text: JSON.stringify({ found: false, reason: 'system:graph not yet built' }) }] };
      }
      const graph = JSON.parse(art.content_json) as {
        nodes: Array<{ id: string; layer: string; kind: string; repo: string; label: string; file?: string; line?: number }>;
        edges: Array<{ from: string; to: string; kind: string; file?: string; line?: number }>;
        cross_boundary_gaps: unknown[];
        summary: unknown;
      };
      const mode = String(args.mode);
      if (mode === 'summary') {
        return { content: [{ type: 'text', text: JSON.stringify({ found: true, summary: graph.summary }) }] };
      }
      if (mode === 'cross_boundary_gaps') {
        return {
          content: [{ type: 'text', text: JSON.stringify({ found: true, count: graph.cross_boundary_gaps.length, gaps: graph.cross_boundary_gaps }, null, 2) }],
        };
      }
      const term = String(args.term ?? '').toLowerCase();
      const matchedNodes = graph.nodes.filter(
        (n) => n.id.toLowerCase().includes(term) || n.label.toLowerCase().includes(term)
      );
      const matchedIds = new Set(matchedNodes.map((n) => n.id));
      const connectedEdges = graph.edges.filter((e) => matchedIds.has(e.from) || matchedIds.has(e.to));
      return {
        content: [{ type: 'text', text: JSON.stringify({ found: true, term, matched_nodes: matchedNodes, connected_edges: connectedEdges }, null, 2) }],
      };
    }

    if (name === 'repo_list_files') {
      const repoIdx = typeof args.repo_index === 'number' ? args.repo_index : 0;
      const root = repoRoots[repoIdx];
      if (!root) {
        return { isError: true, content: [{ type: 'text', text: `ERR_NO_REPO_ROOT: No repo root at index ${repoIdx}.` }] };
      }
      const relDir = typeof args.relative_dir === 'string' && args.relative_dir.trim() ? args.relative_dir.trim() : '.';
      const resolvedRoot = path.resolve(root);
      const targetDir = path.resolve(resolvedRoot, relDir);
      if (!targetDir.startsWith(resolvedRoot) || !fs.existsSync(targetDir)) {
        return { isError: true, content: [{ type: 'text', text: `ERR_DIR_NOT_FOUND: '${relDir}' not found inside repo.` }] };
      }
      const files: string[] = [];
      const walk = (dir: string) => {
        if (files.length >= 200) return;
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === '.dytt') continue;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (entry.isFile()) files.push(path.relative(resolvedRoot, full).replace(/\\/g, '/'));
        }
      };
      walk(targetDir);
      return { content: [{ type: 'text', text: JSON.stringify({ repo_index: repoIdx, relative_dir: relDir, files }, null, 2) }] };
    }

    if (name === 'room_dispatch_agent') {
      if (role !== 'lead') {
        store.appendEvent('SECURITY_DISPATCH_DENIED', role, {
          target_role: String(args.target_role ?? ''),
          error: 'ERR_FORBIDDEN_WRITE',
        });
        return {
          isError: true,
          content: [{ type: 'text', text: `ERR_FORBIDDEN_WRITE: Only 'lead' may call room_dispatch_agent (caller: ${role}).` }],
        };
      }
      if (dispatchCountInSession >= MAX_DISPATCHES_PER_TURN) {
        return {
          isError: true,
          content: [{ type: 'text', text: `ERR_DISPATCH_LIMIT: Max ${MAX_DISPATCHES_PER_TURN} sub-agent dispatches per turn reached.` }],
        };
      }
      const targetRole = String(args.target_role ?? '') as RoleId;
      if (!DISPATCHABLE_SUBAGENTS.includes(targetRole)) {
        return {
          isError: true,
          content: [{ type: 'text', text: `ERR_INVALID_ROLE: Cannot dispatch role '${targetRole}'.` }],
        };
      }
      dispatchCountInSession += 1;
      const result = await dispatchSubAgent({
        store,
        dbPath,
        targetRole,
        brief: String(args.brief ?? ''),
        repoRoots,
        dispatchedBy: 'lead',
        dryRun: Boolean(args.dry_run),
      });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    if (name === 'repo_read_untrusted') {
      const repoIdx = typeof args.repo_index === 'number' ? args.repo_index : 0;
      const root = repoRoots[repoIdx];
      if (!root) {
        return { isError: true, content: [{ type: 'text', text: `ERR_NO_REPO_ROOT: No repo root at index ${repoIdx}.` }] };
      }
      const rel = String(args.relative_path);
      const resolvedRoot = path.resolve(root);
      const target = path.resolve(resolvedRoot, rel);
      if (!target.startsWith(resolvedRoot)) {
        return { isError: true, content: [{ type: 'text', text: 'ERR_PATH_TRAVERSAL: Path escapes repo root.' }] };
      }
      const raw = fs.readFileSync(target, 'utf8');
      const envelope = wrapUntrustedRepoData(rel, raw);
      store.appendEvent('UNTRUSTED_REPO_READ', role, {
        repo_index: repoIdx,
        source_path: rel,
        injection_signals_detected: envelope.injection_signals_detected,
      });
      return { content: [{ type: 'text', text: JSON.stringify(envelope, null, 2) }] };
    }

    return { isError: true, content: [{ type: 'text', text: `Unknown tool: ${name}` }] };
  } catch (err) {
    if (err instanceof ForbiddenWriteError) {
      return { isError: true, content: [{ type: 'text', text: err.message }] };
    }
    const message = err instanceof Error ? err.message : String(err);
    return { isError: true, content: [{ type: 'text', text: `ERR_TOOL_EXEC: ${message}` }] };
  }
}

function main(): void {
  const { dbPath, role, repoRoots } = parseArgs(process.argv.slice(2));
  const store = new RoomStore(dbPath);
  const observer = new RoomObserver(store);

  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('Content-Length:')) return;
    let req: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };
    try {
      req = JSON.parse(trimmed);
    } catch {
      return;
    }

    const id = req.id;
    const method = req.method ?? '';

    if (method === 'initialize') {
      sendJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'didyoutestthis-room-mcp', version: '0.1.0' },
        },
      });
      return;
    }
    if (method === 'notifications/initialized') return;
    if (method === 'ping') {
      sendJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      sendJson({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const params = req.params ?? {};
      void handleToolCall(
        store,
        observer,
        dbPath,
        role,
        repoRoots,
        String(params.name ?? ''),
        (params.arguments ?? {}) as Record<string, unknown>
      ).then((result) => {
        sendJson({ jsonrpc: '2.0', id, result });
      });
      return;
    }
    if (id !== undefined && id !== null) {
      sendJson({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  });

  rl.on('close', () => {
    store.close();
  });
}

main();
