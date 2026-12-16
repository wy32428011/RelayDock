import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, AlignCenterHorizontal, AlignCenterVertical, AlignEndVertical,
  AlignHorizontalDistributeCenter, AlignLeft, AlignRight, AlignStartVertical,
  AlignVerticalDistributeCenter, ArrowRightLeft, BookOpen, Check, CheckCircle2,
  ChevronDown, ChevronRight, Copy, Database, Download, FileCode2, FileDown, FileText,
  GitCompare, KeyRound, Layers, LayoutGrid, Link2, Palette, Plus, RefreshCw, Save,
  ShieldCheck, StickyNote, Table2, Trash2, Upload, X,
} from 'lucide-react';
import {
  Background,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  Position,
  ReactFlow,
  type Connection,
  type Edge,
  type Node,
  type NodeProps,
  type OnNodesChange,
  type OnSelectionChangeParams,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import dagre from '@dagrejs/dagre';
import type {
  Bridge,
  DbConnection,
  DbEngine,
  DbErCardinality,
  DbErDiagram,
  DbErNodeLayout,
  DbErNotation,
  DbErNote,
  DbErNoteKind,
  DbErRelation,
  DbErSchema,
  DbErTable,
  DbErTableShape,
  DbIndexDef,
  DbModel,
  DbModelConvertResult,
  DbModelDictionaryFormat,
  DbModelDraft,
  DbModelSummary,
  DbModelSyncDirection,
  DbModelSyncPlanResult,
  DbModelType,
  DbModelValidateResult,
  DbModelValidationIssue,
  DbModelValidationSeverity,
  DbSchemaDiffPlanResult,
} from '@relaydock/protocol';
import {
  dbErCardinalities,
  dbErNotations,
  dbErNoteKinds,
  dbErTableShapes,
  dbModelDictionaryFormats,
  dbModelTypes,
} from '@relaydock/protocol';
import { extractFaultCode, faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import type { DbModelerReverseTarget } from './types';
import {
  DB_ENGINES,
  DB_ER_NOTATION_LABELS,
  DB_MODEL_TYPE_LABELS,
  escapeXml,
  FALLBACK_1X1_PNG_DATA_URL,
  getEngineMeta,
  sanitizeDefaultFileName,
} from './utils';

export const ER_LOD_TABLE_THRESHOLD = 150;

export type ErAlignMode =
  | 'left'
  | 'center_x'
  | 'right'
  | 'top'
  | 'center_y'
  | 'bottom'
  | 'distribute_h'
  | 'distribute_v';

export const ER_TABLE_SHAPE_LABELS: Record<DbErTableShape, string> = {
  table: '标准表 (Table)',
  entity: '概念实体 (Entity)',
  rounded: '圆角卡片 (Rounded)',
  diamond: '菱形节点 (Diamond)',
  stadium: '胶囊形状 (Stadium)',
};

export const ER_TABLE_COLOR_PRESETS: readonly { label: string; value: string }[] = [
  { label: '默认', value: '' },
  { label: '科技蓝', value: '#3b82f6' },
  { label: '翡翠绿', value: '#10b981' },
  { label: '琥珀橙', value: '#f59e0b' },
  { label: '玫瑰红', value: '#ef4444' },
  { label: '紫罗兰', value: '#8b5cf6' },
  { label: '青碧色', value: '#06b6d4' },
  { label: '靛灰', value: '#64748b' },
];

const ER_LAYER_COLOR_PRESETS: readonly { label: string; bg: string; border: string }[] = [
  { label: '海洋蓝', bg: '#eff6ff', border: '#3b82f6' },
  { label: '青草绿', bg: '#ecfdf5', border: '#10b981' },
  { label: '暖琥珀', bg: '#fffbeb', border: '#f59e0b' },
  { label: '薰衣草', bg: '#f5f3ff', border: '#8b5cf6' },
  { label: '玫瑰粉', bg: '#fef2f2', border: '#ef4444' },
  { label: '石板灰', bg: '#f1f5f9', border: '#64748b' },
];

const ER_NOTE_KIND_LABELS: Record<DbErNoteKind, string> = {
  note: '便签 (Note)',
  group: '分组框 (Group)',
  label: '标题标签 (Label)',
  layer: '图层分组框 (Layer Box)',
};

const ER_VALIDATION_SEVERITY_LABELS: Record<DbModelValidationSeverity, string> = {
  error: '错误',
  warning: '警告',
  info: '提示',
};

const ALL_DIAGRAM_KEY = '__all__';
const DEFAULT_TABLE_WIDTH = 248;
const DEFAULT_TABLE_HEIGHT = 120;
const DEFAULT_NOTE_WIDTH = 210;
const DEFAULT_NOTE_HEIGHT = 110;
const DEFAULT_LAYER_WIDTH = 480;
const DEFAULT_LAYER_HEIGHT = 280;
const DEFAULT_LAYER_COLLAPSED_HEIGHT = 38;

const SAFE_COLOR_RE = /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{3,24})$/;

function safeSvgColor(value: string | undefined, fallback: string): string {
  const trimmed = value?.trim() ?? '';
  return SAFE_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

function getVisibleTableColumns(table: DbErTable, fkSet: ReadonlySet<string>, modelType: DbModelType) {
  const cols = table.columns ?? [];
  if (modelType === 'conceptual') {
    return cols.filter((c) => c.primaryKey || fkSet.has(c.name.toLowerCase())).slice(0, 12);
  }
  return cols.slice(0, 24);
}

interface ErTableNodeData extends Record<string, unknown> {
  table: DbErTable;
  fkColumns: string[];
  modelType: DbModelType;
  notation: DbErNotation;
  lodCompact: boolean;
  showTypes: boolean;
  showComments: boolean;
  color?: string;
}

interface ErNoteNodeData extends Record<string, unknown> {
  note: DbErNote;
  onPatchNote?: (noteId: string, patch: Partial<DbErNote>) => void;
}

type ErFlowNode = Node<ErTableNodeData, 'erTable'> | Node<ErNoteNodeData, 'erNote'>;

function makeId(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${rand}`;
}

function estimateTableHeight(table: DbErTable, lodCompact: boolean): number {
  if (lodCompact) return 68;
  const cols = Math.min(table.columns?.length ?? 0, 18);
  return Math.max(96, 48 + cols * 24 + (table.columns.length > 18 ? 22 : 0));
}

export function alignErNodes(
  nodes: DbErNodeLayout[],
  selectedIds: readonly string[] | ReadonlySet<string>,
  mode: ErAlignMode,
): DbErNodeLayout[] {
  const idSet = selectedIds instanceof Set ? selectedIds : new Set(selectedIds);
  const selected = nodes
    .map((node, index) => ({
      node,
      index,
      w: node.width && node.width > 0 ? node.width : DEFAULT_TABLE_WIDTH,
      h: node.height && node.height > 0 ? node.height : DEFAULT_TABLE_HEIGHT,
    }))
    .filter((entry) => idSet.has(entry.node.tableId));

  const minRequired = mode === 'distribute_h' || mode === 'distribute_v' ? 3 : 2;
  if (selected.length < minRequired) {
    return nodes.map((n) => ({ ...n }));
  }

  const nextPosById = new Map<string, { x: number; y: number }>();

  if (mode === 'left') {
    const minX = Math.min(...selected.map((s) => s.node.x));
    for (const s of selected) nextPosById.set(s.node.tableId, { x: Math.round(minX), y: s.node.y });
  } else if (mode === 'right') {
    const maxRight = Math.max(...selected.map((s) => s.node.x + s.w));
    for (const s of selected) nextPosById.set(s.node.tableId, { x: Math.round(maxRight - s.w), y: s.node.y });
  } else if (mode === 'center_x') {
    const minX = Math.min(...selected.map((s) => s.node.x));
    const maxRight = Math.max(...selected.map((s) => s.node.x + s.w));
    const centerX = (minX + maxRight) / 2;
    for (const s of selected) nextPosById.set(s.node.tableId, { x: Math.round(centerX - s.w / 2), y: s.node.y });
  } else if (mode === 'top') {
    const minY = Math.min(...selected.map((s) => s.node.y));
    for (const s of selected) nextPosById.set(s.node.tableId, { x: s.node.x, y: Math.round(minY) });
  } else if (mode === 'bottom') {
    const maxBottom = Math.max(...selected.map((s) => s.node.y + s.h));
    for (const s of selected) nextPosById.set(s.node.tableId, { x: s.node.x, y: Math.round(maxBottom - s.h) });
  } else if (mode === 'center_y') {
    const minY = Math.min(...selected.map((s) => s.node.y));
    const maxBottom = Math.max(...selected.map((s) => s.node.y + s.h));
    const centerY = (minY + maxBottom) / 2;
    for (const s of selected) nextPosById.set(s.node.tableId, { x: s.node.x, y: Math.round(centerY - s.h / 2) });
  } else if (mode === 'distribute_h') {
    const sorted = [...selected].sort((a, b) => (a.node.x - b.node.x) || (a.index - b.index));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const totalSpan = (last.node.x + last.w) - first.node.x;
    const sumWidths = sorted.reduce((acc, s) => acc + s.w, 0);
    const gap = (totalSpan - sumWidths) / (sorted.length - 1);
    let cursor = first.node.x;
    for (const s of sorted) {
      nextPosById.set(s.node.tableId, { x: Math.round(cursor), y: s.node.y });
      cursor += s.w + gap;
    }
  } else if (mode === 'distribute_v') {
    const sorted = [...selected].sort((a, b) => (a.node.y - b.node.y) || (a.index - b.index));
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const totalSpan = (last.node.y + last.h) - first.node.y;
    const sumHeights = sorted.reduce((acc, s) => acc + s.h, 0);
    const gap = (totalSpan - sumHeights) / (sorted.length - 1);
    let cursor = first.node.y;
    for (const s of sorted) {
      nextPosById.set(s.node.tableId, { x: s.node.x, y: Math.round(cursor) });
      cursor += s.h + gap;
    }
  }

  return nodes.map((n) => {
    const pos = nextPosById.get(n.tableId);
    return pos ? { ...n, x: pos.x, y: pos.y } : { ...n };
  });
}

function formatCardinalityForNotation(cardinality: DbErCardinality, notation: DbErNotation, identifying?: boolean): string {
  if (notation === 'uml') {
    switch (cardinality) {
      case '1:1': return '1 .. 1';
      case '1:N': return '1 .. 0..*';
      case 'N:1': return '0..* .. 1';
      case 'N:M': return '* .. *';
    }
  }
  if (notation === 'idef1x') {
    return `${identifying ? '(ID) ' : '(Non-ID) '}${cardinality}`;
  }
  return cardinality;
}

export function autoLayoutErDiagram(
  tables: DbErTable[],
  relations: DbErRelation[],
  existingNodes: DbErNodeLayout[],
  direction: 'LR' | 'TB' = 'LR',
): DbErNodeLayout[] {
  const g = new dagre.graphlib.Graph();
  g.setGraph({ rankdir: direction, nodesep: 48, ranksep: 88, marginx: 36, marginy: 36 });
  g.setDefaultEdgeLabel(() => ({}));

  const existingById = new Map(existingNodes.map((n) => [n.tableId, n]));
  const lod = tables.length > ER_LOD_TABLE_THRESHOLD;
  const tableIdByName = new Map<string, string>();

  for (const tbl of tables) {
    tableIdByName.set(tbl.name.toLowerCase(), tbl.id);
    const prev = existingById.get(tbl.id);
    const width = prev?.width ?? DEFAULT_TABLE_WIDTH;
    const height = prev?.height ?? estimateTableHeight(tbl, lod);
    g.setNode(tbl.id, { width, height });
  }

  for (const rel of relations) {
    const srcId = tableIdByName.get(rel.sourceTable.toLowerCase());
    const dstId = tableIdByName.get(rel.targetTable.toLowerCase());
    if (srcId && dstId && srcId !== dstId) {
      g.setEdge(srcId, dstId);
    }
  }

  dagre.layout(g);

  return tables.map((tbl, idx) => {
    const prev = existingById.get(tbl.id);
    const pos = g.node(tbl.id) as { x?: number; y?: number; width?: number; height?: number } | undefined;
    const width = prev?.width ?? pos?.width ?? DEFAULT_TABLE_WIDTH;
    const height = prev?.height ?? pos?.height ?? estimateTableHeight(tbl, lod);
    const x = pos && Number.isFinite(pos.x) ? Math.round((pos.x ?? 0) - width / 2) : (idx % 4) * 290 + 40;
    const y = pos && Number.isFinite(pos.y) ? Math.round((pos.y ?? 0) - height / 2) : Math.floor(idx / 4) * 240 + 40;
    return {
      ...(prev ?? {}),
      tableId: tbl.id,
      x,
      y,
      width,
      height,
    };
  });
}

function resolveDiagramPositions(tables: DbErTable[], nodes: DbErNodeLayout[]): Map<string, DbErNodeLayout> {
  const map = new Map<string, DbErNodeLayout>();
  for (const n of nodes) {
    map.set(n.tableId, n);
  }
  tables.forEach((tbl, idx) => {
    if (!map.has(tbl.id)) {
      map.set(tbl.id, {
        tableId: tbl.id,
        x: (idx % 4) * 300 + 40,
        y: Math.floor(idx / 4) * 240 + 40,
        width: DEFAULT_TABLE_WIDTH,
        height: estimateTableHeight(tbl, tables.length > ER_LOD_TABLE_THRESHOLD),
      });
    }
  });
  return map;
}

export function buildErSvgMarkup(
  model: Pick<DbModel, 'name' | 'modelType' | 'schema' | 'diagram'>,
  theme: 'dark' | 'light' = 'dark',
): string {
  const tables = model.schema?.tables ?? [];
  const relations = model.schema?.relations ?? [];
  const notes = model.diagram?.notes ?? [];
  const layerNotes = notes.filter((n) => n.kind === 'layer');
  const regularNotes = notes.filter((n) => n.kind !== 'layer');
  const notation = model.diagram?.notation ?? 'crows_foot';
  const posMap = resolveDiagramPositions(tables, model.diagram?.nodes ?? []);
  const lod = tables.length > ER_LOD_TABLE_THRESHOLD;

  const isLight = theme === 'light';
  const bg = isLight ? '#f8fafc' : '#11161f';
  const cardBg = isLight ? '#ffffff' : '#1b2230';
  const cardHeader = isLight ? '#e2e8f0' : '#263144';
  const border = isLight ? '#cbd5e1' : '#36445a';
  const text = isLight ? '#0f172a' : '#e6edf7';
  const muted = isLight ? '#475569' : '#93a4bc';
  const accent = isLight ? '#2563eb' : '#60a5fa';
  const noteBg = isLight ? '#fef3c7' : '#3a3015';
  const noteBorder = isLight ? '#f59e0b' : '#b45309';

  let minX = 0;
  let minY = 0;
  let maxX = 960;
  let maxY = 640;
  for (const tbl of tables) {
    const p = posMap.get(tbl.id)!;
    const w = p.width ?? DEFAULT_TABLE_WIDTH;
    const h = estimateTableHeight(tbl, lod);
    minX = Math.min(minX, p.x - 40);
    minY = Math.min(minY, p.y - 40);
    maxX = Math.max(maxX, p.x + w + 60);
    maxY = Math.max(maxY, p.y + h + 60);
  }
  for (const note of notes) {
    const nw = note.width ?? (note.kind === 'layer' ? DEFAULT_LAYER_WIDTH : DEFAULT_NOTE_WIDTH);
    const nh = note.kind === 'layer'
      ? (note.collapsed ? DEFAULT_LAYER_COLLAPSED_HEIGHT : (note.height ?? DEFAULT_LAYER_HEIGHT))
      : (note.height ?? DEFAULT_NOTE_HEIGHT);
    minX = Math.min(minX, note.x - 40);
    minY = Math.min(minY, note.y - 40);
    maxX = Math.max(maxX, note.x + nw + 60);
    maxY = Math.max(maxY, note.y + nh + 60);
  }
  const width = Math.max(800, Math.round(maxX - minX));
  const height = Math.max(520, Math.round(maxY - minY));
  const ox = -minX;
  const oy = -minY;

  const fkSetByTable = new Map<string, Set<string>>();
  for (const rel of relations) {
    const key = rel.sourceTable.toLowerCase();
    if (!fkSetByTable.has(key)) fkSetByTable.set(key, new Set());
    for (const c of rel.sourceColumns ?? []) fkSetByTable.get(key)!.add(c.toLowerCase());
  }

  const tableByName = new Map(tables.map((t) => [t.name.toLowerCase(), t]));
  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="100%" height="100%" fill="${bg}"/>`,
    `<text x="20" y="26" fill="${muted}" font-family="sans-serif" font-size="13" font-weight="600">${escapeXml(model.name)} · ${escapeXml(DB_MODEL_TYPE_LABELS[model.modelType])} · ${escapeXml(DB_ER_NOTATION_LABELS[notation])}</text>`,
  );

  // Layer Boxes sit behind relations and entity cards
  for (const layer of layerNotes) {
    const lx = Math.round(layer.x + ox);
    const ly = Math.round(layer.y + oy);
    const lw = Math.round(layer.width ?? DEFAULT_LAYER_WIDTH);
    const lh = Math.round(layer.collapsed ? DEFAULT_LAYER_COLLAPSED_HEIGHT : (layer.height ?? DEFAULT_LAYER_HEIGHT));
    const fillHex = safeSvgColor(layer.color, isLight ? '#eff6ff' : '#1e3a5f');
    const borderHex = safeSvgColor(layer.borderColor ?? layer.color, accent);
    const titleLabel = `${layer.text || '业务域图层'}${layer.collapsed ? '（已折叠）' : ''}`;
    parts.push(
      `<g class="db-er-layer-box" data-layer-id="${escapeXml(layer.id)}">`,
      `<rect x="${lx}" y="${ly}" width="${lw}" height="${lh}" rx="10" fill="${fillHex}" fill-opacity="0.22" stroke="${borderHex}" stroke-width="1.8" stroke-dasharray="8,4"/>`,
      `<rect x="${lx}" y="${ly}" width="${lw}" height="28" rx="10" fill="${borderHex}" fill-opacity="0.16"/>`,
      `<text x="${lx + 12}" y="${ly + 19}" fill="${text}" font-family="sans-serif" font-size="12" font-weight="700">${escapeXml(titleLabel.slice(0, 80))}</text>`,
      `</g>`,
    );
  }

  // Relations sit above layer boxes and beneath entity cards
  for (const rel of relations) {
    const src = tableByName.get(rel.sourceTable.toLowerCase());
    const dst = tableByName.get(rel.targetTable.toLowerCase());
    if (!src || !dst) continue;
    const sp = posMap.get(src.id)!;
    const dp = posMap.get(dst.id)!;
    const sw = sp.width ?? DEFAULT_TABLE_WIDTH;
    const dw = dp.width ?? DEFAULT_TABLE_WIDTH;
    const sh = estimateTableHeight(src, lod);
    const dh = estimateTableHeight(dst, lod);
    const srcColName = rel.sourceColumns?.[0]?.toLowerCase();
    const dstColName = rel.targetColumns?.[0]?.toLowerCase();
    const srcColIdx = !lod && srcColName ? (src.columns ?? []).slice(0, 18).findIndex((c) => c.name.toLowerCase() === srcColName) : -1;
    const dstColIdx = !lod && dstColName ? (dst.columns ?? []).slice(0, 18).findIndex((c) => c.name.toLowerCase() === dstColName) : -1;
    const sx = sp.x + ox + (srcColIdx >= 0 ? sw : sw / 2);
    const sy = sp.y + oy + (srcColIdx >= 0 ? 44 + srcColIdx * 22 : sh / 2);
    const dx = dp.x + ox + (dstColIdx >= 0 ? 0 : dw / 2);
    const dy = dp.y + oy + (dstColIdx >= 0 ? 44 + dstColIdx * 22 : dh / 2);
    const mx = Math.round((sx + dx) / 2);
    const my = Math.round((sy + dy) / 2);
    const dash = notation === 'idef1x' && !rel.identifying ? ' stroke-dasharray="6,4"' : '';
    const cardLabel = formatCardinalityForNotation(rel.cardinality, notation, rel.identifying);
    parts.push(
      `<line x1="${Math.round(sx)}" y1="${Math.round(sy)}" x2="${Math.round(dx)}" y2="${Math.round(dy)}" stroke="${accent}" stroke-width="1.8"${dash}/>`,
      `<rect x="${mx - 28}" y="${my - 10}" width="56" height="18" rx="4" fill="${cardBg}" stroke="${border}" stroke-width="1"/>`,
      `<text x="${mx}" y="${my + 3}" text-anchor="middle" fill="${text}" font-family="monospace" font-size="10">${escapeXml(cardLabel)}</text>`,
    );
  }

  // Tables (with shape & color rendering)
  for (const tbl of tables) {
    const p = posMap.get(tbl.id)!;
    const x = Math.round(p.x + ox);
    const y = Math.round(p.y + oy);
    const w = Math.round(p.width ?? DEFAULT_TABLE_WIDTH);
    const h = Math.round(estimateTableHeight(tbl, lod));
    const fkSet = fkSetByTable.get(tbl.name.toLowerCase()) ?? new Set<string>();
    const title = model.modelType === 'conceptual' && tbl.logicalName ? tbl.logicalName : tbl.name;
    const shape: DbErTableShape = tbl.shape && (dbErTableShapes as readonly string[]).includes(tbl.shape) ? tbl.shape : 'table';
    const customColor = tbl.color?.trim() ? safeSvgColor(tbl.color, '') : '';
    const tblStroke = customColor || border;
    const shapeClass = `db-er-shape-${shape}`;

    parts.push(`<g class="db-er-table-svg ${shapeClass}" data-table-id="${escapeXml(tbl.id)}" data-shape="${shape}">`);

    if (shape === 'diamond') {
      const cx = Math.round(x + w / 2);
      const cy = Math.round(y + h / 2);
      parts.push(
        `<polygon points="${cx},${y} ${x + w},${cy} ${cx},${y + h} ${x},${cy}" fill="${cardBg}" stroke="${tblStroke}" stroke-width="1.8"/>`,
        `<text x="${cx}" y="${cy - 4}" text-anchor="middle" fill="${text}" font-family="sans-serif" font-size="12" font-weight="700">${escapeXml(title)}</text>`,
        `<text x="${cx}" y="${cy + 14}" text-anchor="middle" fill="${muted}" font-family="monospace" font-size="10">${tbl.columns.length} 列 · FK ${fkSet.size}</text>`,
      );
    } else {
      const rx = shape === 'rounded'
        ? 18
        : shape === 'stadium'
          ? Math.round(Math.min(w, h) / 2)
          : shape === 'entity'
            ? 3
            : 7;
      const strokeW = shape === 'entity' ? '2.2' : '1.4';
      parts.push(
        `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${cardBg}" stroke="${tblStroke}" stroke-width="${strokeW}"/>`,
      );
      if (shape === 'entity') {
        parts.push(
          `<rect x="${x + 3}" y="${y + 3}" width="${Math.max(10, w - 6)}" height="${Math.max(10, h - 6)}" rx="2" fill="none" stroke="${tblStroke}" stroke-opacity="0.45" stroke-width="0.9"/>`,
        );
      }
      const headerRx = Math.min(rx, 14);
      parts.push(
        `<rect x="${x}" y="${y}" width="${w}" height="30" rx="${headerRx}" fill="${cardHeader}"/>`,
        ...(customColor ? [`<rect x="${x}" y="${y}" width="${w}" height="4" rx="2" fill="${customColor}"/>`] : []),
        `<line x1="${x}" y1="${y + 30}" x2="${x + w}" y2="${y + 30}" stroke="${tblStroke}" stroke-width="1"/>`,
        `<text x="${x + 12}" y="${y + 20}" fill="${text}" font-family="sans-serif" font-size="12" font-weight="700">${escapeXml(title)}</text>`,
      );

      if (lod) {
        const pkCount = (tbl.columns ?? []).filter((c) => c.primaryKey).length;
        parts.push(
          `<text x="${x + 12}" y="${y + 50}" fill="${muted}" font-family="monospace" font-size="11">${tbl.columns.length} 列 · PK ${pkCount} · FK ${fkSet.size}</text>`,
        );
      } else {
        (tbl.columns ?? []).slice(0, 18).forEach((col, ci) => {
          const cy = y + 48 + ci * 22;
          const badges: string[] = [];
          if (col.primaryKey) badges.push('PK');
          if (fkSet.has(col.name.toLowerCase())) badges.push('FK');
          if (!col.nullable) badges.push('NN');
          const colName = model.modelType === 'conceptual' && col.logicalName ? col.logicalName : col.name;
          const typeStr = model.modelType === 'conceptual' ? '' : col.type;
          parts.push(
            `<text x="${x + 12}" y="${cy}" fill="${text}" font-family="monospace" font-size="11">${escapeXml(badges.length ? `[${badges.join('/')}] ` : '')}${escapeXml(colName)}</text>`,
            ...(typeStr ? [`<text x="${x + w - 12}" y="${cy}" text-anchor="end" fill="${muted}" font-family="monospace" font-size="10">${escapeXml(typeStr)}</text>`] : []),
          );
        });
      }
    }

    parts.push('</g>');
  }

  // Regular notes (sticky notes / groups / labels)
  for (const note of regularNotes) {
    const nx = Math.round(note.x + ox);
    const ny = Math.round(note.y + oy);
    const nw = Math.round(note.width ?? DEFAULT_NOTE_WIDTH);
    const nh = Math.round(note.height ?? DEFAULT_NOTE_HEIGHT);
    const fill = safeSvgColor(note.color, noteBg);
    const stroke = safeSvgColor(note.borderColor ?? note.color, noteBorder);
    parts.push(
      `<rect x="${nx}" y="${ny}" width="${nw}" height="${nh}" rx="6" fill="${fill}" fill-opacity="0.9" stroke="${stroke}" stroke-width="1.2"/>`,
      `<text x="${nx + 10}" y="${ny + 22}" fill="${text}" font-family="sans-serif" font-size="11">${escapeXml(note.text.slice(0, 80))}</text>`,
    );
  }

  parts.push('</svg>');
  return parts.join('');
}

export function renderErCanvasPngDataUrl(
  model: Pick<DbModel, 'name' | 'modelType' | 'schema' | 'diagram'>,
  theme: 'dark' | 'light' = 'dark',
): string {
  try {
    const tables = model.schema?.tables ?? [];
    const relations = model.schema?.relations ?? [];
    const notes = model.diagram?.notes ?? [];
    const layerNotes = notes.filter((n) => n.kind === 'layer');
    const posMap = resolveDiagramPositions(tables, model.diagram?.nodes ?? []);
    const lod = tables.length > ER_LOD_TABLE_THRESHOLD;
    let minX = 0;
    let minY = 0;
    let maxX = 960;
    let maxY = 640;
    for (const tbl of tables) {
      const p = posMap.get(tbl.id)!;
      minX = Math.min(minX, p.x - 40);
      minY = Math.min(minY, p.y - 40);
      maxX = Math.max(maxX, p.x + (p.width ?? DEFAULT_TABLE_WIDTH) + 60);
      maxY = Math.max(maxY, p.y + estimateTableHeight(tbl, lod) + 60);
    }
    for (const layer of layerNotes) {
      const lw = layer.width ?? DEFAULT_LAYER_WIDTH;
      const lh = layer.collapsed ? DEFAULT_LAYER_COLLAPSED_HEIGHT : (layer.height ?? DEFAULT_LAYER_HEIGHT);
      minX = Math.min(minX, layer.x - 40);
      minY = Math.min(minY, layer.y - 40);
      maxX = Math.max(maxX, layer.x + lw + 60);
      maxY = Math.max(maxY, layer.y + lh + 60);
    }
    const width = Math.min(4096, Math.max(800, Math.round(maxX - minX)));
    const height = Math.min(4096, Math.max(520, Math.round(maxY - minY)));
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return FALLBACK_1X1_PNG_DATA_URL;

    const isLight = theme === 'light';
    ctx.fillStyle = isLight ? '#f8fafc' : '#11161f';
    ctx.fillRect(0, 0, width, height);

    const ox = -minX;
    const oy = -minY;
    const tableByName = new Map(tables.map((t) => [t.name.toLowerCase(), t]));

    // Render Layer Boxes behind relations and entity cards
    for (const layer of layerNotes) {
      const lx = layer.x + ox;
      const ly = layer.y + oy;
      const lw = layer.width ?? DEFAULT_LAYER_WIDTH;
      const lh = layer.collapsed ? DEFAULT_LAYER_COLLAPSED_HEIGHT : (layer.height ?? DEFAULT_LAYER_HEIGHT);
      ctx.save();
      ctx.globalAlpha = 0.2;
      ctx.fillStyle = safeSvgColor(layer.color, isLight ? '#eff6ff' : '#1e3a5f');
      ctx.fillRect(lx, ly, lw, lh);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = safeSvgColor(layer.borderColor ?? layer.color, isLight ? '#2563eb' : '#60a5fa');
      ctx.lineWidth = 1.6;
      if (typeof ctx.setLineDash === 'function') ctx.setLineDash([8, 4]);
      ctx.strokeRect(lx, ly, lw, lh);
      if (typeof ctx.setLineDash === 'function') ctx.setLineDash([]);
      ctx.fillStyle = isLight ? '#0f172a' : '#e6edf7';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText(layer.text || '业务域图层', lx + 12, ly + 19);
      ctx.restore();
    }

    ctx.strokeStyle = isLight ? '#2563eb' : '#60a5fa';
    ctx.lineWidth = 1.6;
    for (const rel of relations) {
      const src = tableByName.get(rel.sourceTable.toLowerCase());
      const dst = tableByName.get(rel.targetTable.toLowerCase());
      if (!src || !dst) continue;
      const sp = posMap.get(src.id)!;
      const dp = posMap.get(dst.id)!;
      ctx.beginPath();
      ctx.moveTo(sp.x + ox + (sp.width ?? DEFAULT_TABLE_WIDTH) / 2, sp.y + oy + 24);
      ctx.lineTo(dp.x + ox + (dp.width ?? DEFAULT_TABLE_WIDTH) / 2, dp.y + oy + 24);
      ctx.stroke();
    }

    for (const tbl of tables) {
      const p = posMap.get(tbl.id)!;
      const x = p.x + ox;
      const y = p.y + oy;
      const w = p.width ?? DEFAULT_TABLE_WIDTH;
      const h = estimateTableHeight(tbl, lod);
      ctx.fillStyle = isLight ? '#ffffff' : '#1b2230';
      ctx.strokeStyle = tbl.color ? safeSvgColor(tbl.color, isLight ? '#cbd5e1' : '#36445a') : (isLight ? '#cbd5e1' : '#36445a');
      ctx.lineWidth = 1.4;
      ctx.fillRect(x, y, w, h);
      ctx.strokeRect(x, y, w, h);
      ctx.fillStyle = isLight ? '#e2e8f0' : '#263144';
      ctx.fillRect(x, y, w, 30);
      if (tbl.color) {
        ctx.fillStyle = safeSvgColor(tbl.color, '#3b82f6');
        ctx.fillRect(x, y, w, 4);
      }
      ctx.fillStyle = isLight ? '#0f172a' : '#e6edf7';
      ctx.font = 'bold 12px sans-serif';
      ctx.fillText(tbl.name, x + 10, y + 19);
      ctx.font = '11px monospace';
      if (lod) {
        ctx.fillStyle = isLight ? '#475569' : '#93a4bc';
        ctx.fillText(`${tbl.columns.length} 列`, x + 10, y + 48);
      } else {
        (tbl.columns ?? []).slice(0, 18).forEach((col, ci) => {
          ctx.fillStyle = isLight ? '#0f172a' : '#e6edf7';
          ctx.fillText(`${col.primaryKey ? 'PK ' : ''}${col.name}`, x + 10, y + 48 + ci * 22);
          ctx.fillStyle = isLight ? '#475569' : '#93a4bc';
          ctx.fillText(col.type, x + w - 95, y + 48 + ci * 22);
        });
      }
    }

    const url = canvas.toDataURL('image/png');
    if (url && url.startsWith('data:image/png;base64,') && url.length > 32) {
      return url;
    }
    return FALLBACK_1X1_PNG_DATA_URL;
  } catch {
    return FALLBACK_1X1_PNG_DATA_URL;
  }
}

export function buildErPrintPdfHtml(model: DbModel, svgMarkup: string): string {
  const tables = model.schema?.tables ?? [];
  const relations = model.schema?.relations ?? [];
  const rowsHtml = tables.map((tbl) => {
    const colLines = (tbl.columns ?? [])
      .map((c) => `${escapeXml(c.name)} (${escapeXml(c.type)}${c.primaryKey ? ', PK' : ''}${c.nullable ? '' : ', NOT NULL'})`)
      .join('、');
    return `<tr><td><strong>${escapeXml(tbl.name)}</strong>${tbl.logicalName ? `<br/><small>${escapeXml(tbl.logicalName)}</small>` : ''}</td><td>${tbl.columns.length}</td><td>${colLines || '—'}</td><td>${escapeXml(tbl.comment || '—')}</td></tr>`;
  }).join('');
  return `<!DOCTYPE html><html lang="zh-CN"><head><title>${escapeXml(model.name)}</title><style>
body{font-family:system-ui,-apple-system,sans-serif;margin:20px;color:#0f172a;background:#fff}
h1{font-size:18px;margin:0 0 6px}
.meta{font-size:12px;color:#475569;margin-bottom:14px}
.diagram{border:1px solid #cbd5e1;border-radius:8px;padding:8px;margin-bottom:16px;overflow:hidden}
.diagram svg{width:100%;height:auto;display:block}
table{width:100%;border-collapse:collapse;font-size:11px}
th,td{border:1px solid #cbd5e1;padding:6px 8px;text-align:left;vertical-align:top}
th{background:#f1f5f9}
</style></head><body>
<h1>${escapeXml(model.name)}</h1>
<div class="meta">模型层次：${escapeXml(DB_MODEL_TYPE_LABELS[model.modelType])} · 目标引擎：${escapeXml(model.targetEngine ?? '通用')} · 实体：${tables.length} · 关系：${relations.length} · 版本：v${model.versionRev}</div>
<div class="diagram">${svgMarkup}</div>
<table><thead><tr><th>实体表</th><th>列数</th><th>字段明细</th><th>备注</th></tr></thead><tbody>${rowsHtml}</tbody></table>
</body></html>`;
}

const ErTableNodeCard = memo(function ErTableNodeCard({ data, selected }: NodeProps<Node<ErTableNodeData, 'erTable'>>) {
  const { table, fkColumns, modelType, lodCompact, showTypes, showComments, color } = data;
  const fkSet = useMemo(() => new Set(fkColumns.map((c) => c.toLowerCase())), [fkColumns]);
  const cols = table.columns ?? [];
  const pkCount = cols.filter((c) => c.primaryKey).length;
  const showFull = !lodCompact || selected;
  const visibleCols = useMemo(
    () => getVisibleTableColumns(table, fkSet, modelType),
    [fkSet, modelType, table],
  );
  const displayName = modelType !== 'physical' && table.logicalName ? table.logicalName : table.name;
  const shape: DbErTableShape = table.shape && (dbErTableShapes as readonly string[]).includes(table.shape) ? table.shape : 'table';

  const shapeClass = shape === 'rounded'
    ? ' db-er-shape-rounded'
    : shape === 'diamond'
      ? ' db-er-shape-diamond'
      : shape === 'stadium'
        ? ' db-er-shape-stadium'
        : shape === 'entity'
          ? ' db-er-shape-entity'
          : '';

  const nodeStyle: React.CSSProperties = {
    position: 'relative',
    ...(color ? { borderTopColor: color, ...(selected ? { borderColor: color } : {}) } : {}),
    ...(shape === 'rounded' ? { borderRadius: 16 } : {}),
    ...(shape === 'stadium' ? { borderRadius: 28, paddingLeft: 4, paddingRight: 4 } : {}),
    ...(shape === 'diamond' ? { borderRadius: 3, borderStyle: 'double', borderWidth: 2 } : {}),
    ...(shape === 'entity' ? { borderRadius: 4, borderWidth: 2 } : {}),
  };

  const headStyle: React.CSSProperties | undefined = color
    ? {
        background: `color-mix(in srgb, ${color} 14%, var(--surface-raised))`,
        ...(shape === 'rounded' ? { borderRadius: '13px 13px 0 0' } : {}),
        ...(shape === 'stadium' ? { borderRadius: '22px 22px 0 0' } : {}),
      }
    : shape === 'rounded'
      ? { borderRadius: '13px 13px 0 0' }
      : shape === 'stadium'
        ? { borderRadius: '22px 22px 0 0' }
        : undefined;

  const renderedColHandles = new Set<string>();

  return (
    <div
      className={`db-er-table-node${shapeClass}${selected ? ' is-selected' : ''}${lodCompact ? ' is-lod' : ''}`}
      data-table-id={table.id}
      data-shape={shape}
      style={nodeStyle}
    >
      {/* Table-level fallback handles (used in LOD mode or when a column is hidden) */}
      <Handle type="target" position={Position.Left} className="db-er-handle" style={{ top: 18 }} />
      <header className="db-er-table-head" style={headStyle}>
        {shape === 'diamond' ? (
          <span
            aria-hidden="true"
            style={{
              display: 'inline-block',
              width: 10,
              height: 10,
              transform: 'rotate(45deg)',
              border: `1.5px solid ${color || 'var(--accent)'}`,
              flexShrink: 0,
            }}
          />
        ) : (
          <Table2 size={13} aria-hidden="true" />
        )}
        <div className="db-er-table-titles">
          <strong title={table.name}>{displayName}</strong>
          {modelType === 'logical' && table.logicalName && table.logicalName !== table.name && (
            <small>{table.name}</small>
          )}
        </div>
        <span className="db-er-col-count">{cols.length}</span>
      </header>

      {showFull ? (
        <ul className="db-er-col-list">
          {visibleCols.map((col, ci) => {
            const isFk = fkSet.has(col.name.toLowerCase());
            const colLabel = modelType === 'conceptual' && col.logicalName ? col.logicalName : col.name;
            const colNameTrimmed = col.name.trim();
            const shouldAttachHandles = Boolean(colNameTrimmed) && !renderedColHandles.has(colNameTrimmed);
            if (shouldAttachHandles) renderedColHandles.add(colNameTrimmed);
            return (
              <li
                key={col.id ?? `${col.name}-${ci}`}
                className="db-er-col-row"
                data-col-name={col.name}
                style={{ position: 'relative' }}
              >
                {shouldAttachHandles && (
                  <Handle
                    type="target"
                    position={Position.Left}
                    id={`col-l-${col.name}`}
                    className="db-er-handle db-er-col-handle"
                    style={{ left: -5, top: '50%', transform: 'translateY(-50%)', width: 7, height: 7 }}
                  />
                )}
                <span className="db-er-col-badges">
                  {col.primaryKey && <span className="db-er-badge is-pk" title="主键">PK</span>}
                  {isFk && <span className="db-er-badge is-fk" title="外键">FK</span>}
                  {!col.nullable && <span className="db-er-badge is-nn" title="非空">NN</span>}
                  {col.unique && !col.primaryKey && <span className="db-er-badge is-uq" title="唯一">UQ</span>}
                </span>
                <span className="db-er-col-name" title={col.comment || col.name}>{colLabel}</span>
                {showTypes && modelType !== 'conceptual' && (
                  <code className="db-er-col-type">{modelType === 'logical' ? (col.canonicalType ?? col.type) : col.type}</code>
                )}
                {shouldAttachHandles && (
                  <Handle
                    type="source"
                    position={Position.Right}
                    id={`col-r-${col.name}`}
                    className="db-er-handle db-er-col-handle"
                    style={{ right: -5, top: '50%', transform: 'translateY(-50%)', width: 7, height: 7 }}
                  />
                )}
              </li>
            );
          })}
          {cols.length > visibleCols.length && (
            <li className="db-er-col-more">… 其余 {cols.length - visibleCols.length} 列</li>
          )}
          {showComments && table.comment && (
            <li className="db-er-table-comment">{table.comment}</li>
          )}
        </ul>
      ) : (
        <div className="db-er-lod-summary">
          <span>PK {pkCount}</span>
          <span>FK {fkSet.size}</span>
          <span>共 {cols.length} 列</span>
        </div>
      )}
      <Handle type="source" position={Position.Right} className="db-er-handle" style={{ top: 18 }} />
    </div>
  );
});

const ErNoteNodeCard = memo(function ErNoteNodeCard({ data, selected }: NodeProps<Node<ErNoteNodeData, 'erNote'>>) {
  const { note, onPatchNote } = data;
  const [editingTitle, setEditingTitle] = useState(false);
  const [draftTitle, setDraftTitle] = useState(note.text);

  useEffect(() => {
    setDraftTitle(note.text);
  }, [note.text]);

  if (note.kind === 'layer') {
    const borderCol = note.borderColor?.trim() || note.color?.trim() || '#3b82f6';
    const bgCol = note.color?.trim() || '#eff6ff';
    const boxWidth = note.width ?? DEFAULT_LAYER_WIDTH;
    const boxHeight = note.collapsed ? DEFAULT_LAYER_COLLAPSED_HEIGHT : (note.height ?? DEFAULT_LAYER_HEIGHT);

    return (
      <div
        className={`db-er-layer-box${selected ? ' is-selected' : ''}${note.collapsed ? ' is-collapsed' : ''}`}
        data-layer-id={note.id}
        style={{
          width: boxWidth,
          height: boxHeight,
          border: `2px ${selected ? 'solid' : 'dashed'} ${borderCol}`,
          borderRadius: 10,
          background: `color-mix(in srgb, ${bgCol} 18%, transparent)`,
          boxSizing: 'border-box',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
          color: 'var(--text)',
        }}
      >
        <div
          className="db-er-layer-head"
          onDoubleClick={(e) => {
            e.stopPropagation();
            setDraftTitle(note.text);
            setEditingTitle(true);
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '6px 10px',
            background: `color-mix(in srgb, ${borderCol} 16%, transparent)`,
            borderBottom: note.collapsed ? 'none' : `1px dashed color-mix(in srgb, ${borderCol} 50%, transparent)`,
            fontSize: '0.76rem',
            fontWeight: 700,
            userSelect: 'none',
          }}
        >
          <button
            type="button"
            className="db-icon-btn nodrag"
            aria-label={note.collapsed ? '展开图层框' : '折叠图层框'}
            onClick={(e) => {
              e.stopPropagation();
              onPatchNote?.(note.id, { collapsed: !note.collapsed });
            }}
          >
            {note.collapsed ? <ChevronRight size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          </button>
          <Layers size={13} aria-hidden="true" style={{ color: borderCol, flexShrink: 0 }} />
          {editingTitle ? (
            <input
              aria-label="编辑图层标题"
              className="db-mini-input nodrag"
              autoFocus
              value={draftTitle}
              onClick={(e) => e.stopPropagation()}
              onChange={(e) => setDraftTitle(e.currentTarget.value)}
              onBlur={() => {
                setEditingTitle(false);
                onPatchNote?.(note.id, { text: draftTitle.trim() || '业务域图层' });
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  setEditingTitle(false);
                  onPatchNote?.(note.id, { text: draftTitle.trim() || '业务域图层' });
                } else if (e.key === 'Escape') {
                  setDraftTitle(note.text);
                  setEditingTitle(false);
                }
              }}
              style={{ flex: 1, minWidth: 80 }}
            />
          ) : (
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {note.text || '业务域图层'}
            </span>
          )}
          <small style={{ color: 'var(--muted)', fontWeight: 400, fontFamily: 'var(--mono)', fontSize: '0.68rem' }}>
            {boxWidth}×{note.height ?? DEFAULT_LAYER_HEIGHT}
          </small>
        </div>
        {!note.collapsed && <div className="db-er-layer-body" style={{ flex: 1 }} />}
      </div>
    );
  }

  return (
    <div
      className={`db-er-note-node${selected ? ' is-selected' : ''}`}
      style={{
        ...(note.borderColor ? { borderColor: note.borderColor } : note.color ? { borderColor: note.color } : {}),
        ...(note.width ? { width: note.width } : {}),
      }}
    >
      <div className="db-er-note-head">
        <StickyNote size={12} aria-hidden="true" />
        <span>{note.kind === 'group' ? '分组标注' : note.kind === 'label' ? '标签' : '便签'}</span>
      </div>
      <p className="db-er-note-text">{note.text || '（空白便签）'}</p>
    </div>
  );
});

const ER_NODE_TYPES = {
  erTable: ErTableNodeCard,
  erNote: ErNoteNodeCard,
};

function createBlankModel(engine: DbEngine = 'mysql', name = '未命名 ER 模型'): DbModel {
  const tableId = makeId('tbl');
  const now = new Date().toISOString();
  return {
    id: '',
    name,
    modelType: 'physical',
    targetEngine: engine,
    description: '',
    schema: {
      tables: [
        {
          id: tableId,
          name: 'users',
          logicalName: '用户表',
          comment: '核心用户实体',
          columns: [
            { id: makeId('col'), name: 'id', logicalName: '用户ID', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true, autoIncrement: true },
            { id: makeId('col'), name: 'username', logicalName: '用户名', type: 'varchar(64)', canonicalType: 'string', nullable: false, unique: true },
          ],
          indexes: [],
        },
      ],
      relations: [],
    },
    diagram: {
      notation: 'crows_foot',
      nodes: [{ tableId, x: 80, y: 80, width: DEFAULT_TABLE_WIDTH, height: 120 }],
      notes: [],
      showTypes: true,
      showComments: false,
      showCardinality: true,
    },
    versionRev: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export function sanitizeModelDraft(model: DbModel): DbModelDraft {
  const tables: DbErTable[] = (model.schema?.tables ?? []).map((tbl) => {
    const indexes = (tbl.indexes ?? [])
      .filter((idx) => idx.name.trim() && idx.columns.length > 0)
      .map((idx) => ({
        name: idx.name.trim(),
        columns: idx.columns.filter((c) => c.trim().length > 0),
        unique: Boolean(idx.unique),
        ...(idx.primary ? { primary: true } : {}),
        ...(idx.method?.trim() ? { method: idx.method.trim() } : {}),
        ...(idx.whereClause?.trim() ? { whereClause: idx.whereClause.trim() } : {}),
        ...(idx.includeColumns && idx.includeColumns.length > 0 ? { includeColumns: idx.includeColumns.filter((c) => c.trim().length > 0) } : {}),
        ...(idx.descendingColumns && idx.descendingColumns.length > 0 ? { descendingColumns: idx.descendingColumns.filter((c) => c.trim().length > 0) } : {}),
        ...(idx.tablespace?.trim() ? { tablespace: idx.tablespace.trim() } : {}),
        ...(idx.comment?.trim() ? { comment: idx.comment.trim() } : {}),
      }));
    const checks = (tbl.checks ?? [])
      .filter((chk) => chk.expression.trim().length > 0)
      .map((chk) => ({
        name: chk.name.trim(),
        expression: chk.expression.trim(),
        ...(chk.enforced !== undefined ? { enforced: Boolean(chk.enforced) } : {}),
      }));

    return {
      id: tbl.id || makeId('tbl'),
      name: tbl.name.trim() || 'untitled_table',
      ...(tbl.logicalName?.trim() ? { logicalName: tbl.logicalName.trim() } : {}),
      ...(tbl.schema?.trim() ? { schema: tbl.schema.trim() } : {}),
      ...(tbl.engine?.trim() ? { engine: tbl.engine.trim() } : {}),
      ...(tbl.charset?.trim() ? { charset: tbl.charset.trim() } : {}),
      ...(tbl.collation?.trim() ? { collation: tbl.collation.trim() } : {}),
      ...(tbl.comment?.trim() ? { comment: tbl.comment.trim() } : {}),
      ...(tbl.color?.trim() ? { color: tbl.color.trim() } : {}),
      ...(tbl.group?.trim() ? { group: tbl.group.trim() } : {}),
      ...(tbl.shape && (dbErTableShapes as readonly string[]).includes(tbl.shape) ? { shape: tbl.shape } : {}),
      columns: (tbl.columns ?? []).map((col) => ({
        ...(col.id ? { id: col.id } : {}),
        name: col.name.trim() || 'col',
        ...(col.logicalName?.trim() ? { logicalName: col.logicalName.trim() } : {}),
        type: col.type.trim() || 'varchar(255)',
        ...(col.canonicalType ? { canonicalType: col.canonicalType } : {}),
        nullable: Boolean(col.nullable),
        ...(col.primaryKey ? { primaryKey: true } : {}),
        ...(col.autoIncrement ? { autoIncrement: true } : {}),
        ...(col.unique ? { unique: true } : {}),
        ...(col.unsigned ? { unsigned: true } : {}),
        ...(typeof col.length === 'number' && Number.isFinite(col.length) ? { length: col.length } : {}),
        ...(typeof col.precision === 'number' && Number.isFinite(col.precision) ? { precision: col.precision } : {}),
        ...(typeof col.scale === 'number' && Number.isFinite(col.scale) ? { scale: col.scale } : {}),
        ...(col.defaultValue !== undefined && col.defaultValue !== '' ? { defaultValue: col.defaultValue } : {}),
        ...(col.defaultIsExpr ? { defaultIsExpr: true } : {}),
        ...(col.comment?.trim() ? { comment: col.comment.trim() } : {}),
      })),
      ...(indexes.length > 0 ? { indexes } : {}),
      ...(checks.length > 0 ? { checks } : {}),
    };
  });

  const relations: DbErRelation[] = (model.schema?.relations ?? [])
    .filter((r) => r.sourceTable.trim() && r.targetTable.trim() && (r.sourceColumns?.length ?? 0) > 0 && (r.targetColumns?.length ?? 0) > 0)
    .map((r) => ({
      id: r.id || makeId('rel'),
      ...(r.name?.trim() ? { name: r.name.trim() } : {}),
      sourceTable: r.sourceTable.trim(),
      sourceColumns: r.sourceColumns,
      targetTable: r.targetTable.trim(),
      targetColumns: r.targetColumns,
      cardinality: r.cardinality,
      ...(r.identifying !== undefined ? { identifying: r.identifying } : {}),
      ...(r.onUpdate?.trim() ? { onUpdate: r.onUpdate.trim() } : {}),
      ...(r.onDelete?.trim() ? { onDelete: r.onDelete.trim() } : {}),
      ...(r.comment?.trim() ? { comment: r.comment.trim() } : {}),
    }));

  const schema: DbErSchema = {
    ...(model.schema?.database?.trim() ? { database: model.schema.database.trim() } : {}),
    ...(model.schema?.schema?.trim() ? { schema: model.schema.schema.trim() } : {}),
    tables,
    relations,
  };

  const validTableIds = new Set(tables.map((t) => t.id));
  const rawViewport = model.diagram?.viewport;
  const validViewport = rawViewport
    && Number.isFinite(rawViewport.x)
    && Number.isFinite(rawViewport.y)
    && Number.isFinite(rawViewport.zoom)
    && rawViewport.zoom > 0
    ? { x: rawViewport.x, y: rawViewport.y, zoom: rawViewport.zoom }
    : undefined;
  const diagram: DbErDiagram = {
    notation: model.diagram?.notation ?? 'crows_foot',
    nodes: (model.diagram?.nodes ?? [])
      .filter((n) => validTableIds.has(n.tableId))
      .map((n) => ({
        tableId: n.tableId,
        x: Number.isFinite(n.x) ? n.x : 0,
        y: Number.isFinite(n.y) ? n.y : 0,
        ...(n.width && n.width > 0 ? { width: n.width } : {}),
        ...(n.height && n.height > 0 ? { height: n.height } : {}),
        ...(n.collapsed !== undefined ? { collapsed: n.collapsed } : {}),
        ...(n.color?.trim() ? { color: n.color.trim() } : {}),
        ...(n.layer?.trim() ? { layer: n.layer.trim() } : {}),
      })),
    ...(model.diagram?.notes && model.diagram.notes.length > 0 ? {
      notes: model.diagram.notes.map((note) => ({
        id: note.id || makeId('note'),
        text: note.text ?? '',
        x: Number.isFinite(note.x) ? note.x : 0,
        y: Number.isFinite(note.y) ? note.y : 0,
        ...(note.width && note.width > 0 ? { width: note.width } : {}),
        ...(note.height && note.height > 0 ? { height: note.height } : {}),
        ...(note.color?.trim() ? { color: note.color.trim() } : {}),
        ...(note.borderColor?.trim() ? { borderColor: note.borderColor.trim() } : {}),
        ...(note.collapsed !== undefined ? { collapsed: Boolean(note.collapsed) } : {}),
        ...(note.kind && (dbErNoteKinds as readonly string[]).includes(note.kind) ? { kind: note.kind } : {}),
      })),
    } : {}),
    ...(validViewport ? { viewport: validViewport } : {}),
    ...(model.diagram?.showTypes !== undefined ? { showTypes: model.diagram.showTypes } : {}),
    ...(model.diagram?.showComments !== undefined ? { showComments: model.diagram.showComments } : {}),
    ...(model.diagram?.showCardinality !== undefined ? { showCardinality: model.diagram.showCardinality } : {}),
  };

  return {
    ...(model.id ? { id: model.id } : {}),
    name: model.name.trim() || '未命名 ER 模型',
    modelType: model.modelType,
    ...(model.targetEngine ? { targetEngine: model.targetEngine } : {}),
    ...(model.targetVersion?.trim() ? { targetVersion: model.targetVersion.trim() } : {}),
    ...(model.description?.trim() ? { description: model.description.trim() } : {}),
    schema,
    diagram,
  };
}

function normalizeLoadedModel(model: DbModel): DbModel {
  return {
    ...model,
    schema: {
      ...model.schema,
      tables: model.schema?.tables ?? [],
      relations: model.schema?.relations ?? [],
    },
    diagram: {
      ...model.diagram,
      notation: model.diagram?.notation ?? 'crows_foot',
      nodes: model.diagram?.nodes ?? [],
      notes: model.diagram?.notes ?? [],
      showTypes: model.diagram?.showTypes ?? true,
      showComments: model.diagram?.showComments ?? false,
      showCardinality: model.diagram?.showCardinality ?? true,
    },
  };
}

function hydrateConvertedModel(res: DbModelConvertResult, prev: DbModel): DbModel {
  if (res.savedModel) {
    return normalizeLoadedModel(res.savedModel);
  }
  const draft = res.model;
  const nextTables = draft.schema?.tables ?? [];
  const nextRelations = draft.schema?.relations ?? [];
  const rawNodes = draft.diagram?.nodes && draft.diagram.nodes.length > 0
    ? draft.diagram.nodes
    : (prev.diagram?.nodes ?? []);
  const resolvedMap = resolveDiagramPositions(nextTables, rawNodes);
  const nextNodes = nextTables.map((t) => resolvedMap.get(t.id)!);
  const nextNotes = draft.diagram?.notes && draft.diagram.notes.length > 0
    ? draft.diagram.notes
    : (prev.diagram?.notes ?? []);
  return normalizeLoadedModel({
    id: draft.id ?? prev.id,
    name: draft.name || prev.name,
    modelType: draft.modelType,
    targetEngine: draft.targetEngine ?? prev.targetEngine,
    targetVersion: draft.targetVersion ?? prev.targetVersion,
    description: draft.description ?? prev.description,
    schema: {
      ...draft.schema,
      tables: nextTables,
      relations: nextRelations,
    },
    diagram: {
      ...prev.diagram,
      ...(draft.diagram ?? {}),
      notation: draft.diagram?.notation ?? prev.diagram?.notation ?? 'crows_foot',
      nodes: nextNodes,
      notes: nextNotes,
    },
    versionRev: prev.versionRev,
    createdAt: prev.createdAt,
    updatedAt: new Date().toISOString(),
  });
}

function modelToSummary(model: DbModel): DbModelSummary {
  return {
    id: model.id,
    name: model.name,
    modelType: model.modelType,
    ...(model.targetEngine ? { targetEngine: model.targetEngine } : {}),
    ...(model.targetVersion ? { targetVersion: model.targetVersion } : {}),
    ...(model.description ? { description: model.description } : {}),
    tableCount: model.schema?.tables?.length ?? 0,
    relationCount: model.schema?.relations?.length ?? 0,
    versionRev: model.versionRev,
    createdAt: model.createdAt,
    updatedAt: model.updatedAt,
  };
}

export interface DbModelerPaneProps {
  api: Bridge;
  connections: DbConnection[];
  initialModelId?: string;
  reverseTarget?: DbModelerReverseTarget;
  onModelsChanged?: (models: DbModelSummary[]) => void;
  onOpenModelSchemaSync?: (payload: {
    targetConnectionId: string;
    targetDatabase?: string;
    targetSchema?: string;
    planResult: DbSchemaDiffPlanResult;
    modelName?: string;
  }) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbModelerPane({
  api,
  connections,
  initialModelId,
  reverseTarget,
  onModelsChanged,
  onOpenModelSchemaSync,
  onLog,
}: DbModelerPaneProps) {
  const relationalConns = useMemo(
    () => connections.filter((c) => getEngineMeta(c.engine).isRelational),
    [connections],
  );

  const [models, setModels] = useState<DbModelSummary[]>([]);
  const [loadingList, setLoadingList] = useState(true);
  const [activeModel, setActiveModel] = useState<DbModel>(() => createBlankModel(relationalConns[0]?.engine ?? 'mysql'));
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [conflictAlert, setConflictAlert] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  // Multi-diagram views & canvas selection
  const [customDiagrams, setCustomDiagrams] = useState<string[]>([]);
  const [activeDiagram, setActiveDiagram] = useState<string>(ALL_DIAGRAM_KEY);
  const [newDiagramInput, setNewDiagramInput] = useState('');
  const [addingDiagram, setAddingDiagram] = useState(false);
  const [entityFilter, setEntityFilter] = useState('');
  const [forceLod, setForceLod] = useState(false);
  const [layoutDir, setLayoutDir] = useState<'LR' | 'TB'>('LR');

  const [selectedKind, setSelectedKind] = useState<'none' | 'table' | 'relation' | 'note'>('none');
  const [selectedId, setSelectedId] = useState<string>();
  const [selectedTableIds, setSelectedTableIds] = useState<string[]>([]);

  // Wave R4: C -> L -> P Model Convert modal state
  const [convertModalOpen, setConvertModalOpen] = useState(false);
  const [convertTargetType, setConvertTargetType] = useState<DbModelType>('physical');
  const [convertTargetEngine, setConvertTargetEngine] = useState<DbEngine>(relationalConns[0]?.engine ?? 'mysql');
  const [convertSplitM2M, setConvertSplitM2M] = useState(true);
  const [convertSaveAsNew, setConvertSaveAsNew] = useState(false);
  const [convertNewName, setConvertNewName] = useState('');
  const [convertBusy, setConvertBusy] = useState(false);
  const [convertResult, setConvertResult] = useState<DbModelConvertResult>();

  // Wave R4: Model Validator diagnostic panel state
  const [validatorOpen, setValidatorOpen] = useState(false);
  const [validatorBusy, setValidatorBusy] = useState(false);
  const [validationResult, setValidationResult] = useState<DbModelValidateResult>();
  const [validationSeverityFilter, setValidationSeverityFilter] = useState<'all' | DbModelValidationSeverity>('all');
  const [activeIssueId, setActiveIssueId] = useState<string>();

  // Modals
  const [reverseDbModalOpen, setReverseDbModalOpen] = useState(false);
  const [revConnId, setRevConnId] = useState(relationalConns[0]?.id ?? '');
  const [revDb, setRevDb] = useState(relationalConns[0]?.databaseName ?? '');
  const [revSchema, setRevSchema] = useState('');
  const [revTablesText, setRevTablesText] = useState('');
  const [revName, setRevName] = useState('');
  const [revModelType, setRevModelType] = useState<DbModelType>('physical');
  const [revBusy, setRevBusy] = useState(false);

  const [reverseSqlModalOpen, setReverseSqlModalOpen] = useState(false);
  const [sqlRevName, setSqlRevName] = useState('SQL 逆向模型');
  const [sqlRevEngine, setSqlRevEngine] = useState<DbEngine>('mysql');
  const [sqlRevType, setSqlRevType] = useState<DbModelType>('physical');
  const [sqlRevText, setSqlRevText] = useState('');
  const [sqlRevFileToken, setSqlRevFileToken] = useState('');
  const [sqlRevFileName, setSqlRevFileName] = useState('');
  const [sqlRevBusy, setSqlRevBusy] = useState(false);

  const [forwardDdlModalOpen, setForwardDdlModalOpen] = useState(false);
  const [ddlEngine, setDdlEngine] = useState<DbEngine>('mysql');
  const [ddlIncludeDrop, setDdlIncludeDrop] = useState(false);
  const [ddlIncludeIndexes, setDdlIncludeIndexes] = useState(true);
  const [ddlIncludeFks, setDdlIncludeFks] = useState(true);
  const [ddlPreviewSql, setDdlPreviewSql] = useState('');
  const [ddlWarnings, setDdlWarnings] = useState<string[]>([]);
  const [ddlBusy, setDdlBusy] = useState(false);
  const [ddlCopied, setDdlCopied] = useState(false);

  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [syncDirection, setSyncDirection] = useState<DbModelSyncDirection>('model_to_db');
  const [syncConnId, setSyncConnId] = useState(relationalConns[0]?.id ?? '');
  const [syncDb, setSyncDb] = useState(relationalConns[0]?.databaseName ?? '');
  const [syncSchema, setSyncSchema] = useState('');
  const [syncIncludeDrops, setSyncIncludeDrops] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncResult, setSyncResult] = useState<DbModelSyncPlanResult>();

  const [dictModalOpen, setDictModalOpen] = useState(false);
  const [dictFormat, setDictFormat] = useState<DbModelDictionaryFormat>('markdown');
  const [dictBusy, setDictBusy] = useState(false);

  const [newRelModalOpen, setNewRelModalOpen] = useState(false);
  const [newRelSrc, setNewRelSrc] = useState('');
  const [newRelSrcCol, setNewRelSrcCol] = useState('');
  const [newRelDst, setNewRelDst] = useState('');
  const [newRelDstCol, setNewRelDstCol] = useState('');
  const [newRelCard, setNewRelCard] = useState<DbErCardinality>('1:N');

  const flowInstanceRef = useRef<ReactFlowInstance<ErFlowNode, Edge> | null>(null);
  const flowHostRef = useRef<HTMLDivElement | null>(null);
  const lastReverseNonce = useRef(0);
  const onModelsChangedRef = useRef(onModelsChanged);
  onModelsChangedRef.current = onModelsChanged;
  const activeModelIdRef = useRef(activeModel.id);
  activeModelIdRef.current = activeModel.id;

  const refreshModelList = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await api.call('db.model.list', {});
      const list = res?.models ?? [];
      setModels(list);
      onModelsChangedRef.current?.(list);
      return list;
    } catch (cause) {
      setError(faultText(cause));
      return [];
    } finally {
      setLoadingList(false);
    }
  }, [api]);

  const loadModelById = useCallback(async (id: string) => {
    setError('');
    setConflictAlert(undefined);
    try {
      const res = await api.call('db.model.get', { id });
      if (res?.model) {
        setActiveModel(normalizeLoadedModel(res.model));
        setDirty(false);
        setSelectedKind('none');
        setSelectedId(undefined);
        setSelectedTableIds([]);
        setActiveDiagram(ALL_DIAGRAM_KEY);
        setValidationResult(undefined);
        setActiveIssueId(undefined);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }, [api]);

  useEffect(() => {
    void refreshModelList().then((list) => {
      if (initialModelId) {
        void loadModelById(initialModelId);
      } else if (list.length > 0 && !activeModelIdRef.current) {
        void loadModelById(list[0].id);
      }
    });
  }, [initialModelId, loadModelById, refreshModelList]);

  useEffect(() => {
    if (!reverseTarget || reverseTarget.nonce === lastReverseNonce.current) return;
    lastReverseNonce.current = reverseTarget.nonce;
    const conn = relationalConns.find((c) => c.id === reverseTarget.connectionId);
    setRevConnId(reverseTarget.connectionId);
    setRevDb(reverseTarget.database ?? conn?.databaseName ?? '');
    setRevSchema(reverseTarget.schema ?? '');
    setRevTablesText((reverseTarget.tables ?? []).join(', '));
    setRevName(
      reverseTarget.tables && reverseTarget.tables.length === 1
        ? `${reverseTarget.tables[0]} 模型`
        : `${reverseTarget.database || conn?.name || '实库'} ER 模型`,
    );
    setReverseDbModalOpen(true);
  }, [relationalConns, reverseTarget]);

  const diagramViews = useMemo(() => {
    const layers = new Set<string>(customDiagrams);
    for (const node of activeModel.diagram?.nodes ?? []) {
      if (node.layer?.trim()) layers.add(node.layer.trim());
    }
    return [ALL_DIAGRAM_KEY, ...Array.from(layers)];
  }, [activeModel.diagram?.nodes, customDiagrams]);

  const tables = activeModel.schema?.tables ?? [];
  const relations = activeModel.schema?.relations ?? [];
  const diagramNodes = activeModel.diagram?.nodes ?? [];
  const diagramNotes = activeModel.diagram?.notes ?? [];
  const layerNotes = useMemo(() => diagramNotes.filter((n) => n.kind === 'layer'), [diagramNotes]);
  const regularNotes = useMemo(() => diagramNotes.filter((n) => n.kind !== 'layer'), [diagramNotes]);
  const notation = activeModel.diagram?.notation ?? 'crows_foot';
  const isLodActive = forceLod || tables.length > ER_LOD_TABLE_THRESHOLD;

  const visibleTables = useMemo(() => {
    if (activeDiagram === ALL_DIAGRAM_KEY) return tables;
    const layerByTable = new Map(diagramNodes.map((n) => [n.tableId, n.layer ?? '']));
    return tables.filter((t) => layerByTable.get(t.id) === activeDiagram);
  }, [activeDiagram, diagramNodes, tables]);

  const fkColsByTableName = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const rel of relations) {
      const key = rel.sourceTable.toLowerCase();
      const prev = map.get(key) ?? [];
      for (const col of rel.sourceColumns ?? []) {
        if (!prev.includes(col)) prev.push(col);
      }
      map.set(key, prev);
    }
    return map;
  }, [relations]);

  const mutateModel = useCallback((updater: (prev: DbModel) => DbModel) => {
    setActiveModel((prev) => updater(prev));
    setDirty(true);
    setConflictAlert(undefined);
  }, []);

  const patchNoteById = useCallback((noteId: string, patch: Partial<DbErNote>) => {
    mutateModel((prev) => ({
      ...prev,
      diagram: {
        ...prev.diagram,
        notes: (prev.diagram?.notes ?? []).map((n) => (n.id === noteId ? { ...n, ...patch } : n)),
      },
    }));
  }, [mutateModel]);

  const selectedTableIdSet = useMemo(() => new Set(selectedTableIds), [selectedTableIds]);

  const flowNodes = useMemo<ErFlowNode[]>(() => {
    const posMap = resolveDiagramPositions(tables, diagramNodes);
    const layerFlowNodes: ErFlowNode[] = layerNotes.map((note) => ({
      id: note.id,
      type: 'erNote',
      position: { x: note.x, y: note.y },
      selected: selectedKind === 'note' && selectedId === note.id,
      zIndex: 0,
      data: { note, onPatchNote: patchNoteById },
    }));
    const tblNodes: ErFlowNode[] = visibleTables.map((tbl) => {
      const pos = posMap.get(tbl.id)!;
      return {
        id: tbl.id,
        type: 'erTable',
        position: { x: pos.x, y: pos.y },
        selected: selectedTableIdSet.has(tbl.id) || (selectedKind === 'table' && selectedId === tbl.id),
        zIndex: 10,
        data: {
          table: tbl,
          fkColumns: fkColsByTableName.get(tbl.name.toLowerCase()) ?? [],
          modelType: activeModel.modelType,
          notation,
          lodCompact: isLodActive,
          showTypes: activeModel.diagram?.showTypes !== false,
          showComments: Boolean(activeModel.diagram?.showComments),
          color: tbl.color ?? pos.color,
        },
      };
    });
    const noteNodes: ErFlowNode[] = regularNotes.map((note) => ({
      id: note.id,
      type: 'erNote',
      position: { x: note.x, y: note.y },
      selected: selectedKind === 'note' && selectedId === note.id,
      zIndex: 20,
      data: { note, onPatchNote: patchNoteById },
    }));
    return [...layerFlowNodes, ...tblNodes, ...noteNodes];
  }, [
    activeModel.diagram?.showComments,
    activeModel.diagram?.showTypes,
    activeModel.modelType,
    diagramNodes,
    fkColsByTableName,
    isLodActive,
    layerNotes,
    notation,
    patchNoteById,
    regularNotes,
    selectedId,
    selectedKind,
    selectedTableIdSet,
    tables,
    visibleTables,
  ]);

  const flowEdges = useMemo<Edge[]>(() => {
    const visibleByName = new Map(visibleTables.map((t) => [t.name.toLowerCase(), t]));
    const out: Edge[] = [];
    for (const rel of relations) {
      const src = visibleByName.get(rel.sourceTable.toLowerCase());
      const dst = visibleByName.get(rel.targetTable.toLowerCase());
      if (!src || !dst) continue;
      const isSelected = selectedKind === 'relation' && selectedId === rel.id;
      const dashed = notation === 'idef1x' && !rel.identifying;

      const srcCol = rel.sourceColumns?.[0]?.trim();
      const dstCol = rel.targetColumns?.[0]?.trim();
      const srcFkSet = new Set((fkColsByTableName.get(src.name.toLowerCase()) ?? []).map((c) => c.toLowerCase()));
      const dstFkSet = new Set((fkColsByTableName.get(dst.name.toLowerCase()) ?? []).map((c) => c.toLowerCase()));
      const srcVisibleCols = getVisibleTableColumns(src, srcFkSet, activeModel.modelType);
      const dstVisibleCols = getVisibleTableColumns(dst, dstFkSet, activeModel.modelType);
      const srcShowFull = !isLodActive || selectedTableIdSet.has(src.id) || (selectedKind === 'table' && selectedId === src.id);
      const dstShowFull = !isLodActive || selectedTableIdSet.has(dst.id) || (selectedKind === 'table' && selectedId === dst.id);
      const srcMatch = srcShowFull && srcCol ? srcVisibleCols.find((c) => c.name === srcCol || c.name.toLowerCase() === srcCol.toLowerCase()) : undefined;
      const dstMatch = dstShowFull && dstCol ? dstVisibleCols.find((c) => c.name === dstCol || c.name.toLowerCase() === dstCol.toLowerCase()) : undefined;

      out.push({
        id: rel.id,
        source: src.id,
        target: dst.id,
        ...(srcMatch ? { sourceHandle: `col-r-${srcMatch.name}` } : {}),
        ...(dstMatch ? { targetHandle: `col-l-${dstMatch.name}` } : {}),
        zIndex: 5,
        label: activeModel.diagram?.showCardinality !== false
          ? formatCardinalityForNotation(rel.cardinality, notation, rel.identifying)
          : undefined,
        selected: isSelected,
        type: 'smoothstep',
        markerEnd: { type: MarkerType.ArrowClosed },
        style: {
          strokeWidth: isSelected ? 2.5 : 1.6,
          ...(dashed ? { strokeDasharray: '6 4' } : {}),
        },
      });
    }
    return out;
  }, [
    activeModel.diagram?.showCardinality,
    activeModel.modelType,
    fkColsByTableName,
    isLodActive,
    notation,
    relations,
    selectedId,
    selectedKind,
    selectedTableIdSet,
    visibleTables,
  ]);

  const handleNodesChange: OnNodesChange<ErFlowNode> = useCallback((changes) => {
    const selectChanges = changes.getByType('select');
    if (selectChanges.length > 0) {
      const tableIdSet = new Set(tables.map((t) => t.id));
      setSelectedTableIds((prev) => {
        const next = new Set(prev);
        let changed = false;
        for (const sc of selectChanges) {
          if (!tableIdSet.has(sc.id)) continue;
          if (sc.selected && !next.has(sc.id)) {
            next.add(sc.id);
            changed = true;
          } else if (!sc.selected && next.has(sc.id)) {
            next.delete(sc.id);
            changed = true;
          }
        }
        return changed ? Array.from(next) : prev;
      });
    }

    const positionChanges = changes.getByType('position').filter((c) => Boolean(c.position));
    if (positionChanges.length === 0) return;
    const posById = new Map<string, { x: number; y: number }>();
    for (const c of positionChanges) {
      if (c.position) posById.set(c.id, c.position);
    }
    mutateModel((prev) => {
      const existingIds = new Set((prev.diagram?.nodes ?? []).map((n) => n.tableId));
      const updatedNodes = (prev.diagram?.nodes ?? []).map((n) => {
        const p = posById.get(n.tableId);
        return p ? { ...n, x: Math.round(p.x), y: Math.round(p.y) } : n;
      });
      for (const tbl of prev.schema?.tables ?? []) {
        if (!existingIds.has(tbl.id)) {
          const p = posById.get(tbl.id);
          if (p) {
            updatedNodes.push({ tableId: tbl.id, x: Math.round(p.x), y: Math.round(p.y), width: DEFAULT_TABLE_WIDTH });
          }
        }
      }
      return {
        ...prev,
        diagram: {
          ...prev.diagram,
          nodes: updatedNodes,
          notes: (prev.diagram?.notes ?? []).map((note) => {
            const p = posById.get(note.id);
            return p ? { ...note, x: Math.round(p.x), y: Math.round(p.y) } : note;
          }),
        },
      };
    });
  }, [mutateModel, tables]);

  const handleSelectionChange = useCallback((params: OnSelectionChangeParams<ErFlowNode, Edge>) => {
    const pickedTables = params.nodes.filter((n) => n.type === 'erTable').map((n) => n.id);
    if (pickedTables.length > 0) {
      setSelectedTableIds(pickedTables);
      if (pickedTables.length === 1) {
        setSelectedKind('table');
        setSelectedId(pickedTables[0]);
      }
    }
  }, []);

  const handleConnect = useCallback((connection: Connection) => {
    if (!connection.source || !connection.target || connection.source === connection.target) return;
    const srcTbl = tables.find((t) => t.id === connection.source);
    const dstTbl = tables.find((t) => t.id === connection.target);
    if (!srcTbl || !dstTbl) return;

    const parseColHandle = (handleId?: string | null) => {
      if (!handleId) return undefined;
      if (handleId.startsWith('col-r-') || handleId.startsWith('col-l-')) {
        return handleId.slice(6);
      }
      return undefined;
    };

    const handleSrcCol = parseColHandle(connection.sourceHandle);
    const handleDstCol = parseColHandle(connection.targetHandle);

    const dstPk = (handleDstCol && dstTbl.columns.find((c) => c.name === handleDstCol)?.name)
      ?? dstTbl.columns.find((c) => c.primaryKey)?.name
      ?? dstTbl.columns[0]?.name
      ?? 'id';
    const srcCol = (handleSrcCol && srcTbl.columns.find((c) => c.name === handleSrcCol)?.name)
      ?? srcTbl.columns.find((c) => c.name.toLowerCase() === `${dstTbl.name.toLowerCase()}_id`)?.name
      ?? srcTbl.columns[0]?.name
      ?? `${dstTbl.name}_id`;

    const newRel: DbErRelation = {
      id: makeId('rel'),
      name: `fk_${srcTbl.name}_${dstTbl.name}`,
      sourceTable: srcTbl.name,
      sourceColumns: [srcCol],
      targetTable: dstTbl.name,
      targetColumns: [dstPk],
      cardinality: '1:N',
      identifying: false,
      onUpdate: 'CASCADE',
      onDelete: 'RESTRICT',
    };
    mutateModel((prev) => ({
      ...prev,
      schema: {
        ...prev.schema,
        relations: [...(prev.schema?.relations ?? []), newRel],
      },
    }));
    setSelectedKind('relation');
    setSelectedId(newRel.id);
    setSelectedTableIds([]);
    setNotice(`已创建外键关系 ${srcTbl.name}.${srcCol} → ${dstTbl.name}.${dstPk}`);
  }, [mutateModel, tables]);

  function handleAddEntity() {
    const idx = tables.length + 1;
    const tblId = makeId('tbl');
    const newTable: DbErTable = {
      id: tblId,
      name: `entity_${idx}`,
      logicalName: `实体 ${idx}`,
      columns: [
        { id: makeId('col'), name: 'id', logicalName: '主键ID', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true, autoIncrement: true },
        { id: makeId('col'), name: 'name', logicalName: '名称', type: 'varchar(128)', canonicalType: 'string', nullable: false },
      ],
      indexes: [],
    };
    const layoutNode: DbErNodeLayout = {
      tableId: tblId,
      x: 60 + (idx % 4) * 280,
      y: 60 + Math.floor(idx / 4) * 210,
      width: DEFAULT_TABLE_WIDTH,
      height: 120,
      ...(activeDiagram !== ALL_DIAGRAM_KEY ? { layer: activeDiagram } : {}),
    };
    mutateModel((prev) => ({
      ...prev,
      schema: {
        ...prev.schema,
        tables: [...(prev.schema?.tables ?? []), newTable],
      },
      diagram: {
        ...prev.diagram,
        nodes: [...(prev.diagram?.nodes ?? []), layoutNode],
      },
    }));
    setSelectedKind('table');
    setSelectedId(tblId);
    setSelectedTableIds([tblId]);
  }

  function handleAddNote() {
    const noteId = makeId('note');
    const note: DbErNote = {
      id: noteId,
      text: '领域说明便签',
      x: 100 + diagramNotes.length * 36,
      y: 100 + diagramNotes.length * 36,
      width: DEFAULT_NOTE_WIDTH,
      height: DEFAULT_NOTE_HEIGHT,
      kind: 'note',
      color: '#f59e0b',
    };
    mutateModel((prev) => ({
      ...prev,
      diagram: {
        ...prev.diagram,
        notes: [...(prev.diagram?.notes ?? []), note],
      },
    }));
    setSelectedKind('note');
    setSelectedId(noteId);
    setSelectedTableIds([]);
  }

  function handleAddLayerBox() {
    const layerId = makeId('layer');
    const preset = ER_LAYER_COLOR_PRESETS[layerNotes.length % ER_LAYER_COLOR_PRESETS.length];
    const layer: DbErNote = {
      id: layerId,
      text: `业务域图层 ${layerNotes.length + 1}`,
      x: 32 + layerNotes.length * 40,
      y: 32 + layerNotes.length * 40,
      width: DEFAULT_LAYER_WIDTH,
      height: DEFAULT_LAYER_HEIGHT,
      kind: 'layer',
      color: preset.bg,
      borderColor: preset.border,
      collapsed: false,
    };
    mutateModel((prev) => ({
      ...prev,
      diagram: {
        ...prev.diagram,
        notes: [...(prev.diagram?.notes ?? []), layer],
      },
    }));
    setSelectedKind('note');
    setSelectedId(layerId);
    setSelectedTableIds([]);
    setNotice(`已新建图层分组框「${layer.text}」，双击标题或在右侧属性面板可编辑样式与尺寸。`);
  }

  function handleAlignSelected(mode: ErAlignMode) {
    const minRequired = mode === 'distribute_h' || mode === 'distribute_v' ? 3 : 2;
    if (selectedTableIds.length < minRequired) return;
    const posMap = resolveDiagramPositions(tables, diagramNodes);
    const fullNodes = tables.map((t) => posMap.get(t.id)!);
    const aligned = alignErNodes(fullNodes, selectedTableIds, mode);
    mutateModel((prev) => ({
      ...prev,
      diagram: {
        ...prev.diagram,
        nodes: aligned,
      },
    }));
    const modeLabelMap: Record<ErAlignMode, string> = {
      left: '左对齐',
      center_x: '水平居中对齐',
      right: '右对齐',
      top: '顶对齐',
      center_y: '垂直居中对齐',
      bottom: '底对齐',
      distribute_h: '水平等距分布',
      distribute_v: '垂直等距分布',
    };
    setNotice(`已执行「${modeLabelMap[mode]}」（${selectedTableIds.length} 个实体）。`);
  }

  function handleAutoLayout(dir: 'LR' | 'TB' = layoutDir) {
    const laidOut = autoLayoutErDiagram(tables, relations, diagramNodes, dir);
    mutateModel((prev) => ({
      ...prev,
      diagram: {
        ...prev.diagram,
        nodes: laidOut,
      },
    }));
    setNotice(`已完成 Dagre 自动布局（${dir === 'LR' ? '水平从左到右' : '垂直自上而下'}）。`);
  }

  function handleOpenConvertModal() {
    const nextType: DbModelType = activeModel.modelType === 'conceptual'
      ? 'logical'
      : activeModel.modelType === 'logical'
        ? 'physical'
        : 'logical';
    setConvertTargetType(nextType);
    setConvertTargetEngine(activeModel.targetEngine ?? relationalConns[0]?.engine ?? 'mysql');
    setConvertSplitM2M(true);
    setConvertSaveAsNew(false);
    setConvertNewName(`${activeModel.name}（${DB_MODEL_TYPE_LABELS[nextType]}）`);
    setConvertResult(undefined);
    setError('');
    setConvertModalOpen(true);
  }

  async function handleConvertModel(e: React.FormEvent) {
    e.preventDefault();
    if (convertBusy) return;
    setConvertBusy(true);
    setError('');
    try {
      const res = await api.call('db.model.convert', {
        ...(activeModel.id ? { modelId: activeModel.id } : {}),
        model: sanitizeModelDraft(activeModel),
        targetModelType: convertTargetType,
        targetEngine: convertTargetEngine,
        splitManyToMany: convertSplitM2M,
        saveAsNew: convertSaveAsNew,
        ...(convertSaveAsNew && convertNewName.trim() ? { newName: convertNewName.trim() } : {}),
      });
      setConvertResult(res);
      const nextModel = hydrateConvertedModel(res, activeModel);
      setActiveModel(nextModel);
      setDirty(!res.savedModel);
      setSelectedKind('none');
      setSelectedId(undefined);
      setSelectedTableIds([]);
      setActiveDiagram(ALL_DIAGRAM_KEY);
      setValidationResult(undefined);
      setActiveIssueId(undefined);

      const summaryItem = modelToSummary(nextModel);
      if (res.savedModel) {
        const list = await refreshModelList();
        if (!list.some((m) => m.id === summaryItem.id)) {
          const merged = [summaryItem, ...list];
          setModels(merged);
          onModelsChangedRef.current?.(merged);
        }
      } else if (nextModel.id) {
        setModels((prev) => {
          const exists = prev.some((m) => m.id === nextModel.id);
          const next = exists
            ? prev.map((m) => (m.id === nextModel.id ? summaryItem : m))
            : [summaryItem, ...prev];
          onModelsChangedRef.current?.(next);
          return next;
        });
      }

      const junctionCount = res.createdJunctionTables?.length ?? 0;
      const junctionText = junctionCount > 0 ? `，拆分生成 ${junctionCount} 张中间表（${res.createdJunctionTables.join('、')}）` : '';
      setNotice(`层级转换完成：已转换为「${DB_MODEL_TYPE_LABELS[nextModel.modelType]}」，完成 ${res.typeMappings ?? 0} 处类型映射${junctionText}。`);
      onLog?.('success', 'ER 层级转换', `转换「${nextModel.name}」为 ${DB_MODEL_TYPE_LABELS[nextModel.modelType]}（映射 ${res.typeMappings ?? 0} 处，中间表 ${junctionCount} 张）`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setConvertBusy(false);
    }
  }

  async function handleValidateModel() {
    if (validatorBusy) return;
    setValidatorBusy(true);
    setError('');
    try {
      const res = await api.call('db.model.validate', {
        ...(activeModel.id ? { modelId: activeModel.id } : {}),
        model: sanitizeModelDraft(activeModel),
        ...(activeModel.targetEngine ? { targetEngine: activeModel.targetEngine } : {}),
      });
      setValidationResult(res);
      setValidationSeverityFilter('all');
      setValidatorOpen(true);
      setActiveIssueId(undefined);
      if (res.valid && (res.issues?.length ?? 0) === 0) {
        setNotice('模型校验通过：未发现错误、警告或结构建议。');
      } else {
        setNotice(`模型校验完成：${res.errorCount} 项错误、${res.warningCount} 项警告、${res.infoCount} 项提示。`);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setValidatorBusy(false);
    }
  }

  function focusCanvasPoint(x: number, y: number) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const host = flowHostRef.current;
    if (!host || host.clientWidth <= 0 || host.clientHeight <= 0) return;
    try {
      void flowInstanceRef.current?.setCenter(x, y, { zoom: 1, duration: 260 });
    } catch {
      // Ignore viewport focus errors in headless/JSDOM test environments
    }
  }

  function handleFocusValidationIssue(issue: DbModelValidationIssue) {
    setActiveIssueId(issue.id);
    const posMap = resolveDiagramPositions(tables, diagramNodes);
    const issueTableKey = issue.tableName?.trim().toLowerCase();
    const matchedTable = issueTableKey
      ? (tables.find((t) => t.name.toLowerCase() === issueTableKey)
        ?? tables.find((t) => t.id === issue.tableName))
      : undefined;
    const matchedRelation = issue.relationId
      ? relations.find((r) => r.id === issue.relationId || r.name === issue.relationId)
      : undefined;

    // Prefer relation when it's explicitly a relation-level issue (no columnName or no matching table)
    if (matchedRelation && (!matchedTable || !issue.columnName)) {
      const src = tables.find((t) => t.name.toLowerCase() === matchedRelation.sourceTable.toLowerCase());
      const dst = tables.find((t) => t.name.toLowerCase() === matchedRelation.targetTable.toLowerCase());
      if (activeDiagram !== ALL_DIAGRAM_KEY) {
        setActiveDiagram(ALL_DIAGRAM_KEY);
      }
      setSelectedKind('relation');
      setSelectedId(matchedRelation.id);
      setSelectedTableIds([]);
      if (src && dst) {
        const sp = posMap.get(src.id);
        const dp = posMap.get(dst.id);
        if (sp && dp) {
          focusCanvasPoint((sp.x + dp.x) / 2 + DEFAULT_TABLE_WIDTH / 2, (sp.y + dp.y) / 2 + 60);
        }
      }
      return;
    }

    if (matchedTable) {
      if (activeDiagram !== ALL_DIAGRAM_KEY && !visibleTables.some((t) => t.id === matchedTable.id)) {
        setActiveDiagram(ALL_DIAGRAM_KEY);
      }
      setSelectedKind('table');
      setSelectedId(matchedTable.id);
      setSelectedTableIds([matchedTable.id]);
      const p = posMap.get(matchedTable.id);
      if (p) {
        focusCanvasPoint(p.x + (p.width ?? DEFAULT_TABLE_WIDTH) / 2, p.y + estimateTableHeight(matchedTable, isLodActive) / 2);
      }
      return;
    }

    if (matchedRelation) {
      if (activeDiagram !== ALL_DIAGRAM_KEY) setActiveDiagram(ALL_DIAGRAM_KEY);
      setSelectedKind('relation');
      setSelectedId(matchedRelation.id);
      setSelectedTableIds([]);
    }
  }

  async function handleSaveModel(forceOverwrite = false) {
    if (saving) return;
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const draft = sanitizeModelDraft(activeModel);
      let expectedVersionRev: number | undefined = activeModel.id ? activeModel.versionRev : undefined;
      if (forceOverwrite && activeModel.id) {
        const latest = await api.call('db.model.get', { id: activeModel.id });
        expectedVersionRev = latest.model.versionRev;
      }
      const res = await api.call('db.model.save', {
        model: draft,
        ...(expectedVersionRev !== undefined ? { expectedVersionRev } : {}),
      });
      setActiveModel(res.model);
      setDirty(false);
      setConflictAlert(undefined);
      setNotice(`已保存 ER 模型「${res.model.name}」（版本 v${res.model.versionRev}）。`);
      onLog?.('success', 'ER 建模', `保存模型「${res.model.name}」v${res.model.versionRev}`);
      await refreshModelList();
    } catch (cause) {
      const code = extractFaultCode(cause);
      if (code === 'DB_MODEL_CONFLICT') {
        setConflictAlert(faultText(cause) || '检测到模型版本冲突（DB_MODEL_CONFLICT）：该模型已被其他操作更新。');
      } else {
        setError(faultText(cause));
      }
    } finally {
      setSaving(false);
    }
  }

  async function handleDeleteModel(id: string, name: string) {
    setError('');
    try {
      await api.call('db.model.delete', { id });
      setNotice(`已删除模型「${name}」。`);
      const nextList = await refreshModelList();
      if (activeModel.id === id) {
        if (nextList.length > 0) await loadModelById(nextList[0].id);
        else {
          setActiveModel(createBlankModel(relationalConns[0]?.engine ?? 'mysql'));
          setDirty(false);
        }
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleReverseEngineerDb(e: React.FormEvent) {
    e.preventDefault();
    if (!revConnId || revBusy) return;
    setRevBusy(true);
    setError('');
    try {
      const tblFilter = revTablesText.split(',').map((s) => s.trim()).filter(Boolean);
      const res = await api.call('db.model.reverseEngineer', {
        connectionId: revConnId,
        ...(revDb.trim() ? { database: revDb.trim() } : {}),
        ...(revSchema.trim() ? { schema: revSchema.trim() } : {}),
        ...(tblFilter.length > 0 ? { tables: tblFilter } : {}),
        ...(revName.trim() ? { name: revName.trim() } : {}),
        modelType: revModelType,
      });
      setActiveModel(normalizeLoadedModel(res.model));
      setDirty(false);
      setReverseDbModalOpen(false);
      setSelectedKind('none');
      setSelectedId(undefined);
      setSelectedTableIds([]);
      setActiveDiagram(ALL_DIAGRAM_KEY);
      setValidationResult(undefined);
      setActiveIssueId(undefined);
      const warnSuffix = res.warnings && res.warnings.length > 0 ? `（告警：${res.warnings.join('；')}）` : '';
      setNotice(`逆向建模完成：识别 ${res.tableCount} 张表、${res.relationCount} 条外键关系${warnSuffix}。`);
      onLog?.('success', 'ER 逆向', `实库逆向生成「${res.model.name}」(${res.tableCount} 表)`);
      await refreshModelList();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setRevBusy(false);
    }
  }

  async function handlePickSqlForReverse() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbModelImport' });
      if (picked) {
        setSqlRevFileToken(picked.token);
        setSqlRevFileName(picked.name);
        if (!sqlRevName.trim() || sqlRevName === 'SQL 逆向模型') {
          setSqlRevName(picked.name.replace(/\.[^.]+$/, ''));
        }
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleReverseFromSql(e: React.FormEvent) {
    e.preventDefault();
    if (sqlRevBusy) return;
    if (!sqlRevFileToken && !sqlRevText.trim()) {
      setError('请选择 .sql 文件或粘贴 CREATE TABLE DDL 脚本。');
      return;
    }
    setSqlRevBusy(true);
    setError('');
    try {
      const res = await api.call('db.model.reverseFromSql', {
        name: sqlRevName.trim() || 'SQL 逆向模型',
        targetEngine: sqlRevEngine,
        modelType: sqlRevType,
        ...(sqlRevFileToken ? { fileToken: sqlRevFileToken } : { sqlText: sqlRevText }),
      });
      setActiveModel(normalizeLoadedModel(res.model));
      setDirty(false);
      setReverseSqlModalOpen(false);
      setSqlRevFileToken('');
      setSqlRevFileName('');
      setSelectedKind('none');
      setSelectedId(undefined);
      setSelectedTableIds([]);
      setActiveDiagram(ALL_DIAGRAM_KEY);
      setValidationResult(undefined);
      setActiveIssueId(undefined);
      setNotice(`已从 SQL 逆向生成模型「${res.model.name}」（${res.tableCount} 张表、${res.relationCount} 条关系）。`);
      await refreshModelList();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSqlRevBusy(false);
    }
  }

  async function handlePreviewForwardDdl(saveToFile = false) {
    setDdlBusy(true);
    setError('');
    try {
      let outputToken: string | undefined;
      let pickedName = '';
      if (saveToFile) {
        const picked = await api.call('dialog.pick', {
          purpose: 'dbSqlSave',
          defaultName: sanitizeDefaultFileName(activeModel.name, '.sql', 'er_ddl'),
        });
        if (!picked) {
          setDdlBusy(false);
          return;
        }
        outputToken = picked.token;
        pickedName = picked.name;
      }
      const draft = sanitizeModelDraft(activeModel);
      const res = await api.call('db.model.forwardDDL', {
        ...(activeModel.id && !dirty ? { modelId: activeModel.id } : { schema: draft.schema }),
        targetEngine: ddlEngine,
        includeDrop: ddlIncludeDrop,
        includeIndexes: ddlIncludeIndexes,
        includeForeignKeys: ddlIncludeFks,
        ...(outputToken ? { outputToken } : {}),
      });
      setDdlPreviewSql(res.sql || (res.statements ?? []).join(';\n'));
      setDdlWarnings(res.warnings ?? []);
      if (saveToFile) {
        setNotice(`已导出正向 DDL 至 ${pickedName}（${res.bytesWritten ?? 0} B）。`);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setDdlBusy(false);
    }
  }

  async function handleRunSyncPlan(e: React.FormEvent) {
    e.preventDefault();
    if (!syncConnId || syncBusy) return;
    setSyncBusy(true);
    setError('');
    setSyncResult(undefined);
    try {
      let modelId = activeModel.id;
      if (!modelId || dirty) {
        const saved = await api.call('db.model.save', {
          model: sanitizeModelDraft(activeModel),
          ...(activeModel.id ? { expectedVersionRev: activeModel.versionRev } : {}),
        });
        setActiveModel(saved.model);
        setDirty(false);
        modelId = saved.model.id;
        await refreshModelList();
      }
      const res = await api.call('db.model.syncPlan', {
        modelId,
        connectionId: syncConnId,
        ...(syncDb.trim() ? { database: syncDb.trim() } : {}),
        ...(syncSchema.trim() ? { schema: syncSchema.trim() } : {}),
        direction: syncDirection,
        options: { includeDrops: syncIncludeDrops },
      });
      setSyncResult(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSyncBusy(false);
    }
  }

  function handleApplyDbToModelUpdate() {
    if (!syncResult?.updatedSchema) return;
    const nextSchema = syncResult.updatedSchema;
    const nextTables = nextSchema.tables ?? [];
    const nextRelations = nextSchema.relations ?? [];
    const nextNodes = autoLayoutErDiagram(nextTables, nextRelations, diagramNodes, layoutDir);
    mutateModel((prev) => ({
      ...prev,
      schema: {
        ...nextSchema,
        tables: nextTables,
        relations: nextRelations,
      },
      diagram: {
        ...prev.diagram,
        nodes: nextNodes,
      },
    }));
    setSyncModalOpen(false);
    setNotice(`已按实库结构更新模型（当前共 ${nextTables.length} 张表），请点击「保存」持久化。`);
  }

  function handleJumpToSchemaSync() {
    if (!syncResult || syncResult.direction !== 'model_to_db' || !onOpenModelSchemaSync) return;
    onOpenModelSchemaSync({
      targetConnectionId: syncConnId,
      targetDatabase: syncDb.trim() || undefined,
      targetSchema: syncSchema.trim() || undefined,
      modelName: activeModel.name,
      planResult: {
        planId: syncResult.planId,
        items: syncResult.items ?? [],
        topoOrder: syncResult.topoOrder ?? [],
        warnings: syncResult.warnings ?? [],
        elapsedMs: 0,
      },
    });
    setSyncModalOpen(false);
  }

  async function handleExportDiagram(format: 'svg' | 'png' | 'pdf') {
    setError('');
    try {
      const theme: 'dark' | 'light' = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      const picked = await api.call('dialog.pick', {
        purpose: 'dbDiagramExport',
        defaultName: sanitizeDefaultFileName(activeModel.name, `.${format}`, 'er-diagram'),
      });
      if (!picked) return;
      if (format === 'svg') {
        const svg = buildErSvgMarkup(activeModel, theme);
        const res = await api.call('dialog.exportBinary', { token: picked.token, format: 'svg', data: svg });
        setNotice(`已导出 SVG 图件至 ${picked.name}（${res.bytesWritten} B）。`);
      } else if (format === 'png') {
        const pngDataUrl = renderErCanvasPngDataUrl(activeModel, theme);
        const res = await api.call('dialog.exportBinary', { token: picked.token, format: 'png', data: pngDataUrl });
        setNotice(`已导出 PNG 图件至 ${picked.name}（${res.bytesWritten} B）。`);
      } else {
        const svg = buildErSvgMarkup(activeModel, 'light');
        const html = buildErPrintPdfHtml(activeModel, svg);
        const res = await api.call('dialog.printPdf', {
          token: picked.token,
          title: activeModel.name || 'ER 模型图',
          html,
          landscape: true,
          pageSize: 'A4',
        });
        setNotice(`已导出 PDF 文档至 ${picked.name}（${res.bytesWritten} B）。`);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleExportDictionary() {
    if (dictBusy) return;
    setDictBusy(true);
    setError('');
    try {
      const ext = dictFormat === 'markdown' ? '.md' : dictFormat === 'html' ? '.html' : '.xlsx';
      const picked = await api.call('dialog.pick', {
        purpose: 'dbModelExport',
        defaultName: sanitizeDefaultFileName(activeModel.name, ext, 'data-dictionary'),
      });
      if (!picked) {
        setDictBusy(false);
        return;
      }
      const draft = sanitizeModelDraft(activeModel);
      const res = await api.call('db.model.exportDictionary', {
        ...(activeModel.id && !dirty ? { modelId: activeModel.id } : { schema: draft.schema }),
        title: activeModel.name || '数据字典',
        format: dictFormat,
        outputToken: picked.token,
      });
      setDictModalOpen(false);
      setNotice(`已导出数据字典至 ${picked.name}（共 ${res.tableCount} 张表，${res.bytesWritten} B）。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setDictBusy(false);
    }
  }

  const selectedTable = selectedKind === 'table' ? tables.find((t) => t.id === selectedId) : undefined;
  const selectedRelation = selectedKind === 'relation' ? relations.find((r) => r.id === selectedId) : undefined;
  const selectedNote = selectedKind === 'note' ? diagramNotes.find((n) => n.id === selectedId) : undefined;

  function updateSelectedTable(updater: (t: DbErTable) => DbErTable) {
    if (!selectedTable) return;
    const oldName = selectedTable.name;
    mutateModel((prev) => {
      const nextTables = (prev.schema?.tables ?? []).map((t) => (t.id === selectedTable.id ? updater(t) : t));
      const updated = nextTables.find((t) => t.id === selectedTable.id);
      const renamed = updated && updated.name !== oldName;
      const nextRelations = renamed
        ? (prev.schema?.relations ?? []).map((r) => ({
            ...r,
            sourceTable: r.sourceTable === oldName ? updated.name : r.sourceTable,
            targetTable: r.targetTable === oldName ? updated.name : r.targetTable,
          }))
        : (prev.schema?.relations ?? []);
      return { ...prev, schema: { ...prev.schema, tables: nextTables, relations: nextRelations } };
    });
  }

  function deleteTable(tableId: string) {
    const target = tables.find((t) => t.id === tableId);
    if (!target) return;
    mutateModel((prev) => ({
      ...prev,
      schema: {
        ...prev.schema,
        tables: (prev.schema?.tables ?? []).filter((t) => t.id !== tableId),
        relations: (prev.schema?.relations ?? []).filter(
          (r) => r.sourceTable !== target.name && r.targetTable !== target.name,
        ),
      },
      diagram: {
        ...prev.diagram,
        nodes: (prev.diagram?.nodes ?? []).filter((n) => n.tableId !== tableId),
      },
    }));
    setSelectedTableIds((prev) => prev.filter((id) => id !== tableId));
    if (selectedId === tableId) {
      setSelectedKind('none');
      setSelectedId(undefined);
    }
  }

  function updateSelectedRelation(patch: Partial<DbErRelation>) {
    if (!selectedRelation) return;
    mutateModel((prev) => ({
      ...prev,
      schema: {
        ...prev.schema,
        relations: (prev.schema?.relations ?? []).map((r) => (r.id === selectedRelation.id ? { ...r, ...patch } : r)),
      },
    }));
  }

  function deleteRelation(relId: string) {
    mutateModel((prev) => ({
      ...prev,
      schema: {
        ...prev.schema,
        relations: (prev.schema?.relations ?? []).filter((r) => r.id !== relId),
      },
    }));
    if (selectedId === relId) {
      setSelectedKind('none');
      setSelectedId(undefined);
    }
  }

  function updateSelectedNote(patch: Partial<DbErNote>) {
    if (!selectedNote) return;
    patchNoteById(selectedNote.id, patch);
  }

  function deleteNote(noteId: string) {
    mutateModel((prev) => ({
      ...prev,
      diagram: {
        ...prev.diagram,
        notes: (prev.diagram?.notes ?? []).filter((n) => n.id !== noteId),
      },
    }));
    if (selectedId === noteId) {
      setSelectedKind('none');
      setSelectedId(undefined);
    }
  }

  const filteredEntityList = useMemo(() => {
    const q = entityFilter.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((t) => `${t.name} ${t.logicalName ?? ''} ${t.comment ?? ''}`.toLowerCase().includes(q));
  }, [entityFilter, tables]);

  const filteredValidationIssues = useMemo(() => {
    const list = validationResult?.issues ?? [];
    if (validationSeverityFilter === 'all') return list;
    return list.filter((item) => item.severity === validationSeverityFilter);
  }, [validationResult, validationSeverityFilter]);

  const canAlign = selectedTableIds.length >= 2;
  const canDistribute = selectedTableIds.length >= 3;
  const allVisibleSelected = visibleTables.length >= 2 && visibleTables.every((t) => selectedTableIdSet.has(t.id));

  return (
    <div className="db-p4-pane db-er-pane" aria-label="ER 数据建模工作台">
      {/* Top Toolbar */}
      <div className="db-pane-toolbar db-er-toolbar">
        <div className="db-toolbar-group">
          <input
            aria-label="模型名称"
            className="db-mini-input db-er-name-input"
            value={activeModel.name}
            onChange={(e) => {
              const val = e.currentTarget.value;
              mutateModel((prev) => ({ ...prev, name: val }));
            }}
          />
          <select
            aria-label="模型层次"
            className="db-tb-select"
            value={activeModel.modelType}
            onChange={(e) => {
              const val = e.currentTarget.value as DbModelType;
              mutateModel((prev) => ({ ...prev, modelType: val }));
            }}
          >
            {dbModelTypes.map((mt) => (
              <option key={mt} value={mt}>{DB_MODEL_TYPE_LABELS[mt]}</option>
            ))}
          </select>
          <select
            aria-label="ER 记法"
            className="db-tb-select"
            value={notation}
            onChange={(e) => {
              const val = e.currentTarget.value as DbErNotation;
              mutateModel((prev) => ({
                ...prev,
                diagram: { ...prev.diagram, notation: val },
              }));
            }}
          >
            {dbErNotations.map((nt) => (
              <option key={nt} value={nt}>{DB_ER_NOTATION_LABELS[nt]}</option>
            ))}
          </select>
          <select
            aria-label="目标方言引擎"
            className="db-tb-select"
            value={activeModel.targetEngine ?? 'mysql'}
            onChange={(e) => {
              const val = e.currentTarget.value as DbEngine;
              mutateModel((prev) => ({ ...prev, targetEngine: val }));
            }}
          >
            {DB_ENGINES.filter((eng) => eng.isRelational).map((eng) => (
              <option key={eng.id} value={eng.id}>{eng.label}</option>
            ))}
          </select>
          <button type="button" className="db-tb-btn is-primary" disabled={saving} onClick={() => void handleSaveModel(false)}>
            {saving ? <Spinner /> : <Save size={13} aria-hidden="true" />}
            <span>保存{dirty ? ' *' : ''}</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            title="概念模型、逻辑模型与物理模型一键转换"
            onClick={handleOpenConvertModal}
          >
            <ArrowRightLeft size={13} aria-hidden="true" /><span>层级转换 (C→L→P)</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            title="校验当前 ER 模型的主键、外键、索引与方言兼容性"
            disabled={validatorBusy}
            onClick={() => void handleValidateModel()}
          >
            {validatorBusy ? <Spinner /> : <ShieldCheck size={13} aria-hidden="true" />}
            <span>模型校验</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            title="在画布中新建业务域图层分组框 (Layer Box)"
            onClick={handleAddLayerBox}
          >
            <Layers size={13} aria-hidden="true" /><span>新建图层框</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            title="Dagre 一键自动布局"
            onClick={() => {
              const nextDir = layoutDir === 'LR' ? 'TB' : 'LR';
              setLayoutDir(nextDir);
              handleAutoLayout(layoutDir);
            }}
          >
            <LayoutGrid size={13} aria-hidden="true" /><span>自动布局 ({layoutDir})</span>
          </button>
        </div>

        <div className="db-toolbar-group">
          <button
            type="button"
            className="db-tb-btn"
            disabled={relationalConns.length === 0}
            onClick={() => {
              if (!revConnId && relationalConns[0]) setRevConnId(relationalConns[0].id);
              setReverseDbModalOpen(true);
            }}
          >
            <Database size={13} aria-hidden="true" /><span>从实库逆向</span>
          </button>
          <button type="button" className="db-tb-btn" onClick={() => setReverseSqlModalOpen(true)}>
            <Upload size={13} aria-hidden="true" /><span>从 SQL 逆向</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => {
              setDdlEngine(activeModel.targetEngine ?? 'mysql');
              setDdlPreviewSql('');
              setDdlWarnings([]);
              setForwardDdlModalOpen(true);
            }}
          >
            <FileCode2 size={13} aria-hidden="true" /><span>正向生成 DDL</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            disabled={relationalConns.length === 0}
            onClick={() => {
              if (!syncConnId && relationalConns[0]) {
                setSyncConnId(relationalConns[0].id);
                setSyncDb(relationalConns[0].databaseName ?? '');
              }
              setSyncResult(undefined);
              setSyncModalOpen(true);
            }}
          >
            <GitCompare size={13} aria-hidden="true" /><span>双向同步</span>
          </button>
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" onClick={() => void handleExportDiagram('svg')}>
            <Download size={13} aria-hidden="true" /><span>导出 SVG</span>
          </button>
          <button type="button" className="db-tb-btn" onClick={() => void handleExportDiagram('png')}>
            <Download size={13} aria-hidden="true" /><span>导出 PNG</span>
          </button>
          <button type="button" className="db-tb-btn" onClick={() => void handleExportDiagram('pdf')}>
            <FileDown size={13} aria-hidden="true" /><span>导出 PDF</span>
          </button>
          <button type="button" className="db-tb-btn" onClick={() => setDictModalOpen(true)}>
            <BookOpen size={13} aria-hidden="true" /><span>导出数据字典</span>
          </button>
        </div>
      </div>

      {conflictAlert && (
        <div className="db-p4-banner">
          <Notice tone="warn">
            <div className="db-p4-conflict-row">
              <span><AlertTriangle size={14} aria-hidden="true" /> {conflictAlert}</span>
              <div className="db-toolbar-group">
                {activeModel.id && (
                  <button type="button" className="db-tb-btn" onClick={() => void loadModelById(activeModel.id)}>
                    <RefreshCw size={12} aria-hidden="true" />重新加载最新模型
                  </button>
                )}
                <button type="button" className="db-tb-btn is-danger" onClick={() => void handleSaveModel(true)}>
                  仍以当前画布覆盖保存
                </button>
              </div>
            </div>
          </Notice>
        </div>
      )}
      {error && <div className="db-p4-banner"><Notice tone="error">{error}</Notice></div>}
      {notice && <div className="db-p4-banner"><Notice tone="good">{notice}</Notice></div>}

      {/* Main 3-Column ER Modeler Body */}
      <div className="db-er-body">
        {/* Left Rail: Models + Diagrams + Layer Boxes + Entities */}
        <aside className="db-er-left" aria-label="模型与实体列表">
          <div className="db-er-section">
            <div className="db-er-section-head">
              <strong>已保存模型 ({models.length})</strong>
              <button
                type="button"
                className="db-tb-btn"
                onClick={() => {
                  setActiveModel(createBlankModel(relationalConns[0]?.engine ?? 'mysql', `模型 ${models.length + 1}`));
                  setDirty(true);
                  setSelectedKind('none');
                  setSelectedId(undefined);
                  setSelectedTableIds([]);
                  setActiveDiagram(ALL_DIAGRAM_KEY);
                  setValidationResult(undefined);
                  setActiveIssueId(undefined);
                }}
              >
                <Plus size={12} aria-hidden="true" />新建
              </button>
            </div>
            {loadingList ? (
              <p className="db-muted-pad"><Spinner /> 读取模型中…</p>
            ) : models.length === 0 ? (
              <p className="db-muted-pad">暂无已保存模型，编辑后点击「保存」或从实库/SQL 逆向生成。</p>
            ) : (
              <ul className="db-simple-list">
                {models.map((m) => (
                  <li key={m.id} className="db-simple-row">
                    <button
                      type="button"
                      className={`db-simple-main${activeModel.id === m.id ? ' is-selected' : ''}`}
                      onClick={() => void loadModelById(m.id)}
                    >
                      <LayoutGrid size={13} aria-hidden="true" />
                      <div>
                        <strong>{m.name}</strong>
                        <small>{DB_MODEL_TYPE_LABELS[m.modelType]} · {m.tableCount} 表 · v{m.versionRev}</small>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label={`删除模型 ${m.name}`}
                      onClick={() => void handleDeleteModel(m.id, m.name)}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="db-er-section">
            <div className="db-er-section-head">
              <strong>画布视图 (Diagram)</strong>
              <button type="button" className="db-tb-btn" onClick={() => setAddingDiagram((v) => !v)}>
                <Plus size={12} aria-hidden="true" />画布
              </button>
            </div>
            {addingDiagram && (
              <form
                className="db-p3-kv-row"
                onSubmit={(e) => {
                  e.preventDefault();
                  const name = newDiagramInput.trim();
                  if (!name) return;
                  if (!customDiagrams.includes(name)) setCustomDiagrams((prev) => [...prev, name]);
                  setActiveDiagram(name);
                  setNewDiagramInput('');
                  setAddingDiagram(false);
                }}
              >
                <input
                  aria-label="新画布视图名称"
                  placeholder="如：订单域"
                  value={newDiagramInput}
                  onChange={(e) => setNewDiagramInput(e.currentTarget.value)}
                />
                <button type="submit" className="db-tb-btn is-primary">添加</button>
              </form>
            )}
            <div className="db-er-diagram-pills" role="tablist" aria-label="多画布切换">
              {diagramViews.map((dv) => (
                <button
                  key={dv}
                  type="button"
                  role="tab"
                  aria-selected={activeDiagram === dv}
                  className={`db-p3-chip${activeDiagram === dv ? ' is-selected' : ''}`}
                  onClick={() => setActiveDiagram(dv)}
                >
                  {dv === ALL_DIAGRAM_KEY ? '全部实体' : dv}
                </button>
              ))}
            </div>
          </div>

          {layerNotes.length > 0 && (
            <div className="db-er-section">
              <div className="db-er-section-head">
                <strong>图层分组框 ({layerNotes.length})</strong>
                <button type="button" className="db-tb-btn" onClick={handleAddLayerBox}>
                  <Plus size={12} aria-hidden="true" />图层
                </button>
              </div>
              <ul className="db-simple-list">
                {layerNotes.map((layer) => (
                  <li key={layer.id} className="db-simple-row">
                    <button
                      type="button"
                      className={`db-simple-main${selectedKind === 'note' && selectedId === layer.id ? ' is-selected' : ''}`}
                      onClick={() => {
                        setSelectedKind('note');
                        setSelectedId(layer.id);
                        setSelectedTableIds([]);
                      }}
                    >
                      <Layers size={12} aria-hidden="true" style={{ color: layer.borderColor || 'var(--accent)' }} />
                      <div>
                        <strong>{layer.text || '业务域图层'}</strong>
                        <small>{layer.width ?? DEFAULT_LAYER_WIDTH}×{layer.height ?? DEFAULT_LAYER_HEIGHT}{layer.collapsed ? ' · 已折叠' : ''}</small>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label={`删除图层 ${layer.text || layer.id}`}
                      onClick={() => deleteNote(layer.id)}
                    >
                      <Trash2 size={11} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="db-er-section db-er-entities-section">
            <div className="db-er-section-head">
              <strong>实体 ({tables.length})</strong>
              <div className="db-toolbar-group">
                <button type="button" className="db-tb-btn" onClick={handleAddEntity}>
                  <Plus size={12} aria-hidden="true" />实体
                </button>
                <button
                  type="button"
                  className="db-tb-btn"
                  disabled={tables.length < 2}
                  onClick={() => {
                    const t0 = tables[0];
                    const t1 = tables[1];
                    setNewRelSrc(t0?.name ?? '');
                    setNewRelSrcCol(t0?.columns[0]?.name ?? 'id');
                    setNewRelDst(t1?.name ?? '');
                    setNewRelDstCol(t1?.columns[0]?.name ?? 'id');
                    setNewRelCard('1:N');
                    setNewRelModalOpen(true);
                  }}
                >
                  <Link2 size={12} aria-hidden="true" />关系
                </button>
                <button type="button" className="db-tb-btn" onClick={handleAddNote}>
                  <StickyNote size={12} aria-hidden="true" />便签
                </button>
              </div>
            </div>
            <input
              aria-label="筛选实体表"
              className="db-mini-input"
              placeholder="筛选实体表…"
              value={entityFilter}
              onChange={(e) => setEntityFilter(e.currentTarget.value)}
            />
            <ul className="db-simple-list db-er-entity-list">
              {filteredEntityList.map((tbl) => {
                const isMultiChecked = selectedTableIdSet.has(tbl.id);
                return (
                  <li key={tbl.id} className="db-simple-row">
                    <input
                      type="checkbox"
                      aria-label={`多选实体 ${tbl.name}`}
                      checked={isMultiChecked}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        setSelectedTableIds((prev) => {
                          if (checked) return prev.includes(tbl.id) ? prev : [...prev, tbl.id];
                          return prev.filter((id) => id !== tbl.id);
                        });
                        if (checked) {
                          setSelectedKind('table');
                          setSelectedId(tbl.id);
                        }
                      }}
                      style={{ flexShrink: 0 }}
                    />
                    <button
                      type="button"
                      className={`db-simple-main${(selectedKind === 'table' && selectedId === tbl.id) || isMultiChecked ? ' is-selected' : ''}`}
                      onClick={(e) => {
                        if (e.shiftKey || e.ctrlKey || e.metaKey) {
                          setSelectedTableIds((prev) => (prev.includes(tbl.id) ? prev.filter((id) => id !== tbl.id) : [...prev, tbl.id]));
                          setSelectedKind('table');
                          setSelectedId(tbl.id);
                        } else {
                          setSelectedKind('table');
                          setSelectedId(tbl.id);
                          setSelectedTableIds([tbl.id]);
                        }
                      }}
                    >
                      <Table2 size={12} aria-hidden="true" style={tbl.color ? { color: tbl.color } : undefined} />
                      <div>
                        <strong>{tbl.name}</strong>
                        <small>{tbl.columns.length} 列{tbl.logicalName ? ` · ${tbl.logicalName}` : ''}</small>
                      </div>
                    </button>
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label={`删除实体 ${tbl.name}`}
                      onClick={() => deleteTable(tbl.id)}
                    >
                      <Trash2 size={11} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>

        {/* Central React Flow Canvas + Alignment Bar + Validator Diagnostic Panel */}
        <div className="db-er-canvas-wrap">
          <div className="db-er-canvas-status">
            <span>
              实体：{visibleTables.length}/{tables.length} · 关系：{relations.length} · 图层：{layerNotes.length} · 便签：{regularNotes.length} · 版本 v{activeModel.versionRev}
            </span>
            <div className="db-toolbar-group">
              {tables.length > ER_LOD_TABLE_THRESHOLD && (
                <Badge tone="info">自动远景 LOD 简化渲染 (&gt;{ER_LOD_TABLE_THRESHOLD} 表)</Badge>
              )}
              <label className="db-inline-mini-check">
                <input type="checkbox" checked={isLodActive} disabled={tables.length > ER_LOD_TABLE_THRESHOLD} onChange={(e) => setForceLod(e.currentTarget.checked)} />
                <span>简洁卡片 (LOD)</span>
              </label>
            </div>
          </div>

          {/* Multi-select Alignment & Distribution Toolbar */}
          <div
            className="db-er-align-bar"
            role="toolbar"
            aria-label="实体对齐与等距分布工具条"
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 6,
              padding: '4px 10px',
              borderBottom: '1px solid var(--divider)',
              background: 'var(--chrome)',
              fontSize: '0.73rem',
              flexShrink: 0,
            }}
          >
            <div className="db-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
              <span style={{ color: 'var(--muted)' }}>对齐与分布：</span>
              <button type="button" className="db-tb-btn" disabled={!canAlign} title="左对齐（需选中 ≥2 个实体）" aria-label="左对齐" onClick={() => handleAlignSelected('left')}>
                <AlignLeft size={13} aria-hidden="true" /><span>左对齐</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!canAlign} title="水平居中对齐（需选中 ≥2 个实体）" aria-label="水平居中对齐" onClick={() => handleAlignSelected('center_x')}>
                <AlignCenterHorizontal size={13} aria-hidden="true" /><span>水平居中</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!canAlign} title="右对齐（需选中 ≥2 个实体）" aria-label="右对齐" onClick={() => handleAlignSelected('right')}>
                <AlignRight size={13} aria-hidden="true" /><span>右对齐</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!canAlign} title="顶对齐（需选中 ≥2 个实体）" aria-label="顶对齐" onClick={() => handleAlignSelected('top')}>
                <AlignStartVertical size={13} aria-hidden="true" /><span>顶对齐</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!canAlign} title="垂直居中对齐（需选中 ≥2 个实体）" aria-label="垂直居中对齐" onClick={() => handleAlignSelected('center_y')}>
                <AlignCenterVertical size={13} aria-hidden="true" /><span>垂直居中</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!canAlign} title="底对齐（需选中 ≥2 个实体）" aria-label="底对齐" onClick={() => handleAlignSelected('bottom')}>
                <AlignEndVertical size={13} aria-hidden="true" /><span>底对齐</span>
              </button>
              <span className="db-tb-sep" />
              <button type="button" className="db-tb-btn" disabled={!canDistribute} title="水平等距分布（需选中 ≥3 个实体）" aria-label="水平等距分布" onClick={() => handleAlignSelected('distribute_h')}>
                <AlignHorizontalDistributeCenter size={13} aria-hidden="true" /><span>水平分布</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!canDistribute} title="垂直等距分布（需选中 ≥3 个实体）" aria-label="垂直等距分布" onClick={() => handleAlignSelected('distribute_v')}>
                <AlignVerticalDistributeCenter size={13} aria-hidden="true" /><span>垂直分布</span>
              </button>
            </div>
            <div className="db-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              {selectedTableIds.length >= 2 ? (
                <Badge tone="info">已选 {selectedTableIds.length} 个实体</Badge>
              ) : (
                <span style={{ color: 'var(--muted)' }}>勾选左侧复选框或按住 Shift 多选实体</span>
              )}
              {visibleTables.length >= 2 && (
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => {
                    if (allVisibleSelected) {
                      setSelectedTableIds([]);
                    } else {
                      setSelectedTableIds(visibleTables.map((t) => t.id));
                      setSelectedKind('table');
                      setSelectedId(visibleTables[0]?.id);
                    }
                  }}
                >
                  {allVisibleSelected ? '取消全选' : '全选实体'}
                </button>
              )}
            </div>
          </div>

          <div className="db-er-flow-host" ref={flowHostRef}>
            <ReactFlow
              nodes={flowNodes}
              edges={flowEdges}
              nodeTypes={ER_NODE_TYPES}
              onInit={(inst) => { flowInstanceRef.current = inst; }}
              onNodesChange={handleNodesChange}
              onSelectionChange={handleSelectionChange}
              onConnect={handleConnect}
              multiSelectionKeyCode={['Shift', 'Control', 'Meta']}
              onNodeClick={(e, node) => {
                if (node.type === 'erNote') {
                  setSelectedKind('note');
                  setSelectedId(node.id);
                  setSelectedTableIds([]);
                } else if (e.shiftKey || e.ctrlKey || e.metaKey) {
                  setSelectedTableIds((prev) => (prev.includes(node.id) ? prev.filter((id) => id !== node.id) : [...prev, node.id]));
                  setSelectedKind('table');
                  setSelectedId(node.id);
                } else {
                  setSelectedKind('table');
                  setSelectedId(node.id);
                  setSelectedTableIds([node.id]);
                }
              }}
              onEdgeClick={(_e, edge) => {
                setSelectedKind('relation');
                setSelectedId(edge.id);
                setSelectedTableIds([]);
              }}
              onPaneClick={() => {
                setSelectedKind('none');
                setSelectedId(undefined);
                setSelectedTableIds([]);
              }}
              fitView
              proOptions={{ hideAttribution: true }}
            >
              <Background gap={18} size={1} />
              <Controls />
              <MiniMap pannable zoomable />
            </ReactFlow>
          </div>

          {/* Model Validator Diagnostic Panel */}
          {validatorOpen && validationResult && (
            <section
              className="db-er-validator-panel"
              aria-label="模型校验诊断面板"
              style={{
                flexShrink: 0,
                maxHeight: 220,
                display: 'flex',
                flexDirection: 'column',
                borderTop: '1px solid var(--divider)',
                background: 'var(--chrome)',
                padding: '8px 10px',
                gap: 6,
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 8,
                }}
              >
                <div className="db-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                  <strong style={{ fontSize: '0.78rem', display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                    <ShieldCheck size={14} aria-hidden="true" />模型校验诊断
                  </strong>
                  <Badge tone="error">错误 {validationResult.errorCount}</Badge>
                  <Badge tone="warn">警告 {validationResult.warningCount}</Badge>
                  <Badge tone="info">提示 {validationResult.infoCount}</Badge>
                  {validationResult.valid && (validationResult.issues?.length ?? 0) === 0 && (
                    <Badge tone="good">校验通过</Badge>
                  )}
                </div>
                <div className="db-toolbar-group" style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  {(['all', 'error', 'warning', 'info'] as const).map((sev) => (
                    <button
                      key={sev}
                      type="button"
                      className={`db-p3-chip${validationSeverityFilter === sev ? ' is-selected' : ''}`}
                      onClick={() => setValidationSeverityFilter(sev)}
                    >
                      {sev === 'all' ? '全部' : ER_VALIDATION_SEVERITY_LABELS[sev]}
                    </button>
                  ))}
                  <button type="button" className="db-tb-btn" disabled={validatorBusy} onClick={() => void handleValidateModel()}>
                    <RefreshCw size={12} aria-hidden="true" />重新校验
                  </button>
                  <button type="button" className="db-icon-btn" aria-label="关闭校验面板" onClick={() => setValidatorOpen(false)}>
                    <X size={13} aria-hidden="true" />
                  </button>
                </div>
              </div>

              {filteredValidationIssues.length === 0 ? (
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: 'var(--good)', fontSize: '0.76rem', padding: '6px 4px' }}>
                  <CheckCircle2 size={14} aria-hidden="true" />
                  <span>{(validationResult.issues?.length ?? 0) === 0 ? '当前 ER 模型校验通过，未发现结构、主键、外键或方言兼容问题。' : '当前筛选级别下无校验问题。'}</span>
                </div>
              ) : (
                <ul
                  className="db-simple-list"
                  style={{ overflowY: 'auto', margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 4 }}
                >
                  {filteredValidationIssues.map((issue) => {
                    const tone = issue.severity === 'error' ? 'error' : issue.severity === 'warning' ? 'warn' : 'info';
                    const targetLabel = issue.tableName
                      ? (issue.columnName ? `${issue.tableName}.${issue.columnName}` : issue.tableName)
                      : (issue.relationId ?? '');
                    return (
                      <li key={issue.id}>
                        <button
                          type="button"
                          className={`db-simple-main${activeIssueId === issue.id ? ' is-selected' : ''}`}
                          onClick={() => handleFocusValidationIssue(issue)}
                          style={{
                            width: '100%',
                            textAlign: 'left',
                            display: 'flex',
                            alignItems: 'flex-start',
                            gap: 8,
                            padding: '6px 8px',
                            borderRadius: 6,
                            border: '1px solid var(--divider)',
                            background: activeIssueId === issue.id ? 'var(--surface-raised)' : 'var(--field)',
                          }}
                        >
                          <Badge tone={tone}>{ER_VALIDATION_SEVERITY_LABELS[issue.severity]}</Badge>
                          <div style={{ display: 'grid', gap: 2, flex: 1, minWidth: 0 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
                              <code style={{ fontSize: '0.72rem', fontWeight: 700 }}>{issue.code}</code>
                              {targetLabel && <small style={{ color: 'var(--accent)', fontFamily: 'var(--mono)' }}>{targetLabel}</small>}
                              <span style={{ fontSize: '0.76rem' }}>{issue.message}</span>
                            </div>
                            {issue.suggestion && (
                              <small style={{ color: 'var(--muted)', fontSize: '0.71rem' }}>建议：{issue.suggestion}</small>
                            )}
                          </div>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          )}
        </div>

        {/* Right Property Inspector */}
        <aside className="db-er-inspector" aria-label="ER 属性检查器">
          {selectedTable ? (
            <div className="db-er-insp-scroll">
              <div className="db-er-section-head">
                <strong>表属性 · {selectedTable.name}</strong>
                <button type="button" className="db-tb-btn is-danger" onClick={() => deleteTable(selectedTable.id)}>
                  <Trash2 size={12} aria-hidden="true" />删表
                </button>
              </div>
              <div className="db-er-prop-grid">
                <label className="db-field">
                  <span>物理表名</span>
                  <input
                    aria-label="物理表名"
                    value={selectedTable.name}
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      updateSelectedTable((t) => ({ ...t, name: val }));
                    }}
                  />
                </label>
                <label className="db-field">
                  <span>逻辑名称</span>
                  <input
                    aria-label="表逻辑名称"
                    value={selectedTable.logicalName ?? ''}
                    placeholder="中文业务实体名"
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      updateSelectedTable((t) => ({ ...t, logicalName: val }));
                    }}
                  />
                </label>
                <label className="db-field">
                  <span>实体形状</span>
                  <select
                    aria-label="实体形状"
                    value={selectedTable.shape ?? 'table'}
                    onChange={(e) => {
                      const val = e.currentTarget.value as DbErTableShape;
                      updateSelectedTable((t) => ({ ...t, shape: val }));
                    }}
                  >
                    {dbErTableShapes.map((sh) => (
                      <option key={sh} value={sh}>{ER_TABLE_SHAPE_LABELS[sh]}</option>
                    ))}
                  </select>
                </label>
                <div className="db-field">
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <Palette size={12} aria-hidden="true" />实体配色
                  </span>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 5, flexWrap: 'wrap' }}>
                    {ER_TABLE_COLOR_PRESETS.map((preset) => {
                      const isActive = (selectedTable.color ?? '') === preset.value;
                      return (
                        <button
                          key={preset.label}
                          type="button"
                          title={preset.label}
                          aria-label={`实体配色 ${preset.label}`}
                          onClick={() => updateSelectedTable((t) => ({ ...t, color: preset.value || undefined }))}
                          style={{
                            width: 20,
                            height: 20,
                            borderRadius: 4,
                            padding: 0,
                            cursor: 'pointer',
                            background: preset.value || 'var(--surface-raised)',
                            border: isActive ? '2px solid var(--text)' : '1px solid var(--line)',
                          }}
                        />
                      );
                    })}
                    <input
                      type="color"
                      aria-label="实体自定义配色"
                      value={selectedTable.color || '#3b82f6'}
                      onChange={(e) => {
                        const val = e.currentTarget.value;
                        updateSelectedTable((t) => ({ ...t, color: val }));
                      }}
                      style={{ width: 28, height: 22, padding: 0, border: '1px solid var(--line)', borderRadius: 4, cursor: 'pointer' }}
                    />
                    {selectedTable.color && (
                      <button
                        type="button"
                        className="db-tb-btn"
                        onClick={() => updateSelectedTable((t) => ({ ...t, color: undefined }))}
                      >
                        重置
                      </button>
                    )}
                  </div>
                </div>
                <label className="db-field">
                  <span>所属画布 (Layer)</span>
                  <select
                    aria-label="表所属画布"
                    value={diagramNodes.find((n) => n.tableId === selectedTable.id)?.layer ?? ''}
                    onChange={(e) => {
                      const layer = e.currentTarget.value;
                      mutateModel((prev) => {
                        const prevNodes = prev.diagram?.nodes ?? [];
                        const exists = prevNodes.some((n) => n.tableId === selectedTable.id);
                        const nextNodes = exists
                          ? prevNodes.map((n) => (n.tableId === selectedTable.id ? { ...n, layer: layer || undefined } : n))
                          : [...prevNodes, { tableId: selectedTable.id, x: 80, y: 80, width: DEFAULT_TABLE_WIDTH, ...(layer ? { layer } : {}) }];
                        return {
                          ...prev,
                          diagram: {
                            ...prev.diagram,
                            nodes: nextNodes,
                          },
                        };
                      });
                    }}
                  >
                    <option value="">默认（全部可见）</option>
                    {diagramViews.filter((dv) => dv !== ALL_DIAGRAM_KEY).map((dv) => (
                      <option key={dv} value={dv}>{dv}</option>
                    ))}
                  </select>
                </label>
                <label className="db-field">
                  <span>备注</span>
                  <input
                    aria-label="表备注"
                    value={selectedTable.comment ?? ''}
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      updateSelectedTable((t) => ({ ...t, comment: val }));
                    }}
                  />
                </label>
              </div>

              <div className="db-er-subhead">
                <strong>列定义 ({selectedTable.columns.length})</strong>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => updateSelectedTable((t) => ({
                    ...t,
                    columns: [
                      ...t.columns,
                      { id: makeId('col'), name: `col_${t.columns.length + 1}`, type: 'varchar(128)', nullable: true },
                    ],
                  }))}
                >
                  <Plus size={12} aria-hidden="true" />加列
                </button>
              </div>
              <ul className="db-er-edit-list">
                {selectedTable.columns.map((col, ci) => (
                  <li key={col.id ?? `${col.name}-${ci}`} className="db-er-edit-col">
                    <div className="db-p3-kv-row">
                      <input
                        aria-label={`列名 ${ci + 1}`}
                        value={col.name}
                        placeholder="列名"
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          updateSelectedTable((t) => ({
                            ...t,
                            columns: t.columns.map((c, idx) => (idx === ci ? { ...c, name: val } : c)),
                          }));
                        }}
                      />
                      <input
                        aria-label={`列类型 ${ci + 1}`}
                        value={col.type}
                        placeholder="类型"
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          updateSelectedTable((t) => ({
                            ...t,
                            columns: t.columns.map((c, idx) => (idx === ci ? { ...c, type: val } : c)),
                          }));
                        }}
                      />
                      <button
                        type="button"
                        className="db-icon-btn"
                        aria-label={`删除列 ${col.name}`}
                        onClick={() => updateSelectedTable((t) => ({
                          ...t,
                          columns: t.columns.filter((_, idx) => idx !== ci),
                        }))}
                      >
                        <Trash2 size={11} aria-hidden="true" />
                      </button>
                    </div>
                    <div className="db-p3-check-grid">
                      <label className="db-inline-mini-check">
                        <input
                          type="checkbox"
                          checked={Boolean(col.primaryKey)}
                          onChange={(e) => {
                            const pk = e.currentTarget.checked;
                            updateSelectedTable((t) => ({
                              ...t,
                              columns: t.columns.map((c, idx) => (idx === ci ? { ...c, primaryKey: pk, nullable: pk ? false : c.nullable } : c)),
                            }));
                          }}
                        />
                        <KeyRound size={10} aria-hidden="true" />PK
                      </label>
                      <label className="db-inline-mini-check">
                        <input
                          type="checkbox"
                          checked={!col.nullable}
                          onChange={(e) => {
                            const notNull = e.currentTarget.checked;
                            updateSelectedTable((t) => ({
                              ...t,
                              columns: t.columns.map((c, idx) => (idx === ci ? { ...c, nullable: !notNull } : c)),
                            }));
                          }}
                        />
                        非空
                      </label>
                      <label className="db-inline-mini-check">
                        <input
                          type="checkbox"
                          checked={Boolean(col.unique)}
                          onChange={(e) => {
                            const uq = e.currentTarget.checked;
                            updateSelectedTable((t) => ({
                              ...t,
                              columns: t.columns.map((c, idx) => (idx === ci ? { ...c, unique: uq } : c)),
                            }));
                          }}
                        />
                        唯一
                      </label>
                    </div>
                  </li>
                ))}
              </ul>

              <div className="db-er-subhead">
                <strong>索引 ({selectedTable.indexes?.length ?? 0})</strong>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => updateSelectedTable((t) => {
                    const nextIdx: DbIndexDef = {
                      name: `idx_${t.name}_${(t.indexes?.length ?? 0) + 1}`,
                      columns: [t.columns[0]?.name ?? 'id'],
                      unique: false,
                    };
                    return { ...t, indexes: [...(t.indexes ?? []), nextIdx] };
                  })}
                >
                  <Plus size={12} aria-hidden="true" />加索引
                </button>
              </div>
              <ul className="db-er-edit-list">
                {(selectedTable.indexes ?? []).map((idx, ii) => (
                  <li key={`${idx.name}-${ii}`} className="db-er-edit-col">
                    <div className="db-p3-kv-row">
                      <input
                        aria-label={`索引名 ${ii + 1}`}
                        value={idx.name}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          updateSelectedTable((t) => ({
                            ...t,
                            indexes: (t.indexes ?? []).map((x, j) => (j === ii ? { ...x, name: val } : x)),
                          }));
                        }}
                      />
                      <input
                        aria-label={`索引列 ${ii + 1}`}
                        value={idx.columns.join(', ')}
                        placeholder="列1, 列2"
                        onChange={(e) => {
                          const cols = e.currentTarget.value.split(',').map((s) => s.trim()).filter(Boolean);
                          updateSelectedTable((t) => ({
                            ...t,
                            indexes: (t.indexes ?? []).map((x, j) => (j === ii ? { ...x, columns: cols } : x)),
                          }));
                        }}
                      />
                      <button
                        type="button"
                        className="db-icon-btn"
                        aria-label={`删除索引 ${idx.name}`}
                        onClick={() => updateSelectedTable((t) => ({
                          ...t,
                          indexes: (t.indexes ?? []).filter((_, j) => j !== ii),
                        }))}
                      >
                        <Trash2 size={11} aria-hidden="true" />
                      </button>
                    </div>
                    <label className="db-inline-mini-check">
                      <input
                        type="checkbox"
                        checked={idx.unique}
                        onChange={(e) => {
                          const uq = e.currentTarget.checked;
                          updateSelectedTable((t) => ({
                            ...t,
                            indexes: (t.indexes ?? []).map((x, j) => (j === ii ? { ...x, unique: uq } : x)),
                          }));
                        }}
                      />
                      唯一索引 (UNIQUE)
                    </label>
                  </li>
                ))}
              </ul>
            </div>
          ) : selectedRelation ? (
            <div className="db-er-insp-scroll">
              <div className="db-er-section-head">
                <strong>关系属性</strong>
                <button type="button" className="db-tb-btn is-danger" onClick={() => deleteRelation(selectedRelation.id)}>
                  <Trash2 size={12} aria-hidden="true" />删除关系
                </button>
              </div>
              <div className="db-er-prop-grid">
                <label className="db-field">
                  <span>外键名称</span>
                  <input value={selectedRelation.name ?? ''} onChange={(e) => updateSelectedRelation({ name: e.currentTarget.value })} />
                </label>
                <label className="db-field">
                  <span>基数 (Cardinality)</span>
                  <select
                    aria-label="关系基数"
                    value={selectedRelation.cardinality}
                    onChange={(e) => updateSelectedRelation({ cardinality: e.currentTarget.value as DbErCardinality })}
                  >
                    {dbErCardinalities.map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </label>
                <label className="db-field">
                  <span>子表（外键列）</span>
                  <input
                    value={`${selectedRelation.sourceTable} (${selectedRelation.sourceColumns.join(', ')})`}
                    readOnly
                  />
                </label>
                <label className="db-field">
                  <span>父表（引用列）</span>
                  <input
                    value={`${selectedRelation.targetTable} (${selectedRelation.targetColumns.join(', ')})`}
                    readOnly
                  />
                </label>
                <label className="db-field">
                  <span>ON DELETE</span>
                  <select value={selectedRelation.onDelete ?? 'RESTRICT'} onChange={(e) => updateSelectedRelation({ onDelete: e.currentTarget.value })}>
                    <option value="NO ACTION">NO ACTION</option>
                    <option value="RESTRICT">RESTRICT</option>
                    <option value="CASCADE">CASCADE</option>
                    <option value="SET NULL">SET NULL</option>
                  </select>
                </label>
                <label className="db-field">
                  <span>ON UPDATE</span>
                  <select value={selectedRelation.onUpdate ?? 'CASCADE'} onChange={(e) => updateSelectedRelation({ onUpdate: e.currentTarget.value })}>
                    <option value="NO ACTION">NO ACTION</option>
                    <option value="RESTRICT">RESTRICT</option>
                    <option value="CASCADE">CASCADE</option>
                    <option value="SET NULL">SET NULL</option>
                  </select>
                </label>
                <label className="db-inline-mini-check">
                  <input
                    type="checkbox"
                    checked={Boolean(selectedRelation.identifying)}
                    onChange={(e) => updateSelectedRelation({ identifying: e.currentTarget.checked })}
                  />
                  标识关系 (Identifying)
                </label>
              </div>
            </div>
          ) : selectedNote ? (
            <div className="db-er-insp-scroll">
              <div className="db-er-section-head">
                <strong>{selectedNote.kind === 'layer' ? '图层框属性' : '便签属性'}</strong>
                <button type="button" className="db-tb-btn is-danger" onClick={() => deleteNote(selectedNote.id)}>
                  <Trash2 size={12} aria-hidden="true" />{selectedNote.kind === 'layer' ? '删除图层框' : '删除便签'}
                </button>
              </div>
              <div className="db-er-prop-grid">
                <label className="db-field">
                  <span>类型</span>
                  <select
                    aria-label="便签类型"
                    value={selectedNote.kind ?? 'note'}
                    onChange={(e) => {
                      const nextKind = e.currentTarget.value as DbErNoteKind;
                      updateSelectedNote({
                        kind: nextKind,
                        ...(nextKind === 'layer' ? {
                          width: selectedNote.width ?? DEFAULT_LAYER_WIDTH,
                          height: selectedNote.height ?? DEFAULT_LAYER_HEIGHT,
                          borderColor: selectedNote.borderColor ?? '#3b82f6',
                          color: selectedNote.color ?? '#eff6ff',
                        } : {}),
                      });
                    }}
                  >
                    {dbErNoteKinds.map((k) => (
                      <option key={k} value={k}>{ER_NOTE_KIND_LABELS[k]}</option>
                    ))}
                  </select>
                </label>
                <label className="db-field">
                  <span>{selectedNote.kind === 'layer' ? '图层标题' : '便签内容'}</span>
                  {selectedNote.kind === 'layer' ? (
                    <input
                      aria-label="图层标题"
                      value={selectedNote.text}
                      placeholder="例如：订单核心域"
                      onChange={(e) => updateSelectedNote({ text: e.currentTarget.value })}
                    />
                  ) : (
                    <textarea
                      aria-label="便签内容"
                      rows={5}
                      value={selectedNote.text}
                      onChange={(e) => updateSelectedNote({ text: e.currentTarget.value })}
                    />
                  )}
                </label>

                {selectedNote.kind === 'layer' && (
                  <>
                    <div className="db-field">
                      <span>预设主题</span>
                      <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                        {ER_LAYER_COLOR_PRESETS.map((preset) => (
                          <button
                            key={preset.label}
                            type="button"
                            title={preset.label}
                            aria-label={`图层配色 ${preset.label}`}
                            onClick={() => updateSelectedNote({ color: preset.bg, borderColor: preset.border })}
                            style={{
                              width: 22,
                              height: 20,
                              borderRadius: 4,
                              padding: 0,
                              cursor: 'pointer',
                              background: preset.bg,
                              border: `2px dashed ${preset.border}`,
                            }}
                          />
                        ))}
                      </div>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                      <label className="db-field">
                        <span>边框颜色</span>
                        <input
                          type="color"
                          aria-label="图层边框色"
                          value={selectedNote.borderColor || '#3b82f6'}
                          onChange={(e) => updateSelectedNote({ borderColor: e.currentTarget.value })}
                          style={{ width: '100%', height: 28, padding: 2 }}
                        />
                      </label>
                      <label className="db-field">
                        <span>背景颜色</span>
                        <input
                          type="color"
                          aria-label="图层背景色"
                          value={selectedNote.color || '#eff6ff'}
                          onChange={(e) => updateSelectedNote({ color: e.currentTarget.value })}
                          style={{ width: '100%', height: 28, padding: 2 }}
                        />
                      </label>
                    </div>
                    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                      <label className="db-field">
                        <span>宽度 (px)</span>
                        <input
                          type="number"
                          aria-label="图层宽度"
                          min={160}
                          max={2400}
                          value={selectedNote.width ?? DEFAULT_LAYER_WIDTH}
                          onChange={(e) => {
                            const val = Number(e.currentTarget.value);
                            if (Number.isFinite(val) && val >= 160) updateSelectedNote({ width: Math.round(val) });
                          }}
                        />
                      </label>
                      <label className="db-field">
                        <span>高度 (px)</span>
                        <input
                          type="number"
                          aria-label="图层高度"
                          min={80}
                          max={1800}
                          value={selectedNote.height ?? DEFAULT_LAYER_HEIGHT}
                          onChange={(e) => {
                            const val = Number(e.currentTarget.value);
                            if (Number.isFinite(val) && val >= 80) updateSelectedNote({ height: Math.round(val) });
                          }}
                        />
                      </label>
                    </div>
                    <label className="db-inline-mini-check">
                      <input
                        type="checkbox"
                        checked={Boolean(selectedNote.collapsed)}
                        onChange={(e) => updateSelectedNote({ collapsed: e.currentTarget.checked })}
                      />
                      折叠图层框
                    </label>
                  </>
                )}
              </div>
            </div>
          ) : (
            <div className="db-er-insp-scroll">
              <div className="db-er-section-head">
                <strong>模型概览</strong>
              </div>
              <div className="db-er-prop-grid">
                <label className="db-field">
                  <span>说明</span>
                  <textarea
                    aria-label="模型说明"
                    rows={3}
                    placeholder="记录业务域说明或版本演进备注…"
                    value={activeModel.description ?? ''}
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      mutateModel((prev) => ({ ...prev, description: val }));
                    }}
                  />
                </label>
                <label className="db-inline-mini-check">
                  <input
                    type="checkbox"
                    checked={activeModel.diagram?.showTypes !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      mutateModel((prev) => ({ ...prev, diagram: { ...prev.diagram, showTypes: checked } }));
                    }}
                  />
                  显示列数据类型
                </label>
                <label className="db-inline-mini-check">
                  <input
                    type="checkbox"
                    checked={Boolean(activeModel.diagram?.showComments)}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      mutateModel((prev) => ({ ...prev, diagram: { ...prev.diagram, showComments: checked } }));
                    }}
                  />
                  显示表备注
                </label>
                <label className="db-inline-mini-check">
                  <input
                    type="checkbox"
                    checked={activeModel.diagram?.showCardinality !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      mutateModel((prev) => ({ ...prev, diagram: { ...prev.diagram, showCardinality: checked } }));
                    }}
                  />
                  显示关系基数标签
                </label>
              </div>
              <p className="db-muted-pad">点击画布中的实体表、关系连线、图层框或便签以编辑详细属性；从任意列左右连接点拖线即可精准建立列对列外键关系。</p>
            </div>
          )}
        </aside>
      </div>

      {/* Modal: C -> L -> P Model Level Conversion */}
      {convertModalOpen && (
        <Modal
          title="模型层级一键转换 (C → L → P)"
          description="在概念模型、逻辑模型与物理模型之间一键转换，自动按目标数据库方言映射数据类型，并可将 N:M 多对多关系拆分为中间关联表。"
          onDismiss={() => setConvertModalOpen(false)}
          busy={convertBusy}
        >
          <div className="rd-dialog-body">
            <form id="db-er-convert-form" className="rd-form" onSubmit={(e) => void handleConvertModel(e)}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: '0.8rem', marginBottom: 4 }}>
                <span>当前层级：</span>
                <Badge tone="info">{DB_MODEL_TYPE_LABELS[activeModel.modelType]}</Badge>
                <span>→</span>
                <Badge tone="good">{DB_MODEL_TYPE_LABELS[convertTargetType]}</Badge>
              </div>
              <div className="rd-fields">
                <label>
                  目标层级
                  <select
                    aria-label="转换目标层级"
                    value={convertTargetType}
                    onChange={(e) => {
                      const nextMt = e.currentTarget.value as DbModelType;
                      setConvertTargetType(nextMt);
                      setConvertNewName(`${activeModel.name}（${DB_MODEL_TYPE_LABELS[nextMt]}）`);
                    }}
                  >
                    {dbModelTypes.map((mt) => (
                      <option key={mt} value={mt}>{DB_MODEL_TYPE_LABELS[mt]}</option>
                    ))}
                  </select>
                </label>
                <label>
                  目标数据库引擎
                  <select
                    aria-label="转换目标引擎"
                    value={convertTargetEngine}
                    onChange={(e) => setConvertTargetEngine(e.currentTarget.value as DbEngine)}
                  >
                    {DB_ENGINES.filter((eng) => eng.isRelational).map((eng) => (
                      <option key={eng.id} value={eng.id}>{eng.label}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label className="rd-check">
                <input
                  type="checkbox"
                  checked={convertSplitM2M}
                  onChange={(e) => setConvertSplitM2M(e.currentTarget.checked)}
                />
                自动拆分 N:M 多对多关系为中间关联表 (Junction Table)
              </label>
              <label className="rd-check">
                <input
                  type="checkbox"
                  checked={convertSaveAsNew}
                  onChange={(e) => setConvertSaveAsNew(e.currentTarget.checked)}
                />
                另存为新模型（保留当前模型不覆盖）
              </label>
              {convertSaveAsNew && (
                <label>
                  新模型名称
                  <input
                    aria-label="另存新模型名称"
                    value={convertNewName}
                    placeholder={`${activeModel.name}（${DB_MODEL_TYPE_LABELS[convertTargetType]}）`}
                    onChange={(e) => setConvertNewName(e.currentTarget.value)}
                  />
                </label>
              )}
            </form>

            {convertResult && (
              <div className="db-p3-card" style={{ marginTop: 10, display: 'grid', gap: 8 }}>
                <div className="db-p3-card-head">
                  <strong>转换摘要</strong>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    <Badge tone="good">类型映射 {convertResult.typeMappings ?? 0} 处</Badge>
                    <Badge tone="info">生成中间表 {convertResult.createdJunctionTables?.length ?? 0} 张</Badge>
                  </div>
                </div>
                {(convertResult.createdJunctionTables?.length ?? 0) > 0 ? (
                  <div style={{ display: 'grid', gap: 4 }}>
                    <small style={{ color: 'var(--muted)' }}>自动生成的 N:M 中间关联表：</small>
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {convertResult.createdJunctionTables.map((jt) => (
                        <Badge key={jt} tone="info">{jt}</Badge>
                      ))}
                    </div>
                  </div>
                ) : (
                  <small style={{ color: 'var(--muted)' }}>本次转换未生成新的中间关联表。</small>
                )}
                {(convertResult.warnings?.length ?? 0) > 0 && (
                  <Notice tone="warn">{convertResult.warnings.join('；')}</Notice>
                )}
                <small style={{ color: 'var(--good)' }}>已将转换后的模型立即载入画布与模型列表。</small>
              </div>
            )}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={convertBusy} onClick={() => setConvertModalOpen(false)}>关闭</button>
            <button type="submit" form="db-er-convert-form" className="rd-button primary" disabled={convertBusy}>
              {convertBusy ? <Spinner /> : <ArrowRightLeft size={14} aria-hidden="true" />}开始转换
            </button>
          </footer>
        </Modal>
      )}

      {/* Modal: Reverse Engineer from Live DB */}
      {reverseDbModalOpen && (
        <Modal
          title="从实库逆向生成 ER 模型"
          description="只读内省目标关系型数据库的表、列、索引与外键约束，自动构建可编辑 ER 图。"
          onDismiss={() => setReverseDbModalOpen(false)}
          busy={revBusy}
        >
          <div className="rd-dialog-body">
            <form id="db-er-reverse-db-form" className="rd-form" onSubmit={(e) => void handleReverseEngineerDb(e)}>
              <label>
                目标数据库连接
                <select aria-label="逆向目标连接" value={revConnId} onChange={(e) => {
                  const cid = e.currentTarget.value;
                  setRevConnId(cid);
                  const c = relationalConns.find((x) => x.id === cid);
                  setRevDb(c?.databaseName ?? '');
                }}>
                  {relationalConns.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                  ))}
                </select>
              </label>
              <div className="rd-fields">
                <label>
                  数据库名（可选）
                  <input aria-label="逆向数据库名" value={revDb} placeholder="默认库" onChange={(e) => setRevDb(e.currentTarget.value)} />
                </label>
                <label>
                  Schema（可选）
                  <input aria-label="逆向 Schema" value={revSchema} placeholder="如 public / dbo" onChange={(e) => setRevSchema(e.currentTarget.value)} />
                </label>
              </div>
              <label>
                限定表名（可选，逗号分隔）
                <input aria-label="限定逆向表名" value={revTablesText} placeholder="留空逆向整库，如：users, orders" onChange={(e) => setRevTablesText(e.currentTarget.value)} />
              </label>
              <div className="rd-fields">
                <label>
                  模型名称
                  <input aria-label="逆向模型名称" value={revName} placeholder="自动按库名生成" onChange={(e) => setRevName(e.currentTarget.value)} />
                </label>
                <label>
                  模型层次
                  <select aria-label="逆向模型层次" value={revModelType} onChange={(e) => setRevModelType(e.currentTarget.value as DbModelType)}>
                    {dbModelTypes.map((mt) => <option key={mt} value={mt}>{DB_MODEL_TYPE_LABELS[mt]}</option>)}
                  </select>
                </label>
              </div>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={revBusy} onClick={() => setReverseDbModalOpen(false)}>取消</button>
            <button type="submit" form="db-er-reverse-db-form" className="rd-button primary" disabled={revBusy || !revConnId}>
              {revBusy ? <Spinner /> : <Database size={14} aria-hidden="true" />}开始逆向建模
            </button>
          </footer>
        </Modal>
      )}

      {/* Modal: Reverse Engineer from SQL */}
      {reverseSqlModalOpen && (
        <Modal
          title="从 SQL 脚本逆向建模"
          description="选择本机 DDL 脚本文件或直接粘贴 CREATE TABLE 语句解析生成 ER 模型。"
          onDismiss={() => setReverseSqlModalOpen(false)}
          busy={sqlRevBusy}
        >
          <div className="rd-dialog-body">
            <form id="db-er-reverse-sql-form" className="rd-form" onSubmit={(e) => void handleReverseFromSql(e)}>
              <div className="rd-fields">
                <label>
                  模型名称
                  <input aria-label="SQL 逆向模型名称" required value={sqlRevName} onChange={(e) => setSqlRevName(e.currentTarget.value)} />
                </label>
                <label>
                  SQL 方言引擎
                  <select aria-label="SQL 方言引擎" value={sqlRevEngine} onChange={(e) => setSqlRevEngine(e.currentTarget.value as DbEngine)}>
                    {DB_ENGINES.filter((eng) => eng.isRelational).map((eng) => (
                      <option key={eng.id} value={eng.id}>{eng.label}</option>
                    ))}
                  </select>
                </label>
              </div>
              <label>
                模型层次
                <select aria-label="SQL 逆向模型层次" value={sqlRevType} onChange={(e) => setSqlRevType(e.currentTarget.value as DbModelType)}>
                  {dbModelTypes.map((mt) => <option key={mt} value={mt}>{DB_MODEL_TYPE_LABELS[mt]}</option>)}
                </select>
              </label>
              <div className="key-picker">
                <button type="button" className="rd-button" disabled={sqlRevBusy} onClick={() => void handlePickSqlForReverse()}>
                  <Upload size={14} aria-hidden="true" />选择本机 .sql 文件
                </button>
                <span>{sqlRevFileName || '未选择文件（可在下方直接粘贴 DDL）'}</span>
              </div>
              <label>
                或直接粘贴 SQL DDL
                <textarea
                  aria-label="粘贴 DDL 脚本"
                  rows={6}
                  className="rd-w-mono"
                  placeholder="CREATE TABLE users (id BIGINT PRIMARY KEY, name VARCHAR(64) NOT NULL);"
                  value={sqlRevText}
                  onChange={(e) => {
                    setSqlRevText(e.currentTarget.value);
                    if (e.currentTarget.value.trim()) {
                      setSqlRevFileToken('');
                      setSqlRevFileName('');
                    }
                  }}
                />
              </label>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={sqlRevBusy} onClick={() => setReverseSqlModalOpen(false)}>取消</button>
            <button type="submit" form="db-er-reverse-sql-form" className="rd-button primary" disabled={sqlRevBusy || (!sqlRevFileToken && !sqlRevText.trim())}>
              {sqlRevBusy ? <Spinner /> : <FileCode2 size={14} aria-hidden="true" />}解析并生成模型
            </button>
          </footer>
        </Modal>
      )}

      {/* Modal: Forward DDL */}
      {forwardDdlModalOpen && (
        <Modal
          title="正向生成 DDL 脚本"
          description="按目标数据库方言和外键依赖拓扑顺序生成建表、索引与外键 DDL。"
          onDismiss={() => setForwardDdlModalOpen(false)}
          className="db-ddl-modal"
          busy={ddlBusy}
        >
          <div className="rd-dialog-body">
            <div className="db-p3-form-grid">
              <label className="db-field">
                <span>目标数据库方言</span>
                <select aria-label="正向 DDL 方言" value={ddlEngine} onChange={(e) => setDdlEngine(e.currentTarget.value as DbEngine)}>
                  {DB_ENGINES.filter((eng) => eng.isRelational).map((eng) => (
                    <option key={eng.id} value={eng.id}>{eng.label}</option>
                  ))}
                </select>
              </label>
              <div className="db-p3-check-grid">
                <label className="db-inline-mini-check">
                  <input type="checkbox" checked={ddlIncludeDrop} onChange={(e) => setDdlIncludeDrop(e.currentTarget.checked)} />
                  包含 DROP TABLE IF EXISTS
                </label>
                <label className="db-inline-mini-check">
                  <input type="checkbox" checked={ddlIncludeIndexes} onChange={(e) => setDdlIncludeIndexes(e.currentTarget.checked)} />
                  包含索引
                </label>
                <label className="db-inline-mini-check">
                  <input type="checkbox" checked={ddlIncludeFks} onChange={(e) => setDdlIncludeFks(e.currentTarget.checked)} />
                  包含外键约束
                </label>
              </div>
            </div>
            <div className="db-toolbar-group">
              <button type="button" className="rd-button primary" disabled={ddlBusy} onClick={() => void handlePreviewForwardDdl(false)}>
                {ddlBusy ? <Spinner /> : <FileCode2 size={14} aria-hidden="true" />}预览正向 DDL
              </button>
              <button type="button" className="rd-button" disabled={ddlBusy} onClick={() => void handlePreviewForwardDdl(true)}>
                <FileDown size={14} aria-hidden="true" />保存到 .sql 文件
              </button>
              {ddlPreviewSql && (
                <button
                  type="button"
                  className="rd-button"
                  onClick={() => void writeClipboardText(api, ddlPreviewSql).then(() => {
                    setDdlCopied(true);
                    window.setTimeout(() => setDdlCopied(false), 1500);
                  })}
                >
                  {ddlCopied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  {ddlCopied ? '已复制' : '复制 DDL'}
                </button>
              )}
            </div>
            {ddlWarnings.length > 0 && <Notice tone="warn">{ddlWarnings.join('；')}</Notice>}
            <pre className="db-ddl-pre" aria-label="正向 DDL 预览">{ddlPreviewSql || '-- 点击「预览正向 DDL」生成完整建表语句'}</pre>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button primary" onClick={() => setForwardDdlModalOpen(false)}>关闭</button>
          </footer>
        </Modal>
      )}

      {/* Modal: Bidirectional Model <-> DB Sync */}
      {syncModalOpen && (
        <Modal
          title="模型与实库双向同步"
          description="对比当前 ER 模型与目标实库结构差异：模型 → 实库可一键跳入结构同步工作台安全执行；实库 → 模型可一键刷新模型画布。"
          onDismiss={() => setSyncModalOpen(false)}
          className="db-ddl-modal"
          busy={syncBusy}
        >
          <div className="rd-dialog-body">
            <form id="db-er-sync-form" className="rd-form" onSubmit={(e) => void handleRunSyncPlan(e)}>
              <div className="rd-fields">
                <label>
                  同步方向
                  <select aria-label="双向同步方向" value={syncDirection} onChange={(e) => { setSyncDirection(e.currentTarget.value as DbModelSyncDirection); setSyncResult(undefined); }}>
                    <option value="model_to_db">模型 → 实库 (推送变更到数据库)</option>
                    <option value="db_to_model">实库 → 模型 (将实库结构回写模型)</option>
                  </select>
                </label>
                <label>
                  目标数据库连接
                  <select aria-label="同步目标连接" value={syncConnId} onChange={(e) => {
                    const cid = e.currentTarget.value;
                    setSyncConnId(cid);
                    setSyncDb(relationalConns.find((x) => x.id === cid)?.databaseName ?? '');
                    setSyncResult(undefined);
                  }}>
                    {relationalConns.map((c) => (
                      <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                    ))}
                  </select>
                </label>
                <label>
                  目标数据库（可选）
                  <input aria-label="同步目标数据库" value={syncDb} onChange={(e) => setSyncDb(e.currentTarget.value)} />
                </label>
                <label>
                  目标 Schema（可选）
                  <input aria-label="同步目标 Schema" value={syncSchema} onChange={(e) => setSyncSchema(e.currentTarget.value)} />
                </label>
              </div>
              <label className="rd-check">
                <input type="checkbox" checked={syncIncludeDrops} onChange={(e) => setSyncIncludeDrops(e.currentTarget.checked)} />
                包含删除多余表/列差异（高危变更默认在结构同步中不勾选）
              </label>
            </form>

            {syncResult && (
              <div className="db-p3-card">
                <div className="db-p3-card-head">
                  <strong>比对结果：共 {(syncResult.items ?? []).length} 项结构差异</strong>
                  <Badge tone="info">{syncResult.direction === 'model_to_db' ? '模型 → 实库' : '实库 → 模型'}</Badge>
                </div>
                {(syncResult.warnings ?? []).length > 0 && <Notice tone="warn">{syncResult.warnings.join('；')}</Notice>}
                {(syncResult.items ?? []).length === 0 ? (
                  <p className="db-muted-pad">当前模型与实库结构一致，无需变更。</p>
                ) : (
                  <ul className="db-simple-list">
                    {syncResult.items.map((item) => (
                      <li key={item.id} className="db-p3-diff-row">
                        <Badge tone={item.destructive ? 'error' : item.changeType === 'create' ? 'good' : 'info'}>
                          {item.changeType.toUpperCase()}
                        </Badge>
                        <strong>{item.objectName}</strong>
                        <small>{item.summary}</small>
                      </li>
                    ))}
                  </ul>
                )}
                {syncResult.direction === 'model_to_db' && (syncResult.items ?? []).length > 0 && onOpenModelSchemaSync && (
                  <button type="button" className="rd-button primary" onClick={handleJumpToSchemaSync}>
                    <GitCompare size={14} aria-hidden="true" />在结构同步 (Schema Diff) 中安全执行
                  </button>
                )}
                {syncResult.direction === 'db_to_model' && syncResult.updatedSchema && (
                  <button type="button" className="rd-button primary" onClick={handleApplyDbToModelUpdate}>
                    <RefreshCw size={14} aria-hidden="true" />一键更新到当前模型 ({syncResult.updatedSchema.tables.length} 表)
                  </button>
                )}
              </div>
            )}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={syncBusy} onClick={() => setSyncModalOpen(false)}>关闭</button>
            <button type="submit" form="db-er-sync-form" className="rd-button primary" disabled={syncBusy || !syncConnId}>
              {syncBusy ? <Spinner /> : <GitCompare size={14} aria-hidden="true" />}生成差异对比计划
            </button>
          </footer>
        </Modal>
      )}

      {/* Modal: Export Data Dictionary */}
      {dictModalOpen && (
        <Modal
          title="导出数据字典文档"
          description="将当前模型的表、字段、类型、约束、索引与外键关系导出为离线文档。"
          onDismiss={() => setDictModalOpen(false)}
          busy={dictBusy}
        >
          <div className="rd-dialog-body">
            <div className="db-p3-radio-stack">
              {dbModelDictionaryFormats.map((fmt) => (
                <label key={fmt} className="rd-check">
                  <input
                    type="radio"
                    name="dict-format"
                    checked={dictFormat === fmt}
                    onChange={() => setDictFormat(fmt)}
                  />
                  <span>
                    {fmt === 'markdown' ? 'Markdown 文档 (.md)' : fmt === 'html' ? '零外链离线 HTML (.html)' : 'Excel 工作簿 (.xlsx)'}
                  </span>
                </label>
              ))}
            </div>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={dictBusy} onClick={() => setDictModalOpen(false)}>取消</button>
            <button type="button" className="rd-button primary" disabled={dictBusy} onClick={() => void handleExportDictionary()}>
              {dictBusy ? <Spinner /> : <FileText size={14} aria-hidden="true" />}选择路径并导出字典
            </button>
          </footer>
        </Modal>
      )}

      {/* Modal: Add Relation Manually */}
      {newRelModalOpen && (
        <Modal title="新建外键关系" onDismiss={() => setNewRelModalOpen(false)}>
          <div className="rd-dialog-body">
            <form
              id="db-er-add-rel-form"
              className="rd-form"
              onSubmit={(e) => {
                e.preventDefault();
                if (!newRelSrc || !newRelDst || !newRelSrcCol.trim() || !newRelDstCol.trim()) return;
                const rel: DbErRelation = {
                  id: makeId('rel'),
                  name: `fk_${newRelSrc}_${newRelDst}`,
                  sourceTable: newRelSrc,
                  sourceColumns: [newRelSrcCol.trim()],
                  targetTable: newRelDst,
                  targetColumns: [newRelDstCol.trim()],
                  cardinality: newRelCard,
                  identifying: false,
                  onUpdate: 'CASCADE',
                  onDelete: 'RESTRICT',
                };
                mutateModel((prev) => ({
                  ...prev,
                  schema: { ...prev.schema, relations: [...(prev.schema?.relations ?? []), rel] },
                }));
                setSelectedKind('relation');
                setSelectedId(rel.id);
                setNewRelModalOpen(false);
              }}
            >
              <div className="rd-fields">
                <label>
                  子表（外键所在表）
                  <select value={newRelSrc} onChange={(e) => setNewRelSrc(e.currentTarget.value)}>
                    {tables.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
                  </select>
                </label>
                <label>
                  子表外键列
                  <input value={newRelSrcCol} onChange={(e) => setNewRelSrcCol(e.currentTarget.value)} required />
                </label>
                <label>
                  父表（引用表）
                  <select value={newRelDst} onChange={(e) => setNewRelDst(e.currentTarget.value)}>
                    {tables.map((t) => <option key={t.id} value={t.name}>{t.name}</option>)}
                  </select>
                </label>
                <label>
                  父表主键列
                  <input value={newRelDstCol} onChange={(e) => setNewRelDstCol(e.currentTarget.value)} required />
                </label>
              </div>
              <label>
                基数
                <select value={newRelCard} onChange={(e) => setNewRelCard(e.currentTarget.value as DbErCardinality)}>
                  {dbErCardinalities.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" onClick={() => setNewRelModalOpen(false)}>取消</button>
            <button type="submit" form="db-er-add-rel-form" className="rd-button primary">添加关系</button>
          </footer>
        </Modal>
      )}
    </div>
  );
}

export default DbModelerPane;
