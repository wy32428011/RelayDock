import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  Activity, Archive, ArrowRightLeft, BarChart3, Bookmark, BookOpen, Check, ChevronDown, ChevronRight, Clock3, Cloud, CloudDownload, CloudUpload, Code2,
  Columns3, Copy, Database, Download, Edit3, Eye, FileBox, FileCode2, FileKey2, FileText, Folder, FolderGit2, FolderInput, FolderPlus,
  FolderTree, GitBranch, GitCompare, Hash, Key, KeyRound, Layers, LayoutGrid, Link2, ListChecks, Lock, Minimize2, Palette, PenTool,
  Play, PlugZap, Plus, Radio, RefreshCw, RotateCcw, Search, Server, Shield, Sparkles,
  Star, Table2, Terminal, Trash2, Upload, Users, Wrench, Zap,
} from 'lucide-react';
import type {
  DbAutomationBatch,
  DbBackupRecord,
  DbBiDashboard,
  DbConnection,
  DbFavorite,
  DbGroup,
  DbMaintainAction,
  DbModelSummary,
  DbObjectKind,
  DbObjectSummary,
  DbProfile,
  DbProfileKind,
  DbSavedQuery,
  DbSessionSummary,
  DbSqliteRemoteSyncResult,
  DbTableInspect,
  Host,
} from '@relaydock/protocol';
import { dbMaintainActions } from '@relaydock/protocol';
import { bytesLabel, timeLabel } from '../../core';
import { Badge, Spinner } from '../../ui';
import { DbEngineJewelIcon } from '../../icons';
import type {
  DbDesignerObjectKind,
  DbEsSubTab,
  DbModelerReverseTarget,
  DbSidebarTab,
  DbTreeSelection,
  DbWorkspaceSyncSection,
} from './types';
import {
  DB_ENV_META,
  DB_MAINTAIN_ACTION_LABELS,
  DB_MODEL_TYPE_LABELS,
  DB_OBJECT_KIND_LABELS,
  DB_PROFILE_KIND_LABELS,
  getEngineMeta,
  makeNodeKey,
  parseRemoteBackupPath,
  suggestConfigPathForEngine,
} from './utils';

const TABLE_MAINTAIN_ACTIONS: readonly DbMaintainAction[] = dbMaintainActions.filter(
  (a) => a === 'analyze' || a === 'optimize' || a === 'vacuum' || a === 'reindex' || a === 'check' || a === 'repair',
);

const DB_CONNECTION_COLOR_PRESETS: ReadonlyArray<{ hex: string; label: string }> = [
  { hex: '#2f9e6f', label: '翡翠绿' },
  { hex: '#3b82f6', label: '天空蓝' },
  { hex: '#8b5cf6', label: '紫罗兰' },
  { hex: '#d97706', label: '琥珀橙' },
  { hex: '#dc2626', label: '警示红' },
  { hex: '#0ea5e9', label: '青蓝色' },
  { hex: '#64748b', label: '石板灰' },
];

function supportsCreateDatabase(engine: DbConnection['engine']): boolean {
  return (
    engine === 'mysql' ||
    engine === 'mariadb' ||
    engine === 'tidb' ||
    engine === 'oceanbase_mysql' ||
    engine === 'postgresql' ||
    engine === 'kingbase' ||
    engine === 'opengauss' ||
    engine === 'mssql' ||
    engine === 'clickhouse'
  );
}

interface TreeMenuState {
  x: number;
  y: number;
  target:
    | { type: 'group'; group: DbGroup }
    | { type: 'connection'; conn: DbConnection; session?: DbSessionSummary }
    | { type: 'database'; conn: DbConnection; database: string }
    | { type: 'schema'; conn: DbConnection; database: string; schema: string }
    | { type: 'category'; conn: DbConnection; database?: string; schema?: string; kind: DbObjectKind }
    | { type: 'object'; conn: DbConnection; database?: string; schema?: string; kind: DbObjectKind; name: string }
    | { type: 'saved_query'; query: DbSavedQuery }
    | { type: 'backup_folder'; conn: DbConnection; database?: string }
    | { type: 'backup'; conn: DbConnection; database?: string; backup: DbBackupRecord };
}

function isDesignableObjectKind(kind: DbObjectKind): kind is DbDesignerObjectKind {
  return (
    kind === 'table' ||
    kind === 'view' ||
    kind === 'materialized_view' ||
    kind === 'function' ||
    kind === 'procedure' ||
    kind === 'event' ||
    kind === 'sequence'
  );
}

export interface DbExplorerSidebarProps {
  width: number;
  hosts: Host[];
  groups: DbGroup[];
  connections: DbConnection[];
  sessions: Record<string, DbSessionSummary>;
  connSessionMap: Record<string, string>;
  favorites: DbFavorite[];
  savedQueries: DbSavedQuery[];
  profiles: DbProfile[];
  models: DbModelSummary[];
  biDashboards: DbBiDashboard[];
  automationBatches: DbAutomationBatch[];
  backupsByConn: Record<string, DbBackupRecord[]>;
  remoteSyncStatus: Record<string, DbSqliteRemoteSyncResult>;
  sidebarTab: DbSidebarTab;
  inspectorOpen: boolean;
  searchQuery: string;
  onlineOnly: boolean;
  hostFilterId?: string;
  expandedNodes: Record<string, boolean>;
  treeObjects: Record<string, DbObjectSummary[]>;
  treeLoading: Record<string, boolean>;
  selectedNode?: DbTreeSelection;
  inspectedObject?: DbTableInspect;
  onSidebarTab: (tab: DbSidebarTab) => void;
  onSearchQuery: (q: string) => void;
  onOnlineOnly: (v: boolean) => void;
  onClearHostFilter: () => void;
  onRefreshAll: () => void;
  onCollapseAll: () => void;
  onToggleInspector: () => void;
  onToggleNode: (key: string) => void;
  onSelectNode: (sel: DbTreeSelection) => void;
  onConnect: (conn: DbConnection) => Promise<void>;
  onDisconnect: (conn: DbConnection) => Promise<void>;
  onLoadChildren: (conn: DbConnection, database?: string, schema?: string, kind?: DbObjectKind) => Promise<void>;
  onLoadEsIndices: (conn: DbConnection) => Promise<void>;
  onLoadBackups: (conn: DbConnection, database?: string) => Promise<void>;
  onInspectTable: (conn: DbConnection, database: string | undefined, schema: string | undefined, kind: DbObjectKind, name: string) => Promise<void>;
  onOpenOverview: (conn: DbConnection, database: string | undefined, schema: string | undefined, kind: DbObjectKind) => void;
  onOpenTable: (conn: DbConnection, database: string | undefined, schema: string | undefined, name: string, kind: 'table' | 'view' | 'materialized_view') => void;
  onOpenDesigner: (conn: DbConnection, objectKind: DbDesignerObjectKind, objectName?: string, database?: string, schema?: string, isNew?: boolean) => void;
  onOpenDependencies: (conn: DbConnection, objectKind: DbObjectKind, objectName: string, database?: string, schema?: string) => void;
  onMaintainObject: (conn: DbConnection, objectKind: DbObjectKind, objectName: string, action: DbMaintainAction, database?: string, schema?: string) => Promise<void>;
  onRunRoutine?: (conn: DbConnection, kind: 'function' | 'procedure', name: string, database?: string, schema?: string) => void;
  onCreateMongoCollection?: (conn: DbConnection, database: string) => void;
  onCreateOracleObject?: (conn: DbConnection, kind: 'package' | 'synonym' | 'tablespace', database?: string, schema?: string) => void;
  onOpenMongo: (conn: DbConnection, database: string, collection?: string, subTab?: 'documents' | 'aggregate' | 'indexes' | 'gridfs') => void;
  onOpenRedisDb: (conn: DbConnection, redisDb: number, subMode?: 'browse' | 'cli' | 'info' | 'pubsub') => void;
  onOpenEs: (conn: DbConnection, index?: string, subTab?: DbEsSubTab) => void;
  onOpenNewQuery: (conn: DbConnection, database?: string, schema?: string, initialSql?: string, savedQuery?: DbSavedQuery, snippetsOpen?: boolean, initialMode?: 'sql' | 'builder') => void;
  onOpenConsole?: (conn: DbConnection, database?: string, schema?: string) => void;
  onOpenImportWizard: (conn: DbConnection, database?: string, schema?: string, table?: string) => void;
  onOpenExportWizard: (conn: DbConnection, database?: string, schema?: string, table?: string) => void;
  onOpenBackupRestore: (conn: DbConnection, database?: string, tab?: 'backup' | 'restore', restoreMode?: 'execute' | 'extract_sql', backupId?: string) => void;
  onDeleteBackup: (conn: DbConnection, backupId: string, database?: string) => Promise<void>;
  onOpenRemoteSqliteSync: (conn: DbConnection, action?: 'pull' | 'push') => void;
  onOpenSyncTransfer: (mode: 'transfer' | 'schema_sync' | 'data_sync', conn: DbConnection, database?: string, schema?: string, tables?: string[]) => void;
  onOpenDataGen: (conn: DbConnection, database?: string, schema?: string, tables?: string[]) => void;
  onOpenMonitor: (conn: DbConnection) => void;
  onOpenUserAdmin: (conn: DbConnection) => void;
  onOpenGlobalSearch: (connectionIds?: string[]) => void;
  onOpenModeler: (opts?: { modelId?: string; reverseTarget?: Omit<DbModelerReverseTarget, 'nonce'> }) => void;
  onOpenDocGenerator?: (conn: DbConnection, database?: string, schema?: string, tables?: string[]) => void;
  onOpenBiDashboard: (opts?: { workspaceId?: string; dashboardId?: string }) => void;
  onOpenAutomation: (batchId?: string) => void;
  onOpenWorkspaceSync: (section?: DbWorkspaceSyncSection) => void;
  onRunProfile: (profile: DbProfile) => void;
  onDeleteProfile: (id: string) => Promise<void>;
  onEditConnection: (conn: DbConnection) => void;
  onDuplicateConnection: (conn: DbConnection) => void;
  onToggleReadOnly: (conn: DbConnection) => void;
  onDeleteConnection: (conn: DbConnection) => void;
  onCreateDatabase?: (conn: DbConnection) => void;
  onSetConnectionColor?: (conn: DbConnection, color: string) => void;
  onMoveConnectionToFolder?: (conn: DbConnection) => void;
  onRefreshConnection?: (conn: DbConnection) => void;
  onCreateGroup?: () => void;
  onEditGroup?: (group: DbGroup) => void;
  onDeleteGroup?: (group: DbGroup) => void;
  onDeleteSavedQuery: (id: string) => void;
  onAddFavorite: (conn: DbConnection, kind: DbObjectKind, name: string, database?: string, schema?: string) => void;
  onDeleteFavorite: (id: string) => void;
  onOpenFavorite: (fav: DbFavorite) => void;
  onObjectAction: (kind: 'ddl' | 'rename' | 'truncate' | 'drop', conn: DbConnection, objectKind: DbObjectKind, name: string, database?: string, schema?: string) => void;
  onSqlJob: (mode: 'dump_sql' | 'run_sql_file', conn: DbConnection, database?: string) => void;
  onOpenHostTerminal: (hostId: string) => void;
  onOpenHostFiles: (hostId: string, configPath?: string) => void;
  onFocusHostOverview: (hostId: string) => void;
}

export function DbExplorerSidebar(props: DbExplorerSidebarProps) {
  const {
    width, hosts, groups, connections, sessions, connSessionMap, favorites, savedQueries,
    profiles, models, biDashboards, automationBatches, backupsByConn, remoteSyncStatus,
    sidebarTab, inspectorOpen, searchQuery, onlineOnly, hostFilterId,
    expandedNodes, treeObjects, treeLoading, selectedNode, inspectedObject,
  } = props;
  const [menu, setMenu] = useState<TreeMenuState>();
  const [menuPos, setMenuPos] = useState<{ x: number; y: number }>();
  const menuRef = useRef<HTMLDivElement>(null);
  const [colorSubmenuOpen, setColorSubmenuOpen] = useState(false);
  const [toolsSubmenuOpen, setToolsSubmenuOpen] = useState(false);
  const [opsSubmenuOpen, setOpsSubmenuOpen] = useState(false);
  const [maintainSubmenuOpen, setMaintainSubmenuOpen] = useState(false);
  const [profileFilter, setProfileFilter] = useState<DbProfileKind | 'all'>('all');

  const hostById = useMemo(() => new Map(hosts.map((h) => [h.id, h])), [hosts]);

  useEffect(() => {
    if (!menu) return;
    const dismiss = () => {
      setMenu(undefined);
      setMenuPos(undefined);
      setColorSubmenuOpen(false);
      setToolsSubmenuOpen(false);
      setOpsSubmenuOpen(false);
      setMaintainSubmenuOpen(false);
    };
    window.addEventListener('click', dismiss);
    window.addEventListener('keydown', dismiss);
    return () => {
      window.removeEventListener('click', dismiss);
      window.removeEventListener('keydown', dismiss);
    };
  }, [menu]);

  useLayoutEffect(() => {
    if (!menu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    if (!rect.width && !rect.height) return;
    const clampedHeight = Math.min(rect.height, Math.max(120, window.innerHeight - 16));
    const clampedX = Math.max(8, Math.min(menu.x, window.innerWidth - rect.width - 8));
    const clampedY = Math.max(8, Math.min(menu.y, window.innerHeight - clampedHeight - 8));
    setMenuPos((prev) => (prev && prev.x === clampedX && prev.y === clampedY ? prev : { x: clampedX, y: clampedY }));
  }, [menu]);

  const needle = searchQuery.trim().toLowerCase();

  const visibleConnections = useMemo(() => {
    return connections.filter((conn) => {
      if (hostFilterId && conn.sshHostId !== hostFilterId && conn.sourceHostId !== hostFilterId) return false;
      const isOnline = Boolean(connSessionMap[conn.id] && sessions[connSessionMap[conn.id]]);
      if (onlineOnly && !isOnline) return false;
      if (!needle) return true;
      if (`${conn.name} ${conn.host} ${conn.engine} ${conn.databaseName ?? ''}`.toLowerCase().includes(needle)) return true;
      for (const [k, list] of Object.entries(treeObjects)) {
        if (k.startsWith(`${conn.id}::`) && list.some((obj) => obj.name.toLowerCase().includes(needle))) return true;
      }
      return false;
    });
  }, [connSessionMap, connections, hostFilterId, needle, onlineOnly, sessions, treeObjects]);

  const groupedConnections = useMemo(() => {
    const byGroup = new Map<string, DbConnection[]>();
    for (const g of groups) byGroup.set(g.id, []);
    const ungrouped: DbConnection[] = [];
    for (const conn of visibleConnections) {
      if (conn.groupId && byGroup.has(conn.groupId)) byGroup.get(conn.groupId)!.push(conn);
      else ungrouped.push(conn);
    }
    return { byGroup, ungrouped };
  }, [groups, visibleConnections]);

  const filteredProfiles = useMemo(() => {
    if (profileFilter === 'all') return profiles;
    return profiles.filter((p) => p.kind === profileFilter);
  }, [profileFilter, profiles]);

  function openMenu(event: ReactMouseEvent, target: TreeMenuState['target']) {
    event.preventDefault();
    event.stopPropagation();
    setColorSubmenuOpen(false);
    setToolsSubmenuOpen(false);
    setOpsSubmenuOpen(false);
    setMaintainSubmenuOpen(false);
    const x = Math.max(8, Math.min(event.clientX, window.innerWidth - 240));
    const y = Math.max(8, Math.min(event.clientY, window.innerHeight - 360));
    setMenuPos({ x, y });
    setMenu({ x, y, target });
  }

  function renderCategoryBranch(conn: DbConnection, database: string | undefined, schema: string | undefined, kind: DbObjectKind, label: string, Icon: typeof Table2, depth: number) {
    const nodeKey = makeNodeKey(conn.id, database, schema, kind);
    const expanded = Boolean(expandedNodes[nodeKey]);
    const loading = Boolean(treeLoading[nodeKey]);
    const objects = (treeObjects[nodeKey] ?? []).filter((o) => !needle || o.name.toLowerCase().includes(needle));
    const isSelected = selectedNode?.nodeType === 'category' && selectedNode.connectionId === conn.id && selectedNode.database === database && selectedNode.schema === schema && selectedNode.kind === kind;

    return (
      <li key={nodeKey} role="treeitem" aria-expanded={expanded}>
        <button
          type="button"
          className={`db-tree-row${isSelected ? ' is-selected' : ''}`}
          style={{ paddingInlineStart: `${8 + depth * 14}px` }}
          onClick={() => {
            props.onSelectNode({ nodeType: 'category', connectionId: conn.id, database, schema, kind });
            props.onOpenOverview(conn, database, schema, kind);
            if (!expanded) {
              props.onToggleNode(nodeKey);
              void props.onLoadChildren(conn, database, schema, kind);
            }
          }}
          onContextMenu={(e) => openMenu(e, { type: 'category', conn, database, schema, kind })}
        >
          <span
            className="db-tree-chevron"
            onClick={(e) => {
              e.stopPropagation();
              props.onToggleNode(nodeKey);
              if (!expanded) void props.onLoadChildren(conn, database, schema, kind);
            }}
          >
            {expanded ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          </span>
          <Icon size={13} aria-hidden="true" />
          <span className="db-tree-label">{label}</span>
          {loading ? <Spinner /> : objects.length > 0 && <small className="db-tree-count">{objects.length}</small>}
        </button>

        {expanded && (
          <ul role="group" className="db-tree-children">
            {objects.map((obj) => {
              const objKey = `${nodeKey}::obj::${obj.name}`;
              const objSelected = selectedNode?.nodeType === 'object' && selectedNode.connectionId === conn.id && selectedNode.name === obj.name && selectedNode.kind === kind;
              const objExpanded = Boolean(expandedNodes[objKey]);
              const isInspectable = kind === 'table' || kind === 'view' || kind === 'materialized_view';
              const showDetail = objExpanded && inspectedObject?.name === obj.name && inspectedObject.database === database;

              return (
                <li key={objKey} role="treeitem" aria-expanded={isInspectable ? objExpanded : undefined}>
                  <button
                    type="button"
                    className={`db-tree-row${objSelected ? ' is-selected' : ''}`}
                    style={{ paddingInlineStart: `${8 + (depth + 1) * 14}px` }}
                    onClick={(e) => {
                      props.onSelectNode({ nodeType: 'object', connectionId: conn.id, database, schema, kind, name: obj.name });
                      if (isInspectable && e.detail <= 1) void props.onInspectTable(conn, database, schema, kind, obj.name);
                    }}
                    onDoubleClick={() => {
                      if (conn.engine === 'mongodb' && (kind === 'collection' || kind === 'view')) {
                        props.onOpenMongo(conn, database || conn.databaseName || 'admin', obj.name, 'documents');
                      } else if (kind === 'table' || kind === 'view' || kind === 'materialized_view') {
                        props.onOpenTable(conn, database, schema, obj.name, kind);
                      } else if (isDesignableObjectKind(kind)) {
                        props.onOpenDesigner(conn, kind, obj.name, database, schema, false);
                      } else {
                        props.onObjectAction('ddl', conn, kind, obj.name, database, schema);
                      }
                    }}
                    onContextMenu={(e) => openMenu(e, { type: 'object', conn, database, schema, kind, name: obj.name })}
                  >
                    {isInspectable ? (
                      <span
                        className="db-tree-chevron"
                        onClick={(e) => {
                          e.stopPropagation();
                          props.onToggleNode(objKey);
                          if (!objExpanded) void props.onInspectTable(conn, database, schema, kind, obj.name);
                        }}
                      >
                        {objExpanded ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
                      </span>
                    ) : <span className="db-tree-spacer" />}
                    <Icon size={12} aria-hidden="true" />
                    <span className="db-tree-label" title={obj.comment || obj.name}>{obj.name}</span>
                    {obj.rowCountEstimate !== undefined && <small className="db-tree-count">{obj.rowCountEstimate}</small>}
                  </button>

                  {showDetail && inspectedObject && (
                    <ul role="group" className="db-tree-meta-children" style={{ paddingInlineStart: `${18 + (depth + 1) * 14}px` }}>
                      <li className="db-tree-subhead"><Columns3 size={11} aria-hidden="true" />列 ({inspectedObject.columns.length})</li>
                      {inspectedObject.columns.slice(0, 24).map((col) => (
                        <li key={col.name} className="db-tree-meta-item">
                          {col.primaryKey && <KeyRound size={10} aria-hidden="true" className="db-pk-icon" />}
                          <span>{col.name}</span>
                          <small>{col.type}</small>
                        </li>
                      ))}
                      {inspectedObject.indexes.length > 0 && (
                        <>
                          <li className="db-tree-subhead"><Key size={11} aria-hidden="true" />索引 ({inspectedObject.indexes.length})</li>
                          {inspectedObject.indexes.map((idx) => (
                            <li key={idx.name} className="db-tree-meta-item">
                              <span>{idx.name}</span>
                              <small>{idx.unique ? 'UNIQUE' : 'INDEX'} ({idx.columns.join(', ')})</small>
                            </li>
                          ))}
                        </>
                      )}
                      {inspectedObject.foreignKeys.length > 0 && (
                        <>
                          <li className="db-tree-subhead"><Link2 size={11} aria-hidden="true" />外键 ({inspectedObject.foreignKeys.length})</li>
                          {inspectedObject.foreignKeys.map((fk) => (
                            <li key={fk.name} className="db-tree-meta-item">
                              <span>{fk.columns.join(', ')}</span>
                              <small>→ {fk.refTable}</small>
                            </li>
                          ))}
                        </>
                      )}
                    </ul>
                  )}
                </li>
              );
            })}
            {!loading && objects.length === 0 && (
              <li className="db-tree-empty" style={{ paddingInlineStart: `${22 + depth * 14}px` }}>暂无{label}</li>
            )}
          </ul>
        )}
      </li>
    );
  }

  function renderBackupBranch(conn: DbConnection, database: string | undefined, depth: number) {
    const bkKey = makeNodeKey(conn.id, database, undefined, 'backups');
    const open = Boolean(expandedNodes[bkKey]);
    const list = backupsByConn[bkKey] ?? [];
    return (
      <li key={bkKey} role="treeitem" aria-expanded={open}>
        <button
          type="button"
          className="db-tree-row"
          style={{ paddingInlineStart: `${8 + depth * 14}px` }}
          onClick={() => {
            props.onSelectNode({ nodeType: 'backup_folder', connectionId: conn.id, database });
            props.onToggleNode(bkKey);
            if (!open) void props.onLoadBackups(conn, database);
          }}
          onContextMenu={(e) => openMenu(e, { type: 'backup_folder', conn, database })}
        >
          <span className="db-tree-chevron">
            {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
          </span>
          <Archive size={13} aria-hidden="true" />
          <span className="db-tree-label">备份</span>
          {list.length > 0 && <small className="db-tree-count">{list.length}</small>}
        </button>
        {open && (
          <ul role="group" className="db-tree-children">
            {list.map((bk) => {
              const isRemote = Boolean(parseRemoteBackupPath(bk.storagePath));
              return (
                <li key={bk.id} role="treeitem">
                  <button
                    type="button"
                    className="db-tree-row"
                    style={{ paddingInlineStart: `${22 + depth * 14}px` }}
                    onDoubleClick={() => props.onOpenBackupRestore(conn, database, 'restore', 'execute', bk.id)}
                    onContextMenu={(e) => openMenu(e, { type: 'backup', conn, database, backup: bk })}
                  >
                    <Archive size={12} aria-hidden="true" />
                    <span className="db-tree-label" title={bk.storagePath}>
                      {isRemote ? '[远端] ' : ''}{bk.comment || `${bk.format} · ${timeLabel(bk.createdAt, 'date')}`}
                    </span>
                    <small className="db-tree-count">{bytesLabel(bk.sizeBytes)}</small>
                  </button>
                </li>
              );
            })}
            {list.length === 0 && (
              <li className="db-tree-empty" style={{ paddingInlineStart: `${22 + depth * 14}px` }}>
                <button type="button" className="db-inline-link" onClick={() => props.onOpenBackupRestore(conn, database, 'backup')}>
                  暂无备份 · 点击新建…
                </button>
              </li>
            )}
          </ul>
        )}
      </li>
    );
  }

  function renderRelationalScope(conn: DbConnection, database: string | undefined, schema: string | undefined, depth: number, includeBackup = true) {
    const meta = getEngineMeta(conn.engine);
    const isOracleFamily = conn.engine === 'oracle' || conn.engine === 'oceanbase_oracle';
    const connQueries = savedQueries.filter((q) => q.connectionId === conn.id && (!database || !q.databaseName || q.databaseName === database));
    const savedKey = makeNodeKey(conn.id, database, schema, 'saved_queries');
    const savedOpen = Boolean(expandedNodes[savedKey]);

    return (
      <>
        {renderCategoryBranch(conn, database, schema, 'table', '表', Table2, depth)}
        {renderCategoryBranch(conn, database, schema, 'view', '视图', Eye, depth)}
        {meta.hasMaterializedViews && renderCategoryBranch(conn, database, schema, 'materialized_view', '物化视图', Layers, depth)}
        {renderCategoryBranch(conn, database, schema, 'function', '函数', Code2, depth)}
        {meta.hasProcedures && renderCategoryBranch(conn, database, schema, 'procedure', '存储过程', FileCode2, depth)}
        {meta.hasEvents && renderCategoryBranch(conn, database, schema, 'event', '事件', Sparkles, depth)}
        {meta.hasSequences && renderCategoryBranch(conn, database, schema, 'sequence', '序列', Hash, depth)}
        {meta.hasTriggers && renderCategoryBranch(conn, database, schema, 'trigger', '触发器', Zap, depth)}
        {isOracleFamily && renderCategoryBranch(conn, database, schema, 'package', '程序包', FileBox, depth)}
        {isOracleFamily && renderCategoryBranch(conn, database, schema, 'synonym', '同义词', Link2, depth)}
        {isOracleFamily && renderCategoryBranch(conn, database, schema, 'tablespace', '表空间', Server, depth)}
        {includeBackup && renderBackupBranch(conn, database, depth)}
        <li key={savedKey} role="treeitem" aria-expanded={savedOpen}>
          <button
            type="button"
            className="db-tree-row"
            style={{ paddingInlineStart: `${8 + depth * 14}px` }}
            onClick={() => props.onToggleNode(savedKey)}
          >
            <span className="db-tree-chevron">
              {savedOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
            </span>
            <Bookmark size={13} aria-hidden="true" />
            <span className="db-tree-label">已保存查询</span>
            {connQueries.length > 0 && <small className="db-tree-count">{connQueries.length}</small>}
          </button>
          {savedOpen && (
            <ul role="group" className="db-tree-children">
              {connQueries.map((sq) => (
                <li key={sq.id} role="treeitem">
                  <button
                    type="button"
                    className="db-tree-row"
                    style={{ paddingInlineStart: `${22 + depth * 14}px` }}
                    onDoubleClick={() => props.onOpenNewQuery(conn, database, schema, sq.sqlText, sq)}
                    onContextMenu={(e) => openMenu(e, { type: 'saved_query', query: sq })}
                  >
                    <FileCode2 size={12} aria-hidden="true" />
                    <span className="db-tree-label">{sq.title}</span>
                  </button>
                </li>
              ))}
              {connQueries.length === 0 && (
                <li className="db-tree-empty" style={{ paddingInlineStart: `${22 + depth * 14}px` }}>暂无已保存查询</li>
              )}
            </ul>
          )}
        </li>
      </>
    );
  }

  function renderMongoDatabaseScope(conn: DbConnection, database: string, depth: number) {
    return (
      <>
        {renderCategoryBranch(conn, database, undefined, 'collection', '集合', Layers, depth)}
        {renderCategoryBranch(conn, database, undefined, 'view', '视图', Eye, depth)}
        <li key={`${conn.id}::${database}::gridfs`} role="treeitem">
          <button
            type="button"
            className={`db-tree-row${selectedNode?.nodeType === 'gridfs' && selectedNode.connectionId === conn.id && selectedNode.database === database ? ' is-selected' : ''}`}
            style={{ paddingInlineStart: `${12 + depth * 14}px` }}
            onClick={() => {
              props.onSelectNode({ nodeType: 'gridfs', connectionId: conn.id, database });
              props.onOpenMongo(conn, database, undefined, 'gridfs');
            }}
          >
            <FileBox size={13} aria-hidden="true" />
            <span className="db-tree-label">GridFS 文件桶</span>
          </button>
        </li>
        {renderBackupBranch(conn, database, depth)}
      </>
    );
  }

  function renderConnectionNode(conn: DbConnection, depth: number) {
    const connKey = makeNodeKey(conn.id);
    const expanded = Boolean(expandedNodes[connKey]);
    const sessionId = connSessionMap[conn.id];
    const session = sessionId ? sessions[sessionId] : undefined;
    const isOnline = Boolean(session && session.state !== 'closed' && session.state !== 'disconnected');
    const engineMeta = getEngineMeta(conn.engine);
    const envMeta = DB_ENV_META[conn.envTag];
    const linkedHost = conn.sshHostId ? hostById.get(conn.sshHostId) : conn.sourceHostId ? hostById.get(conn.sourceHostId) : undefined;
    const dbListKey = makeNodeKey(conn.id, undefined, undefined, 'database');
    const esIdxListKey = makeNodeKey(conn.id, undefined, undefined, 'index');
    const databases = treeObjects[dbListKey] ?? [];
    const esIndices = (treeObjects[esIdxListKey] ?? []).filter((o) => !needle || o.name.toLowerCase().includes(needle));
    const loadingDbs = Boolean(treeLoading[dbListKey]);
    const loadingEs = Boolean(treeLoading[esIdxListKey]);
    const isSelected = selectedNode?.nodeType === 'connection' && selectedNode.connectionId === conn.id;
    const isRemoteSqlite = conn.engine === 'sqlite' && conn.transportMode === 'relaydock_host' && Boolean(conn.remoteFilePath);

    return (
      <li key={conn.id} role="treeitem" aria-expanded={expanded}>
        <button
          type="button"
          className={`db-tree-row db-conn-row${isSelected ? ' is-selected' : ''}`}
          style={{
            paddingInlineStart: `${6 + depth * 14}px`,
            borderInlineStartColor: conn.color || envMeta.colorHex,
          }}
          onClick={() => {
            props.onSelectNode({ nodeType: 'connection', connectionId: conn.id });
            if (conn.engine === 'elasticsearch') {
              props.onOpenEs(conn, undefined, 'health');
            }
          }}
          onDoubleClick={() => {
            if (conn.engine === 'elasticsearch') {
              props.onOpenEs(conn, undefined, 'health');
              props.onToggleNode(connKey);
              if (!expanded) void props.onLoadEsIndices(conn);
              return;
            }
            if (conn.engine === 'dm') {
              props.onToggleNode(connKey);
              return;
            }
            if (!isOnline) {
              void props.onConnect(conn);
            } else {
              props.onToggleNode(connKey);
              if (!expanded && conn.engine !== 'redis') {
                if (conn.engine === 'sqlite') {
                  void props.onLoadChildren(conn, conn.databaseName || 'main', undefined, 'table');
                } else if (databases.length === 0) {
                  void props.onLoadChildren(conn, undefined, undefined, 'database');
                }
              }
            }
          }}
          onContextMenu={(e) => openMenu(e, { type: 'connection', conn, session })}
        >
          <span
            className="db-tree-chevron"
            onClick={(e) => {
              e.stopPropagation();
              if (conn.engine === 'elasticsearch') {
                props.onToggleNode(connKey);
                if (!expanded) void props.onLoadEsIndices(conn);
                return;
              }
              if (conn.engine === 'dm') {
                props.onToggleNode(connKey);
                return;
              }
              if (!isOnline && !expanded) {
                void props.onConnect(conn);
              } else {
                props.onToggleNode(connKey);
                if (!expanded && isOnline && conn.engine !== 'redis') {
                  if (conn.engine === 'sqlite') {
                    void props.onLoadChildren(conn, conn.databaseName || 'main', undefined, 'table');
                  } else if (databases.length === 0) {
                    void props.onLoadChildren(conn, undefined, undefined, 'database');
                  }
                }
              }
            }}
          >
            {expanded ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          </span>
          <span className={`db-status-dot${isOnline ? ' is-online' : ''}`} title={isOnline ? '已连接' : '未连接'} />
          <DbEngineJewelIcon engine={conn.engine} size={20} />
          <span className="db-tree-label" title={`${conn.name} (${engineMeta.label})`}>{conn.name}</span>
          <span className="db-conn-icons">
            {isRemoteSqlite && <CloudDownload size={11} aria-hidden="true" className="db-icon-accent" />}
            {conn.readOnly && <Lock size={11} aria-hidden="true" className="db-icon-warn" />}
            {(conn.transportMode === 'relaydock_host' || conn.transportMode === 'standalone_ssh') && (
              <Shield size={11} aria-hidden="true" className="db-icon-accent" />
            )}
            {linkedHost && <Server size={11} aria-hidden="true" className="db-icon-muted" />}
            <small className="db-engine-pill">{engineMeta.shortLabel}</small>
          </span>
        </button>

        {expanded && (
          <ul role="group" className="db-tree-children">
            {conn.engine === 'elasticsearch' ? (
              <>
                <li key={`${conn.id}::es::console`} role="treeitem">
                  <button
                    type="button"
                    className="db-tree-row"
                    style={{ paddingInlineStart: `${12 + (depth + 1) * 14}px` }}
                    onClick={() => props.onOpenEs(conn, undefined, 'health')}
                  >
                    <Activity size={12} aria-hidden="true" />
                    <span className="db-tree-label">集群健康与 REST 控制台</span>
                  </button>
                </li>
                {loadingEs && (
                  <li className="db-tree-empty" style={{ paddingInlineStart: `${24 + depth * 14}px` }}>
                    <Spinner /> 正在加载索引列表…
                  </li>
                )}
                {esIndices.map((idxObj) => {
                  const idxSelected = selectedNode?.nodeType === 'object' && selectedNode.connectionId === conn.id && selectedNode.kind === 'index' && selectedNode.name === idxObj.name;
                  return (
                    <li key={`${conn.id}::es::idx::${idxObj.name}`} role="treeitem">
                      <button
                        type="button"
                        className={`db-tree-row${idxSelected ? ' is-selected' : ''}`}
                        style={{ paddingInlineStart: `${12 + (depth + 1) * 14}px` }}
                        onClick={() => {
                          props.onSelectNode({ nodeType: 'object', connectionId: conn.id, kind: 'index', name: idxObj.name });
                          props.onOpenEs(conn, idxObj.name, 'indices');
                        }}
                      >
                        <Search size={12} aria-hidden="true" />
                        <span className="db-tree-label" title={idxObj.name}>{idxObj.name}</span>
                        {idxObj.rowCountEstimate !== undefined && <small className="db-tree-count">{idxObj.rowCountEstimate}</small>}
                      </button>
                    </li>
                  );
                })}
                {!loadingEs && esIndices.length === 0 && (
                  <li className="db-tree-empty" style={{ paddingInlineStart: `${24 + depth * 14}px` }}>
                    <button type="button" className="db-inline-link" onClick={() => void props.onLoadEsIndices(conn)}>
                      刷新索引列表…
                    </button>
                  </li>
                )}
              </>
            ) : conn.engine === 'dm' ? (
              <li className="db-tree-empty" style={{ paddingInlineStart: `${24 + depth * 14}px` }}>
                <button type="button" className="db-inline-link" onClick={() => props.onOpenModeler()}>
                  建模与 DDL 支持 · 打开 ER 建模画布…
                </button>
              </li>
            ) : !isOnline ? (
              <li className="db-tree-empty" style={{ paddingInlineStart: `${24 + depth * 14}px` }}>
                <button type="button" className="db-inline-link" onClick={() => void props.onConnect(conn)}>点击建立连接…</button>
              </li>
            ) : conn.engine === 'redis' ? (
              Array.from({ length: 16 }, (_, idx) => (
                <li key={`${conn.id}::redis::${idx}`} role="treeitem">
                  <button
                    type="button"
                    className={`db-tree-row${selectedNode?.nodeType === 'redis_db' && selectedNode.connectionId === conn.id && selectedNode.redisDb === idx ? ' is-selected' : ''}`}
                    style={{ paddingInlineStart: `${12 + (depth + 1) * 14}px` }}
                    onClick={() => {
                      props.onSelectNode({ nodeType: 'redis_db', connectionId: conn.id, redisDb: idx });
                      props.onOpenRedisDb(conn, idx);
                    }}
                  >
                    <Key size={13} aria-hidden="true" />
                    <span className="db-tree-label">DB {idx}</span>
                  </button>
                </li>
              ))
            ) : conn.engine === 'sqlite' ? (
              renderRelationalScope(conn, conn.databaseName || 'main', undefined, depth + 1, true)
            ) : (
              <>
                {loadingDbs && <li className="db-tree-empty" style={{ paddingInlineStart: `${24 + depth * 14}px` }}><Spinner /> 正在加载数据库…</li>}
                {databases.map((dbObj) => {
                  const dbKey = makeNodeKey(conn.id, dbObj.name);
                  const dbOpen = Boolean(expandedNodes[dbKey]);
                  const schemaKey = makeNodeKey(conn.id, dbObj.name, undefined, 'schema');
                  const schemas = treeObjects[schemaKey] ?? [];
                  const defaultSchema =
                    conn.engine === 'mssql'
                      ? (conn.options?.mssql?.schema || 'dbo')
                      : conn.engine === 'oracle'
                        ? (conn.options?.oracle?.schema || conn.username || 'PUBLIC')
                        : conn.engine === 'oceanbase_oracle'
                          ? (conn.options?.oceanbaseOracle?.schema || conn.username || 'SYS')
                          : conn.engine === 'kingbase'
                            ? (conn.options?.kingbase?.schema || 'public')
                            : conn.engine === 'opengauss'
                              ? (conn.options?.opengauss?.schema || 'public')
                              : 'public';
                  return (
                    <li key={dbKey} role="treeitem" aria-expanded={dbOpen}>
                      <button
                        type="button"
                        className={`db-tree-row${selectedNode?.nodeType === 'database' && selectedNode.connectionId === conn.id && selectedNode.database === dbObj.name ? ' is-selected' : ''}`}
                        style={{ paddingInlineStart: `${8 + (depth + 1) * 14}px` }}
                        onClick={() => {
                          props.onSelectNode({ nodeType: 'database', connectionId: conn.id, database: dbObj.name });
                          props.onToggleNode(dbKey);
                          if (!dbOpen && engineMeta.hasSchemas) {
                            void props.onLoadChildren(conn, dbObj.name, undefined, 'schema');
                          }
                        }}
                        onContextMenu={(e) => openMenu(e, { type: 'database', conn, database: dbObj.name })}
                      >
                        <span className="db-tree-chevron">
                          {dbOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                        </span>
                        <Layers size={13} aria-hidden="true" />
                        <span className="db-tree-label">{dbObj.name}</span>
                      </button>
                      {dbOpen && (
                        <ul role="group" className="db-tree-children">
                          {conn.engine === 'mongodb' ? (
                            renderMongoDatabaseScope(conn, dbObj.name, depth + 2)
                          ) : engineMeta.hasSchemas ? (
                            <>
                              {schemas.length > 0 ? (
                                schemas.map((sc) => {
                                  const scKey = makeNodeKey(conn.id, dbObj.name, sc.name);
                                  const scOpen = Boolean(expandedNodes[scKey]);
                                  return (
                                    <li key={scKey} role="treeitem" aria-expanded={scOpen}>
                                      <button
                                        type="button"
                                        className="db-tree-row"
                                        style={{ paddingInlineStart: `${8 + (depth + 2) * 14}px` }}
                                        onClick={() => {
                                          props.onSelectNode({ nodeType: 'schema', connectionId: conn.id, database: dbObj.name, schema: sc.name });
                                          props.onToggleNode(scKey);
                                        }}
                                        onContextMenu={(e) => openMenu(e, { type: 'schema', conn, database: dbObj.name, schema: sc.name })}
                                      >
                                        <span className="db-tree-chevron">
                                          {scOpen ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                                        </span>
                                        <FolderTree size={13} aria-hidden="true" />
                                        <span className="db-tree-label">{sc.name}</span>
                                      </button>
                                      {scOpen && (
                                        <ul role="group" className="db-tree-children">
                                          {renderRelationalScope(conn, dbObj.name, sc.name, depth + 3, false)}
                                        </ul>
                                      )}
                                    </li>
                                  );
                                })
                              ) : (
                                renderRelationalScope(conn, dbObj.name, defaultSchema, depth + 2, false)
                              )}
                              {renderBackupBranch(conn, dbObj.name, depth + 2)}
                            </>
                          ) : (
                            renderRelationalScope(conn, dbObj.name, undefined, depth + 2, true)
                          )}
                        </ul>
                      )}
                    </li>
                  );
                })}
              </>
            )}
          </ul>
        )}
      </li>
    );
  }

  const selectedConn = selectedNode?.connectionId ? connections.find((c) => c.id === selectedNode.connectionId) : undefined;
  const selectedLinkedHost = selectedConn ? hostById.get(selectedConn.sshHostId ?? selectedConn.sourceHostId ?? '') : undefined;
  const selectedRemoteSync = selectedConn ? remoteSyncStatus[selectedConn.id] : undefined;
  const hostFilterTarget = hostFilterId ? hostById.get(hostFilterId) : undefined;

  return (
    <aside className="db-explorer" style={{ width }} aria-label="数据库对象资源管理器">
      <div className="db-sidebar-tabs" role="tablist" aria-label="资源管理器视图">
        {([
          ['connections', '连接'],
          ['favorites', '收藏'],
          ['profiles', '方案'],
        ] as const).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={sidebarTab === id}
            className={`db-sidebar-tab${sidebarTab === id ? ' is-active' : ''}`}
            onClick={() => props.onSidebarTab(id)}
          >
            {label}
          </button>
        ))}
      </div>

      {sidebarTab === 'connections' && (
        <>
          <div className="db-explorer-controls">
            <label className="rd-search db-explorer-search">
              <Search size={13} aria-hidden="true" />
              <input
                aria-label="过滤数据库连接与对象"
                placeholder="筛选连接、库、表…"
                value={searchQuery}
                onChange={(e) => props.onSearchQuery(e.currentTarget.value)}
              />
            </label>
            <button type="button" className="db-icon-btn" title="刷新连接与对象" aria-label="刷新连接与对象" onClick={props.onRefreshAll}>
              <RefreshCw size={13} aria-hidden="true" />
            </button>
            <button type="button" className="db-icon-btn" title="全部折叠" aria-label="全部折叠" onClick={props.onCollapseAll}>
              <Minimize2 size={13} aria-hidden="true" />
            </button>
            <button
              type="button"
              className={`db-icon-btn${onlineOnly ? ' is-active' : ''}`}
              title="只看在线连接"
              aria-label="只看在线连接"
              aria-pressed={onlineOnly}
              onClick={() => props.onOnlineOnly(!onlineOnly)}
            >
              <PlugZap size={13} aria-hidden="true" />
            </button>
            {props.onOpenConsole && (
              <button
                type="button"
                className="db-icon-btn"
                title="打开命令行界面 (Console)"
                aria-label="打开命令行界面"
                disabled={connections.length === 0}
                onClick={() => {
                  const target = selectedConn && (getEngineMeta(selectedConn.engine).isRelational || selectedConn.engine === 'mongodb')
                    ? selectedConn
                    : connections.find((c) => getEngineMeta(c.engine).isRelational || c.engine === 'mongodb');
                  if (target) props.onOpenConsole?.(target, selectedNode?.database ?? target.databaseName, selectedNode?.schema);
                }}
              >
                <Terminal size={13} aria-hidden="true" />
              </button>
            )}
          </div>

          {hostFilterTarget && (
            <div className="db-host-filter-chip">
              <span>已筛选主机：{hostFilterTarget.name}</span>
              <button type="button" className="db-inline-link" onClick={props.onClearHostFilter}>显示全部</button>
            </div>
          )}

          <div className="db-tree-scroll">
            {visibleConnections.length === 0 ? (
              <div className="db-tree-placeholder">
                <Database size={20} aria-hidden="true" />
                <strong>{connections.length === 0 ? '暂无数据库连接' : '没有匹配的连接'}</strong>
                <p>{connections.length === 0 ? '点击顶部「新建连接」或从 RelayDock 主机一键发现数据库。' : '尝试清空筛选或关闭「只看在线」。'}</p>
              </div>
            ) : (
              <ul role="tree" aria-label="数据库连接与对象树" className="db-tree-root">
                {groups.map((group) => {
                  const members = groupedConnections.byGroup.get(group.id) ?? [];
                  if (members.length === 0 && needle) return null;
                  const gKey = `group::${group.id}`;
                  const open = expandedNodes[gKey] !== false;
                  return (
                    <li key={gKey} role="treeitem" aria-expanded={open}>
                      <button
                        type="button"
                        className="db-tree-row db-group-row"
                        onClick={() => props.onToggleNode(gKey)}
                        onContextMenu={(e) => openMenu(e, { type: 'group', group })}
                      >
                        <span className="db-tree-chevron">
                          {open ? <ChevronDown size={12} aria-hidden="true" /> : <ChevronRight size={12} aria-hidden="true" />}
                        </span>
                        <Folder size={13} aria-hidden="true" />
                        <span className="db-tree-label">{group.name}</span>
                        <small className="db-tree-count">{members.length}</small>
                      </button>
                      {open && (
                        <ul role="group" className="db-tree-children">
                          {members.map((conn) => renderConnectionNode(conn, 1))}
                        </ul>
                      )}
                    </li>
                  );
                })}
                {groupedConnections.ungrouped.map((conn) => renderConnectionNode(conn, 0))}
              </ul>
            )}
          </div>
        </>
      )}

      {sidebarTab === 'favorites' && (
        <div className="db-tree-scroll">
          {favorites.length === 0 ? (
            <div className="db-tree-placeholder">
              <Star size={18} aria-hidden="true" />
              <strong>暂无收藏对象</strong>
              <p>右键任意表、视图或对象选择「加入收藏」，方便高频直达。</p>
            </div>
          ) : (
            <ul className="db-simple-list">
              {favorites.map((fav) => {
                const conn = connections.find((c) => c.id === fav.connectionId);
                return (
                  <li key={fav.id} className="db-simple-row">
                    <button type="button" className="db-simple-main" onClick={() => props.onOpenFavorite(fav)}>
                      <Star size={13} aria-hidden="true" className="db-icon-warn" />
                      <div>
                        <strong>{fav.alias || fav.objectName}</strong>
                        <small>{conn?.name ?? fav.connectionId} · {DB_OBJECT_KIND_LABELS[fav.objectType]}{fav.databaseName ? ` · ${fav.databaseName}` : ''}</small>
                      </div>
                    </button>
                    <button type="button" className="db-icon-btn" aria-label={`移除收藏 ${fav.objectName}`} onClick={() => props.onDeleteFavorite(fav.id)}>
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {sidebarTab === 'profiles' && (
        <div className="db-tree-scroll">
          <div className="db-profile-section">
            <div className="db-profile-section-head">
              <h4>已保存方案 ({filteredProfiles.length})</h4>
              <select
                aria-label="按方案类型筛选"
                className="db-mini-select"
                value={profileFilter}
                onChange={(e) => setProfileFilter(e.currentTarget.value as DbProfileKind | 'all')}
              >
                <option value="all">全部</option>
                <option value="import">导入</option>
                <option value="export">导出</option>
                <option value="backup">备份</option>
                <option value="transfer">数据传输</option>
                <option value="schema_sync">结构同步</option>
                <option value="data_sync">数据同步</option>
                <option value="data_gen">数据生成</option>
              </select>
            </div>
            {filteredProfiles.length === 0 ? (
              <p className="db-muted-pad">在导入/导出、备份、数据传输、结构同步、数据同步或数据生成页签中点击「保存方案」即可沉淀复用配置。</p>
            ) : (
              <ul className="db-simple-list">
                {filteredProfiles.map((prof) => (
                  <li key={prof.id} className="db-simple-row">
                    <button type="button" className="db-simple-main" onClick={() => props.onRunProfile(prof)}>
                      <Bookmark size={13} aria-hidden="true" />
                      <div>
                        <strong>{prof.name}</strong>
                        <small>{DB_PROFILE_KIND_LABELS[prof.kind]}{prof.description ? ` · ${prof.description}` : ''}</small>
                      </div>
                    </button>
                    <button type="button" className="db-icon-btn" title="运行此方案" aria-label={`运行方案 ${prof.name}`} onClick={() => props.onRunProfile(prof)}>
                      <Play size={12} aria-hidden="true" />
                    </button>
                    <button type="button" className="db-icon-btn" title="删除方案" aria-label={`删除方案 ${prof.name}`} onClick={() => void props.onDeleteProfile(prof.id)}>
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="db-profile-section">
            <h4>已保存查询 ({savedQueries.length})</h4>
            {savedQueries.length === 0 ? (
              <p className="db-muted-pad">在 SQL 编辑器中点击「收藏查询」即可保存。</p>
            ) : (
              <ul className="db-simple-list">
                {savedQueries.map((sq) => {
                  const conn = connections.find((c) => c.id === sq.connectionId);
                  return (
                    <li key={sq.id} className="db-simple-row">
                      <button
                        type="button"
                        className="db-simple-main"
                        onClick={() => { if (conn) props.onOpenNewQuery(conn, sq.databaseName, undefined, sq.sqlText, sq); }}
                      >
                        <FileCode2 size={13} aria-hidden="true" />
                        <div>
                          <strong>{sq.title}</strong>
                          <small>{sq.folder} · {conn?.name ?? sq.engine}</small>
                        </div>
                      </button>
                      <button type="button" className="db-icon-btn" aria-label={`删除查询 ${sq.title}`} onClick={() => props.onDeleteSavedQuery(sq.id)}>
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>

          <div className="db-profile-section">
            <div className="db-profile-section-head">
              <h4>ER 数据模型 ({models.length})</h4>
              <button type="button" className="db-tb-btn" onClick={() => props.onOpenModeler()}>
                <Plus size={11} aria-hidden="true" />打开建模
              </button>
            </div>
            {models.length === 0 ? (
              <p className="db-muted-pad">支持实库逆向、SQL 逆向、三层建模与双向结构同步。</p>
            ) : (
              <ul className="db-simple-list">
                {models.map((m) => (
                  <li key={m.id} className="db-simple-row">
                    <button type="button" className="db-simple-main" onClick={() => props.onOpenModeler({ modelId: m.id })}>
                      <LayoutGrid size={13} aria-hidden="true" />
                      <div>
                        <strong>{m.name}</strong>
                        <small>{DB_MODEL_TYPE_LABELS[m.modelType]} · {m.tableCount} 表 · v{m.versionRev}</small>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="db-profile-section">
            <div className="db-profile-section-head">
              <h4>BI 仪表板 ({biDashboards.length})</h4>
              <button type="button" className="db-tb-btn" onClick={() => props.onOpenBiDashboard()}>
                <Plus size={11} aria-hidden="true" />打开 BI
              </button>
            </div>
            {biDashboards.length === 0 ? (
              <p className="db-muted-pad">只读数据源多维图表与 12 列自由网格离线仪表板。</p>
            ) : (
              <ul className="db-simple-list">
                {biDashboards.map((dash) => (
                  <li key={dash.id} className="db-simple-row">
                    <button
                      type="button"
                      className="db-simple-main"
                      onClick={() => props.onOpenBiDashboard({ workspaceId: dash.workspaceId, dashboardId: dash.id })}
                    >
                      <BarChart3 size={13} aria-hidden="true" />
                      <div>
                        <strong>{dash.name}</strong>
                        <small>{(dash.charts ?? []).length} 个图表卡</small>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="db-profile-section">
            <div className="db-profile-section-head">
              <h4>自动化批处理 ({automationBatches.length})</h4>
              <button type="button" className="db-tb-btn" onClick={() => props.onOpenAutomation()}>
                <Clock3 size={11} aria-hidden="true" />打开调度
              </button>
            </div>
            {automationBatches.length === 0 ? (
              <p className="db-muted-pad">编排多步数据库任务、本机 Cron 定时及远端 Linux 托管定时。</p>
            ) : (
              <ul className="db-simple-list">
                {automationBatches.map((batch) => (
                  <li key={batch.id} className="db-simple-row">
                    <button type="button" className="db-simple-main" onClick={() => props.onOpenAutomation(batch.id)}>
                      <ListChecks size={13} aria-hidden="true" />
                      <div>
                        <strong>{batch.name}</strong>
                        <small>{(batch.steps ?? []).length} 步骤 · {batch.onError === 'continue' ? '遇错继续' : '遇错中止'}</small>
                      </div>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="db-profile-section">
            <div className="db-profile-section-head">
              <h4>工作区协同与同步</h4>
              <button type="button" className="db-tb-btn" onClick={() => props.onOpenWorkspaceSync('rdws')}>
                <Cloud size={11} aria-hidden="true" />打开协同
              </button>
            </div>
            <ul className="db-simple-list">
              <li className="db-simple-row">
                <button type="button" className="db-simple-main" onClick={() => props.onOpenWorkspaceSync('rdws')}>
                  <FileKey2 size={13} aria-hidden="true" />
                  <div>
                    <strong>加密工作区包 (.rdws)</strong>
                    <small>Argon2id + AES-256-GCM 导出与预演合并导入</small>
                  </div>
                </button>
              </li>
              <li className="db-simple-row">
                <button type="button" className="db-simple-main" onClick={() => props.onOpenWorkspaceSync('ncx')}>
                  <Upload size={13} aria-hidden="true" />
                  <div>
                    <strong>导入 Navicat 连接 (.ncx)</strong>
                    <small>离线解析连接拓扑并安全入库系统凭据</small>
                  </div>
                </button>
              </li>
              <li className="db-simple-row">
                <button type="button" className="db-simple-main" onClick={() => props.onOpenWorkspaceSync('sync')}>
                  <FolderGit2 size={13} aria-hidden="true" />
                  <div>
                    <strong>团队协同同步 (Git / WebDAV / S3)</strong>
                    <small>确定性目录树或端到端加密远端推拉</small>
                  </div>
                </button>
              </li>
            </ul>
          </div>
        </div>
      )}

      <section className={`db-inspector${inspectorOpen ? '' : ' is-collapsed'}`} aria-label="对象速览卡">
        <button type="button" className="db-inspector-toggle" onClick={props.onToggleInspector}>
          {inspectorOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
          <span>对象速览</span>
        </button>
        {inspectorOpen && (
          <div className="db-inspector-body">
            {selectedNode?.nodeType === 'object' && inspectedObject && inspectedObject.name === selectedNode.name ? (
              <dl className="db-inspector-dl">
                <div><dt>对象</dt><dd><code>{inspectedObject.name}</code></dd></div>
                <div><dt>类型</dt><dd>{DB_OBJECT_KIND_LABELS[selectedNode.kind ?? 'table']}</dd></div>
                {inspectedObject.storageEngine && <div><dt>引擎</dt><dd>{inspectedObject.storageEngine}</dd></div>}
                {inspectedObject.rowCountEstimate !== undefined && <div><dt>行数估算</dt><dd>{inspectedObject.rowCountEstimate}</dd></div>}
                {inspectedObject.dataBytes !== undefined && <div><dt>数据大小</dt><dd>{bytesLabel(inspectedObject.dataBytes)}</dd></div>}
                <div><dt>列 / 索引</dt><dd>{inspectedObject.columns.length} 列 · {inspectedObject.indexes.length} 索引</dd></div>
              </dl>
            ) : selectedConn ? (
              <dl className="db-inspector-dl">
                <div><dt>连接</dt><dd>{selectedConn.name}</dd></div>
                <div><dt>引擎</dt><dd>{getEngineMeta(selectedConn.engine).label}</dd></div>
                <div><dt>环境</dt><dd><Badge tone={DB_ENV_META[selectedConn.envTag].badgeTone}>{DB_ENV_META[selectedConn.envTag].label}</Badge>{selectedConn.readOnly && <Badge tone="warn">只读</Badge>}</dd></div>
                <div><dt>地址</dt><dd><code>{selectedConn.engine === 'sqlite' ? (selectedConn.remoteFilePath || selectedConn.fileName || 'SQLite') : `${selectedConn.host}:${selectedConn.port}`}</code></dd></div>
                {selectedConn.engine === 'sqlite' && selectedConn.remoteFilePath && (
                  <div className="db-inspector-host">
                    <dt>远端 SQLite</dt>
                    <dd>
                      <div className="db-inspector-links">
                        <button type="button" className="db-inline-link" onClick={() => props.onOpenRemoteSqliteSync(selectedConn, 'pull')}>拉取快照</button>
                        <button type="button" className="db-inline-link" onClick={() => props.onOpenRemoteSqliteSync(selectedConn, 'push')}>推送远端</button>
                      </div>
                      {selectedRemoteSync?.hasWal && <Badge tone="warn">存在 WAL</Badge>}
                    </dd>
                  </div>
                )}
                {selectedLinkedHost && (
                  <div className="db-inspector-host">
                    <dt>关联主机</dt>
                    <dd>
                      <span>{selectedLinkedHost.name}</span>
                      <div className="db-inspector-links">
                        <button type="button" className="db-inline-link" onClick={() => props.onOpenHostTerminal(selectedLinkedHost.id)}>终端</button>
                        <button type="button" className="db-inline-link" onClick={() => props.onOpenHostFiles(selectedLinkedHost.id, suggestConfigPathForEngine(selectedConn.engine, selectedLinkedHost.os))}>配置</button>
                        <button type="button" className="db-inline-link" onClick={() => props.onFocusHostOverview(selectedLinkedHost.id)}>组件</button>
                      </div>
                    </dd>
                  </div>
                )}
              </dl>
            ) : (
              <p className="db-muted-pad">选中连接或对象后在此查看元数据与主机联动快捷入口。</p>
            )}
          </div>
        )}
      </section>

      {menu && (
        <div
          ref={menuRef}
          className="db-context-menu"
          role="menu"
          aria-label="对象树上下文菜单"
          style={{
            left: menuPos?.x ?? menu.x,
            top: menuPos?.y ?? menu.y,
            maxHeight: Math.max(140, window.innerHeight - (menuPos?.y ?? menu.y) - 8),
          }}
          onClick={(e) => e.stopPropagation()}
        >
          {menu.target.type === 'group' && (() => {
            const { group } = menu.target;
            return (
              <>
                <button type="button" role="menuitem" onClick={() => { props.onEditGroup?.(group); setMenu(undefined); }}>
                  <Edit3 size={13} aria-hidden="true" />重命名文件夹…
                </button>
                <button type="button" role="menuitem" onClick={() => { props.onCreateGroup?.(); setMenu(undefined); }}>
                  <FolderPlus size={13} aria-hidden="true" />新建文件夹…
                </button>
                <hr />
                <button type="button" role="menuitem" className="is-danger" onClick={() => { props.onDeleteGroup?.(group); setMenu(undefined); }}>
                  <Trash2 size={13} aria-hidden="true" />删除文件夹
                </button>
              </>
            );
          })()}

          {menu.target.type === 'connection' && (() => {
            const { conn, session } = menu.target;
            const hostId = conn.sshHostId ?? conn.sourceHostId;
            const linkedHost = hostId ? hostById.get(hostId) : undefined;
            const isRemoteSqlite = conn.engine === 'sqlite' && conn.transportMode === 'relaydock_host' && Boolean(conn.remoteFilePath);
            const isRelational = getEngineMeta(conn.engine).isRelational;
            const canCreateDb = supportsCreateDatabase(conn.engine);
            const handleRefresh = () => {
              if (props.onRefreshConnection) {
                props.onRefreshConnection(conn);
              } else if (conn.engine === 'elasticsearch') {
                void props.onLoadEsIndices(conn);
              } else if (conn.engine === 'sqlite') {
                void props.onLoadChildren(conn, conn.databaseName || 'main', undefined, 'table');
              } else if (conn.engine !== 'redis' && conn.engine !== 'dm') {
                void props.onLoadChildren(conn, undefined, undefined, 'database');
              }
              setMenu(undefined);
            };
            return (
              <>
                {session ? (
                  <button type="button" role="menuitem" onClick={() => { void props.onDisconnect(conn); setMenu(undefined); }}>
                    <Database size={13} aria-hidden="true" />关闭连接
                  </button>
                ) : (
                  <button type="button" role="menuitem" onClick={() => { void props.onConnect(conn); setMenu(undefined); }}>
                    <PlugZap size={13} aria-hidden="true" />打开连接
                  </button>
                )}
                {isRelational ? (
                  <button type="button" role="menuitem" onClick={() => { props.onOpenNewQuery(conn); setMenu(undefined); }}>
                    <Terminal size={13} aria-hidden="true" />新建查询
                  </button>
                ) : conn.engine === 'mongodb' ? (
                  <button type="button" role="menuitem" onClick={() => { props.onOpenMongo(conn, conn.databaseName || 'admin', undefined, 'documents'); setMenu(undefined); }}>
                    <Code2 size={13} aria-hidden="true" />打开 MongoDB 工作台
                  </button>
                ) : conn.engine === 'elasticsearch' ? (
                  <button type="button" role="menuitem" onClick={() => { props.onOpenEs(conn, undefined, 'health'); setMenu(undefined); }}>
                    <Activity size={13} aria-hidden="true" />打开集群健康概览
                  </button>
                ) : (
                  <button type="button" role="menuitem" onClick={() => { props.onOpenRedisDb(conn, conn.options?.redis?.db ?? 0, 'browse'); setMenu(undefined); }}>
                    <Key size={13} aria-hidden="true" />打开 Redis 控制台
                  </button>
                )}
                {canCreateDb && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={conn.readOnly}
                    title={conn.readOnly ? '已开启只读保护锁，请先关闭后再新建数据库' : undefined}
                    onClick={() => { props.onCreateDatabase?.(conn); setMenu(undefined); }}
                  >
                    <Plus size={13} aria-hidden="true" />新建数据库…
                  </button>
                )}
                <hr />
                <button type="button" role="menuitem" onClick={() => { props.onEditConnection(conn); setMenu(undefined); }}>
                  <Edit3 size={13} aria-hidden="true" />编辑连接…
                </button>
                <div
                  className="db-submenu-anchor"
                  onMouseEnter={() => { setColorSubmenuOpen(true); setToolsSubmenuOpen(false); setOpsSubmenuOpen(false); }}
                  onMouseLeave={() => setColorSubmenuOpen(false)}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={colorSubmenuOpen}
                    onClick={() => setColorSubmenuOpen((v) => !v)}
                  >
                    <Palette size={13} aria-hidden="true" />颜色
                    <ChevronRight size={12} className="db-menu-right" aria-hidden="true" />
                  </button>
                  {colorSubmenuOpen && (
                    <div className="db-context-submenu" role="menu" aria-label="连接颜色选项">
                      {DB_CONNECTION_COLOR_PRESETS.map((preset) => {
                        const active = conn.color?.toLowerCase() === preset.hex;
                        return (
                          <button
                            key={preset.hex}
                            type="button"
                            role="menuitem"
                            onClick={() => { props.onSetConnectionColor?.(conn, preset.hex); setMenu(undefined); }}
                          >
                            <span className="db-color-swatch-dot" style={{ backgroundColor: preset.hex }} aria-hidden="true" />
                            <span>{preset.label}</span>
                            {active && <Check size={12} className="db-menu-right" aria-hidden="true" />}
                          </button>
                        );
                      })}
                      <hr />
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => { props.onSetConnectionColor?.(conn, ''); setMenu(undefined); }}
                      >
                        <span className="db-color-swatch-dot is-default" aria-hidden="true" />
                        <span>默认（环境色标）</span>
                        {!conn.color && <Check size={12} className="db-menu-right" aria-hidden="true" />}
                      </button>
                    </div>
                  )}
                </div>
                <button type="button" role="menuitem" onClick={() => { props.onMoveConnectionToFolder?.(conn); setMenu(undefined); }}>
                  <FolderInput size={13} aria-hidden="true" />移动到文件夹…
                </button>
                <button type="button" role="menuitem" onClick={() => { props.onToggleReadOnly(conn); setMenu(undefined); }}>
                  <Lock size={13} aria-hidden="true" />{conn.readOnly ? '关闭只读保护锁' : '开启只读保护锁 (防误写)'}
                </button>
                <button type="button" role="menuitem" onClick={() => { props.onDuplicateConnection(conn); setMenu(undefined); }}>
                  <Copy size={13} aria-hidden="true" />复制连接
                </button>
                <button type="button" role="menuitem" onClick={handleRefresh}>
                  <RefreshCw size={13} aria-hidden="true" />刷新
                </button>
                {conn.engine !== 'elasticsearch' && conn.engine !== 'dm' && (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenMonitor(conn); setMenu(undefined); }}>
                      <Activity size={13} aria-hidden="true" />服务器监控
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenUserAdmin(conn); setMenu(undefined); }}>
                      <Users size={13} aria-hidden="true" />{conn.engine === 'redis' ? 'Redis ACL 管理' : '用户与权限管理'}
                    </button>
                  </>
                )}
                <hr />
                {(isRelational || conn.engine === 'mongodb') && (
                  <>
                    {isRelational && (
                      <button type="button" role="menuitem" onClick={() => { props.onOpenBackupRestore(conn, conn.databaseName, 'restore', 'execute'); setMenu(undefined); }}>
                        <RotateCcw size={13} aria-hidden="true" />还原备份 (含 Navicat .nb3)…
                      </button>
                    )}
                    <button type="button" role="menuitem" onClick={() => { props.onOpenBackupRestore(conn, conn.databaseName, 'backup'); setMenu(undefined); }}>
                      <Archive size={13} aria-hidden="true" />备份与还原…
                    </button>
                  </>
                )}
                <div
                  className="db-submenu-anchor"
                  onMouseEnter={() => { setToolsSubmenuOpen(true); setColorSubmenuOpen(false); setOpsSubmenuOpen(false); }}
                  onMouseLeave={() => setToolsSubmenuOpen(false)}
                >
                  <button
                    type="button"
                    role="menuitem"
                    aria-haspopup="menu"
                    aria-expanded={toolsSubmenuOpen}
                    onClick={() => setToolsSubmenuOpen((v) => !v)}
                  >
                    <Wrench size={13} aria-hidden="true" />工具与同步
                    <ChevronRight size={12} className="db-menu-right" aria-hidden="true" />
                  </button>
                  {toolsSubmenuOpen && (
                    <div className="db-context-submenu" role="menu" aria-label="数据库工具与同步">
                      {isRelational ? (
                        <>
                          {props.onOpenConsole && conn.engine !== 'dm' && (
                            <button type="button" role="menuitem" onClick={() => { props.onOpenConsole?.(conn, conn.databaseName); setMenu(undefined); }}>
                              <Terminal size={13} aria-hidden="true" />命令行界面 (Console)
                            </button>
                          )}
                          <button type="button" role="menuitem" onClick={() => { props.onOpenNewQuery(conn, undefined, undefined, '', undefined, false, 'builder'); setMenu(undefined); }}>
                            <Layers size={13} aria-hidden="true" />查询创建工具
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenDesigner(conn, 'table', undefined, conn.databaseName, undefined, true); setMenu(undefined); }}>
                            <PenTool size={13} aria-hidden="true" />新建表（设计器）…
                          </button>
                          <hr />
                          <button type="button" role="menuitem" onClick={() => { props.onOpenImportWizard(conn, conn.databaseName); setMenu(undefined); }}>
                            <Upload size={13} aria-hidden="true" />导入向导…
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenExportWizard(conn, conn.databaseName); setMenu(undefined); }}>
                            <Download size={13} aria-hidden="true" />导出向导…
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onSqlJob('dump_sql', conn); setMenu(undefined); }}>
                            <FileText size={13} aria-hidden="true" />转储 SQL 文件…
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onSqlJob('run_sql_file', conn); setMenu(undefined); }}>
                            <Play size={13} aria-hidden="true" />运行 SQL / .nb3 文件…
                          </button>
                          {isRemoteSqlite && (
                            <>
                              <hr />
                              <button type="button" role="menuitem" onClick={() => { props.onOpenRemoteSqliteSync(conn, 'pull'); setMenu(undefined); }}>
                                <CloudDownload size={13} aria-hidden="true" />拉取远端快照 (Pull)
                              </button>
                              <button type="button" role="menuitem" onClick={() => { props.onOpenRemoteSqliteSync(conn, 'push'); setMenu(undefined); }}>
                                <CloudUpload size={13} aria-hidden="true" />推送回远端 (Push)
                              </button>
                            </>
                          )}
                          <hr />
                          <button type="button" role="menuitem" onClick={() => { props.onOpenSyncTransfer('transfer', conn, conn.databaseName); setMenu(undefined); }}>
                            <ArrowRightLeft size={13} aria-hidden="true" />数据传输…
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenSyncTransfer('schema_sync', conn, conn.databaseName); setMenu(undefined); }}>
                            <GitCompare size={13} aria-hidden="true" />结构同步 (Schema Diff)…
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenSyncTransfer('data_sync', conn, conn.databaseName); setMenu(undefined); }}>
                            <GitCompare size={13} aria-hidden="true" />数据同步 (Data Diff)…
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenDataGen(conn, conn.databaseName); setMenu(undefined); }}>
                            <Sparkles size={13} aria-hidden="true" />外键拓扑数据生成…
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenModeler({ reverseTarget: { connectionId: conn.id, database: conn.databaseName } }); setMenu(undefined); }}>
                            <LayoutGrid size={13} aria-hidden="true" />逆向工程到 ER 模型…
                          </button>
                          {conn.engine !== 'dm' && (
                            <button type="button" role="menuitem" onClick={() => { props.onOpenGlobalSearch([conn.id]); setMenu(undefined); }}>
                              <Search size={13} aria-hidden="true" />在此连接中全局搜索…
                            </button>
                          )}
                        </>
                      ) : conn.engine === 'mongodb' ? (
                        <>
                          {props.onOpenConsole && (
                            <button type="button" role="menuitem" onClick={() => { props.onOpenConsole?.(conn, conn.databaseName || 'admin'); setMenu(undefined); }}>
                              <Terminal size={13} aria-hidden="true" />命令行界面 (Console)
                            </button>
                          )}
                          <button type="button" role="menuitem" onClick={() => { props.onOpenMongo(conn, conn.databaseName || 'admin', undefined, 'gridfs'); setMenu(undefined); }}>
                            <FileBox size={13} aria-hidden="true" />打开 GridFS 文件桶
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenGlobalSearch([conn.id]); setMenu(undefined); }}>
                            <Search size={13} aria-hidden="true" />在此连接中全局搜索…
                          </button>
                        </>
                      ) : conn.engine === 'elasticsearch' ? (
                        <>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenEs(conn, undefined, 'indices'); setMenu(undefined); }}>
                            <Database size={13} aria-hidden="true" />索引与映射管理
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenEs(conn, undefined, 'search'); setMenu(undefined); }}>
                            <Search size={13} aria-hidden="true" />DSL 检索控制台
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenEs(conn, undefined, 'rest'); setMenu(undefined); }}>
                            <Terminal size={13} aria-hidden="true" />REST 控制台
                          </button>
                        </>
                      ) : (
                        <>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenRedisDb(conn, conn.options?.redis?.db ?? 0, 'pubsub'); setMenu(undefined); }}>
                            <Radio size={13} aria-hidden="true" />打开 Pub/Sub 面板
                          </button>
                          <button type="button" role="menuitem" onClick={() => { props.onOpenGlobalSearch([conn.id]); setMenu(undefined); }}>
                            <Search size={13} aria-hidden="true" />在此连接中全局搜索…
                          </button>
                        </>
                      )}
                    </div>
                  )}
                </div>
                {isRelational && props.onOpenDocGenerator && conn.engine !== 'dm' && (
                  <button type="button" role="menuitem" onClick={() => { props.onOpenDocGenerator?.(conn, conn.databaseName); setMenu(undefined); }}>
                    <BookOpen size={13} aria-hidden="true" />生成数据库文档 (.docx/PDF/HTML/MD/XLSX)…
                  </button>
                )}
                {linkedHost && (
                  <div
                    className="db-submenu-anchor"
                    onMouseEnter={() => { setOpsSubmenuOpen(true); setColorSubmenuOpen(false); setToolsSubmenuOpen(false); }}
                    onMouseLeave={() => setOpsSubmenuOpen(false)}
                  >
                    <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={opsSubmenuOpen} onClick={() => setOpsSubmenuOpen((v) => !v)}>
                      <Server size={13} aria-hidden="true" />运维联动<ChevronRight size={12} className="db-menu-right" aria-hidden="true" />
                    </button>
                    {opsSubmenuOpen && (
                      <div className="db-context-submenu" role="menu">
                        <button type="button" role="menuitem" onClick={() => { props.onOpenHostTerminal(linkedHost.id); setMenu(undefined); }}>
                          <Terminal size={13} aria-hidden="true" />打开主机终端
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => {
                            props.onOpenHostFiles(linkedHost.id, suggestConfigPathForEngine(conn.engine, linkedHost.os));
                            setMenu(undefined);
                          }}
                        >
                          <FileCode2 size={13} aria-hidden="true" />编辑远端配置
                        </button>
                        <button type="button" role="menuitem" onClick={() => { props.onFocusHostOverview(linkedHost.id); setMenu(undefined); }}>
                          <Server size={13} aria-hidden="true" />查看主机组件
                        </button>
                      </div>
                    )}
                  </div>
                )}
                <hr />
                <button type="button" role="menuitem" className="is-danger" onClick={() => { props.onDeleteConnection(conn); setMenu(undefined); }}>
                  <Trash2 size={13} aria-hidden="true" />删除连接
                </button>
              </>
            );
          })()}

          {menu.target.type === 'category' && (() => {
            const { conn, database, schema, kind } = menu.target;
            const isOracleEnterprise = kind === 'package' || kind === 'synonym' || kind === 'tablespace';
            return (
              <>
                {conn.engine === 'mongodb' && kind === 'collection' && props.onCreateMongoCollection && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={conn.readOnly}
                    onClick={() => { props.onCreateMongoCollection?.(conn, database || conn.databaseName || 'admin'); setMenu(undefined); }}
                  >
                    <Plus size={13} aria-hidden="true" />新建集合…
                  </button>
                )}
                {isOracleEnterprise && props.onCreateOracleObject && (
                  <button
                    type="button"
                    role="menuitem"
                    disabled={conn.readOnly}
                    onClick={() => { props.onCreateOracleObject?.(conn, kind, database, schema); setMenu(undefined); }}
                  >
                    <Plus size={13} aria-hidden="true" />新建{DB_OBJECT_KIND_LABELS[kind]}…
                  </button>
                )}
                {conn.engine !== 'mongodb' && isDesignableObjectKind(kind) && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { props.onOpenDesigner(conn, kind, undefined, database, schema, true); setMenu(undefined); }}
                  >
                    <PenTool size={13} aria-hidden="true" />新建{DB_OBJECT_KIND_LABELS[kind]}…
                  </button>
                )}
                <button type="button" role="menuitem" onClick={() => { props.onOpenOverview(conn, database, schema, kind); setMenu(undefined); }}>
                  <Table2 size={13} aria-hidden="true" />打开{DB_OBJECT_KIND_LABELS[kind]}总览
                </button>
                <button type="button" role="menuitem" onClick={() => { void props.onLoadChildren(conn, database, schema, kind); setMenu(undefined); }}>
                  <RefreshCw size={13} aria-hidden="true" />刷新{DB_OBJECT_KIND_LABELS[kind]}
                </button>
              </>
            );
          })()}

          {(menu.target.type === 'database' || menu.target.type === 'schema') && (() => {
            const conn = menu.target.conn;
            const database = menu.target.database;
            const schema = menu.target.type === 'schema' ? menu.target.schema : undefined;
            const isOracleFamily = conn.engine === 'oracle' || conn.engine === 'oceanbase_oracle';
            const canCreateDb = menu.target.type === 'database' && supportsCreateDatabase(conn.engine);
            return (
              <>
                {conn.engine === 'mongodb' ? (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenMongo(conn, database, undefined, 'documents'); setMenu(undefined); }}>
                      <Code2 size={13} aria-hidden="true" />打开集合工作台
                    </button>
                    {props.onCreateMongoCollection && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={conn.readOnly}
                        onClick={() => { props.onCreateMongoCollection?.(conn, database); setMenu(undefined); }}
                      >
                        <Plus size={13} aria-hidden="true" />新建集合…
                      </button>
                    )}
                    {props.onOpenConsole && (
                      <button type="button" role="menuitem" onClick={() => { props.onOpenConsole?.(conn, database, schema); setMenu(undefined); }}>
                        <Terminal size={13} aria-hidden="true" />命令行界面 (Console)
                      </button>
                    )}
                    <button type="button" role="menuitem" onClick={() => { props.onOpenMongo(conn, database, undefined, 'gridfs'); setMenu(undefined); }}>
                      <FileBox size={13} aria-hidden="true" />GridFS 文件桶
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenNewQuery(conn, database, schema); setMenu(undefined); }}>
                      <FileCode2 size={13} aria-hidden="true" />新建查询
                    </button>
                    {canCreateDb && (
                      <button
                        type="button"
                        role="menuitem"
                        disabled={conn.readOnly}
                        title={conn.readOnly ? '已开启只读保护锁，请先关闭后再新建数据库' : undefined}
                        onClick={() => { props.onCreateDatabase?.(conn); setMenu(undefined); }}
                      >
                        <Plus size={13} aria-hidden="true" />新建数据库…
                      </button>
                    )}
                    {props.onOpenConsole && conn.engine !== 'dm' && (
                      <button type="button" role="menuitem" onClick={() => { props.onOpenConsole?.(conn, database, schema); setMenu(undefined); }}>
                        <Terminal size={13} aria-hidden="true" />命令行界面 (Console)
                      </button>
                    )}
                    <button type="button" role="menuitem" onClick={() => { props.onOpenNewQuery(conn, database, schema, '', undefined, false, 'builder'); setMenu(undefined); }}>
                      <Layers size={13} aria-hidden="true" />查询创建工具
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenDesigner(conn, 'table', undefined, database, schema, true); setMenu(undefined); }}>
                      <PenTool size={13} aria-hidden="true" />新建表（设计器）…
                    </button>
                    {isOracleFamily && props.onCreateOracleObject && (
                      <>
                        <button type="button" role="menuitem" disabled={conn.readOnly} onClick={() => { props.onCreateOracleObject?.(conn, 'package', database, schema); setMenu(undefined); }}>
                          <Plus size={13} aria-hidden="true" />新建程序包…
                        </button>
                        <button type="button" role="menuitem" disabled={conn.readOnly} onClick={() => { props.onCreateOracleObject?.(conn, 'synonym', database, schema); setMenu(undefined); }}>
                          <Plus size={13} aria-hidden="true" />新建同义词…
                        </button>
                        <button type="button" role="menuitem" disabled={conn.readOnly} onClick={() => { props.onCreateOracleObject?.(conn, 'tablespace', database, schema); setMenu(undefined); }}>
                          <Plus size={13} aria-hidden="true" />新建表空间…
                        </button>
                      </>
                    )}
                    <button type="button" role="menuitem" onClick={() => { props.onOpenOverview(conn, database, schema, 'table'); setMenu(undefined); }}>
                      <Table2 size={13} aria-hidden="true" />查看表总览
                    </button>
                  </>
                )}
                <button type="button" role="menuitem" onClick={() => { void props.onLoadChildren(conn, database, schema, conn.engine === 'mongodb' ? 'collection' : 'table'); setMenu(undefined); }}>
                  <RefreshCw size={13} aria-hidden="true" />刷新对象
                </button>
                <hr />
                {conn.engine !== 'mongodb' && (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenImportWizard(conn, database, schema); setMenu(undefined); }}>
                      <Upload size={13} aria-hidden="true" />导入向导…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenExportWizard(conn, database, schema); setMenu(undefined); }}>
                      <Download size={13} aria-hidden="true" />导出向导…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenSyncTransfer('transfer', conn, database, schema); setMenu(undefined); }}>
                      <ArrowRightLeft size={13} aria-hidden="true" />数据传输…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenSyncTransfer('schema_sync', conn, database, schema); setMenu(undefined); }}>
                      <GitCompare size={13} aria-hidden="true" />结构同步…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenSyncTransfer('data_sync', conn, database, schema); setMenu(undefined); }}>
                      <GitCompare size={13} aria-hidden="true" />数据同步…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenDataGen(conn, database, schema); setMenu(undefined); }}>
                      <Sparkles size={13} aria-hidden="true" />数据生成…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenModeler({ reverseTarget: { connectionId: conn.id, database, schema } }); setMenu(undefined); }}>
                      <LayoutGrid size={13} aria-hidden="true" />逆向工程到 ER 模型…
                    </button>
                    {props.onOpenDocGenerator && conn.engine !== 'dm' && (
                      <button type="button" role="menuitem" onClick={() => { props.onOpenDocGenerator?.(conn, database, schema); setMenu(undefined); }}>
                        <BookOpen size={13} aria-hidden="true" />生成数据库文档 (.docx/PDF/HTML/MD/XLSX)…
                      </button>
                    )}
                  </>
                )}
                {conn.engine !== 'mongodb' && (
                  <button type="button" role="menuitem" onClick={() => { props.onOpenBackupRestore(conn, database, 'restore', 'execute'); setMenu(undefined); }}>
                    <RotateCcw size={13} aria-hidden="true" />还原备份 (含 Navicat .nb3)…
                  </button>
                )}
                <button type="button" role="menuitem" onClick={() => { props.onOpenBackupRestore(conn, database, 'backup'); setMenu(undefined); }}>
                  <Archive size={13} aria-hidden="true" />备份与还原…
                </button>
                {conn.engine !== 'mongodb' && (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onSqlJob('dump_sql', conn, database); setMenu(undefined); }}>
                      <FileText size={13} aria-hidden="true" />转储 SQL 文件…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onSqlJob('run_sql_file', conn, database); setMenu(undefined); }}>
                      <Play size={13} aria-hidden="true" />运行 SQL / .nb3 文件…
                    </button>
                  </>
                )}
                <button type="button" role="menuitem" onClick={() => { props.onOpenGlobalSearch([conn.id]); setMenu(undefined); }}>
                  <Search size={13} aria-hidden="true" />全局搜索…
                </button>
                <hr />
                <button type="button" role="menuitem" className="is-danger" onClick={() => {
                  props.onObjectAction('drop', conn, schema ? 'schema' : 'database', schema ?? database, database, schema);
                  setMenu(undefined);
                }}>
                  <Trash2 size={13} aria-hidden="true" />删除{schema ? '模式' : '数据库'}…
                </button>
              </>
            );
          })()}

          {menu.target.type === 'object' && (() => {
            const { conn, database, schema, kind, name } = menu.target;
            const isMongoColl = conn.engine === 'mongodb' && kind === 'collection';
            const canMaintain = kind === 'table' || kind === 'materialized_view' || kind === 'index';
            return (
              <>
                {isMongoColl ? (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenMongo(conn, database || conn.databaseName || 'admin', name, 'documents'); setMenu(undefined); }}>
                      <Code2 size={13} aria-hidden="true" />打开文档工作台
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenMongo(conn, database || conn.databaseName || 'admin', name, 'aggregate'); setMenu(undefined); }}>
                      <Layers size={13} aria-hidden="true" />打开聚合管道
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenMongo(conn, database || conn.databaseName || 'admin', name, 'indexes'); setMenu(undefined); }}>
                      <Key size={13} aria-hidden="true" />索引与校验
                    </button>
                  </>
                ) : (
                  <>
                    {(kind === 'table' || kind === 'view' || kind === 'materialized_view') && (
                      <button type="button" role="menuitem" onClick={() => { props.onOpenTable(conn, database, schema, name, kind); setMenu(undefined); }}>
                        <Table2 size={13} aria-hidden="true" />打开数据
                      </button>
                    )}
                    {(kind === 'function' || kind === 'procedure') && props.onRunRoutine && (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => { props.onRunRoutine?.(conn, kind, name, database, schema); setMenu(undefined); }}
                      >
                        <Play size={13} aria-hidden="true" />运行例程 (Execute)
                      </button>
                    )}
                    {kind === 'materialized_view' && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { void props.onMaintainObject(conn, kind, name, 'refresh_mview', database, schema); setMenu(undefined); }}
                        >
                          <RefreshCw size={13} aria-hidden="true" />刷新数据
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { void props.onMaintainObject(conn, kind, name, 'refresh_mview_concurrent', database, schema); setMenu(undefined); }}
                        >
                          <RefreshCw size={13} aria-hidden="true" />并发刷新
                        </button>
                      </>
                    )}
                    {kind === 'trigger' && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { void props.onMaintainObject(conn, kind, name, 'enable_trigger', database, schema); setMenu(undefined); }}
                        >
                          <Zap size={13} aria-hidden="true" />启用触发器
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { void props.onMaintainObject(conn, kind, name, 'disable_trigger', database, schema); setMenu(undefined); }}
                        >
                          <Zap size={13} aria-hidden="true" />禁用触发器
                        </button>
                      </>
                    )}
                    {kind === 'event' && (
                      <>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { void props.onMaintainObject(conn, kind, name, 'enable_event', database, schema); setMenu(undefined); }}
                        >
                          <Sparkles size={13} aria-hidden="true" />启用事件
                        </button>
                        <button
                          type="button"
                          role="menuitem"
                          onClick={() => { void props.onMaintainObject(conn, kind, name, 'disable_event', database, schema); setMenu(undefined); }}
                        >
                          <Sparkles size={13} aria-hidden="true" />禁用事件
                        </button>
                      </>
                    )}
                    {isDesignableObjectKind(kind) && (
                      <button type="button" role="menuitem" onClick={() => { props.onOpenDesigner(conn, kind, name, database, schema, false); setMenu(undefined); }}>
                        <PenTool size={13} aria-hidden="true" />设计{DB_OBJECT_KIND_LABELS[kind]}…
                      </button>
                    )}
                    <button type="button" role="menuitem" onClick={() => { props.onObjectAction('ddl', conn, kind, name, database, schema); setMenu(undefined); }}>
                      <FileCode2 size={13} aria-hidden="true" />查看 / 复制 DDL
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenDependencies(conn, kind, name, database, schema); setMenu(undefined); }}>
                      <GitBranch size={13} aria-hidden="true" />查看依赖关系
                    </button>
                    {canMaintain && (
                      <div
                        className="db-submenu-anchor"
                        onMouseEnter={() => setMaintainSubmenuOpen(true)}
                        onMouseLeave={() => setMaintainSubmenuOpen(false)}
                      >
                        <button type="button" role="menuitem" aria-haspopup="menu" aria-expanded={maintainSubmenuOpen} onClick={() => setMaintainSubmenuOpen((v) => !v)}>
                          <Wrench size={13} aria-hidden="true" />维护对象<ChevronRight size={12} className="db-menu-right" aria-hidden="true" />
                        </button>
                        {maintainSubmenuOpen && (
                          <div className="db-context-submenu" role="menu">
                            {TABLE_MAINTAIN_ACTIONS.map((act) => (
                              <button
                                key={act}
                                type="button"
                                role="menuitem"
                                onClick={() => {
                                  void props.onMaintainObject(conn, kind, name, act, database, schema);
                                  setMenu(undefined);
                                }}
                              >
                                {DB_MAINTAIN_ACTION_LABELS[act]}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                    <button type="button" role="menuitem" onClick={() => { props.onOpenNewQuery(conn, database, schema, `SELECT * FROM ${name} LIMIT 100;`); setMenu(undefined); }}>
                      <Code2 size={13} aria-hidden="true" />新建 SELECT 查询
                    </button>
                  </>
                )}
                {conn.engine !== 'mongodb' && (kind === 'table' || kind === 'view') && (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenImportWizard(conn, database, schema, name); setMenu(undefined); }}>
                      <Upload size={13} aria-hidden="true" />导入向导…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenExportWizard(conn, database, schema, name); setMenu(undefined); }}>
                      <Download size={13} aria-hidden="true" />导出向导…
                    </button>
                  </>
                )}
                {conn.engine !== 'mongodb' && kind === 'table' && (
                  <>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenSyncTransfer('transfer', conn, database, schema, [name]); setMenu(undefined); }}>
                      <ArrowRightLeft size={13} aria-hidden="true" />传输此表…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenDataGen(conn, database, schema, [name]); setMenu(undefined); }}>
                      <Sparkles size={13} aria-hidden="true" />生成测试数据…
                    </button>
                    <button type="button" role="menuitem" onClick={() => { props.onOpenModeler({ reverseTarget: { connectionId: conn.id, database, schema, tables: [name] } }); setMenu(undefined); }}>
                      <LayoutGrid size={13} aria-hidden="true" />逆向工程到 ER 模型…
                    </button>
                    {props.onOpenDocGenerator && conn.engine !== 'dm' && (
                      <button type="button" role="menuitem" onClick={() => { props.onOpenDocGenerator?.(conn, database, schema, [name]); setMenu(undefined); }}>
                        <BookOpen size={13} aria-hidden="true" />生成此表文档…
                      </button>
                    )}
                  </>
                )}
                <button type="button" role="menuitem" onClick={() => { props.onAddFavorite(conn, kind, name, database, schema); setMenu(undefined); }}>
                  <Star size={13} aria-hidden="true" />加入收藏
                </button>
                <hr />
                <button type="button" role="menuitem" onClick={() => { props.onObjectAction('rename', conn, kind, name, database, schema); setMenu(undefined); }}>
                  <Edit3 size={13} aria-hidden="true" />重命名…
                </button>
                {kind === 'table' && (
                  <button type="button" role="menuitem" className="is-danger" onClick={() => { props.onObjectAction('truncate', conn, kind, name, database, schema); setMenu(undefined); }}>
                    <Trash2 size={13} aria-hidden="true" />清空表 (TRUNCATE)…
                  </button>
                )}
                <button type="button" role="menuitem" className="is-danger" onClick={() => { props.onObjectAction('drop', conn, kind, name, database, schema); setMenu(undefined); }}>
                  <Trash2 size={13} aria-hidden="true" />删除对象 (DROP)…
                </button>
              </>
            );
          })()}

          {menu.target.type === 'backup_folder' && (() => {
            const { conn, database } = menu.target;
            return (
              <>
                <button type="button" role="menuitem" onClick={() => { props.onOpenBackupRestore(conn, database, 'backup'); setMenu(undefined); }}>
                  <Archive size={13} aria-hidden="true" />新建备份…
                </button>
                <button type="button" role="menuitem" onClick={() => { props.onOpenBackupRestore(conn, database, 'restore', 'execute'); setMenu(undefined); }}>
                  <RotateCcw size={13} aria-hidden="true" />还原备份 (含 Navicat .nb3)…
                </button>
                <button type="button" role="menuitem" onClick={() => { void props.onLoadBackups(conn, database); setMenu(undefined); }}>
                  <RefreshCw size={13} aria-hidden="true" />刷新备份列表
                </button>
              </>
            );
          })()}

          {menu.target.type === 'backup' && (() => {
            const { conn, database, backup } = menu.target;
            const isRemote = Boolean(parseRemoteBackupPath(backup.storagePath));
            return (
              <>
                <button type="button" role="menuitem" onClick={() => { props.onOpenBackupRestore(conn, database, 'restore', 'execute', backup.id); setMenu(undefined); }}>
                  <RotateCcw size={13} aria-hidden="true" />还原此备份…
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={isRemote}
                  title={isRemote ? '远端主机快照不支持提取 SQL 到本机' : undefined}
                  onClick={() => { props.onOpenBackupRestore(conn, database, 'restore', 'extract_sql', backup.id); setMenu(undefined); }}
                >
                  <FileCode2 size={13} aria-hidden="true" />从备份提取 SQL…
                </button>
                <hr />
                <button type="button" role="menuitem" className="is-danger" onClick={() => { void props.onDeleteBackup(conn, backup.id, database); setMenu(undefined); }}>
                  <Trash2 size={13} aria-hidden="true" />删除备份
                </button>
              </>
            );
          })()}

          {menu.target.type === 'saved_query' && (() => {
            const sq = menu.target.query;
            const conn = connections.find((c) => c.id === sq.connectionId);
            return (
              <>
                {conn && (
                  <button type="button" role="menuitem" onClick={() => { props.onOpenNewQuery(conn, sq.databaseName, undefined, sq.sqlText, sq); setMenu(undefined); }}>
                    <Play size={13} aria-hidden="true" />打开查询
                  </button>
                )}
                <button type="button" role="menuitem" className="is-danger" onClick={() => { props.onDeleteSavedQuery(sq.id); setMenu(undefined); }}>
                  <Trash2 size={13} aria-hidden="true" />删除已保存查询
                </button>
              </>
            );
          })()}
        </div>
      )}
    </aside>
  );
}
