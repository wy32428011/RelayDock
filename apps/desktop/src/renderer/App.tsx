import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties } from 'react';
import {
  Archive, CircleAlert, CircleCheck, Clock3, CodeXml, Database, Download, Files, LayoutPanelTop, ListTodo, MoonStar,
  Package, RefreshCw, Server, Settings2, Sun, Terminal, Workflow,
} from 'lucide-react';
import { VERSION } from '@relaydock/protocol';
import type {
  AppEntry,
  Bridge,
  DbConnection,
  Host,
  MenuActionEventData,
  MenuActionId,
  SecurityLockStatus,
  Task,
  Theme,
  UpdateState,
  WindowDetachedInitEventData,
} from '@relaydock/protocol';
import type { CoreStatus } from './core';
import { endpoint, extractFaultCode, faultText, hostEligibility, isActive, osLabel, readBridge } from './core';
import { HostDialog, HostRail, RemoveHostDialog } from './hosts';
import { OperationDialog } from './operations';
import { Catalog, HostRoute } from './overview';
import type { OperationSelection } from './overview';
import { DbJobDialog, mergeTasks, TaskDialog, TaskRail, useDbJobFeed, useTaskFeed } from './tasks';
import { EmptyState, Modal, Notice, Spinner } from './ui';
import { WorkspacePane } from './widgets';
import { SecurityLockOverlay } from './widgets/database/security-lock-modal';
import type { DbWorkspaceRequest, DbWorkspaceRequestPayload, DbWorkspaceSummary } from './widgets/database/types';
import type { TerminalOpenRequest, TerminalWorkspaceSummary } from './widgets/terminal';
import { JewelBadge, NAV_JEWEL_STYLES, NavJewelIcon } from './icons';

const TerminalPane = lazy(() => import('./widgets/terminal').then((module) => ({ default: module.TerminalPane })));
const DatabaseWorkspace = lazy(() => import('./widgets/database').then((module) => ({ default: module.DatabaseWorkspace })));

const workPages = [
  { id: 'overview', label: '工作区', icon: LayoutPanelTop },
  { id: 'files', label: '远端文件', icon: Files },
  { id: 'scripts', label: '脚本库', icon: CodeXml },
  { id: 'deploy', label: '自定义部署', icon: Workflow },
] as const;
const toolPages = [
  { id: 'images', label: '镜像打包', icon: Package },
  { id: 'resources', label: '离线资源', icon: Archive },
  { id: 'history', label: '任务历史', icon: Clock3 },
  { id: 'settings', label: '设置', icon: Settings2 },
] as const;
type NonModePage = (typeof workPages | typeof toolPages)[number]['id'];
type Page = NonModePage | 'terminal' | 'database';
type HostAction = { kind: 'add' } | { kind: 'edit' | 'remove'; host: Host };
type Health = { phase: 'preview' | 'checking' | 'ready' | 'offline'; status?: CoreStatus; detail?: string };

function useMedia(query: string) {
  const [match, setMatch] = useState(() => Boolean(window.matchMedia?.(query).matches));
  useEffect(() => {
    const media = window.matchMedia?.(query);
    if (!media) return;
    const change = () => setMatch(media.matches);
    change();
    media.addEventListener('change', change);
    return () => media.removeEventListener('change', change);
  }, [query]);
  return match;
}

function useCoreHealth(api: Bridge | undefined, revision: number) {
  const [health, setHealth] = useState<Health>({ phase: api ? 'checking' : 'preview' });
  useEffect(() => {
    if (!api) return;
    let live = true;
    let generation = 0;
    function accept(status: CoreStatus) {
      setHealth((previous) => {
        const phase = status.ready ? 'ready' : 'offline';
        if (previous.phase === phase && previous.status?.platform === status.platform && previous.status?.arch === status.arch &&
            previous.status?.version === status.version && previous.detail === status.detail) return previous;
        return { phase, status, detail: status.detail };
      });
    }
    async function check() {
      if (!api) return;
      const requested = ++generation;
      try {
        const status = await api.call('core.status', {});
        if (live && requested === generation) accept(status);
      } catch (cause) {
        if (live && requested === generation) setHealth({ phase: 'offline', detail: faultText(cause) });
      }
    }
    const unsubscribe = api.subscribe((event) => {
      if (event.topic !== 'core.status') return;
      const data = event.data as Partial<CoreStatus> | null;
      if (data && typeof data === 'object' && typeof data.ready === 'boolean' && typeof data.platform === 'string' && typeof data.arch === 'string') {
        generation++;
        accept(data as CoreStatus);
      } else void check();
    });
    void check();
    // Recheck even if a lifecycle event was lost during startup or reconnect.
    const timer = window.setInterval(() => void check(), 6_000);
    return () => { live = false; unsubscribe(); window.clearInterval(timer); };
  }, [api, revision]);
  return api ? health : { phase: 'preview' } as Health;
}

function Brand() {
  return <div className="rd-brand">
    <JewelBadge
      bg="linear-gradient(135deg, #0284c7 0%, #4f46e5 55%, #9333ea 100%)"
      glow="rgba(99, 102, 241, 0.65)"
      size={34}
      radius={10}
      className="rd-brand-mark"
    >
      <svg width="22" height="22" viewBox="0 0 36 36" fill="none" aria-hidden="true">
        <path d="M8 12h9.5l4.2 6H28M8 24h9.5l4.2-6" stroke="#ffffff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
        <circle cx="8" cy="12" r="3" fill="#38bdf8" stroke="#ffffff" strokeWidth="1.6" />
        <circle cx="8" cy="24" r="3" fill="#f472b6" stroke="#ffffff" strokeWidth="1.6" />
        <circle cx="28" cy="18" r="3.2" fill="#34d399" stroke="#ffffff" strokeWidth="1.6" />
      </svg>
    </JewelBadge>
    <span className="rd-wordmark">Relay<span>Dock</span></span><span className="rd-brand-divider" /><span className="rd-brand-label">远程安装工作台</span>
  </div>;
}

export function App({ api = readBridge() }: { api?: Bridge }) {
  const [page, setPage] = useState<Page>('overview');
  const [lastWorkPage, setLastWorkPage] = useState<NonModePage>('overview');
  const [theme, setTheme] = useState<Theme>('dark');
  const [revision, setRevision] = useState(0);
  const [dataRevision, setDataRevision] = useState(0);
  const [hosts, setHosts] = useState<Host[]>([]);
  const [catalog, setCatalog] = useState<AppEntry[]>([]);
  const [dbConnections, setDbConnections] = useState<DbConnection[]>([]);
  const [hostError, setHostError] = useState('');
  const [catalogError, setCatalogError] = useState('');
  const [loading, setLoading] = useState(false);
  const [selectedId, setSelectedId] = useState<string>();
  const [initialFilePath, setInitialFilePath] = useState<string>();
  const [hostHistory, setHostHistory] = useState<{ id: string; tasks: Task[]; error?: string }>();
  const [hostAction, setHostAction] = useState<HostAction>();
  const [operation, setOperation] = useState<OperationSelection>();
  const [taskId, setTaskId] = useState<string>();
  const [dbJobId, setDbJobId] = useState<string>();
  const [drawer, setDrawer] = useState<'hosts' | 'tasks'>();
  const [feedback, setFeedback] = useState('');
  const [updateState, setUpdateState] = useState<UpdateState>();
  const [terminalMounted, setTerminalMounted] = useState(false);
  const [terminalSummary, setTerminalSummary] = useState<TerminalWorkspaceSummary>({ total: 0, connected: 0, connecting: 0 });
  const [terminalRequest, setTerminalRequest] = useState<TerminalOpenRequest>();
  const [databaseMounted, setDatabaseMounted] = useState(false);
  const [dbSummary, setDbSummary] = useState<DbWorkspaceSummary>({ connections: 0, connected: 0, uncommitted: 0, activeJobs: 0 });
  const [dbRequest, setDbRequest] = useState<DbWorkspaceRequest>();
  const [lockStatus, setLockStatus] = useState<SecurityLockStatus>({
    configured: false,
    locked: false,
    idleTimeoutMin: 0,
    failedAttempts: 0,
  });
  const [lockChecked, setLockChecked] = useState(false);
  const [lockRevision, setLockRevision] = useState(0);
  const lastActivityAtRef = useRef<number>(Date.now());
  const lockInFlightRef = useRef(false);
  const small = useMedia('(max-width: 760px)');
  const tasksInDrawer = useMedia('(max-width: 1120px)');
  const terminalMode = page === 'terminal';
  const dbMode = page === 'database';
  const hideHostRail = small || dbMode;
  const hideTaskRail = tasksInDrawer || terminalMode || dbMode;
  const systemLight = useMedia('(prefers-color-scheme: light)');
  const health = useCoreHealth(api, revision);
  const ready = health.phase === 'ready';
  const unlockedReady = ready && lockChecked && !lockStatus.locked;
  const feed = useTaskFeed(api, unlockedReady);
  const dbJobFeed = useDbJobFeed(api, unlockedReady);
  const host = hosts.find((item) => item.id === selectedId);
  const scopedHistory = hostHistory && hostHistory.id === host?.id ? hostHistory : undefined;
  const observations = scopedHistory ? mergeTasks(scopedHistory.tasks, feed.tasks) : feed.tasks;
  const activeCount = feed.tasks.filter(isActive).length + dbJobFeed.jobs.filter(isActive).length;
  const lightTheme = theme === 'light' || (theme === 'system' && systemLight);

  const hostDbCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const conn of dbConnections) {
      const linked = conn.sshHostId || conn.sourceHostId;
      if (linked) counts.set(linked, (counts.get(linked) ?? 0) + 1);
    }
    return counts;
  }, [dbConnections]);

  useEffect(() => {
    document.documentElement.dataset.theme = lightTheme ? 'light' : 'dark';
  }, [lightTheme]);

  // Probe application master password lock status as soon as core is ready (covers cold restart on overview page)
  useEffect(() => {
    if (!api || !ready) {
      setLockChecked(false);
      return;
    }
    let live = true;
    void api.call('security.lock.status', {})
      .then((res) => {
        if (!live || !res || typeof res !== 'object') return;
        setLockStatus({
          configured: Boolean(res.configured),
          locked: Boolean(res.locked),
          idleTimeoutMin: typeof res.idleTimeoutMin === 'number' && Number.isFinite(res.idleTimeoutMin) ? res.idleTimeoutMin : 0,
          failedAttempts: typeof res.failedAttempts === 'number' && Number.isFinite(res.failedAttempts) ? res.failedAttempts : 0,
          ...(typeof res.lockoutUntil === 'string' && res.lockoutUntil ? { lockoutUntil: res.lockoutUntil } : {}),
        });
      })
      .catch(() => { /* Ignore when security.lock.* is unavailable in older cores or partial mocks. */ })
      .finally(() => {
        if (live) setLockChecked(true);
      });
    return () => { live = false; };
  }, [api, ready, revision]);

  const handleTriggerAppLock = useCallback(async () => {
    if (!api || !lockStatus.configured || lockStatus.locked || lockInFlightRef.current) return;
    lockInFlightRef.current = true;
    try {
      const res = await api.call('security.lock.lock', {});
      if (res?.locked) {
        setDrawer(undefined);
        setLockStatus((prev) => ({ ...prev, locked: true }));
      }
    } catch (cause) {
      setFeedback(faultText(cause));
    } finally {
      lockInFlightRef.current = false;
    }
  }, [api, lockStatus.configured, lockStatus.locked]);

  const { refresh: refreshTasks } = feed;
  const { refresh: refreshDbJobs } = dbJobFeed;

  const handleAppUnlocked = useCallback(() => {
    lastActivityAtRef.current = Date.now();
    setHostError('');
    setCatalogError('');
    setLockStatus((prev) => ({ ...prev, locked: false, failedAttempts: 0, lockoutUntil: undefined }));
    setDataRevision((value) => value + 1);
    setLockRevision((value) => value + 1);
    refreshTasks();
    refreshDbJobs();
  }, [refreshDbJobs, refreshTasks]);

  // App-wide idle auto-lock monitor across all views (hosts / terminal / database)
  useEffect(() => {
    if (!api || !ready || !lockStatus.configured || lockStatus.locked || lockStatus.idleTimeoutMin <= 0) return;
    const timeoutMs = lockStatus.idleTimeoutMin * 60_000;
    lastActivityAtRef.current = Date.now();
    const touchActivity = () => {
      lastActivityAtRef.current = Date.now();
    };
    window.addEventListener('pointerdown', touchActivity, { passive: true });
    window.addEventListener('keydown', touchActivity, { passive: true });
    const timer = window.setInterval(() => {
      if (Date.now() - lastActivityAtRef.current >= timeoutMs) {
        void handleTriggerAppLock();
      }
    }, 1000);
    return () => {
      window.removeEventListener('pointerdown', touchActivity);
      window.removeEventListener('keydown', touchActivity);
      window.clearInterval(timer);
    };
  }, [api, handleTriggerAppLock, lockStatus.configured, lockStatus.idleTimeoutMin, lockStatus.locked, ready]);

  useEffect(() => {
    if (terminalMode && unlockedReady && api) setTerminalMounted(true);
  }, [api, terminalMode, unlockedReady]);

  useEffect(() => {
    if (dbMode && unlockedReady && api) setDatabaseMounted(true);
  }, [api, dbMode, unlockedReady]);

  useEffect(() => {
    if (!api || !unlockedReady) return;
    let live = true;
    setLoading(true);
    const hostRequest = api.call('host.list', {}).then((value) => {
      if (live) { setHosts(value ?? []); setHostError(''); }
    }).catch((cause: unknown) => {
      if (live && extractFaultCode(cause) !== 'APP_LOCKED') setHostError(faultText(cause));
    });
    const catalogRequest = api.call('catalog.list', {}).then((value) => {
      if (live) { setCatalog(value ?? []); setCatalogError(''); }
    }).catch((cause: unknown) => {
      if (live && extractFaultCode(cause) !== 'APP_LOCKED') setCatalogError(faultText(cause));
    });
    const dbConnRequest = api.call('db.connection.list', {}).then((value) => {
      if (live && Array.isArray(value)) {
        setDbConnections(value);
        setDbSummary((prev) => (prev.connections === value.length ? prev : { ...prev, connections: value.length }));
      }
    }).catch(() => { /* Ignore when DB methods are unavailable in older cores or partial mocks. */ });
    void Promise.all([hostRequest, catalogRequest, dbConnRequest]).finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [api, dataRevision, unlockedReady]);

  useEffect(() => {
    const hostId = host?.id;
    if (!api || !unlockedReady || !hostId) return;
    let live = true;
    api.call('operation.list', { hostId, limit: 100 }).then((tasks) => {
      if (live) setHostHistory({ id: hostId, tasks: tasks ?? [] });
    }).catch((cause: unknown) => {
      if (live && extractFaultCode(cause) !== 'APP_LOCKED') setHostHistory({ id: hostId, tasks: [], error: faultText(cause) });
    });
    return () => { live = false; };
  }, [api, dataRevision, host?.id, unlockedReady]);

  useEffect(() => {
    if (!api || !ready) return;
    let live = true;
    api.call('settings.get', {}).then((settings) => { if (live && settings) setTheme(settings.theme); }).catch(() => { /* Keep the usable default theme. */ });
    return () => { live = false; };
  }, [api, ready]);

  useEffect(() => {
    if (!api) return;
    let live = true;
    api.call('update.status', {}).then((next) => {
      if (live && next && typeof next.status === 'string') setUpdateState(next);
    }).catch(() => { /* Ignore when desktop updater is unavailable in tests or preview. */ });
    const unsubscribe = api.subscribe((event) => {
      if (event.topic === 'update.status' && event.data && typeof event.data === 'object' && typeof (event.data as UpdateState).status === 'string') {
        setUpdateState(event.data as UpdateState);
      }
    });
    return () => { live = false; unsubscribe(); };
  }, [api]);

  const navigate = useCallback((next: Page) => {
    if (lockStatus.locked) return;
    if (next === 'terminal') {
      if (unlockedReady && api) setTerminalMounted(true);
    } else if (next === 'database') {
      if (unlockedReady && api) setDatabaseMounted(true);
    } else {
      setLastWorkPage(next);
    }
    setPage(next);
    setDrawer(undefined);
  }, [api, lockStatus.locked, unlockedReady]);

  const dispatchDbRequest = useCallback((req: DbWorkspaceRequestPayload) => {
    if (lockStatus.locked) return;
    if (unlockedReady && api) setDatabaseMounted(true);
    setPage('database');
    setDrawer(undefined);
    setDbRequest((prev) => ({ ...req, nonce: (prev?.nonce ?? 0) + 1 }));
  }, [api, lockStatus.locked, unlockedReady]);

  // Detached window initialization event from main process (cached safely even while DatabaseWorkspace is lazy-loading)
  useEffect(() => {
    if (!api) return;
    return api.subscribe((event) => {
      if (event.topic !== 'window.detachedInit' || !event.data || typeof event.data !== 'object') return;
      const raw = event.data as Partial<WindowDetachedInitEventData>;
      if (typeof raw.windowId !== 'number' || typeof raw.tabKind !== 'string' || typeof raw.title !== 'string') return;
      const payload: WindowDetachedInitEventData = {
        windowId: raw.windowId,
        title: raw.title,
        tabKind: raw.tabKind,
        connectionId: typeof raw.connectionId === 'string' ? raw.connectionId : '',
        ...(typeof raw.database === 'string' ? { database: raw.database } : {}),
        ...(typeof raw.schema === 'string' ? { schema: raw.schema } : {}),
        ...(typeof raw.objectName === 'string' ? { objectName: raw.objectName } : {}),
        ...(raw.objectKind ? { objectKind: raw.objectKind } : {}),
        ...(typeof raw.sql === 'string' ? { sql: raw.sql } : {}),
        ...(typeof raw.redisDb === 'number' ? { redisDb: raw.redisDb } : {}),
        ...(typeof raw.collection === 'string' ? { collection: raw.collection } : {}),
        ...(typeof raw.modelId === 'string' ? { modelId: raw.modelId } : {}),
        ...(typeof raw.workspaceId === 'string' ? { workspaceId: raw.workspaceId } : {}),
        ...(typeof raw.dashboardId === 'string' ? { dashboardId: raw.dashboardId } : {}),
      };
      setPage('database');
      setDrawer(undefined);
      setDbRequest((prev) => ({ kind: 'open_detached', payload, nonce: (prev?.nonce ?? 0) + 1 }));
      document.title = `${payload.title} · RelayDock 独立窗口`;
    });
  }, [api]);

  // Native application menu.action routing
  useEffect(() => {
    if (!api) return;
    return api.subscribe((event) => {
      if (lockStatus.locked) return;
      if (event.topic !== 'menu.action' || !event.data || typeof event.data !== 'object') return;
      const action = (event.data as Partial<MenuActionEventData>).action;
      if (typeof action !== 'string') return;
      const menuAction = action as MenuActionId;
      if (menuAction === 'mode_hosts') { navigate(lastWorkPage); return; }
      if (menuAction === 'mode_terminal') { navigate('terminal'); return; }
      if (menuAction === 'mode_database') { navigate('database'); return; }
      if (menuAction === 'check_updates') {
        navigate('settings');
        void api.call('update.check', {}).catch(() => {});
        return;
      }
      dispatchDbRequest({ kind: 'menu_action', action: menuAction });
    });
  }, [api, dispatchDbRequest, lastWorkPage, lockStatus.locked, navigate]);

  // Global mode switching hotkeys: Ctrl+1 / Ctrl+2 / Ctrl+3 (blocked while master password lock is active)
  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key !== '1' && event.key !== '2' && event.key !== '3') return;
      event.preventDefault();
      if (lockStatus.locked) return;
      if (event.key === '1') navigate(lastWorkPage);
      else if (event.key === '2') navigate('terminal');
      else if (event.key === '3') navigate('database');
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [lastWorkPage, lockStatus.locked, navigate]);

  function refresh() {
    setRevision((value) => value + 1);
    setDataRevision((value) => value + 1);
    feed.refresh();
    dbJobFeed.refresh();
  }

  const openTerminalForHost = useCallback((id: string, forceNew = true) => {
    if (lockStatus.locked) return;
    setSelectedId(id);
    setDrawer(undefined);
    if (unlockedReady && api) setTerminalMounted(true);
    setPage('terminal');
    setTerminalRequest((prev) => ({ hostId: id, nonce: (prev?.nonce ?? 0) + 1, forceNew, autoConnect: true }));
  }, [api, lockStatus.locked, unlockedReady]);

  const openHostFiles = useCallback((id: string, configPath?: string) => {
    setSelectedId(id);
    setInitialFilePath(configPath);
    navigate(configPath ? 'scripts' : 'files');
  }, [navigate]);

  const focusHostOverview = useCallback((id: string) => {
    setSelectedId(id);
    navigate('overview');
  }, [navigate]);

  const openDbForHost = useCallback((id: string) => {
    setSelectedId(id);
    dispatchDbRequest({ kind: 'focus_host', hostId: id });
  }, [dispatchDbRequest]);

  const handleConnectHostApp = useCallback(async (targetHost: Host, app: AppEntry, task?: Task) => {
    if (!api || !ready) return;
    try {
      const res = await api.call('db.connection.fromHostApp', {
        hostId: targetHost.id,
        appId: app.id,
        ...(task?.result?.port ? { port: task.result.port } : {}),
      });
      if (res.existingConnectionId) {
        dispatchDbRequest({ kind: 'focus_connection', connectionId: res.existingConnectionId });
      } else {
        dispatchDbRequest({ kind: 'new_connection', draft: res.draft, warnings: res.warnings });
      }
    } catch (cause) {
      setFeedback(`无法预填数据库连接：${faultText(cause)}`);
    }
  }, [api, dispatchDbRequest, ready]);

  const handleDiscoverHostDb = useCallback((targetHost: Host) => {
    if (!api || !ready) return;
    dispatchDbRequest({ kind: 'discover_host', hostId: targetHost.id });
  }, [api, dispatchDbRequest, ready]);

  function selectHost(id: string) {
    if (page === 'terminal') {
      openTerminalForHost(id, false);
      return;
    }
    if (page === 'database') {
      openDbForHost(id);
      return;
    }
    setSelectedId(id);
    setDrawer(undefined);
    if (toolPages.some((item) => item.id === page)) {
      setLastWorkPage('overview');
      setPage('overview');
    }
  }

  const startAdd = useCallback(() => {
    if (!ready) return;
    setDrawer(undefined);
    setHostAction({ kind: 'add' });
  }, [ready]);

  const openEditHost = useCallback((target: Host) => {
    setHostAction({ kind: 'edit', host: target });
  }, []);

  const handleTerminalSummary = useCallback((next: TerminalWorkspaceSummary) => {
    setTerminalSummary((prev) => (
      prev.total === next.total && prev.connected === next.connected && prev.connecting === next.connecting ? prev : next
    ));
  }, []);

  const handleDbSummary = useCallback((next: DbWorkspaceSummary) => {
    setDbSummary((prev) => (
      prev.connections === next.connections && prev.connected === next.connected &&
      prev.uncommitted === next.uncommitted && prev.activeJobs === next.activeJobs ? prev : next
    ));
  }, []);

  function hostSaved(saved: Host) {
    setHosts((current) => current.some((item) => item.id === saved.id) ? current.map((item) => item.id === saved.id ? saved : item) : [...current, saved]);
    setHostAction(undefined);
    setSelectedId(saved.id);
    if (page !== 'terminal' && page !== 'database') {
      setLastWorkPage('overview');
      setPage('overview');
    }
    setFeedback(`已保存主机 ${saved.name}。`);
    setDataRevision((value) => value + 1);
  }

  function hostRemoved(removed: Host) {
    setHosts((current) => current.filter((item) => item.id !== removed.id));
    setSelectedId((current) => current === removed.id ? undefined : current);
    setHostAction(undefined);
    setFeedback(`已移除主机 ${removed.name} 的本地记录。`);
    setDataRevision((value) => value + 1);
  }

  function showTask(id: string) {
    setDrawer(undefined);
    setTaskId(id);
  }

  const showDbJob = useCallback((id: string) => {
    setDrawer(undefined);
    setDbJobId(id);
  }, []);

  function taskStarted(ids: string[], batchId?: string) {
    setOperation(undefined);
    setFeedback(batchId ? `已提交 ${ids.length} 项任务。请在任务队列查看各项结果。` : '已提交任务，结果以任务状态为准。');
    feed.refresh();
    if (!batchId && ids.length === 1) showTask(ids[0]);
    else if (tasksInDrawer) setDrawer('tasks');
  }

  const hostRail = <HostRail hosts={hosts} selectedId={host?.id} ready={ready} loading={ready && loading}
    error={hostError} onAdd={startAdd} onSelect={selectHost} onOpenTerminal={(id) => openTerminalForHost(id, true)}
    hostDbCounts={hostDbCounts} onOpenHostDb={openDbForHost} tools={
      <nav className="tool-nav" aria-label="全局工具">{toolPages.map(({ id, label }) =>
        <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => navigate(id)}><NavJewelIcon id={id} size={24} />{label}</button>)}</nav>
    } />;
  const taskRail = <TaskRail tasks={feed.tasks} dbJobs={dbJobFeed.jobs} hosts={hosts} catalog={catalog} ready={ready} loading={feed.loading}
    error={feed.error} onTask={showTask} onDbJob={showDbJob} onHistory={() => navigate('history')} />;
  const targetRestriction = host ? hostEligibility(host) : undefined;
  const remotePane = page === 'files' || page === 'scripts' || page === 'deploy';
  const pageLabel = page === 'terminal' ? '远程终端' : page === 'database' ? '数据库工作台' : ([...workPages, ...toolPages].find((entry) => entry.id === page)?.label ?? '工作区');
  const statusLabel = { checking: '正在启动本地核心', preview: '浏览器预览 · 未连接桌面', ready: '本地核心就绪', offline: '本地核心不可用' }[health.phase];
  const offlineText = health.phase === 'preview' ? '通过 RelayDock 桌面客户端打开后，才能访问本地数据或连接远端主机。'
    : health.phase === 'checking' ? '等待桌面核心握手完成。' : health.detail || '请刷新工作台；仍未就绪时重新打开客户端。';
  const terminalStatusTitle = terminalSummary.total > 0
    ? `独立终端：${terminalSummary.connected}/${terminalSummary.total} 已连接${terminalSummary.connecting > 0 ? `，${terminalSummary.connecting} 连接中` : ''}`
    : '独立终端：同时打开多台服务器终端 (Ctrl+2)';
  const dbStatusTitle = dbSummary.connected > 0 || dbSummary.uncommitted > 0
    ? `数据库工作台：${dbSummary.connected} 个活跃连接${dbSummary.uncommitted > 0 ? `，${dbSummary.uncommitted} 个未提交事务` : ''} (Ctrl+3)`
    : '数据库工作台：支持 16 大关系型、NoSQL、Elasticsearch 与国产云原生引擎 (Ctrl+3)';

  return <>
    {api && lockStatus.locked && (
      <SecurityLockOverlay
        api={api}
        status={lockStatus}
        onStatusChange={setLockStatus}
        onUnlocked={handleAppUnlocked}
      />
    )}
    <div
      className="rd-shell"
      style={lockStatus.locked ? { display: 'none' } : undefined}
      aria-hidden={lockStatus.locked || undefined}
    >
    <a className="skip-link" href="#workspace-main">跳到工作区</a>
    <header className="rd-topbar">
      <div className="rd-topbar-start">
        {hideHostRail && <button className="rd-icon topbar-mobile" aria-label="打开主机库" aria-haspopup="dialog" title="打开主机库与全局工具" onClick={() => setDrawer('hosts')}><Server size={18} aria-hidden="true" /></button>}
        <Brand />
      </div>
      <nav className="topbar-mode" aria-label="功能模式">
        <button type="button" aria-current={!terminalMode && !dbMode ? 'page' : undefined} title="主机工作台 (Ctrl+1)" onClick={() => navigate(lastWorkPage)}>
          <NavJewelIcon id="overview" size={22} /><span>主机工作台</span>
        </button>
        <button type="button" aria-current={terminalMode ? 'page' : undefined} title={terminalStatusTitle} onClick={() => navigate('terminal')}>
          <NavJewelIcon id="terminal" size={22} /><span>终端</span>
          {terminalSummary.total > 0 && (
            <span className={`rail-count topbar-terminal-count${terminalSummary.connected > 0 ? ' is-connected' : terminalSummary.connecting > 0 ? ' is-connecting' : ''}`}>
              {(terminalSummary.connected > 0 || terminalSummary.connecting > 0) && <span className="topbar-terminal-dot" aria-hidden="true" />}
              {terminalSummary.total}
            </span>
          )}
        </button>
        <button type="button" aria-current={dbMode ? 'page' : undefined} title={dbStatusTitle} onClick={() => navigate('database')}>
          <NavJewelIcon id="database" size={22} /><span>数据库</span>
          {(dbSummary.connected > 0 || dbSummary.uncommitted > 0) && (
            <span className={`rail-count topbar-db-count${dbSummary.uncommitted > 0 ? ' is-uncommitted' : ' is-connected'}`}>
              <span className="topbar-terminal-dot" aria-hidden="true" />
              {dbSummary.uncommitted > 0 ? `${dbSummary.connected}!` : dbSummary.connected}
            </span>
          )}
        </button>
      </nav>
      <div className="rd-topbar-end">
        {(updateState?.status === 'available' || updateState?.status === 'downloaded') && updateState.latestVersion && (
          <button className="rd-button primary" onClick={() => navigate('settings')} title={updateState.message}>
            <Download size={15} aria-hidden="true" />
            <span>{updateState.status === 'downloaded' ? `安装 v${updateState.latestVersion}` : `新版本 v${updateState.latestVersion}`}</span>
          </button>
        )}
        {hideTaskRail && <button className="rd-button topbar-queue" aria-label={`打开任务队列，${activeCount} 项活动任务`} aria-haspopup="dialog" onClick={() => setDrawer('tasks')}>
          <ListTodo size={17} aria-hidden="true" /><span>任务</span>{activeCount > 0 && <span className="rail-count">{activeCount}</span>}
        </button>}
        <button className="rd-icon" disabled={!api} onClick={refresh} aria-label="刷新工作台" title="刷新工作台"><RefreshCw size={16} aria-hidden="true" /></button>
        <button className="rd-icon" onClick={() => setTheme(lightTheme ? 'dark' : 'light')} aria-label={`切换本窗口为${lightTheme ? '暗色' : '亮色'}主题`} title={`切换本窗口为${lightTheme ? '暗色' : '亮色'}主题`}>
          {lightTheme ? <MoonStar size={18} aria-hidden="true" /> : <Sun size={18} aria-hidden="true" />}
        </button>
      </div>
    </header>

    <div className="rd-frame" data-host-drawer={hideHostRail} data-task-drawer={hideTaskRail}>
      {!hideHostRail && hostRail}
      <div className="workspace-frame" data-terminal={terminalMode} data-database={dbMode}>
        {!terminalMode && !dbMode && <nav className="work-nav" aria-label="主机工作区功能">{workPages.map(({ id, label }) =>
          <button key={id} aria-current={page === id ? 'page' : undefined} style={{ '--tab-accent': NAV_JEWEL_STYLES[id]?.bg } as CSSProperties} onClick={() => navigate(id)}><NavJewelIcon id={id} size={22} /><span>{label}</span></button>)}</nav>}
        <main id="workspace-main" className="workspace-main" data-terminal={terminalMode} data-database={dbMode} tabIndex={-1}>
          {feedback && <div className="feedback-strip"><div role="status"><CircleCheck size={17} aria-hidden="true" />{feedback}</div><button className="rd-button text-button" onClick={() => setFeedback('')}>关闭提示</button></div>}
          {(terminalMode || dbMode) && <h1 className="sr-only">{pageLabel}</h1>}
          {terminalMounted && api && (
            <div className="terminal-keepalive" hidden={!terminalMode}>
              <Suspense fallback={<section className="pane-unavailable"><h2>远程终端</h2><p className="rd-loading" role="status"><Spinner />正在加载终端组件…</p></section>}>
                <TerminalPane
                  api={api}
                  host={host}
                  hosts={hosts}
                  visible={terminalMode}
                  openRequest={terminalRequest}
                  onSelectHost={setSelectedId}
                  onEditHost={openEditHost}
                  onAddHost={startAdd}
                  onSummaryChange={handleTerminalSummary}
                />
              </Suspense>
            </div>
          )}
          {databaseMounted && api && (
            <div className="database-keepalive" hidden={!dbMode}>
              <Suspense fallback={<section className="pane-unavailable"><h2>数据库工作台</h2><p className="rd-loading" role="status"><Spinner />正在加载数据库工作台…</p></section>}>
                <DatabaseWorkspace
                  api={api}
                  hosts={hosts}
                  visible={dbMode && !lockStatus.locked}
                  dbJobs={dbJobFeed.jobs}
                  request={dbRequest}
                  lockStatus={lockStatus}
                  lockRevision={lockRevision}
                  onLockStatusChange={setLockStatus}
                  onTriggerLock={handleTriggerAppLock}
                  onOpenHostTerminal={(id) => openTerminalForHost(id, false)}
                  onOpenHostFiles={openHostFiles}
                  onFocusHostOverview={focusHostOverview}
                  onEditHost={openEditHost}
                  onConnectionsChange={setDbConnections}
                  onSummaryChange={handleDbSummary}
                  onDbJobSelect={showDbJob}
                />
              </Suspense>
            </div>
          )}
          {terminalMode ? (
            !terminalMounted && <section className="pane-unavailable"><h2>{pageLabel}</h2><EmptyState icon={<CircleAlert size={22} />} title={statusLabel}>{offlineText}</EmptyState></section>
          ) : dbMode ? (
            !databaseMounted && <section className="pane-unavailable"><h2>{pageLabel}</h2><EmptyState icon={<CircleAlert size={22} />} title={statusLabel}>{offlineText}</EmptyState></section>
          ) : page === 'overview' ? <>
            <header className="workspace-heading"><div><h1>主机工作区</h1><p>检测、安装和卸载选定主机上的组件。</p></div>
              {host && <span className="workspace-scope"><Server size={15} aria-hidden="true" />{host.group || '未分组'}</span>}
            </header>
            {health.phase === 'offline' && <Notice tone="warn">{offlineText}</Notice>}
            <HostRoute host={host} status={health.status} ready={ready} loading={ready && loading} preview={health.phase === 'preview'}
              onAdd={startAdd}
              onDiscoverDb={host ? () => handleDiscoverHostDb(host) : undefined}
              onOpenTerminal={host ? () => openTerminalForHost(host.id, false) : undefined}
              onEdit={() => { if (host) setHostAction({ kind: 'edit', host }); }}
              onRemove={() => { if (host) setHostAction({ kind: 'remove', host }); }} />
            {scopedHistory?.error && <Notice tone="warn">未能读取当前主机的历史状态：{scopedHistory.error}</Notice>}
            <Catalog key={host?.id ?? 'no-host'} catalog={catalog} host={host} tasks={observations} ready={ready} loading={ready && loading}
              error={catalogError} onOperate={setOperation} onResources={() => navigate('resources')}
              onConnectDb={host ? (app, task) => void handleConnectHostApp(host, app, task) : undefined} />
          </> : <>
            <h1 className="sr-only">{pageLabel}</h1>
            {ready && api ? <>
              {remotePane && targetRestriction && <Notice tone="warn">{targetRestriction}。<button className="rd-button text-button" onClick={() => { if (host) setHostAction({ kind: 'edit', host }); }}>编辑 / 测试主机</button></Notice>}
              <WorkspacePane pane={page} api={api} host={remotePane && targetRestriction ? undefined : host}
                hosts={hosts}
                initialFilePath={initialFilePath}
                onOpenDeploy={() => navigate('deploy')}
                onOpenDbProfile={(profileId) => dispatchDbRequest({ kind: 'run_profile', profileId })}
                onOpenDbWorkspaceSync={(section) => dispatchDbRequest({ kind: 'open_workspace_sync', section })}
                tasks={feed.tasks} dbJobs={dbJobFeed.jobs} catalog={catalog} onTheme={setTheme}
                onImport={() => setDataRevision((value) => value + 1)} />
            </> : <section className="pane-unavailable"><h2>{pageLabel}</h2><EmptyState icon={<CircleAlert size={22} />} title={statusLabel}>{offlineText}</EmptyState></section>}
          </>}
        </main>
      </div>
      {!hideTaskRail && taskRail}
    </div>

    <footer className="rd-statusbar" aria-label="工作台状态">
      <div className={`core-indicator ${health.phase}`} role="status">
        {health.phase === 'checking' ? <Spinner /> : health.phase === 'ready' ? <CircleCheck size={15} aria-hidden="true" /> : <CircleAlert size={15} aria-hidden="true" />}
        {statusLabel}
      </div>
      {host && <div className="status-target" title={`${host.name} ${endpoint(host)}`}><Server size={14} aria-hidden="true" />{host.name}<code>{endpoint(host)}</code></div>}
      {terminalSummary.total > 0 && (
        <button
          type="button"
          className={`status-terminal${terminalSummary.connected > 0 ? ' is-connected' : terminalSummary.connecting > 0 ? ' is-connecting' : ''}`}
          title={terminalStatusTitle}
          onClick={() => navigate('terminal')}
        >
          <Terminal size={13} aria-hidden="true" />
          <span>终端 {terminalSummary.connected}/{terminalSummary.total} 已连接</span>
        </button>
      )}
      <button
        type="button"
        className={`status-database${dbSummary.uncommitted > 0 ? ' is-uncommitted' : dbSummary.connected > 0 ? ' is-connected' : ''}`}
        title={dbStatusTitle}
        onClick={() => navigate('database')}
      >
        <Database size={13} aria-hidden="true" />
        <span>
          数据库 {dbSummary.connected > 0 ? `${dbSummary.connected} 已连` : dbSummary.connections > 0 ? `${dbSummary.connections} 配置` : '工作台'}
          {dbSummary.uncommitted > 0 ? ` · ${dbSummary.uncommitted} 未提交` : ''}
        </span>
      </button>
      <div className="status-meta">
        {health.status?.platform && <span>{osLabel(health.status.platform)} <code>{health.status.arch}</code></span>}
        {health.status?.version && <code>核心版本 {health.status.version}</code>}
        <code>协议 v{VERSION}</code>
      </div>
    </footer>

    {drawer === 'hosts' && hideHostRail && <Modal title="主机与工具" onDismiss={() => setDrawer(undefined)} className="rail-drawer drawer-left">{hostRail}</Modal>}
    {drawer === 'tasks' && hideTaskRail && <Modal title="任务与事件" onDismiss={() => setDrawer(undefined)} className="rail-drawer drawer-right">{taskRail}</Modal>}
    {api && hostAction && (hostAction.kind === 'remove'
      ? <RemoveHostDialog
          api={api}
          host={hostAction.host}
          available={ready}
          linkedDbConnections={dbConnections.filter((c) => c.sshHostId === hostAction.host.id)}
          onManageHostDb={(hostId) => { setHostAction(undefined); openDbForHost(hostId); }}
          onCancel={() => setHostAction(undefined)}
          onRemoved={() => hostRemoved(hostAction.host)}
        />
      : <HostDialog api={api} host={hostAction.kind === 'edit' ? hostAction.host : undefined} available={ready} onCancel={() => setHostAction(undefined)} onSaved={hostSaved} />)}
    {api && operation && <OperationDialog api={api} selection={operation} hosts={hosts} available={ready} onDismiss={() => setOperation(undefined)} onResources={() => { setOperation(undefined); navigate('resources'); }}
      onUncertain={() => { setOperation(undefined); feed.refresh(); if (tasksInDrawer) setDrawer('tasks'); else navigate('history'); }} onStarted={taskStarted} />}
    {api && taskId && <TaskDialog key={taskId} api={api} taskId={taskId} currentTask={feed.tasks.find((item) => item.id === taskId)} hosts={hosts} catalog={catalog} available={ready}
      onDismiss={() => setTaskId(undefined)} onSnapshot={feed.ingest} />}
    {api && dbJobId && <DbJobDialog key={dbJobId} api={api} jobId={dbJobId} currentJob={dbJobFeed.jobs.find((item) => item.id === dbJobId)} available={ready}
      onDismiss={() => setDbJobId(undefined)} onSnapshot={dbJobFeed.ingest} />}
    </div>
  </>;
}

export default App;
