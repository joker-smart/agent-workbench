import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { evaluatePrStatusAgainstCommit } from '../src/server/services/pr-status-service.js';
import { evaluatePrReviewCoverage } from '../src/server/services/slack-service.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createEnv(existingDir?: string) {
  const dir = existingDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r3-'));
  if (!existingDir) tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: 'r3-secret',
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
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

describe('Round 3 Audit Fixes (Both P0s + All 3 P1s)', () => {
  it('P0 #1: PR review blocks approve_ready when current diff fetch fails or head SHA is missing, even if carried files were reviewed', async () => {
    // Unit check
    const cov = evaluatePrReviewCoverage({
      verdict: 'approve_ready',
      summary: '补查了旧文件',
      preloadedFiles: [],
      omittedFiles: [],
      carriedUnresolvedFiles: ['src/big.ts'],
      modelReviewedFiles: ['src/big.ts'],
      coverageGap: '未能获取 PR Diff',
      currentDiffMissing: true,
      headShaValid: false,
    });
    expect(cov.verdict).toBe('needs_human');
    expect(cov.coverageGap).toContain('未能获取最新 PR Diff');

    // End-to-end 2-round integration check via dispatchAutomatedPrReview
    const { services } = createEnv();
    const { cardService, codexProvider, slackService } = services;
    const { card } = cardService.createCard({ title: 'PR #999 Diff 失败测试', status: 'planned' });
    const prUrl = 'https://github.com/org/repo/pull/999';
    codexProvider.getCapabilities().mode = 'live';
    vi.spyOn(codexProvider, 'startThread').mockResolvedValue({
      threadId: 'rev-thr-999',
      providerSessionId: 'rev-thr-999',
    });

    const hugeDiff = `diff --git a/src/big.ts b/src/big.ts\n--- a/src/big.ts\n+++ b/src/big.ts\n@@ -1,1 +1,400 @@\n+${'a'.repeat(16000)}\n`;
    const smallDiff = `diff --git a/src/small.ts b/src/small.ts\n--- a/src/small.ts\n+++ b/src/small.ts\n@@ -1,1 +1,2 @@\n+export const x = 1;\n`;

    vi.spyOn(codexProvider, 'sendTurn')
      .mockResolvedValueOnce({
        turnId: 'r1',
        replyText: JSON.stringify({
          verdict: 'needs_human',
          summary: '大文件未预载',
          issues: [],
          reviewed_files: ['src/small.ts'],
          slack_reply: '',
        }),
      })
      .mockResolvedValueOnce({
        turnId: 'r2',
        replyText: JSON.stringify({
          verdict: 'approve_ready',
          summary: '已补查 src/big.ts',
          issues: [],
          reviewed_files: ['src/big.ts'],
          slack_reply: '',
        }),
      });

    // Round 1: leaves src/big.ts unresolved
    const r1 = await slackService.dispatchAutomatedPrReview({
      card,
      prUrl,
      autoReplySlack: false,
      msg: {
        workspace_id: 'W1',
        channel_id: 'C1',
        channel_type: 'channel',
        message_ts: '1700070001.000100',
        sender_id: 'U2',
        sender_name: '作者',
        text: `review ${prUrl}`,
      },
      customPrContextFetcher: async () => ({
        ok: true,
        meta: 'PR #999',
        diff: `${hugeDiff}\n${smallDiff}`,
        headSha: 'aaaa1111bbbb',
        baseSha: 'base00001111',
        isIncremental: false,
      }),
    });
    expect(r1.result.verdict).toBe('needs_human');
    expect(r1.result.unresolved_files).toEqual(['src/big.ts']);

    // Round 2: diff fetch FAILS & headSha is null -> model claims approve_ready after reviewing src/big.ts -> MUST still be needs_human!
    const r2 = await slackService.dispatchAutomatedPrReview({
      card: cardService.getCard(card.id)!,
      prUrl,
      autoReplySlack: false,
      msg: {
        workspace_id: 'W1',
        channel_id: 'C1',
        channel_type: 'channel',
        message_ts: '1700070002.000100',
        sender_id: 'U2',
        sender_name: '作者',
        text: `再看下 ${prUrl}`,
      },
      customPrContextFetcher: async () => ({
        ok: false,
        meta: '',
        diff: '',
        headSha: null,
        baseSha: null,
        isIncremental: false,
        error: 'gh api network failure',
      }),
    });
    expect(r2.result.verdict).toBe('needs_human');
    expect(cardService.getCard(card.id)?.status).toBe('blocked');
  });

  it('P0 #2: real child-process crash mid side-effect step NEVER auto-replays side effect on resumeRun (pauses in waiting_confirmation)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r3-crash-'));
    tempDirs.push(dir);
    const counterFile = path.join(dir, 'side-effect-count.txt');
    const dbPath = path.join(dir, 'workbench.sqlite3');
    const backupsDir = path.join(dir, 'backups');

    // Run a REAL child Node process that starts a side-effect workflow step, writes to counterFile,
    // and crashes via process.exit(1) BEFORE WorkflowService can write status='completed'!
    const childScript = `
      import fs from 'node:fs';
      import { WorkbenchDatabase } from './src/server/db/database.ts';
      import { WorkflowService } from './src/server/services/workflow-service.ts';
      const wbDb = new WorkbenchDatabase(${JSON.stringify(dbPath)}, ${JSON.stringify(backupsDir)});
      const wf = new WorkflowService(wbDb);
      wf.registerWorkflow({
        name: 'crash_side_effect_wf',
        description: '真实子进程崩溃测试',
        steps: [
          {
            id: 'se_step',
            name: '外部副作用步骤',
            side_effect: true,
            execute: async () => {
              const prev = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, 'utf8')) : 0;
              fs.writeFileSync(${JSON.stringify(counterFile)}, String(prev + 1), 'utf8');
              process.exit(1); // simulate abrupt crash right after side effect, before checkpoint commit!
            },
          },
        ],
      });
      await wf.startRun({ workflowName: 'crash_side_effect_wf' });
    `;
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(child.status).toBe(1);
    expect(fs.readFileSync(counterFile, 'utf8')).toBe('1');

    // Parent process restarts against the SAME SQLite database, reconciles, and calls resumeRun()
    const { services } = createEnv(dir);
    const { workflowService } = services;
    workflowService.registerWorkflow({
      name: 'crash_side_effect_wf',
      description: '真实子进程崩溃测试',
      steps: [
        {
          id: 'se_step',
          name: '外部副作用步骤',
          side_effect: true,
          execute: async () => {
            const prev = Number(fs.readFileSync(counterFile, 'utf8'));
            fs.writeFileSync(counterFile, String(prev + 1), 'utf8');
            return { ok: true };
          },
        },
      ],
    });

    workflowService.reconcileStaleRunningRuns();
    const runs = workflowService.listRuns();
    expect(runs).toHaveLength(1);
    expect(runs[0].status).toBe('waiting_confirmation');

    // Calling resumeRun() MUST NOT auto-replay the interrupted side effect!
    const afterResume = await workflowService.resumeRun(runs[0].id);
    expect(afterResume.status).toBe('waiting_confirmation');
    expect(afterResume.steps[0].status).toBe('waiting_confirmation');
    expect(fs.readFileSync(counterFile, 'utf8')).toBe('1'); // STILL 1 — NEVER replayed!

    // Round 4 P1 Fix: Once a human explicitly confirms retry via confirmStep, it executes and completes!
    const afterConfirm = await workflowService.confirmStep(runs[0].id, 'se_step', { approved: true });
    expect(afterConfirm.status).toBe('completed');
    expect(afterConfirm.steps[0].status).toBe('completed');
    expect(fs.readFileSync(counterFile, 'utf8')).toBe('2');
  });

  it('Round 4 follow-up: requires_confirmation step with max_retries=1 automatically retries once on first failure', async () => {
    const { services } = createEnv();
    const { workflowService } = services;
    let attempts = 0;

    workflowService.registerWorkflow({
      name: 'confirmed_retry_wf',
      description: '需确认步骤允许失败重试一次',
      steps: [
        {
          id: 'confirm_retry_step',
          name: '需人工确认的可重试步骤',
          requires_confirmation: true,
          max_retries: 1,
          execute: async () => {
            attempts++;
            if (attempts === 1) throw new Error('first attempt transient error');
            return { ok: true, attempts };
          },
        },
      ],
    });

    const started = await workflowService.startRun({ workflowName: 'confirmed_retry_wf' });
    expect(started.status).toBe('waiting_confirmation');

    const confirmed = await workflowService.confirmStep(started.id, 'confirm_retry_step', { approved: true });
    expect(confirmed.status).toBe('completed');
    expect(attempts).toBe(2);
  });

  it('Round 4 P0: caught workflow errors (e.g. missing runId) NEVER cause unhandledRejection / process crash', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-r4-rej-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'workbench.sqlite3');
    const backupsDir = path.join(dir, 'backups');

    const childScript = `
      import { WorkbenchDatabase } from './src/server/db/database.ts';
      import { WorkflowService } from './src/server/services/workflow-service.ts';
      const wbDb = new WorkbenchDatabase(${JSON.stringify(dbPath)}, ${JSON.stringify(backupsDir)});
      const wf = new WorkflowService(wbDb);
      let caught = 0;
      try { await wf.resumeRun('non-existent-run-id'); } catch { caught++; }
      try { await wf.confirmStep('non-existent-run-id', 'step1', { approved: true }); } catch { caught++; }
      wbDb.close();
      if (caught !== 2) process.exit(2);
    `;
    const child = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', childScript],
      { cwd: process.cwd(), encoding: 'utf8' }
    );
    expect(child.status).toBe(0);
    expect(child.stderr).not.toContain('UnhandledPromiseRejection');
  });

  it('P1 #1: read-only discussion respects explicit repoPaths selection instead of injecting all card repos', async () => {
    const { dir, services } = createEnv();
    const { cardService, sessionService, codexProvider } = services;
    const repo1 = path.join(dir, 'repo-1');
    const repo2 = path.join(dir, 'repo-2');
    fs.mkdirSync(repo1, { recursive: true });
    fs.mkdirSync(repo2, { recursive: true });

    const { card } = cardService.createCard({
      title: '双仓库卡片',
      repository_refs: [repo1, repo2],
    });

    // User unchecks repo2 and selects ONLY [repo1] for read-only discussion
    const qSess = await sessionService.createQuestionSession({
      cardId: card.id,
      sessionKind: 'question',
      repoPaths: [repo1],
    });

    const sendSpy = vi.spyOn(codexProvider, 'sendTurn');
    await sessionService.sendMessage(qSess.id, { text: '只看第一个仓库' });
    const injected = sendSpy.mock.calls[0][0].contextPrefix ?? '';
    expect(injected).toContain(repo1);
    expect(injected).not.toContain(repo2);

    const inspected = sessionService.inspectSessionContext(qSess.id);
    expect(inspected.repos.bound_repos).toEqual([fs.realpathSync(repo1)]);
  });

  it('P1 #2 & #3: GitHub deployments query failure reports "unknown" (not "not_deployed"), and approval without commit_oid does NOT approve current commit', () => {
    // P1 #2: deployments_error -> deployment_status = 'unknown'
    const failedQuery = evaluatePrStatusAgainstCommit(
      {
        head_sha: 'abc1234',
        base_sha: 'def5678',
        state: 'OPEN',
        deployments: null,
        deployments_error: 'HTTP 403 Forbidden',
      },
      null
    );
    expect(failedQuery.deployment_status).toBe('unknown');

    // Empty array with no error -> genuinely 'not_deployed'
    const emptySuccess = evaluatePrStatusAgainstCommit(
      {
        head_sha: 'abc1234',
        base_sha: 'def5678',
        state: 'OPEN',
        deployments: [],
      },
      null
    );
    expect(emptySuccess.deployment_status).toBe('not_deployed');

    // P1 #3: APPROVED review missing commit_oid MUST NOT mark current head_sha as approved!
    const missingShaApproval = evaluatePrStatusAgainstCommit(
      {
        head_sha: 'abc1234',
        base_sha: 'def5678',
        state: 'OPEN',
        reviews: [{ state: 'APPROVED', author: 'reviewer1', commit_oid: null }],
        deployments: [],
      },
      null
    );
    expect(missingShaApproval.approval_status).toBe('pending');
    expect(missingShaApproval.approvers).toEqual([]);

    // Round 4 P1: When current head_sha is missing/null, an old-SHA approval MUST NOT show 'approved'!
    const missingHeadSha = evaluatePrStatusAgainstCommit(
      {
        head_sha: null,
        base_sha: 'def5678',
        state: 'OPEN',
        reviews: [{ state: 'APPROVED', author: 'reviewer1', commit_oid: 'oldsha123' }],
        deployments: [],
      },
      null
    );
    expect(missingHeadSha.approval_status).toBe('unknown');
    expect(missingHeadSha.approvers).toEqual([]);
  });
});
