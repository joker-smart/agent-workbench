import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WorkbenchDatabase } from '../src/server/db/database.js';
import { UsageService, UsageServiceError, validateUsagePayload } from '../src/server/services/usage-service.js';
import { createWorkbenchApp } from '../src/server/index.js';
import type { UsagePayload } from '../src/shared/types.js';

function makeTempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'wb-usage-test-'));
}

function makeSamplePayload(overrides?: Partial<UsagePayload>): UsagePayload {
  return {
    unit: 'USD',
    planName: 'Pro',
    isValid: true,
    mode: 'unrestricted',
    balance: 100,
    remaining: 95,
    usage: {
      total: {
        requests: 12,
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 2000,
        cache_write_tokens: 100,
        total_tokens: 3600,
        cost: 1.5,
        actual_cost: 1.2,
        account_cost: 1.2,
      },
      today: {
        requests: 2,
        input_tokens: 200,
        output_tokens: 100,
        cache_read_tokens: 400,
        cache_write_tokens: 0,
        total_tokens: 700,
        cost: 0.3,
        actual_cost: 0.25,
        account_cost: 0.25,
      },
      average_duration_ms: 1450,
      rpm: 3,
      tpm: 1200,
    },
    daily_usage: [
      {
        date: '2026-12-26',
        requests: 10,
        input_tokens: 800,
        output_tokens: 400,
        cache_read_tokens: 1600,
        cache_write_tokens: 100,
        total_tokens: 2900,
        cost: 1.2,
        actual_cost: 0.95,
        account_cost: 0.95,
      },
      {
        date: '2026-12-27',
        requests: 2,
        input_tokens: 200,
        output_tokens: 100,
        cache_read_tokens: 400,
        cache_write_tokens: 0,
        total_tokens: 700,
        cost: 0.3,
        actual_cost: 0.25,
        account_cost: 0.25,
      },
    ],
    model_stats: [
      {
        model: 'claude-sonnet-4-5',
        requests: 12,
        input_tokens: 1000,
        output_tokens: 500,
        cache_read_tokens: 2000,
        cache_write_tokens: 100,
        total_tokens: 3600,
        cost: 1.5,
        actual_cost: 1.2,
        account_cost: 1.2,
      },
    ],
    ...overrides,
  };
}

describe('UsageService & /api/usage routes', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('validates payloads and merges archived daily usage without losing older dates', () => {
    const dir = makeTempDir();
    const wbDb = new WorkbenchDatabase(path.join(dir, 'wb.sqlite3'), path.join(dir, 'backups'));
    cleanups.push(() => {
      wbDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const svc = new UsageService(wbDb);
    const first = makeSamplePayload();
    const snap1 = svc.saveUsageSnapshot('sk-test-key-1', first, '2026-12-27T10:00:00.000Z');
    expect(snap1.id).toBe(1);
    expect(svc.listKeyIds()).toEqual([1]);

    // Second sync omits 2026-12-26 and updates 2026-12-27 + adds 2026-12-28
    const second = makeSamplePayload({
      daily_usage: [
        {
          date: '2026-12-27',
          requests: 5,
          input_tokens: 500,
          output_tokens: 200,
          cache_read_tokens: 800,
          cache_write_tokens: 0,
          total_tokens: 1500,
          cost: 0.6,
          actual_cost: 0.5,
          account_cost: 0.5,
        },
        {
          date: '2026-12-28',
          requests: 1,
          input_tokens: 100,
          output_tokens: 50,
          cache_read_tokens: 200,
          cache_write_tokens: 0,
          total_tokens: 350,
          cost: 0.15,
          actual_cost: 0.12,
          account_cost: 0.12,
        },
      ],
    });
    const snap2 = svc.saveUsageSnapshot('sk-test-key-1', second, '2026-12-28T10:00:00.000Z');
    expect(snap2.id).toBe(1);
    expect(snap2.usage.daily_usage.map((d) => d.date)).toEqual(['2026-12-26', '2026-12-27', '2026-12-28']);
    expect(snap2.usage.daily_usage[1].requests).toBe(5);
  });

  it('rejects redirects and invalid keys on upstream sync', async () => {
    const dir = makeTempDir();
    const wbDb = new WorkbenchDatabase(path.join(dir, 'wb.sqlite3'), path.join(dir, 'backups'));
    cleanups.push(() => {
      wbDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const redirectFetch = async () => new Response(null, { status: 302, headers: { location: 'https://evil.example' } });
    const svc = new UsageService(wbDb, redirectFetch as typeof fetch);

    await expect(svc.syncWithAuthHeader('invalid')).rejects.toThrow(UsageServiceError);
    await expect(svc.syncWithAuthHeader('Bearer sk-valid-key')).rejects.toMatchObject({
      status: 502,
    });
  });

  it('supports zero-request payloads and normalizes cache_creation_tokens', () => {
    const raw = {
      unit: 'USD',
      usage: {
        total: {
          requests: 0,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_creation_tokens: 0,
          total_tokens: 0,
          actual_cost: 0,
        },
      },
    };
    const parsed = validateUsagePayload(raw);
    expect(parsed.daily_usage).toEqual([]);
    expect(parsed.model_stats).toEqual([]);
    expect(parsed.usage.total.cache_write_tokens).toBe(0);
  });

  it('exposes /api/usage endpoints over HTTP without leaking API keys', async () => {
    const dir = makeTempDir();
    const { app, services } = createWorkbenchApp({ dataDir: dir });
    const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const baseUrl = `http://127.0.0.1:${port}`;
    cleanups.push(() => {
      server.close();
      services.wbDb.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Seed one snapshot directly
    services.usageService.saveUsageSnapshot('sk-secret-do-not-leak', makeSamplePayload(), '2026-12-28T08:00:00.000Z');

    const keysRes = await fetch(`${baseUrl}/api/usage/keys`);
    expect(keysRes.status).toBe(200);
    expect(keysRes.headers.get('cache-control')).toBe('no-store');
    expect(await keysRes.json()).toEqual({ keys: [1] });

    const snapRes = await fetch(`${baseUrl}/api/usage/keys/1`);
    expect(snapRes.status).toBe(200);
    const bodyText = await snapRes.text();
    expect(bodyText).not.toContain('sk-secret-do-not-leak');
    const snap = JSON.parse(bodyText) as { id: number; usage: UsagePayload };
    expect(snap.id).toBe(1);
    expect(snap.usage.unit).toBe('USD');

    const badRangeRes = await fetch(`${baseUrl}/api/usage/keys/1/models?start_date=2026-12-28&end_date=2026-12-20`);
    expect(badRangeRes.status).toBe(400);
  });
});
