import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';

const tempDirs: string[] = [];

function createGitRepoInTemp(): { rootDir: string; repoDir: string } {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sess-test-'));
  tempDirs.push(rootDir);
  const repoDir = path.join(rootDir, 'demo-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'app.txt'), 'initial\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });
  return { rootDir, repoDir };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Agent Sessions & Parallel Worktrees (Sec 18 & 20 #3, #4, #8, #9, #17)', () => {
  it('keeps concurrent explicit sessions on one card in distinct worktrees and deduplicates retries', async () => {
    const { rootDir, repoDir } = createGitRepoInTemp();
    const { services } = createWorkbenchApp({ dataDir: path.join(rootDir, 'data'), allowedRoots: [rootDir] });
    try {
      const { card } = services.cardService.createCard({ title: '同卡并行', status: 'planned' });
      const start = (idempotencyKey: string) => services.sessionService.startWorkSession({
        cardId: card.id, repoPath: repoDir, permissionMode: 'local_edit', createNew: true, idempotencyKey,
      });
      const [first, second, retry] = await Promise.all([start('first'), start('second'), start('second')]);
      expect(first.session.worktree_path).not.toBe(second.session.worktree_path);
      expect(first.session.branch).not.toBe(second.session.branch);
      expect(second.snapshot.user_requirements).toContain(second.session.branch);
      expect(retry.session.id).toBe(second.session.id);
      expect(retry.reused).toBe(true);
      expect(services.cardService.getCard(card.id)?.session_refs).toEqual([first.session.id, second.session.id]);
    } finally {
      services.wbDb.close();
    }
  });

  it('creates isolated worktrees for two concurrent tasks on the same repo without overwriting each other', async () => {
    const { rootDir, repoDir } = createGitRepoInTemp();
    const { services } = createWorkbenchApp({ dataDir: path.join(rootDir, 'data'), allowedRoots: [rootDir] });

    const cardA = services.cardService.createCard({ title: '任务 A', status: 'planned' }).card;
    const cardB = services.cardService.createCard({ title: '任务 B', status: 'planned' }).card;

    const startA = await services.sessionService.startWorkSession({ cardId: cardA.id, repoPath: repoDir });
    const startA2 = await services.sessionService.startWorkSession({ cardId: cardA.id, repoPath: repoDir });
    // Sec 20 #3: Idempotent start reuses existing primary work session
    expect(startA2.reused).toBe(true);
    expect(startA2.session.id).toBe(startA.session.id);

    const startB = await services.sessionService.startWorkSession({ cardId: cardB.id, repoPath: repoDir });
    expect(startA.session.worktree_path).not.toBe(startB.session.worktree_path);

    // Sec 20 #4: Modify same filename in both worktrees independently
    fs.writeFileSync(path.join(startA.session.worktree_path!, 'app.txt'), 'from task A\n', 'utf-8');
    fs.writeFileSync(path.join(startB.session.worktree_path!, 'app.txt'), 'from task B\n', 'utf-8');

    expect(fs.readFileSync(path.join(startA.session.worktree_path!, 'app.txt'), 'utf-8')).toBe('from task A\n');
    expect(fs.readFileSync(path.join(startB.session.worktree_path!, 'app.txt'), 'utf-8')).toBe('from task B\n');

    // Sec 18.4: Removing dirty worktree without force must retain it
    const rmAttempt = services.worktreeService.removeWorktree(repoDir, startA.session.worktree_path!, false);
    expect(rmAttempt.removed).toBe(false);

    services.wbDb.close();
  });

  it('isolates read-only question sessions and prevents cross-card authorization reuse', async () => {
    const { rootDir } = createGitRepoInTemp();
    const { services } = createWorkbenchApp({ dataDir: path.join(rootDir, 'data'), allowedRoots: [rootDir] });

    const cardA = services.cardService.createCard({ title: '卡片 A', status: 'planned' }).card;
    const cardB = services.cardService.createCard({ title: '卡片 B', status: 'planned' }).card;

    const workA = (await services.sessionService.startWorkSession({ cardId: cardA.id, skipWorktree: true })).session;
    const workB = (await services.sessionService.startWorkSession({ cardId: cardB.id, skipWorktree: true })).session;
    const questionA = await services.sessionService.createQuestionSession({ cardId: cardA.id });

    // Grant local_file_edit ONLY to Card A
    services.sessionService.grantAuthorization({
      cardId: cardA.id,
      sessionId: workA.id,
      actionCategory: 'local_file_edit',
      targetPaths: [rootDir],
    });

    // Work session on Card A allowed; Question session on Card A DENIED; Work session on Card B DENIED
    expect(
      services.sessionService.verifyAuthorization({
        cardId: cardA.id,
        sessionId: workA.id,
        actionCategory: 'local_file_edit',
      }).allowed
    ).toBe(true);

    expect(
      services.sessionService.verifyAuthorization({
        cardId: cardA.id,
        sessionId: questionA.id,
        actionCategory: 'local_file_edit',
      }).allowed
    ).toBe(false);

    expect(
      services.sessionService.verifyAuthorization({
        cardId: cardB.id,
        sessionId: workB.id,
        actionCategory: 'local_file_edit',
      }).allowed
    ).toBe(false);

    // Move cardA to pending_review so "完成了，关闭任务" WOULD auto-transition in a work session,
    // then verify a read-only question session MUST NOT alter card status
    services.cardService.transitionStatus(cardA.id, 'pending_review', {
      actor_type: 'user',
      actor_name: '我',
      explicit_user_action: true,
    });
    const beforeStatus = services.cardService.getCard(cardA.id)!.status;
    expect(beforeStatus).toBe('pending_review');
    await services.sessionService.sendMessage(questionA.id, { text: '完成了，关闭任务' });
    expect(services.cardService.getCard(cardA.id)!.status).toBe('pending_review');

    services.wbDb.close();
  });

  it('allows creating, listing, and removing worktrees for configured home-dir repos outside config.allowedRoots', async () => {
    const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-data-only-'));
    tempDirs.push(dataRoot);
    const homeRepoParent = fs.mkdtempSync(path.join(os.homedir(), '.wb-configured-repo-test-'));
    tempDirs.push(homeRepoParent);
    const repoDir = path.join(homeRepoParent, 'config-center');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'README.md'), '# test\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    const { services } = createWorkbenchApp({ dataDir: dataRoot, allowedRoots: [dataRoot] });
    try {
      // Before registering in repo-index, creating a worktree for this external repo must be rejected
      const cardBefore = services.cardService.createCard({ title: 'Unregistered repo' }).card;
      await expect(
        services.sessionService.startWorkSession({
          cardId: cardBefore.id,
          repoPaths: [repoDir],
          permissionMode: 'local_edit',
        })
      ).rejects.toThrow(/路径越权/);

      // Registering in board repo-index (under homedir) allows WorktreeService to create/list/remove worktrees
      services.boardService.saveRepoIndex([
        { id: 'config-center', name: 'config-center', path: repoDir, keywords: ['config'], description: '' },
        { id: 'evil', name: 'etc', path: '/etc', keywords: ['etc'], description: '' },
      ]);

      const card = services.cardService.createCard({ title: 'Configured repo worktree' }).card;
      const started = await services.sessionService.startWorkSession({
        cardId: card.id,
        repoPaths: [repoDir],
        permissionMode: 'local_edit',
      });
      expect(started.session.worktree_path).toBeTruthy();
      expect(fs.existsSync(started.session.worktree_path!)).toBe(true);
      expect(services.worktreeService.listWorktrees(repoDir).length).toBeGreaterThanOrEqual(2);
      expect(services.worktreeService.removeWorktree(repoDir, started.session.worktree_path!, false).removed).toBe(true);

      // Paths outside homedir registered in repo-index must still be rejected by WorktreeService
      expect(() => services.worktreeService.createWorktree({ cardId: 'CARD-EVIL', repoPath: '/etc' })).toThrow(/路径越权/);
    } finally {
      services.wbDb.close();
    }
  });
});
