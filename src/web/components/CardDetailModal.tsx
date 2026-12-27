import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  CheckCircle2,
  ExternalLink,
  GitBranch,
  Paperclip,
  Play,
  Send,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AgentSession,
  Attachment,
  Card,
  CardEvent,
  CoreStatus,
  Priority,
  ProviderCapabilities,
  RepoIndexEntry,
} from '@shared/types';
import { formatDisplayTime } from '@shared/time';
import { api } from '../api/client';
import { MarkdownView } from './MarkdownView';

interface CardDetailModalProps {
  cardId: string | null;
  capabilities: ProviderCapabilities | null;
  onClose: () => void;
  onRefreshBoard: () => void;
  onSelectSession: (session: AgentSession) => void;
}

const STATUS_LABELS: Record<CoreStatus, string> = {
  planned: '已计划 (To do)',
  in_progress: '进行中 (In progress)',
  pending_review: '待验收 (Pending review)',
  blocked: '阻塞中 (Blocked)',
  done: '已完成 (Done)',
  canceled: '已取消',
};

export const CardDetailModal: React.FC<CardDetailModalProps> = ({
  cardId,
  capabilities,
  onClose,
  onRefreshBoard,
  onSelectSession,
}) => {
  const [card, setCard] = useState<Card | null>(null);
  const [events, setEvents] = useState<CardEvent[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [commentText, setCommentText] = useState('');
  const [eventFilter, setEventFilter] = useState('');
  const [showStartConfirm, setShowStartConfirm] = useState(false);
  const [allRepos, setAllRepos] = useState<RepoIndexEntry[]>([]);
  const [selectedRepoPaths, setSelectedRepoPaths] = useState<string[]>([]);
  const [matchedMap, setMatchedMap] = useState<Map<string, string[]>>(new Map());
  const [statusError, setStatusError] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);

  const loadSeqRef = useRef(0);

  const loadDetail = async (targetCardId = cardId) => {
    if (!targetCardId) return;
    const seq = ++loadSeqRef.current;
    try {
      const res = await api.getCardDetail(targetCardId);
      if (seq !== loadSeqRef.current) return;
      setCard(res.card);
      setEvents(res.events);
      setSessions(res.sessions);
      setAttachments(res.attachments);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setStatusError((err as Error).message);
    }
  };

  useEffect(() => {
    loadSeqRef.current += 1;
    setCard(null);
    setEvents([]);
    setSessions([]);
    setAttachments([]);
    setCommentText('');
    setEventFilter('');
    setShowStartConfirm(false);
    setStatusError(null);
    if (cardId) {
      loadDetail(cardId);
    }
  }, [cardId]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!cardId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onCloseRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cardId]);

  useEffect(() => {
    if (cardId && card) {
      panelRef.current?.focus();
    }
  }, [cardId, Boolean(card)]);

  if (!cardId || !card) return null;

  const filteredEvents = eventFilter ? events.filter((e) => e.event_type === eventFilter) : events;

  const handleStatusChange = async (nextStatus: CoreStatus) => {
    setStatusError(null);
    let reason: string | undefined;
    if (nextStatus === 'blocked') {
      const input = window.prompt('请输入阻塞原因（必填）：');
      if (!input?.trim()) return;
      reason = input.trim();
    } else if (nextStatus === 'canceled') {
      const input = window.prompt('请输入取消原因：');
      if (input === null) return;
      reason = input.trim() || '用户手动取消';
    }
    try {
      await api.transitionCard(card.id, {
        target_status: nextStatus,
        reason,
        expected_version: card.version,
        explicit_user_action: true,
      });
      await loadDetail();
      onRefreshBoard();
    } catch (err) {
      setStatusError((err as Error).message);
    }
  };

  const handlePriorityChange = async (priority: Priority) => {
    setStatusError(null);
    try {
      await api.updateCard(card.id, { priority, expected_version: card.version });
      await loadDetail();
      onRefreshBoard();
    } catch (err) {
      setStatusError((err as Error).message);
    }
  };

  const handleAddComment = async () => {
    if (!commentText.trim()) return;
    await api.addComment(card.id, commentText.trim());
    setCommentText('');
    await loadDetail();
    onRefreshBoard();
  };

  const handleStartSession = async () => {
    setStatusError(null);
    try {
      const savedApproval = window.localStorage.getItem('workbench:approval_mode') || 'ask';
      const res = await api.startWorkSession(card.id, {
        repo_paths: selectedRepoPaths,
        skip_worktree: true,
        permission_mode: 'local_edit',
        approval_mode: savedApproval,
      });
      setShowStartConfirm(false);
      await loadDetail();
      onRefreshBoard();
      onSelectSession(res.session);
      onClose();
    } catch (err) {
      setStatusError((err as Error).message);
    }
  };

  const handleOpenOrStartClick = async () => {
    const existing =
      sessions.find((s) => s.session_kind === 'work' && s.status !== 'closed' && !s.archived) ??
      sessions.find((s) => s.status !== 'closed' && !s.archived);
    if (existing) {
      onSelectSession(existing);
      onClose();
      return;
    }
    setShowStartConfirm(true);
    try {
      const [idxRes, matchRes] = await Promise.all([
        api.getRepoIndex(),
        api.matchRepos({ card_id: card.id }),
      ]);
      const mMap = new Map<string, string[]>();
      for (const m of matchRes.matches) {
        mMap.set(m.path, m.matched_keywords);
      }
      setMatchedMap(mMap);
      // Put matched repos first for easy scanning
      const sorted = [...idxRes.repos].sort((a, b) => (mMap.has(b.path) ? 1 : 0) - (mMap.has(a.path) ? 1 : 0));
      setAllRepos(sorted);

      // Auto-select previously saved repos on card OR all auto-matched repos
      const initial =
        card.repository_refs.length > 0
          ? card.repository_refs
          : matchRes.matches.map((m) => m.path);
      setSelectedRepoPaths(initial);
    } catch {
      setAllRepos([]);
      setSelectedRepoPaths([]);
    }
  };

  const toggleRepoPath = (repoPath: string) => {
    setSelectedRepoPaths((prev) =>
      prev.includes(repoPath) ? prev.filter((p) => p !== repoPath) : [...prev, repoPath]
    );
  };

  const handleFileUpload = async (file: File) => {
    setStatusError(null);
    try {
      await api.uploadAttachment(card.id, file);
      await loadDetail();
      onRefreshBoard();
    } catch (err) {
      setStatusError((err as Error).message);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={`任务详情 ${card.title}`}>
      <div className="detail-panel" ref={panelRef} tabIndex={-1}>
        <div className="detail-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <span className="mono" style={{ color: 'var(--color-text-tertiary)' }}>{card.id}</span>
            <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {card.title}
            </h2>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {card.status === 'pending_review' && (
              <button className="btn-primary" onClick={() => handleStatusChange('done')}>
                <CheckCircle2 size={16} />
                验收通过
              </button>
            )}
            <button className="btn-dark" style={{ minHeight: 36 }} onClick={handleOpenOrStartClick}>
              <Play size={15} />
              <span>{sessions.some((s) => s.status !== 'closed') ? '打开会话' : '启动会话'}</span>
            </button>
            <button className="icon-btn" aria-label="关闭任务详情" onClick={onClose}>
              <X size={20} />
            </button>
          </div>
        </div>

        {statusError && (
          <div style={{ padding: '10px 24px', background: 'var(--color-danger-soft)', color: 'var(--color-danger)', fontSize: 13 }}>
            {statusError}
          </div>
        )}

        {showStartConfirm && (
          <div style={{ padding: '16px 24px', background: 'var(--color-primary-soft)', borderBottom: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <div style={{ fontWeight: 600 }}>选择本次会话关联的仓库（支持多选）</div>
                <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2 }}>
                  已按任务内容智能勾选关联仓库；可随时增减，也可全部不选直接开聊。Worktree 策略由设置中的内置提示词统一控制。
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn-primary" onClick={handleStartSession}>
                  确认启动{selectedRepoPaths.length > 0 ? ` (${selectedRepoPaths.length})` : ''}
                </button>
                <button className="btn-secondary" onClick={() => setShowStartConfirm(false)}>取消</button>
              </div>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {allRepos.map((repo) => {
                const selected = selectedRepoPaths.includes(repo.path);
                const hitKeywords = matchedMap.get(repo.path);
                return (
                  <button
                    key={repo.id}
                    type="button"
                    className={`pill ${selected ? 'pill-p2' : 'pill-muted'}`}
                    style={{
                      padding: '5px 12px',
                      border: selected ? '1px solid var(--color-primary)' : '1px solid var(--color-border-strong)',
                      background: selected ? '#DBEAFE' : 'var(--color-surface)',
                    }}
                    title={repo.path}
                    onClick={() => toggleRepoPath(repo.path)}
                  >
                    <span>{selected ? '✓ ' : ''}{repo.name}</span>
                    {hitKeywords && hitKeywords.length > 0 && (
                      <span style={{ fontSize: 11, opacity: 0.75 }}>({hitKeywords.slice(0, 2).join('/')})</span>
                    )}
                  </button>
                );
              })}
              {selectedRepoPaths.length > 0 && (
                <button
                  type="button"
                  style={{ fontSize: 12, color: 'var(--color-text-tertiary)', padding: '4px 8px' }}
                  onClick={() => setSelectedRepoPaths([])}
                >
                  清空已选
                </button>
              )}
            </div>
          </div>
        )}

        <div className="detail-body">
          {/* Left: Description, Sources, Append-Only Timeline & Composer */}
          <div className="detail-main">
            <div className="detail-scroll">
              <div>
                <div className="rail-field-label">任务描述与摘要</div>
                {card.description || card.summary ? (
                  <MarkdownView content={card.description || card.summary} />
                ) : (
                  <div style={{ fontSize: 14, color: 'var(--color-text-tertiary)' }}>暂无详细描述</div>
                )}
              </div>

              {card.source_refs.length > 0 && (
                <div>
                  <div className="rail-field-label">来源追溯 ({card.source_refs.length})</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {card.source_refs.map((s) => (
                      <div key={s.id} style={{ padding: '8px 12px', background: 'var(--color-surface-muted)', borderRadius: 8, border: '1px solid var(--color-border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <span className="pill pill-muted" style={{ marginRight: 8 }}>{s.source_system}</span>
                          <span style={{ fontWeight: 500 }}>{s.label}</span>
                          {s.summary && <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 4 }}>{s.summary}</div>}
                        </div>
                        {s.url && isSafeHttpUrl(s.url) && (
                          <a href={s.url} target="_blank" rel="noreferrer noopener" style={{ color: 'var(--color-primary)', display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12 }}>
                            打开来源 <ExternalLink size={12} />
                          </a>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Append-only Event Timeline */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                  <div className="rail-field-label" style={{ margin: 0 }}>追加式事件时间线 ({filteredEvents.length})</div>
                  <select className="select-control" style={{ height: 28, fontSize: 12 }} value={eventFilter} onChange={(e) => setEventFilter(e.target.value)}>
                    <option value="">全部事件</option>
                    <option value="status_changed">状态流转</option>
                    <option value="comment_added">评论与进展</option>
                    <option value="session_bound">会话绑定</option>
                    <option value="worktree_created">工作树</option>
                    <option value="blocked">阻塞</option>
                    <option value="completed">完成验收</option>
                  </select>
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {filteredEvents.map((ev) => (
                    <div key={ev.event_id} className="timeline-item">
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                        <span className="mono">#{ev.sequence}</span>
                        <span className="pill pill-muted">{ev.event_type}</span>
                        <span>{ev.actor_name}</span>
                        <span>·</span>
                        <span>{formatDisplayTime(ev.created_at)}</span>
                      </div>
                      <div style={{ color: 'var(--color-text)', marginTop: 2, whiteSpace: 'pre-wrap' }}>
                        {typeof (ev.new_value as Record<string, unknown> | null)?.body === 'string'
                          ? String((ev.new_value as Record<string, unknown>).body)
                          : ev.reason || `${ev.old_value ? `${JSON.stringify(ev.old_value)} → ` : ''}${JSON.stringify(ev.new_value)}`}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Bottom Fixed Composer (Sec 24.3) */}
            <div className="composer-box">
              <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, cursor: 'pointer', color: 'var(--color-primary)' }}>
                  <Paperclip size={14} />
                  <span>上传附件 / 图片 (≤50MB)</span>
                  <input
                    type="file"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const file = e.target.files?.[0];
                      if (file) handleFileUpload(file);
                      e.target.value = '';
                    }}
                  />
                </label>
                <span>·</span>
                <span>支持粘贴图片或直接记录进展评论（不改变任务状态）</span>
              </div>

              <textarea
                className="composer-textarea"
                placeholder="添加进展评论或记录决定... (Enter 发送，Shift+Enter 换行)"
                value={commentText}
                onChange={(e) => setCommentText(e.target.value)}
                onPaste={(e) => {
                  const file = e.clipboardData.files[0];
                  if (file) handleFileUpload(file);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                    e.preventDefault();
                    handleAddComment();
                  }
                }}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end', alignItems: 'center' }}>
                <button className="btn-primary" disabled={!commentText.trim()} onClick={handleAddComment}>
                  <Send size={14} />
                  <span>记录评论</span>
                </button>
              </div>
            </div>
          </div>

          {/* Right Fixed Property Rail (320px per Sec 24.3 & 24.5) */}
          <aside className="detail-rail" aria-label="任务属性栏">
            <div>
              <div className="rail-field-label">状态</div>
              <select
                className="rail-input-block"
                value={card.status}
                onChange={(e) => handleStatusChange(e.target.value as CoreStatus)}
              >
                {Object.entries(STATUS_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <div className="rail-field-label">优先级</div>
              <select
                className="rail-input-block"
                value={card.priority ?? ''}
                onChange={(e) => handlePriorityChange((e.target.value || null) as Priority)}
              >
                <option value="">无优先级</option>
                <option value="P0">P0</option>
                <option value="P1">P1</option>
                <option value="P2">P2</option>
                <option value="P3">P3</option>
              </select>
            </div>

            <div>
              <div className="rail-field-label">截止日期</div>
              <input
                type="date"
                className="rail-input-block"
                value={card.due_at ? card.due_at.slice(0, 10) : ''}
                onChange={async (e) => {
                  await api.updateCard(card.id, {
                    due_at: e.target.value ? new Date(e.target.value).toISOString() : null,
                    expected_version: card.version,
                  });
                  await loadDetail();
                }}
              />
            </div>

            <div>
              <div className="rail-field-label">标签</div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {card.labels.length > 0 ? (
                  card.labels.map((l) => (
                    <span key={l} className="pill pill-muted">{l}</span>
                  ))
                ) : (
                  <span style={{ fontSize: 12, color: 'var(--color-text-placeholder)' }}>无标签</span>
                )}
              </div>
            </div>

            <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 6, fontSize: 12, color: 'var(--color-text-secondary)' }}>
              <div>任务 ID：<span className="mono">{card.id}</span></div>
              <div>创建时间：{formatDisplayTime(card.created_at)}</div>
              <div>更新时间：{formatDisplayTime(card.updated_at)}</div>
              {card.completed_at && <div>完成时间：{formatDisplayTime(card.completed_at)}</div>}
              <div>评论数：{card.comment_count}</div>
            </div>

            {/* Bound Sessions & Worktrees */}
            <div>
              <div className="rail-field-label">关联会话 ({sessions.length})</div>
              {sessions.length === 0 ? (
                <div style={{ fontSize: 12, color: 'var(--color-text-placeholder)' }}>尚未绑定会话</div>
              ) : (
                sessions.map((s) => (
                  <button
                    key={s.id}
                    className="session-nav-item"
                    style={{ border: '1px solid var(--color-border)' }}
                    onClick={() => {
                      onSelectSession(s);
                      onClose();
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12 }}>
                      <strong>Codex 会话</strong>
                      <span>{s.status}</span>
                    </div>
                    {s.branch && (
                      <div className="mono" style={{ display: 'flex', alignItems: 'center', gap: 4, color: 'var(--color-text-tertiary)' }}>
                        <GitBranch size={12} /> {s.branch}
                      </div>
                    )}
                  </button>
                ))
              )}
            </div>

            {/* Attachments */}
            {attachments.length > 0 && (
              <div>
                <div className="rail-field-label">附件 ({attachments.length})</div>
                {attachments.map((att) => (
                  <div key={att.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12, padding: '4px 0' }}>
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.file_name}</span>
                    <button
                      className="icon-btn"
                      style={{ width: 28, height: 28 }}
                      aria-label={`删除附件 ${att.file_name}`}
                      onClick={async () => {
                        await api.deleteAttachment(att.id);
                        await loadDetail();
                      }}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}
              </div>
            )}

            {/* Secondary bottom actions: Archive (Sec 24.3) */}
            <div style={{ marginTop: 'auto', borderTop: '1px solid var(--color-border)', paddingTop: 12, display: 'flex', flexDirection: 'column', gap: 8 }}>
              <button
                className="btn-secondary"
                onClick={async () => {
                  await api.archiveCard(card.id, !card.archived_at);
                  await loadDetail();
                  onRefreshBoard();
                }}
              >
                <Archive size={15} />
                {card.archived_at ? '取消归档' : '归档任务'}
              </button>
            </div>
          </aside>
        </div>
      </div>
    </div>
  );
};

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
