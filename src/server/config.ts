import fs from 'node:fs';
import path from 'node:path';

export interface WorkbenchConfig {
  host: string;
  port: number;
  allowLan: boolean;
  lanAccessKey: string | null;
  dataDir: string;
  dbPath: string;
  backupsDir: string;
  attachmentsDir: string;
  worktreesRoot: string;
  allowedRoots: string[];
  webhookSecret: string;
  timezone: string;
  maxAttachmentBytes: number;
  maxTurnAttachmentsBytes: number;
}

export function loadConfig(overrides?: Partial<WorkbenchConfig>): WorkbenchConfig {
  const cwd = process.cwd();
  const dataDir = path.resolve(
    (overrides?.dataDir ?? process.env.WORKBENCH_DATA_DIR ?? '').trim() || path.join(cwd, 'data')
  );
  const worktreesRoot = path.resolve(
    (overrides?.worktreesRoot ?? process.env.WORKBENCH_WORKTREES_ROOT ?? '').trim() || path.join(dataDir, 'worktrees')
  );
  const backupsDir = path.resolve(overrides?.backupsDir ?? path.join(dataDir, 'backups'));
  const attachmentsDir = path.resolve(overrides?.attachmentsDir ?? path.join(dataDir, 'attachments'));

  const envRoots = process.env.WORKBENCH_ALLOWED_ROOTS
    ? process.env.WORKBENCH_ALLOWED_ROOTS.split(path.delimiter).filter(Boolean).map((p) => path.resolve(p))
    : [];

  const defaultRoots = [cwd, dataDir, worktreesRoot, attachmentsDir];
  const allowedRoots = Array.from(
    new Set([...(overrides?.allowedRoots ?? []), ...envRoots, ...defaultRoots].map((r) => path.resolve(r)))
  );

  // Sec 11 & 19.4: Default localhost only. LAN mode off by default.
  const allowLan = overrides?.allowLan ?? process.env.WORKBENCH_ALLOW_LAN === 'true';
  const host = overrides?.host ?? (allowLan ? '0.0.0.0' : '127.0.0.1');
  const rawPort = overrides?.port ?? (process.env.WORKBENCH_PORT ? Number(process.env.WORKBENCH_PORT) : 4310);
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : 4310;

  return {
    host,
    port,
    allowLan,
    lanAccessKey: overrides?.lanAccessKey ?? process.env.WORKBENCH_LAN_KEY ?? null,
    dataDir,
    dbPath: path.resolve(overrides?.dbPath ?? path.join(dataDir, 'workbench.sqlite3')),
    backupsDir,
    attachmentsDir,
    worktreesRoot,
    allowedRoots,
    webhookSecret: overrides?.webhookSecret ?? process.env.WORKBENCH_WEBHOOK_SECRET ?? '',
    timezone: overrides?.timezone ?? process.env.WORKBENCH_TIMEZONE ?? 'Asia/Shanghai',
    maxAttachmentBytes: 50 * 1024 * 1024, // 50MB per Sec 23
    maxTurnAttachmentsBytes: 200 * 1024 * 1024, // 200MB per Sec 23
  };
}

/**
 * Sec 18.4 & 19.4: Reject path traversal and symlink escape outside allowed roots.
 */
export function assertPathInsideAllowedRoots(targetPath: string, allowedRoots: string[]): string {
  if (!targetPath || targetPath.includes('\0')) {
    throw new PathSecurityError('非法路径：包含空字符或路径为空');
  }
  const resolved = path.resolve(targetPath);

  // Resolve realpath if exists, including broken symlinks, otherwise nearest existing ancestor
  const realTarget = resolveRealOrAncestor(resolved);

  const normalizedRoots = allowedRoots.map((root) => {
    const absRoot = path.resolve(root);
    return resolveRealOrAncestor(absRoot);
  });

  const inside = normalizedRoots.some((root) => {
    const rel = path.relative(root, realTarget);
    return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  });

  if (!inside) {
    throw new PathSecurityError(`路径越权：${targetPath} 不在允许的根目录范围内`);
  }

  return realTarget;
}

function resolveRealOrAncestor(p: string, depth = 0): string {
  if (depth > 32) {
    throw new PathSecurityError('非法路径：符号链接层级过深或存在循环');
  }
  let current = p;
  const suffix: string[] = [];
  while (true) {
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(current);
    } catch {
      stat = null;
    }

    if (stat) {
      if (stat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(current);
        const resolvedLink = path.resolve(path.dirname(current), linkTarget);
        const nextPath = suffix.length > 0 ? path.join(resolvedLink, ...suffix) : resolvedLink;
        return resolveRealOrAncestor(nextPath, depth + 1);
      }
      break;
    }

    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  let realBase = current;
  try {
    if (fs.existsSync(current)) {
      realBase = fs.realpathSync(current);
    }
  } catch {
    realBase = current;
  }
  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PathSecurityError';
  }
}
