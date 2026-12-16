import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3, Calculator, ChevronLeft, ChevronRight, Copy, Database, Download, Edit3, FileDown, FileText,
  Filter, Layers, Maximize2, Minimize2, Plus, RefreshCw, Save, Sparkles, Trash2, Upload, X, Zap,
} from 'lucide-react';
import { init as initEChart, use as useECharts, type ECharts } from 'echarts/core';
import {
  BarChart,
  BoxplotChart,
  FunnelChart,
  GaugeChart,
  HeatmapChart,
  LineChart,
  PieChart,
  RadarChart,
  ScatterChart,
} from 'echarts/charts';
import {
  GridComponent,
  LegendComponent,
  RadarComponent,
  TitleComponent,
  TooltipComponent,
  VisualMapComponent,
} from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';
import type {
  Bridge,
  DbBiAggregation,
  DbBiAggregationOp,
  DbBiChartConfig,
  DbBiChartType,
  DbBiDashboard,
  DbBiDashboardDraft,
  DbBiDashboardPage,
  DbBiDatasource,
  DbBiDatasourceDraft,
  DbBiDatasourceQueryResult,
  DbBiField,
  DbBiFilter,
  DbBiFilterOperator,
  DbBiLayoutItem,
  DbBiReportSection,
  DbBiSourceType,
  DbBiWorkspace,
  DbCanonicalType,
  DbConnection,
} from '@relaydock/protocol';
import {
  dbBiAggregationOps,
  dbBiChartTypes,
  dbBiFilterOperators,
} from '@relaydock/protocol';
import { faultText } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import type { DbBiSeedFromSql } from './types';
import {
  cellToPlainText,
  DB_BI_AGGREGATION_LABELS,
  DB_BI_CHART_TYPE_LABELS,
  DB_BI_FILTER_OPERATOR_LABELS,
  escapeXml,
  FALLBACK_1X1_PNG_DATA_URL,
  getEngineMeta,
  sanitizeDefaultFileName,
} from './utils';

useECharts([
  BarChart,
  BoxplotChart,
  LineChart,
  PieChart,
  ScatterChart,
  HeatmapChart,
  FunnelChart,
  RadarChart,
  GaugeChart,
  TitleComponent,
  TooltipComponent,
  LegendComponent,
  GridComponent,
  VisualMapComponent,
  RadarComponent,
  CanvasRenderer,
]);

const BI_PALETTE_DARK = ['#60a5fa', '#34d399', '#fbbf24', '#f87171', '#a78bfa', '#38bdf8', '#fb923c', '#f472b6'];
const BI_PALETTE_LIGHT = ['#2563eb', '#059669', '#d97706', '#dc2626', '#7c3aed', '#0284c7', '#ea580c', '#db2777'];
const NUMERIC_CANONICAL_TYPES = new Set<DbCanonicalType>(['int', 'uint', 'decimal', 'float']);

const BI_EXTRA_CHART_TYPE_LABELS: Partial<Record<DbBiChartType, string>> = {
  boxplot: '箱线图',
  bubble: '气泡图',
  gauge: '仪表盘',
  combo: '双轴组合图',
};

function getBiChartTypeLabel(chartType: DbBiChartType): string {
  return DB_BI_CHART_TYPE_LABELS[chartType] ?? BI_EXTRA_CHART_TYPE_LABELS[chartType] ?? chartType;
}

const CALC_FIELD_NAME_RE = /^[A-Za-z_\u4e00-\u9fa5][A-Za-z0-9_\u4e00-\u9fa5]*$/;
const CALC_FIELD_FORBIDDEN_RE = /;|\b(?:insert|update|delete|drop|alter|create|truncate|grant|revoke)\b/i;

const CALCULATED_FIELD_TEMPLATES: ReadonlyArray<{
  label: string;
  name: string;
  expression: string;
  dataType: DbCanonicalType;
  role: 'dimension' | 'measure';
}> = [
  { label: '毛利 (revenue - cost)', name: 'profit', expression: 'revenue - cost', dataType: 'decimal', role: 'measure' },
  { label: '单价 (round(amount / qty, 2))', name: 'unit_price', expression: 'round(amount / qty, 2)', dataType: 'decimal', role: 'measure' },
  { label: '区域拼接 (concat(region, \'-\', city))', name: 'region_city', expression: "concat(region, '-', city)", dataType: 'string', role: 'dimension' },
  { label: '利润率 (round((revenue - cost) / nullif(revenue, 0) * 100, 2))', name: 'profit_rate', expression: 'round((revenue - cost) / nullif(revenue, 0) * 100, 2)', dataType: 'decimal', role: 'measure' },
];

function makeBiId(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${rand}`;
}

function toNumeric(val: unknown): number | null {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string' && val.trim() !== '') {
    const n = Number(val.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function toScalar(val: unknown): string | number | boolean | null {
  if (val === null || val === undefined) return null;
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') return val;
  return String(val);
}

export function applyBiFilters(
  columns: string[],
  rows: unknown[][],
  filters: DbBiFilter[],
): unknown[][] {
  if (!filters || filters.length === 0) return rows;
  const colIdx = new Map(columns.map((c, i) => [c.toLowerCase(), i]));
  return rows.filter((row) => filters.every((f) => {
    const idx = colIdx.get(f.field.toLowerCase());
    if (idx === undefined) return true;
    const cell = row[idx];
    const cellStr = cell === null || cell === undefined ? '' : String(cell);
    const valStr = f.value === null || f.value === undefined ? '' : String(f.value);
    const cellNum = toNumeric(cell);
    const valNum = toNumeric(f.value);

    switch (f.operator) {
      case 'eq': return cellStr === valStr;
      case 'neq': return cellStr !== valStr;
      case 'gt': return cellNum !== null && valNum !== null ? cellNum > valNum : cellStr > valStr;
      case 'gte': return cellNum !== null && valNum !== null ? cellNum >= valNum : cellStr >= valStr;
      case 'lt': return cellNum !== null && valNum !== null ? cellNum < valNum : cellStr < valStr;
      case 'lte': return cellNum !== null && valNum !== null ? cellNum <= valNum : cellStr <= valStr;
      case 'contains': return cellStr.toLowerCase().includes(valStr.toLowerCase());
      case 'in': return (f.values ?? []).map(String).includes(cellStr);
      case 'not_in': return !(f.values ?? []).map(String).includes(cellStr);
      case 'between': {
        if (!f.values || f.values.length < 2) return false;
        const low = toNumeric(f.values[0]);
        const high = toNumeric(f.values[1]);
        if (cellNum !== null && low !== null && high !== null) {
          return cellNum >= low && cellNum <= high;
        }
        const lowStr = String(f.values[0] ?? '');
        const highStr = String(f.values[1] ?? '');
        return cellStr >= lowStr && cellStr <= highStr;
      }
      case 'is_null': return cell === null || cell === undefined || cellStr === '';
      case 'is_not_null': return cell !== null && cell !== undefined && cellStr !== '';
      default: return true;
    }
  }));
}

export function resolveEffectiveAggOp(op: DbBiAggregationOp, preAggregated = false): DbBiAggregationOp {
  if (preAggregated && (op === 'count' || op === 'count_distinct')) {
    return 'sum';
  }
  return op;
}

const CHART_CALC_FIELDS_OPTION_KEY = 'calculatedFields';

export function getChartCalculatedFields(chart: DbBiChartConfig | undefined): DbBiField[] {
  const raw = chart?.options?.[CHART_CALC_FIELDS_OPTION_KEY];
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: DbBiField[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Partial<DbBiField>;
      const name = typeof rec.name === 'string' ? rec.name.trim() : '';
      const expression = typeof rec.expression === 'string' ? rec.expression.trim() : '';
      if (!name || !expression) continue;
      out.push({
        name,
        ...(typeof rec.label === 'string' && rec.label.trim() ? { label: rec.label.trim() } : {}),
        dataType: (rec.dataType ?? 'decimal') as DbCanonicalType,
        role: rec.role === 'dimension' ? 'dimension' : 'measure',
        expression,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function setChartCalculatedFields(chart: DbBiChartConfig, fields: DbBiField[]): DbBiChartConfig {
  const cleaned = fields
    .map((f) => ({
      name: f.name.trim(),
      ...(f.label?.trim() ? { label: f.label.trim() } : {}),
      dataType: f.dataType,
      role: f.role ?? 'measure',
      expression: (f.expression ?? '').trim(),
    }))
    .filter((f) => f.name.length > 0 && f.expression.length > 0);
  const nextOptions: Record<string, string | number | boolean> = { ...(chart.options ?? {}) };
  if (cleaned.length > 0) {
    nextOptions[CHART_CALC_FIELDS_OPTION_KEY] = JSON.stringify(cleaned);
  } else {
    delete nextOptions[CHART_CALC_FIELDS_OPTION_KEY];
  }
  return {
    ...chart,
    ...(Object.keys(nextOptions).length > 0 ? { options: nextOptions } : { options: undefined }),
  };
}

function extractCalculatedFields(ds?: DbBiDatasource, chart?: DbBiChartConfig): DbBiField[] {
  const byName = new Map<string, DbBiField>();
  for (const f of ds?.fields ?? []) {
    const expr = (f.expression ?? '').trim();
    const name = f.name.trim();
    if (name && expr) {
      byName.set(name.toLowerCase(), {
        name,
        ...(f.label?.trim() ? { label: f.label.trim() } : {}),
        dataType: f.dataType,
        role: f.role ?? (NUMERIC_CANONICAL_TYPES.has(f.dataType) ? 'measure' : 'dimension'),
        expression: expr,
      });
    }
  }
  for (const f of getChartCalculatedFields(chart)) {
    byName.set(f.name.toLowerCase(), f);
  }
  return Array.from(byName.values());
}

export function datasourceHasField(
  ds: DbBiDatasource | undefined,
  field: string,
  extraFields?: DbBiField[],
): boolean {
  const target = field.trim().toLowerCase();
  if (!target) return false;
  if (ds && (ds.fields ?? []).some((f) => f.name.trim().toLowerCase() === target)) {
    return true;
  }
  if (extraFields && extraFields.some((f) => f.name.trim().toLowerCase() === target)) {
    return true;
  }
  return false;
}

export interface BiChartQueryPlan {
  groupBy?: string[];
  aggregations?: DbBiAggregation[];
  calculatedFields?: DbBiField[];
  pushdownGroupBy?: boolean;
  preAggregated: boolean;
}

function pushUniqueField(list: string[], field: string | undefined): void {
  const clean = (field ?? '').trim();
  if (!clean) return;
  if (!list.some((item) => item.toLowerCase() === clean.toLowerCase())) {
    list.push(clean);
  }
}

export function buildBiChartQueryPlan(chart: DbBiChartConfig, datasource?: DbBiDatasource): BiChartQueryPlan {
  const calcFields = extractCalculatedFields(datasource, chart);
  const extraPlan: Partial<BiChartQueryPlan> = {
    ...(calcFields.length > 0 ? { calculatedFields: calcFields } : {}),
    ...(datasource ? { pushdownGroupBy: true } : {}),
  };

  if (
    chart.chartType === 'table'
    || chart.chartType === 'scatter'
    || chart.chartType === 'bubble'
    || chart.chartType === 'boxplot'
  ) {
    return { ...extraPlan, preAggregated: false };
  }

  const primaryOp: DbBiAggregationOp = chart.aggregations?.[0]?.op ?? 'sum';
  const findOpForField = (field: string): DbBiAggregationOp => {
    const matched = (chart.aggregations ?? []).find(
      (a) => a.field.trim().toLowerCase() === field.toLowerCase(),
    );
    return matched?.op ?? primaryOp;
  };
  const makeAgg = (field: string): DbBiAggregation => ({
    field,
    op: findOpForField(field),
    alias: field,
  });

  if (chart.chartType === 'kpi' || chart.chartType === 'gauge') {
    const measureFields: string[] = [];
    pushUniqueField(measureFields, chart.valueField || chart.yFields?.[0] || chart.aggregations?.[0]?.field);
    if (chart.chartType === 'kpi') {
      pushUniqueField(measureFields, chart.kpiCompareField);
    }
    if (measureFields.length === 0) {
      return { ...extraPlan, preAggregated: false };
    }
    return {
      ...extraPlan,
      aggregations: measureFields.map(makeAgg),
      preAggregated: true,
    };
  }

  if (chart.chartType === 'pivot' || chart.chartType === 'heatmap') {
    const groupBy: string[] = [];
    if (chart.chartType === 'pivot') {
      for (const f of chart.pivotRows ?? []) pushUniqueField(groupBy, f);
      if (groupBy.length === 0) pushUniqueField(groupBy, chart.xField || chart.categoryField);
      const colDims: string[] = [];
      for (const f of chart.pivotCols ?? []) pushUniqueField(colDims, f);
      if (colDims.length === 0) pushUniqueField(colDims, chart.seriesField);
      for (const f of colDims) pushUniqueField(groupBy, f);
    } else {
      pushUniqueField(groupBy, chart.xField || chart.categoryField);
      pushUniqueField(groupBy, chart.seriesField || chart.pivotCols?.[0]);
    }
    if (groupBy.length === 0) {
      for (const g of chart.groupBy ?? []) pushUniqueField(groupBy, g);
    }
    const measureFields: string[] = [];
    pushUniqueField(measureFields, chart.valueField || chart.yFields?.[0] || chart.aggregations?.[0]?.field);
    if (groupBy.length === 0 && measureFields.length === 0) {
      return { ...extraPlan, preAggregated: false };
    }
    const aggregations = measureFields.length > 0 ? measureFields.map(makeAgg) : undefined;
    return {
      ...extraPlan,
      ...(groupBy.length > 0 ? { groupBy } : {}),
      ...(aggregations ? { aggregations } : {}),
      preAggregated: Boolean(aggregations && aggregations.length > 0),
    };
  }

  // bar / stacked_bar / line / area / pie / donut / funnel / radar / combo
  const groupBy: string[] = [];
  const dimField = (chart.xField || chart.categoryField || '').trim();
  if (dimField) {
    pushUniqueField(groupBy, dimField);
  } else {
    for (const g of chart.groupBy ?? []) pushUniqueField(groupBy, g);
  }
  const measureFields: string[] = [];
  for (const yf of chart.yFields ?? []) pushUniqueField(measureFields, yf);
  if (chart.chartType === 'combo') {
    for (const y2f of chart.y2Fields ?? []) pushUniqueField(measureFields, y2f);
  }
  if (measureFields.length === 0) {
    pushUniqueField(measureFields, chart.valueField || chart.aggregations?.[0]?.field);
  }

  if (groupBy.length === 0) {
    return { ...extraPlan, preAggregated: false };
  }
  const aggregations = measureFields.length > 0 ? measureFields.map(makeAgg) : undefined;
  return {
    ...extraPlan,
    groupBy,
    ...(aggregations ? { aggregations } : {}),
    preAggregated: Boolean(aggregations && aggregations.length > 0),
  };
}

export function buildGlobalBiFilter(
  field: string,
  operator: DbBiFilterOperator,
  rawValue: string,
): { filter?: DbBiFilter; error?: string } {
  const cleanField = field.trim();
  if (!cleanField) return {};

  if (operator === 'is_null' || operator === 'is_not_null') {
    return {
      filter: {
        id: makeBiId('flt'),
        field: cleanField,
        operator,
      },
    };
  }

  if (operator === 'in' || operator === 'not_in') {
    const values = rawValue
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (values.length === 0) {
      return { error: '多值筛选（in / not_in）请至少输入一个值，多个值用中英文逗号分隔。' };
    }
    return {
      filter: {
        id: makeBiId('flt'),
        field: cleanField,
        operator,
        values,
      },
    };
  }

  if (operator === 'between') {
    const trimmed = rawValue.trim();
    const parts = (/[,，]/.test(trimmed)
      ? trimmed.split(/[,，]+/)
      : trimmed.split(/(?:\.\.|[~～]|至|\s+to\s+|\s+-\s+)/i)
    )
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (parts.length < 2) {
      return { error: '区间筛选（between）需要两个边界值，请用逗号或范围符输入（如 10, 100 或 10~100）。' };
    }
    return {
      filter: {
        id: makeBiId('flt'),
        field: cleanField,
        operator,
        values: [parts[0], parts[1]],
      },
    };
  }

  return {
    filter: {
      id: makeBiId('flt'),
      field: cleanField,
      operator,
      value: rawValue,
    },
  };
}

export function computeAggregation(values: unknown[], op: DbBiAggregationOp): number {
  if (op === 'count') return values.length;
  if (op === 'count_distinct') {
    const set = new Set(values.filter((v) => v !== null && v !== undefined).map(String));
    return set.size;
  }
  const nums = values.map(toNumeric).filter((n): n is number => n !== null);
  if (nums.length === 0) return 0;
  if (op === 'sum') return nums.reduce((acc, n) => acc + n, 0);
  if (op === 'avg') return nums.reduce((acc, n) => acc + n, 0) / nums.length;
  if (op === 'min') return Math.min(...nums);
  if (op === 'max') return Math.max(...nums);
  return 0;
}

export type BoxplotStats = [number, number, number, number, number];

/**
 * Compute standard 5-number summary [min, Q1, median, Q3, max]
 * using linear interpolation (R-7 / ECharts prepareBoxplotData convention).
 */
export function computeBoxplotStats(values: unknown[]): BoxplotStats {
  const nums = values
    .map(toNumeric)
    .filter((n): n is number => n !== null)
    .sort((a, b) => a - b);
  if (nums.length === 0) return [0, 0, 0, 0, 0];
  if (nums.length === 1) {
    const single = Number(nums[0].toFixed(4));
    return [single, single, single, single, single];
  }
  const quantile = (p: number): number => {
    const pos = (nums.length - 1) * p;
    const lower = Math.floor(pos);
    const upper = Math.ceil(pos);
    const weight = pos - lower;
    const raw = lower === upper
      ? nums[lower]
      : nums[lower] + (nums[upper] - nums[lower]) * weight;
    return Number(raw.toFixed(4));
  };
  return [
    Number(nums[0].toFixed(4)),
    quantile(0.25),
    quantile(0.5),
    quantile(0.75),
    Number(nums[nums.length - 1].toFixed(4)),
  ];
}

export interface AggregatedChartSeries {
  categories: string[];
  series: Array<{ name: string; data: number[] }>;
}

export function aggregateChartData(
  columns: string[],
  rows: unknown[][],
  xField: string | undefined,
  yFields: string[],
  aggOp: DbBiAggregationOp = 'sum',
  preAggregated = false,
): AggregatedChartSeries {
  const firstColIdx = new Map<string, number>();
  const lastColIdx = new Map<string, number>();
  columns.forEach((c, i) => {
    const lower = c.toLowerCase();
    if (!firstColIdx.has(lower)) firstColIdx.set(lower, i);
    lastColIdx.set(lower, i);
  });
  const xIdx = xField ? firstColIdx.get(xField.toLowerCase()) : 0;
  const resolvedY = yFields.length > 0 ? yFields : columns.slice(1, 2);
  const effectiveOp = resolveEffectiveAggOp(aggOp, preAggregated);

  const grouped = new Map<string, unknown[][]>();
  for (const row of rows) {
    const key = xIdx !== undefined && xIdx >= 0 ? String(row[xIdx] ?? '(空)') : '总计';
    const bucket = grouped.get(key) ?? [];
    bucket.push(row);
    grouped.set(key, bucket);
  }

  const categories = Array.from(grouped.keys());
  const series = resolvedY.map((field) => {
    const yIdx = lastColIdx.get(field.toLowerCase());
    const data = categories.map((cat) => {
      const bucket = grouped.get(cat) ?? [];
      const vals = yIdx !== undefined ? bucket.map((r) => r[yIdx]) : bucket.map(() => 1);
      const num = computeAggregation(vals, effectiveOp);
      return Number(num.toFixed(4));
    });
    return { name: field, data };
  });

  return { categories, series };
}

export function buildEChartsOption(
  chart: DbBiChartConfig,
  columns: string[],
  rows: unknown[][],
  isLight: boolean,
  preAggregated = false,
): { option: Record<string, unknown>; categories: string[] } {
  const palette = chart.colorPalette && chart.colorPalette.length > 0
    ? chart.colorPalette
    : (isLight ? BI_PALETTE_LIGHT : BI_PALETTE_DARK);
  const textColor = isLight ? '#1e293b' : '#dce6f5';
  const mutedColor = isLight ? '#64748b' : '#8ea0b8';
  const gridLine = isLight ? '#e2e8f0' : '#2b3648';

  const dimField = chart.xField || chart.categoryField || columns[0];
  const measureFields = chart.yFields && chart.yFields.length > 0
    ? chart.yFields
    : chart.valueField
      ? [chart.valueField]
      : columns.slice(1, 2);
  const primaryAgg = chart.aggregations?.[0]?.op ?? 'sum';
  const { categories, series } = aggregateChartData(columns, rows, dimField, measureFields, primaryAgg, preAggregated);
  const showLegend = chart.showLegend !== false;
  const showLabels = Boolean(chart.showLabels);

  const base: Record<string, unknown> = {
    color: palette,
    backgroundColor: 'transparent',
    tooltip: { trigger: chart.chartType === 'pie' || chart.chartType === 'donut' || chart.chartType === 'funnel' ? 'item' : 'axis' },
    legend: showLegend ? { bottom: 0, textStyle: { color: mutedColor, fontSize: 11 } } : { show: false },
    textStyle: { color: textColor },
  };

  if (chart.chartType === 'boxplot') {
    const colIdx = new Map(columns.map((c, i) => [c.toLowerCase(), i]));
    const xIdx = dimField ? colIdx.get(dimField.toLowerCase()) ?? 0 : 0;
    const valField = chart.valueField || measureFields[0] || columns[1] || columns[0] || '';
    const vIdx = valField ? colIdx.get(valField.toLowerCase()) ?? Math.min(1, columns.length - 1) : 1;
    const grouped = new Map<string, unknown[]>();
    for (const r of rows) {
      const key = String(r[xIdx] ?? '(空)');
      const bucket = grouped.get(key) ?? [];
      bucket.push(r[vIdx]);
      grouped.set(key, bucket);
    }
    const boxCategories = Array.from(grouped.keys());
    const boxData = boxCategories.map((cat) => computeBoxplotStats(grouped.get(cat) ?? []));
    return {
      categories: boxCategories,
      option: {
        ...base,
        tooltip: {
          trigger: 'item',
          formatter: (params: { name?: unknown; value?: unknown }) => {
            const v = Array.isArray(params?.value) ? params.value : [];
            const offset = v.length >= 6 ? 1 : 0;
            const title = escapeXml(String(params?.name ?? ''));
            return `${title}<br/>最大值: ${escapeXml(String(v[offset + 4] ?? '-'))}<br/>Q3: ${escapeXml(String(v[offset + 3] ?? '-'))}<br/>中位数: ${escapeXml(String(v[offset + 2] ?? '-'))}<br/>Q1: ${escapeXml(String(v[offset + 1] ?? '-'))}<br/>最小值: ${escapeXml(String(v[offset] ?? '-'))}`;
          },
        },
        grid: { left: 52, right: 20, top: 20, bottom: showLegend ? 44 : 28 },
        xAxis: {
          type: 'category',
          data: boxCategories,
          axisLabel: { color: mutedColor },
          axisLine: { lineStyle: { color: gridLine } },
        },
        yAxis: {
          type: 'value',
          axisLabel: { color: mutedColor },
          splitLine: { lineStyle: { color: gridLine } },
        },
        series: [{
          name: valField || chart.title,
          type: 'boxplot',
          data: boxData,
        }],
      },
    };
  }

  if (chart.chartType === 'bubble') {
    const colIdx = new Map(columns.map((c, i) => [c.toLowerCase(), i]));
    const xField = dimField || columns[0] || '';
    const yField = measureFields[0] || columns[1] || columns[0] || '';
    const sizeField = chart.sizeField || columns[2] || yField;
    const labelField = chart.categoryField || chart.seriesField;
    const xIdx = xField ? colIdx.get(xField.toLowerCase()) ?? 0 : 0;
    const yIdx = yField ? colIdx.get(yField.toLowerCase()) ?? Math.min(1, columns.length - 1) : 1;
    const sIdx = sizeField ? colIdx.get(sizeField.toLowerCase()) ?? Math.min(2, columns.length - 1) : yIdx;
    const lIdx = labelField ? colIdx.get(labelField.toLowerCase()) : undefined;

    const points: Array<[number, number, number, string]> = rows.map((r) => {
      const xv = toNumeric(r[xIdx]) ?? 0;
      const yv = toNumeric(r[yIdx]) ?? 0;
      const sv = Math.abs(toNumeric(r[sIdx]) ?? 1);
      const lbl = lIdx !== undefined ? String(r[lIdx] ?? '') : String(r[xIdx] ?? '');
      return [xv, yv, sv, lbl];
    });
    const sizes = points.map((p) => p[2]);
    const minSize = sizes.length > 0 ? Math.min(...sizes) : 0;
    const maxSize = sizes.length > 0 ? Math.max(...sizes) : 1;
    const computeRadius = (rawVal: unknown): number => {
      const arr = Array.isArray(rawVal) ? rawVal : [];
      const s = Math.abs(toNumeric(arr[2]) ?? minSize);
      if (maxSize <= minSize) return 24;
      const ratio = Math.max(0, Math.min(1, (s - minSize) / (maxSize - minSize)));
      return Number((10 + ratio * 42).toFixed(2));
    };
    const bubbleCategories = Array.from(new Set(points.map((p) => p[3]).filter((s) => s.length > 0)));
    return {
      categories: bubbleCategories,
      option: {
        ...base,
        tooltip: {
          trigger: 'item',
          formatter: (params: { value?: unknown }) => {
            const arr = Array.isArray(params?.value) ? params.value : [];
            const lbl = arr[3] ? `<strong>${escapeXml(String(arr[3]))}</strong><br/>` : '';
            return `${lbl}${escapeXml(xField)}: ${escapeXml(String(arr[0] ?? '-'))}<br/>${escapeXml(yField)}: ${escapeXml(String(arr[1] ?? '-'))}<br/>${escapeXml(sizeField)}: ${escapeXml(String(arr[2] ?? '-'))}`;
          },
        },
        grid: { left: 52, right: 24, top: 24, bottom: showLegend ? 44 : 28 },
        xAxis: {
          type: 'value',
          name: xField,
          nameTextStyle: { color: mutedColor, fontSize: 11 },
          axisLabel: { color: mutedColor },
          splitLine: { lineStyle: { color: gridLine } },
        },
        yAxis: {
          type: 'value',
          name: yField,
          nameTextStyle: { color: mutedColor, fontSize: 11 },
          axisLabel: { color: mutedColor },
          splitLine: { lineStyle: { color: gridLine } },
        },
        series: [{
          name: `${xField} / ${yField} (${sizeField})`,
          type: 'scatter',
          data: points,
          symbolSize: computeRadius,
          itemStyle: { opacity: 0.78 },
          label: { show: showLabels, position: 'top', color: textColor, formatter: (p: { value?: unknown[] }) => String(p.value?.[3] ?? '') },
        }],
      },
    };
  }

  if (chart.chartType === 'gauge') {
    const vField = chart.valueField || measureFields[0] || columns[0] || '';
    const vIdx = columns.findIndex((c) => c.toLowerCase() === vField.toLowerCase());
    const effectiveOp = resolveEffectiveAggOp(primaryAgg, preAggregated);
    const rawVal = computeAggregation(rows.map((r) => (vIdx >= 0 ? r[vIdx] : r[0])), effectiveOp);
    const val = Number(rawVal.toFixed(2));
    const min = typeof chart.gaugeMin === 'number' && Number.isFinite(chart.gaugeMin) ? chart.gaugeMin : 0;
    const max = typeof chart.gaugeMax === 'number' && Number.isFinite(chart.gaugeMax) && chart.gaugeMax > min
      ? chart.gaugeMax
      : Math.max(100, min + 100);
    const unit = chart.unit ?? '';
    return {
      categories: [],
      option: {
        ...base,
        tooltip: {
          trigger: 'item',
          formatter: (params: { name?: unknown; value?: unknown }) =>
            `${escapeXml(String(params?.name ?? chart.title))}: ${escapeXml(String(params?.value ?? val))}${unit ? ` ${escapeXml(unit)}` : ''}`,
        },
        legend: { show: false },
        series: [{
          name: chart.title,
          type: 'gauge',
          min,
          max,
          progress: { show: true, width: 12 },
          axisLine: { lineStyle: { width: 12 } },
          axisTick: { show: false },
          splitLine: { length: 8, lineStyle: { width: 1.5, color: mutedColor } },
          axisLabel: { color: mutedColor, fontSize: 10 },
          anchor: { show: true, showAbove: true, size: 12 },
          title: { color: mutedColor, fontSize: 12, offsetCenter: [0, '68%'] },
          detail: {
            valueAnimation: false,
            color: textColor,
            fontSize: 20,
            offsetCenter: [0, '42%'],
            formatter: (v: number) => `${v}${unit ? ` ${unit}` : ''}`,
          },
          data: [{ value: val, name: vField || chart.title }],
        }],
      },
    };
  }

  if (chart.chartType === 'combo') {
    const leftFields = measureFields.length > 0 ? measureFields : columns.slice(1, 2);
    const rightFields = chart.y2Fields && chart.y2Fields.length > 0
      ? chart.y2Fields
      : columns.length > 2
        ? columns.slice(2, 3)
        : [];
    const leftAgg = aggregateChartData(columns, rows, dimField, leftFields, primaryAgg, preAggregated);
    const rightAgg = rightFields.length > 0
      ? aggregateChartData(columns, rows, dimField, rightFields, primaryAgg, preAggregated)
      : { categories: leftAgg.categories, series: [] };
    return {
      categories: leftAgg.categories,
      option: {
        ...base,
        tooltip: { trigger: 'axis', axisPointer: { type: 'cross' } },
        grid: { left: 52, right: 52, top: 24, bottom: showLegend ? 44 : 28 },
        xAxis: {
          type: 'category',
          data: leftAgg.categories,
          axisLabel: { color: mutedColor },
          axisLine: { lineStyle: { color: gridLine } },
        },
        yAxis: [
          {
            type: 'value',
            name: leftFields.join(', '),
            position: 'left',
            nameTextStyle: { color: mutedColor, fontSize: 11 },
            axisLabel: { color: mutedColor },
            splitLine: { lineStyle: { color: gridLine } },
          },
          {
            type: 'value',
            name: rightFields.join(', ') || '右 Y 轴',
            position: 'right',
            nameTextStyle: { color: mutedColor, fontSize: 11 },
            axisLabel: { color: mutedColor },
            splitLine: { show: false },
          },
        ],
        series: [
          ...leftAgg.series.map((s) => ({
            name: s.name,
            type: 'bar',
            yAxisIndex: 0,
            barMaxWidth: 38,
            label: { show: showLabels, position: 'top', color: textColor },
            data: s.data,
          })),
          ...rightAgg.series.map((s) => ({
            name: s.name,
            type: 'line',
            yAxisIndex: 1,
            smooth: true,
            label: { show: showLabels, position: 'top', color: textColor },
            data: s.data,
          })),
        ],
      },
    };
  }

  if (chart.chartType === 'pie' || chart.chartType === 'donut') {
    const vals = series[0]?.data ?? [];
    return {
      categories,
      option: {
        ...base,
        series: [{
          name: measureFields[0] ?? chart.title,
          type: 'pie',
          radius: chart.chartType === 'donut' ? ['42%', '70%'] : '68%',
          center: ['50%', '46%'],
          label: { show: showLabels, color: textColor },
          data: categories.map((name, i) => ({ name, value: vals[i] ?? 0 })),
        }],
      },
    };
  }

  if (chart.chartType === 'funnel') {
    const vals = series[0]?.data ?? [];
    return {
      categories,
      option: {
        ...base,
        series: [{
          name: measureFields[0] ?? chart.title,
          type: 'funnel',
          left: '12%',
          width: '76%',
          top: 16,
          bottom: 36,
          label: { show: true, color: textColor },
          data: categories.map((name, i) => ({ name, value: vals[i] ?? 0 })),
        }],
      },
    };
  }

  if (chart.chartType === 'radar') {
    const maxVal = Math.max(1, ...series.flatMap((s) => s.data));
    return {
      categories,
      option: {
        ...base,
        tooltip: { trigger: 'item' },
        radar: {
          indicator: categories.slice(0, 12).map((name) => ({ name, max: Math.ceil(maxVal * 1.15) })),
          axisName: { color: mutedColor },
          splitLine: { lineStyle: { color: gridLine } },
        },
        series: [{
          type: 'radar',
          data: series.map((s) => ({ name: s.name, value: s.data.slice(0, 12) })),
        }],
      },
    };
  }

  if (chart.chartType === 'scatter') {
    const colIdx = new Map(columns.map((c, i) => [c.toLowerCase(), i]));
    const xIdx = dimField ? colIdx.get(dimField.toLowerCase()) ?? 0 : 0;
    const yIdx = measureFields[0] ? colIdx.get(measureFields[0].toLowerCase()) ?? 1 : 1;
    const points = rows.map((r) => [toNumeric(r[xIdx]) ?? 0, toNumeric(r[yIdx]) ?? 0]);
    return {
      categories,
      option: {
        ...base,
        tooltip: { trigger: 'item' },
        grid: { left: 48, right: 20, top: 20, bottom: showLegend ? 40 : 28 },
        xAxis: { type: 'value', axisLabel: { color: mutedColor }, splitLine: { lineStyle: { color: gridLine } } },
        yAxis: { type: 'value', axisLabel: { color: mutedColor }, splitLine: { lineStyle: { color: gridLine } } },
        series: [{ name: `${dimField} vs ${measureFields[0] ?? ''}`, type: 'scatter', data: points }],
      },
    };
  }

  if (chart.chartType === 'heatmap') {
    const colIdx = new Map(columns.map((c, i) => [c.toLowerCase(), i]));
    const xIdx = dimField ? colIdx.get(dimField.toLowerCase()) ?? 0 : 0;
    const sField = chart.seriesField || columns[1] || dimField;
    const yIdx = sField ? colIdx.get(sField.toLowerCase()) ?? 1 : 1;
    const vField = chart.valueField || measureFields[0] || columns[2] || columns[1];
    const vIdx = vField ? colIdx.get(vField.toLowerCase()) ?? 2 : 2;
    const xVals = Array.from(new Set(rows.map((r) => String(r[xIdx] ?? ''))));
    const yVals = Array.from(new Set(rows.map((r) => String(r[yIdx] ?? ''))));
    const heatData: Array<[number, number, number]> = [];
    let maxHeat = 1;
    for (const r of rows) {
      const xi = xVals.indexOf(String(r[xIdx] ?? ''));
      const yi = yVals.indexOf(String(r[yIdx] ?? ''));
      const v = toNumeric(r[vIdx]) ?? 1;
      if (v > maxHeat) maxHeat = v;
      if (xi >= 0 && yi >= 0) heatData.push([xi, yi, v]);
    }
    return {
      categories: xVals,
      option: {
        ...base,
        tooltip: { position: 'top' },
        grid: { left: 64, right: 24, top: 16, bottom: 48 },
        xAxis: { type: 'category', data: xVals, axisLabel: { color: mutedColor } },
        yAxis: { type: 'category', data: yVals, axisLabel: { color: mutedColor } },
        visualMap: { min: 0, max: maxHeat, calculable: true, orient: 'horizontal', left: 'center', bottom: 0, textStyle: { color: mutedColor } },
        series: [{ name: chart.title, type: 'heatmap', data: heatData, label: { show: showLabels } }],
      },
    };
  }

  // bar / stacked_bar / line / area
  const isLine = chart.chartType === 'line' || chart.chartType === 'area';
  const isArea = chart.chartType === 'area';
  const isStacked = chart.chartType === 'stacked_bar';
  return {
    categories,
    option: {
      ...base,
      grid: { left: 48, right: 20, top: 20, bottom: showLegend ? 44 : 28 },
      xAxis: {
        type: 'category',
        data: categories,
        axisLabel: { color: mutedColor },
        axisLine: { lineStyle: { color: gridLine } },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: mutedColor },
        splitLine: { lineStyle: { color: gridLine } },
      },
      series: series.map((s) => ({
        name: s.name,
        type: isLine ? 'line' : 'bar',
        ...(isStacked ? { stack: 'total' } : {}),
        ...(isArea ? { areaStyle: { opacity: 0.25 }, smooth: true } : {}),
        ...(isLine ? { smooth: true } : { barMaxWidth: 42 }),
        label: { show: showLabels, position: 'top', color: textColor },
        data: s.data,
      })),
    },
  };
}

function EChartsCanvasCard({
  chart,
  columns,
  rows,
  isLight,
  preAggregated = false,
  onRegisterExport,
  onDataPointClick,
}: {
  chart: DbBiChartConfig;
  columns: string[];
  rows: unknown[][];
  isLight: boolean;
  preAggregated?: boolean;
  onRegisterExport: (chartId: string, getter: (() => string) | undefined) => void;
  onDataPointClick: (value: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const instanceRef = useRef<ECharts | null>(null);
  const onClickRef = useRef(onDataPointClick);
  onClickRef.current = onDataPointClick;

  const { option, categories } = useMemo(
    () => buildEChartsOption(chart, columns, rows, isLight, preAggregated),
    [chart, columns, isLight, preAggregated, rows],
  );

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    let hasCanvas2d = false;
    try {
      const probe = document.createElement('canvas');
      hasCanvas2d = Boolean(probe.getContext?.('2d'));
    } catch {
      hasCanvas2d = false;
    }
    if (!hasCanvas2d) {
      onRegisterExport(chart.id, () => FALLBACK_1X1_PNG_DATA_URL);
      return () => {
        onRegisterExport(chart.id, undefined);
      };
    }

    let chartInst: ECharts | null = null;
    try {
      chartInst = initEChart(el, undefined, { renderer: 'canvas' });
      instanceRef.current = chartInst;
      chartInst.on('click', (params: { name?: unknown }) => {
        if (params?.name !== undefined && params.name !== null && String(params.name).trim() !== '') {
          onClickRef.current(String(params.name));
        }
      });
      onRegisterExport(chart.id, () => {
        try {
          const url = chartInst?.getDataURL({
            type: 'png',
            pixelRatio: 2,
            backgroundColor: isLight ? '#ffffff' : '#161b24',
          });
          return url && url.startsWith('data:image/png;base64,') ? url : FALLBACK_1X1_PNG_DATA_URL;
        } catch {
          return FALLBACK_1X1_PNG_DATA_URL;
        }
      });
    } catch {
      onRegisterExport(chart.id, () => FALLBACK_1X1_PNG_DATA_URL);
    }

    const observer = typeof ResizeObserver !== 'undefined'
      ? new ResizeObserver(() => {
          try { chartInst?.resize(); } catch { /* ignore resize race */ }
        })
      : undefined;
    observer?.observe(el);

    return () => {
      observer?.disconnect();
      onRegisterExport(chart.id, undefined);
      try { chartInst?.dispose(); } catch { /* ignore dispose errors */ }
      instanceRef.current = null;
    };
  }, [chart.id, isLight, onRegisterExport]);

  useEffect(() => {
    try {
      instanceRef.current?.setOption(option, true);
    } catch {
      /* Safe fallback in headless jsdom */
    }
  }, [option]);

  return (
    <div className="db-bi-echart-wrap">
      <div ref={hostRef} className="db-bi-echart-canvas" aria-label={`图表 ${chart.title}`} />
      {categories.length > 0 && (
        <div className="db-bi-linkage-strip" aria-label={`${chart.title} 快捷联动筛选`}>
          {categories.slice(0, 8).map((cat) => (
            <button
              key={cat}
              type="button"
              className="db-bi-dim-chip"
              title={`点击按「${cat}」联动筛选仪表板其他图表`}
              onClick={() => onDataPointClick(cat)}
            >
              {cat}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export interface MultiLevelPivotConfig {
  pivotRows: string[];
  pivotCols: string[];
  valueField: string;
  aggOp?: DbBiAggregationOp;
  showSubtotals?: boolean;
  pivotShowSubtotals?: boolean;
  colorScale?: boolean;
  pivotColorScale?: boolean;
  preAggregated?: boolean;
}

export interface PivotAxisNode {
  key: string;
  path: string[];
  label: string;
  depth: number;
  kind: 'data' | 'subtotal' | 'total';
}

export interface PivotHeaderCell {
  key: string;
  label: string;
  colSpan: number;
  kind: 'data' | 'subtotal' | 'total';
}

export interface PivotCell {
  value: number;
  normalized: number;
  backgroundColor?: string;
  hasData: boolean;
}

export interface MultiLevelPivotResult {
  rowFields: string[];
  colFields: string[];
  rowEntries: PivotAxisNode[];
  colEntries: PivotAxisNode[];
  colHeaderLevels: PivotHeaderCell[][];
  cells: Map<string, PivotCell>;
  minValue: number;
  maxValue: number;
  showSubtotals: boolean;
  colorScale: boolean;
}

interface PivotTreeNode {
  label: string;
  children: Map<string, PivotTreeNode>;
}

function insertPivotPath(root: Map<string, PivotTreeNode>, path: string[]): void {
  let map = root;
  for (const part of path) {
    let node = map.get(part);
    if (!node) {
      node = { label: part, children: new Map() };
      map.set(part, node);
    }
    map = node.children;
  }
}

function flattenPivotTree(
  root: Map<string, PivotTreeNode>,
  maxLevels: number,
  showSubtotals: boolean,
  includeTotal: boolean,
): PivotAxisNode[] {
  const entries: PivotAxisNode[] = [];
  const walk = (map: Map<string, PivotTreeNode>, prefix: string[]) => {
    const level = prefix.length;
    for (const [part, node] of map.entries()) {
      const curPath = [...prefix, part];
      if (level >= maxLevels - 1 || node.children.size === 0) {
        const padded = [...curPath];
        while (padded.length < maxLevels) padded.push('');
        entries.push({
          key: curPath.join('\u0000'),
          path: padded,
          label: curPath.join(' / '),
          depth: level,
          kind: 'data',
        });
      } else {
        walk(node.children, curPath);
        if (showSubtotals) {
          const subPath = [...curPath, '小计'];
          while (subPath.length < maxLevels) subPath.push('');
          entries.push({
            key: `__sub__\u0000${curPath.join('\u0000')}`,
            path: subPath,
            label: `${curPath.join(' / ')} 小计`,
            depth: level,
            kind: 'subtotal',
          });
        }
      }
    }
  };
  walk(root, []);
  if (includeTotal && entries.length > 0) {
    const totalPath = ['总计'];
    while (totalPath.length < maxLevels) totalPath.push('');
    entries.push({
      key: '__total__',
      path: totalPath,
      label: '总计',
      depth: 0,
      kind: 'total',
    });
  }
  return entries;
}

function buildPivotHeaderLevels(colEntries: PivotAxisNode[], colDepth: number): PivotHeaderCell[][] {
  if (colEntries.length === 0) return [];
  const levels: PivotHeaderCell[][] = [];
  for (let lvl = 0; lvl < colDepth; lvl += 1) {
    const row: PivotHeaderCell[] = [];
    for (let i = 0; i < colEntries.length; i += 1) {
      const entry = colEntries[i];
      const label = entry.path[lvl] ?? '';
      const isTotal = entry.kind === 'total';
      const isSubtotalAtOrAbove = entry.kind === 'subtotal' && lvl > entry.depth;
      const cellKind: 'data' | 'subtotal' | 'total' = isTotal
        ? 'total'
        : isSubtotalAtOrAbove
          ? 'subtotal'
          : 'data';
      const canMergePrev = lvl < colDepth - 1 && row.length > 0 && (() => {
        const prevEntry = colEntries[i - 1];
        if ((prevEntry.kind === 'total') !== isTotal) return false;
        const prevPrefix = prevEntry.path.slice(0, lvl + 1).join('\u0000');
        const curPrefix = entry.path.slice(0, lvl + 1).join('\u0000');
        return prevPrefix === curPrefix;
      })();
      if (canMergePrev) {
        row[row.length - 1].colSpan += 1;
      } else {
        row.push({
          key: `${lvl}-${i}-${entry.key}`,
          label: isTotal && lvl > 0 ? '' : label,
          colSpan: 1,
          kind: cellKind,
        });
      }
    }
    levels.push(row);
  }
  return levels;
}

function computePivotColorScaleBg(normalized: number): string {
  const t = Math.max(0, Math.min(1, normalized));
  let r: number;
  let g: number;
  let b: number;
  if (t <= 0.5) {
    const u = t * 2;
    r = Math.round(59 + (16 - 59) * u);
    g = Math.round(130 + (185 - 130) * u);
    b = Math.round(246 + (129 - 246) * u);
  } else {
    const u = (t - 0.5) * 2;
    r = Math.round(16 + (245 - 16) * u);
    g = Math.round(185 + (158 - 185) * u);
    b = Math.round(129 + (11 - 129) * u);
  }
  const alpha = Number((0.12 + t * 0.34).toFixed(3));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

export function buildMultiLevelPivot(
  rows: unknown[][],
  cols: string[],
  config: MultiLevelPivotConfig,
): MultiLevelPivotResult {
  const showSubtotals = Boolean(config.showSubtotals ?? config.pivotShowSubtotals);
  const colorScale = Boolean(config.colorScale ?? config.pivotColorScale);
  const effectiveOp = resolveEffectiveAggOp(config.aggOp ?? 'sum', Boolean(config.preAggregated));

  const firstColIdx = new Map<string, number>();
  const lastColIdx = new Map<string, number>();
  cols.forEach((c, i) => {
    const lower = c.toLowerCase();
    if (!firstColIdx.has(lower)) firstColIdx.set(lower, i);
    lastColIdx.set(lower, i);
  });

  const cleanRowFields = (config.pivotRows ?? []).map((s) => s.trim()).filter(Boolean);
  const rowFields = cleanRowFields.length > 0 ? cleanRowFields : (cols[0] ? [cols[0]] : []);
  const cleanColFields = (config.pivotCols ?? []).map((s) => s.trim()).filter(Boolean);
  const colFields = cleanColFields;

  if (rows.length === 0 || rowFields.length === 0) {
    return {
      rowFields,
      colFields,
      rowEntries: [],
      colEntries: [],
      colHeaderLevels: [],
      cells: new Map(),
      minValue: 0,
      maxValue: 0,
      showSubtotals,
      colorScale,
    };
  }

  const rIndices = rowFields.map((f, idx) => firstColIdx.get(f.toLowerCase()) ?? Math.min(idx, cols.length - 1));
  const cIndices = colFields.map((f, idx) => firstColIdx.get(f.toLowerCase()) ?? Math.min(idx + 1, cols.length - 1));
  const vField = (config.valueField ?? '').trim();
  const vIdx = vField
    ? (lastColIdx.get(vField.toLowerCase()) ?? Math.max(0, cols.length - 1))
    : Math.max(0, cols.length - 1);

  const rowTree = new Map<string, PivotTreeNode>();
  const colTree = new Map<string, PivotTreeNode>();
  const buckets = new Map<string, unknown[]>();
  const colDepth = Math.max(1, colFields.length);

  for (const row of rows) {
    const rPath = rIndices.map((idx) => String(row[idx] ?? '(空)'));
    const cPath = cIndices.length > 0 ? cIndices.map((idx) => String(row[idx] ?? '(空)')) : ['汇总'];
    insertPivotPath(rowTree, rPath);
    insertPivotPath(colTree, cPath);

    const val = row[vIdx];
    const rowKeys: string[] = [rPath.join('\u0000')];
    if (showSubtotals) {
      for (let k = 1; k < rPath.length; k += 1) {
        rowKeys.push(`__sub__\u0000${rPath.slice(0, k).join('\u0000')}`);
      }
      rowKeys.push('__total__');
    }

    const colKeys: string[] = [cPath.join('\u0000')];
    if (showSubtotals && colFields.length > 0) {
      for (let k = 1; k < cPath.length; k += 1) {
        colKeys.push(`__sub__\u0000${cPath.slice(0, k).join('\u0000')}`);
      }
      colKeys.push('__total__');
    }

    for (const rk of rowKeys) {
      for (const ck of colKeys) {
        const cellKey = `${rk}\u0001${ck}`;
        const arr = buckets.get(cellKey);
        if (arr) arr.push(val);
        else buckets.set(cellKey, [val]);
      }
    }
  }

  const rowEntries = flattenPivotTree(rowTree, rowFields.length, showSubtotals, showSubtotals);
  const colEntries = flattenPivotTree(colTree, colDepth, showSubtotals && colFields.length > 0, showSubtotals && colFields.length > 0);
  const colHeaderLevels = buildPivotHeaderLevels(colEntries, colDepth);

  const rawValues = new Map<string, { value: number; hasData: boolean }>();
  let minVal = Number.POSITIVE_INFINITY;
  let maxVal = Number.NEGATIVE_INFINITY;

  for (const rEntry of rowEntries) {
    for (const cEntry of colEntries) {
      const cellKey = `${rEntry.key}\u0001${cEntry.key}`;
      const vals = buckets.get(cellKey);
      const hasData = Boolean(vals && vals.length > 0);
      const value = hasData ? Number(computeAggregation(vals!, effectiveOp).toFixed(2)) : 0;
      rawValues.set(cellKey, { value, hasData });
      if (hasData && rEntry.kind === 'data' && cEntry.kind === 'data') {
        if (value < minVal) minVal = value;
        if (value > maxVal) maxVal = value;
      }
    }
  }

  const minValue = Number.isFinite(minVal) ? minVal : 0;
  const maxValue = Number.isFinite(maxVal) ? maxVal : 0;
  const cells = new Map<string, PivotCell>();

  for (const rEntry of rowEntries) {
    for (const cEntry of colEntries) {
      const cellKey = `${rEntry.key}\u0001${cEntry.key}`;
      const info = rawValues.get(cellKey) ?? { value: 0, hasData: false };
      const isDataCell = rEntry.kind === 'data' && cEntry.kind === 'data';
      let normalized = 0;
      if (isDataCell && info.hasData) {
        normalized = maxValue > minValue
          ? Number(Math.max(0, Math.min(1, (info.value - minValue) / (maxValue - minValue))).toFixed(4))
          : 0.5;
      }
      cells.set(cellKey, {
        value: info.value,
        normalized,
        ...(colorScale && isDataCell && info.hasData ? { backgroundColor: computePivotColorScaleBg(normalized) } : {}),
        hasData: info.hasData,
      });
    }
  }

  return {
    rowFields,
    colFields,
    rowEntries,
    colEntries,
    colHeaderLevels,
    cells,
    minValue,
    maxValue,
    showSubtotals,
    colorScale,
  };
}

function buildDashboardPdfHtml(title: string, sections: DbBiReportSection[]): string {
  const blocks = sections.map((sec) => {
    const parts: string[] = [`<section class="card"><h2>${escapeXml(sec.title)}</h2>`];
    if (sec.subtitle) parts.push(`<p class="sub">${escapeXml(sec.subtitle)}</p>`);
    if (sec.kpiValue !== undefined) {
      parts.push(`<div class="kpi"><strong>${escapeXml(sec.kpiValue)}</strong>${sec.kpiDelta ? `<span>${escapeXml(sec.kpiDelta)}</span>` : ''}</div>`);
    }
    if (sec.imageDataUrl && /^data:image\/png;base64,/i.test(sec.imageDataUrl)) {
      parts.push(`<img src="${sec.imageDataUrl}" alt="${escapeXml(sec.title)}"/>`);
    }
    if (sec.columns && sec.columns.length > 0 && sec.rows && sec.rows.length > 0) {
      const ths = sec.columns.map((c) => `<th>${escapeXml(c)}</th>`).join('');
      const trs = sec.rows.slice(0, 60).map((r) => `<tr>${r.map((v) => `<td>${escapeXml(v === null ? 'NULL' : String(v))}</td>`).join('')}</tr>`).join('');
      parts.push(`<table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table>`);
    }
    parts.push('</section>');
    return parts.join('');
  }).join('');

  return `<!DOCTYPE html><html lang="zh-CN"><head><title>${escapeXml(title)}</title><style>
body{font-family:system-ui,-apple-system,sans-serif;margin:20px;color:#0f172a;background:#fff}
h1{font-size:18px;margin:0 0 12px}
.grid{display:grid;gap:14px}
.card{border:1px solid #cbd5e1;border-radius:8px;padding:12px;page-break-inside:avoid}
.card h2{font-size:14px;margin:0 0 6px}
.sub{font-size:11px;color:#64748b;margin:0 0 8px}
.card img{max-width:100%;height:auto;display:block;margin:6px 0}
.kpi{display:flex;align-items:baseline;gap:10px;margin:8px 0}
.kpi strong{font-size:26px;color:#1d4ed8}
table{width:100%;border-collapse:collapse;font-size:11px;margin-top:8px}
th,td{border:1px solid #cbd5e1;padding:4px 6px;text-align:left}
th{background:#f1f5f9}
</style></head><body><h1>${escapeXml(title)}</h1><div class="grid">${blocks}</div></body></html>`;
}

function clampGridW(w: number): number {
  return Math.min(12, Math.max(3, Math.round(w)));
}

function clampGridH(h: number): number {
  return Math.min(10, Math.max(2, Math.round(h)));
}

function defaultLayoutForCharts(charts: DbBiChartConfig[], prev?: DbBiLayoutItem[]): DbBiLayoutItem[] {
  const byId = new Map((prev ?? []).map((item) => [item.chartId, item]));
  return charts.map((c, idx) => {
    const existing = byId.get(c.id);
    if (existing) {
      return {
        ...existing,
        w: clampGridW(existing.w),
        h: clampGridH(existing.h),
        minW: existing.minW ?? 3,
        minH: existing.minH ?? 2,
      };
    }
    const defaultW = c.chartType === 'kpi' || c.chartType === 'gauge' ? 4 : 6;
    const defaultH = c.chartType === 'kpi' ? 2 : 4;
    return {
      chartId: c.id,
      x: (idx % 2) * 6,
      y: Math.floor(idx / 2) * 4,
      w: defaultW,
      h: defaultH,
      minW: 3,
      minH: 2,
    };
  });
}

function repackGridLayout(charts: DbBiChartConfig[], prev?: DbBiLayoutItem[]): DbBiLayoutItem[] {
  const base = defaultLayoutForCharts(charts, prev);
  let curX = 0;
  let curY = 0;
  let rowMaxH = 0;
  return base.map((item) => {
    const w = clampGridW(item.w);
    const h = clampGridH(item.h);
    if (curX + w > 12) {
      curX = 0;
      curY += rowMaxH;
      rowMaxH = 0;
    }
    const placed: DbBiLayoutItem = { ...item, x: curX, y: curY, w, h };
    curX += w;
    rowMaxH = Math.max(rowMaxH, h);
    return placed;
  });
}

export function normalizeDashboardPages(dash: DbBiDashboard): DbBiDashboardPage[] {
  if (Array.isArray(dash.pages) && dash.pages.length > 0) {
    return dash.pages.map((p, idx) => ({
      id: p.id || `page-${idx + 1}`,
      title: p.title?.trim() || `页面 ${idx + 1}`,
      charts: p.charts ?? [],
      filters: p.filters ?? [],
      layout: {
        columns: p.layout?.columns ?? 12,
        rowHeight: p.layout?.rowHeight ?? 68,
        items: defaultLayoutForCharts(p.charts ?? [], p.layout?.items),
      },
    }));
  }
  return [{
    id: 'page-1',
    title: '页面 1',
    charts: dash.charts ?? [],
    filters: dash.filters ?? [],
    layout: {
      columns: dash.layout?.columns ?? 12,
      rowHeight: dash.layout?.rowHeight ?? 68,
      items: defaultLayoutForCharts(dash.charts ?? [], dash.layout?.items),
    },
  }];
}

function buildSyncedDashboard(dash: DbBiDashboard, nextPages: DbBiDashboardPage[]): DbBiDashboard {
  const normalizedPages: DbBiDashboardPage[] = (nextPages.length > 0 ? nextPages : [{
    id: 'page-1',
    title: '页面 1',
    charts: [],
    filters: [],
    layout: { columns: 12, rowHeight: 68, items: [] },
  }]).map((p, idx) => ({
    id: p.id || makeBiId(`page-${idx + 1}`),
    title: p.title.trim() || `页面 ${idx + 1}`,
    charts: p.charts ?? [],
    filters: p.filters ?? [],
    layout: {
      columns: p.layout?.columns ?? 12,
      rowHeight: p.layout?.rowHeight ?? 68,
      items: defaultLayoutForCharts(p.charts ?? [], p.layout?.items),
    },
  }));
  const first = normalizedPages[0];
  return {
    ...dash,
    layout: first.layout,
    charts: first.charts,
    filters: first.filters ?? [],
    pages: normalizedPages,
  };
}

function CalculatedFieldsEditor({
  title,
  fields,
  inheritedFields,
  onChange,
}: {
  title: string;
  fields: DbBiField[];
  inheritedFields?: DbBiField[];
  onChange: (next: DbBiField[]) => void;
}) {
  const [editingIndex, setEditingIndex] = useState<number | null>(null);
  const [name, setName] = useState('');
  const [expression, setExpression] = useState('');
  const [role, setRole] = useState<'dimension' | 'measure'>('measure');
  const [dataType, setDataType] = useState<DbCanonicalType>('decimal');
  const [formError, setFormError] = useState('');

  const resetForm = () => {
    setEditingIndex(null);
    setName('');
    setExpression('');
    setRole('measure');
    setDataType('decimal');
    setFormError('');
  };

  const handleSaveField = () => {
    const cleanName = name.trim();
    const cleanExpr = expression.trim();
    if (!cleanName || !CALC_FIELD_NAME_RE.test(cleanName)) {
      setFormError('请输入合法的计算字段名（字母、数字、下划线或中文，不能以数字开头）。');
      return;
    }
    if (!cleanExpr) {
      setFormError('请输入计算表达式，例如 revenue - cost。');
      return;
    }
    if (CALC_FIELD_FORBIDDEN_RE.test(cleanExpr)) {
      setFormError('计算表达式仅允许只读算术与函数表达式，禁止分号或写操作关键字。');
      return;
    }
    const nextField: DbBiField = {
      name: cleanName,
      dataType,
      role,
      expression: cleanExpr,
    };
    const nextList = [...fields];
    if (editingIndex !== null && editingIndex >= 0 && editingIndex < nextList.length) {
      nextList[editingIndex] = nextField;
    } else {
      const existingIdx = nextList.findIndex((f) => f.name.toLowerCase() === cleanName.toLowerCase());
      if (existingIdx >= 0) nextList[existingIdx] = nextField;
      else nextList.push(nextField);
    }
    onChange(nextList);
    resetForm();
  };

  return (
    <div
      className="db-bi-calc-editor"
      aria-label={title}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        padding: 10,
        border: '1px solid var(--divider)',
        borderRadius: 6,
        background: 'var(--surface-raised)',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
        <strong style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: '0.82rem' }}>
          <Calculator size={13} aria-hidden="true" />
          <span>{title} ({fields.length})</span>
        </strong>
        <small style={{ color: 'var(--muted)', fontSize: '0.72rem' }}>支持算术、ROUND、CONCAT、COALESCE 等只读表达式并随 SQL 下推</small>
      </div>

      {inheritedFields && inheritedFields.length > 0 && (
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
          <small style={{ color: 'var(--muted)', fontSize: '0.72rem' }}>数据源已继承：</small>
          {inheritedFields.map((f) => (
            <span key={f.name} className="db-pubsub-chip">
              <code>{f.name}</code> = <code>{f.expression}</code>
            </span>
          ))}
        </div>
      )}

      {fields.length > 0 && (
        <ul className="db-simple-list" style={{ margin: 0 }}>
          {fields.map((f, idx) => (
            <li key={`${f.name}-${idx}`} className="db-simple-row" style={{ gap: 6 }}>
              <div style={{ flex: 1, minWidth: 0, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                <code>{f.name}</code>
                <span style={{ color: 'var(--muted)' }}>=</span>
                <code style={{ wordBreak: 'break-all' }}>{f.expression}</code>
                <Badge tone={f.role === 'dimension' ? 'info' : 'good'}>
                  {f.role === 'dimension' ? '维度' : '度量'} · {f.dataType}
                </Badge>
              </div>
              <button
                type="button"
                className="db-icon-btn"
                aria-label={`编辑计算字段 ${f.name}`}
                onClick={() => {
                  setEditingIndex(idx);
                  setName(f.name);
                  setExpression(f.expression ?? '');
                  setRole(f.role === 'dimension' ? 'dimension' : 'measure');
                  setDataType(f.dataType);
                  setFormError('');
                }}
              >
                <Edit3 size={11} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="db-icon-btn"
                aria-label={`删除计算字段 ${f.name}`}
                onClick={() => {
                  onChange(fields.filter((_, i) => i !== idx));
                  if (editingIndex === idx) resetForm();
                }}
              >
                <Trash2 size={11} aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, alignItems: 'center' }}>
        <small style={{ color: 'var(--muted)', fontSize: '0.72rem' }}>快捷模板：</small>
        {CALCULATED_FIELD_TEMPLATES.map((tpl) => (
          <button
            key={tpl.name}
            type="button"
            className="db-bi-dim-chip"
            onClick={() => {
              if (!name.trim()) setName(tpl.name);
              setExpression(tpl.expression);
              setRole(tpl.role);
              setDataType(tpl.dataType);
              setFormError('');
            }}
          >
            {tpl.label}
          </button>
        ))}
      </div>

      <div className="rd-fields" style={{ gap: 6 }}>
        <label>
          字段名
          <input
            aria-label="计算字段名称"
            className="db-mini-input"
            placeholder="如：profit"
            value={name}
            onChange={(e) => { setName(e.currentTarget.value); setFormError(''); }}
          />
        </label>
        <label>
          计算表达式
          <input
            aria-label="计算字段表达式"
            className="db-mini-input rd-w-mono"
            placeholder="如：revenue - cost"
            value={expression}
            onChange={(e) => { setExpression(e.currentTarget.value); setFormError(''); }}
          />
        </label>
        <label>
          角色
          <select aria-label="计算字段角色" className="db-tb-select" value={role} onChange={(e) => setRole(e.currentTarget.value as 'dimension' | 'measure')}>
            <option value="measure">度量 (Measure)</option>
            <option value="dimension">维度 (Dimension)</option>
          </select>
        </label>
        <label>
          类型
          <select aria-label="计算字段类型" className="db-tb-select" value={dataType} onChange={(e) => setDataType(e.currentTarget.value as DbCanonicalType)}>
            <option value="decimal">小数 (decimal)</option>
            <option value="int">整数 (int)</option>
            <option value="float">浮点 (float)</option>
            <option value="string">文本 (string)</option>
          </select>
        </label>
      </div>

      {formError && <small style={{ color: 'var(--error, #ef4444)', fontSize: '0.74rem' }}>{formError}</small>}

      <div className="db-toolbar-group">
        <button type="button" className="db-tb-btn" onClick={handleSaveField}>
          <Plus size={12} aria-hidden="true" />
          <span>{editingIndex !== null ? '更新计算字段' : '添加计算字段'}</span>
        </button>
        {editingIndex !== null && (
          <button type="button" className="db-tb-btn" onClick={resetForm}>取消编辑</button>
        )}
      </div>
    </div>
  );
}

export interface DbBiDashboardPaneProps {
  api: Bridge;
  connections: DbConnection[];
  initialWorkspaceId?: string;
  initialDashboardId?: string;
  sqlSeed?: DbBiSeedFromSql;
  onDashboardsChanged?: (dashboards: DbBiDashboard[]) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface CrossFilterState {
  sourceChartId: string;
  field: string;
  value: string;
}

export function DbBiDashboardPane({
  api,
  connections,
  initialWorkspaceId,
  initialDashboardId,
  sqlSeed,
  onDashboardsChanged,
  onLog,
}: DbBiDashboardPaneProps) {
  const relationalConns = useMemo(
    () => connections.filter((c) => getEngineMeta(c.engine).isRelational),
    [connections],
  );

  const [isLightTheme, setIsLightTheme] = useState(
    () => typeof document !== 'undefined' && document.documentElement.dataset.theme === 'light',
  );
  useEffect(() => {
    if (typeof MutationObserver === 'undefined' || typeof document === 'undefined') return;
    const obs = new MutationObserver(() => {
      setIsLightTheme(document.documentElement.dataset.theme === 'light');
    });
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => obs.disconnect();
  }, []);

  const [workspaces, setWorkspaces] = useState<DbBiWorkspace[]>([]);
  const [activeWorkspaceId, setActiveWorkspaceId] = useState(initialWorkspaceId ?? '');
  const [datasources, setDatasources] = useState<DbBiDatasource[]>([]);
  const [dashboards, setDashboards] = useState<DbBiDashboard[]>([]);
  const [activeDashboard, setActiveDashboard] = useState<DbBiDashboard | undefined>();
  const [activePageId, setActivePageId] = useState<string>('');
  const [renamingPageId, setRenamingPageId] = useState<string | null>(null);
  const [renamingPageTitle, setRenamingPageTitle] = useState('');
  const [dashboardDirty, setDashboardDirty] = useState(false);

  const [chartDataMap, setChartDataMap] = useState<Record<string, { loading: boolean; error?: string; result?: DbBiDatasourceQueryResult; preAggregated?: boolean }>>({});
  const [fileTokensByDs, setFileTokensByDs] = useState<Record<string, { token: string; name: string }>>({});
  const [crossFilter, setCrossFilter] = useState<CrossFilterState>();
  const [presentationMode, setPresentationMode] = useState(false);
  const [autoRefreshSec, setAutoRefreshSec] = useState<0 | 15 | 30 | 60>(0);
  const [dragChartId, setDragChartId] = useState<string>();
  const [dragOverChartId, setDragOverChartId] = useState<string>();
  const [resizingChartId, setResizingChartId] = useState<string>();

  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  // Global filter input bar
  const [newFilterField, setNewFilterField] = useState('');
  const [newFilterOp, setNewFilterOp] = useState<DbBiFilterOperator>('eq');
  const [newFilterVal, setNewFilterVal] = useState('');

  // Workspace modal
  const [wsModalOpen, setWsModalOpen] = useState(false);
  const [wsName, setWsName] = useState('');
  const [wsDesc, setWsDesc] = useState('');

  // Datasource modal
  const [dsModalOpen, setDsModalOpen] = useState(false);
  const [dsDraftId, setDsDraftId] = useState<string>();
  const [dsName, setDsName] = useState('');
  const [dsType, setDsType] = useState<DbBiSourceType>('db_query');
  const [dsConnId, setDsConnId] = useState(relationalConns[0]?.id ?? '');
  const [dsDatabase, setDsDatabase] = useState(relationalConns[0]?.databaseName ?? '');
  const [dsSql, setDsSql] = useState('SELECT category, SUM(amount) AS total_amount FROM orders GROUP BY category');
  const [dsTable, setDsTable] = useState('');
  const [dsFileToken, setDsFileToken] = useState('');
  const [dsFileName, setDsFileName] = useState('');
  const [dsFields, setDsFields] = useState<DbBiField[]>([]);
  const [dsPreviewRows, setDsPreviewRows] = useState<unknown[][]>([]);
  const [dsPreviewBusy, setDsPreviewBusy] = useState(false);

  // Chart modal
  const [chartModalOpen, setChartModalOpen] = useState(false);
  const [chartDraft, setChartDraft] = useState<DbBiChartConfig>();
  const [chartYFieldsText, setChartYFieldsText] = useState('');
  const [chartY2FieldsText, setChartY2FieldsText] = useState('');
  const [chartPivotRowsText, setChartPivotRowsText] = useState('');
  const [chartPivotColsText, setChartPivotColsText] = useState('');

  // SQL seed state
  const [activeSqlSeed, setActiveSqlSeed] = useState<DbBiSeedFromSql>();
  const lastSeedNonce = useRef(0);
  const chartExportGettersRef = useRef<Map<string, () => string>>(new Map());
  const gridContainerRef = useRef<HTMLDivElement>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => () => {
    resizeCleanupRef.current?.();
    resizeCleanupRef.current = null;
  }, []);

  const dashboardPages = useMemo(
    () => (activeDashboard ? normalizeDashboardPages(activeDashboard) : []),
    [activeDashboard],
  );
  const activePage = useMemo(
    () => dashboardPages.find((p) => p.id === activePageId) ?? dashboardPages[0],
    [activePageId, dashboardPages],
  );

  useEffect(() => {
    if (!activeDashboard) {
      if (activePageId) setActivePageId('');
      return;
    }
    const pages = normalizeDashboardPages(activeDashboard);
    if (!pages.some((p) => p.id === activePageId)) {
      setActivePageId(pages[0].id);
    }
  }, [activeDashboard, activePageId]);

  const selectDashboard = useCallback((dash: DbBiDashboard | undefined) => {
    setActiveDashboard(dash);
    setActivePageId(dash ? normalizeDashboardPages(dash)[0].id : '');
    setRenamingPageId(null);
    setCrossFilter(undefined);
  }, []);

  const registerChartExporter = useCallback((chartId: string, getter: (() => string) | undefined) => {
    if (getter) chartExportGettersRef.current.set(chartId, getter);
    else chartExportGettersRef.current.delete(chartId);
  }, []);

  const onDashboardsChangedRef = useRef(onDashboardsChanged);
  onDashboardsChangedRef.current = onDashboardsChanged;

  const loadWorkspaceChildren = useCallback(async (wsId: string) => {
    try {
      const [dsRes, dashRes] = await Promise.all([
        api.call('db.bi.datasource.list', wsId ? { workspaceId: wsId } : {}).catch(() => ({ datasources: [] as DbBiDatasource[] })),
        api.call('db.bi.dashboard.list', wsId ? { workspaceId: wsId } : {}).catch(() => ({ dashboards: [] as DbBiDashboard[] })),
      ]);
      const nextDs = dsRes?.datasources ?? [];
      const nextDash = dashRes?.dashboards ?? [];
      setDatasources((prev) => {
        const seeds = prev.filter((d) => d.id.startsWith('seed-ds-'));
        return [...seeds, ...nextDs];
      });
      setDashboards(nextDash);
      onDashboardsChangedRef.current?.(nextDash);
      return { datasources: nextDs, dashboards: nextDash };
    } catch (cause) {
      setError(faultText(cause));
      return { datasources: [] as DbBiDatasource[], dashboards: [] as DbBiDashboard[] };
    }
  }, [api]);

  const loadAllWorkspaces = useCallback(async () => {
    try {
      const res = await api.call('db.bi.workspace.list', {});
      const list = res?.workspaces ?? [];
      setWorkspaces(list);
      const chosenWsId = initialWorkspaceId && list.some((w) => w.id === initialWorkspaceId)
        ? initialWorkspaceId
        : activeWorkspaceId && list.some((w) => w.id === activeWorkspaceId)
          ? activeWorkspaceId
          : list[0]?.id ?? '';
      setActiveWorkspaceId(chosenWsId);
      const { dashboards: nextDash } = await loadWorkspaceChildren(chosenWsId);
      if (initialDashboardId) {
        try {
          const got = await api.call('db.bi.dashboard.get', { id: initialDashboardId });
          if (got?.dashboard) selectDashboard(got.dashboard);
        } catch {
          const found = nextDash.find((d) => d.id === initialDashboardId);
          if (found) selectDashboard(found);
        }
      } else if (nextDash.length > 0) {
        setActiveDashboard((prev) => prev ?? nextDash[0]);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }, [activeWorkspaceId, api, initialDashboardId, initialWorkspaceId, loadWorkspaceChildren, selectDashboard]);

  useEffect(() => {
    void loadAllWorkspaces();
  }, [initialDashboardId, initialWorkspaceId]);

  // Handle SQL editor one-click "生成图表" handoff
  useEffect(() => {
    if (!sqlSeed || sqlSeed.nonce === lastSeedNonce.current) return;
    lastSeedNonce.current = sqlSeed.nonce;
    setActiveSqlSeed(sqlSeed);
    const inferredFields: DbBiField[] = sqlSeed.columns.map((c) => ({
      name: c.name,
      dataType: c.canonicalType,
      role: NUMERIC_CANONICAL_TYPES.has(c.canonicalType) ? 'measure' : 'dimension',
    }));
    const dimCol = inferredFields.find((f) => f.role === 'dimension')?.name ?? inferredFields[0]?.name ?? '';
    const measureCol = inferredFields.find((f) => f.role === 'measure')?.name ?? inferredFields[1]?.name ?? inferredFields[0]?.name ?? '';
    const seedDsId = `seed-ds-${sqlSeed.nonce}`;
    const seedChartId = `seed-chart-${sqlSeed.nonce}`;
    const now = new Date().toISOString();

    const tempDs: DbBiDatasource = {
      id: seedDsId,
      workspaceId: activeWorkspaceId || 'ws-temp',
      name: sqlSeed.title || 'SQL 查询数据源',
      sourceType: 'db_query',
      connectionId: sqlSeed.connectionId,
      querySpec: {
        ...(sqlSeed.database ? { database: sqlSeed.database } : {}),
        ...(sqlSeed.schema ? { schema: sqlSeed.schema } : {}),
        sql: sqlSeed.sql,
      },
      fields: inferredFields,
      createdAt: now,
      updatedAt: now,
    };
    const seedChartType: DbBiChartType = measureCol && dimCol && measureCol !== dimCol ? 'bar' : 'table';
    const tempChart: DbBiChartConfig = {
      id: seedChartId,
      title: sqlSeed.title || 'SQL 结果可视化',
      chartType: seedChartType,
      datasourceId: seedDsId,
      xField: dimCol,
      yFields: measureCol ? [measureCol] : [],
      ...(seedChartType === 'bar' && dimCol ? { groupBy: [dimCol] } : {}),
      ...(seedChartType === 'bar' && measureCol ? { aggregations: [{ field: measureCol, op: 'sum', alias: measureCol }] } : {}),
      showLegend: true,
    };

    setDatasources((prev) => [tempDs, ...prev.filter((d) => d.id !== seedDsId)]);
    setChartDataMap((prev) => ({
      ...prev,
      [seedChartId]: {
        loading: false,
        preAggregated: false,
        result: {
          columns: sqlSeed.columns,
          rows: sqlSeed.rows.map((r) => r.map((v) => (v === null ? null : typeof v === 'number' || typeof v === 'boolean' ? v : cellToPlainText(v)))),
          truncated: false,
          elapsedMs: 0,
        },
      },
    }));
    setActiveDashboard((prev) => {
      if (prev) {
        const pages = normalizeDashboardPages(prev);
        const targetId = pages.some((p) => p.id === activePageId) ? activePageId : pages[0].id;
        const nextPages = pages.map((p) => {
          if (p.id !== targetId) return p;
          const nextCharts = [...(p.charts ?? []), tempChart];
          return {
            ...p,
            charts: nextCharts,
            layout: {
              columns: 12,
              rowHeight: 68,
              items: defaultLayoutForCharts(nextCharts, p.layout?.items),
            },
          };
        });
        return buildSyncedDashboard(prev, nextPages);
      }
      const firstPage: DbBiDashboardPage = {
        id: 'page-1',
        title: '页面 1',
        charts: [tempChart],
        filters: [],
        layout: { columns: 12, rowHeight: 68, items: defaultLayoutForCharts([tempChart]) },
      };
      return {
        id: '',
        workspaceId: activeWorkspaceId,
        name: sqlSeed.title || 'SQL 即席分析仪表板',
        charts: [tempChart],
        filters: [],
        layout: firstPage.layout,
        pages: [firstPage],
        createdAt: now,
        updatedAt: now,
      };
    });
    setDashboardDirty(true);
    setNotice(`已从 SQL 结果集导入 ${sqlSeed.rows.length} 行数据（${sqlSeed.columns.length} 列）并自动生成图表。`);
  }, [activeWorkspaceId, sqlSeed]);

  const queryChart = useCallback(async (
    chart: DbBiChartConfig,
    dsList: DbBiDatasource[],
    globalFilters: DbBiFilter[],
    activeCrossFilter?: CrossFilterState,
  ) => {
    const ds = dsList.find((d) => d.id === chart.datasourceId);
    if (!ds) return;
    // Skip RPC for in-memory SQL seed datasource before persistence
    if (ds.id.startsWith('seed-ds-')) return;

    const chartCalcFields = getChartCalculatedFields(chart);
    const mergedFilters: DbBiFilter[] = [
      ...(globalFilters ?? []),
      ...(chart.filters ?? []),
    ];
    if (
      activeCrossFilter
      && activeCrossFilter.sourceChartId !== chart.id
      && datasourceHasField(ds, activeCrossFilter.field, chartCalcFields)
    ) {
      mergedFilters.push({
        field: activeCrossFilter.field,
        operator: 'eq',
        value: activeCrossFilter.value,
      });
    }

    const plan = buildBiChartQueryPlan(chart, ds);

    setChartDataMap((prev) => ({
      ...prev,
      [chart.id]: { ...prev[chart.id], loading: true, error: undefined },
    }));
    try {
      const localToken = ds.sourceType === 'local_file' ? fileTokensByDs[ds.id]?.token : undefined;
      const res = await api.call('db.bi.datasource.query', {
        datasourceId: ds.id,
        ...(ds.connectionId ? { connectionId: ds.connectionId } : {}),
        ...(ds.querySpec?.database ? { database: ds.querySpec.database } : {}),
        ...(ds.querySpec?.schema ? { schema: ds.querySpec.schema } : {}),
        sourceType: ds.sourceType,
        ...(ds.querySpec?.sql ? { sql: ds.querySpec.sql } : {}),
        ...(ds.querySpec?.table ? { table: ds.querySpec.table } : {}),
        ...(localToken ? { fileToken: localToken } : {}),
        ...(mergedFilters.length > 0 ? { filters: mergedFilters } : {}),
        ...(plan.aggregations && plan.aggregations.length > 0 ? { aggregations: plan.aggregations } : {}),
        ...(plan.groupBy && plan.groupBy.length > 0 ? { groupBy: plan.groupBy } : {}),
        ...(plan.calculatedFields && plan.calculatedFields.length > 0 ? { calculatedFields: plan.calculatedFields } : {}),
        pushdownGroupBy: plan.pushdownGroupBy ?? true,
        limit: chart.limit ?? 1000,
      });
      setChartDataMap((prev) => ({
        ...prev,
        [chart.id]: { loading: false, result: res, preAggregated: plan.preAggregated },
      }));
    } catch (cause) {
      setChartDataMap((prev) => ({
        ...prev,
        [chart.id]: { loading: false, error: faultText(cause), preAggregated: false },
      }));
    }
  }, [api, fileTokensByDs]);

  const refreshDashboardCharts = useCallback((
    dash: DbBiDashboard | undefined,
    activeLinkFilter: CrossFilterState | undefined = crossFilter,
    targetPageId: string = activePageId,
  ) => {
    if (!dash) return;
    const pages = normalizeDashboardPages(dash);
    const page = pages.find((p) => p.id === targetPageId) ?? pages[0];
    if (!page) return;
    for (const chart of page.charts ?? []) {
      void queryChart(chart, datasources, page.filters ?? [], activeLinkFilter);
    }
  }, [activePageId, crossFilter, datasources, queryChart]);

  // Query charts when activeDashboard / activePage or referenced calculatedFields change
  const activePageCalcDigest = useMemo(() => {
    if (!activePage) return '';
    const referencedDsIds = new Set((activePage.charts ?? []).map((c) => c.datasourceId));
    return datasources
      .filter((d) => referencedDsIds.has(d.id))
      .map((d) => ({
        id: d.id,
        calc: (d.fields ?? [])
          .filter((f) => Boolean(f.expression?.trim()))
          .map((f) => `${f.name}:${f.expression}`),
      }));
  }, [activePage, datasources]);

  const activeDashboardKey = activeDashboard && activePage
    ? `${activeDashboard.id}:${activePage.id}:${JSON.stringify((activePage.charts ?? []).map((c) => ({
      id: c.id,
      chartType: c.chartType,
      datasourceId: c.datasourceId,
      xField: c.xField,
      yFields: c.yFields,
      y2Fields: c.y2Fields,
      sizeField: c.sizeField,
      valueField: c.valueField,
      categoryField: c.categoryField,
      seriesField: c.seriesField,
      pivotRows: c.pivotRows,
      pivotCols: c.pivotCols,
      kpiCompareField: c.kpiCompareField,
      groupBy: c.groupBy,
      aggregations: c.aggregations,
      filters: c.filters,
      limit: c.limit,
      calc: c.options?.[CHART_CALC_FIELDS_OPTION_KEY],
    })))}:${JSON.stringify(activePage.filters ?? [])}:${JSON.stringify(activePageCalcDigest)}`
    : '';
  useEffect(() => {
    if (!activeDashboard || !activePage) return;
    refreshDashboardCharts(activeDashboard, crossFilter, activePage.id);
  }, [activeDashboardKey, crossFilter]);

  // Auto-refresh interval with guaranteed unmount cleanup
  useEffect(() => {
    if (autoRefreshSec <= 0 || !activeDashboard) return;
    const timer = window.setInterval(() => {
      refreshDashboardCharts(activeDashboard, crossFilter, activePage?.id ?? '');
    }, autoRefreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [activeDashboard, activePage?.id, autoRefreshSec, crossFilter, refreshDashboardCharts]);

  // ESC exits presentation mode
  useEffect(() => {
    if (!presentationMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setPresentationMode(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [presentationMode]);

  async function handleSaveWorkspace(e: React.FormEvent) {
    e.preventDefault();
    if (!wsName.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.call('db.bi.workspace.save', {
        workspace: {
          name: wsName.trim(),
          ...(wsDesc.trim() ? { description: wsDesc.trim() } : {}),
        },
      });
      setWsModalOpen(false);
      setWsName('');
      setWsDesc('');
      const ws = res.workspace;
      setWorkspaces((prev) => [ws, ...prev.filter((w) => w.id !== ws.id)]);
      setActiveWorkspaceId(ws.id);
      await loadWorkspaceChildren(ws.id);
      setNotice(`已创建 BI 工作区「${ws.name}」。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function ensureActiveWorkspace(): Promise<string> {
    if (activeWorkspaceId && workspaces.some((w) => w.id === activeWorkspaceId)) {
      return activeWorkspaceId;
    }
    const created = await api.call('db.bi.workspace.save', {
      workspace: { name: '默认分析工作区', description: 'RelayDock BI 工作区' },
    });
    setWorkspaces((prev) => [created.workspace, ...prev]);
    setActiveWorkspaceId(created.workspace.id);
    return created.workspace.id;
  }

  async function handlePickLocalDataFile() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbDataImport' });
      if (picked) {
        setDsFileToken(picked.token);
        setDsFileName(picked.name);
        if (!dsName.trim()) setDsName(picked.name);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handlePreviewDatasource() {
    setDsPreviewBusy(true);
    setError('');
    try {
      const existingCalc = dsFields.filter((f) => Boolean(f.expression?.trim()));
      const res = await api.call('db.bi.datasource.query', {
        sourceType: dsType,
        ...(dsType !== 'local_file' && dsConnId ? { connectionId: dsConnId } : {}),
        ...(dsType !== 'local_file' && dsDatabase.trim() ? { database: dsDatabase.trim() } : {}),
        ...(dsType === 'db_query' ? { sql: dsSql } : {}),
        ...(dsType === 'db_table' ? { table: dsTable.trim() } : {}),
        ...(dsType === 'local_file' && dsFileToken ? { fileToken: dsFileToken } : {}),
        ...(existingCalc.length > 0 ? { calculatedFields: existingCalc } : {}),
        pushdownGroupBy: true,
        limit: 50,
      });
      const calcNames = new Set(existingCalc.map((f) => f.name.trim().toLowerCase()));
      const inferredBase: DbBiField[] = (res.columns ?? [])
        .filter((c) => !calcNames.has(c.name.trim().toLowerCase()))
        .map((c) => ({
          name: c.name,
          dataType: c.canonicalType,
          role: NUMERIC_CANONICAL_TYPES.has(c.canonicalType) ? 'measure' : 'dimension',
        }));
      const mergedFields = [...inferredBase, ...existingCalc];
      setDsFields(mergedFields);
      setDsPreviewRows(res.rows ?? []);
      setNotice(`只读预览成功：返回 ${(res.rows ?? []).length} 行、${mergedFields.length} 个字段（${res.elapsedMs} ms${res.pushedDown ? ' · SQL 下推加速' : ''}）。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setDsPreviewBusy(false);
    }
  }

  async function handleSaveDatasource(e: React.FormEvent) {
    e.preventDefault();
    if (!dsName.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      const wsId = await ensureActiveWorkspace();
      const draft: DbBiDatasourceDraft = {
        ...(dsDraftId ? { id: dsDraftId } : {}),
        workspaceId: wsId,
        name: dsName.trim(),
        sourceType: dsType,
        ...(dsType !== 'local_file' && dsConnId ? { connectionId: dsConnId } : {}),
        querySpec: {
          ...(dsType !== 'local_file' && dsDatabase.trim() ? { database: dsDatabase.trim() } : {}),
          ...(dsType === 'db_query' ? { sql: dsSql } : {}),
          ...(dsType === 'db_table' ? { table: dsTable.trim() } : {}),
          ...(dsType === 'local_file' ? { hasHeader: true } : {}),
        },
        ...(dsDraftId || dsFields.length > 0 ? { fields: dsFields } : {}),
      };
      const res = await api.call('db.bi.datasource.save', { datasource: draft });
      const savedDs = res.datasource;
      if (dsType === 'local_file' && dsFileToken) {
        setFileTokensByDs((prev) => ({ ...prev, [savedDs.id]: { token: dsFileToken, name: dsFileName } }));
      }
      setDatasources((prev) => [savedDs, ...prev.filter((d) => d.id !== savedDs.id)]);
      setDsModalOpen(false);
      setNotice(`已保存数据源「${savedDs.name}」。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handlePersistSqlSeed() {
    if (!activeDashboard || busy) return;
    const pages = normalizeDashboardPages(activeDashboard);
    const seedIds = Array.from(new Set([
      ...pages.flatMap((p) => (p.charts ?? []).map((c) => c.datasourceId)).filter((id) => id.startsWith('seed-ds-')),
      ...(activeSqlSeed ? [`seed-ds-${activeSqlSeed.nonce}`] : []),
    ]));
    if (seedIds.length === 0) return;

    setBusy(true);
    setError('');
    try {
      const wsId = await ensureActiveWorkspace();
      const idMap = new Map<string, string>();
      const savedRealDsList: DbBiDatasource[] = [];

      for (const seedDsId of seedIds) {
        const seedDs = datasources.find((d) => d.id === seedDsId);
        const matchesActiveSeed = activeSqlSeed && `seed-ds-${activeSqlSeed.nonce}` === seedDsId;
        const seedSource = matchesActiveSeed ? activeSqlSeed : undefined;
        const savedDsRes = await api.call('db.bi.datasource.save', {
          datasource: {
            workspaceId: wsId,
            name: seedDs?.name || seedSource?.title || 'SQL 结果数据源',
            sourceType: seedDs?.sourceType || 'db_query',
            ...(seedDs?.connectionId || seedSource?.connectionId ? { connectionId: seedDs?.connectionId || seedSource?.connectionId } : {}),
            querySpec: seedDs?.querySpec ?? {
              ...(seedSource?.database ? { database: seedSource.database } : {}),
              ...(seedSource?.schema ? { schema: seedSource.schema } : {}),
              ...(seedSource?.sql ? { sql: seedSource.sql } : {}),
            },
            fields: seedDs?.fields ?? [],
          },
        });
        idMap.set(seedDsId, savedDsRes.datasource.id);
        savedRealDsList.push(savedDsRes.datasource);
      }

      const remappedPages: DbBiDashboardPage[] = pages.map((p) => {
        const updatedCharts = (p.charts ?? []).map((c) => {
          const mappedId = idMap.get(c.datasourceId);
          return mappedId ? { ...c, datasourceId: mappedId } : c;
        });
        return {
          ...p,
          charts: updatedCharts,
          layout: {
            columns: p.layout?.columns ?? 12,
            rowHeight: p.layout?.rowHeight ?? 68,
            items: defaultLayoutForCharts(updatedCharts, p.layout?.items),
          },
        };
      });
      const synced = buildSyncedDashboard(activeDashboard, remappedPages);
      const savedDashRes = await api.call('db.bi.dashboard.save', {
        dashboard: {
          ...(activeDashboard.id ? { id: activeDashboard.id } : {}),
          workspaceId: wsId,
          name: activeDashboard.name.trim() || 'SQL 即席分析仪表板',
          charts: synced.charts,
          filters: synced.filters,
          layout: synced.layout,
          pages: synced.pages,
        },
      });
      const persistedSeedSet = new Set(seedIds);
      const savedRealIds = new Set(savedRealDsList.map((d) => d.id));
      setDatasources((prev) => [
        ...savedRealDsList,
        ...prev.filter((d) => !persistedSeedSet.has(d.id) && !savedRealIds.has(d.id)),
      ]);
      const savedDashboard = savedDashRes.dashboard.pages && savedDashRes.dashboard.pages.length > 0
        ? savedDashRes.dashboard
        : { ...savedDashRes.dashboard, pages: synced.pages };
      const nextDashboards = [savedDashboard, ...dashboards.filter((d) => d.id !== savedDashboard.id)];
      setActiveDashboard(savedDashboard);
      setDashboards(nextDashboards);
      onDashboardsChanged?.(nextDashboards);
      setActiveSqlSeed(undefined);
      setDashboardDirty(false);
      setNotice(`已保存 SQL 数据源与仪表板「${savedDashboard.name}」。`);
      onLog?.('success', 'BI 仪表板', `保存 SQL 数据源与仪表板「${savedDashboard.name}」`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleCreateDashboard() {
    setError('');
    try {
      const wsId = await ensureActiveWorkspace();
      const firstPage: DbBiDashboardPage = {
        id: 'page-1',
        title: '页面 1',
        layout: { columns: 12, rowHeight: 68, items: [] },
        charts: [],
        filters: [],
      };
      const res = await api.call('db.bi.dashboard.save', {
        dashboard: {
          workspaceId: wsId,
          name: `分析仪表板 ${dashboards.length + 1}`,
          layout: firstPage.layout,
          charts: [],
          filters: [],
          pages: [firstPage],
        },
      });
      const next = [res.dashboard, ...dashboards.filter((d) => d.id !== res.dashboard.id)];
      setDashboards(next);
      onDashboardsChanged?.(next);
      selectDashboard(res.dashboard);
      setDashboardDirty(false);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleSaveDashboard() {
    if (!activeDashboard || busy) return;
    const pages = normalizeDashboardPages(activeDashboard);
    if (pages.some((p) => (p.charts ?? []).some((c) => c.datasourceId.startsWith('seed-ds-')))) {
      await handlePersistSqlSeed();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const wsId = await ensureActiveWorkspace();
      const synced = buildSyncedDashboard(activeDashboard, pages);
      const draft: DbBiDashboardDraft = {
        ...(activeDashboard.id ? { id: activeDashboard.id } : {}),
        workspaceId: wsId,
        name: activeDashboard.name.trim() || '未命名仪表板',
        charts: synced.charts,
        filters: synced.filters,
        layout: synced.layout,
        pages: synced.pages,
      };
      const res = await api.call('db.bi.dashboard.save', { dashboard: draft });
      const savedDashboard = res.dashboard.pages && res.dashboard.pages.length > 0
        ? res.dashboard
        : { ...res.dashboard, pages: synced.pages };
      const next = [savedDashboard, ...dashboards.filter((d) => d.id !== savedDashboard.id)];
      setDashboards(next);
      onDashboardsChanged?.(next);
      setActiveDashboard(savedDashboard);
      setDashboardDirty(false);
      setNotice(`已保存仪表板「${savedDashboard.name}」（共 ${(savedDashboard.pages ?? []).length} 页）。`);
      onLog?.('success', 'BI 仪表板', `保存仪表板「${savedDashboard.name}」`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteDashboard(id: string) {
    try {
      await api.call('db.bi.dashboard.delete', { id });
      const next = dashboards.filter((d) => d.id !== id);
      setDashboards(next);
      onDashboardsChanged?.(next);
      if (activeDashboard?.id === id) selectDashboard(next[0]);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function mutateDashboard(updater: (dash: DbBiDashboard) => DbBiDashboard) {
    setActiveDashboard((prev) => (prev ? updater(prev) : prev));
    setDashboardDirty(true);
  }

  function mutateActivePage(updater: (page: DbBiDashboardPage) => DbBiDashboardPage) {
    setActiveDashboard((prev) => {
      if (!prev) return prev;
      const pages = normalizeDashboardPages(prev);
      const targetId = pages.some((p) => p.id === activePageId) ? activePageId : pages[0].id;
      const nextPages = pages.map((p) => (p.id === targetId ? updater(p) : p));
      return buildSyncedDashboard(prev, nextPages);
    });
    setDashboardDirty(true);
  }

  // Multi-page workbook operations
  function handleAddPage() {
    if (!activeDashboard) return;
    const pages = normalizeDashboardPages(activeDashboard);
    const newPage: DbBiDashboardPage = {
      id: makeBiId('page'),
      title: `页面 ${pages.length + 1}`,
      layout: { columns: 12, rowHeight: 68, items: [] },
      charts: [],
      filters: [],
    };
    setActiveDashboard(buildSyncedDashboard(activeDashboard, [...pages, newPage]));
    setActivePageId(newPage.id);
    setRenamingPageId(null);
    setCrossFilter(undefined);
    setDashboardDirty(true);
  }

  function handleDuplicatePage() {
    if (!activeDashboard || !activePage) return;
    const pages = normalizeDashboardPages(activeDashboard);
    const chartIdMap = new Map<string, string>();
    const clonedCharts = (activePage.charts ?? []).map((c) => {
      const nextId = makeBiId('chart');
      chartIdMap.set(c.id, nextId);
      return { ...c, id: nextId };
    });
    const clonedItems = (activePage.layout?.items ?? []).map((it) => ({
      ...it,
      chartId: chartIdMap.get(it.chartId) ?? it.chartId,
    }));
    const copyPage: DbBiDashboardPage = {
      id: makeBiId('page'),
      title: `${activePage.title} (副本)`,
      charts: clonedCharts,
      filters: (activePage.filters ?? []).map((f) => ({ ...f, id: makeBiId('flt') })),
      layout: {
        columns: activePage.layout?.columns ?? 12,
        rowHeight: activePage.layout?.rowHeight ?? 68,
        items: defaultLayoutForCharts(clonedCharts, clonedItems),
      },
    };
    const idx = pages.findIndex((p) => p.id === activePage.id);
    const nextPages = [...pages];
    nextPages.splice(idx >= 0 ? idx + 1 : nextPages.length, 0, copyPage);
    setActiveDashboard(buildSyncedDashboard(activeDashboard, nextPages));
    setActivePageId(copyPage.id);
    setRenamingPageId(null);
    setCrossFilter(undefined);
    setDashboardDirty(true);
  }

  function handleStartRenamePage(page: DbBiDashboardPage) {
    setRenamingPageId(page.id);
    setRenamingPageTitle(page.title);
  }

  function handleCommitRenamePage() {
    if (!activeDashboard || !renamingPageId) return;
    const trimmed = renamingPageTitle.trim();
    if (!trimmed) {
      setRenamingPageId(null);
      return;
    }
    const pages = normalizeDashboardPages(activeDashboard);
    const nextPages = pages.map((p) => (p.id === renamingPageId ? { ...p, title: trimmed } : p));
    setActiveDashboard(buildSyncedDashboard(activeDashboard, nextPages));
    setRenamingPageId(null);
    setDashboardDirty(true);
  }

  function handleDeletePage(pageId: string) {
    if (!activeDashboard) return;
    const pages = normalizeDashboardPages(activeDashboard);
    if (pages.length <= 1) return;
    const idx = pages.findIndex((p) => p.id === pageId);
    const nextPages = pages.filter((p) => p.id !== pageId);
    const fallback = nextPages[Math.min(Math.max(0, idx), nextPages.length - 1)];
    setActiveDashboard(buildSyncedDashboard(activeDashboard, nextPages));
    if (activePageId === pageId || !nextPages.some((p) => p.id === activePageId)) {
      setActivePageId(fallback.id);
    }
    if (renamingPageId === pageId) setRenamingPageId(null);
    setCrossFilter(undefined);
    setDashboardDirty(true);
  }

  function parseFieldList(raw: string): string[] {
    return raw
      .split(/[,，]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  function openChartEditor(draft: DbBiChartConfig) {
    setChartDraft(draft);
    const yList = draft.yFields && draft.yFields.length > 0
      ? draft.yFields
      : draft.valueField
        ? [draft.valueField]
        : [];
    const pRows = draft.pivotRows && draft.pivotRows.length > 0
      ? draft.pivotRows
      : draft.xField
        ? [draft.xField]
        : [];
    const pCols = draft.pivotCols && draft.pivotCols.length > 0
      ? draft.pivotCols
      : draft.seriesField
        ? [draft.seriesField]
        : [];
    setChartYFieldsText(yList.join(', '));
    setChartY2FieldsText((draft.y2Fields ?? []).join(', '));
    setChartPivotRowsText(pRows.join(', '));
    setChartPivotColsText(pCols.join(', '));
    setChartModalOpen(true);
  }

  function openNewChartModal() {
    const firstDs = datasources[0];
    const fields = firstDs?.fields ?? [];
    const dim = fields.find((f) => f.role !== 'measure')?.name ?? fields[0]?.name ?? '';
    const measure = fields.find((f) => f.role === 'measure')?.name ?? fields[1]?.name ?? fields[0]?.name ?? '';
    openChartEditor({
      id: makeBiId('chart'),
      title: `新建图表 ${(activePage?.charts?.length ?? 0) + 1}`,
      chartType: 'bar',
      datasourceId: firstDs?.id ?? '',
      xField: dim,
      yFields: measure ? [measure] : [],
      valueField: measure || undefined,
      ...(dim ? { groupBy: [dim] } : {}),
      aggregations: measure ? [{ field: measure, op: 'sum', alias: measure }] : [],
      showLegend: true,
      showLabels: false,
      limit: 500,
    });
  }

  function handleSaveChartDraft(e: React.FormEvent) {
    e.preventDefault();
    if (!chartDraft || !chartDraft.title.trim() || !chartDraft.datasourceId) return;
    const plan = buildBiChartQueryPlan(chartDraft);
    const normalizedChart: DbBiChartConfig = {
      ...chartDraft,
      groupBy: plan.groupBy,
      aggregations: plan.aggregations,
    };
    mutateActivePage((page) => {
      const exists = (page.charts ?? []).some((c) => c.id === normalizedChart.id);
      const nextCharts = exists
        ? (page.charts ?? []).map((c) => (c.id === normalizedChart.id ? normalizedChart : c))
        : [...(page.charts ?? []), normalizedChart];
      return {
        ...page,
        charts: nextCharts,
        layout: {
          columns: 12,
          rowHeight: 68,
          items: defaultLayoutForCharts(nextCharts, page.layout?.items),
        },
      };
    });
    setChartModalOpen(false);
    setChartDraft(undefined);
  }

  function updateCardSpan(chartId: string, patch: Partial<Pick<DbBiLayoutItem, 'w' | 'h'>>) {
    mutateActivePage((page) => {
      const updated = defaultLayoutForCharts(page.charts ?? [], page.layout?.items).map((item) => (
        item.chartId === chartId
          ? {
              ...item,
              ...(patch.w !== undefined ? { w: clampGridW(patch.w) } : {}),
              ...(patch.h !== undefined ? { h: clampGridH(patch.h) } : {}),
            }
          : item
      ));
      const items = repackGridLayout(page.charts ?? [], updated);
      return { ...page, layout: { columns: 12, rowHeight: 68, items } };
    });
  }

  function startCardResize(
    e: React.PointerEvent<HTMLElement> | React.MouseEvent<HTMLElement>,
    chartId: string,
    startW: number,
    startH: number,
  ) {
    e.preventDefault();
    e.stopPropagation();
    resizeCleanupRef.current?.();

    const startX = e.clientX;
    const startY = e.clientY;
    const gridRect = gridContainerRef.current?.getBoundingClientRect();
    const gridWidth = gridRect && gridRect.width > 120 ? gridRect.width : 960;
    const colUnitPx = Math.max(40, gridWidth / 12);
    const rowUnitPx = activePage?.layout?.rowHeight || 68;
    let lastW = startW;
    let lastH = startH;

    setResizingChartId(chartId);

    const handleMove = (ev: MouseEvent | PointerEvent) => {
      const deltaCols = Math.round((ev.clientX - startX) / colUnitPx);
      const deltaRows = Math.round((ev.clientY - startY) / rowUnitPx);
      const nextW = clampGridW(startW + deltaCols);
      const nextH = clampGridH(startH + deltaRows);
      if (nextW !== lastW || nextH !== lastH) {
        lastW = nextW;
        lastH = nextH;
        updateCardSpan(chartId, { w: nextW, h: nextH });
      }
    };

    const cleanup = () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleUp);
      window.removeEventListener('mousemove', handleMove);
      window.removeEventListener('mouseup', handleUp);
      resizeCleanupRef.current = null;
    };

    const handleUp = () => {
      cleanup();
      setResizingChartId(undefined);
    };

    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleUp);
    window.addEventListener('mousemove', handleMove);
    window.addEventListener('mouseup', handleUp);
    resizeCleanupRef.current = cleanup;
  }

  function reorderChart(sourceId: string, targetId: string) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    mutateActivePage((page) => {
      const list = [...(page.charts ?? [])];
      const fromIdx = list.findIndex((c) => c.id === sourceId);
      const toIdx = list.findIndex((c) => c.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return page;
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      return {
        ...page,
        charts: list,
        layout: { columns: 12, rowHeight: 68, items: repackGridLayout(list, page.layout?.items) },
      };
    });
  }

  function moveChartByDelta(chartId: string, delta: -1 | 1) {
    if (!activePage) return;
    const list = activePage.charts ?? [];
    const idx = list.findIndex((c) => c.id === chartId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= list.length) return;
    reorderChart(chartId, list[targetIdx].id);
  }

  function removeChart(chartId: string) {
    mutateActivePage((page) => {
      const nextCharts = (page.charts ?? []).filter((c) => c.id !== chartId);
      const remainingItems = (page.layout?.items ?? []).filter((it) => it.chartId !== chartId);
      return {
        ...page,
        charts: nextCharts,
        layout: {
          columns: 12,
          rowHeight: 68,
          items: repackGridLayout(nextCharts, remainingItems),
        },
      };
    });
    if (crossFilter?.sourceChartId === chartId) setCrossFilter(undefined);
  }

  function buildReportSections(): DbBiReportSection[] {
    if (!activeDashboard || !activePage) return [];
    return (activePage.charts ?? []).map((chart) => {
      const entry = chartDataMap[chart.id];
      const data = entry?.result;
      const preAggregated = Boolean(entry?.preAggregated);
      const chartDs = datasources.find((d) => d.id === chart.datasourceId);
      const chartCalc = getChartCalculatedFields(chart);
      const cols = (data?.columns ?? []).map((c) => c.name);
      const rawRows = data?.rows ?? [];
      const shouldCrossFilter = Boolean(
        crossFilter && crossFilter.sourceChartId !== chart.id && datasourceHasField(chartDs, crossFilter.field, chartCalc),
      );
      const filteredRows = shouldCrossFilter && crossFilter
        ? applyBiFilters(cols, rawRows, [{ field: crossFilter.field, operator: 'eq', value: crossFilter.value }])
        : rawRows;
      const getter = chartExportGettersRef.current.get(chart.id);
      const imageDataUrl = getter ? getter() : undefined;
      if (chart.chartType === 'kpi' || chart.chartType === 'gauge') {
        const vField = chart.valueField || chart.yFields?.[0] || cols[0];
        const vIdx = cols.findIndex((c) => c.toLowerCase() === (vField ?? '').toLowerCase());
        const op = chart.aggregations?.[0]?.op ?? 'sum';
        const effectiveOp = resolveEffectiveAggOp(op, preAggregated);
        const val = computeAggregation(filteredRows.map((r) => (vIdx >= 0 ? r[vIdx] : r[0])), effectiveOp);
        return {
          title: chart.title,
          ...(chart.subtitle ? { subtitle: chart.subtitle } : {}),
          chartType: chart.chartType,
          ...(imageDataUrl && /^data:image\/png;base64,/i.test(imageDataUrl) ? { imageDataUrl } : {}),
          kpiValue: `${val.toLocaleString('zh-CN')}${chart.unit ? ` ${chart.unit}` : ''}`,
        };
      }
      return {
        title: chart.title,
        ...(chart.subtitle ? { subtitle: chart.subtitle } : {}),
        chartType: chart.chartType,
        ...(imageDataUrl && /^data:image\/png;base64,/i.test(imageDataUrl) ? { imageDataUrl } : {}),
        ...(cols.length > 0 ? {
          columns: cols,
          rows: filteredRows.slice(0, 100).map((r) => r.map(toScalar)),
        } : {}),
      };
    });
  }

  async function handleExportSingleChartPng(chart: DbBiChartConfig) {
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbDiagramExport',
        defaultName: sanitizeDefaultFileName(chart.title, '.png', 'bi-chart'),
      });
      if (!picked) return;
      const getter = chartExportGettersRef.current.get(chart.id);
      const pngDataUrl = getter ? getter() : FALLBACK_1X1_PNG_DATA_URL;
      const res = await api.call('dialog.exportBinary', { token: picked.token, format: 'png', data: pngDataUrl });
      setNotice(`已导出图表 PNG 至 ${picked.name}（${res.bytesWritten} B）。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleExportDashboardPdf() {
    if (!activeDashboard) return;
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbDiagramExport',
        defaultName: sanitizeDefaultFileName(activeDashboard.name, '.pdf', 'bi-dashboard'),
      });
      if (!picked) return;
      const sections = buildReportSections();
      const html = buildDashboardPdfHtml(activeDashboard.name, sections);
      const res = await api.call('dialog.printPdf', {
        token: picked.token,
        title: activeDashboard.name,
        html,
        landscape: true,
        pageSize: 'A4',
      });
      setNotice(`已导出仪表板 PDF 至 ${picked.name}（${res.bytesWritten} B）。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleExportHtmlReport() {
    if (!activeDashboard || !activePage || (activePage.charts ?? []).length === 0) {
      setError('当前仪表板页面尚无图表，无法导出离线报告。');
      return;
    }
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbDiagramExport',
        defaultName: sanitizeDefaultFileName(activeDashboard.name, '.html', 'bi-report'),
      });
      if (!picked) return;
      const sections = buildReportSections();
      const res = await api.call('db.bi.exportReport', {
        ...(activeDashboard.id ? { dashboardId: activeDashboard.id } : {}),
        title: activeDashboard.name || 'BI 分析报告',
        format: 'html',
        sections,
        outputToken: picked.token,
      });
      setNotice(`已导出零外链离线 HTML 报告至 ${picked.name}（${res.bytesWritten} B）。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  const allAvailableFields = useMemo(() => {
    const names = new Set<string>();
    for (const ds of datasources) {
      for (const f of ds.fields ?? []) names.add(f.name);
    }
    for (const chart of activePage?.charts ?? []) {
      for (const cf of getChartCalculatedFields(chart)) names.add(cf.name);
    }
    for (const st of Object.values(chartDataMap)) {
      for (const c of st.result?.columns ?? []) names.add(c.name);
    }
    return Array.from(names);
  }, [activePage?.charts, chartDataMap, datasources]);

  const layoutByChartId = useMemo(() => {
    const map = new Map<string, DbBiLayoutItem>();
    for (const item of defaultLayoutForCharts(activePage?.charts ?? [], activePage?.layout?.items)) {
      map.set(item.chartId, item);
    }
    return map;
  }, [activePage?.charts, activePage?.layout?.items]);

  return (
    <div className={`db-p4-pane db-bi-pane${presentationMode ? ' is-presentation' : ''}`} aria-label="BI 图表与仪表板工作台">
      {/* Toolbar */}
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          {activeDashboard ? (
            <input
              aria-label="仪表板名称"
              className="db-mini-input db-er-name-input"
              value={activeDashboard.name}
              disabled={presentationMode}
              onChange={(e) => mutateDashboard((d) => ({ ...d, name: e.currentTarget.value }))}
            />
          ) : (
            <strong>BI 图表与仪表板</strong>
          )}
          {!presentationMode && (
            <>
              <button type="button" className="db-tb-btn is-primary" disabled={!activeDashboard || busy} onClick={() => void handleSaveDashboard()}>
                {busy ? <Spinner /> : <Save size={13} aria-hidden="true" />}
                <span>保存仪表板{dashboardDirty ? ' *' : ''}</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!activeDashboard || datasources.length === 0} onClick={openNewChartModal}>
                <Plus size={13} aria-hidden="true" /><span>添加图表卡</span>
              </button>
            </>
          )}
          <button type="button" className="db-tb-btn" disabled={!activeDashboard} onClick={() => refreshDashboardCharts(activeDashboard, crossFilter)}>
            <RefreshCw size={13} aria-hidden="true" /><span>刷新数据</span>
          </button>
          <select
            aria-label="自动刷新频率"
            className="db-tb-select"
            value={autoRefreshSec}
            onChange={(e) => setAutoRefreshSec(Number(e.currentTarget.value) as 0 | 15 | 30 | 60)}
          >
            <option value={0}>自动刷新：关闭</option>
            <option value={15}>每 15 秒刷新</option>
            <option value={30}>每 30 秒刷新</option>
            <option value={60}>每 60 秒刷新</option>
          </select>
        </div>

        <div className="db-toolbar-group">
          <button
            type="button"
            className={`db-tb-btn${presentationMode ? ' is-active' : ''}`}
            disabled={!activeDashboard}
            onClick={() => setPresentationMode((v) => !v)}
          >
            {presentationMode ? <Minimize2 size={13} aria-hidden="true" /> : <Maximize2 size={13} aria-hidden="true" />}
            <span>{presentationMode ? '退出全屏演示' : '全屏演示'}</span>
          </button>
          {!presentationMode && (
            <>
              <button type="button" className="db-tb-btn" disabled={!activeDashboard} onClick={() => void handleExportDashboardPdf()}>
                <FileDown size={13} aria-hidden="true" /><span>导出 PDF</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={!activeDashboard} onClick={() => void handleExportHtmlReport()}>
                <FileText size={13} aria-hidden="true" /><span>导出离线 HTML 报告</span>
              </button>
            </>
          )}
        </div>
      </div>

      {activeSqlSeed && (
        <div className="db-p4-banner">
          <Notice tone="info">
            <div className="db-p4-conflict-row">
              <span><Sparkles size={14} aria-hidden="true" /> 已预填 SQL 结果集（{activeSqlSeed.rows.length} 行 · {activeSqlSeed.columns.length} 列），可编辑图表类型或一键保存为持久化 BI 仪表板。</span>
              <button type="button" className="db-tb-btn is-primary" disabled={busy} onClick={() => void handlePersistSqlSeed()}>
                保存为 BI 数据源与仪表板
              </button>
            </div>
          </Notice>
        </div>
      )}
      {error && <div className="db-p4-banner"><Notice tone="error">{error}</Notice></div>}
      {notice && <div className="db-p4-banner"><Notice tone="good">{notice}</Notice></div>}

      <div className="db-bi-body">
        {/* Left Navigation Rail (hidden in Presentation Mode) */}
        {!presentationMode && (
          <aside className="db-bi-left" aria-label="BI 工作区与数据源">
            <div className="db-er-section">
              <div className="db-er-section-head">
                <strong>工作区 ({workspaces.length})</strong>
                <div className="db-toolbar-group">
                  <button type="button" className="db-tb-btn" onClick={() => setWsModalOpen(true)}>
                    <Plus size={12} aria-hidden="true" />新建
                  </button>
                  {activeWorkspaceId && (
                    <button
                      type="button"
                      className="db-icon-btn"
                      title="删除当前工作区"
                      aria-label="删除当前 BI 工作区"
                      onClick={() => void api.call('db.bi.workspace.delete', { id: activeWorkspaceId }).then(() => {
                        const remaining = workspaces.filter((w) => w.id !== activeWorkspaceId);
                        setWorkspaces(remaining);
                        const nextWsId = remaining[0]?.id ?? '';
                        setActiveWorkspaceId(nextWsId);
                        selectDashboard(undefined);
                        return loadWorkspaceChildren(nextWsId).then(({ dashboards: nextD }) => {
                          if (nextD[0]) selectDashboard(nextD[0]);
                        });
                      }).catch((c) => setError(faultText(c)))}
                    >
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  )}
                </div>
              </div>
              <select
                aria-label="选择 BI 工作区"
                className="db-mini-input"
                value={activeWorkspaceId}
                onChange={(e) => {
                  const id = e.currentTarget.value;
                  setActiveWorkspaceId(id);
                  void loadWorkspaceChildren(id).then(({ dashboards: nextD }) => selectDashboard(nextD[0]));
                }}
              >
                {workspaces.length === 0 && <option value="">暂无工作区（保存时自动创建）</option>}
                {workspaces.map((ws) => <option key={ws.id} value={ws.id}>{ws.name}</option>)}
              </select>
            </div>

            <div className="db-er-section">
              <div className="db-er-section-head">
                <strong>数据源 ({datasources.length})</strong>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => {
                    setDsDraftId(undefined);
                    setDsName('');
                    setDsType('db_query');
                    setDsConnId(relationalConns[0]?.id ?? '');
                    setDsDatabase(relationalConns[0]?.databaseName ?? '');
                    setDsSql('SELECT * FROM orders LIMIT 200');
                    setDsTable('');
                    setDsFileToken('');
                    setDsFileName('');
                    setDsFields([]);
                    setDsPreviewRows([]);
                    setDsModalOpen(true);
                  }}
                >
                  <Plus size={12} aria-hidden="true" />数据源
                </button>
              </div>
              {datasources.length === 0 ? (
                <p className="db-muted-pad">支持只读 SQL 查询、数据表或本地 CSV/Excel/JSON 文件。</p>
              ) : (
                <ul className="db-simple-list">
                  {datasources.map((ds) => {
                    const calcCount = (ds.fields ?? []).filter((f) => Boolean(f.expression?.trim())).length;
                    return (
                      <li key={ds.id} className="db-simple-row">
                        <button
                          type="button"
                          className="db-simple-main"
                          onClick={() => {
                            setDsDraftId(ds.id.startsWith('seed-ds-') ? undefined : ds.id);
                            setDsName(ds.name);
                            setDsType(ds.sourceType);
                            setDsConnId(ds.connectionId ?? relationalConns[0]?.id ?? '');
                            setDsDatabase(ds.querySpec?.database ?? '');
                            setDsSql(ds.querySpec?.sql ?? '');
                            setDsTable(ds.querySpec?.table ?? '');
                            setDsFileToken(fileTokensByDs[ds.id]?.token ?? '');
                            setDsFileName(fileTokensByDs[ds.id]?.name ?? '');
                            setDsFields(ds.fields ?? []);
                            setDsPreviewRows([]);
                            setDsModalOpen(true);
                          }}
                        >
                          <Database size={12} aria-hidden="true" />
                          <div>
                            <strong>{ds.name}</strong>
                            <small>
                              {ds.sourceType} · {(ds.fields ?? []).length} 字段{calcCount > 0 ? `（含 ${calcCount} 计算）` : ''}
                            </small>
                          </div>
                        </button>
                        {!ds.id.startsWith('seed-ds-') && (
                          <button
                            type="button"
                            className="db-icon-btn"
                            aria-label={`删除数据源 ${ds.name}`}
                            onClick={() => void api.call('db.bi.datasource.delete', { id: ds.id }).then(() => {
                              setDatasources((prev) => prev.filter((x) => x.id !== ds.id));
                            }).catch((c) => setError(faultText(c)))}
                          >
                            <Trash2 size={11} aria-hidden="true" />
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="db-er-section">
              <div className="db-er-section-head">
                <strong>仪表板 ({dashboards.length})</strong>
                <button type="button" className="db-tb-btn" onClick={() => void handleCreateDashboard()}>
                  <Plus size={12} aria-hidden="true" />新建
                </button>
              </div>
              {dashboards.length === 0 ? (
                <p className="db-muted-pad">点击「新建」创建 12 列自由网格多页仪表板。</p>
              ) : (
                <ul className="db-simple-list">
                  {dashboards.map((dash) => {
                    const pList = normalizeDashboardPages(dash);
                    const totalCharts = pList.reduce((acc, p) => acc + (p.charts ?? []).length, 0);
                    return (
                      <li key={dash.id} className="db-simple-row">
                        <button
                          type="button"
                          className={`db-simple-main${activeDashboard?.id === dash.id ? ' is-selected' : ''}`}
                          onClick={() => {
                            selectDashboard(dash);
                            setDashboardDirty(false);
                          }}
                        >
                          <BarChart3 size={12} aria-hidden="true" />
                          <div>
                            <strong>{dash.name}</strong>
                            <small>{pList.length} 页 · {totalCharts} 个图表卡</small>
                          </div>
                        </button>
                        <button
                          type="button"
                          className="db-icon-btn"
                          aria-label={`删除仪表板 ${dash.name}`}
                          onClick={() => void handleDeleteDashboard(dash.id)}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>
        )}

        {/* Central 12-Col Free Grid Dashboard */}
        <div className="db-bi-main">
          {activeDashboard && (
            <div className="db-bi-filter-bar">
              <div className="db-toolbar-group">
                <Filter size={13} aria-hidden="true" />
                <strong>全局筛选</strong>
                {(activePage?.filters ?? []).map((flt, idx) => {
                  const displayVal = flt.operator === 'is_null' || flt.operator === 'is_not_null'
                    ? ''
                    : Array.isArray(flt.values) && flt.values.length > 0
                      ? flt.values.map((v) => String(v ?? '')).join(', ')
                      : String(flt.value ?? '');
                  return (
                    <span key={flt.id ?? `${flt.field}-${idx}`} className="db-pubsub-chip">
                      <code>{flt.field}</code> {DB_BI_FILTER_OPERATOR_LABELS[flt.operator]}{displayVal ? <> <strong>{displayVal}</strong></> : null}
                      {!presentationMode && (
                        <button
                          type="button"
                          className="db-icon-btn"
                          aria-label={`移除全局筛选 ${flt.field}`}
                          onClick={() => mutateActivePage((p) => ({ ...p, filters: (p.filters ?? []).filter((_, i) => i !== idx) }))}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      )}
                    </span>
                  );
                })}
                {crossFilter && (
                  <span className="db-bi-cross-pill" role="status">
                    <span>跨图联动：<code>{crossFilter.field}</code> = <strong>{crossFilter.value}</strong></span>
                    <button type="button" className="db-inline-link" onClick={() => setCrossFilter(undefined)}>
                      清除联动
                    </button>
                  </span>
                )}
              </div>
              {!presentationMode && (
                <form
                  className="db-toolbar-group"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const parsed = buildGlobalBiFilter(newFilterField, newFilterOp, newFilterVal);
                    if (parsed.error) {
                      setError(parsed.error);
                      return;
                    }
                    if (!parsed.filter) return;
                    const flt = parsed.filter;
                    setError('');
                    mutateActivePage((p) => ({ ...p, filters: [...(p.filters ?? []), flt] }));
                    setNewFilterVal('');
                  }}
                >
                  <input
                    aria-label="全局筛选字段"
                    className="db-mini-input"
                    list="bi-global-fields"
                    placeholder="字段名…"
                    value={newFilterField}
                    onChange={(e) => setNewFilterField(e.currentTarget.value)}
                  />
                  <datalist id="bi-global-fields">
                    {allAvailableFields.map((f) => <option key={f} value={f} />)}
                  </datalist>
                  <select aria-label="全局筛选运算符" className="db-tb-select" value={newFilterOp} onChange={(e) => setNewFilterOp(e.currentTarget.value as DbBiFilterOperator)}>
                    {dbBiFilterOperators.map((op) => <option key={op} value={op}>{DB_BI_FILTER_OPERATOR_LABELS[op]}</option>)}
                  </select>
                  <input
                    aria-label="全局筛选值"
                    className="db-mini-input"
                    disabled={newFilterOp === 'is_null' || newFilterOp === 'is_not_null'}
                    placeholder={
                      newFilterOp === 'in' || newFilterOp === 'not_in'
                        ? '多值用逗号分隔，如：华东, 华北'
                        : newFilterOp === 'between'
                          ? '起止范围，如：10, 100 或 10~100'
                          : newFilterOp === 'is_null' || newFilterOp === 'is_not_null'
                            ? '无需输入值'
                            : '筛选值…'
                    }
                    value={newFilterVal}
                    onChange={(e) => setNewFilterVal(e.currentTarget.value)}
                  />
                  <button type="submit" className="db-tb-btn">应用筛选</button>
                </form>
              )}
            </div>
          )}

          <div className="db-bi-grid-scroll">
            {!activeDashboard ? (
              <div className="db-pad">
                <EmptyState icon={<BarChart3 size={24} />} title="开始构建离线 BI 仪表板">
                  先在左侧添加只读数据源（SQL 查询 / 表 / 本地 CSV/Excel），再新建 12 列自由网格多页仪表板并编排多维图表；也可以在 SQL 编辑器结果栏一键点击「生成图表」。
                </EmptyState>
              </div>
            ) : (activePage?.charts ?? []).length === 0 ? (
              <div className="db-pad">
                <EmptyState icon={<BarChart3 size={22} />} title={`仪表板「${activeDashboard.name} · ${activePage?.title ?? '页面 1'}」尚无图表`}>
                  点击上方「添加图表卡」选择数据源与柱状/折线/饼图/雷达/热力/漏斗/箱线/气泡/仪表盘/双轴组合/KPI/多级透视表。
                </EmptyState>
              </div>
            ) : (
              <div ref={gridContainerRef} className="db-bi-grid-12" aria-label="BI 12 列自由网格仪表板">
                {(activePage?.charts ?? []).map((chart, idx) => {
                  const layout = layoutByChartId.get(chart.id) ?? { chartId: chart.id, x: 0, y: 0, w: 6, h: 4 };
                  const clampedW = clampGridW(layout.w);
                  const clampedH = clampGridH(layout.h);
                  const state = chartDataMap[chart.id];
                  const preAggregated = Boolean(state?.preAggregated);
                  const chartDs = datasources.find((d) => d.id === chart.datasourceId);
                  const chartCalcFields = getChartCalculatedFields(chart);
                  const cols = (state?.result?.columns ?? []).map((c) => c.name);
                  const rawRows = state?.result?.rows ?? [];
                  const isLinkedTarget = Boolean(
                    crossFilter
                    && crossFilter.sourceChartId !== chart.id
                    && datasourceHasField(chartDs, crossFilter.field, chartCalcFields),
                  );
                  const effectiveRows = isLinkedTarget && crossFilter
                    ? applyBiFilters(cols, rawRows, [{ field: crossFilter.field, operator: 'eq', value: crossFilter.value }])
                    : rawRows;
                  const linkField = chart.chartType === 'bubble'
                    ? (chart.categoryField || chart.seriesField || chart.xField || cols[0] || '')
                    : (chart.xField || chart.categoryField || chart.pivotRows?.[0] || cols[0] || '');

                  const triggerCrossFilter = (clickedValue: string) => {
                    if (!linkField) return;
                    setCrossFilter((prev) => (
                      prev && prev.sourceChartId === chart.id && prev.field === linkField && prev.value === clickedValue
                        ? undefined
                        : { sourceChartId: chart.id, field: linkField, value: clickedValue }
                    ));
                  };

                  return (
                    <article
                      key={chart.id}
                      data-chart-id={chart.id}
                      data-chart-type={chart.chartType}
                      data-grid-w={clampedW}
                      data-grid-h={clampedH}
                      className={`db-bi-card${crossFilter?.sourceChartId === chart.id ? ' is-link-source' : ''}${isLinkedTarget ? ' is-link-target' : ''}${dragOverChartId === chart.id ? ' is-drag-over' : ''}${resizingChartId === chart.id ? ' is-resizing' : ''}`}
                      style={{
                        position: 'relative',
                        gridColumn: `span ${clampedW}`,
                        gridRow: `span ${clampedH}`,
                      }}
                      draggable={!presentationMode && resizingChartId !== chart.id}
                      onDragStart={(e) => {
                        setDragChartId(chart.id);
                        try { e.dataTransfer?.setData('text/plain', chart.id); } catch { /* ignore headless */ }
                      }}
                      onDragOver={(e) => {
                        if (!presentationMode) {
                          e.preventDefault();
                          if (dragOverChartId !== chart.id) setDragOverChartId(chart.id);
                        }
                      }}
                      onDragLeave={() => {
                        if (dragOverChartId === chart.id) setDragOverChartId(undefined);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        let srcId = dragChartId;
                        if (!srcId) {
                          try { srcId = e.dataTransfer?.getData('text/plain') || undefined; } catch { /* ignore */ }
                        }
                        if (srcId) reorderChart(srcId, chart.id);
                        setDragChartId(undefined);
                        setDragOverChartId(undefined);
                      }}
                      onDragEnd={() => {
                        setDragChartId(undefined);
                        setDragOverChartId(undefined);
                      }}
                    >
                      <header className="db-bi-card-head">
                        <div className="db-bi-card-titles">
                          <strong>{chart.title}</strong>
                          <small>{getBiChartTypeLabel(chart.chartType)}{chart.subtitle ? ` · ${chart.subtitle}` : ''}</small>
                          {state?.result?.pushedDown === true && (
                            <span
                              className="db-bi-pushdown-badge"
                              title="已启用 SQL GROUP BY / 计算字段数据库下推加速"
                              style={{
                                display: 'inline-flex',
                                alignItems: 'center',
                                gap: 3,
                                padding: '1px 6px',
                                borderRadius: 99,
                                fontSize: '0.68rem',
                                fontWeight: 600,
                                border: '1px solid rgba(16, 185, 129, 0.45)',
                                background: 'rgba(16, 185, 129, 0.14)',
                                color: isLightTheme ? '#047857' : '#34d399',
                              }}
                            >
                              <Zap size={10} aria-hidden="true" />
                              <span>SQL 下推加速</span>
                            </span>
                          )}
                          {isLinkedTarget && <Badge tone="info">已联动过滤</Badge>}
                        </div>
                        {!presentationMode && (
                          <div className="db-toolbar-group">
                            <button
                              type="button"
                              className="db-icon-btn"
                              disabled={clampedW <= 3}
                              title="减小列宽（最小 3 列）"
                              aria-label={`缩小宽度 ${chart.title}`}
                              onClick={() => updateCardSpan(chart.id, { w: clampedW - 1 })}
                            >
                              W-
                            </button>
                            <span
                              aria-label={`${chart.title} 栅格尺寸`}
                              title={`当前栅格：宽 ${clampedW}/12 列 × 高 ${clampedH} 行`}
                              style={{ fontSize: '0.7rem', color: 'var(--muted)', fontVariantNumeric: 'tabular-nums', padding: '0 2px' }}
                            >
                              {clampedW}×{clampedH}
                            </span>
                            <button
                              type="button"
                              className="db-icon-btn"
                              disabled={clampedW >= 12}
                              title="增大列宽（最大 12 列）"
                              aria-label={`增大宽度 ${chart.title}`}
                              onClick={() => updateCardSpan(chart.id, { w: clampedW + 1 })}
                            >
                              W+
                            </button>
                            <button
                              type="button"
                              className="db-icon-btn"
                              disabled={clampedH <= 2}
                              title="减小行高（最小 2 行）"
                              aria-label={`缩小高度 ${chart.title}`}
                              onClick={() => updateCardSpan(chart.id, { h: clampedH - 1 })}
                            >
                              H-
                            </button>
                            <button
                              type="button"
                              className="db-icon-btn"
                              disabled={clampedH >= 10}
                              title="增大行高（最大 10 行）"
                              aria-label={`增大高度 ${chart.title}`}
                              onClick={() => updateCardSpan(chart.id, { h: clampedH + 1 })}
                            >
                              H+
                            </button>
                            <button type="button" className="db-icon-btn" disabled={idx === 0} aria-label={`前移 ${chart.title}`} onClick={() => moveChartByDelta(chart.id, -1)}>
                              <ChevronLeft size={12} aria-hidden="true" />
                            </button>
                            <button type="button" className="db-icon-btn" disabled={idx === (activePage?.charts ?? []).length - 1} aria-label={`后移 ${chart.title}`} onClick={() => moveChartByDelta(chart.id, 1)}>
                              <ChevronRight size={12} aria-hidden="true" />
                            </button>
                            <button type="button" className="db-icon-btn" aria-label={`导出 PNG ${chart.title}`} onClick={() => void handleExportSingleChartPng(chart)}>
                              <Download size={12} aria-hidden="true" />
                            </button>
                            <button type="button" className="db-icon-btn" aria-label={`编辑图表 ${chart.title}`} onClick={() => openChartEditor(chart)}>
                              <Edit3 size={12} aria-hidden="true" />
                            </button>
                            <button type="button" className="db-icon-btn" aria-label={`删除图表 ${chart.title}`} onClick={() => removeChart(chart.id)}>
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </div>
                        )}
                      </header>

                      <div className="db-bi-card-body">
                        {state?.loading ? (
                          <p className="rd-loading db-pad"><Spinner /> 正在只读查询数据…</p>
                        ) : state?.error ? (
                          <Notice tone="error">{state.error}</Notice>
                        ) : chart.chartType === 'kpi' ? (() => {
                          const vField = chart.valueField || chart.yFields?.[0] || cols[0];
                          const vIdx = cols.findIndex((c) => c.toLowerCase() === (vField ?? '').toLowerCase());
                          const op = chart.aggregations?.[0]?.op ?? 'sum';
                          const effectiveOp = resolveEffectiveAggOp(op, preAggregated);
                          const val = computeAggregation(effectiveRows.map((r) => (vIdx >= 0 ? r[vIdx] : r[0])), effectiveOp);
                          const cmpIdx = chart.kpiCompareField ? cols.findIndex((c) => c.toLowerCase() === chart.kpiCompareField!.toLowerCase()) : -1;
                          const cmpVal = cmpIdx >= 0 ? computeAggregation(effectiveRows.map((r) => r[cmpIdx]), effectiveOp) : undefined;
                          const deltaPct = cmpVal !== undefined && cmpVal !== 0 ? (((val - cmpVal) / Math.abs(cmpVal)) * 100).toFixed(1) : undefined;
                          return (
                            <div className="db-bi-kpi-card">
                              <span className="db-bi-kpi-label">{vField || chart.title} ({DB_BI_AGGREGATION_LABELS[op]})</span>
                              <strong className="db-bi-kpi-value">
                                {val.toLocaleString('zh-CN', { maximumFractionDigits: 2 })}
                                {chart.unit && <small>{chart.unit}</small>}
                              </strong>
                              {deltaPct !== undefined && (
                                <Badge tone={Number(deltaPct) >= 0 ? 'good' : 'error'}>
                                  较 {chart.kpiCompareField} {Number(deltaPct) >= 0 ? '+' : ''}{deltaPct}%
                                </Badge>
                              )}
                              <small className="db-muted-chip">样本行数：{effectiveRows.length}</small>
                            </div>
                          );
                        })() : chart.chartType === 'pivot' ? (() => {
                          const pivotRows = chart.pivotRows && chart.pivotRows.length > 0
                            ? chart.pivotRows
                            : [chart.xField || cols[0] || ''].filter(Boolean);
                          const vField = chart.valueField || chart.yFields?.[0] || cols[cols.length - 1] || cols[0] || '';
                          const inferredCol = chart.seriesField
                            || cols.find((c) => c.toLowerCase() !== vField.toLowerCase() && !pivotRows.some((r) => r.toLowerCase() === c.toLowerCase()))
                            || '';
                          const pivotCols = chart.pivotCols && chart.pivotCols.length > 0
                            ? chart.pivotCols
                            : inferredCol
                              ? [inferredCol]
                              : [];
                          const op = chart.aggregations?.[0]?.op ?? 'sum';
                          const pivot = buildMultiLevelPivot(effectiveRows, cols, {
                            pivotRows,
                            pivotCols,
                            valueField: vField,
                            aggOp: op,
                            pivotShowSubtotals: chart.pivotShowSubtotals,
                            pivotColorScale: chart.pivotColorScale,
                            preAggregated,
                          });
                          const headerDepth = Math.max(1, pivot.colHeaderLevels.length);
                          return (
                            <div className="db-p3-table-wrap">
                              <table className="db-mini-table" aria-label={`${chart.title} 多级交叉透视表`}>
                                <thead>
                                  {pivot.colHeaderLevels.map((levelCells, lvlIdx) => (
                                    <tr key={lvlIdx}>
                                      {lvlIdx === 0 && pivot.rowFields.map((rf) => (
                                        <th key={rf} rowSpan={headerDepth}>{rf}</th>
                                      ))}
                                      {levelCells.map((hc) => (
                                        <th
                                          key={hc.key}
                                          colSpan={hc.colSpan}
                                          className={hc.kind === 'total' ? 'db-bi-pivot-total' : hc.kind === 'subtotal' ? 'db-bi-pivot-subtotal' : undefined}
                                          style={
                                            hc.kind === 'total'
                                              ? { fontWeight: 700, background: 'var(--surface-raised)' }
                                              : hc.kind === 'subtotal'
                                                ? { fontWeight: 600, background: 'var(--field)' }
                                                : undefined
                                          }
                                        >
                                          {hc.label}
                                        </th>
                                      ))}
                                    </tr>
                                  ))}
                                </thead>
                                <tbody>
                                  {pivot.rowEntries.map((rEntry) => {
                                    const rowCls = rEntry.kind === 'total'
                                      ? 'db-bi-pivot-total'
                                      : rEntry.kind === 'subtotal'
                                        ? 'db-bi-pivot-subtotal'
                                        : undefined;
                                    return (
                                      <tr
                                        key={rEntry.key}
                                        className={rowCls}
                                        style={
                                          rEntry.kind === 'total'
                                            ? { fontWeight: 700, background: 'var(--surface-raised)' }
                                            : rEntry.kind === 'subtotal'
                                              ? { fontWeight: 600, background: 'var(--field)' }
                                              : undefined
                                        }
                                        onClick={() => {
                                          if (rEntry.kind === 'data') {
                                            triggerCrossFilter(rEntry.path[0] ?? rEntry.label);
                                          }
                                        }}
                                      >
                                        {rEntry.path.map((part, pi) => (
                                          <td key={pi}><strong>{part}</strong></td>
                                        ))}
                                        {pivot.colEntries.map((cEntry) => {
                                          const cell = pivot.cells.get(`${rEntry.key}\u0001${cEntry.key}`);
                                          const cellCls = rEntry.kind === 'total' || cEntry.kind === 'total'
                                            ? 'db-bi-pivot-total'
                                            : rEntry.kind === 'subtotal' || cEntry.kind === 'subtotal'
                                              ? 'db-bi-pivot-subtotal'
                                              : undefined;
                                          const isSummary = Boolean(cellCls);
                                          return (
                                            <td
                                              key={cEntry.key}
                                              className={cellCls}
                                              style={{
                                                textAlign: 'right',
                                                fontVariantNumeric: 'tabular-nums',
                                                ...(cell?.backgroundColor ? { backgroundColor: cell.backgroundColor } : {}),
                                                ...(isSummary ? { fontWeight: rEntry.kind === 'total' || cEntry.kind === 'total' ? 700 : 600 } : {}),
                                              }}
                                            >
                                              {cell?.hasData ? cell.value : '—'}
                                            </td>
                                          );
                                        })}
                                      </tr>
                                    );
                                  })}
                                </tbody>
                              </table>
                              {pivot.colorScale && pivot.rowEntries.length > 0 && (
                                <small style={{ display: 'block', marginTop: 4, color: 'var(--muted)', fontSize: '0.7rem' }}>
                                  条件色阶范围：{pivot.minValue} ~ {pivot.maxValue}（{vField} · {DB_BI_AGGREGATION_LABELS[op]}）
                                </small>
                              )}
                            </div>
                          );
                        })() : chart.chartType === 'table' ? (
                          <div className="db-p3-table-wrap">
                            <table className="db-mini-table">
                              <thead>
                                <tr>{cols.map((c) => <th key={c}>{c}</th>)}</tr>
                              </thead>
                              <tbody>
                                {effectiveRows.slice(0, 100).map((row, ri) => (
                                  <tr key={ri} onClick={() => triggerCrossFilter(String(row[0] ?? ''))}>
                                    {row.map((val, ci) => (
                                      <td key={ci}>{val === null || val === undefined ? <span className="db-null-tag">NULL</span> : String(val)}</td>
                                    ))}
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : (
                          <EChartsCanvasCard
                            chart={chart}
                            columns={cols}
                            rows={effectiveRows}
                            isLight={isLightTheme}
                            preAggregated={preAggregated}
                            onRegisterExport={registerChartExporter}
                            onDataPointClick={triggerCrossFilter}
                          />
                        )}
                      </div>

                      {!presentationMode && (
                        <div
                          role="separator"
                          tabIndex={0}
                          className="db-bi-resize-handle"
                          aria-label={`拖拽缩放 ${chart.title}`}
                          title="拖拽右下角缩放卡片（宽 3~12 列，高 2~10 行；支持方向键微调）"
                          onPointerDown={(e) => startCardResize(e, chart.id, clampedW, clampedH)}
                          onMouseDown={(e) => startCardResize(e, chart.id, clampedW, clampedH)}
                          onKeyDown={(e) => {
                            if (e.key === 'ArrowRight') { e.preventDefault(); updateCardSpan(chart.id, { w: clampedW + 1 }); }
                            else if (e.key === 'ArrowLeft') { e.preventDefault(); updateCardSpan(chart.id, { w: clampedW - 1 }); }
                            else if (e.key === 'ArrowDown') { e.preventDefault(); updateCardSpan(chart.id, { h: clampedH + 1 }); }
                            else if (e.key === 'ArrowUp') { e.preventDefault(); updateCardSpan(chart.id, { h: clampedH - 1 }); }
                          }}
                          style={{
                            position: 'absolute',
                            right: 2,
                            bottom: 2,
                            width: 16,
                            height: 16,
                            cursor: 'nwse-resize',
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            opacity: 0.7,
                            userSelect: 'none',
                          }}
                        >
                          <span
                            aria-hidden="true"
                            style={{
                              width: 8,
                              height: 8,
                              borderRight: '2px solid var(--muted)',
                              borderBottom: '2px solid var(--muted)',
                            }}
                          />
                        </div>
                      )}
                    </article>
                  );
                })}
              </div>
            )}
          </div>

          {/* Multi-Page Workbook Tab Bar */}
          {activeDashboard && (
            <div
              className="db-bi-pages-bar"
              role="tablist"
              aria-label="仪表板工作簿分页"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 6,
                padding: '6px 10px',
                borderTop: '1px solid var(--divider)',
                background: 'var(--chrome)',
                flexShrink: 0,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
                <Layers size={13} aria-hidden="true" style={{ color: 'var(--muted)' }} />
                {dashboardPages.map((page) => {
                  const isActive = activePage?.id === page.id;
                  if (renamingPageId === page.id && !presentationMode) {
                    return (
                      <div key={page.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                        <input
                          aria-label="重命名页面标题"
                          className="db-mini-input"
                          value={renamingPageTitle}
                          autoFocus
                          onChange={(e) => setRenamingPageTitle(e.currentTarget.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter') { e.preventDefault(); handleCommitRenamePage(); }
                            else if (e.key === 'Escape') { e.preventDefault(); setRenamingPageId(null); }
                          }}
                        />
                        <button type="button" className="db-tb-btn is-primary" onClick={handleCommitRenamePage}>确定</button>
                        <button type="button" className="db-tb-btn" onClick={() => setRenamingPageId(null)}>取消</button>
                      </div>
                    );
                  }
                  return (
                    <div
                      key={page.id}
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 2,
                        borderRadius: 6,
                        border: isActive ? '1px solid var(--accent-line)' : '1px solid var(--line)',
                        background: isActive ? 'var(--accent-soft)' : 'var(--surface-raised)',
                        padding: '0 4px',
                      }}
                    >
                      <button
                        type="button"
                        role="tab"
                        aria-selected={isActive}
                        className={`db-tb-btn${isActive ? ' is-active' : ''}`}
                        style={{ border: 'none', background: 'transparent', padding: '3px 6px' }}
                        onClick={() => {
                          setActivePageId(page.id);
                          setCrossFilter(undefined);
                        }}
                        onDoubleClick={() => {
                          if (!presentationMode) handleStartRenamePage(page);
                        }}
                      >
                        <span>{page.title}</span>
                        <small style={{ color: 'var(--muted)', marginLeft: 4 }}>({(page.charts ?? []).length})</small>
                      </button>
                      {!presentationMode && dashboardPages.length > 1 && (
                        <button
                          type="button"
                          className="db-icon-btn"
                          title={`删除页面 ${page.title}`}
                          aria-label={`删除页面 ${page.title}`}
                          onClick={() => handleDeletePage(page.id)}
                        >
                          <X size={11} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>

              {!presentationMode && (
                <div className="db-toolbar-group">
                  <button type="button" className="db-tb-btn" onClick={handleAddPage}>
                    <Plus size={12} aria-hidden="true" /><span>新建页面</span>
                  </button>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={!activePage}
                    onClick={() => { if (activePage) handleStartRenamePage(activePage); }}
                  >
                    <Edit3 size={12} aria-hidden="true" /><span>重命名页面</span>
                  </button>
                  <button type="button" className="db-tb-btn" disabled={!activePage} onClick={handleDuplicatePage}>
                    <Copy size={12} aria-hidden="true" /><span>复制页面</span>
                  </button>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={!activePage || dashboardPages.length <= 1}
                    onClick={() => { if (activePage) handleDeletePage(activePage.id); }}
                  >
                    <Trash2 size={12} aria-hidden="true" /><span>删除页面</span>
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Modal: New Workspace */}
      {wsModalOpen && (
        <Modal title="新建 BI 工作区" onDismiss={() => setWsModalOpen(false)} busy={busy}>
          <div className="rd-dialog-body">
            <form id="db-bi-ws-form" className="rd-form" onSubmit={(e) => void handleSaveWorkspace(e)}>
              <label>
                工作区名称
                <input aria-label="BI 工作区名称" data-focus-initial required value={wsName} placeholder="如：运营经营分析" onChange={(e) => setWsName(e.currentTarget.value)} />
              </label>
              <label>
                说明（可选）
                <input aria-label="BI 工作区说明" value={wsDesc} onChange={(e) => setWsDesc(e.currentTarget.value)} />
              </label>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" onClick={() => setWsModalOpen(false)}>取消</button>
            <button type="submit" form="db-bi-ws-form" className="rd-button primary" disabled={busy || !wsName.trim()}>创建工作区</button>
          </footer>
        </Modal>
      )}

      {/* Modal: Datasource Editor */}
      {dsModalOpen && (() => {
        const dsBaseFields = dsFields.filter((f) => !f.expression?.trim());
        const dsCalcFields = dsFields.filter((f) => Boolean(f.expression?.trim()));
        return (
          <Modal
            title={dsDraftId ? '编辑 BI 数据源' : '新建 BI 数据源'}
            description="所有数据库查询均由核心层强制只读拦截（禁止写语句与 DDL）；本地文件通过受控文件令牌读取。"
            onDismiss={() => setDsModalOpen(false)}
            className="db-ddl-modal"
            busy={busy}
          >
            <div className="rd-dialog-body">
              <form id="db-bi-ds-form" className="rd-form" onSubmit={(e) => void handleSaveDatasource(e)}>
                <div className="rd-fields">
                  <label>
                    数据源名称
                    <input aria-label="数据源名称" required value={dsName} placeholder="如：订单汇总统计" onChange={(e) => setDsName(e.currentTarget.value)} />
                  </label>
                  <label>
                    来源类型
                    <select aria-label="数据源类型" value={dsType} onChange={(e) => setDsType(e.currentTarget.value as DbBiSourceType)}>
                      <option value="db_query">只读 SQL 查询 (db_query)</option>
                      <option value="db_table">数据库表 (db_table)</option>
                      <option value="local_file">本机 CSV / Excel / JSON 文件 (local_file)</option>
                    </select>
                  </label>
                </div>

                {dsType !== 'local_file' ? (
                  <>
                    <div className="rd-fields">
                      <label>
                        数据库连接
                        <select aria-label="数据源连接" value={dsConnId} onChange={(e) => {
                          const cid = e.currentTarget.value;
                          setDsConnId(cid);
                          setDsDatabase(relationalConns.find((c) => c.id === cid)?.databaseName ?? '');
                        }}>
                          {relationalConns.map((c) => (
                            <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                          ))}
                        </select>
                      </label>
                      <label>
                        数据库名（可选）
                        <input aria-label="数据源数据库" value={dsDatabase} onChange={(e) => setDsDatabase(e.currentTarget.value)} />
                      </label>
                    </div>
                    {dsType === 'db_query' ? (
                      <label>
                        只读 SQL 查询（仅允许 SELECT / WITH）
                        <textarea aria-label="数据源 SQL" rows={4} className="rd-w-mono" value={dsSql} onChange={(e) => setDsSql(e.currentTarget.value)} />
                      </label>
                    ) : (
                      <label>
                        目标表名
                        <input aria-label="数据源表名" value={dsTable} placeholder="如：orders" onChange={(e) => setDsTable(e.currentTarget.value)} />
                      </label>
                    )}
                  </>
                ) : (
                  <div className="key-picker">
                    <button type="button" className="rd-button" onClick={() => void handlePickLocalDataFile()}>
                      <Upload size={14} aria-hidden="true" />选择本地数据文件 (CSV/XLSX/JSON)
                    </button>
                    <span>{dsFileName || '尚未选择本地文件'}</span>
                  </div>
                )}

                <div className="db-toolbar-group">
                  <button type="button" className="rd-button" disabled={dsPreviewBusy} onClick={() => void handlePreviewDatasource()}>
                    {dsPreviewBusy ? <Spinner /> : <RefreshCw size={13} aria-hidden="true" />}试跑只读查询并识别字段
                  </button>
                  {dsFields.length > 0 && <Badge tone="good">已识别 {dsFields.length} 字段</Badge>}
                </div>

                <CalculatedFieldsEditor
                  title="数据源计算字段"
                  fields={dsCalcFields}
                  onChange={(nextCalc) => setDsFields([...dsBaseFields, ...nextCalc])}
                />

                {dsPreviewRows.length > 0 && (
                  <div className="db-p3-table-wrap">
                    <table className="db-mini-table">
                      <thead>
                        <tr>{dsFields.map((f) => <th key={f.name}>{f.name} <small>({f.role})</small></th>)}</tr>
                      </thead>
                      <tbody>
                        {dsPreviewRows.slice(0, 5).map((r, i) => (
                          <tr key={i}>{r.map((v, j) => <td key={j}>{v === null ? 'NULL' : String(v)}</td>)}</tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </form>
            </div>
            <footer className="rd-dialog-footer">
              <button type="button" className="rd-button" onClick={() => setDsModalOpen(false)}>取消</button>
              <button type="submit" form="db-bi-ds-form" className="rd-button primary" disabled={busy || !dsName.trim()}>保存数据源</button>
            </footer>
          </Modal>
        );
      })()}

      {/* Modal: Chart Config Builder */}
      {chartModalOpen && chartDraft && (() => {
        const selectedDs = datasources.find((d) => d.id === chartDraft.datasourceId);
        const dsCalcInherited = (selectedDs?.fields ?? []).filter((f) => Boolean(f.expression?.trim()));
        const chartCalcList = getChartCalculatedFields(chartDraft);
        const dsFieldNames = Array.from(new Set([
          ...(selectedDs?.fields ?? []).map((f) => f.name),
          ...chartCalcList.map((f) => f.name),
        ]));
        const currentAggOp: DbBiAggregationOp = chartDraft.aggregations?.[0]?.op ?? 'sum';
        const rebuildAggs = (y1: string[], y2: string[], op: DbBiAggregationOp, chartType: DbBiChartType): DbBiAggregation[] => {
          const seen = new Set<string>();
          const out: DbBiAggregation[] = [];
          const list = chartType === 'combo' ? [...y1, ...y2] : y1;
          for (const f of list) {
            const clean = f.trim();
            if (!clean) continue;
            const low = clean.toLowerCase();
            if (seen.has(low)) continue;
            seen.add(low);
            out.push({ field: clean, op, alias: clean });
          }
          return out;
        };

        return (
          <Modal title="配置 BI 图表卡" onDismiss={() => setChartModalOpen(false)} className="db-ddl-modal">
            <div className="rd-dialog-body">
              <form id="db-bi-chart-form" className="rd-form" onSubmit={handleSaveChartDraft}>
                <div className="rd-fields">
                  <label>
                    图表标题
                    <input aria-label="图表标题" required value={chartDraft.title} onChange={(e) => setChartDraft({ ...chartDraft, title: e.currentTarget.value })} />
                  </label>
                  <label>
                    图表类型
                    <select
                      aria-label="图表类型"
                      value={chartDraft.chartType}
                      onChange={(e) => {
                        const nextType = e.currentTarget.value as DbBiChartType;
                        const yList = parseFieldList(chartYFieldsText);
                        const y2List = parseFieldList(chartY2FieldsText);
                        if (nextType === 'pivot' && !chartPivotRowsText.trim() && chartDraft.xField) {
                          setChartPivotRowsText(chartDraft.xField);
                        }
                        setChartDraft({
                          ...chartDraft,
                          chartType: nextType,
                          ...(nextType === 'gauge'
                            ? { gaugeMin: chartDraft.gaugeMin ?? 0, gaugeMax: chartDraft.gaugeMax ?? 100 }
                            : {}),
                          aggregations: rebuildAggs(yList, y2List, currentAggOp, nextType),
                        });
                      }}
                    >
                      {dbBiChartTypes.map((ct) => <option key={ct} value={ct}>{getBiChartTypeLabel(ct)}</option>)}
                    </select>
                  </label>
                  <label>
                    数据源
                    <select aria-label="图表数据源" value={chartDraft.datasourceId} onChange={(e) => setChartDraft({ ...chartDraft, datasourceId: e.currentTarget.value })}>
                      {datasources.map((ds) => <option key={ds.id} value={ds.id}>{ds.name}</option>)}
                    </select>
                  </label>

                  {chartDraft.chartType === 'pivot' ? (
                    <>
                      <label>
                        多级行维度（逗号分隔）
                        <input
                          aria-label="多级行维度"
                          list="bi-ds-fields"
                          placeholder="如：region, city"
                          value={chartPivotRowsText}
                          onChange={(e) => {
                            const raw = e.currentTarget.value;
                            setChartPivotRowsText(raw);
                            const rowsList = parseFieldList(raw);
                            setChartDraft({
                              ...chartDraft,
                              pivotRows: rowsList.length > 0 ? rowsList : undefined,
                              xField: rowsList[0] ?? '',
                            });
                          }}
                        />
                      </label>
                      <label>
                        多级列维度（逗号分隔）
                        <input
                          aria-label="多级列维度"
                          list="bi-ds-fields"
                          placeholder="如：year, quarter"
                          value={chartPivotColsText}
                          onChange={(e) => {
                            const raw = e.currentTarget.value;
                            setChartPivotColsText(raw);
                            const colsList = parseFieldList(raw);
                            setChartDraft({
                              ...chartDraft,
                              pivotCols: colsList.length > 0 ? colsList : undefined,
                              seriesField: colsList[0] ?? '',
                            });
                          }}
                        />
                      </label>
                    </>
                  ) : (
                    <label>
                      {chartDraft.chartType === 'bubble' ? 'X 轴数值字段' : '维度字段 (X / 分类 / 行)'}
                      <input
                        aria-label="维度字段"
                        list="bi-ds-fields"
                        value={chartDraft.xField ?? ''}
                        onChange={(e) => {
                          const v = e.currentTarget.value;
                          setChartPivotRowsText(v);
                          setChartDraft({ ...chartDraft, xField: v, pivotRows: v ? [v] : undefined });
                        }}
                      />
                    </label>
                  )}

                  <label>
                    {chartDraft.chartType === 'combo'
                      ? '左 Y 轴柱状字段（逗号分隔）'
                      : chartDraft.chartType === 'boxplot'
                        ? '分布数值字段 (Y / 指标)'
                        : '度量字段 (Y / 指标值)'}
                    <input
                      aria-label="度量字段"
                      list="bi-ds-fields"
                      value={chartYFieldsText}
                      onChange={(e) => {
                        const raw = e.currentTarget.value;
                        setChartYFieldsText(raw);
                        const yList = parseFieldList(raw);
                        const y2List = parseFieldList(chartY2FieldsText);
                        setChartDraft({
                          ...chartDraft,
                          yFields: yList,
                          valueField: yList[0] || undefined,
                          aggregations: rebuildAggs(yList, y2List, currentAggOp, chartDraft.chartType),
                        });
                      }}
                    />
                  </label>

                  <label>
                    聚合方式
                    <select
                      aria-label="聚合方式"
                      value={currentAggOp}
                      onChange={(e) => {
                        const op = e.currentTarget.value as DbBiAggregationOp;
                        const yList = parseFieldList(chartYFieldsText);
                        const y2List = parseFieldList(chartY2FieldsText);
                        setChartDraft({ ...chartDraft, aggregations: rebuildAggs(yList, y2List, op, chartDraft.chartType) });
                      }}
                    >
                      {dbBiAggregationOps.map((op) => <option key={op} value={op}>{DB_BI_AGGREGATION_LABELS[op]}</option>)}
                    </select>
                  </label>

                  {chartDraft.chartType === 'combo' && (
                    <label>
                      右 Y 轴折线字段（逗号分隔）
                      <input
                        aria-label="右 Y 轴字段"
                        list="bi-ds-fields"
                        placeholder="如：profit_rate, orders"
                        value={chartY2FieldsText}
                        onChange={(e) => {
                          const raw = e.currentTarget.value;
                          setChartY2FieldsText(raw);
                          const yList = parseFieldList(chartYFieldsText);
                          const y2List = parseFieldList(raw);
                          setChartDraft({
                            ...chartDraft,
                            y2Fields: y2List.length > 0 ? y2List : undefined,
                            aggregations: rebuildAggs(yList, y2List, currentAggOp, 'combo'),
                          });
                        }}
                      />
                    </label>
                  )}

                  {chartDraft.chartType === 'bubble' && (
                    <>
                      <label>
                        气泡大小字段 (Size)
                        <input
                          aria-label="气泡大小字段"
                          list="bi-ds-fields"
                          placeholder="如：volume"
                          value={chartDraft.sizeField ?? ''}
                          onChange={(e) => setChartDraft({ ...chartDraft, sizeField: e.currentTarget.value || undefined })}
                        />
                      </label>
                      <label>
                        气泡标签字段（可选）
                        <input
                          aria-label="气泡标签字段"
                          list="bi-ds-fields"
                          placeholder="如：region"
                          value={chartDraft.categoryField ?? ''}
                          onChange={(e) => setChartDraft({ ...chartDraft, categoryField: e.currentTarget.value || undefined })}
                        />
                      </label>
                    </>
                  )}

                  {chartDraft.chartType === 'gauge' && (
                    <>
                      <label>
                        仪表盘最小值
                        <input
                          type="number"
                          aria-label="仪表盘最小值"
                          value={chartDraft.gaugeMin ?? 0}
                          onChange={(e) => {
                            const n = Number(e.currentTarget.value);
                            setChartDraft({ ...chartDraft, gaugeMin: Number.isFinite(n) ? n : 0 });
                          }}
                        />
                      </label>
                      <label>
                        仪表盘最大值
                        <input
                          type="number"
                          aria-label="仪表盘最大值"
                          value={chartDraft.gaugeMax ?? 100}
                          onChange={(e) => {
                            const n = Number(e.currentTarget.value);
                            setChartDraft({ ...chartDraft, gaugeMax: Number.isFinite(n) ? n : 100 });
                          }}
                        />
                      </label>
                      <label>
                        仪表盘单位（可选）
                        <input
                          aria-label="仪表盘单位"
                          value={chartDraft.unit ?? ''}
                          placeholder="如：% / ms / QPS"
                          onChange={(e) => setChartDraft({ ...chartDraft, unit: e.currentTarget.value })}
                        />
                      </label>
                    </>
                  )}

                  {chartDraft.chartType === 'heatmap' && (
                    <label>
                      列维度 / 分组字段
                      <input
                        aria-label="列维度字段"
                        list="bi-ds-fields"
                        value={chartDraft.seriesField ?? chartDraft.pivotCols?.[0] ?? ''}
                        onChange={(e) => setChartDraft({ ...chartDraft, seriesField: e.currentTarget.value, pivotCols: e.currentTarget.value ? [e.currentTarget.value] : undefined })}
                      />
                    </label>
                  )}

                  {chartDraft.chartType === 'kpi' && (
                    <>
                      <label>
                        单位（可选）
                        <input aria-label="KPI 单位" value={chartDraft.unit ?? ''} placeholder="如：元 / %" onChange={(e) => setChartDraft({ ...chartDraft, unit: e.currentTarget.value })} />
                      </label>
                      <label>
                        对比字段（可选）
                        <input aria-label="KPI 对比字段" list="bi-ds-fields" value={chartDraft.kpiCompareField ?? ''} onChange={(e) => setChartDraft({ ...chartDraft, kpiCompareField: e.currentTarget.value })} />
                      </label>
                    </>
                  )}
                </div>

                {chartDraft.chartType === 'boxplot' && (
                  <small style={{ color: 'var(--muted)', fontSize: '0.74rem' }}>
                    箱线图按维度字段分组，自动计算 [最小值, Q1, 中位数, Q3, 最大值] 五数分布。
                  </small>
                )}

                <datalist id="bi-ds-fields">
                  {dsFieldNames.map((fn) => <option key={fn} value={fn} />)}
                </datalist>

                <div className="db-p3-check-grid">
                  <label className="db-inline-mini-check">
                    <input type="checkbox" checked={chartDraft.showLegend !== false} onChange={(e) => setChartDraft({ ...chartDraft, showLegend: e.currentTarget.checked })} />
                    显示图例
                  </label>
                  <label className="db-inline-mini-check">
                    <input type="checkbox" checked={Boolean(chartDraft.showLabels)} onChange={(e) => setChartDraft({ ...chartDraft, showLabels: e.currentTarget.checked })} />
                    显示数值标签
                  </label>
                  {chartDraft.chartType === 'pivot' && (
                    <>
                      <label className="db-inline-mini-check">
                        <input
                          type="checkbox"
                          checked={Boolean(chartDraft.pivotShowSubtotals)}
                          onChange={(e) => setChartDraft({ ...chartDraft, pivotShowSubtotals: e.currentTarget.checked })}
                        />
                        显示行/列小计与总计
                      </label>
                      <label className="db-inline-mini-check">
                        <input
                          type="checkbox"
                          checked={Boolean(chartDraft.pivotColorScale)}
                          onChange={(e) => setChartDraft({ ...chartDraft, pivotColorScale: e.currentTarget.checked })}
                        />
                        条件格式色阶
                      </label>
                    </>
                  )}
                </div>

                <CalculatedFieldsEditor
                  title="图表计算字段"
                  fields={chartCalcList}
                  inheritedFields={dsCalcInherited}
                  onChange={(nextCalc) => setChartDraft(setChartCalculatedFields(chartDraft, nextCalc))}
                />
              </form>
            </div>
            <footer className="rd-dialog-footer">
              <button type="button" className="rd-button" onClick={() => setChartModalOpen(false)}>取消</button>
              <button type="submit" form="db-bi-chart-form" className="rd-button primary" disabled={!chartDraft.title.trim() || !chartDraft.datasourceId}>应用图表</button>
            </footer>
          </Modal>
        );
      })()}
    </div>
  );
}

export default DbBiDashboardPane;
