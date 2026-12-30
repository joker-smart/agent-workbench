import { spawn, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { cardReadTools, cardWorkTools } from './card-tools.js';
import type { ApprovalMode, PermissionMode, ProviderCapabilities } from '../../shared/types.js';

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
  method?: string;
  params?: Record<string, unknown>;
}

const FALLBACK_MODELS = [
  {
    id: 'o4-mini',
    displayName: 'o4-mini (Codex)',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: ['low', 'medium', 'high'],
    defaultReasoningEffort: 'medium',
  },
  {
    id: 'gpt-5-codex',
    displayName: 'GPT-5 Codex',
    inputModalities: ['text', 'image'],
    supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
    defaultReasoningEffort: 'high',
  },
];

/**
 * Sec 18.5 & 23: CodexAppServerProvider adapter.
 * Manages `codex app-server --stdio` JSON-RPC v2 lifecycle, capability probing,
 * model/list, skills/list, thread/start, thread/resume, turn/start, and approvals.
 * Never hardcodes a single codex CLI version as sole compatibility condition.
 * Never uses danger-full-access, --yolo, or --dangerously-skip-permissions.
 */
export class CodexAppServerProvider extends EventEmitter {
  private proc: ChildProcess | null = null;
  private ws: WebSocket | null = null;
  private nextId = 1;
  private readonly loadedThreads = new Set<string>();
  private readonly activeTurnByThread = new Map<string, string>();
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private capabilities: ProviderCapabilities = {
    connected: false,
    mode: 'fallback',
    providerVersion: 'unknown',
    protocolVersion: 'v2',
    models: FALLBACK_MODELS,
    skills: [],
    supportsAttachments: true,
  };

  private isTransportConnected(): boolean {
    return (Boolean(this.ws) && this.ws!.readyState === WebSocket.OPEN) || Boolean(this.proc);
  }

  private getCodexWsUrl(): string {
    const explicit = process.env.WORKBENCH_CODEX_WS_URL?.trim();
    if (explicit) return explicit;
    const port = Number(process.env.WORKBENCH_CODEX_WS_PORT || 4319);
    return `ws://127.0.0.1:${Number.isFinite(port) && port > 0 ? port : 4319}`;
  }

  public getCapabilities(): ProviderCapabilities {
    return this.capabilities;
  }

  private get simulationEnabled(): boolean {
    return process.env.WORKBENCH_CODEX_MOCK === '1' || process.env.NODE_ENV === 'test';
  }

  private requireSimulation(): void {
    if (!this.simulationEnabled) throw new Error('Codex App Server 未连接，请刷新连接后重试，未发送消息');
  }

  public async connectAndProbe(cwd = process.cwd()): Promise<ProviderCapabilities> {
    if (this.simulationEnabled) {
      this.capabilities = {
        connected: true,
        mode: 'fallback',
        providerVersion: 'codex-app-server-sim',
        protocolVersion: 'v2',
        models: FALLBACK_MODELS,
        skills: [
          { name: 'code-review', description: '代码变更与安全审查', path: `${cwd}/.agents/skills/code-review` },
          { name: 'test-runner', description: '运行测试并汇总失败证据', path: `${cwd}/.agents/skills/test-runner` },
        ],
        supportsAttachments: true,
      };
      return this.capabilities;
    }

    try {
      const useStdio =
        process.env.WORKBENCH_CODEX_TRANSPORT === 'stdio' ||
        (Boolean(process.env.VITEST) && !process.env.WORKBENCH_CODEX_WS_URL);
      if (useStdio) {
        await this.spawnStdioProcess(cwd);
      } else {
        try {
          await this.connectPersistentWsDaemon(cwd);
        } catch {
          await this.spawnStdioProcess(cwd);
        }
      }
      const initResult = (await this.sendRpc('initialize', {
        clientInfo: { name: 'agent-workbench', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      })) as Record<string, unknown>;

      // Send initialized notification
      this.sendNotification('initialized', {});

      // Sync already-loaded threads from persistent daemon so workbench restarts never lose active thread handles
      try {
        const loadedRes = (await this.sendRpc('thread/loaded/list', {})) as { data?: unknown[] };
        if (Array.isArray(loadedRes?.data)) {
          for (const id of loadedRes.data) {
            if (typeof id === 'string' && id.trim()) {
              this.loadedThreads.add(id.trim());
            }
          }
        }
      } catch {
        // thread/loaded/list optional on older servers
      }

      // Probe model/list & skills/list dynamically (Sec 23: never hardcode all models)
      let models = FALLBACK_MODELS;
      try {
        const modelRes = (await this.sendRpc('model/list', {})) as { data?: Array<Record<string, unknown>> };
        if (Array.isArray(modelRes?.data) && modelRes.data.length > 0) {
          models = modelRes.data.map((m) => ({
            id: String(m.id ?? m.model ?? 'unknown'),
            displayName: String(m.displayName ?? m.name ?? m.id ?? 'unknown'),
            inputModalities: Array.isArray(m.inputModalities)
              ? m.inputModalities.map((x: unknown) => (typeof x === 'string' ? x : String((x as Record<string, unknown>)?.type ?? x)))
              : ['text'],
            supportedReasoningEfforts: Array.isArray(m.supportedReasoningEfforts)
              ? m.supportedReasoningEfforts
                  .map((x: unknown) =>
                    typeof x === 'string'
                      ? x
                      : String(
                          (x as Record<string, unknown>)?.reasoningEffort ??
                            (x as Record<string, unknown>)?.effort ??
                            (x as Record<string, unknown>)?.id ??
                            ''
                        )
                  )
                  .filter(Boolean)
              : ['low', 'medium', 'high'],
            defaultReasoningEffort: String(m.defaultReasoningEffort ?? 'medium'),
          }));
        }
      } catch {
        // keep fallback models if model/list unavailable
      }

      let skills: ProviderCapabilities['skills'] = [];
      try {
        const skillsRes = (await this.sendRpc('skills/list', { cwd })) as {
          data?: Array<Record<string, unknown>>;
        };
        if (Array.isArray(skillsRes?.data)) {
          const flat = skillsRes.data.flatMap((entry) =>
            Array.isArray(entry.skills) ? (entry.skills as Array<Record<string, unknown>>) : [entry]
          );
          skills = flat
            .map((s) => ({
              name: String(s.name ?? '').trim(),
              description: String(s.description ?? '').trim(),
              path: String(s.path ?? '').trim(),
            }))
            .filter((s) => s.name.length > 0);
        }
      } catch {
        // skills optional
      }

      this.capabilities = {
        connected: true,
        mode: 'live',
        providerVersion: String((initResult?.serverInfo as Record<string, unknown>)?.version ?? 'codex-app-server'),
        protocolVersion: 'v2',
        models,
        skills,
        supportsAttachments: true,
      };
      return this.capabilities;
    } catch (err) {
      this.disconnect();
      this.capabilities = {
        connected: false,
        mode: 'fallback',
        providerVersion: 'unavailable',
        protocolVersion: 'v2',
        models: FALLBACK_MODELS,
        skills: [],
        supportsAttachments: true,
        error: `Codex App Server 连接失败（已降级为本地模拟探测模式）：${(err as Error).message}`,
      };
      return this.capabilities;
    }
  }

  public async ensureConnected(cwd = process.cwd()): Promise<ProviderCapabilities> {
    if (this.capabilities.mode === 'live' && this.isTransportConnected()) {
      return this.capabilities;
    }
    return this.connectAndProbe(cwd);
  }

  public async startThread(params: {
    cwd: string;
    modelId: string;
    permissionMode: PermissionMode;
    approvalMode?: ApprovalMode;
    ephemeral?: boolean;
    cardTools?: 'work' | 'read';
  }): Promise<{ threadId: string; providerSessionId: string }> {
    const approvalPolicy = resolveApprovalPolicy(params.permissionMode, params.approvalMode);
    const sandboxPolicy = resolveSandboxPolicy(params.permissionMode, params.approvalMode);

    if (this.capabilities.mode === 'live' && this.isTransportConnected()) {
      const res = (await this.sendRpc('thread/start', {
        cwd: params.cwd,
        model: params.modelId,
        approvalPolicy,
        sandbox: sandboxPolicy,
        ...(params.ephemeral ? { ephemeral: true } : {}),
        ...(!params.ephemeral && params.cardTools
          ? { dynamicTools: [{
              type: 'namespace', name: 'workbench',
              description: params.cardTools === 'work'
                ? '查仓库、查当前卡片历史、创建待确认的 Slack 草稿（不发送）'
                : '查仓库和当前卡片历史',
              tools: params.cardTools === 'work' ? cardWorkTools : cardReadTools,
            }] }
          : {}),
      })) as { thread?: { id: string } };
      const threadId = res?.thread?.id;
      if (!threadId) throw new Error('Codex 未返回新线程 ID');
      if (!params.ephemeral) this.loadedThreads.add(threadId);
      return { threadId, providerSessionId: threadId };
    }

    this.requireSimulation();
    const threadId = `thr-local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    return { threadId, providerSessionId: threadId };
  }

  public async resumeThread(threadId: string, cwd: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.capabilities.mode === 'live' && this.isTransportConnected()) {
      try {
        await this.sendRpc('thread/resume', { threadId, cwd });
        this.loadedThreads.add(threadId);
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: (err as Error).message };
      }
    }
    return this.simulationEnabled ? { ok: true } : { ok: false, reason: 'Codex App Server 未连接，请刷新连接后恢复' };
  }

  private async requireThread(threadId: string, cwd: string): Promise<void> {
    if (this.loadedThreads.has(threadId)) return;
    const result = await this.resumeThread(threadId, cwd);
    if (!result.ok) {
      if (result.reason && /already has an active writer/i.test(result.reason)) {
        throw new Error(
          `原 Codex 会话恢复失败，未创建新会话：线程 ${threadId} 正在被其他 Codex 客户端（如 ChatGPT / Codex 桌面端）占用写锁。请在该客户端关闭或切走此会话后重试，或点击「新建会话」。`
        );
      }
      throw new Error(`原 Codex 会话恢复失败，未创建新会话。请重试恢复：${result.reason}`);
    }
  }

  public async forkThread(params: {
    threadId: string;
    lastTurnId?: string | null;
    cwd: string;
    modelId: string;
    permissionMode: PermissionMode;
    approvalMode?: ApprovalMode;
  }): Promise<{ threadId: string; providerSessionId: string; nativeForked: boolean }> {
    const approvalPolicy = resolveApprovalPolicy(params.permissionMode, params.approvalMode);
    const sandboxPolicy = resolveSandboxPolicy(params.permissionMode, params.approvalMode);

    if (this.capabilities.mode === 'live' && this.isTransportConnected()) {
      const baseRpcParams: Record<string, unknown> = {
        threadId: params.threadId,
        cwd: params.cwd,
        model: params.modelId,
        approvalPolicy,
        sandbox: sandboxPolicy,
        excludeTurns: true,
      };
      const res = (await this.sendRpc(
        'thread/fork',
        params.lastTurnId ? { ...baseRpcParams, lastTurnId: params.lastTurnId } : baseRpcParams,
        15000
      )) as { thread?: { id: string } };
      if (!res?.thread?.id) throw new Error('Codex 未返回分支线程 ID，未创建空白会话');
      this.loadedThreads.add(res.thread.id);
      return { threadId: res.thread.id, providerSessionId: res.thread.id, nativeForked: true };
    }

    this.requireSimulation();
    const threadId = `thr-fork-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    return { threadId, providerSessionId: threadId, nativeForked: true };
  }

  private readonly activeTurnCleanupByThread = new Map<string, () => void>();
  private readonly directTurnThreads = new Set<string>();

  public isThreadClaimedByDirectTurn(threadId: string): boolean {
    return Boolean(threadId) && this.directTurnThreads.has(threadId);
  }

  public async interruptTurn(threadId: string, turnId?: string): Promise<void> {
    if (this.capabilities.mode !== 'live' || !this.isTransportConnected()) return;
    const tid = turnId ?? this.activeTurnByThread.get(threadId);
    const prevCleanup = this.activeTurnCleanupByThread.get(threadId);
    if (prevCleanup) {
      prevCleanup();
    }
    try {
      await this.sendRpc('turn/interrupt', tid ? { threadId, turnId: tid } : { threadId }, 5000);
    } catch {
      // ignore if turn already finished
    } finally {
      this.activeTurnByThread.delete(threadId);
    }
  }

  public async startTurnStreaming(params: {
    threadId: string;
    cwd?: string;
    text: string;
    contextPrefix?: string;
    modelId: string;
    effort?: string;
    permissionMode: PermissionMode;
    approvalMode?: ApprovalMode;
    skills?: Array<{ name: string; path: string }>;
    images?: string[];
    steerIfRunning?: boolean;
    onNewTurnStarted?: () => void;
    onReasoningDelta: (delta: string) => void;
    onToolActivity: (label: string) => void;
    onAgentDelta: (delta: string) => void;
    onCompleted: (finalText: string) => void;
    onError: (errMsg: string) => void;
  }): Promise<{ turnId: string; steered?: boolean }> {
    const fullText = params.contextPrefix
      ? `${params.contextPrefix}\n\n---\n用户消息：\n${params.text || '（附带图片）'}`
      : params.text;
    const input: Array<Record<string, unknown>> = [];
    if (fullText.trim()) {
      input.push({ type: 'text', text: fullText });
    }
    for (const imgPath of params.images ?? []) {
      input.push({ type: 'localImage', path: imgPath });
    }
    for (const skill of params.skills ?? []) {
      input.push({ type: 'skill', name: skill.name, path: skill.path });
    }
    if (input.length === 0) {
      input.push({ type: 'text', text: '' });
    }

    if (this.capabilities.mode !== 'live' || !this.isTransportConnected()) {
      this.requireSimulation();
      params.onNewTurnStarted?.();
      const turnId = `turn-local-${Date.now()}`;
      const reply = `[Codex ${params.modelId} · ${params.effort ?? 'medium'}] 已收到：「${params.text.slice(0, 120)}」`;
      params.onAgentDelta(reply);
      params.onCompleted(reply);
      return { turnId };
    }

    const activeThreadId = params.threadId;
    if (this.directTurnThreads.has(activeThreadId)) throw new Error('自动评审进行中，请等评审结束后继续追问');
    await this.requireThread(activeThreadId, params.cwd ?? process.cwd());

    const previousTurnId = this.activeTurnByThread.get(activeThreadId);
    if (params.steerIfRunning && !previousTurnId) {
      throw new Error('原回合正在启动或已经结束，追加消息未送达，请重试');
    }
    if (params.steerIfRunning && previousTurnId) {
      // A rejected or timed-out steer must not cancel work already in progress.
      await this.sendRpc('turn/steer', { threadId: activeThreadId, expectedTurnId: previousTurnId, input }, 5000);
      return { turnId: previousTurnId, steered: true };
    }

    // Ensure no stale listener from an earlier turn on the same thread remains attached
    const staleCleanup = this.activeTurnCleanupByThread.get(activeThreadId);
    if (staleCleanup) {
      staleCleanup();
    }

    params.onNewTurnStarted?.();

    let collected = '';
    let finished = false;
    let currentTurnId: string | null = null;
    const earlyNotifications: JsonRpcResponse[] = [];

    const cleanup = () => {
      if (finished) return;
      finished = true;
      this.off('notification', onNotif);
      this.off('exit', onExit);
      if (this.activeTurnCleanupByThread.get(activeThreadId) === cleanup) {
        this.activeTurnCleanupByThread.delete(activeThreadId);
      }
      if (!currentTurnId || this.activeTurnByThread.get(activeThreadId) === currentTurnId) {
        this.activeTurnByThread.delete(activeThreadId);
      }
    };

    const onExit = () => {
      cleanup();
      params.onError('Codex App Server 进程意外退出');
    };

    const handleNotif = (msg: JsonRpcResponse) => {
      const method = msg.method ?? '';
      const p = (msg.params ?? {}) as Record<string, unknown>;

      if (
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/textDelta' ||
        method === 'reasoning/delta'
      ) {
        const delta = String(p.delta ?? p.text ?? '');
        if (delta) params.onReasoningDelta(delta);
      } else if (method === 'item/started') {
        const item = (p.item ?? {}) as Record<string, unknown>;
        const itemType = String(item.type ?? '');
        if (itemType === 'commandExecution' || itemType === 'localShellCall') {
          const cmd = String(item.command ?? item.cmd ?? '执行命令');
          params.onToolActivity(`执行命令：${cmd.slice(0, 100)}`);
        } else if (itemType === 'fileChange') {
          params.onToolActivity('修改文件');
        } else if (itemType === 'mcpToolCall' || itemType === 'webSearch' || itemType === 'dynamicToolCall') {
          params.onToolActivity(`调用工具：${String(item.tool ?? item.name ?? itemType)}`);
        } else if (itemType === 'agentMessage' && collected.trim().length > 0 && !collected.endsWith('\n\n')) {
          const sep = collected.endsWith('\n') ? '\n' : '\n\n';
          collected += sep;
          params.onAgentDelta(sep);
        }
      } else if (method === 'item/agentMessage/delta' || method === 'agentMessage/delta') {
        const delta = String(p.delta ?? p.text ?? '');
        if (delta) {
          collected += delta;
          params.onAgentDelta(delta);
        }
      } else if (method === 'item/completed') {
        const item = (p.item ?? {}) as Record<string, unknown>;
        if (item.type === 'agentMessage' && typeof item.text === 'string' && !collected) {
          collected = item.text;
          params.onAgentDelta(item.text);
        }
      } else if (method === 'turn/completed') {
        cleanup();
        const turn = (p.turn ?? {}) as Record<string, unknown>;
        if (turn.status === 'interrupted' || turn.status === 'canceled') {
          if (collected.trim()) {
            params.onCompleted(`${collected.trim()}\n\n[已打断]`);
          } else {
            params.onError('已打断当前思考');
          }
          return;
        }
        if (turn.status === 'failed' || turn.error) {
          const errObj = turn.error as Record<string, unknown> | string | null;
          const errMsg =
            typeof errObj === 'string'
              ? errObj
              : String(errObj?.message ?? errObj?.additionalDetails ?? 'Codex 回合执行失败');
          params.onError(errMsg);
          return;
        }
        if (!collected && Array.isArray(turn.items)) {
          const msgs = (turn.items as Array<Record<string, unknown>>)
            .filter((it) => it.type === 'agentMessage' && typeof it.text === 'string')
            .map((it) => String(it.text));
          if (msgs.length > 0) collected = msgs.join('\n\n');
        }
        params.onCompleted(collected.trim() || 'Codex 已完成当前回合（未返回文本内容）。');
      } else if (method === 'turn/failed') {
        cleanup();
        const errMsg = String((p.error as Record<string, unknown>)?.message ?? p.message ?? 'Codex 回合执行失败');
        params.onError(errMsg);
      } else if (method === 'turn/canceled' || method === 'turn/interrupted') {
        cleanup();
        if (collected.trim()) {
          params.onCompleted(`${collected.trim()}\n\n[已打断]`);
        } else {
          params.onError('已打断当前思考');
        }
      }
    };

    const onNotif = (msg: JsonRpcResponse) => {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const msgThreadId = String(p.threadId ?? (p.turn as Record<string, unknown>)?.threadId ?? '');
      if (msgThreadId && msgThreadId !== activeThreadId) return;
      const msgTurnId = String(p.turnId ?? (p.turn as Record<string, unknown>)?.id ?? '');
      if (previousTurnId && msgTurnId === previousTurnId) return;
      if (currentTurnId === null) {
        earlyNotifications.push(msg);
        return;
      }
      if (msgTurnId && msgTurnId !== currentTurnId) return;
      handleNotif(msg);
    };

    this.activeTurnCleanupByThread.set(activeThreadId, cleanup);
    this.on('notification', onNotif);
    this.once('exit', onExit);
    try {
      const approvalPolicy = resolveApprovalPolicy(params.permissionMode, params.approvalMode);
      const sandboxPolicy = resolveSandboxPolicy(params.permissionMode, params.approvalMode);
      const res = (await this.sendRpc('turn/start', {
        threadId: activeThreadId,
        input,
        model: params.modelId,
        effort: params.effort ?? 'medium',
        approvalPolicy,
        sandbox: sandboxPolicy,
      })) as { turn?: { id: string } };
      const turnId = res?.turn?.id ?? `turn-${Date.now()}`;
      currentTurnId = turnId;
      this.activeTurnByThread.set(activeThreadId, turnId);
      for (const buffered of earlyNotifications) {
        if (finished) break;
        const bp = (buffered.params ?? {}) as Record<string, unknown>;
        const bTurnId = String(bp.turnId ?? (bp.turn as Record<string, unknown>)?.id ?? '');
        if (!bTurnId || bTurnId === currentTurnId) {
          handleNotif(buffered);
        }
      }
      return { turnId };
    } catch (err) {
      cleanup();
      throw err;
    }
  }

  public async sendTurn(params: ({ threadId: string; ephemeral?: false } | { ephemeral: true; threadId?: never }) & {
    cwd?: string;
    text: string;
    contextPrefix?: string;
    modelId: string;
    effort?: string;
    permissionMode: PermissionMode;
    approvalMode?: ApprovalMode;
    skills?: Array<{ name: string; path: string }>;
    images?: string[];
    attachments?: Array<{ id: string; fileName: string; path: string }>;
    timeoutMs?: number;
    resetTimeoutOnProgress?: boolean;
    autoApproveServerRequests?: (req: { method: string; params: Record<string, unknown> }) => boolean;
    onDelta?: (text: string) => void;
  }): Promise<{ turnId: string; replyText: string }> {
    const fullText = params.contextPrefix
      ? `${params.contextPrefix}\n\n---\n用户消息：\n${params.text || '（附带图片）'}`
      : params.text;
    const input: Array<Record<string, unknown>> = [];
    if (fullText.trim()) {
      input.push({ type: 'text', text: fullText });
    }
    for (const imgPath of params.images ?? []) {
      input.push({ type: 'localImage', path: imgPath });
    }
    for (const skill of params.skills ?? []) {
      input.push({ type: 'skill', name: skill.name, path: skill.path });
    }
    if (input.length === 0) {
      input.push({ type: 'text', text: '' });
    }

    if (this.capabilities.mode === 'live' && this.isTransportConnected()) {
      const cwd = params.cwd ?? process.cwd();
      let activeThreadId: string;
      if (params.ephemeral) {
        const started = await this.startThread({
          cwd,
          modelId: params.modelId,
          permissionMode: params.permissionMode,
          approvalMode: params.approvalMode,
          ephemeral: true,
        });
        activeThreadId = started.threadId;
      } else {
        activeThreadId = params.threadId;
        await this.requireThread(activeThreadId, cwd);
      }

      if (this.directTurnThreads.has(activeThreadId) || this.activeTurnByThread.has(activeThreadId)) {
        throw new Error('原线程已有正在执行的回合，请稍后重试');
      }

      // Collect streamed agent message deltas until turn/completed; prefer the final completed agentMessage item
      let collected = '';
      let lastCompletedAgentMessage = '';
      let turnOutcome: 'completed' | 'failed' | 'canceled' | 'timeout' | 'exited' = 'timeout';
      let turnErrorMsg = '';
      let doneResolve!: () => void;
      const donePromise = new Promise<void>((resolve) => {
        doneResolve = resolve;
      });

      let currentTurnId: string | undefined;
      const onNotif = (msg: JsonRpcResponse) => {
        const method = msg.method ?? '';
        const p = (msg.params ?? {}) as Record<string, unknown>;
        const msgThreadId = String(p.threadId ?? (p.turn as Record<string, unknown>)?.threadId ?? '');
        if (!msgThreadId || msgThreadId !== activeThreadId) return;
        const turn = p.turn as { id?: string; status?: string; error?: { message?: string } } | undefined;
        const turnId = p.turnId ?? turn?.id;
        if (currentTurnId && turnId && currentTurnId !== turnId) return;
        if (params.resetTimeoutOnProgress &&
            (method === 'item/started' || method === 'item/completed' ||
             method.endsWith('/delta') || method.endsWith('Delta'))) {
          turnTimer?.refresh();
        }

        if (method === 'item/agentMessage/delta' || method === 'agentMessage/delta') {
          const delta = String(p.delta ?? p.text ?? '');
          if (delta) {
            collected += delta;
            params.onDelta?.(delta);
          }
        } else if (method === 'item/completed') {
          const item = (p.item ?? {}) as Record<string, unknown>;
          if (item.type === 'agentMessage' && typeof item.text === 'string' && item.text.trim()) {
            lastCompletedAgentMessage = item.text.trim();
          }
        } else if (method === 'turn/completed') {
          turnOutcome = turn?.status === 'failed' ? 'failed'
            : turn?.status === 'interrupted' || turn?.status === 'canceled' ? 'canceled' : 'completed';
          turnErrorMsg = turn?.error?.message ?? turn?.status ?? '';
          doneResolve();
        } else if (method === 'turn/failed' || method === 'turn/canceled' || method === 'turn/interrupted') {
          turnOutcome = method === 'turn/failed' ? 'failed' : 'canceled';
          turnErrorMsg = String((p.error as Record<string, unknown>)?.message ?? p.message ?? method);
          doneResolve();
        }
      };

      const onServerRequest = (req: { requestId: number | string; method: string; params: Record<string, unknown> }) => {
        const reqThreadId = String(req.params?.threadId ?? (req.params?.turn as Record<string, unknown>)?.threadId ?? '');
        if (!reqThreadId || reqThreadId !== activeThreadId) return;
        if (req.method === 'item/tool/call') {
          this.respondToServerRequest(req.requestId, { success: false, contentItems: [{ type: 'inputText', text: '后台任务不开放卡片工具' }] });
          return;
        }
        const allow = params.autoApproveServerRequests
          ? params.autoApproveServerRequests({ method: req.method, params: req.params })
          : false;
        this.respondToServerRequest(req.requestId, buildServerRequestApprovalResult(req.method, allow ? 'accept' : 'decline'));
      };

      const onTurnExit = () => {
        turnOutcome = 'exited';
        doneResolve();
      };
      this.directTurnThreads.add(activeThreadId);
      this.on('notification', onNotif);
      this.on('server_request', onServerRequest);
      this.once('exit', onTurnExit);
      let turnTimer: NodeJS.Timeout | null = null;
      try {
        const res = (await this.sendRpc('turn/start', {
          threadId: activeThreadId,
          input,
          model: params.modelId,
          effort: params.effort ?? 'medium',
          approvalPolicy: resolveApprovalPolicy(params.permissionMode, params.approvalMode),
          sandbox: resolveSandboxPolicy(params.permissionMode, params.approvalMode),
        })) as { turn?: { id: string } };

        currentTurnId = res?.turn?.id;
        const timeoutMs = params.timeoutMs ?? 90_000;
        // Wait up to timeoutMs (default 90s) for turn/completed
        await Promise.race([
          donePromise,
          new Promise<void>((resolve) => {
            turnTimer = setTimeout(resolve, timeoutMs);
          }),
        ]);

        if (turnOutcome === 'timeout') {
          await this.interruptTurn(activeThreadId, res?.turn?.id);
          throw new Error(`Codex 回合${params.resetTimeoutOnProgress ? '无进展' : '执行'}超时（${Math.round(timeoutMs / 1000)}s）`);
        }
        if (turnOutcome === 'failed' || turnOutcome === 'canceled' || turnOutcome === 'exited') {
          throw new Error(`Codex 回合未正常完成（${turnOutcome}${turnErrorMsg ? `: ${turnErrorMsg}` : ''}）`);
        }

        return {
          turnId: res?.turn?.id ?? `turn-${Date.now()}`,
          replyText: lastCompletedAgentMessage || collected.trim() || 'Codex 已完成当前回合处理（无文本回复）。',
        };
      } finally {
        if (turnTimer) clearTimeout(turnTimer);
        this.directTurnThreads.delete(activeThreadId);
        this.off('notification', onNotif);
        this.off('server_request', onServerRequest);
        this.off('exit', onTurnExit);
        if (params.ephemeral && this.isTransportConnected()) {
          // Cleanup failures must not overwrite the turn result or its original error.
          await this.sendRpc('thread/unsubscribe', { threadId: activeThreadId }).catch(() => {
            console.warn('Codex 临时会话取消订阅失败');
          });
        }
      }
    }

    // Only tests and explicitly requested mock runs may synthesize replies.
    const modeLabel =
      params.permissionMode === 'read_only'
        ? '只读分析模式（不修改工作树）'
        : params.permissionMode === 'local_edit'
          ? '本地修改模式（已授权当前工作树）'
          : '安全审批模式';

    const skillNote =
      params.skills && params.skills.length > 0
        ? `\n已注入 Skill：${params.skills.map((s) => s.name).join(', ')}`
        : '';
    const attachNote =
      params.attachments && params.attachments.length > 0
        ? `\n已关联附件：${params.attachments.map((a) => a.fileName).join(', ')}`
        : '';

    this.requireSimulation();
    const replyText = `[Codex ${params.modelId} · ${params.effort ?? 'medium'} · ${modeLabel}] 已收到指令：「${params.text.slice(0, 120)}」${skillNote}${attachNote}`;
    params.onDelta?.(replyText);

    return {
      turnId: `turn-local-${Date.now()}`,
      replyText,
    };
  }

  public respondToServerRequest(requestId: number | string, result: Record<string, unknown>): void {
    this.writeRawJson(JSON.stringify({ jsonrpc: '2.0', id: requestId, result }));
  }

  public async readThreadState(
    threadId: string,
    cwd = process.cwd()
  ): Promise<{
    ok: boolean;
    latestTurnId: string | null;
    latestTurnStatus: 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown';
    latestAgentText: string | null;
  }> {
    if (this.capabilities.mode !== 'live' || !this.isTransportConnected()) {
      return { ok: false, latestTurnId: null, latestTurnStatus: 'unknown', latestAgentText: null };
    }
    let threadObj: Record<string, unknown> | null = null;
    try {
      const res = (await this.sendRpc('thread/read', { threadId, includeTurns: true }, 8000)) as {
        thread?: Record<string, unknown>;
      };
      threadObj = res?.thread ?? (res as unknown as Record<string, unknown>);
    } catch {
      try {
        const res = (await this.sendRpc('thread/resume', { threadId, cwd }, 8000)) as {
          thread?: Record<string, unknown>;
        };
        this.loadedThreads.add(threadId);
        threadObj = res?.thread ?? null;
      } catch {
        return { ok: false, latestTurnId: null, latestTurnStatus: 'unknown', latestAgentText: null };
      }
    }

    const turns = Array.isArray(threadObj?.turns) ? (threadObj!.turns as Array<Record<string, unknown>>) : [];
    const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
    if (!latestTurn) {
      return { ok: true, latestTurnId: null, latestTurnStatus: 'unknown', latestAgentText: null };
    }

    const rawStatus = String(latestTurn.status ?? '').toLowerCase();
    const latestTurnStatus: 'running' | 'completed' | 'failed' | 'interrupted' | 'unknown' =
      rawStatus === 'inprogress' || rawStatus === 'in_progress' || rawStatus === 'running'
        ? 'running'
        : rawStatus === 'completed'
          ? 'completed'
          : rawStatus === 'failed'
            ? 'failed'
            : rawStatus === 'interrupted' || rawStatus === 'canceled'
              ? 'interrupted'
              : 'unknown';

    let latestAgentText: string | null = null;
    if (Array.isArray(latestTurn.items)) {
      const msgs = (latestTurn.items as Array<Record<string, unknown>>)
        .filter((it) => it.type === 'agentMessage' && typeof it.text === 'string' && String(it.text).trim())
        .map((it) => String(it.text).trim());
      if (msgs.length > 0) {
        latestAgentText = msgs.join('\n\n');
      }
    }

    return {
      ok: true,
      latestTurnId: typeof latestTurn.id === 'string' ? latestTurn.id : null,
      latestTurnStatus,
      latestAgentText,
    };
  }

  public attachToRunningTurn(params: {
    threadId: string;
    turnId?: string | null;
    initialReply?: string;
    onReasoningDelta: (delta: string) => void;
    onToolActivity: (label: string) => void;
    onAgentDelta: (delta: string) => void;
    onCompleted: (finalText: string) => void;
    onError: (errMsg: string) => void;
  }): void {
    const activeThreadId = params.threadId;
    const staleCleanup = this.activeTurnCleanupByThread.get(activeThreadId);
    if (staleCleanup) staleCleanup();

    let collected = params.initialReply ?? '';
    let finished = false;
    const targetTurnId = params.turnId ?? null;
    if (targetTurnId) {
      this.activeTurnByThread.set(activeThreadId, targetTurnId);
    }

    const cleanup = () => {
      if (finished) return;
      finished = true;
      this.off('notification', onNotif);
      this.off('exit', onExit);
      if (this.activeTurnCleanupByThread.get(activeThreadId) === cleanup) {
        this.activeTurnCleanupByThread.delete(activeThreadId);
      }
      if (!targetTurnId || this.activeTurnByThread.get(activeThreadId) === targetTurnId) {
        this.activeTurnByThread.delete(activeThreadId);
      }
    };

    const onExit = () => {
      cleanup();
      params.onError('Codex App Server 进程意外退出');
    };

    const onNotif = (msg: JsonRpcResponse) => {
      const p = (msg.params ?? {}) as Record<string, unknown>;
      const msgThreadId = String(p.threadId ?? (p.turn as Record<string, unknown>)?.threadId ?? '');
      if (msgThreadId && msgThreadId !== activeThreadId) return;
      const msgTurnId = String(p.turnId ?? (p.turn as Record<string, unknown>)?.id ?? '');
      if (targetTurnId && msgTurnId && msgTurnId !== targetTurnId) return;

      const method = msg.method ?? '';
      if (
        method === 'item/reasoning/summaryTextDelta' ||
        method === 'item/reasoning/textDelta' ||
        method === 'reasoning/delta'
      ) {
        const delta = String(p.delta ?? p.text ?? '');
        if (delta) params.onReasoningDelta(delta);
      } else if (method === 'item/started') {
        const item = (p.item ?? {}) as Record<string, unknown>;
        const itemType = String(item.type ?? '');
        if (itemType === 'commandExecution' || itemType === 'localShellCall') {
          params.onToolActivity(`执行命令：${String(item.command ?? item.cmd ?? '执行命令').slice(0, 100)}`);
        } else if (itemType === 'fileChange') {
          params.onToolActivity('修改文件');
        } else if (itemType === 'mcpToolCall' || itemType === 'webSearch' || itemType === 'dynamicToolCall') {
          params.onToolActivity(`调用工具：${String(item.tool ?? item.name ?? itemType)}`);
        }
      } else if (method === 'item/agentMessage/delta' || method === 'agentMessage/delta') {
        const delta = String(p.delta ?? p.text ?? '');
        if (delta) {
          collected += delta;
          params.onAgentDelta(delta);
        }
      } else if (method === 'item/completed') {
        const item = (p.item ?? {}) as Record<string, unknown>;
        if (item.type === 'agentMessage' && typeof item.text === 'string' && !collected) {
          collected = item.text;
          params.onAgentDelta(item.text);
        }
      } else if (method === 'turn/completed') {
        cleanup();
        const turn = (p.turn ?? {}) as Record<string, unknown>;
        if (turn.status === 'interrupted' || turn.status === 'canceled') {
          if (collected.trim()) params.onCompleted(`${collected.trim()}\n\n[已打断]`);
          else params.onError('已打断当前思考');
          return;
        }
        if (turn.status === 'failed' || turn.error) {
          const errObj = turn.error as Record<string, unknown> | string | null;
          const errMsg = typeof errObj === 'string' ? errObj : String(errObj?.message ?? 'Codex 回合执行失败');
          params.onError(errMsg);
          return;
        }
        if (!collected && Array.isArray(turn.items)) {
          const msgs = (turn.items as Array<Record<string, unknown>>)
            .filter((it) => it.type === 'agentMessage' && typeof it.text === 'string')
            .map((it) => String(it.text));
          if (msgs.length > 0) collected = msgs.join('\n\n');
        }
        params.onCompleted(collected.trim() || 'Codex 已完成当前回合（未返回文本内容）。');
      } else if (method === 'turn/failed') {
        cleanup();
        params.onError(String((p.error as Record<string, unknown>)?.message ?? p.message ?? 'Codex 回合执行失败'));
      } else if (method === 'turn/canceled' || method === 'turn/interrupted') {
        cleanup();
        if (collected.trim()) params.onCompleted(`${collected.trim()}\n\n[已打断]`);
        else params.onError('已打断当前思考');
      }
    };

    this.activeTurnCleanupByThread.set(activeThreadId, cleanup);
    this.on('notification', onNotif);
    this.once('exit', onExit);
  }

  public disconnect(options?: { graceful?: boolean }): void {
    const hadTransport = Boolean(this.ws || this.proc);
    const wasPersistentWs = Boolean(this.ws) && !this.proc;
    if (this.ws) {
      const socket = this.ws;
      this.ws = null;
      try {
        socket.close();
      } catch {
        // ignore
      }
    }
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    if (this.proc) {
      const child = this.proc;
      this.proc = null;
      try {
        child.kill('SIGTERM');
        const killTimer = setTimeout(() => {
          try {
            if (!child.killed) child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 3000);
        killTimer.unref();
      } catch {
        // ignore
      }
    }
    this.loadedThreads.clear();
    this.activeTurnByThread.clear();
    this.capabilities.connected = false;
    this.capabilities.mode = 'fallback';
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error('Codex App Server 连接已关闭'));
    }
    this.pending.clear();
    // On graceful workbench restart over persistent WS daemon, do NOT emit 'exit' so in-flight
    // sessions are not falsely stamped with "Codex App Server 进程意外退出" and can re-attach on boot!
    if (hadTransport && !(options?.graceful && wasPersistentWs)) {
      this.emit('exit', null);
    }
    this.activeTurnCleanupByThread.clear();
  }

  private rl: readline.Interface | null = null;
  private spawnPromise: Promise<void> | null = null;

  private writeRawJson(payload: string): boolean {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(payload);
      return true;
    }
    if (this.proc && this.proc.stdin?.writable) {
      this.proc.stdin.write(`${payload}\n`);
      return true;
    }
    return false;
  }

  private handleIncomingJsonLine(line: string): void {
    if (!line.trim()) return;
    try {
      const msg = JSON.parse(line) as JsonRpcResponse;
      if (msg.id !== undefined && !msg.method && this.pending.has(msg.id)) {
        const waiter = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (msg.error) {
          waiter.reject(new Error(msg.error.message));
        } else {
          waiter.resolve(msg.result);
        }
      } else if (msg.id !== undefined && msg.method) {
        // Server-initiated JSON-RPC request (e.g. commandExecution/requestApproval, fileChange/requestApproval)
        this.emit('server_request', {
          requestId: msg.id,
          method: msg.method,
          params: msg.params ?? {},
        });
      } else if (msg.method) {
        this.emit('notification', msg);
      }
    } catch {
      // ignore non-JSON stderr/stdout banner lines
    }
  }

  private async isDaemonReady(wsUrl: string): Promise<boolean> {
    try {
      const httpUrl = wsUrl.replace(/^ws:/i, 'http:').replace(/^wss:/i, 'https:').replace(/\/+$/, '') + '/readyz';
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 800);
      try {
        const res = await fetch(httpUrl, { signal: controller.signal });
        return res.ok;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  private async ensurePersistentDaemonRunning(wsUrl: string, cwd: string): Promise<void> {
    if (await this.isDaemonReady(wsUrl)) return;

    const dataDir = path.resolve(cwd, 'data');
    let logFd: number | 'ignore' = 'ignore';
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      logFd = fs.openSync(path.join(dataDir, 'codex-daemon.log'), 'a');
    } catch {
      logFd = 'ignore';
    }

    const daemon = spawn('codex', ['app-server', '--listen', wsUrl], {
      cwd,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: { ...process.env },
    });
    daemon.unref();
    if (typeof logFd === 'number') {
      try {
        fs.closeSync(logFd);
      } catch {
        // ignore
      }
    }
    if (daemon.pid) {
      try {
        fs.writeFileSync(path.join(dataDir, 'codex-daemon.pid'), `${daemon.pid}\n`, 'utf8');
      } catch {
        // ignore
      }
    }

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      if (await this.isDaemonReady(wsUrl)) return;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new Error(`Codex 独立守护进程启动超时（${wsUrl}）`);
  }

  private async connectPersistentWsDaemon(cwd: string): Promise<void> {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.spawnPromise) return this.spawnPromise;

    this.spawnPromise = (async () => {
      const wsUrl = this.getCodexWsUrl();
      await this.ensurePersistentDaemonRunning(wsUrl, cwd);

      const socket = new WebSocket(wsUrl);
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          try {
            socket.close();
          } catch {
            // ignore
          }
          reject(new Error(`连接 Codex 守护进程超时（${wsUrl}）`));
        }, 5000);
        socket.addEventListener('open', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
        socket.addEventListener('error', () => {
          clearTimeout(timer);
          reject(new Error(`无法连接 Codex 守护进程（${wsUrl}）`));
        }, { once: true });
      });

      this.ws = socket;
      socket.addEventListener('message', (ev) => {
        this.handleIncomingJsonLine(String(ev.data ?? ''));
      });
      socket.addEventListener('close', () => {
        if (this.ws !== socket) return;
        this.ws = null;
        this.loadedThreads.clear();
        this.activeTurnByThread.clear();
        this.capabilities.connected = false;
        this.capabilities.mode = 'fallback';
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('Codex App Server WebSocket 连接已断开'));
        }
        this.pending.clear();
        this.emit('exit', null);
      });
    })().finally(() => {
      this.spawnPromise = null;
    });

    return this.spawnPromise;
  }

  private async spawnStdioProcess(cwd: string): Promise<void> {
    if (this.proc) return;
    if (this.spawnPromise) return this.spawnPromise;

    this.spawnPromise = (async () => {
      const child = spawn('codex', ['app-server', '--stdio'], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
      });

      // Drain stderr continuously so the child never deadlocks on a full 64KB pipe buffer
      child.stderr?.resume();

      await new Promise<void>((resolve, reject) => {
        const onSpawn = () => {
          child.off('error', onInitialError);
          resolve();
        };
        const onInitialError = (err: Error) => {
          child.off('spawn', onSpawn);
          reject(err);
        };
        child.once('spawn', onSpawn);
        child.once('error', onInitialError);
      });

      this.proc = child;
      this.proc.on('error', () => {
        if (this.proc !== child) return;
        this.disconnect();
      });
      this.proc.stdin?.on('error', () => {
        // ignore EPIPE if child exits mid-write
      });

      const rl = readline.createInterface({ input: this.proc.stdout! });
      this.rl = rl;
      rl.on('line', (line) => {
        this.handleIncomingJsonLine(line);
      });

      this.proc.on('exit', (code) => {
        // Ignore stale exit events from a previously disconnected child process
        if (this.proc !== child) {
          try {
            rl.close();
          } catch {
            // ignore
          }
          return;
        }
        this.proc = null;
        if (this.rl === rl) {
          try {
            rl.close();
          } catch {
            // ignore
          }
          this.rl = null;
        }
        this.loadedThreads.clear();
        this.activeTurnByThread.clear();
        this.capabilities.connected = false;
        this.capabilities.mode = 'fallback';
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error(`Codex App Server 进程退出 (code=${code ?? 'null'})`));
        }
        this.pending.clear();
        this.emit('exit', code);
      });
    })().finally(() => {
      this.spawnPromise = null;
    });

    return this.spawnPromise;
  }

  private sendRpc(method: string, params: Record<string, unknown>, timeoutMs = 8000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (!this.isTransportConnected()) {
        reject(new Error('Codex App Server 进程未运行'));
        return;
      }
      const id = this.nextId++;
      const req: JsonRpcRequest = { jsonrpc: '2.0', id, method, params };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`RPC 超时：${method}`));
      }, timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      if (!this.writeRawJson(JSON.stringify(req))) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Codex App Server 进程未运行'));
      }
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    this.writeRawJson(JSON.stringify({ jsonrpc: '2.0', method, params }));
  }
}

/**
 * Sec 3.2 & 7.3: Never default to danger-full-access or skip approvals.
 */
export function permissionModeToApprovalPolicy(mode: PermissionMode): string {
  switch (mode) {
    case 'read_only':
      return 'untrusted';
    case 'local_analysis':
      return 'on-request';
    case 'local_edit':
      return 'on-request';
    case 'external_write':
      return 'untrusted';
    default:
      return 'untrusted';
  }
}

export function permissionModeToSandboxPolicy(mode: PermissionMode): string {
  switch (mode) {
    case 'read_only':
    case 'local_analysis':
      return 'read-only';
    case 'local_edit':
      return 'workspace-write';
    case 'external_write':
      return 'workspace-write';
    default:
      return 'read-only';
  }
}

export function buildServerRequestApprovalResult(
  method: string,
  decision: 'accept' | 'decline'
): Record<string, unknown> {
  if (method === 'mcpServer/elicitation/request') {
    return decision === 'accept' ? { action: 'accept', content: {} } : { action: 'decline', content: null };
  }
  return { decision };
}

export function resolveApprovalPolicy(mode: PermissionMode, approvalMode?: ApprovalMode): string {
  if (mode === 'read_only') return 'untrusted';
  // Use 'on-request' for 'full' so Codex forwards MCP elicitations (e.g. Slack send_message)
  // to our backend for instant auto-accept instead of rejecting them internally under 'never'.
  if (approvalMode === 'full') return 'on-request';
  if (mode === 'external_write') return 'untrusted';
  if (mode === 'local_analysis') {
    if (approvalMode === 'ask') return 'on-request';
    return permissionModeToApprovalPolicy(mode);
  }
  if (approvalMode === 'auto') return 'on-failure';
  if (approvalMode === 'ask') return 'on-request';
  return permissionModeToApprovalPolicy(mode);
}

export function resolveSandboxPolicy(mode: PermissionMode, approvalMode?: ApprovalMode): string {
  if (mode === 'read_only') return 'read-only';
  if (approvalMode === 'full') return 'danger-full-access';
  if (mode === 'local_analysis') return 'read-only';
  return permissionModeToSandboxPolicy(mode);
}
