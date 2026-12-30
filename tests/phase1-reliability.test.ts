import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import {
  compareSlackTs,
  evaluatePrReviewCoverage,
  evaluateSlackCompletionDecision,
  isSafeSlackMcpApproval,
  isVerifiedCurrentUser,
  parseSlackFetchPayload,
  SlackScanError,
} from '../src/server/services/slack-service.js';
import { classifyServerRequestAction } from '../src/server/services/session-service.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-p1-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'p1-secret',
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Phase 1 Reliability (Features 01-04)', () => {
  it('01: carries unresolved files across incremental PR reviews, distinguishes preloaded vs reviewed, and detects baseline changes', async () => {
    const { services } = createEnv();
    const { cardService, codexProvider, slackService } = services;
    const { card } = cardService.createCard({ title: 'PR #501 增量覆盖测试', status: 'planned' });
    const prUrl = 'https://github.com/org/repo/pull/501';

    // Unit test: preloaded != reviewed
    const covUnreviewed = evaluatePrReviewCoverage({
      verdict: 'approve_ready',
      summary: 'looks good',
      preloadedFiles: ['src/a.ts', 'src/b.ts'],
      omittedFiles: [],
      carriedUnresolvedFiles: [],
      modelReviewedFiles: ['src/a.ts'], // src/b.ts was preloaded but NOT reviewed!
      coverageGap: null,
    });
    expect(covUnreviewed.verdict).toBe('needs_human');
    expect(covUnreviewed.preloadedFiles).toEqual(['src/a.ts', 'src/b.ts']);
    expect(covUnreviewed.reviewedFiles).toEqual(['src/a.ts']);
    expect(covUnreviewed.unresolvedFiles).toEqual(['src/b.ts']);

    // Multi-round integration test via runCodexPrReview
    codexProvider.getCapabilities().mode = 'live';
    vi.spyOn(codexProvider, 'startThread').mockResolvedValue({
      threadId: 'rev-thr-501',
      providerSessionId: 'rev-thr-501',
    });

    const hugeCoreDiff = `diff --git a/src/core-engine.ts b/src/core-engine.ts\n--- a/src/core-engine.ts\n+++ b/src/core-engine.ts\n@@ -1,1 +1,400 @@\n+${'a'.repeat(16000)}\n`;
    const smallDiff1 = `diff --git a/src/helper.ts b/src/helper.ts\n--- a/src/helper.ts\n+++ b/src/helper.ts\n@@ -1,1 +1,2 @@\n+export const v = 1;\n`;
    const smallDiff2 = `diff --git a/src/typo.ts b/src/typo.ts\n--- a/src/typo.ts\n+++ b/src/typo.ts\n@@ -1,1 +1,2 @@\n+export const typo = 'fixed';\n`;

    const sendTurnSpy = vi
      .spyOn(codexProvider, 'sendTurn')
      // Round 1: model reviews helper.ts, omits core-engine.ts
      .mockResolvedValueOnce({
        turnId: 'r1',
        replyText: JSON.stringify({
          verdict: 'approve_ready',
          summary: 'helper.ts 没问题',
          issues: [],
          reviewed_files: ['src/helper.ts'],
          slack_reply: '',
        }),
      })
      // Round 2: tiny unrelated change in typo.ts, model only reviews typo.ts (still has NOT reviewed core-engine.ts!)
      .mockResolvedValueOnce({
        turnId: 'r2',
        replyText: JSON.stringify({
          verdict: 'approve_ready',
          summary: 'typo.ts 修改没问题',
          issues: [],
          reviewed_files: ['src/typo.ts'],
          slack_reply: '',
        }),
      })
      // Round 3: model finally verifies both typo.ts and carried core-engine.ts
      .mockResolvedValueOnce({
        turnId: 'r3',
        replyText: JSON.stringify({
          verdict: 'approve_ready',
          summary: '全部核心文件已核对完毕',
          issues: [],
          reviewed_files: ['src/typo.ts', 'src/core-engine.ts'],
          slack_reply: '',
        }),
      });

    // Round 1
    const round1 = await slackService.dispatchAutomatedPrReview({
      card,
      prUrl,
      autoReplySlack: false,
      msg: {
        workspace_id: 'W1',
        channel_id: 'C1',
        channel_type: 'channel',
        message_ts: '1700001001.000100',
        sender_id: 'U2',
        sender_name: '作者',
        text: `帮忙 review ${prUrl}`,
      },
      customPrContextFetcher: async () => ({
        ok: true,
        meta: 'PR #501',
        diff: `${hugeCoreDiff}\n${smallDiff1}`,
        headSha: '1111111aaaaaaa',
        baseSha: 'aaaaaaa0000000',
        isIncremental: false,
      }),
    });

    expect(round1.result.verdict).toBe('needs_human');
    expect(round1.result.preloaded_files).toEqual(['src/helper.ts']);
    expect(round1.result.reviewed_files).toEqual(['src/helper.ts']);
    expect(round1.result.unresolved_files).toEqual(['src/core-engine.ts']);

    // Round 2: incremental diff only touches src/typo.ts -> MUST NOT allow approve_ready!
    const round2 = await slackService.dispatchAutomatedPrReview({
      card: cardService.getCard(card.id)!,
      prUrl,
      autoReplySlack: false,
      msg: {
        workspace_id: 'W1',
        channel_id: 'C1',
        channel_type: 'channel',
        message_ts: '1700001002.000100',
        sender_id: 'U2',
        sender_name: '作者',
        text: `修了个 typo ${prUrl}`,
      },
      customPrContextFetcher: async (_url, _cwd, prev) => {
        expect(prev?.unresolved_files).toEqual(['src/core-engine.ts']);
        return {
          ok: true,
          meta: 'PR #501 round 2',
          diff: smallDiff2,
          headSha: '2222222bbbbbbb',
          baseSha: 'aaaaaaa0000000',
          isIncremental: true,
        };
      },
    });

    expect(round2.result.verdict).toBe('needs_human');
    expect(round2.result.carried_unresolved_files).toEqual(['src/core-engine.ts']);
    expect(round2.result.unresolved_files).toEqual(['src/core-engine.ts']);
    expect(sendTurnSpy.mock.calls[1][0].text).toContain('src/core-engine.ts');
    expect(cardService.getCard(card.id)?.status).toBe('blocked');

    // Round 3: reviewer explicitly covers carried src/core-engine.ts -> now approve_ready is allowed!
    const round3 = await slackService.dispatchAutomatedPrReview({
      card: cardService.getCard(card.id)!,
      prUrl,
      autoReplySlack: false,
      msg: {
        workspace_id: 'W1',
        channel_id: 'C1',
        channel_type: 'channel',
        message_ts: '1700001003.000100',
        sender_id: 'U2',
        sender_name: '作者',
        text: `再看下 ${prUrl}`,
      },
      customPrContextFetcher: async () => ({
        ok: true,
        meta: 'PR #501 round 3',
        diff: smallDiff2,
        headSha: '3333333ccccccc',
        baseSha: 'aaaaaaa0000000',
        isIncremental: true,
      }),
    });

    expect(round3.result.verdict).toBe('approve_ready');
    expect(round3.result.unresolved_files).toEqual([]);
    expect(cardService.getCard(card.id)?.status).toBe('pending_review');

    // Baseline change detection: baseSha changes -> forces baseline_changed = true
    sendTurnSpy.mockResolvedValueOnce({
      turnId: 'r4',
      replyText: JSON.stringify({
        verdict: 'approve_ready',
        summary: 'rebased ok',
        issues: [],
        reviewed_files: ['src/typo.ts'],
        slack_reply: '',
      }),
    });
    const round4 = await slackService.dispatchAutomatedPrReview({
      card: cardService.getCard(card.id)!,
      prUrl,
      autoReplySlack: false,
      msg: {
        workspace_id: 'W1',
        channel_id: 'C1',
        channel_type: 'channel',
        message_ts: '1700001004.000100',
        sender_id: 'U2',
        sender_name: '作者',
        text: `rebased ${prUrl}`,
      },
      customPrContextFetcher: async () => ({
        ok: true,
        meta: 'PR #501 rebased',
        diff: smallDiff2,
        headSha: '4444444ddddddd',
        baseSha: 'bbbbbbb9999999', // base changed!
        isIncremental: false,
      }),
    });
    expect(round4.result.baseline_changed).toBe(true);
    expect(round4.result.diff_mode).toBe('full');
  });

  it('02: treats partial progress with done keyword as progress only, verifies identity/scope, preserves explicit done & waiting without self-PR review', async () => {
    const { services } = createEnv();
    const { cardService, slackService } = services;
    slackService.updateScanConfig({ user_id: 'U-ME', user_handle: 'me', user_display_name: '刘浩' });

    // Identity verification: spoofed from_user=true with wrong sender_id is rejected when user_id is configured
    expect(
      isVerifiedCurrentUser(
        { sender_id: 'U-OTHER', sender_name: '别人', from_user: true, is_bot: false },
        slackService.getScanConfig()
      )
    ).toBe(false);
    expect(
      isVerifiedCurrentUser(
        { sender_id: 'U-ME', sender_name: '刘浩', from_user: true, is_bot: false },
        slackService.getScanConfig()
      )
    ).toBe(true);

    // Partial progress unit check
    const partialEval = evaluateSlackCompletionDecision({
      text: '第一项已完成，剩下的明天继续做',
      item: {
        item_type: 'progress',
        summary: '第一项已完成，剩下的明天继续做',
        next_step: '明天处理剩余两项',
        suggested_status: 'done',
        status_reason: '第一项已完成',
      },
      isFromCurrentUser: true,
    });
    expect(partialEval.decision).toBe('progress_only');

    // End-to-end Slack ingestion: create card, then user posts partial completion -> MUST stay in_progress, NOT done
    const { card } = cardService.createCard({ title: '多子项联调任务', status: 'in_progress' });
    const partialRes = await slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700002001.000100',
          sender_id: 'U-ME',
          sender_name: '刘浩',
          from_user: true,
          text: '第一项已完成，剩下的明天再做',
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'progress',
          title: '多子项联调任务',
          summary: '第一项已完成，剩下的明天继续',
          next_step: '明天继续完成剩余工作',
          related_refs: [],
          confidence: 0.9,
          existing_card_id: card.id,
          suggested_status: 'done', // even if model mistakenly suggests done!
        },
      ],
    });
    expect(partialRes.cards_updated).toBe(1);
    expect(cardService.getCard(card.id)?.status).toBe('in_progress');

    // User posts own PR asking others to review -> blocked (waiting on others), NO self-PR review triggered!
    const selfPrSpy = vi.fn();
    const waitRes = await slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700002002.000100',
          sender_id: 'U-ME',
          sender_name: '刘浩',
          from_user: true,
          text: '已提交 PR https://github.com/org/repo/pull/888 请大家帮忙 review 一下',
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'blocker',
          title: '多子项联调任务',
          summary: '已提交 PR，等待团队 Review',
          next_step: '等待 Review',
          related_refs: [],
          confidence: 0.95,
          existing_card_id: card.id,
          pr_url: 'https://github.com/org/repo/pull/888',
          suggested_status: 'blocked',
        },
      ],
      customPrReviewer: selfPrSpy,
    });
    expect(waitRes.pr_reviews_triggered).toBe(0);
    expect(selfPrSpy).not.toHaveBeenCalled();
    expect(cardService.getCard(card.id)?.status).toBe('blocked');

    // Explicit whole-card completion by verified current user -> done
    await slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700002003.000100',
          sender_id: 'U-ME',
          sender_name: '刘浩',
          from_user: true,
          text: '已合入，全部搞定了',
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'progress',
          title: '多子项联调任务',
          summary: 'PR 已合入，任务全部完成',
          next_step: '',
          related_refs: [],
          confidence: 0.95,
          existing_card_id: card.id,
          suggested_status: 'done',
        },
      ],
    });
    expect(cardService.getCard(card.id)?.status).toBe('done');
  });

  it('03: enforces message_ts > last_ts for normal scans, preserves edits/backfills, and handles malformed/timeout/incomplete separately from empty success', async () => {
    const { services } = createEnv();
    const { slackService, codexProvider } = services;

    expect(compareSlackTs('1700000001.000100', '1700000001.000200')).toBe(-1);
    expect(compareSlackTs('1700000002.000000', '1700000001.999999')).toBe(1);

    // Seed checkpoint at 1700003000.000100 for W1:C1
    const first = await slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700003000.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 建立初始基线任务',
          mentions_user: true,
        },
      ],
    });
    expect(first.cards_created).toBe(1);

    // Normal scan receives an UNSEEN older message (ts < last_ts) -> MUST be skipped, NOT create a card
    const olderNormal = await slackService.ingestCollectorBatch({
      mode: 'normal',
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700002999.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 这是一条未见过的更早历史消息',
          mentions_user: true,
        },
      ],
    });
    expect(olderNormal.cards_created).toBe(0);
    expect(olderNormal.skipped).toBe(1);

    // Edit (revision=2) of an older message IS preserved in normal mode
    const editedOlder = await slackService.ingestCollectorBatch({
      mode: 'normal',
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700003000.000100',
          revision: 2,
          edited_at: new Date().toISOString(),
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 建立初始基线任务（已编辑补充截止时间）',
          mentions_user: true,
        },
      ],
    });
    expect(editedOlder.cards_updated).toBe(1);

    // Explicit backfill mode processes unseen older message without regressing checkpoint
    const backfillRes = await slackService.ingestCollectorBatch({
      mode: 'backfill',
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700002998.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 补录历史遗漏任务',
          mentions_user: true,
        },
      ],
    });
    expect(backfillRes.cards_created).toBe(1);
    const cp = (slackService.getScanStatus().checkpoints as Array<{ channel_id: string; last_ts: string }>).find(
      (c) => c.channel_id === 'C1'
    );
    expect(cp?.last_ts).toBe('1700003000.000100');

    // Malformed/non-JSON payload MUST throw SlackScanError('malformed'), NOT empty success!
    expect(() => parseSlackFetchPayload('Sorry, Slack MCP is unavailable right now.')).toThrow(SlackScanError);
    expect(() => parseSlackFetchPayload('{"broken":')).toThrow(SlackScanError);
    expect(parseSlackFetchPayload('[]')).toEqual({ status: 'ok', messages: [], incomplete_channels: [] });

    // Incomplete page freezes affected channel checkpoint
    const inc = parseSlackFetchPayload(
      JSON.stringify({
        messages: [
          {
            workspace_id: 'W1',
            channel_id: 'C-INC',
            channel_type: 'channel',
            message_ts: '1700004000.000100',
            sender_id: 'U2',
            sender_name: '张三',
            text: '@me 分页未完成的任务',
            mentions_user: true,
          },
        ],
        has_more: true,
        incomplete_channels: ['W1:C-INC'],
      })
    );
    expect(inc.status).toBe('incomplete');
    const incBatch = await slackService.ingestCollectorBatch({
      messages: inc.messages,
      incomplete_channels: inc.incomplete_channels,
    });
    expect(incBatch.cards_created).toBe(1);
    const incCp = (slackService.getScanStatus().checkpoints as Array<{ channel_id: string }>).find(
      (c) => c.channel_id === 'C-INC'
    );
    expect(incCp).toBeUndefined();

    // Live scan records failed_malformed & retries transient timeout safely
    codexProvider.getCapabilities().mode = 'live';
    const sendSpy = vi
      .spyOn(codexProvider, 'sendTurn')
      .mockResolvedValueOnce({ turnId: 'bad', replyText: 'NOT VALID JSON' })
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({ turnId: 'ok', replyText: '[]' });

    await expect(slackService.triggerLiveOrEmptyScan({ maxRetries: 1 })).rejects.toThrow(/非 JSON|畸形/);
    const runs1 = slackService.getScanStatus().recent_runs as Array<{ status: string }>;
    expect(runs1[0].status).toBe('failed_malformed');

    // Second call hits timeout on attempt 0, retries safely on attempt 1 and succeeds
    const retried = await slackService.triggerLiveOrEmptyScan({ maxRetries: 1 });
    expect(retried.fetched).toBe(0);
    expect(sendSpy).toHaveBeenCalledTimes(3);
  });

  it('04: separates full local access from external writes, validates Slack exact target/body, and keeps reviews read-only', async () => {
    const { services } = createEnv();
    const { cardService, sessionService, codexProvider } = services;

    // Classification checks
    expect(
      classifyServerRequestAction({
        method: 'item/fileChange/requestApproval',
        params: { path: 'src/app.ts' },
      }).category
    ).toBe('local_write');
    expect(
      classifyServerRequestAction({
        method: 'item/commandExecution/requestApproval',
        params: { command: 'npm test' },
      }).category
    ).toBe('local_write');
    expect(
      classifyServerRequestAction({
        method: 'item/commandExecution/requestApproval',
        params: { command: 'git push origin feat/x' },
      }).category
    ).toBe('external_write');
    expect(
      classifyServerRequestAction({
        method: 'item/commandExecution/requestApproval',
        params: { command: 'gh pr merge 123' },
      }).category
    ).toBe('external_write');
    expect(
      classifyServerRequestAction({
        method: 'mcpServer/elicitation/request',
        params: { serverName: 'slack', _meta: { tool_name: 'slack_send_message' } },
      })
    ).toMatchObject({ category: 'external_write', isSlackWrite: true });
    expect(
      classifyServerRequestAction({
        method: 'mcpServer/elicitation/request',
        params: { serverName: 'slack', _meta: { tool_name: 'slack_read_thread' } },
      }).category
    ).toBe('local_read');

    // Exact Slack target/body check in isSafeSlackMcpApproval
    expect(
      isSafeSlackMcpApproval(
        {
          method: 'mcpToolCall/requestApproval',
          params: {
            server: 'slack',
            tool: 'slack_send_message',
            arguments: { channel_id: 'C1', thread_ts: '1700000001.000100', message: '已确认正文' },
          },
        },
        {
          allowWrite: true,
          expectedTarget: { channel_id: 'C1', thread_ts: '1700000001.000100', text: '已确认正文' },
        }
      )
    ).toBe(true);
    expect(
      isSafeSlackMcpApproval(
        {
          method: 'mcpToolCall/requestApproval',
          params: {
            server: 'slack',
            tool: 'slack_send_message',
            arguments: { channel_id: 'C-WRONG', thread_ts: '1700000001.000100', message: '已确认正文' },
          },
        },
        {
          allowWrite: true,
          expectedTarget: { channel_id: 'C1', thread_ts: '1700000001.000100', text: '已确认正文' },
        }
      )
    ).toBe(false);
    expect(
      isSafeSlackMcpApproval(
        {
          method: 'mcpToolCall/requestApproval',
          params: {
            server: 'slack',
            tool: 'slack_send_message',
            arguments: { channel_id: 'C1', thread_ts: '1700000001.000100', message: '被篡改的正文' },
          },
        },
        {
          allowWrite: true,
          expectedTarget: { channel_id: 'C1', thread_ts: '1700000001.000100', text: '已确认正文' },
        }
      )
    ).toBe(false);

    // Review session MUST auto-decline local_write and external_write
    const { card } = cardService.createCard({ title: 'Review Read-Only Card' });
    const revSess = await sessionService.createQuestionSession({ cardId: card.id, sessionKind: 'review' });
    const respondSpy = vi.spyOn(codexProvider, 'respondToServerRequest').mockImplementation(() => {});
    codexProvider.emit('server_request', {
      requestId: 901,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: revSess.provider_thread_id, command: 'rm -rf src' },
    });
    expect(respondSpy).toHaveBeenCalledWith(901, { decision: 'decline' });
    respondSpy.mockRestore();
  });
});
