import crypto from 'node:crypto';
import { WorkbenchDatabase } from '../db/database.js';
import type {
  Board,
  BoardAutoTransitionConfig,
  BoardColumnConfig,
  ModelProfile,
  Project,
  RepoIndexEntry,
} from '../../shared/types.js';
import {
  CORE_STATUSES,
  DEFAULT_AUTO_TRANSITIONS,
  DEFAULT_BOARD_COLUMNS,
} from '../../shared/state-machine.js';
import { nowUtcIso } from '../../shared/time.js';
import { KeychainService } from './keychain.js';

export class BoardService {
  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly keychain: KeychainService
  ) {}

  // --- Projects ---

  public listProjects(includeArchived = false): Project[] {
    const sql = includeArchived
      ? 'SELECT * FROM projects WHERE deleted_at IS NULL ORDER BY created_at ASC'
      : 'SELECT * FROM projects WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY created_at ASC';
    const rows = this.wbDb.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map(rowToProject);
  }

  public getProject(id: string): Project | null {
    const row = this.wbDb.db
      .prepare('SELECT * FROM projects WHERE id = ? AND deleted_at IS NULL')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToProject(row) : null;
  }

  public createProject(input: {
    name: string;
    description?: string;
    repository_refs?: string[];
    default_branch?: string;
  }): Project {
    if (typeof input?.name !== 'string' || !input.name.trim()) {
      throw new Error('项目名称不能为空');
    }
    const id = `proj-${crypto.randomBytes(4).toString('hex')}`;
    const now = nowUtcIso();
    this.wbDb.db
      .prepare(
        `INSERT INTO projects (id, name, description, repository_refs_json, default_branch, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.name.trim(),
        input.description ?? '',
        JSON.stringify(Array.isArray(input.repository_refs) ? input.repository_refs : []),
        input.default_branch ?? 'main',
        now,
        now
      );
    return this.getProject(id)!;
  }

  public updateProject(
    id: string,
    patch: Partial<{
      name: string;
      description: string;
      repository_refs: string[];
      default_branch: string;
      archived_at: string | null;
    }>
  ): Project {
    return this.wbDb.transaction(() => {
      const existing = this.getProject(id);
      if (!existing) throw new Error(`项目不存在：${id}`);
      const nextName = patch.name !== undefined ? String(patch.name).trim() : existing.name;
      if (!nextName) throw new Error('项目名称不能为空');
      const now = nowUtcIso();
      this.wbDb.db
        .prepare(
          `UPDATE projects SET
            name = ?, description = ?, repository_refs_json = ?, default_branch = ?,
            archived_at = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextName,
          patch.description ?? existing.description,
          JSON.stringify(patch.repository_refs ?? existing.repository_refs),
          patch.default_branch ?? existing.default_branch,
          patch.archived_at !== undefined ? patch.archived_at : existing.archived_at,
          now,
          id
        );
      return this.getProject(id)!;
    });
  }

  public softDeleteProject(id: string, reason: string, actor = 'me'): void {
    const existing = this.getProject(id);
    if (!existing) throw new Error(`项目不存在：${id}`);
    const now = nowUtcIso();
    this.wbDb.db
      .prepare('UPDATE projects SET deleted_at = ?, deleted_by = ?, delete_reason = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL')
      .run(now, actor, reason, now, id);
  }

  // --- Boards ---

  public listBoards(projectId?: string): Board[] {
    const rows = projectId
      ? (this.wbDb.db
          .prepare('SELECT * FROM boards WHERE project_id = ? ORDER BY created_at ASC')
          .all(projectId) as Array<Record<string, unknown>>)
      : (this.wbDb.db.prepare('SELECT * FROM boards ORDER BY created_at ASC').all() as Array<
          Record<string, unknown>
        >);
    return rows.map(rowToBoard);
  }

  public getBoard(id: string): Board | null {
    const row = this.wbDb.db.prepare('SELECT * FROM boards WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToBoard(row) : null;
  }

  public createBoard(input: { name: string; project_id?: string | null }): Board {
    if (typeof input?.name !== 'string' || !input.name.trim()) {
      throw new Error('看板名称不能为空');
    }
    const id = `board-${crypto.randomBytes(4).toString('hex')}`;
    const now = nowUtcIso();
    this.wbDb.db
      .prepare(
        `INSERT INTO boards (id, project_id, name, columns_json, auto_transitions_json, default_filter_json, default_sort, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.project_id ?? null,
        input.name.trim(),
        JSON.stringify(DEFAULT_BOARD_COLUMNS),
        JSON.stringify(DEFAULT_AUTO_TRANSITIONS),
        JSON.stringify({ archiveScope: 'active' }),
        'default',
        now,
        now
      );
    return this.getBoard(id)!;
  }

  /**
   * Sec 4.2 & 17.5: Update board column labels/order/visibility and auto-transition settings.
   * Core status keys cannot be removed or invented. Changes are recorded in board_events.
   */
  public updateBoardSettings(
    boardId: string,
    patch: {
      name?: string;
      columns?: BoardColumnConfig[];
      auto_transitions?: Partial<BoardAutoTransitionConfig>;
      default_filter?: Record<string, unknown>;
      default_sort?: string;
    },
    actor = 'me'
  ): Board {
    return this.wbDb.transaction(() => {
      const existing = this.getBoard(boardId);
      if (!existing) throw new Error(`看板不存在：${boardId}`);

      let nextColumns = existing.columns;
      if (patch.columns) {
        if (!Array.isArray(patch.columns)) {
          throw new Error('columns 必须为数组');
        }
        // Validate that all core statuses remain present, no custom statuses, and no duplicates
        const seen = new Set(patch.columns.map((c) => c.status));
        if (seen.size !== patch.columns.length) {
          throw new Error('看板列状态不可重复');
        }
        for (const s of CORE_STATUSES) {
          if (!seen.has(s)) {
            throw new Error(`核心状态 ${s} 不可删除`);
          }
        }
        for (const col of patch.columns) {
          if (!CORE_STATUSES.includes(col.status)) {
            throw new Error(`MVP 不允许创建无核心状态语义的自定义状态：${col.status}`);
          }
        }
        nextColumns = [...patch.columns].sort((a, b) => a.order - b.order);
      }

      if (patch.auto_transitions !== undefined) {
        if (
          !patch.auto_transitions ||
          typeof patch.auto_transitions !== 'object' ||
          Array.isArray(patch.auto_transitions)
        ) {
          throw new Error('auto_transitions 必须为对象');
        }
        for (const [k, v] of Object.entries(patch.auto_transitions)) {
          if (v !== undefined && typeof v !== 'boolean') {
            throw new Error(`auto_transitions.${k} 必须为布尔值`);
          }
        }
      }

      const nextAuto: BoardAutoTransitionConfig = {
        ...existing.auto_transitions,
        ...(patch.auto_transitions ?? {}),
      };

      let nextName = existing.name;
      if (patch.name !== undefined) {
        nextName = String(patch.name).trim();
        if (!nextName) {
          throw new Error('看板名称不能为空');
        }
      }

      const now = nowUtcIso();
      this.wbDb.db
        .prepare(
          `UPDATE boards SET
            name = ?, columns_json = ?, auto_transitions_json = ?,
            default_filter_json = ?, default_sort = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(
          nextName,
          JSON.stringify(nextColumns),
          JSON.stringify(nextAuto),
          JSON.stringify(patch.default_filter ?? existing.default_filter),
          patch.default_sort ?? existing.default_sort,
          now,
          boardId
        );

      this.wbDb.db
        .prepare(
          `INSERT INTO board_events (id, board_id, event_type, actor, old_value_json, new_value_json, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          `bevt-${crypto.randomUUID()}`,
          boardId,
          'board_settings_updated',
          actor,
          JSON.stringify({ columns: existing.columns, auto_transitions: existing.auto_transitions }),
          JSON.stringify({ columns: nextColumns, auto_transitions: nextAuto }),
          now
        );

      return this.getBoard(boardId)!;
    });
  }

  // --- Model Profiles (Sec 4.8 & 6.4 strict isolation) ---

  public listModelProfiles(): Array<ModelProfile & { has_credential: boolean }> {
    const rows = this.wbDb.db
      .prepare('SELECT * FROM model_profiles ORDER BY kind ASC, created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const p = rowToModelProfile(r);
      return { ...p, has_credential: this.keychain.hasSecret(p.credential_ref) };
    });
  }

  public getModelProfile(id: string): ModelProfile | null {
    const row = this.wbDb.db.prepare('SELECT * FROM model_profiles WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToModelProfile(row) : null;
  }

  public getModelProfileByKind(kind: ModelProfile['kind']): ModelProfile | null {
    const row = this.wbDb.db
      .prepare('SELECT * FROM model_profiles WHERE kind = ? ORDER BY enabled DESC, updated_at DESC LIMIT 1')
      .get(kind) as Record<string, unknown> | undefined;
    return row ? rowToModelProfile(row) : null;
  }

  /**
   * Sec 4.8 & 6.4: Updating slack_model_profile NEVER modifies codex_provider_profile and vice versa.
   * API Key is written ONLY to OS Keychain, never DB.
   */
  public updateModelProfile(
    id: string,
    patch: {
      name?: string;
      provider?: string;
      base_url?: string;
      model?: string;
      timeout_ms?: number;
      max_concurrency?: number;
      reasoning_params?: Record<string, unknown>;
      enabled?: boolean;
      allow_remote_api?: boolean;
      remote_policy_acknowledged?: boolean;
      remote_data_policy_known?: boolean;
      credential_ref?: string | null;
      api_key?: string; // transient only -> keychain
    },
    _actor = 'me'
  ): ModelProfile & { has_credential: boolean } {
    for (const [k, v] of [
      ['enabled', patch.enabled],
      ['allow_remote_api', patch.allow_remote_api],
      ['remote_policy_acknowledged', patch.remote_policy_acknowledged],
      ['remote_data_policy_known', patch.remote_data_policy_known],
    ] as const) {
      if (v !== undefined && typeof v !== 'boolean') {
        throw new Error(`${k} 必须为布尔值`);
      }
    }
    if (patch.timeout_ms !== undefined && (!Number.isInteger(patch.timeout_ms) || patch.timeout_ms <= 0)) {
      throw new Error('timeout_ms 必须为正整数');
    }
    if (patch.max_concurrency !== undefined && (!Number.isInteger(patch.max_concurrency) || patch.max_concurrency <= 0)) {
      throw new Error('max_concurrency 必须为正整数');
    }

    return this.wbDb.transaction(() => {
      const existing = this.getModelProfile(id);
      if (!existing) throw new Error(`模型配置不存在：${id}`);

      const nextBaseUrl = patch.base_url ?? existing.base_url;
      const execution_location = inferExecutionLocation(nextBaseUrl);
      const allowRemote = patch.allow_remote_api ?? existing.allow_remote_api;
      const policyAck = patch.remote_policy_acknowledged ?? existing.remote_policy_acknowledged;
      const dataPolicyKnown = patch.remote_data_policy_known ?? existing.remote_data_policy_known;

      // Only enforce remote policy guard when explicitly configuring a third-party remote HTTP URL (not local Codex App Server)
      if (
        existing.kind === 'slack_model_profile' &&
        allowRemote &&
        execution_location === 'remote_api' &&
        !nextBaseUrl.startsWith('stdio://')
      ) {
        if (!policyAck || !dataPolicyKnown) {
          throw new Error('启用 Slack 远程 API 前必须确认外发字段/脱敏规则且供应商数据保留与训练政策已知');
        }
      }

      let nextCredRef = patch.credential_ref !== undefined ? patch.credential_ref : existing.credential_ref;
      if (patch.api_key && patch.api_key.trim()) {
        nextCredRef = nextCredRef || `workbench:${existing.kind}:${existing.id}`;
        this.keychain.setSecret(nextCredRef, patch.api_key.trim());
      }

      const now = nowUtcIso();
      const nextVersion = existing.version + 1;

      const res = this.wbDb.db
        .prepare(
          `UPDATE model_profiles SET
            name = ?, provider = ?, base_url = ?, model = ?, execution_location = ?,
            timeout_ms = ?, max_concurrency = ?, reasoning_params_json = ?,
            enabled = ?, allow_remote_api = ?, remote_policy_acknowledged = ?,
            remote_data_policy_known = ?, credential_ref = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ?`
        )
        .run(
          patch.name ?? existing.name,
          patch.provider ?? existing.provider,
          nextBaseUrl,
          patch.model ?? existing.model,
          execution_location,
          patch.timeout_ms ?? existing.timeout_ms,
          patch.max_concurrency ?? existing.max_concurrency,
          JSON.stringify(patch.reasoning_params ?? existing.reasoning_params),
          (patch.enabled ?? existing.enabled) ? 1 : 0,
          allowRemote ? 1 : 0,
          policyAck ? 1 : 0,
          dataPolicyKnown ? 1 : 0,
          nextCredRef,
          nextVersion,
          now,
          id,
          existing.version
        );
      if (Number(res.changes) === 0) {
        throw new Error('模型配置版本冲突，请重试');
      }

      const updated = this.getModelProfile(id)!;
      return { ...updated, has_credential: this.keychain.hasSecret(updated.credential_ref) };
    });
  }

  // --- Repository Keyword Index (Auto-locate local repos from task/prompt keywords) ---

  public getRepoIndex(): RepoIndexEntry[] {
    const row = this.wbDb.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'repo_index'")
      .get() as { value_json: string } | undefined;
    if (row) {
      return JSON.parse(row.value_json) as RepoIndexEntry[];
    }
    const defaults = buildDefaultRepoIndex();
    this.wbDb.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('repo_index', JSON.stringify(defaults), nowUtcIso());
    return defaults;
  }

  public saveRepoIndex(entries: RepoIndexEntry[]): RepoIndexEntry[] {
    if (!Array.isArray(entries)) {
      throw new Error('repos 必须为数组');
    }
    const cleaned: RepoIndexEntry[] = entries
      .filter((e) => e && typeof e === 'object' && typeof e.name === 'string' && typeof e.path === 'string' && e.name.trim() && e.path.trim())
      .map((e) => ({
        id: typeof e.id === 'string' && e.id.trim() ? e.id.trim() : `repo-${crypto.randomBytes(4).toString('hex')}`,
        name: e.name.trim(),
        path: e.path.trim(),
        keywords: Array.from(
          new Set((Array.isArray(e.keywords) ? e.keywords : []).filter((k): k is string => typeof k === 'string').map((k) => k.trim()).filter(Boolean))
        ),
        description: typeof e.description === 'string' ? e.description.trim() : '',
      }));
    this.wbDb.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('repo_index', JSON.stringify(cleaned), nowUtcIso());
    return cleaned;
  }

  public matchReposByText(text: string): Array<RepoIndexEntry & { matched_keywords: string[]; score: number }> {
    const lower = text.toLowerCase();
    const entries = this.getRepoIndex();
    const scored: Array<RepoIndexEntry & { matched_keywords: string[]; score: number }> = [];

    for (const entry of entries) {
      const hits: string[] = [];
      let score = 0;
      if (lower.includes(entry.name.toLowerCase())) {
        hits.push(entry.name);
        score += 3;
      }
      for (const kw of entry.keywords) {
        if (kw && lower.includes(kw.toLowerCase())) {
          if (!hits.includes(kw)) hits.push(kw);
          score += kw.length >= 4 ? 2 : 1;
        }
      }
      if (score > 0) {
        scored.push({ ...entry, matched_keywords: hits, score });
      }
    }

    return scored.sort((a, b) => b.score - a.score);
  }

  public getWorktreePolicy(): { require_worktree_on_edit: boolean } {
    const row = this.wbDb.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'worktree_policy'")
      .get() as { value_json: string } | undefined;
    if (row) return JSON.parse(row.value_json) as { require_worktree_on_edit: boolean };
    return { require_worktree_on_edit: true };
  }

  public updateWorktreePolicy(patch: { require_worktree_on_edit: boolean }): { require_worktree_on_edit: boolean } {
    const next = { require_worktree_on_edit: Boolean(patch.require_worktree_on_edit) };
    this.wbDb.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('worktree_policy', JSON.stringify(next), nowUtcIso());
    return next;
  }
}

function buildDefaultRepoIndex(): RepoIndexEntry[] {
  return [];
}

export function inferExecutionLocation(baseUrl: string): 'local_service' | 'remote_api' {
  const trimmed = baseUrl.trim();
  if (trimmed.startsWith('stdio://')) {
    return 'local_service';
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const host = parsed.hostname.toLowerCase();
      if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]') {
        return 'local_service';
      }
    }
  } catch {
    // Non-URL or invalid URL defaults to remote_api (fail closed for privacy guard)
  }
  return 'remote_api';
}

function rowToProject(r: Record<string, unknown>): Project {
  return {
    id: String(r.id),
    name: String(r.name),
    description: String(r.description ?? ''),
    repository_refs: JSON.parse(String(r.repository_refs_json ?? '[]')),
    default_branch: String(r.default_branch ?? 'main'),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    archived_at: r.archived_at ? String(r.archived_at) : null,
    deleted_at: r.deleted_at ? String(r.deleted_at) : null,
  };
}

function rowToBoard(r: Record<string, unknown>): Board {
  return {
    id: String(r.id),
    project_id: r.project_id ? String(r.project_id) : null,
    name: String(r.name),
    columns: JSON.parse(String(r.columns_json)),
    auto_transitions: JSON.parse(String(r.auto_transitions_json)),
    default_filter: JSON.parse(String(r.default_filter_json ?? '{}')),
    default_sort: String(r.default_sort ?? 'default'),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}

function rowToModelProfile(r: Record<string, unknown>): ModelProfile {
  return {
    id: String(r.id),
    kind: r.kind as ModelProfile['kind'],
    name: String(r.name),
    provider: String(r.provider),
    base_url: String(r.base_url),
    model: String(r.model),
    execution_location: r.execution_location as ModelProfile['execution_location'],
    timeout_ms: Number(r.timeout_ms),
    max_concurrency: Number(r.max_concurrency),
    reasoning_params: JSON.parse(String(r.reasoning_params_json ?? '{}')),
    enabled: Boolean(r.enabled),
    allow_remote_api: Boolean(r.allow_remote_api),
    remote_policy_acknowledged: Boolean(r.remote_policy_acknowledged),
    remote_data_policy_known: Boolean(r.remote_data_policy_known),
    credential_ref: r.credential_ref ? String(r.credential_ref) : null,
    version: Number(r.version),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}
