import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';

interface ReasonDialogProps {
  open: boolean;
  title: string;
  label: string;
  placeholder?: string;
  confirmLabel?: string;
  required?: boolean;
  defaultValue?: string;
  onCancel: () => void;
  onConfirm: (reason: string) => Promise<void> | void;
}

export const ReasonDialog: React.FC<ReasonDialogProps> = ({
  open,
  title,
  label,
  placeholder = '',
  confirmLabel = '确定',
  required = true,
  defaultValue = '',
  onCancel,
  onConfirm,
}) => {
  const [value, setValue] = useState(defaultValue);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setValue(defaultValue);
      setError(null);
      setSubmitting(false);
    }
  }, [open, defaultValue]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onCancel]);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = value.trim();
    if (required && !trimmed) {
      setError('请填写原因');
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await onConfirm(trimmed);
    } catch (err) {
      setError((err as Error).message);
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title}
      style={{ zIndex: 60 }}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onCancel();
      }}
    >
      <div
        style={{
          width: '100%',
          maxWidth: 440,
          background: 'var(--color-surface)',
          borderRadius: 'var(--radius-panel)',
          boxShadow: 'var(--shadow-panel)',
          border: '1px solid var(--color-border)',
          overflow: 'hidden',
        }}
      >
        <div className="detail-header" style={{ padding: '14px 20px' }}>
          <h3 style={{ margin: 0, fontSize: 16, fontWeight: 600 }}>{title}</h3>
          <button type="button" className="icon-btn" aria-label="关闭弹窗" disabled={submitting} onClick={onCancel}>
            <X size={18} />
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ padding: '18px 20px 20px', display: 'flex', flexDirection: 'column', gap: 14 }}>
          {error && (
            <div style={{ color: 'var(--color-danger)', background: 'var(--color-danger-soft)', padding: '8px 12px', borderRadius: 8, fontSize: 13 }}>
              {error}
            </div>
          )}

          <div>
            <div className="rail-field-label">{label}</div>
            <input
              className="input-control"
              style={{ width: '100%' }}
              autoFocus
              placeholder={placeholder}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                if (error) setError(null);
              }}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
            <button type="button" className="btn-secondary" disabled={submitting} onClick={onCancel}>
              取消
            </button>
            <button type="submit" className="btn-primary" disabled={submitting}>
              {submitting ? '提交中…' : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
