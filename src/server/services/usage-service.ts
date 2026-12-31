import crypto from 'node:crypto';
import type { UsageDailyRow, UsageMetricsRow, UsageModelRow, UsagePayload, UsageSnapshot } from '../../shared/types.js';
import { WorkbenchDatabase } from '../db/database.js';
import { KeychainService } from './keychain.js';

export const USAGE_API_BASE_URL = 'https://sub2api.kurtosys.org/v1/usage';
export const USAGE_SYNC_ENDPOINT = `${USAGE_API_BASE_URL}?days=90&start_date=1970-01-01`;
const MAX_RESPONSE_BYTES = 5 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 25_000;
const BEARER_REGEX = /^Bearer [\x21-\x7e]{1,16384}$/;
const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

export class UsageServiceError extends Error {
  public readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'UsageServiceError';
    this.status = status;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidNumber(value: unknown, optional = false, nonnegative = true): boolean {
  if (optional && (value === null || value === undefined)) return true;
  return typeof value === 'number' && Number.isFinite(value) && (!nonnegative || value >= 0);
}

function isValidSafeCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function isValidIsoDate(dateStr: string): boolean {
  if (!ISO_DATE_REGEX.test(dateStr)) return false;
  const parsed = Date.parse(`${dateStr}T00:00:00Z`);
  if (!Number.isFinite(parsed)) return false;
  return new Date(parsed).toISOString().slice(0, 10) === dateStr;
}

export function validateUsageRow(raw: unknown): UsageMetricsRow {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid usage row');
  }
  const requiredCounts = ['requests', 'input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens'] as const;
  for (const field of requiredCounts) {
    if (!isValidSafeCount(raw[field])) {
      throw new Error(`Invalid usage amount: ${field}`);
    }
  }
  const cacheWrite = raw.cache_write_tokens ?? raw.cache_creation_tokens;
  if (!isValidSafeCount(cacheWrite)) {
    throw new Error('Invalid usage amount: cache_write_tokens');
  }
  if (!isValidNumber(raw.actual_cost, false, true)) {
    throw new Error('Invalid usage amount: actual_cost');
  }
  if (!isValidNumber(raw.cost, true, true) || !isValidNumber(raw.account_cost, true, true)) {
    throw new Error('Invalid usage amount: cost');
  }
  return {
    ...(raw as Record<string, unknown>),
    requests: raw.requests as number,
    input_tokens: raw.input_tokens as number,
    output_tokens: raw.output_tokens as number,
    cache_read_tokens: raw.cache_read_tokens as number,
    cache_write_tokens: cacheWrite,
    total_tokens: raw.total_tokens as number,
    cost: (raw.cost as number | null | undefined) ?? null,
    actual_cost: raw.actual_cost as number,
    account_cost: (raw.account_cost as number | null | undefined) ?? null,
  };
}

export function validateUsageModels(raw: unknown): UsageModelRow[] {
  if (!Array.isArray(raw)) {
    throw new Error('Invalid model rows');
  }
  return raw.map((item) => {
    const row = validateUsageRow(item);
    const model = (item as Record<string, unknown>).model;
    if (typeof model !== 'string') {
      throw new Error('Invalid model name');
    }
    return { ...row, model };
  });
}

export function validateUsagePayload(raw: unknown): UsagePayload {
  if (!isPlainObject(raw) || typeof raw.unit !== 'string' || !/^[A-Z]{3}$/.test(raw.unit)) {
    throw new Error('Invalid usage response');
  }
  if (!isPlainObject(raw.usage)) {
    throw new Error('Invalid usage summary');
  }
  const total = validateUsageRow(raw.usage.total);
  const today = raw.usage.today != null ? validateUsageRow(raw.usage.today) : null;

  for (const k of ['average_duration_ms', 'rpm', 'tpm'] as const) {
    if (!isValidNumber(raw.usage[k], true, true)) {
      throw new Error(`Invalid usage metadata: ${k}`);
    }
  }
  for (const k of ['balance', 'remaining'] as const) {
    if (!isValidNumber(raw[k], true, false)) {
      throw new Error(`Invalid usage metadata: ${k}`);
    }
  }

  // Upstream omits or nulls model_stats / daily_usage for keys with 0 requests
  const rawDaily = raw.daily_usage == null && total.requests === 0 ? [] : raw.daily_usage;
  const rawModels = raw.model_stats == null && total.requests === 0 ? [] : raw.model_stats;

  if (!Array.isArray(rawDaily)) {
    throw new Error('Invalid usage rows');
  }
  const seenDates = new Set<string>();
  const dailyUsage: UsageDailyRow[] = rawDaily.map((item) => {
    const row = validateUsageRow(item);
    const day = (item as Record<string, unknown>).date;
    if (typeof day !== 'string' || !isValidIsoDate(day) || seenDates.has(day)) {
      throw new Error('Invalid or duplicate usage date');
    }
    seenDates.add(day);
    return { ...row, date: day };
  });
  dailyUsage.sort((a, b) => a.date.localeCompare(b.date));

  const modelStats = validateUsageModels(rawModels);

  return {
    ...(raw as Record<string, unknown>),
    unit: raw.unit,
    planName: (raw.planName as string | null | undefined) ?? null,
    isValid: (raw.isValid as boolean | null | undefined) ?? null,
    mode: (raw.mode as string | null | undefined) ?? null,
    balance: (raw.balance as number | null | undefined) ?? null,
    remaining: (raw.remaining as number | null | undefined) ?? null,
    usage: {
      total,
      today,
      average_duration_ms: (raw.usage.average_duration_ms as number | null | undefined) ?? null,
      rpm: (raw.usage.rpm as number | null | undefined) ?? null,
      tpm: (raw.usage.tpm as number | null | undefined) ?? null,
    },
    daily_usage: dailyUsage,
    model_stats: modelStats,
  };
}

export type FetchLike = typeof fetch;

export class UsageService {
  private readonly wbDb: WorkbenchDatabase;
  private readonly fetchImpl: FetchLike;
  private readonly keychain: KeychainService;

  constructor(wbDb: WorkbenchDatabase, fetchImpl: FetchLike = fetch, keychain?: KeychainService) {
    this.wbDb = wbDb;
    this.fetchImpl = fetchImpl;
    this.keychain = keychain ?? new KeychainService();
  }

  private hashApiKey(apiKey: string): string {
    return crypto.createHash('sha256').update(apiKey).digest('hex');
  }

  private credentialRefForHash(hash: string): string {
    return `workbench:usage_api_key:${hash.slice(0, 16)}`;
  }

  public listKeyIds(): number[] {
    const rows = this.wbDb.db
      .prepare('SELECT id FROM api_usage_snapshots ORDER BY id ASC')
      .all() as Array<{ id: number }>;
    return rows.map((r) => Number(r.id));
  }

  public getSnapshot(keyId: number): UsageSnapshot | null {
    const row = this.wbDb.db
      .prepare('SELECT id, payload, fetched_at FROM api_usage_snapshots WHERE id = ?')
      .get(keyId) as { id: number; payload: string; fetched_at: string } | undefined;
    if (!row) return null;
    return {
      id: Number(row.id),
      usage: JSON.parse(row.payload) as UsagePayload,
      fetched_at: row.fetched_at,
    };
  }

  public saveUsageSnapshot(apiKey: string, fresh: UsagePayload, fetchedAt: string): UsageSnapshot {
    const apiKeyHash = this.hashApiKey(apiKey);
    const credentialRef = this.credentialRefForHash(apiKeyHash);
    this.keychain.setSecret(credentialRef, apiKey);

    return this.wbDb.transaction(() => {
      const previous = this.wbDb.db
        .prepare('SELECT id, payload, fetched_at FROM api_usage_snapshots WHERE api_key_hash = ?')
        .get(apiKeyHash) as { id: number; payload: string; fetched_at: string } | undefined;

      if (previous && previous.fetched_at >= fetchedAt) {
        return {
          id: Number(previous.id),
          usage: JSON.parse(previous.payload) as UsagePayload,
          fetched_at: previous.fetched_at,
        };
      }

      const dailyMap = new Map<string, UsageDailyRow>();
      if (previous) {
        const archived = JSON.parse(previous.payload) as UsagePayload;
        if (archived.unit !== fresh.unit) {
          throw new UsageServiceError(500, 'Usage currency changed');
        }
        for (const row of archived.daily_usage) {
          dailyMap.set(row.date, row);
        }
      }
      // Keep archived days missing from upstream; overwrite matching dates with fresh data
      for (const row of fresh.daily_usage) {
        dailyMap.set(row.date, row);
      }

      const mergedDaily = Array.from(dailyMap.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, row]) => row);
      const merged: UsagePayload = { ...fresh, daily_usage: mergedDaily };
      const serialized = JSON.stringify(merged);

      this.wbDb.db
        .prepare(
          `INSERT INTO api_usage_snapshots (api_key_hash, credential_ref, payload, fetched_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(api_key_hash) DO UPDATE SET credential_ref = excluded.credential_ref, payload = excluded.payload, fetched_at = excluded.fetched_at`
        )
        .run(apiKeyHash, credentialRef, serialized, fetchedAt);

      const saved = this.wbDb.db
        .prepare('SELECT id FROM api_usage_snapshots WHERE api_key_hash = ?')
        .get(apiKeyHash) as { id: number };

      return {
        id: Number(saved.id),
        usage: merged,
        fetched_at: fetchedAt,
      };
    });
  }

  public async syncWithAuthHeader(authHeader: string): Promise<UsageSnapshot> {
    if (!BEARER_REGEX.test(authHeader)) {
      throw new UsageServiceError(401, 'A valid Bearer Key is required');
    }
    const fetchedAt = new Date().toISOString();
    const fresh = await this.fetchUpstream(authHeader, USAGE_SYNC_ENDPOINT, validateUsagePayload);
    return this.saveUsageSnapshot(authHeader.slice(7), fresh, fetchedAt);
  }

  public async syncSavedKey(keyId: number): Promise<UsageSnapshot> {
    const authHeader = this.getSavedAuthHeader(keyId);
    const fetchedAt = new Date().toISOString();
    const fresh = await this.fetchUpstream(authHeader, USAGE_SYNC_ENDPOINT, validateUsagePayload);
    return this.saveUsageSnapshot(authHeader.slice(7), fresh, fetchedAt);
  }

  public async fetchModelsForRange(keyId: number, startDate: string, endDate: string): Promise<UsageModelRow[]> {
    if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || startDate > endDate) {
      throw new UsageServiceError(400, 'Invalid date range');
    }
    const authHeader = this.getSavedAuthHeader(keyId);
    const qs = new URLSearchParams({ days: '1', start_date: startDate, end_date: endDate });
    const url = `${USAGE_API_BASE_URL}?${qs.toString()}`;
    return this.fetchUpstream(authHeader, url, (raw) => {
      if (!isPlainObject(raw)) {
        throw new Error('Invalid usage response');
      }
      if (!('model_stats' in raw) && !isPlainObject(raw.usage)) {
        throw new Error('Invalid usage response');
      }
      return validateUsageModels(raw.model_stats ?? []);
    });
  }

  private getSavedAuthHeader(keyId: number): string {
    const row = this.wbDb.db
      .prepare('SELECT api_key_hash, credential_ref FROM api_usage_snapshots WHERE id = ?')
      .get(keyId) as { api_key_hash: string; credential_ref: string | null } | undefined;
    if (!row) {
      throw new UsageServiceError(404, 'Saved key not found');
    }
    const ref = row.credential_ref || this.credentialRefForHash(row.api_key_hash);
    const secret = this.keychain.getSecret(ref);
    if (!secret) {
      throw new UsageServiceError(404, 'Saved key credential not found in keychain');
    }
    return `Bearer ${secret}`;
  }

  private async fetchUpstream<T>(authHeader: string, url: string, parse: (raw: unknown) => T): Promise<T> {
    if (!BEARER_REGEX.test(authHeader)) {
      throw new UsageServiceError(401, 'A valid Bearer Key is required');
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: authHeader,
          Accept: 'application/json',
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        throw new UsageServiceError(502, 'Upstream redirect rejected');
      }
      if (!response.ok) {
        const status = response.status >= 400 && response.status <= 599 ? response.status : 502;
        throw new UsageServiceError(status, 'Upstream request failed');
      }

      const contentLengthHeader = response.headers?.get?.('content-length');
      if (contentLengthHeader) {
        const declaredLength = Number(contentLengthHeader);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_RESPONSE_BYTES) {
          controller.abort();
          throw new UsageServiceError(502, 'Upstream response is too large');
        }
      }

      let buf: Buffer;
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let totalBytes = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              totalBytes += value.byteLength;
              if (totalBytes > MAX_RESPONSE_BYTES) {
                try {
                  await reader.cancel();
                } catch {
                  // ignore
                }
                controller.abort();
                throw new UsageServiceError(502, 'Upstream response is too large');
              }
              chunks.push(value);
            }
          }
        } finally {
          reader.releaseLock();
        }
        buf = Buffer.concat(chunks, totalBytes);
      } else {
        buf = Buffer.from(await response.arrayBuffer());
        if (buf.byteLength > MAX_RESPONSE_BYTES) {
          throw new UsageServiceError(502, 'Upstream response is too large');
        }
      }

      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(buf.toString('utf8'));
      } catch {
        throw new UsageServiceError(502, 'Incomplete or invalid upstream usage data');
      }

      try {
        return parse(parsedJson);
      } catch {
        throw new UsageServiceError(502, 'Incomplete or invalid upstream usage data');
      }
    } catch (err) {
      if (err instanceof UsageServiceError) {
        throw err;
      }
      throw new UsageServiceError(502, 'Unable to connect to the usage endpoint');
    } finally {
      clearTimeout(timer);
    }
  }
}
