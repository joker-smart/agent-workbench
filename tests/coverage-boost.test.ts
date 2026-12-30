import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { CURRENT_SCHEMA_VERSION, WorkbenchDatabase } from '../src/server/db/database.js';
import { CodexAppServerProvider } from '../src/server/services/codex-provider.js';
import { KeychainService } from '../src/server/services/keychain.js';
import { parseNaturalLanguageStatusIntent, validateStatusTransition } from '../src/shared/state-machine.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];
const servers: http.Server[] = [];

function makeDir(prefix = 'wb-cov-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  while (servers.length > 0) {
    const s = servers.pop()!;
    await new Promise<void>((resolve) => {
      if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
      s.close(() => resolve());
    });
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

describe('Coverage Boost: Codex Live RPC, Migrations, Slack, Sessions, Webhook & API Edge Cases', () => {
  it('covers CodexAppServerProvider live connectAndProbe, startThread, resumeThread, sendTurn, steer/interrupt & errors', async () => {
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

    const internal = provider as unknown as {
      proc: typeof fakeProc | null;
      capabilities: { mode: 'live' | 'fallback'; connected: boolean; models: Array<{ id: string; inputModalities: string[] }> };
      loadedThreads: Set<string>;
      activeTurnByThread: Map<string, string>;
      spawnStdioProcess: (cwd: string) => Promise<void>;
      sendRpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
      sendNotification: (method: string, params: Record<string, unknown>) => void;
    };

    // Mock spawnStdioProcess & sendRpc to exercise full connectAndProbe live path
    internal.spawnStdioProcess = vi.fn(async () => {
      internal.proc = fakeProc;
    });
    internal.sendNotification = vi.fn();
    internal.sendRpc = vi.fn(async (method: string, params: Record<string, unknown>) => {
      if (method === 'initialize') return { serverInfo: { version: '1.2.3' } };
      if (method === 'account/read') return { account: { email: 'dev@example.com' } };
      if (method === 'model/list') {
        return {
          data: [
            {
              id: 'gpt-5-codex',
              displayName: 'GPT-5 Codex',
              supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
              defaultReasoningEffort: 'high',
              inputModalities: ['text', 'image'],
              isDefault: true,
            },
          ],
        };
      }
      if (method === 'skills/list') {
        return {
          data: [{ skills: [{ name: 'tdd', description: 'TDD skill', path: '/tmp/tdd', enabled: true }] }],
        };
      }
      if (method === 'thread/start') return { thread: { id: 'thr-live-new' } };
      if (method === 'thread/resume') {
        if (params.threadId === 'thr-missing') throw new Error('not found');
        return { thread: { id: params.threadId } };
      }
      if (method === 'turn/start') {
        // Emit streaming notifications asynchronously for sendTurn
        queueMicrotask(() => {
          provider.emit('notification', {
            method: 'item/agentMessage/delta',
            params: { threadId: params.threadId, delta: 'Live reply' },
          });
          provider.emit('notification', {
            method: 'turn/completed',
            params: { threadId: params.threadId, turn: { status: 'completed' } },
          });
        });
        return { turn: { id: 'turn-live-99' } };
      }
      if (method === 'turn/steer') throw new Error('steer failed');
      if (method === 'turn/interrupt') return {};
      return {};
    });

    const prevNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    let caps: ReturnType<CodexAppServerProvider['getCapabilities']>;
    try {
      caps = await provider.connectAndProbe(process.cwd());
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
    }
    expect(caps.mode).toBe('live');
    expect(caps.connected).toBe(true);
    expect(caps.models[0].id).toBe('gpt-5-codex');
    expect(caps.skills[0].name).toBe('tdd');

    // startThread live
    const started = await provider.startThread({
      cwd: process.cwd(),
      modelId: 'gpt-5-codex',
      permissionMode: 'local_edit',
      approvalMode: 'auto',
    });
    expect(started.threadId).toBe('thr-live-new');

    // resumeThread live (ok & fail)
    expect((await provider.resumeThread('thr-live-new', process.cwd())).ok).toBe(true);
    expect((await provider.resumeThread('thr-missing', process.cwd())).ok).toBe(false);

    const missing = {
      threadId: 'thr-missing', modelId: 'gpt-5-codex', text: 'continue', permissionMode: 'read_only' as const,
    };
    vi.mocked(internal.sendRpc).mockClear();
    await expect(provider.sendTurn(missing)).rejects.toThrow('原 Codex 会话恢复失败');
    await expect(provider.startTurnStreaming({
      ...missing, onReasoningDelta: vi.fn(), onToolActivity: vi.fn(),
      onAgentDelta: vi.fn(), onCompleted: vi.fn(), onError: vi.fn(),
    })).rejects.toThrow('原 Codex 会话恢复失败');
    expect(vi.mocked(internal.sendRpc).mock.calls.map(([m]) => m)).toEqual(['thread/resume', 'thread/resume']);
    const sent = await provider.sendTurn({
      threadId: 'thr-live-new',
      cwd: process.cwd(),
      text: 'hello live',
      contextPrefix: 'CTX',
      modelId: 'gpt-5-codex',
      permissionMode: 'local_analysis',
      images: ['/tmp/img.png'],
      skills: [{ name: 'tdd', path: '/tmp/tdd' }],
    });
    expect(sent.replyText).toBe('Live reply');
    expect(sent).not.toHaveProperty('newThreadId');

    // A separately requested turn still reports turn/failed and turn/interrupted.
    internal.activeTurnByThread.set('thr-live-new', 'prev-turn');
    internal.sendRpc = vi.fn(async (method: string) => {
      if (method === 'turn/steer') throw new Error('cannot steer');
      if (method === 'turn/interrupt') return {};
      if (method === 'turn/start') return { turn: { id: 'turn-fail-1' } };
      return {};
    });

    let gotErr = '';
    await provider.startTurnStreaming({
      threadId: 'thr-live-new',
      text: 'steer test',
      modelId: 'gpt-5-codex',
      permissionMode: 'local_edit',
      steerIfRunning: false,
      onReasoningDelta: () => {},
      onToolActivity: () => {},
      onAgentDelta: () => {},
      onCompleted: () => {},
      onError: (e) => {
        gotErr = e;
      },
    });
    provider.emit('notification', { method: 'turn/failed', params: { threadId: 'thr-live-new', error: { message: 'boom' } } });
    expect(gotErr).toBe('boom');

    // turn/interrupted with partial text
    let interruptedReply = '';
    await provider.startTurnStreaming({
      threadId: 'thr-live-new',
      text: 'interrupt test',
      modelId: 'gpt-5-codex',
      permissionMode: 'local_edit',
      onReasoningDelta: () => {},
      onToolActivity: () => {},
      onAgentDelta: () => {},
      onCompleted: (t) => {
        interruptedReply = t;
      },
      onError: () => {},
    });
    provider.emit('notification', { method: 'item/completed', params: { threadId: 'thr-live-new', item: { type: 'agentMessage', text: 'partial' } } });
    provider.emit('notification', { method: 'turn/interrupted', params: { threadId: 'thr-live-new' } });
    expect(interruptedReply).toContain('[已打断]');

    provider.disconnect();
  });

  it('migrates a v1 SQLite database to v3 with WAL checkpoint pre-migration backup', () => {
    const dir = makeDir('wb-mig-');
    const dbPath = path.join(dir, 'v1.sqlite3');
    const backupsDir = path.join(dir, 'backups');
    fs.mkdirSync(backupsDir, { recursive: true });

    // Create a minimal v1 DB with legacy tables and an inbox card
    const rawDb = new DatabaseSync(dbPath);
    const schemaSql = fs.readFileSync(path.resolve(process.cwd(), 'src/server/db/schema.sql'), 'utf-8');
    rawDb.exec(schemaSql);
    rawDb.exec('CREATE TABLE knowledge_notes (id TEXT PRIMARY KEY);');
    rawDb.exec("INSERT INTO schema_migrations (version, name, applied_at, checksum) VALUES (1, 'v1', '2026-01-01T00:00:00.000Z', 'abc');");
    rawDb.exec(
      "INSERT INTO projects (id, name, created_at, updated_at) VALUES ('proj-default', 'Default', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');"
    );
    rawDb.exec(
      "INSERT INTO boards (id, project_id, name, columns_json, auto_transitions_json, created_at, updated_at) VALUES ('board-default', 'proj-default', 'Board', '[]', '{}', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');"
    );
    rawDb.exec(
      "INSERT INTO cards (id, project_id, board_id, title, status, created_at, updated_at) VALUES ('CARD-V1', 'proj-default', 'board-default', 'Old Inbox', 'inbox', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');"
    );
    rawDb.close();

    const wbDb = new WorkbenchDatabase(dbPath, backupsDir);
    openDbs.push(wbDb);
    expect(wbDb.getSchemaVersion()).toBe(CURRENT_SCHEMA_VERSION);

    const migratedCard = wbDb.db.prepare("SELECT status FROM cards WHERE id = 'CARD-V1'").get() as { status: string };
    expect(migratedCard.status).toBe('planned');
    const legacyTable = wbDb.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='knowledge_notes'")
      .get();
    expect(legacyTable).toBeUndefined();
    expect(fs.readdirSync(backupsDir).some((f) => f.startsWith(`pre-migration-v1-to-v${CURRENT_SCHEMA_VERSION}-`))).toBe(true);
  });

  it('covers Slack pre-filter edge cases, full redaction patterns, remote API rules & mocked LLM summarizer', async () => {
    const dir = makeDir('wb-slack-');
    const { services } = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir], webhookSecret: 'sec' });
    openDbs.push(services.wbDb);

    // Pre-filter edge cases
    expect(services.slackService.preFilterMessage({ workspace_id: 'W', channel_id: 'C', channel_type: 'channel', message_ts: '1', sender_id: 'U', sender_name: 'A', text: '   ' }).skip_reason).toBe('empty_content');
    expect(services.slackService.preFilterMessage({ workspace_id: 'W', channel_id: 'C', channel_type: 'channel', message_ts: '2', sender_id: 'B', sender_name: 'Bot', text: 'build ok', is_bot: true }).skip_reason).toBe('untargeted_bot_message');
    expect(services.slackService.preFilterMessage({ workspace_id: 'W', channel_id: 'D1', channel_type: 'dm', message_ts: '3', sender_id: 'U', sender_name: 'A', text: '请帮我看下接口报错' }).hit_rule).toBe('direct_or_group_dm');
    expect(services.slackService.preFilterMessage({ workspace_id: 'W', channel_id: 'C', channel_type: 'channel', message_ts: '4', sender_id: 'U', sender_name: 'A', text: '已补充日志', replied_to_user: true }).hit_rule).toBe('reply_to_user_thread');
    expect(services.slackService.preFilterMessage({ workspace_id: 'W', channel_id: 'C', channel_type: 'channel', message_ts: '5', sender_id: 'U', sender_name: 'Me', text: '我来跟进这个任务', from_user: true }).hit_rule).toBe('user_authored');
    expect(services.slackService.preFilterMessage({ workspace_id: 'W', channel_id: 'C', channel_type: 'channel', message_ts: '6', sender_id: 'U', sender_name: 'Bob', text: '普通频道讨论' }).skip_reason).toBe('no_direct_relevance_signal');

    // Full redaction patterns
    const raw = [
      '-----BEGIN RSA PRIVATE KEY-----\nabc123\n-----END RSA PRIVATE KEY-----',
      'xoxb-1234567890-abcdef',
      'ghp_1234567890abcdef123456',
      'Bearer eyJhbGciOiJIUzI1NiJ9',
      '客户名称：AcmeCorp',
      '手机 +86 13812345678',
    ].join('\n');
    const red = services.slackService.redactSensitiveText(raw);
    expect(red.ok).toBe(true);
    expect(red.redacted_text).toContain('[REDACTED_PRIVATE_KEY]');
    expect(red.redacted_text).toContain('[REDACTED_SLACK_TOKEN]');
    expect(red.redacted_text).toContain('[REDACTED_GITHUB_TOKEN]');
    expect(red.redacted_text).toContain('Bearer [REDACTED_TOKEN]');
    expect(red.redacted_text).toContain('[REDACTED_CUSTOMER]');
    expect(red.redacted_text).toContain('[REDACTED_PHONE]');

    // Remote API rules: DM denied by default, allowed when explicitly enabled
    services.boardService.updateModelProfile('profile-slack-default', {
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      allow_remote_api: true,
      remote_policy_acknowledged: true,
      remote_data_policy_known: true,
    });
    const dmBlocked = await services.slackService.ingestCollectorBatch({
      messages: [
        { workspace_id: 'W', channel_id: 'D-PRIV', channel_type: 'dm', message_ts: '100.1', sender_id: 'U2', sender_name: 'Boss', text: '请排查线上超时问题' },
      ],
    });
    expect(dmBlocked.queued_local_count).toBe(1);

    // Mock global fetch to exercise remote LLM summarizer call
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    {
                      keep: true,
                      item_type: 'bug',
                      title: '排查线上超时问题',
                      summary: 'DM 反馈线上超时',
                      next_step: '查看监控',
                      related_refs: [],
                      confidence: 0.92,
                    },
                  ],
                }),
              },
            },
          ],
        }),
      }))
    );

    services.slackService.upsertRemoteRule({
      scope_type: 'dm',
      scope_id: 'D-PRIV',
      scope_label: 'DM Boss',
      allow_remote_api: true,
      reason: 'explicitly allowed',
    });

    const dmAllowed = await services.slackService.ingestCollectorBatch({
      messages: [
        { workspace_id: 'W', channel_id: 'D-PRIV', channel_type: 'dm', message_ts: '100.2', sender_id: 'U2', sender_name: 'Boss', text: '请紧急修复线上 502 错误' },
      ],
    });
    expect(dmAllowed.cards_created).toBe(1);
  });

  it('covers SessionService live streaming mode, sub-session limits, Webhook edge errors, CardService filters & StateMachine', async () => {
    const dir = makeDir('wb-misc-');
    const { app, services } = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir], webhookSecret: 'wh-sec' });
    openDbs.push(services.wbDb);

    // Webhook edge errors: oversized >1MB, non-digit timestamp, wrong signature, empty secret signPayload
    const huge = 'x'.repeat(1024 * 1024 + 5);
    const rHuge = services.webhookService.verifyAndRecord({
      source: 'slack',
      rawBody: huge,
      signature: 'a',
      timestampHeader: '123',
      replayId: 'r-big',
    });
    expect(rHuge.ok).toBe(false);
    if (!rHuge.ok) expect(rHuge.statusCode).toBe(413);

    const rBadTs = services.webhookService.verifyAndRecord({
      source: 'slack',
      rawBody: '{}',
      signature: 'a',
      timestampHeader: '12.34',
      replayId: 'r-badts',
    });
    expect(rBadTs.ok).toBe(false);
    if (!rBadTs.ok) expect(rBadTs.statusCode).toBe(401);

    const nowSec = Math.floor(Date.now() / 1000);
    const rBadSig = services.webhookService.verifyAndRecord({
      source: 'slack',
      rawBody: '{}',
      signature: 'wrong-sig',
      timestampHeader: String(nowSec),
      replayId: 'r-badsig',
    });
    expect(rBadSig.ok).toBe(false);
    if (!rBadSig.ok) expect(rBadSig.statusCode).toBe(401);

    // State machine quoted text & more branches
    expect(parseNaturalLanguageStatusIntent('> 他说：完成了', 'pending_review').intent).toBe('none');
    expect(parseNaturalLanguageStatusIntent('   ', 'planned').intent).toBe('none');
    expect(parseNaturalLanguageStatusIntent('先完成了，帮我关掉', 'in_progress').requires_confirmation).toBe(true);
    expect(validateStatusTransition('in_progress', 'in_progress', { actorType: 'user' }).reason).toBe('idempotent_same_status');
    expect(validateStatusTransition('in_progress', 'done', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);

    // CardService listCards filters + recordConflictEvent
    const card = services.cardService.createCard({
      title: 'Filter Target',
      priority: 'P2',
      repository_refs: ['/repo/a'],
      source_refs: [{ id: 's1', source_system: 'slack', label: 'msg', url: null, added_at: new Date().toISOString() }],
    }).card;
    expect(() =>
      services.cardService.transitionStatus(card.id, 'in_progress', {
        expected_version: 99,
        explicit_user_action: true,
      })
    ).toThrow();
    expect(
      services.cardService.listCards({
        status: ['planned'],
        priority: 'P2',
        sourceSystem: 'slack',
        repository: '/repo/a',
      }).length
    ).toBe(1);

    // SessionService live streaming path + sub-session grandchild block
    const work = (await services.sessionService.startWorkSession({ cardId: card.id, skipWorktree: true })).session;
    const childQ = await services.sessionService.createQuestionSession({
      cardId: card.id,
      sessionKind: 'review',
      parentSessionId: work.id,
    });
    await expect(
      services.sessionService.createQuestionSession({
        cardId: card.id,
        sessionKind: 'question',
        parentSessionId: childQ.id,
      })
    ).rejects.toThrow();

    // Simulate live mode on codexProvider to cover SessionService live streaming callbacks
    const baseCaps = services.codexProvider.getCapabilities();
    vi.spyOn(services.codexProvider, 'getCapabilities').mockReturnValue({
      ...baseCaps,
      mode: 'live',
      connected: true,
      providerVersion: '1.0',
      models: [{ id: 'gpt-5', displayName: 'GPT-5', supportedReasoningEfforts: ['medium'], defaultReasoningEffort: 'medium', inputModalities: ['text'] }],
      skills: [],
    });
    vi.spyOn(services.codexProvider, 'startTurnStreaming').mockImplementation(async (p) => {
      p.onReasoningDelta('step 1');
      p.onToolActivity('run test');
      p.onAgentDelta('hello ');
      p.onCompleted('hello world');
      return { turnId: 'turn-mock-1' };
    });

    const liveRes = await services.sessionService.sendMessage(work.id, { text: 'run live stream' });
    expect(liveRes.session.provider_thread_id).toBe(work.provider_thread_id);

    // Also test onError callback in live streaming mode
    vi.spyOn(services.codexProvider, 'startTurnStreaming').mockImplementation(async (p) => {
      p.onError('stream failed');
      return { turnId: 'turn-mock-err' };
    });
    await services.sessionService.sendMessage(work.id, { text: 'trigger error' });

    // HTTP 413 turn attachment limit & approval endpoint error
    const server = http.createServer(app);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const base = `http://127.0.0.1:${port}`;

    // Insert a fake 200MB attachment record for turn-full so next upload hits 413
    services.wbDb.db
      .prepare(
        `INSERT INTO attachments (id, card_id, session_id, turn_id, file_name, mime_type, size_bytes, is_image, storage_path, created_at)
         VALUES ('att-big', ?, ?, 'turn-full', 'big.bin', 'application/octet-stream', ?, 0, '/tmp/big', ?)`
      )
      .run(card.id, work.id, 200 * 1024 * 1024, new Date().toISOString());

    const form = new FormData();
    form.append('file', new Blob(['x'], { type: 'text/plain' }), 'extra.txt');
    form.append('turn_id', 'turn-full');
    const r413 = await fetch(`${base}/api/cards/${card.id}/attachments`, { method: 'POST', body: form });
    expect(r413.status).toBe(413);

    const rBadApp = await fetch(`${base}/api/sessions/${work.id}/approval`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ request_id: 999, decision: 'accept' }),
    });
    expect(rBadApp.status).toBe(400);

    // Exercise API error-handling branches (400 / 403 / 404)
    const j = (body: unknown) => ({ headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect((await fetch(`${base}/api/projects/nope`, { method: 'PATCH', ...j({ name: 'x' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/boards/nope/settings`, { method: 'PATCH', ...j({ name: 'x' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/cards`, { method: 'POST', ...j({ title: '' }) })).status).toBe(400);
    expect((await fetch(`${base}/api/cards/nope/transition`, { method: 'POST', ...j({ target_status: 'done' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/cards/nope/comments`, { method: 'POST', ...j({ body: 'hi' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/cards/nope/sources`, { method: 'POST', ...j({ source_system: 'web', label: 'a' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/cards/nope/archive`, { method: 'POST', ...j({ archive: true }) })).status).toBe(404);
    expect((await fetch(`${base}/api/cards/nope`, { method: 'DELETE' })).status).toBe(404);
    expect((await fetch(`${base}/api/cards/nope/sessions/start`, { method: 'POST', ...j({}) })).status).toBe(404);
    expect((await fetch(`${base}/api/cards/nope/sessions/question`, { method: 'POST', ...j({}) })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/nope/interrupt`, { method: 'POST' })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/nope/messages`, { method: 'POST', ...j({ text: 'hi' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/nope/report-complete`, { method: 'POST', ...j({ summary: 'x' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/nope/recover`, { method: 'POST', ...j({}) })).status).toBe(404);
    expect((await fetch(`${base}/api/sessions/nope/control`, { method: 'POST', ...j({ action: 'pin' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/cards/nope/authorizations`, { method: 'POST', ...j({ session_id: 's', action_category: 'local_file_edit' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/worktrees/remove`, { method: 'POST', ...j({ repo_path: '/etc', worktree_path: '/etc' }) })).status).toBe(403);
    expect((await fetch(`${base}/api/model-profiles/nope`, { method: 'PATCH', ...j({ model: 'x' }) })).status).toBe(404);
    expect((await fetch(`${base}/api/backups/restore`, { method: 'POST', ...j({ backup_dir: path.join(dir, 'missing-bk') }) })).status).toBe(400);
    expect((await fetch(`${base}/api/codex/capabilities?refresh=true`)).status).toBe(200);
  });

  it('covers Codex error/fallback probe, sendRpc/sendNotification, Slack LLM error fallback, and CardService multi-status sorting', async () => {
    // Codex connectAndProbe in test mode + failure fallback + sendRpc/sendNotification
    const provider = new CodexAppServerProvider();
    const mockCaps = await provider.connectAndProbe(process.cwd());
    expect(mockCaps.mode).toBe('fallback');
    expect(mockCaps.skills.length).toBeGreaterThan(0);

    const internal = provider as unknown as {
      proc: { stdin: PassThrough; stdout: PassThrough; kill: () => void } | null;
      spawnStdioProcess: (cwd: string) => Promise<void>;
      sendRpc: (method: string, params: Record<string, unknown>, timeoutMs?: number) => Promise<unknown>;
      sendNotification: (method: string, params: Record<string, unknown>) => void;
    };

    // Failing spawn -> fallback with error message
    internal.spawnStdioProcess = vi.fn(async () => {
      throw new Error('spawn failed');
    });
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'development';
    try {
      const errCaps = await provider.connectAndProbe(process.cwd());
      expect(errCaps.mode).toBe('fallback');
      expect(errCaps.error).toContain('spawn failed');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }

    // sendRpc when proc not running rejects
    await expect(internal.sendRpc('ping', {})).rejects.toThrow('未运行');

    // sendRpc timeout & sendNotification write
    const stdin = new PassThrough();
    const written: string[] = [];
    stdin.on('data', (c) => written.push(c.toString('utf8')));
    internal.proc = { stdin, stdout: new PassThrough(), kill: vi.fn() };
    internal.sendNotification('initialized', {});
    expect(written.join('')).toContain('"initialized"');
    await expect(internal.sendRpc('slow', {}, 20)).rejects.toThrow('RPC 超时');
    provider.disconnect();

    // Slack remote summarizer HTTP 500 error path + keep:false filtering + CardService multi-status default sort
    const dir = makeDir('wb-sort-');
    const { services } = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir], webhookSecret: 's' });
    openDbs.push(services.wbDb);

    services.cardService.createCard({ title: 'S1', status: 'planned', priority: 'P0' });
    services.cardService.createCard({ title: 'S2', status: 'planned', priority: 'P3' });
    services.cardService.createCard({ title: 'S3', status: 'in_progress', priority: 'P1' });
    services.cardService.createCard({ title: 'S4', status: 'pending_review', priority: 'P2' });
    services.cardService.createCard({ title: 'S5', status: 'blocked', priority: null });
    services.cardService.createCard({ title: 'S6', status: 'done', priority: 'P1' });
    services.cardService.createCard({ title: 'S7', status: 'canceled', priority: 'P2' });
    expect(services.cardService.listCards({ sortMode: 'default' }).length).toBe(7);

    // Webhook signPayload with empty secret throws
    const dir2 = makeDir('wb-nosec-');
    const { services: s2 } = createWorkbenchApp({ dataDir: dir2, allowedRoots: [dir2], webhookSecret: '' });
    openDbs.push(s2.wbDb);
    expect(() => s2.webhookService.signPayload('{}', 123, 'r1', 'slack')).toThrow('未配置');

    // Slack remote fetch failure gracefully records failure without crashing batch
    services.boardService.updateModelProfile('profile-slack-default', {
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      allow_remote_api: true,
      remote_policy_acknowledged: true,
      remote_data_policy_known: true,
    });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 500, text: async () => 'server error' })));
    const failBatch = await services.slackService.ingestCollectorBatch({
      messages: [
        { workspace_id: 'W', channel_id: 'C-ERR', channel_type: 'channel', message_ts: '200.1', sender_id: 'U', sender_name: 'A', text: '@me 修复接口 500 错误', mentions_user: true },
      ],
    });
    expect(failBatch.cards_created).toBe(1);
  });

  it('exercises real spawnStdioProcess JSON-RPC framing, concurrent spawn lock, stderr draining, exit cleanup, and Slack/Card edge paths', async () => {
    // Create a tiny fake `codex` executable in a temp dir on PATH
    const binDir = makeDir('wb-fakebin-');
    const fakeCodexPath = path.join(binDir, 'codex');
    fs.writeFileSync(
      fakeCodexPath,
      `#!/usr/bin/env node
const readline = require('node:readline');
process.stderr.write('startup banner\\n');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  try {
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { version: 'fake-1.0' } } }) + '\\n');
    } else if (msg.method === 'model/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [{ id: 'fake-model', displayName: 'Fake', inputModalities: ['text'], supportedReasoningEfforts: ['medium'], defaultReasoningEffort: 'medium' }] } }) + '\\n');
    } else if (msg.method === 'skills/list') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { data: [] } }) + '\\n');
    } else if (msg.method === 'echo/error') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -1, message: 'rpc err' } }) + '\\n');
    } else if (msg.method === 'trigger/events') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: 500, method: 'commandExecution/requestApproval', params: { command: 'ls' } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'hi' } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
    }
  } catch {}
});
`,
      { mode: 0o755 }
    );

    const prevPath = process.env.PATH ?? '';
    const prevEnv = process.env.NODE_ENV;
    process.env.PATH = `${binDir}${path.delimiter}${prevPath}`;
    process.env.NODE_ENV = 'development';

    const provider = new CodexAppServerProvider();
    try {
      // Concurrent connectAndProbe exercises spawnPromise serialization
      const [c1, c2] = await Promise.all([provider.connectAndProbe(binDir), provider.connectAndProbe(binDir)]);
      expect(c1.mode).toBe('live');
      expect(c2.mode).toBe('live');
      expect(c1.models[0].id).toBe('fake-model');

      const internal = provider as unknown as {
        sendRpc: (method: string, params: Record<string, unknown>) => Promise<unknown>;
      };

      const seenServerReqs: unknown[] = [];
      const seenNotifs: unknown[] = [];
      provider.on('server_request', (r) => seenServerReqs.push(r));
      provider.on('notification', (n) => seenNotifs.push(n));

      await internal.sendRpc('trigger/events', {});
      expect(seenServerReqs.length).toBeGreaterThanOrEqual(1);
      expect(seenNotifs.length).toBeGreaterThanOrEqual(1);

      await expect(internal.sendRpc('echo/error', {})).rejects.toThrow('rpc err');

      // Kill child to verify exit handler cleans up state
      const exitPromise = new Promise<void>((resolve) => provider.once('exit', () => resolve()));
      provider.disconnect();
      await Promise.race([exitPromise, new Promise((r) => setTimeout(r, 500))]);
      expect(provider.getCapabilities().mode).toBe('fallback');
    } finally {
      provider.disconnect();
      process.env.PATH = prevPath;
      process.env.NODE_ENV = prevEnv;
    }

    // CardService idempotent transition/comment + Slack keep:false & followup card update
    const dir = makeDir('wb-final-');
    const { services } = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir], webhookSecret: 's' });
    openDbs.push(services.wbDb);

    const card = services.cardService.createCard({ title: 'Idem Card', status: 'planned' }).card;
    const t1 = services.cardService.transitionStatus(card.id, 'in_progress', {
      explicit_user_action: true,
      idempotency_key: 'tr-1',
    });
    const t2 = services.cardService.transitionStatus(card.id, 'in_progress', {
      explicit_user_action: true,
      idempotency_key: 'tr-1',
    });
    expect(t2.card.version).toBe(t1.card.version);

    const cm1 = services.cardService.addComment(card.id, 'first note', { idempotency_key: 'cm-1' });
    const cm2 = services.cardService.addComment(card.id, 'first note', { idempotency_key: 'cm-1' });
    expect(cm2.event.event_id).toBe(cm1.event.event_id);

    // Slack keep:false skipped
    const skipRes = await services.slackService.ingestCollectorBatch({
      messages: [
        { workspace_id: 'W', channel_id: 'C1', channel_type: 'channel', message_ts: '300.1', sender_id: 'U', sender_name: 'A', text: '@me 闲聊一下周末去哪玩', mentions_user: true },
      ],
      customSummarizer: async () => [
        { keep: false, item_type: 'todo', title: '', summary: '', next_step: '', related_refs: [], confidence: 0.2 },
      ],
    });
    expect(skipRes.cards_created).toBe(0);
    expect(skipRes.skipped).toBeGreaterThanOrEqual(1);

    // Exercise KeychainService OS keychain path (stdin `security -i` with hex `-X`, find, delete) via fake `security` binary
    const secBinDir = makeDir('wb-secbin-');
    const secStore = path.join(secBinDir, 'store.txt');
    fs.writeFileSync(
      path.join(secBinDir, 'security'),
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '-i') {
  const input = fs.readFileSync(0, 'utf8');
  const m = input.match(/-X ([0-9a-f]+)/i);
  const val = m ? Buffer.from(m[1], 'hex').toString('utf8') : '';
  fs.writeFileSync(${JSON.stringify(secStore)}, val);
} else if (args[0] === 'find-generic-password') {
  if (fs.existsSync(${JSON.stringify(secStore)})) {
    process.stdout.write(fs.readFileSync(${JSON.stringify(secStore)}, 'utf8') + '\\n');
  } else {
    process.exit(1);
  }
} else if (args[0] === 'delete-generic-password') {
  if (fs.existsSync(${JSON.stringify(secStore)})) fs.unlinkSync(${JSON.stringify(secStore)});
}
`,
      { mode: 0o755 }
    );
    const savedPath = process.env.PATH ?? '';
    process.env.PATH = `${secBinDir}${path.delimiter}${savedPath}`;
    try {
      const osKc = new KeychainService({ useOsKeychain: true });
      osKc.setSecret('test-ref', '  line1\nline2  ');
      expect(osKc.getSecret('test-ref')).toBe('  line1\nline2  ');
      expect(() => osKc.setSecret('bad\nref', 'val')).toThrow();
      osKc.deleteSecret('test-ref');
      expect(osKc.getSecret('test-ref')).toBeNull();
    } finally {
      process.env.PATH = savedPath;
    }

    // Regression: multi-repo sibling selection where common parent sits above allowedRoots falls back cleanly,
    // while unconfigured paths registered in repo-index CANNOT bypass server-configured allowedRoots
    const extRoot = makeDir('wb-ext-');
    const repoA = path.join(extRoot, 'repo-a');
    const repoB = path.join(extRoot, 'repo-b');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    const { services: multiSvc } = createWorkbenchApp({
      dataDir: makeDir('wb-multi-data-'),
      allowedRoots: [repoA, repoB],
      webhookSecret: 's',
    });
    openDbs.push(multiSvc.wbDb);
    const multiCard = multiSvc.cardService.createCard({ title: 'Multi Repo Card' }).card;
    const multiSess = await multiSvc.sessionService.startWorkSession({
      cardId: multiCard.id,
      repoPaths: [repoA, repoB],
      skipWorktree: true,
      permissionMode: 'local_edit',
    });
    expect(multiSess.session.cwd).toBe(fs.realpathSync(repoA));

    // Registering /etc in repo-index MUST NOT bypass allowedRoots
    multiSvc.boardService.saveRepoIndex([
      { id: 'evil', name: 'etc', path: '/etc', keywords: ['etc'], description: '' },
    ]);
    const evilCard = multiSvc.cardService.createCard({ title: 'Evil Repo Card' }).card;
    await expect(
      multiSvc.sessionService.startWorkSession({
        cardId: evilCard.id,
        repoPaths: ['/etc'],
        skipWorktree: true,
      })
    ).rejects.toThrow();

    // Regression: updateCard idempotency_key checked before expected_version
    const beforeVer = multiSvc.cardService.getCard(multiCard.id)!.version;
    const u1 = multiSvc.cardService.updateCard(multiCard.id, {
      title: 'Multi Repo Card v2',
      expected_version: beforeVer,
      idempotency_key: 'idem-ver-1',
    });
    const u2 = multiSvc.cardService.updateCard(multiCard.id, {
      title: 'Multi Repo Card v2',
      expected_version: beforeVer,
      idempotency_key: 'idem-ver-1',
    });
    expect(u2.version).toBe(u1.version);

    // CardService agentStatus filter
    await services.sessionService.startWorkSession({ cardId: card.id, skipWorktree: true });
    expect(services.cardService.listCards({ agentStatus: 'idle' }).length).toBeGreaterThanOrEqual(1);
  });
});
