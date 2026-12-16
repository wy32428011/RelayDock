import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbCompletionIndex,
  DbConnection,
  DbDdlChangeSpec,
  DbRoutineExecuteParams,
  DbSessionSummary,
} from '@relaydock/protocol';
import { DbObjectDesigner, columnChanged } from './designer';
import { DbRoutineRunnerModal } from './routine-runner-modal';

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
  id: 'conn-r2-mysql',
  name: '生产 MySQL',
  engine: 'mysql',
  envTag: 'prod',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 3306,
  databaseName: 'shop',
  username: 'root',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const pgConn: DbConnection = {
  ...mysqlConn,
  id: 'conn-r2-pg',
  name: '核心 PostgreSQL',
  engine: 'postgresql',
  envTag: 'dev',
  port: 5432,
  username: 'postgres',
};

const sqliteConn: DbConnection = {
  ...mysqlConn,
  id: 'conn-r2-sqlite',
  name: '本地 SQLite',
  engine: 'sqlite',
  envTag: 'dev',
  host: '',
  port: 0,
  username: '',
  authMode: 'none',
  passwordSet: false,
};

function makeSession(conn: DbConnection): DbSessionSummary {
  return {
    sessionId: `sess-${conn.id}`,
    connectionId: conn.id,
    connectionName: conn.name,
    engine: conn.engine,
    databaseName: conn.databaseName,
    state: 'connected',
    readOnly: conn.readOnly,
    inTransaction: false,
    serverVersion: '8.0.36',
    capabilities: caps,
    createdAt: '2026-12-16T00:00:00Z',
    lastActivityAt: '2026-12-16T00:00:00Z',
  };
}

const sampleCompletion: DbCompletionIndex = {
  connectionId: pgConn.id,
  database: 'shop',
  schema: 'public',
  generatedAt: '2026-12-16T00:00:00Z',
  schemas: ['public'],
  tables: [
    {
      schema: 'public',
      name: 'users',
      kind: 'table',
      columns: [
        { name: 'tenant_id', type: 'bigint', primaryKey: true },
        { name: 'id', type: 'bigint', primaryKey: true },
        { name: 'email', type: 'varchar' },
      ],
    },
    {
      schema: 'public',
      name: 'orders',
      kind: 'table',
      columns: [
        { name: 'id', type: 'bigint', primaryKey: true },
        { name: 'tenant_id', type: 'bigint' },
        { name: 'user_id', type: 'bigint' },
        { name: 'total', type: 'numeric' },
      ],
    },
  ],
  functions: ['now'],
};

function createMockBridge(
  overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {},
) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'clipboard.writeText':
        return { ok: true };
      case 'db.meta.completionIndex':
        return sampleCompletion;
      case 'db.meta.listObjects':
        return { items: [] };
      case 'db.meta.previewDDL':
        return {
          statements: ['-- preview sql'],
          sql: '-- preview sql;',
          destructive: false,
          warnings: [],
        };
      case 'db.meta.applyDDL':
        return { ok: true, statementsExecuted: 1, elapsedMs: 9 };
      case 'db.meta.maintainObject':
        return { ok: true, action: String(params.action ?? ''), summary: '执行完成', elapsedMs: 12 };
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
  if (typeof globalThis.ResizeObserver === 'undefined') {
    class MockResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;
  }
});

afterEach(cleanup);

describe('Wave R2 表设计器完全体与例程执行器测试', () => {
  it('表分区页签：编辑分区策略、子分区与分区条目并预览 DDL，确认后才执行应用', async () => {
    let previewedSpec: DbDdlChangeSpec | undefined;
    const { api, call } = createMockBridge({
      'db.meta.previewDDL': (params) => {
        previewedSpec = params.spec as DbDdlChangeSpec;
        return {
          statements: ['CREATE TABLE `orders_part` (...) PARTITION BY RANGE (YEAR(created_at)) ...'],
          sql: 'CREATE TABLE `orders_part` (...) PARTITION BY RANGE (YEAR(created_at));',
          destructive: false,
          warnings: [],
        };
      },
      'db.meta.inspectObject': () => ({
        database: 'shop',
        name: 'orders_part',
        kind: 'table',
        partitionStrategy: 'RANGE',
        partitionExpression: 'YEAR(created_at)',
        partitions: [{ name: 'p2026', values: 'LESS THAN (2027)' }],
        columns: [{ name: 'id', type: 'BIGINT', nullable: false, primaryKey: true }],
        primaryKey: ['id'],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
    });
    const mysqlSession = makeSession(mysqlConn);

    render(
      <DbObjectDesigner
        api={api}
        connection={mysqlConn}
        session={mysqlSession}
        database="shop"
        objectKind="table"
        objectName="orders_part"
        isNew
        onEnsureSession={async () => mysqlSession}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /分区 \(0\)/ }));
    fireEvent.change(screen.getByLabelText('分区策略'), { target: { value: 'RANGE' } });
    fireEvent.change(screen.getByLabelText('分区表达式'), { target: { value: 'YEAR(created_at)' } });
    fireEvent.change(screen.getByLabelText('子分区策略'), { target: { value: 'HASH' } });
    fireEvent.change(screen.getByLabelText('子分区表达式'), { target: { value: 'tenant_id' } });

    fireEvent.click(screen.getByRole('button', { name: '新增分区' }));
    fireEvent.click(screen.getByRole('button', { name: '新增分区' }));

    fireEvent.change(screen.getByLabelText('分区名称 1'), { target: { value: 'p2026' } });
    fireEvent.change(screen.getByLabelText('分区值定义 1'), { target: { value: 'LESS THAN (2027)' } });
    fireEvent.change(screen.getByLabelText('分区表空间 1'), { target: { value: 'ts_2026' } });
    fireEvent.change(screen.getByLabelText('分区注释 1'), { target: { value: '2026 订单分区' } });

    fireEvent.change(screen.getByLabelText('分区名称 2'), { target: { value: 'p_max' } });
    fireEvent.change(screen.getByLabelText('分区值定义 2'), { target: { value: 'LESS THAN MAXVALUE' } });

    // 编辑不会静默落库
    expect(call).not.toHaveBeenCalledWith('db.meta.applyDDL', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(previewedSpec).toBeDefined());

    expect(previewedSpec?.table?.partitionStrategy).toBe('RANGE');
    expect(previewedSpec?.table?.partitionExpression).toBe('YEAR(created_at)');
    expect(previewedSpec?.table?.subpartitionStrategy).toBe('HASH');
    expect(previewedSpec?.table?.subpartitionExpression).toBe('tenant_id');
    expect(previewedSpec?.table?.partitions).toEqual([
      { name: 'p2026', values: 'LESS THAN (2027)', tablespace: 'ts_2026', comment: '2026 订单分区' },
      { name: 'p_max', values: 'LESS THAN MAXVALUE' },
    ]);
    expect(call).not.toHaveBeenCalledWith('db.meta.applyDDL', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: '应用 DDL' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.applyDDL', expect.objectContaining({
      confirmed: true,
      expectedSql: expect.stringContaining('PARTITION BY RANGE'),
    })));
  });

  it('表选项页签：按方言支持 PostgreSQL(fillfactor/unlogged)、SQLite(withoutRowId/strict) 与 MySQL(rowFormat)', async () => {
    // 1. PostgreSQL
    let pgSpec: DbDdlChangeSpec | undefined;
    const { api: pgApi } = createMockBridge({
      'db.meta.previewDDL': (params) => {
        pgSpec = params.spec as DbDdlChangeSpec;
        return { statements: ['CREATE UNLOGGED TABLE ...'], sql: 'CREATE UNLOGGED TABLE ...;', destructive: false, warnings: [] };
      },
    });
    const pgSession = makeSession(pgConn);
    render(
      <DbObjectDesigner
        api={pgApi}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="table"
        objectName="pg_events"
        isNew
        onEnsureSession={async () => pgSession}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: '表选项' }));
    fireEvent.change(screen.getByLabelText('填充因子 (fillfactor)'), { target: { value: '80' } });
    fireEvent.click(screen.getByLabelText('UNLOGGED 非日志表'));
    fireEvent.change(screen.getByLabelText('表空间 (Tablespace)'), { target: { value: 'pg_fast' } });
    fireEvent.change(screen.getByLabelText('压缩算法 (Compression)'), { target: { value: 'lz4' } });
    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(pgSpec).toBeDefined());
    expect(pgSpec?.table?.fillfactor).toBe(80);
    expect(pgSpec?.table?.unlogged).toBe(true);
    expect(pgSpec?.table?.tablespace).toBe('pg_fast');
    expect(pgSpec?.table?.compression).toBe('lz4');
    cleanup();

    // 2. SQLite
    let sqliteSpec: DbDdlChangeSpec | undefined;
    const { api: sqliteApi } = createMockBridge({
      'db.meta.previewDDL': (params) => {
        sqliteSpec = params.spec as DbDdlChangeSpec;
        return { statements: ['CREATE TABLE kv (...) STRICT, WITHOUT ROWID'], sql: 'CREATE TABLE kv (...) STRICT, WITHOUT ROWID;', destructive: false, warnings: [] };
      },
    });
    const sqliteSession = makeSession(sqliteConn);
    render(
      <DbObjectDesigner
        api={sqliteApi}
        connection={sqliteConn}
        session={sqliteSession}
        objectKind="table"
        objectName="kv"
        isNew
        onEnsureSession={async () => sqliteSession}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: '表选项' }));
    fireEvent.click(screen.getByLabelText('WITHOUT ROWID'));
    fireEvent.click(screen.getByLabelText('STRICT 严格类型表'));
    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(sqliteSpec).toBeDefined());
    expect(sqliteSpec?.table?.withoutRowId).toBe(true);
    expect(sqliteSpec?.table?.strict).toBe(true);
    cleanup();

    // 3. MySQL
    let mysqlSpec: DbDdlChangeSpec | undefined;
    const { api: mysqlApi } = createMockBridge({
      'db.meta.previewDDL': (params) => {
        mysqlSpec = params.spec as DbDdlChangeSpec;
        return { statements: ['CREATE TABLE logs (...) ROW_FORMAT=COMPRESSED'], sql: 'CREATE TABLE logs (...) ROW_FORMAT=COMPRESSED;', destructive: false, warnings: [] };
      },
    });
    const mysqlSession = makeSession(mysqlConn);
    render(
      <DbObjectDesigner
        api={mysqlApi}
        connection={mysqlConn}
        session={mysqlSession}
        database="shop"
        objectKind="table"
        objectName="logs"
        isNew
        onEnsureSession={async () => mysqlSession}
      />,
    );
    fireEvent.click(screen.getByRole('tab', { name: '表选项' }));
    fireEvent.change(screen.getByLabelText('行格式 (ROW_FORMAT)'), { target: { value: 'COMPRESSED' } });
    fireEvent.change(screen.getByLabelText('压缩算法 (Compression)'), { target: { value: 'ZLIB' } });
    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(mysqlSpec).toBeDefined());
    expect(mysqlSpec?.table?.rowFormat).toBe('COMPRESSED');
    expect(mysqlSpec?.table?.compression).toBe('ZLIB');
  });

  it('列设计器增强：defaultIsExpr、VIRTUAL/STORED 生成列、高级属性与 HTML5 拖拽重排同步 afterColumn', async () => {
    // 单元测试 columnChanged 纳入 charset / collation / onUpdate
    const baseCol = { name: 'c1', type: 'VARCHAR(64)', nullable: true };
    expect(columnChanged(baseCol, { ...baseCol, charset: 'utf8mb4' })).toBe(true);
    expect(columnChanged(baseCol, { ...baseCol, collation: 'utf8mb4_bin' })).toBe(true);
    expect(columnChanged(baseCol, { ...baseCol, onUpdate: 'CURRENT_TIMESTAMP' })).toBe(true);
    expect(columnChanged(baseCol, { ...baseCol })).toBe(false);

    let alterSpec: DbDdlChangeSpec | undefined;
    const { api } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        name: 'invoices',
        kind: 'table',
        columns: [
          { name: 'id', type: 'BIGINT', nullable: false, primaryKey: true, autoIncrement: true },
          { name: 'amount', type: 'INT', nullable: false },
          { name: 'updated_at', type: 'TIMESTAMP', nullable: true, defaultValue: 'CURRENT_TIMESTAMP', defaultIsExpr: false },
        ],
        primaryKey: ['id'],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
      'db.meta.previewDDL': (params) => {
        alterSpec = params.spec as DbDdlChangeSpec;
        return { statements: ['ALTER TABLE invoices ...'], sql: 'ALTER TABLE invoices ...;', destructive: false, warnings: [] };
      },
    });
    const mysqlSession = makeSession(mysqlConn);

    render(
      <DbObjectDesigner
        api={api}
        connection={mysqlConn}
        session={mysqlSession}
        database="shop"
        objectKind="table"
        objectName="invoices"
        onEnsureSession={async () => mysqlSession}
      />,
    );

    await screen.findByDisplayValue('updated_at');

    // 编辑列 2 (amount): 生成列表达式 + STORED + UNSIGNED
    fireEvent.change(screen.getByLabelText('生成列表达式 2'), { target: { value: 'id * 10' } });
    fireEvent.change(screen.getByLabelText('生成列存储模式 2'), { target: { value: 'STORED' } });
    fireEvent.click(screen.getByRole('button', { name: '列高级属性 amount' }));
    fireEvent.click(screen.getByLabelText('无符号 amount'));

    // 编辑列 3 (updated_at): 勾选 defaultIsExpr + 高级属性 charset/collation/onUpdate
    fireEvent.click(screen.getByLabelText('默认值为表达式 3'));
    fireEvent.click(screen.getByRole('button', { name: '列高级属性 updated_at' }));
    fireEvent.change(screen.getByLabelText('列字符集 updated_at'), { target: { value: 'utf8mb4' } });
    fireEvent.change(screen.getByLabelText('列排序规则 updated_at'), { target: { value: 'utf8mb4_unicode_ci' } });
    fireEvent.change(screen.getByLabelText('列 ON UPDATE updated_at'), { target: { value: 'CURRENT_TIMESTAMP' } });

    // HTML5 拖拽列 updated_at 到 amount 行位置（从 idx=2 拖到 idx=1）
    const dragHandle = screen.getByLabelText('拖拽列 updated_at');
    const amountRow = screen.getByDisplayValue('amount').closest('tr');
    expect(amountRow).toBeTruthy();

    fireEvent.dragStart(dragHandle);
    fireEvent.dragOver(amountRow!);
    fireEvent.drop(amountRow!);
    fireEvent.dragEnd(dragHandle);

    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(alterSpec).toBeDefined());

    expect(alterSpec?.action).toBe('alter_table');
    expect(alterSpec?.table?.columns.map((c) => c.name)).toEqual(['id', 'updated_at', 'amount']);

    const updatedCol = alterSpec?.table?.columns.find((c) => c.name === 'updated_at');
    expect(updatedCol?.afterColumn).toBe('id');
    expect(updatedCol?.defaultIsExpr).toBe(true);
    expect(updatedCol?.charset).toBe('utf8mb4');
    expect(updatedCol?.collation).toBe('utf8mb4_unicode_ci');
    expect(updatedCol?.onUpdate).toBe('CURRENT_TIMESTAMP');

    const amountCol = alterSpec?.table?.columns.find((c) => c.name === 'amount');
    expect(amountCol?.afterColumn).toBe('updated_at');
    expect(amountCol?.unsigned).toBe(true);
    expect(amountCol?.generatedExpr).toBe('id * 10');
    expect(amountCol?.generatedStored).toBe(true);

    const updatedChange = alterSpec?.columnChanges?.find((ch) => ch.columnName === 'updated_at');
    expect(updatedChange?.op).toBe('modify');
    expect(updatedChange?.afterColumn).toBe('id');
  });

  it('可视化多列外键选择器：加载参照表清单、配置多列成对映射与 DEFERRABLE 并生成 DDL 规约', async () => {
    let fkSpec: DbDdlChangeSpec | undefined;
    const { api, call } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        schema: 'public',
        name: 'order_items',
        kind: 'table',
        columns: [
          { name: 'id', type: 'BIGINT', nullable: false, primaryKey: true },
          { name: 'tenant_id', type: 'BIGINT', nullable: false },
          { name: 'user_id', type: 'BIGINT', nullable: false },
        ],
        primaryKey: ['id'],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
      'db.meta.previewDDL': (params) => {
        fkSpec = params.spec as DbDdlChangeSpec;
        return { statements: ['ALTER TABLE order_items ADD CONSTRAINT ...'], sql: 'ALTER TABLE order_items ADD CONSTRAINT ...;', destructive: false, warnings: [] };
      },
    });
    const pgSession = makeSession(pgConn);

    render(
      <DbObjectDesigner
        api={api}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="table"
        objectName="order_items"
        onEnsureSession={async () => pgSession}
      />,
    );

    await screen.findByDisplayValue('user_id');
    fireEvent.click(screen.getByRole('tab', { name: /外键 \(0\)/ }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.completionIndex', expect.objectContaining({
      connectionId: pgConn.id,
      database: 'shop',
      schema: 'public',
    })));

    fireEvent.click(screen.getByRole('button', { name: '新增外键' }));
    fireEvent.change(screen.getByLabelText('参照表选择 1'), { target: { value: 'users' } });

    // 添加第 2 对列映射并映射 (tenant_id -> tenant_id), (user_id -> id)
    fireEvent.change(screen.getByLabelText('外键 1 本表列 1'), { target: { value: 'tenant_id' } });
    fireEvent.change(screen.getByLabelText('外键 1 参照列 1'), { target: { value: 'tenant_id' } });
    fireEvent.click(screen.getByRole('button', { name: '外键 1 添加列映射' }));
    fireEvent.change(screen.getByLabelText('外键 1 本表列 2'), { target: { value: 'user_id' } });
    fireEvent.change(screen.getByLabelText('外键 1 参照列 2'), { target: { value: 'id' } });

    fireEvent.change(screen.getByLabelText('外键 1 ON UPDATE'), { target: { value: 'RESTRICT' } });
    fireEvent.change(screen.getByLabelText('外键 1 ON DELETE'), { target: { value: 'CASCADE' } });
    fireEvent.click(screen.getByLabelText('外键 1 DEFERRABLE'));
    fireEvent.click(screen.getByLabelText('外键 1 INITIALLY DEFERRED'));

    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(fkSpec).toBeDefined());

    expect(fkSpec?.table?.foreignKeys).toHaveLength(1);
    expect(fkSpec?.table?.foreignKeys[0]).toMatchObject({
      refTable: 'users',
      columns: ['tenant_id', 'user_id'],
      refColumns: ['tenant_id', 'id'],
      onUpdate: 'RESTRICT',
      onDelete: 'CASCADE',
      deferrable: true,
      initiallyDeferred: true,
    });
  });

  it('触发器一键启停、物化视图双模式刷新与事件一键启停均调用 db.meta.maintainObject', async () => {
    const pgSession = makeSession(pgConn);
    const mysqlSession = makeSession(mysqlConn);

    // 1. 触发器启停
    const { api: trigApi, call: trigCall } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        schema: 'public',
        name: 'orders',
        kind: 'table',
        columns: [{ name: 'id', type: 'BIGINT', nullable: false, primaryKey: true }],
        primaryKey: ['id'],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [
          { name: 'trg_orders_audit', timing: 'AFTER', event: 'INSERT', enabled: true, statement: 'EXECUTE FUNCTION audit_fn()' },
        ],
      }),
    });
    render(
      <DbObjectDesigner
        api={trigApi}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="table"
        objectName="orders"
        onEnsureSession={async () => pgSession}
      />,
    );
    await screen.findByDisplayValue('id');
    fireEvent.click(screen.getByRole('tab', { name: /触发器 \(1\)/ }));
    fireEvent.click(screen.getByRole('button', { name: '禁用触发器 trg_orders_audit' }));
    await waitFor(() => expect(trigCall).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      connectionId: pgConn.id,
      sessionId: pgSession.sessionId,
      database: 'shop',
      schema: 'public',
      objectKind: 'trigger',
      objectName: 'trg_orders_audit',
      action: 'disable_trigger',
    })));
    // 状态刷新后切换为「启用触发器」
    const enableBtn = await screen.findByRole('button', { name: '启用触发器 trg_orders_audit' });
    fireEvent.click(enableBtn);
    await waitFor(() => expect(trigCall).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      objectKind: 'trigger',
      objectName: 'trg_orders_audit',
      action: 'enable_trigger',
    })));
    cleanup();

    // 2. 物化视图刷新与并发刷新
    const { api: mvApi, call: mvCall } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        schema: 'public',
        name: 'mv_daily_sales',
        kind: 'materialized_view',
        view: { name: 'mv_daily_sales', querySql: 'SELECT id FROM orders', materialized: true },
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
    });
    render(
      <DbObjectDesigner
        api={mvApi}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="materialized_view"
        objectName="mv_daily_sales"
        onEnsureSession={async () => pgSession}
      />,
    );
    await waitFor(() => expect(mvCall).toHaveBeenCalledWith('db.meta.inspectObject', expect.anything()));
    fireEvent.click(screen.getByRole('button', { name: '刷新数据' }));
    await waitFor(() => expect(mvCall).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      objectKind: 'materialized_view',
      objectName: 'mv_daily_sales',
      action: 'refresh_mview',
    })));
    fireEvent.click(screen.getByRole('button', { name: '并发刷新' }));
    await waitFor(() => expect(mvCall).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      objectKind: 'materialized_view',
      objectName: 'mv_daily_sales',
      action: 'refresh_mview_concurrent',
    })));
    cleanup();

    // 3. 事件立即启用 / 禁用
    const { api: evApi, call: evCall } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        name: 'ev_cleanup',
        kind: 'event',
        event: { name: 'ev_cleanup', schedule: 'EVERY 1 HOUR', body: 'DELETE FROM tmp_logs', status: 'ENABLED' },
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
    });
    render(
      <DbObjectDesigner
        api={evApi}
        connection={mysqlConn}
        session={mysqlSession}
        database="shop"
        objectKind="event"
        objectName="ev_cleanup"
        onEnsureSession={async () => mysqlSession}
      />,
    );
    await waitFor(() => expect(evCall).toHaveBeenCalledWith('db.meta.inspectObject', expect.anything()));
    fireEvent.click(screen.getByRole('button', { name: '立即禁用' }));
    await waitFor(() => expect(evCall).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      objectKind: 'event',
      objectName: 'ev_cleanup',
      action: 'disable_event',
    })));
    fireEvent.click(screen.getByRole('button', { name: '立即启用' }));
    await waitFor(() => expect(evCall).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      objectKind: 'event',
      objectName: 'ev_cleanup',
      action: 'enable_event',
    })));
  });

  it('序列设计器：展示 currentValue/isCalled 并支持 set_sequence_value 预览与执行', async () => {
    const pgSession = makeSession(pgConn);
    const { api, call } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        schema: 'public',
        name: 'seq_order_no',
        kind: 'sequence',
        sequence: {
          name: 'seq_order_no',
          dataType: 'BIGINT',
          startWith: 1,
          incrementBy: 1,
          currentValue: 512,
          isCalled: true,
        },
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
      'db.meta.previewDDL': () => ({
        statements: ["SELECT setval('\"public\".\"seq_order_no\"', 2000, false)"],
        sql: "SELECT setval('\"public\".\"seq_order_no\"', 2000, false);",
        destructive: false,
        warnings: [],
      }),
    });

    render(
      <DbObjectDesigner
        api={api}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="sequence"
        objectName="seq_order_no"
        onEnsureSession={async () => pgSession}
      />,
    );

    expect(await screen.findByText(/当前值 \(currentValue\)：512/)).toBeTruthy();
    expect(screen.getByText(/调用状态 \(isCalled\)：已调用 \(true\)/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText('序列目标当前值'), { target: { value: '2000' } });
    fireEvent.click(screen.getByLabelText('标记为已调用 (is_called)'));

    fireEvent.click(screen.getByRole('button', { name: '预览设置当前值' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.previewDDL', expect.objectContaining({
      spec: expect.objectContaining({
        action: 'set_sequence_value',
        objectKind: 'sequence',
        objectName: 'seq_order_no',
        sequenceValue: 2000,
        sequenceIsCalled: false,
      }),
    })));
    expect(await screen.findByLabelText('设置序列当前值预览SQL')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '执行设置当前值' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.applyDDL', expect.objectContaining({
      confirmed: true,
      spec: expect.objectContaining({
        action: 'set_sequence_value',
        sequenceValue: 2000,
        sequenceIsCalled: false,
      }),
    })));
    expect(await screen.findByText(/当前值 \(currentValue\)：2000/)).toBeTruthy();
    expect(screen.getByText(/调用状态 \(isCalled\)：未调用 \(false\)/)).toBeTruthy();
  });

  it('视图设计器：切换到可视化查询构建器并点击「应用到视图 SQL」回填视图查询定义', async () => {
    const pgSession = makeSession(pgConn);
    let viewSpec: DbDdlChangeSpec | undefined;
    const { api, call } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        schema: 'public',
        name: 'v_active_orders',
        kind: 'view',
        view: { name: 'v_active_orders', querySql: 'SELECT 1 AS id', orReplace: true },
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
      'db.meta.previewDDL': (params) => {
        viewSpec = params.spec as DbDdlChangeSpec;
        return {
          statements: [`CREATE OR REPLACE VIEW "v_active_orders" AS ${(viewSpec.view?.querySql ?? '')}`],
          sql: `CREATE OR REPLACE VIEW "v_active_orders" AS ${viewSpec.view?.querySql ?? ''};`,
          destructive: false,
          warnings: [],
        };
      },
    });

    render(
      <DbObjectDesigner
        api={api}
        connection={pgConn}
        session={pgSession}
        database="shop"
        schema="public"
        objectKind="view"
        objectName="v_active_orders"
        onEnsureSession={async () => pgSession}
      />,
    );

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.inspectObject', expect.anything()));

    fireEvent.click(screen.getByRole('button', { name: '可视化查询构建器' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.completionIndex', expect.anything()));

    const addOrdersBtn = await screen.findByRole('button', { name: '将 orders 加入画布' });
    fireEvent.click(addOrdersBtn);

    const applyViewSqlBtn = screen.getByRole('button', { name: /应用到视图 SQL/ });
    fireEvent.click(applyViewSqlBtn);

    // 自动切回 SQL 源码并回填生成的查询 SQL
    expect(await screen.findByText(/已将可视化构建的 SQL 回填到视图定义/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '预览 DDL' }));
    await waitFor(() => expect(viewSpec?.view?.querySql).toContain('orders'));
  });

  it('例程设计器打开执行器，且 DbRoutineRunnerModal 支持自动加载参数、IN/INOUT/OUT 绑定、DB_CONFIRM_REQUIRED 重试与多结果集展示', async () => {
    const mysqlSession = makeSession(mysqlConn);
    let execAttempt = 0;
    let lastExecParams: DbRoutineExecuteParams | undefined;

    const { api, call } = createMockBridge({
      'db.meta.inspectObject': () => ({
        database: 'shop',
        name: 'sp_calc_orders',
        kind: 'procedure',
        routine: {
          kind: 'procedure',
          name: 'sp_calc_orders',
          params: [
            { name: 'p_user_id', mode: 'IN', type: 'INT' },
            { name: 'p_tag', mode: 'INOUT', type: 'VARCHAR(32)' },
            { name: 'p_total', mode: 'OUT', type: 'DECIMAL(18,2)' },
          ],
          body: 'BEGIN SELECT 1; END',
        },
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
      }),
      'db.routine.execute': (params) => {
        execAttempt += 1;
        lastExecParams = params as unknown as DbRoutineExecuteParams;
        if (execAttempt === 1) {
          return Promise.reject({
            code: 'DB_CONFIRM_REQUIRED',
            message: '生产安全模式下执行存储过程需要二次确认。',
          });
        }
        return {
          kind: 'procedure',
          name: 'sp_calc_orders',
          returnValue: 'SUCCESS_42',
          outParams: { p_total: 1280.5, p_tag: 'vip' },
          resultSets: [
            {
              columns: [
                { name: 'order_id', dbType: 'BIGINT', canonicalType: 'int', nullable: false },
                { name: 'status', dbType: 'VARCHAR', canonicalType: 'string', nullable: true },
              ],
              rows: [
                [1001, 'paid'],
                [1002, null],
              ],
            },
            {
              columns: [
                { name: 'summary', dbType: 'VARCHAR', canonicalType: 'string', nullable: false },
              ],
              rows: [['共 2 笔订单']],
              truncated: true,
            },
          ],
          affectedRows: 2,
          elapsedMs: 24,
          executedSql: 'CALL `shop`.`sp_calc_orders`(42, NULL, @_rd_out_2);',
          warnings: ['结果集 2 已按安全阈值截断'],
        };
      },
    });

    // 1. 从例程设计器顶部「运行 (Execute)」按钮打开弹窗
    render(
      <DbObjectDesigner
        api={api}
        connection={mysqlConn}
        session={mysqlSession}
        database="shop"
        objectKind="procedure"
        objectName="sp_calc_orders"
        onEnsureSession={async () => mysqlSession}
      />,
    );
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.inspectObject', expect.anything()));
    fireEvent.click(screen.getByRole('button', { name: '运行 (Execute)' }));
    expect(await screen.findByText('运行存储过程 · sp_calc_orders')).toBeTruthy();
    cleanup();

    // 2. 独立挂载 DbRoutineRunnerModal（不传 params，自动触发 db.meta.inspectObject）
    const onSessionChange = vi.fn();
    render(
      <DbRoutineRunnerModal
        api={api}
        connection={mysqlConn}
        database="shop"
        kind="procedure"
        name="sp_calc_orders"
        onEnsureSession={async () => mysqlSession}
        onSessionChange={onSessionChange}
        onClose={() => {}}
      />,
    );

    expect(await screen.findByLabelText('参数 p_user_id 值')).toBeTruthy();
    expect(screen.getByText('输出参数（执行后回显）')).toBeTruthy();
    expect(onSessionChange).toHaveBeenCalledWith(mysqlSession);

    fireEvent.change(screen.getByLabelText('参数 p_user_id 值'), { target: { value: '42' } });
    fireEvent.click(screen.getByLabelText('参数 p_tag 置为 NULL'));

    fireEvent.click(screen.getByRole('button', { name: '执行' }));

    // 首次返回 DB_CONFIRM_REQUIRED，展示确认区域并带 confirmed: true 重试
    const confirmDialog = await screen.findByRole('alertdialog', { name: '危险执行确认' });
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认执行' }));

    await waitFor(() => expect(execAttempt).toBe(2));
    expect(lastExecParams?.confirmed).toBe(true);
    expect(lastExecParams?.args).toEqual([
      { name: 'p_user_id', mode: 'IN', type: 'INT', isNull: false, value: 42 },
      { name: 'p_tag', mode: 'INOUT', type: 'VARCHAR(32)', isNull: true, value: null },
      { name: 'p_total', mode: 'OUT', type: 'DECIMAL(18,2)' },
    ]);

    // 断言返回值卡片、OUT 参数表、多结果集标签页、耗时/影响行数、警告与实际执行 SQL
    expect(await screen.findByText('SUCCESS_42')).toBeTruthy();
    expect(screen.getByText('1280.5')).toBeTruthy();
    expect(screen.getByText('vip')).toBeTruthy();
    expect(screen.getByText('耗时 24 ms')).toBeTruthy();
    expect(screen.getByText('影响行数 2')).toBeTruthy();
    expect(screen.getByText('结果集 2 已按安全阈值截断')).toBeTruthy();

    // 默认显示结果集 1
    expect(screen.getByText('1001')).toBeTruthy();
    expect(screen.getByText('paid')).toBeTruthy();

    // 切换到结果集 2
    fireEvent.click(screen.getByRole('tab', { name: /结果集 2 \(1 行\) · 已截断/ }));
    expect(await screen.findByText('共 2 笔订单')).toBeTruthy();

    // 复制实际执行 SQL
    expect(screen.getByLabelText('实际执行 SQL').textContent).toContain('CALL `shop`.`sp_calc_orders`');
    fireEvent.click(screen.getByRole('button', { name: '复制 SQL' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('clipboard.writeText', expect.objectContaining({
      text: expect.stringContaining('CALL `shop`.`sp_calc_orders`'),
    })));
  });
});
