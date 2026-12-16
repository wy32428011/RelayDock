import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DbCompletionIndex } from '@relaydock/protocol';
import {
  VisualQueryBuilder,
  applyJoinConnection,
  autoLayoutQbNodes,
  generateBuilderSql,
  parseSqlToBuilderState,
  type QbColumnMeta,
  type QbJoinEdge,
  type QbTableEntry,
} from './query-builder';

const sampleCompletion: DbCompletionIndex = {
  connectionId: 'conn-qb-1',
  database: 'shop',
  schema: 'public',
  generatedAt: '2026-12-16T00:00:00Z',
  schemas: ['public'],
  tables: [
    {
      name: 'users',
      schema: 'public',
      kind: 'table',
      columns: [
        { name: 'id', type: 'bigint', primaryKey: true },
        { name: 'name', type: 'varchar(128)' },
        { name: 'email', type: 'varchar(255)' },
        { name: 'status', type: 'varchar(32)' },
      ],
    },
    {
      name: 'orders',
      schema: 'public',
      kind: 'table',
      columns: [
        { name: 'id', type: 'bigint', primaryKey: true },
        { name: 'user_id', type: 'bigint' },
        { name: 'amount', type: 'numeric(12,2)' },
        { name: 'status', type: 'varchar(32)' },
      ],
    },
    {
      name: 'v_vip_users',
      schema: 'public',
      kind: 'view',
      columns: [
        { name: 'id', type: 'bigint', primaryKey: true },
        { name: 'name', type: 'varchar(128)' },
      ],
    },
  ],
  functions: ['COUNT', 'SUM', 'AVG', 'MIN', 'MAX'],
};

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

afterEach(cleanup);

describe('Wave R2 Query Builder 纯函数与 SQL 双向同步测试', () => {
  it('generateBuilderSql 支持多表 JOIN、聚合、CTE WITH、派生表、UNION ALL 及多引擎方言（含 MSSQL TOP 与 Oracle FETCH FIRST）', () => {
    const tables: QbTableEntry[] = [
      { uid: 'tbl-1', tableName: 'active_users', alias: 'u', isCte: true },
      { uid: 'tbl-2', tableName: 'orders', schema: 'public', alias: 'o' },
      {
        uid: 'tbl-3',
        tableName: '派生表 (s)',
        alias: 's',
        isSubquery: true,
        subquerySql: 'SELECT user_id, SUM(amount) AS total FROM refunds GROUP BY user_id',
      },
    ];
    const joins: QbJoinEdge[] = [
      {
        uid: 'jn-1',
        sourceTableUid: 'tbl-1',
        targetTableUid: 'tbl-2',
        sourceAlias: 'u',
        sourceCol: 'id',
        targetAlias: 'o',
        targetCol: 'user_id',
        joinType: 'LEFT',
      },
      {
        uid: 'jn-2',
        sourceTableUid: 'tbl-1',
        targetTableUid: 'tbl-3',
        sourceAlias: 'u',
        sourceCol: 'id',
        targetAlias: 's',
        targetCol: 'user_id',
        joinType: 'CROSS',
      },
    ];

    const pgSql = generateBuilderSql({
      engine: 'postgresql',
      ctes: [
        {
          uid: 'cte-1',
          name: 'active_users',
          sql: "SELECT id, name FROM public.users WHERE status = 'active'",
        },
      ],
      tables,
      joins,
      selects: [
        { uid: 'sel-1', tableAlias: 'u', column: 'name', agg: '', alias: 'user_name' },
        { uid: 'sel-2', tableAlias: 'o', column: 'amount', agg: 'SUM', alias: 'total_amount' },
        { uid: 'sel-3', tableAlias: 'o', column: 'id', agg: 'COUNT', alias: 'order_cnt' },
      ],
      distinct: true,
      wheres: [
        { uid: 'wh-1', logic: 'AND', columnRef: 'o.amount', op: '>=', value: '100' },
        { uid: 'wh-2', logic: 'AND', columnRef: 'o.status', op: 'IN', value: 'paid, shipped' },
        { uid: 'wh-3', logic: 'OR', columnRef: 'u.name', op: 'NOT LIKE', value: 'test%' },
        { uid: 'wh-4', logic: 'AND', columnRef: 'o.user_id', op: 'IS NOT NULL', value: '' },
      ],
      groupBy: ['u.name'],
      having: 'COUNT("o"."id") > 1',
      unions: [
        { uid: 'uni-1', operator: 'UNION ALL', sql: "SELECT 'guest', 0, 0" },
      ],
      orders: [{ uid: 'ord-1', columnRef: 'u.name', direction: 'ASC' }],
      limit: '25',
    });

    expect(pgSql).toContain('WITH "active_users" AS (');
    expect(pgSql).toContain('SELECT DISTINCT "u"."name" AS "user_name", SUM("o"."amount") AS "total_amount", COUNT("o"."id") AS "order_cnt"');
    expect(pgSql).toContain('FROM "active_users" AS "u"');
    expect(pgSql).toContain('LEFT JOIN "public"."orders" AS "o" ON "u"."id" = "o"."user_id"');
    expect(pgSql).toContain('CROSS JOIN (SELECT user_id, SUM(amount) AS total FROM refunds GROUP BY user_id) AS "s"');
    expect(pgSql).toContain(`WHERE "o"."amount" >= 100 AND "o"."status" IN ('paid', 'shipped') OR "u"."name" NOT LIKE 'test%' AND "o"."user_id" IS NOT NULL`);
    expect(pgSql).toContain('GROUP BY "u"."name"');
    expect(pgSql).toContain('HAVING COUNT("o"."id") > 1');
    expect(pgSql).toContain("UNION ALL\nSELECT 'guest', 0, 0");
    expect(pgSql).toContain('ORDER BY "u"."name" ASC');
    expect(pgSql).toContain('LIMIT 25;');

    // MSSQL TOP (N) + bracket identifiers + legacy inline join compatibility (no joins[] arg)
    const mssqlSql = generateBuilderSql({
      engine: 'mssql',
      tables: [
        { uid: 'm1', tableName: 'users', schema: 'dbo', alias: 't1' },
        { uid: 'm2', tableName: 'orders', schema: 'dbo', alias: 't2', joinType: 'INNER', joinLeftRef: 't1.id', joinRightCol: 'user_id' },
      ],
      selects: [{ uid: 'ms1', tableAlias: 't1', column: 'id', agg: '', alias: '' }],
      distinct: false,
      wheres: [],
      groupBy: [],
      having: '',
      orders: [],
      limit: '15',
    });
    expect(mssqlSql).toContain('SELECT TOP (15) [t1].[id]');
    expect(mssqlSql).toContain('FROM [dbo].[users] AS [t1]');
    expect(mssqlSql).toContain('INNER JOIN [dbo].[orders] AS [t2] ON [t1].[id] = [t2].[user_id]');
    expect(mssqlSql).not.toContain('LIMIT 15');

    // Oracle FETCH FIRST N ROWS ONLY
    const oracleSql = generateBuilderSql({
      engine: 'oracle',
      tables: [{ uid: 'o1', tableName: 'orders', alias: 't1' }],
      selects: [{ uid: 'os1', tableAlias: 't1', column: 'id', agg: '', alias: '' }],
      distinct: false,
      wheres: [],
      groupBy: [],
      having: '',
      orders: [],
      limit: '10',
    });
    expect(oracleSql).toContain('FETCH FIRST 10 ROWS ONLY;');
  });

  it('parseSqlToBuilderState 完整解析 WITH / JOIN / WHERE / GROUP BY / HAVING / UNION ALL / ORDER BY / LIMIT 并往返保真', () => {
    const complexSql = `
      -- 统计活跃用户订单
      WITH active_users AS (
        SELECT id, name FROM public.users WHERE status = 'active'
      )
      SELECT DISTINCT "u"."name" AS "user_name", COUNT("o"."id") AS "order_cnt", SUM("o"."amount") AS "total_amt"
      FROM "active_users" AS "u"
      LEFT JOIN "public"."orders" AS "o" ON "u"."id" = "o"."user_id"
      WHERE "o"."amount" >= 50 AND "o"."status" IN ('paid', 'shipped') AND "u"."name" != 'not like this' AND "o"."user_id" IS NOT NULL
      GROUP BY "u"."name"
      HAVING COUNT("o"."id") >= 2
      UNION ALL
      SELECT 'guest', 0, 0
      ORDER BY "u"."name" DESC
      LIMIT 40;
    `;

    const parsed = parseSqlToBuilderState(complexSql, sampleCompletion.tables);
    expect(parsed.ok).toBe(true);
    expect(parsed.state.ctes).toHaveLength(1);
    expect(parsed.state.ctes[0].name).toBe('active_users');
    expect(parsed.state.distinct).toBe(true);
    expect(parsed.state.tables).toHaveLength(2);
    expect(parsed.state.tables[0]).toMatchObject({ tableName: 'active_users', alias: 'u', isCte: true });
    expect(parsed.state.tables[1]).toMatchObject({ tableName: 'orders', schema: 'public', alias: 'o' });
    expect(parsed.state.joins).toHaveLength(1);
    expect(parsed.state.joins[0]).toMatchObject({
      sourceAlias: 'u',
      sourceCol: 'id',
      targetAlias: 'o',
      targetCol: 'user_id',
      joinType: 'LEFT',
    });
    expect(parsed.state.selects).toHaveLength(3);
    expect(parsed.state.selects[1]).toMatchObject({ tableAlias: 'o', column: 'id', agg: 'COUNT', alias: 'order_cnt' });
    expect(parsed.state.wheres).toHaveLength(4);
    expect(parsed.state.wheres[1]).toMatchObject({ op: 'IN', value: 'paid, shipped' });
    // Quote-aware WHERE parser must NOT misinterpret 'not like this' as NOT LIKE
    expect(parsed.state.wheres[2]).toMatchObject({ op: '!=', value: 'not like this' });
    expect(parsed.state.wheres[3]).toMatchObject({ op: 'IS NOT NULL' });
    expect(parsed.state.groupBy).toEqual(['u.name']);
    expect(parsed.state.having).toContain('COUNT("o"."id") >= 2');
    expect(parsed.state.unions).toHaveLength(1);
    expect(parsed.state.unions[0]).toMatchObject({ operator: 'UNION ALL', sql: "SELECT 'guest', 0, 0" });
    expect(parsed.state.orders).toEqual([expect.objectContaining({ columnRef: 'u.name', direction: 'DESC' })]);
    expect(parsed.state.limit).toBe('40');

    // Round-trip regeneration preserves every clause
    const regenerated = generateBuilderSql({ engine: 'postgresql', ...parsed.state });
    expect(regenerated).toContain('WITH "active_users" AS (');
    expect(regenerated).toContain('LEFT JOIN "public"."orders" AS "o" ON "u"."id" = "o"."user_id"');
    expect(regenerated).toContain(`"u"."name" != 'not like this'`);
    expect(regenerated).toContain('UNION ALL');
    expect(regenerated).toContain('ORDER BY "u"."name" DESC');
    expect(regenerated).toContain('LIMIT 40;');

    // Derived subquery table + MSSQL TOP parsing
    const derivedRes = parseSqlToBuilderState(
      'SELECT TOP (12) [sub].[user_id], [u].[name] FROM (SELECT user_id, amount FROM orders) AS [sub] INNER JOIN [dbo].[users] AS [u] ON [sub].[user_id] = [u].[id]',
    );
    expect(derivedRes.ok).toBe(true);
    expect(derivedRes.state.limit).toBe('12');
    expect(derivedRes.state.tables[0].isSubquery).toBe(true);
    expect(derivedRes.state.tables[0].subquerySql).toBe('SELECT user_id, amount FROM orders');
    expect(derivedRes.state.joins[0]).toMatchObject({ sourceAlias: 'sub', sourceCol: 'user_id', targetAlias: 'u', targetCol: 'id' });

    // Non-SELECT statement rejected gracefully
    const badRes = parseSqlToBuilderState('DELETE FROM users WHERE id = 1');
    expect(badRes.ok).toBe(false);
    expect(badRes.error).toContain('SELECT');
  });

  it('autoLayoutQbNodes 与 applyJoinConnection 正确计算 Dagre 坐标并处理拖拽列连线建 JOIN', () => {
    const tables: QbTableEntry[] = [
      { uid: 'n1', tableName: 'users', alias: 't1' },
      { uid: 'n2', tableName: 'orders', alias: 't2' },
    ];
    const colsMap = new Map<string, QbColumnMeta[]>([
      ['t1', [{ name: 'id' }, { name: 'tenant_id' }]],
      ['t2', [{ name: 'id' }, { name: 'user_id' }, { name: 'tenant_id' }]],
    ]);
    const initialAutoJoin: QbJoinEdge[] = [
      {
        uid: 'auto-1',
        sourceTableUid: 'n1',
        targetTableUid: 'n2',
        sourceAlias: 't1',
        sourceCol: 'id',
        targetAlias: 't2',
        targetCol: 'id',
        joinType: 'LEFT',
        autoCreated: true,
      },
    ];

    // Dragging t1.id -> t2.user_id replaces autoCreated placeholder and preserves LEFT join type
    const step1 = applyJoinConnection(tables, initialAutoJoin, colsMap, {
      source: 'n1',
      sourceHandle: 'id',
      target: 'n2',
      targetHandle: 'user_id',
    });
    expect(step1.createdUid).toBeTruthy();
    expect(step1.joins).toHaveLength(1);
    expect(step1.joins[0]).toMatchObject({
      sourceAlias: 't1',
      sourceCol: 'id',
      targetAlias: 't2',
      targetCol: 'user_id',
      joinType: 'LEFT',
      autoCreated: false,
    });

    // Dragging a second pair t1.tenant_id -> t2.tenant_id creates a multi-column AND join edge
    const step2 = applyJoinConnection(tables, step1.joins, colsMap, {
      source: 'n1',
      sourceHandle: 'tenant_id',
      target: 'n2',
      targetHandle: 'tenant_id',
    });
    expect(step2.joins).toHaveLength(2);

    // Duplicate & self-loop rejected
    const dup = applyJoinConnection(tables, step2.joins, colsMap, {
      source: 'n2',
      sourceHandle: 'user_id',
      target: 'n1',
      targetHandle: 'id',
    });
    expect(dup.createdUid).toBeNull();
    expect(dup.joins).toHaveLength(2);

    const selfLoop = applyJoinConnection(tables, step2.joins, colsMap, {
      source: 'n1',
      sourceHandle: 'id',
      target: 'n1',
      targetHandle: 'tenant_id',
    });
    expect(selfLoop.createdUid).toBeNull();

    // Dagre layout assigns distinct horizontal coordinates
    const laidOut = autoLayoutQbNodes(tables, step2.joins, colsMap);
    expect(Number.isFinite(laidOut[0].x)).toBe(true);
    expect(Number.isFinite(laidOut[1].x)).toBe(true);
    expect(laidOut[1].x!).toBeGreaterThan(laidOut[0].x!);
  });
});

describe('Wave R2 VisualQueryBuilder 画布交互组件测试', () => {
  it('支持左侧对象托盘搜索与拖入/点击加入画布、渲染自定义节点与列勾选、编辑 JOIN/CTE/UNION 并触发 onApplySql 与 onRunSql', () => {
    const onApplySql = vi.fn();
    const onRunSql = vi.fn();
    const onCopySql = vi.fn();

    const { container } = render(
      <VisualQueryBuilder
        engine="postgresql"
        completion={sampleCompletion}
        onApplySql={onApplySql}
        onRunSql={onRunSql}
        onCopySql={onCopySql}
      />,
    );

    // 1. Search tray and click "加入画布" for users
    fireEvent.change(screen.getByLabelText('搜索表或视图'), { target: { value: 'users' } });
    expect(screen.queryByLabelText('将 orders 加入画布')).toBeNull();
    fireEvent.click(screen.getByLabelText('将 users 加入画布'));

    // Clear search and HTML5 drag-and-drop "orders" onto the canvas
    fireEvent.change(screen.getByLabelText('搜索表或视图'), { target: { value: '' } });
    const canvasEl = screen.getByLabelText('可视化查询关系画布');
    const dtData: Record<string, string> = {};
    const mockDataTransfer = {
      setData: (k: string, v: string) => { dtData[k] = v; },
      getData: (k: string) => dtData[k] ?? '',
      effectAllowed: 'copy',
      dropEffect: 'copy',
    };
    const ordersTrayItem = screen.getByLabelText('将 orders 加入画布').parentElement!;
    fireEvent.dragStart(ordersTrayItem, { dataTransfer: mockDataTransfer });
    fireEvent.dragOver(canvasEl, { dataTransfer: mockDataTransfer });
    fireEvent.drop(canvasEl, { dataTransfer: mockDataTransfer, clientX: 340, clientY: 120 });

    // 2. Verify custom ReactFlow table nodes & column handles rendered
    expect(container.querySelectorAll('.db-qb-node').length).toBe(2);
    expect(container.querySelectorAll('.db-qb-node-col').length).toBeGreaterThanOrEqual(6);
    expect(container.querySelector('[data-handleid="user_id"]')).toBeTruthy();

    // Check initial auto-matched FK join (users.id = orders.user_id) and toggle column selection
    const previewPre = screen.getByLabelText('可视化生成的 SQL');
    expect(previewPre.textContent).toContain('INNER JOIN "public"."orders" AS "t2" ON "t1"."id" = "t2"."user_id"');

    // Toggle column checkbox t1.status on
    const statusCheckbox = screen.getByLabelText<HTMLInputElement>('选择列 t1.status');
    expect(statusCheckbox.checked).toBe(false);
    fireEvent.click(statusCheckbox);
    expect(previewPre.textContent).toContain('"t1"."status"');

    // 3. Switch JOIN type to LEFT and test auto-layout button
    fireEvent.change(screen.getByLabelText('t2 JOIN 类型'), { target: { value: 'LEFT' } });
    expect(previewPre.textContent).toContain('LEFT JOIN "public"."orders" AS "t2"');
    fireEvent.click(screen.getByRole('button', { name: '自动排布' }));

    // 4. Add CTE (WITH) and UNION ALL branch
    fireEvent.click(screen.getByRole('button', { name: '添加 CTE' }));
    fireEvent.change(screen.getByLabelText('CTE 名称 #1'), { target: { value: 'recent_orders' } });
    fireEvent.change(screen.getByLabelText('CTE SQL #1'), {
      target: { value: 'SELECT id, user_id FROM public.orders WHERE amount > 10' },
    });
    expect(previewPre.textContent).toContain('WITH "recent_orders" AS (');

    fireEvent.click(screen.getByRole('button', { name: '添加集合分支' }));
    fireEvent.change(screen.getByLabelText('集合分支 SQL #1'), {
      target: { value: "SELECT 0, 'fallback', '', '', 0, 0, 0" },
    });
    expect(previewPre.textContent).toContain('UNION ALL');

    // 5. Trigger onCopySql, onApplySql (single argument), and onRunSql ("直接执行")
    fireEvent.click(screen.getByRole('button', { name: '复制 SQL' }));
    expect(onCopySql).toHaveBeenCalledWith(expect.stringContaining('WITH "recent_orders"'));

    fireEvent.click(screen.getByRole('button', { name: '回填 SQL 编辑器' }));
    expect(onApplySql).toHaveBeenCalledWith(expect.stringContaining('LEFT JOIN "public"."orders" AS "t2"'));

    fireEvent.click(screen.getByRole('button', { name: '直接执行' }));
    expect(onRunSql).toHaveBeenCalledWith(expect.stringContaining('UNION ALL'));
  });

  it('支持视图设计器模式 (mode="view", initialSql, applyLabel) 与「从 SQL 解析回画布」双向同步，及无 ResizeObserver 兜底', () => {
    const onApplySql = vi.fn();
    render(
      <VisualQueryBuilder
        engine="postgresql"
        completion={sampleCompletion}
        mode="view"
        initialSql={'SELECT "u"."id", "u"."name" FROM "public"."users" AS "u" WHERE "u"."status" = \'active\''}
        applyLabel="应用到视图 SQL"
        onApplySql={onApplySql}
      />,
    );

    // initialSql auto-populated onto canvas on mount
    const preview = screen.getByLabelText('可视化生成的 SQL');
    expect(preview.textContent).toContain('FROM "public"."users" AS "u"');
    expect(preview.textContent).toContain(`WHERE "u"."status" = 'active'`);

    // Open collapsible SQL import bar and import a new multi-table query
    fireEvent.click(screen.getByRole('button', { name: '从 SQL 解析回画布' }));
    const sqlInput = screen.getByLabelText('待解析的 SQL');
    fireEvent.change(sqlInput, {
      target: {
        value: 'SELECT t1.id, t2.amount FROM public.users AS t1 RIGHT JOIN public.orders AS t2 ON t1.id = t2.user_id LIMIT 20',
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '解析到画布' }));
    expect(preview.textContent).toContain('RIGHT JOIN "public"."orders" AS "t2" ON "t1"."id" = "t2"."user_id"');
    expect(preview.textContent).toContain('LIMIT 20;');

    fireEvent.click(screen.getByRole('button', { name: '应用到视图 SQL' }));
    expect(onApplySql).toHaveBeenCalledWith(expect.stringContaining('RIGHT JOIN "public"."orders" AS "t2"'));
    cleanup();

    // Verify safe fallback when ResizeObserver is unavailable in headless jsdom
    const savedRO = globalThis.ResizeObserver;
    try {
      // @ts-expect-error simulating jsdom environment without ResizeObserver
      delete globalThis.ResizeObserver;
      render(
        <VisualQueryBuilder
          engine="mysql"
          completionIndex={sampleCompletion}
          initialSql="SELECT id FROM users"
          onApplySql={vi.fn()}
        />,
      );
      expect(screen.getByLabelText('可视化生成的 SQL').textContent).toContain('FROM `users`');
    } finally {
      globalThis.ResizeObserver = savedRO;
    }
  });
});
