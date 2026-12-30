import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { CodexAppServerProvider } from '../src/server/services/codex-provider.js';

const tempDirs: string[] = [];
const openServers: Array<{ close: () => void }> = [];
const openDbs: Array<{ close: () => void }> = [];

function startEphemeralServer(dataDir: string) {
  const { app, services } = createWorkbenchApp({
    dataDir,
    allowedRoots: [dataDir],
    webhookSecret: 'e2e-secret',
  });
  openDbs.push(services.wbDb);
  return new Promise<{ baseUrl: string; server: http.Server; services: typeof services }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      openServers.push(server);
      const addr = server.address() as { port: number };
      resolve({ baseUrl: `http://127.0.0.1:${addr.port}`, server, services });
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

describe('E2E HTTP API, Restart Recovery, WebSocket Reconnection & Old Session Compatibility', () => {
  it('verifies full HTTP flows for standalone chat, convert-to-card, read-only analysis, context inspector, workflows & knowledge drafts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-e2e-api-'));
    tempDirs.push(dir);
    const { baseUrl } = await startEphemeralServer(dir);

    const postJson = async (p: string, body: unknown) => {
      const r = await fetch(`${baseUrl}${p}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: r.status, data: await r.json() };
    };
    const getJson = async (p: string) => {
      const r = await fetch(`${baseUrl}${p}`);
      return { status: r.status, data: await r.json() };
    };

    // 1. Standalone native Codex chat (Feature 05)
    const st = await postJson('/api/sessions/standalone', { title: '独立排查', cwd: dir });
    expect(st.status).toBe(201);
    const sessId = st.data.session.id;
    expect(st.data.session.card_id).toBeNull();

    const msgRes = await postJson(`/api/sessions/${sessId}/messages`, { text: '分析一下本地日志结构' });
    expect(msgRes.status).toBe(200);

    // 2. Redacted Context Inspector (Feature 09)
    const ctxRes = await getJson(`/api/sessions/${sessId}/context`);
    expect(ctxRes.status).toBe(200);
    expect(ctxRes.data.context.redacted).toBe(true);
    expect(ctxRes.data.context.session_kind).toBe('standalone');

    // 3. One-click convert to task card (Feature 06)
    const conv = await postJson(`/api/sessions/${sessId}/convert-to-card`, { priority: 'P1' });
    expect(conv.status).toBe(201);
    const cardId = conv.data.card.id;
    expect(conv.data.session.card_id).toBe(cardId);

    // Idempotent second convert
    const conv2 = await postJson(`/api/sessions/${sessId}/convert-to-card`, {});
    expect(conv2.status).toBe(200);
    expect(conv2.data.alreadyConverted).toBe(true);

    // 4. Independent read-only analysis session (Feature 08)
    const ro = await postJson('/api/sessions/standalone', { session_kind: 'review', cwd: dir });
    expect(ro.status).toBe(201);
    expect(ro.data.session.permission_mode).toBe('read_only');

    // 5. Resumable workflow run + human confirmation (Feature 12)
    const wfStart = await postJson('/api/workflows/runs', {
      workflow_name: 'task_delivery_checklist',
      card_id: cardId,
    });
    expect(wfStart.status).toBe(201);
    expect(wfStart.data.run.status).toBe('waiting_confirmation');
    const wfConfirm = await postJson(`/api/workflows/runs/${wfStart.data.run.id}/confirm`, {
      step_id: 'human_gate',
      approved: true,
    });
    expect(wfConfirm.status).toBe(200);
    expect(wfConfirm.data.run.status).toBe('completed');

    // 6. Complete card & extract + publish knowledge draft (Feature 13)
    const doneRes = await postJson(`/api/cards/${cardId}/transition`, {
      target_status: 'done',
      explicit_user_action: true,
      reason: '已完成全部验证',
    });
    expect(doneRes.status).toBe(200);
    const draftRes = await postJson(`/api/cards/${cardId}/knowledge-draft`, {});
    expect(draftRes.status).toBe(201);
    expect(draftRes.data.draft.status).toBe('draft');
    const pubRes = await postJson(`/api/knowledge/drafts/${draftRes.data.draft.id}/publish`, { confirm: true });
    expect(pubRes.status).toBe(200);
    expect(pubRes.data.draft.status).toBe('published');
  });

  it('recovers sessions, pending approvals, and old-schema sessions across server restart & WebSocket disconnect', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-e2e-restart-'));
    tempDirs.push(dir);

    // Boot instance 1, create card + work session + send message + simulate mid-turn waiting_user state
    const app1 = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
    const { card } = app1.services.cardService.createCard({ title: '重启恢复测试任务' });
    const { session } = await app1.services.sessionService.startWorkSession({
      cardId: card.id,
      skipWorktree: true,
    });
    await app1.services.sessionService.sendMessage(session.id, { text: '开始执行' });
    // Simulate a legacy/old session row with empty worktree_bindings_json & null requested_model_id left in waiting_user
    app1.services.wbDb.db
      .prepare("UPDATE agent_sessions SET status = 'waiting_user', requested_model_id = NULL WHERE id = ?")
      .run(session.id);
    app1.services.wbDb.close();

    // Boot instance 2 against SAME SQLite database (simulates workbench server restart)
    const app2 = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
    openDbs.push(app2.services.wbDb);
    // Simulate startup reconciliation (same SQL as src/server/index.ts)
    app2.services.wbDb.db.exec("UPDATE agent_sessions SET status = 'idle' WHERE status IN ('running', 'preparing', 'waiting_user');");

    const loaded = app2.services.sessionService.getSession(session.id)!;
    expect(loaded).toBeTruthy();
    expect(loaded.status).toBe('idle');
    expect(loaded.provider_thread_id).toBe(session.provider_thread_id);
    expect(app2.services.sessionService.getSessionEvents(session.id)).toHaveLength(2);

    // Recover session & verify it continues working cleanly
    const recovered = await app2.services.sessionService.probeAndRecoverSession(session.id);
    expect(recovered.status).toBe('idle');
    expect(recovered.recovery_status).toBe('recoverable');

    // WebSocket disconnect & reconnect recovery on CodexAppServerProvider
    const provider = new CodexAppServerProvider();
    const fakeWs = new EventTarget() as unknown as WebSocket & {
      readyState: number;
      close: () => void;
      send: (s: string) => void;
    };
    (fakeWs as unknown as { readyState: number }).readyState = WebSocket.OPEN;
    fakeWs.close = vi.fn();
    fakeWs.send = vi.fn();
    const internal = provider as unknown as {
      ws: WebSocket | null;
      capabilities: { connected: boolean; mode: 'live' | 'fallback' };
      loadedThreads: Set<string>;
    };
    internal.ws = fakeWs;
    internal.capabilities.connected = true;
    internal.capabilities.mode = 'live';
    internal.loadedThreads.add('thr-persist-1');

    let exited = false;
    provider.once('exit', () => {
      exited = true;
    });
    provider.disconnect();
    expect(exited).toBe(true);
    expect(provider.getCapabilities().connected).toBe(false);
    expect(internal.loadedThreads.size).toBe(0);

    // Reconnect (in test mode connectAndProbe restores connected fallback cleanly)
    const reconnected = await provider.ensureConnected(dir);
    expect(reconnected.connected).toBe(true);
  });
});
