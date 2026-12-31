import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  ArrowDown,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  ExternalLink,
  FolderPlus,
  GitBranch,
  GitFork,
  ImagePlus,
  Loader2,
  MessageSquareReply,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentSession,
  ApprovalMode,
  Attachment,
  Card,
  ProviderCapabilities,
  SessionContextInspection,
  SessionEvent,
  SlackReplyDraftPayload,
} from '@shared/types';
import { formatDisplayTime } from '@shared/time';
import { api, ContextRefreshRequired } from '../api/client';
import { sessionNumber } from '../session-label';
import { MarkdownView } from './MarkdownView';

interface SessionPaneProps {
  session: AgentSession | null;
  card: Card | null;
  capabilities: ProviderCapabilities | null;
  resources: Record<string, unknown> | null;
  drafts: Record<string, string>;
  onDraftChange: (sessionId: string, val: string) => void;
  onSelectSession?: (session: AgentSession) => void;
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
  onSelectSession,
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
    return saved === 'ask' || saved === 'auto' || saved === 'full' ? saved : 'full';
  });
  const [selectedSkills, setSelectedSkills] = useState<string[]>([]);
  const [skillQuery, setSkillQuery] = useState<string | null>(null);
  const [skillActiveIdx, setSkillActiveIdx] = useState(0);
  const [pendingImagesBySession, setPendingImagesBySession] = useState<Record<string, Attachment[]>>({});
  const [uploadingImageBySession, setUploadingImageBySession] = useState<Record<string, boolean>>({});
  const [isDraggingImage, setIsDraggingImage] = useState(false);
  const [sendingBySession, setSendingBySession] = useState<Record<string, boolean>>({});
  const uploadingImage = session ? Boolean(uploadingImageBySession[session.id]) : false;
  const sending = session ? Boolean(sendingBySession[session.id]) : false;
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const [approving, setApproving] = useState(false);
  const [copiedEventId, setCopiedEventId] = useState<string | null>(null);
  const [forkingEventId, setForkingEventId] = useState<string | null>(null);
  const [replyDraftEdits, setReplyDraftEdits] = useState<Record<string, string>>({});
  const [replyDraftBusy, setReplyDraftBusy] = useState<Record<string, boolean>>({});
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [contextInspection, setContextInspection] = useState<SessionContextInspection | null>(null);
  const [convertingToCard, setConvertingToCard] = useState(false);
  const [feedback, setFeedback] = useState<{ id: number; text: string; tone: 'info' | 'error' } | null>(null);
  const showFeedback = (text: string, tone: 'info' | 'error' = 'info') => {
    setFeedback({ id: Date.now() + Math.random(), text, tone });
  };
  const fileInputRef = useRef<HTMLInputElement>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const shouldAutoScrollRef = useRef<boolean>(true);
  const pendingInitialScrollRef = useRef<boolean>(false);
  const [loadedSessionId, setLoadedSessionId] = useState<string | null>(null);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const onRefreshAllRef = useRef(onRefreshAll);
  onRefreshAllRef.current = onRefreshAll;
  const activeSessionIdRef = useRef<string | null>(session?.id ?? null);
  activeSessionIdRef.current = session?.id ?? null;

  useEffect(() => {
    if (!feedback) return;
    const duration = feedback.tone === 'error' ? 5000 : 3500;
    const targetId = feedback.id;
    const timer = window.setTimeout(() => {
      setFeedback((prev) => (prev?.id === targetId ? null : prev));
    }, duration);
    return () => window.clearTimeout(timer);
  }, [feedback?.id]);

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
    setLoadedSessionId(null);
    setEvents([]);
    setLiveStream(null);
    setShowScrollToBottom(false);
    shouldAutoScrollRef.current = true;
    pendingInitialScrollRef.current = Boolean(session);
    setFeedback(null);
    setSelectedSkills([]);
    setSkillQuery(null);
    setReplyDraftEdits({});
    setReplyDraftBusy({});
    setInspectorOpen(false);
    setContextInspection(null);

    if (!session) {
      return;
    }
    const sid = session.id;
    const mergeSessionEvents = (prev: SessionEvent[], incoming: SessionEvent[]): SessionEvent[] => {
      const byId = new Map<string, SessionEvent>();
      for (const e of prev) byId.set(e.id, e);
      for (const e of incoming) byId.set(e.id, e);
      return Array.from(byId.values()).sort((a, b) => a.sequence - b.sequence);
    };
    if (session.unread_count > 0) {
      api.controlSession(sid, 'mark_read').then(() => {
        if (!cancelled) onRefreshAllRef.current();
      }).catch(() => {});
    }
    Promise.allSettled([api.getSessionEvents(sid), api.getLiveStream(sid)]).then(
      ([eventsRes, streamRes]) => {
        if (cancelled) return;
        if (eventsRes.status === 'fulfilled') {
          setEvents((prev) => mergeSessionEvents(prev, eventsRes.value.events));
        }
        if (streamRes.status === 'fulfilled' && streamRes.value.stream) {
          setLiveStream({
            reasoning: streamRes.value.stream.reasoning,
            tools: streamRes.value.stream.tools,
            reply: streamRes.value.stream.reply,
            pending_approval: streamRes.value.stream.pending_approval ?? null,
          });
        } else {
          setLiveStream(null);
        }
        setLoadedSessionId(sid);
      }
    );
    return () => {
      cancelled = true;
    };
  }, [session?.id]);

  // Subscribe to real-time SSE stream for AI thinking, tool steps, and reply deltas
  useEffect(() => {
    if (!session) return;
    const sid = session.id;
    const es = new EventSource('/api/events/stream');
    let hasConnectedOnce = false;

    const onConnected = () => {
      if (hasConnectedOnce) {
        Promise.allSettled([api.getSessionEvents(sid), api.getLiveStream(sid)]).then(([eventsRes, streamRes]) => {
          if (activeSessionIdRef.current !== sid) return;
          if (eventsRes.status === 'fulfilled') {
            setEvents((prev) => {
              const byId = new Map<string, SessionEvent>();
              for (const e of prev) byId.set(e.id, e);
              for (const e of eventsRes.value.events) byId.set(e.id, e);
              return Array.from(byId.values()).sort((a, b) => a.sequence - b.sequence);
            });
          }
          if (streamRes.status === 'fulfilled' && streamRes.value.stream) {
            setLiveStream({
              reasoning: streamRes.value.stream.reasoning,
              tools: streamRes.value.stream.tools,
              reply: streamRes.value.stream.reply,
              pending_approval: streamRes.value.stream.pending_approval ?? null,
            });
          } else {
            setLiveStream(null);
          }
        });
      }
      hasConnectedOnce = true;
    };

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

    const onSessionEventUpdated = (e: MessageEvent) => {
      try {
        const evt = JSON.parse(e.data) as SessionEvent;
        if (evt.session_id !== sid) return;
        setEvents((prev) =>
          prev.some((x) => x.id === evt.id) ? prev.map((x) => (x.id === evt.id ? evt : x)) : [...prev, evt]
        );
      } catch {
        // ignore
      }
    };

    es.addEventListener('connected', onConnected);
    es.addEventListener('session_stream', onStream);
    es.addEventListener('session_event', onSessionEvent);
    es.addEventListener('session_event_updated', onSessionEventUpdated);
    return () => es.close();
  }, [session?.id]);

  useLayoutEffect(() => {
    if (!session || loadedSessionId !== session.id) return;
    const el = messagesContainerRef.current;
    if (!el) return;
    if (pendingInitialScrollRef.current) {
      pendingInitialScrollRef.current = false;
      shouldAutoScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      setShowScrollToBottom(false);
      return;
    }
    if (shouldAutoScrollRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [
    session?.id,
    loadedSessionId,
    events.length,
    liveStream?.reasoning,
    liveStream?.reply,
    liveStream?.tools.length,
    liveStream?.pending_approval?.request_id,
  ]);

  const scrollToBottom = () => {
    const el = messagesContainerRef.current;
    shouldAutoScrollRef.current = true;
    setShowScrollToBottom(false);
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  };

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
  const pendingImages = pendingImagesBySession[session.id] ?? [];
  const availableModels = capabilities?.models?.length
    ? capabilities.models
    : [{ id: modelId, displayName: modelId, inputModalities: ['text', 'image'], supportedReasoningEfforts: ['low', 'medium', 'high'] }];

  const currentModel = availableModels.find((m) => m.id === modelId);
  const supportsImageInput =
    !currentModel?.inputModalities ||
    currentModel.inputModalities.length === 0 ||
    currentModel.inputModalities.includes('image');
  const normalizeEfforts = (raw: unknown): string[] => {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    return raw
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
      .filter(Boolean);
  };
  const normalizedEfforts = normalizeEfforts(currentModel?.supportedReasoningEfforts);
  const efforts: string[] = normalizedEfforts.length > 0 ? normalizedEfforts : ['low', 'medium', 'high'];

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
      const leadingSpace = /^\s/.test(m) ? m[0] : '';
      return `${leadingSpace}$${skillName} `;
    });
    onDraftChange(session.id, replaced);
    setSelectedSkills((prev) => (prev.includes(skillName) ? prev : [...prev, skillName]));
    setSkillQuery(null);
  };

  const isRunning = session.status === 'running' || session.status === 'preparing' || liveStream !== null;

  const isSupportedImageFile = (file: File) => {
    if (['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) return true;
    return /\.(png|jpe?g|webp|gif)$/i.test(file.name);
  };

  const handleImageFilesUpload = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    const validFiles = list.filter(isSupportedImageFile);
    if (validFiles.length === 0) {
      showFeedback('仅支持上传 PNG、JPG、WebP、GIF 格式图片', 'error');
      return;
    }
    if (validFiles.length < list.length) {
      showFeedback('已忽略不支持的文件格式，仅上传图片文件', 'info');
    }

    const targetSessionId = session.id;
    const targetCardId = session.card_id;
    if (!targetCardId) {
      showFeedback('独立对话暂不支持卡片附件上传，请先一键转为任务卡片', 'error');
      return;
    }
    setUploadingImageBySession((prev) => ({ ...prev, [targetSessionId]: true }));
    try {
      const uploaded: Attachment[] = [];
      for (const file of validFiles) {
        const res = await api.uploadAttachment(targetCardId, file, targetSessionId);
        uploaded.push(res.attachment);
      }
      setPendingImagesBySession((prev) => ({
        ...prev,
        [targetSessionId]: [...(prev[targetSessionId] ?? []), ...uploaded],
      }));
      if (!supportsImageInput) {
        showFeedback(`图片已上传，但当前模型 ${modelId} 不支持图片输入，请先切换模型`, 'info');
      }
    } catch (err) {
      if (activeSessionIdRef.current === targetSessionId) {
        showFeedback(`上传图片失败：${(err as Error).message}`, 'error');
      }
    } finally {
      setUploadingImageBySession((prev) => ({ ...prev, [targetSessionId]: false }));
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const handleRemovePendingImage = async (att: Attachment) => {
    const targetSessionId = session.id;
    setPendingImagesBySession((prev) => ({
      ...prev,
      [targetSessionId]: (prev[targetSessionId] ?? []).filter((item) => item.id !== att.id),
    }));
    try {
      await api.deleteAttachment(att.id);
    } catch {
      // ignore cleanup error if already deleted
    }
  };

  const handleSend = async (confirmIntent = false) => {
    const canSteer = Boolean(liveStream || session.status === 'running');
    if ((!draft.trim() && pendingImages.length === 0) || (sending && !canSteer) || uploadingImage) return;
    if (pendingImages.length > 0 && !supportsImageInput) {
      showFeedback(`当前模型 ${modelId} 不支持图片输入，请切换支持图片的模型`, 'error');
      return;
    }
    const targetSessionId = session.id;
    const textToSend = draft.trim();
    const imagesToSend = [...pendingImages];
    const skillsToSend = [...selectedSkills];
    setSendingBySession((prev) => ({ ...prev, [targetSessionId]: true }));
    setFeedback(null);
    shouldAutoScrollRef.current = true;
    setShowScrollToBottom(false);
    onDraftChange(targetSessionId, '');
    if (skillsToSend.length > 0) {
      setSelectedSkills([]);
    }
    if (imagesToSend.length > 0) {
      setPendingImagesBySession((prev) => ({ ...prev, [targetSessionId]: [] }));
    }
    try {
      const skillsPayload = validSkills
        .filter((s) => skillsToSend.includes(s.name))
        .map((s) => ({ name: s.name, path: s.path }));

      const isReadOnlySend =
        session.permission_mode === 'read_only' ||
        session.session_kind === 'question' ||
        session.session_kind === 'verify';
      const message = {
        text: textToSend,
        model_id: modelId,
        reasoning_effort: effort,
        approval_mode: isReadOnlySend ? undefined : approvalMode,
        skills: skillsPayload,
        images: imagesToSend.map((img) => img.storage_path),
        attachments: imagesToSend.map((img) => ({
          id: img.id,
          fileName: img.file_name,
          path: img.storage_path,
        })),
        confirm_intent: confirmIntent,
      };
      const res = await api.sendSessionMessage(targetSessionId, message).catch((err) => {
        if (!(err instanceof ContextRefreshRequired) || activeSessionIdRef.current !== targetSessionId) throw err;
        if (!window.confirm(err.message)) throw err;
        return api.sendSessionMessage(targetSessionId, { ...message, context_revision: err.revision });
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
          showFeedback(`已根据自然语言意图更新任务状态为：${res.statusChangedTo}`, 'info');
        } else if (res.intentResult?.requires_confirmation && res.intentResult.target_status) {
          showFeedback(`检测到潜在状态意图（${res.intentResult.explanation}），请确认后流转。`, 'info');
        }
      }
      onRefreshAllRef.current();
    } catch (err) {
      if (!(draftsRef.current[targetSessionId] ?? '').trim()) {
        onDraftChange(targetSessionId, textToSend);
      }
      if (skillsToSend.length > 0 && activeSessionIdRef.current === targetSessionId) {
        setSelectedSkills((prev) => (prev.length === 0 ? skillsToSend : prev));
      }
      if (imagesToSend.length > 0) {
        setPendingImagesBySession((prev) => ({
          ...prev,
          [targetSessionId]: [...imagesToSend, ...(prev[targetSessionId] ?? [])],
        }));
      }
      if (activeSessionIdRef.current === targetSessionId) {
        if (err instanceof ContextRefreshRequired) {
          showFeedback('卡片内容有变化，草稿已保留。重新发送时可确认刷新。', 'info');
        } else {
          showFeedback(`发送失败：${(err as Error).message}`, 'error');
        }
      }
    } finally {
      setSendingBySession((prev) => ({ ...prev, [targetSessionId]: false }));
    }
  };

  const handleCopyAgentReply = async (eventId: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedEventId(eventId);
      window.setTimeout(() => {
        setCopiedEventId((prev) => (prev === eventId ? null : prev));
      }, 1800);
    } catch {
      showFeedback('复制失败，请检查浏览器剪贴板权限', 'error');
    }
  };

  const handleForkFromEvent = async (eventId: string) => {
    if (forkingEventId) return;
    const targetSessionId = session.id;
    setForkingEventId(eventId);
    try {
      const res = await api.forkSession(targetSessionId, {
        event_id: eventId,
        approval_mode: approvalMode,
      });
      await onRefreshAllRef.current();
      if (activeSessionIdRef.current === targetSessionId) {
        onSelectSession?.(res.session);
        showFeedback('已从此回复分叉新会话', 'info');
      }
    } catch (err) {
      if (activeSessionIdRef.current === targetSessionId) {
        showFeedback(`Fork 失败：${(err as Error).message}`, 'error');
      }
    } finally {
      setForkingEventId(null);
    }
  };

  const handleReportComplete = async () => {
    try {
      await api.reportAgentComplete(session.id, {
        summary: '已完成实现，提交待验收。',
      });
      showFeedback('已提交至「待验收」状态。', 'info');
      onRefreshAll();
    } catch (err) {
      showFeedback((err as Error).message, 'error');
    }
  };

  const handleToggleInspector = async () => {
    const nextOpen = !inspectorOpen;
    setInspectorOpen(nextOpen);
    if (nextOpen && session) {
      const targetSessionId = session.id;
      try {
        const res = await api.getSessionContext(targetSessionId, approvalMode);
        if (activeSessionIdRef.current === targetSessionId) {
          setContextInspection(res.context);
        }
      } catch (err) {
        if (activeSessionIdRef.current === targetSessionId) {
          setInspectorOpen(false);
          showFeedback(`加载上下文检查器失败：${(err as Error).message}`, 'error');
        }
      }
    }
  };

  const handleConvertToCard = async () => {
    if (!session || convertingToCard) return;
    setConvertingToCard(true);
    try {
      const res = await api.convertSessionToCard(session.id);
      showFeedback(
        res.alreadyConverted ? `已关联任务卡片：${res.card.title}` : `已一键转为任务卡片：${res.card.title}`,
        'info'
      );
      onSelectSession?.(res.session);
      onRefreshAll();
    } catch (err) {
      showFeedback(`转换任务失败：${(err as Error).message}`, 'error');
    } finally {
      setConvertingToCard(false);
    }
  };

  const isReadOnlySession =
    session.permission_mode === 'read_only' ||
    session.session_kind === 'question' ||
    session.session_kind === 'verify';
  const sessionDisplayTitle = card?.title ?? session.title ?? session.card_id ?? '自由对话';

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
              title={sessionDisplayTitle}
            >
              {sessionDisplayTitle}
            </span>
            {sessionNumber(card, session.id)}
            {isReadOnlySession && (
              <span
                style={{
                  fontSize: 11,
                  padding: '1px 6px',
                  borderRadius: 999,
                  background: '#EFF6FF',
                  color: '#1D4ED8',
                  fontWeight: 600,
                  flexShrink: 0,
                }}
              >
                只读模式
              </span>
            )}
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
            {session.session_kind === 'standalone' && !session.card_id && (
              <button
                type="button"
                className="btn-secondary"
                style={{ minHeight: 28, fontSize: 12, padding: '0 8px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                disabled={convertingToCard}
                title="保留完整对话历史，一键转为任务卡片"
                onClick={() => void handleConvertToCard()}
              >
                <FolderPlus size={13} />
                <span>{convertingToCard ? '转换中...' : '转为任务'}</span>
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              style={{
                width: 32,
                height: 32,
                color: inspectorOpen ? 'var(--color-primary)' : 'var(--color-text-secondary)',
              }}
              title="上下文检查器（已脱敏）"
              aria-label="上下文检查器"
              onClick={() => void handleToggleInspector()}
            >
              <Eye size={15} />
            </button>
            {card?.status === 'in_progress' && session.session_kind === 'work' && (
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

        {inspectorOpen && contextInspection && (
          <div
            style={{
              marginTop: 8,
              padding: 10,
              borderRadius: 8,
              background: 'var(--color-surface-muted)',
              border: '1px solid var(--color-border)',
              fontSize: 12,
              display: 'flex',
              flexDirection: 'column',
              gap: 6,
              maxHeight: 220,
              overflowY: 'auto',
            }}
            aria-label="脱敏上下文检查器"
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: 600 }}>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                <ShieldAlert size={13} color="var(--color-primary)" />
                <span>上下文检查器（已脱敏）</span>
              </span>
              <span className="mono" style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                {contextInspection.session_kind} · {contextInspection.settings.effective_sandbox_policy}
              </span>
            </div>
            <div>
              <strong>模型：</strong>
              <span className="mono">
                请求 {contextInspection.settings.requested_model_id ?? '-'} → 生效 {contextInspection.settings.effective_model_id ?? '-'}
              </span>
              {contextInspection.settings.model_overridden && (
                <span style={{ color: '#B45309', marginLeft: 4 }}>（已覆盖）</span>
              )}
              {' · '}
              <strong>推理：</strong>
              <span className="mono">
                请求 {contextInspection.settings.requested_reasoning_effort ?? '-'} → 生效 {contextInspection.settings.effective_reasoning_effort ?? '-'}
              </span>
              {contextInspection.settings.reasoning_overridden && (
                <span style={{ color: '#B45309', marginLeft: 4 }}>（已覆盖）</span>
              )}
            </div>
            <div>
              <strong>审批策略：</strong>
              <span className="mono">{contextInspection.settings.effective_approval_policy}</span>
              {' · '}
              <strong>工具：</strong>
              <span className="mono">
                {contextInspection.tools.workbench_tools.length > 0
                  ? contextInspection.tools.workbench_tools.join(', ')
                  : '原生 Codex 工具'}
                {contextInspection.tools.mcp_servers.length > 0
                  ? ` + MCP(${contextInspection.tools.mcp_servers.join(',')})`
                  : ''}
              </span>
            </div>
            <div>
              <strong>仓库 / Worktree：</strong>
              <span className="mono">
                {contextInspection.repos.bound_repos.length > 0
                  ? contextInspection.repos.bound_repos.join(', ')
                  : contextInspection.repos.cwd ?? '-'}
              </span>
              {contextInspection.repos.worktree_bindings.length > 0 && (
                <div className="mono" style={{ fontSize: 11, color: 'var(--color-text-tertiary)', marginTop: 2 }}>
                  Worktrees: {contextInspection.repos.worktree_bindings.map((b) => `${b.branch} (${b.status})`).join(' | ')}
                </div>
              )}
            </div>
            {contextInspection.workbench_additions.map((add, i) => (
              <details key={i}>
                <summary style={{ cursor: 'pointer', color: 'var(--color-text-secondary)' }}>
                  {add.label}
                  {add.redactions_count > 0 ? `（已脱敏 ${add.redactions_count} 处）` : ''}
                </summary>
                <pre style={{ whiteSpace: 'pre-wrap', margin: '4px 0 0', fontSize: 11, color: 'var(--color-text-secondary)' }}>
                  {add.content}
                </pre>
              </details>
            ))}
            {contextInspection.turn_injections.length > 0 && (
              <details open>
                <summary style={{ cursor: 'pointer', color: 'var(--color-text-secondary)', fontWeight: 600 }}>
                  每轮实际注入记录 ({contextInspection.turn_injections.length} 轮)
                </summary>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, marginTop: 4 }}>
                  {contextInspection.turn_injections.map((turn, idx) => (
                    <details key={turn.sequence} style={{ paddingLeft: 8, borderLeft: '2px solid var(--color-border)' }}>
                      <summary style={{ cursor: 'pointer', fontSize: 11, color: 'var(--color-text-secondary)' }}>
                        第 {idx + 1} 轮（#{turn.sequence}）·{' '}
                        {turn.injected_context
                          ? `实际注入 ${turn.injected_chars} 字符${turn.redactions_count > 0 ? `（已脱敏 ${turn.redactions_count} 处）` : ''}`
                          : '本轮无额外工作台注入'}
                      </summary>
                      <pre style={{ whiteSpace: 'pre-wrap', margin: '4px 0 0', fontSize: 11, color: 'var(--color-text-secondary)' }}>
                        {turn.injected_context ?? '（无额外注入，仅发送用户原始消息）'}
                      </pre>
                    </details>
                  ))}
                </div>
              </details>
            )}
          </div>
        )}
      </div>

      {/* Message stream */}
      <div className="session-body">
        {feedback && (
          <div className="session-toast-layer" role="status" aria-live="polite">
            <div className={`session-toast ${feedback.tone === 'error' ? 'is-error' : ''}`}>
              <span className="session-toast-text">{feedback.text}</span>
              <button
                type="button"
                className="session-toast-close"
                aria-label="关闭通知"
                onClick={() => setFeedback(null)}
              >
                <X size={13} />
              </button>
            </div>
          </div>
        )}
        <div
          className="session-messages"
          ref={messagesContainerRef}
          onWheel={(e) => {
            if (e.deltaY < 0) {
              shouldAutoScrollRef.current = false;
              const el = messagesContainerRef.current;
              if (el && el.scrollHeight - el.scrollTop - el.clientHeight > 12) {
                setShowScrollToBottom(true);
              }
            }
          }}
          onScroll={(e) => {
            const el = e.currentTarget;
            const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
            const atBottom = distFromBottom <= 48;
            shouldAutoScrollRef.current = atBottom;
            setShowScrollToBottom((prev) => (prev === !atBottom ? prev : !atBottom));
          }}
        >
        {session.status === 'unrecoverable' && (
          <div className="msg-bubble system" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
            <span>会话已断开：{session.recovery_reason ?? '连接中断'}</span>
            <button
              className="btn-secondary"
              style={{ minHeight: 28, fontSize: 12, padding: '0 8px' }}
              onClick={async () => {
                try {
                  await api.recoverSession(session.id);
                  onRefreshAll();
                } catch (err) {
                  showFeedback(`恢复会话失败：${(err as Error).message}`, 'error');
                }
              }}
            >
              尝试恢复
            </button>
          </div>
        )}

        {loadedSessionId === session.id && events.length === 0 && !isRunning && (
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
            const userAttachments = Array.isArray(ev.payload.attachments)
              ? (ev.payload.attachments as Array<{ id?: string; fileName?: string; path?: string }>).filter(
                  (a) => Boolean(a?.id)
                )
              : [];
            const userText = String(ev.payload.text ?? '');
            return (
              <div key={ev.id} className="msg-user-row">
                <div className="msg-user-bubble" title={formatDisplayTime(ev.created_at)}>
                  {userAttachments.length > 0 && (
                    <div className="msg-user-images">
                      {userAttachments.map((att, idx) => (
                        <a
                          key={att.id ?? idx}
                          href={`/api/attachments/${att.id}/content`}
                          target="_blank"
                          rel="noreferrer"
                          className="msg-user-image-link"
                          title={att.fileName ?? '查看图片'}
                        >
                          <img
                            src={`/api/attachments/${att.id}/content`}
                            alt={att.fileName ?? '上传的图片'}
                            className="msg-user-image-thumb"
                            loading="lazy"
                          />
                        </a>
                      ))}
                    </div>
                  )}
                  {userText && <div style={{ whiteSpace: 'pre-wrap' }}>{userText}</div>}
                </div>
              </div>
            );
          }

          if (ev.event_type === 'slack_reply_draft') {
            const draftPayload = ev.payload as unknown as SlackReplyDraftPayload;
            const status = draftPayload.status ?? 'pending';
            const isEditable = status === 'pending' || status === 'failed';
            const currentText = replyDraftEdits[ev.id] ?? draftPayload.text ?? '';
            const busy = Boolean(replyDraftBusy[ev.id]);
            const borderColor =
              status === 'sent'
                ? '#10B981'
                : status === 'dismissed'
                  ? 'var(--color-border)'
                  : status === 'failed'
                    ? 'var(--color-danger)'
                    : '#F59E0B';
            const bgColor =
              status === 'sent'
                ? 'var(--color-success-soft, #ECFDF5)'
                : status === 'dismissed'
                  ? 'var(--color-surface-muted)'
                  : status === 'failed'
                    ? 'var(--color-danger-soft)'
                    : 'var(--color-warning-soft)';
            const headerColor =
              status === 'sent'
                ? '#047857'
                : status === 'dismissed'
                  ? 'var(--color-text-tertiary)'
                  : status === 'failed'
                    ? 'var(--color-danger)'
                    : '#92400E';
            const isThreadReply = Boolean(draftPayload.thread_ts);
            const statusLabel =
              status === 'sent'
                ? isThreadReply
                  ? '✅ 已回复 Slack'
                  : '✅ 已发送 Slack 消息'
                : status === 'dismissed'
                  ? '已暂不回复'
                  : status === 'failed'
                    ? '⚠️ Slack 发送失败'
                    : isThreadReply
                      ? '待确认回复 Slack'
                      : '待确认发送 Slack 消息';

            return (
              <div
                key={ev.id}
                style={{
                  padding: '12px 14px',
                  background: bgColor,
                  border: `1px solid ${borderColor}`,
                  borderRadius: 10,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 8,
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600, fontSize: 13, color: headerColor }}>
                    <MessageSquareReply size={14} />
                    <span>{statusLabel}</span>
                  </div>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, color: 'var(--color-text-secondary)' }}>
                    <span className="mono">
                      #{draftPayload.channel_id}
                      {draftPayload.recipient_name ? ` · ${draftPayload.recipient_name}` : ''}
                    </span>
                    {draftPayload.permalink && /^https?:\/\//i.test(draftPayload.permalink) && (
                      <a
                        href={draftPayload.permalink}
                        target="_blank"
                        rel="noreferrer noopener"
                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, color: 'var(--color-primary)', textDecoration: 'none' }}
                      >
                        查看原线程 <ExternalLink size={11} />
                      </a>
                    )}
                  </div>
                </div>

                {isEditable ? (
                  <textarea
                    className="composer-textarea"
                    aria-label="Slack 回复内容"
                    style={{
                      minHeight: 84,
                      background: 'var(--color-surface)',
                      border: '1px solid var(--color-border)',
                      borderRadius: 6,
                      padding: '8px 10px',
                      fontSize: 13,
                      lineHeight: 1.5,
                      resize: 'vertical',
                    }}
                    disabled={busy}
                    value={currentText}
                    onChange={(e) => {
                      const val = e.target.value;
                      setReplyDraftEdits((prev) => ({ ...prev, [ev.id]: val }));
                    }}
                  />
                ) : (
                  <div
                    style={{
                      background: 'var(--color-surface)',
                      padding: '8px 10px',
                      borderRadius: 6,
                      border: '1px solid var(--color-border)',
                      whiteSpace: 'pre-wrap',
                      fontSize: 13,
                      lineHeight: 1.5,
                      color: status === 'dismissed' ? 'var(--color-text-tertiary)' : 'var(--color-text-primary)',
                    }}
                  >
                    {draftPayload.text}
                  </div>
                )}

                {status === 'sent' && draftPayload.sent_at && (
                  <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
                    发送时间：{formatDisplayTime(draftPayload.sent_at)}
                  </div>
                )}

                {status === 'failed' && draftPayload.error && (
                  <div style={{ fontSize: 12, color: 'var(--color-danger)' }}>
                    失败原因：{draftPayload.error}
                  </div>
                )}

                {isEditable && (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <button
                      type="button"
                      className="btn-primary"
                      style={{ minHeight: 30, fontSize: 12 }}
                      disabled={busy || !currentText.trim()}
                      onClick={async () => {
                        if (busy || !currentText.trim()) return;
                        const targetSessionId = session.id;
                        setReplyDraftBusy((prev) => ({ ...prev, [ev.id]: true }));
                        try {
                          const res = await api.confirmSlackReplyDraft(targetSessionId, ev.id, currentText);
                          if (activeSessionIdRef.current === targetSessionId) {
                            setEvents((prev) => prev.map((x) => (x.id === res.event.id ? res.event : x)));
                            if (res.ok) {
                              showFeedback('已回复至 Slack', 'info');
                            } else {
                              showFeedback(`回复 Slack 失败：${res.error ?? '未知错误'}`, 'error');
                            }
                          }
                          onRefreshAllRef.current();
                        } catch (err) {
                          if (activeSessionIdRef.current === targetSessionId) {
                            showFeedback(`回复 Slack 失败：${(err as Error).message}`, 'error');
                          }
                        } finally {
                          setReplyDraftBusy((prev) => ({ ...prev, [ev.id]: false }));
                        }
                      }}
                    >
                      {busy
                        ? '发送中...'
                        : status === 'failed'
                          ? '重试发送 Slack'
                          : isThreadReply
                            ? '一键确认回复 Slack'
                            : '一键确认发送 Slack'}
                    </button>
                    <button
                      type="button"
                      className="btn-secondary"
                      style={{ minHeight: 30, fontSize: 12 }}
                      disabled={busy}
                      onClick={async () => {
                        if (busy) return;
                        const targetSessionId = session.id;
                        setReplyDraftBusy((prev) => ({ ...prev, [ev.id]: true }));
                        try {
                          const res = await api.dismissSlackReplyDraft(targetSessionId, ev.id);
                          if (activeSessionIdRef.current === targetSessionId) {
                            setEvents((prev) => prev.map((x) => (x.id === res.event.id ? res.event : x)));
                            showFeedback('已取消本次 Slack 回复', 'info');
                          }
                          onRefreshAllRef.current();
                        } catch (err) {
                          if (activeSessionIdRef.current === targetSessionId) {
                            showFeedback(`取消失败：${(err as Error).message}`, 'error');
                          }
                        } finally {
                          setReplyDraftBusy((prev) => ({ ...prev, [ev.id]: false }));
                        }
                      }}
                    >
                      暂不回复
                    </button>
                  </div>
                )}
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

          const rawAgentText = String(ev.payload.text ?? ev.payload.explanation ?? JSON.stringify(ev.payload));
          const prefixVerdictMatch = rawAgentText.match(/^\[(approve_ready|changes_requested|needs_human)\]\s*/);
          const resolvedVerdict =
            (typeof ev.payload.verdict === 'string' &&
            (ev.payload.verdict === 'approve_ready' ||
              ev.payload.verdict === 'changes_requested' ||
              ev.payload.verdict === 'needs_human')
              ? ev.payload.verdict
              : prefixVerdictMatch?.[1]) ?? null;
          const cleanedVerdictText = prefixVerdictMatch
            ? rawAgentText.slice(prefixVerdictMatch[0].length)
            : rawAgentText;
          const displayAgentText = formatAgentMessageForDisplay(cleanedVerdictText);
          const verdictBadge =
            resolvedVerdict === 'approve_ready'
              ? { label: '审核通过 · 可 Approve', bg: '#ECFDF5', color: '#047857', border: '#A7F3D0' }
              : resolvedVerdict === 'changes_requested'
                ? { label: '发现问题 · 需修改', bg: '#FEF2F2', color: '#B91C1C', border: '#FECACA' }
                : resolvedVerdict === 'needs_human'
                  ? { label: '需人工介入', bg: '#FFFBEB', color: '#B45309', border: '#FDE68A' }
                  : null;
          const isCopied = copiedEventId === ev.id;
          const isForking = forkingEventId === ev.id;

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
              {verdictBadge && (
                <div style={{ marginBottom: 8 }}>
                  <span
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      fontSize: 12,
                      fontWeight: 600,
                      padding: '2px 10px',
                      borderRadius: 999,
                      background: verdictBadge.bg,
                      color: verdictBadge.color,
                      border: `1px solid ${verdictBadge.border}`,
                    }}
                  >
                    {verdictBadge.label}
                  </span>
                </div>
              )}
              <div className="msg-agent-text">
                <MarkdownView content={displayAgentText} allowFileCitations />
              </div>
              <div className="msg-agent-actions">
                <button
                  type="button"
                  className="msg-action-btn"
                  title={isCopied ? '已复制' : '复制回复'}
                  aria-label={isCopied ? '已复制' : '复制回复'}
                  onClick={() => void handleCopyAgentReply(ev.id, displayAgentText)}
                >
                  {isCopied ? <Check size={14} /> : <Copy size={14} />}
                </button>
                <button
                  type="button"
                  className="msg-action-btn"
                  title="从此回复 Fork 新会话"
                  aria-label="从此回复 Fork 新会话"
                  disabled={Boolean(forkingEventId)}
                  onClick={() => void handleForkFromEvent(ev.id)}
                >
                  {isForking ? <Loader2 size={14} className="spin-icon" /> : <GitFork size={14} />}
                </button>
                <span className="msg-action-time">{formatDisplayTime(ev.created_at)}</span>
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
                        showFeedback(`审批失败：${(err as Error).message}`, 'error');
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
                        showFeedback(`拒绝审批失败：${(err as Error).message}`, 'error');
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
                <MarkdownView content={formatAgentMessageForDisplay(liveStream.reply, true)} allowFileCitations />
              </div>
            )}
          </div>
        )}

        </div>
        {showScrollToBottom && (
          <button
            type="button"
            className="session-scroll-bottom-btn"
            aria-label="回到底部"
            onClick={scrollToBottom}
          >
            <ArrowDown size={14} />
            <span>{isRunning ? '新内容 · 回到底部' : '回到底部'}</span>
          </button>
        )}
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

        <div
          className={`codex-composer-card${isDraggingImage ? ' is-drag-over' : ''}`}
          onDragOver={(e) => {
            if (Array.from(e.dataTransfer.types).includes('Files')) {
              e.preventDefault();
              setIsDraggingImage(true);
            }
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setIsDraggingImage(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingImage(false);
            if (e.dataTransfer.files?.length) {
              void handleImageFilesUpload(e.dataTransfer.files);
            }
          }}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            style={{ display: 'none' }}
            onChange={(e) => {
              if (e.target.files?.length) {
                void handleImageFilesUpload(e.target.files);
              }
            }}
          />

          {pendingImages.length > 0 && (
            <div className="codex-composer-images" aria-label="待发送图片">
              {pendingImages.map((img) => (
                <div key={img.id} className="codex-composer-image-item">
                  <img
                    src={`/api/attachments/${img.id}/content`}
                    alt={img.file_name}
                    className="codex-composer-image-thumb"
                  />
                  <button
                    type="button"
                    className="codex-composer-image-remove"
                    title={`移除 ${img.file_name}`}
                    aria-label={`移除图片 ${img.file_name}`}
                    onClick={() => void handleRemovePendingImage(img)}
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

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
            placeholder="输入消息，输入 $ 调出 Skill，或粘贴/拖拽图片... (Enter 发送，Shift+Enter 换行)"
            value={draft}
            onChange={(e) => handleDraftInput(e.target.value)}
            onPaste={(e) => {
              const items = Array.from(e.clipboardData?.items ?? []);
              const imageFiles: File[] = [];
              for (const item of items) {
                if (item.kind === 'file' && item.type.startsWith('image/')) {
                  const f = item.getAsFile();
                  if (f) imageFiles.push(f);
                }
              }
              if (imageFiles.length === 0 && e.clipboardData?.files?.length) {
                for (const f of Array.from(e.clipboardData.files)) {
                  if (isSupportedImageFile(f)) imageFiles.push(f);
                }
              }
              if (imageFiles.length > 0) {
                if (!e.clipboardData?.getData('text/plain')) {
                  e.preventDefault();
                }
                void handleImageFilesUpload(imageFiles);
              }
            }}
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
              <button
                type="button"
                className="codex-image-upload-btn"
                title="上传图片（支持 PNG/JPG/WebP/GIF，也可直接粘贴或拖拽）"
                aria-label="上传图片"
                disabled={uploadingImage || sending}
                onClick={() => fileInputRef.current?.click()}
              >
                {uploadingImage ? <Loader2 size={14} className="spin-icon" /> : <ImagePlus size={14} />}
              </button>

              <select
                className="codex-inline-select"
                aria-label="选择模型"
                value={modelId}
                onChange={(e) => {
                  const nextM = e.target.value;
                  setModelId(nextM);
                  const normalized = normalizeEfforts(
                    availableModels.find((m) => m.id === nextM)?.supportedReasoningEfforts
                  );
                  if (normalized.length > 0 && !normalized.includes(effort)) {
                    setEffort(normalized[0]);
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

              {isReadOnlySession ? (
                <span
                  className="codex-inline-select"
                  aria-label="操作批准策略"
                  title="当前为只读会话，已强制锁定只读权限"
                  style={{ color: '#1D4ED8', backgroundColor: '#EFF6FF', cursor: 'default' }}
                >
                  只读（禁止写入）
                </span>
              ) : (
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
                  <option value="full">完全访问</option>
                  <option value="auto">帮我批准（工作区可写）</option>
                  <option value="ask">请求批准</option>
                </select>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {isRunning && (
                <button
                  type="button"
                  className="btn-danger-ghost"
                  style={{ minHeight: 30, height: 30, padding: '0 10px', borderRadius: 999, fontSize: 12 }}
                  title="强制停止当前思考"
                  onClick={async () => {
                    try {
                      await api.interruptSession(session.id);
                      setLiveStream(null);
                      onRefreshAll();
                    } catch (err) {
                      showFeedback(`停止失败：${(err as Error).message}`, 'error');
                    }
                  }}
                >
                  <Square size={11} />
                  <span>停止</span>
                </button>
              )}
              <button
                className="btn-dark"
                style={{ minHeight: 30, height: 30, padding: '0 12px', borderRadius: 999, fontSize: 12 }}
                disabled={(sending && !isRunning) || uploadingImage || (!draft.trim() && pendingImages.length === 0)}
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

function formatAgentMessageForDisplay(raw: string, isStreaming = false): string {
  // Replace complete or in-progress ```slack-reply-draft fenced blocks ONLY during live streaming
  // so raw JSON never flashes before SessionService persists the interactive card.
  if (isStreaming && /```slack-reply-draft/i.test(raw)) {
    raw = raw
      .replace(/```slack-reply-draft[\s\S]*?```/gi, '\n\n_正在生成 Slack 回复确认卡片..._\n\n')
      .replace(/```slack-reply-draft[\s\S]*$/i, '\n\n_正在生成 Slack 回复确认卡片..._')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  const verdictIdx = raw.indexOf('"verdict"');
  if (verdictIdx < 0) return raw;

  const startIdx = raw.lastIndexOf('{', verdictIdx);
  if (startIdx < 0) return raw;

  let depth = 0;
  let inString = false;
  let escaped = false;
  let endIdx = -1;
  for (let i = startIdx; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }
  if (endIdx < 0) return raw;

  try {
    const parsed = JSON.parse(raw.slice(startIdx, endIdx + 1)) as {
      verdict?: string;
      summary?: string;
      issues?: unknown[];
      slack_reply?: string;
    };
    if (!parsed || typeof parsed.verdict !== 'string') return raw;

    const verdictMap: Record<string, string> = {
      approve_ready: '✅ 审核通过（可 Approve）',
      changes_requested: '⚠️ 发现问题（建议修改）',
      needs_human: '🔍 需人工介入',
    };
    const before = raw.slice(0, startIdx).trim();
    const after = raw.slice(endIdx + 1).trim();
    const sections: string[] = [];

    if (before) sections.push(before);
    sections.push(`### ${verdictMap[parsed.verdict] ?? parsed.verdict}`);
    if (parsed.summary) sections.push(parsed.summary.trim());
    if (Array.isArray(parsed.issues) && parsed.issues.length > 0) {
      sections.push(
        `**问题清单**\n\n${parsed.issues.map((iss, idx) => `${idx + 1}. ${String(iss).trim()}`).join('\n\n')}`
      );
    }
    if (typeof parsed.slack_reply === 'string' && parsed.slack_reply.trim()) {
      const quoted = parsed.slack_reply
        .trim()
        .split('\n')
        .map((line) => `> ${line}`)
        .join('\n');
      sections.push(`**建议 Slack 回复**\n\n${quoted}`);
    }
    if (after) sections.push(after);
    return sections.join('\n\n');
  } catch {
    return raw;
  }
}
