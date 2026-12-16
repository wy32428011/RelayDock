import type {
  Bridge,
  DbCellValue,
  DbConnection,
  DbConnectionDraft,
  DbDataFilter,
  DbDriverCategory,
  DbDriverSupportLevel,
  DbEngine,
  DbEnvTag,
  DbJobSummary,
  DbObjectKind,
  DbProfile,
  DbQueryColumn,
  DbSchemaDiffPlanResult,
  Host,
  MenuActionId,
  SecurityLockStatus,
  WindowDetachedInitEventData,
} from '@relaydock/protocol';

export interface DbWorkspaceSummary {
  connections: number;
  connected: number;
  uncommitted: number;
  activeJobs: number;
}

export type DbWorkspaceSyncSection = 'rdws' | 'ncx' | 'sync';

export type DbWorkspaceRequestPayload =
  | { kind: 'focus_connection'; connectionId: string }
  | { kind: 'new_connection'; draft?: Partial<DbConnectionDraft>; warnings?: string[] }
  | { kind: 'discover_host'; hostId: string }
  | { kind: 'focus_host'; hostId: string }
  | { kind: 'menu_action'; action: MenuActionId }
  | { kind: 'run_profile'; profileId: string }
  | { kind: 'open_workspace_sync'; section?: DbWorkspaceSyncSection }
  | { kind: 'open_detached'; payload: WindowDetachedInitEventData };

export type DbWorkspaceRequest = DbWorkspaceRequestPayload & { nonce: number };

export interface DatabaseWorkspaceProps {
  api: Bridge;
  hosts: Host[];
  visible: boolean;
  dbJobs?: DbJobSummary[];
  request?: DbWorkspaceRequest;
  lockStatus?: SecurityLockStatus;
  lockRevision?: number;
  onLockStatusChange?: (status: SecurityLockStatus) => void;
  onTriggerLock?: () => void | Promise<void>;
  onOpenHostTerminal: (hostId: string) => void;
  onOpenHostFiles: (hostId: string, configPath?: string) => void;
  onFocusHostOverview: (hostId: string) => void;
  onEditHost?: (host: Host) => void;
  onConnectionsChange?: (connections: DbConnection[]) => void;
  onSummaryChange?: (summary: DbWorkspaceSummary) => void;
  onDbJobSelect?: (jobId: string) => void;
}

export interface DbLogMessage {
  id: string;
  at: string;
  level: 'info' | 'warn' | 'error' | 'success';
  source: string;
  text: string;
}

export type DbSidebarTab = 'connections' | 'favorites' | 'profiles';
export type DbBottomTab = 'messages' | 'history' | 'jobs' | 'transactions';
export type DbSplitMode = 'single' | 'split-h';

export interface DbTreeSelection {
  nodeType:
    | 'group'
    | 'connection'
    | 'database'
    | 'schema'
    | 'category'
    | 'object'
    | 'saved_query'
    | 'redis_db'
    | 'backup_folder'
    | 'backup'
    | 'gridfs';
  connectionId?: string;
  groupId?: string;
  database?: string;
  schema?: string;
  kind?: DbObjectKind;
  name?: string;
  redisDb?: number;
  savedQueryId?: string;
  backupId?: string;
}

export type DbTabBase = {
  id: string;
  title: string;
  pinned?: boolean;
  connectionId: string;
  database?: string;
  schema?: string;
};

export type DbOverviewTab = DbTabBase & {
  kind: 'overview';
  objectKind: DbObjectKind;
};

export type DbTableTab = DbTabBase & {
  kind: 'table';
  table: string;
  objectKind: 'table' | 'view' | 'materialized_view';
  sessionId?: string;
  initialFilters?: DbDataFilter[];
  filterNonce?: number;
};

export type DbQueryTab = DbTabBase & {
  kind: 'query';
  sessionId?: string;
  sql: string;
  savedQueryId?: string;
  dirty?: boolean;
  snippetsOpen?: boolean;
  initialMode?: 'sql' | 'builder';
};

export type DbRedisTab = DbTabBase & {
  kind: 'redis';
  sessionId?: string;
  redisDb: number;
  initialKey?: string;
  keyNonce?: number;
  initialSubMode?: 'browse' | 'cli' | 'info' | 'pubsub';
};

export type DbDesignerObjectKind =
  | 'table'
  | 'view'
  | 'materialized_view'
  | 'function'
  | 'procedure'
  | 'event'
  | 'sequence';

export type DbDesignerTab = DbTabBase & {
  kind: 'designer';
  sessionId?: string;
  objectKind: DbDesignerObjectKind;
  objectName?: string;
  isNew?: boolean;
};

export type DbMongoTab = DbTabBase & {
  kind: 'mongo';
  sessionId?: string;
  database: string;
  collection?: string;
  initialSubTab?: 'documents' | 'aggregate' | 'indexes' | 'gridfs';
};

export type DbDdlTab = DbTabBase & {
  kind: 'ddl';
  objectKind: DbObjectKind;
  objectName: string;
  ddl?: string;
  dialect?: DbEngine;
};

export type DbSyncTransferTab = DbTabBase & {
  kind: 'transfer' | 'schema_sync' | 'data_sync';
  targetConnectionId?: string;
  targetDatabase?: string;
  targetSchema?: string;
  defaultTables?: string[];
  initialProfile?: DbProfile;
  initialSchemaPlan?: DbSchemaDiffPlanResult;
};

export type DbDataGenTab = DbTabBase & {
  kind: 'data_gen';
  defaultTables?: string[];
  initialProfile?: DbProfile;
};

export type DbMonitorTab = DbTabBase & {
  kind: 'monitor';
};

export type DbUserAdminTab = DbTabBase & {
  kind: 'user_admin';
};

export type DbGlobalSearchTab = DbTabBase & {
  kind: 'global_search';
  defaultConnectionIds?: string[];
  initialQuery?: string;
};

export interface DbModelerReverseTarget {
  connectionId: string;
  database?: string;
  schema?: string;
  tables?: string[];
  nonce: number;
}

export type DbModelerTab = DbTabBase & {
  kind: 'modeler';
  modelId?: string;
  reverseTarget?: DbModelerReverseTarget;
};

export interface DbBiSeedFromSql {
  connectionId: string;
  database?: string;
  schema?: string;
  sql: string;
  columns: DbQueryColumn[];
  rows: DbCellValue[][];
  title?: string;
  nonce: number;
}

export type DbBiDashboardTab = DbTabBase & {
  kind: 'bi_dashboard';
  workspaceId?: string;
  dashboardId?: string;
  sqlSeed?: DbBiSeedFromSql;
};

export type DbAutomationTab = DbTabBase & {
  kind: 'automation';
  batchId?: string;
};

export type DbEsSubTab = 'health' | 'indices' | 'search' | 'rest';

export type DbEsTab = DbTabBase & {
  kind: 'elasticsearch';
  initialSubTab?: DbEsSubTab;
  initialIndex?: string;
  focusNonce?: number;
};

export type DbWorkspaceSyncTab = DbTabBase & {
  kind: 'workspace_sync';
  initialSection?: DbWorkspaceSyncSection;
  initialAction?: 'export_rdws' | 'import_rdws' | 'import_ncx' | 'export_ncx' | 'sync';
  actionNonce?: number;
};

export type DbOverviewViewMode = 'icons' | 'list' | 'details';

export type DbConsoleTab = DbTabBase & {
  kind: 'console';
  sessionId?: string;
};

export type DbTab =
  | DbOverviewTab
  | DbTableTab
  | DbQueryTab
  | DbConsoleTab
  | DbRedisTab
  | DbDesignerTab
  | DbMongoTab
  | DbDdlTab
  | DbSyncTransferTab
  | DbDataGenTab
  | DbMonitorTab
  | DbUserAdminTab
  | DbGlobalSearchTab
  | DbModelerTab
  | DbBiDashboardTab
  | DbAutomationTab
  | DbEsTab
  | DbWorkspaceSyncTab;

export interface DbEngineMeta {
  id: DbEngine;
  label: string;
  shortLabel: string;
  category: DbDriverCategory;
  supportLevel: DbDriverSupportLevel;
  wireFamily: string;
  notes: string;
  defaultPort: number;
  defaultUser: string;
  phase1Ready: boolean;
  isRelational: boolean;
  hasSchemas: boolean;
  hasEvents: boolean;
  hasFile: boolean;
  hasMaterializedViews?: boolean;
  hasProcedures?: boolean;
  hasSequences?: boolean;
  hasTriggers?: boolean;
  isDocument?: boolean;
  isSearch?: boolean;
  isModelingOnly?: boolean;
}

export interface DbEnvMeta {
  id: DbEnvTag;
  label: string;
  badgeTone: 'good' | 'info' | 'warn' | 'error';
  colorHex: string;
}

export interface DbRoadmapTool {
  id: string;
  actionId?: MenuActionId;
  label: string;
  phase: string;
  category: 'transfer' | 'design' | 'analytics' | 'ops' | 'workspace';
  description: string;
}
