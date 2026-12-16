import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  DbConnection,
  DbDataBrowseResult,
  DbSessionSummary,
  DbTableInspect,
} from '@relaydock/protocol';
import { DbDataGrid } from './data-grid';
import {
  DB_FILTER_GROUP_MAX_DEPTH,
  normalizeFilterGroupForRpc,
  parseEnumOrSetOptions,
  parseSpatialGeometry,
  parseTsvMatrix,
  validateHexInput,
} from './data-grid-editors';

const baseCapabilities = {
  transactions: true,
  savepoints: true,
  schemas: true,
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

const sampleConn: DbConnection = {
  id: 'conn-r1-grid',
  name: 'R1 网格测试库',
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
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleSession: DbSessionSummary = {
  sessionId: 'sess-r1-1',
  connectionId: sampleConn.id,
  connectionName: sampleConn.name,
  engine: 'mysql',
  databaseName: 'shop',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '8.0.36',
  capabilities: baseCapabilities,
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const defaultBrowseResult: DbDataBrowseResult = {
  database: 'shop',
  table: 'orders',
  columns: [
    { name: 'id', dbType: 'int', canonicalType: 'int', nullable: false, primaryKey: true, autoIncrement: true },
    { name: 'status', dbType: "enum('draft','paid','refunded')", canonicalType: 'enum', nullable: false },
    { name: 'flags', dbType: "set('read','write','admin')", canonicalType: 'string', nullable: true },
    { name: 'amount', dbType: 'decimal(10,2)', canonicalType: 'decimal', nullable: true },
    { name: 'role_id', dbType: 'int', canonicalType: 'int', nullable: true },
    { name: 'created_at', dbType: 'datetime', canonicalType: 'datetime', nullable: true },
    { name: 'full_label', dbType: 'varchar(128)', canonicalType: 'string', nullable: true },
    { name: 'payload', dbType: 'blob', canonicalType: 'binary', nullable: true, binary: true },
    { name: 'geom', dbType: 'geometry', canonicalType: 'geo', nullable: true },
  ],
  primaryKey: ['id'],
  editable: true,
  rows: [
    [
      1,
      'draft',
      'read',
      100,
      10,
      '2026-12-01 09:00:00',
      'GEN-1',
      { __rdLob: true, cellId: 'lob-hex-1', binary: true, totalBytes: 4, preview: 'DEADBEEF', previewEncoding: 'hex', truncated: false },
      'POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))',
    ],
    [
      2,
      'paid',
      'read,write',
      250,
      null,
      '2026-12-02 10:30:00',
      'GEN-2',
      null,
      '{"type":"FeatureCollection","features":[{"type":"Feature","geometry":{"type":"Point","coordinates":[116.404,39.915]},"properties":{"name":"BJ"}},{"type":"Feature","geometry":{"type":"LineString","coordinates":[[116.3,39.9],[116.5,40.0]]},"properties":{}}]}',
    ],
  ],
  offset: 0,
  limit: 100,
  hasMore: false,
  elapsedMs: 6,
};

const defaultInspectResult: DbTableInspect = {
  database: 'shop',
  name: 'orders',
  kind: 'table',
  columns: [
    { name: 'id', type: 'int', nullable: false, primaryKey: true, autoIncrement: true },
    { name: 'status', type: "enum('draft','paid','refunded')", nullable: false, defaultValue: "'draft'" },
    { name: 'flags', type: "set('read','write','admin')", nullable: true },
    { name: 'amount', type: 'decimal(10,2)', nullable: true, defaultValue: '0' },
    { name: 'role_id', type: 'int', nullable: true },
    { name: 'created_at', type: 'datetime', nullable: true },
    { name: 'full_label', type: 'varchar(128)', nullable: true, generatedExpr: "concat('GEN-', id)", generatedStored: true },
    { name: 'payload', type: 'blob', nullable: true },
    { name: 'geom', type: 'geometry', nullable: true },
  ],
  primaryKey: ['id'],
  indexes: [{ name: 'PRIMARY', columns: ['id'], unique: true, primary: true }],
  foreignKeys: [
    { name: 'fk_orders_role', columns: ['role_id'], refSchema: 'public', refTable: 'roles', refColumns: ['id'] },
  ],
  checks: [],
  triggers: [],
};

function createGridBridge(overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {}) {
  const clipboardState = { text: '' };
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) {
      return await overrides[method](params);
    }
    switch (method) {
      case 'db.data.browse':
        return defaultBrowseResult;
      case 'db.meta.inspectObject':
        return defaultInspectResult;
      case 'db.data.applyChanges':
        return { ok: true, previewSql: [], inserted: 1, updated: 1, deleted: 0, elapsedMs: 4 };
      case 'clipboard.writeText':
        clipboardState.text = String(params.text ?? '');
        return { ok: true };
      case 'clipboard.readText':
        return { text: clipboardState.text };
      default:
        return {};
    }
  });
  const api: Bridge = {
    call: call as unknown as Bridge['call'],
    subscribe: () => () => {},
  };
  return { api, call, clipboardState };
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

afterEach(cleanup);

describe('Wave R1 数据网格：电子表格列操作、多列排序、矩形选区、TSV 粘贴与 Undo/Redo', () => {
  it('支持列冻结、列宽拖拽/双击恢复、列显示/隐藏管理、列重排与 Shift+点击多列排序', async () => {
    const { api, call } = createGridBridge();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sampleSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('GEN-1');

    // 1. 冻结列 id 与 status，验证 .db-grid-pinned-col 及累加 sticky left 偏移
    fireEvent.click(screen.getByRole('button', { name: '冻结列 id' }));
    fireEvent.click(screen.getByRole('button', { name: '冻结列 status' }));

    const idHeader = document.querySelector('th[data-col-name="id"]') as HTMLElement;
    const statusHeader = document.querySelector('th[data-col-name="status"]') as HTMLElement;
    expect(idHeader.classList.contains('db-grid-pinned-col')).toBe(true);
    expect(idHeader.style.position).toBe('sticky');
    expect(idHeader.style.left).toBe('64px');
    expect(statusHeader.classList.contains('db-grid-pinned-col')).toBe(true);
    expect(statusHeader.style.left).toBe('204px');

    // 2. 拖拽调整列宽（最小 64px / 最大 640px）及双击恢复默认
    const resizeHandle = screen.getByRole('separator', { name: '调整列 id 宽度' });
    fireEvent.mouseDown(resizeHandle, { clientX: 100 });
    fireEvent.mouseMove(window, { clientX: 220 });
    fireEvent.mouseUp(window);
    expect(idHeader.style.width).toBe('260px');
    // status 冻结列 left 偏移同步联动更新为 64 + 260 = 324px
    expect(statusHeader.style.left).toBe('324px');

    fireEvent.doubleClick(resizeHandle);
    expect(idHeader.style.width).toBe('140px');

    // 3. 列显示/隐藏管理器：搜索列并隐藏 amount
    fireEvent.click(screen.getByRole('button', { name: /列管理/ }));
    const colDialog = await screen.findByRole('dialog', { name: '列显示与冻结管理' });
    const searchInput = within(colDialog).getByLabelText('搜索列');
    fireEvent.change(searchInput, { target: { value: 'amount' } });
    fireEvent.click(within(colDialog).getByLabelText('显示列 amount'));
    expect(document.querySelector('th[data-col-name="amount"]')).toBeNull();

    // 恢复全选显示
    fireEvent.click(within(colDialog).getByRole('button', { name: '全选显示' }));
    expect(document.querySelector('th[data-col-name="amount"]')).not.toBeNull();
    fireEvent.click(within(colDialog).getByRole('button', { name: '关闭列管理器' }));

    // 4. 真正的多列排序：普通点击单列排序 + Shift+点击追加次级排序，显示 1↑ / 2↑
    const idSortBtn = within(idHeader).getByRole('button', { name: /^id/ });
    const amountHeader = document.querySelector('th[data-col-name="amount"]') as HTMLElement;
    const amountSortBtn = within(amountHeader).getByRole('button', { name: /^amount/ });

    fireEvent.click(idSortBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      sorts: [{ column: 'id', direction: 'asc' }],
    })));
    expect(idHeader.textContent).toContain('1↑');

    fireEvent.click(amountSortBtn, { shiftKey: true });
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      sorts: [
        { column: 'id', direction: 'asc' },
        { column: 'amount', direction: 'asc' },
      ],
    })));
    expect(amountHeader.textContent).toContain('2↑');

    // Shift+再次点击 amount 切换为降序 2↓
    fireEvent.click(amountSortBtn, { shiftKey: true });
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      sorts: [
        { column: 'id', direction: 'asc' },
        { column: 'amount', direction: 'desc' },
      ],
    })));
    expect(amountHeader.textContent).toContain('2↓');

    // 5. 列拖拽重排：将 amount 拖到 flags 之前，且编辑重排后的列仍精确映射到原始列名
    const flagsHeader = document.querySelector('th[data-col-name="flags"]') as HTMLElement;
    fireEvent.dragStart(amountHeader, { dataTransfer: { setData: vi.fn(), getData: () => '3' } });
    fireEvent.dragOver(flagsHeader);
    fireEvent.drop(flagsHeader, { dataTransfer: { getData: () => '3' } });
    fireEvent.dragEnd(amountHeader);

    const headerOrder = Array.from(document.querySelectorAll('thead th[data-col-name]')).map((el) => el.getAttribute('data-col-name'));
    expect(headerOrder.indexOf('amount')).toBeLessThan(headerOrder.indexOf('flags'));

    // 双击重排后的 amount 单元格（100）改为 777 并提交，验证 values.amount === '777'（未串列到 flags）
    fireEvent.doubleClick(screen.getByText('100'));
    const amountInput = await screen.findByLabelText('编辑 amount');
    fireEvent.change(amountInput, { target: { value: '777' } });
    fireEvent.keyDown(amountInput, { key: 'Enter' });
    fireEvent.click(await screen.findByRole('button', { name: /提交更改 \(1\)/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.applyChanges', expect.anything()));
    const applyArgs = call.mock.calls.find(([m]) => m === 'db.data.applyChanges')?.[1] as {
      changes: Array<{ op: string; values?: Record<string, unknown> }>;
    };
    expect(applyArgs.changes[0].values).toEqual({ amount: '777' });
  }, 15000);

  it('支持矩形多选、TSV 复制、批量填充/SET NULL、Excel 多行 TSV 粘贴追加新行、Undo/Redo 与复制行', async () => {
    const { api, call, clipboardState } = createGridBridge();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sampleSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('GEN-1');

    // 1. 矩形多选：点 (row 0, col 1 status) -> Shift+点 (row 1, col 3 amount)
    const startTd = document.querySelector('td[data-row-index="0"][data-col-index="1"]') as HTMLElement;
    const endTd = document.querySelector('td[data-row-index="1"][data-col-index="3"]') as HTMLElement;
    fireEvent.mouseDown(startTd, { button: 0 });
    fireEvent.click(startTd);
    fireEvent.mouseUp(window);
    fireEvent.mouseDown(endTd, { button: 0, shiftKey: true });
    fireEvent.click(endTd, { shiftKey: true });

    const selBar = await screen.findByLabelText('多选批量操作栏');
    expect(selBar.textContent).toContain('2×3');

    // 复制选区为 TSV
    fireEvent.click(within(selBar).getByRole('button', { name: '复制选区 (TSV)' }));
    await waitFor(() => expect(clipboardState.text).toBe('draft\tread\t100\npaid\tread,write\t250'));

    // 批量填充选区
    fireEvent.change(within(selBar).getByLabelText('批量填充值'), { target: { value: 'batch_val' } });
    fireEvent.click(within(selBar).getByRole('button', { name: '批量填充' }));
    expect(await screen.findByRole('button', { name: /提交更改 \(2\)/ })).toBeTruthy();

    // 撤销批量填充 (Ctrl+Z) 并重做 (Ctrl+Y)
    const gridPane = document.querySelector('.db-grid-pane') as HTMLElement;
    fireEvent.keyDown(gridPane, { key: 'z', ctrlKey: true });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: '提交更改' }).disabled).toBe(true));

    fireEvent.keyDown(gridPane, { key: 'y', ctrlKey: true });
    expect(await screen.findByRole('button', { name: /提交更改 \(2\)/ })).toBeTruthy();

    // 撤销回干净态，再测试 Excel 多行多列 TSV 粘贴（起始格 row 1, col 3 amount -> 跨过生成列 col 6 并溢出追加新行）
    fireEvent.click(screen.getByRole('button', { name: '撤销' }));
    const pasteAnchorTd = document.querySelector('td[data-row-index="1"][data-col-index="3"]') as HTMLElement;
    fireEvent.mouseDown(pasteAnchorTd, { button: 0 });
    fireEvent.click(pasteAnchorTd);
    fireEvent.mouseUp(window);

    // 3 行 × 4 列粘贴：col 3(amount), col 4(role_id), col 5(created_at), col 6(full_label 生成列只读应跳过!)
    // row 1 覆盖，row 2 & row 3 超出当前 2 行 -> 自动追加 2 条 isNew 行
    const tsvPayload = '999\t20\t2026-12-10 12:00:00\tTRY_GEN\n500\t30\t2026-12-11 12:00:00\tTRY_GEN2\n600\t40\t2026-12-12 12:00:00\tTRY_GEN3\n';
    fireEvent.paste(gridPane, {
      clipboardData: { getData: () => tsvPayload },
    });

    expect(await screen.findByText(/追加 2 行/)).toBeTruthy();
    expect(screen.getByText(/已跳过 3 个生成列只读单元格/)).toBeTruthy();
    // 原本 2 行 + 新增 2 行 = 4 行，其中 row 1 被更新且新增 2 行共 3 行脏数据
    expect(screen.getByRole('button', { name: /提交更改 \(3\)/ })).toBeTruthy();

    // 验证提交的 insert 不包含生成列 full_label，且跳过自增主键 id
    fireEvent.click(screen.getByRole('button', { name: /提交更改 \(3\)/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.applyChanges', expect.anything()));
    const applyCall = call.mock.calls.find(([m]) => m === 'db.data.applyChanges')?.[1] as {
      changes: Array<{ op: string; values?: Record<string, unknown> }>;
    };
    const inserts = applyCall.changes.filter((c) => c.op === 'insert');
    expect(inserts).toHaveLength(2);
    expect(inserts[0].values?.amount).toBe('500');
    expect(inserts[0].values?.full_label).toBeUndefined();
    expect(inserts[0].values?.id).toBeUndefined();
  }, 15000);

  it('支持复制当前行（清空自增主键为 DEFAULT）与右键设为 DEFAULT', async () => {
    const { api, call } = createGridBridge();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sampleSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('GEN-1');
    const firstRowTd = document.querySelector('td[data-row-index="0"][data-col-index="1"]') as HTMLElement;
    fireEvent.click(firstRowTd);

    fireEvent.click(screen.getByRole('button', { name: '复制行' }));
    expect(await screen.findByText(/自增主键已自动清空为 DEFAULT/)).toBeTruthy();
    expect(screen.getByText('DEFAULT')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /提交更改 \(1\)/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.applyChanges', expect.anything()));
    const applyCall = call.mock.calls.find(([m]) => m === 'db.data.applyChanges')?.[1] as {
      changes: Array<{ op: string; values?: Record<string, unknown> }>;
    };
    expect(applyCall.changes[0].op).toBe('insert');
    expect(applyCall.changes[0].values?.id).toBeUndefined();
    expect(applyCall.changes[0].values?.status).toBe('draft');
    expect(applyCall.changes[0].values?.full_label).toBeUndefined();
  });
});

describe('Wave R1 数据网格：嵌套筛选组、生成列保护、ENUM/SET/DateTime 编辑器、外键跳转、Hex 与空间图形', () => {
  it('可视化嵌套筛选组构建器正确构造并发送 DbDataFilterGroup（含 IN 拆分与 IS NULL 无 value）', async () => {
    const { api, call } = createGridBridge();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sampleSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('GEN-1');

    // 打开筛选栏并切换到嵌套分组模式
    fireEvent.click(screen.getByRole('button', { name: /筛选/ }));
    fireEvent.click(screen.getByRole('button', { name: '嵌套分组' }));

    // 根分组切换为 OR
    fireEvent.change(screen.getByLabelText('分组逻辑 L1'), { target: { value: 'OR' } });

    // 第一个条件改为 status = paid
    const filterBar = screen.getByLabelText('多条件筛选栏');
    fireEvent.change(within(filterBar).getByLabelText('筛选列'), { target: { value: 'status' } });
    fireEvent.change(within(filterBar).getByLabelText('筛选值'), { target: { value: 'paid' } });

    // 添加子分组（默认 AND），在子分组内添加第二个条件：role_id IN (10, 20) 和 amount IS NULL
    fireEvent.click(within(filterBar).getByRole('button', { name: '添加子组' }));
    const subGroupEl = filterBar.querySelector('[data-depth="2"]') as HTMLElement;
    expect(subGroupEl).toBeTruthy();

    fireEvent.click(within(subGroupEl).getByRole('button', { name: '添加条件' }));
    const subColSelects = within(subGroupEl).getAllByLabelText('筛选列');
    const subOpSelects = within(subGroupEl).getAllByLabelText('筛选操作符');

    fireEvent.change(subColSelects[0], { target: { value: 'role_id' } });
    fireEvent.change(subOpSelects[0], { target: { value: 'in' } });
    const subValInputs = within(subGroupEl).getAllByLabelText('筛选值');
    fireEvent.change(subValInputs[0], { target: { value: '10, 20' } });

    fireEvent.change(subColSelects[1], { target: { value: 'amount' } });
    fireEvent.change(subOpSelects[1], { target: { value: 'is_null' } });

    fireEvent.click(within(filterBar).getByRole('button', { name: '应用筛选' }));

    await waitFor(() => {
      const browseCalls = call.mock.calls.filter(([m]) => m === 'db.data.browse');
      const lastParams = browseCalls[browseCalls.length - 1]?.[1] as Record<string, unknown>;
      expect(lastParams.filters).toBeUndefined();
      expect(lastParams.filterGroup).toEqual({
        logic: 'OR',
        conditions: [
          { column: 'status', operator: 'eq', value: 'paid' },
          {
            logic: 'AND',
            conditions: [
              { column: 'role_id', operator: 'in', values: ['10', '20'] },
              { column: 'amount', operator: 'is_null' },
            ],
          },
        ],
      });
    });

    // 验证最大嵌套深度 8 裁剪保护
    let deep: { logic: 'AND' | 'OR'; conditions: Array<Record<string, unknown>> } = {
      logic: 'AND',
      conditions: [{ column: 'id', operator: 'eq', value: 1 }],
    };
    for (let i = 0; i < DB_FILTER_GROUP_MAX_DEPTH + 2; i++) {
      deep = { logic: 'AND', conditions: [deep] };
    }
    expect(normalizeFilterGroupForRpc(deep as never)).toBeUndefined();
  });

  it('生成列只读保护、ENUM 下拉 / SET 复选 / DateTime 专用行内编辑器与外键一键跳转', async () => {
    const onNavigateToFkTarget = vi.fn();
    const { api, call } = createGridBridge();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sampleSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
        onNavigateToFkTarget={onNavigateToFkTarget}
      />,
    );

    await screen.findByText('GEN-1');

    // 1. 生成列 full_label 显示只读徽标，双击进入只读查看器而不出现行内输入框
    const genCell = screen.getByText('GEN-1');
    expect(genCell.closest('.db-cell-val')?.textContent).toContain('只读');
    fireEvent.doubleClick(genCell);
    expect(screen.queryByLabelText('编辑 full_label')).toBeNull();
    expect(await screen.findByText(/该列为数据库生成列（只读）/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭单元格查看器' }));

    // 2. ENUM 列 status 行内下拉编辑器
    fireEvent.doubleClick(screen.getByText('draft'));
    const enumSelect = await screen.findByLabelText('编辑 status');
    expect(enumSelect.tagName).toBe('SELECT');
    fireEvent.change(enumSelect, { target: { value: 'refunded' } });
    expect(await screen.findByText('refunded')).toBeTruthy();

    // 3. SET 列 flags 行内多选复选框组编辑器
    fireEvent.doubleClick(screen.getByText('read'));
    const setGroup = await screen.findByRole('group', { name: '编辑 flags' });
    fireEvent.click(within(setGroup).getByLabelText('admin'));
    fireEvent.click(within(setGroup).getByRole('button', { name: '确认 flags' }));
    expect(await screen.findByText('read,admin')).toBeTruthy();

    // 4. DATETIME 列 created_at 原生时间选择 + 快捷「当前时间」按钮
    fireEvent.doubleClick(screen.getByText('2026-12-01 09:00:00'));
    const dtInput = await screen.findByLabelText('编辑 created_at');
    expect(dtInput.getAttribute('type')).toBe('datetime-local');
    fireEvent.mouseDown(screen.getByRole('button', { name: '当前时间' }));
    expect(screen.queryByLabelText('编辑 created_at')).toBeNull();

    // 5. 外键单元格一键跳转（非空 role_id=10 显示跳转按钮并回调；NULL 行不触发）
    const fkJumpBtns = screen.getAllByRole('button', { name: '跳转到关联表 roles' });
    expect(fkJumpBtns).toHaveLength(1);
    fireEvent.click(fkJumpBtns[0]);
    expect(onNavigateToFkTarget).toHaveBeenCalledWith({
      table: 'roles',
      column: 'id',
      value: 10,
      schema: 'public',
    });

    // 提交以上编辑，验证 ENUM 与 SET 变更落库参数正确
    fireEvent.click(screen.getByRole('button', { name: /提交更改 \(1\)/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.applyChanges', expect.anything()));
    const applyArgs = call.mock.calls.find(([m]) => m === 'db.data.applyChanges')?.[1] as {
      changes: Array<{ op: string; values?: Record<string, unknown> }>;
    };
    expect(applyArgs.changes[0].values?.status).toBe('refunded');
    expect(applyArgs.changes[0].values?.flags).toBe('read,admin');
  }, 15000);

  it('CellViewerDrawer 可编辑 Hex 写入 hexUpdates 且与 values 隔离，并禁止 delete 带 hexUpdates', async () => {
    const { api, call } = createGridBridge();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sampleSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('GEN-1');

    // 打开 row 0 的 payload BLOB 单元格查看器
    fireEvent.doubleClick(screen.getByText(/BLOB \(4 B\)/));
    const drawer = await screen.findByLabelText('单元格查看器');

    // 切换到 Hex 标签并开启编辑模式
    fireEvent.click(within(drawer).getByRole('tab', { name: 'Hex' }));
    fireEvent.click(within(drawer).getByRole('button', { name: '编辑 Hex' }));

    const hexInput = within(drawer).getByLabelText('十六进制字节编辑');
    const asciiPreview = within(drawer).getByLabelText('Hex 实时 ASCII 预览');

    // 输入奇数长度 -> 校验报错且按钮禁用
    fireEvent.change(hexInput, { target: { value: '486' } });
    expect(within(drawer).getByText(/十六进制字符长度必须为偶数/)).toBeTruthy();
    expect(within(drawer).getByRole<HTMLButtonElement>('button', { name: '应用二进制修改' }).disabled).toBe(true);

    // 输入合法十六进制 48 65 6C 6C 6F -> 右侧实时 ASCII 联动显示 |Hello|
    fireEvent.change(hexInput, { target: { value: '48 65 6c 6c 6f' } });
    expect(asciiPreview.textContent).toContain('|Hello|');

    fireEvent.click(within(drawer).getByRole('button', { name: '应用二进制修改' }));
    expect(await screen.findByText(/待写入 Hex \(5 B\)/)).toBeTruthy();

    // 提交变更 -> 验证 hexUpdates 隔离写入，values 中不包含 payload
    fireEvent.click(screen.getByRole('button', { name: /提交更改 \(1\)/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.data.applyChanges', expect.anything()));
    const applyArgs = call.mock.calls.find(([m]) => m === 'db.data.applyChanges')?.[1] as {
      changes: Array<{ op: string; values?: Record<string, unknown>; hexUpdates?: Record<string, string> }>;
    };
    expect(applyArgs.changes[0]).toEqual(expect.objectContaining({
      op: 'update',
      hexUpdates: { payload: '48656C6C6F' },
    }));
    expect(applyArgs.changes[0].values?.payload).toBeUndefined();

    // 验证当该行同时被标记删除时，delete 变更严格不携带 hexUpdates
    fireEvent.doubleClick(screen.getByText(/BLOB \(4 B\)/));
    const drawer2 = await screen.findByLabelText('单元格查看器');
    fireEvent.click(within(drawer2).getByRole('tab', { name: 'Hex' }));
    fireEvent.click(within(drawer2).getByRole('button', { name: '编辑 Hex' }));
    fireEvent.change(within(drawer2).getByLabelText('十六进制字节编辑'), { target: { value: 'CAFE' } });
    fireEvent.click(within(drawer2).getByRole('button', { name: '应用二进制修改' }));
    fireEvent.click(screen.getByRole('button', { name: '删除行' }));
    // 删除行时触发预览 SQL 弹窗 -> 再确认执行
    fireEvent.click(screen.getByRole('button', { name: /提交更改 \(1\)/ }));
    await waitFor(() => {
      const previewCall = call.mock.calls
        .filter(([m]) => m === 'db.data.applyChanges')
        .at(-1)?.[1] as { changes: Array<{ op: string; hexUpdates?: Record<string, string> }> };
      expect(previewCall.changes[0].op).toBe('delete');
      expect(previewCall.changes[0].hexUpdates).toBeUndefined();
    });
  }, 15000);

  it('CellViewerDrawer 自动识别 WKT 与 GeoJSON 并渲染纯本地 SVG 空间图形预览', async () => {
    const { api } = createGridBridge();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sampleSession}
        database="shop"
        table="orders"
        onEnsureSession={async () => sampleSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('GEN-1');

    // 1. WKT POLYGON 单元格 -> 自动出现「空间图形」标签并渲染 <svg><path ...>
    const wktCell = screen.getByText('POLYGON ((0 0, 10 0, 10 10, 0 10, 0 0))');
    fireEvent.contextMenu(wktCell);
    fireEvent.click(screen.getByRole('menuitem', { name: '在单元格查看器中打开' }));

    const drawer = await screen.findByLabelText('单元格查看器');
    const geoTab = within(drawer).getByRole('tab', { name: /空间图形/ });
    fireEvent.click(geoTab);

    const geoPreview = within(drawer).getByLabelText('空间图形矢量预览');
    expect(geoPreview.textContent).toContain('WKT');
    expect(geoPreview.textContent).toContain('POLYGON');
    expect(geoPreview.querySelector('svg path')).not.toBeNull();
    expect(geoPreview.textContent).toContain('X 范围：[0, 10]');

    // 2. 点击第 2 行 GeoJSON FeatureCollection 单元格 -> 渲染 <circle> 与 <polyline>
    const geoJsonTd = document.querySelector('td[data-row-index="1"][data-col-index="8"]') as HTMLElement;
    fireEvent.click(geoJsonTd);

    await waitFor(() => {
      const updated = within(drawer).getByLabelText('空间图形矢量预览');
      expect(updated.textContent).toContain('GeoJSON');
      expect(updated.textContent).toContain('FeatureCollection');
      expect(updated.querySelector('svg circle')).not.toBeNull();
      expect(updated.querySelector('svg polyline')).not.toBeNull();
    });
  });

  it('纯函数单元测试：parseEnumOrSetOptions、parseTsvMatrix、validateHexInput、parseSpatialGeometry', () => {
    expect(parseEnumOrSetOptions("ENUM('a','b''c','d')")).toEqual({ kind: 'enum', options: ['a', "b'c", 'd'] });
    expect(parseEnumOrSetOptions("set('r','w','x')")).toEqual({ kind: 'set', options: ['r', 'w', 'x'] });
    expect(parseTsvMatrix('a\tb\r\n1\t2\r\n')).toEqual([['a', 'b'], ['1', '2']]);

    expect(validateHexInput('AABBCC').valid).toBe(true);
    expect(validateHexInput('ZZ').valid).toBe(false);
    expect(validateHexInput('A'.repeat(1024 * 1024 + 2)).valid).toBe(false);

    const wktCol = parseSpatialGeometry('SRID=4326;GEOMETRYCOLLECTION (POINT (1 2), LINESTRING (0 0, 5 5))');
    expect(wktCol?.sourceFormat).toBe('WKT');
    expect(wktCol?.srid).toBe(4326);
    expect(wktCol?.points).toHaveLength(1);
    expect(wktCol?.lines).toHaveLength(1);

    const mp = parseSpatialGeometry('MULTIPOLYGON (((0 0, 2 0, 2 2, 0 0)), ((3 3, 5 3, 5 5, 3 3)))');
    expect(mp?.polygons).toHaveLength(2);
    expect(parseSpatialGeometry('not spatial text')).toBeNull();
  });

  it('db.meta.inspectObject 不携带 sessionId，且跨库或已关闭会话会先调用 onEnsureSession 再浏览数据', async () => {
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
    const { api, call } = createGridBridge({
      'db.data.browse': () => ({
        ...defaultBrowseResult,
        database: 'db_b',
        table: 'invoices',
      }),
      'db.meta.inspectObject': () => ({
        ...defaultInspectResult,
        database: 'db_b',
        name: 'invoices',
      }),
    });

    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={sessDbA}
        database="db_b"
        table="invoices"
        onEnsureSession={onEnsureSession}
        onSessionChange={() => {}}
      />,
    );

    await screen.findByText('GEN-1');

    // 1. inspectObject 必须走连接级 MetaPool，绝不携带 sessionId
    const inspectCalls = call.mock.calls.filter(([m]) => m === 'db.meta.inspectObject');
    expect(inspectCalls.length).toBeGreaterThanOrEqual(1);
    for (const [, params] of inspectCalls) {
      expect(params).toEqual({
        connectionId: sampleConn.id,
        database: 'db_b',
        kind: 'table',
        name: 'invoices',
      });
      expect(params).not.toHaveProperty('sessionId');
    }

    // 2. session 绑定 db_a 而目标表在 db_b，必须先调用 onEnsureSession 并在 db_b 会话上执行 browse
    expect(onEnsureSession).toHaveBeenCalledTimes(1);
    const browseCalls = call.mock.calls.filter(([m]) => m === 'db.data.browse');
    expect(browseCalls).toHaveLength(1);
    expect(browseCalls[0][1]).toEqual(expect.objectContaining({
      sessionId: 'sess-db-b',
      database: 'db_b',
      table: 'invoices',
    }));

    cleanup();

    // 3. 已关闭会话即使库名一致也必须重新 ensureSession
    const closedSess: DbSessionSummary = {
      ...sessDbB,
      sessionId: 'sess-db-b-closed',
      state: 'closed',
    };
    const onEnsureReopen = vi.fn(async () => sessDbB);
    call.mockClear();
    render(
      <DbDataGrid
        api={api}
        connection={sampleConn}
        session={closedSess}
        database="db_b"
        table="invoices"
        onEnsureSession={onEnsureReopen}
        onSessionChange={() => {}}
      />,
    );
    await screen.findByText('GEN-1');
    expect(onEnsureReopen).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenCalledWith('db.data.browse', expect.objectContaining({
      sessionId: 'sess-db-b',
      database: 'db_b',
      table: 'invoices',
    }));
  });
});
