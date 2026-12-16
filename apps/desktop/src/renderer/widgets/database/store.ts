import { create } from 'zustand';
import type {
  DbAutomationBatch,
  DbBackupRecord,
  DbBiDashboard,
  DbConnection,
  DbFavorite,
  DbGroup,
  DbJobSummary,
  DbModelSummary,
  DbObjectSummary,
  DbProfile,
  DbQueryHistoryItem,
  DbQuerySnippet,
  DbSavedQuery,
  DbSearchDoneEventData,
  DbSearchHit,
  DbSearchMatchMode,
  DbSearchScope,
  DbSessionStateEventData,
  DbSessionSummary,
  DbSqliteRemoteSyncResult,
  DbTableInspect,
} from '@relaydock/protocol';
import type {
  DbBottomTab,
  DbLogMessage,
  DbOverviewViewMode,
  DbSidebarTab,
  DbSplitMode,
  DbTab,
  DbTreeSelection,
} from './types';

export const DB_SESSION_STORAGE_KEY = 'relaydock.db.session.v1';
export const DB_SESSION_MAX_SQL_BYTES = 128 * 1024;
const MAX_PERSISTED_TABS = 64;
const MAX_PERSISTED_EXPANDED_NODES = 500;

export interface DbPersistedWorkspaceSession {
  version: 1;
  tabs: DbTab[];
  activeTabId?: string;
  secondaryTabId?: string;
  splitMode: DbSplitMode;
  sidebarOpen: boolean;
  sidebarWidth: number;
  bottomDockOpen: boolean;
  bottomDockHeight: number;
  expandedNodes: Record<string, boolean>;
  overviewViewMode: DbOverviewViewMode;
  rightInspectorOpen: boolean;
  rightInspectorWidth: number;
}

const CONNECTION_REQUIRED_TAB_KINDS = new Set<DbTab['kind']>([
  'overview',
  'table',
  'query',
  'console',
  'redis',
  'designer',
  'mongo',
  'elasticsearch',
]);

const VALID_OVERVIEW_MODES = new Set<DbOverviewViewMode>(['icons', 'list', 'details']);
const VALID_SPLIT_MODES = new Set<DbSplitMode>(['single', 'split-h']);

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function asNonEmptyString(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) return undefined;
  return trimmed;
}

function asOptionalString(value: unknown, maxLen = 512): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length === 0 || value.length > maxLen) return undefined;
  return value;
}

function asStringArray(value: unknown, maxItems = 256): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length <= 256)
    .slice(0, maxItems);
  return out.length > 0 ? out : undefined;
}

function sanitizeTabForPersistence(raw: unknown, validConnectionIds?: ReadonlySet<string>): DbTab | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = asNonEmptyString(rec.id, 512);
  const title = asNonEmptyString(rec.title, 256);
  const kind = typeof rec.kind === 'string' ? rec.kind : '';
  const connectionId = typeof rec.connectionId === 'string' && rec.connectionId.length <= 256 ? rec.connectionId : '';
  if (!id || !title || !kind) return null;

  if (CONNECTION_REQUIRED_TAB_KINDS.has(kind as DbTab['kind'])) {
    if (!connectionId) return null;
    if (validConnectionIds && !validConnectionIds.has(connectionId)) return null;
  }

  const base = {
    id,
    title,
    ...(rec.pinned === true ? { pinned: true } : {}),
    connectionId: validConnectionIds && connectionId && !validConnectionIds.has(connectionId) ? '' : connectionId,
    ...(asOptionalString(rec.database, 256) ? { database: asOptionalString(rec.database, 256) } : {}),
    ...(asOptionalString(rec.schema, 256) ? { schema: asOptionalString(rec.schema, 256) } : {}),
  };

  switch (kind) {
    case 'overview': {
      const objectKind = asNonEmptyString(rec.objectKind, 64);
      if (!objectKind) return null;
      return { ...base, kind: 'overview', objectKind: objectKind as Extract<DbTab, { kind: 'overview' }>['objectKind'] };
    }
    case 'table': {
      const table = asNonEmptyString(rec.table, 256);
      const objectKind = rec.objectKind === 'view' || rec.objectKind === 'materialized_view' ? rec.objectKind : 'table';
      if (!table) return null;
      return { ...base, kind: 'table', table, objectKind };
    }
    case 'query': {
      const rawSql = typeof rec.sql === 'string' ? rec.sql : '';
      const safeSql = utf8ByteLength(rawSql) <= DB_SESSION_MAX_SQL_BYTES ? rawSql : '';
      const savedQueryId = asOptionalString(rec.savedQueryId, 256);
      const initialMode = rec.initialMode === 'builder' ? 'builder' : 'sql';
      return {
        ...base,
        kind: 'query',
        sql: safeSql,
        ...(savedQueryId ? { savedQueryId } : {}),
        ...(rec.dirty === true && safeSql.length > 0 ? { dirty: true } : {}),
        ...(rec.snippetsOpen === true ? { snippetsOpen: true } : {}),
        initialMode,
      };
    }
    case 'console':
      return { ...base, kind: 'console' };
    case 'redis': {
      const redisDb = typeof rec.redisDb === 'number' && Number.isInteger(rec.redisDb) && rec.redisDb >= 0 && rec.redisDb <= 1024
        ? rec.redisDb
        : 0;
      const sub = rec.initialSubMode === 'cli' || rec.initialSubMode === 'info' || rec.initialSubMode === 'pubsub'
        ? rec.initialSubMode
        : 'browse';
      return { ...base, kind: 'redis', redisDb, initialSubMode: sub };
    }
    case 'designer': {
      const ok = rec.objectKind;
      if (
        ok !== 'table' && ok !== 'view' && ok !== 'materialized_view' &&
        ok !== 'function' && ok !== 'procedure' && ok !== 'event' && ok !== 'sequence'
      ) {
        return null;
      }
      const objectName = asOptionalString(rec.objectName, 256);
      return {
        ...base,
        kind: 'designer',
        objectKind: ok,
        ...(objectName ? { objectName } : {}),
        ...(rec.isNew === true ? { isNew: true } : {}),
      };
    }
    case 'mongo': {
      const database = asNonEmptyString(rec.database, 256) ?? 'admin';
      const collection = asOptionalString(rec.collection, 256);
      const sub = rec.initialSubTab === 'aggregate' || rec.initialSubTab === 'indexes' || rec.initialSubTab === 'gridfs'
        ? rec.initialSubTab
        : 'documents';
      return {
        ...base,
        kind: 'mongo',
        database,
        ...(collection ? { collection } : {}),
        initialSubTab: sub,
      };
    }
    case 'transfer':
    case 'schema_sync':
    case 'data_sync': {
      const targetConnectionId = asOptionalString(rec.targetConnectionId, 256);
      const validTarget = targetConnectionId && (!validConnectionIds || validConnectionIds.has(targetConnectionId))
        ? targetConnectionId
        : undefined;
      return {
        ...base,
        kind,
        ...(validTarget ? { targetConnectionId: validTarget } : {}),
        ...(asOptionalString(rec.targetDatabase, 256) ? { targetDatabase: asOptionalString(rec.targetDatabase, 256) } : {}),
        ...(asOptionalString(rec.targetSchema, 256) ? { targetSchema: asOptionalString(rec.targetSchema, 256) } : {}),
        ...(asStringArray(rec.defaultTables) ? { defaultTables: asStringArray(rec.defaultTables) } : {}),
      };
    }
    case 'data_gen':
      return {
        ...base,
        kind: 'data_gen',
        ...(asStringArray(rec.defaultTables) ? { defaultTables: asStringArray(rec.defaultTables) } : {}),
      };
    case 'monitor':
      return { ...base, kind: 'monitor' };
    case 'user_admin':
      return { ...base, kind: 'user_admin' };
    case 'global_search': {
      const connIds = asStringArray(rec.defaultConnectionIds)?.filter((cid) => !validConnectionIds || validConnectionIds.has(cid));
      const initialQuery = asOptionalString(rec.initialQuery, 512);
      return {
        ...base,
        kind: 'global_search',
        ...(connIds && connIds.length > 0 ? { defaultConnectionIds: connIds } : {}),
        ...(initialQuery ? { initialQuery } : {}),
      };
    }
    case 'modeler':
      return {
        ...base,
        kind: 'modeler',
        ...(asOptionalString(rec.modelId, 256) ? { modelId: asOptionalString(rec.modelId, 256) } : {}),
      };
    case 'bi_dashboard':
      return {
        ...base,
        kind: 'bi_dashboard',
        ...(asOptionalString(rec.workspaceId, 256) ? { workspaceId: asOptionalString(rec.workspaceId, 256) } : {}),
        ...(asOptionalString(rec.dashboardId, 256) ? { dashboardId: asOptionalString(rec.dashboardId, 256) } : {}),
      };
    case 'automation':
      return {
        ...base,
        kind: 'automation',
        ...(asOptionalString(rec.batchId, 256) ? { batchId: asOptionalString(rec.batchId, 256) } : {}),
      };
    case 'elasticsearch': {
      const sub = rec.initialSubTab === 'indices' || rec.initialSubTab === 'search' || rec.initialSubTab === 'rest'
        ? rec.initialSubTab
        : 'health';
      const initialIndex = asOptionalString(rec.initialIndex, 256);
      return {
        ...base,
        kind: 'elasticsearch',
        initialSubTab: sub,
        ...(initialIndex ? { initialIndex } : {}),
      };
    }
    case 'workspace_sync': {
      const sec = rec.initialSection === 'ncx' || rec.initialSection === 'sync' ? rec.initialSection : 'rdws';
      return { ...base, kind: 'workspace_sync', initialSection: sec };
    }
    default:
      return null;
  }
}

function sanitizeExpandedNodes(raw: unknown): Record<string, boolean> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, boolean> = {};
  let count = 0;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (count >= MAX_PERSISTED_EXPANDED_NODES) break;
    if (typeof v !== 'boolean' || !k || k.length > 512) continue;
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    if (v) {
      out[k] = true;
      count++;
    }
  }
  return out;
}

function clampNumber(val: unknown, min: number, max: number, fallback: number): number {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, Math.round(val)));
}

function getStorage(): Storage | null {
  try {
    if (typeof window === 'undefined' || !window.localStorage) return null;
    return window.localStorage;
  } catch {
    return null;
  }
}

export function buildPersistedWorkspaceSession(
  state: Pick<
    DbWorkspaceStoreState,
    | 'tabs'
    | 'activeTabId'
    | 'secondaryTabId'
    | 'splitMode'
    | 'sidebarOpen'
    | 'sidebarWidth'
    | 'bottomDockOpen'
    | 'bottomDockHeight'
    | 'expandedNodes'
    | 'overviewViewMode'
    | 'rightInspectorOpen'
    | 'rightInspectorWidth'
  >,
): DbPersistedWorkspaceSession {
  const safeTabs: DbTab[] = [];
  const seenIds = new Set<string>();
  for (const tab of state.tabs) {
    if (safeTabs.length >= MAX_PERSISTED_TABS) break;
    const cleaned = sanitizeTabForPersistence(tab);
    if (!cleaned || seenIds.has(cleaned.id)) continue;
    seenIds.add(cleaned.id);
    safeTabs.push(cleaned);
  }
  const activeTabId = state.activeTabId && seenIds.has(state.activeTabId) ? state.activeTabId : safeTabs[0]?.id;
  const secondaryTabId = state.secondaryTabId && seenIds.has(state.secondaryTabId) ? state.secondaryTabId : undefined;
  return {
    version: 1,
    tabs: safeTabs,
    ...(activeTabId ? { activeTabId } : {}),
    ...(secondaryTabId ? { secondaryTabId } : {}),
    splitMode: VALID_SPLIT_MODES.has(state.splitMode) ? state.splitMode : 'single',
    sidebarOpen: Boolean(state.sidebarOpen),
    sidebarWidth: clampNumber(state.sidebarWidth, 220, 480, 276),
    bottomDockOpen: Boolean(state.bottomDockOpen),
    bottomDockHeight: clampNumber(state.bottomDockHeight, 140, 480, 220),
    expandedNodes: sanitizeExpandedNodes(state.expandedNodes),
    overviewViewMode: VALID_OVERVIEW_MODES.has(state.overviewViewMode) ? state.overviewViewMode : 'details',
    rightInspectorOpen: Boolean(state.rightInspectorOpen),
    rightInspectorWidth: clampNumber(state.rightInspectorWidth, 220, 520, 300),
  };
}

export function saveWorkspaceSession(
  state?: Parameters<typeof buildPersistedWorkspaceSession>[0],
): boolean {
  const storage = getStorage();
  if (!storage) return false;
  try {
    const payload = buildPersistedWorkspaceSession(state ?? useDbStore.getState());
    storage.setItem(DB_SESSION_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

export function loadWorkspaceSession(validConnectionIds?: ReadonlySet<string>): DbPersistedWorkspaceSession | null {
  const storage = getStorage();
  if (!storage) return null;
  try {
    const raw = storage.getItem(DB_SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    if (rec.version !== 1) return null;

    const rawTabs = Array.isArray(rec.tabs) ? rec.tabs : [];
    const safeTabs: DbTab[] = [];
    const seenIds = new Set<string>();
    for (const item of rawTabs) {
      if (safeTabs.length >= MAX_PERSISTED_TABS) break;
      const cleaned = sanitizeTabForPersistence(item, validConnectionIds);
      if (!cleaned || seenIds.has(cleaned.id)) continue;
      seenIds.add(cleaned.id);
      safeTabs.push(cleaned);
    }

    const activeTabId = typeof rec.activeTabId === 'string' && seenIds.has(rec.activeTabId)
      ? rec.activeTabId
      : safeTabs[0]?.id;
    const secondaryTabId = typeof rec.secondaryTabId === 'string' && seenIds.has(rec.secondaryTabId)
      ? rec.secondaryTabId
      : undefined;
    const splitMode: DbSplitMode = rec.splitMode === 'split-h' ? 'split-h' : 'single';
    const overviewViewMode: DbOverviewViewMode =
      rec.overviewViewMode === 'icons' || rec.overviewViewMode === 'list' || rec.overviewViewMode === 'details'
        ? rec.overviewViewMode
        : 'details';

    return {
      version: 1,
      tabs: safeTabs,
      ...(activeTabId ? { activeTabId } : {}),
      ...(secondaryTabId ? { secondaryTabId } : {}),
      splitMode,
      sidebarOpen: typeof rec.sidebarOpen === 'boolean' ? rec.sidebarOpen : true,
      sidebarWidth: clampNumber(rec.sidebarWidth, 220, 480, 276),
      bottomDockOpen: typeof rec.bottomDockOpen === 'boolean' ? rec.bottomDockOpen : false,
      bottomDockHeight: clampNumber(rec.bottomDockHeight, 140, 480, 220),
      expandedNodes: sanitizeExpandedNodes(rec.expandedNodes),
      overviewViewMode,
      rightInspectorOpen: typeof rec.rightInspectorOpen === 'boolean' ? rec.rightInspectorOpen : true,
      rightInspectorWidth: clampNumber(rec.rightInspectorWidth, 220, 520, 300),
    };
  } catch {
    return null;
  }
}

export function clearWorkspaceSession(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(DB_SESSION_STORAGE_KEY);
  } catch {
    /* ignore storage errors */
  }
}

export interface DbGlobalSearchSnapshot {
  selectedConnIds: string[];
  query: string;
  lastExecutedQuery: string;
  scope: DbSearchScope;
  matchMode: DbSearchMatchMode;
  caseSensitive: boolean;
  maxHits: number;
  databasesText: string;
  hits: DbSearchHit[];
  doneInfo?: DbSearchDoneEventData;
}

const notifiedAutomationRunKeys = new Set<string>();

export function claimAutomationDesktopNotify(key: string): boolean {
  if (notifiedAutomationRunKeys.has(key)) return false;
  notifiedAutomationRunKeys.add(key);
  if (notifiedAutomationRunKeys.size > 500) {
    const first = notifiedAutomationRunKeys.values().next().value;
    if (first !== undefined) notifiedAutomationRunKeys.delete(first);
  }
  return true;
}

export interface DbWorkspaceStoreState {
  groups: DbGroup[];
  connections: DbConnection[];
  sessions: Record<string, DbSessionSummary>;
  connSessionMap: Record<string, string>;
  favorites: DbFavorite[];
  savedQueries: DbSavedQuery[];
  snippets: DbQuerySnippet[];
  history: DbQueryHistoryItem[];
  jobs: DbJobSummary[];
  profiles: DbProfile[];
  models: DbModelSummary[];
  biDashboards: DbBiDashboard[];
  automationBatches: DbAutomationBatch[];
  backupsByConn: Record<string, DbBackupRecord[]>;
  remoteSyncStatus: Record<string, DbSqliteRemoteSyncResult>;
  globalSearchSnapshots: Record<string, DbGlobalSearchSnapshot>;

  sidebarTab: DbSidebarTab;
  sidebarOpen: boolean;
  sidebarWidth: number;
  inspectorOpen: boolean;
  rightInspectorOpen: boolean;
  rightInspectorWidth: number;
  overviewViewMode: DbOverviewViewMode;
  searchQuery: string;
  onlineOnly: boolean;
  hostFilterId?: string;
  expandedNodes: Record<string, boolean>;
  treeObjects: Record<string, DbObjectSummary[]>;
  treeLoading: Record<string, boolean>;
  selectedNode?: DbTreeSelection;
  inspectedObject?: DbTableInspect;

  tabs: DbTab[];
  activeTabId?: string;
  splitMode: DbSplitMode;
  secondaryTabId?: string;
  focusedPane: 'primary' | 'secondary';

  bottomDockOpen: boolean;
  bottomDockHeight: number;
  bottomTab: DbBottomTab;
  messages: DbLogMessage[];

  setGroups: (groups: DbGroup[]) => void;
  setConnections: (connections: DbConnection[]) => void;
  upsertConnection: (connection: DbConnection) => void;
  removeConnection: (connectionId: string) => void;
  setSessions: (sessions: DbSessionSummary[]) => void;
  upsertSession: (session: DbSessionSummary, setDefault?: boolean) => void;
  applySessionStateEvent: (event: DbSessionStateEventData) => void;
  removeSession: (sessionId: string) => void;
  setFavorites: (favorites: DbFavorite[]) => void;
  setSavedQueries: (queries: DbSavedQuery[]) => void;
  setSnippets: (snippets: DbQuerySnippet[]) => void;
  setHistory: (history: DbQueryHistoryItem[]) => void;
  setJobs: (jobs: DbJobSummary[]) => void;
  upsertJob: (job: DbJobSummary) => void;
  setProfiles: (profiles: DbProfile[]) => void;
  setModels: (models: DbModelSummary[]) => void;
  setBiDashboards: (dashboards: DbBiDashboard[]) => void;
  setAutomationBatches: (batches: DbAutomationBatch[]) => void;
  setBackupsForConn: (key: string, backups: DbBackupRecord[]) => void;
  setRemoteSyncStatus: (connectionId: string, status: DbSqliteRemoteSyncResult) => void;
  setGlobalSearchSnapshot: (tabId: string, snapshot?: DbGlobalSearchSnapshot) => void;

  setSidebarTab: (tab: DbSidebarTab) => void;
  setSidebarOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setSidebarWidth: (width: number) => void;
  setInspectorOpen: (open: boolean) => void;
  toggleInspector: () => void;
  setRightInspectorOpen: (open: boolean) => void;
  toggleRightInspector: () => void;
  setRightInspectorWidth: (width: number) => void;
  setOverviewViewMode: (mode: DbOverviewViewMode) => void;
  setSearchQuery: (query: string) => void;
  setOnlineOnly: (onlineOnly: boolean) => void;
  setHostFilterId: (hostId?: string) => void;
  toggleNodeExpanded: (key: string, force?: boolean) => void;
  collapseAllNodes: () => void;
  setTreeObjects: (key: string, items: DbObjectSummary[]) => void;
  setTreeLoading: (key: string, loading: boolean) => void;
  setSelectedNode: (node?: DbTreeSelection) => void;
  setInspectedObject: (info?: DbTableInspect) => void;

  openTab: (tab: DbTab, pane?: 'primary' | 'secondary') => void;
  updateTab: (tabId: string, patch: Partial<DbTab>) => void;
  closeTab: (tabId: string) => void;
  closeOtherTabs: (tabId: string) => void;
  closeRightTabs: (tabId: string) => void;
  closeAllTabs: () => void;
  togglePinTab: (tabId: string) => void;
  activateTab: (tabId: string, pane?: 'primary' | 'secondary') => void;
  setSplitMode: (mode: DbSplitMode) => void;
  toggleSplitMode: () => void;
  moveTabToSecondary: (tabId: string) => void;
  setFocusedPane: (pane: 'primary' | 'secondary') => void;

  setBottomDockOpen: (open: boolean) => void;
  toggleBottomDock: () => void;
  setBottomDockHeight: (height: number) => void;
  setBottomTab: (tab: DbBottomTab) => void;
  pushMessage: (level: DbLogMessage['level'], source: string, text: string) => void;
  clearMessages: () => void;
  hydrateWorkspaceSession: (session: DbPersistedWorkspaceSession) => void;
  reset: (opts?: { keepPersisted?: boolean }) => void;
}

const MAX_MESSAGES = 300;

let msgSeq = 1;

function createInitialState() {
  return {
    groups: [] as DbGroup[],
    connections: [] as DbConnection[],
    sessions: {} as Record<string, DbSessionSummary>,
    connSessionMap: {} as Record<string, string>,
    favorites: [] as DbFavorite[],
    savedQueries: [] as DbSavedQuery[],
    snippets: [] as DbQuerySnippet[],
    history: [] as DbQueryHistoryItem[],
    jobs: [] as DbJobSummary[],
    profiles: [] as DbProfile[],
    models: [] as DbModelSummary[],
    biDashboards: [] as DbBiDashboard[],
    automationBatches: [] as DbAutomationBatch[],
    backupsByConn: {} as Record<string, DbBackupRecord[]>,
    remoteSyncStatus: {} as Record<string, DbSqliteRemoteSyncResult>,
    globalSearchSnapshots: {} as Record<string, DbGlobalSearchSnapshot>,

    sidebarTab: 'connections' as DbSidebarTab,
    sidebarOpen: true,
    sidebarWidth: 276,
    inspectorOpen: true,
    rightInspectorOpen: true,
    rightInspectorWidth: 300,
    overviewViewMode: 'details' as DbOverviewViewMode,
    searchQuery: '',
    onlineOnly: false,
    hostFilterId: undefined as string | undefined,
    expandedNodes: {} as Record<string, boolean>,
    treeObjects: {} as Record<string, DbObjectSummary[]>,
    treeLoading: {} as Record<string, boolean>,
    selectedNode: undefined as DbTreeSelection | undefined,
    inspectedObject: undefined as DbTableInspect | undefined,

    tabs: [] as DbTab[],
    activeTabId: undefined as string | undefined,
    splitMode: 'single' as DbSplitMode,
    secondaryTabId: undefined as string | undefined,
    focusedPane: 'primary' as 'primary' | 'secondary',

    bottomDockOpen: false,
    bottomDockHeight: 220,
    bottomTab: 'messages' as DbBottomTab,
    messages: [] as DbLogMessage[],
  };
}

export const useDbStore = create<DbWorkspaceStoreState>((set) => ({
  ...createInitialState(),

  setGroups: (groups) => set({ groups }),
  setConnections: (connections) => set({ connections }),
  upsertConnection: (connection) =>
    set((state) => ({
      connections: state.connections.some((item) => item.id === connection.id)
        ? state.connections.map((item) => (item.id === connection.id ? connection : item))
        : [...state.connections, connection],
    })),
  removeConnection: (connectionId) =>
    set((state) => {
      const nextSessions = { ...state.sessions };
      for (const [sid, sess] of Object.entries(nextSessions)) {
        if (sess.connectionId === connectionId) delete nextSessions[sid];
      }
      const nextMap = { ...state.connSessionMap };
      delete nextMap[connectionId];
      const nextSync = { ...state.remoteSyncStatus };
      delete nextSync[connectionId];
      const nextBackups: Record<string, DbBackupRecord[]> = {};
      for (const [k, v] of Object.entries(state.backupsByConn)) {
        if (!k.startsWith(`${connectionId}::`)) nextBackups[k] = v;
      }
      const remainingTabs = state.tabs.filter((tab) => tab.connectionId !== connectionId);
      const nextActive = remainingTabs.some((t) => t.id === state.activeTabId) ? state.activeTabId : remainingTabs[0]?.id;
      const nextSecondary = remainingTabs.some((t) => t.id === state.secondaryTabId) ? state.secondaryTabId : undefined;
      return {
        connections: state.connections.filter((item) => item.id !== connectionId),
        sessions: nextSessions,
        connSessionMap: nextMap,
        remoteSyncStatus: nextSync,
        backupsByConn: nextBackups,
        tabs: remainingTabs,
        activeTabId: nextActive,
        secondaryTabId: nextSecondary,
      };
    }),
  setSessions: (list) =>
    set((state) => {
      const sessions: Record<string, DbSessionSummary> = {};
      const connSessionMap: Record<string, string> = { ...state.connSessionMap };
      for (const item of list) {
        if (item.state === 'closed') continue;
        sessions[item.sessionId] = item;
        if (!connSessionMap[item.connectionId] || !sessions[connSessionMap[item.connectionId]]) {
          connSessionMap[item.connectionId] = item.sessionId;
        }
      }
      for (const [cid, sid] of Object.entries(connSessionMap)) {
        if (!sessions[sid]) delete connSessionMap[cid];
      }
      return { sessions, connSessionMap };
    }),
  upsertSession: (session, setDefault = true) =>
    set((state) => {
      if (session.state === 'closed') {
        const nextSessions = { ...state.sessions };
        delete nextSessions[session.sessionId];
        const nextMap = { ...state.connSessionMap };
        if (nextMap[session.connectionId] === session.sessionId) {
          const fallback = Object.values(nextSessions).find((s) => s.connectionId === session.connectionId);
          if (fallback) nextMap[session.connectionId] = fallback.sessionId;
          else delete nextMap[session.connectionId];
        }
        return { sessions: nextSessions, connSessionMap: nextMap };
      }
      const nextMap = { ...state.connSessionMap };
      if (setDefault || !nextMap[session.connectionId]) {
        nextMap[session.connectionId] = session.sessionId;
      }
      return {
        sessions: { ...state.sessions, [session.sessionId]: session },
        connSessionMap: nextMap,
      };
    }),
  applySessionStateEvent: (event) =>
    set((state) => {
      const existing = state.sessions[event.sessionId];
      if (event.state === 'closed') {
        const nextSessions = { ...state.sessions };
        delete nextSessions[event.sessionId];
        const nextMap = { ...state.connSessionMap };
        if (nextMap[event.connectionId] === event.sessionId) {
          const fallback = Object.values(nextSessions).find((s) => s.connectionId === event.connectionId);
          if (fallback) nextMap[event.connectionId] = fallback.sessionId;
          else delete nextMap[event.connectionId];
        }
        return { sessions: nextSessions, connSessionMap: nextMap };
      }
      if (!existing) return state;
      return {
        sessions: {
          ...state.sessions,
          [event.sessionId]: {
            ...existing,
            state: event.state,
            databaseName: event.databaseName ?? existing.databaseName,
            schemaName: event.schemaName ?? existing.schemaName,
            readOnly: event.readOnly,
            inTransaction: event.inTransaction,
            savepoints: event.savepoints ?? existing.savepoints,
            activeExecutionId: event.activeExecutionId,
            lastActivityAt: new Date().toISOString(),
          },
        },
      };
    }),
  removeSession: (sessionId) =>
    set((state) => {
      const removed = state.sessions[sessionId];
      if (!removed) return state;
      const nextSessions = { ...state.sessions };
      delete nextSessions[sessionId];
      const nextMap = { ...state.connSessionMap };
      if (nextMap[removed.connectionId] === sessionId) {
        const fallback = Object.values(nextSessions).find((s) => s.connectionId === removed.connectionId);
        if (fallback) nextMap[removed.connectionId] = fallback.sessionId;
        else delete nextMap[removed.connectionId];
      }
      return { sessions: nextSessions, connSessionMap: nextMap };
    }),
  setFavorites: (favorites) => set({ favorites }),
  setSavedQueries: (savedQueries) => set({ savedQueries }),
  setSnippets: (snippets) => set({ snippets }),
  setHistory: (history) => set({ history }),
  setJobs: (jobs) => set({ jobs }),
  upsertJob: (job) =>
    set((state) => {
      const existing = state.jobs.find((item) => item.id === job.id);
      if (existing && job.seq < existing.seq) return state;
      const merged = existing
        ? state.jobs.map((item) => (item.id === job.id ? job : item))
        : [job, ...state.jobs];
      merged.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
      return { jobs: merged.slice(0, 200) };
    }),
  setProfiles: (profiles) => set({ profiles }),
  setModels: (models) => set({ models }),
  setBiDashboards: (biDashboards) => set({ biDashboards }),
  setAutomationBatches: (automationBatches) => set({ automationBatches }),
  setBackupsForConn: (key, backups) =>
    set((state) => ({ backupsByConn: { ...state.backupsByConn, [key]: backups } })),
  setRemoteSyncStatus: (connectionId, status) =>
    set((state) => ({ remoteSyncStatus: { ...state.remoteSyncStatus, [connectionId]: status } })),
  setGlobalSearchSnapshot: (tabId, snapshot) =>
    set((state) => {
      const next = { ...state.globalSearchSnapshots };
      if (!snapshot) delete next[tabId];
      else next[tabId] = snapshot;
      return { globalSearchSnapshots: next };
    }),

  setSidebarTab: (sidebarTab) => set({ sidebarTab }),
  setSidebarOpen: (sidebarOpen) => set({ sidebarOpen }),
  toggleSidebar: () => set((state) => ({ sidebarOpen: !state.sidebarOpen })),
  setSidebarWidth: (width) => set({ sidebarWidth: Math.min(480, Math.max(220, Math.round(width))) }),
  setInspectorOpen: (inspectorOpen) => set({ inspectorOpen }),
  toggleInspector: () => set((state) => ({ inspectorOpen: !state.inspectorOpen })),
  setRightInspectorOpen: (rightInspectorOpen) => set({ rightInspectorOpen }),
  toggleRightInspector: () => set((state) => ({ rightInspectorOpen: !state.rightInspectorOpen })),
  setRightInspectorWidth: (width) => set({ rightInspectorWidth: Math.min(520, Math.max(220, Math.round(width))) }),
  setOverviewViewMode: (overviewViewMode) => set({ overviewViewMode }),
  setSearchQuery: (searchQuery) => set({ searchQuery }),
  setOnlineOnly: (onlineOnly) => set({ onlineOnly }),
  setHostFilterId: (hostFilterId) => set({ hostFilterId }),
  toggleNodeExpanded: (key, force) =>
    set((state) => ({
      expandedNodes: {
        ...state.expandedNodes,
        [key]: force !== undefined ? force : !state.expandedNodes[key],
      },
    })),
  collapseAllNodes: () => set({ expandedNodes: {} }),
  setTreeObjects: (key, items) =>
    set((state) => ({ treeObjects: { ...state.treeObjects, [key]: items } })),
  setTreeLoading: (key, loading) =>
    set((state) => ({ treeLoading: { ...state.treeLoading, [key]: loading } })),
  setSelectedNode: (selectedNode) => set({ selectedNode }),
  setInspectedObject: (inspectedObject) => set({ inspectedObject }),

  openTab: (tab, pane) =>
    set((state) => {
      const targetPane = pane ?? state.focusedPane;
      const exists = state.tabs.some((item) => item.id === tab.id);
      const nextTabs = exists ? state.tabs : [...state.tabs, tab];
      if (state.splitMode === 'split-h' && targetPane === 'secondary') {
        return { tabs: nextTabs, secondaryTabId: tab.id, focusedPane: 'secondary' };
      }
      return {
        tabs: nextTabs,
        activeTabId: tab.id,
        focusedPane: 'primary',
      };
    }),
  updateTab: (tabId, patch) =>
    set((state) => ({
      tabs: state.tabs.map((tab) => (tab.id === tabId ? ({ ...tab, ...patch } as DbTab) : tab)),
    })),
  closeTab: (tabId) =>
    set((state) => {
      const target = state.tabs.find((t) => t.id === tabId);
      if (!target || target.pinned) return state;
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      const nextTabs = state.tabs.filter((t) => t.id !== tabId);
      let nextActive = state.activeTabId;
      let nextSecondary = state.secondaryTabId;
      if (nextActive === tabId) {
        nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)]?.id;
      }
      if (nextSecondary === tabId) {
        nextSecondary = nextTabs.find((t) => t.id !== nextActive)?.id;
      }
      const nextSnapshots = { ...state.globalSearchSnapshots };
      delete nextSnapshots[tabId];
      return { tabs: nextTabs, activeTabId: nextActive, secondaryTabId: nextSecondary, globalSearchSnapshots: nextSnapshots };
    }),
  closeOtherTabs: (tabId) =>
    set((state) => {
      const nextTabs = state.tabs.filter((t) => t.id === tabId || t.pinned);
      return {
        tabs: nextTabs,
        activeTabId: nextTabs.some((t) => t.id === tabId) ? tabId : nextTabs[0]?.id,
        secondaryTabId: nextTabs.some((t) => t.id === state.secondaryTabId) ? state.secondaryTabId : undefined,
      };
    }),
  closeRightTabs: (tabId) =>
    set((state) => {
      const idx = state.tabs.findIndex((t) => t.id === tabId);
      if (idx < 0) return state;
      const nextTabs = state.tabs.filter((t, i) => i <= idx || t.pinned);
      return {
        tabs: nextTabs,
        activeTabId: nextTabs.some((t) => t.id === state.activeTabId) ? state.activeTabId : tabId,
        secondaryTabId: nextTabs.some((t) => t.id === state.secondaryTabId) ? state.secondaryTabId : undefined,
      };
    }),
  closeAllTabs: () =>
    set((state) => {
      const pinned = state.tabs.filter((t) => t.pinned);
      return { tabs: pinned, activeTabId: pinned[0]?.id, secondaryTabId: pinned[1]?.id };
    }),
  togglePinTab: (tabId) =>
    set((state) => {
      const nextTabs = state.tabs.map((t) => (t.id === tabId ? { ...t, pinned: !t.pinned } : t));
      nextTabs.sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
      return { tabs: nextTabs };
    }),
  activateTab: (tabId, pane) =>
    set((state) => {
      const targetPane = pane ?? (state.splitMode === 'split-h' && state.secondaryTabId === tabId ? 'secondary' : 'primary');
      if (targetPane === 'secondary' && state.splitMode === 'split-h') {
        return { secondaryTabId: tabId, focusedPane: 'secondary' };
      }
      return { activeTabId: tabId, focusedPane: 'primary' };
    }),
  setSplitMode: (splitMode) =>
    set((state) => {
      if (splitMode === 'single') {
        return { splitMode, focusedPane: 'primary' };
      }
      const secondary =
        state.secondaryTabId && state.tabs.some((t) => t.id === state.secondaryTabId)
          ? state.secondaryTabId
          : state.tabs.find((t) => t.id !== state.activeTabId)?.id ?? state.activeTabId;
      return { splitMode, secondaryTabId: secondary };
    }),
  toggleSplitMode: () =>
    set((state) => {
      if (state.splitMode === 'split-h') {
        return { splitMode: 'single', focusedPane: 'primary' };
      }
      const secondary =
        state.secondaryTabId && state.tabs.some((t) => t.id === state.secondaryTabId)
          ? state.secondaryTabId
          : state.tabs.find((t) => t.id !== state.activeTabId)?.id ?? state.activeTabId;
      return { splitMode: 'split-h', secondaryTabId: secondary };
    }),
  moveTabToSecondary: (tabId) =>
    set((state) => {
      let nextActive = state.activeTabId;
      if (nextActive === tabId) {
        nextActive = state.tabs.find((t) => t.id !== tabId)?.id ?? tabId;
      }
      return { splitMode: 'split-h', activeTabId: nextActive, secondaryTabId: tabId, focusedPane: 'secondary' };
    }),
  setFocusedPane: (focusedPane) => set({ focusedPane }),

  setBottomDockOpen: (bottomDockOpen) => set({ bottomDockOpen }),
  toggleBottomDock: () => set((state) => ({ bottomDockOpen: !state.bottomDockOpen })),
  setBottomDockHeight: (height) => set({ bottomDockHeight: Math.min(480, Math.max(140, Math.round(height))) }),
  setBottomTab: (bottomTab) => set({ bottomTab, bottomDockOpen: true }),
  pushMessage: (level, source, text) =>
    set((state) => ({
      messages: [
        { id: `msg-${msgSeq++}`, at: new Date().toISOString(), level, source, text },
        ...state.messages,
      ].slice(0, MAX_MESSAGES),
    })),
  clearMessages: () => set({ messages: [] }),
  hydrateWorkspaceSession: (session) =>
    set((state) => ({
      tabs: state.tabs.length > 0 ? state.tabs : session.tabs,
      activeTabId: state.tabs.length > 0 ? state.activeTabId : session.activeTabId,
      secondaryTabId: state.tabs.length > 0 ? state.secondaryTabId : session.secondaryTabId,
      splitMode: session.splitMode,
      sidebarOpen: session.sidebarOpen,
      sidebarWidth: session.sidebarWidth,
      bottomDockOpen: session.bottomDockOpen,
      bottomDockHeight: session.bottomDockHeight,
      expandedNodes: Object.keys(state.expandedNodes).length > 0 ? state.expandedNodes : session.expandedNodes,
      overviewViewMode: session.overviewViewMode,
      rightInspectorOpen: session.rightInspectorOpen,
      rightInspectorWidth: session.rightInspectorWidth,
    })),
  reset: (opts) => {
    notifiedAutomationRunKeys.clear();
    if (!opts?.keepPersisted) {
      clearWorkspaceSession();
    }
    set(createInitialState());
  },
}));
