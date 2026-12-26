import crypto from 'node:crypto';
import { WorkbenchDatabase } from '../db/database.js';
import { WorkbenchConfig } from '../config.js';
import { nowUtcIso } from '../../shared/time.js';

const MAX_WEBHOOK_BYTES = 1024 * 1024; // 1MB
const REPLAY_WINDOW_SECONDS = 300; // 5 minutes

/**
 * Sec 10.2 & 19.4: Webhook verification (source, HMAC-SHA256 signature, timestamp window, payload size, replay ID).
 */
export class WebhookService {
  constructor(
    private readonly wbDb: WorkbenchDatabase,
    private readonly config: WorkbenchConfig
  ) {}

  public signPayload(rawBody: string, timestampSec: number, replayId: string, source = ''): string {
    if (!this.config.webhookSecret) {
      throw new Error('Webhook 密钥未配置（请设置 WORKBENCH_WEBHOOK_SECRET）');
    }
    return crypto
      .createHmac('sha256', this.config.webhookSecret)
      .update(`${source}.${timestampSec}.${replayId}.${rawBody}`)
      .digest('hex');
  }

  public verifyAndRecord(params: {
    source: string;
    rawBody: string;
    signature: string | undefined;
    timestampHeader: string | undefined;
    replayId: string | undefined;
  }): { ok: true } | { ok: false; statusCode: number; reason: string } {
    if (!this.config.webhookSecret) {
      return this.reject(params.source, 503, 'Webhook 密钥未配置，已拒绝未受保护的 Webhook 请求');
    }
    if (Buffer.byteLength(params.rawBody, 'utf-8') > MAX_WEBHOOK_BYTES) {
      return this.reject(params.source, 413, 'Webhook 请求体超过大小限制');
    }
    if (!params.signature || !params.timestampHeader || !params.replayId) {
      return this.reject(params.source, 401, '缺少必需的 Webhook 签名、时间戳或重放 ID 请求头');
    }
    if (!/^\d+$/.test(params.timestampHeader.trim())) {
      return this.reject(params.source, 401, 'Webhook 时间戳格式非法');
    }

    const ts = Number(params.timestampHeader.trim());
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(ts) || Math.abs(nowSec - ts) > REPLAY_WINDOW_SECONDS) {
      return this.reject(params.source, 401, 'Webhook 时间戳超出允许的时间窗');
    }

    const expectedSig = this.signPayload(params.rawBody, ts, params.replayId, params.source);
    const sigBuf = Buffer.from(params.signature);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return this.reject(params.source, 401, 'Webhook 签名校验失败');
    }

    // Atomic replay check & insert
    const payloadHash = crypto.createHash('sha256').update(params.rawBody).digest('hex');
    const info = this.wbDb.db
      .prepare('INSERT OR IGNORE INTO webhook_receipts (replay_id, source, received_at, payload_hash) VALUES (?, ?, ?, ?)')
      .run(params.replayId, params.source, nowUtcIso(), payloadHash);
    if (info.changes === 0) {
      return this.reject(params.source, 409, `检测到重复的 Webhook 重放 ID：${params.replayId}`);
    }

    return { ok: true };
  }

  private reject(_source: string, statusCode: number, reason: string): { ok: false; statusCode: number; reason: string } {
    return { ok: false, statusCode, reason };
  }
}
