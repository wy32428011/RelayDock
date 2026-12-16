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
  DbSidebarTab,
  DbSplitMode,
  DbTab,
  DbTreeSelection,
} from './types';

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
  reset: () => void;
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
  reset: () => {
    notifiedAutomationRunKeys.clear();
    set(createInitialState());
  },
}));
