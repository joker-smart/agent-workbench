import React, { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  GitBranch,
  Loader2,
  Send,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type { AgentSession, ApprovalMode, Card, ProviderCapabilities, SessionEvent } from '@shared/types';
import { formatDisplayTime } from '@shared/time';
import { api } from '../api/client';
import { MarkdownView } from './MarkdownView';

interface SessionPaneProps {
  session: AgentSession | null;
  card: Card | null;
  capabilities: ProviderCapabilities | null;
  resources: Record<string, unknown> | null;
  drafts: Record<string, string>;
  onDraftChange: (sessionId: string, val: string) => void;
  onRefreshAll: () => void;
  onResizeStart?: (e: React.PointerEvent) => void;
  onCollapse?: () => void;
}

export const SessionPane: React.FC<SessionPaneProps> = ({
  session,
  card,
  capabilities,
  drafts,
  onDraftChange,
  onRefreshAll,
  onResizeStart,
  onCollapse,
}) => {
  const [events, setEvents] = useState<SessionEvent[]>([]);
  const [liveStream, setLiveStream] = useState<{
    reasoning: string;
    tools: string[];
    reply: string;
    pending_approval?: { request_id: number | string; method: string; title: string; detail: string } | null;
  } | null>(null);
  const [modelId, setModelId] = useState<string>(session?.model_id ?? 'o4-mini');
  const [effort, setEffort] = useState<string>(session?.reasoning_effort ?? 'medium');
  const [approvalMode, setApprovalMode] = useState<ApprovalMode>(() => {
    const saved = window.localStorage.getItem('workbench:approval_mode');
    return saved === 'ask' || saved === 'auto' || saved === 'full' ? saved : 'ask';
  });
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [skillQuery, setSkillQuery] = useState<string | null>(null);
  const [skillActiveIdx, setSkillActiveIdx] = useState(0);
  const [sending, setSending] = useState(false);
  const [approving, setApproving] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const onRefreshAllRef = useRef(onRefreshAll);
  onRefreshAllRef.current = onRefreshAll;
  const activeSessionIdRef = useRef<string | null>(session?.id ?? null);
  activeSessionIdRef.current = session?.id ?? null;

  // Initialize modelId and effort only when switching sessions (never overwrite user selection on SSE refresh)
  useEffect(() => {
    if (!session) return;
    const validModels = capabilities?.models ?? [];
    const candidateModel = session.model_id ?? validModels[0]?.id ?? 'o4-mini';
    const resolvedModel =
      validModels.length > 0 && !validModels.some((m) => m.id === candidateModel)
        ? validModels[0].id
        : candidateModel;
    setModelId(resolvedModel);
    setEffort(session.reasoning_effort ?? 'medium');
  }, [session?.id]);

  // Reconcile modelId when capabilities finish loading only if current modelId is invalid
  useEffect(() => {
    const validModels = capabilities?.models ?? [];
    if (validModels.length === 0) return;
    setModelId((prev) => (validModels.some((m) => m.id === prev) ? prev : validModels[0].id));
  }, [capabilities]);

  useEffect(() => {
    let cancelled = false;
    setEvents([]);
    setLiveStream(null);
    setFeedback(null);
    setSelectedSkills([]);
    setSkillQuery(null);

    if (!session) {
      return;
    }
    const sid = session.id;
    if (session.unread_count > 0) {
      api.controlSession(sid, 'mark_read').then(() => {
        if (!cancelled) onRefreshAllRef.current();
      }).catch(() => {});
    }
    api.getSessionEvents(sid).then((res) => {
      if (!cancelled) setEvents(res.events);
    }).catch(() => {});
    api.getLiveStream(sid).then((res) => {
      if (cancelled) return;
      if (res.stream) {
        setLiveStream({
          reasoning: res.stream.reasoning,
          tools: res.stream.tools,
          reply: res.stream.reply,
          pending_approval: res.stream.pending_approval ?? null,
        });
      } else {
        setLiveStream(null);
      }
    }).catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [session?.id]);

  // Subscribe to real-time SSE stream for AI thinking, tool steps, and reply deltas
  useEffect(() => {
    if (!session) return;
    const sid = session.id;
    const es = new EventSource('/api/events/stream');

    const onStream = (e: MessageEvent) => {
      try {
        const data = JSON.parse(e.data) as Record<string, unknown>;
        if (data.session_id !== sid) return;
        const kind = String(data.kind);
        if (kind === 'started') {
          setLiveStream({ reasoning: '', tools: [], reply: '', pending_approval: null });
        } else if (kind === 'reasoning') {
          setLiveStream((prev) => ({
            reasoning: String(data.reasoning ?? ((prev?.reasoning ?? '') + String(data.delta ?? ''))),
            tools: prev?.tools ?? [],
            reply: prev?.reply ?? '',
            pending_approval: prev?.pending_approval ?? null,
          }));
        } else if (kind === 'tool') {
          setLiveStream((prev) => ({
            reasoning: prev?.reasoning ?? '',
            tools: Array.isArray(data.tools) ? (data.tools as string[]) : [...(prev?.tools ?? []), String(data.label ?? '')],
            reply: prev?.reply ?? '',
            pending_approval: prev?.pending_approval ?? null,
          }));
        } else if (kind === 'delta') {
          setLiveStream((prev) => ({
            reasoning: prev?.reasoning ?? '',
            tools: prev?.tools ?? [],
            reply: String(data.reply ?? ((prev?.reply ?? '') + String(data.delta ?? ''))),
            pending_approval: prev?.pending_approval ?? null,
          }));
        } else if (kind === 'approval_request') {
          setLiveStream((prev) => ({
            reasoning: prev?.reasoning ?? '',
            tools: prev?.tools ?? [],
            reply: prev?.reply ?? '',
            pending_approval: data.approval as { request_id: number | string; method: string; title: string; detail: string },
          }));
        } else if (kind === 'approval_resolved') {
          setLiveStream((prev) => (prev ? { ...prev, pending_approval: null } : prev));
        } else if (kind === 'done' || kind === 'error') {
          setLiveStream(null);
          api.getSessionEvents(sid).then((res) => {
            if (activeSessionIdRef.current === sid) setEvents(res.events);
          }).catch(() => {});
          api.controlSession(sid, 'mark_read').then(() => onRefreshAllRef.current()).catch(() => {});
        }
      } catch {
        // ignore parse errors
      }
    };

    const onSessionEvent = (e: MessageEvent) => {
      try {
        const evt = JSON.parse(e.data) as SessionEvent;
        if (evt.session_id !== sid) return;
        setEvents((prev) => (prev.some((x) => x.id === evt.id) ? prev : [...prev, evt]));
      } catch {
        // ignore
      }
    };

    es.addEventListener('session_stream', onStream);
    es.addEventListener('session_event', onSessionEvent);
    return () => es.close();
  }, [session?.id]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [events.length, liveStream?.reasoning, liveStream?.reply, liveStream?.tools.length]);

  if (!session) {
    return (
      <aside className="session-pane" aria-label="Codex 会话面板">
        {onResizeStart && (
          <div
            className="session-resize-handle"
            role="separator"
            aria-orientation="vertical"
            aria-label="左右拖拽调整会话窗口宽度"
            onPointerDown={onResizeStart}
          />
        )}
        <div className="session-header">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
            <div style={{ fontWeight: 600, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Terminal size={16} color="var(--color-primary)" />
              <span>Codex 会话</span>
            </div>
            {onCollapse && (
              <button className="icon-btn" style={{ width: 32, height: 32 }} title="收起面板" aria-label="收起面板" onClick={onCollapse}>
                <X size={16} />
              </button>
            )}
          </div>
        </div>
        <div style={{ padding: 24, color: 'var(--color-text-tertiary)', fontSize: 13 }}>
          从左侧活跃会话列表选择会话，或在任务卡片详情中点击「启动会话」开始 Codex 对话。
        </div>
      </aside>
    );
  }

  const draft = drafts[session.id] ?? '';
  const availableModels = capabilities?.models?.length
    ? capabilities.models
    : [{ id: modelId, displayName: modelId, supportedReasoningEfforts: ['low', 'medium', 'high'] }];

  const currentModel = availableModels.find((m) => m.id === modelId);
  const rawEfforts = currentModel?.supportedReasoningEfforts;
  const efforts: string[] =
    Array.isArray(rawEfforts) && rawEfforts.length > 0
      ? rawEfforts
          .map((item: unknown) =>
            typeof item === 'string'
              ? item
              : String(
                  (item as Record<string, unknown>)?.reasoningEffort ??
                    (item as Record<string, unknown>)?.effort ??
                    (item as Record<string, unknown>)?.id ??
                    ''
                )
          )
          .filter(Boolean)
      : ['low', 'medium', 'high'];

  const validSkills = (capabilities?.skills ?? []).filter((s) => s.name && s.name.trim().length > 0);
  const filteredSkills =
    skillQuery !== null
      ? validSkills.filter(
          (s) =>
            s.name.toLowerCase().includes(skillQuery.toLowerCase()) ||
            s.description.toLowerCase().includes(skillQuery.toLowerCase())
        )
      : [];

  const handleDraftInput = (val: string) => {
    onDraftChange(session.id, val);
    // Detect trailing `$` or `$keyword` (Codex style $skill trigger)
    const match = val.match(/(?:^|\s)\$([a-zA-Z0-9_-]*)$/);
    if (match && validSkills.length > 0) {
      setSkillQuery(match[1]);
      setSkillActiveIdx(0);
    } else {
      setSkillQuery(null);
    }
  };

  const applySkillSelection = (skillName: string) => {
    const replaced = draft.replace(/(?:^|\s)\$([a-zA-Z0-9_-]*)$/, (m) => {
      const leadingSpace = m.startsWith(' ') ? ' ' : '';
      return `${leadingSpace}$${skillName} `;
    });
    onDraftChange(session.id, replaced);
    setSelectedSkills((prev) => (prev.includes(skillName) ? prev : [...prev, skillName]));
    setSkillQuery(null);
  };

  const isRunning = session.status === 'running' || session.status === 'preparing' || liveStream !== null;

  const handleSend = async (confirmIntent = false) => {
    if (!draft.trim() || sending) return;
    const targetSessionId = session.id;
    const textToSend = draft.trim();
    setSending(true);
    setFeedback(null);
    onDraftChange(targetSessionId, '');
    try {
      const skillsPayload = validSkills
        .filter((s) => selectedSkills.includes(s.name))
        .map((s) => ({ name: s.name, path: s.path }));

      const res = await api.sendSessionMessage(targetSessionId, {
        text: textToSend,
        model_id: modelId,
        reasoning_effort: effort,
        approval_mode: approvalMode,
        skills: skillsPayload,
        confirm_intent: confirmIntent,
      });
      if (activeSessionIdRef.current === targetSessionId) {
        setEvents((prev) => {
          const next = [...prev];
          if (res.userEvent && !next.some((x) => x.id === res.userEvent.id)) next.push(res.userEvent);
          const agentEvt = res.agentEvent;
          if (agentEvt && !next.some((x) => x.id === agentEvt.id)) next.push(agentEvt);
          return next;
        });
        if (res.statusChangedTo) {
          setFeedback(`已根据自然语言意图更新任务状态为：${res.statusChangedTo}`);
        } else if (res.intentResult?.requires_confirmation && res.intentResult.target_status) {
          setFeedback(`检测到潜在状态意图（${res.intentResult.explanation}），请确认后流转。`);
        }
      }
      onRefreshAllRef.current();
    } catch (err) {
      onDraftChange(targetSessionId, textToSend);
      if (activeSessionIdRef.current === targetSessionId) {
        setFeedback(`发送失败：${(err as Error).message}`);
      }
    } finally {
      setSending(false);
    }
  };

  const handleReportComplete = async () => {
    try {
      await api.reportAgentComplete(session.id, {
        summary: '已完成实现，提交待验收。',
      });
      setFeedback('已提交至「待验收」状态。');
      onRefreshAll();
    } catch (err) {
      setFeedback((err as Error).message);
    }
  };

  return (
    <aside className="session-pane" aria-label="当前 Codex 会话">
      {onResizeStart && (
        <div
          className="session-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="左右拖拽调整会话窗口宽度"
          onPointerDown={onResizeStart}
        />
      )}
      {/* Clean minimal header */}
      <div className="session-header" style={{ padding: '12px 16px' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            <Terminal size={16} color="var(--color-primary)" style={{ flexShrink: 0 }} />
            <span
              style={{
                fontWeight: 600,
                fontSize: 14,
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              title={card?.title ?? session.card_id}
            >
              {card?.title ?? session.card_id}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            {card?.status === 'in_progress' && (
              <button
                className="icon-btn"
                style={{ width: 32, height: 32, color: 'var(--color-purple)' }}
                title="提交待验收"
                aria-label="提交待验收"
                onClick={handleReportComplete}
              >
                <CheckCircle2 size={16} />
              </button>
            )}
            {onCollapse && (
              <button
                className="icon-btn"
                style={{ width: 32, height: 32 }}
                title="收起会话抽屉"
                aria-label="收起会话抽屉"
                onClick={onCollapse}
              >
                <X size={16} />
              </button>
            )}
          </div>
        </div>

        {session.branch && (
          <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--color-text-tertiary)' }}>
            <GitBranch size={12} />
            <span>{session.branch}</span>
          </div>
        )}
      </div>

      {/* Message stream */}
      <div className="session-messages">
        {session.status === 'unrecoverable' && (
          <div className="msg-bubble system" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span>会话已断开：{session.recovery_reason ?? '连接中断'}</span>
            <button
              className="btn-secondary"
              style={{ minHeight: 28, fontSize: 12, padding: '0 8px' }}
              onClick={async () => {
                await api.recoverSession(session.id);
                onRefreshAll();
              }}
            >
              尝试恢复
            </button>
          </div>
        )}

        {events.length === 0 && (
          <div style={{ color: 'var(--color-text-placeholder)', fontSize: 13 }}>
            直接输入你的需求或问题与 Codex 对话。
          </div>
        )}

        {events.map((ev) => {
          const isUser = ev.event_type === 'user_message';
          const isSystem = ev.event_type === 'intent_suggestion' || ev.event_type === 'status_change' || ev.event_type === 'error';
          const savedReasoning = typeof ev.payload.reasoning === 'string' ? ev.payload.reasoning : '';
          const savedTools = Array.isArray(ev.payload.tools) ? (ev.payload.tools as string[]) : [];
          const hasWorkTrace = Boolean(savedReasoning) || savedTools.length > 0;

          if (isUser) {
            return (
              <div key={ev.id} className="msg-user-row">
                <div className="msg-user-bubble" title={formatDisplayTime(ev.created_at)}>
                  <div style={{ whiteSpace: 'pre-wrap' }}>{String(ev.payload.text ?? '')}</div>
                </div>
              </div>
            );
          }

          if (isSystem) {
            return (
              <div key={ev.id} className="msg-bubble system">
                <div style={{ whiteSpace: 'pre-wrap' }}>
                  {String(ev.payload.text ?? ev.payload.explanation ?? JSON.stringify(ev.payload))}
                </div>
              </div>
            );
          }

          return (
            <div key={ev.id} className="msg-agent-block">
              {hasWorkTrace && (
                <details className="work-trace-details">
                  <summary className="work-trace-summary">
                    <span>
                      {savedTools.length > 0 ? `已执行 ${savedTools.length} 条命令` : '已思考'}
                      {savedTools.length > 0 && savedReasoning ? ' · 含思考过程' : ''}
                    </span>
                  </summary>
                  <div className="work-trace-body">
                    {savedReasoning && (
                      <div style={{ whiteSpace: 'pre-wrap', marginBottom: savedTools.length > 0 ? 8 : 0 }}>
                        {savedReasoning}
                      </div>
                    )}
                    {savedTools.map((t, i) => (
                      <div key={i} className="mono" style={{ display: 'flex', alignItems: 'flex-start', gap: 5, wordBreak: 'break-all' }}>
                        <Wrench size={11} style={{ marginTop: 3, flexShrink: 0 }} />
                        <span>{t}</span>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              <div className="msg-agent-text">
                <MarkdownView content={String(ev.payload.text ?? ev.payload.explanation ?? JSON.stringify(ev.payload))} />
              </div>
            </div>
          );
        })}

        {/* Live Streaming AI Thinking + Collapsible Tool Calls + Reply */}
        {isRunning && (
          <div className="msg-agent-block">
            <details className="work-trace-details">
              <summary className="work-trace-summary" style={{ color: 'var(--color-primary)' }}>
                <Loader2 size={13} className="spin-icon" />
                <span>
                  Codex 正在工作
                  {liveStream?.tools && liveStream.tools.length > 0
                    ? ` · 已执行 ${liveStream.tools.length} 条命令`
                    : '...'}
                </span>
              </summary>
              {(liveStream?.reasoning || (liveStream?.tools && liveStream.tools.length > 0)) && (
                <div className="work-trace-body">
                  {liveStream?.reasoning && (
                    <div style={{ whiteSpace: 'pre-wrap', marginBottom: liveStream.tools.length > 0 ? 8 : 0 }}>
                      {liveStream.reasoning}
                    </div>
                  )}
                  {liveStream?.tools?.map((t, i) => (
                    <div key={i} className="mono" style={{ display: 'flex', alignItems: 'flex-start', gap: 5, wordBreak: 'break-all' }}>
                      <Wrench size={11} style={{ marginTop: 3, flexShrink: 0 }} />
                      <span>{t}</span>
                    </div>
                  ))}
                </div>
              )}
            </details>
            {liveStream?.pending_approval && (
              <div
                style={{
                  padding: '12px 14px',
                  background: 'var(--color-warning-soft)',
                  border: '1px solid #F59E0B',
                  borderRadius: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ fontWeight: 600, fontSize: 13, color: '#92400E' }}>
                  {liveStream.pending_approval.title}
                </div>
                <div
                  className="mono"
                  style={{
                    background: 'var(--color-surface)',
                    padding: '6px 8px',
                    borderRadius: 6,
                    border: '1px solid var(--color-border)',
                    wordBreak: 'break-all',
                  }}
                >
                  {liveStream.pending_approval.detail}
                </div>
                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    className="btn-primary"
                    style={{ minHeight: 30, fontSize: 12 }}
                    disabled={approving}
                    onClick={async () => {
                      if (approving || !liveStream.pending_approval) return;
                      const reqId = liveStream.pending_approval.request_id;
                      setApproving(true);
                      try {
                        await api.respondApproval(session.id, reqId, 'accept');
                        onRefreshAllRef.current();
                      } catch (err) {
                        setFeedback(`审批失败：${(err as Error).message}`);
                        api.getLiveStream(session.id).then((r) => {
                          if (activeSessionIdRef.current === session.id) {
                            setLiveStream(r.stream ? { ...r.stream, pending_approval: r.stream.pending_approval ?? null } : null);
                          }
                        }).catch(() => {});
                      } finally {
                        setApproving(false);
                      }
                    }}
                  >
                    允许执行
                  </button>
                  <button
                    type="button"
                    className="btn-secondary"
                    style={{ minHeight: 30, fontSize: 12 }}
                    disabled={approving}
                    onClick={async () => {
                      if (approving || !liveStream.pending_approval) return;
                      const reqId = liveStream.pending_approval.request_id;
                      setApproving(true);
                      try {
                        await api.respondApproval(session.id, reqId, 'decline');
                        onRefreshAllRef.current();
                      } catch (err) {
                        setFeedback(`拒绝审批失败：${(err as Error).message}`);
                        api.getLiveStream(session.id).then((r) => {
                          if (activeSessionIdRef.current === session.id) {
                            setLiveStream(r.stream ? { ...r.stream, pending_approval: r.stream.pending_approval ?? null } : null);
                          }
                        }).catch(() => {});
                      } finally {
                        setApproving(false);
                      }
                    }}
                  >
                    拒绝
                  </button>
                </div>
              </div>
            )}
            {liveStream?.reply && (
              <div className="msg-agent-text">
                <MarkdownView content={liveStream.reply} />
              </div>
            )}
          </div>
        )}

        {feedback && <div className="msg-bubble system">{feedback}</div>}
        <div ref={messagesEndRef} />
      </div>

      {/* Codex App Style Unified Composer Box (model & reasoning inside composer footer, $ triggers Skill) */}
      <div className="composer-box" style={{ padding: '12px 14px', borderTop: 'none', position: 'relative' }}>
        {skillQuery !== null && filteredSkills.length > 0 && (
          <div
            role="listbox"
            aria-label="选择 Skill"
            style={{
              maxHeight: 200,
              overflowY: 'auto',
              background: 'var(--color-surface)',
              borderRadius: 10,
              border: '1px solid var(--color-border-strong)',
              boxShadow: 'var(--shadow-panel)',
              padding: 4,
              display: 'flex',
              flexDirection: 'column',
              gap: 2,
            }}
          >
            {filteredSkills.map((sk, idx) => (
              <button
                key={sk.name}
                type="button"
                role="option"
                aria-selected={idx === skillActiveIdx}
                style={{
                  textAlign: 'left',
                  padding: '6px 10px',
                  borderRadius: 6,
                  background: idx === skillActiveIdx ? 'var(--color-primary-soft)' : 'transparent',
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 2,
                }}
                onMouseEnter={() => setSkillActiveIdx(idx)}
                onClick={() => applySkillSelection(sk.name)}
              >
                <span className="mono" style={{ fontWeight: 600, color: 'var(--color-primary)' }}>
                  ${sk.name}
                </span>
                {sk.description && (
                  <span style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>{sk.description}</span>
                )}
              </button>
            ))}
          </div>
        )}

        <div className="codex-composer-card">
          {selectedSkills.length > 0 && (
            <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', padding: '8px 10px 0' }}>
              {selectedSkills.map((name) => (
                <span key={name} className="pill pill-p2" style={{ fontSize: 11 }}>
                  ${name}
                  <button
                    type="button"
                    style={{ padding: 0, marginLeft: 2, color: 'inherit', lineHeight: 1 }}
                    onClick={() => setSelectedSkills((prev) => prev.filter((x) => x !== name))}
                  >
                    ×
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            className="codex-composer-input"
            placeholder="输入消息，输入 $ 调出 Skill... (Enter 发送，Shift+Enter 换行)"
            value={draft}
            onChange={(e) => handleDraftInput(e.target.value)}
            onKeyDown={(e) => {
              if (skillQuery !== null && filteredSkills.length > 0) {
                if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  setSkillActiveIdx((i) => (i + 1) % filteredSkills.length);
                  return;
                }
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  setSkillActiveIdx((i) => (i - 1 + filteredSkills.length) % filteredSkills.length);
                  return;
                }
                if (e.key === 'Enter' || e.key === 'Tab') {
                  e.preventDefault();
                  applySkillSelection(filteredSkills[skillActiveIdx].name);
                  return;
                }
                if (e.key === 'Escape') {
                  e.preventDefault();
                  setSkillQuery(null);
                  return;
                }
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                e.preventDefault();
                handleSend(false);
              }
            }}
          />

          <div className="codex-composer-footer">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, flexWrap: 'wrap' }}>
              <select
                className="codex-inline-select"
                aria-label="选择模型"
                value={modelId}
                onChange={(e) => {
                  const nextM = e.target.value;
                  setModelId(nextM);
                  const nextEfforts = availableModels.find((m) => m.id === nextM)?.supportedReasoningEfforts;
                  if (Array.isArray(nextEfforts) && nextEfforts.length > 0) {
                    const normalized = nextEfforts.map((x: unknown) =>
                      typeof x === 'string' ? x : String((x as Record<string, unknown>)?.reasoningEffort ?? '')
                    );
                    if (!normalized.includes(effort) && normalized[0]) setEffort(normalized[0]);
                  }
                }}
              >
                {availableModels.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.displayName}
                  </option>
                ))}
              </select>

              <select
                className="codex-inline-select"
                aria-label="思考等级"
                value={effort}
                onChange={(e) => setEffort(e.target.value)}
              >
                {efforts.map((ef) => (
                  <option key={ef} value={ef}>
                    {ef}
                  </option>
                ))}
              </select>

              <select
                className="codex-inline-select"
                aria-label="操作批准策略"
                title="操作批准策略（修改后自动记住并应用于所有会话）"
                value={approvalMode}
                style={
                  approvalMode === 'full'
                    ? { color: '#9A3412', backgroundColor: '#FFF7ED' }
                    : undefined
                }
                onChange={(e) => {
                  const next = e.target.value as ApprovalMode;
                  setApprovalMode(next);
                  window.localStorage.setItem('workbench:approval_mode', next);
                }}
              >
                <option value="ask">请求批准</option>
                <option value="auto">帮我批准（工作区可写）</option>
                <option value="full">自动批准（工作区沙箱）</option>
              </select>
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {isRunning && (
                <button
                  type="button"
                  className="btn-danger-ghost"
                  style={{ minHeight: 30, height: 30, padding: '0 10px', borderRadius: 999, fontSize: 12 }}
                  title="强制停止当前思考"
                  onClick={async () => {
                    await api.interruptSession(session.id);
                    setLiveStream(null);
                    onRefreshAll();
                  }}
                >
                  <Square size={11} />
                  <span>停止</span>
                </button>
              )}
              <button
                className="btn-dark"
                style={{ minHeight: 30, height: 30, padding: '0 12px', borderRadius: 999, fontSize: 12 }}
                disabled={sending || !draft.trim()}
                onClick={() => handleSend(false)}
              >
                <Send size={13} />
                <span>{isRunning ? '引导' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </aside>
  );
};
