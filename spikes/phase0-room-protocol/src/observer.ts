import type { RoomStore } from './room-store.ts';
import type { DebateRecord, LeadArbitrationAction, RoleId, RoomMessage, TaskLedger } from './types.ts';

export interface ObserverConfig {
  /** Soft duration threshold before calling LEAD to arbitrate (NOT a hard turn kill). */
  softTimeThresholdMs: number;
  /** Number of consecutive zero-new-evidence replies before calling LEAD due to stall. */
  stallStreakThreshold: number;
}

export interface DebateCheckResult {
  madeProgress: boolean;
  shouldEscalateToLead: boolean;
  reason: 'progressing' | 'stagnation_no_new_evidence' | 'soft_time_threshold_exceeded';
  debate: DebateRecord;
}

/**
 * Deterministic Room Router & Progress Observer (0 LLM calls).
 * - Implements 0-token wait_for wakeup when awaited artifacts arrive.
 * - Monitors debates by concrete progress (new evidence/claims) & soft time threshold, never blind turn caps.
 */
export class RoomObserver {
  private store: RoomStore;
  private config: ObserverConfig;

  constructor(store: RoomStore, config?: Partial<ObserverConfig>) {
    this.store = store;
    this.config = {
      softTimeThresholdMs: config?.softTimeThresholdMs ?? 120_000,
      stallStreakThreshold: config?.stallStreakThreshold ?? 2,
    };
  }

  /**
   * Called after an artifact is written: wakes ONLY tasks registered with wait_for(artifactKey).
   */
  resolveWaitingTasksForArtifact(artifactKey: string): TaskLedger[] {
    const waitingTasks = this.store.findTasksWaitingForArtifact(artifactKey);
    const woken: TaskLedger[] = [];
    for (const task of waitingTasks) {
      const updated = this.store.upsertTaskLedger({
        ...task,
        status: 'in_progress',
        waiting_for_artifact: null,
      });
      this.store.appendEvent('AGENT_WOKEN_BY_ARTIFACT', 'engine', {
        task_id: task.task_id,
        role_id: task.role_id,
        artifact_key: artifactKey,
      });
      woken.push(updated);
    }
    return woken;
  }

  /**
   * Records a debate reply and evaluates progress deterministically (no blind turn limit).
   */
  recordDebateReply(params: {
    debateId: string;
    senderRole: RoleId;
    body: string;
    evidenceRefs?: string[];
    nowMs?: number;
  }): { message: RoomMessage; evaluation: DebateCheckResult } {
    const debate = this.store.getDebate(params.debateId);
    if (!debate) {
      throw new Error(`Debate not found: ${params.debateId}`);
    }

    const nowMs = params.nowMs ?? Date.now();
    const incomingRefs = params.evidenceRefs ?? [];
    const existingSet = new Set(debate.evidence_refs);
    const brandNewRefs = incomingRefs.filter((r) => !existingSet.has(r));

    const prevMessages = this.store.readMessages({ threadId: `debate:${params.debateId}` });
    const isNearDuplicate = prevMessages.some(
      (m) => m.sender_role === params.senderRole && normalizeText(m.body) === normalizeText(params.body)
    );

    const madeProgress = brandNewRefs.length > 0 && !isNearDuplicate;

    const message = this.store.postMessage({
      threadId: `debate:${params.debateId}`,
      senderRole: params.senderRole,
      targetRole: 'all',
      mode: 'debate_reply',
      body: params.body,
      evidenceRefs: incomingRefs,
    });

    if (madeProgress) {
      debate.evidence_refs = [...existingSet, ...brandNewRefs];
      debate.stall_count = 0;
      debate.last_progress_at_ms = nowMs;
    } else {
      debate.stall_count += 1;
    }

    const elapsedMs = nowMs - debate.opened_at_ms;
    let shouldEscalateToLead = false;
    let reason: DebateCheckResult['reason'] = 'progressing';

    if (debate.stall_count >= this.config.stallStreakThreshold) {
      shouldEscalateToLead = true;
      reason = 'stagnation_no_new_evidence';
    } else if (elapsedMs >= this.config.softTimeThresholdMs) {
      shouldEscalateToLead = true;
      reason = 'soft_time_threshold_exceeded';
    }

    if (shouldEscalateToLead && debate.status === 'open') {
      debate.status = 'escalated_to_lead';
      this.store.appendEvent('DEBATE_ESCALATED_TO_LEAD', 'engine', {
        debate_id: debate.id,
        reason,
        stall_count: debate.stall_count,
        elapsed_ms: elapsedMs,
      });
      this.store.postMessage({
        threadId: `debate:${debate.id}`,
        senderRole: 'engine',
        targetRole: 'lead',
        mode: 'escalation',
        body: `Oda Gözlemcisi: Tartışma '${debate.topic}' için LEAD hakemliği gerekiyor (sebep: ${reason}).`,
        evidenceRefs: debate.evidence_refs,
      });
    }

    this.store.updateDebate(debate);
    return {
      message,
      evaluation: {
        madeProgress,
        shouldEscalateToLead,
        reason,
        debate,
      },
    };
  }

  /**
   * LEAD arbitration outcome on an escalated debate.
   */
  applyLeadArbitration(params: {
    debateId: string;
    action: LeadArbitrationAction;
    guidanceOrQuestion: string;
    participantRoles?: RoleId[];
  }): DebateRecord {
    const debate = this.store.getDebate(params.debateId);
    if (!debate) {
      throw new Error(`Debate not found: ${params.debateId}`);
    }

    if (params.action === 'CONTINUE_WITH_FOCUS') {
      debate.status = 'open';
      debate.stall_count = 0;
    } else if (params.action === 'ARBITRATE') {
      debate.status = 'resolved';
      debate.resolution = params.guidanceOrQuestion;
    } else if (params.action === 'ESCALATE_TO_USER') {
      debate.status = 'waiting_user';
      debate.resolution = params.guidanceOrQuestion;
      for (const role of params.participantRoles ?? []) {
        const active = this.store.getActiveTaskForRole(role);
        if (active) {
          this.store.upsertTaskLedger({
            ...active,
            status: 'waiting',
            waiting_for_artifact: `user-decision:${debate.id}`,
          });
        }
      }
    }

    this.store.updateDebate(debate);
    this.store.postMessage({
      threadId: 'public',
      senderRole: 'lead',
      targetRole: 'all',
      mode: 'decision',
      body: `[LEAD:${params.action}] (${debate.id}) ${params.guidanceOrQuestion}`,
      evidenceRefs: debate.evidence_refs,
    });

    return debate;
  }
}

function normalizeText(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9çğıöşü]+/gi, ' ').trim();
}
