import type {
  BoardAutoTransitionConfig,
  CoreStatus,
  NaturalLanguageIntentResult,
  StatusIntentType,
} from './types.js';

export const CORE_STATUSES: CoreStatus[] = [
  'planned',
  'in_progress',
  'pending_review',
  'blocked',
  'done',
  'canceled',
];

export const DEFAULT_BOARD_COLUMNS = [
  { status: 'planned' as CoreStatus, label: '已计划', visible: true, order: 0, display_mode: 'column' as const },
  { status: 'in_progress' as CoreStatus, label: '进行中', visible: true, order: 1, display_mode: 'column' as const },
  { status: 'pending_review' as CoreStatus, label: '待验收', visible: true, order: 2, display_mode: 'column' as const },
  { status: 'blocked' as CoreStatus, label: '阻塞中', visible: true, order: 3, display_mode: 'column' as const },
  { status: 'done' as CoreStatus, label: '已完成', visible: true, order: 4, display_mode: 'column' as const },
  { status: 'canceled' as CoreStatus, label: '已取消', visible: false, order: 5, display_mode: 'entry' as const },
];

export const DEFAULT_AUTO_TRANSITIONS: BoardAutoTransitionConfig = {
  auto_in_progress_on_agent_start: true,
  auto_pending_review_on_agent_complete: true,
  auto_done_on_user_complete_intent: true,
  allow_agent_accept_review: false,
};

export interface TransitionRule {
  allowed: boolean;
  requiresConfirmation: boolean;
  reason?: string;
}

export function validateStatusTransition(
  from: CoreStatus,
  to: CoreStatus,
  options: {
    actorType: 'user' | 'agent' | 'system' | 'slack_collector';
    hasCompletionEvidence?: boolean;
    allowAgentAcceptReview?: boolean;
    explicitUserAction?: boolean;
  }
): TransitionRule {
  if (from === to) {
    return { allowed: true, requiresConfirmation: false, reason: 'idempotent_same_status' };
  }

  const openStatuses: CoreStatus[] = ['planned', 'in_progress', 'pending_review', 'blocked'];
  if (to === 'canceled' && openStatuses.includes(from)) {
    if (options.actorType !== 'user' || !options.explicitUserAction) {
      return { allowed: false, requiresConfirmation: true, reason: '只有用户明确取消才允许进入已取消' };
    }
    return { allowed: true, requiresConfirmation: true };
  }

  if ((from === 'done' || from === 'canceled') && to === 'planned') {
    if (options.actorType !== 'user' || !options.explicitUserAction) {
      return { allowed: false, requiresConfirmation: true, reason: '只有用户可以重新打开已完成或已取消的任务' };
    }
    return { allowed: true, requiresConfirmation: true };
  }

  switch (from) {
    case 'planned':
      if (to === 'in_progress') {
        return { allowed: true, requiresConfirmation: !options.explicitUserAction };
      }
      if (to === 'blocked' && ((options.explicitUserAction && options.actorType === 'user') || options.actorType === 'slack_collector')) {
        return { allowed: true, requiresConfirmation: false };
      }
      if (to === 'done' && options.explicitUserAction && (options.actorType === 'user' || options.actorType === 'slack_collector')) {
        return { allowed: true, requiresConfirmation: options.actorType === 'user' };
      }
      return { allowed: false, requiresConfirmation: true, reason: `非法状态转换：${from} -> ${to}` };

    case 'in_progress':
      if (to === 'blocked') {
        return { allowed: true, requiresConfirmation: false };
      }
      if (to === 'pending_review') {
        return { allowed: true, requiresConfirmation: false };
      }
      if (to === 'planned' && options.explicitUserAction && options.actorType === 'user') {
        return { allowed: true, requiresConfirmation: false };
      }
      if (to === 'done') {
        if (options.actorType === 'agent') {
          return {
            allowed: false,
            requiresConfirmation: true,
            reason: 'Agent 报告完成后必须先进入待验收，不能直接标记为已完成',
          };
        }
        if (options.explicitUserAction && (options.actorType === 'user' || options.actorType === 'slack_collector')) {
          return { allowed: true, requiresConfirmation: options.actorType === 'user' };
        }
        return { allowed: false, requiresConfirmation: true, reason: '请先进入待验收或由用户明确完成' };
      }
      return { allowed: false, requiresConfirmation: true, reason: `非法状态转换：${from} -> ${to}` };

    case 'blocked':
      if (to === 'in_progress') {
        return { allowed: true, requiresConfirmation: false };
      }
      if (to === 'planned' && options.explicitUserAction && options.actorType === 'user') {
        return { allowed: true, requiresConfirmation: false };
      }
      if (to === 'done' && options.explicitUserAction && (options.actorType === 'user' || options.actorType === 'slack_collector')) {
        return { allowed: true, requiresConfirmation: options.actorType === 'user' };
      }
      return { allowed: false, requiresConfirmation: true, reason: `非法状态转换：${from} -> ${to}` };

    case 'pending_review':
      if (to === 'done') {
        if (options.actorType === 'agent') {
          if (!options.allowAgentAcceptReview) {
            return {
              allowed: false,
              requiresConfirmation: true,
              reason: '当前看板未开启“允许 Agent 完成验收”设置',
            };
          }
          if (!options.hasCompletionEvidence) {
            return {
              allowed: false,
              requiresConfirmation: true,
              reason: '待验收卡片缺少完成证据，Agent 无法自动验收',
            };
          }
          return { allowed: true, requiresConfirmation: false };
        }
        if (options.actorType !== 'user' && !(options.actorType === 'slack_collector' && options.explicitUserAction)) {
          return {
            allowed: false,
            requiresConfirmation: true,
            reason: '仅用户本人（或经授权且具备完成证据的 Agent）可将待验收卡片标记为已完成',
          };
        }
        return { allowed: true, requiresConfirmation: options.actorType === 'user' };
      }
      if (to === 'in_progress') {
        return { allowed: true, requiresConfirmation: false };
      }
      if (to === 'blocked') {
        return { allowed: true, requiresConfirmation: false };
      }
      return { allowed: false, requiresConfirmation: true, reason: `非法状态转换：${from} -> ${to}` };

    case 'done':
    case 'canceled':
      return { allowed: false, requiresConfirmation: true, reason: `非法状态转换：${from} -> ${to}，请先重新打开到已计划` };
  }
}

export function parseNaturalLanguageStatusIntent(
  rawText: string,
  currentStatus: CoreStatus,
  options?: { isQuotedOrExternal?: boolean }
): NaturalLanguageIntentResult {
  const text = rawText.trim();
  if (!text || options?.isQuotedOrExternal) {
    return {
      raw_text: rawText,
      intent: 'none',
      confidence: 0,
      requires_confirmation: true,
      target_status: null,
      extracted_reason: null,
      explanation: options?.isQuotedOrExternal ? '外部或引用文本不触发状态流转' : '空消息',
    };
  }

  if (/^>\s*/m.test(text) || /(他说|她说|对方说|客户说|引用)[：:]/i.test(text)) {
    return {
      raw_text: rawText,
      intent: 'none',
      confidence: 0.3,
      requires_confirmation: true,
      target_status: null,
      extracted_reason: null,
      explanation: '包含引用他人话语，仅显示确认建议，不自动流转',
    };
  }

  if (/(不要完成|不要标记完成|别标记完成|先别关闭|别关闭|先不要完成|先不完成|暂不完成|不要关|不要通过验收|别通过验收|先别验收|还没完成|还没好|不算完成)/i.test(text)) {
    return {
      raw_text: rawText,
      intent: 'negated_complete',
      confidence: 0.95,
      requires_confirmation: false,
      target_status: null,
      extracted_reason: null,
      explanation: '检测到否定完成表达，阻止关闭任务',
    };
  }

  if (/(先分析|请分析|给建议|看看原因|看看这个问题|不要修改|别改代码|只读|先看下|帮我看看)/i.test(text)) {
    return {
      raw_text: rawText,
      intent: 'read_only',
      confidence: 0.92,
      requires_confirmation: false,
      target_status: null,
      extracted_reason: null,
      explanation: '只读分析意图，保持当前状态不变',
    };
  }

  if (/(应该可以|先这样|差不多了|看起来行|大致可以|好像没问题)/i.test(text)) {
    return {
      raw_text: rawText,
      intent: 'ambiguous_complete',
      confidence: 0.55,
      requires_confirmation: true,
      target_status: 'done',
      extracted_reason: null,
      explanation: '表达较为含糊，仅生成完成确认建议，不直接关闭任务',
    };
  }

  const matched: Array<{ intent: StatusIntentType; target: CoreStatus; reason: string | null }> = [];

  if (/(开始实施|开始修复|执行这个任务|开始干|动手改|开始做这个|开始执行)/i.test(text)) {
    matched.push({ intent: 'start', target: 'in_progress', reason: '用户明确表达开始实施' });
  }
  if (/(卡住了|等待权限|阻塞了|等.+确认|被.+阻塞)/i.test(text)) {
    matched.push({ intent: 'block', target: 'blocked', reason: text });
  }
  if (/(继续执行|解除阻塞|可以继续了|恢复执行)/i.test(text)) {
    matched.push({ intent: 'resume', target: 'in_progress', reason: '用户明确表达恢复执行' });
  }
  if (/(完成了|验收通过|关闭任务|标记完成|通过验收)/i.test(text)) {
    matched.push({ intent: 'complete', target: 'done', reason: '用户明确验收通过' });
  }
  if (/(取消任务|取消这个任务|不做了|作废)/i.test(text)) {
    matched.push({ intent: 'cancel', target: 'canceled', reason: '用户明确取消任务' });
  }
  if (/(重新打开|重启任务|再打开)/i.test(text)) {
    matched.push({ intent: 'reopen', target: 'planned', reason: '用户明确重新打开任务' });
  }

  if (matched.length === 0) {
    return {
      raw_text: rawText,
      intent: 'none',
      confidence: 0,
      requires_confirmation: false,
      target_status: null,
      extracted_reason: null,
      explanation: '未检测到状态流转意图',
    };
  }

  if (matched.length > 1) {
    return {
      raw_text: rawText,
      intent: matched[0].intent,
      confidence: 0.4,
      requires_confirmation: true,
      target_status: matched[0].target,
      extracted_reason: null,
      explanation: '同时包含多个潜在冲突意图，仅显示确认卡片',
    };
  }

  const single = matched[0];
  const requiresConfirmation =
    single.intent === 'cancel' ||
    single.intent === 'reopen' ||
    (single.intent === 'complete' && currentStatus !== 'pending_review');

  return {
    raw_text: rawText,
    intent: single.intent,
    confidence: 0.9,
    requires_confirmation: requiresConfirmation,
    target_status: single.target,
    extracted_reason: single.reason,
    explanation: single.reason ?? `识别到意图：${single.intent}`,
  };
}
