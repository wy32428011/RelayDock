import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3, ChevronLeft, ChevronRight, Database, Download, Edit3, FileDown, FileText,
  Filter, Maximize2, Minimize2, Plus, RefreshCw, Save, Sparkles, Trash2, Upload, X,
} from 'lucide-react';
import { init as initEChart, use as useECharts, type ECharts } from 'echarts/core';
import {
  BarChart,
  FunnelChart,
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
  LineChart,
  PieChart,
  ScatterChart,
  HeatmapChart,
  FunnelChart,
  RadarChart,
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

export function datasourceHasField(ds: DbBiDatasource | undefined, field: string): boolean {
  const target = field.trim().toLowerCase();
  if (!target || !ds) return false;
  return (ds.fields ?? []).some((f) => f.name.trim().toLowerCase() === target);
}

export interface BiChartQueryPlan {
  groupBy?: string[];
  aggregations?: DbBiAggregation[];
  preAggregated: boolean;
}

function pushUniqueField(list: string[], field: string | undefined): void {
  const clean = (field ?? '').trim();
  if (!clean) return;
  if (!list.some((item) => item.toLowerCase() === clean.toLowerCase())) {
    list.push(clean);
  }
}

export function buildBiChartQueryPlan(chart: DbBiChartConfig): BiChartQueryPlan {
  if (chart.chartType === 'table' || chart.chartType === 'scatter') {
    return { preAggregated: false };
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

  if (chart.chartType === 'kpi') {
    const measureFields: string[] = [];
    pushUniqueField(measureFields, chart.valueField || chart.yFields?.[0] || chart.aggregations?.[0]?.field);
    pushUniqueField(measureFields, chart.kpiCompareField);
    if (measureFields.length === 0) {
      return { preAggregated: false };
    }
    return {
      aggregations: measureFields.map(makeAgg),
      preAggregated: true,
    };
  }

  if (chart.chartType === 'pivot' || chart.chartType === 'heatmap') {
    const groupBy: string[] = [];
    if (chart.chartType === 'pivot') {
      for (const f of chart.pivotRows ?? []) pushUniqueField(groupBy, f);
      if (groupBy.length === 0) pushUniqueField(groupBy, chart.xField || chart.categoryField);
      for (const f of chart.pivotCols ?? []) pushUniqueField(groupBy, f);
      if (groupBy.length < 2) pushUniqueField(groupBy, chart.seriesField);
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
      return { preAggregated: false };
    }
    const aggregations = measureFields.length > 0 ? measureFields.map(makeAgg) : undefined;
    return {
      ...(groupBy.length > 0 ? { groupBy } : {}),
      ...(aggregations ? { aggregations } : {}),
      preAggregated: Boolean(aggregations && aggregations.length > 0),
    };
  }

  // bar / stacked_bar / line / area / pie / donut / funnel / radar
  const groupBy: string[] = [];
  const dimField = (chart.xField || chart.categoryField || '').trim();
  if (dimField) {
    pushUniqueField(groupBy, dimField);
  } else {
    for (const g of chart.groupBy ?? []) pushUniqueField(groupBy, g);
  }
  const measureFields: string[] = [];
  for (const yf of chart.yFields ?? []) pushUniqueField(measureFields, yf);
  if (measureFields.length === 0) {
    pushUniqueField(measureFields, chart.valueField || chart.aggregations?.[0]?.field);
  }

  if (groupBy.length === 0) {
    return { preAggregated: false };
  }
  const aggregations = measureFields.length > 0 ? measureFields.map(makeAgg) : undefined;
  return {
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

function buildEChartsOption(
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

function buildPivotMatrix(
  columns: string[],
  rows: unknown[][],
  rowField: string,
  colField: string,
  valField: string,
  aggOp: DbBiAggregationOp,
  preAggregated = false,
): { rowKeys: string[]; colKeys: string[]; cells: Map<string, number> } {
  const firstColIdx = new Map<string, number>();
  const lastColIdx = new Map<string, number>();
  columns.forEach((c, i) => {
    const lower = c.toLowerCase();
    if (!firstColIdx.has(lower)) firstColIdx.set(lower, i);
    lastColIdx.set(lower, i);
  });
  const rIdx = firstColIdx.get(rowField.toLowerCase()) ?? 0;
  const cIdx = firstColIdx.get(colField.toLowerCase()) ?? 1;
  const vIdx = lastColIdx.get(valField.toLowerCase()) ?? Math.min(2, columns.length - 1);
  const effectiveOp = resolveEffectiveAggOp(aggOp, preAggregated);

  const rowSet = new Set<string>();
  const colSet = new Set<string>();
  const buckets = new Map<string, unknown[]>();
  for (const row of rows) {
    const rk = String(row[rIdx] ?? '(空)');
    const ck = String(row[cIdx] ?? '(空)');
    rowSet.add(rk);
    colSet.add(ck);
    const key = `${rk}\u0000${ck}`;
    const arr = buckets.get(key) ?? [];
    arr.push(row[vIdx]);
    buckets.set(key, arr);
  }
  const cells = new Map<string, number>();
  for (const [k, vals] of buckets.entries()) {
    cells.set(k, Number(computeAggregation(vals, effectiveOp).toFixed(2)));
  }
  return { rowKeys: Array.from(rowSet), colKeys: Array.from(colSet), cells };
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

function defaultLayoutForCharts(charts: DbBiChartConfig[], prev?: DbBiLayoutItem[]): DbBiLayoutItem[] {
  const byId = new Map((prev ?? []).map((item) => [item.chartId, item]));
  return charts.map((c, idx) => {
    const existing = byId.get(c.id);
    if (existing) return existing;
    const defaultW = c.chartType === 'kpi' ? 4 : 6;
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
  const [dashboardDirty, setDashboardDirty] = useState(false);

  const [chartDataMap, setChartDataMap] = useState<Record<string, { loading: boolean; error?: string; result?: DbBiDatasourceQueryResult; preAggregated?: boolean }>>({});
  const [fileTokensByDs, setFileTokensByDs] = useState<Record<string, { token: string; name: string }>>({});
  const [crossFilter, setCrossFilter] = useState<CrossFilterState>();
  const [presentationMode, setPresentationMode] = useState(false);
  const [autoRefreshSec, setAutoRefreshSec] = useState<0 | 15 | 30 | 60>(0);
  const [dragChartId, setDragChartId] = useState<string>();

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

  // SQL seed state
  const [activeSqlSeed, setActiveSqlSeed] = useState<DbBiSeedFromSql>();
  const lastSeedNonce = useRef(0);
  const chartExportGettersRef = useRef<Map<string, () => string>>(new Map());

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
          if (got?.dashboard) setActiveDashboard(got.dashboard);
        } catch {
          const found = nextDash.find((d) => d.id === initialDashboardId);
          if (found) setActiveDashboard(found);
        }
      } else if (nextDash.length > 0) {
        setActiveDashboard((prev) => prev ?? nextDash[0]);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }, [activeWorkspaceId, api, initialDashboardId, initialWorkspaceId, loadWorkspaceChildren]);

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
        const nextCharts = [...(prev.charts ?? []), tempChart];
        return {
          ...prev,
          charts: nextCharts,
          layout: {
            columns: 12,
            rowHeight: 68,
            items: defaultLayoutForCharts(nextCharts, prev.layout?.items),
          },
        };
      }
      return {
        id: '',
        workspaceId: activeWorkspaceId,
        name: sqlSeed.title || 'SQL 即席分析仪表板',
        charts: [tempChart],
        filters: [],
        layout: { columns: 12, rowHeight: 68, items: defaultLayoutForCharts([tempChart]) },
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

    const mergedFilters: DbBiFilter[] = [
      ...(globalFilters ?? []),
      ...(chart.filters ?? []),
    ];
    if (
      activeCrossFilter
      && activeCrossFilter.sourceChartId !== chart.id
      && datasourceHasField(ds, activeCrossFilter.field)
    ) {
      mergedFilters.push({
        field: activeCrossFilter.field,
        operator: 'eq',
        value: activeCrossFilter.value,
      });
    }

    const plan = buildBiChartQueryPlan(chart);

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
  ) => {
    if (!dash) return;
    for (const chart of dash.charts ?? []) {
      void queryChart(chart, datasources, dash.filters ?? [], activeLinkFilter);
    }
  }, [crossFilter, datasources, queryChart]);

  // Query charts when activeDashboard changes
  const activeDashboardKey = activeDashboard
    ? `${activeDashboard.id}:${JSON.stringify((activeDashboard.charts ?? []).map((c) => ({
      id: c.id,
      chartType: c.chartType,
      datasourceId: c.datasourceId,
      xField: c.xField,
      yFields: c.yFields,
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
    })))}:${JSON.stringify(activeDashboard.filters ?? [])}`
    : '';
  useEffect(() => {
    if (!activeDashboard) return;
    refreshDashboardCharts(activeDashboard, crossFilter);
  }, [activeDashboardKey, crossFilter]);

  // Auto-refresh interval with guaranteed unmount cleanup
  useEffect(() => {
    if (autoRefreshSec <= 0 || !activeDashboard) return;
    const timer = window.setInterval(() => {
      refreshDashboardCharts(activeDashboard, crossFilter);
    }, autoRefreshSec * 1000);
    return () => window.clearInterval(timer);
  }, [activeDashboard, autoRefreshSec, crossFilter, refreshDashboardCharts]);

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
      const res = await api.call('db.bi.datasource.query', {
        sourceType: dsType,
        ...(dsType !== 'local_file' && dsConnId ? { connectionId: dsConnId } : {}),
        ...(dsType !== 'local_file' && dsDatabase.trim() ? { database: dsDatabase.trim() } : {}),
        ...(dsType === 'db_query' ? { sql: dsSql } : {}),
        ...(dsType === 'db_table' ? { table: dsTable.trim() } : {}),
        ...(dsType === 'local_file' && dsFileToken ? { fileToken: dsFileToken } : {}),
        limit: 50,
      });
      const inferred: DbBiField[] = (res.columns ?? []).map((c) => ({
        name: c.name,
        dataType: c.canonicalType,
        role: NUMERIC_CANONICAL_TYPES.has(c.canonicalType) ? 'measure' : 'dimension',
      }));
      setDsFields(inferred);
      setDsPreviewRows(res.rows ?? []);
      setNotice(`只读预览成功：返回 ${(res.rows ?? []).length} 行、${inferred.length} 个字段（${res.elapsedMs} ms）。`);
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
        ...(dsFields.length > 0 ? { fields: dsFields } : {}),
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
    const seedIds = Array.from(new Set([
      ...(activeDashboard.charts ?? [])
        .map((c) => c.datasourceId)
        .filter((id) => id.startsWith('seed-ds-')),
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

      const updatedCharts = (activeDashboard.charts ?? []).map((c) => {
        const mappedId = idMap.get(c.datasourceId);
        return mappedId ? { ...c, datasourceId: mappedId } : c;
      });
      const savedDashRes = await api.call('db.bi.dashboard.save', {
        dashboard: {
          ...(activeDashboard.id ? { id: activeDashboard.id } : {}),
          workspaceId: wsId,
          name: activeDashboard.name.trim() || 'SQL 即席分析仪表板',
          charts: updatedCharts,
          filters: activeDashboard.filters ?? [],
          layout: {
            columns: 12,
            rowHeight: 68,
            items: defaultLayoutForCharts(updatedCharts, activeDashboard.layout?.items),
          },
        },
      });
      const persistedSeedSet = new Set(seedIds);
      const savedRealIds = new Set(savedRealDsList.map((d) => d.id));
      setDatasources((prev) => [
        ...savedRealDsList,
        ...prev.filter((d) => !persistedSeedSet.has(d.id) && !savedRealIds.has(d.id)),
      ]);
      const nextDashboards = [savedDashRes.dashboard, ...dashboards.filter((d) => d.id !== savedDashRes.dashboard.id)];
      setActiveDashboard(savedDashRes.dashboard);
      setDashboards(nextDashboards);
      onDashboardsChanged?.(nextDashboards);
      setActiveSqlSeed(undefined);
      setDashboardDirty(false);
      setNotice(`已保存 SQL 数据源与仪表板「${savedDashRes.dashboard.name}」。`);
      onLog?.('success', 'BI 仪表板', `保存 SQL 数据源与仪表板「${savedDashRes.dashboard.name}」`);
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
      const res = await api.call('db.bi.dashboard.save', {
        dashboard: {
          workspaceId: wsId,
          name: `分析仪表板 ${dashboards.length + 1}`,
          layout: { columns: 12, rowHeight: 68, items: [] },
          charts: [],
          filters: [],
        },
      });
      const next = [res.dashboard, ...dashboards.filter((d) => d.id !== res.dashboard.id)];
      setDashboards(next);
      onDashboardsChanged?.(next);
      setActiveDashboard(res.dashboard);
      setDashboardDirty(false);
      setCrossFilter(undefined);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleSaveDashboard() {
    if (!activeDashboard || busy) return;
    if ((activeDashboard.charts ?? []).some((c) => c.datasourceId.startsWith('seed-ds-'))) {
      await handlePersistSqlSeed();
      return;
    }
    setBusy(true);
    setError('');
    try {
      const wsId = await ensureActiveWorkspace();
      const draft: DbBiDashboardDraft = {
        ...(activeDashboard.id ? { id: activeDashboard.id } : {}),
        workspaceId: wsId,
        name: activeDashboard.name.trim() || '未命名仪表板',
        charts: activeDashboard.charts ?? [],
        filters: activeDashboard.filters ?? [],
        layout: {
          columns: 12,
          rowHeight: 68,
          items: defaultLayoutForCharts(activeDashboard.charts ?? [], activeDashboard.layout?.items),
        },
      };
      const res = await api.call('db.bi.dashboard.save', { dashboard: draft });
      const next = [res.dashboard, ...dashboards.filter((d) => d.id !== res.dashboard.id)];
      setDashboards(next);
      onDashboardsChanged?.(next);
      setActiveDashboard(res.dashboard);
      setDashboardDirty(false);
      setNotice(`已保存仪表板「${res.dashboard.name}」。`);
      onLog?.('success', 'BI 仪表板', `保存仪表板「${res.dashboard.name}」`);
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
      if (activeDashboard?.id === id) setActiveDashboard(next[0]);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function mutateDashboard(updater: (dash: DbBiDashboard) => DbBiDashboard) {
    setActiveDashboard((prev) => (prev ? updater(prev) : prev));
    setDashboardDirty(true);
  }

  function openNewChartModal() {
    const firstDs = datasources[0];
    const fields = firstDs?.fields ?? [];
    const dim = fields.find((f) => f.role !== 'measure')?.name ?? fields[0]?.name ?? '';
    const measure = fields.find((f) => f.role === 'measure')?.name ?? fields[1]?.name ?? fields[0]?.name ?? '';
    setChartDraft({
      id: makeBiId('chart'),
      title: `新建图表 ${(activeDashboard?.charts?.length ?? 0) + 1}`,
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
    setChartModalOpen(true);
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
    mutateDashboard((dash) => {
      const exists = (dash.charts ?? []).some((c) => c.id === normalizedChart.id);
      const nextCharts = exists
        ? (dash.charts ?? []).map((c) => (c.id === normalizedChart.id ? normalizedChart : c))
        : [...(dash.charts ?? []), normalizedChart];
      return {
        ...dash,
        charts: nextCharts,
        layout: {
          columns: 12,
          rowHeight: 68,
          items: defaultLayoutForCharts(nextCharts, dash.layout?.items),
        },
      };
    });
    setChartModalOpen(false);
    setChartDraft(undefined);
  }

  function updateCardSpan(chartId: string, patch: Partial<Pick<DbBiLayoutItem, 'w' | 'h'>>) {
    mutateDashboard((dash) => {
      const items = defaultLayoutForCharts(dash.charts ?? [], dash.layout?.items).map((item) => (
        item.chartId === chartId ? { ...item, ...patch } : item
      ));
      return { ...dash, layout: { columns: 12, rowHeight: 68, items } };
    });
  }

  function reorderChart(sourceId: string, targetId: string) {
    if (!sourceId || !targetId || sourceId === targetId) return;
    mutateDashboard((dash) => {
      const list = [...(dash.charts ?? [])];
      const fromIdx = list.findIndex((c) => c.id === sourceId);
      const toIdx = list.findIndex((c) => c.id === targetId);
      if (fromIdx < 0 || toIdx < 0) return dash;
      const [moved] = list.splice(fromIdx, 1);
      list.splice(toIdx, 0, moved);
      return {
        ...dash,
        charts: list,
        layout: { columns: 12, rowHeight: 68, items: defaultLayoutForCharts(list, dash.layout?.items) },
      };
    });
  }

  function moveChartByDelta(chartId: string, delta: -1 | 1) {
    if (!activeDashboard) return;
    const list = activeDashboard.charts ?? [];
    const idx = list.findIndex((c) => c.id === chartId);
    const targetIdx = idx + delta;
    if (idx < 0 || targetIdx < 0 || targetIdx >= list.length) return;
    reorderChart(chartId, list[targetIdx].id);
  }

  function removeChart(chartId: string) {
    mutateDashboard((dash) => ({
      ...dash,
      charts: (dash.charts ?? []).filter((c) => c.id !== chartId),
      layout: {
        columns: 12,
        rowHeight: 68,
        items: (dash.layout?.items ?? []).filter((it) => it.chartId !== chartId),
      },
    }));
    if (crossFilter?.sourceChartId === chartId) setCrossFilter(undefined);
  }

  function buildReportSections(): DbBiReportSection[] {
    if (!activeDashboard) return [];
    return (activeDashboard.charts ?? []).map((chart) => {
      const entry = chartDataMap[chart.id];
      const data = entry?.result;
      const preAggregated = Boolean(entry?.preAggregated);
      const chartDs = datasources.find((d) => d.id === chart.datasourceId);
      const cols = (data?.columns ?? []).map((c) => c.name);
      const rawRows = data?.rows ?? [];
      const shouldCrossFilter = Boolean(
        crossFilter && crossFilter.sourceChartId !== chart.id && datasourceHasField(chartDs, crossFilter.field),
      );
      const filteredRows = shouldCrossFilter && crossFilter
        ? applyBiFilters(cols, rawRows, [{ field: crossFilter.field, operator: 'eq', value: crossFilter.value }])
        : rawRows;
      const getter = chartExportGettersRef.current.get(chart.id);
      const imageDataUrl = getter ? getter() : undefined;
      if (chart.chartType === 'kpi') {
        const vField = chart.valueField || chart.yFields?.[0] || cols[0];
        const vIdx = cols.findIndex((c) => c.toLowerCase() === (vField ?? '').toLowerCase());
        const op = chart.aggregations?.[0]?.op ?? 'sum';
        const effectiveOp = resolveEffectiveAggOp(op, preAggregated);
        const val = computeAggregation(filteredRows.map((r) => (vIdx >= 0 ? r[vIdx] : r[0])), effectiveOp);
        return {
          title: chart.title,
          ...(chart.subtitle ? { subtitle: chart.subtitle } : {}),
          chartType: chart.chartType,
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
    if (!activeDashboard || (activeDashboard.charts ?? []).length === 0) {
      setError('当前仪表板尚无图表，无法导出离线报告。');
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
    for (const st of Object.values(chartDataMap)) {
      for (const c of st.result?.columns ?? []) names.add(c.name);
    }
    return Array.from(names);
  }, [chartDataMap, datasources]);

  const layoutByChartId = useMemo(() => {
    const map = new Map<string, DbBiLayoutItem>();
    for (const item of defaultLayoutForCharts(activeDashboard?.charts ?? [], activeDashboard?.layout?.items)) {
      map.set(item.chartId, item);
    }
    return map;
  }, [activeDashboard?.charts, activeDashboard?.layout?.items]);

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
                        setActiveDashboard(undefined);
                        return loadWorkspaceChildren(nextWsId).then(({ dashboards: nextD }) => {
                          if (nextD[0]) setActiveDashboard(nextD[0]);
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
                  void loadWorkspaceChildren(id).then(({ dashboards: nextD }) => setActiveDashboard(nextD[0]));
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
                  {datasources.map((ds) => (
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
                          <small>{ds.sourceType} · {(ds.fields ?? []).length} 字段</small>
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
                  ))}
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
                <p className="db-muted-pad">点击「新建」创建 12 列自由网格仪表板。</p>
              ) : (
                <ul className="db-simple-list">
                  {dashboards.map((dash) => (
                    <li key={dash.id} className="db-simple-row">
                      <button
                        type="button"
                        className={`db-simple-main${activeDashboard?.id === dash.id ? ' is-selected' : ''}`}
                        onClick={() => {
                          setActiveDashboard(dash);
                          setDashboardDirty(false);
                          setCrossFilter(undefined);
                        }}
                      >
                        <BarChart3 size={12} aria-hidden="true" />
                        <div>
                          <strong>{dash.name}</strong>
                          <small>{(dash.charts ?? []).length} 个图表卡</small>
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
                  ))}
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
                {(activeDashboard.filters ?? []).map((flt, idx) => {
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
                          onClick={() => mutateDashboard((d) => ({ ...d, filters: (d.filters ?? []).filter((_, i) => i !== idx) }))}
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
                    mutateDashboard((d) => ({ ...d, filters: [...(d.filters ?? []), flt] }));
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
                  先在左侧添加只读数据源（SQL 查询 / 表 / 本地 CSV/Excel），再新建 12 列自由网格仪表板并编排多维图表；也可以在 SQL 编辑器结果栏一键点击「生成图表」。
                </EmptyState>
              </div>
            ) : (activeDashboard.charts ?? []).length === 0 ? (
              <div className="db-pad">
                <EmptyState icon={<BarChart3 size={22} />} title={`仪表板「${activeDashboard.name}」尚无图表`}>
                  点击上方「添加图表卡」选择数据源与柱状/折线/饼图/雷达/热力/漏斗/KPI/透视表。
                </EmptyState>
              </div>
            ) : (
              <div className="db-bi-grid-12" aria-label="BI 12 列自由网格仪表板">
                {(activeDashboard.charts ?? []).map((chart, idx) => {
                  const layout = layoutByChartId.get(chart.id) ?? { chartId: chart.id, x: 0, y: 0, w: 6, h: 4 };
                  const state = chartDataMap[chart.id];
                  const preAggregated = Boolean(state?.preAggregated);
                  const chartDs = datasources.find((d) => d.id === chart.datasourceId);
                  const cols = (state?.result?.columns ?? []).map((c) => c.name);
                  const rawRows = state?.result?.rows ?? [];
                  const isLinkedTarget = Boolean(
                    crossFilter && crossFilter.sourceChartId !== chart.id && datasourceHasField(chartDs, crossFilter.field),
                  );
                  const effectiveRows = isLinkedTarget && crossFilter
                    ? applyBiFilters(cols, rawRows, [{ field: crossFilter.field, operator: 'eq', value: crossFilter.value }])
                    : rawRows;
                  const linkField = chart.xField || chart.categoryField || cols[0] || '';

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
                      className={`db-bi-card${crossFilter?.sourceChartId === chart.id ? ' is-link-source' : ''}${isLinkedTarget ? ' is-link-target' : ''}`}
                      style={{ gridColumn: `span ${Math.min(12, Math.max(3, layout.w))}`, gridRow: `span ${Math.min(8, Math.max(2, layout.h))}` }}
                      draggable={!presentationMode}
                      onDragStart={() => setDragChartId(chart.id)}
                      onDragOver={(e) => { if (!presentationMode) e.preventDefault(); }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (dragChartId) reorderChart(dragChartId, chart.id);
                        setDragChartId(undefined);
                      }}
                    >
                      <header className="db-bi-card-head">
                        <div className="db-bi-card-titles">
                          <strong>{chart.title}</strong>
                          <small>{DB_BI_CHART_TYPE_LABELS[chart.chartType]}{chart.subtitle ? ` · ${chart.subtitle}` : ''}</small>
                          {isLinkedTarget && <Badge tone="info">已联动过滤</Badge>}
                        </div>
                        {!presentationMode && (
                          <div className="db-toolbar-group">
                            <select
                              aria-label={`${chart.title} 列宽`}
                              className="db-mini-select"
                              value={layout.w}
                              onChange={(e) => updateCardSpan(chart.id, { w: Number(e.currentTarget.value) })}
                            >
                              <option value={4}>4/12</option>
                              <option value={6}>6/12</option>
                              <option value={8}>8/12</option>
                              <option value={12}>12/12</option>
                            </select>
                            <select
                              aria-label={`${chart.title} 行高`}
                              className="db-mini-select"
                              value={layout.h}
                              onChange={(e) => updateCardSpan(chart.id, { h: Number(e.currentTarget.value) })}
                            >
                              <option value={2}>矮</option>
                              <option value={4}>中</option>
                              <option value={6}>高</option>
                            </select>
                            <button type="button" className="db-icon-btn" disabled={idx === 0} aria-label={`前移 ${chart.title}`} onClick={() => moveChartByDelta(chart.id, -1)}>
                              <ChevronLeft size={12} aria-hidden="true" />
                            </button>
                            <button type="button" className="db-icon-btn" disabled={idx === (activeDashboard.charts ?? []).length - 1} aria-label={`后移 ${chart.title}`} onClick={() => moveChartByDelta(chart.id, 1)}>
                              <ChevronRight size={12} aria-hidden="true" />
                            </button>
                            <button type="button" className="db-icon-btn" aria-label={`导出 PNG ${chart.title}`} onClick={() => void handleExportSingleChartPng(chart)}>
                              <Download size={12} aria-hidden="true" />
                            </button>
                            <button type="button" className="db-icon-btn" aria-label={`编辑图表 ${chart.title}`} onClick={() => { setChartDraft(chart); setChartModalOpen(true); }}>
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
                          const rField = chart.pivotRows?.[0] || chart.xField || cols[0] || '';
                          const cField = chart.pivotCols?.[0] || chart.seriesField || cols[1] || cols[0] || '';
                          const vField = chart.valueField || chart.yFields?.[0] || cols[2] || cols[1] || cols[0] || '';
                          const op = chart.aggregations?.[0]?.op ?? 'sum';
                          const matrix = buildPivotMatrix(cols, effectiveRows, rField, cField, vField, op, preAggregated);
                          return (
                            <div className="db-p3-table-wrap">
                              <table className="db-mini-table">
                                <thead>
                                  <tr>
                                    <th>{rField} \ {cField}</th>
                                    {matrix.colKeys.map((ck) => <th key={ck}>{ck}</th>)}
                                  </tr>
                                </thead>
                                <tbody>
                                  {matrix.rowKeys.map((rk) => (
                                    <tr key={rk} onClick={() => triggerCrossFilter(rk)}>
                                      <td><strong>{rk}</strong></td>
                                      {matrix.colKeys.map((ck) => <td key={ck}>{matrix.cells.get(`${rk}\u0000${ck}`) ?? 0}</td>)}
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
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
                    </article>
                  );
                })}
              </div>
            )}
          </div>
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
      {dsModalOpen && (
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
      )}

      {/* Modal: Chart Config Builder */}
      {chartModalOpen && chartDraft && (() => {
        const selectedDs = datasources.find((d) => d.id === chartDraft.datasourceId);
        const dsFieldNames = (selectedDs?.fields ?? []).map((f) => f.name);
        const currentAggOp: DbBiAggregationOp = chartDraft.aggregations?.[0]?.op ?? 'sum';
        const currentYField = chartDraft.yFields?.[0] ?? chartDraft.valueField ?? '';
        return (
          <Modal title="配置 BI 图表卡" onDismiss={() => setChartModalOpen(false)}>
            <div className="rd-dialog-body">
              <form id="db-bi-chart-form" className="rd-form" onSubmit={handleSaveChartDraft}>
                <div className="rd-fields">
                  <label>
                    图表标题
                    <input aria-label="图表标题" required value={chartDraft.title} onChange={(e) => setChartDraft({ ...chartDraft, title: e.currentTarget.value })} />
                  </label>
                  <label>
                    图表类型
                    <select aria-label="图表类型" value={chartDraft.chartType} onChange={(e) => setChartDraft({ ...chartDraft, chartType: e.currentTarget.value as DbBiChartType })}>
                      {dbBiChartTypes.map((ct) => <option key={ct} value={ct}>{DB_BI_CHART_TYPE_LABELS[ct]}</option>)}
                    </select>
                  </label>
                  <label>
                    数据源
                    <select aria-label="图表数据源" value={chartDraft.datasourceId} onChange={(e) => setChartDraft({ ...chartDraft, datasourceId: e.currentTarget.value })}>
                      {datasources.map((ds) => <option key={ds.id} value={ds.id}>{ds.name}</option>)}
                    </select>
                  </label>
                  <label>
                    维度字段 (X / 分类 / 行)
                    <input
                      aria-label="维度字段"
                      list="bi-ds-fields"
                      value={chartDraft.xField ?? ''}
                      onChange={(e) => setChartDraft({ ...chartDraft, xField: e.currentTarget.value, pivotRows: e.currentTarget.value ? [e.currentTarget.value] : undefined })}
                    />
                  </label>
                  <label>
                    度量字段 (Y / 指标值)
                    <input
                      aria-label="度量字段"
                      list="bi-ds-fields"
                      value={currentYField}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        const aggs: DbBiAggregation[] = v ? [{ field: v, op: currentAggOp, alias: v }] : [];
                        setChartDraft({ ...chartDraft, yFields: v ? [v] : [], valueField: v || undefined, aggregations: aggs });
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
                        setChartDraft({ ...chartDraft, aggregations: currentYField ? [{ field: currentYField, op, alias: currentYField }] : [] });
                      }}
                    >
                      {dbBiAggregationOps.map((op) => <option key={op} value={op}>{DB_BI_AGGREGATION_LABELS[op]}</option>)}
                    </select>
                  </label>
                  {(chartDraft.chartType === 'pivot' || chartDraft.chartType === 'heatmap') && (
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
                </div>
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
