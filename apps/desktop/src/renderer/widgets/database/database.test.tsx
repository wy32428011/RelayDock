import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AppEntry,
  Bridge,
  CoreEvent,
  DbConnection,
  DbJobSummary,
  DbSessionSummary,
  Host,
  Settings,
  Task,
} from '@relaydock/protocol';
import { App } from '../../App';
import { RemoveHostDialog } from '../../hosts';
import { HistoryWorkspace } from '../history-workspace';
import { ConnectionModal } from './connection-modal';
import { DbDataGrid } from './data-grid';
import { DatabaseWorkspace } from './index';
import { SqlJobModal } from './modals';
import { DbRedisPane } from './redis-pane';
import { DbSqlEditor } from './sql-editor';
import { useDbStore } from './store';
import { lobPreviewByteLength, sanitizeDefaultFileName } from './utils';

const sampleHost: Host = {
  id: 'host-db-1',
  name: '数据库节点 A',
  address: '10.0.0.10',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:host-db-fingerprint',
  credentialReady: true,
};

const mysqlApp: AppEntry = {
  id: 'mysql',
  label: 'MySQL',
  description: '关系型数据库',
  category: 'database',
  versions: ['8.0.35'],
  params: [],
  platforms: ['ubuntu'],
  supportsOnline: false,
};

const redisApp: AppEntry = {
  id: 'redis',
  label: 'Redis',
  description: '键值缓存',
  category: 'cache',
  versions: ['7.2.3'],
  params: [],
  platforms: ['ubuntu'],
  supportsOnline: false,
};

const defaultSettings: Settings = {
  theme: 'dark',
  connectionTimeoutSeconds: 30,
  retryCount: 2,
  retryIntervalSeconds: 3,
  maxConcurrentHosts: 3,
  cacheLimitMiB: 256,
  repositoryUrl: '',
  updateCheckUrl: '',
  proxyUrl: '',
};

const sampleMysqlConn: DbConnection = {
  id: 'conn-mysql-1',
  name: '生产订单 MySQL',
  engine: 'mysql',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 3306,
  databaseName: 'orders',
  username: 'root',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: sampleHost.id,
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

const sampleRedisConn: DbConnection = {
  id: 'conn-redis-1',
  name: '缓存 Redis',
  engine: 'redis',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 6379,
  username: '',
  authMode: 'password',
  passwordSet: false,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: sampleHost.id,
  tlsMode: 'disabled',
  options: { redis: { db: 0, keySeparator: ':' } },
  sortOrder: 1,
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

const baseCapabilities = {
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
};

const sampleSession: DbSessionSummary = {
  sessionId: 'sess-1',
  connectionId: sampleMysqlConn.id,
  connectionName: sampleMysqlConn.name,
  engine: 'mysql',
  databaseName: 'orders',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '8.0.35',
  capabilities: baseCapabilities,
  createdAt: '2026-12-15T00:00:00Z',
  lastActivityAt: '2026-12-15T00:00:00Z',
};

const sampleDbJob: DbJobSummary = {
  id: 'dbjob-1',
  kind: 'dump_sql',
  sourceConnectionId: sampleMysqlConn.id,
  state: 'running',
  stage: 'exporting_tables',
  percent: 45,
  message: '正在转储表 orders',
  createdAt: '2026-12-15T01:00:00Z',
  updatedAt: '2026-12-15T01:01:00Z',
  seq: 2,
};

function createMockBridge(overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {}) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) {
      return await overrides[method](params);
    }
    switch (method) {
      case 'core.status': return { ready: true, platform: 'linux', arch: 'x64', version: '0.1.17' };
      case 'host.list': return [sampleHost];
      case 'catalog.list': return [mysqlApp, redisApp];
      case 'operation.list': return [];
      case 'settings.get': return defaultSettings;
      case 'update.status': return { status: 'idle', currentVersion: '0.1.17', platform: 'linux', arch: 'x64', repo: '', canInstall: false, message: '' };
      case 'db.group.list': return [];
      case 'db.connection.list': return [sampleMysqlConn, sampleRedisConn];
      case 'db.session.list': return [sampleSession];
      case 'db.favorites.list': return [];
      case 'db.query.saved.list': return [];
      case 'db.query.snippet.list': return [
        { id: 'snip-1', category: 'MySQL', title: '查看前 100 行', engine: 'mysql', description: '快速预览表记录', body: 'SELECT * FROM orders LIMIT 100;', isBuiltin: true, sortOrder: 1, createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z' },
      ];
      case 'db.query.history.list': return [
        { id: 'hist-1', connectionId: sampleMysqlConn.id, connectionName: sampleMysqlConn.name, engine: 'mysql', databaseName: 'orders', sqlPreview: 'SELECT id, title FROM orders;', sqlHash: 'abc', status: 'succeeded', elapsedMs: 12, executedAt: '2026-12-15T01:00:00Z' },
      ];
      case 'db.job.list': return [sampleDbJob];
      case 'db.job.get': return {
        job: sampleDbJob,
        logs: [{ seq: 1, level: 'info', text: '开始转储表 orders', at: '2026-12-15T01:00:05Z' }],
      };
      case 'db.job.cancel': return { ok: true };
      case 'db.meta.listObjects':
        if (params.kind === 'database') return { items: [{ kind: 'database', name: 'orders' }] };
        if (params.kind === 'table') return { items: [{ kind: 'table', name: 'users', database: 'orders', rowCountEstimate: 2 }] };
        return { items: [] };
      case 'db.meta.completionIndex':
        return { connectionId: sampleMysqlConn.id, generatedAt: '2026-12-15T00:00:00Z', schemas: [], tables: [{ name: 'users', kind: 'table', columns: [{ name: 'id', type: 'int', primaryKey: true }, { name: 'email', type: 'varchar' }] }], functions: ['COUNT'] };
      case 'db.meta.inspectObject':
        return {
          database: 'orders',
          name: 'users',
          kind: 'table',
          columns: [
            { name: 'id', type: 'int', nullable: false, primaryKey: true },
            { name: 'email', type: 'varchar(128)', nullable: true },
            { name: 'role_id', type: 'int', nullable: true },
          ],
          primaryKey: ['id'],
          indexes: [{ name: 'PRIMARY', columns: ['id'], unique: true, primary: true }],
          foreignKeys: [{ name: 'fk_users_role', columns: ['role_id'], refTable: 'roles', refColumns: ['id'] }],
          checks: [],
          triggers: [],
        };
      case 'db.session.open': return sampleSession;
      case 'db.session.txBegin': return { ...sampleSession, inTransaction: true };
      case 'db.session.txCommit': return { ...sampleSession, inTransaction: false };
      case 'db.session.txRollback': return { ...sampleSession, inTransaction: false };
      case 'db.session.close': return { ok: true, rolledBack: true };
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

afterEach(cleanup);

describe('Phase 1 数据库工作台与外壳联动', () => {
  it('顶栏三模式切换、database-keepalive 保活、全宽布局及 menu.action 路由', async () => {
    const { api, emit } = createMockBridge();
    render(<App api={api} />);

    await screen.findByText('数据库节点 A');
    const modeNav = screen.getByRole('navigation', { name: '功能模式' });
    const hostBtn = within(modeNav).getByRole('button', { name: '主机工作台' });
    const termBtn = within(modeNav).getByRole('button', { name: '终端' });
    const dbBtn = within(modeNav).getByRole('button', { name: /数据库/ });

    expect(hostBtn.getAttribute('aria-current')).toBe('page');
    expect(termBtn).toBeTruthy();
    expect(dbBtn).toBeTruthy();

    // 点击切入数据库模式
    fireEvent.click(dbBtn);
    const dbWorkspace = await screen.findByRole('region', { name: '数据库工作台' }, { timeout: 4000 });
    expect(dbWorkspace).toBeTruthy();
    expect(dbBtn.getAttribute('aria-current')).toBe('page');
    // 主机栏与任务栏已收纳为抽屉，workspace-main 标记 data-database="true"
    expect(document.getElementById('workspace-main')?.getAttribute('data-database')).toBe('true');
    expect(screen.queryByRole('navigation', { name: '主机工作区功能' })).toBeNull();

    // 切回主机工作台，验证 database-keepalive 保持挂载且隐藏
    fireEvent.click(hostBtn);
    await screen.findByRole('heading', { name: '主机工作区' });
    expect(dbWorkspace.closest('.database-keepalive')?.hasAttribute('hidden')).toBe(true);

    // 通过原生菜单 menu.action 事件切回数据库模式并打开命令面板
    act(() => {
      emit({ v: 1, type: 'event', topic: 'menu.action', data: { action: 'open_command_palette' } });
    });
    expect(await screen.findByRole('heading', { name: '命令面板 (Ctrl+K)' }, { timeout: 4000 })).toBeTruthy();
  }, 10000);

  it('CatalogRow 连库管理调用 fromHostApp，HostRoute 发现数据库调用 discoverHost，RemoveHostDialog 拦截 HOST_IN_USE_BY_DB', async () => {
    const installedMysqlTask: Task = {
      id: 'task-mysql-1',
      hostId: sampleHost.id,
      appId: 'mysql',
      version: '8.0.35',
      kind: 'detect',
      state: 'succeeded',
      stage: 'succeeded',
      percent: 100,
      message: '已安装',
      createdAt: '2026-12-15T00:00:00Z',
      updatedAt: '2026-12-15T00:00:00Z',
      seq: 2,
      result: { installed: true, running: true, version: '8.0.35', port: 3306 },
    };

    const { api, call } = createMockBridge({
      'operation.list': () => [installedMysqlTask],
      'db.connection.fromHostApp': () => ({
        draft: {
          name: '数据库节点 A · MySQL',
          engine: 'mysql',
          host: '127.0.0.1',
          port: 3306,
          username: 'root',
          transportMode: 'relaydock_host',
          sshHostId: sampleHost.id,
        },
        warnings: ['安装密码未明文留存，请补录数据库密码。'],
      }),
      'db.connection.discoverHost': () => ({
        hostId: sampleHost.id,
        items: [
          {
            id: 'disc-1',
            hostId: sampleHost.id,
            source: 'docker_container',
            engine: 'postgresql',
            name: 'pg-orders',
            containerName: 'pg-orders',
            host: '127.0.0.1',
            port: 5432,
            running: true,
            suggestedDraft: {
              name: 'pg-orders (SSH)',
              engine: 'postgresql',
              host: '127.0.0.1',
              port: 5432,
              username: 'postgres',
              transportMode: 'relaydock_host',
              sshHostId: sampleHost.id,
            },
          },
        ],
      }),
      'host.delete': () => {
        throw Object.assign(new Error('该主机正被 2 个数据库连接作为 SSH 隧道引用'), { code: 'HOST_IN_USE_BY_DB' });
      },
    });

    render(<App api={api} />);

    // HostRail 应展示关联的数据库徽标
    const hostRail = screen.getByRole('complementary', { name: '主机与工具' });
    await within(hostRail).findByText('数据库节点 A');
    expect(within(hostRail).getByRole('button', { name: '管理 数据库节点 A 关联的 2 个数据库连接' })).toBeTruthy();

    // 选中主机
    fireEvent.click(within(hostRail).getByRole('button', { name: /数据库节点 A.*10\.0\.0\.10/ }));

    // CatalogRow 展示「连库管理」按钮并调用 fromHostApp
    const connectBtn = await screen.findByRole('button', { name: '连库管理 MySQL' });
    fireEvent.click(connectBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.connection.fromHostApp', { hostId: sampleHost.id, appId: 'mysql', port: 3306 }));
    expect(await screen.findByRole('heading', { name: '新建数据库连接' })).toBeTruthy();
    expect(screen.getByText(/安装密码未明文留存/)).toBeTruthy();

    // 关闭弹窗，切回主机工作台测试 HostRoute「发现数据库」
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    const modeNav = screen.getByRole('navigation', { name: '功能模式' });
    fireEvent.click(within(modeNav).getByRole('button', { name: '主机工作台' }));
    const route = await screen.findByRole('region', { name: '主机路由单' });
    fireEvent.click(within(route).getByRole('button', { name: '发现数据库' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.connection.discoverHost', { hostId: sampleHost.id, includeDocker: true }));
    expect(await screen.findByText('pg-orders')).toBeTruthy();

    // 独立验证 RemoveHostDialog 的 HOST_IN_USE_BY_DB 解绑引导
    const onManageHostDb = vi.fn();
    render(
      <RemoveHostDialog
        api={api}
        host={sampleHost}
        available
        linkedDbConnections={[sampleMysqlConn]}
        onManageHostDb={onManageHostDb}
        onCancel={() => {}}
        onRemoved={() => {}}
      />,
    );
    expect(screen.getByText(/正被 1 个数据库连接作为 SSH 隧道引用/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '前往数据库工作台解绑' }));
    expect(onManageHostDb).toHaveBeenCalledWith(sampleHost.id);
  }, 10000);

  it('ConnectionModal 支持复用 RelayDock 主机 SSH 隧道与独立 SSH 跳板机两阶段 trust_ssh 指纹核对', async () => {
    const onSaved = vi.fn();
    const { api, call } = createMockBridge({
      'db.connection.probe': (params) => {
        if (!params.acceptSshFingerprint) {
          return {
            state: 'trust_ssh',
            sshFingerprint: 'SHA256:bastion-fp-999',
            changed: false,
            sshAddress: 'bastion.internal',
            sshPort: 22,
          };
        }
        return {
          state: 'ready',
          probeId: 'probe-db-1',
          connection: sampleMysqlConn,
          serverVersion: '8.0.35',
          latencyMs: 18,
          capabilities: baseCapabilities,
        };
      },
      'db.connection.save': () => sampleMysqlConn,
    });

    render(
      <ConnectionModal
        api={api}
        hosts={[sampleHost]}
        groups={[]}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );

    fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: '跳板测试库' } });
    // 切换到 SSH 隧道页签，默认应选中复用 RelayDock 主机
    fireEvent.click(screen.getByRole('tab', { name: 'SSH 隧道' }));
    const modeSelect = screen.getByLabelText<HTMLSelectElement>('网络连接方式');
    expect(modeSelect.value).toBe('relaydock_host');

    // 切换为独立 SSH 跳板机并测试两阶段 trust_ssh
    fireEvent.change(modeSelect, { target: { value: 'standalone_ssh' } });
    fireEvent.change(screen.getByLabelText('跳板机地址'), { target: { value: 'bastion.internal' } });
    fireEvent.change(screen.getByLabelText('SSH 用户名'), { target: { value: 'jump' } });
    fireEvent.change(screen.getByLabelText('SSH 密码'), { target: { value: 'jump-pass' } });

    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('SHA256:bastion-fp-999')).toBeTruthy();

    const trustBtn = screen.getByRole<HTMLButtonElement>('button', { name: '信任指纹并继续测试' });
    expect(trustBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: '已通过独立渠道核对此 SSH 指纹' }));
    expect(trustBtn.disabled).toBe(false);
    fireEvent.click(trustBtn);

    expect(await screen.findByText('连接测试成功')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));

    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(sampleMysqlConn));
    expect(call).toHaveBeenCalledWith('db.connection.save', expect.objectContaining({ probeId: 'probe-db-1' }));
  });

  it('数据网格区分 NULL 与空串、支持内联编辑、外键查找、手动事务与提交变更', async () => {
    const onSessionChange = vi.fn();
    const { api, call } = createMockBridge({
      'db.data.browse': () => ({
        database: 'orders',
        table: 'users',
        columns: [
          { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true },
          { name: 'email', dbType: 'varchar', canonicalType: 'string', nullable: true },
          { name: 'role_id', dbType: 'int', canonicalType: 'int', nullable: true },
        ],
        primaryKey: ['id'],
        editable: true,
        rows: [
          [1, null, 10],
          [2, '', 20],
        ],
        offset: 0,
        limit: 100,
        hasMore: false,
        elapsedMs: 9,
      }),
      'db.data.lookupFk': () => ({
        columns: [{ name: 'id', dbType: 'int', canonicalType: 'int', nullable: false }, { name: 'name', dbType: 'varchar', canonicalType: 'string', nullable: false }],
        rows: [[10, '管理员'], [30, '审计员']],
        hasMore: false,
      }),
      'db.data.applyChanges': () => ({
        ok: true,
        previewSql: ["UPDATE `users` SET `role_id` = 30 WHERE `id` = 1;"],
        inserted: 0,
        updated: 1,
        deleted: 0,
        elapsedMs: 5,
      }),
    });

    render(
      <DbDataGrid
        api={api}
        connection={sampleMysqlConn}
        session={sampleSession}
        database="orders"
        table="users"
        onEnsureSession={async () => sampleSession}
        onSessionChange={onSessionChange}
      />,
    );

    // 区分 NULL 与 ""
    expect(await screen.findByText('NULL')).toBeTruthy();
    expect(screen.getByText('""')).toBeTruthy();

    // 开启手动事务 BEGIN
    fireEvent.click(screen.getByRole('button', { name: 'BEGIN' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.session.txBegin', { sessionId: sampleSession.sessionId }));
    expect(onSessionChange).toHaveBeenCalledWith(expect.objectContaining({ inTransaction: true }));

    // 触发外键参照选择器修改 role_id
    const fkTriggers = await screen.findAllByRole('button', { name: '查找外键 role_id' });
    fireEvent.click(fkTriggers[0]);
    expect(await screen.findByText('审计员')).toBeTruthy();
    const selectBtns = screen.getAllByRole('button', { name: '选择' });
    fireEvent.click(selectBtns[1]);

    // 提交变更
    const saveBtn = await screen.findByRole('button', { name: /提交更改 \(1\)/ });
    fireEvent.click(saveBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.applyChanges', expect.objectContaining({
      sessionId: sampleSession.sessionId,
      table: 'users',
      confirmed: true,
    })));
  });

  it('SQL 编辑器支持流式执行结果集与高危 SQL (DB_CONFIRMATION_REQUIRED) 二次确认拦截', async () => {
    let attempts = 0;
    const { api, call, emit } = createMockBridge({
      'db.query.execute': (params) => {
        attempts++;
        if (attempts === 1 && !params.confirmedDangerous) {
          return {
            executionId: 'exec-blocked',
            statementCount: 1,
            requiresConfirmation: true,
            dangerousReasons: ['检测到无 WHERE 条件的 DELETE 语句'],
            dangerousStatements: ['DELETE FROM users;'],
          };
        }
        queueMicrotask(() => {
          emit({
            v: 1, type: 'event', topic: 'db.query.meta', seq: 1,
            data: {
              executionId: 'exec-ok-1', resultIndex: 0, statementIndex: 0,
              columns: [{ name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true }],
              editable: false, hasRows: true,
            },
          });
          emit({
            v: 1, type: 'event', topic: 'db.query.chunk', seq: 2,
            data: { executionId: 'exec-ok-1', resultIndex: 0, offset: 0, rows: [[42]], hasMore: false },
          });
          emit({
            v: 1, type: 'event', topic: 'db.query.done', seq: 3,
            data: { executionId: 'exec-ok-1', status: 'succeeded', elapsedMs: 14, statementCount: 1, resultSetCount: 1, affectedRows: 1 },
          });
        });
        return { executionId: 'exec-ok-1', statementCount: 1 };
      },
    });

    const onChangeSql = vi.fn();
    render(
      <DbSqlEditor
        api={api}
        connections={[sampleMysqlConn]}
        connection={sampleMysqlConn}
        session={sampleSession}
        database="orders"
        sql="DELETE FROM users;"
        snippets={[]}
        onChangeSql={onChangeSql}
        onChangeTarget={() => {}}
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '运行' }));
    // 弹出高危 SQL 安全拦截确认弹窗
    expect(await screen.findByRole('heading', { name: '高危 SQL 安全拦截确认' })).toBeTruthy();
    expect(screen.getByText(/检测到无 WHERE 条件的 DELETE 语句/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '确认高危执行' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.query.execute', expect.objectContaining({
      confirmedDangerous: true,
    })));
    // 流式结果显示
    expect(await screen.findByText('42')).toBeTruthy();
  });

  it('Redis 视图支持 SCAN 命名空间树浏览、Key 详情编辑与 FLUSHDB 高危命令二次确认', async () => {
    const { api, call } = createMockBridge({
      'db.redis.info': () => ({
        dbCount: 16,
        databases: [{ db: 0, keys: 2, expires: 0 }],
        sections: [{ name: 'Server', entries: { redis_version: '7.2.3' } }],
      }),
      'db.redis.scanKeys': () => ({
        db: 0,
        cursor: '0',
        hasMore: false,
        dbSize: 2,
        keys: [
          { key: 'user:1001', type: 'string', ttlSeconds: -1 },
          { key: 'user:1002', type: 'hash', ttlSeconds: 300 },
        ],
      }),
      'db.redis.getKey': () => ({
        key: 'user:1001',
        db: 0,
        type: 'string',
        ttlSeconds: -1,
        stringValue: 'alice',
      }),
      'db.redis.mutateKey': () => ({
        ok: true,
        key: { key: 'user:1001', db: 0, type: 'string', ttlSeconds: -1, stringValue: 'alice-v2' },
      }),
      'db.redis.execCommand': () => ({
        ok: true,
        replyType: 'status',
        text: 'OK',
        elapsedMs: 3,
      }),
    });

    render(
      <DbRedisPane
        api={api}
        connection={sampleRedisConn}
        session={{ ...sampleSession, connectionId: sampleRedisConn.id, engine: 'redis' }}
        onEnsureSession={async () => ({ ...sampleSession, connectionId: sampleRedisConn.id, engine: 'redis' })}
      />,
    );

    // 命名空间文件夹 user 展开并打开 user:1001
    const folderBtn = await screen.findByRole('button', { name: /user.*2/ });
    fireEvent.click(folderBtn);
    fireEvent.click(await screen.findByRole('button', { name: /1001/ }));

    const valArea = await screen.findByLabelText<HTMLTextAreaElement>('String 键值');
    expect(valArea.value).toBe('alice');
    fireEvent.change(valArea, { target: { value: 'alice-v2' } });
    fireEvent.click(screen.getByRole('button', { name: '保存键值' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'user:1001',
      action: 'set_string',
      value: 'alice-v2',
    })));

    // 切换到 CLI 控制台验证 FLUSHDB 拦截确认
    fireEvent.click(screen.getByRole('button', { name: 'CLI 控制台' }));
    fireEvent.change(screen.getByLabelText('Redis CLI 命令输入'), { target: { value: 'FLUSHDB' } });
    fireEvent.click(screen.getByRole('button', { name: '执行' }));
    expect(await screen.findByRole('heading', { name: '拦截高危 Redis 命令' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '确认执行高危命令' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.execCommand', expect.objectContaining({
      command: 'FLUSHDB',
      confirmedDangerous: true,
    })));
  });

  it('对象树展开连接/库/表并打开表数据与 LOB 单元格查看器按需分片读取', async () => {
    const { api, call } = createMockBridge({
      'db.data.browse': () => ({
        database: 'orders',
        table: 'users',
        columns: [
          { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true },
          { name: 'bio', dbType: 'text', canonicalType: 'text', nullable: true },
        ],
        primaryKey: ['id'],
        editable: true,
        rows: [
          [
            1,
            {
              __rdLob: true,
              cellId: 'cell-lob-1',
              binary: false,
              totalBytes: 32768,
              preview: '第一段预览文本…',
              previewEncoding: 'utf8',
              truncated: true,
            },
          ],
        ],
        offset: 0,
        limit: 100,
        hasMore: false,
        elapsedMs: 6,
      }),
      'db.query.readCell': () => ({
        cellId: 'cell-lob-1',
        offset: 24,
        length: 21,
        totalBytes: 32768,
        hasMore: false,
        encoding: 'utf8',
        data: '第二段完整内容',
      }),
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

    // 双击连接节点打开并展开数据库
    const explorer = screen.getByRole('complementary', { name: '数据库对象资源管理器' });
    const connBtn = await within(explorer).findByText('生产订单 MySQL');
    fireEvent.doubleClick(connBtn);
    const dbBtn = await within(explorer).findByText('orders');
    fireEvent.click(dbBtn);
    const tableCatBtn = await within(explorer).findByText('表');
    fireEvent.click(tableCatBtn);

    // 在对象总览中点击「打开数据」进入表网格
    const openDataBtn = await screen.findByText('打开数据');
    fireEvent.click(openDataBtn);

    // 双击 LOB 单元格打开右侧单元格查看抽屉并加载更多分片（按真实 UTF-8 字节偏移 24 读取）
    const lobCell = await screen.findByText(/大文本/);
    fireEvent.doubleClick(lobCell);
    const loadMoreBtn = await screen.findByText('加载更多分片');
    fireEvent.click(loadMoreBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.query.readCell', expect.objectContaining({
      cellId: 'cell-lob-1',
      offset: 24,
      encoding: 'utf8',
    })));
    expect(await screen.findByDisplayValue(/第二段完整内容/)).toBeTruthy();
  }, 15000);

  it('底部面板支持数据库后台任务停止、未提交事务回滚与查询历史一键回填编辑器', async () => {
    const uncommittedSession: DbSessionSummary = { ...sampleSession, inTransaction: true };
    const { api, call } = createMockBridge({
      'db.session.list': () => [uncommittedSession],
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

    // 打开底部「数据库后台任务」页签并停止任务
    fireEvent.click(screen.getByRole('tab', { name: /数据库后台任务/ }));
    expect(await screen.findByText('正在转储表 orders')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.cancel', { jobId: 'dbjob-1' }));

    // 切换底部「事务与连接诊断」页签并一键回滚未提交事务
    fireEvent.click(screen.getByRole('tab', { name: /事务与连接诊断/ }));
    expect(await screen.findByText('未提交事务')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /回滚 \(ROLLBACK\)/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.session.txRollback', { sessionId: sampleSession.sessionId }));

    // 切换底部「查询历史」并回填编辑器
    fireEvent.click(screen.getByRole('tab', { name: /查询历史/ }));
    fireEvent.click(await screen.findByRole('button', { name: '回填编辑器' }));
    expect(await screen.findByRole('button', { name: 'EXPLAIN' })).toBeTruthy();
  }, 15000);

  it('HistoryWorkspace 扩展第 3 个来源页签「数据库任务」并支持日志查看', async () => {
    const { api } = createMockBridge();
    render(<HistoryWorkspace api={api} host={sampleHost} tasks={[]} dbJobs={[sampleDbJob]} catalog={[mysqlApp]} />);

    const sourceGroup = screen.getByRole('group', { name: '记录来源' });
    const dbTabBtn = within(sourceGroup).getByRole('button', { name: '数据库任务' });
    fireEvent.click(dbTabBtn);
    expect(await screen.findByText('正在转储表 orders')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看数据库任务 dbjob-1' }));
    expect(await screen.findByText(/开始转储表 orders/)).toBeTruthy();
  });

  it('回归修复验证：SQLite 探测后保存移除 fileToken、defaultName 清洗、IN 拆分 values、original 跳过 LOB、Redis 硬阻断与 SqlJobModal 透传 token', async () => {
    // 1. sanitizeDefaultFileName 与 lobPreviewByteLength
    const safeNameRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
    for (const sample of ['生产订单 · MySQL', '___hidden..col', '', 'my db/test\\file']) {
      const sqlName = sanitizeDefaultFileName(sample, '.sql', 'dump');
      expect(safeNameRe.test(sqlName)).toBe(true);
      expect(sqlName.includes('..')).toBe(false);
    }
    expect(lobPreviewByteLength('deadbeef', 'hex')).toBe(4);
    expect(lobPreviewByteLength('中文', 'utf8')).toBe(6);

    // 2. ConnectionModal：SQLite dbSqliteCreate 先探测再保存不再重传 fileToken
    const sqliteConn: DbConnection = {
      ...sampleMysqlConn,
      id: 'conn-sqlite-1',
      name: '新建本地库',
      engine: 'sqlite',
      transportMode: 'direct',
      sshHostId: undefined,
      host: '',
      port: 0,
      fileName: 'new.db',
    };
    const { api: sqliteApi, call: sqliteCall } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-sqlite-create', name: 'new.db' }),
      'db.connection.probe': () => ({
        state: 'ready',
        probeId: 'probe-sqlite-1',
        connection: sqliteConn,
        serverVersion: '3.46.0',
        latencyMs: 2,
        capabilities: baseCapabilities,
      }),
      'db.connection.save': () => sqliteConn,
    });
    render(<ConnectionModal api={sqliteApi} hosts={[]} groups={[]} initialDraft={{ engine: 'sqlite' }} onCancel={() => {}} onSaved={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: '新建 SQLite 文件' }));
    await screen.findByText('new.db');
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    expect(await screen.findByText('连接测试成功')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(sqliteCall).toHaveBeenCalledWith('db.connection.save', expect.objectContaining({ probeId: 'probe-sqlite-1' })));
    const saveCallArgs = sqliteCall.mock.calls.find(([m]) => m === 'db.connection.save')?.[1] as { connection?: Record<string, unknown> };
    expect(saveCallArgs?.connection?.fileToken).toBeUndefined();
    cleanup();

    // 3. DbDataGrid：IN 过滤拆分为 values 且 applyChanges 的 original 排除 DbLobRef
    const { api: gridApi, call: gridCall } = createMockBridge({
      'db.data.browse': () => ({
        database: 'orders',
        table: 'users',
        columns: [
          { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true },
          { name: 'email', dbType: 'varchar', canonicalType: 'string', nullable: true },
          { name: 'bio', dbType: 'text', canonicalType: 'text', nullable: true },
        ],
        primaryKey: ['id'],
        editable: true,
        rows: [
          [1, 'a@test.invalid', { __rdLob: true, cellId: 'c1', binary: false, totalBytes: 20000, preview: 'long...', previewEncoding: 'utf8', truncated: true }],
        ],
        offset: 0,
        limit: 100,
        hasMore: false,
        elapsedMs: 5,
      }),
      'db.data.applyChanges': () => ({ ok: true, previewSql: [], inserted: 0, updated: 1, deleted: 0, elapsedMs: 3 }),
    });
    render(
      <DbDataGrid
        api={gridApi}
        connection={sampleMysqlConn}
        session={sampleSession}
        database="orders"
        table="users"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
      />,
    );
    await screen.findByText('a@test.invalid');
    // 打开筛选栏并应用 IN 条件
    fireEvent.click(screen.getByRole('button', { name: /筛选/ }));
    fireEvent.change(screen.getByLabelText('筛选操作符'), { target: { value: 'in' } });
    fireEvent.change(screen.getByLabelText('筛选值'), { target: { value: '1, 2, 3' } });
    fireEvent.click(screen.getByRole('button', { name: '应用筛选' }));
    await waitFor(() => expect(gridCall).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      filters: [{ column: 'id', operator: 'in', values: ['1', '2', '3'], logic: 'AND' }],
    })));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '刷新' }).disabled).toBe(false));
    // 编辑 email 并提交，验证 original 中不包含 bio 的 DbLobRef
    fireEvent.doubleClick(await screen.findByText('a@test.invalid'));
    const editInput = await screen.findByLabelText('编辑 email');
    fireEvent.change(editInput, { target: { value: 'b@test.invalid' } });
    fireEvent.keyDown(editInput, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('button', { name: /提交更改 \(1\)/ }));
    await waitFor(() => expect(gridCall).toHaveBeenCalledWith('db.data.applyChanges', expect.anything()));
    const applyArgs = gridCall.mock.calls.find(([m]) => m === 'db.data.applyChanges')?.[1] as { changes: Array<{ original?: Record<string, unknown> }> };
    expect(applyArgs.changes[0].original).toEqual({ id: 1, email: 'a@test.invalid' });
    cleanup();

    // 4. DbRedisPane：DB_REDIS_COMMAND_BLOCKED（KEYS *）直接报错不弹出确认框
    const { api: redisApi } = createMockBridge({
      'db.redis.info': () => ({ dbCount: 16, databases: [], sections: [] }),
      'db.redis.scanKeys': () => ({ db: 0, cursor: '0', hasMore: false, keys: [] }),
      'db.redis.execCommand': () => {
        throw Object.assign(new Error('禁止执行阻塞性 KEYS 命令，请使用 SCAN'), { code: 'DB_REDIS_COMMAND_BLOCKED' });
      },
    });
    render(
      <DbRedisPane
        api={redisApi}
        connection={sampleRedisConn}
        session={{ ...sampleSession, connectionId: sampleRedisConn.id, engine: 'redis' }}
        onEnsureSession={async () => ({ ...sampleSession, connectionId: sampleRedisConn.id, engine: 'redis' })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'CLI 控制台' }));
    fireEvent.change(screen.getByLabelText('Redis CLI 命令输入'), { target: { value: 'KEYS *' } });
    fireEvent.click(screen.getByRole('button', { name: '执行' }));
    expect(await screen.findAllByText(/禁止执行阻塞性 KEYS 命令/)).toBeTruthy();
    expect(screen.queryByRole('heading', { name: '拦截高危 Redis 命令' })).toBeNull();
    cleanup();

    // 5. SqlJobModal 透传 initialToken 与 initialPickedName，无需重复选文件
    const { api: jobApi, call: jobCall } = createMockBridge({
      'db.job.start': () => ({ jobId: 'job-sql-1', job: sampleDbJob }),
    });
    render(
      <SqlJobModal
        api={jobApi}
        mode="run_sql_file"
        connections={[sampleMysqlConn]}
        hosts={[sampleHost]}
        defaultConnectionId={sampleMysqlConn.id}
        initialToken="tok-preselected-sql"
        initialPickedName="init.sql"
        onCancel={() => {}}
        onStarted={() => {}}
      />,
    );
    expect(screen.getByText('init.sql')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '开始运行 SQL' }));
    await waitFor(() => expect(jobCall).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'run_sql_file',
      sourceToken: 'tok-preselected-sql',
    })));
  }, 15000);
});
