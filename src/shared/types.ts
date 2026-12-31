export type CoreStatus =
  | 'planned'
  | 'in_progress'
  | 'pending_review'
  | 'blocked'
  | 'done'
  | 'canceled';

export type Priority = 'P0' | 'P1' | 'P2' | 'P3' | null;

export type SessionKind = 'work' | 'question' | 'review' | 'verify' | 'standalone';

export type SessionStatus =
  | 'creating'
  | 'idle'
  | 'preparing'
  | 'running'
  | 'queued'
  | 'waiting_user'
  | 'paused'
  | 'failed'
  | 'recoverable'
  | 'unrecoverable'
  | 'completed'
  | 'closed';

export type PermissionMode = 'read_only' | 'local_analysis' | 'local_edit' | 'external_write';

export type ApprovalMode = 'ask' | 'auto' | 'full';

export type ActorType = 'user' | 'agent' | 'system' | 'slack_collector';

export type CardEventType =
  | 'created'
  | 'title_changed'
  | 'description_changed'
  | 'priority_changed'
  | 'repositories_changed'
  | 'metadata_changed'
  | 'status_changed'
  | 'comment_added'
  | 'source_added'
  | 'session_bound'
  | 'session_started'
  | 'session_waiting'
  | 'session_finished'
  | 'worktree_created'
  | 'worktree_removed'
  | 'blocked'
  | 'resumed'
  | 'completed'
  | 'canceled'
  | 'reopened'
  | 'archived'
  | 'unarchived'
  | 'deleted'
  | 'intent_detected'
  | 'authorization_granted'
  | 'authorization_revoked'
  | 'conflict_detected';

export type ModelProfileKind = 'slack_model_profile' | 'codex_provider_profile';
export type ExecutionLocation = 'local_service' | 'remote_api';

export type StatusIntentType =
  | 'start'
  | 'block'
  | 'resume'
  | 'complete'
  | 'cancel'
  | 'reopen'
  | 'read_only'
  | 'ambiguous_complete'
  | 'negated_complete'
  | 'none';

export interface Project {
  id: string;
  name: string;
  description: string;
  repository_refs: string[];
  default_branch: string;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  deleted_at: string | null;
}

export interface BoardColumnConfig {
  status: CoreStatus;
  label: string;
  visible: boolean;
  order: number;
  display_mode?: 'column' | 'entry';
}

export interface BoardAutoTransitionConfig {
  auto_in_progress_on_agent_start: boolean;
  auto_pending_review_on_agent_complete: boolean;
  auto_done_on_user_complete_intent: boolean;
  allow_agent_accept_review: boolean;
}

export interface Board {
  id: string;
  project_id: string | null;
  name: string;
  columns: BoardColumnConfig[];
  auto_transitions: BoardAutoTransitionConfig;
  default_filter: Record<string, unknown>;
  default_sort: string;
  created_at: string;
  updated_at: string;
}

export interface SourceRef {
  id: string;
  source_system: 'slack' | 'github' | 'notion' | 'manual';
  label: string;
  url: string | null;
  summary?: string;
  external_id?: string;
  deleted?: boolean;
  added_at: string;
}

export interface Card {
  id: string;
  project_id: string | null;
  board_id: string;
  title: string;
  summary: string;
  description: string;
  status: CoreStatus;
  priority: Priority;
  created_at: string;
  updated_at: string;
  planned_at: string | null;
  started_at: string | null;
  last_resumed_at: string | null;
  blocked_at: string | null;
  blocked_reason: string | null;
  review_requested_at: string | null;
  completed_at: string | null;
  accepted_at: string | null;
  canceled_at: string | null;
  cancel_reason: string | null;
  due_at: string | null;
  archived_at: string | null;
  deleted_at: string | null;
  labels: string[];
  unread: boolean;
  processed_at: string | null;
  source_refs: SourceRef[];
  repository_refs: string[];
  branch_refs: string[];
  session_refs: string[];
  comment_count: number;
  attachment_count: number;
  external_ids: Record<string, string>;
  human_edited_title: boolean;
  last_event_sequence: number;
  version: number;
}

export interface CardEvent {
  event_id: string;
  card_id: string;
  sequence: number;
  event_type: CardEventType;
  actor_type: ActorType;
  actor_name: string;
  source: string;
  old_value: unknown;
  new_value: unknown;
  reason: string | null;
  related_object: Record<string, unknown> | null;
  idempotency_key: string | null;
  correlation_id: string | null;
  schema_version: number;
  card_version_before: number;
  card_version_after: number;
  created_at: string;
}

export interface WorktreeBinding {
  repo_path: string;
  worktree_path: string;
  branch: string;
  base_branch: string;
  base_commit_sha: string;
  status: 'active' | 'missing' | 'conflict' | 'removed';
  created_at: string;
}

export interface AgentSession {
  id: string;
  card_id: string | null;
  title?: string | null;
  session_kind: SessionKind;
  parent_session_id: string | null;
  agent_type: 'codex';
  cwd: string | null;
  worktree_path: string | null;
  worktree_bindings?: WorktreeBinding[];
  branch: string | null;
  base_branch: string | null;
  base_commit_sha: string | null;
  status: SessionStatus;
  provider_session_id: string | null;
  provider_thread_id: string | null;
  provider_version: string | null;
  model_profile_id: string | null;
  model_id: string | null;
  requested_model_id?: string | null;
  reasoning_effort: string | null;
  requested_reasoning_effort?: string | null;
  permission_profile_id: string | null;
  task_context_snapshot_id: string | null;
  context_snapshot_sequence: number | null;
  last_event_sequence: number;
  last_message_at: string | null;
  last_seen_at: string | null;
  permission_mode: PermissionMode;
  write_lease_owner: string | null;
  write_lease_expires_at: string | null;
  failure_reason: string | null;
  recovery_status: 'none' | 'recoverable' | 'unrecoverable';
  recovery_reason: string | null;
  unread_count: number;
  pinned: boolean;
  archived: boolean;
  created_at: string;
  closed_at: string | null;
  close_reason: string | null;
}

export interface SessionContextInspection {
  session_id: string;
  session_kind: SessionKind;
  card_id: string | null;
  permission_mode: PermissionMode;
  settings: {
    requested_model_id: string | null;
    effective_model_id: string | null;
    model_overridden: boolean;
    requested_reasoning_effort: string | null;
    effective_reasoning_effort: string | null;
    reasoning_overridden: boolean;
    requested_approval_mode: ApprovalMode | null;
    effective_approval_policy: string;
    effective_sandbox_policy: string;
  };
  repos: {
    cwd: string | null;
    bound_repos: string[];
    worktree_path: string | null;
    worktree_bindings: WorktreeBinding[];
  };
  tools: {
    workbench_tools: string[];
    native_codex_tools_enabled: boolean;
    mcp_servers: string[];
    skills_count: number;
  };
  workbench_additions: Array<{
    label: string;
    content: string;
    redactions_count: number;
  }>;
  turn_injections: Array<{
    sequence: number;
    created_at: string;
    user_preview: string;
    injected_context: string | null;
    injected_chars: number;
    redactions_count: number;
    requested_model_id: string | null;
    effective_model_id: string | null;
    requested_reasoning_effort: string | null;
    effective_reasoning_effort: string | null;
  }>;
  redacted: boolean;
}

export interface SessionEvent {
  id: string;
  session_id: string;
  sequence: number;
  event_type:
    | 'user_message'
    | 'agent_message'
    | 'agent_delta'
    | 'tool_call'
    | 'tool_result'
    | 'approval_request'
    | 'approval_response'
    | 'terminal_output'
    | 'status_change'
    | 'intent_suggestion'
    | 'slack_reply_draft'
    | 'error';
  payload: Record<string, unknown>;
  created_at: string;
}

export interface SlackReplyDraftPayload {
  draft_id: string;
  card_id: string;
  pr_url?: string | null;
  channel_id: string;
  thread_ts?: string | null;
  permalink?: string | null;
  recipient_name?: string;
  text: string;
  status: 'pending' | 'sent' | 'dismissed' | 'failed';
  sent_at?: string | null;
  error?: string | null;
}

export interface TaskContextSnapshot {
  id: string;
  card_id: string;
  card_version: number;
  snapshot_sequence: number;
  user_requirements: string;
  confirmed_scope: string;
  prohibitions: string[];
  project_id: string | null;
  repository_path: string | null;
  branch: string | null;
  worktree_path: string | null;
  permission_mode: PermissionMode;
  source_refs: SourceRef[];
  created_at: string;
}

export interface AuthorizationRecord {
  id: string;
  card_id: string;
  session_id: string | null;
  worktree_path: string | null;
  target_paths: string[];
  action_category:
    | 'local_file_edit'
    | 'install_dependency'
    | 'network_read'
    | 'local_commit'
    | 'remote_write'
    | 'pr_operation'
    | 'deploy'
    | 'production_data';
  command_preview: string | null;
  expected_side_effects: string | null;
  network_access: boolean;
  approved_by: string;
  expires_at: string | null;
  revoked_at: string | null;
  created_at: string;
}

export interface ModelProfile {
  id: string;
  kind: ModelProfileKind;
  name: string;
  provider: string;
  base_url: string;
  model: string;
  execution_location: ExecutionLocation;
  timeout_ms: number;
  max_concurrency: number;
  reasoning_params: Record<string, unknown>;
  enabled: boolean;
  allow_remote_api: boolean;
  remote_policy_acknowledged: boolean;
  remote_data_policy_known: boolean;
  credential_ref: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export interface SlackRemoteRule {
  id: string;
  scope_type: 'workspace' | 'channel' | 'dm' | 'project';
  scope_id: string;
  scope_label: string;
  allow_remote_api: boolean;
  reason: string | null;
  created_at: string;
  updated_at: string;
}

export interface SlackScanConfig {
  enabled: boolean;
  timezone: string;
  window_start: string;
  window_end: string;
  interval_minutes: number;
  user_id?: string;
  user_handle: string;
  user_display_name: string;
  custom_sensitive_patterns: string[];
  auto_pr_review?: boolean;
  auto_reply_slack_on_pr_issues?: boolean;
}

export interface Attachment {
  id: string;
  card_id: string;
  session_id: string | null;
  turn_id: string | null;
  file_name: string;
  mime_type: string;
  size_bytes: number;
  is_image: boolean;
  storage_path: string;
  created_at: string;
}

export interface ProviderCapabilities {
  connected: boolean;
  mode: 'live' | 'fallback';
  providerVersion: string;
  protocolVersion: string;
  models: Array<{
    id: string;
    displayName: string;
    inputModalities: string[];
    supportedReasoningEfforts: string[];
    defaultReasoningEffort: string;
  }>;
  skills: Array<{
    name: string;
    description: string;
    path: string;
  }>;
  supportsAttachments: boolean;
  error?: string;
}

export interface RepoIndexEntry {
  id: string;
  name: string;
  path: string;
  keywords: string[];
  description?: string;
}

export interface NaturalLanguageIntentResult {
  raw_text: string;
  intent: StatusIntentType;
  confidence: number;
  requires_confirmation: boolean;
  target_status: CoreStatus | null;
  extracted_reason: string | null;
  explanation: string;
}

export interface UsageMetricsRow {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  cache_creation_tokens?: number;
  total_tokens: number;
  cost: number | null;
  actual_cost: number;
  account_cost: number | null;
}

export interface UsageDailyRow extends UsageMetricsRow {
  date: string;
}

export interface UsageModelRow extends UsageMetricsRow {
  model: string;
}

export interface UsagePayload {
  unit: string;
  planName?: string | null;
  isValid?: boolean | null;
  mode?: string | null;
  balance?: number | null;
  remaining?: number | null;
  usage: {
    total: UsageMetricsRow;
    today: UsageMetricsRow | null;
    average_duration_ms?: number | null;
    rpm?: number | null;
    tpm?: number | null;
  };
  daily_usage: UsageDailyRow[];
  model_stats: UsageModelRow[];
}

export interface UsageSnapshot {
  id: number;
  usage: UsagePayload;
  fetched_at: string;
}

export interface PrStatusSnapshot {
  id: string;
  card_id: string;
  pr_url: string;
  head_sha: string | null;
  base_sha: string | null;
  pr_state: 'open' | 'closed' | 'merged' | 'unknown';
  checks_status: 'pending' | 'passing' | 'failing' | 'unknown';
  checks_summary: string;
  approval_status: 'pending' | 'approved' | 'changes_requested' | 'unknown';
  approved_sha: string | null;
  approvers: string[];
  merge_status: 'unmerged' | 'mergeable' | 'conflicting' | 'merged' | 'unknown';
  merged_at: string | null;
  merge_commit_sha: string | null;
  deployment_status: 'not_deployed' | 'in_progress' | 'deployed' | 'failed' | 'unknown';
  deployment_env: string | null;
  deployed_sha: string | null;
  card_reviewed_sha: string | null;
  commit_matches_review: boolean;
  updated_at: string;
}

export interface WorkflowStepCheckpoint {
  step_id: string;
  step_name: string;
  status: 'pending' | 'running' | 'waiting_confirmation' | 'completed' | 'failed' | 'rejected';
  attempt_count: number;
  side_effect: boolean;
  requires_confirmation: boolean;
  idempotency_key: string;
  output: unknown;
  error: string | null;
  confirmed_by: string | null;
  confirmed_at: string | null;
  updated_at: string;
}

export interface WorkflowRun {
  id: string;
  workflow_name: string;
  card_id: string | null;
  status: 'pending' | 'running' | 'waiting_confirmation' | 'completed' | 'failed' | 'canceled';
  current_step_id: string | null;
  input: Record<string, unknown>;
  steps: WorkflowStepCheckpoint[];
  error: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
}

export interface KnowledgeDraft {
  id: string;
  card_id: string;
  project_id: string | null;
  title: string;
  status: 'draft' | 'published' | 'dismissed';
  sources: SourceRef[];
  decisions: string[];
  evidence: string[];
  open_issues: string[];
  markdown_body: string;
  confirmed_by: string | null;
  published_at: string | null;
  published_path: string | null;
  created_at: string;
  updated_at: string;
}
