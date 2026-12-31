import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { WorkbenchDatabase } from '../db/database.js';
import type {
  ActorType,
  Card,
  CardEvent,
  CardEventType,
  CoreStatus,
  Priority,
  SourceRef,
} from '../../shared/types.js';
import { CORE_STATUSES, validateStatusTransition } from '../../shared/state-machine.js';
import { nowUtcIso } from '../../shared/time.js';
import { BoardService } from './board-service.js';

export class VersionConflictError extends Error {
  public readonly expectedVersion: number;
  public readonly actualVersion: number;
  constructor(expected: number, actual: number) {
    super(`并发版本冲突：期望版本 ${expected}，当前实际版本 ${actual}，请刷新后重试`);
    this.name = 'VersionConflictError';
    this.expectedVersion = expected;
    this.actualVersion = actual;
  }
}

const PRIORITY_RANK: Record<string, number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
};

export interface CardQueryOptions {
  boardId?: string;
  projectId?: string;
  status?: CoreStatus | CoreStatus[];
  priority?: Priority;
  archiveScope?: 'active' | 'archived' | 'all';
  search?: string;
  label?: string;
  sourceSystem?: string;
  repository?: string;
  agentStatus?: string;
  sortMode?: 'default' | 'updated_desc' | 'resumed_desc';
  createdAfter?: string;
  createdBefore?: string;
}

export class CardService extends EventEmitter {
  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly boardService: BoardService
  ) {
    super();
  }

  public createCard(input: {
    title: string;
    summary?: string;
    description?: string;
    board_id?: string;
    project_id?: string | null;
    status?: CoreStatus;
    priority?: Priority;
    labels?: string[];
    source_refs?: SourceRef[];
    repository_refs?: string[];
    external_ids?: Record<string, string>;
    due_at?: string | null;
    unread?: boolean;
    actor_type?: ActorType;
    actor_name?: string;
    source?: string;
    idempotency_key?: string;
    created_at_override?: string;
  }): { card: Card; event: CardEvent; deduplicated: boolean } {
    const title = typeof input.title === 'string' ? input.title.trim() : '';
    if (!title) {
      throw new Error('卡片标题不能为空');
    }

    const boardId = input.board_id ?? 'board-default';
    const status: CoreStatus = input.status ?? 'planned';
    if (!CORE_STATUSES.includes(status)) {
      throw new Error(`非法的卡片状态：${String(status)}`);
    }
    const validPriorities = new Set<Priority>(['P0', 'P1', 'P2', 'P3', null]);
    const priority: Priority = input.priority ?? null;
    if (!validPriorities.has(priority)) {
      throw new Error(`非法的优先级：${String(priority)}`);
    }

    const now = input.created_at_override ?? nowUtcIso();
    const id = `CARD-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    if (input.source_refs !== undefined) {
      if (
        !Array.isArray(input.source_refs) ||
        !input.source_refs.every(
          (s) =>
            Boolean(s) &&
            typeof s === 'object' &&
            !Array.isArray(s) &&
            typeof s.source_system === 'string' &&
            s.source_system.trim().length > 0 &&
            typeof s.label === 'string' &&
            s.label.trim().length > 0
        )
      ) {
        throw new Error('source_refs 必须为包含有效 source_system 与 label 的对象数组');
      }
    }
    const parsedSources = extractLinksFromText(`${title}\n${input.description ?? ''}`);
    const sourceRefs: SourceRef[] = [...(input.source_refs ?? []), ...parsedSources];

    const plannedAt = status === 'planned' ? now : null;
    const startedAt = status === 'in_progress' ? now : null;
    const reviewRequestedAt = status === 'pending_review' ? now : null;
    const blockedAt = status === 'blocked' ? now : null;
    const completedAt = status === 'done' ? now : null;
    const canceledAt = status === 'canceled' ? now : null;

    let createdEvent!: CardEvent;
    let deduplicatedCard: { card: Card; event: CardEvent; deduplicated: boolean } | null = null;

    this.wbDb.transaction(() => {
      // Idempotency check inside BEGIN IMMEDIATE transaction to prevent TOCTOU duplicates
      if (input.idempotency_key) {
        const existingEvt = this.wbDb.db
          .prepare("SELECT card_id, event_id FROM card_events WHERE idempotency_key = ? AND event_type = 'created' LIMIT 1")
          .get(input.idempotency_key) as { card_id: string; event_id: string } | undefined;
        if (existingEvt) {
          const existingCard = this.getCard(existingEvt.card_id, true);
          const existingEvent = this.getEventById(existingEvt.event_id);
          if (existingCard && existingEvent) {
            deduplicatedCard = { card: existingCard, event: existingEvent, deduplicated: true };
            return;
          }
        }
      }

      if (input.labels !== undefined && (!Array.isArray(input.labels) || !input.labels.every((l) => typeof l === 'string'))) {
        throw new Error('labels 必须为字符串数组');
      }
      if (
        input.repository_refs !== undefined &&
        (!Array.isArray(input.repository_refs) || !input.repository_refs.every((r) => typeof r === 'string'))
      ) {
        throw new Error('repository_refs 必须为字符串数组');
      }
      if (
        input.external_ids !== undefined &&
        (typeof input.external_ids !== 'object' ||
          input.external_ids === null ||
          Array.isArray(input.external_ids) ||
          !Object.values(input.external_ids).every((v) => typeof v === 'string'))
      ) {
        throw new Error('external_ids 必须为字符串键值对象');
      }
      if (input.source_refs !== undefined && !Array.isArray(input.source_refs)) {
        throw new Error('source_refs 必须为数组');
      }

      let resolvedProjectId: string | null = null;
      if (input.project_id !== undefined) {
        resolvedProjectId = input.project_id;
      } else {
        const board = this.boardService.getBoard(boardId);
        const candidateId = board?.project_id ?? null;
        if (candidateId && this.boardService.getProject(candidateId)) {
          resolvedProjectId = candidateId;
        }
      }

      this.wbDb.db
        .prepare(
          `INSERT INTO cards (
            id, project_id, board_id, title, summary, description, status, priority,
            created_at, updated_at, planned_at, started_at,
            review_requested_at, blocked_at, completed_at, canceled_at, due_at,
            labels_json, unread, source_refs_json, repository_refs_json,
            external_ids_json, human_edited_title, last_event_sequence, version
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          resolvedProjectId,
          boardId,
          title,
          input.summary ?? '',
          input.description ?? '',
          status,
          input.priority ?? null,
          now,
          now,
          plannedAt,
          startedAt,
          reviewRequestedAt,
          blockedAt,
          completedAt,
          canceledAt,
          input.due_at ?? null,
          JSON.stringify(input.labels ?? []),
          input.unread ? 1 : 0,
          JSON.stringify(sourceRefs),
          JSON.stringify(input.repository_refs ?? []),
          JSON.stringify(input.external_ids ?? {}),
          (input.actor_type ?? 'user') === 'user' ? 1 : 0,
          1,
          1
        );

      createdEvent = this.appendEventInternal({
        card_id: id,
        sequence: 1,
        event_type: 'created',
        actor_type: input.actor_type ?? 'user',
        actor_name: input.actor_name ?? '我',
        source: input.source ?? 'web_ui',
        old_value: null,
        new_value: { title, status, priority: input.priority ?? null },
        reason: null,
        related_object: null,
        idempotency_key: input.idempotency_key ?? null,
        correlation_id: null,
        card_version_before: 0,
        card_version_after: 1,
        created_at: now,
      });
    });

    if (deduplicatedCard) return deduplicatedCard;
    const createdCard = this.getCard(id)!;
    this.emit('card_updated', createdCard);
    return { card: createdCard, event: createdEvent, deduplicated: false };
  }

  public getCard(id: string, includeDeleted = false): Card | null {
    const sql = includeDeleted
      ? 'SELECT * FROM cards WHERE id = ?'
      : 'SELECT * FROM cards WHERE id = ? AND deleted_at IS NULL';
    const row = this.wbDb.db.prepare(sql).get(id) as Record<string, unknown> | undefined;
    return row ? rowToCard(row) : null;
  }

  public listCards(options: CardQueryOptions = {}): Card[] {
    const clauses: string[] = ['deleted_at IS NULL'];
    const params: unknown[] = [];

    if (options.boardId) {
      clauses.push('board_id = ?');
      params.push(options.boardId);
    }
    if (options.projectId) {
      clauses.push('project_id = ?');
      params.push(options.projectId);
    }
    if (options.status) {
      if (Array.isArray(options.status)) {
        clauses.push(`status IN (${options.status.map(() => '?').join(', ')})`);
        params.push(...options.status);
      } else {
        clauses.push('status = ?');
        params.push(options.status);
      }
    }
    if (options.priority !== undefined && options.priority !== null) {
      clauses.push('priority = ?');
      params.push(options.priority);
    }

    const archiveScope = options.archiveScope ?? 'active';
    if (archiveScope === 'active') {
      clauses.push('archived_at IS NULL');
    } else if (archiveScope === 'archived') {
      clauses.push('archived_at IS NOT NULL');
    }

    if (options.createdAfter) {
      clauses.push('created_at >= ?');
      params.push(options.createdAfter);
    }
    if (options.createdBefore) {
      clauses.push('created_at <= ?');
      params.push(options.createdBefore);
    }

    const sql = `SELECT * FROM cards WHERE ${clauses.join(' AND ')}`;
    const rows = this.wbDb.db.prepare(sql).all(...(params as string[])) as Array<Record<string, unknown>>;
    let cards = rows.map(rowToCard);

    // Filter by label
    if (options.label) {
      const target = options.label.toLowerCase();
      cards = cards.filter((c) => c.labels.some((l) => l.toLowerCase() === target));
    }

    // Filter by source system
    if (options.sourceSystem) {
      cards = cards.filter((c) => c.source_refs.some((s) => s.source_system === options.sourceSystem));
    }

    // Filter by repository
    if (options.repository) {
      cards = cards.filter((c) => c.repository_refs.includes(options.repository!));
    }

    // Filter by agent session status
    if (options.agentStatus) {
      const sessionRows = this.wbDb.db
        .prepare('SELECT DISTINCT card_id FROM agent_sessions WHERE status = ?')
        .all(options.agentStatus) as Array<{ card_id: string }>;
      const matchingCardIds = new Set(sessionRows.map((r) => r.card_id));
      cards = cards.filter((c) => matchingCardIds.has(c.id));
    }

    // Full-text search across title, summary, description, comments, source summaries, external IDs, card ID
    if (options.search && options.search.trim()) {
      const q = options.search.trim().toLowerCase();
      const escapedQ = q.replace(/[\\%_]/g, (ch) => `\\${ch}`);
      const commentMatches = new Set<string>();
      const matchingComments = this.wbDb.db
        .prepare(
          `SELECT DISTINCT card_id FROM card_events
           WHERE event_type = 'comment_added' AND LOWER(COALESCE(json_extract(new_value_json, '$.body'), '')) LIKE ? ESCAPE '\\'`
        )
        .all(`%${escapedQ}%`) as Array<{ card_id: string }>;
      for (const r of matchingComments) commentMatches.add(r.card_id);

      cards = cards.filter((c) => {
        if (commentMatches.has(c.id)) return true;
        const haystack = [
          c.id,
          c.title,
          c.summary,
          c.description,
          c.labels.join(' '),
          c.repository_refs.join(' '),
          Object.values(c.external_ids).join(' '),
          c.source_refs.map((s) => `${s.label} ${s.summary ?? ''} ${s.url ?? ''} ${s.external_id ?? ''}`).join(' '),
        ]
          .join('\n')
          .toLowerCase();
        return haystack.includes(q);
      });
    }

    return sortCards(cards, options.sortMode ?? 'default');
  }

  public updateCard(
    cardId: string,
    patch: {
      title?: string;
      summary?: string;
      description?: string;
      priority?: Priority;
      project_id?: string | null;
      due_at?: string | null;
      labels?: string[];
      repository_refs?: string[];
      unread?: boolean;
      expected_version?: number;
      actor_type?: ActorType;
      actor_name?: string;
      source?: string;
      idempotency_key?: string;
    }
  ): Card {
    let didUpdate = false;
    const updatedCard = this.wbDb.transaction(() => {
      const existing = this.getCard(cardId);
      if (!existing) throw new Error(`卡片不存在：${cardId}`);
      if (patch.labels !== undefined && (!Array.isArray(patch.labels) || !patch.labels.every((l) => typeof l === 'string'))) {
        throw new Error('labels 必须为字符串数组');
      }
      if (
        patch.repository_refs !== undefined &&
        (!Array.isArray(patch.repository_refs) || !patch.repository_refs.every((r) => typeof r === 'string'))
      ) {
        throw new Error('repository_refs 必须为字符串数组');
      }
      if (patch.priority !== undefined && patch.priority !== null && !['P0', 'P1', 'P2', 'P3'].includes(patch.priority)) {
        throw new Error(`非法的优先级：${String(patch.priority)}`);
      }

      // Check idempotency_key before expected_version so retries with both headers deduplicate cleanly
      if (patch.idempotency_key) {
        const dup = this.wbDb.db
          .prepare('SELECT event_id FROM card_events WHERE card_id = ? AND idempotency_key IN (?, ?, ?, ?, ?) LIMIT 1')
          .get(
            cardId,
            `${patch.idempotency_key}:title`,
            `${patch.idempotency_key}:desc`,
            `${patch.idempotency_key}:prio`,
            `${patch.idempotency_key}:repos`,
            `${patch.idempotency_key}:meta`
          );
        if (dup) {
          return existing;
        }
      }

      if (patch.expected_version !== undefined && patch.expected_version !== existing.version) {
        throw new VersionConflictError(patch.expected_version, existing.version);
      }

      const actorType = patch.actor_type ?? 'user';
      const actorName = patch.actor_name ?? (actorType === 'user' ? '我' : actorType);
      const source = patch.source ?? 'web_ui';

      // Sec 6.5 & 7.4: Agent / syncers MUST NOT overwrite human-edited title or priority
      if (actorType !== 'user') {
        if (patch.title !== undefined && existing.human_edited_title && patch.title !== existing.title) {
          throw new Error('人工修改过的标题不能被 Agent 或同步器覆盖');
        }
        if (patch.priority !== undefined && patch.priority !== existing.priority) {
          throw new Error('Agent 不得自动修改卡片优先级');
        }
      }

      const nextTitle = patch.title !== undefined ? String(patch.title).trim() : existing.title;
      if (!nextTitle) {
        throw new Error('卡片标题不能为空');
      }
      const nextSummary = patch.summary !== undefined ? patch.summary : existing.summary;
      const nextDesc = patch.description !== undefined ? patch.description : existing.description;
      const nextPriority = patch.priority !== undefined ? patch.priority : existing.priority;
      const nextProjectId = patch.project_id !== undefined ? patch.project_id : existing.project_id;
      const nextDueAt = patch.due_at !== undefined ? patch.due_at : existing.due_at;
      const nextLabels = patch.labels !== undefined ? patch.labels : existing.labels;
      const nextRepos = patch.repository_refs !== undefined ? patch.repository_refs : existing.repository_refs;
      const nextUnread = patch.unread !== undefined ? patch.unread : existing.unread;
      const nextHumanEditedTitle =
        existing.human_edited_title || (actorType === 'user' && patch.title !== undefined && nextTitle !== existing.title);

      const metaChanged =
        nextProjectId !== existing.project_id ||
        nextDueAt !== existing.due_at ||
        nextUnread !== existing.unread ||
        JSON.stringify(nextLabels) !== JSON.stringify(existing.labels);
      const anyChanged =
        nextTitle !== existing.title ||
        nextSummary !== existing.summary ||
        nextDesc !== existing.description ||
        nextPriority !== existing.priority ||
        JSON.stringify(nextRepos) !== JSON.stringify(existing.repository_refs) ||
        metaChanged;

      if (!anyChanged) {
        return existing;
      }

      const now = nowUtcIso();
      const nextVersion = existing.version + 1;
      let nextSeq = existing.last_event_sequence;
      const pendingEvents: Array<Parameters<CardService['appendEventInternal']>[0]> = [];

      if (nextTitle !== existing.title) {
        nextSeq++;
        pendingEvents.push({
          card_id: cardId,
          sequence: nextSeq,
          event_type: 'title_changed',
          actor_type: actorType,
          actor_name: actorName,
          source,
          old_value: existing.title,
          new_value: nextTitle,
          reason: null,
          related_object: null,
          idempotency_key: patch.idempotency_key ? `${patch.idempotency_key}:title` : null,
          correlation_id: null,
          card_version_before: existing.version,
          card_version_after: nextVersion,
          created_at: now,
        });
      }

      if (nextDesc !== existing.description || nextSummary !== existing.summary) {
        nextSeq++;
        pendingEvents.push({
          card_id: cardId,
          sequence: nextSeq,
          event_type: 'description_changed',
          actor_type: actorType,
          actor_name: actorName,
          source,
          old_value: { summary: existing.summary, description: existing.description },
          new_value: { summary: nextSummary, description: nextDesc },
          reason: null,
          related_object: null,
          idempotency_key: patch.idempotency_key ? `${patch.idempotency_key}:desc` : null,
          correlation_id: null,
          card_version_before: existing.version,
          card_version_after: nextVersion,
          created_at: now,
        });
      }

      if (nextPriority !== existing.priority) {
        nextSeq++;
        pendingEvents.push({
          card_id: cardId,
          sequence: nextSeq,
          event_type: 'priority_changed',
          actor_type: actorType,
          actor_name: actorName,
          source,
          old_value: existing.priority,
          new_value: nextPriority,
          reason: null,
          related_object: null,
          idempotency_key: patch.idempotency_key ? `${patch.idempotency_key}:prio` : null,
          correlation_id: null,
          card_version_before: existing.version,
          card_version_after: nextVersion,
          created_at: now,
        });
      }

      if (JSON.stringify(nextRepos) !== JSON.stringify(existing.repository_refs)) {
        pendingEvents.push({
          card_id: cardId, sequence: ++nextSeq, event_type: 'repositories_changed',
          actor_type: actorType, actor_name: actorName, source,
          old_value: existing.repository_refs, new_value: nextRepos,
          reason: null, related_object: null, correlation_id: null,
          idempotency_key: patch.idempotency_key ? `${patch.idempotency_key}:repos` : null,
          card_version_before: existing.version, card_version_after: nextVersion, created_at: now,
        });
      }

      if (metaChanged) {
        pendingEvents.push({
          card_id: cardId,
          sequence: ++nextSeq,
          event_type: 'metadata_changed',
          actor_type: actorType,
          actor_name: actorName,
          source,
          old_value: {
            project_id: existing.project_id,
            due_at: existing.due_at,
            labels: existing.labels,
            unread: existing.unread,
          },
          new_value: {
            project_id: nextProjectId,
            due_at: nextDueAt,
            labels: nextLabels,
            unread: nextUnread,
          },
          reason: null,
          related_object: null,
          correlation_id: null,
          idempotency_key: patch.idempotency_key ? `${patch.idempotency_key}:meta` : null,
          card_version_before: existing.version,
          card_version_after: nextVersion,
          created_at: now,
        });
      }

      const res = this.wbDb.db
        .prepare(
          `UPDATE cards SET
            title = ?, summary = ?, description = ?, priority = ?, project_id = ?,
            due_at = ?, labels_json = ?, repository_refs_json = ?, unread = ?,
            human_edited_title = ?, last_event_sequence = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ?`
        )
        .run(
          nextTitle,
          nextSummary,
          nextDesc,
          nextPriority,
          nextProjectId,
          nextDueAt,
          JSON.stringify(nextLabels),
          JSON.stringify(nextRepos),
          nextUnread ? 1 : 0,
          nextHumanEditedTitle ? 1 : 0,
          nextSeq,
          nextVersion,
          now,
          cardId,
          existing.version
        );

      if (res.changes === 0) {
        const latest = this.getCard(cardId);
        throw new VersionConflictError(existing.version, latest?.version ?? existing.version + 1);
      }

      for (const evt of pendingEvents) {
        this.appendEventInternal(evt);
      }

      didUpdate = true;
      return this.getCard(cardId)!;
    });
    if (didUpdate) {
      this.emit('card_updated', updatedCard);
    }
    return updatedCard;
  }

  /**
   * Sec 5.3, 17.2, 17.3: Status transition with strict matrix, idempotency, optimistic locking,
   * and proper timestamp updates (never altering completed_at on comments or started_at on resume).
   */
  public transitionStatus(
    cardId: string,
    targetStatus: CoreStatus,
    options: {
      actor_type?: ActorType;
      actor_name?: string;
      source?: string;
      reason?: string | null;
      expected_version?: number;
      idempotency_key?: string;
      explicit_user_action?: boolean;
      completion_evidence?: Record<string, unknown> | null;
    } = {}
  ): { card: Card; event: CardEvent | null; deduplicated: boolean } {
    type TxOutcome =
      | { kind: 'ok'; result: { card: Card; event: CardEvent | null; deduplicated: boolean } }
      | { kind: 'conflict'; existing: Card; attemptedStatus: CoreStatus; expectedVersion: number; recordConflict: boolean };

    const txOutcome = this.wbDb.transaction((): TxOutcome => {
      const existing = this.getCard(cardId);
      if (!existing) throw new Error(`卡片不存在：${cardId}`);

      // Idempotency key check inside transaction
      if (options.idempotency_key) {
        const prevEvt = this.wbDb.db
          .prepare('SELECT event_id FROM card_events WHERE card_id = ? AND idempotency_key = ? LIMIT 1')
          .get(cardId, options.idempotency_key) as { event_id: string } | undefined;
        if (prevEvt) {
          return { kind: 'ok', result: { card: existing, event: this.getEventById(prevEvt.event_id), deduplicated: true } };
        }
      }

      // Same-status idempotency (Sec 5.3)
      if (existing.status === targetStatus) {
        return { kind: 'ok', result: { card: existing, event: null, deduplicated: true } };
      }

      // Version conflict detection (Sec 17.3: stale auto events cannot overwrite newer human state)
      if (options.expected_version !== undefined && options.expected_version !== existing.version) {
        return {
          kind: 'conflict',
          existing,
          attemptedStatus: targetStatus,
          expectedVersion: options.expected_version,
          recordConflict: (options.actor_type ?? 'user') !== 'user',
        };
      }

      const board = this.boardService.getBoard(existing.board_id);
      const actorType = options.actor_type ?? 'user';
      const explicitUserAction = options.explicit_user_action ?? actorType === 'user';
      const hasEvidence = Boolean(options.completion_evidence) || this.hasCompletionEvidence(existing);

      const validation = validateStatusTransition(existing.status, targetStatus, {
        actorType,
        hasCompletionEvidence: hasEvidence,
        allowAgentAcceptReview: board?.auto_transitions.allow_agent_accept_review ?? false,
        explicitUserAction,
      });

      if (!validation.allowed) {
        throw new Error(validation.reason ?? `非法状态转换：${existing.status} -> ${targetStatus}`);
      }
      const isSensitiveTransition =
        targetStatus === 'done' ||
        targetStatus === 'canceled' ||
        existing.status === 'done' ||
        existing.status === 'canceled';
      if (validation.requiresConfirmation && isSensitiveTransition && (actorType !== 'user' || !explicitUserAction)) {
        throw new Error(validation.reason ?? `状态转换 ${existing.status} -> ${targetStatus} 需要用户明确确认`);
      }

      if (targetStatus === 'blocked' && !options.reason?.trim()) {
        throw new Error('进入阻塞中状态必须填写阻塞原因');
      }

      const now = nowUtcIso();
      const nextVersion = existing.version + 1;
      const nextSeq = existing.last_event_sequence + 1;
      const isReopening = (existing.status === 'done' || existing.status === 'canceled') && targetStatus === 'planned';

      // Determine timestamp columns to update per Sec 17.2
      const plannedAt = targetStatus === 'planned' ? now : existing.planned_at;
      const startedAt = targetStatus === 'in_progress' && !existing.started_at ? now : existing.started_at;
      const lastResumedAt =
        targetStatus === 'in_progress' && existing.status === 'blocked' ? now : existing.last_resumed_at;
      const blockedAt = targetStatus === 'blocked' ? now : existing.blocked_at;
      const blockedReason = targetStatus === 'blocked' ? (options.reason ?? null) : null;
      const reviewRequestedAt = targetStatus === 'pending_review' ? now : isReopening ? null : existing.review_requested_at;
      const completedAt = targetStatus === 'done' ? now : isReopening ? null : existing.completed_at;
      const acceptedAt = targetStatus === 'done' ? now : isReopening ? null : existing.accepted_at;
      const canceledAt = targetStatus === 'canceled' ? now : isReopening ? null : existing.canceled_at;
      const cancelReason = targetStatus === 'canceled' ? (options.reason ?? null) : isReopening ? null : existing.cancel_reason;
      const processedAt = existing.processed_at;
      const unread = actorType === 'user' ? false : targetStatus === 'pending_review' || targetStatus === 'blocked' ? true : existing.unread;

      let eventType: CardEventType = 'status_changed';
      if (targetStatus === 'blocked') eventType = 'blocked';
      else if (existing.status === 'blocked' && targetStatus === 'in_progress') eventType = 'resumed';
      else if (targetStatus === 'done') eventType = 'completed';
      else if (targetStatus === 'canceled') eventType = 'canceled';
      else if ((existing.status === 'done' || existing.status === 'canceled') && targetStatus === 'planned')
        eventType = 'reopened';

      const res = this.wbDb.db
        .prepare(
          `UPDATE cards SET
            status = ?, planned_at = ?, started_at = ?, last_resumed_at = ?,
            blocked_at = ?, blocked_reason = ?, review_requested_at = ?,
            completed_at = ?, accepted_at = ?, canceled_at = ?, cancel_reason = ?,
            processed_at = ?, unread = ?, last_event_sequence = ?, version = ?, updated_at = ?
           WHERE id = ? AND version = ?`
        )
        .run(
          targetStatus,
          plannedAt,
          startedAt,
          lastResumedAt,
          blockedAt,
          blockedReason,
          reviewRequestedAt,
          completedAt,
          acceptedAt,
          canceledAt,
          cancelReason,
          processedAt,
          unread ? 1 : 0,
          nextSeq,
          nextVersion,
          now,
          cardId,
          existing.version
        );

      if (res.changes === 0) {
        const latest = this.getCard(cardId);
        throw new VersionConflictError(existing.version, latest?.version ?? existing.version + 1);
      }

      const createdEvent = this.appendEventInternal({
        card_id: cardId,
        sequence: nextSeq,
        event_type: eventType,
        actor_type: actorType,
        actor_name: options.actor_name ?? (actorType === 'user' ? '我' : actorType),
        source: options.source ?? 'web_ui',
        old_value: existing.status,
        new_value: targetStatus,
        reason: options.reason ?? null,
        related_object: options.completion_evidence ? { completion_evidence: options.completion_evidence } : null,
        idempotency_key: options.idempotency_key ?? null,
        correlation_id: null,
        card_version_before: existing.version,
        card_version_after: nextVersion,
        created_at: now,
      });

      // Keep bound agent session status in sync with card lifecycle transitions
      if (targetStatus === 'done') {
        this.wbDb.db
          .prepare("UPDATE agent_sessions SET status = 'completed' WHERE card_id = ? AND status IN ('waiting_user', 'idle')")
          .run(cardId);
      } else if (targetStatus === 'canceled') {
        this.wbDb.db
          .prepare("UPDATE agent_sessions SET status = 'idle' WHERE card_id = ? AND status = 'waiting_user'")
          .run(cardId);
      } else if (existing.status === 'pending_review' && targetStatus === 'in_progress') {
        this.wbDb.db
          .prepare("UPDATE agent_sessions SET status = 'idle' WHERE card_id = ? AND status = 'waiting_user'")
          .run(cardId);
      } else if ((existing.status === 'done' || existing.status === 'canceled') && targetStatus === 'planned') {
        this.wbDb.db
          .prepare("UPDATE agent_sessions SET status = 'idle' WHERE card_id = ? AND status = 'completed'")
          .run(cardId);
      }

      return { kind: 'ok', result: { card: this.getCard(cardId)!, event: createdEvent, deduplicated: false } };
    });

    if (txOutcome.kind === 'conflict') {
      if (txOutcome.recordConflict) {
        this.recordConflictEvent(txOutcome.existing, txOutcome.attemptedStatus, options);
      }
      throw new VersionConflictError(txOutcome.expectedVersion, txOutcome.existing.version);
    }
    const result = txOutcome.result;
    if (!result.deduplicated) {
      this.emit('card_updated', result.card);
    }
    return result;
  }

  /**
   * Sec 4.2 & 17.2: Adding comments does NOT alter completed_at sort order or card status.
   */
  public addComment(
    cardId: string,
    body: string,
    options?: {
      actor_type?: ActorType;
      actor_name?: string;
      source?: string;
      related_object?: Record<string, unknown> | null;
      idempotency_key?: string;
    }
  ): { card: Card; event: CardEvent } {
    if (!body.trim()) throw new Error('评论内容不能为空');

    const now = nowUtcIso();
    let deduplicated = false;
    const result = this.wbDb.transaction(() => {
      const latest = this.getCard(cardId);
      if (!latest) throw new Error(`卡片不存在：${cardId}`);

      if (options?.idempotency_key) {
        const prev = this.wbDb.db
          .prepare('SELECT event_id FROM card_events WHERE card_id = ? AND idempotency_key = ? LIMIT 1')
          .get(cardId, options.idempotency_key) as { event_id: string } | undefined;
        if (prev) {
          deduplicated = true;
          return { card: latest, event: this.getEventById(prev.event_id)! };
        }
      }

      const nextSeq = latest.last_event_sequence + 1;
      const nextVersion = latest.version + 1;

      this.wbDb.db
        .prepare(
          `UPDATE cards SET comment_count = comment_count + 1, last_event_sequence = ?, version = ?, updated_at = ?
           WHERE id = ?`
        )
        .run(nextSeq, nextVersion, now, cardId);

      const evt = this.appendEventInternal({
        card_id: cardId,
        sequence: nextSeq,
        event_type: 'comment_added',
        actor_type: options?.actor_type ?? 'user',
        actor_name: options?.actor_name ?? '我',
        source: options?.source ?? 'web_ui',
        old_value: null,
        new_value: { body: body.trim() },
        reason: null,
        related_object: options?.related_object ?? null,
        idempotency_key: options?.idempotency_key ?? null,
        correlation_id: null,
        card_version_before: latest.version,
        card_version_after: nextVersion,
        created_at: now,
      });
      return { card: this.getCard(cardId)!, event: evt };
    });

    if (!deduplicated) {
      this.emit('card_updated', result.card);
    }
    return result;
  }

  public addSourceRef(
    cardId: string,
    sourceRef: Omit<SourceRef, 'id' | 'added_at'>,
    actorType: ActorType = 'user',
    actorName = '我'
  ): Card {
    const existing = this.getCard(cardId);
    if (!existing) throw new Error(`卡片不存在：${cardId}`);
    const now = nowUtcIso();
    const ref: SourceRef = {
      ...sourceRef,
      id: `src-${crypto.randomBytes(4).toString('hex')}`,
      added_at: now,
    };

    this.wbDb.transaction(() => {
      const latest = this.getCard(cardId);
      if (!latest) throw new Error(`卡片不存在：${cardId}`);
      const nextSources = [...latest.source_refs, ref];
      const nextSeq = latest.last_event_sequence + 1;
      const nextVersion = latest.version + 1;

      this.wbDb.db
        .prepare(
          `UPDATE cards SET source_refs_json = ?, last_event_sequence = ?, version = ?, updated_at = ? WHERE id = ?`
        )
        .run(JSON.stringify(nextSources), nextSeq, nextVersion, now, cardId);

      this.appendEventInternal({
        card_id: cardId,
        sequence: nextSeq,
        event_type: 'source_added',
        actor_type: actorType,
        actor_name: actorName,
        source: sourceRef.source_system,
        old_value: null,
        new_value: ref,
        reason: null,
        related_object: null,
        idempotency_key: null,
        correlation_id: null,
        card_version_before: latest.version,
        card_version_after: nextVersion,
        created_at: now,
      });
    });

    const updatedCard = this.getCard(cardId)!;
    this.emit('card_updated', updatedCard);
    return updatedCard;
  }

  public archiveCard(cardId: string, archive: boolean): Card {
    let changed = false;
    const archivedCard = this.wbDb.transaction(() => {
      const existing = this.getCard(cardId);
      if (!existing) throw new Error(`卡片不存在：${cardId}`);
      if (Boolean(existing.archived_at) === archive) {
        return existing;
      }
      const now = nowUtcIso();
      const nextSeq = existing.last_event_sequence + 1;
      const nextVer = existing.version + 1;

      this.wbDb.db
        .prepare(
          'UPDATE cards SET archived_at = ?, last_event_sequence = ?, version = ?, updated_at = ? WHERE id = ?'
        )
        .run(archive ? now : null, nextSeq, nextVer, now, cardId);

      this.appendEventInternal({
        card_id: cardId,
        sequence: nextSeq,
        event_type: archive ? 'archived' : 'unarchived',
        actor_type: 'user',
        actor_name: '我',
        source: 'web_ui',
        old_value: existing.archived_at,
        new_value: archive ? now : null,
        reason: null,
        related_object: null,
        idempotency_key: null,
        correlation_id: null,
        card_version_before: existing.version,
        card_version_after: nextVer,
        created_at: now,
      });
      changed = true;
      return this.getCard(cardId)!;
    });

    if (changed) {
      this.emit('card_updated', archivedCard);
    }
    return archivedCard;
  }

  public softDeleteCard(cardId: string, reason: string, actor = '我'): void {
    const deletedCard = this.wbDb.transaction(() => {
      const existing = this.getCard(cardId);
      if (!existing) throw new Error(`卡片不存在：${cardId}`);
      const now = nowUtcIso();
      const nextSeq = existing.last_event_sequence + 1;
      const nextVer = existing.version + 1;
      this.wbDb.db
        .prepare(
          'UPDATE cards SET deleted_at = ?, deleted_by = ?, delete_reason = ?, last_event_sequence = ?, version = ?, updated_at = ? WHERE id = ?'
        )
        .run(now, actor, reason, nextSeq, nextVer, now, cardId);
      this.appendEventInternal({
        card_id: cardId,
        sequence: nextSeq,
        event_type: 'deleted',
        actor_type: 'user',
        actor_name: actor,
        source: 'web_ui',
        old_value: null,
        new_value: { deleted_at: now },
        reason: reason || null,
        related_object: null,
        idempotency_key: null,
        correlation_id: null,
        card_version_before: existing.version,
        card_version_after: nextVer,
        created_at: now,
      });
      return this.getCard(cardId, true);
    });
    if (deletedCard) {
      this.emit('card_updated', deletedCard);
    }
  }

  public getEvents(cardId: string, eventType?: CardEventType): CardEvent[] {
    const rows = eventType
      ? (this.wbDb.db
          .prepare('SELECT * FROM card_events WHERE card_id = ? AND event_type = ? ORDER BY sequence ASC')
          .all(cardId, eventType) as Array<Record<string, unknown>>)
      : (this.wbDb.db
          .prepare('SELECT * FROM card_events WHERE card_id = ? ORDER BY sequence ASC')
          .all(cardId) as Array<Record<string, unknown>>);
    return rows.map(rowToEvent);
  }

  public appendSystemEvent(
    cardId: string,
    eventType: CardEventType,
    options: {
      actor_type: ActorType;
      actor_name: string;
      source: string;
      old_value?: unknown;
      new_value?: unknown;
      reason?: string | null;
      related_object?: Record<string, unknown> | null;
      idempotency_key?: string | null;
    }
  ): CardEvent {
    return this.wbDb.transaction(() => {
      const existing = this.getCard(cardId);
      if (!existing) throw new Error(`卡片不存在：${cardId}`);

      if (options.idempotency_key) {
        const prev = this.wbDb.db
          .prepare('SELECT event_id FROM card_events WHERE card_id = ? AND idempotency_key = ? LIMIT 1')
          .get(cardId, options.idempotency_key) as { event_id: string } | undefined;
        if (prev) return this.getEventById(prev.event_id)!;
      }

      const now = nowUtcIso();
      const nextSeq = existing.last_event_sequence + 1;
      this.wbDb.db
        .prepare('UPDATE cards SET last_event_sequence = ?, updated_at = ? WHERE id = ?')
        .run(nextSeq, now, cardId);

      return this.appendEventInternal({
        card_id: cardId,
        sequence: nextSeq,
        event_type: eventType,
        actor_type: options.actor_type,
        actor_name: options.actor_name,
        source: options.source,
        old_value: options.old_value ?? null,
        new_value: options.new_value ?? null,
        reason: options.reason ?? null,
        related_object: options.related_object ?? null,
        idempotency_key: options.idempotency_key ?? null,
        correlation_id: null,
        card_version_before: existing.version,
        card_version_after: existing.version,
        created_at: now,
      });
    });
  }

  /**
   * Sec 5.2 & 11: Export single card or project data with pre-export summary.
   */
  public exportData(options: { cardId?: string; projectId?: string; actor?: string }) {
    const cards = options.cardId
      ? [this.getCard(options.cardId)].filter((c): c is Card => c !== null)
      : this.listCards({ projectId: options.projectId, archiveScope: 'all' });

    const payload = cards.map((card) => ({
      card,
      events: this.getEvents(card.id),
    }));

    const summary = {
      exported_at: nowUtcIso(),
      card_count: cards.length,
      project_ids: Array.from(new Set(cards.map((c) => c.project_id).filter(Boolean))),
      repository_refs: Array.from(new Set(cards.flatMap((c) => c.repository_refs))),
      source_links_count: cards.reduce((acc, c) => acc + c.source_refs.length, 0),
      contains_secrets: false,
    };

    return { summary, items: payload };
  }

  private hasCompletionEvidence(card: Card): boolean {
    const reopenRow = this.wbDb.db
      .prepare(
        `SELECT MAX(sequence) as seq FROM card_events
         WHERE card_id = ? AND event_type = 'reopened'`
      )
      .get(card.id) as { seq: number | null } | undefined;
    const minSeq = reopenRow?.seq ?? 0;

    const row = this.wbDb.db
      .prepare(
        `SELECT 1 FROM card_events
         WHERE card_id = ? AND sequence > ? AND (
           (event_type = 'status_changed' AND new_value_json = '"pending_review"' AND related_object_json IS NOT NULL)
           OR event_type = 'session_finished'
         ) LIMIT 1`
      )
      .get(card.id, minSeq);
    return Boolean(row);
  }

  private recordConflictEvent(
    existing: Card,
    attemptedStatus: CoreStatus,
    options: { actor_type?: ActorType; actor_name?: string; source?: string; expected_version?: number }
  ): void {
    this.wbDb.transaction(() => {
      const latest = this.getCard(existing.id) ?? existing;
      const now = nowUtcIso();
      const nextSeq = latest.last_event_sequence + 1;
      this.wbDb.db.prepare('UPDATE cards SET last_event_sequence = ? WHERE id = ?').run(nextSeq, latest.id);
      this.appendEventInternal({
        card_id: latest.id,
        sequence: nextSeq,
        event_type: 'conflict_detected',
        actor_type: options.actor_type ?? 'system',
        actor_name: options.actor_name ?? 'system',
        source: options.source ?? 'auto_event',
        old_value: { current_status: latest.status, current_version: latest.version },
        new_value: { attempted_status: attemptedStatus, expected_version: options.expected_version },
        reason: '迟到的自动事件与当前人工状态版本冲突，已拒绝覆盖',
        related_object: null,
        idempotency_key: null,
        correlation_id: null,
        card_version_before: latest.version,
        card_version_after: latest.version,
        created_at: now,
      });
    });
  }

  private getEventById(eventId: string): CardEvent | null {
    const row = this.wbDb.db.prepare('SELECT * FROM card_events WHERE event_id = ?').get(eventId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToEvent(row) : null;
  }

  private appendEventInternal(input: Omit<CardEvent, 'event_id' | 'schema_version'>): CardEvent {
    const event_id = `evt-${crypto.randomUUID()}`;
    this.wbDb.db
      .prepare(
        `INSERT INTO card_events (
          event_id, card_id, sequence, event_type, actor_type, actor_name, source,
          old_value_json, new_value_json, reason, related_object_json,
          idempotency_key, correlation_id, schema_version,
          card_version_before, card_version_after, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event_id,
        input.card_id,
        input.sequence,
        input.event_type,
        input.actor_type,
        input.actor_name,
        input.source,
        input.old_value !== undefined ? JSON.stringify(input.old_value) : null,
        input.new_value !== undefined ? JSON.stringify(input.new_value) : null,
        input.reason,
        input.related_object ? JSON.stringify(input.related_object) : null,
        input.idempotency_key,
        input.correlation_id,
        1,
        input.card_version_before,
        input.card_version_after,
        input.created_at
      );

    return { ...input, event_id, schema_version: 1 };
  }
}

/**
 * Sec 4.2 & 17.2: Deterministic column sorting with event_sequence and card_id final tie-breakers.
 */
export function sortCards(cards: Card[], sortMode: 'default' | 'updated_desc' | 'resumed_desc' = 'default'): Card[] {
  const copy = [...cards];
  if (sortMode === 'updated_desc') {
    return copy.sort((a, b) => compareDesc(a.updated_at, b.updated_at) || tieBreak(a, b));
  }
  if (sortMode === 'resumed_desc') {
    return copy.sort(
      (a, b) =>
        compareDesc(a.last_resumed_at ?? a.started_at ?? a.updated_at, b.last_resumed_at ?? b.started_at ?? b.updated_at) ||
        tieBreak(a, b)
    );
  }

  return copy.sort((a, b) => {
    // Compare by fixed CORE_STATUSES order first to guarantee strict weak ordering (transitivity)
    if (a.status !== b.status) {
      const sa = CORE_STATUSES.indexOf(a.status);
      const sb = CORE_STATUSES.indexOf(b.status);
      if (sa !== sb) return sa - sb;
      return compareDesc(a.updated_at, b.updated_at) || tieBreak(a, b);
    }
    // Same status: apply exact Sec 17.2 rules
    switch (a.status) {
      case 'planned':
        return (
          comparePriority(a.priority, b.priority) ||
          compareDesc(a.planned_at ?? a.created_at, b.planned_at ?? b.created_at) ||
          tieBreak(a, b)
        );
      case 'in_progress':
        return (
          comparePriority(a.priority, b.priority) ||
          compareDesc(a.started_at ?? a.created_at, b.started_at ?? b.created_at) ||
          tieBreak(a, b)
        );
      case 'pending_review':
        return (
          comparePriority(a.priority, b.priority) ||
          compareDesc(a.review_requested_at ?? a.updated_at, b.review_requested_at ?? b.updated_at) ||
          tieBreak(a, b)
        );
      case 'blocked':
        return compareDesc(a.blocked_at ?? a.updated_at, b.blocked_at ?? b.updated_at) || tieBreak(a, b);
      case 'done':
        return compareDesc(a.completed_at ?? a.updated_at, b.completed_at ?? b.updated_at) || tieBreak(a, b);
      case 'canceled':
        return compareDesc(a.canceled_at ?? a.updated_at, b.canceled_at ?? b.updated_at) || tieBreak(a, b);
    }
  });
}

function comparePriority(a: Priority, b: Priority): number {
  const ra = a && a in PRIORITY_RANK ? PRIORITY_RANK[a] : 99;
  const rb = b && b in PRIORITY_RANK ? PRIORITY_RANK[b] : 99;
  return ra - rb;
}

function compareDesc(a: string | null | undefined, b: string | null | undefined): number {
  const sa = a ?? '';
  const sb = b ?? '';
  if (sa === sb) return 0;
  return sb.localeCompare(sa);
}

function tieBreak(a: Card, b: Card): number {
  if (a.last_event_sequence !== b.last_event_sequence) {
    return b.last_event_sequence - a.last_event_sequence;
  }
  return a.id.localeCompare(b.id);
}

function extractLinksFromText(text: string): SourceRef[] {
  const results: SourceRef[] = [];
  const urlRegex = /https?:\/\/[^\s)>"']+/g;
  const matches = text.match(urlRegex) ?? [];
  const seen = new Set<string>();
  const now = nowUtcIso();

  for (const url of matches) {
    if (seen.has(url)) continue;
    seen.add(url);
    if (url.includes('slack.com/archives/')) {
      results.push({
        id: `src-${crypto.randomBytes(4).toString('hex')}`,
        source_system: 'slack',
        label: 'Slack 消息链接',
        url,
        added_at: now,
      });
    } else if (url.includes('notion.so/') || url.includes('notion.site/') || url.includes('notion.com/')) {
      results.push({
        id: `src-${crypto.randomBytes(4).toString('hex')}`,
        source_system: 'notion',
        label: 'Notion 文档',
        url,
        added_at: now,
      });
    } else if (url.includes('github.com/')) {
      const prMatch = url.match(/github\.com\/([^/]+\/[^/]+)\/(pull|issues)\/(\d+)/);
      results.push({
        id: `src-${crypto.randomBytes(4).toString('hex')}`,
        source_system: 'github',
        label: prMatch ? `${prMatch[1]} #${prMatch[3]}` : 'GitHub 链接',
        url,
        external_id: prMatch ? `${prMatch[1]}#${prMatch[3]}` : undefined,
        added_at: now,
      });
    }
  }
  return results;
}

function safeParseStringArray(raw: unknown): string[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function safeParseArray<T>(raw: unknown): T[] {
  try {
    const parsed = JSON.parse(String(raw ?? '[]'));
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function safeParseStringRecord(raw: unknown): Record<string, string> {
  try {
    const parsed = JSON.parse(String(raw ?? '{}'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string') out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

function rowToCard(r: Record<string, unknown>): Card {
  return {
    id: String(r.id),
    project_id: r.project_id ? String(r.project_id) : null,
    board_id: String(r.board_id),
    title: String(r.title),
    summary: String(r.summary ?? ''),
    description: String(r.description ?? ''),
    status: r.status as CoreStatus,
    priority: (r.priority ? String(r.priority) : null) as Priority,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    planned_at: r.planned_at ? String(r.planned_at) : null,
    started_at: r.started_at ? String(r.started_at) : null,
    last_resumed_at: r.last_resumed_at ? String(r.last_resumed_at) : null,
    blocked_at: r.blocked_at ? String(r.blocked_at) : null,
    blocked_reason: r.blocked_reason ? String(r.blocked_reason) : null,
    review_requested_at: r.review_requested_at ? String(r.review_requested_at) : null,
    completed_at: r.completed_at ? String(r.completed_at) : null,
    accepted_at: r.accepted_at ? String(r.accepted_at) : null,
    canceled_at: r.canceled_at ? String(r.canceled_at) : null,
    cancel_reason: r.cancel_reason ? String(r.cancel_reason) : null,
    due_at: r.due_at ? String(r.due_at) : null,
    archived_at: r.archived_at ? String(r.archived_at) : null,
    deleted_at: r.deleted_at ? String(r.deleted_at) : null,
    labels: safeParseStringArray(r.labels_json),
    unread: Boolean(r.unread),
    processed_at: r.processed_at ? String(r.processed_at) : null,
    source_refs: safeParseArray<SourceRef>(r.source_refs_json).filter(
      (s) => Boolean(s) && typeof s === 'object' && !Array.isArray(s)
    ),
    repository_refs: safeParseStringArray(r.repository_refs_json),
    branch_refs: safeParseStringArray(r.branch_refs_json),
    session_refs: safeParseStringArray(r.session_refs_json),
    comment_count: Number(r.comment_count ?? 0),
    attachment_count: Number(r.attachment_count ?? 0),
    external_ids: safeParseStringRecord(r.external_ids_json),
    human_edited_title: Boolean(r.human_edited_title),
    last_event_sequence: Number(r.last_event_sequence ?? 0),
    version: Number(r.version ?? 1),
  };
}

function rowToEvent(r: Record<string, unknown>): CardEvent {
  return {
    event_id: String(r.event_id),
    card_id: String(r.card_id),
    sequence: Number(r.sequence),
    event_type: r.event_type as CardEventType,
    actor_type: r.actor_type as ActorType,
    actor_name: String(r.actor_name),
    source: String(r.source),
    old_value: r.old_value_json ? JSON.parse(String(r.old_value_json)) : null,
    new_value: r.new_value_json ? JSON.parse(String(r.new_value_json)) : null,
    reason: r.reason ? String(r.reason) : null,
    related_object: r.related_object_json ? JSON.parse(String(r.related_object_json)) : null,
    idempotency_key: r.idempotency_key ? String(r.idempotency_key) : null,
    correlation_id: r.correlation_id ? String(r.correlation_id) : null,
    schema_version: Number(r.schema_version ?? 1),
    card_version_before: Number(r.card_version_before ?? 0),
    card_version_after: Number(r.card_version_after ?? 0),
    created_at: String(r.created_at),
  };
}
