import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CURRENT_SCHEMA_VERSION, WorkbenchDatabase } from './database.js';
import { assertPathInsideAllowedRoots, WorkbenchConfig } from '../config.js';
import { nowUtcIso } from '../../shared/time.js';

export interface BackupManifest {
  backup_id: string;
  created_at: string;
  schema_version: number;
  db_filename: string;
  db_sha256: string;
  attachments_index: Array<{ id: string; card_id: string; file_name: string; size_bytes: number }>;
  config_summary: {
    timezone: string;
    host: string;
    port: number;
  };
  contains_secrets: false;
}

export class BackupService {
  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly config: WorkbenchConfig
  ) {}

  /**
   * Sec 19.4: Atomic backup with manifest checksum, never contains secrets.
   */
  public createBackup(targetDir?: string): { backupDir: string; manifest: BackupManifest } {
    const baseDir = targetDir
      ? assertPathInsideAllowedRoots(targetDir, this.config.allowedRoots)
      : this.config.backupsDir;

    fs.mkdirSync(baseDir, { recursive: true });

    const backupId = `backup-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
    const tempDir = path.join(baseDir, `.tmp-${backupId}`);
    const finalDir = path.join(baseDir, backupId);

    fs.mkdirSync(tempDir, { recursive: true });

    try {
      const dbFilename = 'workbench.sqlite3';
      const tempDbPath = path.join(tempDir, dbFilename);
      // Use SQLite VACUUM INTO for a transactionally consistent, self-contained snapshot
      this.wbDb.db.exec(`VACUUM INTO '${tempDbPath.replace(/'/g, "''")}';`);

      const dbHash = sha256File(tempDbPath);

      const attachments = this.wbDb.db
        .prepare('SELECT id, card_id, file_name, size_bytes FROM attachments')
        .all() as Array<{ id: string; card_id: string; file_name: string; size_bytes: number }>;

      const manifest: BackupManifest = {
        backup_id: backupId,
        created_at: nowUtcIso(),
        schema_version: this.wbDb.getSchemaVersion(),
        db_filename: dbFilename,
        db_sha256: dbHash,
        attachments_index: attachments,
        config_summary: {
          timezone: this.config.timezone,
          host: this.config.host,
          port: this.config.port,
        },
        contains_secrets: false,
      };

      fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf-8');
      fs.renameSync(tempDir, finalDir);

      return { backupDir: finalDir, manifest };
    } catch (err) {
      fs.rmSync(tempDir, { recursive: true, force: true });
      throw err;
    }
  }

  public listBackups(): Array<{ backupDir: string; manifest: BackupManifest }> {
    if (!fs.existsSync(this.config.backupsDir)) return [];
    const entries = fs.readdirSync(this.config.backupsDir, { withFileTypes: true });
    const results: Array<{ backupDir: string; manifest: BackupManifest }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.tmp-')) continue;
      const manifestPath = path.join(this.config.backupsDir, entry.name, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as BackupManifest;
        results.push({ backupDir: path.join(this.config.backupsDir, entry.name), manifest });
      } catch {
        // skip corrupted manifest entry
      }
    }
    return results.sort((a, b) => b.manifest.created_at.localeCompare(a.manifest.created_at));
  }

  /**
   * Verify a backup bundle in isolation without touching the live DB.
   */
  public verifyBackup(backupDir: string): { valid: boolean; reason?: string; manifest?: BackupManifest } {
    const safeDir = assertPathInsideAllowedRoots(backupDir, this.config.allowedRoots);
    const manifestPath = path.join(safeDir, 'manifest.json');
    if (!fs.existsSync(manifestPath)) {
      return { valid: false, reason: '缺少 manifest.json' };
    }

    let manifest: BackupManifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as BackupManifest;
    } catch {
      return { valid: false, reason: 'manifest.json 格式损坏' };
    }

    if (
      !manifest.db_filename ||
      typeof manifest.db_filename !== 'string' ||
      path.basename(manifest.db_filename) !== manifest.db_filename ||
      manifest.db_filename === '.' ||
      manifest.db_filename === '..'
    ) {
      return { valid: false, reason: '非法 db_filename：禁止路径穿越' };
    }

    const dbFile = assertPathInsideAllowedRoots(path.join(safeDir, manifest.db_filename), [safeDir]);
    if (!fs.existsSync(dbFile)) {
      return { valid: false, reason: '缺少备份数据库文件' };
    }

    const actualHash = sha256File(dbFile);
    if (actualHash !== manifest.db_sha256) {
      return { valid: false, reason: '校验和不匹配：备份文件可能已被篡改或损坏' };
    }

    // Isolated integrity & schema version check
    let checkDb: DatabaseSync | null = null;
    try {
      checkDb = new DatabaseSync(dbFile, { readOnly: true });
      const res = checkDb.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
      if (res?.integrity_check !== 'ok') {
        return { valid: false, reason: `SQLite 完整性检查失败：${res?.integrity_check}` };
      }
      if (
        typeof manifest.schema_version === 'number' &&
        (!Number.isInteger(manifest.schema_version) || manifest.schema_version < 1 || manifest.schema_version > CURRENT_SCHEMA_VERSION)
      ) {
        return {
          valid: false,
          reason: `备份 schema_version (${manifest.schema_version}) 不兼容当前版本 (${CURRENT_SCHEMA_VERSION})`,
        };
      }
      const hasMig = checkDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
        .get();
      if (hasMig) {
        const verRow = checkDb.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number | null };
        const dbVer = verRow?.v ?? 0;
        if (dbVer > CURRENT_SCHEMA_VERSION) {
          return {
            valid: false,
            reason: `备份数据库版本 (v${dbVer}) 高于当前程序支持版本 (v${CURRENT_SCHEMA_VERSION})，请升级程序后再恢复`,
          };
        }
      }
    } catch (err) {
      return { valid: false, reason: `无法打开备份数据库：${(err as Error).message}` };
    } finally {
      checkDb?.close();
    }

    return { valid: true, manifest };
  }

  /**
   * Sec 19.4: Verify in isolated dir first, auto-snapshot current DB before replacing,
   * never overwrite current data if verification fails.
   */
  public restoreBackup(backupDir: string): { restoredFrom: string; preRestoreSnapshot: string } {
    const verification = this.verifyBackup(backupDir);
    if (!verification.valid || !verification.manifest) {
      throw new Error(`备份校验失败，已中止恢复（当前数据未被修改）：${verification.reason}`);
    }

    const safeDir = assertPathInsideAllowedRoots(backupDir, this.config.allowedRoots);
    const stagedDir = path.join(this.config.backupsDir, `.restore-stage-${Date.now()}`);
    fs.mkdirSync(stagedDir, { recursive: true });

    try {
      const stagedDb = path.join(stagedDir, 'workbench.sqlite3');
      const verifiedDbFile = assertPathInsideAllowedRoots(
        path.join(safeDir, verification.manifest.db_filename),
        [safeDir]
      );
      fs.copyFileSync(verifiedDbFile, stagedDb);

      // Re-verify staged copy
      if (sha256File(stagedDb) !== verification.manifest.db_sha256) {
        throw new Error('隔离暂存校验失败，已中止恢复');
      }

      // If backup is from an older schema version, migrate it in isolation before importing
      let stagedVersion = 0;
      const probeDb = new DatabaseSync(stagedDb, { readOnly: true });
      try {
        const hasMig = probeDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='schema_migrations'")
          .get();
        if (hasMig) {
          const verRow = probeDb.prepare('SELECT MAX(version) as v FROM schema_migrations').get() as { v: number | null };
          stagedVersion = verRow?.v ?? 0;
        }
      } finally {
        probeDb.close();
      }
      if (stagedVersion > CURRENT_SCHEMA_VERSION) {
        throw new Error(`备份数据库版本 (v${stagedVersion}) 高于当前支持版本 (v${CURRENT_SCHEMA_VERSION})`);
      }
      if (stagedVersion < CURRENT_SCHEMA_VERSION) {
        const migrated = new WorkbenchDatabase(stagedDb, path.join(stagedDir, 'mig-backups'), {
          migrateSecretsToKeychain: false,
        });
        migrated.close();
      }

      // Create automatic pre-restore snapshot of current live DB
      const preSnap = this.createBackup();

      // Copy restored DB to target path via SQLite backup/replace
      this.wbDb.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const sourceDb = new DatabaseSync(stagedDb, { readOnly: true });
      try {
        const mainTables = (
          this.wbDb.db
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all() as Array<{ name: string }>
        ).map((t) => t.name);
        const mainTableSet = new Set(mainTables);

        const srcTables = (
          sourceDb
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
            .all() as Array<{ name: string }>
        )
          .map((t) => t.name)
          .filter((name) => mainTableSet.has(name));

        const escapeIdent = (ident: string) => `"${ident.replace(/"/g, '""')}"`;

        let attached = false;
        this.wbDb.db.exec('PRAGMA foreign_keys = OFF;');
        try {
          this.wbDb.db.exec(`ATTACH DATABASE '${stagedDb.replace(/'/g, "''")}' AS restore_src;`);
          attached = true;
          this.wbDb.transaction(() => {
            // Clear all main tables first so stale rows don't survive
            for (const tableName of mainTables) {
              this.wbDb.db.exec(`DELETE FROM main.${escapeIdent(tableName)};`);
            }
            for (const tableName of srcTables) {
              const mainCols = new Set(
                (this.wbDb.db.prepare(`PRAGMA main.table_info(${escapeIdent(tableName)})`).all() as Array<{ name: string }>).map(
                  (c) => c.name
                )
              );
              const srcCols = (
                sourceDb.prepare(`PRAGMA table_info(${escapeIdent(tableName)})`).all() as Array<{ name: string }>
              )
                .map((c) => c.name)
                .filter((col) => mainCols.has(col));
              if (srcCols.length === 0) continue;
              const colList = srcCols.map(escapeIdent).join(', ');
              this.wbDb.db.exec(
                `INSERT INTO main.${escapeIdent(tableName)} (${colList}) SELECT ${colList} FROM restore_src.${escapeIdent(tableName)};`
              );
            }
            const fkViolations = this.wbDb.db.prepare('PRAGMA main.foreign_key_check;').all() as Array<Record<string, unknown>>;
            if (fkViolations.length > 0) {
              throw new Error(`备份数据存在外键完整性违例（共 ${fkViolations.length} 条），已回滚恢复`);
            }
          });
        } finally {
          if (attached) {
            try {
              this.wbDb.db.exec('DETACH DATABASE restore_src;');
            } catch {
              // ignore detach error
            }
          }
          this.wbDb.db.exec('PRAGMA foreign_keys = ON;');
        }
      } finally {
        sourceDb.close();
      }

      return {
        restoredFrom: safeDir,
        preRestoreSnapshot: preSnap.backupDir,
      };
    } finally {
      fs.rmSync(stagedDir, { recursive: true, force: true });
    }
  }
}

function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}
