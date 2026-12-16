import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity, AlertTriangle, Check, ChevronLeft, ChevronRight, Code2, Copy,
  Database, FileJson2, Lock, Play, RefreshCw, Search, Send, Sparkles, Terminal,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbEsClusterHealthResult,
  DbEsGetMappingResult,
  DbEsHit,
  DbEsIndexSummary,
  DbEsMethod,
  DbEsRequestResult,
  DbEsSearchResult,
} from '@relaydock/protocol';
import { dbEsMethods } from '@relaydock/protocol';
import { bytesLabel, extractFaultCode, faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import type { DbEsSubTab } from './types';
import {
  DB_ES_HEALTH_META,
  prettyPrintJson,
  validateEsIndexName,
  validateEsRequestPath,
} from './utils';

const DEFAULT_DSL_QUERY = '{\n  "query": {\n    "match_all": {}\n  }\n}';

const DSL_TEMPLATES: ReadonlyArray<{ label: string; json: string }> = [
  { label: '全部匹配 (match_all)', json: DEFAULT_DSL_QUERY },
  {
    label: '精确匹配 (term)',
    json: '{\n  "query": {\n    "term": {\n      "status.keyword": "active"\n    }\n  }\n}',
  },
  {
    label: '布尔组合 (bool)',
    json: '{\n  "query": {\n    "bool": {\n      "must": [{ "match_all": {} }],\n      "filter": []\n    }\n  },\n  "sort": [{ "@timestamp": "desc" }]\n}',
  },
];

const REST_PRESETS: ReadonlyArray<{ label: string; method: DbEsMethod; path: string; body?: string }> = [
  { label: '集群健康', method: 'GET', path: '/_cluster/health' },
  { label: '索引概览', method: 'GET', path: '/_cat/indices?v&format=json' },
  { label: '节点信息', method: 'GET', path: '/_nodes/stats/os,jvm' },
  { label: '全集群检索', method: 'POST', path: '/_search', body: DEFAULT_DSL_QUERY },
];

const ES_WRITE_METHODS: ReadonlySet<DbEsMethod> = new Set(['POST', 'PUT', 'DELETE']);

function formatCellValue(val: unknown): string {
  if (val === null || val === undefined) return '—';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

function readHitColumnValue(hit: DbEsHit, column: string): unknown {
  if (column === '_index') return hit.index;
  if (column === '_id') return hit.id;
  if (column === '_score') return hit.score;
  if (Object.hasOwn(hit.source, column)) return hit.source[column];
  // Support dotted path traversal for nested source fields
  if (column.includes('.')) {
    let cur: unknown = hit.source;
    for (const seg of column.split('.')) {
      if (cur && typeof cur === 'object' && !Array.isArray(cur) && Object.hasOwn(cur, seg)) {
        cur = (cur as Record<string, unknown>)[seg];
      } else {
        return undefined;
      }
    }
    return cur;
  }
  return undefined;
}

export interface DbEsPaneProps {
  api: Bridge;
  connection: DbConnection;
  initialSubTab?: DbEsSubTab;
  initialIndex?: string;
  focusNonce?: number;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbEsPane({
  api,
  connection,
  initialSubTab = 'health',
  initialIndex = '',
  focusNonce = 0,
  onLog,
}: DbEsPaneProps) {
  const [subTab, setSubTab] = useState<DbEsSubTab>(initialSubTab);

  // Health state
  const [health, setHealth] = useState<DbEsClusterHealthResult>();
  const [loadingHealth, setLoadingHealth] = useState(false);

  // Indices & Mapping state
  const [indexPattern, setIndexPattern] = useState(connection.options?.elasticsearch?.indexPattern ?? '');
  const [indices, setIndices] = useState<DbEsIndexSummary[]>([]);
  const [loadingIndices, setLoadingIndices] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(initialIndex);
  const [mappingResult, setMappingResult] = useState<DbEsGetMappingResult>();
  const [loadingMapping, setLoadingMapping] = useState(false);
  const [mappingTab, setMappingTab] = useState<'mapping' | 'settings'>('mapping');

  // DSL Search state
  const [searchIndex, setSearchIndex] = useState(
    initialIndex || connection.options?.elasticsearch?.indexPattern || '*',
  );
  const [queryJson, setQueryJson] = useState(DEFAULT_DSL_QUERY);
  const [searchFrom, setSearchFrom] = useState(0);
  const [searchSize, setSearchSize] = useState(20);
  const [searchResult, setSearchResult] = useState<DbEsSearchResult>();
  const [selectedHitKey, setSelectedHitKey] = useState<string>();
  const [loadingSearch, setLoadingSearch] = useState(false);

  // REST Console state
  const [restMethod, setRestMethod] = useState<DbEsMethod>('GET');
  const [restPath, setRestPath] = useState('/_cluster/health');
  const [restBody, setRestBody] = useState('');
  const [restResult, setRestResult] = useState<DbEsRequestResult>();
  const [loadingRest, setLoadingRest] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  // Shared UI state
  const [copiedKey, setCopiedKey] = useState('');
  const [error, setError] = useState('');

  const scheme = connection.options?.elasticsearch?.scheme ?? 'http';
  const endpointText = `${scheme}://${connection.host || '127.0.0.1'}:${connection.port || 9200}`;

  const loadHealth = useCallback(async () => {
    setLoadingHealth(true);
    setError('');
    try {
      const res = await api.call('db.es.clusterHealth', { connectionId: connection.id });
      setHealth(res);
      onLog?.('info', connection.name, `Elasticsearch 集群「${res.clusterName}」健康状态：${res.status}`);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', connection.name, msg);
    } finally {
      setLoadingHealth(false);
    }
  }, [api, connection.id, connection.name, onLog]);

  const loadIndices = useCallback(async (patternOverride?: string) => {
    setLoadingIndices(true);
    setError('');
    try {
      const pat = (patternOverride ?? indexPattern).trim();
      const res = await api.call('db.es.listIndices', {
        connectionId: connection.id,
        ...(pat ? { pattern: pat } : {}),
      });
      const list = res.indices ?? [];
      setIndices(list);
      if (list.length > 0 && !selectedIndex) {
        setSelectedIndex(list[0].name);
      }
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', connection.name, msg);
    } finally {
      setLoadingIndices(false);
    }
  }, [api, connection.id, connection.name, indexPattern, onLog, selectedIndex]);

  const loadMapping = useCallback(async (targetIndex: string) => {
    const issue = validateEsIndexName(targetIndex);
    if (issue) {
      setError(issue);
      return;
    }
    setSelectedIndex(targetIndex);
    setLoadingMapping(true);
    setError('');
    try {
      const res = await api.call('db.es.getMapping', {
        connectionId: connection.id,
        index: targetIndex.trim(),
      });
      setMappingResult(res);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', connection.name, msg);
    } finally {
      setLoadingMapping(false);
    }
  }, [api, connection.id, connection.name, onLog]);

  useEffect(() => {
    void loadHealth();
    void loadIndices();
  }, [loadHealth, loadIndices]);

  // Sync external focus requests from Explorer sidebar (clicking connection or specific index)
  useEffect(() => {
    if (focusNonce <= 0) return;
    setSubTab(initialSubTab);
    if (initialIndex) {
      setSelectedIndex(initialIndex);
      setSearchIndex(initialIndex);
      if (initialSubTab === 'indices') {
        void loadMapping(initialIndex);
      }
    }
  }, [focusNonce, initialIndex, initialSubTab, loadMapping]);

  // Ensure readOnly connection never sits on a write verb
  useEffect(() => {
    if (connection.readOnly && ES_WRITE_METHODS.has(restMethod)) {
      setRestMethod('GET');
    }
  }, [connection.readOnly, restMethod]);

  async function runSearch(nextFrom = searchFrom) {
    const idxIssue = validateEsIndexName(searchIndex);
    if (idxIssue) {
      setError(idxIssue);
      return;
    }
    const trimmedQuery = queryJson.trim();
    if (trimmedQuery) {
      try {
        JSON.parse(trimmedQuery);
      } catch {
        setError('查询 DSL 必须是合法的 JSON 对象，请检查引号与括号配对。');
        return;
      }
    }
    setLoadingSearch(true);
    setError('');
    setSearchFrom(nextFrom);
    try {
      const res = await api.call('db.es.search', {
        connectionId: connection.id,
        index: searchIndex.trim(),
        ...(trimmedQuery ? { queryJson: trimmedQuery } : {}),
        from: Math.max(0, Math.floor(nextFrom)),
        size: Math.min(10000, Math.max(1, Math.floor(searchSize || 20))),
      });
      setSearchResult(res);
      setSelectedHitKey(res.hits[0] ? `${res.hits[0].index}:${res.hits[0].id}` : undefined);
      onLog?.('info', connection.name, `DSL 检索 ${searchIndex.trim()} 命中 ${res.total} 条（${res.tookMs} ms）`);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', connection.name, msg);
    } finally {
      setLoadingSearch(false);
    }
  }

  async function executeRestRequest(confirmed = false) {
    if (connection.readOnly && ES_WRITE_METHODS.has(restMethod)) {
      setError('当前连接处于只读模式，已禁用 POST / PUT / DELETE 写操作动词。');
      return;
    }
    const pathIssue = validateEsRequestPath(restPath);
    if (pathIssue) {
      setError(pathIssue);
      return;
    }
    const bodyTrimmed = restBody.trim();
    if (bodyTrimmed && restMethod !== 'GET' && restMethod !== 'HEAD') {
      try {
        JSON.parse(bodyTrimmed);
      } catch {
        setError('REST 请求体不是合法的 JSON，请修正后再发送。');
        return;
      }
    }
    if (restMethod === 'DELETE' && !confirmed) {
      setDeleteConfirmOpen(true);
      return;
    }

    setLoadingRest(true);
    setError('');
    setDeleteConfirmOpen(false);
    try {
      const res = await api.call('db.es.request', {
        connectionId: connection.id,
        method: restMethod,
        path: restPath.trim(),
        ...(bodyTrimmed && restMethod !== 'GET' && restMethod !== 'HEAD' ? { bodyJson: bodyTrimmed } : {}),
        ...(confirmed ? { confirmed: true } : {}),
      });
      setRestResult(res);
      onLog?.(
        res.statusCode >= 400 ? 'warn' : 'success',
        connection.name,
        `ES REST ${restMethod} ${restPath.trim()} → HTTP ${res.statusCode} (${res.elapsedMs} ms)`,
      );
    } catch (cause) {
      if (extractFaultCode(cause) === 'DB_CONFIRM_REQUIRED' && !confirmed) {
        setDeleteConfirmOpen(true);
        return;
      }
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', connection.name, msg);
    } finally {
      setLoadingRest(false);
    }
  }

  async function copyText(key: string, text: string) {
    if (!text) return;
    try {
      await writeClipboardText(api, text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((cur) => (cur === key ? '' : cur)), 1500);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  const displayColumns = useMemo(() => {
    if (!searchResult) return [];
    const base = ['_index', '_id', '_score'];
    const extras = (searchResult.columns ?? []).filter((col) => !base.includes(col));
    return [...base, ...extras];
  }, [searchResult]);

  const selectedHit = useMemo(() => {
    if (!searchResult || !selectedHitKey) return undefined;
    return searchResult.hits.find((h) => `${h.index}:${h.id}` === selectedHitKey);
  }, [searchResult, selectedHitKey]);

  const healthMeta = DB_ES_HEALTH_META[health?.status ?? 'unknown'];
  const restPathIssue = restPath.trim() ? validateEsRequestPath(restPath) : undefined;
  const pageCount = searchResult ? Math.max(1, Math.ceil(searchResult.total / Math.max(1, searchSize))) : 1;
  const currentPage = Math.floor(searchFrom / Math.max(1, searchSize)) + 1;

  return (
    <section className="db-p4-pane db-es-pane" aria-label="Elasticsearch 轻量化控制台">
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <Search size={14} aria-hidden="true" />
          <strong>{connection.name}</strong>
          <code className="db-es-endpoint">{endpointText}</code>
          {health && (
            <Badge tone={healthMeta.tone}>{healthMeta.label}</Badge>
          )}
          {connection.readOnly && (
            <Badge tone="warn"><Lock size={11} aria-hidden="true" />只读模式</Badge>
          )}
        </div>
        <div className="db-toolbar-group" role="tablist" aria-label="Elasticsearch 控制台视图">
          {([
            ['health', '集群健康', Activity],
            ['indices', '索引与映射', Database],
            ['search', 'DSL 检索', Search],
            ['rest', 'REST 控制台', Terminal],
          ] as const).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={subTab === id}
              className={`db-tb-btn${subTab === id ? ' is-active' : ''}`}
              onClick={() => {
                setSubTab(id);
                setError('');
              }}
            >
              <Icon size={13} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="db-p4-banner">
          <Notice tone="error">{error}</Notice>
        </div>
      )}

      {/* 1. Cluster Health */}
      {subTab === 'health' && (
        <div className="db-es-scroll">
          <div className="db-es-section-head">
            <div className="db-toolbar-group">
              <h3>集群健康概览</h3>
              {health?.version && <Badge tone="info">v{health.version}</Badge>}
            </div>
            <button type="button" className="db-tb-btn" disabled={loadingHealth} onClick={() => void loadHealth()}>
              {loadingHealth ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}刷新健康状态
            </button>
          </div>

          {loadingHealth && !health ? (
            <p className="rd-loading" role="status"><Spinner />正在读取 Elasticsearch 集群健康状态…</p>
          ) : !health ? (
            <EmptyState icon={<Activity size={20} />} title="尚未取得集群健康信息">
              点击上方「刷新健康状态」检查目标集群连接与分片分布。
            </EmptyState>
          ) : (
            <>
              <div className="db-es-health-hero">
                <div>
                  <span className="db-es-hero-label">集群名称</span>
                  <strong>{health.clusterName}</strong>
                </div>
                <div>
                  <span className="db-es-hero-label">当前状态</span>
                  <Badge tone={healthMeta.tone}>{healthMeta.label}</Badge>
                </div>
                <div>
                  <span className="db-es-hero-label">Elasticsearch 版本</span>
                  <code>{health.version || '未知'}</code>
                </div>
              </div>

              <div className="db-es-kpi-grid">
                <div className="db-es-kpi-card">
                  <span>在线节点数</span>
                  <strong>{health.numberOfNodes}</strong>
                </div>
                <div className="db-es-kpi-card">
                  <span>活跃主分片</span>
                  <strong>{health.activePrimaryShards}</strong>
                </div>
                <div className="db-es-kpi-card">
                  <span>活跃总分片</span>
                  <strong>{health.activeShards}</strong>
                </div>
                <div className="db-es-kpi-card">
                  <span>迁移中分片</span>
                  <strong>{health.relocatingShards}</strong>
                </div>
                <div className="db-es-kpi-card">
                  <span>初始化中分片</span>
                  <strong>{health.initializingShards}</strong>
                </div>
                <div className={`db-es-kpi-card${health.unassignedShards > 0 ? ' is-warn' : ''}`}>
                  <span>未分配分片</span>
                  <strong>{health.unassignedShards}</strong>
                </div>
              </div>
            </>
          )}
        </div>
      )}

      {/* 2. Indices & Mapping */}
      {subTab === 'indices' && (
        <div className="db-es-indices-layout">
          <div className="db-es-indices-list-pane">
            <div className="db-pane-toolbar">
              <label className="rd-search db-inline-search">
                <Search size={13} aria-hidden="true" />
                <input
                  aria-label="过滤索引模式"
                  placeholder="索引模式，如 logs-* 或留空"
                  value={indexPattern}
                  onChange={(e) => setIndexPattern(e.currentTarget.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void loadIndices(e.currentTarget.value);
                  }}
                />
              </label>
              <button type="button" className="db-tb-btn" disabled={loadingIndices} onClick={() => void loadIndices()}>
                {loadingIndices ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}刷新索引
              </button>
              <Badge tone="neutral">{indices.length} 个索引</Badge>
            </div>

            <div className="db-grid-scroll">
              {loadingIndices && indices.length === 0 ? (
                <p className="rd-loading db-pad" role="status"><Spinner />正在加载索引列表…</p>
              ) : indices.length === 0 ? (
                <div className="db-pad">
                  <EmptyState icon={<Database size={20} />} title="暂无匹配的索引">
                    可清空过滤条件或检查集群中是否已创建索引。
                  </EmptyState>
                </div>
              ) : (
                <table className="db-data-table db-overview-table" aria-label="Elasticsearch 索引列表">
                  <thead>
                    <tr>
                      <th>索引名</th>
                      <th>健康</th>
                      <th>状态</th>
                      <th>分片 (P/R)</th>
                      <th>文档数</th>
                      <th>存储大小</th>
                      <th>操作</th>
                    </tr>
                  </thead>
                  <tbody>
                    {indices.map((idx) => {
                      const idxHealth = DB_ES_HEALTH_META[idx.health ?? 'unknown'];
                      const active = selectedIndex === idx.name;
                      return (
                        <tr
                          key={idx.name}
                          className={active ? 'is-selected' : undefined}
                          onClick={() => void loadMapping(idx.name)}
                        >
                          <td>
                            <strong>{idx.name}</strong>
                            {idx.aliases && idx.aliases.length > 0 && (
                              <small className="db-es-aliases">别名：{idx.aliases.join(', ')}</small>
                            )}
                          </td>
                          <td><Badge tone={idxHealth.tone}>{idx.health}</Badge></td>
                          <td>{idx.status}</td>
                          <td><code>{idx.primaryShards}/{idx.replicaShards}</code></td>
                          <td>{idx.docsCount.toLocaleString('zh-CN')}</td>
                          <td>{idx.storeSize || (idx.storeSizeBytes !== undefined ? bytesLabel(idx.storeSizeBytes) : '—')}</td>
                          <td>
                            <div className="db-toolbar-group">
                              <button
                                type="button"
                                className="db-tb-btn"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void loadMapping(idx.name);
                                }}
                              >
                                <FileJson2 size={12} aria-hidden="true" />查看映射
                              </button>
                              <button
                                type="button"
                                className="db-tb-btn is-primary"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSearchIndex(idx.name);
                                  setSubTab('search');
                                }}
                              >
                                <Search size={12} aria-hidden="true" />检索
                              </button>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          </div>

          <div className="db-es-mapping-pane">
            <div className="db-pane-toolbar">
              <div className="db-toolbar-group">
                <strong>{selectedIndex ? `索引定义 · ${selectedIndex}` : 'Mapping 与 Settings'}</strong>
                <button
                  type="button"
                  className={`db-tb-btn${mappingTab === 'mapping' ? ' is-active' : ''}`}
                  onClick={() => setMappingTab('mapping')}
                >
                  Mapping
                </button>
                <button
                  type="button"
                  className={`db-tb-btn${mappingTab === 'settings' ? ' is-active' : ''}`}
                  onClick={() => setMappingTab('settings')}
                >
                  Settings
                </button>
              </div>
              <button
                type="button"
                className="db-tb-btn"
                disabled={!mappingResult}
                onClick={() => {
                  const raw = mappingTab === 'mapping' ? mappingResult?.mappingJson : mappingResult?.settingsJson;
                  if (raw) void copyText('mapping', prettyPrintJson(raw));
                }}
              >
                {copiedKey === 'mapping' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                {copiedKey === 'mapping' ? '已复制' : '复制 JSON'}
              </button>
            </div>
            <div className="db-es-json-wrap">
              {loadingMapping ? (
                <p className="rd-loading db-pad" role="status"><Spinner />正在读取索引 Mapping 与 Settings…</p>
              ) : !mappingResult ? (
                <p className="db-muted-pad">点击左侧索引行或「查看映射」按钮，查看结构化 Mapping 与索引设置。</p>
              ) : (
                <pre className="db-ddl-pre" aria-label={mappingTab === 'mapping' ? '索引 Mapping JSON' : '索引 Settings JSON'}>
                  {mappingTab === 'mapping'
                    ? prettyPrintJson(mappingResult.mappingJson) || '{}'
                    : prettyPrintJson(mappingResult.settingsJson) || '// 未返回索引 Settings'}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 3. DSL Search */}
      {subTab === 'search' && (
        <div className="db-es-search-layout">
          <div className="db-es-query-bar">
            <div className="db-es-query-controls">
              <label className="db-es-inline-field">
                <span>目标索引</span>
                <input
                  aria-label="目标索引或模式"
                  list={`es-indices-list-${connection.id}`}
                  value={searchIndex}
                  placeholder="如 orders-* 或 *"
                  onChange={(e) => setSearchIndex(e.currentTarget.value)}
                />
                <datalist id={`es-indices-list-${connection.id}`}>
                  <option value="*" />
                  {indices.map((idx) => (
                    <option key={idx.name} value={idx.name} />
                  ))}
                </datalist>
              </label>
              <label className="db-es-inline-field is-compact">
                <span>偏移 (from)</span>
                <input
                  type="number"
                  min={0}
                  max={10_000_000}
                  aria-label="分页偏移 from"
                  value={searchFrom}
                  onChange={(e) => setSearchFrom(Math.max(0, e.currentTarget.valueAsNumber || 0))}
                />
              </label>
              <label className="db-es-inline-field is-compact">
                <span>每页 (size)</span>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  aria-label="每页条数 size"
                  value={searchSize}
                  onChange={(e) => setSearchSize(Math.min(10000, Math.max(1, e.currentTarget.valueAsNumber || 20)))}
                />
              </label>
              <div className="db-toolbar-group">
                {DSL_TEMPLATES.map((tpl) => (
                  <button
                    key={tpl.label}
                    type="button"
                    className="db-tb-btn"
                    onClick={() => setQueryJson(tpl.json)}
                  >
                    <Sparkles size={12} aria-hidden="true" />{tpl.label}
                  </button>
                ))}
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => setQueryJson((prev) => prettyPrintJson(prev))}
                >
                  <Code2 size={12} aria-hidden="true" />格式化
                </button>
                <button
                  type="button"
                  className="db-tb-btn is-primary"
                  disabled={loadingSearch}
                  onClick={() => void runSearch(0)}
                >
                  {loadingSearch ? <Spinner /> : <Play size={13} aria-hidden="true" />}执行检索
                </button>
              </div>
            </div>

            <textarea
              aria-label="查询 DSL JSON"
              className="db-es-textarea"
              rows={6}
              spellCheck={false}
              value={queryJson}
              onChange={(e) => setQueryJson(e.currentTarget.value)}
            />
          </div>

          <div className="db-es-results-pane">
            <div className="db-pane-toolbar">
              <div className="db-toolbar-group">
                {searchResult ? (
                  <>
                    <Badge tone="good">命中 {searchResult.total.toLocaleString('zh-CN')} 条</Badge>
                    <Badge tone="neutral">耗时 {searchResult.tookMs} ms</Badge>
                    {searchResult.timedOut && <Badge tone="warn">查询部分超时</Badge>}
                  </>
                ) : (
                  <span className="db-es-muted">选择索引并执行 JSON DSL 查询（只读 _search）</span>
                )}
              </div>
              {searchResult && (
                <div className="db-toolbar-group">
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={loadingSearch || searchFrom <= 0}
                    onClick={() => void runSearch(Math.max(0, searchFrom - searchSize))}
                  >
                    <ChevronLeft size={13} aria-hidden="true" />上一页
                  </button>
                  <span className="db-es-page-info">第 {currentPage} / {pageCount} 页</span>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={loadingSearch || searchFrom + searchSize >= searchResult.total}
                    onClick={() => void runSearch(searchFrom + searchSize)}
                  >
                    下一页<ChevronRight size={13} aria-hidden="true" />
                  </button>
                </div>
              )}
            </div>

            <div className="db-es-results-split">
              <div className="db-grid-scroll">
                {loadingSearch ? (
                  <p className="rd-loading db-pad" role="status"><Spinner />正在执行 DSL 检索…</p>
                ) : !searchResult ? (
                  <div className="db-pad">
                    <EmptyState icon={<Search size={20} />} title="尚未执行检索">
                      点击「执行检索」运行当前 JSON DSL 并按列表格化查看命中文档。
                    </EmptyState>
                  </div>
                ) : searchResult.hits.length === 0 ? (
                  <div className="db-pad">
                    <EmptyState icon={<Search size={20} />} title="无匹配文档">
                      当前过滤条件在目标索引下未命中任何记录。
                    </EmptyState>
                  </div>
                ) : (
                  <table className="db-data-table" aria-label="DSL 检索结果表">
                    <thead>
                      <tr>
                        {displayColumns.map((col) => (
                          <th key={col}>{col}</th>
                        ))}
                      </tr>
                    </thead>
                    <tbody>
                      {searchResult.hits.map((hit) => {
                        const rowKey = `${hit.index}:${hit.id}`;
                        return (
                          <tr
                            key={rowKey}
                            className={selectedHitKey === rowKey ? 'is-selected' : undefined}
                            onClick={() => setSelectedHitKey(rowKey)}
                          >
                            {displayColumns.map((col) => (
                              <td key={col} title={formatCellValue(readHitColumnValue(hit, col))}>
                                {formatCellValue(readHitColumnValue(hit, col))}
                              </td>
                            ))}
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>

              {selectedHit && (
                <div className="db-es-hit-detail">
                  <div className="db-pane-toolbar">
                    <strong>文档详情 · {selectedHit.id}</strong>
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => {
                        const text = selectedHit.sourceJson
                          ? prettyPrintJson(selectedHit.sourceJson)
                          : JSON.stringify(selectedHit.source, null, 2);
                        void copyText('hit', text);
                      }}
                    >
                      {copiedKey === 'hit' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                      {copiedKey === 'hit' ? '已复制' : '复制文档'}
                    </button>
                  </div>
                  <pre className="db-ddl-pre">
                    {selectedHit.sourceJson
                      ? prettyPrintJson(selectedHit.sourceJson)
                      : JSON.stringify(selectedHit.source, null, 2)}
                  </pre>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 4. Controlled REST Console */}
      {subTab === 'rest' && (
        <div className="db-es-scroll">
          {connection.readOnly && (
            <Notice tone="warn">
              当前连接启用了只读保护，REST 控制台已禁用 <code>POST</code> / <code>PUT</code> / <code>DELETE</code> 写操作动词，仅允许 <code>GET</code> 与 <code>HEAD</code> 只读探查。
            </Notice>
          )}

          <div className="db-es-rest-presets">
            <span>常用端点：</span>
            {REST_PRESETS.map((preset) => {
              const disabled = connection.readOnly && ES_WRITE_METHODS.has(preset.method);
              return (
                <button
                  key={preset.label}
                  type="button"
                  className="db-tb-btn"
                  disabled={disabled}
                  onClick={() => {
                    setRestMethod(preset.method);
                    setRestPath(preset.path);
                    setRestBody(preset.body ?? '');
                    setError('');
                  }}
                >
                  <code>{preset.method}</code> {preset.label}
                </button>
              );
            })}
          </div>

          <form
            className="db-es-rest-form"
            onSubmit={(e) => {
              e.preventDefault();
              void executeRestRequest(false);
            }}
          >
            <div className="db-es-rest-row">
              <select
                aria-label="HTTP 方法"
                value={restMethod}
                disabled={loadingRest}
                onChange={(e) => setRestMethod(e.currentTarget.value as DbEsMethod)}
              >
                {dbEsMethods.map((m) => (
                  <option key={m} value={m} disabled={connection.readOnly && ES_WRITE_METHODS.has(m)}>
                    {m}{connection.readOnly && ES_WRITE_METHODS.has(m) ? '（只读已禁用）' : ''}
                  </option>
                ))}
              </select>
              <input
                aria-label="REST 请求路径"
                className="db-es-rest-path"
                value={restPath}
                placeholder="/_cluster/health 或 /orders/_doc/1"
                disabled={loadingRest}
                onChange={(e) => {
                  setRestPath(e.currentTarget.value);
                  setError('');
                }}
              />
              <button
                type="submit"
                className={`db-tb-btn ${restMethod === 'DELETE' ? 'is-danger' : 'is-primary'}`}
                disabled={loadingRest || Boolean(restPathIssue) || (connection.readOnly && ES_WRITE_METHODS.has(restMethod))}
              >
                {loadingRest ? <Spinner /> : <Send size={13} aria-hidden="true" />}
                发送请求
              </button>
            </div>
            {restPathIssue && <small className="db-field-error">{restPathIssue}</small>}

            <label className="db-field">
              <span>请求体 JSON（仅 POST / PUT / DELETE 可选携带）</span>
              <textarea
                aria-label="REST 请求体 JSON"
                className="db-es-textarea"
                rows={6}
                spellCheck={false}
                disabled={loadingRest || restMethod === 'GET' || restMethod === 'HEAD'}
                placeholder={restMethod === 'GET' || restMethod === 'HEAD' ? '当前 HTTP 方法不携带请求体' : '{ "query": { "match_all": {} } }'}
                value={restBody}
                onChange={(e) => setRestBody(e.currentTarget.value)}
              />
            </label>
          </form>

          {restResult && (
            <div className="db-es-rest-response">
              <div className="db-pane-toolbar">
                <div className="db-toolbar-group">
                  <Badge tone={restResult.statusCode < 300 ? 'good' : restResult.statusCode < 500 ? 'warn' : 'error'}>
                    HTTP {restResult.statusCode}
                  </Badge>
                  <Badge tone="neutral">{restResult.elapsedMs} ms</Badge>
                  {restResult.truncated && <Badge tone="warn">响应超出单帧上限，已安全截断</Badge>}
                </div>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => void copyText('rest', prettyPrintJson(restResult.bodyJson))}
                >
                  {copiedKey === 'rest' ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                  {copiedKey === 'rest' ? '已复制' : '复制响应'}
                </button>
              </div>
              <pre className="db-ddl-pre" aria-label="REST 响应结果">
                {prettyPrintJson(restResult.bodyJson) || '(空响应体)'}
              </pre>
            </div>
          )}
        </div>
      )}

      {/* Mandatory second confirmation modal for HTTP DELETE */}
      {deleteConfirmOpen && (
        <Modal
          title="确认执行 Elasticsearch DELETE 请求"
          description="高危破坏性操作：DELETE 请求可能永久删除索引、别名或文档数据，且无法撤销。"
          onDismiss={() => setDeleteConfirmOpen(false)}
          busy={loadingRest}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">
              <AlertTriangle size={15} aria-hidden="true" />
              即将向 <code>{endpointText}</code> 发送 <code>DELETE {restPath.trim()}</code>
            </Notice>
            <dl className="review-data">
              <div><dt>目标连接</dt><dd>{connection.name}</dd></div>
              <div><dt>请求方法</dt><dd><code>DELETE</code></dd></div>
              <div><dt>目标路径</dt><dd><code>{restPath.trim()}</code></dd></div>
            </dl>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={loadingRest} onClick={() => setDeleteConfirmOpen(false)}>
              取消
            </button>
            <button
              type="button"
              className="rd-button danger"
              disabled={loadingRest}
              onClick={() => void executeRestRequest(true)}
            >
              {loadingRest ? <Spinner /> : null}
              确认执行 DELETE
            </button>
          </footer>
        </Modal>
      )}
    </section>
  );
}
