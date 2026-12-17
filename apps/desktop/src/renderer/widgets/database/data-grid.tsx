import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  ClipboardEvent as ReactClipboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
} from 'react';
import {
  ArrowLeft, ArrowRight, ClipboardPaste, Code2, Columns3, Copy, CopyPlus,
  ExternalLink, Eye, FileCode2, FileText, Filter, KeyRound, Link2, Lock, Pin,
  PinOff, Plus, Redo2, RefreshCw, Replace, RotateCcw, Save, Search, Table2,
  Trash2, Undo2, X,
} from 'lucide-react';
import { createColumnHelper, tableFeatures, useTable } from '@tanstack/react-table';
import { useVirtualizer } from '@tanstack/react-virtual';
import type {
  Bridge,
  DbCellValue,
  DbColumnDef,
  DbConnection,
  DbDataBrowseResult,
  DbDataChange,
  DbDataFilter,
  DbDataFilterGroup,
  DbDataSort,
  DbFilterOperator,
  DbForeignKeyDef,
  DbLookupFkResult,
  DbSessionSummary,
  DbTableInspect,
} from '@relaydock/protocol';
import { bytesLabel, faultText } from '../../core';
import { readClipboardText, writeClipboardText } from '../../lib/clipboard';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import {
  CellViewerDrawer,
  ColumnVisibilityPopover,
  FILTER_OPERATORS,
  InlineCellEditor,
  NestedFilterBuilder,
  countFilterGroupConditions,
  filterGroupToFlatFilters,
  flatFiltersToFilterGroup,
  formatFilterGroupSummary,
  normalizeFilterGroupForRpc,
  normalizeFiltersForRpc,
  parseTsvMatrix,
} from './data-grid-editors';
import {
  cellDisplaySummary,
  cellToPlainText,
  computeColumnStats,
  isLobRef,
  serializeRowsToCsv,
  serializeRowsToInsertSql,
  serializeRowsToJson,
  serializeRowsToTsv,
  serializeRowsToUpdateSql,
  serializeValuesToWhereIn,
} from './utils';

interface GridRowRecord {
  rowKey: string;
  sourceIndex: number;
  isNew: boolean;
  cells: DbCellValue[];
}

interface GridMutationState {
  edits: Record<number, Record<number, DbCellValue>>;
  newRows: Array<{ key: string; cells: DbCellValue[] }>;
  deletedRows: Set<number>;
  pendingBlobs: Record<string, Record<number, { token: string; name: string }>>;
  pendingHex: Record<string, Record<number, string>>;
  defaultCells: Record<string, Set<number>>;
}

interface UndoEntry {
  label: string;
  state: GridMutationState;
}

const MAX_UNDO_STEPS = 50;
const MIN_COL_WIDTH = 64;
const MAX_COL_WIDTH = 640;
const DEFAULT_COL_WIDTH = 140;
const ROW_GUTTER_WIDTH = 64;

const gridFeatures = tableFeatures({});
const columnHelper = createColumnHelper<typeof gridFeatures, GridRowRecord>();

function createEmptyMutationState(): GridMutationState {
  return {
    edits: {},
    newRows: [],
    deletedRows: new Set<number>(),
    pendingBlobs: {},
    pendingHex: {},
    defaultCells: {},
  };
}

function cloneMutationState(src: GridMutationState): GridMutationState {
  const edits: Record<number, Record<number, DbCellValue>> = {};
  for (const [k, rowMap] of Object.entries(src.edits)) {
    edits[Number(k)] = { ...rowMap };
  }
  const newRows = src.newRows.map((nr) => ({ key: nr.key, cells: [...nr.cells] }));
  const deletedRows = new Set<number>(src.deletedRows);
  const pendingBlobs: Record<string, Record<number, { token: string; name: string }>> = {};
  for (const [rk, map] of Object.entries(src.pendingBlobs)) {
    pendingBlobs[rk] = { ...map };
  }
  const pendingHex: Record<string, Record<number, string>> = {};
  for (const [rk, map] of Object.entries(src.pendingHex)) {
    pendingHex[rk] = { ...map };
  }
  const defaultCells: Record<string, Set<number>> = {};
  for (const [rk, set] of Object.entries(src.defaultCells)) {
    defaultCells[rk] = new Set<number>(set);
  }
  return { edits, newRows, deletedRows, pendingBlobs, pendingHex, defaultCells };
}

function stripSqlDefaultQuotes(raw: string): string {
  const trimmed = raw.trim();
  if ((trimmed.startsWith('\'') && trimmed.endsWith('\'')) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
    return trimmed.slice(1, -1).replace(/''/g, '\'');
  }
  return trimmed;
}

function isEditableElementFocused(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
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

function isUsableSessionForDatabase(
  session: DbSessionSummary | undefined,
  database?: string,
): session is DbSessionSummary {
  if (!session || session.state === 'closed' || session.state === 'disconnected') return false;
  const targetDb = database?.trim();
  if (!targetDb) return true;
  if (session.databaseName) {
    return session.databaseName === targetDb;
  }
  return session.engine === 'sqlite' && targetDb === 'main';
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
  onNavigateToFkTarget?: (target: { table: string; column: string; value: DbCellValue; schema?: string }) => void;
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
  onNavigateToFkTarget,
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
  const [filterMode, setFilterMode] = useState<'simple' | 'group'>('simple');
  const [draftFilters, setDraftFilters] = useState<DbDataFilter[]>(() => (initialFilters ? [...initialFilters] : []));
  const [appliedFilters, setAppliedFilters] = useState<DbDataFilter[]>(() => (initialFilters ? [...initialFilters] : []));
  const [draftFilterGroup, setDraftFilterGroup] = useState<DbDataFilterGroup>({ logic: 'AND', conditions: [] });
  const [appliedFilterGroup, setAppliedFilterGroup] = useState<DbDataFilterGroup | undefined>(undefined);
  const [viewMode, setViewMode] = useState<'grid' | 'form' | 'json' | 'raw'>('grid');

  // Column spreadsheet layout state
  const [columnOrder, setColumnOrder] = useState<number[]>([]);
  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(() => new Set());
  const [pinnedColumns, setPinnedColumns] = useState<string[]>([]);
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const [colPickerOpen, setColPickerOpen] = useState(false);
  const [dragColIndex, setDragColIndex] = useState<number>();
  const [dragOverColIndex, setDragOverColIndex] = useState<number>();
  const [secondarySortCol, setSecondarySortCol] = useState<string>('');

  // Local edit staging + universal Undo/Redo (up to 50 steps)
  const [edits, setEdits] = useState<Record<number, Record<number, DbCellValue>>>({});
  const [newRows, setNewRows] = useState<Array<{ key: string; cells: DbCellValue[] }>>([]);
  const [deletedRows, setDeletedRows] = useState<Set<number>>(() => new Set());
  const [pendingBlobs, setPendingBlobs] = useState<Record<string, Record<number, { token: string; name: string }>>>({});
  const [pendingHex, setPendingHex] = useState<Record<string, Record<number, string>>>({});
  const [defaultCells, setDefaultCells] = useState<Record<string, Set<number>>>({});
  const [undoStack, setUndoStack] = useState<UndoEntry[]>([]);
  const [redoStack, setRedoStack] = useState<UndoEntry[]>([]);

  const mutationRef = useRef<GridMutationState>(createEmptyMutationState());
  const undoStackRef = useRef<UndoEntry[]>([]);
  const redoStackRef = useRef<UndoEntry[]>([]);

  // Selection & row checkboxes
  const [selectedRowKey, setSelectedRowKey] = useState<string>();
  const [selectedColIndex, setSelectedColIndex] = useState<number>(0);
  const [selectionAnchor, setSelectionAnchor] = useState<{ row: number; col: number }>();
  const [selectionFocus, setSelectionFocus] = useState<{ row: number; col: number }>();
  const [checkedRowKeys, setCheckedRowKeys] = useState<Set<string>>(() => new Set());
  const [batchFillValue, setBatchFillValue] = useState('');
  const isSelectingRectRef = useRef(false);

  // Active overlays / inline editor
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
    state: GridMutationState;
    replacedCount: number;
  }>();

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const resizingCleanupRef = useRef<(() => void) | null>(null);
  const isResizingRef = useRef(false);

  const columns = useMemo(() => data?.columns ?? [], [data?.columns]);
  const primaryKey = useMemo(() => data?.primaryKey ?? [], [data?.primaryKey]);
  const readOnly = Boolean(connection.readOnly || session?.readOnly || objectKind !== 'table');
  const canEdit = Boolean(data?.editable && !readOnly);

  const colDefByName = useMemo(() => {
    const map = new Map<string, DbColumnDef>();
    for (const c of inspect?.columns ?? []) {
      map.set(c.name, c);
    }
    return map;
  }, [inspect]);

  const generatedColumns = useMemo(() => {
    const set = new Set<string>();
    for (const c of inspect?.columns ?? []) {
      if (c.generatedExpr && c.generatedExpr.trim() !== '') {
        set.add(c.name);
      }
    }
    return set;
  }, [inspect]);

  const fkByColumn = useMemo(() => {
    const map = new Map<string, DbForeignKeyDef>();
    for (const fk of inspect?.foreignKeys ?? []) {
      if (fk.columns[0]) map.set(fk.columns[0], fk);
    }
    return map;
  }, [inspect]);

  // Reconcile column order when table column set changes
  const columnsSignature = useMemo(() => columns.map((c) => c.name).join('\0'), [columns]);
  const lastColSigRef = useRef<string>('');
  useEffect(() => {
    if (columnsSignature === lastColSigRef.current) return;
    lastColSigRef.current = columnsSignature;
    setColumnOrder(columns.map((_, idx) => idx));
    setHiddenColumns(new Set());
    setPinnedColumns([]);
    setColumnWidths({});
    setSecondarySortCol(columns[0]?.name ?? '');
  }, [columns, columnsSignature]);

  const effectiveColumnOrder = useMemo(() => {
    if (columnOrder.length === columns.length && columns.length > 0) return columnOrder;
    return columns.map((_, idx) => idx);
  }, [columnOrder, columns]);

  const pinnedSet = useMemo(() => new Set(pinnedColumns), [pinnedColumns]);

  const visibleColumnIndices = useMemo(() => {
    const nameToOrig = new Map<string, number>();
    columns.forEach((c, idx) => nameToOrig.set(c.name, idx));
    const pinnedVisible: number[] = [];
    for (const name of pinnedColumns) {
      if (hiddenColumns.has(name)) continue;
      const origIdx = nameToOrig.get(name);
      if (origIdx !== undefined) pinnedVisible.push(origIdx);
    }
    const pinnedIdxSet = new Set(pinnedVisible);
    const unpinnedVisible: number[] = [];
    for (const origIdx of effectiveColumnOrder) {
      const col = columns[origIdx];
      if (!col || hiddenColumns.has(col.name) || pinnedIdxSet.has(origIdx)) continue;
      unpinnedVisible.push(origIdx);
    }
    return [...pinnedVisible, ...unpinnedVisible];
  }, [columns, effectiveColumnOrder, hiddenColumns, pinnedColumns]);

  const pinnedLeftOffsets = useMemo(() => {
    const map = new Map<string, number>();
    let accLeft = ROW_GUTTER_WIDTH;
    for (const origIdx of visibleColumnIndices) {
      const col = columns[origIdx];
      if (!col || !pinnedSet.has(col.name)) continue;
      map.set(col.name, accLeft);
      accLeft += columnWidths[col.name] ?? DEFAULT_COL_WIDTH;
    }
    return map;
  }, [columnWidths, columns, pinnedSet, visibleColumnIndices]);

  // Synchronize React state from a GridMutationState
  const commitMutationStateToReact = useCallback((next: GridMutationState) => {
    mutationRef.current = next;
    setEdits(next.edits);
    setNewRows(next.newRows);
    setDeletedRows(next.deletedRows);
    setPendingBlobs(next.pendingBlobs);
    setPendingHex(next.pendingHex);
    setDefaultCells(next.defaultCells);
  }, []);

  const resetAllMutations = useCallback(() => {
    const empty = createEmptyMutationState();
    commitMutationStateToReact(empty);
    undoStackRef.current = [];
    redoStackRef.current = [];
    setUndoStack([]);
    setRedoStack([]);
    setReplaceUndo(undefined);
  }, [commitMutationStateToReact]);

  const applyMutation = useCallback((label: string, mutator: (draft: GridMutationState) => GridMutationState | null): boolean => {
    const before = cloneMutationState(mutationRef.current);
    const working = cloneMutationState(mutationRef.current);
    const after = mutator(working);
    if (!after) return false;
    const nextUndo = [...undoStackRef.current, { label, state: before }].slice(-MAX_UNDO_STEPS);
    undoStackRef.current = nextUndo;
    redoStackRef.current = [];
    setUndoStack(nextUndo);
    setRedoStack([]);
    commitMutationStateToReact(after);
    return true;
  }, [commitMutationStateToReact]);

  const handleUndo = useCallback(() => {
    if (undoStackRef.current.length === 0) return;
    const prevEntry = undoStackRef.current[undoStackRef.current.length - 1];
    const nextUndo = undoStackRef.current.slice(0, -1);
    const currentSnapshot = cloneMutationState(mutationRef.current);
    const nextRedo = [...redoStackRef.current, { label: prevEntry.label, state: currentSnapshot }].slice(-MAX_UNDO_STEPS);
    undoStackRef.current = nextUndo;
    redoStackRef.current = nextRedo;
    setUndoStack(nextUndo);
    setRedoStack(nextRedo);
    commitMutationStateToReact(cloneMutationState(prevEntry.state));
    setEditingCell(undefined);
    setNotice(`已撤销：${prevEntry.label}`);
  }, [commitMutationStateToReact]);

  const handleRedo = useCallback(() => {
    if (redoStackRef.current.length === 0) return;
    const nextEntry = redoStackRef.current[redoStackRef.current.length - 1];
    const nextRedo = redoStackRef.current.slice(0, -1);
    const currentSnapshot = cloneMutationState(mutationRef.current);
    const nextUndo = [...undoStackRef.current, { label: nextEntry.label, state: currentSnapshot }].slice(-MAX_UNDO_STEPS);
    undoStackRef.current = nextUndo;
    redoStackRef.current = nextRedo;
    setUndoStack(nextUndo);
    setRedoStack(nextRedo);
    commitMutationStateToReact(cloneMutationState(nextEntry.state));
    setEditingCell(undefined);
    setNotice(`已重做：${nextEntry.label}`);
  }, [commitMutationStateToReact]);

  const loadData = useCallback(async (opts?: {
    nextOffset?: number;
    nextLimit?: number;
    nextSorts?: DbDataSort[];
    nextFilters?: DbDataFilter[];
    nextFilterGroup?: DbDataFilterGroup | null;
    countTotal?: boolean;
  }) => {
    setLoading(true);
    setError('');
    try {
      const activeSession = isUsableSessionForDatabase(session, database) ? session : await onEnsureSession();
      const effectiveOffset = opts?.nextOffset ?? offset;
      const effectiveLimit = opts?.nextLimit ?? limit;
      const effectiveSorts = opts?.nextSorts ?? sorts;

      let effectiveGroup: DbDataFilterGroup | undefined;
      let effectiveFilters: DbDataFilter[] = [];
      if (opts?.nextFilterGroup !== undefined) {
        effectiveGroup = opts.nextFilterGroup ? normalizeFilterGroupForRpc(opts.nextFilterGroup) : undefined;
      } else if (opts?.nextFilters !== undefined) {
        effectiveFilters = normalizeFiltersForRpc(opts.nextFilters);
      } else if (appliedFilterGroup) {
        effectiveGroup = normalizeFilterGroupForRpc(appliedFilterGroup);
      } else {
        effectiveFilters = normalizeFiltersForRpc(appliedFilters);
      }

      const res = await api.call('db.data.browse', {
        sessionId: activeSession.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        table,
        ...(effectiveGroup
          ? { filterGroup: effectiveGroup }
          : effectiveFilters.length > 0
            ? { filters: effectiveFilters }
            : {}),
        ...(effectiveSorts.length > 0 ? { sorts: effectiveSorts } : {}),
        limit: effectiveLimit,
        offset: effectiveOffset,
        ...(opts?.countTotal ? { countTotal: true } : {}),
      });
      setData(res);
      resetAllMutations();
      setEditingCell(undefined);
      setSelectionAnchor(undefined);
      setSelectionFocus(undefined);
      setCheckedRowKeys(new Set());
      onLog?.('info', table, `读取 ${res.rows.length} 行（耗时 ${res.elapsedMs} ms）`);
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', table, msg);
    } finally {
      setLoading(false);
    }
  }, [api, appliedFilterGroup, appliedFilters, database, limit, offset, onEnsureSession, onLog, resetAllMutations, schema, session, sorts, table]);

  const lastFilterNonceRef = useRef<number | undefined>(filterNonce);

  useEffect(() => {
    void loadData({ nextFilters: initialFilters });
    api.call('db.meta.inspectObject', {
      connectionId: connection.id,
      ...(database ? { database } : {}),
      ...(schema ? { schema } : {}),
      kind: objectKind,
      name: table,
    }).then(setInspect).catch(() => { /* Inspect is best-effort for FK and generated column metadata. */ });
  }, [connection.id, database, schema, table]);

  useEffect(() => {
    if (filterNonce === undefined || filterNonce === lastFilterNonceRef.current) return;
    lastFilterNonceRef.current = filterNonce;
    const next = initialFilters ? [...initialFilters] : [];
    setFilterMode('simple');
    setDraftFilters(next);
    setAppliedFilters(next);
    setAppliedFilterGroup(undefined);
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

  useEffect(() => {
    if (!colPickerOpen) return;
    const close = () => setColPickerOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [colPickerOpen]);

  useEffect(() => {
    const stopRectDrag = () => {
      isSelectingRectRef.current = false;
    };
    window.addEventListener('mouseup', stopRectDrag);
    return () => {
      window.removeEventListener('mouseup', stopRectDrag);
      resizingCleanupRef.current?.();
    };
  }, []);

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
    for (const [rk, map] of Object.entries(pendingHex)) {
      if (Object.keys(map).length > 0) keys.add(rk);
    }
    for (const [rk, set] of Object.entries(defaultCells)) {
      if (set.size > 0) keys.add(rk);
    }
    return keys;
  }, [defaultCells, deletedRows, edits, newRows, pendingBlobs, pendingHex]);

  const dirtyCount = dirtyRowKeys.size;

  const setCellBlob = useCallback((rowKey: string, colIndex: number, blob?: { token: string; name: string }) => {
    if (!canEdit) return;
    const col = columns[colIndex];
    if (col && generatedColumns.has(col.name)) {
      setNotice(`列 ${col.name} 为生成列（只读），禁止修改。`);
      return;
    }
    applyMutation(blob ? '暂存 BLOB 文件' : '取消 BLOB 暂存', (draft) => {
      const rowMap = { ...(draft.pendingBlobs[rowKey] ?? {}) };
      if (!blob) delete rowMap[colIndex];
      else rowMap[colIndex] = blob;
      if (Object.keys(rowMap).length === 0) delete draft.pendingBlobs[rowKey];
      else draft.pendingBlobs[rowKey] = rowMap;

      if (blob) {
        if (draft.pendingHex[rowKey]) {
          delete draft.pendingHex[rowKey][colIndex];
          if (Object.keys(draft.pendingHex[rowKey]).length === 0) delete draft.pendingHex[rowKey];
        }
        if (draft.defaultCells[rowKey]) {
          draft.defaultCells[rowKey].delete(colIndex);
          if (draft.defaultCells[rowKey].size === 0) delete draft.defaultCells[rowKey];
        }
      }
      return draft;
    });
  }, [applyMutation, canEdit, columns, generatedColumns]);

  const setCellHex = useCallback((rowKey: string, colIndex: number, hex?: string) => {
    if (!canEdit) {
      setNotice(readOnly ? '当前连接处于只读模式，禁止修改表数据。' : '当前表缺少主键或不可编辑。');
      return;
    }
    const col = columns[colIndex];
    if (col && generatedColumns.has(col.name)) {
      setNotice(`列 ${col.name} 为生成列（只读），禁止修改。`);
      return;
    }
    applyMutation(hex !== undefined ? '修改二进制 Hex' : '取消 Hex 修改', (draft) => {
      const rowMap = { ...(draft.pendingHex[rowKey] ?? {}) };
      if (hex === undefined) delete rowMap[colIndex];
      else rowMap[colIndex] = hex;
      if (Object.keys(rowMap).length === 0) delete draft.pendingHex[rowKey];
      else draft.pendingHex[rowKey] = rowMap;

      if (hex !== undefined) {
        // Strictly isolate hexUpdates from plain text edits and blobTokens
        if (!rowKey.startsWith('new-')) {
          const sourceIndex = Number(rowKey.slice(4));
          if (draft.edits[sourceIndex]) {
            delete draft.edits[sourceIndex][colIndex];
            if (Object.keys(draft.edits[sourceIndex]).length === 0) delete draft.edits[sourceIndex];
          }
        }
        if (draft.pendingBlobs[rowKey]) {
          delete draft.pendingBlobs[rowKey][colIndex];
          if (Object.keys(draft.pendingBlobs[rowKey]).length === 0) delete draft.pendingBlobs[rowKey];
        }
        if (draft.defaultCells[rowKey]) {
          draft.defaultCells[rowKey].delete(colIndex);
          if (draft.defaultCells[rowKey].size === 0) delete draft.defaultCells[rowKey];
        }
      }
      return draft;
    });
  }, [applyMutation, canEdit, columns, generatedColumns, readOnly]);

  const setCellValue = useCallback((rowKey: string, colIndex: number, nextValue: DbCellValue) => {
    if (!canEdit) {
      setNotice(readOnly ? '当前连接处于只读模式，禁止修改表数据。' : '当前表缺少主键或不可编辑。');
      return;
    }
    const col = columns[colIndex];
    if (col && generatedColumns.has(col.name)) {
      setNotice(`列 ${col.name} 为生成列（只读），禁止编辑。`);
      return;
    }
    applyMutation(`编辑列 ${col?.name ?? ''}`, (draft) => {
      let changed = false;
      if (draft.defaultCells[rowKey]?.has(colIndex)) {
        draft.defaultCells[rowKey].delete(colIndex);
        if (draft.defaultCells[rowKey].size === 0) delete draft.defaultCells[rowKey];
        changed = true;
      }
      if (draft.pendingHex[rowKey] && colIndex in draft.pendingHex[rowKey]) {
        delete draft.pendingHex[rowKey][colIndex];
        if (Object.keys(draft.pendingHex[rowKey]).length === 0) delete draft.pendingHex[rowKey];
        changed = true;
      }
      if (rowKey.startsWith('new-')) {
        const target = draft.newRows.find((nr) => nr.key === rowKey);
        if (!target) return null;
        if (target.cells[colIndex] !== nextValue) {
          target.cells[colIndex] = nextValue;
          changed = true;
        }
        return changed ? draft : null;
      }
      const sourceIndex = Number(rowKey.slice(4));
      const originalVal = data?.rows[sourceIndex]?.[colIndex] ?? null;
      const curVal = draft.edits[sourceIndex] && colIndex in draft.edits[sourceIndex]
        ? draft.edits[sourceIndex][colIndex]
        : originalVal;
      if (curVal === nextValue && !changed) return null;

      const rowMap = { ...(draft.edits[sourceIndex] ?? {}) };
      if (nextValue === originalVal) {
        delete rowMap[colIndex];
      } else {
        rowMap[colIndex] = nextValue;
      }
      if (Object.keys(rowMap).length === 0) delete draft.edits[sourceIndex];
      else draft.edits[sourceIndex] = rowMap;
      return draft;
    });
  }, [applyMutation, canEdit, columns, data?.rows, generatedColumns, readOnly]);

  const setCellDefault = useCallback((rowKey: string, colIndex: number) => {
    if (!canEdit) {
      setNotice(readOnly ? '当前连接处于只读模式，禁止修改表数据。' : '当前表缺少主键或不可编辑。');
      return;
    }
    const col = columns[colIndex];
    if (!col) return;
    if (generatedColumns.has(col.name)) {
      setNotice(`列 ${col.name} 为生成列（只读），禁止修改。`);
      return;
    }
    const colDef = colDefByName.get(col.name);
    const applied = applyMutation(`设为 DEFAULT (${col.name})`, (draft) => {
      if (draft.pendingBlobs[rowKey]) {
        delete draft.pendingBlobs[rowKey][colIndex];
        if (Object.keys(draft.pendingBlobs[rowKey]).length === 0) delete draft.pendingBlobs[rowKey];
      }
      if (draft.pendingHex[rowKey]) {
        delete draft.pendingHex[rowKey][colIndex];
        if (Object.keys(draft.pendingHex[rowKey]).length === 0) delete draft.pendingHex[rowKey];
      }

      if (rowKey.startsWith('new-')) {
        const set = new Set(draft.defaultCells[rowKey] ?? []);
        set.add(colIndex);
        draft.defaultCells[rowKey] = set;
        const target = draft.newRows.find((nr) => nr.key === rowKey);
        if (target) target.cells[colIndex] = null;
        return draft;
      }

      const sourceIndex = Number(rowKey.slice(4));
      const set = new Set(draft.defaultCells[rowKey] ?? []);
      set.add(colIndex);
      draft.defaultCells[rowKey] = set;
      if (colDef?.defaultValue !== undefined && !colDef.defaultIsExpr) {
        const literalDefault = stripSqlDefaultQuotes(colDef.defaultValue);
        draft.edits[sourceIndex] = { ...(draft.edits[sourceIndex] ?? {}), [colIndex]: literalDefault };
      } else if (col.nullable) {
        draft.edits[sourceIndex] = { ...(draft.edits[sourceIndex] ?? {}), [colIndex]: null };
      }
      return draft;
    });
    if (applied) {
      setNotice(
        rowKey.startsWith('new-')
          ? `列 ${col.name} 已标记为 DEFAULT（插入时将交由数据库填充默认值）。`
          : colDef?.defaultValue !== undefined && !colDef.defaultIsExpr
            ? `列 ${col.name} 已设为列默认值 (${stripSqlDefaultQuotes(colDef.defaultValue)})。`
            : `列 ${col.name} 已标记为 DEFAULT。`,
      );
    }
  }, [applyMutation, canEdit, colDefByName, columns, generatedColumns, readOnly]);

  // Column operations: sort, pin, hide, reorder, resize
  const toggleSort = useCallback((colName: string, append = false) => {
    let nextSorts: DbDataSort[];
    if (append) {
      const idx = sorts.findIndex((s) => s.column === colName);
      if (idx === -1) {
        nextSorts = [...sorts, { column: colName, direction: 'asc' }];
      } else if (sorts[idx].direction === 'asc') {
        nextSorts = sorts.map((s, i) => (i === idx ? { ...s, direction: 'desc' } : s));
      } else {
        nextSorts = sorts.filter((_, i) => i !== idx);
      }
    } else {
      const onlyThis = sorts.length === 1 && sorts[0].column === colName ? sorts[0] : undefined;
      nextSorts = !onlyThis
        ? [{ column: colName, direction: 'asc' }]
        : onlyThis.direction === 'asc'
          ? [{ column: colName, direction: 'desc' }]
          : [];
    }
    setSorts(nextSorts);
    setOffset(0);
    void loadData({ nextOffset: 0, nextSorts });
  }, [loadData, sorts]);

  const removeSortColumn = useCallback((colName: string) => {
    const nextSorts = sorts.filter((s) => s.column !== colName);
    setSorts(nextSorts);
    setOffset(0);
    void loadData({ nextOffset: 0, nextSorts });
  }, [loadData, sorts]);

  const flipSortDirection = useCallback((colName: string) => {
    const nextSorts: DbDataSort[] = sorts.map((s) => (
      s.column === colName ? { ...s, direction: s.direction === 'asc' ? 'desc' : 'asc' } : s
    ));
    setSorts(nextSorts);
    setOffset(0);
    void loadData({ nextOffset: 0, nextSorts });
  }, [loadData, sorts]);

  const togglePinColumn = useCallback((colName: string) => {
    setPinnedColumns((prev) => (prev.includes(colName) ? prev.filter((c) => c !== colName) : [...prev, colName]));
  }, []);

  const toggleColumnVisibility = useCallback((colName: string) => {
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      if (next.has(colName)) {
        next.delete(colName);
      } else {
        if (columns.length - next.size <= 1) return prev;
        next.add(colName);
      }
      return next;
    });
  }, [columns.length]);

  const reorderColumns = useCallback((fromOrigIdx: number, toOrigIdx: number) => {
    if (!Number.isInteger(fromOrigIdx) || !Number.isInteger(toOrigIdx) || fromOrigIdx === toOrigIdx) return;
    setColumnOrder((prev) => {
      const base = prev.length === columns.length ? [...prev] : columns.map((_, idx) => idx);
      const fromPos = base.indexOf(fromOrigIdx);
      const toPos = base.indexOf(toOrigIdx);
      if (fromPos === -1 || toPos === -1) return prev;
      const [moved] = base.splice(fromPos, 1);
      base.splice(toPos, 0, moved);
      return base;
    });
  }, [columns]);

  const moveColumnByDelta = useCallback((origIdx: number, delta: -1 | 1) => {
    setColumnOrder((prev) => {
      const base = prev.length === columns.length ? [...prev] : columns.map((_, idx) => idx);
      const pos = base.indexOf(origIdx);
      const targetPos = pos + delta;
      if (pos === -1 || targetPos < 0 || targetPos >= base.length) return prev;
      const [moved] = base.splice(pos, 1);
      base.splice(targetPos, 0, moved);
      return base;
    });
  }, [columns]);

  const startColumnResize = useCallback((
    event: ReactMouseEvent<HTMLElement> | ReactPointerEvent<HTMLElement>,
    colName: string,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (isResizingRef.current) return;
    isResizingRef.current = true;

    const th = event.currentTarget.closest('th');
    const measured = th?.getBoundingClientRect().width ?? 0;
    const startWidth = columnWidths[colName] ?? (measured >= MIN_COL_WIDTH ? Math.round(measured) : DEFAULT_COL_WIDTH);
    const startX = event.clientX;

    const onMove = (ev: MouseEvent | PointerEvent) => {
      const nextWidth = Math.min(MAX_COL_WIDTH, Math.max(MIN_COL_WIDTH, Math.round(startWidth + (ev.clientX - startX))));
      setColumnWidths((prev) => (prev[colName] === nextWidth ? prev : { ...prev, [colName]: nextWidth }));
    };

    const cleanup = () => {
      isResizingRef.current = false;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('pointerup', cleanup);
      window.removeEventListener('mouseup', cleanup);
      resizingCleanupRef.current = null;
    };

    resizingCleanupRef.current = cleanup;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('pointerup', cleanup);
    window.addEventListener('mouseup', cleanup);
  }, [columnWidths]);

  const resetColumnWidth = useCallback((colName: string) => {
    setColumnWidths((prev) => {
      if (!(colName in prev)) return prev;
      const next = { ...prev };
      delete next[colName];
      return next;
    });
  }, []);

  // TanStack Table v9 columns memo: strictly free of editingCell / sorts / pinned / selection dependencies so DOM never remounts on interaction!
  const tableColumns = useMemo(() => {
    return visibleColumnIndices.map((origColIndex) => {
      const col = columns[origColIndex];
      return columnHelper.display({
        id: `col-${origColIndex}-${col.name}`,
        header: () => col.name,
        cell: (info) => info.row.original.cells[origColIndex] ?? null,
      });
    });
  }, [columns, visibleColumnIndices]);

  function renderHeaderContent(origColIndex: number) {
    const col = columns[origColIndex];
    if (!col) return null;
    const fk = fkByColumn.get(col.name);
    const colDef = colDefByName.get(col.name);
    const isGenerated = Boolean(colDef?.generatedExpr && colDef.generatedExpr.trim() !== '');
    const isPinned = pinnedSet.has(col.name);
    const sortIdx = sorts.findIndex((s) => s.column === col.name);
    const sort = sortIdx >= 0 ? sorts[sortIdx] : undefined;

    return (
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, paddingRight: 10, minWidth: 0 }}>
        <button
          type="button"
          className="db-col-header-btn"
          title={`${col.name} (${col.dbType})${col.primaryKey ? ' · 主键' : ''}${isGenerated ? ' · 生成列(只读)' : ''} · 点击单列排序，Shift+点击多列排序`}
          onClick={(e) => {
            e.stopPropagation();
            toggleSort(col.name, e.shiftKey);
          }}
        >
          {col.primaryKey && <KeyRound size={12} aria-hidden="true" className="db-pk-icon" />}
          {fk && <Link2 size={12} aria-hidden="true" className="db-fk-icon" />}
          {isGenerated && <Lock size={11} aria-hidden="true" style={{ color: 'var(--quiet)' }} />}
          <span className="db-col-name">{col.name}</span>
          <small className="db-col-type">{col.dbType}</small>
          {sort && (
            <span
              className="db-sort-badge"
              style={{
                fontFamily: 'var(--mono)',
                fontSize: '0.7rem',
                color: 'var(--accent, #3b82f6)',
                fontWeight: 700,
                marginLeft: 2,
              }}
            >
              {sortIdx + 1}{sort.direction === 'asc' ? '↑' : '↓'}
            </span>
          )}
        </button>
        <button
          type="button"
          className={`rd-icon${isPinned ? ' is-active' : ''}`}
          aria-label={isPinned ? `取消冻结列 ${col.name}` : `冻结列 ${col.name}`}
          title={isPinned ? '取消冻结列' : '冻结到左侧'}
          style={{ marginInlineStart: 'auto', opacity: isPinned ? 1 : 0.55 }}
          onClick={(e) => {
            e.stopPropagation();
            togglePinColumn(col.name);
          }}
        >
          {isPinned ? <PinOff size={11} aria-hidden="true" /> : <Pin size={11} aria-hidden="true" />}
        </button>
      </div>
    );
  }

  function renderCellContent(rec: GridRowRecord, origColIndex: number) {
    const col = columns[origColIndex];
    if (!col) return null;
    const fk = fkByColumn.get(col.name);
    const colDef = colDefByName.get(col.name);
    const isGenerated = generatedColumns.has(col.name);
    const cellVal = rec.cells[origColIndex] ?? null;
    const isDirty = !rec.isNew && edits[rec.sourceIndex] && origColIndex in edits[rec.sourceIndex];
    const isDefault = Boolean(defaultCells[rec.rowKey]?.has(origColIndex));
    const pendingBlob = pendingBlobs[rec.rowKey]?.[origColIndex];
    const pendingHexVal = pendingHex[rec.rowKey]?.[origColIndex];
    const isEditing = editingCell?.rowKey === rec.rowKey && editingCell.colIndex === origColIndex;

    if (isEditing && !isGenerated) {
      return (
        <InlineCellEditor
          column={col}
          colDef={colDef}
          initialValue={editingCell.value}
          fk={fk}
          onCommit={(nextVal) => {
            setCellValue(rec.rowKey, origColIndex, nextVal);
            setEditingCell(undefined);
          }}
          onCancel={() => setEditingCell(undefined)}
          onOpenFkLookup={fk ? () => {
            setEditingCell(undefined);
            setFkTarget({ rowKey: rec.rowKey, colIndex: origColIndex, fk });
          } : undefined}
        />
      );
    }

    const isCellDirty = isDirty || isDefault || Boolean(pendingBlob) || pendingHexVal !== undefined;
    const canJumpFk = Boolean(
      fk &&
      onNavigateToFkTarget &&
      cellVal !== null &&
      cellVal !== undefined &&
      cellVal !== '' &&
      !isLobRef(cellVal),
    );

    return (
      <div
        className={`db-cell-val${isCellDirty ? ' is-dirty' : ''}${isGenerated ? ' is-generated' : ''}`}
        onDoubleClick={() => {
          setSelectedRowKey(rec.rowKey);
          setSelectedColIndex(origColIndex);
          if (!canEdit || isGenerated || isLobRef(cellVal) || pendingBlob || pendingHexVal !== undefined) {
            setViewerCell({ rowKey: rec.rowKey, colIndex: origColIndex });
            return;
          }
          setEditingCell({ rowKey: rec.rowKey, colIndex: origColIndex, value: cellVal === null ? '' : String(cellVal) });
        }}
      >
        {pendingBlob ? (
          <span className="db-lob-tag is-pending-blob">待上传 BLOB: {pendingBlob.name}</span>
        ) : pendingHexVal !== undefined ? (
          <span className="db-lob-tag is-pending-blob">待写入 Hex ({bytesLabel(pendingHexVal.length / 2)})</span>
        ) : isDefault ? (
          <span className="db-null-tag db-default-tag">DEFAULT</span>
        ) : cellVal === null ? (
          <span className="db-null-tag">NULL</span>
        ) : cellVal === '' ? (
          <span className="db-empty-str">&quot;&quot;</span>
        ) : isLobRef(cellVal) ? (
          <span className="db-lob-tag">
            {cellVal.binary ? 'BLOB' : '大文本'} ({bytesLabel(cellVal.totalBytes)})
          </span>
        ) : (
          <span className="db-cell-text">{String(cellVal)}</span>
        )}
        {isGenerated && (
          <span
            className="db-gen-badge"
            title={`生成列（只读）${colDef?.generatedExpr ? `: ${colDef.generatedExpr}` : ''}`}
            style={{
              marginInlineStart: 'auto',
              padding: '0 4px',
              borderRadius: 3,
              fontSize: '0.66rem',
              fontFamily: 'var(--mono)',
              background: 'color-mix(in srgb, var(--quiet) 20%, transparent)',
              color: 'var(--quiet)',
              flexShrink: 0,
            }}
          >
            只读
          </span>
        )}
        {canJumpFk && fk && onNavigateToFkTarget && (
          <button
            type="button"
            className="db-cell-fk-trigger"
            aria-label={`跳转到关联表 ${fk.refTable}`}
            title={`跳转到关联表 ${fk.refTable}.${fk.refColumns[0] ?? 'id'}`}
            onClick={(e) => {
              e.stopPropagation();
              onNavigateToFkTarget({
                table: fk.refTable,
                column: fk.refColumns[0] ?? 'id',
                value: cellVal,
                ...(fk.refSchema ? { schema: fk.refSchema } : {}),
              });
            }}
          >
            <ExternalLink size={11} aria-hidden="true" />
          </button>
        )}
        {fk && canEdit && !isGenerated && (
          <button
            type="button"
            className="db-cell-fk-trigger"
            aria-label={`查找外键 ${col.name}`}
            title={`外键参照 ${fk.refTable}.${fk.refColumns[0] ?? ''}`}
            onClick={(e) => {
              e.stopPropagation();
              setFkTarget({ rowKey: rec.rowKey, colIndex: origColIndex, fk });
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

  const selectedRect = useMemo(() => {
    if (!selectionAnchor || !selectionFocus || combinedRows.length === 0 || visibleColumnIndices.length === 0) return undefined;
    const maxRow = combinedRows.length - 1;
    const maxCol = visibleColumnIndices.length - 1;
    return {
      r1: Math.max(0, Math.min(selectionAnchor.row, selectionFocus.row, maxRow)),
      r2: Math.max(0, Math.min(Math.max(selectionAnchor.row, selectionFocus.row), maxRow)),
      c1: Math.max(0, Math.min(selectionAnchor.col, selectionFocus.col, maxCol)),
      c2: Math.max(0, Math.min(Math.max(selectionAnchor.col, selectionFocus.col), maxCol)),
    };
  }, [combinedRows.length, selectionAnchor, selectionFocus, visibleColumnIndices.length]);

  const rectCellCount = selectedRect
    ? (selectedRect.r2 - selectedRect.r1 + 1) * (selectedRect.c2 - selectedRect.c1 + 1)
    : 0;

  function buildChanges(): DbDataChange[] {
    const changes: DbDataChange[] = [];
    const rawRows = data?.rows ?? [];

    // 1. Deletes: strictly never attach blobTokens or hexUpdates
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

    // 2. Updates: isolate hexUpdates from plain text values
    const updatedIndices = new Set<number>(Object.keys(edits).map(Number));
    for (const rk of Object.keys(pendingBlobs)) {
      if (rk.startsWith('row-') && Object.keys(pendingBlobs[rk]).length > 0) {
        updatedIndices.add(Number(rk.slice(4)));
      }
    }
    for (const rk of Object.keys(pendingHex)) {
      if (rk.startsWith('row-') && Object.keys(pendingHex[rk]).length > 0) {
        updatedIndices.add(Number(rk.slice(4)));
      }
    }

    for (const rowIdx of updatedIndices) {
      if (deletedRows.has(rowIdx)) continue;
      const row = rawRows[rowIdx];
      if (!row) continue;
      const rowKey = `row-${rowIdx}`;
      const colMap = edits[rowIdx] ?? {};
      const rowBlobs = pendingBlobs[rowKey] ?? {};
      const rowHex = pendingHex[rowKey] ?? {};
      const key: Record<string, DbCellValue> = {};
      const original: Record<string, DbCellValue> = {};
      const values: Record<string, DbCellValue> = {};
      const blobTokens: Record<string, string> = {};
      const hexUpdates: Record<string, string> = {};

      columns.forEach((col, ci) => {
        const cellVal = row[ci] ?? null;
        if (!isLobRef(cellVal)) {
          original[col.name] = cellVal;
          if (primaryKey.includes(col.name)) key[col.name] = cellVal;
        }
        if (generatedColumns.has(col.name)) return;
        if (ci in rowHex) {
          hexUpdates[col.name] = rowHex[ci];
        } else if (ci in rowBlobs) {
          blobTokens[col.name] = rowBlobs[ci].token;
        } else if (ci in colMap) {
          values[col.name] = colMap[ci];
        }
      });

      if (Object.keys(values).length > 0 || Object.keys(blobTokens).length > 0 || Object.keys(hexUpdates).length > 0) {
        changes.push({
          op: 'update',
          key,
          original,
          ...(Object.keys(values).length > 0 ? { values } : {}),
          ...(Object.keys(blobTokens).length > 0 ? { blobTokens } : {}),
          ...(Object.keys(hexUpdates).length > 0 ? { hexUpdates } : {}),
        });
      }
    }

    // 3. Inserts: omit generated columns & DEFAULT cells; isolate hexUpdates from values
    for (const nr of newRows) {
      const values: Record<string, DbCellValue> = {};
      const blobTokens: Record<string, string> = {};
      const hexUpdates: Record<string, string> = {};
      const rowBlobs = pendingBlobs[nr.key] ?? {};
      const rowHex = pendingHex[nr.key] ?? {};
      const rowDefaults = defaultCells[nr.key];

      columns.forEach((col, ci) => {
        if (generatedColumns.has(col.name)) return;
        if (rowDefaults?.has(ci)) return;
        if (ci in rowHex) {
          hexUpdates[col.name] = rowHex[ci];
        } else if (ci in rowBlobs) {
          blobTokens[col.name] = rowBlobs[ci].token;
        } else {
          const val = nr.cells[ci];
          if (val !== undefined && !isLobRef(val)) values[col.name] = val;
        }
      });

      changes.push({
        op: 'insert',
        ...(Object.keys(values).length > 0 ? { values } : {}),
        ...(Object.keys(blobTokens).length > 0 ? { blobTokens } : {}),
        ...(Object.keys(hexUpdates).length > 0 ? { hexUpdates } : {}),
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
      const activeSession = isUsableSessionForDatabase(session, database) ? session : await onEnsureSession();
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
      const activeSession = isUsableSessionForDatabase(session, database) ? session : await onEnsureSession();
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
    const defaultSet = new Set<number>();
    const cells = columns.map((col, ci) => {
      const colDef = colDefByName.get(col.name);
      if (col.autoIncrement || colDef?.autoIncrement) {
        defaultSet.add(ci);
        return null;
      }
      if (generatedColumns.has(col.name)) return null;
      return col.nullable ? null : '';
    });
    applyMutation('新增行', (draft) => {
      draft.newRows.push({ key, cells });
      if (defaultSet.size > 0) draft.defaultCells[key] = defaultSet;
      return draft;
    });
    setSelectedRowKey(key);
  }

  function duplicateRow(rowIndexArg?: number) {
    if (!canEdit || columns.length === 0) return;
    const idx = rowIndexArg ?? Math.max(0, combinedRows.findIndex((r) => r.rowKey === selectedRowKey));
    const rec = combinedRows[idx];
    if (!rec) return;
    const key = `new-dup-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const defaultSet = new Set<number>();
    const cells = columns.map((col, ci) => {
      const colDef = colDefByName.get(col.name);
      const isAutoIncPk = Boolean(col.autoIncrement || colDef?.autoIncrement);
      if (isAutoIncPk) {
        defaultSet.add(ci);
        return null;
      }
      if (generatedColumns.has(col.name)) return null;
      const val = rec.cells[ci] ?? null;
      return isLobRef(val) ? null : val;
    });
    applyMutation('复制当前行', (draft) => {
      draft.newRows.push({ key, cells });
      if (defaultSet.size > 0) draft.defaultCells[key] = defaultSet;
      return draft;
    });
    setSelectedRowKey(key);
    setNotice('已复制当前行为新待插入行（自增主键已自动清空为 DEFAULT）。');
  }

  function toggleDeleteSelectedRow(rowKeyArg?: string) {
    const targetKey = rowKeyArg ?? selectedRowKey;
    if (!canEdit || !targetKey) return;
    applyMutation('标记/取消删除行', (draft) => {
      if (targetKey.startsWith('new-')) {
        draft.newRows = draft.newRows.filter((item) => item.key !== targetKey);
        delete draft.pendingBlobs[targetKey];
        delete draft.pendingHex[targetKey];
        delete draft.defaultCells[targetKey];
        return draft;
      }
      const idx = Number(targetKey.slice(4));
      if (draft.deletedRows.has(idx)) draft.deletedRows.delete(idx);
      else draft.deletedRows.add(idx);
      return draft;
    });
  }

  function deleteCheckedRows() {
    if (!canEdit || checkedRowKeys.size === 0) return;
    const keys = Array.from(checkedRowKeys);
    applyMutation(`批量删除 ${keys.length} 行`, (draft) => {
      for (const rk of keys) {
        if (rk.startsWith('new-')) {
          draft.newRows = draft.newRows.filter((item) => item.key !== rk);
          delete draft.pendingBlobs[rk];
          delete draft.pendingHex[rk];
          delete draft.defaultCells[rk];
        } else {
          draft.deletedRows.add(Number(rk.slice(4)));
        }
      }
      return draft;
    });
    setCheckedRowKeys(new Set());
    setNotice(`已标记删除 ${keys.length} 行。`);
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

  async function copySelectedRectAsTsv() {
    if (selectedRect) {
      const lines: string[] = [];
      for (let r = selectedRect.r1; r <= selectedRect.r2; r++) {
        const rec = combinedRows[r];
        if (!rec) continue;
        const vals: string[] = [];
        for (let c = selectedRect.c1; c <= selectedRect.c2; c++) {
          const origCol = visibleColumnIndices[c];
          if (origCol === undefined) continue;
          const v = rec.cells[origCol] ?? null;
          vals.push(v === null ? 'NULL' : cellToPlainText(v).replace(/\t/g, ' ').replace(/\r?\n/g, ' '));
        }
        lines.push(vals.join('\t'));
      }
      try {
        await writeClipboardText(api, lines.join('\n'));
        const rowsN = selectedRect.r2 - selectedRect.r1 + 1;
        const colsN = selectedRect.c2 - selectedRect.c1 + 1;
        setNotice(`已复制选区（${rowsN}×${colsN}）为 TSV。`);
      } catch (cause) {
        setError(faultText(cause));
      }
      return;
    }
    if (checkedRowKeys.size > 0) {
      const colNames = visibleColumnIndices.map((ci) => columns[ci]?.name ?? '');
      const selectedData = combinedRows
        .filter((r) => checkedRowKeys.has(r.rowKey))
        .map((r) => visibleColumnIndices.map((ci) => r.cells[ci] ?? null));
      try {
        await writeClipboardText(api, serializeRowsToTsv(colNames, selectedData));
        setNotice(`已复制 ${selectedData.length} 个已勾选行为 TSV。`);
      } catch (cause) {
        setError(faultText(cause));
      }
    }
  }

  function batchUpdateSelection(mode: 'value' | 'empty' | 'null' | 'default', fillVal = '') {
    if (!canEdit) {
      setNotice(readOnly ? '当前连接处于只读模式，禁止修改表数据。' : '当前表缺少主键或不可编辑。');
      return;
    }
    if (!selectedRect) return;
    let updatedCells = 0;
    let skippedGenerated = 0;
    const rawRows = data?.rows ?? [];

    const label = mode === 'null'
      ? '批量设为 NULL'
      : mode === 'empty'
        ? '批量清空选区'
        : mode === 'default'
          ? '批量设为 DEFAULT'
          : '批量填充选区';

    applyMutation(label, (draft) => {
      for (let r = selectedRect.r1; r <= selectedRect.r2; r++) {
        const rec = combinedRows[r];
        if (!rec) continue;
        if (!rec.isNew && draft.deletedRows.has(rec.sourceIndex)) continue;
        for (let c = selectedRect.c1; c <= selectedRect.c2; c++) {
          const origCol = visibleColumnIndices[c];
          const col = origCol !== undefined ? columns[origCol] : undefined;
          if (!col) continue;
          if (generatedColumns.has(col.name)) {
            skippedGenerated++;
            continue;
          }
          if (draft.pendingBlobs[rec.rowKey]) {
            delete draft.pendingBlobs[rec.rowKey][origCol];
            if (Object.keys(draft.pendingBlobs[rec.rowKey]).length === 0) delete draft.pendingBlobs[rec.rowKey];
          }
          if (draft.pendingHex[rec.rowKey]) {
            delete draft.pendingHex[rec.rowKey][origCol];
            if (Object.keys(draft.pendingHex[rec.rowKey]).length === 0) delete draft.pendingHex[rec.rowKey];
          }

          if (mode === 'default') {
            const set = new Set(draft.defaultCells[rec.rowKey] ?? []);
            set.add(origCol);
            draft.defaultCells[rec.rowKey] = set;
            if (rec.isNew) {
              const nr = draft.newRows.find((item) => item.key === rec.rowKey);
              if (nr) nr.cells[origCol] = null;
            } else {
              const colDef = colDefByName.get(col.name);
              if (colDef?.defaultValue !== undefined && !colDef.defaultIsExpr) {
                draft.edits[rec.sourceIndex] = { ...(draft.edits[rec.sourceIndex] ?? {}), [origCol]: stripSqlDefaultQuotes(colDef.defaultValue) };
              } else if (col.nullable) {
                draft.edits[rec.sourceIndex] = { ...(draft.edits[rec.sourceIndex] ?? {}), [origCol]: null };
              }
            }
            updatedCells++;
            continue;
          }

          if (draft.defaultCells[rec.rowKey]) {
            draft.defaultCells[rec.rowKey].delete(origCol);
            if (draft.defaultCells[rec.rowKey].size === 0) delete draft.defaultCells[rec.rowKey];
          }
          const nextValue: DbCellValue = mode === 'null' ? null : mode === 'empty' ? '' : fillVal;
          if (rec.isNew) {
            const nr = draft.newRows.find((item) => item.key === rec.rowKey);
            if (nr) {
              nr.cells[origCol] = nextValue;
              updatedCells++;
            }
          } else {
            const origVal = rawRows[rec.sourceIndex]?.[origCol] ?? null;
            const rowMap = { ...(draft.edits[rec.sourceIndex] ?? {}) };
            if (nextValue === origVal) delete rowMap[origCol];
            else rowMap[origCol] = nextValue;
            if (Object.keys(rowMap).length === 0) delete draft.edits[rec.sourceIndex];
            else draft.edits[rec.sourceIndex] = rowMap;
            updatedCells++;
          }
        }
      }
      return updatedCells > 0 ? draft : null;
    });

    if (updatedCells > 0 || skippedGenerated > 0) {
      const skipMsg = skippedGenerated > 0 ? `，已跳过 ${skippedGenerated} 个生成列只读单元格` : '';
      setNotice(`已对选区更新 ${updatedCells} 个单元格${skipMsg}。`);
    }
  }

  const applyTsvPaste = useCallback((rawText: string) => {
    if (!canEdit) {
      setNotice(readOnly ? '当前连接处于只读模式，禁止粘贴数据。' : '当前表缺少主键或不可编辑。');
      return;
    }
    const matrix = parseTsvMatrix(rawText);
    if (matrix.length === 0) return;

    const currentRowIdx = Math.max(0, combinedRows.findIndex((r) => r.rowKey === selectedRowKey));
    const currentDisplayCol = Math.max(0, visibleColumnIndices.indexOf(selectedColIndex));
    const startRow = selectedRect ? selectedRect.r1 : currentRowIdx;
    const startDisplayCol = selectedRect ? selectedRect.c1 : currentDisplayCol;
    const rawRows = data?.rows ?? [];

    let pastedCells = 0;
    let skippedGenerated = 0;
    let appendedRows = 0;
    let updatedExistingRows = 0;

    applyMutation('粘贴 TSV 数据', (draft) => {
      const touchedExisting = new Set<string>();
      const baseExistingCount = rawRows.length;
      const initialNewCount = draft.newRows.length;
      const existingTotal = baseExistingCount + initialNewCount;

      for (let dr = 0; dr < matrix.length; dr++) {
        const targetRowIdx = startRow + dr;
        const rowVals = matrix[dr];
        const isAppend = targetRowIdx >= existingTotal;

        let newRowEntry: { key: string; cells: DbCellValue[] } | undefined;
        if (isAppend) {
          const key = `new-paste-${Date.now()}-${dr}-${Math.random().toString(36).slice(2, 6)}`;
          const defaultSet = new Set<number>();
          const cells = columns.map((col, ci) => {
            const colDef = colDefByName.get(col.name);
            if (col.autoIncrement || colDef?.autoIncrement) {
              defaultSet.add(ci);
              return null;
            }
            if (generatedColumns.has(col.name)) return null;
            return col.nullable ? null : '';
          });
          newRowEntry = { key, cells };
          draft.newRows.push(newRowEntry);
          if (defaultSet.size > 0) draft.defaultCells[key] = defaultSet;
          appendedRows++;
        }

        for (let dc = 0; dc < rowVals.length; dc++) {
          const targetDisplayCol = startDisplayCol + dc;
          if (targetDisplayCol >= visibleColumnIndices.length) break;
          const origCol = visibleColumnIndices[targetDisplayCol];
          const col = columns[origCol];
          if (!col) continue;
          if (generatedColumns.has(col.name)) {
            skippedGenerated++;
            continue;
          }

          const val = rowVals[dc];
          if (isAppend && newRowEntry) {
            newRowEntry.cells[origCol] = val;
            if (draft.defaultCells[newRowEntry.key]?.has(origCol)) {
              draft.defaultCells[newRowEntry.key].delete(origCol);
              if (draft.defaultCells[newRowEntry.key].size === 0) delete draft.defaultCells[newRowEntry.key];
            }
            pastedCells++;
          } else if (targetRowIdx < baseExistingCount) {
            if (draft.deletedRows.has(targetRowIdx)) continue;
            const rk = `row-${targetRowIdx}`;
            const origVal = rawRows[targetRowIdx]?.[origCol] ?? null;
            const rowMap = { ...(draft.edits[targetRowIdx] ?? {}) };
            if (val === origVal) delete rowMap[origCol];
            else rowMap[origCol] = val;
            if (Object.keys(rowMap).length === 0) delete draft.edits[targetRowIdx];
            else draft.edits[targetRowIdx] = rowMap;

            if (draft.defaultCells[rk]) {
              draft.defaultCells[rk].delete(origCol);
              if (draft.defaultCells[rk].size === 0) delete draft.defaultCells[rk];
            }
            if (draft.pendingHex[rk]) {
              delete draft.pendingHex[rk][origCol];
              if (Object.keys(draft.pendingHex[rk]).length === 0) delete draft.pendingHex[rk];
            }
            touchedExisting.add(rk);
            pastedCells++;
          } else {
            const nrIdx = targetRowIdx - baseExistingCount;
            const targetNew = draft.newRows[nrIdx];
            if (targetNew) {
              targetNew.cells[origCol] = val;
              if (draft.defaultCells[targetNew.key]?.has(origCol)) {
                draft.defaultCells[targetNew.key].delete(origCol);
                if (draft.defaultCells[targetNew.key].size === 0) delete draft.defaultCells[targetNew.key];
              }
              touchedExisting.add(targetNew.key);
              pastedCells++;
            }
          }
        }
      }
      updatedExistingRows = touchedExisting.size;
      return pastedCells > 0 || appendedRows > 0 ? draft : null;
    });

    const skipText = skippedGenerated > 0 ? `，已跳过 ${skippedGenerated} 个生成列只读单元格` : '';
    setNotice(`已粘贴 ${pastedCells} 个单元格（覆盖 ${updatedExistingRows} 行，追加 ${appendedRows} 行${skipText}）。`);
  }, [applyMutation, canEdit, colDefByName, columns, combinedRows, data?.rows, generatedColumns, readOnly, selectedColIndex, selectedRect, selectedRowKey, visibleColumnIndices]);

  async function handleToolbarPaste() {
    if (!canEdit) return;
    try {
      const text = await readClipboardText(api);
      if (!text) {
        setNotice('剪贴板为空，无可粘贴内容。');
        return;
      }
      applyTsvPaste(text);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function handlePanePaste(event: ReactClipboardEvent<HTMLDivElement>) {
    if (isEditableElementFocused(event.target) || editingCell) return;
    const text = event.clipboardData?.getData('text/plain');
    if (!text) return;
    event.preventDefault();
    applyTsvPaste(text);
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
    setFilterMode('simple');
    setDraftFilters(nextFilters);
    setAppliedFilters(nextFilters);
    setAppliedFilterGroup(undefined);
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
    const targetCol = columns[colIdx];
    if (targetCol && generatedColumns.has(targetCol.name)) {
      setNotice(`列 ${targetCol.name} 为生成列（只读），禁止批量替换。`);
      return;
    }
    const needle = matchCase ? findText : findText.toLowerCase();
    const prevSnapshot = cloneMutationState(mutationRef.current);
    let replacedCount = 0;

    const replaceInText = (src: string): string | undefined => {
      const hay = matchCase ? src : src.toLowerCase();
      if (exactCell) return hay === needle ? replaceText : undefined;
      if (!hay.includes(needle)) return undefined;
      if (matchCase) return src.split(findText).join(replaceText);
      const escaped = findText.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return src.replace(new RegExp(escaped, 'gi'), () => replaceText);
    };

    const rawRows = data?.rows ?? [];
    applyMutation(`批量替换列 ${targetCol?.name ?? ''}`, (draft) => {
      for (let i = 0; i < rawRows.length; i++) {
        if (draft.deletedRows.has(i)) continue;
        const curVal = draft.edits[i] && colIdx in draft.edits[i] ? draft.edits[i][colIdx] : rawRows[i][colIdx];
        if (curVal === null || curVal === undefined || isLobRef(curVal)) continue;
        const replaced = replaceInText(String(curVal));
        if (replaced !== undefined && replaced !== String(curVal)) {
          const rowMap = { ...(draft.edits[i] ?? {}) };
          if (replaced === rawRows[i][colIdx]) delete rowMap[colIdx];
          else rowMap[colIdx] = replaced;
          if (Object.keys(rowMap).length === 0) delete draft.edits[i];
          else draft.edits[i] = rowMap;
          replacedCount++;
        }
      }

      for (const nr of draft.newRows) {
        const curVal = nr.cells[colIdx];
        if (curVal === null || curVal === undefined || isLobRef(curVal)) continue;
        const replaced = replaceInText(String(curVal));
        if (replaced !== undefined && replaced !== String(curVal)) {
          nr.cells[colIdx] = replaced;
          replacedCount++;
        }
      }
      return replacedCount > 0 ? draft : null;
    });

    if (replacedCount === 0) {
      setNotice('当前页指定列未匹配到可替换的单元格。');
      return;
    }
    setReplaceUndo({ state: prevSnapshot, replacedCount });
    setNotice(`已在当前页替换 ${replacedCount} 处（已进入暂存修改队列，可撤销或提交更改）。`);
  }

  function undoLastReplace() {
    if (!replaceUndo) return;
    commitMutationStateToReact(cloneMutationState(replaceUndo.state));
    setNotice(`已撤销上次批量替换（${replaceUndo.replacedCount} 处）。`);
    setReplaceUndo(undefined);
  }

  function handleCellContextMenu(event: ReactMouseEvent, rowIndex: number, origColIndex: number) {
    event.preventDefault();
    const rec = combinedRows[rowIndex];
    if (rec) setSelectedRowKey(rec.rowKey);
    setSelectedColIndex(origColIndex);
    setContextMenu({
      x: Math.min(event.clientX, window.innerWidth - 230),
      y: Math.min(event.clientY, window.innerHeight - 340),
      rowIndex,
      colIndex: origColIndex,
    });
  }

  const activeFilterCount = appliedFilterGroup
    ? countFilterGroupConditions(appliedFilterGroup)
    : appliedFilters.length;
  const groupSummaryPreview = useMemo(() => (
    filterMode === 'group' ? formatFilterGroupSummary(draftFilterGroup) : ''
  ), [draftFilterGroup, filterMode]);

  const allRowsChecked = combinedRows.length > 0 && checkedRowKeys.size === combinedRows.length;

  return (
    <div
      className="db-grid-pane"
      tabIndex={-1}
      style={{ position: 'relative' }}
      onPaste={handlePanePaste}
      onKeyDown={(e) => {
        const mod = e.ctrlKey || e.metaKey;
        const keyLower = e.key.toLowerCase();
        if (mod && keyLower === 's') {
          e.preventDefault();
          if (dirtyCount > 0) void applyChanges(false);
          return;
        }
        if (mod && keyLower === 'h') {
          e.preventDefault();
          setFindReplaceOpen((v) => !v);
          return;
        }
        if (isEditableElementFocused(e.target) || editingCell) return;
        if (mod && keyLower === 'z' && !e.shiftKey) {
          e.preventDefault();
          handleUndo();
        } else if (mod && (keyLower === 'y' || (keyLower === 'z' && e.shiftKey))) {
          e.preventDefault();
          handleRedo();
        } else if (mod && keyLower === 'c') {
          const nativeSel = typeof window !== 'undefined' ? window.getSelection()?.toString() : '';
          if (!nativeSel && (selectedRect || checkedRowKeys.size > 0)) {
            e.preventDefault();
            void copySelectedRectAsTsv();
          }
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
            className={`db-tb-btn${filterBarOpen || activeFilterCount > 0 ? ' is-active' : ''}`}
            onClick={() => {
              if (!filterBarOpen && filterMode === 'simple' && draftFilters.length === 0 && columns[0]) {
                setDraftFilters([{ column: columns[0].name, operator: 'eq', value: '', logic: 'AND' }]);
              }
              if (!filterBarOpen && filterMode === 'group' && draftFilterGroup.conditions.length === 0 && columns[0]) {
                setDraftFilterGroup({ logic: 'AND', conditions: [{ column: columns[0].name, operator: 'eq', value: '' }] });
              }
              setFilterBarOpen((v) => !v);
            }}
          >
            <Filter size={14} aria-hidden="true" />
            <span>筛选{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}</span>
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
          <button
            type="button"
            className={`db-tb-btn${colPickerOpen || hiddenColumns.size > 0 || pinnedColumns.length > 0 ? ' is-active' : ''}`}
            onClick={(e) => {
              e.stopPropagation();
              setColPickerOpen((v) => !v);
            }}
            title="列显示、隐藏、冻结与排序顺序管理"
          >
            <Columns3 size={14} aria-hidden="true" />
            <span>
              列管理{hiddenColumns.size > 0 ? ` (${visibleColumnIndices.length}/${columns.length})` : ''}
            </span>
          </button>
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" disabled={!canEdit} onClick={addNewRow} title="插入新行">
            <Plus size={14} aria-hidden="true" /><span>新增行</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            disabled={!canEdit || !selectedRecord}
            onClick={() => duplicateRow()}
            title="复制当前行为新待插入行"
          >
            <CopyPlus size={14} aria-hidden="true" /><span>复制行</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={!canEdit || !selectedRowKey} onClick={() => toggleDeleteSelectedRow()} title="标记删除当前行">
            <Trash2 size={14} aria-hidden="true" /><span>删除行</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={!canEdit} onClick={() => void handleToolbarPaste()} title="从剪贴板粘贴 Excel/TSV 数据 (Ctrl+V)">
            <ClipboardPaste size={14} aria-hidden="true" /><span>粘贴</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={undoStack.length === 0} onClick={handleUndo} title="撤销 (Ctrl+Z)">
            <Undo2 size={14} aria-hidden="true" /><span>撤销</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={redoStack.length === 0} onClick={handleRedo} title="重做 (Ctrl+Y)">
            <Redo2 size={14} aria-hidden="true" /><span>重做</span>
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
            <button type="button" className="db-tb-btn" onClick={resetAllMutations}>
              <RotateCcw size={14} aria-hidden="true" /><span>放弃修改</span>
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

      {colPickerOpen && (
        <ColumnVisibilityPopover
          columns={columns}
          columnOrder={effectiveColumnOrder}
          hiddenColumns={hiddenColumns}
          pinnedColumns={pinnedColumns}
          onToggleVisibility={toggleColumnVisibility}
          onShowAll={() => setHiddenColumns(new Set())}
          onResetLayout={() => {
            setColumnOrder(columns.map((_, idx) => idx));
            setHiddenColumns(new Set());
            setPinnedColumns([]);
            setColumnWidths({});
          }}
          onTogglePin={togglePinColumn}
          onMoveColumn={moveColumnByDelta}
          onClose={() => setColPickerOpen(false)}
        />
      )}

      {sorts.length > 0 && (
        <div
          className="db-filter-bar"
          aria-label="多列排序栏"
          style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, padding: '4px 8px' }}
        >
          <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>排序优先级：</span>
          {sorts.map((s, idx) => (
            <span
              key={s.column}
              className="db-muted-chip"
              style={{ display: 'inline-flex', alignItems: 'center', gap: 4, padding: '2px 6px', borderRadius: 4, border: '1px solid var(--line, #3a3a45)' }}
            >
              <button
                type="button"
                className="db-col-header-btn"
                title="切换升序/降序"
                onClick={() => flipSortDirection(s.column)}
              >
                <span>{idx + 1}. {s.column} {s.direction === 'asc' ? '↑' : '↓'}</span>
              </button>
              <button
                type="button"
                className="rd-icon"
                aria-label={`移除排序 ${s.column}`}
                onClick={() => removeSortColumn(s.column)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ))}
          {columns.some((c) => !sorts.some((s) => s.column === c.name)) && (
            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <select
                aria-label="追加次级排序列"
                value={secondarySortCol || columns.find((c) => !sorts.some((s) => s.column === c.name))?.name || ''}
                onChange={(e) => setSecondarySortCol(e.currentTarget.value)}
                style={{ minHeight: 24, fontSize: '0.74rem' }}
              >
                {columns
                  .filter((c) => !sorts.some((s) => s.column === c.name))
                  .map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
              </select>
              <button
                type="button"
                className="db-tb-btn"
                onClick={() => {
                  const target = secondarySortCol && !sorts.some((s) => s.column === secondarySortCol)
                    ? secondarySortCol
                    : columns.find((c) => !sorts.some((s) => s.column === c.name))?.name;
                  if (target) toggleSort(target, true);
                }}
              >
                <Plus size={12} aria-hidden="true" />追加排序
              </button>
            </div>
          )}
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => {
              setSorts([]);
              setOffset(0);
              void loadData({ nextOffset: 0, nextSorts: [] });
            }}
          >
            清空排序
          </button>
        </div>
      )}

      {(rectCellCount > 1 || checkedRowKeys.size > 0) && viewMode === 'grid' && (
        <div
          className="db-filter-bar"
          aria-label="多选批量操作栏"
          style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 6, padding: '4px 8px' }}
        >
          {rectCellCount > 1 && selectedRect && (
            <>
              <span className="db-muted-chip">
                已选区域 {selectedRect.r2 - selectedRect.r1 + 1}×{selectedRect.c2 - selectedRect.c1 + 1}（{rectCellCount} 格）
              </span>
              <button type="button" className="db-tb-btn" onClick={() => void copySelectedRectAsTsv()}>
                <Copy size={12} aria-hidden="true" />复制选区 (TSV)
              </button>
              {canEdit && (
                <>
                  <input
                    aria-label="批量填充值"
                    placeholder="输入批量填充值…"
                    value={batchFillValue}
                    onChange={(e) => setBatchFillValue(e.currentTarget.value)}
                    style={{ minHeight: 24, padding: '2px 6px', fontSize: '0.75rem', width: 130 }}
                  />
                  <button type="button" className="db-tb-btn is-primary" onClick={() => batchUpdateSelection('value', batchFillValue)}>
                    批量填充
                  </button>
                  <button type="button" className="db-tb-btn" onClick={() => batchUpdateSelection('empty')}>
                    批量清空
                  </button>
                  <button type="button" className="db-tb-btn" onClick={() => batchUpdateSelection('null')}>
                    批量 SET NULL
                  </button>
                  <button type="button" className="db-tb-btn" onClick={() => batchUpdateSelection('default')}>
                    批量 DEFAULT
                  </button>
                </>
              )}
            </>
          )}
          {checkedRowKeys.size > 0 && (
            <>
              <span className="db-muted-chip">已勾选 {checkedRowKeys.size} 行</span>
              <button type="button" className="db-tb-btn" onClick={() => void copySelectedRectAsTsv()}>
                <Copy size={12} aria-hidden="true" />复制已勾选行
              </button>
              {canEdit && (
                <button type="button" className="db-tb-btn is-danger" onClick={deleteCheckedRows}>
                  <Trash2 size={12} aria-hidden="true" />删除已勾选行
                </button>
              )}
              <button type="button" className="db-tb-btn" onClick={() => setCheckedRowKeys(new Set())}>
                取消勾选
              </button>
            </>
          )}
        </div>
      )}

      {filterBarOpen && (
        <div className="db-filter-bar" aria-label="多条件筛选栏">
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 }}>
            <div className="db-toolbar-group" role="group" aria-label="筛选模式切换">
              <button
                type="button"
                aria-pressed={filterMode === 'simple'}
                className={`db-tb-btn${filterMode === 'simple' ? ' is-active' : ''}`}
                onClick={() => {
                  if (filterMode === 'group') {
                    setDraftFilters(filterGroupToFlatFilters(draftFilterGroup));
                  }
                  setFilterMode('simple');
                }}
              >
                简单模式
              </button>
              <button
                type="button"
                aria-pressed={filterMode === 'group'}
                className={`db-tb-btn${filterMode === 'group' ? ' is-active' : ''}`}
                onClick={() => {
                  if (filterMode === 'simple') {
                    setDraftFilterGroup(flatFiltersToFilterGroup(draftFilters, columns[0]?.name ?? ''));
                  }
                  setFilterMode('group');
                }}
              >
                嵌套分组
              </button>
            </div>
            {filterMode === 'group' && groupSummaryPreview && (
              <code style={{ fontSize: '0.73rem', color: 'var(--muted)' }}>
                条件预览：{groupSummaryPreview}
              </code>
            )}
          </div>

          {filterMode === 'simple' ? (
            <>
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
                    setAppliedFilterGroup(undefined);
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
                    setAppliedFilterGroup(undefined);
                    setOffset(0);
                    void loadData({ nextOffset: 0, nextFilters: [], nextFilterGroup: null });
                  }}
                >
                  清空筛选
                </button>
              </div>
            </>
          ) : (
            <>
              <NestedFilterBuilder
                group={draftFilterGroup}
                columns={columns}
                depth={1}
                onChange={setDraftFilterGroup}
              />
              <div className="db-filter-actions">
                <button
                  type="button"
                  className="db-tb-btn is-primary"
                  onClick={() => {
                    const normalized = normalizeFilterGroupForRpc(draftFilterGroup);
                    setAppliedFilterGroup(normalized);
                    setAppliedFilters([]);
                    setOffset(0);
                    void loadData({ nextOffset: 0, nextFilterGroup: normalized ?? null });
                  }}
                >
                  应用筛选
                </button>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => {
                    setDraftFilterGroup({ logic: 'AND', conditions: [] });
                    setAppliedFilterGroup(undefined);
                    setAppliedFilters([]);
                    setOffset(0);
                    void loadData({ nextOffset: 0, nextFilterGroup: null });
                  }}
                >
                  清空筛选
                </button>
              </div>
            </>
          )}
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
                    const isGenerated = generatedColumns.has(col.name);
                    const pendingBlob = pendingBlobs[selectedRecord.rowKey]?.[ci];
                    const pendingHexVal = pendingHex[selectedRecord.rowKey]?.[ci];
                    const isDefault = Boolean(defaultCells[selectedRecord.rowKey]?.has(ci));
                    return (
                      <label key={col.name} className="db-form-item">
                        <span>
                          <strong>{col.name}</strong>
                          <small>
                            {col.dbType}
                            {isGenerated ? ' · 生成列(只读)' : ''}
                            {pendingBlob ? ` · 待上传 BLOB: ${pendingBlob.name}` : ''}
                            {pendingHexVal !== undefined ? ` · 待写入 Hex (${bytesLabel(pendingHexVal.length / 2)})` : ''}
                            {isDefault ? ' · DEFAULT' : ''}
                          </small>
                        </span>
                        <div className="db-form-input-row">
                          <input
                            aria-label={`表单字段 ${col.name}`}
                            value={isDefault ? 'DEFAULT' : val === null ? '' : cellToPlainText(val)}
                            placeholder={val === null ? 'NULL' : '""'}
                            readOnly={!canEdit || isGenerated || isLobRef(val)}
                            onFocus={() => setSelectedColIndex(ci)}
                            onChange={(e) => setCellValue(selectedRecord.rowKey, ci, e.currentTarget.value)}
                          />
                          {canEdit && !isGenerated && fk && (
                            <button type="button" className="db-tb-btn" onClick={() => setFkTarget({ rowKey: selectedRecord.rowKey, colIndex: ci, fk })}>
                              <Link2 size={12} aria-hidden="true" />外键
                            </button>
                          )}
                          <button type="button" className="db-tb-btn" onClick={() => setViewerCell({ rowKey: selectedRecord.rowKey, colIndex: ci })}>
                            <Eye size={12} aria-hidden="true" />查看
                          </button>
                          {canEdit && !isGenerated && (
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
                    <th
                      className="db-row-num-th db-grid-pinned-col"
                      scope="col"
                      style={{
                        position: 'sticky',
                        top: 0,
                        left: 0,
                        zIndex: 5,
                        width: ROW_GUTTER_WIDTH,
                        minWidth: ROW_GUTTER_WIDTH,
                        maxWidth: ROW_GUTTER_WIDTH,
                        background: 'var(--chrome, #1b1b22)',
                      }}
                    >
                      <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <input
                          type="checkbox"
                          aria-label="全选本页行"
                          checked={allRowsChecked}
                          onChange={(e) => {
                            if (e.currentTarget.checked) {
                              setCheckedRowKeys(new Set(combinedRows.map((r) => r.rowKey)));
                            } else {
                              setCheckedRowKeys(new Set());
                            }
                          }}
                        />
                        <span>#</span>
                      </div>
                    </th>
                    {hg.headers.map((header, displayIdx) => {
                      const origColIndex = visibleColumnIndices[displayIdx];
                      const col = origColIndex !== undefined ? columns[origColIndex] : undefined;
                      const colName = col?.name ?? '';
                      const isPinned = pinnedSet.has(colName);
                      const pinnedLeft = pinnedLeftOffsets.get(colName);
                      const customWidth = columnWidths[colName];
                      const effectiveWidth = customWidth ?? (isPinned ? DEFAULT_COL_WIDTH : undefined);
                      return (
                        <th
                          key={header.id}
                          scope="col"
                          data-col-name={colName}
                          draggable
                          className={[
                            isPinned ? 'db-grid-pinned-col' : '',
                            dragOverColIndex === origColIndex ? 'is-drag-over' : '',
                          ].filter(Boolean).join(' ') || undefined}
                          style={{
                            position: 'sticky',
                            top: 0,
                            ...(isPinned && pinnedLeft !== undefined
                              ? { left: pinnedLeft, zIndex: 4, background: 'var(--chrome, #1b1b22)' }
                              : { zIndex: 2 }),
                            ...(effectiveWidth !== undefined
                              ? { width: effectiveWidth, minWidth: effectiveWidth, maxWidth: effectiveWidth }
                              : {}),
                            ...(dragOverColIndex === origColIndex
                              ? { boxShadow: 'inset 2px 0 0 var(--accent, #3b82f6)' }
                              : {}),
                          }}
                          onClick={() => {
                            if (origColIndex !== undefined) setSelectedColIndex(origColIndex);
                          }}
                          onDragStart={(e) => {
                            if (isResizingRef.current || origColIndex === undefined) {
                              e.preventDefault();
                              return;
                            }
                            setDragColIndex(origColIndex);
                            e.dataTransfer?.setData('text/plain', String(origColIndex));
                          }}
                          onDragOver={(e) => {
                            e.preventDefault();
                            if (origColIndex !== undefined && dragOverColIndex !== origColIndex) {
                              setDragOverColIndex(origColIndex);
                            }
                          }}
                          onDrop={(e) => {
                            e.preventDefault();
                            const rawFrom = e.dataTransfer?.getData('text/plain');
                            const fromIdx = dragColIndex ?? (rawFrom ? Number(rawFrom) : undefined);
                            if (fromIdx !== undefined && origColIndex !== undefined) {
                              reorderColumns(fromIdx, origColIndex);
                            }
                            setDragColIndex(undefined);
                            setDragOverColIndex(undefined);
                          }}
                          onDragEnd={() => {
                            setDragColIndex(undefined);
                            setDragOverColIndex(undefined);
                          }}
                        >
                          {header.isPlaceholder || origColIndex === undefined ? null : renderHeaderContent(origColIndex)}
                          {colName && (
                            <span
                              role="separator"
                              aria-orientation="vertical"
                              aria-label={`调整列 ${colName} 宽度`}
                              className="db-grid-resize-handle"
                              title="拖拽调整列宽，双击恢复默认宽度"
                              style={{
                                position: 'absolute',
                                right: 0,
                                top: 0,
                                bottom: 0,
                                width: 6,
                                cursor: 'col-resize',
                                userSelect: 'none',
                              }}
                              onPointerDown={(e) => startColumnResize(e, colName)}
                              onMouseDown={(e) => startColumnResize(e, colName)}
                              onDoubleClick={(e) => {
                                e.stopPropagation();
                                resetColumnWidth(colName);
                              }}
                              onClick={(e) => e.stopPropagation()}
                            />
                          )}
                        </th>
                      );
                    })}
                  </tr>
                ))}
              </thead>
              <tbody>
                {tableRows.length === 0 ? (
                  <tr>
                    <td colSpan={visibleColumnIndices.length + 1} className="db-empty-cell">当前页没有数据记录。</td>
                  </tr>
                ) : (
                  <>
                    {renderedVirtualRows[0] && renderedVirtualRows[0].start > 0 && (
                      <tr aria-hidden="true">
                        <td colSpan={visibleColumnIndices.length + 1} style={{ height: renderedVirtualRows[0].start, padding: 0, border: 0 }} />
                      </tr>
                    )}
                    {renderedVirtualRows.map((vRow) => {
                      const row = tableRows[vRow.index];
                      if (!row) return null;
                      const rec = row.original;
                      const isDeleted = !rec.isNew && deletedRows.has(rec.sourceIndex);
                      const isDirtyRow = !rec.isNew && (
                        Boolean(edits[rec.sourceIndex]) ||
                        Boolean(pendingBlobs[rec.rowKey]) ||
                        Boolean(pendingHex[rec.rowKey]) ||
                        Boolean(defaultCells[rec.rowKey]?.size)
                      );
                      const isSelected = selectedRowKey === rec.rowKey;
                      const isChecked = checkedRowKeys.has(rec.rowKey);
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
                          <td
                            className="db-row-num-td db-grid-pinned-col"
                            style={{
                              position: 'sticky',
                              left: 0,
                              zIndex: 2,
                              width: ROW_GUTTER_WIDTH,
                              minWidth: ROW_GUTTER_WIDTH,
                              maxWidth: ROW_GUTTER_WIDTH,
                              background: 'var(--chrome, #1b1b22)',
                            }}
                          >
                            <div style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                              <input
                                type="checkbox"
                                aria-label={`勾选第 ${vRow.index + 1} 行`}
                                checked={isChecked}
                                onClick={(e) => e.stopPropagation()}
                                onChange={(e) => {
                                  const checked = e.currentTarget.checked;
                                  setCheckedRowKeys((prev) => {
                                    const next = new Set(prev);
                                    if (checked) next.add(rec.rowKey);
                                    else next.delete(rec.rowKey);
                                    return next;
                                  });
                                }}
                              />
                              <span>{rec.isNew ? '+' : isDeleted ? '−' : offset + vRow.index + 1}</span>
                            </div>
                          </td>
                          {row.getAllCells().map((cell, displayColIndex) => {
                            const origColIndex = visibleColumnIndices[displayColIndex];
                            const col = origColIndex !== undefined ? columns[origColIndex] : undefined;
                            const colName = col?.name ?? '';
                            const isPinned = pinnedSet.has(colName);
                            const pinnedLeft = pinnedLeftOffsets.get(colName);
                            const customWidth = columnWidths[colName];
                            const effectiveWidth = customWidth ?? (isPinned ? DEFAULT_COL_WIDTH : undefined);
                            const inRect = Boolean(
                              selectedRect &&
                              vRow.index >= selectedRect.r1 &&
                              vRow.index <= selectedRect.r2 &&
                              displayColIndex >= selectedRect.c1 &&
                              displayColIndex <= selectedRect.c2,
                            );
                            const isFocusCell = selectionFocus?.row === vRow.index && selectionFocus?.col === displayColIndex;

                            return (
                              <td
                                key={cell.id}
                                data-row-index={vRow.index}
                                data-col-index={origColIndex}
                                className={[
                                  isPinned ? 'db-grid-pinned-col' : '',
                                  inRect ? 'is-in-selection' : '',
                                ].filter(Boolean).join(' ') || undefined}
                                style={{
                                  ...(isPinned && pinnedLeft !== undefined
                                    ? {
                                        position: 'sticky',
                                        left: pinnedLeft,
                                        zIndex: 1,
                                        background: isSelected ? 'var(--surface-raised, #24242f)' : 'var(--surface, #16161c)',
                                      }
                                    : {}),
                                  ...(effectiveWidth !== undefined
                                    ? { width: effectiveWidth, minWidth: effectiveWidth, maxWidth: effectiveWidth }
                                    : {}),
                                  ...(inRect && rectCellCount > 1
                                    ? {
                                        background: 'color-mix(in srgb, var(--accent, #3b82f6) 18%, var(--surface, #16161c))',
                                        outline: isFocusCell ? '1px solid var(--accent, #3b82f6)' : undefined,
                                      }
                                    : {}),
                                }}
                                onMouseDown={(e) => {
                                  if (e.button !== 0 || editingCell) return;
                                  if (e.shiftKey && selectionAnchor) {
                                    setSelectionFocus({ row: vRow.index, col: displayColIndex });
                                  } else {
                                    setSelectionAnchor({ row: vRow.index, col: displayColIndex });
                                    setSelectionFocus({ row: vRow.index, col: displayColIndex });
                                    isSelectingRectRef.current = true;
                                  }
                                }}
                                onMouseEnter={() => {
                                  if (isSelectingRectRef.current) {
                                    setSelectionFocus({ row: vRow.index, col: displayColIndex });
                                  }
                                }}
                                onClick={(e) => {
                                  setSelectedRowKey(rec.rowKey);
                                  if (origColIndex !== undefined) {
                                    setSelectedColIndex(origColIndex);
                                    if (viewerCell) setViewerCell({ rowKey: rec.rowKey, colIndex: origColIndex });
                                  }
                                  if (e.shiftKey && selectionAnchor) {
                                    setSelectionFocus({ row: vRow.index, col: displayColIndex });
                                  } else if (!selectionAnchor) {
                                    setSelectionAnchor({ row: vRow.index, col: displayColIndex });
                                    setSelectionFocus({ row: vRow.index, col: displayColIndex });
                                  }
                                }}
                                onContextMenu={(e) => {
                                  if (origColIndex !== undefined) handleCellContextMenu(e, vRow.index, origColIndex);
                                }}
                              >
                                {origColIndex !== undefined ? renderCellContent(rec, origColIndex) : null}
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                    {renderedVirtualRows.length > 0 && (
                      <tr aria-hidden="true">
                        <td
                          colSpan={visibleColumnIndices.length + 1}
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
            isGenerated={generatedColumns.has(activeViewerCol.name)}
            pendingBlobName={pendingBlobs[activeViewerRecord.rowKey]?.[viewerCell.colIndex]?.name}
            pendingHex={pendingHex[activeViewerRecord.rowKey]?.[viewerCell.colIndex]}
            onUpdate={(next) => setCellValue(activeViewerRecord.rowKey, viewerCell.colIndex, next)}
            onStageBlob={(blob) => setCellBlob(activeViewerRecord.rowKey, viewerCell.colIndex, blob)}
            onStageHex={(hex) => setCellHex(activeViewerRecord.rowKey, viewerCell.colIndex, hex)}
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

      {contextMenu && (() => {
        const ctxRec = combinedRows[contextMenu.rowIndex];
        const ctxCol = columns[contextMenu.colIndex];
        const ctxVal = ctxRec?.cells[contextMenu.colIndex] ?? null;
        const ctxFk = ctxCol ? fkByColumn.get(ctxCol.name) : undefined;
        const ctxIsGenerated = ctxCol ? generatedColumns.has(ctxCol.name) : false;
        const ctxCanJumpFk = Boolean(
          ctxFk &&
          onNavigateToFkTarget &&
          ctxVal !== null &&
          ctxVal !== undefined &&
          ctxVal !== '' &&
          !isLobRef(ctxVal),
        );

        return (
          <div
            className="db-context-menu"
            role="menu"
            aria-label="数据网格操作菜单"
            style={{
              left: contextMenu.x,
              top: contextMenu.y,
              maxHeight: Math.max(140, window.innerHeight - contextMenu.y - 8),
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" role="menuitem" onClick={() => {
              if (ctxRec) setViewerCell({ rowKey: ctxRec.rowKey, colIndex: contextMenu.colIndex });
              setContextMenu(undefined);
            }}>
              <Eye size={13} aria-hidden="true" />在单元格查看器中打开
            </button>
            {ctxCanJumpFk && ctxFk && onNavigateToFkTarget && (
              <button type="button" role="menuitem" onClick={() => {
                onNavigateToFkTarget({
                  table: ctxFk.refTable,
                  column: ctxFk.refColumns[0] ?? 'id',
                  value: ctxVal,
                  ...(ctxFk.refSchema ? { schema: ctxFk.refSchema } : {}),
                });
                setContextMenu(undefined);
              }}>
                <ExternalLink size={13} aria-hidden="true" />跳转到关联表 {ctxFk.refTable}
              </button>
            )}
            {canEdit && !ctxIsGenerated && (
              <>
                <button type="button" role="menuitem" onClick={() => {
                  if (ctxRec) setCellValue(ctxRec.rowKey, contextMenu.colIndex, null);
                  setContextMenu(undefined);
                }}>
                  设为 NULL
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  if (ctxRec) setCellValue(ctxRec.rowKey, contextMenu.colIndex, '');
                  setContextMenu(undefined);
                }}>
                  设为空串 (&quot;&quot;)
                </button>
                <button type="button" role="menuitem" onClick={() => {
                  if (ctxRec) setCellDefault(ctxRec.rowKey, contextMenu.colIndex);
                  setContextMenu(undefined);
                }}>
                  设为 DEFAULT
                </button>
                {ctxFk && (
                  <button type="button" role="menuitem" onClick={() => {
                    if (ctxRec) setFkTarget({ rowKey: ctxRec.rowKey, colIndex: contextMenu.colIndex, fk: ctxFk });
                    setContextMenu(undefined);
                  }}>
                    <Link2 size={13} aria-hidden="true" />外键参照选择…
                  </button>
                )}
                <hr />
              </>
            )}
            {ctxCol && (
              <button type="button" role="menuitem" onClick={() => {
                togglePinColumn(ctxCol.name);
                setContextMenu(undefined);
              }}>
                {pinnedSet.has(ctxCol.name) ? <PinOff size={13} aria-hidden="true" /> : <Pin size={13} aria-hidden="true" />}
                {pinnedSet.has(ctxCol.name) ? `取消冻结列 ${ctxCol.name}` : `冻结列 ${ctxCol.name} 到左侧`}
              </button>
            )}
            <button type="button" role="menuitem" onClick={() => { void copySelection('cell', contextMenu.rowIndex, contextMenu.colIndex); setContextMenu(undefined); }}>
              <Copy size={13} aria-hidden="true" />复制单元格值
            </button>
            {rectCellCount > 1 && (
              <button type="button" role="menuitem" onClick={() => { void copySelectedRectAsTsv(); setContextMenu(undefined); }}>
                复制矩形选区 (TSV)
              </button>
            )}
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
                <button type="button" role="menuitem" onClick={() => {
                  duplicateRow(contextMenu.rowIndex);
                  setContextMenu(undefined);
                }}>
                  <CopyPlus size={13} aria-hidden="true" />复制当前行
                </button>
                <button type="button" role="menuitem" className="is-danger" onClick={() => {
                  if (ctxRec) toggleDeleteSelectedRow(ctxRec.rowKey);
                  setContextMenu(undefined);
                }}>
                  <Trash2 size={13} aria-hidden="true" />标记 / 取消删除此行
                </button>
              </>
            )}
          </div>
        );
      })()}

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
