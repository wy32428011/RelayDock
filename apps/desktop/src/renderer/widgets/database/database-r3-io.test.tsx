import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  DbBackupRecord,
  DbConnection,
  DbJobSummary,
  Host,
} from '@relaydock/protocol';
import {
  BackupRestoreModal,
  ExportWizardModal,
  ImportWizardModal,
} from './import-export-wizard';
import { SqlJobModal } from './modals';

const hostA: Host = {
  id: 'host-r3-1',
  name: '数据节点主机',
  address: '10.20.0.10',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:r3-io-host',
  credentialReady: true,
};

const pgConn: DbConnection = {
  id: 'conn-r3-pg',
  name: '核心 PostgreSQL',
  engine: 'postgresql',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 5432,
  databaseName: 'shop',
  username: 'postgres',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const mongoConn: DbConnection = {
  id: 'conn-r3-mongo',
  name: '行为日志 MongoDB',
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
  host: '127.0.0.1',
  port: 6379,
  username: '',
  authMode: 'password',
  passwordSet: false,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  options: { redis: { db: 3, keySeparator: ':' } },
  sortOrder: 2,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const esConn: DbConnection = {
  id: 'conn-r3-es',
  name: '检索 Elasticsearch',
  engine: 'elasticsearch',
  envTag: 'dev',
  readOnly: false,
  safeMode: true,
  host: '127.0.0.1',
  port: 9200,
  username: 'elastic',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 3,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const sampleJob: DbJobSummary = {
  id: 'job-r3-1',
  kind: 'import',
  targetConnectionId: pgConn.id,
  state: 'running',
  stage: 'importing',
  percent: 10,
  message: '执行中',
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
  seq: 1,
};

const sampleBackups: DbBackupRecord[] = [
  {
    id: 'bk-r3-new',
    connectionId: pgConn.id,
    databaseName: 'shop',
    format: 'sql',
    storagePath: '/managed/db_backups/shop_new.sql',
    sizeBytes: 102400,
    comment: '最新备份',
    createdAt: '2026-12-16T08:00:00Z',
  },
  {
    id: 'bk-r3-old-1',
    connectionId: pgConn.id,
    databaseName: 'shop',
    format: 'sql',
    storagePath: '/managed/db_backups/shop_old_1.sql',
    sizeBytes: 512000,
    comment: '旧备份1',
    createdAt: '2026-11-01T08:00:00Z',
  },
  {
    id: 'bk-r3-old-2',
    connectionId: pgConn.id,
    databaseName: 'shop',
    format: 'sql',
    storagePath: '/managed/db_backups/shop_old_2.sql',
    sizeBytes: 536576,
    comment: '旧备份2',
    createdAt: '2026-10-01T08:00:00Z',
  },
];

function createMockBridge(overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {}) {
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.profile.list': return { profiles: [] };
      case 'db.backup.list': return { backups: sampleBackups };
      case 'db.meta.listObjects':
        if (params.kind === 'collection') {
          return { items: [{ kind: 'collection', name: 'events' }, { kind: 'collection', name: 'sessions' }] };
        }
        return {
          items: [
            { kind: 'table', name: 'users' },
            { kind: 'table', name: 'orders' },
            { kind: 'table', name: 'products' },
          ],
        };
      case 'db.job.start': return { jobId: 'job-r3-1', job: sampleJob };
      case 'db.job.validate': return { ok: true, summary: '预检通过' };
      default: return {};
    }
  });
  const api: Bridge = {
    call: call as unknown as Bridge['call'],
    subscribe: () => () => {},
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

afterEach(cleanup);

describe('Wave R3 高速导入导出向导与备份保留策略测试', () => {
  it('ImportWizardModal：固定宽度列标尺展示 sampleLines 并带 fixedWidths 重新解析与提交', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-fixed-1', name: 'ledger.txt' }),
      'db.import.inspectFile': (params) => ({
        format: (params.format as string) || 'fixed_width',
        detectedEncoding: 'UTF-8',
        sampleLines: [
          '0001  Alice     120.50',
          '0002  Bob       88.00 ',
        ],
        columns: [
          { index: 0, name: 'col_1', inferredType: 'string', nullable: false, suggestedSqlType: 'VARCHAR(16)' },
          { index: 1, name: 'col_2', inferredType: 'string', nullable: true, suggestedSqlType: 'VARCHAR(32)' },
        ],
        sampleRows: [['0001', 'Alice'], ['0002', 'Bob']],
        totalSampled: 2,
      }),
    });

    render(<ImportWizardModal api={api} connections={[pgConn]} defaultConnectionId={pgConn.id} onCancel={() => {}} onStarted={() => {}} />);

    // Confirm all 5 new non-SQL formats exist
    const fmtSelect = screen.getByLabelText<HTMLSelectElement>('导入文件格式');
    const fmtOptions = Array.from(fmtSelect.options).map((o) => o.value);
    expect(fmtOptions).toEqual(expect.arrayContaining(['fixed_width', 'markdown', 'yaml', 'bson', 'resp']));
    expect(fmtOptions).not.toContain('sql');

    // Switch to fixed_width and pick file
    fireEvent.change(fmtSelect, { target: { value: 'fixed_width' } });
    fireEvent.click(screen.getByRole('button', { name: '选择导入文件' }));

    expect(await screen.findByLabelText('固定宽度原始样本行预览')).toBeTruthy();
    expect(screen.getByText(/Alice/)).toBeTruthy();

    // Edit column widths: change col 1 to 6, col 2 to 10, delete col 3, add a new col 4 (default 12)
    fireEvent.change(screen.getByLabelText('第 1 列宽度'), { target: { value: '6' } });
    fireEvent.change(screen.getByLabelText('第 2 列宽度'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: '删除第 3 列宽' }));
    fireEvent.click(screen.getByRole('button', { name: '添加列宽' }));

    fireEvent.click(screen.getByRole('button', { name: '按当前列宽重新解析' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.import.inspectFile', expect.objectContaining({
      fileToken: 'tok-fixed-1',
      format: 'fixed_width',
      fixedWidths: [6, 10, 12],
    })));

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      sourceToken: 'tok-fixed-1',
      importOptions: expect.objectContaining({
        format: 'fixed_width',
        fixedWidths: [6, 10, 12],
      }),
    })));
  });

  it('ImportWizardModal：Excel 多工作表批量导入映射 sheetMappings[] 与跳过未勾选工作表', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-xlsx-multi', name: 'report.xlsx' }),
      'db.import.inspectFile': () => ({
        format: 'xlsx',
        detectedEncoding: 'UTF-8',
        sheets: ['Users', 'Orders', 'Notes'],
        selectedSheet: 'Users',
        columns: [
          { index: 0, name: 'id', inferredType: 'int', nullable: false, suggestedSqlType: 'BIGINT' },
        ],
        sampleRows: [[1]],
        totalSampled: 1,
      }),
    });

    render(<ImportWizardModal api={api} connections={[pgConn]} defaultConnectionId={pgConn.id} onCancel={() => {}} onStarted={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: '选择导入文件' }));
    const multiToggle = await screen.findByLabelText('多工作表批量导入');
    fireEvent.click(multiToggle);

    // Edit target table for Orders, disable Notes
    fireEvent.change(screen.getByLabelText('工作表 Orders 目标表名'), { target: { value: 't_orders_2026' } });
    fireEvent.click(screen.getByLabelText('启用工作表 Notes'));

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      sourceToken: 'tok-xlsx-multi',
      importOptions: expect.objectContaining({
        format: 'xlsx',
        sheetMappings: [
          expect.objectContaining({ sheet: 'Users', targetTable: 'Users', createTable: true }),
          expect.objectContaining({ sheet: 'Orders', targetTable: 't_orders_2026', createTable: true }),
        ],
      }),
    })));
  });

  it('ImportWizardModal：Excel 多工作表取消单个工作表自动建表时省略顶层 createTable', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-xlsx-no-create', name: 'multi.xlsx' }),
      'db.import.inspectFile': () => ({
        format: 'xlsx',
        detectedEncoding: 'UTF-8',
        sheets: ['Users', 'Orders'],
        selectedSheet: 'Users',
        columns: [
          { index: 0, name: 'id', inferredType: 'int', nullable: false, suggestedSqlType: 'BIGINT' },
        ],
        sampleRows: [[1]],
        totalSampled: 1,
      }),
    });

    render(<ImportWizardModal api={api} connections={[pgConn]} defaultConnectionId={pgConn.id} onCancel={() => {}} onStarted={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: '选择导入文件' }));
    const multiToggle = await screen.findByLabelText('多工作表批量导入');
    fireEvent.click(multiToggle);

    const ordersCreateChk = screen.getByLabelText<HTMLInputElement>('工作表 Orders 自动建表');
    expect(ordersCreateChk.checked).toBe(true);
    fireEvent.click(ordersCreateChk);
    expect(ordersCreateChk.checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      sourceToken: 'tok-xlsx-no-create',
    })));

    const startCall = call.mock.calls.find(([method]) => method === 'db.job.start');
    expect(startCall).toBeDefined();
    const spec = startCall?.[1] as {
      importOptions?: {
        createTable?: boolean;
        sheetMappings?: Array<{ sheet: string; targetTable: string; createTable?: boolean }>;
      };
    };
    expect(spec.importOptions?.createTable).toBeUndefined();
    expect(Object.hasOwn(spec.importOptions ?? {}, 'createTable')).toBe(false);
    expect(spec.importOptions?.sheetMappings).toEqual([
      expect.objectContaining({ sheet: 'Users', targetTable: 'Users', createTable: true }),
      expect.objectContaining({ sheet: 'Orders', targetTable: 'Orders', createTable: false }),
    ]);
  });

  it('ImportWizardModal：replace / insert_ignore、高速批量通道 useBulkFastPath 与错误行独立导出 errorOutputToken 双写', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': (params) => {
        if (params.purpose === 'dbDataImport') return { token: 'tok-csv-in', name: 'items.csv' };
        if (params.purpose === 'dbDataExport') return { token: 'tok-err-csv', name: 'import-errors.csv' };
        return { token: 'tok-other', name: 'other.dat' };
      },
      'db.import.inspectFile': () => ({
        format: 'csv',
        detectedEncoding: 'UTF-8',
        columns: [{ index: 0, name: 'id', inferredType: 'int', nullable: false, suggestedSqlType: 'BIGINT' }],
        sampleRows: [[1]],
        totalSampled: 1,
      }),
    });

    render(<ImportWizardModal api={api} connections={[pgConn]} defaultConnectionId={pgConn.id} onCancel={() => {}} onStarted={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: '选择导入文件' }));
    await screen.findByText(/已推断 1 列/);

    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));

    const writeSelect = screen.getByLabelText<HTMLSelectElement>('导入写入模式');
    const writeValues = Array.from(writeSelect.options).map((o) => o.value);
    expect(writeValues).toEqual(expect.arrayContaining(['replace', 'insert_ignore']));

    fireEvent.change(writeSelect, { target: { value: 'replace' } });
    fireEvent.click(screen.getByLabelText('启用高速批量写入通道'));
    fireEvent.click(screen.getByLabelText(/遇单行错误继续导入后续记录/));

    fireEvent.click(screen.getByRole('button', { name: '选择错误行导出文件…' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.pick', {
      purpose: 'dbDataExport',
      defaultName: 'import-errors.csv',
    }));
    expect(await screen.findByText('import-errors.csv')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      sourceToken: 'tok-csv-in',
      errorOutputToken: 'tok-err-csv',
      continueOnError: true,
      importOptions: expect.objectContaining({
        writeMode: 'replace',
        useBulkFastPath: true,
        continueOnError: true,
        errorOutputToken: 'tok-err-csv',
      }),
    })));

    // Also verify insert_ignore selection works
    fireEvent.change(writeSelect, { target: { value: 'insert_ignore' } });
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      importOptions: expect.objectContaining({ writeMode: 'insert_ignore' }),
    })));
  });

  it('ImportWizardModal 与 ExportWizardModal：解锁 MongoDB / Redis / Elasticsearch NoSQL 连接并传递专属参数', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': (params) => {
        if (params.purpose === 'dbDataImport') return { token: 'tok-nosql-in', name: 'dump.json' };
        return { token: 'tok-nosql-out', name: 'dump.resp' };
      },
      'db.import.inspectFile': () => ({
        format: 'json',
        detectedEncoding: 'UTF-8',
        columns: [{ index: 0, name: 'k', inferredType: 'string', nullable: false }],
        sampleRows: [['v']],
        totalSampled: 1,
      }),
    });

    // 1. Import to MongoDB -> Redis -> ES (relational prioritized first in dropdown)
    render(
      <ImportWizardModal
        api={api}
        connections={[mongoConn, esConn, pgConn, redisConn]}
        defaultConnectionId={mongoConn.id}
        onCancel={() => {}}
        onStarted={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '选择导入文件' }));
    await screen.findByText('dump.json');
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));

    const connSelect = screen.getByLabelText<HTMLSelectElement>('导入目标连接');
    expect(Array.from(connSelect.options).map((o) => o.value)).toEqual([pgConn.id, mongoConn.id, esConn.id, redisConn.id]);

    // MongoDB collection input
    fireEvent.change(screen.getByLabelText('目标 MongoDB 集合'), { target: { value: 'user_events' } });
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      targetConnectionId: mongoConn.id,
      importOptions: expect.objectContaining({ mongoCollection: 'user_events' }),
    })));

    // Switch to Redis -> defaults format to resp/json and shows redisDb
    fireEvent.click(screen.getByRole('button', { name: '上一步' }));
    fireEvent.change(screen.getByLabelText('导入目标连接'), { target: { value: redisConn.id } });
    const redisDbInput = screen.getByLabelText<HTMLInputElement>('目标 Redis DB');
    expect(redisDbInput.value).toBe('3');
    fireEvent.change(redisDbInput, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      targetConnectionId: redisConn.id,
      importOptions: expect.objectContaining({ redisDb: 5 }),
    })));

    // Switch to Elasticsearch -> shows esIndex
    fireEvent.click(screen.getByRole('button', { name: '上一步' }));
    fireEvent.change(screen.getByLabelText('导入目标连接'), { target: { value: esConn.id } });
    fireEvent.change(screen.getByLabelText('目标 Elasticsearch 索引'), { target: { value: 'app-logs-2026' } });
    fireEvent.click(screen.getByRole('button', { name: '下一步' }));
    fireEvent.click(screen.getByRole('button', { name: '开始导入' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'import',
      targetConnectionId: esConn.id,
      importOptions: expect.objectContaining({ esIndex: 'app-logs-2026' }),
    })));
    cleanup();

    // 2. Export from Redis (default format resp + redisDb + redisPattern), MongoDB, Elasticsearch
    render(
      <ExportWizardModal
        api={api}
        connections={[mongoConn, esConn, pgConn, redisConn]}
        defaultConnectionId={redisConn.id}
        onCancel={() => {}}
        onStarted={() => {}}
      />,
    );
    expect(screen.getByLabelText<HTMLSelectElement>('导出格式').value).toBe('resp');
    fireEvent.change(screen.getByLabelText('导出 Redis DB'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('导出 Redis 键模式'), { target: { value: 'session:*' } });
    fireEvent.click(screen.getByRole('button', { name: '选择导出文件' }));
    await screen.findByText('dump.resp');
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'export',
      sourceConnectionId: redisConn.id,
      exportOptions: expect.objectContaining({
        format: 'resp',
        redisDb: 2,
        redisPattern: 'session:*',
      }),
    })));

    // Switch export source to MongoDB
    fireEvent.change(screen.getByLabelText('导出源连接'), { target: { value: mongoConn.id } });
    fireEvent.change(screen.getByLabelText('导出 MongoDB 集合'), { target: { value: 'events' } });
    fireEvent.change(screen.getByLabelText('导出格式'), { target: { value: 'bson' } });
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'export',
      sourceConnectionId: mongoConn.id,
      exportOptions: expect.objectContaining({ format: 'bson', mongoCollection: 'events' }),
    })));

    // Switch export source to Elasticsearch
    fireEvent.change(screen.getByLabelText('导出源连接'), { target: { value: esConn.id } });
    fireEvent.change(screen.getByLabelText('导出 Elasticsearch 索引'), { target: { value: 'metrics-idx' } });
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'export',
      sourceConnectionId: esConn.id,
      exportOptions: expect.objectContaining({ esIndex: 'metrics-idx' }),
    })));
  });

  it('ExportWizardModal：SQL 导出 sqlWriteMode、多表 Excel multiSheetWorkbook 与定宽导出 fixedWidths', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-exp-1', name: 'out.xlsx' }),
    });

    render(<ExportWizardModal api={api} connections={[pgConn]} defaultConnectionId={pgConn.id} onCancel={() => {}} onStarted={() => {}} />);

    // Wait for available tables chips and select 2 tables
    const usersChk = await screen.findByLabelText('users');
    const ordersChk = screen.getByLabelText('orders');
    fireEvent.click(usersChk);
    fireEvent.click(ordersChk);

    // 1. Multi-sheet xlsx (default enabled)
    fireEvent.change(screen.getByLabelText('导出格式'), { target: { value: 'xlsx' } });
    const multiSheetChk = screen.getByLabelText<HTMLInputElement>('多表合并为单 Excel 多工作表');
    expect(multiSheetChk.checked).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: '选择导出文件' }));
    await screen.findByText('out.xlsx');
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'export',
      exportOptions: expect.objectContaining({
        format: 'xlsx',
        tables: ['users', 'orders'],
        multiSheetWorkbook: true,
      }),
    })));

    // 2. SQL export with sqlWriteMode = replace and insert_ignore
    const exportFmtSelect = screen.getByLabelText<HTMLSelectElement>('导出格式');
    expect(Array.from(exportFmtSelect.options).map((o) => o.value)).toEqual(
      expect.arrayContaining(['fixed_width', 'markdown', 'yaml', 'bson', 'resp']),
    );
    fireEvent.change(exportFmtSelect, { target: { value: 'sql' } });
    fireEvent.change(screen.getByLabelText('SQL 写入语句模式'), { target: { value: 'replace' } });
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'export',
      exportOptions: expect.objectContaining({
        format: 'sql',
        sqlWriteMode: 'replace',
      }),
    })));
    fireEvent.change(screen.getByLabelText('SQL 写入语句模式'), { target: { value: 'insert_ignore' } });
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'export',
      exportOptions: expect.objectContaining({
        format: 'sql',
        sqlWriteMode: 'insert_ignore',
      }),
    })));

    // 3. fixed_width export with fixedWidths
    fireEvent.change(exportFmtSelect, { target: { value: 'fixed_width' } });
    fireEvent.change(screen.getByLabelText('导出固定列宽'), { target: { value: '8, 16, 24' } });
    fireEvent.click(screen.getByRole('button', { name: '开始导出' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'export',
      exportOptions: expect.objectContaining({
        format: 'fixed_width',
        fixedWidths: [8, 16, 24],
      }),
    })));
  });

  it('SqlJobModal (dump_sql) 与 BackupRestoreModal：全对象转储勾选与备份保留策略 db.backup.prune 预览+二次确认清理', async () => {
    const onBackupsChanged = vi.fn();
    const { api, call } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-dump-1', name: 'full_dump.sql' }),
      'db.backup.prune': (params) => ({
        prunedCount: 2,
        freedBytes: 1048576,
        prunedIds: ['bk-r3-old-1', 'bk-r3-old-2'],
        dryRun: Boolean(params.dryRun),
      }),
    });

    // 1. SqlJobModal dump_sql full-object checkboxes
    render(
      <SqlJobModal
        api={api}
        mode="dump_sql"
        connections={[pgConn]}
        hosts={[hostA]}
        defaultConnectionId={pgConn.id}
        initialToken="tok-dump-1"
        initialPickedName="full_dump.sql"
        onCancel={() => {}}
        onStarted={() => {}}
      />,
    );
    fireEvent.click(screen.getByLabelText('转储包含事件')); // toggle off includeEvents
    fireEvent.click(screen.getByRole('button', { name: '开始转储' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'dump_sql',
      options: expect.objectContaining({
        includeData: true,
        includeViews: true,
        includeRoutines: true,
        includeTriggers: true,
        includeEvents: false,
        includeSequences: true,
      }),
      backupOptions: expect.objectContaining({
        includeViews: true,
        includeRoutines: true,
        includeTriggers: true,
        includeEvents: false,
        includeSequences: true,
      }),
    })));
    cleanup();

    // 2. BackupRestoreModal: backup tab object checkboxes + retentionMaxCount/Days + db.backup.prune preview & confirmed prune
    render(
      <BackupRestoreModal
        api={api}
        connections={[pgConn]}
        hosts={[hostA]}
        defaultConnectionId={pgConn.id}
        defaultDatabase="shop"
        initialTab="backup"
        onBackupsChanged={onBackupsChanged}
        onCancel={() => {}}
        onStarted={() => {}}
      />,
    );

    fireEvent.click(screen.getByLabelText('包含触发器')); // toggle off includeTriggers
    fireEvent.change(screen.getByLabelText('最多保留份数'), { target: { value: '5' } });
    fireEvent.change(screen.getByLabelText('最多保留天数'), { target: { value: '30' } });

    fireEvent.click(screen.getByRole('button', { name: '开始备份' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.job.start', expect.objectContaining({
      kind: 'backup',
      backupOptions: expect.objectContaining({
        includeViews: true,
        includeRoutines: true,
        includeTriggers: false,
        includeEvents: true,
        includeSequences: true,
        retentionMaxCount: 5,
        retentionMaxDays: 30,
      }),
    })));

    // Switch to restore/manager tab and verify prune preview + secondary confirmation + execution
    fireEvent.click(screen.getByRole('tab', { name: /备份列表与还原/ }));
    await screen.findByText('最新备份');

    fireEvent.click(screen.getByRole('button', { name: '预览清理' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.backup.prune', {
      connectionId: pgConn.id,
      databaseName: 'shop',
      keepCount: 5,
      keepDays: 30,
      dryRun: true,
      deleteFiles: true,
    }));

    expect(await screen.findByText(/将清理 2 份旧备份/)).toBeTruthy();
    expect(screen.getByText(/1\.0 MiB/)).toBeTruthy();

    const pruneNowBtn = screen.getByRole<HTMLButtonElement>('button', { name: '立即清理旧备份' });
    expect(pruneNowBtn.disabled).toBe(true);

    fireEvent.click(screen.getByLabelText('确认清理旧备份'));
    expect(pruneNowBtn.disabled).toBe(false);

    fireEvent.click(pruneNowBtn);
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.backup.prune', {
      connectionId: pgConn.id,
      databaseName: 'shop',
      keepCount: 5,
      keepDays: 30,
      dryRun: false,
      deleteFiles: true,
    }));
    expect(await screen.findByText(/已完成旧备份清理：共清理 2 份旧备份/)).toBeTruthy();
    expect(onBackupsChanged).toHaveBeenCalledWith(pgConn.id, 'shop');
  });
});
