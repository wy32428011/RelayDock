import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowRight, ArrowUp, Check, Code2, Columns3, Copy,
  Eye, FileCode2, GitBranch, GripVertical, Key, Layers, Link2, Lock, Play, Plus,
  Power, RefreshCw, ShieldCheck, SlidersHorizontal, Sparkles, Table2, Trash2, Wand2, Zap,
} from 'lucide-react';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView, highlightActiveLine, keymap, lineNumbers } from '@codemirror/view';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { MariaSQL, MySQL, PostgreSQL, SQLite, StandardSQL, sql as sqlLang } from '@codemirror/lang-sql';
import type {
  Bridge,
  DbCheckConstraintDef,
  DbColumnDef,
  DbCompletionIndex,
  DbConnection,
  DbDdlAction,
  DbDdlChangeSpec,
  DbDdlColumnChange,
  DbDdlPreview,
  DbDependenciesResult,
  DbDependencyEdge,
  DbDependencyRelation,
  DbEngine,
  DbEventDef,
  DbForeignKeyDef,
  DbIndexDef,
  DbObjectKind,
  DbPartitionDef,
  DbRoutineDef,
  DbRoutineParam,
  DbSequenceDef,
  DbSessionSummary,
  DbTableInspect,
  DbTriggerDef,
  DbViewDef,
} from '@relaydock/protocol';
import { faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import { VisualQueryBuilder } from './query-builder';
import { DbRoutineRunnerModal } from './routine-runner-modal';
import type { DbDesignerObjectKind } from './types';
import { DB_OBJECT_KIND_LABELS, getEngineMeta } from './utils';

type TableDesignerSubTab = 'columns' | 'indexes' | 'foreignKeys' | 'checks' | 'triggers' | 'partitions' | 'options' | 'ddl';

interface EditableColumn extends DbColumnDef {
  _uid: string;
  _origName?: string;
}

const PARTITION_STRATEGIES = ['', 'RANGE', 'LIST', 'HASH', 'KEY', 'RANGE COLUMNS', 'LIST COLUMNS'] as const;
const SUBPARTITION_STRATEGIES = ['', 'HASH', 'KEY', 'RANGE', 'LIST'] as const;
const MYSQL_ROW_FORMATS = ['', 'DEFAULT', 'DYNAMIC', 'FIXED', 'COMPRESSED', 'REDUNDANT', 'COMPACT'] as const;

const RELATION_LABELS: Record<DbDependencyRelation, string> = {
  foreign_key: '外键约束',
  view: '视图引用',
  trigger: '触发器',
  routine: '函数/过程',
  index: '索引',
  other: '其他依赖',
};

const COMMON_TYPES_BY_ENGINE: Record<DbEngine, string[]> = {
  mysql: ['BIGINT', 'INT', 'VARCHAR(255)', 'TEXT', 'DECIMAL(18,2)', 'DATETIME', 'TIMESTAMP', 'TINYINT(1)', 'JSON', 'LONGBLOB'],
  mariadb: ['BIGINT', 'INT', 'VARCHAR(255)', 'TEXT', 'DECIMAL(18,2)', 'DATETIME', 'TIMESTAMP', 'BOOLEAN', 'JSON', 'LONGBLOB'],
  postgresql: ['BIGSERIAL', 'BIGINT', 'INTEGER', 'VARCHAR(255)', 'TEXT', 'NUMERIC(18,2)', 'BOOLEAN', 'TIMESTAMPTZ', 'JSONB', 'UUID', 'BYTEA'],
  sqlite: ['INTEGER', 'TEXT', 'REAL', 'BLOB', 'NUMERIC'],
  mssql: ['BIGINT', 'INT', 'NVARCHAR(255)', 'NVARCHAR(MAX)', 'DECIMAL(18,2)', 'BIT', 'DATETIME2', 'UNIQUEIDENTIFIER', 'VARBINARY(MAX)'],
  oracle: ['NUMBER(19)', 'NUMBER(10)', 'VARCHAR2(255)', 'CLOB', 'NUMBER(18,2)', 'DATE', 'TIMESTAMP', 'BLOB'],
  mongodb: ['string', 'int', 'double', 'bool', 'date', 'object', 'array'],
  redis: ['string'],
  tidb: ['BIGINT', 'INT', 'VARCHAR(255)', 'TEXT', 'DECIMAL(18,2)', 'DATETIME', 'TIMESTAMP', 'TINYINT(1)', 'JSON'],
  oceanbase_mysql: ['BIGINT', 'INT', 'VARCHAR(255)', 'TEXT', 'DECIMAL(18,2)', 'DATETIME', 'TIMESTAMP', 'TINYINT(1)', 'JSON'],
  oceanbase_oracle: ['NUMBER(19)', 'NUMBER(10)', 'VARCHAR2(255)', 'CLOB', 'NUMBER(18,2)', 'DATE', 'TIMESTAMP', 'BLOB'],
  kingbase: ['BIGSERIAL', 'BIGINT', 'INTEGER', 'VARCHAR(255)', 'TEXT', 'NUMERIC(18,2)', 'BOOLEAN', 'TIMESTAMPTZ', 'JSONB', 'UUID'],
  opengauss: ['BIGSERIAL', 'BIGINT', 'INTEGER', 'VARCHAR(255)', 'TEXT', 'NUMERIC(18,2)', 'BOOLEAN', 'TIMESTAMPTZ', 'JSONB', 'UUID'],
  clickhouse: ['UInt64', 'Int64', 'Int32', 'String', 'Float64', 'Decimal(18,2)', 'Date', 'DateTime', 'DateTime64(3)', 'Bool', 'UUID', 'LowCardinality(String)'],
  dm: ['BIGINT', 'INT', 'VARCHAR(255)', 'VARCHAR2(255)', 'CLOB', 'NUMBER(18,2)', 'DECIMAL(18,2)', 'DATE', 'TIMESTAMP', 'BLOB', 'BIT'],
  elasticsearch: ['keyword', 'text', 'long', 'integer', 'double', 'boolean', 'date', 'object', 'nested'],
};

const FK_ACTIONS = ['NO ACTION', 'RESTRICT', 'CASCADE', 'SET NULL', 'SET DEFAULT'];

function dialectForDesigner(engine: DbEngine) {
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

const designerCmTheme = EditorView.theme({
  '&': {
    height: '100%',
    minHeight: '220px',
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
});

function SqlDefinitionEditor({
  value,
  engine,
  readOnly,
  ariaLabel,
  onChange,
}: {
  value: string;
  engine: DbEngine;
  readOnly?: boolean;
  ariaLabel: string;
  onChange: (next: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompRef = useRef(new Compartment());
  const readOnlyCompRef = useRef(new Compartment());
  const latestRef = useRef(value);
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const state = EditorState.create({
      doc: latestRef.current,
      extensions: [
        lineNumbers(),
        highlightActiveLine(),
        history(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        designerCmTheme,
        EditorView.contentAttributes.of({ 'aria-label': ariaLabel }),
        langCompRef.current.of(sqlLang({ dialect: dialectForDesigner(engine), upperCaseKeywords: true })),
        readOnlyCompRef.current.of(EditorState.readOnly.of(Boolean(readOnly))),
        keymap.of([...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const next = update.state.doc.toString();
            latestRef.current = next;
            onChangeRef.current(next);
          }
        }),
      ],
    });
    const view = new EditorView({ state, parent });
    viewRef.current = view;
    return () => {
      view.destroy();
      viewRef.current = null;
    };
  }, [ariaLabel]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur !== value) {
      latestRef.current = value;
      view.dispatch({ changes: { from: 0, to: cur.length, insert: value } });
    }
  }, [value]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: [
        langCompRef.current.reconfigure(sqlLang({ dialect: dialectForDesigner(engine), upperCaseKeywords: true })),
        readOnlyCompRef.current.reconfigure(EditorState.readOnly.of(Boolean(readOnly))),
      ],
    });
  }, [engine, readOnly]);

  return <div className="db-designer-cm" ref={hostRef} />;
}

let colUidSeq = 1;
function toEditableColumn(col: DbColumnDef, isExisting: boolean): EditableColumn {
  return {
    ...col,
    _uid: `col-${colUidSeq++}`,
    ...(isExisting ? { _origName: col.name } : {}),
  };
}

function cleanColumnForRpc(col: EditableColumn): DbColumnDef {
  const out: DbColumnDef = {
    name: col.name.trim(),
    type: col.type.trim() || 'VARCHAR(255)',
    nullable: Boolean(col.nullable),
  };
  if (col._origName && col._origName !== out.name) out.previousName = col._origName;
  if (col.defaultValue !== undefined && col.defaultValue !== '') out.defaultValue = col.defaultValue;
  if (col.defaultIsExpr) out.defaultIsExpr = true;
  if (col.onUpdate?.trim()) out.onUpdate = col.onUpdate.trim();
  if (col.primaryKey) out.primaryKey = true;
  if (col.autoIncrement) out.autoIncrement = true;
  if (col.unique) out.unique = true;
  if (col.unsigned) out.unsigned = true;
  if (typeof col.length === 'number' && Number.isFinite(col.length) && col.length > 0) out.length = Math.floor(col.length);
  if (typeof col.precision === 'number' && Number.isFinite(col.precision) && col.precision > 0) out.precision = Math.floor(col.precision);
  if (typeof col.scale === 'number' && Number.isFinite(col.scale)) out.scale = Math.floor(col.scale);
  if (col.charset?.trim()) out.charset = col.charset.trim();
  if (col.collation?.trim()) out.collation = col.collation.trim();
  if (col.generatedExpr?.trim()) {
    out.generatedExpr = col.generatedExpr.trim();
    out.generatedStored = Boolean(col.generatedStored);
  }
  if (col.comment?.trim()) out.comment = col.comment.trim();
  if (col.afterColumn?.trim()) out.afterColumn = col.afterColumn.trim();
  return out;
}

export function columnChanged(prev: DbColumnDef, next: DbColumnDef): boolean {
  return (
    prev.type !== next.type ||
    Boolean(prev.nullable) !== Boolean(next.nullable) ||
    (prev.defaultValue ?? '') !== (next.defaultValue ?? '') ||
    Boolean(prev.defaultIsExpr) !== Boolean(next.defaultIsExpr) ||
    (prev.onUpdate ?? '') !== (next.onUpdate ?? '') ||
    Boolean(prev.primaryKey) !== Boolean(next.primaryKey) ||
    Boolean(prev.autoIncrement) !== Boolean(next.autoIncrement) ||
    Boolean(prev.unique) !== Boolean(next.unique) ||
    Boolean(prev.unsigned) !== Boolean(next.unsigned) ||
    prev.length !== next.length ||
    prev.precision !== next.precision ||
    prev.scale !== next.scale ||
    (prev.charset ?? '') !== (next.charset ?? '') ||
    (prev.collation ?? '') !== (next.collation ?? '') ||
    (prev.generatedExpr ?? '') !== (next.generatedExpr ?? '') ||
    Boolean(prev.generatedStored) !== Boolean(next.generatedStored) ||
    (prev.comment ?? '') !== (next.comment ?? '')
  );
}

function syncAfterColumns(list: EditableColumn[]): EditableColumn[] {
  return list.map((col, idx) => ({
    ...col,
    afterColumn: idx === 0 ? undefined : (list[idx - 1].name.trim() || undefined),
  }));
}

function computeMovedOriginalColumns(
  origCols: DbColumnDef[],
  curCols: EditableColumn[],
  explicitlyMovedUids?: ReadonlySet<string>,
): Set<string> {
  const retainedSet = new Set(curCols.map((c) => c._origName).filter((n): n is string => Boolean(n)));
  const origSeq = origCols.map((c) => c.name).filter((n) => retainedSet.has(n));
  const curSeq = curCols.map((c) => c._origName).filter((n): n is string => Boolean(n));
  if (origSeq.length !== curSeq.length || origSeq.every((n, i) => n === curSeq[i])) {
    return new Set<string>();
  }
  if (explicitlyMovedUids && explicitlyMovedUids.size > 0) {
    const explicitOrigNames = new Set(
      curCols
        .filter((c) => c._origName && explicitlyMovedUids.has(c._uid))
        .map((c) => c._origName as string),
    );
    if (explicitOrigNames.size > 0) {
      const origRest = origSeq.filter((n) => !explicitOrigNames.has(n));
      const curRest = curSeq.filter((n) => !explicitOrigNames.has(n));
      if (origRest.length === curRest.length && origRest.every((n, i) => n === curRest[i])) {
        return explicitOrigNames;
      }
    }
  }
  const m = origSeq.length;
  const n = curSeq.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array<number>(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (origSeq[i] === curSeq[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const inLcs = new Set<string>();
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (origSeq[i] === curSeq[j]) {
      inLcs.add(origSeq[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }
  const moved = new Set<string>();
  for (const colName of curSeq) {
    if (!inLcs.has(colName)) moved.add(colName);
  }
  return moved;
}

function isSqlIdentStart(ch: string): boolean {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_';
}

function isSqlIdentChar(ch: string): boolean {
  return isSqlIdentStart(ch) || (ch >= '0' && ch <= '9') || ch === '$';
}

export function normalizeViewQuerySql(raw: string): string {
  const s = raw.trim().replace(/[;\s]+$/, '');
  if (!s) return '';
  let depth = 0;
  let seenCreate = false;
  let seenView = false;
  let i = 0;
  const n = s.length;

  while (i < n) {
    const ch = s[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }
    if (ch === '-' && s[i + 1] === '-') {
      i += 2;
      while (i < n && s[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && s[i + 1] === '*') {
      i += 2;
      while (i + 1 < n && !(s[i] === '*' && s[i + 1] === '/')) i++;
      if (i + 1 < n) i += 2;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`' || ch === '[') {
      const endCh = ch === '[' ? ']' : ch;
      i++;
      while (i < n) {
        if (s[i] === endCh) {
          if (s[i + 1] === endCh) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (ch === '\'' && s[i] === '\\' && i + 1 < n) {
          i += 2;
          continue;
        }
        i++;
      }
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (isSqlIdentStart(ch)) {
      const start = i;
      i++;
      while (i < n && isSqlIdentChar(s[i])) i++;
      const word = s.slice(start, i).toUpperCase();
      if (!seenCreate) {
        if (word !== 'CREATE') return s;
        seenCreate = true;
        continue;
      }
      if (depth === 0) {
        if (!seenView && word === 'VIEW') {
          seenView = true;
          continue;
        }
        if (seenView && word === 'AS') {
          return s.slice(i).trim();
        }
      }
      continue;
    }
    i++;
  }
  return s;
}

export function normalizeEventBody(raw: string): string {
  const trimmed = raw.trim();
  const fullEventMatch = /^CREATE\s+(?:DEFINER\s*=\s*\S+\s+)?EVENT\b[\s\S]*?\bDO\s+([\s\S]+)$/i.exec(trimmed);
  const body = fullEventMatch ? fullEventMatch[1].trim() : trimmed;
  return body.replace(/^(?:DO\s+)+/i, '').trim();
}

export interface DbObjectDesignerProps {
  api: Bridge;
  connection: DbConnection;
  session?: DbSessionSummary;
  database?: string;
  schema?: string;
  objectKind: DbDesignerObjectKind;
  objectName?: string;
  isNew?: boolean;
  onEnsureSession: () => Promise<DbSessionSummary>;
  onApplied?: (objectKind: DbDesignerObjectKind, objectName: string) => void;
  onOpenDependencies?: (objectKind: DbObjectKind, objectName: string) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbObjectDesigner({
  api,
  connection,
  session,
  database,
  schema,
  objectKind,
  objectName,
  isNew = false,
  onEnsureSession,
  onApplied,
  onOpenDependencies,
  onLog,
}: DbObjectDesignerProps) {
  const [persisted, setPersisted] = useState(!isNew);
  const [loading, setLoading] = useState(!isNew && Boolean(objectName));
  const [originalInspect, setOriginalInspect] = useState<DbTableInspect>();
  const [subTab, setSubTab] = useState<TableDesignerSubTab>('columns');
  const [localSession, setLocalSession] = useState<DbSessionSummary | undefined>(session);

  useEffect(() => {
    if (session) setLocalSession(session);
  }, [session]);

  const effectiveSession = localSession ?? session;
  const effectiveIsNew = isNew && !persisted;

  useEffect(() => {
    setPersisted(!isNew);
  }, [isNew, objectKind, objectName]);

  // Table state
  const [name, setName] = useState(objectName ?? (objectKind === 'table' ? 'new_table' : `new_${objectKind}`));
  const [columns, setColumns] = useState<EditableColumn[]>(() =>
    isNew && objectKind === 'table'
      ? [
          toEditableColumn({ name: 'id', type: connection.engine === 'postgresql' ? 'BIGSERIAL' : 'BIGINT', nullable: false, primaryKey: true, autoIncrement: true, comment: '主键 ID' }, false),
          toEditableColumn({ name: 'name', type: connection.engine === 'oracle' ? 'VARCHAR2(128)' : 'VARCHAR(128)', nullable: false, comment: '名称' }, false),
          toEditableColumn({ name: 'created_at', type: connection.engine === 'sqlite' ? 'TEXT' : 'TIMESTAMP', nullable: true, defaultValue: 'CURRENT_TIMESTAMP', defaultIsExpr: true }, false),
        ]
      : [],
  );
  const [expandedColUid, setExpandedColUid] = useState<string | null>(null);
  const [draggingColUid, setDraggingColUid] = useState<string | null>(null);
  const [dragOverColUid, setDragOverColUid] = useState<string | null>(null);
  const draggingColUidRef = useRef<string | null>(null);
  const reorderedColUidsRef = useRef<Set<string>>(new Set());

  const [indexes, setIndexes] = useState<DbIndexDef[]>([]);
  const [foreignKeys, setForeignKeys] = useState<DbForeignKeyDef[]>([]);
  const [fkManualModes, setFkManualModes] = useState<Record<number, boolean>>({});
  const [checks, setChecks] = useState<DbCheckConstraintDef[]>([]);
  const [triggers, setTriggers] = useState<DbTriggerDef[]>([]);

  // Table partitions state (Wave R2)
  const [partitionStrategy, setPartitionStrategy] = useState('');
  const [partitionExpression, setPartitionExpression] = useState('');
  const [subpartitionStrategy, setSubpartitionStrategy] = useState('');
  const [subpartitionExpression, setSubpartitionExpression] = useState('');
  const [partitions, setPartitions] = useState<DbPartitionDef[]>([]);

  // Table options state (Wave R2 full dialect coverage)
  const [storageEngine, setStorageEngine] = useState(connection.engine === 'mysql' || connection.engine === 'mariadb' ? 'InnoDB' : '');
  const [charset, setCharset] = useState(connection.engine === 'mysql' || connection.engine === 'mariadb' ? 'utf8mb4' : '');
  const [collation, setCollation] = useState('');
  const [autoIncrement, setAutoIncrement] = useState('');
  const [tableComment, setTableComment] = useState('');
  const [rowFormat, setRowFormat] = useState('');
  const [tablespace, setTablespace] = useState('');
  const [compression, setCompression] = useState('');
  const [fillfactor, setFillfactor] = useState('');
  const [unlogged, setUnlogged] = useState(false);
  const [withoutRowId, setWithoutRowId] = useState(false);
  const [strict, setStrict] = useState(false);

  // Non-table object states
  const [viewDef, setViewDef] = useState<DbViewDef>({
    name: objectName ?? 'new_view',
    querySql: 'SELECT 1 AS id',
    materialized: objectKind === 'materialized_view',
    orReplace: true,
  });
  const [viewEditorMode, setViewEditorMode] = useState<'sql' | 'builder'>('sql');

  const [routineDef, setRoutineDef] = useState<DbRoutineDef>({
    kind: objectKind === 'procedure' ? 'procedure' : 'function',
    name: objectName ?? (objectKind === 'procedure' ? 'new_proc' : 'new_func'),
    params: [],
    returnType: objectKind === 'function' ? 'INT' : undefined,
    language: connection.engine === 'postgresql' ? 'plpgsql' : 'SQL',
    body: 'BEGIN\n  RETURN 1;\nEND',
    orReplace: true,
  });
  const [routineRunnerOpen, setRoutineRunnerOpen] = useState(false);

  const [eventDef, setEventDef] = useState<DbEventDef>({
    name: objectName ?? 'new_event',
    schedule: 'EVERY 1 DAY',
    body: 'BEGIN\n  -- 定时执行语句\nEND',
    status: 'ENABLED',
    onCompletion: 'PRESERVE',
  });
  const [sequenceDef, setSequenceDef] = useState<DbSequenceDef>({
    name: objectName ?? 'new_seq',
    dataType: 'BIGINT',
    startWith: 1,
    incrementBy: 1,
    cacheSize: 1,
    cycle: false,
  });

  // Sequence current value setter state (Wave R2)
  const [seqNextVal, setSeqNextVal] = useState('');
  const [seqIsCalled, setSeqIsCalled] = useState(true);
  const [seqValuePreview, setSeqValuePreview] = useState<DbDdlPreview>();
  const [seqValueBusy, setSeqValueBusy] = useState(false);
  const [confirmSeqDestructive, setConfirmSeqDestructive] = useState(false);

  // Completion metadata for Visual FK Selector & View Builder (Wave R2)
  const [completionIndex, setCompletionIndex] = useState<DbCompletionIndex>();
  const [completionLoading, setCompletionLoading] = useState(false);
  const [refTableColsCache, setRefTableColsCache] = useState<Record<string, string[]>>({});
  const completionLoadedKeyRef = useRef('');

  // DDL preview, maintain & apply state
  const [preview, setPreview] = useState<DbDdlPreview>();
  const [previewBusy, setPreviewBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);
  const [maintainBusyKey, setMaintainBusyKey] = useState('');
  const [confirmDestructive, setConfirmDestructive] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  const readOnly = Boolean(connection.readOnly || effectiveSession?.readOnly);
  const typePresets = COMMON_TYPES_BY_ENGINE[connection.engine] ?? COMMON_TYPES_BY_ENGINE.mysql;

  const isMySqlFamily = connection.engine === 'mysql'
    || connection.engine === 'mariadb'
    || connection.engine === 'tidb'
    || connection.engine === 'oceanbase_mysql';
  const isPgFamily = connection.engine === 'postgresql'
    || connection.engine === 'kingbase'
    || connection.engine === 'opengauss';
  const isSqlite = connection.engine === 'sqlite';

  const invalidatePreview = useCallback(() => {
    setPreview(undefined);
    setConfirmDestructive(false);
  }, []);

  const effectiveSessionRef = useRef<DbSessionSummary | undefined>(effectiveSession);
  effectiveSessionRef.current = effectiveSession;
  const onEnsureSessionRef = useRef(onEnsureSession);
  onEnsureSessionRef.current = onEnsureSession;

  const ensureActiveSession = useCallback(async (): Promise<DbSessionSummary> => {
    if (effectiveSessionRef.current) return effectiveSessionRef.current;
    const opened = await onEnsureSessionRef.current();
    effectiveSessionRef.current = opened;
    setLocalSession(opened);
    return opened;
  }, []);

  const loadCompletionMetadata = useCallback(async (force = false) => {
    const cacheKey = `${connection.id}|${database ?? ''}|${schema ?? ''}`;
    if (!force && completionLoadedKeyRef.current === cacheKey && completionIndex) return;
    setCompletionLoading(true);
    try {
      const activeSession = await ensureActiveSession();
      let idx: DbCompletionIndex | undefined;
      try {
        idx = await api.call('db.meta.completionIndex', {
          connectionId: connection.id,
          sessionId: activeSession.sessionId,
          ...(database ? { database } : {}),
          ...(schema ? { schema } : {}),
        });
      } catch {
        idx = undefined;
      }
      if (!idx || idx.tables.length === 0) {
        try {
          const listRes = await api.call('db.meta.listObjects', {
            connectionId: connection.id,
            sessionId: activeSession.sessionId,
            ...(database ? { database } : {}),
            ...(schema ? { schema } : {}),
            kind: 'table',
          });
          if (listRes.items.length > 0) {
            idx = {
              connectionId: connection.id,
              ...(database ? { database } : {}),
              ...(schema ? { schema } : {}),
              generatedAt: new Date().toISOString(),
              schemas: schema ? [schema] : [],
              tables: listRes.items.map((item) => ({
                ...(item.schema ? { schema: item.schema } : {}),
                name: item.name,
                kind: 'table',
                columns: [],
              })),
              functions: [],
            };
          }
        } catch {
          // Best-effort fallback; manual input remains available
        }
      }
      if (idx) {
        setCompletionIndex(idx);
      }
      completionLoadedKeyRef.current = cacheKey;
    } finally {
      setCompletionLoading(false);
    }
  }, [api, completionIndex, connection.id, database, ensureActiveSession, schema]);

  useEffect(() => {
    const needsMetadata = (objectKind === 'table' && subTab === 'foreignKeys')
      || ((objectKind === 'view' || objectKind === 'materialized_view') && viewEditorMode === 'builder');
    if (needsMetadata) {
      void loadCompletionMetadata();
    }
  }, [loadCompletionMetadata, objectKind, subTab, viewEditorMode]);

  const loadRefTableColumns = useCallback(async (refTableName: string, refSchema?: string): Promise<string[]> => {
    const clean = refTableName.trim();
    if (!clean) return [];
    const fromCompletion = completionIndex?.tables.find(
      (t) => t.name === clean && (!refSchema || !t.schema || t.schema === refSchema),
    );
    if (fromCompletion && fromCompletion.columns.length > 0) {
      return fromCompletion.columns.map((c) => c.name);
    }
    const cacheKey = `${refSchema ?? schema ?? ''}.${clean}`;
    if (refTableColsCache[cacheKey]) return refTableColsCache[cacheKey];
    try {
      const activeSession = await ensureActiveSession();
      const info = await api.call('db.meta.inspectObject', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(refSchema || schema ? { schema: refSchema || schema } : {}),
        kind: 'table',
        name: clean,
      });
      const colList = (info.columns ?? []).map((c) => c.name).filter(Boolean);
      if (colList.length > 0) {
        setRefTableColsCache((prev) => ({ ...prev, [cacheKey]: colList }));
      }
      return colList;
    } catch {
      return [];
    }
  }, [api, completionIndex, connection.id, database, ensureActiveSession, refTableColsCache, schema]);

  const loadObject = useCallback(async (overrideName?: string) => {
    const targetName = overrideName ?? objectName;
    if ((!overrideName && isNew) || !targetName) return;
    setLoading(true);
    setError('');
    setPreview(undefined);
    setConfirmDestructive(false);
    setSeqValuePreview(undefined);
    setConfirmSeqDestructive(false);
    try {
      const activeSession = await ensureActiveSession();
      const info = await api.call('db.meta.inspectObject', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        kind: objectKind,
        name: targetName,
      });
      setOriginalInspect(info);
      setPersisted(true);
      setName(info.name);
      reorderedColUidsRef.current.clear();
      setColumns((info.columns ?? []).map((c) => toEditableColumn(c, true)));
      setIndexes(info.indexes ?? []);
      setForeignKeys(info.foreignKeys ?? []);
      setChecks(info.checks ?? []);
      setTriggers(info.triggers ?? []);
      setPartitionStrategy(info.partitionStrategy ?? '');
      setPartitionExpression(info.partitionExpression ?? '');
      setSubpartitionStrategy(info.subpartitionStrategy ?? '');
      setSubpartitionExpression(info.subpartitionExpression ?? '');
      setPartitions(info.partitions ?? []);
      setStorageEngine(info.storageEngine ?? '');
      setCharset(info.charset ?? '');
      setCollation(info.collation ?? '');
      setAutoIncrement(info.autoIncrement !== undefined ? String(info.autoIncrement) : '');
      setTableComment(info.comment ?? '');
      setRowFormat(info.rowFormat ?? '');
      setTablespace(info.tablespace ?? '');
      setCompression(info.compression ?? '');
      setFillfactor(info.fillfactor !== undefined ? String(info.fillfactor) : '');
      setUnlogged(Boolean(info.unlogged));
      setWithoutRowId(Boolean(info.withoutRowId));
      setStrict(Boolean(info.strict));
      if (info.view) {
        setViewDef({
          ...info.view,
          querySql: normalizeViewQuerySql(info.view.querySql?.trim() || info.definition || info.ddl || 'SELECT 1'),
        });
      } else if (objectKind === 'view' || objectKind === 'materialized_view') {
        setViewDef({
          name: info.name,
          querySql: normalizeViewQuerySql(info.definition || info.ddl || 'SELECT 1'),
          materialized: objectKind === 'materialized_view',
          orReplace: true,
          comment: info.comment,
        });
      }
      if (info.routine) {
        setRoutineDef(info.routine);
      } else if (objectKind === 'function' || objectKind === 'procedure') {
        setRoutineDef({
          kind: objectKind,
          name: info.name,
          params: [],
          returnType: objectKind === 'function' ? 'INT' : undefined,
          body: info.definition || info.ddl || 'BEGIN\nEND',
          orReplace: true,
          comment: info.comment,
        });
      }
      if (info.event) {
        setEventDef({
          ...info.event,
          body: normalizeEventBody(info.event.body?.trim() || info.definition || info.ddl || 'BEGIN\n  -- 定时执行语句\nEND'),
        });
      } else if (objectKind === 'event') {
        setEventDef({
          name: info.name,
          schedule: 'EVERY 1 DAY',
          body: normalizeEventBody(info.definition || info.ddl || 'BEGIN\n  -- 定时执行语句\nEND'),
          status: 'ENABLED',
          comment: info.comment,
        });
      }
      if (info.sequence) {
        setSequenceDef(info.sequence);
        setSeqNextVal(info.sequence.currentValue !== undefined ? String(info.sequence.currentValue) : '');
        setSeqIsCalled(info.sequence.isCalled ?? true);
      } else if (objectKind === 'sequence') {
        setSequenceDef({ name: info.name, startWith: 1, incrementBy: 1, comment: info.comment });
        setSeqNextVal('');
        setSeqIsCalled(true);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoading(false);
    }
  }, [api, connection.id, database, ensureActiveSession, isNew, objectKind, objectName, schema]);

  useEffect(() => {
    void loadObject();
  }, [loadObject]);

  const buildSpec = useCallback((): { spec?: DbDdlChangeSpec; issue?: string } => {
    const cleanName = name.trim();
    if (!cleanName) return { issue: '请输入有效的对象名称。' };

    if (objectKind === 'table') {
      const validCols = columns.filter((c) => c.name.trim() && c.type.trim());
      if (validCols.length === 0) return { issue: '表至少需要定义 1 个有效列（列名与类型不能为空）。' };
      const cleanedCols = validCols.map(cleanColumnForRpc);
      const pk = cleanedCols.filter((c) => c.primaryKey).map((c) => c.name);
      const cleanedIndexes = indexes
        .filter((idx) => idx.name.trim() && idx.columns.length > 0)
        .map((idx) => ({
          name: idx.name.trim(),
          columns: idx.columns.map((c) => c.trim()).filter(Boolean),
          unique: Boolean(idx.unique),
          ...(idx.primary ? { primary: true } : {}),
          ...(idx.method?.trim() ? { method: idx.method.trim() } : {}),
          ...(idx.whereClause?.trim() ? { whereClause: idx.whereClause.trim() } : {}),
          ...(idx.comment?.trim() ? { comment: idx.comment.trim() } : {}),
        }));
      const cleanedFks = foreignKeys
        .filter((fk) => fk.name.trim() && fk.columns.length > 0 && fk.refTable.trim() && fk.refColumns.length > 0)
        .map((fk) => ({
          name: fk.name.trim(),
          columns: fk.columns.map((c) => c.trim()).filter(Boolean),
          ...(fk.refDatabase?.trim() ? { refDatabase: fk.refDatabase.trim() } : {}),
          ...(fk.refSchema?.trim() ? { refSchema: fk.refSchema.trim() } : {}),
          refTable: fk.refTable.trim(),
          refColumns: fk.refColumns.map((c) => c.trim()).filter(Boolean),
          ...(fk.onUpdate?.trim() ? { onUpdate: fk.onUpdate.trim() } : {}),
          ...(fk.onDelete?.trim() ? { onDelete: fk.onDelete.trim() } : {}),
          ...(fk.deferrable !== undefined ? { deferrable: fk.deferrable } : {}),
          ...(fk.deferrable && fk.initiallyDeferred !== undefined ? { initiallyDeferred: fk.initiallyDeferred } : {}),
        }));
      const cleanedChecks = checks
        .filter((ck) => ck.name.trim() && ck.expression.trim())
        .map((ck) => ({
          name: ck.name.trim(),
          expression: ck.expression.trim(),
          ...(ck.enforced !== undefined ? { enforced: ck.enforced } : {}),
        }));
      const cleanedTriggers = triggers
        .filter((tr) => tr.name.trim() && tr.timing.trim() && tr.event.trim() && tr.statement.trim())
        .map((tr) => ({
          name: tr.name.trim(),
          tableName: cleanName,
          timing: tr.timing.trim(),
          event: tr.event.trim(),
          statement: tr.statement.trim(),
          ...(tr.forEachRow !== undefined ? { forEachRow: tr.forEachRow } : {}),
          ...(tr.whenCondition?.trim() ? { whenCondition: tr.whenCondition.trim() } : {}),
          ...(tr.enabled !== undefined ? { enabled: tr.enabled } : {}),
        }));
      const cleanedPartitions: DbPartitionDef[] = partitions
        .filter((pt) => pt.name.trim())
        .map((pt) => ({
          name: pt.name.trim(),
          ...(pt.method?.trim() ? { method: pt.method.trim() } : {}),
          ...(pt.expression?.trim() ? { expression: pt.expression.trim() } : {}),
          ...(pt.values?.trim() ? { values: pt.values.trim() } : {}),
          ...(pt.tablespace?.trim() ? { tablespace: pt.tablespace.trim() } : {}),
          ...(pt.comment?.trim() ? { comment: pt.comment.trim() } : {}),
          ...(pt.subpartitions && pt.subpartitions.length > 0 ? { subpartitions: pt.subpartitions } : {}),
        }));

      const autoIncNum = autoIncrement.trim() ? Number(autoIncrement) : undefined;
      const fillfactorNum = fillfactor.trim() ? Number(fillfactor) : undefined;
      const validFillfactor = fillfactorNum !== undefined && Number.isFinite(fillfactorNum) && fillfactorNum >= 10 && fillfactorNum <= 100
        ? Math.floor(fillfactorNum)
        : undefined;

      const cleanPartStrategy = partitionStrategy.trim();
      const cleanPartExpr = partitionExpression.trim();
      const cleanSubPartStrategy = subpartitionStrategy.trim();
      const cleanSubPartExpr = subpartitionExpression.trim();

      const partitionFields: Partial<Pick<
        DbTableInspect,
        'partitionStrategy' | 'partitionExpression' | 'subpartitionStrategy' | 'subpartitionExpression' | 'partitions'
      >> = {
        ...(cleanPartStrategy ? { partitionStrategy: cleanPartStrategy } : {}),
        ...(cleanPartStrategy && cleanPartExpr ? { partitionExpression: cleanPartExpr } : {}),
        ...(cleanPartStrategy && cleanSubPartStrategy ? { subpartitionStrategy: cleanSubPartStrategy } : {}),
        ...(cleanPartStrategy && cleanSubPartStrategy && cleanSubPartExpr ? { subpartitionExpression: cleanSubPartExpr } : {}),
        ...((cleanPartStrategy || cleanedPartitions.length > 0) && cleanedPartitions.length > 0 ? { partitions: cleanedPartitions } : {}),
      };

      const extendedOptionFields: Partial<Pick<
        DbTableInspect,
        'rowFormat' | 'tablespace' | 'compression' | 'fillfactor' | 'unlogged' | 'withoutRowId' | 'strict'
      >> = {
        ...(rowFormat.trim() ? { rowFormat: rowFormat.trim() } : {}),
        ...(tablespace.trim() ? { tablespace: tablespace.trim() } : {}),
        ...(compression.trim() ? { compression: compression.trim() } : {}),
        ...(validFillfactor !== undefined ? { fillfactor: validFillfactor } : {}),
        ...(unlogged || originalInspect?.unlogged ? { unlogged } : {}),
        ...(withoutRowId || originalInspect?.withoutRowId ? { withoutRowId } : {}),
        ...(strict || originalInspect?.strict ? { strict } : {}),
      };

      const tablePayload: DbTableInspect = {
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        name: cleanName,
        kind: 'table',
        ...(storageEngine.trim() ? { storageEngine: storageEngine.trim() } : {}),
        ...(charset.trim() ? { charset: charset.trim() } : {}),
        ...(collation.trim() ? { collation: collation.trim() } : {}),
        ...(tableComment.trim() ? { comment: tableComment.trim() } : {}),
        ...(autoIncNum !== undefined && Number.isFinite(autoIncNum) && autoIncNum >= 0 ? { autoIncrement: Math.floor(autoIncNum) } : {}),
        ...extendedOptionFields,
        ...partitionFields,
        columns: cleanedCols,
        primaryKey: pk,
        indexes: cleanedIndexes,
        foreignKeys: cleanedFks,
        checks: cleanedChecks,
        triggers: cleanedTriggers,
      };

      const action: DbDdlAction = effectiveIsNew || !originalInspect ? 'create_table' : 'alter_table';
      const columnChanges: DbDdlColumnChange[] = [];
      if (action === 'alter_table' && originalInspect) {
        const origByName = new Map(originalInspect.columns.map((c) => [c.name, c]));
        const movedOrigNames = computeMovedOriginalColumns(originalInspect.columns, validCols, reorderedColUidsRef.current);
        const retainedOrigNames = new Set<string>();
        for (let i = 0; i < validCols.length; i++) {
          const editable = validCols[i];
          const cleaned = cleanedCols[i];
          const prevColName = i > 0 ? cleanedCols[i - 1].name : undefined;
          if (!editable._origName) {
            const posPatch = i === 0 && originalInspect.columns.length > 0
              ? { first: true }
              : editable.afterColumn?.trim()
                ? { afterColumn: editable.afterColumn.trim() }
                : {};
            columnChanges.push({ op: 'add', columnName: cleaned.name, column: cleaned, ...posPatch });
          } else {
            retainedOrigNames.add(editable._origName);
            const prev = origByName.get(editable._origName);
            const wasMoved = movedOrigNames.has(editable._origName);
            const posPatch = wasMoved
              ? (i === 0 ? { first: true } : prevColName ? { afterColumn: prevColName } : {})
              : {};
            if (wasMoved) {
              if (i === 0) delete cleaned.afterColumn;
              else if (prevColName) cleaned.afterColumn = prevColName;
            }
            if (editable._origName !== cleaned.name) {
              columnChanges.push({
                op: 'rename',
                columnName: editable._origName,
                newName: cleaned.name,
                column: cleaned,
                ...posPatch,
              });
            } else if ((prev && columnChanged(prev, cleaned)) || wasMoved) {
              columnChanges.push({
                op: 'modify',
                columnName: cleaned.name,
                column: cleaned,
                ...posPatch,
              });
            }
          }
        }
        for (const origCol of originalInspect.columns) {
          if (!retainedOrigNames.has(origCol.name)) {
            columnChanges.push({ op: 'drop', columnName: origCol.name });
          }
        }
      }

      return {
        spec: {
          action,
          ...(database ? { database } : {}),
          ...(schema ? { schema } : {}),
          objectKind: 'table',
          objectName: originalInspect?.name ?? cleanName,
          ...(originalInspect && originalInspect.name !== cleanName ? { newName: cleanName } : {}),
          table: tablePayload,
          ...(originalInspect ? { previousTable: originalInspect } : {}),
          ...(columnChanges.length > 0 ? { columnChanges } : {}),
          ...(storageEngine.trim() ? { storageEngine: storageEngine.trim() } : {}),
          ...(charset.trim() ? { charset: charset.trim() } : {}),
          ...(collation.trim() ? { collation: collation.trim() } : {}),
          ...(tableComment.trim() ? { comment: tableComment.trim() } : {}),
          ...(autoIncNum !== undefined && Number.isFinite(autoIncNum) && autoIncNum >= 0 ? { autoIncrement: Math.floor(autoIncNum) } : {}),
          ...extendedOptionFields,
          ...partitionFields,
        },
      };
    }

    if (objectKind === 'view' || objectKind === 'materialized_view') {
      const cleanQuerySql = normalizeViewQuerySql(viewDef.querySql);
      if (!cleanQuerySql) return { issue: '视图查询 SQL 不能为空。' };
      const action: DbDdlAction = objectKind === 'materialized_view'
        ? (effectiveIsNew ? 'create_materialized_view' : 'alter_materialized_view')
        : (effectiveIsNew ? 'create_view' : 'alter_view');
      return {
        spec: {
          action,
          ...(database ? { database } : {}),
          ...(schema ? { schema } : {}),
          objectKind,
          objectName: cleanName,
          orReplace: viewDef.orReplace,
          view: {
            name: cleanName,
            querySql: cleanQuerySql,
            materialized: objectKind === 'materialized_view',
            ...(viewDef.orReplace !== undefined ? { orReplace: viewDef.orReplace } : {}),
            ...(viewDef.algorithm?.trim() ? { algorithm: viewDef.algorithm.trim() } : {}),
            ...(viewDef.checkOption?.trim() ? { checkOption: viewDef.checkOption.trim() } : {}),
            ...(viewDef.comment?.trim() ? { comment: viewDef.comment.trim() } : {}),
          },
        },
      };
    }

    if (objectKind === 'function' || objectKind === 'procedure') {
      if (!routineDef.body.trim()) return { issue: '函数/存储过程定义体不能为空。' };
      const action: DbDdlAction = objectKind === 'function'
        ? (effectiveIsNew ? 'create_function' : 'alter_function')
        : (effectiveIsNew ? 'create_procedure' : 'alter_procedure');
      const cleanedParams = (routineDef.params ?? [])
        .filter((p) => p.name.trim() && p.type.trim())
        .map((p): DbRoutineParam => ({
          name: p.name.trim(),
          type: p.type.trim(),
          ...(p.mode ? { mode: p.mode } : {}),
          ...(p.defaultValue?.trim() ? { defaultValue: p.defaultValue.trim() } : {}),
        }));
      return {
        spec: {
          action,
          ...(database ? { database } : {}),
          ...(schema ? { schema } : {}),
          objectKind,
          objectName: cleanName,
          orReplace: routineDef.orReplace,
          routine: {
            kind: objectKind,
            name: cleanName,
            body: routineDef.body,
            ...(cleanedParams.length > 0 ? { params: cleanedParams } : {}),
            ...(objectKind === 'function' && routineDef.returnType?.trim() ? { returnType: routineDef.returnType.trim() } : {}),
            ...(routineDef.language?.trim() ? { language: routineDef.language.trim() } : {}),
            ...(routineDef.deterministic !== undefined ? { deterministic: routineDef.deterministic } : {}),
            ...(routineDef.orReplace !== undefined ? { orReplace: routineDef.orReplace } : {}),
            ...(routineDef.comment?.trim() ? { comment: routineDef.comment.trim() } : {}),
          },
        },
      };
    }

    if (objectKind === 'event') {
      const cleanEventBody = normalizeEventBody(eventDef.body);
      if (!eventDef.schedule.trim() || !cleanEventBody) {
        return { issue: '事件调度表达式与执行语句体均不能为空。' };
      }
      return {
        spec: {
          action: effectiveIsNew ? 'create_event' : 'alter_event',
          ...(database ? { database } : {}),
          ...(schema ? { schema } : {}),
          objectKind: 'event',
          objectName: cleanName,
          event: {
            name: cleanName,
            schedule: eventDef.schedule.trim(),
            body: cleanEventBody,
            ...(eventDef.status ? { status: eventDef.status } : {}),
            ...(eventDef.onCompletion ? { onCompletion: eventDef.onCompletion } : {}),
            ...(eventDef.comment?.trim() ? { comment: eventDef.comment.trim() } : {}),
          },
        },
      };
    }

    // sequence
    return {
      spec: {
        action: effectiveIsNew ? 'create_sequence' : 'alter_sequence',
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        objectKind: 'sequence',
        objectName: cleanName,
        sequence: {
          name: cleanName,
          ...(sequenceDef.dataType?.trim() ? { dataType: sequenceDef.dataType.trim() } : {}),
          ...(typeof sequenceDef.startWith === 'number' && Number.isFinite(sequenceDef.startWith) ? { startWith: sequenceDef.startWith } : {}),
          ...(typeof sequenceDef.incrementBy === 'number' && Number.isFinite(sequenceDef.incrementBy) ? { incrementBy: sequenceDef.incrementBy } : {}),
          ...(typeof sequenceDef.minValue === 'number' && Number.isFinite(sequenceDef.minValue) ? { minValue: sequenceDef.minValue } : {}),
          ...(typeof sequenceDef.maxValue === 'number' && Number.isFinite(sequenceDef.maxValue) ? { maxValue: sequenceDef.maxValue } : {}),
          ...(typeof sequenceDef.cacheSize === 'number' && Number.isFinite(sequenceDef.cacheSize) && sequenceDef.cacheSize >= 0 ? { cacheSize: sequenceDef.cacheSize } : {}),
          ...(sequenceDef.cycle !== undefined ? { cycle: sequenceDef.cycle } : {}),
          ...(typeof sequenceDef.restartWith === 'number' && Number.isFinite(sequenceDef.restartWith) ? { restartWith: sequenceDef.restartWith } : {}),
          ...(sequenceDef.comment?.trim() ? { comment: sequenceDef.comment.trim() } : {}),
        },
      },
    };
  }, [
    autoIncrement, charset, checks, collation, columns, compression, database, effectiveIsNew, eventDef,
    fillfactor, foreignKeys, indexes, name, objectKind, originalInspect, partitionExpression,
    partitionStrategy, partitions, routineDef, rowFormat, schema, sequenceDef, storageEngine,
    strict, subpartitionExpression, subpartitionStrategy, tableComment, tablespace, triggers,
    unlogged, viewDef, withoutRowId,
  ]);

  const runPreviewDdl = useCallback(async () => {
    const built = buildSpec();
    if (built.issue || !built.spec) {
      setError(built.issue ?? '设计定义不完整。');
      return;
    }
    setPreviewBusy(true);
    setError('');
    setConfirmDestructive(false);
    try {
      const activeSession = await ensureActiveSession();
      const res = await api.call('db.meta.previewDDL', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        spec: built.spec,
      });
      setPreview(res);
      if (objectKind === 'table') setSubTab('ddl');
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setPreviewBusy(false);
    }
  }, [api, buildSpec, connection.id, ensureActiveSession, objectKind]);

  async function applyDdlChanges() {
    if (readOnly) {
      setError('当前连接处于只读模式，禁止执行 DDL 变更。');
      return;
    }
    const built = buildSpec();
    if (built.issue || !built.spec) {
      setError(built.issue ?? '设计定义不完整。');
      return;
    }
    if (preview?.destructive && !confirmDestructive) {
      if (objectKind === 'table') setSubTab('ddl');
      setError('当前 DDL 包含破坏性结构变更，请先勾选「确认执行破坏性结构变更」。');
      return;
    }
    setApplyBusy(true);
    setError('');
    setFeedback('');
    try {
      const activeSession = await ensureActiveSession();
      // Always preview first if preview is absent/stale so destructive changes can NEVER bypass confirmation
      let effectivePreview = preview;
      if (!effectivePreview) {
        const freshPreview = await api.call('db.meta.previewDDL', {
          connectionId: connection.id,
          sessionId: activeSession.sessionId,
          spec: built.spec,
        });
        setPreview(freshPreview);
        setConfirmDestructive(false);
        if (freshPreview.destructive) {
          if (objectKind === 'table') setSubTab('ddl');
          setError('检测到破坏性结构变更，请先核对下方 DDL 预览并勾选「确认执行破坏性结构变更」后再点击「应用 DDL」。');
          return;
        }
        effectivePreview = freshPreview;
      }
      const res = await api.call('db.meta.applyDDL', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        spec: built.spec,
        confirmed: true,
        ...(effectivePreview.sql ? { expectedSql: effectivePreview.sql } : {}),
      });
      const appliedName = name.trim();
      const warnSuffix = res.warnings?.length ? `（警告：${res.warnings.join('；')}）` : '';
      const msg = `DDL 已成功应用：执行 ${res.statementsExecuted} 条语句，耗时 ${res.elapsedMs} ms${warnSuffix}。`;
      setPersisted(true);
      invalidatePreview();
      setFeedback(msg);
      onLog?.('success', `${DB_OBJECT_KIND_LABELS[objectKind]}设计器`, `${appliedName}：${msg}`);
      onApplied?.(objectKind, appliedName);
      // Reload fresh structure so subsequent edits diff against the newly applied schema
      await loadObject(appliedName);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', `${DB_OBJECT_KIND_LABELS[objectKind]}设计器`, msg);
    } finally {
      setApplyBusy(false);
    }
  }

  // Wave R2: Trigger enable/disable
  async function handleToggleTrigger(trigger: DbTriggerDef, index: number) {
    if (readOnly) {
      setError('当前连接处于只读模式，禁止启停触发器。');
      return;
    }
    const isEnabled = trigger.enabled !== false;
    const action = isEnabled ? 'disable_trigger' : 'enable_trigger';
    const busyId = `trigger:${trigger.name}`;
    setMaintainBusyKey(busyId);
    setError('');
    setFeedback('');
    try {
      const activeSession = await ensureActiveSession();
      const res = await api.call('db.meta.maintainObject', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        objectKind: 'trigger',
        objectName: trigger.name,
        action,
      });
      const nextEnabled = !isEnabled;
      setTriggers((prev) => prev.map((tr, i) => (i === index ? { ...tr, enabled: nextEnabled } : tr)));
      setOriginalInspect((prev) => (
        prev
          ? {
              ...prev,
              triggers: prev.triggers.map((tr) => (tr.name === trigger.name ? { ...tr, enabled: nextEnabled } : tr)),
            }
          : prev
      ));
      const msg = res.summary || `触发器 ${trigger.name} 已${nextEnabled ? '启用' : '禁用'}（耗时 ${res.elapsedMs} ms）。`;
      setFeedback(msg);
      onLog?.('success', '表设计器', msg);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', '表设计器', msg);
    } finally {
      setMaintainBusyKey('');
    }
  }

  // Wave R2: Materialized view refresh
  async function handleRefreshMaterializedView(concurrent: boolean) {
    if (readOnly) {
      setError('当前连接处于只读模式，禁止刷新物化视图。');
      return;
    }
    const targetName = originalInspect?.name ?? objectName ?? name.trim();
    if (!targetName) return;
    const action = concurrent ? 'refresh_mview_concurrent' : 'refresh_mview';
    setMaintainBusyKey(action);
    setError('');
    setFeedback('');
    try {
      const activeSession = await ensureActiveSession();
      const res = await api.call('db.meta.maintainObject', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        objectKind: 'materialized_view',
        objectName: targetName,
        action,
      });
      const msg = res.summary || `物化视图 ${targetName} ${concurrent ? '并发刷新' : '刷新'}完成（耗时 ${res.elapsedMs} ms）。`;
      setFeedback(msg);
      onLog?.('success', '物化视图设计器', msg);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', '物化视图设计器', msg);
    } finally {
      setMaintainBusyKey('');
    }
  }

  // Wave R2: Event immediate enable/disable
  async function handleToggleEvent(enable: boolean) {
    if (readOnly) {
      setError('当前连接处于只读模式，禁止启停事件。');
      return;
    }
    const targetName = originalInspect?.name ?? objectName ?? name.trim();
    if (!targetName) return;
    const action = enable ? 'enable_event' : 'disable_event';
    setMaintainBusyKey(action);
    setError('');
    setFeedback('');
    try {
      const activeSession = await ensureActiveSession();
      const res = await api.call('db.meta.maintainObject', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        objectKind: 'event',
        objectName: targetName,
        action,
      });
      const nextStatus: DbEventDef['status'] = enable ? 'ENABLED' : 'DISABLED';
      setEventDef((prev) => ({ ...prev, status: nextStatus }));
      setOriginalInspect((prev) => (
        prev?.event ? { ...prev, event: { ...prev.event, status: nextStatus } } : prev
      ));
      const msg = res.summary || `事件 ${targetName} 已${enable ? '启用' : '禁用'}（耗时 ${res.elapsedMs} ms）。`;
      setFeedback(msg);
      onLog?.('success', '事件设计器', msg);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', '事件设计器', msg);
    } finally {
      setMaintainBusyKey('');
    }
  }

  // Wave R2: Sequence set_sequence_value preview & apply
  function buildSetSequenceValueSpec(): { spec?: DbDdlChangeSpec; parsedValue?: number; issue?: string } {
    const targetName = originalInspect?.name ?? objectName ?? name.trim();
    if (!targetName) return { issue: '序列名称不能为空。' };
    const trimmed = seqNextVal.trim();
    if (!trimmed) return { issue: '请输入要设置的序列当前值。' };
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
      return { issue: '序列当前值必须为有效整数。' };
    }
    return {
      parsedValue: parsed,
      spec: {
        action: 'set_sequence_value',
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        objectKind: 'sequence',
        objectName: targetName,
        sequenceValue: parsed,
        sequenceIsCalled: seqIsCalled,
      },
    };
  }

  async function handlePreviewSequenceValue() {
    const built = buildSetSequenceValueSpec();
    if (built.issue || !built.spec) {
      setError(built.issue ?? '序列当前值参数无效。');
      return;
    }
    setSeqValueBusy(true);
    setError('');
    setConfirmSeqDestructive(false);
    try {
      const activeSession = await ensureActiveSession();
      const res = await api.call('db.meta.previewDDL', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        spec: built.spec,
      });
      setSeqValuePreview(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSeqValueBusy(false);
    }
  }

  async function handleApplySequenceValue() {
    if (readOnly) {
      setError('当前连接处于只读模式，禁止修改序列当前值。');
      return;
    }
    const built = buildSetSequenceValueSpec();
    if (built.issue || !built.spec || built.parsedValue === undefined) {
      setError(built.issue ?? '序列当前值参数无效。');
      return;
    }
    if (seqValuePreview?.destructive && !confirmSeqDestructive) {
      setError('请先勾选确认执行序列值变更。');
      return;
    }
    setSeqValueBusy(true);
    setError('');
    setFeedback('');
    try {
      const activeSession = await ensureActiveSession();
      let effectivePreview = seqValuePreview;
      if (!effectivePreview) {
        const freshPreview = await api.call('db.meta.previewDDL', {
          connectionId: connection.id,
          sessionId: activeSession.sessionId,
          spec: built.spec,
        });
        setSeqValuePreview(freshPreview);
        setConfirmSeqDestructive(false);
        if (freshPreview.destructive) {
          setError('检测到高风险序列变更，请核对下方预览 SQL 并勾选确认后再执行。');
          return;
        }
        effectivePreview = freshPreview;
      }
      const res = await api.call('db.meta.applyDDL', {
        connectionId: connection.id,
        sessionId: activeSession.sessionId,
        spec: built.spec,
        confirmed: true,
        ...(effectivePreview.sql ? { expectedSql: effectivePreview.sql } : {}),
      });
      const targetName = built.spec.objectName ?? name.trim();
      setSequenceDef((prev) => ({ ...prev, currentValue: built.parsedValue, isCalled: seqIsCalled }));
      setSeqValuePreview(undefined);
      setConfirmSeqDestructive(false);
      const msg = `序列 ${targetName} 当前值已设置为 ${built.parsedValue}（is_called = ${seqIsCalled ? 'true' : 'false'}），耗时 ${res.elapsedMs} ms。`;
      setFeedback(msg);
      onLog?.('success', '序列设计器', msg);
      onApplied?.('sequence', targetName);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', '序列设计器', msg);
    } finally {
      setSeqValueBusy(false);
    }
  }

  function addColumn() {
    setColumns((prev) => [
      ...prev,
      toEditableColumn({
        name: `col_${prev.length + 1}`,
        type: typePresets[2] ?? 'VARCHAR(255)',
        nullable: true,
      }, false),
    ]);
    invalidatePreview();
  }

  function reorderColumnByIndex(fromIndex: number, toIndex: number) {
    if (fromIndex === toIndex) return;
    setColumns((prev) => {
      if (fromIndex < 0 || toIndex < 0 || fromIndex >= prev.length || toIndex >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(fromIndex, 1);
      reorderedColUidsRef.current.add(item._uid);
      copy.splice(toIndex, 0, item);
      return syncAfterColumns(copy);
    });
    invalidatePreview();
  }

  function reorderColumnByUid(fromUid: string, toUid: string) {
    if (!fromUid || !toUid || fromUid === toUid) return;
    setColumns((prev) => {
      const fromIndex = prev.findIndex((c) => c._uid === fromUid);
      const toIndex = prev.findIndex((c) => c._uid === toUid);
      if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return prev;
      const copy = [...prev];
      const [item] = copy.splice(fromIndex, 1);
      reorderedColUidsRef.current.add(item._uid);
      copy.splice(toIndex, 0, item);
      return syncAfterColumns(copy);
    });
    invalidatePreview();
  }

  function moveColumn(index: number, delta: -1 | 1) {
    reorderColumnByIndex(index, index + delta);
  }

  function updateColumn(uid: string, patch: Partial<EditableColumn>) {
    setColumns((prev) => {
      const idx = prev.findIndex((c) => c._uid === uid);
      if (idx < 0) return prev;
      const oldName = prev[idx].name.trim();
      const nextName = patch.name !== undefined ? patch.name.trim() : oldName;
      return prev.map((c, i) => {
        if (i === idx) return { ...c, ...patch };
        if (patch.name !== undefined && i === idx + 1 && c.afterColumn && c.afterColumn === oldName) {
          return { ...c, afterColumn: nextName || undefined };
        }
        return c;
      });
    });
    invalidatePreview();
  }

  function removeColumn(uid: string) {
    setColumns((prev) => prev.filter((c) => c._uid !== uid));
    setExpandedColUid((cur) => (cur === uid ? null : cur));
    invalidatePreview();
  }

  const colNames = useMemo(() => columns.map((c) => c.name.trim()).filter(Boolean), [columns]);

  const availableRefTables = useMemo(
    () => (completionIndex?.tables ?? []).filter((t) => t.kind === 'table'),
    [completionIndex],
  );

  const existingTriggerNames = useMemo(
    () => new Set((originalInspect?.triggers ?? []).map((t) => t.name)),
    [originalInspect],
  );

  function getRefColumnsForTable(refTable: string, refSchema?: string): string[] {
    const clean = refTable.trim();
    if (!clean) return [];
    const fromCompletion = availableRefTables.find(
      (t) => t.name === clean && (!refSchema || !t.schema || t.schema === refSchema),
    );
    if (fromCompletion && fromCompletion.columns.length > 0) {
      return fromCompletion.columns.map((c) => c.name);
    }
    const cacheKey = `${refSchema ?? schema ?? ''}.${clean}`;
    return refTableColsCache[cacheKey] ?? [];
  }

  function selectFkRefTable(fkIndex: number, tableName: string) {
    const matched = availableRefTables.find((t) => t.name === tableName);
    const matchedCols = matched?.columns ?? [];
    const pkCols = matchedCols.filter((c) => c.primaryKey).map((c) => c.name);
    const defaultRefCol = pkCols[0] ?? matchedCols[0]?.name ?? 'id';
    setForeignKeys((prev) => prev.map((fk, idx) => {
      if (idx !== fkIndex) return fk;
      const nextRefCols = matchedCols.length > 0
        ? fk.columns.map((_, pairIdx) => pkCols[pairIdx] ?? matchedCols[pairIdx]?.name ?? defaultRefCol)
        : fk.refColumns;
      return {
        ...fk,
        refTable: tableName,
        ...(matched?.schema && matched.schema !== schema ? { refSchema: matched.schema } : {}),
        refColumns: nextRefCols.length > 0 ? nextRefCols : [defaultRefCol],
      };
    }));
    invalidatePreview();
    if (tableName && matchedCols.length === 0) {
      void loadRefTableColumns(tableName, matched?.schema);
    }
  }

  function updateFkPair(fkIndex: number, pairIndex: number, side: 'local' | 'ref', value: string) {
    setForeignKeys((prev) => prev.map((fk, idx) => {
      if (idx !== fkIndex) return fk;
      const count = Math.max(fk.columns.length, fk.refColumns.length, pairIndex + 1);
      const nextLocal = Array.from({ length: count }, (_, p) => fk.columns[p] ?? '');
      const nextRef = Array.from({ length: count }, (_, p) => fk.refColumns[p] ?? '');
      if (side === 'local') nextLocal[pairIndex] = value;
      else nextRef[pairIndex] = value;
      return { ...fk, columns: nextLocal, refColumns: nextRef };
    }));
    invalidatePreview();
  }

  function addFkPair(fkIndex: number) {
    setForeignKeys((prev) => prev.map((fk, idx) => {
      if (idx !== fkIndex) return fk;
      const refCols = getRefColumnsForTable(fk.refTable, fk.refSchema);
      const nextLocal = colNames.find((c) => !fk.columns.includes(c)) ?? colNames[0] ?? '';
      const nextRef = refCols.find((c) => !fk.refColumns.includes(c)) ?? refCols[0] ?? 'id';
      return {
        ...fk,
        columns: [...fk.columns, nextLocal],
        refColumns: [...fk.refColumns, nextRef],
      };
    }));
    invalidatePreview();
  }

  function removeFkPair(fkIndex: number, pairIndex: number) {
    setForeignKeys((prev) => prev.map((fk, idx) => {
      if (idx !== fkIndex) return fk;
      const count = Math.max(fk.columns.length, fk.refColumns.length);
      if (count <= 1) return fk;
      return {
        ...fk,
        columns: fk.columns.filter((_, p) => p !== pairIndex),
        refColumns: fk.refColumns.filter((_, p) => p !== pairIndex),
      };
    }));
    invalidatePreview();
  }

  return (
    <div className="db-designer-pane" aria-label={`${DB_OBJECT_KIND_LABELS[objectKind]}设计器`}>
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <strong>
            {effectiveIsNew ? `新建${DB_OBJECT_KIND_LABELS[objectKind]}` : `设计${DB_OBJECT_KIND_LABELS[objectKind]}`}
          </strong>
          <input
            aria-label="对象名称"
            className="db-designer-name-input"
            value={name}
            disabled={readOnly || loading}
            onChange={(e) => { setName(e.currentTarget.value); invalidatePreview(); }}
            placeholder="输入对象名称"
          />
          <Badge tone="info">{getEngineMeta(connection.engine).shortLabel}</Badge>
          {database && <span className="db-muted-chip">{database}{schema ? `.${schema}` : ''}</span>}
          {readOnly && <Badge tone="warn"><Lock size={12} aria-hidden="true" />只读</Badge>}
        </div>

        <div className="db-toolbar-group">
          {!effectiveIsNew && (objectKind === 'function' || objectKind === 'procedure') && (
            <button
              type="button"
              className="db-tb-btn"
              disabled={loading}
              onClick={() => setRoutineRunnerOpen(true)}
            >
              <Play size={13} aria-hidden="true" /><span>运行 (Execute)</span>
            </button>
          )}
          {!effectiveIsNew && objectKind === 'materialized_view' && (
            <>
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || loading || Boolean(maintainBusyKey)}
                onClick={() => void handleRefreshMaterializedView(false)}
              >
                {maintainBusyKey === 'refresh_mview' ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}
                <span>刷新数据</span>
              </button>
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || loading || Boolean(maintainBusyKey)}
                onClick={() => void handleRefreshMaterializedView(true)}
              >
                {maintainBusyKey === 'refresh_mview_concurrent' ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}
                <span>并发刷新</span>
              </button>
            </>
          )}
          {!effectiveIsNew && objectKind === 'event' && (
            <>
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || loading || Boolean(maintainBusyKey)}
                onClick={() => void handleToggleEvent(true)}
              >
                {maintainBusyKey === 'enable_event' ? <Spinner /> : <Power size={13} aria-hidden="true" />}
                <span>立即启用</span>
              </button>
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || loading || Boolean(maintainBusyKey)}
                onClick={() => void handleToggleEvent(false)}
              >
                {maintainBusyKey === 'disable_event' ? <Spinner /> : <Power size={13} aria-hidden="true" />}
                <span>立即禁用</span>
              </button>
            </>
          )}
          {!effectiveIsNew && (originalInspect?.name ?? objectName) && onOpenDependencies && (
            <button
              type="button"
              className="db-tb-btn"
              onClick={() => onOpenDependencies(objectKind, originalInspect?.name ?? objectName ?? name.trim())}
            >
              <GitBranch size={13} aria-hidden="true" /><span>依赖关系</span>
            </button>
          )}
          {!effectiveIsNew && (
            <button type="button" className="db-tb-btn" disabled={loading} onClick={() => void loadObject(originalInspect?.name ?? objectName)}>
              <RefreshCw size={13} aria-hidden="true" /><span>重载结构</span>
            </button>
          )}
          <button
            type="button"
            className="db-tb-btn"
            disabled={previewBusy || loading}
            onClick={() => void runPreviewDdl()}
          >
            {previewBusy ? <Spinner /> : <Eye size={13} aria-hidden="true" />}<span>预览 DDL</span>
          </button>
          <button
            type="button"
            className="db-tb-btn is-primary"
            disabled={readOnly || applyBusy || loading || (Boolean(preview?.destructive) && !confirmDestructive)}
            onClick={() => void applyDdlChanges()}
          >
            {applyBusy ? <Spinner /> : <Play size={13} aria-hidden="true" />}<span>应用 DDL</span>
          </button>
        </div>
      </div>

      {error && <div className="db-inline-banner"><Notice tone="error">{error}</Notice></div>}
      {feedback && <div className="db-inline-banner"><Notice tone="good">{feedback}</Notice></div>}

      {loading ? (
        <p className="rd-loading db-pad"><Spinner />正在读取 {objectName} 的元数据定义…</p>
      ) : objectKind === 'table' ? (
        <div className="db-designer-body">
          <div className="db-designer-subtabs" role="tablist" aria-label="表设计器子页签">
            {([
              ['columns', `列 (${columns.length})`, Columns3],
              ['indexes', `索引 (${indexes.length})`, Key],
              ['foreignKeys', `外键 (${foreignKeys.length})`, Link2],
              ['checks', `检查约束 (${checks.length})`, ShieldCheck],
              ['triggers', `触发器 (${triggers.length})`, Zap],
              ['partitions', `分区 (${partitions.length})`, Layers],
              ['options', '表选项', Table2],
              ['ddl', 'DDL 预览', FileCode2],
            ] as const).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                className={`db-res-tab${subTab === id ? ' is-active' : ''}`}
                onClick={() => {
                  setSubTab(id);
                  if (id === 'ddl' && !preview && !previewBusy) {
                    void runPreviewDdl();
                  }
                }}
              >
                <Icon size={12} aria-hidden="true" /> {label}
              </button>
            ))}
          </div>

          <div className="db-designer-content">
            {subTab === 'columns' && (
              <div className="db-designer-section">
                <div className="db-designer-bar">
                  <button type="button" className="db-tb-btn is-primary" disabled={readOnly} onClick={addColumn}>
                    <Plus size={13} aria-hidden="true" />新增列
                  </button>
                  <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>
                    支持拖拽手柄调整列顺序，点击右侧「高级」按钮配置字符集 / UNSIGNED / ON UPDATE 等属性
                  </span>
                  <datalist id={`db-type-list-${connection.engine}`}>
                    {typePresets.map((t) => <option key={t} value={t} />)}
                  </datalist>
                  <datalist id="db-on-update-presets">
                    <option value="CURRENT_TIMESTAMP" />
                    <option value="CURRENT_TIMESTAMP(3)" />
                    <option value="CURRENT_TIMESTAMP(6)" />
                  </datalist>
                </div>
                <div className="db-grid-scroll">
                  <table className="db-mini-table db-designer-table">
                    <thead>
                      <tr>
                        <th>排序</th>
                        <th>列名</th>
                        <th>类型</th>
                        <th>长度/精度</th>
                        <th>PK</th>
                        <th>非空</th>
                        <th>自增</th>
                        <th>生成列</th>
                        <th>默认值</th>
                        <th>注释</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {columns.map((col, idx) => {
                        const isExpanded = expandedColUid === col._uid;
                        const hasAdvanced = Boolean(
                          col.unsigned || col.unique || col.charset || col.collation || col.onUpdate || col.precision !== undefined,
                        );
                        return (
                          <Fragment key={col._uid}>
                            <tr
                              draggable={!readOnly}
                              data-col-uid={col._uid}
                              style={
                                dragOverColUid === col._uid
                                  ? { outline: '2px solid var(--accent)' }
                                  : draggingColUid === col._uid
                                    ? { opacity: 0.55 }
                                    : undefined
                              }
                              onDragStart={(e) => {
                                if (
                                  readOnly
                                  || e.target instanceof HTMLInputElement
                                  || e.target instanceof HTMLSelectElement
                                  || e.target instanceof HTMLTextAreaElement
                                ) {
                                  e.preventDefault();
                                  return;
                                }
                                draggingColUidRef.current = col._uid;
                                setDraggingColUid(col._uid);
                                try {
                                  e.dataTransfer?.setData('text/plain', col._uid);
                                  if (e.dataTransfer) e.dataTransfer.effectAllowed = 'move';
                                } catch {
                                  // jsdom / synthetic event fallback uses draggingColUidRef
                                }
                              }}
                              onDragOver={(e) => {
                                if (readOnly) return;
                                e.preventDefault();
                                if (dragOverColUid !== col._uid) setDragOverColUid(col._uid);
                              }}
                              onDragLeave={() => {
                                if (dragOverColUid === col._uid) setDragOverColUid(null);
                              }}
                              onDrop={(e) => {
                                if (readOnly) return;
                                e.preventDefault();
                                let fromUid = draggingColUidRef.current ?? '';
                                try {
                                  const dtUid = e.dataTransfer?.getData('text/plain');
                                  if (dtUid) fromUid = dtUid;
                                } catch {
                                  // fallback to ref
                                }
                                if (fromUid && fromUid !== col._uid) {
                                  reorderColumnByUid(fromUid, col._uid);
                                }
                                draggingColUidRef.current = null;
                                setDraggingColUid(null);
                                setDragOverColUid(null);
                              }}
                              onDragEnd={() => {
                                draggingColUidRef.current = null;
                                setDraggingColUid(null);
                                setDragOverColUid(null);
                              }}
                            >
                              <td>
                                <div className="db-toolbar-group" style={{ gap: 2, flexWrap: 'nowrap' }}>
                                  <span
                                    className="db-col-drag-handle"
                                    draggable={!readOnly}
                                    aria-label={`拖拽列 ${col.name}`}
                                    title="拖拽调整列顺序"
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      cursor: readOnly ? 'default' : 'grab',
                                      color: 'var(--muted)',
                                      padding: '2px',
                                    }}
                                    onDragStart={(e) => {
                                      if (readOnly) return;
                                      draggingColUidRef.current = col._uid;
                                      setDraggingColUid(col._uid);
                                      try {
                                        e.dataTransfer?.setData('text/plain', col._uid);
                                      } catch {
                                        // fallback to ref
                                      }
                                    }}
                                  >
                                    <GripVertical size={12} aria-hidden="true" />
                                  </span>
                                  <button type="button" className="db-icon-btn" aria-label={`上移列 ${col.name}`} disabled={readOnly || idx === 0} onClick={() => moveColumn(idx, -1)}>
                                    <ArrowUp size={11} aria-hidden="true" />
                                  </button>
                                  <button type="button" className="db-icon-btn" aria-label={`下移列 ${col.name}`} disabled={readOnly || idx === columns.length - 1} onClick={() => moveColumn(idx, 1)}>
                                    <ArrowDown size={11} aria-hidden="true" />
                                  </button>
                                </div>
                              </td>
                              <td>
                                <input
                                  aria-label={`列名 ${idx + 1}`}
                                  value={col.name}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { name: e.currentTarget.value })}
                                />
                              </td>
                              <td>
                                <input
                                  aria-label={`列类型 ${idx + 1}`}
                                  list={`db-type-list-${connection.engine}`}
                                  value={col.type}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { type: e.currentTarget.value })}
                                />
                              </td>
                              <td className="db-len-cell">
                                <input
                                  type="number"
                                  aria-label={`长度 ${idx + 1}`}
                                  placeholder="长"
                                  value={col.length ?? ''}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { length: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })}
                                />
                                <input
                                  type="number"
                                  aria-label={`小数位 ${idx + 1}`}
                                  placeholder="标度"
                                  value={col.scale ?? ''}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { scale: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })}
                                />
                              </td>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`主键 ${col.name}`}
                                  checked={Boolean(col.primaryKey)}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { primaryKey: e.currentTarget.checked, ...(e.currentTarget.checked ? { nullable: false } : {}) })}
                                />
                              </td>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`非空 ${col.name}`}
                                  checked={!col.nullable}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { nullable: !e.currentTarget.checked })}
                                />
                              </td>
                              <td>
                                <input
                                  type="checkbox"
                                  aria-label={`自增 ${col.name}`}
                                  checked={Boolean(col.autoIncrement)}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { autoIncrement: e.currentTarget.checked })}
                                />
                              </td>
                              <td>
                                <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                                  <input
                                    aria-label={`生成列表达式 ${idx + 1}`}
                                    placeholder="可选表达式"
                                    value={col.generatedExpr ?? ''}
                                    disabled={readOnly}
                                    onChange={(e) => updateColumn(col._uid, { generatedExpr: e.currentTarget.value || undefined })}
                                  />
                                  <select
                                    aria-label={`生成列存储模式 ${idx + 1}`}
                                    style={{ width: 'auto', minWidth: 82 }}
                                    value={col.generatedStored ? 'STORED' : 'VIRTUAL'}
                                    disabled={readOnly}
                                    onChange={(e) => updateColumn(col._uid, { generatedStored: e.currentTarget.value === 'STORED' })}
                                  >
                                    <option value="VIRTUAL">VIRTUAL</option>
                                    <option value="STORED">STORED</option>
                                  </select>
                                </div>
                              </td>
                              <td>
                                <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                                  <input
                                    aria-label={`默认值 ${idx + 1}`}
                                    placeholder="NULL"
                                    value={col.defaultValue ?? ''}
                                    disabled={readOnly}
                                    onChange={(e) => updateColumn(col._uid, { defaultValue: e.currentTarget.value || undefined })}
                                  />
                                  <label
                                    title="勾选表示默认值为 SQL 表达式而非字符串字面量"
                                    style={{ display: 'inline-flex', alignItems: 'center', gap: 2, fontSize: '0.7rem', whiteSpace: 'nowrap', color: 'var(--muted)' }}
                                  >
                                    <input
                                      type="checkbox"
                                      aria-label={`默认值为表达式 ${idx + 1}`}
                                      checked={Boolean(col.defaultIsExpr)}
                                      disabled={readOnly}
                                      onChange={(e) => updateColumn(col._uid, { defaultIsExpr: e.currentTarget.checked })}
                                    />
                                    表达式
                                  </label>
                                </div>
                              </td>
                              <td>
                                <input
                                  aria-label={`注释 ${idx + 1}`}
                                  placeholder="备注"
                                  value={col.comment ?? ''}
                                  disabled={readOnly}
                                  onChange={(e) => updateColumn(col._uid, { comment: e.currentTarget.value || undefined })}
                                />
                              </td>
                              <td>
                                <div className="db-toolbar-group" style={{ gap: 2, flexWrap: 'nowrap' }}>
                                  <button
                                    type="button"
                                    className={`db-icon-btn${isExpanded || hasAdvanced ? ' is-active' : ''}`}
                                    aria-label={`列高级属性 ${col.name}`}
                                    aria-expanded={isExpanded}
                                    title="展开列高级属性（字符集 / 排序规则 / UNSIGNED / ON UPDATE）"
                                    onClick={() => setExpandedColUid((cur) => (cur === col._uid ? null : col._uid))}
                                  >
                                    <SlidersHorizontal size={12} aria-hidden="true" />
                                  </button>
                                  <button type="button" className="db-icon-btn" aria-label={`删除列 ${col.name}`} disabled={readOnly} onClick={() => removeColumn(col._uid)}>
                                    <Trash2 size={12} aria-hidden="true" />
                                  </button>
                                </div>
                              </td>
                            </tr>
                            {isExpanded && (
                              <tr className="db-col-advanced-row">
                                <td
                                  colSpan={11}
                                  style={{
                                    background: 'var(--chrome)',
                                    padding: '8px 10px',
                                  }}
                                >
                                  <div
                                    style={{
                                      display: 'grid',
                                      gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
                                      gap: 8,
                                      alignItems: 'end',
                                    }}
                                  >
                                    <label style={{ display: 'grid', gap: 3, fontSize: '0.74rem' }}>
                                      <span>列字符集 (Charset)</span>
                                      <input
                                        aria-label={`列字符集 ${col.name}`}
                                        placeholder="如 utf8mb4"
                                        value={col.charset ?? ''}
                                        disabled={readOnly}
                                        onChange={(e) => updateColumn(col._uid, { charset: e.currentTarget.value || undefined })}
                                      />
                                    </label>
                                    <label style={{ display: 'grid', gap: 3, fontSize: '0.74rem' }}>
                                      <span>列排序规则 (Collation)</span>
                                      <input
                                        aria-label={`列排序规则 ${col.name}`}
                                        placeholder="如 utf8mb4_unicode_ci"
                                        value={col.collation ?? ''}
                                        disabled={readOnly}
                                        onChange={(e) => updateColumn(col._uid, { collation: e.currentTarget.value || undefined })}
                                      />
                                    </label>
                                    <label style={{ display: 'grid', gap: 3, fontSize: '0.74rem' }}>
                                      <span>更新时 (ON UPDATE)</span>
                                      <input
                                        aria-label={`列 ON UPDATE ${col.name}`}
                                        list="db-on-update-presets"
                                        placeholder="如 CURRENT_TIMESTAMP"
                                        value={col.onUpdate ?? ''}
                                        disabled={readOnly}
                                        onChange={(e) => updateColumn(col._uid, { onUpdate: e.currentTarget.value || undefined })}
                                      />
                                    </label>
                                    <label style={{ display: 'grid', gap: 3, fontSize: '0.74rem' }}>
                                      <span>数值精度 (Precision)</span>
                                      <input
                                        type="number"
                                        aria-label={`列精度 ${col.name}`}
                                        placeholder="可选"
                                        value={col.precision ?? ''}
                                        disabled={readOnly}
                                        onChange={(e) => updateColumn(col._uid, { precision: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })}
                                      />
                                    </label>
                                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 10, alignItems: 'center', paddingBottom: 4 }}>
                                      <label className="rd-check" style={{ fontSize: '0.76rem' }}>
                                        <input
                                          type="checkbox"
                                          aria-label={`无符号 ${col.name}`}
                                          checked={Boolean(col.unsigned)}
                                          disabled={readOnly}
                                          onChange={(e) => updateColumn(col._uid, { unsigned: e.currentTarget.checked })}
                                        />
                                        UNSIGNED
                                      </label>
                                      <label className="rd-check" style={{ fontSize: '0.76rem' }}>
                                        <input
                                          type="checkbox"
                                          aria-label={`唯一 ${col.name}`}
                                          checked={Boolean(col.unique)}
                                          disabled={readOnly}
                                          onChange={(e) => updateColumn(col._uid, { unique: e.currentTarget.checked })}
                                        />
                                        UNIQUE
                                      </label>
                                      <Badge tone="neutral">
                                        {idx === 0 ? '位置: FIRST' : `位置: AFTER ${columns[idx - 1]?.name || '—'}`}
                                      </Badge>
                                    </div>
                                  </div>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {subTab === 'indexes' && (
              <div className="db-designer-section">
                <div className="db-designer-bar">
                  <button
                    type="button"
                    className="db-tb-btn is-primary"
                    disabled={readOnly}
                    onClick={() => {
                      setIndexes((prev) => [
                        ...prev,
                        { name: `idx_${name.trim() || 'tbl'}_${prev.length + 1}`, columns: colNames.slice(0, 1), unique: false, method: 'BTREE' },
                      ]);
                      invalidatePreview();
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />新增索引
                  </button>
                </div>
                {indexes.length === 0 ? (
                  <p className="db-muted-pad">暂无索引定义，点击「新增索引」添加。</p>
                ) : (
                  <table className="db-mini-table db-designer-table">
                    <thead>
                      <tr><th>索引名称</th><th>包含列（逗号分隔）</th><th>唯一</th><th>索引类型</th><th>局部条件 (WHERE)</th><th>操作</th></tr>
                    </thead>
                    <tbody>
                      {indexes.map((idx, i) => (
                        <tr key={`${idx.name}-${i}`}>
                          <td><input value={idx.name} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setIndexes((p) => p.map((x, j) => (j === i ? { ...x, name: v } : x))); invalidatePreview(); }} /></td>
                          <td><input value={idx.columns.join(', ')} placeholder={colNames[0] ?? 'col1'} disabled={readOnly} onChange={(e) => { const cols = e.currentTarget.value.split(',').map((s) => s.trim()).filter(Boolean); setIndexes((p) => p.map((x, j) => (j === i ? { ...x, columns: cols } : x))); invalidatePreview(); }} /></td>
                          <td><input type="checkbox" checked={Boolean(idx.unique)} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.checked; setIndexes((p) => p.map((x, j) => (j === i ? { ...x, unique: v } : x))); invalidatePreview(); }} /></td>
                          <td>
                            <select value={idx.method ?? 'BTREE'} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setIndexes((p) => p.map((x, j) => (j === i ? { ...x, method: v } : x))); invalidatePreview(); }}>
                              <option value="BTREE">BTREE</option>
                              <option value="HASH">HASH</option>
                              <option value="GIN">GIN</option>
                              <option value="GIST">GIST</option>
                              <option value="FULLTEXT">FULLTEXT</option>
                            </select>
                          </td>
                          <td><input value={idx.whereClause ?? ''} placeholder="可选" disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setIndexes((p) => p.map((x, j) => (j === i ? { ...x, whereClause: v || undefined } : x))); invalidatePreview(); }} /></td>
                          <td><button type="button" className="db-icon-btn" aria-label={`删除索引 ${idx.name}`} disabled={readOnly} onClick={() => { setIndexes((p) => p.filter((_, j) => j !== i)); invalidatePreview(); }}><Trash2 size={12} aria-hidden="true" /></button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {subTab === 'foreignKeys' && (
              <div className="db-designer-section">
                <div className="db-designer-bar">
                  <div className="db-toolbar-group">
                    <button
                      type="button"
                      className="db-tb-btn is-primary"
                      disabled={readOnly}
                      onClick={() => {
                        const firstRefTable = availableRefTables[0];
                        const defaultRefCols = firstRefTable
                          ? (firstRefTable.columns.filter((c) => c.primaryKey).map((c) => c.name).slice(0, 1))
                          : [];
                        setForeignKeys((prev) => [
                          ...prev,
                          {
                            name: `fk_${name.trim() || 'tbl'}_${prev.length + 1}`,
                            columns: colNames.slice(0, 1),
                            refTable: firstRefTable?.name ?? '',
                            refColumns: defaultRefCols.length > 0 ? defaultRefCols : [firstRefTable?.columns[0]?.name ?? 'id'],
                            onUpdate: 'NO ACTION',
                            onDelete: 'RESTRICT',
                          },
                        ]);
                        invalidatePreview();
                      }}
                    >
                      <Plus size={13} aria-hidden="true" />新增外键
                    </button>
                    <button
                      type="button"
                      className="db-tb-btn"
                      disabled={completionLoading}
                      onClick={() => void loadCompletionMetadata(true)}
                    >
                      {completionLoading ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}
                      <span>刷新参照表 ({availableRefTables.length})</span>
                    </button>
                  </div>
                </div>
                {foreignKeys.length === 0 ? (
                  <p className="db-muted-pad">暂无外键约束，点击「新增外键」并选择参照表与多列映射。</p>
                ) : (
                  <div className="db-trigger-list" style={{ display: 'grid', gap: 10, padding: 10 }}>
                    {foreignKeys.map((fk, i) => {
                      const refCols = getRefColumnsForTable(fk.refTable, fk.refSchema);
                      const isManualMode = Boolean(fkManualModes[i]);
                      const pairCount = Math.max(fk.columns.length, fk.refColumns.length, 1);
                      const hasMatchingRefOption = availableRefTables.some((t) => t.name === fk.refTable);

                      return (
                        <div key={`${fk.name}-${i}`} className="db-trigger-card" style={{ display: 'grid', gap: 10 }}>
                          <div className="rd-fields">
                            <label>
                              外键名称
                              <input
                                aria-label={`外键名称 ${i + 1}`}
                                value={fk.name}
                                disabled={readOnly}
                                onChange={(e) => {
                                  const v = e.currentTarget.value;
                                  setForeignKeys((p) => p.map((x, j) => (j === i ? { ...x, name: v } : x)));
                                  invalidatePreview();
                                }}
                              />
                            </label>
                            <label>
                              参照表（下拉选择）
                              <select
                                aria-label={`参照表选择 ${i + 1}`}
                                value={hasMatchingRefOption ? fk.refTable : ''}
                                disabled={readOnly}
                                onChange={(e) => {
                                  const picked = e.currentTarget.value;
                                  if (picked) selectFkRefTable(i, picked);
                                }}
                              >
                                <option value="">— 选择当前库数据表 —</option>
                                {availableRefTables.map((t) => (
                                  <option key={`${t.schema ?? ''}.${t.name}`} value={t.name}>
                                    {t.schema ? `${t.schema}.${t.name}` : t.name}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label>
                              参照表名（手动兜底）
                              <input
                                aria-label={`手动输入参照表 ${i + 1}`}
                                value={fk.refTable}
                                placeholder="ref_table"
                                disabled={readOnly}
                                onChange={(e) => {
                                  const v = e.currentTarget.value;
                                  setForeignKeys((p) => p.map((x, j) => (j === i ? { ...x, refTable: v } : x)));
                                  invalidatePreview();
                                }}
                              />
                            </label>
                            <div className="db-align-end" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                              <button
                                type="button"
                                className="db-tb-btn"
                                aria-label={`外键 ${i + 1} 切换手动列输入`}
                                onClick={() => setFkManualModes((m) => ({ ...m, [i]: !m[i] }))}
                              >
                                {isManualMode ? '可视化选列' : '手动输列'}
                              </button>
                              <button
                                type="button"
                                className="db-tb-btn is-danger"
                                aria-label={`删除外键 ${fk.name}`}
                                disabled={readOnly}
                                onClick={() => {
                                  setForeignKeys((p) => p.filter((_, j) => j !== i));
                                  invalidatePreview();
                                }}
                              >
                                <Trash2 size={12} aria-hidden="true" />删除
                              </button>
                            </div>
                          </div>

                          {/* Multi-column visual pair editor */}
                          <div style={{ display: 'grid', gap: 6 }}>
                            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                              <span className="db-field-label">列映射组合（本表列 → 参照表列）</span>
                              <button
                                type="button"
                                className="db-tb-btn"
                                aria-label={`外键 ${i + 1} 添加列映射`}
                                disabled={readOnly}
                                onClick={() => addFkPair(i)}
                              >
                                <Plus size={12} aria-hidden="true" />添加列映射
                              </button>
                            </div>
                            {Array.from({ length: pairCount }, (_, pairIdx) => {
                              const localVal = fk.columns[pairIdx] ?? '';
                              const refVal = fk.refColumns[pairIdx] ?? '';
                              const localOptions = localVal && !colNames.includes(localVal)
                                ? [localVal, ...colNames]
                                : colNames;
                              const refOptions = refVal && !refCols.includes(refVal)
                                ? [refVal, ...refCols]
                                : refCols;

                              return (
                                <div
                                  key={pairIdx}
                                  className="db-fk-pair-row"
                                  style={{
                                    display: 'flex',
                                    alignItems: 'center',
                                    gap: 6,
                                    flexWrap: 'wrap',
                                  }}
                                >
                                  {!isManualMode && localOptions.length > 0 ? (
                                    <select
                                      aria-label={`外键 ${i + 1} 本表列 ${pairIdx + 1}`}
                                      style={{ flex: '1 1 160px', minWidth: 120 }}
                                      value={localVal}
                                      disabled={readOnly}
                                      onChange={(e) => updateFkPair(i, pairIdx, 'local', e.currentTarget.value)}
                                    >
                                      <option value="">选择本表列</option>
                                      {localOptions.map((c) => <option key={c} value={c}>{c}</option>)}
                                    </select>
                                  ) : (
                                    <input
                                      aria-label={`外键 ${i + 1} 本表列 ${pairIdx + 1}`}
                                      style={{ flex: '1 1 160px', minWidth: 120 }}
                                      placeholder="本表列名"
                                      value={localVal}
                                      disabled={readOnly}
                                      onChange={(e) => updateFkPair(i, pairIdx, 'local', e.currentTarget.value)}
                                    />
                                  )}
                                  <ArrowRight size={13} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--muted)' }} />
                                  {!isManualMode && refOptions.length > 0 ? (
                                    <select
                                      aria-label={`外键 ${i + 1} 参照列 ${pairIdx + 1}`}
                                      style={{ flex: '1 1 160px', minWidth: 120 }}
                                      value={refVal}
                                      disabled={readOnly}
                                      onChange={(e) => updateFkPair(i, pairIdx, 'ref', e.currentTarget.value)}
                                    >
                                      <option value="">选择参照列</option>
                                      {refOptions.map((c) => <option key={c} value={c}>{c}</option>)}
                                    </select>
                                  ) : (
                                    <input
                                      aria-label={`外键 ${i + 1} 参照列 ${pairIdx + 1}`}
                                      style={{ flex: '1 1 160px', minWidth: 120 }}
                                      placeholder="参照列名"
                                      value={refVal}
                                      disabled={readOnly}
                                      onChange={(e) => updateFkPair(i, pairIdx, 'ref', e.currentTarget.value)}
                                    />
                                  )}
                                  <button
                                    type="button"
                                    className="db-icon-btn"
                                    aria-label={`外键 ${i + 1} 移除列映射 ${pairIdx + 1}`}
                                    disabled={readOnly || pairCount <= 1}
                                    onClick={() => removeFkPair(i, pairIdx)}
                                  >
                                    <Trash2 size={12} aria-hidden="true" />
                                  </button>
                                </div>
                              );
                            })}
                          </div>

                          <div className="rd-fields">
                            <label>
                              ON UPDATE
                              <select
                                aria-label={`外键 ${i + 1} ON UPDATE`}
                                value={fk.onUpdate ?? 'NO ACTION'}
                                disabled={readOnly}
                                onChange={(e) => {
                                  const v = e.currentTarget.value;
                                  setForeignKeys((p) => p.map((x, j) => (j === i ? { ...x, onUpdate: v } : x)));
                                  invalidatePreview();
                                }}
                              >
                                {FK_ACTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
                              </select>
                            </label>
                            <label>
                              ON DELETE
                              <select
                                aria-label={`外键 ${i + 1} ON DELETE`}
                                value={fk.onDelete ?? 'RESTRICT'}
                                disabled={readOnly}
                                onChange={(e) => {
                                  const v = e.currentTarget.value;
                                  setForeignKeys((p) => p.map((x, j) => (j === i ? { ...x, onDelete: v } : x)));
                                  invalidatePreview();
                                }}
                              >
                                {FK_ACTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
                              </select>
                            </label>
                            <div className="db-align-end" style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
                              <label className="rd-check">
                                <input
                                  type="checkbox"
                                  aria-label={`外键 ${i + 1} DEFERRABLE`}
                                  checked={Boolean(fk.deferrable)}
                                  disabled={readOnly}
                                  onChange={(e) => {
                                    const checked = e.currentTarget.checked;
                                    setForeignKeys((p) => p.map((x, j) => (
                                      j === i ? { ...x, deferrable: checked, ...(checked ? {} : { initiallyDeferred: false }) } : x
                                    )));
                                    invalidatePreview();
                                  }}
                                />
                                DEFERRABLE
                              </label>
                              {fk.deferrable && (
                                <label className="rd-check">
                                  <input
                                    type="checkbox"
                                    aria-label={`外键 ${i + 1} INITIALLY DEFERRED`}
                                    checked={Boolean(fk.initiallyDeferred)}
                                    disabled={readOnly}
                                    onChange={(e) => {
                                      const checked = e.currentTarget.checked;
                                      setForeignKeys((p) => p.map((x, j) => (j === i ? { ...x, initiallyDeferred: checked } : x)));
                                      invalidatePreview();
                                    }}
                                  />
                                  INITIALLY DEFERRED
                                </label>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {subTab === 'checks' && (
              <div className="db-designer-section">
                <div className="db-designer-bar">
                  <button
                    type="button"
                    className="db-tb-btn is-primary"
                    disabled={readOnly}
                    onClick={() => {
                      setChecks((prev) => [...prev, { name: `chk_${name.trim() || 'tbl'}_${prev.length + 1}`, expression: 'id > 0', enforced: true }]);
                      invalidatePreview();
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />新增检查约束
                  </button>
                </div>
                {checks.length === 0 ? (
                  <p className="db-muted-pad">暂无 CHECK 检查约束。</p>
                ) : (
                  <table className="db-mini-table db-designer-table">
                    <thead><tr><th>约束名称</th><th>检查表达式</th><th>启用 (ENFORCED)</th><th>操作</th></tr></thead>
                    <tbody>
                      {checks.map((ck, i) => (
                        <tr key={`${ck.name}-${i}`}>
                          <td><input value={ck.name} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setChecks((p) => p.map((x, j) => (j === i ? { ...x, name: v } : x))); invalidatePreview(); }} /></td>
                          <td><input value={ck.expression} placeholder="如 amount >= 0" disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setChecks((p) => p.map((x, j) => (j === i ? { ...x, expression: v } : x))); invalidatePreview(); }} /></td>
                          <td><input type="checkbox" checked={ck.enforced ?? true} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.checked; setChecks((p) => p.map((x, j) => (j === i ? { ...x, enforced: v } : x))); invalidatePreview(); }} /></td>
                          <td><button type="button" className="db-icon-btn" aria-label={`删除约束 ${ck.name}`} disabled={readOnly} onClick={() => { setChecks((p) => p.filter((_, j) => j !== i)); invalidatePreview(); }}><Trash2 size={12} aria-hidden="true" /></button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </div>
            )}

            {subTab === 'triggers' && (
              <div className="db-designer-section">
                <div className="db-designer-bar">
                  <button
                    type="button"
                    className="db-tb-btn is-primary"
                    disabled={readOnly}
                    onClick={() => {
                      setTriggers((prev) => [
                        ...prev,
                        { name: `trg_${name.trim() || 'tbl'}_${prev.length + 1}`, timing: 'BEFORE', event: 'INSERT', forEachRow: true, enabled: true, statement: 'BEGIN\n  -- 触发逻辑\nEND' },
                      ]);
                      invalidatePreview();
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />新增触发器
                  </button>
                </div>
                {triggers.length === 0 ? (
                  <p className="db-muted-pad">暂无触发器定义。</p>
                ) : (
                  <div className="db-trigger-list">
                    {triggers.map((tr, i) => {
                      const isPersistedTrigger = !effectiveIsNew && existingTriggerNames.has(tr.name);
                      const isEnabled = tr.enabled !== false;
                      const toggleBusy = maintainBusyKey === `trigger:${tr.name}`;

                      return (
                        <div key={`${tr.name}-${i}`} className="db-trigger-card">
                          <div className="rd-fields">
                            <label>
                              触发器名称
                              <input value={tr.name} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setTriggers((p) => p.map((x, j) => (j === i ? { ...x, name: v } : x))); invalidatePreview(); }} />
                            </label>
                            <label>
                              触发时机
                              <select value={tr.timing} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setTriggers((p) => p.map((x, j) => (j === i ? { ...x, timing: v } : x))); invalidatePreview(); }}>
                                <option value="BEFORE">BEFORE</option>
                                <option value="AFTER">AFTER</option>
                                <option value="INSTEAD OF">INSTEAD OF</option>
                              </select>
                            </label>
                            <label>
                              触发事件
                              <select value={tr.event} disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setTriggers((p) => p.map((x, j) => (j === i ? { ...x, event: v } : x))); invalidatePreview(); }}>
                                <option value="INSERT">INSERT</option>
                                <option value="UPDATE">UPDATE</option>
                                <option value="DELETE">DELETE</option>
                              </select>
                            </label>
                            <div className="db-align-end" style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
                              {isPersistedTrigger && (
                                <>
                                  <Badge tone={isEnabled ? 'good' : 'warn'}>{isEnabled ? '已启用' : '已禁用'}</Badge>
                                  <button
                                    type="button"
                                    className="db-tb-btn"
                                    aria-label={`${isEnabled ? '禁用' : '启用'}触发器 ${tr.name}`}
                                    disabled={readOnly || Boolean(maintainBusyKey)}
                                    onClick={() => void handleToggleTrigger(tr, i)}
                                  >
                                    {toggleBusy ? <Spinner /> : <Power size={12} aria-hidden="true" />}
                                    <span>{isEnabled ? '禁用' : '启用'}</span>
                                  </button>
                                </>
                              )}
                              <button type="button" className="db-tb-btn is-danger" disabled={readOnly} onClick={() => { setTriggers((p) => p.filter((_, j) => j !== i)); invalidatePreview(); }}>
                                <Trash2 size={12} aria-hidden="true" />移除
                              </button>
                            </div>
                          </div>
                          <label>
                            触发执行体 (Statement)
                            <textarea
                              rows={3}
                              className="db-cell-textarea"
                              value={tr.statement}
                              disabled={readOnly}
                              onChange={(e) => { const v = e.currentTarget.value; setTriggers((p) => p.map((x, j) => (j === i ? { ...x, statement: v } : x))); invalidatePreview(); }}
                            />
                          </label>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {subTab === 'partitions' && (
              <div className="db-designer-section">
                <div className="db-designer-bar">
                  <button
                    type="button"
                    className="db-tb-btn is-primary"
                    disabled={readOnly}
                    onClick={() => {
                      const defaultVal = partitionStrategy.startsWith('RANGE')
                        ? (isPgFamily ? "FROM ('2026-01-01') TO ('2027-01-01')" : 'LESS THAN MAXVALUE')
                        : partitionStrategy.startsWith('LIST')
                          ? (isPgFamily ? "IN ('a')" : 'IN (1)')
                          : '';
                      setPartitions((prev) => [
                        ...prev,
                        { name: `p${prev.length + 1}`, values: defaultVal },
                      ]);
                      invalidatePreview();
                    }}
                  >
                    <Plus size={13} aria-hidden="true" />新增分区
                  </button>
                  <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>
                    分区定义修改后需点击「预览 DDL」并确认执行，不会静默落库
                  </span>
                </div>
                <div className="db-pad" style={{ display: 'grid', gap: 12 }}>
                  <div className="rd-fields">
                    <label>
                      分区策略 (PARTITION BY)
                      <select
                        aria-label="分区策略"
                        value={partitionStrategy}
                        disabled={readOnly}
                        onChange={(e) => { setPartitionStrategy(e.currentTarget.value); invalidatePreview(); }}
                      >
                        {PARTITION_STRATEGIES.map((st) => (
                          <option key={st || 'none'} value={st}>{st || '无分区'}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      分区表达式
                      <input
                        aria-label="分区表达式"
                        value={partitionExpression}
                        placeholder="如 YEAR(created_at) 或 created_at"
                        disabled={readOnly || !partitionStrategy}
                        onChange={(e) => { setPartitionExpression(e.currentTarget.value); invalidatePreview(); }}
                      />
                    </label>
                    <label>
                      子分区策略 (SUBPARTITION BY，可选)
                      <select
                        aria-label="子分区策略"
                        value={subpartitionStrategy}
                        disabled={readOnly || !partitionStrategy}
                        onChange={(e) => { setSubpartitionStrategy(e.currentTarget.value); invalidatePreview(); }}
                      >
                        {SUBPARTITION_STRATEGIES.map((st) => (
                          <option key={st || 'none'} value={st}>{st || '无子分区'}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      子分区表达式
                      <input
                        aria-label="子分区表达式"
                        value={subpartitionExpression}
                        placeholder="如 tenant_id"
                        disabled={readOnly || !partitionStrategy || !subpartitionStrategy}
                        onChange={(e) => { setSubpartitionExpression(e.currentTarget.value); invalidatePreview(); }}
                      />
                    </label>
                  </div>

                  {partitions.length === 0 ? (
                    <p className="db-muted-pad" style={{ margin: 0 }}>
                      暂无分区条目，选择分区策略后点击「新增分区」定义具体分区边界。
                    </p>
                  ) : (
                    <div className="db-partition-list" style={{ display: 'grid', gap: 8 }}>
                      <table className="db-mini-table db-designer-table">
                        <thead>
                          <tr>
                            <th>分区名称</th>
                            <th>值定义 (VALUES)</th>
                            <th>表空间 (Tablespace)</th>
                            <th>注释 (Comment)</th>
                            <th>统计</th>
                            <th>操作</th>
                          </tr>
                        </thead>
                        <tbody>
                          {partitions.map((pt, i) => (
                            <tr key={`${pt.name}-${i}`}>
                              <td>
                                <input
                                  aria-label={`分区名称 ${i + 1}`}
                                  value={pt.name}
                                  disabled={readOnly}
                                  onChange={(e) => {
                                    const v = e.currentTarget.value;
                                    setPartitions((p) => p.map((x, j) => (j === i ? { ...x, name: v } : x)));
                                    invalidatePreview();
                                  }}
                                />
                              </td>
                              <td>
                                <input
                                  aria-label={`分区值定义 ${i + 1}`}
                                  value={pt.values ?? ''}
                                  placeholder={isPgFamily ? "如 FROM ('2026-01-01') TO ('2027-01-01') / IN ('a')" : '如 LESS THAN (2027) / IN (1, 2)'}
                                  disabled={readOnly}
                                  onChange={(e) => {
                                    const v = e.currentTarget.value;
                                    setPartitions((p) => p.map((x, j) => (j === i ? { ...x, values: v || undefined } : x)));
                                    invalidatePreview();
                                  }}
                                />
                              </td>
                              <td>
                                <input
                                  aria-label={`分区表空间 ${i + 1}`}
                                  value={pt.tablespace ?? ''}
                                  placeholder="可选"
                                  disabled={readOnly}
                                  onChange={(e) => {
                                    const v = e.currentTarget.value;
                                    setPartitions((p) => p.map((x, j) => (j === i ? { ...x, tablespace: v || undefined } : x)));
                                    invalidatePreview();
                                  }}
                                />
                              </td>
                              <td>
                                <input
                                  aria-label={`分区注释 ${i + 1}`}
                                  value={pt.comment ?? ''}
                                  placeholder="可选"
                                  disabled={readOnly}
                                  onChange={(e) => {
                                    const v = e.currentTarget.value;
                                    setPartitions((p) => p.map((x, j) => (j === i ? { ...x, comment: v || undefined } : x)));
                                    invalidatePreview();
                                  }}
                                />
                              </td>
                              <td style={{ whiteSpace: 'nowrap', fontSize: '0.72rem', color: 'var(--muted)' }}>
                                {pt.rowCountEstimate !== undefined ? `≈${pt.rowCountEstimate} 行` : '—'}
                              </td>
                              <td>
                                <button
                                  type="button"
                                  className="db-icon-btn"
                                  aria-label={`删除分区 ${pt.name}`}
                                  disabled={readOnly}
                                  onClick={() => {
                                    setPartitions((p) => p.filter((_, j) => j !== i));
                                    invalidatePreview();
                                  }}
                                >
                                  <Trash2 size={12} aria-hidden="true" />
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              </div>
            )}

            {subTab === 'options' && (
              <div className="db-designer-section db-pad">
                <div className="rd-fields">
                  {(isMySqlFamily || (!isPgFamily && !isSqlite)) && (
                    <>
                      <label>
                        存储引擎 (Engine)
                        <input
                          aria-label="存储引擎 (Engine)"
                          value={storageEngine}
                          placeholder="如 InnoDB"
                          disabled={readOnly}
                          onChange={(e) => { setStorageEngine(e.currentTarget.value); invalidatePreview(); }}
                        />
                      </label>
                      <label>
                        字符集 (Charset)
                        <input
                          aria-label="字符集 (Charset)"
                          value={charset}
                          placeholder="如 utf8mb4"
                          disabled={readOnly}
                          onChange={(e) => { setCharset(e.currentTarget.value); invalidatePreview(); }}
                        />
                      </label>
                      <label>
                        排序规则 (Collation)
                        <input
                          aria-label="排序规则 (Collation)"
                          value={collation}
                          placeholder="如 utf8mb4_unicode_ci"
                          disabled={readOnly}
                          onChange={(e) => { setCollation(e.currentTarget.value); invalidatePreview(); }}
                        />
                      </label>
                      <label>
                        初始自增值 (AUTO_INCREMENT)
                        <input
                          type="number"
                          min={1}
                          aria-label="初始自增值 (AUTO_INCREMENT)"
                          value={autoIncrement}
                          disabled={readOnly}
                          onChange={(e) => { setAutoIncrement(e.currentTarget.value); invalidatePreview(); }}
                        />
                      </label>
                    </>
                  )}

                  {isMySqlFamily && (
                    <label>
                      行格式 (ROW_FORMAT)
                      <select
                        aria-label="行格式 (ROW_FORMAT)"
                        value={rowFormat}
                        disabled={readOnly}
                        onChange={(e) => { setRowFormat(e.currentTarget.value); invalidatePreview(); }}
                      >
                        {MYSQL_ROW_FORMATS.map((fmt) => (
                          <option key={fmt || 'auto'} value={fmt}>{fmt || '默认'}</option>
                        ))}
                      </select>
                    </label>
                  )}

                  {!isSqlite && (
                    <>
                      <label>
                        表空间 (Tablespace)
                        <input
                          aria-label="表空间 (Tablespace)"
                          value={tablespace}
                          placeholder={isPgFamily ? '如 pg_default' : '如 innodb_file_per_table'}
                          disabled={readOnly}
                          onChange={(e) => { setTablespace(e.currentTarget.value); invalidatePreview(); }}
                        />
                      </label>
                      <label>
                        压缩算法 (Compression)
                        <input
                          aria-label="压缩算法 (Compression)"
                          value={compression}
                          placeholder={isPgFamily ? '如 pglz / lz4' : '如 ZLIB / LZ4 / NONE'}
                          disabled={readOnly}
                          onChange={(e) => { setCompression(e.currentTarget.value); invalidatePreview(); }}
                        />
                      </label>
                    </>
                  )}

                  {isPgFamily && (
                    <>
                      <label>
                        填充因子 (fillfactor)
                        <input
                          type="number"
                          min={10}
                          max={100}
                          aria-label="填充因子 (fillfactor)"
                          placeholder="10 - 100"
                          value={fillfactor}
                          disabled={readOnly}
                          onChange={(e) => { setFillfactor(e.currentTarget.value); invalidatePreview(); }}
                        />
                      </label>
                      <label className="rd-check db-align-end">
                        <input
                          type="checkbox"
                          aria-label="UNLOGGED 非日志表"
                          checked={unlogged}
                          disabled={readOnly}
                          onChange={(e) => { setUnlogged(e.currentTarget.checked); invalidatePreview(); }}
                        />
                        UNLOGGED（非日志表，不写 WAL）
                      </label>
                    </>
                  )}

                  {isSqlite && (
                    <>
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          aria-label="WITHOUT ROWID"
                          checked={withoutRowId}
                          disabled={readOnly}
                          onChange={(e) => { setWithoutRowId(e.currentTarget.checked); invalidatePreview(); }}
                        />
                        WITHOUT ROWID（聚簇主键存储）
                      </label>
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          aria-label="STRICT 严格类型表"
                          checked={strict}
                          disabled={readOnly}
                          onChange={(e) => { setStrict(e.currentTarget.checked); invalidatePreview(); }}
                        />
                        STRICT（严格列类型检查）
                      </label>
                    </>
                  )}

                  <label className="db-span-2">
                    表注释 (Comment)
                    <input
                      aria-label="表注释 (Comment)"
                      value={tableComment}
                      placeholder="描述此数据表用途…"
                      disabled={readOnly}
                      onChange={(e) => { setTableComment(e.currentTarget.value); invalidatePreview(); }}
                    />
                  </label>
                </div>
              </div>
            )}

            {subTab === 'ddl' && (
              <div className="db-designer-section db-pad">
                <div className="db-designer-bar">
                  <button type="button" className="db-tb-btn" disabled={previewBusy} onClick={() => void runPreviewDdl()}>
                    {previewBusy ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}刷新 DDL 预览
                  </button>
                  {preview?.sql && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => void writeClipboardText(api, preview.sql).then(() => { setCopied(true); window.setTimeout(() => setCopied(false), 1500); })}
                    >
                      {copied ? <Check size={13} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
                      {copied ? '已复制' : '复制 DDL'}
                    </button>
                  )}
                </div>
                {preview?.warnings && preview.warnings.length > 0 && (
                  <Notice tone="warn">{preview.warnings.join('；')}</Notice>
                )}
                {preview?.destructive && (
                  <Notice tone="warn">
                    <div>
                      <strong><AlertTriangle size={14} aria-hidden="true" /> 检测到破坏性结构变更（如删列或重建表）</strong>
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={confirmDestructive}
                          onChange={(e) => setConfirmDestructive(e.currentTarget.checked)}
                        />
                        我已核对以下 SQL 并确认执行破坏性结构变更
                      </label>
                    </div>
                  </Notice>
                )}
                <pre className="db-ddl-pre" aria-label="DDL 预览SQL">
                  {preview ? (preview.sql || preview.statements.join(';\n') || '-- 当前结构无差异变更') : '-- 点击「预览 DDL」生成变更脚本'}
                </pre>
              </div>
            )}
          </div>
        </div>
      ) : (
        <div className="db-designer-body db-pad">
          {(objectKind === 'view' || objectKind === 'materialized_view') && (
            <div className="db-subform">
              <div className="rd-fields">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={viewDef.orReplace ?? true}
                    disabled={readOnly}
                    onChange={(e) => { setViewDef((v) => ({ ...v, orReplace: e.currentTarget.checked })); invalidatePreview(); }}
                  />
                  CREATE OR REPLACE
                </label>
                <label>
                  CHECK OPTION（可选）
                  <select value={viewDef.checkOption ?? ''} disabled={readOnly} onChange={(e) => { setViewDef((v) => ({ ...v, checkOption: e.currentTarget.value || undefined })); invalidatePreview(); }}>
                    <option value="">无</option>
                    <option value="CASCADED">CASCADED</option>
                    <option value="LOCAL">LOCAL</option>
                  </select>
                </label>
              </div>
              <div className="db-designer-editor-wrap">
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    flexWrap: 'wrap',
                  }}
                >
                  <label className="db-field-label"><Code2 size={13} aria-hidden="true" /> 视图查询定义 (SELECT SQL)</label>
                  <div className="db-toolbar-group" role="group" aria-label="视图编辑模式切换">
                    <button
                      type="button"
                      className={`db-tb-btn${viewEditorMode === 'sql' ? ' is-primary' : ''}`}
                      aria-pressed={viewEditorMode === 'sql'}
                      onClick={() => setViewEditorMode('sql')}
                    >
                      <Code2 size={12} aria-hidden="true" /><span>SQL 源码</span>
                    </button>
                    <button
                      type="button"
                      className={`db-tb-btn${viewEditorMode === 'builder' ? ' is-primary' : ''}`}
                      aria-pressed={viewEditorMode === 'builder'}
                      onClick={() => setViewEditorMode('builder')}
                    >
                      <Wand2 size={12} aria-hidden="true" /><span>可视化查询构建器</span>
                    </button>
                  </div>
                </div>
                {viewEditorMode === 'sql' ? (
                  <SqlDefinitionEditor
                    ariaLabel="视图定义 SQL 编辑器"
                    engine={connection.engine}
                    value={viewDef.querySql}
                    readOnly={readOnly}
                    onChange={(next) => { setViewDef((v) => ({ ...v, querySql: next })); invalidatePreview(); }}
                  />
                ) : (
                  <div
                    aria-label="视图可视化查询构建器"
                    style={{
                      display: 'flex',
                      flexDirection: 'column',
                      minHeight: 360,
                      border: '1px solid var(--line)',
                      borderRadius: 6,
                      overflow: 'hidden',
                    }}
                  >
                    {completionLoading && !completionIndex ? (
                      <p className="rd-loading db-pad"><Spinner />正在加载当前库的表与列元数据…</p>
                    ) : (
                      <VisualQueryBuilder
                        engine={connection.engine}
                        completionIndex={completionIndex}
                        completion={completionIndex}
                        initialSql={viewDef.querySql}
                        mode="view"
                        applyLabel="应用到视图 SQL"
                        onCopySql={(genSql) => void writeClipboardText(api, genSql).then(() => setFeedback('已复制生成的视图查询 SQL。'))}
                        onApplySql={(genSql) => {
                          const cleaned = normalizeViewQuerySql(genSql);
                          if (!cleaned) return;
                          setViewDef((v) => ({ ...v, querySql: cleaned }));
                          invalidatePreview();
                          setViewEditorMode('sql');
                          setFeedback('已将可视化构建的 SQL 回填到视图定义，请点击「预览 DDL」核对后再应用。');
                        }}
                      />
                    )}
                  </div>
                )}
              </div>
            </div>
          )}

          {(objectKind === 'function' || objectKind === 'procedure') && (
            <div className="db-subform">
              <div className="rd-fields">
                {objectKind === 'function' && (
                  <label>
                    返回类型 (RETURN TYPE)
                    <input value={routineDef.returnType ?? ''} disabled={readOnly} onChange={(e) => { setRoutineDef((r) => ({ ...r, returnType: e.currentTarget.value })); invalidatePreview(); }} />
                  </label>
                )}
                <label>
                  过程语言 (Language)
                  <input value={routineDef.language ?? 'SQL'} disabled={readOnly} onChange={(e) => { setRoutineDef((r) => ({ ...r, language: e.currentTarget.value })); invalidatePreview(); }} />
                </label>
                <label className="rd-check db-align-end">
                  <input type="checkbox" checked={routineDef.orReplace ?? true} disabled={readOnly} onChange={(e) => { setRoutineDef((r) => ({ ...r, orReplace: e.currentTarget.checked })); invalidatePreview(); }} />
                  OR REPLACE
                </label>
                <label className="rd-check db-align-end">
                  <input type="checkbox" checked={Boolean(routineDef.deterministic)} disabled={readOnly} onChange={(e) => { setRoutineDef((r) => ({ ...r, deterministic: e.currentTarget.checked })); invalidatePreview(); }} />
                  DETERMINISTIC
                </label>
              </div>
              <div className="db-designer-section">
                <div className="db-designer-bar">
                  <strong>参数列表</strong>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={readOnly}
                    onClick={() => {
                      setRoutineDef((r) => ({ ...r, params: [...(r.params ?? []), { mode: 'IN', name: `p_${(r.params?.length ?? 0) + 1}`, type: 'INT' }] }));
                      invalidatePreview();
                    }}
                  >
                    <Plus size={12} aria-hidden="true" />添加参数
                  </button>
                </div>
                {(routineDef.params ?? []).map((p, idx) => (
                  <div key={idx} className="db-filter-row">
                    <select value={p.mode ?? 'IN'} disabled={readOnly} onChange={(e) => { const m = e.currentTarget.value as 'IN' | 'OUT' | 'INOUT'; setRoutineDef((r) => ({ ...r, params: (r.params ?? []).map((x, j) => (j === idx ? { ...x, mode: m } : x)) })); invalidatePreview(); }}>
                      <option value="IN">IN</option>
                      <option value="OUT">OUT</option>
                      <option value="INOUT">INOUT</option>
                    </select>
                    <input value={p.name} placeholder="参数名" disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setRoutineDef((r) => ({ ...r, params: (r.params ?? []).map((x, j) => (j === idx ? { ...x, name: v } : x)) })); invalidatePreview(); }} />
                    <input value={p.type} placeholder="类型" disabled={readOnly} onChange={(e) => { const v = e.currentTarget.value; setRoutineDef((r) => ({ ...r, params: (r.params ?? []).map((x, j) => (j === idx ? { ...x, type: v } : x)) })); invalidatePreview(); }} />
                    <button type="button" className="db-icon-btn" disabled={readOnly} onClick={() => { setRoutineDef((r) => ({ ...r, params: (r.params ?? []).filter((_, j) => j !== idx) })); invalidatePreview(); }}>
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
              </div>
              <div className="db-designer-editor-wrap">
                <label className="db-field-label"><Code2 size={13} aria-hidden="true" /> {objectKind === 'function' ? '函数体' : '存储过程体'}</label>
                <SqlDefinitionEditor
                  ariaLabel="例程定义 SQL 编辑器"
                  engine={connection.engine}
                  value={routineDef.body}
                  readOnly={readOnly}
                  onChange={(next) => { setRoutineDef((r) => ({ ...r, body: next })); invalidatePreview(); }}
                />
              </div>
            </div>
          )}

          {objectKind === 'event' && (
            <div className="db-subform">
              {!effectiveIsNew && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <Badge tone={eventDef.status === 'DISABLED' || eventDef.status === 'SLAVESIDE_DISABLED' ? 'warn' : 'good'}>
                    当前事件状态：{eventDef.status === 'DISABLED' ? '已禁用 (DISABLED)' : eventDef.status === 'SLAVESIDE_DISABLED' ? '从库禁用' : '已启用 (ENABLED)'}
                  </Badge>
                  <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
                    可使用顶部「立即启用 / 立即禁用」按钮直接切换调度状态
                  </span>
                </div>
              )}
              <div className="rd-fields">
                <label>
                  调度计划 (ON SCHEDULE)
                  <input value={eventDef.schedule} placeholder="EVERY 1 DAY" disabled={readOnly} onChange={(e) => { setEventDef((ev) => ({ ...ev, schedule: e.currentTarget.value })); invalidatePreview(); }} />
                </label>
                <label>
                  状态
                  <select value={eventDef.status ?? 'ENABLED'} disabled={readOnly} onChange={(e) => { setEventDef((ev) => ({ ...ev, status: e.currentTarget.value as DbEventDef['status'] })); invalidatePreview(); }}>
                    <option value="ENABLED">启用 (ENABLED)</option>
                    <option value="DISABLED">禁用 (DISABLED)</option>
                  </select>
                </label>
              </div>
              <div className="db-designer-editor-wrap">
                <label className="db-field-label"><Sparkles size={13} aria-hidden="true" /> 事件执行语句体</label>
                <SqlDefinitionEditor
                  ariaLabel="事件定义 SQL 编辑器"
                  engine={connection.engine}
                  value={eventDef.body}
                  readOnly={readOnly}
                  onChange={(next) => { setEventDef((ev) => ({ ...ev, body: next })); invalidatePreview(); }}
                />
              </div>
            </div>
          )}

          {objectKind === 'sequence' && (
            <div className="db-subform">
              {!effectiveIsNew && (
                <div
                  aria-label="序列运行态信息"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                    padding: '8px 10px',
                    borderRadius: 6,
                    border: '1px solid var(--line)',
                    background: 'var(--chrome)',
                  }}
                >
                  <Badge tone="info">
                    当前值 (currentValue)：{sequenceDef.currentValue !== undefined ? sequenceDef.currentValue : '未读取'}
                  </Badge>
                  <Badge tone={sequenceDef.isCalled === false ? 'warn' : 'good'}>
                    调用状态 (isCalled)：{sequenceDef.isCalled === undefined ? '未知' : sequenceDef.isCalled ? '已调用 (true)' : '未调用 (false)'}
                  </Badge>
                </div>
              )}

              <div className="rd-fields">
                <label>
                  数据类型
                  <select value={sequenceDef.dataType ?? 'BIGINT'} disabled={readOnly} onChange={(e) => { setSequenceDef((s) => ({ ...s, dataType: e.currentTarget.value })); invalidatePreview(); }}>
                    <option value="BIGINT">BIGINT</option>
                    <option value="INTEGER">INTEGER</option>
                    <option value="SMALLINT">SMALLINT</option>
                  </select>
                </label>
                <label>
                  起始值 (START WITH)
                  <input type="number" value={sequenceDef.startWith ?? 1} disabled={readOnly} onChange={(e) => { setSequenceDef((s) => ({ ...s, startWith: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })); invalidatePreview(); }} />
                </label>
                <label>
                  步长 (INCREMENT BY)
                  <input type="number" value={sequenceDef.incrementBy ?? 1} disabled={readOnly} onChange={(e) => { setSequenceDef((s) => ({ ...s, incrementBy: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })); invalidatePreview(); }} />
                </label>
                <label>
                  缓存数量 (CACHE)
                  <input type="number" min={1} value={sequenceDef.cacheSize ?? 1} disabled={readOnly} onChange={(e) => { setSequenceDef((s) => ({ ...s, cacheSize: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })); invalidatePreview(); }} />
                </label>
                <label>
                  最小值 (MINVALUE，可选)
                  <input type="number" value={sequenceDef.minValue ?? ''} disabled={readOnly} onChange={(e) => { setSequenceDef((s) => ({ ...s, minValue: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })); invalidatePreview(); }} />
                </label>
                <label>
                  最大值 (MAXVALUE，可选)
                  <input type="number" value={sequenceDef.maxValue ?? ''} disabled={readOnly} onChange={(e) => { setSequenceDef((s) => ({ ...s, maxValue: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })); invalidatePreview(); }} />
                </label>
                <label className="rd-check db-span-2">
                  <input type="checkbox" checked={Boolean(sequenceDef.cycle)} disabled={readOnly} onChange={(e) => { setSequenceDef((s) => ({ ...s, cycle: e.currentTarget.checked })); invalidatePreview(); }} />
                  达到边界后循环 (CYCLE)
                </label>
              </div>

              {!effectiveIsNew && (
                <section
                  aria-label="设置序列当前值"
                  className="db-trigger-card"
                  style={{ display: 'grid', gap: 10 }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
                    <strong style={{ fontSize: '0.84rem' }}>设置当前值 (set_sequence_value)</strong>
                    <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>
                      先预览 SQL 核对后再执行，支持配置 is_called 标记
                    </span>
                  </div>
                  <div className="rd-fields">
                    <label>
                      目标当前值
                      <input
                        type="number"
                        aria-label="序列目标当前值"
                        placeholder="输入目标整数值，如 1000"
                        value={seqNextVal}
                        disabled={readOnly || seqValueBusy}
                        onChange={(e) => {
                          setSeqNextVal(e.currentTarget.value);
                          setSeqValuePreview(undefined);
                          setConfirmSeqDestructive(false);
                        }}
                      />
                    </label>
                    <label className="rd-check db-align-end">
                      <input
                        type="checkbox"
                        aria-label="标记为已调用 (is_called)"
                        checked={seqIsCalled}
                        disabled={readOnly || seqValueBusy}
                        onChange={(e) => {
                          setSeqIsCalled(e.currentTarget.checked);
                          setSeqValuePreview(undefined);
                          setConfirmSeqDestructive(false);
                        }}
                      />
                      标记为已调用 (is_called)
                    </label>
                    <div className="db-align-end" style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        className="db-tb-btn"
                        disabled={seqValueBusy}
                        onClick={() => void handlePreviewSequenceValue()}
                      >
                        {seqValueBusy ? <Spinner /> : <Eye size={12} aria-hidden="true" />}
                        <span>预览设置当前值</span>
                      </button>
                      <button
                        type="button"
                        className="db-tb-btn is-primary"
                        disabled={readOnly || seqValueBusy || (Boolean(seqValuePreview?.destructive) && !confirmSeqDestructive)}
                        onClick={() => void handleApplySequenceValue()}
                      >
                        {seqValueBusy ? <Spinner /> : <Play size={12} aria-hidden="true" />}
                        <span>执行设置当前值</span>
                      </button>
                    </div>
                  </div>

                  {seqValuePreview && (
                    <div className="db-designer-preview-box">
                      {seqValuePreview.warnings.length > 0 && (
                        <Notice tone="warn">{seqValuePreview.warnings.join('；')}</Notice>
                      )}
                      {seqValuePreview.destructive && (
                        <label className="rd-check">
                          <input
                            type="checkbox"
                            checked={confirmSeqDestructive}
                            onChange={(e) => setConfirmSeqDestructive(e.currentTarget.checked)}
                          />
                          我已核对以下序列变更 SQL 并确认执行
                        </label>
                      )}
                      <pre className="db-ddl-pre" aria-label="设置序列当前值预览SQL">
                        {seqValuePreview.sql || seqValuePreview.statements.join(';\n')}
                      </pre>
                    </div>
                  )}
                </section>
              )}
            </div>
          )}

          {preview && (
            <div className="db-designer-preview-box">
              <div className="db-designer-bar">
                <strong>DDL 预览</strong>
                {preview.destructive && (
                  <label className="rd-check">
                    <input type="checkbox" checked={confirmDestructive} onChange={(e) => setConfirmDestructive(e.currentTarget.checked)} />
                    确认执行破坏性变更
                  </label>
                )}
              </div>
              {preview.warnings.length > 0 && <Notice tone="warn">{preview.warnings.join('；')}</Notice>}
              <pre className="db-ddl-pre">{preview.sql || preview.statements.join(';\n')}</pre>
            </div>
          )}
        </div>
      )}

      {routineRunnerOpen && (objectKind === 'function' || objectKind === 'procedure') && (
        <DbRoutineRunnerModal
          api={api}
          connection={connection}
          session={effectiveSession}
          database={database}
          schema={schema}
          kind={objectKind}
          name={originalInspect?.name ?? objectName ?? name.trim()}
          params={routineDef.params && routineDef.params.length > 0 ? routineDef.params : (originalInspect?.routine ? [] : undefined)}
          onEnsureSession={async () => ensureActiveSession()}
          onSessionChange={(next) => setLocalSession(next)}
          onClose={() => setRoutineRunnerOpen(false)}
          onLog={onLog}
        />
      )}
    </div>
  );
}

export function DependenciesModal({
  api,
  connectionId,
  sessionId,
  database,
  schema,
  objectKind,
  objectName,
  onJumpToObject,
  onCancel,
}: {
  api: Bridge;
  connectionId: string;
  sessionId?: string;
  database?: string;
  schema?: string;
  objectKind: DbObjectKind;
  objectName: string;
  onJumpToObject: (edge: DbDependencyEdge) => void;
  onCancel: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<DbDependenciesResult>();
  const [error, setError] = useState('');

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    api.call('db.meta.dependencies', {
      connectionId,
      ...(sessionId ? { sessionId } : {}),
      ...(database ? { database } : {}),
      ...(schema ? { schema } : {}),
      objectKind,
      objectName,
    })
      .then((res) => { if (live) setResult(res); })
      .catch((cause) => { if (live) setError(faultText(cause)); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [api, connectionId, database, objectKind, objectName, schema, sessionId]);

  function renderEdgeList(edges: DbDependencyEdge[], emptyText: string) {
    if (edges.length === 0) return <p className="db-muted-pad">{emptyText}</p>;
    return (
      <ul className="db-deps-list">
        {edges.map((edge, idx) => (
          <li key={`${edge.kind}-${edge.schema ?? ''}-${edge.name}-${idx}`} className="db-deps-row">
            <div className="db-deps-info">
              <strong>{edge.schema ? `${edge.schema}.${edge.name}` : edge.name}</strong>
              <Badge tone="info">{DB_OBJECT_KIND_LABELS[edge.kind]}</Badge>
              <Badge tone="neutral">{RELATION_LABELS[edge.relation] ?? edge.relation}</Badge>
              {edge.detail && <small>{edge.detail}</small>}
            </div>
            <button
              type="button"
              className="rd-button db-btn-xs"
              onClick={() => { onJumpToObject(edge); onCancel(); }}
            >
              跳转<ArrowRight size={12} aria-hidden="true" />
            </button>
          </li>
        ))}
      </ul>
    );
  }

  return (
    <Modal
      title={`对象依赖关系 · ${objectName}`}
      description={`查看 ${DB_OBJECT_KIND_LABELS[objectKind]} ${objectName} 的上游引用与下游被引用关系，支持一键跳转。`}
      onDismiss={onCancel}
      className="db-discover-modal"
    >
      <div className="rd-dialog-body">
        {loading && <p className="rd-loading"><Spinner />正在分析对象依赖关系…</p>}
        {error && <Notice tone="error">{error}</Notice>}
        {!loading && !error && result && (
          <div className="db-deps-grid">
            <section className="db-deps-panel">
              <h4>本对象引用 ({result.references.length})</h4>
              {renderEdgeList(result.references, '当前对象未引用其他外部对象。')}
            </section>
            <section className="db-deps-panel">
              <h4>被以下对象引用 ({result.referencedBy.length})</h4>
              {renderEdgeList(result.referencedBy, '当前没有其他对象引用此对象。')}
            </section>
          </div>
        )}
        {!loading && !error && !result && (
          <EmptyState icon={<GitBranch size={18} />} title="暂无依赖信息">未能查询到依赖边。</EmptyState>
        )}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button primary" data-focus-initial onClick={onCancel}>关闭</button>
      </footer>
    </Modal>
  );
}
