import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import type { SlackMcpToolInvoker } from '../src/server/services/slack-collector.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-p3-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'p3-secret',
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

describe('Phase 3 Automation, PR Tracking, Resumable Workflows & Knowledge Drafts (Features 10-13)', () => {
  it('10: code-driven SlackCollector handles pagination, cursors, validation, dedup, retries, mentions/DMs/own/threads while retaining model triage', async () => {
    const { services } = createEnv();
    const { slackService, cardService } = services;

    let searchAttempt = 0;
    const invoker: SlackMcpToolInvoker = {
      async readUserProfile() {
        return { user_id: 'U-ME', display_name: '刘浩' };
      },
      async searchMessages(params) {
        searchAttempt++;
        // Simulate transient timeout on first mentions page -> code collector retries safely!
        if (params.stream === 'mentions' && !params.cursor && searchAttempt === 1) {
          throw new Error('503 service unavailable');
        }
        if (params.stream === 'mentions' && !params.cursor) {
          return {
            messages: [
              {
                workspace_id: 'W1',
                channel_id: 'C1',
                message_ts: '1700010001.000100',
                thread_ts: '1700010000.000100',
                sender_id: 'U-ALICE',
                sender_name: 'Alice',
                text: '<@U-ME> 请修复订单导出超时问题',
              },
            ],
            next_cursor: 'page-2',
            has_more: true,
          };
        }
        if (params.stream === 'mentions' && params.cursor === 'page-2') {
          return {
            messages: [
              // Duplicate of page 1 message -> deduped in collector!
              {
                workspace_id: 'W1',
                channel_id: 'C1',
                message_ts: '1700010001.000100',
                thread_ts: '1700010000.000100',
                sender_id: 'U-ALICE',
                sender_name: 'Alice',
                text: '<@U-ME> 请修复订单导出超时问题',
              },
            ],
            next_cursor: null,
            has_more: false,
          };
        }
        if (params.stream === 'dm') {
          return {
            messages: [
              {
                workspace_id: 'W1',
                channel_id: 'D999',
                channel_type: 'dm',
                message_ts: '1700010002.000100',
                sender_id: 'U-BOB',
                sender_name: 'Bob',
                text: '私聊同步：帮看下 Redis 内存告警',
              },
            ],
            has_more: false,
          };
        }
        return {
          messages: [
            {
              workspace_id: 'W1',
              channel_id: 'C1',
              message_ts: '1700010003.000100',
              sender_id: 'U-ME',
              sender_name: '刘浩',
              text: '我先排查一下慢查询',
            },
          ],
          has_more: false,
        };
      },
      async readThread() {
        return {
          messages: [{ text: '原线程首条：线上订单导出接口响应超过 30 秒' }],
        };
      },
    };

    const res = await slackService.collectViaCodeCollector(invoker, {
      fetchOriginalThreads: true,
      maxPagesPerStream: 3,
      maxRetries: 2,
    });

    expect(res.collector_stats.user_id).toBe('U-ME');
    expect(res.collector_stats.retries_used).toBe(1);
    expect(res.collector_stats.deduped_in_collector).toBe(1);
    expect(res.cards_created).toBeGreaterThanOrEqual(2);
    // Thread root context was enriched onto the mention message
    const cards = cardService.listCards({});
    expect(cards.some((c) => c.title.includes('订单导出超时'))).toBe(true);
    expect(cards.some((c) => c.title.includes('Redis 内存告警'))).toBe(true);
    // Auto-persisted user_id into scan config
    expect(slackService.getScanConfig().user_id).toBe('U-ME');

    // Second run: cached user_id skips readUserProfile, mentions passes query, edited message & backfill bypass checkpoint
    let profileCalls = 0;
    const seenMentionQueries: Array<string | undefined> = [];
    const secondInvoker: SlackMcpToolInvoker = {
      async readUserProfile() {
        profileCalls++;
        return { user_id: 'U-ME' };
      },
      async searchMessages(params) {
        if (params.stream === 'mentions') {
          seenMentionQueries.push(params.query);
          return {
            messages: [
              {
                workspace_id: 'W1',
                channel_id: 'C1',
                message_ts: '1700009999.000100', // older than checkpoint 1700010003.000100
                edited: { user: 'U-ALICE', ts: '1700010099.000100' },
                sender_id: 'U-ALICE',
                sender_name: 'Alice',
                text: '<@U-ME> 补充 @你：请检查库存扣减幂等性',
              },
            ],
            has_more: false,
          };
        }
        return { messages: [], has_more: false };
      },
    };
    const res2 = await slackService.collectViaCodeCollector(secondInvoker, { fetchOriginalThreads: false });
    expect(profileCalls).toBe(0);
    expect(seenMentionQueries).toEqual(['<@U-ME>']);
    expect(res2.cards_created).toBe(1);
    expect(cardService.listCards({}).some((c) => c.title.includes('库存扣减幂等性'))).toBe(true);
  });

  it('11: tracks GitHub PR, CI checks, review approval, merge and deployment distinctly against card & current commit', async () => {
    const { services } = createEnv();
    const { cardService, prStatusService } = services;
    const prUrl = 'https://github.com/org/repo/pull/777';

    const { card } = cardService.createCard({
      title: '支付幂等修复 PR #777',
      source_refs: [
        {
          id: 'src-pr-777',
          source_system: 'github',
          label: 'PR #777',
          url: prUrl,
          added_at: new Date().toISOString(),
        },
      ],
    });

    // Record a card PR review event at commit sha1111
    cardService.addComment(card.id, 'PR Review 完成', {
      actor_type: 'agent',
      actor_name: 'PR Review Agent',
      source: 'slack_pr_review',
      related_object: { pr_url: prUrl, head_sha: 'sha1111aaaa' },
    });

    // Sync 1: checks passing, approved on OLD sha1111aaaa, head moved to sha2222bbbb -> approval is stale (pending) & commit_matches_review is false!
    const snap1 = await prStatusService.syncCardPrStatus(card.id, {
      prUrl,
      customFetcher: async () => ({
        head_sha: 'sha2222bbbb',
        base_sha: 'base0000',
        state: 'OPEN',
        mergeable: 'MERGEABLE',
        checks: [
          { name: 'unit-tests', status: 'completed', conclusion: 'success', head_sha: 'sha2222bbbb' },
          { name: 'typecheck', status: 'completed', conclusion: 'success', head_sha: 'sha2222bbbb' },
        ],
        reviews: [{ state: 'APPROVED', author: 'reviewer1', commit_oid: 'sha1111aaaa' }],
        deployments: [],
      }),
    });

    expect(snap1.checks_status).toBe('passing');
    expect(snap1.approval_status).toBe('pending'); // stale approval for old commit!
    expect(snap1.merge_status).toBe('mergeable');
    expect(snap1.deployment_status).toBe('not_deployed');
    expect(snap1.commit_matches_review).toBe(false);

    // Sync 2: approved on current sha2222bbbb, merged, and deployed to production
    const snap2 = await prStatusService.syncCardPrStatus(card.id, {
      prUrl,
      customFetcher: async () => ({
        head_sha: 'sha2222bbbb',
        base_sha: 'base0000',
        state: 'MERGED',
        merged_at: new Date().toISOString(),
        merge_commit_sha: 'merge9999',
        checks: [{ name: 'unit-tests', status: 'completed', conclusion: 'success', head_sha: 'sha2222bbbb' }],
        reviews: [{ state: 'APPROVED', author: 'reviewer1', commit_oid: 'sha2222bbbb' }],
        deployments: [{ environment: 'production', state: 'success', sha: 'merge9999' }],
      }),
    });

    expect(snap2.approval_status).toBe('approved');
    expect(snap2.approvers).toEqual(['reviewer1']);
    expect(snap2.merge_status).toBe('merged');
    expect(snap2.deployment_status).toBe('deployed');
    expect(snap2.deployment_env).toBe('production');
    expect(prStatusService.listCardPrStatuses(card.id)).toHaveLength(1);
  });

  it('12: resumable code-defined workflow checkpoints steps, pauses on human confirmation, retries failures, and NEVER replays completed side effects', async () => {
    const { services } = createEnv();
    const { workflowService } = services;

    let step1SideEffectCount = 0;
    let step2GateSideEffectCount = 0;
    let step3Attempts = 0;

    workflowService.registerWorkflow({
      name: 'release_pipeline_test',
      description: '测试可恢复工作流',
      steps: [
        {
          id: 'step1_prepare',
          name: '准备产物（副作用）',
          side_effect: true,
          execute: async () => {
            step1SideEffectCount++;
            return { artifact: 'build-1' };
          },
        },
        {
          id: 'step2_confirm',
          name: '人工确认发布',
          requires_confirmation: true,
          side_effect: true,
          execute: async (ctx) => {
            step2GateSideEffectCount++;
            return { approved_artifact: (ctx.outputs.step1_prepare as { artifact: string }).artifact };
          },
        },
        {
          id: 'step3_publish',
          name: '执行发布（首次失败，重试成功）',
          side_effect: true,
          max_retries: 0,
          execute: async () => {
            step3Attempts++;
            if (step3Attempts === 1) {
              throw new Error('transient publish error');
            }
            return { published: true };
          },
        },
      ],
    });

    // Start -> runs step1, pauses at step2 waiting_confirmation
    const run1 = await workflowService.startRun({ workflowName: 'release_pipeline_test' });
    expect(run1.status).toBe('waiting_confirmation');
    expect(run1.current_step_id).toBe('step2_confirm');
    expect(step1SideEffectCount).toBe(1);
    expect(step2GateSideEffectCount).toBe(0);

    // Confirm step2 -> executes step2, fails at step3; step1 MUST NOT be replayed!
    const run2 = await workflowService.confirmStep(run1.id, 'step2_confirm', { approved: true });
    expect(run2.status).toBe('failed');
    expect(run2.current_step_id).toBe('step3_publish');
    expect(step1SideEffectCount).toBe(1);
    expect(step2GateSideEffectCount).toBe(1);
    expect(step3Attempts).toBe(1);

    // Resume -> retries ONLY step3 and succeeds; step1 & step2 MUST NOT be replayed!
    const run3 = await workflowService.resumeRun(run1.id);
    expect(run3.status).toBe('completed');
    expect(step1SideEffectCount).toBe(1);
    expect(step2GateSideEffectCount).toBe(1);
    expect(step3Attempts).toBe(2);

    // Re-confirming an already completed step is idempotent
    const run4 = await workflowService.confirmStep(run1.id, 'step2_confirm', { approved: true });
    expect(run4.status).toBe('completed');
    expect(step2GateSideEffectCount).toBe(1);
  });

  it('13: extracts redacted project knowledge drafts from completed tasks and requires explicit user confirmation before publishing', async () => {
    const { dir, services } = createEnv();
    const { cardService, knowledgeService } = services;

    const { card } = cardService.createCard({
      title: '重构鉴权中间件',
      summary: '统一 JWT 与本地令牌校验',
      status: 'in_progress',
      source_refs: [
        {
          id: 'src-gh-1',
          source_system: 'github',
          label: 'PR #901',
          url: 'https://github.com/org/repo/pull/901',
          added_at: new Date().toISOString(),
        },
      ],
    });

    // Incomplete card rejected by default
    expect(() => knowledgeService.extractDraftFromCard(card.id)).toThrow(/已完成/);

    cardService.addComment(card.id, '决定：确认采用滑动窗口刷新方案，不存储明文 token=sk-secretvalue123456789');
    cardService.addComment(card.id, '验证：所有 42 个单元测试通过，已审 SHA abc1234');
    cardService.addComment(card.id, '遗留：后续需要补充 Redis 集群故障演练 TODO');
    cardService.transitionStatus(card.id, 'done', {
      actor_type: 'user',
      explicit_user_action: true,
      reason: '验收通过并合入',
    });

    const draft = knowledgeService.extractDraftFromCard(card.id);
    expect(draft.status).toBe('draft');
    expect(draft.sources).toHaveLength(1);
    expect(draft.decisions.some((d) => d.includes('滑动窗口刷新方案'))).toBe(true);
    expect(draft.evidence.some((e) => e.includes('42 个单元测试通过'))).toBe(true);
    expect(draft.open_issues.some((o) => o.includes('Redis 集群故障演练'))).toBe(true);
    // Secrets redacted
    expect(draft.markdown_body).not.toContain('sk-secretvalue123456789');
    expect(draft.markdown_body).toContain('[REDACTED_API_KEY]');

    // Publishing without confirm: true MUST be rejected
    expect(() => knowledgeService.confirmAndPublishDraft(draft.id, { confirm: false })).toThrow(/明确确认/);

    // Publishing with confirm: true writes file inside allowedRoots & marks published idempotently
    const outPath = path.join(dir, 'docs', 'auth-refactor.md');
    const pub1 = knowledgeService.confirmAndPublishDraft(draft.id, {
      confirm: true,
      confirmedBy: '我',
      targetPath: outPath,
    });
    expect(pub1.alreadyPublished).toBe(false);
    expect(pub1.draft.status).toBe('published');
    expect(fs.existsSync(outPath)).toBe(true);
    expect(fs.readFileSync(outPath, 'utf8')).toContain('重构鉴权中间件');

    const pub2 = knowledgeService.confirmAndPublishDraft(draft.id, { confirm: true });
    expect(pub2.alreadyPublished).toBe(true);
  });
});
