import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';

interface RunningServer {
  baseUrl: string;
  server: http.Server;
  dir: string;
  services: ReturnType<typeof createWorkbenchApp>['services'];
}

const running: RunningServer[] = [];

async function startServer(overrides?: Parameters<typeof createWorkbenchApp>[0]): Promise<RunningServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-api-'));
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'api-test-secret',
    ...overrides,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  const entry: RunningServer = { baseUrl: `http://127.0.0.1:${addr.port}`, server, dir, services };
  running.push(entry);
  return entry;
}

afterEach(async () => {
  while (running.length > 0) {
    const item = running.pop()!;
    await new Promise<void>((resolve) => {
      if (typeof item.server.closeAllConnections === 'function') item.server.closeAllConnections();
      item.server.close(() => resolve());
    });
    try {
      item.services.wbDb.close();
    } catch {
      // ignore
    }
    fs.rmSync(item.dir, { recursive: true, force: true });
  }
});

describe('HTTP API Routes, Security Guards & Error Handling', () => {
  it('requires confirmation for the exact context revision and preserves constraints across refreshes', async () => {
    const { baseUrl, services } = await startServer();
    const { cardService, sessionService, codexProvider } = services;
    const { card } = cardService.createCard({ title: '上下文', status: 'planned' });
    const { session, snapshot } = await sessionService.startWorkSession({
      cardId: card.id, confirmedScope: '核对模板参数', prohibitions: ['不可写入生产'], skipWorktree: true,
    });
    const send = vi.spyOn(codexProvider, 'sendTurn');
    const post = (revision?: string) => fetch(`${baseUrl}/api/sessions/${session.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '继续排查', context_revision: revision }),
    });
    expect((await post()).status).toBe(200);
    expect(send.mock.calls[0][0].contextPrefix).toContain('核对模板参数');
    expect(send.mock.calls[0][0].contextPrefix).toContain('不可写入生产');
    const count = sessionService.getSessionEvents(session.id).length;
    cardService.updateCard(card.id, { description: '新增验收要求' });
    const conflict = await post();
    expect(conflict.status).toBe(409);
    const first = await conflict.json();
    expect(first.code).toBe('CONTEXT_REFRESH_REQUIRED');
    cardService.addComment(card.id, 'a'.repeat(330) + '保留末尾的限制');
    for (let i = 0; i < 12; i++) cardService.addComment(card.id, `更新 ${i}`);
    const stale = await post(first.revision);
    expect(stale.status).toBe(409);
    expect(send).toHaveBeenCalledTimes(1);
    expect(sessionService.getSessionEvents(session.id)).toHaveLength(count);
    const current = await stale.json();
    expect((await post(current.revision)).status).toBe(200);
    const prefix = send.mock.calls[1][0].contextPrefix;
    expect(prefix).toContain('新增验收要求');
    expect(prefix).toContain('保留末尾的限制');
    expect(prefix).toContain('不可写入生产');
    const updated = sessionService.getSession(session.id)!;
    expect(updated.provider_thread_id).toBe(session.provider_thread_id);
    expect(updated.task_context_snapshot_id).not.toBe(snapshot.id);
    expect(sessionService.getSnapshot(snapshot.id)?.user_requirements).not.toContain('新增验收要求');
    expect(sessionService.getSnapshot(updated.task_context_snapshot_id!)?.confirmed_scope).toBe('核对模板参数');
    expect((await post()).status).toBe(200);
    expect(send.mock.calls[2][0].contextPrefix).toBeUndefined();
    cardService.updateCard(card.id, { repository_refs: ['repo-b'] });
    const repoChange = await post();
    expect(repoChange.status).toBe(409);
    expect((await repoChange.json()).error).toContain('关联仓库');
  });

  it('creates independent writable sessions only on explicit request and reuses a retried start', async () => {
    const { baseUrl, services, dir } = await startServer();
    const { card } = services.cardService.createCard({ title: '同卡多会话', status: 'planned' });
    const start = (options = {}) => fetch(`${baseUrl}/api/cards/${card.id}/sessions/start`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ skip_worktree: true, permission_mode: 'local_edit', ...options }),
    });
    const first = (await (await start()).json()).session;
    expect((await start({ create_new: 'false' })).status).toBe(400);
    expect((await (await start()).json()).session.id).toBe(first.id);

    const options = { create_new: true, idempotency_key: 'another', repo_paths: [dir] };
    const response = await start(options);
    expect(response.status).toBe(201);
    const { session: second, snapshot } = await response.json();
    expect(second).toMatchObject({ card_id: card.id, session_kind: 'work', permission_mode: 'local_edit' });
    expect(second.id).not.toBe(first.id);
    expect(second.provider_thread_id).not.toBe(first.provider_thread_id);
    expect(snapshot.id).not.toBe(first.task_context_snapshot_id);
    expect(snapshot.repository_path).toBe(fs.realpathSync(dir));
    expect(snapshot.user_requirements).toContain(`task/${card.id.toLowerCase()}-${second.id}`);
    expect((await (await start()).json()).session.id).toBe(second.id);
    const service = services.sessionService;
    service.updateSessionControl(first.id, 'pin');
    expect((await (await start()).json()).session.id).toBe(first.id);
    const retry = await start(options);
    expect(retry.status).toBe(200);
    expect((await retry.json()).session.id).toBe(second.id);
    expect(services.cardService.getCard(card.id)?.session_refs).toEqual([first.id, second.id]);
    expect(service.listSessions({ cardId: card.id })).toHaveLength(2);

    const grant = { cardId: card.id, actionCategory: 'local_file_edit' as const };
    service.grantAuthorization({ ...grant, sessionId: first.id, targetPaths: [dir] });
    expect(service.verifyAuthorization({ ...grant, sessionId: second.id }).allowed).toBe(false);
    await service.sendMessage(first.id, { text: '第一条会话的消息' });
    expect(service.getSessionEvents(first.id).some((event) => event.event_type === 'user_message')).toBe(true);
    expect(service.getSessionEvents(second.id)).toEqual([]);
  });

  it('enforces fail-closed LAN auth (503 when key unset, 401 on wrong key, 200 on valid key)', async () => {
    const noKey = await startServer({ allowLan: true, lanAccessKey: null });
    const r503 = await fetch(`${noKey.baseUrl}/api/projects`);
    expect(r503.status).toBe(503);

    const withKey = await startServer({ allowLan: true, lanAccessKey: 'super-lan-key' });
    const r401 = await fetch(`${withKey.baseUrl}/api/projects`, { headers: { 'x-workbench-key': 'wrong' } });
    expect(r401.status).toBe(401);

    const r200 = await fetch(`${withKey.baseUrl}/api/projects`, { headers: { 'x-workbench-key': 'super-lan-key' } });
    expect(r200.status).toBe(200);
  });

  it('verifies webhook HMAC against raw HTTP bytes (preserving whitespace/key order) and fails closed when secret unset', async () => {
    const unset = await startServer({ webhookSecret: '' });
    const rUnset = await fetch(`${unset.baseUrl}/api/webhooks/slack`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [] }),
    });
    expect(rUnset.status).toBe(503);

    const srv = await startServer({ webhookSecret: 'raw-body-secret' });
    // Pretty-printed JSON with whitespace & custom key order
    const rawBody = '{\n  "extra": 1,\n  "messages": []\n}';
    const nowSec = Math.floor(Date.now() / 1000);
    const replayId = 'wh-raw-1';
    const sig = srv.services.webhookService.signPayload(rawBody, nowSec, replayId, 'slack');

    const okRes = await fetch(`${srv.baseUrl}/api/webhooks/slack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-workbench-signature': sig,
        'x-workbench-timestamp': String(nowSec),
        'x-workbench-replay-id': replayId,
      },
      body: rawBody,
    });
    expect(okRes.status).toBe(200);

    // Replay returns 409
    const dupRes = await fetch(`${srv.baseUrl}/api/webhooks/slack`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-workbench-signature': sig,
        'x-workbench-timestamp': String(nowSec),
        'x-workbench-replay-id': replayId,
      },
      body: rawBody,
    });
    expect(dupRes.status).toBe(409);

    // Other source returns 200 when signed for that source
    const ghSig = srv.services.webhookService.signPayload(rawBody, nowSec, 'wh-gh-1', 'github');
    const ghRes = await fetch(`${srv.baseUrl}/api/webhooks/github`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-workbench-signature': ghSig,
        'x-workbench-timestamp': String(nowSec),
        'x-workbench-replay-id': 'wh-gh-1',
      },
      body: rawBody,
    });
    expect(ghRes.status).toBe(200);
  });

  it('returns JSON errors for malformed JSON and missing body on Express 5', async () => {
    const srv = await startServer();

    const badJson = await fetch(`${srv.baseUrl}/api/cards`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{invalid-json',
    });
    expect(badJson.status).toBe(400);
    const badData = (await badJson.json()) as { error: string };
    expect(badData.error).toContain('JSON');

    // POST without Content-Type or body should not crash with TypeError on req.body
    const noBody = await fetch(`${srv.baseUrl}/api/repo-index/match`, { method: 'POST' });
    expect(noBody.status).toBe(200);
  });

  it('exercises full REST API lifecycle: projects, boards, cards, attachments, sessions, settings, slack, backups, SSE', async () => {
    const srv = await startServer();
    const j = (body: unknown) => ({
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    // SSE stream connects and receives connected event
    const sseController = new AbortController();
    const sseRes = await fetch(`${srv.baseUrl}/api/events/stream`, { signal: sseController.signal });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(new TextDecoder().decode(firstChunk.value)).toContain('event: connected');

    // Projects
    const pCreate = await fetch(`${srv.baseUrl}/api/projects`, { method: 'POST', ...j({ name: 'Proj HTTP' }) });
    expect(pCreate.status).toBe(201);
    const { project } = (await pCreate.json()) as { project: { id: string } };
    expect((await fetch(`${srv.baseUrl}/api/projects/${project.id}`, { method: 'PATCH', ...j({ name: 'Proj HTTP 2' }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/projects`)).status).toBe(200);

    // Boards
    const bCreate = await fetch(`${srv.baseUrl}/api/boards`, { method: 'POST', ...j({ project_id: project.id, name: 'Board HTTP' }) });
    expect(bCreate.status).toBe(201);
    const { board } = (await bCreate.json()) as { board: { id: string } };
    expect((await fetch(`${srv.baseUrl}/api/boards/${board.id}/settings`, { method: 'PATCH', ...j({ name: 'Board Renamed' }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/boards?projectId=${project.id}`)).status).toBe(200);

    // Cards
    const cCreate = await fetch(`${srv.baseUrl}/api/cards`, {
      method: 'POST',
      ...j({ title: 'HTTP Card', board_id: board.id, project_id: project.id, priority: 'P1' }),
    });
    expect(cCreate.status).toBe(201);
    const { card } = (await cCreate.json()) as { card: { id: string; version: number } };
    expect((await fetch(`${srv.baseUrl}/api/cards`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/CARD-NOPE`)).status).toBe(404);

    // Patch + version conflict 409
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}`, { method: 'PATCH', ...j({ title: 'HTTP Card v2', expected_version: card.version }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}`, { method: 'PATCH', ...j({ title: 'Conflict', expected_version: 1 }) })).status).toBe(409);

    // Transition, comment, source, archive, events, export
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/transition`, { method: 'POST', ...j({ target_status: 'in_progress', explicit_user_action: true }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/comments`, { method: 'POST', ...j({ body: 'hello comment' }) })).status).toBe(201);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/sources`, { method: 'POST', ...j({ source_system: 'github', label: 'Issue #2', url: 'https://github.com/a/b/issues/2' }) })).status).toBe(201);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/archive`, { method: 'POST', ...j({ archive: true }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/archive`, { method: 'POST', ...j({ archive: false }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/events`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/export?cardId=${card.id}`)).status).toBe(200);

    // Attachment upload & delete (and unsupported ext rejection)
    const badForm = new FormData();
    badForm.append('file', new Blob(['#!/bin/sh'], { type: 'application/x-sh' }), 'evil.sh');
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/attachments`, { method: 'POST', body: badForm })).status).toBe(400);

    const okForm = new FormData();
    okForm.append('file', new Blob(['hello world'], { type: 'text/plain' }), 'notes.txt');
    const attRes = await fetch(`${srv.baseUrl}/api/cards/${card.id}/attachments`, { method: 'POST', body: okForm });
    expect(attRes.status).toBe(201);
    const { attachment } = (await attRes.json()) as { attachment: { id: string } };
    expect((await fetch(`${srv.baseUrl}/api/attachments/${attachment.id}`, { method: 'DELETE' })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/attachments/att-missing`, { method: 'DELETE' })).status).toBe(404);

    // Image attachment upload, content serving, and sending image in Codex session message
    const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const imgForm = new FormData();
    imgForm.append('file', new Blob([pngBytes], { type: 'image/png' }), 'screenshot.png');
    const imgRes = await fetch(`${srv.baseUrl}/api/cards/${card.id}/attachments`, { method: 'POST', body: imgForm });
    expect(imgRes.status).toBe(201);
    const { attachment: imgAtt } = (await imgRes.json()) as {
      attachment: { id: string; is_image: boolean; storage_path: string; file_name: string };
    };
    expect(imgAtt.is_image).toBe(true);
    expect(imgAtt.storage_path.endsWith('.png')).toBe(true);

    const imgContentRes = await fetch(`${srv.baseUrl}/api/attachments/${imgAtt.id}/content`);
    expect(imgContentRes.status).toBe(200);
    expect(imgContentRes.headers.get('content-type')).toContain('image/png');
    expect(imgContentRes.headers.get('content-disposition')).toBe('inline');
    expect(new Uint8Array(await imgContentRes.arrayBuffer())).toEqual(pngBytes);
    expect((await fetch(`${srv.baseUrl}/api/attachments/att-missing/content`)).status).toBe(404);

    // Sessions & Codex capabilities
    expect((await fetch(`${srv.baseUrl}/api/codex/capabilities`)).status).toBe(200);
    const sStart = await fetch(`${srv.baseUrl}/api/cards/${card.id}/sessions/start`, {
      method: 'POST',
      ...j({ skip_worktree: true }),
    });
    expect(sStart.status).toBe(201);
    const { session } = (await sStart.json()) as { session: { id: string } };
    expect((await fetch(`${srv.baseUrl}/api/sessions?cardId=${card.id}&activeOnly=true`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/sessions/question`, { method: 'POST', ...j({ session_kind: 'question' }) })).status).toBe(201);
    expect((await fetch(`${srv.baseUrl}/api/sessions/${session.id}/messages`, { method: 'POST', ...j({ text: 'hello agent' }) })).status).toBe(200);
    const imgMsgRes = await fetch(`${srv.baseUrl}/api/sessions/${session.id}/messages`, {
      method: 'POST',
      ...j({
        text: '',
        images: [imgAtt.storage_path],
        attachments: [{ id: imgAtt.id, fileName: imgAtt.file_name, path: imgAtt.storage_path }],
      }),
    });
    expect(imgMsgRes.status).toBe(200);
    const imgMsgData = (await imgMsgRes.json()) as {
      userEvent: { payload: { images: string[]; attachments: Array<{ id: string }> } };
    };
    expect(imgMsgData.userEvent.payload.images).toHaveLength(1);
    expect(imgMsgData.userEvent.payload.attachments[0]?.id).toBe(imgAtt.id);

    // Fork session at the first agent reply event (should truncate subsequent events)
    const allEvtsRes = await fetch(`${srv.baseUrl}/api/sessions/${session.id}/events?afterSequence=0`);
    const { events: sourceEvts } = (await allEvtsRes.json()) as {
      events: Array<{ id: string; event_type: string }>;
    };
    const firstAgentEvt = sourceEvts.find((e) => e.event_type === 'agent_message');
    expect(firstAgentEvt).toBeTruthy();
    const forkRes = await fetch(`${srv.baseUrl}/api/sessions/${session.id}/fork`, {
      method: 'POST',
      ...j({ event_id: firstAgentEvt!.id }),
    });
    expect(forkRes.status).toBe(201);
    const { session: forkedSession } = (await forkRes.json()) as {
      session: { id: string; parent_session_id: string };
    };
    expect(forkedSession.id).not.toBe(session.id);
    expect(forkedSession.parent_session_id).toBe(session.id);
    const forkedEvtsRes = await fetch(`${srv.baseUrl}/api/sessions/${forkedSession.id}/events?afterSequence=0`);
    const { events: forkedEvts } = (await forkedEvtsRes.json()) as { events: Array<{ event_type: string }> };
    expect(forkedEvts.length).toBe(2); // first user_message + first agent_message

    // Local file download & security rejection
    const sampleOutputPath = path.join(srv.dir, 'report-output.txt');
    fs.writeFileSync(sampleOutputPath, 'summary-data', 'utf8');
    const dlRes = await fetch(`${srv.baseUrl}/api/files/download?path=${encodeURIComponent(sampleOutputPath)}`);
    expect(dlRes.status).toBe(200);
    expect(await dlRes.text()).toBe('summary-data');
    expect((await fetch(`${srv.baseUrl}/api/files/download?path=${encodeURIComponent('/etc/passwd')}`)).status).toBe(403);
    expect((await fetch(`${srv.baseUrl}/api/sessions/${session.id}/events?afterSequence=0`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/sessions/${session.id}/live-stream`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/sessions/${session.id}/interrupt`, { method: 'POST' })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/sessions/${session.id}/recover`, { method: 'POST', ...j({}) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/sessions/${session.id}/control`, { method: 'POST', ...j({ action: 'pin' }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/sessions/${session.id}/report-complete`, { method: 'POST', ...j({ summary: 'done', tests_passed: true }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}/authorizations`, { method: 'POST', ...j({ session_id: session.id, action_category: 'local_file_edit', target_paths: [srv.dir] }) })).status).toBe(201);

    // Settings, repo-index, worktree-policy, model-profiles, slack, backups
    expect((await fetch(`${srv.baseUrl}/api/model-profiles`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/model-profiles/profile-codex-default`, { method: 'PATCH', ...j({ model: 'gpt-5-codex' }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/repo-index`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/repo-index`, { method: 'PUT', ...j({ repos: [] }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/repo-index/match`, { method: 'POST', ...j({ card_id: card.id }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/worktree-policy`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/worktree-policy`, { method: 'PATCH', ...j({ require_worktree_on_edit: true }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/slack/status`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/slack/config`, { method: 'PATCH', ...j({ interval_minutes: 10 }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/slack/rules`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/slack/rules`, { method: 'POST', ...j({ scope_type: 'channel', scope_id: 'C9', scope_label: '#c9', allow_remote_api: false }) })).status).toBe(201);
    expect((await fetch(`${srv.baseUrl}/api/slack/scan`, { method: 'POST', ...j({ messages: [] }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/worktrees?repoPath=${encodeURIComponent(srv.dir)}`)).status).toBe(200);

    const bkCreate = await fetch(`${srv.baseUrl}/api/backups`, { method: 'POST' });
    expect(bkCreate.status).toBe(201);
    const bkData = (await bkCreate.json()) as { backupDir: string };
    expect((await fetch(`${srv.baseUrl}/api/backups`)).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/backups/restore`, { method: 'POST', ...j({ backup_dir: bkData.backupDir }) })).status).toBe(200);

    // Slack reply draft confirm validation & dismiss route
    const draftEvt = srv.services.sessionService.createSlackReplyDraftEvent(session.id, {
      cardId: card.id,
      prUrl: 'https://github.com/org/repo/pull/999',
      channelId: 'C-API',
      threadTs: '1700009999.000100',
      text: '待确认回复内容',
    });
    expect(
      (
        await fetch(`${srv.baseUrl}/api/sessions/${session.id}/slack-reply-drafts/${draftEvt.id}/confirm`, {
          method: 'POST',
          ...j({ text: '   ' }),
        })
      ).status
    ).toBe(400);
    const dismissRes = await fetch(
      `${srv.baseUrl}/api/sessions/${session.id}/slack-reply-drafts/${draftEvt.id}/dismiss`,
      { method: 'POST', ...j({}) }
    );
    expect(dismissRes.status).toBe(200);
    const dismissData = (await dismissRes.json()) as { event: { payload: { status: string } } };
    expect(dismissData.event.payload.status).toBe('dismissed');
    expect(
      (
        await fetch(`${srv.baseUrl}/api/sessions/${session.id}/slack-reply-drafts/${draftEvt.id}/confirm`, {
          method: 'POST',
          ...j({ text: '尝试发送已取消的草稿' }),
        })
      ).status
    ).toBe(400);

    // Delete card & project
    expect((await fetch(`${srv.baseUrl}/api/cards/${card.id}`, { method: 'DELETE', ...j({ reason: 'cleanup' }) })).status).toBe(200);
    expect((await fetch(`${srv.baseUrl}/api/projects/${project.id}`, { method: 'DELETE', ...j({ reason: 'cleanup' }) })).status).toBe(200);

    sseController.abort();
  });
});
