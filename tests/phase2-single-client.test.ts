import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-p2-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'p2-secret',
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

function initSampleGitRepo(parentDir: string, name: string): string {
  const repoDir = path.join(parentDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), `# ${name}\n`, 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return repoDir;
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

describe('Phase 2 Single Client & Worktree Isolation (Features 05-09)', () => {
  it('05 & 06: standalone native Codex chat has no card/prompt/status change and converts to a task with continuous history & no duplicates', async () => {
    const { dir, services } = createEnv();
    const { sessionService, cardService, codexProvider } = services;

    const sendTurnSpy = vi.spyOn(codexProvider, 'sendTurn');
    const standalone = await sessionService.startStandaloneSession({
      cwd: dir,
      modelId: 'o4-mini',
      reasoningEffort: 'medium',
    });

    expect(standalone.card_id).toBeNull();
    expect(standalone.session_kind).toBe('standalone');
    expect(standalone.task_context_snapshot_id).toBeNull();
    expect(cardService.listCards({})).toHaveLength(0);

    // Send a message containing a "done" keyword -> MUST NOT create a card, inject card prompt, or change any status
    const turn1 = await sessionService.sendMessage(standalone.id, {
      text: '帮我分析一下架构，另外第一项已经完成了',
    });
    expect(turn1.statusChangedTo).toBeNull();
    expect(turn1.intentResult).toBeNull();
    expect(sendTurnSpy.mock.calls[0][0].contextPrefix).toBeUndefined();
    expect(cardService.listCards({})).toHaveLength(0);

    // Auto-titled from first message
    expect(sessionService.getSession(standalone.id)?.title).toContain('帮我分析一下架构');
    const eventsBefore = sessionService.getSessionEvents(standalone.id);
    expect(eventsBefore).toHaveLength(2); // user_message + agent_message

    // Feature 06: One-click conversion to a task card with continuous history
    const converted = sessionService.convertStandaloneToCard(standalone.id, {
      priority: 'P1',
    });
    expect(converted.alreadyConverted).toBe(false);
    expect(converted.card.status).toBe('in_progress');
    expect(converted.card.priority).toBe('P1');
    expect(converted.session.id).toBe(standalone.id);
    expect(converted.session.provider_thread_id).toBe(standalone.provider_thread_id);
    expect(converted.session.card_id).toBe(converted.card.id);
    expect(converted.session.session_kind).toBe('work');

    // Continuous history: exact same events, zero duplicates
    const eventsAfter = sessionService.getSessionEvents(standalone.id);
    expect(eventsAfter.map((e) => e.id)).toEqual(eventsBefore.map((e) => e.id));

    // Second click is idempotent: no duplicate card or events
    const secondConvert = sessionService.convertStandaloneToCard(standalone.id);
    expect(secondConvert.alreadyConverted).toBe(true);
    expect(secondConvert.card.id).toBe(converted.card.id);
    expect(cardService.listCards({})).toHaveLength(1);
  });

  it('07: provisions isolated worktrees per selected repo on edit, keeps discussion read-only, validates baseline, prevents collisions, and recovers missing worktrees', async () => {
    const { dir, services } = createEnv();
    const { cardService, sessionService } = services;
    const repoA = initSampleGitRepo(dir, 'repo-alpha');
    const repoB = initSampleGitRepo(dir, 'repo-beta');

    // 1. Discussion mode (local_analysis) with repoPaths keeps discussion read-only (no worktrees auto-created)
    const { card: discussCard } = cardService.createCard({ title: '仅讨论不改代码' });
    const discussStart = await sessionService.startWorkSession({
      cardId: discussCard.id,
      repoPaths: [repoA, repoB],
      permissionMode: 'local_analysis',
    });
    expect(discussStart.session.worktree_bindings).toEqual([]);
    expect(discussStart.session.worktree_path).toBeNull();

    // 2. Upgrading to edit mode via ensureEditWorktrees automatically creates & binds isolated worktrees for BOTH repos
    const ensured = sessionService.ensureEditWorktrees(discussStart.session.id, {
      repoPaths: [repoA, repoB],
    });
    expect(ensured.bindings).toHaveLength(2);
    expect(ensured.session.permission_mode).toBe('local_edit');
    expect(fs.existsSync(ensured.bindings[0].worktree_path)).toBe(true);
    expect(fs.existsSync(ensured.bindings[1].worktree_path)).toBe(true);

    // 3. Validate baseline & branch integrity
    const validated = sessionService.validateSessionWorktrees(discussStart.session.id);
    expect(validated.all_valid).toBe(true);
    expect(validated.results).toHaveLength(2);

    // 4. Simulate deleted worktree directory on disk -> validate detects missing -> recover restores it!
    fs.rmSync(ensured.bindings[1].worktree_path, { recursive: true, force: true });
    const afterDelete = sessionService.validateSessionWorktrees(discussStart.session.id);
    expect(afterDelete.all_valid).toBe(false);
    expect(afterDelete.results[1].status).toBe('missing');

    const recovered = sessionService.recoverSessionWorktrees(discussStart.session.id);
    expect(recovered.recovered).toEqual([ensured.bindings[1].worktree_path]);
    expect(recovered.failed).toEqual([]);
    expect(fs.existsSync(ensured.bindings[1].worktree_path)).toBe(true);
    expect(sessionService.validateSessionWorktrees(discussStart.session.id).all_valid).toBe(true);

    // 5. Concurrent second task on same repos gets its own distinct worktrees without colliding
    const { card: card2 } = cardService.createCard({ title: '并发任务 2' });
    const start2 = await sessionService.startWorkSession({
      cardId: card2.id,
      repoPaths: [repoA, repoB],
      permissionMode: 'local_edit',
    });
    expect(start2.session.worktree_bindings).toHaveLength(2);
    expect(start2.session.worktree_bindings![0].worktree_path).not.toBe(ensured.bindings[0].worktree_path);
    expect(start2.session.worktree_bindings![0].branch).not.toBe(ensured.bindings[0].branch);
  });

  it('08: enforces strict read-only permissions on independent analysis/review sessions', async () => {
    const { dir, services } = createEnv();
    const { sessionService, codexProvider } = services;

    const roSession = await sessionService.startStandaloneSession({
      title: '架构只读评审',
      sessionKind: 'review',
      cwd: dir,
      permissionMode: 'local_edit', // MUST be coerced to read_only!
    });
    expect(roSession.permission_mode).toBe('read_only');
    expect(roSession.card_id).toBeNull();

    // Server write requests on read-only session are automatically declined
    const respondSpy = vi.spyOn(codexProvider, 'respondToServerRequest').mockImplementation(() => {});
    codexProvider.emit('server_request', {
      requestId: 501,
      method: 'item/fileChange/requestApproval',
      params: { threadId: roSession.provider_thread_id, path: 'src/index.ts' },
    });
    expect(respondSpy).toHaveBeenCalledWith(501, { decision: 'decline' });

    expect(() => sessionService.respondToApproval(roSession.id, 501, 'accept')).toThrow('只读子会话');
    respondSpy.mockRestore();
  });

  it('09: redacted context inspector shows actual workbench additions, redacts secrets, and distinguishes requested vs effective settings', async () => {
    const { dir, services } = createEnv();
    const { cardService, sessionService, codexProvider } = services;

    // Configure live capabilities with limited models/efforts so requested != effective
    codexProvider.getCapabilities().models = [
      {
        id: 'gpt-5-codex',
        displayName: 'GPT-5 Codex',
        inputModalities: ['text'],
        supportedReasoningEfforts: ['low', 'medium'],
        defaultReasoningEffort: 'medium',
      },
    ];

    const { card } = cardService.createCard({
      title: '含敏感信息的排查任务',
      description: '排查接口 token=sk-supersecretkey123456789 联系 admin@secret.com',
      repository_refs: [dir],
    });

    const { session } = await sessionService.startWorkSession({
      cardId: card.id,
      modelId: 'non-existent-model',
      reasoningEffort: 'xhigh',
      skipWorktree: true,
    });

    await sessionService.sendMessage(session.id, {
      text: '检查配置',
      modelId: 'non-existent-model',
      reasoningEffort: 'xhigh',
    });

    const inspected = sessionService.inspectSessionContext(session.id, { requestedApprovalMode: 'full' });
    expect(inspected.redacted).toBe(true);
    expect(inspected.settings.requested_model_id).toBe('non-existent-model');
    expect(inspected.settings.effective_model_id).toBe('gpt-5-codex');
    expect(inspected.settings.model_overridden).toBe(true);
    expect(inspected.settings.requested_reasoning_effort).toBe('xhigh');
    expect(inspected.settings.effective_reasoning_effort).toBe('medium');
    expect(inspected.settings.reasoning_overridden).toBe(true);

    // Secrets in task context snapshot MUST be redacted in inspector output
    const combinedAdditions = inspected.workbench_additions.map((a) => a.content).join('\n');
    expect(combinedAdditions).not.toContain('sk-supersecretkey123456789');
    expect(combinedAdditions).not.toContain('admin@secret.com');
    expect(combinedAdditions).toContain('[REDACTED_API_KEY]');
    expect(combinedAdditions).toContain('[REDACTED_EMAIL]');

    // Standalone session shows zero task prompt additions
    const standalone = await sessionService.startStandaloneSession({ cwd: dir });
    const standaloneInspect = sessionService.inspectSessionContext(standalone.id);
    expect(standaloneInspect.workbench_additions[0].content).toContain('原生 Codex');
    expect(standaloneInspect.tools.workbench_tools).toEqual([]);
  });
});
