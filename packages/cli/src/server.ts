import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  RoomStore,
  buildOracleStamp,
  performHotSwap,
  renderCapsulePrompt,
} from '../../core/src/index.ts';
import type { GateDecision, GateId, ProviderKind, RoleBinding, RoleId } from '../../core/src/index.ts';
import { discoverWorkspace } from '../../discovery/src/index.ts';
import { buildSystemGraph } from '../../graph-engine/src/index.ts';
import {
  detectInstalledProviders,
  listOpenCodeGoModels,
  runClaudeWithRoomMcp,
  runCodexWithRoomMcp,
  runOpenCodeWithRoomMcp,
} from '../../providers/src/index.ts';
import type { LocalProviderProbe } from '../../providers/src/index.ts';
import { WEB_UI_PUBLIC_DIR } from '../../web-ui/src/index.ts';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOM_MCP_SERVER_PATH = path.resolve(__dirname, '../../room-mcp/src/server.ts');

const ALL_ROLES: RoleId[] = [
  'lead',
  'spec-analyst',
  'graph-analyst',
  'suite-auditor',
  'gen-unit',
  'gen-integration',
  'gen-e2e',
  'test-optimizer',
];

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
};

export interface DashboardServerOptions {
  dbPath: string;
  port?: number;
  host?: string;
  initialRepoPaths?: string[];
  skipProviderProbe?: boolean;
}

export interface DashboardServerHandle {
  url: string;
  port: number;
  store: RoomStore;
  close: () => Promise<void>;
}

function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (raw.length > 2_000_000) {
        reject(new Error('Request body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

export function runWorkspaceScanIntoStore(store: RoomStore, repoPaths: string[]) {
  const validPaths = repoPaths.map((p) => path.resolve(p));
  for (const p of validPaths) {
    if (!fs.existsSync(p) || !fs.statSync(p).isDirectory()) {
      throw new Error(`Repo dizini bulunamadı: ${p}`);
    }
  }

  const discovery = discoverWorkspace(validPaths);
  const graph = buildSystemGraph(discovery.repos);

  store.writeArtifact({
    key: 'workspace:discovery',
    kind: 'workspace_discovery',
    authorRole: 'engine',
    content: discovery,
  });
  store.writeArtifact({
    key: 'system:graph',
    kind: 'system_graph',
    authorRole: 'engine',
    content: graph,
  });

  const latestGate3 = store.getLatestApproval('GATE-3');
  const driftSummary =
    discovery.drift.spec_status === 'MISSING_SPECS'
      ? 'Spec bulunamadı (GATE-3 bekleniyor)'
      : `%${discovery.drift.drift_ratio_pct} drift (${discovery.drift.broken_references.length} kırık referans)`;

  store.setOracleStamp(
    buildOracleStamp({
      specSources: discovery.drift.spec_files_scanned,
      driftSummary,
      approvedAt: latestGate3?.decision === 'approved' ? latestGate3.decided_at : null,
    })
  );

  store.postMessage({
    senderRole: 'engine',
    targetRole: 'lead',
    mode: 'status',
    body: `Deterministik keşif & 4 katmanlı grafik tamamlandı: ${discovery.repos.length} repo, ${graph.cross_boundary_gaps.length} çapraz sınır boşluğu, Drift: ${driftSummary}.`,
    evidenceRefs: ['workspace:discovery', 'system:graph'],
  });

  return { discovery, graph };
}

export async function createDashboardServer(opts: DashboardServerOptions): Promise<DashboardServerHandle> {
  fs.mkdirSync(path.dirname(path.resolve(opts.dbPath)), { recursive: true });
  const store = new RoomStore(opts.dbPath);
  const sseClients = new Set<http.ServerResponse>();

  const broadcastUpdate = (reason: string) => {
    const data = `event: update\ndata: ${JSON.stringify({ reason, at: new Date().toISOString() })}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(data);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  let cachedProviders: LocalProviderProbe[] = [];
  let openCodeGoModels: string[] = [
    'opencode-go/deepseek-v4.1-flash-fast',
    'opencode-go/claude-haiku-5-5',
    'opencode-go/gemini-4-argon',
    'opencode-go/kimi-k3.1-pro-fast',
    'opencode-go/glm-5.4',
  ];
  if (!opts.skipProviderProbe) {
    const [probes, models] = await Promise.all([detectInstalledProviders(), listOpenCodeGoModels()]);
    cachedProviders = probes;
    openCodeGoModels = models;
  }

  // Default every unbound role to OpenCode Go (user preference) on first launch
  const defaultModel = openCodeGoModels.includes('opencode-go/deepseek-v4.1-flash-fast')
    ? 'opencode-go/deepseek-v4.1-flash-fast'
    : (openCodeGoModels[0] ?? 'opencode-go/deepseek-v4.1-flash-fast');
  for (const role of ALL_ROLES) {
    if (!store.getProviderBinding(role)) {
      store.setProviderBinding(role, 'opencode-go', defaultModel);
    }
  }

  if (opts.initialRepoPaths && opts.initialRepoPaths.length > 0) {
    runWorkspaceScanIntoStore(store, opts.initialRepoPaths);
  }

  const buildFullState = () => {
    const discArt = store.readArtifact('workspace:discovery');
    const graphArt = store.readArtifact('system:graph');
    const benchArt = store.readArtifact('benchmark:latest');

    const bindings: RoleBinding[] = [];
    for (const role of ALL_ROLES) {
      const b = store.getProviderBinding(role);
      if (b) bindings.push(b);
    }

    return {
      oracle_stamp: store.getOracleStamp(),
      approvals: store.listApprovals(),
      provider_bindings: bindings,
      providers_installed: cachedProviders,
      opencode_go_models: openCodeGoModels,
      discovery: discArt ? JSON.parse(discArt.content_json) : null,
      graph: graphArt ? JSON.parse(graphArt.content_json) : null,
      benchmark: benchArt ? JSON.parse(benchArt.content_json) : null,
      verified_bugs: store.listVerifiedBugs(),
      messages: store.readMessages({ limit: 100 }),
      events: store.listEvents(100),
    };
  };

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, buildFullState());
        return;
      }

      if (method === 'GET' && pathname === '/api/events/stream') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        sseClients.add(res);
        req.on('close', () => {
          sseClients.delete(res);
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/scan') {
        const body = await readJsonBody(req);
        const repoPaths = Array.isArray(body.repo_paths) ? body.repo_paths.map(String) : [];
        if (repoPaths.length === 0) {
          sendJson(res, 400, { error: 'repo_paths dizisi boş olamaz.' });
          return;
        }
        const result = runWorkspaceScanIntoStore(store, repoPaths);
        broadcastUpdate('scan_completed');
        sendJson(res, 200, result);
        return;
      }

      const gateMatch = pathname.match(/^\/api\/gates\/(GATE-[1-5])$/);
      if (method === 'POST' && gateMatch) {
        const gateId = gateMatch[1] as GateId;
        const body = await readJsonBody(req);
        const decision = String(body.decision ?? 'approved') as GateDecision;
        const selectedOption = String(body.selected_option ?? 'confirmed');
        const summary = String(body.summary ?? `${gateId} ${decision}`);
        const approval = store.recordApproval({ gateId, decision, selectedOption, summary });

        if (gateId === 'GATE-3') {
          const currentStamp = store.getOracleStamp();
          store.setOracleStamp({
            ...currentStamp,
            approved_at: decision === 'approved' ? approval.decided_at : null,
          });
        }
        store.postMessage({
          senderRole: 'lead',
          targetRole: 'all',
          mode: 'decision',
          body: `[${gateId}] Kullanıcı kararı: ${decision.toUpperCase()} (${selectedOption})`,
          evidenceRefs: [`approval://${gateId}`],
        });
        broadcastUpdate(`gate_${gateId}`);
        sendJson(res, 200, { ok: true, approval });
        return;
      }

      if (method === 'POST' && pathname === '/api/hot-swap') {
        const body = await readJsonBody(req);
        const roleId = String(body.role_id ?? '') as RoleId;
        const provider = String(body.provider ?? '') as ProviderKind;
        const model = String(body.model ?? 'default');
        if (!ALL_ROLES.includes(roleId)) {
          sendJson(res, 400, { error: `Geçersiz rol: ${roleId}` });
          return;
        }
        const { binding, capsule } = performHotSwap({ store, roleId, newProvider: provider, newModel: model });
        const capsulePrompt = renderCapsulePrompt(capsule);
        store.postMessage({
          senderRole: 'lead',
          targetRole: roleId,
          mode: 'handoff',
          body: `Canlı Hot-Swap tamamlandı: ${roleId} → ${provider}:${model} (Handoff Capsule derlendi).`,
          evidenceRefs: [`hotswap://${roleId}`],
        });
        broadcastUpdate('hot_swap');
        sendJson(res, 200, { ok: true, binding, capsule, capsule_prompt: capsulePrompt });
        return;
      }

      if (method === 'POST' && pathname === '/api/room/message') {
        const body = await readJsonBody(req);
        const text = String(body.body ?? '').trim();
        const invokeLead = Boolean(body.invoke_lead);
        if (!text) {
          sendJson(res, 400, { error: 'Mesaj boş olamaz.' });
          return;
        }
        const msg = store.postMessage({
          senderRole: 'lead',
          targetRole: 'all',
          mode: 'query',
          body: `[KULLANICI → LEAD] ${text}`,
          evidenceRefs: ['user://chat'],
        });
        broadcastUpdate('room_message');

        let leadReply: { ok: boolean; provider: string; model: string; duration_ms: number; error?: string } | null = null;
        if (invokeLead) {
          const leadBinding = store.getProviderBinding('lead') ?? {
            role_id: 'lead' as RoleId,
            provider: 'opencode-go' as ProviderKind,
            model: defaultModel,
            updated_at: new Date().toISOString(),
          };
          const discArt = store.readArtifact('workspace:discovery');
          const repoRoots = discArt
            ? ((JSON.parse(discArt.content_json) as { repos?: Array<{ root_path: string }> }).repos ?? []).map((r) => r.root_path)
            : [];
          const leadPrompt = [
            'Sen DidYouTestThis platformunun LEAD asistanısın. Kullanıcıyla sade, net Türkçe konuş.',
            'Kurallar: Asla PR/branch açma, üretim kodunu değiştirme, metrik uydurma. Önce `room` MCP araçlarıyla `gate_status` ve `graph_query(mode="summary")` bilgilerine bak.',
            `Kullanıcının son mesajı: "${text}"`,
            'Kullanıcının sorusunu net yanıtla ve yanıtını `room_post` (target_role="all", mode="answer") ile odaya yaz.',
          ].join('\n');

          const mcp = {
            serverScriptPath: ROOM_MCP_SERVER_PATH,
            dbPath: opts.dbPath,
            role: 'lead' as RoleId,
            repoRoots,
          };

          let resRun;
          if (leadBinding.provider === 'codex-cli') {
            resRun = await runCodexWithRoomMcp({
              mcp,
              prompt: leadPrompt,
              model: leadBinding.model === 'codex-default' ? undefined : leadBinding.model,
              cwd: repoRoots[0] ?? process.cwd(),
              timeoutMs: 90_000,
            });
          } else if (leadBinding.provider === 'claude-cli') {
            resRun = await runClaudeWithRoomMcp({
              mcp,
              prompt: leadPrompt,
              model: leadBinding.model === 'claude-default' ? undefined : leadBinding.model,
              cwd: repoRoots[0] ?? process.cwd(),
              timeoutMs: 90_000,
            });
          } else {
            resRun = await runOpenCodeWithRoomMcp({
              mcp,
              prompt: leadPrompt,
              model: leadBinding.model,
              timeoutMs: 90_000,
            });
          }

          leadReply = {
            ok: resRun.exitCode === 0,
            provider: leadBinding.provider,
            model: leadBinding.model,
            duration_ms: resRun.durationMs,
            error: resRun.exitCode === 0 ? undefined : resRun.stderr.slice(-300),
          };
          broadcastUpdate('lead_replied');
        }

        sendJson(res, 200, { ok: true, message: msg, lead_reply: leadReply });
        return;
      }

      // Static Web UI files
      if (method === 'GET') {
        const relFile = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolvedPublic = path.resolve(WEB_UI_PUBLIC_DIR);
        const target = path.resolve(resolvedPublic, relFile);
        if (!target.startsWith(resolvedPublic) || !fs.existsSync(target) || !fs.statSync(target).isFile()) {
          sendJson(res, 404, { error: 'Not found' });
          return;
        }
        const ext = path.extname(target).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream' });
        fs.createReadStream(target).pipe(res);
        return;
      }

      sendJson(res, 405, { error: 'Method not allowed' });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  const host = opts.host ?? '127.0.0.1';
  const listenPort = opts.port ?? 4317;

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, host, () => resolve());
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : listenPort;
  const url = `http://${host}:${actualPort}`;

  return {
    url,
    port: actualPort,
    store,
    close: async () => {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      store.close();
    },
  };
}
