import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbEngines } from '@relaydock/protocol';
import type {
  AppEntry,
  Bridge,
  DbConnection,
  DbDriverDescriptor,
  DbEsClusterHealthResult,
  DbEsGetMappingResult,
  DbEsListIndicesResult,
  DbEsRequestResult,
  DbEsSearchResult,
  DbGroup,
  DbWorkspaceExportEncryptedResult,
  DbWorkspaceImportApplyResult,
  DbWorkspaceImportNcxApplyResult,
  DbWorkspaceImportNcxPreviewResult,
  DbWorkspaceImportPreviewResult,
  DbWorkspaceSyncConfig,
  DbWorkspaceSyncConfigDraft,
  DbWorkspaceSyncRunResult,
  Host,
  Settings,
  Task,
} from '@relaydock/protocol';
import { isDbManagedApp } from '../../core';
import { Catalog } from '../../overview';
import { SettingsWorkspace } from '../settings-workspace';
import { ConnectionModal } from './connection-modal';
import { DbEsPane } from './es-pane';
import { DatabaseWorkspace } from './index';
import { useDbStore } from './store';
import {
  cleanEngineOptionsForRpc,
  DB_DRIVER_CATEGORY_ORDER,
  DB_ENGINES,
  DB_ROADMAP_TOOLS,
  DEFAULT_DRIVER_CATALOG,
  sanitizeDefaultFileName,
  validateEsIndexName,
  validateEsRequestPath,
  validateWorkspaceSyncUrl,
} from './utils';
import { DbWorkspaceSyncPane } from './workspace-sync';

const hostOps: Host = {
  id: 'host-p5-1',
  name: '生产分析节点',
  address: '10.20.0.18',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:host-p5-fp',
  credentialReady: true,
};

const sampleGroup: DbGroup = {
  id: 'grp-prod',
  name: '生产集群',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const esConnWritable: DbConnection = {
  id: 'conn-es-1',
  name: '日志检索 ES 集群',
  engine: 'elasticsearch',
  envTag: 'test',
  readOnly: false,
  safeMode: true,
  host: '10.20.0.18',
  port: 9200,
  username: 'elastic',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  options: { elasticsearch: { scheme: 'http', apiKeyMode: false, indexPattern: 'logs-*' } },
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const esConnReadOnly: DbConnection = {
  ...esConnWritable,
  id: 'conn-es-ro',
  name: '只读审计 ES',
  readOnly: true,
};

const esHealthSample: DbEsClusterHealthResult = {
  clusterName: 'relaydock-logs',
  status: 'green',
  numberOfNodes: 3,
  activePrimaryShards: 12,
  activeShards: 24,
  relocatingShards: 0,
  initializingShards: 0,
  unassignedShards: 0,
  version: '8.15.2',
};

const esIndicesSample: DbEsListIndicesResult = {
  indices: [
    {
      name: 'logs-2026-12',
      health: 'green',
      status: 'open',
      primaryShards: 3,
      replicaShards: 1,
      docsCount: 15240,
      storeSize: '42.3mb',
      storeSizeBytes: 44354764,
      aliases: ['logs-current'],
    },
    {
      name: 'orders-index',
      health: 'yellow',
      status: 'open',
      primaryShards: 1,
      replicaShards: 1,
      docsCount: 820,
      storeSize: '3.1mb',
    },
  ],
};

const esMappingSample: DbEsGetMappingResult = {
  index: 'logs-2026-12',
  mappingJson: JSON.stringify({
    mappings: { properties: { level: { type: 'keyword' }, message: { type: 'text' } } },
  }),
  settingsJson: JSON.stringify({
    settings: { index: { number_of_shards: '3', number_of_replicas: '1' } },
  }),
};

const esSearchSample: DbEsSearchResult = {
  total: 45,
  tookMs: 9,
  timedOut: false,
  columns: ['level', 'message'],
  hits: [
    {
      index: 'logs-2026-12',
      id: 'doc-1',
      score: 1.5,
      source: { level: 'ERROR', message: 'connection timeout on shard 2' },
      sourceJson: JSON.stringify({ level: 'ERROR', message: 'connection timeout on shard 2' }),
    },
  ],
};

const defaultSyncConfig: DbWorkspaceSyncConfig = {
  mode: 'disabled',
  encryptRemote: true,
  includeSecrets: false,
  hasAuthSecret: false,
  hasPassphrase: false,
};

const defaultSettings: Settings = {
  theme: 'dark',
  connectionTimeoutSeconds: 30,
  retryCount: 2,
  retryIntervalSeconds: 3,
  maxConcurrentHosts: 3,
  cacheLimitMiB: 256,
  repositoryUrl: '',
  updateCheckUrl: '',
  proxyUrl: '',
};

type CallHandler = (params: Record<string, unknown>) => unknown | Promise<unknown>;

function createMockBridge(overrides: Record<string, CallHandler> = {}) {
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (overrides[method]) return overrides[method](params);
    switch (method) {
      case 'db.driver.catalog':
        return { drivers: DEFAULT_DRIVER_CATALOG as DbDriverDescriptor[] };
      case 'db.group.list':
        return [sampleGroup];
      case 'db.connection.list':
        return [esConnWritable];
      case 'db.session.list':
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
      case 'db.es.clusterHealth':
        return esHealthSample;
      case 'db.es.listIndices':
        return esIndicesSample;
      case 'db.es.getMapping':
        return esMappingSample;
      case 'db.es.search':
        return esSearchSample;
      case 'db.es.request':
        return { statusCode: 200, bodyJson: '{"acknowledged":true}', elapsedMs: 12, truncated: false } as DbEsRequestResult;
      case 'db.workspace.syncConfig.get':
        return { config: defaultSyncConfig };
      case 'settings.get':
        return defaultSettings;
      case 'update.status':
        return { status: 'idle', currentVersion: '1.1.0', message: '已是最新版本', packaged: true };
      case 'dialog.pick': {
        const purpose = String(params.purpose ?? 'file');
        const defaultName = typeof params.defaultName === 'string' ? params.defaultName : `${purpose}.bin`;
        return { token: `tok-${purpose}`, name: defaultName };
      }
      default:
        return {};
    }
  });

  const api: Bridge = {
    call: call as Bridge['call'],
    subscribe: () => () => {},
  };
  return { api, call };
}

beforeAll(() => {
  if (!window.matchMedia) {
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));
  }
});

beforeEach(() => {
  act(() => {
    useDbStore.setState({
      groups: [],
      connections: [],
      sessions: {},
      connSessionMap: {},
      favorites: [],
      savedQueries: [],
      snippets: [],
      history: [],
      jobs: [],
      profiles: [],
      models: [],
      biDashboards: [],
      automationBatches: [],
      backupsByConn: {},
      remoteSyncStatus: {},
      messages: [],
      tabs: [],
      activeTabId: undefined,
      secondaryTabId: undefined,
      splitMode: 'single',
      sidebarOpen: true,
      sidebarTab: 'connections',
      expandedNodes: {},
      treeObjects: {},
      treeLoading: {},
      selectedNode: undefined,
      inspectedObject: undefined,
      searchQuery: '',
      onlineOnly: false,
      hostFilterId: undefined,
    });
  });
});

afterEach(() => {
  cleanup();
});

describe('Phase 5 Helpers, 16-Engine Registry & Security Validators', () => {
  it('registers all 16 engines across 4 categories, clears roadmap placeholders, and validates Phase 5 inputs', () => {
    expect(DB_ENGINES).toHaveLength(16);
    expect(new Set(DB_ENGINES.map((e) => e.id))).toEqual(new Set(dbEngines));
    expect(DB_DRIVER_CATEGORY_ORDER).toEqual(['relational', 'nosql', 'search', 'cloud_domestic']);
    expect(DB_ROADMAP_TOOLS).toHaveLength(0);

    // Catalog app linkage now includes Elasticsearch
    expect(isDbManagedApp('elasticsearch')).toBe(true);
    expect(isDbManagedApp('mongodb')).toBe(true);

    // cleanEngineOptionsForRpc preserves all 8 new engine option groups
    const cleaned = cleanEngineOptionsForRpc({
      tidb: { charset: 'utf8mb4', collation: '' },
      oceanbaseMysql: { tenant: 'obmysql', cluster: 'prod' },
      oceanbaseOracle: { tenant: 'obora', serviceName: 'orcl' },
      kingbase: { compatibleMode: 'oracle', schema: 'public' },
      opengauss: { compatibleMode: 'pg', schema: 'public' },
      clickhouse: { httpScheme: 'https', compress: true, maxExecutionTimeSec: 60 },
      dm: { compatibleMode: 'dm', schema: 'SYSDBA' },
      elasticsearch: { scheme: 'https', apiKeyMode: true, indexPattern: 'logs-*' },
    });
    expect(cleaned?.tidb).toEqual({ charset: 'utf8mb4' });
    expect(cleaned?.oceanbaseMysql).toEqual({ tenant: 'obmysql', cluster: 'prod' });
    expect(cleaned?.oceanbaseOracle).toEqual({ tenant: 'obora', serviceName: 'orcl' });
    expect(cleaned?.kingbase).toEqual({ compatibleMode: 'oracle', schema: 'public' });
    expect(cleaned?.opengauss).toEqual({ compatibleMode: 'pg', schema: 'public' });
    expect(cleaned?.clickhouse).toEqual({ httpScheme: 'https', compress: true, maxExecutionTimeSec: 60 });
    expect(cleaned?.dm).toEqual({ compatibleMode: 'dm', schema: 'SYSDBA' });
    expect(cleaned?.elasticsearch).toEqual({ scheme: 'https', apiKeyMode: true, indexPattern: 'logs-*' });

    // Workspace sync URL security validator rejects embedded credentials / query / fragment / bad scheme
    expect(validateWorkspaceSyncUrl('https://dav.example.com/relaydock/')).toBeUndefined();
    expect(validateWorkspaceSyncUrl('https://user:secret@dav.example.com/relaydock/')).toBeTruthy();
    expect(validateWorkspaceSyncUrl('https://dav.example.com/sync?token=abc')).toBeTruthy();
    expect(validateWorkspaceSyncUrl('https://dav.example.com/sync#frag')).toBeTruthy();
    expect(validateWorkspaceSyncUrl('ftp://dav.example.com/sync')).toBeTruthy();
    expect(validateWorkspaceSyncUrl('https://dav.example.com:0/sync')).toBeTruthy();

    // ES path & index validators reject SSRF & traversal
    expect(validateEsRequestPath('/_cluster/health')).toBeUndefined();
    expect(validateEsRequestPath('/_cat/indices?v&format=json')).toBeUndefined();
    expect(validateEsRequestPath('_cluster/health')).toBeTruthy();
    expect(validateEsRequestPath('//evil.invalid/_cluster/health')).toBeTruthy();
    expect(validateEsRequestPath('https://evil.invalid/_cluster/health')).toBeTruthy();
    expect(validateEsRequestPath('/_cat/../etc/passwd')).toBeTruthy();
    expect(validateEsRequestPath('/_cat/indices extra')).toBeTruthy();
    expect(validateEsIndexName('logs-2026-*')).toBeUndefined();
    expect(validateEsIndexName('../_cluster/settings')).toBeTruthy();
    expect(validateEsIndexName('orders/_delete_by_query')).toBeTruthy();

    // Default dialog filenames pass strict safeFileName constraints
    expect(sanitizeDefaultFileName('workspace', '.rdws', 'workspace')).toBe('workspace.rdws');
    expect(sanitizeDefaultFileName('connections', '.ncx', 'connections')).toBe('connections.ncx');
  });
});

describe('Phase 5 ConnectionModal 16-Engine Grouped Wizard & New Engine Options', () => {
  it('loads db.driver.catalog, groups 16 engines in 4 categories, renders ClickHouse/ES/OceanBase/DM8 forms, and saves strongly typed options', async () => {
    const savedConns: DbConnection[] = [];
    const { api, call } = createMockBridge({
      'db.connection.save': (params) => {
        const draft = params.connection as Record<string, unknown>;
        const created: DbConnection = {
          ...esConnWritable,
          id: `saved-${savedConns.length + 1}`,
          name: String(draft.name ?? 'conn'),
          engine: draft.engine as DbConnection['engine'],
          options: draft.options as DbConnection['options'],
        };
        savedConns.push(created);
        return created;
      },
    });

    const onSaved = vi.fn();
    render(
      <ConnectionModal
        api={api}
        hosts={[hostOps]}
        groups={[sampleGroup]}
        onCancel={() => {}}
        onSaved={onSaved}
      />,
    );

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.driver.catalog', {});
    });

    // 4 category tabs present
    const catTabs = screen.getByRole('tablist', { name: '引擎大类' });
    expect(within(catTabs).getByRole('tab', { name: /主流关系型/ })).toBeTruthy();
    expect(within(catTabs).getByRole('tab', { name: /NoSQL/ })).toBeTruthy();
    expect(within(catTabs).getByRole('tab', { name: /搜索与分析/ })).toBeTruthy();
    expect(within(catTabs).getByRole('tab', { name: /国产与云原生/ })).toBeTruthy();

    // Switch to 国产与云原生 -> 达梦 DM8 shows explicit 建模与 DDL 支持 notice
    fireEvent.click(within(catTabs).getByRole('tab', { name: /国产与云原生/ }));
    fireEvent.click(screen.getByRole('radio', { name: /达梦 DM8/ }));
    expect(await screen.findByText(/达梦 DM8 当前提供 ER 数据建模/)).toBeTruthy();

    // Switch to OceanBase (MySQL) -> tenant & cluster live username preview
    fireEvent.click(screen.getByRole('radio', { name: /OceanBase \(MySQL\)/ }));
    fireEvent.change(screen.getByLabelText('OceanBase 租户名'), { target: { value: 'obmysql' } });
    fireEvent.change(screen.getByLabelText('OceanBase 集群名'), { target: { value: 'prod_cluster' } });
    expect(screen.getByText('root@obmysql#prod_cluster')).toBeTruthy();

    // Switch to ClickHouse -> HTTPS auto-updates port 8123 -> 8443
    fireEvent.click(screen.getByRole('radio', { name: /ClickHouse/ }));
    fireEvent.change(screen.getByLabelText('ClickHouse HTTP 协议'), { target: { value: 'https' } });
    fireEvent.change(screen.getByLabelText('ClickHouse 最大执行超时'), { target: { value: '120' } });

    // Switch to 搜索与分析 -> Elasticsearch -> API Key mode & save
    fireEvent.click(within(catTabs).getByRole('tab', { name: /搜索与分析/ }));
    fireEvent.click(screen.getByRole('radio', { name: /Elasticsearch/ }));
    fireEvent.change(screen.getByLabelText('Elasticsearch 协议'), { target: { value: 'https' } });
    fireEvent.change(screen.getByLabelText('Elasticsearch 默认索引模式'), { target: { value: 'audit-*' } });
    fireEvent.click(screen.getByLabelText(/使用 API Key 认证模式/));
    expect(screen.getByText('API Key / 令牌')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('连接名称'), { target: { value: '审计检索 ES' } });
    fireEvent.click(screen.getByRole('button', { name: '保存连接' }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.connection.save', expect.objectContaining({
        connection: expect.objectContaining({
          name: '审计检索 ES',
          engine: 'elasticsearch',
          authMode: 'token',
          options: expect.objectContaining({
            elasticsearch: expect.objectContaining({
              scheme: 'https',
              apiKeyMode: true,
              indexPattern: 'audit-*',
            }),
          }),
        }),
      }));
    });
    expect(onSaved).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 5 Elasticsearch Lightweight Console (DbEsPane)', () => {
  it('supports Cluster Health, Indices & Mapping, DSL Search pagination, and REST DELETE double confirmation', async () => {
    const { api, call } = createMockBridge();

    render(<DbEsPane api={api} connection={esConnWritable} />);

    // 1. Cluster Health loads automatically
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.es.clusterHealth', { connectionId: esConnWritable.id });
      expect(screen.getByText('relaydock-logs')).toBeTruthy();
      expect(screen.getByText('v8.15.2')).toBeTruthy();
    });

    // 2. Indices & Mapping
    fireEvent.click(screen.getByRole('tab', { name: /索引与映射/ }));
    expect(await screen.findByText('logs-2026-12')).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /查看映射/ })[0]);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.es.getMapping', {
        connectionId: esConnWritable.id,
        index: 'logs-2026-12',
      });
    });
    expect(screen.getByLabelText('索引 Mapping JSON').textContent).toContain('"keyword"');

    // 3. DSL Search & pagination
    fireEvent.click(screen.getByRole('tab', { name: /DSL 检索/ }));
    fireEvent.change(screen.getByLabelText('目标索引或模式'), { target: { value: 'logs-2026-12' } });
    fireEvent.click(screen.getByRole('button', { name: /执行检索/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.es.search', expect.objectContaining({
        connectionId: esConnWritable.id,
        index: 'logs-2026-12',
        from: 0,
        size: 20,
      }));
    });
    expect(await screen.findByText('connection timeout on shard 2')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /下一页/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.es.search', expect.objectContaining({
        index: 'logs-2026-12',
        from: 20,
        size: 20,
      }));
    });

    // 4. REST Console: DELETE requires second confirmation and sends confirmed: true
    fireEvent.click(screen.getByRole('tab', { name: /REST 控制台/ }));
    fireEvent.change(screen.getByLabelText('HTTP 方法'), { target: { value: 'DELETE' } });
    fireEvent.change(screen.getByLabelText('REST 请求路径'), { target: { value: '/logs-2025-01' } });
    fireEvent.click(screen.getByRole('button', { name: /发送请求/ }));

    expect(await screen.findByRole('heading', { name: '确认执行 Elasticsearch DELETE 请求' })).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith('db.es.request', expect.anything());

    fireEvent.click(screen.getByRole('button', { name: '确认执行 DELETE' }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.es.request', {
        connectionId: esConnWritable.id,
        method: 'DELETE',
        path: '/logs-2025-01',
        confirmed: true,
      });
    });
    expect(await screen.findByText('HTTP 200')).toBeTruthy();
  });

  it('disables POST/PUT/DELETE write verbs on readOnly Elasticsearch connections', async () => {
    const { api } = createMockBridge();
    render(<DbEsPane api={api} connection={esConnReadOnly} initialSubTab="rest" />);

    expect(await screen.findByText(/当前连接启用了只读保护/)).toBeTruthy();
    const methodSelect = screen.getByLabelText('HTTP 方法') as HTMLSelectElement;
    const options = Array.from(methodSelect.options);
    expect(options.find((o) => o.value === 'GET')?.disabled).toBe(false);
    expect(options.find((o) => o.value === 'HEAD')?.disabled).toBe(false);
    expect(options.find((o) => o.value === 'POST')?.disabled).toBe(true);
    expect(options.find((o) => o.value === 'PUT')?.disabled).toBe(true);
    expect(options.find((o) => o.value === 'DELETE')?.disabled).toBe(true);
  });
});

describe('Phase 5 Open Collaboration Workbench (DbWorkspaceSyncPane)', () => {
  it('enforces passphrase >= 8 chars for includeSecrets .rdws export and handles BAD_PASSPHRASE retry + apply import', async () => {
    let previewAttempt = 0;
    const onWorkspaceChanged = vi.fn();
    const exportRes: DbWorkspaceExportEncryptedResult = {
      bytesWritten: 20480,
      encrypted: true,
      includedSecrets: true,
      counts: {
        groups: 1, connections: 2, savedQueries: 3, snippets: 1, favorites: 0,
        profiles: 1, models: 1, biWorkspaces: 0, biDatasources: 0, biDashboards: 0,
        automationBatches: 1, automationSchedules: 1,
      },
    };
    const previewRes: DbWorkspaceImportPreviewResult = {
      formatVersion: 1,
      encrypted: true,
      hasSecrets: true,
      counts: exportRes.counts,
      conflicts: [
        { kind: 'connection', name: '生产订单 MySQL', reason: '本地已存在同名连接' },
      ],
      warnings: [],
    };
    const applyRes: DbWorkspaceImportApplyResult = {
      imported: exportRes.counts,
      skipped: {
        groups: 0, connections: 0, savedQueries: 0, snippets: 0, favorites: 0,
        profiles: 0, models: 0, biWorkspaces: 0, biDatasources: 0, biDashboards: 0,
        automationBatches: 0, automationSchedules: 0,
      },
      secretsImported: 2,
      warnings: [],
    };

    const { api, call } = createMockBridge({
      'db.workspace.exportEncrypted': () => exportRes,
      'db.workspace.importPreview': (params) => {
        previewAttempt++;
        if (previewAttempt === 1 || params.passphrase !== 'StrongPass#2026') {
          throw Object.assign(new Error('口令错误'), { code: 'DB_WORKSPACE_BAD_PASSPHRASE' });
        }
        return previewRes;
      },
      'db.workspace.importApply': () => applyRes,
    });

    render(<DbWorkspaceSyncPane api={api} groups={[sampleGroup]} onWorkspaceChanged={onWorkspaceChanged} />);

    // 1. Export: includeSecrets defaults to false; checking it requires >= 8 char matching passphrase
    const includeSecretsCb = screen.getByLabelText(/包含连接密码与敏感凭据/) as HTMLInputElement;
    expect(includeSecretsCb.checked).toBe(false);
    fireEvent.click(includeSecretsCb);

    const exportBtn = screen.getByRole('button', { name: /导出工作区包/ }) as HTMLButtonElement;
    expect(exportBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('导出工作区加密口令'), { target: { value: 'short' } });
    expect(exportBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('导出工作区加密口令'), { target: { value: 'StrongPass#2026' } });
    fireEvent.change(screen.getByLabelText('确认导出加密口令'), { target: { value: 'StrongPass#2026' } });
    expect(exportBtn.disabled).toBe(false);

    fireEvent.click(exportBtn);
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'dbWorkspaceExport',
        defaultName: 'workspace.rdws',
      });
      expect(call).toHaveBeenCalledWith('db.workspace.exportEncrypted', expect.objectContaining({
        outputToken: 'tok-dbWorkspaceExport',
        includeSecrets: true,
        passphrase: 'StrongPass#2026',
      }));
    });
    // Passphrase cleared from input immediately after export
    expect((screen.getByLabelText('导出工作区加密口令') as HTMLInputElement).value).toBe('');

    // 2. Import: pick .rdws -> wrong passphrase keeps token alive -> retry -> preview conflicts -> apply
    fireEvent.click(screen.getByRole('button', { name: /选择 \.rdws 工作区包/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'dbWorkspaceImport',
        defaultName: 'workspace.rdws',
      });
    });

    fireEvent.change(screen.getByLabelText('导入工作区解密口令'), { target: { value: 'wrong-pass' } });
    fireEvent.click(screen.getByRole('button', { name: /预演解析/ }));
    expect(await screen.findByText(/解密口令错误/)).toBeTruthy();

    // Retry with correct passphrase using the same unconsumed fileToken
    fireEvent.change(screen.getByLabelText('导入工作区解密口令'), { target: { value: 'StrongPass#2026' } });
    fireEvent.click(screen.getByRole('button', { name: /预演解析/ }));
    expect(await screen.findByText(/检测到 1 项同名冲突/)).toBeTruthy();
    expect(screen.getByText('生产订单 MySQL')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('工作区导入冲突策略'), { target: { value: 'overwrite' } });
    fireEvent.click(screen.getByRole('button', { name: /确认合并导入/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.workspace.importApply', {
        fileToken: 'tok-dbWorkspaceImport',
        passphrase: 'StrongPass#2026',
        conflictPolicy: 'overwrite',
        includeSecrets: true,
        confirmed: true,
      });
    });
    expect(onWorkspaceChanged).toHaveBeenCalledTimes(1);
  });

  it('previews and imports selected Navicat .ncx connections via dbConnImport with connections.ncx defaultName', async () => {
    const onWorkspaceChanged = vi.fn();
    const ncxPreviewRes: DbWorkspaceImportNcxPreviewResult = {
      connections: [
        {
          index: 0,
          name: 'Legacy MySQL',
          sourceConnType: 'MYSQL',
          engine: 'mysql',
          host: '10.0.1.5',
          port: 3306,
          username: 'root',
          hasPassword: true,
          passwordDecryptable: true,
          transportMode: 'direct',
          conflict: false,
          supported: true,
        },
        {
          index: 1,
          name: 'Legacy PG',
          sourceConnType: 'PGSQL',
          engine: 'postgresql',
          host: '10.0.1.6',
          port: 5432,
          username: 'postgres',
          hasPassword: false,
          passwordDecryptable: false,
          transportMode: 'standalone_ssh',
          sshHost: 'bastion.local',
          sshPort: 22,
          conflict: true,
          supported: true,
        },
      ],
      warnings: [],
    };
    const ncxApplyRes: DbWorkspaceImportNcxApplyResult = {
      imported: 1,
      skipped: 0,
      secretsImported: 1,
      warnings: [],
    };

    const { api, call } = createMockBridge({
      'db.workspace.importNcxPreview': () => ncxPreviewRes,
      'db.workspace.importNcxApply': () => ncxApplyRes,
    });

    render(
      <DbWorkspaceSyncPane
        api={api}
        groups={[sampleGroup]}
        initialSection="ncx"
        onWorkspaceChanged={onWorkspaceChanged}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /选择 Navicat \.ncx 文件/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'dbConnImport',
        defaultName: 'connections.ncx',
      });
      expect(call).toHaveBeenCalledWith('db.workspace.importNcxPreview', {
        fileToken: 'tok-dbConnImport',
        decryptPasswords: true,
      });
    });

    expect(await screen.findByText('Legacy MySQL')).toBeTruthy();
    expect(screen.getByText('Legacy PG')).toBeTruthy();

    // Uncheck index 1 so only index 0 is imported into targetGroupId
    fireEvent.click(screen.getByLabelText('选择导入连接 Legacy PG'));
    fireEvent.change(screen.getByLabelText('NCX 导入目标分组'), { target: { value: sampleGroup.id } });
    fireEvent.click(screen.getByRole('button', { name: /导入所选连接 \(1\)/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.workspace.importNcxApply', {
        fileToken: 'tok-dbConnImport',
        selectedIndexes: [0],
        conflictPolicy: 'rename',
        decryptPasswords: true,
        targetGroupId: sampleGroup.id,
        confirmed: true,
      });
    });
    expect(onWorkspaceChanged).toHaveBeenCalledTimes(1);
  });

  it('configures Git Dir & WebDAV sync with top-level secret separation, rejects embedded URL credentials, and executes status/push/pull', async () => {
    let storedCfg: DbWorkspaceSyncConfig = { ...defaultSyncConfig };
    const onWorkspaceChanged = vi.fn();
    const syncRunRes: DbWorkspaceSyncRunResult = {
      direction: 'pull',
      mode: 'git_dir',
      summary: '已拉取 3 个变更文件',
      filesChanged: ['connections.json', 'models/core.json'],
      conflicts: [],
      warnings: [],
      syncedAt: '2026-12-16T05:00:00Z',
    };

    const { api, call } = createMockBridge({
      'db.workspace.syncConfig.get': () => ({ config: storedCfg }),
      'db.workspace.syncConfig.save': (params) => {
        const cfg = params.config as DbWorkspaceSyncConfigDraft;
        storedCfg = {
          ...storedCfg,
          ...cfg,
          gitDir: params.dirToken ? '/team/sync-repo' : storedCfg.gitDir,
          hasAuthSecret: params.clearAuthSecret ? false : Boolean(params.authSecret || storedCfg.hasAuthSecret),
          hasPassphrase: params.clearPassphrase ? false : Boolean(params.passphrase || storedCfg.hasPassphrase),
        };
        return { config: storedCfg };
      },
      'db.workspace.syncRun': (params) => ({
        ...syncRunRes,
        direction: params.direction as DbWorkspaceSyncRunResult['direction'],
      }),
    });

    render(
      <DbWorkspaceSyncPane
        api={api}
        groups={[sampleGroup]}
        initialSection="sync"
        onWorkspaceChanged={onWorkspaceChanged}
      />,
    );

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.workspace.syncConfig.get', {});
    });

    // 1. WebDAV rejects URL containing embedded user:pass@
    fireEvent.change(screen.getByLabelText('团队协同同步方式'), { target: { value: 'webdav' } });
    fireEvent.change(screen.getByLabelText('WebDAV 服务地址'), { target: { value: 'https://alice:secret@dav.example.com/team/' } });
    expect(screen.getByText(/URL 严禁内嵌用户名或密码/)).toBeTruthy();

    // Fix URL and provide top-level authSecret + passphrase
    fireEvent.change(screen.getByLabelText('WebDAV 服务地址'), { target: { value: 'https://dav.example.com/team/' } });
    fireEvent.change(screen.getByLabelText('WebDAV 用户名'), { target: { value: 'alice' } });
    fireEvent.change(screen.getByLabelText('认证密码或 Secret Key'), { target: { value: 'dav-token-123' } });
    fireEvent.change(screen.getByLabelText('远端同步加密口令'), { target: { value: 'SyncPass#2026' } });

    fireEvent.click(screen.getByRole('button', { name: /保存同步配置/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.workspace.syncConfig.save', expect.objectContaining({
        config: expect.objectContaining({
          mode: 'webdav',
          webdavUrl: 'https://dav.example.com/team/',
          webdavUser: 'alice',
        }),
        authSecret: 'dav-token-123',
        passphrase: 'SyncPass#2026',
      }));
    });
    // Ensure NO secret fields or raw gitDir ever leaked inside params.config
    const saveCall = call.mock.calls.find(([m]) => m === 'db.workspace.syncConfig.save')?.[1] as { config: Record<string, unknown> };
    expect(saveCall.config.authSecret).toBeUndefined();
    expect(saveCall.config.passphrase).toBeUndefined();
    expect(saveCall.config.password).toBeUndefined();
    expect(saveCall.config.gitDir).toBeUndefined();

    // 2. Switch to git_dir, pick directory via dbGitSyncDir, save (consumes dirToken), verify config.gitDir is absent
    fireEvent.change(screen.getByLabelText('团队协同同步方式'), { target: { value: 'git_dir' } });
    fireEvent.click(screen.getByRole('button', { name: /选择 Git 同步目录/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', { purpose: 'dbGitSyncDir' });
    });

    fireEvent.click(screen.getByRole('button', { name: /保存同步配置/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.workspace.syncConfig.save', expect.objectContaining({
        dirToken: 'tok-dbGitSyncDir',
      }));
    });
    const gitSaveCalls = call.mock.calls.filter(([m]) => m === 'db.workspace.syncConfig.save');
    const firstGitSave = gitSaveCalls[gitSaveCalls.length - 1]?.[1] as { config: Record<string, unknown>; dirToken?: string };
    expect(firstGitSave.config.gitDir).toBeUndefined();
    expect(await screen.findByText('/team/sync-repo')).toBeTruthy();

    // Saving again without re-picking directory omits both config.gitDir and dirToken (Go retains saved gitDir)
    fireEvent.click(screen.getByRole('button', { name: /保存同步配置/ }));
    await waitFor(() => {
      expect(call.mock.calls.filter(([m]) => m === 'db.workspace.syncConfig.save')).toHaveLength(3);
    });
    const secondGitSave = call.mock.calls.filter(([m]) => m === 'db.workspace.syncConfig.save')[2]?.[1] as { config: Record<string, unknown>; dirToken?: string };
    expect(secondGitSave.config.gitDir).toBeUndefined();
    expect(secondGitSave.dirToken).toBeUndefined();

    fireEvent.click(screen.getByRole('button', { name: /拉取 \(pull\)/ }));
    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.workspace.syncRun', {
        direction: 'pull',
        conflictPolicy: 'skip',
        confirmed: true,
      });
    });
    expect(await screen.findByText('connections.json')).toBeTruthy();
    expect(onWorkspaceChanged).toHaveBeenCalledTimes(1);
  });
});

describe('Phase 5 Full Entry Unlock, Explorer ES Linkage, Settings & Catalog Integration', () => {
  it('unlocks all 16 engines, Explorer ES click -> DbEsPane, all menu actions -> DbWorkspaceSyncPane with ZERO roadmap placeholders', async () => {
    const { api } = createMockBridge();

    const { rerender } = render(
      <DatabaseWorkspace
        api={api}
        hosts={[hostOps]}
        visible
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onFocusHostOverview={vi.fn()}
      />,
    );

    // 1. New Connection dropdown shows all 16 engines grouped by 4 categories
    fireEvent.click(screen.getByRole('button', { name: '新建连接' }));
    const connMenu = await screen.findByRole('menu', { name: '按引擎新建连接' });
    expect(within(connMenu).getByRole('menuitem', { name: 'ClickHouse' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: 'Elasticsearch' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: 'TiDB' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: 'OceanBase (MySQL)' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: 'KingbaseES (人大金仓)' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: 'openGauss' })).toBeTruthy();
    expect(within(connMenu).getByRole('menuitem', { name: '达梦 DM8' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '新建连接' }));

    // 2. Clicking ES connection in Explorer opens DbEsPane directly
    const explorer = screen.getByRole('complementary', { name: '数据库对象资源管理器' });
    const esNode = await within(explorer).findByText('日志检索 ES 集群');
    fireEvent.click(esNode);
    expect(await screen.findByLabelText('Elasticsearch 轻量化控制台')).toBeTruthy();

    // 3. Native menu actions route directly to DbWorkspaceSyncPane (no roadmap placeholder!)
    for (const [idx, action] of (['export_workspace', 'import_connections', 'import_workspace', 'export_connections'] as const).entries()) {
      rerender(
        <DatabaseWorkspace
          api={api}
          hosts={[hostOps]}
          visible
          request={{ kind: 'menu_action', action, nonce: idx + 1 }}
          onOpenHostTerminal={vi.fn()}
          onOpenHostFiles={vi.fn()}
          onFocusHostOverview={vi.fn()}
        />,
      );
      expect(await screen.findByLabelText('工作区协同与同步工作台')).toBeTruthy();
      expect(screen.queryByText(/规划）/)).toBeNull();
      expect(screen.queryByText(/待启用/)).toBeNull();
    }

    // 4. Profiles sidebar tab shows real Workspace Sync links and zero roadmap placeholders
    fireEvent.click(within(explorer).getByRole('tab', { name: '方案' }));
    expect(await within(explorer).findByText('加密工作区包 (.rdws)')).toBeTruthy();
    expect(within(explorer).queryByText(/后续阶段路线图/)).toBeNull();
  }, 20_000);

  it('wires SettingsWorkspace shortcut card and CatalogRow one-click connect for Elasticsearch', async () => {
    const { api } = createMockBridge();
    const onOpenSync = vi.fn();

    render(
      <SettingsWorkspace
        api={api}
        onTheme={() => {}}
        onOpenDbWorkspaceSync={onOpenSync}
      />,
    );

    expect(await screen.findByText('数据库工作区协同与同步')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /加密工作区 \(\.rdws\)/ }));
    expect(onOpenSync).toHaveBeenCalledWith('rdws');
    fireEvent.click(screen.getByRole('button', { name: /导入 Navicat \(\.ncx\)/ }));
    expect(onOpenSync).toHaveBeenCalledWith('ncx');
    fireEvent.click(screen.getByRole('button', { name: /团队同步配置/ }));
    expect(onOpenSync).toHaveBeenCalledWith('sync');

    cleanup();

    // CatalogRow renders 连库管理 button when Elasticsearch is detected installed on host
    const esApp: AppEntry = {
      id: 'elasticsearch',
      label: 'Elasticsearch',
      description: '分布式搜索引擎',
      category: 'search',
      versions: ['8.15.2'],
      params: [],
      platforms: ['ubuntu'],
      supportsOnline: false,
    };
    const esTask: Task = {
      id: 'task-es-1',
      kind: 'detect',
      hostId: hostOps.id,
      appId: 'elasticsearch',
      version: '8.15.2',
      state: 'succeeded',
      stage: 'done',
      percent: 100,
      message: '已安装',
      createdAt: '2026-12-16T00:00:00Z',
      updatedAt: '2026-12-16T00:00:00Z',
      seq: 1,
      result: { installed: true, running: true, version: '8.15.2', port: 9200 },
    };
    const onConnectDb = vi.fn();
    render(
      <Catalog
        catalog={[esApp]}
        host={hostOps}
        tasks={[esTask]}
        ready
        loading={false}
        error=""
        onOperate={vi.fn()}
        onResources={vi.fn()}
        onConnectDb={onConnectDb}
      />,
    );

    const connectBtn = screen.getByRole('button', { name: '连库管理 Elasticsearch' });
    fireEvent.click(connectBtn);
    expect(onConnectDb).toHaveBeenCalledWith(esApp, esTask);
  });
});
