import { useEffect, useMemo, useState } from 'react';
import type { FocusEvent as ReactFocusEvent } from 'react';
import {
  Binary, Check, ChevronLeft, ChevronRight, Clock, Download, Edit3, Eye,
  GitBranch, Globe, Link2, Lock, Pin, PinOff, Plus, RotateCcw, Search,
  Trash2, Upload, X,
} from 'lucide-react';
import type {
  Bridge,
  DbCellValue,
  DbColumnDef,
  DbDataFilter,
  DbDataFilterGroup,
  DbFilterOperator,
  DbForeignKeyDef,
  DbQueryColumn,
} from '@relaydock/protocol';
import { bytesLabel, faultText } from '../../core';
import { Notice, Spinner } from '../../ui';
import {
  buildSafeImageDataUrl,
  cellToPlainText,
  isLobRef,
  lobPreviewByteLength,
  sanitizeDefaultFileName,
  toHexDump,
} from './utils';

export const DB_FILTER_GROUP_MAX_DEPTH = 8;
export const DB_HEX_UPDATE_MAX_CHARS = 1024 * 1024; // 1 MiB hex chars (512 KiB binary), aligned with main/validation.ts

export const FILTER_OPERATORS: ReadonlyArray<{ value: DbFilterOperator; label: string; needsValue: boolean }> = [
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
  { value: 'between', label: 'BETWEEN', needsValue: true },
];

/* -------------------------------------------------------------------------- */
/*  ENUM / SET & Temporal Type Parsing                                        */
/* -------------------------------------------------------------------------- */

export interface EnumOrSetSpec {
  kind: 'enum' | 'set';
  options: string[];
}

export function parseEnumOrSetOptions(typeStr: string | undefined): EnumOrSetSpec | null {
  if (!typeStr) return null;
  const trimmed = typeStr.trim();
  const headMatch = /^(enum|set)\s*\(([\s\S]+)\)\s*$/i.exec(trimmed);
  if (!headMatch) return null;
  const kind = headMatch[1].toLowerCase() as 'enum' | 'set';
  const inner = headMatch[2];
  const options: string[] = [];
  let idx = 0;
  while (idx < inner.length) {
    while (idx < inner.length && /[\s,]/.test(inner[idx])) idx++;
    if (idx >= inner.length) break;
    const ch = inner[idx];
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      idx++;
      let val = '';
      while (idx < inner.length) {
        if (inner[idx] === '\\' && idx + 1 < inner.length) {
          val += inner[idx + 1];
          idx += 2;
          continue;
        }
        if (inner[idx] === quote) {
          if (inner[idx + 1] === quote) {
            val += quote;
            idx += 2;
            continue;
          }
          idx++;
          break;
        }
        val += inner[idx];
        idx++;
      }
      options.push(val);
    } else {
      let end = idx;
      while (end < inner.length && inner[end] !== ',') end++;
      const token = inner.slice(idx, end).trim();
      if (token) options.push(token);
      idx = end + 1;
    }
  }
  return options.length > 0 ? { kind, options } : null;
}

export type TemporalEditorKind = 'date' | 'time' | 'datetime';

export function detectTemporalKind(col: DbQueryColumn, colDef?: DbColumnDef): TemporalEditorKind | null {
  if (col.canonicalType === 'date') return 'date';
  if (col.canonicalType === 'time') return 'time';
  if (col.canonicalType === 'datetime' || col.canonicalType === 'timestamp') return 'datetime';
  const raw = (colDef?.type ?? col.dbType ?? '').trim().toLowerCase();
  if (/^date\b/.test(raw) && !/^datetime\b/.test(raw)) return 'date';
  if (/^time(?:\(\d+\))?(?:\s+with(?:out)?\s+time\s+zone)?$/.test(raw)) return 'time';
  if (/^(?:datetime|timestamp|smalldatetime|datetime2|datetimeoffset)\b/.test(raw)) return 'datetime';
  return null;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

export function formatCurrentTemporal(kind: TemporalEditorKind, now = new Date()): string {
  const yyyy = now.getFullYear();
  const mm = pad2(now.getMonth() + 1);
  const dd = pad2(now.getDate());
  const hh = pad2(now.getHours());
  const mi = pad2(now.getMinutes());
  const ss = pad2(now.getSeconds());
  if (kind === 'date') return `${yyyy}-${mm}-${dd}`;
  if (kind === 'time') return `${hh}:${mi}:${ss}`;
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}:${ss}`;
}

export function sqlToTemporalInputValue(kind: TemporalEditorKind, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (kind === 'date') {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(trimmed);
    return match ? match[1] : trimmed;
  }
  if (kind === 'time') {
    const match = /^(\d{2}:\d{2}(?::\d{2})?)/.exec(trimmed);
    return match ? match[1] : trimmed;
  }
  const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}(?::\d{2})?)/.exec(trimmed);
  if (match) return `${match[1]}T${match[2]}`;
  return trimmed;
}

export function temporalInputValueToSql(kind: TemporalEditorKind, inputVal: string): string {
  const trimmed = inputVal.trim();
  if (!trimmed) return '';
  if (kind === 'datetime') {
    const normalized = trimmed.replace('T', ' ');
    return /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(normalized) ? `${normalized}:00` : normalized;
  }
  if (kind === 'time') {
    return /^\d{2}:\d{2}$/.test(trimmed) ? `${trimmed}:00` : trimmed;
  }
  return trimmed;
}

/* -------------------------------------------------------------------------- */
/*  Excel TSV Matrix Parser                                                   */
/* -------------------------------------------------------------------------- */

export function parseTsvMatrix(raw: string): string[][] {
  if (!raw) return [];
  const normalized = raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (trimmed === '') return [];

  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (inQuotes) {
      if (ch === '"') {
        if (trimmed[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"' && cell.length === 0) {
      inQuotes = true;
      continue;
    }
    if (ch === '\t') {
      row.push(cell);
      cell = '';
      continue;
    }
    if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  row.push(cell);
  rows.push(row);
  return rows;
}

/* -------------------------------------------------------------------------- */
/*  Nested Filter Group Helpers (aligned with main/validation.ts)             */
/* -------------------------------------------------------------------------- */

export function isFilterGroupNode(item: DbDataFilter | DbDataFilterGroup): item is DbDataFilterGroup {
  return typeof item === 'object' && item !== null && 'conditions' in item && Array.isArray(item.conditions);
}

export function normalizeFilterLeafForRpc(flt: DbDataFilter, includeLogic: boolean): DbDataFilter | null {
  if (!flt.column) return null;
  if (flt.operator === 'is_null' || flt.operator === 'is_not_null') {
    return {
      column: flt.column,
      operator: flt.operator,
      ...(includeLogic && flt.logic ? { logic: flt.logic } : {}),
    };
  }
  if (flt.operator === 'in' || flt.operator === 'not_in') {
    const parts = Array.isArray(flt.values) && flt.values.length > 0
      ? flt.values
      : String(flt.value ?? '')
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter(Boolean);
    if (parts.length === 0) return null;
    return {
      column: flt.column,
      operator: flt.operator,
      values: parts,
      ...(includeLogic && flt.logic ? { logic: flt.logic } : {}),
    };
  }
  if (flt.operator === 'between') {
    const parts = Array.isArray(flt.values) && flt.values.length >= 2
      ? flt.values.slice(0, 2)
      : String(flt.value ?? '')
          .split(/[,，]/)
          .map((item) => item.trim())
          .filter(Boolean)
          .slice(0, 2);
    if (parts.length >= 2) {
      return {
        column: flt.column,
        operator: flt.operator,
        values: parts,
        ...(includeLogic && flt.logic ? { logic: flt.logic } : {}),
      };
    }
    return {
      column: flt.column,
      operator: flt.operator,
      ...(flt.value !== undefined ? { value: flt.value } : {}),
      ...(includeLogic && flt.logic ? { logic: flt.logic } : {}),
    };
  }
  return {
    column: flt.column,
    operator: flt.operator,
    ...(flt.value !== undefined ? { value: flt.value } : {}),
    ...(includeLogic && flt.logic ? { logic: flt.logic } : {}),
  };
}

export function normalizeFiltersForRpc(filters: DbDataFilter[]): DbDataFilter[] {
  const out: DbDataFilter[] = [];
  for (const flt of filters) {
    const normalized = normalizeFilterLeafForRpc(flt, true);
    if (normalized) out.push(normalized);
  }
  return out;
}

export function normalizeFilterGroupForRpc(group: DbDataFilterGroup, depth = 1): DbDataFilterGroup | undefined {
  if (depth > DB_FILTER_GROUP_MAX_DEPTH) return undefined;
  const conditions: Array<DbDataFilter | DbDataFilterGroup> = [];
  for (const item of group.conditions) {
    if (isFilterGroupNode(item)) {
      const sub = normalizeFilterGroupForRpc(item, depth + 1);
      if (sub && sub.conditions.length > 0) conditions.push(sub);
    } else {
      const leaf = normalizeFilterLeafForRpc(item, false);
      if (leaf) conditions.push(leaf);
    }
  }
  if (conditions.length === 0) return undefined;
  return {
    logic: group.logic === 'OR' ? 'OR' : 'AND',
    conditions,
  };
}

export function countFilterGroupConditions(group: DbDataFilterGroup | undefined): number {
  if (!group) return 0;
  let total = 0;
  for (const item of group.conditions) {
    if (isFilterGroupNode(item)) total += countFilterGroupConditions(item);
    else total += 1;
  }
  return total;
}

export function formatFilterGroupSummary(group: DbDataFilterGroup): string {
  const parts: string[] = [];
  for (const item of group.conditions) {
    if (isFilterGroupNode(item)) {
      const inner = formatFilterGroupSummary(item);
      if (inner) parts.push(`(${inner})`);
    } else {
      const opMeta = FILTER_OPERATORS.find((o) => o.value === item.operator);
      const opLabel = opMeta?.label ?? item.operator;
      if (item.operator === 'is_null' || item.operator === 'is_not_null') {
        parts.push(`${item.column} ${opLabel}`);
      } else {
        const valText = item.values?.length
          ? `(${item.values.join(', ')})`
          : String(item.value ?? '');
        parts.push(`${item.column} ${opLabel} ${valText}`);
      }
    }
  }
  return parts.join(` ${group.logic} `);
}

export function flatFiltersToFilterGroup(filters: DbDataFilter[], defaultColumn: string): DbDataFilterGroup {
  if (filters.length === 0) {
    return {
      logic: 'AND',
      conditions: defaultColumn ? [{ column: defaultColumn, operator: 'eq', value: '' }] : [],
    };
  }
  const hasOr = filters.slice(1).some((f) => f.logic === 'OR');
  return {
    logic: hasOr ? 'OR' : 'AND',
    conditions: filters.map((f) => ({
      column: f.column,
      operator: f.operator,
      ...(f.value !== undefined ? { value: f.value } : {}),
      ...(f.values !== undefined ? { values: [...f.values] } : {}),
    })),
  };
}

export function filterGroupToFlatFilters(group: DbDataFilterGroup): DbDataFilter[] {
  const out: DbDataFilter[] = [];
  const visit = (node: DbDataFilterGroup, parentLogic: 'AND' | 'OR') => {
    for (const item of node.conditions) {
      if (isFilterGroupNode(item)) {
        visit(item, item.logic);
      } else {
        out.push({
          ...item,
          logic: out.length === 0 ? 'AND' : parentLogic,
        });
      }
    }
  };
  visit(group, group.logic);
  return out;
}

/* -------------------------------------------------------------------------- */
/*  Hex Utilities & Validation                                                */
/* -------------------------------------------------------------------------- */

export interface HexValidationResult {
  valid: boolean;
  cleaned: string;
  byteCount: number;
  error?: string;
}

export function validateHexInput(raw: string): HexValidationResult {
  const cleaned = raw.replace(/[\s\r\n]+/g, '');
  if (!/^[0-9a-fA-F]*$/.test(cleaned)) {
    return { valid: false, cleaned, byteCount: 0, error: '包含非法字符，仅允许输入 0-9 与 A-F 十六进制字符。' };
  }
  if (cleaned.length % 2 !== 0) {
    return { valid: false, cleaned, byteCount: Math.floor(cleaned.length / 2), error: '十六进制字符长度必须为偶数（每 2 位表示 1 字节）。' };
  }
  if (cleaned.length > DB_HEX_UPDATE_MAX_CHARS) {
    return { valid: false, cleaned, byteCount: cleaned.length / 2, error: '超过 1 MiB 十六进制编辑上限（最大 1,048,576 个十六进制字符）。' };
  }
  return { valid: true, cleaned: cleaned.toUpperCase(), byteCount: cleaned.length / 2 };
}

export function encodeTextToHex(text: string): string {
  return Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase();
}

export function decodeBase64ToHex(b64: string): string {
  try {
    const clean = b64.replace(/\s+/g, '');
    const binary = atob(clean);
    let out = '';
    for (let i = 0; i < binary.length; i++) {
      out += binary.charCodeAt(i).toString(16).padStart(2, '0');
    }
    return out.toUpperCase();
  } catch {
    return '';
  }
}

export function formatHexSpaced(hex: string): string {
  const cleaned = hex.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const pairs = cleaned.match(/.{1,2}/g) ?? [];
  const lines: string[] = [];
  for (let i = 0; i < pairs.length; i += 16) {
    lines.push(pairs.slice(i, i + 16).join(' '));
  }
  return lines.join('\n');
}

export interface HexAsciiRow {
  addr: string;
  hexText: string;
  ascii: string;
}

export function hexToAsciiPreviewRows(rawHex: string, maxRows = 256): HexAsciiRow[] {
  const cleaned = rawHex.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  const rows: HexAsciiRow[] = [];
  const maxChars = maxRows * 32;
  const sliced = cleaned.slice(0, maxChars);
  for (let offset = 0; offset < sliced.length; offset += 32) {
    const chunk = sliced.slice(offset, offset + 32);
    const pairs = chunk.match(/.{1,2}/g) ?? [];
    const addr = (offset / 2).toString(16).padStart(8, '0');
    const ascii = pairs
      .map((pair) => {
        if (pair.length < 2) return '?';
        const code = Number.parseInt(pair, 16);
        return code >= 0x20 && code <= 0x7e ? String.fromCharCode(code) : '.';
      })
      .join('');
    rows.push({ addr, hexText: pairs.join(' '), ascii });
  }
  return rows;
}

/* -------------------------------------------------------------------------- */
/*  WKT & GeoJSON Pure Parser (Zero Network / Zero eval)                      */
/* -------------------------------------------------------------------------- */

export type GeoCoord = [number, number];

export interface ParsedSpatialGeometry {
  sourceFormat: 'WKT' | 'GeoJSON';
  geometryType: string;
  srid?: number;
  points: GeoCoord[];
  lines: GeoCoord[][];
  polygons: GeoCoord[][][];
  bbox: { minX: number; minY: number; maxX: number; maxY: number } | null;
  vertexCount: number;
  featureCount?: number;
}

const MAX_SPATIAL_VERTICES = 50_000;
const MAX_SPATIAL_DEPTH = 16;

interface SpatialAccumulator {
  points: GeoCoord[];
  lines: GeoCoord[][];
  polygons: GeoCoord[][][];
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  vertexCount: number;
}

function createSpatialAccumulator(): SpatialAccumulator {
  return {
    points: [],
    lines: [],
    polygons: [],
    minX: Number.POSITIVE_INFINITY,
    minY: Number.POSITIVE_INFINITY,
    maxX: Number.NEGATIVE_INFINITY,
    maxY: Number.NEGATIVE_INFINITY,
    vertexCount: 0,
  };
}

function recordSpatialCoord(acc: SpatialAccumulator, x: number, y: number): GeoCoord | null {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (acc.vertexCount >= MAX_SPATIAL_VERTICES) return null;
  acc.vertexCount += 1;
  if (x < acc.minX) acc.minX = x;
  if (x > acc.maxX) acc.maxX = x;
  if (y < acc.minY) acc.minY = y;
  if (y > acc.maxY) acc.maxY = y;
  return [x, y];
}

function finalizeSpatialGeometry(
  sourceFormat: 'WKT' | 'GeoJSON',
  geometryType: string,
  acc: SpatialAccumulator,
  srid?: number,
  featureCount?: number,
): ParsedSpatialGeometry {
  const hasBbox = Number.isFinite(acc.minX) && Number.isFinite(acc.minY);
  return {
    sourceFormat,
    geometryType,
    ...(srid !== undefined ? { srid } : {}),
    points: acc.points,
    lines: acc.lines,
    polygons: acc.polygons,
    bbox: hasBbox ? { minX: acc.minX, minY: acc.minY, maxX: acc.maxX, maxY: acc.maxY } : null,
    vertexCount: acc.vertexCount,
    ...(featureCount !== undefined ? { featureCount } : {}),
  };
}

interface WktToken {
  kind: 'word' | 'num' | 'lparen' | 'rparen' | 'comma';
  value: string;
}

function tokenizeWkt(input: string): WktToken[] | null {
  const tokens: WktToken[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '(') {
      tokens.push({ kind: 'lparen', value: '(' });
      i++;
      continue;
    }
    if (ch === ')') {
      tokens.push({ kind: 'rparen', value: ')' });
      i++;
      continue;
    }
    if (ch === ',') {
      tokens.push({ kind: 'comma', value: ',' });
      i++;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      let end = i + 1;
      while (end < input.length && /[A-Za-z0-9_]/.test(input[end])) end++;
      tokens.push({ kind: 'word', value: input.slice(i, end).toUpperCase() });
      i = end;
      continue;
    }
    if (/[+-.\d]/.test(ch)) {
      const rest = input.slice(i);
      const match = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
      if (!match) return null;
      tokens.push({ kind: 'num', value: match[0] });
      i += match[0].length;
      continue;
    }
    return null;
  }
  return tokens;
}

const WKT_TYPES = new Set([
  'POINT',
  'LINESTRING',
  'POLYGON',
  'MULTIPOINT',
  'MULTILINESTRING',
  'MULTIPOLYGON',
  'GEOMETRYCOLLECTION',
]);

function parseWkt(raw: string): ParsedSpatialGeometry | null {
  let text = raw.trim();
  if (!text || text.length > 512 * 1024) return null;
  let srid: number | undefined;
  const sridMatch = /^SRID=(\d+)\s*;\s*/i.exec(text);
  if (sridMatch) {
    srid = Number(sridMatch[1]);
    text = text.slice(sridMatch[0].length).trim();
  }
  const headWordMatch = /^([A-Za-z]+)/.exec(text);
  if (!headWordMatch || !WKT_TYPES.has(headWordMatch[1].toUpperCase())) return null;

  const tokens = tokenizeWkt(text);
  if (!tokens || tokens.length === 0) return null;
  let pos = 0;
  const acc = createSpatialAccumulator();

  const peek = () => tokens[pos];
  const consume = (kind: WktToken['kind']): WktToken | null => {
    const t = tokens[pos];
    if (!t || t.kind !== kind) return null;
    pos++;
    return t;
  };

  const readCoord = (): GeoCoord | null => {
    const xTok = consume('num');
    const yTok = consume('num');
    if (!xTok || !yTok) return null;
    // Skip optional Z / M dimensions
    if (peek()?.kind === 'num') pos++;
    if (peek()?.kind === 'num') pos++;
    return recordSpatialCoord(acc, Number(xTok.value), Number(yTok.value));
  };

  const readCoordSeq = (): GeoCoord[] | null => {
    if (!consume('lparen')) return null;
    const coords: GeoCoord[] = [];
    const first = readCoord();
    if (!first) return null;
    coords.push(first);
    while (peek()?.kind === 'comma') {
      pos++;
      const pt = readCoord();
      if (!pt) return null;
      coords.push(pt);
    }
    if (!consume('rparen')) return null;
    return coords;
  };

  const readPolygonBody = (): GeoCoord[][] | null => {
    if (!consume('lparen')) return null;
    const rings: GeoCoord[][] = [];
    const first = readCoordSeq();
    if (!first) return null;
    rings.push(first);
    while (peek()?.kind === 'comma') {
      pos++;
      const ring = readCoordSeq();
      if (!ring) return null;
      rings.push(ring);
    }
    if (!consume('rparen')) return null;
    return rings;
  };

  const parseGeom = (depth: number): string | null => {
    if (depth > MAX_SPATIAL_DEPTH) return null;
    const typeTok = consume('word');
    if (!typeTok || !WKT_TYPES.has(typeTok.value)) return null;
    const geomType = typeTok.value;

    // Optional Z / M / ZM modifier
    if (peek()?.kind === 'word' && (peek()?.value === 'Z' || peek()?.value === 'M' || peek()?.value === 'ZM')) {
      pos++;
    }
    if (peek()?.kind === 'word' && peek()?.value === 'EMPTY') {
      pos++;
      return geomType;
    }

    if (geomType === 'POINT') {
      if (!consume('lparen')) return null;
      const pt = readCoord();
      if (!pt || !consume('rparen')) return null;
      acc.points.push(pt);
      return geomType;
    }

    if (geomType === 'LINESTRING') {
      const line = readCoordSeq();
      if (!line) return null;
      acc.lines.push(line);
      return geomType;
    }

    if (geomType === 'POLYGON') {
      const poly = readPolygonBody();
      if (!poly) return null;
      acc.polygons.push(poly);
      return geomType;
    }

    if (geomType === 'MULTIPOINT') {
      if (!consume('lparen')) return null;
      const readItem = (): boolean => {
        if (peek()?.kind === 'lparen') {
          pos++;
          const pt = readCoord();
          if (!pt || !consume('rparen')) return false;
          acc.points.push(pt);
          return true;
        }
        const pt = readCoord();
        if (!pt) return false;
        acc.points.push(pt);
        return true;
      };
      if (!readItem()) return null;
      while (peek()?.kind === 'comma') {
        pos++;
        if (!readItem()) return null;
      }
      if (!consume('rparen')) return null;
      return geomType;
    }

    if (geomType === 'MULTILINESTRING') {
      if (!consume('lparen')) return null;
      const first = readCoordSeq();
      if (!first) return null;
      acc.lines.push(first);
      while (peek()?.kind === 'comma') {
        pos++;
        const line = readCoordSeq();
        if (!line) return null;
        acc.lines.push(line);
      }
      if (!consume('rparen')) return null;
      return geomType;
    }

    if (geomType === 'MULTIPOLYGON') {
      if (!consume('lparen')) return null;
      const first = readPolygonBody();
      if (!first) return null;
      acc.polygons.push(first);
      while (peek()?.kind === 'comma') {
        pos++;
        const poly = readPolygonBody();
        if (!poly) return null;
        acc.polygons.push(poly);
      }
      if (!consume('rparen')) return null;
      return geomType;
    }

    if (geomType === 'GEOMETRYCOLLECTION') {
      if (!consume('lparen')) return null;
      if (!parseGeom(depth + 1)) return null;
      while (peek()?.kind === 'comma') {
        pos++;
        if (!parseGeom(depth + 1)) return null;
      }
      if (!consume('rparen')) return null;
      return geomType;
    }

    return null;
  };

  const rootType = parseGeom(1);
  if (!rootType || pos !== tokens.length) return null;
  return finalizeSpatialGeometry('WKT', rootType, acc, srid);
}

function readGeoJsonPosition(value: unknown, acc: SpatialAccumulator): GeoCoord | null {
  if (!Array.isArray(value) || value.length < 2) return null;
  if (typeof value[0] !== 'number' || typeof value[1] !== 'number') return null;
  return recordSpatialCoord(acc, value[0], value[1]);
}

function readGeoJsonLine(value: unknown, acc: SpatialAccumulator): GeoCoord[] | null {
  if (!Array.isArray(value)) return null;
  const out: GeoCoord[] = [];
  for (const item of value) {
    const pt = readGeoJsonPosition(item, acc);
    if (!pt) return null;
    out.push(pt);
  }
  return out;
}

function readGeoJsonPolygon(value: unknown, acc: SpatialAccumulator): GeoCoord[][] | null {
  if (!Array.isArray(value)) return null;
  const rings: GeoCoord[][] = [];
  for (const ringVal of value) {
    const ring = readGeoJsonLine(ringVal, acc);
    if (!ring) return null;
    rings.push(ring);
  }
  return rings;
}

function parseGeoJsonNode(
  node: unknown,
  acc: SpatialAccumulator,
  depth: number,
  counter: { features: number },
): string | null {
  if (depth > MAX_SPATIAL_DEPTH || !node || typeof node !== 'object' || Array.isArray(node)) return null;
  const obj = node as Record<string, unknown>;
  const type = typeof obj.type === 'string' ? obj.type : '';
  switch (type) {
    case 'Point': {
      const pt = readGeoJsonPosition(obj.coordinates, acc);
      if (!pt) return null;
      acc.points.push(pt);
      return type;
    }
    case 'MultiPoint': {
      const pts = readGeoJsonLine(obj.coordinates, acc);
      if (!pts) return null;
      acc.points.push(...pts);
      return type;
    }
    case 'LineString': {
      const line = readGeoJsonLine(obj.coordinates, acc);
      if (!line) return null;
      acc.lines.push(line);
      return type;
    }
    case 'MultiLineString': {
      if (!Array.isArray(obj.coordinates)) return null;
      for (const lineVal of obj.coordinates) {
        const line = readGeoJsonLine(lineVal, acc);
        if (!line) return null;
        acc.lines.push(line);
      }
      return type;
    }
    case 'Polygon': {
      const poly = readGeoJsonPolygon(obj.coordinates, acc);
      if (!poly) return null;
      acc.polygons.push(poly);
      return type;
    }
    case 'MultiPolygon': {
      if (!Array.isArray(obj.coordinates)) return null;
      for (const polyVal of obj.coordinates) {
        const poly = readGeoJsonPolygon(polyVal, acc);
        if (!poly) return null;
        acc.polygons.push(poly);
      }
      return type;
    }
    case 'GeometryCollection': {
      if (!Array.isArray(obj.geometries)) return null;
      for (const child of obj.geometries) {
        if (!parseGeoJsonNode(child, acc, depth + 1, counter)) return null;
      }
      return type;
    }
    case 'Feature': {
      counter.features += 1;
      if (obj.geometry === null) return type;
      if (!parseGeoJsonNode(obj.geometry, acc, depth + 1, counter)) return null;
      return type;
    }
    case 'FeatureCollection': {
      if (!Array.isArray(obj.features)) return null;
      for (const feat of obj.features) {
        if (!parseGeoJsonNode(feat, acc, depth + 1, counter)) return null;
      }
      return type;
    }
    default:
      return null;
  }
}

function parseGeoJson(raw: string): ParsedSpatialGeometry | null {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') || trimmed.length > 512 * 1024) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  const acc = createSpatialAccumulator();
  const counter = { features: 0 };
  const rootType = parseGeoJsonNode(parsed, acc, 1, counter);
  if (!rootType) return null;
  return finalizeSpatialGeometry('GeoJSON', rootType, acc, undefined, counter.features > 0 ? counter.features : undefined);
}

export function parseSpatialGeometry(raw: string): ParsedSpatialGeometry | null {
  if (!raw || !raw.trim()) return null;
  return parseGeoJson(raw) ?? parseWkt(raw);
}

/* -------------------------------------------------------------------------- */
/*  Component 1: Specialized Inline Cell Editor (ENUM / SET / DateTime / Text) */
/* -------------------------------------------------------------------------- */

export interface InlineCellEditorProps {
  column: DbQueryColumn;
  colDef?: DbColumnDef;
  initialValue: string;
  fk?: DbForeignKeyDef;
  onCommit: (nextValue: DbCellValue) => void;
  onCancel: () => void;
  onOpenFkLookup?: () => void;
}

export function InlineCellEditor({
  column,
  colDef,
  initialValue,
  fk,
  onCommit,
  onCancel,
  onOpenFkLookup,
}: InlineCellEditorProps) {
  const enumOrSet = useMemo(
    () => parseEnumOrSetOptions(colDef?.type) ?? parseEnumOrSetOptions(column.dbType),
    [colDef?.type, column.dbType],
  );
  const temporalKind = useMemo(
    () => (enumOrSet ? null : detectTemporalKind(column, colDef)),
    [colDef, column, enumOrSet],
  );

  const [draft, setDraft] = useState<string>(() => (
    temporalKind ? sqlToTemporalInputValue(temporalKind, initialValue) : initialValue
  ));
  const [setSelection, setSetSelection] = useState<Set<string>>(() => {
    if (enumOrSet?.kind !== 'set') return new Set();
    return new Set(
      initialValue
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean),
    );
  });

  function handleContainerBlur(e: ReactFocusEvent<HTMLDivElement>) {
    if (e.relatedTarget && e.currentTarget.contains(e.relatedTarget as Node)) {
      return;
    }
    if (enumOrSet?.kind === 'set') {
      const ordered = enumOrSet.options.filter((opt) => setSelection.has(opt));
      onCommit(ordered.join(','));
      return;
    }
    if (temporalKind) {
      onCommit(temporalInputValueToSql(temporalKind, draft));
      return;
    }
    onCommit(draft);
  }

  if (enumOrSet?.kind === 'enum') {
    const hasCurrent = draft !== '' && !enumOrSet.options.includes(draft);
    return (
      <div className="db-cell-editor" onBlur={handleContainerBlur}>
        <select
          autoFocus
          aria-label={`编辑 ${column.name}`}
          value={draft}
          style={{ width: '100%', minWidth: 96 }}
          onChange={(e) => {
            const val = e.currentTarget.value;
            setDraft(val);
            onCommit(val);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            } else if (e.key === 'Enter') {
              e.preventDefault();
              onCommit(draft);
            }
          }}
        >
          <option value="">(空)</option>
          {hasCurrent && <option value={draft}>{draft}</option>}
          {enumOrSet.options.map((opt) => (
            <option key={opt} value={opt}>{opt}</option>
          ))}
        </select>
      </div>
    );
  }

  if (enumOrSet?.kind === 'set') {
    const commitSet = () => {
      const ordered = enumOrSet.options.filter((opt) => setSelection.has(opt));
      onCommit(ordered.join(','));
    };
    return (
      <div
        className="db-cell-editor db-set-editor"
        role="group"
        aria-label={`编辑 ${column.name}`}
        tabIndex={-1}
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          gap: 6,
          padding: '2px 4px',
          background: 'var(--field, #1a1a20)',
          border: '1px solid var(--accent, #3b82f6)',
          borderRadius: 4,
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          } else if (e.key === 'Enter') {
            e.preventDefault();
            commitSet();
          }
        }}
      >
        {enumOrSet.options.map((opt) => {
          const checked = setSelection.has(opt);
          return (
            <label
              key={opt}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: '0.74rem', cursor: 'pointer' }}
            >
              <input
                type="checkbox"
                checked={checked}
                onChange={(e) => {
                  const nextChecked = e.currentTarget.checked;
                  setSetSelection((prev) => {
                    const next = new Set(prev);
                    if (nextChecked) next.add(opt);
                    else next.delete(opt);
                    return next;
                  });
                }}
              />
              <span>{opt}</span>
            </label>
          );
        })}
        <button
          type="button"
          className="db-tb-btn is-primary"
          aria-label={`确认 ${column.name}`}
          onClick={commitSet}
        >
          <Check size={12} aria-hidden="true" />确定
        </button>
        <button
          type="button"
          className="db-tb-btn"
          aria-label={`取消 ${column.name}`}
          onClick={onCancel}
        >
          <X size={12} aria-hidden="true" />
        </button>
      </div>
    );
  }

  if (temporalKind) {
    const inputType = temporalKind === 'date' ? 'date' : temporalKind === 'time' ? 'time' : 'datetime-local';
    return (
      <div className="db-cell-editor" onBlur={handleContainerBlur}>
        <input
          autoFocus
          type={inputType}
          step={temporalKind === 'date' ? undefined : 1}
          aria-label={`编辑 ${column.name}`}
          value={draft}
          onChange={(e) => setDraft(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              onCommit(temporalInputValueToSql(temporalKind, e.currentTarget.value));
            } else if (e.key === 'Escape') {
              e.preventDefault();
              onCancel();
            }
          }}
        />
        <button
          type="button"
          className="db-fk-btn"
          title="填入当前时间"
          aria-label="当前时间"
          style={{ width: 'auto', padding: '0 5px', fontSize: '0.7rem', gap: 2, display: 'inline-flex', alignItems: 'center' }}
          onMouseDown={(e) => {
            e.preventDefault();
            const nowSql = formatCurrentTemporal(temporalKind);
            setDraft(sqlToTemporalInputValue(temporalKind, nowSql));
            onCommit(nowSql);
          }}
        >
          <Clock size={11} aria-hidden="true" />当前时间
        </button>
      </div>
    );
  }

  return (
    <div className="db-cell-editor" onBlur={handleContainerBlur}>
      <input
        autoFocus
        aria-label={`编辑 ${column.name}`}
        value={draft}
        onChange={(e) => setDraft(e.currentTarget.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onCommit(e.currentTarget.value);
          } else if (e.key === 'Escape') {
            e.preventDefault();
            onCancel();
          }
        }}
      />
      {fk && onOpenFkLookup && (
        <button
          type="button"
          className="db-fk-btn"
          title={`外键参照 ${fk.refTable}`}
          onMouseDown={(e) => {
            e.preventDefault();
            onOpenFkLookup();
          }}
        >
          <Link2 size={12} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Component 2: Recursive Nested Filter Group Builder                        */
/* -------------------------------------------------------------------------- */

export interface NestedFilterBuilderProps {
  group: DbDataFilterGroup;
  columns: DbQueryColumn[];
  depth?: number;
  onChange: (next: DbDataFilterGroup) => void;
  onRemove?: () => void;
}

export function NestedFilterBuilder({
  group,
  columns,
  depth = 1,
  onChange,
  onRemove,
}: NestedFilterBuilderProps) {
  const defaultColumn = columns[0]?.name ?? '';
  const canNest = depth < DB_FILTER_GROUP_MAX_DEPTH;

  function updateItem(idx: number, nextItem: DbDataFilter | DbDataFilterGroup) {
    onChange({
      ...group,
      conditions: group.conditions.map((item, i) => (i === idx ? nextItem : item)),
    });
  }

  function removeItem(idx: number) {
    onChange({
      ...group,
      conditions: group.conditions.filter((_, i) => i !== idx),
    });
  }

  function addCondition() {
    if (!defaultColumn) return;
    onChange({
      ...group,
      conditions: [...group.conditions, { column: defaultColumn, operator: 'eq', value: '' }],
    });
  }

  function addSubGroup() {
    if (!canNest) return;
    const sub: DbDataFilterGroup = {
      logic: group.logic === 'AND' ? 'OR' : 'AND',
      conditions: defaultColumn ? [{ column: defaultColumn, operator: 'eq', value: '' }] : [],
    };
    onChange({
      ...group,
      conditions: [...group.conditions, sub],
    });
  }

  return (
    <div
      className="db-grid-filter-group"
      data-depth={depth}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: depth === 1 ? '6px 8px' : '6px 8px 6px 12px',
        marginLeft: depth > 1 ? 14 : 0,
        borderLeft: `2px solid ${group.logic === 'AND' ? 'var(--accent, #3b82f6)' : 'var(--warn, #d97706)'}`,
        borderRadius: 4,
        background: depth > 1 ? 'color-mix(in srgb, var(--surface, #1a1a20) 55%, transparent)' : undefined,
      }}
    >
      <div className="db-filter-row" style={{ gap: 6 }}>
        <span style={{ fontSize: '0.73rem', color: 'var(--muted)' }}>
          {depth === 1 ? '根分组' : `子分组 L${depth}`}
        </span>
        <select
          aria-label={`分组逻辑 L${depth}`}
          value={group.logic}
          onChange={(e) => onChange({ ...group, logic: e.currentTarget.value as 'AND' | 'OR' })}
        >
          <option value="AND">AND（全部满足）</option>
          <option value="OR">OR（任一满足）</option>
        </select>
        <button type="button" className="db-tb-btn" disabled={!defaultColumn} onClick={addCondition}>
          <Plus size={12} aria-hidden="true" />添加条件
        </button>
        <button
          type="button"
          className="db-tb-btn"
          disabled={!canNest || !defaultColumn}
          title={canNest ? '新增嵌套子分组' : `已达最大嵌套深度（${DB_FILTER_GROUP_MAX_DEPTH} 层）`}
          onClick={addSubGroup}
        >
          <GitBranch size={12} aria-hidden="true" />添加子组
        </button>
        {onRemove && (
          <button type="button" className="rd-icon" aria-label="删除分组" title="删除此子分组" onClick={onRemove}>
            <Trash2 size={13} aria-hidden="true" />
          </button>
        )}
      </div>

      {group.conditions.length === 0 ? (
        <span style={{ fontSize: '0.74rem', color: 'var(--quiet)' }}>暂无条件，请点击「添加条件」或「添加子组」。</span>
      ) : (
        group.conditions.map((item, idx) => {
          if (isFilterGroupNode(item)) {
            return (
              <NestedFilterBuilder
                key={`grp-${depth}-${idx}`}
                group={item}
                columns={columns}
                depth={depth + 1}
                onChange={(nextSub) => updateItem(idx, nextSub)}
                onRemove={() => removeItem(idx)}
              />
            );
          }
          const opMeta = FILTER_OPERATORS.find((o) => o.value === item.operator) ?? FILTER_OPERATORS[0];
          const displayVal = Array.isArray(item.values) && item.values.length > 0
            ? item.values.join(', ')
            : item.value === null || item.value === undefined
              ? ''
              : String(item.value);
          return (
            <div key={`leaf-${depth}-${idx}`} className="db-filter-row">
              {idx > 0 && (
                <span className="db-muted-chip" style={{ minWidth: 32, textAlign: 'center', fontWeight: 600 }}>
                  {group.logic}
                </span>
              )}
              <select
                aria-label="筛选列"
                value={item.column}
                onChange={(e) => updateItem(idx, { ...item, column: e.currentTarget.value })}
              >
                {columns.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
              </select>
              <select
                aria-label="筛选操作符"
                value={item.operator}
                onChange={(e) => {
                  const nextOp = e.currentTarget.value as DbFilterOperator;
                  if (nextOp === 'is_null' || nextOp === 'is_not_null') {
                    updateItem(idx, { column: item.column, operator: nextOp });
                  } else {
                    updateItem(idx, { ...item, operator: nextOp });
                  }
                }}
              >
                {FILTER_OPERATORS.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
              {opMeta.needsValue && (
                <input
                  aria-label="筛选值"
                  placeholder={
                    item.operator === 'in' || item.operator === 'not_in'
                      ? '多个值用逗号分隔，如 a,b,c'
                      : item.operator === 'between'
                        ? '起止值用逗号分隔，如 10,20'
                        : '输入匹配值…'
                  }
                  value={displayVal}
                  onChange={(e) => {
                    const nextVal = e.currentTarget.value;
                    updateItem(idx, { column: item.column, operator: item.operator, value: nextVal });
                  }}
                />
              )}
              <button
                type="button"
                className="rd-icon"
                aria-label="移除条件"
                onClick={() => removeItem(idx)}
              >
                <X size={13} aria-hidden="true" />
              </button>
            </div>
          );
        })
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Component 3: Column Visibility, Pin & Order Picker                        */
/* -------------------------------------------------------------------------- */

export interface ColumnVisibilityPopoverProps {
  columns: DbQueryColumn[];
  columnOrder: number[];
  hiddenColumns: Set<string>;
  pinnedColumns: string[];
  onToggleVisibility: (colName: string) => void;
  onShowAll: () => void;
  onResetLayout: () => void;
  onTogglePin: (colName: string) => void;
  onMoveColumn: (origColIndex: number, delta: -1 | 1) => void;
  onClose: () => void;
}

export function ColumnVisibilityPopover({
  columns,
  columnOrder,
  hiddenColumns,
  pinnedColumns,
  onToggleVisibility,
  onShowAll,
  onResetLayout,
  onTogglePin,
  onMoveColumn,
  onClose,
}: ColumnVisibilityPopoverProps) {
  const [search, setSearch] = useState('');
  const needle = search.trim().toLowerCase();
  const pinnedSet = useMemo(() => new Set(pinnedColumns), [pinnedColumns]);
  const visibleCount = columns.length - hiddenColumns.size;

  const orderedCols = useMemo(() => {
    return columnOrder
      .map((origIdx, orderPos) => ({ origIdx, orderPos, col: columns[origIdx] }))
      .filter((entry): entry is { origIdx: number; orderPos: number; col: DbQueryColumn } => Boolean(entry.col))
      .filter((entry) => !needle || entry.col.name.toLowerCase().includes(needle) || entry.col.dbType.toLowerCase().includes(needle));
  }, [columnOrder, columns, needle]);

  return (
    <div
      className="db-grid-col-picker"
      role="dialog"
      aria-label="列显示与冻结管理"
      style={{
        position: 'absolute',
        right: 8,
        top: 36,
        zIndex: 30,
        width: 310,
        maxHeight: 360,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        padding: 10,
        borderRadius: 8,
        border: '1px solid var(--line, #3a3a45)',
        background: 'var(--chrome, #1e1e26)',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
      }}
      onClick={(e) => e.stopPropagation()}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <strong style={{ fontSize: '0.8rem' }}>列管理（显示 {visibleCount} / {columns.length}）</strong>
        <button type="button" className="rd-icon" aria-label="关闭列管理器" onClick={onClose}>
          <X size={14} aria-hidden="true" />
        </button>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Search size={13} aria-hidden="true" />
        <input
          aria-label="搜索列"
          placeholder="搜索列名或类型…"
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          style={{
            flex: 1,
            minHeight: 26,
            padding: '2px 7px',
            borderRadius: 5,
            border: '1px solid var(--line-control, #444)',
            background: 'var(--field, #14141a)',
            color: 'var(--text, inherit)',
            fontSize: '0.76rem',
          }}
        />
      </div>
      <div style={{ display: 'flex', gap: 6 }}>
        <button type="button" className="db-tb-btn" onClick={onShowAll}>全选显示</button>
        <button type="button" className="db-tb-btn" onClick={onResetLayout}>
          <RotateCcw size={12} aria-hidden="true" />重置布局
        </button>
      </div>
      <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 3, maxHeight: 230 }}>
        {orderedCols.map(({ origIdx, orderPos, col }) => {
          const isVisible = !hiddenColumns.has(col.name);
          const isPinned = pinnedSet.has(col.name);
          const disableHide = isVisible && visibleCount <= 1;
          return (
            <div
              key={col.name}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 6,
                padding: '3px 4px',
                borderRadius: 4,
                fontSize: '0.77rem',
              }}
            >
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5, flex: 1, minWidth: 0, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  aria-label={`显示列 ${col.name}`}
                  checked={isVisible}
                  disabled={disableHide}
                  onChange={() => onToggleVisibility(col.name)}
                />
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{col.name}</span>
                <small style={{ color: 'var(--quiet)', fontFamily: 'var(--mono)', fontSize: '0.68rem' }}>{col.dbType}</small>
              </label>
              <button
                type="button"
                className={`rd-icon${isPinned ? ' is-active' : ''}`}
                aria-label={isPinned ? `取消冻结列 ${col.name}` : `冻结列 ${col.name}`}
                title={isPinned ? '取消冻结' : '冻结到左侧'}
                onClick={() => onTogglePin(col.name)}
              >
                {isPinned ? <PinOff size={12} aria-hidden="true" /> : <Pin size={12} aria-hidden="true" />}
              </button>
              <button
                type="button"
                className="rd-icon"
                aria-label={`左移列 ${col.name}`}
                disabled={orderPos <= 0}
                title="向左移动"
                onClick={() => onMoveColumn(origIdx, -1)}
              >
                <ChevronLeft size={12} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="rd-icon"
                aria-label={`右移列 ${col.name}`}
                disabled={orderPos >= columnOrder.length - 1}
                title="向右移动"
                onClick={() => onMoveColumn(origIdx, 1)}
              >
                <ChevronRight size={12} aria-hidden="true" />
              </button>
            </div>
          );
        })}
        {orderedCols.length === 0 && (
          <span style={{ fontSize: '0.75rem', color: 'var(--muted)', padding: 6 }}>无匹配列</span>
        )}
      </div>
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Component 4: Pure Local SVG Spatial Geometry Preview (WKT / GeoJSON)      */
/* -------------------------------------------------------------------------- */

export function SpatialGeometryPreview({ geometry }: { geometry: ParsedSpatialGeometry }) {
  const width = 280;
  const height = 200;
  const pad = 20;
  const innerW = width - pad * 2;
  const innerH = height - pad * 2;

  const project = (pt: GeoCoord): [number, number] => {
    if (!geometry.bbox) return [width / 2, height / 2];
    const { minX, minY, maxX, maxY } = geometry.bbox;
    const dx = maxX - minX;
    const dy = maxY - minY;
    const scale = dx === 0 && dy === 0
      ? 1
      : Math.min(dx > 0 ? innerW / dx : Number.POSITIVE_INFINITY, dy > 0 ? innerH / dy : Number.POSITIVE_INFINITY);
    const drawW = dx * scale;
    const drawH = dy * scale;
    const offsetX = pad + (innerW - drawW) / 2;
    const offsetY = pad + (innerH - drawH) / 2;
    const sx = dx === 0 ? width / 2 : offsetX + (pt[0] - minX) * scale;
    const sy = dy === 0 ? height / 2 : height - (offsetY + (pt[1] - minY) * scale);
    return [Number(sx.toFixed(2)), Number(sy.toFixed(2))];
  };

  const polygonPaths = geometry.polygons.map((poly) => (
    poly
      .map((ring) => {
        if (ring.length === 0) return '';
        const cmds = ring.map((pt, idx) => {
          const [sx, sy] = project(pt);
          return `${idx === 0 ? 'M' : 'L'} ${sx} ${sy}`;
        });
        return `${cmds.join(' ')} Z`;
      })
      .filter(Boolean)
      .join(' ')
  ));

  const lineStrings = geometry.lines.map((line) => (
    line
      .map((pt) => {
        const [sx, sy] = project(pt);
        return `${sx},${sy}`;
      })
      .join(' ')
  ));

  const projectedPoints = geometry.points.map((pt) => ({ raw: pt, svg: project(pt) }));

  return (
    <div
      className="db-geo-preview"
      aria-label="空间图形矢量预览"
      style={{ display: 'flex', flexDirection: 'column', gap: 8 }}
    >
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: '0.73rem', color: 'var(--muted)' }}>
        <span>格式：<strong>{geometry.sourceFormat}</strong></span>
        <span>类型：<strong>{geometry.geometryType}</strong></span>
        {geometry.srid !== undefined && <span>SRID：<strong>{geometry.srid}</strong></span>}
        <span>顶点数：<strong>{geometry.vertexCount}</strong></span>
        {geometry.featureCount !== undefined && <span>要素数：<strong>{geometry.featureCount}</strong></span>}
      </div>

      <svg
        role="img"
        aria-label={`${geometry.sourceFormat} ${geometry.geometryType} 矢量图形`}
        viewBox={`0 0 ${width} ${height}`}
        style={{
          width: '100%',
          height: 200,
          borderRadius: 6,
          border: '1px solid var(--line, #3a3a45)',
          background: 'var(--field, #14141a)',
        }}
      >
        {/* Normalized reference grid */}
        <g stroke="currentColor" strokeOpacity={0.12} strokeWidth={1}>
          <line x1={pad} y1={pad} x2={width - pad} y2={pad} />
          <line x1={pad} y1={height / 2} x2={width - pad} y2={height / 2} strokeDasharray="3 3" />
          <line x1={pad} y1={height - pad} x2={width - pad} y2={height - pad} />
          <line x1={pad} y1={pad} x2={pad} y2={height - pad} />
          <line x1={width / 2} y1={pad} x2={width / 2} y2={height - pad} strokeDasharray="3 3" />
          <line x1={width - pad} y1={pad} x2={width - pad} y2={height - pad} />
        </g>

        {/* Polygons */}
        {polygonPaths.map((d, idx) => (
          <path
            key={`poly-${idx}`}
            d={d}
            fill="var(--accent, #3b82f6)"
            fillOpacity={0.28}
            fillRule="evenodd"
            stroke="var(--accent, #3b82f6)"
            strokeWidth={1.8}
          />
        ))}

        {/* LineStrings */}
        {lineStrings.map((pts, idx) => (
          <polyline
            key={`line-${idx}`}
            points={pts}
            fill="none"
            stroke="var(--good, #22c55e)"
            strokeWidth={2}
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        ))}

        {/* Points */}
        {projectedPoints.map((entry, idx) => (
          <circle
            key={`pt-${idx}`}
            cx={entry.svg[0]}
            cy={entry.svg[1]}
            r={4}
            fill="var(--warn, #f59e0b)"
            stroke="var(--field, #14141a)"
            strokeWidth={1.5}
          >
            <title>{`(${entry.raw[0]}, ${entry.raw[1]})`}</title>
          </circle>
        ))}

        {!geometry.bbox && (
          <text x={width / 2} y={height / 2} textAnchor="middle" fill="currentColor" opacity={0.6} fontSize={12}>
            EMPTY GEOMETRY
          </text>
        )}
      </svg>

      {geometry.bbox && (
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 4,
            fontSize: '0.72rem',
            fontFamily: 'var(--mono)',
            color: 'var(--muted)',
          }}
        >
          <span>X 范围：[{geometry.bbox.minX}, {geometry.bbox.maxX}]</span>
          <span>Y 范围：[{geometry.bbox.minY}, {geometry.bbox.maxY}]</span>
        </div>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Component 5: Editable Hex Editor with Live ASCII Sync                     */
/* -------------------------------------------------------------------------- */

export interface HexCellEditorProps {
  initialHex: string;
  readOnlyDump: string;
  editable: boolean;
  pendingHex?: string;
  onApplyHex: (cleanedHex: string) => void;
  onClearPendingHex: () => void;
}

export function HexCellEditor({
  initialHex,
  readOnlyDump,
  editable,
  pendingHex,
  onApplyHex,
  onClearPendingHex,
}: HexCellEditorProps) {
  const [editing, setEditing] = useState(false);
  const [hexDraft, setHexDraft] = useState(() => formatHexSpaced(pendingHex ?? initialHex));

  useEffect(() => {
    setHexDraft(formatHexSpaced(pendingHex ?? initialHex));
    setEditing(false);
  }, [initialHex, pendingHex]);

  const validation = useMemo(() => validateHexInput(hexDraft), [hexDraft]);
  const previewRows = useMemo(() => hexToAsciiPreviewRows(hexDraft), [hexDraft]);

  return (
    <div className="db-hex-editor" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>
          {editing ? `编辑模式 · ${validation.byteCount} 字节` : '只读十六进制转储'}
        </span>
        <div style={{ display: 'flex', gap: 4 }}>
          {pendingHex !== undefined && editable && (
            <button type="button" className="db-tb-btn" onClick={onClearPendingHex}>
              取消二进制修改
            </button>
          )}
          {editable && (
            <button
              type="button"
              className={`db-tb-btn${editing ? ' is-active' : ''}`}
              onClick={() => {
                if (!editing) {
                  setHexDraft(formatHexSpaced(pendingHex ?? initialHex));
                }
                setEditing((v) => !v);
              }}
            >
              <Edit3 size={12} aria-hidden="true" />
              <span>{editing ? '返回只读视图' : '编辑 Hex'}</span>
            </button>
          )}
        </div>
      </div>

      {!editing ? (
        <pre className="db-cell-pre">
          {pendingHex !== undefined ? toHexDump(pendingHex, true) : readOnlyDump}
        </pre>
      ) : (
        <>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, minHeight: 160 }}>
            <textarea
              className="db-cell-textarea"
              aria-label="十六进制字节编辑"
              placeholder="输入偶数位十六进制字节，例如 48 65 6C 6C 6F"
              value={hexDraft}
              onChange={(e) => setHexDraft(e.currentTarget.value)}
              style={{ minHeight: 160, fontSize: '0.75rem' }}
            />
            <div
              className="db-cell-pre"
              aria-label="Hex 实时 ASCII 预览"
              style={{ maxHeight: 220, fontSize: '0.72rem', lineHeight: 1.45 }}
            >
              {previewRows.length === 0 ? (
                <span>(空字节流)</span>
              ) : (
                previewRows.map((row) => (
                  <div key={row.addr} style={{ display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ color: 'var(--quiet)' }}>{row.addr}</span>
                    <span>|{row.ascii}|</span>
                  </div>
                ))
              )}
            </div>
          </div>
          {!validation.valid && validation.error && (
            <Notice tone="error">{validation.error}</Notice>
          )}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6 }}>
            <button
              type="button"
              className="rd-button"
              onClick={() => {
                setHexDraft(formatHexSpaced(pendingHex ?? initialHex));
                setEditing(false);
              }}
            >
              取消
            </button>
            <button
              type="button"
              className="rd-button primary"
              disabled={!validation.valid}
              onClick={() => {
                if (!validation.valid) return;
                onApplyHex(validation.cleaned);
                setEditing(false);
              }}
            >
              <Binary size={13} aria-hidden="true" />应用二进制修改
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/*  Component 6: Upgraded CellViewerDrawer                                    */
/* -------------------------------------------------------------------------- */

export interface CellViewerProps {
  api: Bridge;
  column: DbQueryColumn;
  value: DbCellValue;
  editable: boolean;
  isGenerated?: boolean;
  pendingBlobName?: string;
  pendingHex?: string;
  onUpdate: (next: DbCellValue) => void;
  onStageBlob: (blob?: { token: string; name: string }) => void;
  onStageHex: (hex?: string) => void;
  onClose: () => void;
}

export function CellViewerDrawer({
  api,
  column,
  value,
  editable,
  isGenerated = false,
  pendingBlobName,
  pendingHex,
  onUpdate,
  onStageBlob,
  onStageHex,
  onClose,
}: CellViewerProps) {
  const [mode, setMode] = useState<'text' | 'json' | 'hex' | 'image' | 'geo'>('text');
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
  const effectiveEditable = editable && !isGenerated;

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

  const rawText = lob ? lobChunks : value === null ? '' : cellToPlainText(value);
  const parsedGeometry = useMemo(() => parseSpatialGeometry(rawText), [rawText]);
  const isGeoColumn = column.canonicalType === 'geo' || /(?:geometry|geography|point|linestring|polygon)/i.test(column.dbType);
  const showGeoTab = Boolean(parsedGeometry || isGeoColumn);

  useEffect(() => {
    if (mode === 'geo' && !showGeoTab) {
      setMode('text');
    }
  }, [mode, showGeoTab]);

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
    if (!effectiveEditable || loading) return;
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

  const prettyJson = useMemo(() => {
    if (mode !== 'json') return '';
    try {
      return JSON.stringify(JSON.parse(rawText), null, 2);
    } catch {
      return rawText || '(非有效 JSON)';
    }
  }, [mode, rawText]);

  const initialHexForEditor = useMemo(() => {
    if (lob && lobEncoding === 'hex') return lobChunks.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
    if (lob && lobEncoding === 'base64') return decodeBase64ToHex(lobChunks);
    return encodeTextToHex(rawText);
  }, [lob, lobChunks, lobEncoding, rawText]);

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

  const tabs: ReadonlyArray<readonly ['text' | 'json' | 'hex' | 'image' | 'geo', string]> = showGeoTab
    ? [
        ['text', '文本'],
        ['json', 'JSON'],
        ['hex', 'Hex'],
        ['image', '图片'],
        ['geo', '空间图形'],
      ]
    : [
        ['text', '文本'],
        ['json', 'JSON'],
        ['hex', 'Hex'],
        ['image', '图片'],
      ];

  return (
    <aside className="db-cell-drawer" aria-label="单元格查看器">
      <header className="db-cell-drawer-head">
        <div>
          <strong>{column.name}</strong>
          <small>{column.dbType}{lob ? ` · ${bytesLabel(lob.totalBytes)}` : ''}{isGenerated ? ' · 生成列(只读)' : ''}</small>
        </div>
        <button type="button" className="rd-icon" aria-label="关闭单元格查看器" onClick={onClose}>
          <X size={15} aria-hidden="true" />
        </button>
      </header>
      <div
        className="db-cell-drawer-tabs"
        role="tablist"
        aria-label="单元格显示模式"
        style={{ gridTemplateColumns: `repeat(${tabs.length}, 1fr)` }}
      >
        {tabs.map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={mode === id}
            className={`db-seg-btn${mode === id ? ' is-active' : ''}`}
            onClick={() => setMode(id)}
          >
            {id === 'geo' && <Globe size={11} aria-hidden="true" style={{ marginRight: 2, verticalAlign: '-1px' }} />}
            {label}
          </button>
        ))}
      </div>
      <div className="db-cell-drawer-body">
        {error && <Notice tone="error">{error}</Notice>}
        {feedback && <Notice tone="good">{feedback}</Notice>}
        {isGenerated && (
          <Notice tone="warn">
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <Lock size={12} aria-hidden="true" />该列为数据库生成列（只读），禁止编辑。
            </span>
          </Notice>
        )}
        {pendingBlobName && (
          <Notice tone="info">
            <div className="db-toolbar-group">
              <span>待写入 BLOB 文件：<code>{pendingBlobName}</code></span>
              <button type="button" className="db-tb-btn" onClick={() => onStageBlob(undefined)}>取消暂存</button>
            </div>
          </Notice>
        )}
        {pendingHex !== undefined && (
          <Notice tone="info">
            <div className="db-toolbar-group">
              <span>待写入二进制 Hex（{bytesLabel(pendingHex.length / 2)}）</span>
              <button type="button" className="db-tb-btn" onClick={() => onStageHex(undefined)}>取消暂存</button>
            </div>
          </Notice>
        )}
        {value === null && !pendingBlobName && pendingHex === undefined && (
          <p className="db-null-banner">当前值为 <code>NULL</code></p>
        )}

        {mode === 'text' && (
          <textarea
            className="db-cell-textarea"
            aria-label="单元格文本内容"
            value={effectiveEditable && !lob ? draftText : rawText}
            readOnly={!effectiveEditable || Boolean(lob)}
            onChange={(e) => setDraftText(e.currentTarget.value)}
          />
        )}

        {mode === 'json' && (
          <pre className="db-cell-pre">{prettyJson}</pre>
        )}

        {mode === 'hex' && (
          <HexCellEditor
            initialHex={initialHexForEditor}
            readOnlyDump={toHexDump(rawText, lobEncoding === 'hex')}
            editable={effectiveEditable}
            pendingHex={pendingHex}
            onApplyHex={(cleanedHex) => {
              onStageHex(cleanedHex);
              setFeedback(`已暂存 ${bytesLabel(cleanedHex.length / 2)} 二进制 Hex 修改，请点击工具栏「提交更改」落库。`);
            }}
            onClearPendingHex={() => {
              onStageHex(undefined);
              setFeedback('已取消二进制 Hex 暂存修改。');
            }}
          />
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

        {mode === 'geo' && (
          parsedGeometry ? (
            <SpatialGeometryPreview geometry={parsedGeometry} />
          ) : (
            <Notice tone="info">当前单元格内容不是有效的 WKT 或 GeoJSON 空间数据。</Notice>
          )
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
        {effectiveEditable && (
          <button type="button" className="rd-button" disabled={loading} onClick={() => void uploadBlobFromFile()}>
            <Upload size={14} aria-hidden="true" />上传文件写入 BLOB
          </button>
        )}
        {effectiveEditable && !lob && (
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
