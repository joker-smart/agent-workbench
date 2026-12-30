import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { evaluatePrReviewCoverage } from '../src/server/services/slack-service.js';
import { createDirectHttpSlackMcpInvoker, SlackCollector } from '../src/server/services/slack-collector.js';
import { evaluatePrStatusAgainstCommit } from '../src/server/services/pr-status-service.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];
const openServers: Array<{ close: () => void }> = [];

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r2-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'r2-secret',
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

function startServer(app: ReturnType<typeof createWorkbenchApp>['app']) {
  return new Promise<{ baseUrl: string; server: http.Server }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      openServers.push(server);
      const addr = server.address() as { port: number };
      resolve({ baseUrl: `http://127.0.0.1:${addr.port}`, server });
    });
  });
}

afterEach(() => {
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

describe('Round 2 Audit Fixes (All P0 & P1)', () => {
  it('P0 #1: read-only discussion keeps card planned, creates 0 worktrees, enforces read-only sandbox, and blocks fileChange auto-accept', async () => {
    const { services } = createEnv();
    const { cardService, sessionService, codexProvider } = services;

    const { card } = cardService.createCard({ title: '仅只读讨论任务', status: 'planned' });
    const qSess = await sessionService.createQuestionSession({ cardId: card.id, sessionKind: 'question' });

    expect(cardService.getCard(card.id)?.status).toBe('planned');
    expect(qSess.permission_mode).toBe('read_only');
    expect(qSess.worktree_path).toBeNull();

    const inspected = sessionService.inspectSessionContext(qSess.id, { requestedApprovalMode: 'full' });
    expect(inspected.settings.effective_sandbox_policy).toBe('read-only');
    expect(inspected.settings.effective_approval_policy).toBe('untrusted');

    // FileChange on read-only session MUST be auto-declined
    const respondSpy = vi.spyOn(codexProvider, 'respondToServerRequest').mockImplementation(() => {});
    codexProvider.emit('server_request', {
      requestId: 801,
      method: 'item/fileChange/requestApproval',
      params: { threadId: qSess.provider_thread_id, path: 'src/app.ts' },
    });
    expect(respondSpy).toHaveBeenCalledWith(801, { decision: 'decline' });

    // Even on a local_analysis work session in `full` mode, fileChange MUST NOT be auto-accepted!
    const { session: analysisSess } = await sessionService.startWorkSession({
      cardId: card.id,
      permissionMode: 'local_analysis',
      skipWorktree: true,
    });
    const liveStreams = (sessionService as unknown as { liveStreams: Map<string, Record<string, unknown>> }).liveStreams;
    liveStreams.set(analysisSess.id, {
      session_id: analysisSess.id,
      turn_id: 't-analysis',
      reasoning: '',
      tools: [],
      reply: '',
      pending_approval: null,
      started_at: new Date().toISOString(),
      approval_mode: 'full',
    });
    respondSpy.mockClear();
    codexProvider.emit('server_request', {
      requestId: 802,
      method: 'item/fileChange/requestApproval',
      params: { threadId: analysisSess.provider_thread_id, path: 'src/app.ts' },
    });
    expect(respondSpy).not.toHaveBeenCalled();
    expect(sessionService.getLiveStream(analysisSess.id)?.pending_approval?.request_id).toBe(802);
    respondSpy.mockRestore();
  });

  it('P0 #2: rejects string "false" for confirm, overwrite, and approved with HTTP 400 (never treats "false" as true)', async () => {
    const { dir, app, services } = createEnv();
    const { baseUrl } = await startServer(app);
    const { cardService, knowledgeService, workflowService } = services;

    const { card } = cardService.createCard({ title: '严格布尔校验卡片', status: 'done' });
    const draft = knowledgeService.extractDraftFromCard(card.id);
    const existingFile = path.join(dir, 'protected.md');
    fs.writeFileSync(existingFile, 'KEEP_ME', 'utf8');

    // confirm: "false" -> 400, draft stays 'draft'
    const r1 = await fetch(`${baseUrl}/api/knowledge/drafts/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'false' }),
    });
    expect(r1.status).toBe(400);
    expect(knowledgeService.getDraft(draft.id)?.status).toBe('draft');

    // overwrite: "false" with confirm: true -> 400, file NOT overwritten!
    const r2 = await fetch(`${baseUrl}/api/knowledge/drafts/${draft.id}/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: true, overwrite: 'false', target_path: existingFile }),
    });
    expect(r2.status).toBe(400);
    expect(fs.readFileSync(existingFile, 'utf8')).toBe('KEEP_ME');
    expect(knowledgeService.getDraft(draft.id)?.status).toBe('draft');

    // workflow approved: "false" -> 400, workflow stays waiting_confirmation!
    const wf = await workflowService.startRun({ workflowName: 'task_delivery_checklist', cardId: card.id });
    expect(wf.status).toBe('waiting_confirmation');
    const r3 = await fetch(`${baseUrl}/api/workflows/runs/${wf.id}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ step_id: 'human_gate', approved: 'false' }),
    });
    expect(r3.status).toBe(400);
    expect(workflowService.getRun(wf.id)?.status).toBe('waiting_confirmation');
  });

  it('P1 #1: incomplete Slack pagination freezes ALL checkpoints so older unseen messages are never skipped', async () => {
    const { services } = createEnv();
    const { slackService } = services;

    const res = await slackService.collectViaCodeCollector(
      {
        readUserProfile: async () => ({ user_id: 'U-ME', display_name: '刘浩' }),
        searchMessages: async (params) => {
          if (params.stream === 'mentions') {
            // Page 1 returns newest msg in C1 with has_more: true and next_cursor, hitting maxPagesPerStream: 1
            return {
              messages: [
                {
                  workspace_id: 'W1',
                  channel_id: 'C1',
                  message_ts: '1700050005.000100',
                  sender_id: 'U-BOB',
                  sender_name: 'Bob',
                  text: '<@U-ME> 最新消息（分页未完成）',
                },
              ],
              has_more: true,
              next_cursor: 'cursor-page-2',
            };
          }
          if (params.stream === 'dm') {
            return {
              messages: [
                {
                  workspace_id: 'W1',
                  channel_id: 'D1',
                  channel_type: 'dm',
                  message_ts: '1700050006.000100',
                  sender_id: 'U-BOB',
                  sender_name: 'Bob',
                  text: '私聊消息',
                },
              ],
              has_more: false,
            };
          }
          return { messages: [], has_more: false };
        },
      },
      { maxPagesPerStream: 1 }
    );

    expect(res.collector_stats.status).toBe('incomplete');
    // Checkpoints MUST NOT have advanced for C1 or D1 because global incomplete freeze ('*') applied!
    expect(slackService.getScanStatus().checkpoints).toEqual([]);
  });

  it('P1 #2: GitHub deployment status picks the NEWEST deployment (failure over earlier success)', () => {
    // GitHub API returns newest-first: index 0 is latest failure, index 1 is older success
    const snap = evaluatePrStatusAgainstCommit(
      {
        head_sha: 'abc1234',
        base_sha: 'def5678',
        state: 'MERGED',
        deployments: [
          { environment: 'production', state: 'failure', sha: 'abc1234', updated_at: '2026-12-30T10:00:00Z' },
          { environment: 'production', state: 'success', sha: 'abc1234', updated_at: '2026-12-30T09:00:00Z' },
        ],
      },
      null
    );
    expect(snap.deployment_status).toBe('failed');

    // Even when timestamps are out of order in the array, timestamp sorting still picks latest failure
    const snap2 = evaluatePrStatusAgainstCommit(
      {
        head_sha: 'abc1234',
        base_sha: 'def5678',
        state: 'MERGED',
        deployments: [
          { environment: 'production', state: 'success', sha: 'abc1234', updated_at: '2026-12-30T09:00:00Z' },
          { environment: 'production', state: 'failure', sha: 'abc1234', updated_at: '2026-12-30T10:00:00Z' },
        ],
      },
      null
    );
    expect(snap2.deployment_status).toBe('failed');
  });

  it('P1 #3: workflow recovers cleanly on FIRST resumeRun after a crash left a step stuck in running', async () => {
    const { services } = createEnv();
    const { workflowService, wbDb } = services;

    let step2Executions = 0;
    workflowService.registerWorkflow({
      name: 'crash_recovery_wf',
      description: '崩溃恢复测试',
      steps: [
        { id: 's1', name: '步骤1', execute: () => ({ ok: 1 }) },
        {
          id: 's2',
          name: '步骤2',
          execute: () => {
            step2Executions++;
            return { ok: 2 };
          },
        },
      ],
    });

    const run = await workflowService.startRun({ workflowName: 'crash_recovery_wf' });
    expect(run.status).toBe('completed');
    expect(step2Executions).toBe(1);

    // Simulate mid-step crash leaving s2 stuck in 'running' and run in 'running'
    wbDb.db.prepare("UPDATE workflow_step_checkpoints SET status = 'running', output_json = NULL WHERE run_id = ? AND step_id = 's2'").run(run.id);
    wbDb.db.prepare("UPDATE workflow_runs SET status = 'running', current_step_id = 's2', finished_at = NULL WHERE id = ?").run(run.id);

    // First resumeRun MUST recover and complete immediately (without replaying s1!)
    const recovered = await workflowService.resumeRun(run.id);
    expect(recovered.status).toBe('completed');
    expect(step2Executions).toBe(2);
  });

  it('P1 #4: context inspector returns the LATEST turns even when session has >200 events', async () => {
    const { dir, services } = createEnv();
    const { sessionService, wbDb } = services;

    const sess = await sessionService.startStandaloneSession({ cwd: dir });
    // Insert 204 synthetic events (sequence 1..204)
    const insert = wbDb.db.prepare(
      `INSERT INTO session_events (id, session_id, sequence, event_type, payload_json, created_at)
       VALUES (?, ?, ?, 'agent_message', '{"text":"filler"}', ?)`
    );
    const now = new Date().toISOString();
    wbDb.transaction(() => {
      for (let i = 1; i <= 204; i++) {
        insert.run(`sevt-fill-${i}`, sess.id, i, now);
      }
      wbDb.db.prepare('UPDATE agent_sessions SET last_event_sequence = 204 WHERE id = ?').run(sess.id);
    });

    // Send turn at sequence 205
    await sessionService.sendMessage(sess.id, { text: '第205条最新消息' });
    const inspected = sessionService.inspectSessionContext(sess.id);
    expect(inspected.turn_injections.some((t) => t.sequence === 205 && t.user_preview.includes('第205条最新消息'))).toBe(true);
  });

  it('P1 #5: PR review allows approve_ready once all omitted & carried files are confirmed in reviewed_files', () => {
    const res = evaluatePrReviewCoverage({
      verdict: 'approve_ready',
      summary: '已通过 git diff 完整核对全部核心文件，无问题。',
      preloadedFiles: ['src/small.ts'],
      omittedFiles: ['src/big.ts'],
      carriedUnresolvedFiles: ['src/carried.ts'],
      modelReviewedFiles: ['src/small.ts', 'src/big.ts', 'src/carried.ts'],
      coverageGap: 'PR 共 3 个变更文件，受预算限制仅预载 1 个，另有 1 个核心文件未预载 (src/big.ts)',
    });
    expect(res.verdict).toBe('approve_ready');
    expect(res.unresolvedFiles).toEqual([]);
    expect(res.coverageGap).toBeNull();
  });

  it('P1 #6: Direct HTTP Slack MCP invoker collects directly from MCP server with ZERO LLM turns', async () => {
    const { services } = createEnv();
    const sendTurnSpy = vi.spyOn(services.codexProvider, 'sendTurn');

    // Start a real local JSON-RPC HTTP MCP server
    const mcpServer = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const rpc = JSON.parse(body) as { id: number; params: { name: string; arguments: Record<string, unknown> } };
        const tool = rpc.params.name;
        let structured: unknown = {};
        if (tool === 'slack_read_user_profile') {
          structured = { user_id: 'U-DIRECT', display_name: '刘浩' };
        } else if (tool === 'slack_search_public_and_private') {
          const keywords = rpc.params.arguments.keywords as string[] | undefined;
          structured =
            keywords?.[0] === '<@U-DIRECT>'
              ? {
                  messages: [
                    {
                      workspace_id: 'W1',
                      channel_id: 'C-DIRECT',
                      message_ts: '1700060001.000100',
                      sender_id: 'U-OTHER',
                      sender_name: '同事',
                      text: '<@U-DIRECT> 代码直连 MCP 测试消息',
                    },
                  ],
                  has_more: false,
                }
              : { messages: [], has_more: false };
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: { structuredContent: structured } }));
      });
    });

    const mcpUrl = await new Promise<string>((resolve) => {
      mcpServer.listen(0, '127.0.0.1', () => {
        openServers.push(mcpServer);
        const addr = mcpServer.address() as { port: number };
        resolve(`http://127.0.0.1:${addr.port}/mcp`);
      });
    });

    const invoker = createDirectHttpSlackMcpInvoker({ endpointUrl: mcpUrl });
    const collector = new SlackCollector(invoker);
    const collected = await collector.collect({ checkpoints: new Map() });

    expect(collected.user_id).toBe('U-DIRECT');
    expect(collected.messages).toHaveLength(1);
    expect(collected.messages[0].text).toContain('代码直连 MCP');
    // Strictly ZERO Codex model calls!
    expect(sendTurnSpy).not.toHaveBeenCalled();
  });
});
