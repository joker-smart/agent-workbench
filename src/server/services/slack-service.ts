import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { WorkbenchDatabase } from '../db/database.js';
import type { Card, Priority, SessionEvent, SlackRemoteRule, SlackScanConfig, SourceRef } from '../../shared/types.js';
import { getMinutesInTimeZone, isValidScheduleTime, isValidTimeZone, isWithinScheduleWindow, nowUtcIso } from '../../shared/time.js';
import { BoardService } from './board-service.js';
import { CardService } from './card-service.js';
import { CodexAppServerProvider } from './codex-provider.js';
import { KeychainService } from './keychain.js';
import { parseGithubOwnerRepo, validateSafePrUrl } from './pr-status-service.js';
import type { SessionService } from './session-service.js';
import { discoverSlackMcpInfo, SLACK_READ_ONLY } from './slack-mcp-discovery.js';
import {
  createCodexSlackMcpInvoker,
  createDirectHttpSlackMcpInvoker,
  SlackCollector,
  SlackMcpToolInvoker,
} from './slack-collector.js';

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
  forwarded_text?: string | null;
  attachments_summary?: string | null;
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
  links?: string[];
  confidence: number;
  existing_card_id?: string | null;
  pr_url?: string | null;
  suggested_status?: 'blocked' | 'in_progress' | 'pending_review' | 'done' | null;
  status_reason?: string | null;
  discard_reason?: string;
}

export interface AutomatedPrReviewResult {
  verdict: 'approve_ready' | 'changes_requested' | 'needs_human';
  summary: string;
  issues: string[];
  slack_reply: string;
  head_sha?: string | null;
  base_sha?: string | null;
  diff_mode?: 'full' | 'incremental' | 'partial';
  preloaded_files?: string[];
  reviewed_files?: string[];
  omitted_files?: string[];
  unresolved_files?: string[];
  carried_unresolved_files?: string[];
  skipped_low_signal_files?: string[];
  baseline_changed?: boolean;
}

export interface PrReviewHistoryState {
  head_sha: string | null;
  base_sha: string | null;
  verdict: string | null;
  preloaded_files: string[];
  reviewed_files: string[];
  omitted_files: string[];
  unresolved_files: string[];
  skipped_low_signal_files: string[];
}

export interface PrContextFetchResult {
  ok: boolean;
  meta: string;
  diff: string;
  headSha: string | null;
  baseSha: string | null;
  isIncremental: boolean;
  baselineChanged?: boolean;
  error?: string;
}

export type SlackScanErrorKind = 'malformed' | 'timeout' | 'outage' | 'rate_limited' | 'incomplete' | 'unknown';

export class SlackScanError extends Error {
  public readonly kind: SlackScanErrorKind;
  public readonly retryable: boolean;
  public readonly retryAfterMs?: number;

  constructor(kind: SlackScanErrorKind, message: string, retryable = false, retryAfterMs?: number) {
    super(message);
    this.name = 'SlackScanError';
    this.kind = kind;
    this.retryable = retryable;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface SlackMcpFetchOutcome {
  status: 'ok' | 'incomplete';
  messages: IncomingSlackMessage[];
  incomplete_channels: string[];
  warning?: string;
}

const PR_URL_REGEX = /https?:\/\/[^\s<>|)]+(?:\/pull\/\d+|\/-\/merge_requests\/\d+)/i;
const GENERAL_URL_REGEX = /https?:\/\/[^\s<>|)\]"'，。；！？）】]+/gi;
const PR_REVIEW_INTENT_REGEX = /(review|cr|code\s*review|看一下\s*pr|帮忙看下|审核|看下这个\s*pr|看下\s*mr|approve|lgtm|合入前|再看下|已修改|已修复|重新看|updated|fixed)/i;
const WAITING_FOR_OTHERS_REGEX = /(请大家|麻烦大家|帮忙|请|已提(?:交)?\s*(?:pr|mr|代码)|提了\s*(?:pr|mr)|等待?\s*(?:review|审核|确认|回复|审批|合入)|review\s*一下|看下\s*(?:pr|mr|代码)|code\s*review|cr\s*一下)/i;
const USER_DONE_INTENT_REGEX = /(?:^|[\s,，。.:：])(?:已完成|已审批|已审核通过|已通过|已批准|已处理(?:完|完毕)?|已解决|已关闭|已合入|已合并|已\s*approve|approved|merged|done|lgtm|搞定了?|弄好了?)(?=$|[\s,，。.!！?？~～])/i;
const USER_NOT_DONE_REGEX =
  /(?:未完成|还没完成|不要完成|别关闭|先别关|暂未完成|未通过|还没好|不算完成|还没(?:开始|做|测|测试|联调|验收|发布|上线|部署|处理|合入|合并|提交)|尚未(?:开始|完成|测试|联调|发布|合入)|未(?:开始|测试|联调|发布|合入|上线)|not\s+done|incomplete|not\s+finished|not\s+started|haven'?t\s+started|pending\s+(?:test|qa|review|deploy))/i;
const PARTIAL_COMPLETION_REGEX =
  /(?:剩下的|其余的|后面再|后续再|明天再|明天继续|明天处理|明天做|待续|先完成.*(?:部分|第一|第1|一半|阶段|一项)|完成了?(?:第一|第1|前半|部分|一半|一项|这一步)|(?:第一|第1|前)(?:项|个|步|部分|阶段|张|条).*(?:已完成|完成|好了|搞定|弄好|done)|还有.*(?:没做|没完|未完成|待处理|需要|要做|明天|后续)|(?:开发|后端|前端|接口|代码|联调|文档|方案)\s*(?:部分)?(?:已完成|完成|搞定|弄好|done).*(?:测试|联调|前端|后端|验收|部署|发布|上线|文档|review|待|还)|(?:待|还需|需要|准备)(?:测试|联调|验收|发布|上线|部署)|(?:part\s*1|first\s*(?:item|part|step|one)|remaining\s*(?:work|items?|part|tasks?)?|rest\s*(?:of\s+the\s+work|is|will\s+be)?\s*(?:tomorrow|later|next)|continue\s+tomorrow|follow[- ]?up\s+tomorrow|partially\s+done|half\s+done))/i;
const PR_CLOSING_NOISE_REGEX = /^(?:已合并|merged|已\s*approve|approved|thanks|谢谢|辛苦了?|done|closed|已合入)[!！。.\s]*$/i;
const CC_PREFIX_REGEX = /^\s*(?:cc|抄送|fyi|知会)\s*[:：,\s]/i;
const BURST_MERGE_WINDOW_SECONDS = 120;
const GIT_SHA_REGEX = /^[0-9a-f]{7,40}$/i;

export function isValidGitSha(sha: string | null | undefined): boolean {
  return typeof sha === 'string' && GIT_SHA_REGEX.test(sha.trim());
}

export function compareSlackTs(a: string, b: string): number {
  const sa = String(a ?? '').trim();
  const sb = String(b ?? '').trim();
  if (sa === sb) return 0;
  const pa = sa.split('.');
  const pb = sb.split('.');
  const secA = Number.parseInt(pa[0] || '0', 10);
  const secB = Number.parseInt(pb[0] || '0', 10);
  if (Number.isFinite(secA) && Number.isFinite(secB) && secA !== secB) {
    return secA < secB ? -1 : 1;
  }
  const fracA = (pa[1] || '0').padEnd(6, '0').slice(0, 6);
  const fracB = (pb[1] || '0').padEnd(6, '0').slice(0, 6);
  if (fracA !== fracB) return fracA < fracB ? -1 : 1;
  return sa < sb ? -1 : 1;
}

export function isVerifiedCurrentUser(
  msg: Pick<IncomingSlackMessage, 'sender_id' | 'sender_name' | 'from_user' | 'is_bot'>,
  cfg: Pick<SlackScanConfig, 'user_id' | 'user_handle' | 'user_display_name'>
): boolean {
  if (msg.is_bot) return false;
  const configuredUserId = cfg.user_id?.trim();
  const senderId = msg.sender_id?.trim();
  if (configuredUserId && senderId && senderId !== 'unknown') {
    return senderId === configuredUserId;
  }
  if (msg.from_user === true) return true;
  if (msg.from_user === false) return false;
  const senderName = msg.sender_name?.trim().toLowerCase();
  if (!senderName || senderName === 'unknown' || senderName === 'slack user') return false;
  const candidates = [cfg.user_display_name, cfg.user_handle]
    .map((s) => (s ?? '').trim().toLowerCase())
    .filter(Boolean);
  return candidates.includes(senderName);
}

export function evaluateSlackCompletionDecision(params: {
  text: string;
  item: Pick<StructuredSlackSummaryItem, 'item_type' | 'summary' | 'next_step' | 'suggested_status' | 'status_reason'>;
  isFromCurrentUser: boolean;
}): { decision: 'done' | 'blocked' | 'progress_only' | 'none'; reason: string } {
  const combined = `${params.text}\n${params.item.summary}\n${params.item.next_step}`;
  const isNegatedDone = USER_NOT_DONE_REGEX.test(combined);
  const isPartial = PARTIAL_COMPLETION_REGEX.test(params.text) || PARTIAL_COMPLETION_REGEX.test(params.item.summary);
  const nextStepTrimmed = (params.item.next_step ?? '').trim();
  const hasRemainingNextStep =
    nextStepTrimmed.length > 0 &&
    !/^(?:无|无需处理|已完成|done|none|n\/a|-|—)$/i.test(nextStepTrimmed) &&
    /(?:明天|后续|剩余|继续|处理|完成|跟进|remaining|tomorrow|next|follow|pending|todo)/i.test(nextStepTrimmed);

  const hasDoneSignal =
    params.item.suggested_status === 'done' || USER_DONE_INTENT_REGEX.test(params.text);

  if (params.isFromCurrentUser && hasDoneSignal) {
    if (isNegatedDone || isPartial || hasRemainingNextStep) {
      return {
        decision: 'progress_only',
        reason: isNegatedDone
          ? '消息包含未完成/否定语义，不关闭整张卡片'
          : '消息仅表示部分子项完成且仍有剩余工作，仅记录进展，不关闭整张卡片',
      };
    }
    return {
      decision: 'done',
      reason: params.item.status_reason?.trim() || params.item.summary.trim().slice(0, 140) || '用户在 Slack 回复已完成',
    };
  }

  const shouldBlock =
    params.item.suggested_status === 'blocked' ||
    (params.isFromCurrentUser &&
      (params.item.item_type === 'blocker' || WAITING_FOR_OTHERS_REGEX.test(combined)));

  if (shouldBlock) {
    return {
      decision: 'blocked',
      reason: params.item.status_reason?.trim() || params.item.summary.trim().slice(0, 140) || '等待他人回复或 Review',
    };
  }

  return { decision: 'none', reason: '' };
}

export function evaluatePrReviewCoverage(params: {
  verdict: AutomatedPrReviewResult['verdict'];
  summary: string;
  preloadedFiles: string[];
  omittedFiles: string[];
  carriedUnresolvedFiles: string[];
  modelReviewedFiles: string[] | null;
  coverageGap: string | null;
  baselineChanged?: boolean;
  currentDiffMissing?: boolean;
  headShaValid?: boolean;
}): {
  verdict: AutomatedPrReviewResult['verdict'];
  summary: string;
  preloadedFiles: string[];
  reviewedFiles: string[];
  unresolvedFiles: string[];
  coverageGap: string | null;
} {
  const preloadedFiles = Array.from(new Set(params.preloadedFiles.filter(Boolean)));
  const omittedFiles = Array.from(new Set(params.omittedFiles.filter(Boolean)));
  const carriedUnresolved = Array.from(new Set(params.carriedUnresolvedFiles.filter(Boolean)));

  // Strictly distinguish preloaded from reviewed: only model-confirmed reviewed_files count as reviewed.
  const reviewedFiles = Array.isArray(params.modelReviewedFiles)
    ? Array.from(new Set(params.modelReviewedFiles.map((f) => String(f).trim()).filter(Boolean)))
    : [];
  const reviewedSet = new Set(reviewedFiles);

  const requiredFiles = Array.from(new Set([...preloadedFiles, ...omittedFiles, ...carriedUnresolved]));
  const unresolvedFiles = requiredFiles.filter((f) => !reviewedSet.has(f));

  const reasons: string[] = [];
  if (params.currentDiffMissing) {
    reasons.push('本轮未能获取最新 PR Diff，无法确认最新提交变更');
  }
  if (params.headShaValid === false) {
    reasons.push('本轮缺少有效的 PR Head SHA，无法校验当前提交');
  }
  if (params.baselineChanged) {
    reasons.push('PR 基准提交（base SHA）已发生变化，已回退全量审查');
  }
  if (params.coverageGap) {
    reasons.push(params.coverageGap);
  }
  const unresolvedCarried = carriedUnresolved.filter((f) => !reviewedSet.has(f));
  if (unresolvedCarried.length > 0) {
    reasons.push(`上一轮未覆盖的核心文件仍待核对：${unresolvedCarried.slice(0, 6).join(', ')}`);
  }
  const unreviewedPreloaded = preloadedFiles.filter((f) => !reviewedSet.has(f));
  if (unreviewedPreloaded.length > 0 && params.verdict === 'approve_ready') {
    reasons.push(`已预载但尚未确认审查的文件：${unreviewedPreloaded.slice(0, 6).join(', ')}`);
  }

  // P0 Fix (Round 3): If current round's diff failed to fetch or head SHA is missing/invalid,
  // NEVER allow approve_ready even if carried files from an earlier round were reviewed!
  const hasUnresolvedDiffGap =
    Boolean(params.currentDiffMissing) ||
    params.headShaValid === false ||
    (Boolean(params.coverageGap) && (requiredFiles.length === 0 || unresolvedFiles.length > 0));
  const hasCoverageBlocker = hasUnresolvedDiffGap || unresolvedFiles.length > 0;
  const effectiveCoverageGap = hasCoverageBlocker
    ? reasons.join('；') || `仍有 ${unresolvedFiles.length} 个文件未确认审查覆盖`
    : null;

  const finalVerdict: AutomatedPrReviewResult['verdict'] =
    params.verdict === 'changes_requested'
      ? 'changes_requested'
      : params.verdict === 'approve_ready' && !hasCoverageBlocker
        ? 'approve_ready'
        : 'needs_human';

  const finalSummary =
    finalVerdict === 'needs_human' && effectiveCoverageGap && !params.summary.includes(effectiveCoverageGap)
      ? `${effectiveCoverageGap}，请补查完整变更。\n${params.summary}`.trim()
      : params.summary;

  return {
    verdict: finalVerdict,
    summary: finalSummary,
    preloadedFiles,
    reviewedFiles,
    unresolvedFiles,
    coverageGap: effectiveCoverageGap,
  };
}

export function isUrlLike(value: string): boolean {
  return /^(?:https?:\/\/|www\.)/i.test(value.trim());
}

export function extractAllUrls(text: string, excludeUrl?: string | null): string[] {
  const matches = text.match(GENERAL_URL_REGEX) ?? [];
  const excluded = excludeUrl?.trim() ?? '';
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of matches) {
    const cleaned = raw.replace(/[.,;!?）)】`。]+$/, '');
    if (!cleaned || cleaned === excluded || seen.has(cleaned)) continue;
    seen.add(cleaned);
    urls.push(cleaned);
  }
  return urls;
}

export function sanitizeCardLabels(rawLabels: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of rawLabels) {
    const trimmed = String(raw ?? '').trim();
    if (!trimmed || isUrlLike(trimmed) || trimmed.length > 40) continue;
    if (seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

export function parseSlackTsSeconds(ts: string): number {
  return Number.parseFloat(String(ts));
}

function formatMessageTime(ts: string): string {
  const sec = parseSlackTsSeconds(ts);
  if (Number.isFinite(sec) && sec > 0) {
    return new Date(sec * 1000).toISOString();
  }
  return ts;
}

export function composeEffectiveSlackText(
  msg: Pick<IncomingSlackMessage, 'text' | 'forwarded_text' | 'attachments_summary'>
): string {
  const parts: string[] = [];
  const mainText = typeof msg.text === 'string' ? msg.text.trim() : '';
  if (mainText) parts.push(mainText);
  const forwarded = typeof msg.forwarded_text === 'string' ? msg.forwarded_text.trim() : '';
  if (forwarded) parts.push(`[转发消息] ${forwarded}`);
  const attachment = typeof msg.attachments_summary === 'string' ? msg.attachments_summary.trim() : '';
  if (attachment) parts.push(`[附件] ${attachment}`);
  return parts.join('\n');
}

export function buildCardContextForTriage(activeCards: Card[], limit = 40): string {
  const sorted = [...activeCards]
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
    .slice(0, limit);
  if (sorted.length === 0) return '（暂无）';
  return sorted
    .map((c) => {
      const urls = c.source_refs.map((s) => s.url).filter(Boolean).join(', ');
      const summarySnippet = (c.summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
      return `- id=${c.id} | status=${c.status} | priority=${c.priority ?? '-'} | updated=${c.updated_at} | title=${c.title}${summarySnippet ? ` | summary=${summarySnippet}` : ''}${urls ? ` | refs=${urls}` : ''}`;
    })
    .join('\n');
}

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
  private readonly sendingDraftIds = new Set<string>();
  private readonly reviewingPrKeys = new Set<string>();
  private ingestQueue: Promise<unknown> = Promise.resolve();
  private mcpToolInvoker: SlackMcpToolInvoker | null = null;
  private mcpToolInvokerUsesCodex = false;

  public setMcpToolInvoker(invoker: SlackMcpToolInvoker | null): void {
    this.mcpToolInvoker = invoker;
    this.mcpToolInvokerUsesCodex = false;
  }

  /**
   * P1 #5: Wire production Codex-backed atomic Slack MCP invoker so real scans run
   * pagination, cursor enforcement, validation, deduplication, and retries in SlackCollector code.
   */
  public enableDefaultCodeCollector(): void {
    const directUrl = process.env.WORKBENCH_SLACK_MCP_URL?.trim();
    if (directUrl) {
      this.mcpToolInvoker = createDirectHttpSlackMcpInvoker({
        endpointUrl: directUrl,
        authToken: process.env.WORKBENCH_SLACK_MCP_TOKEN?.trim() || undefined,
      });
      this.mcpToolInvokerUsesCodex = false;
      return;
    }
    if (!this.codexProvider) return;
    this.mcpToolInvoker = createCodexSlackMcpInvoker(this.codexProvider, () =>
      this.resolveLiveCodexModel('slack_model_profile')
    );
    this.mcpToolInvokerUsesCodex = true;
  }

  /**
   * Feature 10: Run code-driven Slack MCP collection (pagination, cursors, validation, dedup, retry)
   * and feed into ingestCollectorBatch (retaining model triage, drafts, and persistent review/dev sessions).
   */
  public async collectViaCodeCollector(
    invoker: SlackMcpToolInvoker,
    opts?: {
      trigger_type?: 'scheduled' | 'manual';
      mode?: 'normal' | 'backfill';
      board_id?: string;
      project_id?: string | null;
      lookbackSeconds?: number;
      maxPagesPerStream?: number;
      maxRetries?: number;
      fetchOriginalThreads?: boolean;
      customSummarizer?: (redactedText: string, msg: IncomingSlackMessage) => Promise<StructuredSlackSummaryItem[]>;
      customPrReviewer?: (params: {
        card: Card;
        prUrl: string;
        msg: IncomingSlackMessage;
      }) => Promise<AutomatedPrReviewResult>;
    }
  ) {
    const checkpointRows = this.wbDb.db
      .prepare('SELECT workspace_id, channel_id, last_ts FROM slack_checkpoints')
      .all() as Array<{ workspace_id: string; channel_id: string; last_ts: string }>;
    const checkpoints = new Map<string, string>();
    for (const row of checkpointRows) {
      checkpoints.set(`${row.workspace_id}:${row.channel_id}`, row.last_ts);
    }

    const scanCfg = this.getScanConfig();
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    const collector = new SlackCollector(invoker);
    const collected = await collector.collect({
      checkpoints,
      mode: opts?.mode ?? 'normal',
      cachedUserId: scanCfg.user_id?.trim() || null,
      cachedDisplayName: scanCfg.user_display_name?.trim() || null,
      parallelStreams: !isTestEnv,
      lookbackSeconds: opts?.lookbackSeconds,
      pageSize: 25,
      maxPagesPerStream: opts?.maxPagesPerStream ?? 5,
      maxRetries: opts?.maxRetries,
      fetchOriginalThreads: opts?.fetchOriginalThreads ?? true,
      maxThreadEnrichments: isTestEnv ? 10 : 3,
    });

    if (collected.user_id) {
      const curCfg = this.getScanConfig();
      if (curCfg.user_id !== collected.user_id) {
        this.updateScanConfig({ user_id: collected.user_id });
      }
    }

    const batchRes = await this.ingestCollectorBatch({
      trigger_type: opts?.trigger_type ?? 'manual',
      mode: opts?.mode ?? 'normal',
      messages: collected.messages,
      incomplete_channels: collected.incomplete_channels,
      board_id: opts?.board_id,
      project_id: opts?.project_id,
      customSummarizer: opts?.customSummarizer,
      customPrReviewer: opts?.customPrReviewer,
      asyncPrReview: !isTestEnv,
    });

    return {
      ...batchRes,
      collector_stats: {
        user_id: collected.user_id,
        pages_fetched: collected.pages_fetched,
        deduped_in_collector: collected.deduped_in_collector,
        retries_used: collected.retries_used,
        status: collected.status,
      },
    };
  }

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
      auto_reply_slack_on_pr_issues: false,
    };
    if (row) {
      return {
        ...defaults,
        ...(JSON.parse(row.value_json) as Partial<SlackScanConfig>),
        auto_reply_slack_on_pr_issues: false,
      };
    }
    return defaults;
  }

  public updateScanConfig(patch: Partial<SlackScanConfig>): SlackScanConfig {
    if (patch.timezone !== undefined && !isValidTimeZone(patch.timezone)) {
      throw new Error(`无效的时区名称：${patch.timezone}（请使用标准 IANA 时区，如 Asia/Shanghai）`);
    }
    if (patch.window_start !== undefined && !isValidScheduleTime(patch.window_start)) {
      throw new Error(`无效的开始时间格式：${patch.window_start}（请使用 HH:MM，范围 00:00-23:59）`);
    }
    if (patch.window_end !== undefined && !isValidScheduleTime(patch.window_end)) {
      throw new Error(`无效的结束时间格式：${patch.window_end}（请使用 HH:MM，范围 00:00-23:59）`);
    }
    for (const [k, v] of [
      ['enabled', patch.enabled],
      ['auto_pr_review', patch.auto_pr_review],
      ['auto_reply_slack_on_pr_issues', patch.auto_reply_slack_on_pr_issues],
    ] as const) {
      if (v !== undefined && typeof v !== 'boolean') {
        throw new Error(`${k} 必须为布尔值`);
      }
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
    const next = { ...this.getScanConfig(), ...patch, auto_reply_slack_on_pr_issues: false };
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
    const trimmed = composeEffectiveSlackText(msg);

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
        [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
        [/\b([a-z][a-z0-9+.-]{1,20}:\/\/)([^\s/@:?#]*):([^\s/@?#]+)@/gi, '$1$2:[REDACTED_PASSWORD]@'],
        [/sk-[a-zA-Z0-9_-]{12,}/g, '[REDACTED_API_KEY]'],
        [/xox[baprs]-[a-zA-Z0-9-]{10,}/g, '[REDACTED_SLACK_TOKEN]'],
        [/gh[pousr]_[a-zA-Z0-9]{16,}/g, '[REDACTED_GITHUB_TOKEN]'],
        [/\bgithub_pat_[a-zA-Z0-9_]{20,}\b/g, '[REDACTED_GITHUB_TOKEN]'],
        [/\bglpat-[a-zA-Z0-9_-]{16,}\b/g, '[REDACTED_GITLAB_TOKEN]'],
        [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
        [/Bearer\s+[a-zA-Z0-9._~+/-]{12,}=*/gi, 'Bearer [REDACTED_TOKEN]'],
        [/(Authorization\s*:\s*Basic|Basic)\s+[A-Za-z0-9+/]{12,}={0,2}/gi, '$1 [REDACTED_BASIC_AUTH]'],
        [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]'],
        [/(password|passwd|密码|secret|api_?key|token|access_?token|private_?key)\s*[:=：]\s*(?!\[REDACTED_)(?:["'][^"'\r\n]+["']|[^\s,;"'，。]+)/gi, '$1=[REDACTED_SECRET]'],
        [/(客户名称|客户账号|customer_name|customer_id)\s*[:=：]\s*(?:["'][^"'\r\n]+["']|[^\s,;"'，。]+)/gi, '$1=[REDACTED_CUSTOMER]'],
        [/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g, '[REDACTED_EMAIL]'],
        [/(?<!\d)(?:\+?86[- ]?)?1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]'],
      ];

      for (const [re, replacement] of patterns) {
        text = text.replace(re, (...args) => {
          count++;
          let out = replacement;
          if (out.includes('$1') && typeof args[1] === 'string') {
            out = out.replace('$1', args[1]);
          }
          if (out.includes('$2') && typeof args[2] === 'string') {
            out = out.replace('$2', args[2]);
          }
          return out;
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

    const rules = this.listRemoteRules();
    const matchingRules = rules.filter(
      (r) =>
        (r.scope_type === 'workspace' && r.scope_id === msg.workspace_id) ||
        (r.scope_type === 'channel' && r.scope_id === msg.channel_id) ||
        (r.scope_type === 'dm' && (r.scope_id === msg.dm_id || r.scope_id === msg.channel_id)) ||
        (r.scope_type === 'project' && projectId && r.scope_id === projectId)
    );

    // Explicit deny rules ALWAYS take precedence, even when using stdio://codex-app-server
    const deniedRule = matchingRules.find((r) => !r.allow_remote_api);
    if (deniedRule) {
      return { allowed: false, basis: `blocked_by_rule:${deniedRule.scope_type}:${deniedRule.scope_id}` };
    }

    if (profile.execution_location === 'local_service') {
      return { allowed: true, basis: 'local_model_service' };
    }
    if (!profile.allow_remote_api || !profile.remote_policy_acknowledged || !profile.remote_data_policy_known) {
      return { allowed: false, basis: 'remote_api_not_enabled_or_policy_unconfirmed' };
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
    mode?: 'normal' | 'backfill';
    messages: IncomingSlackMessage[];
    incomplete_channels?: string[];
    board_id?: string;
    project_id?: string | null;
    customSummarizer?: (redactedText: string, msg: IncomingSlackMessage) => Promise<StructuredSlackSummaryItem[]>;
    customPrReviewer?: (params: {
      card: Card;
      prUrl: string;
      msg: IncomingSlackMessage;
    }) => Promise<AutomatedPrReviewResult>;
    customPrContextFetcher?: (
      prUrl: string,
      cwd: string,
      previousState: PrReviewHistoryState | null
    ) => Promise<PrContextFetchResult>;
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
    incomplete_channels?: string[];
  }> {
    const prev = this.ingestQueue;
    let release!: () => void;
    this.ingestQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev.catch(() => {});
    try {
      return await this.ingestCollectorBatchUnlocked(input);
    } finally {
      release();
    }
  }

  private async ingestCollectorBatchUnlocked(input: {
    trigger_type?: 'scheduled' | 'manual' | 'plugin_webhook';
    mode?: 'normal' | 'backfill';
    messages: IncomingSlackMessage[];
    incomplete_channels?: string[];
    board_id?: string;
    project_id?: string | null;
    customSummarizer?: (redactedText: string, msg: IncomingSlackMessage) => Promise<StructuredSlackSummaryItem[]>;
    customPrReviewer?: (params: {
      card: Card;
      prUrl: string;
      msg: IncomingSlackMessage;
    }) => Promise<AutomatedPrReviewResult>;
    customPrContextFetcher?: (
      prUrl: string,
      cwd: string,
      previousState: PrReviewHistoryState | null
    ) => Promise<PrContextFetchResult>;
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
    incomplete_channels?: string[];
  }> {
    const scanRunId = `scan-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const startedAt = nowUtcIso();
    const boardId = input.board_id ?? 'board-default';
    const projectId = input.project_id ?? 'proj-default';
    const scanMode = input.mode ?? 'normal';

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
    const incompleteChannelSet = new Set<string>((input.incomplete_channels ?? []).filter(Boolean));
    for (const ch of incompleteChannelSet) {
      failedChannels.add(ch);
    }
    const cfg = this.getScanConfig();

    // Snapshot per-workspace/channel checkpoints at batch start so normal scans enforce message_ts > last_ts
    const initialCheckpoints = new Map<string, string>();
    const checkpointRows = this.wbDb.db
      .prepare('SELECT workspace_id, channel_id, last_ts FROM slack_checkpoints')
      .all() as Array<{ workspace_id: string; channel_id: string; last_ts: string }>;
    for (const row of checkpointRows) {
      initialCheckpoints.set(`${row.workspace_id}:${row.channel_id}`, row.last_ts);
    }

    const profile = this.boardService.getModelProfileByKind('slack_model_profile');
    const safeAdvance = (workspaceId: string, channelId: string, lastTs: string) => {
      if (failedChannels.has('*')) return;
      const chKey = `${workspaceId}:${channelId}`;
      if (failedChannels.has(chKey) || failedChannels.has(channelId)) return;
      this.advanceCheckpoint(workspaceId, channelId, lastTs, scanRunId);
    };

    // Sort messages ascending by message_ts so per-channel checkpoints never skip an older failed message
    const orderedMessages = [...input.messages].sort((a, b) =>
      compareSlackTs(String(a?.message_ts ?? '0'), String(b?.message_ts ?? '0'))
    );

    interface BurstEntry {
      msg: IncomingSlackMessage;
      revision: number;
      pre: PreFilterResult;
      sourceIdentityKey: string;
      baseThreadKey: string;
    }

    type BatchStep =
      | { kind: 'invalid' }
      | { kind: 'deleted'; msg: IncomingSlackMessage }
      | { kind: 'deduped'; msg: IncomingSlackMessage }
      | { kind: 'checkpoint_skipped'; msg: IncomingSlackMessage }
      | { kind: 'prefilter_skipped'; msg: IncomingSlackMessage; revision: number; pre: PreFilterResult; baseThreadKey: string }
      | { kind: 'burst'; entries: BurstEntry[] };

    const steps: BatchStep[] = [];
    const openBurstByKey = new Map<string, Extract<BatchStep, { kind: 'burst' }>>();

    for (const rawMsg of orderedMessages) {
      if (
        !rawMsg ||
        typeof rawMsg !== 'object' ||
        typeof rawMsg.text !== 'string' ||
        typeof rawMsg.channel_id !== 'string' ||
        !rawMsg.channel_id.trim() ||
        typeof rawMsg.message_ts !== 'string' ||
        !rawMsg.message_ts.trim()
      ) {
        steps.push({ kind: 'invalid' });
        continue;
      }
      const derivedWorkspace =
        typeof rawMsg.workspace_id === 'string' && rawMsg.workspace_id.trim()
          ? rawMsg.workspace_id.trim()
          : extractWorkspaceFromPermalink(rawMsg.permalink) ?? 'default';
      const normalizedSenderId =
        typeof rawMsg.sender_id === 'string' && rawMsg.sender_id ? rawMsg.sender_id : 'unknown';
      const normalizedSenderName =
        typeof rawMsg.sender_name === 'string' && rawMsg.sender_name ? rawMsg.sender_name : 'Slack User';
      const msg: IncomingSlackMessage = {
        ...rawMsg,
        workspace_id: derivedWorkspace,
        channel_type:
          rawMsg.channel_type === 'dm' || rawMsg.channel_type === 'mpim' || rawMsg.channel_type === 'channel'
            ? rawMsg.channel_type
            : rawMsg.channel_id.startsWith('D')
              ? 'dm'
              : rawMsg.channel_id.startsWith('G')
                ? 'mpim'
                : 'channel',
        sender_id: normalizedSenderId,
        sender_name: normalizedSenderName,
        from_user: isVerifiedCurrentUser(
          {
            sender_id: normalizedSenderId,
            sender_name: normalizedSenderName,
            from_user: rawMsg.from_user,
            is_bot: rawMsg.is_bot,
          },
          cfg
        ),
        forwarded_text: rawMsg.forwarded_text ?? null,
        attachments_summary: rawMsg.attachments_summary ?? null,
      };
      const revision = msg.revision ?? 1;
      const sourceIdentityKey = `slack:${msg.workspace_id}:${msg.channel_id}:${msg.message_ts}:${revision}`;
      const baseThreadKey = `slack:${msg.workspace_id}:${msg.channel_id}:${msg.thread_root_ts ?? msg.thread_ts ?? msg.message_ts}`;

      // Handle message deletion event (Sec 19.1: mark source deleted, never restore old body)
      if (msg.deleted) {
        steps.push({ kind: 'deleted', msg });
        continue;
      }

      // Check exact identity deduplication (replay safety).
      // Allow previously 'queued_local' messages to be reprocessed if policy now permits.
      // For edited messages (edited_at present), deduplicate against ALL existing revisions of this message_ts
      // so the same edited_at is processed once instead of looping on subsequent scans.
      const existingExact = this.wbDb.db
        .prepare(
          `SELECT id, card_id, processing_status, edited_at FROM source_messages
           WHERE provider = 'slack' AND workspace_id = ? AND channel_id = ? AND message_ts = ? AND revision = ?`
        )
        .get(msg.workspace_id, msg.channel_id, msg.message_ts, revision) as
        | { id: string; card_id: string | null; processing_status: string; edited_at: string | null }
        | undefined;

      let isNewEditOfExisting = false;
      let isQueuedLocalEditRetry = false;
      if (msg.edited_at) {
        const existingSameEdit = this.wbDb.db
          .prepare(
            `SELECT id, revision, processing_status FROM source_messages
             WHERE provider = 'slack' AND workspace_id = ? AND channel_id = ? AND message_ts = ? AND edited_at = ? LIMIT 1`
          )
          .get(msg.workspace_id, msg.channel_id, msg.message_ts, msg.edited_at) as
          | { id: string; revision: number; processing_status: string }
          | undefined;
        if (existingSameEdit) {
          if (existingSameEdit.processing_status !== 'queued_local') {
            steps.push({ kind: 'deduped', msg });
            continue;
          }
          // Reprocess previously queued_local edited message in place under its existing revision
          msg.revision = existingSameEdit.revision;
          isQueuedLocalEditRetry = true;
        } else if (existingExact) {
          isNewEditOfExisting = true;
        }
      }

      if (isNewEditOfExisting) {
        const maxRevRow = this.wbDb.db
          .prepare(
            `SELECT MAX(revision) as max_rev FROM source_messages
             WHERE provider = 'slack' AND workspace_id = ? AND channel_id = ? AND message_ts = ?`
          )
          .get(msg.workspace_id, msg.channel_id, msg.message_ts) as { max_rev: number | null } | undefined;
        msg.revision = (maxRevRow?.max_rev ?? revision) + 1;
      } else if (!isQueuedLocalEditRetry && existingExact && existingExact.processing_status !== 'queued_local') {
        steps.push({ kind: 'deduped', msg });
        continue;
      }
      const effectiveRevision = msg.revision ?? revision;
      const effectiveSourceIdentityKey = `slack:${msg.workspace_id}:${msg.channel_id}:${msg.message_ts}:${effectiveRevision}`;
      void sourceIdentityKey;

      // Feature 03: Enforce message_ts > last_ts per workspace/channel for normal scans,
      // including unseen older messages, while preserving edits (revision > 1 / edited_at) and backfills.
      const isEditEvent = revision > 1 || Boolean(msg.edited_at);
      if (scanMode === 'normal' && !isEditEvent && (!existingExact || existingExact.processing_status !== 'queued_local')) {
        const checkpointTs = initialCheckpoints.get(`${msg.workspace_id}:${msg.channel_id}`);
        if (checkpointTs && compareSlackTs(msg.message_ts, checkpointTs) <= 0) {
          steps.push({ kind: 'checkpoint_skipped', msg });
          continue;
        }
      }

      // Step 1: Deterministic pre-filter
      const pre = this.preFilterMessage(msg);
      if (!pre.passed) {
        steps.push({ kind: 'prefilter_skipped', msg, revision: effectiveRevision, pre, baseThreadKey });
        continue;
      }

      const entry: BurstEntry = {
        msg,
        revision: effectiveRevision,
        pre,
        sourceIdentityKey: effectiveSourceIdentityKey,
        baseThreadKey,
      };
      const isBurstEligible = msg.channel_type === 'dm' || msg.channel_type === 'mpim' || Boolean(msg.thread_ts);
      if (isBurstEligible) {
        const threadScope = msg.thread_root_ts ?? msg.thread_ts ?? '';
        const burstKey = `${msg.workspace_id}:${msg.channel_id}:${threadScope}:${msg.sender_id}`;
        const existingBurst = openBurstByKey.get(burstKey);
        if (existingBurst) {
          const lastInBurst = existingBurst.entries[existingBurst.entries.length - 1];
          const diffSec = parseSlackTsSeconds(msg.message_ts) - parseSlackTsSeconds(lastInBurst.msg.message_ts);
          if (Number.isFinite(diffSec) && diffSec >= 0 && diffSec <= BURST_MERGE_WINDOW_SECONDS) {
            existingBurst.entries.push(entry);
            continue;
          }
        }
        const burstStep: Extract<BatchStep, { kind: 'burst' }> = { kind: 'burst', entries: [entry] };
        steps.push(burstStep);
        openBurstByKey.set(burstKey, burstStep);
      } else {
        steps.push({ kind: 'burst', entries: [entry] });
      }
    }

    let fatalBatchError: string | null = null;
    let firstTriageError: string | null = null;
    try {
    for (const step of steps) {
      if (step.kind === 'invalid') {
        failed++;
        continue;
      }
      if (step.kind === 'deleted') {
        this.wbDb.db
          .prepare(
            `UPDATE source_messages SET deleted_at = ?, updated_at = ?
             WHERE provider = 'slack' AND workspace_id = ? AND channel_id = ? AND message_ts = ?`
          )
          .run(nowUtcIso(), nowUtcIso(), step.msg.workspace_id, step.msg.channel_id, step.msg.message_ts);
        skipped++;
        safeAdvance(step.msg.workspace_id, step.msg.channel_id, step.msg.message_ts);
        continue;
      }
      if (step.kind === 'deduped') {
        deduped++;
        safeAdvance(step.msg.workspace_id, step.msg.channel_id, step.msg.message_ts);
        continue;
      }
      if (step.kind === 'checkpoint_skipped') {
        skipped++;
        continue;
      }
      if (step.kind === 'prefilter_skipped') {
        this.recordSourceMessage({
          msg: step.msg,
          revision: step.revision,
          dedupeKey: step.baseThreadKey,
          scanRunId,
          summary: '',
          relevanceDecision: 'skipped',
          relevanceRule: step.pre.hit_rule,
          skipReason: step.pre.skip_reason,
          cardId: null,
          processingStatus: 'skipped',
        });
        skipped++;
        safeAdvance(step.msg.workspace_id, step.msg.channel_id, step.msg.message_ts);
        continue;
      }

      const primaryEntry = step.entries[0];
      const lastEntry = step.entries[step.entries.length - 1];
      const msg: IncomingSlackMessage = {
        ...primaryEntry.msg,
        text: step.entries.map((e) => composeEffectiveSlackText(e.msg)).join('\n'),
        forwarded_text: null,
        attachments_summary: null,
        mentions_user: step.entries.some((e) => Boolean(e.msg.mentions_user)),
        assigned_to_user: step.entries.some((e) => Boolean(e.msg.assigned_to_user)),
        replied_to_user: step.entries.some((e) => Boolean(e.msg.replied_to_user)),
        from_user: step.entries.every((e) => Boolean(e.msg.from_user)),
      };
      const chKey = `${msg.workspace_id}:${msg.channel_id}`;
      const revision = primaryEntry.revision;
      const sourceIdentityKey = primaryEntry.sourceIdentityKey;
      const baseThreadKey = primaryEntry.baseThreadKey;
      const pre = primaryEntry.pre;

      prefilterPassed += step.entries.length;

      // Step 2: Local redaction (in memory only)
      const redaction = this.redactSensitiveText(msg.text);
      if (!redaction.ok) {
        queuedLocalCount += step.entries.length;
        failed += step.entries.length;
        failedChannels.add(chKey);
        continue;
      }

      // Step 3: Check remote API boundary before calling model
      const remoteCheck = this.canSendToRemoteApi(msg, projectId);
      if (!remoteCheck.allowed) {
        // Sec 6.4 & 20 #14/15: Blocked from remote API -> do NOT send remotely, queue for local processing
        for (const e of step.entries) {
          this.recordSourceMessage({
            msg: e.msg,
            revision: e.revision,
            dedupeKey: e.baseThreadKey,
            scanRunId,
            summary: '[待本机处理：当前范围禁止外发远程 API]',
            relevanceDecision: 'queued_local',
            relevanceRule: e.pre.hit_rule,
            skipReason: remoteCheck.basis,
            cardId: null,
            processingStatus: 'queued_local',
          });
        }
        queuedLocalCount += step.entries.length;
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
      } catch (triageErr) {
        const errMsg = triageErr instanceof Error ? triageErr.message : String(triageErr);
        if (!firstTriageError) {
          firstTriageError = `模型分诊失败：${errMsg}`;
        }
        if (profile) {
          this.logModelCall({
            profileId: profile.id,
            profileVersion: profile.version,
            executionLocation: profile.execution_location,
            redactionRuleVersion: profile.execution_location === 'remote_api' ? REDACTION_RULE_VERSION : null,
            outboundBasis: profile.execution_location === 'remote_api' ? remoteCheck.basis : null,
            outcome: 'failed',
            errorMessage: errMsg,
          });
        }
        failed += step.entries.length;
        failedChannels.add(chKey);
        continue;
      }

      // Step 5: Merge or create cards for each kept item (Sec 6.5)
      const keptItems = items.filter((it) => it.keep && it.title.trim() && !VAGUE_TITLE_REGEX.test(it.title.trim()));
      if (keptItems.length === 0) {
        for (const e of step.entries) {
          this.recordSourceMessage({
            msg: e.msg,
            revision: e.revision,
            dedupeKey: e.baseThreadKey,
            scanRunId,
            summary: '',
            relevanceDecision: 'discarded_by_model',
            relevanceRule: e.pre.hit_rule,
            skipReason: items[0]?.discard_reason ?? 'no_actionable_item',
            cardId: null,
            processingStatus: 'skipped',
          });
        }
        skipped += step.entries.length;
        safeAdvance(lastEntry.msg.workspace_id, lastEntry.msg.channel_id, lastEntry.msg.message_ts);
        continue;
      }

      // Check existing card for same thread / external issue ref / PR URL
      const dedupeKeys = Array.from(new Set(step.entries.map((e) => e.baseThreadKey)));
      const placeholders = dedupeKeys.map(() => '?').join(', ');
      const existingThreadRow = this.wbDb.db
        .prepare(`SELECT card_id FROM source_messages WHERE dedupe_key IN (${placeholders}) AND card_id IS NOT NULL LIMIT 1`)
        .get(...dedupeKeys) as { card_id: string } | undefined;

      const activeBoardCards = this.cardService.listCards({
        boardId,
        status: ['planned', 'in_progress', 'pending_review', 'blocked'],
      });
      const activeBoardCardIds = new Set(activeBoardCards.map((c) => c.id));

      for (let idx = 0; idx < keptItems.length; idx++) {
        const item = keptItems[idx];
        // Security (H8): Only accept URLs that actually appeared in the message text (never trust fabricated LLM URLs)
        const textPrUrl = extractPrUrl(redaction.redacted_text);
        const detectedPrUrl =
          item.pr_url && redaction.redacted_text.includes(item.pr_url) ? item.pr_url : textPrUrl;
        const textUrls = extractAllUrls(redaction.redacted_text, msg.permalink);
        const itemCandidateUrls = [
          ...(Array.isArray(item.links) ? item.links : []),
          ...(Array.isArray(item.related_refs) ? item.related_refs.filter((r) => isUrlLike(r)) : []),
        ].filter((u) => isUrlLike(u) && redaction.redacted_text.includes(u) && u !== msg.permalink);
        const verifiedLinks = Array.from(new Set([...itemCandidateUrls, ...textUrls]));
        const extraLinks = verifiedLinks.filter((u) => u !== detectedPrUrl);

        const isPrReview =
          !msg.from_user &&
          (item.item_type === 'pr_review' ||
            (Boolean(detectedPrUrl) && PR_REVIEW_INTENT_REGEX.test(`${item.title} ${item.summary} ${redaction.redacted_text}`)));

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
          const commentLinks = verifiedLinks.filter((u) => !item.summary.includes(u));
          const commentLinkBlock =
            commentLinks.length === 1
              ? `\n相关链接：${commentLinks[0]}`
              : commentLinks.length > 1
                ? `\n相关链接：\n${commentLinks.map((u) => `- ${u}`).join('\n')}`
                : '';
          this.cardService.addComment(
            targetCardId,
            `[Slack 后续更新] ${item.summary}${commentLinkBlock}${item.next_step ? `\n下一步：${item.next_step}` : ''}`,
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
          for (const linkUrl of extraLinks) {
            if (touchedCard && !touchedCard.source_refs.some((s) => s.url === linkUrl)) {
              touchedCard = this.cardService.addSourceRef(
                touchedCard.id,
                {
                  source_system: 'manual',
                  label: '相关链接',
                  url: linkUrl,
                  summary: item.title.trim(),
                  external_id: linkUrl,
                },
                'slack_collector',
                'Slack 归纳器'
              );
            }
          }

          const completionEval = evaluateSlackCompletionDecision({
            text: redaction.redacted_text,
            item,
            isFromCurrentUser: Boolean(msg.from_user),
          });
          const shouldAutoDone = completionEval.decision === 'done';
          const shouldAutoBlock = completionEval.decision === 'blocked';

          if (
            shouldAutoDone &&
            touchedCard &&
            (touchedCard.status === 'planned' ||
              touchedCard.status === 'in_progress' ||
              touchedCard.status === 'blocked' ||
              touchedCard.status === 'pending_review')
          ) {
            try {
              const moved = this.cardService.transitionStatus(touchedCard.id, 'done', {
                actor_type: 'slack_collector',
                actor_name: 'Slack 归纳器',
                source: 'slack_collector',
                explicit_user_action: true,
                reason: completionEval.reason,
              });
              touchedCard = moved.card;
            } catch {
              // ignore if transition not permitted
            }
          } else if (
            shouldAutoBlock &&
            touchedCard &&
            (touchedCard.status === 'planned' ||
              touchedCard.status === 'in_progress' ||
              touchedCard.status === 'pending_review')
          ) {
            try {
              const moved = this.cardService.transitionStatus(touchedCard.id, 'blocked', {
                actor_type: 'slack_collector',
                actor_name: 'Slack 归纳器',
                source: 'slack_collector',
                reason: completionEval.reason,
              });
              touchedCard = moved.card;
            } catch {
              // ignore if transition not permitted
            }
          }
          if (touchedCard) {
            this.cardService.updateCard(touchedCard.id, {
              unread: true,
              actor_type: 'slack_collector',
              actor_name: 'Slack 归纳器',
            });
          }

          cardsUpdated++;
          if (idx === 0) {
            this.recordSourceMessage({
              msg: primaryEntry.msg,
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
            for (const extra of step.entries.slice(1)) {
              this.recordSourceMessage({
                msg: extra.msg,
                revision: extra.revision,
                dedupeKey: extra.baseThreadKey,
                scanRunId,
                summary: item.summary,
                relevanceDecision: 'merged_to_existing',
                relevanceRule: extra.pre.hit_rule,
                skipReason: null,
                cardId: targetCardId,
                processingStatus: 'processed',
              });
            }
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
          for (const linkUrl of extraLinks) {
            sourceRefs.push({
              id: `src-link-${crypto.randomBytes(3).toString('hex')}`,
              source_system: 'manual',
              label: '相关链接',
              url: linkUrl,
              summary: item.title.trim(),
              external_id: linkUrl,
              added_at: nowUtcIso(),
            });
          }

          const labels = sanitizeCardLabels([
            isPrReview ? 'pr_review' : item.item_type,
            ...item.related_refs.slice(0, 5),
          ]).slice(0, 4);

          const bodyParts: string[] = [];
          if (item.summary.trim()) bodyParts.push(item.summary.trim());
          if (detectedPrUrl && !item.summary.includes(detectedPrUrl)) {
            bodyParts.push(`PR 链接：${detectedPrUrl}`);
          }
          const inlineExtraLinks = extraLinks.filter((u) => !item.summary.includes(u));
          if (inlineExtraLinks.length === 1) {
            bodyParts.push(`相关链接：${inlineExtraLinks[0]}`);
          } else if (inlineExtraLinks.length > 1) {
            bodyParts.push(`相关链接：\n${inlineExtraLinks.map((u) => `- ${u}`).join('\n')}`);
          }
          if (item.next_step.trim()) {
            bodyParts.push(`下一步：${item.next_step.trim()}`);
          }

          const initialStatus = item.suggested_status === 'blocked' ? 'blocked' : 'planned';
          const { card, deduplicated } = this.cardService.createCard({
            title: item.title.trim(),
            summary: item.summary,
            description: bodyParts.join('\n\n'),
            board_id: boardId,
            project_id: projectId,
            status: initialStatus,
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
              msg: primaryEntry.msg,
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
            for (const extra of step.entries.slice(1)) {
              this.recordSourceMessage({
                msg: extra.msg,
                revision: extra.revision,
                dedupeKey: extra.baseThreadKey,
                scanRunId,
                summary: item.summary,
                relevanceDecision: 'merged_to_existing',
                relevanceRule: extra.pre.hit_rule,
                skipReason: null,
                cardId: card.id,
                processingStatus: 'processed',
              });
            }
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
          !msg.from_user &&
          !isClosingChatter &&
          (isPrReview || isExistingPrCardReReview) &&
          Boolean(cardPrUrl) &&
          Boolean(touchedCard) &&
          cfg.auto_pr_review !== false &&
          (Boolean(input.customPrReviewer) || this.codexProvider?.getCapabilities().mode === 'live');

        if (
          shouldDispatchPrReview &&
          cardPrUrl &&
          touchedCard &&
          !this.reviewingPrKeys.has(`${touchedCard.id}:${cardPrUrl}`)
        ) {
          prReviewsTriggered++;
          // Immediately transition PR review card to 'in_progress' so it shows up in 「进行中」 right away
          if (
            touchedCard.status === 'planned' ||
            touchedCard.status === 'blocked' ||
            touchedCard.status === 'pending_review'
          ) {
            try {
              const moved = this.cardService.transitionStatus(touchedCard.id, 'in_progress', {
                actor_type: 'agent',
                actor_name: 'PR Review Agent',
                source: 'slack_pr_review',
                reason:
                  touchedCard.status === 'blocked'
                    ? `收到作者修改反馈，自动开始 PR 复审：${cardPrUrl}`
                    : `自动开始 PR Code Review：${cardPrUrl}`,
              });
              touchedCard = moved.card;
            } catch {
              // ignore if already transitioned
            }
          }

          const cardForReview = touchedCard;
          const isAsyncReview = Boolean(input.asyncPrReview);
          const runReview = async () => {
            try {
              const reviewOutcome = await this.dispatchAutomatedPrReview({
                card: cardForReview,
                prUrl: cardPrUrl,
                msg,
                autoReplySlack: false,
                customPrReviewer: input.customPrReviewer,
                customPrContextFetcher: input.customPrContextFetcher,
                customSlackReplier: input.customSlackReplier,
              });
              if (!isAsyncReview && reviewOutcome.repliedToSlack) {
                slackRepliesSent++;
              }
            } catch (err) {
              if (!isAsyncReview) {
                failed++;
              }
              try {
                this.cardService.addComment(
                  cardForReview.id,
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

          if (isAsyncReview) {
            void runReview();
          } else {
            await runReview();
          }
        }
      }

      safeAdvance(lastEntry.msg.workspace_id, lastEntry.msg.channel_id, lastEntry.msg.message_ts);
    }
    } catch (err) {
      failed++;
      fatalBatchError = (err as Error).message;
      throw err;
    } finally {
      const finishedAt = nowUtcIso();
      const hasIncomplete = incompleteChannelSet.size > 0;
      const finalRunStatus = fatalBatchError
        ? 'failed'
        : hasIncomplete
          ? 'incomplete'
          : failed > 0
            ? 'completed_with_errors'
            : 'succeeded';
      this.wbDb.db
        .prepare(
          `UPDATE slack_scan_runs SET
            status = ?, finished_at = ?, prefilter_passed_count = ?, deduped_count = ?,
            model_judged_count = ?, cards_created_count = ?, cards_updated_count = ?,
            skipped_count = ?, failed_count = ?, error_message = ?
           WHERE scan_run_id = ?`
        )
        .run(
          finalRunStatus,
          finishedAt,
          prefilterPassed,
          deduped,
          modelJudged,
          cardsCreated,
          cardsUpdated,
          skipped,
          failed,
          fatalBatchError ?? firstTriageError ?? (hasIncomplete ? `未完整分页频道：${[...incompleteChannelSet].join(', ')}` : null),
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
      incomplete_channels: [...incompleteChannelSet],
    };
  }

  /**
   * Trigger a live Slack MCP scan when Codex provider is connected, or record an empty scan when offline/test.
   */
  public async triggerLiveOrEmptyScan(input?: {
    trigger_type?: 'scheduled' | 'manual';
    mode?: 'normal' | 'backfill';
    board_id?: string;
    project_id?: string | null;
    maxRetries?: number;
    lookbackSeconds?: number;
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
      if (this.mcpToolInvoker) {
        if (this.mcpToolInvokerUsesCodex && this.codexProvider) {
          if (this.codexProvider.getCapabilities().mode !== 'live') {
            try {
              await this.codexProvider.ensureConnected(process.cwd());
            } catch {
              // stay in fallback mode if Codex CLI is unavailable
            }
          }
          if (this.codexProvider.getCapabilities().mode !== 'live') {
            return await this.ingestCollectorBatch({
              trigger_type: input?.trigger_type ?? 'manual',
              mode: input?.mode ?? 'normal',
              messages: [],
              board_id: input?.board_id,
              project_id: input?.project_id,
            });
          }
        }
        return await this.collectViaCodeCollector(this.mcpToolInvoker, {
          trigger_type: input?.trigger_type ?? 'manual',
          mode: input?.mode ?? 'normal',
          board_id: input?.board_id,
          project_id: input?.project_id,
          maxRetries: input?.maxRetries,
          lookbackSeconds: input?.lookbackSeconds,
        });
      }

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
          mode: input?.mode ?? 'normal',
          messages: [],
          board_id: input?.board_id,
          project_id: input?.project_id,
        });
      }

      const maxRetries = Math.max(0, Math.min(3, input?.maxRetries ?? 1));
      let fetchOutcome: SlackMcpFetchOutcome | null = null;
      let lastErr: unknown = null;
      const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          fetchOutcome = await this.fetchNewMessagesViaSlackMcpWithStatus();
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          const classified = classifySlackScanError(err);
          if (!classified.retryable || attempt >= maxRetries) {
            throw classified;
          }
          if (!isTestEnv) {
            const delayMs = classified.retryAfterMs ?? Math.min(8000, 1000 * 2 ** attempt);
            await new Promise((r) => setTimeout(r, delayMs));
          }
        }
      }
      if (lastErr || !fetchOutcome) {
        throw classifySlackScanError(lastErr);
      }

      return await this.ingestCollectorBatch({
        trigger_type: input?.trigger_type ?? 'manual',
        mode: input?.mode ?? 'normal',
        messages: fetchOutcome.messages,
        incomplete_channels: fetchOutcome.incomplete_channels,
        board_id: input?.board_id,
        project_id: input?.project_id,
        asyncPrReview: true,
      });
    } catch (err) {
      const classified = classifySlackScanError(err);
      const scanRunId = `scan-err-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
      const ts = nowUtcIso();
      const runStatus =
        classified.kind === 'malformed'
          ? 'failed_malformed'
          : classified.kind === 'timeout'
            ? 'failed_timeout'
            : classified.kind === 'outage'
              ? 'failed_outage'
              : classified.kind === 'rate_limited'
                ? 'failed_rate_limited'
                : 'failed';
      this.wbDb.db
        .prepare(
          `INSERT INTO slack_scan_runs (scan_run_id, trigger_type, status, started_at, finished_at, failed_count, rate_limit_info, error_message)
           VALUES (?, ?, ?, ?, ?, 1, ?, ?)`
        )
        .run(
          scanRunId,
          input?.trigger_type ?? 'manual',
          runStatus,
          ts,
          ts,
          classified.kind === 'rate_limited' ? classified.message : null,
          classified.message
        );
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
    const outcome = await this.fetchNewMessagesViaSlackMcpWithStatus();
    return outcome.messages;
  }

  /**
   * Use the page's configured Slack model + Slack MCP to pull new messages since last checkpoints.
   * Feature 03: Strictly distinguishes malformed/non-JSON output, timeouts, outages, and incomplete pages from empty success.
   */
  public async fetchNewMessagesViaSlackMcpWithStatus(): Promise<SlackMcpFetchOutcome> {
    if (!this.codexProvider || this.codexProvider.getCapabilities().mode !== 'live') {
      return { status: 'ok', messages: [], incomplete_channels: [] };
    }

    const { modelId, effort } = this.resolveLiveCodexModel('slack_model_profile');

    const checkpoints = this.wbDb.db
      .prepare('SELECT workspace_id, channel_id, last_ts FROM slack_checkpoints ORDER BY updated_at DESC LIMIT 50')
      .all() as Array<{ workspace_id: string; channel_id: string; last_ts: string }>;

    const lookbackEpochSec = Math.floor((Date.now() - 72 * 3600 * 1000) / 1000);
    const lookbackIsoDate = new Date(lookbackEpochSec * 1000).toISOString().slice(0, 10);
    const checkpointLines =
      checkpoints.length > 0
        ? [
            '以下频道已有历史增量游标（仅保留时间戳严格大于对应 last_ts 的新消息）：',
            ...checkpoints.map((c) => `- channel=${c.channel_id}, last_ts=${c.last_ts}`),
            `对于未在以上列表中的其他频道/DM，保留最近 72 小时（after=${lookbackEpochSec}，即 ${lookbackIsoDate} 起）内的新消息。`,
          ].join('\n')
        : `尚无历史游标：保留最近 72 小时（after=${lookbackEpochSec}，即 ${lookbackIsoDate} 起）内的新消息。`;

    const prompt = [
      `${SLACK_READ_ONLY}服务名 ${discoverSlackMcpInfo().serverName}。`,
      `你的任务：快速通过 Slack MCP 拉取最近与当前已登录 Slack 账号本人相关的新消息（包括别人 @你 发起的 PR Review / 任务指派、直接私聊，以及**你本人在频道/线程里发出的最新回复**，以便追踪你提交 PR 请大家 review 或等待外部确认的线索）。`,
      `效率约束（非常重要，防止超时）：`,
      `1. **最多只调用 4 次 MCP 工具**，不要反复翻查历史线程或列出所有频道！`,
      `   - 第 1 步：调用 \`slack_read_user_profile\` 拿到自己的 User ID（如 U...）；`,
      `   - 第 2 步：并行调用 3 次 \`slack_search_public_and_private\`（\`after: "${lookbackEpochSec}"\`, \`limit: 20\`, \`sort: "timestamp"\`）：`,
      `     a) 按 \`query: "<@你的UserID>"\` 搜全工作区公开+私有频道里别人 @你 的消息；`,
      `     b) 按 \`channel_types: "im,mpim"\` 搜私聊/群聊消息；`,
      `     c) 按 \`query: "from:<@你的UserID>"\` 搜你本人最近发出的消息（包括线程回复）；`,
      `   - 第 3 步：立刻去重并整理结果输出 JSON，不要再去逐个 \`slack_read_thread\` 或查找 workspace_id（如果 MCP 没返回 workspace_id，直接填 \`"default"\` 即可）。`,
      `2. 只要消息中 \`<@你的UserID>\` 提及了本人，务必设置 \`mentions_user: true\`；只要消息的 \`sender_id\` 等于你的 User ID，务必设置 \`from_user: true\`；正文里完整保留所有外部链接（GitHub/GitLab PR、RDS 工单、Jira、文档等）。`,
      `3. 如果消息包含转发/引用内容（\`attachments\` / \`blocks\` / 共享消息），将其正文提取到 \`forwarded_text\`（或直接拼入 \`text\`）；如果只有截图/图片/文件而没有正文，请在 \`attachments_summary\` 中填写简短说明（如 \`"图片/文件: <文件名或标题>"\`），不要全部留空。`,
      `增量游标与回溯范围：\n${checkpointLines}`,
      `最后**仅输出严格 JSON 数组**（不要输出解释性文字），元素格式：`,
      `[{"workspace_id":"default","channel_id":"C...","channel_type":"channel|dm|mpim","message_ts":"1700000000.000100","thread_ts":null,"sender_id":"U...","sender_name":"发送者","is_bot":false,"text":"正文","forwarded_text":null,"attachments_summary":null,"permalink":"https://...","mentions_user":true,"from_user":false,"cc_only":false,"replied_to_user":false}]`,
      `无新消息则输出 []。`,
    ].join('\n\n');

    let replyText: string;
    try {
      const turnRes = await this.codexProvider.sendTurn({
        ephemeral: true,
        cwd: process.cwd(),
        text: prompt,
        modelId,
        effort,
        permissionMode: 'local_analysis',
        approvalMode: 'auto',
        timeoutMs: 120_000,
        autoApproveServerRequests: (req) => isSafeSlackMcpApproval(req, { allowWrite: false }),
      });
      replyText = turnRes.replyText;
    } catch (err) {
      throw classifySlackScanError(err);
    }

    return parseSlackFetchPayload(replyText);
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

    const cardContext = buildCardContextForTriage(activeCards);

    const prompt = [
      `你是个人研发工作台的 Slack 语义分诊器。请判断下面这条 Slack 消息是否需要用户本人采取行动或更新已有任务状态，并输出严格 JSON 数组。`,
      `规则：`,
      `1. 如果只是抄送（CC / FYI / 知会同步）、寒暄、无关群聊，且与下方未完成卡片无关、也不需要用户本人跟进，返回 [{"keep": false, "item_type": "progress", "title": "", "summary": "", "next_step": "", "related_refs": [], "links": [], "confidence": 0.9, "discard_reason": "cc_or_irrelevant"}]。`,
      `2. 如果消息与下方「当前未完成看板卡片」中的某张卡片属于同一件事、同一故障或同一个 PR（包括不同同事通过不同私聊或不同频道/新线程反馈同一问题，以及**用户本人自己在线程里发出的进展回复**），必须在 existing_card_id 填入该卡片 id，以便追加评论并更新状态，避免重复建卡。`,
      `3. **本人发出的状态进展线索**：如果消息是用户本人发出（from_user=true）且关联到已有未完成卡片，必须返回 keep=true 并填入 existing_card_id：`,
      `   - 仅当回复明确表示**整张卡片**已全部完成/已审批/已合入/已关闭时，才可将 suggested_status 设为 "done"；如果仅完成第一项/部分子项、且提到剩余工作明天或后续继续，**禁止**设为 "done"，必须将 item_type 设为 "progress" 且 suggested_status 设为 null；`,
      `   - 若回复表示在等待他人协助（如“PR 已提交，请大家帮忙 review”、“等对方确认/审批/回复”），将 suggested_status 设为 "blocked"、status_reason 填简短原因（如“PR 已提交，等待团队 Review”），item_type 设为 "blocker"（不要设为 "pr_review"）。`,
      `4. 如果别人请用户帮忙 Review PR / MR（from_user=false 且包含 GitHub pull 或 GitLab merge_requests 链接），item_type 设为 "pr_review"，并在 pr_url 填入完整 PR 链接。`,
      `5. **默认合并为 1 条任务，严禁过度拆分**：同一条消息里同一位同事一起发来的同批次、同类型或同一背景的多个子项（例如一次发来多张 RDS 工单一起审核、同一个需求的多个子检查项），**必须合并为 1 个对象**，在 summary 中分点列出各子项和对应链接；仅当消息包含完全无关的不同项目/主题的独立待办时才拆分为多个对象。`,
      `6. **链接与标签分离**：消息中所有重要外部链接（RDS 工单、Jira、文档、PR/MR 等）必须放入 links 数组（并可在 summary 中保留），**禁止把 URL 放进 related_refs**；related_refs 只放短编号或短标签（如 "#977"、"ISSUE-4614"）。`,
      `当前未完成看板卡片：\n${cardContext}`,
      `待分诊消息（已本地脱敏）：\n发送者：${msg.sender_name}${msg.from_user ? '（用户本人）' : ''}\n发送时间：${formatMessageTime(msg.message_ts)}\n频道：${msg.channel_id} (${msg.channel_type})\n内容：${redactedText}`,
      `请**仅输出 JSON 数组**，元素字段：keep, item_type ("todo"|"decision"|"blocker"|"progress"|"reminder"|"pr_review"), title, summary, next_step, priority ("P0"|"P1"|"P2"|"P3"), related_refs (string[], 仅短编号/标签, 禁止URL), links (string[], 消息中的重要URL), confidence (0-1), existing_card_id (string|null), pr_url (string|null), suggested_status ("blocked"|"in_progress"|"pending_review"|"done"|null), status_reason (string|null), discard_reason (optional string)。`,
    ].join('\n\n');

    const { replyText } = await this.codexProvider.sendTurn({
      ephemeral: true,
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
      links: Array.isArray(it.links) ? it.links.map(String) : [],
      confidence: typeof it.confidence === 'number' ? it.confidence : 0.85,
      existing_card_id: it.existing_card_id ?? null,
      pr_url: it.pr_url ?? extractPrUrl(redactedText),
      suggested_status:
        it.suggested_status === 'blocked' ||
        it.suggested_status === 'in_progress' ||
        it.suggested_status === 'pending_review' ||
        it.suggested_status === 'done'
          ? it.suggested_status
          : null,
      status_reason: typeof it.status_reason === 'string' ? it.status_reason : null,
      discard_reason: it.discard_reason,
    }));
  }

  /**
   * Find a configured PR/Code Review skill from Codex capabilities so PR reviews
   * automatically apply the user's PR review skill without manual prompting.
   */
  private findPrReviewSkill(): { name: string; path: string } | null {
    const skills = this.codexProvider?.getCapabilities().skills ?? [];
    const matched = skills.find(
      (s) =>
        /(?:^|[-_\s])(?:pr|code)[-_ ]?review/i.test(s.name) ||
        /pr[-_ ]?review|code[-_ ]?review|代码审核|代码评审/i.test(s.description)
    );
    return matched ? { name: matched.name, path: matched.path } : null;
  }

  /**
   * Manually trigger one-click PR Code Review for any card containing a PR URL
   * (automatically attaches PR review skill, moves card to in_progress, and starts live review session).
   */
  public async triggerCardPrReview(cardId: string): Promise<{
    card: Card;
    session: ReturnType<SessionService['getSession']> | null;
    pr_url: string;
    skill_name: string | null;
  }> {
    const card = this.cardService.getCard(cardId);
    if (!card) throw new Error(`卡片不存在：${cardId}`);

    const prUrl =
      card.source_refs.find((s) => s.url && PR_URL_REGEX.test(s.url))?.url ??
      extractPrUrl(`${card.title}\n${card.description}\n${card.summary}`);
    if (!prUrl) {
      throw new Error('当前卡片未包含有效的 GitHub / GitLab PR 链接');
    }
    if (this.reviewingPrKeys.has(`${card.id}:${prUrl}`)) {
      throw new Error(`该卡片的 PR Review 正在进行中，请勿重复触发：${prUrl}`);
    }

    if (this.codexProvider && this.codexProvider.getCapabilities().mode !== 'live') {
      try {
        await this.codexProvider.ensureConnected(process.cwd());
      } catch {
        // fallback handled inside review
      }
    }

    // Ensure PR URL is in source_refs
    if (!card.source_refs.some((s) => s.url === prUrl)) {
      this.cardService.addSourceRef(
        card.id,
        {
          source_system: prUrl.includes('github.com') ? 'github' : 'manual',
          label: 'PR Review 链接',
          url: prUrl,
          summary: card.title,
          external_id: prUrl,
        },
        'user',
        '我'
      );
    }

    if (card.status === 'planned' || card.status === 'blocked' || card.status === 'pending_review') {
      try {
        this.cardService.transitionStatus(card.id, 'in_progress', {
          actor_type: 'user',
          actor_name: '我',
          source: 'manual_pr_review',
          reason: `一键开始 PR Code Review：${prUrl}`,
          explicit_user_action: true,
        });
      } catch {
        // ignore
      }
    }

    const latestCard = this.cardService.getCard(card.id)!;
    const matchedRepos = this.boardService.matchReposByText(`${latestCard.title} ${prUrl} ${latestCard.description}`);
    const reviewCwd = matchedRepos[0]?.path ?? process.cwd();
    const { modelId: reviewModelId, effort: reviewEffort } = this.resolveLiveCodexModel('codex_provider_profile');
    const prSkill = this.findPrReviewSkill();

    let liveSession: ReturnType<SessionService['getSession']> | null = null;
    if (this.sessionService) {
      liveSession = this.sessionService.beginAutomatedReviewSession({
        cardId: latestCard.id,
        cwd: reviewCwd,
        modelId: reviewModelId,
        effort: reviewEffort,
        promptSummary: `PR Code Review：${prUrl}${prSkill ? `（自动使用 Skill：$${prSkill.name}）` : ''}`,
        prUrl,
      });
    }

    const syntheticMsg: IncomingSlackMessage = {
      workspace_id: 'manual',
      channel_id: '',
      channel_type: 'channel',
      message_ts: String(Date.now() / 1000),
      sender_id: 'me',
      sender_name: '我',
      text: `${latestCard.title}\n${latestCard.description}\n${prUrl}`,
    };

    // Run asynchronously so the UI immediately opens the live streaming review session
    void this.dispatchAutomatedPrReview({
      card: latestCard,
      prUrl,
      msg: syntheticMsg,
      autoReplySlack: false,
      prestartedSessionId: liveSession?.id ?? null,
    }).catch((err) => {
      if (liveSession && this.sessionService?.getSession(liveSession.id)?.status === 'running') {
        this.sessionService.finishAutomatedReviewSession(liveSession.id, {
          prUrl,
          modelId: reviewModelId,
          error: (err as Error).message,
        });
      }
    });

    return {
      card: this.cardService.getCard(card.id)!,
      session: liveSession,
      pr_url: prUrl,
      skill_name: prSkill?.name ?? null,
    };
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
    customPrContextFetcher?: (
      prUrl: string,
      cwd: string,
      previousState: PrReviewHistoryState | null
    ) => Promise<PrContextFetchResult>;
    customSlackReplier?: (input: {
      channel_id: string;
      thread_ts: string;
      text: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    prestartedSessionId?: string | null;
  }): Promise<{ result: AutomatedPrReviewResult; repliedToSlack: boolean }> {
    const { card, prUrl, msg } = params;
    const reviewLockKey = `${card.id}:${prUrl}`;
    if (this.reviewingPrKeys.has(reviewLockKey)) {
      throw new Error(`该卡片的 PR Review 正在进行中，请勿重复触发：${prUrl}`);
    }
    this.reviewingPrKeys.add(reviewLockKey);
    try {
      return await this.dispatchAutomatedPrReviewUnlocked(params);
    } finally {
      this.reviewingPrKeys.delete(reviewLockKey);
    }
  }

  private async dispatchAutomatedPrReviewUnlocked(params: {
    card: Card;
    prUrl: string;
    msg: IncomingSlackMessage;
    autoReplySlack: boolean;
    customPrReviewer?: (input: {
      card: Card;
      prUrl: string;
      msg: IncomingSlackMessage;
    }) => Promise<AutomatedPrReviewResult>;
    customPrContextFetcher?: (
      prUrl: string,
      cwd: string,
      previousState: PrReviewHistoryState | null
    ) => Promise<PrContextFetchResult>;
    customSlackReplier?: (input: {
      channel_id: string;
      thread_ts: string;
      text: string;
    }) => Promise<{ ok: boolean; error?: string }>;
    prestartedSessionId?: string | null;
  }): Promise<{ result: AutomatedPrReviewResult; repliedToSlack: boolean }> {
    const { card, prUrl, msg } = params;
    const previousState = this.findLastPrReviewState(card.id, prUrl);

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

    // Immediately create or reuse a live 'running' review AgentSession so the Sidebar & card drawer show ONE session per card
    let liveReviewSessionId: string | null = params.prestartedSessionId ?? null;
    let existingReviewThreadId: string | null = liveReviewSessionId
      ? (this.sessionService?.getSession(liveReviewSessionId)?.provider_thread_id ?? null)
      : null;
    if (!liveReviewSessionId && this.sessionService) {
      const prSkill = this.findPrReviewSkill();
      const liveSess = this.sessionService.beginAutomatedReviewSession({
        cardId: card.id,
        cwd: reviewCwd,
        modelId: reviewModelId,
        effort: reviewEffort,
        promptSummary: `自动 PR Review：${prUrl}（来自 Slack ${msg.sender_name}${prSkill ? ` · 自动使用 $${prSkill.name}` : ''}）`,
        prUrl,
      });
      liveReviewSessionId = liveSess.id;
      existingReviewThreadId = liveSess.provider_thread_id ?? null;
    }

    let reviewResult: AutomatedPrReviewResult;
    let reviewThreadId: string | null = existingReviewThreadId;
    try {
      if (params.customPrReviewer) {
        const rawRes = await params.customPrReviewer({ card, prUrl, msg });
        const carriedUnresolved = previousState?.unresolved_files ?? [];
        const baselineChanged = Boolean(
          previousState?.base_sha && rawRes.base_sha && previousState.base_sha !== rawRes.base_sha
        );
        const hasExplicitCoverageInputs =
          carriedUnresolved.length > 0 ||
          (rawRes.omitted_files?.length ?? 0) > 0 ||
          (rawRes.unresolved_files?.length ?? 0) > 0 ||
          (rawRes.preloaded_files?.length ?? 0) > 0;
        if (hasExplicitCoverageInputs) {
          const cov = evaluatePrReviewCoverage({
            verdict: rawRes.verdict,
            summary: rawRes.summary,
            preloadedFiles: rawRes.preloaded_files ?? [],
            omittedFiles: rawRes.omitted_files ?? rawRes.unresolved_files ?? [],
            carriedUnresolvedFiles: baselineChanged ? [] : carriedUnresolved,
            modelReviewedFiles: Array.isArray(rawRes.reviewed_files) ? rawRes.reviewed_files : null,
            coverageGap: null,
            baselineChanged,
          });
          reviewResult = {
            ...rawRes,
            verdict: cov.verdict,
            summary: cov.summary,
            preloaded_files: cov.preloadedFiles,
            reviewed_files: cov.reviewedFiles,
            omitted_files: cov.unresolvedFiles,
            unresolved_files: cov.unresolvedFiles,
            carried_unresolved_files: carriedUnresolved,
            baseline_changed: baselineChanged,
          };
        } else {
          reviewResult = rawRes;
        }
      } else {
        const codexRes = await this.runCodexPrReview(
          card,
          prUrl,
          msg,
          reviewCwd,
          reviewModelId,
          reviewEffort,
          liveReviewSessionId
            ? (delta) => this.sessionService?.pushAutomatedReviewDelta(liveReviewSessionId!, delta)
            : undefined,
          existingReviewThreadId,
          liveReviewSessionId,
          previousState,
          params.customPrContextFetcher
        );
        reviewResult = codexRes.result;
        reviewThreadId = codexRes.threadId;
      }
    } catch (err) {
      if (liveReviewSessionId && this.sessionService) {
        this.sessionService.finishAutomatedReviewSession(liveReviewSessionId, {
          prUrl,
          modelId: reviewModelId,
          error: (err as Error).message,
        });
      }
      throw err;
    }

    if (liveReviewSessionId && this.sessionService) {
      try {
        const issuesSummary =
          reviewResult.issues.length > 0
            ? `\n\n### 问题清单\n${reviewResult.issues.map((iss, i) => `${i + 1}. ${iss}`).join('\n')}`
            : '';
        const auditMeta = formatReviewAuditMeta(reviewResult);
        const auditSection = auditMeta ? `\n\n### 审查范围\n${auditMeta.split('\n').map((l) => `- ${l}`).join('\n')}` : '';
        this.sessionService.finishAutomatedReviewSession(liveReviewSessionId, {
          threadId: reviewThreadId,
          reviewSummary: `${reviewResult.summary}${issuesSummary}${auditSection}\n\nPR 链接：${prUrl}`,
          verdict: reviewResult.verdict,
          prUrl,
          modelId: reviewModelId,
        });
      } catch {
        // non-fatal
      }
    }

    const repliedToSlack = false;

    if (reviewResult.verdict === 'changes_requested') {
      const issuesBlock =
        reviewResult.issues.length > 0
          ? reviewResult.issues.map((iss, i) => `${i + 1}. ${iss}`).join('\n')
          : reviewResult.summary;
      const replyText =
        reviewResult.slack_reply?.trim() ||
        `已自动完成 PR 预审（${prUrl}），发现以下需要确认/修改的问题：\n${issuesBlock}`;

      // Resolve Slack thread target (fallback to card's latest slack source_message when manually triggered)
      let targetChannelId = msg.channel_id || '';
      let targetThreadTs = msg.thread_ts || msg.thread_root_ts || msg.message_ts || '';
      let targetPermalink: string | null = msg.permalink ?? null;
      if (!targetChannelId) {
        const srcRow = this.wbDb.db
          .prepare(
            "SELECT channel_id, thread_ts, thread_root_ts, message_ts, permalink FROM source_messages WHERE card_id = ? AND provider = 'slack' ORDER BY created_at DESC LIMIT 1"
          )
          .get(card.id) as
          | {
              channel_id: string;
              thread_ts: string | null;
              thread_root_ts: string | null;
              message_ts: string;
              permalink: string | null;
            }
          | undefined;
        if (srcRow) {
          targetChannelId = srcRow.channel_id;
          targetThreadTs = srcRow.thread_ts || srcRow.thread_root_ts || srcRow.message_ts;
          targetPermalink = srcRow.permalink ?? null;
        }
      }

      let draftCreated = false;
      if (liveReviewSessionId && this.sessionService && targetChannelId && targetThreadTs) {
        this.sessionService.createSlackReplyDraftEvent(liveReviewSessionId, {
          cardId: card.id,
          prUrl,
          channelId: targetChannelId,
          threadTs: targetThreadTs,
          permalink: targetPermalink,
          recipientName: msg.sender_name && msg.sender_name !== '我' ? msg.sender_name : undefined,
          text: replyText,
        });
        draftCreated = true;
      }

      const reviewAuditLine = formatReviewAuditMeta(reviewResult);
      const reviewRelatedMeta = buildReviewRelatedMeta(prUrl, reviewResult);

      this.cardService.addComment(
        card.id,
        [
          `[自动 PR Review · 发现问题] ${reviewResult.summary}`,
          reviewResult.issues.length > 0 ? `问题清单：\n${issuesBlock}` : '',
          reviewAuditLine,
          `PR 链接：${prUrl}`,
          draftCreated
            ? `💬 已在 PR Review 会话中生成 Slack 回复确认卡片（目标：#${targetChannelId}），等待你一键确认后发送。`
            : `ℹ️ 未关联 Slack 线程，未生成 Slack 回复确认卡片。`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          related_object: { ...reviewRelatedMeta, replied_to_slack: false, draft_created: draftCreated },
        }
      );

      try {
        this.cardService.transitionStatus(card.id, 'blocked', {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          reason: 'PR 预审发现问题，待确认回复作者修改',
        });
      } catch {
        // ignore transition errors
      }
      this.cardService.updateCard(card.id, { unread: true, actor_type: 'agent', actor_name: 'PR Review Agent' });
    } else if (reviewResult.verdict === 'approve_ready') {
      const reviewAuditLine = formatReviewAuditMeta(reviewResult);
      const reviewRelatedMeta = buildReviewRelatedMeta(prUrl, reviewResult);
      this.cardService.addComment(
        card.id,
        [
          `[自动 PR Review · 审核通过，可 Approve] ${reviewResult.summary}`,
          reviewAuditLine,
          `👉 点击前往 PR 进行最终 Approve：${prUrl}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          related_object: reviewRelatedMeta,
        }
      );

      try {
        this.cardService.transitionStatus(card.id, 'pending_review', {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          reason: `Agent 预审通过，等待你最终 Approve：${prUrl}`,
          completion_evidence: reviewRelatedMeta,
        });
      } catch {
        // ignore transition errors
      }
      this.cardService.updateCard(card.id, { unread: true, actor_type: 'agent', actor_name: 'PR Review Agent' });
      this.notifyPrReadyToApprove(card.title, prUrl);
    } else {
      const reviewAuditLine = formatReviewAuditMeta(reviewResult);
      const reviewRelatedMeta = buildReviewRelatedMeta(prUrl, reviewResult);
      this.cardService.addComment(
        card.id,
        [
          `[自动 PR Review · 需人工介入] ${reviewResult.summary}`,
          reviewAuditLine,
          `PR 链接：${prUrl}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
        {
          actor_type: 'agent',
          actor_name: 'PR Review Agent',
          source: 'slack_pr_review',
          related_object: reviewRelatedMeta,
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

  private findLastPrReviewState(cardId: string, prUrl: string): PrReviewHistoryState | null {
    const rows = this.wbDb.db
      .prepare(
        `SELECT related_object_json FROM card_events
         WHERE card_id = ? AND source = 'slack_pr_review' AND related_object_json IS NOT NULL
         ORDER BY sequence DESC LIMIT 10`
      )
      .all(cardId) as Array<{ related_object_json: string }>;
    for (const row of rows) {
      try {
        const obj = JSON.parse(row.related_object_json) as Record<string, unknown>;
        if (obj.pr_url !== prUrl) continue;
        const headSha = typeof obj.head_sha === 'string' && obj.head_sha.trim() ? obj.head_sha.trim() : null;
        const baseSha = typeof obj.base_sha === 'string' && obj.base_sha.trim() ? obj.base_sha.trim() : null;
        const preloadedFiles = Array.isArray(obj.preloaded_files) ? obj.preloaded_files.map(String).filter(Boolean) : [];
        const reviewedFiles = Array.isArray(obj.reviewed_files) ? obj.reviewed_files.map(String).filter(Boolean) : [];
        const omittedFiles = Array.isArray(obj.omitted_files) ? obj.omitted_files.map(String).filter(Boolean) : [];
        const unresolvedFiles = Array.isArray(obj.unresolved_files)
          ? obj.unresolved_files.map(String).filter(Boolean)
          : omittedFiles;
        const skippedLowSignal = Array.isArray(obj.skipped_low_signal_files)
          ? obj.skipped_low_signal_files.map(String).filter(Boolean)
          : [];
        return {
          head_sha: headSha,
          base_sha: baseSha,
          verdict: typeof obj.verdict === 'string' ? obj.verdict : null,
          preloaded_files: preloadedFiles,
          reviewed_files: reviewedFiles,
          omitted_files: omittedFiles,
          unresolved_files: unresolvedFiles,
          skipped_low_signal_files: skippedLowSignal,
        };
      } catch {
        // ignore malformed json
      }
    }
    return null;
  }

  private async runCodexPrReview(
    card: Card,
    prUrl: string,
    msg: IncomingSlackMessage,
    cwd: string,
    modelId: string,
    effort: string,
    onDelta?: (delta: string) => void,
    existingThreadId?: string | null,
    reviewSessionId?: string | null,
    previousState?: PrReviewHistoryState | null,
    customPrContextFetcher?: (
      prUrl: string,
      cwd: string,
      previousState: PrReviewHistoryState | null
    ) => Promise<PrContextFetchResult>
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
    const prevState = previousState !== undefined ? previousState : this.findLastPrReviewState(card.id, prUrl);
    const previousHeadSha = prevState?.head_sha ?? null;
    // Pre-fetch PR metadata (including commit SHA) & diff on host via gh/glab CLI so Codex read-only sandbox gets scoped per-file context!
    const prefetchedPr = customPrContextFetcher
      ? await customPrContextFetcher(prUrl, cwd, prevState)
      : await fetchPrContextViaHostCli(prUrl, cwd, prevState);

    const baselineChanged =
      Boolean(prefetchedPr.baselineChanged) ||
      Boolean(
        prevState?.base_sha &&
          prefetchedPr.baseSha &&
          isValidGitSha(prevState.base_sha) &&
          isValidGitSha(prefetchedPr.baseSha) &&
          prevState.base_sha !== prefetchedPr.baseSha
      );
    const carriedUnresolvedFiles = !baselineChanged ? (prevState?.unresolved_files ?? []) : [];

    const prepared = prepareReviewDiff(prefetchedPr.ok ? prefetchedPr.diff : null);
    const { diff, coverageGap, fileManifest, includedFiles, omittedFiles, skippedLowSignalFiles } = prepared;
    const diffMode: AutomatedPrReviewResult['diff_mode'] =
      prefetchedPr.isIncremental && !baselineChanged
        ? 'incremental'
        : omittedFiles.length > 0 || carriedUnresolvedFiles.length > 0
          ? 'partial'
          : 'full';

    const prSkill = this.findPrReviewSkill();
    const prompt = [
      SLACK_READ_ONLY,
      prSkill ? `请严格按照已挂载的 Skill \`$${prSkill.name}\` 的规范与检查清单完成本次 PR Review。` : '',
      `你是自动 PR Code Review Agent。请只读审核以下 PR（禁止修改代码、禁止自动 approve/merge）：`,
      `- PR 链接：${prUrl}`,
      prefetchedPr.headSha
        ? `- 目标提交 SHA：\`${prefetchedPr.headSha}\`${prefetchedPr.baseSha ? `（Base SHA：\`${prefetchedPr.baseSha.slice(0, 7)}\`）` : ''}${prefetchedPr.isIncremental && previousHeadSha ? `（增量复审，对比上次审查 SHA \`${previousHeadSha.slice(0, 7)}\`）` : ''}`
        : '',
      baselineChanged ? `⚠️ 检测到 PR 基准提交（base SHA）发生变化，已切换为全量审查。` : '',
      `- Slack 请求者：${msg.sender_name}`,
      `- 匹配本地仓库：${matchedRepos.map((r) => `${r.name} (${r.path})`).join(', ') || cwd}`,
      prefetchedPr.ok
        ? [
            `已通过本机 CLI 预先拉取 PR 元数据与按文件筛选后的 Diff：`,
            `### PR 信息\n${prefetchedPr.meta}`,
            fileManifest ? `### 变更文件清单与预载状态\n${fileManifest}` : '',
            omittedFiles.length > 0
              ? `以下核心文件因首轮上下文预算未预载，如本地仓库已有对应提交，可按需只读执行 \`git diff <base>...<head> -- <文件路径>\` 逐文件查看：\n${omittedFiles.map((f) => `- ${f}`).join('\n')}`
              : '',
            carriedUnresolvedFiles.length > 0
              ? `### 上一轮遗留未覆盖核心文件（必须逐一核对后才可给出 approve_ready）\n${carriedUnresolvedFiles.map((f) => `- ${f}`).join('\n')}`
              : '',
            `### 已预载 PR Diff\n\`\`\`diff\n${diff}\n\`\`\``,
          ]
            .filter(Boolean)
            .join('\n\n')
        : `预拉取 PR 失败（${prefetchedPr.error ?? '未知原因'}）。如果是因为 PR 超过 GitHub 20,000 行 diff 接口限制，可以直接在本地仓库只读执行 \`git fetch origin pull/<PR号>/head\` 并按文件用 \`git diff -- <文件路径>\` 查看变更，无需切换分支。`,
      `请结合上述 PR Diff 与本地仓库上下文代码，仔细检查：逻辑 Bug、边界条件、安全隐患、并发/幂等性、破坏性变更。`,
      coverageGap || carriedUnresolvedFiles.length > 0
        ? `请明确在 reviewed_files 中列出你实际逐文件审查过的路径（仅预载不等于已审查）；在所有核心变更文件与上一轮遗留文件全部核对前，不得给出 approve_ready。`
        : '',
      `审核完成后，**仅输出严格 JSON 对象**：`,
      `{`,
      `  "verdict": "approve_ready" | "changes_requested" | "needs_human",`,
      `  "summary": "简明扼要的审核结论（1-3句话）",`,
      `  "issues": ["仅在 changes_requested 时列出具体文件、行号/符号与修改建议"],`,
      `  "reviewed_files": ["本次已实际审查的文件路径列表（仅填已核对过的文件）"],`,
      `  "slack_reply": "仅在 changes_requested 时填写发给 PR 作者的精炼中文回复：只写编号问题点 + 文件行号 + 简明复现步骤/预期差异；不要写客套话（如谢谢/改好再复审），不要写审核过程或免责声明（如已拉到本地/用最小样本复现/未跑完整测试等）"`,
      `}`,
      `注意：不要在本步骤直接调用 Slack 发送消息（由工作台在对话框弹出确认卡片，经用户一键确认后再通过 Slack MCP 发送）。`,
    ]
      .filter(Boolean)
      .join('\n\n');

    let threadId = existingThreadId ?? null;
    if (!threadId) {
      const started = await this.codexProvider.startThread({
        cwd,
        modelId,
        permissionMode: 'local_analysis',
        approvalMode: 'auto',
      });
      threadId = started.threadId;
      if (reviewSessionId) this.sessionService?.bindReviewThread(reviewSessionId, threadId);
    }

    const turnRes = await this.codexProvider.sendTurn({
      threadId,
      cwd,
      text: prompt,
      modelId,
      effort,
      permissionMode: 'local_analysis',
      approvalMode: 'auto',
      skills: prSkill ? [prSkill] : undefined,
      timeoutMs: 180_000,
      resetTimeoutOnProgress: true,
      autoApproveServerRequests: (req) => isSafeReadOnlyReviewApproval(req),
      onDelta,
    });
    const replyText = turnRes.replyText;

    const parsed = extractJsonFromModelReply<Partial<AutomatedPrReviewResult>>(replyText);
    const modelReviewedFiles = Array.isArray(parsed?.reviewed_files)
      ? parsed!.reviewed_files.map(String).filter(Boolean)
      : null;

    const coverage = evaluatePrReviewCoverage({
      verdict:
        parsed?.verdict === 'approve_ready' || parsed?.verdict === 'changes_requested' || parsed?.verdict === 'needs_human'
          ? parsed.verdict
          : 'needs_human',
      summary: parsed?.summary ? String(parsed.summary) : replyText.slice(0, 400) || '未能解析出结构化 PR Review 结论',
      preloadedFiles: includedFiles,
      omittedFiles,
      carriedUnresolvedFiles,
      modelReviewedFiles,
      coverageGap,
      baselineChanged,
      currentDiffMissing: !prefetchedPr.ok || !prefetchedPr.diff.trim(),
      headShaValid: isValidGitSha(prefetchedPr.headSha),
    });

    return {
      threadId,
      result: {
        verdict: coverage.verdict,
        summary: coverage.summary,
        issues: Array.isArray(parsed?.issues) ? parsed!.issues.map(String) : [],
        slack_reply: String(parsed?.slack_reply ?? ''),
        head_sha: isValidGitSha(prefetchedPr.headSha) ? prefetchedPr.headSha : null,
        base_sha: isValidGitSha(prefetchedPr.baseSha) ? prefetchedPr.baseSha : null,
        diff_mode: diffMode,
        preloaded_files: coverage.preloadedFiles,
        reviewed_files: coverage.reviewedFiles,
        omitted_files: coverage.unresolvedFiles,
        unresolved_files: coverage.unresolvedFiles,
        carried_unresolved_files: carriedUnresolvedFiles,
        skipped_low_signal_files: skippedLowSignalFiles,
        baseline_changed: baselineChanged,
      },
    };
  }

  /**
   * Reply to a Slack thread using the already-authenticated Slack MCP inside Codex App Server.
   */
  public async replyToSlackThreadViaMcp(params: {
    channel_id: string;
    thread_ts?: string | null;
    text: string;
  }): Promise<{ ok: boolean; error?: string }> {
    if (!this.codexProvider || this.codexProvider.getCapabilities().mode !== 'live') {
      return { ok: false, error: 'Codex App Server 未连接，无法通过 Slack MCP 回复' };
    }

    const { modelId } = this.resolveLiveCodexModel('slack_model_profile');
    const threadTs = (params.thread_ts ?? '').trim();
    const callArgs: Record<string, string> = {
      channel_id: params.channel_id,
      message: params.text,
    };
    if (threadTs) {
      callArgs.thread_ts = threadTs;
    }

    const prompt = [
      `用户已明确确认本次 Slack 发送。请直接执行一次工具调用：`,
      `await tools.mcp__slack__slack_send_message(${JSON.stringify(callArgs)})`,
      `约束（非常重要）：`,
      `1. **不要先查询 \`ALL_TOOLS\` 或列举工具**，直接在第 1 步调用 \`mcp__slack__slack_send_message\`（仅当该工具名不存在时再查找 Slack 发送工具）。`,
      `2. 调用参数必须严格如上，不要改写正文；发送成功后立即仅输出 JSON：{"ok": true}；如果失败，仅输出：{"ok": false, "error": "失败原因"}。`,
    ].join('\n\n');

    try {
      const turnRes = await this.codexProvider.sendTurn({
        ephemeral: true,
        cwd: process.cwd(),
        text: prompt,
        modelId,
        effort: 'low',
        permissionMode: 'local_analysis',
        approvalMode: 'ask',
        timeoutMs: 60_000,
        autoApproveServerRequests: (req) =>
          isSafeSlackMcpApproval(req, {
            allowWrite: true,
            expectedTarget: {
              channel_id: params.channel_id,
              thread_ts: threadTs || null,
              text: params.text,
            },
          }),
      });
      const parsed = extractJsonFromModelReply<{ ok?: boolean; error?: string }>(turnRes.replyText);
      if (parsed && parsed.ok === true) {
        return { ok: true };
      }
      return { ok: false, error: parsed?.error ?? '未能确认 Slack MCP 回复结果' };
    } catch (err) {
      return { ok: false, error: (err as Error).message };
    }
  }

  public async confirmSlackReplyDraft(params: {
    sessionId: string;
    eventId: string;
    text?: string;
    customSlackReplier?: (input: {
      channel_id: string;
      thread_ts?: string | null;
      text: string;
    }) => Promise<{ ok: boolean; error?: string }>;
  }): Promise<{ event: SessionEvent; ok: boolean; error?: string }> {
    if (!this.sessionService) {
      throw new Error('SessionService 未初始化，无法确认 Slack 回复草稿');
    }
    const found = this.sessionService.getSlackReplyDraftEvent(params.sessionId, params.eventId);
    if (!found) {
      throw new Error(`未找到 Slack 回复草稿：${params.eventId}`);
    }
    const { event, payload } = found;
    if (payload.status === 'sent') {
      return { event, ok: true };
    }
    if (payload.status === 'dismissed') {
      throw new Error('该回复卡片已取消，无法发送');
    }
    if (this.sendingDraftIds.has(params.eventId)) {
      throw new Error('该 Slack 回复正在发送中，请勿重复点击');
    }
    const finalText = (params.text !== undefined ? params.text : payload.text).trim();
    if (!finalText) {
      throw new Error('回复内容不能为空');
    }

    this.sendingDraftIds.add(params.eventId);
    try {
      const normalizedThreadTs = payload.thread_ts ?? null;
      const replyRes = params.customSlackReplier
        ? await params.customSlackReplier({
            channel_id: payload.channel_id,
            thread_ts: normalizedThreadTs,
            text: finalText,
          })
        : await this.replyToSlackThreadViaMcp({
            channel_id: payload.channel_id,
            thread_ts: normalizedThreadTs,
            text: finalText,
          });

      if (replyRes.ok) {
        const updated = this.sessionService.updateSlackReplyDraftEvent(params.sessionId, params.eventId, {
          text: finalText,
          status: 'sent',
          sent_at: nowUtcIso(),
          error: null,
        });
        const actionDesc = normalizedThreadTs ? '回复至原线程' : '发送至频道';
        this.cardService.addComment(
          payload.card_id,
          `✅ 已确认并通过 Slack MCP ${actionDesc}（#${payload.channel_id}）：\n\n${finalText}`,
          {
            actor_type: 'user',
            actor_name: '我',
            source: 'slack_reply_confirm',
            related_object: {
              pr_url: payload.pr_url,
              channel_id: payload.channel_id,
              thread_ts: normalizedThreadTs,
              draft_id: payload.draft_id,
            },
          }
        );
        return { event: updated, ok: true };
      }

      const errorMessage = replyRes.error ?? 'Slack MCP 回复失败';
      const updated = this.sessionService.updateSlackReplyDraftEvent(params.sessionId, params.eventId, {
        text: finalText,
        status: 'failed',
        error: errorMessage,
      });
      return { event: updated, ok: false, error: errorMessage };
    } finally {
      this.sendingDraftIds.delete(params.eventId);
    }
  }

  public dismissSlackReplyDraft(params: { sessionId: string; eventId: string }): SessionEvent {
    if (!this.sessionService) {
      throw new Error('SessionService 未初始化，无法取消 Slack 回复草稿');
    }
    const found = this.sessionService.getSlackReplyDraftEvent(params.sessionId, params.eventId);
    if (!found) {
      throw new Error(`未找到 Slack 回复草稿：${params.eventId}`);
    }
    if (found.payload.status === 'sent') {
      throw new Error('该回复已发送，无法取消');
    }
    return this.sessionService.updateSlackReplyDraftEvent(params.sessionId, params.eventId, {
      status: 'dismissed',
      error: null,
    });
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
      const links = extractAllUrls(seg, msg.permalink);
      const isPartialDone = PARTIAL_COMPLETION_REGEX.test(seg);
      const isUserDone =
        Boolean(msg.from_user) &&
        !USER_NOT_DONE_REGEX.test(seg) &&
        !isPartialDone &&
        USER_DONE_INTENT_REGEX.test(seg);
      const isUserWaiting = !isUserDone && Boolean(msg.from_user) && WAITING_FOR_OTHERS_REGEX.test(seg);
      const itemType: StructuredSlackSummaryItem['item_type'] =
        !msg.from_user && prUrl && PR_REVIEW_INTENT_REGEX.test(seg)
          ? 'pr_review'
          : isUserDone || (Boolean(msg.from_user) && isPartialDone)
            ? 'progress'
            : isUserWaiting || /(阻塞|卡住|blocked|报错|故障)/i.test(seg)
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
            : isUserDone
              ? ''
              : isUserWaiting
                ? '等待团队 Review / 回复后继续推进'
                : `确认并处理来自 ${msg.sender_name} 的事项`,
        priority: inferPriorityFromContent(seg, itemType),
        related_refs: refs,
        links,
        pr_url: prUrl,
        suggested_status: isUserDone ? 'done' : isUserWaiting ? 'blocked' : null,
        status_reason: isUserDone
          ? '用户在 Slack 回复已完成'
          : isUserWaiting
            ? '已提交 PR / 请求协作，等待他人 Review 或回复'
            : null,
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
        if (this.scanInFlight) return;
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
      last_failure_at:
        recentRuns.find((r) => r.status !== 'succeeded' && r.status !== 'running' && Boolean(r.finished_at))?.finished_at ?? null,
      queued_local_count: queuedLocal?.c ?? 0,
      checkpoints,
      recent_runs: recentRuns,
    };
  }

  private advanceCheckpoint(workspaceId: string, channelId: string, lastTs: string, scanRunId: string): void {
    const key = `${workspaceId}:${channelId}`;
    const existing = this.wbDb.db
      .prepare('SELECT last_ts FROM slack_checkpoints WHERE channel_key = ?')
      .get(key) as { last_ts: string } | undefined;
    const nextTs =
      existing && compareSlackTs(lastTs, existing.last_ts) <= 0 ? existing.last_ts : lastTs;
    this.wbDb.db
      .prepare(
        `INSERT INTO slack_checkpoints (channel_key, workspace_id, channel_id, last_ts, last_scan_run_id, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(channel_key) DO UPDATE SET
           last_ts = excluded.last_ts,
           last_scan_run_id = excluded.last_scan_run_id,
           updated_at = excluded.updated_at`
      )
      .run(key, workspaceId, channelId, nextTs, scanRunId, nowUtcIso());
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

function extractWorkspaceFromPermalink(permalink?: string | null): string | null {
  if (!permalink) return null;
  const m = permalink.match(/^https?:\/\/([a-zA-Z0-9-]+)\.slack\.com\//i);
  return m ? m[1] : null;
}

function execFileAsync(cmd: string, args: string[], cwd: string, timeoutMs = 25_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || String(err)).trim()));
        return;
      }
      resolve(stdout);
    });
  });
}

export interface DiffFileSection {
  path: string;
  content: string;
  chars: number;
  additions: number;
  deletions: number;
  lowSignal: boolean;
}

export interface PreparedReviewDiff {
  diff: string;
  coverageGap: string | null;
  fileManifest: string;
  includedFiles: string[];
  omittedFiles: string[];
  skippedLowSignalFiles: string[];
  totalFiles: number;
  totalChars: number;
}

const LOW_SIGNAL_DIFF_PATH_PATTERNS = [
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|go\.sum|composer\.lock|Gemfile\.lock|uv\.lock)$/i,
  /(?:^|\/)(?:dist|build|coverage|\.next|out|vendor)\//i,
  /\.(?:min\.js|min\.css|map|snap|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot|pdf|zip|gz)$/i,
];

export function isLowSignalDiffFile(filePath: string): boolean {
  return LOW_SIGNAL_DIFF_PATH_PATTERNS.some((re) => re.test(filePath.trim()));
}

export function parseUnifiedDiffByFile(raw: string): DiffFileSection[] {
  const normalized = raw.replace(/\r\n/g, '\n');
  if (!/^diff --git /m.test(normalized)) return [];
  const chunks = normalized.split(/(?=^diff --git )/m).filter((c) => c.startsWith('diff --git '));
  return chunks.map((chunk) => {
    const firstLine = chunk.split('\n', 1)[0] ?? '';
    const match = firstLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const filePath = (match?.[2] ?? match?.[1] ?? 'unknown').trim();
    let additions = 0;
    let deletions = 0;
    let isBinary = false;
    for (const line of chunk.split('\n')) {
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        isBinary = true;
      } else if (line.startsWith('+') && !line.startsWith('+++')) {
        additions++;
      } else if (line.startsWith('-') && !line.startsWith('---')) {
        deletions++;
      }
    }
    return {
      path: filePath,
      content: chunk,
      chars: chunk.length,
      additions,
      deletions,
      lowSignal: isBinary || isLowSignalDiffFile(filePath),
    };
  });
}

function buildReviewRelatedMeta(prUrl: string, reviewResult: AutomatedPrReviewResult): Record<string, unknown> {
  return {
    pr_url: prUrl,
    verdict: reviewResult.verdict,
    head_sha: reviewResult.head_sha ?? null,
    base_sha: reviewResult.base_sha ?? null,
    diff_mode: reviewResult.diff_mode ?? null,
    preloaded_files: reviewResult.preloaded_files ?? [],
    reviewed_files: reviewResult.reviewed_files ?? [],
    omitted_files: reviewResult.omitted_files ?? reviewResult.unresolved_files ?? [],
    unresolved_files: reviewResult.unresolved_files ?? reviewResult.omitted_files ?? [],
    carried_unresolved_files: reviewResult.carried_unresolved_files ?? [],
    skipped_low_signal_files: reviewResult.skipped_low_signal_files ?? [],
    baseline_changed: Boolean(reviewResult.baseline_changed),
  };
}

export function classifySlackScanError(err: unknown): SlackScanError {
  if (err instanceof SlackScanError) return err;
  const msg = err instanceof Error ? err.message : String(err ?? '未知错误');
  if (/rate.?limit|too many requests|429|ratelimited/i.test(msg)) {
    return new SlackScanError('rate_limited', msg, true);
  }
  if (/超时|timeout|timed out|etimedout|aborted/i.test(msg)) {
    return new SlackScanError('timeout', msg, true);
  }
  if (/502|503|504|econnrefused|econnreset|enotfound|network|unavailable|outage|断开|意外退出/i.test(msg)) {
    return new SlackScanError('outage', msg, true);
  }
  if (/malformed|invalid json|non-json|格式错误|解析失败/i.test(msg)) {
    return new SlackScanError('malformed', msg, false);
  }
  return new SlackScanError('unknown', msg, false);
}

export function parseSlackFetchPayload(replyText: string): SlackMcpFetchOutcome {
  const trimmed = String(replyText ?? '').trim();
  if (!trimmed) {
    throw new SlackScanError('malformed', 'Slack 扫描返回空内容（非合法 JSON），已拒绝视为空成功', false);
  }
  const parsed = extractJsonFromModelReply<unknown>(trimmed);
  if (parsed === null || parsed === undefined) {
    throw new SlackScanError(
      'malformed',
      `Slack 扫描返回非 JSON 或畸形结果：${trimmed.slice(0, 160)}`,
      false
    );
  }

  let rawMessages: unknown[] | null = null;
  let incompleteChannels: string[] = [];
  let hasMore = false;

  if (Array.isArray(parsed)) {
    rawMessages = parsed;
  } else if (typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.error === 'string' && obj.error.trim()) {
      throw classifySlackScanError(new Error(obj.error.trim()));
    }
    if (Array.isArray(obj.messages)) {
      rawMessages = obj.messages;
      hasMore = Boolean(obj.has_more || obj.truncated || obj.incomplete);
      if (Array.isArray(obj.incomplete_channels)) {
        incompleteChannels = obj.incomplete_channels.map(String).filter(Boolean);
      }
    }
  }

  if (!rawMessages) {
    throw new SlackScanError(
      'malformed',
      `Slack 扫描 JSON 顶层结构非法（需为数组或含 messages 数组的对象）`,
      false
    );
  }

  const validMessages: IncomingSlackMessage[] = [];
  let invalidItems = 0;
  for (const m of rawMessages) {
    if (
      m &&
      typeof m === 'object' &&
      typeof (m as IncomingSlackMessage).channel_id === 'string' &&
      (m as IncomingSlackMessage).channel_id.trim() &&
      typeof (m as IncomingSlackMessage).message_ts === 'string' &&
      (m as IncomingSlackMessage).message_ts.trim() &&
      typeof (m as IncomingSlackMessage).text === 'string'
    ) {
      validMessages.push(m as IncomingSlackMessage);
    } else {
      invalidItems++;
    }
  }

  if (rawMessages.length > 0 && validMessages.length === 0) {
    throw new SlackScanError(
      'malformed',
      `Slack 扫描返回 ${invalidItems} 条缺少必要字段（channel_id/message_ts/text）的畸形记录`,
      false
    );
  }

  if (hasMore && incompleteChannels.length === 0) {
    incompleteChannels = Array.from(
      new Set(validMessages.map((m) => `${m.workspace_id || 'default'}:${m.channel_id}`))
    );
    if (incompleteChannels.length === 0) {
      incompleteChannels = ['*'];
    }
  }

  return {
    status: hasMore || incompleteChannels.length > 0 ? 'incomplete' : 'ok',
    messages: validMessages,
    incomplete_channels: incompleteChannels,
    warning:
      hasMore || incompleteChannels.length > 0
        ? `分页未完整完成，已冻结受影响频道游标：${incompleteChannels.join(', ')}`
        : undefined,
  };
}

function formatReviewAuditMeta(result: AutomatedPrReviewResult): string {
  const parts: string[] = [];
  if (result.head_sha) {
    const modeLabel = result.diff_mode === 'incremental' ? '增量' : result.diff_mode === 'partial' ? '部分' : '全量';
    const basePart = result.base_sha ? ` / Base \`${result.base_sha.slice(0, 7)}\`` : '';
    const baselineTag = result.baseline_changed ? ' · 基准变更回退全量' : '';
    parts.push(`提交 SHA：\`${result.head_sha.slice(0, 7)}\`${basePart}（${modeLabel}${baselineTag}）`);
  }
  const preloadedCount = result.preloaded_files?.length ?? 0;
  const reviewedCount = result.reviewed_files?.length ?? 0;
  const unresolvedList = result.unresolved_files ?? result.omitted_files ?? [];
  const unresolvedCount = unresolvedList.length;
  const skippedCount = result.skipped_low_signal_files?.length ?? 0;
  if (preloadedCount > 0 || reviewedCount > 0 || unresolvedCount > 0 || skippedCount > 0) {
    const cov: string[] = [];
    if (preloadedCount > 0) cov.push(`预载 ${preloadedCount} 个`);
    cov.push(`已审 ${reviewedCount} 个`);
    if (unresolvedCount > 0) cov.push(`未覆盖 ${unresolvedCount} 个（${unresolvedList.slice(0, 5).join(', ')}）`);
    if (skippedCount > 0) cov.push(`跳过低信号/锁文件 ${skippedCount} 个`);
    parts.push(`审查覆盖：${cov.join(' · ')}`);
  }
  return parts.join('\n');
}

export function prepareReviewDiff(
  raw: string | null,
  options?: { maxChars?: number; perFileMaxChars?: number }
): PreparedReviewDiff {
  if (raw === null) {
    return {
      diff: '',
      coverageGap: '未能获取 PR Diff',
      fileManifest: '',
      includedFiles: [],
      omittedFiles: [],
      skippedLowSignalFiles: [],
      totalFiles: 0,
      totalChars: 0,
    };
  }
  if (!raw.trim()) {
    return {
      diff: '',
      coverageGap: 'PR Diff 为空',
      fileManifest: '',
      includedFiles: [],
      omittedFiles: [],
      skippedLowSignalFiles: [],
      totalFiles: 0,
      totalChars: 0,
    };
  }

  const sections = parseUnifiedDiffByFile(raw);
  if (sections.length === 0) {
    // Fallback for plain/non-unified diff text
    const limit = options?.maxChars ?? 60_000;
    if (raw.length > limit) {
      return {
        diff: raw.slice(0, limit),
        coverageGap: `PR Diff 共 ${raw.length} 字符，仅预载前 ${limit} 字符`,
        fileManifest: '',
        includedFiles: [],
        omittedFiles: [],
        skippedLowSignalFiles: [],
        totalFiles: 0,
        totalChars: raw.length,
      };
    }
    return {
      diff: raw,
      coverageGap: null,
      fileManifest: '',
      includedFiles: [],
      omittedFiles: [],
      skippedLowSignalFiles: [],
      totalFiles: 0,
      totalChars: raw.length,
    };
  }

  const maxChars = options?.maxChars ?? 30_000;
  const perFileMaxChars = options?.perFileMaxChars ?? 12_000;
  const skippedLowSignalFiles: string[] = [];
  const coreSections: DiffFileSection[] = [];

  for (const s of sections) {
    if (s.lowSignal) {
      skippedLowSignalFiles.push(s.path);
    } else {
      coreSections.push(s);
    }
  }

  // Prioritize smaller/focused core files first so one massive generated/refactored file doesn't starve all others
  const prioritized = [...coreSections].sort((a, b) => a.chars - b.chars);
  const includedSet = new Set<string>();
  const omittedFiles: string[] = [];
  let usedChars = 0;

  for (const s of prioritized) {
    const allowedForFile = coreSections.length === 1 ? maxChars : perFileMaxChars;
    if (s.chars <= allowedForFile && usedChars + s.chars <= maxChars) {
      includedSet.add(s.path);
      usedChars += s.chars;
    } else {
      omittedFiles.push(s.path);
    }
  }

  // Preserve original PR file order in the assembled diff
  const includedSections = coreSections.filter((s) => includedSet.has(s.path));
  const includedFiles = includedSections.map((s) => s.path);
  const diff = includedSections.map((s) => s.content).join('\n');

  const manifestLines = sections.map((s) => {
    const status = s.lowSignal
      ? '已跳过（锁文件/生成文件/二进制）'
      : includedSet.has(s.path)
        ? '已预载'
        : '未预载（超出预算，需按需查看）';
    return `- ${s.path} (+${s.additions}/-${s.deletions}, ${s.chars} 字符) [${status}]`;
  });

  const coverageGap =
    omittedFiles.length > 0
      ? `PR 共 ${sections.length} 个变更文件（核心文件 ${coreSections.length} 个），受首轮 ${maxChars} 字符预算限制仅预载 ${includedFiles.length} 个文件，另有 ${omittedFiles.length} 个核心文件未预载（${omittedFiles.slice(0, 6).join(', ')}${omittedFiles.length > 6 ? ' 等' : ''}）`
      : null;

  return {
    diff,
    coverageGap,
    fileManifest: manifestLines.join('\n'),
    includedFiles,
    omittedFiles,
    skippedLowSignalFiles,
    totalFiles: sections.length,
    totalChars: raw.length,
  };
}

function compactPrMetaSummary(rawMeta: string): {
  metaText: string;
  headSha: string | null;
  baseSha: string | null;
} {
  try {
    const parsed = JSON.parse(rawMeta) as {
      title?: string;
      body?: string;
      author?: { login?: string; name?: string };
      baseRefName?: string;
      headRefName?: string;
      headRefOid?: string;
      baseRefOid?: string;
      state?: string;
      files?: Array<{ path?: string; additions?: number; deletions?: number }>;
    };
    const headSha = typeof parsed.headRefOid === 'string' && parsed.headRefOid ? parsed.headRefOid : null;
    const baseSha = typeof parsed.baseRefOid === 'string' && parsed.baseRefOid ? parsed.baseRefOid : null;
    const author = parsed.author?.login || parsed.author?.name || 'unknown';
    const filesCount = Array.isArray(parsed.files) ? parsed.files.length : 0;
    const bodySnippet = (parsed.body ?? '').trim().slice(0, 1200);
    const lines = [
      `- 标题：${parsed.title ?? '(无)'}`,
      `- 作者：${author} | 状态：${parsed.state ?? 'unknown'} | 变更文件数：${filesCount}`,
      `- 分支：${parsed.headRefName ?? '?'} -> ${parsed.baseRefName ?? '?'}`,
      headSha ? `- Head SHA：${headSha}${baseSha ? ` | Base SHA：${baseSha}` : ''}` : '',
      bodySnippet ? `- 说明：\n${bodySnippet}` : '',
    ].filter(Boolean);
    return { metaText: lines.join('\n'), headSha, baseSha };
  } catch {
    return { metaText: rawMeta.slice(0, 2000), headSha: null, baseSha: null };
  }
}

async function fetchPrContextViaHostCli(
  prUrl: string,
  cwd: string,
  previousState?: PrReviewHistoryState | null
): Promise<PrContextFetchResult> {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    return { ok: false, meta: '', diff: '', headSha: null, baseSha: null, isIncremental: false, error: 'test_mode' };
  }
  try {
    const safePrUrl = validateSafePrUrl(prUrl);
    const ghRepo = parseGithubOwnerRepo(safePrUrl);
    if (ghRepo) {
      const { owner, repo } = ghRepo;
      const metaRaw = await execFileAsync(
        'gh',
        ['pr', 'view', '--json', 'title,body,author,baseRefName,headRefName,headRefOid,baseRefOid,state,files', '--', safePrUrl],
        cwd
      );
      const { metaText, headSha, baseSha } = compactPrMetaSummary(metaRaw);
      const previousHeadSha = previousState?.head_sha ?? null;
      const previousBaseSha = previousState?.base_sha ?? null;
      const baselineChanged = Boolean(
        previousBaseSha &&
          baseSha &&
          isValidGitSha(previousBaseSha) &&
          isValidGitSha(baseSha) &&
          previousBaseSha !== baseSha
      );

      // On re-review, ONLY use incremental diff when base SHA is unchanged and both head SHAs are valid & different
      if (
        !baselineChanged &&
        isValidGitSha(previousHeadSha) &&
        isValidGitSha(headSha) &&
        previousHeadSha !== headSha
      ) {
        try {
          const incDiff = await execFileAsync(
            'gh',
            ['api', '-H', 'Accept: application/vnd.github.v3.diff', `repos/${owner}/${repo}/compare/${previousHeadSha}...${headSha}`],
            cwd
          );
          if (incDiff.trim()) {
            return {
              ok: true,
              meta: metaText,
              diff: incDiff,
              headSha,
              baseSha,
              isIncremental: true,
              baselineChanged: false,
            };
          }
        } catch {
          // Fall back to full PR diff if compare fails (e.g. force-push rewrote old SHA)
        }
      }

      const diffRaw = await execFileAsync('gh', ['pr', 'diff', '--', safePrUrl], cwd);
      return {
        ok: true,
        meta: metaText,
        diff: diffRaw,
        headSha,
        baseSha,
        isIncremental: false,
        baselineChanged,
      };
    }
    if (/\/-\/merge_requests\/\d+/i.test(safePrUrl)) {
      const [metaRaw, diffRaw] = await Promise.all([
        execFileAsync('glab', ['mr', 'view', safePrUrl], cwd),
        execFileAsync('glab', ['mr', 'diff', safePrUrl], cwd),
      ]);
      return {
        ok: true,
        meta: metaRaw.slice(0, 2000),
        diff: diffRaw,
        headSha: null,
        baseSha: null,
        isIncremental: false,
      };
    }
    return { ok: false, meta: '', diff: '', headSha: null, baseSha: null, isIncremental: false, error: 'unsupported_pr_url' };
  } catch (err) {
    return {
      ok: false,
      meta: '',
      diff: '',
      headSha: null,
      baseSha: null,
      isIncremental: false,
      error: (err as Error).message,
    };
  }
}

function extractJsonFromModelReply<T>(text: string): T | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    // Scan every '[' / '{' candidate forward with balanced bracket matching
    for (let startIdx = 0; startIdx < candidate.length; startIdx++) {
      const openChar = candidate[startIdx];
      if (openChar !== '[' && openChar !== '{') continue;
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
              break;
            }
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
const SHELL_CHAINING_REGEX = /(&|\|\||;|\||\$\(|\(|\)|`|>|<|\n|\r)/;
const DANGEROUS_CLI_FLAGS_REGEX =
  /(?:^|\s)(?:--output(?:=|\s|$)|-o(?:\s|$)|--no-index\b|--web\b|-w\b|--ext-diff\b|--textconv\b|--exec(?:=|\s|$)|-c(?:\s|$))/i;
const SAFE_PR_CLI_REGEX =
  /^(?:gh\s+pr\s+(?:view|diff|checks|status|list)\b|glab\s+mr\s+(?:view|diff|list)\b|git\s+(?:diff|log|show|status|rev-parse|branch\s+--show-current)\b)/i;

export function isSafeSlackMcpApproval(
  req: { method: string; params: Record<string, unknown> },
  options: {
    allowWrite: boolean;
    expectedTarget?: {
      channel_id: string;
      thread_ts?: string | null;
      text: string;
    };
  }
): boolean {
  const method = (req.method ?? '').toLowerCase();
  // Never auto-approve shell commands or local file changes inside Slack MCP turns
  if (method.includes('commandexecution') || method.includes('filechange') || method.includes('exec')) {
    return false;
  }
  const params = req.params ?? {};
  const server = String(params.server ?? params.serverName ?? '').toLowerCase();
  const meta =
    params._meta && typeof params._meta === 'object' ? (params._meta as Record<string, unknown>) : {};
  const tool = String(
    params.tool ?? params.toolName ?? params.name ?? meta.tool ?? meta.toolName ?? meta.tool_name ?? ''
  ).toLowerCase();
  const message = String(params.message ?? '').toLowerCase();
  const inspectText = [tool, message].filter(Boolean).join(' ');
  const isSlackMcp =
    (method.includes('mcp') || Boolean(server)) &&
    (server.includes('slack') || tool.includes('slack') || message.includes('slack'));
  if (!isSlackMcp || SLACK_FORBIDDEN_TOOL_REGEX.test(inspectText)) return false;
  if (options.allowWrite) {
    // P0 Security Fix: When expectedTarget is provided, FAIL CLOSED on missing arguments,
    // missing channel_id, missing thread_ts (when expected), or missing/mismatched body!
    if (options.expectedTarget) {
      if (SLACK_READ_TOOL_ALLOWLIST.test(inspectText) && !SLACK_WRITE_TOOL_ALLOWLIST.test(inspectText)) {
        return true;
      }
      const argObj =
        (params.arguments && typeof params.arguments === 'object'
          ? (params.arguments as Record<string, unknown>)
          : params.args && typeof params.args === 'object'
            ? (params.args as Record<string, unknown>)
            : params.input && typeof params.input === 'object'
              ? (params.input as Record<string, unknown>)
              : null) ?? null;
      if (!argObj) {
        return false;
      }
      const argChannel =
        typeof argObj.channel_id === 'string'
          ? argObj.channel_id.trim()
          : typeof argObj.channel === 'string'
            ? argObj.channel.trim()
            : '';
      const argThread = typeof argObj.thread_ts === 'string' ? argObj.thread_ts.trim() : '';
      const argBody =
        typeof argObj.message === 'string'
          ? argObj.message
          : typeof argObj.text === 'string'
            ? argObj.text
            : '';
      if (!argChannel || argChannel !== options.expectedTarget.channel_id) {
        return false;
      }
      const expectedThread = (options.expectedTarget.thread_ts ?? '').trim();
      if (expectedThread) {
        if (!argThread || argThread !== expectedThread) return false;
      } else if (argThread) {
        return false;
      }
      if (!argBody || argBody.trim() !== options.expectedTarget.text.trim()) {
        return false;
      }
      return SLACK_WRITE_TOOL_ALLOWLIST.test(inspectText) || (method === 'mcpserver/elicitation/request' && server.includes('slack'));
    }
    if (SLACK_WRITE_TOOL_ALLOWLIST.test(inspectText) || SLACK_READ_TOOL_ALLOWLIST.test(inspectText)) {
      return true;
    }
    return method === 'mcpserver/elicitation/request' && server.includes('slack');
  }
  if (!inspectText) return false;
  return SLACK_READ_TOOL_ALLOWLIST.test(inspectText) && !SLACK_WRITE_TOOL_ALLOWLIST.test(inspectText);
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
