import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { loadConfig, WorkbenchConfig } from './config.js';
import { WorkbenchDatabase } from './db/database.js';
import { BackupService } from './db/backup.js';
import { BoardService } from './services/board-service.js';
import { CardService } from './services/card-service.js';
import { CodexAppServerProvider } from './services/codex-provider.js';
import { KeychainService } from './services/keychain.js';
import { SessionService } from './services/session-service.js';
import { SlackService } from './services/slack-service.js';
import { WebhookService } from './services/webhook-service.js';
import { WorktreeService } from './services/worktree-service.js';
import { createApiRouter, WorkbenchServices } from './routes/api.js';

export function createWorkbenchApp(configOverrides?: Partial<WorkbenchConfig>) {
  const config = loadConfig(configOverrides);
  const wbDb = new WorkbenchDatabase(config.dbPath, config.backupsDir);
  const keychain = new KeychainService();
  const backupService = new BackupService(wbDb, config);
  const boardService = new BoardService(wbDb, keychain);
  const cardService = new CardService(wbDb, boardService);
  const worktreeService = new WorktreeService(config);
  const codexProvider = new CodexAppServerProvider();
  const sessionService = new SessionService(wbDb, cardService, boardService, worktreeService, codexProvider);
  const slackService = new SlackService(wbDb, cardService, boardService, keychain);
  const webhookService = new WebhookService(wbDb, config);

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
    webhookService,
  };

  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', createApiRouter(services));

  // Serve built frontend in production if dist/web exists
  const webDist = path.resolve(process.cwd(), 'dist/web');
  if (fs.existsSync(webDist)) {
    app.use(express.static(webDist));
    app.get(/^(?!\/api).*/, (_req, res) => {
      res.sendFile(path.join(webDist, 'index.html'));
    });
  }

  return { app, services };
}

// Start server when run directly
const normalizedEntry = process.argv[1]?.replace(/\\/g, '/');
const isDirectRun =
  Boolean(normalizedEntry) &&
  (normalizedEntry!.endsWith('/server/index.ts') || normalizedEntry!.endsWith('/server/index.js'));

if (isDirectRun) {
  const { app, services } = createWorkbenchApp();
  // Reset any stale 'running'/'waiting_user' sessions left over from a previous server crash/restart
  services.wbDb.db.exec("UPDATE agent_sessions SET status = 'idle' WHERE status IN ('running', 'preparing', 'waiting_user');");
  services.slackService.startScheduler();
  services.codexProvider.connectAndProbe().catch(() => {
    // fallback handled inside provider
  });

  const server = app.listen(services.config.port, services.config.host, () => {
    console.log(
      `Personal Agent Workbench running at http://${services.config.host}:${services.config.port} (DB: ${services.config.dbPath})`
    );
  });

  const shutdown = () => {
    services.slackService.stopScheduler();
    services.codexProvider.disconnect();
    services.wbDb.close();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
