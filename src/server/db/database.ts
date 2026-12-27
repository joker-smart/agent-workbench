import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { nowUtcIso } from '../../shared/time.js';
import { DEFAULT_AUTO_TRANSITIONS, DEFAULT_BOARD_COLUMNS } from '../../shared/state-machine.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const CURRENT_SCHEMA_VERSION = 3;

export class WorkbenchDatabase {
  public readonly db: DatabaseSync;
  public readonly dbPath: string;
  public readonly backupsDir: string;
  private txDepth = 0;

  constructor(dbPath: string, backupsDir: string) {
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

    this.runMigrations(existedBefore);
    this.seedDefaults();
  }

  private runMigrations(existedBefore: boolean): void {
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
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const snapName = `pre-migration-v${currentVersion}-to-v${CURRENT_SCHEMA_VERSION}-${Date.now()}.sqlite3`;
      const snapPath = path.join(this.backupsDir, snapName);
      fs.copyFileSync(this.dbPath, snapPath);
    }

    const schemaPath = this.resolveSchemaPath();
    const schemaSql = fs.readFileSync(schemaPath, 'utf-8');
    const checksum = crypto.createHash('sha256').update(schemaSql).digest('hex');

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

      this.db
        .prepare(
          'INSERT OR REPLACE INTO schema_migrations (version, name, applied_at, checksum) VALUES (?, ?, ?, ?)'
        )
        .run(CURRENT_SCHEMA_VERSION, 'v3_session_pin_archive', nowUtcIso(), checksum);
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore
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
