import crypto from 'node:crypto';
import { WorkbenchDatabase } from '../db/database.js';
import type { WorkflowRun, WorkflowStepCheckpoint } from '../../shared/types.js';
import { nowUtcIso } from '../../shared/time.js';

export interface WorkflowStepContext {
  runId: string;
  cardId: string | null;
  input: Record<string, unknown>;
  outputs: Record<string, unknown>;
  idempotencyKey: string;
}

export interface WorkflowStepDefinition {
  id: string;
  name: string;
  side_effect?: boolean;
  requires_confirmation?: boolean;
  max_retries?: number;
  execute: (ctx: WorkflowStepContext) => Promise<unknown> | unknown;
}

export interface WorkflowDefinition {
  name: string;
  description: string;
  steps: WorkflowStepDefinition[];
}

/**
 * Feature 12: Resumable code-defined workflows with durable SQLite step checkpoints,
 * bounded retry, and human confirmation gates — NEVER replaying already-completed side-effect steps.
 */
export class WorkflowService {
  private readonly definitions = new Map<string, WorkflowDefinition>();
  private readonly runLocks = new Map<string, Promise<unknown>>();

  private withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.runLocks.get(runId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    // P0 Fix (Round 4): Swallow rejection on the internal lock-tracking promise so caller-handled
    // rejections NEVER trigger Node.js unhandledRejection and crash the server process.
    const tracked = next
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        if (this.runLocks.get(runId) === tracked) {
          this.runLocks.delete(runId);
        }
      });
    this.runLocks.set(runId, tracked);
    return next;
  }

  constructor(private readonly wbDb: WorkbenchDatabase) {
    // Register default built-in code-defined workflow
    this.registerWorkflow({
      name: 'task_delivery_checklist',
      description: '标准任务交付流水线（检查上下文 -> 人工确认 -> 生成交付汇总）',
      steps: [
        {
          id: 'prepare_context',
          name: '准备任务上下文',
          side_effect: false,
          execute: async (ctx) => ({ card_id: ctx.cardId, prepared_at: nowUtcIso() }),
        },
        {
          id: 'human_gate',
          name: '人工确认交付前检查',
          requires_confirmation: true,
          side_effect: true,
          execute: async (ctx) => ({ confirmed: true, card_id: ctx.cardId, key: ctx.idempotencyKey }),
        },
        {
          id: 'finalize_summary',
          name: '生成交付记录',
          side_effect: false,
          execute: async (ctx) => ({ completed: true, prev: ctx.outputs.human_gate }),
        },
      ],
    });
  }

  public registerWorkflow(def: WorkflowDefinition): void {
    if (!def.name.trim() || !Array.isArray(def.steps) || def.steps.length === 0) {
      throw new Error('工作流定义必须包含名称和至少一个步骤');
    }
    this.definitions.set(def.name, def);
  }

  public listDefinitions(): Array<{ name: string; description: string; steps: Array<{ id: string; name: string; side_effect: boolean; requires_confirmation: boolean }> }> {
    return Array.from(this.definitions.values()).map((d) => ({
      name: d.name,
      description: d.description,
      steps: d.steps.map((s) => ({
        id: s.id,
        name: s.name,
        side_effect: Boolean(s.side_effect),
        requires_confirmation: Boolean(s.requires_confirmation),
      })),
    }));
  }

  public listRuns(cardId?: string): WorkflowRun[] {
    const rows = cardId
      ? (this.wbDb.db
          .prepare('SELECT * FROM workflow_runs WHERE card_id = ? ORDER BY created_at DESC LIMIT 50')
          .all(cardId) as Array<Record<string, unknown>>)
      : (this.wbDb.db
          .prepare('SELECT * FROM workflow_runs ORDER BY created_at DESC LIMIT 50')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.hydrateRun(r));
  }

  public getRun(runId: string): WorkflowRun | null {
    const row = this.wbDb.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(runId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.hydrateRun(row) : null;
  }

  public async startRun(input: {
    workflowName: string;
    cardId?: string | null;
    input?: Record<string, unknown>;
  }): Promise<WorkflowRun> {
    const def = this.definitions.get(input.workflowName);
    if (!def) throw new Error(`未注册的工作流：${input.workflowName}`);

    const runId = `wfr-${crypto.randomBytes(5).toString('hex')}`;
    const now = nowUtcIso();

    this.wbDb.transaction(() => {
      this.wbDb.db
        .prepare(
          `INSERT INTO workflow_runs (id, workflow_name, card_id, status, current_step_id, input_json, created_at, updated_at)
           VALUES (?, ?, ?, 'pending', ?, ?, ?, ?)`
        )
        .run(runId, def.name, input.cardId ?? null, def.steps[0].id, JSON.stringify(input.input ?? {}), now, now);

      const insertStep = this.wbDb.db.prepare(
        `INSERT INTO workflow_step_checkpoints (
          run_id, step_id, step_name, status, attempt_count, side_effect, requires_confirmation,
          idempotency_key, updated_at
        ) VALUES (?, ?, ?, 'pending', 0, ?, ?, ?, ?)`
      );
      for (const step of def.steps) {
        insertStep.run(
          runId,
          step.id,
          step.name,
          step.side_effect ? 1 : 0,
          step.requires_confirmation ? 1 : 0,
          `${runId}:${step.id}`,
          now
        );
      }
    });

    return this.resumeRun(runId);
  }

  /**
   * Resume a workflow run from the first non-completed step.
   * Completed steps (especially side-effect steps) are strictly skipped using persisted checkpoints!
   */
  public reconcileStaleRunningRuns(): void {
    const now = nowUtcIso();
    this.wbDb.transaction(() => {
      // Pure / non-side-effect steps interrupted by crash can safely be marked failed for automatic retry.
      this.wbDb.db
        .prepare(
          `UPDATE workflow_step_checkpoints
           SET status = 'failed', error = COALESCE(error, '服务重启中断，可安全恢复'), updated_at = ?
           WHERE status = 'running' AND side_effect = 0`
        )
        .run(now);
      // P0 Fix (Round 3): Side-effect steps interrupted mid-execution have UNCERTAIN outcome
      // (the external side effect may have already completed before crash). NEVER auto-replay them!
      // Move them to waiting_confirmation and clear confirmed_at so a human must explicitly verify.
      this.wbDb.db
        .prepare(
          `UPDATE workflow_step_checkpoints
           SET status = 'waiting_confirmation', confirmed_at = NULL, confirmed_by = NULL,
               error = '副作用步骤在写入完成记录前中断，可能已执行，禁止自动重放；请人工核实后明确确认重试或跳过',
               updated_at = ?
           WHERE status = 'running' AND side_effect = 1`
        )
        .run(now);
      this.wbDb.db
        .prepare(
          `UPDATE workflow_runs
           SET status = CASE
             WHEN EXISTS (
               SELECT 1 FROM workflow_step_checkpoints c
               WHERE c.run_id = workflow_runs.id AND c.status = 'waiting_confirmation'
             ) THEN 'waiting_confirmation'
             ELSE 'failed'
           END,
           error = COALESCE(error, '服务重启中断'),
           updated_at = ?
           WHERE status = 'running'`
        )
        .run(now);
    });
  }

  public resumeRun(runId: string): Promise<WorkflowRun> {
    return this.withRunLock(runId, () => this.resumeRunUnlocked(runId));
  }

  private async resumeRunUnlocked(runId: string): Promise<WorkflowRun> {
    const run = this.getRun(runId);
    if (!run) throw new Error(`工作流运行实例不存在：${runId}`);
    if (run.status === 'completed' || run.status === 'canceled') return run;

    const def = this.definitions.get(run.workflow_name);
    if (!def) throw new Error(`工作流定义未注册：${run.workflow_name}`);

    const stepMap = new Map(run.steps.map((s) => [s.step_id, s]));
    const outputs: Record<string, unknown> = {};
    for (const st of run.steps) {
      if (st.status === 'completed') {
        outputs[st.step_id] = st.output;
      }
    }

    this.updateRunRow(runId, { status: 'running', error: null });

    for (const stepDef of def.steps) {
      const checkpoint = stepMap.get(stepDef.id)!;

      // NEVER replay already-completed steps (guarantees side-effect idempotency across retries/restarts!)
      if (checkpoint.status === 'completed') {
        outputs[stepDef.id] = checkpoint.output;
        continue;
      }

      if (checkpoint.status === 'rejected') {
        this.updateRunRow(runId, { status: 'canceled', current_step_id: stepDef.id, finished_at: nowUtcIso() });
        return this.getRun(runId)!;
      }

      // Human confirmation gate: pause until user explicitly confirms this step
      if (stepDef.requires_confirmation && !checkpoint.confirmed_at) {
        this.updateStepRow(runId, stepDef.id, { status: 'waiting_confirmation' });
        this.updateRunRow(runId, { status: 'waiting_confirmation', current_step_id: stepDef.id });
        return this.getRun(runId)!;
      }

      const maxAttempts = Math.max(1, (stepDef.max_retries ?? 0) + 1);
      let attempt = checkpoint.attempt_count;
      let succeeded = false;
      let lastError: string | null = null;
      let currentStatus = checkpoint.status;

      // P0 Fix (Round 3): If a step is still 'running' while we hold the per-run lock,
      // it was orphaned by a crash/restart before checkpoint commit.
      // - If side_effect === true: NEVER auto-replay! Pause in waiting_confirmation for human verification.
      // - If side_effect === false: safely reconcile to 'failed' and retry immediately.
      if (currentStatus === 'running') {
        if (stepDef.side_effect || checkpoint.side_effect) {
          const msg = '副作用步骤在写入完成记录前中断，可能已产生副作用，已阻止自动重放；请人工核实后确认是否重试或标记已完成';
          this.updateStepRow(runId, stepDef.id, {
            status: 'waiting_confirmation',
            confirmed_at: null,
            confirmed_by: null,
            error: msg,
          });
          this.updateRunRow(runId, {
            status: 'waiting_confirmation',
            current_step_id: stepDef.id,
            error: msg,
          });
          return this.getRun(runId)!;
        }
        this.updateStepRow(runId, stepDef.id, {
          status: 'failed',
          error: '上次执行因进程中断未完成，正在恢复执行',
        });
        currentStatus = 'failed';
      }

      // If this step was paused in waiting_confirmation after an interrupted side-effect crash,
      // do not execute until explicitly confirmed by a human.
      if (currentStatus === 'waiting_confirmation' && !checkpoint.confirmed_at) {
        this.updateRunRow(runId, { status: 'waiting_confirmation', current_step_id: stepDef.id });
        return this.getRun(runId)!;
      }

      const startedFromFailed = currentStatus === 'failed';
      const isConfirmedRetry =
        currentStatus === 'waiting_confirmation' && Boolean(checkpoint.confirmed_at) && attempt >= maxAttempts;
      let confirmedAttemptUsed = false;

      while (attempt < maxAttempts || startedFromFailed || (isConfirmedRetry && !confirmedAttemptUsed)) {
        confirmedAttemptUsed = true;
        // Atomic SQLite claim: prevents concurrent execution of the same step across callers/processes!
        const claimed = this.wbDb.transaction(() => {
          const res = this.wbDb.db
            .prepare(
              `UPDATE workflow_step_checkpoints SET
                status = 'running', attempt_count = attempt_count + 1, error = NULL, updated_at = ?
               WHERE run_id = ? AND step_id = ? AND status IN ('pending', 'failed', 'waiting_confirmation')`
            )
            .run(nowUtcIso(), runId, stepDef.id);
          return Number(res.changes) === 1;
        });

        if (!claimed) {
          // Step was already claimed or completed by another concurrent runner; reload output if completed
          const latestStep = this.getRun(runId)?.steps.find((s) => s.step_id === stepDef.id);
          if (latestStep?.status === 'completed') {
            outputs[stepDef.id] = latestStep.output;
            succeeded = true;
            break;
          }
          return this.getRun(runId)!;
        }

        attempt++;
        this.updateRunRow(runId, { status: 'running', current_step_id: stepDef.id });
        try {
          const result = await stepDef.execute({
            runId,
            cardId: run.card_id,
            input: run.input,
            outputs: { ...outputs },
            idempotencyKey: checkpoint.idempotency_key,
          });
          outputs[stepDef.id] = result;
          this.updateStepRow(runId, stepDef.id, {
            status: 'completed',
            attempt_count: attempt,
            output_json: JSON.stringify(result ?? null),
            error: null,
          });
          succeeded = true;
          break;
        } catch (err) {
          lastError = err instanceof Error ? err.message : String(err);
          this.updateStepRow(runId, stepDef.id, {
            status: 'failed',
            attempt_count: attempt,
            error: lastError,
          });
          // If this was an explicit retry of a previously failed or confirmed-interrupted step, only do 1 retry per resume call
          if (startedFromFailed || isConfirmedRetry || attempt >= maxAttempts) {
            break;
          }
          currentStatus = 'failed';
        }
      }

      if (!succeeded) {
        this.updateRunRow(runId, {
          status: 'failed',
          current_step_id: stepDef.id,
          error: lastError ?? `步骤 ${stepDef.name} 执行失败`,
        });
        return this.getRun(runId)!;
      }
    }

    this.updateRunRow(runId, {
      status: 'completed',
      current_step_id: null,
      error: null,
      finished_at: nowUtcIso(),
    });
    return this.getRun(runId)!;
  }

  public confirmStep(
    runId: string,
    stepId: string,
    opts: { approved: boolean; confirmedBy?: string }
  ): Promise<WorkflowRun> {
    return this.withRunLock(runId, async () => {
      const run = this.getRun(runId);
      if (!run) throw new Error(`工作流运行实例不存在：${runId}`);
      const step = run.steps.find((s) => s.step_id === stepId);
      if (!step) throw new Error(`步骤不存在：${stepId}`);
      if (step.status === 'completed') {
        // Idempotent: already completed, do not replay side effects
        return run;
      }
      if (step.status !== 'waiting_confirmation') {
        throw new Error(`步骤 ${stepId} 当前不处于等待人工确认状态（当前：${step.status}）`);
      }

      const now = nowUtcIso();
      if (!opts.approved) {
        this.updateStepRow(runId, stepId, {
          status: 'rejected',
          confirmed_by: opts.confirmedBy ?? '我',
          confirmed_at: now,
        });
        this.updateRunRow(runId, { status: 'canceled', current_step_id: stepId, finished_at: now });
        return this.getRun(runId)!;
      }

      this.updateStepRow(runId, stepId, {
        confirmed_by: opts.confirmedBy ?? '我',
        confirmed_at: now,
      });
      return this.resumeRunUnlocked(runId);
    });
  }

  private updateRunRow(
    runId: string,
    patch: { status?: WorkflowRun['status']; current_step_id?: string | null; error?: string | null; finished_at?: string | null }
  ): void {
    const existing = this.wbDb.db.prepare('SELECT * FROM workflow_runs WHERE id = ?').get(runId) as Record<string, unknown>;
    if (!existing) return;
    this.wbDb.db
      .prepare(
        `UPDATE workflow_runs SET status = ?, current_step_id = ?, error = ?, finished_at = ?, updated_at = ? WHERE id = ?`
      )
      .run(
        String(patch.status ?? existing.status),
        patch.current_step_id !== undefined ? patch.current_step_id : (existing.current_step_id ? String(existing.current_step_id) : null),
        patch.error !== undefined ? patch.error : (existing.error ? String(existing.error) : null),
        patch.finished_at !== undefined ? patch.finished_at : (existing.finished_at ? String(existing.finished_at) : null),
        nowUtcIso(),
        runId
      );
  }

  private updateStepRow(
    runId: string,
    stepId: string,
    patch: {
      status?: WorkflowStepCheckpoint['status'];
      attempt_count?: number;
      output_json?: string | null;
      error?: string | null;
      confirmed_by?: string | null;
      confirmed_at?: string | null;
    }
  ): void {
    const existing = this.wbDb.db
      .prepare('SELECT * FROM workflow_step_checkpoints WHERE run_id = ? AND step_id = ?')
      .get(runId, stepId) as Record<string, unknown>;
    if (!existing) return;
    this.wbDb.db
      .prepare(
        `UPDATE workflow_step_checkpoints SET
          status = ?, attempt_count = ?, output_json = ?, error = ?,
          confirmed_by = ?, confirmed_at = ?, updated_at = ?
         WHERE run_id = ? AND step_id = ?`
      )
      .run(
        String(patch.status ?? existing.status),
        patch.attempt_count !== undefined ? patch.attempt_count : Number(existing.attempt_count ?? 0),
        patch.output_json !== undefined ? patch.output_json : (existing.output_json ? String(existing.output_json) : null),
        patch.error !== undefined ? patch.error : (existing.error ? String(existing.error) : null),
        patch.confirmed_by !== undefined ? patch.confirmed_by : (existing.confirmed_by ? String(existing.confirmed_by) : null),
        patch.confirmed_at !== undefined ? patch.confirmed_at : (existing.confirmed_at ? String(existing.confirmed_at) : null),
        nowUtcIso(),
        runId,
        stepId
      );
  }

  private hydrateRun(row: Record<string, unknown>): WorkflowRun {
    const stepRows = this.wbDb.db
      .prepare('SELECT * FROM workflow_step_checkpoints WHERE run_id = ? ORDER BY rowid ASC')
      .all(String(row.id)) as Array<Record<string, unknown>>;

    return {
      id: String(row.id),
      workflow_name: String(row.workflow_name),
      card_id: row.card_id ? String(row.card_id) : null,
      status: row.status as WorkflowRun['status'],
      current_step_id: row.current_step_id ? String(row.current_step_id) : null,
      input: JSON.parse(String(row.input_json ?? '{}')),
      steps: stepRows.map((s) => ({
        step_id: String(s.step_id),
        step_name: String(s.step_name),
        status: s.status as WorkflowStepCheckpoint['status'],
        attempt_count: Number(s.attempt_count ?? 0),
        side_effect: Boolean(s.side_effect),
        requires_confirmation: Boolean(s.requires_confirmation),
        idempotency_key: String(s.idempotency_key),
        output: s.output_json ? JSON.parse(String(s.output_json)) : null,
        error: s.error ? String(s.error) : null,
        confirmed_by: s.confirmed_by ? String(s.confirmed_by) : null,
        confirmed_at: s.confirmed_at ? String(s.confirmed_at) : null,
        updated_at: String(s.updated_at),
      })),
      error: row.error ? String(row.error) : null,
      created_at: String(row.created_at),
      updated_at: String(row.updated_at),
      finished_at: row.finished_at ? String(row.finished_at) : null,
    };
  }
}
