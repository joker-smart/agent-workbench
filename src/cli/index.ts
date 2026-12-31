#!/usr/bin/env node
import fs from 'node:fs';
import { createWorkbenchApp } from '../server/index.js';
import type { CoreStatus, Priority } from '../shared/types.js';
import { formatDisplayTime } from '../shared/time.js';

/**
 * Sec 10.3: Personal Agent Workbench CLI
 * Supports: card create/list/show/move, session start/list, comment add,
 * history, slack scan, import orca, export, backup, health.
 */
async function main() {
  const args = process.argv.slice(2);
  const [group, action, ...rest] = args;

  if (!group || group === '--help' || group === '-h') {
    printHelp();
    process.exit(0);
  }

  const { services } = createWorkbenchApp();

  try {
    if (group === 'card') {
      if (action === 'list') {
        const parsed = parseCliArgs(rest, ['--status', '--search']);
        const status = parsed.flags['--status'] as CoreStatus | undefined;
        const search = parsed.flags['--search'];
        const cards = services.cardService.listCards({ status, search });
        for (const c of cards) {
          console.log(
            `${c.id} [${c.status}] ${c.priority ?? '--'} | ${c.title} (更新于 ${formatDisplayTime(c.updated_at)})`
          );
        }
        return;
      }

      if (action === 'create') {
        const parsed = parseCliArgs(rest, ['--priority', '--status']);
        const title = parsed.positionals[0];
        if (!title) throw new Error('用法: workbench card create "任务标题" [--priority P1] [--status planned]');
        const priority = (parsed.flags['--priority'] ?? null) as Priority;
        const status = (parsed.flags['--status'] ?? 'planned') as CoreStatus;
        const { card } = services.cardService.createCard({ title, priority, status, source: 'cli' });
        console.log(JSON.stringify(card, null, 2));
        return;
      }

      if (action === 'move') {
        const parsed = parseCliArgs(rest, ['--reason']);
        const [cardId, targetStatus] = parsed.positionals;
        if (!cardId || !targetStatus) throw new Error('用法: workbench card move <CARD_ID> <STATUS> [--reason "..."]');
        const reason = parsed.flags['--reason'];
        const res = services.cardService.transitionStatus(cardId, targetStatus as CoreStatus, {
          actor_type: 'user',
          actor_name: '我',
          source: 'cli',
          reason,
          explicit_user_action: true,
        });
        console.log(`已将 ${res.card.id} 移动至 ${res.card.status} (v${res.card.version})`);
        return;
      }

      if (action === 'history') {
        const parsed = parseCliArgs(rest, []);
        const cardId = parsed.positionals[0];
        if (!cardId) throw new Error('用法: workbench card history <CARD_ID>');
        const events = services.cardService.getEvents(cardId);
        for (const e of events) {
          console.log(
            `#${e.sequence} ${formatDisplayTime(e.created_at)} [${e.event_type}] (${e.actor_name}): ${e.reason ?? JSON.stringify(e.new_value)}`
          );
        }
        return;
      }

      if (action === 'comment') {
        const [cardId, ...bodyParts] = rest;
        if (!cardId || bodyParts.length === 0) throw new Error('用法: workbench card comment <CARD_ID> "进展内容"');
        const { event } = services.cardService.addComment(cardId, bodyParts.join(' '), { source: 'cli' });
        console.log(`已记录事件 #${event.sequence}`);
        return;
      }
    }

    if (group === 'session') {
      if (action === 'start') {
        const parsed = parseCliArgs(rest, ['--repo']);
        const cardId = parsed.positionals[0];
        if (!cardId) throw new Error('用法: workbench session start <CARD_ID> [--repo /path/to/repo]');
        const repoPath = parsed.flags['--repo'];
        const res = await services.sessionService.startWorkSession({
          cardId,
          repoPath,
          skipWorktree: !repoPath,
        });
        console.log(JSON.stringify(res.session, null, 2));
        return;
      }
      if (action === 'list') {
        const sessions = services.sessionService.listSessions();
        console.log(JSON.stringify(sessions, null, 2));
        return;
      }
    }

    if (group === 'slack' && action === 'scan') {
      const parsed = parseCliArgs(rest, ['--file']);
      const file = parsed.flags['--file'];
      if (file) {
        const raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
        let messages: unknown = [];
        if (Array.isArray(raw)) {
          messages = raw;
        } else if (raw && typeof raw === 'object' && Array.isArray((raw as { messages?: unknown }).messages)) {
          messages = (raw as { messages: unknown[] }).messages;
        } else {
          throw new Error('Slack 消息文件格式错误：必须为 JSON 数组或包含 messages 数组的对象');
        }
        const res = await services.slackService.ingestCollectorBatch({
          trigger_type: 'manual',
          messages: messages as never[],
        });
        console.log(JSON.stringify(res, null, 2));
        return;
      }

      await services.codexProvider.connectAndProbe(process.cwd());
      const res = await services.slackService.triggerLiveOrEmptyScan({ trigger_type: 'manual' });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (group === 'export') {
      const parsed = parseCliArgs(args.slice(1), ['--project', '--card']);
      const projectId = parsed.flags['--project'];
      const cardId = parsed.flags['--card'];
      const data = services.cardService.exportData({ projectId, cardId });
      console.log(JSON.stringify(data, null, 2));
      return;
    }

    if (group === 'backup') {
      const res = services.backupService.createBackup();
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    printHelp();
    process.exitCode = 1;
  } finally {
    try {
      await services.codexProvider.disconnectGracefully(800);
    } catch {
      // ignore disconnect errors on CLI exit
    }
    services.wbDb.close();
  }
}

export function parseCliArgs(
  args: string[],
  valueFlags: string[]
): { positionals: string[]; flags: Record<string, string | undefined> } {
  const valueFlagSet = new Set(valueFlags);
  const positionals: string[] = [];
  const flags: Record<string, string | undefined> = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      if (eqIdx !== -1) {
        const key = arg.slice(0, eqIdx);
        if (valueFlagSet.has(key)) {
          const val = arg.slice(eqIdx + 1);
          if (!val) {
            throw new Error(`参数 ${key} 缺少取值`);
          }
          flags[key] = val;
          continue;
        }
      } else if (valueFlagSet.has(arg)) {
        const next = args[i + 1];
        if (next === undefined || next.startsWith('--')) {
          throw new Error(`参数 ${arg} 缺少取值`);
        }
        flags[arg] = next;
        i++;
        continue;
      }
    }
    positionals.push(arg);
  }

  return { positionals, flags };
}

function printHelp() {
  console.log(`Personal Agent Workbench CLI

用法:
  npm run cli -- card list [--status planned] [--search 关键词]
  npm run cli -- card create "标题" [--priority P1] [--status planned]
  npm run cli -- card move <CARD_ID> <STATUS> [--reason "..."]
  npm run cli -- card comment <CARD_ID> "进展内容"
  npm run cli -- card history <CARD_ID>
  npm run cli -- session start <CARD_ID> [--repo /path/to/repo]
  npm run cli -- session list
  npm run cli -- slack scan [--file messages.json]
  npm run cli -- export [--project proj-default] [--card CARD-XXXX]
  npm run cli -- backup
`);
}

const normalizedCliEntry = process.argv[1]?.replace(/\\/g, '/');
const isDirectCliRun =
  Boolean(normalizedCliEntry) &&
  (normalizedCliEntry!.endsWith('/cli/index.ts') || normalizedCliEntry!.endsWith('/cli/index.js'));

if (isDirectCliRun) {
  main().catch((err) => {
    console.error(`错误: ${(err as Error).message}`);
    process.exit(1);
  });
}
