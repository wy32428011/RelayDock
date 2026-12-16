import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Check, Code2, Copy, Download, Eye,
  FileCode2, FileText, Filter, KeyRound, Link2, Lock, Plus, RefreshCw, Replace,
  RotateCcw, Save, Search, Table2, Trash2, Undo2, Upload, X,
} from 'lucide-react';
import { createColumnHelper, tableFeatures, useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  Bridge,
  DbCellValue,
  DbConnection,
  DbDataBrowseResult,
  DbDataChange,
  DbDataFilter,
  DbDataSort,
  DbFilterOperator,
  DbForeignKeyDef,
  DbLookupFkResult,
  DbQueryColumn,
  DbSessionSummary,
  DbTableInspect,
} from '@relaydock/protocol';
import { bytesLabel, faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import {
  buildSafeImageDataUrl,
  cellDisplaySummary,
  cellToPlainText,
  computeColumnStats,
  isLobRef,
  lobPreviewByteLength,
  sanitizeDefaultFileName,
  serializeRowsToCsv,
  serializeRowsToInsertSql,
  serializeRowsToJson,
  serializeRowsToTsv,
  serializeRowsToUpdateSql,
  serializeValuesToWhereIn,
  toHexDump,
} from './utils';

interface GridRowRecord {
  rowKey: string;
  sourceIndex: number;
  isNew: boolean;
  cells: DbCellValue[];
}

const gridFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof gridFeatures, GridRowRecord>();

const FILTER_OPERATORS: ReadonlyArray<{ value: DbFilterOperator; label: string; needsValue: boolean }> = [
  { value: 'eq', label: '=', needsValue: true },
  { value: 'neq', label: '!=', needsValue: true },
  { value: 'gt', label: '>', needsValue: true },
  { value: 'gte', label: '>=', needsValue: true },
  { value: 'lt', label: '<', needsValue: true },
  { value: 'lte', label: '<=', needsValue: true },
  { value: 'like', label: 'LIKE', needsValue: true },
  { value: 'not_like', label: 'NOT LIKE', needsValue: true },
  { value: 'in', label: 'IN', needsValue: true },
  { value: 'not_in', label: 'NOT IN', needsValue: true },
  { value: 'is_null', label: 'IS NULL', needsValue: false },
  { value: 'is_not_null', label: 'IS NOT NULL', needsValue: false },
];

function normalizeFiltersForRpc(filters: DbDataFilter[]): DbDataFilter[] {
  const out: DbDataFilter[] = [];
  for (const flt of filters) {
    if (flt.operator === 'is_null' || flt.operator === 'is_not_null') {
      out.push({
        column: flt.column,
        operator: flt.operator,
        ...(flt.logic ? { logic: flt.logic } : {}),
      });
      continue;
    }
    if (flt.operator === 'in' || flt.operator === 'not_in') {
      const parts = Array.isArray(flt.values) && flt.values.length > 0
        ? flt.values
        : String(flt.value ?? '')
            .split(/[,，]/)
            .map((item) => item.trim())
            .filter(Boolean);
      if (parts.length > 0) {
        out.push({
          column: flt.column,
          operator: flt.operator,
          values: parts,
          ...(flt.logic ? { logic: flt.logic } : {}),
        });
      }
      continue;
    }
    out.push({
      column: flt.column,
      operator: flt.operator,
      ...(flt.value !== undefined ? { value: flt.value } : {}),
      ...(flt.logic ? { logic: flt.logic } : {}),
    });
  }
  return out;
}

function FkLookupModal({
  api,
  sessionId,
  database,
  schema,
  fk,
  onSelect,
  onCancel,
}: {
  api: Bridge;
  sessionId: string;
  database?: string;
  schema?: string;
  fk: DbForeignKeyDef;
  onSelect: (value: DbCellValue) => void;
  onCancel: () => void;
}) {
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [result, setResult] = useState<DbLookupFkResult>();
  const [error, setError] = useState('');
  const refCol = fk.refColumns[0] ?? 'id';

  const load = useCallback(async (needle: string) => {
    setLoading(true);
    setError('');
    try {
      const res = await api.call('db.data.lookupFk', {
        sessionId,
        ...(fk.refDatabase || database ? { database: fk.refDatabase || database } : {}),
        ...(fk.refSchema || schema ? { schema: fk.refSchema || schema } : {}),
        refTable: fk.refTable,
        refColumn: refCol,
        ...(needle.trim() ? { search: needle.trim() } : {}),
        limit: 50,
        offset: 0,
      });
      setResult(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoading(false);
    }
  }, [api, database, fk.refDatabase, fk.refSchema, fk.refTable, refCol, schema, sessionId]);

  useEffect(() => { void load(''); }, [load]);

  const refColIdx = Math.max(0, result?.columns.findIndex((c) => c.name === refCol) ?? 0);

  return (
    <Modal
      title={`外键参照选择 · ${fk.refTable}.${refCol}`}
      description="从参照表中选择一条记录以填入当前外键单元格。"
      onDismiss={onCancel}
      className="db-fk-modal"
    >
      <div className="rd-dialog-body">
        <form className="db-fk-search" onSubmit={(e) => { e.preventDefault(); void load(search); }}>
          <label className="rd-search">
            <Search size={14} aria-hidden="true" />
            <input
              data-focus-initial
              aria-label="筛选外键参照值"
              placeholder="输入关键词筛选…"
              value={search}
              onChange={(e) => setSearch(e.currentTarget.value)}
            />
          </label>
          <button type="submit" className="rd-button" disabled={loading}>查询</button>
        </form>
        {error && <Notice tone="error">{error}</Notice>}
        {loading && <p className="rd-loading"><Spinner />正在读取参照记录…</p>}
        {!loading && result && (
          <div className="db-fk-table-wrap">
            <table className="db-mini-table">
              <thead>
                <tr>
                  {result.columns.map((col) => <th key={col.name}>{col.name}</th>)}
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                {result.rows.length === 0 ? (
                  <tr><td colSpan={result.columns.length + 1}>无匹配记录</td></tr>
                ) : (
                  result.rows.map((row, idx) => (
                    <tr key={idx}>
                      {row.map((cell, ci) => (
                        <td key={ci}>{cell === null ? <span className="db-null-tag">NULL</span> : cellDisplaySummary(cell)}</td>
                      ))}
                      <td>
                        <button
                          type="button"
                          className="rd-button primary db-btn-xs"
                          onClick={() => onSelect(row[refColIdx] ?? null)}
                        >
                          选择
                        </button>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" onClick={onCancel}>取消</button>
      </footer>
    </Modal>
  );
}

interface CellViewerProps {
  api: Bridge;
  column: DbQueryColumn;
  value: DbCellValue;
  editable: boolean;
  pendingBlobName?: string;
  onUpdate: (next: DbCellValue) => void;
  onStageBlob: (blob?: { token: string; name: string }) => void;
  onClose: () => void;
}

function CellViewerDrawer({
  api,
  column,
  value,
  editable,
  pendingBlobName,
  onUpdate,
  onStageBlob,
  onClose,
}: CellViewerProps) {
  const [mode, setMode] = useState<'text' | 'json' | 'hex' | 'image'>('text');
  const [lobChunks, setLobChunks] = useState<string>('');
  const [lobOffset, setLobOffset] = useState(0);
  const [lobHasMore, setLobHasMore] = useState(false);
  const [lobEncoding, setLobEncoding] = useState<'utf8' | 'hex' | 'base64'>('utf8');
  const [lobMime, setLobMime] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const [draftText, setDraftText] = useState(() => (value === null ? '' : cellToPlainText(value)));

  const lob = isLobRef(value) ? value : undefined;

  useEffect(() => {
    setDraftText(value === null ? '' : cellToPlainText(value));
    setLobChunks(lob ? lob.preview : '');
    setLobOffset(lob ? lobPreviewByteLength(lob.preview, lob.previewEncoding) : 0);
    setLobHasMore(Boolean(lob?.truncated));
    setLobEncoding(lob?.previewEncoding ?? 'utf8');
    setLobMime(lob?.mimeHint);
    setError('');
    setFeedback('');
  }, [value, lob]);

  async function loadMoreLob(encoding: 'utf8' | 'hex' | 'base64' = mode === 'image' ? 'base64' : mode === 'hex' ? 'hex' : 'utf8') {
    if (!lob || loading) return;
    setLoading(true);
    setError('');
    try {
      const nextOffset = encoding !== lobEncoding ? 0 : lobOffset;
      const res = await api.call('db.query.readCell', {
        cellId: lob.cellId,
        offset: nextOffset,
        length: 64 * 1024,
        encoding,
      });
      setLobEncoding(res.encoding);
      setLobMime(res.mimeHint ?? lobMime);
      setLobChunks((prev) => (nextOffset === 0 ? (res.data ?? '') : prev + (res.data ?? '')));
      setLobOffset(res.offset + res.length);
      setLobHasMore(res.hasMore);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoading(false);
    }
  }

  async function exportLobToFile() {
    if (!lob || loading) return;
    setLoading(true);
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbBlobExport',
        defaultName: sanitizeDefaultFileName(column.name, '.bin', 'cell'),
      });
      if (!picked) return;
      const res = await api.call('db.query.readCell', {
        cellId: lob.cellId,
        exportToken: picked.token,
      });
      if (res.exported) {
        setFeedback(`已导出单元格大对象至 ${picked.name}（${bytesLabel(res.totalBytes)}）。`);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoading(false);
    }
  }

  async function uploadBlobFromFile() {
    if (!editable || loading) return;
    setLoading(true);
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbBlobImport' });
      if (!picked) return;
      onStageBlob({ token: picked.token, name: picked.name });
      setFeedback(`已暂存本地文件「${picked.name}」作为 BLOB 待写入，请点击工具栏「提交更改」落库。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoading(false);
    }
  }

  const rawText = lob ? lobChunks : value === null ? '' : cellToPlainText(value);
  const prettyJson = useMemo(() => {
    if (mode !== 'json') return '';
    try {
      return JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      return rawText || '(非有效 JSON)';
    }
  }, [mode, rawText]);

  const safeImageUrl = useMemo(() => {
    if (mode !== 'image') return undefined;
    if (lob && lobEncoding === 'base64') {
      return buildSafeImageDataUrl(lobMime ?? lob.mimeHint, lobChunks);
    }
    if (typeof value === 'string' && value.startsWith('data:image/')) {
      const match = /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,([A-Za-z0-9+/=\s]+)$/i.exec(value);
      if (match) return buildSafeImageDataUrl(match[1], match[2]);
    }
    return undefined;
  }, [lob, lobChunks, lobEncoding, lobMime, mode, value]);

  return (
    <aside className="db-cell-drawer" aria-label="单元格查看器">
      <header className="db-cell-drawer-head">
        <div>
          <strong>{column.name}</strong>
          <small>{column.dbType}{lob ? ` · ${bytesLabel(lob.totalBytes)}` : ''}</small>
        </div>
        <button type="button" className="rd-icon" aria-label="关闭单元格查看器" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </header>
      <div className="db-cell-drawer-tabs" role="tablist" aria-label="单元格显示模式">
        {([
          ['text', '文本'],
          ['json', 'JSON'],
          ['hex', 'Hex'],
          ['image', '图片'],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={mode === id}
            className={`db-seg-btn${mode === id ? ' is-active' : ''}`}
            onClick={() => setMode(id)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="db-cell-drawer-body">
        {error && <Notice tone="error">{error}</Notice>}
        {feedback && <Notice tone="good">{feedback}</Notice>}
        {pendingBlobName && (
          <Notice tone="info">
            <div className="db-toolbar-group">
              <span>待写入 BLOB 文件：<code>{pendingBlobName}</code></span>
              <button type="button" className="db-tb-btn" onClick={() => onStageBlob(undefined)}>取消暂存</button>
            </div>
          </Notice>
        )}
        {value === null && !pendingBlobName && <p className="db-null-banner">当前值为 <code>NULL</code></p>}

        {mode === 'text' && (
          <textarea
            className="db-cell-textarea"
            aria-label="单元格文本内容"
            value={editable && !lob ? draftText : rawText}
            readOnly={!editable || Boolean(lob)}
            onChange={(e) => setDraftText(e.currentTarget.value)}
          />
        )}

        {mode === 'json' && (
          <pre className="db-cell-pre">{prettyJson}</pre>
        )}

        {mode === 'hex' && (
          <pre className="db-cell-pre">{toHexDump(rawText, lobEncoding === 'hex')}</pre>
        )}

        {mode === 'image' && (
          <div className="db-cell-image-box">
            {safeImageUrl ? (
              <img src={safeImageUrl} alt={`单元格 ${column.name} 图片预览`} />
            ) : (
              <div className="db-cell-image-empty">
                <p>仅支持受限大小的 PNG / JPEG / GIF / WebP 图像 <code>data:</code> 预览（严格禁用 <code>blob:</code> URL）。</p>
                {lob && (
                  <button type="button" className="rd-button" disabled={loading} onClick={() => void loadMoreLob('base64')}>
                    {loading ? <Spinner /> : <Eye size={14} aria-hidden="true" />}以 Base64 读取图像分片
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      <footer className="db-cell-drawer-foot">
        {lob && (
          <>
            {lobHasMore && (
              <button type="button" className="rd-button" disabled={loading} onClick={() => void loadMoreLob()}>
                {loading && <Spinner />}加载更多分片
              </button>
            )}
            <button type="button" className="rd-button" disabled={loading} onClick={() => void exportLobToFile()}>
              <Download size={14} aria-hidden="true" />导出到文件
            </button>
          </>
        )}
        {editable && (
          <button type="button" className="rd-button" disabled={loading} onClick={() => void uploadBlobFromFile()}>
            <Upload size={14} aria-hidden="true" />上传文件写入 BLOB
          </button>
        )}
        {editable && !lob && (
          <>
            <button type="button" className="rd-button" onClick={() => onUpdate(null)}>设为 NULL</button>
            <button type="button" className="rd-button primary" onClick={() => onUpdate(draftText)}>
              <Check size={14} aria-hidden="true" />应用到单元格
            </button>
          </>
        )}
      </footer>
    </aside>
  );
}

export interface DbDataGridProps {
  api: Bridge;
  connection: DbConnection;
  session?: DbSessionSummary;
  database?: string;
  schema?: string;
  table: string;
  objectKind?: 'table' | 'view' | 'materialized_view';
  initialFilters?: DbDataFilter[];
  filterNonce?: number;
  onEnsureSession: () => Promise<DbSessionSummary>;
  onSessionChange: (session: DbSessionSummary) => void;
  onViewDdl?: () => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface ContextMenuState {
  x: number;
  y: number;
  rowIndex: number;
  colIndex: number;
}

export function DbDataGrid({
  api,
  connection,
  session,
  database,
  schema,
  table,
  objectKind = 'table',
  initialFilters,
  filterNonce,
  onEnsureSession,
  onSessionChange,
  onViewDdl,
  onLog,
}: DbDataGridProps) {
  const [data, setData] = useState<DbDataBrowseResult>();
  const [inspect, setInspect] = useState<DbTableInspect>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [limit, setLimit] = useState(100);
  const [offset, setOffset] = useState(0);
  const [sorts, setSorts] = useState<DbDataSort[]>([]);
  const [filterBarOpen, setFilterBarOpen] = useState(() => Boolean(initialFilters && initialFilters.length > 0));
  const [draftFilters, setDraftFilters] = useState<DbDataFilter[]>(() => (initialFilters ? [...initialFilters] : []));
  const [appliedFilters, setAppliedFilters] = useState<DbDataFilter[]>(() => (initialFilters ? [...initialFilters] : []));
  const [viewMode, setViewMode] = useState<'grid' | 'form' | 'json' | 'raw'>('grid');

  // Local edit staging
  const [edits, setEdits] = useState<Record<number, Record<number, DbCellValue>>>({});
  const [newRows, setNewRows] = useState<Array<{ key: string; cells: DbCellValue[] }>>([]);
  const [deletedRows, setDeletedRows] = useState<Set<number>>(new Set());
  const [pendingBlobs, setPendingBlobs] = useState<Record<string, Record<number, { token: string; name: string }>>>({});
  const [selectedRowKey, setSelectedRowKey] = useState<string>();
  const [selectedColIndex, setSelectedColIndex] = useState<number>(0);
  const [editingCell, setEditingCell] = useState<{ rowKey: string; colIndex: number; value: string }>();
  const [viewerCell, setViewerCell] = useState<{ rowKey: string; colIndex: number }>();
  const [fkTarget, setFkTarget] = useState<{ rowKey: string; colIndex: number; fk: DbForeignKeyDef }>();
  const [contextMenu, setContextMenu] = useState<ContextMenuState>();
  const [saving, setSaving] = useState(false);
  const [txBusy, setTxBusy] = useState(false);
  const [previewSql, setPreviewSql] = useState<string[]>();

  // In-table batch find/replace
  const [findReplaceOpen, setFindReplaceOpen] = useState(false);
  const [findColIndex, setFindColIndex] = useState<number>(0);
  const [findText, setFindText] = useState('');
  const [replaceText, setReplaceText] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [exactCell, setExactCell] = useState(false);
  const [replaceUndo, setReplaceUndo] = useState<{
    edits: Record<number, Record<number, DbCellValue>>;
    newRows: Array<{ key: string; cells: DbCellValue[] }>;
    replacedCount: number;
  }>();

  const scrollContainerRef = useRef<HTMLDivElement>(null);

  const columns = useMemo(() => data?.columns ?? [], [data?.columns]);
  const primaryKey = useMemo(() => data?.primaryKey ?? [], [data?.primaryKey]);
  const readOnly = Boolean(connection.readOnly || session?.readOnly || objectKind !== 'table');
  const canEdit = Boolean(data?.editable && !readOnly);

  const fkByColumn = useMemo(() => {
    const map = new Map<string, DbForeignKeyDef>();
    for (const fk of inspect?.foreignKeys ?? []) {
      if (fk.columns[0]) map.set(fk.columns[0], fk);
    }
    return map;
  }, [inspect]);

  const loadData = useCallback(async (opts?: { nextOffset?: number; nextLimit?: number; nextSorts?: DbDataSort[]; nextFilters?: DbDataFilter[]; countTotal?: boolean }) => {
    setLoading(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const effectiveOffset = opts?.nextOffset ?? offset;
      const effectiveLimit = opts?.nextLimit ?? limit;
      const effectiveSorts = opts?.nextSorts ?? sorts;
      const effectiveFilters = normalizeFiltersForRpc(opts?.nextFilters ?? appliedFilters);
      const res = await api.call('db.data.browse', {
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        table,
        ...(effectiveFilters.length > 0 ? { filters: effectiveFilters } : {}),
        ...(effectiveSorts.length > 0 ? { sorts: effectiveSorts } : {}),
        limit: effectiveLimit,
        offset: effectiveOffset,
        ...(opts?.countTotal ? { countTotal: true } : {}),
      });
      setData(res);
      setEdits({});
      setNewRows([]);
      setDeletedRows(new Set());
      setPendingBlobs({});
      setReplaceUndo(undefined);
      setEditingCell(undefined);
      onLog?.('info', table, `读取 ${res.rows.length} 行（耗时 ${res.elapsedMs} ms）`);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', table, msg);
    } finally {
      setLoading(false);
    }
  }, [api, appliedFilters, database, limit, offset, onEnsureSession, onLog, schema, session, sorts, table]);

  const lastFilterNonceRef = useRef<number | undefined>(filterNonce);

  useEffect(() => {
    void loadData({ nextFilters: initialFilters });
    api.call('db.meta.inspectObject', {
      connectionId: connection.id,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      ...(database ? { database } : {}),
      ...(schema ? { schema } : {}),
      kind: objectKind,
      name: table,
    }).then(setInspect).catch(() => { /* Inspect is best-effort for FK metadata. */ });
  }, [connection.id, database, schema, table]);

  useEffect(() => {
    if (filterNonce === undefined || filterNonce === lastFilterNonceRef.current) return;
    lastFilterNonceRef.current = filterNonce;
    const next = initialFilters ? [...initialFilters] : [];
    setDraftFilters(next);
    setAppliedFilters(next);
    setFilterBarOpen(next.length > 0);
    setOffset(0);
    void loadData({ nextOffset: 0, nextFilters: next });
  }, [filterNonce, initialFilters]);

  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(undefined);
    window.addEventListener('click', close);
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', close);
    };
  }, [contextMenu]);

  const combinedRows = useMemo<GridRowRecord[]>(() => {
    const base: GridRowRecord[] = (data?.rows ?? []).map((cells, idx) => {
      const rowEdits = edits[idx];
      const merged = rowEdits ? cells.map((val, ci) => (ci in rowEdits ? rowEdits[ci] : val)) : cells;
      return { rowKey: `row-${idx}`, sourceIndex: idx, isNew: false, cells: merged };
    });
    const appended: GridRowRecord[] = newRows.map((nr, idx) => ({
      rowKey: nr.key,
      sourceIndex: idx,
      isNew: true,
      cells: nr.cells,
    }));
    return [...base, ...appended];
  }, [data?.rows, edits, newRows]);

  const dirtyRowKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const idx of Object.keys(edits)) keys.add(`row-${idx}`);
    for (const nr of newRows) keys.add(nr.key);
    for (const rowIdx of deletedRows) keys.add(`row-${rowIdx}`);
    for (const [rk, map] of Object.entries(pendingBlobs)) {
      if (Object.keys(map).length > 0) keys.add(rk);
    }
    return keys;
  }, [deletedRows, edits, newRows, pendingBlobs]);

  const dirtyCount = dirtyRowKeys.size;

  const setCellBlob = useCallback((rowKey: string, colIndex: number, blob?: { token: string; name: string }) => {
    if (!canEdit) return;
    setPendingBlobs((prev) => {
      const next = { ...prev };
      const rowMap = { ...(next[rowKey] ?? {}) };
      if (!blob) delete rowMap[colIndex];
      else rowMap[colIndex] = blob;
      if (Object.keys(rowMap).length === 0) delete next[rowKey];
      else next[rowKey] = rowMap;
      return next;
    });
  }, [canEdit]);

  const setCellValue = useCallback((rowKey: string, colIndex: number, nextValue: DbCellValue) => {
    if (!canEdit) {
      setNotice(readOnly ? '当前连接处于只读模式，禁止修改表数据。' : '当前表缺少主键或不可编辑。');
      return;
    }
    if (rowKey.startsWith('new-')) {
      setNewRows((prev) => prev.map((nr) => (
        nr.key === rowKey ? { ...nr, cells: nr.cells.map((v, i) => (i === colIndex ? nextValue : v)) } : nr
      )));
      return;
    }
    const sourceIndex = Number(rowKey.slice(4));
    const originalVal = data?.rows[sourceIndex]?.[colIndex] ?? null;
    setEdits((prev) => {
      const next = { ...prev };
      const rowMap = { ...(next[sourceIndex] ?? {}) };
      if (nextValue === originalVal) {
        delete rowMap[colIndex];
      } else {
        rowMap[colIndex] = nextValue;
      }
      if (Object.keys(rowMap).length === 0) delete next[sourceIndex];
      else next[sourceIndex] = rowMap;
      return next;
    });
  }, [canEdit, data?.rows, readOnly]);

  const toggleSort = useCallback((colName: string) => {
    const existing = sorts.find((s) => s.column === colName);
    const nextSorts: DbDataSort[] = !existing
      ? [{ column: colName, direction: 'asc' }]
      : existing.direction === 'asc'
        ? [{ column: colName, direction: 'desc' }]
        : [];
    setSorts(nextSorts);
    setOffset(0);
    void loadData({ nextOffset: 0, nextSorts });
  }, [loadData, sorts]);

  const tableColumns = useMemo(() => {
    return columns.map((col, colIndex) => {
      const fk = fkByColumn.get(col.name);
      const sort = sorts.find((s) => s.column === col.name);
      return columnHelper.display({
        id: `col-${colIndex}-${col.name}`,
        header: () => (
          <button
            type="button"
            className="db-col-header-btn"
            title={`${col.name} (${col.dbType})${col.primaryKey ? ' · 主键' : ''}`}
            onClick={() => toggleSort(col.name)}
          >
            {col.primaryKey && <KeyRound size={12} aria-hidden="true" className="db-pk-icon" />}
            {fk && <Link2 size={12} aria-hidden="true" className="db-fk-icon" />}
            <span className="db-col-name">{col.name}</span>
            <small className="db-col-type">{col.dbType}</small>
            {sort?.direction === 'asc' && <ArrowUp size={12} aria-hidden="true" />}
            {sort?.direction === 'desc' && <ArrowDown size={12} aria-hidden="true" />}
          </button>
        ),
        cell: (info) => info.row.original.cells[colIndex] ?? null,
      });
    });
  }, [columns, fkByColumn, sorts, toggleSort]);

  function renderCellContent(rec: GridRowRecord, colIndex: number) {
    const col = columns[colIndex];
    if (!col) return null;
    const fk = fkByColumn.get(col.name);
    const cellVal = rec.cells[colIndex] ?? null;
    const isDirty = !rec.isNew && edits[rec.sourceIndex] && colIndex in edits[rec.sourceIndex];
    const isEditing = editingCell?.rowKey === rec.rowKey && editingCell.colIndex === colIndex;

    if (isEditing) {
      return (
        <div className="db-cell-editor">
          <input
            autoFocus
            aria-label={`编辑 ${col.name}`}
            value={editingCell.value}
            onChange={(e) => {
              const nextVal = e.currentTarget.value;
              setEditingCell((prev) => (prev ? { ...prev, value: nextVal } : prev));
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                setCellValue(rec.rowKey, colIndex, e.currentTarget.value);
                setEditingCell(undefined);
              } else if (e.key === 'Escape') {
                e.preventDefault();
                setEditingCell(undefined);
              }
            }}
            onBlur={(e) => {
              setCellValue(rec.rowKey, colIndex, e.currentTarget.value);
              setEditingCell(undefined);
            }}
          />
          {fk && (
            <button
              type="button"
              className="db-fk-btn"
              title={`外键参照 ${fk.refTable}`}
              onMouseDown={(e) => {
                e.preventDefault();
                setEditingCell(undefined);
                setFkTarget({ rowKey: rec.rowKey, colIndex, fk });
              }}
            >
              <Link2 size={12} aria-hidden="true" />
            </button>
          )}
        </div>
      );
    }

    const pendingBlob = pendingBlobs[rec.rowKey]?.[colIndex];
    const isCellDirty = isDirty || Boolean(pendingBlob);

    return (
      <div
        className={`db-cell-val${isCellDirty ? ' is-dirty' : ''}`}
        onDoubleClick={() => {
          if (!canEdit || isLobRef(cellVal) || pendingBlob) {
            setViewerCell({ rowKey: rec.rowKey, colIndex });
            return;
          }
          setEditingCell({ rowKey: rec.rowKey, colIndex, value: cellVal === null ? '' : String(cellVal) });
        }}
      >
        {pendingBlob ? (
          <span className="db-lob-tag is-pending-blob">待上传 BLOB: {pendingBlob.name}</span>
        ) : cellVal === null ? (
          <span className="db-null-tag">NULL</span>
        ) : cellVal === '' ? (
          <span className="db-empty-str">""</span>
        ) : isLobRef(cellVal) ? (
          <span className="db-lob-tag">
            {cellVal.binary ? 'BLOB' : '大文本'} ({bytesLabel(cellVal.totalBytes)})
          </span>
        ) : (
          <span className="db-cell-text">{String(cellVal)}</span>
        )}
        {fk && canEdit && (
          <button
            type="button"
            className="db-cell-fk-trigger"
            aria-label={`查找外键 ${col.name}`}
            title={`外键参照 ${fk.refTable}.${fk.refColumns[0] ?? ''}`}
            onClick={(e) => {
              e.stopPropagation();
              setFkTarget({ rowKey: rec.rowKey, colIndex, fk });
            }}
          >
            <Link2 size={11} aria-hidden="true" />
          </button>
        )}
      </div>
    );
  }

  const tableInstance = useTable({
    features: gridFeatures,
    columns: tableColumns,
    data: combinedRows,
  });

  const tableRows = tableInstance.getRowModel().rows;

  const rowVirtualizer = useVirtualizer({
    count: tableRows.length,
    getScrollElement: () => scrollContainerRef.current,
    estimateSize: () => 32,
    overscan: 10,
    initialRect: { width: 960, height: 480 },
  });

  const virtualItems = rowVirtualizer.getVirtualItems();
  const renderedVirtualRows = virtualItems.length > 0
    ? virtualItems
    : tableRows.slice(0, 60).map((_, idx) => ({ index: idx, start: idx * 32, size: 32, key: idx }));

  function buildChanges(): DbDataChange[] {
    const changes: DbDataChange[] = [];
    const rawRows = data?.rows ?? [];

    for (const rowIdx of deletedRows) {
      const row = rawRows[rowIdx];
      if (!row) continue;
      const key: Record<string, DbCellValue> = {};
      const original: Record<string, DbCellValue> = {};
      columns.forEach((col, ci) => {
        const cellVal = row[ci] ?? null;
        if (!isLobRef(cellVal)) {
          original[col.name] = cellVal;
          if (primaryKey.includes(col.name)) key[col.name] = cellVal;
        }
      });
      changes.push({ op: 'delete', key, original });
    }

    const updatedIndices = new Set<number>(Object.keys(edits).map(Number));
    for (const rk of Object.keys(pendingBlobs)) {
      if (rk.startsWith('row-') && Object.keys(pendingBlobs[rk]).length > 0) {
        updatedIndices.add(Number(rk.slice(4)));
      }
    }

    for (const rowIdx of updatedIndices) {
      if (deletedRows.has(rowIdx)) continue;
      const row = rawRows[rowIdx];
      if (!row) continue;
      const colMap = edits[rowIdx] ?? {};
      const rowBlobs = pendingBlobs[`row-${rowIdx}`] ?? {};
      const key: Record<string, DbCellValue> = {};
      const original: Record<string, DbCellValue> = {};
      const values: Record<string, DbCellValue> = {};
      const blobTokens: Record<string, string> = {};
      columns.forEach((col, ci) => {
        const cellVal = row[ci] ?? null;
        if (!isLobRef(cellVal)) {
          original[col.name] = cellVal;
          if (primaryKey.includes(col.name)) key[col.name] = cellVal;
        }
        if (ci in colMap) values[col.name] = colMap[ci];
        if (ci in rowBlobs) blobTokens[col.name] = rowBlobs[ci].token;
      });
      if (Object.keys(values).length > 0 || Object.keys(blobTokens).length > 0) {
        changes.push({
          op: 'update',
          key,
          original,
          ...(Object.keys(values).length > 0 ? { values } : {}),
          ...(Object.keys(blobTokens).length > 0 ? { blobTokens } : {}),
        });
      }
    }

    for (const nr of newRows) {
      const values: Record<string, DbCellValue> = {};
      const blobTokens: Record<string, string> = {};
      const rowBlobs = pendingBlobs[nr.key] ?? {};
      columns.forEach((col, ci) => {
        const val = nr.cells[ci];
        if (val !== undefined) values[col.name] = val;
        if (ci in rowBlobs) blobTokens[col.name] = rowBlobs[ci].token;
      });
      changes.push({
        op: 'insert',
        values,
        ...(Object.keys(blobTokens).length > 0 ? { blobTokens } : {}),
      });
    }
    return changes;
  }

  async function applyChanges(previewOnly = false) {
    if (!canEdit || dirtyCount === 0 || saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const changes = buildChanges();
      const res = await api.call('db.data.applyChanges', {
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        table,
        changes,
        previewOnly,
        useTransaction: !activeSession.inTransaction,
        confirmed: !previewOnly,
      });
      if (previewOnly) {
        setPreviewSql(res.previewSql);
      } else {
        setPreviewSql(undefined);
        const msg = `已提交变更：新增 ${res.inserted} 行，更新 ${res.updated} 行，删除 ${res.deleted} 行（${res.elapsedMs} ms）。`;
        setNotice(msg);
        onLog?.('success', table, msg);
        await loadData();
      }
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', table, msg);
    } finally {
      setSaving(false);
    }
  }

  async function runTxAction(kind: 'begin' | 'commit' | 'rollback') {
    if (txBusy) return;
    setTxBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const updated = kind === 'begin'
        ? await api.call('db.session.txBegin', { sessionId: activeSession.sessionId })
        : kind === 'commit'
          ? await api.call('db.session.txCommit', { sessionId: activeSession.sessionId })
          : await api.call('db.session.txRollback', { sessionId: activeSession.sessionId });
      onSessionChange(updated);
      const label = kind === 'begin' ? '已开启手动事务 (BEGIN)' : kind === 'commit' ? '已提交事务 (COMMIT)' : '已回滚事务 (ROLLBACK)';
      setNotice(label);
      onLog?.('info', table, label);
      if (kind === 'rollback') await loadData();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setTxBusy(false);
    }
  }

  function addNewRow() {
    if (!canEdit || columns.length === 0) return;
    const key = `new-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const cells = columns.map((col) => (col.nullable ? null : ''));
    setNewRows((prev) => [...prev, { key, cells }]);
    setSelectedRowKey(key);
  }

  function toggleDeleteSelectedRow(rowKeyArg?: string) {
    const targetKey = rowKeyArg ?? selectedRowKey;
    if (!canEdit || !targetKey) return;
    if (targetKey.startsWith('new-')) {
      setNewRows((prev) => prev.filter((item) => item.key !== targetKey));
      return;
    }
    const idx = Number(targetKey.slice(4));
    setDeletedRows((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  async function copySelection(format: 'cell' | 'tsv' | 'csv' | 'json' | 'insert' | 'update' | 'where_in', rowIndex: number, colIndex: number) {
    const rec = combinedRows[rowIndex];
    if (!rec) return;
    const colNames = columns.map((c) => c.name);
    let text = '';
    if (format === 'cell') text = cellToPlainText(rec.cells[colIndex] ?? null);
    else if (format === 'tsv') text = serializeRowsToTsv(colNames, [rec.cells]);
    else if (format === 'csv') text = serializeRowsToCsv(colNames, [rec.cells]);
    else if (format === 'json') text = serializeRowsToJson(colNames, [rec.cells]);
    else if (format === 'insert') text = serializeRowsToInsertSql(table, colNames, [rec.cells], connection.engine);
    else if (format === 'update') text = serializeRowsToUpdateSql(table, colNames, primaryKey, [rec.cells], connection.engine);
    else if (format === 'where_in') {
      const col = columns[colIndex]?.name ?? colNames[0] ?? 'id';
      text = serializeValuesToWhereIn(col, [rec.cells[colIndex] ?? null], connection.engine);
    }
    try {
      await writeClipboardText(api, text);
      setNotice(`已复制为 ${format.toUpperCase()} 格式。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function quickFilterByCell(rowIndex: number, colIndex: number, operator: 'eq' | 'neq') {
    const rec = combinedRows[rowIndex];
    const col = columns[colIndex];
    if (!rec || !col) return;
    const val = rec.cells[colIndex] ?? null;
    const filter: DbDataFilter = val === null
      ? { column: col.name, operator: operator === 'eq' ? 'is_null' : 'is_not_null', logic: 'AND' }
      : { column: col.name, operator, value: val, logic: 'AND' };
    const nextFilters = [...appliedFilters, filter];
    setDraftFilters(nextFilters);
    setAppliedFilters(nextFilters);
    setFilterBarOpen(true);
    setOffset(0);
    void loadData({ nextOffset: 0, nextFilters });
  }

  const activeViewerRecord = viewerCell ? combinedRows.find((r) => r.rowKey === viewerCell.rowKey) : undefined;
  const activeViewerCol = viewerCell ? columns[viewerCell.colIndex] : undefined;
  const selectedRowIndex = Math.max(0, combinedRows.findIndex((r) => r.rowKey === selectedRowKey));
  const selectedRecord = combinedRows[selectedRowIndex];

  const activeColIdx = Math.min(selectedColIndex, Math.max(0, columns.length - 1));
  const activeCol = columns[activeColIdx];
  const activeColStats = useMemo(() => {
    if (!activeCol || combinedRows.length === 0) return undefined;
    return computeColumnStats(combinedRows.map((r) => r.cells[activeColIdx] ?? null));
  }, [activeCol, activeColIdx, combinedRows]);

  const jsonViewText = useMemo(() => {
    if (viewMode !== 'json') return '';
    return serializeRowsToJson(columns.map((c) => c.name), combinedRows.map((r) => r.cells));
  }, [columns, combinedRows, viewMode]);

  const rawViewText = useMemo(() => {
    if (viewMode !== 'raw') return '';
    return serializeRowsToTsv(columns.map((c) => c.name), combinedRows.map((r) => r.cells));
  }, [columns, combinedRows, viewMode]);

  const findMatchCount = useMemo(() => {
    if (!findReplaceOpen || !findText) return 0;
    const colIdx = Math.min(findColIndex, Math.max(0, columns.length - 1));
    const needle = matchCase ? findText : findText.toLowerCase();
    let count = 0;
    for (const rec of combinedRows) {
      const val = rec.cells[colIdx];
      if (val === null || val === undefined || isLobRef(val)) continue;
      const text = String(val);
      const hay = matchCase ? text : text.toLowerCase();
      if (exactCell ? hay === needle : hay.includes(needle)) count++;
    }
    return count;
  }, [columns.length, combinedRows, exactCell, findColIndex, findReplaceOpen, findText, matchCase]);

  function runBatchReplace() {
    if (!canEdit || !findText) return;
    const colIdx = Math.min(findColIndex, Math.max(0, columns.length - 1));
    const needle = matchCase ? findText : findText.toLowerCase();
    // Snapshot for undo
    const prevEdits: Record<number, Record<number, DbCellValue>> = {};
    for (const [k, v] of Object.entries(edits)) prevEdits[Number(k)] = { ...v };
    const prevNewRows = newRows.map((nr) => ({ key: nr.key, cells: [...nr.cells] }));

    const nextEdits: Record<number, Record<number, DbCellValue>> = {};
    for (const [k, v] of Object.entries(edits)) nextEdits[Number(k)] = { ...v };
    let replacedCount = 0;

    const replaceInText = (src: string): string | undefined => {
      const hay = matchCase ? src : src.toLowerCase();
      if (exactCell) {
        return hay === needle ? replaceText : undefined;
      }
      if (!hay.includes(needle)) return undefined;
      if (matchCase) return src.split(findText).join(replaceText);
      const escaped = findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return src.replace(new RegExp(escaped, 'gi'), () => replaceText);
    };

    const rawRows = data?.rows ?? [];
    for (let i = 0; i < rawRows.length; i++) {
      if (deletedRows.has(i)) continue;
      const curVal = nextEdits[i] && colIdx in nextEdits[i] ? nextEdits[i][colIdx] : rawRows[i][colIdx];
      if (curVal === null || curVal === undefined || isLobRef(curVal)) continue;
      const replaced = replaceInText(String(curVal));
      if (replaced !== undefined && replaced !== String(curVal)) {
        const rowMap = { ...(nextEdits[i] ?? {}) };
        if (replaced === rawRows[i][colIdx]) delete rowMap[colIdx];
        else rowMap[colIdx] = replaced;
        if (Object.keys(rowMap).length === 0) delete nextEdits[i];
        else nextEdits[i] = rowMap;
        replacedCount++;
      }
    }

    const nextNewRows = newRows.map((nr) => {
      const curVal = nr.cells[colIdx];
      if (curVal === null || curVal === undefined || isLobRef(curVal)) return nr;
      const replaced = replaceInText(String(curVal));
      if (replaced !== undefined && replaced !== String(curVal)) {
        replacedCount++;
        return { ...nr, cells: nr.cells.map((v, idx) => (idx === colIdx ? replaced : v)) };
      }
      return nr;
    });

    if (replacedCount === 0) {
      setNotice('当前页指定列未匹配到可替换的单元格。');
      return;
    }
    setReplaceUndo({ edits: prevEdits, newRows: prevNewRows, replacedCount });
    setEdits(nextEdits);
    setNewRows(nextNewRows);
    setNotice(`已在当前页替换 ${replacedCount} 处（已进入暂存修改队列，可撤销或提交更改）。`);
  }

  function undoLastReplace() {
    if (!replaceUndo) return;
    setEdits(replaceUndo.edits);
    setNewRows(replaceUndo.newRows);
    setNotice(`已撤销上次批量替换（${replaceUndo.replacedCount} 处）。`);
    setReplaceUndo(undefined);
  }

  function handleCellContextMenu(event: ReactMouseEvent, rowIndex: number, colIndex: number) {
    event.preventDefault();
    const rec = combinedRows[rowIndex];
    if (rec) setSelectedRowKey(rec.rowKey);
    setSelectedColIndex(colIndex);
    setContextMenu({ x: Math.min(event.clientX, window.innerWidth - 220), y: Math.min(event.clientY, window.innerHeight - 280), rowIndex, colIndex });
  }

  return (
    <div
      className="db-grid-pane"
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
          e.preventDefault();
          if (dirtyCount > 0) void applyChanges(false);
        } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h') {
          e.preventDefault();
          setFindReplaceOpen((v) => !v);
        }
      }}
    >
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <button type="button" className="db-tb-btn" disabled={loading} onClick={() => void loadData()} title="刷新数据 (F5)">
            <RefreshCw size={14} aria-hidden="true" /><span>刷新</span>
          </button>
          <button
            type="button"
            className={`db-tb-btn${filterBarOpen || appliedFilters.length > 0 ? ' is-active' : ''}`}
            onClick={() => {
              if (!filterBarOpen && draftFilters.length === 0 && columns[0]) {
                setDraftFilters([{ column: columns[0].name, operator: 'eq', value: '', logic: 'AND' }]);
              }
              setFilterBarOpen((v) => !v);
            }}
          >
            <Filter size={14} aria-hidden="true" />
            <span>筛选{appliedFilters.length > 0 ? ` (${appliedFilters.length})` : ''}</span>
          </button>
          <button
            type="button"
            className={`db-tb-btn${findReplaceOpen ? ' is-active' : ''}`}
            onClick={() => {
              setFindColIndex(activeColIdx);
              setFindReplaceOpen((v) => !v);
            }}
            title="表内批量查找与替换 (Ctrl+H)"
          >
            <Replace size={14} aria-hidden="true" /><span>查找替换</span>
          </button>
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" disabled={!canEdit} onClick={addNewRow} title="插入新行">
            <Plus size={14} aria-hidden="true" /><span>新增行</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={!canEdit || !selectedRowKey} onClick={() => toggleDeleteSelectedRow()} title="标记删除当前行">
            <Trash2 size={14} aria-hidden="true" /><span>删除行</span>
          </button>
          <button
            type="button"
            className={`db-tb-btn${dirtyCount > 0 ? ' is-primary' : ''}`}
            disabled={!canEdit || dirtyCount === 0 || saving}
            onClick={() => void applyChanges(connection.envTag === 'prod' || deletedRows.size > 0)}
          >
            {saving ? <Spinner /> : <Save size={14} aria-hidden="true" />}
            <span>提交更改{dirtyCount > 0 ? ` (${dirtyCount})` : ''}</span>
          </button>
          {dirtyCount > 0 && (
            <button
              type="button"
              className="db-tb-btn"
              onClick={() => { setEdits({}); setNewRows([]); setDeletedRows(new Set()); setPendingBlobs({}); setReplaceUndo(undefined); }}
            >
              <Undo2 size={14} aria-hidden="true" /><span>放弃修改</span>
            </button>
          )}
        </div>

        <div className="db-toolbar-group">
          {readOnly && <Badge tone="warn"><Lock size={12} aria-hidden="true" />只读</Badge>}
          {session?.inTransaction ? (
            <>
              <Badge tone="warn">事务中</Badge>
              <button type="button" className="db-tb-btn is-good" disabled={txBusy} onClick={() => void runTxAction('commit')}>COMMIT</button>
              <button type="button" className="db-tb-btn is-danger" disabled={txBusy} onClick={() => void runTxAction('rollback')}>ROLLBACK</button>
            </>
          ) : (
            <button type="button" className="db-tb-btn" disabled={readOnly || txBusy} onClick={() => void runTxAction('begin')} title="开启手动事务">
              <RotateCcw size={13} aria-hidden="true" /><span>BEGIN</span>
            </button>
          )}
          <span className="db-tb-sep" />
          <div className="db-toolbar-group" role="tablist" aria-label="数据视图模式">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'grid'}
              className={`db-tb-btn${viewMode === 'grid' ? ' is-active' : ''}`}
              onClick={() => setViewMode('grid')}
            >
              <Table2 size={14} aria-hidden="true" /><span>表格</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'form'}
              className={`db-tb-btn${viewMode === 'form' ? ' is-active' : ''}`}
              onClick={() => setViewMode('form')}
            >
              <Eye size={14} aria-hidden="true" /><span>表单</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'json'}
              className={`db-tb-btn${viewMode === 'json' ? ' is-active' : ''}`}
              onClick={() => setViewMode('json')}
            >
              <Code2 size={14} aria-hidden="true" /><span>JSON</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === 'raw'}
              className={`db-tb-btn${viewMode === 'raw' ? ' is-active' : ''}`}
              onClick={() => setViewMode('raw')}
            >
              <FileText size={14} aria-hidden="true" /><span>原始文本</span>
            </button>
          </div>
          {onViewDdl && (
            <button type="button" className="db-tb-btn" onClick={onViewDdl}>
              <FileCode2 size={14} aria-hidden="true" /><span>DDL</span>
            </button>
          )}
        </div>
      </div>

      {filterBarOpen && (
        <div className="db-filter-bar" aria-label="多条件筛选栏">
          {draftFilters.map((flt, idx) => {
            const opMeta = FILTER_OPERATORS.find((o) => o.value === flt.operator) ?? FILTER_OPERATORS[0];
            return (
              <div key={idx} className="db-filter-row">
                {idx > 0 && (
                  <select
                    aria-label="逻辑关系"
                    value={flt.logic ?? 'AND'}
                    onChange={(e) => {
                      const nextLogic = e.currentTarget.value as 'AND' | 'OR';
                      setDraftFilters((prev) => prev.map((f, i) => (i === idx ? { ...f, logic: nextLogic } : f)));
                    }}
                  >
                    <option value="AND">AND</option>
                    <option value="OR">OR</option>
                  </select>
                )}
                <select
                  aria-label="筛选列"
                  value={flt.column}
                  onChange={(e) => {
                    const nextColumn = e.currentTarget.value;
                    setDraftFilters((prev) => prev.map((f, i) => (i === idx ? { ...f, column: nextColumn } : f)));
                  }}
                >
                  {columns.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
                </select>
                <select
                  aria-label="筛选操作符"
                  value={flt.operator}
                  onChange={(e) => {
                    const nextOperator = e.currentTarget.value as DbFilterOperator;
                    setDraftFilters((prev) => prev.map((f, i) => (i === idx ? { ...f, operator: nextOperator } : f)));
                  }}
                >
                  {FILTER_OPERATORS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </select>
                {opMeta.needsValue && (
                  <input
                    aria-label="筛选值"
                    placeholder={flt.operator === 'in' || flt.operator === 'not_in' ? '多个值用逗号分隔，如 a,b,c' : '输入匹配值…'}
                    value={flt.value === null || flt.value === undefined ? '' : String(flt.value)}
                    onChange={(e) => {
                      const nextValue = e.currentTarget.value;
                      setDraftFilters((prev) => prev.map((f, i) => (i === idx ? { ...f, value: nextValue } : f)));
                    }}
                  />
                )}
                <button
                  type="button"
                  className="rd-icon"
                  aria-label="移除条件"
                  onClick={() => setDraftFilters((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            );
          })}
          <div className="db-filter-actions">
            <button
              type="button"
              className="db-tb-btn"
              disabled={columns.length === 0}
              onClick={() => setDraftFilters((prev) => [...prev, { column: columns[0].name, operator: 'eq', value: '', logic: 'AND' }])}
            >
              <Plus size={13} aria-hidden="true" />添加条件
            </button>
            <button
              type="button"
              className="db-tb-btn is-primary"
              onClick={() => {
                setAppliedFilters(draftFilters);
                setOffset(0);
                void loadData({ nextOffset: 0, nextFilters: draftFilters });
              }}
            >
              应用筛选
            </button>
            <button
              type="button"
              className="db-tb-btn"
              onClick={() => {
                setDraftFilters([]);
                setAppliedFilters([]);
                setOffset(0);
                void loadData({ nextOffset: 0, nextFilters: [] });
              }}
            >
              清空筛选
            </button>
          </div>
        </div>
      )}

      {findReplaceOpen && (
        <div className="db-filter-bar db-replace-bar" aria-label="表内批量查找替换栏">
          <div className="db-filter-row">
            <select
              aria-label="替换目标列"
              value={Math.min(findColIndex, Math.max(0, columns.length - 1))}
              onChange={(e) => setFindColIndex(Number(e.currentTarget.value))}
            >
              {columns.map((c, ci) => <option key={c.name} value={ci}>{c.name}</option>)}
            </select>
            <input
              aria-label="查找文本"
              placeholder="查找内容…"
              value={findText}
              onChange={(e) => setFindText(e.currentTarget.value)}
            />
            <input
              aria-label="替换为文本"
              placeholder="替换为…"
              value={replaceText}
              disabled={!canEdit}
              onChange={(e) => setReplaceText(e.currentTarget.value)}
            />
            <label className="rd-check">
              <input type="checkbox" checked={matchCase} onChange={(e) => setMatchCase(e.currentTarget.checked)} />
              区分大小写
            </label>
            <label className="rd-check">
              <input type="checkbox" checked={exactCell} onChange={(e) => setExactCell(e.currentTarget.checked)} />
              精确匹配
            </label>
            <span className="db-muted-chip">当前页匹配 {findMatchCount} 处</span>
            <button type="button" className="db-tb-btn is-primary" disabled={!canEdit || !findText || findMatchCount === 0} onClick={runBatchReplace}>
              全部替换
            </button>
            {replaceUndo && (
              <button type="button" className="db-tb-btn" onClick={undoLastReplace}>
                <Undo2 size={12} aria-hidden="true" />撤销替换
              </button>
            )}
            <button type="button" className="rd-icon" aria-label="关闭查找替换栏" onClick={() => setFindReplaceOpen(false)}>
              <X size={13} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      {error && <div className="db-inline-banner"><Notice tone="error">{error}</Notice></div>}
      {notice && <div className="db-inline-banner"><Notice tone="good">{notice}</Notice></div>}

      <div className="db-grid-body">
        {loading && !data ? (
          <p className="rd-loading db-pad"><Spinner />正在读取表 {table} 数据…</p>
        ) : viewMode === 'form' ? (
          <div className="db-form-view">
            {selectedRecord ? (
              <>
                <div className="db-form-nav">
                  <div className="db-toolbar-group">
                    <button
                      type="button"
                      className="db-tb-btn"
                      disabled={selectedRowIndex <= 0}
                      onClick={() => {
                        const prevRec = combinedRows[selectedRowIndex - 1];
                        if (prevRec) setSelectedRowKey(prevRec.rowKey);
                      }}
                    >
                      <ArrowLeft size={13} aria-hidden="true" />上一条
                    </button>
                    <span className="db-muted-chip">第 {selectedRowIndex + 1} / {combinedRows.length} 条</span>
                    <button
                      type="button"
                      className="db-tb-btn"
                      disabled={selectedRowIndex >= combinedRows.length - 1}
                      onClick={() => {
                        const nextRec = combinedRows[selectedRowIndex + 1];
                        if (nextRec) setSelectedRowKey(nextRec.rowKey);
                      }}
                    >
                      下一条<ArrowRight size={13} aria-hidden="true" />
                    </button>
                  </div>
                  <span className="db-muted-chip">{selectedRecord.isNew ? '新增行（待提交）' : `行号 #${offset + selectedRowIndex + 1}`}</span>
                </div>
                <div className="db-form-fields">
                  {columns.map((col, ci) => {
                    const val = selectedRecord.cells[ci] ?? null;
                    const fk = fkByColumn.get(col.name);
                    const pendingBlob = pendingBlobs[selectedRecord.rowKey]?.[ci];
                    return (
                      <label key={col.name} className="db-form-item">
                        <span>
                          <strong>{col.name}</strong>
                          <small>{col.dbType}{pendingBlob ? ` · 待上传 BLOB: ${pendingBlob.name}` : ''}</small>
                        </span>
                        <div className="db-form-input-row">
                          <input
                            aria-label={`表单字段 ${col.name}`}
                            value={val === null ? '' : cellToPlainText(val)}
                            placeholder={val === null ? 'NULL' : '""'}
                            readOnly={!canEdit || isLobRef(val)}
                            onFocus={() => setSelectedColIndex(ci)}
                            onChange={(e) => setCellValue(selectedRecord.rowKey, ci, e.currentTarget.value)}
                          />
                          {canEdit && fk && (
                            <button type="button" className="db-tb-btn" onClick={() => setFkTarget({ rowKey: selectedRecord.rowKey, colIndex: ci, fk })}>
                              <Link2 size={12} aria-hidden="true" />外键
                            </button>
                          )}
                          <button type="button" className="db-tb-btn" onClick={() => setViewerCell({ rowKey: selectedRecord.rowKey, colIndex: ci })}>
                            <Eye size={12} aria-hidden="true" />查看
                          </button>
                          {canEdit && (
                            <button type="button" className="db-tb-btn" onClick={() => setCellValue(selectedRecord.rowKey, ci, null)}>NULL</button>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              </>
            ) : (
              <p className="db-muted-pad">当前页无数据行。</p>
            )}
          </div>
        ) : viewMode === 'json' ? (
          <div className="db-raw-view">
            <div className="db-res-grid-bar">
              <span>JSON 视图 · 本页共 {combinedRows.length} 条记录</span>
              <button type="button" className="db-tb-btn" onClick={() => void writeClipboardText(api, jsonViewText).then(() => setNotice('已复制 JSON 视图内容。'))}>
                <Copy size={13} aria-hidden="true" />复制 JSON
              </button>
            </div>
            <pre className="db-ddl-pre db-view-pre" aria-label="数据 JSON 视图">{jsonViewText}</pre>
          </div>
        ) : viewMode === 'raw' ? (
          <div className="db-raw-view">
            <div className="db-res-grid-bar">
              <span>原始文本视图 (TSV) · 本页共 {combinedRows.length} 条记录</span>
              <button type="button" className="db-tb-btn" onClick={() => void writeClipboardText(api, rawViewText).then(() => setNotice('已复制原始文本内容。'))}>
                <Copy size={13} aria-hidden="true" />复制原始文本
              </button>
            </div>
            <pre className="db-ddl-pre db-view-pre" aria-label="数据原始文本视图">{rawViewText}</pre>
          </div>
        ) : (
          <div ref={scrollContainerRef} className="db-grid-scroll" role="grid" aria-label={`数据表 ${table}`}>
            <table className="db-data-table">
              <thead>
                {tableInstance.getHeaderGroups().map((hg) => (
                  <tr key={hg.id}>
                    <th className="db-row-num-th" scope="col">#</th>
                    {hg.headers.map((header, hi) => (
                      <th key={header.id} scope="col" onClick={() => setSelectedColIndex(hi)}>
                        {header.isPlaceholder ? null : <tableInstance.FlexRender header={header} />}
                      </th>
                    ))}
                  </tr>
                ))}
              </thead>
              <tbody>
                {tableRows.length === 0 ? (
                  <tr>
                    <td colSpan={columns.length + 1} className="db-empty-cell">当前页没有数据记录。</td>
                  </tr>
                ) : (
                  <>
                    {renderedVirtualRows[0] && renderedVirtualRows[0].start > 0 && (
                      <tr aria-hidden="true">
                        <td colSpan={columns.length + 1} style={{ height: renderedVirtualRows[0].start, padding: 0, border: 0 }} />
                      </tr>
                    )}
                    {renderedVirtualRows.map((vRow) => {
                      const row = tableRows[vRow.index];
                      if (!row) return null;
                      const rec = row.original;
                      const isDeleted = !rec.isNew && deletedRows.has(rec.sourceIndex);
                      const isDirtyRow = !rec.isNew && (Boolean(edits[rec.sourceIndex]) || Boolean(pendingBlobs[rec.rowKey]));
                      const isSelected = selectedRowKey === rec.rowKey;
                      return (
                        <tr
                          key={rec.rowKey}
                          data-index={vRow.index}
                          className={[
                            isSelected ? 'is-selected' : '',
                            rec.isNew ? 'is-inserted' : '',
                            isDirtyRow ? 'is-dirty' : '',
                            isDeleted ? 'is-deleted' : '',
                          ].filter(Boolean).join(' ')}
                          onClick={() => setSelectedRowKey(rec.rowKey)}
                        >
                          <td className="db-row-num-td">
                            {rec.isNew ? '+' : isDeleted ? '−' : offset + vRow.index + 1}
                          </td>
                          {row.getAllCells().map((cell, colIndex) => (
                            <td
                              key={cell.id}
                              onClick={() => {
                                setSelectedRowKey(rec.rowKey);
                                setSelectedColIndex(colIndex);
                                if (viewerCell) setViewerCell({ rowKey: rec.rowKey, colIndex });
                              }}
                              onContextMenu={(e) => handleCellContextMenu(e, vRow.index, colIndex)}
                            >
                              {renderCellContent(rec, colIndex)}
                            </td>
                          ))}
                        </tr>
                      );
                    })}
                    {renderedVirtualRows.length > 0 && (
                      <tr aria-hidden="true">
                        <td
                          colSpan={columns.length + 1}
                          style={{
                            height: Math.max(
                              0,
                              rowVirtualizer.getTotalSize() -
                                ((renderedVirtualRows[renderedVirtualRows.length - 1]?.start ?? 0) +
                                  (renderedVirtualRows[renderedVirtualRows.length - 1]?.size ?? 32)),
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
        )}

        {activeViewerRecord && activeViewerCol && viewerCell && (
          <CellViewerDrawer
            api={api}
            column={activeViewerCol}
            value={activeViewerRecord.cells[viewerCell.colIndex] ?? null}
            editable={canEdit}
            pendingBlobName={pendingBlobs[activeViewerRecord.rowKey]?.[viewerCell.colIndex]?.name}
            onUpdate={(next) => setCellValue(activeViewerRecord.rowKey, viewerCell.colIndex, next)}
            onStageBlob={(blob) => setCellBlob(activeViewerRecord.rowKey, viewerCell.colIndex, blob)}
            onClose={() => setViewerCell(undefined)}
          />
        )}
      </div>

      <footer className="db-grid-footer">
        <div className="db-pager">
          <button
            type="button"
            className="db-tb-btn"
            disabled={loading || offset === 0}
            onClick={() => {
              const nextOffset = Math.max(0, offset - limit);
              setOffset(nextOffset);
              void loadData({ nextOffset });
            }}
          >
            <ArrowLeft size={13} aria-hidden="true" />上一页
          </button>
          <span>第 {Math.floor(offset / limit) + 1} 页</span>
          <button
            type="button"
            className="db-tb-btn"
            disabled={loading || !data?.hasMore}
            onClick={() => {
              const nextOffset = offset + limit;
              setOffset(nextOffset);
              void loadData({ nextOffset });
            }}
          >
            下一页<ArrowRight size={13} aria-hidden="true" />
          </button>
          <select
            aria-label="每页行数"
            value={limit}
            onChange={(e) => {
              const nextLimit = Number(e.currentTarget.value);
              setLimit(nextLimit);
              setOffset(0);
              void loadData({ nextLimit, nextOffset: 0 });
            }}
          >
            {[50, 100, 200, 500].map((size) => <option key={size} value={size}>{size} 行/页</option>)}
          </select>
          <button type="button" className="db-tb-btn" disabled={loading} onClick={() => void loadData({ countTotal: true })}>
            {data?.totalRows !== undefined ? `总计 ${data.totalRows} 行` : '统计总行数'}
          </button>
        </div>
        <div className="db-grid-meta" aria-label="数据列本地统计">
          {activeCol && activeColStats && (
            <span className="db-col-stats-strip">
              列 <strong>{activeCol.name}</strong>：计数 {activeColStats.count} · 非空 {activeColStats.nonNull}
              {activeColStats.numericCount > 0 && activeColStats.sum !== undefined && activeColStats.avg !== undefined && (
                <> · 求和 {Number(activeColStats.sum.toFixed(4))} · 均值 {Number(activeColStats.avg.toFixed(4))} · 最小 {activeColStats.min} · 最大 {activeColStats.max}</>
              )}
            </span>
          )}
          <span>本页 {combinedRows.length} 行</span>
          {data && <span>耗时 {data.elapsedMs} ms</span>}
          {primaryKey.length > 0 && <span>主键：{primaryKey.join(', ')}</span>}
        </div>
      </footer>

      {contextMenu && (
        <div
          className="db-context-menu"
          role="menu"
          aria-label="数据网格操作菜单"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onClick={(e) => e.stopPropagation()}
        >
          <button type="button" role="menuitem" onClick={() => {
            const rec = combinedRows[contextMenu.rowIndex];
            if (rec) setViewerCell({ rowKey: rec.rowKey, colIndex: contextMenu.colIndex });
            setContextMenu(undefined);
          }}>
            <Eye size={13} aria-hidden="true" />在单元格查看器中打开
          </button>
          {canEdit && (
            <>
              <button type="button" role="menuitem" onClick={() => {
                const rec = combinedRows[contextMenu.rowIndex];
                if (rec) setCellValue(rec.rowKey, contextMenu.colIndex, null);
                setContextMenu(undefined);
              }}>
                设为 NULL
              </button>
              <button type="button" role="menuitem" onClick={() => {
                const rec = combinedRows[contextMenu.rowIndex];
                if (rec) setCellValue(rec.rowKey, contextMenu.colIndex, '');
                setContextMenu(undefined);
              }}>
                设为空串 ("")
              </button>
              {columns[contextMenu.colIndex] && fkByColumn.has(columns[contextMenu.colIndex].name) && (
                <button type="button" role="menuitem" onClick={() => {
                  const rec = combinedRows[contextMenu.rowIndex];
                  const fk = fkByColumn.get(columns[contextMenu.colIndex].name);
                  if (rec && fk) setFkTarget({ rowKey: rec.rowKey, colIndex: contextMenu.colIndex, fk });
                  setContextMenu(undefined);
                }}>
                  <Link2 size={13} aria-hidden="true" />外键参照选择…
                </button>
              )}
              <hr />
            </>
          )}
          <button type="button" role="menuitem" onClick={() => { void copySelection('cell', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
            <Copy size={13} aria-hidden="true" />复制单元格值
          </button>
          <button type="button" role="menuitem" onClick={() => { void copySelection('tsv', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
            复制为 TSV
          </button>
          <button type="button" role="menuitem" onClick={() => { void copySelection('csv', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
            复制为 CSV
          </button>
          <button type="button" role="menuitem" onClick={() => { void copySelection('json', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
            复制为 JSON
          </button>
          <button type="button" role="menuitem" onClick={() => { void copySelection('insert', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
            复制为 INSERT SQL
          </button>
          <button type="button" role="menuitem" onClick={() => { void copySelection('update', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
            复制为 UPDATE SQL
          </button>
          <button type="button" role="menuitem" onClick={() => { void copySelection('where_in', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
            复制为 WHERE IN
          </button>
          <hr />
          <button type="button" role="menuitem" onClick={() => { quickFilterByCell(contextMenu.rowIndex, contextMenu.colIndex, 'eq'); setContextMenu(undefined); }}>
            <Filter size={13} aria-hidden="true" />按此值快筛 (=)
          </button>
          <button type="button" role="menuitem" onClick={() => { quickFilterByCell(contextMenu.rowIndex, contextMenu.colIndex, 'neq'); setContextMenu(undefined); }}>
            排除此值 (!=)
          </button>
          {canEdit && (
            <>
              <hr />
              <button type="button" role="menuitem" className="is-danger" onClick={() => {
                const rec = combinedRows[contextMenu.rowIndex];
                if (rec) toggleDeleteSelectedRow(rec.rowKey);
                setContextMenu(undefined);
              }}>
                <Trash2 size={13} aria-hidden="true" />标记 / 取消删除此行
              </button>
            </>
          )}
        </div>
      )}

      {fkTarget && session && (
        <FkLookupModal
          api={api}
          sessionId={session.sessionId}
          database={database}
          schema={schema}
          fk={fkTarget.fk}
          onSelect={(val) => {
            setCellValue(fkTarget.rowKey, fkTarget.colIndex, val);
            setFkTarget(undefined);
          }}
          onCancel={() => setFkTarget(undefined)}
        />
      )}

      {previewSql && (
        <Modal
          title="确认提交数据变更"
          description="请核对即将执行的变更 SQL 后再提交至目标表。"
          onDismiss={() => setPreviewSql(undefined)}
          busy={saving}
        >
          <div className="rd-dialog-body">
            <pre className="db-ddl-pre">{previewSql.join('\n')}</pre>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={saving} onClick={() => setPreviewSql(undefined)}>取消</button>
            <button type="button" className="rd-button danger" disabled={saving} onClick={() => void applyChanges(false)}>
              {saving && <Spinner />}确认执行变更
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
