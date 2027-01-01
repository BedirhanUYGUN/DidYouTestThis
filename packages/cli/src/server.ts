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
  DISPATCHABLE_SUBAGENTS,
  dispatchSubAgent,
  parseTopBarInput,
  runLiveLeadTurn,
} from '../../orchestrator/src/index.ts';
import {
  detectInstalledProviders,
  listOpenCodeModelCatalog,
} from '../../providers/src/index.ts';
import type { LocalProviderProbe, OpenCodeModelCatalog } from '../../providers/src/index.ts';
import { WEB_UI_PUBLIC_DIR } from '../../web-ui/src/index.ts';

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
      if (raw.length > 2_000_000) reject(new Error('Request body too large'));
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
    body: `Deterministik keşif & 4 katmanlı grafik tamamlandı: ${discovery.repos.length} repo, ${discovery.drift.spec_files_scanned.length} spec dosyası, ${graph.summary.spec_rules} kural, ${graph.cross_boundary_gaps.length} çapraz sınır boşluğu.`,
    evidenceRefs: ['workspace:discovery', 'system:graph'],
  });

  return { discovery, graph };
}

function getLinkedRepoRoots(store: RoomStore): string[] {
  const discArt = store.readArtifact('workspace:discovery');
  if (!discArt) return [];
  try {
    const parsed = JSON.parse(discArt.content_json) as { repos?: Array<{ root_path: string }> };
    return (parsed.repos ?? []).map((r) => r.root_path);
  } catch {
    return [];
  }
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
  let modelCatalog: OpenCodeModelCatalog = {
    opencode_go: [
      'opencode-go/deepseek-v4-pro',
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/deepseek-v4.1-flash-fast',
      'opencode-go/claude-haiku-5-5',
      'opencode-go/gemini-4-argon',
      'opencode-go/glm-5.4',
      'opencode-go/gpt-6-luna',
      'opencode-go/kimi-k3.1-pro',
      'opencode-go/qwen4-max',
    ],
    opencode_free: ['opencode/deepseek-v4.1-flash-free'],
    openai_oauth: [],
    all: [
      'opencode-go/deepseek-v4-pro',
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/deepseek-v4.1-flash-fast',
      'opencode-go/claude-haiku-5-5',
      'opencode-go/gemini-4-argon',
      'opencode-go/glm-5.4',
      'opencode-go/gpt-6-luna',
      'opencode-go/kimi-k3.1-pro',
      'opencode-go/qwen4-max',
      'opencode/deepseek-v4.1-flash-free',
    ],
    fetched_live: false,
  };

  if (!opts.skipProviderProbe) {
    const [probes, catalog] = await Promise.all([detectInstalledProviders(), listOpenCodeModelCatalog()]);
    cachedProviders = probes;
    modelCatalog = catalog;
  }

  const defaultModel = modelCatalog.opencode_go.includes('opencode-go/deepseek-v4.1-flash-fast')
    ? 'opencode-go/deepseek-v4.1-flash-fast'
    : (modelCatalog.opencode_go[0] ?? 'opencode-go/deepseek-v4.1-flash-fast');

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
      opencode_go_models: modelCatalog.opencode_go,
      model_catalog: modelCatalog,
      discovery: discArt ? JSON.parse(discArt.content_json) : null,
      graph: graphArt ? JSON.parse(graphArt.content_json) : null,
      benchmark: benchArt ? JSON.parse(benchArt.content_json) : null,
      verified_bugs: store.listVerifiedBugs(),
      messages: store.readMessages({ limit: 150 }),
      events: store.listEvents(120),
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
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (method === 'POST' && pathname === '/api/providers/refresh') {
        const [probes, catalog] = await Promise.all([detectInstalledProviders(), listOpenCodeModelCatalog()]);
        cachedProviders = probes;
        modelCatalog = catalog;
        broadcastUpdate('providers_refreshed');
        sendJson(res, 200, { ok: true, providers_installed: cachedProviders, model_catalog: modelCatalog });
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

      /**
       * Smart universal top-bar endpoint:
       * - Accepts literal repo path(s) -> scans workspace AND logs to room.
       * - Accepts natural language (e.g. "docs/ içine bakar mısın?") -> posts straight into LEAD chat,
       *   extracts any referenced subfolders like `docs/`, optionally invokes LEAD live, and signals UI to focus chat!
       */
      if (method === 'POST' && pathname === '/api/command') {
        const body = await readJsonBody(req);
        const text = String(body.input ?? '').trim();
        const invokeLead = body.invoke_lead !== false;
        if (!text) {
          sendJson(res, 400, { error: 'Komut veya mesaj boş olamaz.' });
          return;
        }

        const currentRoots = getLinkedRepoRoots(store);
        const parsed = parseTopBarInput(text, currentRoots);

        if (parsed.kind === 'direct_repo_paths') {
          const result = runWorkspaceScanIntoStore(store, parsed.resolved_repo_paths);
          broadcastUpdate('scan_completed');
          sendJson(res, 200, {
            ok: true,
            kind: 'direct_repo_paths',
            navigate_to: 'overview',
            ...result,
          });
          return;
        }

        const msg = store.postMessage({
          senderRole: 'lead',
          targetRole: 'all',
          mode: 'query',
          body: `[KULLANICI → LEAD] ${parsed.original_text}`,
          evidenceRefs:
            parsed.referenced_subpaths.length > 0
              ? parsed.referenced_subpaths.map((p) => `repo://${p}`)
              : ['user://topbar'],
        });
        broadcastUpdate('room_message');

        let leadReply = null;
        if (invokeLead) {
          leadReply = await runLiveLeadTurn({
            store,
            dbPath: opts.dbPath,
            userMessage: parsed.original_text,
            repoRoots: currentRoots,
            referencedSubpaths: parsed.referenced_subpaths,
            defaultModel,
          });
          broadcastUpdate('lead_replied');
        }

        sendJson(res, 200, {
          ok: true,
          kind: 'lead_instruction',
          navigate_to: 'team',
          referenced_subpaths: parsed.referenced_subpaths,
          message: msg,
          lead_reply: leadReply,
        });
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

      if (method === 'POST' && pathname === '/api/orchestrator/dispatch') {
        const body = await readJsonBody(req);
        const targetRole = String(body.target_role ?? '') as RoleId;
        const brief = String(body.brief ?? '').trim();
        const dryRun = Boolean(body.dry_run);
        if (!DISPATCHABLE_SUBAGENTS.includes(targetRole)) {
          sendJson(res, 400, { error: `Geçersiz alt ajan rolü: ${targetRole}` });
          return;
        }
        if (!brief) {
          sendJson(res, 400, { error: 'Görev brief\'i boş olamaz.' });
          return;
        }
        const result = await dispatchSubAgent({
          store,
          dbPath: opts.dbPath,
          targetRole,
          brief,
          repoRoots: getLinkedRepoRoots(store),
          dispatchedBy: 'lead',
          defaultModel,
          dryRun,
        });
        broadcastUpdate('subagent_dispatched');
        sendJson(res, 200, result);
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
        const currentRoots = getLinkedRepoRoots(store);
        const parsed = parseTopBarInput(text, currentRoots);
        const msg = store.postMessage({
          senderRole: 'lead',
          targetRole: 'all',
          mode: 'query',
          body: `[KULLANICI → LEAD] ${text}`,
          evidenceRefs: ['user://chat'],
        });
        broadcastUpdate('room_message');

        let leadReply = null;
        if (invokeLead) {
          leadReply = await runLiveLeadTurn({
            store,
            dbPath: opts.dbPath,
            userMessage: text,
            repoRoots: currentRoots,
            referencedSubpaths: parsed.referenced_subpaths,
            defaultModel,
          });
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
