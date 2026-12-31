-- Personal Agent Workbench SQLite Schema v2
-- WAL mode enabled at connection time. All timestamps stored in UTC ISO-8601.

CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL,
  checksum TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  repository_refs_json TEXT NOT NULL DEFAULT '[]',
  default_branch TEXT NOT NULL DEFAULT 'main',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  archived_at TEXT,
  deleted_at TEXT,
  deleted_by TEXT,
  delete_reason TEXT
);

CREATE TABLE IF NOT EXISTS boards (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  name TEXT NOT NULL,
  columns_json TEXT NOT NULL,
  auto_transitions_json TEXT NOT NULL,
  default_filter_json TEXT NOT NULL DEFAULT '{}',
  default_sort TEXT NOT NULL DEFAULT 'default',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS board_events (
  id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL REFERENCES boards(id),
  event_type TEXT NOT NULL,
  actor TEXT NOT NULL,
  old_value_json TEXT,
  new_value_json TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cards (
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES projects(id),
  board_id TEXT NOT NULL REFERENCES boards(id),
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  priority TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  planned_at TEXT,
  started_at TEXT,
  last_resumed_at TEXT,
  blocked_at TEXT,
  blocked_reason TEXT,
  review_requested_at TEXT,
  completed_at TEXT,
  accepted_at TEXT,
  canceled_at TEXT,
  cancel_reason TEXT,
  due_at TEXT,
  archived_at TEXT,
  deleted_at TEXT,
  deleted_by TEXT,
  delete_reason TEXT,
  labels_json TEXT NOT NULL DEFAULT '[]',
  unread INTEGER NOT NULL DEFAULT 0,
  processed_at TEXT,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  repository_refs_json TEXT NOT NULL DEFAULT '[]',
  branch_refs_json TEXT NOT NULL DEFAULT '[]',
  session_refs_json TEXT NOT NULL DEFAULT '[]',
  comment_count INTEGER NOT NULL DEFAULT 0,
  attachment_count INTEGER NOT NULL DEFAULT 0,
  external_ids_json TEXT NOT NULL DEFAULT '{}',
  human_edited_title INTEGER NOT NULL DEFAULT 0,
  last_event_sequence INTEGER NOT NULL DEFAULT 0,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS idx_cards_board_status ON cards(board_id, status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_cards_project ON cards(project_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_cards_status_priority ON cards(status, priority);
CREATE INDEX IF NOT EXISTS idx_cards_updated ON cards(updated_at DESC);

CREATE TABLE IF NOT EXISTS card_events (
  event_id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  actor_type TEXT NOT NULL,
  actor_name TEXT NOT NULL,
  source TEXT NOT NULL,
  old_value_json TEXT,
  new_value_json TEXT,
  reason TEXT,
  related_object_json TEXT,
  idempotency_key TEXT,
  correlation_id TEXT,
  schema_version INTEGER NOT NULL DEFAULT 1,
  card_version_before INTEGER NOT NULL,
  card_version_after INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(card_id, sequence)
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_card_events_idempotency
  ON card_events(card_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_card_events_card_seq ON card_events(card_id, sequence ASC);

CREATE TABLE IF NOT EXISTS source_messages (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  dm_id TEXT,
  message_ts TEXT NOT NULL,
  thread_ts TEXT,
  thread_root_ts TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  edited_at TEXT,
  deleted_at TEXT,
  permalink TEXT,
  summary TEXT NOT NULL DEFAULT '',
  relevance_decision TEXT NOT NULL,
  relevance_rule TEXT,
  skip_reason TEXT,
  model_name TEXT,
  model_version TEXT,
  processed INTEGER NOT NULL DEFAULT 0,
  card_id TEXT REFERENCES cards(id),
  dedupe_key TEXT NOT NULL,
  scan_run_id TEXT,
  processing_status TEXT NOT NULL DEFAULT 'processed',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(provider, workspace_id, channel_id, message_ts, revision)
);

CREATE INDEX IF NOT EXISTS idx_source_messages_dedupe ON source_messages(dedupe_key);
CREATE INDEX IF NOT EXISTS idx_source_messages_card ON source_messages(card_id);

CREATE TABLE IF NOT EXISTS slack_checkpoints (
  channel_key TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  last_ts TEXT NOT NULL,
  last_scan_run_id TEXT,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS slack_scan_runs (
  scan_run_id TEXT PRIMARY KEY,
  trigger_type TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  start_cursor TEXT,
  end_cursor TEXT,
  last_safe_checkpoint TEXT,
  fetched_count INTEGER NOT NULL DEFAULT 0,
  prefilter_passed_count INTEGER NOT NULL DEFAULT 0,
  deduped_count INTEGER NOT NULL DEFAULT 0,
  model_judged_count INTEGER NOT NULL DEFAULT 0,
  cards_created_count INTEGER NOT NULL DEFAULT 0,
  cards_updated_count INTEGER NOT NULL DEFAULT 0,
  skipped_count INTEGER NOT NULL DEFAULT 0,
  failed_count INTEGER NOT NULL DEFAULT 0,
  rate_limit_info TEXT,
  error_message TEXT
);

CREATE TABLE IF NOT EXISTS slack_remote_rules (
  id TEXT PRIMARY KEY,
  scope_type TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  scope_label TEXT NOT NULL,
  allow_remote_api INTEGER NOT NULL DEFAULT 0,
  reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(scope_type, scope_id)
);

CREATE TABLE IF NOT EXISTS agent_sessions (
  id TEXT PRIMARY KEY,
  card_id TEXT REFERENCES cards(id),
  title TEXT,
  session_kind TEXT NOT NULL,
  parent_session_id TEXT REFERENCES agent_sessions(id),
  agent_type TEXT NOT NULL DEFAULT 'codex',
  cwd TEXT,
  worktree_path TEXT,
  worktree_bindings_json TEXT NOT NULL DEFAULT '[]',
  branch TEXT,
  base_branch TEXT,
  base_commit_sha TEXT,
  status TEXT NOT NULL,
  provider_session_id TEXT,
  provider_thread_id TEXT,
  provider_version TEXT,
  model_profile_id TEXT,
  model_id TEXT,
  requested_model_id TEXT,
  reasoning_effort TEXT,
  requested_reasoning_effort TEXT,
  permission_profile_id TEXT,
  approval_mode TEXT,
  task_context_snapshot_id TEXT,
  context_snapshot_sequence INTEGER,
  last_event_sequence INTEGER NOT NULL DEFAULT 0,
  last_message_at TEXT,
  last_seen_at TEXT,
  permission_mode TEXT NOT NULL DEFAULT 'read_only',
  write_lease_owner TEXT,
  write_lease_expires_at TEXT,
  failure_reason TEXT,
  recovery_status TEXT NOT NULL DEFAULT 'none',
  recovery_reason TEXT,
  unread_count INTEGER NOT NULL DEFAULT 0,
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  closed_at TEXT,
  close_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_sessions_card ON agent_sessions(card_id);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON agent_sessions(status);

CREATE TABLE IF NOT EXISTS session_events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES agent_sessions(id),
  sequence INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(session_id, sequence)
);

CREATE INDEX IF NOT EXISTS idx_session_events_seq ON session_events(session_id, sequence ASC);

CREATE TABLE IF NOT EXISTS task_context_snapshots (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  card_version INTEGER NOT NULL,
  snapshot_sequence INTEGER NOT NULL,
  user_requirements TEXT NOT NULL,
  confirmed_scope TEXT NOT NULL DEFAULT '',
  prohibitions_json TEXT NOT NULL DEFAULT '[]',
  project_id TEXT,
  repository_path TEXT,
  branch TEXT,
  worktree_path TEXT,
  permission_mode TEXT NOT NULL,
  source_refs_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS authorizations (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  session_id TEXT REFERENCES agent_sessions(id),
  worktree_path TEXT,
  target_paths_json TEXT NOT NULL DEFAULT '[]',
  action_category TEXT NOT NULL,
  command_preview TEXT,
  expected_side_effects TEXT,
  network_access INTEGER NOT NULL DEFAULT 0,
  approved_by TEXT NOT NULL,
  expires_at TEXT,
  revoked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_auth_card ON authorizations(card_id);

CREATE TABLE IF NOT EXISTS model_profiles (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  provider TEXT NOT NULL,
  base_url TEXT NOT NULL,
  model TEXT NOT NULL,
  execution_location TEXT NOT NULL,
  timeout_ms INTEGER NOT NULL DEFAULT 30000,
  max_concurrency INTEGER NOT NULL DEFAULT 2,
  reasoning_params_json TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1,
  allow_remote_api INTEGER NOT NULL DEFAULT 0,
  remote_policy_acknowledged INTEGER NOT NULL DEFAULT 0,
  remote_data_policy_known INTEGER NOT NULL DEFAULT 0,
  credential_ref TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS model_call_logs (
  id TEXT PRIMARY KEY,
  model_profile_id TEXT NOT NULL REFERENCES model_profiles(id),
  profile_version INTEGER NOT NULL,
  execution_location TEXT NOT NULL,
  redaction_rule_version TEXT,
  outbound_policy_basis TEXT,
  outcome TEXT NOT NULL,
  error_message TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS attachments (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  session_id TEXT REFERENCES agent_sessions(id),
  turn_id TEXT,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  is_image INTEGER NOT NULL DEFAULT 0,
  storage_path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_attachments_card ON attachments(card_id);

CREATE TABLE IF NOT EXISTS webhook_receipts (
  replay_id TEXT NOT NULL,
  source TEXT NOT NULL,
  received_at TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  PRIMARY KEY (source, replay_id)
);

CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_usage_snapshots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  api_key_hash TEXT NOT NULL UNIQUE,
  credential_ref TEXT,
  payload TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pr_status_snapshots (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  pr_url TEXT NOT NULL,
  head_sha TEXT,
  base_sha TEXT,
  pr_state TEXT NOT NULL DEFAULT 'unknown',
  checks_status TEXT NOT NULL DEFAULT 'unknown',
  checks_summary TEXT NOT NULL DEFAULT '',
  approval_status TEXT NOT NULL DEFAULT 'unknown',
  approved_sha TEXT,
  approvers_json TEXT NOT NULL DEFAULT '[]',
  merge_status TEXT NOT NULL DEFAULT 'unknown',
  merged_at TEXT,
  merge_commit_sha TEXT,
  deployment_status TEXT NOT NULL DEFAULT 'unknown',
  deployment_env TEXT,
  deployed_sha TEXT,
  card_reviewed_sha TEXT,
  commit_matches_review INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  UNIQUE(card_id, pr_url)
);

CREATE INDEX IF NOT EXISTS idx_pr_status_card ON pr_status_snapshots(card_id);

CREATE TABLE IF NOT EXISTS workflow_runs (
  id TEXT PRIMARY KEY,
  workflow_name TEXT NOT NULL,
  card_id TEXT REFERENCES cards(id),
  status TEXT NOT NULL,
  current_step_id TEXT,
  input_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS workflow_step_checkpoints (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id),
  step_id TEXT NOT NULL,
  step_name TEXT NOT NULL,
  status TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  side_effect INTEGER NOT NULL DEFAULT 0,
  requires_confirmation INTEGER NOT NULL DEFAULT 0,
  idempotency_key TEXT NOT NULL,
  output_json TEXT,
  error TEXT,
  confirmed_by TEXT,
  confirmed_at TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (run_id, step_id)
);

CREATE TABLE IF NOT EXISTS knowledge_drafts (
  id TEXT PRIMARY KEY,
  card_id TEXT NOT NULL REFERENCES cards(id),
  project_id TEXT REFERENCES projects(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'draft',
  sources_json TEXT NOT NULL DEFAULT '[]',
  decisions_json TEXT NOT NULL DEFAULT '[]',
  evidence_json TEXT NOT NULL DEFAULT '[]',
  open_issues_json TEXT NOT NULL DEFAULT '[]',
  markdown_body TEXT NOT NULL,
  confirmed_by TEXT,
  published_at TEXT,
  published_path TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_knowledge_drafts_card ON knowledge_drafts(card_id);
