import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  DbBackupInspectFileResult,
  DbConnection,
  DbGroup,
  DbJobSummary,
  DbSessionSummary,
} from '@relaydock/protocol';
import { DbExplorerSidebar } from './explorer';
import { BackupRestoreModal } from './import-export-wizard';
import { CreateDatabaseModal, MoveToFolderModal } from './modals';

const mysqlConn: DbConnection = {
  id: 'conn-167',
  name: '167',
  engine: 'mysql',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '192.168.1.167',
  port: 3306,
  databaseName: 'shop',
  username: 'root',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'preferred',
  sortOrder: 0,
  createdAt: '2026-12-17T00:00:00Z',
  updatedAt: '2026-12-17T00:00:00Z',
};

const pgConn: DbConnection = {
  ...mysqlConn,
  id: 'conn-pg-1',
  name: 'PG 业务库',
  engine: 'postgresql',
  port: 5432,
  databaseName: 'analytics',
};

const sampleGroups: DbGroup[] = [
  { id: 'grp-prod', name: '生产集群', sortOrder: 0, createdAt: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z' },
  { id: 'grp-dev', name: '研发测试', sortOrder: 1, createdAt: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z' },
];

const mysqlSession: DbSessionSummary = {
  sessionId: 'sess-167',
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
  createdAt: '2026-12-17T00:00:00Z',
  lastActivityAt: '2026-12-17T00:00:00Z',
};

const sampleJob: DbJobSummary = {
  id: 'job-nb3-1',
  kind: 'restore',
  state: 'queued',
  stage: 'queued',
  percent: 0,
  message: '已入队',
  seq: 1,
  createdAt: '2026-12-17T00:00:00Z',
  updatedAt: '2026-12-17T00:00:00Z',
};

function makeBridge(handlers: Record<string, (params: unknown) => unknown>) {
  const call = vi.fn(async (method: string, params?: unknown) => {
    const fn = handlers[method];
    if (!fn) throw new Error(`unexpected rpc: ${method}`);
    return fn(params);
  });
  const api = {
    call,
    onEvent: () => () => {},
    platform: 'linux',
    version: '0.1.22',
  } as unknown as Bridge;
  return { api, call };
}

afterEach(() => {
  cleanup();
});

describe('数据库右键菜单增强与 Navicat .nb3 还原交互', () => {
  it('DbExplorerSidebar 连接右键菜单完整展示截图功能项并触发对应回调', () => {
    const onDisconnect = vi.fn(async () => {});
    const onOpenNewQuery = vi.fn();
    const onCreateDatabase = vi.fn();
    const onEditConnection = vi.fn();
    const onSetConnectionColor = vi.fn();
    const onMoveConnectionToFolder = vi.fn();
    const onToggleReadOnly = vi.fn();
    const onDuplicateConnection = vi.fn();
    const onRefreshConnection = vi.fn();
    const onOpenMonitor = vi.fn();
    const onOpenUserAdmin = vi.fn();
    const onOpenBackupRestore = vi.fn();
    const onDeleteConnection = vi.fn();
    const onEditGroup = vi.fn();
    const onDeleteGroup = vi.fn();

    render(
      <DbExplorerSidebar
        width={280}
        hosts={[]}
        groups={sampleGroups}
        connections={[mysqlConn]}
        sessions={{ [mysqlSession.sessionId]: mysqlSession }}
        connSessionMap={{ [mysqlConn.id]: mysqlSession.sessionId }}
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
        expandedNodes={{}}
        treeObjects={{}}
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
        onDisconnect={onDisconnect}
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
        onOpenNewQuery={onOpenNewQuery}
        onOpenImportWizard={() => {}}
        onOpenExportWizard={() => {}}
        onOpenBackupRestore={onOpenBackupRestore}
        onDeleteBackup={async () => {}}
        onOpenRemoteSqliteSync={() => {}}
        onOpenSyncTransfer={() => {}}
        onOpenDataGen={() => {}}
        onOpenMonitor={onOpenMonitor}
        onOpenUserAdmin={onOpenUserAdmin}
        onOpenGlobalSearch={() => {}}
        onOpenModeler={() => {}}
        onOpenBiDashboard={() => {}}
        onOpenAutomation={() => {}}
        onOpenWorkspaceSync={() => {}}
        onRunProfile={() => {}}
        onDeleteProfile={async () => {}}
        onEditConnection={onEditConnection}
        onDuplicateConnection={onDuplicateConnection}
        onToggleReadOnly={onToggleReadOnly}
        onDeleteConnection={onDeleteConnection}
        onCreateDatabase={onCreateDatabase}
        onSetConnectionColor={onSetConnectionColor}
        onMoveConnectionToFolder={onMoveConnectionToFolder}
        onRefreshConnection={onRefreshConnection}
        onEditGroup={onEditGroup}
        onDeleteGroup={onDeleteGroup}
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

    const openConnMenu = () => {
      fireEvent.contextMenu(screen.getByText('167'));
      return screen.getByRole('menu', { name: '对象树上下文菜单' });
    };

    // 核对截图中的所有核心菜单项存在且命名一致
    const menu1 = openConnMenu();
    for (const label of [
      '关闭连接',
      '新建查询',
      '新建数据库…',
      '编辑连接…',
      '颜色',
      '移动到文件夹…',
      '开启只读保护锁 (防误写)',
      '复制连接',
      '刷新',
      '服务器监控',
      '用户与权限管理',
      '还原备份 (含 Navicat .nb3)…',
      '删除连接',
    ]) {
      expect(within(menu1).getByRole('menuitem', { name: label })).toBeTruthy();
    }

    // 1. 新建数据库
    fireEvent.click(within(menu1).getByRole('menuitem', { name: '新建数据库…' }));
    expect(onCreateDatabase).toHaveBeenCalledWith(mysqlConn);

    // 2. 颜色子菜单选择翡翠绿
    const menu2 = openConnMenu();
    fireEvent.click(within(menu2).getByRole('menuitem', { name: '颜色' }));
    const colorSub = screen.getByRole('menu', { name: '连接颜色选项' });
    fireEvent.click(within(colorSub).getByRole('menuitem', { name: '翡翠绿' }));
    expect(onSetConnectionColor).toHaveBeenCalledWith(mysqlConn, '#2f9e6f');

    // 3. 移动到文件夹
    const menu3 = openConnMenu();
    fireEvent.click(within(menu3).getByRole('menuitem', { name: '移动到文件夹…' }));
    expect(onMoveConnectionToFolder).toHaveBeenCalledWith(mysqlConn);

    // 4. 刷新连接
    const menu4 = openConnMenu();
    fireEvent.click(within(menu4).getByRole('menuitem', { name: '刷新' }));
    expect(onRefreshConnection).toHaveBeenCalledWith(mysqlConn);

    // 5. 开启只读保护锁
    const menu5 = openConnMenu();
    fireEvent.click(within(menu5).getByRole('menuitem', { name: '开启只读保护锁 (防误写)' }));
    expect(onToggleReadOnly).toHaveBeenCalledWith(mysqlConn);

    // 6. 还原备份 (含 Navicat .nb3)
    const menu6 = openConnMenu();
    fireEvent.click(within(menu6).getByRole('menuitem', { name: '还原备份 (含 Navicat .nb3)…' }));
    expect(onOpenBackupRestore).toHaveBeenCalledWith(mysqlConn, 'shop', 'restore', 'execute');

    // 7. 文件夹右键菜单
    fireEvent.contextMenu(screen.getByText('生产集群'));
    const grpMenu = screen.getByRole('menu', { name: '对象树上下文菜单' });
    fireEvent.click(within(grpMenu).getByRole('menuitem', { name: '重命名文件夹…' }));
    expect(onEditGroup).toHaveBeenCalledWith(sampleGroups[0]);
  });

  it('CreateDatabaseModal 实时预览 CREATE DATABASE DDL 并确认执行', async () => {
    const { api, call } = makeBridge({
      'db.meta.previewDDL': () => ({
        sql: 'CREATE DATABASE IF NOT EXISTS `billing` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;',
        statements: ['CREATE DATABASE IF NOT EXISTS `billing` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci'],
        warnings: [],
        destructive: false,
      }),
      'db.meta.applyDDL': () => ({ ok: true, statementsExecuted: 1, elapsedMs: 12 }),
    });
    const onCreated = vi.fn();

    render(
      <CreateDatabaseModal
        api={api}
        connection={mysqlConn}
        sessionId={mysqlSession.sessionId}
        onCancel={() => {}}
        onCreated={onCreated}
      />,
    );

    const nameInput = screen.getByPlaceholderText('如：app_analytics');
    fireEvent.change(nameInput, { target: { value: 'billing' } });

    await waitFor(() => {
      expect(screen.getByText(/CREATE DATABASE IF NOT EXISTS `billing`/)).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: '创建数据库' }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.meta.applyDDL', expect.objectContaining({
        connectionId: mysqlConn.id,
        sessionId: mysqlSession.sessionId,
        confirmed: true,
        spec: expect.objectContaining({
          action: 'create_database',
          database: 'billing',
          charset: 'utf8mb4',
          collation: 'utf8mb4_unicode_ci',
          ifNotExists: true,
        }),
      }));
      expect(onCreated).toHaveBeenCalledWith('billing');
    });
  });

  it('MoveToFolderModal 支持内联新建文件夹并移动连接', async () => {
    const { api, call } = makeBridge({
      'db.group.save': () => ({ id: 'grp-new', name: '核心账务', sortOrder: 2, createdAt: '', updatedAt: '' }),
    });
    const onGroupsChanged = vi.fn();
    const onMoved = vi.fn(async () => {});

    render(
      <MoveToFolderModal
        api={api}
        connection={mysqlConn}
        groups={sampleGroups}
        connections={[mysqlConn]}
        onCancel={() => {}}
        onGroupsChanged={onGroupsChanged}
        onMoved={onMoved}
      />,
    );

    fireEvent.change(screen.getByLabelText('新建文件夹名称'), { target: { value: '核心账务' } });
    fireEvent.click(screen.getByRole('button', { name: '新建文件夹' }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.group.save', { name: '核心账务' });
      expect(onGroupsChanged).toHaveBeenCalled();
    });

    fireEvent.click(screen.getByRole('button', { name: '移动到此处' }));
    await waitFor(() => {
      expect(onMoved).toHaveBeenCalledWith('grp-new');
    });
  });

  it('BackupRestoreModal 选择 Navicat .nb3 后自动解析对象清单、支持筛选还原并拦截加密或不兼容包', async () => {
    const inspectMySQL: DbBackupInspectFileResult = {
      format: 'navicat_nb3',
      fileName: 'shop_20261217.nb3',
      sizeBytes: 4096,
      databaseType: 'MYSQL',
      compatibleEngines: ['mysql', 'mariadb', 'tidb', 'oceanbase_mysql'],
      compatibleWithTarget: true,
      sourceDatabase: 'shop',
      createdAt: '2026-12-17T00:00:00Z',
      comment: '生产备份',
      encrypted: false,
      objectCount: 2,
      totalRows: 120,
      objects: [
        { name: 'users', type: 'table', rows: 20, hasData: true },
        { name: 'orders', type: 'table', rows: 100, hasData: true },
      ],
    };

    const { api, call } = makeBridge({
      'db.backup.list': () => ({ backups: [] }),
      'dialog.pick': () => ({ token: 'tok-nb3-valid', name: 'shop_20261217.nb3' }),
      'db.backup.inspectFile': (params: unknown) => {
        const p = params as { targetConnectionId?: string };
        if (p.targetConnectionId === pgConn.id) {
          return {
            ...inspectMySQL,
            compatibleWithTarget: false,
            warnings: ['备份来源为 MYSQL，与当前所选目标引擎（postgresql）不兼容'],
          };
        }
        return inspectMySQL;
      },
      'db.job.start': () => ({ jobId: sampleJob.id, job: sampleJob }),
    });
    const onStarted = vi.fn();

    render(
      <BackupRestoreModal
        api={api}
        connections={[mysqlConn, pgConn]}
        hosts={[]}
        defaultConnectionId={mysqlConn.id}
        defaultDatabase="shop"
        initialTab="restore"
        onCancel={() => {}}
        onStarted={onStarted}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /选择本地备份文件/ }));

    await waitFor(() => {
      expect(screen.getByText('Navicat .nb3')).toBeTruthy();
      expect(screen.getByText('兼容目标引擎')).toBeTruthy();
      expect(screen.getByText('选择要还原的对象 (2 / 2)')).toBeTruthy();
    });

    // 取消勾选 orders，仅还原 users
    const objGroup = screen.getByRole('group', { name: 'Navicat 备份对象清单' });
    const ordersCheckbox = within(objGroup).getByLabelText(/orders/);
    fireEvent.click(ordersCheckbox);
    expect(screen.getByText('选择要还原的对象 (1 / 2)')).toBeTruthy();

    // 切换到不兼容的 PostgreSQL 连接时禁用「开始还原」按钮
    fireEvent.change(screen.getByLabelText('备份连接'), { target: { value: pgConn.id } });
    await waitFor(() => {
      expect(screen.getByText('与目标引擎不兼容')).toBeTruthy();
      expect((screen.getByRole('button', { name: '开始还原' }) as HTMLButtonElement).disabled).toBe(true);
    });

    // 切回 MySQL 连接后恢复可执行，并透传 objects: ['users'] 与 dropExisting: true
    fireEvent.change(screen.getByLabelText('备份连接'), { target: { value: mysqlConn.id } });
    await waitFor(() => {
      expect((screen.getByRole('button', { name: '开始还原' }) as HTMLButtonElement).disabled).toBe(false);
    });

    fireEvent.click(screen.getByRole('button', { name: '开始还原' }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
        kind: 'restore',
        targetConnectionId: mysqlConn.id,
        sourceToken: 'tok-nb3-valid',
        mode: 'execute',
        restoreOptions: expect.objectContaining({
          mode: 'execute',
          dropExisting: true,
          objects: ['users'],
        }),
      }));
      expect(onStarted).toHaveBeenCalledWith(sampleJob.id, sampleJob);
    });
  });
});
