import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  CustomApp,
  DbAutomationBatch,
  DbAutomationRun,
  DbAutomationSchedule,
  DbBiDashboard,
  DbBiDatasource,
  DbBiWorkspace,
  DbConnection,
  DbModel,
  DbModelSummary,
  DbProfile,
  DbSavedQuery,
  DbSessionSummary,
  Host,
} from '@relaydock/protocol';
import { DeployWorkspace } from '../deploy-workspace';
import { DbAutomationPane, sanitizeRemoteScriptBaseName } from './automation';
import {
  aggregateChartData,
  applyBiFilters,
  buildBiChartQueryPlan,
  buildGlobalBiFilter,
  computeAggregation,
  DbBiDashboardPane,
  resolveEffectiveAggOp,
} from './bi-dashboard';
import { DatabaseWorkspace } from './index';
import {
  autoLayoutErDiagram,
  buildErPrintPdfHtml,
  buildErSvgMarkup,
  DbModelerPane,
  ER_LOD_TABLE_THRESHOLD,
  sanitizeModelDraft,
} from './modeler';
import { useDbStore } from './store';
import { DB_ROADMAP_TOOLS, describeCronExpr, sanitizeDefaultFileName, validateCronExpr5 } from './utils';

const hostLinux: Host = {
  id: 'host-p4-linux',
  name: '数据宿主机-01',
  address: '10.40.0.10',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:p4-linux-fp',
  credentialReady: true,
};

const caps = {
  transactions: true,
  savepoints: true,
  schemas: true,
  views: true,
  materializedViews: true,
  routines: true,
  triggers: true,
  events: true,
  sequences: true,
  explain: true,
  killQuery: true,
  serverMonitor: true,
  userAdmin: true,
  inlineEdit: true,
  ddlDesign: true,
  nosqlDocument: false,
  nosqlKeyValue: false,
  supportsReadOnly: true,
};

const mysqlConn: DbConnection = {
  id: 'conn-p4-mysql',
  name: '订单主库 MySQL',
  engine: 'mysql',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 3306,
  databaseName: 'shop',
  username: 'root',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: hostLinux.id,
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const mysqlSession: DbSessionSummary = {
  sessionId: 'sess-p4-mysql',
  connectionId: mysqlConn.id,
  connectionName: mysqlConn.name,
  engine: 'mysql',
  databaseName: 'shop',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '8.0.39',
  capabilities: caps,
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const sampleModel: DbModel = {
  id: 'model-1',
  name: '电商核心域模型',
  modelType: 'physical',
  targetEngine: 'mysql',
  description: '用户与订单核心 ER 模型',
  schema: {
    database: 'shop',
    tables: [
      {
        id: 'tbl-users',
        name: 'users',
        logicalName: '用户表',
        columns: [
          { id: 'c1', name: 'id', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
          { id: 'c2', name: 'username', type: 'varchar(64)', canonicalType: 'string', nullable: false, unique: true },
        ],
        indexes: [{ name: 'idx_users_name', columns: ['username'], unique: true }],
      },
      {
        id: 'tbl-orders',
        name: 'orders',
        logicalName: '订单表',
        columns: [
          { id: 'c3', name: 'id', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
          { id: 'c4', name: 'user_id', type: 'bigint', canonicalType: 'int', nullable: false },
          { id: 'c5', name: 'amount', type: 'decimal(12,2)', canonicalType: 'decimal', nullable: false },
        ],
        indexes: [],
      },
    ],
    relations: [
      {
        id: 'rel-1',
        name: 'fk_orders_users',
        sourceTable: 'orders',
        sourceColumns: ['user_id'],
        targetTable: 'users',
        targetColumns: ['id'],
        cardinality: 'N:1',
        identifying: false,
        onUpdate: 'CASCADE',
        onDelete: 'RESTRICT',
      },
    ],
  },
  diagram: {
    notation: 'crows_foot',
    nodes: [
      { tableId: 'tbl-users', x: 60, y: 60, width: 248, height: 120 },
      { tableId: 'tbl-orders', x: 380, y: 60, width: 248, height: 140 },
    ],
    notes: [],
    showTypes: true,
    showComments: false,
    showCardinality: true,
  },
  versionRev: 2,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleModelSummary: DbModelSummary = {
  id: sampleModel.id,
  name: sampleModel.name,
  modelType: sampleModel.modelType,
  targetEngine: sampleModel.targetEngine,
  tableCount: 2,
  relationCount: 1,
  versionRev: sampleModel.versionRev,
  createdAt: sampleModel.createdAt,
  updatedAt: sampleModel.updatedAt,
};

const sampleWorkspace: DbBiWorkspace = {
  id: 'ws-1',
  name: '运营经营分析',
  description: '日销与区域看板',
  datasourceCount: 1,
  dashboardCount: 1,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleDatasource: DbBiDatasource = {
  id: 'ds-1',
  workspaceId: 'ws-1',
  name: '区域订单汇总',
  sourceType: 'db_query',
  connectionId: mysqlConn.id,
  querySpec: {
    database: 'shop',
    sql: 'SELECT region, amount FROM orders',
  },
  fields: [
    { name: 'region', dataType: 'string', role: 'dimension' },
    { name: 'amount', dataType: 'decimal', role: 'measure' },
  ],
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleDashboard: DbBiDashboard = {
  id: 'dash-1',
  workspaceId: 'ws-1',
  name: '销售总览看板',
  layout: {
    columns: 12,
    rowHeight: 68,
    items: [
      { chartId: 'ch-bar', x: 0, y: 0, w: 6, h: 4 },
      { chartId: 'ch-kpi', x: 6, y: 0, w: 6, h: 4 },
    ],
  },
  charts: [
    {
      id: 'ch-bar',
      title: '区域销售额柱图',
      chartType: 'bar',
      datasourceId: 'ds-1',
      xField: 'region',
      yFields: ['amount'],
      aggregations: [{ field: 'amount', op: 'sum' }],
      showLegend: true,
    },
    {
      id: 'ch-kpi',
      title: '订单总额 KPI',
      chartType: 'kpi',
      datasourceId: 'ds-1',
      valueField: 'amount',
      aggregations: [{ field: 'amount', op: 'sum' }],
      unit: '元',
    },
  ],
  filters: [],
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleProfile: DbProfile = {
  id: 'prof-init-1',
  kind: 'schema_sync',
  name: '订单服务初始化同步方案',
  description: '同步 shop 表结构',
  sourceConnId: mysqlConn.id,
  targetConnId: mysqlConn.id,
  specJson: JSON.stringify({ sourceDatabase: 'shop', targetDatabase: 'shop' }),
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleSavedQuery: DbSavedQuery = {
  id: 'sq-1',
  connectionId: mysqlConn.id,
  engine: 'mysql',
  databaseName: 'shop',
  folder: '运维巡检',
  title: '每日订单汇总检查',
  sqlText: 'SELECT COUNT(*) FROM orders;',
  isFavorite: true,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleBatch: DbAutomationBatch = {
  id: 'batch-1',
  name: '每日凌晨备份与校验',
  description: '先结构同步再查询校验',
  steps: [
    { id: 'step-1', name: '初始化同步', kind: 'profile', profileId: sampleProfile.id, enabled: true },
    { id: 'step-2', name: '订单核对', kind: 'saved_query', savedQueryId: sampleSavedQuery.id, connectionId: mysqlConn.id, enabled: true },
  ],
  onError: 'stop',
  notify: {
    desktop: true,
    onSuccess: true,
    onFailure: true,
    webhookType: 'wecom',
    webhookUrl: 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send',
    hasNotifySecret: true,
  },
  hasNotifySecret: true,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleSchedule: DbAutomationSchedule = {
  id: 'sched-1',
  batchId: sampleBatch.id,
  name: '每日 02:00 定时任务',
  cronExpr: '0 2 * * *',
  timezone: 'Asia/Shanghai',
  enabled: true,
  nextRunAt: '2026-12-17T02:00:00+08:00',
  lastRunAt: '2026-12-16T02:00:00+08:00',
  lastStatus: 'succeeded',
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleCustomApp: CustomApp = {
  id: 'app-order-svc',
  name: '订单微服务',
  kind: 'CUSTOM',
  description: '核心订单后端服务',
  directory: '/srv/order-svc',
  frontendDirectory: '',
  configPath: '/srv/order-svc/config.yaml',
  startCommand: 'systemctl start order-svc',
  stopCommand: 'systemctl stop order-svc',
  statusCommand: 'systemctl status order-svc',
  logsPath: '/var/log/order-svc.log',
  enabled: true,
};

function createMockBridge(overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {}) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.group.list': return [];
      case 'db.connection.list': return [mysqlConn];
      case 'db.session.list': return [mysqlSession];
      case 'db.session.open': return mysqlSession;
      case 'db.favorites.list': return [];
      case 'db.query.saved.list': return [sampleSavedQuery];
      case 'db.query.snippet.list': return [];
      case 'db.query.history.list': return [];
      case 'db.job.list': return [];
      case 'db.profile.list': return { profiles: [sampleProfile] };
      case 'db.model.list': return { models: [sampleModelSummary] };
      case 'db.model.get': return { model: sampleModel };
      case 'db.model.save': {
        const draft = (params.model ?? {}) as Partial<DbModel>;
        return {
          model: {
            ...sampleModel,
            ...draft,
            id: draft.id || 'model-saved-1',
            versionRev: (typeof params.expectedVersionRev === 'number' ? params.expectedVersionRev : 0) + 1,
          },
        };
      }
      case 'db.model.delete': return { deleted: true };
      case 'db.model.reverseEngineer':
        return { model: { ...sampleModel, id: 'model-rev-db', name: String(params.name || '实库逆向模型') }, tableCount: 2, relationCount: 1, warnings: [] };
      case 'db.model.reverseFromSql':
        return { model: { ...sampleModel, id: 'model-rev-sql', name: String(params.name || 'SQL 逆向模型') }, tableCount: 2, relationCount: 1, warnings: [] };
      case 'db.model.forwardDDL':
        return {
          sql: 'CREATE TABLE users (id BIGINT PRIMARY KEY);',
          statements: ['CREATE TABLE users (id BIGINT PRIMARY KEY)'],
          warnings: [],
          bytesWritten: params.outputToken ? 41 : undefined,
        };
      case 'db.model.syncPlan':
        return params.direction === 'db_to_model'
          ? {
              planId: 'plan-db-to-model',
              direction: 'db_to_model',
              items: [{ id: 'diff-1', objectKind: 'table', objectName: 'audit_logs', changeType: 'create', summary: '实库新增表 audit_logs', ddl: [], destructive: false, selectedByDefault: true }],
              topoOrder: ['audit_logs'],
              warnings: [],
              updatedSchema: {
                ...sampleModel.schema,
                tables: [
                  ...sampleModel.schema.tables,
                  { id: 'tbl-audit', name: 'audit_logs', columns: [{ id: 'ca1', name: 'id', type: 'bigint', nullable: false, primaryKey: true }], indexes: [] },
                ],
              },
            }
          : {
              planId: 'plan-model-to-db',
              direction: 'model_to_db',
              items: [{ id: 'diff-m1', objectKind: 'table', objectName: 'orders', changeType: 'alter', summary: '新增列 status', ddl: ['ALTER TABLE orders ADD COLUMN status VARCHAR(32);'], destructive: false, selectedByDefault: true }],
              topoOrder: ['orders'],
              warnings: [],
            };
      case 'db.model.exportDictionary':
        return { bytesWritten: 1024, tableCount: 2 };
      case 'db.bi.workspace.list': return { workspaces: [sampleWorkspace] };
      case 'db.bi.workspace.save':
        return { workspace: { ...sampleWorkspace, ...(params.workspace as Record<string, unknown>), id: 'ws-new-1' } };
      case 'db.bi.workspace.delete': return { deleted: true };
      case 'db.bi.datasource.list': return { datasources: [sampleDatasource] };
      case 'db.bi.datasource.save':
        return { datasource: { ...sampleDatasource, ...(params.datasource as Record<string, unknown>), id: 'ds-new-1' } };
      case 'db.bi.datasource.delete': return { deleted: true };
      case 'db.bi.datasource.query':
        return {
          columns: [
            { name: 'region', dbType: 'varchar', canonicalType: 'string', nullable: false },
            { name: 'amount', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
          ],
          rows: [
            ['华东', 120],
            ['华北', 80],
            ['华东', 30],
          ],
          truncated: false,
          elapsedMs: 12,
        };
      case 'db.bi.dashboard.list': return { dashboards: [sampleDashboard] };
      case 'db.bi.dashboard.get': return { dashboard: sampleDashboard };
      case 'db.bi.dashboard.save':
        return { dashboard: { ...sampleDashboard, ...(params.dashboard as Record<string, unknown>), id: (params.dashboard as { id?: string })?.id || 'dash-new-1' } };
      case 'db.bi.dashboard.delete': return { deleted: true };
      case 'db.bi.exportReport': return { bytesWritten: 4096 };
      case 'db.automation.batch.list': return { batches: [sampleBatch] };
      case 'db.automation.batch.save': {
        const b = (params.batch ?? {}) as Partial<DbAutomationBatch>;
        return {
          batch: {
            ...sampleBatch,
            ...b,
            id: b.id || 'batch-saved-1',
            hasNotifySecret: params.clearNotifySecret ? false : Boolean(params.notifySecret || sampleBatch.hasNotifySecret),
          },
        };
      }
      case 'db.automation.batch.delete': return { deleted: true };
      case 'db.automation.batch.runNow': return { runId: 'run-live-1', state: 'running' };
      case 'db.automation.schedule.list': return { schedules: [sampleSchedule] };
      case 'db.automation.schedule.save':
        return {
          schedule: {
            ...sampleSchedule,
            ...(params.schedule as Record<string, unknown>),
            id: (params.schedule as { id?: string })?.id || 'sched-new-1',
          },
        };
      case 'db.automation.schedule.toggle':
        return { schedule: { ...sampleSchedule, id: String(params.id), enabled: Boolean(params.enabled) } };
      case 'db.automation.schedule.delete': return { deleted: true };
      case 'db.automation.schedule.runs': return { runs: [] as DbAutomationRun[] };
      case 'db.automation.remoteDeployPreview':
        return {
          method: params.method,
          files: [
            { path: '/opt/relaydock-automation/db-batch.sh', mode: '0700', content: '#!/usr/bin/env bash\n# reads 0600 credentials file\n' },
            { path: '/etc/systemd/system/relaydock-batch.timer', mode: '0644', content: '[Timer]\nOnCalendar=*-*-* 02:00:00\n' },
          ],
          commands: ['systemctl daemon-reload', 'systemctl enable --now relaydock-batch.timer'],
          warnings: ['凭据必须独立存于 0600 权限文件，脚本中不含任何明文密码。'],
        };
      case 'db.automation.remoteDeployApply':
        return {
          ok: true,
          summary: '已成功写入 systemd timer 并重载生效',
          filesWritten: ['/opt/relaydock-automation/db-batch.sh', '/etc/systemd/system/relaydock-batch.timer'],
        };
      case 'dialog.pick':
        return { token: `tok-${String(params.purpose)}`, name: String(params.defaultName || 'picked.sql') };
      case 'dialog.exportBinary':
        return { bytesWritten: String(params.data || '').length };
      case 'dialog.printPdf':
        return { bytesWritten: 8192 };
      case 'notify.show':
        return { shown: true };
      case 'custom.list':
        return [sampleCustomApp];
      case 'db.meta.listObjects':
        return { items: [{ name: 'orders', kind: 'table', rowCountEstimate: 120 }] };
      case 'db.meta.completionIndex':
        return { tables: [{ name: 'orders', columns: [{ name: 'region', type: 'varchar' }, { name: 'amount', type: 'decimal' }] }] };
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

  function emit(topic: string, data: unknown, seq = 1) {
    const ev = { topic, data, seq } as CoreEvent;
    for (const l of listeners) l(ev);
  }

  return { api, call, emit };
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
  if (typeof globalThis.DOMMatrixReadOnly === 'undefined') {
    class MockDOMMatrixReadOnly {
      m22 = 1;
      m41 = 0;
      m42 = 0;
      constructor() {}
    }
    globalThis.DOMMatrixReadOnly = MockDOMMatrixReadOnly as unknown as typeof DOMMatrixReadOnly;
  }
});

beforeEach(() => {
  useDbStore.getState().reset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('Phase 4 helpers & security invariants', () => {
  it('computes Dagre layout, offline SVG/PDF markup, BI aggregations/filters, and Cron validation', () => {
    const laidOut = autoLayoutErDiagram(sampleModel.schema.tables, sampleModel.schema.relations, [], 'LR');
    expect(laidOut).toHaveLength(2);
    expect(laidOut.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    expect(ER_LOD_TABLE_THRESHOLD).toBe(150);

    const svg = buildErSvgMarkup(sampleModel, 'dark');
    expect(svg).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(svg).not.toMatch(/<script/i);
    expect(svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')).not.toMatch(/https?:\/\//i);

    const pdfHtml = buildErPrintPdfHtml(sampleModel, svg);
    expect(pdfHtml).toContain('电商核心域模型');
    expect(pdfHtml).not.toMatch(/<script/i);

    const filtered = applyBiFilters(
      ['region', 'amount'],
      [['华东', 100], ['华北', 50], ['华东', 200]],
      [{ field: 'region', operator: 'eq', value: '华东' }],
    );
    expect(filtered).toHaveLength(2);
    expect(computeAggregation([10, 20, 20], 'count')).toBe(3);
    expect(computeAggregation([10, 20, 20], 'count_distinct')).toBe(2);
    expect(computeAggregation([10, 20, 30], 'sum')).toBe(60);
    expect(computeAggregation([10, 20, 30], 'avg')).toBe(20);
    expect(computeAggregation([10, 20, 30], 'min')).toBe(10);
    expect(computeAggregation([10, 20, 30], 'max')).toBe(30);

    const agg = aggregateChartData(['region', 'amount'], [['华东', 120], ['华东', 30], ['华北', 80]], 'region', ['amount'], 'sum');
    expect(agg.categories).toEqual(['华东', '华北']);
    expect(agg.series[0].data).toEqual([150, 80]);

    expect(validateCronExpr5('0 2 * * *')).toBeUndefined();
    expect(validateCronExpr5('0 2 *')).toBeTruthy();
    expect(describeCronExpr('0 2 * * *')).toContain('02:00');
    expect(DB_ROADMAP_TOOLS.every((t) => t.phase === 'Phase 5')).toBe(true);
  });
});

describe('Phase 4 ER Data Modeler (DbModelerPane)', () => {
  it('handles DB_MODEL_CONFLICT, reverse engineering from DB & SQL, and forward DDL preview/save', async () => {
    let failConflictOnce = true;
    const { api, call } = createMockBridge({
      'db.model.save': async (params) => {
        if (failConflictOnce && params.expectedVersionRev === 2) {
          failConflictOnce = false;
          throw { code: 'DB_MODEL_CONFLICT', message: '模型版本已过期，请刷新后重试' };
        }
        return {
          model: { ...sampleModel, ...(params.model as Partial<DbModel>), id: 'model-1', versionRev: 3 },
        };
      },
    });

    render(<DbModelerPane api={api} connections={[mysqlConn]} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('电商核心域模型')).toBeTruthy();
    });

    // Optimistic locking conflict handling (DB_MODEL_CONFLICT)
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));
    await waitFor(() => {
      expect(screen.getByText(/模型版本已过期/)).toBeTruthy();
      expect(screen.getByRole('button', { name: '重新加载最新模型' })).toBeTruthy();
    });
    expect(call).toHaveBeenCalledWith('db.model.save', expect.objectContaining({ expectedVersionRev: 2 }));

    // Reverse engineer from live DB
    fireEvent.click(screen.getByRole('button', { name: /从实库逆向/ }));
    fireEvent.click(await screen.findByRole('button', { name: /开始逆向建模/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.model.reverseEngineer', expect.objectContaining({ connectionId: mysqlConn.id }));
    });

    // Reverse engineer from SQL file via dbModelImport
    fireEvent.click(screen.getByRole('button', { name: /从 SQL 逆向/ }));
    fireEvent.click(await screen.findByRole('button', { name: /选择本机 \.sql 文件/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'dbModelImport' });
    });
    fireEvent.click(screen.getByRole('button', { name: /解析并生成模型/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.model.reverseFromSql', expect.objectContaining({ fileToken: 'tok-dbModelImport' }));
    });

    // Forward DDL preview + save to .sql file
    fireEvent.click(screen.getByRole('button', { name: /正向生成 DDL/ }));
    fireEvent.click(await screen.findByRole('button', { name: /预览正向 DDL/ }));
    await waitFor(() => {
      expect(screen.getByLabelText('正向 DDL 预览').textContent).toContain('CREATE TABLE users');
    });
    fireEvent.click(screen.getByRole('button', { name: /保存到 \.sql 文件/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', expect.objectContaining({ purpose: 'dbSqlSave' }));
      expect(call).toHaveBeenCalledWith('db.model.forwardDDL', expect.objectContaining({ outputToken: 'tok-dbSqlSave' }));
    });
  }, 20_000);

  it('supports bidirectional sync (model_to_db & db_to_model) and SVG/PNG/PDF/Dictionary exports', async () => {
    const onOpenModelSchemaSync = vi.fn();
    const { api, call } = createMockBridge();

    render(
      <DbModelerPane
        api={api}
        connections={[mysqlConn]}
        onOpenModelSchemaSync={onOpenModelSchemaSync}
      />,
    );

    await waitFor(() => {
      expect(screen.getByDisplayValue('电商核心域模型')).toBeTruthy();
    });

    // Bidirectional Sync: model_to_db -> jump to schema_sync
    fireEvent.click(screen.getByRole('button', { name: /双向同步/ }));
    fireEvent.click(await screen.findByRole('button', { name: /生成差异对比计划/ }));
    const jumpBtn = await screen.findByRole('button', { name: /在结构同步/ });
    fireEvent.click(jumpBtn);
    expect(onOpenModelSchemaSync).toHaveBeenCalledWith(expect.objectContaining({
      targetConnectionId: mysqlConn.id,
      planResult: expect.objectContaining({ planId: 'plan-model-to-db' }),
    }));

    // Bidirectional Sync: db_to_model -> update model in place
    fireEvent.click(screen.getByRole('button', { name: /双向同步/ }));
    fireEvent.change(await screen.findByLabelText('双向同步方向'), { target: { value: 'db_to_model' } });
    fireEvent.click(screen.getByRole('button', { name: /生成差异对比计划/ }));
    const applyUpdateBtn = await screen.findByRole('button', { name: /一键更新到当前模型/ });
    fireEvent.click(applyUpdateBtn);
    await waitFor(() => {
      expect(screen.getByText(/已按实库结构更新模型（当前共 3 张表）/)).toBeTruthy();
    });

    // Diagram exports (SVG, PNG, PDF) and Data Dictionary export
    fireEvent.click(screen.getByRole('button', { name: /导出 SVG/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.exportBinary', expect.objectContaining({ token: 'tok-dbDiagramExport', format: 'svg' }));
    });
    fireEvent.click(screen.getByRole('button', { name: /导出 PNG/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.exportBinary', expect.objectContaining({ token: 'tok-dbDiagramExport', format: 'png' }));
    });
    fireEvent.click(screen.getByRole('button', { name: /导出 PDF/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.printPdf', expect.objectContaining({ token: 'tok-dbDiagramExport', pageSize: 'A4' }));
    });

    fireEvent.click(screen.getByRole('button', { name: /导出数据字典/ }));
    fireEvent.click(await screen.findByRole('button', { name: /选择路径并导出字典/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.model.exportDictionary', expect.objectContaining({ format: 'markdown', outputToken: 'tok-dbModelExport' }));
    });
  }, 20_000);

  it('auto-enables LOD compact rendering when model has more than 150 tables', async () => {
    const bigTables = Array.from({ length: 152 }, (_, i) => ({
      id: `t-${i}`,
      name: `table_${i}`,
      columns: [{ id: `c-${i}`, name: 'id', type: 'bigint', nullable: false, primaryKey: true }],
      indexes: [],
    }));
    const bigModel: DbModel = {
      ...sampleModel,
      id: 'model-big',
      name: '超大规模库模型',
      schema: { tables: bigTables, relations: [] },
      diagram: { notation: 'crows_foot', nodes: [] },
    };
    const { api } = createMockBridge({
      'db.model.list': () => ({ models: [{ ...sampleModelSummary, id: 'model-big', name: '超大规模库模型', tableCount: 152 }] }),
      'db.model.get': () => ({ model: bigModel }),
    });

    render(<DbModelerPane api={api} connections={[mysqlConn]} />);
    await waitFor(() => {
      expect(screen.getByText(/自动远景 LOD 简化渲染/)).toBeTruthy();
    });
  }, 20_000);
});

describe('Phase 4 BI Charts & Dashboard (DbBiDashboardPane)', () => {
  it('supports CRUD, read-only datasource query, cross-chart filtering, presentation mode, PNG/PDF/HTML export, and auto-refresh cleanup', async () => {
    const { api, call } = createMockBridge();

    const { unmount } = render(<DbBiDashboardPane api={api} connections={[mysqlConn]} />);

    // Wait for dashboard + readonly chart queries to load
    await waitFor(() => {
      expect(screen.getByDisplayValue('销售总览看板')).toBeTruthy();
      expect(screen.getByText('230')).toBeTruthy(); // KPI sum: 120 + 80 + 30 = 230
    });
    expect(call).toHaveBeenCalledWith('db.bi.datasource.query', expect.objectContaining({ datasourceId: 'ds-1', sourceType: 'db_query' }));

    // Cross-chart click filtering: click "华东" chip on bar chart -> KPI card updates to 150
    fireEvent.click(screen.getByRole('button', { name: '华东' }));
    await waitFor(() => {
      expect(screen.getByText(/跨图联动/)).toBeTruthy();
      expect(screen.getByText('150')).toBeTruthy();
    });

    // Clear cross-filter -> KPI restores to 230
    fireEvent.click(screen.getByRole('button', { name: '清除联动' }));
    await waitFor(() => {
      expect(screen.getByText('230')).toBeTruthy();
    });

    // Create a local_file datasource via dbDataImport
    fireEvent.click(screen.getByRole('button', { name: /数据源$/ }));
    fireEvent.change(await screen.findByLabelText('数据源名称'), { target: { value: '本地营收表' } });
    fireEvent.change(screen.getByLabelText('数据源类型'), { target: { value: 'local_file' } });
    fireEvent.click(screen.getByRole('button', { name: /选择本地数据文件/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'dbDataImport' });
    });
    fireEvent.click(screen.getByRole('button', { name: '保存数据源' }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.bi.datasource.save', expect.objectContaining({
        datasource: expect.objectContaining({ name: '本地营收表', sourceType: 'local_file' }),
      }));
    });

    // Single chart PNG export
    fireEvent.click(screen.getByRole('button', { name: '导出 PNG 区域销售额柱图' }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.exportBinary', expect.objectContaining({ token: 'tok-dbDiagramExport', format: 'png' }));
    });

    // Dashboard PDF export
    fireEvent.click(screen.getByRole('button', { name: /导出 PDF/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.printPdf', expect.objectContaining({ token: 'tok-dbDiagramExport', title: '销售总览看板' }));
    });

    // Offline zero-CDN HTML report export
    fireEvent.click(screen.getByRole('button', { name: /导出离线 HTML 报告/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.bi.exportReport', expect.objectContaining({
        title: '销售总览看板',
        format: 'html',
        outputToken: 'tok-dbDiagramExport',
      }));
    });

    // Auto-refresh interval stops cleanly on unmount
    const setIntervalSpy = vi.spyOn(window, 'setInterval');
    const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
    fireEvent.change(screen.getByLabelText('自动刷新频率'), { target: { value: '15' } });
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 15_000);
    unmount();
    expect(clearIntervalSpy).toHaveBeenCalled();
  }, 15_000);
});

describe('Phase 4 Automation, Scheduler & Remote Linux Deploy (DbAutomationPane)', () => {
  it('isolates notifySecret to top-level RPC param, toggles Cron schedules, handles db.automation.run + notify.show, and previews before confirmed remote deploy', async () => {
    const { api, call, emit } = createMockBridge();

    render(<DbAutomationPane api={api} connections={[mysqlConn]} hosts={[hostLinux]} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('每日凌晨备份与校验')).toBeTruthy();
    });

    // Password input enforces type="password" + autoComplete="new-password" and passes notifySecret ONLY at top level
    const secretInput = screen.getByLabelText('告警密钥') as HTMLInputElement;
    expect(secretInput.type).toBe('password');
    expect(secretInput.getAttribute('autocomplete')).toBe('new-password');
    fireEvent.change(secretInput, { target: { value: 'top-secret-webhook-key' } });
    fireEvent.click(screen.getByRole('button', { name: /保存批处理/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.automation.batch.save', expect.objectContaining({
        notifySecret: 'top-secret-webhook-key',
      }));
    });
    const saveCall = call.mock.calls.find(([m]) => m === 'db.automation.batch.save');
    expect(saveCall).toBeTruthy();
    const saveParams = saveCall![1] as { batch: { notify?: Record<string, unknown> }; notifySecret?: string };
    expect(JSON.stringify(saveParams.batch.notify)).not.toContain('top-secret-webhook-key');
    expect(secretInput.value).toBe(''); // scrubbed from React state after save

    // Switch to schedules tab, verify local-only notice & toggle schedule
    fireEvent.click(screen.getByRole('tab', { name: /定时计划/ }));
    expect(screen.getByText(/绝不静默篡改操作系统计划任务/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /暂停定时计划/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.automation.schedule.toggle', { id: 'sched-1', enabled: false });
    });

    // Run batch now + receive db.automation.run event -> triggers controlled notify.show
    fireEvent.click(screen.getByRole('button', { name: '立即试跑计划 每日 02:00 定时任务' }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.automation.batch.runNow', { batchId: sampleBatch.id, confirmed: true });
    });

    act(() => {
      emit('db.automation.run', {
        runId: 'run-live-1',
        batchId: sampleBatch.id,
        triggerType: 'manual',
        state: 'succeeded',
        startedAt: '2026-12-16T03:00:00Z',
        endedAt: '2026-12-16T03:00:05Z',
        stepResults: [
          { stepId: 'step-1', stepName: '初始化同步', kind: 'profile', state: 'succeeded', elapsedMs: 3200, message: '同步完成' },
        ],
        desktopNotifyTitle: '自动化批处理完成',
        desktopNotifyBody: '每日凌晨备份与校验 已成功完成 1 步',
      });
    });

    await waitFor(() => {
      expect(screen.getByText('初始化同步')).toBeTruthy();
      expect(call).toHaveBeenCalledWith('notify.show', {
        title: '自动化批处理完成',
        body: '每日凌晨备份与校验 已成功完成 1 步',
      });
    });

    // Remote Linux managed timer/cron: preview first, checkbox confirm required before confirmed: true apply
    fireEvent.click(screen.getByRole('button', { name: /远端 Linux 托管定时/ }));
    const previewBtn = await screen.findByRole('button', { name: /生成远端部署预览/ });
    const applyBtn = screen.getByRole('button', { name: /确认下发到远端主机/ }) as HTMLButtonElement;
    expect(applyBtn.disabled).toBe(true);

    fireEvent.click(previewBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.automation.remoteDeployPreview', expect.objectContaining({
        batchId: sampleBatch.id,
        hostId: hostLinux.id,
        method: 'systemd_timer',
      }));
      expect(screen.getByText(/0600 权限文件/)).toBeTruthy();
    });
    expect(applyBtn.disabled).toBe(true);

    const confirmCheck = screen.getByRole('checkbox', { name: /我已核对以上完整文件列表/ });
    fireEvent.click(confirmCheck);
    expect(applyBtn.disabled).toBe(false);

    fireEvent.click(applyBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.automation.remoteDeployApply', expect.objectContaining({
        batchId: sampleBatch.id,
        hostId: hostLinux.id,
        confirmed: true,
      }));
      expect(screen.getAllByText(/已成功写入 systemd timer 并重载生效/).length).toBeGreaterThanOrEqual(1);
    });
  }, 15_000);
});

describe('Phase 4 Workspace Integration: SQL -> BI Chart, Full Entry Unlock & DeployWorkspace Linkage', () => {
  it('links SQL Editor result set "生成图表" directly into BI Dashboard and unlocks menu/sidebar entries', async () => {
    const { api, call, emit } = createMockBridge({
      'db.query.execute': async () => ({ executionId: 'exec-chart-1' }),
    });

    const { rerender } = render(
      <DatabaseWorkspace
        api={api}
        hosts={[hostLinux]}
        visible
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onFocusHostOverview={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.model.list', {});
      expect(call).toHaveBeenCalledWith('db.bi.dashboard.list', {});
      expect(call).toHaveBeenCalledWith('db.automation.batch.list', {});
    });

    // Left "方案" sidebar tab displays real ER models, BI dashboards, and automation batches
    fireEvent.click(screen.getByRole('tab', { name: '方案' }));
    await waitFor(() => {
      expect(screen.getByText('电商核心域模型')).toBeTruthy();
      expect(screen.getByText('销售总览看板')).toBeTruthy();
      expect(screen.getByText('每日凌晨备份与校验')).toBeTruthy();
    });

    // Open SQL Query tab, run query, emit result set, click "生成图表" -> opens BI tab prefilled!
    fireEvent.click(screen.getByRole('button', { name: '新建查询' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /运行$/ })).toBeTruthy();
    });

    const tabId = useDbStore.getState().activeTabId!;
    act(() => {
      useDbStore.getState().updateTab(tabId, { sql: 'SELECT region, SUM(amount) AS total FROM orders GROUP BY region' });
    });

    fireEvent.click(screen.getByRole('button', { name: /运行$/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.query.execute', expect.objectContaining({ sessionId: mysqlSession.sessionId }));
    });

    act(() => {
      emit('db.query.meta', {
        executionId: 'exec-chart-1',
        resultIndex: 0,
        hasRows: true,
        columns: [
          { name: 'region', dbType: 'varchar', canonicalType: 'string', nullable: false },
          { name: 'total', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
        ],
        editable: false,
      });
      emit('db.query.chunk', {
        executionId: 'exec-chart-1',
        resultIndex: 0,
        rows: [['华东', 520], ['华南', 310]],
        hasMore: false,
      });
      emit('db.query.done', {
        executionId: 'exec-chart-1',
        status: 'succeeded',
        elapsedMs: 14,
        statementCount: 1,
        affectedRows: 0,
      });
    });

    const genChartBtn = await screen.findByRole('button', { name: /生成图表/ });
    fireEvent.click(genChartBtn);

    await waitFor(() => {
      expect(screen.getByLabelText('BI 图表与仪表板工作台')).toBeTruthy();
      expect(screen.getByText(/已预填 SQL 结果集（2 行 · 2 列）/)).toBeTruthy();
    });

    // Native menu actions unlock ER / BI / Automation directly (no roadmap placeholder)
    rerender(
      <DatabaseWorkspace
        api={api}
        hosts={[hostLinux]}
        visible
        request={{ kind: 'menu_action', action: 'db_er_model', nonce: 1 }}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onFocusHostOverview={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByLabelText('ER 数据建模工作台')).toBeTruthy();
    });

    rerender(
      <DatabaseWorkspace
        api={api}
        hosts={[hostLinux]}
        visible
        request={{ kind: 'menu_action', action: 'db_automation', nonce: 2 }}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onFocusHostOverview={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByLabelText('自动化批处理与定时调度工作台')).toBeTruthy();
    });

    // run_profile request from DeployWorkspace opens the target profile directly
    rerender(
      <DatabaseWorkspace
        api={api}
        hosts={[hostLinux]}
        visible
        request={{ kind: 'run_profile', profileId: sampleProfile.id, nonce: 3 }}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onFocusHostOverview={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(useDbStore.getState().tabs.some((t) => t.kind === 'schema_sync' && t.initialProfile?.id === sampleProfile.id)).toBe(true);
    });
  }, 20_000);

  it('links optional database initialization profile inside DeployWorkspace without affecting custom app controls', async () => {
    const { api } = createMockBridge();
    const onOpenDbProfile = vi.fn();

    render(<DeployWorkspace api={api} host={hostLinux} onOpenDbProfile={onOpenDbProfile} />);

    const select = await screen.findByLabelText('关联数据库初始化方案');
    expect(within(select).getByText(/订单服务初始化同步方案/)).toBeTruthy();

    fireEvent.change(select, { target: { value: sampleProfile.id } });
    const openBtn = await screen.findByRole('button', { name: /在数据库工作台打开执行/ });
    fireEvent.click(openBtn);
    expect(onOpenDbProfile).toHaveBeenCalledWith(sampleProfile.id);
  });
});

describe('Phase 4 Audit #88 Regression Fixes', () => {
  it('builds chartType-specific BI groupBy + aliased aggregations and prevents double count/count_distinct on pre-aggregated rows', () => {
    // 1. table & scatter omit groupBy and aggregations
    expect(buildBiChartQueryPlan({
      id: 'c-tbl',
      title: '明细',
      chartType: 'table',
      datasourceId: 'ds-1',
      xField: 'region',
      yFields: ['amount'],
      aggregations: [{ field: 'amount', op: 'sum' }],
    })).toEqual({ preAggregated: false });

    expect(buildBiChartQueryPlan({
      id: 'c-scatter',
      title: '散点',
      chartType: 'scatter',
      datasourceId: 'ds-1',
      xField: 'age',
      yFields: ['amount'],
      aggregations: [{ field: 'amount', op: 'avg' }],
    })).toEqual({ preAggregated: false });

    // 2. bar / stacked_bar / line / area / pie / donut / funnel / radar -> groupBy [xField] + alias: field
    for (const chartType of ['bar', 'stacked_bar', 'line', 'area', 'pie', 'donut', 'funnel', 'radar'] as const) {
      const plan = buildBiChartQueryPlan({
        id: `c-${chartType}`,
        title: chartType,
        chartType,
        datasourceId: 'ds-1',
        xField: 'region',
        yFields: ['amount'],
        aggregations: [{ field: 'amount', op: 'count' }],
      });
      expect(plan).toEqual({
        groupBy: ['region'],
        aggregations: [{ field: 'amount', op: 'count', alias: 'amount' }],
        preAggregated: true,
      });
    }

    // 3. pivot & heatmap -> 2D groupBy + alias
    expect(buildBiChartQueryPlan({
      id: 'c-pivot',
      title: '透视',
      chartType: 'pivot',
      datasourceId: 'ds-1',
      pivotRows: ['region'],
      pivotCols: ['category'],
      valueField: 'amount',
      aggregations: [{ field: 'amount', op: 'count_distinct' }],
    })).toEqual({
      groupBy: ['region', 'category'],
      aggregations: [{ field: 'amount', op: 'count_distinct', alias: 'amount' }],
      preAggregated: true,
    });

    expect(buildBiChartQueryPlan({
      id: 'c-heat',
      title: '热力',
      chartType: 'heatmap',
      datasourceId: 'ds-1',
      xField: 'region',
      seriesField: 'month',
      valueField: 'orders',
      aggregations: [{ field: 'orders', op: 'count' }],
    })).toEqual({
      groupBy: ['region', 'month'],
      aggregations: [{ field: 'orders', op: 'count', alias: 'orders' }],
      preAggregated: true,
    });

    // 4. kpi -> no groupBy, includes optional kpiCompareField with alias
    expect(buildBiChartQueryPlan({
      id: 'c-kpi',
      title: '指标',
      chartType: 'kpi',
      datasourceId: 'ds-1',
      valueField: 'amount',
      kpiCompareField: 'budget',
      aggregations: [{ field: 'amount', op: 'count_distinct' }],
    })).toEqual({
      aggregations: [
        { field: 'amount', op: 'count_distinct', alias: 'amount' },
        { field: 'budget', op: 'count_distinct', alias: 'budget' },
      ],
      preAggregated: true,
    });

    // 5. Pre-aggregated count / count_distinct MUST NOT collapse back to 1
    expect(resolveEffectiveAggOp('count', true)).toBe('sum');
    expect(resolveEffectiveAggOp('count_distinct', true)).toBe('sum');
    expect(resolveEffectiveAggOp('count', false)).toBe('count');
    expect(resolveEffectiveAggOp('count_distinct', false)).toBe('count_distinct');

    const preCount = aggregateChartData(
      ['region', 'amount'],
      [['华东', 5], ['华北', 12]],
      'region',
      ['amount'],
      'count',
      true,
    );
    expect(preCount.categories).toEqual(['华东', '华北']);
    expect(preCount.series[0].data).toEqual([5, 12]);

    const preDistinct = aggregateChartData(
      ['region', 'user_id'],
      [['华东', 7], ['华北', 3]],
      'region',
      ['user_id'],
      'count_distinct',
      true,
    );
    expect(preDistinct.series[0].data).toEqual([7, 3]);
  });

  it('splits in/not_in/between filters into values[], displays chip values, skips heterogeneous crossFilter, preserves pre-aggregated counts in UI, and persists seed-ds-* on topbar Save', async () => {
    // Unit verification for filter builder & applyBiFilters
    const inParsed = buildGlobalBiFilter('region', 'in', '华东， 华北 , 华南');
    expect(inParsed.error).toBeUndefined();
    expect(inParsed.filter).toMatchObject({ field: 'region', operator: 'in', values: ['华东', '华北', '华南'] });
    expect('value' in (inParsed.filter ?? {})).toBe(false);

    const betweenComma = buildGlobalBiFilter('amount', 'between', '10， 100');
    expect(betweenComma.filter).toMatchObject({ field: 'amount', operator: 'between', values: ['10', '100'] });
    expect('value' in (betweenComma.filter ?? {})).toBe(false);

    const betweenRange = buildGlobalBiFilter('amount', 'between', '20~80');
    expect(betweenRange.filter).toMatchObject({ field: 'amount', operator: 'between', values: ['20', '80'] });
    expect('value' in (betweenRange.filter ?? {})).toBe(false);

    expect(buildGlobalBiFilter('amount', 'between', 'only-one').error).toBeTruthy();

    expect(applyBiFilters(
      ['region', 'amount'],
      [['华东', 15], ['华北', 50], ['华南', 120]],
      [
        { field: 'region', operator: 'in', values: ['华东', '华北'] },
        { field: 'amount', operator: 'between', values: ['10', '60'] },
      ],
    )).toEqual([['华东', 15], ['华北', 50]]);

    // UI integration: heterogeneous datasources + pre-aggregated count KPI/Pivot + global in/between chips
    const secondDatasource: DbBiDatasource = {
      id: 'ds-hr',
      workspaceId: 'ws-1',
      name: '部门人数统计',
      sourceType: 'db_query',
      connectionId: mysqlConn.id,
      querySpec: { database: 'hr', sql: 'SELECT dept, headcount FROM staff' },
      fields: [
        { name: 'dept', dataType: 'string', role: 'dimension' },
        { name: 'headcount', dataType: 'int', role: 'measure' },
      ],
      createdAt: '2026-12-16T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
    };

    const multiDashboard: DbBiDashboard = {
      id: 'dash-multi',
      workspaceId: 'ws-1',
      name: '跨源多图验证看板',
      layout: {
        columns: 12,
        rowHeight: 68,
        items: [
          { chartId: 'ch-src-bar', x: 0, y: 0, w: 4, h: 4 },
          { chartId: 'ch-same-kpi', x: 4, y: 0, w: 4, h: 4 },
          { chartId: 'ch-other-pivot', x: 8, y: 0, w: 4, h: 4 },
        ],
      },
      charts: [
        {
          id: 'ch-src-bar',
          title: '区域订单数',
          chartType: 'bar',
          datasourceId: 'ds-1',
          xField: 'region',
          yFields: ['amount'],
          aggregations: [{ field: 'amount', op: 'count' }],
        },
        {
          id: 'ch-same-kpi',
          title: '去重订单指标',
          chartType: 'kpi',
          datasourceId: 'ds-1',
          valueField: 'amount',
          aggregations: [{ field: 'amount', op: 'count_distinct' }],
        },
        {
          id: 'ch-other-pivot',
          title: '部门异源透视',
          chartType: 'pivot',
          datasourceId: 'ds-hr',
          pivotRows: ['dept'],
          pivotCols: ['dept'],
          valueField: 'headcount',
          aggregations: [{ field: 'headcount', op: 'count' }],
        },
      ],
      filters: [],
      createdAt: '2026-12-16T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
    };

    const { api, call } = createMockBridge({
      'db.bi.datasource.list': () => ({ datasources: [sampleDatasource, secondDatasource] }),
      'db.bi.dashboard.list': () => ({ dashboards: [multiDashboard] }),
      'db.bi.dashboard.get': () => ({ dashboard: multiDashboard }),
      'db.bi.datasource.query': (params) => {
        if (params.datasourceId === 'ds-hr') {
          return {
            columns: [
              { name: 'dept', dbType: 'varchar', canonicalType: 'string', nullable: false },
              { name: 'headcount', dbType: 'bigint', canonicalType: 'int', nullable: false },
            ],
            rows: [['研发部', 9]],
            truncated: false,
            elapsedMs: 4,
          };
        }
        // Pre-aggregated KPI (no groupBy)
        if (!Array.isArray(params.groupBy) || params.groupBy.length === 0) {
          return {
            columns: [{ name: 'amount', dbType: 'bigint', canonicalType: 'int', nullable: false }],
            rows: [[17]],
            truncated: false,
            elapsedMs: 3,
          };
        }
        // Pre-aggregated bar chart (groupBy: ['region'])
        return {
          columns: [
            { name: 'region', dbType: 'varchar', canonicalType: 'string', nullable: false },
            { name: 'amount', dbType: 'bigint', canonicalType: 'int', nullable: false },
          ],
          rows: [['华东', 5], ['华北', 3]],
          truncated: false,
          elapsedMs: 5,
        };
      },
    });

    const { unmount } = render(<DbBiDashboardPane api={api} connections={[mysqlConn]} />);

    // Pre-aggregated KPI renders 17 (not 1) and Pivot count renders 9 (not 1)
    await waitFor(() => {
      expect(screen.getByText('17')).toBeTruthy();
      expect(screen.getByText('9')).toBeTruthy();
    });

    // Bar query included groupBy: ['region'] and alias: 'amount'
    expect(call).toHaveBeenCalledWith('db.bi.datasource.query', expect.objectContaining({
      datasourceId: 'ds-1',
      groupBy: ['region'],
      aggregations: [{ field: 'amount', op: 'count', alias: 'amount' }],
    }));

    // Click '华东' -> crossFilter applied to same-source ch-same-kpi, SKIPPED on heterogeneous ds-hr!
    call.mockClear();
    fireEvent.click(screen.getByRole('button', { name: '华东' }));
    await waitFor(() => {
      const ds1KpiCalls = call.mock.calls.filter(
        ([m, p]) => m === 'db.bi.datasource.query' && (p as Record<string, unknown>).datasourceId === 'ds-1' && !((p as Record<string, unknown>).groupBy),
      );
      expect(ds1KpiCalls.length).toBeGreaterThanOrEqual(1);
      expect(ds1KpiCalls[0][1]).toMatchObject({
        filters: [{ field: 'region', operator: 'eq', value: '华东' }],
      });
      const hrCalls = call.mock.calls.filter(
        ([m, p]) => m === 'db.bi.datasource.query' && (p as Record<string, unknown>).datasourceId === 'ds-hr',
      );
      expect(hrCalls.length).toBeGreaterThanOrEqual(1);
      expect((hrCalls[0][1] as Record<string, unknown>).filters).toBeUndefined();
    });

    // Global filter bar: in (Chinese comma) & between (range ~)
    fireEvent.change(screen.getByLabelText('全局筛选字段'), { target: { value: 'region' } });
    fireEvent.change(screen.getByLabelText('全局筛选运算符'), { target: { value: 'in' } });
    fireEvent.change(screen.getByLabelText('全局筛选值'), { target: { value: '华东，华北' } });
    fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
    await waitFor(() => {
      expect(screen.getByText('华东, 华北')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('全局筛选字段'), { target: { value: 'amount' } });
    fireEvent.change(screen.getByLabelText('全局筛选运算符'), { target: { value: 'between' } });
    fireEvent.change(screen.getByLabelText('全局筛选值'), { target: { value: '10~100' } });
    fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
    await waitFor(() => {
      expect(screen.getByText('10, 100')).toBeTruthy();
      const queryCalls = call.mock.calls.filter(([m]) => m === 'db.bi.datasource.query');
      const latestFilters = (queryCalls[queryCalls.length - 1]?.[1] as { filters?: Array<Record<string, unknown>> })?.filters ?? [];
      const inFlt = latestFilters.find((f) => f.operator === 'in');
      const betweenFlt = latestFilters.find((f) => f.operator === 'between');
      expect(inFlt).toMatchObject({ field: 'region', operator: 'in', values: ['华东', '华北'] });
      expect(inFlt && 'value' in inFlt).toBe(false);
      expect(betweenFlt).toMatchObject({ field: 'amount', operator: 'between', values: ['10', '100'] });
      expect(betweenFlt && 'value' in betweenFlt).toBe(false);
    });
    unmount();

    // Topbar "保存仪表板" auto-persists seed-ds-* SQL datasource before saving dashboard
    const { api: seedApi, call: seedCall } = createMockBridge({
      'db.bi.dashboard.list': () => ({ dashboards: [] }),
    });
    render(
      <DbBiDashboardPane
        api={seedApi}
        connections={[mysqlConn]}
        sqlSeed={{
          nonce: 99,
          connectionId: mysqlConn.id,
          database: 'shop',
          sql: 'SELECT region, amount FROM orders',
          title: '即席订单分析',
          columns: [
            { name: 'region', dbType: 'varchar', canonicalType: 'string', nullable: false },
            { name: 'amount', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
          ],
          rows: [['华东', 120], ['华北', 80]],
        }}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText(/已预填 SQL 结果集/)).toBeTruthy();
    });

    // Click topbar "保存仪表板" (NOT the banner persist button)
    fireEvent.click(screen.getByRole('button', { name: /保存仪表板/ }));
    await waitFor(() => {
      expect(seedCall).toHaveBeenCalledWith('db.bi.datasource.save', expect.objectContaining({
        datasource: expect.objectContaining({
          name: '即席订单分析',
          sourceType: 'db_query',
          connectionId: mysqlConn.id,
        }),
      }));
      expect(seedCall).toHaveBeenCalledWith('db.bi.dashboard.save', expect.objectContaining({
        dashboard: expect.objectContaining({
          charts: [expect.objectContaining({ datasourceId: 'ds-new-1' })],
        }),
      }));
    });
    const dashSaveCall = seedCall.mock.calls.find(([m]) => m === 'db.bi.dashboard.save');
    expect(JSON.stringify(dashSaveCall?.[1])).not.toContain('seed-ds-');
  }, 20_000);

  it('preserves ER col.length/precision/scale/defaultIsExpr, tbl.checks, idx.whereClause, and diagram.viewport in sanitizeModelDraft and DbModelerPane save', async () => {
    const richModel: DbModel = {
      ...sampleModel,
      id: 'model-rich',
      name: '全元数据保真模型',
      schema: {
        database: 'shop',
        schema: 'public',
        tables: [
          {
            id: 'tbl-pay',
            name: 'payments',
            columns: [
              {
                id: 'cp1',
                name: 'code',
                type: 'varchar(32)',
                canonicalType: 'string',
                nullable: false,
                length: 32,
                defaultValue: "gen_random_uuid()::text",
                defaultIsExpr: true,
              },
              {
                id: 'cp2',
                name: 'amount',
                type: 'numeric(14,4)',
                canonicalType: 'decimal',
                nullable: false,
                precision: 14,
                scale: 4,
              },
            ],
            indexes: [
              {
                name: 'idx_pay_active_code',
                columns: ['code'],
                unique: true,
                method: 'btree',
                whereClause: 'amount > 0',
                includeColumns: ['amount'],
              },
            ],
            checks: [
              { name: 'chk_pay_amount_pos', expression: 'amount > 0', enforced: true },
            ],
          },
        ],
        relations: [],
      },
      diagram: {
        notation: 'crows_foot',
        nodes: [{ tableId: 'tbl-pay', x: 120, y: 80, width: 248, height: 140 }],
        notes: [],
        viewport: { x: -45, y: 20, zoom: 1.25 },
        showTypes: true,
      },
      versionRev: 4,
    };

    const draft = sanitizeModelDraft(richModel);
    const tbl = draft.schema.tables[0];
    expect(tbl.columns[0].length).toBe(32);
    expect(tbl.columns[0].defaultIsExpr).toBe(true);
    expect(tbl.columns[1].precision).toBe(14);
    expect(tbl.columns[1].scale).toBe(4);
    expect(tbl.checks).toEqual([{ name: 'chk_pay_amount_pos', expression: 'amount > 0', enforced: true }]);
    expect(tbl.indexes?.[0].whereClause).toBe('amount > 0');
    expect(tbl.indexes?.[0].includeColumns).toEqual(['amount']);
    expect(draft.diagram?.viewport).toEqual({ x: -45, y: 20, zoom: 1.25 });

    // Also verify end-to-end Save button in DbModelerPane transmits all fields intact
    const { api, call } = createMockBridge({
      'db.model.list': () => ({ models: [{ ...sampleModelSummary, id: richModel.id, name: richModel.name, versionRev: 4 }] }),
      'db.model.get': () => ({ model: richModel }),
    });
    render(<DbModelerPane api={api} connections={[mysqlConn]} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue('全元数据保真模型')).toBeTruthy();
    });
    fireEvent.click(screen.getByRole('button', { name: /保存/ }));
    await waitFor(() => {
      const saveCall = call.mock.calls.find(([m]) => m === 'db.model.save');
      expect(saveCall).toBeTruthy();
      const sentModel = (saveCall![1] as { model: DbModel }).model;
      expect(sentModel.schema.tables[0].columns[0]).toMatchObject({ length: 32, defaultIsExpr: true });
      expect(sentModel.schema.tables[0].columns[1]).toMatchObject({ precision: 14, scale: 4 });
      expect(sentModel.schema.tables[0].checks).toEqual([{ name: 'chk_pay_amount_pos', expression: 'amount > 0', enforced: true }]);
      expect(sentModel.schema.tables[0].indexes?.[0].whereClause).toBe('amount > 0');
      expect(sentModel.diagram?.viewport).toEqual({ x: -45, y: 20, zoom: 1.25 });
    });
  }, 15_000);

  it('prevents duplicate .sh in sanitizeDefaultFileName/automation remoteDeploy (<=64 chars) and removes ?key= from Webhook placeholder', async () => {
    expect(sanitizeDefaultFileName('db-batch.sh', '.sh', 'db-batch')).toBe('db-batch.sh');
    expect(sanitizeDefaultFileName('db-batch.SH', '.sh', 'db-batch')).toBe('db-batch.sh');
    expect(sanitizeDefaultFileName('db-batch.sh.sh', '.sh', 'db-batch')).toBe('db-batch.sh');
    expect(sanitizeDefaultFileName('report.HTML', '.html', 'bi-report')).toBe('report.html');

    expect(sanitizeRemoteScriptBaseName('db-batch.sh')).toBe('db-batch');
    expect(sanitizeRemoteScriptBaseName('db-batch.SH.sh')).toBe('db-batch');
    const longSanitized = sanitizeRemoteScriptBaseName(`${'a'.repeat(80)}.sh`);
    expect(longSanitized.length).toBeLessThanOrEqual(64);
    expect(longSanitized.endsWith('.sh')).toBe(false);

    const { api, call } = createMockBridge();
    render(<DbAutomationPane api={api} connections={[mysqlConn]} hosts={[hostLinux]} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue('每日凌晨备份与校验')).toBeTruthy();
    });

    // Webhook URL placeholder must not contain ?key=
    const webhookInput = screen.getByLabelText('Webhook URL') as HTMLInputElement;
    expect(webhookInput.placeholder).toBe('https://qyapi.weixin.qq.com/cgi-bin/webhook/send');
    expect(webhookInput.placeholder).not.toContain('?key=');

    // Remote deploy modal defaults to base name without .sh and strips .sh + caps at 64 chars on submit
    fireEvent.click(screen.getByRole('button', { name: /远端 Linux 托管定时/ }));
    const scriptInput = await screen.findByLabelText('远端脚本文件名') as HTMLInputElement;
    expect(scriptInput.value).toBe('db-batch');
    expect(scriptInput.value.endsWith('.sh')).toBe(false);

    fireEvent.change(scriptInput, { target: { value: 'nightly-sync.sh.sh' } });
    fireEvent.click(screen.getByRole('button', { name: /生成远端部署预览/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.automation.remoteDeployPreview', expect.objectContaining({
        scriptName: 'nightly-sync',
      }));
    });

    fireEvent.click(screen.getByRole('checkbox', { name: /我已核对以上完整文件列表/ }));
    fireEvent.click(screen.getByRole('button', { name: /确认下发到远端主机/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.automation.remoteDeployApply', expect.objectContaining({
        scriptName: 'nightly-sync',
        confirmed: true,
      }));
    });
  }, 15_000);
});
