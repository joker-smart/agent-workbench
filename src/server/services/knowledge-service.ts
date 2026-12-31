import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { assertPathInsideAllowedRoots, WorkbenchConfig } from '../config.js';
import { WorkbenchDatabase } from '../db/database.js';
import type { KnowledgeDraft, SourceRef } from '../../shared/types.js';
import { nowUtcIso } from '../../shared/time.js';
import { CardService } from './card-service.js';
import { redactSensitivePatterns } from './redaction.js';

/**
 * Feature 13: Extract structured project knowledge drafts from completed tasks
 * with sources, decisions, evidence, and open issues.
 * Strictly requires explicit user confirmation before publishing.
 */
export class KnowledgeService {
  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly cardService: CardService,
    private readonly config: WorkbenchConfig
  ) {}

  public listDrafts(filters?: { cardId?: string; status?: KnowledgeDraft['status'] }): KnowledgeDraft[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filters?.cardId) {
      clauses.push('card_id = ?');
      params.push(filters.cardId);
    }
    if (filters?.status) {
      clauses.push('status = ?');
      params.push(filters.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.wbDb.db
      .prepare(`SELECT * FROM knowledge_drafts ${where} ORDER BY updated_at DESC LIMIT 100`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToDraft);
  }

  public getDraft(draftId: string): KnowledgeDraft | null {
    const row = this.wbDb.db.prepare('SELECT * FROM knowledge_drafts WHERE id = ?').get(draftId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToDraft(row) : null;
  }

  public extractDraftFromCard(cardId: string, opts?: { allowIncomplete?: boolean }): KnowledgeDraft {
    const card = this.cardService.getCard(cardId);
    if (!card) throw new Error(`卡片不存在：${cardId}`);
    if (!opts?.allowIncomplete && card.status !== 'done') {
      throw new Error(`仅支持从已完成（done）的任务提取知识草稿（当前状态：${card.status}）`);
    }

    const events = this.cardService.getEvents(card.id);
    const sources: SourceRef[] = [...card.source_refs];
    const decisions: string[] = [];
    const evidence: string[] = [];
    const openIssues: string[] = [];

    for (const ev of events) {
      if (ev.event_type === 'comment_added') {
        const body = String((ev.new_value as { body?: unknown } | null)?.body ?? '').trim();
        if (!body) continue;
        const safeBody = redactKnowledgeText(body);
        if (/(?:决定|方案|确认采用|结论|decision|agreed)/i.test(safeBody)) {
          decisions.push(safeBody.slice(0, 300));
        }
        if (/(?:测试通过|验证|sha|approve|evidence|覆盖|已审|修复)/i.test(safeBody)) {
          evidence.push(safeBody.slice(0, 300));
        }
        if (/(?:todo|遗留|后续|待跟进|风险|未覆盖|open issue|follow[- ]?up)/i.test(safeBody)) {
          openIssues.push(safeBody.slice(0, 300));
        }
      } else if (ev.event_type === 'session_finished' && ev.new_value && typeof ev.new_value === 'object') {
        const val = ev.new_value as Record<string, unknown>;
        const summary = typeof val.summary === 'string' ? redactKnowledgeText(val.summary) : '';
        const tests = typeof val.test_results === 'string' ? redactKnowledgeText(val.test_results) : '';
        const files = Array.isArray(val.files_changed) ? val.files_changed.map(String) : [];
        const line = [summary, tests ? `测试：${tests}` : '', files.length ? `变更文件：${files.join(', ')}` : '']
          .filter(Boolean)
          .join(' | ');
        if (line) evidence.push(line);
      } else if (ev.event_type === 'completed' && ev.reason) {
        decisions.push(`完成验收：${redactKnowledgeText(ev.reason)}`);
      }
    }

    // Deduplicate extracted entries
    const uniqueDecisions = Array.from(new Set(decisions));
    const uniqueEvidence = Array.from(new Set(evidence));
    const uniqueOpenIssues = Array.from(new Set(openIssues));

    if (uniqueDecisions.length === 0 && card.summary) {
      uniqueDecisions.push(redactKnowledgeText(card.summary));
    }

    const title = `知识沉淀：${redactKnowledgeText(card.title)}`;
    const markdownBody = [
      `# ${title}`,
      '',
      `- 任务卡片：\`${card.id}\`（状态：${card.status}）`,
      card.repository_refs.length > 0 ? `- 关联仓库：${card.repository_refs.join(', ')}` : '',
      '',
      '## 来源（Sources）',
      ...(sources.length > 0
        ? sources.map((s) => `- [${s.source_system}] ${s.label}${s.url ? ` (${s.url})` : ''}`)
        : ['- 无外部来源链接']),
      '',
      '## 关键决策（Decisions）',
      ...(uniqueDecisions.length > 0 ? uniqueDecisions.map((d) => `- ${d}`) : ['- 暂无显式记录']),
      '',
      '## 验证与证据（Evidence）',
      ...(uniqueEvidence.length > 0 ? uniqueEvidence.map((e) => `- ${e}`) : ['- 暂无显式验证记录']),
      '',
      '## 遗留与待跟进（Open Issues）',
      ...(uniqueOpenIssues.length > 0 ? uniqueOpenIssues.map((o) => `- ${o}`) : ['- 无遗留问题']),
      '',
    ]
      .filter((line) => line !== undefined)
      .join('\n');

    const id = `kdraft-${crypto.randomBytes(5).toString('hex')}`;
    const now = nowUtcIso();
    this.wbDb.db
      .prepare(
        `INSERT INTO knowledge_drafts (
          id, card_id, project_id, title, status, sources_json, decisions_json,
          evidence_json, open_issues_json, markdown_body, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        card.id,
        card.project_id,
        title,
        JSON.stringify(sources),
        JSON.stringify(uniqueDecisions),
        JSON.stringify(uniqueEvidence),
        JSON.stringify(uniqueOpenIssues),
        markdownBody,
        now,
        now
      );

    return this.getDraft(id)!;
  }

  /**
   * Require explicit user confirmation (`confirm: true`) before publishing.
   * Idempotent: already published drafts are returned without re-writing.
   */
  public confirmAndPublishDraft(
    draftId: string,
    opts: {
      confirm: boolean;
      confirmedBy?: string;
      editedMarkdown?: string;
      targetPath?: string;
      overwrite?: boolean;
    }
  ): { draft: KnowledgeDraft; alreadyPublished: boolean } {
    if (opts.confirm !== true) {
      throw new Error('发布知识草稿必须经过用户明确确认（confirm: true）');
    }
    const existing = this.getDraft(draftId);
    if (!existing) throw new Error(`知识草稿不存在：${draftId}`);
    if (existing.status === 'published') {
      return { draft: existing, alreadyPublished: true };
    }
    if (existing.status === 'dismissed') {
      throw new Error('该知识草稿已废弃，无法发布');
    }

    const finalMarkdown = redactKnowledgeText(opts.editedMarkdown ?? existing.markdown_body);
    let publishedPath: string | null = null;
    const targetPathTrimmed = opts.targetPath?.trim();
    if (targetPathTrimmed) {
      publishedPath = assertPathInsideAllowedRoots(targetPathTrimmed, this.config.allowedRoots);
    }

    const now = nowUtcIso();
    // Atomically claim the draft in SQLite first to prevent concurrent double-publish races
    const claimed = this.wbDb.transaction(() => {
      const current = this.getDraft(draftId);
      if (!current) throw new Error(`知识草稿不存在：${draftId}`);
      if (current.status === 'published') return { alreadyPublished: true, draft: current };
      if (current.status === 'dismissed') throw new Error('该知识草稿已废弃，无法发布');
      const res = this.wbDb.db
        .prepare(
          `UPDATE knowledge_drafts SET
            status = 'published', markdown_body = ?, confirmed_by = ?, published_at = ?,
            published_path = ?, updated_at = ?
           WHERE id = ? AND status = 'draft'`
        )
        .run(finalMarkdown, opts.confirmedBy ?? '我', now, publishedPath, now, draftId);
      if (Number(res.changes) === 0) {
        const latest = this.getDraft(draftId);
        if (latest?.status === 'published') return { alreadyPublished: true, draft: latest };
        throw new Error('知识草稿状态已变更，发布中止');
      }
      return { alreadyPublished: false, draft: this.getDraft(draftId)! };
    });

    if (claimed.alreadyPublished) {
      return { draft: claimed.draft, alreadyPublished: true };
    }

    if (publishedPath) {
      try {
        fs.mkdirSync(path.dirname(publishedPath), { recursive: true });
        if (opts.overwrite === true) {
          const tmpFile = `${publishedPath}.tmp-${process.pid}-${Date.now()}`;
          fs.writeFileSync(tmpFile, finalMarkdown, 'utf8');
          fs.renameSync(tmpFile, publishedPath);
        } else {
          fs.writeFileSync(publishedPath, finalMarkdown, { encoding: 'utf8', flag: 'wx' });
        }
      } catch (err) {
        // Roll back draft status if file write fails (e.g., EEXIST)
        this.wbDb.db
          .prepare(
            `UPDATE knowledge_drafts SET
              status = 'draft', confirmed_by = NULL, published_at = NULL,
              published_path = NULL, updated_at = ?
             WHERE id = ? AND status = 'published'`
          )
          .run(nowUtcIso(), draftId);
        if ((err as NodeJS.ErrnoException)?.code === 'EEXIST') {
          throw new Error(`目标文件已存在，为防止覆盖已有文档已中止发布（如需覆盖请明确确认 overwrite）：${publishedPath}`);
        }
        throw err;
      }
    }

    return { draft: this.getDraft(draftId)!, alreadyPublished: false };
  }

  public dismissDraft(draftId: string): KnowledgeDraft {
    const existing = this.getDraft(draftId);
    if (!existing) throw new Error(`知识草稿不存在：${draftId}`);
    if (existing.status === 'published') {
      throw new Error('已发布的知识草稿无法废弃');
    }
    this.wbDb.db
      .prepare("UPDATE knowledge_drafts SET status = 'dismissed', updated_at = ? WHERE id = ?")
      .run(nowUtcIso(), draftId);
    return this.getDraft(draftId)!;
  }
}

function redactKnowledgeText(raw: string): string {
  return redactSensitivePatterns(raw);
}

function rowToDraft(r: Record<string, unknown>): KnowledgeDraft {
  return {
    id: String(r.id),
    card_id: String(r.card_id),
    project_id: r.project_id ? String(r.project_id) : null,
    title: String(r.title),
    status: r.status as KnowledgeDraft['status'],
    sources: JSON.parse(String(r.sources_json ?? '[]')),
    decisions: JSON.parse(String(r.decisions_json ?? '[]')),
    evidence: JSON.parse(String(r.evidence_json ?? '[]')),
    open_issues: JSON.parse(String(r.open_issues_json ?? '[]')),
    markdown_body: String(r.markdown_body ?? ''),
    confirmed_by: r.confirmed_by ? String(r.confirmed_by) : null,
    published_at: r.published_at ? String(r.published_at) : null,
    published_path: r.published_path ? String(r.published_path) : null,
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
  };
}
