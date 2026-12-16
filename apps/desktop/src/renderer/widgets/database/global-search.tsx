import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ArrowUpRight, Code2, Columns3, Database, Key, Search, Square, Table2,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbSearchDoneEventData,
  DbSearchHit,
  DbSearchHitKind,
  DbSearchMatchMode,
  DbSearchScope,
} from '@relaydock/protocol';
import { dbSearchHitKinds, dbSearchMatchModes, dbSearchScopes } from '@relaydock/protocol';
import { faultText } from '../../core';
import { Badge, EmptyState, Notice, Spinner } from '../../ui';
import {
  DB_ENV_META,
  DB_OBJECT_KIND_LABELS,
  DB_SEARCH_HIT_KIND_LABELS,
  DB_SEARCH_MATCH_MODE_LABELS,
  DB_SEARCH_SCOPE_LABELS,
  getEngineMeta,
} from './utils';

import type { DbGlobalSearchSnapshot } from './store';

export interface DbGlobalSearchPaneProps {
  api: Bridge;
  connections: DbConnection[];
  defaultConnectionIds?: string[];
  initialQuery?: string;
  initialSnapshot?: DbGlobalSearchSnapshot;
  onSnapshotChange?: (snapshot: DbGlobalSearchSnapshot) => void;
  onJumpToHit: (hit: DbSearchHit, searchQuery: string) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

/**
 * Safely render snippet with highlighted matches using pure React text nodes.
 */
function HighlightedSnippet({
  text,
  query,
  matchMode,
  caseSensitive,
}: {
  text: string;
  query: string;
  matchMode: DbSearchMatchMode;
  caseSensitive: boolean;
}) {
  if (!query || !text) return <>{text}</>;
  if (matchMode === 'regex') {
    try {
      const re = new RegExp(`(${query})`, caseSensitive ? 'g' : 'gi');
      const parts = text.split(re);
      if (parts.length <= 1) return <>{text}</>;
      return (
        <>
          {parts.map((part, idx) =>
            idx % 2 === 1 ? <mark key={idx} className="db-search-mark">{part}</mark> : <span key={idx}>{part}</span>,
          )}
        </>
      );
    } catch {
      return <>{text}</>;
    }
  }
  const haystack = caseSensitive ? text : text.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  if (!needle) return <>{text}</>;
  const nodes: Array<{ text: string; hit: boolean }> = [];
  let cursor = 0;
  while (cursor < text.length) {
    const idx = haystack.indexOf(needle, cursor);
    if (idx < 0) {
      nodes.push({ text: text.slice(cursor), hit: false });
      break;
    }
    if (idx > cursor) nodes.push({ text: text.slice(cursor, idx), hit: false });
    nodes.push({ text: text.slice(idx, idx + needle.length), hit: true });
    cursor = idx + needle.length;
  }
  return (
    <>
      {nodes.map((seg, idx) =>
        seg.hit ? <mark key={idx} className="db-search-mark">{seg.text}</mark> : <span key={idx}>{seg.text}</span>,
      )}
    </>
  );
}

function formatPrimaryKey(pk?: Record<string, unknown>): string {
  if (!pk) return '';
  return Object.entries(pk)
    .map(([k, v]) => `${k}=${v === null ? 'NULL' : String(v)}`)
    .join(', ');
}

function hitKindIcon(kind: DbSearchHitKind) {
  if (kind === 'redis_key') return <Key size={12} aria-hidden="true" />;
  if (kind === 'column') return <Columns3 size={12} aria-hidden="true" />;
  if (kind === 'source') return <Code2 size={12} aria-hidden="true" />;
  if (kind === 'data') return <Table2 size={12} aria-hidden="true" />;
  return <Database size={12} aria-hidden="true" />;
}

export function DbGlobalSearchPane({
  api,
  connections,
  defaultConnectionIds,
  initialQuery = '',
  initialSnapshot,
  onSnapshotChange,
  onJumpToHit,
  onLog,
}: DbGlobalSearchPaneProps) {
  const [selectedConnIds, setSelectedConnIds] = useState<string[]>(() => {
    if (initialSnapshot?.selectedConnIds && initialSnapshot.selectedConnIds.length > 0) {
      return initialSnapshot.selectedConnIds.filter((id) => connections.some((c) => c.id === id));
    }
    if (defaultConnectionIds && defaultConnectionIds.length > 0) {
      return defaultConnectionIds.filter((id) => connections.some((c) => c.id === id));
    }
    return connections.map((c) => c.id);
  });
  const [query, setQuery] = useState(initialSnapshot?.query ?? initialQuery);
  const [lastExecutedQuery, setLastExecutedQuery] = useState(initialSnapshot?.lastExecutedQuery ?? '');
  const [scope, setScope] = useState<DbSearchScope>(initialSnapshot?.scope ?? 'both');
  const [matchMode, setMatchMode] = useState<DbSearchMatchMode>(initialSnapshot?.matchMode ?? 'contains');
  const [caseSensitive, setCaseSensitive] = useState(initialSnapshot?.caseSensitive ?? false);
  const [maxHits, setMaxHits] = useState(initialSnapshot?.maxHits ?? 200);
  const [databasesText, setDatabasesText] = useState(initialSnapshot?.databasesText ?? '');
  const [hitKindFilter, setHitKindFilter] = useState<'all' | DbSearchHitKind>('all');

  const [searching, setSearching] = useState(false);
  const [hits, setHits] = useState<DbSearchHit[]>(() => initialSnapshot?.hits ?? []);
  const [doneInfo, setDoneInfo] = useState<DbSearchDoneEventData | undefined>(() => initialSnapshot?.doneInfo);
  const [error, setError] = useState('');

  const onSnapshotChangeRef = useRef(onSnapshotChange);
  onSnapshotChangeRef.current = onSnapshotChange;

  useEffect(() => {
    onSnapshotChangeRef.current?.({
      selectedConnIds,
      query,
      lastExecutedQuery,
      scope,
      matchMode,
      caseSensitive,
      maxHits,
      databasesText,
      hits,
      doneInfo,
    });
  }, [caseSensitive, databasesText, doneInfo, hits, lastExecutedQuery, matchMode, maxHits, query, scope, selectedConnIds]);

  const activeSearchIdRef = useRef<string | undefined>(undefined);
  const pendingHitsRef = useRef<Map<string, DbSearchHit[]>>(new Map());
  const pendingDoneRef = useRef<Map<string, DbSearchDoneEventData>>(new Map());

  const applySearchDone = useCallback((done: DbSearchDoneEventData) => {
    activeSearchIdRef.current = undefined;
    setSearching(false);
    setDoneInfo(done);
    if (done.status === 'failed' && done.errorMessage) {
      setError(done.errorMessage);
    }
    onLog?.(
      done.status === 'failed' ? 'error' : 'info',
      '全局搜索',
      done.status === 'cancelled'
        ? `搜索已中止（已命中 ${done.totalHits} 条）`
        : `搜索完成：命中 ${done.totalHits} 条（扫描 ${done.scannedConnections} 连接 / ${done.scannedObjects} 对象，${done.elapsedMs} ms）`,
    );
  }, [onLog]);

  useEffect(() => {
    const off = api.subscribe((event) => {
      if (event.topic === 'db.search.hit' && event.data && typeof event.data === 'object') {
        const hit = event.data as DbSearchHit;
        if (activeSearchIdRef.current && hit.searchId === activeSearchIdRef.current) {
          setHits((prev) => [...prev, hit]);
        } else {
          const list = pendingHitsRef.current.get(hit.searchId) ?? [];
          list.push(hit);
          pendingHitsRef.current.set(hit.searchId, list);
        }
      } else if (event.topic === 'db.search.done' && event.data && typeof event.data === 'object') {
        const done = event.data as DbSearchDoneEventData;
        if (activeSearchIdRef.current && done.searchId === activeSearchIdRef.current) {
          applySearchDone(done);
        } else {
          pendingDoneRef.current.set(done.searchId, done);
        }
      }
    });
    return () => {
      off();
      const running = activeSearchIdRef.current;
      if (running) {
        activeSearchIdRef.current = undefined;
        void api.call('db.search.cancel', { searchId: running }).catch(() => {});
      }
    };
  }, [api, applySearchDone]);

  async function startSearch(event?: FormEvent) {
    event?.preventDefault();
    const trimmed = query.trim();
    if (!trimmed) {
      setError('请输入要搜索的关键词或表达式。');
      return;
    }
    if (selectedConnIds.length === 0) {
      setError('请至少选择一个数据库连接。');
      return;
    }
    // Cancel any previous running search first
    if (activeSearchIdRef.current) {
      const prevId = activeSearchIdRef.current;
      activeSearchIdRef.current = undefined;
      void api.call('db.search.cancel', { searchId: prevId }).catch(() => {});
    }

    setError('');
    setHits([]);
    setDoneInfo(undefined);
    setSearching(true);
    setLastExecutedQuery(trimmed);

    const databases = databasesText
      .split(/[,，]/)
      .map((d) => d.trim())
      .filter(Boolean);

    try {
      const res = await api.call('db.search.start', {
        connectionIds: selectedConnIds,
        scope,
        query: trimmed,
        matchMode,
        caseSensitive,
        ...(databases.length > 0 ? { databases } : {}),
        maxHits: Math.max(1, Math.min(10_000, Math.round(maxHits) || 200)),
      });
      const sid = res.searchId;
      activeSearchIdRef.current = sid;

      const bufferedHits = pendingHitsRef.current.get(sid);
      if (bufferedHits && bufferedHits.length > 0) {
        pendingHitsRef.current.delete(sid);
        setHits((prev) => [...prev, ...bufferedHits]);
      }
      const bufferedDone = pendingDoneRef.current.get(sid);
      if (bufferedDone) {
        pendingDoneRef.current.delete(sid);
        applySearchDone(bufferedDone);
      }
    } catch (cause) {
      setSearching(false);
      setError(faultText(cause));
    }
  }

  async function stopSearch() {
    const sid = activeSearchIdRef.current;
    if (!sid) return;
    try {
      await api.call('db.search.cancel', { searchId: sid });
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function toggleConnection(id: string) {
    setSelectedConnIds((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  }

  const hitCountsByKind = useMemo(() => {
    const counts: Record<DbSearchHitKind, number> = {
      object: 0,
      column: 0,
      source: 0,
      data: 0,
      redis_key: 0,
    };
    for (const h of hits) counts[h.hitKind] = (counts[h.hitKind] ?? 0) + 1;
    return counts;
  }, [hits]);

  const visibleHits = useMemo(
    () => (hitKindFilter === 'all' ? hits : hits.filter((h) => h.hitKind === hitKindFilter)),
    [hitKindFilter, hits],
  );

  // Group hits by Connection -> HitKind
  const groupedHits = useMemo(() => {
    const byConn = new Map<string, {
      connectionId: string;
      connectionName: string;
      engine: DbSearchHit['engine'];
      byKind: Map<DbSearchHitKind, DbSearchHit[]>;
      total: number;
    }>();
    for (const hit of visibleHits) {
      let group = byConn.get(hit.connectionId);
      if (!group) {
        group = {
          connectionId: hit.connectionId,
          connectionName: hit.connectionName,
          engine: hit.engine,
          byKind: new Map(),
          total: 0,
        };
        byConn.set(hit.connectionId, group);
      }
      group.total += 1;
      const list = group.byKind.get(hit.hitKind) ?? [];
      list.push(hit);
      group.byKind.set(hit.hitKind, list);
    }
    return [...byConn.values()];
  }, [visibleHits]);

  if (connections.length === 0) {
    return (
      <div className="db-p3-pane">
        <div className="db-pad">
          <EmptyState icon={<Search size={22} />} title="暂无可搜索的数据库连接">
            请先新建数据库连接后再使用全局对象与数据搜索。
          </EmptyState>
        </div>
      </div>
    );
  }

  return (
    <div className="db-p3-pane">
      {/* Top Search Bar */}
      <form className="db-search-header" onSubmit={(e) => void startSearch(e)}>
        <div className="db-search-main-row">
          <label className="rd-search db-search-input-box">
            <Search size={15} aria-hidden="true" />
            <input
              aria-label="全局搜索关键词"
              placeholder="输入表名、列名、源码片段、数据内容或 Redis Key…"
              value={query}
              onChange={(e) => setQuery(e.currentTarget.value)}
            />
          </label>
          {searching ? (
            <button type="button" className="db-tb-btn is-danger" onClick={() => void stopSearch()}>
              <Square size={13} aria-hidden="true" />停止搜索
            </button>
          ) : (
            <button type="submit" className="db-tb-btn is-primary" disabled={!query.trim() || selectedConnIds.length === 0}>
              <Search size={13} aria-hidden="true" />开始搜索
            </button>
          )}
        </div>

        <div className="db-search-options-row">
          <div className="db-toolbar-group" role="group" aria-label="搜索范围">
            <span className="db-muted-chip">范围：</span>
            {dbSearchScopes.map((sc) => (
              <button
                key={sc}
                type="button"
                className={`db-seg-btn${scope === sc ? ' is-active' : ''}`}
                onClick={() => setScope(sc)}
              >
                {DB_SEARCH_SCOPE_LABELS[sc]}
              </button>
            ))}
          </div>

          <div className="db-toolbar-group">
            <label className="db-inline-num-field">
              <span>匹配模式</span>
              <select
                aria-label="匹配模式"
                value={matchMode}
                onChange={(e) => setMatchMode(e.currentTarget.value as DbSearchMatchMode)}
              >
                {dbSearchMatchModes.map((m) => (
                  <option key={m} value={m}>{DB_SEARCH_MATCH_MODE_LABELS[m]}</option>
                ))}
              </select>
            </label>

            <label className="rd-check">
              <input type="checkbox" checked={caseSensitive} onChange={(e) => setCaseSensitive(e.currentTarget.checked)} />
              区分大小写
            </label>

            <label className="db-inline-num-field">
              <span>最大命中数</span>
              <input
                type="number"
                aria-label="最大命中数"
                min={1}
                max={10000}
                value={maxHits}
                onChange={(e) => setMaxHits(Math.max(1, Math.min(10000, Number(e.currentTarget.value) || 200)))}
              />
            </label>

            <label className="db-inline-num-field">
              <span>限定库（可选）</span>
              <input
                aria-label="限定数据库列表"
                placeholder="逗号分隔"
                value={databasesText}
                onChange={(e) => setDatabasesText(e.currentTarget.value)}
              />
            </label>
          </div>
        </div>

        {/* Multi-Connection Selector */}
        <div className="db-search-conns-row">
          <span className="db-muted-chip">目标连接（{selectedConnIds.length}/{connections.length}）：</span>
          <button type="button" className="db-inline-link" onClick={() => setSelectedConnIds(connections.map((c) => c.id))}>全选</button>
          <button type="button" className="db-inline-link" onClick={() => setSelectedConnIds([])}>清空</button>
          <div className="db-p3-table-chips">
            {connections.map((conn) => {
              const checked = selectedConnIds.includes(conn.id);
              return (
                <label key={conn.id} className={`db-p3-chip${checked ? ' is-selected' : ''}`}>
                  <input type="checkbox" checked={checked} onChange={() => toggleConnection(conn.id)} />
                  <span>{conn.name}</span>
                  <small>{getEngineMeta(conn.engine).shortLabel}</small>
                  <Badge tone={DB_ENV_META[conn.envTag].badgeTone}>{DB_ENV_META[conn.envTag].label}</Badge>
                </label>
              );
            })}
          </div>
        </div>
      </form>

      {/* Status & Kind Filter Strip */}
      <div className="db-search-status-bar">
        <div className="db-toolbar-group">
          {searching && <Spinner />}
          <Badge tone={searching ? 'info' : doneInfo?.status === 'failed' ? 'error' : doneInfo?.status === 'cancelled' ? 'warn' : 'good'}>
            {searching
              ? '异步搜索中…'
              : doneInfo
                ? doneInfo.status === 'cancelled'
                  ? '已中止'
                  : doneInfo.status === 'failed'
                    ? '搜索失败'
                    : '搜索完成'
                : '就绪'}
          </Badge>
          <span>命中 <strong>{hits.length}</strong> 条</span>
          {doneInfo && (
            <span className="db-muted-chip">
              已扫描 {doneInfo.scannedConnections} 连接 / {doneInfo.scannedObjects} 对象 · {doneInfo.elapsedMs} ms
            </span>
          )}
          {doneInfo?.truncated && <Badge tone="warn">已达最大命中数上限（已截断）</Badge>}
        </div>

        <div className="db-toolbar-group" role="tablist" aria-label="按命中类型筛选">
          <button
            type="button"
            className={`db-seg-btn${hitKindFilter === 'all' ? ' is-active' : ''}`}
            onClick={() => setHitKindFilter('all')}
          >
            全部 ({hits.length})
          </button>
          {dbSearchHitKinds.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`db-seg-btn${hitKindFilter === kind ? ' is-active' : ''}`}
              onClick={() => setHitKindFilter(kind)}
            >
              {DB_SEARCH_HIT_KIND_LABELS[kind]} ({hitCountsByKind[kind]})
            </button>
          ))}
        </div>
      </div>

      {/* Results List Grouped by Connection & HitKind */}
      <div className="db-p3-scroll">
        {doneInfo?.warnings && doneInfo.warnings.length > 0 && (
          <Notice tone="warn">{doneInfo.warnings.join('；')}</Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}

        {groupedHits.length === 0 ? (
          <div className="db-pad">
            <EmptyState icon={<Search size={20} />} title={searching ? '正在流式检索中…' : doneInfo ? '未找到匹配结果' : '跨连接全局搜索'}>
              {searching
                ? '命中结果将实时流式追加到下方，您可随时点击「停止搜索」。'
                : '支持异步跨库检索表/视图/列/源码定义、表数据行内容与 Redis Key，点击任意命中项即可直达定位。'}
            </EmptyState>
          </div>
        ) : (
          <div className="db-search-groups">
            {groupedHits.map((group) => (
              <section key={group.connectionId} className="db-p3-card">
                <div className="db-p3-card-head">
                  <div className="db-toolbar-group">
                    <Database size={14} aria-hidden="true" />
                    <strong>{group.connectionName}</strong>
                    <Badge tone="neutral">{getEngineMeta(group.engine).shortLabel}</Badge>
                    <Badge tone="info">{group.total} 条命中</Badge>
                  </div>
                </div>

                {[...group.byKind.entries()].map(([kind, list]) => (
                  <div key={kind} className="db-search-kind-block">
                    <div className="db-search-kind-head">
                      {hitKindIcon(kind)}
                      <strong>{DB_SEARCH_HIT_KIND_LABELS[kind]}</strong>
                      <small>({list.length})</small>
                    </div>
                    <ul className="db-search-hit-list">
                      {list.map((hit, idx) => {
                        const location = [hit.database, hit.schema, hit.objectName].filter(Boolean).join('.');
                        const pkLabel = formatPrimaryKey(hit.primaryKey);
                        const actionLabel =
                          hit.hitKind === 'redis_key'
                            ? '打开 Redis Key'
                            : hit.hitKind === 'data'
                              ? '直达数据网格'
                              : '打开对象';
                        return (
                          <li key={`${hit.connectionId}-${hit.hitKind}-${location}-${hit.columnName ?? ''}-${idx}`}>
                            <button
                              type="button"
                              className="db-search-hit-row"
                              onClick={() => onJumpToHit(hit, lastExecutedQuery || query.trim())}
                            >
                              <div className="db-search-hit-main">
                                <div className="db-search-hit-title">
                                  <code>{location}</code>
                                  {hit.columnName && <Badge tone="info">列: {hit.columnName}</Badge>}
                                  {hit.objectKind && <Badge tone="neutral">{DB_OBJECT_KIND_LABELS[hit.objectKind]}</Badge>}
                                  {pkLabel && <Badge tone="warn">PK: {pkLabel}</Badge>}
                                </div>
                                <div className="db-search-hit-snippet">
                                  <HighlightedSnippet
                                    text={hit.snippet}
                                    query={lastExecutedQuery || query.trim()}
                                    matchMode={matchMode}
                                    caseSensitive={caseSensitive}
                                  />
                                </div>
                              </div>
                              <span className="db-search-hit-jump">
                                {actionLabel} <ArrowUpRight size={13} aria-hidden="true" />
                              </span>
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  </div>
                ))}
              </section>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
