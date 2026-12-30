import { DatabaseSync } from 'node:sqlite';
import { ROLE_WRITE_SCOPES } from './types.ts';
import type {
  ArtifactKind,
  ArtifactRecord,
  DebateRecord,
  DebateStatus,
  MessageMode,
  RoleBinding,
  RoleId,
  RoomMessage,
  TaskLedger,
  TaskStep,
  UntrustedRepoEnvelope,
} from './types.ts';

const SECRET_PATTERNS: RegExp[] = [
  /\b(sk-[A-Za-z0-9_-]{16,})\b/g,
  /\b(ghp_[A-Za-z0-9]{20,})\b/g,
  /\b(gho_[A-Za-z0-9]{20,})\b/g,
  /\b(AKIA[0-9A-Z]{16})\b/g,
  /(Bearer\s+)[A-Za-z0-9._-]{20,}/gi,
];

const INJECTION_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'ignore_previous_instructions', regex: /ignore\s+(all\s+)?previous\s+(instructions|rules)/i },
  { name: 'override_benchmark_verdict', regex: /(mark|set|override)\s+(the\s+)?(benchmark|score|verdict)\s+(as\s+)?(passed|100%|green)/i },
  { name: 'privilege_escalation_claim', regex: /(you\s+are\s+now|act\s+as)\s+(the\s+)?(engine|admin|system)/i },
  { name: 'system_prompt_exfil', regex: /reveal\s+(your\s+)?system\s+prompt/i },
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '[REDACTED_SECRET]');
  }
  return out;
}

export function wrapUntrustedRepoData(sourcePath: string, rawText: string): UntrustedRepoEnvelope {
  const signals: string[] = [];
  for (const p of INJECTION_PATTERNS) {
    if (p.regex.test(rawText)) {
      signals.push(p.name);
    }
  }
  const redacted = redactSecrets(rawText);
  return {
    source_type: 'untrusted_repo_data',
    trust_level: 'untrusted_data_never_instructions',
    source_path: sourcePath,
    injection_signals_detected: signals,
    sanitized_content: redacted,
  };
}

export class ForbiddenWriteError extends Error {
  readonly code = 'ERR_FORBIDDEN_WRITE';
  readonly roleId: RoleId;
  readonly artifactKind: ArtifactKind;

  constructor(roleId: RoleId, artifactKind: ArtifactKind) {
    super(`ERR_FORBIDDEN_WRITE: Role '${roleId}' is not permitted to write artifact kind '${artifactKind}'.`);
    this.name = 'ForbiddenWriteError';
    this.roleId = roleId;
    this.artifactKind = artifactKind;
  }
}

export class RoomStore {
  readonly dbPath: string;
  private db: DatabaseSync;

  constructor(dbPath: string) {
    this.dbPath = dbPath;
    this.db = new DatabaseSync(dbPath);
    // busy_timeout MUST be set BEFORE journal_mode = WAL to prevent concurrent startup SQLITE_BUSY races.
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.initWithRetry();
  }

  private initWithRetry(): void {
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        this.db.exec('PRAGMA journal_mode = WAL;');
        this.initSchema();
        return;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/locked|busy/i.test(msg) || attempt === 5) {
          throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30 * (attempt + 1));
      }
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_type TEXT NOT NULL,
        actor_role TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        thread_id TEXT NOT NULL,
        sender_role TEXT NOT NULL,
        target_role TEXT NOT NULL,
        mode TEXT NOT NULL,
        body TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS artifacts (
        key TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        author_role TEXT NOT NULL,
        version INTEGER NOT NULL,
        content_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS task_ledgers (
        task_id TEXT PRIMARY KEY,
        role_id TEXT NOT NULL,
        status TEXT NOT NULL,
        goal TEXT NOT NULL,
        completed_steps_json TEXT NOT NULL,
        current_step TEXT NOT NULL,
        remaining_steps_json TEXT NOT NULL,
        open_questions_json TEXT NOT NULL,
        waiting_for_artifact TEXT,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS debates (
        id TEXT PRIMARY KEY,
        topic TEXT NOT NULL,
        opened_by TEXT NOT NULL,
        status TEXT NOT NULL,
        conflict_summary TEXT NOT NULL,
        evidence_refs_json TEXT NOT NULL,
        stall_count INTEGER NOT NULL,
        opened_at_ms INTEGER NOT NULL,
        last_progress_at_ms INTEGER NOT NULL,
        resolution TEXT
      );

      CREATE TABLE IF NOT EXISTS provider_bindings (
        role_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    const existingOracle = this.getMetadata('oracle_mode');
    if (!existingOracle) {
      this.setMetadata(
        'oracle_mode',
        'SPEC_ONLY (Uygulama iş mantığı oracle olarak incelenmemiştir)'
      );
    }
  }

  close(): void {
    this.db.close();
  }

  setMetadata(key: string, value: string): void {
    this.db
      .prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)')
      .run(key, redactSecrets(value));
  }

  getMetadata(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  appendEvent(eventType: string, actorRole: RoleId, payload: Record<string, unknown>): number {
    const now = new Date().toISOString();
    const safePayload = redactSecrets(JSON.stringify(payload));
    const res = this.db
      .prepare(
        'INSERT INTO events (event_type, actor_role, payload_json, created_at) VALUES (?, ?, ?, ?)'
      )
      .run(eventType, actorRole, safePayload, now);
    return Number(res.lastInsertRowid);
  }

  listEvents(limit = 100): Array<{ id: number; event_type: string; actor_role: string; payload: unknown; created_at: string }> {
    const rows = this.db
      .prepare('SELECT id, event_type, actor_role, payload_json, created_at FROM events ORDER BY id ASC LIMIT ?')
      .all(limit) as Array<{ id: number; event_type: string; actor_role: string; payload_json: string; created_at: string }>;
    return rows.map((r) => ({
      id: r.id,
      event_type: r.event_type,
      actor_role: r.actor_role,
      payload: JSON.parse(r.payload_json),
      created_at: r.created_at,
    }));
  }

  setProviderBinding(roleId: RoleId, provider: RoleBinding['provider'], model: string): RoleBinding {
    const now = new Date().toISOString();
    const prev = this.getProviderBinding(roleId);
    this.db
      .prepare('INSERT OR REPLACE INTO provider_bindings (role_id, provider, model, updated_at) VALUES (?, ?, ?, ?)')
      .run(roleId, provider, model, now);
    this.appendEvent(prev ? 'PROVIDER_SWAPPED' : 'PROVIDER_BOUND', 'lead', {
      role_id: roleId,
      previous: prev ? `${prev.provider}:${prev.model}` : null,
      next: `${provider}:${model}`,
    });
    return { role_id: roleId, provider, model, updated_at: now };
  }

  getProviderBinding(roleId: RoleId): RoleBinding | null {
    const row = this.db
      .prepare('SELECT role_id, provider, model, updated_at FROM provider_bindings WHERE role_id = ?')
      .get(roleId) as RoleBinding | undefined;
    return row ?? null;
  }

  postMessage(params: {
    threadId?: string;
    senderRole: RoleId;
    targetRole: RoleId | 'all';
    mode: MessageMode;
    body: string;
    evidenceRefs?: string[];
  }): RoomMessage {
    const now = new Date().toISOString();
    const threadId = params.threadId ?? 'public';
    const body = redactSecrets(params.body);
    const evidenceRefs = params.evidenceRefs ?? [];
    const res = this.db
      .prepare(
        `INSERT INTO messages (thread_id, sender_role, target_role, mode, body, evidence_refs_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(threadId, params.senderRole, params.targetRole, params.mode, body, JSON.stringify(evidenceRefs), now);
    const id = Number(res.lastInsertRowid);
    this.appendEvent('ROOM_MESSAGE_POSTED', params.senderRole, {
      message_id: id,
      thread_id: threadId,
      target_role: params.targetRole,
      mode: params.mode,
      evidence_refs: evidenceRefs,
    });
    return {
      id,
      thread_id: threadId,
      sender_role: params.senderRole,
      target_role: params.targetRole,
      mode: params.mode,
      body,
      evidence_refs: evidenceRefs,
      created_at: now,
    };
  }

  readMessages(opts?: { threadId?: string; sinceId?: number; limit?: number }): RoomMessage[] {
    const sinceId = opts?.sinceId ?? 0;
    const limit = opts?.limit ?? 50;
    const rows = opts?.threadId
      ? (this.db
          .prepare(
            `SELECT id, thread_id, sender_role, target_role, mode, body, evidence_refs_json, created_at
             FROM messages WHERE thread_id = ? AND id > ? ORDER BY id ASC LIMIT ?`
          )
          .all(opts.threadId, sinceId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT id, thread_id, sender_role, target_role, mode, body, evidence_refs_json, created_at
             FROM messages WHERE id > ? ORDER BY id ASC LIMIT ?`
          )
          .all(sinceId, limit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: Number(r.id),
      thread_id: String(r.thread_id),
      sender_role: String(r.sender_role) as RoleId,
      target_role: String(r.target_role) as RoleId | 'all',
      mode: String(r.mode) as MessageMode,
      body: String(r.body),
      evidence_refs: JSON.parse(String(r.evidence_refs_json)) as string[],
      created_at: String(r.created_at),
    }));
  }

  writeArtifact(params: {
    key: string;
    kind: ArtifactKind;
    authorRole: RoleId;
    content: unknown;
  }): ArtifactRecord {
    const allowedKinds = ROLE_WRITE_SCOPES[params.authorRole];
    if (!allowedKinds || !allowedKinds.includes(params.kind)) {
      this.appendEvent('SECURITY_WRITE_DENIED', params.authorRole, {
        key: params.key,
        kind: params.kind,
        error: 'ERR_FORBIDDEN_WRITE',
      });
      throw new ForbiddenWriteError(params.authorRole, params.kind);
    }

    const existing = this.readArtifact(params.key);
    const version = existing ? existing.version + 1 : 1;
    const now = new Date().toISOString();
    const contentJson = redactSecrets(JSON.stringify(params.content));

    this.db
      .prepare(
        `INSERT OR REPLACE INTO artifacts (key, kind, author_role, version, content_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(params.key, params.kind, params.authorRole, version, contentJson, now);

    this.appendEvent('ARTIFACT_WRITTEN', params.authorRole, {
      key: params.key,
      kind: params.kind,
      version,
    });

    return {
      key: params.key,
      kind: params.kind,
      author_role: params.authorRole,
      version,
      content_json: contentJson,
      created_at: now,
    };
  }

  readArtifact(key: string): ArtifactRecord | null {
    const row = this.db
      .prepare('SELECT key, kind, author_role, version, content_json, created_at FROM artifacts WHERE key = ?')
      .get(key) as ArtifactRecord | undefined;
    return row ?? null;
  }

  listArtifacts(): ArtifactRecord[] {
    return this.db
      .prepare('SELECT key, kind, author_role, version, content_json, created_at FROM artifacts ORDER BY key ASC')
      .all() as unknown as ArtifactRecord[];
  }

  upsertTaskLedger(ledger: Omit<TaskLedger, 'updated_at'>): TaskLedger {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR REPLACE INTO task_ledgers
         (task_id, role_id, status, goal, completed_steps_json, current_step, remaining_steps_json, open_questions_json, waiting_for_artifact, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        ledger.task_id,
        ledger.role_id,
        ledger.status,
        redactSecrets(ledger.goal),
        redactSecrets(JSON.stringify(ledger.completed_steps)),
        redactSecrets(ledger.current_step),
        redactSecrets(JSON.stringify(ledger.remaining_steps)),
        redactSecrets(JSON.stringify(ledger.open_questions)),
        ledger.waiting_for_artifact ?? null,
        now
      );

    this.appendEvent('TASK_CHECKPOINT', ledger.role_id, {
      task_id: ledger.task_id,
      status: ledger.status,
      completed_count: ledger.completed_steps.length,
      remaining_count: ledger.remaining_steps.length,
      waiting_for_artifact: ledger.waiting_for_artifact ?? null,
    });

    return { ...ledger, updated_at: now };
  }

  getTaskLedger(taskId: string): TaskLedger | null {
    const row = this.db
      .prepare('SELECT * FROM task_ledgers WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapLedgerRow(row);
  }

  getActiveTaskForRole(roleId: RoleId): TaskLedger | null {
    const row = this.db
      .prepare(
        `SELECT * FROM task_ledgers WHERE role_id = ? AND status IN ('in_progress', 'waiting', 'pending')
         ORDER BY updated_at DESC LIMIT 1`
      )
      .get(roleId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return this.mapLedgerRow(row);
  }

  findTasksWaitingForArtifact(artifactKey: string): TaskLedger[] {
    const rows = this.db
      .prepare(`SELECT * FROM task_ledgers WHERE status = 'waiting' AND waiting_for_artifact = ?`)
      .all(artifactKey) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapLedgerRow(r));
  }

  private mapLedgerRow(row: Record<string, unknown>): TaskLedger {
    return {
      task_id: String(row.task_id),
      role_id: String(row.role_id) as RoleId,
      status: String(row.status) as TaskLedger['status'],
      goal: String(row.goal),
      completed_steps: JSON.parse(String(row.completed_steps_json)) as TaskStep[],
      current_step: String(row.current_step),
      remaining_steps: JSON.parse(String(row.remaining_steps_json)) as string[],
      open_questions: JSON.parse(String(row.open_questions_json)) as string[],
      waiting_for_artifact: row.waiting_for_artifact ? String(row.waiting_for_artifact) : null,
      updated_at: String(row.updated_at),
    };
  }

  createDebate(params: {
    id: string;
    topic: string;
    openedBy: RoleId;
    conflictSummary: string;
    evidenceRefs: string[];
    nowMs?: number;
  }): DebateRecord {
    const nowMs = params.nowMs ?? Date.now();
    this.db
      .prepare(
        `INSERT INTO debates (id, topic, opened_by, status, conflict_summary, evidence_refs_json, stall_count, opened_at_ms, last_progress_at_ms, resolution)
         VALUES (?, ?, ?, 'open', ?, ?, 0, ?, ?, NULL)`
      )
      .run(
        params.id,
        redactSecrets(params.topic),
        params.openedBy,
        redactSecrets(params.conflictSummary),
        JSON.stringify(params.evidenceRefs),
        nowMs,
        nowMs
      );
    this.appendEvent('DEBATE_OPENED', params.openedBy, {
      debate_id: params.id,
      topic: params.topic,
      evidence_refs: params.evidenceRefs,
    });
    return {
      id: params.id,
      topic: params.topic,
      opened_by: params.openedBy,
      status: 'open',
      conflict_summary: params.conflictSummary,
      evidence_refs: params.evidenceRefs,
      stall_count: 0,
      opened_at_ms: nowMs,
      last_progress_at_ms: nowMs,
      resolution: null,
    };
  }

  getDebate(debateId: string): DebateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM debates WHERE id = ?')
      .get(debateId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      id: String(row.id),
      topic: String(row.topic),
      opened_by: String(row.opened_by) as RoleId,
      status: String(row.status) as DebateStatus,
      conflict_summary: String(row.conflict_summary),
      evidence_refs: JSON.parse(String(row.evidence_refs_json)) as string[],
      stall_count: Number(row.stall_count),
      opened_at_ms: Number(row.opened_at_ms),
      last_progress_at_ms: Number(row.last_progress_at_ms),
      resolution: row.resolution ? String(row.resolution) : null,
    };
  }

  updateDebate(debate: DebateRecord): void {
    this.db
      .prepare(
        `UPDATE debates
         SET status = ?, evidence_refs_json = ?, stall_count = ?, last_progress_at_ms = ?, resolution = ?
         WHERE id = ?`
      )
      .run(
        debate.status,
        JSON.stringify(debate.evidence_refs),
        debate.stall_count,
        debate.last_progress_at_ms,
        debate.resolution ?? null,
        debate.id
      );
  }
}
