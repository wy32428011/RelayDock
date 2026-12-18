import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity, AlertCircle, AlertTriangle, ArrowDown, ArrowLeftRight, ArrowUp, ArrowUpDown,
  BarChart3, BookMarked, BookmarkPlus, Check, CheckCircle2, ChevronDown, ChevronRight, Code2,
  Columns3, Copy, Download, Edit3, FileDown, FileUp, GitBranch, GitCompareArrows, History,
  Info, Layers, Lock, Pin, PinOff, Play, Plus, RotateCcw, Save, Search, Sparkles, Square,
  Table2, Trash2, TreePine, Wand2, X,
} from 'lucide-react';
import { Compartment, EditorState, StateEffect, StateField } from '@codemirror/state';
import type { Range } from '@codemirror/state';
import { Decoration, drawSelection, EditorView, highlightActiveLine, hoverTooltip, keymap, lineNumbers } from '@codemirror/view';
import type { DecorationSet, Tooltip } from '@codemirror/view';
import { bracketMatching, defaultHighlightStyle, foldGutter, foldKeymap, syntaxHighlighting } from '@codemirror/language';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import { highlightSelectionMatches, searchKeymap } from '@codemirror/search';
import { autocompletion } from '@codemirror/autocomplete';
import { MariaSQL, MySQL, PostgreSQL, SQLite, StandardSQL, sql as sqlLang } from '@codemirror/lang-sql';
import type { SQLNamespace } from '@codemirror/lang-sql';
import { json as jsonLang } from '@codemirror/lang-json';
import { useVirtualizer } from '@tanstack/react-virtual';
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
  DbQueryHistoryItem,
  DbQueryNoticeEventData,
  DbQueryProfileResult,
  DbQueryResultMeta,
  DbQuerySnippet,
  DbSessionSummary,
  DbSqlDiagnostic,
  DbSqlDiagnosticSeverity,
} from '@relaydock/protocol';
import { extractFaultCode, faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import { VisualQueryBuilder } from './query-builder';
import type { DbBiSeedFromSql } from './types';
import {
  bindNamedSqlParams,
  cellDisplaySummary,
  cellToPlainText,
  DB_ENV_META,
  extractCurrentStatement,
  extractNamedSqlParams,
  getEngineMeta,
  isDangerousConfirmationError,
  isLobRef,
  sanitizeDefaultFileName,
  serializeRowsToCsv,
  serializeRowsToInsertSql,
  serializeRowsToJson,
  serializeRowsToTsv,
  type BoundSqlParamValue,
} from './utils';

type ResultExportFormat = 'csv' | 'json' | 'tsv' | 'sql';

interface ResultSetState {
  id: string;
  runSeq: number;
  executionId: string;
  resultIndex: number;
  label: string;
  executedAt: string;
  sqlSnippet: string;
  pinned: boolean;
  meta: DbQueryResultMeta;
  rows: DbCellValue[][];
  cursorId?: string;
  hasMore: boolean;
  totalRowsHint?: number;
  edits: Record<number, Record<number, DbCellValue>>;
}

interface MappedDiagnostic {
  diag: DbSqlDiagnostic;
  from: number;
  to: number;
}

interface DiagnosticsFieldState {
  items: MappedDiagnostic[];
  decorations: DecorationSet;
}

export interface SideBySideDiffRow {
  leftLineNo?: number;
  leftText?: string;
  leftKind: 'equal' | 'del' | 'empty';
  rightLineNo?: number;
  rightText?: string;
  rightKind: 'equal' | 'add' | 'empty';
}

export interface SideBySideDiffResult {
  rows: SideBySideDiffRow[];
  addedCount: number;
  removedCount: number;
  unchangedCount: number;
}

const LINT_DEBOUNCE_MS = 450;
const TRANSPOSE_PAGE_SIZE = 50;

const setDiagnosticsEffect = StateEffect.define<DbSqlDiagnostic[]>();

function diagClassForSeverity(severity: DbSqlDiagnosticSeverity): string {
  switch (severity) {
    case 'error':
      return 'db-cm-diag-error';
    case 'warning':
      return 'db-cm-diag-warning';
    default:
      return 'db-cm-diag-info';
  }
}

function severityLabel(severity: DbSqlDiagnosticSeverity): string {
  switch (severity) {
    case 'error':
      return '错误';
    case 'warning':
      return '警告';
    default:
      return '提示';
  }
}

function diagToDocRange(doc: EditorState['doc'], d: DbSqlDiagnostic): { from: number; to: number } | null {
  if (doc.length === 0 || doc.lines === 0) return null;
  const startLineNum = Math.min(Math.max(1, Math.floor(d.startLine || 1)), doc.lines);
  const endLineNum = Math.min(Math.max(startLineNum, Math.floor(d.endLine || startLineNum)), doc.lines);
  const sLine = doc.line(startLineNum);
  const eLine = doc.line(endLineNum);
  const startColOffset = Math.max(0, Math.floor((d.startCol || 1) - 1));
  const endColOffset = d.endCol && d.endCol > 0 ? Math.floor(d.endCol - 1) : startColOffset + 1;

  let from = Math.min(sLine.to, sLine.from + startColOffset);
  let to = Math.min(eLine.to, eLine.from + endColOffset);
  if (to <= from) {
    to = Math.min(doc.length, from + 1);
  }
  if (to <= from && doc.length > 0) {
    from = Math.max(0, doc.length - 1);
    to = doc.length;
  }
  return from < to ? { from, to } : null;
}

const diagnosticsField = StateField.define<DiagnosticsFieldState>({
  create() {
    return { items: [], decorations: Decoration.none };
  },
  update(value, tr) {
    let nextDiagnostics: DbSqlDiagnostic[] | undefined;
    for (const effect of tr.effects) {
      if (effect.is(setDiagnosticsEffect)) {
        nextDiagnostics = effect.value;
      }
    }
    if (nextDiagnostics !== undefined) {
      const items: MappedDiagnostic[] = [];
      for (const diag of nextDiagnostics) {
        const range = diagToDocRange(tr.state.doc, diag);
        if (range) {
          items.push({ diag, from: range.from, to: range.to });
        }
      }
      items.sort((a, b) => a.from - b.from || a.to - b.to);
      const ranges: Range<Decoration>[] = items.map((item) =>
        Decoration.mark({
          class: diagClassForSeverity(item.diag.severity),
          attributes: {
            'data-diag-code': item.diag.code,
            'data-diag-severity': item.diag.severity,
          },
        }).range(item.from, item.to),
      );
      return {
        items,
        decorations: Decoration.set(ranges, true),
      };
    }

    if (tr.docChanged && value.items.length > 0) {
      const nextItems: MappedDiagnostic[] = [];
      for (const item of value.items) {
        const from = tr.changes.mapPos(item.from, 1);
        const to = tr.changes.mapPos(item.to, -1);
        if (from < to) {
          nextItems.push({ ...item, from, to });
        }
      }
      return {
        items: nextItems,
        decorations: value.decorations.map(tr.changes),
      };
    }

    return value;
  },
  provide: (field) => EditorView.decorations.from(field, (val) => val.decorations),
});

const diagnosticHoverTooltip = hoverTooltip((view, pos): Tooltip | null => {
  const { items } = view.state.field(diagnosticsField);
  const matched = items.filter((item) => pos >= item.from && pos <= item.to);
  if (matched.length === 0) return null;

  let minFrom = matched[0].from;
  let maxTo = matched[0].to;
  for (const item of matched) {
    if (item.from < minFrom) minFrom = item.from;
    if (item.to > maxTo) maxTo = item.to;
  }

  return {
    pos: minFrom,
    end: maxTo,
    above: true,
    create() {
      const dom = document.createElement('div');
      dom.className = 'db-cm-diag-tooltip';
      dom.style.maxWidth = '400px';
      dom.style.padding = '7px 10px';
      dom.style.borderRadius = '6px';
      dom.style.fontSize = '12px';
      dom.style.lineHeight = '1.45';
      dom.style.display = 'grid';
      dom.style.gap = '6px';

      for (const { diag } of matched) {
        const block = document.createElement('div');
        block.style.display = 'grid';
        block.style.gap = '2px';

        const header = document.createElement('div');
        header.style.display = 'flex';
        header.style.alignItems = 'center';
        header.style.gap = '6px';
        header.style.fontWeight = '600';

        const sev = document.createElement('span');
        sev.textContent = severityLabel(diag.severity);
        sev.style.color = diag.severity === 'error'
          ? '#ef4444'
          : diag.severity === 'warning'
            ? '#f59e0b'
            : '#3b82f6';
        header.appendChild(sev);

        const code = document.createElement('code');
        code.textContent = diag.code;
        header.appendChild(code);

        const msg = document.createElement('div');
        msg.textContent = diag.message;

        block.appendChild(header);
        block.appendChild(msg);

        if (diag.suggestion) {
          const sug = document.createElement('div');
          sug.style.opacity = '0.85';
          sug.textContent = `建议：${diag.suggestion}`;
          block.appendChild(sug);
        }

        dom.appendChild(block);
      }

      return { dom };
    },
  };
});

/** Pure frontend LCS side-by-side line diff with quadratic-size protection. */
export function computeSideBySideLineDiff(leftText: string, rightText: string): SideBySideDiffResult {
  const leftLines = leftText === '' ? [] : leftText.replace(/\r\n/g, '\n').split('\n');
  const rightLines = rightText === '' ? [] : rightText.replace(/\r\n/g, '\n').split('\n');

  type Op =
    | { kind: 'equal'; leftLineNo: number; leftText: string; rightLineNo: number; rightText: string }
    | { kind: 'del'; leftLineNo: number; leftText: string }
    | { kind: 'add'; rightLineNo: number; rightText: string };

  const ops: Op[] = [];

  // Trim shared prefix and suffix first to speed up large SQL scripts
  let prefix = 0;
  const minLen = Math.min(leftLines.length, rightLines.length);
  while (prefix < minLen && leftLines[prefix] === rightLines[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < leftLines.length - prefix
    && suffix < rightLines.length - prefix
    && leftLines[leftLines.length - 1 - suffix] === rightLines[rightLines.length - 1 - suffix]
  ) {
    suffix++;
  }

  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: 'equal', leftLineNo: i + 1, leftText: leftLines[i], rightLineNo: i + 1, rightText: rightLines[i] });
  }

  const midLeft = leftLines.slice(prefix, leftLines.length - suffix);
  const midRight = rightLines.slice(prefix, rightLines.length - suffix);
  const m = midLeft.length;
  const n = midRight.length;

  if (m === 0 && n === 0) {
    // Nothing in middle
  } else if (m * n <= 400_000) {
    const stride = n + 1;
    const dp = new Int32Array((m + 1) * stride);
    for (let i = m - 1; i >= 0; i--) {
      const rowOffset = i * stride;
      const nextRowOffset = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j--) {
        if (midLeft[i] === midRight[j]) {
          dp[rowOffset + j] = dp[nextRowOffset + j + 1] + 1;
        } else {
          const down = dp[nextRowOffset + j];
          const right = dp[rowOffset + j + 1];
          dp[rowOffset + j] = down >= right ? down : right;
        }
      }
    }

    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midLeft[i] === midRight[j]) {
        ops.push({
          kind: 'equal',
          leftLineNo: prefix + i + 1,
          leftText: midLeft[i],
          rightLineNo: prefix + j + 1,
          rightText: midRight[j],
        });
        i++;
        j++;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        ops.push({ kind: 'del', leftLineNo: prefix + i + 1, leftText: midLeft[i] });
        i++;
      } else {
        ops.push({ kind: 'add', rightLineNo: prefix + j + 1, rightText: midRight[j] });
        j++;
      }
    }
    while (i < m) {
      ops.push({ kind: 'del', leftLineNo: prefix + i + 1, leftText: midLeft[i] });
      i++;
    }
    while (j < n) {
      ops.push({ kind: 'add', rightLineNo: prefix + j + 1, rightText: midRight[j] });
      j++;
    }
  } else {
    // Bounded fallback for gigantic scripts
    for (let i = 0; i < m; i++) {
      ops.push({ kind: 'del', leftLineNo: prefix + i + 1, leftText: midLeft[i] });
    }
    for (let j = 0; j < n; j++) {
      ops.push({ kind: 'add', rightLineNo: prefix + j + 1, rightText: midRight[j] });
    }
  }

  for (let s = 0; s < suffix; s++) {
    const li = leftLines.length - suffix + s;
    const ri = rightLines.length - suffix + s;
    ops.push({ kind: 'equal', leftLineNo: li + 1, leftText: leftLines[li], rightLineNo: ri + 1, rightText: rightLines[ri] });
  }

  // Pair contiguous del/add blocks side-by-side
  const rows: SideBySideDiffRow[] = [];
  let addedCount = 0;
  let removedCount = 0;
  let unchangedCount = 0;

  let idx = 0;
  while (idx < ops.length) {
    const op = ops[idx];
    if (op.kind === 'equal') {
      unchangedCount++;
      rows.push({
        leftLineNo: op.leftLineNo,
        leftText: op.leftText,
        leftKind: 'equal',
        rightLineNo: op.rightLineNo,
        rightText: op.rightText,
        rightKind: 'equal',
      });
      idx++;
      continue;
    }

    const dels: Array<{ lineNo: number; text: string }> = [];
    const adds: Array<{ lineNo: number; text: string }> = [];
    while (idx < ops.length && ops[idx].kind !== 'equal') {
      const cur = ops[idx];
      if (cur.kind === 'del') {
        dels.push({ lineNo: cur.leftLineNo, text: cur.leftText });
        removedCount++;
      } else if (cur.kind === 'add') {
        adds.push({ lineNo: cur.rightLineNo, text: cur.rightText });
        addedCount++;
      }
      idx++;
    }
    const pairLen = Math.max(dels.length, adds.length);
    for (let k = 0; k < pairLen; k++) {
      const d = dels[k];
      const a = adds[k];
      rows.push({
        leftLineNo: d?.lineNo,
        leftText: d?.text,
        leftKind: d ? 'del' : 'empty',
        rightLineNo: a?.lineNo,
        rightText: a?.text,
        rightKind: a ? 'add' : 'empty',
      });
    }
  }

  return { rows, addedCount, removedCount, unchangedCount };
}

function compareCellValues(a: DbCellValue, b: DbCellValue, direction: 'asc' | 'desc'): number {
  const aNull = a === null || a === undefined;
  const bNull = b === null || b === undefined;
  if (aNull && bNull) return 0;
  if (aNull) return 1;
  if (bNull) return -1;

  const mult = direction === 'asc' ? 1 : -1;
  if (typeof a === 'number' && typeof b === 'number') {
    return (a - b) * mult;
  }
  const aText = cellToPlainText(a);
  const bText = cellToPlainText(b);
  const aNum = aText.trim() !== '' ? Number(aText) : Number.NaN;
  const bNum = bText.trim() !== '' ? Number(bText) : Number.NaN;
  if (Number.isFinite(aNum) && Number.isFinite(bNum)) {
    return (aNum - bNum) * mult;
  }
  return aText.localeCompare(bText, undefined, { numeric: true, sensitivity: 'base' }) * mult;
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

function formatDurationMsFromSec(sec: number): string {
  const ms = sec * 1000;
  if (ms >= 100) return `${ms.toFixed(1)} ms`;
  if (ms >= 1) return `${ms.toFixed(2)} ms`;
  return `${ms.toFixed(3)} ms`;
}

function isKeyStatusDeltaMetric(name: string): boolean {
  return /^(Handler_read_|Created_tmp_|Sort_|Select_|Innodb_buffer_pool_|Table_locks_)/i.test(name);
}

function ExplainPlanTreeNode({ node, depth = 0, maxCost }: { node: DbExplainNode; depth?: number; maxCost: number }) {
  const [expanded, setExpanded] = useState(true);
  const fullScan = isFullTableScanNode(node);
  const highCost = typeof node.cost === 'number' && (node.cost >= 1000 || (maxCost >= 200 && node.cost >= maxCost * 0.7));
  const hasChildren = Boolean(node.children && node.children.length > 0);

  const hasSharedBuffers = (
    node.sharedHitBlocks !== undefined
    || node.sharedReadBlocks !== undefined
    || node.sharedDirtiedBlocks !== undefined
    || node.sharedWrittenBlocks !== undefined
  );
  const hasTempBuffers = node.tempReadBlocks !== undefined || node.tempWrittenBlocks !== undefined;
  const bufferTotal = (node.sharedHitBlocks ?? 0) + (node.sharedReadBlocks ?? 0);
  const hitRatioPct = hasSharedBuffers && bufferTotal > 0
    ? ((node.sharedHitBlocks ?? 0) / bufferTotal) * 100
    : undefined;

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
          {node.loops !== undefined && <span>循环次数: <code>{node.loops}</code></span>}
          {node.extra && <span className="db-muted-chip">{node.extra}</span>}
        </div>
        {(hasSharedBuffers || hasTempBuffers || node.filter || node.rowsRemovedByFilter !== undefined) && (
          <div
            className="db-explain-node-meta"
            style={{ marginTop: '4px', rowGap: '4px', flexWrap: 'wrap' }}
          >
            {node.sharedHitBlocks !== undefined && <span>Shared Hit: <code>{node.sharedHitBlocks}</code></span>}
            {node.sharedReadBlocks !== undefined && <span>Shared Read: <code>{node.sharedReadBlocks}</code></span>}
            {node.sharedDirtiedBlocks !== undefined && <span>Shared Dirtied: <code>{node.sharedDirtiedBlocks}</code></span>}
            {node.sharedWrittenBlocks !== undefined && <span>Shared Written: <code>{node.sharedWrittenBlocks}</code></span>}
            {hitRatioPct !== undefined && (
              <span>缓存命中率: <code>{hitRatioPct.toFixed(1)}%</code></span>
            )}
            {node.tempReadBlocks !== undefined && <span>Temp Read: <code>{node.tempReadBlocks}</code></span>}
            {node.tempWrittenBlocks !== undefined && <span>Temp Written: <code>{node.tempWrittenBlocks}</code></span>}
            {node.filter && <span>过滤条件: <code>{node.filter}</code></span>}
            {node.rowsRemovedByFilter !== undefined && <span>过滤移除行数: <code>{node.rowsRemovedByFilter}</code></span>}
          </div>
        )}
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

function ProfileResultPanel({
  profile,
  onCopyRaw,
}: {
  profile: DbQueryProfileResult;
  onCopyRaw: (text: string) => void;
}) {
  const totalStageSec = useMemo(
    () => profile.stages.reduce((sum, s) => sum + Math.max(0, s.durationSec), 0),
    [profile.stages],
  );

  const sortedStatusDelta = useMemo(() => {
    const entries = Object.entries(profile.statusDelta ?? {});
    return entries.sort(([aKey], [bKey]) => {
      const aHot = isKeyStatusDeltaMetric(aKey) ? 0 : 1;
      const bHot = isKeyStatusDeltaMetric(bKey) ? 0 : 1;
      if (aHot !== bHot) return aHot - bHot;
      return aKey.localeCompare(bKey);
    });
  }, [profile.statusDelta]);

  const maxExplainCost = useMemo(
    () => (profile.explainNodes?.length ? findMaxExplainCost(profile.explainNodes) : 0),
    [profile.explainNodes],
  );

  return (
    <div
      className="db-profile-panel"
      aria-label="性能剖析面板"
      style={{ display: 'grid', gap: '12px', padding: '10px', alignContent: 'start' }}
    >
      {/* Top Summary Metrics */}
      <div
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: '10px 16px',
          padding: '8px 10px',
          borderRadius: '6px',
          border: '1px solid var(--divider)',
          background: 'var(--surface-raised)',
          fontSize: '0.8rem',
        }}
      >
        <Badge tone="info">{getEngineMeta(profile.engine).label}</Badge>
        <span>总耗时：<strong>{profile.elapsedMs} ms</strong></span>
        {profile.planningTimeMs !== undefined && (
          <span>规划耗时：<strong>{profile.planningTimeMs} ms</strong></span>
        )}
        {profile.executionTimeMs !== undefined && (
          <span>执行耗时：<strong>{profile.executionTimeMs} ms</strong></span>
        )}
        {profile.stages.length > 0 && (
          <span className="db-muted-chip">剖析阶段：{profile.stages.length} 项</span>
        )}
        {sortedStatusDelta.length > 0 && (
          <span className="db-muted-chip">状态计数器变化：{sortedStatusDelta.length} 项</span>
        )}
      </div>

      {/* MySQL Stages Horizontal Bar Chart + Detail Table */}
      {profile.stages.length > 0 && (
        <section style={{ display: 'grid', gap: '8px' }} aria-label="MySQL 阶段耗时分布">
          <strong style={{ fontSize: '0.8rem' }}>执行阶段耗时占比</strong>
          <div style={{ display: 'grid', gap: '6px' }}>
            {profile.stages.map((stage, idx) => {
              const pct = totalStageSec > 0 ? (Math.max(0, stage.durationSec) / totalStageSec) * 100 : 0;
              return (
                <div
                  key={`${stage.status}-${idx}`}
                  className="db-profile-stage-bar"
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'minmax(140px, 220px) minmax(120px, 1fr) 92px 58px',
                    alignItems: 'center',
                    gap: '8px',
                    fontSize: '0.76rem',
                  }}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={stage.status}>
                    {stage.status}
                  </span>
                  <div
                    style={{
                      height: '12px',
                      borderRadius: '4px',
                      background: 'var(--chrome)',
                      overflow: 'hidden',
                      border: '1px solid var(--divider)',
                    }}
                  >
                    <div
                      style={{
                        width: `${Math.min(100, Math.max(pct, stage.durationSec > 0 ? 1.5 : 0))}%`,
                        height: '100%',
                        background: pct >= 40 ? '#ef4444' : pct >= 15 ? '#f59e0b' : 'var(--accent)',
                        borderRadius: '3px',
                      }}
                    />
                  </div>
                  <code style={{ textAlign: 'right' }}>{formatDurationMsFromSec(stage.durationSec)}</code>
                  <span style={{ textAlign: 'right', color: 'var(--muted)' }}>{pct.toFixed(1)}%</span>
                </div>
              );
            })}
          </div>

          <div style={{ overflowX: 'auto' }}>
            <table className="db-mini-table" style={{ width: '100%', borderCollapse: 'collapse', fontSize: '0.75rem' }}>
              <thead>
                <tr>
                  <th>状态</th>
                  <th>耗时</th>
                  <th>占比</th>
                  <th>CPU User / System</th>
                  <th>上下文切换 (自愿/非自愿)</th>
                  <th>块 I/O (读/写)</th>
                  <th>源码函数</th>
                </tr>
              </thead>
              <tbody>
                {profile.stages.map((stage, idx) => {
                  const pct = totalStageSec > 0 ? (Math.max(0, stage.durationSec) / totalStageSec) * 100 : 0;
                  const cpuText = stage.cpuUserSec !== undefined || stage.cpuSystemSec !== undefined
                    ? `${(stage.cpuUserSec ?? 0).toFixed(6)}s / ${(stage.cpuSystemSec ?? 0).toFixed(6)}s`
                    : '—';
                  const ctxText = stage.contextVoluntary !== undefined || stage.contextInvoluntary !== undefined
                    ? `${stage.contextVoluntary ?? 0} / ${stage.contextInvoluntary ?? 0}`
                    : '—';
                  const bioText = stage.blockOpsIn !== undefined || stage.blockOpsOut !== undefined
                    ? `${stage.blockOpsIn ?? 0} / ${stage.blockOpsOut ?? 0}`
                    : '—';
                  return (
                    <tr key={`${stage.status}-row-${idx}`}>
                      <td>{stage.status}</td>
                      <td><code>{formatDurationMsFromSec(stage.durationSec)}</code> ({stage.durationSec.toFixed(6)}s)</td>
                      <td>{pct.toFixed(1)}%</td>
                      <td><code>{cpuText}</code></td>
                      <td><code>{ctxText}</code></td>
                      <td><code>{bioText}</code></td>
                      <td><code>{stage.sourceFunction || '—'}</code></td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Status Delta Counter Cards */}
      {sortedStatusDelta.length > 0 && (
        <section style={{ display: 'grid', gap: '8px' }} aria-label="会话状态计数器差值">
          <strong style={{ fontSize: '0.8rem' }}>关键计数器差值 (Status Delta)</strong>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))',
              gap: '8px',
            }}
          >
            {sortedStatusDelta.map(([metric, delta]) => {
              const hot = isKeyStatusDeltaMetric(metric);
              return (
                <div
                  key={metric}
                  style={{
                    padding: '7px 9px',
                    borderRadius: '6px',
                    border: hot ? '1px solid var(--accent-line)' : '1px solid var(--divider)',
                    background: 'var(--field)',
                    display: 'grid',
                    gap: '2px',
                  }}
                >
                  <span className="db-muted-chip" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }} title={metric}>
                    {metric}
                  </span>
                  <strong style={{ fontFamily: 'var(--mono)', fontSize: '0.9rem' }}>
                    {delta > 0 ? `+${delta}` : String(delta)}
                  </strong>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* PG / Structured Explain Nodes with Buffers & Loops */}
      {profile.explainNodes && profile.explainNodes.length > 0 && (
        <section style={{ display: 'grid', gap: '8px' }} aria-label="性能剖析执行计划树">
          <strong style={{ fontSize: '0.8rem' }}>执行计划与缓冲区 I/O 树 (EXPLAIN ANALYZE / BUFFERS)</strong>
          <ul className="db-explain-tree-list">
            {profile.explainNodes.map((node) => (
              <ExplainPlanTreeNode key={node.id} node={node} maxCost={maxExplainCost} />
            ))}
          </ul>
        </section>
      )}

      {/* Raw Output Collapsible */}
      {profile.rawText && (
        <details>
          <summary style={{ cursor: 'pointer', fontSize: '0.78rem', fontWeight: 600 }}>
            原始剖析输出 (Raw)
          </summary>
          <div style={{ display: 'grid', gap: '6px', marginTop: '6px' }}>
            <div>
              <button
                type="button"
                className="db-tb-btn"
                onClick={() => onCopyRaw(profile.rawText ?? '')}
              >
                <Copy size={12} aria-hidden="true" />复制原始输出
              </button>
            </div>
            <pre className="db-ddl-pre">{profile.rawText}</pre>
          </div>
        </details>
      )}
    </div>
  );
}

interface SqlResultGridProps {
  resultSet: ResultSetState;
  engine: DbEngine;
  readOnly: boolean;
  savingResult: boolean;
  onTogglePin: () => void;
  onSaveEdits: () => void;
  onFetchMore: () => void;
  onEditCell: (origRowIndex: number, colIndex: number, nextValue: string) => void;
  onExportFile: (format: ResultExportFormat, rows: DbCellValue[][]) => void;
  onCopyFormatted: (format: ResultExportFormat, rows: DbCellValue[][]) => void;
  onGenerateChart?: (rows: DbCellValue[][]) => void;
}

function SqlResultGrid({
  resultSet,
  readOnly,
  savingResult,
  onTogglePin,
  onSaveEdits,
  onFetchMore,
  onEditCell,
  onExportFile,
  onCopyFormatted,
  onGenerateChart,
}: SqlResultGridProps) {
  const [viewMode, setViewMode] = useState<'table' | 'transpose'>('table');
  const [searchText, setSearchText] = useState('');
  const [sortSpec, setSortSpec] = useState<{ colIndex: number; dir: 'asc' | 'desc' } | null>(null);
  const [exportFormat, setExportFormat] = useState<ResultExportFormat>('csv');
  const [transposePage, setTransposePage] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  // Reset per-view pagination when search/sort/tab changes
  useEffect(() => {
    setTransposePage(0);
  }, [resultSet.id, searchText, sortSpec]);

  const effectiveRows = useMemo(() => {
    return resultSet.rows.map((row, origIndex) => {
      const rowEdit = resultSet.edits[origIndex];
      const cells = rowEdit
        ? row.map((val, ci) => (ci in rowEdit ? rowEdit[ci] : val))
        : row;
      return { origIndex, cells };
    });
  }, [resultSet.edits, resultSet.rows]);

  const filteredAndSorted = useMemo(() => {
    const needle = searchText.trim().toLowerCase();
    const filtered = needle
      ? effectiveRows.filter(({ cells }) =>
          cells.some((val) => {
            if (val === null || val === undefined) return 'null'.includes(needle);
            return cellToPlainText(val).toLowerCase().includes(needle);
          }),
        )
      : effectiveRows;

    if (!sortSpec) return filtered;
    const { colIndex, dir } = sortSpec;
    return [...filtered].sort((a, b) => compareCellValues(a.cells[colIndex], b.cells[colIndex], dir));
  }, [effectiveRows, searchText, sortSpec]);

  const exportedRows = useMemo(
    () => filteredAndSorted.map((item) => item.cells),
    [filteredAndSorted],
  );

  const rowVirtualizer = useVirtualizer({
    count: filteredAndSorted.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 30,
    overscan: 12,
    initialRect: { width: 900, height: 360 },
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const renderedVirtualRows = virtualItems.length > 0
    ? virtualItems
    : filteredAndSorted.slice(0, 80).map((_, idx) => ({
        index: idx,
        start: idx * 30,
        size: 30,
        key: idx,
      }));

  function toggleSort(colIndex: number) {
    setSortSpec((prev) => {
      if (!prev || prev.colIndex !== colIndex) return { colIndex, dir: 'asc' };
      if (prev.dir === 'asc') return { colIndex, dir: 'desc' };
      return null;
    });
  }

  const totalTransposePages = Math.max(1, Math.ceil(filteredAndSorted.length / TRANSPOSE_PAGE_SIZE));
  const safeTransposePage = Math.min(transposePage, totalTransposePages - 1);
  const transposeSlice = filteredAndSorted.slice(
    safeTransposePage * TRANSPOSE_PAGE_SIZE,
    (safeTransposePage + 1) * TRANSPOSE_PAGE_SIZE,
  );

  const formatLabelMap: Record<ResultExportFormat, string> = {
    csv: 'CSV',
    json: 'JSON',
    tsv: 'TSV',
    sql: 'INSERT SQL',
  };

  const dirtyEditCount = Object.keys(resultSet.edits).length;

  return (
    <div className="db-res-grid-wrap">
      <div className="db-res-grid-bar" style={{ flexWrap: 'wrap' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', flexWrap: 'wrap' }}>
          <span>
            {searchText.trim()
              ? `匹配 ${filteredAndSorted.length} / ${resultSet.rows.length} 行`
              : `共 ${resultSet.rows.length} 行`}
          </span>
          {resultSet.pinned && <Badge tone="info">已固定</Badge>}
          {resultSet.meta.editable && resultSet.meta.editableTable && !readOnly && (
            <Badge tone="good">含主键，可回写编辑 ({resultSet.meta.editableTable.table})</Badge>
          )}
          {sortSpec && (
            <span className="db-muted-chip">
              排序：{resultSet.meta.columns[sortSpec.colIndex]?.name} ({sortSpec.dir === 'asc' ? '升序' : '降序'})
            </span>
          )}
        </span>

        <div className="db-toolbar-group" style={{ flexWrap: 'wrap' }}>
          <label className="rd-search db-inline-search" style={{ minWidth: '150px' }}>
            <Search size={12} aria-hidden="true" />
            <input
              aria-label="结果集快速搜索"
              placeholder="筛选结果行…"
              value={searchText}
              onChange={(e) => setSearchText(e.currentTarget.value)}
            />
            {searchText && (
              <button
                type="button"
                className="db-icon-btn"
                aria-label="清空结果集搜索"
                onClick={() => setSearchText('')}
              >
                <X size={11} aria-hidden="true" />
              </button>
            )}
          </label>

          <div className="db-toolbar-group" role="tablist" aria-label="结果集展示模式">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'table'}
              className={`db-tb-btn${viewMode === 'table' ? ' is-active' : ''}`}
              onClick={() => setViewMode('table')}
              title="常规表格视图"
            >
              <Table2 size={13} aria-hidden="true" /><span>表格</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'transpose'}
              className={`db-tb-btn${viewMode === 'transpose' ? ' is-active' : ''}`}
              onClick={() => setViewMode('transpose')}
              title="行列转置视图（宽表逐列核对）"
            >
              <Columns3 size={13} aria-hidden="true" /><span>转置</span>
            </button>
          </div>

          <button
            type="button"
            className={`db-tb-btn${resultSet.pinned ? ' is-active' : ''}`}
            onClick={onTogglePin}
            title={resultSet.pinned ? '取消固定结果集' : '固定结果集（下次执行 SQL 时保留）'}
          >
            {resultSet.pinned ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
            <span>{resultSet.pinned ? '取消固定' : '固定结果'}</span>
          </button>

          {dirtyEditCount > 0 && (
            <button
              type="button"
              className="db-tb-btn is-primary"
              disabled={savingResult}
              onClick={onSaveEdits}
            >
              {savingResult ? <Spinner /> : <Save size={13} aria-hidden="true" />}
              保存回写 ({dirtyEditCount})
            </button>
          )}
          {resultSet.hasMore && resultSet.cursorId && (
            <button type="button" className="db-tb-btn" onClick={onFetchMore}>
              加载更多行
            </button>
          )}
          {onGenerateChart && resultSet.meta.columns.length > 0 && (
            <button
              type="button"
              className="db-tb-btn is-primary"
              title="将当前 SQL 与结果集字段一键带入 BI 仪表板生成可视化图表"
              onClick={() => onGenerateChart(exportedRows)}
            >
              <BarChart3 size={13} aria-hidden="true" />生成图表
            </button>
          )}

          <select
            aria-label="结果集导出格式"
            className="db-tb-select"
            value={exportFormat}
            onChange={(e) => setExportFormat(e.currentTarget.value as ResultExportFormat)}
          >
            <option value="csv">CSV</option>
            <option value="json">JSON</option>
            <option value="tsv">TSV</option>
            <option value="sql">INSERT SQL</option>
          </select>
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => onExportFile(exportFormat, exportedRows)}
            title={`将当前筛选/排序后的结果集导出为 ${formatLabelMap[exportFormat]} 文件`}
          >
            <Download size={13} aria-hidden="true" /><span>导出文件</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => onCopyFormatted(exportFormat, exportedRows)}
            title={`复制当前结果集为 ${formatLabelMap[exportFormat]}`}
          >
            <Copy size={13} aria-hidden="true" /><span>复制 {formatLabelMap[exportFormat]}</span>
          </button>
        </div>
      </div>

      {viewMode === 'table' ? (
        <div className="db-grid-scroll" ref={scrollRef}>
          <table className="db-data-table">
            <thead>
              <tr>
                <th className="db-row-num-th">#</th>
                {resultSet.meta.columns.map((col, ci) => {
                  const isSorted = sortSpec?.colIndex === ci;
                  return (
                    <th
                      key={`${col.name}-${ci}`}
                      aria-sort={isSorted ? (sortSpec.dir === 'asc' ? 'ascending' : 'descending') : 'none'}
                    >
                      <button
                        type="button"
                        className="db-col-header-btn"
                        onClick={() => toggleSort(ci)}
                        title={`按 ${col.name} 本地排序`}
                      >
                        <span>{col.name}</span>
                        <small className="db-col-type">{col.dbType}</small>
                        {isSorted ? (
                          sortSpec.dir === 'asc'
                            ? <ArrowUp size={11} aria-hidden="true" />
                            : <ArrowDown size={11} aria-hidden="true" />
                        ) : (
                          <ArrowUpDown size={11} aria-hidden="true" style={{ opacity: 0.35 }} />
                        )}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {filteredAndSorted.length === 0 ? (
                <tr>
                  <td colSpan={resultSet.meta.columns.length + 1} className="db-empty-cell">
                    {searchText.trim() ? '无匹配筛选条件的结果行。' : '查询未返回任何数据行。'}
                  </td>
                </tr>
              ) : (
                <>
                  {renderedVirtualRows[0] && renderedVirtualRows[0].start > 0 && (
                    <tr aria-hidden="true">
                      <td
                        colSpan={resultSet.meta.columns.length + 1}
                        style={{ height: renderedVirtualRows[0].start, padding: 0, border: 0 }}
                      />
                    </tr>
                  )}
                  {renderedVirtualRows.map((vRow) => {
                    const entry = filteredAndSorted[vRow.index];
                    if (!entry) return null;
                    const { origIndex, cells } = entry;
                    const isDirty = Boolean(resultSet.edits[origIndex]);
                    return (
                      <tr key={`${origIndex}-${vRow.index}`} data-index={vRow.index} className={isDirty ? 'is-dirty' : undefined}>
                        <td className="db-row-num-td">{origIndex + 1}</td>
                        {cells.map((currentVal, ci) => {
                          const editableCell = Boolean(resultSet.meta.editable && !readOnly && !isLobRef(currentVal));
                          return (
                            <td key={ci}>
                              {editableCell ? (
                                <input
                                  className="db-inline-res-input"
                                  aria-label={`结果行 ${origIndex + 1} 列 ${resultSet.meta.columns[ci]?.name ?? ci}`}
                                  value={currentVal === null ? '' : String(currentVal)}
                                  placeholder={currentVal === null ? 'NULL' : ''}
                                  onChange={(e) => onEditCell(origIndex, ci, e.currentTarget.value)}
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
                    );
                  })}
                  {renderedVirtualRows.length > 0 && (
                    <tr aria-hidden="true">
                      <td
                        colSpan={resultSet.meta.columns.length + 1}
                        style={{
                          height: Math.max(
                            0,
                            rowVirtualizer.getTotalSize()
                              - ((renderedVirtualRows[renderedVirtualRows.length - 1]?.start ?? 0)
                                + (renderedVirtualRows[renderedVirtualRows.length - 1]?.size ?? 30)),
                          ),
                          padding: 0,
                          border: 0,
                        }}
                      />
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="db-grid-scroll" aria-label="结果集转置视图容器">
          {totalTransposePages > 1 && (
            <div className="db-res-grid-bar" style={{ background: 'var(--chrome)' }}>
              <span className="db-muted-chip">
                转置窗口：第 {safeTransposePage * TRANSPOSE_PAGE_SIZE + 1} –{' '}
                {Math.min((safeTransposePage + 1) * TRANSPOSE_PAGE_SIZE, filteredAndSorted.length)} 行（共 {filteredAndSorted.length} 行）
              </span>
              <div className="db-toolbar-group">
                <button
                  type="button"
                  className="db-tb-btn"
                  disabled={safeTransposePage <= 0}
                  onClick={() => setTransposePage((p) => Math.max(0, p - 1))}
                >
                  上一批行
                </button>
                <button
                  type="button"
                  className="db-tb-btn"
                  disabled={safeTransposePage >= totalTransposePages - 1}
                  onClick={() => setTransposePage((p) => Math.min(totalTransposePages - 1, p + 1))}
                >
                  下一批行
                </button>
              </div>
            </div>
          )}
          <table className="db-data-table" aria-label="结果集转置视图">
            <thead>
              <tr>
                <th>字段名</th>
                <th>类型</th>
                {transposeSlice.map((entry, idx) => (
                  <th key={`row-col-${entry.origIndex}-${idx}`}>行 {entry.origIndex + 1}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {resultSet.meta.columns.length === 0 ? (
                <tr>
                  <td colSpan={2 + transposeSlice.length} className="db-empty-cell">无可转置的字段。</td>
                </tr>
              ) : (
                resultSet.meta.columns.map((col, ci) => (
                  <tr key={`${col.name}-tr-${ci}`}>
                    <th>{col.name}</th>
                    <td><small className="db-col-type">{col.dbType}</small></td>
                    {transposeSlice.map((entry, idx) => {
                      const cellVal = entry.cells[ci] ?? null;
                      return (
                        <td key={`${entry.origIndex}-${idx}-${ci}`}>
                          {cellVal === null ? <span className="db-null-tag">NULL</span> : cellDisplaySummary(cellVal)}
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function ResultSetCompareModal({
  resultSets,
  onDismiss,
}: {
  resultSets: ResultSetState[];
  onDismiss: () => void;
}) {
  const defaultLeft = resultSets.find((r) => r.pinned)?.id ?? resultSets[0]?.id ?? '';
  const defaultRight = resultSets.find((r) => r.id !== defaultLeft)?.id ?? resultSets[resultSets.length - 1]?.id ?? '';
  const [leftId, setLeftId] = useState(defaultLeft);
  const [rightId, setRightId] = useState(defaultRight);
  const [onlyDiffs, setOnlyDiffs] = useState(false);

  const leftRs = resultSets.find((r) => r.id === leftId);
  const rightRs = resultSets.find((r) => r.id === rightId);

  const comparison = useMemo(() => {
    if (!leftRs || !rightRs) return null;
    const leftColNames = leftRs.meta.columns.map((c) => c.name);
    const rightColNames = rightRs.meta.columns.map((c) => c.name);
    const allColumns = Array.from(new Set([...leftColNames, ...rightColNames]));
    const leftIdxMap = new Map(leftColNames.map((name, i) => [name, i]));
    const rightIdxMap = new Map(rightColNames.map((name, i) => [name, i]));
    const maxRows = Math.max(leftRs.rows.length, rightRs.rows.length);

    let diffRowCount = 0;
    const rows: Array<{
      rowIndex: number;
      hasDiff: boolean;
      cells: Array<{ col: string; leftVal: string; rightVal: string; changed: boolean }>;
    }> = [];

    const cap = Math.min(maxRows, 200);
    for (let r = 0; r < cap; r++) {
      let hasDiff = false;
      const cells = allColumns.map((col) => {
        const li = leftIdxMap.get(col);
        const ri = rightIdxMap.get(col);
        const lv = li !== undefined && r < leftRs.rows.length ? cellDisplaySummary(leftRs.rows[r][li]) : '—';
        const rv = ri !== undefined && r < rightRs.rows.length ? cellDisplaySummary(rightRs.rows[r][ri]) : '—';
        const changed = lv !== rv;
        if (changed) hasDiff = true;
        return { col, leftVal: lv, rightVal: rv, changed };
      });
      if (hasDiff) diffRowCount++;
      rows.push({ rowIndex: r, hasDiff, cells });
    }
    return { allColumns, rows, diffRowCount, totalCompared: cap, truncated: maxRows > cap };
  }, [leftRs, rightRs]);

  const visibleRows = comparison
    ? (onlyDiffs ? comparison.rows.filter((r) => r.hasDiff) : comparison.rows)
    : [];

  return (
    <Modal
      title="查询结果集对比"
      description="对比已固定结果集与新查询结果的行数、列结构及单元格差异。"
      onDismiss={onDismiss}
      className="db-wide-modal"
    >
      <div className="rd-dialog-body" style={{ display: 'grid', gap: '10px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '10px' }}>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <span>左侧结果集</span>
            <select
              aria-label="左侧对比结果集"
              className="db-tb-select"
              value={leftId}
              onChange={(e) => setLeftId(e.currentTarget.value)}
            >
              {resultSets.map((rs) => (
                <option key={rs.id} value={rs.id}>
                  {rs.pinned ? '[已固定] ' : ''}{rs.label} ({rs.rows.length} 行 · {rs.executedAt})
                </option>
              ))}
            </select>
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}>
            <span>右侧结果集</span>
            <select
              aria-label="右侧对比结果集"
              className="db-tb-select"
              value={rightId}
              onChange={(e) => setRightId(e.currentTarget.value)}
            >
              {resultSets.map((rs) => (
                <option key={rs.id} value={rs.id}>
                  {rs.pinned ? '[已固定] ' : ''}{rs.label} ({rs.rows.length} 行 · {rs.executedAt})
                </option>
              ))}
            </select>
          </label>
          <label className="db-inline-mini-check">
            <input type="checkbox" checked={onlyDiffs} onChange={(e) => setOnlyDiffs(e.currentTarget.checked)} />
            <span>仅显示差异行</span>
          </label>
        </div>

        {leftRs && rightRs && comparison && (
          <>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', fontSize: '0.78rem' }}>
              <Badge tone="neutral">左侧：{leftRs.rows.length} 行 / {leftRs.meta.columns.length} 列</Badge>
              <Badge tone="info">右侧：{rightRs.rows.length} 行 / {rightRs.meta.columns.length} 列</Badge>
              <Badge tone={comparison.diffRowCount > 0 ? 'warn' : 'good'}>
                差异行：{comparison.diffRowCount} / {comparison.totalCompared}
              </Badge>
              {comparison.truncated && <span className="db-muted-chip">仅预览前 200 行差异</span>}
            </div>

            <div style={{ maxHeight: '360px', overflow: 'auto', border: '1px solid var(--divider)', borderRadius: '6px' }}>
              <table className="db-data-table">
                <thead>
                  <tr>
                    <th className="db-row-num-th">#</th>
                    {comparison.allColumns.map((col) => <th key={col}>{col}</th>)}
                  </tr>
                </thead>
                <tbody>
                  {visibleRows.length === 0 ? (
                    <tr>
                      <td colSpan={comparison.allColumns.length + 1} className="db-empty-cell">
                        {onlyDiffs ? '两个结果集在比对范围内完全一致。' : '无可比对数据行。'}
                      </td>
                    </tr>
                  ) : (
                    visibleRows.map((row) => (
                      <tr key={row.rowIndex}>
                        <td className="db-row-num-td">{row.rowIndex + 1}</td>
                        {row.cells.map((cell) => (
                          <td
                            key={cell.col}
                            style={cell.changed ? { background: 'rgba(245, 158, 11, 0.16)', fontWeight: 600 } : undefined}
                          >
                            {cell.changed ? `${cell.leftVal} → ${cell.rightVal}` : cell.leftVal}
                          </td>
                        ))}
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </>
        )}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button primary" onClick={onDismiss}>关闭</button>
      </footer>
    </Modal>
  );
}

function SqlHistoryDiffModal({
  api,
  connectionId,
  currentSql,
  onLoadToEditor,
  onDismiss,
}: {
  api: Bridge;
  connectionId: string;
  currentSql: string;
  onLoadToEditor: (sqlText: string) => void;
  onDismiss: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [historyItems, setHistoryItems] = useState<DbQueryHistoryItem[]>([]);
  const [leftKey, setLeftKey] = useState<string>('__current__');
  const [rightKey, setRightKey] = useState<string>('');

  useEffect(() => {
    let live = true;
    setLoading(true);
    setLoadError('');
    api.call('db.query.history.list', { connectionId, limit: 50 })
      .then((items) => {
        if (!live) return;
        const list = Array.isArray(items) ? items : [];
        setHistoryItems(list);
        if (list.length > 0) {
          setRightKey(list[0].id);
        }
      })
      .catch((cause) => {
        if (live) setLoadError(faultText(cause));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => { live = false; };
  }, [api, connectionId]);

  const resolveSql = useCallback((key: string): string => {
    if (key === '__current__') return currentSql;
    return historyItems.find((item) => item.id === key)?.sqlPreview ?? '';
  }, [currentSql, historyItems]);

  const leftSql = resolveSql(leftKey);
  const rightSql = resolveSql(rightKey);

  const diff = useMemo(
    () => computeSideBySideLineDiff(leftSql, rightSql),
    [leftSql, rightSql],
  );

  function formatHistoryOption(item: DbQueryHistoryItem): string {
    const statusTag = item.status === 'succeeded' ? '成功' : item.status === 'failed' ? '失败' : '取消';
    const snippet = item.sqlPreview.replace(/\s+/g, ' ').slice(0, 48);
    return `[${item.executedAt}] (${statusTag} · ${item.elapsedMs}ms) ${snippet}`;
  }

  return (
    <Modal
      title="SQL 历史版本对比 (Diff)"
      description="选择任意两条 SQL 历史记录或当前编辑器内容进行逐行 LCS 增删并排对比。"
      onDismiss={onDismiss}
      className="db-wide-modal"
    >
      <div className="rd-dialog-body" style={{ display: 'grid', gap: '10px' }}>
        {loadError && <Notice tone="error">{loadError}</Notice>}
        {loading ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px', padding: '16px' }}>
            <Spinner /><span>正在加载 SQL 执行历史…</span>
          </div>
        ) : (
          <>
            <div style={{ display: 'grid', gridTemplateColumns: '1fr auto 1fr', gap: '8px', alignItems: 'end' }}>
              <label style={{ display: 'grid', gap: '4px', fontSize: '0.78rem' }}>
                <span>左侧版本</span>
                <select
                  aria-label="左侧对比 SQL"
                  className="db-tb-select"
                  value={leftKey}
                  onChange={(e) => setLeftKey(e.currentTarget.value)}
                >
                  <option value="__current__">当前编辑器 SQL</option>
                  {historyItems.map((item) => (
                    <option key={item.id} value={item.id}>{formatHistoryOption(item)}</option>
                  ))}
                </select>
              </label>

              <button
                type="button"
                className="db-tb-btn"
                title="交换左右对比版本"
                aria-label="交换左右对比版本"
                onClick={() => {
                  const prevLeft = leftKey;
                  setLeftKey(rightKey || '__current__');
                  setRightKey(prevLeft);
                }}
              >
                <ArrowLeftRight size={14} aria-hidden="true" />
              </button>

              <label style={{ display: 'grid', gap: '4px', fontSize: '0.78rem' }}>
                <span>右侧版本</span>
                <select
                  aria-label="右侧对比 SQL"
                  className="db-tb-select"
                  value={rightKey}
                  onChange={(e) => setRightKey(e.currentTarget.value)}
                >
                  {historyItems.length === 0 && <option value="">（暂无执行历史）</option>}
                  {historyItems.map((item) => (
                    <option key={item.id} value={item.id}>{formatHistoryOption(item)}</option>
                  ))}
                  <option value="__current__">当前编辑器 SQL</option>
                </select>
              </label>
            </div>

            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', fontSize: '0.76rem' }}>
              <Badge tone="good">+{diff.addedCount} 新增行</Badge>
              <Badge tone="error">-{diff.removedCount} 删除行</Badge>
              <Badge tone="neutral">{diff.unchangedCount} 相同行</Badge>
            </div>

            <div
              className="db-sql-diff-grid"
              aria-label="SQL 逐行对比视图"
              style={{
                display: 'grid',
                gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr)',
                border: '1px solid var(--divider)',
                borderRadius: '6px',
                overflow: 'auto',
                maxHeight: '360px',
                fontFamily: 'var(--mono)',
                fontSize: '0.77rem',
                background: 'var(--field)',
              }}
            >
              {diff.rows.length === 0 ? (
                <div style={{ gridColumn: '1 / -1', padding: '16px', textAlign: 'center', color: 'var(--muted)' }}>
                  两侧 SQL 内容均为空。
                </div>
              ) : (
                diff.rows.map((row, idx) => (
                  <div
                    key={idx}
                    style={{ display: 'contents' }}
                  >
                    <div
                      data-diff-side="left"
                      data-diff-kind={row.leftKind}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '36px 18px minmax(0, 1fr)',
                        padding: '2px 6px',
                        borderBottom: '1px solid var(--divider)',
                        borderRight: '1px solid var(--divider)',
                        background: row.leftKind === 'del'
                          ? 'rgba(239, 68, 68, 0.16)'
                          : row.leftKind === 'empty'
                            ? 'var(--chrome)'
                            : 'transparent',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                      }}
                    >
                      <span style={{ color: 'var(--quiet)', userSelect: 'none' }}>{row.leftLineNo ?? ''}</span>
                      <span style={{ color: row.leftKind === 'del' ? '#ef4444' : 'var(--quiet)', fontWeight: 700 }}>
                        {row.leftKind === 'del' ? '-' : ' '}
                      </span>
                      <span>{row.leftText ?? ''}</span>
                    </div>
                    <div
                      data-diff-side="right"
                      data-diff-kind={row.rightKind}
                      style={{
                        display: 'grid',
                        gridTemplateColumns: '36px 18px minmax(0, 1fr)',
                        padding: '2px 6px',
                        borderBottom: '1px solid var(--divider)',
                        background: row.rightKind === 'add'
                          ? 'rgba(34, 197, 94, 0.16)'
                          : row.rightKind === 'empty'
                            ? 'var(--chrome)'
                            : 'transparent',
                        whiteSpace: 'pre-wrap',
                        wordBreak: 'break-all',
                      }}
                    >
                      <span style={{ color: 'var(--quiet)', userSelect: 'none' }}>{row.rightLineNo ?? ''}</span>
                      <span style={{ color: row.rightKind === 'add' ? '#22c55e' : 'var(--quiet)', fontWeight: 700 }}>
                        {row.rightKind === 'add' ? '+' : ' '}
                      </span>
                      <span>{row.rightText ?? ''}</span>
                    </div>
                  </div>
                ))
              )}
            </div>
          </>
        )}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" onClick={onDismiss}>关闭</button>
        {leftKey !== '__current__' && leftSql.trim() && (
          <button
            type="button"
            className="rd-button"
            onClick={() => onLoadToEditor(leftSql)}
          >
            载入左侧到编辑器
          </button>
        )}
        <button
          type="button"
          className="rd-button primary"
          disabled={!rightSql.trim()}
          onClick={() => onLoadToEditor(rightSql)}
        >
          载入到编辑器
        </button>
      </footer>
    </Modal>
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
  '&.cm-editor .cm-cursor, &.cm-editor .cm-dropCursor': {
    borderLeftColor: 'var(--accent)',
    borderLeftWidth: '2px',
  },
  '&.cm-focused .cm-cursor': {
    borderLeftColor: 'var(--accent)',
  },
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
  '.cm-matchingBracket': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 22%, transparent)',
    outline: '1px solid var(--accent-line)',
    borderRadius: '2px',
  },
  '&.cm-editor .cm-tooltip': {
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
    border: '1px solid var(--line-control)',
    borderRadius: '6px',
    boxShadow: '0 8px 24px rgb(0 0 0 / 32%)',
  },
  '&.cm-editor .cm-tooltip .cm-tooltip-arrow:before': {
    borderTopColor: 'var(--line-control)',
    borderBottomColor: 'var(--line-control)',
  },
  '&.cm-editor .cm-tooltip .cm-tooltip-arrow:after': {
    borderTopColor: 'var(--surface)',
    borderBottomColor: 'var(--surface)',
  },
  '&.cm-editor .cm-tooltip-section:not(:first-child)': {
    borderTop: '1px solid var(--divider)',
  },
  '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete': {
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
    border: '1px solid var(--line-control)',
    borderRadius: '6px',
    overflow: 'hidden',
  },
  '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul': {
    fontFamily: 'var(--mono)',
    fontSize: '12.5px',
    padding: '4px 0',
  },
  '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li': {
    color: 'var(--text)',
    padding: '3px 8px',
    lineHeight: '1.35',
  },
  '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li:hover': {
    backgroundColor: 'var(--surface-raised)',
  },
  '&.cm-editor .cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 24%, var(--surface))',
    color: 'var(--text)',
  },
  '&.cm-editor .cm-completionLabel': {
    color: 'inherit',
  },
  '&.cm-editor .cm-completionMatchedText': {
    color: 'var(--accent)',
    fontWeight: '600',
    textDecoration: 'underline',
  },
  '&.cm-editor .cm-completionDetail': {
    color: 'var(--muted)',
    marginLeft: '8px',
    fontStyle: 'italic',
  },
  '&.cm-editor .cm-completionIcon': {
    color: 'var(--muted)',
    opacity: '0.9',
  },
  '&.cm-editor .cm-completionInfo': {
    backgroundColor: 'var(--surface-raised)',
    color: 'var(--text)',
    border: '1px solid var(--line-control)',
    borderRadius: '6px',
    padding: '6px 10px',
  },
  '&.cm-editor .cm-panels': {
    backgroundColor: 'var(--surface)',
    color: 'var(--text)',
    borderColor: 'var(--divider)',
  },
  '&.cm-editor .cm-panels.cm-panels-top': {
    borderBottom: '1px solid var(--divider)',
  },
  '&.cm-editor .cm-panels.cm-panels-bottom': {
    borderTop: '1px solid var(--divider)',
  },
  '&.cm-editor .cm-searchMatch': {
    backgroundColor: 'color-mix(in srgb, var(--warn) 28%, transparent)',
    outline: '1px solid color-mix(in srgb, var(--warn) 65%, transparent)',
  },
  '&.cm-editor .cm-searchMatch.cm-searchMatch-selected': {
    backgroundColor: 'color-mix(in srgb, var(--accent) 34%, transparent)',
  },
  '.db-cm-diag-error': {
    textDecoration: 'underline wavy #ef4444',
    textUnderlineOffset: '2px',
    backgroundColor: 'rgba(239, 68, 68, 0.12)',
  },
  '.db-cm-diag-warning': {
    textDecoration: 'underline wavy #f59e0b',
    textUnderlineOffset: '2px',
    backgroundColor: 'rgba(245, 158, 11, 0.12)',
  },
  '.db-cm-diag-info': {
    textDecoration: 'underline wavy #3b82f6',
    textUnderlineOffset: '2px',
    backgroundColor: 'rgba(59, 130, 246, 0.10)',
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

  const [docSql, setDocSql] = useState(sql);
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

  // Live SQL lint state
  const [diagnostics, setDiagnostics] = useState<DbSqlDiagnostic[]>([]);
  const [lintBusy, setLintBusy] = useState(false);
  const [lintExpanded, setLintExpanded] = useState(true);
  const lintSeqRef = useRef(0);

  const [running, setRunning] = useState(false);
  const [profiling, setProfiling] = useState(false);
  const [activeExecId, setActiveExecId] = useState<string>();
  const [resultSets, setResultSets] = useState<ResultSetState[]>([]);
  const [notices, setNotices] = useState<DbQueryNoticeEventData[]>([]);
  const [doneInfo, setDoneInfo] = useState<DbQueryDoneEventData>();
  const [explainResult, setExplainResult] = useState<DbQueryExplainResult>();
  const [explainViewMode, setExplainViewMode] = useState<'tree' | 'table' | 'raw'>('tree');
  const [explainAnalyze, setExplainAnalyze] = useState(false);
  const [profileResult, setProfileResult] = useState<DbQueryProfileResult>();
  const [activeResultTab, setActiveResultTab] = useState<string>('messages');
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');
  const [txBusy, setTxBusy] = useState(false);
  const [savingResult, setSavingResult] = useState(false);
  const [historyDiffOpen, setHistoryDiffOpen] = useState(false);
  const [compareResultsOpen, setCompareResultsOpen] = useState(false);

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
  const runSeqRef = useRef(0);
  const lastExecutedSqlRef = useRef('');
  const executingRef = useRef(false);
  const earlyEventsRef = useRef<Map<string, Array<{ topic: string; data: unknown }>>>(new Map());

  const envMeta = DB_ENV_META[connection.envTag];
  const readOnly = Boolean(connection.readOnly || session?.readOnly);

  // Mount CodeMirror 6 once with folding, bracket matching, multi-cursor, and live lint decorations
  useEffect(() => {
    const container = editorHostRef.current;
    if (!container) return;

    const state = EditorState.create({
      doc: latestSqlRef.current,
      extensions: [
        lineNumbers(),
        foldGutter(),
        highlightActiveLine(),
        history(),
        bracketMatching(),
        EditorState.allowMultipleSelections.of(true),
        drawSelection(),
        highlightSelectionMatches(),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        autocompletion(),
        diagnosticsField,
        diagnosticHoverTooltip,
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
          ...foldKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged) {
            const next = update.state.doc.toString();
            latestSqlRef.current = next;
            setDocSql(next);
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
    setDocSql(sql);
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

  // Real-time debounced SQL lint (450ms)
  useEffect(() => {
    const syncCmDiagnostics = (nextList: DbSqlDiagnostic[]) => {
      const view = viewRef.current;
      if (!view) return;
      if (nextList.length === 0 && view.state.field(diagnosticsField).items.length === 0) return;
      view.dispatch({ effects: setDiagnosticsEffect.of(nextList) });
    };

    const trimmed = docSql.trim();
    if (!trimmed) {
      lintSeqRef.current++;
      setDiagnostics((prev) => (prev.length === 0 ? prev : []));
      setLintBusy(false);
      syncCmDiagnostics([]);
      return;
    }

    let live = true;
    const seq = ++lintSeqRef.current;
    const timer = window.setTimeout(() => {
      if (!live) return;
      setLintBusy(true);
      api.call('db.query.lint', {
        engine: connection.engine,
        sql: docSql,
        ...(database ? { database } : {}),
        connectionId: connection.id,
      })
        .then((res) => {
          if (!live || seq !== lintSeqRef.current) return;
          const list = Array.isArray(res?.diagnostics) ? res.diagnostics : [];
          setDiagnostics((prev) => (prev.length === 0 && list.length === 0 ? prev : list));
          syncCmDiagnostics(list);
        })
        .catch(() => {
          if (!live || seq !== lintSeqRef.current) return;
          setDiagnostics((prev) => (prev.length === 0 ? prev : []));
          syncCmDiagnostics([]);
        })
        .finally(() => {
          if (live && seq === lintSeqRef.current) {
            setLintBusy(false);
          }
        });
    }, LINT_DEBOUNCE_MS);

    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [api, connection.engine, connection.id, database, docSql]);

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
      const currentRunSeq = runSeqRef.current;
      const rsId = `r${currentRunSeq}:${meta.executionId}:${meta.resultIndex}`;
      const clock = new Date().toTimeString().slice(0, 8);
      const snippet = lastExecutedSqlRef.current.replace(/\s+/g, ' ').slice(0, 48);
      setResultSets((prev) => {
        const exists = prev.some((r) => r.id === rsId);
        if (exists) {
          return prev.map((r) => (r.id === rsId ? { ...r, meta } : r));
        }
        return [
          ...prev,
          {
            id: rsId,
            runSeq: currentRunSeq,
            executionId: meta.executionId,
            resultIndex: meta.resultIndex,
            label: `结果 ${meta.resultIndex + 1}`,
            executedAt: clock,
            sqlSnippet: snippet,
            pinned: false,
            meta,
            rows: [],
            hasMore: false,
            edits: {},
          },
        ];
      });
      if (meta.hasRows) {
        setActiveResultTab(`res-${rsId}`);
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
      const targetId = `r${runSeqRef.current}:${chunk.executionId}:${chunk.resultIndex}`;
      setResultSets((prev) => prev.map((rs) => (
        rs.id === targetId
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

  function jumpToDiagnostic(diag: DbSqlDiagnostic) {
    const view = viewRef.current;
    if (!view) return;
    const range = diagToDocRange(view.state.doc, diag);
    if (!range) return;
    view.dispatch({
      selection: { anchor: range.from, head: range.to },
      scrollIntoView: true,
    });
    view.focus();
  }

  const executeSql = useCallback(async (sqlText: string, confirmedDangerous = false) => {
    const trimmed = sqlText.trim();
    if (!trimmed) {
      setError('请先输入要执行的 SQL 语句。');
      return;
    }
    // Close cursors only for UNPINNED result sets; preserve pinned result sets!
    for (const rs of resultSetsRef.current) {
      if (!rs.pinned && rs.cursorId) {
        void api.call('db.query.closeCursor', { cursorId: rs.cursorId }).catch(() => {});
      }
    }
    runSeqRef.current += 1;
    lastExecutedSqlRef.current = trimmed;
    earlyEventsRef.current.clear();
    executingRef.current = true;
    activeExecIdRef.current = undefined;
    setActiveExecId(undefined);
    setRunning(true);
    setError('');
    setFeedback('');
    setResultSets((prev) => prev.filter((rs) => rs.pinned));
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
      if (!confirmedDangerous && (isDangerousConfirmationError(code) || code === 'DANGEROUS_SQL_CONFIRMATION_REQUIRED')) {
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

  async function runProfile() {
    const targetSql = getSelectedOrAllSql('current');
    if (!targetSql) {
      setError('请先输入要剖析的 SQL 语句。');
      return;
    }
    setProfiling(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession(connection.id, database);
      const res = await api.call('db.query.profile', {
        sessionId: activeSession.sessionId,
        sql: targetSql,
        analyze: true,
      });
      setProfileResult(res);
      setActiveResultTab('profile');
      setFeedback(`性能剖析完成，总耗时 ${res.elapsedMs} ms。`);
      onLog?.('info', connection.name, `已完成性能剖析（总耗时 ${res.elapsedMs} ms）`);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      setActiveResultTab('messages');
      onLog?.('error', connection.name, msg);
    } finally {
      setProfiling(false);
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
        item.id === rs.id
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
        if (item.id !== rs.id) return item;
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

  function serializeResultSet(rs: ResultSetState, format: ResultExportFormat, rows: DbCellValue[][]): string {
    const colNames = rs.meta.columns.map((c) => c.name);
    switch (format) {
      case 'csv':
        return serializeRowsToCsv(colNames, rows);
      case 'json':
        return serializeRowsToJson(colNames, rows);
      case 'tsv':
        return serializeRowsToTsv(colNames, rows);
      case 'sql': {
        const tbl = rs.meta.editableTable?.table || 'query_result';
        return serializeRowsToInsertSql(tbl, colNames, rows, connection.engine);
      }
    }
  }

  async function handleExportResultSetFile(rs: ResultSetState, format: ResultExportFormat, rows: DbCellValue[][]) {
    const extMap: Record<ResultExportFormat, string> = {
      csv: '.csv',
      json: '.json',
      tsv: '.tsv',
      sql: '.sql',
    };
    try {
      const stem = rs.meta.editableTable?.table || `query-result-${rs.resultIndex + 1}`;
      const defaultName = sanitizeDefaultFileName(stem, extMap[format], 'query-result');
      const picked = await api.call('dialog.pick', { purpose: 'export', defaultName });
      if (!picked) return;
      const content = serializeResultSet(rs, format, rows);
      await api.call('dialog.export', { token: picked.token, text: content });
      setFeedback(`已导出 ${rows.length} 行结果至 ${picked.name}。`);
      onLog?.('success', connection.name, `已导出结果集（${format.toUpperCase()}，${rows.length} 行）至 ${picked.name}`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function handleCopyResultSetFormatted(rs: ResultSetState, format: ResultExportFormat, rows: DbCellValue[][]) {
    const content = serializeResultSet(rs, format, rows);
    void writeClipboardText(api, content).then(() => {
      setFeedback(`已复制结果集（${format.toUpperCase()}，${rows.length} 行）。`);
    });
  }

  function togglePinResultSet(rsId: string) {
    setResultSets((prev) => prev.map((item) => (
      item.id === rsId ? { ...item, pinned: !item.pinned } : item
    )));
  }

  function closeResultSet(rsId: string) {
    const target = resultSetsRef.current.find((r) => r.id === rsId);
    if (target?.cursorId) {
      void api.call('db.query.closeCursor', { cursorId: target.cursorId }).catch(() => {});
    }
    setResultSets((prev) => prev.filter((item) => item.id !== rsId));
    if (activeResultTab === `res-${rsId}`) {
      setActiveResultTab('messages');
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

  const diagCounts = useMemo(() => {
    let errors = 0;
    let warnings = 0;
    let infos = 0;
    for (const d of diagnostics) {
      if (d.severity === 'error') errors++;
      else if (d.severity === 'warning') warnings++;
      else infos++;
    }
    return { errors, warnings, infos };
  }, [diagnostics]);

  const activeResultSet = resultSets.find((rs) => `res-${rs.id}` === activeResultTab);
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
          <button
            type="button"
            className="db-tb-btn"
            disabled={running || profiling}
            onClick={() => void runProfile()}
            title="深度性能剖析 (MySQL Profile / PG EXPLAIN ANALYZE BUFFERS)"
          >
            {profiling ? <Spinner /> : <Activity size={14} aria-hidden="true" />}
            <span>性能剖析</span>
          </button>
          <button type="button" className="db-tb-btn" onClick={() => void formatEditorSql()} title="格式化 SQL">
            <Wand2 size={14} aria-hidden="true" /><span>格式化</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => setHistoryDiffOpen(true)}
            title="对比 SQL 执行历史差异"
          >
            <History size={14} aria-hidden="true" /><span>历史对比</span>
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
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              minWidth: 0,
              overflow: 'hidden',
            }}
          >
            <div
              className="db-cm-container"
              ref={editorHostRef}
              hidden={editorMode !== 'sql'}
              style={{ flex: '1 1 0', minHeight: 0 }}
            />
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

            {/* Real-time SQL Lint Status Bar & Clickable Diagnostics List */}
            {editorMode === 'sql' && (
              <div
                className="db-sql-lint-bar"
                aria-label="SQL 实时诊断栏"
                style={{
                  borderTop: '1px solid var(--divider)',
                  borderBottom: '1px solid var(--divider)',
                  background: 'var(--chrome)',
                  fontSize: '0.75rem',
                  flexShrink: 0,
                }}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '8px',
                    padding: '4px 10px',
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                    {lintBusy ? (
                      <span>正在进行实时 SQL 诊断…</span>
                    ) : diagnostics.length === 0 ? (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', color: 'var(--muted)' }}>
                        <CheckCircle2 size={12} aria-hidden="true" />
                        <span>SQL 语法与安全检查通过</span>
                      </span>
                    ) : (
                      <>
                        {diagCounts.errors > 0 && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', color: '#ef4444', fontWeight: 600 }}>
                            <AlertCircle size={12} aria-hidden="true" />{diagCounts.errors} 错误
                          </span>
                        )}
                        {diagCounts.warnings > 0 && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', color: '#f59e0b', fontWeight: 600 }}>
                            <AlertTriangle size={12} aria-hidden="true" />{diagCounts.warnings} 警告
                          </span>
                        )}
                        {diagCounts.infos > 0 && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: '3px', color: '#3b82f6', fontWeight: 600 }}>
                            <Info size={12} aria-hidden="true" />{diagCounts.infos} 提示
                          </span>
                        )}
                      </>
                    )}
                  </span>

                  {diagnostics.length > 0 && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => setLintExpanded((v) => !v)}
                    >
                      {lintExpanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                      <span>{lintExpanded ? '收起诊断' : `展开诊断 (${diagnostics.length})`}</span>
                    </button>
                  )}
                </div>

                {diagnostics.length > 0 && lintExpanded && (
                  <ul
                    aria-label="SQL 实时诊断列表"
                    style={{
                      listStyle: 'none',
                      margin: 0,
                      padding: '0 8px 6px',
                      display: 'grid',
                      gap: '3px',
                      maxHeight: '112px',
                      overflowY: 'auto',
                    }}
                  >
                    {diagnostics.map((d, idx) => (
                      <li key={`${d.code}-${d.startLine}-${d.startCol}-${idx}`}>
                        <button
                          type="button"
                          onClick={() => jumpToDiagnostic(d)}
                          style={{
                            width: '100%',
                            display: 'flex',
                            alignItems: 'baseline',
                            gap: '8px',
                            textAlign: 'left',
                            padding: '3px 6px',
                            border: '1px solid transparent',
                            borderRadius: '4px',
                            background: 'var(--surface)',
                            color: 'var(--text)',
                            cursor: 'pointer',
                            fontSize: '0.74rem',
                          }}
                          title="点击跳转到编辑器对应行列"
                        >
                          <Badge tone={d.severity === 'error' ? 'error' : d.severity === 'warning' ? 'warn' : 'info'}>
                            {severityLabel(d.severity)}
                          </Badge>
                          <code style={{ color: 'var(--muted)', whiteSpace: 'nowrap' }}>
                            L{d.startLine}:{d.startCol}
                          </code>
                          <code style={{ whiteSpace: 'nowrap' }}>{d.code}</code>
                          <span>{d.message}</span>
                          {d.suggestion && (
                            <span style={{ color: 'var(--muted)' }}>（建议：{d.suggestion}）</span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </div>

          <div className="db-results-panel">
            <div className="db-results-tabs" role="tablist" aria-label="查询结果标签" style={{ flexWrap: 'wrap' }}>
              {resultSets.map((rs) => {
                const tabId = `res-${rs.id}`;
                const isActive = activeResultTab === tabId;
                return (
                  <div
                    key={rs.id}
                    className={`db-res-tab${isActive ? ' is-active' : ''}${rs.pinned ? ' db-result-pinned' : ''}`}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: '4px',
                      padding: '0 4px 0 0',
                    }}
                  >
                    <button
                      type="button"
                      role="tab"
                      aria-selected={isActive}
                      onClick={() => setActiveResultTab(tabId)}
                      style={{
                        border: 0,
                        background: 'transparent',
                        color: 'inherit',
                        font: 'inherit',
                        cursor: 'pointer',
                        padding: '3px 6px 3px 9px',
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: '4px',
                      }}
                    >
                      {rs.pinned && <Pin size={11} aria-hidden="true" />}
                      <span>
                        {rs.label} ({rs.rows.length}{rs.hasMore ? '+' : ''})
                      </span>
                    </button>
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label={rs.pinned ? `取消固定 ${rs.label}` : `固定 ${rs.label}`}
                      title={rs.pinned ? '取消固定此结果集' : '固定此结果集'}
                      onClick={() => togglePinResultSet(rs.id)}
                    >
                      {rs.pinned ? <PinOff size={11} aria-hidden="true" /> : <Pin size={11} aria-hidden="true" />}
                    </button>
                    {rs.pinned && (
                      <button
                        type="button"
                        className="db-icon-btn"
                        aria-label={`关闭 ${rs.label}`}
                        title="关闭此已固定结果集"
                        onClick={() => closeResultSet(rs.id)}
                      >
                        <X size={11} aria-hidden="true" />
                      </button>
                    )}
                  </div>
                );
              })}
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
              {profileResult && (
                <button
                  type="button"
                  role="tab"
                  aria-selected={activeResultTab === 'profile'}
                  className={`db-res-tab${activeResultTab === 'profile' ? ' is-active' : ''}`}
                  onClick={() => setActiveResultTab('profile')}
                >
                  性能剖析 (Profile)
                </button>
              )}
              {resultSets.length >= 2 && (
                <button
                  type="button"
                  className="db-tb-btn"
                  style={{ marginInlineStart: 'auto' }}
                  onClick={() => setCompareResultsOpen(true)}
                  title="对比已固定与新查询结果集"
                >
                  <GitCompareArrows size={12} aria-hidden="true" /><span>对比结果集</span>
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

              {activeResultTab === 'profile' && profileResult && (
                <ProfileResultPanel
                  profile={profileResult}
                  onCopyRaw={(raw) => void writeClipboardText(api, raw).then(() => setFeedback('已复制性能剖析原始输出。'))}
                />
              )}

              {activeResultSet && (
                <SqlResultGrid
                  key={activeResultSet.id}
                  resultSet={activeResultSet}
                  engine={connection.engine}
                  readOnly={readOnly}
                  savingResult={savingResult}
                  onTogglePin={() => togglePinResultSet(activeResultSet.id)}
                  onSaveEdits={() => void saveResultEdits(activeResultSet)}
                  onFetchMore={() => void fetchMoreRows(activeResultSet)}
                  onEditCell={(origRowIndex, colIndex, nextVal) => {
                    setResultSets((prev) => prev.map((item) => {
                      if (item.id !== activeResultSet.id) return item;
                      const rowEdits = { ...(item.edits[origRowIndex] ?? {}), [colIndex]: nextVal };
                      return { ...item, edits: { ...item.edits, [origRowIndex]: rowEdits } };
                    }));
                  }}
                  onExportFile={(fmt, rows) => void handleExportResultSetFile(activeResultSet, fmt, rows)}
                  onCopyFormatted={(fmt, rows) => handleCopyResultSetFormatted(activeResultSet, fmt, rows)}
                  onGenerateChart={onGenerateChart ? (rows) => onGenerateChart({
                    connectionId: connection.id,
                    database,
                    schema,
                    sql: (latestSqlRef.current || sql).trim(),
                    columns: activeResultSet.meta.columns,
                    rows,
                    title: `${connection.name}${database ? ` / ${database}` : ''} · SQL 结果图表`,
                  }) : undefined}
                />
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

      {/* SQL History Diff Modal */}
      {historyDiffOpen && (
        <SqlHistoryDiffModal
          api={api}
          connectionId={connection.id}
          currentSql={viewRef.current ? viewRef.current.state.doc.toString() : latestSqlRef.current}
          onLoadToEditor={(nextSql) => {
            onChangeSql(nextSql);
            setHistoryDiffOpen(false);
            setFeedback('已将所选历史 SQL 载入编辑器。');
          }}
          onDismiss={() => setHistoryDiffOpen(false)}
        />
      )}

      {/* Pinned / Multiple Result Set Compare Modal */}
      {compareResultsOpen && resultSets.length >= 2 && (
        <ResultSetCompareModal
          resultSets={resultSets}
          onDismiss={() => setCompareResultsOpen(false)}
        />
      )}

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
