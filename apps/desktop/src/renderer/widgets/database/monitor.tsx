import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertTriangle, Check, Copy, Cpu, FileCode2,
  ListFilter, Lock, Pause, Play, RefreshCw, Search, Server, ShieldAlert,
  Sliders, Terminal, XCircle,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbLockInfo,
  DbMonitorCapabilities,
  DbMonitorMetricsEventData,
  DbProcessInfo,
  DbServerVariable,
  Host,
} from '@relaydock/protocol';
import { bytesLabel, extractFaultCode, faultText, timeLabel } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  DB_ENV_META,
  formatUptimeSeconds,
  getEngineMeta,
  suggestConfigPathForEngine,
} from './utils';

const MAX_METRIC_POINTS = 60;

type MonitorSubView = 'dashboard' | 'processes' | 'locks' | 'variables';

export interface DbServerMonitorPaneProps {
  api: Bridge;
  connections: DbConnection[];
  hosts: Host[];
  defaultConnectionId?: string;
  onOpenHostTerminal: (hostId: string) => void;
  onOpenHostFiles: (hostId: string, configPath?: string) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface SvgSeries {
  label: string;
  color: string;
  values: number[];
}

function MonitorSvgChart({
  title,
  unit,
  series,
  fixedMax,
}: {
  title: string;
  unit?: string;
  series: SvgSeries[];
  fixedMax?: number;
}) {
  const width = 360;
  const height = 116;
  const padLeft = 40;
  const padRight = 10;
  const padTop = 10;
  const padBottom = 18;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;

  const allVals = series.flatMap((s) => s.values).filter((v) => Number.isFinite(v));
  const rawMax = fixedMax ?? (allVals.length > 0 ? Math.max(...allVals, 1) : 10);
  const maxVal = rawMax <= 0 ? 1 : rawMax * 1.1;
  const midVal = maxVal / 2;

  function buildPoints(values: number[]): Array<{ x: number; y: number }> {
    if (values.length === 0) return [];
    const denom = Math.max(1, values.length - 1);
    return values.map((v, idx) => {
      const clamped = Number.isFinite(v) ? Math.max(0, v) : 0;
      const x = values.length === 1 ? padLeft + innerW : padLeft + (idx / denom) * innerW;
      const ratio = Math.min(1, clamped / maxVal);
      const y = padTop + innerH - ratio * innerH;
      return { x, y };
    });
  }

  function formatTick(v: number): string {
    if (v >= 1000) return `${(v / 1000).toFixed(1)}k`;
    if (v >= 10) return String(Math.round(v));
    return v.toFixed(1);
  }

  return (
    <div className="db-monitor-chart-card">
      <div className="db-monitor-chart-head">
        <strong>{title}</strong>
        <div className="db-monitor-legend">
          {series.map((s) => {
            const latest = s.values.length > 0 ? s.values[s.values.length - 1] : undefined;
            return (
              <span key={s.label} className="db-monitor-legend-item">
                <span className="db-monitor-legend-dot" style={{ background: s.color }} />
                <span>{s.label}</span>
                <strong>{latest !== undefined ? `${formatTick(latest)}${unit ?? ''}` : '—'}</strong>
              </span>
            );
          })}
        </div>
      </div>
      <svg
        className="db-monitor-svg"
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`${title}实时折线趋势图`}
      >
        {/* Horizontal gridlines */}
        {[0, 0.5, 1].map((frac) => {
          const y = padTop + frac * innerH;
          const labelVal = frac === 0 ? maxVal : frac === 0.5 ? midVal : 0;
          return (
            <g key={frac}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="var(--divider)"
                strokeWidth="1"
                strokeDasharray={frac === 1 ? undefined : '3 3'}
              />
              <text
                x={padLeft - 5}
                y={y + 3}
                textAnchor="end"
                fill="var(--muted)"
                fontSize="9"
                fontFamily="var(--mono)"
              >
                {formatTick(labelVal)}
              </text>
            </g>
          );
        })}

        {/* Series areas & lines */}
        {series.map((s) => {
          const pts = buildPoints(s.values);
          if (pts.length === 0) return null;
          const polylineStr = pts.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(' ');
          const first = pts[0];
          const last = pts[pts.length - 1];
          const baseY = padTop + innerH;
          const areaPath = pts.length > 1
            ? `M ${first.x.toFixed(1)} ${baseY.toFixed(1)} L ${pts.map((p) => `${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' L ')} L ${last.x.toFixed(1)} ${baseY.toFixed(1)} Z`
            : '';
          return (
            <g key={s.label}>
              {areaPath && <path d={areaPath} fill={s.color} fillOpacity="0.13" />}
              {pts.length > 1 && (
                <polyline
                  fill="none"
                  stroke={s.color}
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={polylineStr}
                />
              )}
              <circle cx={last.x} cy={last.y} r="3" fill={s.color} />
            </g>
          );
        })}

        <text x={width - padRight} y={height - 3} textAnchor="end" fill="var(--quiet)" fontSize="9">
          近 {MAX_METRIC_POINTS} 次采样
        </text>
      </svg>
    </div>
  );
}

const DEFAULT_CAPS: DbMonitorCapabilities = {
  realtimeMetrics: true,
  processList: true,
  killQuery: true,
  killConnection: true,
  variables: true,
  locks: true,
};

export function DbServerMonitorPane({
  api,
  connections,
  hosts,
  defaultConnectionId,
  onOpenHostTerminal,
  onOpenHostFiles,
  onLog,
}: DbServerMonitorPaneProps) {
  const initialConnId = useMemo(() => {
    if (defaultConnectionId && connections.some((c) => c.id === defaultConnectionId)) return defaultConnectionId;
    return connections[0]?.id ?? '';
  }, [connections, defaultConnectionId]);

  const [connectionId, setConnectionId] = useState(initialConnId);
  const [intervalMs, setIntervalMs] = useState<number>(3000);
  const [subView, setSubView] = useState<MonitorSubView>('dashboard');

  // Subscription state
  const [capabilities, setCapabilities] = useState<DbMonitorCapabilities>(DEFAULT_CAPS);
  const [subscribed, setSubscribed] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [metricsHistory, setMetricsHistory] = useState<DbMonitorMetricsEventData[]>([]);
  const activeSubRef = useRef<{ subscriptionId: string; sessionId: string } | null>(null);

  // Processes
  const [processes, setProcesses] = useState<DbProcessInfo[]>([]);
  const [includeIdle, setIncludeIdle] = useState(false);
  const [processFilter, setProcessFilter] = useState('');
  const [selectedProcess, setSelectedProcess] = useState<DbProcessInfo>();
  const [loadingProcesses, setLoadingProcesses] = useState(false);
  const [copiedSql, setCopiedSql] = useState(false);

  // Kill confirmation modal
  const [killTarget, setKillTarget] = useState<{ processId: string; user?: string; host?: string; query?: string }>();
  const [killMode, setKillMode] = useState<'query' | 'connection'>('query');
  const [killBusy, setKillBusy] = useState(false);

  // Locks
  const [locks, setLocks] = useState<DbLockInfo[]>([]);
  const [loadingLocks, setLoadingLocks] = useState(false);

  // Variables & SFTP configPathHint
  const [variables, setVariables] = useState<DbServerVariable[]>([]);
  const [varFilter, setVarFilter] = useState('');
  const [configPathHint, setConfigPathHint] = useState<string>();
  const [loadingVars, setLoadingVars] = useState(false);

  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = connections.find((c) => c.id === connectionId);
  const linkedHostId = selectedConn?.sshHostId || selectedConn?.sourceHostId;
  const linkedHost = linkedHostId ? hosts.find((h) => h.id === linkedHostId) : undefined;
  const effectiveConfigPath = configPathHint || (selectedConn ? suggestConfigPathForEngine(selectedConn.engine, linkedHost?.os) : undefined);

  // Subscribe to realtime metrics events
  useEffect(() => {
    const off = api.subscribe((event) => {
      if (event.topic !== 'db.monitor.metrics' || !event.data || typeof event.data !== 'object') return;
      const sample = event.data as DbMonitorMetricsEventData;
      const current = activeSubRef.current;
      if (current && sample.subscriptionId !== current.subscriptionId) return;
      if (!current && sample.connectionId !== connectionId) return;
      setMetricsHistory((prev) => (
        prev.length >= MAX_METRIC_POINTS
          ? [...prev.slice(prev.length - (MAX_METRIC_POINTS - 1)), sample]
          : [...prev, sample]
      ));
    });
    return off;
  }, [api, connectionId]);

  // Manage subscribe / unsubscribe lifecycle on connectionId / intervalMs change or unmount
  useEffect(() => {
    if (!connectionId) return;
    let cancelled = false;
    setUnsupported(false);
    setError('');

    if (intervalMs <= 0) {
      setSubscribed(false);
      return;
    }

    api.call('db.monitor.subscribe', { connectionId, intervalMs })
      .then((res) => {
        if (cancelled) {
          void api.call('db.monitor.unsubscribe', {
            subscriptionId: res.subscriptionId,
            sessionId: res.sessionId,
          }).catch(() => {});
          return;
        }
        activeSubRef.current = { subscriptionId: res.subscriptionId, sessionId: res.sessionId };
        setCapabilities(res.capabilities ?? DEFAULT_CAPS);
        setSubscribed(true);
      })
      .catch((cause) => {
        if (cancelled) return;
        setSubscribed(false);
        if (extractFaultCode(cause) === 'DB_MONITOR_UNSUPPORTED') {
          setUnsupported(true);
        } else {
          setError(faultText(cause));
        }
      });

    return () => {
      cancelled = true;
      const current = activeSubRef.current;
      activeSubRef.current = null;
      setSubscribed(false);
      if (current) {
        void api.call('db.monitor.unsubscribe', {
          subscriptionId: current.subscriptionId,
          sessionId: current.sessionId,
        }).catch(() => {});
      }
    };
  }, [api, connectionId, intervalMs]);

  const loadProcesses = useCallback(async () => {
    if (!connectionId) return;
    setLoadingProcesses(true);
    setError('');
    try {
      const res = await api.call('db.monitor.processList', { connectionId, includeIdle });
      setProcesses(res.processes ?? []);
    } catch (cause) {
      if (extractFaultCode(cause) !== 'DB_MONITOR_UNSUPPORTED') {
        setError(faultText(cause));
      }
    } finally {
      setLoadingProcesses(false);
    }
  }, [api, connectionId, includeIdle]);

  const loadLocks = useCallback(async () => {
    if (!connectionId) return;
    setLoadingLocks(true);
    setError('');
    try {
      const res = await api.call('db.monitor.locks', { connectionId });
      setLocks(res.locks ?? []);
    } catch (cause) {
      if (extractFaultCode(cause) !== 'DB_MONITOR_UNSUPPORTED') {
        setError(faultText(cause));
      }
    } finally {
      setLoadingLocks(false);
    }
  }, [api, connectionId]);

  const loadVariables = useCallback(async (filterText = '') => {
    if (!connectionId) return;
    setLoadingVars(true);
    try {
      const res = await api.call('db.monitor.variables', {
        connectionId,
        ...(filterText.trim() ? { filter: filterText.trim() } : {}),
      });
      setVariables(res.variables ?? []);
      if (res.configPathHint) setConfigPathHint(res.configPathHint);
    } catch (cause) {
      if (extractFaultCode(cause) !== 'DB_MONITOR_UNSUPPORTED') {
        setError(faultText(cause));
      }
    } finally {
      setLoadingVars(false);
    }
  }, [api, connectionId]);

  // Reset per-connection buffers & hydrate variables (including configPathHint) on connection switch
  useEffect(() => {
    setMetricsHistory([]);
    setProcesses([]);
    setLocks([]);
    setVariables([]);
    setSelectedProcess(undefined);
    setConfigPathHint(undefined);
    if (connectionId) {
      void loadVariables('');
    }
  }, [connectionId, loadVariables]);

  // Fetch active subview data when switching tabs
  useEffect(() => {
    if (!connectionId) return;
    if (subView === 'processes') void loadProcesses();
    else if (subView === 'locks') void loadLocks();
    else if (subView === 'variables') void loadVariables(varFilter);
  }, [connectionId, loadLocks, loadProcesses, loadVariables, subView]);

  async function handleKillConfirm() {
    if (!killTarget || !connectionId || killBusy) return;
    setKillBusy(true);
    setError('');
    try {
      const res = await api.call('db.monitor.killProcess', {
        connectionId,
        processId: killTarget.processId,
        mode: killMode,
        confirmed: true,
      });
      setNotice(res.summary || `已终止会话 ${killTarget.processId}。`);
      onLog?.('warn', selectedConn?.name ?? '服务器监控', res.summary || `终止会话 ${killTarget.processId} (${killMode})`);
      setKillTarget(undefined);
      await loadProcesses();
      if (subView === 'locks') await loadLocks();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setKillBusy(false);
    }
  }

  function openKillModal(target: { processId: string; user?: string; host?: string; query?: string }) {
    setKillTarget(target);
    setKillMode(capabilities.killQuery ? 'query' : 'connection');
  }

  const latestMetric = metricsHistory.length > 0 ? metricsHistory[metricsHistory.length - 1] : undefined;

  const filteredProcesses = useMemo(() => {
    const needle = processFilter.trim().toLowerCase();
    if (!needle) return processes;
    return processes.filter((p) =>
      `${p.id} ${p.user ?? ''} ${p.host ?? ''} ${p.database ?? ''} ${p.state ?? ''} ${p.query ?? ''}`.toLowerCase().includes(needle),
    );
  }, [processFilter, processes]);

  const filteredVariables = useMemo(() => {
    const needle = varFilter.trim().toLowerCase();
    if (!needle) return variables;
    return variables.filter((v) =>
      `${v.name} ${v.value} ${v.category ?? ''} ${v.description ?? ''}`.toLowerCase().includes(needle),
    );
  }, [varFilter, variables]);

  if (connections.length === 0) {
    return (
      <div className="db-p3-pane">
        <div className="db-pad">
          <EmptyState icon={<Activity size={22} />} title="暂无可监控的数据库连接">
            请先新建数据库连接后再打开服务器监控。
          </EmptyState>
        </div>
      </div>
    );
  }

  return (
    <div className="db-p3-pane">
      {/* Top Toolbar with Connection, Refresh Interval & RelayDock Ops Linkage */}
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <Activity size={15} aria-hidden="true" />
          <strong>服务器监控</strong>
          <select
            className="db-tb-select"
            aria-label="选择监控数据库连接"
            value={connectionId}
            onChange={(e) => setConnectionId(e.currentTarget.value)}
          >
            {connections.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({getEngineMeta(c.engine).shortLabel})
              </option>
            ))}
          </select>
          {selectedConn && (
            <Badge tone={DB_ENV_META[selectedConn.envTag].badgeTone}>
              {DB_ENV_META[selectedConn.envTag].label}
            </Badge>
          )}
          <select
            className="db-tb-select"
            aria-label="监控刷新频率"
            value={String(intervalMs)}
            onChange={(e) => setIntervalMs(Number(e.currentTarget.value))}
          >
            <option value="0">暂停刷新</option>
            <option value="1000">每 1 秒</option>
            <option value="3000">每 3 秒</option>
            <option value="5000">每 5 秒</option>
            <option value="10000">每 10 秒</option>
          </select>
          <Badge tone={unsupported ? 'warn' : subscribed ? 'good' : 'neutral'}>
            {unsupported ? '不支持监控' : subscribed ? `实时订阅 · ${intervalMs / 1000}s` : '已暂停'}
          </Badge>
        </div>

        <div className="db-toolbar-group">
          {linkedHostId && (
            <>
              <button
                type="button"
                className="db-tb-btn"
                onClick={() => onOpenHostTerminal(linkedHostId)}
              >
                <Terminal size={13} aria-hidden="true" />打开主机终端
              </button>
              <button
                type="button"
                className="db-tb-btn is-primary"
                title={effectiveConfigPath ? `使用 SFTP 打开 ${effectiveConfigPath}` : '打开关联主机远端文件'}
                onClick={() => onOpenHostFiles(linkedHostId, effectiveConfigPath)}
              >
                <FileCode2 size={13} aria-hidden="true" />编辑远端配置 (SFTP)
              </button>
            </>
          )}
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => {
              if (subView === 'processes') void loadProcesses();
              else if (subView === 'locks') void loadLocks();
              else if (subView === 'variables') void loadVariables(varFilter);
              else void loadVariables('');
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />刷新
          </button>
        </div>
      </div>

      {/* 4 Subview Tabs */}
      <div className="db-designer-subtabs" role="tablist" aria-label="服务器监控视图">
        {([
          ['dashboard', '实时仪表盘', Cpu],
          ['processes', `活跃会话 (${processes.length})`, ListFilter],
          ['locks', `锁与阻塞链 (${locks.length})`, Lock],
          ['variables', `系统变量 (${variables.length})`, Sliders],
        ] as const).map(([id, label, Icon]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={subView === id}
            className={`db-seg-btn${subView === id ? ' is-active' : ''}`}
            onClick={() => setSubView(id)}
          >
            <Icon size={12} aria-hidden="true" /> {label}
          </button>
        ))}
      </div>

      <div className="db-p3-scroll">
        {unsupported && (
          <Notice tone="warn">当前数据库引擎或服务端权限不支持实时服务器监控指标采集。</Notice>
        )}
        {notice && <Notice tone="good">{notice}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}

        {/* Subview 1: Real-Time Dashboard */}
        {subView === 'dashboard' && (
          <>
            <div className="db-monitor-kpi-grid">
              <div className="db-monitor-kpi">
                <span>活跃连接</span>
                <strong>
                  {latestMetric ? latestMetric.connectionsActive : '—'}
                  {latestMetric?.connectionsMax !== undefined && <small> / {latestMetric.connectionsMax}</small>}
                </strong>
              </div>
              <div className="db-monitor-kpi">
                <span>QPS</span>
                <strong>{latestMetric?.qps !== undefined ? latestMetric.qps.toFixed(1) : '—'}</strong>
              </div>
              <div className="db-monitor-kpi">
                <span>TPS</span>
                <strong>{latestMetric?.tps !== undefined ? latestMetric.tps.toFixed(1) : '—'}</strong>
              </div>
              <div className="db-monitor-kpi">
                <span>缓存命中率</span>
                <strong>
                  {latestMetric?.cacheHitRatio !== undefined
                    ? `${(latestMetric.cacheHitRatio <= 1 ? latestMetric.cacheHitRatio * 100 : latestMetric.cacheHitRatio).toFixed(1)}%`
                    : '—'}
                </strong>
              </div>
              <div className="db-monitor-kpi">
                <span>内存占用</span>
                <strong>
                  {latestMetric?.memoryUsedBytes !== undefined ? bytesLabel(latestMetric.memoryUsedBytes) : '—'}
                  {latestMetric?.memoryMaxBytes !== undefined && <small> / {bytesLabel(latestMetric.memoryMaxBytes)}</small>}
                </strong>
              </div>
              <div className="db-monitor-kpi">
                <span>慢查询</span>
                <strong>{latestMetric?.slowQueries !== undefined ? latestMetric.slowQueries : '—'}</strong>
              </div>
              <div className="db-monitor-kpi">
                <span>运行时长</span>
                <strong>{formatUptimeSeconds(latestMetric?.uptimeSec)}</strong>
              </div>
              {latestMetric?.replicationLagSec !== undefined && (
                <div className="db-monitor-kpi">
                  <span>复制延迟</span>
                  <strong>{latestMetric.replicationLagSec} s</strong>
                </div>
              )}
            </div>

            {latestMetric?.extra && Object.keys(latestMetric.extra).length > 0 && (
              <section className="db-p3-card">
                <div className="db-p3-card-head">
                  <strong>引擎扩展指标</strong>
                  <span className="db-muted-chip">最近采集：{timeLabel(latestMetric.collectedAt)}</span>
                </div>
                <div className="db-p3-extra-pills">
                  {Object.entries(latestMetric.extra).map(([k, v]) => (
                    <span key={k} className="db-p3-stat-pill">
                      <span>{k}</span>
                      <code>{String(v)}</code>
                    </span>
                  ))}
                </div>
              </section>
            )}

            <div className="db-monitor-charts-grid">
              <MonitorSvgChart
                title="QPS / TPS 吞吐趋势"
                series={[
                  { label: 'QPS', color: 'var(--accent)', values: metricsHistory.map((m) => m.qps ?? 0) },
                  { label: 'TPS', color: 'var(--good)', values: metricsHistory.map((m) => m.tps ?? 0) },
                ]}
              />
              <MonitorSvgChart
                title="活跃连接趋势"
                series={[
                  { label: '活跃连接', color: 'var(--warn)', values: metricsHistory.map((m) => m.connectionsActive) },
                ]}
              />
              <MonitorSvgChart
                title="缓存命中率趋势"
                unit="%"
                fixedMax={100}
                series={[
                  {
                    label: '命中率',
                    color: 'var(--good)',
                    values: metricsHistory.map((m) => {
                      if (m.cacheHitRatio === undefined) return 0;
                      return m.cacheHitRatio <= 1 ? m.cacheHitRatio * 100 : m.cacheHitRatio;
                    }),
                  },
                ]}
              />
              <MonitorSvgChart
                title="内存使用趋势 (MiB)"
                unit=" MiB"
                series={[
                  {
                    label: '内存',
                    color: 'var(--accent)',
                    values: metricsHistory.map((m) => (m.memoryUsedBytes ? m.memoryUsedBytes / (1024 * 1024) : 0)),
                  },
                ]}
              />
            </div>

            {intervalMs === 0 && (
              <Notice tone="info">
                <div className="db-toolbar-group">
                  <Pause size={14} aria-hidden="true" />
                  <span>实时采集已暂停。</span>
                  <button type="button" className="db-tb-btn is-primary" onClick={() => setIntervalMs(3000)}>
                    <Play size={12} aria-hidden="true" />恢复每 3 秒采集
                  </button>
                </div>
              </Notice>
            )}
          </>
        )}

        {/* Subview 2: Active Sessions / ProcessList */}
        {subView === 'processes' && (
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <div className="db-toolbar-group">
                <strong>活跃会话列表 (Processlist)</strong>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={includeIdle}
                    onChange={(e) => setIncludeIdle(e.currentTarget.checked)}
                  />
                  包含空闲会话 (Sleep/Idle)
                </label>
              </div>
              <div className="db-toolbar-group">
                <label className="rd-search db-inline-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    aria-label="筛选会话"
                    placeholder="过滤 PID / 用户 / SQL…"
                    value={processFilter}
                    onChange={(e) => setProcessFilter(e.currentTarget.value)}
                  />
                </label>
                <button type="button" className="db-tb-btn" disabled={loadingProcesses} onClick={() => void loadProcesses()}>
                  {loadingProcesses ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新会话
                </button>
              </div>
            </div>

            {!capabilities.processList ? (
              <Notice tone="info">当前数据库引擎不提供服务端活跃会话列表。</Notice>
            ) : filteredProcesses.length === 0 ? (
              <p className="db-muted-pad">{loadingProcesses ? '正在读取活跃会话…' : '当前无匹配的活跃会话。'}</p>
            ) : (
              <div className="db-p3-table-wrap">
                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>PID</th>
                      <th>用户</th>
                      <th>来源主机</th>
                      <th>数据库</th>
                      <th>状态 / 命令</th>
                      <th>耗时</th>
                      <th>阻塞 / 等待</th>
                      <th>SQL 摘要</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredProcesses.map((proc) => (
                      <tr
                        key={proc.id}
                        className={selectedProcess?.id === proc.id ? 'is-selected' : undefined}
                        onClick={() => setSelectedProcess(proc)}
                      >
                        <td><code>{proc.id}</code></td>
                        <td>{proc.user ?? '—'}</td>
                        <td><code>{proc.host ?? '—'}</code></td>
                        <td>{proc.database ?? '—'}</td>
                        <td>
                          <Badge tone={proc.idle ? 'neutral' : 'info'}>{proc.state || proc.command || 'active'}</Badge>
                        </td>
                        <td>{proc.durationMs !== undefined ? `${proc.durationMs} ms` : '—'}</td>
                        <td>
                          {proc.blockingPid ? <Badge tone="error">被 {proc.blockingPid} 阻塞</Badge> : proc.waitEvent || '—'}
                        </td>
                        <td><code className="db-sql-preview">{proc.query || '—'}</code></td>
                        <td onClick={(e) => e.stopPropagation()}>
                          {proc.killable !== false && (capabilities.killQuery || capabilities.killConnection) && (
                            <button
                              type="button"
                              className="db-tb-btn is-danger"
                              disabled={selectedConn?.readOnly}
                              onClick={() => openKillModal({ processId: proc.id, user: proc.user, host: proc.host, query: proc.query })}
                            >
                              <XCircle size={12} aria-hidden="true" />终止
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {selectedProcess && (
              <div className="db-p3-subblock">
                <div className="db-p3-card-head">
                  <strong>完整 SQL 预览 · PID {selectedProcess.id}</strong>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={!selectedProcess.query}
                    onClick={() => {
                      void writeClipboardText(api, selectedProcess.query ?? '').then(() => {
                        setCopiedSql(true);
                        window.setTimeout(() => setCopiedSql(false), 1500);
                      });
                    }}
                  >
                    {copiedSql ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    {copiedSql ? '已复制' : '复制 SQL'}
                  </button>
                </div>
                <pre className="db-ddl-pre">{selectedProcess.query || '-- （该会话当前无执行中的 SQL）'}</pre>
              </div>
            )}
          </section>
        )}

        {/* Subview 3: Locks & Blocking Chain */}
        {subView === 'locks' && (
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>锁与阻塞链分析</strong>
              <button type="button" className="db-tb-btn" disabled={loadingLocks} onClick={() => void loadLocks()}>
                {loadingLocks ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新锁列表
              </button>
            </div>
            {!capabilities.locks ? (
              <Notice tone="info">当前数据库引擎不提供锁等待视图。</Notice>
            ) : locks.length === 0 ? (
              <Notice tone="good">当前未检测到锁阻塞或等待链。</Notice>
            ) : (
              <div className="db-p3-table-wrap">
                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>阻塞链 (等待 ← 阻塞者)</th>
                      <th>锁类型 / 模式</th>
                      <th>状态</th>
                      <th>库 / 对象</th>
                      <th>等待耗时</th>
                      <th>等待中 SQL</th>
                      <th>持锁阻塞 SQL</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {locks.map((lk, idx) => (
                      <tr key={lk.id ?? `${lk.waitingPid ?? ''}-${lk.blockingPid ?? ''}-${idx}`}>
                        <td>
                          <div className="db-lock-chain">
                            <Badge tone="warn">{lk.waitingPid || '—'}</Badge>
                            <span>←</span>
                            <Badge tone="error">{lk.blockingPid || '—'}</Badge>
                          </div>
                        </td>
                        <td><code>{lk.lockType}{lk.mode ? ` / ${lk.mode}` : ''}</code></td>
                        <td><Badge tone={lk.status?.toLowerCase().includes('wait') ? 'error' : 'neutral'}>{lk.status || '—'}</Badge></td>
                        <td>{lk.database ? `${lk.database}.` : ''}{lk.objectName || '—'}</td>
                        <td>{lk.waitDurationMs !== undefined ? `${lk.waitDurationMs} ms` : '—'}</td>
                        <td><code className="db-sql-preview">{lk.waitingQuery || '—'}</code></td>
                        <td><code className="db-sql-preview">{lk.blockingQuery || '—'}</code></td>
                        <td>
                          {lk.blockingPid && (capabilities.killQuery || capabilities.killConnection) && (
                            <button
                              type="button"
                              className="db-tb-btn is-danger"
                              disabled={selectedConn?.readOnly}
                              onClick={() => openKillModal({ processId: lk.blockingPid!, user: lk.blockingUser, query: lk.blockingQuery })}
                            >
                              终止阻塞者
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* Subview 4: System Variables + SFTP Config Path Hint */}
        {subView === 'variables' && (
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>系统变量与参数配置（{filteredVariables.length} 项）</strong>
              <form
                className="db-toolbar-group"
                onSubmit={(e) => { e.preventDefault(); void loadVariables(varFilter); }}
              >
                <label className="rd-search db-inline-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    aria-label="筛选系统变量"
                    placeholder="搜索变量名或值…"
                    value={varFilter}
                    onChange={(e) => setVarFilter(e.currentTarget.value)}
                  />
                </label>
                <button type="submit" className="db-tb-btn" disabled={loadingVars}>
                  {loadingVars ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}查询
                </button>
              </form>
            </div>

            {linkedHostId && (
              <div className="db-host-link-banner">
                <Server size={14} aria-hidden="true" />
                <span>
                  {configPathHint
                    ? <>检测到服务端配置文件：<code>{configPathHint}</code></>
                    : <>关联主机 {linkedHost?.name ?? linkedHostId}，可直达 SFTP 编辑数据库配置文件</>}
                </span>
                <button
                  type="button"
                  className="rd-button subtle-accent"
                  onClick={() => onOpenHostFiles(linkedHostId, effectiveConfigPath)}
                >
                  <FileCode2 size={13} aria-hidden="true" />SFTP 编辑远端配置
                </button>
              </div>
            )}

            {filteredVariables.length === 0 ? (
              <p className="db-muted-pad">{loadingVars ? '正在加载系统变量…' : '暂无匹配的系统变量。'}</p>
            ) : (
              <div className="db-p3-table-wrap">
                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>变量名</th>
                      <th>当前值</th>
                      <th>默认值</th>
                      <th>分类 / 单位</th>
                      <th>动态</th>
                      <th>说明</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredVariables.slice(0, 500).map((v) => (
                      <tr key={v.name}>
                        <td><code>{v.name}</code></td>
                        <td><code className="db-sql-preview">{v.value}</code></td>
                        <td><code>{v.defaultValue ?? '—'}</code></td>
                        <td>{[v.category, v.unit].filter(Boolean).join(' · ') || '—'}</td>
                        <td>{v.dynamic === undefined ? '—' : v.dynamic ? <Badge tone="good">动态</Badge> : <Badge tone="neutral">静态</Badge>}</td>
                        <td>{v.description ?? '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </div>

      {/* Kill Process Double Confirmation Modal */}
      {killTarget && (
        <Modal
          title={`终止会话 · PID ${killTarget.processId}`}
          description="终止正在执行的查询或断开客户端连接可能导致未提交事务回滚，请确认操作方式。"
          onDismiss={() => setKillTarget(undefined)}
          busy={killBusy}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">
              <ShieldAlert size={15} aria-hidden="true" />
              <div>
                <strong>目标会话：{killTarget.processId}</strong>
                {killTarget.user && <p>用户：{killTarget.user}{killTarget.host ? ` @ ${killTarget.host}` : ''}</p>}
              </div>
            </Notice>
            {killTarget.query && <pre className="db-ddl-pre">{killTarget.query}</pre>}

            <div className="db-p3-radio-stack" role="radiogroup" aria-label="终止模式">
              <label className="rd-check">
                <input
                  type="radio"
                  name="kill-mode"
                  value="query"
                  checked={killMode === 'query'}
                  disabled={!capabilities.killQuery}
                  onChange={() => setKillMode('query')}
                />
                <span>仅取消当前查询（<code>query</code> · 保留客户端连接）</span>
              </label>
              <label className="rd-check">
                <input
                  type="radio"
                  name="kill-mode"
                  value="connection"
                  checked={killMode === 'connection'}
                  disabled={!capabilities.killConnection}
                  onChange={() => setKillMode('connection')}
                />
                <span>断开整个客户端连接（<code>connection</code> · 强行终止会话）</span>
              </label>
            </div>
            {error && <Notice tone="error">{error}</Notice>}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={killBusy} onClick={() => setKillTarget(undefined)}>取消</button>
            <button type="button" className="rd-button danger" disabled={killBusy} onClick={() => void handleKillConfirm()}>
              {killBusy ? <Spinner /> : <AlertTriangle size={14} aria-hidden="true" />}确认终止
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
