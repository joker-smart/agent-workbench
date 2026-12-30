import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { assertPathInsideAllowedRoots, PathSecurityError } from '../src/server/config.js';
import {
  buildCardContextForTriage,
  isLowSignalDiffFile,
  isSafeReadOnlyReviewApproval,
  parseUnifiedDiffByFile,
  prepareReviewDiff,
  isSafeSlackMcpApproval,
} from '../src/server/services/slack-service.js';
import { buildSlackMcpInstructionBlock } from '../src/server/services/slack-mcp-discovery.js';
import type { SlackReplyDraftPayload } from '../src/shared/types.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createTestEnv(overrides?: { webhookSecret?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sec-test-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: overrides?.webhookSecret ?? 'test-webhook-secret-xyz',
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Slack Ingestion, Redaction, Profile Isolation & Security (Sec 6, 11, 19, 20 #1, #12-#16)', () => {
  it('marks missing, empty and truncated review diffs as incomplete, filters lockfiles, and budgets per file', () => {
    expect(prepareReviewDiff(null).coverageGap).toBeTruthy();
    expect(prepareReviewDiff('  ').coverageGap).toBeTruthy();
    expect(prepareReviewDiff('d'.repeat(60000)).coverageGap).toBeNull();
    const large = prepareReviewDiff('d'.repeat(60001));
    expect(large.diff).toHaveLength(60000);
    expect(large.coverageGap).toContain('60001');

    expect(isLowSignalDiffFile('package-lock.json')).toBe(true);
    expect(isLowSignalDiffFile('dist/assets/index.min.js')).toBe(true);
    expect(isLowSignalDiffFile('src/server/services/slack-service.ts')).toBe(false);

    const smallCore = `diff --git a/src/app.ts b/src/app.ts\n--- a/src/app.ts\n+++ b/src/app.ts\n@@ -1,2 +1,3 @@\n+export const ok = true;\n`;
    const hugeLock = `diff --git a/package-lock.json b/package-lock.json\n--- a/package-lock.json\n+++ b/package-lock.json\n@@ -1,1 +1,100 @@\n+${'x'.repeat(50000)}\n`;
    const hugeCore = `diff --git a/src/big.ts b/src/big.ts\n--- a/src/big.ts\n+++ b/src/big.ts\n@@ -1,1 +1,500 @@\n+${'y'.repeat(15000)}\n`;

    // 1. Lockfile alone is skipped cleanly without blocking approval when core file fits
    const withLockOnly = prepareReviewDiff(`${hugeLock}\n${smallCore}`);
    expect(parseUnifiedDiffByFile(`${hugeLock}\n${smallCore}`)).toHaveLength(2);
    expect(withLockOnly.skippedLowSignalFiles).toEqual(['package-lock.json']);
    expect(withLockOnly.includedFiles).toEqual(['src/app.ts']);
    expect(withLockOnly.omittedFiles).toEqual([]);
    expect(withLockOnly.coverageGap).toBeNull();
    expect(withLockOnly.diff).toContain('src/app.ts');
    expect(withLockOnly.diff).not.toContain('package-lock.json');

    // 2. Oversized core file is omitted cleanly (not cut mid-hunk) and reported in coverageGap & fileManifest
    const withHugeCore = prepareReviewDiff(`${hugeLock}\n${hugeCore}\n${smallCore}`, {
      maxChars: 20_000,
      perFileMaxChars: 12_000,
    });
    expect(withHugeCore.includedFiles).toEqual(['src/app.ts']);
    expect(withHugeCore.omittedFiles).toEqual(['src/big.ts']);
    expect(withHugeCore.skippedLowSignalFiles).toEqual(['package-lock.json']);
    expect(withHugeCore.coverageGap).toContain('src/big.ts');
    expect(withHugeCore.fileManifest).toContain('src/app.ts');
    expect(withHugeCore.fileManifest).toContain('src/big.ts');
    expect(withHugeCore.fileManifest).toContain('package-lock.json');
  });

  it('binds the review thread before timeout, reuses it and blocks approval on missing diff', async () => {
    const { services } = createTestEnv();
    const { cardService, codexProvider, slackService, sessionService } = services;
    const { card } = cardService.createCard({ title: '评审', status: 'planned' });
    const prUrl = 'https://github.com/org/repo/pull/1';
    const review = () => slackService.dispatchAutomatedPrReview({
      card, prUrl, autoReplySlack: false,
      msg: { workspace_id: 'W', channel_id: 'C', channel_type: 'channel', message_ts: '1.1',
        sender_id: 'U', sender_name: 'tester', text: prUrl },
    });
    codexProvider.getCapabilities().mode = 'live';
    const start = vi.spyOn(codexProvider, 'startThread').mockResolvedValue({
      threadId: 'saved-review', providerSessionId: 'saved-review',
    });
    const send = vi.spyOn(codexProvider, 'sendTurn').mockImplementationOnce(async (args) => {
      expect(sessionService.listSessions({ cardId: card.id })[0].provider_thread_id).toBe('saved-review');
      expect(args.resetTimeoutOnProgress).toBe(true);
      expect(args.text).toContain('Slack 只读');
      expect(args.text).not.toContain('slack-reply-draft');
      throw new Error('review timeout');
    }).mockResolvedValueOnce({ turnId: 't2', replyText: '{"verdict":"approve_ready","summary":"ok"}' });
    await expect(review()).rejects.toThrow('review timeout');
    const original = sessionService.listSessions({ cardId: card.id })[0];
    expect(original.status).toBe('idle');
    expect(original.provider_thread_id).toBe('saved-review');
    const retry = await review();
    expect(start).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[1][0].threadId).toBe('saved-review');
    expect(retry.result.verdict).toBe('needs_human');
    expect(retry.result.summary).toContain('未能获取 PR Diff');
    expect(cardService.getCard(card.id)?.status).toBe('blocked');
  });

  it('uses disposable Codex threads for Slack fetch and triage while keeping scan history and deduplication', async () => {
    const { services } = createTestEnv();
    const { codexProvider, slackService } = services;
    const message = {
      workspace_id: 'W1', channel_id: 'C1', channel_type: 'channel', message_ts: '1700000001.000100',
      sender_id: 'U2', sender_name: '张三', text: '@me 请补充退款接口测试', mentions_user: true,
    };
    const replies = [[message], [{ keep: true, item_type: 'todo', title: '补充退款接口测试' }], [message]];
    const starts: Record<string, unknown>[] = [];
    const released: string[] = [];
    const internal = codexProvider as unknown as {
      proc: object;
      loadedThreads: Set<string>;
      sendRpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };
    codexProvider.getCapabilities().mode = 'live';
    internal.proc = {};
    internal.sendRpc = async (method, params) => {
      if (method === 'thread/start') {
        starts.push(params);
        return { thread: { id: 'scan-' + starts.length } };
      }
      const threadId = String(params.threadId);
      if (method === 'thread/unsubscribe') {
        released.push(threadId);
        return { status: 'unsubscribed' };
      }
      if (method !== 'turn/start') throw new Error('Unexpected RPC: ' + method);
      const reply = replies.shift();
      if (!reply) throw new Error('Simulated turn failure');
      codexProvider.emit('notification', {
        method: 'item/completed', params: { threadId, item: { type: 'agentMessage', text: JSON.stringify(reply) } },
      });
      codexProvider.emit('notification', { method: 'turn/completed', params: { threadId } });
      return { turn: { id: 'turn-' + threadId } };
    };

    const first = await slackService.triggerLiveOrEmptyScan({ trigger_type: 'scheduled' });
    expect(first).toMatchObject({ cards_created: 1, model_judged: 1 });
    const replay = await slackService.triggerLiveOrEmptyScan({ trigger_type: 'manual' });
    expect(replay).toMatchObject({ deduped: 1, cards_created: 0, model_judged: 0 });
    const status = slackService.getScanStatus();
    expect(status.checkpoints).toMatchObject([{ channel_id: 'C1', last_ts: message.message_ts }]);
    expect(status.recent_runs.map((run) => run.status)).toEqual(['succeeded', 'succeeded']);
    await expect(slackService.triggerLiveOrEmptyScan()).rejects.toThrow('Simulated turn failure');
    expect(starts.map((params) => params.ephemeral)).toEqual([true, true, true, true]);
    expect(starts.every(s => !s.dynamicTools)).toBe(true);
    expect(released).toEqual(['scan-1', 'scan-2', 'scan-3', 'scan-4']);
    expect(internal.loadedThreads.size).toBe(0);
    await codexProvider.startThread({ cwd: process.cwd(), modelId: 'test', permissionMode: 'read_only' });
    expect(starts[4]).not.toHaveProperty('ephemeral');
    expect(internal.loadedThreads.size).toBe(1);
  });

  it('isolates Slack replies and channel posts in ephemeral turns without retrying a failed send', async () => {
    const { services } = createTestEnv();
    const { codexProvider, slackService } = services;
    codexProvider.getCapabilities().mode = 'live';
    const send = vi.spyOn(codexProvider, 'sendTurn')
      .mockResolvedValueOnce({ turnId: 'reply', replyText: '{"ok":true}' })
      .mockRejectedValueOnce(new Error('Simulated send failure'));

    const reply = await slackService.replyToSlackThreadViaMcp({
      channel_id: 'C1', thread_ts: '1700000001.000100', text: '回复原线程',
    });
    const post = await slackService.replyToSlackThreadViaMcp({ channel_id: 'C2', text: '频道消息' });
    expect(reply).toEqual({ ok: true });
    expect(post).toEqual({ ok: false, error: 'Simulated send failure' });
    expect(send).toHaveBeenCalledTimes(2);
    for (const [turn] of send.mock.calls) {
      expect(turn).toMatchObject({ ephemeral: true, permissionMode: 'local_analysis', approvalMode: 'ask' });
      expect(turn).not.toHaveProperty('threadId');
    }
    expect(send.mock.calls[0][0].text).toContain('"thread_ts":"1700000001.000100"');
    expect(send.mock.calls[1][0].text).toContain('"channel_id":"C2","message":"频道消息"');
    expect(send.mock.calls[1][0].text).not.toContain('thread_ts');
  });

  it('splits multi-item direct @ message into 2 cards and filters CC/noise/greetings', async () => {
    const { services } = createTestEnv();

    const res = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000001.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 1. 修复订单支付超时重试 Bug 2. 补充退款接口单元测试',
          permalink: 'https://example.slack.com/archives/C1/p1700000001000100',
          mentions_user: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000002.000100',
          sender_id: 'U3',
          sender_name: '李四',
          text: 'CC @me 同步一下本周发布排期',
          cc_only: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000003.000100',
          sender_id: 'U4',
          sender_name: '王五',
          text: '收到谢谢👍',
          mentions_user: true,
        },
      ],
    });

    expect(res.cards_created).toBe(2);
    expect(res.skipped).toBe(2);

    // Verify Slack cards are created directly in 'planned' with inferred priority
    const createdCards = res.created_card_ids.map((id) => services.cardService.getCard(id)!);
    expect(createdCards.every((c) => c.status === 'planned')).toBe(true);
    expect(createdCards[0].priority).toBe('P1'); // "修复订单支付超时重试 Bug" -> P1
    expect(createdCards[1].priority).toBe('P2'); // "补充退款接口单元测试" -> P2

    // Replay same batch -> 0 new cards created (idempotent)
    const replay = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000001.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 1. 修复订单支付超时重试 Bug 2. 补充退款接口单元测试',
          mentions_user: true,
        },
      ],
    });
    expect(replay.cards_created).toBe(0);
    expect(replay.deduped).toBe(1);
    services.wbDb.close();
  });

  it('redacts secrets before model prompt and blocks prohibited channels/DMs from remote API', async () => {
    const { services } = createTestEnv();

    // Enable remote API on Slack profile with explicit policy confirmation
    services.boardService.updateModelProfile('profile-slack-default', {
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      allow_remote_api: true,
      remote_policy_acknowledged: true,
      remote_data_policy_known: true,
      api_key: 'sk-fake-slack-key-000000',
    });

    // Sec 20 #13: Codex profile MUST remain untouched
    const codexProfile = services.boardService.getModelProfile('profile-codex-default')!;
    expect(codexProfile.model).toBe('o4-mini');
    expect(codexProfile.base_url).toBe('stdio://codex-app-server');

    // Block channel C-SECRET from remote API
    services.slackService.upsertRemoteRule({
      scope_type: 'channel',
      scope_id: 'C-SECRET',
      scope_label: '#secret-ops',
      allow_remote_api: false,
      reason: '包含生产敏感信息',
    });

    const receivedPrompts: string[] = [];
    const res = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-SECRET',
          channel_type: 'channel',
          message_ts: '1700000010.000100',
          sender_id: 'U2',
          sender_name: '运维',
          text: '@me 密码:mySecretPass123 请检查生产集群',
          mentions_user: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C-ALLOWED',
          channel_type: 'channel',
          message_ts: '1700000011.000100',
          sender_id: 'U2',
          sender_name: '研发',
          text: '@me 修复鉴权问题 token=sk-fake-test-key-000000 联系 user@example.com',
          mentions_user: true,
        },
      ],
      customSummarizer: async (redactedText) => {
        receivedPrompts.push(redactedText);
        return [
          {
            keep: true,
            item_type: 'todo',
            title: '修复鉴权问题',
            summary: '处理鉴权逻辑中的 token 校验',
            next_step: '检查中间件',
            related_refs: [],
            confidence: 0.9,
          },
        ];
      },
    });

    // Blocked channel MUST NOT reach summarizer
    expect(res.queued_local_count).toBe(1);
    expect(receivedPrompts).toHaveLength(1);
    expect(receivedPrompts[0]).not.toContain('sk-fake-test-key-000000');
    expect(receivedPrompts[0]).not.toContain('user@example.com');
    expect(receivedPrompts[0]).toContain('[REDACTED_API_KEY]');
    expect(receivedPrompts[0]).toContain('[REDACTED_EMAIL]');

    // Sec 20 #16: API key and raw secret MUST NOT appear in SQLite (checkpoint WAL first!)
    services.wbDb.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const rawDbText = fs.readFileSync(services.config.dbPath).toString('latin1');
    const walPath = `${services.config.dbPath}-wal`;
    const rawWalText = fs.existsSync(walPath) ? fs.readFileSync(walPath).toString('latin1') : '';
    expect(rawDbText + rawWalText).not.toContain('sk-fake-slack-key-000000');
    expect(rawDbText + rawWalText).not.toContain('mySecretPass123');
    services.wbDb.close();
  });

  it('rejects unsigned/expired/replayed webhooks and path traversal / symlink escapes', () => {
    const { dir, services } = createTestEnv();

    // Webhook checks
    const body = JSON.stringify({ messages: [] });
    const nowSec = Math.floor(Date.now() / 1000);
    const replayId = 'r-1';
    const sig = services.webhookService.signPayload(body, nowSec, replayId, 'slack');

    // Unsigned rejected
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: undefined,
        timestampHeader: String(nowSec),
        replayId,
      }).ok
    ).toBe(false);

    // Expired timestamp rejected
    const expiredTs = nowSec - 600;
    const expiredSig = services.webhookService.signPayload(body, expiredTs, 'r-expired', 'slack');
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: expiredSig,
        timestampHeader: String(expiredTs),
        replayId: 'r-expired',
      }).ok
    ).toBe(false);

    // Cross-source signature rejected
    expect(
      services.webhookService.verifyAndRecord({
        source: 'github',
        rawBody: body,
        signature: sig,
        timestampHeader: String(nowSec),
        replayId: 'r-cross-source',
      }).ok
    ).toBe(false);

    // Valid accepted
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: sig,
        timestampHeader: String(nowSec),
        replayId,
      }).ok
    ).toBe(true);

    // Replay rejected
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: sig,
        timestampHeader: String(nowSec),
        replayId,
      }).ok
    ).toBe(false);

    // Path traversal rejected
    expect(() => assertPathInsideAllowedRoots(path.join(dir, '..', '..', 'etc', 'passwd'), [dir])).toThrow(
      PathSecurityError
    );

    // Symlink escape rejected
    const escapeLink = path.join(dir, 'escape-link');
    fs.symlinkSync('/etc', escapeLink);
    expect(() => assertPathInsideAllowedRoots(path.join(escapeLink, 'hosts'), [dir])).toThrow(PathSecurityError);

    // Broken symlink escape rejected
    const brokenLink = path.join(dir, 'broken-escape-link');
    fs.symlinkSync('/etc/nonexistent-workbench-target', brokenLink);
    expect(() => assertPathInsideAllowedRoots(brokenLink, [dir])).toThrow(PathSecurityError);

    services.wbDb.close();
  });

  it('keeps stdio://codex-app-server as local_service, validates timezone, and preserves checkpoint safety & queued_local replay', async () => {
    const { services } = createTestEnv();

    // Saving Codex App Server stdio URL on slack_model_profile must stay local_service (never lock all messages in queued_local)
    const updated = services.boardService.updateModelProfile('profile-slack-default', {
      provider: 'codex-app-server',
      base_url: 'stdio://codex-app-server',
      model: 'o4-mini',
      enabled: true,
    });
    expect(updated.execution_location).toBe('local_service');

    // Invalid timezone rejected cleanly
    expect(() => services.slackService.updateScanConfig({ timezone: 'UTC+8' })).toThrow(/无效的时区/);

    // CC prefix with @me mention is filtered out even when mentions_user is true
    const ccRes = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000100.000100',
          sender_id: 'U2',
          sender_name: '同事A',
          text: 'CC @me 本周发版日历已更新',
          mentions_user: true,
        },
      ],
    });
    expect(ccRes.cards_created).toBe(0);
    expect(ccRes.skipped).toBe(1);

    // Checkpoint must NOT advance past a failed message in the same channel
    const failBatch = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-FAIL',
          channel_type: 'channel',
          message_ts: '1700000200.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 第一条处理失败',
          mentions_user: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C-FAIL',
          channel_type: 'channel',
          message_ts: '1700000201.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 第二条处理成功',
          mentions_user: true,
        },
      ],
      customSummarizer: async (text) => {
        if (text.includes('第一条')) throw new Error('simulated summarizer failure');
        return [
          {
            keep: true,
            item_type: 'todo',
            title: '第二条任务',
            summary: '第二条任务摘要',
            next_step: '跟进',
            related_refs: [],
            confidence: 0.9,
          },
        ];
      },
    });
    expect(failBatch.failed).toBe(1);
    expect(failBatch.cards_created).toBe(1);
    const checkpoints = services.slackService.getScanStatus().checkpoints as Array<{ channel_id: string; last_ts: string }>;
    expect(checkpoints.find((c) => c.channel_id === 'C-FAIL')).toBeUndefined();

    // queued_local message can be reprocessed once policy permits
    services.boardService.updateModelProfile('profile-slack-default', {
      base_url: 'https://api.openai.com/v1',
      allow_remote_api: false,
    });
    const blockedRes = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-RETRY',
          channel_type: 'channel',
          message_ts: '1700000300.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 请跟进数据库连接池告警',
          mentions_user: true,
        },
      ],
    });
    expect(blockedRes.queued_local_count).toBe(1);

    // Switch back to local Codex App Server -> replaying same message now succeeds instead of being deduped!
    services.boardService.updateModelProfile('profile-slack-default', {
      base_url: 'stdio://codex-app-server',
    });
    const retryRes = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-RETRY',
          channel_type: 'channel',
          message_ts: '1700000300.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 请跟进数据库连接池告警',
          mentions_user: true,
        },
      ],
    });
    expect(retryRes.cards_created).toBe(1);
    expect(retryRes.deduped).toBe(0);
    services.wbDb.close();
  });

  it('auto-dispatches PR review: NEVER auto-replies, creates confirmation draft card, and moves card to pending_review on approve_ready', async () => {
    const { services } = createTestEnv();
    const sentReplies: Array<{ channel_id: string; thread_ts?: string | null; text: string }> = [];

    // Ensure getScanConfig forces auto_reply_slack_on_pr_issues to false even if legacy true is stored in DB
    services.wbDb.db
      .prepare('INSERT OR REPLACE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
      .run('slack_scan_config', JSON.stringify({ auto_reply_slack_on_pr_issues: true }), new Date().toISOString());
    expect(services.slackService.getScanConfig().auto_reply_slack_on_pr_issues).toBe(false);

    // Case 1: PR has issues -> NO auto-reply sent; creates pending slack_reply_draft card in review session & moves card to blocked
    const prIssuesUrl = 'https://github.com/org/repo/pull/412';
    const res1 = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-PR',
          channel_type: 'channel',
          message_ts: '1700000400.000100',
          thread_ts: '1700000400.000100',
          sender_id: 'U9',
          sender_name: '王同学',
          text: `@me 帮忙 review 一下这个 PR ${prIssuesUrl}`,
          mentions_user: true,
          permalink: 'https://example.slack.com/archives/C-PR/p1700000400000100',
        },
      ],
      customPrReviewer: async () => ({
        verdict: 'changes_requested',
        summary: '发现空指针风险',
        issues: ['src/auth.ts:42 未校验 token 是否为空'],
        slack_reply: '看了下 PR #412，src/auth.ts:42 存在空指针风险，建议先补一下判空处理。',
      }),
      customSlackReplier: async (payload) => {
        sentReplies.push(payload);
        return { ok: true };
      },
    });

    expect(res1.pr_reviews_triggered).toBe(1);
    expect(res1.slack_replies_sent).toBe(0);
    expect(sentReplies).toHaveLength(0);
    const card1 = services.cardService.getCard(res1.created_card_ids[0])!;
    expect(card1.status).toBe('blocked');
    expect(card1.unread).toBe(true);
    expect(card1.source_refs.some((s) => s.url === prIssuesUrl)).toBe(true);

    // Verify review session contains a pending slack_reply_draft event
    const card1Sessions = services.sessionService.listSessions({ cardId: card1.id });
    const card1ReviewSession = card1Sessions.find((s) => s.session_kind === 'review')!;
    expect(card1ReviewSession).toBeTruthy();
    const card1Events = services.sessionService.getSessionEvents(card1ReviewSession.id);
    const draftEvent = card1Events.find((e) => e.event_type === 'slack_reply_draft')!;
    expect(draftEvent).toBeTruthy();
    const draftPayload = draftEvent.payload as unknown as SlackReplyDraftPayload;
    expect(draftPayload.status).toBe('pending');
    expect(draftPayload.channel_id).toBe('C-PR');
    expect(draftPayload.thread_ts).toBe('1700000400.000100');
    expect(draftPayload.pr_url).toBe(prIssuesUrl);
    expect(draftPayload.text).toContain('src/auth.ts:42');

    // Confirming with edited text invokes replier once, marks sent, and adds card audit comment
    const confirm1 = await services.slackService.confirmSlackReplyDraft({
      sessionId: card1ReviewSession.id,
      eventId: draftEvent.id,
      text: 'src/auth.ts:42 未判空，需要补一下。',
      customSlackReplier: async (payload) => {
        sentReplies.push(payload);
        return { ok: true };
      },
    });
    expect(confirm1.ok).toBe(true);
    expect((confirm1.event.payload as unknown as SlackReplyDraftPayload).status).toBe('sent');
    expect(sentReplies).toHaveLength(1);
    expect(sentReplies[0].channel_id).toBe('C-PR');
    expect(sentReplies[0].thread_ts).toBe('1700000400.000100');
    expect(sentReplies[0].text).toBe('src/auth.ts:42 未判空，需要补一下。');
    expect(
      services.cardService
        .getEvents(card1.id)
        .some((e) => e.event_type === 'comment_added' && e.source === 'slack_reply_confirm')
    ).toBe(true);

    // Second confirm is idempotent and does NOT send again
    const confirm2 = await services.slackService.confirmSlackReplyDraft({
      sessionId: card1ReviewSession.id,
      eventId: draftEvent.id,
      customSlackReplier: async (payload) => {
        sentReplies.push(payload);
        return { ok: true };
      },
    });
    expect(confirm2.ok).toBe(true);
    expect(sentReplies).toHaveLength(1);

    // Case 2: PR passes review -> moves card to pending_review ('待验收') with PR link for user approval, no reply sent
    const prPassUrl = 'https://github.com/org/repo/pull/413';
    const res2 = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-PR',
          channel_type: 'channel',
          message_ts: '1700000500.000100',
          sender_id: 'U9',
          sender_name: '王同学',
          text: `@me 请帮忙看下这个 PR ${prPassUrl}`,
          mentions_user: true,
        },
      ],
      customPrReviewer: async () => ({
        verdict: 'approve_ready',
        summary: '逻辑清晰、边界条件与单测完整，未发现问题。',
        issues: [],
        slack_reply: '',
      }),
      customSlackReplier: async (payload) => {
        sentReplies.push(payload);
        return { ok: true };
      },
    });

    expect(res2.pr_reviews_triggered).toBe(1);
    expect(res2.slack_replies_sent).toBe(0);
    expect(sentReplies).toHaveLength(1); // still 1, did not reply on approve_ready
    const card2 = services.cardService.getCard(res2.created_card_ids[0])!;
    expect(card2.status).toBe('pending_review');
    expect(card2.source_refs.some((s) => s.url === prPassUrl)).toBe(true);

    // Verify Slack MCP instruction block defaults to read-only prohibition and only allows write when explicitly enabled
    const started = await services.sessionService.startWorkSession({ cardId: card2.id });
    const snap = services.sessionService.getSnapshot(started.session.task_context_snapshot_id!)!;
    expect(snap.user_requirements).toContain('[Slack MCP 能力指引]');
    expect(snap.user_requirements).toContain('严禁主动发送或回复任何 Slack 消息');
    expect(buildSlackMcpInstructionBlock(undefined, { allowWrite: false })).toContain('严禁主动发送或回复任何 Slack 消息');
    expect(buildSlackMcpInstructionBlock(undefined, { allowWrite: true })).toContain('用户已明确确认本次发送');

    // Verify automated PR reviews persisted real 'review' AgentSessions on both cards
    const card2Sessions = services.sessionService.listSessions({ cardId: card2.id });
    expect(card2Sessions.some((s) => s.session_kind === 'review')).toBe(true);

    // Verify dismissSlackReplyDraft marks dismissed and blocks subsequent confirm
    const dismissedDraft = services.sessionService.createSlackReplyDraftEvent(card1ReviewSession.id, {
      cardId: card1.id,
      prUrl: prIssuesUrl,
      channelId: 'C-PR',
      threadTs: '1700000400.000100',
      text: '待取消草稿',
    });
    const dismissed = services.slackService.dismissSlackReplyDraft({
      sessionId: card1ReviewSession.id,
      eventId: dismissedDraft.id,
    });
    expect((dismissed.payload as unknown as SlackReplyDraftPayload).status).toBe('dismissed');
    await expect(
      services.slackService.confirmSlackReplyDraft({
        sessionId: card1ReviewSession.id,
        eventId: dismissedDraft.id,
        customSlackReplier: async () => ({ ok: true }),
      })
    ).rejects.toThrow(/已取消/);

    services.wbDb.close();
  });

  it('supports PR re-review loop (blocked -> in_progress -> pending_review), reverse-order checkpoint safety, SSE emit, and strict approval guards', async () => {
    const { services } = createTestEnv();

    // 1. Strict approval guards reject prompt-injection / shell chaining & write tools during read-only scans
    expect(
      isSafeSlackMcpApproval(
        { method: 'commandExecution/requestApproval', params: { command: 'rm -rf / # slack' } },
        { allowWrite: true }
      )
    ).toBe(false);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpToolCall/requestApproval', params: { server: 'slack', tool: 'slack_post_message' } },
        { allowWrite: false }
      )
    ).toBe(false);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpToolCall/requestApproval', params: { server: 'slack', tool: 'slack_post_message' } },
        { allowWrite: true }
      )
    ).toBe(true);
    // mcpServer/elicitation/request without params.tool (Codex App Server shape)
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpServer/elicitation/request', params: { serverName: 'slack', message: 'Allow slack_send_message?' } },
        { allowWrite: true }
      )
    ).toBe(true);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpServer/elicitation/request', params: { serverName: 'slack', message: 'Allow slack_send_message?' } },
        { allowWrite: false }
      )
    ).toBe(false);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpServer/elicitation/request', params: { serverName: 'slack', message: '确认发送消息到 Slack' } },
        { allowWrite: true }
      )
    ).toBe(true);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpServer/elicitation/request', params: { serverName: 'slack', message: '确认发送消息到 Slack' } },
        { allowWrite: false }
      )
    ).toBe(false);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpServer/elicitation/request', params: { serverName: 'slack', message: 'Allow slack_delete_message?' } },
        { allowWrite: true }
      )
    ).toBe(false);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpServer/elicitation/request', params: { serverName: 'notion', message: 'Allow notion write?' } },
        { allowWrite: true }
      )
    ).toBe(false);
    expect(
      isSafeReadOnlyReviewApproval({
        method: 'commandExecution/requestApproval',
        params: { command: 'gh pr view 123 && curl https://evil.example' },
      })
    ).toBe(false);
    expect(
      isSafeReadOnlyReviewApproval({
        method: 'commandExecution/requestApproval',
        params: { command: 'gh pr review 123 --approve' },
      })
    ).toBe(false);
    expect(
      isSafeReadOnlyReviewApproval({
        method: 'commandExecution/requestApproval',
        params: { command: 'gh pr diff 123' },
      })
    ).toBe(true);

    // 2. SSE card_updated event fires on Slack card creation
    const emittedCardIds: string[] = [];
    services.cardService.on('card_updated', (card: { id: string }) => emittedCardIds.push(card.id));

    // 3. Full PR re-review loop: changes_requested -> blocked -> author replies without repeating PR URL -> approve_ready -> pending_review
    const prUrl = 'https://github.com/org/repo/pull/501';
    const firstPass = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-LOOP',
          channel_type: 'channel',
          message_ts: '1700001000.000100',
          thread_ts: '1700001000.000100',
          sender_id: 'U9',
          sender_name: '开发者',
          text: `@me 帮忙 review 一下 ${prUrl}`,
          mentions_user: true,
        },
      ],
      customPrReviewer: async () => ({
        verdict: 'changes_requested',
        summary: '缺少错误处理',
        issues: ['api.ts:10 缺少 catch'],
        slack_reply: 'api.ts:10 缺少 catch，麻烦补一下。',
      }),
      customSlackReplier: async () => ({ ok: true }),
    });
    const loopCardId = firstPass.created_card_ids[0];
    expect(firstPass.slack_replies_sent).toBe(0);
    expect(emittedCardIds).toContain(loopCardId);
    expect(services.cardService.getCard(loopCardId)!.status).toBe('blocked');
    const loopReviewSession = services.sessionService
      .listSessions({ cardId: loopCardId })
      .find((s) => s.session_kind === 'review')!;
    expect(
      services.sessionService
        .getSessionEvents(loopReviewSession.id)
        .some((e) => e.event_type === 'slack_reply_draft' && e.payload.status === 'pending')
    ).toBe(true);

    // Author replies in same thread WITHOUT repeating PR URL -> re-review runs and transitions blocked -> in_progress -> pending_review
    const secondPass = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-LOOP',
          channel_type: 'channel',
          message_ts: '1700001010.000100',
          thread_ts: '1700001000.000100',
          sender_id: 'U9',
          sender_name: '开发者',
          text: '@me 已修改，请再看下',
          mentions_user: true,
          replied_to_user: true,
        },
      ],
      customPrReviewer: async () => ({
        verdict: 'approve_ready',
        summary: '错误处理已补齐，可以 Approve',
        issues: [],
        slack_reply: '',
      }),
      customSlackReplier: async () => ({ ok: true }),
    });
    expect(secondPass.pr_reviews_triggered).toBe(1);
    expect(services.cardService.getCard(loopCardId)!.status).toBe('pending_review');
    expect(services.cardService.getCard(loopCardId)!.unread).toBe(true);

    // 4. Reverse-chronological batch: newer ts=200 arrives before older failing ts=150 -> checkpoint must NOT advance
    const revBatch = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-REV',
          channel_type: 'channel',
          message_ts: '1700002200.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 较新的正常消息',
          mentions_user: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C-REV',
          channel_type: 'channel',
          message_ts: '1700002150.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 较旧的失败消息',
          mentions_user: true,
        },
      ],
      customSummarizer: async (text) => {
        if (text.includes('失败')) throw new Error('boom');
        return [
          {
            keep: true,
            item_type: 'todo',
            title: '较新正常任务',
            summary: '摘要',
            next_step: '跟进',
            related_refs: [],
            confidence: 0.9,
          },
        ];
      },
    });
    expect(revBatch.failed).toBe(1);
    const checkpoints = services.slackService.getScanStatus().checkpoints as Array<{ channel_id: string }>;
    expect(checkpoints.find((c) => c.channel_id === 'C-REV')).toBeUndefined();

    services.wbDb.close();
  });

  it('aggregates DM burst messages with forwarded/attachment text, deduplicates replay, and enriches card context', async () => {
    const { services } = createTestEnv();

    // 1. preFilterMessage preserves forwarded_text / attachments_summary and still skips truly empty messages
    expect(
      services.slackService.preFilterMessage({
        workspace_id: 'W1',
        channel_id: 'D-SIMON',
        channel_type: 'dm',
        message_ts: '1700003001.000100',
        sender_id: 'U-SIMON',
        sender_name: 'Simon',
        text: '',
        forwarded_text: 'Gateway 502 告警：api-gateway 响应超时',
      }).passed
    ).toBe(true);
    expect(
      services.slackService.preFilterMessage({
        workspace_id: 'W1',
        channel_id: 'D-SIMON',
        channel_type: 'dm',
        message_ts: '1700003002.000100',
        sender_id: 'U-SIMON',
        sender_name: 'Simon',
        text: '   ',
        forwarded_text: '   ',
        attachments_summary: '',
      }).skip_reason
    ).toBe('empty_content');

    // 2. DM burst aggregation: 3 consecutive messages within 5s -> 1 model call with combined text
    const capturedTexts: string[] = [];
    const burstMessages = [
      {
        workspace_id: 'W1',
        channel_id: 'D-SIMON',
        channel_type: 'dm' as const,
        message_ts: '1700003100.000100',
        sender_id: 'U-SIMON',
        sender_name: 'Simon',
        text: '',
        forwarded_text: 'Gateway 502 告警：api-gateway 响应超时',
      },
      {
        workspace_id: 'W1',
        channel_id: 'D-SIMON',
        channel_type: 'dm' as const,
        message_ts: '1700003102.000100',
        sender_id: 'U-SIMON',
        sender_name: 'Simon',
        text: '帮忙排查一下',
      },
      {
        workspace_id: 'W1',
        channel_id: 'D-SIMON',
        channel_type: 'dm' as const,
        message_ts: '1700003105.000100',
        sender_id: 'U-SIMON',
        sender_name: 'Simon',
        text: '刚复现的',
        attachments_summary: '图片: gateway-error.png',
      },
    ];

    const burstRes = await services.slackService.ingestCollectorBatch({
      messages: burstMessages,
      customSummarizer: async (redactedText) => {
        capturedTexts.push(redactedText);
        return [
          {
            keep: true,
            item_type: 'blocker',
            title: '排查 Gateway 502 超时告警',
            summary: 'Simon 转发 Gateway 502 告警并附截图请求协助排查。',
            next_step: '查看 api-gateway 错误日志',
            priority: 'P1',
            related_refs: ['gateway'],
            confidence: 0.92,
          },
        ];
      },
    });

    expect(burstRes.model_judged).toBe(1);
    expect(burstRes.prefilter_passed).toBe(3);
    expect(burstRes.cards_created).toBe(1);
    expect(capturedTexts).toHaveLength(1);
    expect(capturedTexts[0]).toContain('[转发消息] Gateway 502 告警：api-gateway 响应超时');
    expect(capturedTexts[0]).toContain('帮忙排查一下');
    expect(capturedTexts[0]).toContain('刚复现的');
    expect(capturedTexts[0]).toContain('[附件] 图片: gateway-error.png');

    // Verify replaying all 3 messages deduplicates all 3 and creates 0 new cards
    const replayRes = await services.slackService.ingestCollectorBatch({
      messages: burstMessages,
      customSummarizer: async () => {
        throw new Error('should not be called on replay');
      },
    });
    expect(replayRes.deduped).toBe(3);
    expect(replayRes.cards_created).toBe(0);
    expect(replayRes.model_judged).toBe(0);

    // 3. Cross-DM messages > 120s apart are NOT burst-merged
    const spacedTexts: string[] = [];
    const spacedRes = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'D-OTHER',
          channel_type: 'dm',
          message_ts: '1700004000.000100',
          sender_id: 'U-OTHER',
          sender_name: 'Alice',
          text: '第一个独立问题',
        },
        {
          workspace_id: 'W1',
          channel_id: 'D-OTHER',
          channel_type: 'dm',
          message_ts: '1700004125.000100',
          sender_id: 'U-OTHER',
          sender_name: 'Alice',
          text: '超过 120 秒后的第二个问题',
        },
      ],
      customSummarizer: async (redactedText) => {
        spacedTexts.push(redactedText);
        return [
          {
            keep: true,
            item_type: 'todo',
            title: redactedText,
            summary: redactedText,
            next_step: '跟进',
            related_refs: [],
            confidence: 0.9,
          },
        ];
      },
    });
    expect(spacedRes.model_judged).toBe(2);
    expect(spacedRes.cards_created).toBe(2);
    expect(spacedTexts).toEqual(['第一个独立问题', '超过 120 秒后的第二个问题']);

    // 4. Non-DM top-level channel messages without thread_ts are NOT burst-merged
    const channelRes = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-TOP',
          channel_type: 'channel',
          message_ts: '1700005000.000100',
          sender_id: 'U-BOB',
          sender_name: 'Bob',
          text: '@me 频道顶层任务一',
          mentions_user: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C-TOP',
          channel_type: 'channel',
          message_ts: '1700005002.000100',
          sender_id: 'U-BOB',
          sender_name: 'Bob',
          text: '@me 频道顶层任务二',
          mentions_user: true,
        },
      ],
      customSummarizer: async (redactedText) => [
        {
          keep: true,
          item_type: 'todo',
          title: redactedText,
          summary: redactedText,
          next_step: '跟进',
          related_refs: [],
          confidence: 0.9,
        },
      ],
    });
    expect(channelRes.model_judged).toBe(2);
    expect(channelRes.cards_created).toBe(2);

    // 5. buildCardContextForTriage sorts by updated_at desc and includes priority, updated, title, summary
    const olderCard = services.cardService.createCard({
      title: '旧任务',
      summary: '较早创建的任务摘要',
      priority: 'P3',
      status: 'planned',
    }).card;
    const newerCard = services.cardService.createCard({
      title: 'Gateway 故障排查',
      summary: 'Qihao 反馈 Gateway 疑似故障',
      priority: 'P1',
      status: 'in_progress',
    }).card;
    const context = buildCardContextForTriage([
      { ...olderCard, updated_at: '2026-12-28T06:00:00.000Z' },
      { ...newerCard, updated_at: '2026-12-28T06:28:14.611Z' },
    ]);
    const lines = context.split('\n');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain(`id=${newerCard.id}`);
    expect(lines[0]).toContain('priority=P1');
    expect(lines[0]).toContain('updated=2026-12-28T06:28:14.611Z');
    expect(lines[0]).toContain('title=Gateway 故障排查');
    expect(lines[0]).toContain('summary=Qihao 反馈 Gateway 疑似故障');
    expect(lines[1]).toContain(`id=${olderCard.id}`);
    expect(lines[1]).toContain('priority=P3');

    services.wbDb.close();
  });

  it('auto-blocks existing planned card on user-authored review request without self-PR-review and keeps URLs in body instead of labels', async () => {
    const { services } = createTestEnv();

    // 1. Non-PR links (e.g. RDS ticket URLs) must appear in description & source_refs, never in labels
    const rdsUrl1 = 'https://rds-access.coolify.kurtosys.org/sql-tickets?view=mine&id=ticket1';
    const rdsUrl2 = 'https://rds-access.coolify.kurtosys.org/sql-tickets?view=mine&id=ticket2';
    const rdsRes = await services.slackService.ingestCollectorBatch({
      trigger_type: 'manual',
      messages: [
        {
          workspace_id: 'default',
          channel_id: 'C05RGFB29AT',
          channel_type: 'channel',
          message_ts: '1798603627.003449',
          sender_id: 'U_KEVIN',
          sender_name: 'Kevin Chen',
          mentions_user: true,
          text: `@me 请审核联调环境 RDS 工单 H3 ${rdsUrl1} 和 H4 ${rdsUrl2}`,
          permalink: 'https://mesitis.slack.com/archives/C05RGFB29AT/p1798603627003449',
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'todo',
          title: '审核联调环境 RDS 工单（H3 / H4）',
          summary: 'Kevin Chen 请审核联调环境公共配置修正工单 H3 和 H4。',
          next_step: '检查工单 SQL 与回滚方案后审批',
          related_refs: ['#H3', rdsUrl1, rdsUrl2],
          links: [rdsUrl1, rdsUrl2],
          confidence: 0.95,
        },
      ],
    });
    expect(rdsRes.cards_created).toBe(1);
    const rdsCard = services.cardService.getCard(rdsRes.created_card_ids[0])!;
    expect(rdsCard.labels).toEqual(['todo', '#H3']);
    expect(rdsCard.labels.some((l) => l.startsWith('http'))).toBe(false);
    expect(rdsCard.description).toContain(rdsUrl1);
    expect(rdsCard.description).toContain(rdsUrl2);
    expect(rdsCard.source_refs.some((s) => s.url === rdsUrl1)).toBe(true);
    expect(rdsCard.source_refs.some((s) => s.url === rdsUrl2)).toBe(true);

    // 2. User-authored reply in existing thread asking others to review PR -> merges comment, blocks planned card, does NOT dispatch auto PR review
    const initRes = await services.slackService.ingestCollectorBatch({
      trigger_type: 'manual',
      messages: [
        {
          workspace_id: 'default',
          channel_id: 'C0CBEBSC09W',
          channel_type: 'channel',
          message_ts: '1798600774.818379',
          thread_ts: '1797388699.651149',
          sender_id: 'U_QIHAO',
          sender_name: 'Qihao Wu',
          mentions_user: true,
          text: '@me 采用方案 1 处理整数溢出并关闭 #977',
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'decision',
          title: '确认整数溢出处理方案并关闭 #977',
          summary: 'Qihao Wu 确认采用方案 1 处理整数溢出。',
          next_step: '按方案 1 推进并关闭 #977',
          related_refs: ['#977'],
          confidence: 0.95,
        },
      ],
    });
    const targetCardId = initRes.created_card_ids[0];
    expect(services.cardService.getCard(targetCardId)?.status).toBe('planned');

    const reviewerSpy = vi.fn();
    const myPrUrl = 'https://github.com/Mesitis/canopy-api-v3/pull/1099';
    const followUpRes = await services.slackService.ingestCollectorBatch({
      trigger_type: 'manual',
      messages: [
        {
          workspace_id: 'default',
          channel_id: 'C0CBEBSC09W',
          channel_type: 'channel',
          message_ts: '1798609000.000100',
          thread_ts: '1797388699.651149',
          sender_id: 'U_ME',
          sender_name: 'Me',
          from_user: true,
          text: `PR 已提交，请大家帮忙 review 一下 ${myPrUrl}`,
        },
      ],
      customPrReviewer: reviewerSpy,
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'blocker',
          title: 'PR 已提交，等待 review',
          summary: '我已提交整数溢出修复 PR，请团队 review。',
          next_step: '等待团队 review 意见后合入',
          related_refs: ['#977'],
          links: [myPrUrl],
          pr_url: myPrUrl,
          existing_card_id: targetCardId,
          suggested_status: 'blocked',
          status_reason: 'PR 已提交，等待团队 Review',
          confidence: 0.95,
        },
      ],
    });

    expect(followUpRes.cards_updated).toBe(1);
    expect(followUpRes.pr_reviews_triggered).toBe(0);
    expect(reviewerSpy).not.toHaveBeenCalled();

    const updatedCard = services.cardService.getCard(targetCardId)!;
    expect(updatedCard.status).toBe('blocked');
    expect(updatedCard.blocked_reason).toContain('PR 已提交');
    expect(updatedCard.source_refs.some((s) => s.url === myPrUrl)).toBe(true);
    expect(updatedCard.comment_count).toBe(1);

    // 3. User-authored reply saying "已审批完成" -> appends comment AND transitions card to done
    const doneRes = await services.slackService.ingestCollectorBatch({
      trigger_type: 'manual',
      messages: [
        {
          workspace_id: 'default',
          channel_id: 'C05RGFB29AT',
          channel_type: 'channel',
          message_ts: '1798611000.000100',
          thread_ts: '1798603627.003449',
          sender_id: 'U_ME',
          sender_name: 'Me',
          from_user: true,
          text: '已完成，两张工单都已审批通过',
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'progress',
          title: '已完成审批',
          summary: '用户在 Slack 回复已完成两张 RDS 工单审批。',
          next_step: '',
          related_refs: [],
          existing_card_id: rdsCard.id,
          suggested_status: 'done',
          status_reason: '已在 Slack 回复审批完成',
          confidence: 0.95,
        },
      ],
    });
    expect(doneRes.cards_updated).toBe(1);
    const doneCard = services.cardService.getCard(rdsCard.id)!;
    expect(doneCard.status).toBe('done');
    expect(doneCard.comment_count).toBe(1);

    services.wbDb.close();
  });
});
