import { spawn, ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import readline from 'node:readline';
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

  public getCapabilities(): ProviderCapabilities {
    return this.capabilities;
  }

  public async connectAndProbe(cwd = process.cwd()): Promise<ProviderCapabilities> {
    if (process.env.WORKBENCH_CODEX_MOCK === '1' || process.env.NODE_ENV === 'test') {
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
      await this.spawnStdioProcess(cwd);
      const initResult = (await this.sendRpc('initialize', {
        clientInfo: { name: 'agent-workbench', version: '0.1.0' },
        capabilities: { experimentalApi: true },
      })) as Record<string, unknown>;

      // Send initialized notification
      this.sendNotification('initialized', {});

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
    if (this.capabilities.mode === 'live' && this.proc) {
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
  }): Promise<{ threadId: string; providerSessionId: string }> {
    const approvalPolicy = resolveApprovalPolicy(params.permissionMode, params.approvalMode);
    const sandboxPolicy = resolveSandboxPolicy(params.permissionMode, params.approvalMode);

    if (this.capabilities.mode === 'live' && this.proc) {
      const res = (await this.sendRpc('thread/start', {
        cwd: params.cwd,
        model: params.modelId,
        approvalPolicy,
        sandbox: sandboxPolicy,
        ...(params.ephemeral ? { ephemeral: true } : {}),
      })) as { thread?: { id: string } };
      const threadId = res?.thread?.id ?? `thr-${Date.now()}`;
      if (!params.ephemeral) this.loadedThreads.add(threadId);
      return { threadId, providerSessionId: threadId };
    }

    const threadId = `thr-local-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    return { threadId, providerSessionId: threadId };
  }

  public async resumeThread(threadId: string, cwd: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.capabilities.mode === 'live' && this.proc) {
      try {
        await this.sendRpc('thread/resume', { threadId, cwd });
        this.loadedThreads.add(threadId);
        return { ok: true };
      } catch (err) {
        return { ok: false, reason: (err as Error).message };
      }
    }
    return { ok: true };
  }

  private readonly activeTurnCleanupByThread = new Map<string, () => void>();
  private readonly directTurnThreads = new Set<string>();

  public isThreadClaimedByDirectTurn(threadId: string): boolean {
    return Boolean(threadId) && this.directTurnThreads.has(threadId);
  }

  public async interruptTurn(threadId: string, turnId?: string): Promise<void> {
    if (this.capabilities.mode !== 'live' || !this.proc) return;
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
  }): Promise<{ turnId: string; newThreadId?: string; steered?: boolean }> {
    const fullText = params.contextPrefix ? `${params.contextPrefix}\n\n---\n用户消息：\n${params.text}` : params.text;
    const input: Array<Record<string, unknown>> = [{ type: 'text', text: fullText }];
    for (const imgPath of params.images ?? []) {
      input.push({ type: 'localImage', path: imgPath });
    }
    for (const skill of params.skills ?? []) {
      input.push({ type: 'skill', name: skill.name, path: skill.path });
    }

    if (this.capabilities.mode !== 'live' || !this.proc) {
      params.onNewTurnStarted?.();
      const turnId = `turn-local-${Date.now()}`;
      const reply = `[Codex ${params.modelId} · ${params.effort ?? 'medium'}] 已收到：「${params.text.slice(0, 120)}」`;
      params.onAgentDelta(reply);
      params.onCompleted(reply);
      return { turnId };
    }

    let activeThreadId = params.threadId;
    let newThreadId: string | undefined;

    if (!this.loadedThreads.has(activeThreadId)) {
      const resumed = await this.resumeThread(activeThreadId, params.cwd ?? process.cwd());
      if (!resumed.ok) {
        const started = await this.startThread({
          cwd: params.cwd ?? process.cwd(),
          modelId: params.modelId,
          permissionMode: params.permissionMode,
          approvalMode: params.approvalMode,
        });
        activeThreadId = started.threadId;
        newThreadId = started.threadId;
      }
    }

    let ignoredTurnId: string | null = null;

    // Steer / force-interrupt active turn if already running (引导模式)
    if (params.steerIfRunning && this.activeTurnByThread.has(activeThreadId)) {
      const existingTurnId = this.activeTurnByThread.get(activeThreadId)!;
      try {
        await this.sendRpc('turn/steer', { threadId: activeThreadId, turnId: existingTurnId, input }, 5000);
        return { turnId: existingTurnId, newThreadId, steered: true };
      } catch {
        // Fallback: force interrupt active turn and start fresh turn with the new user guidance
        ignoredTurnId = existingTurnId;
        await this.interruptTurn(activeThreadId, existingTurnId);
      }
    } else if (!params.steerIfRunning && this.activeTurnByThread.has(activeThreadId)) {
      ignoredTurnId = this.activeTurnByThread.get(activeThreadId) ?? null;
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
        } else if (itemType === 'mcpToolCall' || itemType === 'webSearch') {
          params.onToolActivity(`调用工具：${String(item.name ?? itemType)}`);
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
      if (ignoredTurnId && msgTurnId === ignoredTurnId) return;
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
      return { turnId, newThreadId };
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
    autoApproveServerRequests?: (req: { method: string; params: Record<string, unknown> }) => boolean;
    onDelta?: (text: string) => void;
  }): Promise<{ turnId: string; replyText: string; newThreadId?: string }> {
    const fullText = params.contextPrefix ? `${params.contextPrefix}\n\n---\n用户消息：\n${params.text}` : params.text;
    const input: Array<Record<string, unknown>> = [{ type: 'text', text: fullText }];
    for (const imgPath of params.images ?? []) {
      input.push({ type: 'localImage', path: imgPath });
    }
    for (const skill of params.skills ?? []) {
      input.push({ type: 'skill', name: skill.name, path: skill.path });
    }

    if (this.capabilities.mode === 'live' && this.proc) {
      const cwd = params.cwd ?? process.cwd();
      let activeThreadId: string;
      let newThreadId: string | undefined;
      // Only persistent threads can be resumed after an app-server restart.
      if (!params.ephemeral &&
          (this.loadedThreads.has(params.threadId) || (await this.resumeThread(params.threadId, cwd)).ok)) {
        activeThreadId = params.threadId;
      } else {
        const started = await this.startThread({
          cwd,
          modelId: params.modelId,
          permissionMode: params.permissionMode,
          approvalMode: params.approvalMode,
          ephemeral: params.ephemeral,
        });
        activeThreadId = started.threadId;
        if (!params.ephemeral) newThreadId = started.threadId;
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

      const onNotif = (msg: JsonRpcResponse) => {
        const method = msg.method ?? '';
        const p = (msg.params ?? {}) as Record<string, unknown>;
        const msgThreadId = String(p.threadId ?? (p.turn as Record<string, unknown>)?.threadId ?? '');
        if (!msgThreadId || msgThreadId !== activeThreadId) return;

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
          turnOutcome = 'completed';
          doneResolve();
        } else if (method === 'turn/failed' || method === 'turn/canceled') {
          turnOutcome = method === 'turn/failed' ? 'failed' : 'canceled';
          turnErrorMsg = String((p.error as Record<string, unknown>)?.message ?? p.message ?? method);
          doneResolve();
        }
      };

      const onServerRequest = (req: { requestId: number | string; method: string; params: Record<string, unknown> }) => {
        const reqThreadId = String(req.params?.threadId ?? (req.params?.turn as Record<string, unknown>)?.threadId ?? '');
        if (!reqThreadId || reqThreadId !== activeThreadId) return;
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
          throw new Error(`Codex 回合执行超时（${Math.round(timeoutMs / 1000)}s）`);
        }
        if (turnOutcome === 'failed' || turnOutcome === 'canceled' || turnOutcome === 'exited') {
          throw new Error(`Codex 回合未正常完成（${turnOutcome}${turnErrorMsg ? `: ${turnErrorMsg}` : ''}）`);
        }

        return {
          turnId: res?.turn?.id ?? `turn-${Date.now()}`,
          replyText: lastCompletedAgentMessage || collected.trim() || 'Codex 已完成当前回合处理（无文本回复）。',
          newThreadId,
        };
      } finally {
        if (turnTimer) clearTimeout(turnTimer);
        this.directTurnThreads.delete(activeThreadId);
        this.off('notification', onNotif);
        this.off('server_request', onServerRequest);
        this.off('exit', onTurnExit);
        if (params.ephemeral && this.proc) {
          // Cleanup failures must not overwrite the turn result or its original error.
          await this.sendRpc('thread/unsubscribe', { threadId: activeThreadId }).catch(() => {
            console.warn('Codex 临时会话取消订阅失败');
          });
        }
      }
    }

    // Safe local fallback response when running offline / tests / without live Codex auth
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

    const replyText = `[Codex ${params.modelId} · ${params.effort ?? 'medium'} · ${modeLabel}] 已收到指令：「${params.text.slice(0, 120)}」${skillNote}${attachNote}`;
    params.onDelta?.(replyText);

    return {
      turnId: `turn-local-${Date.now()}`,
      replyText,
    };
  }

  public respondToServerRequest(requestId: number | string, result: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin?.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: requestId, result })}\n`);
  }

  public disconnect(): void {
    const hadProc = Boolean(this.proc);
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
    if (hadProc) {
      this.emit('exit', null);
    }
    this.activeTurnCleanupByThread.clear();
  }

  private rl: readline.Interface | null = null;
  private spawnPromise: Promise<void> | null = null;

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
      if (!this.proc || !this.proc.stdin?.writable) {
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
      this.proc.stdin.write(`${JSON.stringify(req)}\n`);
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin?.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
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
