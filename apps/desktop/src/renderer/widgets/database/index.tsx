import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import {
  Activity, AlertTriangle, Archive, ArrowRightLeft, BarChart3, BookMarked, BookOpen, ChevronDown, ChevronUp, Clock3, Cloud, Code2, Columns2, Command,
  Copy, Database, Download, ExternalLink, Eye, FileCode2, FileKey2, FolderGit2, FolderPlus, GitBranch, GitCompare, History, Key, Keyboard, Layers, LayoutGrid, List, ListTodo,
  Lock, PanelBottom, PanelLeft, PanelRight, PenTool, Pin, Play, Plus, Radar, RefreshCw, RotateCcw, Search,
  Shield, Sparkles, Square, Table2, Terminal, Trash2, Upload, Users, Wrench, X,
} from 'lucide-react';
import type {
  DbAutomationBatch,
  DbAutomationRunEventData,
  DbBiDashboard,
  DbCellValue,
  DbConnection,
  DbConnectionDraft,
  DbDataFilter,
  DbDdlChangeSpec,
  DbDdlPreview,
  DbDependencyEdge,
  DbFavorite,
  DbGroup,
  DbJobSummary,
  DbMaintainAction,
  DbModelSummary,
  DbObjectKind,
  DbObjectSummary,
  DbProfile,
  DbSavedQuery,
  DbSchemaDiffPlanResult,
  DbSearchHit,
  DbSessionStateEventData,
  DbSessionSummary,
  DetachedTabPayload,
  Host,
  MenuActionId,
  SecurityLockStatus,
  WindowDetachedInitEventData,
} from '@relaydock/protocol';
import { bytesLabel, dbJobKindLabels, extractFaultCode, faultText, isActive, percent, requestKey, taskLabels, timeLabel } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import { ConnectionModal } from './connection-modal';
import { DbDataGrid } from './data-grid';
import { DbObjectDesigner, DependenciesModal } from './designer';
import { DbDocGeneratorModal } from './doc-generator-modal';
import { DbExplorerSidebar } from './explorer';
import {
  BackupRestoreModal,
  ExportWizardModal,
  ImportWizardModal,
  RemoteSqliteSyncModal,
} from './import-export-wizard';
import { DbInfoInspector } from './info-inspector';
import {
  CommandPaletteModal,
  CreateDatabaseModal,
  DiscoverDbModal,
  GroupModal,
  MoveToFolderModal,
  ObjectActionModal,
  ShortcutsModal,
  SqlJobModal,
  type ObjectModalAction,
  type PaletteItem,
} from './modals';
import { DbMongoPane } from './mongo-pane';
import { DbRedisPane } from './redis-pane';
import { DbRoutineRunnerModal } from './routine-runner-modal';
import { SecurityLockOverlay, SecurityLockSettingsModal } from './security-lock-modal';
import { loadShortcuts, matchesShortcut, type DbShortcutBindings } from './shortcuts';
import { DbSqlEditor } from './sql-editor';
import {
  claimAutomationDesktopNotify,
  loadWorkspaceSession,
  saveWorkspaceSession,
  useDbStore,
} from './store';
import type { DbSyncTransferMode } from './sync-transfer';
import type {
  DatabaseWorkspaceProps,
  DbBiSeedFromSql,
  DbDesignerObjectKind,
  DbEsSubTab,
  DbModelerReverseTarget,
  DbOverviewTab,
  DbOverviewViewMode,
  DbQueryTab,
  DbTab,
  DbWorkspaceSummary,
  DbWorkspaceSyncSection,
} from './types';
import {
  cleanConnectionDraftForRpc,
  connectionToDraft,
  DB_AUTOMATION_RUN_STATE_LABELS,
  DB_DRIVER_CATEGORY_LABELS,
  DB_DRIVER_CATEGORY_ORDER,
  DB_ENGINES,
  DB_ENV_META,
  DB_MAINTAIN_ACTION_LABELS,
  DB_OBJECT_KIND_LABELS,
  getConnectionAccentColor,
  getEngineMeta,
  makeNodeKey,
  parseRedisDbFromLabel,
  sanitizeDefaultFileName,
} from './utils';
import './database.css';

const DbConsolePane = lazy(() => import('./console-pane'));
const DbSyncTransferPane = lazy(() => import('./sync-transfer').then((m) => ({ default: m.DbSyncTransferPane })));
const DbDataGenPane = lazy(() => import('./data-gen').then((m) => ({ default: m.DbDataGenPane })));
const DbServerMonitorPane = lazy(() => import('./monitor').then((m) => ({ default: m.DbServerMonitorPane })));
const DbUserAdminPane = lazy(() => import('./user-admin').then((m) => ({ default: m.DbUserAdminPane })));
const DbGlobalSearchPane = lazy(() => import('./global-search').then((m) => ({ default: m.DbGlobalSearchPane })));
const DbModelerPane = lazy(() => import('./modeler').then((m) => ({ default: m.DbModelerPane })));
const DbBiDashboardPane = lazy(() => import('./bi-dashboard').then((m) => ({ default: m.DbBiDashboardPane })));
const DbAutomationPane = lazy(() => import('./automation').then((m) => ({ default: m.DbAutomationPane })));
const DbEsPane = lazy(() => import('./es-pane').then((m) => ({ default: m.DbEsPane })));
const DbWorkspaceSyncPane = lazy(() => import('./workspace-sync').then((m) => ({ default: m.DbWorkspaceSyncPane })));

export type { DatabaseWorkspaceProps, DbWorkspaceRequest, DbWorkspaceSummary } from './types';

function isDesignableKind(kind: DbObjectKind): kind is DbDesignerObjectKind {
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

function renderObjectKindIcon(kind: DbObjectKind, size = 14) {
  if (kind === 'table') return <Table2 size={size} aria-hidden="true" />;
  if (kind === 'view') return <Eye size={size} aria-hidden="true" />;
  if (kind === 'materialized_view' || kind === 'collection') return <Layers size={size} aria-hidden="true" />;
  if (kind === 'function' || kind === 'procedure') return <Code2 size={size} aria-hidden="true" />;
  if (kind === 'event') return <Sparkles size={size} aria-hidden="true" />;
  return <Database size={size} aria-hidden="true" />;
}

export function buildDetachedTabPayload(tab: DbTab): DetachedTabPayload {
  const base: DetachedTabPayload = {
    title: tab.title,
    tabKind: tab.kind,
    connectionId: tab.connectionId,
    ...(tab.database ? { database: tab.database } : {}),
    ...(tab.schema ? { schema: tab.schema } : {}),
  };
  switch (tab.kind) {
    case 'table':
      return { ...base, objectName: tab.table, objectKind: tab.objectKind };
    case 'query':
      return { ...base, ...(tab.sql ? { sql: tab.sql } : {}) };
    case 'designer':
      return { ...base, objectKind: tab.objectKind, ...(tab.objectName ? { objectName: tab.objectName } : {}) };
    case 'ddl':
      return { ...base, objectKind: tab.objectKind, objectName: tab.objectName };
    case 'overview':
      return { ...base, objectKind: tab.objectKind };
    case 'redis':
      return { ...base, redisDb: tab.redisDb };
    case 'mongo':
      return { ...base, ...(tab.collection ? { collection: tab.collection } : {}) };
    case 'modeler':
      return { ...base, ...(tab.modelId ? { modelId: tab.modelId } : {}) };
    case 'bi_dashboard':
      return {
        ...base,
        ...(tab.workspaceId ? { workspaceId: tab.workspaceId } : {}),
        ...(tab.dashboardId ? { dashboardId: tab.dashboardId } : {}),
      };
    default:
      return base;
  }
}

export function buildTabFromDetachedPayload(
  payload: WindowDetachedInitEventData,
  seq: number,
  sessionId?: string,
): DbTab {
  const id = `detached:${payload.windowId}:${payload.tabKind}:${seq}`;
  const base = {
    id,
    title: payload.title,
    connectionId: payload.connectionId,
    ...(payload.database ? { database: payload.database } : {}),
    ...(payload.schema ? { schema: payload.schema } : {}),
  };

  switch (payload.tabKind) {
    case 'table': {
      const objectKind =
        payload.objectKind === 'view' || payload.objectKind === 'materialized_view'
          ? payload.objectKind
          : 'table';
      return {
        ...base,
        kind: 'table',
        table: payload.objectName || payload.title,
        objectKind,
        ...(sessionId ? { sessionId } : {}),
      };
    }
    case 'query':
      return {
        ...base,
        kind: 'query',
        sql: payload.sql ?? '',
        ...(sessionId ? { sessionId } : {}),
      };
    case 'console':
      return {
        ...base,
        kind: 'console',
        ...(sessionId ? { sessionId } : {}),
      };
    case 'redis':
      return {
        ...base,
        kind: 'redis',
        redisDb: typeof payload.redisDb === 'number' ? payload.redisDb : 0,
        ...(sessionId ? { sessionId } : {}),
      };
    case 'mongo':
      return {
        ...base,
        kind: 'mongo',
        database: payload.database || 'admin',
        ...(payload.collection ? { collection: payload.collection } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    case 'designer': {
      const objectKind: DbDesignerObjectKind =
        payload.objectKind && isDesignableKind(payload.objectKind) ? payload.objectKind : 'table';
      return {
        ...base,
        kind: 'designer',
        objectKind,
        ...(payload.objectName ? { objectName: payload.objectName } : {}),
        ...(sessionId ? { sessionId } : {}),
      };
    }
    case 'overview':
      return {
        ...base,
        kind: 'overview',
        objectKind: payload.objectKind ?? 'table',
      };
    case 'ddl':
      return {
        ...base,
        kind: 'ddl',
        objectKind: payload.objectKind ?? 'table',
        objectName: payload.objectName || payload.title,
      };
    case 'transfer':
    case 'schema_sync':
    case 'data_sync':
      return { ...base, kind: payload.tabKind };
    case 'data_gen':
      return { ...base, kind: 'data_gen' };
    case 'monitor':
      return { ...base, kind: 'monitor' };
    case 'user_admin':
      return { ...base, kind: 'user_admin' };
    case 'global_search':
      return { ...base, kind: 'global_search' };
    case 'modeler':
      return {
        ...base,
        kind: 'modeler',
        ...(payload.modelId ? { modelId: payload.modelId } : {}),
      };
    case 'bi_dashboard':
      return {
        ...base,
        kind: 'bi_dashboard',
        ...(payload.workspaceId ? { workspaceId: payload.workspaceId } : {}),
        ...(payload.dashboardId ? { dashboardId: payload.dashboardId } : {}),
      };
    case 'automation':
      return { ...base, kind: 'automation' };
    case 'elasticsearch':
      return { ...base, kind: 'elasticsearch' };
    case 'workspace_sync':
      return { ...base, kind: 'workspace_sync' };
    default:
      return {
        ...base,
        kind: 'query',
        sql: payload.sql ?? '',
        ...(sessionId ? { sessionId } : {}),
      };
  }
}

interface BatchOverviewActionState {
  kind: 'truncate' | 'drop' | 'dump_sql';
  connection: DbConnection;
  sessionId?: string;
  database?: string;
  schema?: string;
  objectKind: DbObjectKind;
  names: string[];
}

function BatchOverviewActionModal({
  api,
  action,
  onCancel,
  onCompleted,
  onJobStarted,
}: {
  api: DatabaseWorkspaceProps['api'];
  action: BatchOverviewActionState;
  onCancel: () => void;
  onCompleted: (summary: string) => void;
  onJobStarted: (jobId: string, job?: DbJobSummary) => void;
}) {
  const [confirmed, setConfirmed] = useState(false);
  const [includeData, setIncludeData] = useState(true);
  const [outputToken, setOutputToken] = useState('');
  const [pickedName, setPickedName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const isDump = action.kind === 'dump_sql';
  const isTruncate = action.kind === 'truncate';
  const title = isDump
    ? `批量转储 SQL（${action.names.length} 个对象）`
    : isTruncate
      ? `批量清空数据表（${action.names.length} 张表）`
      : `批量删除${DB_OBJECT_KIND_LABELS[action.objectKind]}（${action.names.length} 项）`;

  async function pickDumpTarget() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbSqlSave',
        defaultName: sanitizeDefaultFileName(action.database || action.connection.name, '.sql', 'batch-dump'),
      });
      if (picked) {
        setOutputToken(picked.token);
        setPickedName(picked.name);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function executeBatch() {
    if (busy) return;
    if (isDump) {
      if (!outputToken) {
        setError('请先选择本机 .sql 保存路径。');
        return;
      }
      setBusy(true);
      setError('');
      try {
        const res = await api.call('db.job.start', {
          kind: 'dump_sql',
          requestKey: requestKey(),
          sourceConnectionId: action.connection.id,
          ...(action.database ? { databaseName: action.database } : {}),
          ...(action.schema ? { schemaName: action.schema } : {}),
          objects: action.names,
          executionLocation: 'local',
          outputToken,
          options: { includeData },
          confirmed: true,
        });
        onJobStarted(res.jobId, res.job);
      } catch (cause) {
        setError(faultText(cause));
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!confirmed) return;
    setBusy(true);
    setError('');
    let succeeded = 0;
    const failures: string[] = [];
    for (const name of action.names) {
      try {
        if (isTruncate) {
          await api.call('db.meta.truncateTable', {
            connectionId: action.connection.id,
            ...(action.sessionId ? { sessionId: action.sessionId } : {}),
            ...(action.database ? { database: action.database } : {}),
            ...(action.schema ? { schema: action.schema } : {}),
            name,
            confirmed: true,
          });
        } else {
          await api.call('db.meta.dropObject', {
            connectionId: action.connection.id,
            ...(action.sessionId ? { sessionId: action.sessionId } : {}),
            ...(action.database ? { database: action.database } : {}),
            ...(action.schema ? { schema: action.schema } : {}),
            kind: action.objectKind,
            name,
            confirmed: true,
          });
        }
        succeeded++;
      } catch (cause) {
        failures.push(`${name}: ${faultText(cause)}`);
      }
    }
    setBusy(false);
    if (failures.length > 0 && succeeded === 0) {
      setError(failures.join('；'));
      return;
    }
    const verb = isTruncate ? '清空' : '删除';
    const summary = failures.length > 0
      ? `批量${verb}部分完成：成功 ${succeeded} 项，失败 ${failures.length} 项（${failures.join('；')}）`
      : `已批量${verb} ${succeeded} 个对象。`;
    onCompleted(summary);
  }

  return (
    <Modal
      title={title}
      description={
        isDump
          ? '将选中的对象批量流式转储到本机 SQL 脚本文件。'
          : '高危批量操作不可逆，请仔细核对对象清单后再执行。'
      }
      onDismiss={onCancel}
      busy={busy}
    >
      <div className="rd-dialog-body">
        <Notice tone={isDump ? 'info' : 'warn'}>
          {isDump
            ? `连接：${action.connection.name}${action.database ? ` / ${action.database}` : ''} · 共选中 ${action.names.length} 个对象。`
            : isTruncate
              ? `即将对以下 ${action.names.length} 张表执行 TRUNCATE 清空操作，所有行数据将被永久清除！`
              : `即将对以下 ${action.names.length} 个对象执行 DROP 删除操作，结构与数据均无法直接撤销！`}
        </Notice>
        <div className="db-batch-object-chips" aria-label="批量目标对象列表">
          {action.names.map((name) => (
            <code key={name} className="db-p3-stat-pill">{name}</code>
          ))}
        </div>
        {isDump ? (
          <>
            <div className="key-picker">
              <button type="button" className="rd-button primary" disabled={busy} onClick={() => void pickDumpTarget()}>
                <Download size={14} aria-hidden="true" />选择 SQL 保存路径
              </button>
              <span>{pickedName || '尚未选择导出路径'}</span>
            </div>
            <label className="rd-check">
              <input
                type="checkbox"
                checked={includeData}
                disabled={busy}
                onChange={(e) => setIncludeData(e.currentTarget.checked)}
              />
              同时转储表数据（INSERT 语句）
            </label>
          </>
        ) : (
          <label className="rd-check">
            <input
              type="checkbox"
              aria-label="确认执行批量高危操作"
              checked={confirmed}
              disabled={busy}
              onChange={(e) => setConfirmed(e.currentTarget.checked)}
            />
            我已核对以上 {action.names.length} 个对象名称，确认执行批量{isTruncate ? '清空' : '删除'}操作
          </label>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" data-focus-initial disabled={busy} onClick={onCancel}>取消</button>
        <button
          type="button"
          className={`rd-button ${isDump ? 'primary' : 'danger'}`}
          disabled={busy || (isDump ? !outputToken : !confirmed)}
          onClick={() => void executeBatch()}
        >
          {busy && <Spinner />}
          {isDump ? '开始批量转储 SQL' : isTruncate ? '确认批量清空' : '确认批量删除'}
        </button>
      </footer>
    </Modal>
  );
}

interface OracleObjectModalState {
  connection: DbConnection;
  sessionId?: string;
  database?: string;
  schema?: string;
  kind: 'package' | 'synonym' | 'tablespace';
}

function OracleEnterpriseObjectModal({
  api,
  state,
  onCancel,
  onApplied,
}: {
  api: DatabaseWorkspaceProps['api'];
  state: OracleObjectModalState;
  onCancel: () => void;
  onApplied: (summary: string) => void;
}) {
  const [objectName, setObjectName] = useState('');
  const [orReplace, setOrReplace] = useState(true);
  const [packageSpec, setPackageSpec] = useState('PROCEDURE ping;');
  const [packageBody, setPackageBody] = useState('PROCEDURE ping IS BEGIN NULL; END;');
  const [synonymTarget, setSynonymTarget] = useState('');
  const [isPublic, setIsPublic] = useState(false);
  const [definition, setDefinition] = useState("DATAFILE 'ts_data01.dbf' SIZE 50M AUTOEXTEND ON");
  const [preview, setPreview] = useState<DbDdlPreview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const kindLabel = DB_OBJECT_KIND_LABELS[state.kind];

  function buildSpec(): DbDdlChangeSpec {
    if (state.kind === 'package') {
      return {
        action: 'create_package',
        ...(state.database ? { database: state.database } : {}),
        ...(state.schema ? { schema: state.schema } : {}),
        objectKind: 'package',
        objectName: objectName.trim(),
        orReplace,
        packageSpec: packageSpec.trim(),
        ...(packageBody.trim() ? { packageBody: packageBody.trim() } : {}),
      };
    }
    if (state.kind === 'synonym') {
      return {
        action: 'create_synonym',
        ...(state.database ? { database: state.database } : {}),
        ...(state.schema ? { schema: state.schema } : {}),
        objectKind: 'synonym',
        objectName: objectName.trim(),
        orReplace,
        synonymTarget: synonymTarget.trim(),
        isPublic,
      };
    }
    return {
      action: 'create_tablespace',
      ...(state.database ? { database: state.database } : {}),
      objectKind: 'tablespace',
      objectName: objectName.trim(),
      definition: definition.trim(),
    };
  }

  async function handlePreview() {
    if (!objectName.trim()) {
      setError(`请填写${kindLabel}名称。`);
      return;
    }
    if (state.kind === 'synonym' && !synonymTarget.trim()) {
      setError('请填写同义词目标对象名称（synonymTarget）。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await api.call('db.meta.previewDDL', {
        connectionId: state.connection.id,
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        spec: buildSpec(),
      });
      setPreview(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleApply() {
    if (!objectName.trim() || busy) return;
    if (state.kind === 'synonym' && !synonymTarget.trim()) {
      setError('请填写同义词目标对象名称（synonymTarget）。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const spec = buildSpec();
      const ddlPreview = preview ?? await api.call('db.meta.previewDDL', {
        connectionId: state.connection.id,
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        spec,
      });
      setPreview(ddlPreview);
      const res = await api.call('db.meta.applyDDL', {
        connectionId: state.connection.id,
        ...(state.sessionId ? { sessionId: state.sessionId } : {}),
        spec,
        confirmed: true,
        expectedSql: ddlPreview.sql,
      });
      onApplied(`已创建${kindLabel} ${objectName.trim()}（执行 ${res.statementsExecuted} 条语句，${res.elapsedMs} ms）。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`新建 Oracle ${kindLabel}`}
      description={`连接：${state.connection.name}${state.schema ? ` / ${state.schema}` : ''}`}
      onDismiss={onCancel}
      busy={busy}
    >
      <div className="rd-dialog-body">
        <div className="rd-form">
          <label>
            {kindLabel}名称
            <input
              data-focus-initial
              aria-label={`${kindLabel}名称`}
              required
              value={objectName}
              placeholder={state.kind === 'package' ? 'PKG_FINANCE' : state.kind === 'synonym' ? 'SYN_ORDERS' : 'TS_APP_DATA'}
              onChange={(e) => { setObjectName(e.currentTarget.value); setPreview(undefined); }}
            />
          </label>

          {state.kind === 'package' && (
            <>
              <label className="rd-check">
                <input type="checkbox" checked={orReplace} onChange={(e) => { setOrReplace(e.currentTarget.checked); setPreview(undefined); }} />
                使用 CREATE OR REPLACE
              </label>
              <label>
                包头声明 (Package Specification)
                <textarea rows={4} className="db-cell-textarea" value={packageSpec} onChange={(e) => { setPackageSpec(e.currentTarget.value); setPreview(undefined); }} />
              </label>
              <label>
                包体实现 (Package Body，可选)
                <textarea rows={5} className="db-cell-textarea" value={packageBody} onChange={(e) => { setPackageBody(e.currentTarget.value); setPreview(undefined); }} />
              </label>
            </>
          )}

          {state.kind === 'synonym' && (
            <>
              <label>
                目标对象 (FOR target)
                <input
                  aria-label="同义词目标对象"
                  required
                  value={synonymTarget}
                  placeholder="HR.EMPLOYEES"
                  onChange={(e) => { setSynonymTarget(e.currentTarget.value); setPreview(undefined); }}
                />
              </label>
              <div className="db-toolbar-group">
                <label className="rd-check">
                  <input type="checkbox" checked={orReplace} onChange={(e) => { setOrReplace(e.currentTarget.checked); setPreview(undefined); }} />
                  OR REPLACE
                </label>
                <label className="rd-check">
                  <input type="checkbox" checked={isPublic} onChange={(e) => { setIsPublic(e.currentTarget.checked); setPreview(undefined); }} />
                  PUBLIC 同义词
                </label>
              </div>
            </>
          )}

          {state.kind === 'tablespace' && (
            <label>
              数据文件与存储选项定义
              <textarea
                aria-label="表空间定义"
                rows={4}
                className="db-cell-textarea"
                value={definition}
                onChange={(e) => { setDefinition(e.currentTarget.value); setPreview(undefined); }}
              />
            </label>
          )}
        </div>

        {preview && (
          <div>
            <strong>DDL 预览</strong>
            <pre className="db-ddl-pre">{preview.sql}</pre>
          </div>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" className="rd-button" disabled={busy || !objectName.trim()} onClick={() => void handlePreview()}>
          预览 DDL
        </button>
        <button type="button" className="rd-button primary" disabled={busy || !objectName.trim()} onClick={() => void handleApply()}>
          {busy && <Spinner />}创建{kindLabel}
        </button>
      </footer>
    </Modal>
  );
}

function OverviewTabView({
  connection,
  tab,
  objects,
  loading,
  viewMode,
  selectedObjectName,
  onViewModeChange,
  onSelectObject,
  onRefresh,
  onOpenTable,
  onOpenMongo,
  onOpenDesigner,
  onOpenDependencies,
  onRunRoutine,
  onRefreshMaterializedView,
  onCreateOracleObject,
  onCreateMongoCollection,
  onObjectAction,
  onBatchExport,
  onBatchDumpSql,
  onBatchTruncate,
  onBatchDrop,
  onOpenDocGenerator,
  onNewQuery,
}: {
  connection: DbConnection;
  tab: DbOverviewTab;
  objects: DbObjectSummary[];
  loading: boolean;
  viewMode: DbOverviewViewMode;
  selectedObjectName?: string;
  onViewModeChange: (mode: DbOverviewViewMode) => void;
  onSelectObject: (obj: DbObjectSummary, shouldInspect?: boolean) => void;
  onRefresh: () => void;
  onOpenTable: (name: string, kind: 'table' | 'view' | 'materialized_view') => void;
  onOpenMongo: (collection: string) => void;
  onOpenDesigner: (kind: DbDesignerObjectKind, name?: string, isNew?: boolean) => void;
  onOpenDependencies: (name: string) => void;
  onRunRoutine?: (kind: 'function' | 'procedure', name: string) => void;
  onRefreshMaterializedView?: (name: string) => void;
  onCreateOracleObject?: (kind: 'package' | 'synonym' | 'tablespace') => void;
  onCreateMongoCollection?: () => void;
  onObjectAction: (kind: 'ddl' | 'rename' | 'truncate' | 'drop', name: string) => void;
  onBatchExport: (names: string[]) => void;
  onBatchDumpSql: (names: string[]) => void;
  onBatchTruncate: (names: string[]) => void;
  onBatchDrop: (names: string[]) => void;
  onOpenDocGenerator?: (tables?: string[]) => void;
  onNewQuery: (sql?: string) => void;
}) {
  const [filter, setFilter] = useState('');
  const [checkedSet, setCheckedSet] = useState<Set<string>>(() => new Set());

  const filtered = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle) return objects;
    return objects.filter((o) => `${o.name} ${o.comment ?? ''} ${o.engine ?? ''}`.toLowerCase().includes(needle));
  }, [filter, objects]);

  // Prune selections when object list or tab changes
  useEffect(() => {
    setCheckedSet((prev) => {
      if (prev.size === 0) return prev;
      const valid = new Set(objects.map((o) => o.name));
      const next = new Set<string>();
      for (const name of prev) {
        if (valid.has(name)) next.add(name);
      }
      return next.size === prev.size ? prev : next;
    });
  }, [objects, tab.id]);

  const checkedList = useMemo(
    () => filtered.filter((o) => checkedSet.has(o.name)).map((o) => o.name),
    [checkedSet, filtered],
  );
  const allFilteredChecked = filtered.length > 0 && checkedList.length === filtered.length;

  const { totalRows, totalBytes } = useMemo(() => {
    let rows = 0;
    let bytes = 0;
    for (const obj of filtered) {
      if (typeof obj.rowCountEstimate === 'number' && Number.isFinite(obj.rowCountEstimate)) {
        rows += obj.rowCountEstimate;
      }
      if (typeof obj.dataBytes === 'number' && Number.isFinite(obj.dataBytes)) {
        bytes += obj.dataBytes;
      }
      if (typeof obj.indexBytes === 'number' && Number.isFinite(obj.indexBytes)) {
        bytes += obj.indexBytes;
      }
    }
    return { totalRows: rows, totalBytes: bytes };
  }, [filtered]);

  const canBrowseData = tab.objectKind === 'table' || tab.objectKind === 'view' || tab.objectKind === 'materialized_view';
  const isMongoColl = connection.engine === 'mongodb' && tab.objectKind === 'collection';
  const designable = connection.engine !== 'mongodb' && isDesignableKind(tab.objectKind);
  const isRelational = getEngineMeta(connection.engine).isRelational;

  function toggleChecked(name: string) {
    setCheckedSet((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function toggleSelectAll() {
    if (allFilteredChecked) {
      setCheckedSet(new Set());
    } else {
      setCheckedSet(new Set(filtered.map((o) => o.name)));
    }
  }

  function invertSelection() {
    setCheckedSet((prev) => {
      const next = new Set<string>();
      for (const obj of filtered) {
        if (!prev.has(obj.name)) next.add(obj.name);
      }
      return next;
    });
  }

  function handleDoubleClickObject(obj: DbObjectSummary) {
    if (isMongoColl) onOpenMongo(obj.name);
    else if (canBrowseData) onOpenTable(obj.name, tab.objectKind as 'table' | 'view' | 'materialized_view');
    else if (designable) onOpenDesigner(tab.objectKind as DbDesignerObjectKind, obj.name, false);
    else onObjectAction('ddl', obj.name);
  }

  return (
    <div className="db-overview-pane">
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <strong>{connection.name}{tab.database ? ` / ${tab.database}` : ''}{tab.schema ? `.${tab.schema}` : ''} · {DB_OBJECT_KIND_LABELS[tab.objectKind]}总览</strong>
          <Badge tone="neutral">{filtered.length} 项</Badge>
        </div>
        <div className="db-toolbar-group">
          <div className="db-overview-view-switch" role="group" aria-label="概览视图模式">
            {([
              ['icons', '大图标', LayoutGrid],
              ['list', '列表', List],
              ['details', '详细信息', Table2],
            ] as const).map(([mode, label, Icon]) => (
              <button
                key={mode}
                type="button"
                className={`db-seg-btn${viewMode === mode ? ' is-active' : ''}`}
                aria-pressed={viewMode === mode}
                title={`${label}视图`}
                onClick={() => onViewModeChange(mode)}
              >
                <Icon size={12} aria-hidden="true" />
                <span>{label}</span>
              </button>
            ))}
          </div>
          <label className="rd-search db-inline-search">
            <Search size={13} aria-hidden="true" />
            <input aria-label="筛选对象名称" placeholder="筛选对象…" value={filter} onChange={(e) => setFilter(e.currentTarget.value)} />
          </label>
          <button type="button" className="db-tb-btn" disabled={loading} onClick={onRefresh}>
            <RefreshCw size={13} aria-hidden="true" />刷新
          </button>
          {designable && (
            <button type="button" className="db-tb-btn" onClick={() => onOpenDesigner(tab.objectKind as DbDesignerObjectKind, undefined, true)}>
              <PenTool size={13} aria-hidden="true" />新建{DB_OBJECT_KIND_LABELS[tab.objectKind]}
            </button>
          )}
          {(tab.objectKind === 'package' || tab.objectKind === 'synonym' || tab.objectKind === 'tablespace') && onCreateOracleObject && (
            <button type="button" className="db-tb-btn" disabled={connection.readOnly} onClick={() => onCreateOracleObject(tab.objectKind as 'package' | 'synonym' | 'tablespace')}>
              <Plus size={13} aria-hidden="true" />新建{DB_OBJECT_KIND_LABELS[tab.objectKind]}
            </button>
          )}
          {isMongoColl && onCreateMongoCollection && (
            <button type="button" className="db-tb-btn is-primary" disabled={connection.readOnly} onClick={() => onCreateMongoCollection()}>
              <Plus size={13} aria-hidden="true" />新建集合
            </button>
          )}
          {isRelational && connection.engine !== 'dm' && onOpenDocGenerator && (
            <button type="button" className="db-tb-btn" onClick={() => onOpenDocGenerator()}>
              <BookOpen size={13} aria-hidden="true" />生成文档
            </button>
          )}
          {connection.engine !== 'mongodb' && (
            <button type="button" className="db-tb-btn is-primary" onClick={() => onNewQuery()}>
              <FileCode2 size={13} aria-hidden="true" />新建查询
            </button>
          )}
        </div>
      </div>

      {/* Multi-select Batch Action Bar */}
      {checkedList.length > 0 && (
        <div className="db-overview-batch-bar" role="region" aria-label="对象批量操作栏">
          <div className="db-toolbar-group">
            <Badge tone="info">已选 {checkedList.length} 项</Badge>
            <button type="button" className="db-tb-btn" onClick={toggleSelectAll}>
              {allFilteredChecked ? '取消全选' : '全选当前'}
            </button>
            <button type="button" className="db-tb-btn" onClick={invertSelection}>
              反选
            </button>
            <button type="button" className="db-tb-btn" onClick={() => setCheckedSet(new Set())}>
              清空选择
            </button>
          </div>
          <div className="db-toolbar-group">
            {isRelational && (tab.objectKind === 'table' || tab.objectKind === 'view') && (
              <button type="button" className="db-tb-btn" onClick={() => onBatchExport(checkedList)}>
                <Download size={12} aria-hidden="true" />批量导出
              </button>
            )}
            {isRelational && connection.engine !== 'dm' && tab.objectKind === 'table' && onOpenDocGenerator && (
              <button type="button" className="db-tb-btn" onClick={() => onOpenDocGenerator(checkedList)}>
                <BookOpen size={12} aria-hidden="true" />生成所选表文档
              </button>
            )}
            {isRelational && (
              <button type="button" className="db-tb-btn" onClick={() => onBatchDumpSql(checkedList)}>
                <FileCode2 size={12} aria-hidden="true" />批量转储 SQL
              </button>
            )}
            {tab.objectKind === 'table' && (
              <button type="button" className="db-tb-btn is-danger" disabled={connection.readOnly} onClick={() => onBatchTruncate(checkedList)}>
                <Trash2 size={12} aria-hidden="true" />批量清空表
              </button>
            )}
            <button type="button" className="db-tb-btn is-danger" disabled={connection.readOnly} onClick={() => onBatchDrop(checkedList)}>
              <Trash2 size={12} aria-hidden="true" />批量删除对象
            </button>
          </div>
        </div>
      )}

      <div className="db-grid-scroll">
        {loading && objects.length === 0 ? (
          <p className="rd-loading db-pad"><Spinner />正在读取对象列表…</p>
        ) : filtered.length === 0 ? (
          <div className="db-pad">
            <EmptyState icon={<Table2 size={20} />} title={`暂无${DB_OBJECT_KIND_LABELS[tab.objectKind]}`}>
              可点击刷新或通过设计器 / SQL 编辑器创建新对象。
            </EmptyState>
          </div>
        ) : viewMode === 'icons' ? (
          <div className="db-overview-icons-grid" role="list" aria-label="对象大图标视图">
            {filtered.map((obj) => {
              const checked = checkedSet.has(obj.name);
              const selected = selectedObjectName === obj.name;
              return (
                <div
                  key={obj.name}
                  role="listitem"
                  className={`db-overview-icon-card${selected ? ' is-selected' : ''}${checked ? ' is-checked' : ''}`}
                  title={obj.comment || obj.name}
                  onClick={(e) => onSelectObject(obj, e.detail <= 1)}
                  onDoubleClick={() => handleDoubleClickObject(obj)}
                >
                  <label className="db-overview-card-check" onClick={(e) => e.stopPropagation()}>
                    <input
                      type="checkbox"
                      aria-label={`选择对象 ${obj.name}`}
                      checked={checked}
                      onChange={() => toggleChecked(obj.name)}
                    />
                  </label>
                  <div className="db-overview-card-icon">{renderObjectKindIcon(obj.kind, 24)}</div>
                  <strong className="db-overview-card-name">{obj.name}</strong>
                  <small className="db-overview-card-meta">
                    {obj.rowCountEstimate !== undefined ? `${obj.rowCountEstimate.toLocaleString('zh-CN')} 行` : DB_OBJECT_KIND_LABELS[obj.kind]}
                    {obj.dataBytes !== undefined ? ` · ${bytesLabel(obj.dataBytes)}` : ''}
                  </small>
                </div>
              );
            })}
          </div>
        ) : viewMode === 'list' ? (
          <div className="db-overview-list-grid" role="list" aria-label="对象列表视图">
            {filtered.map((obj) => {
              const checked = checkedSet.has(obj.name);
              const selected = selectedObjectName === obj.name;
              return (
                <div
                  key={obj.name}
                  role="listitem"
                  className={`db-overview-list-item${selected ? ' is-selected' : ''}${checked ? ' is-checked' : ''}`}
                  title={obj.comment || obj.name}
                  onClick={(e) => onSelectObject(obj, e.detail <= 1)}
                  onDoubleClick={() => handleDoubleClickObject(obj)}
                >
                  <input
                    type="checkbox"
                    aria-label={`选择对象 ${obj.name}`}
                    checked={checked}
                    onClick={(e) => e.stopPropagation()}
                    onChange={() => toggleChecked(obj.name)}
                  />
                  {renderObjectKindIcon(obj.kind, 14)}
                  <span className="db-overview-list-name">{obj.name}</span>
                  {obj.rowCountEstimate !== undefined && (
                    <small className="db-tree-count">{obj.rowCountEstimate.toLocaleString('zh-CN')}</small>
                  )}
                </div>
              );
            })}
          </div>
        ) : (
          <table className="db-data-table db-overview-table" aria-label="对象详细信息视图">
            <thead>
              <tr>
                <th className="db-overview-check-col">
                  <input
                    type="checkbox"
                    aria-label="全选对象"
                    checked={allFilteredChecked}
                    onChange={toggleSelectAll}
                  />
                </th>
                <th>名称</th>
                <th>类型</th>
                <th>行数</th>
                <th>数据大小</th>
                <th>引擎</th>
                <th>创建时间</th>
                <th>修改时间</th>
                <th>注释</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((obj) => {
                const checked = checkedSet.has(obj.name);
                const selected = selectedObjectName === obj.name;
                return (
                  <tr
                    key={obj.name}
                    className={selected || checked ? 'is-selected' : undefined}
                    onClick={(e) => onSelectObject(obj, e.detail <= 1)}
                    onDoubleClick={() => handleDoubleClickObject(obj)}
                  >
                    <td className="db-overview-check-col" onClick={(e) => e.stopPropagation()}>
                      <input
                        type="checkbox"
                        aria-label={`选择对象 ${obj.name}`}
                        checked={checked}
                        onChange={() => toggleChecked(obj.name)}
                      />
                    </td>
                    <td><strong>{obj.name}</strong></td>
                    <td>{DB_OBJECT_KIND_LABELS[obj.kind]}</td>
                    <td>{obj.rowCountEstimate !== undefined ? obj.rowCountEstimate.toLocaleString('zh-CN') : '—'}</td>
                    <td>{obj.dataBytes !== undefined ? bytesLabel(obj.dataBytes) : '—'}</td>
                    <td>{obj.engine ?? '—'}</td>
                    <td>{obj.createdAt ? timeLabel(obj.createdAt) : '—'}</td>
                    <td>{obj.updatedAt ? timeLabel(obj.updatedAt) : '—'}</td>
                    <td>{obj.comment ?? '—'}</td>
                    <td onClick={(e) => e.stopPropagation()}>
                      <div className="db-toolbar-group">
                        {isMongoColl && (
                          <button type="button" className="db-tb-btn is-primary" onClick={() => onOpenMongo(obj.name)}>
                            打开文档
                          </button>
                        )}
                        {canBrowseData && (
                          <button type="button" className="db-tb-btn is-primary" onClick={() => onOpenTable(obj.name, tab.objectKind as 'table' | 'view' | 'materialized_view')}>
                            打开数据
                          </button>
                        )}
                        {(tab.objectKind === 'function' || tab.objectKind === 'procedure') && onRunRoutine && (
                          <button type="button" className="db-tb-btn is-primary" onClick={() => onRunRoutine(tab.objectKind as 'function' | 'procedure', obj.name)}>
                            <Play size={12} aria-hidden="true" />运行
                          </button>
                        )}
                        {tab.objectKind === 'materialized_view' && onRefreshMaterializedView && (
                          <button type="button" className="db-tb-btn" title="刷新物化视图数据" onClick={() => onRefreshMaterializedView(obj.name)}>
                            <RefreshCw size={12} aria-hidden="true" />刷新
                          </button>
                        )}
                        {designable && (
                          <button type="button" className="db-tb-btn" onClick={() => onOpenDesigner(tab.objectKind as DbDesignerObjectKind, obj.name, false)}>
                            设计
                          </button>
                        )}
                        {!isMongoColl && (
                          <>
                            <button type="button" className="db-tb-btn" onClick={() => onObjectAction('ddl', obj.name)}>DDL</button>
                            <button type="button" className="db-tb-btn" onClick={() => onOpenDependencies(obj.name)}>
                              <GitBranch size={12} aria-hidden="true" />依赖
                            </button>
                          </>
                        )}
                        <button type="button" className="db-tb-btn" onClick={() => onObjectAction('rename', obj.name)}>重命名</button>
                        {tab.objectKind === 'table' && (
                          <button type="button" className="db-tb-btn is-danger" onClick={() => onObjectAction('truncate', obj.name)}>清空</button>
                        )}
                        <button type="button" className="db-tb-btn is-danger" onClick={() => onObjectAction('drop', obj.name)}>删除</button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Bottom Summary Status Bar */}
      <footer className="db-overview-statusbar" aria-label="对象概览摘要状态栏">
        <span>
          对象总数：<strong>{filtered.length}</strong>
          {filtered.length !== objects.length && ` / ${objects.length}`}
        </span>
        <span>已选：<strong>{checkedList.length}</strong> 项</span>
        <span>总行数：<strong>{totalRows.toLocaleString('zh-CN')}</strong></span>
        <span>总空间占用：<strong>{bytesLabel(totalBytes)}</strong></span>
      </footer>
    </div>
  );
}

function isLiveDbSession(sess: DbSessionSummary | undefined): sess is DbSessionSummary {
  return Boolean(sess && sess.state !== 'closed' && sess.state !== 'disconnected');
}

function dbSessionMatchesDatabase(sess: DbSessionSummary, database: string | undefined): boolean {
  const targetDb = database?.trim();
  if (!targetDb) return true;
  if (sess.databaseName === targetDb) return true;
  if (sess.engine === 'sqlite' && targetDb === 'main' && !sess.databaseName) return true;
  return false;
}

function findLiveSessionForDatabase(
  sessions: Record<string, DbSessionSummary>,
  connSessionMap: Record<string, string>,
  connectionId: string,
  database?: string,
): DbSessionSummary | undefined {
  const primarySid = connSessionMap[connectionId];
  const primary = primarySid ? sessions[primarySid] : undefined;
  if (isLiveDbSession(primary) && dbSessionMatchesDatabase(primary, database)) {
    return primary;
  }
  const targetDb = database?.trim();
  if (!targetDb) {
    return undefined;
  }
  return Object.values(sessions).find(
    (s) => s.connectionId === connectionId && isLiveDbSession(s) && dbSessionMatchesDatabase(s, targetDb),
  );
}

export function DatabaseWorkspace({
  api,
  hosts,
  visible,
  dbJobs,
  request,
  lockStatus: externalLockStatus,
  lockRevision,
  onLockStatusChange,
  onTriggerLock,
  onOpenHostTerminal,
  onOpenHostFiles,
  onFocusHostOverview,
  onEditHost,
  onConnectionsChange,
  onSummaryChange,
  onDbJobSelect,
}: DatabaseWorkspaceProps) {
  const store = useDbStore();
  const [newConnMenuOpen, setNewConnMenuOpen] = useState(false);
  const [moreToolsOpen, setMoreToolsOpen] = useState(false);
  const [connModalState, setConnModalState] = useState<{
    existing?: DbConnection;
    draft?: Partial<DbConnectionDraft>;
    warnings?: string[];
  }>();
  const [discoverHost, setDiscoverHost] = useState<Host>();
  const [groupModal, setGroupModal] = useState<{ existing?: DbGroup }>();
  const [createDbTarget, setCreateDbTarget] = useState<DbConnection>();
  const [moveFolderTarget, setMoveFolderTarget] = useState<DbConnection>();
  const [deleteGroupTarget, setDeleteGroupTarget] = useState<DbGroup>();
  const [deleteGroupBusy, setDeleteGroupBusy] = useState(false);
  const [sqlJobModal, setSqlJobModal] = useState<{
    mode: 'dump_sql' | 'run_sql_file';
    connectionId?: string;
    database?: string;
    initialToken?: string;
    initialPickedName?: string;
  }>();
  const [objectModal, setObjectModal] = useState<ObjectModalAction>();
  const [importModal, setImportModal] = useState<{
    connectionId?: string;
    database?: string;
    schema?: string;
    table?: string;
    initialProfile?: DbProfile;
  }>();
  const [exportModal, setExportModal] = useState<{
    connectionId?: string;
    database?: string;
    schema?: string;
    table?: string;
    initialProfile?: DbProfile;
  }>();
  const [backupModal, setBackupModal] = useState<{
    connectionId?: string;
    database?: string;
    initialTab?: 'backup' | 'restore';
    initialRestoreMode?: 'execute' | 'extract_sql';
    initialBackupId?: string;
    initialProfile?: DbProfile;
  }>();
  const [depsModal, setDepsModal] = useState<{
    connection: DbConnection;
    sessionId?: string;
    database?: string;
    schema?: string;
    objectKind: DbObjectKind;
    objectName: string;
  }>();
  const [remoteSqliteModal, setRemoteSqliteModal] = useState<{
    connection: DbConnection;
    action?: 'pull' | 'push';
  }>();
  const [batchModal, setBatchModal] = useState<BatchOverviewActionState>();
  const [routineRunnerModal, setRoutineRunnerModal] = useState<{
    connection: DbConnection;
    database?: string;
    schema?: string;
    kind: 'function' | 'procedure';
    name: string;
  }>();
  const [oracleObjectModal, setOracleObjectModal] = useState<OracleObjectModalState>();
  const [docGenModal, setDocGenModal] = useState<{
    connectionId?: string;
    database?: string;
    schema?: string;
    tables?: string[];
  }>();
  const [mongoCreateCollReq, setMongoCreateCollReq] = useState<{
    connectionId: string;
    database: string;
    nonce: number;
  }>();
  const [deleteConnTarget, setDeleteConnTarget] = useState<DbConnection>();
  const [deleteConnBusy, setDeleteConnBusy] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [shortcutBindings, setShortcutBindings] = useState<DbShortcutBindings>(() => loadShortcuts());
  const [internalLockStatus, setInternalLockStatus] = useState<SecurityLockStatus>({
    configured: false,
    locked: false,
    idleTimeoutMin: 0,
    failedAttempts: 0,
  });
  const isExternallyLockManaged = externalLockStatus !== undefined;
  const lockStatus = externalLockStatus ?? internalLockStatus;
  const updateLockStatus = useCallback((next: SecurityLockStatus) => {
    setInternalLockStatus(next);
    onLockStatusChange?.(next);
  }, [onLockStatusChange]);
  const [lockSettingsOpen, setLockSettingsOpen] = useState(false);
  const [detachedWindowInfo, setDetachedWindowInfo] = useState<WindowDetachedInitEventData>();
  const [historySearch, setHistorySearch] = useState('');
  const [tabContextMenu, setTabContextMenu] = useState<{ x: number; y: number; tabId: string }>();
  const [globalError, setGlobalError] = useState('');

  const lastRequestNonce = useRef(0);
  const lastLockRevision = useRef(lockRevision ?? 0);
  const queryCounter = useRef(1);
  const consoleCounter = useRef(1);
  const designerCounter = useRef(1);
  const phase3TabCounter = useRef(1);
  const detachedTabCounter = useRef(1);
  const phase4Nonce = useRef(1);
  const jumpNonce = useRef(1);
  const hydratedSessionRef = useRef(false);
  const isDetachedWindowRef = useRef(request?.kind === 'open_detached');
  const lastActivityAtRef = useRef<number>(Date.now());
  const lockInFlightRef = useRef(false);
  const sidebarDragRef = useRef<{ startX: number; startW: number } | null>(null);
  const rightInspectorDragRef = useRef<{ startX: number; startW: number } | null>(null);
  const dockDragRef = useRef<{ startY: number; startH: number } | null>(null);

  const loadWorkspaceBootstrap = useCallback(async () => {
    try {
      const [
        groups, connections, sessions, favorites, savedQueries, snippets, history, jobs, profilesRes,
        modelsRes, biDashRes, autoBatchRes,
      ] = await Promise.all([
        api.call('db.group.list', {}).catch(() => []),
        api.call('db.connection.list', {}).catch(() => []),
        api.call('db.session.list', {}).catch(() => []),
        api.call('db.favorites.list', {}).catch(() => []),
        api.call('db.query.saved.list', {}).catch(() => []),
        api.call('db.query.snippet.list', {}).catch(() => []),
        api.call('db.query.history.list', { limit: 100 }).catch(() => []),
        api.call('db.job.list', { limit: 100 }).catch(() => []),
        api.call('db.profile.list', {}).catch(() => ({ profiles: [] as DbProfile[] })),
        api.call('db.model.list', {}).catch(() => ({ models: [] as DbModelSummary[] })),
        api.call('db.bi.dashboard.list', {}).catch(() => ({ dashboards: [] as DbBiDashboard[] })),
        api.call('db.automation.batch.list', {}).catch(() => ({ batches: [] as DbAutomationBatch[] })),
      ]);
      const st = useDbStore.getState();
      const loadedConnections = connections ?? [];
      st.setGroups(groups ?? []);
      st.setConnections(loadedConnections);
      st.setSessions(sessions ?? []);
      st.setFavorites(favorites ?? []);
      st.setSavedQueries(savedQueries ?? []);
      st.setSnippets(snippets ?? []);
      st.setHistory(history ?? []);
      st.setJobs(jobs ?? []);
      st.setProfiles(profilesRes?.profiles ?? []);
      st.setModels(modelsRes?.models ?? []);
      st.setBiDashboards(biDashRes?.dashboards ?? []);
      st.setAutomationBatches(autoBatchRes?.batches ?? []);
      if (!hydratedSessionRef.current) {
        hydratedSessionRef.current = true;
        if (!isDetachedWindowRef.current) {
          const validIds = new Set(loadedConnections.map((c) => c.id));
          const persisted = loadWorkspaceSession(validIds);
          if (persisted) {
            useDbStore.getState().hydrateWorkspaceSession(persisted);
          }
        }
      }
      onConnectionsChange?.(loadedConnections);
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }, [api, onConnectionsChange]);

  const refreshProfiles = useCallback(() => {
    void api.call('db.profile.list', {})
      .then((res) => useDbStore.getState().setProfiles(res?.profiles ?? []))
      .catch(() => {});
  }, [api]);

  useEffect(() => {
    void loadWorkspaceBootstrap();
  }, [loadWorkspaceBootstrap]);

  // Reload workspace data when App.tsx finishes unlocking the master password lock
  useEffect(() => {
    if (lockRevision === undefined || lockRevision === lastLockRevision.current) return;
    lastLockRevision.current = lockRevision;
    if (!lockStatus.locked) {
      lastActivityAtRef.current = Date.now();
      void loadWorkspaceBootstrap();
    }
  }, [loadWorkspaceBootstrap, lockRevision, lockStatus.locked]);

  // Query initial application master password lock status on mount (standalone mode only; App.tsx probes when mounted in shell)
  useEffect(() => {
    if (isExternallyLockManaged) return;
    let live = true;
    void api.call('security.lock.status', {})
      .then((res) => {
        if (!live || !res || typeof res !== 'object') return;
        setInternalLockStatus({
          configured: Boolean(res.configured),
          locked: Boolean(res.locked),
          idleTimeoutMin: typeof res.idleTimeoutMin === 'number' && Number.isFinite(res.idleTimeoutMin) ? res.idleTimeoutMin : 0,
          failedAttempts: typeof res.failedAttempts === 'number' && Number.isFinite(res.failedAttempts) ? res.failedAttempts : 0,
          ...(typeof res.lockoutUntil === 'string' && res.lockoutUntil ? { lockoutUntil: res.lockoutUntil } : {}),
        });
      })
      .catch(() => { /* Ignore when security.lock.* is unavailable in partial mocks */ });
    return () => { live = false; };
  }, [api, isExternallyLockManaged]);

  const handleTriggerLock = useCallback(async () => {
    if (!lockStatus.configured) {
      setLockSettingsOpen(true);
      return;
    }
    if (lockStatus.locked || lockInFlightRef.current) return;
    setLockSettingsOpen(false);
    setPaletteOpen(false);
    setShortcutsOpen(false);
    if (onTriggerLock) {
      await onTriggerLock();
      return;
    }
    lockInFlightRef.current = true;
    try {
      const res = await api.call('security.lock.lock', {});
      if (res?.locked) {
        updateLockStatus({ ...lockStatus, locked: true });
        const cleared = typeof res.clearedSessionSecrets === 'number' ? res.clearedSessionSecrets : 0;
        useDbStore.getState().pushMessage(
          'info',
          '安全锁屏',
          `工作台已锁定${cleared > 0 ? `，已擦除 ${cleared} 项内存临时会话凭据` : ''}。`,
        );
      }
    } catch (cause) {
      setGlobalError(faultText(cause));
    } finally {
      lockInFlightRef.current = false;
    }
  }, [api, lockStatus, onTriggerLock, updateLockStatus]);

  // Idle auto-lock tracker in standalone mode (when mounted inside App.tsx, App.tsx tracks idle globally across all tabs)
  useEffect(() => {
    if (isExternallyLockManaged || !lockStatus.configured || lockStatus.locked || lockStatus.idleTimeoutMin <= 0) return;
    const timeoutMs = lockStatus.idleTimeoutMin * 60_000;
    lastActivityAtRef.current = Date.now();
    const touchActivity = () => {
      lastActivityAtRef.current = Date.now();
    };
    window.addEventListener('pointerdown', touchActivity, { passive: true });
    window.addEventListener('keydown', touchActivity, { passive: true });
    const timer = window.setInterval(() => {
      if (Date.now() - lastActivityAtRef.current >= timeoutMs) {
        void handleTriggerLock();
      }
    }, 1000);
    return () => {
      window.removeEventListener('pointerdown', touchActivity);
      window.removeEventListener('keydown', touchActivity);
      window.clearInterval(timer);
    };
  }, [handleTriggerLock, isExternallyLockManaged, lockStatus.configured, lockStatus.idleTimeoutMin, lockStatus.locked]);

  // Persist non-sensitive workspace session state to localStorage (debounced; skipped in detached windows)
  useEffect(() => {
    let timer: number | undefined;
    const unsub = useDbStore.subscribe((state, prev) => {
      if (!hydratedSessionRef.current || isDetachedWindowRef.current) return;
      const changed =
        state.tabs !== prev.tabs ||
        state.activeTabId !== prev.activeTabId ||
        state.secondaryTabId !== prev.secondaryTabId ||
        state.splitMode !== prev.splitMode ||
        state.sidebarOpen !== prev.sidebarOpen ||
        state.sidebarWidth !== prev.sidebarWidth ||
        state.bottomDockOpen !== prev.bottomDockOpen ||
        state.bottomDockHeight !== prev.bottomDockHeight ||
        state.expandedNodes !== prev.expandedNodes ||
        state.overviewViewMode !== prev.overviewViewMode ||
        state.rightInspectorOpen !== prev.rightInspectorOpen ||
        state.rightInspectorWidth !== prev.rightInspectorWidth;
      if (!changed) return;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!isDetachedWindowRef.current) {
          saveWorkspaceSession(useDbStore.getState());
        }
      }, 200);
    });
    return () => {
      unsub();
      if (timer !== undefined) {
        window.clearTimeout(timer);
        if (hydratedSessionRef.current && !isDetachedWindowRef.current) {
          saveWorkspaceSession(useDbStore.getState());
        }
      }
    };
  }, []);

  // Sync external dbJobs feed from App.tsx
  useEffect(() => {
    if (!dbJobs) return;
    const st = useDbStore.getState();
    for (const job of dbJobs) st.upsertJob(job);
  }, [dbJobs]);

  // Subscribe to session state, db job & automation run events
  useEffect(() => {
    const off = api.subscribe((event) => {
      const st = useDbStore.getState();
      if (event.topic === 'db.session.state' && event.data && typeof event.data === 'object') {
        st.applySessionStateEvent(event.data as DbSessionStateEventData);
      } else if (event.topic === 'db.job.state' && event.data && typeof event.data === 'object') {
        st.upsertJob(event.data as DbJobSummary);
      } else if (event.topic === 'db.job.progress' && event.data && typeof event.data === 'object') {
        const prog = event.data as { id?: string; state?: DbJobSummary['state']; stage?: string; percent?: number; message?: string; updatedAt?: string };
        if (!prog.id) return;
        const existing = st.jobs.find((j) => j.id === prog.id);
        if (existing) {
          st.upsertJob({
            ...existing,
            state: prog.state ?? existing.state,
            stage: prog.stage ?? existing.stage,
            percent: prog.percent ?? existing.percent,
            message: prog.message ?? existing.message,
            updatedAt: prog.updatedAt ?? new Date().toISOString(),
            seq: typeof event.seq === 'number' ? Math.max(existing.seq, event.seq) : existing.seq,
          });
        }
      } else if (event.topic === 'db.automation.run' && event.data && typeof event.data === 'object') {
        const ev = event.data as DbAutomationRunEventData;
        if (ev.runId) {
          const stateLabel = DB_AUTOMATION_RUN_STATE_LABELS[ev.state]?.label ?? ev.state;
          const level = ev.state === 'succeeded' ? 'success' : ev.state === 'failed' ? 'error' : ev.state === 'interrupted' ? 'warn' : 'info';
          st.pushMessage(level, '自动化调度', `批处理运行 ${ev.runId}：${stateLabel}${ev.message ? ` · ${ev.message}` : ''}`);
          if (ev.desktopNotifyTitle && ev.desktopNotifyTitle.trim().length > 0) {
            const key = `${ev.runId}:${ev.state}:${ev.desktopNotifyTitle}`;
            if (claimAutomationDesktopNotify(key)) {
              void api.call('notify.show', {
                title: ev.desktopNotifyTitle.trim().slice(0, 200),
                body: (ev.desktopNotifyBody || ev.message || `批处理状态：${stateLabel}`).slice(0, 1000),
              }).catch(() => { /* Desktop notification is best-effort */ });
            }
          }
        }
      }
    });
    return off;
  }, [api]);

  // Report summary to App.tsx topbar / statusbar
  const summary = useMemo<DbWorkspaceSummary>(() => {
    const sessionList = Object.values(store.sessions);
    const connectedIds = new Set(sessionList.filter((s) => s.state !== 'closed' && s.state !== 'disconnected').map((s) => s.connectionId));
    const uncommitted = sessionList.filter((s) => s.inTransaction).length;
    const activeJobs = store.jobs.filter(isActive).length;
    return {
      connections: store.connections.length,
      connected: connectedIds.size,
      uncommitted,
      activeJobs,
    };
  }, [store.connections.length, store.jobs, store.sessions]);

  useEffect(() => {
    onSummaryChange?.(summary);
  }, [onSummaryChange, summary]);

  // Dismiss menus on click/escape
  useEffect(() => {
    if (!newConnMenuOpen && !moreToolsOpen && !tabContextMenu) return;
    const close = () => {
      setNewConnMenuOpen(false);
      setMoreToolsOpen(false);
      setTabContextMenu(undefined);
    };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [moreToolsOpen, newConnMenuOpen, tabContextMenu]);

  const loadChildren = useCallback(async (conn: DbConnection, database?: string, schema?: string, kind: DbObjectKind = 'table') => {
    const st = useDbStore.getState();
    const key = makeNodeKey(conn.id, database, schema, kind);
    st.setTreeLoading(key, true);
    try {
      const res = await api.call('db.meta.listObjects', {
        connectionId: conn.id,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        kind,
        limit: 500,
      });
      useDbStore.getState().setTreeObjects(key, res.items ?? []);
    } catch (cause) {
      const msg = faultText(cause);
      useDbStore.getState().pushMessage('error', conn.name, msg);
    } finally {
      useDbStore.getState().setTreeLoading(key, false);
    }
  }, [api]);

  const loadBackups = useCallback(async (conn: DbConnection, database?: string) => {
    const key = makeNodeKey(conn.id, database, undefined, 'backups');
    try {
      const res = await api.call('db.backup.list', {
        connectionId: conn.id,
        ...(database ? { database } : {}),
      });
      useDbStore.getState().setBackupsForConn(key, res?.backups ?? []);
    } catch (cause) {
      useDbStore.getState().pushMessage('error', conn.name, faultText(cause));
    }
  }, [api]);

  const handleDeleteBackup = useCallback(async (conn: DbConnection, backupId: string, database?: string) => {
    const key = makeNodeKey(conn.id, database, undefined, 'backups');
    const st = useDbStore.getState();
    const record = (st.backupsByConn[key] ?? []).find((b) => b.id === backupId)
      ?? Object.values(st.backupsByConn).flat().find((b) => b.id === backupId);
    const isRemote = Boolean(record?.storagePath.trim().startsWith('remote://'));
    try {
      if (isRemote) {
        await api.call('db.backup.delete', { id: backupId, deleteFile: false });
        useDbStore.getState().pushMessage('info', conn.name, `已移除远端备份记录 ${backupId}（未删除远端主机上的备份文件）`);
      } else {
        try {
          await api.call('db.backup.delete', { id: backupId, deleteFile: true });
          useDbStore.getState().pushMessage('info', conn.name, `已删除备份 ${backupId}`);
        } catch (cause) {
          if (extractFaultCode(cause) !== 'BAD_PARAMS') throw cause;
          await api.call('db.backup.delete', { id: backupId, deleteFile: false });
          useDbStore.getState().pushMessage('info', conn.name, `已删除备份记录 ${backupId}（自定义目录中的本地文件因安全隔离未被自动删除）`);
        }
      }
      await loadBackups(conn, database);
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }, [api, loadBackups]);

  const handleMaintainObject = useCallback(async (
    conn: DbConnection,
    objectKind: DbObjectKind,
    objectName: string,
    action: DbMaintainAction,
    database?: string,
    schema?: string,
  ) => {
    try {
      const sid = useDbStore.getState().connSessionMap[conn.id];
      const res = await api.call('db.meta.maintainObject', {
        connectionId: conn.id,
        ...(sid ? { sessionId: sid } : {}),
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        objectKind,
        objectName,
        action,
      });
      const label = DB_MAINTAIN_ACTION_LABELS[action];
      useDbStore.getState().pushMessage(
        res.ok ? 'success' : 'warn',
        conn.name,
        `${label} ${objectName}：${res.summary}（${res.elapsedMs} ms）`,
      );
      useDbStore.getState().setBottomTab('messages');
    } catch (cause) {
      const msg = faultText(cause);
      setGlobalError(msg);
      useDbStore.getState().pushMessage('error', conn.name, msg);
    }
  }, [api]);

  const ensureSession = useCallback(async (connectionId: string, database?: string, purpose: 'workspace' | 'query' | 'data' | 'console' = 'workspace'): Promise<DbSessionSummary> => {
    const st = useDbStore.getState();
    const existingSid = st.connSessionMap[connectionId];
    const existingPrimary = existingSid ? st.sessions[existingSid] : undefined;
    const hasLivePrimary = isLiveDbSession(existingPrimary);
    const targetDb = database?.trim() || undefined;

    if (targetDb) {
      const matched = findLiveSessionForDatabase(st.sessions, st.connSessionMap, connectionId, targetDb);
      if (matched) {
        return matched;
      }
      const opened = await api.call('db.session.open', {
        connectionId,
        databaseName: targetDb,
        purpose,
      });
      useDbStore.getState().upsertSession(opened, !hasLivePrimary || purpose === 'workspace');
      return opened;
    }

    if (hasLivePrimary) {
      return existingPrimary;
    }
    const opened = await api.call('db.session.open', {
      connectionId,
      purpose,
    });
    useDbStore.getState().upsertSession(opened, true);
    return opened;
  }, [api]);

  const loadEsIndices = useCallback(async (conn: DbConnection) => {
    const st = useDbStore.getState();
    const key = makeNodeKey(conn.id, undefined, undefined, 'index');
    st.setTreeLoading(key, true);
    try {
      const pattern = conn.options?.elasticsearch?.indexPattern?.trim();
      const res = await api.call('db.es.listIndices', {
        connectionId: conn.id,
        ...(pattern ? { pattern } : {}),
      });
      const items: DbObjectSummary[] = (res.indices ?? []).map((idx) => ({
        kind: 'index',
        name: idx.name,
        rowCountEstimate: idx.docsCount,
        dataBytes: idx.storeSizeBytes,
        comment: `${idx.health} · ${idx.status}`,
      }));
      useDbStore.getState().setTreeObjects(key, items);
    } catch (cause) {
      useDbStore.getState().pushMessage('error', conn.name, faultText(cause));
    } finally {
      useDbStore.getState().setTreeLoading(key, false);
    }
  }, [api]);

  const openEsTab = useCallback((
    conn: DbConnection,
    initialIndex?: string,
    initialSubTab: DbEsSubTab = 'health',
  ) => {
    const st = useDbStore.getState();
    const tabId = `es:${conn.id}`;
    const existing = st.tabs.some((t) => t.id === tabId);
    const focusNonce = phase4Nonce.current++;
    st.openTab({
      id: tabId,
      kind: 'elasticsearch',
      title: `ES · ${conn.name}`,
      connectionId: conn.id,
      initialSubTab,
      ...(initialIndex ? { initialIndex } : {}),
      focusNonce,
    });
    if (existing) {
      st.updateTab(tabId, {
        initialSubTab,
        ...(initialIndex ? { initialIndex } : {}),
        focusNonce,
      });
    }
  }, []);

  const openWorkspaceSyncTab = useCallback((
    section: DbWorkspaceSyncSection = 'rdws',
    action?: 'export_rdws' | 'import_rdws' | 'import_ncx' | 'export_ncx' | 'sync',
  ) => {
    const st = useDbStore.getState();
    const tabId = 'workspace_sync:main';
    const existing = st.tabs.some((t) => t.id === tabId);
    const actionNonce = phase4Nonce.current++;
    st.openTab({
      id: tabId,
      kind: 'workspace_sync',
      title: '工作区协同与同步',
      connectionId: '',
      initialSection: section,
      ...(action ? { initialAction: action } : {}),
      actionNonce,
    });
    if (existing) {
      st.updateTab(tabId, {
        initialSection: section,
        ...(action ? { initialAction: action } : {}),
        actionNonce,
      });
    }
  }, []);

  const connectConnection = useCallback(async (conn: DbConnection) => {
    const st = useDbStore.getState();
    if (conn.engine === 'elasticsearch') {
      st.toggleNodeExpanded(makeNodeKey(conn.id), true);
      openEsTab(conn, undefined, 'health');
      await loadEsIndices(conn);
      return;
    }
    if (conn.engine === 'dm') {
      st.toggleNodeExpanded(makeNodeKey(conn.id), true);
      st.pushMessage('warn', conn.name, '达梦 DM8 当前提供「建模与 DDL 支持」，暂不支持实时直连查询；可在 ER 建模与 SQL 格式化中直接使用。');
      return;
    }
    try {
      const sess = await ensureSession(conn.id, conn.databaseName, 'workspace');
      st.toggleNodeExpanded(makeNodeKey(conn.id), true);
      st.pushMessage('success', conn.name, `已建立数据库连接（${sess.serverVersion || getEngineMeta(conn.engine).label}）`);
      if (conn.engine === 'redis') {
        const tabId = `redis:${conn.id}:${conn.options?.redis?.db ?? 0}`;
        st.openTab({
          id: tabId,
          kind: 'redis',
          title: `${conn.name} · DB${conn.options?.redis?.db ?? 0}`,
          connectionId: conn.id,
          sessionId: sess.sessionId,
          redisDb: conn.options?.redis?.db ?? 0,
        });
      } else if (conn.engine === 'sqlite') {
        await loadChildren(conn, conn.databaseName || 'main', undefined, 'table');
      } else {
        await loadChildren(conn, undefined, undefined, 'database');
      }
    } catch (cause) {
      const msg = faultText(cause);
      setGlobalError(msg);
      st.pushMessage('error', conn.name, msg);
    }
  }, [ensureSession, loadChildren, loadEsIndices, openEsTab]);

  const disconnectConnection = useCallback(async (conn: DbConnection) => {
    const st = useDbStore.getState();
    const sessionsToClose = Object.values(st.sessions).filter((s) => s.connectionId === conn.id);
    for (const sess of sessionsToClose) {
      try {
        await api.call('db.session.close', { sessionId: sess.sessionId, forceRollback: true });
        useDbStore.getState().removeSession(sess.sessionId);
      } catch (cause) {
        st.pushMessage('error', conn.name, faultText(cause));
      }
    }
    st.toggleNodeExpanded(makeNodeKey(conn.id), false);
    st.pushMessage('info', conn.name, '已关闭数据库连接');
  }, [api]);

  const openNewQueryTab = useCallback((
    conn?: DbConnection,
    database?: string,
    schema?: string,
    initialSql = '',
    savedQuery?: DbSavedQuery,
    snippetsOpen = false,
    initialMode: 'sql' | 'builder' = 'sql',
  ) => {
    const st = useDbStore.getState();
    const targetConn = conn ?? st.connections.find((c) => c.id === st.selectedNode?.connectionId && getEngineMeta(c.engine).isRelational) ?? st.connections.find((c) => getEngineMeta(c.engine).isRelational);
    if (!targetConn) {
      setConnModalState({ draft: { engine: 'mysql' } });
      return;
    }
    const seq = queryCounter.current++;
    const tabId = savedQuery ? `saved-query:${savedQuery.id}` : `query:${targetConn.id}:${seq}`;
    const tab: DbQueryTab = {
      id: tabId,
      kind: 'query',
      title: savedQuery ? savedQuery.title : initialMode === 'builder' ? `查询构建 ${seq} · ${targetConn.name}` : `查询 ${seq} · ${targetConn.name}`,
      connectionId: targetConn.id,
      database: database ?? targetConn.databaseName,
      schema,
      sessionId: st.connSessionMap[targetConn.id],
      sql: initialSql,
      savedQueryId: savedQuery?.id,
      snippetsOpen,
      initialMode,
    };
    st.openTab(tab);
  }, []);

  const openTableTab = useCallback((
    conn: DbConnection,
    database: string | undefined,
    schema: string | undefined,
    name: string,
    objectKind: 'table' | 'view' | 'materialized_view' = 'table',
    initialFilters?: DbDataFilter[],
  ) => {
    const st = useDbStore.getState();
    const tabId = `table:${conn.id}:${database ?? ''}:${schema ?? ''}:${name}`;
    const existing = st.tabs.some((t) => t.id === tabId);
    const filterNonce = initialFilters !== undefined ? jumpNonce.current++ : undefined;
    const targetDb = database?.trim() || undefined;
    const primarySid = st.connSessionMap[conn.id];
    const primarySess = primarySid ? st.sessions[primarySid] : undefined;
    const matchedSession = targetDb
      ? (conn.engine === 'sqlite' && targetDb === 'main' && isLiveDbSession(primarySess)
        ? primarySess
        : findLiveSessionForDatabase(st.sessions, st.connSessionMap, conn.id, targetDb))
      : (isLiveDbSession(primarySess) ? primarySess : undefined);
    st.openTab({
      id: tabId,
      kind: 'table',
      title: name,
      connectionId: conn.id,
      database,
      schema,
      table: name,
      objectKind,
      sessionId: matchedSession?.sessionId,
      ...(initialFilters !== undefined ? { initialFilters, filterNonce } : {}),
    });
    if (existing && initialFilters !== undefined) {
      st.updateTab(tabId, { initialFilters, filterNonce });
    }
  }, []);

  const openConsoleTab = useCallback((
    conn?: DbConnection,
    database?: string,
    schema?: string,
  ) => {
    const st = useDbStore.getState();
    const eligible = (c: DbConnection) => (getEngineMeta(c.engine).isRelational && c.engine !== 'dm') || c.engine === 'mongodb';
    const targetConn = conn
      ?? st.connections.find((c) => c.id === st.selectedNode?.connectionId && eligible(c))
      ?? st.connections.find(eligible);
    if (!targetConn) {
      setConnModalState({ draft: { engine: 'mysql' } });
      return;
    }
    const seq = consoleCounter.current++;
    const dbName = database ?? targetConn.databaseName;
    const tabId = `console:${targetConn.id}:${dbName ?? ''}:${seq}`;
    st.openTab({
      id: tabId,
      kind: 'console',
      title: `Console · ${dbName || targetConn.name}`,
      connectionId: targetConn.id,
      database: dbName,
      schema,
      sessionId: st.connSessionMap[targetConn.id],
    });
  }, []);

  const handleNavigateToFkTarget = useCallback((
    conn: DbConnection,
    currentDatabase: string | undefined,
    currentSchema: string | undefined,
    target: { table: string; column: string; value: DbCellValue; schema?: string },
  ) => {
    const filter: DbDataFilter = target.value === null || target.value === undefined
      ? { column: target.column, operator: 'is_null' }
      : { column: target.column, operator: 'eq', value: target.value };
    openTableTab(conn, currentDatabase, target.schema ?? currentSchema, target.table, 'table', [filter]);
  }, [openTableTab]);

  const openDesignerTab = useCallback((
    conn: DbConnection,
    objectKind: DbDesignerObjectKind,
    objectName?: string,
    database?: string,
    schema?: string,
    isNew = false,
  ) => {
    const st = useDbStore.getState();
    const tabId = isNew
      ? `designer:new:${conn.id}:${objectKind}:${designerCounter.current++}`
      : `designer:${conn.id}:${database ?? ''}:${schema ?? ''}:${objectKind}:${objectName ?? ''}`;
    st.openTab({
      id: tabId,
      kind: 'designer',
      title: isNew ? `新建${DB_OBJECT_KIND_LABELS[objectKind]}` : `设计 ${objectName}`,
      connectionId: conn.id,
      database: database ?? conn.databaseName,
      schema,
      objectKind,
      objectName,
      isNew,
      sessionId: st.connSessionMap[conn.id],
    });
  }, []);

  const openMongoTab = useCallback((
    conn: DbConnection,
    database: string,
    collection?: string,
    initialSubTab: 'documents' | 'aggregate' | 'indexes' | 'gridfs' = 'documents',
  ) => {
    const st = useDbStore.getState();
    const tabId = `mongo:${conn.id}:${database}:${collection ?? initialSubTab}`;
    st.openTab({
      id: tabId,
      kind: 'mongo',
      title: collection ? `${collection} (${database})` : `${database} · ${initialSubTab === 'gridfs' ? 'GridFS' : 'Mongo'}`,
      connectionId: conn.id,
      database,
      collection,
      initialSubTab,
      sessionId: st.connSessionMap[conn.id],
    });
  }, []);

  const openOverviewTab = useCallback((
    conn: DbConnection,
    database: string | undefined,
    schema: string | undefined,
    objectKind: DbObjectKind,
  ) => {
    const st = useDbStore.getState();
    const tabId = `overview:${conn.id}:${database ?? ''}:${schema ?? ''}:${objectKind}`;
    st.openTab({
      id: tabId,
      kind: 'overview',
      title: `${database || conn.name} · ${DB_OBJECT_KIND_LABELS[objectKind]}`,
      connectionId: conn.id,
      database,
      schema,
      objectKind,
    });
  }, []);

  const openRedisTab = useCallback((
    conn: DbConnection,
    redisDb: number,
    initialKey?: string,
    initialSubMode: 'browse' | 'cli' | 'info' | 'pubsub' = 'browse',
  ) => {
    const st = useDbStore.getState();
    const tabId = initialSubMode === 'pubsub' ? `redis:${conn.id}:pubsub` : `redis:${conn.id}:${redisDb}`;
    const existing = st.tabs.some((t) => t.id === tabId);
    const keyNonce = initialKey !== undefined ? jumpNonce.current++ : undefined;
    st.openTab({
      id: tabId,
      kind: 'redis',
      title: initialSubMode === 'pubsub' ? `${conn.name} · Pub/Sub` : `${conn.name} · DB${redisDb}`,
      connectionId: conn.id,
      sessionId: st.connSessionMap[conn.id],
      redisDb,
      initialKey,
      ...(keyNonce !== undefined ? { keyNonce } : {}),
      initialSubMode,
    });
    if (existing && initialKey !== undefined) {
      st.updateTab(tabId, { initialKey, keyNonce, initialSubMode });
    }
  }, []);

  const openSyncTransferTab = useCallback((
    mode: DbSyncTransferMode,
    conn?: DbConnection,
    database?: string,
    schema?: string,
    defaultTables?: string[],
    initialProfile?: DbProfile,
    extra?: {
      targetConnectionId?: string;
      targetDatabase?: string;
      targetSchema?: string;
      initialSchemaPlan?: DbSchemaDiffPlanResult;
      customTitle?: string;
    },
  ) => {
    const st = useDbStore.getState();
    const sourceConn = conn
      ?? st.connections.find((c) => c.id === initialProfile?.sourceConnId)
      ?? st.connections.find((c) => c.id === st.selectedNode?.connectionId && getEngineMeta(c.engine).isRelational)
      ?? st.connections.find((c) => getEngineMeta(c.engine).isRelational);
    const labelMap: Record<DbSyncTransferMode, string> = {
      transfer: '数据传输',
      schema_sync: '结构同步',
      data_sync: '数据同步',
    };
    const seq = phase3TabCounter.current++;
    const tabId = initialProfile ? `${mode}:profile:${initialProfile.id}:${seq}` : `${mode}:${seq}`;
    st.openTab({
      id: tabId,
      kind: mode,
      title: extra?.customTitle
        ?? (initialProfile ? `${labelMap[mode]} · ${initialProfile.name}` : `${labelMap[mode]}${sourceConn ? ` · ${sourceConn.name}` : ''}`),
      connectionId: sourceConn?.id ?? '',
      database: database ?? sourceConn?.databaseName,
      schema,
      targetConnectionId: extra?.targetConnectionId ?? initialProfile?.targetConnId,
      targetDatabase: extra?.targetDatabase,
      targetSchema: extra?.targetSchema,
      defaultTables,
      initialProfile,
      initialSchemaPlan: extra?.initialSchemaPlan,
    });
  }, []);

  const openDataGenTab = useCallback((
    conn?: DbConnection,
    database?: string,
    schema?: string,
    defaultTables?: string[],
    initialProfile?: DbProfile,
  ) => {
    const st = useDbStore.getState();
    const targetConn = conn
      ?? st.connections.find((c) => c.id === initialProfile?.targetConnId)
      ?? st.connections.find((c) => c.id === st.selectedNode?.connectionId && getEngineMeta(c.engine).isRelational)
      ?? st.connections.find((c) => getEngineMeta(c.engine).isRelational);
    const seq = phase3TabCounter.current++;
    const tabId = initialProfile ? `data_gen:profile:${initialProfile.id}:${seq}` : `data_gen:${seq}`;
    st.openTab({
      id: tabId,
      kind: 'data_gen',
      title: initialProfile ? `数据生成 · ${initialProfile.name}` : `数据生成${targetConn ? ` · ${targetConn.name}` : ''}`,
      connectionId: targetConn?.id ?? '',
      database: database ?? targetConn?.databaseName,
      schema,
      defaultTables,
      initialProfile,
    });
  }, []);

  const openMonitorTab = useCallback((conn?: DbConnection) => {
    const st = useDbStore.getState();
    const targetConn = conn
      ?? st.connections.find((c) => c.id === st.selectedNode?.connectionId)
      ?? st.connections[0];
    const tabId = `monitor:${targetConn?.id ?? 'default'}`;
    st.openTab({
      id: tabId,
      kind: 'monitor',
      title: `监控 · ${targetConn?.name ?? '服务器'}`,
      connectionId: targetConn?.id ?? '',
    });
  }, []);

  const openUserAdminTab = useCallback((conn?: DbConnection) => {
    const st = useDbStore.getState();
    const targetConn = conn
      ?? st.connections.find((c) => c.id === st.selectedNode?.connectionId)
      ?? st.connections[0];
    const tabId = `user_admin:${targetConn?.id ?? 'default'}`;
    st.openTab({
      id: tabId,
      kind: 'user_admin',
      title: targetConn?.engine === 'redis' ? `ACL · ${targetConn.name}` : `权限 · ${targetConn?.name ?? '用户管理'}`,
      connectionId: targetConn?.id ?? '',
    });
  }, []);

  const openGlobalSearchTab = useCallback((connectionIds?: string[], initialQuery?: string) => {
    const st = useDbStore.getState();
    const tabId = connectionIds && connectionIds.length === 1
      ? `global_search:${connectionIds[0]}`
      : 'global_search:all';
    const existing = st.tabs.some((t) => t.id === tabId);
    const singleConn = connectionIds && connectionIds.length === 1
      ? st.connections.find((c) => c.id === connectionIds[0])
      : undefined;
    st.openTab({
      id: tabId,
      kind: 'global_search',
      title: singleConn ? `搜索 · ${singleConn.name}` : '全局搜索',
      connectionId: '',
      defaultConnectionIds: connectionIds,
      initialQuery,
    });
    if (existing && (connectionIds || initialQuery)) {
      st.updateTab(tabId, {
        ...(connectionIds ? { defaultConnectionIds: connectionIds } : {}),
        ...(initialQuery ? { initialQuery } : {}),
      });
    }
  }, []);

  const openModelerTab = useCallback((opts?: {
    modelId?: string;
    reverseTarget?: Omit<DbModelerReverseTarget, 'nonce'>;
  }) => {
    const st = useDbStore.getState();
    const tabId = 'modeler:main';
    const existing = st.tabs.some((t) => t.id === tabId);
    const modelName = opts?.modelId ? st.models.find((m) => m.id === opts.modelId)?.name : undefined;
    const reverseTarget: DbModelerReverseTarget | undefined = opts?.reverseTarget
      ? { ...opts.reverseTarget, nonce: phase4Nonce.current++ }
      : undefined;
    st.openTab({
      id: tabId,
      kind: 'modeler',
      title: modelName ? `ER 建模 · ${modelName}` : 'ER 数据建模',
      connectionId: opts?.reverseTarget?.connectionId ?? '',
      modelId: opts?.modelId,
      reverseTarget,
    });
    if (existing && (opts?.modelId || reverseTarget)) {
      st.updateTab(tabId, {
        ...(modelName ? { title: `ER 建模 · ${modelName}` } : {}),
        ...(opts?.modelId ? { modelId: opts.modelId } : {}),
        ...(reverseTarget ? { reverseTarget } : {}),
      });
    }
  }, []);

  const openBiDashboardTab = useCallback((opts?: {
    workspaceId?: string;
    dashboardId?: string;
    sqlSeed?: Omit<DbBiSeedFromSql, 'nonce'>;
  }) => {
    const st = useDbStore.getState();
    const tabId = 'bi_dashboard:main';
    const existing = st.tabs.some((t) => t.id === tabId);
    const dashName = opts?.dashboardId ? st.biDashboards.find((d) => d.id === opts.dashboardId)?.name : undefined;
    const sqlSeed: DbBiSeedFromSql | undefined = opts?.sqlSeed
      ? { ...opts.sqlSeed, nonce: phase4Nonce.current++ }
      : undefined;
    st.openTab({
      id: tabId,
      kind: 'bi_dashboard',
      title: dashName ? `BI · ${dashName}` : 'BI 图表与仪表板',
      connectionId: opts?.sqlSeed?.connectionId ?? '',
      workspaceId: opts?.workspaceId,
      dashboardId: opts?.dashboardId,
      sqlSeed,
    });
    if (existing && (opts?.workspaceId || opts?.dashboardId || sqlSeed)) {
      st.updateTab(tabId, {
        ...(dashName ? { title: `BI · ${dashName}` } : {}),
        ...(opts?.workspaceId ? { workspaceId: opts.workspaceId } : {}),
        ...(opts?.dashboardId ? { dashboardId: opts.dashboardId } : {}),
        ...(sqlSeed ? { sqlSeed } : {}),
      });
    }
  }, []);

  const openAutomationTab = useCallback((batchId?: string) => {
    const st = useDbStore.getState();
    const tabId = 'automation:main';
    const existing = st.tabs.some((t) => t.id === tabId);
    const batchName = batchId ? st.automationBatches.find((b) => b.id === batchId)?.name : undefined;
    st.openTab({
      id: tabId,
      kind: 'automation',
      title: batchName ? `自动化 · ${batchName}` : '自动化与定时调度',
      connectionId: '',
      batchId,
    });
    if (existing && batchId) {
      st.updateTab(tabId, {
        ...(batchName ? { title: `自动化 · ${batchName}` } : {}),
        batchId,
      });
    }
  }, []);

  const handleJumpToSearchHit = useCallback((hit: DbSearchHit, searchQuery: string) => {
    const st = useDbStore.getState();
    const conn = st.connections.find((c) => c.id === hit.connectionId);
    if (!conn) return;

    // Locate and highlight in object explorer tree
    st.setSidebarTab('connections');
    st.toggleNodeExpanded(makeNodeKey(conn.id), true);
    if (hit.database) st.toggleNodeExpanded(makeNodeKey(conn.id, hit.database), true);
    if (hit.database && hit.schema) st.toggleNodeExpanded(makeNodeKey(conn.id, hit.database, hit.schema), true);
    const treeKind: DbObjectKind = hit.hitKind === 'redis_key'
      ? 'redis_key'
      : hit.objectKind ?? (conn.engine === 'mongodb' ? 'collection' : 'table');
    if (hit.hitKind !== 'redis_key') {
      st.toggleNodeExpanded(makeNodeKey(conn.id, hit.database, hit.schema, treeKind), true);
      st.setSelectedNode({
        nodeType: 'object',
        connectionId: conn.id,
        database: hit.database,
        schema: hit.schema,
        kind: treeKind,
        name: hit.objectName,
      });
    }

    if (hit.hitKind === 'redis_key') {
      const redisDb = parseRedisDbFromLabel(hit.database, conn.options?.redis?.db ?? 0);
      openRedisTab(conn, redisDb, hit.objectName, 'browse');
      return;
    }

    if (hit.hitKind === 'data') {
      if (conn.engine === 'mongodb') {
        openMongoTab(conn, hit.database || conn.databaseName || 'admin', hit.objectName, 'documents');
        return;
      }
      const filters: DbDataFilter[] = [];
      if (hit.primaryKey && Object.keys(hit.primaryKey).length > 0) {
        for (const [col, val] of Object.entries(hit.primaryKey)) {
          if (val === null || val === undefined) {
            filters.push({ column: col, operator: 'is_null' });
          } else if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
            filters.push({ column: col, operator: 'eq', value: val });
          } else {
            filters.push({ column: col, operator: 'eq', value: String(val) });
          }
        }
      } else if (hit.columnName && searchQuery.trim()) {
        filters.push({ column: hit.columnName, operator: 'like', value: `%${searchQuery.trim()}%` });
      }
      openTableTab(conn, hit.database, hit.schema, hit.objectName, 'table', filters);
      return;
    }

    // object / column / source
    if (conn.engine === 'mongodb' && (hit.objectKind === 'collection' || !hit.objectKind)) {
      openMongoTab(conn, hit.database || conn.databaseName || 'admin', hit.objectName, 'documents');
      return;
    }
    if (hit.objectKind && isDesignableKind(hit.objectKind)) {
      openDesignerTab(conn, hit.objectKind, hit.objectName, hit.database, hit.schema, false);
      return;
    }
    if (hit.hitKind === 'column') {
      openDesignerTab(conn, 'table', hit.objectName, hit.database, hit.schema, false);
      return;
    }
    setObjectModal({
      kind: 'ddl',
      connectionId: conn.id,
      sessionId: st.connSessionMap[conn.id],
      database: hit.database,
      schema: hit.schema,
      objectKind: hit.objectKind ?? 'table',
      name: hit.objectName,
    });
  }, [openDesignerTab, openMongoTab, openRedisTab, openTableTab]);

  const handleRunProfile = useCallback((profile: DbProfile) => {
    const st = useDbStore.getState();
    if (profile.kind === 'import') {
      setImportModal({ connectionId: profile.targetConnId, initialProfile: profile });
    } else if (profile.kind === 'export') {
      setExportModal({ connectionId: profile.sourceConnId, initialProfile: profile });
    } else if (profile.kind === 'backup') {
      setBackupModal({ connectionId: profile.sourceConnId, initialTab: 'backup', initialProfile: profile });
    } else if (profile.kind === 'dump_sql') {
      setSqlJobModal({ mode: 'dump_sql', connectionId: profile.sourceConnId });
    } else if (profile.kind === 'transfer' || profile.kind === 'schema_sync' || profile.kind === 'data_sync') {
      const srcConn = st.connections.find((c) => c.id === profile.sourceConnId);
      openSyncTransferTab(profile.kind, srcConn, undefined, undefined, undefined, profile);
    } else if (profile.kind === 'data_gen') {
      const dstConn = st.connections.find((c) => c.id === profile.targetConnId);
      openDataGenTab(dstConn, undefined, undefined, undefined, profile);
    } else {
      st.pushMessage('info', '方案', `方案「${profile.name}」类型（${profile.kind}）暂不支持直接运行。`);
    }
  }, [openDataGenTab, openSyncTransferTab]);

  const handleDeleteProfile = useCallback(async (id: string) => {
    try {
      await api.call('db.profile.delete', { id });
      refreshProfiles();
      useDbStore.getState().pushMessage('info', '方案', '已删除保存的方案配置');
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }, [api, refreshProfiles]);

  const handleJumpDependency = useCallback((conn: DbConnection, database: string | undefined, schema: string | undefined, edge: DbDependencyEdge) => {
    const targetSchema = edge.schema ?? schema;
    if (edge.kind === 'table' || edge.kind === 'view' || edge.kind === 'materialized_view') {
      openTableTab(conn, database, targetSchema, edge.name, edge.kind);
    } else if (isDesignableKind(edge.kind)) {
      openDesignerTab(conn, edge.kind, edge.name, database, targetSchema, false);
    } else {
      setObjectModal({
        kind: 'ddl',
        connectionId: conn.id,
        sessionId: useDbStore.getState().connSessionMap[conn.id],
        database,
        schema: targetSchema,
        objectKind: edge.kind,
        name: edge.name,
      });
    }
  }, [openDesignerTab, openTableTab]);

  const handleMenuAction = useCallback((action: MenuActionId) => {
    const st = useDbStore.getState();
    const targetConn = st.connections.find((c) => c.id === st.selectedNode?.connectionId) ?? st.connections[0];
    if (action === 'new_connection') {
      setConnModalState({ draft: { engine: 'mysql' } });
      return;
    }
    if (action === 'new_query') {
      openNewQueryTab();
      return;
    }
    if (action === 'open_sql_file') {
      setSqlJobModal({ mode: 'run_sql_file', connectionId: targetConn?.id });
      return;
    }
    if (action === 'db_import_wizard') {
      setImportModal({ connectionId: targetConn?.id, database: st.selectedNode?.database });
      return;
    }
    if (action === 'db_export_wizard') {
      setExportModal({ connectionId: targetConn?.id, database: st.selectedNode?.database });
      return;
    }
    if (action === 'db_backup_restore') {
      setBackupModal({ connectionId: targetConn?.id, database: st.selectedNode?.database, initialTab: 'backup' });
      return;
    }
    if (action === 'db_transfer') {
      openSyncTransferTab('transfer', targetConn, st.selectedNode?.database, st.selectedNode?.schema);
      return;
    }
    if (action === 'db_schema_sync') {
      openSyncTransferTab('schema_sync', targetConn, st.selectedNode?.database, st.selectedNode?.schema);
      return;
    }
    if (action === 'db_data_sync') {
      openSyncTransferTab('data_sync', targetConn, st.selectedNode?.database, st.selectedNode?.schema);
      return;
    }
    if (action === 'db_data_gen') {
      openDataGenTab(targetConn, st.selectedNode?.database, st.selectedNode?.schema);
      return;
    }
    if (action === 'db_server_monitor') {
      openMonitorTab(targetConn);
      return;
    }
    if (action === 'db_user_admin') {
      openUserAdminTab(targetConn);
      return;
    }
    if (action === 'db_global_search') {
      openGlobalSearchTab();
      return;
    }
    if (action === 'db_er_model') {
      openModelerTab();
      return;
    }
    if (action === 'db_bi_charts') {
      openBiDashboardTab();
      return;
    }
    if (action === 'db_automation') {
      openAutomationTab();
      return;
    }
    if (action === 'export_workspace') {
      openWorkspaceSyncTab('rdws', 'export_rdws');
      return;
    }
    if (action === 'import_workspace') {
      openWorkspaceSyncTab('rdws', 'import_rdws');
      return;
    }
    if (action === 'import_connections') {
      openWorkspaceSyncTab('ncx', 'import_ncx');
      return;
    }
    if (action === 'export_connections') {
      openWorkspaceSyncTab('ncx', 'export_ncx');
      return;
    }
    if (action === 'toggle_db_explorer') { st.toggleSidebar(); return; }
    if (action === 'toggle_db_bottom_dock') { st.toggleBottomDock(); return; }
    if (action === 'toggle_db_inspector') { st.toggleRightInspector(); return; }
    if (action === 'open_command_palette') { setPaletteOpen(true); return; }
    if (action === 'show_shortcuts') { setShortcutsOpen(true); return; }
  }, [
    openAutomationTab,
    openBiDashboardTab,
    openDataGenTab,
    openGlobalSearchTab,
    openModelerTab,
    openMonitorTab,
    openNewQueryTab,
    openSyncTransferTab,
    openUserAdminTab,
    openWorkspaceSyncTab,
  ]);

  const handleDetachTab = useCallback(async (tab: DbTab) => {
    try {
      const payload = buildDetachedTabPayload(tab);
      const res = await api.call('window.openDetached', payload);
      if (res?.opened) {
        useDbStore.getState().pushMessage('info', '多窗口', `已在独立窗口 #${res.windowId} 中打开「${tab.title}」。`);
      }
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }, [api]);

  // Process incoming requests from App.tsx (CatalogRow, HostRoute, HostRail, DeployWorkspace, Settings, Menu, Detached Window)
  useEffect(() => {
    if (!request || request.nonce === lastRequestNonce.current) return;
    lastRequestNonce.current = request.nonce;
    const st = useDbStore.getState();
    if (request.kind === 'open_detached') {
      isDetachedWindowRef.current = true;
      setDetachedWindowInfo(request.payload);
      document.title = `${request.payload.title} · RelayDock 独立窗口`;
      const sid = request.payload.connectionId ? st.connSessionMap[request.payload.connectionId] : undefined;
      const tab = buildTabFromDetachedPayload(request.payload, detachedTabCounter.current++, sid);
      st.openTab(tab);
      if (tab.kind === 'ddl' && !tab.ddl && tab.connectionId && tab.objectName) {
        const tabId = tab.id;
        void api.call('db.meta.getDDL', {
          connectionId: tab.connectionId,
          ...(tab.database ? { database: tab.database } : {}),
          ...(tab.schema ? { schema: tab.schema } : {}),
          kind: tab.objectKind,
          name: tab.objectName,
        }).then((res) => {
          if (res && typeof res.ddl === 'string') {
            useDbStore.getState().updateTab(tabId, {
              ddl: res.ddl,
              ...(res.dialect ? { dialect: res.dialect } : {}),
            });
          }
        }).catch((cause) => {
          useDbStore.getState().pushMessage('error', tab.objectName, `加载对象 DDL 失败：${faultText(cause)}`);
        });
      } else if (tab.kind === 'overview' && tab.connectionId) {
        const existingConn = st.connections.find((c) => c.id === tab.connectionId);
        if (existingConn) {
          void loadChildren(existingConn, tab.database, tab.schema, tab.objectKind);
        } else {
          void loadWorkspaceBootstrap().then(() => {
            const found = useDbStore.getState().connections.find((c) => c.id === tab.connectionId);
            if (found) void loadChildren(found, tab.database, tab.schema, tab.objectKind);
          });
        }
      }
    } else if (request.kind === 'new_connection') {
      setConnModalState({ draft: request.draft, warnings: request.warnings });
    } else if (request.kind === 'focus_connection') {
      const existing = st.connections.find((c) => c.id === request.connectionId);
      if (existing) {
        st.setSidebarTab('connections');
        st.setHostFilterId(undefined);
        st.setSelectedNode({ nodeType: 'connection', connectionId: existing.id });
        void connectConnection(existing);
      } else {
        void loadWorkspaceBootstrap().then(() => {
          const found = useDbStore.getState().connections.find((c) => c.id === request.connectionId);
          if (found) {
            useDbStore.getState().setSelectedNode({ nodeType: 'connection', connectionId: found.id });
            void connectConnection(found);
          }
        });
      }
    } else if (request.kind === 'discover_host') {
      const host = hosts.find((h) => h.id === request.hostId);
      if (host) setDiscoverHost(host);
    } else if (request.kind === 'focus_host') {
      st.setSidebarTab('connections');
      st.setSidebarOpen(true);
      st.setHostFilterId(request.hostId);
    } else if (request.kind === 'menu_action') {
      handleMenuAction(request.action);
    } else if (request.kind === 'open_workspace_sync') {
      openWorkspaceSyncTab(request.section ?? 'rdws');
    } else if (request.kind === 'run_profile') {
      const existingProfile = st.profiles.find((p) => p.id === request.profileId);
      if (existingProfile) {
        handleRunProfile(existingProfile);
      } else {
        void loadWorkspaceBootstrap().then(() => {
          const found = useDbStore.getState().profiles.find((p) => p.id === request.profileId);
          if (found) {
            handleRunProfile(found);
          } else {
            useDbStore.getState().setSidebarTab('profiles');
            useDbStore.getState().setSidebarOpen(true);
            useDbStore.getState().pushMessage('warn', '部署联动', `未找到关联的数据库方案 (${request.profileId})。`);
          }
        });
      }
    }
  }, [api, connectConnection, handleMenuAction, handleRunProfile, hosts, loadChildren, loadWorkspaceBootstrap, openWorkspaceSyncTab, request]);

  // Global keyboard shortcuts when DatabaseWorkspace is visible (driven by user-customizable shortcutBindings)
  useEffect(() => {
    if (!visible || lockStatus.locked || shortcutsOpen) return;
    const allBoundCombos = new Set(Object.values(shortcutBindings));
    function onKeyDown(e: KeyboardEvent) {
      if (e.defaultPrevented) return;
      if (matchesShortcut(e, shortcutBindings.lock_workspace)) {
        e.preventDefault();
        void handleTriggerLock();
      } else if (matchesShortcut(e, shortcutBindings.command_palette)) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
      } else if (
        matchesShortcut(e, shortcutBindings.console) ||
        (shortcutBindings.console === 'F6' && !allBoundCombos.has('Ctrl+Shift+K') && matchesShortcut(e, 'Ctrl+Shift+K'))
      ) {
        e.preventDefault();
        openConsoleTab();
      } else if (matchesShortcut(e, shortcutBindings.global_search)) {
        e.preventDefault();
        openGlobalSearchTab();
      } else if (
        matchesShortcut(e, shortcutBindings.new_query) ||
        (shortcutBindings.new_query === 'Ctrl+N' && !allBoundCombos.has('Ctrl+Q') && matchesShortcut(e, 'Ctrl+Q'))
      ) {
        e.preventDefault();
        openNewQueryTab();
      } else if (matchesShortcut(e, shortcutBindings.new_connection)) {
        e.preventDefault();
        setConnModalState({ draft: { engine: 'mysql' } });
      } else if (matchesShortcut(e, shortcutBindings.toggle_sidebar)) {
        e.preventDefault();
        useDbStore.getState().toggleSidebar();
      } else if (matchesShortcut(e, shortcutBindings.toggle_bottom_dock)) {
        e.preventDefault();
        useDbStore.getState().toggleBottomDock();
      } else if (matchesShortcut(e, shortcutBindings.toggle_right_inspector)) {
        e.preventDefault();
        useDbStore.getState().toggleRightInspector();
      }
    }
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleTriggerLock,
    lockStatus.locked,
    openConsoleTab,
    openGlobalSearchTab,
    openNewQueryTab,
    shortcutBindings,
    shortcutsOpen,
    visible,
  ]);

  async function handleInspectTable(conn: DbConnection, database: string | undefined, schema: string | undefined, kind: DbObjectKind, name: string) {
    try {
      const info = await api.call('db.meta.inspectObject', {
        connectionId: conn.id,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        kind,
        name,
      });
      useDbStore.getState().setInspectedObject(info);
    } catch {
      /* Inspect is best-effort */
    }
  }

  async function handleToggleReadOnly(conn: DbConnection) {
    try {
      const draft = cleanConnectionDraftForRpc({ ...connectionToDraft(conn), readOnly: !conn.readOnly });
      const saved = await api.call('db.connection.save', { connection: draft });
      useDbStore.getState().upsertConnection(saved);
      onConnectionsChange?.(useDbStore.getState().connections);
      useDbStore.getState().pushMessage('info', saved.name, saved.readOnly ? '已开启只读保护锁' : '已关闭只读保护锁');
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }

  async function handleSetConnectionColor(conn: DbConnection, color: string) {
    try {
      const draft = cleanConnectionDraftForRpc({
        ...connectionToDraft(conn),
        color: color || undefined,
      });
      const saved = await api.call('db.connection.save', { connection: draft });
      useDbStore.getState().upsertConnection(saved);
      onConnectionsChange?.(useDbStore.getState().connections);
      useDbStore.getState().pushMessage('info', saved.name, color ? '已更新连接颜色标记' : '已恢复默认环境色标');
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }

  async function handleMoveConnectionToFolder(conn: DbConnection, groupId: string | undefined) {
    const draft = cleanConnectionDraftForRpc({
      ...connectionToDraft(conn),
      groupId: groupId || undefined,
    });
    const saved = await api.call('db.connection.save', { connection: draft });
    useDbStore.getState().upsertConnection(saved);
    onConnectionsChange?.(useDbStore.getState().connections);
    if (groupId) {
      useDbStore.getState().toggleNodeExpanded(`group::${groupId}`, true);
    }
    const targetGroup = groupId ? useDbStore.getState().groups.find((g) => g.id === groupId) : undefined;
    useDbStore.getState().pushMessage(
      'info',
      saved.name,
      targetGroup ? `已移动到文件夹「${targetGroup.name}」` : '已移出文件夹至根目录',
    );
  }

  async function handleRefreshConnection(conn: DbConnection) {
    try {
      if (conn.engine === 'elasticsearch') {
        await loadEsIndices(conn);
        useDbStore.getState().pushMessage('info', conn.name, '已刷新 Elasticsearch 索引列表');
        return;
      }
      if (conn.engine === 'dm') {
        useDbStore.getState().pushMessage('info', conn.name, '已刷新连接状态');
        return;
      }
      const st = useDbStore.getState();
      const sid = st.connSessionMap[conn.id];
      const sess = sid ? st.sessions[sid] : undefined;
      const isOnline = Boolean(sess && sess.state !== 'closed' && sess.state !== 'disconnected');
      if (!isOnline) {
        await connectConnection(conn);
        return;
      }
      st.toggleNodeExpanded(makeNodeKey(conn.id), true);
      if (conn.engine === 'redis') {
        useDbStore.getState().pushMessage('info', conn.name, '已刷新 Redis 连接状态');
        return;
      }
      if (conn.engine === 'sqlite') {
        const db = conn.databaseName || 'main';
        await loadChildren(conn, db, undefined, 'table');
        await loadBackups(conn, db);
      } else {
        await loadChildren(conn, undefined, undefined, 'database');
        const dbListKey = makeNodeKey(conn.id, undefined, undefined, 'database');
        const currentDbs = useDbStore.getState().treeObjects[dbListKey] ?? [];
        const expanded = useDbStore.getState().expandedNodes;
        const engineMeta = getEngineMeta(conn.engine);
        for (const dbObj of currentDbs) {
          const dbKey = makeNodeKey(conn.id, dbObj.name);
          if (!expanded[dbKey]) continue;
          if (engineMeta.hasSchemas) {
            await loadChildren(conn, dbObj.name, undefined, 'schema');
          } else {
            await loadChildren(conn, dbObj.name, undefined, conn.engine === 'mongodb' ? 'collection' : 'table');
          }
          if (expanded[makeNodeKey(conn.id, dbObj.name, undefined, 'backups')]) {
            await loadBackups(conn, dbObj.name);
          }
        }
      }
      useDbStore.getState().pushMessage('info', conn.name, '已刷新数据库对象树');
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }

  async function handleDeleteGroup() {
    if (!deleteGroupTarget || deleteGroupBusy) return;
    setDeleteGroupBusy(true);
    try {
      await api.call('db.group.delete', { id: deleteGroupTarget.id });
      const [nextGroups, nextConns] = await Promise.all([
        api.call('db.group.list', {}),
        api.call('db.connection.list', {}),
      ]);
      useDbStore.getState().setGroups(nextGroups ?? []);
      useDbStore.getState().setConnections(nextConns ?? []);
      onConnectionsChange?.(nextConns ?? []);
      useDbStore.getState().pushMessage('info', deleteGroupTarget.name, '已删除文件夹（文件夹内连接已移至根目录）');
      setDeleteGroupTarget(undefined);
    } catch (cause) {
      setGlobalError(faultText(cause));
    } finally {
      setDeleteGroupBusy(false);
    }
  }

  async function handleDeleteConnection() {
    if (!deleteConnTarget || deleteConnBusy) return;
    setDeleteConnBusy(true);
    try {
      await api.call('db.connection.delete', { id: deleteConnTarget.id });
      useDbStore.getState().removeConnection(deleteConnTarget.id);
      onConnectionsChange?.(useDbStore.getState().connections);
      useDbStore.getState().pushMessage('info', deleteConnTarget.name, '已删除数据库连接配置');
      setDeleteConnTarget(undefined);
    } catch (cause) {
      setGlobalError(faultText(cause));
    } finally {
      setDeleteConnBusy(false);
    }
  }

  async function handleAddFavorite(conn: DbConnection, objectType: DbObjectKind, objectName: string, databaseName?: string, schemaName?: string) {
    try {
      await api.call('db.favorites.save', {
        connectionId: conn.id,
        objectType,
        objectName,
        ...(databaseName ? { databaseName } : {}),
        ...(schemaName ? { schemaName } : {}),
      });
      const favs = await api.call('db.favorites.list', {});
      useDbStore.getState().setFavorites(favs ?? []);
      useDbStore.getState().pushMessage('success', conn.name, `已收藏 ${objectName}`);
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }

  async function handleDeleteFavorite(id: string) {
    try {
      await api.call('db.favorites.delete', { id });
      const favs = await api.call('db.favorites.list', {});
      useDbStore.getState().setFavorites(favs ?? []);
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }

  function handleOpenFavorite(fav: DbFavorite) {
    const conn = useDbStore.getState().connections.find((c) => c.id === fav.connectionId);
    if (!conn) return;
    if (conn.engine === 'mongodb' && fav.objectType === 'collection') {
      openMongoTab(conn, fav.databaseName || conn.databaseName || 'admin', fav.objectName, 'documents');
    } else if (fav.objectType === 'table' || fav.objectType === 'view' || fav.objectType === 'materialized_view') {
      openTableTab(conn, fav.databaseName, fav.schemaName, fav.objectName, fav.objectType);
    } else if (fav.objectType === 'redis_key') {
      openRedisTab(conn, 0, fav.objectName);
    } else if (isDesignableKind(fav.objectType)) {
      openDesignerTab(conn, fav.objectType, fav.objectName, fav.databaseName, fav.schemaName, false);
    } else {
      setObjectModal({
        kind: 'ddl',
        connectionId: conn.id,
        sessionId: useDbStore.getState().connSessionMap[conn.id],
        database: fav.databaseName,
        schema: fav.schemaName,
        objectKind: fav.objectType,
        name: fav.objectName,
      });
    }
  }

  async function refreshHistory(searchTerm = historySearch) {
    try {
      const items = await api.call('db.query.history.list', {
        limit: 100,
        ...(searchTerm.trim() ? { search: searchTerm.trim() } : {}),
      });
      useDbStore.getState().setHistory(items ?? []);
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }

  function backfillHistorySql(sqlText: string, connectionId?: string, databaseName?: string) {
    const st = useDbStore.getState();
    const activeTab = st.tabs.find((t) => t.id === st.activeTabId);
    if (activeTab && activeTab.kind === 'query') {
      st.updateTab(activeTab.id, { sql: sqlText });
      return;
    }
    const conn = st.connections.find((c) => c.id === connectionId) ?? st.connections.find((c) => getEngineMeta(c.engine).isRelational);
    if (conn) openNewQueryTab(conn, databaseName, undefined, sqlText);
  }

  async function handleTxSessionAction(sessionId: string, action: 'commit' | 'rollback' | 'close') {
    try {
      if (action === 'commit') {
        const updated = await api.call('db.session.txCommit', { sessionId });
        useDbStore.getState().upsertSession(updated, false);
        useDbStore.getState().pushMessage('success', updated.connectionName, '已提交会话事务');
      } else if (action === 'rollback') {
        const updated = await api.call('db.session.txRollback', { sessionId });
        useDbStore.getState().upsertSession(updated, false);
        useDbStore.getState().pushMessage('warn', updated.connectionName, '已回滚会话事务');
      } else {
        await api.call('db.session.close', { sessionId, forceRollback: true });
        useDbStore.getState().removeSession(sessionId);
        useDbStore.getState().pushMessage('info', '会话管理', `已关闭会话 ${sessionId}`);
      }
    } catch (cause) {
      setGlobalError(faultText(cause));
    }
  }

  // Pointer drag resizing for Explorer Sidebar
  function startSidebarResize(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    sidebarDragRef.current = { startX: e.clientX, startW: store.sidebarWidth };
    const onMove = (ev: PointerEvent) => {
      if (!sidebarDragRef.current) return;
      useDbStore.getState().setSidebarWidth(sidebarDragRef.current.startW + (ev.clientX - sidebarDragRef.current.startX));
    };
    const onUp = () => {
      sidebarDragRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // Pointer drag resizing for Right Info Inspector
  function startRightInspectorResize(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    rightInspectorDragRef.current = { startX: e.clientX, startW: store.rightInspectorWidth };
    const onMove = (ev: PointerEvent) => {
      if (!rightInspectorDragRef.current) return;
      useDbStore.getState().setRightInspectorWidth(rightInspectorDragRef.current.startW + (rightInspectorDragRef.current.startX - ev.clientX));
    };
    const onUp = () => {
      rightInspectorDragRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  // Pointer drag resizing for Bottom Dock
  function startDockResize(e: ReactPointerEvent<HTMLDivElement>) {
    e.preventDefault();
    dockDragRef.current = { startY: e.clientY, startH: store.bottomDockHeight };
    const onMove = (ev: PointerEvent) => {
      if (!dockDragRef.current) return;
      useDbStore.getState().setBottomDockHeight(dockDragRef.current.startH + (dockDragRef.current.startY - ev.clientY));
    };
    const onUp = () => {
      dockDragRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  }

  const activeTab = store.tabs.find((t) => t.id === store.activeTabId);
  const secondaryTab = store.splitMode === 'split-h' ? store.tabs.find((t) => t.id === store.secondaryTabId) : undefined;
  const activeConn = activeTab
    ? store.connections.find((c) => c.id === activeTab.connectionId)
    : store.connections.find((c) => c.id === store.selectedNode?.connectionId);

  const activeRelationalConn = (activeConn && getEngineMeta(activeConn.engine).isRelational)
    ? activeConn
    : store.connections.find((c) => getEngineMeta(c.engine).isRelational);

  const activeLiveRelationalConn = (activeConn && getEngineMeta(activeConn.engine).isRelational && !getEngineMeta(activeConn.engine).isModelingOnly)
    ? activeConn
    : store.connections.find((c) => {
      const meta = getEngineMeta(c.engine);
      return meta.isRelational && !meta.isModelingOnly;
    });

  const openDocGeneratorModal = useCallback((opts?: {
    connectionId?: string;
    database?: string;
    schema?: string;
    tables?: string[];
  }) => {
    const targetConn = (opts?.connectionId
      ? store.connections.find((c) => c.id === opts.connectionId)
      : undefined) ?? activeLiveRelationalConn ?? activeRelationalConn ?? activeConn;
    const targetDb = opts?.database
      ?? (activeTab?.connectionId === targetConn?.id ? activeTab?.database : undefined)
      ?? (store.selectedNode?.connectionId === targetConn?.id ? store.selectedNode?.database : undefined)
      ?? targetConn?.databaseName;
    const targetSchema = opts?.schema
      ?? (activeTab?.connectionId === targetConn?.id ? activeTab?.schema : undefined)
      ?? (store.selectedNode?.connectionId === targetConn?.id ? store.selectedNode?.schema : undefined);
    setDocGenModal({
      connectionId: targetConn?.id,
      database: targetDb,
      schema: targetSchema,
      tables: opts?.tables,
    });
  }, [
    activeConn,
    activeLiveRelationalConn,
    activeRelationalConn,
    activeTab?.connectionId,
    activeTab?.database,
    activeTab?.schema,
    store.connections,
    store.selectedNode?.connectionId,
    store.selectedNode?.database,
    store.selectedNode?.schema,
  ]);

  const activeConnAccent = getConnectionAccentColor(activeConn);

  const paletteActions = useMemo<PaletteItem[]>(() => [
    { id: 'act:new-conn', category: '新建', label: '新建数据库连接', detail: '支持 16 大关系型 / NoSQL / Elasticsearch / 国产与云原生引擎', run: () => setConnModalState({ draft: { engine: 'mysql' } }) },
    { id: 'act:new-group', category: '新建', label: '新建连接分组', run: () => setGroupModal({}) },
    { id: 'act:new-query', category: '查询', label: '新建 SQL 查询标签', detail: shortcutBindings.new_query, run: () => openNewQueryTab() },
    { id: 'act:console', category: '查询', label: '命令行界面 (Console)', detail: `${shortcutBindings.console} · 交互式 SQL / MongoDB 终端`, run: () => openConsoleTab(activeConn, activeTab?.database, activeTab?.schema) },
    { id: 'act:query-builder', category: '查询', label: '可视化查询创建工具', detail: '选表 / JOIN / 聚合 / WHERE', run: () => openNewQueryTab(activeRelationalConn, activeTab?.database, activeTab?.schema, '', undefined, false, 'builder') },
    {
      id: 'act:new-table',
      category: '设计',
      label: '新建表（对象设计器）',
      detail: '列 / 索引 / 外键 / 约束 / 触发器 / DDL 预览',
      run: () => {
        if (activeRelationalConn) openDesignerTab(activeRelationalConn, 'table', undefined, activeTab?.database ?? activeRelationalConn.databaseName, activeTab?.schema, true);
        else setConnModalState({ draft: { engine: 'mysql' } });
      },
    },
    { id: 'act:transfer', category: '传输与同步', label: '数据传输', detail: '同构/异构跨库流式迁移、类型映射与导出 SQL', run: () => openSyncTransferTab('transfer', activeRelationalConn, activeTab?.database, activeTab?.schema) },
    { id: 'act:schema-sync', category: '传输与同步', label: '结构同步 (Schema Diff)', detail: '外键拓扑序差异比对、破坏性保护与增量 DDL', run: () => openSyncTransferTab('schema_sync', activeRelationalConn, activeTab?.database, activeTab?.schema) },
    { id: 'act:data-sync', category: '传输与同步', label: '数据同步 (Data Diff)', detail: '分块哈希校验、行级差异样本与逐表勾选同步', run: () => openSyncTransferTab('data_sync', activeRelationalConn, activeTab?.database, activeTab?.schema) },
    { id: 'act:data-gen', category: '数据生成', label: '外键拓扑数据生成', detail: '20 种仿真生成器、样例预览与生产环境强拦截', run: () => openDataGenTab(activeRelationalConn, activeTab?.database, activeTab?.schema) },
    { id: 'act:monitor', category: '运维监控', label: '服务器监控', detail: '实时 KPI 趋势图、活跃会话、锁阻塞链、慢查询分析与 SFTP 联动', run: () => openMonitorTab(activeConn) },
    { id: 'act:user-admin', category: '运维监控', label: '用户与权限管理 (含 Redis ACL)', detail: '用户/角色权限矩阵、脱敏 DDL 预览与密码安全通道', run: () => openUserAdminTab(activeConn) },
    { id: 'act:global-search', category: '搜索', label: '全局对象与数据搜索', detail: `${shortcutBindings.global_search} · 跨连接异步检索对象、数据与 Redis Key`, run: () => openGlobalSearchTab() },
    { id: 'act:er-modeler', category: '设计建模', label: 'ER 数据建模画布', detail: '概念/逻辑/物理建模、实库/SQL 逆向、正向 DDL、双向同步与导出图件/字典', run: () => openModelerTab() },
    { id: 'act:doc-gen', category: '设计建模', label: '生成数据库文档 (.docx/PDF/HTML/MD/XLSX)', detail: '直连实库一键生成 Word / PDF / HTML / Markdown / Excel 数据字典文档', run: () => openDocGeneratorModal() },
    { id: 'act:bi-dashboard', category: '数据分析', label: 'BI 图表与仪表板', detail: '只读数据源、17 类图表、多页工作簿、12 列自由网格、跨图联动与离线 HTML/PDF 报告', run: () => openBiDashboardTab() },
    { id: 'act:automation', category: '自动化调度', label: '自动化批处理与定时调度', detail: '多步批处理、安全告警密钥、本机 Cron 与远端 Linux 托管定时预览下发', run: () => openAutomationTab() },
    { id: 'act:workspace-rdws', category: '协同与同步', label: '加密工作区包导出 / 导入 (.rdws)', detail: 'Argon2id + AES-256-GCM 加密工作区包导出、预演与合并导入', run: () => openWorkspaceSyncTab('rdws') },
    { id: 'act:workspace-ncx', category: '协同与同步', label: '导入 / 导出 Navicat 连接文件 (.ncx)', detail: '支持 Navicat 11 (Blowfish) 与 12+ (AES-128-CBC) 导入与导出', run: () => openWorkspaceSyncTab('ncx') },
    { id: 'act:workspace-sync', category: '协同与同步', label: '团队协同同步 (Git 目录 / WebDAV / S3)', detail: 'Git 本地目录树或 WebDAV / S3 端到端加密双向同步', run: () => openWorkspaceSyncTab('sync') },
    { id: 'act:import-wizard', category: '传输与备份', label: '数据导入向导', detail: 'CSV / Excel / JSON / XML / HTML（SQL 请用「运行 SQL 文件」）', run: () => setImportModal({ connectionId: activeConn?.id, database: activeTab?.database }) },
    { id: 'act:export-wizard', category: '传输与备份', label: '数据导出向导', detail: '多格式流式导出与方案保存', run: () => setExportModal({ connectionId: activeConn?.id, database: activeTab?.database }) },
    { id: 'act:backup-restore', category: '传输与备份', label: '逻辑备份与还原', detail: '本机 / 远端原生加速 / 提取 SQL', run: () => setBackupModal({ connectionId: activeConn?.id, database: activeTab?.database, initialTab: 'backup' }) },
    { id: 'act:dump-sql', category: 'SQL 任务', label: '转储 SQL 文件', detail: '流式导出结构/数据', run: () => setSqlJobModal({ mode: 'dump_sql', connectionId: activeConn?.id }) },
    { id: 'act:run-sql', category: 'SQL 任务', label: '运行 SQL 文件', detail: '流式执行大 SQL 脚本', run: () => setSqlJobModal({ mode: 'run_sql_file', connectionId: activeConn?.id }) },
    { id: 'act:toggle-split', category: '视图', label: store.splitMode === 'split-h' ? '切回单屏模式' : '切换左右分屏模式', run: () => useDbStore.getState().toggleSplitMode() },
    { id: 'act:toggle-sidebar', category: '视图', label: store.sidebarOpen ? '收起对象资源管理器' : '展开对象资源管理器', detail: shortcutBindings.toggle_sidebar, run: () => useDbStore.getState().toggleSidebar() },
    { id: 'act:toggle-right-inspector', category: '视图', label: store.rightInspectorOpen ? '收起右侧对象信息面板' : '展开右侧对象信息面板', detail: shortcutBindings.toggle_right_inspector, run: () => useDbStore.getState().toggleRightInspector() },
    { id: 'act:toggle-dock', category: '视图', label: store.bottomDockOpen ? '收起底部面板' : '展开底部面板（日志/历史/任务/事务）', detail: shortcutBindings.toggle_bottom_dock, run: () => useDbStore.getState().toggleBottomDock() },
    { id: 'act:lock-now', category: '安全与保护', label: '立即锁屏工作台', detail: shortcutBindings.lock_workspace, run: () => void handleTriggerLock() },
    { id: 'act:lock-settings', category: '安全与保护', label: '应用主密码与闲置自动锁屏设置', detail: 'Argon2id 主密码保护与闲置超时自动锁定', run: () => setLockSettingsOpen(true) },
    { id: 'act:shortcuts', category: '帮助', label: '自定义快捷键与速查表', run: () => setShortcutsOpen(true) },
    ...store.models.map((m) => ({
      id: `open-model:${m.id}`,
      category: 'ER 模型',
      label: `打开 ER 模型：${m.name}`,
      detail: `${m.tableCount} 表 · v${m.versionRev}`,
      run: () => openModelerTab({ modelId: m.id }),
    })),
    ...store.biDashboards.map((d) => ({
      id: `open-bi:${d.id}`,
      category: 'BI 仪表板',
      label: `打开 BI 仪表板：${d.name}`,
      detail: `${(d.charts ?? []).length} 个图表卡`,
      run: () => openBiDashboardTab({ workspaceId: d.workspaceId, dashboardId: d.id }),
    })),
    ...store.automationBatches.map((b) => ({
      id: `open-auto:${b.id}`,
      category: '自动化批处理',
      label: `打开批处理：${b.name}`,
      detail: `${(b.steps ?? []).length} 步骤`,
      run: () => openAutomationTab(b.id),
    })),
    ...store.connections.map((conn) => ({
      id: `open-conn:${conn.id}`,
      category: '数据库连接',
      label: `打开连接：${conn.name}`,
      detail: `${getEngineMeta(conn.engine).label} · ${conn.remoteFilePath || conn.host || conn.fileName || '本地'}`,
      run: () => void connectConnection(conn),
    })),
    ...hosts.map((h) => ({
      id: `discover-host:${h.id}`,
      category: 'RelayDock 联动',
      label: `发现主机数据库：${h.name}`,
      detail: `${h.address}:${h.port}`,
      run: () => setDiscoverHost(h),
    })),
  ], [
    activeConn,
    activeRelationalConn,
    activeTab?.database,
    activeTab?.schema,
    connectConnection,
    handleTriggerLock,
    hosts,
    openAutomationTab,
    openBiDashboardTab,
    openConsoleTab,
    openDataGenTab,
    openDesignerTab,
    openDocGeneratorModal,
    openGlobalSearchTab,
    openModelerTab,
    openMonitorTab,
    openNewQueryTab,
    openSyncTransferTab,
    openUserAdminTab,
    openWorkspaceSyncTab,
    shortcutBindings.console,
    shortcutBindings.global_search,
    shortcutBindings.lock_workspace,
    shortcutBindings.new_query,
    shortcutBindings.toggle_bottom_dock,
    shortcutBindings.toggle_right_inspector,
    shortcutBindings.toggle_sidebar,
    store.automationBatches,
    store.biDashboards,
    store.bottomDockOpen,
    store.connections,
    store.models,
    store.rightInspectorOpen,
    store.sidebarOpen,
    store.splitMode,
  ]);

  function renderTabContent(tab: DbTab | undefined) {
    if (!tab) {
      return (
        <div className="db-empty-workspace">
          <Database size={32} aria-hidden="true" className="db-empty-hero-icon" />
          <h2>RelayDock 数据库工作台</h2>
          <p>支持 16 大主流关系型、NoSQL、Elasticsearch 与国产云原生引擎，原生复用 RelayDock 主机 SSH 隧道与开放加密协同。</p>
          <div className="db-empty-actions">
            <button type="button" className="rd-button primary" onClick={() => setConnModalState({ draft: { engine: 'mysql' } })}>
              <Plus size={15} aria-hidden="true" />新建数据库连接
            </button>
            {hosts.length > 0 && (
              <button type="button" className="rd-button subtle-accent" onClick={() => setDiscoverHost(hosts[0])}>
                <Radar size={15} aria-hidden="true" />从主机发现数据库
              </button>
            )}
            <button type="button" className="rd-button" onClick={() => openNewQueryTab()}>
              <FileCode2 size={15} aria-hidden="true" />新建 SQL 查询
            </button>
            <button type="button" className="rd-button" onClick={() => openConsoleTab()}>
              <Terminal size={15} aria-hidden="true" />命令行界面 (Console)
            </button>
            <button type="button" className="rd-button" onClick={() => openModelerTab()}>
              <LayoutGrid size={15} aria-hidden="true" />ER 数据建模
            </button>
            {activeLiveRelationalConn && (
              <button type="button" className="rd-button" onClick={() => openDocGeneratorModal()}>
                <BookOpen size={15} aria-hidden="true" />生成数据库文档
              </button>
            )}
            <button type="button" className="rd-button" onClick={() => openBiDashboardTab()}>
              <BarChart3 size={15} aria-hidden="true" />BI 图表与仪表板
            </button>
            <button type="button" className="rd-button" onClick={() => openAutomationTab()}>
              <Clock3 size={15} aria-hidden="true" />自动化调度
            </button>
            <button type="button" className="rd-button" onClick={() => openWorkspaceSyncTab('rdws')}>
              <Cloud size={15} aria-hidden="true" />工作区协同 / 导入
            </button>
            {store.connections.length > 0 && (
              <button type="button" className="rd-button" onClick={() => openGlobalSearchTab()}>
                <Search size={15} aria-hidden="true" />全局搜索
              </button>
            )}
          </div>
        </div>
      );
    }

    // Phase 3 & Phase 4 multi-connection / connection-selectable workbench tabs (lazy code-split)
    const phase3Fallback = <p className="rd-loading db-pad" role="status"><Spinner />正在加载数据库高级工具…</p>;

    if (tab.kind === 'transfer' || tab.kind === 'schema_sync' || tab.kind === 'data_sync') {
      return (
        <Suspense fallback={phase3Fallback}>
          <DbSyncTransferPane
            key={tab.id}
            api={api}
            mode={tab.kind}
            connections={store.connections}
            defaultSourceConnectionId={tab.connectionId || undefined}
            defaultSourceDatabase={tab.database}
            defaultSourceSchema={tab.schema}
            defaultTargetConnectionId={tab.targetConnectionId}
            defaultTargetDatabase={tab.targetDatabase}
            defaultTargetSchema={tab.targetSchema}
            defaultTables={tab.defaultTables}
            initialProfile={tab.initialProfile}
            initialSchemaPlan={tab.initialSchemaPlan}
            onProfilesChanged={refreshProfiles}
            onJobStarted={(jobId, job) => {
              if (job) useDbStore.getState().upsertJob(job);
              useDbStore.getState().setBottomTab('jobs');
              useDbStore.getState().pushMessage('info', dbJobKindLabels[tab.kind], `已启动后台任务 ${jobId}`);
            }}
            onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'data_gen') {
      return (
        <Suspense fallback={phase3Fallback}>
          <DbDataGenPane
            key={tab.id}
            api={api}
            connections={store.connections}
            defaultConnectionId={tab.connectionId || undefined}
            defaultDatabase={tab.database}
            defaultSchema={tab.schema}
            defaultTables={tab.defaultTables}
            initialProfile={tab.initialProfile}
            onProfilesChanged={refreshProfiles}
            onJobStarted={(jobId, job) => {
              if (job) useDbStore.getState().upsertJob(job);
              useDbStore.getState().setBottomTab('jobs');
              useDbStore.getState().pushMessage('info', '数据生成', `已启动数据生成任务 ${jobId}`);
            }}
            onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'monitor') {
      return (
        <Suspense fallback={phase3Fallback}>
          <DbServerMonitorPane
            key={tab.id}
            api={api}
            connections={store.connections}
            hosts={hosts}
            defaultConnectionId={tab.connectionId || undefined}
            onOpenHostTerminal={onOpenHostTerminal}
            onOpenHostFiles={onOpenHostFiles}
            onOpenSqlInEditor={(connId, sql) => {
              const target = useDbStore.getState().connections.find((c) => c.id === connId);
              if (target) openNewQueryTab(target, target.databaseName, undefined, sql);
            }}
            onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'user_admin') {
      return (
        <Suspense fallback={phase3Fallback}>
          <DbUserAdminPane
            key={tab.id}
            api={api}
            connections={store.connections}
            defaultConnectionId={tab.connectionId || undefined}
            onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'global_search') {
      return (
        <Suspense fallback={phase3Fallback}>
          <DbGlobalSearchPane
            key={tab.id}
            api={api}
            connections={store.connections}
            defaultConnectionIds={tab.defaultConnectionIds}
            initialQuery={tab.initialQuery}
            initialSnapshot={store.globalSearchSnapshots[tab.id]}
            onSnapshotChange={(snapshot) => useDbStore.getState().setGlobalSearchSnapshot(tab.id, snapshot)}
            onJumpToHit={handleJumpToSearchHit}
            onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'modeler') {
      return (
        <Suspense fallback={<p className="rd-loading db-pad" role="status"><Spinner />正在加载 ER 数据建模画布…</p>}>
          <DbModelerPane
            key={tab.id}
            api={api}
            connections={store.connections}
            initialModelId={tab.modelId}
            reverseTarget={tab.reverseTarget}
            onModelsChanged={store.setModels}
            onOpenModelSchemaSync={(payload) => {
              const targetConn = useDbStore.getState().connections.find((c) => c.id === payload.targetConnectionId);
              openSyncTransferTab('schema_sync', targetConn, payload.targetDatabase, payload.targetSchema, undefined, undefined, {
                targetConnectionId: payload.targetConnectionId,
                targetDatabase: payload.targetDatabase,
                targetSchema: payload.targetSchema,
                initialSchemaPlan: payload.planResult,
                customTitle: `结构同步 · ${payload.modelName || 'ER 模型'}`,
              });
            }}
            onLog={store.pushMessage}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'bi_dashboard') {
      return (
        <Suspense fallback={<p className="rd-loading db-pad" role="status"><Spinner />正在加载 BI 图表与仪表板…</p>}>
          <DbBiDashboardPane
            key={tab.id}
            api={api}
            connections={store.connections}
            initialWorkspaceId={tab.workspaceId}
            initialDashboardId={tab.dashboardId}
            sqlSeed={tab.sqlSeed}
            onDashboardsChanged={store.setBiDashboards}
            onLog={store.pushMessage}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'automation') {
      return (
        <Suspense fallback={<p className="rd-loading db-pad" role="status"><Spinner />正在加载自动化与定时调度…</p>}>
          <DbAutomationPane
            key={tab.id}
            api={api}
            connections={store.connections}
            hosts={hosts}
            initialBatchId={tab.batchId}
            onBatchesChanged={store.setAutomationBatches}
            onLog={store.pushMessage}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'workspace_sync') {
      return (
        <Suspense fallback={<p className="rd-loading db-pad" role="status"><Spinner />正在加载工作区协同与同步面板…</p>}>
          <DbWorkspaceSyncPane
            key={tab.id}
            api={api}
            groups={store.groups}
            connections={store.connections}
            initialSection={tab.initialSection}
            initialAction={tab.initialAction}
            actionNonce={tab.actionNonce}
            onWorkspaceChanged={() => void loadWorkspaceBootstrap()}
            onLog={store.pushMessage}
          />
        </Suspense>
      );
    }

    const conn = store.connections.find((c) => c.id === tab.connectionId);
    if (!conn) {
      return <div className="db-pad"><Notice tone="warn">该标签对应的数据库连接已不存在。</Notice></div>;
    }
    const sid = ('sessionId' in tab ? tab.sessionId : undefined) ?? store.connSessionMap[conn.id];
    const sess = sid ? store.sessions[sid] : undefined;

    if (tab.kind === 'elasticsearch') {
      return (
        <Suspense fallback={<p className="rd-loading db-pad" role="status"><Spinner />正在加载 Elasticsearch 控制台…</p>}>
          <DbEsPane
            key={tab.id}
            api={api}
            connection={conn}
            initialSubTab={tab.initialSubTab}
            initialIndex={tab.initialIndex}
            focusNonce={tab.focusNonce}
            onLog={store.pushMessage}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'overview') {
      const key = makeNodeKey(conn.id, tab.database, tab.schema, tab.objectKind);
      const selectedObjName =
        store.selectedNode?.nodeType === 'object' &&
        store.selectedNode.connectionId === conn.id &&
        store.selectedNode.kind === tab.objectKind
          ? store.selectedNode.name
          : undefined;
      return (
        <OverviewTabView
          connection={conn}
          tab={tab}
          objects={store.treeObjects[key] ?? []}
          loading={Boolean(store.treeLoading[key])}
          viewMode={store.overviewViewMode}
          selectedObjectName={selectedObjName}
          onViewModeChange={store.setOverviewViewMode}
          onSelectObject={(obj, shouldInspect = true) => {
            store.setSelectedNode({
              nodeType: 'object',
              connectionId: conn.id,
              database: tab.database,
              schema: tab.schema,
              kind: obj.kind,
              name: obj.name,
            });
            if (shouldInspect && (obj.kind === 'table' || obj.kind === 'view' || obj.kind === 'materialized_view')) {
              void handleInspectTable(conn, tab.database, tab.schema, obj.kind, obj.name);
            }
          }}
          onRefresh={() => void loadChildren(conn, tab.database, tab.schema, tab.objectKind)}
          onOpenTable={(name, kind) => openTableTab(conn, tab.database, tab.schema, name, kind)}
          onOpenMongo={(coll) => openMongoTab(conn, tab.database || conn.databaseName || 'admin', coll, 'documents')}
          onOpenDesigner={(kind, name, isNew) => openDesignerTab(conn, kind, name, tab.database, tab.schema, isNew)}
          onOpenDependencies={(name) => setDepsModal({
            connection: conn,
            sessionId: sid,
            database: tab.database,
            schema: tab.schema,
            objectKind: tab.objectKind,
            objectName: name,
          })}
          onRunRoutine={(kind, name) => setRoutineRunnerModal({
            connection: conn,
            database: tab.database,
            schema: tab.schema,
            kind,
            name,
          })}
          onRefreshMaterializedView={(name) => {
            void handleMaintainObject(conn, 'materialized_view', name, 'refresh_mview', tab.database, tab.schema);
          }}
          onCreateOracleObject={(kind) => setOracleObjectModal({
            connection: conn,
            sessionId: sid,
            database: tab.database,
            schema: tab.schema,
            kind,
          })}
          onCreateMongoCollection={() => {
            const dbName = tab.database || conn.databaseName || 'admin';
            openMongoTab(conn, dbName, undefined, 'documents');
            setMongoCreateCollReq({ connectionId: conn.id, database: dbName, nonce: jumpNonce.current++ });
          }}
          onObjectAction={(kind, name) => setObjectModal({
            kind,
            connectionId: conn.id,
            sessionId: sid,
            database: tab.database,
            schema: tab.schema,
            objectKind: tab.objectKind,
            name,
          })}
          onBatchExport={(names) => {
            if (names.length === 1) {
              setExportModal({ connectionId: conn.id, database: tab.database, schema: tab.schema, table: names[0] });
            } else {
              const now = new Date().toISOString();
              setExportModal({
                connectionId: conn.id,
                database: tab.database,
                schema: tab.schema,
                table: names[0],
                initialProfile: {
                  id: '',
                  kind: 'export',
                  name: `批量导出 (${names.length} 项)`,
                  sourceConnId: conn.id,
                  specJson: JSON.stringify({
                    databaseName: tab.database ?? '',
                    schemaName: tab.schema ?? '',
                    tables: names,
                  }),
                  createdAt: now,
                  updatedAt: now,
                },
              });
            }
          }}
          onBatchDumpSql={(names) => setBatchModal({
            kind: 'dump_sql',
            connection: conn,
            sessionId: sid,
            database: tab.database,
            schema: tab.schema,
            objectKind: tab.objectKind,
            names,
          })}
          onBatchTruncate={(names) => setBatchModal({
            kind: 'truncate',
            connection: conn,
            sessionId: sid,
            database: tab.database,
            schema: tab.schema,
            objectKind: tab.objectKind,
            names,
          })}
          onBatchDrop={(names) => setBatchModal({
            kind: 'drop',
            connection: conn,
            sessionId: sid,
            database: tab.database,
            schema: tab.schema,
            objectKind: tab.objectKind,
            names,
          })}
          onOpenDocGenerator={(tables) => openDocGeneratorModal({
            connectionId: conn.id,
            database: tab.database ?? conn.databaseName,
            schema: tab.schema,
            tables,
          })}
          onNewQuery={(sql) => openNewQueryTab(conn, tab.database, tab.schema, sql)}
        />
      );
    }

    if (tab.kind === 'table') {
      const explicitTableSess = tab.sessionId ? store.sessions[tab.sessionId] : undefined;
      const tableSess = isLiveDbSession(explicitTableSess) && dbSessionMatchesDatabase(explicitTableSess, tab.database)
        ? explicitTableSess
        : findLiveSessionForDatabase(store.sessions, store.connSessionMap, conn.id, tab.database);
      return (
        <DbDataGrid
          key={tab.id}
          api={api}
          connection={conn}
          session={tableSess}
          database={tab.database}
          schema={tab.schema}
          table={tab.table}
          objectKind={tab.objectKind}
          initialFilters={tab.initialFilters}
          filterNonce={tab.filterNonce}
          onEnsureSession={async () => {
            const opened = await ensureSession(tab.connectionId, tab.database, 'data');
            useDbStore.getState().updateTab(tab.id, { sessionId: opened.sessionId });
            return opened;
          }}
          onSessionChange={(updated) => useDbStore.getState().upsertSession(updated, false)}
          onNavigateToFkTarget={(target) => handleNavigateToFkTarget(conn, tab.database, tab.schema, target)}
          onViewDdl={() => setObjectModal({
            kind: 'ddl',
            connectionId: conn.id,
            sessionId: tableSess?.sessionId,
            database: tab.database,
            schema: tab.schema,
            objectKind: tab.objectKind,
            name: tab.table,
          })}
          onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
        />
      );
    }

    if (tab.kind === 'console') {
      return (
        <Suspense fallback={<p className="rd-loading db-pad" role="status"><Spinner />正在加载命令行终端…</p>}>
          <DbConsolePane
            key={tab.id}
            api={api}
            connection={conn}
            session={sess}
            database={tab.database}
            schema={tab.schema}
            onEnsureSession={async (cid, db) => {
              const opened = await ensureSession(cid ?? conn.id, db ?? tab.database, 'console');
              useDbStore.getState().updateTab(tab.id, { sessionId: opened.sessionId });
              return opened;
            }}
            onSessionChange={(updated) => useDbStore.getState().upsertSession(updated, false)}
            onDatabaseChange={(nextDb) => {
              useDbStore.getState().updateTab(tab.id, {
                database: nextDb,
                title: `Console · ${nextDb || conn.name}`,
              });
            }}
            onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
          />
        </Suspense>
      );
    }

    if (tab.kind === 'designer') {
      return (
        <DbObjectDesigner
          key={tab.id}
          api={api}
          connection={conn}
          session={sess}
          database={tab.database}
          schema={tab.schema}
          objectKind={tab.objectKind}
          objectName={tab.objectName}
          isNew={tab.isNew}
          onEnsureSession={async () => {
            const opened = await ensureSession(conn.id, tab.database, 'workspace');
            useDbStore.getState().updateTab(tab.id, { sessionId: opened.sessionId });
            return opened;
          }}
          onApplied={(kind, appliedName) => {
            useDbStore.getState().updateTab(tab.id, { objectName: appliedName, isNew: false, title: `设计 ${appliedName}` });
            void loadChildren(conn, tab.database, tab.schema, kind);
          }}
          onOpenDependencies={(ok, objName) => setDepsModal({
            connection: conn,
            sessionId: sid,
            database: tab.database,
            schema: tab.schema,
            objectKind: ok,
            objectName: objName,
          })}
          onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
        />
      );
    }

    if (tab.kind === 'query') {
      return (
        <DbSqlEditor
          key={tab.id}
          api={api}
          connections={store.connections}
          connection={conn}
          session={sess}
          database={tab.database}
          schema={tab.schema}
          sql={tab.sql}
          savedQueryId={tab.savedQueryId}
          snippets={store.snippets}
          snippetsOpen={tab.snippetsOpen}
          initialMode={tab.initialMode}
          onChangeSql={(nextSql) => useDbStore.getState().updateTab(tab.id, { sql: nextSql, dirty: true })}
          onChangeTarget={(nextConnId, nextDb) => useDbStore.getState().updateTab(tab.id, {
            connectionId: nextConnId,
            database: nextDb,
            sessionId: useDbStore.getState().connSessionMap[nextConnId],
          })}
          onEnsureSession={async (cid, db) => {
            const opened = await ensureSession(cid ?? conn.id, db ?? tab.database, 'query');
            useDbStore.getState().updateTab(tab.id, { sessionId: opened.sessionId });
            return opened;
          }}
          onSessionChange={(updated) => useDbStore.getState().upsertSession(updated, false)}
          onRefreshSnippets={() => {
            void api.call('db.query.snippet.list', {}).then((items) => useDbStore.getState().setSnippets(items ?? [])).catch(() => {});
          }}
          onSavedQueryCreated={(savedId, title) => {
            useDbStore.getState().updateTab(tab.id, { savedQueryId: savedId, title, dirty: false });
            void api.call('db.query.saved.list', {}).then((items) => useDbStore.getState().setSavedQueries(items ?? [])).catch(() => {});
          }}
          onOpenSqlFileJob={(token, name) => setSqlJobModal({
            mode: 'run_sql_file',
            connectionId: conn.id,
            database: tab.database,
            initialToken: token,
            initialPickedName: name,
          })}
          onGenerateChart={(seed) => openBiDashboardTab({ sqlSeed: seed })}
          onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
        />
      );
    }

    if (tab.kind === 'mongo') {
      const createCollNonce = mongoCreateCollReq && mongoCreateCollReq.connectionId === conn.id && mongoCreateCollReq.database === tab.database
        ? mongoCreateCollReq.nonce
        : undefined;
      return (
        <DbMongoPane
          key={tab.id}
          api={api}
          connection={conn}
          connections={store.connections}
          session={sess}
          database={tab.database}
          collection={tab.collection}
          initialSubTab={tab.initialSubTab}
          createCollectionNonce={createCollNonce}
          onCollectionCreated={(_name, kind) => {
            void loadChildren(conn, tab.database, undefined, kind === 'view' ? 'view' : 'collection');
          }}
          onEnsureSession={async () => {
            const opened = await ensureSession(conn.id, tab.database, 'data');
            useDbStore.getState().updateTab(tab.id, { sessionId: opened.sessionId });
            return opened;
          }}
          onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
        />
      );
    }

    if (tab.kind === 'redis') {
      return (
        <DbRedisPane
          key={tab.id}
          api={api}
          connection={conn}
          connections={store.connections}
          session={sess}
          initialDb={tab.redisDb}
          initialKey={tab.initialKey}
          keyNonce={tab.keyNonce}
          initialSubMode={tab.initialSubMode}
          onEnsureSession={async () => {
            const opened = await ensureSession(conn.id, undefined, 'console');
            useDbStore.getState().updateTab(tab.id, { sessionId: opened.sessionId });
            return opened;
          }}
          onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
        />
      );
    }

    if (tab.kind === 'ddl') {
      return (
        <div className="db-ddl-tab">
          <div className="db-pane-toolbar">
            <strong>{tab.objectName} · DDL</strong>
            <button type="button" className="db-tb-btn" onClick={() => void writeClipboardText(api, tab.ddl ?? '')}>
              <Copy size={13} aria-hidden="true" />复制 DDL
            </button>
          </div>
          <pre className="db-ddl-pre">{tab.ddl ?? '-- 暂无 DDL'}</pre>
        </div>
      );
    }

    return null;
  }

  function renderTabIcon(tab: DbTab) {
    if (tab.kind === 'table') return <Table2 size={12} aria-hidden="true" />;
    if (tab.kind === 'query') return <FileCode2 size={12} aria-hidden="true" />;
    if (tab.kind === 'console') return <Terminal size={12} aria-hidden="true" />;
    if (tab.kind === 'designer') return <PenTool size={12} aria-hidden="true" />;
    if (tab.kind === 'mongo') return <Code2 size={12} aria-hidden="true" />;
    if (tab.kind === 'redis') return <Key size={12} aria-hidden="true" />;
    if (tab.kind === 'elasticsearch') return <Search size={12} aria-hidden="true" />;
    if (tab.kind === 'overview') return <Layers size={12} aria-hidden="true" />;
    if (tab.kind === 'transfer') return <ArrowRightLeft size={12} aria-hidden="true" />;
    if (tab.kind === 'schema_sync' || tab.kind === 'data_sync') return <GitCompare size={12} aria-hidden="true" />;
    if (tab.kind === 'data_gen') return <Sparkles size={12} aria-hidden="true" />;
    if (tab.kind === 'monitor') return <Activity size={12} aria-hidden="true" />;
    if (tab.kind === 'user_admin') return <Users size={12} aria-hidden="true" />;
    if (tab.kind === 'global_search') return <Search size={12} aria-hidden="true" />;
    if (tab.kind === 'modeler') return <LayoutGrid size={12} aria-hidden="true" />;
    if (tab.kind === 'bi_dashboard') return <BarChart3 size={12} aria-hidden="true" />;
    if (tab.kind === 'automation') return <Clock3 size={12} aria-hidden="true" />;
    if (tab.kind === 'workspace_sync') return <Cloud size={12} aria-hidden="true" />;
    return <Eye size={12} aria-hidden="true" />;
  }

  const activeSessions = Object.values(store.sessions);
  const uncommittedSessions = activeSessions.filter((s) => s.inTransaction);

  const inspectorConn = store.selectedNode?.connectionId
    ? store.connections.find((c) => c.id === store.selectedNode?.connectionId)
    : activeConn;
  const inspectorSession = inspectorConn
    ? findLiveSessionForDatabase(store.sessions, store.connSessionMap, inspectorConn.id, store.selectedNode?.database)
    : undefined;
  const inspectorLinkedHost = inspectorConn
    ? hosts.find((h) => h.id === (inspectorConn.sshHostId ?? inspectorConn.sourceHostId))
    : undefined;
  const inspectorObjectSummary = useMemo(() => {
    if (
      !store.selectedNode ||
      store.selectedNode.nodeType !== 'object' ||
      !store.selectedNode.connectionId ||
      !store.selectedNode.name ||
      !store.selectedNode.kind
    ) {
      return undefined;
    }
    const bucketKey = makeNodeKey(
      store.selectedNode.connectionId,
      store.selectedNode.database,
      store.selectedNode.schema,
      store.selectedNode.kind,
    );
    return (store.treeObjects[bucketKey] ?? []).find((o) => o.name === store.selectedNode?.name);
  }, [store.selectedNode, store.treeObjects]);

  if (!isExternallyLockManaged && lockStatus.locked) {
    return (
      <section className="rd-widgets rd-widgets--database" aria-label="数据库工作台（已锁定）">
        <SecurityLockOverlay
          api={api}
          status={lockStatus}
          onStatusChange={updateLockStatus}
          onUnlocked={() => {
            lastActivityAtRef.current = Date.now();
            updateLockStatus({ ...lockStatus, locked: false, failedAttempts: 0, lockoutUntil: undefined });
            void loadWorkspaceBootstrap();
          }}
        />
      </section>
    );
  }

  return (
    <section
      className="rd-widgets rd-widgets--database"
      aria-label="数据库工作台"
      style={activeConnAccent ? ({ '--db-active-conn-color': activeConnAccent } as CSSProperties) : undefined}
    >
      {detachedWindowInfo && (
        <div className="db-detached-banner" role="status" aria-label="独立窗口模式指示条">
          <ExternalLink size={13} aria-hidden="true" />
          <strong>独立窗口模式</strong>
          <Badge tone="info">窗口 #{detachedWindowInfo.windowId}</Badge>
          <span className="db-detached-banner-title">{detachedWindowInfo.title}</span>
          <small>独立会话，不会覆写主窗口标签布局</small>
        </div>
      )}

      {/* 1. Top Toolbar */}
      <header
        className={`db-toolbar${activeConnAccent ? ' has-conn-accent' : ''}`}
        style={activeConnAccent ? { borderTopColor: activeConnAccent } : undefined}
        role="toolbar"
        aria-label="数据库工具栏"
      >
        <div className="db-toolbar-group">
          <button
            type="button"
            className={`db-tb-btn${store.sidebarOpen ? ' is-active' : ''}`}
            title={`显隐对象资源管理器 (${shortcutBindings.toggle_sidebar})`}
            aria-label="显隐对象资源管理器"
            onClick={() => store.toggleSidebar()}
          >
            <PanelLeft size={15} aria-hidden="true" />
          </button>

          <div className="db-dropdown-anchor">
            <button
              type="button"
              className="db-tb-btn is-primary"
              aria-haspopup="menu"
              aria-expanded={newConnMenuOpen}
              onClick={(e) => { e.stopPropagation(); setNewConnMenuOpen((v) => !v); setMoreToolsOpen(false); }}
            >
              <Plus size={14} aria-hidden="true" /><span>新建连接</span><ChevronDown size={13} aria-hidden="true" />
            </button>
            {newConnMenuOpen && (
              <div className="db-dropdown-menu db-engine-dropdown" role="menu" aria-label="按引擎新建连接" onClick={(e) => e.stopPropagation()}>
                {DB_DRIVER_CATEGORY_ORDER.map((cat, idx) => {
                  const list = DB_ENGINES.filter((eng) => eng.category === cat);
                  if (list.length === 0) return null;
                  return (
                    <div key={cat}>
                      {idx > 0 && <hr />}
                      <div className="db-dropdown-header">{DB_DRIVER_CATEGORY_LABELS[cat]}</div>
                      {list.map((eng) => (
                        <button
                          key={eng.id}
                          type="button"
                          role="menuitem"
                          onClick={() => { setNewConnMenuOpen(false); setConnModalState({ draft: { engine: eng.id } }); }}
                        >
                          <Database size={13} aria-hidden="true" />{eng.label}
                        </button>
                      ))}
                    </div>
                  );
                })}
                <hr />
                {hosts.length > 0 ? (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => { setNewConnMenuOpen(false); setDiscoverHost(hosts[0]); }}
                  >
                    <Radar size={13} aria-hidden="true" />从 RelayDock 主机发现…
                  </button>
                ) : (
                  <span className="db-dropdown-hint">添加主机后可一键发现远端库</span>
                )}
              </div>
            )}
          </div>

          <button type="button" className="db-tb-btn" onClick={() => setGroupModal({})}>
            <FolderPlus size={14} aria-hidden="true" /><span>新建分组</span>
          </button>
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" title={`新建 SQL 查询 (${shortcutBindings.new_query})`} onClick={() => openNewQueryTab()}>
            <FileCode2 size={14} aria-hidden="true" /><span>新建查询</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            title={`打开交互式命令行界面 Console (${shortcutBindings.console})`}
            onClick={() => openConsoleTab(activeConn, activeTab?.database, activeTab?.schema)}
          >
            <Terminal size={14} aria-hidden="true" /><span>命令行</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            disabled={!activeRelationalConn}
            onClick={() => openNewQueryTab(activeRelationalConn, activeTab?.database, activeTab?.schema, '', undefined, false, 'builder')}
          >
            <Layers size={14} aria-hidden="true" /><span>查询创建工具</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            disabled={!activeRelationalConn}
            onClick={() => {
              if (activeRelationalConn) openDesignerTab(activeRelationalConn, 'table', undefined, activeTab?.database ?? activeRelationalConn.databaseName, activeTab?.schema, true);
            }}
          >
            <PenTool size={14} aria-hidden="true" /><span>新建表</span>
          </button>
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} onClick={() => setImportModal({ connectionId: activeConn?.id, database: activeTab?.database })}>
            <Upload size={14} aria-hidden="true" /><span>导入向导</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} onClick={() => setExportModal({ connectionId: activeConn?.id, database: activeTab?.database })}>
            <Download size={14} aria-hidden="true" /><span>导出向导</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} onClick={() => setBackupModal({ connectionId: activeConn?.id, database: activeTab?.database, initialTab: 'backup' })}>
            <Archive size={14} aria-hidden="true" /><span>备份与还原</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} onClick={() => setSqlJobModal({ mode: 'dump_sql', connectionId: activeConn?.id })}>
            <Download size={14} aria-hidden="true" /><span>转储 SQL</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} onClick={() => setSqlJobModal({ mode: 'run_sql_file', connectionId: activeConn?.id })}>
            <Play size={14} aria-hidden="true" /><span>运行 SQL 文件</span>
          </button>
          <button type="button" className="db-tb-btn" onClick={() => openNewQueryTab(activeConn, undefined, undefined, '', undefined, true)}>
            <BookMarked size={14} aria-hidden="true" /><span>代码片段</span>
          </button>
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} onClick={() => openMonitorTab(activeConn)}>
            <Activity size={14} aria-hidden="true" /><span>服务器监控</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} onClick={() => openUserAdminTab(activeConn)}>
            <Users size={14} aria-hidden="true" /><span>用户管理</span>
          </button>
          <button type="button" className="db-tb-btn" disabled={store.connections.length === 0} title={`跨连接全局搜索 (${shortcutBindings.global_search})`} onClick={() => openGlobalSearchTab()}>
            <Search size={14} aria-hidden="true" /><span>全局搜索</span>
          </button>
          <span className="db-tb-sep" />
          <button type="button" className="db-tb-btn" title="ER 数据建模画布" onClick={() => openModelerTab()}>
            <LayoutGrid size={14} aria-hidden="true" /><span>ER 建模</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            disabled={!activeLiveRelationalConn}
            title="从实库一键生成 Word/PDF/HTML/Markdown/Excel 数据库设计文档"
            onClick={() => openDocGeneratorModal()}
          >
            <BookOpen size={14} aria-hidden="true" /><span>生成文档</span>
          </button>
          <button type="button" className="db-tb-btn" title="BI 图表与自由网格仪表板" onClick={() => openBiDashboardTab()}>
            <BarChart3 size={14} aria-hidden="true" /><span>BI 图表</span>
          </button>
          <button type="button" className="db-tb-btn" title="自动化批处理与定时调度" onClick={() => openAutomationTab()}>
            <Clock3 size={14} aria-hidden="true" /><span>自动化</span>
          </button>
          <button type="button" className="db-tb-btn" title="加密工作区 (.rdws)、Navicat (.ncx) 导入与团队同步" onClick={() => openWorkspaceSyncTab('rdws')}>
            <Cloud size={14} aria-hidden="true" /><span>工作区同步</span>
          </button>

          <div className="db-dropdown-anchor">
            <button
              type="button"
              className="db-tb-btn"
              aria-haspopup="menu"
              aria-expanded={moreToolsOpen}
              onClick={(e) => { e.stopPropagation(); setMoreToolsOpen((v) => !v); setNewConnMenuOpen(false); }}
            >
              <Wrench size={14} aria-hidden="true" /><span>更多工具</span><ChevronDown size={13} aria-hidden="true" />
            </button>
            {moreToolsOpen && (
              <div className="db-dropdown-menu db-roadmap-menu" role="menu" aria-label="同步与高级工具" onClick={(e) => e.stopPropagation()}>
                <div className="db-dropdown-header">建模、分析与自动化</div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); openModelerTab(); }}
                >
                  <span>ER 数据建模画布</span>
                  <LayoutGrid size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeLiveRelationalConn}
                  onClick={() => { setMoreToolsOpen(false); openDocGeneratorModal(); }}
                >
                  <span>生成数据库文档 (.docx/PDF/HTML/MD/XLSX)</span>
                  <BookOpen size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); openBiDashboardTab(); }}
                >
                  <span>BI 图表与仪表板</span>
                  <BarChart3 size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); openAutomationTab(); }}
                >
                  <span>自动化批处理与定时调度</span>
                  <Clock3 size={13} aria-hidden="true" />
                </button>
                <hr />
                <div className="db-dropdown-header">数据同步、造数与运维工具</div>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeRelationalConn}
                  onClick={() => { setMoreToolsOpen(false); openSyncTransferTab('transfer', activeRelationalConn, activeTab?.database, activeTab?.schema); }}
                >
                  <span>数据传输</span>
                  <ArrowRightLeft size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeRelationalConn}
                  onClick={() => { setMoreToolsOpen(false); openSyncTransferTab('schema_sync', activeRelationalConn, activeTab?.database, activeTab?.schema); }}
                >
                  <span>结构同步 (Schema Diff)</span>
                  <GitCompare size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeRelationalConn}
                  onClick={() => { setMoreToolsOpen(false); openSyncTransferTab('data_sync', activeRelationalConn, activeTab?.database, activeTab?.schema); }}
                >
                  <span>数据同步 (Data Diff)</span>
                  <GitCompare size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!activeRelationalConn}
                  onClick={() => { setMoreToolsOpen(false); openDataGenTab(activeRelationalConn, activeTab?.database, activeTab?.schema); }}
                >
                  <span>数据生成（外键拓扑）</span>
                  <Sparkles size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={store.connections.length === 0}
                  onClick={() => { setMoreToolsOpen(false); openMonitorTab(activeConn); }}
                >
                  <span>服务器监控</span>
                  <Activity size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={store.connections.length === 0}
                  onClick={() => { setMoreToolsOpen(false); openUserAdminTab(activeConn); }}
                >
                  <span>用户与权限管理</span>
                  <Users size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={store.connections.length === 0}
                  onClick={() => { setMoreToolsOpen(false); openGlobalSearchTab(); }}
                >
                  <span>全局搜索 (Ctrl+Shift+F)</span>
                  <Search size={13} aria-hidden="true" />
                </button>
                <hr />
                <div className="db-dropdown-header">工作区协同与开放同步</div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); openWorkspaceSyncTab('rdws'); }}
                >
                  <span>加密工作区导入 / 导出 (.rdws)</span>
                  <FileKey2 size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); openWorkspaceSyncTab('ncx'); }}
                >
                  <span>导入 / 导出 Navicat 连接 (.ncx)</span>
                  <Upload size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); openWorkspaceSyncTab('sync'); }}
                >
                  <span>团队协同同步 (Git / WebDAV / S3)</span>
                  <FolderGit2 size={13} aria-hidden="true" />
                </button>
                <hr />
                <div className="db-dropdown-header">安全与快捷键</div>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); setLockSettingsOpen(true); }}
                >
                  <span>应用主密码与自动锁屏设置</span>
                  <Shield size={13} aria-hidden="true" />
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => { setMoreToolsOpen(false); setShortcutsOpen(true); }}
                >
                  <span>自定义快捷键设置</span>
                  <Keyboard size={13} aria-hidden="true" />
                </button>
              </div>
            )}
          </div>
        </div>

        <div className="db-toolbar-group">
          {activeConn && (
            <span className="db-safety-pill" title={`${activeConn.name} · ${DB_ENV_META[activeConn.envTag].label}环境`}>
              <span
                className="db-conn-color-dot"
                style={activeConnAccent ? { backgroundColor: activeConnAccent } : undefined}
                aria-hidden="true"
              />
              {activeConn.readOnly ? <Lock size={12} aria-hidden="true" /> : <Shield size={12} aria-hidden="true" />}
              <span>{activeConn.readOnly ? '只读保护' : activeConn.safeMode ? '安全模式' : '自由模式'}</span>
              <Badge tone={DB_ENV_META[activeConn.envTag].badgeTone}>{DB_ENV_META[activeConn.envTag].label}</Badge>
            </span>
          )}
          <button
            type="button"
            className={`db-tb-btn${store.splitMode === 'split-h' ? ' is-active' : ''}`}
            title="切换单屏 / 左右分屏"
            onClick={() => store.toggleSplitMode()}
          >
            <Columns2 size={14} aria-hidden="true" /><span>{store.splitMode === 'split-h' ? '左右分屏' : '单屏'}</span>
          </button>
          <button
            type="button"
            className={`db-tb-btn${store.bottomDockOpen ? ' is-active' : ''}`}
            title={`显隐底部日志/历史/任务/事务面板 (${shortcutBindings.toggle_bottom_dock})`}
            onClick={() => store.toggleBottomDock()}
          >
            <PanelBottom size={14} aria-hidden="true" />
            {uncommittedSessions.length > 0 && <span className="db-tx-dot" title={`${uncommittedSessions.length} 个未提交事务`} />}
          </button>
          <button
            type="button"
            className={`db-tb-btn${store.rightInspectorOpen ? ' is-active' : ''}`}
            title={`显隐右侧对象信息面板 (${shortcutBindings.toggle_right_inspector})`}
            aria-label="显隐右侧对象信息面板"
            aria-pressed={store.rightInspectorOpen}
            onClick={() => store.toggleRightInspector()}
          >
            <PanelRight size={14} aria-hidden="true" /><span>信息</span>
          </button>
          {lockStatus.configured && (
            <button
              type="button"
              className="db-tb-btn"
              aria-label="立即锁屏"
              title={`立即锁屏 (${shortcutBindings.lock_workspace})`}
              onClick={() => void handleTriggerLock()}
            >
              <Lock size={14} aria-hidden="true" /><span>锁屏</span>
            </button>
          )}
          <button
            type="button"
            className={`db-tb-btn${lockStatus.configured ? ' is-active' : ''}`}
            aria-label="锁屏设置"
            title={lockStatus.configured
              ? `主密码保护已启用${lockStatus.idleTimeoutMin > 0 ? ` · 闲置 ${lockStatus.idleTimeoutMin} 分钟自动锁屏` : ''}`
              : '配置应用主密码与闲置自动锁定'}
            onClick={() => setLockSettingsOpen(true)}
          >
            <Shield size={14} aria-hidden="true" /><span>锁屏设置</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            aria-label="自定义快捷键"
            title="自定义快捷键与速查表"
            onClick={() => setShortcutsOpen(true)}
          >
            <Keyboard size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => setPaletteOpen(true)}
            title={`打开命令面板 (${shortcutBindings.command_palette})`}
          >
            <Command size={14} aria-hidden="true" /><span>命令面板</span><kbd>{shortcutBindings.command_palette}</kbd>
          </button>
        </div>
      </header>

      {globalError && (
        <div className="db-global-alert">
          <Notice tone="error">{globalError}</Notice>
          <button type="button" className="rd-icon" aria-label="关闭错误提示" onClick={() => setGlobalError('')}><X size={14} aria-hidden="true" /></button>
        </div>
      )}

      {/* 2. Body: Sidebar + Splitter + Central Tab Workspace & Bottom Dock + Right Info Inspector */}
      <div className="db-body">
        {store.sidebarOpen && (
          <>
            <DbExplorerSidebar
              width={store.sidebarWidth}
              hosts={hosts}
              groups={store.groups}
              connections={store.connections}
              sessions={store.sessions}
              connSessionMap={store.connSessionMap}
              favorites={store.favorites}
              savedQueries={store.savedQueries}
              profiles={store.profiles}
              models={store.models}
              biDashboards={store.biDashboards}
              automationBatches={store.automationBatches}
              backupsByConn={store.backupsByConn}
              remoteSyncStatus={store.remoteSyncStatus}
              sidebarTab={store.sidebarTab}
              inspectorOpen={store.inspectorOpen}
              searchQuery={store.searchQuery}
              onlineOnly={store.onlineOnly}
              hostFilterId={store.hostFilterId}
              expandedNodes={store.expandedNodes}
              treeObjects={store.treeObjects}
              treeLoading={store.treeLoading}
              selectedNode={store.selectedNode}
              inspectedObject={store.inspectedObject}
              onSidebarTab={store.setSidebarTab}
              onSearchQuery={store.setSearchQuery}
              onOnlineOnly={store.setOnlineOnly}
              onClearHostFilter={() => store.setHostFilterId(undefined)}
              onRefreshAll={() => void loadWorkspaceBootstrap()}
              onCollapseAll={store.collapseAllNodes}
              onToggleInspector={store.toggleInspector}
              onToggleNode={(key) => store.toggleNodeExpanded(key)}
              onSelectNode={store.setSelectedNode}
              onConnect={connectConnection}
              onDisconnect={disconnectConnection}
              onLoadChildren={loadChildren}
              onLoadEsIndices={loadEsIndices}
              onLoadBackups={loadBackups}
              onInspectTable={handleInspectTable}
              onOpenOverview={openOverviewTab}
              onOpenTable={openTableTab}
              onOpenDesigner={openDesignerTab}
              onOpenDependencies={(conn, ok, name, database, schema) => setDepsModal({
                connection: conn,
                sessionId: store.connSessionMap[conn.id],
                database,
                schema,
                objectKind: ok,
                objectName: name,
              })}
              onMaintainObject={handleMaintainObject}
              onRunRoutine={(conn, kind, name, database, schema) => setRoutineRunnerModal({
                connection: conn,
                database,
                schema,
                kind,
                name,
              })}
              onCreateMongoCollection={(conn, database) => {
                openMongoTab(conn, database, undefined, 'documents');
                setMongoCreateCollReq({ connectionId: conn.id, database, nonce: jumpNonce.current++ });
              }}
              onCreateOracleObject={(conn, kind, database, schema) => setOracleObjectModal({
                connection: conn,
                sessionId: store.connSessionMap[conn.id],
                database,
                schema,
                kind,
              })}
              onOpenMongo={openMongoTab}
              onOpenRedisDb={(conn, redisDb, subMode) => openRedisTab(conn, redisDb, undefined, subMode)}
              onOpenEs={openEsTab}
              onOpenNewQuery={openNewQueryTab}
              onOpenConsole={openConsoleTab}
              onOpenImportWizard={(conn, database, schema, table) => setImportModal({ connectionId: conn.id, database, schema, table })}
              onOpenExportWizard={(conn, database, schema, table) => setExportModal({ connectionId: conn.id, database, schema, table })}
              onOpenBackupRestore={(conn, database, tab, restoreMode, backupId) => setBackupModal({
                connectionId: conn.id,
                database,
                initialTab: tab ?? 'backup',
                initialRestoreMode: restoreMode,
                initialBackupId: backupId,
              })}
              onDeleteBackup={handleDeleteBackup}
              onOpenRemoteSqliteSync={(conn, action) => setRemoteSqliteModal({ connection: conn, action })}
              onOpenSyncTransfer={(mode, conn, database, schema, tables) => openSyncTransferTab(mode, conn, database, schema, tables)}
              onOpenDataGen={(conn, database, schema, tables) => openDataGenTab(conn, database, schema, tables)}
              onOpenMonitor={(conn) => openMonitorTab(conn)}
              onOpenUserAdmin={(conn) => openUserAdminTab(conn)}
              onOpenGlobalSearch={(connIds) => openGlobalSearchTab(connIds)}
              onOpenModeler={openModelerTab}
              onOpenDocGenerator={(conn, database, schema, tables) => openDocGeneratorModal({
                connectionId: conn.id,
                database: database ?? conn.databaseName,
                schema,
                tables,
              })}
              onOpenBiDashboard={openBiDashboardTab}
              onOpenAutomation={openAutomationTab}
              onOpenWorkspaceSync={openWorkspaceSyncTab}
              onRunProfile={handleRunProfile}
              onDeleteProfile={handleDeleteProfile}
              onEditConnection={(conn) => setConnModalState({ existing: conn })}
              onDuplicateConnection={(conn) => {
                const draft = connectionToDraft(conn);
                delete draft.id;
                draft.name = `${conn.name} (副本)`;
                setConnModalState({ draft });
              }}
              onToggleReadOnly={(conn) => void handleToggleReadOnly(conn)}
              onDeleteConnection={(conn) => setDeleteConnTarget(conn)}
              onCreateDatabase={(conn) => setCreateDbTarget(conn)}
              onSetConnectionColor={(conn, color) => void handleSetConnectionColor(conn, color)}
              onMoveConnectionToFolder={(conn) => setMoveFolderTarget(conn)}
              onRefreshConnection={(conn) => void handleRefreshConnection(conn)}
              onCreateGroup={() => setGroupModal({})}
              onEditGroup={(group) => setGroupModal({ existing: group })}
              onDeleteGroup={(group) => setDeleteGroupTarget(group)}
              onDeleteSavedQuery={(id) => {
                void api.call('db.query.saved.delete', { id }).then(() => api.call('db.query.saved.list', {})).then((list) => useDbStore.getState().setSavedQueries(list ?? [])).catch(() => {});
              }}
              onAddFavorite={(conn, kind, name, database, schema) => void handleAddFavorite(conn, kind, name, database, schema)}
              onDeleteFavorite={(id) => void handleDeleteFavorite(id)}
              onOpenFavorite={handleOpenFavorite}
              onObjectAction={(kind, conn, objectKind, name, database, schema) => setObjectModal({
                kind,
                connectionId: conn.id,
                sessionId: store.connSessionMap[conn.id],
                database,
                schema,
                objectKind,
                name,
              })}
              onSqlJob={(mode, conn, database) => setSqlJobModal({ mode, connectionId: conn.id, database })}
              onOpenHostTerminal={onOpenHostTerminal}
              onOpenHostFiles={onOpenHostFiles}
              onFocusHostOverview={onFocusHostOverview}
            />
            <div
              className="db-v-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整对象树宽度"
              onPointerDown={startSidebarResize}
            />
          </>
        )}

        <div className="db-main-column">
          {/* 3. Central Multi-Tab Workspace */}
          <div className="db-tabs-area">
            {store.tabs.length > 0 && (
              <div className="db-tabbar" role="tablist" aria-label="数据库工作区标签">
                {store.tabs.map((tab) => {
                  const isActivePrimary = store.activeTabId === tab.id;
                  const isActiveSecondary = store.splitMode === 'split-h' && store.secondaryTabId === tab.id;
                  const conn = store.connections.find((c) => c.id === tab.connectionId);
                  const connColor = getConnectionAccentColor(conn);
                  return (
                    <div
                      key={tab.id}
                      role="tab"
                      aria-selected={isActivePrimary || isActiveSecondary}
                      className={`db-tab${isActivePrimary ? ' is-active' : ''}${isActiveSecondary ? ' is-secondary' : ''}${connColor ? ' has-conn-accent' : ''}`}
                      style={connColor ? { borderTopColor: connColor } : undefined}
                      onClick={() => store.activateTab(tab.id)}
                      onAuxClick={(e: ReactMouseEvent) => {
                        if (e.button === 1 && !tab.pinned) {
                          e.preventDefault();
                          store.closeTab(tab.id);
                        }
                      }}
                      onContextMenu={(e) => {
                        e.preventDefault();
                        setTabContextMenu({ x: Math.min(e.clientX, window.innerWidth - 200), y: Math.min(e.clientY, window.innerHeight - 220), tabId: tab.id });
                      }}
                    >
                      {connColor && (
                        <span
                          className="db-tab-color-dot"
                          style={{ backgroundColor: connColor }}
                          aria-hidden="true"
                        />
                      )}
                      {tab.pinned && <Pin size={11} aria-hidden="true" className="db-pin-icon" />}
                      {renderTabIcon(tab)}
                      <span className="db-tab-title" title={tab.title}>{tab.title}</span>
                      {'dirty' in tab && tab.dirty && <span className="db-tab-dirty" aria-label="未保存">•</span>}
                      <button
                        type="button"
                        className="db-tab-detach"
                        title="在独立窗口中打开"
                        aria-label={`在独立窗口中打开 ${tab.title}`}
                        onClick={(e) => { e.stopPropagation(); void handleDetachTab(tab); }}
                      >
                        <ExternalLink size={11} aria-hidden="true" />
                      </button>
                      {!tab.pinned && (
                        <button
                          type="button"
                          className="db-tab-close"
                          aria-label={`关闭标签 ${tab.title}`}
                          onClick={(e) => { e.stopPropagation(); store.closeTab(tab.id); }}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            <div className={`db-panes-split${store.splitMode === 'split-h' ? ' is-split' : ''}`}>
              <div
                className={`db-pane-slot${store.focusedPane === 'primary' ? ' is-focused' : ''}`}
                onClick={() => store.setFocusedPane('primary')}
              >
                {renderTabContent(activeTab)}
              </div>
              {store.splitMode === 'split-h' && (
                <div
                  className={`db-pane-slot db-pane-secondary${store.focusedPane === 'secondary' ? ' is-focused' : ''}`}
                  onClick={() => store.setFocusedPane('secondary')}
                >
                  {secondaryTab ? renderTabContent(secondaryTab) : (
                    <div className="db-pad">
                      <EmptyState icon={<Columns2 size={20} />} title="右侧分屏暂无标签">
                        右键任意标签页选择「移至右侧分屏」，或在此侧选中标签对照查看。
                      </EmptyState>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 4. Collapsible Bottom Dock */}
          {store.bottomDockOpen && (
            <div
              className="db-h-splitter"
              role="separator"
              aria-orientation="horizontal"
              aria-label="调整底部面板高度"
              onPointerDown={startDockResize}
            />
          )}

          <section
            className={`db-bottom-dock${store.bottomDockOpen ? ' is-open' : ''}`}
            style={store.bottomDockOpen ? { height: store.bottomDockHeight } : undefined}
            aria-label="底部诊断与任务面板"
          >
            <div className="db-dock-header">
              <div className="db-dock-tabs" role="tablist" aria-label="底部面板页签">
                {([
                  ['messages', '消息与日志', store.messages.length, Terminal],
                  ['history', '查询历史', store.history.length, History],
                  ['jobs', '数据库后台任务', store.jobs.filter(isActive).length, ListTodo],
                  ['transactions', '事务与连接诊断', uncommittedSessions.length, Activity],
                ] as const).map(([id, label, count, Icon]) => (
                  <button
                    key={id}
                    type="button"
                    role="tab"
                    aria-selected={store.bottomDockOpen && store.bottomTab === id}
                    className={`db-dock-tab${store.bottomDockOpen && store.bottomTab === id ? ' is-active' : ''}`}
                    onClick={() => {
                      if (store.bottomDockOpen && store.bottomTab === id) store.setBottomDockOpen(false);
                      else {
                        store.setBottomTab(id);
                        if (id === 'history') void refreshHistory();
                      }
                    }}
                  >
                    <Icon size={13} aria-hidden="true" />
                    <span>{label}</span>
                    {count > 0 && <span className={`db-dock-badge${id === 'transactions' ? ' is-warn' : ''}`}>{count}</span>}
                  </button>
                ))}
              </div>
              <button
                type="button"
                className="db-icon-btn"
                aria-label={store.bottomDockOpen ? '收起底部面板' : '展开底部面板'}
                onClick={() => store.toggleBottomDock()}
              >
                {store.bottomDockOpen ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
              </button>
            </div>

            {store.bottomDockOpen && (
              <div className="db-dock-body">
                {store.bottomTab === 'messages' && (
                  <div className="db-dock-messages">
                    <div className="db-dock-subbar">
                      <span>共 {store.messages.length} 条记录</span>
                      <button type="button" className="db-tb-btn" onClick={store.clearMessages}>清空消息</button>
                    </div>
                    {store.messages.length === 0 ? (
                      <p className="db-muted-pad">暂无消息与执行日志。</p>
                    ) : (
                      <ul className="db-msg-list">
                        {store.messages.map((m) => (
                          <li key={m.id} className={`is-${m.level}`}>
                            <time>{timeLabel(m.at)}</time>
                            <strong>[{m.source}]</strong>
                            <span>{m.text}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                )}

                {store.bottomTab === 'history' && (
                  <div className="db-dock-history">
                    <div className="db-dock-subbar">
                      <form className="db-dock-search" onSubmit={(e) => { e.preventDefault(); void refreshHistory(historySearch); }}>
                        <label className="rd-search db-inline-search">
                          <Search size={13} aria-hidden="true" />
                          <input
                            aria-label="检索查询历史"
                            placeholder="检索 SQL 或连接名…"
                            value={historySearch}
                            onChange={(e) => setHistorySearch(e.currentTarget.value)}
                          />
                        </label>
                        <button type="submit" className="db-tb-btn">搜索</button>
                      </form>
                      <button type="button" className="db-tb-btn" onClick={() => void refreshHistory()}>刷新</button>
                    </div>
                    {store.history.length === 0 ? (
                      <p className="db-muted-pad">暂无查询历史记录。</p>
                    ) : (
                      <table className="db-mini-table">
                        <thead>
                          <tr><th>时间</th><th>连接</th><th>SQL 摘要</th><th>状态</th><th>耗时</th><th>操作</th></tr>
                        </thead>
                        <tbody>
                          {store.history.map((item) => (
                            <tr key={item.id}>
                              <td>{timeLabel(item.executedAt)}</td>
                              <td>{item.connectionName}</td>
                              <td><code className="db-sql-preview">{item.sqlPreview}</code></td>
                              <td><Badge tone={item.status === 'succeeded' ? 'good' : item.status === 'failed' ? 'error' : 'neutral'}>{item.status}</Badge></td>
                              <td>{item.elapsedMs} ms</td>
                              <td>
                                <button
                                  type="button"
                                  className="db-tb-btn is-primary"
                                  onClick={() => backfillHistorySql(item.sqlPreview, item.connectionId, item.databaseName)}
                                >
                                  回填编辑器
                                </button>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}

                {store.bottomTab === 'jobs' && (
                  <div className="db-dock-jobs">
                    <div className="db-dock-subbar">
                      <span>数据库持久化后台任务（共 {store.jobs.length} 项）</span>
                      <button
                        type="button"
                        className="db-tb-btn"
                        onClick={() => void api.call('db.job.list', { limit: 100 }).then((list) => useDbStore.getState().setJobs(list ?? [])).catch(() => {})}
                      >
                        刷新任务
                      </button>
                    </div>
                    {store.jobs.length === 0 ? (
                      <p className="db-muted-pad">暂无数据库后台任务（转储 SQL 或运行 SQL 文件时将在此显示实时进度）。</p>
                    ) : (
                      <table className="db-mini-table">
                        <thead><tr><th>任务类型</th><th>状态</th><th>进度</th><th>说明</th><th>更新时间</th><th>操作</th></tr></thead>
                        <tbody>
                          {store.jobs.map((job) => {
                            const stLabel = taskLabels[job.state];
                            const running = isActive(job);
                            return (
                              <tr key={job.id}>
                                <td>{dbJobKindLabels[job.kind] ?? job.kind}</td>
                                <td><Badge tone={stLabel.tone}>{stLabel.label}</Badge></td>
                                <td>{percent(job.percent)}%</td>
                                <td>{job.message || job.stage}</td>
                                <td>{timeLabel(job.updatedAt)}</td>
                                <td>
                                  <div className="db-toolbar-group">
                                    {onDbJobSelect && (
                                      <button type="button" className="db-tb-btn" onClick={() => onDbJobSelect(job.id)}>日志</button>
                                    )}
                                    {running && (
                                      <button
                                        type="button"
                                        className="db-tb-btn is-danger"
                                        onClick={() => void api.call('db.job.cancel', { jobId: job.id }).catch((e) => setGlobalError(faultText(e)))}
                                      >
                                        <Square size={11} aria-hidden="true" />停止
                                      </button>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}

                {store.bottomTab === 'transactions' && (
                  <div className="db-dock-tx">
                    <div className="db-dock-subbar">
                      <span>活跃会话：{activeSessions.length} · 未提交事务：{uncommittedSessions.length}</span>
                      <button
                        type="button"
                        className="db-tb-btn"
                        onClick={() => void api.call('db.session.list', {}).then((list) => useDbStore.getState().setSessions(list ?? [])).catch(() => {})}
                      >
                        刷新会话
                      </button>
                    </div>
                    {activeSessions.length === 0 ? (
                      <p className="db-muted-pad">当前没有活跃的数据库会话。</p>
                    ) : (
                      <table className="db-mini-table">
                        <thead><tr><th>连接</th><th>当前库</th><th>状态</th><th>事务</th><th>操作</th></tr></thead>
                        <tbody>
                          {activeSessions.map((sess) => (
                            <tr key={sess.sessionId} className={sess.inTransaction ? 'is-dirty' : undefined}>
                              <td>{sess.connectionName} ({getEngineMeta(sess.engine).shortLabel})</td>
                              <td><code>{sess.databaseName || '默认'}</code></td>
                              <td><Badge tone={sess.state === 'connected' ? 'good' : 'info'}>{sess.state}</Badge></td>
                              <td>
                                {sess.inTransaction ? (
                                  <Badge tone="warn"><AlertTriangle size={11} aria-hidden="true" />未提交事务</Badge>
                                ) : (
                                  <Badge tone="neutral">自动提交</Badge>
                                )}
                              </td>
                              <td>
                                <div className="db-toolbar-group">
                                  {sess.inTransaction && (
                                    <>
                                      <button type="button" className="db-tb-btn is-good" onClick={() => void handleTxSessionAction(sess.sessionId, 'commit')}>
                                        提交 (COMMIT)
                                      </button>
                                      <button type="button" className="db-tb-btn is-danger" onClick={() => void handleTxSessionAction(sess.sessionId, 'rollback')}>
                                        <RotateCcw size={12} aria-hidden="true" />回滚 (ROLLBACK)
                                      </button>
                                    </>
                                  )}
                                  <button type="button" className="db-tb-btn" onClick={() => void handleTxSessionAction(sess.sessionId, 'close')}>
                                    关闭会话
                                  </button>
                                </div>
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
        </div>

        {store.rightInspectorOpen && (
          <>
            <div
              className="db-v-splitter"
              role="separator"
              aria-orientation="vertical"
              aria-label="调整对象信息面板宽度"
              onPointerDown={startRightInspectorResize}
            />
            <DbInfoInspector
              api={api}
              width={store.rightInspectorWidth}
              connection={inspectorConn}
              session={inspectorSession}
              selectedNode={store.selectedNode}
              objectSummary={inspectorObjectSummary}
              inspectedObject={store.inspectedObject}
              linkedHost={inspectorLinkedHost}
              onClose={() => store.setRightInspectorOpen(false)}
              onEnsureSession={ensureSession}
              onOpenTable={openTableTab}
              onOpenDesigner={(conn, kind, name, database, schema) => openDesignerTab(conn, kind, name, database, schema, false)}
              onOpenQueryWithSql={(conn, database, schema, sql) => openNewQueryTab(conn, database, schema, sql)}
              onOpenHostTerminal={onOpenHostTerminal}
              onOpenHostFiles={onOpenHostFiles}
              onFocusHostOverview={onFocusHostOverview}
            />
          </>
        )}
      </div>

      {/* Tab Context Menu */}
      {tabContextMenu && (() => {
        const target = store.tabs.find((t) => t.id === tabContextMenu.tabId);
        if (!target) return null;
        return (
          <div
            className="db-context-menu"
            role="menu"
            aria-label="标签页操作菜单"
            style={{ left: tabContextMenu.x, top: tabContextMenu.y }}
            onClick={(e) => e.stopPropagation()}
          >
            <button type="button" role="menuitem" onClick={() => { store.togglePinTab(target.id); setTabContextMenu(undefined); }}>
              <Pin size={13} aria-hidden="true" />{target.pinned ? '取消固定标签' : '固定标签'}
            </button>
            <button type="button" role="menuitem" onClick={() => { store.moveTabToSecondary(target.id); setTabContextMenu(undefined); }}>
              <Columns2 size={13} aria-hidden="true" />移至右侧分屏
            </button>
            <button type="button" role="menuitem" onClick={() => { setTabContextMenu(undefined); void handleDetachTab(target); }}>
              <ExternalLink size={13} aria-hidden="true" />在独立窗口中打开
            </button>
            <hr />
            <button type="button" role="menuitem" onClick={() => { store.closeOtherTabs(target.id); setTabContextMenu(undefined); }}>关闭其他标签</button>
            <button type="button" role="menuitem" onClick={() => { store.closeRightTabs(target.id); setTabContextMenu(undefined); }}>关闭右侧标签</button>
            <button type="button" role="menuitem" onClick={() => { store.closeAllTabs(); setTabContextMenu(undefined); }}>关闭全部标签</button>
          </div>
        );
      })()}

      {/* Modals */}
      {connModalState && (
        <ConnectionModal
          api={api}
          hosts={hosts}
          groups={store.groups}
          existing={connModalState.existing}
          initialDraft={connModalState.draft}
          initialWarnings={connModalState.warnings}
          onEditHost={onEditHost}
          onCancel={() => setConnModalState(undefined)}
          onSaved={(saved) => {
            useDbStore.getState().upsertConnection(saved);
            onConnectionsChange?.(useDbStore.getState().connections);
            useDbStore.getState().pushMessage('success', saved.name, '已保存数据库连接');
            setConnModalState(undefined);
            void connectConnection(saved);
          }}
        />
      )}

      {discoverHost && (
        <DiscoverDbModal
          api={api}
          host={discoverHost}
          onCancel={() => setDiscoverHost(undefined)}
          onOpenExisting={(connectionId) => {
            setDiscoverHost(undefined);
            const found = useDbStore.getState().connections.find((c) => c.id === connectionId);
            if (found) void connectConnection(found);
          }}
          onCreateFromDraft={(draft, warnings) => {
            setDiscoverHost(undefined);
            setConnModalState({ draft, warnings });
          }}
        />
      )}

      {groupModal && (
        <GroupModal
          api={api}
          existing={groupModal.existing}
          groups={store.groups}
          onCancel={() => setGroupModal(undefined)}
          onSaved={() => {
            setGroupModal(undefined);
            void api.call('db.group.list', {}).then((g) => useDbStore.getState().setGroups(g ?? [])).catch(() => {});
          }}
        />
      )}

      {createDbTarget && (
        <CreateDatabaseModal
          api={api}
          connection={createDbTarget}
          sessionId={store.connSessionMap[createDbTarget.id]}
          onCancel={() => setCreateDbTarget(undefined)}
          onCreated={(dbName) => {
            const target = createDbTarget;
            setCreateDbTarget(undefined);
            useDbStore.getState().pushMessage('success', target.name, `已创建数据库「${dbName}」`);
            void handleRefreshConnection(target);
          }}
        />
      )}

      {moveFolderTarget && (
        <MoveToFolderModal
          api={api}
          connection={moveFolderTarget}
          groups={store.groups}
          connections={store.connections}
          onCancel={() => setMoveFolderTarget(undefined)}
          onGroupsChanged={async () => {
            const nextGroups = await api.call('db.group.list', {});
            useDbStore.getState().setGroups(nextGroups ?? []);
          }}
          onMoved={async (groupId) => {
            const target = moveFolderTarget;
            await handleMoveConnectionToFolder(target, groupId);
            setMoveFolderTarget(undefined);
          }}
        />
      )}

      {deleteGroupTarget && (
        <Modal
          title={`删除文件夹 · ${deleteGroupTarget.name}`}
          description="仅删除文件夹本身，文件夹内的连接不会被删除，将自动移回根目录。"
          onDismiss={() => setDeleteGroupTarget(undefined)}
          busy={deleteGroupBusy}
        >
          <div className="rd-dialog-body">
            <dl className="review-data">
              <div><dt>文件夹名称</dt><dd>{deleteGroupTarget.name}</dd></div>
              <div>
                <dt>包含连接数</dt>
                <dd>{store.connections.filter((c) => c.groupId === deleteGroupTarget.id).length} 个</dd>
              </div>
            </dl>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={deleteGroupBusy} onClick={() => setDeleteGroupTarget(undefined)}>取消</button>
            <button type="button" className="rd-button danger" disabled={deleteGroupBusy} onClick={() => void handleDeleteGroup()}>
              {deleteGroupBusy ? <Spinner /> : <Trash2 size={14} aria-hidden="true" />}确认删除
            </button>
          </footer>
        </Modal>
      )}

      {sqlJobModal && (
        <SqlJobModal
          api={api}
          mode={sqlJobModal.mode}
          connections={store.connections}
          hosts={hosts}
          defaultConnectionId={sqlJobModal.connectionId}
          defaultDatabase={sqlJobModal.database}
          initialToken={sqlJobModal.initialToken}
          initialPickedName={sqlJobModal.initialPickedName}
          onCancel={() => setSqlJobModal(undefined)}
          onStarted={(jobId, job) => {
            setSqlJobModal(undefined);
            if (job) useDbStore.getState().upsertJob(job);
            useDbStore.getState().setBottomTab('jobs');
            useDbStore.getState().pushMessage('info', '后台任务', `已启动任务 ${jobId}`);
          }}
        />
      )}

      {objectModal && (
        <ObjectActionModal
          api={api}
          action={objectModal}
          onCancel={() => setObjectModal(undefined)}
          onCompleted={(msg) => {
            const conn = store.connections.find((c) => c.id === objectModal.connectionId);
            const db = objectModal.database;
            const sc = objectModal.schema;
            const ok = objectModal.kind === 'truncate' ? 'table' : objectModal.objectKind;
            setObjectModal(undefined);
            useDbStore.getState().pushMessage('success', conn?.name ?? '对象操作', msg);
            if (conn) void loadChildren(conn, db, sc, ok);
          }}
        />
      )}

      {importModal && (
        <ImportWizardModal
          api={api}
          connections={store.connections}
          defaultConnectionId={importModal.connectionId}
          defaultDatabase={importModal.database}
          defaultSchema={importModal.schema}
          defaultTable={importModal.table}
          initialProfile={importModal.initialProfile}
          onProfilesChanged={refreshProfiles}
          onCancel={() => setImportModal(undefined)}
          onStarted={(jobId, job) => {
            setImportModal(undefined);
            if (job) useDbStore.getState().upsertJob(job);
            useDbStore.getState().setBottomTab('jobs');
            useDbStore.getState().pushMessage('info', '导入向导', `已启动数据导入任务 ${jobId}`);
          }}
        />
      )}

      {exportModal && (
        <ExportWizardModal
          api={api}
          connections={store.connections}
          defaultConnectionId={exportModal.connectionId}
          defaultDatabase={exportModal.database}
          defaultSchema={exportModal.schema}
          defaultTable={exportModal.table}
          initialProfile={exportModal.initialProfile}
          onProfilesChanged={refreshProfiles}
          onCancel={() => setExportModal(undefined)}
          onStarted={(jobId, job) => {
            setExportModal(undefined);
            if (job) useDbStore.getState().upsertJob(job);
            useDbStore.getState().setBottomTab('jobs');
            useDbStore.getState().pushMessage('info', '导出向导', `已启动数据导出任务 ${jobId}`);
          }}
        />
      )}

      {backupModal && (
        <BackupRestoreModal
          api={api}
          connections={store.connections}
          hosts={hosts}
          defaultConnectionId={backupModal.connectionId}
          defaultDatabase={backupModal.database}
          initialTab={backupModal.initialTab}
          initialRestoreMode={backupModal.initialRestoreMode}
          initialBackupId={backupModal.initialBackupId}
          initialProfile={backupModal.initialProfile}
          onProfilesChanged={refreshProfiles}
          onBackupsChanged={(cid, db) => {
            const c = store.connections.find((x) => x.id === cid);
            if (c) void loadBackups(c, db);
          }}
          onCancel={() => setBackupModal(undefined)}
          onStarted={(jobId, job) => {
            setBackupModal(undefined);
            if (job) useDbStore.getState().upsertJob(job);
            useDbStore.getState().setBottomTab('jobs');
            useDbStore.getState().pushMessage('info', '备份与还原', `已启动后台任务 ${jobId}`);
          }}
        />
      )}

      {depsModal && (
        <DependenciesModal
          api={api}
          connectionId={depsModal.connection.id}
          sessionId={depsModal.sessionId}
          database={depsModal.database}
          schema={depsModal.schema}
          objectKind={depsModal.objectKind}
          objectName={depsModal.objectName}
          onJumpToObject={(edge) => handleJumpDependency(depsModal.connection, depsModal.database, depsModal.schema, edge)}
          onCancel={() => setDepsModal(undefined)}
        />
      )}

      {remoteSqliteModal && (
        <RemoteSqliteSyncModal
          api={api}
          connection={remoteSqliteModal.connection}
          host={hosts.find((h) => h.id === (remoteSqliteModal.connection.sshHostId || remoteSqliteModal.connection.sourceHostId))}
          initialAction={remoteSqliteModal.action}
          onSynced={(res) => {
            useDbStore.getState().setRemoteSyncStatus(remoteSqliteModal.connection.id, res);
            useDbStore.getState().pushMessage('success', remoteSqliteModal.connection.name, `远端 SQLite 同步完成：${res.remotePath}`);
          }}
          onCancel={() => setRemoteSqliteModal(undefined)}
        />
      )}

      {batchModal && (
        <BatchOverviewActionModal
          api={api}
          action={batchModal}
          onCancel={() => setBatchModal(undefined)}
          onCompleted={(summaryText) => {
            const { connection, database, schema, objectKind } = batchModal;
            setBatchModal(undefined);
            useDbStore.getState().pushMessage('success', connection.name, summaryText);
            void loadChildren(connection, database, schema, objectKind);
          }}
          onJobStarted={(jobId, job) => {
            setBatchModal(undefined);
            if (job) useDbStore.getState().upsertJob(job);
            useDbStore.getState().setBottomTab('jobs');
            useDbStore.getState().pushMessage('info', '批量转储 SQL', `已启动批量转储任务 ${jobId}`);
          }}
        />
      )}

      {routineRunnerModal && (() => {
        const sid = store.connSessionMap[routineRunnerModal.connection.id];
        const sess = sid ? store.sessions[sid] : undefined;
        return (
          <DbRoutineRunnerModal
            api={api}
            connection={routineRunnerModal.connection}
            session={sess}
            database={routineRunnerModal.database}
            schema={routineRunnerModal.schema}
            kind={routineRunnerModal.kind}
            name={routineRunnerModal.name}
            onEnsureSession={async (cid, db) => ensureSession(cid ?? routineRunnerModal.connection.id, db ?? routineRunnerModal.database, 'query')}
            onSessionChange={(updated) => useDbStore.getState().upsertSession(updated, false)}
            onClose={() => setRoutineRunnerModal(undefined)}
            onLog={(level, source, text) => useDbStore.getState().pushMessage(level, source, text)}
          />
        );
      })()}

      {oracleObjectModal && (
        <OracleEnterpriseObjectModal
          api={api}
          state={oracleObjectModal}
          onCancel={() => setOracleObjectModal(undefined)}
          onApplied={(summaryText) => {
            const { connection, database, schema, kind } = oracleObjectModal;
            setOracleObjectModal(undefined);
            useDbStore.getState().pushMessage('success', connection.name, summaryText);
            void loadChildren(connection, database, schema, kind);
          }}
        />
      )}

      {docGenModal && (
        <DbDocGeneratorModal
          api={api}
          connections={store.connections}
          defaultConnectionId={docGenModal.connectionId}
          defaultDatabase={docGenModal.database}
          defaultSchema={docGenModal.schema}
          defaultTables={docGenModal.tables}
          onCancel={() => setDocGenModal(undefined)}
          onGenerated={(summary) => {
            useDbStore.getState().pushMessage(
              'success',
              '数据库文档生成',
              `已生成 ${summary.fileName}（${summary.tableCount} 张表 / ${summary.viewCount} 个视图 / ${summary.routineCount} 个例程，${bytesLabel(summary.bytesWritten)}）`,
            );
          }}
        />
      )}

      {deleteConnTarget && (
        <Modal
          title={`删除数据库连接 · ${deleteConnTarget.name}`}
          description="仅删除本机保存的连接配置与凭据引用，不会删除远端数据库服务或数据。"
          onDismiss={() => setDeleteConnTarget(undefined)}
          busy={deleteConnBusy}
        >
          <div className="rd-dialog-body">
            <dl className="review-data">
              <div><dt>连接名称</dt><dd>{deleteConnTarget.name}</dd></div>
              <div><dt>引擎</dt><dd>{getEngineMeta(deleteConnTarget.engine).label}</dd></div>
            </dl>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={deleteConnBusy} onClick={() => setDeleteConnTarget(undefined)}>取消</button>
            <button type="button" className="rd-button danger" disabled={deleteConnBusy} onClick={() => void handleDeleteConnection()}>
              {deleteConnBusy ? <Spinner /> : <Trash2 size={14} aria-hidden="true" />}确认删除
            </button>
          </footer>
        </Modal>
      )}

      {paletteOpen && (
        <CommandPaletteModal
          connections={store.connections}
          hosts={hosts}
          actions={paletteActions}
          onCancel={() => setPaletteOpen(false)}
        />
      )}

      {lockSettingsOpen && (
        <SecurityLockSettingsModal
          api={api}
          status={lockStatus}
          onCancel={() => setLockSettingsOpen(false)}
          onConfigured={(next) => {
            updateLockStatus(next);
            setLockSettingsOpen(false);
            lastActivityAtRef.current = Date.now();
            useDbStore.getState().pushMessage(
              'success',
              '安全锁屏',
              next.configured
                ? `已保存应用主密码保护${next.idleTimeoutMin > 0 ? `（闲置 ${next.idleTimeoutMin} 分钟自动锁屏）` : '（手动锁屏模式）'}。`
                : '已关闭应用主密码保护。',
            );
          }}
          onLockNow={() => {
            setLockSettingsOpen(false);
            void handleTriggerLock();
          }}
        />
      )}

      {shortcutsOpen && (
        <ShortcutsModal
          bindings={shortcutBindings}
          onChangeBindings={setShortcutBindings}
          onCancel={() => setShortcutsOpen(false)}
        />
      )}
    </section>
  );
}

export default DatabaseWorkspace;
