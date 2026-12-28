import { describe, expect, it } from 'vitest';
import {
  parseNaturalLanguageStatusIntent,
  validateStatusTransition,
} from '../src/shared/state-machine.js';

describe('State Transition Matrix (Sec 17.3)', () => {
  it('forbids Agent from moving directly from in_progress to done', () => {
    const res = validateStatusTransition('in_progress', 'done', {
      actorType: 'agent',
      hasCompletionEvidence: true,
      allowAgentAcceptReview: true,
    });
    expect(res.allowed).toBe(false);
  });

  it('allows Agent to move from in_progress to pending_review', () => {
    const res = validateStatusTransition('in_progress', 'pending_review', {
      actorType: 'agent',
      hasCompletionEvidence: true,
    });
    expect(res.allowed).toBe(true);
  });

  it('blocks Agent from accepting pending_review when board setting is off (default)', () => {
    const res = validateStatusTransition('pending_review', 'done', {
      actorType: 'agent',
      hasCompletionEvidence: true,
      allowAgentAcceptReview: false,
    });
    expect(res.allowed).toBe(false);
  });

  it('allows Agent to accept pending_review only when board setting is on AND evidence exists', () => {
    expect(
      validateStatusTransition('pending_review', 'done', {
        actorType: 'agent',
        hasCompletionEvidence: true,
        allowAgentAcceptReview: true,
      }).allowed
    ).toBe(true);

    expect(
      validateStatusTransition('pending_review', 'done', {
        actorType: 'agent',
        hasCompletionEvidence: false,
        allowAgentAcceptReview: true,
      }).allowed
    ).toBe(false);
  });

  it('only allows user to reopen done/canceled cards to planned', () => {
    expect(validateStatusTransition('done', 'planned', { actorType: 'agent' }).allowed).toBe(false);
    expect(validateStatusTransition('done', 'planned', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);
    expect(validateStatusTransition('canceled', 'planned', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);
  });

  it('allows explicit user action to close planned/blocked directly to done, while forbidding agent or non-explicit transitions', () => {
    expect(validateStatusTransition('planned', 'done', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);
    expect(validateStatusTransition('blocked', 'done', { actorType: 'user', explicitUserAction: true }).allowed).toBe(true);
    expect(validateStatusTransition('planned', 'done', { actorType: 'user', explicitUserAction: false }).allowed).toBe(false);
    expect(validateStatusTransition('blocked', 'done', { actorType: 'user', explicitUserAction: false }).allowed).toBe(false);
    expect(validateStatusTransition('planned', 'done', { actorType: 'agent' }).allowed).toBe(false);
    expect(validateStatusTransition('blocked', 'done', { actorType: 'agent' }).allowed).toBe(false);
  });
});

describe('Natural Language Status Intent Parser (Sec 17.3 & 20 #18)', () => {
  it('recognizes explicit start intent', () => {
    const res = parseNaturalLanguageStatusIntent('开始修复这个 bug', 'planned');
    expect(res.intent).toBe('start');
    expect(res.target_status).toBe('in_progress');
    expect(res.requires_confirmation).toBe(false);
  });

  it('treats read-only analysis requests as read_only without status change', () => {
    const res = parseNaturalLanguageStatusIntent('先看看原因，不要修改代码', 'planned');
    expect(res.intent).toBe('read_only');
    expect(res.target_status).toBeNull();
  });

  it('treats ambiguous completion as confirmation suggestion only', () => {
    const res = parseNaturalLanguageStatusIntent('应该可以，先这样吧', 'pending_review');
    expect(res.intent).toBe('ambiguous_complete');
    expect(res.requires_confirmation).toBe(true);
  });

  it('blocks completion on negated phrases', () => {
    const res = parseNaturalLanguageStatusIntent('不要完成，先别关闭这个任务', 'pending_review');
    expect(res.intent).toBe('negated_complete');
    expect(res.target_status).toBeNull();
  });

  it('allows explicit complete intent from pending_review', () => {
    const res = parseNaturalLanguageStatusIntent('验收通过，完成了', 'pending_review');
    expect(res.intent).toBe('complete');
    expect(res.target_status).toBe('done');
    expect(res.requires_confirmation).toBe(false);
  });

  it('refuses auto-transition for quoted or external text', () => {
    const res = parseNaturalLanguageStatusIntent('> 他说：开始修复吧', 'planned');
    expect(res.requires_confirmation).toBe(true);
    expect(res.target_status).toBeNull();
  });
});
