import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, RefreshCw, Upload } from 'lucide-react';
import type { UsageDailyRow, UsageMetricsRow, UsageModelRow, UsagePayload, UsageSnapshot } from '@shared/types';
import { api } from '../api/client';

type PeriodKey = '1' | '3' | '6' | '12' | '36' | 'all';

const PERIOD_OPTIONS: Array<{ key: PeriodKey; label: string }> = [
  { key: '1', label: '近 1 个月' },
  { key: '3', label: '近 3 个月' },
  { key: '6', label: '近半年' },
  { key: '12', label: '近 1 年' },
  { key: '36', label: '近 3 年' },
  { key: 'all', label: '全部' },
];

// Harmonized with Agent Workbench design tokens (primary blue, soft blue, amber, purple)
const TOKEN_COLORS = ['#2563EB', '#60A5FA', '#F59E0B', '#7C3AED'] as const;
const TOKEN_LABELS = ['缓存读取', '普通输入', '输出', '缓存写入'] as const;

const intFormatter = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 });
const fmtInt = (n: number | null | undefined): string => (n == null ? '—' : intFormatter.format(n));
const fmtCompact = (n: number | null | undefined): string => {
  if (n == null) return '—';
  if (n >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(2)} 万`;
  return fmtInt(n);
};

function fmtMoney(n: number | null | undefined, unit: string, digits = 2): string {
  if (n == null) return '—';
  return `${new Intl.NumberFormat('zh-CN', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(n)} ${unit}`;
}

function fmtPercent(n: number | null): string {
  return n == null ? '—' : `${n.toFixed(2)}%`;
}

function tokenPieces(r: UsageMetricsRow): [number, number, number, number] {
  return [r.cache_read_tokens, r.input_tokens, r.output_tokens, r.cache_write_tokens];
}

function cacheHitRate(r: UsageMetricsRow): number | null {
  const input = r.input_tokens + r.cache_read_tokens + r.cache_write_tokens;
  return input ? (r.cache_read_tokens / input) * 100 : null;
}

function sumRows(rows: UsageMetricsRow[]): UsageMetricsRow {
  return {
    requests: rows.reduce((acc, r) => acc + r.requests, 0),
    input_tokens: rows.reduce((acc, r) => acc + r.input_tokens, 0),
    cache_read_tokens: rows.reduce((acc, r) => acc + r.cache_read_tokens, 0),
    cache_write_tokens: rows.reduce((acc, r) => acc + r.cache_write_tokens, 0),
    output_tokens: rows.reduce((acc, r) => acc + r.output_tokens, 0),
    total_tokens: rows.reduce((acc, r) => acc + r.total_tokens, 0),
    actual_cost: rows.reduce((acc, r) => acc + r.actual_cost, 0),
    cost: rows.length > 0 && rows.every((r) => r.cost != null) ? rows.reduce((acc, r) => acc + (r.cost ?? 0), 0) : null,
    account_cost:
      rows.length > 0 && rows.every((r) => r.account_cost != null)
        ? rows.reduce((acc, r) => acc + (r.account_cost ?? 0), 0)
        : null,
  };
}

function assertMetric(v: unknown, label: string, optional = false): number | null {
  if (v == null && optional) return null;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) {
    throw new Error(`${label} 必须是非负数`);
  }
  return v;
}

function normalizeClientRow(raw: unknown, label: string, dateRequired = false): UsageMetricsRow & { date?: string; model?: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${label} 格式不正确`);
  }
  const r = raw as Record<string, unknown>;
  if (dateRequired) {
    const d = r.date;
    if (
      typeof d !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(d) ||
      !Number.isFinite(Date.parse(d)) ||
      new Date(d).toISOString().slice(0, 10) !== d
    ) {
      throw new Error(`${label} 日期不正确`);
    }
  }
  const out: Record<string, unknown> = { ...r };
  for (const k of ['requests', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'total_tokens']) {
    const val = assertMetric(r[k], `${label}.${k}`);
    if (val === null || !Number.isSafeInteger(val)) {
      throw new Error(`${label}.${k} 必须是安全范围内的整数`);
    }
    out[k] = val;
  }
  const cacheWrite = assertMetric(r.cache_write_tokens ?? r.cache_creation_tokens, `${label}.cache_write_tokens`);
  if (cacheWrite === null || !Number.isSafeInteger(cacheWrite)) {
    throw new Error(`${label} 缓存写入值必须是整数`);
  }
  out.cache_write_tokens = cacheWrite;
  for (const k of ['cost', 'actual_cost', 'account_cost']) {
    out[k] = assertMetric(r[k], `${label}.${k}`, true);
  }
  if (out.actual_cost == null) {
    throw new Error(`${label} 缺少 actual_cost，无法确认实际费用`);
  }
  return out as unknown as UsageMetricsRow & { date?: string; model?: string };
}

function normalizeClientModels(rows: unknown): UsageModelRow[] {
  if (!Array.isArray(rows)) {
    throw new Error('模型统计格式不正确');
  }
  return rows.map((r, i) => {
    const row = normalizeClientRow(r, `model_stats[${i}]`);
    if (typeof row.model !== 'string') {
      throw new Error('模型名称格式不正确');
    }
    return row as UsageModelRow;
  });
}

function normalizeClientUsage(raw: unknown): UsagePayload {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('JSON 结构不匹配：需要 usage、daily_usage、model_stats');
  }
  const obj = raw as Record<string, unknown>;
  if (!obj.usage || typeof obj.usage !== 'object' || Array.isArray(obj.usage) || !Array.isArray(obj.daily_usage) || !Array.isArray(obj.model_stats)) {
    throw new Error('JSON 结构不匹配：需要 usage、daily_usage、model_stats');
  }
  if (typeof obj.unit !== 'string' || !/^[A-Z]{3}$/.test(obj.unit.trim())) {
    throw new Error('费用单位 unit 应为 USD 等三位大写代码');
  }
  const usageObj = obj.usage as Record<string, unknown>;
  const dailyUsage = (obj.daily_usage as unknown[])
    .map((r, i) => normalizeClientRow(r, `daily_usage[${i}]`, true) as UsageDailyRow)
    .sort((a, b) => a.date.localeCompare(b.date));
  if (new Set(dailyUsage.map((r) => r.date)).size !== dailyUsage.length) {
    throw new Error('存在重复日期，无法可靠汇总');
  }
  const total = normalizeClientRow(usageObj.total, 'usage.total');
  const today = usageObj.today == null ? null : normalizeClientRow(usageObj.today, 'usage.today');
  const average_duration_ms = assertMetric(usageObj.average_duration_ms, 'usage.average_duration_ms', true);
  const rpm = assertMetric(usageObj.rpm, 'usage.rpm', true);
  const tpm = assertMetric(usageObj.tpm, 'usage.tpm', true);
  for (const k of ['balance', 'remaining'] as const) {
    if (obj[k] != null && (typeof obj[k] !== 'number' || !Number.isFinite(obj[k]))) {
      throw new Error(`${k} 格式不正确`);
    }
  }
  return {
    unit: obj.unit.trim(),
    planName: (obj.planName as string | null | undefined) ?? null,
    isValid: (obj.isValid as boolean | null | undefined) ?? null,
    mode: (obj.mode as string | null | undefined) ?? null,
    balance: (obj.balance as number | null | undefined) ?? null,
    remaining: (obj.remaining as number | null | undefined) ?? null,
    usage: { total, today, average_duration_ms, rpm, tpm },
    daily_usage: dailyUsage,
    model_stats: normalizeClientModels(obj.model_stats),
  };
}

function getSelectedDateBounds(dailyUsage: UsageDailyRow[], period: PeriodKey): [string, string] {
  const end = dailyUsage.length > 0 ? dailyUsage[dailyUsage.length - 1].date : '';
  if (!end) return ['', ''];
  if (period === 'all') return [dailyUsage[0].date, end];
  const start = new Date(`${end}T00:00:00Z`);
  const day = start.getUTCDate();
  start.setUTCDate(1);
  start.setUTCMonth(start.getUTCMonth() - Number(period));
  const lastDay = new Date(start);
  lastDay.setUTCMonth(lastDay.getUTCMonth() + 1, 0);
  start.setUTCDate(Math.min(day, lastDay.getUTCDate()) + 1);
  return [start.toISOString().slice(0, 10), end];
}

interface TooltipState {
  text: string;
  x: number;
  y: number;
}

const usageViewCache: {
  keyIds: number[];
  activeKeyId: number | null;
  displayedKeyId: number | null;
  data: UsagePayload | null;
  period: PeriodKey;
  modelsByScope: Record<string, UsageModelRow[]>;
} = {
  keyIds: [],
  activeKeyId: null,
  displayedKeyId: null,
  data: null,
  period: '1',
  modelsByScope: {},
};

export const UsageView: React.FC = () => {
  const [keyIds, setKeyIds] = useState<number[]>(() => usageViewCache.keyIds);
  const [activeKeyId, setActiveKeyId] = useState<number | null>(() => usageViewCache.activeKeyId);
  const [displayedKeyId, setDisplayedKeyId] = useState<number | null>(() => usageViewCache.displayedKeyId);
  const [data, setData] = useState<UsagePayload | null>(() => usageViewCache.data);
  const [period, setPeriod] = useState<PeriodKey>(() => usageViewCache.period);
  const [apiKeyInput, setApiKeyInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<{ text: string; isError: boolean } | null>(null);
  const [modelsRefreshTick, setModelsRefreshTick] = useState(0);

  const [fetchedModels, setFetchedModels] = useState<{
    scopeKey: string;
    rows: UsageModelRow[];
    message: string;
  }>(() => {
    const cachedData = usageViewCache.data;
    const cachedKey = usageViewCache.displayedKeyId;
    if (cachedData && cachedKey && usageViewCache.period !== 'all') {
      const [f, t] = getSelectedDateBounds(cachedData.daily_usage, usageViewCache.period);
      const scopeKey = f ? `${cachedKey}:${f}:${t}` : '';
      const cachedRows = scopeKey ? usageViewCache.modelsByScope[scopeKey] : undefined;
      if (cachedRows) {
        return { scopeKey, rows: cachedRows, message: '此范围没有可用的模型统计' };
      }
    }
    return { scopeKey: '', rows: [], message: '此范围没有可用的模型统计' };
  });
  const [tooltip, setTooltip] = useState<TooltipState | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const busyControllerRef = useRef<AbortController | null>(null);
  const modelControllerRef = useRef<AbortController | null>(null);

  const applySnapshot = useCallback((snapshot: UsageSnapshot) => {
    const normalized = normalizeClientUsage(snapshot.usage);
    usageViewCache.data = normalized;
    usageViewCache.displayedKeyId = snapshot.id;
    setData(normalized);
    setDisplayedKeyId(snapshot.id);
  }, []);

  const runAction = useCallback(async (action: (signal: AbortSignal) => Promise<void>) => {
    if (busyControllerRef.current) return;
    const ctrl = new AbortController();
    busyControllerRef.current = ctrl;
    setBusy(true);
    setStatusMsg(null);
    const timeout = window.setTimeout(() => ctrl.abort(), 30_000);
    try {
      await action(ctrl.signal);
    } catch (err) {
      if (busyControllerRef.current !== ctrl) {
        return;
      }
      const e = err as Error;
      const msg =
        e.name === 'AbortError'
          ? '请求超过 30 秒。'
          : e instanceof TypeError
          ? '无法连接看板服务。'
          : e.message;
      setStatusMsg({ text: msg, isError: true });
    } finally {
      window.clearTimeout(timeout);
      if (busyControllerRef.current === ctrl) {
        busyControllerRef.current = null;
        setBusy(false);
      }
    }
  }, []);

  // Load saved keys on mount; display cached snapshot immediately and sync in background
  useEffect(() => {
    let cancelled = false;
    runAction(async (signal) => {
      const { keys } = await api.getUsageKeys(signal);
      if (cancelled) return;
      usageViewCache.keyIds = keys;
      setKeyIds(keys);
      if (keys.length > 0) {
        const targetId =
          usageViewCache.activeKeyId && keys.includes(usageViewCache.activeKeyId)
            ? usageViewCache.activeKeyId
            : keys[0];
        usageViewCache.activeKeyId = targetId;
        setActiveKeyId(targetId);
        if (!usageViewCache.data || usageViewCache.displayedKeyId !== targetId) {
          const cached = await api.getUsageSnapshot(targetId, signal);
          if (cancelled) return;
          applySnapshot(cached);
        }
        const fresh = await api.syncSavedUsageKey(targetId, signal);
        if (cancelled) return;
        applySnapshot(fresh);
        setModelsRefreshTick((t) => t + 1);
      }
    });
    return () => {
      cancelled = true;
      const activeCtrl = busyControllerRef.current;
      busyControllerRef.current = null;
      activeCtrl?.abort();
      modelControllerRef.current?.abort();
    };
  }, [applySnapshot, runAction]);

  // Dismiss chart tooltip on scroll
  useEffect(() => {
    const hide = () => setTooltip(null);
    window.addEventListener('wheel', hide, { passive: true });
    return () => window.removeEventListener('wheel', hide);
  }, []);

  const [fromDate, toDate] = useMemo(
    () => (data ? getSelectedDateBounds(data.daily_usage, period) : ['', '']),
    [data, period]
  );

  const visibleRows = useMemo(() => {
    if (!data || !fromDate) return [];
    return data.daily_usage.filter((r) => r.date >= fromDate && r.date <= toDate);
  }, [data, fromDate, toDate]);

  const rangeSummary = useMemo(() => sumRows(visibleRows), [visibleRows]);

  const peakCost = useMemo(
    () => (visibleRows.length > 0 ? visibleRows.reduce((peak, r) => Math.max(peak, r.actual_cost), 0) : null),
    [visibleRows]
  );

  const modelScopeKey = period !== 'all' && displayedKeyId && fromDate ? `${displayedKeyId}:${fromDate}:${toDate}` : '';
  const hasData = data !== null;

  // Fetch per-range model stats only when key/date bounds actually change (avoid clearing/re-fetching on data ref change)
  useEffect(() => {
    modelControllerRef.current?.abort();
    modelControllerRef.current = null;
    if (!hasData || period === 'all' || !fromDate || !displayedKeyId) return;

    const cachedRows = usageViewCache.modelsByScope[modelScopeKey];
    if (cachedRows) {
      setFetchedModels({ scopeKey: modelScopeKey, rows: cachedRows, message: '此范围没有可用的模型统计' });
    } else {
      setFetchedModels((prev) => ({
        scopeKey: modelScopeKey,
        rows: prev.scopeKey === modelScopeKey ? prev.rows : [],
        message: '正在读取模型统计…',
      }));
    }

    const ctrl = new AbortController();
    modelControllerRef.current = ctrl;
    const timeout = window.setTimeout(() => ctrl.abort(), 30_000);

    api
      .getUsageModels(displayedKeyId, fromDate, toDate, ctrl.signal)
      .then(({ models }) => {
        if (modelControllerRef.current === ctrl) {
          const normalized = normalizeClientModels(models);
          usageViewCache.modelsByScope[modelScopeKey] = normalized;
          setFetchedModels({ scopeKey: modelScopeKey, rows: normalized, message: '此范围没有可用的模型统计' });
        }
      })
      .catch((err) => {
        if (modelControllerRef.current === ctrl) {
          const e = err as Error;
          setFetchedModels((prev) => ({
            scopeKey: modelScopeKey,
            rows: prev.scopeKey === modelScopeKey ? prev.rows : [],
            message: e.name === 'AbortError' ? '模型统计请求超时。' : '无法读取所选日期的模型统计。',
          }));
        }
      })
      .finally(() => {
        window.clearTimeout(timeout);
        if (modelControllerRef.current === ctrl) {
          modelControllerRef.current = null;
        }
      });

    return () => {
      window.clearTimeout(timeout);
      ctrl.abort();
    };
  }, [hasData, period, fromDate, toDate, displayedKeyId, modelScopeKey, modelsRefreshTick]);

  const modelsState = useMemo(() => {
    if (!data) return { rows: [] as UsageModelRow[], message: '此范围没有可用的模型统计' };
    if (period === 'all') return { rows: data.model_stats, message: '此范围没有可用的模型统计' };
    if (!fromDate) return { rows: [] as UsageModelRow[], message: '此范围没有可用的模型统计' };
    if (!displayedKeyId) {
      return { rows: [] as UsageModelRow[], message: '导入的 JSON 只含模型汇总，选择「全部」可查看。' };
    }
    if (fetchedModels.scopeKey === modelScopeKey) {
      return { rows: fetchedModels.rows, message: fetchedModels.message };
    }
    const cached = usageViewCache.modelsByScope[modelScopeKey];
    if (cached) return { rows: cached, message: '此范围没有可用的模型统计' };
    return { rows: [] as UsageModelRow[], message: '正在读取模型统计…' };
  }, [data, period, fromDate, displayedKeyId, fetchedModels, modelScopeKey]);

  const sortedModels = useMemo(
    () => modelsState.rows.slice().sort((a, b) => b.actual_cost - a.actual_cost),
    [modelsState.rows]
  );

  const totalModelCost = useMemo(
    () => sortedModels.reduce((acc, r) => acc + r.actual_cost, 0),
    [sortedModels]
  );

  const warnings = useMemo(() => {
    if (!data) return [];
    const list: string[] = [];
    const t = data.usage.total;
    const ds = sumRows(data.daily_usage);
    const ms = sumRows(data.model_stats);
    if (ds.total_tokens !== t.total_tokens || Math.abs(ds.actual_cost - t.actual_cost) > 0.01) {
      list.push('每日记录与账户累计口径不同，累计可能包含本地未存档的日期。');
    }
    if (data.model_stats.length > 0 && (ms.total_tokens !== t.total_tokens || Math.abs(ms.actual_cost - t.actual_cost) > 0.01)) {
      list.push('全量模型汇总与账户累计不同，模型数据以接口返回为准。');
    }
    const allRows: UsageMetricsRow[] = [
      ...data.daily_usage,
      ...data.model_stats,
      t,
      ...(data.usage.today ? [data.usage.today] : []),
    ];
    if (allRows.some((r) => tokenPieces(r).reduce((a, b) => a + b, 0) !== r.total_tokens)) {
      list.push('部分记录的 Token 分类加总不等于 total_tokens。总量保留接口值，堆叠图按分类原值绘制。');
    }
    return list;
  }, [data]);

  const handleQuerySubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const raw = apiKeyInput.trim();
    const key = raw.replace(/^Bearer\s+/i, '');
    if ((!activeKeyId && !key) || (raw && !/^[\x21-\x7e]{1,16384}$/.test(key))) {
      setStatusMsg({ text: '请输入有效的 Key（不能包含空白或非 ASCII 字符）。', isError: true });
      return;
    }
    runAction(async (signal) => {
      const snapshot = key
        ? await api.syncUsageKey(key, signal)
        : await api.syncSavedUsageKey(activeKeyId!, signal);
      applySnapshot(snapshot);
      usageViewCache.activeKeyId = snapshot.id;
      setActiveKeyId(snapshot.id);
      setKeyIds((prev) => {
        const next = prev.includes(snapshot.id) ? prev : [...prev, snapshot.id];
        usageViewCache.keyIds = next;
        return next;
      });
      setApiKeyInput('');
      setModelsRefreshTick((t) => t + 1);
    });
  };

  const handleSavedKeyChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    const selected = Number(e.target.value);
    if (!Number.isSafeInteger(selected)) return;
    runAction(async (signal) => {
      const snapshot = await api.getUsageSnapshot(selected, signal);
      applySnapshot(snapshot);
      usageViewCache.activeKeyId = selected;
      setActiveKeyId(selected);
      setApiKeyInput('');
    });
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      if (file.size > 5 * 1024 * 1024) {
        throw new Error('文件超过 5 MB，请检查是否是用量 JSON。');
      }
      const contents = await file.text();
      let raw: unknown;
      try {
        raw = JSON.parse(contents);
      } catch {
        throw new Error('文件不是有效的 JSON。');
      }
      const normalized = normalizeClientUsage(raw);
      usageViewCache.data = normalized;
      usageViewCache.displayedKeyId = null;
      setData(normalized);
      setDisplayedKeyId(null);
      setStatusMsg(null);
    } catch (err) {
      const msg = (err as Error).message + (data ? ' 原有数据已保留。' : '');
      setStatusMsg({ text: msg, isError: true });
    } finally {
      e.target.value = '';
    }
  };

  const handleChartPointerMove = (chartType: 'token' | 'cost', row: UsageDailyRow, e: React.PointerEvent) => {
    if (!data) return;
    const lines =
      chartType === 'token'
        ? [
            row.date,
            `总 Token ${fmtInt(row.total_tokens)}`,
            ...tokenPieces(row).map((n, i) => `${TOKEN_LABELS[i]} ${fmtInt(n)}`),
          ]
        : [row.date, `实际费用 ${fmtMoney(row.actual_cost, data.unit, 4)}`];
    const x = Math.max(8, Math.min(e.clientX + 14, window.innerWidth - 220));
    const y = e.clientY + 14 + 120 <= window.innerHeight ? e.clientY + 14 : Math.max(8, e.clientY - 120);
    setTooltip({ text: lines.join('\n'), x, y });
  };

  const renderTrendChart = (type: 'token' | 'cost') => {
    if (visibleRows.length === 0) {
      return <div className="usage-empty">此范围没有日记录</div>;
    }
    const W = Math.max(640, visibleRows.length * 12 + 77);
    const H = 260;
    const L = 62;
    const R = 15;
    const T = 18;
    const B = 43;
    const pw = W - L - R;
    const ph = H - T - B;
    const values = visibleRows.map((r) => (type === 'token' ? tokenPieces(r).reduce((a, b) => a + b, 0) : r.actual_cost));
    const maxVal = values.reduce((peak, v) => Math.max(peak, v), 1) * 1.12;
    const step = pw / visibleRows.length;
    const labelEvery = Math.ceil(72 / step);
    const formatAxis = (v: number) =>
      type === 'token' ? (v >= 1e6 ? `${(v / 1e6).toFixed(0)}M` : fmtCompact(v)) : v.toFixed(v < 1 ? 2 : 0);

    const costPoints =
      type === 'cost'
        ? visibleRows.map((r, i) => [L + step * (i + 0.5), T + ph - (r.actual_cost / maxVal) * ph] as const)
        : [];
    const costPolyline = costPoints.map((p) => `${p[0]},${p[1]}`).join(' ');

    return (
      <svg
        viewBox={`0 0 ${W} ${H}`}
        style={W > 640 ? { minWidth: `${W}px` } : undefined}
        role="img"
        aria-label={type === 'token' ? '每日 Token 堆叠柱状图，完整数值见每日明细' : '每日实际费用折线图，完整数值见每日明细'}
        onPointerLeave={() => setTooltip(null)}
      >
        {[0, 1, 2, 3, 4].map((j) => {
          const y = T + (ph * j) / 4;
          return (
            <g key={j}>
              <line x1={L} y1={y} x2={W - R} y2={y} stroke="#E2E8F0" strokeDasharray="3 4" />
              <text x={L - 10} y={y + 4} textAnchor="end" fill="#64748B" fontSize="11">
                {formatAxis(maxVal * (1 - j / 4))}
              </text>
            </g>
          );
        })}

        {visibleRows.map((r, i) => {
          const x = L + step * (i + 0.5);
          const bar = Math.min(32, step * 0.55);
          const showLabel = i === visibleRows.length - 1 || (visibleRows.length - 1 - i) % labelEvery === 0;
          let base = T + ph;
          return (
            <g key={r.date}>
              {type === 'token' &&
                tokenPieces(r).map((v, k) => {
                  const h = (v / maxVal) * ph;
                  base -= h;
                  return (
                    <rect
                      key={k}
                      x={x - bar / 2}
                      y={base}
                      width={bar}
                      height={Math.max(0, h)}
                      rx={k === 3 || (k === 2 && r.cache_write_tokens === 0) ? 1.5 : 0}
                      fill={TOKEN_COLORS[k]}
                    />
                  );
                })}
              {showLabel && (
                <text x={x} y={H - 17} textAnchor="end" fill="#64748B" fontSize="11">
                  {r.date}
                </text>
              )}
            </g>
          );
        })}

        {type === 'cost' && costPoints.length > 0 && (
          <>
            <polygon
              points={`${costPoints[0][0]},${T + ph} ${costPolyline} ${costPoints[costPoints.length - 1][0]},${T + ph}`}
              fill="#2563EB"
              opacity="0.09"
            />
            <polyline points={costPolyline} fill="none" stroke="#2563EB" strokeWidth="2.2" strokeLinejoin="round" />
            {costPoints.map((p, idx) => (
              <circle key={idx} cx={p[0]} cy={p[1]} r="3.5" fill="#FFFFFF" stroke="#2563EB" strokeWidth="2" />
            ))}
          </>
        )}

        {visibleRows.map((r, i) => (
          <rect
            key={`hit-${r.date}`}
            data-point={i}
            x={L + step * i}
            y={T}
            width={step}
            height={ph}
            fill="transparent"
            onPointerMove={(e) => handleChartPointerMove(type, r, e)}
          />
        ))}
      </svg>
    );
  };

  const renderDonut = () => {
    const vals = tokenPieces(rangeSummary);
    const total = vals.reduce((a, b) => a + b, 0);
    const C = 2 * Math.PI * 66;
    let offset = 0;

    return (
      <div className="usage-donut-layout">
        <div className="usage-donut-wrap">
          <svg viewBox="0 0 200 200" role="img" aria-label="Token 构成环形图，详细数据见旁边列表">
            <circle cx="100" cy="100" r="66" fill="none" stroke="#F1F5F9" strokeWidth="20" />
            {vals.map((v, i) => {
              const part = total ? (v / total) * C : 0;
              const currentOffset = offset;
              offset += part;
              return (
                <circle
                  key={i}
                  cx="100"
                  cy="100"
                  r="66"
                  fill="none"
                  stroke={TOKEN_COLORS[i]}
                  strokeWidth="20"
                  strokeDasharray={`${part} ${C - part}`}
                  strokeDashoffset={-currentOffset}
                  transform="rotate(-90 100 100)"
                />
              );
            })}
            <text x="100" y="95" textAnchor="middle" fill="#0F172A" fontSize="22" fontWeight="600">
              {fmtPercent(cacheHitRate(rangeSummary))}
            </text>
            <text x="100" y="116" textAnchor="middle" fill="#64748B" fontSize="11">
              输入缓存命中率
            </text>
          </svg>
        </div>

        <div className="usage-breakdown">
          {vals.map((v, i) => (
            <div className="usage-break-row" key={TOKEN_LABELS[i]}>
              <span>
                <i className="usage-dot" style={{ background: TOKEN_COLORS[i] }} />
                {TOKEN_LABELS[i]}
              </span>
              <strong>{fmtInt(v)}</strong>
            </div>
          ))}
        </div>
      </div>
    );
  };

  const accountItems = useMemo(() => {
    if (!data) return [];
    const today = data.usage.today;
    const u = data.usage;
    return [
      ['套餐', data.planName ?? '未提供'],
      ['Key 状态', data.isValid === true ? '有效' : data.isValid === false ? '无效' : '未提供'],
      ['使用模式', data.mode === 'unrestricted' ? '不限额（unrestricted）' : data.mode ?? '未提供'],
      ['费用单位', data.unit],
      ['余额 balance', fmtMoney(data.balance, data.unit)],
      ['剩余额度 remaining', data.remaining == null ? '未提供' : fmtInt(data.remaining)],
      ['接口今日 Token', today ? fmtInt(today.total_tokens) : '未提供'],
      ['接口今日费用', today ? fmtMoney(today.actual_cost, data.unit) : '未提供'],
      ['接口今日请求', today ? fmtInt(today.requests) : '未提供'],
      ['平均响应耗时', u.average_duration_ms == null ? '未提供' : `${(u.average_duration_ms / 1000).toFixed(2)} 秒`],
      ['每分钟请求 RPM', fmtInt(u.rpm)],
      ['每分钟 Token TPM', fmtInt(u.tpm)],
    ] as Array<[string, string]>;
  }, [data]);

  return (
    <>
      <header className="top-header">
        <h1 className="page-title">API 用量</h1>
        <div className="header-actions">
          {keyIds.length >= 2 && (
            <select
              className="select-control"
              aria-label="已保存的 Key"
              value={activeKeyId ?? ''}
              disabled={busy}
              onChange={handleSavedKeyChange}
            >
              {keyIds.map((id) => (
                <option key={id} value={id}>
                  Key {id}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn-secondary"
            disabled={busy}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} />
            <span>导入 JSON</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept=".json,.txt,application/json,text/plain"
            hidden
            onChange={handleImportFile}
          />
          <span className="pill pill-muted mono">sub2api.kurtosys.org</span>
        </div>
      </header>

      <div className="page-scroll">
        <section className="section-card usage-connect-card" aria-label="数据连接">
          <form className="usage-connect-form" onSubmit={handleQuerySubmit}>
            <input
              type="password"
              className="input-control"
              aria-label="API Key"
              value={apiKeyInput}
              disabled={busy}
              autoComplete="off"
              autoCapitalize="off"
              spellCheck={false}
              placeholder={activeKeyId ? `Key ${activeKeyId} 已保存，也可输入新 Key` : '输入 API Key（支持直接粘贴或带 Bearer 前缀）'}
              onChange={(e) => setApiKeyInput(e.target.value)}
            />
            <button type="submit" className="btn-primary usage-query-btn" disabled={busy}>
              {busy ? <Loader2 size={14} className="spin-icon" /> : <RefreshCw size={14} />}
              <span>{busy ? '读取中…' : '查询'}</span>
            </button>
          </form>
          {statusMsg && (
            <div className={`usage-status ${statusMsg.isError ? 'is-error' : ''}`} role="status" aria-live="polite">
              {statusMsg.text}
            </div>
          )}
        </section>

        {!data ? (
          <section className="section-card">
            <div className="usage-empty">
              {busy ? '正在加载 API 用量数据…' : '输入 API Key 点击「查询」，或点击右上角「导入 JSON」查看用量统计。'}
            </div>
          </section>
        ) : (
          <>
            <div className="usage-range-bar">
              <div>
                <h2 className="usage-section-title">日期范围</h2>
                <div className="usage-section-sub" aria-live="polite">
                  {fromDate ? `${fromDate} 至 ${toDate}${period === 'all' ? '' : '（截至最新记录日）'}` : '暂无每日记录'}
                </div>
              </div>
              <div className="usage-period-group" role="group" aria-label="快捷日期范围">
                {PERIOD_OPTIONS.map((opt) => (
                  <button
                    key={opt.key}
                    type="button"
                    className="usage-period-btn"
                    aria-pressed={period === opt.key}
                    onClick={() => {
                      setTooltip(null);
                      usageViewCache.period = opt.key;
                      setPeriod(opt.key);
                    }}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="usage-metrics-grid">
              <div className="usage-metric-card">
                <div className="usage-metric-label">总 Token</div>
                <div className="usage-metric-value">{fmtCompact(rangeSummary.total_tokens)}</div>
                <div className="usage-metric-sub">{fmtInt(rangeSummary.total_tokens)} tokens</div>
              </div>
              <div className="usage-metric-card is-accent">
                <div className="usage-metric-label">实际费用</div>
                <div className="usage-metric-value">{fmtMoney(rangeSummary.actual_cost, data.unit)}</div>
                <div className="usage-metric-sub">标价费用 {fmtMoney(rangeSummary.cost, data.unit)}</div>
              </div>
              <div className="usage-metric-card">
                <div className="usage-metric-label">请求数</div>
                <div className="usage-metric-value">{fmtInt(rangeSummary.requests)}</div>
                <div className="usage-metric-sub">
                  平均每次 {rangeSummary.requests ? fmtMoney(rangeSummary.actual_cost / rangeSummary.requests, data.unit, 4) : '—'}
                </div>
              </div>
              <div className="usage-metric-card">
                <div className="usage-metric-label">输入缓存命中率</div>
                <div className="usage-metric-value">{fmtPercent(cacheHitRate(rangeSummary))}</div>
                <div className="usage-metric-sub">有记录天数 {fmtInt(visibleRows.length)}</div>
              </div>
            </div>

            <div className="usage-charts-grid">
              <section className="section-card">
                <div className="usage-card-head">
                  <h2 className="usage-section-title">每日 Token</h2>
                  <div className="usage-legend">
                    <span>
                      <i className="usage-dot" style={{ background: TOKEN_COLORS[0] }} />
                      缓存读取
                    </span>
                    <span>
                      <i className="usage-dot" style={{ background: TOKEN_COLORS[1] }} />
                      普通输入
                    </span>
                    <span>
                      <i className="usage-dot" style={{ background: TOKEN_COLORS[2] }} />
                      输出
                    </span>
                    {rangeSummary.cache_write_tokens > 0 && (
                      <span>
                        <i className="usage-dot" style={{ background: TOKEN_COLORS[3] }} />
                        缓存写入
                      </span>
                    )}
                  </div>
                </div>
                <div className="usage-chart-scroll">{renderTrendChart('token')}</div>
              </section>

              <section className="section-card">
                <div className="usage-card-head">
                  <h2 className="usage-section-title">每日费用</h2>
                  <span className="pill pill-muted">
                    {peakCost != null ? `峰值 ${fmtMoney(peakCost, data.unit)}` : '暂无记录'}
                  </span>
                </div>
                <div className="usage-chart-scroll">{renderTrendChart('cost')}</div>
              </section>
            </div>

            <div className="usage-lower-grid">
              <section className="section-card">
                <div className="usage-card-head">
                  <div>
                    <h2 className="usage-section-title">Token 构成</h2>
                    <div className="usage-section-sub">所选范围</div>
                  </div>
                </div>
                {renderDonut()}
              </section>

              <section className="section-card">
                <div className="usage-card-head">
                  <h2 className="usage-section-title">模型费用分布</h2>
                </div>
                <div className="usage-model-scroll" aria-live="polite">
                  {sortedModels.length > 0 ? (
                    <div className="usage-model-list">
                      {sortedModels.map((r) => {
                        const pct = totalModelCost ? (r.actual_cost / totalModelCost) * 100 : 0;
                        return (
                          <div key={r.model}>
                            <div className="usage-model-label">
                              <span className="usage-model-name">{r.model}</span>
                              <span className="usage-model-meta">
                                {fmtMoney(r.actual_cost, data.unit, r.actual_cost < 0.1 ? 4 : 2)}{' '}
                                <span className="usage-section-sub">· {pct.toFixed(2)}%</span>
                              </span>
                            </div>
                            <div className="usage-model-track">
                              <div className="usage-model-bar" style={{ width: `${pct}%` }} />
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <div className="usage-empty">{modelsState.message}</div>
                  )}
                </div>
              </section>
            </div>

            <section className="section-card">
              <div className="usage-card-head">
                <h2 className="usage-section-title">每日明细</h2>
                <span className="usage-section-sub">共 {fmtInt(visibleRows.length)} 天</span>
              </div>
              <div className="usage-table-wrap">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>日期</th>
                      <th>请求</th>
                      <th>普通输入</th>
                      <th>缓存读取</th>
                      <th>缓存写入</th>
                      <th>输出</th>
                      <th>总 Token</th>
                      <th>实际费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleRows.length > 0 ? (
                      visibleRows
                        .slice()
                        .reverse()
                        .map((r) => (
                          <tr key={r.date}>
                            <td className="mono">{r.date}</td>
                            <td>{fmtInt(r.requests)}</td>
                            <td>{fmtInt(r.input_tokens)}</td>
                            <td>{fmtInt(r.cache_read_tokens)}</td>
                            <td>{fmtInt(r.cache_write_tokens)}</td>
                            <td>{fmtInt(r.output_tokens)}</td>
                            <td>{fmtInt(r.total_tokens)}</td>
                            <td className="usage-cost-cell" title={fmtMoney(r.actual_cost, data.unit, 8)}>
                              {fmtMoney(r.actual_cost, data.unit)}
                            </td>
                          </tr>
                        ))
                    ) : (
                      <tr>
                        <td colSpan={8} style={{ textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
                          此范围没有日记录
                        </td>
                      </tr>
                    )}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td>所选范围合计</td>
                      <td>{fmtInt(rangeSummary.requests)}</td>
                      <td>{fmtInt(rangeSummary.input_tokens)}</td>
                      <td>{fmtInt(rangeSummary.cache_read_tokens)}</td>
                      <td>{fmtInt(rangeSummary.cache_write_tokens)}</td>
                      <td>{fmtInt(rangeSummary.output_tokens)}</td>
                      <td>{fmtInt(rangeSummary.total_tokens)}</td>
                      <td className="usage-cost-cell" title={fmtMoney(rangeSummary.actual_cost, data.unit, 8)}>
                        {fmtMoney(rangeSummary.actual_cost, data.unit)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>
            </section>

            <section className="section-card">
              <div className="usage-card-head">
                <h2 className="usage-section-title">模型明细</h2>
              </div>
              <div className="usage-table-wrap">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>模型</th>
                      <th>请求</th>
                      <th>总 Token</th>
                      <th>缓存命中率</th>
                      <th>标价费用</th>
                      <th>实际费用</th>
                      <th>账户费用</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sortedModels.length > 0 ? (
                      sortedModels.map((r) => (
                        <tr key={r.model}>
                          <td className="mono">{r.model}</td>
                          <td>{fmtInt(r.requests)}</td>
                          <td>{fmtInt(r.total_tokens)}</td>
                          <td>{fmtPercent(cacheHitRate(r))}</td>
                          <td>{fmtMoney(r.cost, data.unit, 4)}</td>
                          <td className="usage-cost-cell">{fmtMoney(r.actual_cost, data.unit, 4)}</td>
                          <td>{fmtMoney(r.account_cost, data.unit, 4)}</td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={7} style={{ textAlign: 'center', color: 'var(--color-text-tertiary)' }}>
                          {modelsState.message}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="section-card">
              <div className="usage-card-head">
                <h2 className="usage-section-title">账户与运行状态</h2>
              </div>
              <div className="usage-account-grid">
                {accountItems.map(([label, value]) => (
                  <div className="usage-account-item" key={label}>
                    <span>{label}</span>
                    <strong>{value}</strong>
                  </div>
                ))}
              </div>
              {warnings.map((w) => (
                <div className="usage-alert" key={w}>
                  {w}
                </div>
              ))}
            </section>
          </>
        )}
      </div>

      {tooltip && (
        <div
          className="usage-chart-tooltip"
          role="tooltip"
          style={{ left: `${tooltip.x}px`, top: `${tooltip.y}px` }}
        >
          {tooltip.text}
        </div>
      )}
    </>
  );
};
