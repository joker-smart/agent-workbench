import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { CodexAppServerProvider } from '../src/server/services/codex-provider.js';
import {
  evaluateSlackCompletionDecision,
  isSafeSlackMcpApproval,
} from '../src/server/services/slack-service.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];
const openServers: Array<{ close: () => void }> = [];

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-audit-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'audit-secret',
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

/**
 * Minimal RFC 6455 text-frame WebSocket helper over Node's built-in http.Server
 * for real TCP/WebSocket reconnection & JSON-RPC approval recovery testing (no mocks).
 */
function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function decodeWsFrames(buf: Buffer): { messages: string[]; rest: Buffer } {
  const messages: string[] = [];
  let offset = 0;
  while (offset + 2 <= buf.length) {
    const opcode = buf[offset] & 0x0f;
    const masked = (buf[offset + 1] & 0x80) !== 0;
    let len = buf[offset + 1] & 0x7f;
    let pos = offset + 2;
    if (len === 126) {
      if (pos + 2 > buf.length) break;
      len = buf.readUInt16BE(pos);
      pos += 2;
    } else if (len === 127) {
      break;
    }
    const maskLen = masked ? 4 : 0;
    if (pos + maskLen + len > buf.length) break;
    const mask = masked ? buf.subarray(pos, pos + 4) : null;
    pos += maskLen;
    const data = Buffer.from(buf.subarray(pos, pos + len));
    if (mask) {
      for (let i = 0; i < data.length; i++) data[i] ^= mask[i % 4];
    }
    offset = pos + len;
    if (opcode === 0x1) {
      messages.push(data.toString('utf8'));
    }
  }
  return { messages, rest: buf.subarray(offset) };
}

function startRealJsonRpcWsServer(
  onMessage: (msg: Record<string, unknown>, send: (obj: unknown) => void, socket: net.Socket) => void
): Promise<{ port: number; wsUrl: string; sockets: Set<net.Socket>; server: http.Server }> {
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    if (req.url === '/readyz') {
      res.writeHead(200);
      res.end('ok');
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket: net.Socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    let buffer = Buffer.alloc(0);
    const send = (obj: unknown) => {
      if (!socket.destroyed) socket.write(encodeWsTextFrame(JSON.stringify(obj)));
    };
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      const decoded = decodeWsFrames(buffer);
      buffer = Buffer.from(decoded.rest);
      for (const raw of decoded.messages) {
        try {
          onMessage(JSON.parse(raw) as Record<string, unknown>, send, socket);
        } catch {
          // ignore
        }
      }
    });
    socket.on('close', () => sockets.delete(socket));
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      openServers.push(server);
      const addr = server.address() as { port: number };
      resolve({ port: addr.port, wsUrl: `ws://127.0.0.1:${addr.port}`, sockets, server });
    });
  });
}

afterEach(() => {
  delete process.env.WORKBENCH_CODEX_WS_URL;
  while (openServers.length > 0) {
    try {
      openServers.pop()!.close();
    } catch {
      // ignore
    }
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

describe('Audit Regression Fixes (P0 & P1) + Real WebSocket Reconnection', () => {
  it('P0 Slack approval: fails closed when arguments, channel_id, expected thread_ts, or body are missing', () => {
    const target = { channel_id: 'C100', thread_ts: '1700000001.000100', text: '精确确认的正文' };

    // Missing arguments entirely -> MUST reject!
    expect(
      isSafeSlackMcpApproval(
        { method: 'mcpServer/elicitation/request', params: { serverName: 'slack', message: 'Allow slack_send_message?' } },
        { allowWrite: true, expectedTarget: target }
      )
    ).toBe(false);

    // Missing thread_ts when thread reply is expected -> MUST reject!
    expect(
      isSafeSlackMcpApproval(
        {
          method: 'mcpToolCall/requestApproval',
          params: {
            server: 'slack',
            tool: 'slack_send_message',
            arguments: { channel_id: 'C100', message: '精确确认的正文' },
          },
        },
        { allowWrite: true, expectedTarget: target }
      )
    ).toBe(false);

    // Missing channel_id -> MUST reject!
    expect(
      isSafeSlackMcpApproval(
        {
          method: 'mcpToolCall/requestApproval',
          params: {
            server: 'slack',
            tool: 'slack_send_message',
            arguments: { thread_ts: '1700000001.000100', message: '精确确认的正文' },
          },
        },
        { allowWrite: true, expectedTarget: target }
      )
    ).toBe(false);

    // Exact match -> allowed!
    expect(
      isSafeSlackMcpApproval(
        {
          method: 'mcpToolCall/requestApproval',
          params: {
            server: 'slack',
            tool: 'slack_send_message',
            arguments: { channel_id: 'C100', thread_ts: '1700000001.000100', message: '精确确认的正文' },
          },
        },
        { allowWrite: true, expectedTarget: target }
      )
    ).toBe(true);
  });

  it('P0 Slack auto-done: "开发 已完成，测试还没开始" is progress_only and never closes the card', async () => {
    const { services } = createEnv();
    const { cardService, slackService } = services;
    slackService.updateScanConfig({ user_id: 'U-ME', user_handle: 'me', user_display_name: '刘浩' });

    const evalRes = evaluateSlackCompletionDecision({
      text: '开发 已完成，测试还没开始',
      item: {
        item_type: 'progress',
        summary: '开发已完成，测试还没开始',
        next_step: '',
        suggested_status: 'done',
        status_reason: '开发已完成',
      },
      isFromCurrentUser: true,
    });
    expect(evalRes.decision).toBe('progress_only');

    const { card } = cardService.createCard({ title: '订单导出优化', status: 'in_progress' });
    await slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700020001.000100',
          sender_id: 'U-ME',
          sender_name: '刘浩',
          from_user: true,
          text: '开发 已完成，测试还没开始',
        },
      ],
      customSummarizer: async () => [
        {
          keep: true,
          item_type: 'progress',
          title: '订单导出优化',
          summary: '开发已完成，测试尚未开始',
          next_step: '',
          related_refs: [],
          confidence: 0.9,
          existing_card_id: card.id,
          suggested_status: 'done',
        },
      ],
    });
    expect(cardService.getCard(card.id)?.status).toBe('in_progress');
  });

  it('P0 Workflow concurrency: concurrent confirmStep + resumeRun executes side-effect step strictly ONCE', async () => {
    const { services } = createEnv();
    const { workflowService } = services;

    let sideEffectCount = 0;
    workflowService.registerWorkflow({
      name: 'concurrent_gate_test',
      description: '并发恢复防重放测试',
      steps: [
        {
          id: 'gate_step',
          name: '人工确认副作用步骤',
          requires_confirmation: true,
          side_effect: true,
          execute: async () => {
            await new Promise((r) => setTimeout(r, 40));
            sideEffectCount++;
            return { executed: sideEffectCount };
          },
        },
      ],
    });

    const started = await workflowService.startRun({ workflowName: 'concurrent_gate_test' });
    expect(started.status).toBe('waiting_confirmation');

    const [r1, r2, r3] = await Promise.all([
      workflowService.confirmStep(started.id, 'gate_step', { approved: true }),
      workflowService.resumeRun(started.id),
      workflowService.confirmStep(started.id, 'gate_step', { approved: true }),
    ]);

    expect(sideEffectCount).toBe(1);
    expect(r1.status).toBe('completed');
    expect(r2.status).toBe('completed');
    expect(r3.status).toBe('completed');
  });

  it('P1: wired CodexSlackMcpInvoker runs SlackCollector in triggerLiveOrEmptyScan, PR auto-sync tracks cards, inspector records per-turn injections, and knowledge publish refuses overwrite', async () => {
    const { dir, services } = createEnv();
    const { slackService, codexProvider, cardService, sessionService, prStatusService, knowledgeService } = services;

    // 1. Wired CodexSlackMcpInvoker in triggerLiveOrEmptyScan
    slackService.enableDefaultCodeCollector();
    codexProvider.getCapabilities().mode = 'live';
    const sendTurnSpy = vi
      .spyOn(codexProvider, 'sendTurn')
      .mockResolvedValueOnce({ turnId: 'p1', replyText: JSON.stringify({ user_id: 'U-ME', display_name: '刘浩' }) })
      .mockResolvedValueOnce({
        turnId: 'p2',
        replyText: JSON.stringify({
          messages: [
            {
              workspace_id: 'W1',
              channel_id: 'C1',
              message_ts: '1700030001.000100',
              sender_id: 'U-OTHER',
              sender_name: '同事',
              text: '<@U-ME> 请修复生产配置加载问题',
            },
          ],
          next_cursor: null,
          has_more: false,
        }),
      })
      .mockResolvedValueOnce({ turnId: 'p3', replyText: JSON.stringify({ messages: [], has_more: false }) })
      .mockResolvedValueOnce({ turnId: 'p4', replyText: JSON.stringify({ messages: [], has_more: false }) })
      // Triage call for the collected message
      .mockResolvedValueOnce({
        turnId: 'p5',
        replyText: JSON.stringify([
          {
            keep: true,
            item_type: 'todo',
            title: '修复生产配置加载问题',
            summary: '修复生产配置加载问题',
            next_step: '排查配置路径',
            related_refs: [],
            links: [],
            confidence: 0.9,
          },
        ]),
      });

    const scanRes = await slackService.triggerLiveOrEmptyScan({ trigger_type: 'manual' });
    expect(scanRes.cards_created).toBe(1);
    expect(sendTurnSpy).toHaveBeenCalledTimes(5);
    sendTurnSpy.mockRestore();
    codexProvider.getCapabilities().mode = 'fallback';

    // 2. PR auto-sync across all open cards
    const { card: prCard } = cardService.createCard({
      title: '自动追踪 PR #88',
      source_refs: [
        {
          id: 'src-88',
          source_system: 'github',
          label: 'PR #88',
          url: 'https://github.com/org/repo/pull/88',
          added_at: new Date().toISOString(),
        },
      ],
    });
    const autoSync = await prStatusService.syncAllOpenCardPrStatuses({
      customFetcher: async () => ({
        head_sha: 'abc1234',
        base_sha: 'def5678',
        state: 'MERGED',
        merged_at: new Date().toISOString(),
        merge_commit_sha: 'mrg9999',
        checks: [{ name: 'ci', status: 'completed', conclusion: 'success', head_sha: 'abc1234' }],
        reviews: [{ state: 'APPROVED', author: 'alice', commit_oid: 'abc1234' }],
        deployments: [{ environment: 'staging', state: 'success', sha: 'mrg9999' }],
      }),
    });
    expect(autoSync.synced).toBe(1);
    expect(autoSync.snapshots[0].deployment_status).toBe('deployed');
    expect(autoSync.snapshots[0].deployment_env).toBe('staging');

    // 3. Context inspector shows actual per-turn injections (Turn 1 injected, Turn 2 none)
    const { session } = await sessionService.startWorkSession({ cardId: prCard.id, skipWorktree: true });
    await sessionService.sendMessage(session.id, { text: '第一轮消息' });
    await sessionService.sendMessage(session.id, { text: '第二轮消息' });
    const inspected = sessionService.inspectSessionContext(session.id);
    expect(inspected.turn_injections).toHaveLength(2);
    expect(inspected.turn_injections[0].injected_chars).toBeGreaterThan(0);
    expect(inspected.turn_injections[0].injected_context).toContain('自动追踪 PR #88');
    expect(inspected.turn_injections[1].injected_chars).toBe(0);
    expect(inspected.turn_injections[1].injected_context).toBeNull();

    // 4. Knowledge draft publish refuses to silently overwrite existing files
    cardService.transitionStatus(prCard.id, 'done', { actor_type: 'user', explicit_user_action: true });
    const draft = knowledgeService.extractDraftFromCard(prCard.id);
    const existingFile = path.join(dir, 'existing-doc.md');
    fs.writeFileSync(existingFile, 'ORIGINAL_CONTENT', 'utf8');
    expect(() =>
      knowledgeService.confirmAndPublishDraft(draft.id, { confirm: true, targetPath: existingFile })
    ).toThrow(/目标文件已存在/);
    expect(fs.readFileSync(existingFile, 'utf8')).toBe('ORIGINAL_CONTENT');

    // With explicit overwrite: true it succeeds
    const pub = knowledgeService.confirmAndPublishDraft(draft.id, {
      confirm: true,
      targetPath: existingFile,
      overwrite: true,
    });
    expect(pub.draft.status).toBe('published');
    expect(fs.readFileSync(existingFile, 'utf8')).toContain('自动追踪 PR #88');
  });

  it('Real WebSocket server: connects, handles approval request, survives TCP drop, reconnects, resumes thread, and completes next turn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-real-ws-'));
    tempDirs.push(dir);
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development'; // disable simulation mode so real WS transport is used!

    const approvalResponses: Array<{ id: unknown; result: unknown }> = [];
    let resumedThreads: string[] = [];
    let turnCounter = 0;

    const wsServer = await startRealJsonRpcWsServer((msg, send, socket) => {
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { version: 'real-ws-test-1.0' } } });
      } else if (msg.method === 'thread/loaded/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } });
      } else if (msg.method === 'model/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }] } });
      } else if (msg.method === 'skills/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } });
      } else if (msg.method === 'thread/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-real-ws-1' } } });
      } else if (msg.method === 'thread/resume') {
        resumedThreads.push(String((msg.params as Record<string, unknown>)?.threadId ?? ''));
        send({ jsonrpc: '2.0', id: msg.id, result: { ok: true } });
      } else if (msg.method === 'turn/start') {
        turnCounter++;
        const tid = `turn-ws-${turnCounter}`;
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid } } });
        if (turnCounter === 1) {
          // Turn 1: send a real external_write approval request over WS, then drop the TCP connection mid-approval!
          send({
            jsonrpc: '2.0',
            id: 7001,
            method: 'item/commandExecution/requestApproval',
            params: { threadId: 'thr-real-ws-1', command: 'git push origin feat/test' },
          });
          setTimeout(() => {
            socket.destroy(); // real abrupt TCP disconnect!
          }, 80);
        } else {
          // Turn 2 (after reconnect & thread/resume): send approval request -> wait for client approval -> finish turn!
          send({
            jsonrpc: '2.0',
            id: 7002,
            method: 'item/commandExecution/requestApproval',
            params: { threadId: 'thr-real-ws-1', command: 'git push origin feat/test' },
          });
        }
      } else if (msg.id === 7002 && msg.result) {
        approvalResponses.push({ id: msg.id, result: msg.result });
        send({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { threadId: 'thr-real-ws-1', turnId: 'turn-ws-2', delta: '重连并审批后完成' },
        });
        send({
          jsonrpc: '2.0',
          method: 'turn/completed',
          params: { threadId: 'thr-real-ws-1', turnId: 'turn-ws-2', turn: { id: 'turn-ws-2', status: 'completed' } },
        });
      }
    });

    try {
      process.env.WORKBENCH_CODEX_WS_URL = wsServer.wsUrl;
      const { services } = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
      openDbs.push(services.wbDb);

      const caps = await services.codexProvider.connectAndProbe(dir);
      expect(caps.connected).toBe(true);
      expect(caps.mode).toBe('live');

      const { card } = services.cardService.createCard({ title: '真实 WS 断连恢复测试' });
      const { session } = await services.sessionService.startWorkSession({
        cardId: card.id,
        skipWorktree: true,
        modelId: 'gpt-5-codex',
      });

      // Turn 1: triggers external_write approval over real WS, then TCP socket drops!
      await services.sessionService.sendMessage(session.id, {
        text: 'push branch',
        modelId: 'gpt-5-codex',
        approvalMode: 'full',
      });

      // Wait for real WS disconnect & onError cleanup
      await new Promise((r) => setTimeout(r, 220));
      expect(services.codexProvider.getCapabilities().connected).toBe(false);
      expect(services.sessionService.getSession(session.id)?.status).toBe('idle');

      // Real WS reconnect via ensureConnected
      const reconnected = await services.codexProvider.ensureConnected(dir);
      expect(reconnected.connected).toBe(true);
      expect(reconnected.mode).toBe('live');

      // Recover session -> calls real thread/resume over WS
      const recovered = await services.sessionService.probeAndRecoverSession(session.id);
      expect(recovered.recovery_status).toBe('recoverable');
      expect(resumedThreads).toContain('thr-real-ws-1');

      // Turn 2: receives approval 7002 over real WS -> user accepts via respondToApproval -> completes turn!
      await services.sessionService.sendMessage(session.id, {
        text: '再次执行',
        modelId: 'gpt-5-codex',
        approvalMode: 'full',
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(services.sessionService.getLiveStream(session.id)?.pending_approval?.request_id).toBe(7002);
      services.sessionService.respondToApproval(session.id, 7002, 'accept');

      await new Promise((r) => setTimeout(r, 100));
      expect(approvalResponses).toEqual([{ id: 7002, result: { decision: 'accept' } }]);
      const events = services.sessionService.getSessionEvents(session.id);
      expect(events.some((e) => e.event_type === 'agent_message' && String(e.payload.text).includes('重连并审批后完成'))).toBe(true);

      services.codexProvider.disconnect();
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });

  it('Graceful restart over persistent WS: no false exit error, backfills completed turn & re-attaches still-running turn', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-graceful-restart-'));
    tempDirs.push(dir);
    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';

    let readMode: 'completed' | 'inProgress' = 'completed';
    const wsRef: { send: ((obj: unknown) => void) | null } = { send: null };
    const resumedThreads: string[] = [];
    let threadCounter = 0;

    const wsServer = await startRealJsonRpcWsServer((msg, send) => {
      wsRef.send = send;
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { version: 'persistent-daemon-1.0' } } });
      } else if (msg.method === 'thread/loaded/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } });
      } else if (msg.method === 'model/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'gpt-5-codex', displayName: 'GPT-5 Codex' }] } });
      } else if (msg.method === 'skills/list') {
        send({ jsonrpc: '2.0', id: msg.id, result: { data: [] } });
      } else if (msg.method === 'thread/start') {
        threadCounter++;
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: `thr-restart-${threadCounter}` } } });
      } else if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: `turn-restart-${threadCounter}` } } });
        // Intentionally do NOT finish the turn before graceful disconnect
      } else if (msg.method === 'thread/resume') {
        const tid = String((msg.params as Record<string, unknown>)?.threadId ?? '');
        resumedThreads.push(tid);
        send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: tid, turns: [] } } });
      } else if (msg.method === 'thread/read') {
        const tid = String((msg.params as Record<string, unknown>)?.threadId ?? '');
        if (readMode === 'completed') {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              thread: {
                id: tid,
                turns: [
                  {
                    id: 'turn-restart-1',
                    status: 'completed',
                    items: [
                      { type: 'agentMessage', text: '守护进程在重启期间已完成的回复' },
                    ],
                  },
                ],
              },
            },
          });
        } else {
          send({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              thread: {
                id: tid,
                turns: [
                  {
                    id: 'turn-restart-2',
                    status: 'inProgress',
                    items: [
                      { type: 'reasoning', summary: ['正在检查重启前的上下文'] },
                      { type: 'commandExecution', command: 'git status' },
                    ],
                  },
                ],
              },
            },
          });
        }
      }
    });

    try {
      process.env.WORKBENCH_CODEX_WS_URL = wsServer.wsUrl;

      // === Scenario 1: Turn finishes on daemon while workbench is restarting ===
      const app1 = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
      openDbs.push(app1.services.wbDb);
      await app1.services.codexProvider.connectAndProbe(dir);

      const s1 = await app1.services.sessionService.startStandaloneSession({
        title: '重启补全测试',
        modelId: 'gpt-5-codex',
      });
      await app1.services.sessionService.sendMessage(s1.id, {
        text: '请分析日志',
        modelId: 'gpt-5-codex',
      });
      await new Promise((r) => setTimeout(r, 40));

      // Graceful shutdown (as SIGTERM does)
      app1.services.codexProvider.disconnect({ graceful: true });
      await new Promise((r) => setTimeout(r, 40));

      // Verify NO false "Codex App Server 进程意外退出" error and status remains 'running'
      const eventsBeforeRestart = app1.services.sessionService.getSessionEvents(s1.id);
      expect(eventsBeforeRestart.some((e) => e.event_type === 'error')).toBe(false);
      expect(app1.services.sessionService.getSession(s1.id)?.status).toBe('running');
      app1.services.wbDb.close();

      // Restart workbench instance #2 against the same DB + persistent WS daemon
      readMode = 'completed';
      const app2 = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
      openDbs.push(app2.services.wbDb);
      await app2.services.codexProvider.connectAndProbe(dir);

      const reattach1 = await app2.services.sessionService.reattachInFlightSessionsOnStartup();
      expect(reattach1).toEqual({ backfilled: 1, reattached: 0, reset: 0 });
      expect(app2.services.sessionService.getSession(s1.id)?.status).toBe('idle');
      const eventsAfterBackfill = app2.services.sessionService.getSessionEvents(s1.id);
      expect(
        eventsAfterBackfill.filter(
          (e) => e.event_type === 'agent_message' && String(e.payload.text).includes('守护进程在重启期间已完成的回复')
        )
      ).toHaveLength(1);

      // === Scenario 2: Turn is still inProgress on daemon after workbench restarts ===
      const s2 = await app2.services.sessionService.startStandaloneSession({
        title: '重启重挂流式输出测试',
        modelId: 'gpt-5-codex',
      });
      await app2.services.sessionService.sendMessage(s2.id, {
        text: '请继续执行长任务',
        modelId: 'gpt-5-codex',
      });
      await new Promise((r) => setTimeout(r, 40));

      app2.services.codexProvider.disconnect({ graceful: true });
      await new Promise((r) => setTimeout(r, 40));
      expect(app2.services.sessionService.getSession(s2.id)?.status).toBe('running');
      app2.services.wbDb.close();

      // Restart workbench instance #3 while turn is still inProgress
      readMode = 'inProgress';
      const app3 = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
      openDbs.push(app3.services.wbDb);
      await app3.services.codexProvider.connectAndProbe(dir);

      const reattach2 = await app3.services.sessionService.reattachInFlightSessionsOnStartup();
      expect(reattach2).toEqual({ backfilled: 0, reattached: 1, reset: 0 });
      expect(resumedThreads).toContain('thr-restart-2');
      expect(app3.services.sessionService.getSession(s2.id)?.status).toBe('running');
      const live2 = app3.services.sessionService.getLiveStream(s2.id);
      expect(live2).not.toBeNull();
      expect(live2?.reasoning).toContain('正在检查重启前的上下文');
      expect(live2?.tools.some((t) => t.includes('git status'))).toBe(true);

      // Daemon emits remaining delta and completes turn after re-attach
      wsRef.send?.({
        jsonrpc: '2.0',
        method: 'item/agentMessage/delta',
        params: { threadId: 'thr-restart-2', turnId: 'turn-restart-2', delta: '重启后继续流式输出的内容' },
      });
      wsRef.send?.({
        jsonrpc: '2.0',
        method: 'turn/completed',
        params: {
          threadId: 'thr-restart-2',
          turnId: 'turn-restart-2',
          turn: { id: 'turn-restart-2', status: 'completed' },
        },
      });
      await new Promise((r) => setTimeout(r, 80));

      expect(app3.services.sessionService.getSession(s2.id)?.status).toBe('idle');
      const s2Events = app3.services.sessionService.getSessionEvents(s2.id);
      expect(s2Events.some((e) => e.event_type === 'error')).toBe(false);
      expect(
        s2Events.some(
          (e) => e.event_type === 'agent_message' && String(e.payload.text).includes('重启后继续流式输出的内容')
        )
      ).toBe(true);

      app3.services.codexProvider.disconnect({ graceful: true });
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
  });
});
