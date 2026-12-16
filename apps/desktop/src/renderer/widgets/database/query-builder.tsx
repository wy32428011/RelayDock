import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  ChevronRight,
  Code2,
  Copy,
  Database,
  GitBranch,
  KeyRound,
  Layers,
  LayoutGrid,
  Link2,
  Play,
  Plus,
  Search,
  Table2,
  Trash2,
  Upload,
  Wand2,
} from 'lucide-react';
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  Handle,
  MarkerType,
  Position,
  ReactFlow,
  getSmoothStepPath,
  type Connection,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
  type OnNodesChange,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import dagre from '@dagrejs/dagre';
import type { DbCompletionIndex, DbEngine } from '@relaydock/protocol';
import { Badge } from '../../ui';
import { quoteIdent, quoteSqlLiteral } from './utils';

export type QbJoinType = 'INNER' | 'LEFT' | 'RIGHT' | 'FULL' | 'CROSS';
export type QbAggFn = '' | 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
export type QbWhereOp =
  | '='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'LIKE'
  | 'NOT LIKE'
  | 'IN'
  | 'NOT IN'
  | 'IS NULL'
  | 'IS NOT NULL';
export type QbSetOp = 'UNION' | 'UNION ALL' | 'INTERSECT' | 'EXCEPT';

export interface QbColumnMeta {
  name: string;
  type?: string;
  primaryKey?: boolean;
}

export interface QbAvailableTableMeta {
  schema?: string;
  name: string;
  kind?: 'table' | 'view' | 'materialized_view';
  columns: QbColumnMeta[];
}

export interface QbTableEntry {
  uid: string;
  tableName: string;
  schema?: string;
  alias: string;
  isSubquery?: boolean;
  subquerySql?: string;
  isCte?: boolean;
  customColumns?: QbColumnMeta[];
  x?: number;
  y?: number;
  /** Legacy inline join fields (backward compatible with callers not passing joins[]) */
  joinType?: QbJoinType;
  joinLeftRef?: string;
  joinRightCol?: string;
}

export interface QbJoinEdge {
  uid: string;
  sourceTableUid?: string;
  targetTableUid?: string;
  sourceAlias: string;
  sourceCol: string;
  targetAlias: string;
  targetCol: string;
  joinType: QbJoinType;
  customOn?: string;
  autoCreated?: boolean;
}

export interface QbSelectField {
  uid: string;
  tableAlias: string;
  column: string;
  agg: QbAggFn;
  alias: string;
  rawExpr?: string;
}

export interface QbWhereItem {
  uid: string;
  logic: 'AND' | 'OR';
  columnRef: string;
  op: QbWhereOp;
  value: string;
}

export interface QbOrderItem {
  uid: string;
  columnRef: string;
  direction: 'ASC' | 'DESC';
}

export interface QbUnionBranch {
  uid: string;
  operator: QbSetOp;
  sql: string;
}

export interface QbCteEntry {
  uid: string;
  name: string;
  recursive?: boolean;
  columns?: string[];
  sql: string;
}

export interface QbBuilderState {
  ctes: QbCteEntry[];
  tables: QbTableEntry[];
  joins: QbJoinEdge[];
  selects: QbSelectField[];
  distinct: boolean;
  wheres: QbWhereItem[];
  groupBy: string[];
  having: string;
  orders: QbOrderItem[];
  limit: string;
  unions: QbUnionBranch[];
}

export interface QbParseResult {
  ok: boolean;
  state: QbBuilderState;
  warnings: string[];
  error?: string;
}

const QB_DND_MIME = 'application/x-relaydock-qb-table';
const QB_WHERE_OPS: QbWhereOp[] = [
  '=',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'LIKE',
  'NOT LIKE',
  'IN',
  'NOT IN',
  'IS NULL',
  'IS NOT NULL',
];
const QB_JOIN_TYPES: QbJoinType[] = ['INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS'];
const QB_SET_OPS: QbSetOp[] = ['UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT'];
const QB_NODE_WIDTH = 236;

let qbUid = 1;
function nextUid(prefix: string): string {
  return `${prefix}-${qbUid++}`;
}

function emptyBuilderState(): QbBuilderState {
  return {
    ctes: [],
    tables: [],
    joins: [],
    selects: [],
    distinct: false,
    wheres: [],
    groupBy: [],
    having: '',
    orders: [],
    limit: '100',
    unions: [],
  };
}

function quoteColumnRef(ref: string, engine: DbEngine): string {
  const parts = splitQualifiedIdent(ref);
  if (parts.length >= 2) {
    const head = parts.slice(0, -1).map((p) => quoteIdent(p, engine)).join('.');
    const tail = parts[parts.length - 1];
    return `${head}.${tail === '*' ? '*' : quoteIdent(tail, engine)}`;
  }
  const single = parts[0] ?? ref.trim();
  return single === '*' ? '*' : quoteIdent(single, engine);
}

function formatTableSource(tbl: QbTableEntry, engine: DbEngine): string {
  if (tbl.isSubquery) {
    const inner = (tbl.subquerySql ?? '').trim().replace(/;+\s*$/, '') || 'SELECT 1 AS id';
    return `(${inner})`;
  }
  if (tbl.schema && !tbl.isCte) {
    return `${quoteIdent(tbl.schema, engine)}.${quoteIdent(tbl.tableName, engine)}`;
  }
  return quoteIdent(tbl.tableName, engine);
}

function formatWhereValue(op: QbWhereOp, rawValue: string): string {
  const valTrim = rawValue.trim();
  if (/^:[A-Za-z_]\w*$/.test(valTrim) || /^\{\{[A-Za-z_]\w*\}\}$/.test(valTrim)) {
    return valTrim;
  }
  if (op !== 'LIKE' && op !== 'NOT LIKE' && /^-?\d+(?:\.\d+)?$/.test(valTrim)) {
    return valTrim;
  }
  return quoteSqlLiteral(rawValue);
}

export function generateBuilderSql(params: {
  engine: DbEngine;
  tables: QbTableEntry[];
  selects: QbSelectField[];
  distinct: boolean;
  wheres: QbWhereItem[];
  groupBy: string[];
  having: string;
  orders: QbOrderItem[];
  limit: string;
  joins?: QbJoinEdge[];
  unions?: QbUnionBranch[];
  ctes?: QbCteEntry[];
}): string {
  const {
    engine,
    tables,
    selects,
    distinct,
    wheres,
    groupBy,
    having,
    orders,
    limit,
    joins,
    unions,
    ctes,
  } = params;
  if (tables.length === 0) return '-- 请先从上方添加或从左侧拖入至少一张数据表';

  const limitNum = limit.trim() ? Number.parseInt(limit.trim(), 10) : Number.NaN;
  const hasLimit = Number.isFinite(limitNum) && limitNum > 0;

  const lines: string[] = [];

  // 1. Optional WITH / CTEs
  const validCtes = (ctes ?? []).filter((c) => c.name.trim() && c.sql.trim());
  if (validCtes.length > 0) {
    const hasRecursive = validCtes.some((c) => c.recursive);
    const cteBlocks = validCtes.map((c) => {
      const colsPart =
        c.columns && c.columns.filter((x) => x.trim()).length > 0
          ? ` (${c.columns.filter((x) => x.trim()).map((x) => quoteIdent(x.trim(), engine)).join(', ')})`
          : '';
      const body = c.sql.trim().replace(/;+\s*$/, '');
      const indented = body
        .split('\n')
        .map((ln) => `  ${ln}`)
        .join('\n');
      return `${quoteIdent(c.name.trim(), engine)}${colsPart} AS (\n${indented}\n)`;
    });
    lines.push(`${hasRecursive ? 'WITH RECURSIVE' : 'WITH'} ${cteBlocks.join(',\n')}`);
  }

  // 2. SELECT
  const selectCols =
    selects.length > 0
      ? selects.map((f) => {
          let expr: string;
          if (f.rawExpr?.trim()) {
            expr = f.agg ? `${f.agg}(${f.rawExpr.trim()})` : f.rawExpr.trim();
          } else {
            const ref =
              f.column === '*'
                ? f.tableAlias
                  ? `${quoteIdent(f.tableAlias, engine)}.*`
                  : '*'
                : f.tableAlias
                  ? `${quoteIdent(f.tableAlias, engine)}.${quoteIdent(f.column, engine)}`
                  : quoteIdent(f.column, engine);
            expr = f.agg ? `${f.agg}(${ref})` : ref;
          }
          return f.alias.trim() ? `${expr} AS ${quoteIdent(f.alias.trim(), engine)}` : expr;
        })
      : [`${quoteIdent(tables[0].alias, engine)}.*`];

  const distinctKw = distinct ? 'DISTINCT ' : '';
  const mssqlTop = engine === 'mssql' && hasLimit ? `TOP (${limitNum}) ` : '';
  lines.push(`SELECT ${distinctKw}${mssqlTop}${selectCols.join(', ')}`);

  // 3. FROM & JOINs
  const first = tables[0];
  lines.push(`FROM ${formatTableSource(first, engine)} AS ${quoteIdent(first.alias, engine)}`);

  const emittedAliases = new Set<string>([first.alias]);
  for (let i = 1; i < tables.length; i++) {
    const tbl = tables[i];
    const tblSrc = formatTableSource(tbl, engine);
    const matchedEdges = joins
      ? joins.filter(
          (e) =>
            (e.targetAlias === tbl.alias && emittedAliases.has(e.sourceAlias)) ||
            (e.sourceAlias === tbl.alias && emittedAliases.has(e.targetAlias)),
        )
      : [];

    if (matchedEdges.length > 0) {
      const jt = matchedEdges[0].joinType ?? 'INNER';
      if (jt === 'CROSS') {
        lines.push(`CROSS JOIN ${tblSrc} AS ${quoteIdent(tbl.alias, engine)}`);
      } else {
        const conds = matchedEdges.map((edge) => {
          if (edge.customOn?.trim()) return edge.customOn.trim();
          const leftExpr = quoteColumnRef(`${edge.sourceAlias}.${edge.sourceCol}`, engine);
          const rightExpr = quoteColumnRef(`${edge.targetAlias}.${edge.targetCol}`, engine);
          return `${leftExpr} = ${rightExpr}`;
        });
        lines.push(`${jt} JOIN ${tblSrc} AS ${quoteIdent(tbl.alias, engine)} ON ${conds.join(' AND ')}`);
      }
    } else if (joins === undefined || tbl.joinLeftRef || tbl.joinRightCol || tbl.joinType) {
      const jt = tbl.joinType ?? (joins !== undefined ? 'CROSS' : 'INNER');
      if (jt === 'CROSS') {
        lines.push(`CROSS JOIN ${tblSrc} AS ${quoteIdent(tbl.alias, engine)}`);
      } else {
        const leftExpr = tbl.joinLeftRef
          ? quoteColumnRef(tbl.joinLeftRef, engine)
          : `${quoteIdent(tables[0].alias, engine)}.${quoteIdent('id', engine)}`;
        const rightExpr = `${quoteIdent(tbl.alias, engine)}.${quoteIdent(tbl.joinRightCol || 'id', engine)}`;
        lines.push(`${jt} JOIN ${tblSrc} AS ${quoteIdent(tbl.alias, engine)} ON ${leftExpr} = ${rightExpr}`);
      }
    } else {
      lines.push(`CROSS JOIN ${tblSrc} AS ${quoteIdent(tbl.alias, engine)}`);
    }
    emittedAliases.add(tbl.alias);
  }

  // 4. WHERE
  const validWheres = wheres.filter((w) => w.columnRef.trim());
  if (validWheres.length > 0) {
    const clauses = validWheres.map((w, idx) => {
      const colSql = quoteColumnRef(w.columnRef, engine);
      let cond: string;
      if (w.op === 'IS NULL' || w.op === 'IS NOT NULL') {
        cond = `${colSql} ${w.op}`;
      } else if (w.op === 'IN' || w.op === 'NOT IN') {
        const items = w.value
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((item) => formatWhereValue('=', item));
        cond = `${colSql} ${w.op} (${items.length > 0 ? items.join(', ') : "''"})`;
      } else {
        cond = `${colSql} ${w.op} ${formatWhereValue(w.op, w.value)}`;
      }
      return idx === 0 ? cond : `${w.logic} ${cond}`;
    });
    lines.push(`WHERE ${clauses.join(' ')}`);
  }

  // 5. GROUP BY / HAVING
  if (groupBy.length > 0) {
    lines.push(`GROUP BY ${groupBy.map((g) => quoteColumnRef(g, engine)).join(', ')}`);
  }

  if (having.trim()) {
    lines.push(`HAVING ${having.trim()}`);
  }

  // 6. UNION / INTERSECT / EXCEPT
  const validUnions = (unions ?? []).filter((u) => u.sql.trim());
  for (const branch of validUnions) {
    const branchSql = branch.sql.trim().replace(/;+\s*$/, '');
    lines.push(branch.operator);
    lines.push(branchSql);
  }

  // 7. ORDER BY / LIMIT
  const validOrders = orders.filter((o) => o.columnRef.trim());
  if (validOrders.length > 0) {
    lines.push(
      `ORDER BY ${validOrders.map((o) => `${quoteColumnRef(o.columnRef, engine)} ${o.direction}`).join(', ')}`,
    );
  }

  if (hasLimit && engine !== 'mssql') {
    if (engine === 'oracle' || engine === 'oceanbase_oracle') {
      lines.push(`FETCH FIRST ${limitNum} ROWS ONLY`);
    } else {
      lines.push(`LIMIT ${limitNum}`);
    }
  }

  return `${lines.join('\n')};`;
}

/* ============================================================================
 * Bidirectional SQL -> Visual Query Builder Parser
 * ============================================================================ */

function isIdentChar(ch: string | undefined): boolean {
  return !!ch && /[A-Za-z0-9_$]/.test(ch);
}

function stripSqlComments(sql: string): string {
  let out = '';
  let i = 0;
  let quote: "'" | '"' | '`' | '[' | null = null;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (quote) {
      out += ch;
      if (quote === "'" && ch === "'" && next === "'") {
        out += next;
        i += 2;
        continue;
      }
      if (quote === "'" && ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (quote === '"' && ch === '"' && next === '"') {
        out += next;
        i += 2;
        continue;
      }
      if (quote === '`' && ch === '`' && next === '`') {
        out += next;
        i += 2;
        continue;
      }
      if (quote === '[' && ch === ']' && next === ']') {
        out += next;
        i += 2;
        continue;
      }
      if ((quote === '[' && ch === ']') || (quote !== '[' && ch === quote)) {
        quote = null;
      }
      i++;
      continue;
    }

    if (ch === '-' && next === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n') i++;
      out += ' ';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < sql.length && !(sql[i] === '*' && sql[i + 1] === '/')) i++;
      i += 2;
      out += ' ';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      quote = ch;
    }
    out += ch;
    i++;
  }
  return out;
}

function advancePastQuote(sql: string, start: number): number {
  const opener = sql[start];
  const closer = opener === '[' ? ']' : opener;
  let i = start + 1;
  while (i < sql.length) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (opener === "'" && ch === '\\' && next !== undefined) {
      i += 2;
      continue;
    }
    if (ch === closer) {
      if (next === closer) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return sql.length;
}

function findMatchingParen(sql: string, openIdx: number): number {
  let depth = 0;
  let i = openIdx;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      i = advancePastQuote(sql, i);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
    i++;
  }
  return -1;
}

function splitTopLevelChar(input: string, sep: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let depth = 0;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      i = advancePastQuote(input, i);
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    else if (depth === 0 && ch === sep) {
      parts.push(input.slice(start, i));
      start = i + 1;
    }
    i++;
  }
  parts.push(input.slice(start));
  return parts;
}

function unquoteIdentPart(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2) {
    if (t.startsWith('"') && t.endsWith('"')) return t.slice(1, -1).replace(/""/g, '"');
    if (t.startsWith('`') && t.endsWith('`')) return t.slice(1, -1).replace(/``/g, '`');
    if (t.startsWith('[') && t.endsWith(']')) return t.slice(1, -1).replace(/]]/g, ']');
  }
  return t;
}

function splitQualifiedIdent(raw: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  const trimmed = raw.trim();
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === '"' || ch === '`' || ch === '[') {
      i = advancePastQuote(trimmed, i);
      continue;
    }
    if (ch === '.') {
      const seg = unquoteIdentPart(trimmed.slice(start, i));
      if (seg) parts.push(seg);
      start = i + 1;
    }
    i++;
  }
  const last = unquoteIdentPart(trimmed.slice(start));
  if (last) parts.push(last);
  return parts;
}

function unquoteSqlLiteral(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

interface TopLevelMatch {
  index: number;
  end: number;
  text: string;
  groups: string[];
}

function scanTopLevelRegex(sql: string, regex: RegExp, startFrom = 0): TopLevelMatch[] {
  const matches: TopLevelMatch[] = [];
  const stickyFlags = regex.flags.includes('y') ? regex.flags : `${regex.flags}y`;
  const sticky = new RegExp(regex.source, stickyFlags);
  let depth = 0;
  let i = startFrom;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      i = advancePastQuote(sql, i);
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0 && !isIdentChar(sql[i - 1])) {
      sticky.lastIndex = i;
      const m = sticky.exec(sql);
      if (m && !isIdentChar(sql[i + m[0].length])) {
        matches.push({
          index: i,
          end: i + m[0].length,
          text: m[0],
          groups: m.slice(1),
        });
        i += Math.max(1, m[0].length);
        continue;
      }
    }
    i++;
  }
  return matches;
}

function readIdentAt(sql: string, start: number): { value: string; nextIndex: number } | null {
  let i = start;
  while (i < sql.length && /\s/.test(sql[i])) i++;
  if (i >= sql.length) return null;
  const ch = sql[i];
  if (ch === '"' || ch === '`' || ch === '[') {
    const end = advancePastQuote(sql, i);
    return { value: unquoteIdentPart(sql.slice(i, end)), nextIndex: end };
  }
  let end = i;
  while (end < sql.length && isIdentChar(sql[end])) end++;
  if (end === i) return null;
  return { value: sql.slice(i, end), nextIndex: end };
}

function readQualifiedNameAt(sql: string, start: number): { parts: string[]; nextIndex: number } | null {
  const first = readIdentAt(sql, start);
  if (!first) return null;
  const parts = [first.value];
  let idx = first.nextIndex;
  while (idx < sql.length) {
    let ws = idx;
    while (ws < sql.length && /\s/.test(sql[ws])) ws++;
    if (sql[ws] !== '.') break;
    const next = readIdentAt(sql, ws + 1);
    if (!next) break;
    parts.push(next.value);
    idx = next.nextIndex;
  }
  return { parts, nextIndex: idx };
}

function inferSelectColumnsFromSql(sql: string): QbColumnMeta[] {
  const cleaned = stripSqlComments(sql).trim();
  const selMatch = /^SELECT\s+(?:DISTINCT\s+)?(?:TOP\s*(?:\(\s*\d+\s*\)|\d+)\s+)?/i.exec(cleaned);
  if (!selMatch) return [{ name: 'id', type: 'unknown' }];
  const afterSel = selMatch[0].length;
  const fromMatches = scanTopLevelRegex(cleaned, /FROM/i, afterSel);
  const selectBody = fromMatches.length > 0 ? cleaned.slice(afterSel, fromMatches[0].index) : cleaned.slice(afterSel);
  const items = splitTopLevelChar(selectBody, ',')
    .map((s) => s.trim())
    .filter(Boolean);
  const cols: QbColumnMeta[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (item === '*' || item.endsWith('.*')) continue;
    const asMatch = /\bAS\s+("[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s*$/i.exec(item);
    let colName = '';
    if (asMatch) {
      colName = unquoteIdentPart(asMatch[1]);
    } else {
      // Bare trailing alias like "t1.amount amt" or plain column "t1.id"
      const parts = splitQualifiedIdent(item);
      if (parts.length > 0 && !/[()\s]/.test(item)) {
        colName = parts[parts.length - 1];
      } else {
        const tailMatch = /\s+("[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)\s*$/.exec(item);
        if (tailMatch) colName = unquoteIdentPart(tailMatch[1]);
      }
    }
    if (colName && colName !== '*' && !seen.has(colName)) {
      seen.add(colName);
      cols.push({ name: colName, type: 'derived' });
    }
  }
  return cols.length > 0 ? cols : [{ name: 'id', type: 'derived' }];
}

function extractLeadingCtes(sql: string): { ctes: QbCteEntry[]; rest: string } {
  const trimmed = sql.trim();
  const withMatch = /^WITH\b/i.exec(trimmed);
  if (!withMatch) return { ctes: [], rest: trimmed };

  let i = withMatch[0].length;
  while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
  let isRecursive = false;
  const recMatch = /^RECURSIVE\b/i.exec(trimmed.slice(i));
  if (recMatch) {
    isRecursive = true;
    i += recMatch[0].length;
  }

  const ctes: QbCteEntry[] = [];
  while (i < trimmed.length) {
    const nameTok = readIdentAt(trimmed, i);
    if (!nameTok) break;
    i = nameTok.nextIndex;
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;

    let explicitCols: string[] | undefined;
    if (trimmed[i] === '(') {
      const closeCols = findMatchingParen(trimmed, i);
      if (closeCols === -1) break;
      explicitCols = splitTopLevelChar(trimmed.slice(i + 1, closeCols), ',')
        .map((c) => unquoteIdentPart(c))
        .filter(Boolean);
      i = closeCols + 1;
      while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    }

    const asMatch = /^AS\b/i.exec(trimmed.slice(i));
    if (!asMatch) break;
    i += asMatch[0].length;
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;

    // Optional PG MATERIALIZED / NOT MATERIALIZED
    const matMatch = /^(?:NOT\s+)?MATERIALIZED\b/i.exec(trimmed.slice(i));
    if (matMatch) {
      i += matMatch[0].length;
      while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    }

    if (trimmed[i] !== '(') break;
    const closeBody = findMatchingParen(trimmed, i);
    if (closeBody === -1) break;
    const bodySql = trimmed.slice(i + 1, closeBody).trim();
    ctes.push({
      uid: nextUid('cte'),
      name: nameTok.value,
      recursive: isRecursive,
      columns: explicitCols,
      sql: bodySql,
    });
    i = closeBody + 1;
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (trimmed[i] === ',') {
      i++;
      continue;
    }
    break;
  }

  return { ctes, rest: trimmed.slice(i).trim() };
}

function parseTableFactor(
  raw: string,
  existingAliases: Set<string>,
  cteMap: Map<string, QbCteEntry>,
): QbTableEntry | null {
  const text = raw.trim();
  if (!text) return null;

  let tableName = '';
  let schema: string | undefined;
  let isSubquery = false;
  let subquerySql: string | undefined;
  let isCte = false;
  let customColumns: QbColumnMeta[] | undefined;
  let restIdx = 0;

  if (text.startsWith('(')) {
    const closeIdx = findMatchingParen(text, 0);
    if (closeIdx === -1) return null;
    isSubquery = true;
    subquerySql = text.slice(1, closeIdx).trim();
    tableName = 'subquery';
    customColumns = inferSelectColumnsFromSql(subquerySql);
    restIdx = closeIdx + 1;
  } else {
    const qual = readQualifiedNameAt(text, 0);
    if (!qual || qual.parts.length === 0) return null;
    if (qual.parts.length >= 2) {
      schema = qual.parts[qual.parts.length - 2];
      tableName = qual.parts[qual.parts.length - 1];
    } else {
      tableName = qual.parts[0];
    }
    restIdx = qual.nextIndex;
    const matchedCte = !schema ? cteMap.get(tableName.toLowerCase()) : undefined;
    if (matchedCte) {
      isCte = true;
      customColumns =
        matchedCte.columns && matchedCte.columns.length > 0
          ? matchedCte.columns.map((c) => ({ name: c, type: 'cte' }))
          : inferSelectColumnsFromSql(matchedCte.sql);
    }
  }

  const tail = text.slice(restIdx).trim();
  let alias = '';
  if (tail) {
    const afterAs = /^AS\b\s*/i.test(tail) ? tail.replace(/^AS\b\s*/i, '') : tail;
    const aliasTok = readIdentAt(afterAs, 0);
    if (aliasTok) {
      const upper = aliasTok.value.toUpperCase();
      if (!['ON', 'USING', 'WHERE', 'GROUP', 'ORDER', 'HAVING', 'LIMIT', 'UNION', 'INNER', 'LEFT', 'RIGHT', 'FULL', 'CROSS', 'JOIN'].includes(upper)) {
        alias = aliasTok.value;
      }
    }
  }

  if (!alias) {
    const base = isSubquery ? 'sub' : tableName;
    alias = base;
    let suffix = 1;
    while (existingAliases.has(alias)) {
      alias = `${base}_${suffix++}`;
    }
  }
  existingAliases.add(alias);

  return {
    uid: nextUid('tbl'),
    tableName: isSubquery ? `派生表 (${alias})` : tableName,
    schema,
    alias,
    ...(isSubquery ? { isSubquery: true, subquerySql } : {}),
    ...(isCte ? { isCte: true } : {}),
    ...(customColumns ? { customColumns } : {}),
  };
}

function findTopLevelComparisonOp(expr: string): { index: number; end: number; op: string } | null {
  let depth = 0;
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === "'" || ch === '"' || ch === '`' || ch === '[') {
      i = advancePastQuote(expr, i);
      continue;
    }
    if (ch === '(') {
      depth++;
      i++;
      continue;
    }
    if (ch === ')') {
      depth = Math.max(0, depth - 1);
      i++;
      continue;
    }
    if (depth === 0) {
      const two = expr.slice(i, i + 2);
      if (two === '!=' || two === '<>' || two === '>=' || two === '<=') {
        return { index: i, end: i + 2, op: two };
      }
      if (ch === '=' || ch === '>' || ch === '<') {
        return { index: i, end: i + 1, op: ch };
      }
    }
    i++;
  }
  return null;
}

function parseWhereConditions(whereText: string, defaultAlias: string): QbWhereItem[] {
  const trimmed = whereText.trim();
  if (!trimmed) return [];

  // Split on top-level AND / OR (respecting BETWEEN ... AND ...)
  const tokens = scanTopLevelRegex(trimmed, /(?:AND|OR|BETWEEN)/i);
  const segments: { logic: 'AND' | 'OR'; expr: string }[] = [];
  let segStart = 0;
  let nextLogic: 'AND' | 'OR' = 'AND';
  let skipNextAnd = false;

  for (const tok of tokens) {
    const upper = tok.text.toUpperCase();
    if (upper === 'BETWEEN') {
      skipNextAnd = true;
      continue;
    }
    if (upper === 'AND' && skipNextAnd) {
      skipNextAnd = false;
      continue;
    }
    segments.push({ logic: nextLogic, expr: trimmed.slice(segStart, tok.index).trim() });
    nextLogic = upper as 'AND' | 'OR';
    segStart = tok.end;
  }
  segments.push({ logic: nextLogic, expr: trimmed.slice(segStart).trim() });

  const items: QbWhereItem[] = [];
  for (const seg of segments) {
    let expr = seg.expr.trim();
    if (!expr) continue;
    // Strip redundant outer parens around a single predicate
    while (expr.startsWith('(') && findMatchingParen(expr, 0) === expr.length - 1) {
      expr = expr.slice(1, -1).trim();
    }

    const normCol = (rawCol: string): string => {
      const parts = splitQualifiedIdent(rawCol);
      if (parts.length >= 2) return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
      const single = parts[0] ?? rawCol.trim();
      return defaultAlias && !single.includes('.') ? `${defaultAlias}.${single}` : single;
    };

    const isNullHits = scanTopLevelRegex(expr, /IS\s+(NOT\s+)?NULL/i);
    if (isNullHits.length > 0 && isNullHits[isNullHits.length - 1].end === expr.length) {
      const hit = isNullHits[isNullHits.length - 1];
      items.push({
        uid: nextUid('wh'),
        logic: seg.logic,
        columnRef: normCol(expr.slice(0, hit.index)),
        op: hit.groups[0] ? 'IS NOT NULL' : 'IS NULL',
        value: '',
      });
      continue;
    }

    const inHits = scanTopLevelRegex(expr, /(NOT\s+)?IN/i);
    if (inHits.length > 0) {
      const hit = inHits[0];
      const rhs = expr.slice(hit.end).trim();
      if (rhs.startsWith('(') && findMatchingParen(rhs, 0) === rhs.length - 1) {
        const vals = splitTopLevelChar(rhs.slice(1, -1), ',')
          .map((v) => unquoteSqlLiteral(v))
          .filter((v) => v.length > 0);
        items.push({
          uid: nextUid('wh'),
          logic: seg.logic,
          columnRef: normCol(expr.slice(0, hit.index)),
          op: hit.groups[0] ? 'NOT IN' : 'IN',
          value: vals.join(', '),
        });
        continue;
      }
    }

    const likeHits = scanTopLevelRegex(expr, /(NOT\s+)?LIKE/i);
    if (likeHits.length > 0) {
      const hit = likeHits[0];
      items.push({
        uid: nextUid('wh'),
        logic: seg.logic,
        columnRef: normCol(expr.slice(0, hit.index)),
        op: hit.groups[0] ? 'NOT LIKE' : 'LIKE',
        value: unquoteSqlLiteral(expr.slice(hit.end)),
      });
      continue;
    }

    const cmpHit = findTopLevelComparisonOp(expr);
    if (cmpHit) {
      const rawOp = cmpHit.op === '<>' ? '!=' : (cmpHit.op as QbWhereOp);
      items.push({
        uid: nextUid('wh'),
        logic: seg.logic,
        columnRef: normCol(expr.slice(0, cmpHit.index)),
        op: rawOp,
        value: unquoteSqlLiteral(expr.slice(cmpHit.end)),
      });
    }
  }

  return items;
}

function parseTrailingOrderAndLimit(sqlText: string): {
  body: string;
  orders: QbOrderItem[];
  limit: string;
} {
  let body = sqlText.trim();
  let limit = '';
  const orders: QbOrderItem[] = [];

  // Extract trailing FETCH FIRST N ROWS ONLY
  const fetchMatches = scanTopLevelRegex(body, /FETCH\s+(?:FIRST|NEXT)\s+(\d+)\s+ROWS?\s+ONLY/i);
  if (fetchMatches.length > 0) {
    const last = fetchMatches[fetchMatches.length - 1];
    limit = last.groups[0] ?? '';
    body = body.slice(0, last.index).trim();
  } else {
    const limitMatches = scanTopLevelRegex(body, /LIMIT\s+(?:(\d+)\s*,\s*(\d+)|(\d+)(?:\s+OFFSET\s+\d+)?)/i);
    if (limitMatches.length > 0) {
      const last = limitMatches[limitMatches.length - 1];
      limit = last.groups[1] ?? last.groups[2] ?? '';
      body = body.slice(0, last.index).trim();
    }
  }

  const orderMatches = scanTopLevelRegex(body, /ORDER\s+BY/i);
  if (orderMatches.length > 0) {
    const last = orderMatches[orderMatches.length - 1];
    const orderPart = body.slice(last.end).trim();
    body = body.slice(0, last.index).trim();
    for (const seg of splitTopLevelChar(orderPart, ',')) {
      const t = seg.trim();
      if (!t) continue;
      const dirMatch = /\s+(ASC|DESC)\s*$/i.exec(t);
      const direction: 'ASC' | 'DESC' = dirMatch && dirMatch[1].toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      const colRaw = dirMatch ? t.slice(0, dirMatch.index).trim() : t;
      const parts = splitQualifiedIdent(colRaw);
      const colRef = parts.length >= 2 ? `${parts[parts.length - 2]}.${parts[parts.length - 1]}` : parts[0] ?? colRaw;
      orders.push({ uid: nextUid('ord'), columnRef: colRef, direction });
    }
  }

  return { body, orders, limit };
}

export function parseSqlToBuilderState(
  sql: string,
  availableTables?: QbAvailableTableMeta[],
): QbParseResult {
  const warnings: string[] = [];
  const raw = stripSqlComments(sql).trim().replace(/;+\s*$/, '').trim();
  if (!raw) {
    return { ok: false, state: emptyBuilderState(), warnings, error: 'SQL 内容为空，无法解析到画布。' };
  }

  const { ctes, rest: afterWith } = extractLeadingCtes(raw);
  const cteMap = new Map<string, QbCteEntry>();
  for (const c of ctes) cteMap.set(c.name.toLowerCase(), c);

  // Split top-level set operations (UNION ALL / UNION / INTERSECT / EXCEPT)
  const setOpMatches = scanTopLevelRegex(afterWith, /(?:UNION\s+ALL|UNION|INTERSECT|EXCEPT)/i);
  let mainSql = afterWith;
  const unions: QbUnionBranch[] = [];
  let trailingOrders: QbOrderItem[] = [];
  let trailingLimit = '';

  if (setOpMatches.length > 0) {
    mainSql = afterWith.slice(0, setOpMatches[0].index).trim();
    for (let i = 0; i < setOpMatches.length; i++) {
      const opNorm = setOpMatches[i].text.replace(/\s+/g, ' ').toUpperCase() as QbSetOp;
      const segStart = setOpMatches[i].end;
      const segEnd = i + 1 < setOpMatches.length ? setOpMatches[i + 1].index : afterWith.length;
      let segSql = afterWith.slice(segStart, segEnd).trim();
      if (i === setOpMatches.length - 1) {
        const extracted = parseTrailingOrderAndLimit(segSql);
        if (extracted.orders.length > 0 || extracted.limit) {
          segSql = extracted.body;
          trailingOrders = extracted.orders;
          trailingLimit = extracted.limit;
        }
      }
      if (segSql) {
        unions.push({ uid: nextUid('uni'), operator: opNorm, sql: segSql });
      }
    }
  }

  // Unwrap optional outer parens around main branch e.g. (SELECT ...) UNION ...
  while (mainSql.startsWith('(') && findMatchingParen(mainSql, 0) === mainSql.length - 1) {
    mainSql = mainSql.slice(1, -1).trim();
  }

  const selHead = /^SELECT\b/i.exec(mainSql);
  if (!selHead) {
    return {
      ok: false,
      state: emptyBuilderState(),
      warnings,
      error: '仅支持解析 SELECT（及 WITH ... SELECT）查询语句到可视化画布。',
    };
  }

  // Locate top-level clauses
  const fromHits = scanTopLevelRegex(mainSql, /FROM/i, selHead[0].length);
  const whereHits = scanTopLevelRegex(mainSql, /WHERE/i, selHead[0].length);
  const groupHits = scanTopLevelRegex(mainSql, /GROUP\s+BY/i, selHead[0].length);
  const havingHits = scanTopLevelRegex(mainSql, /HAVING/i, selHead[0].length);
  const orderHits = scanTopLevelRegex(mainSql, /ORDER\s+BY/i, selHead[0].length);
  const limitHits = scanTopLevelRegex(mainSql, /LIMIT/i, selHead[0].length);
  const fetchHits = scanTopLevelRegex(mainSql, /FETCH\s+(?:FIRST|NEXT)\s+(\d+)\s+ROWS?\s+ONLY/i, selHead[0].length);

  type ClauseKey = 'FROM' | 'WHERE' | 'GROUP' | 'HAVING' | 'ORDER' | 'LIMIT' | 'FETCH';
  const markers: { key: ClauseKey; index: number; end: number; match: TopLevelMatch }[] = [];
  if (fromHits[0]) markers.push({ key: 'FROM', index: fromHits[0].index, end: fromHits[0].end, match: fromHits[0] });
  if (whereHits[0]) markers.push({ key: 'WHERE', index: whereHits[0].index, end: whereHits[0].end, match: whereHits[0] });
  if (groupHits[0]) markers.push({ key: 'GROUP', index: groupHits[0].index, end: groupHits[0].end, match: groupHits[0] });
  if (havingHits[0]) markers.push({ key: 'HAVING', index: havingHits[0].index, end: havingHits[0].end, match: havingHits[0] });
  if (orderHits[0]) markers.push({ key: 'ORDER', index: orderHits[0].index, end: orderHits[0].end, match: orderHits[0] });
  if (limitHits[0]) markers.push({ key: 'LIMIT', index: limitHits[0].index, end: limitHits[0].end, match: limitHits[0] });
  if (fetchHits[0]) markers.push({ key: 'FETCH', index: fetchHits[0].index, end: fetchHits[0].end, match: fetchHits[0] });
  markers.sort((a, b) => a.index - b.index);

  const clauseSlice = (key: ClauseKey): string => {
    const idx = markers.findIndex((m) => m.key === key);
    if (idx === -1) return '';
    const start = markers[idx].end;
    const end = idx + 1 < markers.length ? markers[idx + 1].index : mainSql.length;
    return mainSql.slice(start, end).trim();
  };

  const selectEnd = markers.length > 0 ? markers[0].index : mainSql.length;
  let selectClause = mainSql.slice(selHead[0].length, selectEnd).trim();

  let distinct = false;
  if (/^DISTINCT\b/i.test(selectClause)) {
    distinct = true;
    selectClause = selectClause.replace(/^DISTINCT\b\s*/i, '');
  }

  let limit = trailingLimit;
  const topMatch = /^TOP\s*(?:\(\s*(\d+)\s*\)|(\d+))\s+/i.exec(selectClause);
  if (topMatch) {
    limit = topMatch[1] ?? topMatch[2] ?? '';
    selectClause = selectClause.slice(topMatch[0].length).trim();
  }

  // Parse FROM + JOINs
  const fromClause = clauseSlice('FROM');
  if (!fromClause) {
    return {
      ok: false,
      state: emptyBuilderState(),
      warnings,
      error: '未找到 FROM 子句，无法构建可视化表节点。',
    };
  }

  const joinRegex = /(?:(INNER|LEFT(?:\s+OUTER)?|RIGHT(?:\s+OUTER)?|FULL(?:\s+OUTER)?|CROSS)\s+)?JOIN/i;
  const joinHits = scanTopLevelRegex(fromClause, joinRegex);
  const tables: QbTableEntry[] = [];
  const joins: QbJoinEdge[] = [];
  const usedAliases = new Set<string>();

  const firstFromSegment = (joinHits.length > 0 ? fromClause.slice(0, joinHits[0].index) : fromClause).trim();
  const commaTables = splitTopLevelChar(firstFromSegment, ',').map((s) => s.trim()).filter(Boolean);
  for (let idx = 0; idx < commaTables.length; idx++) {
    const parsedTbl = parseTableFactor(commaTables[idx], usedAliases, cteMap);
    if (!parsedTbl) {
      warnings.push(`未能解析 FROM 表项：${commaTables[idx]}`);
      continue;
    }
    tables.push(parsedTbl);
    if (idx > 0 && tables.length >= 2) {
      const prev = tables[tables.length - 2];
      joins.push({
        uid: nextUid('jn'),
        sourceTableUid: prev.uid,
        targetTableUid: parsedTbl.uid,
        sourceAlias: prev.alias,
        sourceCol: 'id',
        targetAlias: parsedTbl.alias,
        targetCol: 'id',
        joinType: 'CROSS',
      });
    }
  }

  for (let j = 0; j < joinHits.length; j++) {
    const hit = joinHits[j];
    const rawKind = (hit.groups[0] ?? 'INNER').toUpperCase();
    let joinType: QbJoinType = 'INNER';
    if (rawKind.startsWith('LEFT')) joinType = 'LEFT';
    else if (rawKind.startsWith('RIGHT')) joinType = 'RIGHT';
    else if (rawKind.startsWith('FULL')) joinType = 'FULL';
    else if (rawKind.startsWith('CROSS')) joinType = 'CROSS';

    const segStart = hit.end;
    const segEnd = j + 1 < joinHits.length ? joinHits[j + 1].index : fromClause.length;
    const segText = fromClause.slice(segStart, segEnd).trim();

    const onHits = scanTopLevelRegex(segText, /ON/i);
    const usingHits = scanTopLevelRegex(segText, /USING/i);
    const condMarker = onHits[0] ?? usingHits[0];
    const tablePart = (condMarker ? segText.slice(0, condMarker.index) : segText).trim();
    const condPart = condMarker ? segText.slice(condMarker.end).trim() : '';

    const tbl = parseTableFactor(tablePart, usedAliases, cteMap);
    if (!tbl) {
      warnings.push(`未能解析 JOIN 目标表：${tablePart}`);
      continue;
    }
    tables.push(tbl);

    const prevTable = tables.length >= 2 ? tables[tables.length - 2] : undefined;
    if (joinType === 'CROSS' || !condMarker) {
      if (prevTable) {
        joins.push({
          uid: nextUid('jn'),
          sourceTableUid: prevTable.uid,
          targetTableUid: tbl.uid,
          sourceAlias: prevTable.alias,
          sourceCol: 'id',
          targetAlias: tbl.alias,
          targetCol: 'id',
          joinType: joinType === 'CROSS' ? 'CROSS' : joinType,
        });
      }
      continue;
    }

    if (usingHits[0] && condMarker === usingHits[0]) {
      const trimmedCond = condPart.trim();
      const inner = trimmedCond.startsWith('(') && trimmedCond.endsWith(')') ? trimmedCond.slice(1, -1) : trimmedCond;
      const usingCols = splitTopLevelChar(inner, ',')
        .map((c) => unquoteIdentPart(c))
        .filter(Boolean);
      for (const col of usingCols) {
        if (!prevTable) break;
        joins.push({
          uid: nextUid('jn'),
          sourceTableUid: prevTable.uid,
          targetTableUid: tbl.uid,
          sourceAlias: prevTable.alias,
          sourceCol: col,
          targetAlias: tbl.alias,
          targetCol: col,
          joinType,
        });
      }
      continue;
    }

    // Parse ON a.col = b.col [AND c.col = d.col]
    const andHits = scanTopLevelRegex(condPart, /AND/i);
    const onPreds: string[] = [];
    let pStart = 0;
    for (const ah of andHits) {
      onPreds.push(condPart.slice(pStart, ah.index).trim());
      pStart = ah.end;
    }
    onPreds.push(condPart.slice(pStart).trim());

    let addedForTable = false;
    for (const pred of onPreds) {
      if (!pred) continue;
      const eqParts = splitTopLevelChar(pred, '=');
      if (eqParts.length === 2) {
        const leftParts = splitQualifiedIdent(eqParts[0]);
        const rightParts = splitQualifiedIdent(eqParts[1]);
        if (leftParts.length === 2 && rightParts.length === 2) {
          let sAlias = leftParts[0];
          let sCol = leftParts[1];
          let tAlias = rightParts[0];
          let tCol = rightParts[1];
          // Orient so the newly joined table is targetAlias when possible
          if (sAlias === tbl.alias && tAlias !== tbl.alias) {
            [sAlias, sCol, tAlias, tCol] = [tAlias, tCol, sAlias, sCol];
          }
          const srcTbl = tables.find((x) => x.alias === sAlias) ?? prevTable;
          const dstTbl = tables.find((x) => x.alias === tAlias) ?? tbl;
          joins.push({
            uid: nextUid('jn'),
            sourceTableUid: srcTbl?.uid,
            targetTableUid: dstTbl.uid,
            sourceAlias: sAlias,
            sourceCol: sCol,
            targetAlias: tAlias,
            targetCol: tCol,
            joinType,
          });
          addedForTable = true;
          continue;
        }
      }
      if (prevTable) {
        joins.push({
          uid: nextUid('jn'),
          sourceTableUid: prevTable.uid,
          targetTableUid: tbl.uid,
          sourceAlias: prevTable.alias,
          sourceCol: 'id',
          targetAlias: tbl.alias,
          targetCol: 'id',
          joinType,
          customOn: pred,
        });
        addedForTable = true;
      }
    }
    if (!addedForTable && prevTable) {
      joins.push({
        uid: nextUid('jn'),
        sourceTableUid: prevTable.uid,
        targetTableUid: tbl.uid,
        sourceAlias: prevTable.alias,
        sourceCol: 'id',
        targetAlias: tbl.alias,
        targetCol: 'id',
        joinType,
        customOn: condPart,
      });
    }
  }

  if (tables.length === 0) {
    return {
      ok: false,
      state: emptyBuilderState(),
      warnings,
      error: '未能从 FROM 子句解析出有效表名。',
    };
  }

  // Helper to resolve unqualified column to matching table alias
  const resolveTableAliasForCol = (colName: string): string => {
    if (availableTables && availableTables.length > 0) {
      for (const tbl of tables) {
        const meta = availableTables.find(
          (a) => a.name.toLowerCase() === tbl.tableName.toLowerCase() && (!tbl.schema || a.schema === tbl.schema),
        );
        if (meta?.columns.some((c) => c.name.toLowerCase() === colName.toLowerCase())) {
          return tbl.alias;
        }
      }
    }
    return tables[0].alias;
  };

  // Parse SELECT list
  const selects: QbSelectField[] = [];
  const rawSelectItems = splitTopLevelChar(selectClause, ',')
    .map((s) => s.trim())
    .filter(Boolean);

  for (const item of rawSelectItems) {
    let exprPart = item;
    let alias = '';

    // Check trailing AS <alias> at top level
    const asMatches = scanTopLevelRegex(item, /AS/i);
    if (asMatches.length > 0) {
      const lastAs = asMatches[asMatches.length - 1];
      const candidateAlias = item.slice(lastAs.end).trim();
      const aliasTok = readIdentAt(candidateAlias, 0);
      if (aliasTok && aliasTok.nextIndex === candidateAlias.length) {
        alias = aliasTok.value;
        exprPart = item.slice(0, lastAs.index).trim();
      }
    } else {
      // Check bare alias like "COUNT(*) cnt" or "t1.name user_name"
      const bareAliasMatch = /^([\s\S]+?)\s+("[^"]+"|`[^`]+`|\[[^\]]+\]|[A-Za-z_][A-Za-z0-9_$]*)$/.exec(item);
      if (bareAliasMatch) {
        const left = bareAliasMatch[1].trim();
        // Verify parentheses are balanced on the left part
        let depth = 0;
        let balanced = true;
        for (let k = 0; k < left.length; k++) {
          if (left[k] === '(') depth++;
          else if (left[k] === ')') {
            depth--;
            if (depth < 0) balanced = false;
          }
        }
        if (balanced && depth === 0 && !/[+\-*/=<>]$/.test(left)) {
          exprPart = left;
          alias = unquoteIdentPart(bareAliasMatch[2]);
        }
      }
    }

    let agg: QbAggFn = '';
    const aggMatch = /^(COUNT|SUM|AVG|MIN|MAX)\s*\(([\s\S]+)\)\s*$/i.exec(exprPart);
    if (aggMatch && findMatchingParen(exprPart, exprPart.indexOf('(')) === exprPart.length - 1) {
      agg = aggMatch[1].toUpperCase() as QbAggFn;
      exprPart = aggMatch[2].trim();
    }

    if (exprPart === '*') {
      selects.push({
        uid: nextUid('sel'),
        tableAlias: tables[0].alias,
        column: '*',
        agg,
        alias,
      });
      continue;
    }

    // Check if exprPart is a simple qualified or unqualified column ref (exclude literals)
    const isLiteral =
      (exprPart.startsWith("'") && exprPart.endsWith("'")) ||
      /^-?\d+(?:\.\d+)?$/.test(exprPart) ||
      /^(?:TRUE|FALSE|NULL)$/i.test(exprPart);
    if (!isLiteral && !/[()+\-*/\s']/.test(exprPart.replace(/"[^"]+"|`[^`]+`|\[[^\]]+\]/g, 'x'))) {
      const parts = splitQualifiedIdent(exprPart);
      if (parts.length === 2) {
        selects.push({
          uid: nextUid('sel'),
          tableAlias: parts[0],
          column: parts[1],
          agg,
          alias,
        });
        continue;
      }
      if (parts.length === 1) {
        selects.push({
          uid: nextUid('sel'),
          tableAlias: resolveTableAliasForCol(parts[0]),
          column: parts[0],
          agg,
          alias,
        });
        continue;
      }
    }

    selects.push({
      uid: nextUid('sel'),
      tableAlias: tables[0].alias,
      column: '*',
      agg,
      alias,
      rawExpr: exprPart,
    });
  }

  // Parse WHERE
  const wheres = parseWhereConditions(clauseSlice('WHERE'), tables[0].alias);

  // Parse GROUP BY
  const groupByText = clauseSlice('GROUP');
  const groupBy = groupByText
    ? splitTopLevelChar(groupByText, ',')
        .map((g) => {
          const parts = splitQualifiedIdent(g);
          if (parts.length >= 2) return `${parts[parts.length - 2]}.${parts[parts.length - 1]}`;
          const single = parts[0] ?? g.trim();
          return single ? `${resolveTableAliasForCol(single)}.${single}` : '';
        })
        .filter(Boolean)
    : [];

  // Parse HAVING
  const having = clauseSlice('HAVING');

  // Parse ORDER BY
  const orderText = clauseSlice('ORDER');
  const orders: QbOrderItem[] = [];
  if (orderText) {
    for (const seg of splitTopLevelChar(orderText, ',')) {
      const t = seg.trim();
      if (!t) continue;
      const dirMatch = /\s+(ASC|DESC)\s*$/i.exec(t);
      const direction: 'ASC' | 'DESC' = dirMatch && dirMatch[1].toUpperCase() === 'DESC' ? 'DESC' : 'ASC';
      const colRaw = dirMatch ? t.slice(0, dirMatch.index).trim() : t;
      const parts = splitQualifiedIdent(colRaw);
      const colRef =
        parts.length >= 2
          ? `${parts[parts.length - 2]}.${parts[parts.length - 1]}`
          : parts[0]
            ? `${resolveTableAliasForCol(parts[0])}.${parts[0]}`
            : colRaw;
      orders.push({ uid: nextUid('ord'), columnRef: colRef, direction });
    }
  } else if (trailingOrders.length > 0) {
    orders.push(...trailingOrders);
  }

  // Parse LIMIT / FETCH FIRST
  const limitClause = clauseSlice('LIMIT');
  if (limitClause) {
    const m = /^(?:(\d+)\s*,\s*(\d+)|(\d+))/.exec(limitClause);
    if (m) limit = m[2] ?? m[3] ?? limit;
  } else if (fetchHits[0]) {
    limit = fetchHits[0].groups[0] ?? limit;
  }

  // Hydrate referenced columns onto tables that don't exist in availableTables
  const referencedColsByAlias = new Map<string, Set<string>>();
  const recordCol = (aliasName: string, colName: string) => {
    if (!aliasName || !colName || colName === '*') return;
    if (!referencedColsByAlias.has(aliasName)) referencedColsByAlias.set(aliasName, new Set());
    referencedColsByAlias.get(aliasName)!.add(colName);
  };
  for (const s of selects) recordCol(s.tableAlias, s.column);
  for (const j of joins) {
    recordCol(j.sourceAlias, j.sourceCol);
    recordCol(j.targetAlias, j.targetCol);
  }
  for (const w of wheres) {
    const [a, c] = w.columnRef.split('.');
    if (a && c) recordCol(a, c);
  }
  for (const g of groupBy) {
    const [a, c] = g.split('.');
    if (a && c) recordCol(a, c);
  }
  for (const o of orders) {
    const [a, c] = o.columnRef.split('.');
    if (a && c) recordCol(a, c);
  }

  const hydratedTables = tables.map((tbl) => {
    const inMeta = availableTables?.some(
      (a) => a.name.toLowerCase() === tbl.tableName.toLowerCase() && (!tbl.schema || a.schema === tbl.schema),
    );
    if (inMeta) return tbl;
    const existing = new Set((tbl.customColumns ?? []).map((c) => c.name));
    const extras = [...(referencedColsByAlias.get(tbl.alias) ?? [])]
      .filter((c) => !existing.has(c))
      .map((name) => ({ name, type: 'col' }));
    const merged = [...(tbl.customColumns ?? []), ...extras];
    return merged.length > 0 ? { ...tbl, customColumns: merged } : tbl;
  });

  const laidOutTables = autoLayoutQbNodes(hydratedTables, joins);

  return {
    ok: true,
    state: {
      ctes,
      tables: laidOutTables,
      joins,
      selects,
      distinct,
      wheres,
      groupBy,
      having,
      orders,
      limit,
      unions,
    },
    warnings,
  };
}

/* ============================================================================
 * Dagre Auto-Layout for Query Builder Canvas
 * ============================================================================ */

export function autoLayoutQbNodes(
  tables: QbTableEntry[],
  joins: QbJoinEdge[],
  columnsByAlias?: Map<string, QbColumnMeta[]>,
): QbTableEntry[] {
  if (tables.length === 0) return [];
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: 'LR', nodesep: 44, ranksep: 112, marginx: 28, marginy: 28 });
  g.setDefaultEdgeLabel(() => ({}));

  const uidByAlias = new Map<string, string>();
  for (const t of tables) {
    uidByAlias.set(t.alias, t.uid);
    const colCount = columnsByAlias?.get(t.alias)?.length ?? t.customColumns?.length ?? 4;
    const height = Math.max(108, 60 + Math.min(colCount, 12) * 26 + (t.isSubquery ? 58 : 0));
    g.setNode(t.uid, { width: QB_NODE_WIDTH, height });
  }

  for (const edge of joins) {
    const srcUid = edge.sourceTableUid ?? uidByAlias.get(edge.sourceAlias);
    const dstUid = edge.targetTableUid ?? uidByAlias.get(edge.targetAlias);
    if (srcUid && dstUid && srcUid !== dstUid && g.hasNode(srcUid) && g.hasNode(dstUid)) {
      g.setEdge(srcUid, dstUid);
    }
  }

  dagre.layout(g);

  return tables.map((t, idx) => {
    const pos = g.node(t.uid) as { x?: number; y?: number; width?: number; height?: number } | undefined;
    const w = pos?.width ?? QB_NODE_WIDTH;
    const h = pos?.height ?? 140;
    const x = pos && Number.isFinite(pos.x) ? Math.round((pos.x ?? 0) - w / 2) : 28 + (idx % 3) * 290;
    const y = pos && Number.isFinite(pos.y) ? Math.round((pos.y ?? 0) - h / 2) : 28 + Math.floor(idx / 3) * 220;
    return { ...t, x, y };
  });
}

/* ============================================================================
 * Smart JOIN Column Matcher Helper
 * ============================================================================ */

function singularizeSimple(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('ies') && lower.length > 3) return `${lower.slice(0, -3)}y`;
  if (lower.endsWith('s') && !lower.endsWith('ss') && lower.length > 2) return lower.slice(0, -1);
  return lower;
}

function guessJoinColumns(
  prevTable: QbTableEntry,
  prevCols: QbColumnMeta[],
  nextTable: QbTableEntry,
  nextCols: QbColumnMeta[],
): { sourceCol: string; targetCol: string } {
  const prevNames = prevCols.map((c) => c.name);
  const nextNames = nextCols.map((c) => c.name);
  const prevLower = new Map(prevNames.map((n) => [n.toLowerCase(), n]));
  const nextLower = new Map(nextNames.map((n) => [n.toLowerCase(), n]));

  const prevFkCandidate = `${singularizeSimple(prevTable.tableName)}_id`;
  if (prevLower.has('id') && nextLower.has(prevFkCandidate)) {
    return { sourceCol: prevLower.get('id')!, targetCol: nextLower.get(prevFkCandidate)! };
  }

  const nextFkCandidate = `${singularizeSimple(nextTable.tableName)}_id`;
  if (nextLower.has('id') && prevLower.has(nextFkCandidate)) {
    return { sourceCol: prevLower.get(nextFkCandidate)!, targetCol: nextLower.get('id')! };
  }

  // Match shared *_id column
  for (const col of prevNames) {
    if (col.toLowerCase().endsWith('_id') && nextLower.has(col.toLowerCase())) {
      return { sourceCol: col, targetCol: nextLower.get(col.toLowerCase())! };
    }
  }

  return { sourceCol: prevNames[0] ?? 'id', targetCol: nextNames[0] ?? 'id' };
}

export function applyJoinConnection(
  tables: QbTableEntry[],
  joins: QbJoinEdge[],
  columnsByAlias: Map<string, QbColumnMeta[]>,
  connection: Pick<Connection, 'source' | 'sourceHandle' | 'target' | 'targetHandle'>,
): { joins: QbJoinEdge[]; createdUid: string | null } {
  if (!connection.source || !connection.target || connection.source === connection.target) {
    return { joins, createdUid: null };
  }
  const srcTbl = tables.find((t) => t.uid === connection.source);
  const dstTbl = tables.find((t) => t.uid === connection.target);
  if (!srcTbl || !dstTbl) return { joins, createdUid: null };

  const srcCol = connection.sourceHandle || columnsByAlias.get(srcTbl.alias)?.[0]?.name || 'id';
  const dstCol = connection.targetHandle || columnsByAlias.get(dstTbl.alias)?.[0]?.name || 'id';

  const duplicate = joins.some(
    (j) =>
      (j.sourceAlias === srcTbl.alias &&
        j.sourceCol === srcCol &&
        j.targetAlias === dstTbl.alias &&
        j.targetCol === dstCol) ||
      (j.sourceAlias === dstTbl.alias &&
        j.sourceCol === dstCol &&
        j.targetAlias === srcTbl.alias &&
        j.targetCol === srcCol),
  );
  if (duplicate) return { joins, createdUid: null };

  const newUid = nextUid('jn');
  const autoIdx = joins.findIndex(
    (j) =>
      j.autoCreated &&
      ((j.sourceAlias === srcTbl.alias && j.targetAlias === dstTbl.alias) ||
        (j.sourceAlias === dstTbl.alias && j.targetAlias === srcTbl.alias)),
  );
  const created: QbJoinEdge = {
    uid: newUid,
    sourceTableUid: srcTbl.uid,
    targetTableUid: dstTbl.uid,
    sourceAlias: srcTbl.alias,
    sourceCol: srcCol,
    targetAlias: dstTbl.alias,
    targetCol: dstCol,
    joinType: autoIdx >= 0 ? joins[autoIdx].joinType : 'INNER',
    autoCreated: false,
  };
  if (autoIdx >= 0) {
    const copy = [...joins];
    copy[autoIdx] = created;
    return { joins: copy, createdUid: newUid };
  }
  return { joins: [...joins, created], createdUid: newUid };
}

/* ============================================================================
 * Custom ReactFlow Table Node & Join Edge Components
 * ============================================================================ */

interface QbTableNodeData extends Record<string, unknown> {
  table: QbTableEntry;
  columns: QbColumnMeta[];
  selectedColumns: string[];
  onToggleColumn: (alias: string, col: string) => void;
  onToggleAllColumns: (alias: string, selectAll: boolean) => void;
  onRenameAlias: (uid: string, nextAlias: string) => void;
  onUpdateSubquerySql: (uid: string, nextSql: string) => void;
  onRemoveTable: (uid: string) => void;
}

interface QbJoinEdgeData extends Record<string, unknown> {
  join: QbJoinEdge;
  selected: boolean;
  onSelect: (uid: string) => void;
}

type QbFlowNode = Node<QbTableNodeData, 'qbTable'>;
type QbFlowEdge = Edge<QbJoinEdgeData, 'qbJoin'>;

const JOIN_STROKE_COLORS: Record<QbJoinType, string> = {
  INNER: 'var(--accent, #3b82f6)',
  LEFT: 'var(--good, #10b981)',
  RIGHT: 'var(--warn, #f59e0b)',
  FULL: '#a855f7',
  CROSS: 'var(--muted, #94a3b8)',
};

function QbTableCardBody({
  data,
  withHandles,
}: {
  data: QbTableNodeData;
  withHandles: boolean;
}) {
  const {
    table,
    columns,
    selectedColumns,
    onToggleColumn,
    onToggleAllColumns,
    onRenameAlias,
    onUpdateSubquerySql,
    onRemoveTable,
  } = data;
  const selectedSet = useMemo(() => new Set(selectedColumns), [selectedColumns]);
  const allSelected = columns.length > 0 && columns.every((c) => selectedSet.has(c.name));
  const [aliasDraft, setAliasDraft] = useState(table.alias);

  useEffect(() => {
    setAliasDraft(table.alias);
  }, [table.alias]);

  return (
    <div
      className="db-qb-node"
      style={{
        minWidth: 224,
        maxWidth: 276,
        border: '1px solid var(--line, #334155)',
        borderRadius: 8,
        background: 'var(--surface, #161b26)',
        color: 'var(--text, #e2e8f0)',
        boxShadow: '0 2px 10px rgba(0, 0, 0, 0.16)',
        fontSize: '0.76rem',
        overflow: 'visible',
      }}
    >
      <div
        className="db-qb-node-head"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          padding: '6px 8px',
          borderBottom: '1px solid var(--divider, #263144)',
          background: 'var(--chrome, #1e2534)',
          borderRadius: '7px 7px 0 0',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flex: 1 }}>
          {table.isCte ? (
            <GitBranch size={13} aria-hidden="true" />
          ) : table.isSubquery ? (
            <Layers size={13} aria-hidden="true" />
          ) : (
            <Table2 size={13} aria-hidden="true" />
          )}
          <strong
            title={table.schema ? `${table.schema}.${table.tableName}` : table.tableName}
            style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {table.tableName}
          </strong>
          {table.isCte && <Badge tone="info">CTE</Badge>}
          {table.isSubquery && <Badge tone="warn">派生</Badge>}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <input
            className="nodrag"
            aria-label={`${table.tableName} 别名`}
            value={aliasDraft}
            title="编辑表别名"
            onChange={(e) => {
              const nextVal = e.currentTarget.value;
              setAliasDraft(nextVal);
              if (/^[A-Za-z_][A-Za-z0-9_$]*$/.test(nextVal.trim())) {
                onRenameAlias(table.uid, nextVal.trim());
              }
            }}
            onBlur={() => setAliasDraft(table.alias)}
            style={{
              width: 48,
              padding: '1px 4px',
              fontSize: '0.71rem',
              fontFamily: 'var(--mono, monospace)',
              border: '1px solid var(--line-control, #475569)',
              borderRadius: 4,
              background: 'var(--field, #0f141e)',
              color: 'var(--text, #e2e8f0)',
            }}
          />
          <button
            type="button"
            className="db-icon-btn nodrag"
            title={allSelected ? '取消全选列' : '全选全部列'}
            aria-label={`全选或取消全选 ${table.alias} 列`}
            onClick={() => onToggleAllColumns(table.alias, !allSelected)}
            style={{ fontSize: '0.68rem', padding: '1px 5px' }}
          >
            {allSelected ? '全不选' : '全选'}
          </button>
          <button
            type="button"
            className="db-icon-btn nodrag"
            aria-label={`移除表 ${table.tableName}`}
            onClick={() => onRemoveTable(table.uid)}
          >
            <Trash2 size={12} aria-hidden="true" />
          </button>
        </div>
      </div>

      {table.isSubquery && (
        <div style={{ padding: '6px 8px', borderBottom: '1px solid var(--divider, #263144)' }}>
          <textarea
            className="nodrag"
            aria-label={`派生表 ${table.alias} 子查询 SQL`}
            rows={2}
            value={table.subquerySql ?? ''}
            placeholder="SELECT id, name FROM ..."
            onChange={(e) => onUpdateSubquerySql(table.uid, e.currentTarget.value)}
            style={{
              width: '100%',
              resize: 'vertical',
              fontFamily: 'var(--mono, monospace)',
              fontSize: '0.71rem',
              padding: '4px 6px',
              borderRadius: 4,
              border: '1px solid var(--line-control, #475569)',
              background: 'var(--field, #0f141e)',
              color: 'var(--text, #e2e8f0)',
            }}
          />
        </div>
      )}

      <div className="db-qb-node-cols" style={{ padding: '4px 0', maxHeight: 240, overflowY: 'auto' }}>
        {columns.map((col) => {
          const checked = selectedSet.has(col.name);
          return (
            <div
              key={col.name}
              className="db-qb-node-col"
              style={{
                position: 'relative',
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '3px 12px',
              }}
            >
              {withHandles && (
                <Handle
                  type="target"
                  position={Position.Left}
                  id={col.name}
                  style={{
                    width: 8,
                    height: 8,
                    left: -4,
                    background: 'var(--accent, #3b82f6)',
                    border: '1px solid var(--surface, #161b26)',
                  }}
                />
              )}
              <label
                className="nodrag"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 5,
                  cursor: 'pointer',
                  flex: 1,
                  minWidth: 0,
                }}
              >
                <input
                  type="checkbox"
                  checked={checked}
                  aria-label={`选择列 ${table.alias}.${col.name}`}
                  onChange={() => onToggleColumn(table.alias, col.name)}
                />
                {col.primaryKey && <KeyRound size={11} aria-hidden="true" style={{ color: 'var(--warn, #f59e0b)', flexShrink: 0 }} />}
                <span
                  style={{
                    fontFamily: 'var(--mono, monospace)',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                    whiteSpace: 'nowrap',
                  }}
                >
                  {col.name}
                </span>
              </label>
              {col.type && (
                <code
                  style={{
                    fontSize: '0.68rem',
                    color: 'var(--muted, #94a3b8)',
                    flexShrink: 0,
                  }}
                >
                  {col.type}
                </code>
              )}
              {withHandles && (
                <Handle
                  type="source"
                  position={Position.Right}
                  id={col.name}
                  style={{
                    width: 8,
                    height: 8,
                    right: -4,
                    background: 'var(--accent, #3b82f6)',
                    border: '1px solid var(--surface, #161b26)',
                  }}
                />
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

const QbTableNode = memo(function QbTableNode({ data }: NodeProps<Node<QbTableNodeData, 'qbTable'>>) {
  return <QbTableCardBody data={data} withHandles />;
});

const QbJoinEdgeComponent = memo(function QbJoinEdgeComponent(props: EdgeProps<Edge<QbJoinEdgeData, 'qbJoin'>>) {
  const { id, sourceX, sourceY, targetX, targetY, sourcePosition, targetPosition, data, markerEnd } = props;
  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
  });
  const join = data?.join;
  const joinType = join?.joinType ?? 'INNER';
  const stroke = JOIN_STROKE_COLORS[joinType];

  return (
    <>
      <BaseEdge
        id={id}
        path={edgePath}
        markerEnd={markerEnd}
        style={{
          stroke,
          strokeWidth: data?.selected ? 2.4 : 1.7,
          strokeDasharray: joinType === 'CROSS' ? '5 4' : undefined,
        }}
      />
      {join && (
        <EdgeLabelRenderer>
          <button
            type="button"
            className={`db-qb-edge-badge nodrag nopan${data?.selected ? ' is-selected' : ''}`}
            onClick={() => data?.onSelect(join.uid)}
            title={
              joinType === 'CROSS'
                ? `${join.sourceAlias} CROSS JOIN ${join.targetAlias}`
                : `${join.sourceAlias}.${join.sourceCol} = ${join.targetAlias}.${join.targetCol}`
            }
            style={{
              position: 'absolute',
              transform: `translate(-50%, -50%) translate(${labelX}px,${labelY}px)`,
              pointerEvents: 'all',
              padding: '2px 7px',
              borderRadius: 99,
              border: `1px solid ${stroke}`,
              background: 'var(--surface, #161b26)',
              color: 'var(--text, #e2e8f0)',
              fontSize: '0.68rem',
              fontWeight: 600,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {joinType} JOIN
          </button>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

const QB_NODE_TYPES = { qbTable: QbTableNode };
const QB_EDGE_TYPES = { qbJoin: QbJoinEdgeComponent };

/* ============================================================================
 * Main VisualQueryBuilder Component
 * ============================================================================ */

export interface VisualQueryBuilderProps {
  engine: DbEngine;
  completion?: DbCompletionIndex | null;
  completionIndex?: DbCompletionIndex | null;
  initialSql?: string;
  mode?: 'query' | 'view';
  applyLabel?: string;
  onApplySql: (sql: string, runImmediately?: boolean) => void;
  onRunSql?: (sql: string) => void;
  onCopySql?: (sql: string) => void;
}

export function VisualQueryBuilder({
  engine,
  completion,
  completionIndex,
  initialSql,
  mode = 'query',
  applyLabel,
  onApplySql,
  onRunSql,
  onCopySql,
}: VisualQueryBuilderProps) {
  const effectiveCompletion = completion ?? completionIndex ?? null;
  const availableTables = useMemo<QbAvailableTableMeta[]>(
    () => effectiveCompletion?.tables ?? [],
    [effectiveCompletion?.tables],
  );

  // Lazy-initialize once from initialSql when provided and parseable
  const [initialParsed] = useState<QbBuilderState | null>(() => {
    if (!initialSql?.trim()) return null;
    const res = parseSqlToBuilderState(initialSql, availableTables);
    return res.ok ? res.state : null;
  });

  const [pickTableName, setPickTableName] = useState('');
  const [traySearch, setTraySearch] = useState('');
  const [ctes, setCtes] = useState<QbCteEntry[]>(() => initialParsed?.ctes ?? []);
  const [tables, setTables] = useState<QbTableEntry[]>(() => initialParsed?.tables ?? []);
  const [joins, setJoins] = useState<QbJoinEdge[]>(() => initialParsed?.joins ?? []);
  const [selects, setSelects] = useState<QbSelectField[]>(() => initialParsed?.selects ?? []);
  const [distinct, setDistinct] = useState<boolean>(() => initialParsed?.distinct ?? false);
  const [wheres, setWheres] = useState<QbWhereItem[]>(() => initialParsed?.wheres ?? []);
  const [groupBy, setGroupBy] = useState<string[]>(() => initialParsed?.groupBy ?? []);
  const [having, setHaving] = useState<string>(() => initialParsed?.having ?? '');
  const [orders, setOrders] = useState<QbOrderItem[]>(() => initialParsed?.orders ?? []);
  const [limit, setLimit] = useState<string>(() => initialParsed?.limit ?? '100');
  const [unions, setUnions] = useState<QbUnionBranch[]>(() => initialParsed?.unions ?? []);

  const [selectedJoinUid, setSelectedJoinUid] = useState<string | null>(null);
  const [sqlImportOpen, setSqlImportOpen] = useState<boolean>(false);
  const [importSqlText, setImportSqlText] = useState<string>(() => initialSql ?? '');
  const [importFeedback, setImportFeedback] = useState<{ tone: 'good' | 'warn' | 'error'; text: string } | null>(null);

  const canvasWrapRef = useRef<HTMLDivElement | null>(null);
  const rfInstanceRef = useRef<ReactFlowInstance<QbFlowNode, QbFlowEdge> | null>(null);
  const lastInitialSqlRef = useRef<string>(initialSql ?? '');

  useEffect(() => {
    if (initialSql && initialSql !== lastInitialSqlRef.current) {
      lastInitialSqlRef.current = initialSql;
      setImportSqlText(initialSql);
    }
  }, [initialSql]);

  const canMountReactFlow = typeof ResizeObserver !== 'undefined';

  const columnsByAlias = useMemo(() => {
    const map = new Map<string, QbColumnMeta[]>();
    for (const t of tables) {
      if (t.isSubquery) {
        const inferred = inferSelectColumnsFromSql(t.subquerySql ?? '');
        map.set(t.alias, inferred);
        continue;
      }
      if (t.isCte) {
        const cteDef = ctes.find((c) => c.name.toLowerCase() === t.tableName.toLowerCase());
        if (cteDef) {
          const cols =
            cteDef.columns && cteDef.columns.length > 0
              ? cteDef.columns.map((c) => ({ name: c, type: 'cte' }))
              : inferSelectColumnsFromSql(cteDef.sql);
          map.set(t.alias, cols);
          continue;
        }
      }
      const meta = availableTables.find(
        (a) => a.name.toLowerCase() === t.tableName.toLowerCase() && (!t.schema || a.schema === t.schema),
      );
      if (meta && meta.columns.length > 0) {
        map.set(t.alias, meta.columns);
      } else if (t.customColumns && t.customColumns.length > 0) {
        map.set(t.alias, t.customColumns);
      } else {
        map.set(t.alias, [{ name: 'id', type: 'int' }]);
      }
    }
    return map;
  }, [availableTables, ctes, tables]);

  const allColumnRefs = useMemo(() => {
    const refs: string[] = [];
    for (const t of tables) {
      const cols = columnsByAlias.get(t.alias) ?? [];
      for (const c of cols) refs.push(`${t.alias}.${c.name}`);
    }
    return refs;
  }, [columnsByAlias, tables]);

  const generatedSql = useMemo(
    () =>
      generateBuilderSql({
        engine,
        tables,
        joins,
        selects,
        distinct,
        wheres,
        groupBy,
        having,
        orders,
        limit,
        unions,
        ctes,
      }),
    [ctes, distinct, engine, groupBy, having, joins, limit, orders, selects, tables, unions, wheres],
  );

  const allocateAlias = useCallback(
    (prefix = 't'): string => {
      const used = new Set(tables.map((t) => t.alias));
      let idx = tables.length + 1;
      while (used.has(`${prefix}${idx}`)) idx++;
      return `${prefix}${idx}`;
    },
    [tables],
  );

  const addTableToCanvas = useCallback(
    (
      tableNameRaw?: string,
      opts?: {
        schema?: string;
        isCte?: boolean;
        isSubquery?: boolean;
        subquerySql?: string;
        position?: { x: number; y: number };
      },
    ) => {
      const isSub = !!opts?.isSubquery;
      const chosen = isSub
        ? '派生表'
        : (tableNameRaw ?? pickTableName).trim() || availableTables[0]?.name;
      if (!chosen) return;

      const meta = !isSub && !opts?.isCte
        ? availableTables.find(
            (t) => t.name === chosen && (!opts?.schema || t.schema === opts.schema),
          )
        : undefined;
      const cteDef = opts?.isCte
        ? ctes.find((c) => c.name.toLowerCase() === chosen.toLowerCase())
        : undefined;

      const alias = allocateAlias(isSub ? 'sub' : 't');
      const newCols: QbColumnMeta[] = isSub
        ? inferSelectColumnsFromSql(opts?.subquerySql ?? 'SELECT id FROM users')
        : cteDef
          ? cteDef.columns && cteDef.columns.length > 0
            ? cteDef.columns.map((c) => ({ name: c, type: 'cte' }))
            : inferSelectColumnsFromSql(cteDef.sql)
          : meta && meta.columns.length > 0
            ? meta.columns
            : [{ name: 'id', type: 'int' }];

      const x = opts?.position ? Math.round(opts.position.x) : 28 + (tables.length % 3) * 290;
      const y = opts?.position ? Math.round(opts.position.y) : 28 + Math.floor(tables.length / 3) * 210;

      const entry: QbTableEntry = {
        uid: nextUid('tbl'),
        tableName: isSub ? `派生表 (${alias})` : chosen,
        schema: meta?.schema ?? opts?.schema,
        alias,
        isSubquery: isSub || undefined,
        subquerySql: isSub ? (opts?.subquerySql ?? 'SELECT id FROM users') : undefined,
        isCte: opts?.isCte || undefined,
        customColumns: isSub || opts?.isCte || !meta ? newCols : undefined,
        x,
        y,
      };

      setTables((prev) => [...prev, entry]);

      if (tables.length > 0) {
        const prevTbl = tables[tables.length - 1];
        const prevCols = columnsByAlias.get(prevTbl.alias) ?? [{ name: 'id' }];
        const guessed = guessJoinColumns(prevTbl, prevCols, entry, newCols);
        setJoins((prev) => [
          ...prev,
          {
            uid: nextUid('jn'),
            sourceTableUid: prevTbl.uid,
            targetTableUid: entry.uid,
            sourceAlias: prevTbl.alias,
            sourceCol: guessed.sourceCol,
            targetAlias: entry.alias,
            targetCol: guessed.targetCol,
            joinType: 'INNER',
            autoCreated: true,
          },
        ]);
      }

      const initialCols = newCols.slice(0, 3);
      setSelects((prev) => [
        ...prev,
        ...initialCols.map((col) => ({
          uid: nextUid('sel'),
          tableAlias: alias,
          column: col.name,
          agg: '' as QbAggFn,
          alias: '',
        })),
      ]);
      setPickTableName('');
    },
    [allocateAlias, availableTables, columnsByAlias, ctes, pickTableName, tables],
  );

  const removeTable = useCallback((uid: string) => {
    setTables((prev) => {
      const target = prev.find((t) => t.uid === uid);
      if (!target) return prev;
      setJoins((jPrev) =>
        jPrev.filter(
          (j) =>
            j.sourceTableUid !== uid &&
            j.targetTableUid !== uid &&
            j.sourceAlias !== target.alias &&
            j.targetAlias !== target.alias,
        ),
      );
      setSelects((sPrev) => sPrev.filter((s) => s.tableAlias !== target.alias));
      setWheres((wPrev) => wPrev.filter((w) => !w.columnRef.startsWith(`${target.alias}.`)));
      setGroupBy((gPrev) => gPrev.filter((g) => !g.startsWith(`${target.alias}.`)));
      setOrders((oPrev) => oPrev.filter((o) => !o.columnRef.startsWith(`${target.alias}.`)));
      return prev.filter((t) => t.uid !== uid);
    });
  }, []);

  const renameTableAlias = useCallback((uid: string, nextAlias: string) => {
    const clean = nextAlias.trim();
    if (!clean) return;
    setTables((prev) => {
      const target = prev.find((t) => t.uid === uid);
      if (!target || target.alias === clean) return prev;
      if (prev.some((t) => t.uid !== uid && t.alias === clean)) return prev;
      const oldAlias = target.alias;
      setJoins((jPrev) =>
        jPrev.map((j) => ({
          ...j,
          sourceAlias: j.sourceAlias === oldAlias ? clean : j.sourceAlias,
          targetAlias: j.targetAlias === oldAlias ? clean : j.targetAlias,
        })),
      );
      setSelects((sPrev) =>
        sPrev.map((s) => (s.tableAlias === oldAlias ? { ...s, tableAlias: clean } : s)),
      );
      setWheres((wPrev) =>
        wPrev.map((w) =>
          w.columnRef.startsWith(`${oldAlias}.`)
            ? { ...w, columnRef: `${clean}.${w.columnRef.slice(oldAlias.length + 1)}` }
            : w,
        ),
      );
      setGroupBy((gPrev) =>
        gPrev.map((g) => (g.startsWith(`${oldAlias}.`) ? `${clean}.${g.slice(oldAlias.length + 1)}` : g)),
      );
      setOrders((oPrev) =>
        oPrev.map((o) =>
          o.columnRef.startsWith(`${oldAlias}.`)
            ? { ...o, columnRef: `${clean}.${o.columnRef.slice(oldAlias.length + 1)}` }
            : o,
        ),
      );
      return prev.map((t) =>
        t.uid === uid
          ? { ...t, alias: clean, tableName: t.isSubquery ? `派生表 (${clean})` : t.tableName }
          : t,
      );
    });
  }, []);

  const updateSubquerySql = useCallback((uid: string, nextSql: string) => {
    setTables((prev) =>
      prev.map((t) =>
        t.uid === uid
          ? { ...t, subquerySql: nextSql, customColumns: inferSelectColumnsFromSql(nextSql) }
          : t,
      ),
    );
  }, []);

  const toggleColumnSelected = useCallback((tableAlias: string, column: string) => {
    setSelects((prev) => {
      const exists = prev.find((s) => s.tableAlias === tableAlias && s.column === column && !s.agg && !s.rawExpr);
      if (exists) return prev.filter((s) => s.uid !== exists.uid);
      return [...prev, { uid: nextUid('sel'), tableAlias, column, agg: '', alias: '' }];
    });
  }, []);

  const toggleAllColumns = useCallback(
    (tableAlias: string, selectAll: boolean) => {
      const cols = columnsByAlias.get(tableAlias) ?? [];
      setSelects((prev) => {
        if (!selectAll) {
          return prev.filter((s) => !(s.tableAlias === tableAlias && !s.agg && !s.rawExpr));
        }
        const existing = new Set(
          prev.filter((s) => s.tableAlias === tableAlias && !s.agg && !s.rawExpr).map((s) => s.column),
        );
        const toAdd: QbSelectField[] = cols
          .filter((c) => !existing.has(c.name))
          .map((c) => ({ uid: nextUid('sel'), tableAlias, column: c.name, agg: '', alias: '' }));
        return [...prev, ...toAdd];
      });
    },
    [columnsByAlias],
  );

  const moveSelectField = useCallback((uid: string, delta: -1 | 1) => {
    setSelects((prev) => {
      const idx = prev.findIndex((s) => s.uid === uid);
      const nextIdx = idx + delta;
      if (idx < 0 || nextIdx < 0 || nextIdx >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, item);
      return copy;
    });
  }, []);

  const toggleGroupBy = useCallback((ref: string) => {
    setGroupBy((prev) => (prev.includes(ref) ? prev.filter((x) => x !== ref) : [...prev, ref]));
  }, []);

  const handleNodesChange = useCallback<OnNodesChange<QbFlowNode>>((changes) => {
    const posUpdates = new Map<string, { x: number; y: number }>();
    for (const ch of changes) {
      if (ch.type === 'position' && ch.position) {
        posUpdates.set(ch.id, { x: Math.round(ch.position.x), y: Math.round(ch.position.y) });
      }
    }
    if (posUpdates.size > 0) {
      setTables((prev) =>
        prev.map((t) => {
          const p = posUpdates.get(t.uid);
          return p ? { ...t, x: p.x, y: p.y } : t;
        }),
      );
    }
  }, []);

  const handleConnect = useCallback(
    (connection: Connection) => {
      setJoins((prev) => {
        const res = applyJoinConnection(tables, prev, columnsByAlias, connection);
        if (res.createdUid) setSelectedJoinUid(res.createdUid);
        return res.joins;
      });
    },
    [columnsByAlias, tables],
  );

  const handleAutoLayout = useCallback(() => {
    setTables((prev) => autoLayoutQbNodes(prev, joins, columnsByAlias));
    queueMicrotask(() => {
      try {
        rfInstanceRef.current?.fitView({ padding: 0.16, duration: 180 });
      } catch {
        // Ignore in headless/jsdom
      }
    });
  }, [columnsByAlias, joins]);

  const handleImportSql = useCallback(
    (sourceSql?: string) => {
      const targetSql = (sourceSql ?? importSqlText).trim();
      const parsed = parseSqlToBuilderState(targetSql, availableTables);
      if (!parsed.ok) {
        setImportFeedback({ tone: 'error', text: parsed.error ?? '解析 SQL 失败，请检查语句格式。' });
        return;
      }
      setCtes(parsed.state.ctes);
      setTables(parsed.state.tables);
      setJoins(parsed.state.joins);
      setSelects(parsed.state.selects);
      setDistinct(parsed.state.distinct);
      setWheres(parsed.state.wheres);
      setGroupBy(parsed.state.groupBy);
      setHaving(parsed.state.having);
      setOrders(parsed.state.orders);
      setLimit(parsed.state.limit);
      setUnions(parsed.state.unions);
      setSelectedJoinUid(null);
      setImportFeedback({
        tone: parsed.warnings.length > 0 ? 'warn' : 'good',
        text:
          parsed.warnings.length > 0
            ? `已解析 ${parsed.state.tables.length} 张表、${parsed.state.joins.length} 条 JOIN（提示：${parsed.warnings[0]}）。`
            : `已同步到画布：${parsed.state.tables.length} 张表、${parsed.state.joins.length} 条 JOIN、${parsed.state.ctes.length} 个 CTE、${parsed.state.unions.length} 个集合分支。`,
      });
    },
    [availableTables, importSqlText],
  );

  const handleCanvasDrop = useCallback(
    (e: React.DragEvent<HTMLDivElement>) => {
      e.preventDefault();
      const rawPayload = e.dataTransfer?.getData(QB_DND_MIME);
      if (!rawPayload) return;
      try {
        const parsed = JSON.parse(rawPayload) as { name?: string; schema?: string; isCte?: boolean };
        if (!parsed.name) return;
        let position: { x: number; y: number } | undefined;
        if (rfInstanceRef.current && typeof rfInstanceRef.current.screenToFlowPosition === 'function') {
          position = rfInstanceRef.current.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        } else if (canvasWrapRef.current) {
          const rect = canvasWrapRef.current.getBoundingClientRect();
          position = {
            x: Math.max(16, e.clientX - rect.left),
            y: Math.max(16, e.clientY - rect.top),
          };
        }
        addTableToCanvas(parsed.name, { schema: parsed.schema, isCte: parsed.isCte, position });
      } catch {
        // Ignore malformed drag payload
      }
    },
    [addTableToCanvas],
  );

  const filteredTrayTables = useMemo(() => {
    const q = traySearch.trim().toLowerCase();
    if (!q) return availableTables;
    return availableTables.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        (t.schema && t.schema.toLowerCase().includes(q)),
    );
  }, [availableTables, traySearch]);

  const filteredTrayCtes = useMemo(() => {
    const q = traySearch.trim().toLowerCase();
    const named = ctes.filter((c) => c.name.trim());
    if (!q) return named;
    return named.filter((c) => c.name.toLowerCase().includes(q));
  }, [ctes, traySearch]);

  const flowNodes = useMemo<Node<QbTableNodeData, 'qbTable'>[]>(() => {
    return tables.map((tbl, idx) => ({
      id: tbl.uid,
      type: 'qbTable',
      position: {
        x: tbl.x ?? 28 + (idx % 3) * 290,
        y: tbl.y ?? 28 + Math.floor(idx / 3) * 210,
      },
      data: {
        table: tbl,
        columns: columnsByAlias.get(tbl.alias) ?? [],
        selectedColumns: selects
          .filter((s) => s.tableAlias === tbl.alias && !s.agg && !s.rawExpr)
          .map((s) => s.column),
        onToggleColumn: toggleColumnSelected,
        onToggleAllColumns: toggleAllColumns,
        onRenameAlias: renameTableAlias,
        onUpdateSubquerySql: updateSubquerySql,
        onRemoveTable: removeTable,
      },
    }));
  }, [
    columnsByAlias,
    removeTable,
    renameTableAlias,
    selects,
    tables,
    toggleAllColumns,
    toggleColumnSelected,
    updateSubquerySql,
  ]);

  const flowEdges = useMemo<Edge<QbJoinEdgeData, 'qbJoin'>[]>(() => {
    const uidByAlias = new Map(tables.map((t) => [t.alias, t.uid]));
    return joins
      .map((j) => {
        const source = j.sourceTableUid ?? uidByAlias.get(j.sourceAlias);
        const target = j.targetTableUid ?? uidByAlias.get(j.targetAlias);
        if (!source || !target) return null;
        return {
          id: j.uid,
          type: 'qbJoin',
          source,
          target,
          sourceHandle: j.sourceCol,
          targetHandle: j.targetCol,
          markerEnd: {
            type: MarkerType.ArrowClosed,
            width: 14,
            height: 14,
            color: JOIN_STROKE_COLORS[j.joinType],
          },
          data: {
            join: j,
            selected: selectedJoinUid === j.uid,
            onSelect: (uid: string) => setSelectedJoinUid(uid),
          },
        } as Edge<QbJoinEdgeData, 'qbJoin'>;
      })
      .filter((e): e is Edge<QbJoinEdgeData, 'qbJoin'> => e !== null);
  }, [joins, selectedJoinUid, tables]);

  const resolvedApplyLabel = applyLabel ?? (mode === 'view' ? '应用到视图 SQL' : '回填 SQL 编辑器');

  // Track first join edge per targetAlias so aria-label={`${targetAlias} JOIN 类型`} stays unique
  const firstJoinUidByTargetAlias = useMemo(() => {
    const map = new Map<string, string>();
    for (const j of joins) {
      if (!map.has(j.targetAlias)) map.set(j.targetAlias, j.uid);
    }
    return map;
  }, [joins]);

  return (
    <div className="db-qb-pane" aria-label="可视化查询创建工具">
      <div className="db-qb-body">
        {/* Top Action Toolbar */}
        <section className="db-qb-section">
          <header className="db-qb-section-head">
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <strong>{mode === 'view' ? '可视化视图查询画布' : '1. 可视化关系画布与表对象'}</strong>
              <Badge tone="info">{engine.toUpperCase()}</Badge>
              <span style={{ fontSize: '0.73rem', color: 'var(--muted)' }}>
                表 {tables.length} · JOIN {joins.length} · CTE {ctes.length} · 集合 {unions.length}
              </span>
            </div>

            <div className="db-toolbar-group" style={{ flexWrap: 'wrap' }}>
              {availableTables.length > 0 ? (
                <select
                  aria-label="选择要加入查询的表"
                  value={pickTableName}
                  onChange={(e) => setPickTableName(e.currentTarget.value)}
                >
                  <option value="">选择表…</option>
                  {availableTables.map((t) => (
                    <option key={`${t.schema ?? ''}.${t.name}`} value={t.name}>
                      {t.schema ? `${t.schema}.${t.name}` : t.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  aria-label="手动输入表名"
                  placeholder="输入表名，如 orders"
                  value={pickTableName}
                  onChange={(e) => setPickTableName(e.currentTarget.value)}
                />
              )}
              <button type="button" className="db-tb-btn is-primary" onClick={() => addTableToCanvas()}>
                <Plus size={13} aria-hidden="true" />添加表
              </button>
              <button
                type="button"
                className="db-tb-btn"
                onClick={() => addTableToCanvas(undefined, { isSubquery: true, subquerySql: 'SELECT id FROM users' })}
              >
                <Layers size={13} aria-hidden="true" />添加派生表
              </button>
              <button
                type="button"
                className="db-tb-btn"
                disabled={tables.length === 0}
                onClick={handleAutoLayout}
              >
                <LayoutGrid size={13} aria-hidden="true" />自动排布
              </button>
              <button
                type="button"
                className="db-tb-btn"
                aria-expanded={sqlImportOpen}
                onClick={() => setSqlImportOpen((v) => !v)}
              >
                {sqlImportOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                从 SQL 解析回画布
              </button>
              {initialSql?.trim() && tables.length === 0 && (
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => {
                    setImportSqlText(initialSql);
                    handleImportSql(initialSql);
                  }}
                >
                  <Upload size={12} aria-hidden="true" />导入初始 SQL
                </button>
              )}
              {tables.length > 0 && (
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => {
                    setTables([]);
                    setJoins([]);
                    setSelects([]);
                    setWheres([]);
                    setGroupBy([]);
                    setHaving('');
                    setOrders([]);
                    setUnions([]);
                    setSelectedJoinUid(null);
                  }}
                >
                  <Trash2 size={12} aria-hidden="true" />清空画布
                </button>
              )}
            </div>
          </header>

          {/* Collapsible SQL-to-Canvas Bidirectional Sync Bar */}
          {sqlImportOpen && (
            <div
              className="db-qb-import-bar"
              style={{
                display: 'grid',
                gap: 6,
                padding: 8,
                borderRadius: 6,
                border: '1px solid var(--divider, #263144)',
                background: 'var(--surface, #161b26)',
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>
                  支持解析 WITH / SELECT DISTINCT / 多表 JOIN / WHERE / GROUP BY / HAVING / ORDER BY / LIMIT / UNION
                </span>
                <div className="db-toolbar-group">
                  {initialSql?.trim() && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => {
                        setImportSqlText(initialSql);
                        handleImportSql(initialSql);
                      }}
                    >
                      <Upload size={12} aria-hidden="true" />一键导入初始 SQL
                    </button>
                  )}
                  {tables.length > 0 && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => setImportSqlText(generatedSql)}
                    >
                      载入当前生成 SQL
                    </button>
                  )}
                  <button
                    type="button"
                    className="db-tb-btn is-primary"
                    onClick={() => handleImportSql()}
                  >
                    <Wand2 size={12} aria-hidden="true" />解析到画布
                  </button>
                </div>
              </div>
              <textarea
                aria-label="待解析的 SQL"
                rows={4}
                placeholder="在此粘贴 SELECT / WITH / JOIN / UNION SQL 语句，点击「解析到画布」即可同步生成节点与连线…"
                value={importSqlText}
                onChange={(e) => setImportSqlText(e.currentTarget.value)}
                style={{
                  width: '100%',
                  fontFamily: 'var(--mono, monospace)',
                  fontSize: '0.76rem',
                  padding: '6px 8px',
                  borderRadius: 5,
                  border: '1px solid var(--line-control, #475569)',
                  background: 'var(--field, #0f141e)',
                  color: 'var(--text, #e2e8f0)',
                }}
              />
              {importFeedback && (
                <div
                  role={importFeedback.tone === 'error' ? 'alert' : 'status'}
                  style={{
                    fontSize: '0.74rem',
                    color:
                      importFeedback.tone === 'error'
                        ? 'var(--bad, #f87171)'
                        : importFeedback.tone === 'warn'
                          ? 'var(--warn, #f59e0b)'
                          : 'var(--good, #10b981)',
                  }}
                >
                  {importFeedback.text}
                </div>
              )}
            </div>
          )}

          {/* Split Canvas Area: Left Object Tray + Center ReactFlow Relation Canvas */}
          <div
            style={{
              display: 'flex',
              gap: 10,
              minHeight: 340,
              width: '100%',
              alignItems: 'stretch',
            }}
          >
            {/* Left Object Tray */}
            <aside
              aria-label="对象托盘"
              style={{
                width: 214,
                flexShrink: 0,
                display: 'flex',
                flexDirection: 'column',
                gap: 6,
                padding: 8,
                border: '1px solid var(--line, #334155)',
                borderRadius: 7,
                background: 'var(--surface, #161b26)',
                maxHeight: 380,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
                <Search size={13} aria-hidden="true" style={{ color: 'var(--muted)' }} />
                <input
                  aria-label="搜索表或视图"
                  placeholder="搜索表 / 视图 / CTE…"
                  value={traySearch}
                  onChange={(e) => setTraySearch(e.currentTarget.value)}
                  style={{
                    flex: 1,
                    minWidth: 0,
                    padding: '3px 6px',
                    fontSize: '0.75rem',
                    border: '1px solid var(--line-control, #475569)',
                    borderRadius: 5,
                    background: 'var(--field, #0f141e)',
                    color: 'var(--text, #e2e8f0)',
                  }}
                />
              </div>

              <div style={{ flex: 1, overflowY: 'auto', display: 'grid', gap: 4, alignContent: 'start' }}>
                {filteredTrayCtes.map((cte) => (
                  <div
                    key={cte.uid}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(
                        QB_DND_MIME,
                        JSON.stringify({ name: cte.name, isCte: true }),
                      );
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 4,
                      padding: '4px 6px',
                      borderRadius: 5,
                      border: '1px dashed var(--accent-line, #3b82f6)',
                      background: 'var(--field, #0f141e)',
                      fontSize: '0.74rem',
                      cursor: 'grab',
                    }}
                  >
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0 }}>
                      <GitBranch size={12} aria-hidden="true" />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {cte.name}
                      </span>
                    </span>
                    <button
                      type="button"
                      className="db-tb-btn"
                      aria-label={`将 CTE ${cte.name} 加入画布`}
                      onClick={() => addTableToCanvas(cte.name, { isCte: true })}
                      style={{ padding: '1px 6px', fontSize: '0.7rem' }}
                    >
                      加入画布
                    </button>
                  </div>
                ))}

                {filteredTrayTables.map((t) => (
                  <div
                    key={`${t.schema ?? ''}.${t.name}`}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData(
                        QB_DND_MIME,
                        JSON.stringify({ name: t.name, schema: t.schema }),
                      );
                      e.dataTransfer.effectAllowed = 'copy';
                    }}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 4,
                      padding: '4px 6px',
                      borderRadius: 5,
                      border: '1px solid var(--line, #334155)',
                      background: 'var(--field, #0f141e)',
                      fontSize: '0.74rem',
                      cursor: 'grab',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, flex: 1 }}>
                      <Database size={12} aria-hidden="true" style={{ flexShrink: 0, color: 'var(--muted)' }} />
                      <span
                        title={t.schema ? `${t.schema}.${t.name} (${t.columns.length} 列)` : `${t.name} (${t.columns.length} 列)`}
                        style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                      >
                        {t.name}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="db-tb-btn"
                      aria-label={`将 ${t.name} 加入画布`}
                      onClick={() => addTableToCanvas(t.name, { schema: t.schema })}
                      style={{ padding: '1px 6px', fontSize: '0.7rem', flexShrink: 0 }}
                    >
                      加入画布
                    </button>
                  </div>
                ))}

                {filteredTrayTables.length === 0 && filteredTrayCtes.length === 0 && (
                  <p style={{ margin: 0, padding: '8px 4px', fontSize: '0.73rem', color: 'var(--muted)' }}>
                    {availableTables.length === 0
                      ? '暂无元数据表列表，可在上方手动输入表名或从 SQL 导入。'
                      : '未找到匹配的表或视图。'}
                  </p>
                )}
              </div>
            </aside>

            {/* Center Interactive Canvas */}
            <div
              ref={canvasWrapRef}
              className="db-qb-canvas"
              aria-label="可视化查询关系画布"
              onDragOver={(e) => {
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
              }}
              onDrop={handleCanvasDrop}
              style={{
                flex: '1 1 0',
                minWidth: 0,
                width: '100%',
                minHeight: 340,
                height: 360,
                position: 'relative',
                border: '1px solid var(--line, #334155)',
                borderRadius: 7,
                background: 'var(--field, #0f141e)',
                overflow: 'hidden',
              }}
            >
              {tables.length === 0 && (
                <div
                  style={{
                    position: 'absolute',
                    inset: 0,
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    padding: 20,
                    textAlign: 'center',
                    pointerEvents: 'none',
                    zIndex: 2,
                    color: 'var(--muted, #94a3b8)',
                    fontSize: '0.8rem',
                  }}
                >
                  从左侧对象托盘拖拽表到此处、点击「加入画布」或从顶部添加表；拖拽任意两张表的列锚点即可自动创建 JOIN 连线。
                </div>
              )}

              {canMountReactFlow ? (
                <ReactFlow
                  nodes={flowNodes}
                  edges={flowEdges}
                  nodeTypes={QB_NODE_TYPES}
                  edgeTypes={QB_EDGE_TYPES}
                  onInit={(instance) => {
                    rfInstanceRef.current = instance;
                  }}
                  onNodesChange={handleNodesChange}
                  onConnect={handleConnect}
                  onEdgeClick={(_e, edge) => setSelectedJoinUid(edge.id)}
                  onPaneClick={() => setSelectedJoinUid(null)}
                  onError={(id) => {
                    // Suppress jsdom zero-dimension container warning (004)
                    if (id === '004') return;
                  }}
                  fitView={tables.length > 0}
                  proOptions={{ hideAttribution: true }}
                >
                  <Background gap={16} size={1} />
                  <Controls showInteractive={false} />
                </ReactFlow>
              ) : (
                <div
                  className="db-qb-table-cards"
                  style={{
                    padding: 10,
                    overflow: 'auto',
                    height: '100%',
                    display: 'grid',
                    gridTemplateColumns: 'repeat(auto-fill, minmax(230px, 1fr))',
                    gap: 10,
                    alignContent: 'start',
                  }}
                >
                  {flowNodes.map((node) => (
                    <QbTableCardBody key={node.id} data={node.data} withHandles={false} />
                  ))}
                </div>
              )}
            </div>
          </div>

          {/* JOIN Relationship Manager */}
          {tables.length >= 2 && (
            <div
              className="db-qb-join-manager"
              aria-label="JOIN 连线管理"
              style={{
                display: 'grid',
                gap: 6,
                padding: 8,
                borderRadius: 6,
                border: '1px solid var(--divider, #263144)',
                background: 'var(--surface, #161b26)',
              }}
            >
              <div className="db-qb-section-head">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
                  <Link2 size={13} aria-hidden="true" /> JOIN 关联条件（点击画布连线徽章或在此直接编辑）
                </span>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => {
                    const src = tables[0];
                    const dst = tables[tables.length - 1];
                    const srcCols = columnsByAlias.get(src.alias) ?? [{ name: 'id' }];
                    const dstCols = columnsByAlias.get(dst.alias) ?? [{ name: 'id' }];
                    const guessed = guessJoinColumns(src, srcCols, dst, dstCols);
                    const uid = nextUid('jn');
                    setJoins((prev) => [
                      ...prev,
                      {
                        uid,
                        sourceTableUid: src.uid,
                        targetTableUid: dst.uid,
                        sourceAlias: src.alias,
                        sourceCol: guessed.sourceCol,
                        targetAlias: dst.alias,
                        targetCol: guessed.targetCol,
                        joinType: 'INNER',
                      },
                    ]);
                    setSelectedJoinUid(uid);
                  }}
                >
                  <Plus size={12} aria-hidden="true" />添加 JOIN 连线
                </button>
              </div>

              {joins.length === 0 ? (
                <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
                  当前表之间无显式 JOIN 连线（默认以 CROSS JOIN 关联），可在画布拖拽列锚点或点击「添加 JOIN 连线」。
                </span>
              ) : (
                joins.map((edge, idx) => {
                  const isFirstForTarget = firstJoinUidByTargetAlias.get(edge.targetAlias) === edge.uid;
                  const targetCols = columnsByAlias.get(edge.targetAlias) ?? [{ name: 'id' }];
                  const sourceCols = columnsByAlias.get(edge.sourceAlias) ?? [{ name: 'id' }];
                  return (
                    <div
                      key={edge.uid}
                      className="db-qb-join-row"
                      style={{
                        padding: '4px 6px',
                        borderRadius: 5,
                        border:
                          selectedJoinUid === edge.uid
                            ? '1px solid var(--accent, #3b82f6)'
                            : '1px solid var(--line, #334155)',
                        background: 'var(--field, #0f141e)',
                      }}
                    >
                      <select
                        aria-label={isFirstForTarget ? `${edge.targetAlias} JOIN 类型` : `JOIN #${idx + 1} 类型`}
                        value={edge.joinType}
                        onChange={(e) => {
                          const jt = e.currentTarget.value as QbJoinType;
                          setJoins((prev) =>
                            prev.map((x) => (x.uid === edge.uid ? { ...x, joinType: jt, autoCreated: false } : x)),
                          );
                        }}
                      >
                        {QB_JOIN_TYPES.map((jt) => (
                          <option key={jt} value={jt}>
                            {jt} JOIN
                          </option>
                        ))}
                      </select>

                      <select
                        aria-label={isFirstForTarget ? `${edge.targetAlias} 源表` : `JOIN #${idx + 1} 源表`}
                        value={edge.sourceAlias}
                        onChange={(e) => {
                          const nextAlias = e.currentTarget.value;
                          const tbl = tables.find((t) => t.alias === nextAlias);
                          const nextCol = columnsByAlias.get(nextAlias)?.[0]?.name ?? 'id';
                          setJoins((prev) =>
                            prev.map((x) =>
                              x.uid === edge.uid
                                ? { ...x, sourceAlias: nextAlias, sourceTableUid: tbl?.uid, sourceCol: nextCol, autoCreated: false }
                                : x,
                            ),
                          );
                        }}
                      >
                        {tables.map((t) => (
                          <option key={t.alias} value={t.alias}>
                            {t.alias} ({t.tableName})
                          </option>
                        ))}
                      </select>

                      {edge.joinType !== 'CROSS' && (
                        <>
                          <span>ON</span>
                          <select
                            aria-label={isFirstForTarget ? `${edge.targetAlias} 左关联列` : `JOIN #${idx + 1} 左关联列`}
                            value={edge.sourceCol}
                            onChange={(e) => {
                              const col = e.currentTarget.value;
                              setJoins((prev) =>
                                prev.map((x) => (x.uid === edge.uid ? { ...x, sourceCol: col, autoCreated: false } : x)),
                              );
                            }}
                          >
                            {sourceCols.map((c) => (
                              <option key={c.name} value={c.name}>
                                {edge.sourceAlias}.{c.name}
                              </option>
                            ))}
                          </select>
                          <span>=</span>
                          <select
                            aria-label={isFirstForTarget ? `${edge.targetAlias} 目标表` : `JOIN #${idx + 1} 目标表`}
                            value={edge.targetAlias}
                            onChange={(e) => {
                              const nextAlias = e.currentTarget.value;
                              const tbl = tables.find((t) => t.alias === nextAlias);
                              const nextCol = columnsByAlias.get(nextAlias)?.[0]?.name ?? 'id';
                              setJoins((prev) =>
                                prev.map((x) =>
                                  x.uid === edge.uid
                                    ? { ...x, targetAlias: nextAlias, targetTableUid: tbl?.uid, targetCol: nextCol, autoCreated: false }
                                    : x,
                                ),
                              );
                            }}
                          >
                            {tables.map((t) => (
                              <option key={t.alias} value={t.alias}>
                                {t.alias} ({t.tableName})
                              </option>
                            ))}
                          </select>
                          <select
                            aria-label={isFirstForTarget ? `${edge.targetAlias} 右关联列` : `JOIN #${idx + 1} 右关联列`}
                            value={edge.targetCol}
                            onChange={(e) => {
                              const col = e.currentTarget.value;
                              setJoins((prev) =>
                                prev.map((x) => (x.uid === edge.uid ? { ...x, targetCol: col, autoCreated: false } : x)),
                              );
                            }}
                          >
                            {targetCols.map((c) => (
                              <option key={c.name} value={c.name}>
                                {edge.targetAlias}.{c.name}
                              </option>
                            ))}
                          </select>
                          <input
                            aria-label={isFirstForTarget ? `${edge.targetAlias} 自定义 ON 条件` : `JOIN #${idx + 1} 自定义 ON 条件`}
                            placeholder="自定义 ON 表达式（可选）"
                            value={edge.customOn ?? ''}
                            onChange={(e) => {
                              const val = e.currentTarget.value;
                              setJoins((prev) =>
                                prev.map((x) => (x.uid === edge.uid ? { ...x, customOn: val, autoCreated: false } : x)),
                              );
                            }}
                            style={{
                              flex: '1 1 140px',
                              minWidth: 120,
                              padding: '2px 6px',
                              border: '1px solid var(--line-control, #475569)',
                              borderRadius: 4,
                              background: 'var(--surface, #161b26)',
                              color: 'var(--text, #e2e8f0)',
                              fontFamily: 'var(--mono, monospace)',
                              fontSize: '0.73rem',
                            }}
                          />
                        </>
                      )}

                      <button
                        type="button"
                        className="db-icon-btn"
                        aria-label={`删除 JOIN ${edge.sourceAlias} -> ${edge.targetAlias}`}
                        onClick={() => {
                          setJoins((prev) => prev.filter((x) => x.uid !== edge.uid));
                          if (selectedJoinUid === edge.uid) setSelectedJoinUid(null);
                        }}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </section>

        {/* 2. Projection & Aggregates (SELECT) */}
        {tables.length > 0 && (
          <section className="db-qb-section">
            <header className="db-qb-section-head">
              <strong>2. 投影列与聚合函数 (SELECT)</strong>
              <div className="db-toolbar-group">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={distinct}
                    onChange={(e) => setDistinct(e.currentTarget.checked)}
                  />
                  DISTINCT 去重
                </label>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() =>
                    setSelects((prev) => [
                      ...prev,
                      {
                        uid: nextUid('sel'),
                        tableAlias: tables[0].alias,
                        column: '*',
                        agg: 'COUNT',
                        alias: 'total_count',
                      },
                    ])
                  }
                >
                  <Plus size={12} aria-hidden="true" />添加聚合列
                </button>
              </div>
            </header>
            <div className="db-qb-list">
              {selects.map((sel, idx) => {
                const cols = columnsByAlias.get(sel.tableAlias) ?? [];
                return (
                  <div key={sel.uid} className="db-filter-row">
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label={`上移投影列 ${idx + 1}`}
                      disabled={idx === 0}
                      onClick={() => moveSelectField(sel.uid, -1)}
                    >
                      <ArrowUp size={12} aria-hidden="true" />
                    </button>
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label={`下移投影列 ${idx + 1}`}
                      disabled={idx === selects.length - 1}
                      onClick={() => moveSelectField(sel.uid, 1)}
                    >
                      <ArrowDown size={12} aria-hidden="true" />
                    </button>
                    <select
                      aria-label="投影表别名"
                      value={sel.tableAlias}
                      onChange={(e) => {
                        const a = e.currentTarget.value;
                        const nextCol = columnsByAlias.get(a)?.[0]?.name ?? '*';
                        setSelects((p) =>
                          p.map((x) =>
                            x.uid === sel.uid ? { ...x, tableAlias: a, column: nextCol, rawExpr: undefined } : x,
                          ),
                        );
                      }}
                    >
                      {tables.map((t) => (
                        <option key={t.alias} value={t.alias}>
                          {t.alias} ({t.tableName})
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="投影列"
                      value={sel.column}
                      onChange={(e) => {
                        const c = e.currentTarget.value;
                        setSelects((p) =>
                          p.map((x) => (x.uid === sel.uid ? { ...x, column: c, rawExpr: undefined } : x)),
                        );
                      }}
                    >
                      <option value="*">*</option>
                      {cols.map((c) => (
                        <option key={c.name} value={c.name}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="聚合函数"
                      value={sel.agg}
                      onChange={(e) => {
                        const fn = e.currentTarget.value as QbAggFn;
                        setSelects((p) => p.map((x) => (x.uid === sel.uid ? { ...x, agg: fn } : x)));
                      }}
                    >
                      <option value="">无聚合</option>
                      <option value="COUNT">COUNT</option>
                      <option value="SUM">SUM</option>
                      <option value="AVG">AVG</option>
                      <option value="MIN">MIN</option>
                      <option value="MAX">MAX</option>
                    </select>
                    <input
                      aria-label="列别名"
                      placeholder="AS 别名（可选）"
                      value={sel.alias}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setSelects((p) => p.map((x) => (x.uid === sel.uid ? { ...x, alias: v } : x)));
                      }}
                    />
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label="移除投影列"
                      onClick={() => setSelects((p) => p.filter((x) => x.uid !== sel.uid))}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 3. WHERE, GROUP BY / HAVING, ORDER BY / LIMIT */}
        {tables.length > 0 && (
          <div className="db-qb-two-col">
            <section className="db-qb-section">
              <header className="db-qb-section-head">
                <strong>3. WHERE 筛选条件</strong>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() =>
                    setWheres((p) => [
                      ...p,
                      {
                        uid: nextUid('wh'),
                        logic: 'AND',
                        columnRef: allColumnRefs[0] ?? `${tables[0].alias}.id`,
                        op: '=',
                        value: '',
                      },
                    ])
                  }
                >
                  <Plus size={12} aria-hidden="true" />添加条件
                </button>
              </header>
              {wheres.map((w, idx) => (
                <div key={w.uid} className="db-filter-row">
                  {idx > 0 && (
                    <select
                      aria-label="WHERE 逻辑连接符"
                      value={w.logic}
                      onChange={(e) => {
                        const v = e.currentTarget.value as 'AND' | 'OR';
                        setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, logic: v } : x)));
                      }}
                    >
                      <option value="AND">AND</option>
                      <option value="OR">OR</option>
                    </select>
                  )}
                  <select
                    aria-label="WHERE 列"
                    value={w.columnRef}
                    onChange={(e) => {
                      const v = e.currentTarget.value;
                      setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, columnRef: v } : x)));
                    }}
                  >
                    {allColumnRefs.map((r) => (
                      <option key={r} value={r}>
                        {r}
                      </option>
                    ))}
                  </select>
                  <select
                    aria-label="WHERE 操作符"
                    value={w.op}
                    onChange={(e) => {
                      const v = e.currentTarget.value as QbWhereOp;
                      setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, op: v } : x)));
                    }}
                  >
                    {QB_WHERE_OPS.map((op) => (
                      <option key={op} value={op}>
                        {op}
                      </option>
                    ))}
                  </select>
                  {w.op !== 'IS NULL' && w.op !== 'IS NOT NULL' && (
                    <input
                      aria-label="WHERE 值"
                      placeholder={w.op === 'IN' || w.op === 'NOT IN' ? '逗号分隔值，如 paid, shipped' : '值或 :param'}
                      value={w.value}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, value: v } : x)));
                      }}
                    />
                  )}
                  <button
                    type="button"
                    className="db-icon-btn"
                    aria-label="移除 WHERE 条件"
                    onClick={() => setWheres((p) => p.filter((x) => x.uid !== w.uid))}
                  >
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </section>

            <section className="db-qb-section">
              <header className="db-qb-section-head">
                <strong>4. GROUP BY / HAVING / ORDER BY / LIMIT</strong>
              </header>
              <div className="db-qb-subblock">
                <span className="db-field-label">GROUP BY 分组列</span>
                <div className="db-qb-col-chips">
                  {allColumnRefs.slice(0, 24).map((ref) => (
                    <label key={ref} className="db-qb-col-chip">
                      <input
                        type="checkbox"
                        checked={groupBy.includes(ref)}
                        onChange={() => toggleGroupBy(ref)}
                      />
                      <span>{ref}</span>
                    </label>
                  ))}
                </div>
                <input
                  aria-label="HAVING 条件"
                  placeholder="HAVING 表达式（可选），如 COUNT(*) > 1"
                  value={having}
                  onChange={(e) => setHaving(e.currentTarget.value)}
                />
              </div>

              <div className="db-qb-subblock">
                <div className="db-qb-section-head">
                  <span className="db-field-label">ORDER BY 与 LIMIT</span>
                  <button
                    type="button"
                    className="db-tb-btn"
                    onClick={() =>
                      setOrders((p) => [
                        ...p,
                        {
                          uid: nextUid('ord'),
                          columnRef: allColumnRefs[0] ?? `${tables[0].alias}.id`,
                          direction: 'DESC',
                        },
                      ])
                    }
                  >
                    <Plus size={12} aria-hidden="true" />添加排序
                  </button>
                </div>
                {orders.map((o) => (
                  <div key={o.uid} className="db-filter-row">
                    <select
                      aria-label="排序列"
                      value={o.columnRef}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setOrders((p) => p.map((x) => (x.uid === o.uid ? { ...x, columnRef: v } : x)));
                      }}
                    >
                      {allColumnRefs.map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                    <select
                      aria-label="排序方向"
                      value={o.direction}
                      onChange={(e) => {
                        const v = e.currentTarget.value as 'ASC' | 'DESC';
                        setOrders((p) => p.map((x) => (x.uid === o.uid ? { ...x, direction: v } : x)));
                      }}
                    >
                      <option value="ASC">升序 (ASC)</option>
                      <option value="DESC">降序 (DESC)</option>
                    </select>
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label="移除排序"
                      onClick={() => setOrders((p) => p.filter((x) => x.uid !== o.uid))}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
                <label className="db-qb-limit-row">
                  <span>
                    {engine === 'mssql'
                      ? 'TOP 行数上限'
                      : engine === 'oracle' || engine === 'oceanbase_oracle'
                        ? 'FETCH FIRST 行数上限'
                        : 'LIMIT 行数上限'}
                  </span>
                  <input
                    type="number"
                    min={0}
                    aria-label="LIMIT 行数"
                    value={limit}
                    placeholder="留空不限制"
                    onChange={(e) => setLimit(e.currentTarget.value)}
                  />
                </label>
              </div>
            </section>
          </div>
        )}

        {/* 5. CTE (WITH) / Subqueries & UNION Set Operations */}
        <div className="db-qb-two-col">
          {/* CTE / Subquery Panel */}
          <section className="db-qb-section db-qb-subquery-panel" aria-label="CTE 与子查询面板">
            <header className="db-qb-section-head">
              <strong>5. CTE (WITH) 与子查询</strong>
              <div className="db-toolbar-group">
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() =>
                    setCtes((prev) => [
                      ...prev,
                      {
                        uid: nextUid('cte'),
                        name: `cte_${prev.length + 1}`,
                        recursive: false,
                        sql: availableTables[0]
                          ? `SELECT * FROM ${quoteIdent(availableTables[0].name, engine)}`
                          : 'SELECT 1 AS id',
                      },
                    ])
                  }
                >
                  <Plus size={12} aria-hidden="true" />添加 CTE
                </button>
              </div>
            </header>

            {ctes.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--muted)' }}>
                可定义命名 CTE（WITH cte_name AS (SELECT ...)）并直接引用到画布，或点击顶部「添加派生表」在 FROM 中使用子查询。
              </p>
            ) : (
              <div className="db-qb-list">
                {ctes.map((cte, idx) => (
                  <div
                    key={cte.uid}
                    style={{
                      display: 'grid',
                      gap: 6,
                      padding: 8,
                      borderRadius: 6,
                      border: '1px solid var(--line, #334155)',
                      background: 'var(--surface, #161b26)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                      <input
                        aria-label={`CTE 名称 #${idx + 1}`}
                        placeholder="CTE 名称，如 active_orders"
                        value={cte.name}
                        onChange={(e) => {
                          const v = e.currentTarget.value;
                          setCtes((prev) => prev.map((x) => (x.uid === cte.uid ? { ...x, name: v } : x)));
                        }}
                        style={{
                          flex: '1 1 120px',
                          padding: '3px 6px',
                          border: '1px solid var(--line-control, #475569)',
                          borderRadius: 4,
                          background: 'var(--field, #0f141e)',
                          color: 'var(--text, #e2e8f0)',
                          fontFamily: 'var(--mono, monospace)',
                          fontSize: '0.76rem',
                        }}
                      />
                      <label className="rd-check" style={{ fontSize: '0.74rem' }}>
                        <input
                          type="checkbox"
                          aria-label={`CTE 递归 #${idx + 1}`}
                          checked={!!cte.recursive}
                          onChange={(e) => {
                            const checked = e.currentTarget.checked;
                            setCtes((prev) => prev.map((x) => (x.uid === cte.uid ? { ...x, recursive: checked } : x)));
                          }}
                        />
                        RECURSIVE
                      </label>
                      <button
                        type="button"
                        className="db-tb-btn"
                        disabled={!cte.name.trim()}
                        onClick={() => addTableToCanvas(cte.name.trim(), { isCte: true })}
                      >
                        引用到画布
                      </button>
                      <button
                        type="button"
                        className="db-icon-btn"
                        aria-label={`移除 CTE #${idx + 1}`}
                        onClick={() => setCtes((prev) => prev.filter((x) => x.uid !== cte.uid))}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </div>
                    <textarea
                      aria-label={`CTE SQL #${idx + 1}`}
                      rows={2}
                      placeholder="SELECT id, name FROM ..."
                      value={cte.sql}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setCtes((prev) => prev.map((x) => (x.uid === cte.uid ? { ...x, sql: v } : x)));
                      }}
                      style={{
                        width: '100%',
                        fontFamily: 'var(--mono, monospace)',
                        fontSize: '0.74rem',
                        padding: '5px 7px',
                        borderRadius: 4,
                        border: '1px solid var(--line-control, #475569)',
                        background: 'var(--field, #0f141e)',
                        color: 'var(--text, #e2e8f0)',
                      }}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* UNION / Set Operations Panel */}
          <section className="db-qb-section db-qb-union-panel" aria-label="UNION 集合运算面板">
            <header className="db-qb-section-head">
              <strong>6. UNION / 集合运算</strong>
              <button
                type="button"
                className="db-tb-btn"
                onClick={() =>
                  setUnions((prev) => [
                    ...prev,
                    { uid: nextUid('uni'), operator: 'UNION ALL', sql: 'SELECT id FROM archive_table' },
                  ])
                }
              >
                <Plus size={12} aria-hidden="true" />添加集合分支
              </button>
            </header>

            {unions.length === 0 ? (
              <p style={{ margin: 0, fontSize: '0.75rem', color: 'var(--muted)' }}>
                支持追加一个或多个 UNION / UNION ALL / INTERSECT / EXCEPT 查询分支。
              </p>
            ) : (
              <div className="db-qb-list">
                {unions.map((branch, idx) => (
                  <div
                    key={branch.uid}
                    style={{
                      display: 'grid',
                      gap: 6,
                      padding: 8,
                      borderRadius: 6,
                      border: '1px solid var(--line, #334155)',
                      background: 'var(--surface, #161b26)',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                      <select
                        aria-label={`集合运算类型 #${idx + 1}`}
                        value={branch.operator}
                        onChange={(e) => {
                          const op = e.currentTarget.value as QbSetOp;
                          setUnions((prev) => prev.map((x) => (x.uid === branch.uid ? { ...x, operator: op } : x)));
                        }}
                        style={{
                          padding: '2px 6px',
                          border: '1px solid var(--line-control, #475569)',
                          borderRadius: 4,
                          background: 'var(--field, #0f141e)',
                          color: 'var(--text, #e2e8f0)',
                          fontSize: '0.75rem',
                        }}
                      >
                        {QB_SET_OPS.map((op) => (
                          <option key={op} value={op}>
                            {op}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        className="db-icon-btn"
                        aria-label={`移除集合分支 #${idx + 1}`}
                        onClick={() => setUnions((prev) => prev.filter((x) => x.uid !== branch.uid))}
                      >
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </div>
                    <textarea
                      aria-label={`集合分支 SQL #${idx + 1}`}
                      rows={2}
                      placeholder="SELECT ... FROM ..."
                      value={branch.sql}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setUnions((prev) => prev.map((x) => (x.uid === branch.uid ? { ...x, sql: v } : x)));
                      }}
                      style={{
                        width: '100%',
                        fontFamily: 'var(--mono, monospace)',
                        fontSize: '0.74rem',
                        padding: '5px 7px',
                        borderRadius: 4,
                        border: '1px solid var(--line-control, #475569)',
                        background: 'var(--field, #0f141e)',
                        color: 'var(--text, #e2e8f0)',
                      }}
                    />
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* Live SQL Preview & Actions */}
      <div className="db-qb-preview">
        <div className="db-qb-preview-head">
          <span>
            <Code2 size={13} aria-hidden="true" /> 实时生成 SQL（{engine.toUpperCase()} 方言）
          </span>
          <div className="db-toolbar-group">
            {onCopySql && (
              <button
                type="button"
                className="db-tb-btn"
                disabled={tables.length === 0}
                onClick={() => onCopySql(generatedSql)}
              >
                <Copy size={13} aria-hidden="true" />复制 SQL
              </button>
            )}
            <button
              type="button"
              className={`db-tb-btn${!onRunSql && mode === 'view' ? ' is-primary' : ''}`}
              disabled={tables.length === 0}
              onClick={() => onApplySql(generatedSql)}
            >
              <Wand2 size={13} aria-hidden="true" />
              {resolvedApplyLabel}
            </button>
            {onRunSql ? (
              <button
                type="button"
                className="db-tb-btn is-primary"
                disabled={tables.length === 0}
                onClick={() => onRunSql(generatedSql)}
              >
                <Play size={13} aria-hidden="true" />直接执行
              </button>
            ) : (
              mode !== 'view' && (
                <button
                  type="button"
                  className="db-tb-btn is-primary"
                  disabled={tables.length === 0}
                  onClick={() => onApplySql(generatedSql, true)}
                >
                  <Play size={13} aria-hidden="true" />回填并运行
                </button>
              )
            )}
          </div>
        </div>
        <pre className="db-ddl-pre" aria-label="可视化生成的 SQL">
          {generatedSql}
        </pre>
      </div>
    </div>
  );
}
