import React, { useState } from 'react';
import {
  Archive,
  ArchiveRestore,
  BarChart3,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Eye,
  LayoutGrid,
  Loader2,
  MessageSquarePlus,
  Pin,
  Settings,
  Terminal,
} from 'lucide-react';
import type { AgentSession, Card } from '@shared/types';
import { formatDisplayTime } from '@shared/time';
import { sessionNumber } from '../session-label';

export type ActivePage = 'board' | 'usage' | 'settings';

interface SidebarProps {
  activePage: ActivePage;
  onSelectPage: (page: ActivePage) => void;
  sessions: AgentSession[];
  cardsById: Map<string, Card>;
  activeSessionId: string | null;
  onSelectSession: (session: AgentSession) => void;
  onSessionAction: (sessionId: string, action: 'pin' | 'unpin' | 'archive' | 'unarchive') => Promise<void>;
  onStartStandaloneSession?: (kind: 'standalone' | 'review') => Promise<void>;
}

function renderStatusBadge(status: AgentSession['status']) {
  if (status === 'running' || status === 'preparing') {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--color-primary)', fontWeight: 500 }}>
        <Loader2 size={12} className="spin-icon" />
        <span>运行中</span>
      </span>
    );
  }
  if (status === 'waiting_user') {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: '#B45309' }}>
        <span className="status-dot" style={{ width: 7, height: 7, background: 'var(--color-warning)' }} />
        <span>待确认</span>
      </span>
    );
  }
  if (status === 'completed') {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, color: 'var(--color-text-tertiary)' }}>
        <CheckCircle2 size={12} />
        <span>已完成</span>
      </span>
    );
  }
  if (status === 'failed' || status === 'unrecoverable') {
    return (
      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--color-danger)' }}>
        <span className="status-dot" style={{ width: 7, height: 7, background: 'var(--color-danger)' }} />
        <span>异常</span>
      </span>
    );
  }
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, color: 'var(--color-text-tertiary)' }}>
      <span className="status-dot" style={{ width: 7, height: 7, background: 'var(--color-success)' }} />
      <span>空闲</span>
    </span>
  );
}

export const Sidebar: React.FC<SidebarProps> = ({
  activePage,
  onSelectPage,
  sessions,
  cardsById,
  activeSessionId,
  onSelectSession,
  onSessionAction,
  onStartStandaloneSession,
}) => {
  const [showArchived, setShowArchived] = useState(false);

  const visibleSessions = sessions.filter((s) => !s.archived && s.status !== 'closed');
  const archivedSessions = sessions.filter((s) => s.archived || s.status === 'closed');

  const renderSessionRow = (sess: AgentSession, isArchivedRow: boolean) => {
    const card = sess.card_id ? cardsById.get(sess.card_id) : undefined;
    const displayTitle = card?.title ?? sess.title ?? sess.card_id ?? '自由对话';
    const isActive = activeSessionId === sess.id;

    return (
      <div
        key={sess.id}
        className={`session-nav-item ${isActive ? 'active' : ''}`}
        role="button"
        tabIndex={0}
        onClick={() => onSelectSession(sess)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelectSession(sess);
          }
        }}
        style={{ cursor: 'pointer' }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 4 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            {renderStatusBadge(sess.status)}
            {sess.unread_count > 0 && (
              <span
                style={{
                  background: 'var(--color-primary)',
                  color: '#FFFFFF',
                  fontSize: 11,
                  fontWeight: 600,
                  padding: '0 6px',
                  borderRadius: 999,
                  lineHeight: '16px',
                }}
              >
                未读
              </span>
            )}
          </div>

          <div
            className="session-row-actions"
            style={{ display: 'inline-flex', alignItems: 'center', gap: 2 }}
            onClick={(e) => e.stopPropagation()}
          >
            {!isArchivedRow && (
              <button
                type="button"
                className="icon-btn"
                style={{
                  width: 24,
                  height: 24,
                  color: sess.pinned ? 'var(--color-primary)' : 'var(--color-text-tertiary)',
                }}
                title={sess.pinned ? '取消置顶' : '置顶会话'}
                aria-label={sess.pinned ? '取消置顶' : '置顶会话'}
                onClick={() => onSessionAction(sess.id, sess.pinned ? 'unpin' : 'pin')}
              >
                <Pin size={12} />
              </button>
            )}
            <button
              type="button"
              className="icon-btn"
              style={{ width: 24, height: 24, color: 'var(--color-text-tertiary)' }}
              title={isArchivedRow ? '取消归档' : '归档会话'}
              aria-label={isArchivedRow ? '取消归档' : '归档会话'}
              onClick={() => onSessionAction(sess.id, isArchivedRow ? 'unarchive' : 'archive')}
            >
              {isArchivedRow ? <ArchiveRestore size={12} /> : <Archive size={12} />}
            </button>
          </div>
        </div>

        <div
          style={{
            fontSize: 13,
            fontWeight: sess.unread_count > 0 ? 600 : 500,
            color: 'var(--color-text)',
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
          title={displayTitle}
        >
          {sess.pinned && <span style={{ color: 'var(--color-primary)', marginRight: 4 }}>•</span>}
          {sess.session_kind === 'standalone' && (
            <span style={{ fontSize: 10, padding: '1px 4px', borderRadius: 4, background: 'var(--color-surface-muted)', color: 'var(--color-text-secondary)', marginRight: 4 }}>
              对话
            </span>
          )}
          {(sess.permission_mode === 'read_only' || sess.session_kind === 'review' || sess.session_kind === 'question') && (
            <span style={{ fontSize: 10, padding: '1px 4px', borderRadius: 4, background: '#EFF6FF', color: '#1D4ED8', marginRight: 4 }}>
              只读
            </span>
          )}
          {displayTitle}
        </div>

        <div style={{ fontSize: 11, color: 'var(--color-text-tertiary)' }}>
          {formatDisplayTime(sess.last_message_at ?? sess.created_at, { shortToday: true })}
          {sessionNumber(card, sess.id)}
        </div>
      </div>
    );
  };

  return (
    <aside className="sidebar" aria-label="侧边导航与会话列表">
      <div className="sidebar-brand">
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Terminal size={18} color="var(--color-primary)" />
          <span>Agent Workbench</span>
        </span>
      </div>

      <div className="sidebar-scroll">
        <div>
          <div className="sidebar-section-title">工作台</div>
          <button
            className={`nav-item ${activePage === 'board' ? 'active' : ''}`}
            onClick={() => onSelectPage('board')}
          >
            <span className="nav-item-left">
              <LayoutGrid size={16} />
              <span>任务看板</span>
            </span>
          </button>
          <button
            className={`nav-item ${activePage === 'usage' ? 'active' : ''}`}
            onClick={() => onSelectPage('usage')}
          >
            <span className="nav-item-left">
              <BarChart3 size={16} />
              <span>API 用量</span>
            </span>
          </button>
          <button
            className={`nav-item ${activePage === 'settings' ? 'active' : ''}`}
            onClick={() => onSelectPage('settings')}
          >
            <span className="nav-item-left">
              <Settings size={16} />
              <span>设置</span>
            </span>
          </button>
        </div>

        <div>
          <div className="sidebar-section-title">
            <span>会话</span>
            <span>{visibleSessions.length}</span>
          </div>
          {onStartStandaloneSession && (
            <div style={{ display: 'flex', gap: 6, padding: '0 4px 8px' }}>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, minHeight: 28, fontSize: 12, padding: '0 6px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}
                onClick={() => void onStartStandaloneSession('standalone')}
              >
                <MessageSquarePlus size={13} />
                <span>新建对话</span>
              </button>
              <button
                type="button"
                className="btn-secondary"
                style={{ flex: 1, minHeight: 28, fontSize: 12, padding: '0 6px', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', gap: 4 }}
                onClick={() => void onStartStandaloneSession('review')}
              >
                <Eye size={13} />
                <span>只读分析</span>
              </button>
            </div>
          )}
          {visibleSessions.length === 0 ? (
            <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', padding: '4px 8px' }}>
              暂无会话
            </div>
          ) : (
            visibleSessions.map((sess) => renderSessionRow(sess, false))
          )}

          {archivedSessions.length > 0 && (
            <div style={{ marginTop: 10 }}>
              <button
                type="button"
                className="sidebar-section-title"
                style={{ width: '100%', padding: '4px 6px', justifyContent: 'flex-start', gap: 4 }}
                onClick={() => setShowArchived((v) => !v)}
              >
                {showArchived ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>已归档 ({archivedSessions.length})</span>
              </button>
              {showArchived && archivedSessions.map((sess) => renderSessionRow(sess, true))}
            </div>
          )}
        </div>
      </div>
    </aside>
  );
};
