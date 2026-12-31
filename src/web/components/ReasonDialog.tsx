import React, { useEffect, useState } from 'react';
import { X } from 'lucide-react';

export const BLOCK_REASON_PRESETS: string[] = [
  'PR 已提交，等待团队 Review',
  '等待他人回复 / 需求澄清',
  '依赖其他任务或外部接口',
  '等待测试 / QA 验收',
  '等待发布 / 审批通过',
  '环境或 CI 故障阻塞',
  '权限 / 账号 / 配置缺失',
];

export const CANCEL_REASON_PRESETS: string[] = [
  '需求已取消或不再需要',
  '已合并至其他任务 / 重复任务',
  '问题已自动恢复或无法复现',
  '优先级调整，暂不处理',
  '由其他同事接手处理',
];

const CUSTOM_OPTION = '__custom__';

interface ReasonDialogProps {
  open: boolean;
  title: string;
  label: string;
  placeholder?: string;
  confirmLabel?: string;
  required?: boolean;
  defaultValue?: string;
  presetOptions?: string[];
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
  presetOptions,
  onCancel,
  onConfirm,
}) => {
  const hasPresets = Boolean(presetOptions && presetOptions.length > 0);
  const [selectedPreset, setSelectedPreset] = useState<string>('');
  const [customValue, setCustomValue] = useState<string>(defaultValue);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      if (hasPresets && presetOptions) {
        if (defaultValue && presetOptions.includes(defaultValue)) {
          setSelectedPreset(defaultValue);
          setCustomValue('');
        } else if (defaultValue) {
          setSelectedPreset(CUSTOM_OPTION);
          setCustomValue(defaultValue);
        } else {
          setSelectedPreset('');
          setCustomValue('');
        }
      } else {
        setSelectedPreset(CUSTOM_OPTION);
        setCustomValue(defaultValue);
      }
      setError(null);
      setSubmitting(false);
    }
  }, [open, defaultValue, hasPresets, presetOptions]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !submitting) {
        e.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [open, onCancel, submitting]);

  if (!open) return null;

  const isCustomMode = !hasPresets || selectedPreset === CUSTOM_OPTION;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const trimmed = isCustomMode ? customValue.trim() : selectedPreset.trim();
    if (required && !trimmed) {
      setError(isCustomMode ? '请填写自定义原因' : '请选择或填写原因');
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

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <div className="rail-field-label">{label}</div>
            {hasPresets && presetOptions && (
              <select
                className="select-control"
                style={{ width: '100%' }}
                autoFocus={!isCustomMode}
                value={selectedPreset}
                onChange={(e) => {
                  setSelectedPreset(e.target.value);
                  if (error) setError(null);
                }}
              >
                <option value="">{required ? '请选择常见原因…' : '不填写（使用默认原因）'}</option>
                {presetOptions.map((opt) => (
                  <option key={opt} value={opt}>
                    {opt}
                  </option>
                ))}
                <option value={CUSTOM_OPTION}>自定义原因…</option>
              </select>
            )}

            {isCustomMode && (
              <input
                className="input-control"
                style={{ width: '100%' }}
                autoFocus
                placeholder={placeholder}
                value={customValue}
                onChange={(e) => {
                  setCustomValue(e.target.value);
                  if (error) setError(null);
                }}
              />
            )}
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
