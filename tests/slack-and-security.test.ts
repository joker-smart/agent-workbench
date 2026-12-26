import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorkbenchApp } from '../src/server/index.js';
import { assertPathInsideAllowedRoots, PathSecurityError } from '../src/server/config.js';

const tempDirs: string[] = [];
const openDbs: Array<{ close: () => void }> = [];

function createTestEnv(overrides?: { webhookSecret?: string }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sec-test-'));
  tempDirs.push(dir);
  const { app, services } = createWorkbenchApp({
    dataDir: dir,
    allowedRoots: [dir],
    webhookSecret: overrides?.webhookSecret ?? 'test-webhook-secret-xyz',
  });
  openDbs.push(services.wbDb);
  return { dir, app, services };
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()!.close();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Slack Ingestion, Redaction, Profile Isolation & Security (Sec 6, 11, 19, 20 #1, #12-#16)', () => {
  it('splits multi-item direct @ message into 2 cards and filters CC/noise/greetings', async () => {
    const { services } = createTestEnv();

    const res = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000001.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 1. 修复订单支付超时重试 Bug 2. 补充退款接口单元测试',
          permalink: 'https://example.slack.com/archives/C1/p1700000001000100',
          mentions_user: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000002.000100',
          sender_id: 'U3',
          sender_name: '李四',
          text: 'CC @me 同步一下本周发布排期',
          cc_only: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000003.000100',
          sender_id: 'U4',
          sender_name: '王五',
          text: '收到谢谢👍',
          mentions_user: true,
        },
      ],
    });

    expect(res.cards_created).toBe(2);
    expect(res.skipped).toBe(2);

    // Verify Slack cards are created directly in 'planned' with inferred priority
    const createdCards = res.created_card_ids.map((id) => services.cardService.getCard(id)!);
    expect(createdCards.every((c) => c.status === 'planned')).toBe(true);
    expect(createdCards[0].priority).toBe('P1'); // "修复订单支付超时重试 Bug" -> P1
    expect(createdCards[1].priority).toBe('P2'); // "补充退款接口单元测试" -> P2

    // Replay same batch -> 0 new cards created (idempotent)
    const replay = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C1',
          channel_type: 'channel',
          message_ts: '1700000001.000100',
          sender_id: 'U2',
          sender_name: '张三',
          text: '@me 1. 修复订单支付超时重试 Bug 2. 补充退款接口单元测试',
          mentions_user: true,
        },
      ],
    });
    expect(replay.cards_created).toBe(0);
    expect(replay.deduped).toBe(1);
    services.wbDb.close();
  });

  it('redacts secrets before model prompt and blocks prohibited channels/DMs from remote API', async () => {
    const { services } = createTestEnv();

    // Enable remote API on Slack profile with explicit policy confirmation
    services.boardService.updateModelProfile('profile-slack-default', {
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-4o-mini',
      allow_remote_api: true,
      remote_policy_acknowledged: true,
      remote_data_policy_known: true,
      api_key: 'sk-fake-slack-key-000000',
    });

    // Sec 20 #13: Codex profile MUST remain untouched
    const codexProfile = services.boardService.getModelProfile('profile-codex-default')!;
    expect(codexProfile.model).toBe('o4-mini');
    expect(codexProfile.base_url).toBe('stdio://codex-app-server');

    // Block channel C-SECRET from remote API
    services.slackService.upsertRemoteRule({
      scope_type: 'channel',
      scope_id: 'C-SECRET',
      scope_label: '#secret-ops',
      allow_remote_api: false,
      reason: '包含生产敏感信息',
    });

    const receivedPrompts: string[] = [];
    const res = await services.slackService.ingestCollectorBatch({
      messages: [
        {
          workspace_id: 'W1',
          channel_id: 'C-SECRET',
          channel_type: 'channel',
          message_ts: '1700000010.000100',
          sender_id: 'U2',
          sender_name: '运维',
          text: '@me 密码:mySecretPass123 请检查生产集群',
          mentions_user: true,
        },
        {
          workspace_id: 'W1',
          channel_id: 'C-ALLOWED',
          channel_type: 'channel',
          message_ts: '1700000011.000100',
          sender_id: 'U2',
          sender_name: '研发',
          text: '@me 修复鉴权问题 token=sk-fake-test-key-000000 联系 user@example.com',
          mentions_user: true,
        },
      ],
      customSummarizer: async (redactedText) => {
        receivedPrompts.push(redactedText);
        return [
          {
            keep: true,
            item_type: 'todo',
            title: '修复鉴权问题',
            summary: '处理鉴权逻辑中的 token 校验',
            next_step: '检查中间件',
            related_refs: [],
            confidence: 0.9,
          },
        ];
      },
    });

    // Blocked channel MUST NOT reach summarizer
    expect(res.queued_local_count).toBe(1);
    expect(receivedPrompts).toHaveLength(1);
    expect(receivedPrompts[0]).not.toContain('sk-fake-test-key-000000');
    expect(receivedPrompts[0]).not.toContain('user@example.com');
    expect(receivedPrompts[0]).toContain('[REDACTED_API_KEY]');
    expect(receivedPrompts[0]).toContain('[REDACTED_EMAIL]');

    // Sec 20 #16: API key and raw secret MUST NOT appear in SQLite (checkpoint WAL first!)
    services.wbDb.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const rawDbText = fs.readFileSync(services.config.dbPath).toString('latin1');
    const walPath = `${services.config.dbPath}-wal`;
    const rawWalText = fs.existsSync(walPath) ? fs.readFileSync(walPath).toString('latin1') : '';
    expect(rawDbText + rawWalText).not.toContain('sk-fake-slack-key-000000');
    expect(rawDbText + rawWalText).not.toContain('mySecretPass123');
    services.wbDb.close();
  });

  it('rejects unsigned/expired/replayed webhooks and path traversal / symlink escapes', () => {
    const { dir, services } = createTestEnv();

    // Webhook checks
    const body = JSON.stringify({ messages: [] });
    const nowSec = Math.floor(Date.now() / 1000);
    const replayId = 'r-1';
    const sig = services.webhookService.signPayload(body, nowSec, replayId, 'slack');

    // Unsigned rejected
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: undefined,
        timestampHeader: String(nowSec),
        replayId,
      }).ok
    ).toBe(false);

    // Expired timestamp rejected
    const expiredTs = nowSec - 600;
    const expiredSig = services.webhookService.signPayload(body, expiredTs, 'r-expired', 'slack');
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: expiredSig,
        timestampHeader: String(expiredTs),
        replayId: 'r-expired',
      }).ok
    ).toBe(false);

    // Cross-source signature rejected
    expect(
      services.webhookService.verifyAndRecord({
        source: 'github',
        rawBody: body,
        signature: sig,
        timestampHeader: String(nowSec),
        replayId: 'r-cross-source',
      }).ok
    ).toBe(false);

    // Valid accepted
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: sig,
        timestampHeader: String(nowSec),
        replayId,
      }).ok
    ).toBe(true);

    // Replay rejected
    expect(
      services.webhookService.verifyAndRecord({
        source: 'slack',
        rawBody: body,
        signature: sig,
        timestampHeader: String(nowSec),
        replayId,
      }).ok
    ).toBe(false);

    // Path traversal rejected
    expect(() => assertPathInsideAllowedRoots(path.join(dir, '..', '..', 'etc', 'passwd'), [dir])).toThrow(
      PathSecurityError
    );

    // Symlink escape rejected
    const escapeLink = path.join(dir, 'escape-link');
    fs.symlinkSync('/etc', escapeLink);
    expect(() => assertPathInsideAllowedRoots(path.join(escapeLink, 'hosts'), [dir])).toThrow(PathSecurityError);

    // Broken symlink escape rejected
    const brokenLink = path.join(dir, 'broken-escape-link');
    fs.symlinkSync('/etc/nonexistent-workbench-target', brokenLink);
    expect(() => assertPathInsideAllowedRoots(brokenLink, [dir])).toThrow(PathSecurityError);

    services.wbDb.close();
  });
});
