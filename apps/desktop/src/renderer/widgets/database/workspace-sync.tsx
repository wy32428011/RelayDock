import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle, CheckCircle2, Cloud, Download, FileKey2, FolderGit2,
  FolderOpen, Lock, RefreshCw, Save, ShieldCheck, Upload,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbGroup,
  DbWorkspaceAssetCounts,
  DbWorkspaceConflictPolicy,
  DbWorkspaceExportEncryptedResult,
  DbWorkspaceExportNcxResult,
  DbWorkspaceExportScope,
  DbWorkspaceImportApplyResult,
  DbWorkspaceImportPreviewResult,
  DbWorkspaceImportNcxApplyResult,
  DbWorkspaceImportNcxPreviewResult,
  DbWorkspaceSyncConfig,
  DbWorkspaceSyncConfigDraft,
  DbWorkspaceSyncDirection,
  DbWorkspaceSyncMode,
  DbWorkspaceSyncRunResult,
} from '@relaydock/protocol';
import { bytesLabel, extractFaultCode, faultText, timeLabel } from '../../core';
import { Badge, EmptyState, Notice, Spinner } from '../../ui';
import type { DbWorkspaceSyncSection } from './types';
import {
  DB_WORKSPACE_ASSET_LABELS,
  DB_WORKSPACE_CONFLICT_POLICY_LABELS,
  DB_WORKSPACE_SYNC_MODE_LABELS,
  getEngineMeta,
  sanitizeDefaultFileName,
  validateWorkspaceSyncUrl,
} from './utils';

const DEFAULT_EXPORT_SCOPE: Required<DbWorkspaceExportScope> = {
  groups: true,
  connections: true,
  savedQueries: true,
  snippets: true,
  favorites: true,
  profiles: true,
  models: true,
  bi: true,
  automation: true,
};

const SCOPE_OPTIONS: ReadonlyArray<{ key: keyof Required<DbWorkspaceExportScope>; label: string }> = [
  { key: 'groups', label: '连接分组' },
  { key: 'connections', label: '数据库连接配置' },
  { key: 'savedQueries', label: '已保存查询' },
  { key: 'snippets', label: 'SQL 代码片段' },
  { key: 'favorites', label: '收藏对象' },
  { key: 'profiles', label: '导入/导出/同步方案' },
  { key: 'models', label: 'ER 数据模型' },
  { key: 'bi', label: 'BI 工作区与仪表板' },
  { key: 'automation', label: '自动化批处理与调度' },
];

const COUNT_FIELDS: ReadonlyArray<{ key: keyof DbWorkspaceAssetCounts; label: string }> = [
  { key: 'groups', label: '分组' },
  { key: 'connections', label: '连接' },
  { key: 'savedQueries', label: '已保存查询' },
  { key: 'snippets', label: '代码片段' },
  { key: 'favorites', label: '收藏' },
  { key: 'profiles', label: '复用方案' },
  { key: 'models', label: 'ER 模型' },
  { key: 'biWorkspaces', label: 'BI 工作区' },
  { key: 'biDatasources', label: 'BI 数据源' },
  { key: 'biDashboards', label: 'BI 仪表板' },
  { key: 'automationBatches', label: '批处理' },
  { key: 'automationSchedules', label: '定时计划' },
];

function AssetCountsStrip({ counts }: { counts: DbWorkspaceAssetCounts }) {
  const nonZero = COUNT_FIELDS.filter(({ key }) => (counts[key] ?? 0) > 0);
  const display = nonZero.length > 0 ? nonZero : COUNT_FIELDS.slice(0, 4);
  return (
    <div className="db-ws-counts-grid">
      {display.map(({ key, label }) => (
        <div key={key} className="db-ws-count-chip">
          <span>{label}</span>
          <strong>{counts[key] ?? 0}</strong>
        </div>
      ))}
    </div>
  );
}

export interface DbWorkspaceSyncPaneProps {
  api: Bridge;
  groups: DbGroup[];
  connections?: DbConnection[];
  initialSection?: DbWorkspaceSyncSection;
  initialAction?: 'export_rdws' | 'import_rdws' | 'import_ncx' | 'export_ncx' | 'sync';
  actionNonce?: number;
  onWorkspaceChanged?: () => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbWorkspaceSyncPane({
  api,
  groups,
  connections,
  initialSection = 'rdws',
  actionNonce = 0,
  onWorkspaceChanged,
  onLog,
}: DbWorkspaceSyncPaneProps) {
  const [section, setSection] = useState<DbWorkspaceSyncSection>(initialSection);

  // --- Module 1: Encrypted Workspace (.rdws) ---
  const [exportScope, setExportScope] = useState<Required<DbWorkspaceExportScope>>(DEFAULT_EXPORT_SCOPE);
  const [exportIncludeSecrets, setExportIncludeSecrets] = useState(false);
  const [exportPassphrase, setExportPassphrase] = useState('');
  const [exportConfirmPassphrase, setExportConfirmPassphrase] = useState('');
  const [exportBusy, setExportBusy] = useState(false);
  const [exportResult, setExportResult] = useState<DbWorkspaceExportEncryptedResult>();

  const [importFileToken, setImportFileToken] = useState('');
  const [importFileName, setImportFileName] = useState('');
  const [importPassphrase, setImportPassphrase] = useState('');
  const [importPreview, setImportPreview] = useState<DbWorkspaceImportPreviewResult>();
  const [importPolicy, setImportPolicy] = useState<DbWorkspaceConflictPolicy>('skip');
  const [importIncludeSecrets, setImportIncludeSecrets] = useState(true);
  const [importBusy, setImportBusy] = useState(false);
  const [importResult, setImportResult] = useState<DbWorkspaceImportApplyResult>();

  // --- Module 2: Navicat .ncx Import & Export ---
  const [ncxFileToken, setNcxFileToken] = useState('');
  const [ncxFileName, setNcxFileName] = useState('');
  const [ncxPreview, setNcxPreview] = useState<DbWorkspaceImportNcxPreviewResult>();
  const [ncxSelected, setNcxSelected] = useState<Set<number>>(new Set());
  const [ncxTargetGroupId, setNcxTargetGroupId] = useState('');
  const [ncxConflictPolicy, setNcxConflictPolicy] = useState<DbWorkspaceConflictPolicy>('rename');
  const [ncxDecryptPasswords, setNcxDecryptPasswords] = useState(true);
  const [ncxBusy, setNcxBusy] = useState(false);
  const [ncxResult, setNcxResult] = useState<DbWorkspaceImportNcxApplyResult>();

  const [fetchedConnections, setFetchedConnections] = useState<DbConnection[]>([]);
  const exportableConnections = useMemo(
    () => connections ?? fetchedConnections,
    [connections, fetchedConnections],
  );
  const [ncxExportSelected, setNcxExportSelected] = useState<Set<string>>(
    () => new Set((connections ?? []).map((c) => c.id)),
  );
  const knownExportConnIdsRef = useRef<Set<string>>(
    new Set((connections ?? []).map((c) => c.id)),
  );
  const [ncxExportVersion, setNcxExportVersion] = useState<'12' | '11'>('12');
  const [ncxExportIncludePasswords, setNcxExportIncludePasswords] = useState(false);
  const [ncxExportBusy, setNcxExportBusy] = useState(false);
  const [ncxExportResult, setNcxExportResult] = useState<DbWorkspaceExportNcxResult>();

  // --- Module 3: Team Sync (Git Dir / WebDAV / S3) ---
  const [savedSyncConfig, setSavedSyncConfig] = useState<DbWorkspaceSyncConfig>();
  const [syncDraft, setSyncDraft] = useState<DbWorkspaceSyncConfigDraft>({
    mode: 'disabled',
    encryptRemote: true,
    includeSecrets: false,
  });
  const [pendingDirToken, setPendingDirToken] = useState<string>();
  const [pickedDirName, setPickedDirName] = useState('');
  const [syncAuthSecret, setSyncAuthSecret] = useState('');
  const [clearAuthSecret, setClearAuthSecret] = useState(false);
  const [syncPassphrase, setSyncPassphrase] = useState('');
  const [clearPassphrase, setClearPassphrase] = useState(false);
  const [pullConflictPolicy, setPullConflictPolicy] = useState<DbWorkspaceConflictPolicy>('skip');
  const [syncLoading, setSyncLoading] = useState(false);
  const [syncSaving, setSyncSaving] = useState(false);
  const [syncRunning, setSyncRunning] = useState<DbWorkspaceSyncDirection>();
  const [syncRunResult, setSyncRunResult] = useState<DbWorkspaceSyncRunResult>();

  // Shared feedback
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    if (actionNonce > 0) {
      setSection(initialSection);
      setError('');
    }
  }, [actionNonce, initialSection]);

  useEffect(() => {
    if (connections !== undefined || section !== 'ncx') return;
    let live = true;
    void api.call('db.connection.list', {})
      .then((list) => {
        if (live && Array.isArray(list)) setFetchedConnections(list);
      })
      .catch(() => { /* Ignore when connections list is unavailable */ });
    return () => { live = false; };
  }, [api, connections, section]);

  useEffect(() => {
    const validIds = new Set(exportableConnections.map((c) => c.id));
    setNcxExportSelected((prev) => {
      const next = new Set<string>();
      for (const id of prev) {
        if (validIds.has(id)) next.add(id);
      }
      for (const conn of exportableConnections) {
        if (!knownExportConnIdsRef.current.has(conn.id)) {
          next.add(conn.id);
        }
      }
      knownExportConnIdsRef.current = validIds;
      return next;
    });
  }, [exportableConnections]);

  const loadSyncConfig = useCallback(async () => {
    setSyncLoading(true);
    try {
      const res = await api.call('db.workspace.syncConfig.get', {});
      const cfg = res?.config;
      if (cfg) {
        setSavedSyncConfig(cfg);
        setSyncDraft({
          mode: cfg.mode,
          ...(cfg.webdavUrl ? { webdavUrl: cfg.webdavUrl } : {}),
          ...(cfg.webdavUser ? { webdavUser: cfg.webdavUser } : {}),
          ...(cfg.s3Endpoint ? { s3Endpoint: cfg.s3Endpoint } : {}),
          ...(cfg.s3Region ? { s3Region: cfg.s3Region } : {}),
          ...(cfg.s3Bucket ? { s3Bucket: cfg.s3Bucket } : {}),
          ...(cfg.s3Prefix ? { s3Prefix: cfg.s3Prefix } : {}),
          ...(cfg.s3AccessKey ? { s3AccessKey: cfg.s3AccessKey } : {}),
          encryptRemote: cfg.encryptRemote,
          includeSecrets: cfg.includeSecrets,
        });
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSyncLoading(false);
    }
  }, [api]);

  useEffect(() => {
    void loadSyncConfig();
  }, [loadSyncConfig]);

  // --- Module 1 Validation & Handlers ---
  const selectedScopeCount = useMemo(
    () => Object.values(exportScope).filter(Boolean).length,
    [exportScope],
  );

  const exportPassphraseIssue = useMemo(() => {
    if (exportIncludeSecrets) {
      if (exportPassphrase.length < 8) {
        return '勾选「包含凭据」时必须设置不少于 8 位的端到端加密口令。';
      }
      if (exportPassphrase !== exportConfirmPassphrase) {
        return '两次输入的加密口令不一致，请核对后重试。';
      }
    } else if (exportPassphrase.length > 0) {
      if (exportPassphrase.length < 8) {
        return '若启用口令加密，建议口令不少于 8 位字符。';
      }
      if (exportConfirmPassphrase && exportPassphrase !== exportConfirmPassphrase) {
        return '两次输入的加密口令不一致。';
      }
    }
    return undefined;
  }, [exportConfirmPassphrase, exportIncludeSecrets, exportPassphrase]);

  async function handleExportRdws(e: FormEvent) {
    e.preventDefault();
    if (exportBusy) return;
    if (selectedScopeCount === 0) {
      setError('请至少勾选一项要导出的工作区资产。');
      return;
    }
    if (exportPassphraseIssue) {
      setError(exportPassphraseIssue);
      return;
    }
    if (exportPassphrase.length > 0 && exportPassphrase !== exportConfirmPassphrase) {
      setError('请再次输入加密口令并确保两次输入一致。');
      return;
    }
    setExportBusy(true);
    setError('');
    setNotice('');
    const secretsToMask = [exportPassphrase, exportConfirmPassphrase];
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbWorkspaceExport',
        defaultName: sanitizeDefaultFileName('workspace', '.rdws', 'workspace'),
      });
      if (!picked) return;
      const res = await api.call('db.workspace.exportEncrypted', {
        outputToken: picked.token,
        includeSecrets: exportIncludeSecrets,
        ...(exportPassphrase ? { passphrase: exportPassphrase } : {}),
        include: { ...exportScope },
      });
      setExportResult(res);
      setExportPassphrase('');
      setExportConfirmPassphrase('');
      const msg = `已导出工作区包 ${picked.name}（${bytesLabel(res.bytesWritten)}，${res.encrypted ? 'AES-256-GCM 加密' : '明文零凭据'}）`;
      setNotice(msg);
      onLog?.('success', '工作区协同', msg);
    } catch (cause) {
      setError(faultText(cause, secretsToMask));
    } finally {
      setExportBusy(false);
    }
  }

  async function handlePickRdwsForImport() {
    if (importBusy) return;
    setError('');
    setNotice('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbWorkspaceImport',
        defaultName: sanitizeDefaultFileName('workspace', '.rdws', 'workspace'),
      });
      if (!picked) return;
      setImportFileToken(picked.token);
      setImportFileName(picked.name);
      setImportPreview(undefined);
      setImportResult(undefined);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handlePreviewRdws() {
    if (!importFileToken || importBusy) return;
    setImportBusy(true);
    setError('');
    setNotice('');
    const secretsToMask = [importPassphrase];
    try {
      const res = await api.call('db.workspace.importPreview', {
        fileToken: importFileToken,
        ...(importPassphrase ? { passphrase: importPassphrase } : {}),
      });
      setImportPreview(res);
      setImportResult(undefined);
      setNotice(`预演解析成功：发现 ${res.counts.connections} 个连接、${res.conflicts.length} 项同名冲突。`);
    } catch (cause) {
      const code = extractFaultCode(cause);
      if (code === 'DB_WORKSPACE_BAD_PASSPHRASE') {
        setError('工作区包已加密或解密口令错误，请在上方输入正确口令后重新点击「预演解析」。');
      } else {
        setError(faultText(cause, secretsToMask));
      }
    } finally {
      setImportBusy(false);
    }
  }

  async function handleApplyRdws() {
    if (!importFileToken || !importPreview || importBusy) return;
    setImportBusy(true);
    setError('');
    setNotice('');
    const secretsToMask = [importPassphrase];
    try {
      const res = await api.call('db.workspace.importApply', {
        fileToken: importFileToken,
        ...(importPassphrase ? { passphrase: importPassphrase } : {}),
        conflictPolicy: importPolicy,
        ...(importPreview.hasSecrets ? { includeSecrets: importIncludeSecrets } : {}),
        confirmed: true,
      });
      setImportResult(res);
      // importApply consumes fileToken once; clear token & passphrase immediately.
      setImportFileToken('');
      setImportPassphrase('');
      setImportPreview(undefined);
      const msg = `工作区导入完成：导入 ${res.imported.connections} 个连接、${res.imported.models} 个模型，安全写入 ${res.secretsImported} 项凭据。`;
      setNotice(msg);
      onLog?.('success', '工作区协同', msg);
      onWorkspaceChanged?.();
    } catch (cause) {
      setError(faultText(cause, secretsToMask));
    } finally {
      setImportBusy(false);
    }
  }

  // --- Module 2: Navicat .ncx Handlers ---
  async function handlePickAndPreviewNcx() {
    if (ncxBusy) return;
    setNcxBusy(true);
    setError('');
    setNotice('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbConnImport',
        defaultName: sanitizeDefaultFileName('connections', '.ncx', 'connections'),
      });
      if (!picked) return;
      const preview = await api.call('db.workspace.importNcxPreview', {
        fileToken: picked.token,
        decryptPasswords: true,
      });
      setNcxFileToken(picked.token);
      setNcxFileName(picked.name);
      setNcxPreview(preview);
      setNcxResult(undefined);
      setNcxSelected(new Set(preview.connections.filter((c) => c.supported).map((c) => c.index)));
      setNotice(`已解析 ${picked.name}，共识别 ${preview.connections.length} 条 Navicat 连接配置（预览不含明文密码）。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setNcxBusy(false);
    }
  }

  function toggleNcxIndex(idx: number) {
    setNcxSelected((prev) => {
      const next = new Set(prev);
      if (next.has(idx)) next.delete(idx);
      else next.add(idx);
      return next;
    });
  }

  async function handleApplyNcx() {
    if (!ncxFileToken || !ncxPreview || ncxBusy) return;
    const selectedIndexes = Array.from(ncxSelected).sort((a, b) => a - b);
    if (selectedIndexes.length === 0) {
      setError('请至少勾选一条要导入的 Navicat 连接。');
      return;
    }
    setNcxBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.call('db.workspace.importNcxApply', {
        fileToken: ncxFileToken,
        selectedIndexes,
        conflictPolicy: ncxConflictPolicy,
        decryptPasswords: ncxDecryptPasswords,
        ...(ncxTargetGroupId ? { targetGroupId: ncxTargetGroupId } : {}),
        confirmed: true,
      });
      setNcxResult(res);
      // Single-use token consumed by importNcxApply
      setNcxFileToken('');
      setNcxPreview(undefined);
      setNcxSelected(new Set());
      const msg = `Navicat .ncx 导入完成：成功 ${res.imported} 条、跳过 ${res.skipped} 条，安全解密入库 ${res.secretsImported} 项密码。`;
      setNotice(msg);
      onLog?.('success', 'Navicat 导入', msg);
      onWorkspaceChanged?.();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setNcxBusy(false);
    }
  }

  function toggleNcxExportConn(id: string) {
    setNcxExportSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  async function handleExportNcx() {
    if (ncxExportBusy) return;
    const connectionIds = exportableConnections
      .filter((c) => ncxExportSelected.has(c.id))
      .map((c) => c.id);
    if (connectionIds.length === 0) {
      setError('请至少勾选一条要导出的数据库连接。');
      return;
    }
    setNcxExportBusy(true);
    setError('');
    setNotice('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbConnExport',
        defaultName: 'relaydock-connections.ncx',
      });
      if (!picked) return;
      const res = await api.call('db.workspace.exportNcx', {
        outputToken: picked.token,
        connectionIds,
        includeEncryptedPasswords: ncxExportIncludePasswords,
        navicatVersion: ncxExportVersion,
      });
      setNcxExportResult(res);
      const versionLabel = ncxExportVersion === '11' ? 'Navicat 11 (Blowfish)' : 'Navicat 12+ (AES-128-CBC)';
      const msg = `已导出 ${res.exportedCount} 条连接到 ${picked.name}（${bytesLabel(res.bytesWritten)}，${versionLabel}）。`;
      setNotice(msg);
      onLog?.('success', 'Navicat 导出', msg);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setNcxExportBusy(false);
    }
  }

  // --- Module 3: Team Sync Handlers ---
  const webdavUrlIssue = syncDraft.mode === 'webdav' ? validateWorkspaceSyncUrl(syncDraft.webdavUrl ?? '') : undefined;
  const s3EndpointIssue = syncDraft.mode === 's3' ? validateWorkspaceSyncUrl(syncDraft.s3Endpoint ?? '') : undefined;

  async function handlePickGitSyncDir() {
    if (syncSaving || syncRunning) return;
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbGitSyncDir' });
      if (!picked) return;
      setPendingDirToken(picked.token);
      setPickedDirName(picked.name);
      setSyncDraft((prev) => ({ ...prev, mode: 'git_dir' }));
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleSaveSyncConfig(e: FormEvent) {
    e.preventDefault();
    if (syncSaving) return;
    if (webdavUrlIssue) {
      setError(webdavUrlIssue);
      return;
    }
    if (s3EndpointIssue) {
      setError(s3EndpointIssue);
      return;
    }
    if (syncDraft.mode === 'webdav' && !syncDraft.webdavUrl?.trim()) {
      setError('请填写 WebDAV 服务地址（不含用户名和密码）。');
      return;
    }
    if (syncDraft.mode === 's3' && (!syncDraft.s3Endpoint?.trim() || !syncDraft.s3Bucket?.trim())) {
      setError('请填写 S3 Endpoint 地址与存储桶名称 (Bucket)。');
      return;
    }
    if (syncDraft.mode === 'git_dir' && !pendingDirToken && !savedSyncConfig?.gitDir?.trim()) {
      setError('请先选择本机 Git 同步目录。');
      return;
    }

    setSyncSaving(true);
    setError('');
    setNotice('');
    const secretsToMask = [syncAuthSecret, syncPassphrase];
    try {
      const cleanConfig: DbWorkspaceSyncConfigDraft = {
        mode: syncDraft.mode,
        encryptRemote: Boolean(syncDraft.encryptRemote),
        includeSecrets: Boolean(syncDraft.includeSecrets),
      };
      if (syncDraft.mode === 'webdav') {
        if (syncDraft.webdavUrl?.trim()) cleanConfig.webdavUrl = syncDraft.webdavUrl.trim();
        if (syncDraft.webdavUser?.trim()) cleanConfig.webdavUser = syncDraft.webdavUser.trim();
      }
      if (syncDraft.mode === 's3') {
        if (syncDraft.s3Endpoint?.trim()) cleanConfig.s3Endpoint = syncDraft.s3Endpoint.trim();
        if (syncDraft.s3Region?.trim()) cleanConfig.s3Region = syncDraft.s3Region.trim();
        if (syncDraft.s3Bucket?.trim()) cleanConfig.s3Bucket = syncDraft.s3Bucket.trim();
        if (syncDraft.s3Prefix?.trim()) cleanConfig.s3Prefix = syncDraft.s3Prefix.trim();
        if (syncDraft.s3AccessKey?.trim()) cleanConfig.s3AccessKey = syncDraft.s3AccessKey.trim();
      }

      const res = await api.call('db.workspace.syncConfig.save', {
        config: cleanConfig,
        ...(syncDraft.mode === 'git_dir' && pendingDirToken ? { dirToken: pendingDirToken } : {}),
        ...(clearAuthSecret ? { clearAuthSecret: true } : syncAuthSecret ? { authSecret: syncAuthSecret } : {}),
        ...(clearPassphrase ? { clearPassphrase: true } : syncPassphrase ? { passphrase: syncPassphrase } : {}),
      });
      const updated = res.config;
      setSavedSyncConfig(updated);
      setSyncDraft({
        mode: updated.mode,
        ...(updated.webdavUrl ? { webdavUrl: updated.webdavUrl } : {}),
        ...(updated.webdavUser ? { webdavUser: updated.webdavUser } : {}),
        ...(updated.s3Endpoint ? { s3Endpoint: updated.s3Endpoint } : {}),
        ...(updated.s3Region ? { s3Region: updated.s3Region } : {}),
        ...(updated.s3Bucket ? { s3Bucket: updated.s3Bucket } : {}),
        ...(updated.s3Prefix ? { s3Prefix: updated.s3Prefix } : {}),
        ...(updated.s3AccessKey ? { s3AccessKey: updated.s3AccessKey } : {}),
        encryptRemote: updated.encryptRemote,
        includeSecrets: updated.includeSecrets,
      });
      // dirToken is single-use consumed by syncConfig.save; clear immediately along with raw secrets
      setPendingDirToken(undefined);
      if (updated.gitDir) setPickedDirName('');
      setSyncAuthSecret('');
      setClearAuthSecret(false);
      setSyncPassphrase('');
      setClearPassphrase(false);
      const msg = `已保存团队同步配置（当前模式：${DB_WORKSPACE_SYNC_MODE_LABELS[updated.mode]}）。`;
      setNotice(msg);
      onLog?.('success', '团队同步', msg);
    } catch (cause) {
      setError(faultText(cause, secretsToMask));
    } finally {
      setSyncSaving(false);
    }
  }

  async function handleRunSync(direction: DbWorkspaceSyncDirection) {
    if (syncRunning || syncSaving) return;
    setSyncRunning(direction);
    setError('');
    setNotice('');
    try {
      const res = await api.call('db.workspace.syncRun', {
        direction,
        ...(syncDraft.mode === 'git_dir' && pendingDirToken ? { dirToken: pendingDirToken } : {}),
        ...(direction === 'pull' ? { conflictPolicy: pullConflictPolicy } : {}),
        ...(direction !== 'status' ? { confirmed: true } : {}),
      });
      setSyncRunResult(res);
      const dirLabel = direction === 'status' ? '状态检查' : direction === 'push' ? '推送' : '拉取';
      setNotice(`${dirLabel}完成：${res.summary}`);
      onLog?.('success', '团队同步', `${dirLabel}完成：${res.summary}`);
      void loadSyncConfig();
      if (direction === 'pull') {
        onWorkspaceChanged?.();
      }
    } catch (cause) {
      const msg = faultText(cause);
      setError(msg);
      onLog?.('error', '团队同步', msg);
    } finally {
      setSyncRunning(undefined);
    }
  }

  const supportedNcxCount = ncxPreview ? ncxPreview.connections.filter((c) => c.supported).length : 0;

  return (
    <section className="db-p4-pane db-ws-pane" aria-label="工作区协同与同步工作台">
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <Cloud size={15} aria-hidden="true" />
          <strong>工作区协同与开放同步（Navicat Cloud 开放替代）</strong>
          <Badge tone="good">端到端加密 · 零明文落盘</Badge>
        </div>
        <div className="db-toolbar-group" role="tablist" aria-label="协同功能模块">
          {([
            ['rdws', '加密工作区包 (.rdws)', FileKey2],
            ['ncx', 'Navicat .ncx 导入 / 导出', Upload],
            ['sync', '团队协同同步 (Git / WebDAV / S3)', FolderGit2],
          ] as const).map(([id, label, Icon]) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={section === id}
              className={`db-tb-btn${section === id ? ' is-active' : ''}`}
              onClick={() => {
                setSection(id);
                setError('');
              }}
            >
              <Icon size={13} aria-hidden="true" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="db-p4-banner">
          <Notice tone="error">{error}</Notice>
        </div>
      )}
      {notice && (
        <div className="db-p4-banner">
          <Notice tone="good"><CheckCircle2 size={14} aria-hidden="true" />{notice}</Notice>
        </div>
      )}

      {/* Module 1: Encrypted .rdws Package */}
      {section === 'rdws' && (
        <div className="db-ws-scroll db-ws-two-col">
          {/* Export Card */}
          <form className="db-ws-card" onSubmit={(e) => void handleExportRdws(e)}>
            <div className="db-ws-card-head">
              <div>
                <h3><Download size={15} aria-hidden="true" />导出加密工作区包 (.rdws)</h3>
                <p>默认采用零凭据安全导出；按需勾选包含凭据时，强制使用 Argon2id + AES-256-GCM 端到端加密。</p>
              </div>
              <Badge tone={exportIncludeSecrets ? 'warn' : 'good'}>
                {exportIncludeSecrets ? '含加密凭据' : '默认零凭据'}
              </Badge>
            </div>

            <div className="db-ws-scope-grid" role="group" aria-label="选择导出资产范围">
              {SCOPE_OPTIONS.map(({ key, label }) => (
                <label key={key} className="rd-check">
                  <input
                    type="checkbox"
                    checked={exportScope[key]}
                    disabled={exportBusy}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setExportScope((prev) => ({ ...prev, [key]: checked }));
                    }}
                  />
                  {label}
                </label>
              ))}
            </div>

            <label className="rd-check">
              <input
                type="checkbox"
                checked={exportIncludeSecrets}
                disabled={exportBusy}
                onChange={(e) => setExportIncludeSecrets(e.currentTarget.checked)}
              />
              <Lock size={13} aria-hidden="true" />
              包含连接密码与敏感凭据（强制要求 ≥ 8 位加密口令）
            </label>

            <div className="rd-fields">
              <label>
                {exportIncludeSecrets ? '工作区加密口令（必填，≥ 8 位）' : '工作区加密口令（可选，留空明文导出）'}
                <input
                  type="password"
                  autoComplete="new-password"
                  aria-label="导出工作区加密口令"
                  placeholder={exportIncludeSecrets ? '至少 8 位高强度口令' : '留空则导出无凭据明文 .rdws'}
                  value={exportPassphrase}
                  disabled={exportBusy}
                  onChange={(e) => setExportPassphrase(e.currentTarget.value)}
                />
              </label>
              <label>
                确认加密口令
                <input
                  type="password"
                  autoComplete="new-password"
                  aria-label="确认导出加密口令"
                  placeholder="再次输入口令以防误输"
                  value={exportConfirmPassphrase}
                  disabled={exportBusy || (!exportIncludeSecrets && !exportPassphrase)}
                  onChange={(e) => setExportConfirmPassphrase(e.currentTarget.value)}
                />
              </label>
            </div>

            {exportPassphraseIssue && <Notice tone="warn">{exportPassphraseIssue}</Notice>}

            <div className="db-ws-actions">
              <button
                type="submit"
                className="rd-button primary"
                disabled={exportBusy || selectedScopeCount === 0 || Boolean(exportPassphraseIssue)}
              >
                {exportBusy ? <Spinner /> : <Download size={14} aria-hidden="true" />}
                导出工作区包 (.rdws)
              </button>
            </div>

            {exportResult && (
              <div className="db-ws-result-box">
                <div className="db-toolbar-group">
                  <strong>最近导出统计</strong>
                  <Badge tone="good">{bytesLabel(exportResult.bytesWritten)}</Badge>
                  <Badge tone={exportResult.encrypted ? 'info' : 'neutral'}>
                    {exportResult.encrypted ? '已加密' : '未加密'}
                  </Badge>
                </div>
                <AssetCountsStrip counts={exportResult.counts} />
              </div>
            )}
          </form>

          {/* Import Card */}
          <div className="db-ws-card">
            <div className="db-ws-card-head">
              <div>
                <h3><Upload size={15} aria-hidden="true" />导入工作区包（预演 → 合并）</h3>
                <p>先只读预演资产统计与同名冲突（绝不回显明文凭据），核对策略后再安全合并。</p>
              </div>
            </div>

            <div className="key-picker">
              <button type="button" className="rd-button" disabled={importBusy} onClick={() => void handlePickRdwsForImport()}>
                <FolderOpen size={14} aria-hidden="true" />选择 .rdws 工作区包
              </button>
              <span>{importFileName || '尚未选择工作区包'}</span>
            </div>

            <div className="rd-fields">
              <label className="db-span-2">
                解密口令（若该 .rdws 包已加密请填写）
                <input
                  type="password"
                  autoComplete="new-password"
                  aria-label="导入工作区解密口令"
                  placeholder="未加密包可留空"
                  value={importPassphrase}
                  disabled={importBusy}
                  onChange={(e) => setImportPassphrase(e.currentTarget.value)}
                />
              </label>
            </div>

            <div className="db-ws-actions">
              <button
                type="button"
                className="rd-button subtle-accent"
                disabled={!importFileToken || importBusy}
                onClick={() => void handlePreviewRdws()}
              >
                {importBusy ? <Spinner /> : <ShieldCheck size={14} aria-hidden="true" />}
                预演解析
              </button>
            </div>

            {importPreview && (
              <div className="db-ws-preview-box">
                <div className="db-toolbar-group">
                  <strong>预演结果</strong>
                  <Badge tone="info">格式 v{importPreview.formatVersion}</Badge>
                  <Badge tone={importPreview.encrypted ? 'good' : 'neutral'}>
                    {importPreview.encrypted ? 'AES-256-GCM 加密包' : '明文工作区包'}
                  </Badge>
                  <Badge tone={importPreview.hasSecrets ? 'warn' : 'neutral'}>
                    {importPreview.hasSecrets ? '含加密凭据（预览不回显）' : '不含凭据'}
                  </Badge>
                </div>

                <AssetCountsStrip counts={importPreview.counts} />

                {importPreview.warnings.length > 0 && (
                  <Notice tone="warn">{importPreview.warnings.join('；')}</Notice>
                )}

                {importPreview.conflicts.length > 0 && (
                  <div className="db-ws-conflict-wrap">
                    <strong>检测到 {importPreview.conflicts.length} 项同名冲突</strong>
                    <table className="db-mini-table" aria-label="工作区导入冲突表">
                      <thead>
                        <tr><th>资产类型</th><th>名称</th><th>说明</th></tr>
                      </thead>
                      <tbody>
                        {importPreview.conflicts.map((c, idx) => (
                          <tr key={`${c.kind}:${c.name}:${idx}`}>
                            <td>{DB_WORKSPACE_ASSET_LABELS[c.kind] ?? c.kind}</td>
                            <td><code>{c.name}</code></td>
                            <td>{c.reason || '本地已存在同名记录'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                <div className="rd-fields">
                  <label className="db-span-2">
                    冲突处理策略
                    <select
                      aria-label="工作区导入冲突策略"
                      value={importPolicy}
                      disabled={importBusy}
                      onChange={(e) => setImportPolicy(e.currentTarget.value as DbWorkspaceConflictPolicy)}
                    >
                      {(['skip', 'overwrite', 'rename'] as const).map((policy) => (
                        <option key={policy} value={policy}>{DB_WORKSPACE_CONFLICT_POLICY_LABELS[policy]}</option>
                      ))}
                    </select>
                  </label>
                </div>

                {importPreview.hasSecrets && (
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={importIncludeSecrets}
                      disabled={importBusy}
                      onChange={(e) => setImportIncludeSecrets(e.currentTarget.checked)}
                    />
                    解密并安全写入本机系统凭据库（不在界面回显）
                  </label>
                )}

                <div className="db-ws-actions">
                  <button
                    type="button"
                    className={`rd-button ${importPolicy === 'overwrite' && importPreview.conflicts.length > 0 ? 'danger' : 'primary'}`}
                    disabled={importBusy}
                    onClick={() => void handleApplyRdws()}
                  >
                    {importBusy ? <Spinner /> : <CheckCircle2 size={14} aria-hidden="true" />}
                    确认合并导入
                  </button>
                </div>
              </div>
            )}

            {importResult && (
              <div className="db-ws-result-box">
                <div className="db-toolbar-group">
                  <strong>导入完成报告</strong>
                  <Badge tone="good">安全写入凭据 {importResult.secretsImported} 项</Badge>
                </div>
                <AssetCountsStrip counts={importResult.imported} />
                {importResult.warnings.length > 0 && (
                  <Notice tone="warn">{importResult.warnings.join('；')}</Notice>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Module 2: Navicat .ncx Import & Export */}
      {section === 'ncx' && (
        <div className="db-ws-scroll">
          <div className="db-ws-card">
            <div className="db-ws-card-head">
              <div>
                <h3><Upload size={15} aria-hidden="true" />导入 Navicat 连接文件 (.ncx)</h3>
                <p>离线解析 Navicat 导出的 XML 连接拓扑与 SSH 跳板配置，已支持 Navicat 11（Blowfish）与 Navicat 12+（AES-128-CBC）密码解密；密码仅在确认导入时于核心内存安全解密并直入系统凭据库，预览与日志绝不暴露明文。</p>
              </div>
              <button
                type="button"
                className="rd-button primary"
                disabled={ncxBusy}
                onClick={() => void handlePickAndPreviewNcx()}
              >
                {ncxBusy ? <Spinner /> : <FolderOpen size={14} aria-hidden="true" />}
                选择 Navicat .ncx 文件
              </button>
            </div>

            {ncxFileName && (
              <div className="db-toolbar-group">
                <span>已选文件：<code>{ncxFileName}</code></span>
                {ncxPreview && (
                  <Badge tone="info">已勾选 {ncxSelected.size} / {supportedNcxCount} 条可导入连接</Badge>
                )}
              </div>
            )}

            {!ncxPreview && !ncxResult && (
              <EmptyState icon={<Upload size={22} />} title="尚未选择 .ncx 文件">
                在 Navicat 中选择「文件 → 导出连接」生成 .ncx 文件（兼容 Navicat 11 Blowfish 与 Navicat 12+ AES-128-CBC 密码格式），点击上方按钮即可预览并批量迁移至 RelayDock。
              </EmptyState>
            )}

            {ncxPreview && (
              <>
                {ncxPreview.warnings.length > 0 && (
                  <Notice tone="warn">{ncxPreview.warnings.join('；')}</Notice>
                )}

                <div className="db-toolbar-group">
                  <button
                    type="button"
                    className="db-tb-btn"
                    onClick={() => setNcxSelected(new Set(ncxPreview.connections.filter((c) => c.supported).map((c) => c.index)))}
                  >
                    全选支持项
                  </button>
                  <button type="button" className="db-tb-btn" onClick={() => setNcxSelected(new Set())}>
                    清空选择
                  </button>
                </div>

                <div className="db-grid-scroll">
                  <table className="db-data-table" aria-label="Navicat 连接预览表">
                    <thead>
                      <tr>
                        <th>导入</th>
                        <th>连接名称</th>
                        <th>源类型 → 映射引擎</th>
                        <th>地址与端口</th>
                        <th>用户名</th>
                        <th>密码状态</th>
                        <th>状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {ncxPreview.connections.map((item) => {
                        const checked = ncxSelected.has(item.index);
                        return (
                          <tr key={item.index}>
                            <td>
                              <input
                                type="checkbox"
                                aria-label={`选择导入连接 ${item.name}`}
                                checked={checked}
                                disabled={!item.supported || ncxBusy}
                                onChange={() => toggleNcxIndex(item.index)}
                              />
                            </td>
                            <td>
                              <strong>{item.name}</strong>
                              {item.sshHost && <small className="db-es-aliases">SSH: {item.sshHost}:{item.sshPort ?? 22}</small>}
                            </td>
                            <td>
                              <span>{item.sourceConnType}</span> →{' '}
                              {item.engine ? <Badge tone="info">{getEngineMeta(item.engine).label}</Badge> : <Badge tone="warn">暂不支持</Badge>}
                            </td>
                            <td><code>{item.host ? `${item.host}${item.port ? `:${item.port}` : ''}` : '本地'}</code></td>
                            <td>{item.username || '—'}</td>
                            <td>
                              {item.hasPassword ? (
                                <Badge tone={item.passwordDecryptable ? 'good' : 'warn'}>
                                  {item.passwordDecryptable ? '可安全解密入库' : '导入后需手动补录'}
                                </Badge>
                              ) : (
                                <Badge tone="neutral">无密码</Badge>
                              )}
                            </td>
                            <td>
                              {!item.supported ? (
                                <Badge tone="error">不支持</Badge>
                              ) : item.conflict ? (
                                <Badge tone="warn">存在同名冲突</Badge>
                              ) : (
                                <Badge tone="good">就绪</Badge>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="rd-fields">
                  <label>
                    导入目标分组
                    <select
                      aria-label="NCX 导入目标分组"
                      value={ncxTargetGroupId}
                      disabled={ncxBusy}
                      onChange={(e) => setNcxTargetGroupId(e.currentTarget.value)}
                    >
                      <option value="">保持原分组 / 未分组</option>
                      {groups.map((g) => (
                        <option key={g.id} value={g.id}>{g.name}</option>
                      ))}
                    </select>
                  </label>
                  <label>
                    同名冲突策略
                    <select
                      aria-label="NCX 冲突策略"
                      value={ncxConflictPolicy}
                      disabled={ncxBusy}
                      onChange={(e) => setNcxConflictPolicy(e.currentTarget.value as DbWorkspaceConflictPolicy)}
                    >
                      {(['skip', 'overwrite', 'rename'] as const).map((policy) => (
                        <option key={policy} value={policy}>{DB_WORKSPACE_CONFLICT_POLICY_LABELS[policy]}</option>
                      ))}
                    </select>
                  </label>
                </div>

                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={ncxDecryptPasswords}
                    disabled={ncxBusy}
                    onChange={(e) => setNcxDecryptPasswords(e.currentTarget.checked)}
                  />
                  安全解密 Navicat 11（Blowfish）/ 12+（AES-128-CBC）密码并直接存入本机系统凭据库（绝不在日志或界面回显）
                </label>

                <div className="db-ws-actions">
                  <button
                    type="button"
                    className="rd-button primary"
                    disabled={ncxBusy || ncxSelected.size === 0}
                    onClick={() => void handleApplyNcx()}
                  >
                    {ncxBusy ? <Spinner /> : <Upload size={14} aria-hidden="true" />}
                    导入所选连接 ({ncxSelected.size})
                  </button>
                </div>
              </>
            )}

            {ncxResult && (
              <div className="db-ws-result-box">
                <div className="db-toolbar-group">
                  <strong>.ncx 导入完成</strong>
                  <Badge tone="good">导入 {ncxResult.imported} 条</Badge>
                  <Badge tone="neutral">跳过 {ncxResult.skipped} 条</Badge>
                  <Badge tone="info">安全入库凭据 {ncxResult.secretsImported} 项</Badge>
                </div>
                {ncxResult.warnings.length > 0 && <Notice tone="warn">{ncxResult.warnings.join('；')}</Notice>}
              </div>
            )}
          </div>

          {/* Export to Navicat .ncx Card */}
          <div className="db-ws-card" aria-label="导出为 Navicat .ncx 连接文件">
            <div className="db-ws-card-head">
              <div>
                <h3><Download size={15} aria-hidden="true" />导出为 Navicat .ncx 连接文件</h3>
                <p>将选定的 RelayDock 数据库连接导出为标准 Navicat .ncx XML 文件，便于回迁至 Navicat 11 / 12+ 或跨工具共享拓扑配置。</p>
              </div>
              <Badge tone={ncxExportIncludePasswords ? 'warn' : 'good'}>
                {ncxExportIncludePasswords ? '含 Navicat 加密密码' : '默认不含密码'}
              </Badge>
            </div>

            {exportableConnections.length === 0 ? (
              <EmptyState icon={<Download size={20} />} title="暂无可导出的数据库连接">
                请先在数据库工作台中创建至少一个连接配置，再导出为 Navicat .ncx 文件。
              </EmptyState>
            ) : (
              <>
                <div className="db-toolbar-group">
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={ncxExportBusy}
                    onClick={() => setNcxExportSelected(new Set(exportableConnections.map((c) => c.id)))}
                  >
                    全选连接
                  </button>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={ncxExportBusy}
                    onClick={() => setNcxExportSelected(new Set())}
                  >
                    取消全选
                  </button>
                  <Badge tone="info">已选 {ncxExportSelected.size} / {exportableConnections.length} 条连接</Badge>
                </div>

                <ul className="db-ncx-export-list" aria-label="可导出的数据库连接列表">
                  {exportableConnections.map((conn) => {
                    const checked = ncxExportSelected.has(conn.id);
                    const meta = getEngineMeta(conn.engine);
                    return (
                      <li key={conn.id} className={`db-ncx-export-item${checked ? ' is-checked' : ''}`}>
                        <label>
                          <input
                            type="checkbox"
                            aria-label={`选择导出连接 ${conn.name}`}
                            checked={checked}
                            disabled={ncxExportBusy}
                            onChange={() => toggleNcxExportConn(conn.id)}
                          />
                          <strong>{conn.name}</strong>
                          <Badge tone="info">{meta.shortLabel}</Badge>
                          <code>{conn.host ? `${conn.host}${conn.port ? `:${conn.port}` : ''}` : conn.fileName || '本地'}</code>
                          {conn.passwordSet && <Badge tone="neutral">已存密码</Badge>}
                        </label>
                      </li>
                    );
                  })}
                </ul>

                <div className="rd-fields">
                  <label className="db-span-2">
                    Navicat 兼容格式版本
                    <select
                      aria-label="Navicat 兼容格式版本"
                      value={ncxExportVersion}
                      disabled={ncxExportBusy}
                      onChange={(e) => setNcxExportVersion(e.currentTarget.value as '12' | '11')}
                    >
                      <option value="12">Navicat 12+（AES-128-CBC 格式，推荐）</option>
                      <option value="11">Navicat 11（Blowfish 兼容格式）</option>
                    </select>
                  </label>
                </div>

                <label className="rd-check">
                  <input
                    type="checkbox"
                    aria-label="导出包含 Navicat 加密密码"
                    checked={ncxExportIncludePasswords}
                    disabled={ncxExportBusy}
                    onChange={(e) => setNcxExportIncludePasswords(e.currentTarget.checked)}
                  />
                  <Lock size={13} aria-hidden="true" />
                  包含加密密码（使用所选 Navicat 格式写入 .ncx 文件）
                </label>

                {ncxExportIncludePasswords && (
                  <Notice tone="warn">
                    <AlertTriangle size={14} aria-hidden="true" />
                    安全提示：Navicat .ncx 使用客户端通用固定密钥算法加密密码，任何持有导出文件的人均可解码还原密码。请仅在可信环境下使用并妥善保管，团队分发建议优先使用端到端加密的「.rdws 工作区包」。
                  </Notice>
                )}

                <div className="db-ws-actions">
                  <button
                    type="button"
                    className="rd-button primary"
                    disabled={ncxExportBusy || ncxExportSelected.size === 0}
                    onClick={() => void handleExportNcx()}
                  >
                    {ncxExportBusy ? <Spinner /> : <Download size={14} aria-hidden="true" />}
                    导出为 .ncx 文件 ({ncxExportSelected.size})
                  </button>
                </div>
              </>
            )}

            {ncxExportResult && (
              <div className="db-ws-result-box">
                <div className="db-toolbar-group">
                  <strong>.ncx 导出完成</strong>
                  <Badge tone="good">导出 {ncxExportResult.exportedCount} 条连接</Badge>
                  <Badge tone="info">{bytesLabel(ncxExportResult.bytesWritten)}</Badge>
                </div>
                {ncxExportResult.warnings && ncxExportResult.warnings.length > 0 && (
                  <Notice tone="warn">{ncxExportResult.warnings.join('；')}</Notice>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Module 3: Team Sync (Git Dir / WebDAV / S3) */}
      {section === 'sync' && (
        <div className="db-ws-scroll db-ws-two-col">
          <form className="db-ws-card" onSubmit={(e) => void handleSaveSyncConfig(e)}>
            <div className="db-ws-card-head">
              <div>
                <h3><FolderGit2 size={15} aria-hidden="true" />团队协同同步配置</h3>
                <p>支持 Git 本地确定性目录树、WebDAV 与 S3 兼容对象存储加密同步，无任何云账号锁定。</p>
              </div>
              <button type="button" className="db-tb-btn" disabled={syncLoading} onClick={() => void loadSyncConfig()}>
                {syncLoading ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}重新加载
              </button>
            </div>

            {savedSyncConfig && (
              <div className="db-ws-status-strip">
                <Badge tone={savedSyncConfig.mode === 'disabled' ? 'neutral' : 'good'}>
                  {DB_WORKSPACE_SYNC_MODE_LABELS[savedSyncConfig.mode]}
                </Badge>
                <span>最近同步：{savedSyncConfig.lastSyncedAt ? timeLabel(savedSyncConfig.lastSyncedAt, 'date') : '尚未执行'}</span>
                {savedSyncConfig.lastStatus && <code>{savedSyncConfig.lastStatus}</code>}
              </div>
            )}

            <label className="db-field">
              <span>同步后端方式</span>
              <select
                aria-label="团队协同同步方式"
                value={syncDraft.mode}
                disabled={syncSaving}
                onChange={(e) => {
                  const nextMode = e.currentTarget.value as DbWorkspaceSyncMode;
                  setSyncDraft((prev) => ({
                    ...prev,
                    mode: nextMode,
                    encryptRemote: nextMode === 'git_dir' ? false : prev.encryptRemote ?? true,
                  }));
                  if (nextMode !== 'git_dir') {
                    setPendingDirToken(undefined);
                  }
                  setError('');
                }}
              >
                {(['disabled', 'git_dir', 'webdav', 's3'] as const).map((m) => (
                  <option key={m} value={m}>{DB_WORKSPACE_SYNC_MODE_LABELS[m]}</option>
                ))}
              </select>
            </label>

            {syncDraft.mode === 'git_dir' && (
              <div className="db-ws-mode-box">
                <div className="key-picker">
                  <button type="button" className="rd-button" disabled={syncSaving} onClick={() => void handlePickGitSyncDir()}>
                    <FolderOpen size={14} aria-hidden="true" />选择 Git 同步目录
                  </button>
                  <span>{pickedDirName || savedSyncConfig?.gitDir || '尚未选择同步目录'}</span>
                </div>
                <small className="db-engine-hint">
                  将按对象拆分为确定性 JSON/SQL 文件树（默认零凭据），便于团队直接通过 Git 提交、代码评审与分支合并。
                </small>
              </div>
            )}

            {syncDraft.mode === 'webdav' && (
              <div className="db-ws-mode-box">
                <Notice tone="info">
                  URL 严禁内嵌用户名、密码或查询令牌；WebDAV 密码 / Bearer 令牌请填写在下方独立「认证密钥」输入框。
                </Notice>
                <div className="rd-fields">
                  <label className="db-span-2">
                    WebDAV 服务地址
                    <input
                      aria-label="WebDAV 服务地址"
                      inputMode="url"
                      spellCheck={false}
                      placeholder="https://dav.example.com/relaydock/"
                      value={syncDraft.webdavUrl ?? ''}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setSyncDraft((prev) => ({ ...prev, webdavUrl: value }));
                      }}
                    />
                  </label>
                  <label className="db-span-2">
                    WebDAV 用户名（可选，Bearer 认证可留空）
                    <input
                      aria-label="WebDAV 用户名"
                      autoComplete="off"
                      placeholder="team-sync"
                      value={syncDraft.webdavUser ?? ''}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setSyncDraft((prev) => ({ ...prev, webdavUser: value }));
                      }}
                    />
                  </label>
                </div>
                {webdavUrlIssue && <small className="db-field-error">{webdavUrlIssue}</small>}
              </div>
            )}

            {syncDraft.mode === 's3' && (
              <div className="db-ws-mode-box">
                <Notice tone="info">
                  S3 Endpoint 严禁内嵌凭据、查询参数或片段；Secret Access Key 请填写在下方独立「认证密钥」输入框（通过 AWS SigV4 签名通信）。
                </Notice>
                <div className="rd-fields">
                  <label className="db-span-2">
                    S3 Endpoint 地址
                    <input
                      aria-label="S3 Endpoint 地址"
                      inputMode="url"
                      spellCheck={false}
                      placeholder="https://s3.amazonaws.com"
                      value={syncDraft.s3Endpoint ?? ''}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setSyncDraft((prev) => ({ ...prev, s3Endpoint: value }));
                      }}
                    />
                  </label>
                  <label>
                    区域 (Region)
                    <input
                      aria-label="S3 区域"
                      placeholder="us-east-1"
                      value={syncDraft.s3Region ?? ''}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setSyncDraft((prev) => ({ ...prev, s3Region: value }));
                      }}
                    />
                  </label>
                  <label>
                    存储桶 (Bucket)
                    <input
                      aria-label="S3 存储桶"
                      placeholder="relaydock-team"
                      value={syncDraft.s3Bucket ?? ''}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setSyncDraft((prev) => ({ ...prev, s3Bucket: value }));
                      }}
                    />
                  </label>
                  <label>
                    对象前缀 (Prefix，可选)
                    <input
                      aria-label="S3 对象前缀"
                      placeholder="workspace/"
                      value={syncDraft.s3Prefix ?? ''}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setSyncDraft((prev) => ({ ...prev, s3Prefix: value }));
                      }}
                    />
                  </label>
                  <label>
                    Access Key ID
                    <input
                      aria-label="S3 Access Key ID"
                      autoComplete="off"
                      placeholder="AKIA..."
                      value={syncDraft.s3AccessKey ?? ''}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const value = e.currentTarget.value;
                        setSyncDraft((prev) => ({ ...prev, s3AccessKey: value }));
                      }}
                    />
                  </label>
                </div>
                {s3EndpointIssue && <small className="db-field-error">{s3EndpointIssue}</small>}
              </div>
            )}

            {syncDraft.mode !== 'disabled' && (
              <>
                <div className="db-inline-checks">
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={Boolean(syncDraft.encryptRemote)}
                      disabled={syncSaving}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        setSyncDraft((prev) => ({
                          ...prev,
                          encryptRemote: checked,
                          ...(!checked ? { includeSecrets: false } : {}),
                        }));
                      }}
                    />
                    启用远端快照端到端加密 (Argon2id + AES-256-GCM)
                  </label>
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={Boolean(syncDraft.includeSecrets)}
                      disabled={syncSaving || !syncDraft.encryptRemote}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        setSyncDraft((prev) => ({ ...prev, includeSecrets: checked }));
                      }}
                    />
                    同步加密后的数据库连接凭据
                  </label>
                </div>

                {(syncDraft.mode === 'webdav' || syncDraft.mode === 's3') && (
                  <div className="db-ws-secret-box">
                    <label className="db-field">
                      <span>{syncDraft.mode === 's3' ? 'S3 Secret Access Key（独立安全通道）' : 'WebDAV 认证密码 / Bearer 令牌（独立安全通道）'}</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        aria-label="认证密码或 Secret Key"
                        placeholder={savedSyncConfig?.hasAuthSecret ? '已安全托管于系统凭据库（不回显），留空保持不变' : '请输入认证密钥'}
                        value={syncAuthSecret}
                        disabled={syncSaving || clearAuthSecret}
                        onChange={(e) => {
                          setSyncAuthSecret(e.currentTarget.value);
                          setClearAuthSecret(false);
                        }}
                      />
                    </label>
                    {savedSyncConfig?.hasAuthSecret && (
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={clearAuthSecret}
                          disabled={syncSaving}
                          onChange={(e) => {
                            setClearAuthSecret(e.currentTarget.checked);
                            if (e.currentTarget.checked) setSyncAuthSecret('');
                          }}
                        />
                        清除已保存的认证密钥
                      </label>
                    )}
                  </div>
                )}

                {(syncDraft.encryptRemote || savedSyncConfig?.hasPassphrase) && (
                  <div className="db-ws-secret-box">
                    <label className="db-field">
                      <span>远端同步加密口令（独立安全通道）</span>
                      <input
                        type="password"
                        autoComplete="new-password"
                        aria-label="远端同步加密口令"
                        placeholder={savedSyncConfig?.hasPassphrase ? '已安全托管于系统凭据库（不回显），留空保持不变' : '请输入至少 8 位加密口令'}
                        value={syncPassphrase}
                        disabled={syncSaving || clearPassphrase}
                        onChange={(e) => {
                          setSyncPassphrase(e.currentTarget.value);
                          setClearPassphrase(false);
                        }}
                      />
                    </label>
                    {savedSyncConfig?.hasPassphrase && (
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={clearPassphrase}
                          disabled={syncSaving}
                          onChange={(e) => {
                            setClearPassphrase(e.currentTarget.checked);
                            if (e.currentTarget.checked) setSyncPassphrase('');
                          }}
                        />
                        清除已保存的加密口令
                      </label>
                    )}
                  </div>
                )}
              </>
            )}

            <div className="db-ws-actions">
              <button
                type="submit"
                className="rd-button primary"
                disabled={syncSaving || Boolean(webdavUrlIssue) || Boolean(s3EndpointIssue)}
              >
                {syncSaving ? <Spinner /> : <Save size={14} aria-hidden="true" />}
                保存同步配置
              </button>
            </div>
          </form>

          {/* Sync Run Panel */}
          <div className="db-ws-card">
            <div className="db-ws-card-head">
              <div>
                <h3><RefreshCw size={15} aria-hidden="true" />执行协同同步操作</h3>
                <p>一键检查本地与远端差异状态，或执行安全推送（Push）与拉取合并（Pull）。</p>
              </div>
            </div>

            <label className="db-field">
              <span>拉取 (Pull) 冲突处理策略</span>
              <select
                aria-label="拉取冲突处理策略"
                value={pullConflictPolicy}
                disabled={Boolean(syncRunning)}
                onChange={(e) => setPullConflictPolicy(e.currentTarget.value as DbWorkspaceConflictPolicy)}
              >
                {(['skip', 'overwrite', 'rename'] as const).map((policy) => (
                  <option key={policy} value={policy}>{DB_WORKSPACE_CONFLICT_POLICY_LABELS[policy]}</option>
                ))}
              </select>
            </label>

            <div className="db-ws-actions">
              <button
                type="button"
                className="rd-button"
                disabled={Boolean(syncRunning) || syncDraft.mode === 'disabled'}
                onClick={() => void handleRunSync('status')}
              >
                {syncRunning === 'status' ? <Spinner /> : <RefreshCw size={14} aria-hidden="true" />}
                检查状态 (status)
              </button>
              <button
                type="button"
                className="rd-button subtle-accent"
                disabled={Boolean(syncRunning) || syncDraft.mode === 'disabled'}
                onClick={() => void handleRunSync('push')}
              >
                {syncRunning === 'push' ? <Spinner /> : <Upload size={14} aria-hidden="true" />}
                推送 (push)
              </button>
              <button
                type="button"
                className="rd-button primary"
                disabled={Boolean(syncRunning) || syncDraft.mode === 'disabled'}
                onClick={() => void handleRunSync('pull')}
              >
                {syncRunning === 'pull' ? <Spinner /> : <Download size={14} aria-hidden="true" />}
                拉取 (pull)
              </button>
            </div>

            {!syncRunResult ? (
              <EmptyState icon={<Cloud size={20} />} title="尚未执行同步">
                保存同步配置后，可点击上方按钮检查变更状态、推送本地资产或拉取团队最新配置。
              </EmptyState>
            ) : (
              <div className="db-ws-result-box">
                <div className="db-toolbar-group">
                  <strong>最近执行结果</strong>
                  <Badge tone="info">{syncRunResult.direction.toUpperCase()}</Badge>
                  <Badge tone="neutral">{DB_WORKSPACE_SYNC_MODE_LABELS[syncRunResult.mode]}</Badge>
                  <small>{timeLabel(syncRunResult.syncedAt, 'date')}</small>
                </div>
                <p>{syncRunResult.summary}</p>

                {syncRunResult.warnings.length > 0 && (
                  <Notice tone="warn"><AlertTriangle size={14} aria-hidden="true" />{syncRunResult.warnings.join('；')}</Notice>
                )}

                {syncRunResult.filesChanged.length > 0 && (
                  <div className="db-ws-files-box">
                    <strong>变更文件 ({syncRunResult.filesChanged.length})</strong>
                    <ul className="db-ws-file-list">
                      {syncRunResult.filesChanged.map((file) => (
                        <li key={file}><code>{file}</code></li>
                      ))}
                    </ul>
                  </div>
                )}

                {syncRunResult.conflicts.length > 0 && (
                  <div className="db-ws-conflict-wrap">
                    <strong>同步冲突明细 ({syncRunResult.conflicts.length})</strong>
                    <table className="db-mini-table" aria-label="同步冲突明细表">
                      <thead>
                        <tr><th>类型</th><th>名称</th><th>原因</th></tr>
                      </thead>
                      <tbody>
                        {syncRunResult.conflicts.map((c, idx) => (
                          <tr key={`${c.kind}:${c.name}:${idx}`}>
                            <td>{DB_WORKSPACE_ASSET_LABELS[c.kind] ?? c.kind}</td>
                            <td><code>{c.name}</code></td>
                            <td>{c.reason || '同名冲突'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
