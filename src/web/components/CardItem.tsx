import React from 'react';
import { MessageSquare, Paperclip, Link2, Terminal } from 'lucide-react';
import type { Card } from '@shared/types';
import { formatDisplayTime } from '@shared/time';

interface CardItemProps {
  card: Card;
  onClick: () => void;
  onDragStart: (e: React.DragEvent, card: Card) => void;
}

export const CardItem: React.FC<CardItemProps> = ({ card, onClick, onDragStart }) => {
  const priorityClass =
    card.priority === 'P0'
      ? 'pill-p0'
      : card.priority === 'P1'
        ? 'pill-p1'
        : card.priority === 'P2'
          ? 'pill-p2'
          : 'pill-p3';

  const primarySource = card.source_refs[0]?.source_system;

  return (
    <article
      className="kanban-card"
      draggable
      tabIndex={0}
      role="button"
      aria-label={`打开任务 ${card.title}`}
      onClick={onClick}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onClick();
        }
      }}
      onDragStart={(e) => onDragStart(e, card)}
    >
      <div className="card-top-row">
        <span className="card-id">{card.id}</span>
        <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
          {card.unread && <span className="pill pill-new">NEW</span>}
          {card.priority && <span className={`pill ${priorityClass}`}>{card.priority}</span>}
        </div>
      </div>

      <h3 className="card-title">{card.title}</h3>

      {(card.summary || card.description) && (
        <p className="card-summary">{card.summary || card.description}</p>
      )}

      {card.status === 'blocked' && card.blocked_reason && (
        <div
          style={{
            fontSize: 12,
            color: 'var(--color-danger)',
            background: 'var(--color-danger-soft)',
            padding: '4px 8px',
            borderRadius: 'var(--radius-control)',
          }}
        >
          阻塞：{card.blocked_reason}
        </div>
      )}

      <div className="card-footer">
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
          {primarySource && (
            <span className="pill pill-muted">
              <Link2 size={12} />
              {primarySource}
            </span>
          )}
          {card.session_refs.length > 0 && (
            <span className="pill pill-p2">
              <Terminal size={12} />
              Codex
            </span>
          )}
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
          {card.comment_count > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <MessageSquare size={12} />
              {card.comment_count}
            </span>
          )}
          {card.attachment_count > 0 && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
              <Paperclip size={12} />
              {card.attachment_count}
            </span>
          )}
          <span>{formatDisplayTime(card.updated_at, { shortToday: true })}</span>
        </div>
      </div>
    </article>
  );
};
