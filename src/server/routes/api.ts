import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express, { Request, Response, Router } from 'express';
import multer from 'multer';
import { assertPathInsideAllowedRoots, PathSecurityError, WorkbenchConfig } from '../config.js';
import { WorkbenchDatabase } from '../db/database.js';
import { BackupService } from '../db/backup.js';
import { BoardService } from '../services/board-service.js';
import { CardService, VersionConflictError } from '../services/card-service.js';
import { CodexAppServerProvider } from '../services/codex-provider.js';
import { KnowledgeService } from '../services/knowledge-service.js';
import { PrStatusService } from '../services/pr-status-service.js';
import { ContextRefreshRequired, SessionService } from '../services/session-service.js';
import { SlackService } from '../services/slack-service.js';
import { UsageService, UsageServiceError } from '../services/usage-service.js';
import { WebhookService } from '../services/webhook-service.js';
import { WorkflowService } from '../services/workflow-service.js';
import { WorktreeService } from '../services/worktree-service.js';
import { nowUtcIso } from '../../shared/time.js';
import type { CoreStatus, Priority } from '../../shared/types.js';

const ALLOWED_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const IMAGE_MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};
const IMAGE_EXT_TO_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};
const ALLOWED_DOC_EXTS = new Set(['.pdf', '.docx', '.xlsx', '.csv', '.txt', '.md', '.json', '.png', '.jpg', '.jpeg', '.webp', '.gif']);

export interface WorkbenchServices {
  config: WorkbenchConfig;
  wbDb: WorkbenchDatabase;
  backupService: BackupService;
  boardService: BoardService;
  cardService: CardService;
  worktreeService: WorktreeService;
  codexProvider: CodexAppServerProvider;
  sessionService: SessionService;
  slackService: SlackService;
  usageService: UsageService;
  webhookService: WebhookService;
  prStatusService: PrStatusService;
  workflowService: WorkflowService;
  knowledgeService: KnowledgeService;
}

function requireStrictBoolean(value: unknown, fieldName: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`参数 ${fieldName} 必须为布尔值（true/false），禁止传入字符串或其他类型`);
  }
  return value;
}

function optionalStrictBoolean(value: unknown, fieldName: string, defaultValue = false): boolean {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'boolean') {
    throw new Error(`参数 ${fieldName} 必须为布尔值（true/false），禁止传入字符串或其他类型`);
  }
  return value;
}

export function createApiRouter(svc: WorkbenchServices): Router {
  const router = express.Router();

  // LAN access key guard if LAN mode is explicitly enabled (Sec 11, fail-closed)
  // Signed webhook endpoints (/webhooks/:source) authenticate via dedicated HMAC-SHA256 + replay protection
  // rather than requiring the full-admin WORKBENCH_LAN_KEY.
  router.use((req, res, next) => {
    if (svc.config.allowLan && !req.path.startsWith('/webhooks/')) {
      if (!svc.config.lanAccessKey) {
        res.status(503).json({ error: '已启用局域网模式但未配置 WORKBENCH_LAN_KEY，已拒绝访问' });
        return;
      }
      const provided = req.header('x-workbench-key') ?? (req.path === '/events/stream' && typeof req.query.key === 'string' ? req.query.key : '');
      const expectedBuf = Buffer.from(svc.config.lanAccessKey, 'utf8');
      const providedBuf = Buffer.from(provided, 'utf8');
      if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
        res.status(401).json({ error: '局域网访问需要有效的访问密钥' });
        return;
      }
    }
    next();
  });

  // --- SSE Realtime Event Stream ---
  const SSE_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
  const sseClients = new Set<Response>();
  const dropSseClient = (client: Response) => {
    sseClients.delete(client);
    try {
      if (!client.destroyed) client.destroy();
    } catch {
      // ignore
    }
  };
  const broadcast = (event: string, data: unknown) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of Array.from(sseClients)) {
      if (client.writableEnded || client.destroyed || client.writableLength > SSE_MAX_BUFFERED_BYTES) {
        dropSseClient(client);
        continue;
      }
      try {
        client.write(payload);
      } catch {
        dropSseClient(client);
      }
    }
  };

  const sseKeepaliveTimer = setInterval(() => {
    for (const client of Array.from(sseClients)) {
      if (client.writableEnded || client.destroyed || client.writableLength > SSE_MAX_BUFFERED_BYTES) {
        dropSseClient(client);
        continue;
      }
      try {
        client.write(': keepalive\n\n');
      } catch {
        dropSseClient(client);
      }
    }
  }, 25_000);
  sseKeepaliveTimer.unref();
  (router as Router & { dispose?: () => void }).dispose = () => {
    clearInterval(sseKeepaliveTimer);
    for (const client of Array.from(sseClients)) {
      dropSseClient(client);
    }
  };

  svc.sessionService.on('session_event', (evt) => broadcast('session_event', evt));
  svc.sessionService.on('session_event_updated', (evt) => broadcast('session_event_updated', evt));
  svc.sessionService.on('session_updated', (sess) => broadcast('session_updated', sess));
  svc.sessionService.on('session_stream', (chunk) => broadcast('session_stream', chunk));
  svc.cardService.on('card_updated', (card) => broadcast('card_updated', card));

  router.get('/events/stream', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();
    try {
      res.write(`event: connected\ndata: ${JSON.stringify({ ts: nowUtcIso() })}\n\n`);
    } catch {
      return;
    }
    sseClients.add(res);
    const cleanup = () => {
      sseClients.delete(res);
    };
    req.on('close', cleanup);
    res.on('close', cleanup);
    res.on('finish', cleanup);
    res.on('error', cleanup);
  });

  // --- Projects ---
  router.get('/projects', (req, res) => {
    res.json({ projects: svc.boardService.listProjects(req.query.includeArchived === 'true') });
  });

  router.post('/projects', (req, res) => {
    try {
      const project = svc.boardService.createProject(req.body);
      res.status(201).json({ project });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.patch('/projects/:id', (req, res) => {
    try {
      const project = svc.boardService.updateProject(req.params.id, req.body);
      res.json({ project });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete('/projects/:id', (req, res) => {
    try {
      const reason = String(req.body?.reason ?? '用户手动软删除');
      svc.boardService.softDeleteProject(req.params.id, reason);
      res.json({ ok: true });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Boards & Board Settings ---
  router.get('/boards', (req, res) => {
    const projectId = req.query.projectId ? String(req.query.projectId) : undefined;
    res.json({ boards: svc.boardService.listBoards(projectId) });
  });

  router.post('/boards', (req, res) => {
    try {
      const board = svc.boardService.createBoard(req.body);
      res.status(201).json({ board });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.patch('/boards/:id/settings', (req, res) => {
    try {
      const board = svc.boardService.updateBoardSettings(req.params.id, req.body);
      broadcast('board_updated', board);
      res.json({ board });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Cards ---
  router.get('/cards', (req, res) => {
    const statusParam = req.query.status ? String(req.query.status) : undefined;
    const cards = svc.cardService.listCards({
      boardId: req.query.boardId ? String(req.query.boardId) : undefined,
      projectId: req.query.projectId ? String(req.query.projectId) : undefined,
      status: statusParam ? (statusParam.split(',') as CoreStatus[]) : undefined,
      priority: req.query.priority ? (String(req.query.priority) as Priority) : undefined,
      archiveScope: (req.query.archiveScope as 'active' | 'archived' | 'all') ?? 'active',
      search: req.query.search ? String(req.query.search) : undefined,
      label: req.query.label ? String(req.query.label) : undefined,
      sourceSystem: req.query.sourceSystem ? String(req.query.sourceSystem) : undefined,
      repository: req.query.repository ? String(req.query.repository) : undefined,
      agentStatus: req.query.agentStatus ? String(req.query.agentStatus) : undefined,
      sortMode: (req.query.sortMode as 'default' | 'updated_desc' | 'resumed_desc') ?? 'default',
    });
    res.json({ cards });
  });

  router.post('/cards', (req, res) => {
    try {
      const result = svc.cardService.createCard({
        ...req.body,
        idempotency_key: req.header('idempotency-key') ?? req.body?.idempotency_key,
      });
      res.status(result.deduplicated ? 200 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/cards/:id', (req, res) => {
    const card = svc.cardService.getCard(req.params.id);
    if (!card) {
      res.status(404).json({ error: '卡片不存在' });
      return;
    }
    const events = svc.cardService.getEvents(card.id);
    const sessions = svc.sessionService.listSessions({ cardId: card.id });
    const authorizations = svc.sessionService.listAuthorizations(card.id);
    const attachmentRows = svc.wbDb.db
      .prepare('SELECT * FROM attachments WHERE card_id = ? ORDER BY created_at DESC')
      .all(card.id) as Array<Record<string, unknown>>;
    const attachments = attachmentRows.map((a) => ({ ...a, is_image: Boolean(a.is_image) }));

    res.json({ card, events, sessions, authorizations, attachments });
  });

  router.patch('/cards/:id', (req, res) => {
    try {
      const card = svc.cardService.updateCard(req.params.id, {
        ...req.body,
        idempotency_key: req.header('idempotency-key') ?? req.body?.idempotency_key,
      });
      res.json({ card });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/transition', (req, res) => {
    try {
      const explicitUserAction = optionalStrictBoolean(req.body?.explicit_user_action, 'explicit_user_action', true);
      if (req.body?.reason !== undefined && req.body?.reason !== null && typeof req.body.reason !== 'string') {
        res.status(400).json({ error: 'reason 必须为字符串或 null' });
        return;
      }
      const result = svc.cardService.transitionStatus(req.params.id, req.body.target_status, {
        actor_type: 'user',
        actor_name: typeof req.body?.actor_name === 'string' && req.body.actor_name.trim() ? req.body.actor_name : '我',
        source: typeof req.body?.source === 'string' ? req.body.source : 'web_ui',
        reason: req.body?.reason ?? null,
        expected_version: req.body?.expected_version,
        explicit_user_action: explicitUserAction,
        completion_evidence: req.body?.completion_evidence ?? null,
        idempotency_key: req.header('idempotency-key') ?? req.body?.idempotency_key,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/comments', (req, res) => {
    try {
      const result = svc.cardService.addComment(req.params.id, String(req.body.body ?? ''), {
        actor_type: req.body.actor_type ?? 'user',
        actor_name: req.body.actor_name ?? '我',
        source: req.body.source ?? 'web_ui',
        idempotency_key: req.header('idempotency-key') ?? req.body?.idempotency_key,
      });
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/sources', (req, res) => {
    try {
      const sourceSystem = typeof req.body?.source_system === 'string' ? req.body.source_system.trim() : '';
      const label = typeof req.body?.label === 'string' ? req.body.label.trim() : '';
      if (!sourceSystem || !['slack', 'notion', 'github', 'gitlab', 'jira', 'linear', 'manual', 'web', 'cli', 'other'].includes(sourceSystem)) {
        res.status(400).json({ error: '缺少或非法的 source_system' });
        return;
      }
      if (!label) {
        res.status(400).json({ error: '缺少必填字段 label' });
        return;
      }
      const card = svc.cardService.addSourceRef(req.params.id, {
        ...req.body,
        source_system: sourceSystem,
        label,
      });
      res.status(201).json({ card });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/archive', (req, res) => {
    try {
      const archive = optionalStrictBoolean(req.body?.archive, 'archive', true);
      const card = svc.cardService.archiveCard(req.params.id, archive);
      res.json({ card });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/pr-review', async (req, res) => {
    try {
      const result = await svc.slackService.triggerCardPrReview(req.params.id);
      broadcast('card_updated', result.card);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Feature 11: PR, CI, Review, Merge & Deployment Status ---
  router.get('/cards/:id/pr-status', (req, res) => {
    try {
      const statuses = svc.prStatusService.listCardPrStatuses(req.params.id);
      res.json({ statuses });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/pr-status/sync', async (req, res) => {
    try {
      const status = await svc.prStatusService.syncCardPrStatus(req.params.id, {
        prUrl: typeof req.body?.pr_url === 'string' ? req.body.pr_url : undefined,
      });
      res.json({ status });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Feature 12: Resumable Code-Defined Workflows ---
  router.get('/workflows', (req, res) => {
    try {
      res.json({
        definitions: svc.workflowService.listDefinitions(),
        runs: svc.workflowService.listRuns(req.query.cardId ? String(req.query.cardId) : undefined),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/workflows/runs', async (req, res) => {
    try {
      const run = await svc.workflowService.startRun({
        workflowName: String(req.body?.workflow_name ?? ''),
        cardId: typeof req.body?.card_id === 'string' ? req.body.card_id : null,
        input: req.body?.input && typeof req.body.input === 'object' ? req.body.input : {},
      });
      res.status(201).json({ run });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/workflows/runs/:id', (req, res) => {
    const run = svc.workflowService.getRun(req.params.id);
    if (!run) {
      res.status(404).json({ error: '工作流运行实例不存在' });
      return;
    }
    res.json({ run });
  });

  router.post('/workflows/runs/:id/confirm', async (req, res) => {
    try {
      const approved = requireStrictBoolean(req.body?.approved, 'approved');
      const run = await svc.workflowService.confirmStep(req.params.id, String(req.body?.step_id ?? ''), {
        approved,
        confirmedBy: typeof req.body?.confirmed_by === 'string' ? req.body.confirmed_by : '我',
      });
      res.json({ run });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/workflows/runs/:id/resume', async (req, res) => {
    try {
      const run = await svc.workflowService.resumeRun(req.params.id);
      res.json({ run });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Feature 13: Project Knowledge Drafts ---
  router.get('/knowledge/drafts', (req, res) => {
    try {
      const drafts = svc.knowledgeService.listDrafts({
        cardId: req.query.cardId ? String(req.query.cardId) : undefined,
        status: req.query.status ? (String(req.query.status) as never) : undefined,
      });
      res.json({ drafts });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/knowledge-draft', (req, res) => {
    try {
      const allowIncomplete = optionalStrictBoolean(req.body?.allow_incomplete, 'allow_incomplete', false);
      const draft = svc.knowledgeService.extractDraftFromCard(req.params.id, {
        allowIncomplete,
      });
      res.status(201).json({ draft });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/knowledge/drafts/:id/publish', (req, res) => {
    try {
      const confirm = requireStrictBoolean(req.body?.confirm, 'confirm');
      const overwrite = optionalStrictBoolean(req.body?.overwrite, 'overwrite', false);
      const result = svc.knowledgeService.confirmAndPublishDraft(req.params.id, {
        confirm,
        confirmedBy: typeof req.body?.confirmed_by === 'string' ? req.body.confirmed_by : '我',
        editedMarkdown: typeof req.body?.markdown_body === 'string' ? req.body.markdown_body : undefined,
        targetPath: typeof req.body?.target_path === 'string' ? req.body.target_path : undefined,
        overwrite,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/knowledge/drafts/:id/dismiss', (req, res) => {
    try {
      const draft = svc.knowledgeService.dismissDraft(req.params.id);
      res.json({ draft });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete('/cards/:id', (req, res) => {
    try {
      svc.cardService.softDeleteCard(req.params.id, String(req.body?.reason ?? '用户手动软删除'));
      res.json({ ok: true });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/cards/:id/events', (req, res) => {
    const events = svc.cardService.getEvents(
      req.params.id,
      req.query.eventType ? (String(req.query.eventType) as never) : undefined
    );
    res.json({ events });
  });

  // --- Attachments (Sec 23: 50MB/file, 200MB/turn) ---
  fs.mkdirSync(svc.config.attachmentsDir, { recursive: true });
  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => {
        fs.mkdirSync(svc.config.attachmentsDir, { recursive: true });
        cb(null, svc.config.attachmentsDir);
      },
      filename: (_req, file, cb) => {
        const rawExt = path.extname(file.originalname || '').toLowerCase();
        const safeExt = ALLOWED_DOC_EXTS.has(rawExt) ? rawExt : IMAGE_MIME_TO_EXT[file.mimetype] ?? '';
        cb(null, `${crypto.randomBytes(12).toString('hex')}${safeExt}`);
      },
    }),
    limits: { fileSize: svc.config.maxAttachmentBytes },
  });

  router.post('/cards/:id/attachments', upload.single('file'), (req, res) => {
    try {
      const card = svc.cardService.getCard(String(req.params.id));
      if (!card) {
        if (req.file) fs.unlinkSync(req.file.path);
        res.status(404).json({ error: '卡片不存在' });
        return;
      }
      if (!req.file) {
        res.status(400).json({ error: '未上传文件' });
        return;
      }

      const ext = path.extname(req.file.originalname).toLowerCase();
      if (!ALLOWED_DOC_EXTS.has(ext) && !ALLOWED_IMAGE_MIMES.has(req.file.mimetype)) {
        fs.unlinkSync(req.file.path);
        res.status(400).json({ error: `不支持的附件类型：${req.file.originalname}` });
        return;
      }

      const turnId = req.body?.turn_id ? String(req.body.turn_id) : null;
      if (turnId) {
        const turnTotal = svc.wbDb.db
          .prepare('SELECT COALESCE(SUM(size_bytes), 0) as total FROM attachments WHERE turn_id = ?')
          .get(turnId) as { total: number };
        if ((turnTotal?.total ?? 0) + req.file.size > svc.config.maxTurnAttachmentsBytes) {
          fs.unlinkSync(req.file.path);
          res.status(413).json({ error: '单轮对话附件总大小超过 200MB 限制' });
          return;
        }
      }

      const id = `att-${crypto.randomBytes(5).toString('hex')}`;
      const resolvedMime = ALLOWED_IMAGE_MIMES.has(req.file.mimetype)
        ? req.file.mimetype
        : IMAGE_EXT_TO_MIME[ext] ?? req.file.mimetype;
      const isImage = ALLOWED_IMAGE_MIMES.has(resolvedMime);
      const now = nowUtcIso();
      const sessionId =
        typeof req.body?.session_id === 'string' && req.body.session_id.trim()
          ? req.body.session_id.trim()
          : null;

      svc.wbDb.transaction(() => {
        svc.wbDb.db
          .prepare(
            `INSERT INTO attachments (id, card_id, session_id, turn_id, file_name, mime_type, size_bytes, is_image, storage_path, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            id,
            card.id,
            sessionId,
            turnId,
            req.file!.originalname,
            resolvedMime,
            req.file!.size,
            isImage ? 1 : 0,
            req.file!.path,
            now
          );
        svc.wbDb.db
          .prepare('UPDATE cards SET attachment_count = attachment_count + 1, updated_at = ? WHERE id = ?')
          .run(now, card.id);
      });

      res.status(201).json({
        attachment: {
          id,
          card_id: card.id,
          session_id: sessionId,
          turn_id: turnId,
          file_name: req.file.originalname,
          mime_type: resolvedMime,
          size_bytes: req.file.size,
          is_image: isImage,
          storage_path: req.file.path,
          created_at: now,
        },
      });
    } catch (err) {
      if (req.file && fs.existsSync(req.file.path)) {
        try {
          fs.unlinkSync(req.file.path);
        } catch {
          // ignore cleanup failure
        }
      }
      handleError(res, err);
    }
  });

  router.get('/attachments/:id/content', (req, res) => {
    try {
      const row = svc.wbDb.db.prepare('SELECT * FROM attachments WHERE id = ?').get(req.params.id) as
        | { id: string; file_name: string; mime_type: string; is_image: number; storage_path: string }
        | undefined;
      if (!row) {
        res.status(404).json({ error: '附件不存在' });
        return;
      }
      const safePath = assertPathInsideAllowedRoots(row.storage_path, [svc.config.attachmentsDir]);
      if (!fs.existsSync(safePath)) {
        res.status(404).json({ error: '附件文件不存在' });
        return;
      }
      const isSafeInlineImage = row.is_image === 1 && ALLOWED_IMAGE_MIMES.has(row.mime_type);
      res.setHeader('Content-Type', isSafeInlineImage ? row.mime_type : 'application/octet-stream');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'private, max-age=3600');
      res.setHeader(
        'Content-Disposition',
        isSafeInlineImage
          ? 'inline'
          : `attachment; filename*=UTF-8''${encodeURIComponent(row.file_name || 'attachment')}`
      );
      res.sendFile(safePath, { dotfiles: 'allow' });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.delete('/attachments/:id', (req, res) => {
    try {
      const row = svc.wbDb.db.prepare('SELECT * FROM attachments WHERE id = ?').get(req.params.id) as
        | { id: string; card_id: string; storage_path: string }
        | undefined;
      if (!row) {
        res.status(404).json({ error: '附件不存在' });
        return;
      }
      const safePath = assertPathInsideAllowedRoots(row.storage_path, [svc.config.attachmentsDir]);
      const now = nowUtcIso();
      svc.wbDb.transaction(() => {
        svc.wbDb.db.prepare('DELETE FROM attachments WHERE id = ?').run(row.id);
        svc.wbDb.db
          .prepare('UPDATE cards SET attachment_count = MAX(0, attachment_count - 1), updated_at = ? WHERE id = ?')
          .run(now, row.card_id);
      });
      try {
        if (fs.existsSync(safePath)) fs.unlinkSync(safePath);
      } catch {
        // ignore missing file
      }
      res.json({ ok: true });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Agent Sessions & Codex App Server ---
  router.get('/codex/capabilities', async (req, res) => {
    try {
      if (req.query.refresh === 'true') {
        await svc.codexProvider.connectAndProbe();
      }
      res.json({
        capabilities: svc.codexProvider.getCapabilities(),
        resources: svc.sessionService.getSystemResources(),
      });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/sessions', (req, res) => {
    const sessions = svc.sessionService.listSessions({
      cardId: req.query.cardId ? String(req.query.cardId) : undefined,
      activeOnly: req.query.activeOnly === 'true',
    });
    res.json({ sessions, resources: svc.sessionService.getSystemResources() });
  });

  router.post('/cards/:id/sessions/start', async (req, res) => {
    try {
      if (req.body.create_new !== undefined && typeof req.body.create_new !== 'boolean') {
        res.status(400).json({ error: 'create_new 必须是布尔值' });
        return;
      }
      const allowedModes = new Set(['read_only', 'local_analysis', 'local_edit', 'external_write']);
      if (req.body.permission_mode !== undefined && !allowedModes.has(req.body.permission_mode)) {
        res.status(400).json({ error: `非法的 permission_mode：${String(req.body.permission_mode)}` });
        return;
      }
      const allowedApprovalModes = new Set(['ask', 'auto', 'full']);
      if (req.body.approval_mode !== undefined && !allowedApprovalModes.has(req.body.approval_mode)) {
        res.status(400).json({ error: `非法的 approval_mode：${String(req.body.approval_mode)}` });
        return;
      }
      if (
        req.body.repo_paths !== undefined &&
        (!Array.isArray(req.body.repo_paths) || !req.body.repo_paths.every((p: unknown) => typeof p === 'string'))
      ) {
        res.status(400).json({ error: 'repo_paths 必须为字符串数组' });
        return;
      }
      const skipWorktree = optionalStrictBoolean(req.body.skip_worktree, 'skip_worktree', false);
      const result = await svc.sessionService.startWorkSession({
        cardId: req.params.id,
        createNew: req.body.create_new,
        repoPath: typeof req.body.repo_path === 'string' ? req.body.repo_path : undefined,
        repoPaths: req.body.repo_paths,
        baseBranch: typeof req.body.base_branch === 'string' ? req.body.base_branch : undefined,
        permissionMode: req.body.permission_mode,
        approvalMode: req.body.approval_mode,
        modelId: req.body.model_id,
        reasoningEffort: req.body.reasoning_effort,
        confirmedScope: req.body.confirmed_scope,
        prohibitions: req.body.prohibitions,
        leaseOwner: req.body.lease_owner,
        skipWorktree,
        idempotencyKey: req.header('idempotency-key') ?? req.body?.idempotency_key,
      });
      res.status(result.reused ? 200 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/cards/:id/sessions/question', async (req, res) => {
    try {
      const kind = req.body.session_kind ?? 'question';
      if (kind !== 'question' && kind !== 'review' && kind !== 'verify') {
        res.status(400).json({ error: `子会话仅允许 question / review / verify，不允许：${String(kind)}` });
        return;
      }
      const session = await svc.sessionService.createQuestionSession({
        cardId: req.params.id,
        sessionKind: kind,
        parentSessionId: req.body.parent_session_id,
        modelId: req.body.model_id,
        reasoningEffort: req.body.reasoning_effort,
        repoPaths: Array.isArray(req.body.repo_paths) ? req.body.repo_paths : undefined,
      });
      res.status(201).json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/standalone', async (req, res) => {
    try {
      const allowedKinds = new Set(['standalone', 'review', 'question']);
      const kind = req.body.session_kind ?? 'standalone';
      if (!allowedKinds.has(kind)) {
        res.status(400).json({ error: `非法的独立会话类型：${String(kind)}` });
        return;
      }
      const session = await svc.sessionService.startStandaloneSession({
        title: typeof req.body.title === 'string' ? req.body.title : undefined,
        sessionKind: kind,
        cwd: typeof req.body.cwd === 'string' ? req.body.cwd : undefined,
        repoPaths: Array.isArray(req.body.repo_paths) ? req.body.repo_paths : undefined,
        modelId: typeof req.body.model_id === 'string' ? req.body.model_id : undefined,
        reasoningEffort: typeof req.body.reasoning_effort === 'string' ? req.body.reasoning_effort : undefined,
        permissionMode: req.body.permission_mode,
        approvalMode: req.body.approval_mode,
      });
      res.status(201).json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/convert-to-card', (req, res) => {
    try {
      const result = svc.sessionService.convertStandaloneToCard(req.params.id, {
        title: typeof req.body.title === 'string' ? req.body.title : undefined,
        description: typeof req.body.description === 'string' ? req.body.description : undefined,
        boardId: typeof req.body.board_id === 'string' ? req.body.board_id : undefined,
        projectId: typeof req.body.project_id === 'string' ? req.body.project_id : undefined,
        status: req.body.status,
        priority: req.body.priority,
        repoPaths: Array.isArray(req.body.repo_paths) ? req.body.repo_paths : undefined,
        leaseOwner: typeof req.body.lease_owner === 'string' ? req.body.lease_owner : undefined,
      });
      broadcast('card_updated', result.card);
      res.status(result.alreadyConverted ? 200 : 201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/worktrees/ensure', (req, res) => {
    try {
      const result = svc.sessionService.ensureEditWorktrees(req.params.id, {
        repoPaths: Array.isArray(req.body.repo_paths) ? req.body.repo_paths : undefined,
        baseBranch: typeof req.body.base_branch === 'string' ? req.body.base_branch : undefined,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/sessions/:id/worktrees/validate', (req, res) => {
    try {
      res.json(svc.sessionService.validateSessionWorktrees(req.params.id));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/worktrees/recover', (req, res) => {
    try {
      res.json(svc.sessionService.recoverSessionWorktrees(req.params.id));
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/sessions/:id/context', (req, res) => {
    try {
      const reqApproval =
        req.query.approvalMode === 'ask' || req.query.approvalMode === 'auto' || req.query.approvalMode === 'full'
          ? req.query.approvalMode
          : undefined;
      const context = svc.sessionService.inspectSessionContext(req.params.id, {
        requestedApprovalMode: reqApproval,
      });
      res.json({ context });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/sessions/:id/events', (req, res) => {
    const rawAfter = req.query.afterSequence;
    const afterSeq = rawAfter === undefined ? 0 : Number(rawAfter);
    if (!Number.isInteger(afterSeq) || afterSeq < 0) {
      res.status(400).json({ error: 'afterSequence 必须为非负整数' });
      return;
    }
    const events = svc.sessionService.getSessionEvents(req.params.id, afterSeq);
    res.json({ events });
  });

  router.get('/sessions/:id/live-stream', (req, res) => {
    res.json({ stream: svc.sessionService.getLiveStream(req.params.id) });
  });

  router.post('/sessions/:id/interrupt', async (req, res) => {
    try {
      const session = await svc.sessionService.interruptSession(req.params.id);
      res.json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/approval', (req, res) => {
    try {
      const decision = req.body?.decision;
      if (decision !== 'accept' && decision !== 'decline') {
        res.status(400).json({ error: 'decision 必须为 accept 或 decline' });
        return;
      }
      const reqId = req.body?.request_id;
      if (reqId === undefined || reqId === null || (typeof reqId !== 'string' && typeof reqId !== 'number') || String(reqId).trim() === '') {
        res.status(400).json({ error: '缺少必填字段 request_id' });
        return;
      }
      const session = svc.sessionService.respondToApproval(req.params.id, reqId, decision);
      res.json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/slack-reply-drafts/:eventId/confirm', async (req, res) => {
    try {
      const result = await svc.slackService.confirmSlackReplyDraft({
        sessionId: req.params.id,
        eventId: req.params.eventId,
        text: typeof req.body?.text === 'string' ? req.body.text : undefined,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/slack-reply-drafts/:eventId/dismiss', (req, res) => {
    try {
      const event = svc.slackService.dismissSlackReplyDraft({
        sessionId: req.params.id,
        eventId: req.params.eventId,
      });
      res.json({ event });
    } catch (err) {
      handleError(res, err);
    }
  });

  const FORBIDDEN_FILE_SEGMENTS = new Set(['.ssh', '.aws', '.gnupg', '.kube', 'Keychains', '.codex', '.git']);
  const FORBIDDEN_OPEN_EXTENSIONS = new Set([
    '.command', '.sh', '.bash', '.zsh', '.scpt', '.applescript', '.webloc', '.app',
    '.tool', '.terminal', '.action', '.inetloc',
    '.exe', '.bat', '.cmd', '.ps1', '.vbs', '.jar', '.dmg', '.pkg', '.msi', '.workflow',
  ]);
  const resolveSafeLocalFile = (rawPath: string): string => {
    const trimmed = rawPath.trim();
    if (!trimmed) {
      throw new Error('缺少文件路径');
    }
    const homeDir = path.resolve(os.homedir());
    const expanded = trimmed.startsWith('~/') ? path.join(homeDir, trimmed.slice(2)) : trimmed;
    const allowedRoots = svc.worktreeService.getAllowedRoots();
    const safePath = assertPathInsideAllowedRoots(expanded, allowedRoots);
    // Explicitly block accessing workbench internal database, backups, and secrets
    const realDbPath = fs.existsSync(svc.config.dbPath)
      ? fs.realpathSync(svc.config.dbPath)
      : path.resolve(svc.config.dbPath);
    const realBackupsDir = fs.existsSync(svc.config.backupsDir)
      ? fs.realpathSync(svc.config.backupsDir)
      : path.resolve(svc.config.backupsDir);
    if (
      safePath === realDbPath ||
      safePath === realBackupsDir ||
      safePath.startsWith(`${realBackupsDir}${path.sep}`)
    ) {
      throw new PathSecurityError('出于安全限制，不允许访问工作台内部数据库或备份目录中的文件');
    }
    const segments = safePath.split(path.sep);
    if (segments.some((seg) => FORBIDDEN_FILE_SEGMENTS.has(seg))) {
      throw new PathSecurityError('出于安全限制，不允许访问敏感目录中的文件');
    }
    const baseName = path.basename(safePath).toLowerCase();
    if (baseName.endsWith('.sqlite3') || baseName.endsWith('.sqlite3-wal') || baseName.endsWith('.sqlite3-shm') || baseName === '.env' || baseName.startsWith('.env.')) {
      throw new PathSecurityError('出于安全限制，不允许访问数据库或敏感配置文件');
    }
    if (!fs.existsSync(safePath)) {
      throw new Error(`文件不存在：${trimmed}`);
    }
    const stat = fs.statSync(safePath);
    if (!stat.isFile()) {
      throw new Error('目标路径不是普通文件');
    }
    return safePath;
  };

  router.get('/files/download', (req, res) => {
    try {
      const rawPath = typeof req.query.path === 'string' ? req.query.path : '';
      const safePath = resolveSafeLocalFile(rawPath);
      const fileName = path.basename(safePath);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(fileName)}`);
      res.sendFile(safePath, { dotfiles: 'allow' });
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.startsWith('文件不存在')) {
        res.status(404).json({ error: msg });
        return;
      }
      handleError(res, err);
    }
  });

  router.post('/files/open', (req, res) => {
    try {
      if (svc.config.allowLan) {
        res.status(403).json({ error: '局域网模式下禁用本地打开文件，请使用下载功能' });
        return;
      }
      const rawPath = typeof req.body?.path === 'string' ? req.body.path : '';
      const mode = req.body?.mode === 'reveal' ? 'reveal' : 'open';
      const safePath = resolveSafeLocalFile(rawPath);
      if (mode === 'open') {
        const ext = path.extname(safePath).toLowerCase();
        const isPosixExec = process.platform !== 'win32' && (fs.statSync(safePath).mode & 0o111) !== 0;
        if (FORBIDDEN_OPEN_EXTENSIONS.has(ext) || isPosixExec) {
          res.status(403).json({ error: '出于安全限制，不允许直接执行脚本或可执行文件，请使用 reveal 定位' });
          return;
        }
      }
      const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
      const args =
        process.platform === 'darwin'
          ? mode === 'reveal'
            ? ['-R', safePath]
            : [safePath]
          : process.platform === 'win32'
            ? mode === 'reveal'
              ? [`/select,${safePath}`]
              : [safePath]
            : [mode === 'reveal' ? path.dirname(safePath) : safePath];
      execFile(cmd, args, (err) => {
        if (err) {
          res.status(500).json({ error: `打开文件失败：${err.message}` });
          return;
        }
        res.json({ ok: true, path: safePath });
      });
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.startsWith('文件不存在')) {
        res.status(404).json({ error: msg });
        return;
      }
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/fork', async (req, res) => {
    try {
      const result = await svc.sessionService.forkSession(req.params.id, {
        eventId: typeof req.body?.event_id === 'string' ? req.body.event_id : undefined,
        approvalMode: req.body?.approval_mode,
        leaseOwner: req.body?.lease_owner,
      });
      const updatedCard = result.session.card_id ? svc.cardService.getCard(result.session.card_id) : null;
      if (updatedCard) broadcast('card_updated', updatedCard);
      res.status(201).json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/messages', async (req, res) => {
    try {
      if (
        req.body.approval_mode !== undefined &&
        req.body.approval_mode !== 'ask' &&
        req.body.approval_mode !== 'auto' &&
        req.body.approval_mode !== 'full'
      ) {
        res.status(400).json({ error: `非法的 approval_mode：${String(req.body.approval_mode)}` });
        return;
      }
      if (
        req.body.images !== undefined &&
        (!Array.isArray(req.body.images) || !req.body.images.every((x: unknown) => typeof x === 'string'))
      ) {
        res.status(400).json({ error: 'images 必须为字符串数组' });
        return;
      }
      if (
        req.body.skills !== undefined &&
        (!Array.isArray(req.body.skills) ||
          !req.body.skills.every(
            (s: unknown) =>
              Boolean(s) &&
              typeof s === 'object' &&
              typeof (s as Record<string, unknown>).name === 'string' &&
              typeof (s as Record<string, unknown>).path === 'string'
          ))
      ) {
        res.status(400).json({ error: 'skills 必须为包含 name 和 path 字符串的对象数组' });
        return;
      }
      if (
        req.body.attachments !== undefined &&
        (!Array.isArray(req.body.attachments) ||
          !req.body.attachments.every((a: unknown) => Boolean(a) && typeof a === 'object' && !Array.isArray(a)))
      ) {
        res.status(400).json({ error: 'attachments 必须为对象数组' });
        return;
      }
      const result = await svc.sessionService.sendMessage(req.params.id, {
        text: String(req.body.text ?? ''),
        modelId: req.body.model_id,
        reasoningEffort: req.body.reasoning_effort,
        approvalMode: req.body.approval_mode,
        skills: req.body.skills,
        images: req.body.images,
        attachments: req.body.attachments,
        leaseOwner: req.body.lease_owner,
        confirmIntent: optionalStrictBoolean(req.body.confirm_intent, 'confirm_intent', false),
        contextRevision: req.body.context_revision,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/report-complete', (req, res) => {
    try {
      const result = svc.sessionService.reportAgentCompletion(req.params.id, req.body);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/sessions/:id/recover', async (req, res) => {
    try {
      const session = await svc.sessionService.probeAndRecoverSession(req.params.id, req.body?.lease_owner);
      res.json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  const VALID_SESSION_CONTROL_ACTIONS = new Set([
    'pause', 'cancel', 'close', 'takeover_lease', 'pin', 'unpin', 'archive', 'unarchive', 'mark_read',
  ]);
  router.post('/sessions/:id/control', (req, res) => {
    try {
      const action = typeof req.body?.action === 'string' ? req.body.action : '';
      if (!VALID_SESSION_CONTROL_ACTIONS.has(action)) {
        res.status(400).json({ error: `非法的会话控制动作：${action || '(空)'}` });
        return;
      }
      const session = svc.sessionService.updateSessionControl(
        req.params.id,
        action as Parameters<typeof svc.sessionService.updateSessionControl>[1],
        {
          reason: req.body.reason,
          leaseOwner: req.body.lease_owner,
        }
      );
      res.json({ session });
    } catch (err) {
      handleError(res, err);
    }
  });

  const VALID_AUTH_CATEGORIES = new Set(['local_read', 'local_file_edit', 'local_command', 'external_write']);
  router.post('/cards/:id/authorizations', (req, res) => {
    try {
      const actionCategory = typeof req.body?.action_category === 'string' ? req.body.action_category : '';
      if (!VALID_AUTH_CATEGORIES.has(actionCategory)) {
        res.status(400).json({ error: `非法的授权类别：${actionCategory || '(空)'}` });
        return;
      }
      const networkAccess = optionalStrictBoolean(req.body?.network_access, 'network_access', false);
      let expiresInMinutes: number | undefined;
      if (req.body?.expires_in_minutes !== undefined) {
        const exp = Number(req.body.expires_in_minutes);
        if (!Number.isFinite(exp) || exp <= 0 || exp > 10080) {
          res.status(400).json({ error: 'expires_in_minutes 必须为 1 到 10080 之间的正数' });
          return;
        }
        expiresInMinutes = exp;
      }
      const auth = svc.sessionService.grantAuthorization({
        cardId: req.params.id,
        sessionId: req.body.session_id,
        worktreePath: req.body.worktree_path,
        targetPaths: Array.isArray(req.body.target_paths) ? req.body.target_paths : [],
        actionCategory: actionCategory as Parameters<typeof svc.sessionService.grantAuthorization>[0]['actionCategory'],
        commandPreview: req.body.command_preview,
        expectedSideEffects: req.body.expected_side_effects,
        networkAccess,
        expiresInMinutes,
      });
      res.status(201).json({ authorization: auth });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Worktrees ---
  router.get('/worktrees', (req, res) => {
    try {
      const repoPath = String(req.query.repoPath ?? process.cwd());
      const worktrees = svc.worktreeService.listWorktrees(repoPath);
      res.json({ worktrees });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/worktrees/remove', (req, res) => {
    try {
      const repoPath = typeof req.body?.repo_path === 'string' ? req.body.repo_path.trim() : '';
      const worktreePath = typeof req.body?.worktree_path === 'string' ? req.body.worktree_path.trim() : '';
      if (!repoPath || !worktreePath) {
        res.status(400).json({ error: '缺少必填参数 repo_path 或 worktree_path' });
        return;
      }
      const force = optionalStrictBoolean(req.body?.force, 'force', false);
      const result = svc.worktreeService.removeWorktree(repoPath, worktreePath, force);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Model Profiles (Separated Slack vs Codex) ---
  router.get('/model-profiles', (_req, res) => {
    res.json({ profiles: svc.boardService.listModelProfiles() });
  });

  // --- Repository Keyword Index ---
  router.get('/repo-index', (_req, res) => {
    res.json({ repos: svc.boardService.getRepoIndex() });
  });

  router.put('/repo-index', (req, res) => {
    try {
      const repos = svc.boardService.saveRepoIndex(req.body.repos ?? []);
      res.json({ repos });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/repo-index/match', (req, res) => {
    try {
      let text = String(req.body?.text ?? '');
      if (req.body?.card_id) {
        const card = svc.cardService.getCard(String(req.body.card_id));
        if (card) {
          text = [
            card.title,
            card.summary,
            card.description,
            card.labels.join(' '),
            card.source_refs.map((s) => `${s.label} ${s.url ?? ''}`).join(' '),
          ].join('\n');
        }
      }
      const matches = svc.boardService.matchReposByText(text);
      res.json({ matches });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/worktree-policy', (_req, res) => {
    res.json(svc.boardService.getWorktreePolicy());
  });

  router.patch('/worktree-policy', (req, res) => {
    try {
      if (typeof req.body?.require_worktree_on_edit !== 'boolean') {
        res.status(400).json({ error: 'require_worktree_on_edit 必须为布尔值' });
        return;
      }
      const policy = svc.boardService.updateWorktreePolicy({
        require_worktree_on_edit: req.body.require_worktree_on_edit,
      });
      res.json(policy);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.patch('/model-profiles/:id', (req, res) => {
    try {
      const profile = svc.boardService.updateModelProfile(req.params.id, req.body);
      res.json({ profile });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Slack Collector Plugin & Rules ---
  router.get('/slack/status', (_req, res) => {
    res.json(svc.slackService.getScanStatus());
  });

  router.patch('/slack/config', (req, res) => {
    try {
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        res.status(400).json({ error: 'Slack 配置参数必须为对象' });
        return;
      }
      const config = svc.slackService.updateScanConfig(body);
      res.json({ config });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/slack/rules', (_req, res) => {
    res.json({ rules: svc.slackService.listRemoteRules() });
  });

  router.post('/slack/rules', (req, res) => {
    try {
      const body = req.body ?? {};
      if (!body.scope_type || !body.scope_id || !body.scope_label) {
        res.status(400).json({ error: '缺少必需字段：scope_type、scope_id、scope_label' });
        return;
      }
      if (typeof body.allow_remote_api !== 'boolean') {
        res.status(400).json({ error: 'allow_remote_api 必须为布尔值' });
        return;
      }
      const rule = svc.slackService.upsertRemoteRule(body);
      res.status(201).json({ rule });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/slack/scan', async (req, res) => {
    try {
      const messages = req.body?.messages;
      if (messages !== undefined && !Array.isArray(messages)) {
        res.status(400).json({ error: 'messages 必须为数组' });
        return;
      }
      // If caller triggers scan with no explicit messages (e.g. "立即扫描 Slack" button),
      // run autonomous Slack MCP scan when Codex live provider is available.
      if (!messages || messages.length === 0) {
        const mode = req.body?.mode === 'backfill' ? 'backfill' : 'normal';
        const result = await svc.slackService.triggerLiveOrEmptyScan({
          trigger_type: req.body?.trigger_type ?? 'manual',
          mode,
          board_id: req.body?.board_id,
          project_id: req.body?.project_id,
        });
        res.json(result);
        return;
      }
      const result = await svc.slackService.ingestCollectorBatch({
        trigger_type: req.body?.trigger_type ?? 'manual',
        mode: req.body?.mode === 'backfill' ? 'backfill' : 'normal',
        messages,
        board_id: req.body?.board_id,
        project_id: req.body?.project_id,
      });
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Export & Backup/Restore ---
  router.get('/export', (req, res) => {
    const data = svc.cardService.exportData({
      cardId: req.query.cardId ? String(req.query.cardId) : undefined,
      projectId: req.query.projectId ? String(req.query.projectId) : undefined,
    });
    res.json(data);
  });

  router.get('/backups', (_req, res) => {
    res.json({ backups: svc.backupService.listBackups() });
  });

  router.post('/backups', (_req, res) => {
    try {
      const backup = svc.backupService.createBackup();
      res.status(201).json(backup);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/backups/restore', (req, res) => {
    try {
      const backupDir = typeof req.body?.backup_dir === 'string' ? req.body.backup_dir.trim() : '';
      if (!backupDir) {
        res.status(400).json({ error: '缺少必填参数 backup_dir' });
        return;
      }
      const result = svc.backupService.restoreBackup(backupDir);
      res.json(result);
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- API Usage Dashboard ---
  const parseUsageKeyId = (raw: string): number | null => {
    if (!/^[1-9][0-9]{0,17}$/.test(raw)) return null;
    const id = Number(raw);
    return Number.isSafeInteger(id) ? id : null;
  };

  router.use('/usage', (_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  router.get('/usage/keys', (_req, res) => {
    try {
      res.json({ keys: svc.usageService.listKeyIds() });
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/usage/keys/:id', (req, res) => {
    const keyId = parseUsageKeyId(req.params.id);
    if (keyId === null) {
      res.status(404).json({ error: 'Saved key not found' });
      return;
    }
    try {
      const snapshot = svc.usageService.getSnapshot(keyId);
      if (!snapshot) {
        res.status(404).json({ error: 'Saved key not found' });
        return;
      }
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/usage/sync', async (req, res) => {
    try {
      const authHeader = String(req.header('authorization') ?? '');
      const snapshot = await svc.usageService.syncWithAuthHeader(authHeader);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.post('/usage/keys/:id/sync', async (req, res) => {
    const keyId = parseUsageKeyId(req.params.id);
    if (keyId === null) {
      res.status(404).json({ error: 'Saved key not found' });
      return;
    }
    try {
      const snapshot = await svc.usageService.syncSavedKey(keyId);
      res.json(snapshot);
    } catch (err) {
      handleError(res, err);
    }
  });

  router.get('/usage/keys/:id/models', async (req, res) => {
    const keyId = parseUsageKeyId(req.params.id);
    if (keyId === null) {
      res.status(404).json({ error: 'Saved key not found' });
      return;
    }
    const startDate = typeof req.query.start_date === 'string' ? req.query.start_date : '';
    const endDate = typeof req.query.end_date === 'string' ? req.query.end_date : '';
    try {
      const models = await svc.usageService.fetchModelsForRange(keyId, startDate, endDate);
      res.json({ models });
    } catch (err) {
      handleError(res, err);
    }
  });

  // --- Signed Webhooks (Sec 10.2 & 19.4) ---
  router.post('/webhooks/:source', async (req, res) => {
    const replayId = req.header('x-workbench-replay-id');
    let recorded = false;
    try {
      if (req.params.source === 'slack' && req.body?.messages !== undefined && !Array.isArray(req.body.messages)) {
        res.status(400).json({ error: 'messages 必须为数组' });
        return;
      }
      const rawBody =
        (req as Request & { rawBody?: string }).rawBody ??
        (typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}));
      const check = svc.webhookService.verifyAndRecord({
        source: req.params.source,
        rawBody,
        signature: req.header('x-workbench-signature'),
        timestampHeader: req.header('x-workbench-timestamp'),
        replayId,
      });

      if (!check.ok) {
        res.status(check.statusCode).json({ error: check.reason });
        return;
      }
      recorded = true;

      if (req.params.source === 'slack') {
        const result = await svc.slackService.ingestCollectorBatch({
          trigger_type: 'plugin_webhook',
          messages: req.body?.messages ?? [],
        });
        res.json({ ok: true, result });
        return;
      }

      res.json({ ok: true, source: req.params.source });
    } catch (err) {
      if (recorded && replayId) {
        try {
          svc.webhookService.releaseReceipt(req.params.source, replayId);
        } catch {
          // ignore cleanup failure
        }
      }
      handleError(res, err);
    }
  });

  return router;
}

function handleError(res: Response, err: unknown): void {
  if (err instanceof PathSecurityError) {
    res.status(403).json({ error: err.message, code: 'PATH_SECURITY_ERROR' });
    return;
  }
  if (err instanceof ContextRefreshRequired) {
    res.status(409).json({ error: err.message, code: 'CONTEXT_REFRESH_REQUIRED', revision: err.revision });
    return;
  }
  if (err instanceof UsageServiceError) {
    res.status(err.status).json({ error: err.message });
    return;
  }
  if (err instanceof VersionConflictError) {
    res.status(409).json({
      error: err.message,
      code: 'VERSION_CONFLICT',
      expected_version: err.expectedVersion,
      actual_version: err.actualVersion,
    });
    return;
  }
  if (err instanceof TypeError || err instanceof RangeError || (err instanceof Error && 'code' in err && String(err.code).startsWith('ERR_SQLITE'))) {
    res.status(500).json({ error: err.message || '服务器内部错误' });
    return;
  }
  const message = err instanceof Error ? err.message : String(err);
  const status = message.includes('不存在') ? 404 : message.includes('越权') ? 403 : 400;
  res.status(status).json({ error: message });
}
