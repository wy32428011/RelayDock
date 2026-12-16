import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbDocFormat,
  DbObjectSummary,
  DbSessionSummary,
} from '@relaydock/protocol';
import { dbDataFileFormats, dbDocFormats } from '@relaydock/protocol';
import { DB_DOC_FORMAT_CARDS, DbDocGeneratorModal } from './doc-generator-modal';
import { DbExplorerSidebar } from './explorer';
import { DatabaseWorkspace } from './index';
import { useDbStore } from './store';
import { DB_DATA_FORMAT_META, DEFAULT_DRIVER_CATALOG, makeNodeKey } from './utils';

const mysqlConn: DbConnection = {
  id: 'conn-r3-mysql',
  name: '订单主库 MySQL',
  engine: 'mysql',
  envTag: 'prod',
  readOnly: false,
  safeMode: true,
  host: '10.20.0.10',
  port: 3306,
  databaseName: 'shop',
  username: 'doc_reader',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'preferred',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const pgConn: DbConnection = {
  id: 'conn-r3-pg',
  name: '分析数仓 PG',
  engine: 'postgresql',
  envTag: 'staging',
  readOnly: false,
  safeMode: true,
  host: '10.20.0.11',
  port: 5432,
  databaseName: 'analytics',
  username: 'pg_doc',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'required',
  options: { postgresql: { schema: 'public' } },
  sortOrder: 1,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const redisConn: DbConnection = {
  id: 'conn-r3-redis',
  name: '缓存 Redis',
  engine: 'redis',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '10.20.0.12',
  port: 6379,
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

const mysqlSession: DbSessionSummary = {
  sessionId: 'sess-r3-mysql',
  connectionId: mysqlConn.id,
  connectionName: mysqlConn.name,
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
  { kind: 'table', name: 'orders', rowCountEstimate: 12000, comment: '订单主表' },
  { kind: 'table', name: 'order_items', rowCountEstimate: 35000, comment: '订单明细表' },
  { kind: 'table', name: 'customers', rowCountEstimate: 4200, comment: '客户资料表' },
];

function createMockBridge(overrides: Record<string, (params?: unknown) => unknown> = {}) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params?: unknown) => {
    if (method in overrides) return overrides[method](params);
    switch (method) {
      case 'db.driver.catalog':
        return { drivers: DEFAULT_DRIVER_CATALOG };
      case 'db.connection.presets':
        return { presets: [] };
      case 'db.group.list':
        return [];
      case 'db.connection.list':
        return [mysqlConn, pgConn, redisConn];
      case 'db.session.list':
        return [mysqlSession];
      case 'db.session.open':
        return mysqlSession;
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
      case 'dialog.pick': {
        const p = params as { defaultName?: string };
        return {
          token: 'tok-r3-doc-00000000000000000000000000000001',
          name: p?.defaultName || 'db-doc.docx',
        };
      }
      case 'db.doc.generate': {
        const p = params as { format?: DbDocFormat; tables?: string[] };
        const tblCount = p?.tables?.length ? p.tables.length : 3;
        if (p?.format === 'pdf') {
          return {
            format: 'pdf',
            tableCount: tblCount,
            viewCount: 2,
            routineCount: 1,
            html: '<!doctype html><html><body><h1>Database Doc</h1></body></html>',
            elapsedMs: 145,
          };
        }
        return {
          format: p?.format ?? 'docx',
          tableCount: tblCount,
          viewCount: 2,
          routineCount: 1,
          bytesWritten: 28672,
          elapsedMs: 120,
        };
      }
      case 'dialog.printPdf':
        return { bytesWritten: 65536 };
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
});

beforeEach(() => {
  useDbStore.getState().reset();
});

afterEach(() => {
  cleanup();
});

describe('Wave R3 数据格式字典（DB_DATA_FORMAT_META）', () => {
  it('完整覆盖协议层全部 14 种数据格式（含 5 种 Wave R3 新格式）', () => {
    expect(dbDataFileFormats).toHaveLength(14);
    expect(Object.keys(DB_DATA_FORMAT_META)).toHaveLength(14);

    for (const fmt of dbDataFileFormats) {
      const meta = DB_DATA_FORMAT_META[fmt];
      expect(meta, `缺少格式元数据: ${fmt}`).toBeDefined();
      expect(meta.label.trim().length).toBeGreaterThan(0);
      expect(meta.ext.startsWith('.')).toBe(true);
    }

    expect(DB_DATA_FORMAT_META.fixed_width).toEqual({ label: '固定宽度文本 (TXT)', ext: '.txt' });
    expect(DB_DATA_FORMAT_META.markdown).toEqual({ label: 'Markdown 表格 (.md)', ext: '.md' });
    expect(DB_DATA_FORMAT_META.yaml).toEqual({ label: 'YAML (.yaml)', ext: '.yaml' });
    expect(DB_DATA_FORMAT_META.bson).toEqual({ label: 'BSON 文档流 (.bson)', ext: '.bson' });
    expect(DB_DATA_FORMAT_META.resp).toEqual({ label: 'Redis RESP 快照 (.resp)', ext: '.resp' });

    // Preserve legacy optional flags
    expect(DB_DATA_FORMAT_META.csv.supportsDelimiter).toBe(true);
    expect(DB_DATA_FORMAT_META.xlsx.supportsSheet).toBe(true);
  });

  it('文档格式卡片覆盖全部 5 种 DbDocFormat', () => {
    expect(DB_DOC_FORMAT_CARDS.map((c) => c.id).sort()).toEqual([...dbDocFormats].sort());
  });
});

describe('Wave R3 实库一键生成数据库文档弹窗（DbDocGeneratorModal）', () => {
  it('默认生成 Word (.docx) 文档：完整执行 dialog.pick → db.doc.generate 并展示摘要', async () => {
    const { api, call } = createMockBridge();
    const onGenerated = vi.fn();

    render(
      <DbDocGeneratorModal
        api={api}
        connections={[mysqlConn, pgConn, redisConn]}
        defaultConnectionId={mysqlConn.id}
        defaultDatabase="shop"
        onCancel={() => {}}
        onGenerated={onGenerated}
      />,
    );

    // Wait for table list to load via db.meta.listObjects
    expect(await screen.findByText('orders')).toBeTruthy();
    expect(screen.getByText('order_items')).toBeTruthy();
    expect(screen.getByText('customers')).toBeTruthy();

    // Non-relational Redis connection should be excluded from selectable options
    const connSelect = screen.getByLabelText('源数据库连接') as HTMLSelectElement;
    expect(Array.from(connSelect.options).map((o) => o.value)).toEqual([mysqlConn.id, pgConn.id]);

    // Default title matches `<连接名> - <库名> 数据库设计文档`
    const titleInput = screen.getByLabelText('文档标题') as HTMLInputElement;
    expect(titleInput.value).toBe('订单主库 MySQL - shop 数据库设计文档');

    // Default checkboxes: indexes & foreign keys checked; views/routines/triggers/sampleRows unchecked
    expect((screen.getByLabelText('索引明细') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('外键关系') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('视图') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('附带示例数据') as HTMLInputElement).checked).toBe(false);

    // Click generate
    fireEvent.click(screen.getByRole('button', { name: /生成并导出 Word/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'dbModelExport',
        defaultName: expect.stringMatching(/\.docx$/),
      });
      expect(call).toHaveBeenCalledWith('db.doc.generate', {
        connectionId: mysqlConn.id,
        database: 'shop',
        format: 'docx',
        outputToken: 'tok-r3-doc-00000000000000000000000000000001',
        title: '订单主库 MySQL - shop 数据库设计文档',
        includeViews: false,
        includeRoutines: false,
        includeTriggers: false,
        includeIndexes: true,
        includeForeignKeys: true,
        includeSampleRows: false,
      });
    });

    // Should NOT call dialog.printPdf for docx
    expect(call).not.toHaveBeenCalledWith('dialog.printPdf', expect.anything());

    // Summary rendered inside modal
    const summary = await screen.findByRole('status', { name: '文档生成结果摘要' });
    expect(within(summary).getByText(/3 张/)).toBeTruthy();
    expect(within(summary).getByText(/2 个/)).toBeTruthy();
    expect(within(summary).getByText(/1 个/)).toBeTruthy();
    expect(within(summary).getByText(/28672 B/)).toBeTruthy();
    expect(onGenerated).toHaveBeenCalledWith(expect.objectContaining({
      format: 'docx',
      tableCount: 3,
      viewCount: 2,
      routineCount: 1,
      bytesWritten: 28672,
    }));
  });

  it('生成 PDF 文档：执行 dialog.pick → db.doc.generate(format:"pdf", 无 outputToken) → dialog.printPdf 完整离线链路', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': () => ({
        token: 'tok-r3-pdf-00000000000000000000000000000002',
        name: 'shop-doc.pdf',
      }),
    });

    render(
      <DbDocGeneratorModal
        api={api}
        connections={[mysqlConn]}
        defaultConnectionId={mysqlConn.id}
        defaultDatabase="shop"
        onCancel={() => {}}
      />,
    );

    await screen.findByText('orders');

    // Select PDF format card
    fireEvent.click(screen.getByRole('radio', { name: /PDF 文档 \(\.pdf\)/ }));
    fireEvent.click(screen.getByRole('button', { name: /生成并导出 PDF/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'dbModelExport',
        defaultName: expect.stringMatching(/\.pdf$/),
      });
      expect(call).toHaveBeenCalledWith('db.doc.generate', {
        connectionId: mysqlConn.id,
        database: 'shop',
        format: 'pdf',
        title: '订单主库 MySQL - shop 数据库设计文档',
        includeViews: false,
        includeRoutines: false,
        includeTriggers: false,
        includeIndexes: true,
        includeForeignKeys: true,
        includeSampleRows: false,
      });
      expect(call).toHaveBeenCalledWith('dialog.printPdf', {
        token: 'tok-r3-pdf-00000000000000000000000000000002',
        title: '订单主库 MySQL - shop 数据库设计文档',
        html: '<!doctype html><html><body><h1>Database Doc</h1></body></html>',
        pageSize: 'A4',
      });
    });

    // Verify db.doc.generate call for pdf did NOT include outputToken
    const docGenCall = call.mock.calls.find(([m]) => m === 'db.doc.generate');
    expect(docGenCall).toBeDefined();
    expect(docGenCall?.[1]).not.toHaveProperty('outputToken');

    const summary = await screen.findByRole('status', { name: '文档生成结果摘要' });
    expect(within(summary).getByText(/shop-doc\.pdf/)).toBeTruthy();
    expect(within(summary).getByText(/65536 B/)).toBeTruthy();
  });

  it('支持切换 PG Schema、筛选指定表集合、勾选全部内容项与示例行数（1..20）参数传递', async () => {
    const { api, call } = createMockBridge();

    render(
      <DbDocGeneratorModal
        api={api}
        connections={[mysqlConn, pgConn]}
        defaultConnectionId={mysqlConn.id}
        defaultDatabase="shop"
        onCancel={() => {}}
      />,
    );

    await screen.findByText('orders');

    // Switch to PostgreSQL connection -> auto-populates database + schema + title
    fireEvent.change(screen.getByLabelText('源数据库连接'), { target: { value: pgConn.id } });
    expect((screen.getByLabelText('数据库名称') as HTMLInputElement).value).toBe('analytics');
    expect((screen.getByLabelText('模式 (Schema)') as HTMLInputElement).value).toBe('public');
    expect((screen.getByLabelText('文档标题') as HTMLInputElement).value).toBe('分析数仓 PG - analytics.public 数据库设计文档');
    await screen.findByText('orders');

    // Customize title
    fireEvent.change(screen.getByLabelText('文档标题'), { target: { value: '数仓核心表数据字典 v2' } });

    // Select Excel format
    fireEvent.click(screen.getByRole('radio', { name: /Excel 数据字典 \(\.xlsx\)/ }));

    // Toggle all optional inclusions and sample row limit
    fireEvent.click(screen.getByLabelText('视图'));
    fireEvent.click(screen.getByLabelText('函数与存储过程'));
    fireEvent.click(screen.getByLabelText('触发器'));
    fireEvent.click(screen.getByLabelText('附带示例数据'));

    const sampleInput = screen.getByLabelText('每表示例行数') as HTMLInputElement;
    expect(sampleInput.disabled).toBe(false);
    fireEvent.change(sampleInput, { target: { value: '12' } });
    expect(sampleInput.value).toBe('12');

    // Filter table list and check specific tables
    fireEvent.change(screen.getByLabelText('筛选表名'), { target: { value: 'order' } });
    expect(screen.queryByText('customers')).toBeNull();

    const tableList = screen.getByRole('list', { name: '可选数据表列表' });
    const checkboxes = within(tableList).getAllByRole('checkbox');
    expect(checkboxes).toHaveLength(2);
    fireEvent.click(checkboxes[0]); // orders
    fireEvent.click(checkboxes[1]); // order_items

    fireEvent.click(screen.getByRole('button', { name: /生成并导出 Excel/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.doc.generate', {
        connectionId: pgConn.id,
        database: 'analytics',
        schema: 'public',
        format: 'xlsx',
        outputToken: 'tok-r3-doc-00000000000000000000000000000001',
        title: '数仓核心表数据字典 v2',
        tables: ['orders', 'order_items'],
        includeViews: true,
        includeRoutines: true,
        includeTriggers: true,
        includeIndexes: true,
        includeForeignKeys: true,
        includeSampleRows: true,
        sampleRowLimit: 12,
      });
    });
  });

  it('用户在文件保存对话框取消时不调用 db.doc.generate', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': () => null,
    });

    render(
      <DbDocGeneratorModal
        api={api}
        connections={[mysqlConn]}
        defaultConnectionId={mysqlConn.id}
        defaultDatabase="shop"
        onCancel={() => {}}
      />,
    );

    await screen.findByText('orders');
    fireEvent.click(screen.getByRole('radio', { name: /Markdown \(\.md\)/ }));
    fireEvent.click(screen.getByRole('button', { name: /生成并导出 Markdown/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', expect.objectContaining({ purpose: 'dbModelExport' }));
    });
    expect(call).not.toHaveBeenCalledWith('db.doc.generate', expect.anything());
  });
});

describe('Wave R3 对象浏览器与主工作台文档生成入口联动', () => {
  it('DbExplorerSidebar 连接、数据库、Schema 与表右键菜单均可触发 onOpenDocGenerator 回调', () => {
    const onOpenDocGenerator = vi.fn();
    const pgSession: DbSessionSummary = {
      ...mysqlSession,
      sessionId: 'sess-r3-pg',
      connectionId: pgConn.id,
      connectionName: pgConn.name,
      engine: 'postgresql',
      databaseName: 'analytics',
      schemaName: 'public',
      capabilities: { ...mysqlSession.capabilities, schemas: true },
    };

    render(
      <DbExplorerSidebar
        width={260}
        hosts={[]}
        groups={[]}
        connections={[mysqlConn, pgConn]}
        sessions={{ [mysqlSession.sessionId]: mysqlSession, [pgSession.sessionId]: pgSession }}
        connSessionMap={{ [mysqlConn.id]: mysqlSession.sessionId, [pgConn.id]: pgSession.sessionId }}
        favorites={[]}
        savedQueries={[]}
        profiles={[]}
        models={[]}
        biDashboards={[]}
        automationBatches={[]}
        backupsByConn={{}}
        remoteSyncStatus={{}}
        sidebarTab="connections"
        inspectorOpen={false}
        searchQuery=""
        onlineOnly={false}
        expandedNodes={{
          [makeNodeKey(mysqlConn.id)]: true,
          [makeNodeKey(mysqlConn.id, 'shop')]: true,
          [makeNodeKey(mysqlConn.id, 'shop', undefined, 'table')]: true,
          [makeNodeKey(pgConn.id)]: true,
          [makeNodeKey(pgConn.id, 'analytics')]: true,
        }}
        treeObjects={{
          [makeNodeKey(mysqlConn.id, undefined, undefined, 'database')]: [{ kind: 'database', name: 'shop' }],
          [makeNodeKey(mysqlConn.id, 'shop', undefined, 'table')]: sampleTables,
          [makeNodeKey(pgConn.id, undefined, undefined, 'database')]: [{ kind: 'database', name: 'analytics' }],
          [makeNodeKey(pgConn.id, 'analytics', undefined, 'schema')]: [{ kind: 'schema', name: 'public' }],
        }}
        treeLoading={{}}
        onSidebarTab={() => {}}
        onSearchQuery={() => {}}
        onOnlineOnly={() => {}}
        onClearHostFilter={() => {}}
        onRefreshAll={() => {}}
        onCollapseAll={() => {}}
        onToggleInspector={() => {}}
        onToggleNode={() => {}}
        onSelectNode={() => {}}
        onConnect={async () => {}}
        onDisconnect={async () => {}}
        onLoadChildren={async () => {}}
        onLoadEsIndices={async () => {}}
        onLoadBackups={async () => {}}
        onInspectTable={async () => {}}
        onOpenOverview={() => {}}
        onOpenTable={() => {}}
        onOpenDesigner={() => {}}
        onOpenDependencies={() => {}}
        onMaintainObject={async () => {}}
        onOpenMongo={() => {}}
        onOpenRedisDb={() => {}}
        onOpenEs={() => {}}
        onOpenNewQuery={() => {}}
        onOpenImportWizard={() => {}}
        onOpenExportWizard={() => {}}
        onOpenBackupRestore={() => {}}
        onDeleteBackup={async () => {}}
        onOpenRemoteSqliteSync={() => {}}
        onOpenSyncTransfer={() => {}}
        onOpenDataGen={() => {}}
        onOpenMonitor={() => {}}
        onOpenUserAdmin={() => {}}
        onOpenGlobalSearch={() => {}}
        onOpenModeler={() => {}}
        onOpenDocGenerator={onOpenDocGenerator}
        onOpenBiDashboard={() => {}}
        onOpenAutomation={() => {}}
        onOpenWorkspaceSync={() => {}}
        onRunProfile={() => {}}
        onDeleteProfile={async () => {}}
        onEditConnection={() => {}}
        onDuplicateConnection={() => {}}
        onToggleReadOnly={() => {}}
        onDeleteConnection={() => {}}
        onDeleteSavedQuery={() => {}}
        onAddFavorite={() => {}}
        onDeleteFavorite={() => {}}
        onOpenFavorite={() => {}}
        onObjectAction={() => {}}
        onSqlJob={() => {}}
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    // 1. Connection node context menu
    fireEvent.contextMenu(screen.getByText('订单主库 MySQL'));
    const connMenu = screen.getByRole('menu', { name: '对象树上下文菜单' });
    fireEvent.click(within(connMenu).getByRole('menuitem', { name: '生成数据库文档 (.docx/PDF/HTML/MD/XLSX)…' }));
    expect(onOpenDocGenerator).toHaveBeenNthCalledWith(1, mysqlConn, 'shop');

    // 2. Database node context menu
    fireEvent.contextMenu(screen.getByText('shop'));
    const dbMenu = screen.getByRole('menu', { name: '对象树上下文菜单' });
    fireEvent.click(within(dbMenu).getByRole('menuitem', { name: '生成数据库文档 (.docx/PDF/HTML/MD/XLSX)…' }));
    expect(onOpenDocGenerator).toHaveBeenNthCalledWith(2, mysqlConn, 'shop', undefined);

    // 3. Schema node context menu (PostgreSQL)
    fireEvent.contextMenu(screen.getByText('public'));
    const schemaMenu = screen.getByRole('menu', { name: '对象树上下文菜单' });
    fireEvent.click(within(schemaMenu).getByRole('menuitem', { name: '生成数据库文档 (.docx/PDF/HTML/MD/XLSX)…' }));
    expect(onOpenDocGenerator).toHaveBeenNthCalledWith(3, pgConn, 'analytics', 'public');

    // 4. Table node context menu
    fireEvent.contextMenu(screen.getByText('orders'));
    const tblMenu = screen.getByRole('menu', { name: '对象树上下文菜单' });
    fireEvent.click(within(tblMenu).getByRole('menuitem', { name: '生成此表文档…' }));
    expect(onOpenDocGenerator).toHaveBeenNthCalledWith(4, mysqlConn, 'shop', undefined, ['orders']);
  });

  it('DatabaseWorkspace 顶部工具栏、更多工具、命令面板与对象概览页均可一键打开 DbDocGeneratorModal 并默认带入当前连接与库', async () => {
    const { api } = createMockBridge();

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
        onEditHost={() => {}}
      />,
    );

    // Wait for workspace bootstrap to load connections
    await screen.findByText('订单主库 MySQL');

    // 1. Top toolbar "生成文档" button
    fireEvent.click(screen.getByRole('button', { name: '生成文档' }));
    const dialog1 = await screen.findByRole('dialog');
    expect(within(dialog1).getByText('生成数据库设计文档')).toBeTruthy();
    expect((within(dialog1).getByLabelText('源数据库连接') as HTMLSelectElement).value).toBe(mysqlConn.id);
    expect((within(dialog1).getByLabelText('数据库名称') as HTMLInputElement).value).toBe('shop');

    fireEvent.click(within(dialog1).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // 2. "更多工具" dropdown menu entry
    fireEvent.click(screen.getByRole('button', { name: /更多工具/ }));
    const moreMenu = screen.getByRole('menu', { name: '同步与高级工具' });
    fireEvent.click(within(moreMenu).getByRole('menuitem', { name: /生成数据库文档/ }));
    const dialog2 = await screen.findByRole('dialog');
    expect(within(dialog2).getByText('生成数据库设计文档')).toBeTruthy();

    fireEvent.click(within(dialog2).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // 3. Command palette (Ctrl+K) entry
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    const paletteDialog = await screen.findByRole('dialog');
    const paletteInput = within(paletteDialog).getByRole('textbox');
    fireEvent.change(paletteInput, { target: { value: '生成数据库文档' } });
    fireEvent.click(within(paletteDialog).getByText('生成数据库文档 (.docx/PDF/HTML/MD/XLSX)'));
    const dialog3 = await screen.findByRole('dialog');
    expect(within(dialog3).getByText('生成数据库设计文档')).toBeTruthy();

    fireEvent.click(within(dialog3).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog')).toBeNull();
    });

    // 4. Overview tab toolbar "生成文档" button
    act(() => {
      const st = useDbStore.getState();
      st.setTreeObjects(makeNodeKey(mysqlConn.id, 'shop', undefined, 'table'), sampleTables);
      st.openTab({
        id: `overview:${mysqlConn.id}:shop::table`,
        kind: 'overview',
        title: 'shop · 表',
        connectionId: mysqlConn.id,
        database: 'shop',
        objectKind: 'table',
      });
    });

    const overviewHeading = await screen.findByText(/订单主库 MySQL \/ shop · 表总览/);
    const overviewPane = overviewHeading.closest('.db-overview-pane') as HTMLElement;
    expect(overviewPane).toBeTruthy();
    fireEvent.click(within(overviewPane).getByRole('button', { name: '生成文档' }));

    const dialog4 = await screen.findByRole('dialog');
    expect((within(dialog4).getByLabelText('数据库名称') as HTMLInputElement).value).toBe('shop');
  });
});
