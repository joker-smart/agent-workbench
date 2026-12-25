import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';

const tempDirs: string[] = [];

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-bk-test-'));
  tempDirs.push(dir);
  const { services } = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
  return { dir, services };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Backup Integrity & 1000-Card Performance', () => {
  it('rejects tampered backup without overwriting live data', () => {
    const { services } = createTestEnv();
    const { card } = services.cardService.createCard({ title: '备份前核心卡片', status: 'planned' });
    const backup = services.backupService.createBackup();

    const backupDbFile = path.join(backup.backupDir, backup.manifest.db_filename);
    fs.appendFileSync(backupDbFile, 'TAMPERED');

    expect(() => services.backupService.restoreBackup(backup.backupDir)).toThrow(/校验失败/);
    expect(services.cardService.getCard(card.id)!.title).toBe('备份前核心卡片');
    services.wbDb.close();
  });

  it('loads and searches 1000 cards well under 1000ms', () => {
    const { services } = createTestEnv();
    services.wbDb.transaction(() => {
      for (let i = 0; i < 1000; i++) {
        services.wbDb.db
          .prepare(
            `INSERT INTO cards (
              id, project_id, board_id, title, summary, description, status, priority,
              created_at, updated_at, planned_at, last_event_sequence, version
            ) VALUES (?, 'proj-default', 'board-default', ?, ?, '', 'planned', ?, ?, ?, ?, 1, 1)`
          )
          .run(
            `CARD-PERF-${String(i).padStart(4, '0')}`,
            `性能基准任务 #${i} ${i === 777 ? '目标关键词X99' : ''}`,
            `摘要内容 ${i}`,
            i % 4 === 0 ? 'P0' : i % 4 === 1 ? 'P1' : 'P2',
            '2026-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z',
            '2026-01-01T00:00:00.000Z'
          );
      }
    });

    const t0 = performance.now();
    const all = services.cardService.listCards({ boardId: 'board-default' });
    const loadMs = performance.now() - t0;

    const t1 = performance.now();
    const found = services.cardService.listCards({ boardId: 'board-default', search: '目标关键词X99' });
    const searchMs = performance.now() - t1;

    expect(all).toHaveLength(1000);
    expect(found).toHaveLength(1);
    expect(loadMs).toBeLessThan(1000);
    expect(searchMs).toBeLessThan(1000);
    services.wbDb.close();
  });
});
