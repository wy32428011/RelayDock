import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbBackupRecord,
  DbConnection,
  DbJobSummary,
  DbProfile,
  DbSessionSummary,
  Host,
} from '@relaydock/protocol';
import { ConnectionModal } from './connection-modal';
import { DbDataGrid } from './data-grid';
import { DbObjectDesigner, DependenciesModal, normalizeEventBody, normalizeViewQuerySql } from './designer';
import {
  BackupRestoreModal,
  ExportWizardModal,
  ImportWizardModal,
  RemoteSqliteSyncModal,
} from './import-export-wizard';
import { DatabaseWorkspace } from './index';
import { DbMongoPane } from './mongo-pane';
import { DbRedisPane } from './redis-pane';
import { DbSqlEditor } from './sql-editor';
import { useDbStore } from './store';
import { bindNamedSqlParams, computeColumnStats, extractNamedSqlParams, parseRemoteBackupPath } from './utils';

const hostA: Host = {
  id: 'host-p2-1',
  name: '生产数据库宿主机',
  address: '10.10.0.20',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:p2-host-fp',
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

const pgConn: DbConnection = {
  id: 'conn-pg-1',
  name: '核心 PostgreSQL',
  engine: 'postgresql',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 5432,
  databaseName: 'shop',
  username: 'postgres',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: hostA.id,
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

const mongoConn: DbConnection = {
  id: 'conn-mongo-1',
  name: '日志 MongoDB',
  engine: 'mongodb',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 27017,
  databaseName: 'analytics',
  username: 'admin',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  options: { mongodb: { authSource: 'admin', readPreference: 'primary' } },
  sortOrder: 1,
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

const remoteSqliteConn: DbConnection = {
  id: 'conn-sqlite-remote',
  name: '远端边缘 SQLite',
  engine: 'sqlite',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '',
  port: 0,
  remoteFilePath: '/var/lib/edge/app.db',
  username: '',
  authMode: 'none',
  passwordSet: false,
  credentialReady: true,
  transportMode: 'relaydock_host',
  sshHostId: hostA.id,
  tlsMode: 'disabled',
  options: { sqlite: { remoteSyncMode: 'manual', syncRemoteWal: true } },
  sortOrder: 2,
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

const redisConn: DbConnection = {
  id: 'conn-redis-p2',
  name: '消息 Redis',
  engine: 'redis',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 6379,
  username: '',
  authMode: 'password',
  passwordSet: false,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  options: { redis: { db: 0, keySeparator: ':' } },
  sortOrder: 3,
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

const pgSession: DbSessionSummary = {
  sessionId: 'sess-pg-1',
  connectionId: pgConn.id,
  connectionName: pgConn.name,
  engine: 'postgresql',
  databaseName: 'shop',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '16.4',
  capabilities: caps,
  createdAt: '2026-12-15T00:00:00Z',
  lastActivityAt: '2026-12-15T00:00:00Z',
};

const mongoSession: DbSessionSummary = {
  ...pgSession,
  sessionId: 'sess-mongo-1',
  connectionId: mongoConn.id,
  connectionName: mongoConn.name,
  engine: 'mongodb',
  databaseName: 'analytics',
};

const redisSession: DbSessionSummary = {
  ...pgSession,
  sessionId: 'sess-redis-1',
  connectionId: redisConn.id,
  connectionName: redisConn.name,
  engine: 'redis',
  databaseName: '0',
};

const sampleProfile: DbProfile = {
  id: 'prof-import-1',
  kind: 'import',
  name: '每日订单 CSV 导入方案',
  description: 'CSV → orders (upsert)',
  targetConnId: pgConn.id,
  specJson: JSON.stringify({ format: 'csv', targetTable: 'orders', writeMode: 'upsert' }),
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
};

const sampleBackup: DbBackupRecord = {
  id: 'bk-1',
  connectionId: pgConn.id,
  databaseName: 'shop',
  format: 'custom',
  storagePath: '/backups/shop_2026.dump',
  sizeBytes: 204800,
  sha256: 'deadbeef1234',
  comment: '上线前快照',
  createdAt: '2026-12-15T00:00:00Z',
};

const sampleJob: DbJobSummary = {
  id: 'job-p2-1',
  kind: 'import',
  targetConnectionId: pgConn.id,
  state: 'running',
  stage: 'importing',
  percent: 30,
  message: '导入中',
  createdAt: '2026-12-15T00:00:00Z',
  updatedAt: '2026-12-15T00:00:00Z',
  seq: 1,
};

function createMockBridge(overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {}) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.group.list': return [];
      case 'db.connection.list': return [pgConn, mongoConn, remoteSqliteConn, redisConn];
      case 'db.session.list': return [pgSession];
      case 'db.favorites.list': return [];
      case 'db.query.saved.list': return [];
      case 'db.query.snippet.list': return [];
      case 'db.query.history.list': return [];
      case 'db.job.list': return [];
      case 'db.profile.list': return { profiles: [sampleProfile] };
      case 'db.backup.list': return { backups: [sampleBackup] };
      case 'db.meta.listObjects':
        if (params.kind === 'database') return { items: [{ kind: 'database', name: 'shop' }] };
        if (params.kind === 'schema') return { items: [{ kind: 'schema', name: 'public' }] };
        if (params.kind === 'table') return { items: [{ kind: 'table', name: 'orders', database: 'shop', schema: 'public', rowCountEstimate: 100 }] };
        if (params.kind === 'collection') return { items: [{ kind: 'collection', name: 'events', database: 'analytics' }] };
        return { items: [] };
      case 'db.meta.completionIndex':
        return {
          connectionId: pgConn.id,
          generatedAt: '2026-12-15T00:00:00Z',
          schemas: ['public'],
          tables: [
            { name: 'users', schema: 'public', kind: 'table', columns: [{ name: 'id', type: 'int', primaryKey: true }, { name: 'name', type: 'varchar' }] },
            { name: 'orders', schema: 'public', kind: 'table', columns: [{ name: 'id', type: 'int', primaryKey: true }, { name: 'user_id', type: 'int' }, { name: 'amount', type: 'numeric' }] },
          ],
          functions: ['COUNT'],
        };
      case 'db.session.open': return pgSession;
      default: return {};
    }
  });
  const emit = (event: CoreEvent) => {
    for (const l of listeners) l(event);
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

describe('Phase 2 数据库工作台全引擎与高级功能测试', () => {
  it('工具函数：命名参数扫描忽略引号与 ::type 转换、安全绑定与列统计计算', () => {
    const sql = "SELECT id::int, ':skip_me', name FROM users WHERE id = :userId AND status = {{status}} -- :commented\n /* {{block}} */";
    expect(extractNamedSqlParams(sql)).toEqual(['userId', 'status']);
    const bound = bindNamedSqlParams(sql, {
      userId: { value: '42', type: 'auto' },
      status: { value: "o'clock", type: 'string' },
    });
    expect(bound).toContain('id = 42');
    expect(bound).toContain("status = 'o''clock'");
    expect(bound).toContain('id::int');
    expect(bound).toContain("':skip_me'");

    const stats = computeColumnStats([10, 20, null, '30', 'abc']);
    expect(stats).toEqual({ count: 5, nonNull: 4, numericCount: 3, sum: 60, avg: 20, min: 10, max: 30 });
  });

  it('ConnectionModal 支持 MSSQL / Oracle / MongoDB 引擎专属选项与 SQLite 远端 SFTP 切换', async () => {
    const onSaved = vi.fn();
    const { api, call } = createMockBridge({
      'db.connection.save': (params) => ({ ...pgConn, ...(params.connection as object), id: 'saved-p2' }),
    });

    // 1. MSSQL options
    render(<ConnectionModal api={api} hosts={[hostA]} groups={[]} initialDraft={{ engine: 'mssql' }} onCancel={() => {}} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: '财务 SQL Server' } });
    fireEvent.change(screen.getByLabelText('MSSQL 实例名'), { target: { value: 'PROD_INST' } });
    fireEvent.change(screen.getByLabelText('MSSQL 默认 Schema'), { target: { value: 'finance' } });
    fireEvent.change(screen.getByLabelText('MSSQL 传输加密'), { target: { value: 'strict' } });
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.connection.save', expect.objectContaining({
      connection: expect.objectContaining({
        engine: 'mssql',
        options: expect.objectContaining({
          mssql: expect.objectContaining({ instance: 'PROD_INST', schema: 'finance', encrypt: 'strict' }),
        }),
      }),
    })));
    cleanup();

    // 2. Oracle options
    render(<ConnectionModal api={api} hosts={[hostA]} groups={[]} initialDraft={{ engine: 'oracle' }} onCancel={() => {}} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: '核心 Oracle' } });
    fireEvent.change(screen.getByLabelText('Oracle Service Name'), { target: { value: 'ORCLPDB1' } });
    fireEvent.change(screen.getByLabelText('Oracle 连接角色'), { target: { value: 'sysdba' } });
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.connection.save', expect.objectContaining({
      connection: expect.objectContaining({
        engine: 'oracle',
        options: expect.objectContaining({
          oracle: expect.objectContaining({ serviceName: 'ORCLPDB1', role: 'sysdba' }),
        }),
      }),
    })));
    cleanup();

    // 3. MongoDB options + SQLite remote SFTP toggle
    render(<ConnectionModal api={api} hosts={[hostA]} groups={[]} initialDraft={{ engine: 'sqlite' }} onCancel={() => {}} onSaved={onSaved} />);
    fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: '远端 SQLite 库' } });
    fireEvent.click(screen.getByRole('radio', { name: '远端主机 SFTP 文件' }));
    fireEvent.change(screen.getByLabelText('远端 SQLite 路径'), { target: { value: '/srv/edge/state.sqlite' } });
    fireEvent.change(screen.getByLabelText('远端 SQLite 同步策略'), { target: { value: 'auto_pull' } });
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.connection.save', expect.objectContaining({
      connection: expect.objectContaining({
        engine: 'sqlite',
        transportMode: 'relaydock_host',
        sshHostId: hostA.id,
        remoteFilePath: '/srv/edge/state.sqlite',
        options: expect.objectContaining({
          sqlite: expect.objectContaining({ remoteSyncMode: 'auto_pull' }),
        }),
      }),
    })));
  });

  it('RemoteSqliteSyncModal 展示 -wal 只读建议并处理 DB_REMOTE_FILE_CONFLICT 哈希对比与强制覆盖', async () => {
    let pushCalls = 0;
    const { api, call } = createMockBridge({
      'db.sqlite.remoteSync': (params) => {
        if (params.action === 'status') {
          return {
            connectionId: remoteSqliteConn.id,
            action: 'status',
            remotePath: '/var/lib/edge/app.db',
            remoteSha256: 'remote_hash_bbb',
            localSha256: 'local_hash_aaa',
            localPathReady: true,
            dirty: true,
            hasWal: true,
            readOnlyRecommended: true,
          };
        }
        if (params.action === 'push') {
          pushCalls++;
          if (!params.forceOverwrite) {
            throw Object.assign(new Error('远端文件已变更，存在哈希冲突'), { code: 'DB_REMOTE_FILE_CONFLICT' });
          }
          return {
            connectionId: remoteSqliteConn.id,
            action: 'push',
            remotePath: '/var/lib/edge/app.db',
            remoteSha256: 'local_hash_aaa',
            localSha256: 'local_hash_aaa',
            localPathReady: true,
            dirty: false,
            hasWal: false,
            readOnlyRecommended: false,
          };
        }
        return {};
      },
    });

    render(<RemoteSqliteSyncModal api={api} connection={remoteSqliteConn} host={hostA} onCancel={() => {}} />);

    expect(await screen.findByText(/检测到远端存在活跃 -wal 日志/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /推送回远端/ }));

    expect(await screen.findByText(/远端文件冲突 \(DB_REMOTE_FILE_CONFLICT\)/)).toBeTruthy();
    expect(screen.getAllByText('remote_hash_bbb').length).toBeGreaterThan(0);

    const forceBtn = screen.getByRole<HTMLButtonElement>('button', { name: '确认强制推送覆盖远端' });
    expect(forceBtn.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /确认强制覆盖/ }));
    expect(forceBtn.disabled).toBe(false);
    fireEvent.click(forceBtn);

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.sqlite.remoteSync', {
      connectionId: remoteSqliteConn.id,
      action: 'push',
      forceOverwrite: true,
    }));
    expect(pushCalls).toBe(2);
  });

  it('可视化表设计器支持增删改列、DDL 预览与破坏性变更确认后应用，DependenciesModal 支持跳转', async () => {
    const onApplied = vi.fn();
    const onJump = vi.fn();
    const { api, call } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        schema: 'public',
        name: 'orders',
        kind: 'table',
        columns: [
          { name: 'id', type: 'BIGINT', nullable: false, primaryKey: true, autoIncrement: true },
          { name: 'legacy_col', type: 'VARCHAR(64)', nullable: true },
        ],
        primaryKey: ['id'],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
      'db.meta.previewDDL': () => ({
        dialect: 'postgresql',
        statements: ['ALTER TABLE "orders" DROP COLUMN "legacy_col"', 'ALTER TABLE "orders" ADD COLUMN "total" NUMERIC(18,2)'],
        sql: 'ALTER TABLE "orders" DROP COLUMN "legacy_col";\nALTER TABLE "orders" ADD COLUMN "total" NUMERIC(18,2);',
        warnings: ['删除列将导致已有数据不可恢复'],
        destructive: true,
      }),
      'db.meta.applyDDL': () => ({ ok: true, statementsExecuted: 2, elapsedMs: 12 }),
      'db.meta.dependencies': () => ({
        objectKind: 'table',
        objectName: 'orders',
        references: [{ kind: 'table', schema: 'public', name: 'users', relation: 'foreign_key', detail: 'fk_orders_user' }],
        referencedBy: [{ kind: 'view', schema: 'public', name: 'v_daily_sales', relation: 'view' }],
      }),
    });

    render(
      <DbObjectDesigner
        api={api}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="table"
        objectName="orders"
        onEnsureSession={async () => pgSession}
        onApplied={onApplied}
      />,
    );

    await screen.findByDisplayValue('legacy_col');
    fireEvent.click(screen.getByRole('button', { name: '删除列 legacy_col' }));
    fireEvent.click(screen.getByRole('button', { name: '新增列' }));
    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));

    expect(await screen.findByText(/检测到破坏性结构变更/)).toBeTruthy();
    const applyBtn = screen.getByRole<HTMLButtonElement>('button', { name: '应用 DDL' });
    expect(applyBtn.disabled).toBe(true);

    fireEvent.click(screen.getByRole('checkbox', { name: /确认执行破坏性结构变更/ }));
    expect(applyBtn.disabled).toBe(false);
    fireEvent.click(applyBtn);

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.applyDDL', expect.objectContaining({
      connectionId: pgConn.id,
      confirmed: true,
      expectedSql: expect.stringContaining('DROP COLUMN "legacy_col"'),
    })));
    expect(onApplied).toHaveBeenCalledWith('table', 'orders');
    cleanup();

    render(
      <DependenciesModal
        api={api}
        connectionId={pgConn.id}
        database="shop"
        schema="public"
        objectKind="table"
        objectName="orders"
        onJumpToObject={onJump}
        onCancel={() => {}}
      />,
    );
    expect(await screen.findByText('public.users')).toBeTruthy();
    expect(screen.getByText('public.v_daily_sales')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: '跳转' })[0]);
    expect(onJump).toHaveBeenCalledWith(expect.objectContaining({ name: 'users', relation: 'foreign_key' }));
  });

  it('DataGrid Phase 2：四视图切换、表单翻页编辑、列本地统计、表内批量查找替换撤销与 BLOB 上传', async () => {
    const { api, call } = createMockBridge({
      'db.data.browse': () => ({
        database: 'shop',
        table: 'orders',
        columns: [
          { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true },
          { name: 'status', dbType: 'varchar', canonicalType: 'string', nullable: true },
          { name: 'amount', dbType: 'numeric', canonicalType: 'decimal', nullable: true },
          { name: 'payload', dbType: 'bytea', canonicalType: 'binary', nullable: true },
        ],
        primaryKey: ['id'],
        editable: true,
        rows: [
          [1, 'draft', 100, null],
          [2, 'draft', 200, null],
        ],
        offset: 0,
        limit: 100,
        hasMore: false,
        elapsedMs: 4,
      }),
      'dialog.pick': () => ({ token: 'tok-blob-upload-1', name: 'receipt.png' }),
      'db.data.applyChanges': () => ({ ok: true, previewSql: [], inserted: 0, updated: 1, deleted: 0, elapsedMs: 6 }),
    });

    render(
      <DbDataGrid
        api={api}
        connection={pgConn}
        session={pgSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => pgSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('100');

    // 点击 amount 列单元格检查本地统计（求和 300，均值 150）
    fireEvent.click(screen.getByText('100'));
    const statsBar = screen.getByLabelText('数据列本地统计');
    expect(statsBar.textContent).toContain('求和 300');
    expect(statsBar.textContent).toContain('均值 150');

    // 表内批量查找替换 + 撤销
    fireEvent.click(screen.getByRole('button', { name: '查找替换' }));
    fireEvent.change(screen.getByLabelText('替换目标列'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('查找文本'), { target: { value: 'draft' } });
    fireEvent.change(screen.getByLabelText('替换为文本'), { target: { value: 'paid' } });
    expect(screen.getByText('当前页匹配 2 处')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '全部替换' }));
    expect(await screen.findByRole('button', { name: /提交更改 \(2\)/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '撤销替换' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '提交更改' }).disabled).toBe(true);

    // 切换 JSON / 原始文本 / 表单视图并测试上下条翻页 + BLOB 文件上传
    fireEvent.click(screen.getByRole('tab', { name: 'JSON' }));
    expect(screen.getByLabelText('数据 JSON 视图').textContent).toContain('"status": "draft"');
    fireEvent.click(screen.getByRole('tab', { name: '原始文本' }));
    expect(screen.getByLabelText('数据原始文本视图').textContent).toContain('id\tstatus\tamount\tpayload');

    fireEvent.click(screen.getByRole('tab', { name: '表单' }));
    expect(screen.getByText('第 1 / 2 条')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一条' }));
    expect(screen.getByText('第 2 / 2 条')).toBeTruthy();

    // 在表单中打开 payload 单元格查看器并上传本地文件写入 BLOB
    const viewBtns = screen.getAllByRole('button', { name: '查看' });
    fireEvent.click(viewBtns[3]);
    fireEvent.click(await screen.findByRole('button', { name: '上传文件写入 BLOB' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'dbBlobImport' }));
    expect(await screen.findByText('receipt.png')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /提交更改 \(1\)/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.applyChanges', expect.objectContaining({
      changes: [expect.objectContaining({
        op: 'update',
        blobTokens: { payload: 'tok-blob-upload-1' },
      })],
    })));
  });

  it('SQL 编辑器 Phase 2：可视化查询创建工具、计划树全表扫描/高成本高亮与参数化查询弹窗', async () => {
    const onChangeSql = vi.fn();
    const emitBox: { emit?: (event: CoreEvent) => void } = {};
    const { api, call, emit } = createMockBridge({
      'db.query.execute': () => {
        queueMicrotask(() => {
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.done',
            data: { executionId: 'exec-param-1', status: 'succeeded', elapsedMs: 5, statementCount: 1, resultSetCount: 0 },
          });
        });
        return { executionId: 'exec-param-1', statementCount: 1 };
      },
      'db.query.explain': () => ({
        engine: 'postgresql',
        format: 'json',
        raw: '{"Plan":{"Node Type":"Seq Scan"}}',
        planNodes: [
          {
            id: 'n1',
            operation: 'Seq Scan',
            relation: 'orders',
            accessType: 'Seq Scan',
            estimatedRows: 50000,
            cost: 2450,
            fullTableScan: true,
            children: [],
          },
        ],
      }),
    });
    emitBox.emit = emit;

    const { rerender } = render(
      <DbSqlEditor
        api={api}
        connections={[pgConn]}
        connection={pgConn}
        session={pgSession}
        database="shop"
        sql="SELECT * FROM orders WHERE user_id = :uid AND status = {{st}};"
        snippets={[
          { id: 'snip-custom-1', category: '自定义', title: '订单统计', engine: 'postgresql', description: '原说明', body: 'SELECT COUNT(*) FROM orders;', isBuiltin: false, sortOrder: 1, createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z' },
        ]}
        snippetsOpen
        onChangeSql={onChangeSql}
        onChangeTarget={() => {}}
        onEnsureSession={async () => pgSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    // 1. 参数化查询弹窗绑定
    fireEvent.click(screen.getByRole('button', { name: '运行' }));
    expect(await screen.findByRole('heading', { name: '绑定查询参数' })).toBeTruthy();
    fireEvent.change(screen.getByLabelText('参数 uid 值'), { target: { value: '108' } });
    fireEvent.change(screen.getByLabelText('参数 st 值'), { target: { value: 'paid' } });
    fireEvent.click(screen.getByRole('button', { name: '绑定并执行' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.query.execute', expect.objectContaining({
      sql: "SELECT * FROM orders WHERE user_id = 108 AND status = 'paid';",
    })));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'EXPLAIN' }).disabled).toBe(false));

    // 2. EXPLAIN 计划树全表扫描与高成本高亮
    fireEvent.click(screen.getByRole('button', { name: 'EXPLAIN' }));
    expect(await screen.findByText('全表扫描')).toBeTruthy();
    expect(screen.getByText('高成本')).toBeTruthy();

    // 2.5 自定义代码片段编辑更新
    fireEvent.click(screen.getByRole('button', { name: '编辑片段 订单统计' }));
    fireEvent.change(screen.getByLabelText('片段标题'), { target: { value: '订单统计 v2' } });
    fireEvent.click(screen.getByRole('button', { name: '更新片段' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.query.snippet.save', expect.objectContaining({
      id: 'snip-custom-1',
      title: '订单统计 v2',
    })));

    // 3. 切换可视化查询创建工具，添加两张表配置 LEFT JOIN 并回填 SQL 编辑器
    fireEvent.click(screen.getByRole('tab', { name: '查询创建工具' }));
    const tblSelect = await screen.findByLabelText('选择要加入查询的表');
    fireEvent.change(tblSelect, { target: { value: 'users' } });
    fireEvent.click(screen.getByRole('button', { name: '添加表' }));
    fireEvent.change(tblSelect, { target: { value: 'orders' } });
    fireEvent.click(screen.getByRole('button', { name: '添加表' }));
    fireEvent.change(screen.getByLabelText('t2 JOIN 类型'), { target: { value: 'LEFT' } });

    const preview = screen.getByLabelText('可视化生成的 SQL').textContent ?? '';
    expect(preview).toContain('LEFT JOIN "public"."orders" AS "t2"');

    fireEvent.click(screen.getByRole('button', { name: '回填 SQL 编辑器' }));
    expect(onChangeSql).toHaveBeenCalledWith(expect.stringContaining('LEFT JOIN'));
    rerender(
      <DbSqlEditor
        api={api}
        connections={[pgConn]}
        connection={pgConn}
        session={pgSession}
        database="shop"
        sql={preview}
        snippets={[]}
        onChangeSql={onChangeSql}
        onChangeTarget={() => {}}
        onEnsureSession={async () => pgSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );
  }, 15_000);

  it('导入向导、导出向导与备份/还原双模式严格遵守文件令牌与契约约束', async () => {
    const onStarted = vi.fn();
    const { api, call } = createMockBridge({
      'dialog.pick': (params) => {
        if (params.purpose === 'dbDataImport') return { token: 'tok-import-xlsx', name: 'sales.xlsx' };
        if (params.purpose === 'dbDataExport') return { token: 'tok-export-csv', name: 'orders.csv' };
        if (params.purpose === 'dbSqlSave') return { token: 'tok-extract-sql', name: 'extracted.sql' };
        return { token: 'tok-generic', name: 'file.bin' };
      },
      'db.import.inspectFile': () => ({
        format: 'xlsx',
        detectedEncoding: 'UTF-8',
        sheets: ['Sheet1', 'Summary'],
        selectedSheet: 'Sheet1',
        columns: [
          { index: 0, name: 'id', inferredType: 'int', nullable: false, suggestedSqlType: 'BIGINT' },
          { index: 1, name: 'title', inferredType: 'string', nullable: true, suggestedSqlType: 'VARCHAR(255)' },
        ],
        sampleRows: [[1, '订单A'], [2, '订单B']],
        totalSampled: 2,
      }),
      'db.profile.save': (p) => ({ profile: { ...(p.profile as object), id: 'prof-saved-1', createdAt: '2026-12-15T00:00:00Z', updatedAt: '2026-12-15T00:00:00Z' } }),
      'db.job.validate': () => ({ ok: true, summary: '预检通过' }),
      'db.job.start': () => ({ jobId: 'job-p2-1', job: sampleJob }),
    });

    // 1. ImportWizardModal: inspectFile -> sheet/sample preview -> mapping -> upsert -> save profile -> start with same token
    render(<ImportWizardModal api={api} connections={[pgConn]} defaultConnectionId={pgConn.id} onCancel={() => {}} onStarted={onStarted} />);
    fireEvent.click(screen.getByRole('button', { name: '选择导入文件' }));
    expect(await screen.findByText('订单A')).toBeTruthy();
    expect(screen.getByLabelText('选择 Excel Sheet')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.change(screen.getByLabelText('导入写入模式'), { target: { value: 'upsert' } });
    fireEvent.change(screen.getByLabelText('导入方案名称'), { target: { value: '销售表格导入' } });
    fireEvent.click(screen.getByRole('button', { name: '保存为方案' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.profile.save', expect.anything()));

    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      sourceToken: 'tok-import-xlsx',
      importOptions: expect.objectContaining({ format: 'xlsx', writeMode: 'upsert' }),
    })));
    cleanup();

    // 2. ExportWizardModal: no sourceToken, sanitized defaultName
    render(<ExportWizardModal api={api} connections={[pgConn]} defaultConnectionId={pgConn.id} defaultTable="订单表" onCancel={() => {}} onStarted={onStarted} />);
    fireEvent.click(screen.getByRole('button', { name: '选择导出文件' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', expect.objectContaining({
      purpose: 'dbDataExport',
      defaultName: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]*\.csv$/),
    })));
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => {
      const exportCall = call.mock.calls.find(([m, p]) => m === 'db.job.start' && (p as { kind?: string }).kind === 'export');
      expect(exportCall).toBeTruthy();
      expect((exportCall?.[1] as Record<string, unknown>).sourceToken).toBeUndefined();
      expect((exportCall?.[1] as Record<string, unknown>).outputToken).toBe('tok-export-csv');
    });
    cleanup();

    // 3. BackupRestoreModal: execute restore omits outputToken; extract_sql uses dbSqlSave
    render(<BackupRestoreModal api={api} connections={[pgConn]} hosts={[hostA]} defaultConnectionId={pgConn.id} initialTab="restore" onCancel={() => {}} onStarted={onStarted} />);
    const bkRadio = await screen.findByLabelText('选择备份 bk-1');
    fireEvent.click(bkRadio);
    fireEvent.click(screen.getByRole('button', { name: '开始还原' }));
    await waitFor(() => {
      const restoreExec = call.mock.calls.find(([m, p]) => m === 'db.job.start' && (p as { kind?: string; mode?: string }).kind === 'restore' && (p as { mode?: string }).mode === 'execute');
      expect(restoreExec).toBeTruthy();
      expect((restoreExec?.[1] as Record<string, unknown>).outputToken).toBeUndefined();
    });

    fireEvent.click(screen.getByRole('radio', { name: /从备份提取 SQL/ }));
    fireEvent.click(screen.getByRole('button', { name: /选择提取 SQL 保存路径/ }));
    await screen.findByText('extracted.sql');
    fireEvent.click(screen.getByRole('button', { name: '提取 SQL' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'restore',
      mode: 'extract_sql',
      outputToken: 'tok-extract-sql',
      restoreOptions: expect.objectContaining({ mode: 'extract_sql', backupId: 'bk-1' }),
    })));
  });

  it('MongoDB 工作台支持三视图、空条件删除二次确认、聚合管道、索引校验与 GridFS；Redis 支持 Pub/Sub 实时流', async () => {
    const { api, call, emit } = createMockBridge({
      'db.mongo.find': (params) => ({
        documents: [{ _id: 'doc1', user: { name: 'Alice' }, score: 95 }],
        totalEstimate: 1,
        hasMore: false,
        elapsedMs: 4,
        ...(params.explain ? { explain: { queryPlanner: { winningPlan: { stage: 'COLLSCAN' } } } } : {}),
      }),
      'db.mongo.mutate': () => ({ ok: true, matchedCount: 1, modifiedCount: 0, deletedCount: 1, elapsedMs: 3 }),
      'db.mongo.aggregate': () => ({ documents: [{ _id: 'A', count: 5 }], stageCount: 2, elapsedMs: 7 }),
      'db.mongo.indexes': () => ({ indexes: [{ name: '_id_', keysJson: '{"_id":1}', unique: true }] }),
      'db.mongo.validation': () => ({ validatorJson: '{}', validationLevel: 'moderate', validationAction: 'error' }),
      'db.mongo.gridfs.list': () => ({ files: [{ id: 'gf-1', filename: '季度报告.pdf', length: 4096 }] }),
      'db.mongo.gridfs.download': () => ({ ok: true, filename: '季度报告.pdf', bytesWritten: 4096 }),
      'dialog.pick': () => ({ token: 'tok-gf-dl', name: 'report.pdf' }),
      'db.redis.info': () => ({ dbCount: 16, databases: [], sections: [] }),
      'db.redis.scanKeys': () => ({ db: 0, cursor: '0', hasMore: false, keys: [] }),
      'db.redis.pubsub.subscribe': () => ({ subscriptionId: 'sub-1', channels: ['alerts'], patterns: ['order:*'] }),
      'db.redis.pubsub.publish': () => ({ ok: true, receivers: 2 }),
      'db.redis.pubsub.unsubscribe': () => ({ ok: true }),
    });

    // 1. MongoDB Workbench
    render(
      <DbMongoPane
        api={api}
        connection={mongoConn}
        session={mongoSession}
        database="analytics"
        collection="events"
        onEnsureSession={async () => mongoSession}
      />,
    );

    expect(await screen.findByText(/"Alice"/)).toBeTruthy();
    // 切换展开表格与 explain() COLLSCAN 高亮
    fireEvent.click(screen.getByRole('button', { name: '展开表格' }));
    expect(screen.getByText('user.name')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'explain()' }));
    expect(await screen.findByText('COLLSCAN 全集合扫描')).toBeTruthy();

    // 空过滤条件 deleteMany 触发二次确认
    fireEvent.click(screen.getByRole('button', { name: '按条件删除' }));
    expect(await screen.findByRole('heading', { name: '高危空过滤条件二次确认' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认空条件执行' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.mutate', expect.objectContaining({
      op: 'deleteMany',
      confirmed: true,
    })));

    // 聚合管道运行
    fireEvent.click(screen.getByRole('tab', { name: '聚合管道' }));
    fireEvent.click(screen.getByRole('button', { name: '运行管道' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.aggregate', expect.objectContaining({ collection: 'events' })));

    // GridFS 下载使用清洗后的 defaultName
    fireEvent.click(screen.getByRole('tab', { name: 'GridFS' }));
    expect(await screen.findByText('季度报告.pdf')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下载' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', expect.objectContaining({
      purpose: 'dbBlobExport',
      defaultName: expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._-]*\.pdf$/),
    })));
    cleanup();

    // 2. Redis Pub/Sub
    render(
      <DbRedisPane
        api={api}
        connection={redisConn}
        session={redisSession}
        initialSubMode="pubsub"
        onEnsureSession={async () => redisSession}
      />,
    );
    fireEvent.change(screen.getByLabelText('订阅频道列表'), { target: { value: 'alerts' } });
    fireEvent.change(screen.getByLabelText('订阅通配模式列表'), { target: { value: 'order:*' } });
    fireEvent.click(screen.getByRole('button', { name: '开始订阅' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.pubsub.subscribe', {
      sessionId: redisSession.sessionId,
      channels: ['alerts'],
      patterns: ['order:*'],
    }));

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.redis.pubsub.message',
        data: { subscriptionId: 'sub-1', channel: 'alerts', payload: 'cpu-spike-99%', receivedAt: '2026-12-15T01:00:00Z' },
      });
    });
    expect(await screen.findByText('cpu-spike-99%')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('发布目标频道'), { target: { value: 'alerts' } });
    fireEvent.change(screen.getByLabelText('发布消息内容'), { target: { value: 'resolved' } });
    fireEvent.click(screen.getByRole('button', { name: '发布消息' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.pubsub.publish', {
      sessionId: redisSession.sessionId,
      channel: 'alerts',
      message: 'resolved',
    }));
  });

  it('DatabaseWorkspace 解锁全部 7 大引擎新建菜单、Phase 2 工具栏、方案页签运行与 menu.action 路由', async () => {
    const { api } = createMockBridge();
    const { rerender } = render(
      <DatabaseWorkspace
        api={api}
        hosts={[hostA]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    // 新建连接菜单展示全部 8 个引擎入口（含 SQL Server / Oracle / MongoDB，无「规划中」阻断）
    fireEvent.click(screen.getByRole('button', { name: '新建连接' }));
    const connMenu = await screen.findByRole('menu', { name: '按引擎新建连接' });
    expect(within(connMenu).getByRole('menuitem', { name: 'SQL Server' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: 'Oracle' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: 'MongoDB' })).toBeTruthy();

    // 左侧「方案」页签展示真实持久化方案并支持一键运行
    fireEvent.click(screen.getByRole('tab', { name: '方案' }));
    expect(await screen.findByText('每日订单 CSV 导入方案')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '运行方案 每日订单 CSV 导入方案' }));
    expect(await screen.findByRole('heading', { name: '数据导入向导' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));

    // menu.action: db_backup_restore 打开备份与还原弹窗（而非路线图占位框）
    rerender(
      <DatabaseWorkspace
        api={api}
        hosts={[hostA]}
        visible
        request={{ kind: 'menu_action', action: 'db_backup_restore', nonce: 1 }}
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );
    expect(await screen.findByRole('heading', { name: '逻辑备份与还原' })).toBeTruthy();
  });

  it('评审回归验证 (#47)：禁止未预览直接应用破坏性 DDL、应用后重载结构、视图/事件前缀规范化、远端与非托管备份删除/还原及导入导出边界', async () => {
    // 1. 视图与事件规范化 + remote:// 路径解析（含 hostId/path 与 hostId:path 两种格式）
    expect(normalizeViewQuerySql('CREATE OR REPLACE VIEW "public"."v_orders" AS SELECT id FROM orders;')).toBe('SELECT id FROM orders');
    expect(normalizeViewQuerySql('/* header */ CREATE OR ALTER VIEW [dbo].[v_orders] WITH SCHEMABINDING AS SELECT id FROM dbo.orders;')).toBe('SELECT id FROM dbo.orders');
    expect(normalizeViewQuerySql('CREATE OR REPLACE FORCE EDITIONABLE VIEW "HR"."V1" ("ID") AS SELECT id FROM emp')).toBe('SELECT id FROM emp');
    expect(normalizeEventBody('DO BEGIN CALL cleanup(); END')).toBe('BEGIN CALL cleanup(); END');
    expect(normalizeEventBody('DO DO BEGIN CALL cleanup(); END')).toBe('BEGIN CALL cleanup(); END');
    expect(normalizeEventBody('CREATE EVENT ev1 ON SCHEDULE EVERY 1 DAY DO DELETE FROM tmp;')).toBe('DELETE FROM tmp;');
    expect(parseRemoteBackupPath('remote://host-p2-1/var/backups/shop.sql')).toEqual({
      hostId: 'host-p2-1',
      remotePath: '/var/backups/shop.sql',
    });
    expect(parseRemoteBackupPath('remote://host-p2-1:/var/backups/shop.sql')).toEqual({
      hostId: 'host-p2-1',
      remotePath: '/var/backups/shop.sql',
    });
    expect(parseRemoteBackupPath('remote://host-p2-1:backups/shop.sql')).toEqual({
      hostId: 'host-p2-1',
      remotePath: 'backups/shop.sql',
    });

    // 2. 对象设计器：删列清空 preview 后直接点「应用 DDL」必须先预览、切到 DDL 预览页并阻断静默删除；确认后应用并重载 inspectObject，二次编辑不发陈旧 diff
    let inspectCount = 0;
    const { api: desApi, call: desCall } = createMockBridge({
      'db.meta.inspectObject': () => {
        inspectCount++;
        return {
          database: 'shop',
          schema: 'public',
          name: 'orders',
          kind: 'table',
          columns: inspectCount === 1
            ? [
                { name: 'id', type: 'BIGINT', nullable: false, primaryKey: true },
                { name: 'drop_me', type: 'TEXT', nullable: true },
              ]
            : [{ name: 'id', type: 'BIGINT', nullable: false, primaryKey: true }],
          primaryKey: ['id'],
          indexes: [],
          foreignKeys: [],
          checks: [],
          triggers: [],
        };
      },
      'db.meta.previewDDL': (params) => {
        const spec = params.spec as { columnChanges?: Array<{ op: string; columnName: string }> };
        const hasDrop = Boolean(spec.columnChanges?.some((c) => c.op === 'drop'));
        return hasDrop
          ? {
              dialect: 'postgresql',
              statements: ['ALTER TABLE "orders" DROP COLUMN "drop_me"'],
              sql: 'ALTER TABLE "orders" DROP COLUMN "drop_me";',
              warnings: ['删除列不可恢复'],
              destructive: true,
            }
          : {
              dialect: 'postgresql',
              statements: ['ALTER TABLE "orders" ADD COLUMN "col_2" VARCHAR(255)'],
              sql: 'ALTER TABLE "orders" ADD COLUMN "col_2" VARCHAR(255);',
              warnings: [],
              destructive: false,
            };
      },
      'db.meta.applyDDL': () => ({ ok: true, statementsExecuted: 1, elapsedMs: 9 }),
    });
    render(
      <DbObjectDesigner
        api={desApi}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="table"
        objectName="orders"
        onEnsureSession={async () => pgSession}
      />,
    );
    await screen.findByDisplayValue('drop_me');
    fireEvent.click(screen.getByRole('button', { name: '删除列 drop_me' }));
    // 不点「预览 DDL」，直接点「应用 DDL」
    fireEvent.click(screen.getByRole('button', { name: '应用 DDL' }));
    expect(await screen.findByText(/请先核对下方 DDL 预览并勾选/)).toBeTruthy();
    expect(screen.getByRole('tab', { name: /DDL 预览/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '应用 DDL' }).disabled).toBe(true);
    expect(desCall).toHaveBeenCalledWith('db.meta.previewDDL', expect.anything());
    expect(desCall).not.toHaveBeenCalledWith('db.meta.applyDDL', expect.anything());

    fireEvent.click(screen.getByRole('checkbox', { name: /确认执行破坏性结构变更/ }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '应用 DDL' }).disabled).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: '应用 DDL' }));
    await waitFor(() => expect(desCall).toHaveBeenCalledWith('db.meta.applyDDL', expect.objectContaining({
      confirmed: true,
      expectedSql: 'ALTER TABLE "orders" DROP COLUMN "drop_me";',
    })));
    await waitFor(() => expect(inspectCount).toBe(2));

    // 同页签二次修改（新增列）应基于刷新后的 originalInspect，不再包含已删除的 drop_me
    fireEvent.click(screen.getByRole('tab', { name: /列 \(1\)/ }));
    fireEvent.click(screen.getByRole('button', { name: '新增列' }));
    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => {
      const previewCalls = desCall.mock.calls.filter(([m]) => m === 'db.meta.previewDDL');
      expect(previewCalls.length).toBeGreaterThanOrEqual(2);
      const lastSpec = (previewCalls[previewCalls.length - 1][1] as { spec: { columnChanges?: Array<{ op: string; columnName: string }> } }).spec;
      expect(lastSpec.columnChanges?.some((c) => c.op === 'drop')).toBe(false);
      expect(lastSpec.columnChanges?.some((c) => c.op === 'add' && c.columnName === 'col_2')).toBe(true);
    });
    cleanup();

    // 3. 视图设计器 info.view.querySql 缺省时剥离 info.ddl 前导 CREATE VIEW ... AS；新建事件默认模板不含 DO 前缀
    const { api: viewApi, call: viewCall } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        name: 'v_orders',
        kind: 'view',
        view: { name: 'v_orders', querySql: '' },
        ddl: 'CREATE OR REPLACE VIEW "public"."v_orders" AS SELECT id FROM orders;',
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
      'db.meta.previewDDL': () => ({ dialect: 'postgresql', statements: ['CREATE OR REPLACE VIEW "v_orders" AS SELECT id FROM orders'], sql: 'CREATE OR REPLACE VIEW "v_orders" AS SELECT id FROM orders;', warnings: [], destructive: false }),
    });
    render(
      <DbObjectDesigner
        api={viewApi}
        connection={pgConn}
        session={pgSession}
        database="shop"
        objectKind="view"
        objectName="v_orders"
        onEnsureSession={async () => pgSession}
      />,
    );
    await waitFor(() => expect(viewCall).toHaveBeenCalledWith('db.meta.inspectObject', expect.anything()));
    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(viewCall).toHaveBeenCalledWith('db.meta.previewDDL', expect.objectContaining({
      spec: expect.objectContaining({
        view: expect.objectContaining({ querySql: 'SELECT id FROM orders' }),
      }),
    })));
    cleanup();

    const { api: evApi, call: evCall } = createMockBridge({
      'db.meta.previewDDL': () => ({ dialect: 'mysql', statements: ['CREATE EVENT ev1 ON SCHEDULE EVERY 1 DAY DO BEGIN END'], sql: 'CREATE EVENT ev1 ON SCHEDULE EVERY 1 DAY DO BEGIN END;', warnings: [], destructive: false }),
    });
    render(
      <DbObjectDesigner
        api={evApi}
        connection={pgConn}
        session={pgSession}
        database="shop"
        objectKind="event"
        isNew
        onEnsureSession={async () => pgSession}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => {
      const evPreview = evCall.mock.calls.find(([m]) => m === 'db.meta.previewDDL')?.[1] as { spec: { event?: { body: string } } } | undefined;
      expect(evPreview?.spec.event?.body).toBeTruthy();
      expect(evPreview?.spec.event?.body).not.toMatch(/^DO\s+/i);
    });
    cleanup();

    // 4. BackupRestoreModal：远端快照（含 remote://<hostId><path> 与 remote://<hostId>:<path>）自动组装 remote_host 并禁用 extract_sql；删除 remote:// 传 deleteFile: false；自定义路径 BAD_PARAMS 降级 deleteFile: false
    const remoteBk: DbBackupRecord = {
      id: 'bk-remote-1',
      connectionId: pgConn.id,
      databaseName: 'shop',
      format: 'sql',
      storagePath: 'remote://host-p2-1/var/backups/shop.sql',
      sizeBytes: 102400,
      comment: '远端 pg_dump 快照',
      createdAt: '2026-12-15T00:00:00Z',
    };
    const remoteColonBk: DbBackupRecord = {
      id: 'bk-remote-colon',
      connectionId: pgConn.id,
      databaseName: 'shop',
      format: 'sql',
      storagePath: 'remote://host-p2-1:/data/backups/shop_colon.sql',
      sizeBytes: 204800,
      comment: '冒号分隔远端快照',
      createdAt: '2026-12-15T01:00:00Z',
    };
    const customLocalBk: DbBackupRecord = {
      id: 'bk-custom-local',
      connectionId: pgConn.id,
      databaseName: 'shop',
      format: 'sql',
      storagePath: '/tmp/custom/shop.sql',
      sizeBytes: 51200,
      comment: '自定义路径快照',
      createdAt: '2026-12-15T00:00:00Z',
    };
    const { api: bkApi, call: bkCall } = createMockBridge({
      'db.backup.list': () => ({ backups: [remoteBk, remoteColonBk, customLocalBk] }),
      'db.backup.delete': (params) => {
        if (params.id === 'bk-custom-local' && params.deleteFile === true) {
          throw Object.assign(new Error('仅允许删除托管备份目录中的文件'), { code: 'BAD_PARAMS' });
        }
        return { ok: true };
      },
      'db.job.start': () => ({ jobId: 'job-restore-remote', job: sampleJob }),
    });
    render(<BackupRestoreModal api={bkApi} connections={[pgConn]} hosts={[hostA]} defaultConnectionId={pgConn.id} initialTab="restore" onCancel={() => {}} onStarted={() => {}} />);
    const remoteRadio = await screen.findByLabelText('选择备份 bk-remote-1');
    fireEvent.click(remoteRadio);
    expect(screen.getAllByText('远端快照').length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText(/已选中远端主机快照/)).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('radio', { name: /从备份提取 SQL/ }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: '开始还原' }));
    await waitFor(() => expect(bkCall).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'restore',
      executionLocation: 'remote_host',
      remoteHostId: 'host-p2-1',
      remotePath: '/var/backups/shop.sql',
      mode: 'execute',
      restoreOptions: expect.objectContaining({ backupId: 'bk-remote-1', mode: 'execute', useNativeTool: true }),
    })));
    const restoreCallArgs = bkCall.mock.calls.find(([m]) => m === 'db.job.start')?.[1] as Record<string, unknown>;
    expect(restoreCallArgs.outputToken).toBeUndefined();

    // 选中 remote://<hostId>:<path> 格式同样自动填充远端参数
    fireEvent.click(screen.getByLabelText('选择备份 bk-remote-colon'));
    fireEvent.click(screen.getByRole('button', { name: '开始还原' }));
    await waitFor(() => expect(bkCall).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'restore',
      executionLocation: 'remote_host',
      remoteHostId: 'host-p2-1',
      remotePath: '/data/backups/shop_colon.sql',
      mode: 'execute',
      restoreOptions: expect.objectContaining({ backupId: 'bk-remote-colon', mode: 'execute', useNativeTool: true }),
    })));

    // 删除远端快照 -> 固定传 deleteFile: false（绝不传 deleteFile: true）
    fireEvent.click(screen.getByRole('button', { name: '删除备份 bk-remote-1' }));
    await waitFor(() => expect(bkCall).toHaveBeenCalledWith('db.backup.delete', { id: 'bk-remote-1', deleteFile: false }));
    expect(bkCall).not.toHaveBeenCalledWith('db.backup.delete', { id: 'bk-remote-1', deleteFile: true });

    // 删除自定义本地路径快照 -> 首次 deleteFile: true 报 BAD_PARAMS 后自动降级 deleteFile: false
    fireEvent.click(screen.getByRole('button', { name: '删除备份 bk-custom-local' }));
    await waitFor(() => expect(bkCall).toHaveBeenCalledWith('db.backup.delete', { id: 'bk-custom-local', deleteFile: false }));
    expect(await screen.findByText(/自定义目录中的本地文件因安全隔离未被自动删除/)).toBeTruthy();
    cleanup();

    // 5. Wave R3 解锁 NoSQL（MongoDB / Redis）导入导出且保持关系型优先；导入格式仍过滤 sql 并在选中 .sql 时提示改用「运行 SQL 文件」
    const { api: ioApi } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-sql-file', name: 'init.sql' }),
    });
    render(<ImportWizardModal api={ioApi} connections={[mongoConn, pgConn, redisConn]} defaultConnectionId={mongoConn.id} onCancel={() => {}} onStarted={() => {}} />);
    const fmtSelect = screen.getByLabelText<HTMLSelectElement>('导入文件格式');
    expect(Array.from(fmtSelect.options).map((o) => o.value)).not.toContain('sql');
    expect(screen.getByText(/SQL 脚本请使用「运行 SQL 文件」/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '选择导入文件' }));
    expect(await screen.findByText(/改用「运行 SQL 文件」/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    const importConnSelect = screen.getByLabelText<HTMLSelectElement>('导入目标连接');
    expect(Array.from(importConnSelect.options).map((o) => o.value)).toEqual([pgConn.id, mongoConn.id, redisConn.id]);
    expect(importConnSelect.value).toBe(mongoConn.id);
    cleanup();

    render(<ExportWizardModal api={ioApi} connections={[mongoConn, pgConn, redisConn]} defaultConnectionId={mongoConn.id} onCancel={() => {}} onStarted={() => {}} />);
    const exportConnSelect = screen.getByLabelText<HTMLSelectElement>('导出源连接');
    expect(Array.from(exportConnSelect.options).map((o) => o.value)).toEqual([pgConn.id, mongoConn.id, redisConn.id]);
    expect(exportConnSelect.value).toBe(mongoConn.id);
  }, 15000);
});
