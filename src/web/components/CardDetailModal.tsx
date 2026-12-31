import React, { useEffect, useRef, useState } from 'react';
import {
  Archive,
  ArrowUpDown,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  GitBranch,
  Paperclip,
  Play,
  Plus,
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
  KnowledgeDraft,
  Priority,
  ProviderCapabilities,
  PrStatusSnapshot,
  RepoIndexEntry,
} from '@shared/types';
import { formatDisplayTime } from '@shared/time';
import { api } from '../api/client';
import { sessionNumber } from '../session-label';
import { MarkdownView } from './MarkdownView';
import { BLOCK_REASON_PRESETS, CANCEL_REASON_PRESETS, ReasonDialog } from './ReasonDialog';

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

function getEditableDescription(card: Card): string {
  const summary = card.summary.trim();
  const description = card.description.trim();
  if (!summary) return description;
  if (!description) return summary;
  if (description === summary || description.startsWith(summary) || description.includes(summary)) {
    return description;
  }
  return `${summary}\n\n${description}`;
}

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
  const [timelineDesc, setTimelineDesc] = useState(true);
  const [sourcesExpanded, setSourcesExpanded] = useState(false);
  const [startingPrReview, setStartingPrReview] = useState(false);
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [startRequest, setStartRequest] = useState<{ create_new: boolean; idempotency_key?: string } | null>(null);
  const [loadingRepos, setLoadingRepos] = useState(false);
  const [startingSession, setStartingSession] = useState(false);
  const [editingContent, setEditingContent] = useState(false);
  const [draftTitle, setDraftTitle] = useState('');
  const [draftDescription, setDraftDescription] = useState('');
  const [savingContent, setSavingContent] = useState(false);
  const [allRepos, setAllRepos] = useState<RepoIndexEntry[]>([]);
  const [selectedRepoPaths, setSelectedRepoPaths] = useState<string[]>([]);
  const [startPermissionMode, setStartPermissionMode] = useState<'local_edit' | 'local_analysis'>('local_edit');
  const [matchedMap, setMatchedMap] = useState<Map<string, string[]>>(new Map());
  const [statusError, setStatusError] = useState<string | null>(null);
  const [reasonPromptStatus, setReasonPromptStatus] = useState<'blocked' | 'canceled' | null>(null);
  const [knowledgeDrafts, setKnowledgeDrafts] = useState<KnowledgeDraft[]>([]);
  const [draftEdits, setDraftEdits] = useState<Record<string, string>>({});
  const [draftTargetPaths, setDraftTargetPaths] = useState<Record<string, string>>({});
  const [knowledgeBusy, setKnowledgeBusy] = useState(false);
  const [prStatuses, setPrStatuses] = useState<PrStatusSnapshot[]>([]);
  const [syncingPrStatus, setSyncingPrStatus] = useState(false);
  const panelRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const descriptionBoxRef = useRef<HTMLDivElement>(null);
  const sessionActionsRef = useRef<HTMLDivElement>(null);
  const sessionToggleRef = useRef<HTMLButtonElement>(null);

  const loadSeqRef = useRef(0);
  const repoPickerSeqRef = useRef(0);
  const savingPromiseRef = useRef<Promise<boolean> | null>(null);
  const [submittingComment, setSubmittingComment] = useState(false);

  const loadDetail = async (targetCardId = cardId) => {
    if (!targetCardId) return;
    const seq = ++loadSeqRef.current;
    try {
      const [res, draftsRes, prStatusRes] = await Promise.all([
        api.getCardDetail(targetCardId),
        api.getKnowledgeDrafts(targetCardId).catch(() => ({ drafts: [] })),
        api.getCardPrStatuses(targetCardId).catch(() => ({ statuses: [] })),
      ]);
      if (seq !== loadSeqRef.current) return;
      setCard(res.card);
      setEvents(res.events);
      setSessions(res.sessions);
      setAttachments(res.attachments);
      setKnowledgeDrafts(draftsRes.drafts);
      setPrStatuses(prStatusRes.statuses);
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      setStatusError((err as Error).message);
    }
  };

  useEffect(() => {
    loadSeqRef.current += 1;
    repoPickerSeqRef.current += 1;
    setCard(null);
    setEvents([]);
    setSessions([]);
    setAttachments([]);
    setKnowledgeDrafts([]);
    setDraftEdits({});
    setDraftTargetPaths({});
    setPrStatuses([]);
    setSourcesExpanded(false);
    setCommentText('');
    setEventFilter('');
    setSessionMenuOpen(false);
    setStartRequest(null);
    setEditingContent(false);
    setDraftTitle('');
    setDraftDescription('');
    setSavingContent(false);
    setStatusError(null);
    setReasonPromptStatus(null);
    if (cardId) {
      loadDetail(cardId);
    }
  }, [cardId]);

  const editingContentRef = useRef(editingContent);
  editingContentRef.current = editingContent;
  const loadDetailRef = useRef(loadDetail);
  loadDetailRef.current = loadDetail;

  useEffect(() => {
    if (!cardId) return;
    const es = new EventSource('/api/events/stream');
    const onCardUpdated = (e: MessageEvent) => {
      try {
        const updated = JSON.parse(e.data) as Card;
        if (updated?.id !== cardId) return;
        if (!editingContentRef.current) {
          void loadDetailRef.current(cardId);
        }
      } catch {
        // ignore malformed SSE event
      }
    };
    es.addEventListener('card_updated', onCardUpdated);
    return () => es.close();
  }, [cardId]);

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const handleSaveContentRef = useRef<() => Promise<boolean>>(async () => true);

  useEffect(() => {
    if (!cardId) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (editingContent) {
        setEditingContent(false);
        if (card) {
          setDraftTitle(card.title);
          setDraftDescription(getEditableDescription(card));
        }
      } else if (sessionMenuOpen) {
        setSessionMenuOpen(false);
        sessionToggleRef.current?.focus();
      } else {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cardId, sessionMenuOpen, editingContent, card]);

  useEffect(() => {
    if (!editingContent) return;
    const handleOutsideClick = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (titleInputRef.current?.contains(target)) return;
      if (descriptionBoxRef.current?.contains(target)) return;
      void handleSaveContentRef.current();
    };
    document.addEventListener('pointerdown', handleOutsideClick);
    return () => document.removeEventListener('pointerdown', handleOutsideClick);
  }, [editingContent]);

  useEffect(() => {
    if (!sessionMenuOpen) return;
    const dismiss = (event: Event) => {
      if (!sessionActionsRef.current?.contains(event.target as Node)) setSessionMenuOpen(false);
    };
    document.addEventListener('pointerdown', dismiss);
    document.addEventListener('focusin', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss);
      document.removeEventListener('focusin', dismiss);
    };
  }, [sessionMenuOpen]);

  useEffect(() => {
    if (cardId && card) {
      panelRef.current?.focus();
    }
  }, [cardId, Boolean(card)]);

  useEffect(() => {
    if (!card || editingContent) return;
    setDraftTitle(card.title);
    setDraftDescription(getEditableDescription(card));
  }, [card, editingContent]);

  if (!cardId || !card) return null;

  const filteredEvents = (eventFilter ? events.filter((e) => e.event_type === eventFilter) : events)
    .slice()
    .sort((a, b) => (timelineDesc ? b.sequence - a.sequence : a.sequence - b.sequence));

  const executeStatusTransition = async (nextStatus: CoreStatus, reason?: string) => {
    setStatusError(null);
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
      throw err;
    }
  };

  const handleStatusChange = async (nextStatus: CoreStatus) => {
    setStatusError(null);
    if (nextStatus === 'blocked' || nextStatus === 'canceled') {
      setReasonPromptStatus(nextStatus);
      return;
    }
    try {
      await executeStatusTransition(nextStatus);
    } catch {
      // statusError already set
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

  const handleStartContentEdit = () => {
    setDraftTitle(card.title);
    setDraftDescription(getEditableDescription(card));
    setStatusError(null);
    setEditingContent(true);
  };

  const handleSaveContent = async (): Promise<boolean> => {
    if (savingPromiseRef.current) return savingPromiseRef.current;
    const title = draftTitle.trim();
    if (!title) {
      setStatusError('任务标题不能为空');
      return false;
    }
    const description = draftDescription.trim();
    const initialDescription = getEditableDescription(card).trim();
    if (title === card.title.trim() && description === initialDescription) {
      setEditingContent(false);
      return true;
    }
    setStatusError(null);
    setSavingContent(true);
    const p = (async () => {
      try {
        await api.updateCard(card.id, {
          title,
          summary: '',
          description,
          expected_version: card.version,
        });
        setEditingContent(false);
        await loadDetail();
        onRefreshBoard();
        return true;
      } catch (err) {
        setStatusError((err as Error).message);
        return false;
      } finally {
        setSavingContent(false);
        savingPromiseRef.current = null;
      }
    })();
    savingPromiseRef.current = p;
    return p;
  };
  handleSaveContentRef.current = handleSaveContent;

  const handleCloseDetail = async () => {
    if (savingPromiseRef.current) {
      const saved = await savingPromiseRef.current;
      if (!saved) return;
    } else if (editingContent) {
      const saved = await handleSaveContent();
      if (!saved) return;
    }
    onClose();
  };

  const handleAddComment = async () => {
    if (!commentText.trim() || submittingComment) return;
    setStatusError(null);
    setSubmittingComment(true);
    try {
      await api.addComment(card.id, commentText.trim());
      setCommentText('');
      await loadDetail();
      onRefreshBoard();
    } catch (err) {
      setStatusError((err as Error).message);
    } finally {
      setSubmittingComment(false);
    }
  };

  const handleStartSession = async () => {
    if (!startRequest || loadingRepos || startingSession) return;
    setStartingSession(true);
    setStatusError(null);
    try {
      const isEditMode = startPermissionMode === 'local_edit';
      if (!isEditMode) {
        // P0 Fix: Read-only discussion creates a strictly read_only question session:
        // - 0 worktrees created
        // - card stays in its original status (e.g. planned -> planned)
        // - read_only sandbox & approval policy strictly enforced (never full / danger-full-access)
        const res = await api.createQuestionSession(card.id, {
          session_kind: 'question',
          repo_paths: selectedRepoPaths,
        });
        setStartRequest(null);
        await loadDetail();
        onRefreshBoard();
        onSelectSession(res.session);
        onClose();
        return;
      }
      const savedApproval = window.localStorage.getItem('workbench:approval_mode') || 'full';
      const res = await api.startWorkSession(card.id, {
        ...startRequest,
        repo_paths: selectedRepoPaths,
        skip_worktree: false,
        permission_mode: 'local_edit',
        approval_mode: savedApproval,
      });
      setStartRequest(null);
      await loadDetail();
      onRefreshBoard();
      onSelectSession(res.session);
      onClose();
    } catch (err) {
      setStatusError((err as Error).message);
    } finally {
      setStartingSession(false);
    }
  };

  const cardPrUrl = extractCardPrUrl(card);

  const handleStartPrReview = async () => {
    setStatusError(null);
    setStartingPrReview(true);
    try {
      const res = await api.triggerCardPrReview(card.id);
      onRefreshBoard();
      if (res.session) {
        onSelectSession(res.session);
        onClose();
      } else {
        await loadDetail();
      }
    } catch (err) {
      setStatusError((err as Error).message);
    } finally {
      setStartingPrReview(false);
    }
  };

  const availableSessions = sessions.filter((s) => s.status !== 'closed' && !s.archived);
  const existingSession = availableSessions.find((s) => s.session_kind === 'work') ?? availableSessions[0];

  const showRepoPicker = async (createNew: boolean) => {
    const seq = ++repoPickerSeqRef.current;
    const targetCardId = card.id;
    const savedRepos = card.repository_refs;
    setSessionMenuOpen(false);
    setStatusError(null);
    setStartRequest(createNew ? { create_new: true, idempotency_key: crypto.randomUUID() } : { create_new: false });
    setLoadingRepos(true);
    setAllRepos([]);
    setSelectedRepoPaths([]);
    try {
      const [idxRes, matchRes] = await Promise.all([
        api.getRepoIndex(),
        api.matchRepos({ card_id: targetCardId }),
      ]);
      if (seq !== repoPickerSeqRef.current) return;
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
        savedRepos.length > 0
          ? savedRepos
          : matchRes.matches.map((m) => m.path);
      setSelectedRepoPaths(initial);
    } catch {
      if (seq !== repoPickerSeqRef.current) return;
      setAllRepos([]);
      setSelectedRepoPaths([]);
    } finally {
      if (seq === repoPickerSeqRef.current) {
        setLoadingRepos(false);
      }
    }
  };

  const handleOpenOrStartClick = () => {
    setSessionMenuOpen(false);
    if (existingSession) {
      onSelectSession(existingSession);
      onClose();
    } else {
      void showRepoPicker(false);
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
      <div
        className="detail-panel"
        ref={panelRef}
        tabIndex={-1}
      >
        <div className="detail-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, minWidth: 0 }}>
            <span className="mono" style={{ color: 'var(--color-text-tertiary)' }}>{card.id}</span>
            {editingContent ? (
              <input
                ref={titleInputRef}
                className="input-control"
                aria-label="任务标题"
                value={draftTitle}
                onChange={(e) => setDraftTitle(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void handleSaveContent();
                  }
                }}
                style={{ width: 'min(900px, 55vw)', minWidth: 420, flex: '0 1 900px', fontSize: 18, fontWeight: 600 }}
              />
            ) : (
              <h2
                title="双击编辑任务"
                onDoubleClick={handleStartContentEdit}
                style={{ margin: 0, fontSize: 18, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'text' }}
              >
                {card.title}
              </h2>
            )}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {card.status === 'pending_review' && (
              <button className="btn-primary" onClick={() => handleStatusChange('done')}>
                <CheckCircle2 size={16} />
                验收通过
              </button>
            )}
            {cardPrUrl && (
              <button
                className="btn-primary"
                style={{ minHeight: 36 }}
                disabled={startingPrReview}
                onClick={handleStartPrReview}
                title="自动拉取 PR Diff 并使用 PR Review Skill 开始审核"
              >
                <Play size={15} />
                <span>{startingPrReview ? '启动审核中...' : '开始审核 PR'}</span>
              </button>
            )}
            <div className="card-session-actions" ref={sessionActionsRef}>
              <button className="btn-dark" disabled={startingSession} onClick={handleOpenOrStartClick}>
                <Play size={15} />
                {existingSession ? '打开会话' : '启动会话'}
              </button>
              {existingSession && (
                <button
                  ref={sessionToggleRef}
                  className="btn-dark"
                  aria-label="更多会话操作"
                  aria-expanded={sessionMenuOpen}
                  disabled={startingSession}
                  onClick={() => setSessionMenuOpen((open) => !open)}
                >
                  <ChevronDown size={16} />
                </button>
              )}
              {sessionMenuOpen && (
                <div className="card-session-menu">
                  <button onClick={() => showRepoPicker(true)}>
                    <Plus size={16} />
                    新建会话
                  </button>
                </div>
              )}
            </div>
            <button className="icon-btn" aria-label="关闭任务详情" onClick={handleCloseDetail}>
              <X size={20} />
            </button>
          </div>
        </div>

        {statusError && (
          <div style={{ padding: '10px 24px', background: 'var(--color-danger-soft)', color: 'var(--color-danger)', fontSize: 13 }}>
            {statusError}
          </div>
        )}

        {startRequest && (
          <div style={{ padding: '16px 24px', background: 'var(--color-primary-soft)', borderBottom: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
              <div>
                <div style={{ fontWeight: 600 }}>选择{startRequest.create_new ? '新会话' : '本次会话'}关联的仓库（支持多选）</div>
                <div style={{ fontSize: 12, color: 'var(--color-text-secondary)', marginTop: 2 }}>
                  {startPermissionMode === 'local_edit'
                    ? '本地编辑模式：启动时将自动为每个已选仓库创建并绑定独立 Git Worktree，避免并发改代码冲突。'
                    : '只读讨论模式：仅分析与讨论，不自动创建 Worktree。'}
                </div>
                <div style={{ display: 'flex', gap: 6, marginTop: 8 }}>
                  <button
                    type="button"
                    className={`pill ${startPermissionMode === 'local_edit' ? 'pill-p2' : 'pill-muted'}`}
                    style={{
                      padding: '4px 10px',
                      border: startPermissionMode === 'local_edit' ? '1px solid var(--color-primary)' : '1px solid var(--color-border-strong)',
                    }}
                    onClick={() => setStartPermissionMode('local_edit')}
                  >
                    本地编辑（自动创建独立 Worktree）
                  </button>
                  <button
                    type="button"
                    className={`pill ${startPermissionMode === 'local_analysis' ? 'pill-p2' : 'pill-muted'}`}
                    style={{
                      padding: '4px 10px',
                      border: startPermissionMode === 'local_analysis' ? '1px solid var(--color-primary)' : '1px solid var(--color-border-strong)',
                    }}
                    onClick={() => setStartPermissionMode('local_analysis')}
                  >
                    仅只读讨论（不创建 Worktree）
                  </button>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button className="btn-primary" disabled={loadingRepos || startingSession} onClick={handleStartSession}>
                  {loadingRepos ? '加载仓库中…' : startingSession ? '启动中…' : '确认启动'}
                  {selectedRepoPaths.length > 0 ? ` (${selectedRepoPaths.length})` : ''}
                </button>
                <button className="btn-secondary" disabled={startingSession} onClick={() => setStartRequest(null)}>取消</button>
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
              <div
                ref={descriptionBoxRef}
                onDoubleClick={editingContent ? undefined : handleStartContentEdit}
                title={editingContent ? undefined : '双击编辑任务'}
                style={{ cursor: editingContent ? undefined : 'text' }}
              >
                <div className="rail-field-label">任务描述与摘要</div>
                {editingContent ? (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                    <textarea
                      className="composer-textarea"
                      aria-label="任务描述"
                      placeholder="补充背景、范围、完成标准或链接..."
                      value={draftDescription}
                      onChange={(e) => setDraftDescription(e.target.value)}
                      onKeyDown={(e) => {
                        if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                          e.preventDefault();
                          void handleSaveContent();
                        }
                      }}
                      style={{ minHeight: 220 }}
                    />
                  </div>
                ) : card.description || card.summary ? (
                  <MarkdownView content={card.description || card.summary} />
                ) : (
                  <div style={{ fontSize: 14, color: 'var(--color-text-tertiary)' }}>暂无详细描述</div>
                )}
              </div>

              {/* Feature 11: PR 4-stage Status Strip */}
              {cardPrUrl && (
                <div
                  style={{
                    padding: '10px 12px',
                    borderRadius: 8,
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-surface-muted)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 600 }}>PR 交付状态跟踪（Checks / Approval / Merge / Deploy）</span>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ height: 26, fontSize: 12, padding: '0 8px' }}
                      disabled={syncingPrStatus}
                      onClick={async () => {
                        setSyncingPrStatus(true);
                        setStatusError(null);
                        try {
                          await api.syncCardPrStatus(card.id, cardPrUrl);
                          await loadDetail();
                        } catch (err) {
                          setStatusError((err as Error).message);
                        } finally {
                          setSyncingPrStatus(false);
                        }
                      }}
                    >
                      {syncingPrStatus ? '同步中...' : '同步 PR 状态'}
                    </button>
                  </div>
                  {prStatuses[0] ? (
                    <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
                      <span className="pill pill-muted">CI: {prStatuses[0].checks_status}</span>
                      <span className="pill pill-muted">Review: {prStatuses[0].approval_status}</span>
                      <span className="pill pill-muted">合并: {prStatuses[0].merge_status}</span>
                      <span className="pill pill-muted">
                        部署: {prStatuses[0].deployment_status}
                        {prStatuses[0].deployment_env ? ` (${prStatuses[0].deployment_env})` : ''}
                      </span>
                      {prStatuses[0].head_sha && (
                        <span className="mono" style={{ color: 'var(--color-text-tertiary)' }}>
                          SHA {prStatuses[0].head_sha.slice(0, 7)}
                        </span>
                      )}
                    </div>
                  ) : (
                    <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>尚未同步，点击右上角拉取当前提交状态。</div>
                  )}
                </div>
              )}

              {/* Feature 13: Project Knowledge Draft Extraction & Confirmation UI */}
              {(card.status === 'done' || knowledgeDrafts.length > 0) && (
                <div
                  style={{
                    padding: '12px 14px',
                    borderRadius: 8,
                    border: '1px solid var(--color-border)',
                    background: 'var(--color-surface-muted)',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 10,
                  }}
                  aria-label="项目知识沉淀"
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <div>
                      <div style={{ fontSize: 13, fontWeight: 600 }}>项目知识沉淀（需人工确认发布）</div>
                      <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                        从已完成任务中提取来源、决策、证据与遗留问题，确认后才可发布。
                      </div>
                    </div>
                    {card.status === 'done' && (
                      <button
                        type="button"
                        className="btn-secondary"
                        style={{ minHeight: 30, fontSize: 12, padding: '0 10px' }}
                        disabled={knowledgeBusy}
                        onClick={async () => {
                          setKnowledgeBusy(true);
                          setStatusError(null);
                          try {
                            await api.extractKnowledgeDraft(card.id);
                            await loadDetail();
                          } catch (err) {
                            setStatusError((err as Error).message);
                          } finally {
                            setKnowledgeBusy(false);
                          }
                        }}
                      >
                        {knowledgeBusy ? '提取中...' : '提取知识草稿'}
                      </button>
                    )}
                  </div>

                  {knowledgeDrafts.map((draft) => {
                    const editableBody = draftEdits[draft.id] ?? draft.markdown_body;
                    const targetPath = draftTargetPaths[draft.id] ?? '';
                    const isDraft = draft.status === 'draft';
                    return (
                      <div
                        key={draft.id}
                        style={{
                          padding: 10,
                          borderRadius: 6,
                          background: 'var(--color-surface)',
                          border: '1px solid var(--color-border)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 8,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12 }}>
                          <strong>{draft.title}</strong>
                          <span className="pill pill-muted">
                            {draft.status === 'published' ? '已发布' : draft.status === 'dismissed' ? '已废弃' : '待确认草稿'}
                          </span>
                        </div>
                        <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                          来源 {draft.sources.length} · 决策 {draft.decisions.length} · 证据 {draft.evidence.length} · 遗留 {draft.open_issues.length}
                        </div>
                        {isDraft ? (
                          <>
                            <textarea
                              className="composer-textarea"
                              aria-label="知识草稿正文"
                              style={{ minHeight: 110, fontSize: 12 }}
                              value={editableBody}
                              onChange={(e) => setDraftEdits((prev) => ({ ...prev, [draft.id]: e.target.value }))}
                            />
                            <input
                              className="input-control"
                              aria-label="可选本地发布路径"
                              placeholder="可选：本地导出文件路径（不填则仅在工作台确认归档，不会覆盖已有文件）"
                              style={{ fontSize: 12 }}
                              value={targetPath}
                              onChange={(e) => setDraftTargetPaths((prev) => ({ ...prev, [draft.id]: e.target.value }))}
                            />
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button
                                type="button"
                                className="btn-primary"
                                style={{ minHeight: 28, fontSize: 12 }}
                                disabled={knowledgeBusy}
                                onClick={async () => {
                                  setKnowledgeBusy(true);
                                  setStatusError(null);
                                  try {
                                    await api.publishKnowledgeDraft(draft.id, {
                                      confirm: true,
                                      markdown_body: editableBody,
                                      target_path: targetPath.trim() || undefined,
                                    });
                                    await loadDetail();
                                  } catch (err) {
                                    setStatusError((err as Error).message);
                                  } finally {
                                    setKnowledgeBusy(false);
                                  }
                                }}
                              >
                                确认发布
                              </button>
                              <button
                                type="button"
                                className="btn-secondary"
                                style={{ minHeight: 28, fontSize: 12 }}
                                disabled={knowledgeBusy}
                                onClick={async () => {
                                  setKnowledgeBusy(true);
                                  setStatusError(null);
                                  try {
                                    await api.dismissKnowledgeDraft(draft.id);
                                    await loadDetail();
                                  } catch (err) {
                                    setStatusError((err as Error).message);
                                  } finally {
                                    setKnowledgeBusy(false);
                                  }
                                }}
                              >
                                废弃草稿
                              </button>
                            </div>
                          </>
                        ) : (
                          <div style={{ fontSize: 12, color: 'var(--color-text-secondary)' }}>
                            {draft.published_at ? `发布时间：${formatDisplayTime(draft.published_at)}` : '已废弃'}
                            {draft.published_path ? ` · 路径：${draft.published_path}` : ''}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Append-only Event Timeline */}
              <div>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, gap: 8 }}>
                  <div className="rail-field-label" style={{ margin: 0 }}>追加式事件时间线 ({filteredEvents.length})</div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ height: 28, padding: '0 8px', fontSize: 12, gap: 4 }}
                      onClick={() => setTimelineDesc((v) => !v)}
                      title="切换时间线排序"
                    >
                      <ArrowUpDown size={12} />
                      <span>{timelineDesc ? '最新在前' : '最早在前'}</span>
                    </button>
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
                </div>

                <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                  {filteredEvents.map((ev) => {
                    const commentBody =
                      typeof (ev.new_value as Record<string, unknown> | null)?.body === 'string'
                        ? String((ev.new_value as Record<string, unknown>).body)
                        : null;
                    return (
                      <div key={ev.event_id} className="timeline-item">
                        <div style={{ display: 'flex', gap: 8, alignItems: 'center', fontSize: 12, color: 'var(--color-text-tertiary)' }}>
                          <span className="mono">#{ev.sequence}</span>
                          <span className="pill pill-muted">{EVENT_TYPE_LABELS[ev.event_type] ?? ev.event_type}</span>
                          <span>{ev.actor_name}</span>
                          <span>·</span>
                          <span>{formatDisplayTime(ev.created_at)}</span>
                        </div>
                        <div style={{ color: 'var(--color-text)', marginTop: 4 }}>
                          {commentBody ? (
                            <MarkdownView content={commentBody} />
                          ) : (
                            <div style={{ whiteSpace: 'pre-wrap' }}>{formatTimelineEventBody(ev)}</div>
                          )}
                        </div>
                      </div>
                    );
                  })}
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
                  setStatusError(null);
                  let nextDueAt: string | null = null;
                  if (e.target.value) {
                    const d = new Date(e.target.value);
                    if (Number.isNaN(d.getTime())) {
                      setStatusError('无效的截止日期');
                      return;
                    }
                    nextDueAt = d.toISOString();
                  }
                  try {
                    await api.updateCard(card.id, {
                      due_at: nextDueAt,
                      expected_version: card.version,
                    });
                    await loadDetail();
                    onRefreshBoard();
                  } catch (err) {
                    setStatusError((err as Error).message);
                  }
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
                      <strong>Codex 会话{sessionNumber(card, s.id)}</strong>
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

            {/* Collapsible Sources in Right Rail */}
            {card.source_refs.length > 0 && (
              <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 12 }}>
                <button
                  type="button"
                  onClick={() => setSourcesExpanded((v) => !v)}
                  style={{
                    width: '100%',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    cursor: 'pointer',
                    color: 'inherit',
                  }}
                >
                  <span className="rail-field-label" style={{ margin: 0, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    {sourcesExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                    来源追溯 ({card.source_refs.length})
                  </span>
                  <span style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                    {sourcesExpanded ? '收起' : '展开'}
                  </span>
                </button>
                {sourcesExpanded && (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginTop: 8 }}>
                    {card.source_refs.map((s) => (
                      <div
                        key={s.id}
                        style={{
                          padding: '8px 10px',
                          background: 'var(--color-surface-muted)',
                          borderRadius: 8,
                          border: '1px solid var(--color-border)',
                          display: 'flex',
                          flexDirection: 'column',
                          gap: 4,
                        }}
                      >
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                            <span className="pill pill-muted">{s.source_system}</span>
                            <span style={{ fontSize: 12, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                              {s.label}
                            </span>
                          </div>
                          {s.url && isSafeHttpUrl(s.url) && (
                            <a
                              href={s.url}
                              target="_blank"
                              rel="noreferrer noopener"
                              style={{ color: 'var(--color-primary)', display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, flexShrink: 0 }}
                            >
                              打开 <ExternalLink size={11} />
                            </a>
                          )}
                        </div>
                        {s.summary && (
                          <div style={{ fontSize: 11, color: 'var(--color-text-secondary)', wordBreak: 'break-word' }}>
                            {s.summary}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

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
                        setStatusError(null);
                        try {
                          await api.deleteAttachment(att.id);
                          await loadDetail();
                          onRefreshBoard();
                        } catch (err) {
                          setStatusError((err as Error).message);
                        }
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
                  setStatusError(null);
                  try {
                    await api.archiveCard(card.id, !card.archived_at);
                    await loadDetail();
                    onRefreshBoard();
                  } catch (err) {
                    setStatusError((err as Error).message);
                  }
                }}
              >
                <Archive size={15} />
                {card.archived_at ? '取消归档' : '归档任务'}
              </button>
            </div>
          </aside>
        </div>
      </div>

      <ReasonDialog
        open={Boolean(reasonPromptStatus)}
        title={reasonPromptStatus === 'blocked' ? '标记为阻塞中' : '取消任务'}
        label={reasonPromptStatus === 'blocked' ? '阻塞原因（必填）' : '取消原因（选填）'}
        placeholder={
          reasonPromptStatus === 'blocked'
            ? '请输入自定义阻塞原因'
            : '请输入自定义取消原因'
        }
        confirmLabel={reasonPromptStatus === 'blocked' ? '确认阻塞' : '确认取消'}
        required={reasonPromptStatus === 'blocked'}
        presetOptions={reasonPromptStatus === 'blocked' ? BLOCK_REASON_PRESETS : CANCEL_REASON_PRESETS}
        onCancel={() => setReasonPromptStatus(null)}
        onConfirm={async (reason) => {
          if (!reasonPromptStatus) return;
          const finalReason =
            reasonPromptStatus === 'canceled' ? reason || '用户手动取消' : reason;
          await executeStatusTransition(reasonPromptStatus, finalReason);
          setReasonPromptStatus(null);
        }}
      />
    </div>
  );
};

const EVENT_TYPE_LABELS: Record<string, string> = {
  created: '创建任务',
  status_changed: '状态流转',
  comment_added: '评论进展',
  blocked: '阻塞',
  resumed: '恢复进行中',
  completed: '验收完成',
  canceled: '已取消',
  reopened: '重新打开',
  priority_changed: '优先级变更',
  repositories_changed: '关联仓库变更',
  title_changed: '修改标题',
  description_changed: '修改描述',
  source_added: '新增来源',
  session_bound: '绑定会话',
  session_started: '启动会话',
  session_finished: '会话完成',
  worktree_created: '创建工作树',
  authorization_granted: '授予权限',
  archived: '归档',
  unarchived: '取消归档',
  intent_detected: '识别意图',
  conflict_detected: '冲突提醒',
};

const SHORT_STATUS_LABELS: Record<string, string> = {
  planned: '已计划',
  in_progress: '进行中',
  pending_review: '待验收',
  blocked: '阻塞中',
  done: '已完成',
  canceled: '已取消',
};

function formatStatusLabel(val: unknown): string {
  if (typeof val !== 'string') return String(val ?? '无');
  return SHORT_STATUS_LABELS[val] ?? val;
}

function formatTimelineEventBody(ev: CardEvent): string {
  if (ev.reason && ev.reason.trim()) {
    if (
      (ev.event_type === 'status_changed' ||
        ev.event_type === 'blocked' ||
        ev.event_type === 'resumed' ||
        ev.event_type === 'completed' ||
        ev.event_type === 'canceled' ||
        ev.event_type === 'reopened') &&
      typeof ev.old_value === 'string' &&
      typeof ev.new_value === 'string'
    ) {
      return `${formatStatusLabel(ev.old_value)} → ${formatStatusLabel(ev.new_value)}（${ev.reason.trim()}）`;
    }
    return ev.reason.trim();
  }

  const nv = ev.new_value as Record<string, unknown> | string | null | undefined;
  const ov = ev.old_value as Record<string, unknown> | string | null | undefined;

  if (ev.event_type === 'created' && nv && typeof nv === 'object') {
    const parts: string[] = [];
    if (nv.title) parts.push(`创建任务「${String(nv.title)}」`);
    if (nv.status) parts.push(`初始状态：${formatStatusLabel(nv.status)}`);
    if (nv.priority) parts.push(`优先级：${String(nv.priority)}`);
    return parts.join(' · ') || '创建了任务';
  }

  if (
    ev.event_type === 'status_changed' ||
    ev.event_type === 'blocked' ||
    ev.event_type === 'resumed' ||
    ev.event_type === 'completed' ||
    ev.event_type === 'canceled' ||
    ev.event_type === 'reopened'
  ) {
    if (typeof ov === 'string' && typeof nv === 'string') {
      return `状态变更：${formatStatusLabel(ov)} → ${formatStatusLabel(nv)}`;
    }
    if (typeof nv === 'string') {
      return `进入状态：${formatStatusLabel(nv)}`;
    }
  }

  if (ev.event_type === 'priority_changed') {
    return `优先级：${ov ? String(ov) : '无'} → ${nv ? String(nv) : '无'}`;
  }

  if (ev.event_type === 'title_changed') {
    return `标题修改为「${String(nv ?? '')}」`;
  }

  if (ev.event_type === 'description_changed') {
    return '更新了任务描述';
  }

  if (ev.event_type === 'source_added' && nv && typeof nv === 'object') {
    const label = nv.label ? String(nv.label) : '来源链接';
    const url = nv.url ? ` (${String(nv.url)})` : '';
    return `关联来源：${label}${url}`;
  }

  if (ev.event_type === 'worktree_created' && nv && typeof nv === 'object') {
    return `创建工作树分支 ${String(nv.branch ?? '')}${nv.base_branch ? `（基于 ${String(nv.base_branch)}）` : ''}`;
  }

  if (ev.event_type === 'session_bound' && nv && typeof nv === 'object') {
    return `已绑定 Codex 会话${nv.model_id ? `（${String(nv.model_id)}）` : ''}`;
  }

  if (ev.event_type === 'session_finished' && nv && typeof nv === 'object') {
    return nv.summary ? `会话完成：${String(nv.summary)}` : 'Agent 会话已完成';
  }

  if (ev.event_type === 'intent_detected' && nv && typeof nv === 'object') {
    return `识别到指令意图：${String(nv.raw_text ?? nv.intent ?? '')}`;
  }

  if (ev.event_type === 'archived') return '任务已归档';
  if (ev.event_type === 'unarchived') return '任务已取消归档';

  if (typeof nv === 'string') return nv;
  if (nv && typeof nv === 'object' && typeof nv.summary === 'string') return nv.summary;
  return '已记录事件更新';
}

function extractCardPrUrl(card: Card): string | null {
  const re = /https?:\/\/[^\s<>|)]+(?:\/pull\/\d+|\/-\/merge_requests\/\d+)/i;
  for (const s of card.source_refs) {
    if (s.url && re.test(s.url)) return s.url;
  }
  const m = `${card.title}\n${card.description}\n${card.summary}`.match(re);
  return m ? m[0] : null;
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}
