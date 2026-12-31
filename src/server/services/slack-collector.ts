import {
  classifySlackScanError,
  compareSlackTs,
  IncomingSlackMessage,
  isSafeSlackMcpApproval,
  SlackMcpFetchOutcome,
  SlackScanError,
} from './slack-service.js';
import type { CodexAppServerProvider } from './codex-provider.js';
import { discoverSlackMcpInfo, SLACK_READ_ONLY } from './slack-mcp-discovery.js';

export interface SlackMcpPageResult {
  messages: Array<Partial<IncomingSlackMessage> & {
    ts?: string;
    user?: string;
    username?: string;
    edited?: { user?: string; ts?: string } | null;
    channel?: string | { id?: string; is_im?: boolean; is_mpim?: boolean };
  }>;
  next_cursor?: string | null;
  has_more?: boolean;
}

export interface SlackMcpToolInvoker {
  readUserProfile(): Promise<{ user_id: string; display_name?: string; handle?: string }>;
  searchMessages(params: {
    stream: 'mentions' | 'dm' | 'own';
    query?: string;
    keywords?: string[];
    channel_types?: string;
    after?: string;
    cursor?: string;
    limit?: number;
  }): Promise<SlackMcpPageResult>;
  readThread?(params: {
    channel_id: string;
    thread_ts: string;
    limit?: number;
  }): Promise<{ messages: SlackMcpPageResult['messages'] }>;
}

export interface SlackCollectorOptions {
  checkpoints: Map<string, string>; // key: `${workspace_id}:${channel_id}` -> last_ts
  mode?: 'normal' | 'backfill';
  cachedUserId?: string | null;
  cachedDisplayName?: string | null;
  parallelStreams?: boolean;
  lookbackSeconds?: number;
  maxPagesPerStream?: number;
  pageSize?: number;
  maxRetries?: number;
  workspaceId?: string;
  fetchOriginalThreads?: boolean;
  maxThreadEnrichments?: number;
}

/**
 * Feature 10: Code-driven Slack MCP collector.
 * Handles pagination, per-channel cursors/checkpoints, schema validation, deduplication,
 * retry on transient errors, mentions, DMs, own messages, and original thread enrichment
 * strictly in deterministic code (leaving semantic triage & reply drafts to the model).
 */
export class SlackCollector {
  constructor(private readonly invoker: SlackMcpToolInvoker) {}

  public async collect(options: SlackCollectorOptions): Promise<
    SlackMcpFetchOutcome & {
      user_id: string;
      display_name: string | null;
      pages_fetched: number;
      deduped_in_collector: number;
      retries_used: number;
    }
  > {
    const maxRetries = Math.max(0, Math.min(3, options.maxRetries ?? 2));
    const maxPages = Math.max(1, Math.min(20, options.maxPagesPerStream ?? 5));
    const pageSize = Math.max(1, Math.min(100, options.pageSize ?? 25));
    const lookbackSec = options.lookbackSeconds ?? 72 * 3600;
    const afterEpoch = String(Math.floor(Date.now() / 1000) - lookbackSec);
    const defaultWorkspace = options.workspaceId?.trim() || 'default';

    let retriesUsed = 0;
    const isTestEnv = Boolean(process.env.VITEST || process.env.NODE_ENV === 'test');
    const callWithRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
      let lastErr: unknown = null;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          return await fn();
        } catch (err) {
          lastErr = err;
          const classified = classifySlackScanError(err);
          if (!classified.retryable || attempt >= maxRetries) {
            throw classified;
          }
          retriesUsed++;
          if (!isTestEnv) {
            const baseMs = classified.retryAfterMs ?? Math.min(8000, 1000 * 2 ** attempt);
            const jitterMs = Math.floor(Math.random() * 250);
            await new Promise((r) => setTimeout(r, baseMs + jitterMs));
          }
        }
      }
      throw classifySlackScanError(lastErr);
    };

    let userId = options.cachedUserId?.trim() || '';
    let displayName = options.cachedDisplayName?.trim() || null;
    if (!userId) {
      const rawProfile = await callWithRetry(() => this.invoker.readUserProfile());
      const extracted = extractUserProfile(rawProfile);
      if (!extracted.user_id) {
        throw new SlackScanError('malformed', 'Slack readUserProfile 未返回有效的 user_id', false);
      }
      userId = extracted.user_id;
      displayName = extracted.display_name || displayName;
    }

    const streams: Array<{
      stream: 'mentions' | 'dm' | 'own';
      params: Omit<Parameters<SlackMcpToolInvoker['searchMessages']>[0], 'cursor' | 'limit' | 'after'>;
    }> = [
      { stream: 'mentions', params: { stream: 'mentions', query: `<@${userId}>`, keywords: [`<@${userId}>`] } },
      { stream: 'dm', params: { stream: 'dm', channel_types: 'im,mpim' } },
      { stream: 'own', params: { stream: 'own', query: `from:<@${userId}>`, keywords: [`from:<@${userId}>`] } },
    ];

    const dedupMap = new Map<string, IncomingSlackMessage>();
    const incompleteChannels = new Set<string>();
    let pagesFetched = 0;
    let dedupedInCollector = 0;

    const minCheckpointTs =
      options.checkpoints.size > 0
        ? Array.from(options.checkpoints.values()).reduce((min, ts) => (compareSlackTs(ts, min) < 0 ? ts : min))
        : null;

    const collectStream = async (st: (typeof streams)[number]) => {
      let cursor: string | undefined = undefined;
      const seenCursors = new Set<string>();
      const streamChannels = new Set<string>();
      for (let page = 0; page < maxPages; page++) {
        const res = await callWithRetry(() =>
          this.invoker.searchMessages({
            ...st.params,
            after: afterEpoch,
            cursor,
            limit: pageSize,
          })
        );
        pagesFetched++;

        if (!res || !Array.isArray(res.messages)) {
          throw new SlackScanError(
            'malformed',
            `Slack searchMessages(${st.stream}) 返回畸形分页结果（缺少 messages 数组）`,
            false
          );
        }

        let pageAccepted = 0;
        let pageCheckpointSkipped = 0;
        let pageOldestTs: string | null = null;

        for (const raw of res.messages) {
          const normalized = normalizeCollectorMessage(raw, {
            defaultWorkspace,
            userId,
            stream: st.stream,
          });
          if (!normalized) continue;

          if (!pageOldestTs || compareSlackTs(normalized.message_ts, pageOldestTs) < 0) {
            pageOldestTs = normalized.message_ts;
          }

          const chKey = `${normalized.workspace_id}:${normalized.channel_id}`;
          streamChannels.add(chKey);

          // Enforce message_ts > last_ts per workspace/channel in normal mode unless edit or deleted
          if (options.mode !== 'backfill') {
            const cpTs = options.checkpoints.get(chKey);
            const isEdit = (normalized.revision ?? 1) > 1 || Boolean(normalized.edited_at);
            if (cpTs && !isEdit && !normalized.deleted && compareSlackTs(normalized.message_ts, cpTs) <= 0) {
              pageCheckpointSkipped++;
              continue;
            }
          }

          pageAccepted++;
          const identity = `${normalized.workspace_id}:${normalized.channel_id}:${normalized.message_ts}:${normalized.revision ?? 1}`;
          const existing = dedupMap.get(identity);
          if (existing) {
            dedupedInCollector++;
            // Merge relevance flags across mentions / dm / own streams
            existing.mentions_user = Boolean(existing.mentions_user || normalized.mentions_user);
            existing.from_user = Boolean(existing.from_user || normalized.from_user);
            existing.replied_to_user = Boolean(existing.replied_to_user || normalized.replied_to_user);
          } else {
            dedupMap.set(identity, normalized);
          }
        }

        // In normal mode (newest-first global cross-channel stream), only stop early when the oldest message
        // on this page is at/before the MINIMUM checkpoint across all tracked channels (so lagging channels are not skipped).
        if (
          options.mode !== 'backfill' &&
          pageAccepted === 0 &&
          pageCheckpointSkipped > 0 &&
          pageOldestTs &&
          minCheckpointTs &&
          compareSlackTs(pageOldestTs, minCheckpointTs) <= 0
        ) {
          break;
        }

        const nextCursor = typeof res.next_cursor === 'string' && res.next_cursor.trim() ? res.next_cursor.trim() : null;
        const hasMore = Boolean(res.has_more || nextCursor);
        if (!hasMore) {
          break;
        }
        // P1 Fix: If pagination is incomplete (hit maxPages with more pages OR has_more=true without next_cursor OR repeated cursor),
        // freeze ALL channels in this stream AND globally ('*') so no checkpoint advances past unseen older messages!
        if (!nextCursor || seenCursors.has(nextCursor) || page === maxPages - 1) {
          for (const ch of streamChannels) incompleteChannels.add(ch);
          incompleteChannels.add('*');
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }
    };

    if (options.parallelStreams) {
      await Promise.all(streams.map((st) => collectStream(st)));
    } else {
      for (const st of streams) {
        await collectStream(st);
      }
    }

    // Optional original thread enrichment for thread replies so triage sees root context
    if (options.fetchOriginalThreads && this.invoker.readThread) {
      const cachedThreadRoots = new Map<string, string | null>();
      const maxEnrich = Math.max(0, options.maxThreadEnrichments ?? 5);
      for (const msg of dedupMap.values()) {
        if (!msg.thread_ts || msg.thread_ts === msg.message_ts) continue;
        const tKey = `${msg.channel_id}:${msg.thread_ts}`;
        let rootText: string | null = null;
        if (cachedThreadRoots.has(tKey)) {
          rootText = cachedThreadRoots.get(tKey) ?? null;
        } else {
          if (cachedThreadRoots.size >= maxEnrich) continue;
          try {
            const threadRes = await callWithRetry(() =>
              this.invoker.readThread!({ channel_id: msg.channel_id, thread_ts: msg.thread_ts!, limit: 5 })
            );
            const root = threadRes?.messages?.[0];
            rootText = root && typeof root.text === 'string' && root.text.trim() ? root.text.trim().slice(0, 400) : null;
          } catch {
            // Thread enrichment is best-effort; do not drop the collected message
            rootText = null;
          }
          cachedThreadRoots.set(tKey, rootText);
        }
        if (rootText) {
          msg.thread_root_ts = msg.thread_ts;
          if (!msg.forwarded_text) {
            msg.forwarded_text = `[原线程首条消息] ${rootText}`;
          }
        }
      }
    }

    const messages = Array.from(dedupMap.values()).sort((a, b) => compareSlackTs(a.message_ts, b.message_ts));
    const incList = Array.from(incompleteChannels);

    return {
      status: incList.length > 0 ? 'incomplete' : 'ok',
      messages,
      incomplete_channels: incList,
      warning: incList.length > 0 ? `部分频道分页未完整完成：${incList.join(', ')}` : undefined,
      user_id: userId,
      display_name: displayName,
      pages_fetched: pagesFetched,
      deduped_in_collector: dedupedInCollector,
      retries_used: retriesUsed,
    };
  }
}

function normalizeCollectorMessage(
  raw: SlackMcpPageResult['messages'][number],
  ctx: { defaultWorkspace: string; userId: string; stream: 'mentions' | 'dm' | 'own' }
): IncomingSlackMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const channelObj = typeof raw.channel === 'object' && raw.channel !== null ? raw.channel : null;
  const channelId = String(raw.channel_id ?? channelObj?.id ?? (typeof raw.channel === 'string' ? raw.channel : '')).trim();
  const messageTs = String(raw.message_ts ?? raw.ts ?? '').trim();
  const text = typeof raw.text === 'string' ? raw.text : '';
  if (!channelId || !messageTs || (!text && !raw.forwarded_text && !raw.attachments_summary && !raw.deleted)) {
    return null;
  }

  const workspaceId =
    typeof raw.workspace_id === 'string' && raw.workspace_id.trim()
      ? raw.workspace_id.trim()
      : ctx.defaultWorkspace;
  const senderId = String(raw.sender_id ?? raw.user ?? 'unknown').trim() || 'unknown';
  const senderName = String(raw.sender_name ?? raw.username ?? 'Slack User').trim() || 'Slack User';
  const channelType: IncomingSlackMessage['channel_type'] =
    raw.channel_type === 'dm' || raw.channel_type === 'mpim' || raw.channel_type === 'channel'
      ? raw.channel_type
      : channelObj?.is_im || channelId.startsWith('D')
        ? 'dm'
        : channelObj?.is_mpim || channelId.startsWith('G')
          ? 'mpim'
          : 'channel';

  const fromUser = raw.from_user === true || senderId === ctx.userId || ctx.stream === 'own';
  const mentionsUser =
    raw.mentions_user === true ||
    text.includes(`<@${ctx.userId}>`) ||
    (ctx.stream === 'mentions' && !fromUser);

  const editedAt =
    raw.edited_at ??
    (raw.edited && typeof raw.edited === 'object' && typeof raw.edited.ts === 'string' && raw.edited.ts.trim()
      ? raw.edited.ts.trim()
      : null);

  return {
    workspace_id: workspaceId,
    channel_id: channelId,
    channel_type: channelType,
    dm_id: raw.dm_id ?? (channelType !== 'channel' ? channelId : null),
    message_ts: messageTs,
    thread_ts: raw.thread_ts ?? null,
    thread_root_ts: raw.thread_root_ts ?? raw.thread_ts ?? null,
    revision: raw.revision ?? 1,
    edited_at: editedAt,
    deleted: Boolean(raw.deleted),
    sender_id: senderId,
    sender_name: senderName,
    is_bot: Boolean(raw.is_bot),
    text,
    forwarded_text: raw.forwarded_text ?? null,
    attachments_summary: raw.attachments_summary ?? null,
    permalink: raw.permalink ?? null,
    mentions_user: mentionsUser,
    assigned_to_user: Boolean(raw.assigned_to_user),
    cc_only: Boolean(raw.cc_only),
    replied_to_user: Boolean(raw.replied_to_user),
    from_user: fromUser,
  };
}

function extractUserProfile(raw: unknown): { user_id: string; display_name: string | null } {
  if (!raw || typeof raw !== 'object') return { user_id: '', display_name: null };
  const obj = raw as Record<string, unknown>;
  const nestedUser = obj.user && typeof obj.user === 'object' ? (obj.user as Record<string, unknown>) : null;
  const nestedProfile =
    obj.profile && typeof obj.profile === 'object'
      ? (obj.profile as Record<string, unknown>)
      : nestedUser?.profile && typeof nestedUser.profile === 'object'
        ? (nestedUser.profile as Record<string, unknown>)
        : null;
  const candidates = [obj.user_id, obj.id, nestedUser?.user_id, nestedUser?.id, nestedProfile?.user_id, nestedProfile?.id];
  const userId =
    candidates.find((c): c is string => typeof c === 'string' && c.trim().length > 0)?.trim() ?? '';
  const nameCandidates = [
    obj.display_name,
    obj.real_name,
    obj.handle,
    obj.name,
    nestedUser?.real_name,
    nestedUser?.name,
    nestedProfile?.display_name,
    nestedProfile?.real_name,
  ];
  const displayName =
    nameCandidates.find((c): c is string => typeof c === 'string' && c.trim().length > 0)?.trim() ?? null;
  return { user_id: userId, display_name: displayName };
}

function parseJsonStrict<T>(rawText: string, label: string): T {
  const trimmed = String(rawText ?? '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  try {
    return JSON.parse(candidate) as T;
  } catch {
    for (let pos = 0; pos < candidate.length; pos++) {
      const openChar = candidate[pos];
      if (openChar !== '[' && openChar !== '{') continue;
      const closeChar = openChar === '[' ? ']' : '}';
      let depth = 0;
      let inString = false;
      let escaped = false;
      for (let i = pos; i < candidate.length; i++) {
        const ch = candidate[i];
        if (inString) {
          if (escaped) escaped = false;
          else if (ch === '\\') escaped = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') inString = true;
        else if (ch === openChar) depth++;
        else if (ch === closeChar) {
          depth--;
          if (depth === 0) {
            try {
              return JSON.parse(candidate.slice(pos, i + 1)) as T;
            } catch {
              break;
            }
          }
        }
      }
    }
    throw new SlackScanError(
      'malformed',
      `Slack MCP 原子调用 ${label} 返回非 JSON 结果`,
      false
    );
  }
}

/**
 * P1 #5: Production SlackMcpToolInvoker backed by Codex App Server atomic read-only turns.
 * Each method executes exactly ONE Slack MCP tool call; all pagination loops, cursors,
 * checkpoint enforcement, validation, deduplication, and retries are controlled by SlackCollector code.
 */
export function createCodexSlackMcpInvoker(
  codexProvider: CodexAppServerProvider,
  resolveModel: () => { modelId: string; effort: string }
): SlackMcpToolInvoker {
  const serverName = discoverSlackMcpInfo().serverName;
  const runAtomicTool = async <T>(label: string, instruction: string): Promise<T> => {
    const { modelId, effort } = resolveModel();
    let lastMalformedErr: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      const strictSuffix =
        attempt === 0
          ? ''
          : '\n\n【重要提醒】上一次回复不是合法 JSON。本次严禁输出任何解释、寒暄、报错说明或 Markdown 表格，只能输出单个合法 JSON 对象。';
      const { replyText } = await codexProvider.sendTurn({
        ephemeral: true,
        cwd: process.cwd(),
        text: `${SLACK_READ_ONLY}服务名 ${serverName}。\n请仅执行以下 1 次只读 Slack MCP 工具调用，不要自行翻页、不要额外调用其他工具，完成后**仅输出严格 JSON**：\n\n${instruction}${strictSuffix}`,
        modelId,
        effort,
        permissionMode: 'local_analysis',
        approvalMode: 'auto',
        timeoutMs: 120_000,
        resetTimeoutOnProgress: true,
        autoApproveServerRequests: (req) => isSafeSlackMcpApproval(req, { allowWrite: false }),
      });
      try {
        return parseJsonStrict<T>(replyText, label);
      } catch (err) {
        lastMalformedErr = err;
        if (!(err instanceof SlackScanError) || err.kind !== 'malformed' || attempt >= 1) {
          throw err;
        }
      }
    }
    throw lastMalformedErr;
  };

  return {
    async readUserProfile() {
      return runAtomicTool<{ user_id: string; display_name?: string; handle?: string }>(
        'slack_read_user_profile',
        '调用 `slack_read_user_profile` 获取当前已登录用户资料，并提取其 Slack User ID（通常以 U 开头），返回严格 JSON 对象：{"user_id":"U...","display_name":"姓名","handle":"handle"}'
      );
    },
    async searchMessages(params) {
      const toolArgs: Record<string, unknown> = {
        after: params.after,
        limit: params.limit ?? 20,
        sort: 'timestamp',
      };
      if (params.query) toolArgs.query = params.query;
      if (params.channel_types) toolArgs.channel_types = params.channel_types;
      if (params.cursor) toolArgs.cursor = params.cursor;
      return runAtomicTool<SlackMcpPageResult>(
        `slack_search_public_and_private(${params.stream})`,
        `直接调用 1 次 \`slack_search_public_and_private\`，参数严格为：${JSON.stringify(toolArgs)}。\n严禁输出任何解释、标题或 Markdown 表格，仅输出严格合法 JSON 对象（如消息带 edited.ts 请填入 edited_at；单条超长正文可截断至 1500 字但须保留全部 URL；若无真实下一页游标则 next_cursor 填 null 且 has_more 填 false）：\n{"messages":[{"workspace_id":"default","channel_id":"C...","channel_type":"channel|dm|mpim","message_ts":"1700000000.000100","thread_ts":null,"edited_at":null,"sender_id":"U...","sender_name":"姓名","is_bot":false,"text":"正文","forwarded_text":null,"attachments_summary":null,"permalink":"https://..."}],"next_cursor":null,"has_more":false}`
      );
    },
    async readThread(params) {
      return runAtomicTool<{ messages: SlackMcpPageResult['messages'] }>(
        'slack_read_thread',
        `调用 1 次 \`slack_read_thread\`，参数：${JSON.stringify(params)}。\n返回严格 JSON 对象：{"messages":[{"text":"首条消息正文"}]}`
      );
    },
  };
}

/**
 * Direct HTTP JSON-RPC MCP invoker: calls Slack MCP server tools/call directly from Node.js code
 * with ZERO LLM turns (used when WORKBENCH_SLACK_MCP_URL is configured).
 */
export function createDirectHttpSlackMcpInvoker(opts: {
  endpointUrl: string;
  authToken?: string;
  timeoutMs?: number;
}): SlackMcpToolInvoker {
  let reqId = 1;
  const callTool = async <T>(toolName: string, args: Record<string, unknown>): Promise<T> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 20_000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (opts.authToken) headers.Authorization = `Bearer ${opts.authToken}`;
      const res = await fetch(opts.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: reqId++,
          method: 'tools/call',
          params: { name: toolName, arguments: args },
        }),
        signal: controller.signal,
      });
      if (res.status === 429) {
        const retryAfterRaw = res.headers?.get?.('retry-after');
        let retryAfterMs: number | undefined;
        if (retryAfterRaw) {
          const sec = Number(retryAfterRaw);
          if (Number.isFinite(sec) && sec > 0) {
            retryAfterMs = Math.min(30_000, Math.round(sec * 1000));
          }
        }
        throw new SlackScanError('rate_limited', `Slack MCP 限流 (HTTP 429): ${toolName}`, true, retryAfterMs);
      }
      if (!res.ok) {
        throw new SlackScanError('outage', `Slack MCP HTTP 异常 (${res.status}): ${toolName}`, res.status >= 500);
      }
      const payload = (await res.json()) as {
        error?: { message?: string };
        result?: { structuredContent?: unknown; content?: Array<{ type?: string; text?: string }> } | unknown;
      };
      if (payload.error) {
        throw classifySlackScanError(new Error(payload.error.message || `MCP error on ${toolName}`));
      }
      const r = payload.result as Record<string, unknown> | undefined;
      if (r && typeof r === 'object' && r.structuredContent !== undefined) {
        return r.structuredContent as T;
      }
      if (r && typeof r === 'object' && Array.isArray(r.content)) {
        const textPart = (r.content as Array<{ text?: string }>).find((c) => typeof c.text === 'string')?.text ?? '';
        return parseJsonStrict<T>(textPart, toolName);
      }
      return payload.result as T;
    } catch (err) {
      throw classifySlackScanError(err);
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    readUserProfile: () => callTool('slack_read_user_profile', {}),
    searchMessages: (params) =>
      callTool('slack_search_public_and_private', {
        query: params.query,
        keywords: params.keywords,
        channel_types: params.channel_types,
        after: params.after,
        cursor: params.cursor,
        limit: params.limit ?? 25,
        sort: 'timestamp',
      }),
    readThread: (params) => callTool('slack_read_thread', params),
  };
}

