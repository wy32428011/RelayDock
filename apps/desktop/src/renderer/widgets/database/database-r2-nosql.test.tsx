import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbMongoDiffResult,
  DbRedisKeySyncResult,
  DbRedisKeyValue,
  DbRedisMemoryAnalyzeResult,
  DbSessionSummary,
} from '@relaydock/protocol';
import { DatabaseWorkspace } from './index';
import { DbMongoPane } from './mongo-pane';
import { DbRedisPane } from './redis-pane';
import { useDbStore } from './store';
import { DB_MAINTAIN_ACTION_LABELS, DB_OBJECT_KIND_LABELS, makeNodeKey } from './utils';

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

const mongoSourceConn: DbConnection = {
  id: 'conn-mongo-src',
  name: '源集群 MongoDB',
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
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const mongoTargetConn: DbConnection = {
  ...mongoSourceConn,
  id: 'conn-mongo-dst',
  name: '目标集群 MongoDB',
  port: 27018,
  databaseName: 'analytics_staging',
  sortOrder: 1,
};

const mongoSession: DbSessionSummary = {
  sessionId: 'sess-mongo-r2',
  connectionId: mongoSourceConn.id,
  connectionName: mongoSourceConn.name,
  engine: 'mongodb',
  databaseName: 'analytics',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '7.0.14',
  capabilities: { ...baseCaps, nosqlDocument: true },
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const redisSourceConn: DbConnection = {
  id: 'conn-redis-src',
  name: '主缓存 Redis',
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
  sortOrder: 2,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const redisTargetConn: DbConnection = {
  ...redisSourceConn,
  id: 'conn-redis-dst',
  name: '灾备缓存 Redis',
  port: 6380,
  options: { redis: { db: 2, keySeparator: ':' } },
  sortOrder: 3,
};

const redisSession: DbSessionSummary = {
  sessionId: 'sess-redis-r2',
  connectionId: redisSourceConn.id,
  connectionName: redisSourceConn.name,
  engine: 'redis',
  databaseName: '0',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '7.4.1',
  capabilities: { ...baseCaps, nosqlKeyValue: true },
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const oracleConn: DbConnection = {
  id: 'conn-oracle-r2',
  name: '财务核心 Oracle',
  engine: 'oracle',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '10.10.0.50',
  port: 1521,
  databaseName: 'ORCLPDB1',
  username: 'FINANCE',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  options: { oracle: { serviceName: 'ORCLPDB1', schema: 'FINANCE' } },
  sortOrder: 4,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const oracleSession: DbSessionSummary = {
  sessionId: 'sess-oracle-r2',
  connectionId: oracleConn.id,
  connectionName: oracleConn.name,
  engine: 'oracle',
  databaseName: 'ORCLPDB1',
  schemaName: 'FINANCE',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '19c',
  capabilities: baseCaps,
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

const mysqlConn: DbConnection = {
  id: 'conn-mysql-r2',
  name: '业务库 MySQL',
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
  sortOrder: 5,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const mysqlSession: DbSessionSummary = {
  sessionId: 'sess-mysql-r2',
  connectionId: mysqlConn.id,
  connectionName: mysqlConn.name,
  engine: 'mysql',
  databaseName: 'shop',
  state: 'connected',
  readOnly: false,
  inTransaction: false,
  serverVersion: '8.0.40',
  capabilities: baseCaps,
  createdAt: '2026-12-16T00:00:00Z',
  lastActivityAt: '2026-12-16T00:00:00Z',
};

function createMockBridge(overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {}) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.group.list': return [];
      case 'db.connection.list': return [oracleConn, mysqlConn, mongoSourceConn, mongoTargetConn, redisSourceConn, redisTargetConn];
      case 'db.session.list': return [oracleSession, mysqlSession, mongoSession, redisSession];
      case 'db.session.open': return oracleSession;
      case 'db.favorites.list':
      case 'db.query.saved.list':
      case 'db.query.snippet.list':
      case 'db.query.history.list':
      case 'db.job.list':
        return [];
      case 'db.profile.list': return { profiles: [] };
      case 'db.model.list': return { models: [] };
      case 'db.bi.dashboard.list': return { dashboards: [] };
      case 'db.automation.batch.list': return { batches: [] };
      case 'db.meta.listObjects':
        if (params.kind === 'collection') return { items: [{ kind: 'collection', name: 'events', database: 'analytics' }] };
        return { items: [] };
      case 'db.mongo.find':
        return { documents: [{ _id: 'e1', level: 'info' }], totalEstimate: 1, hasMore: false, elapsedMs: 3 };
      case 'db.redis.info':
        return { dbCount: 16, databases: [{ db: 0, keys: 4, expires: 1 }], sections: [{ name: 'Server', entries: { redis_version: '7.4.1' } }] };
      case 'db.redis.scanKeys':
        return { db: 0, cursor: '0', hasMore: false, dbSize: 4, keys: [] };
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
});

beforeEach(() => {
  window.localStorage.clear();
  useDbStore.getState().reset();
});

afterEach(() => {
  cleanup();
});

describe('Wave R2 NoSQL 深度运维与工作台外壳联动测试', () => {
  it('utils.ts 补齐 Wave R2 对象类型与维护动作中文标签', () => {
    expect(DB_OBJECT_KIND_LABELS.package).toBe('程序包');
    expect(DB_OBJECT_KIND_LABELS.synonym).toBe('同义词');
    expect(DB_OBJECT_KIND_LABELS.tablespace).toBe('表空间');

    expect(DB_MAINTAIN_ACTION_LABELS.refresh_mview).toBe('刷新物化视图');
    expect(DB_MAINTAIN_ACTION_LABELS.refresh_mview_concurrent).toBe('并发刷新物化视图');
    expect(DB_MAINTAIN_ACTION_LABELS.enable_trigger).toBe('启用触发器');
    expect(DB_MAINTAIN_ACTION_LABELS.disable_trigger).toBe('禁用触发器');
    expect(DB_MAINTAIN_ACTION_LABELS.enable_event).toBe('启用事件');
    expect(DB_MAINTAIN_ACTION_LABELS.disable_event).toBe('禁用事件');
  });

  it('MongoDB 支持新建 Capped / TimeSeries / View 集合（含 JSON Schema 校验）', async () => {
    const onCreated = vi.fn();
    const { api, call } = createMockBridge({
      'db.mongo.createCollection': (params) => ({
        ok: true,
        name: String(params.name),
        kind: params.kind,
        elapsedMs: 8,
      }),
    });

    render(
      <DbMongoPane
        api={api}
        connection={mongoSourceConn}
        connections={[mongoSourceConn, mongoTargetConn]}
        session={mongoSession}
        database="analytics"
        collection="events"
        onCollectionCreated={onCreated}
        onEnsureSession={async () => mongoSession}
      />,
    );

    // 1. Capped collection with JSON Schema validator
    fireEvent.click(screen.getByRole('button', { name: '新建集合' }));
    fireEvent.change(screen.getByLabelText('新建集合名称'), { target: { value: 'ring_logs' } });
    fireEvent.change(screen.getByLabelText('新建集合类型'), { target: { value: 'capped' } });
    fireEvent.change(screen.getByLabelText('固定集合大小字节'), { target: { value: '5242880' } });
    fireEvent.change(screen.getByLabelText('固定集合最大文档数'), { target: { value: '10000' } });
    fireEvent.click(screen.getByLabelText('同时配置 JSON Schema 文档校验规则'));
    fireEvent.change(screen.getByLabelText('新建集合校验级别'), { target: { value: 'strict' } });
    fireEvent.change(screen.getByLabelText('新建集合校验规则 JSON'), { target: { value: '{"$jsonSchema":{"bsonType":"object","required":["msg"]}}' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建集合' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.createCollection', expect.objectContaining({
      sessionId: mongoSession.sessionId,
      database: 'analytics',
      name: 'ring_logs',
      kind: 'capped',
      cappedSizeBytes: 5242880,
      cappedMaxDocs: 10000,
      validationLevel: 'strict',
      validationAction: 'error',
      validatorJson: '{"$jsonSchema":{"bsonType":"object","required":["msg"]}}',
    })));
    expect(onCreated).toHaveBeenCalledWith('ring_logs', 'capped');

    // 2. TimeSeries collection
    fireEvent.click(screen.getByRole('button', { name: '新建集合' }));
    fireEvent.change(screen.getByLabelText('新建集合名称'), { target: { value: 'cpu_metrics' } });
    fireEvent.change(screen.getByLabelText('新建集合类型'), { target: { value: 'timeseries' } });
    fireEvent.change(screen.getByLabelText('时间序列 timeField'), { target: { value: 'ts' } });
    fireEvent.change(screen.getByLabelText('时间序列 metaField'), { target: { value: 'host' } });
    fireEvent.change(screen.getByLabelText('时间序列粒度'), { target: { value: 'minutes' } });
    fireEvent.change(screen.getByLabelText('时间序列过期秒数'), { target: { value: '86400' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建集合' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.createCollection', expect.objectContaining({
      name: 'cpu_metrics',
      kind: 'timeseries',
      timeField: 'ts',
      metaField: 'host',
      granularity: 'minutes',
      expireAfterSeconds: 86400,
    })));

    // 3. View collection
    fireEvent.click(screen.getByRole('button', { name: '新建集合' }));
    fireEvent.change(screen.getByLabelText('新建集合名称'), { target: { value: 'v_active_events' } });
    fireEvent.change(screen.getByLabelText('新建集合类型'), { target: { value: 'view' } });
    fireEvent.change(screen.getByLabelText('视图源集合 viewOn'), { target: { value: 'events' } });
    fireEvent.change(screen.getByLabelText('视图聚合管道 JSON'), { target: { value: '[{"$match":{"active":true}}]' } });
    fireEvent.click(screen.getByRole('button', { name: '确认创建集合' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.createCollection', expect.objectContaining({
      name: 'v_active_events',
      kind: 'view',
      viewOn: 'events',
      pipelineJson: '[{"$match":{"active":true}}]',
    })));
  }, 15_000);

  it('MongoDB 支持集合对比差异（索引/校验/文档 changedFields）与带清空二次确认的集合迁移', async () => {
    const diffFixture: DbMongoDiffResult = {
      indexOnlyInSource: [{ name: 'idx_created_at', keysJson: '{"createdAt":-1}', unique: false }],
      indexOnlyInTarget: [{ name: 'idx_legacy', keysJson: '{"legacy":1}', unique: true }],
      validationDiff: {
        different: true,
        source: { validatorJson: '{"$jsonSchema":{"required":["name"]}}', validationLevel: 'strict', validationAction: 'error' },
        target: { validatorJson: '{}', validationLevel: 'off', validationAction: 'warn' },
      },
      docStats: { inserted: 1, updated: 1, deleted: 1, identical: 10, scannedSource: 12, scannedTarget: 12 },
      docItems: [
        { id: 'doc-1', status: 'insert', sourceJson: '{"_id":"doc-1","name":"new"}' },
        {
          id: 'doc-2',
          status: 'update',
          changedFields: ['price', 'stock'],
          sourceJson: '{"_id":"doc-2","price":99,"stock":5}',
          targetJson: '{"_id":"doc-2","price":80,"stock":12}',
        },
        { id: 'doc-3', status: 'delete', targetJson: '{"_id":"doc-3","name":"obsolete"}' },
      ],
      elapsedMs: 18,
    };

    const { api, call } = createMockBridge({
      'db.mongo.diff': () => diffFixture,
      'db.mongo.transfer': () => ({ copiedDocs: 12, copiedIndexes: 2, validationCopied: true, elapsedMs: 31 }),
    });

    render(
      <DbMongoPane
        api={api}
        connection={mongoSourceConn}
        connections={[mongoSourceConn, mongoTargetConn]}
        session={mongoSession}
        database="analytics"
        collection="events"
        onEnsureSession={async () => mongoSession}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: '对比与迁移' }));
    expect(screen.getByLabelText<HTMLSelectElement>('目标 MongoDB 连接').value).toBe(mongoTargetConn.id);
    fireEvent.change(screen.getByLabelText('目标数据库'), { target: { value: 'analytics_staging' } });
    fireEvent.change(screen.getByLabelText('目标集合'), { target: { value: 'events_copy' } });
    fireEvent.click(screen.getByRole('button', { name: '对比差异' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.diff', expect.objectContaining({
      sourceConnectionId: mongoSourceConn.id,
      sourceDatabase: 'analytics',
      sourceCollection: 'events',
      targetConnectionId: mongoTargetConn.id,
      targetDatabase: 'analytics_staging',
      targetCollection: 'events_copy',
    })));

    expect(await screen.findByText('idx_created_at')).toBeTruthy();
    expect(screen.getByText('idx_legacy')).toBeTruthy();
    expect(screen.getByText('校验规则存在变更')).toBeTruthy();
    expect(screen.getByText('price')).toBeTruthy();
    expect(screen.getByText('stock')).toBeTruthy();

    // Transfer with dropTarget triggers double confirmation modal
    fireEvent.change(screen.getByLabelText('迁移筛选条件 JSON'), { target: { value: '{"active":true}' } });
    fireEvent.click(screen.getByLabelText('迁移前清空目标集合 (dropTarget)'));
    fireEvent.click(screen.getByRole('button', { name: '执行迁移' }));

    expect(await screen.findByRole('heading', { name: '高危集合迁移二次确认' })).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith('db.mongo.transfer', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: '确认执行迁移' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.transfer', expect.objectContaining({
      sourceConnectionId: mongoSourceConn.id,
      targetConnectionId: mongoTargetConn.id,
      targetDatabase: 'analytics_staging',
      targetCollection: 'events_copy',
      mode: 'upsert',
      copyIndexes: true,
      copyValidation: true,
      dropTarget: true,
      filterJson: '{"active":true}',
      confirmed: true,
    })));
  });

  it('MongoDB 支持 EJSON 快照备份与带危险覆盖确认的 EJSON 还原', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': (params) => {
        if (params.purpose === 'dbBackupSave') return { token: 'tok-ejson-out', name: 'analytics.ejson.gz' };
        if (params.purpose === 'dbRestoreFile') return { token: 'tok-ejson-in', name: 'snapshot.ejson.gz' };
        return null;
      },
      'db.mongo.backup': () => ({ collections: 3, documents: 450, bytesWritten: 65536, elapsedMs: 25 }),
      'db.mongo.restore': () => ({ collections: 3, documents: 450, indexes: 5, elapsedMs: 42 }),
    });

    render(
      <DbMongoPane
        api={api}
        connection={mongoSourceConn}
        session={mongoSession}
        database="analytics"
        collection="events"
        onEnsureSession={async () => mongoSession}
      />,
    );

    // 1. EJSON Backup
    fireEvent.click(screen.getByRole('button', { name: 'EJSON 备份' }));
    fireEvent.click(screen.getByRole('button', { name: '选择路径并备份' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', {
      purpose: 'dbBackupSave',
      defaultName: 'analytics.ejson.gz',
    }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.backup', expect.objectContaining({
      sessionId: mongoSession.sessionId,
      database: 'analytics',
      outputToken: 'tok-ejson-out',
      includeIndexes: true,
      includeValidation: true,
      compress: true,
    })));

    // 2. EJSON Restore with dropExisting confirmation
    fireEvent.click(screen.getByRole('button', { name: 'EJSON 还原' }));
    fireEvent.click(screen.getByRole('button', { name: '选择 EJSON 快照文件' }));
    expect(await screen.findByText('snapshot.ejson.gz')).toBeTruthy();

    fireEvent.click(screen.getByLabelText('还原前清空/覆盖已有同名集合 (dropExisting)'));
    const restoreBtn = screen.getByRole<HTMLButtonElement>('button', { name: '开始 EJSON 还原' });
    expect(restoreBtn.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText('确认覆盖已有同名集合'));
    expect(restoreBtn.disabled).toBe(false);
    fireEvent.click(restoreBtn);

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.mongo.restore', expect.objectContaining({
      sessionId: mongoSession.sessionId,
      database: 'analytics',
      fileToken: 'tok-ejson-in',
      dropExisting: true,
      restoreIndexes: true,
      restoreValidation: true,
      confirmed: true,
    })));
  });

  it('Redis 支持 Bitmap / HyperLogLog / Geo / RedisJSON 完整读写与新建高级 Key', async () => {
    const keyFixtures: Record<string, DbRedisKeyValue> = {
      'sign:202612': {
        key: 'sign:202612',
        db: 0,
        type: 'bitmap',
        ttlSeconds: -1,
        bitCount: 2,
        bitLength: 32,
        bitSamples: [{ offset: 3, bit: 1 }, { offset: 15, bit: 1 }],
      },
      'uv:home': {
        key: 'uv:home',
        db: 0,
        type: 'hll',
        ttlSeconds: 3600,
        hllCount: 12840,
      },
      'stores:cn': {
        key: 'stores:cn',
        db: 0,
        type: 'geo',
        ttlSeconds: -1,
        geoMembers: [{ member: 'Beijing', longitude: 116.4074, latitude: 39.9042, geohash: 'wx4g0b7xrt0' }],
      },
      'profile:42': {
        key: 'profile:42',
        db: 0,
        type: 'json',
        ttlSeconds: -1,
        jsonValue: '{"name":"Alice","tier":"pro"}',
      },
    };

    const { api, call } = createMockBridge({
      'db.redis.scanKeys': () => ({
        db: 0,
        cursor: '0',
        hasMore: false,
        dbSize: 4,
        keys: [
          { key: 'sign:202612', type: 'bitmap', ttlSeconds: -1 },
          { key: 'uv:home', type: 'hll', ttlSeconds: 3600 },
          { key: 'stores:cn', type: 'geo', ttlSeconds: -1 },
          { key: 'profile:42', type: 'json', ttlSeconds: -1 },
        ],
      }),
      'db.redis.getKey': (params) => keyFixtures[String(params.key)] ?? keyFixtures['profile:42'],
      'db.redis.mutateKey': (params) => ({ ok: true, key: keyFixtures[String(params.key)] }),
    });

    render(
      <DbRedisPane
        api={api}
        connection={redisSourceConn}
        connections={[redisSourceConn, redisTargetConn]}
        session={redisSession}
        initialKey="sign:202612"
        onEnsureSession={async () => redisSession}
      />,
    );

    // 1. Bitmap
    expect(await screen.findByText(/置位数量 \(BITCOUNT\): 2/)).toBeTruthy();
    expect(screen.getByText(/位总长度: 32 bits/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Bitmap 位偏移量'), { target: { value: '7' } });
    fireEvent.change(screen.getByLabelText('Bitmap 位值'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '设置位 (SETBIT)' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'sign:202612',
      action: 'bit_set',
      bitOffset: 7,
      bitValue: 1,
    })));

    // Switch to flat list to click other keys easily
    fireEvent.click(screen.getByTitle('切换为扁平列表'));

    // 2. HyperLogLog
    fireEvent.click(screen.getByRole('button', { name: /uv:home/ }));
    expect(await screen.findByText('12,840')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('HyperLogLog 新增元素'), { target: { value: 'user_a, user_b' } });
    fireEvent.click(screen.getByRole('button', { name: 'PFADD 添加元素' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'uv:home',
      action: 'hll_add',
      members: ['user_a', 'user_b'],
    })));

    // 3. Geo
    fireEvent.click(screen.getByRole('button', { name: /stores:cn/ }));
    expect(await screen.findByText('wx4g0b7xrt0')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Geo 成员名'), { target: { value: 'Shanghai' } });
    fireEvent.change(screen.getByLabelText('Geo 经度'), { target: { value: '121.4737' } });
    fireEvent.change(screen.getByLabelText('Geo 纬度'), { target: { value: '31.2304' } });
    fireEvent.click(screen.getByRole('button', { name: /GEOADD 添加点/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'stores:cn',
      action: 'geo_add',
      value: 'Shanghai',
      longitude: 121.4737,
      latitude: 31.2304,
    })));

    const geoTable = screen.getByRole('table');
    fireEvent.click(within(geoTable).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'stores:cn',
      action: 'geo_rem',
      value: 'Beijing',
    })));

    // 4. RedisJSON
    fireEvent.click(screen.getByRole('button', { name: /profile:42/ }));
    expect(await screen.findByLabelText('RedisJSON 内容')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('JSONPath 路径'), { target: { value: '$.tier' } });
    fireEvent.change(screen.getByLabelText('RedisJSON 内容'), { target: { value: '"enterprise"' } });
    fireEvent.click(screen.getByRole('button', { name: /保存 JSON/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'profile:42',
      action: 'json_set',
      jsonPath: '$.tier',
      value: '"enterprise"',
    })));
    fireEvent.click(screen.getByRole('button', { name: /删除路径/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'profile:42',
      action: 'json_del',
      jsonPath: '$.tier',
    })));

    // 5. New Key modal supports bitmap / hll / geo / json
    fireEvent.click(screen.getByRole('button', { name: '新增 Key' }));
    const typeSelect = screen.getByLabelText<HTMLSelectElement>('新增 Key 数据类型');
    const typeValues = Array.from(typeSelect.options).map((o) => o.value);
    expect(typeValues).toEqual(expect.arrayContaining(['bitmap', 'hll', 'geo', 'json']));
    fireEvent.change(typeSelect, { target: { value: 'json' } });
    fireEvent.change(screen.getByPlaceholderText('如 app:config:theme'), { target: { value: 'doc:cfg' } });
    fireEvent.change(screen.getByLabelText('新增 RedisJSON 路径'), { target: { value: '$' } });
    fireEvent.change(screen.getByPlaceholderText('{"enabled": true}'), { target: { value: '{"v":2}' } });
    fireEvent.click(screen.getByRole('button', { name: '创建 Key' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'doc:cfg',
      action: 'json_set',
      jsonPath: '$',
      value: '{"v":2}',
    })));
  }, 15_000);

  it('Redis 支持内存分析、持久化与 RESP 快照（bgsave/export_resp/import_resp）及跨实例 Key 对比与同步', async () => {
    const memFixture: DbRedisMemoryAnalyzeResult = {
      scannedKeys: 120,
      totalBytes: 204800,
      byType: {
        string: { count: 80, bytes: 122880 },
        hash: { count: 40, bytes: 81920 },
      },
      byPrefix: [
        { prefix: 'session', keyCount: 70, totalBytes: 140000 },
        { prefix: 'cache', keyCount: 50, totalBytes: 64800 },
      ],
      topKeys: [
        { key: 'session:mega:01', type: 'hash', ttlSeconds: 1800, memoryBytes: 52428 },
      ],
      elapsedMs: 14,
    };

    const syncDiffFixture: DbRedisKeySyncResult = {
      action: 'diff',
      items: [
        { key: 'cfg:feature', status: 'only_source', sourceType: 'string', sourceTtl: 600 },
        { key: 'cfg:quota', status: 'different', sourceType: 'hash', sourceTtl: -1, targetType: 'hash', targetTtl: 120 },
        { key: 'cfg:old_dst', status: 'only_target', targetType: 'string', targetTtl: -1 },
        { key: 'cfg:same', status: 'same', sourceType: 'string', sourceTtl: -1, targetType: 'string', targetTtl: -1 },
      ],
      stats: { onlySource: 1, onlyTarget: 1, different: 1, same: 1 },
      elapsedMs: 11,
    };

    const { api, call } = createMockBridge({
      'db.redis.memoryAnalyze': () => memFixture,
      'db.redis.getKey': (params) => ({
        key: String(params.key),
        db: 0,
        type: 'hash',
        ttlSeconds: 1800,
        hashEntries: [{ field: 'uid', value: '99' }],
      }),
      'db.redis.snapshot': (params) => ({
        action: params.action,
        summary: `已完成 ${String(params.action)}`,
        keyCount: 120,
        bytesProcessed: 16384,
        elapsedMs: 9,
      }),
      'dialog.pick': (params) => {
        if (params.purpose === 'dbBackupSave') return { token: 'tok-resp-out', name: 'redis-db0.resp' };
        if (params.purpose === 'dbRestoreFile') return { token: 'tok-resp-in', name: 'dump.resp' };
        return null;
      },
      'db.redis.keySync': (params) => {
        if (params.action === 'diff') return syncDiffFixture;
        return { action: 'transfer', items: [], transferred: 2, skipped: 0, stats: syncDiffFixture.stats, elapsedMs: 19 };
      },
    });

    render(
      <DbRedisPane
        api={api}
        connection={redisSourceConn}
        connections={[redisSourceConn, redisTargetConn]}
        session={redisSession}
        onEnsureSession={async () => redisSession}
      />,
    );

    // 1. Memory Analyze + click Top-N key jumps to browse
    fireEvent.click(screen.getByRole('button', { name: '内存分析' }));
    fireEvent.change(screen.getByLabelText('内存分析 Key 模式'), { target: { value: 'session:*' } });
    fireEvent.change(screen.getByLabelText('最大扫描键数'), { target: { value: '1000' } });
    fireEvent.click(screen.getByRole('button', { name: '开始内存分析' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.memoryAnalyze', expect.objectContaining({
      sessionId: redisSession.sessionId,
      db: 0,
      pattern: 'session:*',
      maxKeys: 1000,
    })));
    expect(await screen.findByText(/扫描键数：120/)).toBeTruthy();
    expect(screen.getByLabelText('按类型内存占比条')).toBeTruthy();
    expect(screen.getByText('session:mega:01')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '查看 Key' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.getKey', expect.objectContaining({
      key: 'session:mega:01',
    })));

    // 2. Snapshot (bgsave & bgrewriteaof double confirm with confirmed:true, export_resp, import_resp)
    fireEvent.click(screen.getByRole('button', { name: 'INFO 与快照' }));
    fireEvent.click(screen.getByRole('button', { name: '触发 BGSAVE' }));
    expect(await screen.findByRole('heading', { name: '确认触发 Redis BGSAVE' })).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith('db.redis.snapshot', expect.objectContaining({ action: 'bgsave' }));
    fireEvent.click(screen.getByRole('button', { name: '确认触发 BGSAVE' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.snapshot', expect.objectContaining({
      sessionId: redisSession.sessionId,
      db: 0,
      action: 'bgsave',
      confirmed: true,
    })));

    fireEvent.click(screen.getByRole('button', { name: '触发 BGREWRITEAOF' }));
    expect(await screen.findByRole('heading', { name: '确认触发 Redis BGREWRITEAOF' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认触发 BGREWRITEAOF' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.snapshot', expect.objectContaining({
      sessionId: redisSession.sessionId,
      db: 0,
      action: 'bgrewriteaof',
      confirmed: true,
    })));

    fireEvent.click(screen.getByRole('button', { name: '导出 RESP 快照' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', expect.objectContaining({ purpose: 'dbBackupSave' })));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.snapshot', expect.objectContaining({
      action: 'export_resp',
      outputToken: 'tok-resp-out',
    })));

    fireEvent.click(screen.getByRole('button', { name: '导入 RESP 快照' }));
    fireEvent.click(screen.getByRole('button', { name: '选择 RESP 快照文件' }));
    expect(await screen.findByText('dump.resp')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('覆盖目标库中已存在的同名 Key (replaceExisting)'));
    const confirmImportBtn = screen.getByRole<HTMLButtonElement>('button', { name: '确认导入 RESP' });
    expect(confirmImportBtn.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('确认导入 RESP 快照'));
    expect(confirmImportBtn.disabled).toBe(false);
    fireEvent.click(confirmImportBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.snapshot', expect.objectContaining({
      action: 'import_resp',
      fileToken: 'tok-resp-in',
      replaceExisting: true,
      confirmed: true,
    })));

    // 3. Cross-instance KeySync (diff -> select -> replaceExisting confirm -> transfer)
    fireEvent.click(screen.getByRole('button', { name: '跨实例同步' }));
    expect(screen.getByLabelText<HTMLSelectElement>('目标 Redis 连接').value).toBe(redisTargetConn.id);
    fireEvent.click(screen.getByRole('button', { name: '对比 Key 差异' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.keySync', expect.objectContaining({
      sourceConnectionId: redisSourceConn.id,
      sourceDb: 0,
      targetConnectionId: redisTargetConn.id,
      targetDb: 2,
      action: 'diff',
    })));

    expect(await screen.findByText('cfg:feature')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('选择同步键 cfg:old_dst').disabled).toBe(true);
    fireEvent.click(screen.getByLabelText('选择同步键 cfg:feature'));
    fireEvent.click(screen.getByLabelText('选择同步键 cfg:quota'));
    fireEvent.click(screen.getByLabelText('覆盖目标已有同名 Key (replaceExisting)'));
    fireEvent.click(screen.getByRole('button', { name: /同步所选 Key \(2\)/ }));

    expect(await screen.findByRole('heading', { name: '高危跨实例覆盖同步确认' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认覆盖同步' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.keySync', expect.objectContaining({
      sourceConnectionId: redisSourceConn.id,
      targetConnectionId: redisTargetConn.id,
      action: 'transfer',
      keys: ['cfg:feature', 'cfg:quota'],
      preserveTtl: true,
      replaceExisting: true,
      confirmed: true,
    })));
  }, 15_000);

  it('对象浏览器与工作台外壳支持 Oracle 程序包/同义词/表空间、例程运行弹窗、物化视图刷新与触发器/事件启停联动', async () => {
    const { api, call } = createMockBridge({
      'db.meta.listObjects': (params) => {
        if (params.connectionId === oracleConn.id) {
          if (params.kind === 'database') return { items: [{ kind: 'database', name: 'ORCLPDB1' }] };
          if (params.kind === 'schema') return { items: [{ kind: 'schema', name: 'FINANCE' }] };
          if (params.kind === 'package') return { items: [{ kind: 'package', name: 'PKG_LEDGER' }] };
          if (params.kind === 'materialized_view') return { items: [{ kind: 'materialized_view', name: 'MV_DAILY_BALANCE' }] };
          if (params.kind === 'function') return { items: [{ kind: 'function', name: 'FN_CALC_TAX' }] };
          if (params.kind === 'trigger') return { items: [{ kind: 'trigger', name: 'TRG_LEDGER_AUDIT' }] };
        }
        if (params.connectionId === mysqlConn.id) {
          if (params.kind === 'database') return { items: [{ kind: 'database', name: 'shop' }] };
          if (params.kind === 'event') return { items: [{ kind: 'event', name: 'EV_CLEANUP_SESSIONS' }] };
        }
        return { items: [] };
      },
      'db.meta.inspectObject': () => ({
        database: 'ORCLPDB1',
        schema: 'FINANCE',
        name: 'FN_CALC_TAX',
        kind: 'function',
        columns: [],
        primaryKey: [],
        indexes: [],
        foreignKeys: [],
        checks: [],
        triggers: [],
        routine: {
          kind: 'function',
          name: 'FN_CALC_TAX',
          params: [{ name: 'amount', mode: 'IN', type: 'NUMBER' }],
          returnType: 'NUMBER',
          body: 'RETURN amount * 0.06;',
        },
      }),
      'db.meta.maintainObject': (params) => ({
        ok: true,
        action: String(params.action),
        summary: `已执行 ${String(params.action)}`,
        elapsedMs: 7,
      }),
    });

    // Pre-expand Oracle & MySQL tree nodes for direct verification
    const st = useDbStore.getState();
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id), true);
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id, 'ORCLPDB1'), true);
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE'), true);
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'function'), true);
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'materialized_view'), true);
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'trigger'), true);
    st.toggleNodeExpanded(makeNodeKey(mysqlConn.id), true);
    st.toggleNodeExpanded(makeNodeKey(mysqlConn.id, 'shop'), true);
    st.toggleNodeExpanded(makeNodeKey(mysqlConn.id, 'shop', undefined, 'event'), true);
    st.setTreeObjects(makeNodeKey(oracleConn.id, undefined, undefined, 'database'), [{ kind: 'database', name: 'ORCLPDB1' }]);
    st.setTreeObjects(makeNodeKey(oracleConn.id, 'ORCLPDB1', undefined, 'schema'), [{ kind: 'schema', name: 'FINANCE' }]);
    st.setTreeObjects(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'function'), [{ kind: 'function', name: 'FN_CALC_TAX' }]);
    st.setTreeObjects(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'materialized_view'), [{ kind: 'materialized_view', name: 'MV_DAILY_BALANCE' }]);
    st.setTreeObjects(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'trigger'), [{ kind: 'trigger', name: 'TRG_LEDGER_AUDIT' }]);
    st.setTreeObjects(makeNodeKey(mysqlConn.id, undefined, undefined, 'database'), [{ kind: 'database', name: 'shop' }]);
    st.setTreeObjects(makeNodeKey(mysqlConn.id, 'shop', undefined, 'event'), [{ kind: 'event', name: 'EV_CLEANUP_SESSIONS' }]);

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    const explorer = screen.getByRole('complementary', { name: '数据库对象资源管理器' });

    // 1. Oracle enterprise categories visible under Schema
    expect(await within(explorer).findByText('程序包')).toBeTruthy();
    expect(within(explorer).getByText('同义词')).toBeTruthy();
    expect(within(explorer).getByText('表空间')).toBeTruthy();

    // 2. Materialized view context menu -> 刷新数据 & 并发刷新
    fireEvent.contextMenu(within(explorer).getByText('MV_DAILY_BALANCE'));
    fireEvent.click(await within(explorer).findByRole('menuitem', { name: '并发刷新' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      connectionId: oracleConn.id,
      objectKind: 'materialized_view',
      objectName: 'MV_DAILY_BALANCE',
      action: 'refresh_mview_concurrent',
    })));

    // 3. Trigger context menu -> 禁用触发器
    fireEvent.contextMenu(within(explorer).getByText('TRG_LEDGER_AUDIT'));
    fireEvent.click(await within(explorer).findByRole('menuitem', { name: '禁用触发器' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      connectionId: oracleConn.id,
      objectKind: 'trigger',
      objectName: 'TRG_LEDGER_AUDIT',
      action: 'disable_trigger',
    })));

    // 4. MySQL Event context menu -> 启用事件
    fireEvent.contextMenu(within(explorer).getByText('EV_CLEANUP_SESSIONS'));
    fireEvent.click(await within(explorer).findByRole('menuitem', { name: '启用事件' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      connectionId: mysqlConn.id,
      objectKind: 'event',
      objectName: 'EV_CLEANUP_SESSIONS',
      action: 'enable_event',
    })));

    // 5. Function context menu -> 运行例程 (Execute) mounts DbRoutineRunnerModal
    fireEvent.contextMenu(within(explorer).getByText('FN_CALC_TAX'));
    fireEvent.click(await within(explorer).findByRole('menuitem', { name: '运行例程 (Execute)' }));
    expect(await screen.findByRole('heading', { name: /FN_CALC_TAX/ })).toBeTruthy();
  }, 15_000);

  it('概览页一键运行例程/刷新物化视图、MongoDB 库右键新建集合与 Oracle 新建程序包弹窗', async () => {
    const { api, call } = createMockBridge({
      'db.meta.listObjects': (params) => {
        if (params.connectionId === oracleConn.id && params.kind === 'function') {
          return { items: [{ kind: 'function', name: 'FN_TAX' }] };
        }
        if (params.connectionId === oracleConn.id && params.kind === 'materialized_view') {
          return { items: [{ kind: 'materialized_view', name: 'MV_SALES' }] };
        }
        if (params.connectionId === mongoSourceConn.id && params.kind === 'database') {
          return { items: [{ kind: 'database', name: 'analytics' }] };
        }
        return { items: [] };
      },
      'db.meta.maintainObject': () => ({ ok: true, action: 'refresh_mview', summary: '已刷新 MV_SALES', elapsedMs: 6 }),
      'db.meta.previewDDL': () => ({
        dialect: 'oracle',
        statements: ['CREATE OR REPLACE PACKAGE PKG_DEMO AS PROCEDURE ping; END;'],
        sql: 'CREATE OR REPLACE PACKAGE PKG_DEMO AS PROCEDURE ping; END;',
        warnings: [],
        destructive: false,
      }),
      'db.meta.applyDDL': () => ({ ok: true, statementsExecuted: 1, elapsedMs: 12 }),
    });

    const st = useDbStore.getState();
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id), true);
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id, 'ORCLPDB1'), true);
    st.toggleNodeExpanded(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE'), true);
    st.toggleNodeExpanded(makeNodeKey(mongoSourceConn.id), true);
    st.setTreeObjects(makeNodeKey(oracleConn.id, undefined, undefined, 'database'), [{ kind: 'database', name: 'ORCLPDB1' }]);
    st.setTreeObjects(makeNodeKey(oracleConn.id, 'ORCLPDB1', undefined, 'schema'), [{ kind: 'schema', name: 'FINANCE' }]);
    st.setTreeObjects(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'function'), [{ kind: 'function', name: 'FN_TAX' }]);
    st.setTreeObjects(makeNodeKey(oracleConn.id, 'ORCLPDB1', 'FINANCE', 'materialized_view'), [{ kind: 'materialized_view', name: 'MV_SALES' }]);
    st.setTreeObjects(makeNodeKey(mongoSourceConn.id, undefined, undefined, 'database'), [{ kind: 'database', name: 'analytics' }]);

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    const explorer = screen.getByRole('complementary', { name: '数据库对象资源管理器' });

    // 1. Click 函数 category to open Overview tab -> click 运行 button on FN_TAX
    const fnCategories = await within(explorer).findAllByText('函数');
    fireEvent.click(fnCategories[0]);
    const overviewTable = await screen.findByRole('table', { name: '对象详细信息视图' });
    fireEvent.click(within(overviewTable).getByRole('button', { name: '运行' }));
    expect(await screen.findByRole('heading', { name: /FN_TAX/ })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    // 2. Click 物化视图 category to open Overview tab -> click 刷新 button on MV_SALES
    const mvCategories = within(explorer).getAllByText('物化视图');
    fireEvent.click(mvCategories[0]);
    const mvTable = await screen.findByRole('table', { name: '对象详细信息视图' });
    fireEvent.click(within(mvTable).getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.maintainObject', expect.objectContaining({
      connectionId: oracleConn.id,
      objectKind: 'materialized_view',
      objectName: 'MV_SALES',
      action: 'refresh_mview',
    })));

    // 3. Oracle Schema context menu -> 新建程序包… -> preview & applyDDL(create_package)
    fireEvent.contextMenu(within(explorer).getByText('FINANCE'));
    fireEvent.click(await within(explorer).findByRole('menuitem', { name: '新建程序包…' }));
    fireEvent.change(await screen.findByLabelText('程序包名称'), { target: { value: 'PKG_DEMO' } });
    fireEvent.click(screen.getByRole('button', { name: '创建程序包' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.meta.applyDDL', expect.objectContaining({
      connectionId: oracleConn.id,
      confirmed: true,
      spec: expect.objectContaining({
        action: 'create_package',
        objectName: 'PKG_DEMO',
      }),
    })));

    // 4. MongoDB database context menu -> 新建集合… opens MongoDB pane + Create Collection modal
    fireEvent.contextMenu(within(explorer).getByText('analytics'));
    fireEvent.click(await within(explorer).findByRole('menuitem', { name: '新建集合…' }));
    expect(await screen.findByRole('heading', { name: '新建 MongoDB 集合 · analytics' })).toBeTruthy();
  }, 15_000);

  it('回归修复 (#180 P1-2 / P1-3 / P2-3)：真实后端 string+bitCount 可达 Bitmap 编辑器、zset 切换 Geo、只读禁用持久化及非覆盖同步准确文案', async () => {
    const nativeKeyFixtures: Record<string, DbRedisKeyValue> = {
      'flags:utf8': {
        key: 'flags:utf8',
        db: 0,
        type: 'string',
        ttlSeconds: -1,
        stringValue: '@',
        stringBinary: false,
        bitCount: 1,
        bitLength: 8,
        bitSamples: [{ offset: 1, bit: 1 }],
      },
      'flags:bin': {
        key: 'flags:bin',
        db: 0,
        type: 'string',
        ttlSeconds: -1,
        stringValue: 'gA==',
        stringBinary: true,
        bitCount: 1,
        bitLength: 8,
        bitSamples: [{ offset: 0, bit: 1 }],
      },
      'rank:cities': {
        key: 'rank:cities',
        db: 0,
        type: 'zset',
        ttlSeconds: -1,
        zsetMembers: [{ member: 'Tokyo', score: 100 }],
      },
    };

    let syncTransferAttempts = 0;
    const { api, call } = createMockBridge({
      'db.redis.scanKeys': () => ({
        db: 0,
        cursor: '0',
        hasMore: false,
        dbSize: 3,
        keys: [
          { key: 'flags:utf8', type: 'string', ttlSeconds: -1 },
          { key: 'flags:bin', type: 'string', ttlSeconds: -1 },
          { key: 'rank:cities', type: 'zset', ttlSeconds: -1 },
        ],
      }),
      'db.redis.getKey': (params) => nativeKeyFixtures[String(params.key)] ?? nativeKeyFixtures['flags:utf8'],
      'db.redis.mutateKey': (params) => ({
        ok: true,
        key: nativeKeyFixtures[String(params.key)] ?? nativeKeyFixtures['flags:utf8'],
      }),
      'db.redis.keySync': (params) => {
        if (params.action === 'diff') {
          return {
            action: 'diff',
            items: [{ key: 'only:src', status: 'only_source', sourceType: 'string', sourceTtl: -1 }],
            stats: { onlySource: 1, onlyTarget: 0, different: 0, same: 0 },
            elapsedMs: 5,
          };
        }
        syncTransferAttempts++;
        if (!params.confirmed) {
          throw Object.assign(new Error('生产目标同步需要确认'), { code: 'DB_CONFIRM_REQUIRED' });
        }
        return {
          action: 'transfer',
          items: [],
          transferred: 1,
          skipped: 0,
          stats: { onlySource: 1, onlyTarget: 0, different: 0, same: 0 },
          elapsedMs: 8,
        };
      },
    });

    // 1. Native backend type='string' + stringBinary=false -> manual switch to Bitmap view & submit bit_set
    render(
      <DbRedisPane
        api={api}
        connection={redisSourceConn}
        connections={[redisSourceConn, redisTargetConn]}
        session={redisSession}
        initialKey="flags:utf8"
        onEnsureSession={async () => redisSession}
      />,
    );

    expect(await screen.findByLabelText('String 键值')).toBeTruthy();
    const viewGroup = screen.getByRole('group', { name: '键值视图切换' });
    fireEvent.click(within(viewGroup).getByRole('button', { name: /Bitmap 位图/ }));
    expect(await screen.findByLabelText('Redis Bitmap 编辑器')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Bitmap 位偏移量'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('Bitmap 位值'), { target: { value: '1' } });
    fireEvent.click(screen.getByRole('button', { name: '设置位 (SETBIT)' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'flags:utf8',
      action: 'bit_set',
      bitOffset: 4,
      bitValue: 1,
    })));
    // Stays in Bitmap view after same-key mutation reload
    expect(screen.getByLabelText('Redis Bitmap 编辑器')).toBeTruthy();

    // 2. Native backend type='string' + stringBinary=true + bitCount -> auto-opens Bitmap editor
    fireEvent.click(screen.getByTitle('切换为扁平列表'));
    fireEvent.click(screen.getByRole('button', { name: /flags:bin/ }));
    expect(await screen.findByLabelText('Redis Bitmap 编辑器')).toBeTruthy();

    // 3. Native backend type='zset' -> manual switch to Geo editor & submit geo_add
    fireEvent.click(screen.getByRole('button', { name: /rank:cities/ }));
    expect(await screen.findByText('Tokyo')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Geo 地理空间/ }));
    expect(await screen.findByLabelText('Redis Geo 编辑器')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Geo 成员名'), { target: { value: 'Osaka' } });
    fireEvent.change(screen.getByLabelText('Geo 经度'), { target: { value: '135.5023' } });
    fireEvent.change(screen.getByLabelText('Geo 纬度'), { target: { value: '34.6937' } });
    fireEvent.click(screen.getByRole('button', { name: /GEOADD 添加点/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.mutateKey', expect.objectContaining({
      key: 'rank:cities',
      action: 'geo_add',
      value: 'Osaka',
      longitude: 135.5023,
      latitude: 34.6937,
    })));

    // 4. Non-overwrite keySync (replaceExisting=false) hitting DB_CONFIRM_REQUIRED shows non-overwrite copy
    fireEvent.click(screen.getByRole('button', { name: '跨实例同步' }));
    fireEvent.click(screen.getByRole('button', { name: '对比 Key 差异' }));
    fireEvent.click(await screen.findByLabelText('选择同步键 only:src'));
    fireEvent.click(screen.getByRole('button', { name: /同步所选 Key \(1\)/ }));

    expect(await screen.findByRole('heading', { name: '跨实例同步二次确认' })).toBeTruthy();
    expect(screen.getByText(/仅迁移目标缺失键，不覆盖已有同名键/)).toBeTruthy();
    expect(screen.queryByText(/当前已勾选「覆盖目标已有同名 Key」/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '确认同步' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.redis.keySync', expect.objectContaining({
      action: 'transfer',
      keys: ['only:src'],
      replaceExisting: false,
      confirmed: true,
    })));
    expect(syncTransferAttempts).toBe(2);
    cleanup();

    // 5. Read-only Redis connection disables BGSAVE & BGREWRITEAOF
    const roRedisConn: DbConnection = { ...redisSourceConn, readOnly: true };
    const roRedisSession: DbSessionSummary = { ...redisSession, readOnly: true };
    render(
      <DbRedisPane
        api={api}
        connection={roRedisConn}
        session={roRedisSession}
        initialSubMode="info"
        onEnsureSession={async () => roRedisSession}
      />,
    );
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '触发 BGSAVE' }).disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '触发 BGREWRITEAOF' }).disabled).toBe(true);
  }, 15_000);
});
