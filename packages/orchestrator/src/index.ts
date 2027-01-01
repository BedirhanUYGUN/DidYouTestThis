import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RoomStore,
  compileHandoffCapsule,
  renderCapsulePrompt,
} from '../../core/src/index.ts';
import type { ProviderKind, RoleId } from '../../core/src/index.ts';
import { runRoleWithProvider } from '../../providers/src/index.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOM_MCP_SERVER_PATH = path.resolve(__dirname, '../../room-mcp/src/server.ts');

export const DISPATCHABLE_SUBAGENTS: readonly RoleId[] = [
  'spec-analyst',
  'graph-analyst',
  'suite-auditor',
  'gen-unit',
  'gen-integration',
  'gen-e2e',
  'test-optimizer',
];

const ROLE_INSTRUCTIONS: Record<RoleId, string> = {
  lead: 'Sen DidYouTestThis LEAD asistanısın. Kullanıcıyla sade Türkçe konuş, gerekirse `room_dispatch_agent` ile alt ajanları çağır, asla PR/branch açma veya prod kodu değiştirme.',
  'spec-analyst':
    'Sen Spec & Domain Analistisin. Sadece spec ve karar dokümanlarını (`repo_list_files`, `repo_read_untrusted`) inceleyip iş kuralları (BR/FR/UC/RBAC) çıkar; uygulama iş mantığına bakma. Çıktını `artifact_write(kind="spec_rules")` ve `room_post(target_role="lead", mode="answer")` ile bırak.',
  'graph-analyst':
    'Sen Sınır & İlişki Analistisin. `graph_query` ile 4 katmanlı sistem grafiğini ve çapraz sınır boşluklarını incele. Çıktını `artifact_write(kind="boundary_findings")` ve `room_post(target_role="lead", mode="answer")` ile bırak.',
  'suite-auditor':
    'Sen Mevcut Test Denetçisisin. Mevcut test dosyalarının sağlığını, smell/over-mocking ve CI/DB eksiklerini incele. Çıktını `artifact_write(kind="audit_findings")` ve `room_post(target_role="lead", mode="answer")` ile bırak.',
  'gen-unit':
    'Sen Birim & İş Kuralı Test Üreticisisin. Sadece Spec kurallarından (`spec_rules`) ve teknik imzalardan birim test planı/kodu üret. Çıktını `artifact_write(kind="generated_tests")` ve `room_post(target_role="lead", mode="answer")` ile bırak.',
  'gen-integration':
    'Sen Entegrasyon, DB & Çapraz Sınır Test Üreticisisin. `graph_query(mode="cross_boundary_gaps")` ve spec kurallarından servisler arası entegrasyon testleri tasarla. Çıktını `artifact_write(kind="generated_tests")` ve `room_post(target_role="lead", mode="answer")` ile bırak.',
  'gen-e2e':
    'Sen E2E & Kullanıcı Akışı Test Üreticisisin. Use case akışları için Playwright/Maestro senaryoları tasarla. Çıktını `artifact_write(kind="generated_tests")` ve `room_post(target_role="lead", mode="answer")` ile bırak.',
  'test-optimizer':
    'Sen Test Optimizasyoncususun. Yavaş, flaky veya over-mocked mevcut testleri hızlandırıp sağlamlaştırma planı çıkar. Çıktını `artifact_write(kind="optimized_tests")` ve `room_post(target_role="lead", mode="answer")` ile bırak.',
  engine: 'Deterministic engine.',
};

export interface DispatchSubAgentParams {
  store: RoomStore;
  dbPath: string;
  targetRole: RoleId;
  brief: string;
  repoRoots: string[];
  dispatchedBy?: RoleId;
  defaultModel?: string;
  dryRun?: boolean;
  timeoutMs?: number;
}

export interface DispatchSubAgentResult {
  ok: boolean;
  task_id: string;
  target_role: RoleId;
  provider: ProviderKind;
  model: string;
  duration_ms: number;
  exit_code: number | null;
  new_messages_count: number;
  latest_reply: string | null;
  error?: string;
}

export async function dispatchSubAgent(params: DispatchSubAgentParams): Promise<DispatchSubAgentResult> {
  if (!DISPATCHABLE_SUBAGENTS.includes(params.targetRole)) {
    throw new Error(`Role '${params.targetRole}' is not a dispatchable sub-agent.`);
  }

  const binding = params.store.getProviderBinding(params.targetRole) ?? {
    role_id: params.targetRole,
    provider: 'opencode-go' as ProviderKind,
    model: params.defaultModel ?? 'opencode-go/deepseek-v4.1-flash-fast',
    updated_at: new Date().toISOString(),
  };

  const taskId = `TASK-${params.targetRole.toUpperCase()}-${Date.now()}`;
  params.store.upsertTaskLedger({
    task_id: taskId,
    role_id: params.targetRole,
    status: 'in_progress',
    goal: params.brief,
    completed_steps: [],
    current_step: params.brief,
    remaining_steps: ['Bulguları Room MCP ile kaydet ve LEAD\'e özet yanıt dön'],
    open_questions: [],
  });

  const beforeMsgId = params.store.readMessages({ limit: 500 }).at(-1)?.id ?? 0;

  params.store.postMessage({
    senderRole: params.dispatchedBy ?? 'lead',
    targetRole: params.targetRole,
    mode: 'handoff',
    body: `[GÖREV DEVRİ → ${params.targetRole} (${binding.provider}:${binding.model})] ${params.brief}`,
    evidenceRefs: [`task://${taskId}`],
  });

  params.store.appendEvent('SUBAGENT_DISPATCHED', params.dispatchedBy ?? 'lead', {
    task_id: taskId,
    target_role: params.targetRole,
    provider: binding.provider,
    model: binding.model,
  });

  if (params.dryRun) {
    return {
      ok: true,
      task_id: taskId,
      target_role: params.targetRole,
      provider: binding.provider,
      model: binding.model,
      duration_ms: 0,
      exit_code: 0,
      new_messages_count: 1,
      latest_reply: `[DRY-RUN] ${params.targetRole} dispatched on ${binding.provider}:${binding.model}`,
    };
  }

  const capsule = compileHandoffCapsule(
    params.store,
    params.targetRole,
    null,
    `${binding.provider}:${binding.model}`
  );
  const prompt = [
    ROLE_INSTRUCTIONS[params.targetRole],
    '',
    renderCapsulePrompt(capsule),
    '',
    `GÖREV BRIEF'İ (${taskId}): ${params.brief}`,
    'Görevi tamamladığında mutlaka `room_post` (target_role="lead", mode="answer") ve `task_checkpoint` (status="completed") çağır.',
  ].join('\n');

  const res = await runRoleWithProvider({
    provider: binding.provider,
    model: binding.model,
    mcp: {
      serverScriptPath: ROOM_MCP_SERVER_PATH,
      dbPath: params.dbPath,
      role: params.targetRole,
      repoRoots: params.repoRoots,
    },
    prompt,
    cwd: params.repoRoots[0] ?? process.cwd(),
    timeoutMs: params.timeoutMs ?? 90_000,
  });

  const newMsgs = params.store
    .readMessages({ sinceId: beforeMsgId, limit: 50 })
    .filter((m) => m.sender_role === params.targetRole);
  const latestReply = newMsgs.at(-1)?.body ?? null;

  if (res.exitCode === 0 && !latestReply) {
    // Fallback if model replied in stdout text instead of calling room_post
    const fallbackText = res.stdout.trim().slice(-600);
    if (fallbackText) {
      params.store.postMessage({
        senderRole: params.targetRole,
        targetRole: 'lead',
        mode: 'answer',
        body: fallbackText,
        evidenceRefs: [`task://${taskId}`],
      });
    }
  }

  return {
    ok: res.exitCode === 0,
    task_id: taskId,
    target_role: params.targetRole,
    provider: binding.provider,
    model: binding.model,
    duration_ms: res.durationMs,
    exit_code: res.exitCode,
    new_messages_count: newMsgs.length,
    latest_reply: latestReply,
    error: res.exitCode === 0 ? undefined : res.stderr.slice(-400),
  };
}

export interface CommandParseResult {
  kind: 'direct_repo_paths' | 'lead_instruction';
  resolved_repo_paths: string[];
  referenced_subpaths: string[];
  original_text: string;
}

/**
 * Classifies top-bar user input cleanly:
 * - If EVERY comma-separated token is an existing directory on disk -> direct_repo_paths (scan directly).
 * - Otherwise -> lead_instruction (natural language chat for LEAD, e.g. "docs/ içine bakar mısın?"),
 *   also extracting any mentioned relative subfolder like `docs/` inside currently linked repos!
 */
export function parseTopBarInput(inputText: string, currentRepoRoots: string[]): CommandParseResult {
  const trimmed = inputText.trim();
  const segments = trimmed
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);

  if (segments.length > 0 && segments.every((seg) => isExistingDirectory(seg))) {
    return {
      kind: 'direct_repo_paths',
      resolved_repo_paths: segments.map((s) => path.resolve(s)),
      referenced_subpaths: [],
      original_text: trimmed,
    };
  }

  // Extract relative folder/file mentions like `docs/`, `specs/`, `src/auth` inside natural language
  const referencedSubpaths: string[] = [];
  const tokenRegex = /(?:^|\s)([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]*)+)(?=$|\s|[?!.,;:])/g;
  let match: RegExpExecArray | null = tokenRegex.exec(trimmed);
  while (match) {
    const candidate = match[1].replace(/\/+$/, '');
    for (const root of currentRepoRoots) {
      const full = path.resolve(root, candidate);
      if (full.startsWith(path.resolve(root)) && fs.existsSync(full)) {
        referencedSubpaths.push(candidate);
        break;
      }
    }
    match = tokenRegex.exec(trimmed);
  }

  return {
    kind: 'lead_instruction',
    resolved_repo_paths: [],
    referenced_subpaths: [...new Set(referencedSubpaths)],
    original_text: trimmed,
  };
}

function isExistingDirectory(p: string): boolean {
  if (!p || /\s+içine|\s+bakar|\s+incele|\?/.test(p)) return false;
  try {
    return fs.existsSync(p) && fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export async function runLiveLeadTurn(params: {
  store: RoomStore;
  dbPath: string;
  userMessage: string;
  repoRoots: string[];
  referencedSubpaths?: string[];
  defaultModel?: string;
  timeoutMs?: number;
}): Promise<{ ok: boolean; provider: ProviderKind; model: string; duration_ms: number; error?: string }> {
  const leadBinding = params.store.getProviderBinding('lead') ?? {
    role_id: 'lead' as RoleId,
    provider: 'opencode-go' as ProviderKind,
    model: params.defaultModel ?? 'opencode-go/deepseek-v4.1-flash-fast',
    updated_at: new Date().toISOString(),
  };

  const subfolderHint =
    params.referencedSubpaths && params.referencedSubpaths.length > 0
      ? `Kullanıcı özellikle şu klasör/yolları işaret etti: ${params.referencedSubpaths.join(', ')}. Önce \`repo_list_files\` ve \`repo_read_untrusted\` ile veya \`room_dispatch_agent(target_role="spec-analyst", ...)\` çağırarak incele.`
      : 'Gerektiğinde `repo_list_files`, `repo_read_untrusted`, `graph_query`, `gate_status` ve alt ajan çağırmak için `room_dispatch_agent` araçlarını kullan.';

  const leadPrompt = [
    ROLE_INSTRUCTIONS.lead,
    'Kurallar: Asla PR/branch açma, üretim kodunu değiştirme, metrik uydurma.',
    subfolderHint,
    `Bağlı repo sayısı: ${params.repoRoots.length}`,
    `Kullanıcının mesajı: "${params.userMessage}"`,
    'Bulgularını net ve sade Türkçe olarak `room_post` (target_role="all", mode="answer") ile Ortak Oda\'ya yaz.',
  ].join('\n');

  const beforeId = params.store.readMessages({ limit: 500 }).at(-1)?.id ?? 0;

  const resRun = await runRoleWithProvider({
    provider: leadBinding.provider,
    model: leadBinding.model,
    mcp: {
      serverScriptPath: ROOM_MCP_SERVER_PATH,
      dbPath: params.dbPath,
      role: 'lead',
      repoRoots: params.repoRoots,
    },
    prompt: leadPrompt,
    cwd: params.repoRoots[0] ?? process.cwd(),
    timeoutMs: params.timeoutMs ?? 120_000,
  });

  // If LEAD replied only via stdout text without calling room_post, capture a clean readable message into the room
  const postedByLead = params.store
    .readMessages({ sinceId: beforeId, limit: 50 })
    .some((m) => m.sender_role === 'lead' && m.mode === 'answer');

  if (resRun.exitCode === 0 && !postedByLead) {
    const extracted = extractReadableStdout(resRun.stdout);
    if (extracted) {
      params.store.postMessage({
        senderRole: 'lead',
        targetRole: 'all',
        mode: 'answer',
        body: extracted,
        evidenceRefs: ['lead://live-turn'],
      });
    }
  }

  return {
    ok: resRun.exitCode === 0,
    provider: leadBinding.provider,
    model: leadBinding.model,
    duration_ms: resRun.durationMs,
    error: resRun.exitCode === 0 ? undefined : resRun.stderr.slice(-400),
  };
}

function extractReadableStdout(raw: string): string {
  const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const textParts: string[] = [];
  for (const line of lines) {
    try {
      const obj = JSON.parse(line) as Record<string, unknown>;
      if (obj.type === 'text' && typeof obj.part === 'object' && obj.part) {
        const partText = (obj.part as Record<string, unknown>).text;
        if (typeof partText === 'string') textParts.push(partText);
      } else if (obj.type === 'item.completed' && typeof obj.item === 'object' && obj.item) {
        const itemText = (obj.item as Record<string, unknown>).text;
        if (typeof itemText === 'string') textParts.push(itemText);
      } else if (typeof obj.result === 'string') {
        textParts.push(obj.result);
      }
    } catch {
      // ignore non-json line
    }
  }
  const joined = textParts.join('\n').trim();
  return joined ? joined.slice(0, 2000) : raw.trim().slice(-1200);
}
