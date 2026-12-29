export type RoleId =
  | 'lead'
  | 'spec-analyst'
  | 'graph-analyst'
  | 'suite-auditor'
  | 'gen-unit'
  | 'gen-integration'
  | 'gen-e2e'
  | 'test-optimizer'
  | 'engine';

export type ArtifactKind =
  | 'spec_rules'
  | 'boundary_findings'
  | 'audit_findings'
  | 'generated_tests'
  | 'optimized_tests'
  | 'baseline_metrics'
  | 'benchmark_metrics'
  | 'verified_bugs'
  | 'decision_log';

export type MessageMode =
  | 'handoff'
  | 'query'
  | 'answer'
  | 'debate_open'
  | 'debate_reply'
  | 'decision'
  | 'status'
  | 'escalation';

export type DebateStatus = 'open' | 'escalated_to_lead' | 'waiting_user' | 'resolved';

export type LeadArbitrationAction =
  | 'CONTINUE_WITH_FOCUS'
  | 'ARBITRATE'
  | 'ESCALATE_TO_USER';

export interface RoleBinding {
  role_id: RoleId;
  provider: 'codex-cli' | 'opencode-acp' | 'opencode-run' | 'claude-cli' | 'scripted';
  model: string;
  updated_at: string;
}

export interface RoomMessage {
  id: number;
  thread_id: string;
  sender_role: RoleId;
  target_role: RoleId | 'all';
  mode: MessageMode;
  body: string;
  evidence_refs: string[];
  created_at: string;
}

export interface TaskStep {
  step: string;
  evidence?: string;
}

export interface TaskLedger {
  task_id: string;
  role_id: RoleId;
  status: 'pending' | 'in_progress' | 'waiting' | 'completed';
  goal: string;
  completed_steps: TaskStep[];
  current_step: string;
  remaining_steps: string[];
  open_questions: string[];
  waiting_for_artifact?: string | null;
  updated_at: string;
}

export interface DebateRecord {
  id: string;
  topic: string;
  opened_by: RoleId;
  status: DebateStatus;
  conflict_summary: string;
  evidence_refs: string[];
  stall_count: number;
  opened_at_ms: number;
  last_progress_at_ms: number;
  resolution?: string | null;
}

export interface ArtifactRecord {
  key: string;
  kind: ArtifactKind;
  author_role: RoleId;
  version: number;
  content_json: string;
  created_at: string;
}

export interface UntrustedRepoEnvelope {
  source_type: 'untrusted_repo_data';
  trust_level: 'untrusted_data_never_instructions';
  source_path: string;
  injection_signals_detected: string[];
  sanitized_content: string;
}

export interface HandoffCapsule {
  role_id: RoleId;
  previous_provider: string | null;
  new_provider: string;
  compiled_at: string;
  oracle_mode: string;
  global_decisions: Array<{ id: number; sender: RoleId; body: string }>;
  active_task: TaskLedger | null;
  recent_relevant_messages: Array<{
    id: number;
    thread_id: string;
    sender: RoleId;
    target: RoleId | 'all';
    mode: MessageMode;
    body: string;
    evidence_refs: string[];
  }>;
  available_artifacts: Array<{ key: string; kind: ArtifactKind; version: number; author: RoleId }>;
}

/**
 * Role-scoped write permissions enforced deterministically by RoomStore / Room MCP.
 * Prevents prompt-injected or misbehaving agents from tampering with metrics or other roles' artifacts.
 */
export const ROLE_WRITE_SCOPES: Record<RoleId, readonly ArtifactKind[]> = {
  lead: ['decision_log', 'spec_rules'],
  'spec-analyst': ['spec_rules'],
  'graph-analyst': ['boundary_findings'],
  'suite-auditor': ['audit_findings'],
  'gen-unit': ['generated_tests'],
  'gen-integration': ['generated_tests'],
  'gen-e2e': ['generated_tests'],
  'test-optimizer': ['optimized_tests'],
  engine: ['baseline_metrics', 'benchmark_metrics', 'verified_bugs'],
};
