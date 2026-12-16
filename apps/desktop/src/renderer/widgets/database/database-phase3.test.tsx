import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbJobSummary,
  DbProfile,
  DbSessionSummary,
  Host,
} from '@relaydock/protocol';
import { dbDataGenGenerators } from '@relaydock/protocol';
import { DbDataGenPane } from './data-gen';
import { DbGlobalSearchPane } from './global-search';
import { DatabaseWorkspace } from './index';
import { DbServerMonitorPane } from './monitor';
import { useDbStore } from './store';
import { DbSyncTransferPane, orderSchemaItemsByTopo } from './sync-transfer';
import { DbUserAdminPane } from './user-admin';
import {
  computeFkTopoOrder,
  DB_DATAGEN_GENERATOR_META,
  formatUptimeSeconds,
  parseRedisDbFromLabel,
} from './utils';

const hostOps: Host = {
  id: 'host-p3-1',
  name: '核心数据库宿主机',
  address: '10.20.0.15',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:p3-host-fp',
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

const devMysqlConn: DbConnection = {
  id: 'conn-mysql-dev',
  name: '开发 MySQL',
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
  sshHostId: hostOps.id,
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const prodPgConn: DbConnection = {
  id: 'conn-pg-prod',
  name: '核心生产 PostgreSQL',
  engine: 'postgresql',
  envTag: 'prod',
  readOnly: false,
  safeMode: true,
  host: '10.20.0.16',
  port: 5432,
  databaseName: 'prod_shop',
  username: 'postgres',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: hostOps.id,
  tlsMode: 'required',
  sortOrder: 1,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sqliteConn: DbConnection = {
  id: 'conn-sqlite-local',
  name: '本地 SQLite',
  engine: 'sqlite',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '',
  port: 0,
  databaseName: 'main',
  fileName: 'local.db',
  username: '',
  authMode: 'none',
  passwordSet: false,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 2,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const redisConn: DbConnection = {
  id: 'conn-redis-p3',
  name: '缓存 Redis',
  engine: 'redis',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 6379,
  username: 'default',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: hostOps.id,
  tlsMode: 'disabled',
  options: { redis: { db: 0, keySeparator: ':' } },
  sortOrder: 3,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const devMysqlSession: DbSessionSummary = {
  sessionId: 'sess-mysql-dev',
  connectionId: devMysqlConn.id,
  connectionName: devMysqlConn.name,
  engine: 'mysql',
  databaseName: 'shop',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '8.0.36',
  capabilities: caps,
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const redisSession: DbSessionSummary = {
  ...devMysqlSession,
  sessionId: 'sess-redis-p3',
  connectionId: redisConn.id,
  connectionName: redisConn.name,
  engine: 'redis',
  databaseName: '0',
};

const transferProfile: DbProfile = {
  id: 'prof-transfer-1',
  kind: 'transfer',
  name: '开发库迁移到生产库模板',
  description: 'shop -> prod_shop',
  sourceConnId: devMysqlConn.id,
  targetConnId: prodPgConn.id,
  specJson: JSON.stringify({
    sourceDatabase: 'shop',
    targetDatabase: 'prod_shop',
    tables: ['users', 'orders'],
    includeStructure: true,
    includeData: true,
    deferIndexes: true,
    batchSize: 500,
  }),
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleJob: DbJobSummary = {
  id: 'job-p3-1',
  kind: 'transfer',
  sourceConnectionId: devMysqlConn.id,
  targetConnectionId: prodPgConn.id,
  state: 'running',
  stage: 'copying',
  percent: 25,
  message: '正在流式迁移',
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
  seq: 1,
};

function createMockBridge(overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {}) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.group.list': return [];
      case 'db.connection.list': return [devMysqlConn, prodPgConn, sqliteConn, redisConn];
      case 'db.session.list': return [devMysqlSession, redisSession];
      case 'db.session.open':
        return params.connectionId === redisConn.id ? redisSession : devMysqlSession;
      case 'db.favorites.list': return [];
      case 'db.query.saved.list': return [];
      case 'db.query.snippet.list': return [];
      case 'db.query.history.list': return [];
      case 'db.job.list': return [];
      case 'db.profile.list': return { profiles: [transferProfile] };
      case 'db.profile.save':
        return {
          profile: {
            ...(params.profile as Record<string, unknown>),
            id: 'prof-saved-1',
            createdAt: '2026-12-16T00:00:00Z',
            updatedAt: '2026-12-16T00:00:00Z',
          },
        };
      case 'db.meta.listObjects':
        if (params.kind === 'database') return { items: [{ kind: 'database', name: 'shop' }] };
        if (params.kind === 'table') {
          return {
            items: [
              { kind: 'table', name: 'orders', database: 'shop' },
              { kind: 'table', name: 'users', database: 'shop' },
            ],
          };
        }
        return { items: [] };
      case 'db.meta.inspectObject':
        if (params.name === 'orders') {
          return {
            database: 'shop',
            name: 'orders',
            kind: 'table',
            columns: [
              { name: 'id', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true, autoIncrement: true },
              { name: 'user_id', type: 'bigint', canonicalType: 'int', nullable: false },
              { name: 'amount', type: 'decimal(10,2)', canonicalType: 'decimal', nullable: false },
            ],
            primaryKey: ['id'],
            indexes: [],
            foreignKeys: [{ name: 'fk_orders_user', columns: ['user_id'], refTable: 'users', refColumns: ['id'] }],
            checks: [],
            triggers: [],
          };
        }
        return {
          database: 'shop',
          name: 'users',
          kind: 'table',
          columns: [
            { name: 'id', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true, autoIncrement: true },
            { name: 'full_name', type: 'varchar(64)', canonicalType: 'string', nullable: false },
            { name: 'phone', type: 'varchar(20)', canonicalType: 'string', nullable: true },
          ],
          primaryKey: ['id'],
          indexes: [],
          foreignKeys: [],
          checks: [],
          triggers: [],
        };
      case 'db.data.browse':
        return {
          database: 'shop',
          table: String(params.table ?? 'users'),
          columns: [
            { name: 'id', dbType: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
            { name: 'full_name', dbType: 'varchar(64)', canonicalType: 'string', nullable: false },
          ],
          primaryKey: ['id'],
          editable: true,
          rows: [[42, 'Alice']],
          offset: 0,
          limit: 100,
          hasMore: false,
          elapsedMs: 5,
        };
      case 'db.redis.info':
        return { dbCount: 16, databases: [{ db: 0, keys: 2, expires: 0 }], sections: [] };
      case 'db.redis.scanKeys':
        return { db: 0, cursor: '0', hasMore: false, dbSize: 1, keys: [{ key: 'session:alice', type: 'string', ttlSeconds: 300 }] };
      case 'db.redis.getKey':
        return { key: String(params.key ?? 'session:alice'), db: Number(params.db ?? 0), type: 'string', ttlSeconds: 300, stringValue: '{"user":"alice"}' };
      case 'db.job.validate':
        return { ok: true, summary: '预检通过，配置合法', warnings: [], destructive: false };
      case 'db.job.start':
        return { jobId: sampleJob.id, job: sampleJob };
      case 'dialog.pick':
        return { token: 'tok-sql-save-1', name: 'sync_export.sql' };
      default:
        return {};
    }
  });
  const emit = (event: CoreEvent) => {
    for (const listener of listeners) listener(event);
  };
  const api: Bridge = {
    call: call as unknown as Bridge['call'],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
  return { api, call, emit };
}

beforeAll(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', ''); },
    });
  }
  if (!HTMLDialogElement.prototype.close) {
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute('open'); },
    });
  }
});

beforeEach(() => {
  useDbStore.getState().reset();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Phase 3 工具函数与外键拓扑排序', () => {
  it('computeFkTopoOrder 按父表优先排序并检测循环依赖，20 种生成器元数据完整覆盖协议枚举', () => {
    const topo = computeFkTopoOrder(['order_items', 'orders', 'users'], {
      orders: ['users'],
      order_items: ['orders'],
      users: [],
    });
    expect(topo.hasCycle).toBe(false);
    expect(topo.order).toEqual(['users', 'orders', 'order_items']);

    const cyclic = computeFkTopoOrder(['a', 'b'], { a: ['b'], b: ['a'] });
    expect(cyclic.hasCycle).toBe(true);
    expect(cyclic.cycleTables).toEqual(['a', 'b']);

    expect(DB_DATAGEN_GENERATOR_META.map((m) => m.id).sort()).toEqual([...dbDataGenGenerators].sort());
    expect(formatUptimeSeconds(90061)).toBe('1天 1小时');
    expect(parseRedisDbFromLabel('db3', 0)).toBe(3);
  });
});

describe('Phase 3 模块 1：数据传输 / 结构同步 / 数据同步', () => {
  it('数据传输支持字段类型覆盖、导出 .sql 令牌清洗与 validate + start 链路', async () => {
    const { api, call } = createMockBridge();
    const onJobStarted = vi.fn();

    render(
      <DbSyncTransferPane
        api={api}
        mode="transfer"
        connections={[devMysqlConn, prodPgConn]}
        defaultSourceConnectionId={devMysqlConn.id}
        defaultTargetConnectionId={prodPgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByText('users')).toBeTruthy());

    // 新增类型覆盖映射
    fireEvent.click(screen.getByRole('button', { name: /新增类型映射/ }));
    fireEvent.change(screen.getByLabelText('源字段类型'), { target: { value: 'tinyint(1)' } });
    fireEvent.change(screen.getByLabelText('目标字段类型'), { target: { value: 'boolean' } });

    // 勾选导出 .sql 文件并选择保存路径
    fireEvent.click(screen.getByLabelText(/导出为 \.sql 脚本文件/));
    fireEvent.click(screen.getByRole('button', { name: /选择保存路径/ }));
    await waitFor(() => expect(screen.getByText('sync_export.sql')).toBeTruthy());

    const pickCall = call.mock.calls.find(([m]) => m === 'dialog.pick');
    expect(pickCall?.[1]).toMatchObject({ purpose: 'dbSqlSave' });
    expect(String((pickCall?.[1] as { defaultName?: string }).defaultName)).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]+\.sql$/);

    // 启动传输：先 validate 再 start
    fireEvent.click(screen.getByRole('button', { name: /导出 SQL 脚本/ }));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledWith(sampleJob.id, sampleJob));

    const validateCall = call.mock.calls.find(([m]) => m === 'db.job.validate');
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(validateCall).toBeTruthy();
    expect(startCall?.[1]).toMatchObject({
      kind: 'transfer',
      sourceConnectionId: devMysqlConn.id,
      targetConnectionId: prodPgConn.id,
      outputToken: 'tok-sql-save-1',
      confirmed: true,
      transferOptions: {
        includeStructure: true,
        includeData: true,
        deferIndexes: true,
        toSqlFile: true,
        typeOverrides: { 'tinyint(1)': 'boolean' },
      },
    });
  });

  it('结构同步破坏性差异项默认绝不勾选并醒目标红警示，仅在显式确认后携带 confirmed: true 提交', async () => {
    const { api, call, emit } = createMockBridge({
      'db.diff.schemaPlan': () => ({ planId: 'plan-schema-1' }),
      'db.diff.cancel': () => ({ cancelled: true }),
    });
    const onJobStarted = vi.fn();

    render(
      <DbSyncTransferPane
        api={api}
        mode="schema_sync"
        connections={[devMysqlConn, prodPgConn]}
        defaultSourceConnectionId={devMysqlConn.id}
        defaultTargetConnectionId={prodPgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByText('users')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /开始结构比对/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.schemaPlan', expect.any(Object)));

    // 推送进度与结果（故意在破坏性项上设 selectedByDefault: true 以验证前端二次兜底拦截）
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.progress',
        seq: 1,
        data: { planId: 'plan-schema-1', kind: 'schema', stage: 'diffing', percent: 50, message: '比对表结构' },
      });
    });
    expect(screen.getByText('50%')).toBeTruthy();

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 2,
        data: {
          planId: 'plan-schema-1',
          kind: 'schema',
          status: 'succeeded',
          elapsedMs: 42,
          schemaResult: {
            planId: 'plan-schema-1',
            topoOrder: ['diff-safe-1', 'diff-drop-2'],
            warnings: [],
            elapsedMs: 42,
            items: [
              {
                id: 'diff-drop-2',
                kind: 'table',
                objectName: 'legacy_logs',
                changeType: 'drop',
                destructive: true,
                selectedByDefault: true,
                summary: '目标库多余表，将被 DROP',
                statements: ['DROP TABLE legacy_logs'],
              },
              {
                id: 'diff-safe-1',
                kind: 'table',
                objectName: 'users',
                changeType: 'alter',
                destructive: false,
                selectedByDefault: true,
                summary: '新增列 nickname',
                statements: ['ALTER TABLE users ADD COLUMN nickname VARCHAR(64)'],
              },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByLabelText('选择结构差异 legacy_logs')).toBeTruthy());

    const safeBox = screen.getByLabelText('选择结构差异 users') as HTMLInputElement;
    const dropBox = screen.getByLabelText('选择结构差异 legacy_logs') as HTMLInputElement;
    expect(safeBox.checked).toBe(true);
    expect(dropBox.checked).toBe(false);
    expect(screen.getByText('破坏性变更')).toBeTruthy();
    expect(dropBox.closest('.db-p3-diff-row')?.className).toContain('is-destructive');

    // 未勾选确认前禁止直接执行
    fireEvent.click(screen.getByRole('button', { name: /执行结构同步/ }));
    expect(call.mock.calls.some(([m]) => m === 'db.job.start')).toBe(false);

    // 勾选显式确认后提交，仅传 planId + itemIds（不覆盖后端 PlanRegistry 的 statements）且仅包含安全项 diff-safe-1
    fireEvent.click(screen.getByLabelText(/我已核对以上增量 DDL 预览/));
    fireEvent.click(screen.getByRole('button', { name: /执行结构同步/ }));

    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(startCall?.[1]).toMatchObject({
      kind: 'schema_sync',
      confirmed: true,
      schemaSyncOptions: {
        planId: 'plan-schema-1',
        itemIds: ['diff-safe-1'],
      },
    });
    expect('statements' in ((startCall?.[1] as { schemaSyncOptions: Record<string, unknown> }).schemaSyncOptions)).toBe(false);
  });

  it('结构同步对多表外键 DROP 严格保持逆拓扑序（先删子表 legacy_child 后删父表 legacy_parent），不随正向 topoOrder 反转', async () => {
    const ordered = orderSchemaItemsByTopo(
      [
        { id: 'drop-parent', kind: 'table', objectName: 'legacy_parent', changeType: 'drop', destructive: true, selectedByDefault: false, summary: '删父表', statements: ['DROP TABLE legacy_parent'] },
        { id: 'create-child', kind: 'table', objectName: 'orders', changeType: 'create', destructive: false, selectedByDefault: true, summary: '建子表', statements: ['CREATE TABLE orders (id INT)'] },
        { id: 'drop-child', kind: 'table', objectName: 'legacy_child', changeType: 'drop', destructive: true, selectedByDefault: false, summary: '删子表', statements: ['DROP TABLE legacy_child'] },
        { id: 'create-parent', kind: 'table', objectName: 'users', changeType: 'create', destructive: false, selectedByDefault: true, summary: '建父表', statements: ['CREATE TABLE users (id INT)'] },
      ],
      ['users', 'orders', 'legacy_parent', 'legacy_child'],
    );
    expect(ordered.map((i) => i.id)).toEqual(['create-parent', 'create-child', 'drop-child', 'drop-parent']);

    const { api, call, emit } = createMockBridge({
      'db.diff.schemaPlan': () => ({ planId: 'plan-drop-order' }),
    });
    const onJobStarted = vi.fn();
    render(
      <DbSyncTransferPane
        api={api}
        mode="schema_sync"
        connections={[devMysqlConn, prodPgConn]}
        defaultSourceConnectionId={devMysqlConn.id}
        defaultTargetConnectionId={prodPgConn.id}
        onJobStarted={onJobStarted}
      />,
    );
    await waitFor(() => expect(screen.getByText('users')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /开始结构比对/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.schemaPlan', expect.any(Object)));

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 1,
        data: {
          planId: 'plan-drop-order',
          kind: 'schema',
          status: 'succeeded',
          elapsedMs: 18,
          schemaResult: {
            planId: 'plan-drop-order',
            topoOrder: ['users', 'legacy_parent', 'legacy_child'],
            warnings: [],
            elapsedMs: 18,
            items: [
              { id: 'drop-child', kind: 'table', objectName: 'legacy_child', changeType: 'drop', destructive: true, selectedByDefault: false, summary: '删子表', statements: ['DROP TABLE legacy_child'] },
              { id: 'drop-parent', kind: 'table', objectName: 'legacy_parent', changeType: 'drop', destructive: true, selectedByDefault: false, summary: '删父表', statements: ['DROP TABLE legacy_parent'] },
              { id: 'alter-users', kind: 'table', objectName: 'users', changeType: 'alter', destructive: false, selectedByDefault: true, summary: '改表', statements: ['ALTER TABLE users ADD COLUMN bio TEXT'] },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByRole('list', { name: '结构差异列表' })).toBeTruthy());
    const rows = within(screen.getByRole('list', { name: '结构差异列表' })).getAllByRole('listitem');
    expect(rows.map((r) => r.textContent ?? '')).toEqual([
      expect.stringContaining('users'),
      expect.stringContaining('legacy_child'),
      expect.stringContaining('legacy_parent'),
    ]);

    // 显式全选含破坏性项后，提交顺序为 alter-users -> drop-child -> drop-parent，且不传 statements
    fireEvent.click(screen.getByRole('button', { name: /全选（含破坏性）/ }));
    fireEvent.click(screen.getByLabelText(/我已核对以上增量 DDL 预览/));
    fireEvent.click(screen.getByRole('button', { name: /执行结构同步/ }));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(startCall?.[1]).toMatchObject({
      kind: 'schema_sync',
      confirmed: true,
      schemaSyncOptions: {
        planId: 'plan-drop-order',
        itemIds: ['alter-users', 'drop-child', 'drop-parent'],
      },
    });
    expect('statements' in ((startCall?.[1] as { schemaSyncOptions: Record<string, unknown> }).schemaSyncOptions)).toBe(false);
  });

  it('数据同步支持自定义 matchKeys、差异统计与样本行对比、删除项默认不勾选并提交 data_sync', async () => {
    const { api, call, emit } = createMockBridge({
      'db.diff.dataPlan': () => ({ planId: 'plan-data-1' }),
    });
    const onJobStarted = vi.fn();

    render(
      <DbSyncTransferPane
        api={api}
        mode="data_sync"
        connections={[devMysqlConn, prodPgConn]}
        defaultSourceConnectionId={devMysqlConn.id}
        defaultTargetConnectionId={prodPgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('users 匹配键')).toBeTruthy());
    fireEvent.change(screen.getByLabelText('users 匹配键'), { target: { value: 'id, phone' } });

    fireEvent.click(screen.getByRole('button', { name: /开始数据比对/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataPlan', expect.objectContaining({
      tables: expect.arrayContaining([expect.objectContaining({ table: 'users', matchKeys: ['id', 'phone'] })]),
    })));

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 1,
        data: {
          planId: 'plan-data-1',
          kind: 'data',
          status: 'succeeded',
          elapsedMs: 65,
          dataResult: {
            planId: 'plan-data-1',
            warnings: [],
            elapsedMs: 65,
            tables: [
              {
                table: 'users',
                matchKeys: ['id', 'phone'],
                insertCount: 3,
                updateCount: 2,
                deleteCount: 1,
                sameCount: 100,
                chunkedVerified: true,
                samples: [
                  {
                    action: 'update',
                    key: { id: 10 },
                    sourceRow: { id: 10, full_name: '张三' },
                    targetRow: { id: 10, full_name: '旧名' },
                    changedColumns: ['full_name'],
                  },
                ],
              },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByLabelText('users 应用删除')).toBeTruthy());
    expect((screen.getByLabelText('users 应用新增') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('users 应用修改') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('users 应用删除') as HTMLInputElement).checked).toBe(false);
    expect(screen.getByText('full_name')).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/我已核对以上各表差异统计与样本行/));
    fireEvent.click(screen.getByRole('button', { name: /执行数据同步/ }));

    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(startCall?.[1]).toMatchObject({
      kind: 'data_sync',
      confirmed: true,
      dataSyncOptions: {
        planId: 'plan-data-1',
        tables: [{ table: 'users', matchKeys: ['id', 'phone'], applyInserts: true, applyUpdates: true, applyDeletes: false }],
      },
    });
  });
});

describe('Phase 3 模块 2：外键拓扑数据生成与生产环境强拦截', () => {
  it('自动按外键拓扑排序父子表、预览样例不写库，并在 envTag === prod 时强制输入连接名确认后传 prodConfirmed: true', async () => {
    const { api, call } = createMockBridge({
      'db.datagen.preview': () => ({
        tables: [
          { table: 'users', topoOrder: 0, columns: ['id', 'full_name', 'phone'], rows: [[1, '张伟', '13800138000']] },
          { table: 'orders', topoOrder: 1, columns: ['id', 'user_id', 'amount'], rows: [[1, 1, 99.5]] },
        ],
      }),
    });
    const onJobStarted = vi.fn();

    render(
      <DbDataGenPane
        api={api}
        connections={[prodPgConn]}
        defaultConnectionId={prodPgConn.id}
        defaultTables={['orders', 'users']}
        onJobStarted={onJobStarted}
      />,
    );

    // 验证外键拓扑序将父表 users 排在子表 orders 前面
    await waitFor(() => {
      const topoBar = screen.getByLabelText('外键拓扑生成顺序');
      const pills = within(topoBar).getAllByRole('button').map((b) => b.textContent ?? '');
      expect(pills[0]).toContain('users');
      expect(pills[1]).toContain('orders');
    });

    // 验证生产环境警示横幅展示
    expect(screen.getByText(/生产环境强制护栏已激活/)).toBeTruthy();

    // 预览样例不写库
    fireEvent.click(screen.getByRole('button', { name: /预览样例/ }));
    await waitFor(() => expect(screen.getByText('张伟')).toBeTruthy());
    expect(call).toHaveBeenCalledWith('db.datagen.preview', expect.objectContaining({
      connectionId: prodPgConn.id,
      sampleRows: 20,
    }));
    expect(call.mock.calls.some(([m]) => m === 'db.job.start')).toBe(false);

    // 点击开始生成 → 强制弹窗拦截
    fireEvent.click(screen.getByRole('button', { name: /开始生成数据/ }));
    expect(screen.getByText('生产环境数据生成强确认')).toBeTruthy();
    expect(call.mock.calls.some(([m]) => m === 'db.job.start')).toBe(false);

    const confirmBtn = screen.getByRole('button', { name: /确认向生产连接生成/ }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // 输入错误名称仍保持禁用
    fireEvent.change(screen.getByLabelText('输入生产连接名称确认'), { target: { value: '错误名称' } });
    expect(confirmBtn.disabled).toBe(true);

    // 输入完整生产连接名后放行，并传递 dataGenOptions.prodConfirmed: true
    fireEvent.change(screen.getByLabelText('输入生产连接名称确认'), { target: { value: prodPgConn.name } });
    expect(confirmBtn.disabled).toBe(false);
    fireEvent.click(confirmBtn);

    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(startCall?.[1]).toMatchObject({
      kind: 'data_gen',
      targetConnectionId: prodPgConn.id,
      confirmed: true,
      dataGenOptions: {
        prodConfirmed: true,
      },
    });
  });
});

describe('Phase 3 模块 3：服务器监控、SVG 趋势图、自动退订与 SFTP 联动', () => {
  it('挂载自动订阅并消费 SVG 指标，支持 configPathHint 直达 SFTP、终止会话二次确认，以及卸载自动 unsubscribe', async () => {
    const { api, call, emit } = createMockBridge({
      'db.monitor.subscribe': () => ({
        subscriptionId: 'sub-mon-1',
        sessionId: 'sess-mon-1',
        intervalMs: 3000,
        capabilities: {
          realtimeMetrics: true,
          processList: true,
          killQuery: true,
          killConnection: true,
          variables: true,
          locks: true,
        },
      }),
      'db.monitor.unsubscribe': () => ({ unsubscribed: true }),
      'db.monitor.variables': () => ({
        configPathHint: '/etc/mysql/mysql.conf.d/mysqld.cnf',
        variables: [{ name: 'max_connections', value: '500', defaultValue: '151', dynamic: true }],
      }),
      'db.monitor.processList': () => ({
        collectedAt: '2026-12-16T00:00:00Z',
        processes: [
          { id: '901', user: 'app', host: '10.0.0.8', database: 'shop', state: 'executing', durationMs: 3200, query: 'SELECT * FROM orders FOR UPDATE', killable: true },
        ],
      }),
      'db.monitor.killProcess': () => ({ killed: true, summary: '已断开连接 901' }),
      'db.monitor.locks': () => ({
        collectedAt: '2026-12-16T00:00:00Z',
        locks: [
          { lockType: 'RECORD', mode: 'X', status: 'WAITING', objectName: 'orders', waitingPid: '902', blockingPid: '901', waitDurationMs: 1800, waitingQuery: 'UPDATE orders SET status=1', blockingQuery: 'SELECT * FROM orders FOR UPDATE' },
        ],
      }),
    });

    const onOpenHostTerminal = vi.fn();
    const onOpenHostFiles = vi.fn();

    const { unmount } = render(
      <DbServerMonitorPane
        api={api}
        connections={[devMysqlConn]}
        hosts={[hostOps]}
        defaultConnectionId={devMysqlConn.id}
        onOpenHostTerminal={onOpenHostTerminal}
        onOpenHostFiles={onOpenHostFiles}
      />,
    );

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.subscribe', { connectionId: devMysqlConn.id, intervalMs: 3000 }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.variables', { connectionId: devMysqlConn.id }));

    // 推送 2 个实时指标样本，验证 KPI 与纯 SVG 折线图渲染
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.metrics',
        seq: 1,
        data: {
          subscriptionId: 'sub-mon-1',
          connectionId: devMysqlConn.id,
          engine: 'mysql',
          collectedAt: '2026-12-16T00:00:01Z',
          connectionsActive: 18,
          connectionsMax: 500,
          qps: 420.5,
          tps: 88.2,
          cacheHitRatio: 0.992,
          memoryUsedBytes: 256 * 1024 * 1024,
          uptimeSec: 7200,
        },
      });
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.metrics',
        seq: 2,
        data: {
          subscriptionId: 'sub-mon-1',
          connectionId: devMysqlConn.id,
          engine: 'mysql',
          collectedAt: '2026-12-16T00:00:04Z',
          connectionsActive: 24,
          connectionsMax: 500,
          qps: 512.0,
          tps: 105.0,
          cacheHitRatio: 0.995,
          memoryUsedBytes: 280 * 1024 * 1024,
          uptimeSec: 7203,
        },
      });
    });

    expect(screen.getByText('512.0')).toBeTruthy();
    expect(screen.getByRole('img', { name: /QPS \/ TPS 吞吐趋势/ })).toBeTruthy();

    // 验证 RelayDock 运维直达：打开主机终端 & 使用 configPathHint 打开 SFTP 编辑远端配置
    fireEvent.click(screen.getByRole('button', { name: /打开主机终端/ }));
    expect(onOpenHostTerminal).toHaveBeenCalledWith(hostOps.id);

    fireEvent.click(screen.getByRole('button', { name: /编辑远端配置 \(SFTP\)/ }));
    expect(onOpenHostFiles).toHaveBeenCalledWith(hostOps.id, '/etc/mysql/mysql.conf.d/mysqld.cnf');

    // 活跃会话 + Kill Process 二次确认弹窗（选择 connection 模式）
    fireEvent.click(screen.getByRole('tab', { name: /活跃会话/ }));
    await waitFor(() => expect(screen.getByText('901')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /终止/ }));
    fireEvent.click(screen.getByLabelText(/断开整个客户端连接/));
    fireEvent.click(screen.getByRole('button', { name: /确认终止/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.killProcess', {
      connectionId: devMysqlConn.id,
      processId: '901',
      mode: 'connection',
      confirmed: true,
    }));

    // 锁与阻塞链视图
    fireEvent.click(screen.getByRole('tab', { name: /锁与阻塞链/ }));
    await waitFor(() => expect(screen.getByText('902')).toBeTruthy());

    // 卸载时自动退订 db.monitor.unsubscribe
    unmount();
    expect(call).toHaveBeenCalledWith('db.monitor.unsubscribe', {
      subscriptionId: 'sub-mon-1',
      sessionId: 'sess-mon-1',
    });
  });
});

describe('Phase 3 模块 4：用户、角色权限矩阵与 Redis ACL（含脱敏预览与密码顶层传递）', () => {
  it('SQLite 优雅提示无多用户模型；MySQL 改密先脱敏预览且密码绝不入 change 对象，仅顶层传递 applyGrantDDL', async () => {
    const { api, call } = createMockBridge({
      'db.admin.listUsers': (p) => {
        if (p.connectionId === redisConn.id) {
          return { engine: 'redis', users: [{ name: 'app_cache', kind: 'user', aclRules: ['on', '~app:*', '+@read'] }] };
        }
        return { engine: 'mysql', users: [{ name: 'app_user', host: '%', kind: 'user', locked: false }] };
      },
      'db.admin.listRoles': () => ({ engine: 'mysql', roles: [{ name: 'role_reader', kind: 'role' }] }),
      'db.admin.inspectGrants': (p) => {
        if (p.connectionId === redisConn.id) {
          return {
            principal: { name: 'app_cache', kind: 'user', aclRules: ['on', '~app:*', '+@read'] },
            grants: [],
            availablePrivileges: [],
          };
        }
        return {
          principal: { name: 'app_user', host: '%', kind: 'user', locked: false },
          grants: [{ scope: 'database', database: 'shop', privileges: ['SELECT'] }],
          availablePrivileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
        };
      },
      'db.admin.previewGrantDDL': () => ({
        statements: ["ALTER USER 'app_user'@'%' IDENTIFIED BY '***'"],
        warnings: [],
        destructive: false,
      }),
      'db.admin.applyGrantDDL': () => ({ applied: 1, summary: '已更新用户密码（凭据已脱敏）', elapsedMs: 12 }),
    });

    // 1. SQLite 优雅提示
    const { rerender } = render(
      <DbUserAdminPane api={api} connections={[sqliteConn, devMysqlConn, redisConn]} defaultConnectionId={sqliteConn.id} />,
    );
    expect(screen.getByText('SQLite 无多用户权限模型')).toBeTruthy();
    expect(call.mock.calls.some(([m]) => m.startsWith('db.admin.'))).toBe(false);

    // 2. 切换至 MySQL 进行改密流程验证
    fireEvent.change(screen.getByLabelText('选择权限管理数据库连接'), { target: { value: devMysqlConn.id } });
    await waitFor(() => expect(screen.getByRole('button', { name: /app_user@%/ })).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /修改密码/ }));
    const pwdInput = screen.getByLabelText('输入新密码') as HTMLInputElement;
    expect(pwdInput.type).toBe('password');
    expect(pwdInput.autocomplete).toBe('new-password');
    fireEvent.change(pwdInput, { target: { value: 'TopSecret#2026!' } });

    // 先触发脱敏预览
    fireEvent.click(screen.getByRole('button', { name: /下一步：预览脱敏 DDL/ }));
    await waitFor(() => expect(screen.getByLabelText('脱敏权限 DDL 预览')).toBeTruthy());

    const previewCall = call.mock.calls.find(([m]) => m === 'db.admin.previewGrantDDL');
    expect(previewCall).toBeTruthy();
    expect(JSON.stringify(previewCall?.[1])).not.toContain('TopSecret#2026!');
    expect((previewCall?.[1] as { change: Record<string, unknown> }).change).toMatchObject({
      action: 'set_password',
      principalName: 'app_user',
      host: '%',
      hasPassword: true,
    });
    expect('password' in (previewCall?.[1] as { change: Record<string, unknown> }).change).toBe(false);
    expect(screen.getByLabelText('脱敏权限 DDL 预览').textContent).toContain("'***'");

    // 确认应用：密码仅在顶层传递，绝不出现在 change 内，且携带 confirmed: true
    fireEvent.click(screen.getByRole('button', { name: /确认应用权限变更/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.admin.applyGrantDDL', expect.any(Object)));

    const applyCall = call.mock.calls.find(([m]) => m === 'db.admin.applyGrantDDL');
    const applyParams = applyCall?.[1] as { password?: string; confirmed?: boolean; change: Record<string, unknown> };
    expect(applyParams.password).toBe('TopSecret#2026!');
    expect(applyParams.confirmed).toBe(true);
    expect('password' in applyParams.change).toBe(false);

    // 3. 切换至 Redis 显示 Redis ACL 规则编辑器并验证 ACL 预览与顶层密码应用
    rerender(
      <DbUserAdminPane api={api} connections={[sqliteConn, devMysqlConn, redisConn]} defaultConnectionId={redisConn.id} />,
    );
    fireEvent.change(screen.getByLabelText('选择权限管理数据库连接'), { target: { value: redisConn.id } });
    await waitFor(() => expect(screen.getByText(/Redis ACL 规则编辑器/)).toBeTruthy());

    const redisPwd = await screen.findByLabelText('Redis ACL 新密码') as HTMLInputElement;
    expect(redisPwd.autocomplete).toBe('new-password');
    fireEvent.change(redisPwd, { target: { value: 'RedisAcl#99' } });
    fireEvent.click(await screen.findByRole('button', { name: /预览 ACL 变更命令/ }));
    await waitFor(() => expect(screen.getByLabelText('脱敏权限 DDL 预览')).toBeTruthy());

    const redisPreviewCalls = call.mock.calls.filter(([m]) => m === 'db.admin.previewGrantDDL');
    const lastRedisPreview = redisPreviewCalls[redisPreviewCalls.length - 1]?.[1] as { change: Record<string, unknown> };
    expect(JSON.stringify(lastRedisPreview)).not.toContain('RedisAcl#99');
    expect(lastRedisPreview.change).toMatchObject({ action: 'redis_acl_set', principalName: 'app_cache', hasPassword: true });

    fireEvent.click(screen.getByRole('button', { name: /确认应用权限变更/ }));
    await waitFor(() => {
      const redisApplyCalls = call.mock.calls.filter(([m]) => m === 'db.admin.applyGrantDDL');
      expect(redisApplyCalls.length).toBeGreaterThanOrEqual(2);
      const lastApply = redisApplyCalls[redisApplyCalls.length - 1]?.[1] as { password?: string; confirmed?: boolean; change: Record<string, unknown> };
      expect(lastApply.password).toBe('RedisAcl#99');
      expect(lastApply.confirmed).toBe(true);
      expect('password' in lastApply.change).toBe(false);
    });
  }, 15_000);

  it('防御性兜底后端空切片 JSON null（grants/statements/warnings 为 null 时不白屏崩溃）', async () => {
    const { api } = createMockBridge({
      'db.admin.listUsers': () => ({ engine: 'mysql', users: [{ name: 'empty_user', host: '%', kind: 'user' }] }),
      'db.admin.listRoles': () => ({ engine: 'mysql', roles: [] }),
      'db.admin.inspectGrants': () => ({
        principal: { name: 'empty_user', host: '%', kind: 'user' },
        grants: null,
        availablePrivileges: ['SELECT'],
      }),
      'db.admin.previewGrantDDL': () => ({
        statements: null,
        warnings: null,
        destructive: false,
      }),
    });

    render(<DbUserAdminPane api={api} connections={[devMysqlConn]} defaultConnectionId={devMysqlConn.id} />);
    await waitFor(() => expect(screen.getByText('当前未检测到显式授予的权限记录。')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /预览授予 DDL/ }));
    await waitFor(() => expect(screen.getByLabelText('脱敏权限 DDL 预览').textContent).toContain('后端未返回可执行语句'));
  });
});

describe('Phase 3 模块 5：异步全局搜索与工作台全线入口解锁', () => {
  it('全局搜索支持实时消费流式命中、点击停止中止搜索，以及在工作台通过 Ctrl+Shift+F、menu.action 与命中直达网格/Redis', async () => {
    const { api, call, emit } = createMockBridge({
      'db.search.start': () => ({ searchId: 'search-p3-1' }),
      'db.search.cancel': () => ({ cancelled: true }),
    });

    // A. 独立测试中止搜索
    const onJump = vi.fn();
    const { unmount } = render(
      <DbGlobalSearchPane api={api} connections={[devMysqlConn, redisConn]} onJumpToHit={onJump} />,
    );
    fireEvent.change(screen.getByLabelText('全局搜索关键词'), { target: { value: 'alice' } });
    fireEvent.click(screen.getByRole('button', { name: /开始搜索/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.search.start', expect.objectContaining({
      query: 'alice',
      scope: 'both',
      matchMode: 'contains',
    })));

    fireEvent.click(screen.getByRole('button', { name: /停止搜索/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.search.cancel', { searchId: 'search-p3-1' }));
    unmount();

    // B. 完整 DatabaseWorkspace 集成：Ctrl+Shift+F + 流式命中直达数据网格（带 primaryKey 过滤）与 Redis Key + menu.action 真实入口
    const { rerender } = render(
      <DatabaseWorkspace
        api={api}
        hosts={[hostOps]}
        visible
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onFocusHostOverview={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText(devMysqlConn.name)).toBeTruthy());

    // 按 Ctrl+Shift+F 打开全局搜索页签
    fireEvent.keyDown(window, { key: 'F', ctrlKey: true, shiftKey: true });
    await waitFor(() => expect(screen.getByLabelText('全局搜索关键词')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('全局搜索关键词'), { target: { value: 'alice' } });
    fireEvent.click(screen.getByRole('button', { name: /开始搜索/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.search.start', expect.any(Object)));

    // 流式推送数据行命中（含 primaryKey）与 Redis Key 命中
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.search.hit',
        seq: 1,
        data: {
          searchId: 'search-p3-1',
          connectionId: devMysqlConn.id,
          connectionName: devMysqlConn.name,
          engine: 'mysql',
          database: 'shop',
          hitKind: 'data',
          objectKind: 'table',
          objectName: 'users',
          columnName: 'full_name',
          snippet: 'Alice Chen',
          primaryKey: { id: 42 },
        },
      });
      emit({
        v: 1,
        type: 'event',
        topic: 'db.search.hit',
        seq: 2,
        data: {
          searchId: 'search-p3-1',
          connectionId: redisConn.id,
          connectionName: redisConn.name,
          engine: 'redis',
          database: '0',
          hitKind: 'redis_key',
          objectKind: 'redis_key',
          objectName: 'session:alice',
          snippet: '{"user":"alice"}',
        },
      });
      emit({
        v: 1,
        type: 'event',
        topic: 'db.search.done',
        seq: 3,
        data: {
          searchId: 'search-p3-1',
          status: 'succeeded',
          totalHits: 2,
          scannedConnections: 2,
          scannedObjects: 12,
          elapsedMs: 30,
        },
      });
    });

    await waitFor(() => expect(screen.getByText('PK: id=42')).toBeTruthy());

    // 点击数据行命中 → 直达目标表数据网格并自动附带 primaryKey 过滤条件调用 db.data.browse
    fireEvent.click(screen.getByRole('button', { name: /shop\.users.*PK: id=42/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      table: 'users',
      filters: [{ column: 'id', operator: 'eq', value: 42 }],
    })));

    // 切回全局搜索标签并点击 Redis Key 命中 → 直达 Redis Key 编辑器
    fireEvent.click(screen.getByRole('tab', { name: /全局搜索/ }));
    fireEvent.click(screen.getByRole('button', { name: /session:alice/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.getKey', expect.objectContaining({
      key: 'session:alice',
      db: 0,
    })));

    // 验证 menu.action 全部 Phase 3 入口不再弹占位框，直接打开真实工作台页签
    rerender(
      <DatabaseWorkspace
        api={api}
        hosts={[hostOps]}
        visible
        request={{ kind: 'menu_action', action: 'db_schema_sync', nonce: 1 }}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onFocusHostOverview={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('结构同步 (Schema Diff)')).toBeTruthy());
    expect(screen.queryByText(/规划）/)).toBeNull();

    // 验证左侧「方案」页签一键运行保存的 transfer 方案
    fireEvent.click(screen.getByRole('tab', { name: '方案' }));
    await waitFor(() => expect(screen.getByText(transferProfile.name)).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: `运行方案 ${transferProfile.name}` }));
    await waitFor(() => expect(screen.getByText(/已加载数据传输方案/)).toBeTruthy());
  }, 20_000);
});
