import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbMonitorAlertRule,
  Host,
} from '@relaydock/protocol';
import { DbServerMonitorPane, Sparkline } from './monitor';
import { DbUserAdminPane } from './user-admin';

const hostOps: Host = {
  id: 'host-r4-1',
  name: '生产监控节点',
  address: '10.30.0.10',
  port: 22,
  username: 'ops',
  group: '生产',
  auth: 'password',
  os: 'ubuntu',
  osVersion: '24.04',
  arch: 'amd64',
  fingerprint: 'SHA256:r4-host-fp',
  credentialReady: true,
};

function makeConn(overrides: Partial<DbConnection> & Pick<DbConnection, 'id' | 'name'>): DbConnection {
  return {
    engine: 'mysql',
    envTag: 'prod',
    readOnly: false,
    safeMode: true,
    host: '10.30.0.10',
    port: 3306,
    databaseName: 'shop',
    username: 'admin_ops',
    authMode: 'password',
    passwordSet: true,
    credentialReady: true,
    transportMode: 'relaydock_host',
    sshHostId: hostOps.id,
    tlsMode: 'required',
    sortOrder: 0,
    createdAt: '2026-12-16T00:00:00Z',
    updatedAt: '2026-12-16T00:00:00Z',
    ...overrides,
  };
}

const primaryConn = makeConn({ id: 'conn-primary', name: '主库 MySQL', envTag: 'prod' });
const replicaAConn = makeConn({ id: 'conn-rep-a', name: '从库 A', envTag: 'staging', host: '10.30.0.11', sortOrder: 1 });
const replicaBConn = makeConn({ id: 'conn-rep-b', name: '从库 B', envTag: 'test', host: '10.30.0.12', sortOrder: 2 });
const pgConn = makeConn({ id: 'conn-pg', name: '分析 PG', engine: 'postgresql', envTag: 'dev', host: '10.30.0.13', port: 5432, databaseName: 'analytics', sortOrder: 3 });
const extraConn = makeConn({ id: 'conn-extra', name: '备库 C', envTag: 'dev', host: '10.30.0.14', sortOrder: 4 });
const readOnlyConn = makeConn({ id: 'conn-ro', name: '只读审计库', envTag: 'prod', readOnly: true, host: '10.30.0.15', sortOrder: 5 });

function createMockBridge(
  overrides: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {},
) {
  const listeners = new Set<(event: CoreEvent) => void>();
  let subSeq = 0;

  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (Object.hasOwn(overrides, method)) return await overrides[method](params);
    switch (method) {
      case 'db.monitor.subscribe': {
        subSeq += 1;
        const connId = String(params.connectionId ?? '');
        return {
          subscriptionId: `sub-${connId}-${subSeq}`,
          sessionId: `sess-${connId}-${subSeq}`,
          intervalMs: Number(params.intervalMs ?? 3000),
          capabilities: {
            realtimeMetrics: true,
            processList: true,
            killQuery: true,
            killConnection: true,
            variables: true,
            locks: true,
          },
        };
      }
      case 'db.monitor.unsubscribe':
        return { unsubscribed: true };
      case 'db.monitor.variables':
        return {
          configPathHint: '/etc/mysql/my.cnf',
          variables: [
            { name: 'max_connections', value: '500', defaultValue: '151', category: 'connection', dynamic: true, description: '最大并发连接数' },
            { name: 'innodb_buffer_pool_size', value: '1073741824', defaultValue: '134217728', category: 'memory', dynamic: true, description: 'InnoDB 缓冲池大小' },
          ],
        };
      case 'db.monitor.processList':
        return { collectedAt: '2026-12-16T06:00:00Z', processes: [] };
      case 'db.monitor.locks':
        return { collectedAt: '2026-12-16T06:00:00Z', locks: [] };
      case 'db.monitor.slowQueries':
        return { source: 'performance_schema', collectedAt: '2026-12-16T06:00:00Z', items: [] };
      case 'db.monitor.alertRule.list':
        return [];
      case 'db.meta.listObjects':
        if (params.kind === 'database') {
          return {
            items: [
              { kind: 'database', name: 'shop' },
              { kind: 'database', name: 'billing' },
            ],
          };
        }
        if (params.kind === 'table') {
          return {
            items: [
              { kind: 'table', name: 'users', database: String(params.database ?? 'shop') },
              { kind: 'table', name: 'orders', database: String(params.database ?? 'shop') },
            ],
          };
        }
        return { items: [] };
      case 'db.meta.inspectObject':
        return {
          database: String(params.database ?? 'shop'),
          name: String(params.name ?? 'users'),
          kind: 'table',
          columns: [
            { name: 'id', type: 'bigint', nullable: false, primaryKey: true, autoIncrement: true },
            { name: 'email', type: 'varchar(128)', nullable: false },
            { name: 'phone', type: 'varchar(32)', nullable: true },
          ],
          primaryKey: ['id'],
          indexes: [],
          foreignKeys: [],
          checks: [],
          triggers: [],
        };
      case 'db.admin.listUsers':
        return {
          engine: 'mysql',
          users: [
            { name: 'app_user', host: '%', kind: 'user', locked: false },
            { name: 'bi_reader', host: '10.0.%', kind: 'user', locked: false },
          ],
        };
      case 'db.admin.listRoles':
        return { engine: 'mysql', roles: [{ name: 'role_analyst', kind: 'role' }] };
      case 'db.admin.inspectGrants':
        return {
          principal: { name: String(params.principalName ?? 'app_user'), host: '%', kind: 'user', locked: false },
          grants: [{ scope: 'database', database: 'shop', privileges: ['SELECT'] }],
          availablePrivileges: ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'REFERENCES'],
        };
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
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Wave R4 服务器监控完全体（monitor.tsx）', () => {
  it('支持可选 connections 兜底及多实例同屏对比（最多 +3 个、并行订阅、取消勾选与卸载自动退订）', async () => {
    const { api: emptyApi } = createMockBridge();
    const { unmount: unmountEmpty } = render(
      <DbServerMonitorPane
        api={emptyApi}
        hosts={[]}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
      />,
    );
    expect(screen.getByText('暂无可监控的数据库连接')).toBeTruthy();
    unmountEmpty();

    const { api, call, emit } = createMockBridge();
    const { unmount } = render(
      <DbServerMonitorPane
        api={api}
        connections={[primaryConn, replicaAConn, replicaBConn, pgConn, extraConn]}
        hosts={[hostOps]}
        defaultConnectionId={primaryConn.id}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.subscribe', { connectionId: primaryConn.id, intervalMs: 3000 }),
    );

    // 勾选 3 个对比实例（从库 A、从库 B、分析 PG），第 4 个备库 C 必须自动禁用
    fireEvent.click(screen.getByLabelText(`对比实例 ${replicaAConn.name}`));
    fireEvent.click(screen.getByLabelText(`对比实例 ${replicaBConn.name}`));
    fireEvent.click(screen.getByLabelText(`对比实例 ${pgConn.name}`));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.monitor.subscribe', { connectionId: replicaAConn.id, intervalMs: 3000 });
      expect(call).toHaveBeenCalledWith('db.monitor.subscribe', { connectionId: replicaBConn.id, intervalMs: 3000 });
      expect(call).toHaveBeenCalledWith('db.monitor.subscribe', { connectionId: pgConn.id, intervalMs: 3000 });
    });

    const extraCheckbox = screen.getByLabelText(`对比实例 ${extraConn.name}`) as HTMLInputElement;
    expect(extraCheckbox.disabled).toBe(true);
    expect(screen.getByText('已选 3 / 3 个对比连接')).toBeTruthy();

    // 推送主实例与对比实例的实时指标，验证 .db-mon-compare-grid 展示全部 5 项 KPI
    const compareGrid = document.querySelector('.db-mon-compare-grid');
    expect(compareGrid).not.toBeNull();

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.metrics',
        seq: 1,
        data: {
          subscriptionId: 'sub-conn-primary-1',
          connectionId: primaryConn.id,
          engine: 'mysql',
          collectedAt: '2026-12-16T06:00:01Z',
          connectionsActive: 42,
          connectionsMax: 500,
          qps: 1280.4,
          tps: 210.0,
          cacheHitRatio: 0.994,
          replicationLagSec: 0,
          memoryUsedBytes: 512 * 1024 * 1024,
        },
      });
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.metrics',
        seq: 2,
        data: {
          subscriptionId: 'sub-conn-rep-a-2',
          connectionId: replicaAConn.id,
          engine: 'mysql',
          collectedAt: '2026-12-16T06:00:01Z',
          connectionsActive: 19,
          connectionsMax: 500,
          qps: 645.2,
          cacheHitRatio: 0.981,
          replicationLagSec: 3,
          memoryUsedBytes: 256 * 1024 * 1024,
        },
      });
    });

    const repACard = compareGrid!.querySelector(`[data-compare-conn="${replicaAConn.id}"]`) as HTMLElement;
    expect(repACard).not.toBeNull();
    expect(within(repACard).getByText('645.2')).toBeTruthy();
    expect(within(repACard).getByText('98.1%')).toBeTruthy();
    expect(within(repACard).getByText('3 s')).toBeTruthy();
    expect(within(repACard).getByText('256.0 MiB')).toBeTruthy();

    // 取消勾选从库 B，验证立即触发 db.monitor.unsubscribe 且第 4 个备库 C 解锁可选
    fireEvent.click(screen.getByLabelText(`对比实例 ${replicaBConn.name}`));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.unsubscribe', {
        subscriptionId: 'sub-conn-rep-b-3',
        sessionId: 'sess-conn-rep-b-3',
      }),
    );
    expect(extraCheckbox.disabled).toBe(false);

    // 卸载组件时，主实例与剩余所有对比实例（从库 A、分析 PG）均自动退订
    unmount();
    expect(call).toHaveBeenCalledWith('db.monitor.unsubscribe', {
      subscriptionId: 'sub-conn-primary-1',
      sessionId: 'sess-conn-primary-1',
    });
    expect(call).toHaveBeenCalledWith('db.monitor.unsubscribe', {
      subscriptionId: 'sub-conn-rep-a-2',
      sessionId: 'sess-conn-rep-a-2',
    });
    expect(call).toHaveBeenCalledWith('db.monitor.unsubscribe', {
      subscriptionId: 'sub-conn-pg-4',
      sessionId: 'sess-conn-pg-4',
    });
  });

  it('告警阈值规则 CRUD（list/save/delete）与 db.monitor.alert 实时事件横幅和历史展示', async () => {
    const existingRule: DbMonitorAlertRule = {
      id: 'rule-existing-1',
      name: '主从复制延迟告警',
      connectionId: primaryConn.id,
      metric: 'replication_lag_sec',
      operator: '>=',
      threshold: 10,
      enabled: true,
      cooldownSec: 120,
      desktopNotify: true,
      createdAt: '2026-12-16T05:00:00Z',
      updatedAt: '2026-12-16T05:00:00Z',
    };

    const { api, call, emit } = createMockBridge({
      'db.monitor.alertRule.list': () => [existingRule],
      'db.monitor.alertRule.save': (draft) => ({
        id: String(draft.id ?? 'rule-new-2'),
        name: String(draft.name),
        ...(draft.connectionId ? { connectionId: String(draft.connectionId) } : {}),
        metric: draft.metric,
        operator: draft.operator,
        threshold: Number(draft.threshold),
        enabled: draft.enabled !== false,
        cooldownSec: Number(draft.cooldownSec ?? 300),
        desktopNotify: draft.desktopNotify !== false,
        ...(draft.webhookUrl ? { webhookUrl: String(draft.webhookUrl) } : {}),
        createdAt: '2026-12-16T06:00:00Z',
        updatedAt: '2026-12-16T06:00:00Z',
      }),
      'db.monitor.alertRule.delete': () => ({ ok: true }),
    });
    const onLog = vi.fn();

    render(
      <DbServerMonitorPane
        api={api}
        connections={[primaryConn]}
        hosts={[hostOps]}
        defaultConnectionId={primaryConn.id}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
        onLog={onLog}
      />,
    );

    // 切换至「告警规则」子页签并校验 list 调用与列表渲染
    fireEvent.click(screen.getByRole('tab', { name: /告警规则/ }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.alertRule.list', { connectionId: primaryConn.id }),
    );

    const rulesList = document.querySelector('.db-alert-rules-list');
    expect(rulesList).not.toBeNull();
    expect(within(rulesList as HTMLElement).getByText('主从复制延迟告警')).toBeTruthy();

    // 非法 Webhook 拦截
    fireEvent.change(screen.getByLabelText('告警规则名称'), { target: { value: '高 QPS 峰值告警' } });
    fireEvent.change(screen.getByLabelText('告警 Webhook 地址'), { target: { value: 'ftp://invalid.example/hook' } });
    fireEvent.click(screen.getByRole('button', { name: /保存告警规则/ }));
    expect(screen.getByRole('alert').textContent).toContain('Webhook');
    expect(call.mock.calls.some(([m]) => m === 'db.monitor.alertRule.save')).toBe(false);

    // 填入合法配置（全局范围、QPS > 2000、冷却 60 秒、占位 Webhook）并保存
    fireEvent.change(screen.getByLabelText('告警适用范围'), { target: { value: 'global' } });
    fireEvent.change(screen.getByLabelText('告警监控指标'), { target: { value: 'qps' } });
    fireEvent.change(screen.getByLabelText('告警比较运算符'), { target: { value: '>' } });
    fireEvent.change(screen.getByLabelText('告警阈值'), { target: { value: '2000' } });
    fireEvent.change(screen.getByLabelText('告警冷却秒数'), { target: { value: '60' } });
    fireEvent.change(screen.getByLabelText('告警 Webhook 地址'), { target: { value: 'https://alerts.example.invalid/hook' } });
    fireEvent.click(screen.getByRole('button', { name: /保存告警规则/ }));

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.alertRule.save', {
        name: '高 QPS 峰值告警',
        metric: 'qps',
        operator: '>',
        threshold: 2000,
        enabled: true,
        cooldownSec: 60,
        desktopNotify: true,
        webhookUrl: 'https://alerts.example.invalid/hook',
      }),
    );
    await waitFor(() => expect(screen.getByText('高 QPS 峰值告警')).toBeTruthy());

    // 停用既有规则（调用 save 更新 enabled: false）
    fireEvent.click(screen.getByRole('button', { name: '停用规则 主从复制延迟告警' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.alertRule.save', expect.objectContaining({
        id: existingRule.id,
        enabled: false,
      })),
    );

    // 删除新规则（调用 delete）
    fireEvent.click(screen.getByRole('button', { name: '删除规则 高 QPS 峰值告警' }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.alertRule.delete', { id: 'rule-new-2' }),
    );
    await waitFor(() => expect(screen.queryByText('高 QPS 峰值告警')).toBeNull());

    // 推送 db.monitor.alert 实时事件，验证实时横幅与日志回调
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.alert',
        seq: 10,
        data: {
          ruleId: existingRule.id,
          ruleName: existingRule.name,
          connectionId: primaryConn.id,
          metric: 'replication_lag_sec',
          value: 45,
          threshold: 10,
          operator: '>=',
          message: '从库同步延迟已达 45 秒',
          triggeredAt: '2026-12-16T06:12:00Z',
        },
      });
    });

    const alertBanner = screen.getByLabelText('实时告警通知横幅');
    expect(within(alertBanner).getByText('主从复制延迟告警')).toBeTruthy();
    expect(within(alertBanner).getByText('从库同步延迟已达 45 秒')).toBeTruthy();
    expect(onLog).toHaveBeenCalledWith('warn', primaryConn.name, expect.stringContaining('主从复制延迟告警'));
    expect(call).toHaveBeenCalledWith('notify.show', {
      title: '监控告警：主从复制延迟告警',
      body: '从库同步延迟已达 45 秒',
    });
  });

  it('收到 db.monitor.alert 时按规则 desktopNotify 精准触发或跳过 notify.show（无需先切到告警页签）', async () => {
    const notifyOnRule: DbMonitorAlertRule = {
      id: 'rule-notify-on',
      name: '连接池过载',
      connectionId: primaryConn.id,
      metric: 'connections_usage_pct',
      operator: '>=',
      threshold: 85,
      enabled: true,
      cooldownSec: 60,
      desktopNotify: true,
      createdAt: '2026-12-16T05:00:00Z',
      updatedAt: '2026-12-16T05:00:00Z',
    };
    const notifyOffRule: DbMonitorAlertRule = {
      id: 'rule-notify-off',
      name: '慢查询静默观察',
      connectionId: primaryConn.id,
      metric: 'slow_queries',
      operator: '>',
      threshold: 20,
      enabled: true,
      cooldownSec: 60,
      desktopNotify: false,
      createdAt: '2026-12-16T05:01:00Z',
      updatedAt: '2026-12-16T05:01:00Z',
    };

    const { api, call, emit } = createMockBridge({
      'db.monitor.alertRule.list': () => [notifyOnRule, notifyOffRule],
      'notify.show': () => ({ shown: true }),
    });

    render(
      <DbServerMonitorPane
        api={api}
        connections={[primaryConn]}
        hosts={[hostOps]}
        defaultConnectionId={primaryConn.id}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
      />,
    );

    // 停留在默认「实时仪表盘」页签，等待静默预取告警规则完成
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.alertRule.list', { connectionId: primaryConn.id }),
    );
    await waitFor(() => expect(screen.getByRole('tab', { name: /告警规则 \(2\)/ })).toBeTruthy());

    // 1. desktopNotify: false 的规则触发告警 -> 展示横幅但不调用 notify.show
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.alert',
        seq: 20,
        data: {
          ruleId: notifyOffRule.id,
          ruleName: notifyOffRule.name,
          connectionId: primaryConn.id,
          metric: 'slow_queries',
          value: 35,
          threshold: 20,
          operator: '>',
          message: '慢查询累计达 35 条',
          triggeredAt: '2026-12-16T06:20:00Z',
        },
      });
    });

    expect(screen.getByLabelText('实时告警通知横幅').textContent).toContain('慢查询静默观察');
    expect(call.mock.calls.filter(([m]) => m === 'notify.show')).toHaveLength(0);

    // 2. desktopNotify: true 的规则触发告警 -> 严格以 { title, body } 调用 notify.show
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.alert',
        seq: 21,
        data: {
          ruleId: notifyOnRule.id,
          ruleName: notifyOnRule.name,
          connectionId: primaryConn.id,
          metric: 'connections_usage_pct',
          value: 92,
          threshold: 85,
          operator: '>=',
          message: '连接池使用率已达 92%',
          triggeredAt: '2026-12-16T06:21:00Z',
        },
      });
    });

    const notifyCalls = call.mock.calls.filter(([m]) => m === 'notify.show');
    expect(notifyCalls).toHaveLength(1);
    const notifyPayload = notifyCalls[0]?.[1] as Record<string, unknown>;
    expect(Object.keys(notifyPayload).sort()).toEqual(['body', 'title']);
    expect(notifyPayload).toEqual({
      title: '监控告警：连接池过载',
      body: '连接池使用率已达 92%',
    });
  });

  it('系统变量支持动态调参（db.monitor.setVariable 确认弹窗与结果回显），且只读连接禁用调参按钮', async () => {
    const { api, call } = createMockBridge({
      'db.monitor.setVariable': (p) => ({
        ok: true,
        name: String(p.name),
        previousValue: '500',
        newValue: String(p.value),
        executedSql: `SET PERSIST ${String(p.name)} = ${String(p.value)}`,
        warnings: ['已写入 mysqld-auto.cnf'],
      }),
    });

    render(
      <DbServerMonitorPane
        api={api}
        connections={[primaryConn, readOnlyConn]}
        hosts={[hostOps]}
        defaultConnectionId={primaryConn.id}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /系统变量/ }));
    await waitFor(() => expect(screen.getByText('max_connections')).toBeTruthy());

    // 点击动态调参按钮
    const tuneBtn = screen.getByRole('button', { name: '动态调参 max_connections' }) as HTMLButtonElement;
    expect(tuneBtn.disabled).toBe(false);
    fireEvent.click(tuneBtn);

    // 生产环境警示 + 未勾选确认时按钮禁用
    expect(screen.getByText(/当前目标为生产环境连接/)).toBeTruthy();
    const confirmBtn = screen.getByRole('button', { name: /确认应用调参/ }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);

    // 修改新值、作用域、持久化并勾选确认
    fireEvent.change(screen.getByLabelText('新参数值'), { target: { value: '1000' } });
    fireEvent.change(screen.getByLabelText('参数作用域'), { target: { value: 'global' } });
    fireEvent.click(screen.getByLabelText('持久化参数配置'));
    fireEvent.click(screen.getByLabelText('确认动态修改服务器参数'));
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.monitor.setVariable', {
        connectionId: primaryConn.id,
        name: 'max_connections',
        value: '1000',
        scope: 'global',
        persist: true,
        confirmed: true,
      }),
    );

    // 验证执行 SQL 与旧值 -> 新值展示
    const resultBox = await screen.findByLabelText('最近动态调参执行结果');
    expect(resultBox.textContent).toContain('SET PERSIST max_connections = 1000');
    expect(resultBox.textContent).toContain('500');
    expect(resultBox.textContent).toContain('1000');
    expect(resultBox.textContent).toContain('已写入 mysqld-auto.cnf');

    // 切换至只读连接，验证动态调参按钮禁用
    fireEvent.change(screen.getByLabelText('选择监控数据库连接'), { target: { value: readOnlyConn.id } });
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.variables', { connectionId: readOnlyConn.id }));
    const roTuneBtn = await screen.findByRole('button', { name: '动态调参 max_connections' }) as HTMLButtonElement;
    expect(roTuneBtn.disabled).toBe(true);
  });

  it('SVG Sparkline 支持悬停 Tooltip（.db-mon-tooltip）且工具栏支持零凭据导出监控快照', async () => {
    const { api, call, emit } = createMockBridge({
      'dialog.pick': () => ({ token: 'tok-snap-export-1', name: 'monitor-snapshot.json' }),
      'dialog.export': () => ({ ok: true }),
    });

    // 独立验证 Sparkline 导出的悬停与离开交互
    const { unmount: unmountSpark } = render(
      <Sparkline
        title="测试吞吐"
        unit="/s"
        timestamps={['2026-12-16T06:00:01Z', '2026-12-16T06:00:04Z']}
        series={[{ label: 'QPS', color: 'var(--accent)', values: [120, 350.5] }]}
      />,
    );
    const standaloneSvg = screen.getByRole('img', { name: '测试吞吐实时折线趋势图' });
    fireEvent.mouseMove(standaloneSvg, { clientX: 350 });
    const standaloneTip = document.querySelector('.db-mon-tooltip');
    expect(standaloneTip).not.toBeNull();
    expect(standaloneTip?.getAttribute('data-timestamp')).toBe('2026-12-16T06:00:04Z');
    expect(standaloneTip?.textContent).toContain('350.5/s');
    fireEvent.mouseLeave(standaloneSvg);
    expect(document.querySelector('.db-mon-tooltip')).toBeNull();
    unmountSpark();

    // 完整监控面板：推送指标 -> 悬停趋势图 -> 导出快照
    render(
      <DbServerMonitorPane
        api={api}
        connections={[primaryConn]}
        hosts={[hostOps]}
        defaultConnectionId={primaryConn.id}
        onOpenHostTerminal={vi.fn()}
        onOpenHostFiles={vi.fn()}
      />,
    );

    await waitFor(() => expect(call).toHaveBeenCalledWith('db.monitor.subscribe', expect.any(Object)));

    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.metrics',
        seq: 1,
        data: {
          subscriptionId: 'sub-conn-primary-1',
          connectionId: primaryConn.id,
          engine: 'mysql',
          collectedAt: '2026-12-16T06:10:00Z',
          connectionsActive: 15,
          qps: 310,
          tps: 55,
          cacheHitRatio: 0.99,
          memoryUsedBytes: 128 * 1024 * 1024,
        },
      });
      emit({
        v: 1,
        type: 'event',
        topic: 'db.monitor.metrics',
        seq: 2,
        data: {
          subscriptionId: 'sub-conn-primary-1',
          connectionId: primaryConn.id,
          engine: 'mysql',
          collectedAt: '2026-12-16T06:10:03Z',
          connectionsActive: 28,
          qps: 488.5,
          tps: 92,
          cacheHitRatio: 0.995,
          memoryUsedBytes: 192 * 1024 * 1024,
        },
      });
    });

    const qpsSvg = screen.getByRole('img', { name: 'QPS / TPS 吞吐趋势实时折线趋势图' });
    fireEvent.mouseMove(qpsSvg, { clientX: 350 });
    const tooltip = document.querySelector('.db-mon-tooltip');
    expect(tooltip).not.toBeNull();
    expect(tooltip?.getAttribute('data-timestamp')).toBe('2026-12-16T06:10:03Z');
    expect(tooltip?.textContent).toContain('488.5');
    fireEvent.mouseLeave(qpsSvg);
    expect(document.querySelector('.db-mon-tooltip')).toBeNull();

    // 导出监控快照
    fireEvent.click(screen.getByRole('button', { name: /导出监控快照/ }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'export',
        defaultName: 'monitor-snapshot.json',
      }),
    );
    await waitFor(() => expect(call).toHaveBeenCalledWith('dialog.export', expect.objectContaining({
      token: 'tok-snap-export-1',
    })));

    const exportCall = call.mock.calls.find(([m]) => m === 'dialog.export');
    const exportedText = String((exportCall?.[1] as { text?: string })?.text ?? '');
    const parsed = JSON.parse(exportedText) as {
      connection: Record<string, unknown>;
      latestMetric: { qps: number };
      metricsHistory: unknown[];
      variables: Array<{ name: string }>;
    };
    expect(parsed.connection.id).toBe(primaryConn.id);
    expect(parsed.latestMetric.qps).toBe(488.5);
    expect(parsed.metricsHistory).toHaveLength(2);
    expect(parsed.variables.some((v) => v.name === 'max_connections')).toBe(true);
    // 零凭据校验
    expect('password' in parsed.connection).toBe(false);
    expect('username' in parsed.connection).toBe(false);
    expect(exportedText).not.toContain('passwordSet');
  });
});

describe('Wave R4 用户与权限管理完全体（user-admin.tsx）', () => {
  it('支持元数据驱动库/表/列下拉（含 * 兜底）与列级权限勾选矩阵（.db-priv-matrix）聚合预览和应用', async () => {
    const { api, call } = createMockBridge({
      'db.admin.previewGrantDDL': () => ({
        statements: ["GRANT SELECT (id, email), UPDATE (id, email) ON `shop`.`users` TO 'app_user'@'%'"],
        warnings: [],
        destructive: false,
      }),
      'db.admin.applyGrantDDL': () => ({
        applied: 1,
        summary: '已应用列级权限变更',
        elapsedMs: 14,
      }),
    });

    render(
      <DbUserAdminPane
        api={api}
        connections={[primaryConn]}
        defaultConnectionId={primaryConn.id}
      />,
    );

    // 验证挂载即加载真实库列表
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.meta.listObjects', { connectionId: primaryConn.id, kind: 'database' }),
    );
    const dbSelect = await screen.findByLabelText('选择目标数据库') as HTMLSelectElement;
    expect(within(dbSelect).getByRole('option', { name: '*（全部数据库）' })).toBeTruthy();
    expect(within(dbSelect).getByRole('option', { name: 'shop' })).toBeTruthy();
    expect(within(dbSelect).getByRole('option', { name: 'billing' })).toBeTruthy();

    // 选择数据库 shop 并切换作用域为 column，触发加载表列表
    fireEvent.change(dbSelect, { target: { value: 'shop' } });
    fireEvent.change(screen.getByLabelText('权限作用域'), { target: { value: 'column' } });

    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.meta.listObjects', {
        connectionId: primaryConn.id,
        database: 'shop',
        kind: 'table',
      }),
    );

    const objSelect = await screen.findByLabelText('选择目标对象') as HTMLSelectElement;
    expect(within(objSelect).getByRole('option', { name: '*（全部对象）' })).toBeTruthy();
    expect(within(objSelect).getByRole('option', { name: 'users' })).toBeTruthy();

    // 选择表 users，触发 db.meta.inspectObject 并渲染 .db-priv-matrix
    fireEvent.change(objSelect, { target: { value: 'users' } });
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.meta.inspectObject', {
        connectionId: primaryConn.id,
        database: 'shop',
        kind: 'table',
        name: 'users',
      }),
    );

    const matrix = document.querySelector('.db-priv-matrix') as HTMLElement;
    expect(matrix).not.toBeNull();
    await waitFor(() => expect(within(matrix).getByLabelText('id SELECT')).toBeTruthy());

    // 勾选 id SELECT、email UPDATE 以及验证按列全选与取消
    fireEvent.click(within(matrix).getByLabelText('id SELECT'));
    fireEvent.click(within(matrix).getByLabelText('email UPDATE'));

    // 点击按权限全选 REFERENCES 再取消以验证批量勾选逻辑
    fireEvent.click(within(matrix).getByLabelText('按权限全选 REFERENCES'));
    expect((within(matrix).getByLabelText('phone REFERENCES') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(matrix).getByLabelText('按权限全选 REFERENCES'));
    expect((within(matrix).getByLabelText('phone REFERENCES') as HTMLInputElement).checked).toBe(false);

    // 预览授予 DDL 并确认聚合生成精确的 columns[] + privileges[]
    fireEvent.click(screen.getByRole('button', { name: /预览授予 DDL/ }));
    await waitFor(() => expect(screen.getByLabelText('脱敏权限 DDL 预览')).toBeTruthy());

    const previewCall = call.mock.calls.find(([m]) => m === 'db.admin.previewGrantDDL');
    expect(previewCall?.[1]).toMatchObject({
      connectionId: primaryConn.id,
      change: {
        action: 'grant',
        principalName: 'app_user',
        host: '%',
        principalKind: 'user',
        scope: 'column',
        database: 'shop',
        objectName: 'users',
        columns: ['id', 'email'],
        privileges: ['SELECT', 'UPDATE'],
      },
    });

    // 确认应用变更
    fireEvent.click(screen.getByRole('button', { name: /确认应用权限变更/ }));
    await waitFor(() =>
      expect(call).toHaveBeenCalledWith('db.admin.applyGrantDDL', expect.objectContaining({
        connectionId: primaryConn.id,
        confirmed: true,
        change: expect.objectContaining({
          scope: 'column',
          columns: ['id', 'email'],
          privileges: ['SELECT', 'UPDATE'],
        }),
      })),
    );
  });

  it('克隆用户弹窗（.db-clone-user-modal）走 action: clone_user 脱敏预览与顶层密码安全应用，且只读连接禁用', async () => {
    const { api, call } = createMockBridge({
      'db.admin.previewGrantDDL': () => ({
        statements: [
          "CREATE USER 'app_user_v2'@'10.0.%' IDENTIFIED BY '***'",
          "GRANT SELECT ON `shop`.* TO 'app_user_v2'@'10.0.%'",
        ],
        warnings: [],
        destructive: false,
      }),
      'db.admin.applyGrantDDL': () => ({
        applied: 2,
        summary: '已克隆用户 app_user_v2@10.0.% 并复制权限',
        elapsedMs: 18,
      }),
    });
    const onLog = vi.fn();

    render(
      <DbUserAdminPane
        api={api}
        connections={[primaryConn, readOnlyConn]}
        defaultConnectionId={primaryConn.id}
        onLog={onLog}
      />,
    );

    const cloneBtn = await screen.findByRole('button', { name: '克隆用户 (app_user / %)' });
    fireEvent.click(cloneBtn);

    const cloneDialog = document.querySelector('.db-clone-user-modal');
    expect(cloneDialog).not.toBeNull();

    const targetUserInput = screen.getByLabelText('克隆目标用户名') as HTMLInputElement;
    const targetHostInput = screen.getByLabelText('克隆目标主机') as HTMLInputElement;
    const targetPwdInput = screen.getByLabelText('克隆目标密码') as HTMLInputElement;
    const copyGrantsBox = screen.getByLabelText('同时克隆全部权限') as HTMLInputElement;

    expect(targetUserInput.value).toBe('app_user_copy');
    expect(targetHostInput.value).toBe('%');
    expect(targetPwdInput.type).toBe('password');
    expect(targetPwdInput.autocomplete).toBe('new-password');
    expect(copyGrantsBox.checked).toBe(true);

    fireEvent.change(targetUserInput, { target: { value: 'app_user_v2' } });
    fireEvent.change(targetHostInput, { target: { value: '10.0.%' } });
    fireEvent.change(targetPwdInput, { target: { value: 'CloneSecret#2026!' } });

    // 先预览克隆 DDL，确认密码绝不进入 previewGrantDDL 或 change 对象
    fireEvent.click(screen.getByRole('button', { name: /下一步：预览克隆 DDL/ }));
    await waitFor(() => expect(screen.getByLabelText('脱敏权限 DDL 预览')).toBeTruthy());

    const previewCall = call.mock.calls.find(([m]) => m === 'db.admin.previewGrantDDL');
    expect(previewCall).toBeTruthy();
    expect(JSON.stringify(previewCall?.[1])).not.toContain('CloneSecret#2026!');
    expect(previewCall?.[1]).toMatchObject({
      connectionId: primaryConn.id,
      change: {
        action: 'clone_user',
        principalName: 'app_user_v2',
        host: '10.0.%',
        principalKind: 'user',
        sourceUser: 'app_user',
        sourceHost: '%',
        copyGrants: true,
        hasPassword: true,
      },
    });
    expect('password' in (previewCall?.[1] as { change: Record<string, unknown> }).change).toBe(false);
    expect(screen.getByLabelText('脱敏权限 DDL 预览').textContent).toContain("'***'");

    // 确认应用：密码仅在顶层传递且带 confirmed: true，日志绝不包含密码
    fireEvent.click(screen.getByRole('button', { name: /确认应用权限变更/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('db.admin.applyGrantDDL', expect.any(Object)));

    const applyCall = call.mock.calls.find(([m]) => m === 'db.admin.applyGrantDDL');
    const applyParams = applyCall?.[1] as {
      connectionId: string;
      password?: string;
      confirmed?: boolean;
      change: Record<string, unknown>;
    };
    expect(applyParams.connectionId).toBe(primaryConn.id);
    expect(applyParams.password).toBe('CloneSecret#2026!');
    expect(applyParams.confirmed).toBe(true);
    expect(applyParams.change).toMatchObject({
      action: 'clone_user',
      principalName: 'app_user_v2',
      host: '10.0.%',
      sourceUser: 'app_user',
      sourceHost: '%',
      copyGrants: true,
      hasPassword: true,
    });
    expect('password' in applyParams.change).toBe(false);
    expect(JSON.stringify(onLog.mock.calls)).not.toContain('CloneSecret#2026!');

    // 切换至只读连接，验证克隆用户按钮禁用
    fireEvent.change(screen.getByLabelText('选择权限管理数据库连接'), { target: { value: readOnlyConn.id } });
    const roCloneBtn = await screen.findByRole('button', { name: '克隆用户 (app_user / %)' }) as HTMLButtonElement;
    expect(roCloneBtn.disabled).toBe(true);
  });
});
