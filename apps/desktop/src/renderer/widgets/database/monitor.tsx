import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, MouseEvent as ReactMouseEvent } from 'react';
import {
  Activity, AlertTriangle, Bell, Check, Clock3, Code2, Copy, Cpu, Download, Edit3,
  FileCode2, GitCompare, ListFilter, Lock, Pause, Play, Plus, RefreshCw, Search,
  Server, ShieldAlert, Sliders, Terminal, Trash2, X, XCircle,
} from 'lucide-react';
import {
  dbMonitorAlertMetrics,
  dbMonitorAlertOperators,
  type Bridge,
  type DbConnection,
  type DbLockInfo,
  type DbMonitorAlertEventData,
  type DbMonitorAlertMetric,
  type DbMonitorAlertOperator,
  type DbMonitorAlertRule,
  type DbMonitorAlertRuleDraft,
  type DbMonitorCapabilities,
  type DbMonitorMetricsEventData,
  type DbMonitorSetVariableResult,
  type DbProcessInfo,
  type DbServerVariable,
  type DbSlowQueryDigest,
  type Host,
} from '@relaydock/protocol';
import { bytesLabel, extractFaultCode, faultText, timeLabel } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  DB_ENV_META,
  formatDurationMs,
  formatUptimeSeconds,
  getEngineMeta,
  suggestConfigPathForEngine,
} from './utils';

const MAX_METRIC_POINTS = 60;
const MAX_COMPARE_CONNECTIONS = 3;
const MAX_ALERT_EVENTS = 50;
const SLOW_QUERY_THRESHOLD_PRESETS = [0, 50, 100, 500, 1000] as const;
const EMPTY_CONNECTIONS: DbConnection[] = [];
const EMPTY_HOSTS: Host[] = [];

const ALERT_METRIC_META: Record<DbMonitorAlertMetric, { label: string; unit: string }> = {
  cpu_pct: { label: 'CPU 使用率', unit: '%' },
  qps: { label: '每秒查询数 (QPS)', unit: '/s' },
  connections_active: { label: '活跃连接数', unit: '' },
  connections_usage_pct: { label: '连接池使用率', unit: '%' },
  buffer_hit_pct: { label: '缓冲池命中率', unit: '%' },
  replication_lag_sec: { label: '主从复制延迟', unit: 's' },
  slow_queries: { label: '慢查询数量', unit: '' },
  lock_waits: { label: '锁等待数量', unit: '' },
  memory_used_mb: { label: '内存占用', unit: 'MiB' },
};

const VARIABLE_SCOPES: ReadonlyArray<{ value: 'global' | 'session' | 'system'; label: string }> = [
  { value: 'global', label: 'GLOBAL（全局运行时生效）' },
  { value: 'session', label: 'SESSION（仅当前会话）' },
  { value: 'system', label: 'SYSTEM（系统级 / PostgreSQL ALTER SYSTEM）' },
];

type MonitorSubView = 'dashboard' | 'processes' | 'locks' | 'variables' | 'slow_queries' | 'alerts';

export interface DbServerMonitorPaneProps {
  api: Bridge;
  connections?: DbConnection[];
  hosts: Host[];
  defaultConnectionId?: string;
  onOpenHostTerminal: (hostId: string) => void;
  onOpenHostFiles: (hostId: string, configPath?: string) => void;
  onOpenSqlInEditor?: (connectionId: string, sql: string) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface SvgSeries {
  label: string;
  color: string;
  values: number[];
}

interface CompareSubEntry {
  intervalMs: number;
  cancelled: boolean;
  sub?: { subscriptionId: string; sessionId: string };
}

interface AlertRuleFormState {
  id?: string;
  name: string;
  scope: 'connection' | 'global';
  metric: DbMonitorAlertMetric;
  operator: DbMonitorAlertOperator;
  threshold: string;
  cooldownSec: string;
  desktopNotify: boolean;
  webhookUrl: string;
  enabled: boolean;
}

function createDefaultAlertRuleForm(): AlertRuleFormState {
  return {
    name: '',
    scope: 'connection',
    metric: 'connections_usage_pct',
    operator: '>=',
    threshold: '80',
    cooldownSec: '300',
    desktopNotify: true,
    webhookUrl: '',
    enabled: true,
  };
}

function formatCacheHitLabel(ratio?: number): string {
  if (ratio === undefined || !Number.isFinite(ratio)) return '—';
  return `${(ratio <= 1 ? ratio * 100 : ratio).toFixed(1)}%`;
}

function formatTooltipNumber(v: number): string {
  if (!Number.isFinite(v)) return '—';
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(1);
}

function stripNotifyControls(text: string, allowLineBreak: boolean): string {
  let out = '';
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x7f || code < 0x20) {
      if (allowLineBreak && (code === 0x09 || code === 0x0a || code === 0x0d)) {
        out += text[i];
      } else {
        out += ' ';
      }
    } else {
      out += text[i];
    }
  }
  return out;
}

export function MonitorSvgChart({
  title,
  unit,
  series,
  fixedMax,
  timestamps,
}: {
  title: string;
  unit?: string;
  series: SvgSeries[];
  fixedMax?: number;
  timestamps?: string[];
}) {
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const width = 360;
  const height = 116;
  const padLeft = 40;
  const padRight = 10;
  const padTop = 10;
  const padBottom = 18;
  const innerW = width - padLeft - padRight;
  const innerH = height - padTop - padBottom;

  const pointCount = Math.max(0, ...series.map((s) => s.values.length));
  const activeIdx = hoveredIdx !== null && pointCount > 0
    ? Math.max(0, Math.min(pointCount - 1, hoveredIdx))
    : null;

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

  function handleMouseMove(e: ReactMouseEvent<SVGSVGElement>) {
    if (pointCount === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const svgX = rect.width > 0
      ? ((e.clientX - rect.left) / rect.width) * width
      : e.clientX;
    const ratio = innerW > 0 ? Math.max(0, Math.min(1, (svgX - padLeft) / innerW)) : 0;
    const nextIdx = pointCount === 1 ? 0 : Math.round(ratio * (pointCount - 1));
    setHoveredIdx(nextIdx);
  }

  const hoverRatio = activeIdx === null
    ? 0
    : pointCount === 1
      ? 1
      : activeIdx / (pointCount - 1);
  const hoverSvgX = padLeft + hoverRatio * innerW;
  const hoverTimestamp = activeIdx !== null ? timestamps?.[activeIdx] : undefined;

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
      <div className="db-monitor-svg-wrap" style={{ position: 'relative' }}>
        <svg
          className="db-monitor-svg"
          viewBox={`0 0 ${width} ${height}`}
          role="img"
          aria-label={`${title}实时折线趋势图`}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoveredIdx(null)}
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

          {/* Hover vertical guideline */}
          {activeIdx !== null && (
            <line
              x1={hoverSvgX}
              y1={padTop}
              x2={hoverSvgX}
              y2={padTop + innerH}
              stroke="var(--muted)"
              strokeWidth="1"
              strokeDasharray="2 2"
            />
          )}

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
            const activePoint = activeIdx !== null && activeIdx < pts.length ? pts[activeIdx] : null;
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
                {activePoint && (
                  <circle
                    cx={activePoint.x}
                    cy={activePoint.y}
                    r="4.2"
                    fill={s.color}
                    stroke="var(--surface, #fff)"
                    strokeWidth="1.5"
                  />
                )}
              </g>
            );
          })}

          <text x={width - padRight} y={height - 3} textAnchor="end" fill="var(--quiet)" fontSize="9">
            近 {MAX_METRIC_POINTS} 次采样
          </text>
        </svg>

        {activeIdx !== null && (
          <div
            className="db-mon-tooltip"
            role="tooltip"
            data-timestamp={hoverTimestamp ?? ''}
            style={{
              position: 'absolute',
              top: '6px',
              left: hoverRatio > 0.62 ? undefined : `${Math.min(88, Math.max(4, (hoverSvgX / width) * 100))}%`,
              right: hoverRatio > 0.62 ? `${Math.min(88, Math.max(4, ((width - hoverSvgX) / width) * 100))}%` : undefined,
              pointerEvents: 'none',
              zIndex: 10,
              padding: '6px 8px',
              borderRadius: '6px',
              border: '1px solid var(--line, #475569)',
              background: 'var(--chrome, #1e293b)',
              color: 'var(--text, #f8fafc)',
              fontSize: '0.72rem',
              lineHeight: 1.45,
              boxShadow: '0 4px 12px rgba(0, 0, 0, 0.22)',
              whiteSpace: 'nowrap',
            }}
          >
            <div style={{ fontFamily: 'var(--mono)', color: 'var(--muted)', marginBottom: '3px' }}>
              {hoverTimestamp ? timeLabel(hoverTimestamp) : `采样 #${activeIdx + 1}`}
            </div>
            {series.map((s) => {
              const val = activeIdx < s.values.length ? s.values[activeIdx] : undefined;
              return (
                <div key={s.label} style={{ display: 'flex', alignItems: 'center', gap: '6px' }}>
                  <span className="db-monitor-legend-dot" style={{ background: s.color }} />
                  <span>{s.label}:</span>
                  <strong style={{ fontFamily: 'var(--mono)' }}>
                    {val !== undefined ? `${formatTooltipNumber(val)}${unit ?? ''}` : '—'}
                  </strong>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export const Sparkline = MonitorSvgChart;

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
  connections = EMPTY_CONNECTIONS,
  hosts = EMPTY_HOSTS,
  defaultConnectionId,
  onOpenHostTerminal,
  onOpenHostFiles,
  onOpenSqlInEditor,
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

  // Multi-instance side-by-side comparison state (max 3 additional instances)
  const [compareIds, setCompareIds] = useState<string[]>([]);
  const [compareMetrics, setCompareMetrics] = useState<Record<string, DbMonitorMetricsEventData>>({});
  const [compareErrors, setCompareErrors] = useState<Record<string, string>>({});
  const compareSubsRef = useRef<Map<string, CompareSubEntry>>(new Map());

  // Threshold alert rules & realtime triggered alert history
  const [alertRules, setAlertRules] = useState<DbMonitorAlertRule[]>([]);
  const alertRulesRef = useRef<DbMonitorAlertRule[]>([]);
  const [loadingAlertRules, setLoadingAlertRules] = useState(false);
  const [alertRuleForm, setAlertRuleForm] = useState<AlertRuleFormState>(createDefaultAlertRuleForm);
  const [savingAlertRule, setSavingAlertRule] = useState(false);
  const [deletingRuleId, setDeletingRuleId] = useState<string | null>(null);
  const [alertEvents, setAlertEvents] = useState<DbMonitorAlertEventData[]>([]);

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

  // Variables, SFTP configPathHint & Dynamic Server Variable Tuning
  const [variables, setVariables] = useState<DbServerVariable[]>([]);
  const [varFilter, setVarFilter] = useState('');
  const [configPathHint, setConfigPathHint] = useState<string>();
  const [loadingVars, setLoadingVars] = useState(false);
  const [tuneTarget, setTuneTarget] = useState<DbServerVariable>();
  const [tuneValue, setTuneValue] = useState('');
  const [tuneScope, setTuneScope] = useState<'global' | 'session' | 'system'>('global');
  const [tunePersist, setTunePersist] = useState(false);
  const [tuneConfirmed, setTuneConfirmed] = useState(false);
  const [tuneBusy, setTuneBusy] = useState(false);
  const [lastTuneResult, setLastTuneResult] = useState<DbMonitorSetVariableResult>();

  // Slow Queries Digest
  const [slowQueries, setSlowQueries] = useState<DbSlowQueryDigest[]>([]);
  const [slowQuerySource, setSlowQuerySource] = useState('');
  const [slowQueryCollectedAt, setSlowQueryCollectedAt] = useState('');
  const [minDurationMs, setMinDurationMs] = useState<number>(0);
  const [slowQueryFilter, setSlowQueryFilter] = useState('');
  const [selectedSlowQuery, setSelectedSlowQuery] = useState<DbSlowQueryDigest>();
  const [loadingSlowQueries, setLoadingSlowQueries] = useState(false);
  const [copiedSlowSql, setCopiedSlowSql] = useState(false);

  // Snapshot export
  const [exportingSnapshot, setExportingSnapshot] = useState(false);

  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = connections.find((c) => c.id === connectionId);
  const otherConnections = useMemo(
    () => connections.filter((c) => c.id !== connectionId),
    [connections, connectionId],
  );
  const linkedHostId = selectedConn?.sshHostId || selectedConn?.sourceHostId;
  const linkedHost = linkedHostId ? hosts.find((h) => h.id === linkedHostId) : undefined;
  const effectiveConfigPath = configPathHint || (selectedConn ? suggestConfigPathForEngine(selectedConn.engine, linkedHost?.os) : undefined);

  useEffect(() => {
    alertRulesRef.current = alertRules;
  }, [alertRules]);

  // Keep selected connection valid when connections prop changes
  useEffect(() => {
    if (connectionId && connections.some((c) => c.id === connectionId)) return;
    if (defaultConnectionId && connections.some((c) => c.id === defaultConnectionId)) {
      setConnectionId(defaultConnectionId);
      return;
    }
    setConnectionId(connections[0]?.id ?? '');
  }, [connectionId, connections, defaultConnectionId]);

  // Keep compareIds valid (never duplicate primary connection or non-existent connections)
  useEffect(() => {
    setCompareIds((prev) => {
      const next = prev.filter((id) => id !== connectionId && connections.some((c) => c.id === id));
      return next.length === prev.length ? prev : next;
    });
  }, [connectionId, connections]);

  // Subscribe to realtime metrics & alert events
  useEffect(() => {
    const off = api.subscribe((event) => {
      if (event.topic === 'db.monitor.metrics' && event.data && typeof event.data === 'object') {
        const sample = event.data as DbMonitorMetricsEventData;
        const current = activeSubRef.current;
        const matchesPrimary = current
          ? sample.subscriptionId === current.subscriptionId
          : sample.connectionId === connectionId;
        if (matchesPrimary) {
          setMetricsHistory((prev) => (
            prev.length >= MAX_METRIC_POINTS
              ? [...prev.slice(prev.length - (MAX_METRIC_POINTS - 1)), sample]
              : [...prev, sample]
          ));
        }
        for (const [cmpConnId, entry] of compareSubsRef.current.entries()) {
          if (entry.cancelled) continue;
          const matchesCompare = entry.sub
            ? sample.subscriptionId === entry.sub.subscriptionId
            : sample.connectionId === cmpConnId;
          if (matchesCompare) {
            setCompareMetrics((prev) => ({ ...prev, [cmpConnId]: sample }));
          }
        }
        return;
      }

      if (event.topic === 'db.monitor.alert' && event.data && typeof event.data === 'object') {
        const alert = event.data as DbMonitorAlertEventData;
        setAlertEvents((prev) => [alert, ...prev].slice(0, MAX_ALERT_EVENTS));
        const targetConn = connections.find((c) => c.id === alert.connectionId);
        onLog?.(
          'warn',
          targetConn?.name ?? '服务器监控',
          `[监控告警] ${alert.ruleName}：${alert.message}`,
        );
        const matchedRule = alertRulesRef.current.find((r) => r.id === alert.ruleId);
        if (matchedRule?.desktopNotify) {
          const title = (stripNotifyControls(`监控告警：${alert.ruleName}`, false).trim() || '监控告警').slice(0, 200);
          const metricMeta = ALERT_METRIC_META[alert.metric];
          const fallbackBody = `${metricMeta?.label ?? alert.metric}: ${alert.value}${metricMeta?.unit ?? ''} ${alert.operator} ${alert.threshold}${metricMeta?.unit ?? ''}`;
          const body = stripNotifyControls(alert.message || fallbackBody, true).trim().slice(0, 1000);
          void api.call('notify.show', { title, body }).catch(() => { /* Desktop notification is best-effort */ });
        }
      }
    });
    return off;
  }, [api, connectionId, connections, onLog]);

  // Manage primary subscribe / unsubscribe lifecycle on connectionId / intervalMs change or unmount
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

  // Manage parallel comparison subscriptions (subscribe on add, unsubscribe on remove or interval change)
  useEffect(() => {
    const desired = intervalMs > 0 ? new Set(compareIds) : new Set<string>();

    for (const [cmpConnId, entry] of Array.from(compareSubsRef.current.entries())) {
      if (!desired.has(cmpConnId) || entry.intervalMs !== intervalMs) {
        entry.cancelled = true;
        compareSubsRef.current.delete(cmpConnId);
        if (entry.sub) {
          void api.call('db.monitor.unsubscribe', {
            subscriptionId: entry.sub.subscriptionId,
            sessionId: entry.sub.sessionId,
          }).catch(() => {});
        }
        if (!desired.has(cmpConnId)) {
          setCompareMetrics((prev) => {
            if (!(cmpConnId in prev)) return prev;
            const next = { ...prev };
            delete next[cmpConnId];
            return next;
          });
          setCompareErrors((prev) => {
            if (!(cmpConnId in prev)) return prev;
            const next = { ...prev };
            delete next[cmpConnId];
            return next;
          });
        }
      }
    }

    for (const cmpConnId of desired) {
      if (compareSubsRef.current.has(cmpConnId)) continue;
      const entry: CompareSubEntry = { intervalMs, cancelled: false };
      compareSubsRef.current.set(cmpConnId, entry);
      setCompareErrors((prev) => {
        if (!(cmpConnId in prev)) return prev;
        const next = { ...prev };
        delete next[cmpConnId];
        return next;
      });
      api.call('db.monitor.subscribe', { connectionId: cmpConnId, intervalMs })
        .then((res) => {
          if (entry.cancelled) {
            void api.call('db.monitor.unsubscribe', {
              subscriptionId: res.subscriptionId,
              sessionId: res.sessionId,
            }).catch(() => {});
            return;
          }
          entry.sub = { subscriptionId: res.subscriptionId, sessionId: res.sessionId };
        })
        .catch((cause) => {
          if (entry.cancelled) return;
          setCompareErrors((prev) => ({ ...prev, [cmpConnId]: faultText(cause) }));
        });
    }
  }, [api, compareIds, intervalMs]);

  // Unmount cleanup for all active comparison subscriptions
  useEffect(() => () => {
    for (const entry of compareSubsRef.current.values()) {
      entry.cancelled = true;
      if (entry.sub) {
        void api.call('db.monitor.unsubscribe', {
          subscriptionId: entry.sub.subscriptionId,
          sessionId: entry.sub.sessionId,
        }).catch(() => {});
      }
    }
    compareSubsRef.current.clear();
  }, [api]);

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

  const loadSlowQueries = useCallback(async (overrideMinMs?: number) => {
    if (!connectionId) return;
    setLoadingSlowQueries(true);
    setError('');
    try {
      const effectiveMinMs = Math.max(0, Math.round(overrideMinMs ?? minDurationMs));
      const res = await api.call('db.monitor.slowQueries', {
        connectionId,
        limit: 50,
        minDurationMs: effectiveMinMs,
      });
      setSlowQueries(res.items ?? []);
      setSlowQuerySource(res.source ?? '');
      setSlowQueryCollectedAt(res.collectedAt ?? '');
    } catch (cause) {
      if (extractFaultCode(cause) !== 'DB_MONITOR_UNSUPPORTED') {
        setError(faultText(cause));
      }
    } finally {
      setLoadingSlowQueries(false);
    }
  }, [api, connectionId, minDurationMs]);

  const loadAlertRules = useCallback(async () => {
    if (!connectionId) return;
    setLoadingAlertRules(true);
    setError('');
    try {
      const res = await api.call('db.monitor.alertRule.list', { connectionId });
      const next = Array.isArray(res) ? res : [];
      alertRulesRef.current = next;
      setAlertRules(next);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoadingAlertRules(false);
    }
  }, [api, connectionId]);

  // Reset per-connection buffers & hydrate variables (configPathHint) and alert rules (desktopNotify) on connection switch
  useEffect(() => {
    let cancelled = false;
    setMetricsHistory([]);
    setProcesses([]);
    setLocks([]);
    setVariables([]);
    setSlowQueries([]);
    setSlowQuerySource('');
    setSlowQueryCollectedAt('');
    setSelectedProcess(undefined);
    setSelectedSlowQuery(undefined);
    setConfigPathHint(undefined);
    setTuneTarget(undefined);
    setLastTuneResult(undefined);
    alertRulesRef.current = [];
    setAlertRules([]);
    if (connectionId) {
      void loadVariables('');
      void api.call('db.monitor.alertRule.list', { connectionId })
        .then((res) => {
          if (cancelled) return;
          const next = Array.isArray(res) ? res : [];
          alertRulesRef.current = next;
          setAlertRules(next);
        })
        .catch(() => { /* Silent prefetch for realtime desktopNotify lookup */ });
    }
    return () => { cancelled = true; };
  }, [api, connectionId, loadVariables]);

  // Fetch active subview data when switching tabs
  useEffect(() => {
    if (!connectionId) return;
    if (subView === 'processes') void loadProcesses();
    else if (subView === 'locks') void loadLocks();
    else if (subView === 'variables') void loadVariables(varFilter);
    else if (subView === 'slow_queries') void loadSlowQueries();
    else if (subView === 'alerts') void loadAlertRules();
  }, [connectionId, loadAlertRules, loadLocks, loadProcesses, loadSlowQueries, loadVariables, subView]);

  function toggleCompareConnection(id: string) {
    setCompareIds((prev) => {
      if (prev.includes(id)) return prev.filter((item) => item !== id);
      if (prev.length >= MAX_COMPARE_CONNECTIONS) return prev;
      return [...prev, id];
    });
  }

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

  function openTuneModal(v: DbServerVariable) {
    if (selectedConn?.readOnly) return;
    setTuneTarget(v);
    setTuneValue(v.value);
    setTuneScope('global');
    setTunePersist(false);
    setTuneConfirmed(false);
    setError('');
  }

  async function handleTuneConfirm() {
    if (!tuneTarget || !connectionId || tuneBusy) return;
    if (selectedConn?.readOnly) {
      setError('当前连接处于只读模式，禁止动态调参。');
      return;
    }
    const nextVal = tuneValue.trim();
    if (!nextVal) {
      setError('请填写新的参数值。');
      return;
    }
    if (!tuneConfirmed) {
      setError('请先勾选确认动态修改服务器参数。');
      return;
    }
    setTuneBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.call('db.monitor.setVariable', {
        connectionId,
        name: tuneTarget.name,
        value: nextVal,
        scope: tuneScope,
        persist: tunePersist,
        confirmed: true,
      });
      const prevVal = res.previousValue ?? tuneTarget.value;
      const mergedResult: DbMonitorSetVariableResult = {
        ...res,
        previousValue: prevVal,
      };
      setLastTuneResult(mergedResult);
      setVariables((prev) =>
        prev.map((item) => (item.name === res.name ? { ...item, value: res.newValue } : item)),
      );
      setTuneTarget(undefined);
      setNotice(`已动态调整参数 ${res.name}：${prevVal} → ${res.newValue}。`);
      onLog?.('warn', selectedConn?.name ?? '服务器监控', `动态调参 ${res.name}: ${prevVal} -> ${res.newValue} (${res.executedSql})`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setTuneBusy(false);
    }
  }

  async function handleSaveAlertRule(e: FormEvent) {
    e.preventDefault();
    if (savingAlertRule) return;
    const trimmedName = alertRuleForm.name.trim();
    if (!trimmedName) {
      setError('请填写告警规则名称。');
      return;
    }
    const thresholdVal = Number(alertRuleForm.threshold);
    if (!Number.isFinite(thresholdVal)) {
      setError('请填写有效的告警数值阈值。');
      return;
    }
    const cooldownRaw = alertRuleForm.cooldownSec.trim() === '' ? 300 : Number(alertRuleForm.cooldownSec);
    if (!Number.isFinite(cooldownRaw) || cooldownRaw < 0 || cooldownRaw > 86400) {
      setError('冷却秒数必须为 0 到 86400 之间的数字。');
      return;
    }
    const trimmedWebhook = alertRuleForm.webhookUrl.trim();
    if (trimmedWebhook) {
      let validWebhook = false;
      try {
        const parsed = new URL(trimmedWebhook);
        validWebhook =
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          parsed.hostname !== '' &&
          parsed.password === '';
      } catch {
        validWebhook = false;
      }
      if (!validWebhook || /\s/.test(trimmedWebhook)) {
        setError('Webhook 地址仅支持 http:// 或 https:// 协议，且不可包含内嵌密码或空白字符。');
        return;
      }
    }

    const draft: DbMonitorAlertRuleDraft = {
      ...(alertRuleForm.id ? { id: alertRuleForm.id } : {}),
      name: trimmedName,
      ...(alertRuleForm.scope === 'connection' && connectionId ? { connectionId } : {}),
      metric: alertRuleForm.metric,
      operator: alertRuleForm.operator,
      threshold: thresholdVal,
      enabled: alertRuleForm.enabled,
      cooldownSec: Math.round(cooldownRaw),
      desktopNotify: alertRuleForm.desktopNotify,
      ...(trimmedWebhook ? { webhookUrl: trimmedWebhook } : {}),
    };

    setSavingAlertRule(true);
    setError('');
    setNotice('');
    try {
      const saved = await api.call('db.monitor.alertRule.save', draft);
      setAlertRules((prev) => {
        const exists = prev.some((r) => r.id === saved.id);
        return exists ? prev.map((r) => (r.id === saved.id ? saved : r)) : [saved, ...prev];
      });
      setAlertRuleForm(createDefaultAlertRuleForm());
      setNotice(`已保存告警规则「${saved.name}」。`);
      onLog?.('success', selectedConn?.name ?? '服务器监控', `保存告警规则：${saved.name}`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSavingAlertRule(false);
    }
  }

  function handleEditAlertRule(rule: DbMonitorAlertRule) {
    setAlertRuleForm({
      id: rule.id,
      name: rule.name,
      scope: rule.connectionId ? 'connection' : 'global',
      metric: rule.metric,
      operator: rule.operator,
      threshold: String(rule.threshold),
      cooldownSec: String(rule.cooldownSec ?? 300),
      desktopNotify: rule.desktopNotify !== false,
      webhookUrl: rule.webhookUrl ?? '',
      enabled: rule.enabled,
    });
    setError('');
  }

  async function handleToggleAlertRuleEnabled(rule: DbMonitorAlertRule) {
    setError('');
    const draft: DbMonitorAlertRuleDraft = {
      id: rule.id,
      name: rule.name,
      ...(rule.connectionId ? { connectionId: rule.connectionId } : {}),
      metric: rule.metric,
      operator: rule.operator,
      threshold: rule.threshold,
      enabled: !rule.enabled,
      ...(rule.cooldownSec !== undefined ? { cooldownSec: rule.cooldownSec } : {}),
      ...(rule.desktopNotify !== undefined ? { desktopNotify: rule.desktopNotify } : {}),
      ...(rule.webhookUrl ? { webhookUrl: rule.webhookUrl } : {}),
    };
    try {
      const saved = await api.call('db.monitor.alertRule.save', draft);
      setAlertRules((prev) => prev.map((r) => (r.id === saved.id ? saved : r)));
      setNotice(`已${saved.enabled ? '启用' : '停用'}告警规则「${saved.name}」。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleDeleteAlertRule(rule: DbMonitorAlertRule) {
    if (deletingRuleId) return;
    setDeletingRuleId(rule.id);
    setError('');
    setNotice('');
    try {
      await api.call('db.monitor.alertRule.delete', { id: rule.id });
      setAlertRules((prev) => prev.filter((r) => r.id !== rule.id));
      if (alertRuleForm.id === rule.id) {
        setAlertRuleForm(createDefaultAlertRuleForm());
      }
      setNotice(`已删除告警规则「${rule.name}」。`);
      onLog?.('info', selectedConn?.name ?? '服务器监控', `删除告警规则：${rule.name}`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setDeletingRuleId(null);
    }
  }

  const latestMetric = metricsHistory.length > 0 ? metricsHistory[metricsHistory.length - 1] : undefined;
  const metricTimestamps = useMemo(() => metricsHistory.map((m) => m.collectedAt), [metricsHistory]);

  async function handleExportSnapshot() {
    if (!selectedConn || exportingSnapshot) return;
    setExportingSnapshot(true);
    setError('');
    setNotice('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'export',
        defaultName: 'monitor-snapshot.json',
      });
      if (!picked) return;
      const snapshot = {
        exportedAt: new Date().toISOString(),
        connection: {
          id: selectedConn.id,
          name: selectedConn.name,
          engine: selectedConn.engine,
          envTag: selectedConn.envTag,
          host: selectedConn.host,
          port: selectedConn.port,
          databaseName: selectedConn.databaseName,
          readOnly: selectedConn.readOnly,
        },
        latestMetric: latestMetric ?? null,
        metricsHistory,
        compareInstances: compareIds.map((id) => {
          const c = connections.find((item) => item.id === id);
          return {
            connectionId: id,
            name: c?.name ?? id,
            engine: c?.engine,
            latestMetric: compareMetrics[id] ?? null,
          };
        }),
        processes,
        locks,
        slowQueries: {
          source: slowQuerySource || undefined,
          collectedAt: slowQueryCollectedAt || undefined,
          minDurationMs,
          items: slowQueries,
        },
        variables: variables.map((v) => ({
          name: v.name,
          value: v.value,
          defaultValue: v.defaultValue,
          category: v.category,
          unit: v.unit,
          dynamic: v.dynamic,
          description: v.description,
        })),
        alertRules: alertRules.map((r) => ({
          id: r.id,
          name: r.name,
          connectionId: r.connectionId,
          metric: r.metric,
          operator: r.operator,
          threshold: r.threshold,
          enabled: r.enabled,
          cooldownSec: r.cooldownSec,
          desktopNotify: r.desktopNotify,
        })),
        recentAlerts: alertEvents,
      };
      await api.call('dialog.export', {
        token: picked.token,
        text: JSON.stringify(snapshot, null, 2),
      });
      setNotice(`已导出监控快照至 ${picked.name || 'monitor-snapshot.json'}（零凭据）。`);
      onLog?.('success', selectedConn.name, `导出监控快照：${picked.name || 'monitor-snapshot.json'}`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setExportingSnapshot(false);
    }
  }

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

  const filteredSlowQueries = useMemo(() => {
    const needle = slowQueryFilter.trim().toLowerCase();
    if (!needle) return slowQueries;
    return slowQueries.filter((item) =>
      `${item.digestSql} ${item.sampleSql ?? ''} ${item.schema ?? ''}`.toLowerCase().includes(needle),
    );
  }, [slowQueryFilter, slowQueries]);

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
            disabled={exportingSnapshot || !selectedConn}
            onClick={() => void handleExportSnapshot()}
          >
            {exportingSnapshot ? <Spinner /> : <Download size={13} aria-hidden="true" />}导出监控快照
          </button>
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => {
              if (subView === 'processes') void loadProcesses();
              else if (subView === 'locks') void loadLocks();
              else if (subView === 'variables') void loadVariables(varFilter);
              else if (subView === 'slow_queries') void loadSlowQueries();
              else if (subView === 'alerts') void loadAlertRules();
              else void loadVariables('');
            }}
          >
            <RefreshCw size={13} aria-hidden="true" />刷新
          </button>
        </div>
      </div>

      {/* 6 Subview Tabs */}
      <div className="db-designer-subtabs" role="tablist" aria-label="服务器监控视图">
        {([
          ['dashboard', '实时仪表盘', Cpu],
          ['processes', `活跃会话 (${processes.length})`, ListFilter],
          ['locks', `锁与阻塞链 (${locks.length})`, Lock],
          ['variables', `系统变量 (${variables.length})`, Sliders],
          ['slow_queries', `慢查询分析 (${slowQueries.length})`, Clock3],
          ['alerts', `告警规则 (${alertRules.length})`, Bell],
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

        {/* Realtime Triggered Alert History Banner */}
        {alertEvents.length > 0 && (
          <section
            className="db-p3-card"
            aria-label="实时告警通知横幅"
            style={{
              borderColor: 'var(--danger, #dc2626)',
              borderInlineStart: '3px solid var(--danger, #dc2626)',
            }}
          >
            <div className="db-p3-card-head">
              <div className="db-toolbar-group">
                <Bell size={14} aria-hidden="true" />
                <strong>监控告警触发（共 {alertEvents.length} 条）</strong>
                <Badge tone="error">实时告警</Badge>
              </div>
              <div className="db-toolbar-group">
                {subView !== 'alerts' && (
                  <button type="button" className="db-tb-btn" onClick={() => setSubView('alerts')}>
                    查看告警规则
                  </button>
                )}
                <button type="button" className="db-tb-btn" onClick={() => setAlertEvents([])}>
                  <X size={12} aria-hidden="true" />清空记录
                </button>
              </div>
            </div>
            <div style={{ display: 'grid', gap: '4px' }}>
              {alertEvents.slice(0, 3).map((ev, idx) => {
                const evConn = connections.find((c) => c.id === ev.connectionId);
                const metricMeta = ALERT_METRIC_META[ev.metric];
                return (
                  <div
                    key={`${ev.ruleId}-${ev.triggeredAt}-${idx}`}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      flexWrap: 'wrap',
                      gap: '6px',
                      padding: '5px 8px',
                      borderRadius: '6px',
                      background: 'var(--field)',
                      fontSize: '0.76rem',
                    }}
                  >
                    <div className="db-toolbar-group">
                      <Badge tone="error">{ev.ruleName}</Badge>
                      <span>{evConn?.name ?? ev.connectionId}</span>
                      <code>
                        {metricMeta?.label ?? ev.metric}: {ev.value}{metricMeta?.unit ?? ''} {ev.operator} {ev.threshold}{metricMeta?.unit ?? ''}
                      </code>
                      <span>{ev.message}</span>
                    </div>
                    <span className="db-muted-chip">{timeLabel(ev.triggeredAt)}</span>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Subview 1: Real-Time Dashboard */}
        {subView === 'dashboard' && (
          <>
            {/* Multi-Instance Side-by-Side Comparison Selector */}
            {otherConnections.length > 0 && (
              <section className="db-p3-card" aria-label="同屏对比实例选择栏">
                <div className="db-p3-card-head">
                  <div className="db-toolbar-group">
                    <GitCompare size={14} aria-hidden="true" />
                    <strong>同屏对比其他实例</strong>
                    <span className="db-muted-chip">
                      已选 {compareIds.length} / {MAX_COMPARE_CONNECTIONS} 个对比连接
                    </span>
                  </div>
                  {compareIds.length > 0 && (
                    <button type="button" className="db-tb-btn" onClick={() => setCompareIds([])}>
                      清空对比
                    </button>
                  )}
                </div>
                <div className="db-p3-table-chips">
                  {otherConnections.map((conn) => {
                    const checked = compareIds.includes(conn.id);
                    const disabled = !checked && compareIds.length >= MAX_COMPARE_CONNECTIONS;
                    return (
                      <label
                        key={conn.id}
                        className={`db-p3-chip${checked ? ' is-selected' : ''}`}
                        style={{ opacity: disabled ? 0.55 : 1 }}
                      >
                        <input
                          type="checkbox"
                          aria-label={`对比实例 ${conn.name}`}
                          checked={checked}
                          disabled={disabled}
                          onChange={() => toggleCompareConnection(conn.id)}
                        />
                        <span>{conn.name} ({getEngineMeta(conn.engine).shortLabel})</span>
                      </label>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Multi-Instance Side-by-Side Comparison Cards */}
            {compareIds.length > 0 && (
              <div
                className="db-mon-compare-grid"
                aria-label="多实例同屏监控对比网格"
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                  gap: '10px',
                }}
              >
                {[
                  ...(selectedConn ? [{ conn: selectedConn, isPrimary: true, sample: latestMetric as DbMonitorMetricsEventData | undefined, err: error as string | undefined }] : []),
                  ...compareIds.flatMap((id) => {
                    const conn = connections.find((c) => c.id === id);
                    if (!conn) return [];
                    return [{
                      conn,
                      isPrimary: false,
                      sample: compareMetrics[id] as DbMonitorMetricsEventData | undefined,
                      err: compareErrors[id] as string | undefined,
                    }];
                  }),
                ].map(({ conn, isPrimary, sample, err }) => {
                  const lag = sample?.replicationLagSec;
                  const hasLag = typeof lag === 'number' && Number.isFinite(lag);
                  return (
                    <section
                      key={conn.id}
                      className="db-p3-card"
                      data-compare-conn={conn.id}
                      style={{
                        borderColor: isPrimary ? 'var(--accent-line, var(--accent))' : undefined,
                      }}
                    >
                      <div className="db-p3-card-head">
                        <div className="db-toolbar-group">
                          <strong>{conn.name}</strong>
                          <Badge tone={isPrimary ? 'info' : 'neutral'}>{isPrimary ? '主实例' : '对比实例'}</Badge>
                          <Badge tone={DB_ENV_META[conn.envTag].badgeTone}>{DB_ENV_META[conn.envTag].label}</Badge>
                        </div>
                        {!isPrimary && (
                          <button
                            type="button"
                            className="db-icon-btn"
                            aria-label={`移除对比 ${conn.name}`}
                            title="取消对比并退订"
                            onClick={() => toggleCompareConnection(conn.id)}
                          >
                            <X size={12} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      {err && !isPrimary ? (
                        <Notice tone="error">{err}</Notice>
                      ) : (
                        <div
                          style={{
                            display: 'grid',
                            gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
                            gap: '6px',
                            fontSize: '0.76rem',
                          }}
                        >
                          <div className="db-monitor-kpi">
                            <span>实时 QPS</span>
                            <strong>{sample?.qps !== undefined ? sample.qps.toFixed(1) : '—'}</strong>
                          </div>
                          <div className="db-monitor-kpi">
                            <span>活跃连接</span>
                            <strong>
                              {sample ? sample.connectionsActive : '—'}
                              {sample?.connectionsMax !== undefined && <small> / {sample.connectionsMax}</small>}
                            </strong>
                          </div>
                          <div className="db-monitor-kpi">
                            <span>缓冲池命中率</span>
                            <strong>{formatCacheHitLabel(sample?.cacheHitRatio)}</strong>
                          </div>
                          <div className="db-monitor-kpi">
                            <span>复制延迟</span>
                            <strong>{hasLag ? `${lag} s` : '—'}</strong>
                          </div>
                          <div className="db-monitor-kpi" style={{ gridColumn: '1 / -1' }}>
                            <span>内存占用</span>
                            <strong>
                              {sample?.memoryUsedBytes !== undefined ? bytesLabel(sample.memoryUsedBytes) : '—'}
                              {sample?.memoryMaxBytes !== undefined && <small> / {bytesLabel(sample.memoryMaxBytes)}</small>}
                            </strong>
                          </div>
                        </div>
                      )}
                    </section>
                  );
                })}
              </div>
            )}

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
                <strong>{formatCacheHitLabel(latestMetric?.cacheHitRatio)}</strong>
              </div>
              <div className="db-monitor-kpi">
                <span>内存占用</span>
                <strong>
                  {latestMetric?.memoryUsedBytes !== undefined ? bytesLabel(latestMetric.memoryUsedBytes) : '—'}
                  {latestMetric?.memoryMaxBytes !== undefined && <small> / {bytesLabel(latestMetric.memoryMaxBytes)}</small>}
                </strong>
              </div>
              <div
                className="db-monitor-kpi is-clickable"
                role="button"
                tabIndex={0}
                title="点击查看慢查询分析"
                onClick={() => setSubView('slow_queries')}
                onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSubView('slow_queries'); } }}
              >
                <span>慢查询</span>
                <strong>{latestMetric?.slowQueries !== undefined ? latestMetric.slowQueries : '—'}</strong>
              </div>
              <div className="db-monitor-kpi">
                <span>运行时长</span>
                <strong>{formatUptimeSeconds(latestMetric?.uptimeSec)}</strong>
              </div>
              {(() => {
                const lag = latestMetric?.replicationLagSec;
                const hasLag = typeof lag === 'number' && Number.isFinite(lag);
                const lagClass = !hasLag
                  ? ''
                  : lag >= 30
                    ? ' is-danger'
                    : lag >= 5
                      ? ' is-warn'
                      : ' is-good';
                return (
                  <div className={`db-monitor-kpi${lagClass}`} data-testid="monitor-replication-lag-kpi">
                    <span className="db-monitor-kpi-label-row">
                      <span>复制延迟</span>
                      {hasLag && (
                        <Badge tone={lag >= 30 ? 'error' : lag >= 5 ? 'warn' : 'good'}>
                          {lag >= 30 ? '严重延迟' : lag >= 5 ? '延迟告警' : '同步正常'}
                        </Badge>
                      )}
                    </span>
                    <strong>{hasLag ? `${lag} s` : '—'}</strong>
                  </div>
                );
              })()}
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
                timestamps={metricTimestamps}
                series={[
                  { label: 'QPS', color: 'var(--accent)', values: metricsHistory.map((m) => m.qps ?? 0) },
                  { label: 'TPS', color: 'var(--good)', values: metricsHistory.map((m) => m.tps ?? 0) },
                ]}
              />
              <MonitorSvgChart
                title="活跃连接趋势"
                timestamps={metricTimestamps}
                series={[
                  { label: '活跃连接', color: 'var(--warn)', values: metricsHistory.map((m) => m.connectionsActive) },
                ]}
              />
              <MonitorSvgChart
                title="缓存命中率趋势"
                unit="%"
                fixedMax={100}
                timestamps={metricTimestamps}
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
                timestamps={metricTimestamps}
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

        {/* Subview 4: System Variables + Dynamic Variable Tuning + SFTP Config Path Hint */}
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

            {lastTuneResult && (
              <div className="db-p3-subblock" aria-label="最近动态调参执行结果">
                <div className="db-p3-card-head">
                  <div className="db-toolbar-group">
                    <Badge tone="good">调参已生效</Badge>
                    <strong><code>{lastTuneResult.name}</code></strong>
                    <span>
                      <code>{lastTuneResult.previousValue ?? '—'}</code> → <code>{lastTuneResult.newValue}</code>
                    </span>
                  </div>
                  <button type="button" className="db-tb-btn" onClick={() => setLastTuneResult(undefined)}>
                    <X size={12} aria-hidden="true" />关闭
                  </button>
                </div>
                <pre className="db-ddl-pre">{lastTuneResult.executedSql}</pre>
                {(lastTuneResult.warnings ?? []).length > 0 && (
                  <Notice tone="warn">{(lastTuneResult.warnings ?? []).join('；')}</Notice>
                )}
              </div>
            )}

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
                      <th>操作</th>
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
                        <td>
                          <button
                            type="button"
                            className="db-tb-btn"
                            aria-label={`动态调参 ${v.name}`}
                            title={selectedConn?.readOnly ? '只读连接禁止动态调参' : `动态调整 ${v.name}`}
                            disabled={selectedConn?.readOnly}
                            onClick={() => openTuneModal(v)}
                          >
                            <Sliders size={12} aria-hidden="true" />动态调参
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {/* Subview 5: Slow Queries Digest */}
        {subView === 'slow_queries' && (
          <section className="db-p3-card" aria-label="慢查询分析面板">
            <div className="db-p3-card-head db-slow-query-toolbar">
              <div className="db-toolbar-group">
                <strong>慢查询摘要分析 ({filteredSlowQueries.length})</strong>
                {slowQuerySource && (
                  <Badge tone="info">数据源：{slowQuerySource}</Badge>
                )}
                {slowQueryCollectedAt && (
                  <span className="db-muted-chip">采集于 {timeLabel(slowQueryCollectedAt)}</span>
                )}
              </div>
              <div className="db-toolbar-group">
                <label className="db-slow-threshold-input">
                  <span>最小耗时 (ms)</span>
                  <input
                    type="number"
                    min={0}
                    step={10}
                    aria-label="最小耗时阈值 (ms)"
                    value={minDurationMs}
                    onChange={(e) => {
                      const next = Number.isNaN(e.currentTarget.valueAsNumber) ? 0 : Math.max(0, Math.round(e.currentTarget.valueAsNumber));
                      setMinDurationMs(next);
                    }}
                  />
                </label>
                <div className="db-slow-query-threshold-group" role="group" aria-label="快捷耗时阈值">
                  {SLOW_QUERY_THRESHOLD_PRESETS.map((ms) => (
                    <button
                      key={ms}
                      type="button"
                      className={`db-seg-btn${minDurationMs === ms ? ' is-active' : ''}`}
                      onClick={() => {
                        setMinDurationMs(ms);
                        void loadSlowQueries(ms);
                      }}
                    >
                      {ms === 0 ? '全部' : `≥${ms}ms`}
                    </button>
                  ))}
                </div>
                <label className="rd-search db-inline-search">
                  <Search size={13} aria-hidden="true" />
                  <input
                    aria-label="筛选慢查询 SQL"
                    placeholder="过滤 SQL / Schema…"
                    value={slowQueryFilter}
                    onChange={(e) => setSlowQueryFilter(e.currentTarget.value)}
                  />
                </label>
                <button
                  type="button"
                  className="db-tb-btn"
                  disabled={loadingSlowQueries}
                  onClick={() => void loadSlowQueries(minDurationMs)}
                >
                  {loadingSlowQueries ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}查询慢日志
                </button>
              </div>
            </div>

            {filteredSlowQueries.length === 0 ? (
              <p className="db-muted-pad">
                {loadingSlowQueries
                  ? '正在汇总慢查询摘要…'
                  : '当前条件下未采集到慢查询摘要（可调低最小耗时阈值后重新查询）。'}
              </p>
            ) : (
              <div className="db-p3-table-wrap">
                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>SQL 摘要</th>
                      <th>库 / Schema</th>
                      <th>执行次数</th>
                      <th>总耗时</th>
                      <th>平均耗时</th>
                      <th>最大耗时</th>
                      <th>平均扫描 / 返回行</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSlowQueries.map((item, idx) => {
                      const isSelected = selectedSlowQuery?.digestSql === item.digestSql && selectedSlowQuery?.schema === item.schema;
                      const sqlForCopy = item.sampleSql || item.digestSql;
                      return (
                        <tr
                          key={`${item.schema ?? ''}-${idx}-${item.digestSql.slice(0, 48)}`}
                          className={isSelected ? 'is-selected' : undefined}
                          onClick={() => setSelectedSlowQuery(item)}
                        >
                          <td><code className="db-sql-preview" title={item.digestSql}>{item.digestSql}</code></td>
                          <td><code>{item.schema || '—'}</code></td>
                          <td><code>{item.count.toLocaleString('zh-CN')}</code></td>
                          <td><code>{formatDurationMs(item.totalTimeMs)}</code></td>
                          <td><code>{formatDurationMs(item.avgTimeMs)}</code></td>
                          <td>
                            <Badge tone={item.maxTimeMs >= 1000 ? 'error' : item.maxTimeMs >= 200 ? 'warn' : 'neutral'}>
                              {formatDurationMs(item.maxTimeMs)}
                            </Badge>
                          </td>
                          <td>
                            <code>
                              {item.rowsExaminedAvg !== undefined ? Math.round(item.rowsExaminedAvg).toLocaleString('zh-CN') : '—'}
                              {' / '}
                              {item.rowsSentAvg !== undefined ? Math.round(item.rowsSentAvg).toLocaleString('zh-CN') : '—'}
                            </code>
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <div className="db-toolbar-group">
                              <button
                                type="button"
                                className="db-tb-btn"
                                title="复制 SQL 到剪贴板"
                                onClick={() => {
                                  void writeClipboardText(api, sqlForCopy).then(() => {
                                    setNotice('已复制慢查询 SQL 到剪贴板。');
                                  });
                                }}
                              >
                                <Copy size={12} aria-hidden="true" />复制
                              </button>
                              <button
                                type="button"
                                className="db-tb-btn is-primary"
                                title="发送到 SQL 编辑器进行优化与剖析"
                                onClick={() => {
                                  if (onOpenSqlInEditor) {
                                    onOpenSqlInEditor(connectionId, sqlForCopy);
                                  } else {
                                    void writeClipboardText(api, sqlForCopy).then(() => {
                                      setNotice('已复制慢查询 SQL，可直接粘贴到 SQL 编辑器。');
                                    });
                                  }
                                }}
                              >
                                <Code2 size={12} aria-hidden="true" />到编辑器
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {selectedSlowQuery && (
              <div className="db-p3-subblock db-slow-query-detail">
                <div className="db-p3-card-head">
                  <strong>
                    慢查询详情
                    {selectedSlowQuery.lastSeenAt ? ` · 最近出现于 ${timeLabel(selectedSlowQuery.lastSeenAt)}` : ''}
                  </strong>
                  <div className="db-toolbar-group">
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => {
                        void writeClipboardText(api, selectedSlowQuery.sampleSql || selectedSlowQuery.digestSql).then(() => {
                          setCopiedSlowSql(true);
                          window.setTimeout(() => setCopiedSlowSql(false), 1500);
                        });
                      }}
                    >
                      {copiedSlowSql ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                      {copiedSlowSql ? '已复制' : '复制 SQL'}
                    </button>
                    {onOpenSqlInEditor && (
                      <button
                        type="button"
                        className="db-tb-btn is-primary"
                        onClick={() => onOpenSqlInEditor(connectionId, selectedSlowQuery.sampleSql || selectedSlowQuery.digestSql)}
                      >
                        <Code2 size={12} aria-hidden="true" />在 SQL 编辑器打开
                      </button>
                    )}
                  </div>
                </div>
                <pre className="db-ddl-pre">{selectedSlowQuery.digestSql}</pre>
                {selectedSlowQuery.sampleSql && selectedSlowQuery.sampleSql !== selectedSlowQuery.digestSql && (
                  <>
                    <span className="db-muted-chip">代表样例 SQL：</span>
                    <pre className="db-ddl-pre">{selectedSlowQuery.sampleSql}</pre>
                  </>
                )}
              </div>
            )}
          </section>
        )}

        {/* Subview 6: Threshold Alert Rules Engine */}
        {subView === 'alerts' && (
          <>
            <section className="db-p3-card" aria-label="告警规则编辑器">
              <div className="db-p3-card-head">
                <div className="db-toolbar-group">
                  <Bell size={14} aria-hidden="true" />
                  <strong>{alertRuleForm.id ? '编辑阈值告警规则' : '新建阈值告警规则'}</strong>
                </div>
                <div className="db-toolbar-group">
                  {alertRuleForm.id && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => setAlertRuleForm(createDefaultAlertRuleForm())}
                    >
                      取消编辑
                    </button>
                  )}
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={loadingAlertRules}
                    onClick={() => void loadAlertRules()}
                  >
                    {loadingAlertRules ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新规则
                  </button>
                </div>
              </div>

              <form onSubmit={(e) => void handleSaveAlertRule(e)}>
                <div className="db-p3-form-grid">
                  <label className="db-field">
                    <span>规则名称</span>
                    <input
                      aria-label="告警规则名称"
                      placeholder="例如：连接池使用率过高"
                      value={alertRuleForm.name}
                      onChange={(e) => {
                        const name = e.currentTarget.value;
                        setAlertRuleForm((prev) => ({ ...prev, name }));
                      }}
                    />
                  </label>
                  <label className="db-field">
                    <span>适用范围</span>
                    <select
                      aria-label="告警适用范围"
                      value={alertRuleForm.scope}
                      onChange={(e) => {
                        const scope = e.currentTarget.value as 'connection' | 'global';
                        setAlertRuleForm((prev) => ({ ...prev, scope }));
                      }}
                    >
                      <option value="connection">当前连接（{selectedConn?.name ?? connectionId}）</option>
                      <option value="global">全局所有连接</option>
                    </select>
                  </label>
                  <label className="db-field">
                    <span>监控指标</span>
                    <select
                      aria-label="告警监控指标"
                      value={alertRuleForm.metric}
                      onChange={(e) => {
                        const metric = e.currentTarget.value as DbMonitorAlertMetric;
                        setAlertRuleForm((prev) => ({ ...prev, metric }));
                      }}
                    >
                      {dbMonitorAlertMetrics.map((metric) => (
                        <option key={metric} value={metric}>
                          {ALERT_METRIC_META[metric].label}{ALERT_METRIC_META[metric].unit ? ` (${ALERT_METRIC_META[metric].unit})` : ''}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className="db-field">
                    <span>比较运算符</span>
                    <select
                      aria-label="告警比较运算符"
                      value={alertRuleForm.operator}
                      onChange={(e) => {
                        const operator = e.currentTarget.value as DbMonitorAlertOperator;
                        setAlertRuleForm((prev) => ({ ...prev, operator }));
                      }}
                    >
                      {dbMonitorAlertOperators.map((op) => (
                        <option key={op} value={op}>{op}</option>
                      ))}
                    </select>
                  </label>
                  <label className="db-field">
                    <span>告警阈值{ALERT_METRIC_META[alertRuleForm.metric].unit ? ` (${ALERT_METRIC_META[alertRuleForm.metric].unit})` : ''}</span>
                    <input
                      type="number"
                      step="any"
                      aria-label="告警阈值"
                      value={alertRuleForm.threshold}
                      onChange={(e) => {
                        const threshold = e.currentTarget.value;
                        setAlertRuleForm((prev) => ({ ...prev, threshold }));
                      }}
                    />
                  </label>
                  <label className="db-field">
                    <span>冷却时间（秒）</span>
                    <input
                      type="number"
                      min={0}
                      max={86400}
                      step={10}
                      aria-label="告警冷却秒数"
                      value={alertRuleForm.cooldownSec}
                      onChange={(e) => {
                        const cooldownSec = e.currentTarget.value;
                        setAlertRuleForm((prev) => ({ ...prev, cooldownSec }));
                      }}
                    />
                  </label>
                  <label className="db-field" style={{ gridColumn: '1 / -1' }}>
                    <span>Webhook 回调地址（可选，仅支持 http:// 或 https://）</span>
                    <input
                      aria-label="告警 Webhook 地址"
                      placeholder="https://alerts.example.invalid/hook（可选）"
                      value={alertRuleForm.webhookUrl}
                      onChange={(e) => {
                        const webhookUrl = e.currentTarget.value;
                        setAlertRuleForm((prev) => ({ ...prev, webhookUrl }));
                      }}
                    />
                  </label>
                </div>

                <div className="db-toolbar-group" style={{ marginTop: '8px', justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <div className="db-toolbar-group">
                    <label className="rd-check">
                      <input
                        type="checkbox"
                        aria-label="启用桌面通知"
                        checked={alertRuleForm.desktopNotify}
                        onChange={(e) => {
                          const desktopNotify = e.currentTarget.checked;
                          setAlertRuleForm((prev) => ({ ...prev, desktopNotify }));
                        }}
                      />
                      触发时发送桌面通知
                    </label>
                    <label className="rd-check">
                      <input
                        type="checkbox"
                        aria-label="启用该告警规则"
                        checked={alertRuleForm.enabled}
                        onChange={(e) => {
                          const enabled = e.currentTarget.checked;
                          setAlertRuleForm((prev) => ({ ...prev, enabled }));
                        }}
                      />
                      启用规则
                    </label>
                  </div>
                  <button type="submit" className="db-tb-btn is-primary" disabled={savingAlertRule}>
                    {savingAlertRule ? <Spinner /> : <Plus size={13} aria-hidden="true" />}
                    {alertRuleForm.id ? '更新告警规则' : '保存告警规则'}
                  </button>
                </div>
              </form>
            </section>

            <section className="db-p3-card" aria-label="已配置告警规则列表">
              <div className="db-p3-card-head">
                <strong>已配置告警规则（{alertRules.length} 条）</strong>
              </div>
              {loadingAlertRules && alertRules.length === 0 ? (
                <p className="db-muted-pad"><Spinner /> 正在加载告警规则…</p>
              ) : alertRules.length === 0 ? (
                <p className="db-muted-pad">尚未配置阈值告警规则，可在上方表单快速创建。</p>
              ) : (
                <div
                  className="db-alert-rules-list"
                  style={{ display: 'grid', gap: '8px' }}
                >
                  {alertRules.map((rule) => {
                    const metricInfo = ALERT_METRIC_META[rule.metric];
                    const ruleConn = rule.connectionId ? connections.find((c) => c.id === rule.connectionId) : undefined;
                    return (
                      <div
                        key={rule.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          flexWrap: 'wrap',
                          gap: '8px',
                          padding: '8px 10px',
                          border: '1px solid var(--divider)',
                          borderRadius: '7px',
                          background: 'var(--field)',
                        }}
                      >
                        <div style={{ display: 'grid', gap: '4px' }}>
                          <div className="db-toolbar-group">
                            <strong>{rule.name}</strong>
                            <Badge tone={rule.enabled ? 'good' : 'neutral'}>{rule.enabled ? '已启用' : '已停用'}</Badge>
                            <Badge tone={rule.connectionId ? 'info' : 'warn'}>
                              {rule.connectionId ? (ruleConn?.name ?? rule.connectionId) : '全局'}
                            </Badge>
                            {rule.desktopNotify && <Badge tone="neutral">桌面通知</Badge>}
                            {rule.webhookUrl && <Badge tone="neutral">Webhook</Badge>}
                          </div>
                          <div style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
                            条件：<code>{metricInfo?.label ?? rule.metric} {rule.operator} {rule.threshold}{metricInfo?.unit ?? ''}</code>
                            {rule.cooldownSec !== undefined && <> · 冷却 {rule.cooldownSec} 秒</>}
                          </div>
                        </div>
                        <div className="db-toolbar-group">
                          <button
                            type="button"
                            className="db-tb-btn"
                            aria-label={`${rule.enabled ? '停用' : '启用'}规则 ${rule.name}`}
                            onClick={() => void handleToggleAlertRuleEnabled(rule)}
                          >
                            {rule.enabled ? '停用' : '启用'}
                          </button>
                          <button
                            type="button"
                            className="db-tb-btn"
                            aria-label={`编辑规则 ${rule.name}`}
                            onClick={() => handleEditAlertRule(rule)}
                          >
                            <Edit3 size={12} aria-hidden="true" />编辑
                          </button>
                          <button
                            type="button"
                            className="db-tb-btn is-danger"
                            aria-label={`删除规则 ${rule.name}`}
                            disabled={deletingRuleId === rule.id}
                            onClick={() => void handleDeleteAlertRule(rule)}
                          >
                            {deletingRuleId === rule.id ? <Spinner /> : <Trash2 size={12} aria-hidden="true" />}删除
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="db-p3-card" aria-label="触发告警历史记录">
              <div className="db-p3-card-head">
                <strong>最近触发告警历史（{alertEvents.length} 条）</strong>
                {alertEvents.length > 0 && (
                  <button type="button" className="db-tb-btn" onClick={() => setAlertEvents([])}>
                    清空历史
                  </button>
                )}
              </div>
              {alertEvents.length === 0 ? (
                <p className="db-muted-pad">暂无触发的监控告警事件。</p>
              ) : (
                <div className="db-p3-table-wrap">
                  <table className="db-mini-table">
                    <thead>
                      <tr>
                        <th>触发时间</th>
                        <th>规则名称</th>
                        <th>实例</th>
                        <th>指标与阈值</th>
                        <th>告警说明</th>
                      </tr>
                    </thead>
                    <tbody>
                      {alertEvents.map((ev, idx) => {
                        const evConn = connections.find((c) => c.id === ev.connectionId);
                        const metricMeta = ALERT_METRIC_META[ev.metric];
                        return (
                          <tr key={`${ev.ruleId}-${ev.triggeredAt}-${idx}`}>
                            <td><code>{timeLabel(ev.triggeredAt)}</code></td>
                            <td><strong>{ev.ruleName}</strong></td>
                            <td>{evConn?.name ?? ev.connectionId}</td>
                            <td>
                              <code>
                                {metricMeta?.label ?? ev.metric}: {ev.value}{metricMeta?.unit ?? ''} {ev.operator} {ev.threshold}{metricMeta?.unit ?? ''}
                              </code>
                            </td>
                            <td>{ev.message}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          </>
        )}
      </div>

      {/* Dynamic Server Variable Tuning Confirmation Modal */}
      {tuneTarget && (
        <Modal
          title={`动态调参 · ${tuneTarget.name}`}
          description="在线调整数据库服务端运行参数会即时影响实例行为，请确认作用域与是否持久化后执行。"
          onDismiss={() => setTuneTarget(undefined)}
          busy={tuneBusy}
        >
          <div className="rd-dialog-body">
            {selectedConn?.envTag === 'prod' && (
              <Notice tone="error">
                <ShieldAlert size={15} aria-hidden="true" />
                <span>当前目标为生产环境连接（{selectedConn.name}），请务必评估参数变更对线上业务与连接池的影响！</span>
              </Notice>
            )}
            {tuneTarget.dynamic === false && (
              <Notice tone="warn">该变量标记为静态参数，通常需开启持久化并在数据库服务重启后完全生效。</Notice>
            )}
            <div className="rd-form">
              <div style={{ display: 'grid', gap: '4px', fontSize: '0.8rem' }}>
                <div>当前值：<code>{tuneTarget.value}</code></div>
                {tuneTarget.defaultValue !== undefined && <div>默认值：<code>{tuneTarget.defaultValue}</code></div>}
                {tuneTarget.description && <div style={{ color: 'var(--muted)' }}>{tuneTarget.description}</div>}
              </div>
              <label>
                新值
                <input
                  data-focus-initial
                  aria-label="新参数值"
                  placeholder="输入新的参数值"
                  value={tuneValue}
                  onChange={(e) => setTuneValue(e.currentTarget.value)}
                />
              </label>
              <label>
                作用域
                <select
                  aria-label="参数作用域"
                  value={tuneScope}
                  onChange={(e) => setTuneScope(e.currentTarget.value as 'global' | 'session' | 'system')}
                >
                  {VARIABLE_SCOPES.map((item) => (
                    <option key={item.value} value={item.value}>{item.label}</option>
                  ))}
                </select>
              </label>
              <label className="rd-check">
                <input
                  type="checkbox"
                  aria-label="持久化参数配置"
                  checked={tunePersist}
                  onChange={(e) => setTunePersist(e.currentTarget.checked)}
                />
                持久化写入服务端配置（如 MySQL SET PERSIST / PostgreSQL ALTER SYSTEM）
              </label>
              <label className="rd-check">
                <input
                  type="checkbox"
                  aria-label="确认动态修改服务器参数"
                  checked={tuneConfirmed}
                  onChange={(e) => setTuneConfirmed(e.currentTarget.checked)}
                />
                我已核对参数名、作用域与风险，确认立即下发调参指令
              </label>
            </div>
            {error && <Notice tone="error">{error}</Notice>}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={tuneBusy} onClick={() => setTuneTarget(undefined)}>取消</button>
            <button
              type="button"
              className={`rd-button ${selectedConn?.envTag === 'prod' ? 'danger' : 'primary'}`}
              disabled={tuneBusy || !tuneConfirmed || !tuneValue.trim()}
              onClick={() => void handleTuneConfirm()}
            >
              {tuneBusy ? <Spinner /> : <Sliders size={14} aria-hidden="true" />}确认应用调参
            </button>
          </footer>
        </Modal>
      )}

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
