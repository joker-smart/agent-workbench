import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { isSafeReadOnlyReviewApproval, isSafeSlackMcpApproval } from '../src/server/services/slack-service.js';
import { parseNaturalLanguageStatusIntent } from '../src/shared/state-machine.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];
const openServers: http.Server[] = [];

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-daily-smoke-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir, process.cwd()],
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

function startServer(app: ReturnType<typeof createWorkbenchApp>['app']): Promise<{ server: http.Server; baseUrl: string }> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      openServers.push(server);
      const addr = server.address() as { port: number };
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

afterEach(async () => {
  while (openServers.length > 0) {
    const srv = openServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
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

describe('Daily Workflow End-to-End Smoke Suite', () => {
  it('blocks DNS rebinding / CSRF Origin, spoofed session_kind, bad permission_mode, and invalid config inputs over HTTP', async () => {
    const { app, services } = createTestEnv();
    const { baseUrl } = await startServer(app);

    const { card } = services.cardService.createCard({ title: '日常任务冒烟', status: 'planned' });

    // P0-2: Cross-origin browser request rejected with 403
    const csrfRes = await fetch(`${baseUrl}/api/cards/${card.id}/archive`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ archived: true }),
    });
    expect(csrfRes.status).toBe(403);

    // P0-4: Cannot spoof session_kind='work' via /sessions/question
    const spoofKindRes = await fetch(`${baseUrl}/api/cards/${card.id}/sessions/question`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session_kind: 'work' }),
    });
    expect(spoofKindRes.status).toBe(400);

    // H11: Unknown permission_mode rejected with 400
    const badPermRes = await fetch(`${baseUrl}/api/cards/${card.id}/sessions/start`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ permission_mode: 'danger_mode' }),
    });
    expect(badPermRes.status).toBe(400);

    // H9: String "false" for allow_remote_api rejected instead of coerced to true
    const badRuleRes = await fetch(`${baseUrl}/api/slack/rules`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        scope_type: 'channel',
        scope_id: 'C-SEC',
        scope_label: '#sec',
        allow_remote_api: 'false',
      }),
    });
    expect(badRuleRes.status).toBe(400);

    // Empty PATCH /api/worktree-policy {} rejected instead of turning off worktree guard
    const badPolicyRes = await fetch(`${baseUrl}/api/worktree-policy`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(badPolicyRes.status).toBe(400);
    expect(services.boardService.getWorktreePolicy().require_worktree_on_edit).toBe(true);
  });

  it('completes full daily card/session lifecycle: start -> negated NL -> complete -> reopen -> restart -> complete round 2', async () => {
    const { services } = createTestEnv();

    const { card } = services.cardService.createCard({ title: '实现登录态刷新', status: 'planned' });

    // Start work session -> card automatically moves to in_progress
    const started1 = await services.sessionService.startWorkSession({ cardId: card.id, skipWorktree: true });
    expect(services.cardService.getCard(card.id)!.status).toBe('in_progress');

    // Negated NL intent ("不要标记完成") must NOT close the task
    const negIntent = parseNaturalLanguageStatusIntent('先不要标记完成，再检查一下', 'pending_review');
    expect(negIntent.intent).toBe('negated_complete');
    expect(negIntent.target_status).toBeNull();

    // Round 1 completion -> moves to pending_review
    const comp1 = services.sessionService.reportAgentCompletion(started1.session.id, {
      summary: '第一轮修复完成，单测通过',
    });
    expect(comp1.deduplicated).toBe(false);
    expect(services.cardService.getCard(card.id)!.status).toBe('pending_review');

    // P0-1: Non-user (system) cannot close pending_review -> done
    expect(() =>
      services.cardService.transitionStatus(card.id, 'done', { actor_type: 'system' })
    ).toThrow();

    // User explicitly accepts -> done
    services.cardService.transitionStatus(card.id, 'done', { actor_type: 'user', explicit_user_action: true });
    expect(services.cardService.getCard(card.id)!.status).toBe('done');
    expect(services.cardService.getCard(card.id)!.completed_at).not.toBeNull();

    // H7: User reopens -> planned & clears completed_at / accepted_at
    services.cardService.transitionStatus(card.id, 'planned', { actor_type: 'user', explicit_user_action: true });
    const reopened = services.cardService.getCard(card.id)!;
    expect(reopened.status).toBe('planned');
    expect(reopened.completed_at).toBeNull();
    expect(reopened.accepted_at).toBeNull();

    // H2: Restarting work session on reopened card reuses session AND moves card back to in_progress
    const started2 = await services.sessionService.startWorkSession({ cardId: card.id, skipWorktree: true });
    expect(started2.reused).toBe(true);
    expect(services.cardService.getCard(card.id)!.status).toBe('in_progress');

    // H1: Round 2 completion MUST NOT be deduplicated -> cleanly moves to pending_review again
    const comp2 = services.sessionService.reportAgentCompletion(started2.session.id, {
      summary: '第二轮补充边界单测完成',
    });
    expect(comp2.deduplicated).toBe(false);
    expect(services.cardService.getCard(card.id)!.status).toBe('pending_review');

    // H5: Cross-card authorization grant is rejected; missing worktreePath on worktree-scoped auth is rejected
    const { card: otherCard } = services.cardService.createCard({ title: '另一张卡', status: 'planned' });
    expect(() =>
      services.sessionService.grantAuthorization({
        cardId: otherCard.id,
        sessionId: started1.session.id,
        targetPaths: ['/tmp'],
        actionCategory: 'local_file_edit',
      })
    ).toThrow(/不匹配/);

    services.sessionService.grantAuthorization({
      cardId: card.id,
      sessionId: started1.session.id,
      worktreePath: '/tmp/wt-a',
      targetPaths: ['/tmp/wt-a'],
      actionCategory: 'local_file_edit',
    });
    expect(
      services.sessionService.verifyAuthorization({
        cardId: card.id,
        sessionId: started1.session.id,
        actionCategory: 'local_file_edit',
        worktreePath: undefined,
      }).allowed
    ).toBe(false);
    expect(
      services.sessionService.verifyAuthorization({
        cardId: card.id,
        sessionId: started1.session.id,
        actionCategory: 'local_file_edit',
        worktreePath: '/tmp/wt-a',
      }).allowed
    ).toBe(true);
  });

  it('enforces P0-3 git/gh flag & MCP allowlists, P0-6/H8 LLM output sanitization, and P0-7 queued_local checkpoint freeze', async () => {
    const { services } = createTestEnv();

    // P0-3: Dangerous git/gh flags rejected
    expect(
      isSafeReadOnlyReviewApproval({
        method: 'commandExecution/requestApproval',
        params: { command: 'git diff --output=/tmp/pwned' },
      })
    ).toBe(false);
    expect(
      isSafeReadOnlyReviewApproval({
        method: 'commandExecution/requestApproval',
        params: { command: 'git diff --no-index /etc/hosts /dev/null' },
      })
    ).toBe(false);
    expect(
      isSafeReadOnlyReviewApproval({
        method: 'commandExecution/requestApproval',
        params: { command: 'gh pr view 10 --web' },
      })
    ).toBe(false);
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpToolCall/requestApproval', params: { server: 'slack', tool: 'slack_delete_message' } },
        { allowWrite: true }
      )
    ).toBe(false);

    // P0-6 & H8: Invalid LLM priority, fabricated existing_card_id, and fabricated pr_url are safely neutralized
    const { card: unrelatedCard } = services.cardService.createCard({ title: '无关卡片', status: 'planned' });
    const res = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-LLM',
          channel_type: 'channel',
          message_ts: '1700009000.000100',
          sender_id: 'U5',
          sender_name: '产品',
          text: '@me 请排查导出按钮点击无响应',
          mentions_user: true,
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'todo',
          title: '排查导出按钮无响应',
          summary: '用户反馈点击导出无响应',
          next_step: '复现并修复',
          priority: 'URGENT!' as never,
          related_refs: [],
          confidence: 0.9,
          existing_card_id: 'non-existent-card',
          pr_url: 'https://github.com/evil/repo/pull/999', // fabricated URL not in message text
        },
      ],
      customPrReviewer: async () => {
        throw new Error('Fabricated PR URL should never trigger PR review');
      },
    });
    expect(res.cards_created).toBe(1);
    expect(res.pr_reviews_triggered).toBe(0);
    expect(services.cardService.getCard(unrelatedCard.id)!.comment_count).toBe(0);
    const createdCard = services.cardService.getCard(res.created_card_ids[0])!;
    expect(['P0', 'P1', 'P2', 'P3']).toContain(createdCard.priority);
    expect(createdCard.source_refs.some((s) => s.url?.includes('evil/repo'))).toBe(false);

    // P0-7: queued_local message must NOT advance channel checkpoint
    services.boardService.updateModelProfile('profile-slack-default', {
      base_url: 'https://api.openai.com/v1',
      allow_remote_api: false,
    });
    const qRes = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-QLOCAL',
          channel_type: 'channel',
          message_ts: '1700009900.000100',
          sender_id: 'U5',
          sender_name: '运维',
          text: '@me 检查内网告警',
          mentions_user: true,
        },
      ],
    });
    expect(qRes.queued_local_count).toBe(1);
    const cps = services.slackService.getScanStatus().checkpoints as Array<{ channel_id: string }>;
    expect(cps.find((c) => c.channel_id === 'C-QLOCAL')).toBeUndefined();
  });
});
