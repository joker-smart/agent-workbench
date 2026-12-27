import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { WorkbenchDatabase } from '../db/database.js';
import type { Card, Priority, SlackRemoteRule, SlackScanConfig, SourceRef } from '../../shared/types.js';
import { getMinutesInTimeZone, isValidTimeZone, isWithinScheduleWindow, nowUtcIso } from '../../shared/time.js';
import { BoardService } from './board-service.js';
import { CardService } from './card-service.js';
import { CodexAppServerProvider } from './codex-provider.js';
import { KeychainService } from './keychain.js';
import type { SessionService } from './session-service.js';
import { buildSlackMcpInstructionBlock, discoverSlackMcpInfo } from './slack-mcp-discovery.js';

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
  item_type: 'todo' | 'decision' | 'blocker' | 'progress' | 'reminder' | 'pr_review';
  title: string;
  summary: string;
  next_step: string;
  priority?: Priority;
  related_refs: string[];
  confidence: number;
  existing_card_id?: string | null;
  pr_url?: string | null;
  discard_reason?: string;
}

export interface AutomatedPrReviewResult {
  verdict: 'approve_ready' | 'changes_requested' | 'needs_human';
  summary: string;
  issues: string[];
  slack_reply: string;
}

const PR_URL_REGEX = /https?:\/\/[^\s<>|)]+(?:\/pull\/\d+|\/-\/merge_requests\/\d+)/i;
const PR_REVIEW_INTENT_REGEX = /(review|cr|code\s*review|看一下\s*pr|帮忙看下|审核|看下这个\s*pr|看下\s*mr|approve|lgtm|合入前|再看下|已修改|已修复|重新看|updated|fixed)/i;
const PR_CLOSING_NOISE_REGEX = /^(?:已合并|merged|已\s*approve|approved|thanks|谢谢|辛苦了?|done|closed|已合入)[!！。.\s]*$/i;
const CC_PREFIX_REGEX = /^\s*(?:cc|抄送|fyi|知会)\s*[:：,\s]/i;

export function extractPrUrl(text: string): string | null {
  const match = text.match(PR_URL_REGEX);
  return match ? match[0].replace(/[.,;!?)]+$/, '') : null;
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
  private lastScheduledAtMs = 0;
  private scanInFlight = false;

  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly cardService: CardService,
    private readonly boardService: BoardService,
    private readonly keychain: KeychainService,
    private readonly codexProvider?: CodexAppServerProvider,
    private readonly sessionService?: SessionService
  ) {}

  public getScanConfig(): SlackScanConfig {
    const row = this.wbDb.db
      .prepare("SELECT value_json FROM app_settings WHERE key = 'slack_scan_config'")
      .get() as { value_json: string } | undefined;
    const defaults: SlackScanConfig = {
      enabled: true,
      timezone: 'Asia/Shanghai',
      window_start: '10:00',
      window_end: '19:00',
      interval_minutes: 5,
      user_handle: 'me',
      user_display_name: 'Me',
      custom_sensitive_patterns: [],
      auto_pr_review: true,
      auto_reply_slack_on_pr_issues: true,
    };
    if (row) return { ...defaults, ...(JSON.parse(row.value_json) as Partial<SlackScanConfig>) };
    return defaults;
  }

  public updateScanConfig(patch: Partial<SlackScanConfig>): SlackScanConfig {
    if (patch.timezone !== undefined && !isValidTimeZone(patch.timezone)) {
      throw new Error(`无效的时区名称：${patch.timezone}（请使用标准 IANA 时区，如 Asia/Shanghai）`);
    }
    if (patch.interval_minutes !== undefined) {
      const n = Number(patch.interval_minutes);
      if (!Number.isFinite(n) || n < 1 || n > 1440) {
        throw new Error('扫描间隔必须为 1 到 1440 之间的数字（分钟）');
      }
      patch = { ...patch, interval_minutes: Math.floor(n) };
    }
    if (
      patch.custom_sensitive_patterns !== undefined &&
      (!Array.isArray(patch.custom_sensitive_patterns) ||
        !patch.custom_sensitive_patterns.every((p) => typeof p === 'string'))
    ) {
      throw new Error('custom_sensitive_patterns 必须为字符串数组');
    }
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
    if (typeof input.allow_remote_api !== 'boolean') {
      throw new Error('allow_remote_api 必须为布尔值');
    }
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
    if (CC_PREFIX_REGEX.test(trimmed) && !msg.assigned_to_user) {
      return { passed: false, hit_rule: null, skip_reason: 'cc_only' };
    }

    const mentionTargets = [cfg.user_handle, cfg.user_display_name]
      .map((s) => (s ?? '').trim())
      .filter(Boolean)
      .map((s) => `(?:^|[\\s,，:：(（])@${escapeRegExp(s)}(?=$|[\\s,，。.:：)）!！?？])`);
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
    customPrReviewer?: (params: {
      card: Card;
      prUrl: string;
      msg: IncomingSlackMessage;
    }) => Promise<AutomatedPrReviewResult>;
    customSlackReplier?: (params: {
      channel_id: string;
      thread_ts: string;
      text: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    asyncPrReview?: boolean;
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
    pr_reviews_triggered: number;
    slack_replies_sent: number;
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
    let prReviewsTriggered = 0;
    let slackRepliesSent = 0;
    const createdCardIds: string[] = [];
    const failedChannels = new Set<string>();
    const cfg = this.getScanConfig();

    const profile = this.boardService.getModelProfileByKind('slack_model_profile');
    const safeAdvance = (workspaceId: string, channelId: string, lastTs: string) => {
      const chKey = `${workspaceId}:${channelId}`;
      if (failedChannels.has(chKey)) return;
      this.advanceCheckpoint(workspaceId, channelId, lastTs, scanRunId);
    };

    // Sort messages ascending by message_ts so per-channel checkpoints never skip an older failed message
    const orderedMessages = [...input.messages].sort((a, b) => {
      const ta = Number.parseFloat(String(a?.message_ts ?? '0'));
      const tb = Number.parseFloat(String(b?.message_ts ?? '0'));
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return String(a?.message_ts ?? '').localeCompare(String(b?.message_ts ?? ''));
    });

    let batchErrorMessage: string | null = null;
    try {
    for (const rawMsg of orderedMessages) {
      if (
        !rawMsg ||
        typeof rawMsg !== 'object' ||
        typeof rawMsg.text !== 'string' ||
        typeof rawMsg.workspace_id !== 'string' ||
        !rawMsg.workspace_id.trim() ||
        typeof rawMsg.channel_id !== 'string' ||
        !rawMsg.channel_id.trim() ||
        typeof rawMsg.message_ts !== 'string' ||
        !rawMsg.message_ts.trim()
      ) {
        failed++;
        continue;
      }
      const msg = rawMsg;
      const chKey = `${msg.workspace_id}:${msg.channel_id}`;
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
        safeAdvance(msg.workspace_id, msg.channel_id, msg.message_ts);
        continue;
      }

      // Check exact identity deduplication (replay safety).
      // Allow previously 'queued_local' messages to be reprocessed if policy now permits.
      const existingExact = this.wbDb.db
        .prepare(
          `SELECT id, card_id, processing_status FROM source_messages
           WHERE provider = 'slack' AND workspace_id = ? AND channel_id = ? AND message_ts = ? AND revision = ?`
        )
        .get(msg.workspace_id, msg.channel_id, msg.message_ts, revision) as
        | { id: string; card_id: string | null; processing_status: string }
        | undefined;

      if (existingExact && existingExact.processing_status !== 'queued_local') {
        deduped++;
        safeAdvance(msg.workspace_id, msg.channel_id, msg.message_ts);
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
        safeAdvance(msg.workspace_id, msg.channel_id, msg.message_ts);
        continue;
      }
      prefilterPassed++;

      // Step 2: Local redaction (in memory only)
      const redaction = this.redactSensitiveText(msg.text);
      if (!redaction.ok) {
        queuedLocalCount++;
        failed++;
        failedChannels.add(chKey);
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
        // Do NOT advance checkpoint past a queued_local message so it is never permanently lost
        failedChannels.add(chKey);
        continue;
      }

      // Step 4: Model semantic triage & summarization using page's configured slack_model_profile
      let items: StructuredSlackSummaryItem[];
      try {
        modelJudged++;
        if (input.customSummarizer) {
          items = await input.customSummarizer(redaction.redacted_text, msg);
        } else if (this.codexProvider?.getCapabilities().mode === 'live') {
          const activeCards = this.cardService.listCards({
            boardId,
            status: ['planned', 'in_progress', 'pending_review', 'blocked'],
          });
          items = await this.summarizeWithConfiguredModel(redaction.redacted_text, msg, activeCards);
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
        failedChannels.add(chKey);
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
        safeAdvance(msg.workspace_id, msg.channel_id, msg.message_ts);
        continue;
      }

      // Check existing card for same thread / external issue ref / PR URL
      const existingThreadRow = this.wbDb.db
        .prepare('SELECT card_id FROM source_messages WHERE dedupe_key = ? AND card_id IS NOT NULL LIMIT 1')
        .get(baseThreadKey) as { card_id: string } | undefined;

      const activeBoardCards = this.cardService.listCards({
        boardId,
        status: ['planned', 'in_progress', 'pending_review', 'blocked'],
      });
      const activeBoardCardIds = new Set(activeBoardCards.map((c) => c.id));

      for (let idx = 0; idx < keptItems.length; idx++) {
        const item = keptItems[idx];
        // Security (H8): Only accept pr_url if it actually appeared in the message text (never trust fabricated LLM URLs)
        const textPrUrl = extractPrUrl(redaction.redacted_text);
        const detectedPrUrl =
          item.pr_url && redaction.redacted_text.includes(item.pr_url) ? item.pr_url : textPrUrl;
        const isPrReview =
          item.item_type === 'pr_review' ||
          (Boolean(detectedPrUrl) && PR_REVIEW_INTENT_REGEX.test(`${item.title} ${item.summary} ${redaction.redacted_text}`));

        // Security (H8): Only accept LLM-suggested existing_card_id if it belongs to active cards in this board
        const validatedExistingCardId =
          item.existing_card_id && activeBoardCardIds.has(item.existing_card_id) ? item.existing_card_id : null;

        // Also try matching existing open card by PR URL across threads/channels
        const existingPrCard =
          !validatedExistingCardId && detectedPrUrl
            ? activeBoardCards.find((c) => c.source_refs.some((s) => s.url === detectedPrUrl))
            : undefined;

        const targetCardId =
          validatedExistingCardId ??
          existingPrCard?.id ??
          (keptItems.length === 1 ? existingThreadRow?.card_id : null);

        let touchedCard: Card | null = null;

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
          touchedCard = this.cardService.getCard(targetCardId);
          if (touchedCard && detectedPrUrl && !touchedCard.source_refs.some((s) => s.url === detectedPrUrl)) {
            touchedCard = this.cardService.addSourceRef(
              touchedCard.id,
              {
                source_system: detectedPrUrl.includes('github.com') ? 'github' : 'manual',
                label: `PR Review 链接`,
                url: detectedPrUrl,
                summary: item.title.trim(),
                external_id: detectedPrUrl,
              },
              'slack_collector',
              'Slack 归纳器'
            );
          }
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
          const validPriorities = new Set<Priority>(['P0', 'P1', 'P2', 'P3']);
          const inferredPriority: Priority =
            item.priority && validPriorities.has(item.priority)
              ? item.priority
              : inferPriorityFromContent(`${item.title} ${item.summary}`, item.item_type);
          const sourceRefs: SourceRef[] = [
            {
              id: `src-slack-${crypto.randomBytes(3).toString('hex')}`,
              source_system: 'slack',
              label: `Slack #${msg.channel_id}`,
              url: msg.permalink ?? null,
              summary: item.summary,
              external_id: `${msg.workspace_id}/${msg.channel_id}/${msg.message_ts}`,
              added_at: nowUtcIso(),
            },
          ];
          if (detectedPrUrl) {
            sourceRefs.push({
              id: `src-pr-${crypto.randomBytes(3).toString('hex')}`,
              source_system: detectedPrUrl.includes('github.com') ? 'github' : 'manual',
              label: `PR Review 链接`,
              url: detectedPrUrl,
              summary: item.title.trim(),
              external_id: detectedPrUrl,
              added_at: nowUtcIso(),
            });
          }

          const labels = Array.from(
            new Set([isPrReview ? 'pr_review' : item.item_type, ...item.related_refs.slice(0, 3)])
          );
          const { card, deduplicated } = this.cardService.createCard({
            title: item.title.trim(),
            summary: item.summary,
            description: `${item.summary}${detectedPrUrl ? `\n\nPR 链接：${detectedPrUrl}` : ''}${item.next_step ? `\n\n下一步：${item.next_step}` : ''}`,
            board_id: boardId,
            project_id: projectId,
            status: 'planned',
            priority: inferredPriority,
            labels,
            source_refs: sourceRefs,
            unread: true,
            actor_type: 'slack_collector',
            actor_name: 'Slack 归纳器',
            source: 'slack_collector',
            idempotency_key: `slack_card:${sourceIdentityKey}:${idx}`,
          });
          touchedCard = card;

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

        // Step 6: Auto-dispatch PR Code Review when PR review or re-review request is detected
        const cardPrUrl =
          detectedPrUrl ??
          touchedCard?.source_refs.find((s) => s.url && PR_URL_REGEX.test(s.url))?.url ??
          null;
        const cleanedForPrCheck = redaction.redacted_text.replace(/@[a-zA-Z0-9._\u4e00-\u9fa5-]+/g, '').trim();
        const isClosingChatter = PR_CLOSING_NOISE_REGEX.test(cleanedForPrCheck);
        const isExistingPrCardReReview =
          Boolean(cardPrUrl) &&
          !isClosingChatter &&
          Boolean(touchedCard?.labels.includes('pr_review')) &&
          PR_REVIEW_INTENT_REGEX.test(`${item.title} ${item.summary} ${cleanedForPrCheck}`);
        const shouldDispatchPrReview =
          !isClosingChatter &&
          (isPrReview || isExistingPrCardReReview) &&
          Boolean(cardPrUrl) &&
          Boolean(touchedCard) &&
          cfg.auto_pr_review !== false &&
          (Boolean(input.customPrReviewer) || this.codexProvider?.getCapabilities().mode === 'live');

        if (shouldDispatchPrReview && cardPrUrl && touchedCard) {
          prReviewsTriggered++;
          const runReview = async () => {
            try {
              const reviewOutcome = await this.dispatchAutomatedPrReview({
                card: touchedCard!,
                prUrl: cardPrUrl,
                msg,
                autoReplySlack: cfg.auto_reply_slack_on_pr_issues !== false,
                customPrReviewer: input.customPrReviewer,
                customSlackReplier: input.customSlackReplier,
              });
              if (reviewOutcome.repliedToSlack) {
                slackRepliesSent++;
              }
            } catch (err) {
              failed++;
              try {
                this.cardService.addComment(
                  touchedCard!.id,
                  `[自动 PR Review 执行失败] ${(err as Error).message}\nPR 链接：${cardPrUrl}`,
                  {
                    actor_type: 'agent',
                    actor_name: 'PR Review Agent',
                    source: 'slack_pr_review',
                  }
                );
              } catch {
                // ignore
              }
            }
          };

          if (input.asyncPrReview) {
            void runReview();
          } else {
            await runReview();
          }
        }
      }

      safeAdvance(msg.workspace_id, msg.channel_id, msg.message_ts);
    }
    } catch (err) {
      failed++;
      batchErrorMessage = (err as Error).message;
      throw err;
    } finally {
      const finishedAt = nowUtcIso();
      this.wbDb.db
        .prepare(
          `UPDATE slack_scan_runs SET
            status = ?, finished_at = ?, prefilter_passed_count = ?, deduped_count = ?,
            model_judged_count = ?, cards_created_count = ?, cards_updated_count = ?,
            skipped_count = ?, failed_count = ?, error_message = ?
           WHERE scan_run_id = ?`
        )
        .run(
          batchErrorMessage ? 'failed' : failed > 0 ? 'completed_with_errors' : 'succeeded',
          finishedAt,
          prefilterPassed,
          deduped,
          modelJudged,
          cardsCreated,
          cardsUpdated,
          skipped,
          failed,
          batchErrorMessage,
          scanRunId
        );
    }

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
      pr_reviews_triggered: prReviewsTriggered,
      slack_replies_sent: slackRepliesSent,
    };
  }

  /**
   * Trigger a live Slack MCP scan when Codex provider is connected, or record an empty scan when offline/test.
   */
  public async triggerLiveOrEmptyScan(input?: {
    trigger_type?: 'scheduled' | 'manual';
    board_id?: string;
    project_id?: string | null;
  }) {
    if (this.scanInFlight) {
      return {
        scan_run_id: `scan-busy-${Date.now()}`,
        fetched: 0,
        prefilter_passed: 0,
        deduped: 0,
        model_judged: 0,
        cards_created: 0,
        cards_updated: 0,
        skipped: 0,
        failed: 0,
        queued_local_count: 0,
        created_card_ids: [],
        pr_reviews_triggered: 0,
        slack_replies_sent: 0,
        note: '已有 Slack 扫描任务正在执行，本次跳过并发触发',
      };
    }

    // Acquire scanInFlight synchronously before any await to prevent TOCTOU races
    this.scanInFlight = true;
    try {
      if (this.codexProvider && this.codexProvider.getCapabilities().mode !== 'live') {
        try {
          await this.codexProvider.ensureConnected(process.cwd());
        } catch {
          // stay in fallback mode if Codex CLI is unavailable
        }
      }

      if (this.codexProvider?.getCapabilities().mode !== 'live') {
        return await this.ingestCollectorBatch({
          trigger_type: input?.trigger_type ?? 'manual',
          messages: [],
          board_id: input?.board_id,
          project_id: input?.project_id,
        });
      }

      const fetchedMessages = await this.fetchNewMessagesViaSlackMcp();
      return await this.ingestCollectorBatch({
        trigger_type: input?.trigger_type ?? 'manual',
        messages: fetchedMessages,
        board_id: input?.board_id,
        project_id: input?.project_id,
        asyncPrReview: true,
      });
    } catch (err) {
      const scanRunId = `scan-err-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const ts = nowUtcIso();
      this.wbDb.db
        .prepare(
          `INSERT INTO slack_scan_runs (scan_run_id, trigger_type, status, started_at, finished_at, failed_count, error_message)
           VALUES (?, ?, 'failed', ?, ?, 1, ?)`
        )
        .run(scanRunId, input?.trigger_type ?? 'manual', ts, ts, (err as Error).message);
      throw err;
    } finally {
      this.scanInFlight = false;
    }
  }

  private resolveLiveCodexModel(profileKind: 'slack_model_profile' | 'codex_provider_profile'): {
    modelId: string;
    effort: string;
  } {
    const profile = this.boardService.getModelProfileByKind(profileKind);
    const liveModels = this.codexProvider?.getCapabilities().models ?? [];
    const configured = profile?.model?.trim() ?? '';
    const isLegacyOllamaModel = configured.includes(':') || configured === 'qwen2.5:7b';
    const isKnownLive = liveModels.length === 0 || liveModels.some((m) => m.id === configured);
    const modelId =
      configured && !isLegacyOllamaModel && isKnownLive
        ? configured
        : liveModels[0]?.id ?? 'o4-mini';
    const effort = String(
      profile?.reasoning_params?.reasoning_effort ?? (profileKind === 'slack_model_profile' ? 'low' : 'medium')
    );
    return { modelId, effort };
  }

  /**
   * Use the page's configured Slack model + Slack MCP to pull new messages since last checkpoints.
   */
  public async fetchNewMessagesViaSlackMcp(): Promise<IncomingSlackMessage[]> {
    if (!this.codexProvider || this.codexProvider.getCapabilities().mode !== 'live') {
      return [];
    }

    const cfg = this.getScanConfig();
    const { modelId, effort } = this.resolveLiveCodexModel('slack_model_profile');

    const checkpoints = this.wbDb.db
      .prepare('SELECT workspace_id, channel_id, last_ts FROM slack_checkpoints ORDER BY updated_at DESC LIMIT 50')
      .all() as Array<{ workspace_id: string; channel_id: string; last_ts: string }>;

    const checkpointLines =
      checkpoints.length > 0
        ? checkpoints.map((c) => `- workspace=${c.workspace_id}, channel=${c.channel_id}, last_ts=${c.last_ts}`).join('\n')
        : '（尚无历史游标，请拉取最近 2 小时内与当前用户相关的新消息）';

    const isPlaceholderUser =
      (!cfg.user_handle || cfg.user_handle.toLowerCase() === 'me') &&
      (!cfg.user_display_name || cfg.user_display_name.toLowerCase() === 'me');
    const userIdentityDesc = isPlaceholderUser
      ? '当前已授权登录 Slack MCP 的账号本人（不要按字面去搜索 "@me"，请直接使用 Slack MCP 中当前登录用户身份检索与本人相关的 @提及、私聊 DM、群聊 MPIM 及参与线程）'
      : `当前用户（handle: ${cfg.user_handle}, display_name: ${cfg.user_display_name}）`;

    const prompt = [
      buildSlackMcpInstructionBlock(),
      `你的任务：通过 Slack MCP 增量读取与${userIdentityDesc}相关的新消息（包括 @提及、私聊 DM、群聊 MPIM、以及用户参与的线程回复）。`,
      `历史增量游标（仅拉取时间戳大于对应 last_ts 的新消息）：\n${checkpointLines}`,
      `请直接调用 Slack MCP 工具读取新消息，最后**仅输出严格 JSON 数组**（不要加 Markdown 解释文字），每个元素格式如下：`,
      `[`,
      `  {`,
      `    "workspace_id": "W...",`,
      `    "channel_id": "C... 或 D...",`,
      `    "channel_type": "channel | dm | mpim",`,
      `    "message_ts": "1700000000.000100",`,
      `    "thread_ts": "可选，原线程根时间戳",`,
      `    "sender_id": "U...",`,
      `    "sender_name": "发送者姓名",`,
      `    "is_bot": false,`,
      `    "text": "消息正文（保留 PR 链接）",`,
      `    "permalink": "https://...slack.com/archives/...",`,
      `    "mentions_user": true,`,
      `    "cc_only": false,`,
      `    "replied_to_user": false`,
      `  }`,
      `]`,
      `如果没有新增消息，输出 []。`,
    ].join('\n\n');

    const { threadId } = await this.codexProvider.startThread({
      cwd: process.cwd(),
      modelId,
      permissionMode: 'local_analysis',
      approvalMode: 'auto',
    });

    const { replyText } = await this.codexProvider.sendTurn({
      threadId,
      cwd: process.cwd(),
      text: prompt,
      modelId,
      effort,
      permissionMode: 'local_analysis',
      approvalMode: 'auto',
      timeoutMs: 90_000,
      autoApproveServerRequests: (req) => isSafeSlackMcpApproval(req, { allowWrite: false }),
    });

    const parsed = extractJsonFromModelReply<IncomingSlackMessage[]>(replyText);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (m) =>
        m &&
        typeof m === 'object' &&
        typeof m.channel_id === 'string' &&
        typeof m.message_ts === 'string' &&
        typeof m.text === 'string'
    );
  }

  /**
   * Semantic triage & summarization via the page's configured Slack model profile (Codex App Server).
   * Filters CC-only / noise, matches existing open cards across threads, and identifies PR review requests.
   */
  private async summarizeWithConfiguredModel(
    redactedText: string,
    msg: IncomingSlackMessage,
    activeCards: Card[]
  ): Promise<StructuredSlackSummaryItem[]> {
    if (!this.codexProvider || this.codexProvider.getCapabilities().mode !== 'live') {
      return this.heuristicSummarize(redactedText, msg);
    }

    const { modelId, effort } = this.resolveLiveCodexModel('slack_model_profile');

    const cardContext = activeCards
      .slice(0, 40)
      .map((c) => {
        const urls = c.source_refs.map((s) => s.url).filter(Boolean).join(', ');
        return `- id=${c.id} | status=${c.status} | title=${c.title}${urls ? ` | refs=${urls}` : ''}`;
      })
      .join('\n');

    const prompt = [
      `你是个人研发工作台的 Slack 语义分诊器。请判断下面这条 Slack 消息是否需要用户本人采取行动，并输出严格 JSON 数组。`,
      `规则：`,
      `1. 如果只是抄送（CC / FYI / 知会同步）、寒暄、无关群聊，或不需要用户本人跟进，返回 [{"keep": false, "item_type": "progress", "title": "", "summary": "", "next_step": "", "related_refs": [], "confidence": 0.9, "discard_reason": "cc_or_irrelevant"}]。`,
      `2. 如果消息与下方「当前未完成看板卡片」中的某张卡片属于同一件事或同一个 PR（即使在不同频道或新线程），必须在 existing_card_id 填入该卡片 id，以便追加评论跟踪。`,
      `3. 如果有人请用户帮忙 Review PR / MR（包含 GitHub pull 或 GitLab merge_requests 链接），item_type 设为 "pr_review"，并在 pr_url 填入完整 PR 链接。`,
      `4. 如果一条消息包含多个独立待办，拆分为多个对象。`,
      `当前未完成看板卡片：\n${cardContext || '（暂无）'}`,
      `待分诊消息（已本地脱敏）：\n发送者：${msg.sender_name}\n频道：${msg.channel_id} (${msg.channel_type})\n内容：${redactedText}`,
      `请**仅输出 JSON 数组**，元素字段：keep, item_type ("todo"|"decision"|"blocker"|"progress"|"reminder"|"pr_review"), title, summary, next_step, priority ("P0"|"P1"|"P2"|"P3"), related_refs (string[]), confidence (0-1), existing_card_id (string|null), pr_url (string|null), discard_reason (optional string)。`,
    ].join('\n\n');

    const { threadId } = await this.codexProvider.startThread({
      cwd: process.cwd(),
      modelId,
      permissionMode: 'read_only',
    });

    const { replyText } = await this.codexProvider.sendTurn({
      threadId,
      cwd: process.cwd(),
      text: prompt,
      modelId,
      effort,
      permissionMode: 'read_only',
      timeoutMs: 45_000,
    });

    const parsed = extractJsonFromModelReply<StructuredSlackSummaryItem[]>(replyText);
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return this.heuristicSummarize(redactedText, msg);
    }
    return parsed.map((it) => ({
      keep: Boolean(it.keep),
      item_type: it.item_type ?? 'todo',
      title: String(it.title ?? ''),
      summary: String(it.summary ?? ''),
      next_step: String(it.next_step ?? ''),
      priority: it.priority,
      related_refs: Array.isArray(it.related_refs) ? it.related_refs.map(String) : [],
      confidence: typeof it.confidence === 'number' ? it.confidence : 0.85,
      existing_card_id: it.existing_card_id ?? null,
      pr_url: it.pr_url ?? extractPrUrl(redactedText),
      discard_reason: it.discard_reason,
    }));
  }

  /**
   * Automated PR Code Review workflow:
   * - Runs Codex review against the PR diff & matched local repo;
   * - If changes_requested -> posts findings to card & replies in original Slack thread via Slack MCP;
   * - If approve_ready -> moves card to pending_review ('待验收') with PR link so user can click to approve.
   */
  public async dispatchAutomatedPrReview(params: {
    card: Card;
    prUrl: string;
    msg: IncomingSlackMessage;
    autoReplySlack: boolean;
    customPrReviewer?: (input: {
      card: Card;
      prUrl: string;
      msg: IncomingSlackMessage;
    }) => Promise<AutomatedPrReviewResult>;
    customSlackReplier?: (input: {
      channel_id: string;
      thread_ts: string;
      text: string;
    }) => Promise<{ ok: boolean; error?: string }>;
  }): Promise<{ result: AutomatedPrReviewResult; repliedToSlack: boolean }> {
    const { card, prUrl, msg } = params;

    // Move card to in_progress while Agent reviews (supports initial review from planned AND re-review from blocked/pending_review)
    const latestBeforeReview = this.cardService.getCard(card.id) ?? card;
    if (
      latestBeforeReview.status === 'planned' ||
      latestBeforeReview.status === 'blocked' ||
      latestBeforeReview.status === 'pending_review'
    ) {
      try {
        this.cardService.transitionStatus(card.id, 'in_progress', {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          reason:
            latestBeforeReview.status === 'blocked'
              ? `收到作者修改反馈，自动开始 PR 复审：${prUrl}`
              : `自动开始代码审核：${prUrl}`,
        });
      } catch {
        // ignore if already transitioned
      }
    }

    const matchedRepos = this.boardService.matchReposByText(`${card.title} ${prUrl} ${msg.text}`);
    const reviewCwd = matchedRepos[0]?.path ?? process.cwd();
    const { modelId: reviewModelId, effort: reviewEffort } = this.resolveLiveCodexModel('codex_provider_profile');

    let reviewResult: AutomatedPrReviewResult;
    let reviewThreadId: string | null = null;
    if (params.customPrReviewer) {
      reviewResult = await params.customPrReviewer({ card, prUrl, msg });
    } else {
      const codexRes = await this.runCodexPrReview(card, prUrl, msg, reviewCwd, reviewModelId, reviewEffort);
      reviewResult = codexRes.result;
      reviewThreadId = codexRes.threadId;
    }

    // Persist a real 'review' AgentSession attached to the card so the user can view findings & follow up in the same thread
    if (this.sessionService) {
      try {
        const issuesSummary =
          reviewResult.issues.length > 0
            ? `\n\n问题清单：\n${reviewResult.issues.map((iss, i) => `${i + 1}. ${iss}`).join('\n')}`
            : '';
        this.sessionService.recordAutomatedReviewSession({
          cardId: card.id,
          cwd: reviewCwd,
          modelId: reviewModelId,
          effort: reviewEffort,
          threadId: reviewThreadId,
          promptSummary: `自动 PR Review：${prUrl}（来自 Slack ${msg.sender_name}）`,
          reviewSummary: `[${reviewResult.verdict}] ${reviewResult.summary}${issuesSummary}\n\nPR 链接：${prUrl}`,
          verdict: reviewResult.verdict,
          prUrl,
        });
      } catch {
        // non-fatal if session persistence fails
      }
    }

    let repliedToSlack = false;
    const threadTs = msg.thread_ts || msg.thread_root_ts || msg.message_ts;

    if (reviewResult.verdict === 'changes_requested') {
      const issuesBlock =
        reviewResult.issues.length > 0
          ? reviewResult.issues.map((iss, i) => `${i + 1}. ${iss}`).join('\n')
          : reviewResult.summary;
      const replyText =
        reviewResult.slack_reply?.trim() ||
        `已自动完成 PR 预审（${prUrl}），发现以下需要确认/修改的问题：\n${issuesBlock}`;

      if (params.autoReplySlack && msg.channel_id && threadTs) {
        const replyRes = params.customSlackReplier
          ? await params.customSlackReplier({ channel_id: msg.channel_id, thread_ts: threadTs, text: replyText })
          : await this.replyToSlackThreadViaMcp({ channel_id: msg.channel_id, thread_ts: threadTs, text: replyText });
        repliedToSlack = replyRes.ok;
      }

      this.cardService.addComment(
        card.id,
        [
          `[自动 PR Review · 发现问题] ${reviewResult.summary}`,
          reviewResult.issues.length > 0 ? `问题清单：\n${issuesBlock}` : '',
          `PR 链接：${prUrl}`,
          repliedToSlack
            ? `✅ 已通过 Slack MCP 自动回复至原线程（#${msg.channel_id}）。`
            : `⚠️ 未自动回复 Slack（可手动查看或启用自动回复）。`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          related_object: { pr_url: prUrl, verdict: reviewResult.verdict, replied_to_slack: repliedToSlack },
        }
      );

      try {
        this.cardService.transitionStatus(card.id, 'blocked', {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          reason: repliedToSlack ? 'PR 预审发现问题，已通过 Slack MCP 回复作者修改' : 'PR 预审发现问题，等待修改',
        });
      } catch {
        // ignore transition errors
      }
    } else if (reviewResult.verdict === 'approve_ready') {
      this.cardService.addComment(
        card.id,
        [
          `[自动 PR Review · 审核通过，可 Approve] ${reviewResult.summary}`,
          `👉 点击前往 PR 进行最终 Approve：${prUrl}`,
        ].join('\n\n'),
        {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          related_object: { pr_url: prUrl, verdict: reviewResult.verdict },
        }
      );

      try {
        this.cardService.transitionStatus(card.id, 'pending_review', {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          reason: `Agent 预审通过，等待你最终 Approve：${prUrl}`,
          completion_evidence: { pr_url: prUrl, verdict: 'approve_ready' },
        });
      } catch {
        // ignore transition errors
      }
      this.cardService.updateCard(card.id, { unread: true, actor_type: 'agent', actor_name: 'PR Review Agent' });
      this.notifyPrReadyToApprove(card.title, prUrl);
    } else {
      this.cardService.addComment(
        card.id,
        `[自动 PR Review · 需人工介入] ${reviewResult.summary}\n\nPR 链接：${prUrl}`,
        {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          related_object: { pr_url: prUrl, verdict: reviewResult.verdict },
        }
      );
      try {
        this.cardService.transitionStatus(card.id, 'blocked', {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          reason: `自动 PR Review 需要人工介入：${reviewResult.summary}`,
        });
      } catch {
        // ignore
      }
      this.cardService.updateCard(card.id, { unread: true, actor_type: 'agent', actor_name: 'PR Review Agent' });
    }

    return { result: reviewResult, repliedToSlack };
  }

  private async runCodexPrReview(
    card: Card,
    prUrl: string,
    msg: IncomingSlackMessage,
    cwd: string,
    modelId: string,
    effort: string
  ): Promise<{ result: AutomatedPrReviewResult; threadId: string | null }> {
    if (!this.codexProvider || this.codexProvider.getCapabilities().mode !== 'live') {
      return {
        threadId: null,
        result: {
          verdict: 'needs_human',
          summary: 'Codex App Server 当前未连接，无法自动拉取并审核 PR。',
          issues: [],
          slack_reply: '',
        },
      };
    }

    const matchedRepos = this.boardService.matchReposByText(`${card.title} ${prUrl} ${msg.text}`);

    const prompt = [
      buildSlackMcpInstructionBlock(),
      `你是自动 PR Code Review Agent。请只读审核以下 PR（禁止修改代码、禁止自动 approve/merge）：`,
      `- PR 链接：${prUrl}`,
      `- Slack 请求者：${msg.sender_name}`,
      `- 匹配本地仓库：${matchedRepos.map((r) => `${r.name} (${r.path})`).join(', ') || cwd}`,
      `请先使用本地 CLI（如 \`gh pr view\` / \`gh pr diff\` 或 \`glab mr view\` / \`glab mr diff\`）读取 PR 描述、变更 diff 和上下文代码，仔细检查：逻辑 Bug、边界条件、安全隐患、并发/幂等性、破坏性变更。`,
      `审核完成后，**仅输出严格 JSON 对象**：`,
      `{`,
      `  "verdict": "approve_ready" | "changes_requested" | "needs_human",`,
      `  "summary": "简明扼要的审核结论（1-3句话）",`,
      `  "issues": ["仅在 changes_requested 时列出具体文件、行号/符号与修改建议"],`,
      `  "slack_reply": "仅在 changes_requested 时填写直接发给 PR 作者的礼貌、具体的中文回复文案"`,
      `}`,
      `注意：不要在本步骤直接调用 Slack 发送消息（由工作台统一通过 Slack MCP 发送并留痕）。`,
    ].join('\n\n');

    const { threadId } = await this.codexProvider.startThread({
      cwd,
      modelId,
      permissionMode: 'local_analysis',
      approvalMode: 'auto',
    });

    const { replyText } = await this.codexProvider.sendTurn({
      threadId,
      cwd,
      text: prompt,
      modelId,
      effort,
      permissionMode: 'local_analysis',
      approvalMode: 'auto',
      timeoutMs: 180_000,
      autoApproveServerRequests: (req) => isSafeReadOnlyReviewApproval(req),
    });

    const parsed = extractJsonFromModelReply<Partial<AutomatedPrReviewResult>>(replyText);
    if (!parsed || !parsed.verdict) {
      return {
        threadId,
        result: {
          verdict: 'needs_human',
          summary: replyText.slice(0, 400) || '未能解析出结构化 PR Review 结论',
          issues: [],
          slack_reply: '',
        },
      };
    }

    return {
      threadId,
      result: {
        verdict:
          parsed.verdict === 'approve_ready' || parsed.verdict === 'changes_requested'
            ? parsed.verdict
            : 'needs_human',
        summary: String(parsed.summary ?? ''),
        issues: Array.isArray(parsed.issues) ? parsed.issues.map(String) : [],
        slack_reply: String(parsed.slack_reply ?? ''),
      },
    };
  }

  /**
   * Reply to a Slack thread using the already-authenticated Slack MCP inside Codex App Server.
   */
  public async replyToSlackThreadViaMcp(params: {
    channel_id: string;
    thread_ts: string;
    text: string;
  }): Promise<{ ok: boolean; error?: string }> {
    if (!this.codexProvider || this.codexProvider.getCapabilities().mode !== 'live') {
      return { ok: false, error: 'Codex App Server 未连接，无法通过 Slack MCP 回复' };
    }

    const { modelId, effort } = this.resolveLiveCodexModel('slack_model_profile');

    const prompt = [
      buildSlackMcpInstructionBlock(),
      `请立即调用 Slack MCP 发送线程回复：`,
      `- channel_id: ${params.channel_id}`,
      `- thread_ts: ${params.thread_ts}`,
      `- 回复正文：\n${params.text}`,
      `发送完成后，仅返回 JSON：{"ok": true}；如果发送失败，返回 {"ok": false, "error": "失败原因"}。`,
    ].join('\n\n');

    try {
      const { threadId } = await this.codexProvider.startThread({
        cwd: process.cwd(),
        modelId,
        permissionMode: 'local_analysis',
        approvalMode: 'ask',
      });

      const { replyText } = await this.codexProvider.sendTurn({
        threadId,
        cwd: process.cwd(),
        text: prompt,
        modelId,
        effort,
        permissionMode: 'local_analysis',
        approvalMode: 'ask',
        timeoutMs: 60_000,
        autoApproveServerRequests: (req) => isSafeSlackMcpApproval(req, { allowWrite: true }),
      });

      const parsed = extractJsonFromModelReply<{ ok?: boolean; error?: string }>(replyText);
      if (parsed && parsed.ok === true) {
        return { ok: true };
      }
      return { ok: false, error: parsed?.error ?? '未能确认 Slack MCP 回复结果' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  private notifyPrReadyToApprove(title: string, prUrl: string): void {
    if (process.platform !== 'darwin' || process.env.VITEST || process.env.NODE_ENV === 'test') return;
    const safeTitle = title.replace(/[\r\n"\\]+/g, ' ').slice(0, 80);
    const safeUrl = prUrl.replace(/[\r\n"\\]+/g, ' ').slice(0, 120);
    execFile(
      'osascript',
      ['-e', `display notification "${safeUrl}" with title "PR 预审通过，可 Approve" subtitle "${safeTitle}"`],
      () => {
        // best-effort desktop notification
      }
    );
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
      const prUrl = extractPrUrl(seg);
      const itemType: StructuredSlackSummaryItem['item_type'] =
        prUrl && PR_REVIEW_INTENT_REGEX.test(seg)
          ? 'pr_review'
          : /(阻塞|卡住|blocked|报错|故障)/i.test(seg)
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
        next_step:
          itemType === 'pr_review'
            ? `自动执行 PR Code Review（${prUrl}）`
            : `确认并处理来自 ${msg.sender_name} 的事项`,
        priority: inferPriorityFromContent(seg, itemType),
        related_refs: refs,
        pr_url: prUrl,
        confidence: 0.85,
      };
    });
  }

  public startScheduler(): void {
    if (this.schedulerTimer) return;
    // Check every 30 seconds using configured timezone minutes + minute-key dedup
    this.schedulerTimer = setInterval(() => {
      try {
        const cfg = this.getScanConfig();
        if (!cfg.enabled) return;
        const now = new Date();
        if (!isWithinScheduleWindow(now, cfg.window_start, cfg.window_end, cfg.timezone)) return;
        const intervalMs = Math.max(1, cfg.interval_minutes) * 60_000;
        if (this.lastScheduledAtMs > 0 && now.getTime() - this.lastScheduledAtMs < intervalMs) return;
        this.lastScheduledAtMs = now.getTime();

        void this.triggerLiveOrEmptyScan({ trigger_type: 'scheduled' }).catch(() => {
          // scheduler errors are recorded inside slack_scan_runs / never crash process
        });
      } catch {
        // never allow scheduler timer to throw uncaught exceptions
      }
    }, 30_000);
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
      mcp: discoverSlackMcpInfo(),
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
        `INSERT INTO source_messages (
          id, provider, workspace_id, channel_id, dm_id, message_ts, thread_ts, thread_root_ts,
          revision, edited_at, permalink, summary, relevance_decision, relevance_rule, skip_reason,
          model_name, model_version, processed, card_id, dedupe_key, scan_run_id, processing_status,
          created_at, updated_at
        ) VALUES (?, 'slack', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, workspace_id, channel_id, message_ts, revision) DO UPDATE SET
          summary = excluded.summary,
          relevance_decision = excluded.relevance_decision,
          relevance_rule = excluded.relevance_rule,
          skip_reason = excluded.skip_reason,
          model_name = excluded.model_name,
          model_version = excluded.model_version,
          processed = excluded.processed,
          card_id = COALESCE(excluded.card_id, source_messages.card_id),
          scan_run_id = excluded.scan_run_id,
          processing_status = excluded.processing_status,
          updated_at = excluded.updated_at`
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

function extractJsonFromModelReply<T>(text: string): T | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    // Balanced bracket scan so trailing prose containing other brackets won't break extraction
    const startIdx = candidate.search(/[\[{]/);
    if (startIdx < 0) return null;
    const openChar = candidate[startIdx];
    const closeChar = openChar === '[' ? ']' : '}';
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = startIdx; i < candidate.length; i++) {
      const ch = candidate[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === openChar) {
        depth++;
      } else if (ch === closeChar) {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(candidate.slice(startIdx, i + 1)) as T;
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }
}

const SLACK_READ_TOOL_ALLOWLIST = /(search|list|get|read|history|replies|info|users|channels|conversations|thread)/i;
const SLACK_WRITE_TOOL_ALLOWLIST = /(post_message|send_message|reply|add_reaction)/i;
const SLACK_FORBIDDEN_TOOL_REGEX = /(delete|remove|kick|ban|archive|invite|create_channel|set_topic|set_purpose|upload|admin)/i;
const SHELL_CHAINING_REGEX = /(&&|\|\||;|\||\$\(|`|>|<|\n|\r)/;
const DANGEROUS_CLI_FLAGS_REGEX =
  /(?:^|\s)(?:--output(?:=|\s|$)|-o(?:\s|$)|--no-index\b|--web\b|-w\b|--ext-diff\b|--textconv\b|--exec(?:=|\s|$)|-c(?:\s|$))/i;
const SAFE_PR_CLI_REGEX =
  /^(?:gh\s+pr\s+(?:view|diff|checks|status|list)\b|glab\s+mr\s+(?:view|diff|list)\b|git\s+(?:diff|log|show|status|rev-parse|branch\s+--show-current)\b)/i;

export function isSafeSlackMcpApproval(
  req: { method: string; params: Record<string, unknown> },
  options: { allowWrite: boolean }
): boolean {
  const method = (req.method ?? '').toLowerCase();
  // Never auto-approve shell commands or local file changes inside Slack MCP turns
  if (method.includes('commandexecution') || method.includes('filechange') || method.includes('exec')) {
    return false;
  }
  const params = req.params ?? {};
  const server = String(params.server ?? params.serverName ?? '').toLowerCase();
  const tool = String(params.tool ?? params.toolName ?? params.name ?? '').toLowerCase();
  const isSlackMcp =
    (method.includes('mcp') || Boolean(server)) &&
    (server.includes('slack') || tool.includes('slack'));
  if (!isSlackMcp || !tool || SLACK_FORBIDDEN_TOOL_REGEX.test(tool)) return false;
  if (options.allowWrite) {
    return SLACK_WRITE_TOOL_ALLOWLIST.test(tool) || SLACK_READ_TOOL_ALLOWLIST.test(tool);
  }
  return SLACK_READ_TOOL_ALLOWLIST.test(tool) && !SLACK_WRITE_TOOL_ALLOWLIST.test(tool);
}

export function isSafeReadOnlyReviewApproval(req: { method: string; params: Record<string, unknown> }): boolean {
  const method = (req.method ?? '').toLowerCase();
  if (method.includes('filechange')) return false;
  if (isSafeSlackMcpApproval(req, { allowWrite: false })) return true;

  if (method.includes('commandexecution') || method.includes('exec')) {
    const params = req.params ?? {};
    const cmdRaw = Array.isArray(params.command)
      ? params.command.map(String).join(' ')
      : String(params.command ?? params.cmd ?? '');
    const cmd = cmdRaw.trim();
    if (!cmd || SHELL_CHAINING_REGEX.test(cmd) || DANGEROUS_CLI_FLAGS_REGEX.test(cmd)) return false;
    return SAFE_PR_CLI_REGEX.test(cmd);
  }
  return false;
}
