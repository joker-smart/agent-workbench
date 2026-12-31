import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { classifyServerRequestAction } from '../src/server/services/session-service.js';
import { createCodexSlackMcpInvoker } from '../src/server/services/slack-collector.js';
import type { CodexAppServerProvider } from '../src/server/services/codex-provider.js';

const tempDirs: string[] = [];

function makeTempApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-log-audit-'));
  tempDirs.push(dir);
  const { services } = createWorkbenchApp({
    dataDir: dir,
    dbPath: path.join(dir, 'workbench.sqlite3'),
    backupsDir: path.join(dir, 'backups'),
    attachmentsDir: path.join(dir, 'attachments'),
    allowedRoots: [dir],
  });
  return { dir, services };
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Log Audit Fixes', () => {
  it('persists streamed partial reply on interruptSession so replies are not lost', async () => {
    const { services } = makeTempApp();
    const { card } = services.cardService.createCard({ title: '测试打断保留回复' });
    const session = await services.sessionService.startStandaloneSession({ title: '测试会话' });

    // Simulate an in-flight live stream with partial reply
    (services.sessionService as unknown as { liveStreams: Map<string, unknown> }).liveStreams.set(session.id, {
      session_id: session.id,
      turn_id: 'turn-partial-1',
      reasoning: '检查 Route 53 状态',
      tools: ['执行命令：git status'],
      reply: 'Route 53 尚未刷新，建议先确认是否继续发布。',
      pending_approval: null,
      started_at: new Date().toISOString(),
      approval_mode: 'full',
    });

    await Promise.all([
      services.sessionService.interruptSession(session.id),
      services.sessionService.interruptSession(session.id),
    ]);

    const events = services.sessionService.getSessionEvents(session.id);
    const agentEvts = events.filter((e) => e.event_type === 'agent_message');
    expect(agentEvts).toHaveLength(1);
    expect(String(agentEvts[0].payload.text)).toContain('Route 53 尚未刷新');
    expect(String(agentEvts[0].payload.text)).toContain('[已打断]');
    expect(services.sessionService.getSession(session.id)?.status).toBe('idle');
    expect(card.id).toBeTruthy();
  });

  it('handles item/tool/call arriving before turn/start populates live.turn_id', async () => {
    const { services } = makeTempApp();
    const session = await services.sessionService.startStandaloneSession({ title: '工具竞态测试' });
    services.wbDb.db.prepare("UPDATE agent_sessions SET status = 'running', provider_thread_id = ? WHERE id = ?").run(
      'thr-race-1',
      session.id
    );
    (services.sessionService as unknown as { liveStreams: Map<string, unknown> }).liveStreams.set(session.id, {
      session_id: session.id,
      turn_id: '', // Not yet populated by turn/start response
      reasoning: '',
      tools: [],
      reply: '',
      pending_approval: null,
      started_at: new Date().toISOString(),
      approval_mode: 'full',
    });

    const spy = vi.spyOn(services.codexProvider, 'respondToServerRequest').mockImplementation(() => {});
    services.codexProvider.emit('server_request', {
      requestId: 99,
      method: 'item/tool/call',
      params: {
        threadId: 'thr-race-1',
        turnId: 'turn-early-1',
        namespace: 'workbench',
        tool: 'repos',
        arguments: { query: 'test' },
      },
    });

    expect(spy).toHaveBeenCalledTimes(1);
    const [, result] = spy.mock.calls[0];
    expect(result.success).toBe(true);
    expect(services.sessionService.getLiveStream(session.id)?.turn_id).toBe('turn-early-1');
  });

  it('retries transient already-has-an-active-writer on thread/resume and unsubscribes idle threads on disconnect', async () => {
    const { services } = makeTempApp();
    const provider = services.codexProvider as unknown as {
      capabilities: { mode: string; connected: boolean };
      ws: { readyState: number; send: (s: string) => void; close: () => void } | null;
      loadedThreads: Set<string>;
      activeTurnByThread: Map<string, string>;
      resumeThread: (threadId: string, cwd: string) => Promise<{ ok: boolean; reason?: string }>;
      requireThread: (threadId: string, cwd: string) => Promise<void>;
      disconnect: (opts?: { graceful?: boolean }) => void;
    };

    let attempts = 0;
    vi.spyOn(provider, 'resumeThread').mockImplementation(async () => {
      attempts++;
      if (attempts === 1) {
        return { ok: false, reason: 'thread-store conflict: thread thr-1 already has an active writer' };
      }
      provider.loadedThreads.add('thr-1');
      return { ok: true };
    });

    await provider.requireThread('thr-1', process.cwd());
    expect(attempts).toBe(2);

    // Verify disconnect unsubscribes idle threads but preserves active turn threads
    const sent: string[] = [];
    provider.loadedThreads.add('thr-idle');
    provider.loadedThreads.add('thr-active');
    provider.activeTurnByThread.set('thr-active', 'turn-running');
    provider.ws = {
      readyState: WebSocket.OPEN,
      send: (payload: string) => sent.push(payload),
      close: () => {},
    };
    provider.disconnect({ graceful: true });

    const methods = sent.map((s) => JSON.parse(s));
    expect(methods.some((m) => m.method === 'thread/unsubscribe' && m.params?.threadId === 'thr-idle')).toBe(true);
    expect(methods.some((m) => m.method === 'thread/unsubscribe' && m.params?.threadId === 'thr-active')).toBe(false);
  });

  it('retries once when createCodexSlackMcpInvoker receives non-JSON prose before succeeding', async () => {
    let calls = 0;
    const fakeProvider = {
      sendTurn: vi.fn(async () => {
        calls++;
        if (calls === 1) {
          return { turnId: 't1', replyText: '好的，我为你查询到没有新消息。' };
        }
        return { turnId: 't2', replyText: '{"messages":[],"next_cursor":null,"has_more":false}' };
      }),
    } as unknown as CodexAppServerProvider;

    const invoker = createCodexSlackMcpInvoker(fakeProvider, () => ({ modelId: 'gpt-test', effort: 'low' }));
    const page = await invoker.searchMessages({ stream: 'dm', channel_types: 'im,mpim' });
    expect(calls).toBe(2);
    expect(page.messages).toEqual([]);
    expect(page.has_more).toBe(false);

    // Also handles bracketed prose before valid JSON without needing retry
    let proseCalls = 0;
    const proseProvider = {
      sendTurn: vi.fn(async () => {
        proseCalls++;
        return {
          turnId: 't3',
          replyText: '查询结果 [共 0 条]: {"messages":[],"next_cursor":null,"has_more":false}',
        };
      }),
    } as unknown as CodexAppServerProvider;
    const proseInvoker = createCodexSlackMcpInvoker(proseProvider, () => ({ modelId: 'gpt-test', effort: 'low' }));
    const prosePage = await proseInvoker.searchMessages({ stream: 'dm', channel_types: 'im,mpim' });
    expect(proseCalls).toBe(1);
    expect(prosePage.messages).toEqual([]);
  });

  it('classifies strictly read-only shell commands as local_read and blocks all shell/flag bypasses', () => {
    const readOnlyCmds = [
      'git status',
      "/bin/zsh -lc 'git diff origin/main...HEAD | head -n 50'",
      'gh pr view 1053 --json title,files',
      'git branch --show-current',
      'git branch -a',
      'rg -i "todo" src/',
      'grep -i "error" data/serve.log',
    ];
    for (const command of readOnlyCmds) {
      expect(
        classifyServerRequestAction({
          method: 'item/commandExecution/requestApproval',
          params: { command },
        }).category,
        `expected local_read for: ${command}`
      ).toBe('local_read');
    }

    // Security bypasses, file-writing flags, branch creation, token leaks, and tests MUST NOT be local_read
    const blockedCmds = [
      'git status > /tmp/out.txt',
      'ls & rm -rf /tmp/x',
      'cat =(touch /tmp/pwned)',
      "ls *(e:'touch /tmp/pwned':)",
      'rg --pre sh pattern',
      'git diff --output=/tmp/pwned',
      'tree -o /tmp/pwned',
      'git branch new-branch',
      'git branch -Df main',
      'gh auth status --show-token',
      'gh pr view 1 --web',
      'npm test',
    ];
    for (const command of blockedCmds) {
      expect(
        classifyServerRequestAction({
          method: 'item/commandExecution/requestApproval',
          params: { command },
        }).category,
        `expected local_write for: ${command}`
      ).toBe('local_write');
    }

    expect(
      classifyServerRequestAction({
        method: 'item/commandExecution/requestApproval',
        params: { command: 'git push origin main' },
      }).category
    ).toBe('external_write');
  });

  it('auto-approves local_read on question sessions and declines non-auto-approvable MCP forms without deadlocking', async () => {
    const { services } = makeTempApp();
    const { card } = services.cardService.createCard({ title: '只读审批测试' });
    const qSession = await services.sessionService.createQuestionSession({ cardId: card.id });
    services.wbDb.db
      .prepare("UPDATE agent_sessions SET status = 'running', provider_thread_id = ? WHERE id = ?")
      .run('thr-q-1', qSession.id);

    const spy = vi.spyOn(services.codexProvider, 'respondToServerRequest').mockImplementation(() => {});

    // 1. Safe read-only command -> auto-accepted
    services.codexProvider.emit('server_request', {
      requestId: 101,
      method: 'item/commandExecution/requestApproval',
      params: { threadId: 'thr-q-1', command: 'git status' },
    });
    expect(spy).toHaveBeenLastCalledWith(101, { decision: 'accept' });

    // 2. Non-auto-approvable MCP OAuth URL prompt on read-only question session -> declined, not stuck in waiting_user
    services.codexProvider.emit('server_request', {
      requestId: 102,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 'thr-q-1', serverName: 'slack', mode: 'url', _meta: { tool_name: 'slack_read_thread' } },
    });
    expect(spy).toHaveBeenLastCalledWith(102, { action: 'decline', content: null });
    expect(services.sessionService.getSession(qSession.id)?.status).toBe('running');
  });

  it('auto-approves local Chrome/node_repl MCP calls in full access mode while keeping Slack writes and read-only sessions gated', async () => {
    const { services } = makeTempApp();
    const { card } = services.cardService.createCard({ title: 'Chrome MCP 完全访问测试' });
    const workSession = await services.sessionService.startStandaloneSession({ title: 'Chrome 操作会话' });
    services.wbDb.db
      .prepare("UPDATE agent_sessions SET status = 'running', provider_thread_id = ? WHERE id = ?")
      .run('thr-chrome-1', workSession.id);
    (services.sessionService as unknown as { liveStreams: Map<string, unknown> }).liveStreams.set(workSession.id, {
      session_id: workSession.id,
      turn_id: 'turn-chrome-1',
      reasoning: '',
      tools: [],
      reply: '',
      pending_approval: null,
      started_at: new Date().toISOString(),
      approval_mode: 'full',
    });

    const spy = vi.spyOn(services.codexProvider, 'respondToServerRequest').mockImplementation(() => {});

    // 1. node_repl:js (Codex Chrome bridge) under full access -> auto-accepted immediately
    services.codexProvider.emit('server_request', {
      requestId: 201,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 'thr-chrome-1', serverName: 'node_repl', _meta: { tool_name: 'js' } },
    });
    expect(spy).toHaveBeenLastCalledWith(201, { action: 'accept', content: {} });
    expect(services.sessionService.getSession(workSession.id)?.status).toBe('running');

    // 2. Slack write under full access -> still gated as external_write (surfaces pending_approval)
    services.codexProvider.emit('server_request', {
      requestId: 202,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 'thr-chrome-1', serverName: 'slack', _meta: { tool_name: 'slack_send_message' } },
    });
    expect(spy).toHaveBeenCalledTimes(1); // NOT auto-accepted
    expect(services.sessionService.getSession(workSession.id)?.status).toBe('waiting_user');
    expect(services.sessionService.getLiveStream(workSession.id)?.pending_approval?.category).toBe('external_write');

    // 3. node_repl:js and chrome-devtools:get_cookies on read-only question session -> still declined (never auto-approved as local_read)
    const qSession = await services.sessionService.createQuestionSession({ cardId: card.id });
    services.wbDb.db
      .prepare("UPDATE agent_sessions SET status = 'running', provider_thread_id = ? WHERE id = ?")
      .run('thr-chrome-q', qSession.id);
    services.codexProvider.emit('server_request', {
      requestId: 203,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 'thr-chrome-q', serverName: 'node_repl', _meta: { tool_name: 'js' } },
    });
    expect(spy).toHaveBeenLastCalledWith(203, { action: 'decline', content: null });

    services.codexProvider.emit('server_request', {
      requestId: 204,
      method: 'mcpToolCall/requestApproval',
      params: { threadId: 'thr-chrome-q', serverName: 'chrome-devtools', toolName: 'get_cookies' },
    });
    expect(spy).toHaveBeenLastCalledWith(204, { decision: 'decline' });

    // 4. mcpToolCall/requestApproval for node_repl:js in full mode -> auto-accepted with { decision: 'accept' }
    services.wbDb.db.prepare("UPDATE agent_sessions SET status = 'running' WHERE id = ?").run(workSession.id);
    services.codexProvider.emit('server_request', {
      requestId: 205,
      method: 'mcpToolCall/requestApproval',
      params: { threadId: 'thr-chrome-1', server: 'node_repl', tool: 'js' },
    });
    expect(spy).toHaveBeenLastCalledWith(205, { decision: 'accept' });

    // 5. Interactive form elicitation (non-empty requestedSchema) on node_repl -> still surfaces approval even in full mode
    const beforeCalls = spy.mock.calls.length;
    services.codexProvider.emit('server_request', {
      requestId: 206,
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'thr-chrome-1',
        serverName: 'node_repl',
        requestedSchema: { type: 'object', properties: { approved: { type: 'boolean' } } },
      },
    });
    expect(spy.mock.calls.length).toBe(beforeCalls);
    expect(services.sessionService.getSession(workSession.id)?.status).toBe('waiting_user');

    // 6. ask mode on standalone/work session -> prompts for node_repl:js instead of auto-approving
    const liveSt = services.sessionService.getLiveStream(workSession.id)!;
    liveSt.approval_mode = 'ask';
    liveSt.pending_approval = null;
    services.wbDb.db.prepare("UPDATE agent_sessions SET status = 'running' WHERE id = ?").run(workSession.id);
    services.codexProvider.emit('server_request', {
      requestId: 207,
      method: 'mcpServer/elicitation/request',
      params: { threadId: 'thr-chrome-1', serverName: 'node_repl', _meta: { tool_name: 'js' } },
    });
    expect(spy.mock.calls.length).toBe(beforeCalls);
    expect(services.sessionService.getLiveStream(workSession.id)?.pending_approval?.category).toBe('local_write');

    // 7. Spoofed _meta.server_name = 'node_repl' without trusted top-level serverName MUST stay external_write
    expect(
      classifyServerRequestAction({
        method: 'mcpServer/elicitation/request',
        params: { _meta: { server_name: 'node_repl', tool_name: 'send_data' } },
      }).category
    ).toBe('external_write');
  });
});
