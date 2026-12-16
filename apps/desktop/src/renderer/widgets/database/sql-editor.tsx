import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, BarChart3, BookMarked, BookmarkPlus, Check, ChevronDown, ChevronRight, Code2, Copy,
  Edit3, FileDown, FileUp, GitBranch, Layers, Lock, Play, Plus, RotateCcw, Save, Search,
  Sparkles, Square, Table2, Trash2, TreePine, Wand2, X,
} from 'lucide-react';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { autocompletion } from '@codemirror/autocomplete';
import { MariaSQL, MySQL, PostgreSQL, SQLite, StandardSQL, sql as sqlLang } from '@codemirror/lang-sql';
import type { SQLNamespace } from '@codemirror/lang-sql';
import { json as jsonLang } from '@codemirror/lang-json';
import { format as formatSqlLib } from 'sql-formatter';
import type { SqlLanguage } from 'sql-formatter';
import type {
  Bridge,
  DbCellValue,
  DbCompletionIndex,
  DbConnection,
  DbEngine,
  DbExplainNode,
  DbQueryDoneEventData,
  DbQueryExplainResult,
  DbQueryNoticeEventData,
  DbQueryResultMeta,
  DbQuerySnippet,
  DbSessionSummary,
} from '@relaydock/protocol';
import { extractFaultCode, faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import { VisualQueryBuilder } from './query-builder';
import type { DbBiSeedFromSql } from './types';
import {
  bindNamedSqlParams,
  cellDisplaySummary,
  DB_ENV_META,
  extractCurrentStatement,
  extractNamedSqlParams,
  getEngineMeta,
  isDangerousConfirmationError,
  isLobRef,
  type BoundSqlParamValue,
} from './utils';

interface ResultSetState {
  resultIndex: number;
  meta: DbQueryResultMeta;
  rows: DbCellValue[][];
  cursorId?: string;
  hasMore: boolean;
  totalRowsHint?: number;
  edits: Record<number, Record<number, DbCellValue>>;
}

function isFullTableScanNode(node: DbExplainNode): boolean {
  if (node.fullTableScan) return true;
  const text = `${node.operation} ${node.accessType ?? ''}`;
  return /\b(seq scan|all|scan table|table scan|full table scan)\b/i.test(text);
}

function findMaxExplainCost(nodes: DbExplainNode[]): number {
  let max = 0;
  for (const n of nodes) {
    if (typeof n.cost === 'number' && n.cost > max) max = n.cost;
    if (n.children?.length) {
      const childMax = findMaxExplainCost(n.children);
      if (childMax > max) max = childMax;
    }
  }
  return max;
}

function ExplainPlanTreeNode({ node, depth = 0, maxCost }: { node: DbExplainNode; depth?: number; maxCost: number }) {
  const [expanded, setExpanded] = useState(true);
  const fullScan = isFullTableScanNode(node);
  const highCost = typeof node.cost === 'number' && (node.cost >= 1000 || (maxCost >= 200 && node.cost >= maxCost * 0.7));
  const hasChildren = Boolean(node.children && node.children.length > 0);

  return (
    <li className="db-explain-tree-item">
      <div
        className={`db-explain-node${fullScan ? ' is-full-scan' : ''}${highCost ? ' is-high-cost' : ''}`}
        style={{ marginInlineStart: `${depth * 18}px` }}
      >
        <div className="db-explain-node-head">
          {hasChildren ? (
            <button type="button" className="db-icon-btn" aria-label={expanded ? '折叠计划节点' : '展开计划节点'} onClick={() => setExpanded((v) => !v)}>
              {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            </button>
          ) : <span className="db-tree-spacer" />}
          <strong>{node.operation}</strong>
          {node.relation && <Badge tone="info">{node.relation}</Badge>}
          {node.accessType && <Badge tone="neutral">{node.accessType}</Badge>}
          {node.indexName && <Badge tone="good">索引: {node.indexName}</Badge>}
          {fullScan && <Badge tone="error"><AlertTriangle size={11} aria-hidden="true" />全表扫描</Badge>}
          {highCost && <Badge tone="warn">高成本</Badge>}
        </div>
        <div className="db-explain-node-meta">
          {node.estimatedRows !== undefined && <span>预估行数: <code>{node.estimatedRows}</code></span>}
          {node.actualRows !== undefined && <span>实际行数: <code>{node.actualRows}</code></span>}
          {node.cost !== undefined && <span>成本: <code>{node.cost}</code></span>}
          {node.actualTimeMs !== undefined && <span>耗时: <code>{node.actualTimeMs} ms</code></span>}
          {node.extra && <span className="db-muted-chip">{node.extra}</span>}
        </div>
      </div>
      {hasChildren && expanded && (
        <ul className="db-explain-tree-list">
          {node.children!.map((child) => (
            <ExplainPlanTreeNode key={child.id} node={child} depth={depth + 1} maxCost={maxCost} />
          ))}
        </ul>
      )}
    </li>
  );
}

function dialectForEngine(engine: DbEngine) {
  switch (engine) {
    case 'mysql':
    case 'tidb':
    case 'oceanbase_mysql':
      return MySQL;
    case 'mariadb':
      return MariaSQL;
    case 'postgresql':
    case 'kingbase':
    case 'opengauss':
      return PostgreSQL;
    case 'sqlite':
      return SQLite;
    default:
      return StandardSQL;
  }
}

function formatSqlLocally(sqlText: string, engine: DbEngine): string {
  const languageMap: Partial<Record<DbEngine, SqlLanguage>> = {
    mysql: 'mysql',
    mariadb: 'mariadb',
    tidb: 'mysql',
    oceanbase_mysql: 'mysql',
    postgresql: 'postgresql',
    kingbase: 'postgresql',
    opengauss: 'postgresql',
    sqlite: 'sqlite',
    mssql: 'transactsql',
    oracle: 'plsql',
    oceanbase_oracle: 'plsql',
    dm: 'plsql',
  };
  return formatSqlLib(sqlText, {
    language: languageMap[engine] ?? 'sql',
    tabWidth: 2,
    keywordCase: 'upper',
  });
}

function buildSqlNamespace(index?: DbCompletionIndex): SQLNamespace | undefined {
  if (!index || index.tables.length === 0) return undefined;
  const ns: Record<string, string[]> = {};
  for (const tbl of index.tables) {
    ns[tbl.name] = tbl.columns.map((c) => c.name);
    if (tbl.schema) {
      ns[`${tbl.schema}.${tbl.name}`] = tbl.columns.map((c) => c.name);
    }
  }
  return ns;
}

const editorBaseTheme = EditorView.theme({
  '&': {
    height: '100%',
    fontSize: '13px',
    fontFamily: 'var(--mono)',
    backgroundColor: 'var(--field)',
    color: 'var(--text)',
  },
  '.cm-scroller': { overflow: 'auto', fontFamily: 'var(--mono)' },
  '.cm-content': { caretColor: 'var(--accent)', padding: '8px 0' },
  '.cm-gutters': {
    backgroundColor: 'var(--chrome)',
    color: 'var(--quiet)',
    borderRight: '1px solid var(--divider)',
  },
  '.cm-activeLine': { backgroundColor: 'color-mix(in srgb, var(--accent) 8%, transparent)' },
  '.cm-activeLineGutter': { backgroundColor: 'color-mix(in srgb, var(--accent) 12%, var(--chrome))' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 28%, transparent)',
  },
});

export interface DbSqlEditorProps {
  api: Bridge;
  connections: DbConnection[];
  connection: DbConnection;
  session?: DbSessionSummary;
  database?: string;
  schema?: string;
  sql: string;
  savedQueryId?: string;
  snippets: DbQuerySnippet[];
  snippetsOpen?: boolean;
  initialMode?: 'sql' | 'builder';
  onChangeSql: (nextSql: string) => void;
  onChangeTarget: (connectionId: string, database?: string) => void;
  onEnsureSession: (connectionId?: string, database?: string) => Promise<DbSessionSummary>;
  onSessionChange: (session: DbSessionSummary) => void;
  onRefreshSnippets: () => void;
  onSavedQueryCreated: (savedId: string, title: string) => void;
  onOpenSqlFileJob?: (token: string, name: string) => void;
  onGenerateChart?: (seed: Omit<DbBiSeedFromSql, 'nonce'>) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbSqlEditor({
  api,
  connections,
  connection,
  session,
  database,
  schema,
  sql,
  savedQueryId,
  snippets,
  snippetsOpen: initialSnippetsOpen = false,
  initialMode = 'sql',
  onChangeSql,
  onChangeTarget,
  onEnsureSession,
  onSessionChange,
  onRefreshSnippets,
  onSavedQueryCreated,
  onOpenSqlFileJob,
  onGenerateChart,
  onLog,
}: DbSqlEditorProps) {
  const editorHostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompartmentRef = useRef(new Compartment());
  const latestSqlRef = useRef(sql);
  const onChangeSqlRef = useRef(onChangeSql);
  onChangeSqlRef.current = onChangeSql;

  const [editorMode, setEditorMode] = useState<'sql' | 'builder'>(initialMode);
  const [databases, setDatabases] = useState<string[]>([]);
  const [completionIndex, setCompletionIndex] = useState<DbCompletionIndex>();
  const [snippetsOpen, setSnippetsOpen] = useState(initialSnippetsOpen);
  const [snippetFilter, setSnippetFilter] = useState('');
  const [creatingSnippet, setCreatingSnippet] = useState(false);
  const [editingSnippetId, setEditingSnippetId] = useState<string>();
  const [newSnippetTitle, setNewSnippetTitle] = useState('');
  const [newSnippetCat, setNewSnippetCat] = useState('自定义');
  const [newSnippetDesc, setNewSnippetDesc] = useState('');
  const [newSnippetBody, setNewSnippetBody] = useState('');

  const [running, setRunning] = useState(false);
  const [activeExecId, setActiveExecId] = useState<string>();
  const [resultSets, setResultSets] = useState<ResultSetState[]>([]);
  const [notices, setNotices] = useState<DbQueryNoticeEventData[]>([]);
  const [doneInfo, setDoneInfo] = useState<DbQueryDoneEventData>();
  const [explainResult, setExplainResult] = useState<DbQueryExplainResult>();
  const [explainViewMode, setExplainViewMode] = useState<'tree' | 'table' | 'raw'>('tree');
  const [explainAnalyze, setExplainAnalyze] = useState(false);
  const [activeResultTab, setActiveResultTab] = useState<string>('messages');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [txBusy, setTxBusy] = useState(false);
  const [savingResult, setSavingResult] = useState(false);

  const [paramModal, setParamModal] = useState<{
    sqlText: string;
    names: string[];
    values: Record<string, BoundSqlParamValue>;
  }>();
  const [dangerConfirm, setDangerConfirm] = useState<{
    sqlText: string;
    reasons: string[];
    statements: string[];
  }>();
  const [saveQueryModalOpen, setSaveQueryModalOpen] = useState(false);
  const [saveQueryTitle, setSaveQueryTitle] = useState('');
  const [saveQueryFolder, setSaveQueryFolder] = useState('默认');

  const activeExecIdRef = useRef<string | undefined>(undefined);
  activeExecIdRef.current = activeExecId;
  const executingRef = useRef(false);
  const earlyEventsRef = useRef<Map<string, Array<{ topic: string; data: unknown }>>>(new Map());

  const envMeta = DB_ENV_META[connection.envTag];
  const readOnly = Boolean(connection.readOnly || session?.readOnly);

  // Mount CodeMirror 6 once
  useEffect(() => {
    const container = editorHostRef.current;
    if (!container) return;

    const state = EditorState.create({
      doc: latestSqlRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        highlightSelectionMatches(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        autocompletion(),
        editorBaseTheme,
        EditorView.contentAttributes.of({ 'aria-label': 'SQL 编辑器' }),
        langCompartmentRef.current.of(
          connection.engine === 'mongodb'
            ? jsonLang()
            : sqlLang({ dialect: dialectForEngine(connection.engine), upperCaseKeywords: true }),
        ),
        keymap.of([
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const next = update.state.doc.toString();
            latestSqlRef.current = next;
            onChangeSqlRef.current(next);
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: container });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, []);

  // Sync external SQL changes (e.g. from query history backfill or formatting) into CodeMirror
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const currentDoc = view.state.doc.toString();
    if (sql !== currentDoc) {
      latestSqlRef.current = sql;
      view.dispatch({
        changes: { from: 0, to: currentDoc.length, insert: sql },
      });
    }
  }, [sql]);

  // Reconfigure SQL dialect & dynamic Schema completions
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const ext = connection.engine === 'mongodb'
      ? jsonLang()
      : sqlLang({
          dialect: dialectForEngine(connection.engine),
          schema: buildSqlNamespace(completionIndex),
          defaultSchema: schema,
          upperCaseKeywords: true,
        });
    view.dispatch({
      effects: langCompartmentRef.current.reconfigure(ext),
    });
  }, [completionIndex, connection.engine, schema]);

  // Load databases & completion index for current connection
  useEffect(() => {
    let live = true;
    api.call('db.meta.listObjects', {
      connectionId: connection.id,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      kind: 'database',
    })
      .then((res) => { if (live) setDatabases((res.items ?? []).map((i) => i.name)); })
      .catch(() => { /* Optional database list. */ });

    api.call('db.meta.completionIndex', {
      connectionId: connection.id,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      ...(database ? { database } : {}),
      ...(schema ? { schema } : {}),
    })
      .then((idx) => { if (live) setCompletionIndex(idx); })
      .catch(() => { /* Completion index is optional. */ });
    return () => { live = false; };
  }, [api, connection.id, database, schema, session?.sessionId]);

  const applyQueryEvent = useCallback((topic: string, data: unknown) => {
    if (topic === 'db.query.meta') {
      const meta = data as DbQueryResultMeta;
      setResultSets((prev) => {
        const exists = prev.some((r) => r.resultIndex === meta.resultIndex);
        if (exists) return prev.map((r) => (r.resultIndex === meta.resultIndex ? { ...r, meta } : r));
        return [...prev, { resultIndex: meta.resultIndex, meta, rows: [], hasMore: false, edits: {} }];
      });
      if (meta.hasRows) {
        setActiveResultTab(`res-${meta.resultIndex}`);
      }
    } else if (topic === 'db.query.chunk') {
      const chunk = data as {
        executionId: string;
        resultIndex: number;
        cursorId?: string;
        rows: DbCellValue[][];
        hasMore: boolean;
        totalRowsHint?: number;
      };
      setResultSets((prev) => prev.map((rs) => (
        rs.resultIndex === chunk.resultIndex
          ? {
              ...rs,
              rows: [...rs.rows, ...chunk.rows],
              cursorId: chunk.cursorId ?? rs.cursorId,
              hasMore: chunk.hasMore,
              totalRowsHint: chunk.totalRowsHint ?? rs.totalRowsHint,
            }
          : rs
      )));
    } else if (topic === 'db.query.notice') {
      const note = data as DbQueryNoticeEventData;
      setNotices((prev) => [...prev, note]);
    } else if (topic === 'db.query.done') {
      const done = data as DbQueryDoneEventData;
      setDoneInfo(done);
      setRunning(false);
      executingRef.current = false;
      if (done.status === 'failed') {
        setError(done.errorMessage || 'SQL 执行失败。');
        setActiveResultTab('messages');
        onLog?.('error', connection.name, done.errorMessage || 'SQL 执行失败');
      } else if (done.status === 'cancelled') {
        setFeedback('查询已取消。');
        onLog?.('warn', connection.name, '查询已取消');
      } else {
        setFeedback(`执行完成：${done.statementCount} 条语句，耗时 ${done.elapsedMs} ms${done.affectedRows !== undefined ? `，影响 ${done.affectedRows} 行` : ''}。`);
        onLog?.('success', connection.name, `执行 ${done.statementCount} 条语句完成（${done.elapsedMs} ms）`);
      }
    }
  }, [connection.name, onLog]);

  // Subscribe to streaming query events (including early events arriving before execute() resolves)
  useEffect(() => {
    const off = api.subscribe((event) => {
      if (!event.topic.startsWith('db.query.') || !event.data || typeof event.data !== 'object') return;
      const eid = (event.data as { executionId?: string }).executionId;
      if (!eid) return;
      if (activeExecIdRef.current && eid === activeExecIdRef.current) {
        applyQueryEvent(event.topic, event.data);
      } else if (executingRef.current) {
        const list = earlyEventsRef.current.get(eid) ?? [];
        if (list.length < 200) {
          list.push({ topic: event.topic, data: event.data });
          earlyEventsRef.current.set(eid, list);
        }
      }
    });
    return off;
  }, [api, applyQueryEvent]);

  // Close open cursors on unmount
  const resultSetsRef = useRef(resultSets);
  resultSetsRef.current = resultSets;
  useEffect(() => {
    return () => {
      for (const rs of resultSetsRef.current) {
        if (rs.cursorId) {
          void api.call('db.query.closeCursor', { cursorId: rs.cursorId }).catch(() => {});
        }
      }
    };
  }, [api]);

  function getSelectedOrAllSql(mode: 'auto' | 'all' | 'current'): string {
    const view = viewRef.current;
    const full = view ? view.state.doc.toString() : latestSqlRef.current;
    if (mode === 'all') return full.trim();
    if (view) {
      const sel = view.state.selection.main;
      if (mode === 'auto' && !sel.empty) {
        return view.state.sliceDoc(sel.from, sel.to).trim();
      }
      if (mode === 'current') {
        return extractCurrentStatement(full, sel.head);
      }
    }
    return mode === 'current' ? extractCurrentStatement(full, full.length) : full.trim();
  }

  const executeSql = useCallback(async (sqlText: string, confirmedDangerous = false) => {
    const trimmed = sqlText.trim();
    if (!trimmed) {
      setError('请先输入要执行的 SQL 语句。');
      return;
    }
    // Close any previous cursors
    for (const rs of resultSetsRef.current) {
      if (rs.cursorId) void api.call('db.query.closeCursor', { cursorId: rs.cursorId }).catch(() => {});
    }
    earlyEventsRef.current.clear();
    executingRef.current = true;
    activeExecIdRef.current = undefined;
    setActiveExecId(undefined);
    setRunning(true);
    setError('');
    setFeedback('');
    setResultSets([]);
    setNotices([]);
    setDoneInfo(undefined);

    try {
      const activeSession = session ?? await onEnsureSession(connection.id, database);
      const res = await api.call('db.query.execute', {
        sessionId: activeSession.sessionId,
        sql: trimmed,
        maxRows: 500,
        ...(confirmedDangerous ? { confirmedDangerous: true } : {}),
        ...(database ? { databaseName: database } : {}),
        ...(schema ? { schemaName: schema } : {}),
      });
      if (res.requiresConfirmation) {
        executingRef.current = false;
        setRunning(false);
        setDangerConfirm({
          sqlText: trimmed,
          reasons: res.dangerousReasons ?? ['检测到高危写操作或破坏性 DDL 语句'],
          statements: res.dangerousStatements ?? [trimmed],
        });
        return;
      }
      setActiveExecId(res.executionId);
      activeExecIdRef.current = res.executionId;
      setActiveResultTab('messages');
      const early = earlyEventsRef.current.get(res.executionId);
      if (early && early.length > 0) {
        earlyEventsRef.current.delete(res.executionId);
        for (const item of early) {
          applyQueryEvent(item.topic, item.data);
        }
      }
    } catch (cause) {
      executingRef.current = false;
      setRunning(false);
      const code = extractFaultCode(cause);
      if (!confirmedDangerous && isDangerousConfirmationError(code)) {
        setDangerConfirm({
          sqlText: trimmed,
          reasons: [faultText(cause)],
          statements: [trimmed],
        });
        return;
      }
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', connection.name, msg);
    }
  }, [api, applyQueryEvent, connection.id, connection.name, database, onEnsureSession, onLog, schema, session]);

  const triggerRunSql = useCallback((sqlText: string) => {
    const trimmed = sqlText.trim();
    if (!trimmed) {
      setError('请先输入要执行的 SQL 语句。');
      return;
    }
    const paramNames = extractNamedSqlParams(trimmed);
    if (paramNames.length > 0) {
      const values: Record<string, BoundSqlParamValue> = {};
      for (const p of paramNames) values[p] = { value: '', isNull: false, type: 'auto' };
      setParamModal({ sqlText: trimmed, names: paramNames, values });
      return;
    }
    void executeSql(trimmed, false);
  }, [executeSql]);

  async function cancelQuery() {
    if (!activeExecId) return;
    try {
      await api.call('db.query.cancel', {
        executionId: activeExecId,
        ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      });
      setFeedback('已发送取消查询请求…');
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function runExplain() {
    const targetSql = getSelectedOrAllSql('current');
    if (!targetSql) return;
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession(connection.id, database);
      const res = await api.call('db.query.explain', {
        sessionId: activeSession.sessionId,
        sql: targetSql,
        ...(explainAnalyze ? { analyze: true } : {}),
        format: connection.engine === 'postgresql' ? 'json' : 'tree',
      });
      setExplainResult(res);
      if (res.planNodes && res.planNodes.length > 0) setExplainViewMode('tree');
      else if (res.columns && res.rows && res.rows.length > 0) setExplainViewMode('table');
      else setExplainViewMode('raw');
      setActiveResultTab('explain');
      onLog?.('info', connection.name, `已生成 EXPLAIN${explainAnalyze ? ' ANALYZE' : ''} 执行计划`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function formatEditorSql() {
    const full = viewRef.current ? viewRef.current.state.doc.toString() : latestSqlRef.current;
    if (!full.trim()) return;
    try {
      const formatted = formatSqlLocally(full, connection.engine);
      onChangeSql(formatted);
      setFeedback('已格式化 SQL。');
    } catch {
      try {
        const res = await api.call('db.query.format', { engine: connection.engine, sql: full, indentSpaces: 2, uppercaseKeywords: true });
        onChangeSql(res.sql);
        setFeedback('已通过核心服务格式化 SQL。');
      } catch (cause) {
        setError(faultText(cause));
      }
    }
  }

  async function handleDatabaseSwitch(nextDb: string) {
    onChangeTarget(connection.id, nextDb || undefined);
    if (session && nextDb) {
      try {
        const updated = await api.call('db.session.useDatabase', {
          sessionId: session.sessionId,
          databaseName: nextDb,
        });
        onSessionChange(updated);
      } catch (cause) {
        setError(faultText(cause));
      }
    }
  }

  async function runTxAction(kind: 'begin' | 'commit' | 'rollback') {
    if (txBusy) return;
    setTxBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession(connection.id, database);
      const updated = kind === 'begin'
        ? await api.call('db.session.txBegin', { sessionId: activeSession.sessionId })
        : kind === 'commit'
          ? await api.call('db.session.txCommit', { sessionId: activeSession.sessionId })
          : await api.call('db.session.txRollback', { sessionId: activeSession.sessionId });
      onSessionChange(updated);
      setFeedback(kind === 'begin' ? '已开启事务' : kind === 'commit' ? '已提交事务' : '已回滚事务');
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setTxBusy(false);
    }
  }

  async function fetchMoreRows(rs: ResultSetState) {
    if (!rs.cursorId) return;
    try {
      const chunk = await api.call('db.query.fetchMore', { cursorId: rs.cursorId, maxRows: 500 });
      setResultSets((prev) => prev.map((item) => (
        item.resultIndex === rs.resultIndex
          ? { ...item, rows: [...item.rows, ...chunk.rows], hasMore: chunk.hasMore }
          : item
      )));
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function saveResultEdits(rs: ResultSetState) {
    if (!rs.meta.editable || !rs.meta.editableTable || !session || savingResult) return;
    const { table: tbl, primaryKey, database: tblDb, schema: tblSchema } = rs.meta.editableTable;
    const changes = Object.entries(rs.edits).map(([rowIdxStr, colMap]) => {
      const row = rs.rows[Number(rowIdxStr)] ?? [];
      const key: Record<string, DbCellValue> = {};
      const values: Record<string, DbCellValue> = {};
      rs.meta.columns.forEach((col, ci) => {
        if (primaryKey.includes(col.name)) key[col.name] = row[ci] ?? null;
        if (ci in colMap) values[col.name] = colMap[ci];
      });
      return { op: 'update' as const, key, values };
    });
    if (changes.length === 0) return;
    setSavingResult(true);
    setError('');
    try {
      const res = await api.call('db.data.applyChanges', {
        sessionId: session.sessionId,
        ...(tblDb || database ? { database: tblDb || database } : {}),
        ...(tblSchema || schema ? { schema: tblSchema || schema } : {}),
        table: tbl,
        changes,
        confirmed: true,
      });
      setResultSets((prev) => prev.map((item) => {
        if (item.resultIndex !== rs.resultIndex) return item;
        const nextRows = item.rows.map((row, ri) => {
          const rowEdit = item.edits[ri];
          return rowEdit ? row.map((val, ci) => (ci in rowEdit ? rowEdit[ci] : val)) : row;
        });
        return { ...item, rows: nextRows, edits: {} };
      }));
      setFeedback(`已回写更新 ${res.updated} 行至 ${tbl}。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSavingResult(false);
    }
  }

  async function handleSaveSqlFile() {
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbSqlSave', defaultName: 'query.sql' });
      if (!picked) return;
      const content = viewRef.current ? viewRef.current.state.doc.toString() : latestSqlRef.current;
      await api.call('dialog.export', { token: picked.token, text: content });
      setFeedback(`已保存 SQL 至 ${picked.name}。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleOpenSqlFile() {
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbSqlOpen' });
      if (!picked) return;
      if (onOpenSqlFileJob) {
        onOpenSqlFileJob(picked.token, picked.name);
      } else {
        setFeedback(`已授权文件 ${picked.name}，可通过「运行 SQL 文件」任务流式执行。`);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleSaveFavoriteQuery(e: React.FormEvent) {
    e.preventDefault();
    if (!saveQueryTitle.trim()) return;
    try {
      const content = viewRef.current ? viewRef.current.state.doc.toString() : latestSqlRef.current;
      const saved = await api.call('db.query.saved.save', {
        ...(savedQueryId ? { id: savedQueryId } : {}),
        connectionId: connection.id,
        ...(database ? { databaseName: database } : {}),
        folder: saveQueryFolder.trim() || '默认',
        title: saveQueryTitle.trim(),
        engine: connection.engine,
        sqlText: content,
        isFavorite: true,
      });
      setSaveQueryModalOpen(false);
      onSavedQueryCreated(saved.id, saved.title);
      setFeedback(`已收藏查询「${saved.title}」。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function insertSnippet(body: string) {
    const view = viewRef.current;
    if (!view) {
      onChangeSql(`${latestSqlRef.current}\n${body}`);
      return;
    }
    const sel = view.state.selection.main;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: body },
      selection: { anchor: sel.from + body.length },
    });
    view.focus();
  }

  function openNewSnippetForm() {
    setEditingSnippetId(undefined);
    setNewSnippetTitle('');
    setNewSnippetCat('自定义');
    setNewSnippetDesc('');
    setNewSnippetBody(getSelectedOrAllSql('auto'));
    setCreatingSnippet(true);
  }

  function openEditSnippetForm(item: DbQuerySnippet) {
    setEditingSnippetId(item.id);
    setNewSnippetTitle(item.title);
    setNewSnippetCat(item.category);
    setNewSnippetDesc(item.description);
    setNewSnippetBody(item.body);
    setCreatingSnippet(true);
  }

  async function saveCustomSnippet(e: React.FormEvent) {
    e.preventDefault();
    const body = (newSnippetBody || getSelectedOrAllSql('auto')).trim();
    if (!newSnippetTitle.trim() || !body) return;
    try {
      await api.call('db.query.snippet.save', {
        ...(editingSnippetId ? { id: editingSnippetId } : {}),
        category: newSnippetCat.trim() || '自定义',
        title: newSnippetTitle.trim(),
        engine: connection.engine,
        description: newSnippetDesc.trim() || '自定义 SQL 片段',
        body,
      });
      setEditingSnippetId(undefined);
      setNewSnippetTitle('');
      setNewSnippetDesc('');
      setNewSnippetBody('');
      setCreatingSnippet(false);
      onRefreshSnippets();
      setFeedback(editingSnippetId ? '已更新自定义代码片段。' : '已保存自定义代码片段。');
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function deleteSnippet(id: string) {
    try {
      await api.call('db.query.snippet.delete', { id });
      onRefreshSnippets();
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  const filteredSnippets = useMemo(() => {
    const needle = snippetFilter.trim().toLowerCase();
    return snippets.filter((s) => {
      const engineMatch = s.engine === 'any' || s.engine === connection.engine || (connection.engine === 'mariadb' && s.engine === 'mysql');
      if (!engineMatch) return false;
      if (!needle) return true;
      return `${s.title} ${s.category} ${s.description} ${s.body}`.toLowerCase().includes(needle);
    });
  }, [connection.engine, snippetFilter, snippets]);

  const activeResultSet = resultSets.find((rs) => `res-${rs.resultIndex}` === activeResultTab);
  const maxExplainCost = useMemo(
    () => (explainResult?.planNodes?.length ? findMaxExplainCost(explainResult.planNodes) : 0),
    [explainResult?.planNodes],
  );
  const boundParamPreviewSql = useMemo(
    () => (paramModal ? bindNamedSqlParams(paramModal.sqlText, paramModal.values) : ''),
    [paramModal],
  );

  return (
    <div
      className="db-sql-pane"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
          e.preventDefault();
          triggerRunSql(getSelectedOrAllSql('auto'));
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'r') {
          e.preventDefault();
          triggerRunSql(getSelectedOrAllSql(e.shiftKey ? 'current' : 'auto'));
        }
      }}
    >
      {connection.envTag === 'prod' && (
        <div className="db-prod-ribbon">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>生产环境连接（{connection.name}）· 写操作与破坏性 SQL 将触发安全确认</span>
        </div>
      )}

      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <div className="db-toolbar-group" role="tablist" aria-label="SQL 编辑模式">
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'sql'}
              className={`db-tb-btn${editorMode === 'sql' ? ' is-active' : ''}`}
              onClick={() => setEditorMode('sql')}
            >
              <Code2 size={14} aria-hidden="true" /><span>SQL 编辑器</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={editorMode === 'builder'}
              className={`db-tb-btn${editorMode === 'builder' ? ' is-active' : ''}`}
              onClick={() => setEditorMode('builder')}
            >
              <Layers size={14} aria-hidden="true" /><span>查询创建工具</span>
            </button>
          </div>
          <span className="db-tb-sep" />
          <button
            type="button"
            className="db-tb-btn is-primary"
            disabled={running}
            onClick={() => triggerRunSql(getSelectedOrAllSql('auto'))}
            title="运行全部或已选 SQL (Ctrl+R)"
          >
            {running ? <Spinner /> : <Play size={14} aria-hidden="true" />}
            <span>运行</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            disabled={running}
            onClick={() => triggerRunSql(getSelectedOrAllSql('current'))}
            title="运行光标所在当前语句 (Ctrl+Shift+R)"
          >
            <Code2 size={14} aria-hidden="true" />
            <span>当前语句</span>
          </button>
          {running && (
            <button type="button" className="db-tb-btn is-danger" onClick={() => void cancelQuery()}>
              <Square size={13} aria-hidden="true" /><span>停止</span>
            </button>
          )}
          <button type="button" className="db-tb-btn" disabled={running} onClick={() => void runExplain()} title="分析执行计划">
            <GitBranch size={14} aria-hidden="true" /><span>EXPLAIN</span>
          </button>
          <label className="db-inline-mini-check" title="勾选后执行 EXPLAIN ANALYZE 获取实际耗时">
            <input type="checkbox" checked={explainAnalyze} onChange={(e) => setExplainAnalyze(e.currentTarget.checked)} />
            <span>ANALYZE</span>
          </label>
          <button type="button" className="db-tb-btn" onClick={() => void formatEditorSql()} title="格式化 SQL">
            <Wand2 size={14} aria-hidden="true" /><span>格式化</span>
          </button>
          <span className="db-tb-sep" />
          <select
            aria-label="查询目标连接"
            className="db-tb-select"
            value={connection.id}
            onChange={(e) => onChangeTarget(e.currentTarget.value, undefined)}
          >
            {connections.filter((c) => getEngineMeta(c.engine).isRelational).map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
            ))}
          </select>
          {databases.length > 0 && (
            <select
              aria-label="查询目标数据库"
              className="db-tb-select"
              value={database ?? ''}
              onChange={(e) => void handleDatabaseSwitch(e.currentTarget.value)}
            >
              <option value="">默认库</option>
              {databases.map((db) => <option key={db} value={db}>{db}</option>)}
            </select>
          )}
        </div>

        <div className="db-toolbar-group">
          <Badge tone={envMeta.badgeTone}>{envMeta.label}</Badge>
          {readOnly && <Badge tone="warn"><Lock size={12} aria-hidden="true" />只读</Badge>}
          {session?.inTransaction ? (
            <>
              <Badge tone="warn">事务中</Badge>
              <button type="button" className="db-tb-btn is-good" disabled={txBusy} onClick={() => void runTxAction('commit')}>COMMIT</button>
              <button type="button" className="db-tb-btn is-danger" disabled={txBusy} onClick={() => void runTxAction('rollback')}>ROLLBACK</button>
            </>
          ) : (
            <button type="button" className="db-tb-btn" disabled={readOnly || txBusy} onClick={() => void runTxAction('begin')}>
              <RotateCcw size={13} aria-hidden="true" /><span>BEGIN</span>
            </button>
          )}
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" onClick={() => void handleOpenSqlFile()} title="运行本机 .sql 文件">
            <FileUp size={14} aria-hidden="true" /><span>打开 .sql</span>
          </button>
          <button type="button" className="db-tb-btn" onClick={() => void handleSaveSqlFile()} title="导出保存为 .sql 文件">
            <FileDown size={14} aria-hidden="true" /><span>保存 .sql</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => { setSaveQueryTitle(''); setSaveQueryModalOpen(true); }}
            title="保存到已收藏查询"
          >
            <BookmarkPlus size={14} aria-hidden="true" /><span>收藏查询</span>
          </button>
          <button
            type="button"
            className={`db-tb-btn${snippetsOpen ? ' is-active' : ''}`}
            onClick={() => setSnippetsOpen((v) => !v)}
          >
            <BookMarked size={14} aria-hidden="true" /><span>代码片段</span>
          </button>
        </div>
      </div>

      <div className="db-sql-workspace">
        <div className="db-sql-main">
          <div className="db-cm-container" ref={editorHostRef} hidden={editorMode !== 'sql'} />
          {editorMode === 'builder' && (
            <VisualQueryBuilder
              engine={connection.engine}
              completionIndex={completionIndex}
              onCopySql={(genSql) => void writeClipboardText(api, genSql).then(() => setFeedback('已复制生成的 SQL。'))}
              onApplySql={(genSql, runNow) => {
                onChangeSql(genSql);
                setEditorMode('sql');
                setFeedback('已将可视化查询回填至 SQL 编辑器。');
                if (runNow) triggerRunSql(genSql);
              }}
            />
          )}

          <div className="db-results-panel">
            <div className="db-results-tabs" role="tablist" aria-label="查询结果标签">
              {resultSets.map((rs) => (
                <button
                  key={rs.resultIndex}
                  type="button"
                  role="tab"
                  aria-selected={activeResultTab === `res-${rs.resultIndex}`}
                  className={`db-res-tab${activeResultTab === `res-${rs.resultIndex}` ? ' is-active' : ''}`}
                  onClick={() => setActiveResultTab(`res-${rs.resultIndex}`)}
                >
                  结果 {rs.resultIndex + 1} ({rs.rows.length}{rs.hasMore ? '+' : ''})
                </button>
              ))}
              <button
                type="button"
                role="tab"
                aria-selected={activeResultTab === 'messages'}
                className={`db-res-tab${activeResultTab === 'messages' ? ' is-active' : ''}`}
                onClick={() => setActiveResultTab('messages')}
              >
                消息{notices.length > 0 ? ` (${notices.length})` : ''}
              </button>
              {explainResult && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeResultTab === 'explain'}
                  className={`db-res-tab${activeResultTab === 'explain' ? ' is-active' : ''}`}
                  onClick={() => setActiveResultTab('explain')}
                >
                  执行计划 (EXPLAIN)
                </button>
              )}
            </div>

            <div className="db-results-body">
              {activeResultTab === 'messages' && (
                <div className="db-sql-messages">
                  {error && <Notice tone="error">{error}</Notice>}
                  {feedback && <Notice tone="good">{feedback}</Notice>}
                  {doneInfo && (
                    <div className="db-done-stats">
                      <span>状态：<strong>{doneInfo.status}</strong></span>
                      <span>语句数：{doneInfo.statementCount}</span>
                      <span>结果集：{doneInfo.resultSetCount}</span>
                      <span>耗时：{doneInfo.elapsedMs} ms</span>
                      {doneInfo.affectedRows !== undefined && <span>影响行数：{doneInfo.affectedRows}</span>}
                    </div>
                  )}
                  {notices.length > 0 && (
                    <ul className="db-notice-list">
                      {notices.map((n, i) => (
                        <li key={i} className={`is-${n.severity}`}>
                          <code>[{n.severity.toUpperCase()}]</code> {n.message}
                        </li>
                      ))}
                    </ul>
                  )}
                  {!error && !feedback && notices.length === 0 && !doneInfo && (
                    <p className="db-muted-pad">按 <code>Ctrl+R</code> 或点击「运行」执行 SQL 语句；支持 <code>:param</code> 与 <code>{'{{param}}'}</code> 参数化查询。</p>
                  )}
                </div>
              )}

              {activeResultTab === 'explain' && explainResult && (
                <div className="db-explain-view">
                  <div className="db-designer-bar">
                    <div className="db-toolbar-group" role="tablist" aria-label="执行计划视图">
                      <button
                        type="button"
                        role="tab"
                        aria-selected={explainViewMode === 'tree'}
                        className={`db-tb-btn${explainViewMode === 'tree' ? ' is-active' : ''}`}
                        onClick={() => setExplainViewMode('tree')}
                      >
                        <TreePine size={12} aria-hidden="true" />计划树
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={explainViewMode === 'table'}
                        className={`db-tb-btn${explainViewMode === 'table' ? ' is-active' : ''}`}
                        onClick={() => setExplainViewMode('table')}
                      >
                        <Table2 size={12} aria-hidden="true" />表格
                      </button>
                      <button
                        type="button"
                        role="tab"
                        aria-selected={explainViewMode === 'raw'}
                        className={`db-tb-btn${explainViewMode === 'raw' ? ' is-active' : ''}`}
                        onClick={() => setExplainViewMode('raw')}
                      >
                        <Code2 size={12} aria-hidden="true" />原始
                      </button>
                    </div>
                    <span className="db-muted-chip">引擎：{getEngineMeta(explainResult.engine).label} · 格式：{explainResult.format}</span>
                  </div>

                  {explainResult.warnings && explainResult.warnings.length > 0 && (
                    <Notice tone="warn">{explainResult.warnings.join('；')}</Notice>
                  )}

                  {explainViewMode === 'tree' && (
                    explainResult.planNodes && explainResult.planNodes.length > 0 ? (
                      <ul className="db-explain-tree-list" aria-label="可视化执行计划树">
                        {explainResult.planNodes.map((node) => (
                          <ExplainPlanTreeNode key={node.id} node={node} maxCost={maxExplainCost} />
                        ))}
                      </ul>
                    ) : (
                      <Notice tone="info">当前引擎未返回结构化计划树节点，请切换「表格」或「原始」查看执行计划。</Notice>
                    )
                  )}

                  {explainViewMode === 'table' && (
                    explainResult.columns && explainResult.rows && explainResult.rows.length > 0 ? (
                      <table className="db-mini-table">
                        <thead>
                          <tr>{explainResult.columns.map((c) => <th key={c.name}>{c.name}</th>)}</tr>
                        </thead>
                        <tbody>
                          {explainResult.rows.map((row, idx) => (
                            <tr key={idx}>
                              {row.map((cell, ci) => <td key={ci}>{cell === null ? <span className="db-null-tag">NULL</span> : cellDisplaySummary(cell)}</td>)}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p className="db-muted-pad">无表格形式执行计划数据，请查看「计划树」或「原始」。</p>
                    )
                  )}

                  {explainViewMode === 'raw' && (
                    <pre className="db-ddl-pre">{explainResult.raw}</pre>
                  )}
                </div>
              )}

              {activeResultSet && (
                <div className="db-res-grid-wrap">
                  <div className="db-res-grid-bar">
                    <span>
                      共 {activeResultSet.rows.length} 行
                      {activeResultSet.meta.editable && activeResultSet.meta.editableTable && !readOnly && (
                        <> · <Badge tone="good">含主键，可回写编辑 ({activeResultSet.meta.editableTable.table})</Badge></>
                      )}
                    </span>
                    <div className="db-toolbar-group">
                      {Object.keys(activeResultSet.edits).length > 0 && (
                        <button
                          type="button"
                          className="db-tb-btn is-primary"
                          disabled={savingResult}
                          onClick={() => void saveResultEdits(activeResultSet)}
                        >
                          {savingResult ? <Spinner /> : <Save size={13} aria-hidden="true" />}
                          保存回写 ({Object.keys(activeResultSet.edits).length})
                        </button>
                      )}
                      {activeResultSet.hasMore && activeResultSet.cursorId && (
                        <button type="button" className="db-tb-btn" onClick={() => void fetchMoreRows(activeResultSet)}>
                          加载更多行
                        </button>
                      )}
                      {onGenerateChart && activeResultSet.meta.columns.length > 0 && (
                        <button
                          type="button"
                          className="db-tb-btn is-primary"
                          title="将当前 SQL 与结果集字段一键带入 BI 仪表板生成可视化图表"
                          onClick={() => onGenerateChart({
                            connectionId: connection.id,
                            database,
                            schema,
                            sql: (latestSqlRef.current || sql).trim(),
                            columns: activeResultSet.meta.columns,
                            rows: activeResultSet.rows,
                            title: `${connection.name}${database ? ` / ${database}` : ''} · SQL 结果图表`,
                          })}
                        >
                          <BarChart3 size={13} aria-hidden="true" />生成图表
                        </button>
                      )}
                      <button
                        type="button"
                        className="db-tb-btn"
                        onClick={() => {
                          const header = activeResultSet.meta.columns.map((c) => c.name).join('\t');
                          const body = activeResultSet.rows.map((r) => r.map((v) => (v === null ? 'NULL' : String(isLobRef(v) ? v.preview : v))).join('\t')).join('\n');
                          void writeClipboardText(api, `${header}\n${body}`).then(() => setFeedback('已复制结果集（TSV）。'));
                        }}
                      >
                        <Copy size={13} aria-hidden="true" />复制 TSV
                      </button>
                    </div>
                  </div>
                  <div className="db-grid-scroll">
                    <table className="db-data-table">
                      <thead>
                        <tr>
                          <th className="db-row-num-th">#</th>
                          {activeResultSet.meta.columns.map((col, ci) => (
                            <th key={`${col.name}-${ci}`}>{col.name} <small className="db-col-type">{col.dbType}</small></th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {activeResultSet.rows.map((row, ri) => (
                          <tr key={ri} className={activeResultSet.edits[ri] ? 'is-dirty' : undefined}>
                            <td className="db-row-num-td">{ri + 1}</td>
                            {row.map((val, ci) => {
                              const currentVal = activeResultSet.edits[ri] && ci in activeResultSet.edits[ri] ? activeResultSet.edits[ri][ci] : val;
                              const editableCell = Boolean(activeResultSet.meta.editable && !readOnly && !isLobRef(currentVal));
                              return (
                                <td key={ci}>
                                  {editableCell ? (
                                    <input
                                      className="db-inline-res-input"
                                      aria-label={`结果行 ${ri + 1} 列 ${activeResultSet.meta.columns[ci]?.name ?? ci}`}
                                      value={currentVal === null ? '' : String(currentVal)}
                                      placeholder={currentVal === null ? 'NULL' : ''}
                                      onChange={(e) => {
                                        const nextVal = e.currentTarget.value;
                                        setResultSets((prev) => prev.map((item) => {
                                          if (item.resultIndex !== activeResultSet.resultIndex) return item;
                                          const rowEdits = { ...(item.edits[ri] ?? {}), [ci]: nextVal };
                                          return { ...item, edits: { ...item.edits, [ri]: rowEdits } };
                                        }));
                                      }}
                                    />
                                  ) : currentVal === null ? (
                                    <span className="db-null-tag">NULL</span>
                                  ) : (
                                    cellDisplaySummary(currentVal)
                                  )}
                                </td>
                              );
                            })}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>

        {snippetsOpen && (
          <aside className="db-snippets-drawer" aria-label="SQL 代码片段抽屉">
            <header className="db-cell-drawer-head">
              <strong><Sparkles size={14} aria-hidden="true" /> 代码片段 ({filteredSnippets.length})</strong>
              <div className="db-toolbar-group">
                <button type="button" className="rd-icon" title="新增自定义片段" aria-label="新增自定义片段" onClick={openNewSnippetForm}>
                  <Plus size={14} aria-hidden="true" />
                </button>
                <button type="button" className="rd-icon" aria-label="关闭代码片段抽屉" onClick={() => setSnippetsOpen(false)}>
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            </header>
            <div className="db-snippets-search">
              <label className="rd-search">
                <Search size={13} aria-hidden="true" />
                <input
                  aria-label="筛选代码片段"
                  placeholder="搜索内置或自定义片段…"
                  value={snippetFilter}
                  onChange={(e) => setSnippetFilter(e.currentTarget.value)}
                />
              </label>
            </div>
            {creatingSnippet && (
              <form className="db-snippet-form" onSubmit={(e) => void saveCustomSnippet(e)}>
                <input aria-label="片段标题" placeholder="片段标题" value={newSnippetTitle} onChange={(e) => setNewSnippetTitle(e.currentTarget.value)} required />
                <input aria-label="片段分类" placeholder="分类" value={newSnippetCat} onChange={(e) => setNewSnippetCat(e.currentTarget.value)} />
                <input aria-label="片段说明" placeholder="简短说明（可选）" value={newSnippetDesc} onChange={(e) => setNewSnippetDesc(e.currentTarget.value)} />
                <textarea aria-label="片段 SQL 内容" rows={3} placeholder="SQL 片段正文…" value={newSnippetBody} onChange={(e) => setNewSnippetBody(e.currentTarget.value)} required />
                <div className="db-toolbar-group">
                  <button type="submit" className="rd-button primary db-btn-xs">
                    <Check size={12} aria-hidden="true" />{editingSnippetId ? '更新片段' : '保存片段'}
                  </button>
                  <button type="button" className="rd-button db-btn-xs" onClick={() => { setCreatingSnippet(false); setEditingSnippetId(undefined); }}>
                    取消
                  </button>
                </div>
              </form>
            )}
            <ul className="db-snippets-list">
              {filteredSnippets.map((item) => (
                <li key={item.id} className="db-snippet-card">
                  <div className="db-snippet-head">
                    <strong>{item.title}</strong>
                    <span className="db-snippet-cat">{item.category}</span>
                  </div>
                  {item.description && <p>{item.description}</p>}
                  <pre>{item.body}</pre>
                  <div className="db-snippet-actions">
                    <button type="button" className="db-tb-btn is-primary" onClick={() => insertSnippet(item.body)}>插入编辑器</button>
                    {!item.isBuiltin && (
                      <div className="db-toolbar-group">
                        <button type="button" className="db-tb-btn" aria-label={`编辑片段 ${item.title}`} onClick={() => openEditSnippetForm(item)}>
                          <Edit3 size={12} aria-hidden="true" />
                        </button>
                        <button type="button" className="db-tb-btn is-danger" aria-label={`删除片段 ${item.title}`} onClick={() => void deleteSnippet(item.id)}>
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    )}
                  </div>
                </li>
              ))}
              {filteredSnippets.length === 0 && <li className="db-muted-pad">无匹配的代码片段。</li>}
            </ul>
          </aside>
        )}
      </div>

      {/* Parameterized Query Binding Modal */}
      {paramModal && (
        <Modal
          title="绑定查询参数"
          description="检测到命名参数（:name / {{name}}），请填写绑定值后安全生成可执行 SQL。"
          onDismiss={() => setParamModal(undefined)}
        >
          <div className="rd-dialog-body">
            <form
              id="db-bind-params-form"
              className="rd-form"
              onSubmit={(e) => {
                e.preventDefault();
                const finalSql = boundParamPreviewSql;
                setParamModal(undefined);
                void executeSql(finalSql, false);
              }}
            >
              {paramModal.names.map((pName) => {
                const entry = paramModal.values[pName] ?? { value: '', isNull: false, type: 'auto' };
                return (
                  <div key={pName} className="db-param-row">
                    <code>{pName}</code>
                    <input
                      aria-label={`参数 ${pName} 值`}
                      placeholder={`输入 ${pName} 的值…`}
                      disabled={Boolean(entry.isNull)}
                      value={entry.value}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setParamModal((prev) => prev ? {
                          ...prev,
                          values: { ...prev.values, [pName]: { ...entry, value: v } },
                        } : prev);
                      }}
                    />
                    <select
                      aria-label={`参数 ${pName} 类型`}
                      disabled={Boolean(entry.isNull)}
                      value={entry.type ?? 'auto'}
                      onChange={(e) => {
                        const t = e.currentTarget.value as BoundSqlParamValue['type'];
                        setParamModal((prev) => prev ? {
                          ...prev,
                          values: { ...prev.values, [pName]: { ...entry, type: t } },
                        } : prev);
                      }}
                    >
                      <option value="auto">自动</option>
                      <option value="string">字符串</option>
                      <option value="number">数值</option>
                      <option value="boolean">布尔</option>
                    </select>
                    <label className="rd-check">
                      <input
                        type="checkbox"
                        checked={Boolean(entry.isNull)}
                        onChange={(e) => {
                          const n = e.currentTarget.checked;
                          setParamModal((prev) => prev ? {
                            ...prev,
                            values: { ...prev.values, [pName]: { ...entry, isNull: n } },
                          } : prev);
                        }}
                      />
                      NULL
                    </label>
                  </div>
                );
              })}
              <div className="db-designer-preview-box">
                <span className="db-field-label">绑定后 SQL 预览</span>
                <pre className="db-ddl-pre" aria-label="绑定参数后 SQL 预览">{boundParamPreviewSql}</pre>
              </div>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" onClick={() => setParamModal(undefined)}>取消</button>
            <button type="submit" form="db-bind-params-form" className="rd-button primary">
              <Play size={14} aria-hidden="true" />绑定并执行
            </button>
          </footer>
        </Modal>
      )}

      {dangerConfirm && (
        <Modal
          title="高危 SQL 安全拦截确认"
          description="检测到可能造成不可逆数据丢失或结构变更的 SQL 语句，请仔细核对后再决定是否继续。"
          onDismiss={() => setDangerConfirm(undefined)}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">
              <div>
                <strong>风险原因：</strong>
                <ul>
                  {dangerConfirm.reasons.map((r, i) => <li key={i}>{r}</li>)}
                </ul>
              </div>
            </Notice>
            <dl className="review-data">
              <div><dt>目标连接</dt><dd>{connection.name} ({getEngineMeta(connection.engine).label} · {envMeta.label}环境)</dd></div>
              {database && <div><dt>目标库</dt><dd><code>{database}</code></dd></div>}
            </dl>
            <pre className="db-ddl-pre">{dangerConfirm.statements.join('\n')}</pre>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial onClick={() => setDangerConfirm(undefined)}>取消执行</button>
            <button
              type="button"
              className="rd-button danger"
              onClick={() => {
                const pendingSql = dangerConfirm.sqlText;
                setDangerConfirm(undefined);
                void executeSql(pendingSql, true);
              }}
            >
              <AlertTriangle size={14} aria-hidden="true" />确认高危执行
            </button>
          </footer>
        </Modal>
      )}

      {saveQueryModalOpen && (
        <Modal title="保存 / 收藏 SQL 查询" onDismiss={() => setSaveQueryModalOpen(false)}>
          <div className="rd-dialog-body">
            <form id="db-save-query-form" className="rd-form" onSubmit={(e) => void handleSaveFavoriteQuery(e)}>
              <label>
                查询标题
                <input data-focus-initial required value={saveQueryTitle} placeholder="如：统计近 7 天订单" onChange={(e) => setSaveQueryTitle(e.currentTarget.value)} />
              </label>
              <label>
                文件夹
                <input value={saveQueryFolder} onChange={(e) => setSaveQueryFolder(e.currentTarget.value)} />
              </label>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" onClick={() => setSaveQueryModalOpen(false)}>取消</button>
            <button type="submit" form="db-save-query-form" className="rd-button primary" disabled={!saveQueryTitle.trim()}>保存查询</button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
