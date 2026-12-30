import type {
  AgentSession,
  Attachment,
  AuthorizationRecord,
  Board,
  Card,
  CardEvent,
  CoreStatus,
  KnowledgeDraft,
  ModelProfile,
  Priority,
  Project,
  ProviderCapabilities,
  PrStatusSnapshot,
  RepoIndexEntry,
  SessionContextInspection,
  SessionEvent,
  SlackRemoteRule,
  SlackScanConfig,
  UsageModelRow,
  UsageSnapshot,
  WorkflowRun,
  WorktreeBinding,
} from '@shared/types';

export class ContextRefreshRequired extends Error {
  constructor(message: string, public readonly revision: string) { super(message); }
}

async function request<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(options?.headers ?? {}) },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 409 && data.code === 'CONTEXT_REFRESH_REQUIRED') {
      throw new ContextRefreshRequired(data.error, data.revision);
    }
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export const api = {
  // Projects & Boards
  getProjects: () => request<{ projects: Project[] }>('/api/projects'),
  createProject: (body: Partial<Project>) =>
    request<{ project: Project }>('/api/projects', { method: 'POST', body: JSON.stringify(body) }),
  getBoards: () => request<{ boards: Board[] }>('/api/boards'),
  updateBoardSettings: (boardId: string, body: Partial<Board>) =>
    request<{ board: Board }>(`/api/boards/${boardId}/settings`, { method: 'PATCH', body: JSON.stringify(body) }),

  // Cards
  getCards: (params: Record<string, string | undefined> = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== '') qs.set(k, v);
    }
    return request<{ cards: Card[] }>(`/api/cards?${qs.toString()}`);
  },
  getCardDetail: (cardId: string) =>
    request<{
      card: Card;
      events: CardEvent[];
      sessions: AgentSession[];
      authorizations: AuthorizationRecord[];
      attachments: Attachment[];
    }>(`/api/cards/${cardId}`),
  createCard: (body: {
    title: string;
    summary?: string;
    description?: string;
    board_id?: string;
    project_id?: string | null;
    status?: CoreStatus;
    priority?: Priority;
    labels?: string[];
  }) => request<{ card: Card }>('/api/cards', { method: 'POST', body: JSON.stringify(body) }),
  updateCard: (cardId: string, body: Record<string, unknown>) =>
    request<{ card: Card }>(`/api/cards/${cardId}`, { method: 'PATCH', body: JSON.stringify(body) }),
  transitionCard: (
    cardId: string,
    body: { target_status: CoreStatus; reason?: string; expected_version?: number; explicit_user_action?: boolean }
  ) => request<{ card: Card }>(`/api/cards/${cardId}/transition`, { method: 'POST', body: JSON.stringify(body) }),
  addComment: (cardId: string, body: string) =>
    request<{ card: Card; event: CardEvent }>(`/api/cards/${cardId}/comments`, {
      method: 'POST',
      body: JSON.stringify({ body }),
    }),
  archiveCard: (cardId: string, archive: boolean) =>
    request<{ card: Card }>(`/api/cards/${cardId}/archive`, {
      method: 'POST',
      body: JSON.stringify({ archive }),
    }),
  triggerCardPrReview: (cardId: string) =>
    request<{ card: Card; session: AgentSession | null; pr_url: string; skill_name: string | null }>(
      `/api/cards/${cardId}/pr-review`,
      { method: 'POST', body: JSON.stringify({}) }
    ),
  uploadAttachment: async (cardId: string, file: File, sessionId?: string): Promise<{ attachment: Attachment }> => {
    const form = new FormData();
    form.append('file', file);
    if (sessionId) form.append('session_id', sessionId);
    const res = await fetch(`/api/cards/${cardId}/attachments`, { method: 'POST', body: form });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `上传附件失败 (${res.status})`);
    return data;
  },
  deleteAttachment: (attachmentId: string) =>
    request<{ ok: boolean }>(`/api/attachments/${attachmentId}`, { method: 'DELETE' }),

  // Sessions & Codex
  getCapabilities: (refresh = false) =>
    request<{ capabilities: ProviderCapabilities; resources: Record<string, unknown> }>(
      `/api/codex/capabilities${refresh ? '?refresh=true' : ''}`
    ),
  getSessions: (cardId?: string) =>
    request<{ sessions: AgentSession[]; resources: Record<string, unknown> }>(
      `/api/sessions${cardId ? `?cardId=${cardId}` : ''}`
    ),
  startWorkSession: (cardId: string, body: Record<string, unknown> = {}) =>
    request<{ session: AgentSession; reused: boolean }>(`/api/cards/${cardId}/sessions/start`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  startStandaloneSession: (body: {
    title?: string;
    session_kind?: 'standalone' | 'review' | 'question';
    cwd?: string;
    repo_paths?: string[];
    model_id?: string;
    reasoning_effort?: string;
    permission_mode?: string;
    approval_mode?: string;
  } = {}) =>
    request<{ session: AgentSession }>('/api/sessions/standalone', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  convertSessionToCard: (sessionId: string, body: Record<string, unknown> = {}) =>
    request<{ card: Card; session: AgentSession; alreadyConverted: boolean }>(
      `/api/sessions/${sessionId}/convert-to-card`,
      { method: 'POST', body: JSON.stringify(body) }
    ),
  ensureSessionWorktrees: (sessionId: string, body: { repo_paths?: string[]; base_branch?: string } = {}) =>
    request<{ session: AgentSession; bindings: WorktreeBinding[] }>(`/api/sessions/${sessionId}/worktrees/ensure`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  validateSessionWorktrees: (sessionId: string) =>
    request<{ all_valid: boolean; results: Array<WorktreeBinding & { valid: boolean; error?: string }> }>(
      `/api/sessions/${sessionId}/worktrees/validate`
    ),
  recoverSessionWorktrees: (sessionId: string) =>
    request<{ session: AgentSession; recovered: string[]; failed: Array<{ worktree_path: string; error: string }> }>(
      `/api/sessions/${sessionId}/worktrees/recover`,
      { method: 'POST', body: '{}' }
    ),
  getSessionContext: (sessionId: string, approvalMode?: string) =>
    request<{ context: SessionContextInspection }>(
      `/api/sessions/${sessionId}/context${approvalMode ? `?approvalMode=${encodeURIComponent(approvalMode)}` : ''}`
    ),
  createQuestionSession: (cardId: string, body: Record<string, unknown> = {}) =>
    request<{ session: AgentSession }>(`/api/cards/${cardId}/sessions/question`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getSessionEvents: (sessionId: string, afterSequence = 0) =>
    request<{ events: SessionEvent[] }>(`/api/sessions/${sessionId}/events?afterSequence=${afterSequence}`),
  getLiveStream: (sessionId: string) =>
    request<{
      stream: {
        session_id: string;
        turn_id: string;
        reasoning: string;
        tools: string[];
        reply: string;
        pending_approval: { request_id: number | string; method: string; title: string; detail: string } | null;
      } | null;
    }>(`/api/sessions/${sessionId}/live-stream`),
  interruptSession: (sessionId: string) =>
    request<{ session: AgentSession }>(`/api/sessions/${sessionId}/interrupt`, { method: 'POST', body: '{}' }),
  respondApproval: (sessionId: string, requestId: number | string, decision: 'accept' | 'decline') =>
    request<{ session: AgentSession }>(`/api/sessions/${sessionId}/approval`, {
      method: 'POST',
      body: JSON.stringify({ request_id: requestId, decision }),
    }),
  confirmSlackReplyDraft: (sessionId: string, eventId: string, text?: string) =>
    request<{ event: SessionEvent; ok: boolean; error?: string }>(
      `/api/sessions/${sessionId}/slack-reply-drafts/${eventId}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify(text !== undefined ? { text } : {}),
      }
    ),
  dismissSlackReplyDraft: (sessionId: string, eventId: string) =>
    request<{ event: SessionEvent }>(
      `/api/sessions/${sessionId}/slack-reply-drafts/${eventId}/dismiss`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      }
    ),
  sendSessionMessage: (sessionId: string, body: Record<string, unknown>) =>
    request<{
      session: AgentSession;
      userEvent: SessionEvent;
      agentEvent: SessionEvent | null;
      statusChangedTo: string | null;
      intentResult: { intent: string; explanation: string; requires_confirmation: boolean; target_status: CoreStatus | null } | null;
    }>(`/api/sessions/${sessionId}/messages`, { method: 'POST', body: JSON.stringify(body) }),
  forkSession: (sessionId: string, body: { event_id?: string; approval_mode?: string } = {}) =>
    request<{ session: AgentSession; nativeForked: boolean }>(`/api/sessions/${sessionId}/fork`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  openLocalFile: (filePath: string, mode: 'open' | 'reveal' = 'open') =>
    request<{ ok: boolean; path: string }>('/api/files/open', {
      method: 'POST',
      body: JSON.stringify({ path: filePath, mode }),
    }),
  reportAgentComplete: (sessionId: string, body: { summary: string; test_results?: string }) =>
    request<{ card: Card }>(`/api/sessions/${sessionId}/report-complete`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  recoverSession: (sessionId: string) =>
    request<{ session: AgentSession }>(`/api/sessions/${sessionId}/recover`, { method: 'POST', body: '{}' }),
  controlSession: (
    sessionId: string,
    action: 'pause' | 'cancel' | 'close' | 'takeover_lease' | 'pin' | 'unpin' | 'archive' | 'unarchive' | 'mark_read'
  ) =>
    request<{ session: AgentSession }>(`/api/sessions/${sessionId}/control`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  grantAuthorization: (cardId: string, body: Record<string, unknown>) =>
    request<{ authorization: AuthorizationRecord }>(`/api/cards/${cardId}/authorizations`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),

  // Model Profiles & Slack
  getModelProfiles: () => request<{ profiles: Array<ModelProfile & { has_credential: boolean }> }>('/api/model-profiles'),
  updateModelProfile: (id: string, body: Record<string, unknown>) =>
    request<{ profile: ModelProfile & { has_credential: boolean } }>(`/api/model-profiles/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  getSlackStatus: () => request<Record<string, unknown>>('/api/slack/status'),
  updateSlackConfig: (body: Partial<SlackScanConfig>) =>
    request<{ config: SlackScanConfig }>('/api/slack/config', { method: 'PATCH', body: JSON.stringify(body) }),
  getSlackRules: () => request<{ rules: SlackRemoteRule[] }>('/api/slack/rules'),
  upsertSlackRule: (body: Partial<SlackRemoteRule>) =>
    request<{ rule: SlackRemoteRule }>('/api/slack/rules', { method: 'POST', body: JSON.stringify(body) }),
  triggerSlackScan: (messages: unknown[] = []) =>
    request<Record<string, unknown>>('/api/slack/scan', {
      method: 'POST',
      body: JSON.stringify({ trigger_type: 'manual', messages }),
    }),

  // Repo Keyword Index
  getRepoIndex: () => request<{ repos: RepoIndexEntry[] }>('/api/repo-index'),
  saveRepoIndex: (repos: RepoIndexEntry[]) =>
    request<{ repos: RepoIndexEntry[] }>('/api/repo-index', { method: 'PUT', body: JSON.stringify({ repos }) }),
  matchRepos: (body: { card_id?: string; text?: string }) =>
    request<{ matches: Array<RepoIndexEntry & { matched_keywords: string[]; score: number }> }>('/api/repo-index/match', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getWorktreePolicy: () => request<{ require_worktree_on_edit: boolean }>('/api/worktree-policy'),
  updateWorktreePolicy: (require_worktree_on_edit: boolean) =>
    request<{ require_worktree_on_edit: boolean }>('/api/worktree-policy', {
      method: 'PATCH',
      body: JSON.stringify({ require_worktree_on_edit }),
    }),

  // Backups
  getBackups: () => request<{ backups: Array<{ backupDir: string; manifest: Record<string, unknown> }> }>('/api/backups'),
  createBackup: () => request<{ backupDir: string; manifest: Record<string, unknown> }>('/api/backups', { method: 'POST' }),

  // Feature 11: PR Status
  getCardPrStatuses: (cardId: string) => request<{ statuses: PrStatusSnapshot[] }>(`/api/cards/${cardId}/pr-status`),
  syncCardPrStatus: (cardId: string, prUrl?: string) =>
    request<{ status: PrStatusSnapshot }>(`/api/cards/${cardId}/pr-status/sync`, {
      method: 'POST',
      body: JSON.stringify(prUrl ? { pr_url: prUrl } : {}),
    }),

  // Feature 12: Workflows
  getWorkflows: (cardId?: string) =>
    request<{ definitions: unknown[]; runs: WorkflowRun[] }>(`/api/workflows${cardId ? `?cardId=${cardId}` : ''}`),
  startWorkflowRun: (workflowName: string, cardId?: string, input?: Record<string, unknown>) =>
    request<{ run: WorkflowRun }>('/api/workflows/runs', {
      method: 'POST',
      body: JSON.stringify({ workflow_name: workflowName, card_id: cardId, input }),
    }),
  confirmWorkflowStep: (runId: string, stepId: string, approved: boolean) =>
    request<{ run: WorkflowRun }>(`/api/workflows/runs/${runId}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ step_id: stepId, approved }),
    }),
  resumeWorkflowRun: (runId: string) =>
    request<{ run: WorkflowRun }>(`/api/workflows/runs/${runId}/resume`, { method: 'POST', body: '{}' }),

  // Feature 13: Knowledge Drafts
  getKnowledgeDrafts: (cardId?: string) =>
    request<{ drafts: KnowledgeDraft[] }>(`/api/knowledge/drafts${cardId ? `?cardId=${cardId}` : ''}`),
  extractKnowledgeDraft: (cardId: string) =>
    request<{ draft: KnowledgeDraft }>(`/api/cards/${cardId}/knowledge-draft`, { method: 'POST', body: '{}' }),
  publishKnowledgeDraft: (
    draftId: string,
    body: { confirm: boolean; markdown_body?: string; target_path?: string; overwrite?: boolean }
  ) =>
    request<{ draft: KnowledgeDraft; alreadyPublished: boolean }>(`/api/knowledge/drafts/${draftId}/publish`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  dismissKnowledgeDraft: (draftId: string) =>
    request<{ draft: KnowledgeDraft }>(`/api/knowledge/drafts/${draftId}/dismiss`, { method: 'POST', body: '{}' }),

  // API Usage Dashboard
  getUsageKeys: (signal?: AbortSignal) =>
    usageRequest<{ keys: number[] }>('/api/usage/keys', { method: 'GET', signal }),
  getUsageSnapshot: (keyId: number, signal?: AbortSignal) =>
    usageRequest<UsageSnapshot>(`/api/usage/keys/${keyId}`, { method: 'GET', signal }),
  syncUsageKey: (key: string, signal?: AbortSignal) =>
    usageRequest<UsageSnapshot>('/api/usage/sync', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}` },
      signal,
    }),
  syncSavedUsageKey: (keyId: number, signal?: AbortSignal) =>
    usageRequest<UsageSnapshot>(`/api/usage/keys/${keyId}/sync`, { method: 'POST', signal }),
  getUsageModels: (keyId: number, startDate: string, endDate: string, signal?: AbortSignal) => {
    const qs = new URLSearchParams({ start_date: startDate, end_date: endDate });
    return usageRequest<{ models: UsageModelRow[] }>(`/api/usage/keys/${keyId}/models?${qs.toString()}`, {
      method: 'GET',
      signal,
    });
  },
};

function formatUsageHttpError(status: number): string {
  if (status === 401) return '认证失败（401），请检查 Key。';
  if (status === 403) return '访问被拒绝（403），请检查 Key 权限或接口访问策略。';
  if (status === 429) return '请求过于频繁（429），请稍后重试。';
  return `查询失败（HTTP ${status}）。`;
}

async function usageRequest<T>(url: string, options?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'error',
    ...options,
    headers: {
      Accept: 'application/json',
      ...(options?.headers ?? {}),
    },
  });
  if (!res.ok) {
    throw new Error(formatUsageHttpError(res.status));
  }
  return (await res.json()) as T;
}
