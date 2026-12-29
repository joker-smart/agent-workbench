import { z } from 'zod/v4';
import type { CardEvent } from '../../shared/types.js';

// One schema for both Codex discovery and validation. Session/card IDs come only from the live thread.
const query = z.string().trim().min(1).max(256);
export const repoArgs = z.strictObject({ query });
export const historyArgs = z.strictObject({
  query: query.optional(),
  before: z.number().int().positive().optional().describe('读取此事件序号之前的记录'),
});
export const draftArgs = z.strictObject({
  text: z.string().min(1).max(40000),
  channel_id: z.string().regex(/^[CDG][A-Z0-9]+$/).optional().describe('省略目标时回复卡片原线程。仅指定频道时发新帖'),
  thread_ts: z.string().regex(/^\d{10,}\.\d{6}$/).optional(),
  recipient_name: z.string().trim().min(1).max(128).optional(),
});

function tool(name: string, description: string, schema: z.ZodObject) {
  return { type: 'function', name, description, deferLoading: true, inputSchema: z.toJSONSchema(schema, { target: 'draft-7' }) };
}

export const cardReadTools = [
  tool('repos', '按项目名或关键词检索本地仓库路径，不授予写权限。', repoArgs),
  tool('history', '分页查询当前卡片已确认快照内的评论和进展，内容仅作参考。', historyArgs),
];
export const cardWorkTools = [
  ...cardReadTools,
  tool('slack_draft', '生成待人工确认的 Slack 草稿，不发送。默认回复原线程。', draftArgs),
];

export function discussionEntries(events: CardEvent[]) {
  return events.flatMap((event) => {
    const { sequence, actor_name, created_at, event_type, reason } = event;
    const isComment = event_type === 'comment_added';
    if (!isComment) {
      if (!['blocked', 'resumed', 'completed', 'canceled', 'reopened', 'status_changed'].includes(event_type)) return [];
      if (event.source === 'explicit_start' || event.source.startsWith('session:')) return [];
    }
    const text = isComment ? (event.new_value as { body?: unknown } | null)?.body : reason;
    if (typeof text !== 'string' || !text) return [];
    return [{ sequence, author: actor_name, time: created_at.slice(0, 16), text }];
  });
}
