import { useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle, Check, Command, Container, Copy, Database, Download, FileCode2,
  FolderPlus, Keyboard, Play, Radar, RotateCcw, Search, Server, Trash2, Upload,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbConnectionDraft,
  DbDiscoveredDatabase,
  DbGroup,
  DbJobSummary,
  DbObjectKind,
  Host,
} from '@relaydock/protocol';
import { endpoint, faultText, requestKey } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  DB_SHORTCUT_ACTIONS,
  findShortcutConflicts,
  formatKeyCombo,
  getShortcutConflictMap,
  isValidShortcutCombo,
  loadShortcuts,
  resetShortcuts,
  saveShortcuts,
  type DbShortcutActionId,
  type DbShortcutBindings,
} from './shortcuts';
import { DB_OBJECT_KIND_LABELS, getEngineMeta, sanitizeDefaultFileName } from './utils';

export function DiscoverDbModal({
  api,
  host,
  onCancel,
  onOpenExisting,
  onCreateFromDraft,
}: {
  api: Bridge;
  host: Host;
  onCancel: () => void;
  onOpenExisting: (connectionId: string) => void;
  onCreateFromDraft: (draft: DbConnectionDraft, warnings?: string[]) => void;
}) {
  const [includeDocker, setIncludeDocker] = useState(true);
  const [loading, setLoading] = useState(true);
  const [items, setItems] = useState<DbDiscoveredDatabase[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError('');
    api.call('db.connection.discoverHost', { hostId: host.id, includeDocker })
      .then((res) => {
        if (!live) return;
        setItems(res.items ?? []);
        setWarnings(res.warnings ?? []);
      })
      .catch((cause) => {
        if (live) setError(faultText(cause));
      })
      .finally(() => {
        if (live) setLoading(false);
      });
    return () => { live = false; };
  }, [api, host.id, includeDocker, revision]);

  return (
    <Modal
      title={`发现主机数据库 · ${host.name}`}
      description={`只读扫描 ${endpoint(host)} 已安装的目录数据库组件与运行中的 Docker 数据库容器，支持一键复用主机 SSH 隧道建连。`}
      onDismiss={onCancel}
      className="db-discover-modal"
    >
      <div className="rd-dialog-body">
        <div className="db-discover-toolbar">
          <label className="rd-check">
            <input
              type="checkbox"
              checked={includeDocker}
              disabled={loading}
              onChange={(e) => setIncludeDocker(e.currentTarget.checked)}
            />
            包含 Docker 运行中的数据库容器
          </label>
          <button type="button" className="rd-button" disabled={loading} onClick={() => setRevision((v) => v + 1)}>
            {loading ? <Spinner /> : <Radar size={14} aria-hidden="true" />}重新扫描
          </button>
        </div>

        {warnings.length > 0 && <Notice tone="warn">{warnings.join('；')}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
        {loading && <p className="rd-loading" role="status"><Spinner />正在扫描目标主机上的数据库服务…</p>}

        {!loading && !error && items.length === 0 && (
          <EmptyState icon={<Database size={20} />} title="未发现数据库服务">
            当前主机未检测到已安装目录数据库或运行中的数据库容器；您也可以手动新建连接并复用此主机 SSH 隧道。
          </EmptyState>
        )}

        {!loading && items.length > 0 && (
          <ul className="db-discover-list">
            {items.map((item) => {
              const meta = getEngineMeta(item.engine);
              const sourceLabel = item.source === 'docker_container'
                ? `Docker 容器${item.containerName ? ` · ${item.containerName}` : ''}`
                : item.source === 'catalog_app'
                  ? '已安装组件'
                  : '监听端口';
              return (
                <li key={item.id} className="db-discover-item">
                  <div className="db-discover-info">
                    <div className="db-discover-title">
                      {item.source === 'docker_container'
                        ? <Container size={16} aria-hidden="true" />
                        : <Database size={16} aria-hidden="true" />}
                      <strong>{item.name}</strong>
                      <Badge tone="info">{meta.shortLabel}</Badge>
                      <Badge tone={item.running ? 'good' : 'warn'}>{item.running ? '运行中' : '未运行'}</Badge>
                    </div>
                    <div className="db-discover-meta">
                      <span>{sourceLabel}</span>
                      <code>{item.host}:{item.port}</code>
                      {item.version && <code>v{item.version}</code>}
                      {item.bindAddress && <span>绑定 <code>{item.bindAddress}</code></span>}
                      {item.allowRemoteEffective === false && <Badge tone="warn">仅回环监听 · 推荐 SSH 隧道</Badge>}
                    </div>
                  </div>
                  <div className="rd-actions">
                    {item.existingConnectionId ? (
                      <button
                        type="button"
                        className="rd-button subtle-accent"
                        onClick={() => onOpenExisting(item.existingConnectionId!)}
                      >
                        打开已有连接
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="rd-button primary"
                        onClick={() => onCreateFromDraft(item.suggestedDraft, warnings)}
                      >
                        SSH 隧道建连
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" data-focus-initial onClick={onCancel}>关闭</button>
      </footer>
    </Modal>
  );
}

export function SqlJobModal({
  api,
  mode,
  connections,
  hosts,
  defaultConnectionId,
  defaultDatabase,
  initialToken,
  initialPickedName,
  onCancel,
  onStarted,
}: {
  api: Bridge;
  mode: 'dump_sql' | 'run_sql_file';
  connections: DbConnection[];
  hosts: Host[];
  defaultConnectionId?: string;
  defaultDatabase?: string;
  initialToken?: string;
  initialPickedName?: string;
  onCancel: () => void;
  onStarted: (jobId: string, job?: DbJobSummary) => void;
}) {
  const [connectionId, setConnectionId] = useState(defaultConnectionId ?? connections[0]?.id ?? '');
  const [databaseName, setDatabaseName] = useState(defaultDatabase ?? '');
  const [executionLocation, setExecutionLocation] = useState<'local' | 'remote_host'>('local');
  const [remoteHostId, setRemoteHostId] = useState(hosts[0]?.id ?? '');
  const [remotePath, setRemotePath] = useState('');
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [token, setToken] = useState(initialToken ?? '');
  const [pickedName, setPickedName] = useState(initialPickedName ?? '');
  const [includeData, setIncludeData] = useState(true);
  const [includeViews, setIncludeViews] = useState(true);
  const [includeRoutines, setIncludeRoutines] = useState(true);
  const [includeTriggers, setIncludeTriggers] = useState(true);
  const [includeEvents, setIncludeEvents] = useState(true);
  const [includeSequences, setIncludeSequences] = useState(true);
  const [continueOnError, setContinueOnError] = useState(false);
  const [validation, setValidation] = useState<{ ok: boolean; summary: string; warnings?: string[]; destructive?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const selectedConn = connections.find((c) => c.id === connectionId);
  const isDump = mode === 'dump_sql';

  useEffect(() => {
    if (selectedConn?.sshHostId && !remoteHostId) {
      setRemoteHostId(selectedConn.sshHostId);
    }
  }, [selectedConn?.sshHostId, remoteHostId]);

  async function pickFile() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: isDump ? 'dbSqlSave' : 'dbSqlOpen',
        ...(isDump ? { defaultName: sanitizeDefaultFileName(databaseName || selectedConn?.name, '.sql', 'dump') } : {}),
      });
      if (picked) {
        setToken(picked.token);
        setPickedName(picked.name);
        setValidation(undefined);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function buildSpec() {
    return {
      kind: mode,
      requestKey: requestKey(),
      ...(isDump ? { sourceConnectionId: connectionId } : { targetConnectionId: connectionId }),
      ...(databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
      executionLocation,
      ...(executionLocation === 'local'
        ? (isDump ? { outputToken: token } : { sourceToken: token })
        : { remoteHostId, remotePath: remotePath.trim(), overwriteConfirmed }),
      ...(isDump
        ? {
            options: {
              includeData,
              includeViews,
              includeRoutines,
              includeTriggers,
              includeEvents,
              includeSequences,
            },
            backupOptions: {
              includeData,
              includeViews,
              includeRoutines,
              includeTriggers,
              includeEvents,
              includeSequences,
            },
          }
        : { continueOnError }),
      confirmed: true,
    };
  }

  async function runValidate() {
    if (!connectionId) {
      setError('请选择目标数据库连接。');
      return;
    }
    if (executionLocation === 'local' && !token) {
      setError(isDump ? '请先选择本机保存路径。' : '请先选择要执行的 .sql 文件。');
      return;
    }
    if (executionLocation === 'remote_host' && (!remoteHostId || !remotePath.trim())) {
      setError('请选择远端主机并填写绝对路径。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const result = await api.call('db.job.validate', buildSpec());
      setValidation(result);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runStart(event: FormEvent) {
    event.preventDefault();
    if (!connectionId) {
      setError('请选择目标数据库连接。');
      return;
    }
    if (executionLocation === 'local' && !token) {
      setError(isDump ? '请先选择本机保存路径。' : '请先选择要执行的 .sql 文件。');
      return;
    }
    if (executionLocation === 'remote_host' && (!remoteHostId || !remotePath.trim())) {
      setError('请选择远端主机并填写绝对路径。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await api.call('db.job.start', buildSpec());
      onStarted(res.jobId, res.job);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title={isDump ? '转储 SQL 文件' : '运行 SQL 文件'}
      description={isDump
        ? '通过持久化后台任务流式导出表结构、数据及视图/例程/触发器/事件/序列为 .sql 文件，支持进度追踪、取消与日志复查。'
        : '通过持久化后台任务流式分句执行超大 .sql 脚本，避免占用主线程与内存溢出。'}
      onDismiss={onCancel}
      busy={busy}
      className="db-job-modal"
    >
      <div className="rd-dialog-body">
        <form id="db-sql-job-form" className="rd-form" onSubmit={(e) => void runStart(e)}>
          <div className="rd-fields">
            <label>
              目标数据库连接
              <select value={connectionId} disabled={busy} onChange={(e) => { setConnectionId(e.currentTarget.value); setValidation(undefined); }}>
                {connections.map((conn) => (
                  <option key={conn.id} value={conn.id}>{conn.name} ({getEngineMeta(conn.engine).shortLabel})</option>
                ))}
              </select>
            </label>
            <label>
              目标数据库（可选）
              <input
                value={databaseName}
                placeholder={selectedConn?.databaseName || '使用连接默认库'}
                disabled={busy}
                onChange={(e) => { setDatabaseName(e.currentTarget.value); setValidation(undefined); }}
              />
            </label>
          </div>

          <label>
            文件读写位置
            <select value={executionLocation} disabled={busy} onChange={(e) => { setExecutionLocation(e.currentTarget.value as 'local' | 'remote_host'); setValidation(undefined); }}>
              <option value="local">本机工作站文件（经系统文件对话框授权）</option>
              {hosts.length > 0 && <option value="remote_host">远端 RelayDock 主机直读/直写</option>}
            </select>
          </label>

          {executionLocation === 'local' ? (
            <div className="key-picker">
              <button type="button" className="rd-button" disabled={busy} onClick={() => void pickFile()}>
                {isDump ? <Download size={15} aria-hidden="true" /> : <Upload size={15} aria-hidden="true" />}
                {isDump ? '选择保存位置 (.sql)' : '选择 .sql 文件'}
              </button>
              <span>{pickedName || '尚未选择本机文件'}</span>
            </div>
          ) : (
            <div className="rd-fields">
              <label>
                远端主机
                <select value={remoteHostId} disabled={busy} onChange={(e) => setRemoteHostId(e.currentTarget.value)}>
                  {hosts.map((h) => <option key={h.id} value={h.id}>{h.name} ({endpoint(h)})</option>)}
                </select>
              </label>
              <label>
                远端路径
                <input value={remotePath} placeholder="/tmp/backup.sql" disabled={busy} onChange={(e) => setRemotePath(e.currentTarget.value)} />
              </label>
              {isDump && (
                <label className="rd-check db-span-2">
                  <input type="checkbox" checked={overwriteConfirmed} disabled={busy} onChange={(e) => setOverwriteConfirmed(e.currentTarget.checked)} />
                  允许覆盖远端同名文件
                </label>
              )}
            </div>
          )}

          {isDump ? (
            <div className="db-subform">
              <label className="rd-check">
                <input type="checkbox" checked={includeData} disabled={busy} onChange={(e) => setIncludeData(e.currentTarget.checked)} />
                同时转储表结构与数据（取消勾选则仅转储 DDL 结构）
              </label>
              <span className="db-field-label">全对象转储范围</span>
              <div className="db-inline-checks">
                <label className="rd-check">
                  <input type="checkbox" aria-label="转储包含视图" checked={includeViews} disabled={busy} onChange={(e) => setIncludeViews(e.currentTarget.checked)} />
                  视图 (Views)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="转储包含函数与存储过程" checked={includeRoutines} disabled={busy} onChange={(e) => setIncludeRoutines(e.currentTarget.checked)} />
                  函数与存储过程 (Routines)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="转储包含触发器" checked={includeTriggers} disabled={busy} onChange={(e) => setIncludeTriggers(e.currentTarget.checked)} />
                  触发器 (Triggers)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="转储包含事件" checked={includeEvents} disabled={busy} onChange={(e) => setIncludeEvents(e.currentTarget.checked)} />
                  事件 (Events)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="转储包含序列" checked={includeSequences} disabled={busy} onChange={(e) => setIncludeSequences(e.currentTarget.checked)} />
                  序列 (Sequences)
                </label>
              </div>
            </div>
          ) : (
            <label className="rd-check">
              <input type="checkbox" checked={continueOnError} disabled={busy} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
              遇单句错误继续执行后续语句
            </label>
          )}

          {selectedConn?.readOnly && !isDump && (
            <Notice tone="warn">当前连接处于只读模式，写入类 SQL 语句将被后端安全拦截。</Notice>
          )}
          {selectedConn?.envTag === 'prod' && !isDump && (
            <Notice tone="warn">当前目标为生产环境连接，请务必先执行「预检」，核对脚本后再开始运行。</Notice>
          )}
        </form>

        {validation && (
          <Notice tone={validation.ok ? (validation.destructive ? 'warn' : 'good') : 'error'}>
            <div>
              <strong>{validation.summary}</strong>
              {validation.warnings && validation.warnings.length > 0 && <p>{validation.warnings.join('；')}</p>}
            </div>
          </Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" className="rd-button" disabled={busy} onClick={() => void runValidate()}>
          {busy ? <Spinner /> : <FileCode2 size={14} aria-hidden="true" />}预检
        </button>
        <button type="submit" form="db-sql-job-form" className={`rd-button ${!isDump && selectedConn?.envTag === 'prod' ? 'danger' : 'primary'}`} disabled={busy}>
          {busy ? <Spinner /> : <Play size={14} aria-hidden="true" />}
          {isDump ? '开始转储' : '开始运行 SQL'}
        </button>
      </footer>
    </Modal>
  );
}

export function GroupModal({
  api,
  existing,
  groups,
  onCancel,
  onSaved,
}: {
  api: Bridge;
  existing?: DbGroup;
  groups: DbGroup[];
  onCancel: () => void;
  onSaved: () => void;
}) {
  const [name, setName] = useState(existing?.name ?? '');
  const [parentId, setParentId] = useState(existing?.parentId ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError('');
    try {
      await api.call('db.group.save', {
        ...(existing?.id ? { id: existing.id } : {}),
        name: name.trim(),
        ...(parentId ? { parentId } : {}),
      });
      onSaved();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title={existing ? '编辑连接分组' : '新建连接分组'} onDismiss={onCancel} busy={busy}>
      <div className="rd-dialog-body">
        <form id="db-group-form" className="rd-form" onSubmit={(e) => void save(e)}>
          <label>
            分组名称
            <input data-focus-initial required maxLength={128} value={name} placeholder="如：生产集群 / 测试库" onChange={(e) => setName(e.currentTarget.value)} />
          </label>
          <label>
            上级分组（可选）
            <select value={parentId} onChange={(e) => setParentId(e.currentTarget.value)}>
              <option value="">顶级分组</option>
              {groups.filter((g) => g.id !== existing?.id).map((g) => (
                <option key={g.id} value={g.id}>{g.name}</option>
              ))}
            </select>
          </label>
        </form>
        {error && <Notice tone="error">{error}</Notice>}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="submit" form="db-group-form" className="rd-button primary" disabled={busy || !name.trim()}>
          {busy ? <Spinner /> : <FolderPlus size={14} aria-hidden="true" />}保存分组
        </button>
      </footer>
    </Modal>
  );
}

export type ObjectModalAction =
  | { kind: 'ddl'; connectionId: string; sessionId?: string; database?: string; schema?: string; objectKind: DbObjectKind; name: string }
  | { kind: 'rename'; connectionId: string; sessionId?: string; database?: string; schema?: string; objectKind: DbObjectKind; name: string }
  | { kind: 'truncate'; connectionId: string; sessionId?: string; database?: string; schema?: string; name: string }
  | { kind: 'drop'; connectionId: string; sessionId?: string; database?: string; schema?: string; objectKind: DbObjectKind; name: string };

export function ObjectActionModal({
  api,
  action,
  onCancel,
  onCompleted,
}: {
  api: Bridge;
  action: ObjectModalAction;
  onCancel: () => void;
  onCompleted: (summary: string) => void;
}) {
  const [ddl, setDdl] = useState('');
  const [loadingDdl, setLoadingDdl] = useState(action.kind === 'ddl');
  const [copied, setCopied] = useState(false);
  const [newName, setNewName] = useState(action.name);
  const [confirmInput, setConfirmInput] = useState('');
  const [cascade, setCascade] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (action.kind !== 'ddl') return;
    let live = true;
    setLoadingDdl(true);
    api.call('db.meta.getDDL', {
      connectionId: action.connectionId,
      ...(action.sessionId ? { sessionId: action.sessionId } : {}),
      ...(action.database ? { database: action.database } : {}),
      ...(action.schema ? { schema: action.schema } : {}),
      kind: action.objectKind,
      name: action.name,
    })
      .then((res) => { if (live) setDdl(res.ddl); })
      .catch((cause) => { if (live) setError(faultText(cause)); })
      .finally(() => { if (live) setLoadingDdl(false); });
    return () => { live = false; };
  }, [api, action]);

  async function copyDdl() {
    if (!ddl) return;
    try {
      await writeClipboardText(api, ddl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function execute() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (action.kind === 'rename') {
        if (!newName.trim() || newName.trim() === action.name) {
          setError('请输入与原名称不同的新名称。');
          setBusy(false);
          return;
        }
        await api.call('db.meta.renameObject', {
          connectionId: action.connectionId,
          ...(action.sessionId ? { sessionId: action.sessionId } : {}),
          ...(action.database ? { database: action.database } : {}),
          ...(action.schema ? { schema: action.schema } : {}),
          kind: action.objectKind,
          name: action.name,
          newName: newName.trim(),
          confirmed: true,
        });
        onCompleted(`已将 ${action.name} 重命名为 ${newName.trim()}。`);
      } else if (action.kind === 'truncate') {
        await api.call('db.meta.truncateTable', {
          connectionId: action.connectionId,
          ...(action.sessionId ? { sessionId: action.sessionId } : {}),
          ...(action.database ? { database: action.database } : {}),
          ...(action.schema ? { schema: action.schema } : {}),
          name: action.name,
          cascade,
          confirmed: true,
        });
        onCompleted(`已清空表 ${action.name}。`);
      } else if (action.kind === 'drop') {
        await api.call('db.meta.dropObject', {
          connectionId: action.connectionId,
          ...(action.sessionId ? { sessionId: action.sessionId } : {}),
          ...(action.database ? { database: action.database } : {}),
          ...(action.schema ? { schema: action.schema } : {}),
          kind: action.objectKind,
          name: action.name,
          cascade,
          ifExists: true,
          confirmed: true,
        });
        onCompleted(`已删除${DB_OBJECT_KIND_LABELS[action.objectKind]} ${action.name}。`);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  if (action.kind === 'ddl') {
    return (
      <Modal title={`对象 DDL · ${action.name}`} description="只读展示服务端定义语句，可一键复制。" onDismiss={onCancel} className="db-ddl-modal">
        <div className="rd-dialog-body">
          {loadingDdl && <p className="rd-loading"><Spinner />正在读取 DDL…</p>}
          {error && <Notice tone="error">{error}</Notice>}
          {!loadingDdl && !error && <pre className="db-ddl-pre">{ddl || '-- 未返回 DDL 定义'}</pre>}
        </div>
        <footer className="rd-dialog-footer">
          <button type="button" className="rd-button" disabled={!ddl} onClick={() => void copyDdl()}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied ? '已复制' : '复制 DDL'}
          </button>
          <button type="button" className="rd-button primary" data-focus-initial onClick={onCancel}>关闭</button>
        </footer>
      </Modal>
    );
  }

  const isDrop = action.kind === 'drop';
  const isTruncate = action.kind === 'truncate';
  const kindText = action.kind === 'truncate' ? '表' : DB_OBJECT_KIND_LABELS[action.objectKind];
  const canConfirm = isDrop ? confirmInput.trim() === action.name : action.kind === 'rename' ? Boolean(newName.trim() && newName.trim() !== action.name) : true;

  return (
    <Modal
      title={isDrop ? `删除${kindText} · ${action.name}` : isTruncate ? `清空表 · ${action.name}` : `重命名${kindText} · ${action.name}`}
      description={isDrop ? '高危破坏性操作：删除后数据与结构不可撤销，请输入对象名称确认。' : isTruncate ? '将清空表内全部记录（TRUNCATE），操作不可逆。' : '请核对目标对象并确认重命名操作。'}
      onDismiss={onCancel}
      busy={busy}
    >
      <div className="rd-dialog-body">
        <dl className="review-data">
          {action.database && <div><dt>数据库</dt><dd><code>{action.database}</code></dd></div>}
          {action.schema && <div><dt>模式</dt><dd><code>{action.schema}</code></dd></div>}
          <div><dt>目标对象</dt><dd><code>{action.name}</code></dd></div>
        </dl>

        {action.kind === 'rename' && (
          <label className="db-field">
            <span>新名称</span>
            <input value={newName} disabled={busy} onChange={(e) => setNewName(e.currentTarget.value)} />
          </label>
        )}

        {(isDrop || isTruncate) && (
          <>
            <Notice tone="warn">
              <AlertTriangle size={15} aria-hidden="true" />
              预计执行：<code>{isDrop ? `DROP ${action.objectKind.toUpperCase()} ${action.name}${cascade ? ' CASCADE' : ''}` : `TRUNCATE TABLE ${action.name}${cascade ? ' CASCADE' : ''}`}</code>
            </Notice>
            <label className="rd-check">
              <input type="checkbox" checked={cascade} disabled={busy} onChange={(e) => setCascade(e.currentTarget.checked)} />
              附加 CASCADE（如目标引擎支持级联依赖）
            </label>
          </>
        )}

        {isDrop && (
          <label className="db-field">
            <span>请输入完整对象名 <code>{action.name}</code> 以确认删除</span>
            <input
              aria-label="确认对象名称"
              placeholder={action.name}
              value={confirmInput}
              disabled={busy}
              onChange={(e) => setConfirmInput(e.currentTarget.value)}
            />
          </label>
        )}

        {error && <Notice tone="error">{error}</Notice>}
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" data-focus-initial disabled={busy} onClick={onCancel}>取消</button>
        <button
          type="button"
          className={`rd-button ${isDrop || isTruncate ? 'danger' : 'primary'}`}
          disabled={busy || !canConfirm}
          onClick={() => void execute()}
        >
          {busy ? <Spinner /> : isDrop ? <Trash2 size={14} aria-hidden="true" /> : null}
          {isDrop ? '确认删除' : isTruncate ? '确认清空' : '确认重命名'}
        </button>
      </footer>
    </Modal>
  );
}

export interface PaletteItem {
  id: string;
  category: string;
  label: string;
  detail?: string;
  run: () => void;
}

export function CommandPaletteModal({
  connections,
  hosts,
  actions,
  onCancel,
}: {
  connections: DbConnection[];
  hosts: Host[];
  actions: PaletteItem[];
  onCancel: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);

  const items = useMemo<PaletteItem[]>(() => {
    const all: PaletteItem[] = [
      ...actions,
      ...connections.map((conn) => ({
        id: `conn:${conn.id}`,
        category: '数据库连接',
        label: conn.name,
        detail: `${getEngineMeta(conn.engine).shortLabel} · ${conn.host || conn.fileName || '本地'}`,
        run: () => actions.find((a) => a.id === `open-conn:${conn.id}`)?.run(),
      })).filter((c) => actions.some((a) => a.id === `open-conn:${c.id.slice(5)}`)),
      ...hosts.map((h) => ({
        id: `host-discover:${h.id}`,
        category: '主机发现',
        label: `发现主机数据库：${h.name}`,
        detail: endpoint(h),
        run: () => actions.find((a) => a.id === `discover-host:${h.id}`)?.run(),
      })).filter((item) => actions.some((a) => a.id === `discover-host:${item.id.slice(14)}`)),
    ];
    // Deduplicate by id
    const unique = new Map<string, PaletteItem>();
    for (const item of all) {
      if (!unique.has(item.id)) unique.set(item.id, item);
    }
    const needle = query.trim().toLowerCase();
    const list = [...unique.values()];
    if (!needle) return list.slice(0, 36);
    return list.filter((item) =>
      `${item.category} ${item.label} ${item.detail ?? ''}`.toLowerCase().includes(needle),
    ).slice(0, 36);
  }, [actions, connections, hosts, query]);

  const clampedIndex = Math.min(activeIndex, Math.max(0, items.length - 1));

  function handleKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActiveIndex((prev) => Math.min(items.length - 1, prev + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActiveIndex((prev) => Math.max(0, prev - 1));
    } else if (e.key === 'Enter' && items[clampedIndex]) {
      e.preventDefault();
      items[clampedIndex].run();
      onCancel();
    }
  }

  return (
    <Modal title="命令面板 (Ctrl+K)" description="快速检索数据库连接、操作命令、协同同步与主机运维联动。" onDismiss={onCancel} className="db-palette-modal">
      <div className="rd-dialog-body" onKeyDown={handleKeyDown}>
        <label className="rd-search">
          <Search size={15} aria-hidden="true" />
          <input
            data-focus-initial
            aria-label="搜索命令或数据库对象"
            placeholder="输入命令、连接名称、主机名称…"
            value={query}
            onChange={(e) => { setQuery(e.currentTarget.value); setActiveIndex(0); }}
          />
        </label>
        <ul className="db-palette-list" role="listbox" aria-label="命令结果">
          {items.length === 0 ? (
            <li className="db-palette-empty">未找到匹配项</li>
          ) : (
            items.map((item, idx) => (
              <li key={item.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={idx === clampedIndex}
                  className={`db-palette-row${idx === clampedIndex ? ' is-active' : ''}`}
                  onMouseEnter={() => setActiveIndex(idx)}
                  onClick={() => { item.run(); onCancel(); }}
                >
                  <Command size={14} aria-hidden="true" />
                  <span className="db-palette-main">
                    <strong>{item.label}</strong>
                    {item.detail && <small>{item.detail}</small>}
                  </span>
                  <span className="db-palette-cat">{item.category}</span>
                </button>
              </li>
            ))
          )}
        </ul>
      </div>
    </Modal>
  );
}

export interface ShortcutsModalProps {
  bindings?: DbShortcutBindings;
  onChangeBindings?: (next: DbShortcutBindings) => void;
  onCancel: () => void;
}

export function ShortcutsModal({ bindings, onChangeBindings, onCancel }: ShortcutsModalProps) {
  const [localBindings, setLocalBindings] = useState<DbShortcutBindings>(() => bindings ?? loadShortcuts());
  const [recordingId, setRecordingId] = useState<DbShortcutActionId | null>(null);
  const [feedback, setFeedback] = useState<{ tone: 'info' | 'warn' | 'good'; text: string }>();

  useEffect(() => {
    if (bindings) setLocalBindings(bindings);
  }, [bindings]);

  const conflictMap = useMemo(() => getShortcutConflictMap(localBindings), [localBindings]);
  const totalConflictActions = Object.keys(conflictMap).length;

  useEffect(() => {
    if (!recordingId) return;
    const activeId: DbShortcutActionId = recordingId;
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === 'Control' || e.key === 'Shift' || e.key === 'Alt' || e.key === 'Meta') {
        return;
      }
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
        setRecordingId(null);
        setFeedback({ tone: 'info', text: '已取消本次按键录制。' });
        return;
      }
      const combo = formatKeyCombo(e);
      if (!combo || !isValidShortcutCombo(combo)) {
        setFeedback({
          tone: 'warn',
          text: '请按下带 Ctrl / Alt 修饰键的组合键或功能键 (F1–F12)，按 Esc 取消录制。',
        });
        return;
      }

      const targetAction = DB_SHORTCUT_ACTIONS.find((a) => a.id === activeId);
      const conflicts = findShortcutConflicts(localBindings, activeId, combo);
      const next: DbShortcutBindings = {
        ...localBindings,
        [activeId]: combo,
      };
      setLocalBindings(next);
      saveShortcuts(next);
      onChangeBindings?.(next);
      setRecordingId(null);

      if (conflicts.length > 0) {
        const names = conflicts.map((c) => c.label).join('、');
        setFeedback({
          tone: 'warn',
          text: `快捷键冲突告警：「${targetAction?.label ?? activeId}」的组合键 ${combo} 与「${names}」重复，建议重新录制或恢复默认。`,
        });
      } else {
        setFeedback({
          tone: 'good',
          text: `已将「${targetAction?.label ?? activeId}」更新为 ${combo}。`,
        });
      }
    }

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [localBindings, onChangeBindings, recordingId]);

  function handleResetSingle(actionId: DbShortcutActionId) {
    const def = DB_SHORTCUT_ACTIONS.find((a) => a.id === actionId);
    if (!def) return;
    const next: DbShortcutBindings = {
      ...localBindings,
      [actionId]: def.defaultCombo,
    };
    setLocalBindings(next);
    saveShortcuts(next);
    onChangeBindings?.(next);
    setRecordingId(null);
    setFeedback({ tone: 'info', text: `已将「${def.label}」恢复默认快捷键 ${def.defaultCombo}。` });
  }

  function handleResetAll() {
    const defaults = resetShortcuts();
    setLocalBindings(defaults);
    onChangeBindings?.(defaults);
    setRecordingId(null);
    setFeedback({ tone: 'good', text: '已将全部工作台快捷键重置为默认配置。' });
  }

  const fixedReferences: ReadonlyArray<[string, string]> = [
    ['Ctrl + 1 / 2 / 3', '切换 主机工作台 / 终端 / 数据库模式'],
    ['F6 / Ctrl + Shift + K', '默认兼容打开交互式终端组合键'],
    ['Ctrl + Shift + R', '仅运行光标所在当前 SQL 语句'],
    ['F5', '刷新当前对象树或数据网格'],
    ['鼠标中键点击标签', '关闭未固定的工作区标签页'],
  ];

  return (
    <Modal
      title="工作台快捷键自定义与速查"
      description="点击任意动作的按键徽标即可录制新的快捷键（在 macOS 上可使用 Command 替代 Ctrl）；配置仅保存非敏感按键映射。"
      onDismiss={() => {
        setRecordingId(null);
        onCancel();
      }}
      className="db-shortcuts-modal"
    >
      <div className="rd-dialog-body">
        {feedback && <Notice tone={feedback.tone}>{feedback.text}</Notice>}
        {totalConflictActions > 0 && (
          <Notice tone="warn">
            当前存在 {totalConflictActions} 项冲突快捷键绑定，请修改高亮项或恢复默认以确保准确触发。
          </Notice>
        )}

        <div className="db-shortcuts-list" role="list" aria-label="可自定义快捷键列表">
          {DB_SHORTCUT_ACTIONS.map((item) => {
            const combo = localBindings[item.id] || item.defaultCombo;
            const isRecording = recordingId === item.id;
            const conflicts = conflictMap[item.id] ?? [];
            const isModified = combo !== item.defaultCombo;
            return (
              <div
                key={item.id}
                role="listitem"
                className={`db-shortcut-row${isRecording ? ' is-recording' : ''}${conflicts.length > 0 ? ' is-conflict' : ''}`}
              >
                <div className="db-shortcut-info">
                  <div className="db-shortcut-title">
                    <Keyboard size={13} aria-hidden="true" />
                    <strong>{item.label}</strong>
                    <Badge tone="neutral">{item.category}</Badge>
                    {conflicts.length > 0 && (
                      <Badge tone="warn">与「{conflicts.map((c) => c.label).join('、')}」冲突</Badge>
                    )}
                  </div>
                  <small>{item.description}</small>
                </div>

                <div className="db-shortcut-controls">
                  <button
                    type="button"
                    className={`db-shortcut-key-btn${isRecording ? ' is-recording' : ''}`}
                    aria-label={`录制快捷键：${item.label}`}
                    aria-pressed={isRecording}
                    onClick={() => {
                      setFeedback(undefined);
                      setRecordingId((prev) => (prev === item.id ? null : item.id));
                    }}
                  >
                    {isRecording ? '请按下组合键…' : <kbd>{combo}</kbd>}
                  </button>
                  <button
                    type="button"
                    className="db-tb-btn"
                    aria-label={`恢复默认：${item.label}`}
                    disabled={!isModified}
                    onClick={() => handleResetSingle(item.id)}
                  >
                    <RotateCcw size={12} aria-hidden="true" />恢复默认
                  </button>
                </div>
              </div>
            );
          })}
        </div>

        <div className="db-shortcut-ref-section">
          <h4>固定与编辑器内置快捷键</h4>
          <dl className="review-data">
            {fixedReferences.map(([keys, desc]) => (
              <div key={keys}>
                <dt><kbd>{keys}</kbd></dt>
                <dd>{desc}</dd>
              </div>
            ))}
          </dl>
        </div>
      </div>
      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" onClick={handleResetAll}>
          <RotateCcw size={14} aria-hidden="true" />全部重置默认
        </button>
        <button type="button" className="rd-button primary" data-focus-initial onClick={onCancel}>
          关闭
        </button>
      </footer>
    </Modal>
  );
}

export function HostLinkBanner({ host, onOpenTerminal }: { host: Host; onOpenTerminal: () => void }) {
  return (
    <div className="db-host-link-banner">
      <Server size={14} aria-hidden="true" />
      <span>关联主机：{host.name} (<code>{endpoint(host)}</code>)</span>
      <button type="button" className="rd-button text-button" onClick={onOpenTerminal}>打开主机终端</button>
    </div>
  );
}
