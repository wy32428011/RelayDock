import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbJobSummary,
  DbProfile,
} from '@relaydock/protocol';
import {
  computeSideBySideLineDiff,
  DbSyncTransferPane,
} from './sync-transfer';

const mysqlConn: DbConnection = {
  id: 'conn-r3-mysql',
  name: '源库 MySQL',
  engine: 'mysql',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 3306,
  databaseName: 'shop_src',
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
  id: 'conn-r3-pg',
  name: '目标库 PostgreSQL',
  engine: 'postgresql',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 5432,
  databaseName: 'shop_tgt',
  username: 'postgres',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 1,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const mongoSrcConn: DbConnection = {
  id: 'conn-r3-mongo-src',
  name: '源 MongoDB',
  engine: 'mongodb',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 27017,
  databaseName: 'app_src',
  username: 'admin',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 2,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const mongoTgtConn: DbConnection = {
  id: 'conn-r3-mongo-tgt',
  name: '目标 MongoDB',
  engine: 'mongodb',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 27018,
  databaseName: 'app_tgt',
  username: 'admin',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 3,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const redisSrcConn: DbConnection = {
  id: 'conn-r3-redis-src',
  name: '源 Redis',
  engine: 'redis',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 6379,
  username: 'default',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  options: { redis: { db: 0 } },
  sortOrder: 4,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const redisTgtConn: DbConnection = {
  id: 'conn-r3-redis-tgt',
  name: '目标 Redis',
  engine: 'redis',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 6380,
  username: 'default',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  options: { redis: { db: 1 } },
  sortOrder: 5,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleJob: DbJobSummary = {
  id: 'job-r3-sync-1',
  kind: 'schema_sync',
  sourceConnectionId: mysqlConn.id,
  targetConnectionId: pgConn.id,
  state: 'running',
  stage: 'applying',
  percent: 10,
  message: '正在执行 Wave R3 任务',
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
  seq: 1,
};

function createMockBridge(
  overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {},
) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const savedProfiles: DbProfile[] = [];
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.profile.list':
        return { profiles: savedProfiles };
      case 'db.profile.save': {
        const draft = params.profile as Record<string, unknown>;
        const prof: DbProfile = {
          id: String(draft.id ?? `prof-r3-${savedProfiles.length + 1}`),
          kind: draft.kind as DbProfile['kind'],
          name: String(draft.name ?? '未命名'),
          description: typeof draft.description === 'string' ? draft.description : undefined,
          sourceConnId: typeof draft.sourceConnId === 'string' ? draft.sourceConnId : undefined,
          targetConnId: typeof draft.targetConnId === 'string' ? draft.targetConnId : undefined,
          specJson: String(draft.specJson ?? '{}'),
          createdAt: '2026-12-16T00:00:00Z',
          updatedAt: '2026-12-16T00:00:00Z',
        };
        savedProfiles.push(prof);
        return { profile: prof };
      }
      case 'db.meta.listObjects': {
        if (params.kind === 'database') {
          return { items: [{ kind: 'database', name: 'shop_src' }, { kind: 'database', name: 'shop_tgt' }] };
        }
        if (params.kind === 'table') {
          return {
            items: [
              { kind: 'table', name: 'users', database: 'shop_src' },
              { kind: 'table', name: 'orders', database: 'shop_src' },
            ],
          };
        }
        if (params.kind === 'view') {
          return { items: [{ kind: 'view', name: 'v_active_users' }] };
        }
        if (params.kind === 'materialized_view') {
          return { items: [{ kind: 'materialized_view', name: 'mv_daily_orders' }] };
        }
        if (params.kind === 'function') {
          return { items: [{ kind: 'function', name: 'fn_calc_tax' }] };
        }
        if (params.kind === 'procedure') {
          return { items: [{ kind: 'procedure', name: 'sp_close_order' }] };
        }
        if (params.kind === 'trigger') {
          return { items: [{ kind: 'trigger', name: 'trg_orders_audit' }] };
        }
        if (params.kind === 'event') {
          return { items: [{ kind: 'event', name: 'ev_nightly_cleanup' }] };
        }
        if (params.kind === 'sequence') {
          return { items: [{ kind: 'sequence', name: 'seq_order_no' }] };
        }
        if (params.kind === 'collection') {
          return { items: [{ kind: 'collection', name: 'events' }, { kind: 'collection', name: 'profiles' }] };
        }
        if (params.kind === 'redis_key') {
          return { items: [{ kind: 'redis_key', name: 'session:1001' }, { kind: 'redis_key', name: 'config:site' }] };
        }
        return { items: [] };
      }
      case 'db.job.validate':
        return { ok: true, summary: '预检通过', warnings: [], destructive: false };
      case 'db.job.start':
        return { jobId: sampleJob.id, job: sampleJob };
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
  return { api, call, emit, savedProfiles };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Wave R3 纯函数：computeSideBySideLineDiff (LCS 行级并排比对)', () => {
  it('准确处理空文本、完全一致、纯增删、修改配对对齐与 CRLF 归一化', () => {
    expect(computeSideBySideLineDiff('', '')).toEqual([]);

    const identical = computeSideBySideLineDiff('CREATE TABLE t (\r\n  id INT\r\n);', 'CREATE TABLE t (\n  id INT\n);');
    expect(identical).toHaveLength(3);
    expect(identical.every((l) => l.kind === 'equal' && l.leftKind === 'eq' && l.rightKind === 'eq')).toBe(true);
    expect(identical.map((l) => [l.leftLineNo, l.rightLineNo])).toEqual([[1, 1], [2, 2], [3, 3]]);

    const onlySource = computeSideBySideLineDiff('LINE A\nLINE B', '');
    expect(onlySource).toEqual([
      { leftLineNo: 1, leftText: 'LINE A', leftKind: 'del', rightLineNo: null, rightText: '', rightKind: 'empty', kind: 'del' },
      { leftLineNo: 2, leftText: 'LINE B', leftKind: 'del', rightLineNo: null, rightText: '', rightKind: 'empty', kind: 'del' },
    ]);

    const onlyTarget = computeSideBySideLineDiff('', 'LINE X');
    expect(onlyTarget).toEqual([
      { leftLineNo: null, leftText: '', leftKind: 'empty', rightLineNo: 1, rightText: 'LINE X', rightKind: 'add', kind: 'add' },
    ]);

    const mixed = computeSideBySideLineDiff(
      [
        'CREATE TABLE users (',
        '  id BIGINT PRIMARY KEY,',
        '  user_name VARCHAR(64),',
        '  legacy_flag TINYINT(1),',
        '  created_at DATETIME,',
        '  status TINYINT',
        ');',
      ].join('\n'),
      [
        'CREATE TABLE users (',
        '  id BIGINT PRIMARY KEY,',
        '  full_name VARCHAR(128) NOT NULL,',
        '  created_at DATETIME,',
        '  status TINYINT,',
        '  updated_at TIMESTAMP',
        ');',
      ].join('\n'),
    );

    // Line 1 & 2 equal
    expect(mixed[0]).toMatchObject({ kind: 'equal', leftLineNo: 1, rightLineNo: 1 });
    expect(mixed[1]).toMatchObject({ kind: 'equal', leftLineNo: 2, rightLineNo: 2 });
    // Hunk 1 before anchor: user_name + legacy_flag vs full_name -> first row modify, second row pure del
    expect(mixed[2]).toMatchObject({
      kind: 'modify',
      leftLineNo: 3,
      leftKind: 'del',
      leftText: '  user_name VARCHAR(64),',
      rightLineNo: 3,
      rightKind: 'add',
      rightText: '  full_name VARCHAR(128) NOT NULL,',
    });
    expect(mixed[3]).toMatchObject({
      kind: 'del',
      leftLineNo: 4,
      leftKind: 'del',
      leftText: '  legacy_flag TINYINT(1),',
      rightLineNo: null,
      rightKind: 'empty',
    });
    // Middle equal anchor preserved
    expect(mixed[4]).toMatchObject({
      kind: 'equal',
      leftLineNo: 5,
      rightLineNo: 4,
      leftText: '  created_at DATETIME,',
      rightText: '  created_at DATETIME,',
    });
    // Hunk 2 after anchor: status vs status, + updated_at -> modify + pure add
    expect(mixed[5]).toMatchObject({
      kind: 'modify',
      leftLineNo: 6,
      leftKind: 'del',
      rightLineNo: 5,
      rightKind: 'add',
    });
    expect(mixed[6]).toMatchObject({
      kind: 'add',
      leftLineNo: null,
      leftKind: 'empty',
      rightLineNo: 6,
      rightKind: 'add',
      rightText: '  updated_at TIMESTAMP',
    });
    // Suffix line ');' preserved as equal at the end
    expect(mixed[7]).toMatchObject({
      kind: 'equal',
      leftLineNo: 7,
      rightLineNo: 7,
      leftText: ');',
      rightText: ');',
    });
  });
});

describe('Wave R3 结构同步：双向模式、异名表/列映射、逐项方向覆盖与左右并排红绿 DDL Diff', () => {
  it('支持切换双向同步、配置异名表/列映射、渲染红绿语法高亮并排 DDL Diff 并按 itemDirections 提交', async () => {
    const { api, call, emit } = createMockBridge({
      'db.diff.schemaPlan': () => ({ planId: 'plan-r3-schema-1' }),
    });
    const onJobStarted = vi.fn();

    const { container } = render(
      <DbSyncTransferPane
        api={api}
        mode="schema_sync"
        connections={[mysqlConn, pgConn]}
        defaultSourceConnectionId={mysqlConn.id}
        defaultTargetConnectionId={pgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByText('users')).toBeTruthy());

    // 1. 切换方向为「双向同步 ⇄」
    const dirBar = container.querySelector('.db-sync-dir-bar');
    expect(dirBar).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /双向同步/ }));

    // 2. 配置异名表与异名列映射
    const mapEditor = container.querySelector('.db-table-map-editor');
    expect(mapEditor).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /新增表映射/ }));
    fireEvent.change(screen.getByLabelText('映射源表 1'), { target: { value: 'legacy_users' } });
    fireEvent.change(screen.getByLabelText('映射目标表 1'), { target: { value: 'app_users' } });
    fireEvent.click(screen.getByRole('button', { name: '新增列映射 1' }));
    fireEvent.change(screen.getByLabelText('映射源列 1-1'), { target: { value: 'user_name' } });
    fireEvent.change(screen.getByLabelText('映射目标列 1-1'), { target: { value: 'full_name' } });

    // 3. 发起结构比对，校验 direction 与 tableMappings 精准下发
    fireEvent.click(screen.getByRole('button', { name: /开始结构比对/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.schemaPlan', expect.objectContaining({
      options: expect.objectContaining({
        direction: 'bidirectional',
        tableMappings: [
          {
            sourceTable: 'legacy_users',
            targetTable: 'app_users',
            columnMappings: { user_name: 'full_name' },
          },
        ],
      }),
    })));

    // 4. 推送双向结构比对结果（含源/目标 DDL 与潜在 XSS 字符测试）
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 1,
        data: {
          planId: 'plan-r3-schema-1',
          kind: 'schema',
          status: 'succeeded',
          elapsedMs: 36,
          schemaResult: {
            planId: 'plan-r3-schema-1',
            topoOrder: ['item-users', 'item-audit'],
            warnings: [],
            elapsedMs: 36,
            items: [
              {
                id: 'item-users',
                kind: 'table',
                objectName: 'legacy_users',
                targetObjectName: 'app_users',
                changeType: 'alter',
                direction: 'source_to_target',
                applyTarget: 'target',
                destructive: false,
                selectedByDefault: true,
                summary: '映射列变更与新增 email 列',
                sourceDdl: "CREATE TABLE legacy_users (\n  id BIGINT PRIMARY KEY,\n  user_name VARCHAR(64) COMMENT '<script>alert(1)</script>'\n);",
                targetDdl: 'CREATE TABLE app_users (\n  id BIGINT PRIMARY KEY,\n  full_name VARCHAR(128),\n  email VARCHAR(128)\n);',
                statements: ['ALTER TABLE app_users ADD COLUMN email VARCHAR(128)'],
              },
              {
                id: 'item-audit',
                kind: 'table',
                objectName: 'audit_logs',
                changeType: 'create',
                direction: 'target_to_source',
                applyTarget: 'source',
                destructive: false,
                selectedByDefault: true,
                summary: '目标端独有表，默认同步回源库',
                sourceDdl: '',
                targetDdl: 'CREATE TABLE audit_logs (\n  id BIGINT PRIMARY KEY\n);',
                statements: ['CREATE TABLE audit_logs (id BIGINT PRIMARY KEY)'],
              },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByRole('region', { name: '左右并排 DDL 差异对比' })).toBeTruthy());

    // 5. 验证并排 DDL Diff 语义类、SQL 关键字 Token <span> 高亮以及无 XSS 注入
    const diffSplit = container.querySelector('.db-ddl-diff-split')!;
    expect(diffSplit).toBeTruthy();
    expect(diffSplit.querySelectorAll('.db-diff-line-del').length).toBeGreaterThan(0);
    expect(diffSplit.querySelectorAll('.db-diff-line-add').length).toBeGreaterThan(0);
    expect(diffSplit.querySelectorAll('.db-diff-line-eq').length).toBeGreaterThan(0);
    expect(diffSplit.querySelectorAll('.db-sql-tok-keyword').length).toBeGreaterThan(0);
    expect(diffSplit.querySelector('script')).toBeNull();
    expect(diffSplit.textContent).toContain('<script>alert(1)</script>');

    // 6. 验证双向项默认生效侧，并交互切换 item-users 方向为 ← 源库
    const toggleUsersDirBtn = screen.getByRole('button', { name: '切换差异方向 legacy_users' });
    const toggleAuditDirBtn = screen.getByRole('button', { name: '切换差异方向 audit_logs' });
    expect(toggleUsersDirBtn.textContent).toContain('→ 目标库');
    expect(toggleAuditDirBtn.textContent).toContain('← 源库');

    fireEvent.click(toggleUsersDirBtn);
    expect(toggleUsersDirBtn.textContent).toContain('← 源库');

    // 7. 勾选确认并执行，验证 schemaSyncOptions 精准携带 direction 与 itemDirections
    fireEvent.click(screen.getByLabelText(/我已核对以上增量 DDL 预览/));
    fireEvent.click(screen.getByRole('button', { name: /执行结构同步/ }));

    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(startCall?.[1]).toMatchObject({
      kind: 'schema_sync',
      confirmed: true,
      schemaSyncOptions: {
        planId: 'plan-r3-schema-1',
        itemIds: ['item-users', 'item-audit'],
        direction: 'bidirectional',
        itemDirections: {
          'item-users': 'target_to_source',
        },
      },
    });
  });
});

describe('Wave R3 数据同步：双向方向、异名列映射、分页逐行勾选与字段级红绿 Diff', () => {
  it('支持展开分页 db.diff.dataRows、筛选/搜索/翻页、精准维护 excludedRowIds/selectedRowIds、双向行方向与字段级红绿高亮', async () => {
    const { api, call, emit } = createMockBridge({
      'db.diff.dataPlan': () => ({ planId: 'plan-r3-data-1' }),
      'db.diff.dataRows': (params) => {
        const offset = Number(params.offset ?? 0);
        if (offset >= 50) {
          return {
            planId: 'plan-r3-data-1',
            table: 'users',
            targetTable: 'users_v2',
            matchKeys: ['id'],
            columns: ['id', 'full_name', 'status'],
            total: 60,
            offset: 50,
            limit: 50,
            rows: [
              {
                rowId: 'row-51',
                action: 'insert',
                direction: 'source_to_target',
                key: { id: 51 },
                sourceRow: { id: 51, full_name: '王五', status: 'active' },
              },
            ],
          };
        }
        return {
          planId: 'plan-r3-data-1',
          table: 'users',
          targetTable: 'users_v2',
          matchKeys: ['id'],
          columns: ['id', 'full_name', 'status'],
          total: 60,
          offset: 0,
          limit: 50,
          rows: [
            {
              rowId: 'row-1',
              action: 'insert',
              direction: 'source_to_target',
              key: { id: 1 },
              sourceRow: { id: 1, full_name: '张三', status: 'active' },
            },
            {
              rowId: 'row-2',
              action: 'update',
              direction: 'source_to_target',
              key: { id: 2 },
              sourceRow: { id: 2, full_name: '李四新', status: 'active' },
              targetRow: { id: 2, full_name: '李四旧', status: 'active' },
              changedColumns: ['full_name'],
            },
            {
              rowId: 'row-3',
              action: 'delete',
              direction: 'source_to_target',
              key: { id: 3 },
              targetRow: { id: 3, full_name: '待删用户', status: 'inactive' },
            },
          ],
        };
      },
    });
    const onJobStarted = vi.fn();

    const { container } = render(
      <DbSyncTransferPane
        api={api}
        mode="data_sync"
        connections={[mysqlConn, pgConn]}
        defaultSourceConnectionId={mysqlConn.id}
        defaultTargetConnectionId={pgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('users 目标表名')).toBeTruthy());

    // 1. 切换方向为双向同步，并配置 users 的目标表名与异名列映射
    fireEvent.click(screen.getByRole('button', { name: /双向同步/ }));
    fireEvent.change(screen.getByLabelText('users 目标表名'), { target: { value: 'users_v2' } });
    fireEvent.click(screen.getByRole('button', { name: 'users 新增列映射' }));
    fireEvent.change(screen.getByLabelText('users 源列名 1'), { target: { value: 'user_name' } });
    fireEvent.change(screen.getByLabelText('users 目标列名 1'), { target: { value: 'full_name' } });

    // 2. 启动数据比对，校验 direction 与 columnMappings 下发
    fireEvent.click(screen.getByRole('button', { name: /开始数据比对/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataPlan', expect.objectContaining({
      options: expect.objectContaining({ direction: 'bidirectional' }),
      tables: expect.arrayContaining([
        expect.objectContaining({
          table: 'users',
          targetTable: 'users_v2',
          columnMappings: { user_name: 'full_name' },
        }),
      ]),
    })));

    // 3. 推送数据比对计划结果
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 1,
        data: {
          planId: 'plan-r3-data-1',
          kind: 'data',
          status: 'succeeded',
          elapsedMs: 55,
          dataResult: {
            planId: 'plan-r3-data-1',
            warnings: [],
            elapsedMs: 55,
            tables: [
              {
                table: 'users',
                targetTable: 'users_v2',
                matchKeys: ['id'],
                insertCount: 30,
                updateCount: 20,
                deleteCount: 10,
                sameCount: 200,
                chunkedVerified: true,
                samples: [],
              },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByLabelText('展开逐行差异 users')).toBeTruthy());

    // 4. 展开逐行差异，校验调用 db.diff.dataRows
    fireEvent.click(screen.getByLabelText('展开逐行差异 users'));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataRows', {
      planId: 'plan-r3-data-1',
      table: 'users',
      actionFilter: 'all',
      offset: 0,
      limit: 50,
    }));

    const panel = container.querySelector('.db-row-diff-panel') as HTMLElement;
    expect(panel).toBeTruthy();
    expect(within(panel).getByText(/第 1\/2 页 · 共 60 条差异行/)).toBeTruthy();

    // 5. 测试动作筛选与搜索与翻页 RPC 传参
    fireEvent.click(screen.getByLabelText('users 筛选修改'));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataRows', {
      planId: 'plan-r3-data-1',
      table: 'users',
      actionFilter: 'update',
      offset: 0,
      limit: 50,
    }));

    fireEvent.change(screen.getByLabelText('users 搜索差异行'), { target: { value: '李四' } });
    fireEvent.click(screen.getByLabelText('users 执行搜索'));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataRows', {
      planId: 'plan-r3-data-1',
      table: 'users',
      actionFilter: 'update',
      search: '李四',
      offset: 0,
      limit: 50,
    }));

    // 翻至第 2 页再翻回第 1 页
    fireEvent.click(within(panel).getByText(/下一页/));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataRows', expect.objectContaining({
      planId: 'plan-r3-data-1',
      table: 'users',
      offset: 50,
      limit: 50,
    })));
    expect(within(panel).getByText(/第 2\/2 页/)).toBeTruthy();

    fireEvent.click(within(panel).getByText(/上一页/));
    await waitFor(() => expect(screen.getByLabelText('选择差异行 row-2')).toBeTruthy());

    // 6. 验证默认复选状态：insert/update 选中，delete 未选中
    const cb1 = screen.getByLabelText('选择差异行 row-1') as HTMLInputElement;
    const cb2 = screen.getByLabelText('选择差异行 row-2') as HTMLInputElement;
    const cb3 = screen.getByLabelText('选择差异行 row-3') as HTMLInputElement;
    expect(cb1.checked).toBe(true);
    expect(cb2.checked).toBe(true);
    expect(cb3.checked).toBe(false);

    // 取消勾选 row-1 (处于按动作排除模式，写入 excludedRowIds，绝不混发 selectedRowIds)
    fireEvent.click(cb1);
    expect(cb1.checked).toBe(false);
    expect(within(panel).getByText('按动作排除').className).toContain('is-active');
    expect(within(panel).getByText('已排除 1')).toBeTruthy();

    // 勾选当前表级未启用的删除行 row-3 -> 自动切换为「仅选白名单」模式，保留当前已勾选行 row-2 连同 row-3 一并纳入 selectedRowIds，并展示中文提示
    fireEvent.click(cb3);
    expect(cb1.checked).toBe(false);
    expect(cb2.checked).toBe(true);
    expect(cb3.checked).toBe(true);
    expect(within(panel).getByText('仅选白名单').className).toContain('is-active');
    expect(within(panel).getByText('已选行 2')).toBeTruthy();
    expect(within(panel).queryByText(/已排除/)).toBeNull();
    expect(within(panel).getByText(/已自动切换为「仅选白名单」模式/)).toBeTruthy();

    // 7. 双向模式下切换 row-2 同步方向为 ← 源库
    const row2DirBtn = screen.getByLabelText('切换行方向 row-2');
    expect(row2DirBtn.textContent).toContain('→ 目标库');
    fireEvent.click(row2DirBtn);
    expect(row2DirBtn.textContent).toContain('← 源库');

    // 8. 点击 row-2 展开字段级红绿高亮 Diff (.db-row-field-diff)
    fireEvent.click(screen.getByText(/李四新/));
    const fieldDiff = await waitFor(() => screen.getByLabelText('字段级差异对比 row-2'));
    expect(fieldDiff.className).toContain('db-row-field-diff');
    expect(fieldDiff.querySelectorAll('.db-diff-line-add').length).toBeGreaterThan(0);
    expect(fieldDiff.querySelectorAll('.db-diff-line-del').length).toBeGreaterThan(0);
    expect(fieldDiff.querySelectorAll('.db-diff-line-eq').length).toBeGreaterThan(0);
    expect(fieldDiff.textContent).toContain('李四旧');
    expect(fieldDiff.textContent).toContain('李四新');

    // 9. 提交 data_sync，验证自动切白名单后精准发送 selectedRowIds 且不混发 excludedRowIds
    fireEvent.click(screen.getByLabelText(/我已核对以上各表差异统计与样本行/));
    fireEvent.click(screen.getByText('执行数据同步'));

    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(startCall?.[1]).toMatchObject({
      kind: 'data_sync',
      confirmed: true,
      dataSyncOptions: {
        planId: 'plan-r3-data-1',
        tables: [
          expect.objectContaining({
            table: 'users',
            targetTable: 'users_v2',
            direction: 'bidirectional',
            columnMappings: { user_name: 'full_name' },
            selectedRowIds: ['row-2', 'row-3'],
            rowDirections: { 'row-2': 'target_to_source' },
          }),
        ],
      },
    });
    const submittedTable = ((startCall?.[1] as { dataSyncOptions: { tables: Array<Record<string, unknown>> } }).dataSyncOptions.tables)[0];
    expect(submittedTable.excludedRowIds).toBeUndefined();
  });

  it('按动作排除模式仅提交 excludedRowIds 绝不混发 selectedRowIds，且全关表级动作时勾选删除行自动切白名单精准提交', async () => {
    const { api, call, emit } = createMockBridge({
      'db.diff.dataPlan': () => ({ planId: 'plan-r3-exc-1' }),
      'db.diff.dataRows': () => ({
        planId: 'plan-r3-exc-1',
        table: 'users',
        matchKeys: ['id'],
        columns: ['id', 'full_name'],
        total: 3,
        offset: 0,
        limit: 50,
        rows: [
          { rowId: 'ex-1', action: 'insert', direction: 'source_to_target', key: { id: 1 }, sourceRow: { id: 1, full_name: '新增行' } },
          { rowId: 'ex-2', action: 'update', direction: 'source_to_target', key: { id: 2 }, sourceRow: { id: 2, full_name: '新值' }, targetRow: { id: 2, full_name: '旧值' }, changedColumns: ['full_name'] },
          { rowId: 'ex-3', action: 'delete', direction: 'source_to_target', key: { id: 3 }, targetRow: { id: 3, full_name: '待删行' } },
        ],
      }),
    });
    const onJobStarted = vi.fn();

    const { container } = render(
      <DbSyncTransferPane
        api={api}
        mode="data_sync"
        connections={[mysqlConn, pgConn]}
        defaultSourceConnectionId={mysqlConn.id}
        defaultTargetConnectionId={pgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('users 目标表名')).toBeTruthy());
    fireEvent.click(screen.getByText(/开始数据比对/));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataPlan', expect.any(Object)));

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 1,
        data: {
          planId: 'plan-r3-exc-1',
          kind: 'data',
          status: 'succeeded',
          elapsedMs: 14,
          dataResult: {
            planId: 'plan-r3-exc-1',
            warnings: [],
            elapsedMs: 14,
            tables: [
              { table: 'users', matchKeys: ['id'], insertCount: 1, updateCount: 1, deleteCount: 1, sameCount: 0, chunkedVerified: false },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByLabelText('展开逐行差异 users')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('展开逐行差异 users'));
    await waitFor(() => expect(screen.getByLabelText('选择差异行 ex-1')).toBeTruthy());

    const panel = container.querySelector('.db-row-diff-panel') as HTMLElement;

    // 1. 排除模式下仅取消 ex-1，不勾选未启用删除行 -> 仅下发 excludedRowIds，绝不混发 selectedRowIds
    fireEvent.click(screen.getByLabelText('选择差异行 ex-1'));
    expect((screen.getByLabelText('选择差异行 ex-1') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('选择差异行 ex-2') as HTMLInputElement).checked).toBe(true);
    expect((screen.getByLabelText('选择差异行 ex-3') as HTMLInputElement).checked).toBe(false);
    expect(within(panel).getByText('按动作排除').className).toContain('is-active');
    expect(within(panel).queryByText(/已选行/)).toBeNull();

    fireEvent.click(screen.getByLabelText(/我已核对以上各表差异统计与样本行/));
    fireEvent.click(screen.getByText('执行数据同步'));

    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(1));
    let startCalls = call.mock.calls.filter(([m]) => m === 'db.job.start');
    const firstTblOpt = ((startCalls[0]?.[1] as { dataSyncOptions: { tables: Array<Record<string, unknown>> } }).dataSyncOptions.tables)[0];
    expect(firstTblOpt).toMatchObject({
      table: 'users',
      applyInserts: true,
      applyUpdates: true,
      applyDeletes: false,
      excludedRowIds: ['ex-1'],
    });
    expect(firstTblOpt.selectedRowIds).toBeUndefined();

    // 2. 关闭全部表级动作开关后，在 exclude 模式下勾选未启用删除行 ex-3 -> 自动切换为白名单模式，仅提交 ['ex-3'] 且不跳过该表
    fireEvent.click(screen.getByLabelText('users 应用新增'));
    fireEvent.click(screen.getByLabelText('users 应用修改'));
    expect((screen.getByLabelText('users 应用新增') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('users 应用修改') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('users 应用删除') as HTMLInputElement).checked).toBe(false);

    fireEvent.click(screen.getByLabelText('选择差异行 ex-3'));
    expect(within(panel).getByText('仅选白名单').className).toContain('is-active');
    expect(within(panel).getByText(/已自动切换为「仅选白名单」模式/)).toBeTruthy();
    expect(screen.getByText(/已勾选包含「应用删除 \(DELETE\)」的同步项/)).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/我已核对以上各表差异统计与样本行/));
    fireEvent.click(screen.getByText('执行数据同步'));

    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(2));
    startCalls = call.mock.calls.filter(([m]) => m === 'db.job.start');
    const secondTblOpt = ((startCalls[1]?.[1] as { dataSyncOptions: { tables: Array<Record<string, unknown>> } }).dataSyncOptions.tables)[0];
    expect(secondTblOpt).toMatchObject({
      table: 'users',
      applyInserts: false,
      applyUpdates: false,
      applyDeletes: false,
      selectedRowIds: ['ex-3'],
    });
    expect(secondTblOpt.excludedRowIds).toBeUndefined();

    // 3. 白名单模式下取消全部勾选（空集合）-> 即使重新开启表级开关，也不得退化为整表提交
    fireEvent.click(screen.getByLabelText('users 应用新增'));
    fireEvent.click(screen.getByLabelText('选择差异行 ex-3'));
    expect(within(panel).getByText('已选行 0')).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/我已核对以上各表差异统计与样本行/));
    fireEvent.click(screen.getByText('执行数据同步'));
    expect(call.mock.calls.filter(([m]) => m === 'db.job.start')).toHaveLength(2);
    expect(screen.getByText(/请先执行数据比对并至少为一张表勾选/)).toBeTruthy();

    // 4. 切回按动作排除模式后点击「本页全选」（含未启用删除行 ex-3）-> 自动切白名单并全选 3 行，不混发 excludedRowIds
    fireEvent.click(within(panel).getByText('按动作排除'));
    expect(within(panel).getByText('按动作排除').className).toContain('is-active');
    fireEvent.click(within(panel).getByText('本页全选'));
    expect(within(panel).getByText('仅选白名单').className).toContain('is-active');
    expect(within(panel).getByText('已选行 3')).toBeTruthy();
    expect(within(panel).getByText(/已自动切换为「仅选白名单」模式/)).toBeTruthy();
  });

  it('双向与反向数据 Diff 中 target_to_source 新增行按目标侧字段标绿高亮，反向删除行按源侧字段标红高亮', async () => {
    const { api, call, emit } = createMockBridge({
      'db.diff.dataPlan': () => ({ planId: 'plan-r3-dir-hl-1' }),
      'db.diff.dataRows': () => ({
        planId: 'plan-r3-dir-hl-1',
        table: 'users',
        matchKeys: ['id'],
        columns: ['id', 'full_name', 'status'],
        total: 3,
        offset: 0,
        limit: 50,
        rows: [
          {
            rowId: 'rev-ins-1',
            action: 'insert',
            direction: 'target_to_source',
            key: { id: 10 },
            targetRow: { id: 10, full_name: '仅目标存在用户', status: 'active' },
          },
          {
            rowId: 'fwd-ins-2',
            action: 'insert',
            direction: 'source_to_target',
            key: { id: 11 },
            sourceRow: { id: 11, full_name: '仅源端存在用户', status: 'active' },
          },
          {
            rowId: 'rev-del-3',
            action: 'delete',
            direction: 'target_to_source',
            key: { id: 12 },
            sourceRow: { id: 12, full_name: '反向待删源行', status: 'inactive' },
          },
        ],
      }),
    });

    render(
      <DbSyncTransferPane
        api={api}
        mode="data_sync"
        connections={[mysqlConn, pgConn]}
        defaultSourceConnectionId={mysqlConn.id}
        defaultTargetConnectionId={pgConn.id}
        onJobStarted={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('users 目标表名')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /双向同步/ }));
    fireEvent.click(screen.getByRole('button', { name: /开始数据比对/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataPlan', expect.any(Object)));

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 1,
        data: {
          planId: 'plan-r3-dir-hl-1',
          kind: 'data',
          status: 'succeeded',
          elapsedMs: 18,
          dataResult: {
            planId: 'plan-r3-dir-hl-1',
            warnings: [],
            elapsedMs: 18,
            tables: [
              { table: 'users', matchKeys: ['id'], insertCount: 2, updateCount: 0, deleteCount: 1, sameCount: 0, chunkedVerified: false },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByRole('button', { name: '展开逐行差异 users' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '展开逐行差异 users' }));
    await waitFor(() => expect(screen.getByText(/仅目标存在用户/)).toBeTruthy());

    // 1. 展开 target_to_source 新增行（仅含 targetRow）：目标列应标绿 (.db-diff-line-add.is-changed-target)，源列为空白 (.db-diff-line-empty)
    fireEvent.click(screen.getByText(/仅目标存在用户/));
    const revInsDiff = await waitFor(() => screen.getByRole('region', { name: '字段级差异对比 rev-ins-1' }));
    expect(within(revInsDiff).getAllByText('变更')).toHaveLength(3);
    const revInsRows = revInsDiff.querySelector('tbody')!.querySelectorAll('tr');
    expect(revInsRows).toHaveLength(3);
    revInsRows.forEach((tr) => {
      const cells = tr.querySelectorAll('td');
      expect(cells[1]?.className).toContain('db-diff-line-empty');
      expect(cells[1]?.textContent).toBe('—');
      expect(cells[2]?.className).toContain('db-diff-line-add');
      expect(cells[2]?.className).toContain('is-changed-target');
    });

    // 2. 展开 source_to_target 新增行（仅含 sourceRow）：源列标绿，目标列为空白
    fireEvent.click(screen.getByText(/仅源端存在用户/));
    const fwdInsDiff = await waitFor(() => screen.getByRole('region', { name: '字段级差异对比 fwd-ins-2' }));
    const fwdInsRows = fwdInsDiff.querySelector('tbody')!.querySelectorAll('tr');
    expect(fwdInsRows).toHaveLength(3);
    fwdInsRows.forEach((tr) => {
      const cells = tr.querySelectorAll('td');
      expect(cells[1]?.className).toContain('db-diff-line-add');
      expect(cells[1]?.className).toContain('is-changed-target');
      expect(cells[2]?.className).toContain('db-diff-line-empty');
    });

    // 3. 展开 target_to_source 删除行（仅含 sourceRow）：源列标红 (.db-diff-line-del.is-changed-source)，目标列为空白
    fireEvent.click(screen.getByText(/反向待删源行/));
    const revDelDiff = await waitFor(() => screen.getByRole('region', { name: '字段级差异对比 rev-del-3' }));
    const revDelRows = revDelDiff.querySelector('tbody')!.querySelectorAll('tr');
    expect(revDelRows).toHaveLength(3);
    revDelRows.forEach((tr) => {
      const cells = tr.querySelectorAll('td');
      expect(cells[1]?.className).toContain('db-diff-line-del');
      expect(cells[1]?.className).toContain('is-changed-source');
      expect(cells[2]?.className).toContain('db-diff-line-empty');
    });
  });

  it('白名单模式与本页全选/反选精准维护 selectedRowIds', async () => {
    const { api, call, emit } = createMockBridge({
      'db.diff.dataPlan': () => ({ planId: 'plan-r3-wl-1' }),
      'db.diff.dataRows': () => ({
        planId: 'plan-r3-wl-1',
        table: 'users',
        matchKeys: ['id'],
        columns: ['id', 'full_name'],
        total: 2,
        offset: 0,
        limit: 50,
        rows: [
          { rowId: 'wl-1', action: 'insert', key: { id: 1 }, sourceRow: { id: 1, full_name: 'A' } },
          { rowId: 'wl-2', action: 'update', key: { id: 2 }, sourceRow: { id: 2, full_name: 'B2' }, targetRow: { id: 2, full_name: 'B1' }, changedColumns: ['full_name'] },
        ],
      }),
    });
    const onJobStarted = vi.fn();

    render(
      <DbSyncTransferPane
        api={api}
        mode="data_sync"
        connections={[mysqlConn, pgConn]}
        defaultSourceConnectionId={mysqlConn.id}
        defaultTargetConnectionId={pgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByLabelText('users 目标表名')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: /开始数据比对/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.diff.dataPlan', expect.any(Object)));

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.diff.done',
        seq: 1,
        data: {
          planId: 'plan-r3-wl-1',
          kind: 'data',
          status: 'succeeded',
          elapsedMs: 12,
          dataResult: {
            planId: 'plan-r3-wl-1',
            warnings: [],
            elapsedMs: 12,
            tables: [
              { table: 'users', matchKeys: ['id'], insertCount: 1, updateCount: 1, deleteCount: 0, sameCount: 0, chunkedVerified: false },
            ],
          },
        },
      });
    });

    await waitFor(() => expect(screen.getByRole('button', { name: '展开逐行差异 users' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '展开逐行差异 users' }));
    await waitFor(() => expect(screen.getByLabelText('选择差异行 wl-1')).toBeTruthy());

    // 切换至白名单模式 -> 仅取消 wl-2，再反选 -> 仅剩 wl-2
    fireEvent.click(screen.getByRole('button', { name: '仅选白名单' }));
    fireEvent.click(screen.getByLabelText('选择差异行 wl-2'));
    fireEvent.click(screen.getByRole('button', { name: '本页反选' }));
    expect((screen.getByLabelText('选择差异行 wl-1') as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText('选择差异行 wl-2') as HTMLInputElement).checked).toBe(true);

    fireEvent.click(screen.getByLabelText(/我已核对以上各表差异统计与样本行/));
    fireEvent.click(screen.getByRole('button', { name: /执行数据同步/ }));

    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());
    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    const tblOpt = ((startCall?.[1] as { dataSyncOptions: { tables: Array<Record<string, unknown>> } }).dataSyncOptions.tables)[0];
    expect(tblOpt.selectedRowIds).toEqual(['wl-2']);
    expect(tblOpt.excludedRowIds).toBeUndefined();
  });
});

describe('Wave R3 全对象数据传输、5 项高级选项、NoSQL 传输与方案保存恢复', () => {
  it('支持勾选全对象类型与 5 项高级选项并完整传递至 transferOptions 及保存到 Profile', async () => {
    const { api, call, savedProfiles } = createMockBridge();
    const onJobStarted = vi.fn();

    render(
      <DbSyncTransferPane
        api={api}
        mode="transfer"
        connections={[mysqlConn, pgConn]}
        defaultSourceConnectionId={mysqlConn.id}
        defaultTargetConnectionId={pgConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    await waitFor(() => expect(screen.getByText('users')).toBeTruthy());

    // 1. 勾选全部非表对象类型
    fireEvent.click(screen.getByLabelText('传输对象类型 视图'));
    fireEvent.click(screen.getByLabelText('传输对象类型 物化视图'));
    fireEvent.click(screen.getByLabelText('传输对象类型 函数'));
    fireEvent.click(screen.getByLabelText('传输对象类型 存储过程'));
    fireEvent.click(screen.getByLabelText('传输对象类型 触发器'));
    fireEvent.click(screen.getByLabelText('传输对象类型 事件'));
    fireEvent.click(screen.getByLabelText('传输对象类型 序列'));

    await waitFor(() => expect(screen.getByText('v_active_users')).toBeTruthy());
    fireEvent.click(screen.getByLabelText('v_active_users'));
    fireEvent.change(screen.getByLabelText(/指定函数 \/ 存储过程/), { target: { value: 'fn_calc_tax, sp_close_order' } });
    fireEvent.change(screen.getByLabelText(/指定触发器/), { target: { value: 'trg_orders_audit' } });
    fireEvent.change(screen.getByLabelText(/指定事件/), { target: { value: 'ev_nightly_cleanup' } });
    fireEvent.change(screen.getByLabelText(/指定序列/), { target: { value: 'seq_order_no' } });

    // 2. 勾选全部 5 项高级传输选项
    fireEvent.click(screen.getByLabelText(/lockSourceTables/));
    fireEvent.click(screen.getByLabelText(/disableForeignKeyChecks/));
    fireEvent.click(screen.getByLabelText(/enableIdentityInsert/));
    fireEvent.click(screen.getByLabelText(/resetSequences/));
    fireEvent.click(screen.getByLabelText(/useBulkFastPath/));

    // 3. 保存方案并验证 specJson 完整持久化
    fireEvent.change(screen.getByLabelText('方案名称'), { target: { value: '全对象高配迁移' } });
    fireEvent.click(screen.getByRole('button', { name: /保存方案/ }));
    await waitFor(() => expect(savedProfiles.length).toBe(1));
    const savedSpec = JSON.parse(savedProfiles[0].specJson) as Record<string, unknown>;
    expect(savedSpec).toMatchObject({
      lockSourceTables: true,
      disableForeignKeyChecks: true,
      enableIdentityInsert: true,
      resetSequences: true,
      useBulkFastPath: true,
      views: ['v_active_users'],
      routines: ['fn_calc_tax', 'sp_close_order'],
      triggers: ['trg_orders_audit'],
      events: ['ev_nightly_cleanup'],
      sequences: ['seq_order_no'],
    });
    expect(savedSpec.objectKinds).toEqual(expect.arrayContaining([
      'table', 'view', 'materialized_view', 'function', 'procedure', 'trigger', 'event', 'sequence',
    ]));

    // 4. 启动传输并校验 transferOptions 参数
    fireEvent.click(screen.getByRole('button', { name: /开始数据传输/ }));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalled());

    const startCall = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(startCall?.[1]).toMatchObject({
      kind: 'transfer',
      sourceConnectionId: mysqlConn.id,
      targetConnectionId: pgConn.id,
      confirmed: true,
      transferOptions: {
        tables: ['users', 'orders'],
        objectKinds: expect.arrayContaining([
          'table', 'view', 'materialized_view', 'function', 'procedure', 'trigger', 'event', 'sequence',
        ]),
        views: ['v_active_users'],
        routines: ['fn_calc_tax', 'sp_close_order'],
        triggers: ['trg_orders_audit'],
        events: ['ev_nightly_cleanup'],
        sequences: ['seq_order_no'],
        lockSourceTables: true,
        disableForeignKeyChecks: true,
        enableIdentityInsert: true,
        resetSequences: true,
        useBulkFastPath: true,
      },
    });
  });

  it('从保存的 Profile 完整恢复全对象与 5 项高级传输选项', async () => {
    const profile: DbProfile = {
      id: 'prof-restore-1',
      kind: 'transfer',
      name: '恢复测试方案',
      sourceConnId: mysqlConn.id,
      targetConnId: pgConn.id,
      specJson: JSON.stringify({
        sourceDatabase: 'shop_src',
        targetDatabase: 'shop_tgt',
        tables: ['users'],
        objectKinds: ['table', 'view', 'sequence'],
        views: ['v_active_users'],
        sequences: ['seq_order_no'],
        lockSourceTables: true,
        disableForeignKeyChecks: true,
        enableIdentityInsert: true,
        resetSequences: true,
        useBulkFastPath: true,
      }),
      createdAt: '2026-12-16T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
    };
    const { api } = createMockBridge();

    render(
      <DbSyncTransferPane
        api={api}
        mode="transfer"
        connections={[mysqlConn, pgConn]}
        initialProfile={profile}
        onJobStarted={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect((screen.getByLabelText(/lockSourceTables/) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText(/disableForeignKeyChecks/) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText(/enableIdentityInsert/) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText(/resetSequences/) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText(/useBulkFastPath/) as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText('传输对象类型 视图') as HTMLInputElement).checked).toBe(true);
      expect((screen.getByLabelText('传输对象类型 序列') as HTMLInputElement).checked).toBe(true);
    });
  });

  it('解除仅关系型限制，允许 MongoDB ↔ MongoDB 与 Redis ↔ Redis 连接对进行集合与键传输', async () => {
    const { api, call } = createMockBridge();
    const onJobStarted = vi.fn();

    render(
      <DbSyncTransferPane
        api={api}
        mode="transfer"
        connections={[mongoSrcConn, mongoTgtConn, redisSrcConn, redisTgtConn]}
        defaultSourceConnectionId={mongoSrcConn.id}
        defaultTargetConnectionId={mongoTgtConn.id}
        onJobStarted={onJobStarted}
      />,
    );

    // 1. MongoDB ↔ MongoDB 集合传输
    await waitFor(() => expect(screen.getByText('events')).toBeTruthy());
    expect(screen.getByText(/MongoDB ↔ MongoDB/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /开始数据传输/ }));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(1));

    const mongoStart = call.mock.calls.find(([m]) => m === 'db.job.start');
    expect(mongoStart?.[1]).toMatchObject({
      kind: 'transfer',
      sourceConnectionId: mongoSrcConn.id,
      targetConnectionId: mongoTgtConn.id,
      transferOptions: {
        objectKinds: ['collection'],
        tables: ['events', 'profiles'],
      },
    });

    // 2. 切换源连接为 Redis -> 自动配对目标 Redis 并启动键传输
    fireEvent.change(screen.getByLabelText('源数据库连接'), { target: { value: redisSrcConn.id } });
    await waitFor(() => expect(screen.getByText('session:1001')).toBeTruthy());
    expect(screen.getByText(/Redis ↔ Redis/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /开始数据传输/ }));
    await waitFor(() => expect(onJobStarted).toHaveBeenCalledTimes(2));

    const startCalls = call.mock.calls.filter(([m]) => m === 'db.job.start');
    expect(startCalls[1]?.[1]).toMatchObject({
      kind: 'transfer',
      sourceConnectionId: redisSrcConn.id,
      targetConnectionId: redisTgtConn.id,
      transferOptions: {
        objectKinds: ['redis_key'],
        tables: ['session:1001', 'config:site'],
      },
    });
  });
});
