import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { VersionConflictError } from '../src/server/services/card-service.js';

const tempDirs: string[] = [];

function createTestEnv() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-card-test-'));
  tempDirs.push(dir);
  const { services } = createWorkbenchApp({ dataDir: dir, allowedRoots: [dir] });
  return services;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Card Workflows', () => {
  it('defaults new cards to planned and keeps status unchanged on comment', () => {
    const svc = createTestEnv();
    const { card } = svc.cardService.createCard({ title: '检查登录超时问题' });
    expect(card.status).toBe('planned');
    expect(card.planned_at).toBeTruthy();

    svc.cardService.addComment(card.id, '先记录一下日志上下文');
    expect(svc.cardService.getCard(card.id)!.status).toBe('planned');
    svc.wbDb.close();
  });

  it('sorts planned by priority then planned_at desc, and keeps done sort order unchanged after comments', () => {
    const svc = createTestEnv();
    const c1 = svc.cardService.createCard({ title: 'P2 任务', status: 'planned', priority: 'P2' }).card;
    const c2 = svc.cardService.createCard({ title: 'P0 任务', status: 'planned', priority: 'P0' }).card;
    const c3 = svc.cardService.createCard({ title: '无优先级任务', status: 'planned', priority: null }).card;

    const planned = svc.cardService.listCards({ status: 'planned' });
    expect(planned.map((c) => c.id)).toEqual([c2.id, c1.id, c3.id]);

    // Done cards: earlier completed vs later completed
    const d1 = svc.cardService.createCard({
      title: '较早完成',
      status: 'done',
      created_at_override: '2026-01-01T10:00:00.000Z',
    }).card;
    const d2 = svc.cardService.createCard({
      title: '较晚完成',
      status: 'done',
      created_at_override: '2026-01-02T10:00:00.000Z',
    }).card;

    // Adding a comment to d1 MUST NOT move d1 ahead of d2 (Sec 4.2 & 17.2)
    svc.cardService.addComment(d1.id, '补充复盘评论');
    const doneCards = svc.cardService.listCards({ status: 'done' });
    expect(doneCards.map((c) => c.id)).toEqual([d2.id, d1.id]);
    svc.wbDb.close();
  });

  it('enforces idempotent transitions and optimistic lock version conflicts', () => {
    const svc = createTestEnv();
    const { card } = svc.cardService.createCard({ title: '幂等与并发测试', status: 'planned' });

    const r1 = svc.cardService.transitionStatus(card.id, 'in_progress', {
      idempotency_key: 'start-1',
      explicit_user_action: true,
    });
    const r2 = svc.cardService.transitionStatus(card.id, 'in_progress', {
      idempotency_key: 'start-1',
      explicit_user_action: true,
    });
    expect(r1.deduplicated).toBe(false);
    expect(r2.deduplicated).toBe(true);

    // Stale version update must fail with VersionConflictError
    expect(() =>
      svc.cardService.updateCard(card.id, { title: '过期修改', expected_version: 1 })
    ).toThrow(VersionConflictError);

    svc.wbDb.close();
  });
});
