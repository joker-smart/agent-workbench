import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import type { CoreStatus, Priority } from '@shared/types';

interface NewCardModalProps {
  open: boolean;
  defaultStatus: CoreStatus;
  onClose: () => void;
  onCreate: (data: {
    title: string;
    summary: string;
    description: string;
    status: CoreStatus;
    priority: Priority;
  }) => Promise<void>;
}

export const NewCardModal: React.FC<NewCardModalProps> = ({
  open,
  defaultStatus,
  onClose,
  onCreate,
}) => {
  const normalizeInitialStatus = (s: CoreStatus): CoreStatus =>
    s === 'in_progress' ? 'in_progress' : 'planned';

  const [title, setTitle] = useState('');
  const [summary, setSummary] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState<CoreStatus>(normalizeInitialStatus(defaultStatus));
  const [priority, setPriority] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setStatus(normalizeInitialStatus(defaultStatus));
      setError(null);
    }
  }, [defaultStatus, open]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) {
      setError('请输入任务标题');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onCreate({
        title: title.trim(),
        summary: summary.trim(),
        description: description.trim(),
        status,
        priority: (priority || null) as Priority,
      });
      setTitle('');
      setSummary('');
      setDescription('');
      setPriority('');
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="新建任务">
      <div
        style={{
          width: '100%',
          maxWidth: 560,
          background: 'var(--color-surface)',
          borderRadius: 'var(--radius-panel)',
          boxShadow: 'var(--shadow-panel)',
          border: '1px solid var(--color-border)',
          overflow: 'hidden',
        }}
      >
        <div className="detail-header">
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>新建任务</h2>
          <button className="icon-btn" aria-label="关闭弹窗" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 16 }}>
          {error && (
            <div style={{ color: 'var(--color-danger)', background: 'var(--color-danger-soft)', padding: '8px 12px', borderRadius: 8 }}>
              {error}
            </div>
          )}

          <div>
            <div className="rail-field-label">标题（必填，支持直接粘贴 Slack / GitHub 链接）</div>
            <input
              className="input-control"
              style={{ width: '100%' }}
              autoFocus
              placeholder="例如：修复支付回调重试幂等键缺失问题"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          <div>
            <div className="rail-field-label">简短摘要（可选）</div>
            <input
              className="input-control"
              style={{ width: '100%' }}
              placeholder="一句话说明具体问题或行动"
              value={summary}
              onChange={(e) => setSummary(e.target.value)}
            />
          </div>

          <div>
            <div className="rail-field-label">详细描述（可选）</div>
            <textarea
              className="composer-textarea"
              placeholder="可补充复现步骤、背景或粘贴链接..."
              value={description}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
            <div>
              <div className="rail-field-label">初始状态</div>
              <select className="select-control" style={{ width: '100%' }} value={status} onChange={(e) => setStatus(e.target.value as CoreStatus)}>
                <option value="planned">已计划 (To do)</option>
                <option value="in_progress">进行中</option>
              </select>
            </div>
            <div>
              <div className="rail-field-label">优先级</div>
              <select className="select-control" style={{ width: '100%' }} value={priority} onChange={(e) => setPriority(e.target.value)}>
                <option value="">无优先级</option>
                <option value="P0">P0</option>
                <option value="P1">P1</option>
                <option value="P2">P2</option>
                <option value="P3">P3</option>
              </select>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 8 }}>
            <button type="button" className="btn-secondary" onClick={onClose}>
              取消
            </button>
            <button type="submit" className="btn-dark" disabled={submitting}>
              {submitting ? '创建中...' : '创建任务'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
