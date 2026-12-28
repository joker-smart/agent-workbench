import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { assertPathInsideAllowedRoots, loadConfig, PathSecurityError } from '../src/server/config.js';
import { inferExecutionLocation } from '../src/server/services/board-service.js';
import { KeychainService } from '../src/server/services/keychain.js';
import { formatDisplayTime, isWithinScheduleWindow, nowUtcIso } from '../src/shared/time.js';
import { parseNaturalLanguageStatusIntent, validateStatusTransition } from '../src/shared/state-machine.js';
import { parseCliArgs } from '../src/cli/index.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createEnv(overrides?: Parameters<typeof createWorkbenchApp>[0]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-unit-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'unit-secret-key',
    ...overrides,
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

function createTempGitRepo(rootDir: string, name = 'repo'): string {
  const repoDir = path.join(rootDir, name);
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
  fs.writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf-8');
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

describe('Time, State Machine & CLI Parsing', () => {
  it('formats display time and checks schedule windows including overnight & invalid inputs', () => {
    expect(formatDisplayTime(null)).toBe('—');
    expect(formatDisplayTime('not-a-date')).toBe('not-a-date');
    expect(formatDisplayTime('2026-06-15T04:30:00.000Z', { timeZone: 'Asia/Shanghai' })).toBe('2026-06-15 12:30');
    expect(formatDisplayTime(nowUtcIso(), { shortToday: true })).toMatch(/^今天 \d{2}:\d{2}$/);

    // 2026-06-15T04:30:00Z = 12:30 Asia/Shanghai
    const noon = new Date('2026-06-15T04:30:00.000Z');
    expect(isWithinScheduleWindow(noon, '10:00', '19:00', 'Asia/Shanghai')).toBe(true);
    expect(isWithinScheduleWindow(noon, '13:00', '19:00', 'Asia/Shanghai')).toBe(false);
    // Overnight window 22:00 - 06:00
    const lateNight = new Date('2026-06-15T15:30:00.000Z'); // 23:30 Shanghai
    expect(isWithinScheduleWindow(lateNight, '22:00', '06:00', 'Asia/Shanghai')).toBe(true);
    expect(isWithinScheduleWindow(noon, '22:00', '06:00', 'Asia/Shanghai')).toBe(false);
    // Malformed fallback
    expect(isWithinScheduleWindow(noon, 'bad', 'bad', 'Asia/Shanghai')).toBe(true);
  });

  it('enforces De Morgan fix in state machine: agent cannot cancel or reopen even with explicitUserAction', () => {
    expect(
      validateStatusTransition('in_progress', 'canceled', {
        actorType: 'agent',
        explicitUserAction: true,
      }).allowed
    ).toBe(false);
    expect(
      validateStatusTransition('in_progress', 'canceled', {
        actorType: 'user',
        explicitUserAction: false,
      }).allowed
    ).toBe(false);
    expect(
      validateStatusTransition('in_progress', 'canceled', {
        actorType: 'user',
        explicitUserAction: true,
      }).allowed
    ).toBe(true);
    expect(
      validateStatusTransition('done', 'planned', {
        actorType: 'agent',
        explicitUserAction: true,
      }).allowed
    ).toBe(false);
    expect(
      validateStatusTransition('done', 'planned', {
        actorType: 'user',
        explicitUserAction: true,
      }).allowed
    ).toBe(true);

    // Additional transitions & NL intents
    expect(validateStatusTransition('planned', 'blocked', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);
    expect(validateStatusTransition('planned', 'done', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);
    expect(validateStatusTransition('planned', 'done', { actorType: 'agent' }).allowed).toBe(false);
    expect(validateStatusTransition('blocked', 'in_progress', { actorType: 'user' }).allowed).toBe(true);
    expect(validateStatusTransition('blocked', 'planned', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);
    expect(validateStatusTransition('pending_review', 'in_progress', { actorType: 'user' }).allowed).toBe(true);
    expect(validateStatusTransition('pending_review', 'blocked', { actorType: 'user' }).allowed).toBe(true);
    expect(validateStatusTransition('canceled', 'in_progress', { actorType: 'user' }).allowed).toBe(false);

    expect(parseNaturalLanguageStatusIntent('先分析一下原因，别改代码', 'planned').intent).toBe('read_only');
    expect(parseNaturalLanguageStatusIntent('还没完成，继续排查', 'pending_review').intent).toBe('negated_complete');
    expect(parseNaturalLanguageStatusIntent('卡住了，等后端接口', 'in_progress').intent).toBe('block');
    expect(parseNaturalLanguageStatusIntent('解除阻塞，继续推进', 'blocked').intent).toBe('resume');
    expect(parseNaturalLanguageStatusIntent('开始修复这个 bug', 'planned').intent).toBe('start');
    expect(parseNaturalLanguageStatusIntent('已完成，关闭任务', 'pending_review').intent).toBe('complete');
    expect(parseNaturalLanguageStatusIntent('随便聊聊天气', 'planned').intent).toBe('none');
  });

  it('parses CLI flags and positionals accurately regardless of order', () => {
    const p1 = parseCliArgs(['--priority', 'P1', 'Fix Bug', '--status=in_progress'], ['--priority', '--status']);
    expect(p1.positionals).toEqual(['Fix Bug']);
    expect(p1.flags['--priority']).toBe('P1');
    expect(p1.flags['--status']).toBe('in_progress');

    const p2 = parseCliArgs(['--reason', 'done', 'CARD-1', 'done'], ['--reason']);
    expect(p2.positionals).toEqual(['CARD-1', 'done']);
    expect(p2.flags['--reason']).toBe('done');

    // Unknown --key=value tokens are preserved as positionals rather than swallowed
    const p3 = parseCliArgs(['CARD-1', 'fixed', '--timeout=30'], []);
    expect(p3.positionals).toEqual(['CARD-1', 'fixed', '--timeout=30']);

    expect(() => parseCliArgs(['--priority'], ['--priority'])).toThrow('缺少取值');
  });
});

describe('Config, Keychain, Backup & Database Transactions', () => {
  it('validates config port, empty webhookSecret, and broken symlink path security', () => {
    const cfg = loadConfig({ port: 99999 });
    expect(cfg.port).toBe(4310);
    expect(cfg.webhookSecret).toBe('');

    expect(() => assertPathInsideAllowedRoots('', ['/tmp'])).toThrow(PathSecurityError);
    expect(() => assertPathInsideAllowedRoots('/tmp/a\0b', ['/tmp'])).toThrow(PathSecurityError);
  });

  it('supports KeychainService in-memory operations and rejects empty args', () => {
    const kc = new KeychainService({ useOsKeychain: false });
    expect(() => kc.setSecret('', 'val')).toThrow();
    expect(() => kc.setSecret('ref', '')).toThrow();
    expect(kc.getSecret('')).toBeNull();
    expect(kc.hasSecret(null)).toBe(false);
    expect(kc.hasSecret('missing')).toBe(false);

    kc.setSecret('api:key', '  secret-with-space  ');
    expect(kc.hasSecret('api:key')).toBe(true);
    expect(kc.getSecret('api:key')).toBe('  secret-with-space  ');
    kc.deleteSecret('api:key');
    expect(kc.getSecret('api:key')).toBeNull();
  });

  it('supports nested savepoint transactions and backup verify/restore security', () => {
    const { dir, services } = createEnv();

    // Nested transaction with inner rollback preserves outer work
    services.wbDb.transaction(() => {
      services.cardService.createCard({ title: 'Outer Card' });
      expect(() =>
        services.wbDb.transaction(() => {
          services.cardService.createCard({ title: 'Inner Rollback Card' });
          throw new Error('inner fail');
        })
      ).toThrow('inner fail');
    });
    const cards = services.cardService.listCards();
    expect(cards.map((c) => c.title)).toContain('Outer Card');
    expect(cards.map((c) => c.title)).not.toContain('Inner Rollback Card');

    // Create backup, list, mutate DB, restore, and verify foreign_keys stays ON
    const snap = services.backupService.createBackup();
    expect(services.backupService.listBackups().length).toBeGreaterThanOrEqual(1);

    services.cardService.createCard({ title: 'Post-Backup Card' });
    expect(services.cardService.listCards().some((c) => c.title === 'Post-Backup Card')).toBe(true);

    const restored = services.backupService.restoreBackup(snap.backupDir);
    expect(restored.restoredFrom).toBe(fs.realpathSync(snap.backupDir));
    expect(services.cardService.listCards().some((c) => c.title === 'Post-Backup Card')).toBe(false);
    const fk = services.wbDb.db.prepare('PRAGMA foreign_keys;').get() as { foreign_keys: number };
    expect(fk.foreign_keys).toBe(1);

    // Crafted manifest.json with db_filename path traversal is rejected
    const evilDir = path.join(dir, 'evil-backup');
    fs.mkdirSync(evilDir, { recursive: true });
    fs.writeFileSync(
      path.join(evilDir, 'manifest.json'),
      JSON.stringify({
        backup_id: 'evil',
        created_at: nowUtcIso(),
        schema_version: 3,
        db_filename: '../workbench.sqlite3',
        db_sha256: 'deadbeef',
        attachments_count: 0,
        attachments_index: [],
      }),
      'utf-8'
    );
    const badVerify = services.backupService.verifyBackup(evilDir);
    expect(badVerify.valid).toBe(false);
    expect(badVerify.reason).toContain('路径穿越');
    expect(() => services.backupService.restoreBackup(evilDir)).toThrow();
  });
});

describe('BoardService, CardService, WorktreeService & SlackService', () => {
  it('enforces exact loopback URL check in inferExecutionLocation and covers BoardService CRUD', () => {
    expect(inferExecutionLocation('http://localhost:11434/v1')).toBe('local_service');
    expect(inferExecutionLocation('http://127.0.0.1:8080/v1')).toBe('local_service');
    expect(inferExecutionLocation('http://[::1]:11434/v1')).toBe('local_service');
    expect(inferExecutionLocation('http://localhost.attacker.com/v1')).toBe('remote_api');
    expect(inferExecutionLocation('https://api.example.com/ollama/v1')).toBe('remote_api');
    expect(inferExecutionLocation('not-a-url')).toBe('remote_api');

    const { services } = createEnv();
    const proj = services.boardService.createProject({ name: 'P2', description: 'desc' });
    expect(services.boardService.updateProject(proj.id, { name: 'P2-updated' }).name).toBe('P2-updated');
    const board = services.boardService.createBoard({ project_id: proj.id, name: 'B2' });
    expect(services.boardService.listBoards(proj.id).length).toBe(1);
    const updatedBoard = services.boardService.updateBoardSettings(board.id, {
      name: 'B2-renamed',
      default_sort: 'updated_desc',
    });
    expect(updatedBoard.name).toBe('B2-renamed');

    // Repo index & matching
    services.boardService.saveRepoIndex([
      { id: 'r1', name: 'payments-api', path: '/tmp/payments', keywords: ['支付', 'refund'], description: 'billing' },
    ]);
    expect(services.boardService.getRepoIndex().length).toBe(1);
    const matches = services.boardService.matchReposByText('修复支付 refund bug');
    expect(matches[0].id).toBe('r1');

    // Worktree policy
    expect(services.boardService.updateWorktreePolicy({ require_worktree_on_edit: true }).require_worktree_on_edit).toBe(true);

    // Remote API privacy guard blocks unacknowledged remote URL (even with /ollama/ in path)
    expect(() =>
      services.boardService.updateModelProfile('profile-slack-default', {
        base_url: 'https://evil.example.com/ollama/v1',
        allow_remote_api: true,
        remote_policy_acknowledged: false,
      })
    ).toThrow('远程 API');

    services.boardService.softDeleteProject(proj.id, 'cleanup');
    expect(services.boardService.listProjects().some((p) => p.id === proj.id)).toBe(false);
  });

  it('covers CardService validations, idempotency, filters, sort modes, comments, sources, archive & export', () => {
    const { services } = createEnv();

    expect(() => services.cardService.createCard({ title: '   ' })).toThrow('不能为空');
    expect(() => services.cardService.createCard({ title: 'Bad Status', status: 'invalid' as never })).toThrow('非法');
    expect(() => services.cardService.createCard({ title: 'Bad Prio', priority: 'P9' as never })).toThrow('非法');

    const c1 = services.cardService.createCard({
      title: 'Card One https://github.com/org/repo/pull/1',
      priority: 'P1',
      project_id: null,
      labels: ['backend'],
      idempotency_key: 'idem-create-1',
    });
    expect(c1.card.project_id).toBeNull();
    const c1Dup = services.cardService.createCard({ title: 'Different', idempotency_key: 'idem-create-1' });
    expect(c1Dup.deduplicated).toBe(true);
    expect(c1Dup.card.id).toBe(c1.card.id);

    // Update with idempotency retry & empty title guard
    expect(() => services.cardService.updateCard(c1.card.id, { title: '   ' })).toThrow('不能为空');
    const updated = services.cardService.updateCard(c1.card.id, {
      title: 'Card One Edited',
      description: 'New desc',
      priority: 'P0',
      idempotency_key: 'idem-upd-1',
    });
    const retryUpd = services.cardService.updateCard(c1.card.id, {
      title: 'Card One Edited',
      idempotency_key: 'idem-upd-1',
    });
    expect(retryUpd.version).toBe(updated.version);

    // Agent cannot overwrite human-edited title or priority
    expect(() =>
      services.cardService.updateCard(c1.card.id, { title: 'Agent Title', actor_type: 'agent' })
    ).toThrow('人工修改过');
    expect(() =>
      services.cardService.updateCard(c1.card.id, { priority: 'P3', actor_type: 'agent' })
    ).toThrow('优先级');

    // Comments, source refs, filters, sort, archive, export, soft delete
    services.cardService.addComment(c1.card.id, 'Investigating payment timeout');
    services.cardService.addSourceRef(c1.card.id, {
      source_system: 'github',
      label: 'PR #1',
      url: 'https://github.com/org/repo/pull/1',
    });
    expect(services.cardService.listCards({ search: 'timeout', label: 'backend', sortMode: 'updated_desc' }).length).toBe(1);
    expect(services.cardService.listCards({ sortMode: 'resumed_desc' }).length).toBeGreaterThanOrEqual(1);

    services.cardService.archiveCard(c1.card.id, true);
    expect(services.cardService.listCards({ archiveScope: 'archived' }).length).toBe(1);
    services.cardService.archiveCard(c1.card.id, false);

    const exported = services.cardService.exportData({ cardId: c1.card.id });
    expect(exported.items.length).toBe(1);

    services.cardService.softDeleteCard(c1.card.id, 'done testing');
    expect(services.cardService.getCard(c1.card.id)).toBeNull();
  });

  it('blocks git argument injection and handles worktree lifecycle cleanly', () => {
    const { dir, services } = createEnv();
    const repoDir = createTempGitRepo(dir);

    expect(services.worktreeService.inspectRepo(path.join(dir, 'nope')).isGitRepo).toBe(false);
    expect(services.worktreeService.inspectRepo(dir).isGitRepo).toBe(false);

    // Argument injection attempts
    expect(() =>
      services.worktreeService.createWorktree({ cardId: 'CARD-INJ', repoPath: repoDir, baseBranch: '--orphan' })
    ).toThrow('非法');
    expect(() =>
      services.worktreeService.createWorktree({ cardId: 'CARD-INJ', repoPath: repoDir, branchName: '-f' })
    ).toThrow('非法');
    expect(() =>
      services.worktreeService.createWorktree({ cardId: 'CARD-INJ', repoPath: repoDir, baseBranch: 'nonexistent-branch' })
    ).toThrow('无效的基准分支');

    const wt = services.worktreeService.createWorktree({ cardId: 'CARD-WT1', repoPath: repoDir });
    expect(services.worktreeService.listWorktrees(repoDir).length).toBeGreaterThanOrEqual(2);

    // Clean remove works
    expect(services.worktreeService.removeWorktree(repoDir, wt.worktreePath, false).removed).toBe(true);
    // Missing dir prune works
    expect(services.worktreeService.removeWorktree(repoDir, wt.worktreePath, false).removed).toBe(true);
  });

  it('protects Slack pre-filter and redaction from regex injection, ReDoS, and quoted secrets', () => {
    const { services } = createEnv();

    // Regex metacharacters in user_handle and invalid/ReDoS custom patterns must NOT crash
    services.slackService.updateScanConfig({
      user_handle: 'me(admin)[1]',
      user_display_name: '',
      custom_sensitive_patterns: ['[unclosed-regex', '(a+)+b', 'INTERNAL-\\d+'],
    });

    const pre = services.slackService.preFilterMessage({
      workspace_id: 'W1',
      channel_id: 'C1',
      channel_type: 'channel',
      message_ts: '1700000099.000100',
      sender_id: 'U2',
      sender_name: 'Alice',
      text: 'hi @me(admin)[1] please check',
    });
    expect(pre.passed).toBe(true);

    const red = services.slackService.redactSensitiveText(
      'password="quotedSecret99" token: \'abc123456\' code INTERNAL-42 and [unclosed-regex'
    );
    expect(red.ok).toBe(true);
    expect(red.redacted_text).not.toContain('quotedSecret99');
    expect(red.redacted_text).not.toContain('abc123456');
    expect(red.redacted_text).toContain('[REDACTED_CUSTOM]');

    // Scheduler start/stop & status
    services.slackService.startScheduler();
    services.slackService.stopScheduler();
    expect(services.slackService.getScanStatus().config.user_handle).toBe('me(admin)[1]');
    expect(Array.isArray(services.slackService.listRemoteRules())).toBe(true);
  });
});
