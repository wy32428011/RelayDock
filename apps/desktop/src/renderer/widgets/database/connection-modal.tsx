import { useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  ArrowLeft, CheckCircle2, Database, FileKey, Fingerprint, Globe, Link2, Lock,
  Server, ShieldAlert, ShieldCheck, Sparkles, Upload,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbConnectionDraft,
  DbConnectionProbeResult,
  DbDriverCategory,
  DbDriverDescriptor,
  DbEngine,
  DbEnvTag,
  DbGroup,
  DbTlsMode,
  DbTransportMode,
  Host,
} from '@relaydock/protocol';
import { endpoint, faultText, hostEligibility } from '../../core';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import {
  cleanConnectionDraftForRpc,
  connectionToDraft,
  DB_DRIVER_CATEGORY_LABELS,
  DB_DRIVER_CATEGORY_ORDER,
  DB_DRIVER_SUPPORT_LEVEL_LABELS,
  DB_ENV_META,
  DEFAULT_DRIVER_CATALOG,
  getEngineMeta,
} from './utils';

type ConfigTab = 'general' | 'ssh' | 'ssl' | 'http' | 'safety';

const COLOR_PRESETS = ['#2f9e6f', '#3b82f6', '#8b5cf6', '#d97706', '#dc2626', '#0ea5e9', '#64748b'];

function formatOceanBasePreview(username?: string, tenant?: string, cluster?: string): string {
  const u = (username ?? '').trim() || 'root';
  const t = (tenant ?? '').trim();
  const c = (cluster ?? '').trim();
  if (!t || u.includes('@')) return u;
  return c ? `${u}@${t}#${c}` : `${u}@${t}`;
}

function buildInitialDraft(
  existing: DbConnection | undefined,
  initialDraft: Partial<DbConnectionDraft> | undefined,
  hosts: Host[],
): DbConnectionDraft {
  if (existing) return connectionToDraft(existing);
  const engine: DbEngine = initialDraft?.engine ?? 'mysql';
  const meta = getEngineMeta(engine);
  const defaultTransport: DbTransportMode =
    initialDraft?.transportMode ??
    (initialDraft?.sshHostId ? 'relaydock_host' : engine === 'sqlite' ? 'direct' : hosts.length > 0 ? 'relaydock_host' : 'direct');
  return {
    name: initialDraft?.name ?? '',
    engine,
    envTag: initialDraft?.envTag ?? 'dev',
    color: initialDraft?.color ?? DB_ENV_META[initialDraft?.envTag ?? 'dev'].colorHex,
    readOnly: initialDraft?.readOnly ?? false,
    safeMode: initialDraft?.safeMode ?? true,
    host: initialDraft?.host ?? (engine === 'sqlite' ? '' : '127.0.0.1'),
    port: initialDraft?.port ?? (engine === 'sqlite' ? undefined : meta.defaultPort),
    databaseName: initialDraft?.databaseName ?? '',
    remoteFilePath: initialDraft?.remoteFilePath ?? '',
    username: initialDraft?.username ?? meta.defaultUser,
    authMode: initialDraft?.authMode ?? (engine === 'sqlite' ? 'none' : 'password'),
    password: '',
    rememberPassword: true,
    transportMode: defaultTransport,
    sshHostId: initialDraft?.sshHostId ?? (defaultTransport === 'relaydock_host' ? hosts[0]?.id : undefined),
    sshTunnel: initialDraft?.sshTunnel ?? {
      address: '',
      port: 22,
      username: 'root',
      auth: 'password',
      remember: false,
    },
    tlsMode: initialDraft?.tlsMode ?? 'disabled',
    tls: initialDraft?.tls ?? { mode: initialDraft?.tlsMode ?? 'disabled', minVersion: '1.2' },
    httpTunnel: initialDraft?.httpTunnel ?? { url: '', authMode: 'none', allowInsecureHttp: false },
    options: initialDraft?.options,
    groupId: initialDraft?.groupId,
    sourceHostId: initialDraft?.sourceHostId,
    sourceAppId: initialDraft?.sourceAppId,
  };
}

export function ConnectionModal({
  api,
  hosts,
  groups,
  existing,
  initialDraft,
  initialWarnings,
  onEditHost,
  onCancel,
  onSaved,
}: {
  api: Bridge;
  hosts: Host[];
  groups: DbGroup[];
  existing?: DbConnection;
  initialDraft?: Partial<DbConnectionDraft>;
  initialWarnings?: string[];
  onEditHost?: (host: Host) => void;
  onCancel: () => void;
  onSaved: (connection: DbConnection) => void;
}) {
  const [tab, setTab] = useState<ConfigTab>('general');
  const [draft, setDraft] = useState<DbConnectionDraft>(() => buildInitialDraft(existing, initialDraft, hosts));
  const [driverCatalog, setDriverCatalog] = useState<readonly DbDriverDescriptor[]>(DEFAULT_DRIVER_CATALOG);
  const [selectedCategory, setSelectedCategory] = useState<DbDriverCategory>(() => getEngineMeta(existing?.engine ?? initialDraft?.engine ?? 'mysql').category);
  const [uriInput, setUriInput] = useState('');
  const [uriMessage, setUriMessage] = useState('');
  const [fileName, setFileName] = useState(existing?.fileName ?? '');
  const [sshKeyName, setSshKeyName] = useState('');
  const [caName, setCaName] = useState(existing?.tls?.caName ?? '');
  const [certName, setCertName] = useState(existing?.tls?.certName ?? '');
  const [tlsKeyName, setTlsKeyName] = useState(existing?.tls?.keyName ?? '');
  const [probe, setProbe] = useState<DbConnectionProbeResult>();
  const [trustedSsh, setTrustedSsh] = useState(false);
  const [pending, setPending] = useState<'uri' | 'pick' | 'probe' | 'save'>();
  const [error, setError] = useState('');
  const trustHeadingRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    let live = true;
    api.call('db.driver.catalog', {})
      .then((res) => {
        if (live && res && Array.isArray(res.drivers) && res.drivers.length > 0) {
          setDriverCatalog(res.drivers);
        }
      })
      .catch(() => {
        // Fallback silently to DEFAULT_DRIVER_CATALOG when core/mock does not implement db.driver.catalog.
      });
    return () => { live = false; };
  }, [api]);

  const driversByCategory = useMemo(() => {
    const map = new Map<DbDriverCategory, DbDriverDescriptor[]>();
    for (const cat of DB_DRIVER_CATEGORY_ORDER) map.set(cat, []);
    for (const item of driverCatalog) {
      const bucket = map.get(item.category);
      if (bucket) bucket.push(item);
      else map.set(item.category, [item]);
    }
    return map;
  }, [driverCatalog]);

  const activeDriver = useMemo(
    () => driverCatalog.find((d) => d.engine === draft.engine) ?? DEFAULT_DRIVER_CATALOG.find((d) => d.engine === draft.engine),
    [draft.engine, driverCatalog],
  );

  const engineMeta = getEngineMeta(draft.engine);
  const selectedSshHost = useMemo(
    () => hosts.find((h) => h.id === draft.sshHostId),
    [hosts, draft.sshHostId],
  );
  const sshHostIssue = selectedSshHost ? hostEligibility(selectedSshHost) : undefined;
  const secrets = [
    draft.password,
    draft.sshTunnel?.secret,
    draft.tls?.keyPassphrase,
    draft.httpTunnel?.secret,
    uriInput,
  ];

  useEffect(() => {
    if (probe?.state === 'trust_ssh') trustHeadingRef.current?.focus();
  }, [probe]);

  function updateDraft(patch: Partial<DbConnectionDraft>) {
    setDraft((prev) => ({ ...prev, ...patch }));
    setProbe(undefined);
    setTrustedSsh(false);
    setError('');
  }

  function handleEngineChange(nextEngine: DbEngine) {
    const nextMeta = getEngineMeta(nextEngine);
    const prevMeta = getEngineMeta(draft.engine);
    const nextDesc = driverCatalog.find((d) => d.engine === nextEngine);
    const nextDefaultPort = nextDesc ? nextDesc.defaultPort : nextMeta.defaultPort;
    const prevDesc = driverCatalog.find((d) => d.engine === draft.engine);
    const prevDefaultPort = prevDesc ? prevDesc.defaultPort : prevMeta.defaultPort;
    setSelectedCategory(nextDesc?.category ?? nextMeta.category);
    const nextOptions = { ...(draft.options ?? {}) };
    if (nextEngine === 'mssql' && !nextOptions.mssql) {
      nextOptions.mssql = { schema: 'dbo', encrypt: 'true', trustServerCertificate: true };
    } else if (nextEngine === 'oracle' && !nextOptions.oracle) {
      nextOptions.oracle = { role: 'normal' };
    } else if (nextEngine === 'mongodb' && !nextOptions.mongodb) {
      nextOptions.mongodb = { authSource: 'admin', readPreference: 'primary' };
    } else if (nextEngine === 'sqlite' && !nextOptions.sqlite) {
      nextOptions.sqlite = { remoteSyncMode: 'manual' };
    } else if (nextEngine === 'clickhouse' && !nextOptions.clickhouse) {
      nextOptions.clickhouse = { httpScheme: 'http', compress: true };
    } else if (nextEngine === 'elasticsearch' && !nextOptions.elasticsearch) {
      nextOptions.elasticsearch = { scheme: 'http', apiKeyMode: false };
    } else if (nextEngine === 'tidb' && !nextOptions.tidb) {
      nextOptions.tidb = { charset: 'utf8mb4' };
    } else if (nextEngine === 'oceanbase_mysql' && !nextOptions.oceanbaseMysql) {
      nextOptions.oceanbaseMysql = { charset: 'utf8mb4' };
    } else if (nextEngine === 'oceanbase_oracle' && !nextOptions.oceanbaseOracle) {
      nextOptions.oceanbaseOracle = {};
    } else if (nextEngine === 'kingbase' && !nextOptions.kingbase) {
      nextOptions.kingbase = { compatibleMode: 'pg', schema: 'public' };
    } else if (nextEngine === 'opengauss' && !nextOptions.opengauss) {
      nextOptions.opengauss = { compatibleMode: 'pg', schema: 'public' };
    } else if (nextEngine === 'dm' && !nextOptions.dm) {
      nextOptions.dm = { compatibleMode: 'dm', schema: 'SYSDBA' };
    }
    updateDraft({
      engine: nextEngine,
      port: nextMeta.hasFile ? undefined : (!draft.port || draft.port === prevDefaultPort ? nextDefaultPort : draft.port),
      username: (!draft.username || draft.username === prevMeta.defaultUser) ? nextMeta.defaultUser : draft.username,
      authMode: nextMeta.hasFile ? 'none' : 'password',
      options: nextOptions,
      ...(nextMeta.hasFile && draft.transportMode !== 'direct' && draft.transportMode !== 'relaydock_host'
        ? { transportMode: 'direct' }
        : {}),
    });
  }

  async function handleParseUri() {
    const raw = uriInput.trim();
    if (!raw || pending) return;
    setPending('uri');
    setError('');
    setUriMessage('');
    try {
      const parsed = await api.call('db.connection.parseUri', { uri: raw, engineHint: draft.engine });
      const meta = getEngineMeta(parsed.engine);
      setDraft((prev) => ({
        ...prev,
        engine: parsed.engine,
        name: prev.name || `${meta.shortLabel} (${parsed.host ?? '本地'})`,
        host: parsed.host ?? prev.host,
        port: parsed.port ?? (meta.hasFile ? undefined : meta.defaultPort),
        databaseName: parsed.databaseName ?? prev.databaseName,
        username: parsed.username ?? prev.username,
        tlsMode: parsed.tlsMode ?? prev.tlsMode,
        tls: parsed.tlsMode ? { ...(prev.tls ?? { mode: parsed.tlsMode }), mode: parsed.tlsMode } : prev.tls,
        options: parsed.options ?? prev.options,
      }));
      setUriInput('');
      setProbe(undefined);
      const warnText = parsed.warnings?.length ? `（${parsed.warnings.join('；')}）` : '';
      setUriMessage(
        parsed.hasPassword
          ? `已解析 URI 拓扑信息；出于安全规范，密码未自动落盘，请手动补录数据库密码${warnText}。`
          : `已解析 URI 并填充连接参数${warnText}。`,
      );
    } catch (cause) {
      setError(faultText(cause, secrets));
    } finally {
      setPending(undefined);
    }
  }

  async function pickFile(
    purpose: 'dbSqliteOpen' | 'dbSqliteCreate' | 'key' | 'dbTlsCa' | 'dbTlsCert' | 'dbTlsKey',
  ) {
    if (pending) return;
    setPending('pick');
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose });
      if (!picked) return;
      if (purpose === 'dbSqliteOpen' || purpose === 'dbSqliteCreate') {
        setFileName(picked.name);
        updateDraft({ fileToken: picked.token, remoteFilePath: '', transportMode: 'direct', name: draft.name || picked.name });
      } else if (purpose === 'key') {
        setSshKeyName(picked.name);
        updateDraft({
          sshTunnel: {
            ...(draft.sshTunnel ?? { address: '', port: 22, username: 'root', auth: 'key' }),
            auth: 'key',
            keyToken: picked.token,
          },
        });
      } else if (purpose === 'dbTlsCa') {
        setCaName(picked.name);
        updateDraft({ tls: { ...(draft.tls ?? { mode: draft.tlsMode ?? 'verify-ca' }), caToken: picked.token, clearCa: undefined } });
      } else if (purpose === 'dbTlsCert') {
        setCertName(picked.name);
        updateDraft({ tls: { ...(draft.tls ?? { mode: draft.tlsMode ?? 'required' }), certToken: picked.token, clearCert: undefined } });
      } else if (purpose === 'dbTlsKey') {
        setTlsKeyName(picked.name);
        updateDraft({ tls: { ...(draft.tls ?? { mode: draft.tlsMode ?? 'required' }), keyToken: picked.token, clearKey: undefined } });
      }
    } catch (cause) {
      setError(faultText(cause, secrets));
    } finally {
      setPending(undefined);
    }
  }

  function validateForm(): string | undefined {
    if (!draft.name.trim()) return '请输入连接名称。';
    if (draft.engine === 'sqlite') {
      if (draft.transportMode === 'relaydock_host') {
        if (!draft.sshHostId) return '请选择存放远端 SQLite 文件的 RelayDock 主机。';
        if (sshHostIssue) return `所选远端主机不可用：${sshHostIssue}。`;
        if (!draft.remoteFilePath?.trim()) return '请输入远端主机上的 SQLite 绝对文件路径。';
      } else if (!existing && !draft.fileToken) {
        return '请选择本机 SQLite 数据库文件，或切换为「远端主机 SFTP 文件」。';
      }
    } else {
      if (!draft.host?.trim()) return '请输入数据库主机地址。';
      if (!draft.port || !Number.isInteger(draft.port) || draft.port < 1 || draft.port > 65535) {
        return '请输入有效的端口号（1–65535）。';
      }
      if (draft.engine === 'oracle' && !draft.options?.oracle?.serviceName?.trim() && !draft.options?.oracle?.sid?.trim() && !draft.databaseName?.trim()) {
        return '请填写 Oracle Service Name、SID 或默认数据库名。';
      }
    }
    if (draft.transportMode === 'relaydock_host') {
      if (!draft.sshHostId) return '请选择要复用的 RelayDock 主机作为 SSH 隧道。';
      if (sshHostIssue) return `所选 SSH 隧道主机不可用：${sshHostIssue}。`;
    }
    if (draft.transportMode === 'standalone_ssh') {
      if (!draft.sshTunnel?.address.trim() || !draft.sshTunnel?.username.trim()) {
        return '请填写独立 SSH 跳板机的地址与用户名。';
      }
    }
    if (draft.transportMode === 'http_tunnel' && !draft.httpTunnel?.url.trim()) {
      return '请填写 HTTP 隧道地址。';
    }
    return undefined;
  }

  async function runProbe(trustReply?: Extract<DbConnectionProbeResult, { state: 'trust_ssh' }>) {
    if (pending) return;
    const issue = validateForm();
    if (issue) {
      setError(issue);
      return;
    }
    if (trustReply && !trustedSsh) return;
    setPending('probe');
    setError('');
    try {
      const cleaned = cleanConnectionDraftForRpc(draft);
      const result = await api.call('db.connection.probe', {
        connection: cleaned,
        ...(trustReply ? {
          acceptSshFingerprint: trustReply.sshFingerprint,
          replaceSshFingerprint: trustReply.changed,
        } : {}),
      });
      setProbe(result);
      setTrustedSsh(false);
    } catch (cause) {
      setError(faultText(cause, secrets));
    } finally {
      setPending(undefined);
    }
  }

  async function handleSave(event?: FormEvent) {
    event?.preventDefault();
    if (pending) return;
    const issue = validateForm();
    if (issue) {
      setError(issue);
      return;
    }
    setPending('save');
    setError('');
    try {
      const cleaned = cleanConnectionDraftForRpc(draft);
      if (probe?.state === 'ready') {
        const { fileToken: _ignoredFileToken, sshTunnel, tls, ...rest } = cleaned;
        const overlay: DbConnectionDraft = {
          ...rest,
          ...(sshTunnel ? { sshTunnel: (({ keyToken: _ignoredSshKey, ...s }) => s)(sshTunnel) } : {}),
          ...(tls ? { tls: (({ caToken: _c1, certToken: _c2, keyToken: _c3, ...t }) => t)(tls) } : {}),
        };
        const saved = await api.call('db.connection.save', { probeId: probe.probeId, connection: overlay });
        onSaved(saved);
      } else {
        const saved = await api.call('db.connection.save', { connection: cleaned });
        onSaved(saved);
      }
    } catch (cause) {
      setError(faultText(cause, secrets));
    } finally {
      setPending(undefined);
    }
  }

  const tlsMode: DbTlsMode = draft.tls?.mode ?? draft.tlsMode ?? 'disabled';

  return (
    <Modal
      title={existing ? `编辑数据库连接 · ${existing.name}` : '新建数据库连接'}
      description="支持复用 RelayDock 主机 SSH 隧道、独立跳板机（强制指纹核对）、SSL/TLS 与环境只读安全护栏。"
      onDismiss={onCancel}
      busy={Boolean(pending)}
      className="db-connection-modal"
    >
      <div className="rd-dialog-body db-conn-body">
        {initialWarnings && initialWarnings.length > 0 && (
          <Notice tone="warn">{initialWarnings.join('；')}</Notice>
        )}

        {probe?.state === 'trust_ssh' ? (
          <div className="trust-review" data-testid="db-ssh-trust-review">
            <h3 ref={trustHeadingRef} tabIndex={-1}>核对独立 SSH 跳板机指纹</h3>
            <Notice tone={probe.changed ? 'warn' : 'info'}>
              {probe.changed
                ? '独立 SSH 跳板机指纹已发生变化，连接已阻断！请通过独立渠道向管理员核实后再决定是否替换指纹。'
                : '首次通过独立 SSH 跳板机建连必须核对主机指纹，请与服务器控制台提供的指纹逐字符比对。'}
            </Notice>
            <dl className="review-data">
              <div><dt>跳板机地址</dt><dd><code>{probe.sshAddress}:{probe.sshPort}</code></dd></div>
              <div>
                <dt>{probe.changed ? '新 SSH 指纹' : 'SSH 指纹'}</dt>
                <dd><Fingerprint size={16} aria-hidden="true" /><code>{probe.sshFingerprint}</code></dd>
              </div>
            </dl>
            <label className="rd-check">
              <input
                type="checkbox"
                checked={trustedSsh}
                disabled={Boolean(pending)}
                onChange={(e) => setTrustedSsh(e.currentTarget.checked)}
              />
              已通过独立渠道核对此 SSH 指纹
            </label>
          </div>
        ) : (
          <>
            <div className="db-uri-bar">
              <Link2 size={15} aria-hidden="true" />
              <input
                aria-label="连接 URI 快速解析"
                placeholder="粘贴连接 URI 快速填充，如 mysql://root@127.0.0.1:3306/app 或 postgres://..."
                value={uriInput}
                disabled={Boolean(pending)}
                onChange={(e) => setUriInput(e.currentTarget.value)}
              />
              <button
                type="button"
                className="rd-button"
                disabled={!uriInput.trim() || Boolean(pending)}
                onClick={() => void handleParseUri()}
              >
                {pending === 'uri' ? <Spinner /> : <Sparkles size={14} aria-hidden="true" />}
                解析 URI
              </button>
            </div>
            {uriMessage && <Notice tone="info">{uriMessage}</Notice>}

            <div className="db-modal-tabs" role="tablist" aria-label="连接配置分组">
              {([
                ['general', '常规'],
                ['ssh', 'SSH 隧道'],
                ['ssl', 'SSL / TLS'],
                ['http', 'HTTP 隧道'],
                ['safety', '安全与高级'],
              ] as const).map(([id, label]) => (
                <button
                  key={id}
                  type="button"
                  role="tab"
                  aria-selected={tab === id}
                  className={`db-modal-tab${tab === id ? ' is-active' : ''}`}
                  onClick={() => setTab(id)}
                >
                  {label}
                </button>
              ))}
            </div>

            <form id="db-conn-form" className="rd-form" onSubmit={(e) => void handleSave(e)}>
              {tab === 'general' && (
                <>
                  {!existing && (
                    <div className="db-engine-wizard" aria-label="数据库引擎分类向导">
                      <div className="db-engine-cat-tabs" role="tablist" aria-label="引擎大类">
                        {DB_DRIVER_CATEGORY_ORDER.map((cat) => {
                          const count = driversByCategory.get(cat)?.length ?? 0;
                          return (
                            <button
                              key={cat}
                              type="button"
                              role="tab"
                              aria-selected={selectedCategory === cat}
                              className={`db-engine-cat-tab${selectedCategory === cat ? ' is-active' : ''}`}
                              disabled={Boolean(pending)}
                              onClick={() => setSelectedCategory(cat)}
                            >
                              <span>{DB_DRIVER_CATEGORY_LABELS[cat]}</span>
                              <small>{count}</small>
                            </button>
                          );
                        })}
                      </div>
                      <div className="db-engine-pill-grid" role="radiogroup" aria-label={`${DB_DRIVER_CATEGORY_LABELS[selectedCategory]}引擎列表`}>
                        {(driversByCategory.get(selectedCategory) ?? []).map((desc) => {
                          const active = draft.engine === desc.engine;
                          return (
                            <button
                              key={desc.engine}
                              type="button"
                              role="radio"
                              aria-checked={active}
                              className={`db-engine-card${active ? ' is-active' : ''}`}
                              disabled={Boolean(pending)}
                              onClick={() => handleEngineChange(desc.engine)}
                            >
                              <span className="db-engine-card-title">{desc.label}</span>
                              <small className="db-engine-card-sub">
                                {desc.defaultPort > 0 ? `:${desc.defaultPort}` : '本地/SFTP'} · {DB_DRIVER_SUPPORT_LEVEL_LABELS[desc.supportLevel].label}
                              </small>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="rd-fields">
                    <label>
                      连接名称
                      <input
                        data-focus-initial
                        required
                        maxLength={128}
                        value={draft.name}
                        placeholder="如：生产订单库 MySQL"
                        disabled={Boolean(pending)}
                        onChange={(e) => updateDraft({ name: e.currentTarget.value })}
                      />
                    </label>
                    <label>
                      所属分组
                      <select
                        value={draft.groupId ?? ''}
                        disabled={Boolean(pending)}
                        onChange={(e) => updateDraft({ groupId: e.currentTarget.value || undefined })}
                      >
                        <option value="">未分组</option>
                        {groups.map((g) => (
                          <option key={g.id} value={g.id}>{g.name}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      数据库引擎
                      <select
                        value={draft.engine}
                        disabled={Boolean(pending) || Boolean(existing)}
                        onChange={(e) => handleEngineChange(e.currentTarget.value as DbEngine)}
                      >
                        {DB_DRIVER_CATEGORY_ORDER.map((cat) => {
                          const list = driversByCategory.get(cat) ?? [];
                          if (list.length === 0) return null;
                          return (
                            <optgroup key={cat} label={DB_DRIVER_CATEGORY_LABELS[cat]}>
                              {list.map((item) => (
                                <option key={item.engine} value={item.engine}>{item.label}</option>
                              ))}
                            </optgroup>
                          );
                        })}
                      </select>
                    </label>
                    <label>
                      环境级别
                      <select
                        value={draft.envTag ?? 'dev'}
                        disabled={Boolean(pending)}
                        onChange={(e) => {
                          const envTag = e.currentTarget.value as DbEnvTag;
                          updateDraft({ envTag, color: DB_ENV_META[envTag].colorHex });
                        }}
                      >
                        {(Object.keys(DB_ENV_META) as DbEnvTag[]).map((key) => (
                          <option key={key} value={key}>{DB_ENV_META[key].label}环境</option>
                        ))}
                      </select>
                    </label>
                  </div>

                  {activeDriver && (
                    <div className="db-driver-info-strip">
                      <Badge tone={DB_DRIVER_SUPPORT_LEVEL_LABELS[activeDriver.supportLevel].tone}>
                        {DB_DRIVER_SUPPORT_LEVEL_LABELS[activeDriver.supportLevel].label}
                      </Badge>
                      <span className="db-driver-info-notes">{activeDriver.notes || engineMeta.notes}</span>
                    </div>
                  )}

                  {(draft.engine === 'dm' || activeDriver?.supportLevel === 'modeling_only') && (
                    <Notice tone="warn">
                      <strong>建模与 DDL 支持：</strong>达梦 DM8 当前提供 ER 数据建模、正向 DDL 生成、SQL 格式化与连接元数据保存，暂不支持实时直连查询；您可以直接点击「保存连接」用于建模与脚本导出。
                    </Notice>
                  )}

                  {engineMeta.hasFile ? (
                    <div className="db-file-row">
                      <div className="db-seg-group" role="radiogroup" aria-label="SQLite 文件来源">
                        <button
                          type="button"
                          role="radio"
                          aria-checked={draft.transportMode !== 'relaydock_host'}
                          className={`db-seg-btn${draft.transportMode !== 'relaydock_host' ? ' is-active' : ''}`}
                          disabled={Boolean(pending)}
                          onClick={() => updateDraft({ transportMode: 'direct', remoteFilePath: '' })}
                        >
                          本地文件
                        </button>
                        <button
                          type="button"
                          role="radio"
                          aria-checked={draft.transportMode === 'relaydock_host'}
                          className={`db-seg-btn${draft.transportMode === 'relaydock_host' ? ' is-active' : ''}`}
                          disabled={Boolean(pending)}
                          onClick={() => updateDraft({
                            transportMode: 'relaydock_host',
                            fileToken: undefined,
                            sshHostId: draft.sshHostId ?? hosts[0]?.id,
                            options: {
                              ...(draft.options ?? {}),
                              sqlite: { remoteSyncMode: 'manual', ...(draft.options?.sqlite ?? {}) },
                            },
                          })}
                        >
                          远端主机 SFTP 文件
                        </button>
                      </div>

                      {draft.transportMode === 'relaydock_host' ? (
                        <div className="rd-fields">
                          <label>
                            远端 RelayDock 主机
                            <select
                              aria-label="远端 SQLite 主机"
                              value={draft.sshHostId ?? ''}
                              disabled={Boolean(pending)}
                              onChange={(e) => updateDraft({ sshHostId: e.currentTarget.value || undefined })}
                            >
                              <option value="">请选择主机…</option>
                              {hosts.map((h) => (
                                <option key={h.id} value={h.id}>
                                  {h.name} ({h.username}@{endpoint(h)})
                                </option>
                              ))}
                            </select>
                          </label>
                          <label>
                            远端 SQLite 同步策略
                            <select
                              aria-label="远端 SQLite 同步策略"
                              value={draft.options?.sqlite?.remoteSyncMode ?? 'manual'}
                              disabled={Boolean(pending)}
                              onChange={(e) => {
                                const mode = e.currentTarget.value as 'manual' | 'auto_pull' | 'read_only';
                                updateDraft({
                                  ...(mode === 'read_only' ? { readOnly: true } : {}),
                                  options: {
                                    ...(draft.options ?? {}),
                                    sqlite: { ...(draft.options?.sqlite ?? {}), remoteSyncMode: mode },
                                  },
                                });
                              }}
                            >
                              <option value="manual">手动拉取 / 推送 (manual)</option>
                              <option value="auto_pull">打开时自动拉取快照 (auto_pull)</option>
                              <option value="read_only">只读快照模式 (read_only)</option>
                            </select>
                          </label>
                          <label className="db-span-2">
                            远端 SQLite 绝对路径
                            <input
                              aria-label="远端 SQLite 路径"
                              value={draft.remoteFilePath ?? ''}
                              placeholder="/var/lib/app/data.db"
                              disabled={Boolean(pending)}
                              onChange={(e) => updateDraft({ remoteFilePath: e.currentTarget.value })}
                            />
                          </label>
                          <label className="rd-check db-span-2">
                            <input
                              type="checkbox"
                              checked={draft.options?.sqlite?.syncRemoteWal ?? true}
                              disabled={Boolean(pending)}
                              onChange={(e) => updateDraft({
                                options: {
                                  ...(draft.options ?? {}),
                                  sqlite: { ...(draft.options?.sqlite ?? {}), syncRemoteWal: e.currentTarget.checked },
                                },
                              })}
                            />
                            拉取时同步检测 -wal / -shm 事务日志（若存在活跃 WAL 将提示建议只读）
                          </label>
                        </div>
                      ) : (
                        <div className="key-picker">
                          <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={() => void pickFile('dbSqliteOpen')}>
                            <Upload size={15} aria-hidden="true" />选择已有 SQLite 文件
                          </button>
                          <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={() => void pickFile('dbSqliteCreate')}>
                            <Database size={15} aria-hidden="true" />新建 SQLite 文件
                          </button>
                          <span>{fileName || '尚未选择本机文件（禁止打开 RelayDock 内部 state.db）'}</span>
                        </div>
                      )}
                    </div>
                  ) : (
                    <>
                      <div className="rd-fields">
                        <label>
                          主机地址
                          <input
                            required
                            value={draft.host ?? ''}
                            placeholder={draft.engine === 'mongodb' && draft.options?.mongodb?.srv ? 'cluster0.example.mongodb.net' : '127.0.0.1 或内网域名'}
                            disabled={Boolean(pending)}
                            onChange={(e) => updateDraft({ host: e.currentTarget.value })}
                          />
                        </label>
                        <label>
                          端口
                          <input
                            type="number"
                            required
                            min={1}
                            max={65535}
                            value={draft.port ?? ''}
                            disabled={Boolean(pending)}
                            onChange={(e) => updateDraft({ port: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber })}
                          />
                        </label>
                        <label>
                          {draft.engine === 'redis'
                            ? 'ACL 用户名（可选）'
                            : draft.engine === 'elasticsearch' && draft.options?.elasticsearch?.apiKeyMode
                              ? 'API Key ID（可选）'
                              : draft.engine === 'elasticsearch'
                                ? '用户名（Basic 认证，可选）'
                                : '用户名'}
                          <input
                            autoComplete="username"
                            value={draft.username ?? ''}
                            placeholder={
                              draft.engine === 'redis'
                                ? '留空使用默认 AUTH'
                                : draft.engine === 'elasticsearch' && draft.options?.elasticsearch?.apiKeyMode
                                  ? '留空则在下方直接填 Base64 API Key'
                                  : engineMeta.defaultUser
                            }
                            disabled={Boolean(pending)}
                            onChange={(e) => updateDraft({ username: e.currentTarget.value })}
                          />
                        </label>
                        <label>
                          {draft.engine === 'redis'
                            ? '默认 DB 编号（0–15）'
                            : draft.engine === 'elasticsearch'
                              ? '默认索引别名（可选）'
                              : '默认数据库（可选）'}
                          {draft.engine === 'redis' ? (
                            <input
                              type="number"
                              min={0}
                              max={255}
                              value={draft.options?.redis?.db ?? 0}
                              disabled={Boolean(pending)}
                              onChange={(e) => updateDraft({
                                options: {
                                  ...(draft.options ?? {}),
                                  redis: { ...(draft.options?.redis ?? {}), db: Math.max(0, e.currentTarget.valueAsNumber || 0) },
                                },
                              })}
                            />
                          ) : (
                            <input
                              value={draft.databaseName ?? ''}
                              placeholder={
                                draft.engine === 'postgresql' || draft.engine === 'kingbase' || draft.engine === 'opengauss'
                                  ? 'postgres'
                                  : draft.engine === 'mssql'
                                    ? 'master'
                                    : draft.engine === 'mongodb'
                                      ? 'admin'
                                      : draft.engine === 'clickhouse'
                                        ? 'default'
                                        : draft.engine === 'elasticsearch'
                                          ? '留空查看全部索引'
                                          : '留空连接实例全部库'
                              }
                              disabled={Boolean(pending)}
                              onChange={(e) => updateDraft({ databaseName: e.currentTarget.value })}
                            />
                          )}
                        </label>
                      </div>

                      {draft.engine === 'mssql' && (
                        <div className="db-engine-opts-box">
                          <h4>SQL Server 引擎选项</h4>
                          <div className="rd-fields">
                            <label>
                              实例名（可选）
                              <input
                                aria-label="MSSQL 实例名"
                                value={draft.options?.mssql?.instance ?? ''}
                                placeholder="如 SQLEXPRESS"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), mssql: { ...(draft.options?.mssql ?? {}), instance: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label>
                              默认 Schema
                              <input
                                aria-label="MSSQL 默认 Schema"
                                value={draft.options?.mssql?.schema ?? 'dbo'}
                                placeholder="dbo"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), mssql: { ...(draft.options?.mssql ?? {}), schema: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label>
                              传输加密 (encrypt)
                              <select
                                aria-label="MSSQL 传输加密"
                                value={draft.options?.mssql?.encrypt ?? 'true'}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    mssql: {
                                      ...(draft.options?.mssql ?? {}),
                                      encrypt: e.currentTarget.value as 'disable' | 'false' | 'true' | 'strict',
                                    },
                                  },
                                })}
                              >
                                <option value="true">启用加密 (true)</option>
                                <option value="strict">严格 TLS 1.3 (strict)</option>
                                <option value="false">按需协商 (false)</option>
                                <option value="disable">禁用 (disable)</option>
                              </select>
                            </label>
                            <label className="rd-check db-align-end">
                              <input
                                type="checkbox"
                                checked={Boolean(draft.options?.mssql?.trustServerCertificate)}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    mssql: { ...(draft.options?.mssql ?? {}), trustServerCertificate: e.currentTarget.checked },
                                  },
                                })}
                              />
                              信任服务端自签名证书 (trustServerCertificate)
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'oracle' && (
                        <div className="db-engine-opts-box">
                          <h4>Oracle 引擎选项</h4>
                          <div className="rd-fields">
                            <label>
                              Service Name
                              <input
                                aria-label="Oracle Service Name"
                                value={draft.options?.oracle?.serviceName ?? ''}
                                placeholder="如 ORCLPDB1 / XEPDB1"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), oracle: { ...(draft.options?.oracle ?? {}), serviceName: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label>
                              SID（可选，与 Service Name 二选一）
                              <input
                                aria-label="Oracle SID"
                                value={draft.options?.oracle?.sid ?? ''}
                                placeholder="如 ORCL / XE"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), oracle: { ...(draft.options?.oracle ?? {}), sid: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label>
                              连接角色 (Role)
                              <select
                                aria-label="Oracle 连接角色"
                                value={draft.options?.oracle?.role ?? 'normal'}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oracle: { ...(draft.options?.oracle ?? {}), role: e.currentTarget.value as 'normal' | 'sysdba' | 'sysoper' },
                                  },
                                })}
                              >
                                <option value="normal">普通用户 (NORMAL)</option>
                                <option value="sysdba">系统管理员 (SYSDBA)</option>
                                <option value="sysoper">系统操作员 (SYSOPER)</option>
                              </select>
                            </label>
                            <label>
                              默认 Schema（可选）
                              <input
                                aria-label="Oracle 默认 Schema"
                                value={draft.options?.oracle?.schema ?? ''}
                                placeholder="留空默认使用登录用户 Schema"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), oracle: { ...(draft.options?.oracle ?? {}), schema: e.currentTarget.value } },
                                })}
                              />
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'mongodb' && (
                        <div className="db-engine-opts-box">
                          <h4>MongoDB 引擎选项</h4>
                          <div className="rd-fields">
                            <label>
                              认证库 (authSource)
                              <input
                                aria-label="MongoDB authSource"
                                value={draft.options?.mongodb?.authSource ?? 'admin'}
                                placeholder="admin"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), mongodb: { ...(draft.options?.mongodb ?? {}), authSource: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label>
                              副本集名称 (replicaSet)
                              <input
                                aria-label="MongoDB replicaSet"
                                value={draft.options?.mongodb?.replicaSet ?? ''}
                                placeholder="如 rs0（单节点可留空）"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), mongodb: { ...(draft.options?.mongodb ?? {}), replicaSet: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label>
                              读偏好 (readPreference)
                              <select
                                aria-label="MongoDB readPreference"
                                value={draft.options?.mongodb?.readPreference ?? 'primary'}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    mongodb: {
                                      ...(draft.options?.mongodb ?? {}),
                                      readPreference: e.currentTarget.value as 'primary' | 'primaryPreferred' | 'secondary' | 'secondaryPreferred' | 'nearest',
                                    },
                                  },
                                })}
                              >
                                <option value="primary">仅主节点 (primary)</option>
                                <option value="primaryPreferred">优先主节点 (primaryPreferred)</option>
                                <option value="secondary">仅从节点 (secondary)</option>
                                <option value="secondaryPreferred">优先从节点 (secondaryPreferred)</option>
                                <option value="nearest">最低延迟节点 (nearest)</option>
                              </select>
                            </label>
                            <label className="rd-check db-align-end">
                              <input
                                type="checkbox"
                                checked={Boolean(draft.options?.mongodb?.srv)}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    mongodb: { ...(draft.options?.mongodb ?? {}), srv: e.currentTarget.checked },
                                  },
                                })}
                              />
                              使用 DNS Seedlist (mongodb+srv://)
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'clickhouse' && (
                        <div className="db-engine-opts-box">
                          <h4>ClickHouse HTTP 引擎选项</h4>
                          <div className="rd-fields">
                            <label>
                              传输协议 (HTTP / HTTPS)
                              <select
                                aria-label="ClickHouse HTTP 协议"
                                value={draft.options?.clickhouse?.httpScheme ?? 'http'}
                                disabled={Boolean(pending)}
                                onChange={(e) => {
                                  const scheme = e.currentTarget.value as 'http' | 'https';
                                  updateDraft({
                                    ...(scheme === 'https' && draft.port === 8123 ? { port: 8443 } : scheme === 'http' && draft.port === 8443 ? { port: 8123 } : {}),
                                    options: {
                                      ...(draft.options ?? {}),
                                      clickhouse: { ...(draft.options?.clickhouse ?? {}), httpScheme: scheme },
                                    },
                                  });
                                }}
                              >
                                <option value="http">HTTP（默认端口 8123）</option>
                                <option value="https">HTTPS（加密端口 8443）</option>
                              </select>
                            </label>
                            <label>
                              最大执行时间（秒，可选）
                              <input
                                type="number"
                                min={0}
                                max={86400}
                                aria-label="ClickHouse 最大执行超时"
                                value={draft.options?.clickhouse?.maxExecutionTimeSec ?? ''}
                                placeholder="0 表示不限制"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    clickhouse: {
                                      ...(draft.options?.clickhouse ?? {}),
                                      maxExecutionTimeSec: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : Math.max(0, e.currentTarget.valueAsNumber),
                                    },
                                  },
                                })}
                              />
                            </label>
                            <label className="rd-check db-span-2">
                              <input
                                type="checkbox"
                                checked={draft.options?.clickhouse?.compress ?? true}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    clickhouse: { ...(draft.options?.clickhouse ?? {}), compress: e.currentTarget.checked },
                                  },
                                })}
                              />
                              启用 HTTP 响应压缩 (gzip)
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'elasticsearch' && (
                        <div className="db-engine-opts-box">
                          <h4>Elasticsearch 连接选项</h4>
                          <div className="rd-fields">
                            <label>
                              节点协议 (Scheme)
                              <select
                                aria-label="Elasticsearch 协议"
                                value={draft.options?.elasticsearch?.scheme ?? 'http'}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    elasticsearch: {
                                      ...(draft.options?.elasticsearch ?? {}),
                                      scheme: e.currentTarget.value as 'http' | 'https',
                                    },
                                  },
                                })}
                              >
                                <option value="http">HTTP (http://)</option>
                                <option value="https">HTTPS (https://)</option>
                              </select>
                            </label>
                            <label>
                              默认索引过滤模式（可选）
                              <input
                                aria-label="Elasticsearch 默认索引模式"
                                value={draft.options?.elasticsearch?.indexPattern ?? ''}
                                placeholder="如 logs-* 或留空"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    elasticsearch: {
                                      ...(draft.options?.elasticsearch ?? {}),
                                      indexPattern: e.currentTarget.value,
                                    },
                                  },
                                })}
                              />
                            </label>
                            <label>
                              请求超时（秒，可选）
                              <input
                                type="number"
                                min={1}
                                max={3600}
                                aria-label="Elasticsearch 请求超时"
                                value={draft.options?.elasticsearch?.requestTimeoutSec ?? ''}
                                placeholder="默认 30"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    elasticsearch: {
                                      ...(draft.options?.elasticsearch ?? {}),
                                      requestTimeoutSec: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : Math.max(1, e.currentTarget.valueAsNumber),
                                    },
                                  },
                                })}
                              />
                            </label>
                            <label className="rd-check db-align-end">
                              <input
                                type="checkbox"
                                checked={Boolean(draft.options?.elasticsearch?.apiKeyMode)}
                                disabled={Boolean(pending)}
                                onChange={(e) => {
                                  const enabled = e.currentTarget.checked;
                                  updateDraft({
                                    authMode: enabled ? 'token' : 'password',
                                    options: {
                                      ...(draft.options ?? {}),
                                      elasticsearch: { ...(draft.options?.elasticsearch ?? {}), apiKeyMode: enabled },
                                    },
                                  });
                                }}
                              />
                              使用 API Key 认证模式 (Authorization: ApiKey)
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'tidb' && (
                        <div className="db-engine-opts-box">
                          <h4>TiDB 方言选项</h4>
                          <div className="rd-fields">
                            <label>
                              字符集 (charset)
                              <input
                                aria-label="TiDB 字符集"
                                value={draft.options?.tidb?.charset ?? 'utf8mb4'}
                                placeholder="utf8mb4"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), tidb: { ...(draft.options?.tidb ?? {}), charset: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label>
                              排序规则 (collation，可选)
                              <input
                                aria-label="TiDB 排序规则"
                                value={draft.options?.tidb?.collation ?? ''}
                                placeholder="如 utf8mb4_bin"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), tidb: { ...(draft.options?.tidb ?? {}), collation: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label className="db-span-2">
                              时区（可选）
                              <input
                                aria-label="TiDB 时区"
                                value={draft.options?.tidb?.timezone ?? ''}
                                placeholder="如 +08:00 或 Asia/Shanghai"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), tidb: { ...(draft.options?.tidb ?? {}), timezone: e.currentTarget.value } },
                                })}
                              />
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'oceanbase_mysql' && (
                        <div className="db-engine-opts-box">
                          <h4>OceanBase (MySQL 模式) 租户选项</h4>
                          <div className="rd-fields">
                            <label>
                              租户名 (Tenant)
                              <input
                                aria-label="OceanBase 租户名"
                                value={draft.options?.oceanbaseMysql?.tenant ?? ''}
                                placeholder="如 obmysql / sys"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseMysql: { ...(draft.options?.oceanbaseMysql ?? {}), tenant: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                            <label>
                              集群名 (Cluster，可选)
                              <input
                                aria-label="OceanBase 集群名"
                                value={draft.options?.oceanbaseMysql?.cluster ?? ''}
                                placeholder="如 obcluster"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseMysql: { ...(draft.options?.oceanbaseMysql ?? {}), cluster: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                            <label>
                              字符集
                              <input
                                aria-label="OceanBase MySQL 字符集"
                                value={draft.options?.oceanbaseMysql?.charset ?? 'utf8mb4'}
                                placeholder="utf8mb4"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseMysql: { ...(draft.options?.oceanbaseMysql ?? {}), charset: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                            <label>
                              时区（可选）
                              <input
                                aria-label="OceanBase MySQL 时区"
                                value={draft.options?.oceanbaseMysql?.timezone ?? ''}
                                placeholder="如 +08:00"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseMysql: { ...(draft.options?.oceanbaseMysql ?? {}), timezone: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                          </div>
                          <small className="db-engine-hint">
                            建连实际发送用户名：<code>{formatOceanBasePreview(draft.username, draft.options?.oceanbaseMysql?.tenant, draft.options?.oceanbaseMysql?.cluster)}</code>
                          </small>
                        </div>
                      )}

                      {draft.engine === 'oceanbase_oracle' && (
                        <div className="db-engine-opts-box">
                          <h4>OceanBase (Oracle 模式) 租户选项</h4>
                          <div className="rd-fields">
                            <label>
                              租户名 (Tenant)
                              <input
                                aria-label="OceanBase Oracle 租户名"
                                value={draft.options?.oceanbaseOracle?.tenant ?? ''}
                                placeholder="如 oboracle"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseOracle: { ...(draft.options?.oceanbaseOracle ?? {}), tenant: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                            <label>
                              集群名 (Cluster，可选)
                              <input
                                aria-label="OceanBase Oracle 集群名"
                                value={draft.options?.oceanbaseOracle?.cluster ?? ''}
                                placeholder="如 obcluster"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseOracle: { ...(draft.options?.oceanbaseOracle ?? {}), cluster: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                            <label>
                              Service Name（可选）
                              <input
                                aria-label="OceanBase Oracle Service Name"
                                value={draft.options?.oceanbaseOracle?.serviceName ?? ''}
                                placeholder="如 oboracle"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseOracle: { ...(draft.options?.oceanbaseOracle ?? {}), serviceName: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                            <label>
                              默认 Schema（可选）
                              <input
                                aria-label="OceanBase Oracle 默认 Schema"
                                value={draft.options?.oceanbaseOracle?.schema ?? ''}
                                placeholder="留空默认使用登录用户 Schema"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    oceanbaseOracle: { ...(draft.options?.oceanbaseOracle ?? {}), schema: e.currentTarget.value },
                                  },
                                })}
                              />
                            </label>
                          </div>
                          <small className="db-engine-hint">
                            建连实际发送用户名：<code>{formatOceanBasePreview(draft.username, draft.options?.oceanbaseOracle?.tenant, draft.options?.oceanbaseOracle?.cluster)}</code>
                          </small>
                        </div>
                      )}

                      {draft.engine === 'kingbase' && (
                        <div className="db-engine-opts-box">
                          <h4>KingbaseES (人大金仓) 兼容选项</h4>
                          <div className="rd-fields">
                            <label>
                              兼容模式
                              <select
                                aria-label="KingbaseES 兼容模式"
                                value={draft.options?.kingbase?.compatibleMode ?? 'pg'}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    kingbase: { ...(draft.options?.kingbase ?? {}), compatibleMode: e.currentTarget.value as 'pg' | 'oracle' },
                                  },
                                })}
                              >
                                <option value="pg">PostgreSQL 兼容模式 (pg)</option>
                                <option value="oracle">Oracle 兼容模式 (oracle)</option>
                              </select>
                            </label>
                            <label>
                              默认 Schema
                              <input
                                aria-label="KingbaseES 默认 Schema"
                                value={draft.options?.kingbase?.schema ?? 'public'}
                                placeholder="public"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), kingbase: { ...(draft.options?.kingbase ?? {}), schema: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label className="db-span-2">
                              Search Path（可选）
                              <input
                                aria-label="KingbaseES Search Path"
                                value={draft.options?.kingbase?.searchPath ?? ''}
                                placeholder="如 public,sys_catalog"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), kingbase: { ...(draft.options?.kingbase ?? {}), searchPath: e.currentTarget.value } },
                                })}
                              />
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'opengauss' && (
                        <div className="db-engine-opts-box">
                          <h4>openGauss 兼容选项</h4>
                          <div className="rd-fields">
                            <label>
                              兼容模式
                              <select
                                aria-label="openGauss 兼容模式"
                                value={draft.options?.opengauss?.compatibleMode ?? 'pg'}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    opengauss: { ...(draft.options?.opengauss ?? {}), compatibleMode: e.currentTarget.value as 'pg' | 'oracle' },
                                  },
                                })}
                              >
                                <option value="pg">PostgreSQL 兼容模式 (pg)</option>
                                <option value="oracle">Oracle 兼容模式 (oracle)</option>
                              </select>
                            </label>
                            <label>
                              默认 Schema
                              <input
                                aria-label="openGauss 默认 Schema"
                                value={draft.options?.opengauss?.schema ?? 'public'}
                                placeholder="public"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), opengauss: { ...(draft.options?.opengauss ?? {}), schema: e.currentTarget.value } },
                                })}
                              />
                            </label>
                            <label className="db-span-2">
                              Search Path（可选）
                              <input
                                aria-label="openGauss Search Path"
                                value={draft.options?.opengauss?.searchPath ?? ''}
                                placeholder="如 public"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), opengauss: { ...(draft.options?.opengauss ?? {}), searchPath: e.currentTarget.value } },
                                })}
                              />
                            </label>
                          </div>
                        </div>
                      )}

                      {draft.engine === 'dm' && (
                        <div className="db-engine-opts-box">
                          <h4>达梦 DM8 建模与兼容选项</h4>
                          <div className="rd-fields">
                            <label>
                              兼容方言模式
                              <select
                                aria-label="达梦 DM8 兼容模式"
                                value={draft.options?.dm?.compatibleMode ?? 'dm'}
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: {
                                    ...(draft.options ?? {}),
                                    dm: { ...(draft.options?.dm ?? {}), compatibleMode: e.currentTarget.value as 'dm' | 'oracle' | 'mysql' },
                                  },
                                })}
                              >
                                <option value="dm">达梦原生方言 (dm)</option>
                                <option value="oracle">Oracle 兼容模式 (oracle)</option>
                                <option value="mysql">MySQL 兼容模式 (mysql)</option>
                              </select>
                            </label>
                            <label>
                              默认 Schema
                              <input
                                aria-label="达梦 DM8 默认 Schema"
                                value={draft.options?.dm?.schema ?? 'SYSDBA'}
                                placeholder="SYSDBA"
                                disabled={Boolean(pending)}
                                onChange={(e) => updateDraft({
                                  options: { ...(draft.options ?? {}), dm: { ...(draft.options?.dm ?? {}), schema: e.currentTarget.value } },
                                })}
                              />
                            </label>
                          </div>
                        </div>
                      )}

                      <label>
                        {draft.engine === 'elasticsearch' && draft.options?.elasticsearch?.apiKeyMode
                          ? 'API Key / 令牌'
                          : '数据库密码'}
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={draft.password ?? ''}
                          placeholder={
                            existing?.passwordSet
                              ? '留空继续使用凭据库中已保存凭据'
                              : draft.engine === 'elasticsearch' && draft.options?.elasticsearch?.apiKeyMode
                                ? '请输入 API Key 或 Base64 编码密钥'
                                : '请输入密码（可留空）'
                          }
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({ password: e.currentTarget.value, clearPassword: false })}
                        />
                      </label>
                      <div className="db-inline-checks">
                        <label className="rd-check">
                          <input
                            type="checkbox"
                            checked={draft.rememberPassword ?? true}
                            disabled={Boolean(pending)}
                            onChange={(e) => updateDraft({ rememberPassword: e.currentTarget.checked })}
                          />
                          记住密码到系统凭据库（安全存储，绝不落明文）
                        </label>
                        {existing?.passwordSet && (
                          <label className="rd-check">
                            <input
                              type="checkbox"
                              checked={Boolean(draft.clearPassword)}
                              disabled={Boolean(pending)}
                              onChange={(e) => updateDraft({ clearPassword: e.currentTarget.checked, password: '' })}
                            />
                            清除已保存密码
                          </label>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}

              {tab === 'ssh' && (
                <div className="db-subform">
                  <label>
                    网络连接方式
                    <select
                      aria-label="网络连接方式"
                      value={draft.transportMode}
                      disabled={Boolean(pending)}
                      onChange={(e) => {
                        const mode = e.currentTarget.value as DbTransportMode;
                        updateDraft({
                          transportMode: mode,
                          ...(mode === 'relaydock_host' && !draft.sshHostId && hosts[0] ? { sshHostId: hosts[0].id } : {}),
                        });
                      }}
                    >
                      <option value="relaydock_host">复用 RelayDock 已有主机 SSH 隧道（推荐）</option>
                      <option value="direct">直连数据库端口</option>
                      <option value="standalone_ssh">独立 SSH 跳板机</option>
                      <option value="http_tunnel">HTTP 隧道</option>
                    </select>
                  </label>

                  {draft.transportMode === 'relaydock_host' && (
                    <div className="db-ssh-reuse-box">
                      <label>
                        选择 RelayDock 主机
                        <select
                          aria-label="选择 RelayDock 主机"
                          value={draft.sshHostId ?? ''}
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({ sshHostId: e.currentTarget.value || undefined })}
                        >
                          <option value="">请选择主机…</option>
                          {hosts.map((h) => (
                            <option key={h.id} value={h.id}>
                              {h.name} ({h.username}@{endpoint(h)})
                            </option>
                          ))}
                        </select>
                      </label>
                      {selectedSshHost && (
                        <div className="db-host-preview">
                          <div>
                            <Server size={15} aria-hidden="true" />
                            <span>
                              复用主机 <strong>{selectedSshHost.name}</strong> 的已核对 SSH 指纹与凭据，
                              经 SSH 内存通道安全转发至远端 <code>{draft.host || '127.0.0.1'}:{draft.port ?? engineMeta.defaultPort}</code>（零本机监听端口暴露）。
                            </span>
                          </div>
                          {sshHostIssue ? (
                            <Notice tone="warn">
                              <span>{sshHostIssue}</span>
                              {onEditHost && (
                                <div className="rd-actions">
                                  <button type="button" className="rd-button" onClick={() => onEditHost(selectedSshHost)}>
                                    编辑 / 核对主机指纹
                                  </button>
                                </div>
                              )}
                            </Notice>
                          ) : (
                            <Badge tone="good">主机指纹与凭据就绪</Badge>
                          )}
                        </div>
                      )}
                      {hosts.length === 0 && (
                        <Notice tone="info">当前主机库为空，请先在「主机工作台」添加主机，或切换为「直连」/「独立 SSH 跳板机」。</Notice>
                      )}
                    </div>
                  )}

                  {draft.transportMode === 'standalone_ssh' && (
                    <div className="rd-fields">
                      <label>
                        跳板机地址
                        <input
                          value={draft.sshTunnel?.address ?? ''}
                          placeholder="bastion.example.com"
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({
                            sshTunnel: { ...(draft.sshTunnel ?? { address: '', port: 22, username: 'root', auth: 'password' }), address: e.currentTarget.value },
                          })}
                        />
                      </label>
                      <label>
                        SSH 端口
                        <input
                          type="number"
                          min={1}
                          max={65535}
                          value={draft.sshTunnel?.port ?? 22}
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({
                            sshTunnel: { ...(draft.sshTunnel ?? { address: '', port: 22, username: 'root', auth: 'password' }), port: e.currentTarget.valueAsNumber || 22 },
                          })}
                        />
                      </label>
                      <label>
                        SSH 用户名
                        <input
                          value={draft.sshTunnel?.username ?? ''}
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({
                            sshTunnel: { ...(draft.sshTunnel ?? { address: '', port: 22, username: 'root', auth: 'password' }), username: e.currentTarget.value },
                          })}
                        />
                      </label>
                      <label>
                        SSH 认证方式
                        <select
                          value={draft.sshTunnel?.auth ?? 'password'}
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({
                            sshTunnel: {
                              ...(draft.sshTunnel ?? { address: '', port: 22, username: 'root', auth: 'password' }),
                              auth: e.currentTarget.value === 'key' ? 'key' : 'password',
                              keyToken: undefined,
                            },
                          })}
                        >
                          <option value="password">密码</option>
                          <option value="key">SSH 私钥</option>
                        </select>
                      </label>
                      {draft.sshTunnel?.auth === 'key' && (
                        <div className="key-picker db-span-2">
                          <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={() => void pickFile('key')}>
                            <FileKey size={15} aria-hidden="true" />选择 SSH 私钥
                          </button>
                          <span>{sshKeyName || '未选择新私钥'}</span>
                        </div>
                      )}
                      <label className="db-span-2">
                        {draft.sshTunnel?.auth === 'key' ? 'SSH 私钥口令（可选）' : 'SSH 密码'}
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={draft.sshTunnel?.secret ?? ''}
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({
                            sshTunnel: { ...(draft.sshTunnel ?? { address: '', port: 22, username: 'root', auth: 'password' }), secret: e.currentTarget.value },
                          })}
                        />
                      </label>
                      <label className="rd-check db-span-2">
                        <input
                          type="checkbox"
                          checked={Boolean(draft.sshTunnel?.remember)}
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({
                            sshTunnel: { ...(draft.sshTunnel ?? { address: '', port: 22, username: 'root', auth: 'password' }), remember: e.currentTarget.checked },
                          })}
                        />
                        将独立跳板机凭据保存到系统凭据库
                      </label>
                    </div>
                  )}

                  {draft.transportMode === 'direct' && (
                    <Notice tone="info">将直接从本机工作站访问目标数据库地址与端口（如配置了全局代理可在「安全与高级」中启用）。</Notice>
                  )}
                  {draft.transportMode === 'http_tunnel' && (
                    <Notice tone="info">请切换到「HTTP 隧道」标签页填写 HTTPS 隧道网关与认证信息。</Notice>
                  )}
                </div>
              )}

              {tab === 'ssl' && (
                <div className="db-subform">
                  <div className="rd-fields">
                    <label>
                      TLS / SSL 模式
                      <select
                        value={tlsMode}
                        disabled={Boolean(pending)}
                        onChange={(e) => {
                          const mode = e.currentTarget.value as DbTlsMode;
                          updateDraft({ tlsMode: mode, tls: { ...(draft.tls ?? { mode }), mode } });
                        }}
                      >
                        <option value="disabled">禁用 (disabled)</option>
                        <option value="preferred">优先加密 (preferred)</option>
                        <option value="required">强制加密 (required)</option>
                        <option value="verify-ca">校验 CA 证书 (verify-ca)</option>
                        <option value="verify-full">严格校验证书与域名 (verify-full)</option>
                      </select>
                    </label>
                    <label>
                      最低 TLS 版本
                      <select
                        value={draft.tls?.minVersion ?? '1.2'}
                        disabled={Boolean(pending) || tlsMode === 'disabled'}
                        onChange={(e) => updateDraft({
                          tls: { ...(draft.tls ?? { mode: tlsMode }), minVersion: e.currentTarget.value as '1.2' | '1.3' },
                        })}
                      >
                        <option value="1.2">TLS 1.2（推荐）</option>
                        <option value="1.3">TLS 1.3</option>
                      </select>
                    </label>
                  </div>
                  {tlsMode !== 'disabled' && (
                    <>
                      <label>
                        SNI / 证书服务器名（可选）
                        <input
                          value={draft.tls?.serverName ?? ''}
                          placeholder="留空默认使用连接主机地址"
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({ tls: { ...(draft.tls ?? { mode: tlsMode }), serverName: e.currentTarget.value } })}
                        />
                      </label>
                      <div className="db-cert-pickers">
                        <div className="key-picker">
                          <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={() => void pickFile('dbTlsCa')}>选择 CA 证书</button>
                          <span>{caName || '未配置 CA 证书'}</span>
                        </div>
                        <div className="key-picker">
                          <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={() => void pickFile('dbTlsCert')}>选择客户端证书</button>
                          <span>{certName || '未配置客户端证书'}</span>
                        </div>
                        <div className="key-picker">
                          <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={() => void pickFile('dbTlsKey')}>选择客户端私钥</button>
                          <span>{tlsKeyName || '未配置客户端私钥'}</span>
                        </div>
                      </div>
                      <label>
                        TLS 私钥口令（可选）
                        <input
                          type="password"
                          autoComplete="new-password"
                          value={draft.tls?.keyPassphrase ?? ''}
                          disabled={Boolean(pending)}
                          onChange={(e) => updateDraft({ tls: { ...(draft.tls ?? { mode: tlsMode }), keyPassphrase: e.currentTarget.value } })}
                        />
                      </label>
                    </>
                  )}
                </div>
              )}

              {tab === 'http' && (
                <div className="db-subform">
                  <Notice tone="info">
                    <Globe size={15} aria-hidden="true" /> 默认要求 <code>https://</code> 协议且禁止在 URL 中嵌入密码；仅当「网络连接方式」选为 HTTP 隧道时生效。
                  </Notice>
                  <label>
                    HTTP 隧道 URL
                    <input
                      value={draft.httpTunnel?.url ?? ''}
                      placeholder="https://db-gateway.example.com/tunnel"
                      disabled={Boolean(pending)}
                      onChange={(e) => updateDraft({
                        transportMode: e.currentTarget.value.trim() ? 'http_tunnel' : draft.transportMode,
                        httpTunnel: { ...(draft.httpTunnel ?? { url: '' }), url: e.currentTarget.value },
                      })}
                    />
                  </label>
                  <div className="rd-fields">
                    <label>
                      认证方式
                      <select
                        value={draft.httpTunnel?.authMode ?? 'none'}
                        disabled={Boolean(pending)}
                        onChange={(e) => updateDraft({
                          httpTunnel: {
                            ...(draft.httpTunnel ?? { url: '' }),
                            authMode: e.currentTarget.value as 'none' | 'basic' | 'bearer' | 'shared_secret',
                          },
                        })}
                      >
                        <option value="none">无认证</option>
                        <option value="basic">Basic 认证</option>
                        <option value="bearer">Bearer 令牌</option>
                        <option value="shared_secret">共享密钥</option>
                      </select>
                    </label>
                    <label>
                      用户名（Basic 认证）
                      <input
                        value={draft.httpTunnel?.username ?? ''}
                        disabled={Boolean(pending) || draft.httpTunnel?.authMode !== 'basic'}
                        onChange={(e) => updateDraft({ httpTunnel: { ...(draft.httpTunnel ?? { url: '' }), username: e.currentTarget.value } })}
                      />
                    </label>
                  </div>
                  <label>
                    隧道密码 / 令牌
                    <input
                      type="password"
                      autoComplete="new-password"
                      value={draft.httpTunnel?.secret ?? ''}
                      disabled={Boolean(pending) || (draft.httpTunnel?.authMode ?? 'none') === 'none'}
                      onChange={(e) => updateDraft({ httpTunnel: { ...(draft.httpTunnel ?? { url: '' }), secret: e.currentTarget.value } })}
                    />
                  </label>
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.httpTunnel?.allowInsecureHttp)}
                      disabled={Boolean(pending)}
                      onChange={(e) => updateDraft({ httpTunnel: { ...(draft.httpTunnel ?? { url: '' }), allowInsecureHttp: e.currentTarget.checked } })}
                    />
                    明确允许非加密 http://（不推荐，仅限内网受控网关）
                  </label>
                </div>
              )}

              {tab === 'safety' && (
                <div className="db-subform">
                  <div className="db-color-picker">
                    <span>环境色标</span>
                    <div className="db-swatches">
                      {COLOR_PRESETS.map((hex) => (
                        <button
                          key={hex}
                          type="button"
                          aria-label={`选择颜色 ${hex}`}
                          className={`db-swatch${draft.color === hex ? ' is-selected' : ''}`}
                          style={{ backgroundColor: hex }}
                          onClick={() => updateDraft({ color: hex })}
                        />
                      ))}
                    </div>
                  </div>
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={Boolean(draft.readOnly)}
                      disabled={Boolean(pending)}
                      onChange={(e) => updateDraft({ readOnly: e.currentTarget.checked })}
                    />
                    <Lock size={14} aria-hidden="true" />
                    只读模式（拦截一切 INSERT / UPDATE / DELETE / DDL 及 Redis 写入）
                  </label>
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={draft.safeMode ?? true}
                      disabled={Boolean(pending)}
                      onChange={(e) => updateDraft({ safeMode: e.currentTarget.checked })}
                    />
                    <ShieldAlert size={14} aria-hidden="true" />
                    安全护栏（对 DROP / TRUNCATE / 无 WHERE 更新删除 / FLUSHALL 强制二次确认）
                  </label>

                  {draft.engine === 'redis' && (
                    <label>
                      Key 命名空间分隔符
                      <input
                        maxLength={4}
                        value={draft.options?.redis?.keySeparator ?? ':'}
                        onChange={(e) => updateDraft({
                          options: {
                            ...(draft.options ?? {}),
                            redis: { ...(draft.options?.redis ?? {}), keySeparator: e.currentTarget.value || ':' },
                          },
                        })}
                      />
                    </label>
                  )}

                  {draft.engine === 'postgresql' && (
                    <label>
                      默认 Schema
                      <input
                        value={draft.options?.postgresql?.schema ?? 'public'}
                        onChange={(e) => updateDraft({
                          options: {
                            ...(draft.options ?? {}),
                            postgresql: { ...(draft.options?.postgresql ?? {}), schema: e.currentTarget.value },
                          },
                        })}
                      />
                    </label>
                  )}

                  {(draft.engine === 'mysql' || draft.engine === 'mariadb') && (() => {
                    const isMaria = draft.engine === 'mariadb';
                    const sqlOpts = isMaria ? (draft.options?.mariadb ?? draft.options?.mysql) : draft.options?.mysql;
                    const patchSqlOpts = (patch: { charset?: string; timezone?: string }) => updateDraft({
                      options: {
                        ...(draft.options ?? {}),
                        ...(isMaria
                          ? { mariadb: { ...(sqlOpts ?? {}), ...patch } }
                          : { mysql: { ...(sqlOpts ?? {}), ...patch } }),
                      },
                    });
                    return (
                      <div className="rd-fields">
                        <label>
                          字符集
                          <input
                            value={sqlOpts?.charset ?? 'utf8mb4'}
                            onChange={(e) => patchSqlOpts({ charset: e.currentTarget.value })}
                          />
                        </label>
                        <label>
                          时区（可选）
                          <input
                            value={sqlOpts?.timezone ?? ''}
                            placeholder="如 +08:00 或 Local"
                            onChange={(e) => patchSqlOpts({ timezone: e.currentTarget.value || undefined })}
                          />
                        </label>
                      </div>
                    );
                  })()}

                  {draft.engine === 'sqlite' && (
                    <div className="rd-fields">
                      <label>
                        日志模式 (journal_mode)
                        <select
                          value={draft.options?.sqlite?.journalMode ?? 'WAL'}
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              sqlite: {
                                ...(draft.options?.sqlite ?? {}),
                                journalMode: e.currentTarget.value as 'DELETE' | 'TRUNCATE' | 'PERSIST' | 'MEMORY' | 'WAL' | 'OFF',
                              },
                            },
                          })}
                        >
                          <option value="WAL">WAL（推荐）</option>
                          <option value="DELETE">DELETE</option>
                          <option value="TRUNCATE">TRUNCATE</option>
                          <option value="PERSIST">PERSIST</option>
                          <option value="MEMORY">MEMORY</option>
                          <option value="OFF">OFF</option>
                        </select>
                      </label>
                      <label>
                        锁等待超时 (busy_timeout ms)
                        <input
                          type="number"
                          min={0}
                          max={3600000}
                          value={draft.options?.sqlite?.busyTimeoutMs ?? 5000}
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              sqlite: {
                                ...(draft.options?.sqlite ?? {}),
                                busyTimeoutMs: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : Math.max(0, e.currentTarget.valueAsNumber),
                              },
                            },
                          })}
                        />
                      </label>
                    </div>
                  )}

                  {draft.engine === 'mssql' && (
                    <div className="rd-fields">
                      <label>
                        应用意图 (ApplicationIntent)
                        <select
                          value={draft.options?.mssql?.applicationIntent ?? 'ReadWrite'}
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              mssql: {
                                ...(draft.options?.mssql ?? {}),
                                applicationIntent: e.currentTarget.value as 'ReadWrite' | 'ReadOnly',
                              },
                            },
                          })}
                        >
                          <option value="ReadWrite">读写 (ReadWrite)</option>
                          <option value="ReadOnly">只读路由 (ReadOnly)</option>
                        </select>
                      </label>
                      <label>
                        网络包大小 (packetSize, 512–32767)
                        <input
                          type="number"
                          min={512}
                          max={32767}
                          value={draft.options?.mssql?.packetSize ?? ''}
                          placeholder="默认 4096"
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              mssql: {
                                ...(draft.options?.mssql ?? {}),
                                packetSize: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber,
                              },
                            },
                          })}
                        />
                      </label>
                      <label className="rd-check db-span-2">
                        <input
                          type="checkbox"
                          checked={Boolean(draft.options?.mssql?.multiSubnetFailover)}
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              mssql: { ...(draft.options?.mssql ?? {}), multiSubnetFailover: e.currentTarget.checked },
                            },
                          })}
                        />
                        启用多子网故障转移 (MultiSubnetFailover)
                      </label>
                    </div>
                  )}

                  {draft.engine === 'oracle' && (
                    <label>
                      预取行数 (prefetchRows)
                      <input
                        type="number"
                        min={0}
                        max={100000}
                        value={draft.options?.oracle?.prefetchRows ?? 100}
                        onChange={(e) => updateDraft({
                          options: {
                            ...(draft.options ?? {}),
                            oracle: {
                              ...(draft.options?.oracle ?? {}),
                              prefetchRows: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber,
                            },
                          },
                        })}
                      />
                    </label>
                  )}

                  {draft.engine === 'mongodb' && (
                    <div className="rd-fields">
                      <label>
                        认证机制 (authMechanism)
                        <select
                          value={draft.options?.mongodb?.authMechanism ?? 'SCRAM-SHA-256'}
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              mongodb: {
                                ...(draft.options?.mongodb ?? {}),
                                authMechanism: e.currentTarget.value as 'SCRAM-SHA-256' | 'SCRAM-SHA-1' | 'MONGODB-X509' | 'PLAIN',
                              },
                            },
                          })}
                        >
                          <option value="SCRAM-SHA-256">SCRAM-SHA-256</option>
                          <option value="SCRAM-SHA-1">SCRAM-SHA-1</option>
                          <option value="MONGODB-X509">MONGODB-X509</option>
                          <option value="PLAIN">PLAIN</option>
                        </select>
                      </label>
                      <label>
                        最大连接池大小 (maxPoolSize)
                        <input
                          type="number"
                          min={1}
                          max={10000}
                          value={draft.options?.mongodb?.maxPoolSize ?? ''}
                          placeholder="默认 20"
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              mongodb: {
                                ...(draft.options?.mongodb ?? {}),
                                maxPoolSize: Number.isNaN(e.currentTarget.valueAsNumber) ? undefined : e.currentTarget.valueAsNumber,
                              },
                            },
                          })}
                        />
                      </label>
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={Boolean(draft.options?.mongodb?.directConnection)}
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              mongodb: { ...(draft.options?.mongodb ?? {}), directConnection: e.currentTarget.checked },
                            },
                          })}
                        />
                        直连单节点 (directConnection)
                      </label>
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={draft.options?.mongodb?.retryWrites ?? true}
                          onChange={(e) => updateDraft({
                            options: {
                              ...(draft.options ?? {}),
                              mongodb: { ...(draft.options?.mongodb ?? {}), retryWrites: e.currentTarget.checked },
                            },
                          })}
                        />
                        启用可重试写操作 (retryWrites)
                      </label>
                    </div>
                  )}
                </div>
              )}
            </form>

            {probe?.state === 'ready' && (
              <Notice tone="good">
                <div className="db-probe-ok">
                  <strong><CheckCircle2 size={15} aria-hidden="true" />连接测试成功</strong>
                  <span>版本：<code>{probe.serverVersion}</code> · 延迟 <code>{probe.latencyMs} ms</code></span>
                  {probe.warnings && probe.warnings.length > 0 && <small>{probe.warnings.join('；')}</small>}
                </div>
              </Notice>
            )}
          </>
        )}

        {error && <Notice tone="error">{error}</Notice>}
      </div>

      <footer className="rd-dialog-footer">
        {probe?.state === 'trust_ssh' ? (
          <>
            <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={() => { setProbe(undefined); setTrustedSsh(false); }}>
              <ArrowLeft size={15} aria-hidden="true" />返回配置
            </button>
            <button
              type="button"
              className={`rd-button ${probe.changed ? 'danger' : 'primary'}`}
              disabled={!trustedSsh || Boolean(pending)}
              onClick={() => void runProbe(probe)}
            >
              {pending === 'probe' ? <Spinner /> : <ShieldCheck size={15} aria-hidden="true" />}
              {probe.changed ? '替换指纹并继续测试' : '信任指纹并继续测试'}
            </button>
          </>
        ) : (
          <>
            <button type="button" className="rd-button" disabled={Boolean(pending)} onClick={onCancel}>取消</button>
            <button
              type="button"
              className="rd-button subtle-accent"
              disabled={Boolean(pending)}
              onClick={() => void runProbe()}
            >
              {pending === 'probe' && <Spinner />}
              {pending === 'probe' ? '正在测试…' : '测试连接'}
            </button>
            <button
              type="submit"
              form="db-conn-form"
              className="rd-button primary"
              disabled={Boolean(pending)}
            >
              {pending === 'save' && <Spinner />}
              {pending === 'save' ? '正在保存…' : '保存连接'}
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}
