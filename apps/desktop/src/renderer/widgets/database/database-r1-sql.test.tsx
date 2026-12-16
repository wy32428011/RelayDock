import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbQueryHistoryItem,
  DbQueryProfileResult,
  DbSessionSummary,
  DbSqlDiagnostic,
} from '@relaydock/protocol';
import { DbConsolePane } from './console-pane';
import { computeSideBySideLineDiff, DbSqlEditor } from './sql-editor';

const baseCaps = {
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
  id: 'conn-r1-mysql',
  name: '订单主库 MySQL',
  engine: 'mysql',
  envTag: 'prod',
  color: '#e11d48',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 3306,
  databaseName: 'app_db',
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
  id: 'conn-r1-pg',
  name: '分析库 PostgreSQL',
  engine: 'postgresql',
  envTag: 'dev',
  color: '#2563eb',
  port: 5432,
  databaseName: 'shop',
  username: 'postgres',
};

const mongoConn: DbConnection = {
  ...mysqlConn,
  id: 'conn-r1-mongo',
  name: '日志 MongoDB',
  engine: 'mongodb',
  envTag: 'test',
  color: '#16a34a',
  port: 27017,
  databaseName: 'analytics',
  username: 'admin',
};

const mysqlSession: DbSessionSummary = {
  sessionId: 'sess-r1-mysql',
  connectionId: mysqlConn.id,
  connectionName: mysqlConn.name,
  engine: 'mysql',
  databaseName: 'app_db',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '8.0.36',
  capabilities: baseCaps,
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const pgSession: DbSessionSummary = {
  ...mysqlSession,
  sessionId: 'sess-r1-pg',
  connectionId: pgConn.id,
  connectionName: pgConn.name,
  engine: 'postgresql',
  databaseName: 'shop',
  serverVersion: '16.4',
};

const mongoSession: DbSessionSummary = {
  ...mysqlSession,
  sessionId: 'sess-r1-mongo',
  connectionId: mongoConn.id,
  connectionName: mongoConn.name,
  engine: 'mongodb',
  databaseName: 'analytics',
  serverVersion: '7.0.12',
};

function createMockBridge(
  overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {},
) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) {
      return await overrides[method](params);
    }
    switch (method) {
      case 'db.meta.listObjects':
        return { items: [{ kind: 'database', name: 'app_db' }, { kind: 'database', name: 'analytics' }] };
      case 'db.meta.completionIndex':
        return {
          connectionId: mysqlConn.id,
          generatedAt: '2026-12-16T00:00:00Z',
          schemas: [],
          tables: [{ name: 'orders', kind: 'table', columns: [{ name: 'id', type: 'bigint', primaryKey: true }, { name: 'amount', type: 'decimal' }] }],
          functions: ['COUNT', 'SUM'],
        };
      case 'db.query.lint':
        return { diagnostics: [] };
      case 'clipboard.writeText':
        return { ok: true };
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
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = vi.fn();
  }
  if (!Range.prototype.getClientRects) {
    Range.prototype.getClientRects = () => ({
      length: 0,
      item: () => null,
      [Symbol.iterator]: function* () {},
    } as DOMRectList);
  }
  if (!Range.prototype.getBoundingClientRect) {
    Range.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);
  }
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('Wave R1 Flagship SQL Editor & Console', () => {
  it('实时 SQL 语法与安全 Lint：450ms 防抖调用 db.query.lint、渲染波浪线装饰与可点击诊断列表', async () => {
    vi.useFakeTimers();

    const diagnostics: DbSqlDiagnostic[] = [
      {
        severity: 'error',
        code: 'SQL_DANGEROUS_DELETE',
        message: 'DELETE 语句缺少 WHERE 子句',
        suggestion: '请补充明确的 WHERE 过滤条件',
        startLine: 1,
        startCol: 1,
        endLine: 1,
        endCol: 18,
      },
      {
        severity: 'warning',
        code: 'SQL_SELECT_STAR',
        message: '避免在生产查询中使用 SELECT *',
        suggestion: '显式指定所需列名',
        startLine: 2,
        startCol: 1,
        endLine: 2,
        endCol: 10,
      },
      {
        severity: 'info',
        code: 'SQL_ORDER_NO_LIMIT',
        message: '排序查询未限制返回行数',
        startLine: 2,
        startCol: 20,
        endLine: 2,
        endCol: 30,
      },
    ];

    const { api, call } = createMockBridge({
      'db.query.lint': () => ({ diagnostics }),
    });

    const sqlText = 'DELETE FROM orders;\nSELECT * FROM users ORDER BY id;';
    const { container } = render(
      <DbSqlEditor
        api={api}
        connections={[mysqlConn]}
        connection={mysqlConn}
        session={mysqlSession}
        database="app_db"
        sql={sqlText}
        snippets={[]}
        onChangeSql={() => {}}
        onChangeTarget={() => {}}
        onEnsureSession={async () => mysqlSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    // 400ms 时尚未到达 450ms 防抖阈值，不应触发 db.query.lint
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    expect(call).not.toHaveBeenCalledWith('db.query.lint', expect.anything());

    // 推进超过 450ms 后触发 lint
    await act(async () => {
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(call).toHaveBeenCalledWith('db.query.lint', {
      engine: 'mysql',
      sql: sqlText,
      database: 'app_db',
      connectionId: mysqlConn.id,
    });

    // 状态栏汇总与可点击诊断列表展示
    const lintBar = screen.getByLabelText('SQL 实时诊断栏');
    expect(lintBar.textContent).toContain('1 错误');
    expect(lintBar.textContent).toContain('1 警告');
    expect(lintBar.textContent).toContain('1 提示');

    const diagList = screen.getByLabelText('SQL 实时诊断列表');
    expect(diagList.textContent).toContain('SQL_DANGEROUS_DELETE');
    expect(diagList.textContent).toContain('请补充明确的 WHERE 过滤条件');
    expect(diagList.textContent).toContain('SQL_SELECT_STAR');
    expect(diagList.textContent).toContain('SQL_ORDER_NO_LIMIT');

    // 验证 CodeMirror 6 编辑器内渲染了错误/警告/信息波浪线装饰类名
    expect(container.querySelector('.db-cm-diag-error')).toBeTruthy();
    expect(container.querySelector('.db-cm-diag-warning')).toBeTruthy();
    expect(container.querySelector('.db-cm-diag-info')).toBeTruthy();

    // 点击诊断条目不抛出错误并聚焦跳转
    const firstDiagBtn = within(diagList).getAllByRole('button')[0];
    fireEvent.click(firstDiagBtn);
    expect(firstDiagBtn.textContent).toContain('L1:1');
  });

  it('Profile / Analyze 深度剖析面板：完整渲染 MySQL stages/statusDelta 与 PG Buffers/Loops/Filter 指标', async () => {
    const mysqlProfile: DbQueryProfileResult = {
      engine: 'mysql',
      elapsedMs: 48.6,
      planningTimeMs: 1.2,
      executionTimeMs: 47.4,
      stages: [
        {
          status: 'Sending data',
          durationSec: 0.036,
          cpuUserSec: 0.012,
          cpuSystemSec: 0.004,
          contextVoluntary: 15,
          contextInvoluntary: 2,
          blockOpsIn: 64,
          blockOpsOut: 8,
          sourceFunction: 'exec_select',
        },
        {
          status: 'Creating sort index',
          durationSec: 0.012,
          cpuUserSec: 0.005,
          cpuSystemSec: 0.001,
          contextVoluntary: 4,
          contextInvoluntary: 0,
          blockOpsIn: 16,
          blockOpsOut: 0,
          sourceFunction: 'filesort',
        },
      ],
      statusDelta: {
        Handler_read_rnd_next: 12400,
        Created_tmp_disk_tables: 1,
        Sort_rows: 320,
      },
      rawText: 'Status: Sending data | Duration: 0.036000',
    };

    const { api: mysqlApi, call: mysqlCall } = createMockBridge({
      'db.query.profile': () => mysqlProfile,
    });

    const { container } = render(
      <DbSqlEditor
        api={mysqlApi}
        connections={[mysqlConn]}
        connection={mysqlConn}
        session={mysqlSession}
        database="app_db"
        sql="SELECT id, total FROM orders ORDER BY created_at DESC;"
        snippets={[]}
        onChangeSql={() => {}}
        onChangeTarget={() => {}}
        onEnsureSession={async () => mysqlSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '性能剖析' }));

    await waitFor(() => expect(mysqlCall).toHaveBeenCalledWith('db.query.profile', {
      sessionId: mysqlSession.sessionId,
      sql: 'SELECT id, total FROM orders ORDER BY created_at DESC;',
      analyze: true,
    }));

    const panel = await screen.findByLabelText('性能剖析面板');
    expect(panel.textContent).toContain('48.6 ms');
    expect(panel.textContent).toContain('1.2 ms');
    expect(panel.textContent).toContain('47.4 ms');
    expect(panel.textContent).toContain('Sending data');
    expect(panel.textContent).toContain('exec_select');
    expect(panel.textContent).toContain('Handler_read_rnd_next');
    expect(panel.textContent).toContain('+12400');
    expect(panel.textContent).toContain('Created_tmp_disk_tables');
    expect(panel.textContent).toContain('Sort_rows');
    expect(container.querySelectorAll('.db-profile-stage-bar').length).toBe(2);
    expect(panel.textContent).toContain('Status: Sending data');

    cleanup();

    // 验证 PostgreSQL EXPLAIN ANALYZE + BUFFERS 全量指标在 Profile 面板与 Explain 面板均完整展示
    const pgProfile: DbQueryProfileResult = {
      engine: 'postgresql',
      elapsedMs: 18.4,
      planningTimeMs: 0.65,
      executionTimeMs: 17.75,
      stages: [],
      statusDelta: {},
      explainNodes: [
        {
          id: 'pg-n1',
          operation: 'Index Scan',
          relation: 'orders',
          indexName: 'idx_orders_status',
          estimatedRows: 120,
          actualRows: 95,
          cost: 42.8,
          actualTimeMs: 12.3,
          loops: 3,
          sharedHitBlocks: 180,
          sharedReadBlocks: 20,
          sharedDirtiedBlocks: 4,
          sharedWrittenBlocks: 1,
          tempReadBlocks: 6,
          tempWrittenBlocks: 5,
          filter: "(status = 'paid')",
          rowsRemovedByFilter: 19,
          children: [],
        },
      ],
      rawText: 'Index Scan using idx_orders_status on orders (actual rows=95 loops=3)',
    };

    const { api: pgApi } = createMockBridge({
      'db.query.profile': () => pgProfile,
    });

    render(
      <DbSqlEditor
        api={pgApi}
        connections={[pgConn]}
        connection={pgConn}
        session={pgSession}
        database="shop"
        sql="SELECT * FROM orders WHERE status = 'paid';"
        snippets={[]}
        onChangeSql={() => {}}
        onChangeTarget={() => {}}
        onEnsureSession={async () => pgSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '性能剖析' }));
    const pgPanel = await screen.findByLabelText('性能剖析面板');
    expect(pgPanel.textContent).toContain('循环次数: 3');
    expect(pgPanel.textContent).toContain('Shared Hit: 180');
    expect(pgPanel.textContent).toContain('Shared Read: 20');
    expect(pgPanel.textContent).toContain('Shared Dirtied: 4');
    expect(pgPanel.textContent).toContain('Shared Written: 1');
    expect(pgPanel.textContent).toContain('缓存命中率: 90.0%');
    expect(pgPanel.textContent).toContain('Temp Read: 6');
    expect(pgPanel.textContent).toContain('Temp Written: 5');
    expect(pgPanel.textContent).toContain("过滤条件: (status = 'paid')");
    expect(pgPanel.textContent).toContain('过滤移除行数: 19');
  });

  it('结果集 Pin 固定：跨次执行保留已固定结果集并支持一键结果集对比', async () => {
    let runCount = 0;
    const emitBox: { emit?: (event: CoreEvent) => void } = {};
    const { api, emit } = createMockBridge({
      'db.query.execute': () => {
        runCount += 1;
        const execId = `exec-rs-${runCount}`;
        const rows = runCount === 1
          ? [
              [1, 'Alice', 300],
              [2, 'Bob', 120],
              [3, 'Charlie', 500],
            ]
          : [
              [1, 'Alice', 350],
              [2, 'Bob', 120],
            ];
        queueMicrotask(() => {
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.meta',
            data: {
              executionId: execId,
              resultIndex: 0,
              statementIndex: 0,
              columns: [
                { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true },
                { name: 'customer', dbType: 'varchar', canonicalType: 'string', nullable: false },
                { name: 'amount', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
              ],
              editable: false,
              hasRows: true,
            },
          });
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.chunk',
            data: { executionId: execId, resultIndex: 0, offset: 0, rows, hasMore: false },
          });
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.done',
            data: { executionId: execId, status: 'succeeded', elapsedMs: 9, statementCount: 1, resultSetCount: 1 },
          });
        });
        return { executionId: execId, statementCount: 1 };
      },
    });
    emitBox.emit = emit;

    const { container } = render(
      <DbSqlEditor
        api={api}
        connections={[mysqlConn]}
        connection={mysqlConn}
        session={mysqlSession}
        database="app_db"
        sql="SELECT id, customer, amount FROM orders;"
        snippets={[]}
        onChangeSql={() => {}}
        onChangeTarget={() => {}}
        onEnsureSession={async () => mysqlSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    // 1. 首次执行 SQL 并固定结果集
    fireEvent.click(screen.getByRole('button', { name: '运行' }));
    expect(await screen.findByText('Charlie')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '固定结果' }));
    expect(container.querySelector('.db-result-pinned')).toBeTruthy();

    // 2. 再次执行 SQL：已固定结果集保留，新结果集追加在后
    fireEvent.click(screen.getByRole('button', { name: '运行' }));
    expect(await screen.findByText('350')).toBeTruthy();

    const resultTabs = within(screen.getByRole('tablist', { name: '查询结果标签' })).getAllByRole('tab');
    const resultTabLabels = resultTabs.map((t) => t.textContent ?? '');
    expect(resultTabLabels[0]).toContain('结果 1 (3)');
    expect(resultTabLabels[1]).toContain('结果 1 (2)');

    // 一键对比两个结果集，应高亮 300 -> 350 差异
    fireEvent.click(screen.getByRole('button', { name: '对比结果集' }));
    const compareHeading = await screen.findByRole('heading', { name: '查询结果集对比' });
    const compareDialog = compareHeading.closest('dialog')!;
    expect(compareDialog.textContent).toContain('300 → 350');
    fireEvent.click(within(compareDialog).getByRole('button', { name: '关闭' }));
  });

  it('结果集工作台：本地排序、Transpose 转置、快速搜索筛选与 CSV 导出', async () => {
    const emitBox: { emit?: (event: CoreEvent) => void } = {};
    const { api, call, emit } = createMockBridge({
      'db.query.execute': () => {
        const execId = 'exec-sort-export-1';
        queueMicrotask(() => {
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.meta',
            data: {
              executionId: execId,
              resultIndex: 0,
              statementIndex: 0,
              columns: [
                { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true },
                { name: 'customer', dbType: 'varchar', canonicalType: 'string', nullable: false },
                { name: 'amount', dbType: 'decimal', canonicalType: 'decimal', nullable: false },
              ],
              editable: false,
              hasRows: true,
            },
          });
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.chunk',
            data: {
              executionId: execId,
              resultIndex: 0,
              offset: 0,
              rows: [
                [1, 'Alice', 300],
                [2, 'Bob', 120],
                [3, 'Charlie', 500],
              ],
              hasMore: false,
            },
          });
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.done',
            data: { executionId: execId, status: 'succeeded', elapsedMs: 7, statementCount: 1, resultSetCount: 1 },
          });
        });
        return { executionId: execId, statementCount: 1 };
      },
      'dialog.pick': () => ({ token: 'tok-export-res', name: 'query-result-1.csv' }),
      'dialog.export': () => ({ ok: true }),
    });
    emitBox.emit = emit;

    const { container } = render(
      <DbSqlEditor
        api={api}
        connections={[mysqlConn]}
        connection={mysqlConn}
        session={mysqlSession}
        database="app_db"
        sql="SELECT id, customer, amount FROM orders;"
        snippets={[]}
        onChangeSql={() => {}}
        onChangeTarget={() => {}}
        onEnsureSession={async () => mysqlSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '运行' }));
    expect(await screen.findByText('Charlie')).toBeTruthy();

    // 本地排序（按 amount 升序 -> 120 在最前）
    fireEvent.click(screen.getByRole('button', { name: /amount/i }));
    const firstDataRowAfterAsc = container.querySelector('.db-data-table tbody tr[data-index="0"]');
    expect(firstDataRowAfterAsc?.textContent).toContain('Bob');

    // 转置视图
    fireEvent.click(screen.getByRole('tab', { name: '转置' }));
    const transposeTable = await screen.findByLabelText('结果集转置视图');
    expect(transposeTable.textContent).toContain('字段名');
    expect(transposeTable.textContent).toContain('customer');
    expect(transposeTable.textContent).toContain('Alice');

    // 切回表格视图并用快速搜索筛选出 Alice，随后导出 CSV
    fireEvent.click(screen.getByRole('tab', { name: '表格' }));
    fireEvent.change(screen.getByLabelText('结果集快速搜索'), { target: { value: 'Alice' } });
    expect(screen.getByText('匹配 1 / 3 行')).toBeTruthy();
    expect(screen.queryByText('Charlie')).toBeNull();

    fireEvent.change(screen.getByLabelText('结果集导出格式'), { target: { value: 'csv' } });
    fireEvent.click(screen.getByRole('button', { name: '导出文件' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', expect.objectContaining({
      purpose: 'export',
    })));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.export', {
      token: 'tok-export-res',
      text: 'id,customer,amount\n1,Alice,300',
    }));
  });

  it('SQL 历史对比 Diff 弹窗：拉取 db.query.history.list、LCS 并排增删对比并支持一键载入编辑器', async () => {
    const pureDiff = computeSideBySideLineDiff(
      'SELECT id\nFROM orders\nWHERE status = 1;',
      'SELECT id, total\nFROM orders\nWHERE status = 2\nLIMIT 50;',
    );
    expect(pureDiff.unchangedCount).toBe(1);
    expect(pureDiff.removedCount).toBe(2);
    expect(pureDiff.addedCount).toBe(3);

    const historyList: DbQueryHistoryItem[] = [
      {
        id: 'hist-r1-1',
        connectionId: mysqlConn.id,
        connectionName: mysqlConn.name,
        engine: 'mysql',
        databaseName: 'app_db',
        sqlPreview: 'SELECT id, amount\nFROM orders\nWHERE status = \'paid\'\nLIMIT 100;',
        sqlHash: 'h1',
        status: 'succeeded',
        elapsedMs: 14,
        executedAt: '2026-12-16 09:00:00',
      },
      {
        id: 'hist-r1-2',
        connectionId: mysqlConn.id,
        connectionName: mysqlConn.name,
        engine: 'mysql',
        databaseName: 'app_db',
        sqlPreview: 'SELECT id\nFROM orders;',
        sqlHash: 'h2',
        status: 'succeeded',
        elapsedMs: 8,
        executedAt: '2026-12-16 08:30:00',
      },
    ];

    const onChangeSql = vi.fn();
    const { api, call } = createMockBridge({
      'db.query.history.list': () => historyList,
    });

    render(
      <DbSqlEditor
        api={api}
        connections={[mysqlConn]}
        connection={mysqlConn}
        session={mysqlSession}
        database="app_db"
        sql={'SELECT id\nFROM orders\nWHERE status = \'pending\';'}
        snippets={[]}
        onChangeSql={onChangeSql}
        onChangeTarget={() => {}}
        onEnsureSession={async () => mysqlSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '历史对比' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.query.history.list', {
      connectionId: mysqlConn.id,
      limit: 50,
    }));

    const diffGrid = await screen.findByLabelText('SQL 逐行对比视图');
    expect(diffGrid.querySelector('[data-diff-kind="del"]')).toBeTruthy();
    expect(diffGrid.querySelector('[data-diff-kind="add"]')).toBeTruthy();
    expect(diffGrid.textContent).toContain('LIMIT 100;');

    fireEvent.click(screen.getByRole('button', { name: '载入到编辑器' }));
    expect(onChangeSql).toHaveBeenCalledWith(historyList[0].sqlPreview);
  });

  it('DbConsolePane：执行 SQL 与元命令、库切换通知、↑↓ 历史翻阅、危险命令二次确认与 MongoDB 模式', async () => {
    const onDatabaseChange = vi.fn();
    const onSessionChange = vi.fn();
    let dropAttempts = 0;

    const { api, call } = createMockBridge({
      'db.console.exec': (params) => {
        const input = String(params.input ?? '');
        if (input === '\\dt') {
          return {
            outputLines: ['当前库包含 2 张表'],
            columns: [{ name: 'table_name', dbType: 'varchar', canonicalType: 'string', nullable: false }],
            rows: [['orders'], ['users']],
            elapsedMs: 4,
            isMetaCommand: true,
          };
        }
        if (input === '\\c analytics') {
          return {
            outputLines: ['已切换数据库至 analytics'],
            elapsedMs: 3,
            currentDatabase: 'analytics',
            isMetaCommand: true,
          };
        }
        if (input === 'DROP TABLE orders;') {
          dropAttempts += 1;
          if (!params.confirmed) {
            throw Object.assign(new Error('高危 DDL 操作需显式确认'), {
              code: 'DANGEROUS_SQL_CONFIRMATION_REQUIRED',
            });
          }
          return {
            outputLines: ['表 orders 已删除'],
            affectedRows: 0,
            elapsedMs: 11,
          };
        }
        return {
          outputLines: ['OK'],
          columns: [
            { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false },
            { name: 'note', dbType: 'varchar', canonicalType: 'string', nullable: true },
          ],
          rows: [[101, null]],
          affectedRows: 1,
          elapsedMs: 6,
        };
      },
    });

    render(
      <DbConsolePane
        api={api}
        connection={mysqlConn}
        session={mysqlSession}
        database="app_db"
        onEnsureSession={async () => mysqlSession}
        onSessionChange={onSessionChange}
        onDatabaseChange={onDatabaseChange}
      />,
    );

    const input = screen.getByLabelText('控制台命令输入') as HTMLTextAreaElement;

    // 1. 快捷插入元命令 \dt 并按 Enter 执行
    fireEvent.click(screen.getByRole('button', { name: '\\dt' }));
    expect(input.value).toBe('\\dt');
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.console.exec', {
      sessionId: mysqlSession.sessionId,
      input: '\\dt',
    }));
    const outputLog = screen.getByLabelText('控制台输出区');
    expect(await within(outputLog).findByText('orders')).toBeTruthy();
    expect(within(outputLog).getByText('元命令')).toBeTruthy();

    // 2. 切库元命令 \c analytics 触发 onDatabaseChange 与 onSessionChange
    fireEvent.change(input, { target: { value: '\\c analytics' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(onDatabaseChange).toHaveBeenCalledWith('analytics'));
    expect(onSessionChange).toHaveBeenCalledWith(expect.objectContaining({ databaseName: 'analytics' }));
    expect(screen.getByLabelText('当前数据库').textContent).toContain('analytics');

    // 3. ↑ / ↓ 翻阅历史命令并还原草稿
    fireEvent.change(input, { target: { value: 'SELECT 1' } });
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('\\c analytics');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(input.value).toBe('\\dt');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('\\c analytics');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.value).toBe('SELECT 1');

    // 4. 危险命令触发 DANGEROUS_SQL_CONFIRMATION_REQUIRED 二次确认后携带 confirmed: true 重试
    fireEvent.change(input, { target: { value: 'DROP TABLE orders;' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByRole('heading', { name: '高危命令安全确认' })).toBeTruthy();
    expect(dropAttempts).toBe(1);
    fireEvent.click(screen.getByRole('button', { name: '确认执行' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.console.exec', {
      sessionId: mysqlSession.sessionId,
      input: 'DROP TABLE orders;',
      confirmed: true,
    }));
    expect(await within(outputLog).findByText('表 orders 已删除')).toBeTruthy();

    // 5. 清屏
    fireEvent.click(screen.getByRole('button', { name: '清屏' }));
    expect(within(outputLog).queryByText('表 orders 已删除')).toBeNull();

    cleanup();

    // 6. MongoDB 引擎显示专属快捷命令与 mongo [analytics]> 提示符
    const { api: mongoApi, call: mongoCall } = createMockBridge({
      'db.console.exec': () => ({
        outputLines: ['analytics  0.045GB', 'local      0.000GB'],
        elapsedMs: 5,
        isMetaCommand: true,
      }),
    });

    render(
      <DbConsolePane
        api={mongoApi}
        connection={mongoConn}
        session={mongoSession}
        database="analytics"
        onEnsureSession={async () => mongoSession}
        onSessionChange={() => {}}
      />,
    );

    expect(screen.getAllByText('mongo [analytics]>').length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: 'show collections' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'db.stats()' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'show dbs' }));
    const mongoInput = screen.getByLabelText('控制台命令输入') as HTMLTextAreaElement;
    expect(mongoInput.value).toBe('show dbs');
    fireEvent.click(screen.getByRole('button', { name: '执行' }));

    await waitFor(() => expect(mongoCall).toHaveBeenCalledWith('db.console.exec', {
      sessionId: mongoSession.sessionId,
      input: 'show dbs',
    }));
    expect(await screen.findByText(/analytics\s+0\.045GB/)).toBeTruthy();
  });

  it('大结果集虚拟滚动、多格式导出 (JSON/INSERT SQL)、EXPLAIN 面板 PG Buffer 指标与 Console Shift+Enter/帮助', async () => {
    const emitBox: { emit?: (event: CoreEvent) => void } = {};
    const bigRows = Array.from({ length: 400 }, (_, i) => [i + 1, `item-${i + 1}`]);
    const { api, call, emit } = createMockBridge({
      'db.query.execute': () => {
        queueMicrotask(() => {
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.meta',
            data: {
              executionId: 'exec-big-1',
              resultIndex: 0,
              statementIndex: 0,
              columns: [
                { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true },
                { name: 'title', dbType: 'varchar', canonicalType: 'string', nullable: false },
              ],
              editable: false,
              hasRows: true,
            },
          });
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.chunk',
            data: { executionId: 'exec-big-1', resultIndex: 0, offset: 0, rows: bigRows, hasMore: false },
          });
          emitBox.emit?.({
            v: 1,
            type: 'event',
            topic: 'db.query.done',
            data: { executionId: 'exec-big-1', status: 'succeeded', elapsedMs: 22, statementCount: 1, resultSetCount: 1 },
          });
        });
        return { executionId: 'exec-big-1', statementCount: 1 };
      },
      'db.query.explain': () => ({
        engine: 'postgresql',
        format: 'json',
        raw: '{}',
        planNodes: [
          {
            id: 'exp-pg-1',
            operation: 'Seq Scan',
            relation: 'items',
            estimatedRows: 400,
            actualRows: 400,
            cost: 120,
            actualTimeMs: 4.5,
            loops: 2,
            sharedHitBlocks: 50,
            sharedReadBlocks: 10,
            tempReadBlocks: 2,
            tempWrittenBlocks: 2,
            filter: '(id > 0)',
            rowsRemovedByFilter: 5,
            children: [],
          },
        ],
      }),
    });
    emitBox.emit = emit;

    const { container } = render(
      <DbSqlEditor
        api={api}
        connections={[pgConn]}
        connection={pgConn}
        session={pgSession}
        database="shop"
        sql="SELECT id, title FROM items;"
        snippets={[]}
        onChangeSql={() => {}}
        onChangeTarget={() => {}}
        onEnsureSession={async () => pgSession}
        onSessionChange={() => {}}
        onRefreshSnippets={() => {}}
        onSavedQueryCreated={() => {}}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '运行' }));
    expect(await screen.findByText('共 400 行')).toBeTruthy();

    // 虚拟滚动验证：400 行仅渲染有限 DOM 行（远小于 400）
    const renderedRows = container.querySelectorAll('.db-data-table tbody tr[data-index]');
    expect(renderedRows.length).toBeGreaterThan(0);
    expect(renderedRows.length).toBeLessThan(150);

    // 过滤到 1 行后复制 INSERT SQL 到剪贴板
    fireEvent.change(screen.getByLabelText('结果集快速搜索'), { target: { value: 'item-400' } });
    expect(screen.getByText('匹配 1 / 400 行')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('结果集导出格式'), { target: { value: 'sql' } });
    fireEvent.click(screen.getByRole('button', { name: '复制 INSERT SQL' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('clipboard.writeText', {
      text: 'INSERT INTO "query_result" ("id", "title") VALUES (400, \'item-400\');',
    }));

    // EXPLAIN 面板同样展示 PG Buffers/Loops/Filter 指标
    fireEvent.click(screen.getByRole('button', { name: 'EXPLAIN' }));
    const explainTree = await screen.findByLabelText('可视化执行计划树');
    expect(explainTree.textContent).toContain('循环次数: 2');
    expect(explainTree.textContent).toContain('Shared Hit: 50');
    expect(explainTree.textContent).toContain('Temp Read: 2');
    expect(explainTree.textContent).toContain('过滤移除行数: 5');

    cleanup();

    // Console Shift+Enter 换行不触发执行，命令帮助可展开
    const { api: consoleApi, call: consoleCall } = createMockBridge();
    render(
      <DbConsolePane
        api={consoleApi}
        connection={pgConn}
        session={pgSession}
        database="shop"
        onEnsureSession={async () => pgSession}
        onSessionChange={() => {}}
      />,
    );
    const ta = screen.getByLabelText('控制台命令输入') as HTMLTextAreaElement;
    fireEvent.change(ta, { target: { value: 'SELECT 1' } });
    fireEvent.keyDown(ta, { key: 'Enter', shiftKey: true });
    expect(consoleCall).not.toHaveBeenCalledWith('db.console.exec', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: '命令帮助' }));
    expect(screen.getByLabelText('控制台命令帮助').textContent).toContain('Shift+Enter');
  }, 15_000);
});
