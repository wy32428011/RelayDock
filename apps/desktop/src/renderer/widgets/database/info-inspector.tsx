import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check, Columns3, Copy, Database, Eye, FileCode2, Info, Key, KeyRound,
  Link2, Lock, PenTool, RefreshCw, Server, Shield, Table2, X, Zap,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbDataBrowseResult,
  DbObjectKind,
  DbObjectSummary,
  DbSessionSummary,
  DbTableInspect,
  Host,
} from '@relaydock/protocol';
import { bytesLabel, faultText, timeLabel } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, Notice, Spinner } from '../../ui';
import type { DbDesignerObjectKind, DbTreeSelection } from './types';
import {
  cellDisplaySummary,
  DB_ENV_META,
  DB_OBJECT_KIND_LABELS,
  getConnectionAccentColor,
  getEngineMeta,
  isLobRef,
  suggestConfigPathForEngine,
} from './utils';

export type DbInfoInspectorTab = 'general' | 'ddl' | 'indexes' | 'fks' | 'triggers' | 'preview';

export interface DbInfoInspectorProps {
  api: Bridge;
  width: number;
  connection?: DbConnection;
  session?: DbSessionSummary;
  selectedNode?: DbTreeSelection;
  objectSummary?: DbObjectSummary;
  inspectedObject?: DbTableInspect;
  linkedHost?: Host;
  onClose: () => void;
  onEnsureSession: (
    connectionId: string,
    database?: string,
    purpose?: 'workspace' | 'query' | 'data' | 'console',
  ) => Promise<DbSessionSummary>;
  onOpenTable?: (
    conn: DbConnection,
    database: string | undefined,
    schema: string | undefined,
    name: string,
    kind: 'table' | 'view' | 'materialized_view',
  ) => void;
  onOpenDesigner?: (
    conn: DbConnection,
    kind: DbDesignerObjectKind,
    name?: string,
    database?: string,
    schema?: string,
  ) => void;
  onOpenQueryWithSql?: (
    conn: DbConnection,
    database: string | undefined,
    schema: string | undefined,
    sql: string,
  ) => void;
  onOpenHostTerminal?: (hostId: string) => void;
  onOpenHostFiles?: (hostId: string, configPath?: string) => void;
  onFocusHostOverview?: (hostId: string) => void;
}

const TRANSPORT_LABELS: Record<DbConnection['transportMode'], string> = {
  direct: '直连端口',
  relaydock_host: 'RelayDock 主机 SSH 隧道',
  standalone_ssh: '独立 SSH 跳板机',
  http_tunnel: 'HTTP 隧道',
};

function isDesignableObject(kind: DbObjectKind | undefined): kind is DbDesignerObjectKind {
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

function isTabularKind(kind: DbObjectKind | undefined): kind is 'table' | 'view' | 'materialized_view' {
  return kind === 'table' || kind === 'view' || kind === 'materialized_view';
}

export function DbInfoInspector({
  api,
  width,
  connection,
  session,
  selectedNode,
  objectSummary,
  inspectedObject,
  linkedHost,
  onClose,
  onEnsureSession,
  onOpenTable,
  onOpenDesigner,
  onOpenQueryWithSql,
  onOpenHostTerminal,
  onOpenHostFiles,
  onFocusHostOverview,
}: DbInfoInspectorProps) {
  const [activeTab, setActiveTab] = useState<DbInfoInspectorTab>('general');
  const [localInspect, setLocalInspect] = useState<DbTableInspect>();
  const [inspectLoading, setInspectLoading] = useState(false);
  const [inspectError, setInspectError] = useState('');

  const [ddlText, setDdlText] = useState<string>();
  const [ddlLoading, setDdlLoading] = useState(false);
  const [ddlError, setDdlError] = useState('');
  const [copiedDdl, setCopiedDdl] = useState(false);

  const [previewData, setPreviewData] = useState<DbDataBrowseResult>();
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState('');

  const isObjectSelected = Boolean(
    connection &&
    selectedNode?.nodeType === 'object' &&
    selectedNode.name &&
    selectedNode.kind,
  );
  const objectKind = isObjectSelected ? selectedNode?.kind : undefined;
  const objectName = isObjectSelected ? selectedNode?.name : undefined;
  const objectDatabase = isObjectSelected ? selectedNode?.database : selectedNode?.database;
  const objectSchema = isObjectSelected ? selectedNode?.schema : selectedNode?.schema;

  const canInspectMeta = Boolean(
    isObjectSelected &&
    connection &&
    connection.engine !== 'elasticsearch' &&
    connection.engine !== 'dm' &&
    objectKind !== 'redis_key' &&
    objectKind !== 'redis_db',
  );
  const canPreviewRows = Boolean(
    canInspectMeta &&
    connection &&
    getEngineMeta(connection.engine).isRelational &&
    isTabularKind(objectKind),
  );

  const objectTargetKey = useMemo(() => {
    if (!isObjectSelected || !connection || !objectName || !objectKind) return '';
    return `${connection.id}::${objectDatabase ?? ''}::${objectSchema ?? ''}::${objectKind}::${objectName}`;
  }, [connection, isObjectSelected, objectDatabase, objectKind, objectName, objectSchema]);

  const matchingPropInspect = useMemo(() => {
    if (!inspectedObject || !isObjectSelected || !objectName) return undefined;
    if (inspectedObject.name !== objectName) return undefined;
    if ((inspectedObject.database ?? '') !== (objectDatabase ?? '') && inspectedObject.database && objectDatabase) {
      return undefined;
    }
    return inspectedObject;
  }, [inspectedObject, isObjectSelected, objectDatabase, objectName]);

  const effectiveInspect = localInspect ?? matchingPropInspect;

  // Reset per-object cached tabs when target changes
  useEffect(() => {
    setLocalInspect(matchingPropInspect);
    setInspectError('');
    setDdlText(matchingPropInspect?.ddl);
    setDdlError('');
    setCopiedDdl(false);
    setPreviewData(undefined);
    setPreviewError('');
  }, [objectTargetKey]);

  // Sync incoming inspectedObject prop when it matches the active selection
  useEffect(() => {
    if (matchingPropInspect) {
      setLocalInspect(matchingPropInspect);
      if (matchingPropInspect.ddl) {
        setDdlText((prev) => prev ?? matchingPropInspect.ddl);
      }
    }
  }, [matchingPropInspect]);

  // Load inspectObject when an object is selected and we don't already have it
  const fetchInspect = useCallback(async (force = false) => {
    if (!canInspectMeta || !connection || !objectKind || !objectName) return;
    if (!force && matchingPropInspect) return;
    setInspectLoading(true);
    setInspectError('');
    try {
      const info = await api.call('db.meta.inspectObject', {
        connectionId: connection.id,
        ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
        ...(objectDatabase ? { database: objectDatabase } : {}),
        ...(objectSchema ? { schema: objectSchema } : {}),
        kind: objectKind,
        name: objectName,
      });
      setLocalInspect(info);
      if (info.ddl) setDdlText((prev) => prev ?? info.ddl);
    } catch (cause) {
      setInspectError(faultText(cause));
    } finally {
      setInspectLoading(false);
    }
  }, [api, canInspectMeta, connection, matchingPropInspect, objectDatabase, objectKind, objectName, objectSchema, session?.sessionId]);

  useEffect(() => {
    if (!canInspectMeta || !objectTargetKey) return;
    if (matchingPropInspect) return;
    let live = true;
    setInspectLoading(true);
    setInspectError('');
    api.call('db.meta.inspectObject', {
      connectionId: connection!.id,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      ...(objectDatabase ? { database: objectDatabase } : {}),
      ...(objectSchema ? { schema: objectSchema } : {}),
      kind: objectKind!,
      name: objectName!,
    })
      .then((info) => {
        if (!live) return;
        setLocalInspect(info);
        if (info.ddl) setDdlText((prev) => prev ?? info.ddl);
      })
      .catch((cause) => {
        if (live) setInspectError(faultText(cause));
      })
      .finally(() => {
        if (live) setInspectLoading(false);
      });
    return () => { live = false; };
  }, [api, canInspectMeta, connection, matchingPropInspect, objectDatabase, objectKind, objectName, objectSchema, objectTargetKey, session?.sessionId]);

  // Load DDL lazily when DDL tab is active
  const fetchDdl = useCallback(async () => {
    if (!canInspectMeta || !connection || !objectKind || !objectName) return;
    setDdlLoading(true);
    setDdlError('');
    try {
      const res = await api.call('db.meta.getDDL', {
        connectionId: connection.id,
        ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
        ...(objectDatabase ? { database: objectDatabase } : {}),
        ...(objectSchema ? { schema: objectSchema } : {}),
        kind: objectKind,
        name: objectName,
      });
      setDdlText(res.ddl);
    } catch (cause) {
      setDdlError(faultText(cause));
    } finally {
      setDdlLoading(false);
    }
  }, [api, canInspectMeta, connection, objectDatabase, objectKind, objectName, objectSchema, session?.sessionId]);

  useEffect(() => {
    if (activeTab !== 'ddl' || !canInspectMeta || !objectTargetKey || ddlText !== undefined) return;
    let live = true;
    setDdlLoading(true);
    setDdlError('');
    api.call('db.meta.getDDL', {
      connectionId: connection!.id,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      ...(objectDatabase ? { database: objectDatabase } : {}),
      ...(objectSchema ? { schema: objectSchema } : {}),
      kind: objectKind!,
      name: objectName!,
    })
      .then((res) => {
        if (live) setDdlText(res.ddl);
      })
      .catch((cause) => {
        if (live) setDdlError(faultText(cause));
      })
      .finally(() => {
        if (live) setDdlLoading(false);
      });
    return () => { live = false; };
  }, [activeTab, api, canInspectMeta, connection, ddlText, objectDatabase, objectKind, objectName, objectSchema, objectTargetKey, session?.sessionId]);

  // Load top-10 read-only preview lazily when preview tab is active
  const fetchPreview = useCallback(async () => {
    if (!canPreviewRows || !connection || !objectName) return;
    setPreviewLoading(true);
    setPreviewError('');
    try {
      const activeSession = session && session.state !== 'closed' && session.state !== 'disconnected'
        ? session
        : await onEnsureSession(connection.id, objectDatabase, 'data');
      const res = await api.call('db.data.browse', {
        sessionId: activeSession.sessionId,
        ...(objectDatabase ? { database: objectDatabase } : {}),
        ...(objectSchema ? { schema: objectSchema } : {}),
        table: objectName,
        limit: 10,
        offset: 0,
      });
      setPreviewData(res);
    } catch (cause) {
      setPreviewError(faultText(cause));
    } finally {
      setPreviewLoading(false);
    }
  }, [api, canPreviewRows, connection, objectDatabase, objectName, objectSchema, onEnsureSession, session]);

  useEffect(() => {
    if (activeTab !== 'preview' || !canPreviewRows || !objectTargetKey || previewData !== undefined) return;
    void fetchPreview();
  }, [activeTab, canPreviewRows, fetchPreview, objectTargetKey, previewData]);

  const accentColor = getConnectionAccentColor(connection);
  const envMeta = connection ? DB_ENV_META[connection.envTag] : undefined;
  const engineMeta = connection ? getEngineMeta(connection.engine) : undefined;

  const indexes = effectiveInspect?.indexes ?? [];
  const foreignKeys = effectiveInspect?.foreignKeys ?? [];
  const triggers = effectiveInspect?.triggers ?? [];
  const columns = effectiveInspect?.columns ?? [];

  const titleText = isObjectSelected && objectName
    ? objectName
    : selectedNode?.nodeType === 'database' && selectedNode.database
      ? selectedNode.database
      : selectedNode?.nodeType === 'schema' && selectedNode.schema
        ? selectedNode.schema
        : connection
          ? connection.name
          : '信息面板';

  const subtitleText = isObjectSelected && objectKind
    ? `${DB_OBJECT_KIND_LABELS[objectKind]}${objectDatabase ? ` · ${objectDatabase}` : ''}${objectSchema ? `.${objectSchema}` : ''}`
    : connection && engineMeta
      ? `${engineMeta.label}${envMeta ? ` · ${envMeta.label}环境` : ''}`
      : '未选中连接或对象';

  return (
    <aside
      className="db-info-inspector"
      style={{
        width,
        ...(accentColor ? { borderTop: `3px solid ${accentColor}` } : {}),
      }}
      aria-label="对象信息面板"
    >
      <div className="db-info-inspector-head">
        <div className="db-info-inspector-title">
          <span
            className="db-conn-color-dot"
            style={accentColor ? { backgroundColor: accentColor } : undefined}
            aria-hidden="true"
          />
          <div className="db-info-inspector-heading-text">
            <strong title={titleText}>{titleText}</strong>
            <small title={subtitleText}>{subtitleText}</small>
          </div>
        </div>
        <div className="db-toolbar-group">
          {canInspectMeta && (
            <button
              type="button"
              className="db-icon-btn"
              title="刷新对象信息"
              aria-label="刷新对象信息"
              disabled={inspectLoading || ddlLoading || previewLoading}
              onClick={() => {
                if (activeTab === 'ddl') void fetchDdl();
                else if (activeTab === 'preview') void fetchPreview();
                else void fetchInspect(true);
              }}
            >
              <RefreshCw size={13} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="db-icon-btn"
            title="收起信息面板"
            aria-label="收起信息面板"
            onClick={onClose}
          >
            <X size={14} aria-hidden="true" />
          </button>
        </div>
      </div>

      <div className="db-info-inspector-tabs" role="tablist" aria-label="信息面板页签">
        {([
          ['general', '常规属性', Info, undefined],
          ['ddl', 'DDL', FileCode2, undefined],
          ['indexes', '索引', Key, indexes.length || undefined],
          ['fks', '外键', Link2, foreignKeys.length || undefined],
          ['triggers', '触发器', Zap, triggers.length || undefined],
          ['preview', '数据预览', Eye, undefined],
        ] as const).map(([id, label, Icon, count]) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={activeTab === id}
            className={`db-info-inspector-tab${activeTab === id ? ' is-active' : ''}`}
            onClick={() => setActiveTab(id)}
          >
            <Icon size={12} aria-hidden="true" />
            <span>{label}</span>
            {count !== undefined && <small className="db-info-tab-count">{count}</small>}
          </button>
        ))}
      </div>

      <div className="db-info-inspector-body">
        {!connection ? (
          <div className="db-tree-placeholder">
            <Database size={20} aria-hidden="true" />
            <strong>Navicat 对象信息面板</strong>
            <p>在左侧对象树或概览工作台中选中连接、库、表或对象，即可在此即时查看常规属性、DDL、索引、外键、触发器与前 10 行数据预览。</p>
          </div>
        ) : activeTab === 'general' ? (
          <div className="db-info-section">
            {inspectLoading && <p className="rd-loading"><Spinner />正在读取对象元信息…</p>}
            {inspectError && <Notice tone="error">{inspectError}</Notice>}

            {isObjectSelected && objectKind && objectName ? (
              <>
                <div className="db-info-quick-actions">
                  {canPreviewRows && onOpenTable && (
                    <button
                      type="button"
                      className="db-tb-btn is-primary"
                      onClick={() => onOpenTable(connection, objectDatabase, objectSchema, objectName, objectKind as 'table' | 'view' | 'materialized_view')}
                    >
                      <Table2 size={12} aria-hidden="true" />打开数据
                    </button>
                  )}
                  {isDesignableObject(objectKind) && connection.engine !== 'mongodb' && onOpenDesigner && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => onOpenDesigner(connection, objectKind, objectName, objectDatabase, objectSchema)}
                    >
                      <PenTool size={12} aria-hidden="true" />设计
                    </button>
                  )}
                  <button type="button" className="db-tb-btn" onClick={() => setActiveTab('ddl')}>
                    <FileCode2 size={12} aria-hidden="true" />查看 DDL
                  </button>
                </div>

                <dl className="db-info-kv-list">
                  <div><dt>名称</dt><dd><code>{objectName}</code></dd></div>
                  <div><dt>类型</dt><dd>{DB_OBJECT_KIND_LABELS[objectKind]}</dd></div>
                  <div>
                    <dt>连接与环境</dt>
                    <dd>
                      <span className="db-conn-color-dot" style={accentColor ? { backgroundColor: accentColor } : undefined} />
                      <span>{connection.name}</span>
                      {envMeta && <Badge tone={envMeta.badgeTone}>{envMeta.label}</Badge>}
                    </dd>
                  </div>
                  {objectDatabase && <div><dt>数据库</dt><dd><code>{objectDatabase}</code></dd></div>}
                  {objectSchema && <div><dt>模式 (Schema)</dt><dd><code>{objectSchema}</code></dd></div>}
                  {(effectiveInspect?.storageEngine || objectSummary?.engine) && (
                    <div><dt>存储引擎</dt><dd>{effectiveInspect?.storageEngine || objectSummary?.engine}</dd></div>
                  )}
                  {effectiveInspect?.charset && <div><dt>字符集</dt><dd><code>{effectiveInspect.charset}</code></dd></div>}
                  {(effectiveInspect?.collation || objectSummary?.collation) && (
                    <div><dt>排序规则</dt><dd><code>{effectiveInspect?.collation || objectSummary?.collation}</code></dd></div>
                  )}
                  {(effectiveInspect?.rowCountEstimate ?? objectSummary?.rowCountEstimate) !== undefined && (
                    <div><dt>估算行数</dt><dd><code>{(effectiveInspect?.rowCountEstimate ?? objectSummary?.rowCountEstimate ?? 0).toLocaleString('zh-CN')}</code></dd></div>
                  )}
                  {(effectiveInspect?.dataBytes ?? objectSummary?.dataBytes) !== undefined && (
                    <div><dt>数据大小</dt><dd>{bytesLabel(effectiveInspect?.dataBytes ?? objectSummary?.dataBytes ?? 0)}</dd></div>
                  )}
                  {(effectiveInspect?.indexBytes ?? objectSummary?.indexBytes) !== undefined && (
                    <div><dt>索引大小</dt><dd>{bytesLabel(effectiveInspect?.indexBytes ?? objectSummary?.indexBytes ?? 0)}</dd></div>
                  )}
                  {effectiveInspect?.autoIncrement !== undefined && (
                    <div><dt>自增起始</dt><dd><code>{effectiveInspect.autoIncrement}</code></dd></div>
                  )}
                  {objectSummary?.createdAt && (
                    <div><dt>创建时间</dt><dd>{timeLabel(objectSummary.createdAt)}</dd></div>
                  )}
                  {objectSummary?.updatedAt && (
                    <div><dt>修改时间</dt><dd>{timeLabel(objectSummary.updatedAt)}</dd></div>
                  )}
                  {(effectiveInspect?.comment || objectSummary?.comment) && (
                    <div><dt>备注</dt><dd>{effectiveInspect?.comment || objectSummary?.comment}</dd></div>
                  )}
                  {effectiveInspect && (
                    <div>
                      <dt>结构统计</dt>
                      <dd>{columns.length} 列 · {indexes.length} 索引 · {foreignKeys.length} 外键 · {triggers.length} 触发器</dd>
                    </div>
                  )}
                  {effectiveInspect?.view && (
                    <>
                      {effectiveInspect.view.algorithm && <div><dt>视图算法</dt><dd>{effectiveInspect.view.algorithm}</dd></div>}
                      {effectiveInspect.view.security && <div><dt>视图安全</dt><dd>{effectiveInspect.view.security}</dd></div>}
                      {effectiveInspect.view.checkOption && <div><dt>检查选项</dt><dd>{effectiveInspect.view.checkOption}</dd></div>}
                    </>
                  )}
                  {effectiveInspect?.routine && (
                    <>
                      {effectiveInspect.routine.language && <div><dt>语言</dt><dd>{effectiveInspect.routine.language}</dd></div>}
                      {effectiveInspect.routine.returnType && <div><dt>返回类型</dt><dd><code>{effectiveInspect.routine.returnType}</code></dd></div>}
                      {effectiveInspect.routine.security && <div><dt>安全上下文</dt><dd>{effectiveInspect.routine.security}</dd></div>}
                      {effectiveInspect.routine.params && (
                        <div><dt>参数数量</dt><dd>{effectiveInspect.routine.params.length} 个</dd></div>
                      )}
                    </>
                  )}
                  {effectiveInspect?.event && (
                    <>
                      <div><dt>调度计划</dt><dd><code>{effectiveInspect.event.schedule}</code></dd></div>
                      {effectiveInspect.event.status && <div><dt>状态</dt><dd><Badge tone="info">{effectiveInspect.event.status}</Badge></dd></div>}
                    </>
                  )}
                  {effectiveInspect?.sequence && (
                    <>
                      {effectiveInspect.sequence.dataType && <div><dt>数据类型</dt><dd><code>{effectiveInspect.sequence.dataType}</code></dd></div>}
                      {effectiveInspect.sequence.startWith !== undefined && <div><dt>起始值</dt><dd><code>{effectiveInspect.sequence.startWith}</code></dd></div>}
                      {effectiveInspect.sequence.incrementBy !== undefined && <div><dt>步长</dt><dd><code>{effectiveInspect.sequence.incrementBy}</code></dd></div>}
                    </>
                  )}
                </dl>

                {columns.length > 0 && (
                  <div className="db-info-subblock">
                    <div className="db-info-subhead">
                      <Columns3 size={12} aria-hidden="true" />
                      <span>字段速览 ({columns.length})</span>
                    </div>
                    <ul className="db-info-col-list">
                      {columns.slice(0, 40).map((col) => (
                        <li key={col.name}>
                          <span className="db-info-col-name">
                            {col.primaryKey && <KeyRound size={11} aria-hidden="true" className="db-pk-icon" />}
                            <span>{col.name}</span>
                          </span>
                          <code className="db-info-col-type">{col.type}</code>
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </>
            ) : (
              <dl className="db-info-kv-list">
                <div><dt>连接名称</dt><dd><strong>{connection.name}</strong></dd></div>
                <div><dt>数据库引擎</dt><dd>{engineMeta?.label ?? connection.engine}</dd></div>
                <div>
                  <dt>环境与色标</dt>
                  <dd>
                    <span className="db-conn-color-dot" style={accentColor ? { backgroundColor: accentColor } : undefined} />
                    {envMeta && <Badge tone={envMeta.badgeTone}>{envMeta.label}环境</Badge>}
                    {connection.readOnly && <Badge tone="warn"><Lock size={10} aria-hidden="true" />只读</Badge>}
                    {connection.safeMode && <Badge tone="info"><Shield size={10} aria-hidden="true" />安全护栏</Badge>}
                  </dd>
                </div>
                <div>
                  <dt>目标地址</dt>
                  <dd>
                    <code>
                      {connection.engine === 'sqlite'
                        ? (connection.remoteFilePath || connection.fileName || '本机 SQLite')
                        : `${connection.host}:${connection.port}`}
                    </code>
                  </dd>
                </div>
                {connection.username && <div><dt>登录用户</dt><dd><code>{connection.username}</code></dd></div>}
                <div><dt>网络传输</dt><dd>{TRANSPORT_LABELS[connection.transportMode]}</dd></div>
                <div><dt>TLS / SSL</dt><dd><code>{connection.tls?.mode ?? connection.tlsMode}</code></dd></div>
                {connection.proxy?.enabled && (
                  <div>
                    <dt>独立代理</dt>
                    <dd>
                      <code>{connection.proxy.scheme}://{connection.proxy.host}:{connection.proxy.port}</code>
                      {connection.proxy.hasPassword && <Badge tone="good">含凭据</Badge>}
                    </dd>
                  </div>
                )}
                {connection.cloudPreset && <div><dt>云预设</dt><dd><Badge tone="info">{connection.cloudPreset}</Badge></dd></div>}
                {connection.hideSystemDatabases && <div><dt>系统库过滤</dt><dd><Badge tone="neutral">已隐藏系统库</Badge></dd></div>}
                {connection.options?.databaseWhitelist && connection.options.databaseWhitelist.length > 0 && (
                  <div><dt>库白名单</dt><dd>{connection.options.databaseWhitelist.join(', ')}</dd></div>
                )}
                {connection.options?.databaseBlacklist && connection.options.databaseBlacklist.length > 0 && (
                  <div><dt>库黑名单</dt><dd>{connection.options.databaseBlacklist.join(', ')}</dd></div>
                )}
                {selectedNode?.database && <div><dt>当前数据库</dt><dd><code>{selectedNode.database}</code></dd></div>}
                {selectedNode?.schema && <div><dt>当前模式</dt><dd><code>{selectedNode.schema}</code></dd></div>}
                {connection.lastConnectedAt && <div><dt>上次连接</dt><dd>{timeLabel(connection.lastConnectedAt)}</dd></div>}
                {linkedHost && (
                  <div className="db-info-kv-stack">
                    <dt><Server size={12} aria-hidden="true" />关联 RelayDock 主机</dt>
                    <dd>
                      <span>{linkedHost.name} ({linkedHost.address})</span>
                      <div className="db-inspector-links">
                        {onOpenHostTerminal && (
                          <button type="button" className="db-inline-link" onClick={() => onOpenHostTerminal(linkedHost.id)}>打开终端</button>
                        )}
                        {onOpenHostFiles && (
                          <button
                            type="button"
                            className="db-inline-link"
                            onClick={() => onOpenHostFiles(linkedHost.id, suggestConfigPathForEngine(connection.engine, linkedHost.os))}
                          >
                            编辑配置
                          </button>
                        )}
                        {onFocusHostOverview && (
                          <button type="button" className="db-inline-link" onClick={() => onFocusHostOverview(linkedHost.id)}>查看组件</button>
                        )}
                      </div>
                    </dd>
                  </div>
                )}
              </dl>
            )}
          </div>
        ) : activeTab === 'ddl' ? (
          <div className="db-info-section">
            {!canInspectMeta ? (
              <p className="db-muted-pad">请先选中支持 DDL 导出的表、视图、函数、过程或触发器。</p>
            ) : (
              <>
                <div className="db-info-section-bar">
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={!ddlText}
                    onClick={() => {
                      void writeClipboardText(api, ddlText ?? '').then(() => {
                        setCopiedDdl(true);
                        window.setTimeout(() => setCopiedDdl(false), 1500);
                      });
                    }}
                  >
                    {copiedDdl ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    {copiedDdl ? '已复制 DDL' : '复制 DDL'}
                  </button>
                  {ddlText && onOpenQueryWithSql && getEngineMeta(connection.engine).isRelational && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => onOpenQueryWithSql(connection, objectDatabase, objectSchema, ddlText)}
                    >
                      <FileCode2 size={12} aria-hidden="true" />在编辑器打开
                    </button>
                  )}
                </div>
                {ddlLoading && <p className="rd-loading"><Spinner />正在加载 DDL…</p>}
                {ddlError && <Notice tone="error">{ddlError}</Notice>}
                {!ddlLoading && !ddlError && (
                  <pre className="db-info-ddl-pre">{ddlText || '-- （暂无可用 DDL 定义）'}</pre>
                )}
              </>
            )}
          </div>
        ) : activeTab === 'indexes' ? (
          <div className="db-info-section">
            {!canInspectMeta ? (
              <p className="db-muted-pad">请先选中具体表或物化视图查看索引信息。</p>
            ) : inspectLoading ? (
              <p className="rd-loading"><Spinner />正在读取索引定义…</p>
            ) : indexes.length === 0 ? (
              <p className="db-muted-pad">当前对象暂无索引定义。</p>
            ) : (
              <ul className="db-info-card-list">
                {indexes.map((idx) => (
                  <li key={idx.name} className="db-info-card-item">
                    <div className="db-info-card-head">
                      <strong>{idx.name}</strong>
                      <div className="db-toolbar-group">
                        {idx.primary && <Badge tone="warn">PRIMARY</Badge>}
                        {idx.unique && !idx.primary && <Badge tone="info">UNIQUE</Badge>}
                        {idx.method && <Badge tone="neutral">{idx.method}</Badge>}
                      </div>
                    </div>
                    <div className="db-info-card-meta">
                      <span>列：<code>{idx.columns.join(', ')}</code></span>
                      {idx.whereClause && <span>条件：<code>{idx.whereClause}</code></span>}
                      {idx.comment && <span>备注：{idx.comment}</span>}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : activeTab === 'fks' ? (
          <div className="db-info-section">
            {!canInspectMeta ? (
              <p className="db-muted-pad">请先选中数据表查看外键关系。</p>
            ) : inspectLoading ? (
              <p className="rd-loading"><Spinner />正在读取外键定义…</p>
            ) : foreignKeys.length === 0 ? (
              <p className="db-muted-pad">当前对象暂无外键约束。</p>
            ) : (
              <ul className="db-info-card-list">
                {foreignKeys.map((fk) => (
                  <li key={fk.name} className="db-info-card-item">
                    <div className="db-info-card-head">
                      <strong>{fk.name}</strong>
                      {onOpenTable && (
                        <button
                          type="button"
                          className="db-inline-link"
                          onClick={() => onOpenTable(connection, fk.refDatabase ?? objectDatabase, fk.refSchema ?? objectSchema, fk.refTable, 'table')}
                        >
                          打开 {fk.refTable}
                        </button>
                      )}
                    </div>
                    <div className="db-info-card-meta">
                      <span><code>{fk.columns.join(', ')}</code> → <code>{fk.refTable}({fk.refColumns.join(', ')})</code></span>
                      {(fk.onUpdate || fk.onDelete) && (
                        <span>
                          {fk.onUpdate ? `ON UPDATE ${fk.onUpdate}` : ''}
                          {fk.onUpdate && fk.onDelete ? ' · ' : ''}
                          {fk.onDelete ? `ON DELETE ${fk.onDelete}` : ''}
                        </span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : activeTab === 'triggers' ? (
          <div className="db-info-section">
            {!canInspectMeta ? (
              <p className="db-muted-pad">请先选中数据表查看关联触发器。</p>
            ) : inspectLoading ? (
              <p className="rd-loading"><Spinner />正在读取触发器…</p>
            ) : triggers.length === 0 ? (
              <p className="db-muted-pad">当前对象暂无触发器。</p>
            ) : (
              <ul className="db-info-card-list">
                {triggers.map((trg) => (
                  <li key={trg.name} className="db-info-card-item">
                    <div className="db-info-card-head">
                      <strong>{trg.name}</strong>
                      <div className="db-toolbar-group">
                        <Badge tone="info">{trg.timing} {trg.event}</Badge>
                        {trg.enabled !== undefined && (
                          <Badge tone={trg.enabled ? 'good' : 'neutral'}>{trg.enabled ? '启用' : '停用'}</Badge>
                        )}
                      </div>
                    </div>
                    {trg.statement && <pre className="db-info-ddl-pre">{trg.statement}</pre>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        ) : (
          <div className="db-info-section">
            {!canPreviewRows || !objectName ? (
              <p className="db-muted-pad">数据预览仅适用于关系型数据库的表、视图或物化视图。</p>
            ) : (
              <>
                <div className="db-info-section-bar">
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={previewLoading}
                    onClick={() => void fetchPreview()}
                  >
                    {previewLoading ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}
                    {previewData ? '刷新前 10 行' : '加载前 10 行预览'}
                  </button>
                  {onOpenTable && objectKind && isTabularKind(objectKind) && (
                    <button
                      type="button"
                      className="db-tb-btn is-primary"
                      onClick={() => onOpenTable(connection, objectDatabase, objectSchema, objectName, objectKind)}
                    >
                      <Table2 size={12} aria-hidden="true" />打开完整网格
                    </button>
                  )}
                </div>
                {previewLoading && <p className="rd-loading"><Spinner />正在读取前 10 行只读数据预览…</p>}
                {previewError && <Notice tone="error">{previewError}</Notice>}
                {previewData && !previewLoading && (
                  <>
                    <div className="db-info-preview-meta">
                      <span>已预览 {previewData.rows.length} 行（只读前 10 行）</span>
                      <span>{previewData.elapsedMs} ms</span>
                    </div>
                    {previewData.rows.length === 0 ? (
                      <p className="db-muted-pad">当前表暂无数据行。</p>
                    ) : (
                      <div className="db-info-preview-scroll">
                        <table className="db-mini-table db-info-preview-table">
                          <thead>
                            <tr>
                              {previewData.columns.map((col) => (
                                <th key={col.name}>{col.name}</th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {previewData.rows.slice(0, 10).map((row, rIdx) => (
                              <tr key={rIdx}>
                                {previewData.columns.map((col, cIdx) => {
                                  const val = row[cIdx];
                                  return (
                                    <td key={col.name} title={cellDisplaySummary(val)}>
                                      {val === null || val === undefined ? (
                                        <span className="db-null-tag">NULL</span>
                                      ) : isLobRef(val) ? (
                                        <span className="db-lob-tag">{cellDisplaySummary(val)}</span>
                                      ) : (
                                        cellDisplaySummary(val)
                                      )}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </aside>
  );
}
