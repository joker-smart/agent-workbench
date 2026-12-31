import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { nowUtcIso } from '../../shared/time.js';
import { DEFAULT_AUTO_TRANSITIONS, DEFAULT_BOARD_COLUMNS } from '../../shared/state-machine.js';
import { KeychainService } from '../services/keychain.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const CURRENT_SCHEMA_VERSION = 7;

export class WorkbenchDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly backupsDir: string;
  private txDepth = 0;

  constructor(dbPath: string, backupsDir: string, options?: { migrateSecretsToKeychain?: boolean }) {
    this.dbPath = dbPath;
    this.backupsDir = backupsDir;

    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.mkdirSync(backupsDir, { recursive: true });

    const existedBefore = fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0;

    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');

    const integrity = this.db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
    if (integrity?.integrity_check !== 'ok') {
      this.db.close();
      throw new Error(`SQLite 数据库完整性检查失败：${integrity?.integrity_check ?? 'unknown'}`);
    }

    this.runMigrations(existedBefore, options?.migrateSecretsToKeychain ?? true);
    this.seedDefaults();
  }

  private runMigrations(existedBefore: boolean, migrateSecretsToKeychain = true): void {
    const hasMigrationsTable = this.db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
      .get();

    let currentVersion = 0;
    if (hasMigrationsTable) {
      const row = this.db.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number | null };
      currentVersion = row?.v ?? 0;
    }

    if (currentVersion >= CURRENT_SCHEMA_VERSION) {
      return;
    }

    if (existedBefore) {
      const snapName = `pre-migration-v${currentVersion}-to-v${CURRENT_SCHEMA_VERSION}-${Date.now()}.sqlite3`;
      const snapPath = path.join(this.backupsDir, snapName);
      this.db.exec(`VACUUM INTO '${snapPath.replace(/'/g, "''")}';`);
    }

    const schemaPath = this.resolveSchemaPath();
    const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
    const checksum = crypto.createHash('sha256').update(schemaSql).digest('hex');

    const needsFkOff = currentVersion > 0 && currentVersion < 5;
    if (needsFkOff) {
      this.db.exec('PRAGMA foreign_keys = OFF;');
    }

    try {
      this.db.exec('BEGIN IMMEDIATE;');
      this.db.exec(schemaSql);

      // Upgrade from v1: drop removed feature tables & migrate any inbox cards to planned
      if (currentVersion === 1) {
        this.db.exec('DROP TABLE IF EXISTS knowledge_notes;');
        this.db.exec('DROP TABLE IF EXISTS import_mappings;');
        this.db.exec('DROP TABLE IF EXISTS import_runs;');
        this.db.exec('DROP TABLE IF EXISTS security_audit_logs;');
        this.db.exec('DROP TABLE IF EXISTS failed_jobs;');
        const now = nowUtcIso();
        this.db
          .prepare("UPDATE cards SET status = 'planned', planned_at = COALESCE(planned_at, created_at), updated_at = ? WHERE status = 'inbox'")
          .run(now);
        this.db
          .prepare('UPDATE boards SET columns_json = ?, updated_at = ?')
          .run(JSON.stringify(DEFAULT_BOARD_COLUMNS), now);
      }

      // Upgrade to v3: add pinned & archived columns to agent_sessions
      if (currentVersion > 0 && currentVersion < 3) {
        const cols = this.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<{ name: string }>;
        const colNames = new Set(cols.map((c) => c.name));
        if (!colNames.has('pinned')) {
          this.db.exec('ALTER TABLE agent_sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;');
        }
        if (!colNames.has('archived')) {
          this.db.exec('ALTER TABLE agent_sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;');
        }
      }

      // Upgrade to v5: allow nullable card_id on agent_sessions for standalone Codex chat,
      // and add title, worktree_bindings_json, requested_model_id, requested_reasoning_effort.
      if (currentVersion > 0 && currentVersion < 5) {
        const cols = this.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<{
          name: string;
          notnull: number;
        }>;
        const cardIdCol = cols.find((c) => c.name === 'card_id');
        const colNames = new Set(cols.map((c) => c.name));
        if (cardIdCol?.notnull === 1 || !colNames.has('worktree_bindings_json')) {
          this.db.exec('PRAGMA foreign_keys = OFF;');
          this.db.exec(`
            CREATE TABLE agent_sessions_v5 (
              id TEXT PRIMARY KEY,
              card_id TEXT REFERENCES cards(id),
              title TEXT,
              session_kind TEXT NOT NULL,
              parent_session_id TEXT REFERENCES agent_sessions(id),
              agent_type TEXT NOT NULL DEFAULT 'codex',
              cwd TEXT,
              worktree_path TEXT,
              worktree_bindings_json TEXT NOT NULL DEFAULT '[]',
              branch TEXT,
              base_branch TEXT,
              base_commit_sha TEXT,
              status TEXT NOT NULL,
              provider_session_id TEXT,
              provider_thread_id TEXT,
              provider_version TEXT,
              model_profile_id TEXT,
              model_id TEXT,
              requested_model_id TEXT,
              reasoning_effort TEXT,
              requested_reasoning_effort TEXT,
              permission_profile_id TEXT,
              task_context_snapshot_id TEXT,
              context_snapshot_sequence INTEGER,
              last_event_sequence INTEGER NOT NULL DEFAULT 0,
              last_message_at TEXT,
              last_seen_at TEXT,
              permission_mode TEXT NOT NULL DEFAULT 'read_only',
              write_lease_owner TEXT,
              write_lease_expires_at TEXT,
              failure_reason TEXT,
              recovery_status TEXT NOT NULL DEFAULT 'none',
              recovery_reason TEXT,
              unread_count INTEGER NOT NULL DEFAULT 0,
              pinned INTEGER NOT NULL DEFAULT 0,
              archived INTEGER NOT NULL DEFAULT 0,
              created_at TEXT NOT NULL,
              closed_at TEXT,
              close_reason TEXT
            );
          `);
          const titleExpr = colNames.has('title') ? 'title' : 'NULL';
          const wtBindingsExpr = colNames.has('worktree_bindings_json') ? 'worktree_bindings_json' : "'[]'";
          const reqModelExpr = colNames.has('requested_model_id') ? 'requested_model_id' : 'model_id';
          const reqEffortExpr = colNames.has('requested_reasoning_effort') ? 'requested_reasoning_effort' : 'reasoning_effort';
          const pinnedExpr = colNames.has('pinned') ? 'pinned' : '0';
          const archivedExpr = colNames.has('archived') ? 'archived' : '0';
          this.db.exec(`
            INSERT INTO agent_sessions_v5 (
              id, card_id, title, session_kind, parent_session_id, agent_type, cwd, worktree_path,
              worktree_bindings_json, branch, base_branch, base_commit_sha, status,
              provider_session_id, provider_thread_id, provider_version, model_profile_id,
              model_id, requested_model_id, reasoning_effort, requested_reasoning_effort,
              permission_profile_id, task_context_snapshot_id, context_snapshot_sequence,
              last_event_sequence, last_message_at, last_seen_at, permission_mode,
              write_lease_owner, write_lease_expires_at, failure_reason, recovery_status,
              recovery_reason, unread_count, pinned, archived, created_at, closed_at, close_reason
            )
            SELECT
              id, card_id, ${titleExpr}, session_kind, parent_session_id, agent_type, cwd, worktree_path,
              ${wtBindingsExpr}, branch, base_branch, base_commit_sha, status,
              provider_session_id, provider_thread_id, provider_version, model_profile_id,
              model_id, ${reqModelExpr}, reasoning_effort, ${reqEffortExpr},
              permission_profile_id, task_context_snapshot_id, context_snapshot_sequence,
              last_event_sequence, last_message_at, last_seen_at, permission_mode,
              write_lease_owner, write_lease_expires_at, failure_reason, recovery_status,
              recovery_reason, unread_count, ${pinnedExpr}, ${archivedExpr}, created_at, closed_at, close_reason
            FROM agent_sessions;
          `);
          this.db.exec('DROP TABLE agent_sessions;');
          this.db.exec('ALTER TABLE agent_sessions_v5 RENAME TO agent_sessions;');
          this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_card ON agent_sessions(card_id);');
          this.db.exec('CREATE INDEX IF NOT EXISTS idx_sessions_status ON agent_sessions(status);');
        }
      }

      // Upgrade to v7:
      // 1) add approval_mode to agent_sessions
      // 2) composite PK (source, replay_id) on webhook_receipts
      // 3) hash api_key in api_usage_snapshots (never store plaintext secrets in SQLite)
      if (currentVersion > 0 && currentVersion < 7) {
        const sessCols = this.db.prepare('PRAGMA table_info(agent_sessions)').all() as Array<{ name: string }>;
        if (!sessCols.some((c) => c.name === 'approval_mode')) {
          this.db.exec('ALTER TABLE agent_sessions ADD COLUMN approval_mode TEXT;');
        }

        const whCols = this.db.prepare('PRAGMA table_info(webhook_receipts)').all() as Array<{ name: string; pk: number }>;
        const whPkCount = whCols.filter((c) => c.pk > 0).length;
        if (whCols.length > 0 && whPkCount < 2) {
          this.db.exec(`
            CREATE TABLE webhook_receipts_v7 (
              replay_id TEXT NOT NULL,
              source TEXT NOT NULL,
              received_at TEXT NOT NULL,
              payload_hash TEXT NOT NULL,
              PRIMARY KEY (source, replay_id)
            );
            INSERT OR IGNORE INTO webhook_receipts_v7 (replay_id, source, received_at, payload_hash)
            SELECT replay_id, source, received_at, payload_hash FROM webhook_receipts;
            DROP TABLE webhook_receipts;
            ALTER TABLE webhook_receipts_v7 RENAME TO webhook_receipts;
          `);
        }

        const usageCols = this.db.prepare('PRAGMA table_info(api_usage_snapshots)').all() as Array<{ name: string }>;
        const usageColNames = new Set(usageCols.map((c) => c.name));
        if (usageColNames.has('api_key') && !usageColNames.has('api_key_hash')) {
          const oldRows = this.db
            .prepare('SELECT id, api_key, payload, fetched_at FROM api_usage_snapshots')
            .all() as Array<{ id: number; api_key: string; payload: string; fetched_at: string }>;
          this.db.exec(`
            CREATE TABLE api_usage_snapshots_v7 (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              api_key_hash TEXT NOT NULL UNIQUE,
              credential_ref TEXT,
              payload TEXT NOT NULL,
              fetched_at TEXT NOT NULL
            );
          `);
          const insertStmt = this.db.prepare(
            'INSERT OR IGNORE INTO api_usage_snapshots_v7 (id, api_key_hash, credential_ref, payload, fetched_at) VALUES (?, ?, ?, ?, ?)'
          );
          const keychain = migrateSecretsToKeychain ? new KeychainService() : null;
          for (const r of oldRows) {
            const rawKey = String(r.api_key ?? '').trim();
            const hash = crypto.createHash('sha256').update(rawKey).digest('hex');
            const credRef = `workbench:usage_api_key:${hash.slice(0, 16)}`;
            if (keychain && rawKey) {
              try {
                keychain.setSecret(credRef, rawKey);
              } catch {
                // ignore keychain errors during migration
              }
            }
            insertStmt.run(r.id, hash, credRef, r.payload, r.fetched_at);
          }
          this.db.exec('DROP TABLE api_usage_snapshots;');
          this.db.exec('ALTER TABLE api_usage_snapshots_v7 RENAME TO api_usage_snapshots;');
        }
      }

      this.db
        .prepare(
          'INSERT OR REPLACE INTO schema_migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)'
        )
        .run(CURRENT_SCHEMA_VERSION, 'v7_security_and_consistency_hardening', nowUtcIso(), checksum);
      this.db.exec('COMMIT;');
      if (needsFkOff) {
        this.db.exec('PRAGMA foreign_keys = ON;');
      }
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      if (needsFkOff) {
        try {
          this.db.exec('PRAGMA foreign_keys = ON;');
        } catch {
          // ignore
        }
      }
      throw new Error(`Schema 迁移失败，已保留原数据库：${(err as Error).message}`);
    }
  }

  private resolveSchemaPath(): string {
    const local = path.join(__dirname, 'schema.sql');
    if (fs.existsSync(local)) return local;
    const fromSrc = path.resolve(process.cwd(), 'src/server/db/schema.sql');
    if (fs.existsSync(fromSrc)) return fromSrc;
    throw new Error('找不到 schema.sql 文件');
  }

  private seedDefaults(): void {
    const now = nowUtcIso();

    const existingProject = this.db.prepare('SELECT id FROM projects LIMIT 1').get();
    let defaultProjectId = 'proj-default';
    if (!existingProject) {
      this.db
        .prepare(
          `INSERT INTO projects (id, name, description, repository_refs_json, default_branch, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          defaultProjectId,
          'Personal Workbench',
          '默认个人研发项目',
          JSON.stringify([process.cwd()]),
          'main',
          now,
          now
        );
    } else {
      defaultProjectId = (existingProject as { id: string }).id;
    }

    const existingBoard = this.db.prepare('SELECT id FROM boards LIMIT 1').get();
    if (!existingBoard) {
      this.db
        .prepare(
          `INSERT INTO boards (id, project_id, name, columns_json, auto_transitions_json, default_filter_json, default_sort, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'board-default',
          defaultProjectId,
          '研发工作台看板',
          JSON.stringify(DEFAULT_BOARD_COLUMNS),
          JSON.stringify(DEFAULT_AUTO_TRANSITIONS),
          JSON.stringify({ archiveScope: 'active' }),
          'default',
          now,
          now
        );
    }

    const slackProfile = this.db
      .prepare("SELECT id FROM model_profiles WHERE kind = 'slack_model_profile' LIMIT 1")
      .get();
    if (!slackProfile) {
      this.db
        .prepare(
          `INSERT INTO model_profiles (
            id, kind, name, provider, base_url, model, execution_location,
            timeout_ms, max_concurrency, reasoning_params_json, enabled,
            allow_remote_api, remote_policy_acknowledged, remote_data_policy_known,
            credential_ref, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'profile-slack-default',
          'slack_model_profile',
          'Slack 归纳模型（Codex）',
          'codex-app-server',
          'stdio://codex-app-server',
          'o4-mini',
          'local_service',
          20000,
          2,
          JSON.stringify({ reasoning_effort: 'low' }),
          1,
          0,
          0,
          0,
          null,
          1,
          now,
          now
        );
    }

    const codexProfile = this.db
      .prepare("SELECT id FROM model_profiles WHERE kind = 'codex_provider_profile' LIMIT 1")
      .get();
    if (!codexProfile) {
      this.db
        .prepare(
          `INSERT INTO model_profiles (
            id, kind, name, provider, base_url, model, execution_location,
            timeout_ms, max_concurrency, reasoning_params_json, enabled,
            allow_remote_api, remote_policy_acknowledged, remote_data_policy_known,
            credential_ref, version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'profile-codex-default',
          'codex_provider_profile',
          'Codex App Server 默认配置',
          'codex-app-server',
          'stdio://codex-app-server',
          'o4-mini',
          'remote_api',
          120000,
          4,
          JSON.stringify({ reasoning_effort: 'medium' }),
          1,
          1,
          1,
          1,
          'workbench:codex_api_key',
          1,
          now,
          now
        );
    }

    const slackCfg = this.db.prepare("SELECT key FROM app_settings WHERE key = 'slack_scan_config'").get();
    if (!slackCfg) {
      this.db
        .prepare('INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)')
        .run(
          'slack_scan_config',
          JSON.stringify({
            enabled: true,
            timezone: 'Asia/Shanghai',
            window_start: '10:00',
            window_end: '19:00',
            interval_minutes: 5,
            user_handle: 'me',
            user_display_name: 'Me',
            custom_sensitive_patterns: [],
          }),
          now
        );
    }
  }

  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) {
      const sp = `sp_${this.txDepth}`;
      this.db.exec(`SAVEPOINT ${sp};`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${sp};`);
          this.db.exec(`RELEASE SAVEPOINT ${sp};`);
        } catch {
          // ignore
        }
        throw err;
      } finally {
        this.txDepth -= 1;
      }
    }

    this.db.exec('BEGIN IMMEDIATE;');
    this.txDepth = 1;
    try {
      const result = fn();
      this.txDepth = 0;
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      this.txDepth = 0;
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public getSchemaVersion(): number {
    const row = this.db.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number | null };
    return row?.v ?? 0;
  }

  public close(): void {
    this.db.close();
  }
}
