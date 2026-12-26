import crypto from 'node:crypto';
import { WorkbenchDatabase } from '../db/database.js';
import type { Priority, SlackRemoteRule, SlackScanConfig } from '../../shared/types.js';
import { isWithinScheduleWindow, nowUtcIso } from '../../shared/time.js';
import { BoardService } from './board-service.js';
import { CardService } from './card-service.js';
import { KeychainService } from './keychain.js';

export const REDACTION_RULE_VERSION = 'v1.0';

export interface IncomingSlackMessage {
  workspace_id: string;
  channel_id: string;
  channel_type: 'channel' | 'dm' | 'mpim';
  dm_id?: string | null;
  message_ts: string;
  thread_ts?: string | null;
  thread_root_ts?: string | null;
  revision?: number;
  edited_at?: string | null;
  deleted?: boolean;
  sender_id: string;
  sender_name: string;
  is_bot?: boolean;
  text: string;
  permalink?: string | null;
  mentions_user?: boolean;
  assigned_to_user?: boolean;
  cc_only?: boolean;
  replied_to_user?: boolean;
  from_user?: boolean;
}

export interface PreFilterResult {
  passed: boolean;
  hit_rule: string | null;
  skip_reason: string | null;
}

export interface RedactionResult {
  ok: boolean;
  redacted_text: string;
  redactions_count: number;
  error?: string;
}

export interface StructuredSlackSummaryItem {
  keep: boolean;
  item_type: 'todo' | 'decision' | 'blocker' | 'progress' | 'reminder';
  title: string;
  summary: string;
  next_step: string;
  priority?: Priority;
  related_refs: string[];
  confidence: number;
  existing_card_id?: string | null;
  discard_reason?: string;
}

export function inferPriorityFromContent(text: string, itemType?: string): Priority {
  if (/(p0|紧急|线上故障|生产故障|宕机|崩溃|资损|安全漏洞|立刻|马上|urgent|sev0|sev1|outage|critical)/i.test(text)) {
    return 'P0';
  }
  if (
    itemType === 'blocker' ||
    /(p1|阻塞|卡住|blocked|报错|故障|bug|修复|今天|尽快|asap|回归|上线前|高优)/i.test(text)
  ) {
    return 'P1';
  }
  if (itemType === 'reminder' || /(p3|低优|顺便|有空|调研|参考|备忘|后续再看|minor|low)/i.test(text)) {
    return 'P3';
  }
  return 'P2';
}

const NOISE_PATTERNS = [
  /^(?:ok|okay|收到|好的|谢谢|感谢|辛苦了|赞|haha|哈哈|早安|晚安|hi|hello|1|＋1|\+1|👍|👌|🙏|🎉|😄|😊|[!！。.~～,\s])+$/iu,
  /^(:[a-z0-9_+-]+:\s*)+$/i,
  /^(上传了文件|shared a file|uploaded an image|joined the channel)\s*$/i,
];

const VAGUE_TITLE_REGEX = /^(跟进进展|进展同步|Slack消息|频道消息|每日同步|\d{4}-\d{2}-\d{2})$/;

/**
 * Sec 6 & 19.2: Read-only Slack Collector ingestion, deterministic pre-filter,
 * local redaction, remote API boundary enforcement, deduplication & checkpointing.
 * Raw Slack text is held ONLY in process memory and NEVER persisted to SQLite or logs.
 */
export class SlackService {
  private schedulerTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly cardService: CardService,
    private readonly boardService: BoardService,
    private readonly keychain: KeychainService
  ) {}

  public getScanConfig(): SlackScanConfig {
    const row = this.wbDb.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'slack_scan_config'")
      .get() as { value_json: string } | undefined;
    if (row) return JSON.parse(row.value_json) as SlackScanConfig;
    return {
      enabled: true,
      timezone: 'Asia/Shanghai',
      window_start: '10:00',
      window_end: '19:00',
      interval_minutes: 5,
      user_handle: 'me',
      user_display_name: 'Me',
      custom_sensitive_patterns: [],
    };
  }

  public updateScanConfig(patch: Partial<SlackScanConfig>): SlackScanConfig {
    const next = { ...this.getScanConfig(), ...patch };
    this.wbDb.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('slack_scan_config', JSON.stringify(next), nowUtcIso());
    return next;
  }

  public listRemoteRules(): SlackRemoteRule[] {
    const rows = this.wbDb.db
      .prepare('SELECT * FROM slack_remote_rules ORDER BY created_at DESC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      scope_type: r.scope_type as SlackRemoteRule['scope_type'],
      scope_id: String(r.scope_id),
      scope_label: String(r.scope_label),
      allow_remote_api: Boolean(r.allow_remote_api),
      reason: r.reason ? String(r.reason) : null,
      created_at: String(r.created_at),
      updated_at: String(r.updated_at),
    }));
  }

  public upsertRemoteRule(input: {
    scope_type: SlackRemoteRule['scope_type'];
    scope_id: string;
    scope_label: string;
    allow_remote_api: boolean;
    reason?: string;
  }): SlackRemoteRule {
    const now = nowUtcIso();
    const id = `srule-${crypto.randomBytes(4).toString('hex')}`;
    this.wbDb.db
      .prepare(
        `INSERT INTO slack_remote_rules (id, scope_type, scope_id, scope_label, allow_remote_api, reason, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id) DO UPDATE SET
           scope_label = excluded.scope_label,
           allow_remote_api = excluded.allow_remote_api,
           reason = excluded.reason,
           updated_at = excluded.updated_at`
      )
      .run(id, input.scope_type, input.scope_id, input.scope_label, input.allow_remote_api ? 1 : 0, input.reason ?? null, now, now);

    return this.listRemoteRules().find((r) => r.scope_type === input.scope_type && r.scope_id === input.scope_id)!;
  }

  /**
   * Sec 6.2: Deterministic local pre-filter before any model call.
   */
  public preFilterMessage(msg: IncomingSlackMessage): PreFilterResult {
    const cfg = this.getScanConfig();
    const trimmed = msg.text.trim();

    if (msg.deleted) {
      return { passed: false, hit_rule: null, skip_reason: 'message_deleted' };
    }
    if (!trimmed) {
      return { passed: false, hit_rule: null, skip_reason: 'empty_content' };
    }
    if (NOISE_PATTERNS.some((re) => re.test(trimmed))) {
      return { passed: false, hit_rule: null, skip_reason: 'noise_or_greeting' };
    }
    if (msg.is_bot && !msg.mentions_user && !msg.assigned_to_user) {
      return { passed: false, hit_rule: null, skip_reason: 'untargeted_bot_message' };
    }
    if (msg.cc_only && !msg.mentions_user && !msg.assigned_to_user) {
      return { passed: false, hit_rule: null, skip_reason: 'cc_only' };
    }

    const mentionTargets = [cfg.user_handle, cfg.user_display_name]
      .map((s) => (s ?? '').trim())
      .filter(Boolean)
      .map((s) => `@${escapeRegExp(s)}`);
    const textMentionsUser =
      Boolean(msg.mentions_user) ||
      (mentionTargets.length > 0 && new RegExp(mentionTargets.join('|'), 'i').test(trimmed));

    if (textMentionsUser) {
      return { passed: true, hit_rule: 'direct_mention', skip_reason: null };
    }
    if (msg.assigned_to_user) {
      return { passed: true, hit_rule: 'explicit_assignment', skip_reason: null };
    }
    if (msg.from_user || msg.sender_name === cfg.user_display_name) {
      return { passed: true, hit_rule: 'user_authored', skip_reason: null };
    }
    if (msg.channel_type === 'dm' || msg.channel_type === 'mpim') {
      return { passed: true, hit_rule: 'direct_or_group_dm', skip_reason: null };
    }
    if (msg.replied_to_user) {
      return { passed: true, hit_rule: 'reply_to_user_thread', skip_reason: null };
    }

    return { passed: false, hit_rule: null, skip_reason: 'no_direct_relevance_signal' };
  }

  /**
   * Sec 6.4: Local redaction covering passwords, tokens, API keys, private keys,
   * emails, phone numbers, customer info, and user custom sensitive patterns.
   */
  public redactSensitiveText(rawText: string): RedactionResult {
    try {
      let text = rawText;
      let count = 0;

      const patterns: Array<[RegExp, string]> = [
        [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
        [/sk-[a-zA-Z0-9_-]{12,}/g, '[REDACTED_API_KEY]'],
        [/xox[baprs]-[a-zA-Z0-9-]{10,}/g, '[REDACTED_SLACK_TOKEN]'],
        [/gh[pousr]_[a-zA-Z0-9]{16,}/g, '[REDACTED_GITHUB_TOKEN]'],
        [/Bearer\s+[a-zA-Z0-9._-]{12,}/gi, 'Bearer [REDACTED_TOKEN]'],
        [/(password|passwd|密码|secret|api_?key|token|access_?token)\s*[:=：]\s*(?!\[REDACTED_)(?:["'][^"'\r\n]+["']|[^\s,;"'，。]+)/gi, '$1=[REDACTED_SECRET]'],
        [/(客户名称|客户账号|customer_name|customer_id)\s*[:=：]\s*(?:["'][^"'\r\n]+["']|[^\s,;"'，。]+)/gi, '$1=[REDACTED_CUSTOMER]'],
        [/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]'],
        [/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]'],
      ];

      for (const [re, replacement] of patterns) {
        text = text.replace(re, (...args) => {
          count++;
          if (replacement.includes('$1') && typeof args[1] === 'string') {
            return replacement.replace('$1', args[1]);
          }
          return replacement;
        });
      }

      const cfg = this.getScanConfig();
      for (const customPattern of cfg.custom_sensitive_patterns ?? []) {
        const trimmedPattern = customPattern.trim();
        if (!trimmedPattern) continue;
        if (trimmedPattern.length > 200 || /(\([^)]*[+*][^)]*\))[+*]/.test(trimmedPattern)) {
          // Reject potentially catastrophic nested quantifiers (ReDoS) by falling back to literal match
          const literalRe = new RegExp(escapeRegExp(trimmedPattern), 'gi');
          text = text.replace(literalRe, () => {
            count++;
            return '[REDACTED_CUSTOM]';
          });
          continue;
        }
        try {
          const re = new RegExp(trimmedPattern, 'gi');
          text = text.replace(re, () => {
            count++;
            return '[REDACTED_CUSTOM]';
          });
        } catch {
          // Invalid user regex: fall back to literal match rather than failing redaction
          const literalRe = new RegExp(escapeRegExp(trimmedPattern), 'gi');
          text = text.replace(literalRe, () => {
            count++;
            return '[REDACTED_CUSTOM]';
          });
        }
      }

      return { ok: true, redacted_text: text, redactions_count: count };
    } catch (err) {
      return { ok: false, redacted_text: '', redactions_count: 0, error: (err as Error).message };
    }
  }

  /**
   * Check whether a Slack message is permitted to be sent to a remote API model.
   * Sec 6.4 & 22: DMs default to prohibited unless explicitly allowed; blocklist rules always win.
   */
  public canSendToRemoteApi(msg: IncomingSlackMessage, projectId?: string | null): { allowed: boolean; basis: string } {
    const profile = this.boardService.getModelProfileByKind('slack_model_profile');
    if (!profile || !profile.enabled) {
      return { allowed: false, basis: 'slack_model_profile_disabled' };
    }
    if (profile.execution_location === 'local_service') {
      return { allowed: true, basis: 'local_model_service' };
    }
    if (!profile.allow_remote_api || !profile.remote_policy_acknowledged || !profile.remote_data_policy_known) {
      return { allowed: false, basis: 'remote_api_not_enabled_or_policy_unconfirmed' };
    }

    const rules = this.listRemoteRules();
    const matchingRules = rules.filter(
      (r) =>
        (r.scope_type === 'workspace' && r.scope_id === msg.workspace_id) ||
        (r.scope_type === 'channel' && r.scope_id === msg.channel_id) ||
        (r.scope_type === 'dm' && (r.scope_id === msg.dm_id || r.scope_id === msg.channel_id)) ||
        (r.scope_type === 'project' && projectId && r.scope_id === projectId)
    );

    const deniedRule = matchingRules.find((r) => !r.allow_remote_api);
    if (deniedRule) {
      return { allowed: false, basis: `blocked_by_rule:${deniedRule.scope_type}:${deniedRule.scope_id}` };
    }

    // Sec 22: DMs default to prohibited for remote API unless explicitly allowed by a DM rule
    if (msg.channel_type === 'dm' || msg.channel_type === 'mpim') {
      const explicitDmAllow = matchingRules.find((r) => r.scope_type === 'dm' && r.allow_remote_api);
      if (!explicitDmAllow) {
        return { allowed: false, basis: 'dm_default_blocked_for_remote_api' };
      }
    }

    return { allowed: true, basis: 'remote_policy_and_scope_verified' };
  }

  /**
   * Sec 6.1, 6.5, 19.1, 19.2: Ingest a batch of messages from the read-only Slack collector plugin.
   * - Deterministic pre-filter -> redaction -> local/remote model summarization -> deduplication & card creation/update.
   * - Raw Slack text is NEVER written to SQLite.
   * - Checkpoints advance safely per channel.
   */
  public async ingestCollectorBatch(input: {
    trigger_type?: 'scheduled' | 'manual' | 'plugin_webhook';
    messages: IncomingSlackMessage[];
    board_id?: string;
    project_id?: string | null;
    customSummarizer?: (redactedText: string, msg: IncomingSlackMessage) => Promise<StructuredSlackSummaryItem[]>;
  }): Promise<{
    scan_run_id: string;
    fetched: number;
    prefilter_passed: number;
    deduped: number;
    model_judged: number;
    cards_created: number;
    cards_updated: number;
    skipped: number;
    failed: number;
    queued_local_count: number;
    created_card_ids: string[];
  }> {
    const scanRunId = `scan-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = nowUtcIso();
    const boardId = input.board_id ?? 'board-default';
    const projectId = input.project_id ?? 'proj-default';

    this.wbDb.db
      .prepare(
        `INSERT INTO slack_scan_runs (scan_run_id, trigger_type, status, started_at, fetched_count)
         VALUES (?, ?, 'running', ?, ?)`
      )
      .run(scanRunId, input.trigger_type ?? 'manual', startedAt, input.messages.length);

    let prefilterPassed = 0;
    let deduped = 0;
    let modelJudged = 0;
    let cardsCreated = 0;
    let cardsUpdated = 0;
    let skipped = 0;
    let failed = 0;
    let queuedLocalCount = 0;
    const createdCardIds: string[] = [];

    const profile = this.boardService.getModelProfileByKind('slack_model_profile');

    for (const msg of input.messages) {
      const revision = msg.revision ?? 1;
      const sourceIdentityKey = `slack:${msg.workspace_id}:${msg.channel_id}:${msg.message_ts}:${revision}`;
      const baseThreadKey = `slack:${msg.workspace_id}:${msg.channel_id}:${msg.thread_root_ts ?? msg.thread_ts ?? msg.message_ts}`;

      // Handle message deletion event (Sec 19.1: mark source deleted, never restore old body)
      if (msg.deleted) {
        this.wbDb.db
          .prepare(
            `UPDATE source_messages SET deleted_at = ?, updated_at = ?
             WHERE provider = 'slack' AND workspace_id = ? AND channel_id = ? AND message_ts = ?`
          )
          .run(nowUtcIso(), nowUtcIso(), msg.workspace_id, msg.channel_id, msg.message_ts);
        skipped++;
        this.advanceCheckpoint(msg.workspace_id, msg.channel_id, msg.message_ts, scanRunId);
        continue;
      }

      // Check exact identity deduplication (replay safety)
      const existingExact = this.wbDb.db
        .prepare(
          `SELECT id, card_id FROM source_messages
           WHERE provider = 'slack' AND workspace_id = ? AND channel_id = ? AND message_ts = ? AND revision = ?`
        )
        .get(msg.workspace_id, msg.channel_id, msg.message_ts, revision) as
        | { id: string; card_id: string | null }
        | undefined;

      if (existingExact) {
        deduped++;
        this.advanceCheckpoint(msg.workspace_id, msg.channel_id, msg.message_ts, scanRunId);
        continue;
      }

      // Step 1: Deterministic pre-filter
      const pre = this.preFilterMessage(msg);
      if (!pre.passed) {
        this.recordSourceMessage({
          msg,
          revision,
          dedupeKey: baseThreadKey,
          scanRunId,
          summary: '',
          relevanceDecision: 'skipped',
          relevanceRule: pre.hit_rule,
          skipReason: pre.skip_reason,
          cardId: null,
          processingStatus: 'skipped',
        });
        skipped++;
        this.advanceCheckpoint(msg.workspace_id, msg.channel_id, msg.message_ts, scanRunId);
        continue;
      }
      prefilterPassed++;

      // Step 2: Local redaction (in memory only)
      const redaction = this.redactSensitiveText(msg.text);
      if (!redaction.ok) {
        queuedLocalCount++;
        failed++;
        continue;
      }

      // Step 3: Check remote API boundary before calling model
      const remoteCheck = this.canSendToRemoteApi(msg, projectId);
      if (!remoteCheck.allowed) {
        // Sec 6.4 & 20 #14/15: Blocked from remote API -> do NOT send remotely, queue for local processing
        this.recordSourceMessage({
          msg,
          revision,
          dedupeKey: baseThreadKey,
          scanRunId,
          summary: '[待本机处理：当前范围禁止外发远程 API]',
          relevanceDecision: 'queued_local',
          relevanceRule: pre.hit_rule,
          skipReason: remoteCheck.basis,
          cardId: null,
          processingStatus: 'queued_local',
        });
        queuedLocalCount++;
        this.advanceCheckpoint(msg.workspace_id, msg.channel_id, msg.message_ts, scanRunId);
        continue;
      }

      // Step 4: Model summarization (using redacted text only; raw text never leaves memory or hits DB)
      let items: StructuredSlackSummaryItem[];
      try {
        modelJudged++;
        if (input.customSummarizer) {
          items = await input.customSummarizer(redaction.redacted_text, msg);
        } else {
          items = this.heuristicSummarize(redaction.redacted_text, msg);
        }

        if (profile) {
          this.logModelCall({
            profileId: profile.id,
            profileVersion: profile.version,
            executionLocation: profile.execution_location,
            redactionRuleVersion: profile.execution_location === 'remote_api' ? REDACTION_RULE_VERSION : null,
            outboundBasis: profile.execution_location === 'remote_api' ? remoteCheck.basis : null,
            outcome: 'succeeded',
          });
        }
      } catch {
        failed++;
        continue;
      }

      // Step 5: Merge or create cards for each kept item (Sec 6.5)
      const keptItems = items.filter((it) => it.keep && it.title.trim() && !VAGUE_TITLE_REGEX.test(it.title.trim()));
      if (keptItems.length === 0) {
        this.recordSourceMessage({
          msg,
          revision,
          dedupeKey: baseThreadKey,
          scanRunId,
          summary: '',
          relevanceDecision: 'discarded_by_model',
          relevanceRule: pre.hit_rule,
          skipReason: items[0]?.discard_reason ?? 'no_actionable_item',
          cardId: null,
          processingStatus: 'skipped',
        });
        skipped++;
        this.advanceCheckpoint(msg.workspace_id, msg.channel_id, msg.message_ts, scanRunId);
        continue;
      }

      // Check existing card for same thread / external issue ref
      const existingThreadRow = this.wbDb.db
        .prepare('SELECT card_id FROM source_messages WHERE dedupe_key = ? AND card_id IS NOT NULL LIMIT 1')
        .get(baseThreadKey) as { card_id: string } | undefined;

      for (let idx = 0; idx < keptItems.length; idx++) {
        const item = keptItems[idx];
        const targetCardId = item.existing_card_id ?? (keptItems.length === 1 ? existingThreadRow?.card_id : null);

        if (targetCardId && this.cardService.getCard(targetCardId)) {
          // Append update to existing card; never overwrite human-edited title (Sec 6.5)
          this.cardService.addComment(
            targetCardId,
            `[Slack 后续更新] ${item.summary}${item.next_step ? `\n下一步：${item.next_step}` : ''}`,
            {
              actor_type: 'slack_collector',
              actor_name: 'Slack 归纳器',
              source: 'slack',
              related_object: { permalink: msg.permalink, channel_id: msg.channel_id, message_ts: msg.message_ts },
              idempotency_key: `slack_comment:${sourceIdentityKey}:${idx}`,
            }
          );
          cardsUpdated++;
          if (idx === 0) {
            this.recordSourceMessage({
              msg,
              revision,
              dedupeKey: baseThreadKey,
              scanRunId,
              summary: item.summary,
              relevanceDecision: 'merged_to_existing',
              relevanceRule: pre.hit_rule,
              skipReason: null,
              cardId: targetCardId,
              processingStatus: 'processed',
            });
          }
        } else {
          const inferredPriority =
            item.priority ?? inferPriorityFromContent(`${item.title} ${item.summary}`, item.item_type);
          const { card, deduplicated } = this.cardService.createCard({
            title: item.title.trim(),
            summary: item.summary,
            description: `${item.summary}${item.next_step ? `\n\n下一步：${item.next_step}` : ''}`,
            board_id: boardId,
            project_id: projectId,
            status: 'planned',
            priority: inferredPriority,
            labels: [item.item_type, ...item.related_refs.slice(0, 3)],
            source_refs: [
              {
                id: `src-slack-${crypto.randomBytes(3).toString('hex')}`,
                source_system: 'slack',
                label: `Slack #${msg.channel_id}`,
                url: msg.permalink ?? null,
                summary: item.summary,
                external_id: `${msg.workspace_id}/${msg.channel_id}/${msg.message_ts}`,
                added_at: nowUtcIso(),
              },
            ],
            unread: true,
            actor_type: 'slack_collector',
            actor_name: 'Slack 归纳器',
            source: 'slack_collector',
            idempotency_key: `slack_card:${sourceIdentityKey}:${idx}`,
          });

          if (!deduplicated) {
            cardsCreated++;
            createdCardIds.push(card.id);
          } else {
            deduped++;
          }

          if (idx === 0) {
            this.recordSourceMessage({
              msg,
              revision,
              dedupeKey: baseThreadKey,
              scanRunId,
              summary: item.summary,
              relevanceDecision: 'created_card',
              relevanceRule: pre.hit_rule,
              skipReason: null,
              cardId: card.id,
              processingStatus: 'processed',
            });
          }
        }
      }

      this.advanceCheckpoint(msg.workspace_id, msg.channel_id, msg.message_ts, scanRunId);
    }

    const finishedAt = nowUtcIso();
    this.wbDb.db
      .prepare(
        `UPDATE slack_scan_runs SET
          status = ?, finished_at = ?, prefilter_passed_count = ?, deduped_count = ?,
          model_judged_count = ?, cards_created_count = ?, cards_updated_count = ?,
          skipped_count = ?, failed_count = ?
         WHERE scan_run_id = ?`
      )
      .run(
        failed > 0 ? 'completed_with_errors' : 'succeeded',
        finishedAt,
        prefilterPassed,
        deduped,
        modelJudged,
        cardsCreated,
        cardsUpdated,
        skipped,
        failed,
        scanRunId
      );

    return {
      scan_run_id: scanRunId,
      fetched: input.messages.length,
      prefilter_passed: prefilterPassed,
      deduped,
      model_judged: modelJudged,
      cards_created: cardsCreated,
      cards_updated: cardsUpdated,
      skipped,
      failed,
      queued_local_count: queuedLocalCount,
      created_card_ids: createdCardIds,
    };
  }

  /**
   * Local deterministic/heuristic item splitter & summarizer when no external LLM endpoint is configured.
   */
  private heuristicSummarize(redactedText: string, msg: IncomingSlackMessage): StructuredSlackSummaryItem[] {
    const cleaned = redactedText.replace(/@[a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '').trim();
    if (!cleaned || NOISE_PATTERNS.some((re) => re.test(cleaned))) {
      return [
        {
          keep: false,
          item_type: 'progress',
          title: '',
          summary: '',
          next_step: '',
          related_refs: [],
          confidence: 0.9,
          discard_reason: 'no_substantive_content',
        },
      ];
    }

    // Split numbered or bulleted multi-item messages (e.g., "1. ... 2. ...")
    const numberedParts = cleaned
      .split(/(?:^|\n|\s)(?=[1-9][.、)]\s*)/)
      .map((s) => s.replace(/^[1-9][.、)]\s*/, '').trim())
      .filter((s) => s.length >= 4);

    const segments = numberedParts.length >= 2 ? numberedParts : [cleaned];
    const refs = Array.from(new Set((cleaned.match(/(?:PR|ISSUE|JIRA|BUG)?#?\d{2,}|[A-Z]+-\d+/gi) ?? []).slice(0, 5)));

    return segments.map((seg) => {
      const firstLine = seg.split('\n')[0].trim();
      const title = firstLine.length > 60 ? `${firstLine.slice(0, 57)}...` : firstLine;
      const itemType: StructuredSlackSummaryItem['item_type'] = /(阻塞|卡住|blocked|报错|故障)/i.test(seg)
        ? 'blocker'
        : /(确认|决定|方案|评审)/i.test(seg)
          ? 'decision'
          : /(提醒|注意|截止)/i.test(seg)
            ? 'reminder'
            : 'todo';

      return {
        keep: true,
        item_type: itemType,
        title,
        summary: seg.slice(0, 240),
        next_step: `确认并处理来自 ${msg.sender_name} 的事项`,
        priority: inferPriorityFromContent(seg, itemType),
        related_refs: refs,
        confidence: 0.85,
      };
    });
  }

  public startScheduler(): void {
    if (this.schedulerTimer) return;
    // Check every 60 seconds whether we're inside the configured Asia/Shanghai window & interval
    this.schedulerTimer = setInterval(() => {
      const cfg = this.getScanConfig();
      if (!cfg.enabled) return;
      const now = new Date();
      if (!isWithinScheduleWindow(now, cfg.window_start, cfg.window_end, cfg.timezone)) return;
      if (now.getMinutes() % Math.max(1, cfg.interval_minutes) !== 0) return;

      // Record scheduled heartbeat run (external read-only Slack plugin pushes or pulls via API/CLI)
      const runId = `scan-sched-${Date.now()}`;
      const ts = nowUtcIso();
      this.wbDb.db
        .prepare(
          `INSERT INTO slack_scan_runs (scan_run_id, trigger_type, status, started_at, finished_at)
           VALUES (?, 'scheduled', 'succeeded', ?, ?)`
        )
        .run(runId, ts, ts);
    }, 60_000);
    this.schedulerTimer.unref();
  }

  public stopScheduler(): void {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  public getScanStatus() {
    const recentRuns = this.wbDb.db
      .prepare('SELECT * FROM slack_scan_runs ORDER BY started_at DESC LIMIT 20')
      .all() as Array<Record<string, unknown>>;
    const checkpoints = this.wbDb.db
      .prepare('SELECT * FROM slack_checkpoints ORDER BY updated_at DESC')
      .all() as Array<Record<string, unknown>>;
    const queuedLocal = this.wbDb.db
      .prepare("SELECT COUNT(*) as c FROM source_messages WHERE processing_status = 'queued_local'")
      .get() as { c: number };

    return {
      config: this.getScanConfig(),
      last_success_at: recentRuns.find((r) => r.status === 'succeeded')?.finished_at ?? null,
      last_failure_at: recentRuns.find((r) => r.status !== 'succeeded')?.finished_at ?? null,
      queued_local_count: queuedLocal?.c ?? 0,
      checkpoints,
      recent_runs: recentRuns,
    };
  }

  private advanceCheckpoint(workspaceId: string, channelId: string, lastTs: string, scanRunId: string): void {
    const key = `${workspaceId}:${channelId}`;
    this.wbDb.db
      .prepare(
        `INSERT INTO slack_checkpoints (channel_key, workspace_id, channel_id, last_ts, last_scan_run_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
           last_ts = CASE WHEN excluded.last_ts > slack_checkpoints.last_ts THEN excluded.last_ts ELSE slack_checkpoints.last_ts END,
           last_scan_run_id = excluded.last_scan_run_id,
           updated_at = excluded.updated_at`
      )
      .run(key, workspaceId, channelId, lastTs, scanRunId, nowUtcIso());
  }

  private recordSourceMessage(params: {
    msg: IncomingSlackMessage;
    revision: number;
    dedupeKey: string;
    scanRunId: string;
    summary: string;
    relevanceDecision: string;
    relevanceRule: string | null;
    skipReason: string | null;
    cardId: string | null;
    processingStatus: string;
  }): void {
    const now = nowUtcIso();
    const profile = this.boardService.getModelProfileByKind('slack_model_profile');
    this.wbDb.db
      .prepare(
        `INSERT OR IGNORE INTO source_messages (
          id, provider, workspace_id, channel_id, dm_id, message_ts, thread_ts, thread_root_ts,
          revision, edited_at, permalink, summary, relevance_decision, relevance_rule, skip_reason,
          model_name, model_version, processed, card_id, dedupe_key, scan_run_id, processing_status,
          created_at, updated_at
        ) VALUES (?, 'slack', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `smsg-${crypto.randomUUID()}`,
        params.msg.workspace_id,
        params.msg.channel_id,
        params.msg.dm_id ?? null,
        params.msg.message_ts,
        params.msg.thread_ts ?? null,
        params.msg.thread_root_ts ?? params.msg.thread_ts ?? params.msg.message_ts,
        params.revision,
        params.msg.edited_at ?? null,
        params.msg.permalink ?? null,
        params.summary,
        params.relevanceDecision,
        params.relevanceRule,
        params.skipReason,
        profile?.model ?? null,
        profile ? `v${profile.version}` : null,
        params.processingStatus === 'processed' ? 1 : 0,
        params.cardId,
        params.dedupeKey,
        params.scanRunId,
        params.processingStatus,
        now,
        now
      );
  }

  private logModelCall(params: {
    profileId: string;
    profileVersion: number;
    executionLocation: string;
    redactionRuleVersion: string | null;
    outboundBasis: string | null;
    outcome: string;
    errorMessage?: string;
  }): void {
    this.wbDb.db
      .prepare(
        `INSERT INTO model_call_logs (
          id, model_profile_id, profile_version, execution_location,
          redaction_rule_version, outbound_policy_basis, outcome, error_message, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        `mcall-${crypto.randomUUID()}`,
        params.profileId,
        params.profileVersion,
        params.executionLocation,
        params.redactionRuleVersion,
        params.outboundBasis,
        params.outcome,
        params.errorMessage ?? null,
        nowUtcIso()
      );
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
