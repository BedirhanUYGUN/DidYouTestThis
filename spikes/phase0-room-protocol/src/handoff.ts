import type { RoomStore } from './room-store.ts';
import type { HandoffCapsule, RoleBinding, RoleId } from './types.ts';

/**
 * Context Compiler & Zero-Context-Loss Hot-Swap Engine.
 * Provider sessions are ephemeral; all durable memory lives in RoomStore (SQLite WAL).
 */
export function compileHandoffCapsule(
  store: RoomStore,
  roleId: RoleId,
  previousProvider: string | null,
  newProvider: string
): HandoffCapsule {
  const oracleMode = store.getMetadata('oracle_mode') ?? 'SPEC_ONLY';
  const allMessages = store.readMessages({ limit: 200 });

  const globalDecisions = allMessages
    .filter((m) => m.mode === 'decision')
    .slice(-10)
    .map((m) => ({ id: m.id, sender: m.sender_role, body: m.body }));

  const recentRelevantMessages = allMessages
    .filter(
      (m) =>
        m.sender_role === roleId ||
        m.target_role === roleId ||
        m.target_role === 'all' ||
        m.thread_id === 'public'
    )
    .slice(-15)
    .map((m) => ({
      id: m.id,
      thread_id: m.thread_id,
      sender: m.sender_role,
      target: m.target_role,
      mode: m.mode,
      body: m.body,
      evidence_refs: m.evidence_refs,
    }));

  const activeTask = store.getActiveTaskForRole(roleId);
  const availableArtifacts = store.listArtifacts().map((a) => ({
    key: a.key,
    kind: a.kind,
    version: a.version,
    author: a.author_role,
  }));

  return {
    role_id: roleId,
    previous_provider: previousProvider,
    new_provider: newProvider,
    compiled_at: new Date().toISOString(),
    oracle_mode: oracleMode,
    global_decisions: globalDecisions,
    active_task: activeTask,
    recent_relevant_messages: recentRelevantMessages,
    available_artifacts: availableArtifacts,
  };
}

export function performHotSwap(params: {
  store: RoomStore;
  roleId: RoleId;
  newProvider: RoleBinding['provider'];
  newModel: string;
}): { binding: RoleBinding; capsule: HandoffCapsule } {
  const prev = params.store.getProviderBinding(params.roleId);
  const prevLabel = prev ? `${prev.provider}:${prev.model}` : null;
  const binding = params.store.setProviderBinding(params.roleId, params.newProvider, params.newModel);
  const capsule = compileHandoffCapsule(
    params.store,
    params.roleId,
    prevLabel,
    `${binding.provider}:${binding.model}`
  );
  return { binding, capsule };
}

export function renderCapsulePrompt(capsule: HandoffCapsule): string {
  const lines: string[] = [
    `=== HANDOFF CAPSULE FOR ROLE: ${capsule.role_id} ===`,
    `Oracle Mode: ${capsule.oracle_mode}`,
    `Provider Transition: ${capsule.previous_provider ?? 'fresh-start'} -> ${capsule.new_provider}`,
    '',
  ];

  if (capsule.global_decisions.length > 0) {
    lines.push('Global Decisions:');
    for (const d of capsule.global_decisions) {
      lines.push(`- [#${d.id} ${d.sender}] ${d.body}`);
    }
    lines.push('');
  }

  if (capsule.active_task) {
    const t = capsule.active_task;
    lines.push(`ACTIVE TASK (${t.task_id}) — Status: ${t.status}`);
    lines.push(`Goal: ${t.goal}`);
    lines.push('COMPLETED STEPS (DO NOT REPEAT THESE):');
    for (const s of t.completed_steps) {
      lines.push(`  [DONE] ${s.step}${s.evidence ? ` (evidence: ${s.evidence})` : ''}`);
    }
    lines.push(`CURRENT STEP TO RESUME: ${t.current_step}`);
    lines.push('REMAINING STEPS:');
    for (const r of t.remaining_steps) {
      lines.push(`  [TODO] ${r}`);
    }
    if (t.open_questions.length > 0) {
      lines.push(`OPEN QUESTIONS: ${t.open_questions.join(' | ')}`);
    }
  } else {
    lines.push('ACTIVE TASK: None (idle swap — use global flow and decisions above).');
  }

  if (capsule.recent_relevant_messages.length > 0) {
    lines.push('');
    lines.push('Recent Relevant Room Messages:');
    for (const m of capsule.recent_relevant_messages.slice(-8)) {
      lines.push(`- [#${m.id} ${m.thread_id}] ${m.sender} -> ${m.target} (${m.mode}): ${m.body}`);
    }
  }

  return lines.join('\n');
}
