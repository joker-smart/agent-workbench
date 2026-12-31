import React, { useEffect, useState } from 'react';
import {
  Cpu,
  Database,
  Download,
  FolderGit2,
  Pencil,
  Plus,
  RefreshCw,
  Save,
  Trash2,
  X,
} from 'lucide-react';
import type {
  Board,
  ModelProfile,
  ProviderCapabilities,
  RepoIndexEntry,
  SlackScanConfig,
} from '@shared/types';
import { api } from '../api/client';

interface SettingsViewProps {
  board: Board | null;
  onBoardUpdated: () => void;
}

interface RepoModalDraft {
  id: string | null; // null = creating new
  name: string;
  path: string;
  keywordsText: string;
  description: string;
}

export const SettingsView: React.FC<SettingsViewProps> = ({ board, onBoardUpdated }) => {
  const [profiles, setProfiles] = useState<Array<ModelProfile & { has_credential: boolean }>>([]);
  const [capabilities, setCapabilities] = useState<ProviderCapabilities | null>(null);
  const [repoIndex, setRepoIndex] = useState<RepoIndexEntry[]>([]);
  const [repoModal, setRepoModal] = useState<RepoModalDraft | null>(null);
  const [slackConfig, setSlackConfig] = useState<SlackScanConfig | null>(null);
  const [requireWorktreeOnEdit, setRequireWorktreeOnEdit] = useState(true);
  const [backups, setBackups] = useState<Array<{ backupDir: string; manifest: Record<string, unknown> }>>([]);
  const [notice, setNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [savingModels, setSavingModels] = useState(false);

  const showNotice = (text: string, type: 'success' | 'error' = 'success') => {
    setNotice({ type, text });
  };

  // Simplified model + reasoning effort state for Chat vs Slack Scan (both powered by local Codex App Server)
  const [chatModel, setChatModel] = useState('o4-mini');
  const [chatEffort, setChatEffort] = useState('medium');
  const [slackModel, setSlackModel] = useState('o4-mini');
  const [slackEffort, setSlackEffort] = useState('low');

  const load = async () => {
    const [pRes, capRes, rIdxRes, wtRes, sRes, bRes] = await Promise.allSettled([
      api.getModelProfiles(),
      api.getCapabilities(),
      api.getRepoIndex(),
      api.getWorktreePolicy(),
      api.getSlackStatus(),
      api.getBackups(),
    ]);

    let loadedCaps: ProviderCapabilities | null = null;
    if (capRes.status === 'fulfilled') {
      loadedCaps = capRes.value.capabilities;
      setCapabilities(loadedCaps);
    }

    if (pRes.status === 'fulfilled') {
      const list = pRes.value.profiles;
      setProfiles(list);
      const codexP = list.find((p) => p.kind === 'codex_provider_profile');
      const slackP = list.find((p) => p.kind === 'slack_model_profile');
      const fallbackModel = loadedCaps?.models[0]?.id ?? 'o4-mini';

      const liveModels = loadedCaps?.models ?? [];
      if (codexP) {
        const useChatModel =
          liveModels.length > 0
            ? liveModels.some((m) => m.id === codexP.model)
              ? codexP.model
              : fallbackModel
            : codexP.model || fallbackModel;
        setChatModel(useChatModel);
        setChatEffort(String(codexP.reasoning_params?.reasoning_effort ?? 'medium'));
      }
      if (slackP) {
        const useModel =
          liveModels.length > 0
            ? liveModels.some((m) => m.id === slackP.model)
              ? slackP.model
              : fallbackModel
            : slackP.model || fallbackModel;
        setSlackModel(useModel);
        setSlackEffort(String(slackP.reasoning_params?.reasoning_effort ?? 'low'));
      }
    }

    if (rIdxRes.status === 'fulfilled') setRepoIndex(rIdxRes.value.repos);
    if (wtRes.status === 'fulfilled') setRequireWorktreeOnEdit(wtRes.value.require_worktree_on_edit);
    if (sRes.status === 'fulfilled') setSlackConfig(sRes.value.config as SlackScanConfig);
    if (bRes.status === 'fulfilled') setBackups(bRes.value.backups);
  };

  useEffect(() => {
    load();
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    if (!repoModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRepoModal(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [repoModal]);

  const [savingRepo, setSavingRepo] = useState(false);
  const [savingSlack, setSavingSlack] = useState(false);
  const [scanningSlack, setScanningSlack] = useState(false);
  const [creatingBackup, setCreatingBackup] = useState(false);

  const updateBoardAuto = async (key: keyof Board['auto_transitions'], val: boolean) => {
    if (!board) return;
    try {
      await api.updateBoardSettings(board.id, {
        auto_transitions: { ...board.auto_transitions, [key]: val },
      });
      showNotice('看板自动流转策略已更新');
      onBoardUpdated();
    } catch (err) {
      showNotice((err as Error).message, 'error');
    }
  };

  const handleSaveRepoModal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!repoModal || savingRepo) return;
    if (!repoModal.name.trim() || !repoModal.path.trim()) {
      showNotice('请填写仓库名称和本地路径', 'error');
      return;
    }

    const keywords = repoModal.keywordsText
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);

    const nextEntry: RepoIndexEntry = {
      id: repoModal.id ?? `repo-${Date.now()}`,
      name: repoModal.name.trim(),
      path: repoModal.path.trim(),
      keywords,
      description: repoModal.description.trim(),
    };

    const nextList = repoModal.id
      ? repoIndex.map((r) => (r.id === repoModal.id ? nextEntry : r))
      : [...repoIndex, nextEntry];

    setSavingRepo(true);
    try {
      const res = await api.saveRepoIndex(nextList);
      setRepoIndex(res.repos);
      setRepoModal(null);
      showNotice(`已保存仓库索引：${nextEntry.name}`);
    } catch (err) {
      showNotice((err as Error).message, 'error');
    } finally {
      setSavingRepo(false);
    }
  };

  const handleDeleteRepo = async (entry: RepoIndexEntry) => {
    if (savingRepo) return;
    const nextList = repoIndex.filter((r) => r.id !== entry.id);
    setSavingRepo(true);
    try {
      const res = await api.saveRepoIndex(nextList);
      setRepoIndex(res.repos);
      showNotice(`已删除仓库索引：${entry.name}`);
    } catch (err) {
      showNotice((err as Error).message, 'error');
    } finally {
      setSavingRepo(false);
    }
  };

  const handleSaveModels = async () => {
    setSavingModels(true);
    try {
      const codexP = profiles.find((p) => p.kind === 'codex_provider_profile');
      const slackP = profiles.find((p) => p.kind === 'slack_model_profile');
      if (!codexP && !slackP) {
        showNotice('未找到模型配置记录，请刷新页面或重启后端服务重试', 'error');
        return;
      }

      if (codexP) {
        await api.updateModelProfile(codexP.id, {
          provider: 'codex-app-server',
          base_url: 'stdio://codex-app-server',
          model: chatModel,
          reasoning_params: { reasoning_effort: chatEffort },
        });
      }
      if (slackP) {
        await api.updateModelProfile(slackP.id, {
          provider: 'codex-app-server',
          base_url: 'stdio://codex-app-server',
          model: slackModel,
          reasoning_params: { reasoning_effort: slackEffort },
          enabled: true,
        });
      }
      showNotice(`已保存：日常对话 (${chatModel} / ${chatEffort}) · Slack 扫描 (${slackModel} / ${slackEffort})`);
      await load();
    } catch (err) {
      showNotice(`保存失败：${(err as Error).message}`, 'error');
    } finally {
      setSavingModels(false);
    }
  };

  const availableModels = capabilities?.models?.length
    ? capabilities.models
    : [
        { id: chatModel, displayName: chatModel, supportedReasoningEfforts: ['low', 'medium', 'high'] },
      ];

  const getEffortsForModel = (modelId: string): string[] => {
    const raw = availableModels.find((m) => m.id === modelId)?.supportedReasoningEfforts;
    if (!Array.isArray(raw) || raw.length === 0) return ['low', 'medium', 'high'];
    const normalized = raw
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
    return normalized.length > 0 ? normalized : ['low', 'medium', 'high'];
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}>
      <header className="top-header">
        <h1 className="page-title">设置</h1>
      </header>

      <div className="page-scroll">
        {notice && (
          <div
            role="status"
            style={{
              position: 'fixed',
              top: 20,
              right: 24,
              zIndex: 200,
              maxWidth: 460,
              padding: '12px 16px',
              background: notice.type === 'error' ? 'var(--color-danger-soft)' : 'var(--color-button-dark)',
              color: notice.type === 'error' ? 'var(--color-danger)' : '#FFFFFF',
              border: notice.type === 'error' ? '1px solid var(--color-danger)' : 'none',
              borderRadius: 'var(--radius-control)',
              boxShadow: 'var(--shadow-panel)',
              fontSize: 13,
              fontWeight: 500,
            }}
          >
            {notice.text}
          </div>
        )}

        {/* Repository Keyword Index (Read-only clean table + Modal create/edit) */}
        <section className="section-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12 }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
                <FolderGit2 size={18} color="var(--color-primary)" /> 仓库关键字索引（供 Codex 自动定位代码库）
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginTop: 2 }}>
                启动会话时自动按任务内容匹配仓库，并作为路径路标注入上下文，无需手动切换项目。
              </div>
            </div>
            <button
              className="btn-primary"
              onClick={() =>
                setRepoModal({ id: null, name: '', path: '', keywordsText: '', description: '' })
              }
            >
              <Plus size={14} /> 新增仓库
            </button>
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
              <thead>
                <tr style={{ borderBottom: '1px solid var(--color-border)', textAlign: 'left', color: 'var(--color-text-tertiary)', fontSize: 12 }}>
                  <th style={{ padding: '10px 8px', width: 170 }}>仓库名称</th>
                  <th style={{ padding: '10px 8px', width: 260 }}>关键字</th>
                  <th style={{ padding: '10px 8px' }}>本地路径</th>
                  <th style={{ padding: '10px 8px', width: 160 }}>说明</th>
                  <th style={{ padding: '10px 8px', width: 92, textAlign: 'right' }}>操作</th>
                </tr>
              </thead>
              <tbody>
                {repoIndex.map((item) => (
                  <tr key={item.id} style={{ borderBottom: '1px solid var(--color-border)' }}>
                    <td style={{ padding: '10px 8px', fontWeight: 600 }}>{item.name}</td>
                    <td style={{ padding: '10px 8px' }}>
                      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                        {item.keywords.map((kw) => (
                          <span key={kw} className="pill pill-muted">{kw}</span>
                        ))}
                      </div>
                    </td>
                    <td className="mono" style={{ padding: '10px 8px', color: 'var(--color-text-secondary)', wordBreak: 'break-all' }}>
                      {item.path}
                    </td>
                    <td style={{ padding: '10px 8px', color: 'var(--color-text-secondary)' }}>{item.description || '—'}</td>
                    <td style={{ padding: '10px 8px', textAlign: 'right' }}>
                      <div style={{ display: 'inline-flex', gap: 4 }}>
                        <button
                          className="icon-btn"
                          style={{ width: 32, height: 32 }}
                          aria-label={`编辑 ${item.name}`}
                          title="编辑"
                          onClick={() =>
                            setRepoModal({
                              id: item.id,
                              name: item.name,
                              path: item.path,
                              keywordsText: item.keywords.join(', '),
                              description: item.description ?? '',
                            })
                          }
                        >
                          <Pencil size={14} />
                        </button>
                        <button
                          className="icon-btn"
                          style={{ width: 32, height: 32 }}
                          aria-label={`删除 ${item.name}`}
                          title="删除"
                          disabled={savingRepo}
                          onClick={() => handleDeleteRepo(item)}
                        >
                          <Trash2 size={14} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
                {repoIndex.length === 0 && (
                  <tr>
                    <td colSpan={5} style={{ padding: 20, textAlign: 'center', color: 'var(--color-text-placeholder)' }}>
                      暂无仓库索引，点击右上角「新增仓库」添加。
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </section>

        {/* Simplified Model & Reasoning Settings (Reusing Local Codex App Server) */}
        <section className="section-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div>
              <div style={{ fontWeight: 600, fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
                <Cpu size={18} color="var(--color-primary)" /> 模型与思考等级（直接复用本机 Codex App Server）
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-tertiary)', marginTop: 2 }}>
                自动使用本机 Codex CLI / App 已配置的 Base URL 与凭证，无需重复填写 API Key。
              </div>
            </div>
            <span className={`pill ${capabilities?.connected ? 'pill-success' : 'pill-muted'}`}>
              {capabilities?.connected ? `已连接 (${capabilities.mode === 'live' ? '本机 Codex' : '模拟探测'})` : '未连接'}
            </span>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16 }}>
            <div style={{ padding: 14, background: 'var(--color-surface-muted)', borderRadius: 10, border: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontWeight: 600 }}>日常对话会话</div>
              <div>
                <div className="rail-field-label">默认模型</div>
                <select
                  className="select-control"
                  style={{ width: '100%' }}
                  value={chatModel}
                  onChange={(e) => {
                    const m = e.target.value;
                    setChatModel(m);
                    const efforts = getEffortsForModel(m);
                    if (!efforts.includes(chatEffort)) setChatEffort(efforts[0] ?? 'medium');
                  }}
                >
                  {availableModels.map((m) => (
                    <option key={m.id} value={m.id}>{m.displayName}</option>
                  ))}
                </select>
              </div>
              <div>
                <div className="rail-field-label">思考等级</div>
                <select
                  className="select-control"
                  style={{ width: '100%' }}
                  value={chatEffort}
                  onChange={(e) => setChatEffort(e.target.value)}
                >
                  {getEffortsForModel(chatModel).map((ef) => (
                    <option key={ef} value={ef}>{ef}</option>
                  ))}
                </select>
              </div>
            </div>

            <div style={{ padding: 14, background: 'var(--color-surface-muted)', borderRadius: 10, border: '1px solid var(--color-border)', display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ fontWeight: 600 }}>Slack 扫描归纳</div>
              <div>
                <div className="rail-field-label">归纳模型</div>
                <select
                  className="select-control"
                  style={{ width: '100%' }}
                  value={slackModel}
                  onChange={(e) => {
                    const m = e.target.value;
                    setSlackModel(m);
                    const efforts = getEffortsForModel(m);
                    if (!efforts.includes(slackEffort)) setSlackEffort(efforts[0] ?? 'low');
                  }}
                >
                  {availableModels.map((m) => (
                    <option key={m.id} value={m.id}>{m.displayName}</option>
                  ))}
                </select>
              </div>
              <div>
                <div className="rail-field-label">思考等级</div>
                <select
                  className="select-control"
                  style={{ width: '100%' }}
                  value={slackEffort}
                  onChange={(e) => setSlackEffort(e.target.value)}
                >
                  {getEffortsForModel(slackModel).map((ef) => (
                    <option key={ef} value={ef}>{ef}</option>
                  ))}
                </select>
              </div>
            </div>
          </div>

          <div>
            <button className="btn-primary" disabled={savingModels} onClick={handleSaveModels}>
              <Save size={14} /> {savingModels ? '保存中...' : '保存模型设置'}
            </button>
          </div>
        </section>

        {/* Board Auto-transition & Worktree Policy Settings */}
        {board && (
          <section className="section-card">
            <div style={{ fontWeight: 600, fontSize: 16 }}>工作流、Worktree 与验收策略</div>
            <label style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={requireWorktreeOnEdit}
                onChange={async (e) => {
                  const prev = requireWorktreeOnEdit;
                  const val = e.target.checked;
                  setRequireWorktreeOnEdit(val);
                  try {
                    await api.updateWorktreePolicy(val);
                    showNotice(val ? '已开启：修改代码前通过内置提示词要求 Codex 使用独立 Worktree' : '已关闭：不再强制要求独立 Worktree');
                  } catch (err) {
                    setRequireWorktreeOnEdit(prev);
                    showNotice((err as Error).message, 'error');
                  }
                }}
              />
              <span>修改代码时要求 Codex 为对应仓库使用独立 Git Worktree（通过内置提示词控制，支持跨多仓库）</span>
            </label>
            <label style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={board.auto_transitions.auto_in_progress_on_agent_start}
                onChange={(e) => updateBoardAuto('auto_in_progress_on_agent_start', e.target.checked)}
              />
              <span>Agent 开始执行后自动进入「进行中」（默认开启）</span>
            </label>
            <label style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={board.auto_transitions.auto_pending_review_on_agent_complete}
                onChange={(e) => updateBoardAuto('auto_pending_review_on_agent_complete', e.target.checked)}
              />
              <span>Agent 报告完成后自动进入「待验收」（默认开启）</span>
            </label>
            <label style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
              <input
                type="checkbox"
                checked={board.auto_transitions.auto_done_on_user_complete_intent}
                onChange={(e) => updateBoardAuto('auto_done_on_user_complete_intent', e.target.checked)}
              />
              <span>用户明确完成意图后从「待验收」进入「已完成」（含糊表达仍需确认）</span>
            </label>
            <label style={{ display: 'flex', gap: 10, alignItems: 'center', color: 'var(--color-danger)' }}>
              <input
                type="checkbox"
                checked={board.auto_transitions.allow_agent_accept_review}
                onChange={(e) => updateBoardAuto('allow_agent_accept_review', e.target.checked)}
              />
              <span>允许 Agent 将存在完成证据的「待验收」标记为「已完成」（默认关闭）</span>
            </label>
          </section>
        )}

        {/* Slack Scan Schedule */}
        {slackConfig && (
          <section className="section-card">
            <div style={{ fontWeight: 600, fontSize: 16 }}>Slack 增量扫描计划</div>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 10 }}>
              <div>
                <div className="rail-field-label">时区</div>
                <input className="input-control" style={{ width: '100%' }} value={slackConfig.timezone} onChange={(e) => setSlackConfig({ ...slackConfig, timezone: e.target.value })} />
              </div>
              <div>
                <div className="rail-field-label">开始时间</div>
                <input className="input-control" style={{ width: '100%' }} value={slackConfig.window_start} onChange={(e) => setSlackConfig({ ...slackConfig, window_start: e.target.value })} />
              </div>
              <div>
                <div className="rail-field-label">结束时间</div>
                <input className="input-control" style={{ width: '100%' }} value={slackConfig.window_end} onChange={(e) => setSlackConfig({ ...slackConfig, window_end: e.target.value })} />
              </div>
              <div>
                <div className="rail-field-label">扫描间隔（分钟）</div>
                <input
                  type="number"
                  className="input-control"
                  style={{ width: '100%' }}
                  value={slackConfig.interval_minutes}
                  onChange={(e) => setSlackConfig({ ...slackConfig, interval_minutes: Number(e.target.value) })}
                />
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                className="btn-secondary"
                disabled={savingSlack}
                onClick={async () => {
                  if (savingSlack) return;
                  setSavingSlack(true);
                  try {
                    await api.updateSlackConfig(slackConfig);
                    showNotice('已保存 Slack 扫描计划');
                  } catch (err) {
                    showNotice((err as Error).message, 'error');
                  } finally {
                    setSavingSlack(false);
                  }
                }}
              >
                {savingSlack ? '保存中...' : '保存扫描计划'}
              </button>
              <button
                className="btn-primary"
                disabled={scanningSlack}
                onClick={async () => {
                  if (scanningSlack) return;
                  setScanningSlack(true);
                  try {
                    await api.triggerSlackScan([]);
                    showNotice('已手动触发 Slack 增量扫描（相关消息会自动推断优先级并加入「已计划」）');
                    onBoardUpdated();
                  } catch (err) {
                    showNotice((err as Error).message, 'error');
                  } finally {
                    setScanningSlack(false);
                  }
                }}
              >
                <RefreshCw size={14} /> {scanningSlack ? '扫描中...' : '立即扫描 Slack'}
              </button>
            </div>
          </section>
        )}

        {/* Local SQLite Backup */}
        <section className="section-card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <div style={{ fontWeight: 600, fontSize: 16, display: 'flex', alignItems: 'center', gap: 8 }}>
              <Database size={18} /> 本地 SQLite 备份与校验（不含任何 Secret）
            </div>
            <button
              className="btn-primary"
              disabled={creatingBackup}
              onClick={async () => {
                if (creatingBackup) return;
                setCreatingBackup(true);
                try {
                  const res = await api.createBackup();
                  showNotice(`备份成功：${String(res.manifest.backup_id)}`);
                  await load();
                } catch (err) {
                  showNotice((err as Error).message, 'error');
                } finally {
                  setCreatingBackup(false);
                }
              }}
            >
              <Download size={14} /> {creatingBackup ? '备份中...' : '立即创建备份'}
            </button>
          </div>
          {backups.map((b) => (
            <div key={b.backupDir} className="mono" style={{ padding: 10, background: 'var(--color-surface-muted)', borderRadius: 8, fontSize: 12 }}>
              {String(b.manifest.backup_id)} · v{String(b.manifest.schema_version)} · SHA256: {String(b.manifest.db_sha256).slice(0, 16)}...
            </div>
          ))}
        </section>
      </div>

      {/* Repo Index Create/Edit Modal */}
      {repoModal && (
        <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={repoModal.id ? '编辑仓库索引' : '新增仓库索引'}>
          <div
            style={{
              width: '100%',
              maxWidth: 640,
              background: 'var(--color-surface)',
              borderRadius: 'var(--radius-panel)',
              boxShadow: 'var(--shadow-panel)',
              border: '1px solid var(--color-border)',
              overflow: 'hidden',
            }}
          >
            <div className="detail-header">
              <h2 style={{ margin: 0, fontSize: 18, fontWeight: 600 }}>
                {repoModal.id ? `编辑仓库索引：${repoModal.name}` : '新增仓库索引'}
              </h2>
              <button className="icon-btn" aria-label="关闭弹窗" onClick={() => setRepoModal(null)}>
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleSaveRepoModal} style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 16 }}>
              <div>
                <div className="rail-field-label">仓库名称（必填）</div>
                <input
                  className="input-control"
                  style={{ width: '100%' }}
                  autoFocus
                  placeholder="例如：my-backend-service"
                  value={repoModal.name}
                  onChange={(e) => setRepoModal({ ...repoModal, name: e.target.value })}
                />
              </div>

              <div>
                <div className="rail-field-label">本地仓库路径（必填）</div>
                <input
                  className="input-control mono"
                  style={{ width: '100%' }}
                  placeholder="/path/to/your/repository"
                  value={repoModal.path}
                  onChange={(e) => setRepoModal({ ...repoModal, path: e.target.value })}
                />
              </div>

              <div>
                <div className="rail-field-label">匹配关键字（支持英文逗号、中文逗号或换行分隔）</div>
                <textarea
                  className="composer-textarea"
                  style={{ minHeight: 84 }}
                  placeholder="例如：api, backend, auth, order, 订单"
                  value={repoModal.keywordsText}
                  onChange={(e) => setRepoModal({ ...repoModal, keywordsText: e.target.value })}
                />
              </div>

              <div>
                <div className="rail-field-label">说明（可选）</div>
                <textarea
                  className="composer-textarea"
                  style={{ minHeight: 68 }}
                  placeholder="一句话描述这个仓库负责什么业务或模块"
                  value={repoModal.description}
                  onChange={(e) => setRepoModal({ ...repoModal, description: e.target.value })}
                />
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, marginTop: 4 }}>
                <button type="button" className="btn-secondary" onClick={() => setRepoModal(null)}>
                  取消
                </button>
                <button type="submit" className="btn-primary" disabled={savingRepo}>
                  <Save size={14} /> {savingRepo ? '保存中...' : '保存'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
