import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRightLeft, Bookmark, Check, ChevronDown, ChevronLeft,
  ChevronRight, ChevronUp, Copy, Database, Download, FileCode2, GitCompare,
  Play, Plus, RefreshCw, Save, Search, ShieldAlert, Square, Table2, Trash2,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbDataDiffOptions,
  DbDataDiffPlanResult,
  DbDataDiffRowAction,
  DbDataDiffRowSample,
  DbDataDiffRowsResult,
  DbDataDiffTableSpec,
  DbDataSyncTableOption,
  DbDiffDoneEventData,
  DbDiffProgressEventData,
  DbJobSpec,
  DbJobSummary,
  DbObjectKind,
  DbProfile,
  DbSchemaDiffItem,
  DbSchemaDiffOptions,
  DbSchemaDiffPlanResult,
  DbSchemaTableMapping,
  DbSyncDirection,
} from '@relaydock/protocol';
import { faultText, percent, requestKey } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Notice, Spinner } from '../../ui';
import {
  DB_ENV_META,
  DB_OBJECT_KIND_LABELS,
  getEngineMeta,
  sanitizeDefaultFileName,
} from './utils';

export type DbSyncTransferMode = 'transfer' | 'schema_sync' | 'data_sync';

export interface DbSyncTransferPaneProps {
  api: Bridge;
  mode: DbSyncTransferMode;
  connections: DbConnection[];
  defaultSourceConnectionId?: string;
  defaultSourceDatabase?: string;
  defaultSourceSchema?: string;
  defaultTargetConnectionId?: string;
  defaultTargetDatabase?: string;
  defaultTargetSchema?: string;
  defaultTables?: string[];
  initialProfile?: DbProfile;
  initialSchemaPlan?: DbSchemaDiffPlanResult;
  onProfilesChanged?: () => void;
  onJobStarted: (jobId: string, job?: DbJobSummary) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export type SideBySideLineKind = 'equal' | 'add' | 'del' | 'modify';

export interface SideBySideDiffLine {
  leftLineNo: number | null;
  leftText: string;
  leftKind: 'eq' | 'del' | 'empty';
  rightLineNo: number | null;
  rightText: string;
  rightKind: 'eq' | 'add' | 'empty';
  kind: SideBySideLineKind;
}

interface TypeOverrideRow {
  id: string;
  sourceType: string;
  targetType: string;
}

interface ColMapRow {
  id: string;
  sourceCol: string;
  targetCol: string;
}

interface SchemaTableMapRow {
  id: string;
  sourceTable: string;
  targetTable: string;
  columns: ColMapRow[];
}

interface DataTableConfig {
  targetTable: string;
  matchKeysText: string;
  whereClause: string;
  columnMappings?: ColMapRow[];
}

interface DataSyncActionChoice {
  applyInserts: boolean;
  applyUpdates: boolean;
  applyDeletes: boolean;
}

interface DataTableRowSelection {
  mode: 'exclude' | 'whitelist';
  selectedRowIds: string[];
  excludedRowIds: string[];
  hint?: string;
}

interface ExpandedDataRowsState {
  open: boolean;
  loading: boolean;
  error: string;
  actionFilter: 'all' | DbDataDiffRowAction;
  search: string;
  offset: number;
  limit: number;
  result?: DbDataDiffRowsResult;
  activeRowId?: string;
  knownRowActions?: Record<string, DbDataDiffRowAction>;
}

type ExtraTransferBucket = 'views' | 'routines' | 'triggers' | 'events' | 'sequences';

const DATA_ROWS_PAGE_SIZE = 50;
const LCS_CELL_BUDGET = 250_000;

const MODE_META: Record<DbSyncTransferMode, { title: string; subtitle: string; runLabel: string }> = {
  transfer: {
    title: '数据传输',
    subtitle: '同构/异构关系型全对象流式迁移与 MongoDB/Redis 同引擎传输，支持类型覆盖、高级写入选项与导出 SQL 脚本。',
    runLabel: '开始数据传输',
  },
  schema_sync: {
    title: '结构同步 (Schema Diff)',
    subtitle: '支持单向/反向/双向比对、异名表列映射与左右并排红绿逐行 DDL Diff，按外键拓扑排序生成增量 DDL。',
    runLabel: '执行结构同步',
  },
  data_sync: {
    title: '数据同步 (Data Diff)',
    subtitle: '支持单向/反向/双向比对、异名列映射、分页逐行勾选与字段级红绿 Diff，按批限速安全同步。',
    runLabel: '执行数据同步',
  },
};

const SYNC_DIRECTION_META: ReadonlyArray<{
  value: DbSyncDirection;
  label: string;
  hint: string;
}> = [
  {
    value: 'source_to_target',
    label: '源 → 目标',
    hint: '以源库为基准，将差异同步应用至目标库（→ 目标库）。',
  },
  {
    value: 'target_to_source',
    label: '目标 → 源',
    hint: '以目标库为基准，将差异反向同步应用至源库（← 源库）。',
  },
  {
    value: 'bidirectional',
    label: '双向同步 ⇄',
    hint: '双向识别双方差异，可对每一差异项/行独立切换目标生效侧（→ 目标库 / ← 源库）。',
  },
];

const RELATIONAL_TRANSFER_OBJECT_KINDS: ReadonlyArray<{
  kind: DbObjectKind;
  label: string;
  bucket?: ExtraTransferBucket;
}> = [
  { kind: 'table', label: '表' },
  { kind: 'view', label: '视图', bucket: 'views' },
  { kind: 'materialized_view', label: '物化视图', bucket: 'views' },
  { kind: 'function', label: '函数', bucket: 'routines' },
  { kind: 'procedure', label: '存储过程', bucket: 'routines' },
  { kind: 'trigger', label: '触发器', bucket: 'triggers' },
  { kind: 'event', label: '事件', bucket: 'events' },
  { kind: 'sequence', label: '序列', bucket: 'sequences' },
];

const EXTRA_TRANSFER_BUCKET_META: ReadonlyArray<{
  bucket: ExtraTransferBucket;
  label: string;
  kinds: DbObjectKind[];
  placeholder: string;
}> = [
  { bucket: 'views', label: '视图 / 物化视图 (views)', kinds: ['view', 'materialized_view'], placeholder: '逗号分隔名称（留空则传输全部），如 v_active_users, mv_daily_stats' },
  { bucket: 'routines', label: '函数 / 存储过程 (routines)', kinds: ['function', 'procedure'], placeholder: '逗号分隔名称（留空则传输全部），如 fn_calc_tax, sp_close_order' },
  { bucket: 'triggers', label: '触发器 (triggers)', kinds: ['trigger'], placeholder: '逗号分隔名称（留空则传输全部），如 trg_orders_audit' },
  { bucket: 'events', label: '事件 (events)', kinds: ['event'], placeholder: '逗号分隔名称（留空则传输全部），如 ev_nightly_cleanup' },
  { bucket: 'sequences', label: '序列 (sequences)', kinds: ['sequence'], placeholder: '逗号分隔名称（留空则传输全部），如 seq_order_no' },
];

const SQL_KEYWORDS = new Set([
  'ADD', 'AFTER', 'ALL', 'ALTER', 'ALWAYS', 'AND', 'AS', 'ASC', 'AUTO_INCREMENT', 'AUTOINCREMENT',
  'BEFORE', 'BEGIN', 'BTREE', 'BY', 'CASCADE', 'CASE', 'CHANGE', 'CHARACTER', 'CHARSET', 'CHECK',
  'COLLATE', 'COLUMN', 'COMMENT', 'CONSTRAINT', 'CREATE', 'CURRENT_TIMESTAMP', 'DATABASE',
  'DECLARE', 'DEFAULT', 'DEFERRABLE', 'DELETE', 'DESC', 'DISTINCT', 'DO', 'DROP', 'EACH', 'ELSE',
  'ENABLE', 'END', 'ENGINE', 'EVENT', 'EXISTS', 'FALSE', 'FOR', 'FOREIGN', 'FROM', 'FULLTEXT',
  'FUNCTION', 'GENERATED', 'GROUP', 'HASH', 'HAVING', 'IDENTITY', 'IF', 'IGNORE', 'IN', 'INDEX',
  'INNER', 'INSERT', 'INTO', 'IS', 'JOIN', 'KEY', 'LEFT', 'LIKE', 'MATERIALIZED', 'MODIFY', 'NO',
  'NOT', 'NULL', 'ON', 'OR', 'ORDER', 'OUTER', 'PARTITION', 'PRIMARY', 'PROCEDURE', 'REFERENCES',
  'RENAME', 'REPLACE', 'RESTRICT', 'RETURN', 'RETURNS', 'RIGHT', 'ROW', 'SCHEMA', 'SELECT',
  'SEQUENCE', 'SET', 'SPATIAL', 'START', 'STORED', 'TABLE', 'TEMP', 'TEMPORARY', 'THEN', 'TO',
  'TRIGGER', 'TRUE', 'UNION', 'UNIQUE', 'UNSIGNED', 'UPDATE', 'USING', 'VALUES', 'VIEW', 'VIRTUAL',
  'WHEN', 'WHERE', 'WITH', 'WITHOUT', 'ZEROFILL', 'ZONE',
]);

const SQL_TYPES = new Set([
  'BIGINT', 'BIGSERIAL', 'BINARY', 'BIT', 'BLOB', 'BOOL', 'BOOLEAN', 'BYTEA', 'CHAR', 'CLOB',
  'DATE', 'DATETIME', 'DECIMAL', 'DOUBLE', 'ENUM', 'FLOAT', 'INT', 'INT2', 'INT4', 'INT8',
  'INTEGER', 'JSON', 'JSONB', 'LONGBLOB', 'LONGTEXT', 'MEDIUMBLOB', 'MEDIUMINT', 'MEDIUMTEXT',
  'NCHAR', 'NUMBER', 'NUMERIC', 'NVARCHAR', 'NVARCHAR2', 'REAL', 'SERIAL', 'SMALLINT',
  'SMALLSERIAL', 'TEXT', 'TIME', 'TIMESTAMP', 'TIMESTAMPTZ', 'TINYBLOB', 'TINYINT', 'TINYTEXT',
  'UUID', 'VARBINARY', 'VARCHAR', 'VARCHAR2', 'XML', 'YEAR',
]);

interface SqlToken {
  kind: 'comment' | 'string' | 'ident' | 'number' | 'keyword' | 'type' | 'plain';
  text: string;
}

function tokenizeSqlLine(line: string): SqlToken[] {
  if (!line) return [];
  const tokens: SqlToken[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const ch = line[i];
    // Line comment: -- ...
    if (ch === '-' && i + 1 < n && line[i + 1] === '-') {
      tokens.push({ kind: 'comment', text: line.slice(i) });
      break;
    }
    // Single-quoted SQL string literal
    if (ch === '\'') {
      let j = i + 1;
      while (j < n) {
        if (line[j] === '\'' && line[j + 1] === '\'') {
          j += 2;
        } else if (line[j] === '\'') {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      tokens.push({ kind: 'string', text: line.slice(i, j) });
      i = j;
      continue;
    }
    // Quoted identifier (`...` or "...")
    if (ch === '`' || ch === '"') {
      const quote = ch;
      let j = i + 1;
      while (j < n) {
        if (line[j] === quote && line[j + 1] === quote) {
          j += 2;
        } else if (line[j] === quote) {
          j += 1;
          break;
        } else {
          j += 1;
        }
      }
      tokens.push({ kind: 'ident', text: line.slice(i, j) });
      i = j;
      continue;
    }
    // Word: keyword, datatype, or identifier
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[A-Za-z0-9_$]/.test(line[j])) j += 1;
      const word = line.slice(i, j);
      const upper = word.toUpperCase();
      if (SQL_KEYWORDS.has(upper)) {
        tokens.push({ kind: 'keyword', text: word });
      } else if (SQL_TYPES.has(upper)) {
        tokens.push({ kind: 'type', text: word });
      } else {
        tokens.push({ kind: 'plain', text: word });
      }
      i = j;
      continue;
    }
    // Numeric literal
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(line[j])) j += 1;
      tokens.push({ kind: 'number', text: line.slice(i, j) });
      i = j;
      continue;
    }
    // Plain punctuation / whitespace run
    let j = i + 1;
    while (j < n && !/[-'"`A-Za-z_0-9]/.test(line[j])) j += 1;
    tokens.push({ kind: 'plain', text: line.slice(i, j) });
    i = j;
  }
  return tokens;
}

function renderSqlTokens(line: string) {
  if (!line) return '\u00A0';
  const tokens = tokenizeSqlLine(line);
  return tokens.map((tok, idx) => {
    if (tok.kind === 'plain') {
      return <Fragment key={idx}>{tok.text}</Fragment>;
    }
    const style =
      tok.kind === 'keyword'
        ? { color: 'var(--accent, #4f8ef7)', fontWeight: 600 }
        : tok.kind === 'type'
          ? { color: 'var(--good, #2f9e6f)', fontWeight: 500 }
          : tok.kind === 'string'
            ? { color: 'var(--warn, #d97706)' }
            : tok.kind === 'number'
              ? { color: 'var(--accent, #6366f1)' }
              : tok.kind === 'comment'
                ? { color: 'var(--muted, #888)', fontStyle: 'italic' as const }
                : { opacity: 0.92 };
    return (
      <span key={idx} className={`db-sql-tok-${tok.kind}`} style={style}>
        {tok.text}
      </span>
    );
  });
}

/**
 * Pure LCS-based side-by-side line diff for Navicat-style DDL comparison.
 * Pairs contiguous deletions from sourceText with additions from targetText
 * on aligned rows, with 1-based line numbers on each side.
 */
export function computeSideBySideLineDiff(sourceText: string, targetText: string): SideBySideDiffLine[] {
  const splitLines = (raw: string): string[] => {
    if (raw === '') return [];
    return raw.replace(/\r\n?/g, '\n').split('\n');
  };

  const src = splitLines(sourceText);
  const tgt = splitLines(targetText);
  const m = src.length;
  const n = tgt.length;
  if (m === 0 && n === 0) return [];

  // Trim shared prefix and suffix for speed and memory efficiency
  let prefix = 0;
  while (prefix < m && prefix < n && src[prefix] === tgt[prefix]) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < m - prefix
    && suffix < n - prefix
    && src[m - 1 - suffix] === tgt[n - 1 - suffix]
  ) {
    suffix += 1;
  }

  const out: SideBySideDiffLine[] = [];

  for (let i = 0; i < prefix; i += 1) {
    out.push({
      leftLineNo: i + 1,
      leftText: src[i],
      leftKind: 'eq',
      rightLineNo: i + 1,
      rightText: tgt[i],
      rightKind: 'eq',
      kind: 'equal',
    });
  }

  const midSrc = src.slice(prefix, m - suffix);
  const midTgt = tgt.slice(prefix, n - suffix);
  const midM = midSrc.length;
  const midN = midTgt.length;

  type Op = { type: 'eq'; leftIdx: number; rightIdx: number }
    | { type: 'del'; leftIdx: number }
    | { type: 'add'; rightIdx: number };

  const ops: Op[] = [];

  if (midM === 0) {
    for (let j = 0; j < midN; j += 1) ops.push({ type: 'add', rightIdx: prefix + j });
  } else if (midN === 0) {
    for (let i = 0; i < midM; i += 1) ops.push({ type: 'del', leftIdx: prefix + i });
  } else if (midM * midN <= LCS_CELL_BUDGET) {
    // Classic bottom-up LCS DP table
    const cols = midN + 1;
    const dp = new Uint32Array((midM + 1) * cols);
    for (let i = midM - 1; i >= 0; i -= 1) {
      const rowOff = i * cols;
      const nextRowOff = (i + 1) * cols;
      for (let j = midN - 1; j >= 0; j -= 1) {
        if (midSrc[i] === midTgt[j]) {
          dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
        } else {
          const down = dp[nextRowOff + j];
          const right = dp[rowOff + j + 1];
          dp[rowOff + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < midM && j < midN) {
      if (midSrc[i] === midTgt[j]) {
        ops.push({ type: 'eq', leftIdx: prefix + i, rightIdx: prefix + j });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * cols + j] >= dp[i * cols + j + 1]) {
        ops.push({ type: 'del', leftIdx: prefix + i });
        i += 1;
      } else {
        ops.push({ type: 'add', rightIdx: prefix + j });
        j += 1;
      }
    }
    while (i < midM) {
      ops.push({ type: 'del', leftIdx: prefix + i });
      i += 1;
    }
    while (j < midN) {
      ops.push({ type: 'add', rightIdx: prefix + j });
      j += 1;
    }
  } else {
    // Safeguard fallback for extremely large DDLs
    for (let i = 0; i < midM; i += 1) ops.push({ type: 'del', leftIdx: prefix + i });
    for (let j = 0; j < midN; j += 1) ops.push({ type: 'add', rightIdx: prefix + j });
  }

  // Group contiguous del/add runs into aligned side-by-side rows
  let k = 0;
  while (k < ops.length) {
    const op = ops[k];
    if (op.type === 'eq') {
      out.push({
        leftLineNo: op.leftIdx + 1,
        leftText: src[op.leftIdx],
        leftKind: 'eq',
        rightLineNo: op.rightIdx + 1,
        rightText: tgt[op.rightIdx],
        rightKind: 'eq',
        kind: 'equal',
      });
      k += 1;
      continue;
    }
    const dels: number[] = [];
    const adds: number[] = [];
    while (k < ops.length && ops[k].type !== 'eq') {
      const cur = ops[k];
      if (cur.type === 'del') dels.push(cur.leftIdx);
      else if (cur.type === 'add') adds.push(cur.rightIdx);
      k += 1;
    }
    const pairCount = Math.max(dels.length, adds.length);
    for (let p = 0; p < pairCount; p += 1) {
      const hasLeft = p < dels.length;
      const hasRight = p < adds.length;
      out.push({
        leftLineNo: hasLeft ? dels[p] + 1 : null,
        leftText: hasLeft ? src[dels[p]] : '',
        leftKind: hasLeft ? 'del' : 'empty',
        rightLineNo: hasRight ? adds[p] + 1 : null,
        rightText: hasRight ? tgt[adds[p]] : '',
        rightKind: hasRight ? 'add' : 'empty',
        kind: hasLeft && hasRight ? 'modify' : hasLeft ? 'del' : 'add',
      });
    }
  }

  for (let s = 0; s < suffix; s += 1) {
    const li = m - suffix + s;
    const ri = n - suffix + s;
    out.push({
      leftLineNo: li + 1,
      leftText: src[li],
      leftKind: 'eq',
      rightLineNo: ri + 1,
      rightText: tgt[ri],
      rightKind: 'eq',
      kind: 'equal',
    });
  }

  return out;
}

export function orderSchemaItemsByTopo(items: DbSchemaDiffItem[], topoOrder: string[]): DbSchemaDiffItem[] {
  if (!items || items.length === 0) return [];
  if (!topoOrder || topoOrder.length === 0) {
    const nonDrops = items.filter((item) => item.changeType !== 'drop');
    const drops = items.filter((item) => item.changeType === 'drop');
    return [...nonDrops, ...drops];
  }
  const rank = new Map<string, number>();
  topoOrder.forEach((key, idx) => rank.set(key, idx));
  const lookupRank = (item: DbSchemaDiffItem) => rank.get(item.id) ?? rank.get(item.objectName);

  const nonDrops = items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.changeType !== 'drop')
    .sort((a, b) => {
      const ra = lookupRank(a.item) ?? Number.MAX_SAFE_INTEGER;
      const rb = lookupRank(b.item) ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : a.idx - b.idx;
    })
    .map(({ item }) => item);

  const drops = items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.changeType === 'drop')
    .sort((a, b) => {
      const ra = lookupRank(a.item);
      const rb = lookupRank(b.item);
      // Reverse topological order for DROP: drop child (higher topo rank) before parent (lower topo rank).
      if (ra !== undefined && rb !== undefined && ra !== rb) return rb - ra;
      return a.idx - b.idx;
    })
    .map(({ item }) => item);

  return [...nonDrops, ...drops];
}

function formatRowValue(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

function stableRowId(row: DbDataDiffRowSample, fallbackIndex: number): string {
  if (row.rowId && row.rowId.trim()) return row.rowId;
  try {
    return `${row.action}:${JSON.stringify(row.key)}`;
  } catch {
    return `${row.action}:row-${fallbackIndex}`;
  }
}

function isActionEnabled(action: DbDataDiffRowAction, choice: DataSyncActionChoice): boolean {
  if (action === 'insert') return choice.applyInserts;
  if (action === 'update') return choice.applyUpdates;
  return choice.applyDeletes;
}

function buildWhitelistAutoSwitchHint(
  table: string,
  reason: string,
  selectedCount: number,
  expState?: ExpandedDataRowsState,
): string {
  const pageCount = expState?.result?.rows?.length ?? 0;
  const totalCount = expState?.result?.total ?? pageCount;
  const hasPartialView =
    totalCount > pageCount ||
    (expState?.actionFilter ?? 'all') !== 'all' ||
    Boolean(expState?.search?.trim());
  if (hasPartialView) {
    return `表 ${table} ${reason}，已自动切换为「仅选白名单」模式（已纳入当前页勾选的 ${selectedCount} 行；其余分页或被筛选隐藏的行如需同步请翻页/清除筛选后勾选），提交时将仅同步白名单内行。`;
  }
  return `表 ${table} ${reason}，已自动切换为「仅选白名单」模式（当前共选 ${selectedCount} 行），提交时将仅同步白名单内行。`;
}

function getEffectiveSchemaItemDirection(
  item: DbSchemaDiffItem,
  globalDir: DbSyncDirection,
  overrides: Record<string, 'source_to_target' | 'target_to_source'>,
): 'source_to_target' | 'target_to_source' {
  if (overrides[item.id]) return overrides[item.id];
  if (item.direction) return item.direction;
  if (item.applyTarget === 'source') return 'target_to_source';
  if (item.applyTarget === 'target') return 'source_to_target';
  if (globalDir === 'target_to_source') return 'target_to_source';
  return 'source_to_target';
}

function parseCommaList(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildColumnMappingsRecord(rows?: ColMapRow[]): Record<string, string> | undefined {
  if (!rows || rows.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const r of rows) {
    const sc = r.sourceCol.trim();
    const tc = r.targetCol.trim();
    if (sc && tc) out[sc] = tc;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function collectRowFieldColumns(row: DbDataDiffRowSample, tableColumns?: string[]): string[] {
  const seen = new Set<string>();
  const cols: string[] = [];
  const push = (name: string) => {
    if (!seen.has(name)) {
      seen.add(name);
      cols.push(name);
    }
  };
  for (const col of tableColumns ?? []) push(col);
  for (const col of Object.keys(row.sourceRow ?? {})) push(col);
  for (const col of Object.keys(row.targetRow ?? {})) push(col);
  for (const col of row.changedColumns ?? []) push(col);
  return cols;
}

let rowSeq = 1;

function nextId(prefix: string): string {
  rowSeq += 1;
  return `${prefix}-${rowSeq}`;
}

function SyncDirectionBar({
  direction,
  onChange,
}: {
  direction: DbSyncDirection;
  onChange: (dir: DbSyncDirection) => void;
}) {
  const activeMeta = SYNC_DIRECTION_META.find((m) => m.value === direction) ?? SYNC_DIRECTION_META[0];
  return (
    <div
      className="db-sync-dir-bar"
      role="group"
      aria-label="同步方向选择"
      style={{
        display: 'flex',
        alignItems: 'center',
        flexWrap: 'wrap',
        gap: 8,
        padding: '8px 10px',
        border: '1px solid var(--divider)',
        borderRadius: 6,
        background: 'var(--field)',
      }}
    >
      <span style={{ fontWeight: 600, fontSize: '0.78rem' }}>同步方向</span>
      <div className="db-toolbar-group" style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
        {SYNC_DIRECTION_META.map((opt) => {
          const active = direction === opt.value;
          return (
            <button
              key={opt.value}
              type="button"
              className={`db-seg-btn${active ? ' is-active' : ''}`}
              aria-pressed={active}
              onClick={() => onChange(opt.value)}
            >
              {opt.label}
            </button>
          );
        })}
      </div>
      <span className="db-muted-chip">{activeMeta.hint}</span>
    </div>
  );
}

function SideBySideDdlDiffViewer({
  sourceDdl,
  targetDdl,
  sourceLabel,
  targetLabel,
}: {
  sourceDdl: string;
  targetDdl: string;
  sourceLabel?: string;
  targetLabel?: string;
}) {
  const lines = useMemo(
    () => computeSideBySideLineDiff(sourceDdl, targetDdl),
    [sourceDdl, targetDdl],
  );
  const stats = useMemo(() => {
    let added = 0;
    let deleted = 0;
    let equal = 0;
    for (const ln of lines) {
      if (ln.leftKind === 'del') deleted += 1;
      if (ln.rightKind === 'add') added += 1;
      if (ln.kind === 'equal') equal += 1;
    }
    return { added, deleted, equal };
  }, [lines]);

  return (
    <div style={{ display: 'grid', gap: 6 }}>
      <div className="db-p3-card-head">
        <small>逐行 DDL 差异对比（左右并排）</small>
        <div className="db-toolbar-group">
          <Badge tone={stats.deleted > 0 ? 'error' : 'neutral'}>-{stats.deleted} 源端差异</Badge>
          <Badge tone={stats.added > 0 ? 'good' : 'neutral'}>+{stats.added} 目标端差异</Badge>
          <Badge tone="neutral">={stats.equal} 一致行</Badge>
        </div>
      </div>
      <div
        className="db-ddl-diff-split"
        role="region"
        aria-label="左右并排 DDL 差异对比"
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
        }}
      >
        <div
          className="db-ddl-diff-pane-head"
          style={{ borderRight: '1px solid var(--divider)' }}
        >
          {sourceLabel || '源端定义 (Source)'}
        </div>
        <div className="db-ddl-diff-pane-head">
          {targetLabel || '目标端定义 (Target)'}
        </div>
        {lines.length === 0 ? (
          <>
            <div className="db-diff-line-eq" style={{ color: 'var(--muted)', borderRight: '1px solid var(--divider)' }}>
              <span className="db-diff-lineno" />
              <span className="db-diff-gutter" />
              <span>-- （无定义）</span>
            </div>
            <div className="db-diff-line-eq" style={{ color: 'var(--muted)' }}>
              <span className="db-diff-lineno" />
              <span className="db-diff-gutter" />
              <span>-- （无定义）</span>
            </div>
          </>
        ) : (
          lines.map((line, idx) => (
            <Fragment key={idx}>
              <div
                className={
                  line.leftKind === 'del'
                    ? 'db-diff-line-del'
                    : line.leftKind === 'eq'
                      ? 'db-diff-line-eq'
                      : 'db-diff-line-eq db-diff-line-empty'
                }
                style={{
                  borderRight: '1px solid var(--divider)',
                  minWidth: 0,
                  ...(line.leftKind === 'empty' ? { opacity: 0.45 } : {}),
                }}
              >
                <span className="db-diff-lineno">
                  {line.leftLineNo ?? ''}
                </span>
                <span className="db-diff-gutter">
                  {line.leftKind === 'del' ? '-' : ' '}
                </span>
                <span style={{ minWidth: 0 }}>
                  {line.leftKind === 'empty' ? '\u00A0' : renderSqlTokens(line.leftText)}
                </span>
              </div>
              <div
                className={
                  line.rightKind === 'add'
                    ? 'db-diff-line-add'
                    : line.rightKind === 'eq'
                      ? 'db-diff-line-eq'
                      : 'db-diff-line-eq db-diff-line-empty'
                }
                style={{
                  minWidth: 0,
                  ...(line.rightKind === 'empty' ? { opacity: 0.45 } : {}),
                }}
              >
                <span className="db-diff-lineno">
                  {line.rightLineNo ?? ''}
                </span>
                <span className="db-diff-gutter">
                  {line.rightKind === 'add' ? '+' : ' '}
                </span>
                <span style={{ minWidth: 0 }}>
                  {line.rightKind === 'empty' ? '\u00A0' : renderSqlTokens(line.rightText)}
                </span>
              </div>
            </Fragment>
          ))
        )}
      </div>
    </div>
  );
}

export function DbSyncTransferPane({
  api,
  mode,
  connections,
  defaultSourceConnectionId,
  defaultSourceDatabase,
  defaultSourceSchema,
  defaultTargetConnectionId,
  defaultTargetDatabase,
  defaultTargetSchema,
  defaultTables,
  initialProfile,
  initialSchemaPlan,
  onProfilesChanged,
  onJobStarted,
  onLog,
}: DbSyncTransferPaneProps) {
  const eligibleConns = useMemo(() => {
    if (mode === 'transfer') {
      return connections.filter((c) => {
        const meta = getEngineMeta(c.engine);
        return meta.isRelational || c.engine === 'mongodb' || c.engine === 'redis';
      });
    }
    return connections.filter((c) => getEngineMeta(c.engine).isRelational);
  }, [connections, mode]);

  const initialSourceId = useMemo(() => {
    const candidate = initialProfile?.sourceConnId ?? defaultSourceConnectionId;
    if (candidate && eligibleConns.some((c) => c.id === candidate)) return candidate;
    return eligibleConns[0]?.id ?? '';
  }, [defaultSourceConnectionId, eligibleConns, initialProfile?.sourceConnId]);

  const initialTargetId = useMemo(() => {
    const candidate = initialProfile?.targetConnId ?? defaultTargetConnectionId;
    if (candidate && eligibleConns.some((c) => c.id === candidate)) return candidate;
    const src = eligibleConns.find((c) => c.id === initialSourceId);
    if (src && (src.engine === 'mongodb' || src.engine === 'redis')) {
      return eligibleConns.find((c) => c.id !== initialSourceId && c.engine === src.engine)?.id
        ?? src.id;
    }
    return eligibleConns.find((c) => c.id !== initialSourceId && getEngineMeta(c.engine).isRelational)?.id
      ?? eligibleConns.find((c) => c.id !== initialSourceId)?.id
      ?? eligibleConns[0]?.id
      ?? '';
  }, [defaultTargetConnectionId, eligibleConns, initialProfile?.targetConnId, initialSourceId]);

  // Source & Target selection
  const [sourceConnId, setSourceConnId] = useState(initialSourceId);
  const [sourceDb, setSourceDb] = useState(defaultSourceDatabase ?? '');
  const [sourceSchema, setSourceSchema] = useState(defaultSourceSchema ?? '');
  const [targetConnId, setTargetConnId] = useState(initialTargetId);
  const [targetDb, setTargetDb] = useState(defaultTargetDatabase ?? '');
  const [targetSchema, setTargetSchema] = useState(defaultTargetSchema ?? '');

  const [sourceDbs, setSourceDbs] = useState<string[]>([]);
  const [targetDbs, setTargetDbs] = useState<string[]>([]);
  const [sourceTables, setSourceTables] = useState<string[]>([]);
  const [loadingTables, setLoadingTables] = useState(false);
  const [tableFilter, setTableFilter] = useState('');
  const [selectedTables, setSelectedTables] = useState<string[]>(() => defaultTables ?? []);
  const [manualNosqlInput, setManualNosqlInput] = useState('');

  // Profiles
  const [profiles, setProfiles] = useState<DbProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState(initialProfile?.id ?? '');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');

  // Shared SQL file export
  const [toSqlFile, setToSqlFile] = useState(false);
  const [outputToken, setOutputToken] = useState('');
  const [outputFileName, setOutputFileName] = useState('');
  const [continueOnError, setContinueOnError] = useState(false);

  // Mode: transfer options (Wave R3 full-object & advanced options)
  const [includeStructure, setIncludeStructure] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [dropTarget, setDropTarget] = useState(false);
  const [deferIndexes, setDeferIndexes] = useState(true);
  const [lockSourceTables, setLockSourceTables] = useState(false);
  const [disableForeignKeyChecks, setDisableForeignKeyChecks] = useState(false);
  const [enableIdentityInsert, setEnableIdentityInsert] = useState(false);
  const [resetSequences, setResetSequences] = useState(false);
  const [useBulkFastPath, setUseBulkFastPath] = useState(false);
  const [batchSize, setBatchSize] = useState(1000);
  const [typeOverrides, setTypeOverrides] = useState<TypeOverrideRow[]>([]);
  const [transferDangerConfirmed, setTransferDangerConfirmed] = useState(false);
  const [transferObjectKinds, setTransferObjectKinds] = useState<DbObjectKind[]>(() => {
    const src = eligibleConns.find((c) => c.id === initialSourceId);
    if (src?.engine === 'mongodb') return ['collection'];
    if (src?.engine === 'redis') return ['redis_key'];
    return ['table'];
  });
  const [availableExtraObjects, setAvailableExtraObjects] = useState<Record<ExtraTransferBucket, string[]>>({
    views: [],
    routines: [],
    triggers: [],
    events: [],
    sequences: [],
  });
  const [selectedExtraObjects, setSelectedExtraObjects] = useState<Record<ExtraTransferBucket, string[]>>({
    views: [],
    routines: [],
    triggers: [],
    events: [],
    sequences: [],
  });
  const [extraObjectsText, setExtraObjectsText] = useState<Record<ExtraTransferBucket, string>>({
    views: '',
    routines: '',
    triggers: '',
    events: '',
    sequences: '',
  });

  // Mode: schema_sync options & async diff plan state
  const [schemaDiffOpts, setSchemaDiffOpts] = useState<DbSchemaDiffOptions>({
    ignoreComments: false,
    ignoreAutoIncrement: true,
    ignoreCollation: false,
    ignoreForeignKeys: false,
    ignoreTriggers: false,
    ignoreViews: false,
    includeDrops: false,
    direction: 'source_to_target',
  });
  const [schemaTableMappings, setSchemaTableMappings] = useState<SchemaTableMapRow[]>([]);
  const [schemaItemDirections, setSchemaItemDirections] = useState<Record<string, 'source_to_target' | 'target_to_source'>>({});
  const [schemaPlanResult, setSchemaPlanResult] = useState<DbSchemaDiffPlanResult | undefined>(() => {
    if (!initialSchemaPlan) return undefined;
    const ordered = orderSchemaItemsByTopo(initialSchemaPlan.items ?? [], initialSchemaPlan.topoOrder ?? []);
    return { ...initialSchemaPlan, items: ordered };
  });
  const [selectedDiffItemIds, setSelectedDiffItemIds] = useState<Set<string>>(() => {
    if (!initialSchemaPlan) return new Set();
    const safe = new Set<string>();
    for (const item of initialSchemaPlan.items ?? []) {
      if (item.selectedByDefault && !item.destructive) safe.add(item.id);
    }
    return safe;
  });
  const [activeDiffItemId, setActiveDiffItemId] = useState<string | undefined>(() => {
    if (!initialSchemaPlan) return undefined;
    const ordered = orderSchemaItemsByTopo(initialSchemaPlan.items ?? [], initialSchemaPlan.topoOrder ?? []);
    return ordered[0]?.id;
  });
  const [schemaSyncConfirmed, setSchemaSyncConfirmed] = useState(false);
  const [copiedDdl, setCopiedDdl] = useState(false);

  // Mode: data_sync options & async diff plan state
  const [dataDiffOpts, setDataDiffOpts] = useState<DbDataDiffOptions>({
    chunkSize: 10000,
    maxDiffSamplesPerTable: 50,
    compareInserts: true,
    compareUpdates: true,
    compareDeletes: true,
    throttleMs: 0,
    direction: 'source_to_target',
  });
  const [dataTableConfigs, setDataTableConfigs] = useState<Record<string, DataTableConfig>>({});
  const [dataPlanResult, setDataPlanResult] = useState<DbDataDiffPlanResult>();
  const [dataSyncActions, setDataSyncActions] = useState<Record<string, DataSyncActionChoice>>({});
  const [activeDataTable, setActiveDataTable] = useState<string>();
  const [sampleActionFilter, setSampleActionFilter] = useState<'all' | DbDataDiffRowAction>('all');
  const [expandedDataTables, setExpandedDataTables] = useState<Record<string, ExpandedDataRowsState>>({});
  const [dataRowSelections, setDataRowSelections] = useState<Record<string, DataTableRowSelection>>({});
  const [dataRowDirections, setDataRowDirections] = useState<Record<string, Record<string, 'source_to_target' | 'target_to_source'>>>({});
  const [dataSyncConfirmed, setDataSyncConfirmed] = useState(false);

  // Async diff execution status
  const [planning, setPlanning] = useState(false);
  const [diffProgress, setDiffProgress] = useState<DbDiffProgressEventData>();
  const activePlanIdRef = useRef<string | undefined>(undefined);
  const pendingDiffDoneRef = useRef<Map<string, DbDiffDoneEventData>>(new Map());
  const pendingDiffProgressRef = useRef<Map<string, DbDiffProgressEventData>>(new Map());

  // Validation & job submit state
  const [validation, setValidation] = useState<{ ok: boolean; summary: string; warnings?: string[]; destructive?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const sourceConn = eligibleConns.find((c) => c.id === sourceConnId);
  const targetConn = eligibleConns.find((c) => c.id === targetConnId);
  const sourceMeta = sourceConn ? getEngineMeta(sourceConn.engine) : undefined;
  const targetMeta = targetConn ? getEngineMeta(targetConn.engine) : undefined;
  const isMongoSource = sourceConn?.engine === 'mongodb';
  const isRedisSource = sourceConn?.engine === 'redis';
  const isNosqlTransfer = mode === 'transfer' && (isMongoSource || isRedisSource);

  const schemaDirection: DbSyncDirection = schemaDiffOpts.direction ?? 'source_to_target';
  const dataDirection: DbSyncDirection = dataDiffOpts.direction ?? 'source_to_target';

  const serializeSchemaTableMappings = useCallback((): DbSchemaTableMapping[] => {
    const out: DbSchemaTableMapping[] = [];
    for (const row of schemaTableMappings) {
      const src = row.sourceTable.trim();
      const tgt = row.targetTable.trim();
      if (!src || !tgt) continue;
      const colMap = buildColumnMappingsRecord(row.columns);
      out.push({
        sourceTable: src,
        targetTable: tgt,
        ...(colMap ? { columnMappings: colMap } : {}),
      });
    }
    return out;
  }, [schemaTableMappings]);

  const resolveExtraBucketList = useCallback((bucket: ExtraTransferBucket): string[] => {
    const merged = new Set<string>();
    for (const name of selectedExtraObjects[bucket] ?? []) {
      if (name.trim()) merged.add(name.trim());
    }
    for (const name of parseCommaList(extraObjectsText[bucket] ?? '')) {
      merged.add(name);
    }
    return [...merged];
  }, [extraObjectsText, selectedExtraObjects]);

  const applyProfileJson = useCallback((prof: DbProfile) => {
    try {
      const parsed = JSON.parse(prof.specJson) as Record<string, unknown>;
      if (prof.sourceConnId && eligibleConns.some((c) => c.id === prof.sourceConnId)) {
        setSourceConnId(prof.sourceConnId);
      }
      if (prof.targetConnId && eligibleConns.some((c) => c.id === prof.targetConnId)) {
        setTargetConnId(prof.targetConnId);
      }
      if (typeof parsed.sourceDatabase === 'string') setSourceDb(parsed.sourceDatabase);
      if (typeof parsed.sourceSchema === 'string') setSourceSchema(parsed.sourceSchema);
      if (typeof parsed.targetDatabase === 'string') setTargetDb(parsed.targetDatabase);
      if (typeof parsed.targetSchema === 'string') setTargetSchema(parsed.targetSchema);
      if (Array.isArray(parsed.tables)) {
        setSelectedTables(parsed.tables.filter((t): t is string => typeof t === 'string'));
      }
      if (typeof parsed.toSqlFile === 'boolean') setToSqlFile(parsed.toSqlFile);
      if (typeof parsed.continueOnError === 'boolean') setContinueOnError(parsed.continueOnError);
      if (typeof parsed.batchSize === 'number' && parsed.batchSize >= 1) setBatchSize(parsed.batchSize);

      if (mode === 'transfer') {
        if (typeof parsed.includeStructure === 'boolean') setIncludeStructure(parsed.includeStructure);
        if (typeof parsed.includeData === 'boolean') setIncludeData(parsed.includeData);
        if (typeof parsed.dropTarget === 'boolean') setDropTarget(parsed.dropTarget);
        if (typeof parsed.deferIndexes === 'boolean') setDeferIndexes(parsed.deferIndexes);
        if (typeof parsed.lockSourceTables === 'boolean') setLockSourceTables(parsed.lockSourceTables);
        if (typeof parsed.disableForeignKeyChecks === 'boolean') setDisableForeignKeyChecks(parsed.disableForeignKeyChecks);
        if (typeof parsed.enableIdentityInsert === 'boolean') setEnableIdentityInsert(parsed.enableIdentityInsert);
        if (typeof parsed.resetSequences === 'boolean') setResetSequences(parsed.resetSequences);
        if (typeof parsed.useBulkFastPath === 'boolean') setUseBulkFastPath(parsed.useBulkFastPath);
        if (Array.isArray(parsed.objectKinds)) {
          const validKinds = parsed.objectKinds.filter((k): k is DbObjectKind => typeof k === 'string');
          if (validKinds.length > 0) setTransferObjectKinds(validKinds);
        }
        const nextExtraSelected: Record<ExtraTransferBucket, string[]> = {
          views: [], routines: [], triggers: [], events: [], sequences: [],
        };
        const nextExtraText: Record<ExtraTransferBucket, string> = {
          views: '', routines: '', triggers: '', events: '', sequences: '',
        };
        for (const bucket of ['views', 'routines', 'triggers', 'events', 'sequences'] as const) {
          const raw = parsed[bucket];
          if (Array.isArray(raw)) {
            const items = raw.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
            nextExtraSelected[bucket] = items;
            nextExtraText[bucket] = items.join(', ');
          }
        }
        setSelectedExtraObjects(nextExtraSelected);
        setExtraObjectsText(nextExtraText);

        if (parsed.typeOverrides && typeof parsed.typeOverrides === 'object' && !Array.isArray(parsed.typeOverrides)) {
          setTypeOverrides(
            Object.entries(parsed.typeOverrides as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string')
              .map(([k, v]) => ({ id: nextId('ov'), sourceType: k, targetType: v as string })),
          );
        }
      } else if (mode === 'schema_sync' && parsed.options && typeof parsed.options === 'object') {
        const opts = parsed.options as DbSchemaDiffOptions;
        setSchemaDiffOpts((prev) => ({ ...prev, ...opts }));
        if (Array.isArray(opts.tableMappings)) {
          setSchemaTableMappings(
            opts.tableMappings
              .filter((m): m is DbSchemaTableMapping => Boolean(m && typeof m.sourceTable === 'string' && typeof m.targetTable === 'string'))
              .map((m) => ({
                id: nextId('tmap'),
                sourceTable: m.sourceTable,
                targetTable: m.targetTable,
                columns: Object.entries(m.columnMappings ?? {}).map(([sc, tc]) => ({
                  id: nextId('cmap'),
                  sourceCol: sc,
                  targetCol: tc,
                })),
              })),
          );
        }
      } else if (mode === 'data_sync') {
        if (parsed.options && typeof parsed.options === 'object') {
          setDataDiffOpts((prev) => ({ ...prev, ...(parsed.options as DbDataDiffOptions) }));
        }
        if (parsed.tableConfigs && typeof parsed.tableConfigs === 'object') {
          const rawCfgs = parsed.tableConfigs as Record<string, Record<string, unknown>>;
          const hydrated: Record<string, DataTableConfig> = {};
          for (const [tbl, cfg] of Object.entries(rawCfgs)) {
            if (!cfg || typeof cfg !== 'object') continue;
            let colRows: ColMapRow[] = [];
            if (Array.isArray(cfg.columnMappings)) {
              colRows = cfg.columnMappings
                .filter((r): r is { sourceCol: string; targetCol: string } => Boolean(r && typeof (r as { sourceCol?: unknown }).sourceCol === 'string'))
                .map((r) => ({ id: nextId('dcmap'), sourceCol: r.sourceCol, targetCol: r.targetCol }));
            } else if (cfg.columnMappings && typeof cfg.columnMappings === 'object') {
              colRows = Object.entries(cfg.columnMappings as Record<string, unknown>)
                .filter(([, v]) => typeof v === 'string')
                .map(([sc, tc]) => ({ id: nextId('dcmap'), sourceCol: sc, targetCol: tc as string }));
            }
            hydrated[tbl] = {
              targetTable: typeof cfg.targetTable === 'string' ? cfg.targetTable : '',
              matchKeysText: typeof cfg.matchKeysText === 'string' ? cfg.matchKeysText : '',
              whereClause: typeof cfg.whereClause === 'string' ? cfg.whereClause : '',
              ...(colRows.length > 0 ? { columnMappings: colRows } : {}),
            };
          }
          setDataTableConfigs(hydrated);
        }
      }
      setProfileName(prof.name);
      setNotice(`已加载${MODE_META[mode].title}方案「${prof.name}」。`);
      setError('');
    } catch {
      setError('无法解析所选方案的 JSON 配置。');
    }
  }, [eligibleConns, mode]);

  useEffect(() => {
    let live = true;
    api.call('db.profile.list', { kind: mode })
      .then((res) => { if (live) setProfiles(res.profiles ?? []); })
      .catch(() => {});
    if (initialProfile) applyProfileJson(initialProfile);
    return () => { live = false; };
  }, [api, applyProfileJson, initialProfile, mode]);

  // Load source & target databases
  useEffect(() => {
    if (!sourceConnId) { setSourceDbs([]); return; }
    const conn = eligibleConns.find((c) => c.id === sourceConnId);
    if (!conn) return;
    if (conn.engine === 'sqlite') {
      const def = conn.databaseName || 'main';
      setSourceDbs([def]);
      if (!sourceDb) setSourceDb(def);
      return;
    }
    if (conn.engine === 'redis') {
      const def = String(conn.options?.redis?.db ?? 0);
      setSourceDbs(Array.from({ length: 16 }, (_, i) => String(i)));
      if (!sourceDb) setSourceDb(def);
      return;
    }
    let live = true;
    api.call('db.meta.listObjects', { connectionId: sourceConnId, kind: 'database', limit: 200 })
      .then((res) => {
        if (!live) return;
        const names = (res.items ?? []).map((i) => i.name);
        setSourceDbs(names);
        if (!sourceDb && conn.databaseName) setSourceDb(conn.databaseName);
      })
      .catch(() => { if (live) setSourceDbs([]); });
    return () => { live = false; };
  }, [api, eligibleConns, sourceConnId]);

  useEffect(() => {
    if (!targetConnId) { setTargetDbs([]); return; }
    const conn = eligibleConns.find((c) => c.id === targetConnId);
    if (!conn) return;
    if (conn.engine === 'sqlite') {
      const def = conn.databaseName || 'main';
      setTargetDbs([def]);
      if (!targetDb) setTargetDb(def);
      return;
    }
    if (conn.engine === 'redis') {
      const def = String(conn.options?.redis?.db ?? 0);
      setTargetDbs(Array.from({ length: 16 }, (_, i) => String(i)));
      if (!targetDb) setTargetDb(def);
      return;
    }
    let live = true;
    api.call('db.meta.listObjects', { connectionId: targetConnId, kind: 'database', limit: 200 })
      .then((res) => {
        if (!live) return;
        const names = (res.items ?? []).map((i) => i.name);
        setTargetDbs(names);
        if (!targetDb && conn.databaseName) setTargetDb(conn.databaseName);
      })
      .catch(() => { if (live) setTargetDbs([]); });
    return () => { live = false; };
  }, [api, eligibleConns, targetConnId]);

  // Load source tables / MongoDB collections / Redis keys
  const loadSourceTables = useCallback(async () => {
    if (!sourceConnId) { setSourceTables([]); return; }
    const conn = eligibleConns.find((c) => c.id === sourceConnId);
    const kind: DbObjectKind =
      conn?.engine === 'mongodb'
        ? 'collection'
        : conn?.engine === 'redis'
          ? 'redis_key'
          : 'table';
    setLoadingTables(true);
    try {
      const res = await api.call('db.meta.listObjects', {
        connectionId: sourceConnId,
        ...(sourceDb.trim() ? { database: sourceDb.trim() } : {}),
        ...(sourceSchema.trim() ? { schema: sourceSchema.trim() } : {}),
        kind,
        limit: 500,
      });
      const names = (res.items ?? []).map((i) => i.name);
      setSourceTables(names);
      setSelectedTables((prev) => {
        const kept = prev.filter((t) => names.includes(t));
        if (kept.length > 0) return kept;
        if (defaultTables && defaultTables.length > 0) {
          const validDefaults = defaultTables.filter((t) => names.includes(t));
          if (validDefaults.length > 0) return validDefaults;
        }
        return names;
      });
    } catch {
      setSourceTables([]);
    } finally {
      setLoadingTables(false);
    }
  }, [api, defaultTables, eligibleConns, sourceConnId, sourceDb, sourceSchema]);

  useEffect(() => {
    void loadSourceTables();
  }, [loadSourceTables]);

  // Load non-table objects for full-object transfer when user checks those objectKinds
  useEffect(() => {
    if (mode !== 'transfer' || !sourceConnId || isNosqlTransfer) return;
    const activeBuckets = EXTRA_TRANSFER_BUCKET_META.filter((b) =>
      b.kinds.some((k) => transferObjectKinds.includes(k)),
    );
    if (activeBuckets.length === 0) return;

    let live = true;
    const loadBuckets = async () => {
      const updates: Partial<Record<ExtraTransferBucket, string[]>> = {};
      for (const meta of activeBuckets) {
        const activeKinds = meta.kinds.filter((k) => transferObjectKinds.includes(k));
        const collected = new Set<string>();
        for (const k of activeKinds) {
          try {
            const res = await api.call('db.meta.listObjects', {
              connectionId: sourceConnId,
              ...(sourceDb.trim() ? { database: sourceDb.trim() } : {}),
              ...(sourceSchema.trim() ? { schema: sourceSchema.trim() } : {}),
              kind: k,
              limit: 500,
            });
            for (const item of res.items ?? []) {
              if (item.name) collected.add(item.name);
            }
          } catch {
            // Best-effort metadata discovery; manual comma-separated input always remains available
          }
        }
        updates[meta.bucket] = [...collected];
      }
      if (live) {
        setAvailableExtraObjects((prev) => ({ ...prev, ...updates }));
      }
    };
    void loadBuckets();
    return () => { live = false; };
  }, [api, isNosqlTransfer, mode, sourceConnId, sourceDb, sourceSchema, transferObjectKinds]);

  const applyDiffDone = useCallback((done: DbDiffDoneEventData) => {
    setPlanning(false);
    activePlanIdRef.current = undefined;
    if (done.status === 'cancelled') {
      setNotice('已中止比对规划任务。');
      return;
    }
    if (done.status === 'failed') {
      setError(done.errorMessage || '比对规划失败，请检查源与目标连接权限。');
      return;
    }
    if (done.kind === 'schema' && done.schemaResult) {
      const ordered = orderSchemaItemsByTopo(done.schemaResult.items ?? [], done.schemaResult.topoOrder ?? []);
      const normalized: DbSchemaDiffPlanResult = {
        ...done.schemaResult,
        items: ordered,
      };
      setSchemaPlanResult(normalized);
      setSchemaItemDirections({});
      // Security & Safety: destructive items MUST NEVER be selected by default
      const defaultSelected = new Set(
        ordered
          .filter((item) => !item.destructive && item.selectedByDefault !== false)
          .map((item) => item.id),
      );
      setSelectedDiffItemIds(defaultSelected);
      setActiveDiffItemId(ordered[0]?.id);
      setSchemaSyncConfirmed(false);
      setNotice(`结构比对完成：共发现 ${ordered.length} 项差异（耗时 ${done.elapsedMs} ms）。`);
      onLog?.('success', '结构同步', `比对完成：${ordered.length} 项差异，安全默认勾选 ${defaultSelected.size} 项`);
    } else if (done.kind === 'data' && done.dataResult) {
      const result = done.dataResult;
      setDataPlanResult(result);
      const nextChoices: Record<string, DataSyncActionChoice> = {};
      for (const tbl of result.tables ?? []) {
        nextChoices[tbl.table] = {
          applyInserts: tbl.insertCount > 0,
          applyUpdates: tbl.updateCount > 0,
          // Deletes are destructive; keep unchecked by default until explicitly opted in
          applyDeletes: false,
        };
      }
      setDataSyncActions(nextChoices);
      setExpandedDataTables({});
      setDataRowSelections({});
      setDataRowDirections({});
      setActiveDataTable(result.tables?.[0]?.table);
      setDataSyncConfirmed(false);
      setNotice(`数据比对完成：共比对 ${(result.tables ?? []).length} 张表（耗时 ${done.elapsedMs} ms）。`);
      onLog?.('success', '数据同步', `数据比对完成：共 ${(result.tables ?? []).length} 张表`);
    }
  }, [onLog]);

  // Subscribe to async diff events
  useEffect(() => {
    if (mode === 'transfer') return;
    const expectedKind = mode === 'schema_sync' ? 'schema' : 'data';
    const off = api.subscribe((event) => {
      if (event.topic === 'db.diff.progress' && event.data && typeof event.data === 'object') {
        const prog = event.data as DbDiffProgressEventData;
        if (prog.kind !== expectedKind) return;
        if (activePlanIdRef.current && prog.planId === activePlanIdRef.current) {
          setDiffProgress(prog);
        } else {
          pendingDiffProgressRef.current.set(prog.planId, prog);
        }
      } else if (event.topic === 'db.diff.done' && event.data && typeof event.data === 'object') {
        const done = event.data as DbDiffDoneEventData;
        if (done.kind !== expectedKind) return;
        if (activePlanIdRef.current && done.planId === activePlanIdRef.current) {
          applyDiffDone(done);
        } else {
          pendingDiffDoneRef.current.set(done.planId, done);
        }
      }
    });
    return () => {
      off();
      const runningPlan = activePlanIdRef.current;
      if (runningPlan) {
        activePlanIdRef.current = undefined;
        void api.call('db.diff.cancel', { planId: runningPlan }).catch(() => {});
      }
    };
  }, [api, applyDiffDone, mode]);

  const filteredTables = useMemo(() => {
    const needle = tableFilter.trim().toLowerCase();
    if (!needle) return sourceTables;
    return sourceTables.filter((t) => t.toLowerCase().includes(needle));
  }, [sourceTables, tableFilter]);

  function toggleTable(name: string) {
    setSelectedTables((prev) => (prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name]));
    setValidation(undefined);
  }

  function addManualNosqlItems() {
    const names = parseCommaList(manualNosqlInput);
    if (names.length === 0) return;
    setSourceTables((prev) => [...new Set([...prev, ...names])]);
    setSelectedTables((prev) => [...new Set([...prev, ...names])]);
    setManualNosqlInput('');
    setValidation(undefined);
  }

  function handleSourceConnChange(newConnId: string) {
    setSourceConnId(newConnId);
    setSourceDb('');
    setSourceSchema('');
    setSchemaPlanResult(undefined);
    setDataPlanResult(undefined);
    setValidation(undefined);
    if (mode === 'transfer') {
      const nextSrc = eligibleConns.find((c) => c.id === newConnId);
      if (nextSrc?.engine === 'mongodb') {
        setTransferObjectKinds(['collection']);
        if (targetConn?.engine !== 'mongodb') {
          const matchingTarget = eligibleConns.find((c) => c.id !== newConnId && c.engine === 'mongodb')
            ?? nextSrc;
          setTargetConnId(matchingTarget.id);
          setTargetDb('');
          setTargetSchema('');
        }
      } else if (nextSrc?.engine === 'redis') {
        setTransferObjectKinds(['redis_key']);
        if (targetConn?.engine !== 'redis') {
          const matchingTarget = eligibleConns.find((c) => c.id !== newConnId && c.engine === 'redis')
            ?? nextSrc;
          setTargetConnId(matchingTarget.id);
          setTargetDb('');
          setTargetSchema('');
        }
      } else if (nextSrc) {
        setTransferObjectKinds((prev) => {
          const relOnly = prev.filter((k) => k !== 'collection' && k !== 'redis_key');
          return relOnly.length > 0 ? relOnly : ['table'];
        });
        if (targetConn && !getEngineMeta(targetConn.engine).isRelational) {
          const matchingTarget = eligibleConns.find((c) => c.id !== newConnId && getEngineMeta(c.engine).isRelational)
            ?? nextSrc;
          setTargetConnId(matchingTarget.id);
          setTargetDb('');
          setTargetSchema('');
        }
      }
    }
  }

  async function pickOutputSqlFile() {
    setError('');
    try {
      const stem = `${mode}-${sourceDb || sourceConn?.name || 'sync'}`;
      const picked = await api.call('dialog.pick', {
        purpose: 'dbSqlSave',
        defaultName: sanitizeDefaultFileName(stem, '.sql', mode),
      });
      if (picked) {
        setOutputToken(picked.token);
        setOutputFileName(picked.name);
        setValidation(undefined);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function saveProfile() {
    const cleanName = profileName.trim();
    if (!cleanName) {
      setError('请输入方案名称后再保存。');
      return;
    }
    setError('');
    try {
      const typeOverrideMap: Record<string, string> = {};
      for (const row of typeOverrides) {
        if (row.sourceType.trim() && row.targetType.trim()) {
          typeOverrideMap[row.sourceType.trim()] = row.targetType.trim();
        }
      }
      const specObj: Record<string, unknown> = {
        sourceDatabase: sourceDb.trim(),
        sourceSchema: sourceSchema.trim(),
        targetDatabase: targetDb.trim(),
        targetSchema: targetSchema.trim(),
        tables: selectedTables,
        toSqlFile,
        continueOnError,
        batchSize,
      };
      if (mode === 'transfer') {
        const effectiveKinds: DbObjectKind[] = isMongoSource
          ? ['collection']
          : isRedisSource
            ? ['redis_key']
            : transferObjectKinds;
        Object.assign(specObj, {
          objectKinds: effectiveKinds,
          views: resolveExtraBucketList('views'),
          routines: resolveExtraBucketList('routines'),
          triggers: resolveExtraBucketList('triggers'),
          events: resolveExtraBucketList('events'),
          sequences: resolveExtraBucketList('sequences'),
          includeStructure,
          includeData,
          dropTarget,
          deferIndexes,
          lockSourceTables,
          disableForeignKeyChecks,
          enableIdentityInsert,
          resetSequences,
          useBulkFastPath,
          typeOverrides: typeOverrideMap,
        });
      } else if (mode === 'schema_sync') {
        const cleanMappings = serializeSchemaTableMappings();
        specObj.options = {
          ...schemaDiffOpts,
          direction: schemaDirection,
          ...(cleanMappings.length > 0 ? { tableMappings: cleanMappings } : {}),
        };
      } else {
        const serializedTableConfigs: Record<string, Record<string, unknown>> = {};
        for (const [tbl, cfg] of Object.entries(dataTableConfigs)) {
          const colMap = buildColumnMappingsRecord(cfg.columnMappings);
          serializedTableConfigs[tbl] = {
            targetTable: cfg.targetTable,
            matchKeysText: cfg.matchKeysText,
            whereClause: cfg.whereClause,
            ...(colMap ? { columnMappings: colMap } : {}),
          };
        }
        specObj.options = { ...dataDiffOpts, direction: dataDirection };
        specObj.tableConfigs = serializedTableConfigs;
      }
      const res = await api.call('db.profile.save', {
        profile: {
          ...(selectedProfileId ? { id: selectedProfileId } : {}),
          kind: mode,
          name: cleanName,
          description: `${sourceConn?.name ?? ''} → ${targetConn?.name ?? ''}`,
          ...(sourceConnId ? { sourceConnId } : {}),
          ...(targetConnId ? { targetConnId } : {}),
          specJson: JSON.stringify(specObj),
        },
      });
      setSelectedProfileId(res.profile.id);
      const list = await api.call('db.profile.list', { kind: mode });
      setProfiles(list.profiles ?? []);
      onProfilesChanged?.();
      setNotice(`已保存方案「${res.profile.name}」。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  // Schema Diff & Data Diff async plan starters
  async function startDiffPlan() {
    if (!sourceConnId || !targetConnId) {
      setError('请选择源数据库连接与目标数据库连接。');
      return;
    }
    setError('');
    setNotice('');
    setPlanning(true);
    setDiffProgress(undefined);
    setValidation(undefined);
    try {
      let planId = '';
      if (mode === 'schema_sync') {
        setSchemaPlanResult(undefined);
        const cleanMappings = serializeSchemaTableMappings();
        const res = await api.call('db.diff.schemaPlan', {
          sourceConnectionId: sourceConnId,
          targetConnectionId: targetConnId,
          ...(sourceDb.trim() ? { sourceDatabase: sourceDb.trim() } : {}),
          ...(sourceSchema.trim() ? { sourceSchema: sourceSchema.trim() } : {}),
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          ...(selectedTables.length > 0 ? { tables: selectedTables } : {}),
          options: {
            ...schemaDiffOpts,
            direction: schemaDirection,
            ...(cleanMappings.length > 0 ? { tableMappings: cleanMappings } : {}),
          },
        });
        planId = res.planId;
      } else if (mode === 'data_sync') {
        setDataPlanResult(undefined);
        const tableSpecs: DbDataDiffTableSpec[] = selectedTables.map((tbl) => {
          const cfg = dataTableConfigs[tbl];
          const matchKeys = (cfg?.matchKeysText ?? '')
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
          const colMap = buildColumnMappingsRecord(cfg?.columnMappings);
          return {
            table: tbl,
            ...(cfg?.targetTable?.trim() ? { targetTable: cfg.targetTable.trim() } : {}),
            ...(matchKeys.length > 0 ? { matchKeys } : {}),
            ...(colMap ? { columnMappings: colMap } : {}),
            ...(cfg?.whereClause?.trim() ? { whereClause: cfg.whereClause.trim() } : {}),
          };
        });
        const res = await api.call('db.diff.dataPlan', {
          sourceConnectionId: sourceConnId,
          targetConnectionId: targetConnId,
          ...(sourceDb.trim() ? { sourceDatabase: sourceDb.trim() } : {}),
          ...(sourceSchema.trim() ? { sourceSchema: sourceSchema.trim() } : {}),
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          ...(tableSpecs.length > 0 ? { tables: tableSpecs } : {}),
          options: {
            ...dataDiffOpts,
            direction: dataDirection,
          },
        });
        planId = res.planId;
      }
      activePlanIdRef.current = planId;
      const bufferedProg = pendingDiffProgressRef.current.get(planId);
      if (bufferedProg) {
        pendingDiffProgressRef.current.delete(planId);
        setDiffProgress(bufferedProg);
      }
      const bufferedDone = pendingDiffDoneRef.current.get(planId);
      if (bufferedDone) {
        pendingDiffDoneRef.current.delete(planId);
        applyDiffDone(bufferedDone);
      }
    } catch (cause) {
      setPlanning(false);
      setError(faultText(cause));
    }
  }

  async function cancelDiffPlan() {
    const pid = activePlanIdRef.current;
    if (!pid) return;
    try {
      await api.call('db.diff.cancel', { planId: pid });
      setNotice('已请求中止比对规划…');
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  // Paginated row-level diff fetcher (`db.diff.dataRows`)
  const fetchDataDiffRows = useCallback(async (
    table: string,
    opts: { actionFilter: 'all' | DbDataDiffRowAction; search: string; offset: number },
  ) => {
    if (!dataPlanResult?.planId) return;
    setExpandedDataTables((prev) => ({
      ...prev,
      [table]: {
        open: true,
        loading: true,
        error: '',
        actionFilter: opts.actionFilter,
        search: opts.search,
        offset: opts.offset,
        limit: DATA_ROWS_PAGE_SIZE,
        result: prev[table]?.result,
        activeRowId: prev[table]?.activeRowId,
        knownRowActions: prev[table]?.knownRowActions,
      },
    }));
    try {
      const res = await api.call('db.diff.dataRows', {
        planId: dataPlanResult.planId,
        table,
        actionFilter: opts.actionFilter,
        ...(opts.search.trim() ? { search: opts.search.trim() } : {}),
        offset: opts.offset,
        limit: DATA_ROWS_PAGE_SIZE,
      });
      setExpandedDataTables((prev) => {
        const nextKnown: Record<string, DbDataDiffRowAction> = { ...(prev[table]?.knownRowActions ?? {}) };
        (res.rows ?? []).forEach((r, idx) => {
          nextKnown[stableRowId(r, idx)] = r.action;
        });
        return {
          ...prev,
          [table]: {
            open: true,
            loading: false,
            error: '',
            actionFilter: opts.actionFilter,
            search: opts.search,
            offset: res.offset ?? opts.offset,
            limit: res.limit ?? DATA_ROWS_PAGE_SIZE,
            result: res,
            activeRowId: prev[table]?.activeRowId,
            knownRowActions: nextKnown,
          },
        };
      });
    } catch (cause) {
      setExpandedDataTables((prev) => ({
        ...prev,
        [table]: {
          open: true,
          loading: false,
          error: faultText(cause),
          actionFilter: opts.actionFilter,
          search: opts.search,
          offset: opts.offset,
          limit: DATA_ROWS_PAGE_SIZE,
          result: prev[table]?.result,
          activeRowId: prev[table]?.activeRowId,
          knownRowActions: prev[table]?.knownRowActions,
        },
      }));
    }
  }, [api, dataPlanResult?.planId]);

  function toggleExpandDataTable(table: string) {
    const existing = expandedDataTables[table];
    if (existing?.open) {
      setExpandedDataTables((prev) => ({
        ...prev,
        [table]: { ...prev[table], open: false },
      }));
      return;
    }
    const actionFilter = existing?.actionFilter ?? 'all';
    const search = existing?.search ?? '';
    const offset = existing?.offset ?? 0;
    void fetchDataDiffRows(table, { actionFilter, search, offset });
  }

  function isDataRowChecked(table: string, row: DbDataDiffRowSample, rowId: string): boolean {
    const sel = dataRowSelections[table];
    const choice = dataSyncActions[table] ?? { applyInserts: false, applyUpdates: false, applyDeletes: false };
    if (sel?.mode === 'whitelist') {
      return sel.selectedRowIds.includes(rowId);
    }
    if (sel?.excludedRowIds.includes(rowId)) return false;
    return isActionEnabled(row.action, choice);
  }

  function setSingleDataRowChecked(
    table: string,
    row: DbDataDiffRowSample,
    rowId: string,
    checked: boolean,
    pageRows: DbDataDiffRowSample[],
  ) {
    const choice = dataSyncActions[table] ?? { applyInserts: false, applyUpdates: false, applyDeletes: false };
    const defaultOn = isActionEnabled(row.action, choice);
    const expState = expandedDataTables[table];
    setDataRowSelections((prev) => {
      const cur: DataTableRowSelection = prev[table] ?? { mode: 'exclude', selectedRowIds: [], excludedRowIds: [] };
      if (cur.mode === 'whitelist') {
        const selSet = new Set(cur.selectedRowIds);
        if (checked) selSet.add(rowId);
        else selSet.delete(rowId);
        return {
          ...prev,
          [table]: {
            mode: 'whitelist',
            selectedRowIds: [...selSet],
            excludedRowIds: [],
            ...(cur.hint ? { hint: cur.hint } : {}),
          },
        };
      }
      const excSet = new Set(cur.excludedRowIds);
      if (checked) {
        if (!defaultOn) {
          // Checking a row whose table-level action is disabled cannot be represented in exclude mode
          // without mixing selectedRowIds; auto-switch to strict whitelist mode preserving checked rows.
          const seeded = new Set<string>();
          pageRows.forEach((r, idx) => {
            const rid = stableRowId(r, idx);
            if (!excSet.has(rid) && isActionEnabled(r.action, choice)) {
              seeded.add(rid);
            }
          });
          seeded.add(rowId);
          const actLabel = row.action === 'delete' ? '删除' : row.action === 'update' ? '修改' : '新增';
          const hint = buildWhitelistAutoSwitchHint(
            table,
            `勾选了当前未启用动作（${actLabel}）的行`,
            seeded.size,
            expState,
          );
          return {
            ...prev,
            [table]: { mode: 'whitelist', selectedRowIds: [...seeded], excludedRowIds: [], hint },
          };
        }
        excSet.delete(rowId);
      } else if (defaultOn) {
        excSet.add(rowId);
      }
      return { ...prev, [table]: { mode: 'exclude', selectedRowIds: [], excludedRowIds: [...excSet] } };
    });
    setDataSyncConfirmed(false);
  }

  function switchDataRowSelectionMode(table: string, nextMode: 'exclude' | 'whitelist', pageRows: DbDataDiffRowSample[]) {
    const choice = dataSyncActions[table] ?? { applyInserts: false, applyUpdates: false, applyDeletes: false };
    setDataRowSelections((prev) => {
      const cur: DataTableRowSelection = prev[table] ?? { mode: 'exclude', selectedRowIds: [], excludedRowIds: [] };
      if (cur.mode === nextMode) return prev;
      if (nextMode === 'whitelist') {
        const seeded = new Set<string>();
        pageRows.forEach((row, idx) => {
          const rid = stableRowId(row, idx);
          const wasChecked = !cur.excludedRowIds.includes(rid) && isActionEnabled(row.action, choice);
          if (wasChecked) seeded.add(rid);
        });
        return { ...prev, [table]: { mode: 'whitelist', selectedRowIds: [...seeded], excludedRowIds: [] } };
      }
      return { ...prev, [table]: { mode: 'exclude', selectedRowIds: [], excludedRowIds: [] } };
    });
    setDataSyncConfirmed(false);
  }

  function selectAllPageRows(table: string, pageRows: DbDataDiffRowSample[]) {
    const choice = dataSyncActions[table] ?? { applyInserts: false, applyUpdates: false, applyDeletes: false };
    const expState = expandedDataTables[table];
    setDataRowSelections((prev) => {
      const cur: DataTableRowSelection = prev[table] ?? { mode: 'exclude', selectedRowIds: [], excludedRowIds: [] };
      if (cur.mode === 'whitelist') {
        const selSet = new Set(cur.selectedRowIds);
        pageRows.forEach((row, idx) => {
          selSet.add(stableRowId(row, idx));
        });
        return {
          ...prev,
          [table]: {
            mode: 'whitelist',
            selectedRowIds: [...selSet],
            excludedRowIds: [],
            ...(cur.hint ? { hint: cur.hint } : {}),
          },
        };
      }
      const hasDisabledAction = pageRows.some((row) => !isActionEnabled(row.action, choice));
      if (hasDisabledAction) {
        const seeded = new Set<string>();
        pageRows.forEach((row, idx) => {
          seeded.add(stableRowId(row, idx));
        });
        const hint = buildWhitelistAutoSwitchHint(
          table,
          '本页全选包含当前未启用动作的行',
          seeded.size,
          expState,
        );
        return {
          ...prev,
          [table]: { mode: 'whitelist', selectedRowIds: [...seeded], excludedRowIds: [], hint },
        };
      }
      const excSet = new Set(cur.excludedRowIds);
      pageRows.forEach((row, idx) => {
        excSet.delete(stableRowId(row, idx));
      });
      return {
        ...prev,
        [table]: { mode: 'exclude', selectedRowIds: [], excludedRowIds: [...excSet] },
      };
    });
    setDataSyncConfirmed(false);
  }

  function invertPageRows(table: string, pageRows: DbDataDiffRowSample[]) {
    const choice = dataSyncActions[table] ?? { applyInserts: false, applyUpdates: false, applyDeletes: false };
    const expState = expandedDataTables[table];
    setDataRowSelections((prev) => {
      const cur: DataTableRowSelection = prev[table] ?? { mode: 'exclude', selectedRowIds: [], excludedRowIds: [] };
      if (cur.mode === 'whitelist') {
        const selSet = new Set(cur.selectedRowIds);
        pageRows.forEach((row, idx) => {
          const rid = stableRowId(row, idx);
          if (selSet.has(rid)) selSet.delete(rid);
          else selSet.add(rid);
        });
        return {
          ...prev,
          [table]: {
            mode: 'whitelist',
            selectedRowIds: [...selSet],
            excludedRowIds: [],
            ...(cur.hint ? { hint: cur.hint } : {}),
          },
        };
      }
      const excSet = new Set(cur.excludedRowIds);
      const evaluated = pageRows.map((row, idx) => {
        const rid = stableRowId(row, idx);
        const defaultOn = isActionEnabled(row.action, choice);
        const currentlyOn = !excSet.has(rid) && defaultOn;
        return { rid, defaultOn, nextOn: !currentlyOn };
      });
      const enablesDisabledAction = evaluated.some((item) => item.nextOn && !item.defaultOn);
      if (enablesDisabledAction) {
        const seeded = new Set<string>();
        for (const item of evaluated) {
          if (item.nextOn) seeded.add(item.rid);
        }
        const hint = buildWhitelistAutoSwitchHint(
          table,
          '本页反选后包含当前未启用动作的行',
          seeded.size,
          expState,
        );
        return {
          ...prev,
          [table]: { mode: 'whitelist', selectedRowIds: [...seeded], excludedRowIds: [], hint },
        };
      }
      for (const item of evaluated) {
        if (item.nextOn) excSet.delete(item.rid);
        else if (item.defaultOn) excSet.add(item.rid);
      }
      return {
        ...prev,
        [table]: { mode: 'exclude', selectedRowIds: [], excludedRowIds: [...excSet] },
      };
    });
    setDataSyncConfirmed(false);
  }

  const orderedSchemaItems = useMemo(
    () => (schemaPlanResult ? orderSchemaItemsByTopo(schemaPlanResult.items, schemaPlanResult.topoOrder) : []),
    [schemaPlanResult],
  );

  const selectedSchemaItems = useMemo(
    () => orderedSchemaItems.filter((item) => selectedDiffItemIds.has(item.id)),
    [orderedSchemaItems, selectedDiffItemIds],
  );

  const selectedDestructiveCount = useMemo(
    () => selectedSchemaItems.filter((item) => item.destructive).length,
    [selectedSchemaItems],
  );

  const schemaWritesToSource = useMemo(() => {
    if (schemaDirection === 'target_to_source') return true;
    return selectedSchemaItems.some(
      (item) => getEffectiveSchemaItemDirection(item, schemaDirection, schemaItemDirections) === 'target_to_source',
    );
  }, [schemaDirection, schemaItemDirections, selectedSchemaItems]);

  const combinedSchemaDdl = useMemo(
    () => selectedSchemaItems.flatMap((item) => item.statements ?? []).join(';\n\n'),
    [selectedSchemaItems],
  );

  const selectedDataSyncTableOptions = useMemo<DbDataSyncTableOption[]>(() => {
    if (!dataPlanResult) return [];
    const out: DbDataSyncTableOption[] = [];
    for (const tbl of dataPlanResult.tables ?? []) {
      const choice = dataSyncActions[tbl.table];
      const sel = dataRowSelections[tbl.table];
      const isWhitelist = sel?.mode === 'whitelist';
      const whitelistIds = isWhitelist ? sel.selectedRowIds : [];
      const excludedIds = !isWhitelist && sel ? sel.excludedRowIds : [];

      if (isWhitelist) {
        if (whitelistIds.length === 0) continue;
      } else {
        if (!choice || (!choice.applyInserts && !choice.applyUpdates && !choice.applyDeletes)) continue;
      }

      const applyInserts = choice?.applyInserts ?? false;
      const applyUpdates = choice?.applyUpdates ?? false;
      const applyDeletes = choice?.applyDeletes ?? false;

      const cfg = dataTableConfigs[tbl.table];
      const colMap = buildColumnMappingsRecord(cfg?.columnMappings);
      const rowDirs = dataRowDirections[tbl.table];
      const hasRowDirs = Boolean(rowDirs && Object.keys(rowDirs).length > 0);

      out.push({
        table: tbl.table,
        ...(tbl.targetTable ? { targetTable: tbl.targetTable } : {}),
        ...((tbl.matchKeys ?? []).length > 0 ? { matchKeys: tbl.matchKeys } : {}),
        ...(colMap ? { columnMappings: colMap } : {}),
        direction: dataDirection,
        applyInserts,
        applyUpdates,
        applyDeletes,
        ...(whitelistIds.length > 0 ? { selectedRowIds: whitelistIds } : {}),
        ...(excludedIds.length > 0 ? { excludedRowIds: excludedIds } : {}),
        ...(hasRowDirs ? { rowDirections: rowDirs } : {}),
      });
    }
    return out;
  }, [dataDirection, dataPlanResult, dataRowDirections, dataRowSelections, dataSyncActions, dataTableConfigs]);

  const hasSelectedDataDeletes = useMemo(() => {
    for (const tblOpt of selectedDataSyncTableOptions) {
      const sel = dataRowSelections[tblOpt.table];
      if (sel?.mode === 'whitelist') {
        const expState = expandedDataTables[tblOpt.table];
        const knownActions = expState?.knownRowActions;
        const rows = expState?.result?.rows ?? [];
        for (const rid of sel.selectedRowIds) {
          const act = knownActions?.[rid] ?? rows.find((r, idx) => stableRowId(r, idx) === rid)?.action;
          if (act === 'delete' || (!act && tblOpt.applyDeletes)) {
            return true;
          }
        }
      } else if (tblOpt.applyDeletes) {
        return true;
      }
    }
    return false;
  }, [dataRowSelections, expandedDataTables, selectedDataSyncTableOptions]);

  const transferEngineMismatchMessage = useMemo(() => {
    if (mode !== 'transfer' || toSqlFile || !sourceConn || !targetConn) return '';
    if (sourceConn.engine === 'mongodb' && targetConn.engine !== 'mongodb') {
      return 'MongoDB 集合传输仅支持 MongoDB ↔ MongoDB 连接对，请将目标连接切换为 MongoDB。';
    }
    if (sourceConn.engine === 'redis' && targetConn.engine !== 'redis') {
      return 'Redis 键传输仅支持 Redis ↔ Redis 连接对，请将目标连接切换为 Redis。';
    }
    if (getEngineMeta(sourceConn.engine).isRelational && !getEngineMeta(targetConn.engine).isRelational) {
      return '关系型数据库与 NoSQL（MongoDB/Redis）暂不支持直接数据传输，请选择关系型目标连接。';
    }
    return '';
  }, [mode, sourceConn, targetConn, toSqlFile]);

  function buildJobSpec(): DbJobSpec | null {
    if (!sourceConnId) {
      setError('请选择源数据库连接。');
      return null;
    }
    if (!toSqlFile && !targetConnId) {
      setError('请选择目标数据库连接，或勾选导出为 .sql 文件。');
      return null;
    }
    if (toSqlFile && !outputToken) {
      setError('已勾选导出 SQL 脚本，请先点击「选择保存路径 (.sql)」。');
      return null;
    }

    const base: DbJobSpec = {
      kind: mode,
      requestKey: requestKey(),
      sourceConnectionId: sourceConnId,
      ...(targetConnId ? { targetConnectionId: targetConnId } : {}),
      ...(sourceDb.trim() ? { databaseName: sourceDb.trim() } : {}),
      ...(sourceSchema.trim() ? { schemaName: sourceSchema.trim() } : {}),
      ...(toSqlFile ? { outputToken } : {}),
      continueOnError,
      confirmed: true,
    };

    if (mode === 'transfer') {
      if (transferEngineMismatchMessage) {
        setError(transferEngineMismatchMessage);
        return null;
      }
      if (!isNosqlTransfer && !includeStructure && !includeData) {
        setError('请至少勾选「传输表结构」或「传输表数据」之一。');
        return null;
      }

      const effectiveKinds: DbObjectKind[] = isMongoSource
        ? ['collection']
        : isRedisSource
          ? ['redis_key']
          : transferObjectKinds;

      if (effectiveKinds.length === 0) {
        setError('请至少勾选一种要传输的数据库对象类型。');
        return null;
      }

      const views = effectiveKinds.some((k) => k === 'view' || k === 'materialized_view')
        ? resolveExtraBucketList('views')
        : [];
      const routines = effectiveKinds.some((k) => k === 'function' || k === 'procedure')
        ? resolveExtraBucketList('routines')
        : [];
      const triggers = effectiveKinds.includes('trigger') ? resolveExtraBucketList('triggers') : [];
      const events = effectiveKinds.includes('event') ? resolveExtraBucketList('events') : [];
      const sequences = effectiveKinds.includes('sequence') ? resolveExtraBucketList('sequences') : [];

      const hasNonTableKind = effectiveKinds.some((k) => k !== 'table' && k !== 'collection' && k !== 'redis_key');
      if (isMongoSource && selectedTables.length === 0) {
        setError('请至少选择一个源 MongoDB 集合进行传输。');
        return null;
      }
      if (!isNosqlTransfer && effectiveKinds.includes('table') && !hasNonTableKind && selectedTables.length === 0) {
        setError('请至少选择一张源表进行传输。');
        return null;
      }

      const cleanOverrides: Record<string, string> = {};
      for (const row of typeOverrides) {
        const k = row.sourceType.trim();
        const v = row.targetType.trim();
        if (k && v) cleanOverrides[k] = v;
      }
      return {
        ...base,
        objects: selectedTables,
        transferOptions: {
          ...(selectedTables.length > 0 ? { tables: selectedTables } : {}),
          objectKinds: effectiveKinds,
          ...(views.length > 0 ? { views } : {}),
          ...(routines.length > 0 ? { routines } : {}),
          ...(triggers.length > 0 ? { triggers } : {}),
          ...(events.length > 0 ? { events } : {}),
          ...(sequences.length > 0 ? { sequences } : {}),
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          includeStructure,
          includeData,
          dropTarget,
          deferIndexes,
          lockSourceTables,
          disableForeignKeyChecks,
          enableIdentityInsert,
          resetSequences,
          useBulkFastPath,
          batchSize: Math.max(1, Math.min(100_000, Math.round(batchSize) || 1000)),
          ...(Object.keys(cleanOverrides).length > 0 ? { typeOverrides: cleanOverrides } : {}),
          continueOnError,
          toSqlFile,
        },
      };
    }

    if (mode === 'schema_sync') {
      if (!schemaPlanResult || selectedSchemaItems.length === 0) {
        setError('请先执行结构比对并至少勾选一项差异变更。');
        return null;
      }
      const hasPlanId = Boolean(schemaPlanResult.planId);
      const fallbackStatements = !hasPlanId
        ? selectedSchemaItems.flatMap((i) => i.statements ?? []).filter((s) => s.trim().length > 0)
        : [];
      const activeItemDirs: Record<string, 'source_to_target' | 'target_to_source'> = {};
      for (const item of selectedSchemaItems) {
        if (schemaItemDirections[item.id]) {
          activeItemDirs[item.id] = schemaItemDirections[item.id];
        }
      }
      return {
        ...base,
        schemaSyncOptions: {
          ...(hasPlanId ? { planId: schemaPlanResult.planId, itemIds: selectedSchemaItems.map((i) => i.id) } : {}),
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          ...(fallbackStatements.length > 0 ? { statements: fallbackStatements } : {}),
          direction: schemaDirection,
          ...(Object.keys(activeItemDirs).length > 0 ? { itemDirections: activeItemDirs } : {}),
          continueOnError,
          toSqlFile,
        },
      };
    }

    // data_sync
    if (!dataPlanResult || selectedDataSyncTableOptions.length === 0) {
      setError('请先执行数据比对并至少为一张表勾选新增、修改或删除同步操作。');
      return null;
    }
    return {
      ...base,
      dataSyncOptions: {
        planId: dataPlanResult.planId,
        ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
        ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
        tables: selectedDataSyncTableOptions,
        batchSize: Math.max(1, Math.min(100_000, Math.round(batchSize) || 1000)),
        throttleMs: Math.max(0, Math.min(60_000, Math.round(dataDiffOpts.throttleMs ?? 0) || 0)),
        continueOnError,
        toSqlFile,
      },
    };
  }

  async function runValidate() {
    setError('');
    const spec = buildJobSpec();
    if (!spec) return;
    setBusy(true);
    try {
      const res = await api.call('db.job.validate', spec);
      setValidation(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runStartJob() {
    setError('');
    if (mode === 'transfer' && !toSqlFile && (dropTarget || targetConn?.envTag === 'prod') && !transferDangerConfirmed) {
      setError('目标为生产环境或勾选了删除目标表，请先勾选下方安全确认项。');
      return;
    }
    if (mode === 'schema_sync' && !schemaSyncConfirmed) {
      setError('请先核对增量 DDL 预览并勾选确认执行结构同步。');
      return;
    }
    if (mode === 'data_sync' && !dataSyncConfirmed) {
      setError('请先核对表差异统计并勾选确认执行数据同步。');
      return;
    }
    const spec = buildJobSpec();
    if (!spec) return;
    setBusy(true);
    try {
      if (mode === 'transfer') {
        const check = await api.call('db.job.validate', spec);
        setValidation(check);
        if (!check.ok) {
          setError(check.summary || '预检未通过，请修正配置后重试。');
          setBusy(false);
          return;
        }
      }
      const res = await api.call('db.job.start', spec);
      if (toSqlFile) {
        setOutputToken('');
        setOutputFileName('');
      }
      setNotice(`已启动${MODE_META[mode].title}任务：${res.jobId}`);
      onLog?.('info', MODE_META[mode].title, `已启动后台任务 ${res.jobId}`);
      onJobStarted(res.jobId, res.job);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  function applyCrossEnginePreset() {
    if (!sourceConn || !targetConn) return;
    const preset: Array<[string, string]> =
      targetConn.engine === 'postgresql'
        ? [['tinyint(1)', 'boolean'], ['datetime', 'timestamp'], ['longtext', 'text'], ['json', 'jsonb']]
        : targetConn.engine === 'mysql' || targetConn.engine === 'mariadb'
          ? [['boolean', 'tinyint(1)'], ['jsonb', 'json'], ['bytea', 'longblob'], ['uuid', 'char(36)']]
          : [['datetime', 'text'], ['json', 'text']];
    setTypeOverrides(preset.map(([sourceType, targetType]) => ({ id: nextId('ov'), sourceType, targetType })));
  }

  if (eligibleConns.length === 0) {
    return (
      <div className="db-p3-pane">
        <div className="db-pad">
          <EmptyState
            icon={<Database size={22} />}
            title={mode === 'transfer' ? '暂无可用的数据库连接' : '暂无可用的关系型数据库连接'}
          >
            {mode === 'transfer'
              ? '请先新建 MySQL、MariaDB、PostgreSQL、SQLite、SQL Server、Oracle、MongoDB 或 Redis 连接后再使用数据传输。'
              : `请先新建 MySQL、MariaDB、PostgreSQL、SQLite、SQL Server 或 Oracle 连接后再使用${MODE_META[mode].title}。`}
          </EmptyState>
        </div>
      </div>
    );
  }

  const activeSchemaItem = orderedSchemaItems.find((i) => i.id === activeDiffItemId) ?? orderedSchemaItems[0];
  const activeDataSummary = dataPlanResult?.tables.find((t) => t.table === activeDataTable) ?? dataPlanResult?.tables[0];
  const filteredSamples = (activeDataSummary?.samples ?? []).filter(
    (s) => sampleActionFilter === 'all' || s.action === sampleActionFilter,
  );
  const sourceRangeTitle = isMongoSource
    ? '源集合范围'
    : isRedisSource
      ? '源键范围'
      : '源表范围';

  return (
    <div className="db-p3-pane">
      {/* Top Toolbar */}
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          {mode === 'transfer' ? <ArrowRightLeft size={15} aria-hidden="true" /> : <GitCompare size={15} aria-hidden="true" />}
          <strong>{MODE_META[mode].title}</strong>
          <span className="db-muted-chip">{MODE_META[mode].subtitle}</span>
        </div>
        <div className="db-toolbar-group">
          <button type="button" className="db-tb-btn" disabled={busy || planning} onClick={() => void runValidate()}>
            <FileCode2 size={13} aria-hidden="true" />预检
          </button>
          <button
            type="button"
            className={`db-tb-btn ${(selectedDestructiveCount > 0 || hasSelectedDataDeletes || dropTarget || targetConn?.envTag === 'prod') && !toSqlFile ? 'is-danger' : 'is-primary'}`}
            disabled={busy || planning}
            onClick={() => void runStartJob()}
          >
            {busy ? <Spinner /> : toSqlFile ? <Download size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            {toSqlFile ? '导出 SQL 脚本' : MODE_META[mode].runLabel}
          </button>
        </div>
      </div>

      <div className="db-p3-scroll">
        {/* Saved Profile Bar */}
        <section className="db-p3-card">
          <div className="db-profile-bar">
            <Bookmark size={14} aria-hidden="true" />
            <select
              aria-label="加载已保存方案"
              value={selectedProfileId}
              onChange={(e) => {
                const pid = e.currentTarget.value;
                setSelectedProfileId(pid);
                const found = profiles.find((p) => p.id === pid);
                if (found) applyProfileJson(found);
              }}
            >
              <option value="">— 选择已保存{MODE_META[mode].title}方案 ({profiles.length}) —</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>{p.name}{p.description ? ` (${p.description})` : ''}</option>
              ))}
            </select>
            <input
              className="db-mini-input"
              aria-label="方案名称"
              placeholder="输入方案名称…"
              value={profileName}
              onChange={(e) => setProfileName(e.currentTarget.value)}
            />
            <button type="button" className="db-tb-btn" onClick={() => void saveProfile()}>
              <Save size={13} aria-hidden="true" />保存方案
            </button>
          </div>
        </section>

        {/* Source & Target Connection Pickers */}
        <section className="db-p3-grid-2">
          <div className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>源数据库 (Source)</strong>
              <div className="db-toolbar-group">
                {sourceConn && <Badge tone={DB_ENV_META[sourceConn.envTag].badgeTone}>{DB_ENV_META[sourceConn.envTag].label}</Badge>}
                {sourceConn?.readOnly && <Badge tone="warn">只读</Badge>}
              </div>
            </div>
            <div className="db-p3-form-grid">
              <label className="db-field">
                <span>源连接</span>
                <select
                  aria-label="源数据库连接"
                  value={sourceConnId}
                  onChange={(e) => handleSourceConnChange(e.currentTarget.value)}
                >
                  {eligibleConns.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                  ))}
                </select>
              </label>
              <label className="db-field">
                <span>{isRedisSource ? '源 Redis DB' : '源库名'}</span>
                {sourceDbs.length > 0 ? (
                  <select aria-label="源数据库名" value={sourceDb} onChange={(e) => setSourceDb(e.currentTarget.value)}>
                    <option value="">（默认库）</option>
                    {sourceDbs.map((db) => <option key={db} value={db}>{isRedisSource ? `db${db}` : db}</option>)}
                  </select>
                ) : (
                  <input aria-label="源数据库名" value={sourceDb} placeholder={sourceConn?.databaseName || '默认库'} onChange={(e) => setSourceDb(e.currentTarget.value)} />
                )}
              </label>
              {sourceMeta?.hasSchemas && (
                <label className="db-field">
                  <span>源 Schema</span>
                  <input aria-label="源模式" value={sourceSchema} placeholder="如 public / dbo" onChange={(e) => setSourceSchema(e.currentTarget.value)} />
                </label>
              )}
            </div>
            {sourceConn?.readOnly && !toSqlFile && ((mode === 'schema_sync' && schemaWritesToSource) || (mode === 'data_sync' && dataDirection !== 'source_to_target')) && (
              <Notice tone="warn">源连接处于只读模式，反向或双向写入源库将被后端安全拦截。</Notice>
            )}
          </div>

          <div className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>目标数据库 (Target)</strong>
              <div className="db-toolbar-group">
                {targetConn && <Badge tone={DB_ENV_META[targetConn.envTag].badgeTone}>{DB_ENV_META[targetConn.envTag].label}</Badge>}
                {targetConn?.readOnly && <Badge tone="warn">只读</Badge>}
              </div>
            </div>
            <div className="db-p3-form-grid">
              <label className="db-field">
                <span>目标连接</span>
                <select
                  aria-label="目标数据库连接"
                  value={targetConnId}
                  onChange={(e) => {
                    setTargetConnId(e.currentTarget.value);
                    setTargetDb('');
                    setTargetSchema('');
                    setSchemaPlanResult(undefined);
                    setDataPlanResult(undefined);
                    setValidation(undefined);
                  }}
                >
                  {eligibleConns.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                  ))}
                </select>
              </label>
              <label className="db-field">
                <span>{targetConn?.engine === 'redis' ? '目标 Redis DB' : '目标库名'}</span>
                {targetDbs.length > 0 ? (
                  <select aria-label="目标数据库名" value={targetDb} onChange={(e) => setTargetDb(e.currentTarget.value)}>
                    <option value="">（默认库）</option>
                    {targetDbs.map((db) => <option key={db} value={db}>{targetConn?.engine === 'redis' ? `db${db}` : db}</option>)}
                  </select>
                ) : (
                  <input aria-label="目标数据库名" value={targetDb} placeholder={targetConn?.databaseName || '默认库'} onChange={(e) => setTargetDb(e.currentTarget.value)} />
                )}
              </label>
              {targetMeta?.hasSchemas && (
                <label className="db-field">
                  <span>目标 Schema</span>
                  <input aria-label="目标模式" value={targetSchema} placeholder="如 public / dbo" onChange={(e) => setTargetSchema(e.currentTarget.value)} />
                </label>
              )}
            </div>
            {targetConn?.readOnly && !toSqlFile && (
              <Notice tone="warn">目标连接处于只读模式，直接写入将被后端安全拦截；可勾选「导出为 .sql 脚本文件」。</Notice>
            )}
            {transferEngineMismatchMessage && (
              <Notice tone="warn">{transferEngineMismatchMessage}</Notice>
            )}
          </div>
        </section>

        {/* Source Table / Collection / Key Multi-Select */}
        <section className="db-p3-card">
          <div className="db-p3-card-head">
            <div className="db-toolbar-group">
              <Table2 size={14} aria-hidden="true" />
              <strong>{sourceRangeTitle}（已选 {selectedTables.length}/{sourceTables.length}）</strong>
            </div>
            <div className="db-toolbar-group">
              <label className="rd-search db-inline-search">
                <Search size={13} aria-hidden="true" />
                <input
                  aria-label="筛选源表"
                  placeholder={isMongoSource ? '筛选集合名…' : isRedisSource ? '筛选键名…' : '筛选表名…'}
                  value={tableFilter}
                  onChange={(e) => setTableFilter(e.currentTarget.value)}
                />
              </label>
              <button type="button" className="db-tb-btn" onClick={() => setSelectedTables([...sourceTables])}>全选</button>
              <button type="button" className="db-tb-btn" onClick={() => setSelectedTables([])}>清空</button>
              <button type="button" className="db-tb-btn" disabled={loadingTables} onClick={() => void loadSourceTables()}>
                {loadingTables ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新
              </button>
            </div>
          </div>
          {isNosqlTransfer && (
            <div className="db-toolbar-group" style={{ display: 'flex', gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
              <input
                className="db-mini-input"
                aria-label={isMongoSource ? '手动添加集合名' : '手动添加键或匹配模式'}
                placeholder={isMongoSource ? '输入集合名（逗号分隔），如 orders, logs' : '输入键名或模式（逗号分隔，留空传输整库），如 session:*, cache:*'}
                value={manualNosqlInput}
                onChange={(e) => setManualNosqlInput(e.currentTarget.value)}
                style={{ flex: 1, minWidth: 220 }}
              />
              <button type="button" className="db-tb-btn" onClick={addManualNosqlItems}>
                <Plus size={12} aria-hidden="true" />添加到范围
              </button>
            </div>
          )}
          {sourceTables.length === 0 ? (
            <p className="db-muted-pad">
              {loadingTables
                ? '正在加载源对象列表…'
                : isRedisSource
                  ? '未扫描到具体键，可直接留空以传输当前 Redis DB 全量键，或手动添加键名/模式。'
                  : isMongoSource
                    ? '当前源库暂无可选集合，请点击刷新或手动添加集合名。'
                    : '当前源库暂无可选表（您也可以不限定表范围以对比整库）。'}
            </p>
          ) : (
            <div className="db-p3-table-chips">
              {filteredTables.map((tbl) => {
                const checked = selectedTables.includes(tbl);
                return (
                  <label key={tbl} className={`db-p3-chip${checked ? ' is-selected' : ''}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggleTable(tbl)} />
                    <span>{tbl}</span>
                  </label>
                );
              })}
            </div>
          )}
        </section>

        {/* Mode: Full-Object Data Transfer */}
        {mode === 'transfer' && (
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>全对象传输范围、高级选项与异构类型映射</strong>
              {!isNosqlTransfer && sourceConn && targetConn && sourceConn.engine !== targetConn.engine && (
                <button type="button" className="db-tb-btn" onClick={applyCrossEnginePreset}>
                  填入 {getEngineMeta(sourceConn.engine).shortLabel} → {getEngineMeta(targetConn.engine).shortLabel} 常用映射
                </button>
              )}
            </div>

            {/* Object Kinds Selection */}
            <div className="db-p3-subblock">
              <div className="db-p3-card-head">
                <span>传输对象类型 (objectKinds)</span>
                {isMongoSource && <Badge tone="info">MongoDB ↔ MongoDB · 集合传输</Badge>}
                {isRedisSource && <Badge tone="info">Redis ↔ Redis · 键空间传输</Badge>}
              </div>
              {isNosqlTransfer ? (
                <p className="db-muted-chip">
                  {isMongoSource
                    ? '当前为 MongoDB 同引擎传输模式，将流式迁移所选集合（collection）文档与索引定义。'
                    : '当前为 Redis 同引擎传输模式，将按所选键或整库（redis_key）迁移键值与 TTL。'}
                </p>
              ) : (
                <>
                  <div className="db-p3-check-grid" role="group" aria-label="传输对象类型选择">
                    {RELATIONAL_TRANSFER_OBJECT_KINDS.map(({ kind, label }) => {
                      const checked = transferObjectKinds.includes(kind);
                      return (
                        <label key={kind} className="rd-check">
                          <input
                            type="checkbox"
                            aria-label={`传输对象类型 ${label}`}
                            checked={checked}
                            onChange={(e) => {
                              const on = e.currentTarget.checked;
                              setTransferObjectKinds((prev) =>
                                on ? [...new Set([...prev, kind])] : prev.filter((k) => k !== kind),
                              );
                              setValidation(undefined);
                            }}
                          />
                          {label} ({kind})
                        </label>
                      );
                    })}
                  </div>

                  {/* Specific non-table object lists when corresponding kinds are checked */}
                  {EXTRA_TRANSFER_BUCKET_META.filter((meta) =>
                    meta.kinds.some((k) => transferObjectKinds.includes(k)),
                  ).map((meta) => {
                    const discovered = availableExtraObjects[meta.bucket] ?? [];
                    const selected = selectedExtraObjects[meta.bucket] ?? [];
                    return (
                      <div
                        key={meta.bucket}
                        style={{
                          display: 'grid',
                          gap: 6,
                          marginTop: 8,
                          padding: '8px 10px',
                          border: '1px solid var(--divider)',
                          borderRadius: 6,
                          background: 'var(--field)',
                        }}
                      >
                        <div className="db-p3-card-head">
                          <small style={{ fontWeight: 600 }}>{meta.label}</small>
                          {discovered.length > 0 && (
                            <div className="db-toolbar-group">
                              <button
                                type="button"
                                className="db-tb-btn"
                                onClick={() => setSelectedExtraObjects((prev) => ({ ...prev, [meta.bucket]: [...discovered] }))}
                              >
                                全选发现项 ({discovered.length})
                              </button>
                              <button
                                type="button"
                                className="db-tb-btn"
                                onClick={() => setSelectedExtraObjects((prev) => ({ ...prev, [meta.bucket]: [] }))}
                              >
                                清空
                              </button>
                            </div>
                          )}
                        </div>
                        {discovered.length > 0 && (
                          <div className="db-p3-table-chips">
                            {discovered.map((name) => {
                              const on = selected.includes(name);
                              return (
                                <label key={name} className={`db-p3-chip${on ? ' is-selected' : ''}`}>
                                  <input
                                    type="checkbox"
                                    checked={on}
                                    onChange={() => {
                                      setSelectedExtraObjects((prev) => {
                                        const list = prev[meta.bucket] ?? [];
                                        return {
                                          ...prev,
                                          [meta.bucket]: list.includes(name)
                                            ? list.filter((x) => x !== name)
                                            : [...list, name],
                                        };
                                      });
                                    }}
                                  />
                                  <span>{name}</span>
                                </label>
                              );
                            })}
                          </div>
                        )}
                        <input
                          className="db-cell-mini-input"
                          aria-label={`指定${meta.label}`}
                          placeholder={meta.placeholder}
                          value={extraObjectsText[meta.bucket]}
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            setExtraObjectsText((prev) => ({ ...prev, [meta.bucket]: val }));
                          }}
                        />
                      </div>
                    );
                  })}
                </>
              )}
            </div>

            {/* Core & Advanced Transfer Options */}
            <div className="db-p3-check-grid" style={{ marginTop: 10 }}>
              <label className="rd-check">
                <input type="checkbox" checked={includeStructure} onChange={(e) => setIncludeStructure(e.currentTarget.checked)} />
                传输表结构 (includeStructure)
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={includeData} onChange={(e) => setIncludeData(e.currentTarget.checked)} />
                传输表数据 (includeData)
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={deferIndexes} onChange={(e) => setDeferIndexes(e.currentTarget.checked)} />
                延迟创建索引与外键 (deferIndexes)
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={dropTarget} onChange={(e) => { setDropTarget(e.currentTarget.checked); setTransferDangerConfirmed(false); }} />
                <span className={dropTarget ? 'db-text-danger' : undefined}>传输前删除目标同名表 (dropTarget)</span>
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={continueOnError} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
                遇单表/单行错误继续执行 (continueOnError)
              </label>
              <label className="db-inline-num-field">
                <span>批大小 (batchSize)</span>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={batchSize}
                  onChange={(e) => setBatchSize(Math.max(1, Number(e.currentTarget.value) || 1000))}
                />
              </label>
            </div>

            {/* Wave R3 Advanced Transfer Options */}
            <div className="db-p3-subblock">
              <div className="db-p3-card-head">
                <span>高级传输选项</span>
              </div>
              <div className="db-p3-check-grid">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={lockSourceTables}
                    onChange={(e) => setLockSourceTables(e.currentTarget.checked)}
                  />
                  源库锁表 / 一致性快照 (lockSourceTables)
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={disableForeignKeyChecks}
                    onChange={(e) => setDisableForeignKeyChecks(e.currentTarget.checked)}
                  />
                  目标库临时禁用外键检查 (disableForeignKeyChecks)
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={enableIdentityInsert}
                    onChange={(e) => setEnableIdentityInsert(e.currentTarget.checked)}
                  />
                  MSSQL 启用 IDENTITY_INSERT ON (enableIdentityInsert)
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={resetSequences}
                    onChange={(e) => setResetSequences(e.currentTarget.checked)}
                  />
                  传输完成后重置序列/自增计数 (resetSequences)
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={useBulkFastPath}
                    onChange={(e) => setUseBulkFastPath(e.currentTarget.checked)}
                  />
                  启用高速批量通道 (useBulkFastPath)
                </label>
              </div>
            </div>

            {/* Type Overrides */}
            {!isNosqlTransfer && (
              <div className="db-p3-subblock">
                <div className="db-p3-card-head">
                  <span>字段类型覆盖 (typeOverrides)</span>
                  <button
                    type="button"
                    className="db-tb-btn"
                    onClick={() => setTypeOverrides((prev) => [...prev, { id: nextId('ov'), sourceType: '', targetType: '' }])}
                  >
                    <Plus size={12} aria-hidden="true" />新增类型映射
                  </button>
                </div>
                {typeOverrides.length === 0 ? (
                  <p className="db-muted-chip">未配置自定义类型覆盖，将使用内置规范类型自动转换。</p>
                ) : (
                  <div className="db-p3-kv-list">
                    {typeOverrides.map((row) => (
                      <div key={row.id} className="db-p3-kv-row">
                        <input
                          aria-label="源字段类型"
                          placeholder="源类型，如 tinyint(1)"
                          value={row.sourceType}
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            setTypeOverrides((prev) => prev.map((r) => (r.id === row.id ? { ...r, sourceType: val } : r)));
                          }}
                        />
                        <span>→</span>
                        <input
                          aria-label="目标字段类型"
                          placeholder="目标类型，如 boolean"
                          value={row.targetType}
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            setTypeOverrides((prev) => prev.map((r) => (r.id === row.id ? { ...r, targetType: val } : r)));
                          }}
                        />
                        <button
                          type="button"
                          className="db-icon-btn"
                          aria-label="删除类型映射"
                          onClick={() => setTypeOverrides((prev) => prev.filter((r) => r.id !== row.id))}
                        >
                          <Trash2 size={13} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {!toSqlFile && (dropTarget || targetConn?.envTag === 'prod') && (
              <Notice tone="warn">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={transferDangerConfirmed}
                    onChange={(e) => setTransferDangerConfirmed(e.currentTarget.checked)}
                  />
                  <span>
                    我已确认向 <strong>{targetConn?.name}</strong> 执行数据传输
                    {dropTarget ? '（含 DROP 目标同名表）' : ''}
                    {targetConn?.envTag === 'prod' ? '（生产环境）' : ''}
                  </span>
                </label>
              </Notice>
            )}
          </section>
        )}

        {/* Mode: Schema Sync Complete Edition */}
        {mode === 'schema_sync' && (
          <>
            <section className="db-p3-card">
              <div className="db-p3-card-head">
                <strong>结构比对方向、忽略规则与异名映射</strong>
                <div className="db-toolbar-group">
                  {planning ? (
                    <button type="button" className="db-tb-btn is-danger" onClick={() => void cancelDiffPlan()}>
                      <Square size={12} aria-hidden="true" />停止比对
                    </button>
                  ) : (
                    <button type="button" className="db-tb-btn is-primary" onClick={() => void startDiffPlan()}>
                      <GitCompare size={13} aria-hidden="true" />开始结构比对
                    </button>
                  )}
                </div>
              </div>

              {/* Direction Bar */}
              <SyncDirectionBar
                direction={schemaDirection}
                onChange={(dir) => {
                  setSchemaDiffOpts((prev) => ({ ...prev, direction: dir }));
                  setSchemaItemDirections({});
                  setSchemaSyncConfirmed(false);
                }}
              />

              <div className="db-p3-check-grid" style={{ marginTop: 8 }}>
                {([
                  ['ignoreComments', '忽略注释差异'],
                  ['ignoreAutoIncrement', '忽略自增值差异'],
                  ['ignoreCollation', '忽略字符集/排序规则'],
                  ['ignoreForeignKeys', '忽略外键差异'],
                  ['ignoreTriggers', '忽略触发器差异'],
                  ['ignoreViews', '忽略视图差异'],
                  ['includeDrops', '包含目标多余对象的 DROP 项'],
                ] as const).map(([key, label]) => (
                  <label key={key} className="rd-check">
                    <input
                      type="checkbox"
                      checked={Boolean(schemaDiffOpts[key])}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        setSchemaDiffOpts((prev) => ({ ...prev, [key]: checked }));
                      }}
                    />
                    {label}
                  </label>
                ))}
              </div>

              {/* Table & Column Mapping Editor */}
              <div
                className="db-table-map-editor db-p3-subblock"
                style={{ display: 'grid', gap: 8 }}
              >
                <div className="db-p3-card-head">
                  <span>异名表与异名列映射 (tableMappings)</span>
                  <button
                    type="button"
                    className="db-tb-btn"
                    onClick={() =>
                      setSchemaTableMappings((prev) => [
                        ...prev,
                        { id: nextId('tmap'), sourceTable: '', targetTable: '', columns: [] },
                      ])
                    }
                  >
                    <Plus size={12} aria-hidden="true" />新增表映射
                  </button>
                </div>
                {schemaTableMappings.length === 0 ? (
                  <p className="db-muted-chip">未配置异名映射，将按同名表与同名列自动配对。</p>
                ) : (
                  <div style={{ display: 'grid', gap: 8 }}>
                    {schemaTableMappings.map((mapping, mapIdx) => (
                      <div
                        key={mapping.id}
                        className="db-table-map-card"
                        style={{ display: 'grid', gap: 6 }}
                      >
                        <div className="db-p3-kv-row" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                          <input
                            aria-label={`映射源表 ${mapIdx + 1}`}
                            placeholder="源表名，如 legacy_users"
                            value={mapping.sourceTable}
                            onChange={(e) => {
                              const val = e.currentTarget.value;
                              setSchemaTableMappings((prev) =>
                                prev.map((m) => (m.id === mapping.id ? { ...m, sourceTable: val } : m)),
                              );
                            }}
                          />
                          <span>→</span>
                          <input
                            aria-label={`映射目标表 ${mapIdx + 1}`}
                            placeholder="目标表名，如 app_users"
                            value={mapping.targetTable}
                            onChange={(e) => {
                              const val = e.currentTarget.value;
                              setSchemaTableMappings((prev) =>
                                prev.map((m) => (m.id === mapping.id ? { ...m, targetTable: val } : m)),
                              );
                            }}
                          />
                          <button
                            type="button"
                            className="db-tb-btn"
                            aria-label={`新增列映射 ${mapIdx + 1}`}
                            onClick={() =>
                              setSchemaTableMappings((prev) =>
                                prev.map((m) =>
                                  m.id === mapping.id
                                    ? { ...m, columns: [...m.columns, { id: nextId('cmap'), sourceCol: '', targetCol: '' }] }
                                    : m,
                                ),
                              )
                            }
                          >
                            <Plus size={12} aria-hidden="true" />新增列映射
                          </button>
                          <button
                            type="button"
                            className="db-icon-btn"
                            aria-label={`删除表映射 ${mapIdx + 1}`}
                            onClick={() => setSchemaTableMappings((prev) => prev.filter((m) => m.id !== mapping.id))}
                          >
                            <Trash2 size={13} aria-hidden="true" />
                          </button>
                        </div>

                        {mapping.columns.length > 0 && (
                          <div style={{ display: 'grid', gap: 4, paddingLeft: 16 }}>
                            {mapping.columns.map((col, colIdx) => (
                              <div key={col.id} className="db-p3-kv-row" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                                <input
                                  aria-label={`映射源列 ${mapIdx + 1}-${colIdx + 1}`}
                                  placeholder="源列名，如 user_name"
                                  value={col.sourceCol}
                                  onChange={(e) => {
                                    const val = e.currentTarget.value;
                                    setSchemaTableMappings((prev) =>
                                      prev.map((m) =>
                                        m.id === mapping.id
                                          ? { ...m, columns: m.columns.map((c) => (c.id === col.id ? { ...c, sourceCol: val } : c)) }
                                          : m,
                                      ),
                                    );
                                  }}
                                />
                                <span>→</span>
                                <input
                                  aria-label={`映射目标列 ${mapIdx + 1}-${colIdx + 1}`}
                                  placeholder="目标列名，如 full_name"
                                  value={col.targetCol}
                                  onChange={(e) => {
                                    const val = e.currentTarget.value;
                                    setSchemaTableMappings((prev) =>
                                      prev.map((m) =>
                                        m.id === mapping.id
                                          ? { ...m, columns: m.columns.map((c) => (c.id === col.id ? { ...c, targetCol: val } : c)) }
                                          : m,
                                      ),
                                    );
                                  }}
                                />
                                <button
                                  type="button"
                                  className="db-icon-btn"
                                  aria-label={`删除列映射 ${mapIdx + 1}-${colIdx + 1}`}
                                  onClick={() =>
                                    setSchemaTableMappings((prev) =>
                                      prev.map((m) =>
                                        m.id === mapping.id
                                          ? { ...m, columns: m.columns.filter((c) => c.id !== col.id) }
                                          : m,
                                      ),
                                    )
                                  }
                                >
                                  <Trash2 size={12} aria-hidden="true" />
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {planning && (
                <div className="db-p3-progress-box" role="status">
                  <div className="db-p3-progress-head">
                    <Spinner />
                    <span>{diffProgress?.message || '正在采集源/目标结构并计算拓扑序…'}</span>
                    <strong>{percent(diffProgress?.percent ?? 0)}%</strong>
                  </div>
                  <div className="db-p3-progress-bar">
                    <div className="db-p3-progress-fill" style={{ width: `${percent(diffProgress?.percent ?? 15)}%` }} />
                  </div>
                </div>
              )}
            </section>

            {schemaPlanResult && (
              <section className="db-p3-card">
                <div className="db-p3-card-head">
                  <div className="db-toolbar-group">
                    <strong>差异树（按外键拓扑序 · 共 {orderedSchemaItems.length} 项，已勾选 {selectedSchemaItems.length} 项）</strong>
                    {selectedDestructiveCount > 0 && (
                      <Badge tone="error"><ShieldAlert size={11} aria-hidden="true" />含 {selectedDestructiveCount} 项破坏性变更</Badge>
                    )}
                  </div>
                  <div className="db-toolbar-group">
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => setSelectedDiffItemIds(new Set(orderedSchemaItems.filter((i) => !i.destructive).map((i) => i.id)))}
                    >
                      仅选安全项
                    </button>
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => setSelectedDiffItemIds(new Set(orderedSchemaItems.map((i) => i.id)))}
                    >
                      全选（含破坏性）
                    </button>
                    <button type="button" className="db-tb-btn" onClick={() => setSelectedDiffItemIds(new Set())}>清空</button>
                  </div>
                </div>

                {schemaPlanResult.warnings.length > 0 && (
                  <Notice tone="warn">{schemaPlanResult.warnings.join('；')}</Notice>
                )}

                {orderedSchemaItems.length === 0 ? (
                  <Notice tone="good">源库与目标库结构完全一致，无需同步变更。</Notice>
                ) : (
                  <div className="db-p3-diff-split">
                    <div className="db-p3-diff-list" role="list" aria-label="结构差异列表">
                      {orderedSchemaItems.map((item, idx) => {
                        const checked = selectedDiffItemIds.has(item.id);
                        const isActive = activeSchemaItem?.id === item.id;
                        const effDir = getEffectiveSchemaItemDirection(item, schemaDirection, schemaItemDirections);
                        const applyLabel = effDir === 'source_to_target' ? '→ 目标库' : '← 源库';
                        const showApplyBadge = schemaDirection !== 'source_to_target' || Boolean(item.applyTarget) || Boolean(item.direction);
                        return (
                          <div
                            key={item.id}
                            role="listitem"
                            className={`db-p3-diff-row${isActive ? ' is-active' : ''}${item.destructive ? ' is-destructive' : ''}`}
                            onClick={() => setActiveDiffItemId(item.id)}
                          >
                            <input
                              type="checkbox"
                              aria-label={`选择结构差异 ${item.objectName}`}
                              checked={checked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => {
                                const on = e.currentTarget.checked;
                                setSelectedDiffItemIds((prev) => {
                                  const next = new Set(prev);
                                  if (on) next.add(item.id);
                                  else next.delete(item.id);
                                  return next;
                                });
                                setSchemaSyncConfirmed(false);
                              }}
                            />
                            <span className="db-p3-topo-idx">#{idx + 1}</span>
                            <Badge tone={item.changeType === 'create' ? 'good' : item.changeType === 'drop' ? 'error' : 'warn'}>
                              {item.changeType.toUpperCase()}
                            </Badge>
                            <span className="db-p3-diff-name">
                              <strong>
                                {item.objectName}
                                {item.targetObjectName && item.targetObjectName !== item.objectName
                                  ? ` → ${item.targetObjectName}`
                                  : ''}
                              </strong>
                              <small>{DB_OBJECT_KIND_LABELS[item.kind]} · {item.summary}</small>
                            </span>
                            {schemaDirection === 'bidirectional' ? (
                              <button
                                type="button"
                                className="db-tb-btn"
                                aria-label={`切换差异方向 ${item.objectName}`}
                                title="点击切换生效侧（→ 目标库 / ← 源库）"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  const nextDir = effDir === 'source_to_target' ? 'target_to_source' : 'source_to_target';
                                  setSchemaItemDirections((prev) => ({ ...prev, [item.id]: nextDir }));
                                  setSchemaSyncConfirmed(false);
                                }}
                              >
                                <ArrowRightLeft size={11} aria-hidden="true" />
                                {applyLabel}
                              </button>
                            ) : showApplyBadge ? (
                              <Badge tone={effDir === 'source_to_target' ? 'info' : 'warn'}>{applyLabel}</Badge>
                            ) : null}
                            {item.destructive && (
                              <Badge tone="error"><AlertTriangle size={11} aria-hidden="true" />破坏性变更</Badge>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <div className="db-p3-diff-detail">
                      {activeSchemaItem && (
                        <>
                          <div className="db-p3-card-head">
                            <strong>
                              {activeSchemaItem.objectName}
                              {activeSchemaItem.targetObjectName && activeSchemaItem.targetObjectName !== activeSchemaItem.objectName
                                ? ` → ${activeSchemaItem.targetObjectName}`
                                : ''}
                              {' · 差异详情'}
                            </strong>
                            <div className="db-toolbar-group">
                              {(schemaDirection !== 'source_to_target' || activeSchemaItem.applyTarget || activeSchemaItem.direction) && (
                                <Badge
                                  tone={
                                    getEffectiveSchemaItemDirection(activeSchemaItem, schemaDirection, schemaItemDirections) === 'source_to_target'
                                      ? 'info'
                                      : 'warn'
                                  }
                                >
                                  生效侧：
                                  {getEffectiveSchemaItemDirection(activeSchemaItem, schemaDirection, schemaItemDirections) === 'source_to_target'
                                    ? '→ 目标库'
                                    : '← 源库'}
                                </Badge>
                              )}
                              {activeSchemaItem.destructive && <Badge tone="error">破坏性 DDL · 默认不勾选</Badge>}
                            </div>
                          </div>
                          {activeSchemaItem.warnings && activeSchemaItem.warnings.length > 0 && (
                            <Notice tone="warn">{activeSchemaItem.warnings.join('；')}</Notice>
                          )}
                          {(activeSchemaItem.sourceDdl || activeSchemaItem.targetDdl) && (
                            <SideBySideDdlDiffViewer
                              sourceDdl={activeSchemaItem.sourceDdl ?? ''}
                              targetDdl={activeSchemaItem.targetDdl ?? ''}
                              sourceLabel={`源端定义 · ${activeSchemaItem.objectName}`}
                              targetLabel={`目标端定义 · ${activeSchemaItem.targetObjectName || activeSchemaItem.objectName}`}
                            />
                          )}
                        </>
                      )}

                      <div className="db-p3-card-head">
                        <strong>已选增量同步 DDL 预览（{selectedSchemaItems.length} 项）</strong>
                        <button
                          type="button"
                          className="db-tb-btn"
                          disabled={!combinedSchemaDdl}
                          onClick={() => {
                            void writeClipboardText(api, combinedSchemaDdl).then(() => {
                              setCopiedDdl(true);
                              window.setTimeout(() => setCopiedDdl(false), 1500);
                            });
                          }}
                        >
                          {copiedDdl ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                          {copiedDdl ? '已复制' : '复制 DDL'}
                        </button>
                      </div>
                      <pre className="db-ddl-pre db-p3-ddl-preview">
                        {combinedSchemaDdl || '-- 请在左侧勾选需要同步的差异项'}
                      </pre>

                      {selectedDestructiveCount > 0 && (
                        <Notice tone="error">
                          已勾选 {selectedDestructiveCount} 项破坏性变更（如 DROP 或缩窄列类型），执行可能导致数据丢失，请务必逐句核对！
                        </Notice>
                      )}
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={schemaSyncConfirmed}
                          onChange={(e) => setSchemaSyncConfirmed(e.currentTarget.checked)}
                        />
                        <span>
                          我已核对以上增量 DDL 预览，确认
                          {toSqlFile
                            ? '导出同步 SQL 脚本'
                            : schemaDirection === 'bidirectional'
                              ? '按各差异项生效侧执行双向结构同步'
                              : schemaDirection === 'target_to_source'
                                ? '在源库应用所选结构同步'
                                : '在目标库应用所选结构同步'}
                        </span>
                      </label>
                    </div>
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {/* Mode: Data Sync Complete Edition */}
        {mode === 'data_sync' && (
          <>
            <section className="db-p3-card">
              <div className="db-p3-card-head">
                <strong>数据比对方向、参数与表/列映射</strong>
                <div className="db-toolbar-group">
                  {planning ? (
                    <button type="button" className="db-tb-btn is-danger" onClick={() => void cancelDiffPlan()}>
                      <Square size={12} aria-hidden="true" />停止比对
                    </button>
                  ) : (
                    <button type="button" className="db-tb-btn is-primary" onClick={() => void startDiffPlan()}>
                      <GitCompare size={13} aria-hidden="true" />开始数据比对
                    </button>
                  )}
                </div>
              </div>

              {/* Direction Bar */}
              <SyncDirectionBar
                direction={dataDirection}
                onChange={(dir) => {
                  setDataDiffOpts((prev) => ({ ...prev, direction: dir }));
                  setDataRowDirections({});
                  setDataSyncConfirmed(false);
                }}
              />

              <div className="db-p3-check-grid" style={{ marginTop: 8 }}>
                <label className="db-inline-num-field">
                  <span>分块大小 (chunkSize)</span>
                  <input
                    type="number"
                    min={1}
                    max={1000000}
                    value={dataDiffOpts.chunkSize ?? 10000}
                    onChange={(e) => {
                      const val = Math.max(1, Number(e.currentTarget.value) || 10000);
                      setDataDiffOpts((prev) => ({ ...prev, chunkSize: val }));
                    }}
                  />
                </label>
                <label className="db-inline-num-field">
                  <span>限速间隔 ms (throttleMs)</span>
                  <input
                    type="number"
                    min={0}
                    max={60000}
                    value={dataDiffOpts.throttleMs ?? 0}
                    onChange={(e) => {
                      const val = Math.max(0, Number(e.currentTarget.value) || 0);
                      setDataDiffOpts((prev) => ({ ...prev, throttleMs: val }));
                    }}
                  />
                </label>
                <label className="db-inline-num-field">
                  <span>每表样本上限</span>
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    value={dataDiffOpts.maxDiffSamplesPerTable ?? 50}
                    onChange={(e) => {
                      const val = Math.max(0, Number(e.currentTarget.value) || 50);
                      setDataDiffOpts((prev) => ({ ...prev, maxDiffSamplesPerTable: val }));
                    }}
                  />
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataDiffOpts.compareInserts !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setDataDiffOpts((prev) => ({ ...prev, compareInserts: checked }));
                    }}
                  />
                  比对新增行
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataDiffOpts.compareUpdates !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setDataDiffOpts((prev) => ({ ...prev, compareUpdates: checked }));
                    }}
                  />
                  比对修改行
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataDiffOpts.compareDeletes !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setDataDiffOpts((prev) => ({ ...prev, compareDeletes: checked }));
                    }}
                  />
                  比对删除行
                </label>
              </div>

              {selectedTables.length > 0 && (
                <div className="db-p3-subblock">
                  <table className="db-mini-table">
                    <thead>
                      <tr>
                        <th>源表</th>
                        <th>目标表名（留空同名）</th>
                        <th>自定义匹配键 matchKeys（逗号分隔，留空自动用主键）</th>
                        <th>过滤条件 WHERE（可选）</th>
                        <th>异名列映射 (源列 → 目标列)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedTables.map((tbl) => {
                        const cfg = dataTableConfigs[tbl] ?? { targetTable: '', matchKeysText: '', whereClause: '', columnMappings: [] };
                        const colRows = cfg.columnMappings ?? [];
                        return (
                          <tr key={tbl}>
                            <td><code>{tbl}</code></td>
                            <td>
                              <input
                                className="db-cell-mini-input"
                                aria-label={`${tbl} 目标表名`}
                                placeholder={tbl}
                                value={cfg.targetTable}
                                onChange={(e) => {
                                  const val = e.currentTarget.value;
                                  setDataTableConfigs((prev) => ({ ...prev, [tbl]: { ...cfg, targetTable: val } }));
                                }}
                              />
                            </td>
                            <td>
                              <input
                                className="db-cell-mini-input"
                                aria-label={`${tbl} 匹配键`}
                                placeholder="默认主键，如 id 或 tenant_id,code"
                                value={cfg.matchKeysText}
                                onChange={(e) => {
                                  const val = e.currentTarget.value;
                                  setDataTableConfigs((prev) => ({ ...prev, [tbl]: { ...cfg, matchKeysText: val } }));
                                }}
                              />
                            </td>
                            <td>
                              <input
                                className="db-cell-mini-input"
                                aria-label={`${tbl} 过滤条件`}
                                placeholder="如 updated_at >= '2026-01-01'"
                                value={cfg.whereClause}
                                onChange={(e) => {
                                  const val = e.currentTarget.value;
                                  setDataTableConfigs((prev) => ({ ...prev, [tbl]: { ...cfg, whereClause: val } }));
                                }}
                              />
                            </td>
                            <td>
                              <div style={{ display: 'grid', gap: 4 }}>
                                {colRows.map((cm, cmIdx) => (
                                  <div key={cm.id} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                                    <input
                                      className="db-cell-mini-input"
                                      aria-label={`${tbl} 源列名 ${cmIdx + 1}`}
                                      placeholder="源列"
                                      value={cm.sourceCol}
                                      onChange={(e) => {
                                        const val = e.currentTarget.value;
                                        setDataTableConfigs((prev) => ({
                                          ...prev,
                                          [tbl]: {
                                            ...cfg,
                                            columnMappings: colRows.map((r) => (r.id === cm.id ? { ...r, sourceCol: val } : r)),
                                          },
                                        }));
                                      }}
                                    />
                                    <span>→</span>
                                    <input
                                      className="db-cell-mini-input"
                                      aria-label={`${tbl} 目标列名 ${cmIdx + 1}`}
                                      placeholder="目标列"
                                      value={cm.targetCol}
                                      onChange={(e) => {
                                        const val = e.currentTarget.value;
                                        setDataTableConfigs((prev) => ({
                                          ...prev,
                                          [tbl]: {
                                            ...cfg,
                                            columnMappings: colRows.map((r) => (r.id === cm.id ? { ...r, targetCol: val } : r)),
                                          },
                                        }));
                                      }}
                                    />
                                    <button
                                      type="button"
                                      className="db-icon-btn"
                                      aria-label={`${tbl} 删除列映射 ${cmIdx + 1}`}
                                      onClick={() => {
                                        setDataTableConfigs((prev) => ({
                                          ...prev,
                                          [tbl]: { ...cfg, columnMappings: colRows.filter((r) => r.id !== cm.id) },
                                        }));
                                      }}
                                    >
                                      <Trash2 size={12} aria-hidden="true" />
                                    </button>
                                  </div>
                                ))}
                                <button
                                  type="button"
                                  className="db-tb-btn"
                                  aria-label={`${tbl} 新增列映射`}
                                  onClick={() => {
                                    setDataTableConfigs((prev) => ({
                                      ...prev,
                                      [tbl]: {
                                        ...cfg,
                                        columnMappings: [...colRows, { id: nextId('dcmap'), sourceCol: '', targetCol: '' }],
                                      },
                                    }));
                                  }}
                                >
                                  <Plus size={11} aria-hidden="true" />列映射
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

              {planning && (
                <div className="db-p3-progress-box" role="status">
                  <div className="db-p3-progress-head">
                    <Spinner />
                    <span>{diffProgress?.message || '正在分块校验并比对数据行差异…'}</span>
                    <strong>{percent(diffProgress?.percent ?? 0)}%</strong>
                  </div>
                  <div className="db-p3-progress-bar">
                    <div className="db-p3-progress-fill" style={{ width: `${percent(diffProgress?.percent ?? 15)}%` }} />
                  </div>
                </div>
              )}
            </section>

            {dataPlanResult && (
              <section className="db-p3-card">
                <div className="db-p3-card-head">
                  <strong>数据差异汇总与逐表同步操作（共 {dataPlanResult.tables.length} 张表）</strong>
                  <div className="db-toolbar-group">
                    <label className="db-inline-num-field">
                      <span>批大小</span>
                      <input
                        type="number"
                        min={1}
                        max={100000}
                        value={batchSize}
                        onChange={(e) => setBatchSize(Math.max(1, Number(e.currentTarget.value) || 1000))}
                      />
                    </label>
                    <label className="rd-check">
                      <input type="checkbox" checked={continueOnError} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
                      遇错继续
                    </label>
                  </div>
                </div>

                {dataPlanResult.warnings.length > 0 && (
                  <Notice tone="warn">{dataPlanResult.warnings.join('；')}</Notice>
                )}

                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>表</th>
                      <th>匹配键</th>
                      <th>新增</th>
                      <th>修改</th>
                      <th>删除</th>
                      <th>一致</th>
                      <th>应用新增</th>
                      <th>应用修改</th>
                      <th>应用删除</th>
                      <th>逐行明细</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dataPlanResult.tables.map((tbl) => {
                      const choice = dataSyncActions[tbl.table] ?? { applyInserts: false, applyUpdates: false, applyDeletes: false };
                      const isActive = activeDataSummary?.table === tbl.table;
                      const expState = expandedDataTables[tbl.table];
                      const isExpanded = Boolean(expState?.open);
                      const rowSel = dataRowSelections[tbl.table];
                      const rowDirs = dataRowDirections[tbl.table] ?? {};
                      const pageRows = expState?.result?.rows ?? [];
                      const totalRows = expState?.result?.total ?? 0;
                      const curOffset = expState?.offset ?? 0;
                      const pageLimit = expState?.limit ?? DATA_ROWS_PAGE_SIZE;
                      const currentPage = Math.floor(curOffset / pageLimit) + 1;
                      const totalPages = Math.max(1, Math.ceil(totalRows / pageLimit));

                      return (
                        <Fragment key={tbl.table}>
                          <tr
                            className={isActive ? 'is-selected' : undefined}
                            onClick={() => setActiveDataTable(tbl.table)}
                          >
                            <td>
                              <strong>{tbl.table}</strong>
                              {tbl.targetTable && tbl.targetTable !== tbl.table && <small> → {tbl.targetTable}</small>}
                              {tbl.chunkedVerified && <Badge tone="info">分块校验</Badge>}
                            </td>
                            <td><code>{tbl.matchKeys.join(', ') || '—'}</code></td>
                            <td><Badge tone={tbl.insertCount > 0 ? 'good' : 'neutral'}>+{tbl.insertCount}</Badge></td>
                            <td><Badge tone={tbl.updateCount > 0 ? 'warn' : 'neutral'}>~{tbl.updateCount}</Badge></td>
                            <td><Badge tone={tbl.deleteCount > 0 ? 'error' : 'neutral'}>-{tbl.deleteCount}</Badge></td>
                            <td>{tbl.sameCount}</td>
                            <td onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                aria-label={`${tbl.table} 应用新增`}
                                checked={choice.applyInserts}
                                disabled={tbl.insertCount === 0}
                                onChange={(e) => {
                                  const on = e.currentTarget.checked;
                                  setDataSyncActions((prev) => ({ ...prev, [tbl.table]: { ...choice, applyInserts: on } }));
                                  setDataSyncConfirmed(false);
                                }}
                              />
                            </td>
                            <td onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                aria-label={`${tbl.table} 应用修改`}
                                checked={choice.applyUpdates}
                                disabled={tbl.updateCount === 0}
                                onChange={(e) => {
                                  const on = e.currentTarget.checked;
                                  setDataSyncActions((prev) => ({ ...prev, [tbl.table]: { ...choice, applyUpdates: on } }));
                                  setDataSyncConfirmed(false);
                                }}
                              />
                            </td>
                            <td onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                aria-label={`${tbl.table} 应用删除`}
                                checked={choice.applyDeletes}
                                disabled={tbl.deleteCount === 0}
                                onChange={(e) => {
                                  const on = e.currentTarget.checked;
                                  setDataSyncActions((prev) => ({ ...prev, [tbl.table]: { ...choice, applyDeletes: on } }));
                                  setDataSyncConfirmed(false);
                                }}
                              />
                            </td>
                            <td onClick={(e) => e.stopPropagation()}>
                              <button
                                type="button"
                                className="db-tb-btn"
                                aria-label={`展开逐行差异 ${tbl.table}`}
                                aria-expanded={isExpanded}
                                onClick={() => toggleExpandDataTable(tbl.table)}
                              >
                                {isExpanded ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                                {isExpanded ? '收起逐行差异' : '展开逐行差异'}
                              </button>
                            </td>
                          </tr>

                          {/* Expanded Paginated Row-Level Diff Panel */}
                          {isExpanded && (
                            <tr>
                              <td colSpan={10} style={{ padding: 0 }}>
                                <div
                                  className="db-row-diff-panel"
                                  role="region"
                                  aria-label={`${tbl.table} 逐行差异面板`}
                                  style={{
                                    display: 'grid',
                                    gap: 8,
                                    padding: 10,
                                    background: 'var(--field)',
                                    borderTop: '1px solid var(--divider)',
                                  }}
                                >
                                  {/* Filter, Search & Row Selection Controls */}
                                  <div
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      flexWrap: 'wrap',
                                      gap: 8,
                                    }}
                                  >
                                    <div className="db-toolbar-group" style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap' }}>
                                      {(['all', 'insert', 'update', 'delete'] as const).map((act) => (
                                        <button
                                          key={act}
                                          type="button"
                                          className={`db-seg-btn${(expState?.actionFilter ?? 'all') === act ? ' is-active' : ''}`}
                                          aria-label={`${tbl.table} 筛选${act === 'all' ? '全部' : act === 'insert' ? '新增' : act === 'update' ? '修改' : '删除'}`}
                                          onClick={() => void fetchDataDiffRows(tbl.table, {
                                            actionFilter: act,
                                            search: expState?.search ?? '',
                                            offset: 0,
                                          })}
                                        >
                                          {act === 'all' ? '全部' : act === 'insert' ? '新增' : act === 'update' ? '修改' : '删除'}
                                        </button>
                                      ))}
                                      <form
                                        style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                                        onSubmit={(e) => {
                                          e.preventDefault();
                                          void fetchDataDiffRows(tbl.table, {
                                            actionFilter: expState?.actionFilter ?? 'all',
                                            search: expState?.search ?? '',
                                            offset: 0,
                                          });
                                        }}
                                      >
                                        <input
                                          className="db-cell-mini-input"
                                          aria-label={`${tbl.table} 搜索差异行`}
                                          placeholder="搜索键值或字段…"
                                          value={expState?.search ?? ''}
                                          onChange={(e) => {
                                            const val = e.currentTarget.value;
                                            setExpandedDataTables((prev) => ({
                                              ...prev,
                                              [tbl.table]: { ...prev[tbl.table], search: val },
                                            }));
                                          }}
                                        />
                                        <button type="submit" className="db-tb-btn" aria-label={`${tbl.table} 执行搜索`}>
                                          <Search size={12} aria-hidden="true" />搜索
                                        </button>
                                      </form>
                                    </div>

                                    <div className="db-toolbar-group" style={{ display: 'inline-flex', gap: 4, flexWrap: 'wrap', alignItems: 'center' }}>
                                      <button
                                        type="button"
                                        className={`db-seg-btn${(rowSel?.mode ?? 'exclude') === 'exclude' ? ' is-active' : ''}`}
                                        onClick={() => switchDataRowSelectionMode(tbl.table, 'exclude', pageRows)}
                                      >
                                        按动作排除
                                      </button>
                                      <button
                                        type="button"
                                        className={`db-seg-btn${rowSel?.mode === 'whitelist' ? ' is-active' : ''}`}
                                        onClick={() => switchDataRowSelectionMode(tbl.table, 'whitelist', pageRows)}
                                      >
                                        仅选白名单
                                      </button>
                                      <button
                                        type="button"
                                        className="db-tb-btn"
                                        disabled={pageRows.length === 0}
                                        onClick={() => selectAllPageRows(tbl.table, pageRows)}
                                      >
                                        本页全选
                                      </button>
                                      <button
                                        type="button"
                                        className="db-tb-btn"
                                        disabled={pageRows.length === 0}
                                        onClick={() => invertPageRows(tbl.table, pageRows)}
                                      >
                                        本页反选
                                      </button>
                                      {rowSel?.mode === 'whitelist' && (
                                        <Badge tone={rowSel.selectedRowIds.length > 0 ? 'info' : 'warn'}>
                                          已选行 {rowSel.selectedRowIds.length}
                                        </Badge>
                                      )}
                                      {rowSel?.mode !== 'whitelist' && rowSel && rowSel.excludedRowIds.length > 0 && (
                                        <Badge tone="warn">已排除 {rowSel.excludedRowIds.length}</Badge>
                                      )}
                                      {Object.keys(rowDirs).length > 0 && (
                                        <Badge tone="info">行方向覆盖 {Object.keys(rowDirs).length}</Badge>
                                      )}
                                    </div>
                                  </div>

                                  {expState?.error && <Notice tone="error">{expState.error}</Notice>}
                                  {rowSel?.hint && <Notice tone="warn">{rowSel.hint}</Notice>}

                                  {expState?.loading ? (
                                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, padding: 8 }}>
                                      <Spinner /><span>正在加载逐行差异…</span>
                                    </div>
                                  ) : pageRows.length === 0 ? (
                                    <p className="db-muted-chip">当前筛选条件下无差异行。</p>
                                  ) : (
                                    <div className="db-p3-sample-wrap">
                                      <table className="db-mini-table">
                                        <thead>
                                          <tr>
                                            <th style={{ width: 32 }}>选</th>
                                            <th>动作</th>
                                            {dataDirection === 'bidirectional' && <th>同步方向</th>}
                                            <th>匹配键值</th>
                                            <th>变更列</th>
                                            <th>行摘要（点击展开字段级对比）</th>
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {pageRows.map((row, rIdx) => {
                                            const rid = stableRowId(row, rIdx);
                                            const checked = isDataRowChecked(tbl.table, row, rid);
                                            const rowDir = rowDirs[rid] ?? row.direction ?? (dataDirection === 'target_to_source' ? 'target_to_source' : 'source_to_target');
                                            const isRowOpen = expState?.activeRowId === rid;
                                            const fieldCols = isRowOpen ? collectRowFieldColumns(row, expState?.result?.columns) : [];
                                            const changedSet = new Set(row.changedColumns ?? []);
                                            const colSpanCount = dataDirection === 'bidirectional' ? 6 : 5;

                                            return (
                                              <Fragment key={rid}>
                                                <tr
                                                  className={isRowOpen ? 'is-selected' : undefined}
                                                  style={{ cursor: 'pointer' }}
                                                  onClick={() =>
                                                    setExpandedDataTables((prev) => ({
                                                      ...prev,
                                                      [tbl.table]: {
                                                        ...prev[tbl.table],
                                                        activeRowId: isRowOpen ? undefined : rid,
                                                      },
                                                    }))
                                                  }
                                                >
                                                  <td onClick={(e) => e.stopPropagation()}>
                                                    <input
                                                      type="checkbox"
                                                      aria-label={`选择差异行 ${rid}`}
                                                      checked={checked}
                                                      onChange={(e) => setSingleDataRowChecked(tbl.table, row, rid, e.currentTarget.checked, pageRows)}
                                                    />
                                                  </td>
                                                  <td>
                                                    <Badge tone={row.action === 'insert' ? 'good' : row.action === 'delete' ? 'error' : 'warn'}>
                                                      {row.action === 'insert' ? '新增' : row.action === 'delete' ? '删除' : '修改'}
                                                    </Badge>
                                                  </td>
                                                  {dataDirection === 'bidirectional' && (
                                                    <td onClick={(e) => e.stopPropagation()}>
                                                      <button
                                                        type="button"
                                                        className="db-tb-btn"
                                                        aria-label={`切换行方向 ${rid}`}
                                                        onClick={() => {
                                                          const nextDir = rowDir === 'source_to_target' ? 'target_to_source' : 'source_to_target';
                                                          setDataRowDirections((prev) => ({
                                                            ...prev,
                                                            [tbl.table]: { ...(prev[tbl.table] ?? {}), [rid]: nextDir },
                                                          }));
                                                          setDataSyncConfirmed(false);
                                                        }}
                                                      >
                                                        <ArrowRightLeft size={11} aria-hidden="true" />
                                                        {rowDir === 'source_to_target' ? '→ 目标库' : '← 源库'}
                                                      </button>
                                                    </td>
                                                  )}
                                                  <td><code>{formatRowValue(row.key)}</code></td>
                                                  <td>
                                                    {row.changedColumns && row.changedColumns.length > 0
                                                      ? row.changedColumns.map((col) => <Badge key={col} tone="warn">{col}</Badge>)
                                                      : '—'}
                                                  </td>
                                                  <td>
                                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                                                      {isRowOpen ? <ChevronUp size={12} aria-hidden="true" /> : <ChevronDown size={12} aria-hidden="true" />}
                                                      <code className="db-sql-preview">
                                                        {formatRowValue(row.sourceRow ?? row.targetRow ?? row.key)}
                                                      </code>
                                                    </span>
                                                  </td>
                                                </tr>

                                                {/* Side-by-Side Field-Level Red/Green Diff */}
                                                {isRowOpen && (
                                                  <tr>
                                                    <td colSpan={colSpanCount} style={{ padding: 6 }}>
                                                      <div
                                                        className="db-row-field-diff"
                                                        role="region"
                                                        aria-label={`字段级差异对比 ${rid}`}
                                                        style={{
                                                          display: 'grid',
                                                          gap: 6,
                                                          padding: 8,
                                                          border: '1px solid var(--divider)',
                                                          borderRadius: 6,
                                                          background: 'var(--surface)',
                                                        }}
                                                      >
                                                        <div className="db-p3-card-head">
                                                          <small style={{ fontWeight: 600 }}>
                                                            字段级对比 · 行 {rid}（生效侧：{rowDir === 'source_to_target' ? '→ 目标库' : '← 源库'}）
                                                          </small>
                                                        </div>
                                                        <table className="db-mini-table">
                                                          <thead>
                                                            <tr>
                                                              <th>字段名</th>
                                                              <th>源值 (Source)</th>
                                                              <th>目标值 (Target)</th>
                                                            </tr>
                                                          </thead>
                                                          <tbody>
                                                            {fieldCols.map((col) => {
                                                              const hasSrc = Boolean(row.sourceRow && Object.hasOwn(row.sourceRow, col));
                                                              const hasTgt = Boolean(row.targetRow && Object.hasOwn(row.targetRow, col));
                                                              const srcText = hasSrc ? formatRowValue(row.sourceRow?.[col]) : '—';
                                                              const tgtText = hasTgt ? formatRowValue(row.targetRow?.[col]) : '—';
                                                              const isTargetToSourceInsert =
                                                                row.action === 'insert' &&
                                                                (row.direction === 'target_to_source' || (!row.direction && rowDir === 'target_to_source') || (!hasSrc && hasTgt));
                                                              const isTargetToSourceDelete =
                                                                row.action === 'delete' &&
                                                                (row.direction === 'target_to_source' || (!row.direction && rowDir === 'target_to_source') || (!hasTgt && hasSrc));
                                                              const isChanged = row.action === 'insert'
                                                                ? (isTargetToSourceInsert ? hasTgt : hasSrc)
                                                                : row.action === 'delete'
                                                                  ? (isTargetToSourceDelete ? hasSrc : hasTgt)
                                                                  : changedSet.size > 0
                                                                    ? changedSet.has(col)
                                                                    : srcText !== tgtText;

                                                              let srcCls = 'db-diff-line-eq';
                                                              let tgtCls = 'db-diff-line-eq';
                                                              if (isChanged) {
                                                                if (row.action === 'insert') {
                                                                  if (isTargetToSourceInsert) {
                                                                    srcCls = 'db-diff-line-empty';
                                                                    tgtCls = 'db-diff-line-add is-changed-target';
                                                                  } else {
                                                                    srcCls = 'db-diff-line-add is-changed-target';
                                                                    tgtCls = 'db-diff-line-empty';
                                                                  }
                                                                } else if (row.action === 'delete') {
                                                                  if (isTargetToSourceDelete) {
                                                                    srcCls = 'db-diff-line-del is-changed-source';
                                                                    tgtCls = 'db-diff-line-empty';
                                                                  } else {
                                                                    srcCls = 'db-diff-line-empty';
                                                                    tgtCls = 'db-diff-line-del is-changed-source';
                                                                  }
                                                                } else if (rowDir === 'source_to_target') {
                                                                  srcCls = 'db-diff-line-add is-changed-target';
                                                                  tgtCls = 'db-diff-line-del is-changed-source';
                                                                } else {
                                                                  srcCls = 'db-diff-line-del is-changed-source';
                                                                  tgtCls = 'db-diff-line-add is-changed-target';
                                                                }
                                                              }

                                                              return (
                                                                <tr key={col}>
                                                                  <td>
                                                                    <code>{col}</code>
                                                                    {isChanged && <Badge tone="warn">变更</Badge>}
                                                                  </td>
                                                                  <td className={srcCls} style={{ display: 'table-cell' }}><code>{srcText}</code></td>
                                                                  <td className={tgtCls} style={{ display: 'table-cell' }}><code>{tgtText}</code></td>
                                                                </tr>
                                                              );
                                                            })}
                                                          </tbody>
                                                        </table>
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
                                  )}

                                  {/* Pagination Footer */}
                                  <div
                                    style={{
                                      display: 'flex',
                                      alignItems: 'center',
                                      justifyContent: 'space-between',
                                      flexWrap: 'wrap',
                                      gap: 8,
                                    }}
                                  >
                                    <span className="db-muted-chip">
                                      第 {currentPage}/{totalPages} 页 · 共 {totalRows} 条差异行（每页 {pageLimit} 条）
                                    </span>
                                    <div className="db-toolbar-group">
                                      <button
                                        type="button"
                                        className="db-tb-btn"
                                        disabled={Boolean(expState?.loading) || curOffset <= 0}
                                        onClick={() => void fetchDataDiffRows(tbl.table, {
                                          actionFilter: expState?.actionFilter ?? 'all',
                                          search: expState?.search ?? '',
                                          offset: Math.max(0, curOffset - pageLimit),
                                        })}
                                      >
                                        <ChevronLeft size={12} aria-hidden="true" />上一页
                                      </button>
                                      <button
                                        type="button"
                                        className="db-tb-btn"
                                        disabled={Boolean(expState?.loading) || curOffset + pageLimit >= totalRows}
                                        onClick={() => void fetchDataDiffRows(tbl.table, {
                                          actionFilter: expState?.actionFilter ?? 'all',
                                          search: expState?.search ?? '',
                                          offset: curOffset + pageLimit,
                                        })}
                                      >
                                        下一页<ChevronRight size={12} aria-hidden="true" />
                                      </button>
                                    </div>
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

                {/* Sample Rows Comparison */}
                {activeDataSummary && (
                  <div className="db-p3-subblock">
                    <div className="db-p3-card-head">
                      <strong>样本行对比 · {activeDataSummary.table}（展示 {filteredSamples.length} 条）</strong>
                      <div className="db-toolbar-group">
                        {(['all', 'insert', 'update', 'delete'] as const).map((act) => (
                          <button
                            key={act}
                            type="button"
                            className={`db-seg-btn${sampleActionFilter === act ? ' is-active' : ''}`}
                            onClick={() => setSampleActionFilter(act)}
                          >
                            {act === 'all' ? '全部' : act === 'insert' ? '新增' : act === 'update' ? '修改' : '删除'}
                          </button>
                        ))}
                      </div>
                    </div>
                    {filteredSamples.length === 0 ? (
                      <p className="db-muted-chip">当前筛选下无样本行。</p>
                    ) : (
                      <div className="db-p3-sample-wrap">
                        <table className="db-mini-table">
                          <thead>
                            <tr><th>动作</th><th>匹配键值</th><th>变更列</th><th>源端行数据</th><th>目标端行数据</th></tr>
                          </thead>
                          <tbody>
                            {filteredSamples.map((sample, idx) => (
                              <tr key={idx}>
                                <td>
                                  <Badge tone={sample.action === 'insert' ? 'good' : sample.action === 'delete' ? 'error' : 'warn'}>
                                    {sample.action === 'insert' ? '新增' : sample.action === 'delete' ? '删除' : '修改'}
                                  </Badge>
                                </td>
                                <td><code>{formatRowValue(sample.key)}</code></td>
                                <td>
                                  {sample.changedColumns && sample.changedColumns.length > 0
                                    ? sample.changedColumns.map((col) => <Badge key={col} tone="warn">{col}</Badge>)
                                    : '—'}
                                </td>
                                <td><code className="db-sql-preview">{sample.sourceRow ? formatRowValue(sample.sourceRow) : '—'}</code></td>
                                <td><code className="db-sql-preview">{sample.targetRow ? formatRowValue(sample.targetRow) : '—'}</code></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {hasSelectedDataDeletes && (
                  <Notice tone="error">已勾选包含「应用删除 (DELETE)」的同步项，执行将删除多余记录，请谨慎核对！</Notice>
                )}
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataSyncConfirmed}
                    onChange={(e) => setDataSyncConfirmed(e.currentTarget.checked)}
                  />
                  <span>我已核对以上各表差异统计与样本行，确认{toSqlFile ? '导出增量 SQL 文件' : '执行数据同步'}</span>
                </label>
              </section>
            )}
          </>
        )}

        {/* SQL Script Export Mode */}
        <section className="db-p3-card">
          <div className="db-p3-sql-export-row">
            <label className="rd-check">
              <input
                type="checkbox"
                checked={toSqlFile}
                onChange={(e) => {
                  setToSqlFile(e.currentTarget.checked);
                  setValidation(undefined);
                }}
              />
              <span>导出为 .sql 脚本文件（不直接写入目标数据库）</span>
            </label>
            {toSqlFile && (
              <div className="db-toolbar-group">
                <button type="button" className="db-tb-btn" onClick={() => void pickOutputSqlFile()}>
                  <Download size={13} aria-hidden="true" />选择保存路径 (.sql)
                </button>
                <span className="db-muted-chip">{outputFileName || '尚未选择导出路径'}</span>
              </div>
            )}
          </div>
        </section>

        {validation && (
          <Notice tone={validation.ok ? (validation.destructive ? 'warn' : 'good') : 'error'}>
            <div>
              <strong>{validation.summary}</strong>
              {validation.warnings && validation.warnings.length > 0 && <p>{validation.warnings.join('；')}</p>}
            </div>
          </Notice>
        )}
        {notice && <Notice tone="good">{notice}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </div>
  );
}
