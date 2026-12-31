import React, { useState } from 'react';
import {
  LayoutGrid,
  List,
  Plus,
  RefreshCw,
  Search,
} from 'lucide-react';
import type { Board, Card, CoreStatus } from '@shared/types';
import { formatDisplayTime } from '@shared/time';
import { CardItem } from './CardItem';

interface BoardViewProps {
  board: Board | null;
  cards: Card[];
  search: string;
  onSearchChange: (v: string) => void;
  archiveScope: 'active' | 'archived' | 'all';
  onArchiveScopeChange: (v: 'active' | 'archived' | 'all') => void;
  priorityFilter: string;
  onPriorityFilterChange: (v: string) => void;
  sourceFilter: string;
  onSourceFilterChange: (v: string) => void;
  sortMode: 'default' | 'updated_desc' | 'resumed_desc';
  onSortModeChange: (v: 'default' | 'updated_desc' | 'resumed_desc') => void;
  onRefresh: () => void;
  onOpenNewCard: (defaultStatus?: CoreStatus) => void;
  onSelectCard: (card: Card) => void;
  onMoveCard: (card: Card, targetStatus: CoreStatus) => Promise<void>;
}

const STATUS_DOT_COLOR: Record<CoreStatus, string> = {
  planned: 'var(--color-primary)',
  in_progress: 'var(--color-warning)',
  pending_review: 'var(--color-purple)',
  blocked: 'var(--color-danger)',
  done: 'var(--color-success)',
  canceled: 'var(--color-text-tertiary)',
};

export const BoardView: React.FC<BoardViewProps> = ({
  board,
  cards,
  search,
  onSearchChange,
  archiveScope,
  onArchiveScopeChange,
  priorityFilter,
  onPriorityFilterChange,
  sourceFilter,
  onSourceFilterChange,
  sortMode,
  onSortModeChange,
  onRefresh,
  onOpenNewCard,
  onSelectCard,
  onMoveCard,
}) => {
  const [viewMode, setViewMode] = useState<'board' | 'list'>('board');
  const [dragOverStatus, setDragOverStatus] = useState<CoreStatus | null>(null);

  const visibleColumns = (board?.columns ?? []).filter((c) => c.visible).sort((a, b) => a.order - b.order);

  const handleDragStart = (e: React.DragEvent, card: Card) => {
    e.dataTransfer.setData('text/plain', card.id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDrop = async (e: React.DragEvent, targetStatus: CoreStatus) => {
    e.preventDefault();
    setDragOverStatus(null);
    const cardId = e.dataTransfer.getData('text/plain');
    const card = cards.find((c) => c.id === cardId);
    if (card && card.status !== targetStatus) {
      // Sec 5.2 & 24.2: Dragging ONLY changes status, NEVER starts Agent session
      await onMoveCard(card, targetStatus);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <div className="toolbar" role="region" aria-label="筛选和视图工具条">
        <div className="search-wrap">
          <Search size={16} />
          <input
            className="input-control"
            placeholder="搜索标题、摘要、评论、ID、PR..."
            value={search}
            onChange={(e) => onSearchChange(e.target.value)}
            aria-label="全局搜索任务"
          />
        </div>

        <select
          className="select-control"
          aria-label="归档范围"
          value={archiveScope}
          onChange={(e) => onArchiveScopeChange(e.target.value as 'active' | 'archived' | 'all')}
        >
          <option value="active">活动任务</option>
          <option value="archived">已归档</option>
          <option value="all">全部</option>
        </select>

        <select
          className="select-control"
          aria-label="优先级筛选"
          value={priorityFilter}
          onChange={(e) => onPriorityFilterChange(e.target.value)}
        >
          <option value="">全部优先级</option>
          <option value="P0">P0</option>
          <option value="P1">P1</option>
          <option value="P2">P2</option>
          <option value="P3">P3</option>
        </select>

        <select
          className="select-control"
          aria-label="来源筛选"
          value={sourceFilter}
          onChange={(e) => onSourceFilterChange(e.target.value)}
        >
          <option value="">全部来源</option>
          <option value="slack">Slack</option>
          <option value="github">GitHub</option>
          <option value="notion">Notion</option>
          <option value="manual">手动</option>
        </select>

        <select
          className="select-control"
          aria-label="排序方式"
          value={sortMode}
          onChange={(e) => onSortModeChange(e.target.value as 'default' | 'updated_desc' | 'resumed_desc')}
        >
          <option value="default">默认看板规则</option>
          <option value="updated_desc">最近更新时间</option>
          <option value="resumed_desc">最近恢复时间</option>
        </select>

        <div style={{ display: 'flex', gap: 4, marginLeft: 'auto' }}>
          <button
            className="icon-btn"
            aria-label="看板视图"
            style={{ background: viewMode === 'board' ? 'var(--color-surface-hover)' : undefined }}
            onClick={() => setViewMode('board')}
          >
            <LayoutGrid size={18} />
          </button>
          <button
            className="icon-btn"
            aria-label="列表视图"
            style={{ background: viewMode === 'list' ? 'var(--color-surface-hover)' : undefined }}
            onClick={() => setViewMode('list')}
          >
            <List size={18} />
          </button>
          <button className="icon-btn" aria-label="刷新看板" onClick={onRefresh}>
            <RefreshCw size={18} />
          </button>
        </div>
      </div>

      {viewMode === 'board' ? (
        <div className="board-columns-wrap">
          {visibleColumns.map((col) => {
            const colCards = cards.filter((c) => c.status === col.status);
            return (
              <section key={col.status} className="kanban-column" aria-label={`${col.label} 列`}>
                <div className="column-header">
                  <div className="column-title-group">
                    <span className="status-dot" style={{ background: STATUS_DOT_COLOR[col.status] }} />
                    <span>{col.label}</span>
                    <span className="column-count">{colCards.length}</span>
                  </div>
                  <button
                    className="icon-btn"
                    style={{ width: 32, height: 32 }}
                    aria-label={`在 ${col.label} 新建任务`}
                    onClick={() => onOpenNewCard(col.status)}
                  >
                    <Plus size={16} />
                  </button>
                </div>

                <div
                  className={`column-cards ${dragOverStatus === col.status ? 'drag-over' : ''}`}
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragOverStatus(col.status);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                      setDragOverStatus(null);
                    }
                  }}
                  onDrop={(e) => handleDrop(e, col.status)}
                >
                  {colCards.map((card) => (
                    <CardItem
                      key={card.id}
                      card={card}
                      onClick={() => onSelectCard(card)}
                      onDragStart={handleDragStart}
                    />
                  ))}
                  {colCards.length === 0 && (
                    <div
                      style={{
                        border: '1px dashed var(--color-border)',
                        borderRadius: 'var(--radius-card)',
                        padding: 'var(--space-5)',
                        textAlign: 'center',
                        color: 'var(--color-text-placeholder)',
                        fontSize: 13,
                      }}
                    >
                      暂无任务
                    </div>
                  )}
                </div>
              </section>
            );
          })}
        </div>
      ) : (
        <div className="page-scroll">
          <table style={{ width: '100%', borderCollapse: 'collapse' }}>
            <thead>
              <tr style={{ borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: 'var(--color-text-tertiary)', fontSize: 12 }}>
                <th style={{ padding: '10px 8px' }}>ID</th>
                <th style={{ padding: '10px 8px' }}>标题</th>
                <th style={{ padding: '10px 8px' }}>状态</th>
                <th style={{ padding: '10px 8px' }}>优先级</th>
                <th style={{ padding: '10px 8px' }}>更新时间</th>
              </tr>
            </thead>
            <tbody>
              {cards.map((c) => {
                const statusLabel = board?.columns.find((col) => col.status === c.status)?.label ?? c.status;
                return (
                  <tr
                    key={c.id}
                    onClick={() => onSelectCard(c)}
                    style={{ borderBottom: '1px solid var(--color-border)', cursor: 'pointer' }}
                  >
                    <td className="mono" style={{ padding: '12px 8px', color: 'var(--color-text-tertiary)' }}>{c.id}</td>
                    <td style={{ padding: '12px 8px', fontWeight: 500 }}>{c.title}</td>
                    <td style={{ padding: '12px 8px' }}>{statusLabel}</td>
                    <td style={{ padding: '12px 8px' }}>{c.priority ?? '—'}</td>
                    <td style={{ padding: '12px 8px', color: 'var(--color-text-tertiary)' }}>
                      {formatDisplayTime(c.updated_at)}
                    </td>
                  </tr>
                );
              })}
              {cards.length === 0 && (
                <tr>
                  <td colSpan={5} style={{ padding: 24, textAlign: 'center', color: 'var(--color-text-placeholder)' }}>
                    暂无任务
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
