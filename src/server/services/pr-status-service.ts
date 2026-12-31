import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { WorkbenchDatabase } from '../db/database.js';
import type { PrStatusSnapshot } from '../../shared/types.js';
import { nowUtcIso } from '../../shared/time.js';
import { CardService } from './card-service.js';

export interface RawGithubPrStatus {
  head_sha: string | null;
  base_sha: string | null;
  state: 'OPEN' | 'CLOSED' | 'MERGED' | string;
  mergeable?: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN' | string;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  reviews?: Array<{
    state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | string;
    author: string;
    commit_oid?: string | null;
  }>;
  checks?: Array<{
    name: string;
    status: 'completed' | 'in_progress' | 'queued' | 'pending' | string;
    conclusion?: 'success' | 'failure' | 'neutral' | 'cancelled' | 'timed_out' | 'skipped' | string | null;
    head_sha?: string | null;
  }>;
  deployments?: Array<{
    environment: string;
    state: 'success' | 'in_progress' | 'queued' | 'pending' | 'failure' | 'error' | string;
    sha?: string | null;
    created_at?: string | null;
    updated_at?: string | null;
  }> | null;
  deployments_error?: string | null;
}

const PR_URL_REGEX = /https?:\/\/[^\s<>|)]+(?:\/pull\/\d+|\/-\/merge_requests\/\d+)/i;

/**
 * Feature 11: Track GitHub PR, CI and review status against card and current commit.
 * Strictly distinguishes:
 *  1. checks_status (CI on current head_sha)
 *  2. approval_status (code review approval on current head_sha)
 *  3. merge_status (unmerged / mergeable / conflicting / merged)
 *  4. deployment_status (not_deployed / in_progress / deployed / failed)
 */
export class PrStatusService {
  private syncTimer: NodeJS.Timeout | null = null;
  private syncInFlight = false;

  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly cardService: CardService
  ) {}

  public startAutoSync(intervalMs = 5 * 60_000): void {
    if (this.syncTimer) return;
    this.syncTimer = setInterval(() => {
      void this.syncAllOpenCardPrStatuses().catch(() => {
        // best-effort background PR sync; never crash server
      });
    }, Math.max(30_000, intervalMs));
    this.syncTimer.unref();
  }

  public stopAutoSync(): void {
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
  }

  /**
   * P1 #6: Automatically track PR, CI, review, merge, and deployment status for all active cards with PR links.
   */
  public async syncAllOpenCardPrStatuses(opts?: {
    customFetcher?: (prUrl: string) => Promise<RawGithubPrStatus>;
  }): Promise<{ synced: number; failed: number; snapshots: PrStatusSnapshot[] }> {
    if (this.syncInFlight) return { synced: 0, failed: 0, snapshots: [] };
    this.syncInFlight = true;
    const snapshots: PrStatusSnapshot[] = [];
    let failed = 0;
    try {
      const activeCards = this.cardService.listCards({
        status: ['planned', 'in_progress', 'pending_review', 'blocked'],
      });
      for (const card of activeCards) {
        const prUrls = Array.from(
          new Set(
            card.source_refs
              .map((s) => (s.url && PR_URL_REGEX.test(s.url) ? s.url.trim() : null))
              .filter((u): u is string => Boolean(u))
          )
        );
        for (const prUrl of prUrls) {
          try {
            const snap = await this.syncCardPrStatus(card.id, {
              prUrl,
              customFetcher: opts?.customFetcher,
            });
            snapshots.push(snap);
          } catch {
            failed++;
          }
        }
      }
      return { synced: snapshots.length, failed, snapshots };
    } finally {
      this.syncInFlight = false;
    }
  }

  public listCardPrStatuses(cardId: string): PrStatusSnapshot[] {
    const rows = this.wbDb.db
      .prepare('SELECT * FROM pr_status_snapshots WHERE card_id = ? ORDER BY updated_at DESC')
      .all(cardId) as Array<Record<string, unknown>>;
    return rows.map(rowToPrStatus);
  }

  public async syncCardPrStatus(
    cardId: string,
    opts?: {
      prUrl?: string;
      cwd?: string;
      customFetcher?: (prUrl: string) => Promise<RawGithubPrStatus>;
    }
  ): Promise<PrStatusSnapshot> {
    const card = this.cardService.getCard(cardId);
    if (!card) throw new Error(`卡片不存在：${cardId}`);

    const rawPrUrl =
      opts?.prUrl?.trim() ||
      card.source_refs.find((s) => s.url && PR_URL_REGEX.test(s.url))?.url ||
      null;
    if (!rawPrUrl) {
      throw new Error('当前卡片未关联有效的 PR 链接');
    }
    const prUrl = validateSafePrUrl(rawPrUrl);

    const raw = opts?.customFetcher
      ? await opts.customFetcher(prUrl)
      : await fetchGithubPrStatusViaGh(prUrl, opts?.cwd ?? process.cwd());

    const cardReviewedSha = this.findLatestCardReviewedSha(card.id, prUrl);
    const evaluated = evaluatePrStatusAgainstCommit(raw, cardReviewedSha);
    const now = nowUtcIso();
    const id = `prst-${crypto.randomBytes(4).toString('hex')}`;

    this.wbDb.db
      .prepare(
        `INSERT INTO pr_status_snapshots (
          id, card_id, pr_url, head_sha, base_sha, pr_state,
          checks_status, checks_summary, approval_status, approved_sha, approvers_json,
          merge_status, merged_at, merge_commit_sha,
          deployment_status, deployment_env, deployed_sha,
          card_reviewed_sha, commit_matches_review, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(card_id, pr_url) DO UPDATE SET
          head_sha = excluded.head_sha,
          base_sha = excluded.base_sha,
          pr_state = excluded.pr_state,
          checks_status = excluded.checks_status,
          checks_summary = excluded.checks_summary,
          approval_status = excluded.approval_status,
          approved_sha = excluded.approved_sha,
          approvers_json = excluded.approvers_json,
          merge_status = excluded.merge_status,
          merged_at = excluded.merged_at,
          merge_commit_sha = excluded.merge_commit_sha,
          deployment_status = excluded.deployment_status,
          deployment_env = excluded.deployment_env,
          deployed_sha = excluded.deployed_sha,
          card_reviewed_sha = excluded.card_reviewed_sha,
          commit_matches_review = excluded.commit_matches_review,
          updated_at = excluded.updated_at`
      )
      .run(
        id,
        card.id,
        prUrl,
        evaluated.head_sha,
        evaluated.base_sha,
        evaluated.pr_state,
        evaluated.checks_status,
        evaluated.checks_summary,
        evaluated.approval_status,
        evaluated.approved_sha,
        JSON.stringify(evaluated.approvers),
        evaluated.merge_status,
        evaluated.merged_at,
        evaluated.merge_commit_sha,
        evaluated.deployment_status,
        evaluated.deployment_env,
        evaluated.deployed_sha,
        evaluated.card_reviewed_sha,
        evaluated.commit_matches_review ? 1 : 0,
        now
      );

    const row = this.wbDb.db
      .prepare('SELECT * FROM pr_status_snapshots WHERE card_id = ? AND pr_url = ?')
      .get(card.id, prUrl) as Record<string, unknown>;
    return rowToPrStatus(row);
  }

  private findLatestCardReviewedSha(cardId: string, prUrl: string): string | null {
    const rows = this.wbDb.db
      .prepare(
        `SELECT related_object_json FROM card_events
         WHERE card_id = ? AND source = 'slack_pr_review' AND related_object_json IS NOT NULL
         ORDER BY sequence DESC LIMIT 10`
      )
      .all(cardId) as Array<{ related_object_json: string }>;
    for (const r of rows) {
      try {
        const obj = JSON.parse(r.related_object_json) as Record<string, unknown>;
        if (obj.pr_url === prUrl && typeof obj.head_sha === 'string' && obj.head_sha.trim()) {
          return obj.head_sha.trim();
        }
      } catch {
        // ignore
      }
    }
    return null;
  }
}

export function evaluatePrStatusAgainstCommit(
  raw: RawGithubPrStatus,
  cardReviewedSha: string | null
): Omit<PrStatusSnapshot, 'id' | 'card_id' | 'pr_url' | 'updated_at'> {
  const headSha = raw.head_sha?.trim() || null;
  const baseSha = raw.base_sha?.trim() || null;
  const stateUpper = String(raw.state ?? '').toUpperCase();
  const prState: PrStatusSnapshot['pr_state'] =
    stateUpper === 'MERGED'
      ? 'merged'
      : stateUpper === 'CLOSED'
        ? 'closed'
        : stateUpper === 'OPEN'
          ? 'open'
          : 'unknown';

  // 1. Checks (strictly filtered to current head_sha when check provides head_sha)
  const relevantChecks = (raw.checks ?? []).filter((c) => !c.head_sha || !headSha || c.head_sha === headSha);
  let checksStatus: PrStatusSnapshot['checks_status'] = 'unknown';
  let checksSummary = '暂无 CI 检查记录';
  if (relevantChecks.length > 0) {
    const failed = relevantChecks.filter((c) =>
      ['failure', 'timed_out', 'cancelled', 'action_required', 'error', 'startup_failure'].includes(
        String(c.conclusion ?? '').toLowerCase()
      )
    );
    const pending = relevantChecks.filter(
      (c) => String(c.status ?? '').toLowerCase() !== 'completed'
    );
    const passed = relevantChecks.filter((c) =>
      ['success', 'neutral', 'skipped'].includes(String(c.conclusion ?? '').toLowerCase())
    );
    if (failed.length > 0) {
      checksStatus = 'failing';
      checksSummary = `${failed.length}/${relevantChecks.length} 项失败（${failed.map((c) => c.name).slice(0, 3).join(', ')}）`;
    } else if (pending.length > 0) {
      checksStatus = 'pending';
      checksSummary = `${pending.length}/${relevantChecks.length} 项运行中`;
    } else if (passed.length === relevantChecks.length) {
      checksStatus = 'passing';
      checksSummary = `全部 ${passed.length} 项检查通过`;
    }
  }

  // 2. Review approval (strictly checked against current head_sha; missing commit_oid or stale approvals do NOT approve current commit!)
  const reviews = raw.reviews ?? [];
  const latestByAuthor = new Map<string, { state: string; commit_oid: string | null }>();
  for (const rev of reviews) {
    if (!rev.author) continue;
    const st = String(rev.state ?? '').toUpperCase();
    if (st === 'APPROVED' || st === 'CHANGES_REQUESTED') {
      latestByAuthor.set(rev.author, { state: st, commit_oid: rev.commit_oid?.trim() || null });
    }
  }
  const changesRequested = Array.from(latestByAuthor.values()).some((r) => r.state === 'CHANGES_REQUESTED');
  // P1 Fix (Round 4): Without a known current headSha, we CANNOT verify whether any approval covers HEAD.
  const currentApprovals = headSha
    ? Array.from(latestByAuthor.entries()).filter(
        ([, r]) => r.state === 'APPROVED' && Boolean(r.commit_oid) && r.commit_oid === headSha
      )
    : [];
  let approvalStatus: PrStatusSnapshot['approval_status'] = headSha ? 'pending' : 'unknown';
  let approvedSha: string | null = null;
  const approvers: string[] = [];
  if (changesRequested) {
    approvalStatus = 'changes_requested';
  } else if (currentApprovals.length > 0) {
    approvalStatus = 'approved';
    approvedSha = headSha;
    approvers.push(...currentApprovals.map(([author]) => author));
  }

  // 3. Merge status (distinct from approval & checks)
  const mergeableUpper = String(raw.mergeable ?? '').toUpperCase();
  const mergeStatus: PrStatusSnapshot['merge_status'] =
    prState === 'merged' || Boolean(raw.merged_at)
      ? 'merged'
      : mergeableUpper === 'CONFLICTING'
        ? 'conflicting'
        : mergeableUpper === 'MERGEABLE'
          ? 'mergeable'
          : prState === 'open'
            ? 'unmerged'
            : 'unknown';

  // 4. Deployment status (distinct from merge!)
  // P1 Fix (Round 3): If deployments query failed (deployments_error or deployments === null/undefined),
  // report 'unknown' instead of falsely claiming 'not_deployed'!
  const deploymentsUnavailable = Boolean(raw.deployments_error) || !Array.isArray(raw.deployments);
  const deployments = Array.isArray(raw.deployments) ? raw.deployments : [];
  let deploymentStatus: PrStatusSnapshot['deployment_status'] = deploymentsUnavailable ? 'unknown' : 'not_deployed';
  let deploymentEnv: string | null = null;
  let deployedSha: string | null = null;
  if (!deploymentsUnavailable && deployments.length > 0) {
    const hasTimestamps = deployments.some((d) => Boolean(d.updated_at || d.created_at));
    const orderedDeps = hasTimestamps
      ? [...deployments].sort((a, b) =>
          String(b.updated_at ?? b.created_at ?? '').localeCompare(String(a.updated_at ?? a.created_at ?? ''))
        )
      : deployments;
    const latestDep = orderedDeps[0];
    deploymentEnv = latestDep.environment || null;
    deployedSha = latestDep.sha || null;
    const depState = String(latestDep.state ?? '').toLowerCase();
    if (depState === 'success') deploymentStatus = 'deployed';
    else if (depState === 'in_progress' || depState === 'queued' || depState === 'pending') deploymentStatus = 'in_progress';
    else if (depState === 'failure' || depState === 'error') deploymentStatus = 'failed';
    else deploymentStatus = 'unknown';
  }

  const commitMatchesReview = Boolean(headSha && cardReviewedSha && headSha === cardReviewedSha);

  return {
    head_sha: headSha,
    base_sha: baseSha,
    pr_state: prState,
    checks_status: checksStatus,
    checks_summary: checksSummary,
    approval_status: approvalStatus,
    approved_sha: approvedSha,
    approvers,
    merge_status: mergeStatus,
    merged_at: raw.merged_at ?? null,
    merge_commit_sha: raw.merge_commit_sha ?? null,
    deployment_status: deploymentStatus,
    deployment_env: deploymentEnv,
    deployed_sha: deployedSha,
    card_reviewed_sha: cardReviewedSha,
    commit_matches_review: commitMatchesReview,
  };
}

function execFileAsync(cmd: string, args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: 20_000, maxBuffer: 2 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        reject(new Error((stderr || err.message || String(err)).trim()));
        return;
      }
      resolve(stdout);
    });
  });
}

const SAFE_REPO_SEGMENT_REGEX = /^[a-zA-Z0-9._-]+$/;

export function validateSafePrUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\s\r\n\0]/.test(trimmed)) {
    throw new Error('非法的 PR 链接格式');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('非法的 PR 链接：无法解析为有效 URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('非法的 PR 链接协议：仅允许 http/https');
  }
  if (!PR_URL_REGEX.test(trimmed)) {
    throw new Error('非法的 PR 链接：仅支持有效的 GitHub/GitLab Pull Request 或 Merge Request 链接');
  }
  return trimmed;
}

export function parseGithubOwnerRepo(prUrl: string): { owner: string; repo: string; number: string } | null {
  try {
    const parsed = new URL(prUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.hostname.toLowerCase() !== 'github.com') return null;
    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length < 4 || segments[2].toLowerCase() !== 'pull' || !/^\d+$/.test(segments[3])) {
      return null;
    }
    const [owner, repo, , num] = segments;
    if (
      !SAFE_REPO_SEGMENT_REGEX.test(owner) ||
      !SAFE_REPO_SEGMENT_REGEX.test(repo) ||
      owner === '.' ||
      owner === '..' ||
      repo === '.' ||
      repo === '..'
    ) {
      return null;
    }
    return { owner, repo, number: num };
  } catch {
    return null;
  }
}

async function fetchGithubPrStatusViaGh(prUrl: string, cwd: string): Promise<RawGithubPrStatus> {
  if (process.env.VITEST || process.env.NODE_ENV === 'test') {
    throw new Error('测试模式下请提供 customFetcher');
  }
  const safePrUrl = validateSafePrUrl(prUrl);
  const rawJson = await execFileAsync(
    'gh',
    [
      'pr',
      'view',
      '--json',
      'state,headRefOid,baseRefOid,mergeable,mergedAt,mergeCommit,reviews,statusCheckRollup',
      '--',
      safePrUrl,
    ],
    cwd
  );
  const parsed = JSON.parse(rawJson) as {
    state?: string;
    headRefOid?: string;
    baseRefOid?: string;
    mergeable?: string;
    mergedAt?: string | null;
    mergeCommit?: { oid?: string } | null;
    reviews?: Array<{ state?: string; author?: { login?: string }; commit?: { oid?: string } }>;
    statusCheckRollup?: Array<{ name?: string; context?: string; status?: string; conclusion?: string; state?: string }>;
  };

  // P1 #6 & Round 3 Fix: Fetch real GitHub Deployments & latest status; mark deployments_error on failure so status is 'unknown'
  let deployments: NonNullable<RawGithubPrStatus['deployments']> | null = [];
  let deploymentsError: string | null = null;
  const ghRepo = parseGithubOwnerRepo(safePrUrl);
  const deploySha = parsed.mergeCommit?.oid || parsed.headRefOid;
  if (ghRepo && deploySha) {
    const { owner, repo } = ghRepo;
    try {
      const depsRaw = await execFileAsync(
        'gh',
        ['api', `repos/${owner}/${repo}/deployments?sha=${encodeURIComponent(deploySha)}&per_page=5`],
        cwd
      );
      const depList = JSON.parse(depsRaw) as Array<{
        id?: number;
        environment?: string;
        sha?: string;
        created_at?: string;
        updated_at?: string;
      }>;
      if (Array.isArray(depList)) {
        for (const dep of depList.slice(0, 3)) {
          if (!dep?.id) continue;
          let latestState = 'unknown';
          let latestUpdatedAt = dep.updated_at ?? dep.created_at ?? null;
          try {
            const stRaw = await execFileAsync(
              'gh',
              ['api', `repos/${owner}/${repo}/deployments/${dep.id}/statuses?per_page=1`],
              cwd
            );
            const stList = JSON.parse(stRaw) as Array<{ state?: string; updated_at?: string; created_at?: string }>;
            if (Array.isArray(stList) && stList[0]?.state) {
              latestState = stList[0].state;
              latestUpdatedAt = stList[0].updated_at ?? stList[0].created_at ?? latestUpdatedAt;
            }
          } catch {
            latestState = 'unknown';
          }
          deployments.push({
            environment: dep.environment || 'default',
            state: latestState,
            sha: dep.sha || deploySha,
            created_at: dep.created_at ?? null,
            updated_at: latestUpdatedAt,
          });
        }
      }
    } catch (err) {
      deployments = null;
      deploymentsError = (err as Error).message || 'deployments_query_failed';
    }
  } else {
    deployments = null;
    deploymentsError = 'missing_repo_or_sha_for_deployments';
  }

  return {
    head_sha: parsed.headRefOid ?? null,
    base_sha: parsed.baseRefOid ?? null,
    state: parsed.state ?? 'UNKNOWN',
    mergeable: parsed.mergeable ?? 'UNKNOWN',
    merged_at: parsed.mergedAt ?? null,
    merge_commit_sha: parsed.mergeCommit?.oid ?? null,
    reviews: (parsed.reviews ?? []).map((r) => ({
      state: r.state ?? 'COMMENTED',
      author: r.author?.login ?? 'unknown',
      commit_oid: r.commit?.oid ?? null,
    })),
    checks: (parsed.statusCheckRollup ?? []).map((c) => {
      const stateLower = c.state ? c.state.toLowerCase() : null;
      const isPendingStatusContext = !c.status && (stateLower === 'pending' || stateLower === 'expected');
      return {
        name: c.name ?? c.context ?? 'check',
        status: c.status
          ? c.status.toLowerCase()
          : isPendingStatusContext
            ? 'pending'
            : stateLower
              ? 'completed'
              : 'pending',
        conclusion: c.conclusion
          ? c.conclusion.toLowerCase()
          : isPendingStatusContext
            ? null
            : stateLower,
        head_sha: parsed.headRefOid ?? null,
      };
    }),
    deployments,
    deployments_error: deploymentsError,
  };
}

function rowToPrStatus(r: Record<string, unknown>): PrStatusSnapshot {
  return {
    id: String(r.id),
    card_id: String(r.card_id),
    pr_url: String(r.pr_url),
    head_sha: r.head_sha ? String(r.head_sha) : null,
    base_sha: r.base_sha ? String(r.base_sha) : null,
    pr_state: r.pr_state as PrStatusSnapshot['pr_state'],
    checks_status: r.checks_status as PrStatusSnapshot['checks_status'],
    checks_summary: String(r.checks_summary ?? ''),
    approval_status: r.approval_status as PrStatusSnapshot['approval_status'],
    approved_sha: r.approved_sha ? String(r.approved_sha) : null,
    approvers: JSON.parse(String(r.approvers_json ?? '[]')),
    merge_status: r.merge_status as PrStatusSnapshot['merge_status'],
    merged_at: r.merged_at ? String(r.merged_at) : null,
    merge_commit_sha: r.merge_commit_sha ? String(r.merge_commit_sha) : null,
    deployment_status: r.deployment_status as PrStatusSnapshot['deployment_status'],
    deployment_env: r.deployment_env ? String(r.deployment_env) : null,
    deployed_sha: r.deployed_sha ? String(r.deployed_sha) : null,
    card_reviewed_sha: r.card_reviewed_sha ? String(r.card_reviewed_sha) : null,
    commit_matches_review: Boolean(r.commit_matches_review),
    updated_at: String(r.updated_at),
  };
}
