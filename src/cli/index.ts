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
        const status = getFlag(rest, '--status') as CoreStatus | undefined;
        const search = getFlag(rest, '--search');
        const cards = services.cardService.listCards({ status, search });
        for (const c of cards) {
          console.log(
            `${c.id} [${c.status}] ${c.priority ?? '--'} | ${c.title} (更新于 ${formatDisplayTime(c.updated_at)})`
          );
        }
        return;
      }

      if (action === 'create') {
        const title = rest.find((r) => !r.startsWith('--'));
        if (!title) throw new Error('用法: workbench card create "任务标题" [--priority P1] [--status inbox]');
        const priority = (getFlag(rest, '--priority') ?? null) as Priority;
        const status = (getFlag(rest, '--status') ?? 'planned') as CoreStatus;
        const { card } = services.cardService.createCard({ title, priority, status, source: 'cli' });
        console.log(JSON.stringify(card, null, 2));
        return;
      }

      if (action === 'move') {
        const [cardId, targetStatus] = rest.filter((r) => !r.startsWith('--'));
        if (!cardId || !targetStatus) throw new Error('用法: workbench card move <CARD_ID> <STATUS> [--reason "..."]');
        const reason = getFlag(rest, '--reason');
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
        const cardId = rest[0];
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
        const cardId = rest[0];
        if (!cardId) throw new Error('用法: workbench session start <CARD_ID> [--repo /path/to/repo]');
        const repoPath = getFlag(rest, '--repo');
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
      const file = getFlag(rest, '--file');
      const messages = file ? JSON.parse(fs.readFileSync(file, 'utf-8')) : [];
      const res = await services.slackService.ingestCollectorBatch({ trigger_type: 'manual', messages });
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    if (group === 'export') {
      const projectId = getFlag(rest, '--project');
      const cardId = getFlag(rest, '--card');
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
  } finally {
    services.wbDb.close();
  }
}

function getFlag(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
  return undefined;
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

main().catch((err) => {
  console.error(`错误: ${(err as Error).message}`);
  process.exit(1);
});
