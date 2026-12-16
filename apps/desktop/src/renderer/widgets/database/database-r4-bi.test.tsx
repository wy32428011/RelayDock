import fs from 'node:fs';
import path from 'node:path';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbBiChartConfig,
  DbBiDashboard,
  DbBiDatasource,
  DbBiWorkspace,
  DbConnection,
} from '@relaydock/protocol';
import {
  buildBiChartQueryPlan,
  buildEChartsOption,
  buildMultiLevelPivot,
  computeBoxplotStats,
  datasourceHasField,
  DbBiDashboardPane,
  getChartCalculatedFields,
  normalizeDashboardPages,
  setChartCalculatedFields,
} from './bi-dashboard';

const mysqlConn: DbConnection = {
  id: 'conn-r4-bi',
  name: '分析主库 MySQL',
  engine: 'mysql',
  envTag: 'dev',
  readOnly: true,
  safeMode: true,
  host: '127.0.0.1',
  port: 3306,
  databaseName: 'analytics',
  username: 'bi_ro',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleWorkspace: DbBiWorkspace = {
  id: 'ws-r4',
  name: 'R4 经营分析工作区',
  description: 'Wave R4 BI 完全体测试工作区',
  datasourceCount: 1,
  dashboardCount: 1,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleDatasource: DbBiDatasource = {
  id: 'ds-r4-sales',
  workspaceId: 'ws-r4',
  name: '全国区域营收明细',
  sourceType: 'db_query',
  connectionId: mysqlConn.id,
  querySpec: {
    database: 'analytics',
    sql: 'SELECT region, city, year, quarter, revenue, cost, orders, volume FROM sales',
  },
  fields: [
    { name: 'region', dataType: 'string', role: 'dimension' },
    { name: 'city', dataType: 'string', role: 'dimension' },
    { name: 'year', dataType: 'string', role: 'dimension' },
    { name: 'quarter', dataType: 'string', role: 'dimension' },
    { name: 'revenue', dataType: 'decimal', role: 'measure' },
    { name: 'cost', dataType: 'decimal', role: 'measure' },
    { name: 'orders', dataType: 'int', role: 'measure' },
    { name: 'volume', dataType: 'int', role: 'measure' },
  ],
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleDashboard: DbBiDashboard = {
  id: 'dash-r4-1',
  workspaceId: 'ws-r4',
  name: '经营全景多页看板',
  layout: {
    columns: 12,
    rowHeight: 68,
    items: [
      { chartId: 'ch-rev-bar', x: 0, y: 0, w: 6, h: 4 },
      { chartId: 'ch-pivot-multi', x: 6, y: 0, w: 6, h: 4 },
    ],
  },
  charts: [
    {
      id: 'ch-rev-bar',
      title: '区域营收柱图',
      chartType: 'bar',
      datasourceId: sampleDatasource.id,
      xField: 'region',
      yFields: ['revenue'],
      aggregations: [{ field: 'revenue', op: 'sum', alias: 'revenue' }],
      showLegend: true,
    },
    {
      id: 'ch-pivot-multi',
      title: '区域城市交叉透视',
      chartType: 'pivot',
      datasourceId: sampleDatasource.id,
      pivotRows: ['region', 'city'],
      pivotCols: ['year', 'quarter'],
      pivotShowSubtotals: true,
      pivotColorScale: true,
      valueField: 'revenue',
      aggregations: [{ field: 'revenue', op: 'sum', alias: 'revenue' }],
    },
  ],
  filters: [],
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

function createBiMockBridge(
  overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {},
) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.bi.workspace.list':
        return { workspaces: [sampleWorkspace] };
      case 'db.bi.workspace.save':
        return { workspace: { ...sampleWorkspace, ...(params.workspace as Record<string, unknown>), id: 'ws-new-r4' } };
      case 'db.bi.datasource.list':
        return { datasources: [sampleDatasource] };
      case 'db.bi.datasource.save': {
        const draft = (params.datasource ?? {}) as Partial<DbBiDatasource>;
        return {
          datasource: {
            ...sampleDatasource,
            ...draft,
            id: draft.id || 'ds-new-r4',
            fields: draft.fields ?? sampleDatasource.fields,
          },
        };
      }
      case 'db.bi.datasource.query':
        return {
          columns: [
            { name: 'region', dbType: 'varchar', canonicalType: 'string', nullable: false },
            { name: 'city', dbType: 'varchar', canonicalType: 'string', nullable: false },
            { name: 'year', dbType: 'varchar', canonicalType: 'string', nullable: false },
            { name: 'quarter', dbType: 'varchar', canonicalType: 'string', nullable: false },
            { name: 'revenue', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
            { name: 'cost', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
            { name: 'orders', dbType: 'int', canonicalType: 'int', nullable: false },
            { name: 'volume', dbType: 'int', canonicalType: 'int', nullable: false },
          ],
          rows: [
            ['华东', '上海', '2025', 'Q1', 100, 60, 20, 50],
            ['华东', '上海', '2025', 'Q2', 150, 80, 30, 80],
            ['华东', '杭州', '2025', 'Q1', 80, 45, 15, 40],
            ['华东', '杭州', '2026', 'Q1', 120, 70, 25, 60],
            ['华北', '北京', '2025', 'Q1', 200, 110, 40, 100],
          ],
          truncated: false,
          elapsedMs: 9,
          pushedDown: true,
        };
      case 'db.bi.dashboard.list':
        return { dashboards: [sampleDashboard] };
      case 'db.bi.dashboard.get':
        return { dashboard: sampleDashboard };
      case 'db.bi.dashboard.save': {
        const draft = (params.dashboard ?? {}) as Partial<DbBiDashboard>;
        return {
          dashboard: {
            ...sampleDashboard,
            ...draft,
            id: draft.id || sampleDashboard.id,
          },
        };
      }
      case 'db.bi.dashboard.delete':
        return { deleted: true };
      default:
        return {};
    }
  });

  const api: Bridge = {
    call: call as unknown as Bridge['call'],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { api, call };
}

beforeAll(() => {
  if (typeof globalThis.ResizeObserver === 'undefined') {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  }
});

afterEach(() => {
  cleanup();
});

describe('Wave R4 BI Pure Helpers: Boxplot, Multi-Level Pivot, Advanced Charts & Calculated Fields', () => {
  it('computes accurate 5-number boxplot quartiles [min, Q1, median, Q3, max]', () => {
    expect(computeBoxplotStats([])).toEqual([0, 0, 0, 0, 0]);
    expect(computeBoxplotStats([42])).toEqual([42, 42, 42, 42, 42]);
    expect(computeBoxplotStats([50, 10, 40, 20, 30])).toEqual([10, 20, 30, 40, 50]);
    expect(computeBoxplotStats([1, 2, 3, 4])).toEqual([1, 1.75, 2.5, 3.25, 4]);
    // Filters nulls / non-numeric strings and parses numeric strings
    expect(computeBoxplotStats([null, '10', undefined, 'bad', 30, '20', 40])).toEqual([10, 17.5, 25, 32.5, 40]);
  });

  it('builds multi-level cross-tab pivot with nested headers, subtotals, grand total, and normalized color scale', () => {
    const cols = ['region', 'city', 'year', 'quarter', 'revenue'];
    const rows = [
      ['华东', '上海', '2025', 'Q1', 100],
      ['华东', '上海', '2025', 'Q2', 150],
      ['华东', '杭州', '2025', 'Q1', 80],
      ['华东', '杭州', '2026', 'Q1', 120],
      ['华北', '北京', '2025', 'Q1', 200],
    ];

    const pivot = buildMultiLevelPivot(rows, cols, {
      pivotRows: ['region', 'city'],
      pivotCols: ['year', 'quarter'],
      valueField: 'revenue',
      aggOp: 'sum',
      pivotShowSubtotals: true,
      pivotColorScale: true,
    });

    expect(pivot.rowFields).toEqual(['region', 'city']);
    expect(pivot.colFields).toEqual(['year', 'quarter']);
    expect(pivot.showSubtotals).toBe(true);
    expect(pivot.colorScale).toBe(true);

    // Row entries: 上海, 杭州, 华东小计, 北京, 华北小计, 总计
    expect(pivot.rowEntries.map((e) => e.kind)).toEqual(['data', 'data', 'subtotal', 'data', 'subtotal', 'total']);
    expect(pivot.rowEntries[2].label).toBe('华东 小计');
    expect(pivot.rowEntries[5].label).toBe('总计');

    // Col entries: 2025/Q1, 2025/Q2, 2025小计, 2026/Q1, 2026小计, 总计
    expect(pivot.colEntries.map((e) => e.kind)).toEqual(['data', 'data', 'subtotal', 'data', 'subtotal', 'total']);
    expect(pivot.colHeaderLevels).toHaveLength(2);
    expect(pivot.colHeaderLevels[0].map((h) => ({ label: h.label, colSpan: h.colSpan }))).toEqual([
      { label: '2025', colSpan: 3 },
      { label: '2026', colSpan: 2 },
      { label: '总计', colSpan: 1 },
    ]);

    // Exact cell math at data, subtotal, and grand-total intersections
    const cellVal = (rk: string, ck: string) => pivot.cells.get(`${rk}\u0001${ck}`)?.value;
    expect(cellVal('华东\u0000上海', '2025\u0000Q1')).toBe(100);
    expect(cellVal('华东\u0000上海', '__sub__\u00002025')).toBe(250);
    expect(cellVal('__sub__\u0000华东', '2025\u0000Q1')).toBe(180);
    expect(cellVal('__sub__\u0000华东', '__sub__\u00002025')).toBe(330);
    expect(cellVal('__sub__\u0000华东', '__total__')).toBe(450);
    expect(cellVal('__total__', '__total__')).toBe(650);

    // Color scale normalization only over data cells [80, 200]
    expect(pivot.minValue).toBe(80);
    expect(pivot.maxValue).toBe(200);
    const minCell = pivot.cells.get('华东\u0000杭州\u00012025\u0000Q1');
    const maxCell = pivot.cells.get('华北\u0000北京\u00012025\u0000Q1');
    const totalCell = pivot.cells.get('__total__\u0001__total__');
    expect(minCell?.normalized).toBe(0);
    expect(maxCell?.normalized).toBe(1);
    expect(minCell?.backgroundColor).toMatch(/^rgba\(\d+, \d+, \d+, 0\.\d+\)$/);
    expect(maxCell?.backgroundColor).toMatch(/^rgba\(\d+, \d+, \d+, 0\.\d+\)$/);
    expect(totalCell?.backgroundColor).toBeUndefined();
  });

  it('builds ECharts options and query plans for boxplot, bubble, gauge, combo, and calculated fields', () => {
    const cols = ['region', 'revenue', 'orders', 'volume'];
    const rows = [
      ['华东', 100, 10, 50],
      ['华东', 200, 20, 100],
      ['华东', 300, 30, 150],
      ['华北', 150, 15, 75],
    ];

    // Boxplot
    const boxChart: DbBiChartConfig = {
      id: 'c-box',
      title: '营收分布箱线图',
      chartType: 'boxplot',
      datasourceId: sampleDatasource.id,
      xField: 'region',
      valueField: 'revenue',
    };
    const boxOpt = buildEChartsOption(boxChart, cols, rows, false);
    expect(boxOpt.categories).toEqual(['华东', '华北']);
    const boxSeries = (boxOpt.option.series as Array<{ type: string; data: number[][] }>)[0];
    expect(boxSeries.type).toBe('boxplot');
    expect(boxSeries.data[0]).toEqual([100, 150, 200, 250, 300]);
    expect(boxSeries.data[1]).toEqual([150, 150, 150, 150, 150]);

    // Bubble (sizeField normalized symbolSize + 3D tooltip)
    const bubbleChart: DbBiChartConfig = {
      id: 'c-bub',
      title: '营收订单气泡图',
      chartType: 'bubble',
      datasourceId: sampleDatasource.id,
      xField: 'orders',
      yFields: ['revenue'],
      sizeField: 'volume',
      categoryField: 'region',
    };
    const bubOpt = buildEChartsOption(bubbleChart, cols, rows, true);
    const bubSeries = (bubOpt.option.series as Array<{ type: string; symbolSize: (v: unknown) => number }>)[0];
    expect(bubSeries.type).toBe('scatter');
    expect(bubSeries.symbolSize([10, 100, 50, '华东'])).toBe(10);
    expect(bubSeries.symbolSize([30, 300, 150, '华东'])).toBe(52);
    const bubTooltip = (bubOpt.option.tooltip as { formatter: (p: { value: unknown }) => string }).formatter({
      value: [20, 200, 100, '华东'],
    });
    expect(bubTooltip).toContain('orders');
    expect(bubTooltip).toContain('revenue');
    expect(bubTooltip).toContain('volume');

    // Gauge (min/max/unit)
    const gaugeChart: DbBiChartConfig = {
      id: 'c-gauge',
      title: '目标达成率',
      chartType: 'gauge',
      datasourceId: sampleDatasource.id,
      valueField: 'revenue',
      aggregations: [{ field: 'revenue', op: 'avg' }],
      gaugeMin: 0,
      gaugeMax: 500,
      unit: '万元',
    };
    const gaugeOpt = buildEChartsOption(gaugeChart, cols, rows, false);
    const gaugeSeries = (gaugeOpt.option.series as Array<{ type: string; min: number; max: number; data: Array<{ value: number }> }>)[0];
    expect(gaugeSeries.type).toBe('gauge');
    expect(gaugeSeries.min).toBe(0);
    expect(gaugeSeries.max).toBe(500);
    expect(gaugeSeries.data[0].value).toBe(187.5);

    // Combo (dual Y-axis: left bar yFields + right line y2Fields)
    const comboChart: DbBiChartConfig = {
      id: 'c-combo',
      title: '营收与订单组合图',
      chartType: 'combo',
      datasourceId: sampleDatasource.id,
      xField: 'region',
      yFields: ['revenue'],
      y2Fields: ['orders'],
      aggregations: [{ field: 'revenue', op: 'sum' }],
    };
    const comboOpt = buildEChartsOption(comboChart, cols, rows, false);
    expect(Array.isArray(comboOpt.option.yAxis)).toBe(true);
    expect(comboOpt.option.yAxis as unknown[]).toHaveLength(2);
    const comboSeries = comboOpt.option.series as Array<{ type: string; yAxisIndex: number; name: string }>;
    expect(comboSeries).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: 'revenue', type: 'bar', yAxisIndex: 0 }),
      expect.objectContaining({ name: 'orders', type: 'line', yAxisIndex: 1 }),
    ]));

    // Calculated fields + SQL pushdown query plan + datasourceHasField
    const dsWithCalc: DbBiDatasource = {
      ...sampleDatasource,
      fields: [
        ...sampleDatasource.fields,
        { name: 'profit', dataType: 'decimal', role: 'measure', expression: 'revenue - cost' },
      ],
    };
    const chartWithCalc = setChartCalculatedFields(comboChart, [
      { name: 'avg_order_val', dataType: 'decimal', role: 'measure', expression: 'round(revenue / orders, 2)' },
    ]);
    expect(datasourceHasField(dsWithCalc, 'profit')).toBe(true);
    expect(datasourceHasField(dsWithCalc, 'avg_order_val', getChartCalculatedFields(chartWithCalc))).toBe(true);

    const plan = buildBiChartQueryPlan(chartWithCalc, dsWithCalc);
    expect(plan.pushdownGroupBy).toBe(true);
    expect(plan.calculatedFields).toEqual([
      expect.objectContaining({ name: 'profit', expression: 'revenue - cost' }),
      expect.objectContaining({ name: 'avg_order_val', expression: 'round(revenue / orders, 2)' }),
    ]);
    expect(plan.aggregations).toEqual([
      { field: 'revenue', op: 'sum', alias: 'revenue' },
      { field: 'orders', op: 'sum', alias: 'orders' },
    ]);

    // Page normalization falls back cleanly for legacy single-page dashboards
    expect(normalizeDashboardPages(sampleDashboard)).toHaveLength(1);
  });

  it('enforces modular ECharts imports and zero unsafe browser primitives in bi-dashboard.tsx', () => {
    const src = fs.readFileSync(path.resolve(__dirname, 'bi-dashboard.tsx'), 'utf8');
    expect(src).toMatch(/from\s+['"]echarts\/core['"]/);
    expect(src).toMatch(/BoxplotChart/);
    expect(src).toMatch(/GaugeChart/);
    expect(src).not.toMatch(/from\s+['"]echarts['"]/);
    expect(src).not.toContain('dangerouslySetInnerHTML');
    expect(src).not.toMatch(/\bblob:/i);
    expect(src).not.toMatch(/\beval\s*\(/);
    expect(src).not.toMatch(/new\s+Function\s*\(/);
  });
});

describe('Wave R4 BI Dashboard UI Integration (DbBiDashboardPane)', () => {
  it('supports multi-page workbook create/rename/duplicate/switch/delete and mirrors page 1 on save', async () => {
    const { api, call } = createBiMockBridge();
    render(<DbBiDashboardPane api={api} connections={[mysqlConn]} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('经营全景多页看板')).toBeTruthy();
      expect(screen.getByRole('tablist', { name: '仪表板工作簿分页' })).toBeTruthy();
    });

    const pagesBar = screen.getByRole('tablist', { name: '仪表板工作簿分页' });
    expect(pagesBar.className).toContain('db-bi-pages-bar');
    expect(within(pagesBar).getByRole('tab', { name: /页面 1/ })).toBeTruthy();

    // Create Page 2
    fireEvent.click(within(pagesBar).getByRole('button', { name: '新建页面' }));
    await waitFor(() => {
      expect(within(pagesBar).getByRole('tab', { name: /页面 2/ })).toBeTruthy();
      expect(screen.getByText(/页面 2」尚无图表/)).toBeTruthy();
    });

    // Rename Page 2 -> 区域明细页
    fireEvent.click(within(pagesBar).getByRole('button', { name: '重命名页面' }));
    const renameInput = within(pagesBar).getByLabelText('重命名页面标题');
    fireEvent.change(renameInput, { target: { value: '区域明细页' } });
    fireEvent.click(within(pagesBar).getByRole('button', { name: '确定' }));
    await waitFor(() => {
      expect(within(pagesBar).getByRole('tab', { name: /区域明细页/ })).toBeTruthy();
    });

    // Switch back to Page 1 & Duplicate Page 1
    fireEvent.click(within(pagesBar).getByRole('tab', { name: /页面 1/ }));
    await waitFor(() => {
      expect(screen.getByText('区域营收柱图')).toBeTruthy();
    });
    fireEvent.click(within(pagesBar).getByRole('button', { name: '复制页面' }));
    await waitFor(() => {
      expect(within(pagesBar).getByRole('tab', { name: /页面 1 \(副本\)/ })).toBeTruthy();
    });

    // Delete duplicated page -> 2 pages remain (页面 1, 区域明细页)
    fireEvent.click(within(pagesBar).getByRole('button', { name: '删除页面' }));
    await waitFor(() => {
      expect(within(pagesBar).queryByRole('tab', { name: /副本/ })).toBeNull();
      expect(within(pagesBar).getAllByRole('tab')).toHaveLength(2);
    });

    // Save dashboard -> persists pages[] and mirrors Page 1 to top-level layout/charts/filters
    fireEvent.click(screen.getByRole('button', { name: /保存仪表板/ }));
    await waitFor(() => {
      const saveCall = call.mock.calls.find(([m]) => m === 'db.bi.dashboard.save');
      expect(saveCall).toBeTruthy();
      const savedDraft = (saveCall![1] as { dashboard: DbBiDashboard }).dashboard;
      expect(savedDraft.pages).toHaveLength(2);
      expect(savedDraft.pages?.[0].title).toBe('页面 1');
      expect(savedDraft.pages?.[1].title).toBe('区域明细页');
      expect(savedDraft.charts).toEqual(savedDraft.pages?.[0].charts);
      expect(savedDraft.layout).toEqual(savedDraft.pages?.[0].layout);
    });
  }, 15_000);

  it('edits calculated fields, forwards calculatedFields + pushdownGroupBy: true, displays SQL pushdown badge, and renders multi-level pivot subtotals/color scale', async () => {
    const { api, call } = createBiMockBridge();
    render(<DbBiDashboardPane api={api} connections={[mysqlConn]} />);

    // Initial load displays SQL pushdown badge & multi-level pivot subtotals/total/colorScale
    await waitFor(() => {
      expect(screen.getAllByText('SQL 下推加速').length).toBeGreaterThanOrEqual(1);
    });
    const badges = document.querySelectorAll('.db-bi-pushdown-badge');
    expect(badges.length).toBeGreaterThanOrEqual(1);

    // Multi-level pivot rendered with .db-bi-pivot-subtotal, .db-bi-pivot-total, and RGBA colorScale
    const pivotTable = screen.getByRole('table', { name: '区域城市交叉透视 多级交叉透视表' });
    expect(pivotTable.querySelectorAll('.db-bi-pivot-subtotal').length).toBeGreaterThanOrEqual(1);
    expect(pivotTable.querySelectorAll('.db-bi-pivot-total').length).toBeGreaterThanOrEqual(1);
    expect(within(pivotTable).getByText('650')).toBeTruthy();
    const styledCells = Array.from(pivotTable.querySelectorAll('tbody td')).filter(
      (td) => (td as HTMLElement).style.backgroundColor.startsWith('rgba('),
    );
    expect(styledCells.length).toBeGreaterThanOrEqual(1);

    // Open datasource modal -> add calculated field via .db-bi-calc-editor
    fireEvent.click(screen.getByRole('button', { name: /^全国区域营收明细/ }));
    const calcEditor = await waitFor(() => {
      const el = document.querySelector('.db-bi-calc-editor');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });

    // Reject unsafe write SQL expression
    fireEvent.change(within(calcEditor).getByLabelText('计算字段名称'), { target: { value: 'bad_field' } });
    fireEvent.change(within(calcEditor).getByLabelText('计算字段表达式'), { target: { value: 'revenue; DROP TABLE sales' } });
    fireEvent.click(within(calcEditor).getByRole('button', { name: '添加计算字段' }));
    expect(within(calcEditor).getByText(/仅允许只读算术与函数表达式/)).toBeTruthy();

    // Add valid calculated field: profit = revenue - cost
    fireEvent.change(within(calcEditor).getByLabelText('计算字段名称'), { target: { value: 'profit' } });
    fireEvent.change(within(calcEditor).getByLabelText('计算字段表达式'), { target: { value: 'revenue - cost' } });
    fireEvent.click(within(calcEditor).getByRole('button', { name: '添加计算字段' }));
    expect(within(calcEditor).getByText('profit')).toBeTruthy();

    call.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '保存数据源' }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.bi.datasource.save', expect.objectContaining({
        datasource: expect.objectContaining({
          fields: expect.arrayContaining([
            expect.objectContaining({ name: 'profit', expression: 'revenue - cost' }),
          ]),
        }),
      }));
      // Query automatically re-runs with calculatedFields & pushdownGroupBy: true
      expect(call).toHaveBeenCalledWith('db.bi.datasource.query', expect.objectContaining({
        pushdownGroupBy: true,
        calculatedFields: expect.arrayContaining([
          expect.objectContaining({ name: 'profit', expression: 'revenue - cost' }),
        ]),
      }));
    });

    // Also verify chart-level calculated fields editor inherits datasource calc fields and forwards chart calc fields
    fireEvent.click(screen.getByRole('button', { name: '编辑图表 区域营收柱图' }));
    const chartCalcEditor = await waitFor(() => {
      const el = document.querySelector('.db-bi-calc-editor');
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(within(chartCalcEditor).getByText(/数据源已继承/)).toBeTruthy();
    fireEvent.change(within(chartCalcEditor).getByLabelText('计算字段名称'), { target: { value: 'unit_rev' } });
    fireEvent.change(within(chartCalcEditor).getByLabelText('计算字段表达式'), { target: { value: 'round(revenue / orders, 2)' } });
    fireEvent.click(within(chartCalcEditor).getByRole('button', { name: '添加计算字段' }));

    call.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '应用图表' }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.bi.datasource.query', expect.objectContaining({
        pushdownGroupBy: true,
        calculatedFields: expect.arrayContaining([
          expect.objectContaining({ name: 'profit', expression: 'revenue - cost' }),
          expect.objectContaining({ name: 'unit_rev', expression: 'round(revenue / orders, 2)' }),
        ]),
      }));
    });
  }, 15_000);

  it('switches and applies boxplot, bubble, gauge, and combo chart configs and supports 2D resize + drag reorder', async () => {
    const { api, call } = createBiMockBridge();
    render(<DbBiDashboardPane api={api} connections={[mysqlConn]} />);

    await waitFor(() => {
      expect(screen.getByText('区域营收柱图')).toBeTruthy();
    });

    // 1. Configure all 4 new chart types via Chart Config Modal
    fireEvent.click(screen.getByRole('button', { name: '添加图表卡' }));
    const chartTypeSelect = await screen.findByLabelText('图表类型');

    // Verify all 4 new options exist in select
    expect(within(chartTypeSelect).getByRole('option', { name: '箱线图' })).toBeTruthy();
    expect(within(chartTypeSelect).getByRole('option', { name: '气泡图' })).toBeTruthy();
    expect(within(chartTypeSelect).getByRole('option', { name: '仪表盘' })).toBeTruthy();
    expect(within(chartTypeSelect).getByRole('option', { name: /组合图/ })).toBeTruthy();

    // Switch through boxplot -> bubble -> gauge -> combo and verify dynamic inputs
    fireEvent.change(chartTypeSelect, { target: { value: 'boxplot' } });
    expect(screen.getByText(/五数分布/)).toBeTruthy();

    fireEvent.change(chartTypeSelect, { target: { value: 'bubble' } });
    fireEvent.change(screen.getByLabelText('气泡大小字段'), { target: { value: 'volume' } });
    fireEvent.change(screen.getByLabelText('气泡标签字段'), { target: { value: 'region' } });

    fireEvent.change(chartTypeSelect, { target: { value: 'gauge' } });
    fireEvent.change(screen.getByLabelText('仪表盘最小值'), { target: { value: '10' } });
    fireEvent.change(screen.getByLabelText('仪表盘最大值'), { target: { value: '500' } });
    fireEvent.change(screen.getByLabelText('仪表盘单位'), { target: { value: '%' } });

    fireEvent.change(chartTypeSelect, { target: { value: 'combo' } });
    fireEvent.change(screen.getByLabelText('图表标题'), { target: { value: '营收订单双轴图' } });
    fireEvent.change(screen.getByLabelText('度量字段'), { target: { value: 'revenue' } });
    fireEvent.change(screen.getByLabelText('右 Y 轴字段'), { target: { value: 'orders' } });

    call.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '应用图表' }));

    await waitFor(() => {
      expect(screen.getByText('营收订单双轴图')).toBeTruthy();
      expect(call).toHaveBeenCalledWith('db.bi.datasource.query', expect.objectContaining({
        groupBy: ['region'],
        pushdownGroupBy: true,
        aggregations: [
          { field: 'revenue', op: 'sum', alias: 'revenue' },
          { field: 'orders', op: 'sum', alias: 'orders' },
        ],
      }));
    });

    // 2. Resize card via width/height steppers AND bottom-right .db-bi-resize-handle drag
    const barCard = document.querySelector('[data-chart-id="ch-rev-bar"]') as HTMLElement;
    expect(barCard).toBeTruthy();
    expect(barCard.dataset.gridW).toBe('6');
    expect(barCard.dataset.gridH).toBe('4');

    fireEvent.click(screen.getByRole('button', { name: '增大宽度 区域营收柱图' }));
    fireEvent.click(screen.getByRole('button', { name: '增大高度 区域营收柱图' }));
    expect(barCard.dataset.gridW).toBe('7');
    expect(barCard.dataset.gridH).toBe('5');

    const resizeHandle = barCard.querySelector('.db-bi-resize-handle') as HTMLElement;
    expect(resizeHandle).toBeTruthy();
    fireEvent.mouseDown(resizeHandle, { clientX: 100, clientY: 100 });
    fireEvent.mouseMove(window, { clientX: 260, clientY: 240 });
    fireEvent.mouseUp(window);
    expect(Number(barCard.dataset.gridW)).toBeGreaterThan(7);
    expect(Number(barCard.dataset.gridH)).toBeGreaterThan(5);

    // 3. HTML5 drag-and-drop reorder: move ch-pivot-multi onto ch-rev-bar
    const pivotCard = document.querySelector('[data-chart-id="ch-pivot-multi"]') as HTMLElement;
    fireEvent.dragStart(pivotCard);
    fireEvent.dragOver(barCard);
    fireEvent.drop(barCard);
    const orderedIds = Array.from(document.querySelectorAll('.db-bi-card')).map((el) => (el as HTMLElement).dataset.chartId);
    expect(orderedIds[0]).toBe('ch-pivot-multi');
    expect(orderedIds[1]).toBe('ch-rev-bar');

    // Save dashboard and verify updated layout.items w/h persisted
    call.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /保存仪表板/ }));
    await waitFor(() => {
      const saveCall = call.mock.calls.find(([m]) => m === 'db.bi.dashboard.save');
      expect(saveCall).toBeTruthy();
      const savedDash = (saveCall![1] as { dashboard: DbBiDashboard }).dashboard;
      const barItem = savedDash.layout.items.find((it) => it.chartId === 'ch-rev-bar');
      expect(barItem).toBeTruthy();
      expect(barItem!.w).toBeGreaterThan(7);
      expect(barItem!.h).toBeGreaterThan(5);
    });
  }, 15_000);
});
