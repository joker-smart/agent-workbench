import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { assertPathInsideAllowedRoots, WorkbenchConfig } from '../config.js';

export interface WorktreeInfo {
  repoPath: string;
  baseBranch: string;
  baseCommitSha: string;
  branchName: string;
  worktreePath: string;
  hasUncommittedChanges: boolean;
  reused?: boolean;
}

/**
 * Sec 7.2 & 18.4: Isolated Git worktrees per task.
 * Enforces allowed root path boundaries, deterministic branch naming,
 * no sharing writable worktree across tasks, and uncommitted change check before removal.
 */
export class WorktreeService {
  constructor(private readonly config: WorkbenchConfig) {}

  public getAllowedRoots(): string[] {
    return this.config.allowedRoots;
  }

  private assertSafeGitRef(refName: string, label: string, allowCommitish = false): string {
    const trimmed = refName.trim();
    const forbidden = allowCommitish ? /[\s?*[\]\\\0]/ : /[\s~^:?*[\]\\@{}\0]/;
    if (!trimmed || trimmed.startsWith('-') || forbidden.test(trimmed) || trimmed.includes('..')) {
      throw new Error(`非法的 Git ${label}：${refName}`);
    }
    return trimmed;
  }

  public inspectRepo(repoPath: string): { isGitRepo: boolean; defaultBranch: string; headSha: string; error?: string } {
    let safeRepo: string;
    try {
      safeRepo = assertPathInsideAllowedRoots(repoPath, this.config.allowedRoots);
    } catch (err) {
      return { isGitRepo: false, defaultBranch: 'main', headSha: '', error: (err as Error).message };
    }

    if (!fs.existsSync(safeRepo)) {
      return { isGitRepo: false, defaultBranch: 'main', headSha: '', error: `仓库路径不存在：${safeRepo}` };
    }

    try {
      const isInside = execFileSync('git', ['-C', safeRepo, 'rev-parse', '--is-inside-work-tree'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (isInside !== 'true') {
        return { isGitRepo: false, defaultBranch: 'main', headSha: '', error: '目标目录不是 Git 仓库' };
      }

      const branch = execFileSync('git', ['-C', safeRepo, 'rev-parse', '--abbrev-ref', 'HEAD'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

      const headSha = execFileSync('git', ['-C', safeRepo, 'rev-parse', 'HEAD'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();

      return { isGitRepo: true, defaultBranch: branch || 'main', headSha };
    } catch (err) {
      return {
        isGitRepo: false,
        defaultBranch: 'main',
        headSha: '',
        error: `非 Git 仓库或尚无提交：${(err as Error).message}`,
      };
    }
  }

  public createWorktree(input: {
    cardId: string;
    repoPath: string;
    baseBranch?: string;
    branchName?: string;
  }): WorktreeInfo {
    const safeRepo = assertPathInsideAllowedRoots(input.repoPath, this.config.allowedRoots);
    const inspection = this.inspectRepo(safeRepo);
    if (!inspection.isGitRepo) {
      throw new Error(inspection.error ?? `无法创建工作树：${safeRepo} 不是有效的 Git 仓库`);
    }

    const baseBranch = this.assertSafeGitRef(input.baseBranch || inspection.defaultBranch, '基准分支名', true);
    const slug = input.cardId.toLowerCase().replace(/[^a-z0-9-_]/g, '-');
    const branchName = this.assertSafeGitRef(input.branchName || `task/${slug}`, '分支名');

    // Verify branchName is valid per git check-ref-format and resolve baseBranch commit SHA
    try {
      execFileSync('git', ['-C', safeRepo, 'check-ref-format', '--branch', branchName], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      throw new Error(`非法的 Git 分支名：${branchName}`);
    }

    let baseCommitSha = inspection.headSha;
    try {
      baseCommitSha = execFileSync('git', ['-C', safeRepo, 'rev-parse', '--verify', '--end-of-options', `${baseBranch}^{commit}`], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch {
      throw new Error(`无效的基准分支或提交：${baseBranch}`);
    }

    const repoName = path.basename(safeRepo).replace(/[^a-zA-Z0-9-_]/g, '-');
    const targetDir = path.join(this.config.worktreesRoot, `${repoName}-${slug}`);

    const safeWorktree = assertPathInsideAllowedRoots(targetDir, this.config.allowedRoots);
    fs.mkdirSync(path.dirname(safeWorktree), { recursive: true });

    if (fs.existsSync(safeWorktree)) {
      const dirty = this.hasUncommittedChanges(safeWorktree);
      if (dirty) {
        throw new Error(`工作树目录已存在且有未提交改动，拒绝自动复用：${safeWorktree}`);
      }
      return {
        repoPath: safeRepo,
        baseBranch,
        baseCommitSha,
        branchName,
        worktreePath: safeWorktree,
        hasUncommittedChanges: false,
        reused: true,
      };
    }

    // Check if branch already exists
    let branchExists = false;
    try {
      execFileSync('git', ['-C', safeRepo, 'show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], {
        stdio: 'ignore',
      });
      branchExists = true;
    } catch {
      branchExists = false;
    }

    try {
      const args = branchExists
        ? ['-C', safeRepo, 'worktree', 'add', '--', safeWorktree, branchName]
        : ['-C', safeRepo, 'worktree', 'add', '-b', branchName, '--', safeWorktree, baseBranch];

      execFileSync('git', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      throw new Error(`创建 Git worktree 失败（分支 ${branchName}）：${(err as Error).message}`);
    }

    return {
      repoPath: safeRepo,
      baseBranch,
      baseCommitSha,
      branchName,
      worktreePath: safeWorktree,
      hasUncommittedChanges: false,
    };
  }

  public hasUncommittedChanges(worktreePath: string): boolean {
    const safePath = assertPathInsideAllowedRoots(worktreePath, this.config.allowedRoots);
    if (!fs.existsSync(safePath)) return false;
    try {
      const status = execFileSync('git', ['-C', safePath, 'status', '--porcelain'], {
        encoding: 'utf-8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      return status.length > 0;
    } catch {
      // Fail closed: if git status fails on an existing directory, treat as dirty so we don't blindly reuse or delete it
      return true;
    }
  }

  /**
   * Sec 18.4: Check for uncommitted changes before cleanup; retain and require confirmation if dirty.
   */
  public removeWorktree(repoPath: string, worktreePath: string, force = false): { removed: boolean; reason?: string } {
    const safeRepo = assertPathInsideAllowedRoots(repoPath, this.config.allowedRoots);
    const safeWorktree = assertPathInsideAllowedRoots(worktreePath, this.config.allowedRoots);

    if (!fs.existsSync(safeWorktree)) {
      try {
        execFileSync('git', ['-C', safeRepo, 'worktree', 'prune'], { stdio: 'ignore' });
      } catch {
        // ignore prune errors
      }
      return { removed: true };
    }

    if (!force && this.hasUncommittedChanges(safeWorktree)) {
      return {
        removed: false,
        reason: '工作树存在未提交改动，已保留。如需强制删除请明确确认。',
      };
    }

    const args = ['-C', safeRepo, 'worktree', 'remove'];
    if (force) args.push('--force');
    args.push('--', safeWorktree);

    execFileSync('git', args, { encoding: 'utf-8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { removed: true };
  }

  public listWorktrees(repoPath: string): Array<{ path: string; branch: string; head: string; dirty: boolean }> {
    const inspection = this.inspectRepo(repoPath);
    if (!inspection.isGitRepo) return [];
    const safeRepo = assertPathInsideAllowedRoots(repoPath, this.config.allowedRoots);
    const out = execFileSync('git', ['-C', safeRepo, 'worktree', 'list', '--porcelain'], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const safeDirtyCheck = (wtPath: string): boolean => {
      try {
        return this.hasUncommittedChanges(wtPath);
      } catch {
        return false;
      }
    };
    const entries: Array<{ path: string; branch: string; head: string; dirty: boolean }> = [];
    let current: { path?: string; branch?: string; head?: string } = {};
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) {
        if (current.path) {
          entries.push({
            path: current.path,
            branch: current.branch ?? '',
            head: current.head ?? '',
            dirty: safeDirtyCheck(current.path),
          });
        }
        current = { path: line.slice('worktree '.length).trim() };
      } else if (line.startsWith('HEAD ')) {
        current.head = line.slice('HEAD '.length).trim();
      } else if (line.startsWith('branch ')) {
        current.branch = line.slice('branch '.length).replace('refs/heads/', '').trim();
      }
    }
    if (current.path) {
      entries.push({
        path: current.path,
        branch: current.branch ?? '',
        head: current.head ?? '',
        dirty: safeDirtyCheck(current.path),
      });
    }
    return entries;
  }
}
