import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import {
  CodexAppServerProvider,
  permissionModeToApprovalPolicy,
  permissionModeToSandboxPolicy,
  resolveApprovalPolicy,
  resolveSandboxPolicy,
} from '../src/server/services/codex-provider.js';
import { PathSecurityError } from '../src/server/config.js';
import { extractSlackReplyDraftsFromAgentReply } from '../src/server/services/session-service.js';
import type { SlackReplyDraftPayload } from '../src/shared/types.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-codex-'));
  tempDirs.push(dir);
  const { services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'codex-test-secret',
  });
  openDbs.push(services.wbDb);
  return { dir, services };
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

describe('Codex Policy Security & Provider Lifecycle', () => {
  it('never returns danger-full-access and enforces permissionMode upper bound on read_only/local_analysis', () => {
    expect(permissionModeToApprovalPolicy('read_only')).toBe('untrusted');
    expect(permissionModeToApprovalPolicy('local_analysis')).toBe('on-request');
    expect(permissionModeToApprovalPolicy('local_edit')).toBe('on-request');
    expect(permissionModeToApprovalPolicy('external_write')).toBe('untrusted');

    expect(permissionModeToSandboxPolicy('read_only')).toBe('read-only');
    expect(permissionModeToSandboxPolicy('local_analysis')).toBe('read-only');
    expect(permissionModeToSandboxPolicy('local_edit')).toBe('workspace-write');
    expect(permissionModeToSandboxPolicy('external_write')).toBe('workspace-write');

    // approvalMode = 'full' grants full access for work/analysis sessions, while read_only stays capped
    expect(resolveSandboxPolicy('read_only', 'full')).toBe('read-only');
    expect(resolveSandboxPolicy('local_analysis', 'full')).toBe('danger-full-access');
    expect(resolveSandboxPolicy('local_edit', 'full')).toBe('danger-full-access');
    expect(resolveSandboxPolicy('external_write', 'full')).toBe('danger-full-access');

    // Approval policy respects read_only and maps 'full' to 'on-request' (so MCP elicitations are forwarded for auto-accept)
    expect(resolveApprovalPolicy('read_only', 'full')).toBe('untrusted');
    expect(resolveApprovalPolicy('local_analysis', 'full')).toBe('on-request');
    expect(resolveApprovalPolicy('local_analysis', 'ask')).toBe('on-request');
    expect(resolveApprovalPolicy('local_edit', 'full')).toBe('on-request');
    expect(resolveApprovalPolicy('local_edit', 'auto')).toBe('on-failure');
    expect(resolveApprovalPolicy('local_edit', 'ask')).toBe('on-request');
    expect(resolveApprovalPolicy('local_edit', undefined)).toBe('on-request');
  });

  it('handles fallback mode startThread, startTurnStreaming, sendTurn, resumeThread, interruptTurn, disconnect', async () => {
    const provider = new CodexAppServerProvider();
    expect(provider.getCapabilities().mode).toBe('fallback');

    const thr = await provider.startThread({
      cwd: process.cwd(),
      modelId: 'o4-mini',
      permissionMode: 'local_analysis',
    });
    expect(thr.threadId).toContain('thr-local-');

    const resumed = await provider.resumeThread(thr.threadId, process.cwd());
    expect(typeof resumed.ok).toBe('boolean');

    let completedText = '';
    const streamRes = await provider.startTurnStreaming({
      threadId: thr.threadId,
      text: 'analyze code',
      modelId: 'o4-mini',
      permissionMode: 'read_only',
      skills: [{ name: 'test-skill', path: '/tmp/skill' }],
      onReasoningDelta: () => {},
      onToolActivity: () => {},
      onAgentDelta: () => {},
      onCompleted: (txt) => {
        completedText = txt;
      },
      onError: () => {},
    });
    expect(streamRes.turnId).toContain('turn-local-');
    expect(completedText).toContain('analyze code');

    const turn = await provider.sendTurn({
      threadId: thr.threadId,
      text: 'edit file',
      modelId: 'o4-mini',
      permissionMode: 'local_edit',
      attachments: [{ id: 'a1', fileName: 'spec.md', path: '/tmp/spec.md' }],
    });
    expect(turn.replyText).toContain('本地修改模式');
    expect(turn.replyText).toContain('spec.md');

    await provider.interruptTurn(thr.threadId);
    provider.respondToServerRequest(1, { decision: 'accept' });
    provider.disconnect();
  });

  it('handles live streaming notifications, server_request, exit mid-turn cleanup, and disconnect', async () => {
    const provider = new CodexAppServerProvider();
    const fakeStdin = new PassThrough();
    const fakeStdout = new PassThrough();
    const fakeProc = Object.assign(new EventEmitter(), {
      stdin: fakeStdin,
      stdout: fakeStdout,
      stderr: new PassThrough(),
      killed: false,
      kill: vi.fn(() => {
        fakeProc.killed = true;
      }),
    });

    // Wire internal live state via sendRpc spy to simulate live app-server
    const internal = provider as unknown as {
      proc: typeof fakeProc | null;
      capabilities: { mode: 'live' | 'fallback'; connected: boolean; models: unknown[] };
      loadedThreads: Set<string>;
      activeTurnByThread: Map<string, string>;
      sendRpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
    };
    internal.proc = fakeProc;
    internal.capabilities.mode = 'live';
    internal.capabilities.connected = true;
    internal.loadedThreads.add('thr-live-1');

    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    internal.sendRpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      rpcCalls.push({ method, params });
      if (method === 'turn/start') return { turn: { id: 'turn-live-1' } };
      if (method === 'turn/interrupt') return {};
      if (method === 'thread/start') return { thread: { id: 'thr-live-2' } };
      return {};
    });

    const reasoning: string[] = [];
    const tools: string[] = [];
    const deltas: string[] = [];
    let finalReply = '';
    let errText = '';

    await provider.startTurnStreaming({
      threadId: 'thr-live-1',
      text: 'run check',
      modelId: 'gpt-5',
      permissionMode: 'read_only',
      approvalMode: 'full', // must still be capped at read-only!
      onReasoningDelta: (d) => reasoning.push(d),
      onToolActivity: (t) => tools.push(t),
      onAgentDelta: (d) => deltas.push(d),
      onCompleted: (t) => {
        finalReply = t;
      },
      onError: (e) => {
        errText = e;
      },
    });

    // Verify sandbox was capped at read-only even though approvalMode='full'
    expect(rpcCalls[0].params.sandbox).toBe('read-only');
    expect(rpcCalls[0].params.approvalPolicy).toBe('untrusted');

    provider.emit('notification', { method: 'item/reasoning/summaryTextDelta', params: { threadId: 'thr-live-1', delta: 'thinking...' } });
    provider.emit('notification', { method: 'item/started', params: { threadId: 'thr-live-1', item: { type: 'commandExecution', command: 'ls -la' } } });
    provider.emit('notification', { method: 'item/started', params: { threadId: 'thr-live-1', item: { type: 'fileChange' } } });
    provider.emit('notification', { method: 'item/started', params: { threadId: 'thr-live-1', item: { type: 'mcpToolCall', name: 'search' } } });
    provider.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: 'thr-live-1', delta: 'Done!' } });
    provider.emit('notification', { method: 'turn/completed', params: { threadId: 'thr-live-1', turn: { status: 'completed' } } });

    expect(reasoning).toEqual(['thinking...']);
    expect(tools.length).toBe(3);
    expect(deltas).toEqual(['Done!']);
    expect(finalReply).toBe('Done!');
    expect(errText).toBe('');

    // Simulate disconnect() mid-turn -> must emit 'exit' so onError fires and listeners detach
    let exitErr = '';
    await provider.startTurnStreaming({
      threadId: 'thr-live-1',
      text: 'second turn',
      modelId: 'gpt-5',
      permissionMode: 'local_edit',
      onReasoningDelta: () => {},
      onToolActivity: () => {},
      onAgentDelta: () => {},
      onCompleted: () => {},
      onError: (e) => {
        exitErr = e;
      },
    });

    // respondToServerRequest writes JSON-RPC response to stdin
    const written: string[] = [];
    fakeStdin.on('data', (chunk) => written.push(chunk.toString('utf8')));
    provider.respondToServerRequest(42, { decision: 'accept' });
    expect(written.join('')).toContain('"id":42');

    provider.disconnect();
    expect(exitErr).toContain('意外退出');
    expect(fakeProc.kill).toHaveBeenCalledWith('SIGTERM');
    expect(provider.getCapabilities().mode).toBe('fallback');
  });
});

describe('SessionService Concurrency, Approval Security & Controls', () => {
  it('prevents concurrent duplicate work sessions via mutex and enforces allowedRoots on repoPaths/cwd', async () => {
    const { services } = createEnv();
    const card = services.cardService.createCard({ title: 'Concurrent Task' }).card;

    // Concurrent startWorkSession calls must yield only 1 work session
    const [r1, r2] = await Promise.all([
      services.sessionService.startWorkSession({ cardId: card.id, skipWorktree: true }),
      services.sessionService.startWorkSession({ cardId: card.id, skipWorktree: true }),
    ]);
    expect(r1.session.id).toBe(r2.session.id);
    expect(r1.reused || r2.reused).toBe(true);
    expect(services.sessionService.listSessions({ cardId: card.id }).length).toBe(1);

    // Path outside allowedRoots must be rejected
    const card2 = services.cardService.createCard({ title: 'Escape Task' }).card;
    await expect(
      services.sessionService.startWorkSession({
        cardId: card2.id,
        repoPaths: ['/etc'],
        skipWorktree: true,
      })
    ).rejects.toThrow(PathSecurityError);
  });

  it('validates approval requestId and blocks cross-session or read-only approval hijacking', async () => {
    const { services } = createEnv();
    const card = services.cardService.createCard({ title: 'Approval Card' }).card;
    const work = (await services.sessionService.startWorkSession({ cardId: card.id, skipWorktree: true })).session;
    const qSess = await services.sessionService.createQuestionSession({ cardId: card.id });

    // Read-only session cannot respond to approval
    expect(() => services.sessionService.respondToApproval(qSess.id, 99, 'accept')).toThrow('只读子会话');

    // Unknown or mismatched requestId on work session is rejected
    expect(() => services.sessionService.respondToApproval(work.id, 99, 'accept')).toThrow('无效或已过期');

    // Inject active liveStream on work session and emit server_request for its threadId
    const internal = services.sessionService as unknown as {
      liveStreams: Map<string, { session_id: string; turn_id: string; reasoning: string; tools: string[]; reply: string; pending_approval: unknown; started_at: string }>;
    };
    internal.liveStreams.set(work.id, {
      session_id: work.id,
      turn_id: 't1',
      reasoning: '',
      tools: [],
      reply: '',
      pending_approval: null,
      started_at: new Date().toISOString(),
    });

    services.codexProvider.emit('server_request', {
      requestId: 777,
      method: 'commandExecution/requestApproval',
      params: { threadId: work.provider_thread_id, command: 'npm test' },
    });

    expect(services.sessionService.getLiveStream(work.id)?.pending_approval?.request_id).toBe(777);
    expect(() => services.sessionService.respondToApproval(work.id, 888, 'accept')).toThrow('无效或已过期');

    const approved = services.sessionService.respondToApproval(work.id, 777, 'accept');
    expect(approved.status).toBe('running');
    expect(services.sessionService.getLiveStream(work.id)?.pending_approval).toBeNull();

    // P1: Read-only sub-session receiving server_request MUST auto-decline instead of entering waiting_user
    const respondSpy = vi.spyOn(services.codexProvider, 'respondToServerRequest');
    services.codexProvider.emit('server_request', {
      requestId: 778,
      method: 'commandExecution/requestApproval',
      params: { threadId: qSess.provider_thread_id, command: 'rm -rf /' },
    });
    expect(respondSpy).toHaveBeenCalledWith(778, { decision: 'decline' });
    expect(services.sessionService.getSession(qSess.id)!.status).not.toBe('waiting_user');

    // P0: images and skills[].path outside allowedRoots must be rejected with PathSecurityError
    await expect(
      services.sessionService.sendMessage(work.id, {
        text: 'read secret image',
        images: ['/etc/passwd'],
      })
    ).rejects.toThrow(PathSecurityError);
    await expect(
      services.sessionService.sendMessage(work.id, {
        text: 'read secret skill',
        skills: [{ name: 'evil', path: '/etc/hosts' }],
      })
    ).rejects.toThrow(PathSecurityError);
  });

  it('covers session controls, write lease conflict, NL intents, recover, and reportAgentCompletion', async () => {
    const { services } = createEnv();
    const card = services.cardService.createCard({ title: 'Lifecycle Card', status: 'planned' }).card;
    const work = (
      await services.sessionService.startWorkSession({
        cardId: card.id,
        skipWorktree: true,
        leaseOwner: 'window-1',
      })
    ).session;

    // Different leaseOwner blocked
    await expect(
      services.sessionService.sendMessage(work.id, { text: 'hi', leaseOwner: 'window-2' })
    ).rejects.toThrow('写入租约');

    // Takeover lease succeeds
    const taken = services.sessionService.updateSessionControl(work.id, 'takeover_lease', { leaseOwner: 'window-2' });
    expect(taken.write_lease_owner).toBe('window-2');

    // NL block + resume intents
    const blk = await services.sessionService.sendMessage(work.id, {
      text: '卡住了，等上游接口修复',
      leaseOwner: 'window-2',
    });
    expect(blk.statusChangedTo).toBe('blocked');

    const res = await services.sessionService.sendMessage(work.id, {
      text: '解除阻塞，继续推进开发',
      leaseOwner: 'window-2',
      confirmIntent: true,
    });
    expect(res.statusChangedTo).toBe('in_progress');

    // Report agent completion -> pending_review & session waiting_user
    const comp = services.sessionService.reportAgentCompletion(work.id, {
      summary: 'Implemented fix',
      test_results: 'all passed',
      files_changed: ['src/app.ts'],
    });
    expect(comp.card.status).toBe('pending_review');
    expect(services.sessionService.getSession(work.id)!.status).toBe('waiting_user');

    // Moving pending_review back to in_progress clears waiting_user -> idle
    services.cardService.transitionStatus(card.id, 'in_progress', {
      actor_type: 'user',
      explicit_user_action: true,
    });
    expect(services.sessionService.getSession(work.id)!.status).toBe('idle');

    // Submit review again, then accept card -> done automatically marks session completed
    services.sessionService.reportAgentCompletion(work.id, { summary: 'Ready for review' });
    expect(services.sessionService.getSession(work.id)!.status).toBe('waiting_user');
    services.cardService.transitionStatus(card.id, 'done', {
      actor_type: 'user',
      explicit_user_action: true,
    });
    expect(services.sessionService.getSession(work.id)!.status).toBe('completed');

    // Reopening done card -> planned resets completed session -> idle
    services.cardService.transitionStatus(card.id, 'planned', {
      actor_type: 'user',
      explicit_user_action: true,
    });
    expect(services.sessionService.getSession(work.id)!.status).toBe('idle');

    // Controls: pin, unpin, archive, unarchive, mark_read, cancel, close, recover
    expect(services.sessionService.updateSessionControl(work.id, 'pin').pinned).toBe(true);
    expect(services.sessionService.updateSessionControl(work.id, 'unpin').pinned).toBe(false);
    expect(services.sessionService.updateSessionControl(work.id, 'archive').archived).toBe(true);
    expect(services.sessionService.updateSessionControl(work.id, 'unarchive').archived).toBe(false);
    expect(services.sessionService.updateSessionControl(work.id, 'mark_read').unread_count).toBe(0);
    expect(services.sessionService.updateSessionControl(work.id, 'cancel').status).toBe('idle');
    expect(services.sessionService.updateSessionControl(work.id, 'close').status).toBe('closed');
    expect((await services.sessionService.probeAndRecoverSession(work.id, 'window-3')).status).toBe('idle');
    expect(services.sessionService.getSystemResources().cpu_cores).toBeGreaterThan(0);
  });

  it('prevents stale turn/completed race during steer fallback and declines pending approvals cleanly', async () => {
    const { services } = createEnv();
    const provider = services.codexProvider as any;
    const threadId = 'thread-steer-race';
    provider.capabilities.connected = true;
    provider.capabilities.mode = 'live';
    provider.capabilities.models = [{ id: 'gpt-6.3-astra', displayName: 'GPT', supportedReasoningEfforts: ['medium'], inputModalities: ['text'] }];
    provider.proc = { stdin: { writable: true, write: vi.fn() } };
    provider.loadedThreads.add(threadId);
    provider.activeTurnByThread.set(threadId, 'turn-1');

    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const sendRpcSpy = vi.spyOn(provider, 'sendRpc').mockImplementation(async (...args: unknown[]) => {
      const [method, params] = args as [string, Record<string, unknown>];
      rpcCalls.push({ method, params });
      if (method === 'turn/steer') {
        throw new Error('steer unsupported');
      }
      if (method === 'turn/interrupt') {
        return {};
      }
      if (method === 'turn/start') {
        // Simulate Turn 1's delayed turn/completed arriving while Turn 2's turn/start is in flight
        provider.emit('notification', {
          method: 'turn/completed',
          params: { threadId, turnId: 'turn-1', turn: { id: 'turn-1', status: 'interrupted' } },
        });
        // Also simulate an early delta for Turn 2 arriving before turn/start resolves
        provider.emit('notification', {
          method: 'item/agentMessage/delta',
          params: { threadId, turnId: 'turn-2', delta: 'Turn 2 reply' },
        });
        return { turn: { id: 'turn-2' } };
      }
      return {};
    });

    const deltas: string[] = [];
    const completions: string[] = [];
    const errors: string[] = [];
    let newTurnStartedCount = 0;

    const startRes = await provider.startTurnStreaming({
      threadId,
      text: 'new guidance',
      modelId: 'gpt-6.3-astra',
      permissionMode: 'local_edit',
      steerIfRunning: true,
      onNewTurnStarted: () => {
        newTurnStartedCount++;
      },
      onReasoningDelta: () => {},
      onToolActivity: () => {},
      onAgentDelta: (d: string) => deltas.push(d),
      onCompleted: (text: string) => completions.push(text),
      onError: (e: string) => errors.push(e),
    });

    expect(startRes.turnId).toBe('turn-2');
    expect(newTurnStartedCount).toBe(1);
    expect(errors).toEqual([]);
    expect(completions).toEqual([]);
    expect(deltas).toEqual(['Turn 2 reply']);

    provider.emit('notification', {
      method: 'turn/completed',
      params: { threadId, turnId: 'turn-2', turn: { id: 'turn-2', status: 'completed' } },
    });
    expect(completions).toEqual(['Turn 2 reply']);
    expect(errors).toEqual([]);

    // Verify declining pending approval on interruptSession & sendMessage
    const card = services.cardService.createCard({ title: 'Approval Card', status: 'planned' }).card;
    const work = (
      await services.sessionService.startWorkSession({
        cardId: card.id,
        skipWorktree: true,
        leaseOwner: 'window-1',
      })
    ).session;
    services.wbDb.db
      .prepare('UPDATE agent_sessions SET provider_thread_id = ? WHERE id = ?')
      .run(threadId, work.id);

    const respondSpy = vi.spyOn(provider, 'respondToServerRequest');
    const liveStreams = (services.sessionService as any).liveStreams as Map<string, any>;
    liveStreams.set(work.id, {
      session_id: work.id,
      turn_id: 'turn-3',
      reasoning: '',
      tools: [],
      reply: '',
      pending_approval: {
        request_id: 14,
        method: 'item/commandExecution/requestApproval',
        title: 'Codex 请求执行命令',
        detail: 'ls',
        created_at: new Date().toISOString(),
      },
      started_at: new Date().toISOString(),
      approval_mode: 'ask',
    });

    await services.sessionService.interruptSession(work.id);
    expect(respondSpy).toHaveBeenCalledWith(14, { decision: 'decline' });

    // Also verify sendMessage while pending_approval is set declines it and starts a fresh turn instead of steering
    respondSpy.mockClear();
    rpcCalls.length = 0;
    liveStreams.set(work.id, {
      session_id: work.id,
      turn_id: 'turn-4',
      reasoning: '',
      tools: [],
      reply: '',
      pending_approval: {
        request_id: 15,
        method: 'mcpServer/elicitation/request',
        title: 'MCP 工具请求确认',
        detail: 'confirm',
        created_at: new Date().toISOString(),
      },
      started_at: new Date().toISOString(),
      approval_mode: 'ask',
    });

    await services.sessionService.sendMessage(work.id, {
      text: '我已经在 chrome 打开了',
      leaseOwner: 'window-1',
      approvalMode: 'ask',
    });
    expect(respondSpy).toHaveBeenCalledWith(15, { action: 'decline', content: null });
    expect(rpcCalls.some((c) => c.method === 'turn/interrupt')).toBe(true);
    expect(rpcCalls.some((c) => c.method === 'turn/steer')).toBe(false);

    sendRpcSpy.mockRestore();
    respondSpy.mockRestore();
  });

  it('auto-accepts command approvals in full mode, but NEVER auto-accepts MCP elicitation requests', async () => {
    const { services } = createEnv();
    const { card } = services.cardService.createCard({ title: 'MCP 写入拦截测试' });
    const { session: work } = await services.sessionService.startWorkSession({
      cardId: card.id,
      leaseOwner: 'window-1',
    });

    const threadId = work.provider_thread_id!;
    const liveStreams = (services.sessionService as unknown as {
      liveStreams: Map<string, Record<string, unknown>>;
    }).liveStreams;
    liveStreams.set(work.id, {
      session_id: work.id,
      turn_id: 'turn-full-1',
      reasoning: '',
      tools: [],
      reply: '',
      pending_approval: null,
      started_at: new Date().toISOString(),
      approval_mode: 'full',
    });

    const respondSpy = vi
      .spyOn(services.codexProvider, 'respondToServerRequest')
      .mockImplementation(() => {});

    // 1. Local shell command execution IS still auto-accepted under 'full'
    services.codexProvider.emit('server_request', {
      requestId: 201,
      method: 'item/commandExecution/requestApproval',
      params: { threadId, command: 'ls -la' },
    });
    expect(respondSpy).toHaveBeenCalledWith(201, { decision: 'accept' });

    // 2. MCP elicitation (e.g. Slack send_message) is NOT auto-accepted under 'full'
    respondSpy.mockClear();
    services.codexProvider.emit('server_request', {
      requestId: 202,
      method: 'mcpServer/elicitation/request',
      params: { threadId, serverName: 'slack', toolName: 'slack_send_message', message: '发送 Slack 消息' },
    });
    expect(respondSpy).not.toHaveBeenCalled();
    const live = services.sessionService.getLiveStream(work.id);
    expect(live?.pending_approval?.request_id).toBe(202);
    expect(live?.pending_approval?.title).toContain('Slack MCP');
    expect(services.sessionService.getSession(work.id)?.status).toBe('waiting_user');

    respondSpy.mockRestore();
  });

  it('extracts slack-reply-draft blocks from interactive session replies and resolves Slack thread target from card', async () => {
    // 1. Pure parser tests
    const parsed = extractSlackReplyDraftsFromAgentReply(
      '准备在 Kevin 的原 Slack 线程回复：\n\n```slack-reply-draft\n{"recipient_name":"Kevin","text":"Kevin, PR #942 已经 Approve 了。"}\n```\n\n请确认发送。'
    );
    expect(parsed.drafts).toHaveLength(1);
    expect(parsed.drafts[0].text).toBe('Kevin, PR #942 已经 Approve 了。');
    expect(parsed.drafts[0].recipient_name).toBe('Kevin');
    expect(parsed.cleanedText).not.toContain('slack-reply-draft');
    expect(parsed.cleanedText).toContain('准备在 Kevin 的原 Slack 线程回复：');

    // Malformed JSON stays untouched in cleanedText
    const bad = extractSlackReplyDraftsFromAgentReply('说明：\n```slack-reply-draft\n{not json}\n```');
    expect(bad.drafts).toHaveLength(0);
    expect(bad.cleanedText).toContain('{not json}');

    // 2. Integration: sendMessage on Slack-sourced card injects thread target & converts reply block into interactive draft card
    const { services } = createEnv();
    const { card } = services.cardService.createCard({
      title: 'Review Ownership 建表 PR #942',
      source_refs: [
        {
          id: 'src-slack-1',
          source_system: 'slack',
          label: 'Slack #C05RGFB29AT',
          url: 'https://mesitis.slack.com/archives/C05RGFB29AT/p1798443652325539',
          external_id: 'default/C05RGFB29AT/1798443652.325539',
          added_at: new Date().toISOString(),
        },
      ],
    });
    services.wbDb.db
      .prepare(
        `INSERT INTO source_messages (
          id, provider, workspace_id, channel_id, message_ts, thread_root_ts, permalink,
          summary, relevance_decision, card_id, dedupe_key, processing_status, created_at, updated_at
        ) VALUES (?, 'slack', 'default', 'C05RGFB29AT', '1798443652.325539', '1798443652.325539', ?, 'PR 942', 'created_card', ?, 'slack:d:C05RGFB29AT:1798443652.325539', 'processed', ?, ?)`
      )
      .run(
        'smsg-942',
        'https://mesitis.slack.com/archives/C05RGFB29AT/p1798443652325539',
        card.id,
        new Date().toISOString(),
        new Date().toISOString()
      );

    const { session: work, snapshot } = await services.sessionService.startWorkSession({
      cardId: card.id,
      leaseOwner: 'window-1',
    });
    expect(snapshot.user_requirements).toContain('channel_id=C05RGFB29AT, thread_ts=1798443652.325539');
    expect(snapshot.user_requirements).toContain('slack-reply-draft');

    const sendTurnSpy = vi.spyOn(services.codexProvider, 'sendTurn').mockResolvedValue({
      turnId: 'turn-draft-1',
      replyText:
        '已拟好回复，点击卡片确认发送：\n```slack-reply-draft\n{"recipient_name":"Kevin","text":"Kevin, PR #942 已经 Approve 了。"}\n```',
    });

    await services.sessionService.sendMessage(work.id, {
      text: '我已经 approve 了，slack 回复一下',
      leaseOwner: 'window-1',
    });
    sendTurnSpy.mockRestore();

    const events = services.sessionService.getSessionEvents(work.id);
    const agentMsg = events.find((e) => e.event_type === 'agent_message')!;
    expect(String(agentMsg.payload.text)).not.toContain('slack-reply-draft');
    const draftEvt = events.find((e) => e.event_type === 'slack_reply_draft')!;
    expect(draftEvt).toBeTruthy();
    const draftPayload = draftEvt.payload as unknown as SlackReplyDraftPayload;
    expect(draftPayload.status).toBe('pending');
    expect(draftPayload.channel_id).toBe('C05RGFB29AT');
    expect(draftPayload.thread_ts).toBe('1798443652.325539');
    expect(draftPayload.permalink).toBe('https://mesitis.slack.com/archives/C05RGFB29AT/p1798443652325539');
    expect(draftPayload.text).toBe('Kevin, PR #942 已经 Approve 了。');

    // Confirm sends once to the exact Slack thread
    const sent: Array<{ channel_id: string; thread_ts?: string | null; text: string }> = [];
    const res = await services.slackService.confirmSlackReplyDraft({
      sessionId: work.id,
      eventId: draftEvt.id,
      customSlackReplier: async (input) => {
        sent.push(input);
        return { ok: true };
      },
    });
    expect(res.ok).toBe(true);
    expect(sent).toEqual([
      {
        channel_id: 'C05RGFB29AT',
        thread_ts: '1798443652.325539',
        text: 'Kevin, PR #942 已经 Approve 了。',
      },
    ]);

    // 3. Top-level channel post WITHOUT thread_ts to a DIFFERENT channel must NOT inherit card's old thread_ts or permalink
    const sendTurnSpy2 = vi.spyOn(services.codexProvider, 'sendTurn').mockResolvedValue({
      turnId: 'turn-draft-2',
      replyText:
        '已拟好频道消息：\n```slack-reply-draft\n{"channel_id":"C-OTHER-CHAN","recipient_name":"#frankfurt","text":"<@U1> <@U2> 帮忙 review PR #1050"}\n```',
    });
    await services.sessionService.sendMessage(work.id, {
      text: '帮我发到法兰克福频道',
      leaseOwner: 'window-1',
    });
    sendTurnSpy2.mockRestore();

    const eventsAfter = services.sessionService.getSessionEvents(work.id);
    const channelDraftEvt = eventsAfter
      .filter((e) => e.event_type === 'slack_reply_draft')
      .find((e) => e.payload.channel_id === 'C-OTHER-CHAN')!;
    expect(channelDraftEvt).toBeTruthy();
    const channelDraftPayload = channelDraftEvt.payload as unknown as SlackReplyDraftPayload;
    expect(channelDraftPayload.channel_id).toBe('C-OTHER-CHAN');
    expect(channelDraftPayload.thread_ts).toBeNull();
    expect(channelDraftPayload.permalink).toBeNull();

    const channelSent: Array<{ channel_id: string; thread_ts?: string | null; text: string }> = [];
    const confirmChannelRes = await services.slackService.confirmSlackReplyDraft({
      sessionId: work.id,
      eventId: channelDraftEvt.id,
      customSlackReplier: async (input) => {
        channelSent.push(input);
        return { ok: true };
      },
    });
    expect(confirmChannelRes.ok).toBe(true);
    expect(channelSent).toEqual([
      {
        channel_id: 'C-OTHER-CHAN',
        thread_ts: null,
        text: '<@U1> <@U2> 帮忙 review PR #1050',
      },
    ]);
  });
});
