import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express, { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import { loadConfig, PathSecurityError, WorkbenchConfig } from './config.js';
import { WorkbenchDatabase } from './db/database.js';
import { BackupService } from './db/backup.js';
import { BoardService } from './services/board-service.js';
import { CardService, VersionConflictError } from './services/card-service.js';
import { CodexAppServerProvider } from './services/codex-provider.js';
import { KeychainService } from './services/keychain.js';
import { KnowledgeService } from './services/knowledge-service.js';
import { PrStatusService } from './services/pr-status-service.js';
import { SessionService } from './services/session-service.js';
import { SlackService } from './services/slack-service.js';
import { UsageService } from './services/usage-service.js';
import { WebhookService } from './services/webhook-service.js';
import { WorkflowService } from './services/workflow-service.js';
import { WorktreeService } from './services/worktree-service.js';
import { createApiRouter, WorkbenchServices } from './routes/api.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export function createWorkbenchApp(configOverrides?: Partial<WorkbenchConfig>) {
  const config = loadConfig(configOverrides);
  const wbDb = new WorkbenchDatabase(config.dbPath, config.backupsDir);
  const keychain = new KeychainService();
  const backupService = new BackupService(wbDb, config);
  const boardService = new BoardService(wbDb, keychain);
  const cardService = new CardService(wbDb, boardService);
  const worktreeService = new WorktreeService(config, () => {
    let realHomeDir: string;
    try {
      realHomeDir = fs.realpathSync(os.homedir());
    } catch {
      realHomeDir = path.resolve(os.homedir());
    }
    const validated: string[] = [];
    for (const r of boardService.getRepoIndex()) {
      const raw = typeof r?.path === 'string' ? r.path.trim() : '';
      if (!raw) continue;
      try {
        const real = fs.realpathSync(path.resolve(raw));
        // Strictly inside $HOME (never $HOME itself or symlinks pointing outside $HOME) and must be a Git repo
        if (real !== realHomeDir && real.startsWith(`${realHomeDir}${path.sep}`) && fs.existsSync(path.join(real, '.git'))) {
          validated.push(real);
        }
      } catch {
        // skip non-existent or unreadable paths
      }
    }
    return validated;
  });
  const codexProvider = new CodexAppServerProvider();
  const sessionService = new SessionService(wbDb, cardService, boardService, worktreeService, codexProvider);
  const slackService = new SlackService(wbDb, cardService, boardService, keychain, codexProvider, sessionService);
  if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
    slackService.enableDefaultCodeCollector();
  }
  const usageService = new UsageService(wbDb, fetch, keychain);
  const webhookService = new WebhookService(wbDb, config);
  const prStatusService = new PrStatusService(wbDb, cardService);
  const workflowService = new WorkflowService(wbDb);
  const knowledgeService = new KnowledgeService(wbDb, cardService, config);

  const services: WorkbenchServices = {
    config,
    wbDb,
    backupService,
    boardService,
    cardService,
    worktreeService,
    codexProvider,
    sessionService,
    slackService,
    usageService,
    webhookService,
    prStatusService,
    workflowService,
    knowledgeService,
  };

  const app = express();
  app.use(
    express.json({
      limit: '5mb',
      verify: (req, _res, buf) => {
        (req as Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    })
  );
  // Express 5 leaves req.body undefined when no body/content-type is sent; normalize to {}
  app.use((req, _res, next) => {
    if (req.body === undefined) {
      req.body = {};
    }
    next();
  });

  // Host & Origin guard to prevent DNS rebinding and cross-site CSRF against localhost API
  app.use('/api', (req, res, next) => {
    if (!config.allowLan) {
      const rawHost = String(req.headers.host ?? '').trim().toLowerCase();
      if (rawHost) {
        const hostname = rawHost.startsWith('[')
          ? rawHost.slice(0, rawHost.indexOf(']') + 1)
          : rawHost.split(':')[0];
        if (hostname !== '127.0.0.1' && hostname !== 'localhost' && hostname !== '[::1]') {
          res.status(403).json({ error: '禁止非本机 Host 访问本地工作台 API' });
          return;
        }
      }
      const origin = req.headers.origin;
      if (origin && typeof origin === 'string') {
        try {
          const parsedOrigin = new URL(origin);
          const oh = parsedOrigin.hostname.toLowerCase();
          const protoOk = parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:';
          if (!protoOk || (oh !== '127.0.0.1' && oh !== 'localhost' && oh !== '::1' && oh !== '[::1]')) {
            res.status(403).json({ error: '禁止跨站 Origin 访问本地工作台 API' });
            return;
          }
          const hostPort = rawHost.startsWith('[')
            ? rawHost.slice(rawHost.indexOf(']') + 1).replace(/^:/, '')
            : rawHost.includes(':')
              ? rawHost.split(':')[1]
              : '';
          const originPort = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
          const allowedPorts = new Set(
            [hostPort, String(config.port), '5173', process.env.WORKBENCH_DEV_PORT ?? ''].filter(Boolean)
          );
          if (allowedPorts.size > 0 && !allowedPorts.has(originPort)) {
            res.status(403).json({ error: '禁止跨端口 Origin 访问本地工作台 API' });
            return;
          }
        } catch {
          res.status(403).json({ error: '非法 Origin 请求头' });
          return;
        }
      }
    }
    next();
  });

  app.use('/api', createApiRouter(services));

  // Serve built frontend in production if dist/web exists (module-relative first, cwd fallback)
  const moduleRelativeWebDist = path.resolve(__dirname, '../../web');
  const cwdWebDist = path.resolve(process.cwd(), 'dist/web');
  const webDist = fs.existsSync(moduleRelativeWebDist) ? moduleRelativeWebDist : cwdWebDist;
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/api).*/, (_req, res) => {
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  // Centralized JSON error handler (handles JSON syntax errors, Multer limits, unhandled errors)
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof multer.MulterError) {
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      res.status(status).json({ error: `附件上传失败：${err.message}`, code: err.code });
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
    if (err instanceof PathSecurityError) {
      res.status(403).json({ error: err.message, code: 'PATH_SECURITY_ERROR' });
      return;
    }
    if (
      err &&
      typeof err === 'object' &&
      ((err as { type?: string }).type === 'entity.too.large' || (err as { status?: number }).status === 413)
    ) {
      res.status(413).json({ error: '请求体超过 5MB 大小限制', code: 'PAYLOAD_TOO_LARGE' });
      return;
    }
    if (err instanceof SyntaxError && 'status' in err && (err as { status?: number }).status === 400) {
      res.status(400).json({ error: '请求体 JSON 格式错误' });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    if (!process.env.VITEST && process.env.NODE_ENV !== 'test') {
      console.error(
        `[${new Date().toISOString()}] [workbench] HTTP 500 ${req.method} ${req.path}:`,
        err instanceof Error ? err.message : message
      );
    }
    res.status(500).json({ error: message || '服务器内部错误' });
  });

  return { app, services };
}

// Start server when run directly
const normalizedEntry = process.argv[1]?.replace(/\\/g, '/');
const isDirectRun =
  Boolean(normalizedEntry) &&
  (normalizedEntry!.endsWith('/server/index.ts') || normalizedEntry!.endsWith('/server/index.js'));

if (isDirectRun) {
  const { app, services } = createWorkbenchApp();
  // Reconcile sessions whose card is already 'done' to 'completed'
  services.wbDb.db.exec(
    "UPDATE agent_sessions SET status = 'completed' WHERE status IN ('waiting_user', 'idle') AND card_id IN (SELECT id FROM cards WHERE status = 'done' AND deleted_at IS NULL);"
  );
  // Reconcile stale 'running' Slack scan runs left over from a previous crash/restart
  services.wbDb.db.exec(
    "UPDATE slack_scan_runs SET status = 'failed', finished_at = COALESCE(finished_at, started_at), error_message = COALESCE(error_message, '服务重启中断') WHERE status = 'running';"
  );
  services.workflowService.reconcileStaleRunningRuns();
  services.slackService.startScheduler();
  services.prStatusService.startAutoSync();
  services.codexProvider
    .connectAndProbe()
    .catch((err) => {
      console.error(`[${new Date().toISOString()}] [workbench] connectAndProbe failed:`, (err as Error)?.message ?? err);
    })
    .finally(() => {
      void services.sessionService.reattachInFlightSessionsOnStartup().catch((err) => {
        console.error(`[${new Date().toISOString()}] [workbench] reattachInFlightSessionsOnStartup failed:`, (err as Error)?.message ?? err);
      });
    });

  const server = app.listen(services.config.port, services.config.host, () => {
    console.log(
      `Personal Agent Workbench running at http://${services.config.host}:${services.config.port} (DB: ${services.config.dbPath})`
    );
  });

  let shuttingDown = false;
  const shutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    services.slackService.stopScheduler();
    services.prStatusService.stopAutoSync();
    const forceTimer = setTimeout(() => {
      try {
        services.wbDb.close();
      } catch {
        // ignore
      }
      process.exit(0);
    }, 5000);
    forceTimer.unref();
    void services.codexProvider
      .disconnectGracefully(800)
      .catch(() => {
        services.codexProvider.disconnect({ graceful: true });
      })
      .finally(() => {
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
        server.close(() => {
          clearTimeout(forceTimer);
          try {
            services.wbDb.close();
          } catch {
            // ignore
          }
          process.exit(0);
        });
      });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', (reason) => {
    console.error(`[${new Date().toISOString()}] [workbench] unhandledRejection:`, reason);
  });
}
