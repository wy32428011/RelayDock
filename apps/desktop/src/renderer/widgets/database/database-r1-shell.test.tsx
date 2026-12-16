import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbCloudPreset,
  DbConnection,
  DbDataBrowseResult,
  DbGroup,
  DbMonitorMetricsEventData,
  DbMonitorSlowQueriesResult,
  DbObjectSummary,
  DbSessionSummary,
  DbTableInspect,
  Host,
} from '@relaydock/protocol';
import { ConnectionModal } from './connection-modal';
import { DatabaseWorkspace } from './index';
import { DbInfoInspector } from './info-inspector';
import { ShortcutsModal } from './modals';
import { DbServerMonitorPane } from './monitor';
import {
  DB_SESSION_MAX_SQL_BYTES,
  DB_SESSION_STORAGE_KEY,
  loadWorkspaceSession,
  saveWorkspaceSession,
  useDbStore,
} from './store';
import { cleanConnectionDraftForRpc, DEFAULT_DRIVER_CATALOG } from './utils';

const sampleHost: Host = {
  id: 'host-r1-1',
  name: '生产华东节点',
  address: '10.10.0.15',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:r1-host-fp',
  credentialReady: true,
};

const sampleGroup: DbGroup = {
  id: 'grp-r1-1',
  name: '核心业务组',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const prodMysqlConn: DbConnection = {
  id: 'conn-r1-mysql',
  name: '订单主库 MySQL',
  engine: 'mysql',
  envTag: 'prod',
  color: '#dc2626',
  readOnly: false,
  safeMode: true,
  host: '10.10.0.15',
  port: 3306,
  databaseName: 'shop',
  username: 'app_admin',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: sampleHost.id,
  tlsMode: 'required',
  proxy: {
    enabled: true,
    scheme: 'socks5h',
    host: 'proxy.internal.local',
    port: 1080,
    username: 'proxy_user',
    hasPassword: true,
  },
  hideSystemDatabases: true,
  options: {
    databaseWhitelist: ['shop', 'billing'],
    databaseBlacklist: ['temp_sandbox'],
  },
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleSession: DbSessionSummary = {
  sessionId: 'sess-r1-1',
  connectionId: prodMysqlConn.id,
  connectionName: prodMysqlConn.name,
  engine: 'mysql',
  databaseName: 'shop',
  readOnly: false,
  state: 'connected',
  inTransaction: false,
  serverVersion: '8.0.40',
  capabilities: {
    transactions: true,
    savepoints: true,
    schemas: false,
    views: true,
    materializedViews: false,
    routines: true,
    triggers: true,
    events: true,
    sequences: false,
    explain: true,
    killQuery: true,
    serverMonitor: true,
    userAdmin: true,
    inlineEdit: true,
    ddlDesign: true,
    nosqlDocument: false,
    nosqlKeyValue: false,
    supportsReadOnly: true,
  },
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const sampleTables: DbObjectSummary[] = [
  {
    kind: 'table',
    name: 'orders',
    engine: 'InnoDB',
    rowCountEstimate: 12000,
    dataBytes: 2048 * 1024,
    indexBytes: 512 * 1024,
    collation: 'utf8mb4_0900_ai_ci',
    comment: '核心订单表',
    createdAt: '2026-10-01T08:00:00Z',
    updatedAt: '2026-12-15T12:30:00Z',
  },
  {
    kind: 'table',
    name: 'customers',
    engine: 'InnoDB',
    rowCountEstimate: 3500,
    dataBytes: 512 * 1024,
    indexBytes: 128 * 1024,
    collation: 'utf8mb4_0900_ai_ci',
    comment: '客户资料表',
    createdAt: '2026-09-12T06:00:00Z',
    updatedAt: '2026-12-14T10:00:00Z',
  },
];

const ordersInspect: DbTableInspect = {
  database: 'shop',
  kind: 'table',
  name: 'orders',
  storageEngine: 'InnoDB',
  charset: 'utf8mb4',
  collation: 'utf8mb4_0900_ai_ci',
  comment: '核心订单表',
  rowCountEstimate: 12000,
  dataBytes: 2048 * 1024,
  indexBytes: 512 * 1024,
  autoIncrement: 10001,
  columns: [
    { name: 'id', type: 'bigint', nullable: false, primaryKey: true, autoIncrement: true },
    { name: 'customer_id', type: 'bigint', nullable: false },
    { name: 'amount', type: 'decimal(10,2)', nullable: false },
  ],
  primaryKey: ['id'],
  indexes: [
    { name: 'PRIMARY', columns: ['id'], primary: true, unique: true, method: 'BTREE' },
    { name: 'idx_orders_customer', columns: ['customer_id'], unique: false, method: 'BTREE' },
  ],
  foreignKeys: [
    {
      name: 'fk_orders_customer',
      columns: ['customer_id'],
      refTable: 'customers',
      refColumns: ['id'],
      onDelete: 'RESTRICT',
      onUpdate: 'CASCADE',
    },
  ],
  checks: [],
  triggers: [
    {
      name: 'trg_orders_audit',
      timing: 'AFTER',
      event: 'INSERT',
      enabled: true,
      statement: 'INSERT INTO audit_log(order_id) VALUES (NEW.id);',
    },
  ],
};

const customersInspect: DbTableInspect = {
  database: 'shop',
  kind: 'table',
  name: 'customers',
  storageEngine: 'InnoDB',
  columns: [
    { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
    { name: 'name', type: 'varchar(128)', nullable: false },
  ],
  primaryKey: ['id'],
  indexes: [{ name: 'PRIMARY', columns: ['id'], primary: true, unique: true }],
  foreignKeys: [],
  checks: [],
  triggers: [],
};

const cloudPresetsFixture: DbCloudPreset[] = [
  {
    id: 'aliyun-rds-mysql',
    provider: '阿里云',
    label: '阿里云 RDS MySQL',
    engine: 'mysql',
    defaultPort: 3306,
    tlsMode: 'preferred',
    defaultUsername: 'rds_admin',
    description: '阿里云 RDS MySQL 托管实例',
    options: { mysql: { charset: 'utf8mb4', timezone: '+08:00' } },
  },
  {
    id: 'aws-aurora-pg',
    provider: 'AWS',
    label: 'AWS Aurora PostgreSQL',
    engine: 'postgresql',
    defaultPort: 5432,
    tlsMode: 'verify-full',
    defaultUsername: 'aurora_pg',
    description: 'AWS Aurora PostgreSQL 严格 TLS 预设',
    options: { postgresql: { schema: 'public' } },
  },
];

const slowQueriesFixture: DbMonitorSlowQueriesResult = {
  source: 'performance_schema',
  collectedAt: '2026-12-16T09:00:00Z',
  items: [
    {
      digestSql: 'SELECT * FROM orders WHERE customer_id = ? ORDER BY created_at DESC',
      sampleSql: 'SELECT * FROM orders WHERE customer_id = 42 ORDER BY created_at DESC',
      schema: 'shop',
      count: 185,
      totalTimeMs: 42500,
      avgTimeMs: 229.7,
      maxTimeMs: 1450,
      rowsExaminedAvg: 9800,
      rowsSentAvg: 25,
      lastSeenAt: '2026-12-16T08:59:50Z',
    },
  ],
};

function createMockBridge(overrides: Record<string, (params?: unknown) => unknown> = {}) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params?: unknown) => {
    if (method in overrides) return overrides[method](params);
    switch (method) {
      case 'db.driver.catalog':
        return { drivers: DEFAULT_DRIVER_CATALOG };
      case 'db.connection.presets':
        return { presets: cloudPresetsFixture };
      case 'db.group.list':
        return [sampleGroup];
      case 'db.connection.list':
        return [prodMysqlConn];
      case 'db.session.list':
        return [sampleSession];
      case 'db.session.open':
        return sampleSession;
      case 'db.favorites.list':
      case 'db.query.saved.list':
      case 'db.query.snippet.list':
      case 'db.query.history.list':
      case 'db.job.list':
        return [];
      case 'db.profile.list':
        return { profiles: [] };
      case 'db.model.list':
        return { models: [] };
      case 'db.bi.dashboard.list':
        return { dashboards: [] };
      case 'db.automation.batch.list':
        return { batches: [] };
      case 'db.meta.listObjects': {
        const p = params as { kind?: string };
        if (p?.kind === 'database') {
          return { items: [{ kind: 'database', name: 'shop' }] };
        }
        return { items: sampleTables };
      }
      case 'db.meta.inspectObject': {
        const p = params as { name?: string };
        return p?.name === 'customers' ? customersInspect : ordersInspect;
      }
      case 'db.meta.getDDL':
        return {
          ddl: 'CREATE TABLE `orders` (\n  `id` BIGINT PRIMARY KEY,\n  `customer_id` BIGINT NOT NULL\n);',
        };
      case 'db.data.browse': {
        const p = params as { table?: string };
        const res: DbDataBrowseResult = p?.table === 'customers'
          ? {
              database: 'shop',
              table: 'customers',
              columns: [
                { name: 'id', dbType: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
                { name: 'name', dbType: 'varchar', canonicalType: 'string', nullable: false },
              ],
              rows: [[42, '星河科技']],
              totalRows: 1,
              offset: 0,
              limit: 100,
              hasMore: false,
              elapsedMs: 4,
              editable: true,
              primaryKey: ['id'],
            }
          : {
              database: 'shop',
              table: 'orders',
              columns: [
                { name: 'id', dbType: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
                { name: 'customer_id', dbType: 'bigint', canonicalType: 'int', nullable: false },
                { name: 'amount', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
              ],
              rows: [[1001, 42, '199.00']],
              totalRows: 1,
              offset: 0,
              limit: 100,
              hasMore: false,
              elapsedMs: 6,
              editable: true,
              primaryKey: ['id'],
            };
        return res;
      }
      case 'db.meta.truncateTable':
      case 'db.meta.dropObject':
        return { ok: true };
      case 'db.job.start':
        return { jobId: 'dbjob-batch-1' };
      case 'db.monitor.subscribe':
        return {
          subscriptionId: 'sub-r1-1',
          sessionId: sampleSession.sessionId,
          capabilities: {
            realtimeMetrics: true,
            processList: true,
            killQuery: true,
            killConnection: true,
            variables: true,
            locks: true,
          },
        };
      case 'db.monitor.unsubscribe':
        return { ok: true };
      case 'db.monitor.variables':
        return { variables: [], configPathHint: '/etc/mysql/my.cnf' };
      case 'db.monitor.slowQueries':
        return slowQueriesFixture;
      case 'clipboard.write':
        return { ok: true };
      default:
        return {};
    }
  });

  const api: Bridge = {
    call: call as unknown as Bridge['call'],
    subscribe: (listener) => {
      listeners.add(listener as (event: CoreEvent) => void);
      return () => { listeners.delete(listener as (event: CoreEvent) => void); };
    },
  };

  const emit = (event: CoreEvent) => {
    for (const fn of listeners) fn(event);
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
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => ({ length: 0, item: () => null, [Symbol.iterator]: function* () {} } as unknown as DOMRectList);
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
});

beforeEach(() => {
  useDbStore.getState().reset();
});

afterEach(() => {
  cleanup();
});

describe('Wave R1 ConnectionModal：云厂商预设、单连接代理（独立密码通道）、库过滤与 HTTP 隧道扩展', () => {
  it('加载 db.connection.presets 并一键套用云厂商预设，保存时 proxyPassword 走顶层字段且 connection.proxy 零明文密码', async () => {
    const savedConn: DbConnection = { ...prodMysqlConn, id: 'conn-new-1', name: 'AWS Aurora PostgreSQL' };
    const { api, call } = createMockBridge({
      'db.connection.save': () => savedConn,
    });
    const onSaved = vi.fn();

    render(
      <ConnectionModal
        api={api}
        hosts={[sampleHost]}
        groups={[sampleGroup]}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.connection.presets', {}));
    const awsPresetBtn = await screen.findByRole('button', { name: /AWS Aurora PostgreSQL/ });
    fireEvent.click(awsPresetBtn);

    // 预设应自动填充引擎、端口 5432、用户名与 cloudPreset
    expect((screen.getByLabelText('端口') as HTMLInputElement).value).toBe('5432');
    expect((screen.getByLabelText('用户名') as HTMLInputElement).value).toBe('aurora_pg');

    // 切换到「HTTP 隧道」填写 ntunnel 扩展字段
    fireEvent.click(screen.getByRole('tab', { name: 'HTTP 隧道' }));
    fireEvent.change(screen.getByLabelText('HTTP 隧道 URL'), { target: { value: 'https://gw.example.com/ntunnel.php' } });
    fireEvent.change(screen.getByLabelText('HTTP 隧道脚本类型'), { target: { value: 'jsp' } });
    fireEvent.change(screen.getByLabelText('HTTP 隧道编码'), { target: { value: 'GBK' } });
    fireEvent.click(screen.getByLabelText('启用 Base64 编码传输'));

    // 切换到「高级与代理」配置单连接代理、代理密码与库可见性过滤
    fireEvent.click(screen.getByRole('tab', { name: '高级与代理' }));
    fireEvent.click(screen.getByLabelText('启用单连接代理'));
    fireEvent.change(screen.getByLabelText('代理协议'), { target: { value: 'socks5h' } });
    fireEvent.change(screen.getByLabelText('代理主机'), { target: { value: '127.0.0.1' } });
    fireEvent.change(screen.getByLabelText('代理端口'), { target: { value: '1080' } });
    fireEvent.change(screen.getByLabelText('代理用户名'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('代理密码'), { target: { value: 'top-secret-proxy-pass' } });

    fireEvent.click(screen.getByLabelText('隐藏系统数据库'));
    fireEvent.change(screen.getByLabelText('包含数据库列表（白名单）'), { target: { value: 'app_main, analytics\napp_main' } });
    fireEvent.change(screen.getByLabelText('排除数据库列表（黑名单）'), { target: { value: 'temp_db' } });

    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(savedConn));
    const saveCall = call.mock.calls.find(([m]) => m === 'db.connection.save');
    expect(saveCall).toBeTruthy();
    const saveParams = saveCall![1] as {
      proxyPassword?: string;
      clearProxyPassword?: boolean;
      connection: Record<string, unknown>;
    };

    // proxyPassword 必须仅存在于顶层，绝不进入 connection.proxy
    expect(saveParams.proxyPassword).toBe('top-secret-proxy-pass');
    expect(saveParams.clearProxyPassword).toBeUndefined();
    const connPayload = saveParams.connection;
    expect(connPayload.cloudPreset).toBe('aws-aurora-pg');
    expect(connPayload.hideSystemDatabases).toBe(true);
    expect(connPayload.tlsMode).toBe('verify-full');
    expect(connPayload.proxy).toEqual({
      enabled: true,
      scheme: 'socks5h',
      host: '127.0.0.1',
      port: 1080,
      username: 'alice',
    });
    expect('password' in (connPayload.proxy as Record<string, unknown>)).toBe(false);
    expect('hasPassword' in (connPayload.proxy as Record<string, unknown>)).toBe(false);
    expect(connPayload.httpTunnel).toMatchObject({
      url: 'https://gw.example.com/ntunnel.php',
      scriptType: 'jsp',
      encoding: 'GBK',
      useBase64: true,
    });
    expect(connPayload.options).toMatchObject({
      databaseWhitelist: ['app_main', 'analytics'],
      databaseBlacklist: ['temp_db'],
    });
  });

  it('编辑已有连接时显示已保存代理密码徽标，勾选清除后发送顶层 clearProxyPassword 且与 proxyPassword 互斥', async () => {
    const { api, call } = createMockBridge({
      'db.connection.save': () => prodMysqlConn,
    });
    const onSaved = vi.fn();

    render(
      <ConnectionModal
        api={api}
        hosts={[sampleHost]}
        groups={[sampleGroup]}
        existing={prodMysqlConn}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '高级与代理' }));
    expect(screen.getByText('已保存代理密码')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('清除已保存代理密码'));
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const saveParams = call.mock.calls.find(([m]) => m === 'db.connection.save')![1] as {
      proxyPassword?: string;
      clearProxyPassword?: boolean;
      connection: { proxy?: Record<string, unknown> };
    };
    expect(saveParams.clearProxyPassword).toBe(true);
    expect(saveParams.proxyPassword).toBeUndefined();
    expect(saveParams.connection.proxy?.hasPassword).toBeUndefined();
  });

  it('回归修复 (#158)：未填 DB 密码时透传 rememberPassword: false 支持代理会话槽，清空黑白名单透传 options: {}，且快捷键弹窗展示 Console 入口', async () => {
    // 1. 直接验证 cleanConnectionDraftForRpc 透传 rememberPassword: false 与空 options: {}
    const directCleaned = cleanConnectionDraftForRpc({
      id: prodMysqlConn.id,
      name: '仅改代理密码',
      engine: 'sqlite',
      transportMode: 'direct',
      rememberPassword: false,
      proxy: { enabled: true, scheme: 'http', host: '127.0.0.1', port: 8080 },
      options: { databaseWhitelist: [], databaseBlacklist: [] },
    });
    expect(directCleaned.rememberPassword).toBe(false);
    expect(directCleaned.options).toEqual({});

    // 2. 通过 ConnectionModal 编辑已有连接：仅修改代理密码并取消勾选「记住代理凭据」、同时清空黑白名单
    const { api, call } = createMockBridge({
      'db.connection.save': () => prodMysqlConn,
    });
    const onSaved = vi.fn();

    render(
      <ConnectionModal
        api={api}
        hosts={[sampleHost]}
        groups={[sampleGroup]}
        existing={prodMysqlConn}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '高级与代理' }));
    fireEvent.change(screen.getByLabelText('代理密码'), { target: { value: 'session-only-proxy-secret' } });
    fireEvent.click(screen.getByLabelText('记住代理凭据到系统凭据库'));
    fireEvent.change(screen.getByLabelText('包含数据库列表（白名单）'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('排除数据库列表（黑名单）'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    const saveParams = call.mock.calls.find(([m]) => m === 'db.connection.save')![1] as {
      proxyPassword?: string;
      connection: { rememberPassword?: boolean; password?: string; options?: Record<string, unknown> };
    };
    expect(saveParams.proxyPassword).toBe('session-only-proxy-secret');
    expect(saveParams.connection.password).toBeUndefined();
    expect(saveParams.connection.rememberPassword).toBe(false);
    expect(saveParams.connection.options).toEqual({});

    cleanup();

    // 3. 验证 ShortcutsModal 展示 F6 / Ctrl + Shift + K 命令行界面快捷键
    render(<ShortcutsModal onCancel={() => {}} />);
    expect(screen.getByText('F6 / Ctrl + Shift + K')).toBeTruthy();
    expect(screen.getByText(/命令行界面 \(Console\)/)).toBeTruthy();
  });
});

describe('Wave R1 工作区会话持久化（relaydock.db.session.v1）', () => {
  it('保存与恢复非敏感状态，忽略损坏 JSON，拒绝持久化 >128 KiB SQL 草稿与敏感字段', () => {
    const hugeSql = 'SELECT ' + 'A'.repeat(DB_SESSION_MAX_SQL_BYTES + 2048);
    useDbStore.setState({
      tabs: [
        {
          id: 'query:conn-r1-mysql:1',
          kind: 'query',
          title: '普通查询',
          connectionId: prodMysqlConn.id,
          database: 'shop',
          sessionId: 'ephemeral-session-should-not-persist',
          sql: 'SELECT 1;',
          dirty: true,
        },
        {
          id: 'query:conn-r1-mysql:2',
          kind: 'query',
          title: '超大草稿查询',
          connectionId: prodMysqlConn.id,
          database: 'shop',
          sql: hugeSql,
          dirty: true,
        },
        {
          id: 'table:conn-deleted:orders',
          kind: 'table',
          title: '失效连接表',
          connectionId: 'conn-does-not-exist',
          table: 'orders',
          objectKind: 'table',
        },
        {
          id: 'console:conn-r1-mysql:shop:1',
          kind: 'console',
          title: 'Console · shop',
          connectionId: prodMysqlConn.id,
          database: 'shop',
          sessionId: 'secret-sess-id',
        },
      ],
      activeTabId: 'query:conn-r1-mysql:1',
      splitMode: 'split-h',
      secondaryTabId: 'console:conn-r1-mysql:shop:1',
      sidebarOpen: false,
      sidebarWidth: 320,
      bottomDockOpen: true,
      bottomDockHeight: 260,
      expandedNodes: { 'conn-r1-mysql': true },
      overviewViewMode: 'icons',
      rightInspectorOpen: false,
      rightInspectorWidth: 360,
    });

    expect(saveWorkspaceSession()).toBe(true);
    const rawStored = window.localStorage.getItem(DB_SESSION_STORAGE_KEY);
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain('ephemeral-session-should-not-persist');
    expect(rawStored).not.toContain('secret-sess-id');
    expect(rawStored!.length).toBeLessThan(DB_SESSION_MAX_SQL_BYTES);

    const restored = loadWorkspaceSession(new Set([prodMysqlConn.id]));
    expect(restored).not.toBeNull();
    expect(restored!.tabs.map((t) => t.id)).toEqual([
      'query:conn-r1-mysql:1',
      'query:conn-r1-mysql:2',
      'console:conn-r1-mysql:shop:1',
    ]);
    const normalQuery = restored!.tabs.find((t) => t.id === 'query:conn-r1-mysql:1');
    const hugeQuery = restored!.tabs.find((t) => t.id === 'query:conn-r1-mysql:2');
    expect(normalQuery?.kind === 'query' ? normalQuery.sql : '').toBe('SELECT 1;');
    expect(hugeQuery?.kind === 'query' ? hugeQuery.sql : 'NON_EMPTY').toBe('');
    expect(restored!.overviewViewMode).toBe('icons');
    expect(restored!.rightInspectorOpen).toBe(false);
    expect(restored!.rightInspectorWidth).toBe(360);
    expect(restored!.splitMode).toBe('split-h');

    // 损坏 JSON 容错
    window.localStorage.setItem(DB_SESSION_STORAGE_KEY, '{corrupt-json');
    expect(loadWorkspaceSession(new Set([prodMysqlConn.id]))).toBeNull();
  });
});

describe('Wave R1 右侧对象信息面板（DbInfoInspector）', () => {
  it('展示常规属性、懒加载 DDL、索引/外键/触发器以及只读前 10 行数据预览', async () => {
    const { api, call } = createMockBridge();

    render(
      <DbInfoInspector
        api={api}
        width={300}
        connection={prodMysqlConn}
        session={sampleSession}
        selectedNode={{
          nodeType: 'object',
          connectionId: prodMysqlConn.id,
          database: 'shop',
          kind: 'table',
          name: 'orders',
        }}
        objectSummary={sampleTables[0]}
        inspectedObject={ordersInspect}
        linkedHost={sampleHost}
        onClose={() => {}}
        onEnsureSession={async () => sampleSession}
      />,
    );

    const panel = screen.getByRole('complementary', { name: '对象信息面板' });
    expect(within(panel).getAllByText('orders').length).toBeGreaterThanOrEqual(2);
    expect(within(panel).getByText('InnoDB')).toBeTruthy();
    expect(within(panel).getByText('核心订单表')).toBeTruthy();

    // 切换到 DDL 页签 -> 调用 db.meta.getDDL
    fireEvent.click(within(panel).getByRole('tab', { name: 'DDL' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.getDDL', expect.objectContaining({
      connectionId: prodMysqlConn.id,
      name: 'orders',
      kind: 'table',
    })));
    expect(await within(panel).findByText(/CREATE TABLE `orders`/)).toBeTruthy();

    // 索引 / 外键 / 触发器
    fireEvent.click(within(panel).getByRole('tab', { name: /索引/ }));
    expect(within(panel).getByText('idx_orders_customer')).toBeTruthy();

    fireEvent.click(within(panel).getByRole('tab', { name: /外键/ }));
    expect(within(panel).getByText('fk_orders_customer')).toBeTruthy();

    fireEvent.click(within(panel).getByRole('tab', { name: /触发器/ }));
    expect(within(panel).getByText('trg_orders_audit')).toBeTruthy();

    // 数据预览 -> 调用 db.data.browse (limit: 10)
    fireEvent.click(within(panel).getByRole('tab', { name: '数据预览' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      sessionId: sampleSession.sessionId,
      table: 'orders',
      limit: 10,
      offset: 0,
    })));
    expect(await within(panel).findByText('199.00')).toBeTruthy();
  });
});

describe('Wave R1 服务器监控：慢查询分析与复制延迟告警高亮', () => {
  it('展示复制延迟严重告警并支持切换慢查询分析、筛选阈值及发送到 SQL 编辑器', async () => {
    const { api, call, emit } = createMockBridge();
    const onOpenSql = vi.fn();

    render(
      <DbServerMonitorPane
        api={api}
        connections={[prodMysqlConn]}
        hosts={[sampleHost]}
        defaultConnectionId={prodMysqlConn.id}
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onOpenSqlInEditor={onOpenSql}
      />,
    );

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.subscribe', expect.objectContaining({
      connectionId: prodMysqlConn.id,
    })));

    // 推送含高复制延迟（45s）的监控事件
    const sampleMetric: DbMonitorMetricsEventData = {
      subscriptionId: 'sub-r1-1',
      connectionId: prodMysqlConn.id,
      engine: 'mysql',
      collectedAt: '2026-12-16T09:05:00Z',
      connectionsActive: 38,
      connectionsMax: 200,
      qps: 410.5,
      tps: 82.1,
      slowQueries: 7,
      replicationLagSec: 45,
      uptimeSec: 7200,
    };
    act(() => {
      emit({ v: 1, type: 'event', topic: 'db.monitor.metrics', data: sampleMetric });
    });

    const lagCard = await screen.findByTestId('monitor-replication-lag-kpi');
    expect(lagCard.className).toContain('is-danger');
    expect(within(lagCard).getByText('45 s')).toBeTruthy();
    expect(within(lagCard).getByText('严重延迟')).toBeTruthy();

    // 切换到「慢查询分析」页签
    fireEvent.click(screen.getByRole('tab', { name: /慢查询分析/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.slowQueries', {
      connectionId: prodMysqlConn.id,
      limit: 50,
      minDurationMs: 0,
    }));

    expect(await screen.findByText('数据源：performance_schema')).toBeTruthy();
    expect(screen.getByText(/SELECT \* FROM orders WHERE customer_id = \?/)).toBeTruthy();

    // 点击快捷阈值 >=500ms 重新查询
    fireEvent.click(screen.getByRole('button', { name: '≥500ms' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.slowQueries', {
      connectionId: prodMysqlConn.id,
      limit: 50,
      minDurationMs: 500,
    }));

    // 点击「到编辑器」回调发送 sampleSql
    fireEvent.click(screen.getByRole('button', { name: '到编辑器' }));
    expect(onOpenSql).toHaveBeenCalledWith(
      prodMysqlConn.id,
      'SELECT * FROM orders WHERE customer_id = 42 ORDER BY created_at DESC',
    );
  });
});

describe('Wave R1 DatabaseWorkspace 集成：概览三视图与批量操作、Console 入口、连接色彩、右侧信息面板与外键跳转', () => {
  it('支持概览三视图切换、多选批量清空、Console 终端打开、连接色标与右侧信息面板联动', async () => {
    const { api, call } = createMockBridge();

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    const explorer = screen.getByRole('complementary', { name: '数据库对象资源管理器' });
    const connBtn = await within(explorer).findByText('订单主库 MySQL');
    fireEvent.doubleClick(connBtn);
    const dbBtn = await within(explorer).findByText('shop');
    fireEvent.click(dbBtn);
    const tableCatBtn = await within(explorer).findByText('表');
    fireEvent.click(tableCatBtn);

    // 1. 验证概览详细信息视图与底部摘要栏
    expect(await screen.findByRole('table', { name: '对象详细信息视图' })).toBeTruthy();
    const statusbar = screen.getByLabelText('对象概览摘要状态栏');
    expect(statusbar.textContent).toContain('15,500'); // 12,000 + 3,500

    // 2. 切换「大图标」与「列表」视图
    const viewGroup = screen.getByRole('group', { name: '概览视图模式' });
    fireEvent.click(within(viewGroup).getByRole('button', { name: '大图标' }));
    expect(await screen.findByRole('list', { name: '对象大图标视图' })).toBeTruthy();
    expect(useDbStore.getState().overviewViewMode).toBe('icons');

    fireEvent.click(within(viewGroup).getByRole('button', { name: '列表' }));
    expect(await screen.findByRole('list', { name: '对象列表视图' })).toBeTruthy();
    expect(useDbStore.getState().overviewViewMode).toBe('list');

    // 3. 多选两张表并执行批量清空（强制二次确认）
    fireEvent.click(screen.getByLabelText('选择对象 orders'));
    fireEvent.click(screen.getByLabelText('选择对象 customers'));
    const batchBar = await screen.findByRole('region', { name: '对象批量操作栏' });
    expect(within(batchBar).getByText('已选 2 项')).toBeTruthy();

    fireEvent.click(within(batchBar).getByRole('button', { name: '批量清空表' }));
    expect(await screen.findByRole('heading', { name: '批量清空数据表（2 张表）' })).toBeTruthy();
    fireEvent.click(screen.getByLabelText('确认执行批量高危操作'));
    fireEvent.click(screen.getByRole('button', { name: '确认批量清空' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.truncateTable', expect.objectContaining({
      connectionId: prodMysqlConn.id,
      name: 'orders',
      confirmed: true,
    })));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.truncateTable', expect.objectContaining({
      connectionId: prodMysqlConn.id,
      name: 'customers',
      confirmed: true,
    })));

    // 4. 验证顶部工具栏与标签页连接色标强化
    const toolbar = screen.getByRole('toolbar', { name: '数据库工具栏' });
    expect(toolbar.className).toContain('has-conn-accent');
    const tablist = screen.getByRole('tablist', { name: '数据库工作区标签' });
    const activeTabEl = within(tablist).getByRole('tab', { selected: true });
    expect(activeTabEl.className).toContain('has-conn-accent');

    // 5. 右侧信息面板折叠与恢复
    const rightInspectorBtn = screen.getByRole('button', { name: '显隐右侧对象信息面板' });
    expect(screen.getByRole('complementary', { name: '对象信息面板' })).toBeTruthy();
    fireEvent.click(rightInspectorBtn);
    expect(screen.queryByRole('complementary', { name: '对象信息面板' })).toBeNull();
    fireEvent.click(rightInspectorBtn);
    expect(screen.getByRole('complementary', { name: '对象信息面板' })).toBeTruthy();

    // 6. 工具栏打开命令行界面 (Console)
    fireEvent.click(within(toolbar).getByRole('button', { name: '命令行' }));
    await waitFor(() => {
      expect(useDbStore.getState().tabs.some((t) => t.kind === 'console')).toBe(true);
    });
  }, 15_000);

  it('在表数据网格中触发外键一键跳转后自动打开目标表并带主键等值筛选', async () => {
    const { api, call } = createMockBridge();

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    const explorer = screen.getByRole('complementary', { name: '数据库对象资源管理器' });
    const connBtn = await within(explorer).findByText('订单主库 MySQL');
    fireEvent.doubleClick(connBtn);
    const dbBtn = await within(explorer).findByText('shop');
    fireEvent.click(dbBtn);
    const tableCatBtn = await within(explorer).findByText('表');
    fireEvent.click(tableCatBtn);

    // 打开 orders 表数据网格
    const detailTable = await screen.findByRole('table', { name: '对象详细信息视图' });
    const ordersRow = within(detailTable).getByText('orders').closest('tr')!;
    fireEvent.click(within(ordersRow).getByRole('button', { name: '打开数据' }));

    // 等待 orders 数据网格加载并点击外键跳转按钮
    const fkJumpBtn = await screen.findByRole('button', { name: /跳转到关联表 customers/ });
    fireEvent.click(fkJumpBtn);

    // 应自动打开 customers 表标签并携带 { column: 'id', operator: 'eq', value: 42 } 筛选条件
    await waitFor(() => {
      const custTab = useDbStore.getState().tabs.find((t) => t.kind === 'table' && t.table === 'customers');
      expect(custTab).toBeTruthy();
      expect(custTab?.kind === 'table' ? custTab.initialFilters : undefined).toEqual([
        { column: 'id', operator: 'eq', value: 42 },
      ]);
    });
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      table: 'customers',
      filters: [{ column: 'id', operator: 'eq', value: 42 }],
    })));
  }, 15_000);

  it('DbInfoInspector 的 inspectObject/getDDL 不携带 sessionId，且跨库数据预览先切到目标库会话', async () => {
    const sessDbA: DbSessionSummary = {
      ...sampleSession,
      sessionId: 'sess-db-a',
      databaseName: 'db_a',
    };
    const sessDbB: DbSessionSummary = {
      ...sampleSession,
      sessionId: 'sess-db-b',
      databaseName: 'db_b',
    };
    const onEnsureSession = vi.fn(async () => sessDbB);
    const { api, call } = createMockBridge({
      'db.meta.inspectObject': () => ({
        ...ordersInspect,
        database: 'db_b',
        name: 'invoices',
      }),
      'db.meta.getDDL': () => ({
        ddl: 'CREATE TABLE `invoices` (`id` BIGINT PRIMARY KEY);',
        dialect: 'mysql',
      }),
      'db.data.browse': () => ({
        database: 'db_b',
        table: 'invoices',
        columns: [
          { name: 'id', dbType: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
          { name: 'code', dbType: 'varchar', canonicalType: 'string', nullable: false },
        ],
        rows: [[901, 'INV-901']],
        totalRows: 1,
        offset: 0,
        limit: 10,
        hasMore: false,
        elapsedMs: 3,
        editable: true,
        primaryKey: ['id'],
      }),
    });

    render(
      <DbInfoInspector
        api={api}
        width={300}
        connection={prodMysqlConn}
        session={sessDbA}
        selectedNode={{
          nodeType: 'object',
          connectionId: prodMysqlConn.id,
          database: 'db_b',
          kind: 'table',
          name: 'invoices',
        }}
        objectSummary={{ kind: 'table', name: 'invoices', engine: 'InnoDB', rowCountEstimate: 12 }}
        onClose={() => {}}
        onEnsureSession={onEnsureSession}
      />,
    );

    const panel = screen.getByRole('complementary', { name: '对象信息面板' });

    // 1. 挂载自动调用 db.meta.inspectObject 且严格不含 sessionId
    await waitFor(() => {
      const inspectCall = call.mock.calls.find(([m]) => m === 'db.meta.inspectObject');
      expect(inspectCall).toBeTruthy();
      expect(inspectCall?.[1]).toEqual({
        connectionId: prodMysqlConn.id,
        database: 'db_b',
        kind: 'table',
        name: 'invoices',
      });
      expect(inspectCall?.[1]).not.toHaveProperty('sessionId');
    });

    // 2. 切换 DDL 页签 -> 调用 db.meta.getDDL 且严格不含 sessionId
    fireEvent.click(within(panel).getByRole('tab', { name: 'DDL' }));
    await waitFor(() => {
      const ddlCall = call.mock.calls.find(([m]) => m === 'db.meta.getDDL');
      expect(ddlCall).toBeTruthy();
      expect(ddlCall?.[1]).toEqual({
        connectionId: prodMysqlConn.id,
        database: 'db_b',
        kind: 'table',
        name: 'invoices',
      });
      expect(ddlCall?.[1]).not.toHaveProperty('sessionId');
    });
    expect(await within(panel).findByText(/CREATE TABLE `invoices`/)).toBeTruthy();

    // 3. 切换数据预览 -> 检测到 session 绑定 db_a != db_b，先调用 onEnsureSession(connId, 'db_b', 'data') 再用 sess-db-b 浏览
    fireEvent.click(within(panel).getByRole('tab', { name: '数据预览' }));
    await waitFor(() => expect(onEnsureSession).toHaveBeenCalledWith(prodMysqlConn.id, 'db_b', 'data'));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      sessionId: 'sess-db-b',
      database: 'db_b',
      table: 'invoices',
      limit: 10,
      offset: 0,
    })));
    expect(await within(panel).findByText('INV-901')).toBeTruthy();
  });

  it('活跃会话绑定 db_a 时打开 db_b 表会请求 db.session.open(db_b) 并在新会话上浏览，且双击树节点去重 inspectObject 且不带 sessionId', async () => {
    const sessDbA: DbSessionSummary = {
      ...sampleSession,
      sessionId: 'sess-db-a',
      databaseName: 'db_a',
    };
    const sessDbB: DbSessionSummary = {
      ...sampleSession,
      sessionId: 'sess-db-b',
      databaseName: 'db_b',
    };

    const { api, call } = createMockBridge({
      'db.session.list': () => [sessDbA],
      'db.session.open': (params) => {
        const p = (params ?? {}) as { databaseName?: string };
        return p.databaseName === 'db_b' ? sessDbB : sessDbA;
      },
      'db.meta.listObjects': (params) => {
        const p = (params ?? {}) as { kind?: string; database?: string };
        if (p.kind === 'database') {
          return {
            items: [
              { kind: 'database', name: 'db_a' },
              { kind: 'database', name: 'db_b' },
            ],
          };
        }
        if (p.database === 'db_b') {
          return {
            items: [{ kind: 'table', name: 'invoices', engine: 'InnoDB', rowCountEstimate: 12 }],
          };
        }
        return { items: sampleTables };
      },
      'db.meta.inspectObject': (params) => {
        const p = (params ?? {}) as { database?: string; name?: string };
        return {
          ...ordersInspect,
          database: p.database ?? 'db_b',
          name: p.name ?? 'invoices',
        };
      },
      'db.data.browse': (params) => {
        const p = (params ?? {}) as { database?: string; table?: string };
        return {
          database: p.database ?? 'db_b',
          table: p.table ?? 'invoices',
          columns: [
            { name: 'id', dbType: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
            { name: 'invoice_no', dbType: 'varchar', canonicalType: 'string', nullable: false },
          ],
          rows: [[701, 'INV-2026-B']],
          totalRows: 1,
          offset: 0,
          limit: 100,
          hasMore: false,
          elapsedMs: 5,
          editable: true,
          primaryKey: ['id'],
        };
      },
    });

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    const explorer = screen.getByRole('complementary', { name: '数据库对象资源管理器' });
    const connBtn = await within(explorer).findByText('订单主库 MySQL');
    // 展开连接并加载数据库列表（初始活跃会话为 sess-db-a / db_a）
    fireEvent.doubleClick(connBtn);
    const dbBBtn = await within(explorer).findByText('db_b');
    fireEvent.click(dbBBtn);

    // 展开 db_b 下的「表」分类
    const dbBItem = dbBBtn.closest('li')!;
    const tableCatBtn = await within(dbBItem).findByText('表');
    fireEvent.click(tableCatBtn);
    const invoicesBtn = (await within(dbBItem).findByText('invoices')).closest('button')!;

    call.mockClear();

    // 模拟真实双击的第一次 click（detail=1）并等待元数据回填，再触发第二次 click（detail=2）验证去重不再发 inspectObject
    fireEvent.click(invoicesBtn, { detail: 1 });
    await waitFor(() => {
      expect(useDbStore.getState().inspectedObject?.name).toBe('invoices');
      expect(call).toHaveBeenCalledWith('db.meta.inspectObject', expect.objectContaining({
        connectionId: prodMysqlConn.id,
        database: 'db_b',
        kind: 'table',
        name: 'invoices',
      }));
    });
    for (const [, params] of call.mock.calls.filter(([m]) => m === 'db.meta.inspectObject')) {
      expect(params).not.toHaveProperty('sessionId');
    }

    call.mockClear();
    fireEvent.click(invoicesBtn, { detail: 2 });
    expect(call.mock.calls.filter(([m]) => m === 'db.meta.inspectObject')).toHaveLength(0);

    // 触发 doubleClick 打开 db_b.invoices 表标签
    fireEvent.doubleClick(invoicesBtn, { detail: 2 });

    // 必须为 db_b 打开新会话，且在该会话上执行 db.data.browse
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.session.open', {
      connectionId: prodMysqlConn.id,
      databaseName: 'db_b',
      purpose: 'data',
    }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      sessionId: 'sess-db-b',
      database: 'db_b',
      table: 'invoices',
    })));
    expect(await screen.findByText('INV-2026-B')).toBeTruthy();

    // 不得在 db_a 会话上浏览 db_b 的表
    const browseCalls = call.mock.calls.filter(([m]) => m === 'db.data.browse');
    expect(browseCalls.some(([, p]) => (p as { sessionId?: string }).sessionId === 'sess-db-a')).toBe(false);

    // 主会话仍保留 db_a，同时 db_b 会话已登记并绑定到 invoices 标签页
    const st = useDbStore.getState();
    expect(st.connSessionMap[prodMysqlConn.id]).toBe('sess-db-a');
    expect(st.sessions['sess-db-b']?.databaseName).toBe('db_b');
    const invTab = st.tabs.find((t) => t.kind === 'table' && t.table === 'invoices');
    expect(invTab && 'sessionId' in invTab ? invTab.sessionId : undefined).toBe('sess-db-b');

    // 所有 db.meta.inspectObject 调用均不携带 sessionId
    const allInspectCalls = call.mock.calls.filter(([m]) => m === 'db.meta.inspectObject');
    expect(allInspectCalls.length).toBeGreaterThanOrEqual(1);
    for (const [, params] of allInspectCalls) {
      expect(params).not.toHaveProperty('sessionId');
    }
  }, 15_000);
});
