import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AgentSession, Board, Card, CoreStatus, ProviderCapabilities } from '@shared/types';
import { api } from './api/client';
import { ActivePage, Sidebar } from './components/Sidebar';
import { BoardView } from './components/BoardView';
import { SessionPane } from './components/SessionPane';
import { CardDetailModal } from './components/CardDetailModal';
import { NewCardModal } from './components/NewCardModal';
import { BLOCK_REASON_PRESETS, ReasonDialog } from './components/ReasonDialog';
import { SettingsView } from './components/SettingsView';
import { UsageView } from './components/UsageView';

export const App: React.FC = () => {
  const [activePage, setActivePage] = useState<ActivePage>('board');
  const [boards, setBoards] = useState<Board[]>([]);
  const [cards, setCards] = useState<Card[]>([]);
  const [sessions, setSessions] = useState<AgentSession[]>([]);
  const [capabilities, setCapabilities] = useState<ProviderCapabilities | null>(null);
  const [resources, setResources] = useState<Record<string, unknown> | null>(null);

  // Filters
  const [search, setSearch] = useState('');
  const [archiveScope, setArchiveScope] = useState<'active' | 'archived' | 'all'>('active');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [sortMode, setSortMode] = useState<'default' | 'updated_desc' | 'resumed_desc'>('default');

  // UI state (drafts preserved across session switches per Sec 7.2 & 24)
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [sessionPaneOpen, setSessionPaneOpen] = useState(false);
  const [sessionPaneWidth, setSessionPaneWidth] = useState<number>(() => {
    const saved = Number(window.localStorage.getItem('workbench:session_drawer_width_v2'));
    if (Number.isFinite(saved) && saved >= 400) return saved;
    return Math.min(980, Math.max(780, Math.round(window.innerWidth * 0.62)));
  });
  const [sessionDrafts, setSessionDrafts] = useState<Record<string, string>>({});
  const [selectedCardId, setSelectedCardId] = useState<string | null>(null);
  const [newCardModalOpen, setNewCardModalOpen] = useState(false);
  const [newCardDefaultStatus, setNewCardDefaultStatus] = useState<CoreStatus>('planned');
  const [pendingBlockCard, setPendingBlockCard] = useState<Card | null>(null);
  const [toastError, setToastError] = useState<string | null>(null);

  const currentBoard = boards[0] ?? null;
  const refreshSeqRef = useRef(0);

  const refreshData = useCallback(async () => {
    const seq = ++refreshSeqRef.current;
    try {
      const [boardRes, cardsRes, sessRes, capRes] = await Promise.all([
        api.getBoards(),
        api.getCards({
          archiveScope,
          search: search || undefined,
          priority: priorityFilter || undefined,
          sourceSystem: sourceFilter || undefined,
          sortMode,
        }),
        api.getSessions(),
        api.getCapabilities(),
      ]);
      if (seq !== refreshSeqRef.current) return;
      setBoards(boardRes.boards);
      setCards(cardsRes.cards);
      setSessions(sessRes.sessions);
      setResources(sessRes.resources);
      setCapabilities(capRes.capabilities);
    } catch (err) {
      if (seq !== refreshSeqRef.current) return;
      setToastError((err as Error).message);
    }
  }, [archiveScope, search, priorityFilter, sourceFilter, sortMode]);

  const refreshDataRef = useRef(refreshData);
  refreshDataRef.current = refreshData;

  useEffect(() => {
    refreshData();
  }, [refreshData]);

  // SSE realtime refresh (mount once; never tear down on search/filter changes)
  useEffect(() => {
    const es = new EventSource('/api/events/stream');
    const onUpdate = () => refreshDataRef.current();
    es.addEventListener('card_updated', onUpdate);
    es.addEventListener('board_updated', onUpdate);
    es.addEventListener('session_updated', onUpdate);
    return () => es.close();
  }, []);

  const cardsById = useMemo(() => new Map(cards.map((c) => [c.id, c])), [cards]);
  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? null,
    [sessions, activeSessionId]
  );

  const handleMoveCard = async (card: Card, targetStatus: CoreStatus) => {
    setToastError(null);
    if (targetStatus === 'blocked') {
      setPendingBlockCard(card);
      return;
    }
    try {
      await api.transitionCard(card.id, {
        target_status: targetStatus,
        expected_version: card.version,
        explicit_user_action: true,
      });
      await refreshData();
    } catch (err) {
      setToastError((err as Error).message);
    }
  };

  const handleResizeStart = (e: React.PointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startWidth = sessionPaneWidth;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';

    const onMove = (ev: PointerEvent) => {
      const maxWidth = Math.max(520, Math.floor(window.innerWidth * 0.88));
      const next = Math.min(maxWidth, Math.max(360, startWidth + (startX - ev.clientX)));
      setSessionPaneWidth(next);
    };

    const onUp = (ev: PointerEvent) => {
      const maxWidth = Math.max(520, Math.floor(window.innerWidth * 0.88));
      const finalWidth = Math.min(maxWidth, Math.max(360, startWidth + (startX - ev.clientX)));
      window.localStorage.setItem('workbench:session_drawer_width_v2', String(finalWidth));
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  return (
    <div
      className={`workbench-shell ${sessionPaneOpen ? '' : 'session-collapsed'}`}
      style={{ '--session-pane-width': `${sessionPaneWidth}px` } as React.CSSProperties}
    >
      <Sidebar
        activePage={activePage}
        onSelectPage={setActivePage}
        sessions={sessions}
        cardsById={cardsById}
        activeSessionId={activeSessionId}
        onSelectSession={(sess) => {
          setActiveSessionId(sess.id);
          setSessionPaneOpen(true);
          if (sess.unread_count > 0) {
            api.controlSession(sess.id, 'mark_read').then(refreshData).catch(() => {});
          }
        }}
        onSessionAction={async (sessionId, action) => {
          await api.controlSession(sessionId, action);
          await refreshData();
        }}
        onStartStandaloneSession={async () => {
          setToastError(null);
          try {
            const res = await api.startStandaloneSession({ session_kind: 'standalone' });
            setActiveSessionId(res.session.id);
            setSessionPaneOpen(true);
            await refreshData();
          } catch (err) {
            setToastError((err as Error).message);
          }
        }}
      />

      <main className="main-pane">
        {toastError && (
          <div
            style={{
              padding: '8px 24px',
              background: 'var(--color-danger-soft)',
              color: 'var(--color-danger)',
              fontSize: 13,
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
            }}
          >
            <span>{toastError}</span>
            <button onClick={() => setToastError(null)} style={{ color: 'var(--color-danger)', fontWeight: 600 }}>
              关闭
            </button>
          </div>
        )}

        {activePage === 'board' && (
          <BoardView
            board={currentBoard}
            cards={cards}
            search={search}
            onSearchChange={setSearch}
            archiveScope={archiveScope}
            onArchiveScopeChange={setArchiveScope}
            priorityFilter={priorityFilter}
            onPriorityFilterChange={setPriorityFilter}
            sourceFilter={sourceFilter}
            onSourceFilterChange={setSourceFilter}
            sortMode={sortMode}
            onSortModeChange={setSortMode}
            onRefresh={refreshData}
            onOpenNewCard={(defaultStatus = 'planned') => {
              setNewCardDefaultStatus(defaultStatus);
              setNewCardModalOpen(true);
            }}
            onSelectCard={(card) => setSelectedCardId(card.id)}
            onMoveCard={handleMoveCard}
          />
        )}

        {activePage === 'usage' && <UsageView />}

        {activePage === 'settings' && <SettingsView board={currentBoard} onBoardUpdated={refreshData} />}
      </main>

      {sessionPaneOpen && (
        <>
          <div
            className="session-drawer-backdrop"
            aria-hidden="true"
            onClick={() => setSessionPaneOpen(false)}
          />
          <SessionPane
            session={activeSession}
            card={activeSession?.card_id ? cardsById.get(activeSession.card_id) ?? null : null}
            capabilities={capabilities}
            resources={resources}
            drafts={sessionDrafts}
            onDraftChange={(sid, val) => setSessionDrafts((prev) => ({ ...prev, [sid]: val }))}
            onSelectSession={(sess) => {
              setActiveSessionId(sess.id);
              setSessionPaneOpen(true);
            }}
            onRefreshAll={refreshData}
            onResizeStart={handleResizeStart}
            onCollapse={() => setSessionPaneOpen(false)}
          />
        </>
      )}

      <CardDetailModal
        cardId={selectedCardId}
        capabilities={capabilities}
        onClose={() => setSelectedCardId(null)}
        onRefreshBoard={refreshData}
        onSelectSession={(sess) => {
          setActiveSessionId(sess.id);
          setSessionPaneOpen(true);
        }}
      />

      <NewCardModal
        open={newCardModalOpen}
        defaultStatus={newCardDefaultStatus}
        onClose={() => setNewCardModalOpen(false)}
        onCreate={async (data) => {
          await api.createCard({ ...data, board_id: currentBoard?.id });
          await refreshData();
        }}
      />

      <ReasonDialog
        open={Boolean(pendingBlockCard)}
        title="标记为阻塞中"
        label="阻塞原因（必填）"
        placeholder="请输入自定义阻塞原因"
        confirmLabel="确认阻塞"
        required
        presetOptions={BLOCK_REASON_PRESETS}
        onCancel={() => setPendingBlockCard(null)}
        onConfirm={async (reason) => {
          if (!pendingBlockCard) return;
          await api.transitionCard(pendingBlockCard.id, {
            target_status: 'blocked',
            reason,
            expected_version: pendingBlockCard.version,
            explicit_user_action: true,
          });
          setPendingBlockCard(null);
          await refreshData();
        }}
      />
    </div>
  );
};
