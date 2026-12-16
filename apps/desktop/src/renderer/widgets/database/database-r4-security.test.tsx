import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge,
  CoreEvent,
  DbConnection,
  DbGroup,
  DbWorkspaceExportNcxResult,
  DbWorkspaceSyncConfig,
  Host,
  SecurityLockStatus,
  Settings,
  WindowDetachedInitEventData,
} from '@relaydock/protocol';
import { App } from '../../App';
import {
  buildDetachedTabPayload,
  buildTabFromDetachedPayload,
  DatabaseWorkspace,
} from './index';
import { ShortcutsModal } from './modals';
import { SecurityLockOverlay, SecurityLockSettingsModal } from './security-lock-modal';
import {
  DB_SHORTCUTS_STORAGE_KEY,
  findShortcutConflicts,
  formatKeyCombo,
  getDefaultShortcuts,
  getShortcutConflictMap,
  isValidShortcutCombo,
  loadShortcuts,
  matchesShortcut,
  resetShortcuts,
  saveShortcuts,
} from './shortcuts';
import { DB_SESSION_STORAGE_KEY, useDbStore } from './store';
import { DB_ADMIN_ACTION_LABELS, DB_BI_CHART_TYPE_LABELS, DEFAULT_DRIVER_CATALOG } from './utils';
import { DbWorkspaceSyncPane } from './workspace-sync';

const sampleHost: Host = {
  id: 'host-r4-1',
  name: '华北数据库节点',
  address: '10.30.0.12',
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

const sampleGroup: DbGroup = {
  id: 'grp-r4-1',
  name: '核心业务集群',
  sortOrder: 0,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
};

const mysqlConn: DbConnection = {
  id: 'conn-r4-mysql',
  name: '订单主库 MySQL',
  engine: 'mysql',
  envTag: 'prod',
  readOnly: false,
  safeMode: true,
  host: '10.30.0.12',
  port: 3306,
  databaseName: 'shop',
  username: 'admin',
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
  id: 'conn-r4-pg',
  name: '分析从库 PostgreSQL',
  engine: 'postgresql',
  envTag: 'test',
  readOnly: true,
  safeMode: true,
  host: '10.30.0.18',
  port: 5432,
  databaseName: 'analytics',
  username: 'analyst',
  authMode: 'password',
  passwordSet: true,
  credentialReady: true,
  transportMode: 'direct',
  tlsMode: 'disabled',
  sortOrder: 1,
  createdAt: '2026-12-16T00:00:00Z',
  updatedAt: '2026-12-16T00:00:00Z',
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
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (overrides[method]) return overrides[method](params);
    switch (method) {
      case 'core.status':
        return { ready: true, platform: 'linux', arch: 'amd64', version: '1.0.0' };
      case 'update.status':
        return { status: 'idle' };
      case 'settings.get':
        return defaultSettings;
      case 'host.list':
        return [sampleHost];
      case 'catalog.list':
      case 'operation.list':
        return [];
      case 'db.driver.catalog':
        return { drivers: DEFAULT_DRIVER_CATALOG };
      case 'db.group.list':
        return [sampleGroup];
      case 'db.connection.list':
        return [mysqlConn, pgConn];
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
      case 'db.workspace.syncConfig.get':
        return { config: defaultSyncConfig };
      case 'security.lock.status':
        return {
          configured: false,
          locked: false,
          idleTimeoutMin: 0,
          failedAttempts: 0,
        } satisfies SecurityLockStatus;
      case 'security.lock.lock':
        return { locked: true, clearedSessionSecrets: 2 };
      case 'security.lock.unlock':
        return { unlocked: true };
      case 'window.openDetached':
        return { windowId: 7, opened: true };
      case 'dialog.pick': {
        const purpose = String(params.purpose ?? 'export');
        const defaultName = String(params.defaultName ?? 'file.out');
        return { token: `tok-${purpose}`, name: defaultName };
      }
      case 'db.monitor.subscribe':
        return {
          subscriptionId: `sub-${String(params.connectionId ?? '1')}`,
          sessionId: `sess-mon-${String(params.connectionId ?? '1')}`,
          capabilities: {
            metrics: true,
            processes: true,
            locks: true,
            variables: true,
            slowQueries: true,
            killSession: true,
          },
        };
      case 'db.monitor.unsubscribe':
        return { unsubscribed: true };
      case 'db.monitor.alertRule.list':
        return { rules: [] };
      case 'db.meta.completionIndex':
        return { tables: [], views: [], functions: [], keywords: [] };
      default:
        return {};
    }
  });

  const subscribe = vi.fn((listener: (event: CoreEvent) => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });

  const emit = (event: CoreEvent) => {
    for (const listener of [...listeners]) {
      listener(event);
    }
  };

  return {
    api: { call, subscribe } as unknown as Bridge,
    call,
    subscribe,
    emit,
  };
}

function resetDbStore() {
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
    globalSearchSnapshots: {},
    sidebarOpen: true,
    sidebarWidth: 280,
    sidebarTab: 'connections',
    inspectorOpen: true,
    rightInspectorOpen: false,
    rightInspectorWidth: 320,
    overviewViewMode: 'details',
    searchQuery: '',
    onlineOnly: false,
    hostFilterId: undefined,
    expandedNodes: {},
    treeObjects: {},
    treeLoading: {},
    selectedNode: undefined,
    inspectedObject: undefined,
    tabs: [],
    activeTabId: undefined,
    secondaryTabId: undefined,
    splitMode: 'single',
    focusedPane: 'primary',
    bottomDockOpen: false,
    bottomDockHeight: 220,
    bottomTab: 'messages',
    messages: [],
  });
}

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
  if (typeof HTMLDialogElement !== 'undefined') {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  }
});

beforeEach(() => {
  window.localStorage.clear();
  resetDbStore();
  document.title = 'RelayDock';
});

afterEach(() => {
  vi.useRealTimers();
  cleanup();
});

describe('Wave R4 标签文案补齐（utils.ts）', () => {
  it('补齐 clone_user 与 4 种新 BI 图表简体中文标签', () => {
    expect(DB_ADMIN_ACTION_LABELS.clone_user).toBe('克隆用户');
    expect(DB_BI_CHART_TYPE_LABELS.boxplot).toBe('箱线图');
    expect(DB_BI_CHART_TYPE_LABELS.bubble).toBe('气泡图');
    expect(DB_BI_CHART_TYPE_LABELS.gauge).toBe('仪表盘');
    expect(DB_BI_CHART_TYPE_LABELS.combo).toBe('双Y轴组合图');
  });
});

describe('Wave R4 Navicat .ncx 导出与 Navicat 11/12+ 解码说明', () => {
  it('展示 Navicat 11 (Blowfish) 与 12+ (AES-128-CBC) 说明，执行 dialog.pick(dbConnExport) -> db.workspace.exportNcx 全链路', async () => {
    const exportRes: DbWorkspaceExportNcxResult = {
      exportedCount: 1,
      bytesWritten: 2048,
      warnings: ['分析从库 PostgreSQL 未启用密码导出'],
    };
    const { api, call } = createMockBridge({
      'db.workspace.exportNcx': () => exportRes,
    });

    render(
      <DbWorkspaceSyncPane
        api={api}
        groups={[sampleGroup]}
        connections={[mysqlConn, pgConn]}
        initialSection="ncx"
      />,
    );

    // Import description clarifies both Navicat 11 Blowfish & Navicat 12+ AES-128-CBC support
    expect(screen.getByText(/Navicat 11（Blowfish）与 Navicat 12\+（AES-128-CBC）密码解密/)).toBeTruthy();

    const exportCard = screen.getByLabelText('导出为 Navicat .ncx 连接文件');
    const includePwdCheckbox = within(exportCard).getByLabelText('导出包含 Navicat 加密密码') as HTMLInputElement;
    expect(includePwdCheckbox.checked).toBe(false);
    expect(within(exportCard).queryByText(/固定密钥算法加密密码/)).toBeNull();

    // Toggling includeEncryptedPasswords reveals security warning notice
    fireEvent.click(includePwdCheckbox);
    expect(includePwdCheckbox.checked).toBe(true);
    expect(within(exportCard).getByText(/固定密钥算法加密密码/)).toBeTruthy();

    // Deselect pgConn so only mysqlConn is exported
    fireEvent.click(within(exportCard).getByLabelText(`选择导出连接 ${pgConn.name}`));
    expect(within(exportCard).getByText('已选 1 / 2 条连接')).toBeTruthy();

    // Select Navicat 11 Blowfish format
    fireEvent.change(within(exportCard).getByLabelText('Navicat 兼容格式版本'), {
      target: { value: '11' },
    });

    fireEvent.click(within(exportCard).getByRole('button', { name: /导出为 \.ncx 文件 \(1\)/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'dbConnExport',
        defaultName: 'relaydock-connections.ncx',
      });
      expect(call).toHaveBeenCalledWith('db.workspace.exportNcx', {
        outputToken: 'tok-dbConnExport',
        connectionIds: [mysqlConn.id],
        includeEncryptedPasswords: true,
        navicatVersion: '11',
      });
    });

    expect(await within(exportCard).findByText('导出 1 条连接')).toBeTruthy();
    expect(within(exportCard).getByText('2.0 KiB')).toBeTruthy();
    expect(within(exportCard).getByText(/分析从库 PostgreSQL 未启用密码导出/)).toBeTruthy();
  });

  it('用户取消文件保存对话框时不调用 db.workspace.exportNcx', async () => {
    const { api, call } = createMockBridge({
      'dialog.pick': () => null,
    });

    render(
      <DbWorkspaceSyncPane
        api={api}
        groups={[sampleGroup]}
        connections={[mysqlConn]}
        initialSection="ncx"
      />,
    );

    const exportCard = screen.getByLabelText('导出为 Navicat .ncx 连接文件');
    fireEvent.click(within(exportCard).getByRole('button', { name: /导出为 \.ncx 文件 \(1\)/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('dialog.pick', {
        purpose: 'dbConnExport',
        defaultName: 'relaydock-connections.ncx',
      });
    });
    expect(call).not.toHaveBeenCalledWith('db.workspace.exportNcx', expect.anything());
  });
});

describe('Wave R4 自定义快捷键编辑器（shortcuts.ts + modals.tsx + index.tsx）', () => {
  it('shortcuts.ts 支持持久化、校验、按键匹配、冲突检测与单条/全部重置，且绝不存凭据', () => {
    const defaults = getDefaultShortcuts();
    expect(defaults.new_query).toBe('Ctrl+N');
    expect(defaults.lock_workspace).toBe('Ctrl+Shift+L');
    expect(loadShortcuts()).toEqual(defaults);

    expect(formatKeyCombo({ key: 'k', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe('Ctrl+K');
    expect(formatKeyCombo({ key: 'l', ctrlKey: false, metaKey: true, altKey: false, shiftKey: true })).toBe('Ctrl+Shift+L');
    expect(formatKeyCombo({ key: 'F6', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false })).toBe('F6');
    expect(formatKeyCombo({ key: 'Control', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false })).toBe('');

    expect(isValidShortcutCombo('Ctrl+N')).toBe(true);
    expect(isValidShortcutCombo('Alt+B')).toBe(true);
    expect(isValidShortcutCombo('F6')).toBe(true);
    expect(isValidShortcutCombo('A')).toBe(false);
    expect(isValidShortcutCombo('Escape')).toBe(false);

    expect(matchesShortcut({ key: 'b', ctrlKey: false, metaKey: false, altKey: true, shiftKey: false }, 'Alt+B')).toBe(true);

    expect(saveShortcuts({ ...defaults, new_query: 'Alt+Q', toggle_sidebar: 'Alt+Q' })).toBe(true);
    const rawStored = window.localStorage.getItem(DB_SHORTCUTS_STORAGE_KEY);
    expect(rawStored).toBeTruthy();
    expect(rawStored).not.toContain('password');
    expect(rawStored).not.toContain('secret');

    const loaded = loadShortcuts();
    expect(loaded.new_query).toBe('Alt+Q');
    expect(loaded.toggle_sidebar).toBe('Alt+Q');

    const conflicts = findShortcutConflicts(loaded, 'new_query', 'Alt+Q');
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].actionId).toBe('toggle_sidebar');
    const conflictMap = getShortcutConflictMap(loaded);
    expect(conflictMap.new_query).toHaveLength(1);
    expect(conflictMap.toggle_sidebar).toHaveLength(1);

    // Single action reset
    const afterSingle = resetShortcuts('new_query');
    expect(afterSingle.new_query).toBe('Ctrl+N');
    expect(afterSingle.toggle_sidebar).toBe('Alt+Q');

    // Reset all
    const afterAll = resetShortcuts();
    expect(afterAll).toEqual(defaults);

    // Corrupted JSON gracefully falls back to defaults
    window.localStorage.setItem(DB_SHORTCUTS_STORAGE_KEY, '{broken');
    expect(loadShortcuts()).toEqual(defaults);
  });

  it('ShortcutsModal 支持交互式按键录制、冲突告警、单条恢复默认与全部重置默认', () => {
    const onChangeBindings = vi.fn();
    render(<ShortcutsModal onChangeBindings={onChangeBindings} onCancel={() => {}} />);

    // Enter recording mode for "新建 SQL 查询"
    const newQueryBtn = screen.getByLabelText('录制快捷键：新建 SQL 查询');
    fireEvent.click(newQueryBtn);
    expect(newQueryBtn.textContent).toContain('请按下组合键');

    // Invalid bare key keeps recording and warns
    fireEvent.keyDown(window, { key: 'a' });
    expect(screen.getByText(/请按下带 Ctrl \/ Alt 修饰键/)).toBeTruthy();
    expect(newQueryBtn.textContent).toContain('请按下组合键');

    // Record conflicting combo Ctrl+K (same as 命令面板)
    fireEvent.keyDown(window, { key: 'k', ctrlKey: true });
    expect(screen.getByText(/快捷键冲突告警/)).toBeTruthy();
    expect(screen.getByText(/当前存在 2 项冲突快捷键绑定/)).toBeTruthy();
    expect(onChangeBindings).toHaveBeenLastCalledWith(expect.objectContaining({ new_query: 'Ctrl+K' }));
    expect(loadShortcuts().new_query).toBe('Ctrl+K');

    // Single reset restores only new_query
    const resetNewQueryBtn = screen.getByLabelText('恢复默认：新建 SQL 查询');
    fireEvent.click(resetNewQueryBtn);
    expect(loadShortcuts().new_query).toBe('Ctrl+N');
    expect(screen.queryByText(/当前存在 \d+ 项冲突快捷键绑定/)).toBeNull();

    // Record another custom shortcut then reset all
    const sidebarBtn = screen.getByLabelText('录制快捷键：切换左侧对象树');
    fireEvent.click(sidebarBtn);
    fireEvent.keyDown(window, { key: 'b', altKey: true });
    expect(loadShortcuts().toggle_sidebar).toBe('Alt+B');

    fireEvent.click(screen.getByRole('button', { name: /全部重置默认/ }));
    expect(loadShortcuts().toggle_sidebar).toBe('Ctrl+B');
    expect(screen.getByText(/已将全部工作台快捷键重置为默认配置/)).toBeTruthy();
  });

  it('DatabaseWorkspace 在修改自定义快捷键后实时按新组合键动态触发动作', async () => {
    const { api } = createMockBridge();
    render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    await waitFor(() => expect(useDbStore.getState().connections).toHaveLength(2));
    expect(useDbStore.getState().sidebarOpen).toBe(true);

    // Open shortcuts modal via toolbar button
    fireEvent.click(screen.getByLabelText('自定义快捷键'));
    const recordBtn = await screen.findByLabelText('录制快捷键：切换左侧对象树');
    fireEvent.click(recordBtn);
    fireEvent.keyDown(window, { key: 'b', altKey: true });
    expect(loadShortcuts().toggle_sidebar).toBe('Alt+B');

    // Close modal
    const modal = screen.getByRole('dialog');
    fireEvent.click(within(modal).getByRole('button', { name: '关闭' }));

    // Old default Ctrl+B should no longer toggle sidebar
    fireEvent.keyDown(window, { key: 'b', ctrlKey: true });
    expect(useDbStore.getState().sidebarOpen).toBe(true);

    // New custom Alt+B triggers toggleSidebar dynamically
    fireEvent.keyDown(window, { key: 'b', altKey: true });
    expect(useDbStore.getState().sidebarOpen).toBe(false);
  });
});

describe('Wave R4 应用主密码锁屏、设置与闲置自动锁定', () => {
  it('SecurityLockOverlay 调用 security.lock.unlock、展示失败剩余次数与退避锁定倒计时，且不落盘明文密码', async () => {
    const onUnlocked = vi.fn();
    let attemptCount = 0;
    const { api, call } = createMockBridge({
      'security.lock.unlock': (params) => {
        attemptCount++;
        if (params.password === 'CorrectPass!23') {
          return { unlocked: true };
        }
        if (attemptCount === 1) {
          return { unlocked: false, remainingAttempts: 4 };
        }
        return {
          unlocked: false,
          remainingAttempts: 0,
          lockoutUntil: new Date(Date.now() + 30_000).toISOString(),
        };
      },
    });

    const initialStatus: SecurityLockStatus = {
      configured: true,
      locked: true,
      idleTimeoutMin: 15,
      failedAttempts: 0,
    };

    render(
      <SecurityLockOverlay
        api={api}
        status={initialStatus}
        onUnlocked={onUnlocked}
      />,
    );

    const pwdInput = screen.getByLabelText('应用主密码') as HTMLInputElement;
    const unlockBtn = screen.getByRole('button', { name: /解锁工作台/ });

    // Attempt 1: wrong password -> remaining attempts shown, input cleared
    fireEvent.change(pwdInput, { target: { value: 'WrongSecret99' } });
    fireEvent.click(unlockBtn);

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('security.lock.unlock', { password: 'WrongSecret99' });
    });
    expect(await screen.findByText('剩余尝试次数：4')).toBeTruthy();
    expect(pwdInput.value).toBe('');
    expect(window.localStorage.length).toBe(0);
    expect(onUnlocked).not.toHaveBeenCalled();

    // Attempt 2: triggers lockout countdown
    fireEvent.change(pwdInput, { target: { value: 'WrongAgain88' } });
    fireEvent.click(unlockBtn);

    expect(await screen.findByText(/防暴力破解退避锁定中/)).toBeTruthy();
    expect(pwdInput.disabled).toBe(true);

    // Re-render fresh overlay without lockout and unlock with valid password
    cleanup();
    render(
      <SecurityLockOverlay
        api={api}
        status={initialStatus}
        onUnlocked={onUnlocked}
      />,
    );
    fireEvent.change(screen.getByLabelText('应用主密码'), { target: { value: 'CorrectPass!23' } });
    fireEvent.click(screen.getByRole('button', { name: /解锁工作台/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('security.lock.unlock', { password: 'CorrectPass!23' });
      expect(onUnlocked).toHaveBeenCalledTimes(1);
    });
    expect(window.localStorage.length).toBe(0);
  });

  it('SecurityLockSettingsModal 校验规则并调用 security.lock.configure', async () => {
    const onConfigured = vi.fn();
    const { api, call } = createMockBridge({
      'security.lock.configure': (params) => ({
        configured: Boolean(params.enabled),
        locked: false,
        idleTimeoutMin: Number(params.idleTimeoutMin ?? 0),
        failedAttempts: 0,
      }),
    });

    render(
      <SecurityLockSettingsModal
        api={api}
        status={{ configured: false, locked: false, idleTimeoutMin: 0, failedAttempts: 0 }}
        onCancel={() => {}}
        onConfigured={onConfigured}
      />,
    );

    fireEvent.click(screen.getByLabelText('启用主密码锁屏保护'));

    // Password too short (< 6)
    fireEvent.change(screen.getByLabelText('新主密码'), { target: { value: '12345' } });
    fireEvent.change(screen.getByLabelText('确认新主密码'), { target: { value: '12345' } });
    fireEvent.click(screen.getByRole('button', { name: /保存安全设置/ }));
    expect(await screen.findByText(/主密码长度不能少于 6 位字符/)).toBeTruthy();
    expect(call).not.toHaveBeenCalledWith('security.lock.configure', expect.anything());

    // Valid password + 30 min preset
    fireEvent.change(screen.getByLabelText('新主密码'), { target: { value: 'MasterKey#2026' } });
    fireEvent.change(screen.getByLabelText('确认新主密码'), { target: { value: 'MasterKey#2026' } });
    fireEvent.click(screen.getByRole('button', { name: '30 分钟' }));
    fireEvent.click(screen.getByRole('button', { name: /保存安全设置/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('security.lock.configure', {
        enabled: true,
        newPassword: 'MasterKey#2026',
        idleTimeoutMin: 30,
      });
      expect(onConfigured).toHaveBeenCalledWith({
        configured: true,
        locked: false,
        idleTimeoutMin: 30,
        failedAttempts: 0,
      });
    });
    expect(window.localStorage.length).toBe(0);
  });

  it('DatabaseWorkspace 支持手动锁屏（按钮与快捷键）、锁屏遮罩解锁与闲置超时自动锁定', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const { api, call } = createMockBridge({
      'security.lock.status': () => ({
        configured: true,
        locked: false,
        idleTimeoutMin: 1,
        failedAttempts: 0,
      } satisfies SecurityLockStatus),
      'security.lock.lock': () => ({ locked: true, clearedSessionSecrets: 3 }),
      'security.lock.unlock': () => ({ unlocked: true }),
    });

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    // Flush mount promises (security.lock.status + bootstrap)
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(call).toHaveBeenCalledWith('security.lock.status', {});
    expect(screen.getByLabelText('立即锁屏')).toBeTruthy();

    // Activity at 40s resets idle clock
    await act(async () => {
      vi.advanceTimersByTime(40_000);
    });
    fireEvent.pointerDown(window);
    await act(async () => {
      vi.advanceTimersByTime(40_000);
    });
    expect(call).not.toHaveBeenCalledWith('security.lock.lock', {});

    // Exceed 1 minute idle -> auto-locks via security.lock.lock
    await act(async () => {
      vi.advanceTimersByTime(25_000);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledWith('security.lock.lock', {});
    expect(screen.getByText('RelayDock 工作台已锁定')).toBeTruthy();
    expect(screen.queryByRole('toolbar', { name: '数据库工具栏' })).toBeNull();

    // Unlock restores workspace
    fireEvent.change(screen.getByLabelText('应用主密码'), { target: { value: 'UnlockPass!2026' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /解锁工作台/ }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('toolbar', { name: '数据库工具栏' })).toBeTruthy();

    // Manual lock via shortcut Ctrl+Shift+L
    call.mockClear();
    await act(async () => {
      fireEvent.keyDown(window, { key: 'L', ctrlKey: true, shiftKey: true });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledWith('security.lock.lock', {});
    expect(screen.getByText('RelayDock 工作台已锁定')).toBeTruthy();
  });

  it('DatabaseWorkspace 工具栏「锁屏设置」按钮打开 SecurityLockSettingsModal 并保存配置', async () => {
    const { api, call } = createMockBridge({
      'security.lock.configure': (params) => ({
        configured: Boolean(params.enabled),
        locked: false,
        idleTimeoutMin: Number(params.idleTimeoutMin ?? 0),
        failedAttempts: 0,
      }),
    });

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    await waitFor(() => expect(call).toHaveBeenCalledWith('security.lock.status', {}));
    fireEvent.click(screen.getByLabelText('锁屏设置'));

    expect(await screen.findByText('应用主密码与自动锁屏设置')).toBeTruthy();
    fireEvent.click(screen.getByLabelText('启用主密码锁屏保护'));
    fireEvent.change(screen.getByLabelText('新主密码'), { target: { value: 'SafeVault99' } });
    fireEvent.change(screen.getByLabelText('确认新主密码'), { target: { value: 'SafeVault99' } });
    fireEvent.click(screen.getByRole('button', { name: /保存安全设置/ }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('security.lock.configure', {
        enabled: true,
        newPassword: 'SafeVault99',
        idleTimeoutMin: 15,
      });
    });
    expect(await screen.findByLabelText('立即锁屏')).toBeTruthy();
  });
});

describe('Wave R4 受控多窗口分离与 window.detachedInit 联动', () => {
  it('buildDetachedTabPayload 与 buildTabFromDetachedPayload 无损往返关键标签载荷', () => {
    const queryTab = buildTabFromDetachedPayload(
      {
        windowId: 3,
        title: '订单统计 SQL',
        tabKind: 'query',
        connectionId: mysqlConn.id,
        database: 'shop',
        sql: 'SELECT COUNT(*) FROM orders;',
      },
      1,
      'sess-1',
    );
    expect(queryTab.kind).toBe('query');
    if (queryTab.kind === 'query') {
      expect(queryTab.sql).toBe('SELECT COUNT(*) FROM orders;');
      expect(queryTab.database).toBe('shop');
    }
    const payload = buildDetachedTabPayload(queryTab);
    expect(payload).toEqual({
      title: '订单统计 SQL',
      tabKind: 'query',
      connectionId: mysqlConn.id,
      database: 'shop',
      sql: 'SELECT COUNT(*) FROM orders;',
    });

    const tableTab = buildTabFromDetachedPayload(
      {
        windowId: 4,
        title: 'orders',
        tabKind: 'table',
        connectionId: mysqlConn.id,
        database: 'shop',
        objectName: 'orders',
        objectKind: 'table',
      },
      2,
    );
    expect(tableTab.kind).toBe('table');
    expect(buildDetachedTabPayload(tableTab)).toEqual({
      title: 'orders',
      tabKind: 'table',
      connectionId: mysqlConn.id,
      database: 'shop',
      objectName: 'orders',
      objectKind: 'table',
    });
  });

  it('标签页「在独立窗口中打开」按钮与右键菜单项均调用 window.openDetached', async () => {
    const { api, call } = createMockBridge();

    render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    await waitFor(() => expect(useDbStore.getState().connections).toHaveLength(2));

    // Open a query tab
    fireEvent.click(screen.getByRole('button', { name: /新建查询/ }));
    const detachBtn = await screen.findByLabelText(/在独立窗口中打开 查询 1/);
    fireEvent.click(detachBtn);

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        'window.openDetached',
        expect.objectContaining({
          tabKind: 'query',
          connectionId: mysqlConn.id,
        }),
      );
    });

    // Also test right-click tab context menu -> 在独立窗口中打开
    call.mockClear();
    const tabEl = screen.getByRole('tab', { name: /查询 1/ });
    fireEvent.contextMenu(tabEl);
    const menu = await screen.findByRole('menu', { name: '标签页操作菜单' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: '在独立窗口中打开' }));

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith(
        'window.openDetached',
        expect.objectContaining({
          tabKind: 'query',
          connectionId: mysqlConn.id,
        }),
      );
    });
  });

  it('接收 open_detached 请求时打开对应标签页、展示独立窗口指示条且绝不覆写主窗口 localStorage 会话', async () => {
    const mainWindowSession = JSON.stringify({
      version: 1,
      tabs: [
        {
          id: 'main-tab-1',
          kind: 'query',
          title: '主窗口重要查询',
          connectionId: mysqlConn.id,
          sql: 'SELECT 42;',
        },
      ],
      activeTabId: 'main-tab-1',
    });
    window.localStorage.setItem(DB_SESSION_STORAGE_KEY, mainWindowSession);

    const { api } = createMockBridge();
    const detachedPayload: WindowDetachedInitEventData = {
      windowId: 9,
      title: '多实例监控对照',
      tabKind: 'monitor',
      connectionId: mysqlConn.id,
    };

    const { unmount } = render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        request={{ kind: 'open_detached', payload: detachedPayload, nonce: 1 }}
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    expect(await screen.findByLabelText('独立窗口模式指示条')).toBeTruthy();
    expect(screen.getByText('窗口 #9')).toBeTruthy();
    expect(document.title).toContain('多实例监控对照');
    expect(useDbStore.getState().tabs).toHaveLength(1);
    expect(useDbStore.getState().tabs[0].kind).toBe('monitor');

    // Verify DbServerMonitorPane receives connections prop (both mysqlConn & pgConn available for compare)
    await waitFor(() => {
      expect(screen.getByText('同屏对比其他实例')).toBeTruthy();
      expect(screen.getByLabelText(`对比实例 ${pgConn.name}`)).toBeTruthy();
    });

    // Mutate layout state and unmount — main window localStorage must remain completely untouched
    act(() => {
      useDbStore.getState().toggleSidebar();
    });
    unmount();
    expect(window.localStorage.getItem(DB_SESSION_STORAGE_KEY)).toBe(mainWindowSession);
  });

  it('App.tsx 订阅 window.detachedInit 时自动切至数据库视图并可靠透传至 lazy 加载的 DatabaseWorkspace', async () => {
    const { api, emit } = createMockBridge();

    render(<App api={api} />);

    // Emit window.detachedInit immediately while App is initializing / DatabaseWorkspace is not yet mounted
    act(() => {
      emit({
        v: 1,
        type: 'event',
        topic: 'window.detachedInit',
        data: {
          windowId: 5,
          title: '分离查询窗口',
          tabKind: 'query',
          connectionId: mysqlConn.id,
          database: 'shop',
          sql: 'SELECT now();',
        },
      });
    });

    expect(document.title).toBe('分离查询窗口 · RelayDock 独立窗口');

    // Lazy DatabaseWorkspace mounts and processes the cached open_detached request without dropping it
    expect(await screen.findByLabelText('独立窗口模式指示条', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.getByText('窗口 #5')).toBeTruthy();
    await waitFor(() => {
      const tabs = useDbStore.getState().tabs;
      expect(tabs.some((t) => t.kind === 'query' && t.title === '分离查询窗口')).toBe(true);
    });
  });

  it('分离窗口冷启动 ddl 与 overview 标签时自动拉取真实 DDL 与对象列表（不显示 -- 暂无 DDL）', async () => {
    const { api, call } = createMockBridge({
      'db.meta.getDDL': () => ({
        ddl: 'CREATE TABLE `orders` (\n  `id` BIGINT PRIMARY KEY\n);',
        dialect: 'mysql',
      }),
      'db.meta.listObjects': () => ({
        items: [
          { kind: 'table', name: 'orders', engine: 'InnoDB', rowCountEstimate: 42 },
        ],
      }),
    });

    const ddlPayload: WindowDetachedInitEventData = {
      windowId: 11,
      title: 'orders · DDL',
      tabKind: 'ddl',
      connectionId: mysqlConn.id,
      database: 'shop',
      objectName: 'orders',
      objectKind: 'table',
    };

    const { rerender } = render(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        request={{ kind: 'open_detached', payload: ddlPayload, nonce: 1 }}
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.meta.getDDL', {
        connectionId: mysqlConn.id,
        database: 'shop',
        kind: 'table',
        name: 'orders',
      });
    });
    expect(await screen.findByText(/CREATE TABLE `orders`/)).toBeTruthy();
    expect(screen.queryByText('-- 暂无 DDL')).toBeNull();

    // Detached overview tab auto-loads object list
    const overviewPayload: WindowDetachedInitEventData = {
      windowId: 12,
      title: '表 · shop',
      tabKind: 'overview',
      connectionId: mysqlConn.id,
      database: 'shop',
      objectKind: 'table',
    };

    rerender(
      <DatabaseWorkspace
        api={api}
        hosts={[sampleHost]}
        visible
        request={{ kind: 'open_detached', payload: overviewPayload, nonce: 2 }}
        onOpenHostTerminal={() => {}}
        onOpenHostFiles={() => {}}
        onFocusHostOverview={() => {}}
      />,
    );

    await waitFor(() => {
      expect(call).toHaveBeenCalledWith('db.meta.listObjects', expect.objectContaining({
        connectionId: mysqlConn.id,
        database: 'shop',
        kind: 'table',
      }));
    });
    expect(await screen.findByText('orders')).toBeTruthy();
  });
});

describe('Wave R4 P1-2 全窗口壳层应用主密码锁屏（App.tsx）', () => {
  it('启动即锁定时全窗口覆盖 SecurityLockOverlay、阻止 Ctrl+1/2/3 与误报横幅，解锁后自动重拉主机/目录/任务数据', async () => {
    let locked = true;
    const { api, call } = createMockBridge({
      'security.lock.status': () => ({
        configured: true,
        locked,
        idleTimeoutMin: 15,
        failedAttempts: 0,
      } satisfies SecurityLockStatus),
      'security.lock.unlock': (params) => {
        if (params.password === 'BootMaster!26') {
          locked = false;
          return { unlocked: true };
        }
        return { unlocked: false, remainingAttempts: 4 };
      },
      'host.list': () => {
        if (locked) throw Object.assign(new Error('工作台已安全锁定'), { code: 'APP_LOCKED' });
        return [sampleHost];
      },
      'catalog.list': () => {
        if (locked) throw Object.assign(new Error('工作台已安全锁定'), { code: 'APP_LOCKED' });
        return [];
      },
      'operation.list': () => {
        if (locked) throw Object.assign(new Error('工作台已安全锁定'), { code: 'APP_LOCKED' });
        return [];
      },
    });

    const { container } = render(<App api={api} />);

    // Cold startup immediately shows full-window lock overlay covering overview page
    const overlay = await screen.findByRole('dialog', { name: '工作台安全锁屏' });
    expect(overlay.className).toContain('db-lock-overlay');
    expect((overlay as HTMLElement).style.position).toBe('fixed');
    expect((overlay as HTMLElement).style.zIndex).toBe('9999');

    // Shell is hidden and no APP_LOCKED banners or blocked RPC calls fired while locked
    const shell = container.querySelector('.rd-shell') as HTMLElement;
    expect(shell.style.display).toBe('none');
    expect(call).not.toHaveBeenCalledWith('host.list', {});
    expect(call).not.toHaveBeenCalledWith('catalog.list', {});
    expect(screen.queryByText(/工作台已安全锁定/)).toBeNull();

    // Pressing Ctrl+1 / Ctrl+2 / Ctrl+3 cannot escape the lock screen
    fireEvent.keyDown(window, { key: '1', ctrlKey: true });
    fireEvent.keyDown(window, { key: '2', ctrlKey: true });
    fireEvent.keyDown(window, { key: '3', ctrlKey: true });
    expect(screen.getByRole('dialog', { name: '工作台安全锁屏' })).toBeTruthy();

    // Unlocking removes overlay and automatically fetches hosts / catalog / tasks / connections
    fireEvent.change(screen.getByLabelText('应用主密码'), { target: { value: 'BootMaster!26' } });
    fireEvent.click(screen.getByRole('button', { name: /解锁工作台/ }));

    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '工作台安全锁屏' })).toBeNull();
      expect(call).toHaveBeenCalledWith('host.list', {});
      expect(call).toHaveBeenCalledWith('catalog.list', {});
      expect(call).toHaveBeenCalledWith('operation.list', expect.anything());
    });
    expect(shell.style.display).toBe('');
    expect(await screen.findByText(sampleHost.name)).toBeTruthy();
  });

  it('在非数据库页签（主机工作台）闲置超时后 App.tsx 自动调用 security.lock.lock 并覆盖全窗口', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: false });
    const { api, call } = createMockBridge({
      'security.lock.status': () => ({
        configured: true,
        locked: false,
        idleTimeoutMin: 1,
        failedAttempts: 0,
      } satisfies SecurityLockStatus),
      'security.lock.lock': () => ({ locked: true, clearedSessionSecrets: 1 }),
    });

    render(<App api={api} />);

    // Flush startup core.status + security.lock.status promises
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.queryByRole('dialog', { name: '工作台安全锁屏' })).toBeNull();

    // Advance past 1-minute idle timeout on Host Overview page
    await act(async () => {
      vi.advanceTimersByTime(65_000);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(call).toHaveBeenCalledWith('security.lock.lock', {});
    expect(screen.getByRole('dialog', { name: '工作台安全锁屏' })).toBeTruthy();
  });
});
