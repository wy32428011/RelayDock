import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbErNodeLayout,
  DbModel,
  DbModelConvertResult,
  DbModelDraft,
  DbModelSummary,
  DbModelValidateResult,
} from '@relaydock/protocol';
import {
  alignErNodes,
  autoLayoutErDiagram,
  buildErPrintPdfHtml,
  buildErSvgMarkup,
  DbModelerPane,
  ER_LOD_TABLE_THRESHOLD,
  ER_TABLE_COLOR_PRESETS,
  ER_TABLE_SHAPE_LABELS,
  renderErCanvasPngDataUrl,
  sanitizeModelDraft,
  type DbModelerPaneProps,
  type ErAlignMode,
} from './modeler';

const mysqlConn: DbConnection = {
  id: 'conn-r4-mysql',
  name: '核心业务库 MySQL',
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

const baseModel: DbModel = {
  id: 'model-r4-1',
  name: '电商领域模型',
  modelType: 'conceptual',
  targetEngine: 'mysql',
  description: '概念模型含 N:M 关系与三张实体',
  schema: {
    database: 'shop',
    tables: [
      {
        id: 'tbl-users',
        name: 'users',
        logicalName: '用户',
        color: '#3b82f6',
        shape: 'rounded',
        columns: [
          { id: 'c-u-id', name: 'id', logicalName: '用户ID', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
          { id: 'c-u-name', name: 'username', logicalName: '用户名', type: 'varchar(64)', canonicalType: 'string', nullable: false, unique: true },
        ],
        indexes: [{ name: 'idx_users_username', columns: ['username'], unique: true }],
      },
      {
        id: 'tbl-orders',
        name: 'orders',
        logicalName: '订单',
        shape: 'table',
        columns: [
          { id: 'c-o-id', name: 'id', logicalName: '订单ID', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
          { id: 'c-o-uid', name: 'user_id', logicalName: '用户ID', type: 'bigint', canonicalType: 'int', nullable: false },
          { id: 'c-o-amt', name: 'amount', logicalName: '金额', type: 'decimal(12,2)', canonicalType: 'decimal', nullable: false },
        ],
        indexes: [],
      },
      {
        id: 'tbl-tags',
        name: 'tags',
        logicalName: '标签',
        shape: 'stadium',
        columns: [
          { id: 'c-t-id', name: 'id', logicalName: '标签ID', type: 'bigint', canonicalType: 'int', nullable: false, primaryKey: true },
          { id: 'c-t-label', name: 'label', logicalName: '标签名', type: 'varchar(32)', canonicalType: 'string', nullable: false },
        ],
        indexes: [],
      },
    ],
    relations: [
      {
        id: 'rel-orders-users',
        name: 'fk_orders_users',
        sourceTable: 'orders',
        sourceColumns: ['user_id'],
        targetTable: 'users',
        targetColumns: ['id'],
        cardinality: 'N:1',
        identifying: false,
        onUpdate: 'CASCADE',
        onDelete: 'RESTRICT',
      },
      {
        id: 'rel-orders-tags',
        name: 'fk_orders_tags_m2m',
        sourceTable: 'orders',
        sourceColumns: ['id'],
        targetTable: 'tags',
        targetColumns: ['id'],
        cardinality: 'N:M',
        identifying: false,
      },
    ],
  },
  diagram: {
    notation: 'crows_foot',
    nodes: [
      { tableId: 'tbl-users', x: 60, y: 60, width: 248, height: 120 },
      { tableId: 'tbl-orders', x: 380, y: 140, width: 248, height: 140 },
      { tableId: 'tbl-tags', x: 760, y: 260, width: 248, height: 120 },
    ],
    notes: [
      {
        id: 'layer-core',
        text: '订单核心域',
        x: 20,
        y: 20,
        width: 680,
        height: 360,
        color: '#eff6ff',
        borderColor: '#3b82f6',
        collapsed: false,
        kind: 'layer',
      },
    ],
    showTypes: true,
    showComments: false,
    showCardinality: true,
  },
  versionRev: 3,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const baseSummary: DbModelSummary = {
  id: baseModel.id,
  name: baseModel.name,
  modelType: baseModel.modelType,
  targetEngine: baseModel.targetEngine,
  tableCount: baseModel.schema.tables.length,
  relationCount: baseModel.schema.relations.length,
  versionRev: baseModel.versionRev,
  createdAt: baseModel.createdAt,
  updatedAt: baseModel.updatedAt,
};

function createMockBridge(
  overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {},
) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.model.list':
        return { models: [baseSummary] };
      case 'db.model.get':
        return { model: structuredClone(baseModel) };
      case 'db.model.save': {
        const draft = (params.model ?? {}) as Partial<DbModel>;
        return {
          model: {
            ...structuredClone(baseModel),
            ...draft,
            id: draft.id || baseModel.id,
            versionRev: (typeof params.expectedVersionRev === 'number' ? params.expectedVersionRev : 0) + 1,
          },
        };
      }
      case 'db.model.validate':
        return {
          valid: true,
          errorCount: 0,
          warningCount: 0,
          infoCount: 0,
          issues: [],
        } satisfies DbModelValidateResult;
      case 'db.model.convert': {
        const draft = (params.model ?? {}) as DbModelDraft;
        const targetModelType = (params.targetModelType ?? 'physical') as DbModel['modelType'];
        const targetEngine = (params.targetEngine ?? 'postgresql') as DbModel['targetEngine'];
        return {
          model: {
            ...draft,
            name: String(params.newName || `${draft.name || baseModel.name}（物理）`),
            modelType: targetModelType,
            targetEngine,
          },
          createdJunctionTables: [],
          typeMappings: 2,
          warnings: [],
        } satisfies DbModelConvertResult;
      }
      default:
        return {};
    }
  });

  const api: Bridge = {
    call: call as unknown as Bridge['call'],
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };

  return { api, call };
}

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

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Wave R4 ER Modeler pure helpers & backward compatibility', () => {
  it('alignErNodes computes all 8 alignment/distribution modes accurately without mutating input or unselected nodes', () => {
    const initial: DbErNodeLayout[] = [
      { tableId: 'a', x: 100, y: 50, width: 200, height: 100 },
      { tableId: 'b', x: 350, y: 180, width: 100, height: 60 },
      { tableId: 'c', x: 700, y: 320, width: 200, height: 120 },
      { tableId: 'unselected', x: 999, y: 888, width: 180, height: 90 },
    ];
    const snapshot = structuredClone(initial);
    const sel = ['a', 'b', 'c'];

    const byId = (arr: DbErNodeLayout[]) => new Map(arr.map((n) => [n.tableId, n]));

    // 1. left: minX = 100
    const left = byId(alignErNodes(initial, sel, 'left'));
    expect([left.get('a')?.x, left.get('b')?.x, left.get('c')?.x]).toEqual([100, 100, 100]);
    expect([left.get('a')?.y, left.get('b')?.y, left.get('c')?.y]).toEqual([50, 180, 320]);
    expect(left.get('unselected')).toEqual(initial[3]);

    // 2. center_x: span [100, 900] -> center = 500
    const cx = byId(alignErNodes(initial, new Set(sel), 'center_x'));
    expect([cx.get('a')?.x, cx.get('b')?.x, cx.get('c')?.x]).toEqual([400, 450, 400]);

    // 3. right: maxRight = 900
    const right = byId(alignErNodes(initial, sel, 'right'));
    expect([right.get('a')?.x, right.get('b')?.x, right.get('c')?.x]).toEqual([700, 800, 700]);

    // 4. top: minY = 50
    const top = byId(alignErNodes(initial, sel, 'top'));
    expect([top.get('a')?.y, top.get('b')?.y, top.get('c')?.y]).toEqual([50, 50, 50]);
    expect([top.get('a')?.x, top.get('b')?.x, top.get('c')?.x]).toEqual([100, 350, 700]);

    // 5. center_y: span [50, 440] -> center = 245
    const cy = byId(alignErNodes(initial, sel, 'center_y'));
    expect([cy.get('a')?.y, cy.get('b')?.y, cy.get('c')?.y]).toEqual([195, 215, 185]);

    // 6. bottom: maxBottom = 440
    const bottom = byId(alignErNodes(initial, sel, 'bottom'));
    expect([bottom.get('a')?.y, bottom.get('b')?.y, bottom.get('c')?.y]).toEqual([340, 380, 320]);

    // 7. distribute_h: span = 900-100 = 800, sumWidths = 500, gap = 150 -> x: 100, 450, 700
    const distH = byId(alignErNodes(initial, sel, 'distribute_h'));
    expect([distH.get('a')?.x, distH.get('b')?.x, distH.get('c')?.x]).toEqual([100, 450, 700]);
    expect(distH.get('unselected')?.x).toBe(999);

    // 8. distribute_v: span = 440-50 = 390, sumHeights = 280, gap = 55 -> y: 50, 205, 320
    const distV = byId(alignErNodes(initial, sel, 'distribute_v'));
    expect([distV.get('a')?.y, distV.get('b')?.y, distV.get('c')?.y]).toEqual([50, 205, 320]);
    expect(distV.get('unselected')?.y).toBe(888);

    // Guard thresholds: <2 for align, <3 for distribute return unchanged clones
    const modesAlign: ErAlignMode[] = ['left', 'center_x', 'right', 'top', 'center_y', 'bottom'];
    for (const m of modesAlign) {
      expect(alignErNodes(initial, ['a'], m)).toEqual(initial);
    }
    expect(alignErNodes(initial, ['a', 'b'], 'distribute_h')).toEqual(initial);
    expect(alignErNodes(initial, ['a', 'b'], 'distribute_v')).toEqual(initial);

    // Original array was never mutated
    expect(initial).toEqual(snapshot);
  });

  it('sanitizeModelDraft preserves table.shape, table.color, and layer note metadata while dropping invalid values', () => {
    const modelWithExtras: DbModel = {
      ...structuredClone(baseModel),
      schema: {
        ...structuredClone(baseModel.schema),
        tables: [
          { ...structuredClone(baseModel.schema.tables[0]), shape: 'diamond', color: '#10b981' },
          {
            ...structuredClone(baseModel.schema.tables[1]),
            // @ts-expect-error testing runtime sanitization against invalid shape
            shape: 'invalid_shape',
          },
          { ...structuredClone(baseModel.schema.tables[2]), shape: 'entity' },
        ],
      },
      diagram: {
        ...structuredClone(baseModel.diagram),
        notes: [
          {
            id: 'layer-1',
            text: '支付域图层',
            x: 10,
            y: 20,
            width: 520,
            height: 300,
            color: '#ecfdf5',
            borderColor: '#10b981',
            collapsed: true,
            kind: 'layer',
          },
        ],
      },
    };

    const draft = sanitizeModelDraft(modelWithExtras);
    expect(draft.schema.tables[0].shape).toBe('diamond');
    expect(draft.schema.tables[0].color).toBe('#10b981');
    expect(draft.schema.tables[1].shape).toBeUndefined();
    expect(draft.schema.tables[2].shape).toBe('entity');

    expect(draft.diagram?.notes).toHaveLength(1);
    expect(draft.diagram?.notes?.[0]).toMatchObject({
      id: 'layer-1',
      text: '支付域图层',
      kind: 'layer',
      color: '#ecfdf5',
      borderColor: '#10b981',
      collapsed: true,
      width: 520,
      height: 300,
    });
  });

  it('buildErSvgMarkup renders Layer Boxes behind tables and supports all 5 entity shapes & safe color escaping', () => {
    const richModel: DbModel = {
      ...structuredClone(baseModel),
      modelType: 'physical',
      schema: {
        database: 'shop',
        tables: [
          { ...structuredClone(baseModel.schema.tables[0]), id: 't1', name: 't_table', shape: 'table', color: '#3b82f6' },
          { ...structuredClone(baseModel.schema.tables[0]), id: 't2', name: 't_entity', shape: 'entity', color: '#10b981' },
          { ...structuredClone(baseModel.schema.tables[0]), id: 't3', name: 't_rounded', shape: 'rounded', color: '#f59e0b' },
          { ...structuredClone(baseModel.schema.tables[0]), id: 't4', name: 't_diamond', shape: 'diamond', color: '#ef4444' },
          { ...structuredClone(baseModel.schema.tables[0]), id: 't5', name: 't_stadium', shape: 'stadium', color: 'url(https://evil.example)' },
        ],
        relations: [],
      },
      diagram: {
        notation: 'crows_foot',
        nodes: [
          { tableId: 't1', x: 40, y: 40, width: 248, height: 120 },
          { tableId: 't2', x: 320, y: 40, width: 248, height: 120 },
          { tableId: 't3', x: 600, y: 40, width: 248, height: 120 },
          { tableId: 't4', x: 40, y: 220, width: 248, height: 120 },
          { tableId: 't5', x: 320, y: 220, width: 248, height: 120 },
        ],
        notes: [
          {
            id: 'layer-active',
            text: '核心交易图层 <script>alert(1)</script>',
            x: 10,
            y: 10,
            width: 880,
            height: 380,
            color: '#eff6ff',
            borderColor: '#3b82f6',
            collapsed: false,
            kind: 'layer',
          },
          {
            id: 'layer-collapsed',
            text: '归档图层',
            x: 10,
            y: 410,
            width: 400,
            height: 200,
            color: '#fef2f2',
            borderColor: '#ef4444',
            collapsed: true,
            kind: 'layer',
          },
        ],
      },
    };

    const svg = buildErSvgMarkup(richModel, 'light');
    expect(svg).toContain('class="db-er-layer-box"');
    expect(svg).toContain('data-layer-id="layer-active"');
    expect(svg).toContain('data-layer-id="layer-collapsed"');
    expect(svg).toContain('归档图层（已折叠）');
    expect(svg).toContain('stroke-dasharray="8,4"');

    // Layer boxes appear BEFORE entity table groups in SVG painter's order
    const layerPos = svg.indexOf('data-layer-id="layer-active"');
    const tablePos = svg.indexOf('data-table-id="t1"');
    expect(layerPos).toBeGreaterThan(-1);
    expect(tablePos).toBeGreaterThan(layerPos);

    // All 5 shapes rendered with semantic classes & data-shape
    expect(svg).toContain('db-er-shape-table');
    expect(svg).toContain('db-er-shape-entity');
    expect(svg).toContain('db-er-shape-rounded');
    expect(svg).toContain('db-er-shape-diamond');
    expect(svg).toContain('db-er-shape-stadium');
    expect(svg).toContain('<polygon points=');

    // Security invariants: script escaped & unsafe color stripped (zero external URLs except xmlns)
    expect(svg).not.toContain('<script>');
    expect(svg).toContain('&lt;script&gt;');
    expect(svg.replace(/xmlns="http:\/\/www\.w3\.org\/2000\/svg"/g, '')).not.toMatch(/https?:\/\//i);

    // Legacy exports remain intact and callable
    expect(ER_LOD_TABLE_THRESHOLD).toBe(150);
    expect(Object.keys(ER_TABLE_SHAPE_LABELS)).toHaveLength(5);
    expect(ER_TABLE_COLOR_PRESETS.length).toBeGreaterThanOrEqual(7);
    expect(autoLayoutErDiagram(richModel.schema.tables, [], [])).toHaveLength(5);
    expect(renderErCanvasPngDataUrl(richModel, 'light')).toMatch(/^data:image\/png;base64,/);
    expect(buildErPrintPdfHtml(richModel, svg)).toContain('db-er-layer-box');
    const _propsCheck: DbModelerPaneProps['connections'] = [mysqlConn];
    expect(_propsCheck).toHaveLength(1);
  });
});

describe('Wave R4 ER Modeler UI (DbModelerPane)', () => {
  it('converts C -> L -> P via db.model.convert, splits N:M into junction tables, and supports saveAsNew', async () => {
    const convertedModelDraft: DbModelDraft = {
      name: '电商领域模型（物理）',
      modelType: 'physical',
      targetEngine: 'postgresql',
      schema: {
        database: 'shop',
        tables: [
          ...structuredClone(baseModel.schema.tables),
          {
            id: 'tbl-orders-tags',
            name: 'orders_tags',
            logicalName: '订单标签关联',
            shape: 'table',
            columns: [
              { id: 'c-ot-1', name: 'order_id', type: 'BIGINT', canonicalType: 'int', nullable: false, primaryKey: true },
              { id: 'c-ot-2', name: 'tag_id', type: 'BIGINT', canonicalType: 'int', nullable: false, primaryKey: true },
            ],
            indexes: [],
          },
        ],
        relations: [baseModel.schema.relations[0]],
      },
      diagram: {
        notation: 'crows_foot',
        nodes: [
          ...structuredClone(baseModel.diagram.nodes),
          { tableId: 'tbl-orders-tags', x: 560, y: 320, width: 248, height: 120 },
        ],
        notes: structuredClone(baseModel.diagram.notes),
      },
    };

    const savedConvertedModel: DbModel = {
      ...structuredClone(baseModel),
      id: 'model-r4-pg-new',
      name: '电商物理模型 PG 版',
      modelType: 'physical',
      targetEngine: 'postgresql',
      schema: convertedModelDraft.schema,
      diagram: convertedModelDraft.diagram!,
      versionRev: 1,
    };

    let convertCount = 0;
    const { api, call } = createMockBridge({
      'db.model.convert': (params) => {
        convertCount += 1;
        if (params.saveAsNew) {
          return {
            model: convertedModelDraft,
            savedModel: savedConvertedModel,
            createdJunctionTables: ['orders_tags'],
            typeMappings: 5,
            warnings: [],
          } satisfies DbModelConvertResult;
        }
        return {
          model: convertedModelDraft,
          createdJunctionTables: ['orders_tags'],
          typeMappings: 4,
          warnings: ['decimal(12,2) 已映射为 PostgreSQL NUMERIC(12,2)'],
        } satisfies DbModelConvertResult;
      },
    });

    render(<DbModelerPane api={api} connections={[mysqlConn]} />);

    await waitFor(() => {
      expect(screen.getByDisplayValue('电商领域模型')).toBeTruthy();
    });

    // Open C -> L -> P conversion modal
    fireEvent.click(screen.getByRole('button', { name: /层级转换 \(C→L→P\)/ }));
    const targetLevelSelect = await screen.findByLabelText('转换目标层级');
    const targetEngineSelect = screen.getByLabelText('转换目标引擎');
    const splitCheckbox = screen.getByLabelText(/自动拆分 N:M 多对多关系/) as HTMLInputElement;
    expect(splitCheckbox.checked).toBe(true);

    fireEvent.change(targetLevelSelect, { target: { value: 'physical' } });
    fireEvent.change(targetEngineSelect, { target: { value: 'postgresql' } });
    fireEvent.click(screen.getByRole('button', { name: /开始转换/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        'db.model.convert',
        expect.objectContaining({
          modelId: 'model-r4-1',
          targetModelType: 'physical',
          targetEngine: 'postgresql',
          splitManyToMany: true,
          saveAsNew: false,
        }),
      );
      expect(screen.getByText('类型映射 4 处')).toBeTruthy();
      expect(screen.getByText('生成中间表 1 张')).toBeTruthy();
      expect(screen.getAllByText('orders_tags').length).toBeGreaterThanOrEqual(1);
      expect(screen.getByText(/NUMERIC\(12,2\)/)).toBeTruthy();
    });

    // Converted model is immediately loaded onto the canvas / entity list (4 tables now)
    expect(screen.getByText('实体 (4)')).toBeTruthy();
    expect(convertCount).toBe(1);

    // Now test saveAsNew + newName
    const saveAsNewCheckbox = screen.getByLabelText(/另存为新模型/) as HTMLInputElement;
    fireEvent.click(saveAsNewCheckbox);
    const newNameInput = screen.getByLabelText('另存新模型名称');
    fireEvent.change(newNameInput, { target: { value: '电商物理模型 PG 版' } });
    fireEvent.click(screen.getByRole('button', { name: /开始转换/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        'db.model.convert',
        expect.objectContaining({
          saveAsNew: true,
          newName: '电商物理模型 PG 版',
        }),
      );
      expect(screen.getByDisplayValue('电商物理模型 PG 版')).toBeTruthy();
    });
  }, 15_000);

  it('validates model via db.model.validate, renders .db-er-validator-panel, filters issues, and focuses entity/relation on click', async () => {
    const validationPayload: DbModelValidateResult = {
      valid: false,
      errorCount: 1,
      warningCount: 1,
      infoCount: 1,
      issues: [
        {
          id: 'iss-err-1',
          severity: 'error',
          code: 'MODEL_MISSING_PK',
          tableName: 'orders',
          message: '实体表 orders 缺少主键约束',
          suggestion: '为 orders.id 勾选主键 (PK)',
        },
        {
          id: 'iss-warn-1',
          severity: 'warning',
          code: 'MODEL_M2M_UNSPLIT',
          relationId: 'rel-orders-tags',
          message: '物理模型中存在未拆分的 N:M 多对多关系',
          suggestion: '使用层级转换自动拆分为中间关联表',
        },
        {
          id: 'iss-info-1',
          severity: 'info',
          code: 'MODEL_COMMENT_MISSING',
          tableName: 'tags',
          message: '实体表 tags 缺少表备注',
        },
      ],
    };

    const { api, call } = createMockBridge({
      'db.model.validate': () => validationPayload,
    });

    const { container } = render(<DbModelerPane api={api} connections={[mysqlConn]} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue('电商领域模型')).toBeTruthy();
    });

    fireEvent.click(screen.getByRole('button', { name: /模型校验/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        'db.model.validate',
        expect.objectContaining({
          modelId: 'model-r4-1',
          targetEngine: 'mysql',
          model: expect.objectContaining({ name: '电商领域模型' }),
        }),
      );
      expect(container.querySelector('.db-er-validator-panel')).toBeTruthy();
    });

    const panel = container.querySelector('.db-er-validator-panel') as HTMLElement;
    expect(within(panel).getByText('错误 1')).toBeTruthy();
    expect(within(panel).getByText('警告 1')).toBeTruthy();
    expect(within(panel).getByText('提示 1')).toBeTruthy();
    expect(within(panel).getByText('MODEL_MISSING_PK')).toBeTruthy();
    expect(within(panel).getByText('MODEL_M2M_UNSPLIT')).toBeTruthy();
    expect(within(panel).getByText(/建议：为 orders\.id 勾选主键/)).toBeTruthy();

    // Filter to warnings only
    fireEvent.click(within(panel).getByRole('button', { name: '警告' }));
    expect(within(panel).queryByText('MODEL_MISSING_PK')).toBeNull();
    expect(within(panel).getByText('MODEL_M2M_UNSPLIT')).toBeTruthy();

    // Click relation-level issue -> selects relation & opens Relation Property Inspector
    fireEvent.click(within(panel).getByText('MODEL_M2M_UNSPLIT'));
    await waitFor(() => {
      expect(screen.getByText('关系属性')).toBeTruthy();
      expect(screen.getByDisplayValue('fk_orders_tags_m2m')).toBeTruthy();
    });

    // Switch back to all and click table-level issue -> selects orders table in inspector
    fireEvent.click(within(panel).getByRole('button', { name: '全部' }));
    fireEvent.click(within(panel).getByText('MODEL_MISSING_PK'));
    await waitFor(() => {
      expect(screen.getByText('表属性 · orders')).toBeTruthy();
    });
  }, 15_000);

  it('creates & edits Layer Box, changes entity shape & color, renders column-level handles, and aligns/distributes multi-selected entities', async () => {
    const physicalModel: DbModel = {
      ...structuredClone(baseModel),
      modelType: 'physical',
      diagram: {
        ...structuredClone(baseModel.diagram),
        notes: [],
      },
    };
    const { api, call } = createMockBridge({
      'db.model.get': () => ({ model: structuredClone(physicalModel) }),
    });

    const { container } = render(<DbModelerPane api={api} connections={[mysqlConn]} />);
    await waitFor(() => {
      expect(screen.getByDisplayValue('电商领域模型')).toBeTruthy();
    });

    // 1. Verify column-level left/right handles on ErTableNodeCard
    await waitFor(() => {
      expect(container.querySelector('[data-handleid="col-r-user_id"]')).toBeTruthy();
      expect(container.querySelector('[data-handleid="col-l-id"]')).toBeTruthy();
      expect(container.querySelector('[data-handleid="col-r-username"]')).toBeTruthy();
    });

    // 2. Create a new Layer Box and verify canvas .db-er-layer-box + inspector editing
    fireEvent.click(screen.getByRole('button', { name: /新建图层框/ }));
    await waitFor(() => {
      expect(container.querySelector('.db-er-layer-box')).toBeTruthy();
      expect(screen.getByText('图层框属性')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('图层标题'), { target: { value: '核心结算域' } });
    fireEvent.change(screen.getByLabelText('图层宽度'), { target: { value: '620' } });
    fireEvent.change(screen.getByLabelText('图层高度'), { target: { value: '340' } });
    fireEvent.click(screen.getByRole('checkbox', { name: '折叠图层框' }));
    expect(container.querySelector('.db-er-layer-box.is-collapsed')).toBeTruthy();

    // Uncollapse via canvas header toggle button and double-click layer header to inline-edit title
    fireEvent.click(screen.getByLabelText('展开图层框'));
    expect(container.querySelector('.db-er-layer-box.is-collapsed')).toBeNull();
    const layerHead = container.querySelector('.db-er-layer-head') as HTMLElement;
    fireEvent.doubleClick(layerHead);
    const inlineTitleInput = await screen.findByLabelText('编辑图层标题');
    fireEvent.change(inlineTitleInput, { target: { value: '订单履约图层' } });
    fireEvent.keyDown(inlineTitleInput, { key: 'Enter' });
    expect(within(container.querySelector('.db-er-layer-box') as HTMLElement).getByText('订单履约图层')).toBeTruthy();

    // 3. Select entity "orders", change shape to diamond & choose preset + custom color
    const entityList = screen.getByLabelText('模型与实体列表');
    fireEvent.click(within(entityList).getByRole('button', { name: /^orders/ }));
    await waitFor(() => {
      expect(screen.getByText('表属性 · orders')).toBeTruthy();
    });
    fireEvent.change(screen.getByLabelText('模型名称'), { target: { value: '电商领域模型 R4' } });
    expect((screen.getByLabelText('模型名称') as HTMLInputElement).value).toBe('电商领域模型 R4');
    fireEvent.change(screen.getByLabelText('实体形状'), { target: { value: 'diamond' } });
    fireEvent.click(screen.getByRole('button', { name: '实体配色 翡翠绿' }));
    expect((screen.getByLabelText('实体自定义配色') as HTMLInputElement).value).toBe('#10b981');
    fireEvent.change(screen.getByLabelText('实体自定义配色'), { target: { value: '#8b5cf6' } });
    expect((screen.getByLabelText('实体自定义配色') as HTMLInputElement).value).toBe('#8b5cf6');
    fireEvent.click(screen.getByRole('button', { name: '实体配色 翡翠绿' }));

    await waitFor(() => {
      const ordersCard = container.querySelector('[data-table-id="tbl-orders"]');
      expect(ordersCard?.classList.contains('db-er-shape-diamond')).toBe(true);
      expect(ordersCard?.getAttribute('data-shape')).toBe('diamond');
    });

    // 4. Multi-select alignment & distribution toolbar (.db-er-align-bar)
    const alignBar = container.querySelector('.db-er-align-bar') as HTMLElement;
    expect(alignBar).toBeTruthy();
    const leftAlignBtn = within(alignBar).getByRole('button', { name: '左对齐' }) as HTMLButtonElement;
    const distHBtn = within(alignBar).getByRole('button', { name: '水平等距分布' }) as HTMLButtonElement;

    // Only 1 entity selected -> align & distribute disabled
    expect(leftAlignBtn.disabled).toBe(true);
    expect(distHBtn.disabled).toBe(true);

    // Check second entity -> align enabled, distribute still disabled (<3)
    fireEvent.click(screen.getByLabelText('多选实体 users'));
    expect(leftAlignBtn.disabled).toBe(false);
    expect(distHBtn.disabled).toBe(true);

    // Check third entity -> both align & distribute enabled
    fireEvent.click(screen.getByLabelText('多选实体 tags'));
    expect(distHBtn.disabled).toBe(false);

    // Run left align & horizontal distribution, then Save and verify payload
    fireEvent.click(leftAlignBtn);
    expect(screen.getByText(/已执行「左对齐」（3 个实体）/)).toBeTruthy();
    fireEvent.click(distHBtn);
    expect(screen.getByText(/已执行「水平等距分布」（3 个实体）/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /保存/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        'db.model.save',
        expect.objectContaining({
          model: expect.objectContaining({
            schema: expect.objectContaining({
              tables: expect.arrayContaining([
                expect.objectContaining({ id: 'tbl-orders', shape: 'diamond', color: '#10b981' }),
              ]),
            }),
            diagram: expect.objectContaining({
              notes: expect.arrayContaining([
                expect.objectContaining({ kind: 'layer', text: '订单履约图层', width: 620, height: 340 }),
              ]),
            }),
          }),
        }),
      );
    });
  }, 15_000);
});
