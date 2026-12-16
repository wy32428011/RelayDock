import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, Check, Copy, Database, Eye, KeyRound, Lock, Plus, RefreshCw,
  Shield, ShieldAlert, Trash2, Unlock, UserPlus, Users,
} from 'lucide-react';
import type {
  Bridge,
  DbAdminChangeAction,
  DbAdminChangeSpec,
  DbAdminInspectGrantsResult,
  DbAdminPreviewGrantDDLResult,
  DbColumnDef,
  DbConnection,
  DbPrivilegeGrant,
  DbPrivilegeScope,
  DbRoleInfo,
  DbUserInfo,
} from '@relaydock/protocol';
import { extractFaultCode, faultText } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  DB_ADMIN_ACTION_LABELS,
  DB_ENV_META,
  DB_PRIVILEGE_SCOPE_LABELS,
  getEngineMeta,
} from './utils';

const EMPTY_CONNECTIONS: DbConnection[] = [];
const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] as const;

function getAdminActionLabel(action: DbAdminChangeAction): string {
  if (action === 'clone_user') return '克隆用户';
  return DB_ADMIN_ACTION_LABELS[action] ?? action;
}

export interface DbUserAdminPaneProps {
  api: Bridge;
  connections?: DbConnection[];
  defaultConnectionId?: string;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

type PrincipalSelection =
  | { kind: 'user'; name: string; host?: string }
  | { kind: 'role'; name: string; host?: string };

const REDIS_QUICK_RULES = [
  { token: '+@all', label: '全部命令 (+@all)' },
  { token: '+@read', label: '读命令 (+@read)' },
  { token: '+@write', label: '写命令 (+@write)' },
  { token: '+@admin', label: '管理命令 (+@admin)' },
  { token: '-@dangerous', label: '禁止高危 (-@dangerous)' },
  { token: '-FLUSHALL', label: '禁 FLUSHALL' },
  { token: '-FLUSHDB', label: '禁 FLUSHDB' },
] as const;

function sanitizeChangeSpec(change: DbAdminChangeSpec): DbAdminChangeSpec {
  const out: DbAdminChangeSpec = {
    action: change.action,
    principalName: change.principalName.trim(),
  };
  if (change.host?.trim()) out.host = change.host.trim();
  if (change.principalKind) out.principalKind = change.principalKind;
  if (change.authPlugin?.trim()) out.authPlugin = change.authPlugin.trim();
  if (change.hasPassword !== undefined) out.hasPassword = change.hasPassword;
  if (change.locked !== undefined) out.locked = change.locked;
  if (change.superuser !== undefined) out.superuser = change.superuser;
  if (change.canLogin !== undefined) out.canLogin = change.canLogin;
  if (change.canCreateDb !== undefined) out.canCreateDb = change.canCreateDb;
  if (change.canCreateRole !== undefined) out.canCreateRole = change.canCreateRole;
  if (typeof change.maxConnections === 'number' && Number.isInteger(change.maxConnections)) {
    out.maxConnections = change.maxConnections;
  }
  if (change.validUntil?.trim()) out.validUntil = change.validUntil.trim();
  if (change.roles && change.roles.length > 0) {
    const cleanRoles = change.roles.map((r) => r.trim()).filter(Boolean);
    if (cleanRoles.length > 0) out.roles = cleanRoles;
  }
  if (change.scope) out.scope = change.scope;
  if (change.database?.trim()) out.database = change.database.trim();
  if (change.schema?.trim()) out.schema = change.schema.trim();
  if (change.objectKind) out.objectKind = change.objectKind;
  if (change.objectName?.trim()) out.objectName = change.objectName.trim();
  if (change.columns && change.columns.length > 0) {
    const cleanCols = change.columns.map((c) => c.trim()).filter(Boolean);
    if (cleanCols.length > 0) out.columns = cleanCols;
  }
  if (change.privileges && change.privileges.length > 0) {
    const cleanPrivs = change.privileges.map((p) => p.trim()).filter(Boolean);
    if (cleanPrivs.length > 0) out.privileges = cleanPrivs;
  }
  if (change.withGrantOption) out.withGrantOption = true;
  if (change.redisAclRules && change.redisAclRules.length > 0) {
    const cleanRules = change.redisAclRules.map((r) => r.trim()).filter(Boolean);
    if (cleanRules.length > 0) out.redisAclRules = cleanRules;
  }
  if (change.sourceUser?.trim()) out.sourceUser = change.sourceUser.trim();
  if (change.sourceHost?.trim()) out.sourceHost = change.sourceHost.trim();
  if (change.copyGrants !== undefined) out.copyGrants = change.copyGrants;
  if (change.ifExists !== undefined) out.ifExists = change.ifExists;
  if (change.ifNotExists !== undefined) out.ifNotExists = change.ifNotExists;
  return out;
}

export function DbUserAdminPane({
  api,
  connections = EMPTY_CONNECTIONS,
  defaultConnectionId,
  onLog,
}: DbUserAdminPaneProps) {
  const initialConnId = useMemo(() => {
    if (defaultConnectionId && connections.some((c) => c.id === defaultConnectionId)) return defaultConnectionId;
    return connections[0]?.id ?? '';
  }, [connections, defaultConnectionId]);

  const [connectionId, setConnectionId] = useState(initialConnId);
  const [users, setUsers] = useState<DbUserInfo[]>([]);
  const [roles, setRoles] = useState<DbRoleInfo[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [unsupported, setUnsupported] = useState(false);
  const [listFilter, setListFilter] = useState('');
  const [selected, setSelected] = useState<PrincipalSelection>();

  // Inspect grants for selected principal
  const [inspectResult, setInspectResult] = useState<DbAdminInspectGrantsResult>();
  const [loadingGrants, setLoadingGrants] = useState(false);

  // Grant/Revoke matrix state (Relational / Mongo)
  const [matrixMode, setMatrixMode] = useState<'grant' | 'revoke'>('grant');
  const [scope, setScope] = useState<DbPrivilegeScope>('database');
  const [targetDb, setTargetDb] = useState('');
  const [targetSchema, setTargetSchema] = useState('');
  const [targetObject, setTargetObject] = useState('');
  const [targetColumns, setTargetColumns] = useState('');
  const [selectedPrivs, setSelectedPrivs] = useState<string[]>(['SELECT']);
  const [selectedRoleGrants, setSelectedRoleGrants] = useState<string[]>([]);
  const [withGrantOption, setWithGrantOption] = useState(false);

  // Metadata-driven selectors & column-level privilege matrix
  const [metaDatabases, setMetaDatabases] = useState<string[]>([]);
  const [metaSchemas, setMetaSchemas] = useState<string[]>([]);
  const [metaTables, setMetaTables] = useState<string[]>([]);
  const [metaColumns, setMetaColumns] = useState<DbColumnDef[]>([]);
  const [loadingMetaDbs, setLoadingMetaDbs] = useState(false);
  const [loadingMetaTables, setLoadingMetaTables] = useState(false);
  const [loadingMetaCols, setLoadingMetaCols] = useState(false);
  const [columnPrivMatrix, setColumnPrivMatrix] = useState<Record<string, string[]>>({});

  // Redis ACL editor state
  const [redisEnabled, setRedisEnabled] = useState(true);
  const [redisKeyPatterns, setRedisKeyPatterns] = useState('~*');
  const [redisRuleTokens, setRedisRuleTokens] = useState<string[]>(['+@read', '-@dangerous']);
  const [redisCustomToken, setRedisCustomToken] = useState('');
  const [redisPassword, setRedisPassword] = useState('');

  // Create User / Role & Change Password dialogs
  const [createMode, setCreateMode] = useState<'user' | 'role' | 'password'>();
  const [draftName, setDraftName] = useState('');
  const [draftHost, setDraftHost] = useState('%');
  const [draftPassword, setDraftPassword] = useState('');
  const [draftSuperuser, setDraftSuperuser] = useState(false);
  const [draftCanLogin, setDraftCanLogin] = useState(true);
  const [draftCanCreateDb, setDraftCanCreateDb] = useState(false);

  // Clone User modal state
  const [cloneSource, setCloneSource] = useState<DbUserInfo>();
  const [cloneTargetUser, setCloneTargetUser] = useState('');
  const [cloneTargetHost, setCloneTargetHost] = useState('%');
  const [clonePassword, setClonePassword] = useState('');
  const [cloneCopyGrants, setCloneCopyGrants] = useState(true);

  // Mandatory Preview-Before-Apply confirmation modal
  const [pendingPreview, setPendingPreview] = useState<{
    change: DbAdminChangeSpec;
    password?: string;
    preview: DbAdminPreviewGrantDDLResult;
  }>();
  const [previewBusy, setPreviewBusy] = useState(false);
  const [applyBusy, setApplyBusy] = useState(false);

  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = connections.find((c) => c.id === connectionId);
  const isSqlite = selectedConn?.engine === 'sqlite';
  const isUnsupportedAdminEngine =
    isSqlite ||
    selectedConn?.engine === 'dm' ||
    selectedConn?.engine === 'elasticsearch';
  const isRedis = selectedConn?.engine === 'redis';
  const isMysqlFamily =
    selectedConn?.engine === 'mysql' ||
    selectedConn?.engine === 'mariadb' ||
    selectedConn?.engine === 'tidb' ||
    selectedConn?.engine === 'oceanbase_mysql';
  const hasSchemas = selectedConn ? getEngineMeta(selectedConn.engine).hasSchemas : false;

  // Keep selected connection valid when connections prop changes
  useEffect(() => {
    if (connectionId && connections.some((c) => c.id === connectionId)) return;
    if (defaultConnectionId && connections.some((c) => c.id === defaultConnectionId)) {
      setConnectionId(defaultConnectionId);
      return;
    }
    setConnectionId(connections[0]?.id ?? '');
  }, [connectionId, connections, defaultConnectionId]);

  const loadPrincipals = useCallback(async () => {
    if (!connectionId || isUnsupportedAdminEngine) {
      setUsers([]);
      setRoles([]);
      setSelected(undefined);
      setInspectResult(undefined);
      setUnsupported(isUnsupportedAdminEngine);
      return;
    }
    setLoadingList(true);
    setUnsupported(false);
    setError('');
    try {
      const [usersRes, rolesRes] = await Promise.all([
        api.call('db.admin.listUsers', { connectionId }),
        isRedis
          ? Promise.resolve({ roles: [] as DbRoleInfo[], engine: 'redis' as const })
          : api.call('db.admin.listRoles', { connectionId }).catch(() => ({ roles: [] as DbRoleInfo[], engine: selectedConn?.engine ?? 'mysql' })),
      ]);
      const nextUsers = usersRes.users ?? [];
      const nextRoles = rolesRes.roles ?? [];
      setUsers(nextUsers);
      setRoles(nextRoles);
      setSelected((prev) => {
        if (prev?.kind === 'user' && nextUsers.some((u) => u.name === prev.name && u.host === prev.host)) return prev;
        if (prev?.kind === 'role' && nextRoles.some((r) => r.name === prev.name)) return prev;
        if (nextUsers[0]) return { kind: 'user', name: nextUsers[0].name, host: nextUsers[0].host };
        if (nextRoles[0]) return { kind: 'role', name: nextRoles[0].name, host: nextRoles[0].host };
        return undefined;
      });
    } catch (cause) {
      if (extractFaultCode(cause) === 'DB_ADMIN_UNSUPPORTED') {
        setUnsupported(true);
      } else {
        setError(faultText(cause));
      }
    } finally {
      setLoadingList(false);
    }
  }, [api, connectionId, isRedis, isUnsupportedAdminEngine, selectedConn?.engine]);

  useEffect(() => {
    void loadPrincipals();
  }, [loadPrincipals]);

  // Load real database list via db.meta.listObjects(kind: 'database')
  useEffect(() => {
    if (!connectionId || isUnsupportedAdminEngine || isRedis) {
      setMetaDatabases([]);
      setMetaSchemas([]);
      setMetaTables([]);
      setMetaColumns([]);
      setColumnPrivMatrix({});
      return;
    }
    let cancelled = false;
    setLoadingMetaDbs(true);
    api.call('db.meta.listObjects', { connectionId, kind: 'database' })
      .then((res) => {
        if (cancelled) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        const names = Array.from(new Set(items.map((item) => item.name).filter(Boolean)));
        setMetaDatabases(names);
      })
      .catch(() => {
        if (!cancelled) setMetaDatabases([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingMetaDbs(false);
      });
    return () => { cancelled = true; };
  }, [api, connectionId, isRedis, isUnsupportedAdminEngine]);

  // Load schema list when engine supports schemas
  useEffect(() => {
    if (!connectionId || isUnsupportedAdminEngine || isRedis || !hasSchemas) {
      setMetaSchemas([]);
      return;
    }
    const dbArg = targetDb.trim();
    if (dbArg === '*') {
      setMetaSchemas([]);
      return;
    }
    const effectiveDb = dbArg || selectedConn?.databaseName || undefined;
    let cancelled = false;
    api.call('db.meta.listObjects', {
      connectionId,
      ...(effectiveDb ? { database: effectiveDb } : {}),
      kind: 'schema',
    })
      .then((res) => {
        if (cancelled) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        setMetaSchemas(Array.from(new Set(items.map((item) => item.name).filter(Boolean))));
      })
      .catch(() => {
        if (!cancelled) setMetaSchemas([]);
      });
    return () => { cancelled = true; };
  }, [api, connectionId, hasSchemas, isRedis, isUnsupportedAdminEngine, selectedConn?.databaseName, targetDb]);

  // Load table / collection / routine list via db.meta.listObjects
  useEffect(() => {
    if (
      !connectionId ||
      isUnsupportedAdminEngine ||
      isRedis ||
      (scope !== 'table' && scope !== 'column' && scope !== 'routine' && scope !== 'collection')
    ) {
      setMetaTables([]);
      return;
    }
    const dbArg = targetDb.trim();
    if (dbArg === '*') {
      setMetaTables([]);
      return;
    }
    const effectiveDb = dbArg || selectedConn?.databaseName || undefined;
    const effectiveSchema = targetSchema.trim() && targetSchema.trim() !== '*' ? targetSchema.trim() : undefined;
    const objectKind = scope === 'collection' ? 'collection' : scope === 'routine' ? 'procedure' : 'table';
    let cancelled = false;
    setLoadingMetaTables(true);
    api.call('db.meta.listObjects', {
      connectionId,
      ...(effectiveDb ? { database: effectiveDb } : {}),
      ...(effectiveSchema ? { schema: effectiveSchema } : {}),
      kind: objectKind,
    })
      .then((res) => {
        if (cancelled) return;
        const items = Array.isArray(res?.items) ? res.items : [];
        setMetaTables(Array.from(new Set(items.map((item) => item.name).filter(Boolean))));
      })
      .catch(() => {
        if (!cancelled) setMetaTables([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingMetaTables(false);
      });
    return () => { cancelled = true; };
  }, [api, connectionId, isRedis, isUnsupportedAdminEngine, scope, selectedConn?.databaseName, targetDb, targetSchema]);

  // Load column definitions via db.meta.inspectObject when scope === 'column' and table selected
  useEffect(() => {
    const cleanObj = targetObject.trim();
    if (
      !connectionId ||
      isUnsupportedAdminEngine ||
      isRedis ||
      scope !== 'column' ||
      !cleanObj ||
      cleanObj === '*'
    ) {
      setMetaColumns([]);
      return;
    }
    const dbArg = targetDb.trim();
    const effectiveDb = dbArg && dbArg !== '*' ? dbArg : selectedConn?.databaseName || undefined;
    const effectiveSchema = targetSchema.trim() && targetSchema.trim() !== '*' ? targetSchema.trim() : undefined;
    let cancelled = false;
    setLoadingMetaCols(true);
    api.call('db.meta.inspectObject', {
      connectionId,
      ...(effectiveDb ? { database: effectiveDb } : {}),
      ...(effectiveSchema ? { schema: effectiveSchema } : {}),
      kind: 'table',
      name: cleanObj,
    })
      .then((res) => {
        if (cancelled) return;
        const cols = Array.isArray(res?.columns) ? res.columns : [];
        setMetaColumns(cols);
      })
      .catch(() => {
        if (!cancelled) setMetaColumns([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingMetaCols(false);
      });
    return () => { cancelled = true; };
  }, [api, connectionId, isRedis, isUnsupportedAdminEngine, scope, selectedConn?.databaseName, targetDb, targetObject, targetSchema]);

  const loadGrants = useCallback(async (sel: PrincipalSelection | undefined) => {
    if (!connectionId || !sel || isUnsupportedAdminEngine) {
      setInspectResult(undefined);
      return;
    }
    setLoadingGrants(true);
    setError('');
    try {
      const res = await api.call('db.admin.inspectGrants', {
        connectionId,
        principalName: sel.name,
        ...(sel.host ? { host: sel.host } : {}),
        principalKind: sel.kind,
      });
      setInspectResult(res);
      if (isRedis && res.principal.kind === 'user') {
        const rules = res.principal.aclRules ?? [];
        setRedisEnabled(!res.principal.locked && !rules.includes('off'));
        const keyTokens = rules.filter((r) => r.startsWith('~') || r === 'allkeys' || r === 'resetkeys');
        setRedisKeyPatterns(keyTokens.length > 0 ? keyTokens.join(' ') : '~*');
        const cmdTokens = rules.filter(
          (r) => r !== 'on' && r !== 'off' && !r.startsWith('~') && r !== 'allkeys' && r !== 'resetkeys' && !r.startsWith('#') && !r.startsWith('>'),
        );
        setRedisRuleTokens(cmdTokens.length > 0 ? cmdTokens : ['+@read']);
        setRedisPassword('');
      }
    } catch (cause) {
      if (extractFaultCode(cause) !== 'DB_ADMIN_UNSUPPORTED') {
        setError(faultText(cause));
      }
    } finally {
      setLoadingGrants(false);
    }
  }, [api, connectionId, isRedis, isUnsupportedAdminEngine]);

  useEffect(() => {
    void loadGrants(selected);
  }, [loadGrants, selected]);

  // Column-level privilege matrix helpers
  function toggleColumnCell(colName: string, priv: string) {
    setColumnPrivMatrix((prev) => {
      const current = prev[colName] ?? [];
      const has = current.includes(priv);
      const next = has ? current.filter((p) => p !== priv) : [...current, priv];
      if (next.length === 0) {
        const copy = { ...prev };
        delete copy[colName];
        return copy;
      }
      return { ...prev, [colName]: next };
    });
  }

  function toggleColumnRowAll(colName: string) {
    setColumnPrivMatrix((prev) => {
      const current = prev[colName] ?? [];
      const allSelected = COLUMN_PRIVILEGES.every((p) => current.includes(p));
      if (allSelected) {
        const copy = { ...prev };
        delete copy[colName];
        return copy;
      }
      return { ...prev, [colName]: [...COLUMN_PRIVILEGES] };
    });
  }

  function togglePrivilegeColumnAll(priv: string) {
    if (metaColumns.length === 0) return;
    setColumnPrivMatrix((prev) => {
      const allHave = metaColumns.every((c) => (prev[c.name] ?? []).includes(priv));
      const next: Record<string, string[]> = { ...prev };
      for (const col of metaColumns) {
        const current = next[col.name] ?? [];
        if (allHave) {
          const filtered = current.filter((p) => p !== priv);
          if (filtered.length === 0) delete next[col.name];
          else next[col.name] = filtered;
        } else if (!current.includes(priv)) {
          next[col.name] = [...current, priv];
        }
      }
      return next;
    });
  }

  function selectAllColumnMatrix() {
    const next: Record<string, string[]> = {};
    for (const col of metaColumns) {
      next[col.name] = [...COLUMN_PRIVILEGES];
    }
    setColumnPrivMatrix(next);
  }

  function clearColumnMatrix() {
    setColumnPrivMatrix({});
  }

  const aggregatedColumnMatrix = useMemo(() => {
    const cols = metaColumns
      .map((c) => c.name)
      .filter((colName) => (columnPrivMatrix[colName]?.length ?? 0) > 0);
    const privSet = new Set<string>();
    for (const colName of cols) {
      for (const p of columnPrivMatrix[colName] ?? []) privSet.add(p);
    }
    const privs = COLUMN_PRIVILEGES.filter((p) => privSet.has(p));
    return { columns: cols, privileges: privs };
  }, [columnPrivMatrix, metaColumns]);

  // Mandatory Preview-Before-Apply flow (password NEVER sent to previewGrantDDL and NEVER inside change)
  async function requestPreview(rawChange: DbAdminChangeSpec, rawPassword?: string) {
    if (!connectionId) return;
    if (selectedConn?.readOnly) {
      setError('当前连接处于只读模式，禁止修改用户与权限。');
      return;
    }
    const cleanChange = sanitizeChangeSpec(rawChange);
    if (!cleanChange.principalName) {
      setError('请填写目标用户或角色名称。');
      return;
    }
    setPreviewBusy(true);
    setError('');
    setNotice('');
    try {
      const preview = await api.call('db.admin.previewGrantDDL', {
        connectionId,
        change: cleanChange,
      });
      setPendingPreview({
        change: cleanChange,
        ...(rawPassword ? { password: rawPassword } : {}),
        preview,
      });
    } catch (cause) {
      setError(faultText(cause, [rawPassword]));
    } finally {
      setPreviewBusy(false);
    }
  }

  async function confirmApplyPending() {
    if (!pendingPreview || !connectionId || applyBusy) return;
    setApplyBusy(true);
    setError('');
    const secretToScrub = pendingPreview.password;
    try {
      const res = await api.call('db.admin.applyGrantDDL', {
        connectionId,
        change: pendingPreview.change,
        ...(pendingPreview.password ? { password: pendingPreview.password } : {}),
        confirmed: true,
      });
      const actionLabel = getAdminActionLabel(pendingPreview.change.action);
      setPendingPreview(undefined);
      setCreateMode(undefined);
      setCloneSource(undefined);
      setDraftPassword('');
      setClonePassword('');
      setRedisPassword('');
      setNotice(res.summary || `已应用 ${res.applied} 条权限变更语句（耗时 ${res.elapsedMs} ms）。`);
      onLog?.('success', selectedConn?.name ?? '用户管理', res.summary || `已执行 ${actionLabel}`);
      await loadPrincipals();
      if (selected) await loadGrants(selected);
    } catch (cause) {
      setError(faultText(cause, [secretToScrub]));
    } finally {
      setApplyBusy(false);
    }
  }

  function openCloneModal(user: DbUserInfo) {
    if (selectedConn?.readOnly) return;
    setCloneSource(user);
    setCloneTargetUser(`${user.name}_copy`);
    setCloneTargetHost(user.host || '%');
    setClonePassword('');
    setCloneCopyGrants(true);
    setError('');
  }

  function handleCloneSubmit() {
    if (!cloneSource) return;
    const nextUser = cloneTargetUser.trim();
    if (!nextUser) {
      setError('请输入新用户名。');
      return;
    }
    const nextHost = isMysqlFamily ? (cloneTargetHost.trim() || '%') : '';
    const srcHost = isMysqlFamily ? (cloneSource.host?.trim() || '%') : '';
    if (nextUser === cloneSource.name && (!isMysqlFamily || nextHost === srcHost)) {
      setError('目标用户与源用户相同，请修改新用户名或主机。');
      return;
    }
    const change: DbAdminChangeSpec = {
      action: 'clone_user',
      principalName: nextUser,
      ...(isMysqlFamily && nextHost ? { host: nextHost } : {}),
      principalKind: 'user',
      sourceUser: cloneSource.name,
      ...(cloneSource.host?.trim() ? { sourceHost: cloneSource.host.trim() } : {}),
      copyGrants: cloneCopyGrants,
      hasPassword: Boolean(clonePassword),
    };
    void requestPreview(change, clonePassword || undefined);
  }

  function handleMatrixPreview() {
    if (!selected) return;
    const useColMatrix =
      scope === 'column' &&
      metaColumns.length > 0 &&
      aggregatedColumnMatrix.columns.length > 0 &&
      aggregatedColumnMatrix.privileges.length > 0;
    const cols = useColMatrix
      ? aggregatedColumnMatrix.columns
      : targetColumns.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
    const privs = useColMatrix ? aggregatedColumnMatrix.privileges : selectedPrivs;
    if (privs.length === 0 && selectedRoleGrants.length === 0) {
      setError('请至少勾选一项权限或角色。');
      return;
    }
    if (scope === 'column' && cols.length === 0) {
      setError('列级授权请至少勾选一列或在列级范围中填写列名。');
      return;
    }
    const change: DbAdminChangeSpec = {
      action: matrixMode,
      principalName: selected.name,
      ...(selected.host ? { host: selected.host } : {}),
      principalKind: selected.kind,
      scope,
      ...(targetDb.trim() ? { database: targetDb.trim() } : {}),
      ...(targetSchema.trim() ? { schema: targetSchema.trim() } : {}),
      ...(targetObject.trim() ? { objectName: targetObject.trim() } : {}),
      ...(cols.length > 0 ? { columns: cols } : {}),
      ...(privs.length > 0 ? { privileges: privs } : {}),
      ...(selectedRoleGrants.length > 0 ? { roles: selectedRoleGrants } : {}),
      ...(matrixMode === 'grant' && withGrantOption ? { withGrantOption: true } : {}),
    };
    void requestPreview(change);
  }

  function handleQuickRevoke(grant: DbPrivilegeGrant) {
    if (!selected) return;
    void requestPreview({
      action: 'revoke',
      principalName: selected.name,
      ...(selected.host ? { host: selected.host } : {}),
      principalKind: selected.kind,
      scope: grant.scope,
      ...(grant.database ? { database: grant.database } : {}),
      ...(grant.schema ? { schema: grant.schema } : {}),
      ...(grant.objectName ? { objectName: grant.objectName } : {}),
      ...(grant.columns && grant.columns.length > 0 ? { columns: grant.columns } : {}),
      privileges: grant.privileges,
    });
  }

  function handleRedisAclPreview() {
    if (!selected) return;
    const keyTokens = redisKeyPatterns.split(/\s+/).map((t) => t.trim()).filter(Boolean);
    const rules = [
      redisEnabled ? 'on' : 'off',
      ...keyTokens,
      ...redisRuleTokens,
    ];
    void requestPreview(
      {
        action: 'redis_acl_set',
        principalName: selected.name,
        principalKind: 'user',
        scope: 'redis_acl',
        hasPassword: Boolean(redisPassword),
        redisAclRules: rules,
      },
      redisPassword || undefined,
    );
  }

  function handleCreateOrPasswordSubmit() {
    if (createMode === 'user') {
      if (!draftName.trim()) { setError('请输入用户名。'); return; }
      if (isRedis) {
        void requestPreview(
          {
            action: 'redis_acl_set',
            principalName: draftName.trim(),
            principalKind: 'user',
            scope: 'redis_acl',
            hasPassword: Boolean(draftPassword),
            redisAclRules: ['on', '~*', '+@read', '-@dangerous'],
          },
          draftPassword || undefined,
        );
        return;
      }
      void requestPreview(
        {
          action: 'create_user',
          principalName: draftName.trim(),
          ...(isMysqlFamily && draftHost.trim() ? { host: draftHost.trim() } : {}),
          principalKind: 'user',
          hasPassword: Boolean(draftPassword),
          superuser: draftSuperuser || undefined,
          canLogin: draftCanLogin,
          canCreateDb: draftCanCreateDb || undefined,
          ifNotExists: true,
        },
        draftPassword || undefined,
      );
    } else if (createMode === 'role') {
      if (!draftName.trim()) { setError('请输入角色名。'); return; }
      void requestPreview({
        action: 'create_role',
        principalName: draftName.trim(),
        principalKind: 'role',
        ifNotExists: true,
      });
    } else if (createMode === 'password' && selected) {
      if (!draftPassword) { setError('请输入新密码。'); return; }
      void requestPreview(
        {
          action: 'set_password',
          principalName: selected.name,
          ...(selected.host ? { host: selected.host } : {}),
          principalKind: 'user',
          hasPassword: true,
        },
        draftPassword,
      );
    }
  }

  const availablePrivileges = useMemo(() => {
    if (inspectResult?.availablePrivileges && inspectResult.availablePrivileges.length > 0) {
      return inspectResult.availablePrivileges;
    }
    if (selectedConn?.engine === 'mongodb') {
      return ['read', 'readWrite', 'dbAdmin', 'userAdmin', 'dbOwner'];
    }
    return ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CREATE', 'ALTER', 'DROP', 'INDEX', 'REFERENCES', 'EXECUTE', 'ALL PRIVILEGES'];
  }, [inspectResult?.availablePrivileges, selectedConn?.engine]);

  const scopeOptions = useMemo<DbPrivilegeScope[]>(() => {
    if (selectedConn?.engine === 'mongodb') return ['database', 'collection'];
    if (hasSchemas) return ['global', 'database', 'schema', 'table', 'column', 'routine'];
    return ['global', 'database', 'table', 'column', 'routine'];
  }, [hasSchemas, selectedConn?.engine]);

  const filteredUsers = useMemo(() => {
    const needle = listFilter.trim().toLowerCase();
    if (!needle) return users;
    return users.filter((u) => `${u.name} ${u.host ?? ''}`.toLowerCase().includes(needle));
  }, [listFilter, users]);

  const filteredRoles = useMemo(() => {
    const needle = listFilter.trim().toLowerCase();
    if (!needle) return roles;
    return roles.filter((r) => r.name.toLowerCase().includes(needle));
  }, [listFilter, roles]);

  if (connections.length === 0) {
    return (
      <div className="db-p3-pane">
        <div className="db-pad">
          <EmptyState icon={<Users size={22} />} title="暂无数据库连接">
            请先新建数据库连接后再管理用户、角色与权限。
          </EmptyState>
        </div>
      </div>
    );
  }

  const currentUserInfo = inspectResult?.principal.kind === 'user' ? inspectResult.principal : undefined;

  return (
    <div className="db-p3-pane">
      {/* Top Toolbar */}
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <Users size={15} aria-hidden="true" />
          <strong>{isRedis ? 'Redis ACL 权限管理' : '用户、角色与细粒度权限管理'}</strong>
          <select
            className="db-tb-select"
            aria-label="选择权限管理数据库连接"
            value={connectionId}
            onChange={(e) => {
              setConnectionId(e.currentTarget.value);
              setSelected(undefined);
              setInspectResult(undefined);
              setPendingPreview(undefined);
              setCreateMode(undefined);
              setCloneSource(undefined);
              setDraftPassword('');
              setClonePassword('');
              setRedisPassword('');
              setTargetDb('');
              setTargetSchema('');
              setTargetObject('');
              setTargetColumns('');
              setColumnPrivMatrix({});
              setNotice('');
              setError('');
            }}
          >
            {connections.map((c) => (
              <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
            ))}
          </select>
          {selectedConn && <Badge tone={DB_ENV_META[selectedConn.envTag].badgeTone}>{DB_ENV_META[selectedConn.envTag].label}</Badge>}
          {selectedConn?.readOnly && <Badge tone="warn">只读连接</Badge>}
        </div>
        {!isSqlite && !unsupported && (
          <div className="db-toolbar-group">
            <button
              type="button"
              className="db-tb-btn is-primary"
              disabled={selectedConn?.readOnly}
              onClick={() => {
                setCreateMode('user');
                setDraftName('');
                setDraftHost('%');
                setDraftPassword('');
                setDraftSuperuser(false);
                setDraftCanLogin(true);
                setDraftCanCreateDb(false);
              }}
            >
              <UserPlus size={13} aria-hidden="true" />{isRedis ? '新建 ACL 用户' : '新建用户'}
            </button>
            {!isRedis && (
              <button
                type="button"
                className="db-tb-btn"
                disabled={selectedConn?.readOnly}
                onClick={() => {
                  setCreateMode('role');
                  setDraftName('');
                  setDraftPassword('');
                }}
              >
                <Plus size={13} aria-hidden="true" />新建角色
              </button>
            )}
            <button type="button" className="db-tb-btn" disabled={loadingList} onClick={() => void loadPrincipals()}>
              {loadingList ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新
            </button>
          </div>
        )}
      </div>

      {/* SQLite / Unsupported Graceful Notice */}
      {isSqlite || unsupported ? (
        <div className="db-pad">
          <EmptyState icon={<Database size={22} />} title={isSqlite ? 'SQLite 无多用户权限模型' : '当前引擎不支持用户权限管理'}>
            {isSqlite
              ? 'SQLite 是嵌入式单文件数据库，访问控制由操作系统文件权限（或远端主机 SFTP 权限）管理，不提供服务端用户、角色与 GRANT/REVOKE 权限矩阵。'
              : '当前所选连接或服务端账号不支持列出及维护用户角色权限。'}
          </EmptyState>
        </div>
      ) : (
        <div className="db-admin-body">
          {/* Left Panel: Users & Roles List */}
          <aside className="db-admin-sidebar" aria-label="用户与角色列表">
            <div className="db-admin-filter">
              <input
                aria-label="筛选用户或角色"
                placeholder="筛选用户 / 角色…"
                value={listFilter}
                onChange={(e) => setListFilter(e.currentTarget.value)}
              />
            </div>

            <div className="db-admin-list-scroll">
              <div className="db-admin-group-head">
                <span>{isRedis ? 'Redis ACL 用户' : '数据库用户'} ({filteredUsers.length})</span>
              </div>
              {loadingList && users.length === 0 ? (
                <p className="db-muted-pad"><Spinner /> 加载中…</p>
              ) : filteredUsers.length === 0 ? (
                <p className="db-muted-pad">暂无用户记录</p>
              ) : (
                <ul className="db-simple-list">
                  {filteredUsers.map((u) => {
                    const active = selected?.kind === 'user' && selected.name === u.name && selected.host === u.host;
                    return (
                      <li key={`${u.name}@${u.host ?? ''}`}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                          <button
                            type="button"
                            className={`db-tree-row${active ? ' is-selected' : ''}`}
                            style={{ flex: 1, minWidth: 0 }}
                            onClick={() => setSelected({ kind: 'user', name: u.name, host: u.host })}
                          >
                            <Users size={13} aria-hidden="true" />
                            <span className="db-tree-label">
                              {u.name}{u.host ? `@${u.host}` : ''}
                            </span>
                            {u.superuser && <Badge tone="warn">超管</Badge>}
                            {u.locked && <Badge tone="error">锁定</Badge>}
                          </button>
                          {!isRedis && (
                            <button
                              type="button"
                              className="db-tb-btn"
                              aria-label={`克隆用户 (${u.name}${u.host ? ` / ${u.host}` : ''})`}
                              title={`克隆用户 ${u.name}`}
                              disabled={selectedConn?.readOnly || previewBusy}
                              onClick={() => openCloneModal(u)}
                              style={{ flexShrink: 0, padding: '2px 6px', fontSize: '0.72rem' }}
                            >
                              <Copy size={11} aria-hidden="true" />克隆用户
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}

              {!isRedis && (
                <>
                  <div className="db-admin-group-head">
                    <span>角色 ({filteredRoles.length})</span>
                  </div>
                  {filteredRoles.length === 0 ? (
                    <p className="db-muted-pad">暂无角色记录</p>
                  ) : (
                    <ul className="db-simple-list">
                      {filteredRoles.map((r) => {
                        const active = selected?.kind === 'role' && selected.name === r.name;
                        return (
                          <li key={r.name}>
                            <button
                              type="button"
                              className={`db-tree-row${active ? ' is-selected' : ''}`}
                              onClick={() => setSelected({ kind: 'role', name: r.name, host: r.host })}
                            >
                              <Shield size={13} aria-hidden="true" />
                              <span className="db-tree-label">{r.name}</span>
                              {r.builtin && <Badge tone="neutral">内置</Badge>}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </>
              )}
            </div>
          </aside>

          {/* Right Panel: Privilege Matrix OR Redis ACL Editor */}
          <div className="db-admin-main">
            {notice && <Notice tone="good">{notice}</Notice>}
            {error && <Notice tone="error">{error}</Notice>}

            {!selected ? (
              <EmptyState icon={<Shield size={20} />} title="请选择左侧用户或角色">
                选中任意用户或角色后即可查看并维护其权限矩阵与安全属性。
              </EmptyState>
            ) : isRedis ? (
              /* Redis ACL Rule Editor */
              <section className="db-p3-card">
                <div className="db-p3-card-head">
                  <div className="db-toolbar-group">
                    <KeyRound size={15} aria-hidden="true" />
                    <strong>Redis ACL 规则编辑器 · <code>{selected.name}</code></strong>
                    <Badge tone={redisEnabled ? 'good' : 'error'}>{redisEnabled ? '启用 (on)' : '禁用 (off)'}</Badge>
                  </div>
                  <div className="db-toolbar-group">
                    <button
                      type="button"
                      className="db-tb-btn is-danger"
                      disabled={selectedConn?.readOnly || selected.name === 'default' || previewBusy}
                      onClick={() => void requestPreview({
                        action: 'redis_acl_del',
                        principalName: selected.name,
                        principalKind: 'user',
                        scope: 'redis_acl',
                      })}
                    >
                      <Trash2 size={12} aria-hidden="true" />删除 ACL 用户
                    </button>
                  </div>
                </div>

                {loadingGrants ? (
                  <p className="rd-loading"><Spinner />正在加载 Redis ACL 规则…</p>
                ) : (
                  <>
                    <div className="db-p3-form-grid">
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={redisEnabled}
                          onChange={(e) => setRedisEnabled(e.currentTarget.checked)}
                        />
                        启用该 ACL 用户（<code>on</code> / <code>off</code>）
                      </label>
                      <label className="db-field">
                        <span>允许访问的 Key 前缀模式（空格分隔，如 <code>~*</code> 或 <code>~app:* ~cache:*</code>）</span>
                        <input
                          aria-label="Redis ACL Key 模式"
                          value={redisKeyPatterns}
                          onChange={(e) => setRedisKeyPatterns(e.currentTarget.value)}
                        />
                      </label>
                      <label className="db-field">
                        <span>设置 / 重置访问密码（可选，提交时独立安全传递，预览自动脱敏）</span>
                        <input
                          type="password"
                          autoComplete="new-password"
                          aria-label="Redis ACL 新密码"
                          placeholder="留空则保持原密码不变"
                          value={redisPassword}
                          onChange={(e) => setRedisPassword(e.currentTarget.value)}
                        />
                      </label>
                    </div>

                    <div className="db-p3-subblock">
                      <span>快捷命令分类规则</span>
                      <div className="db-p3-table-chips">
                        {REDIS_QUICK_RULES.map((item) => {
                          const on = redisRuleTokens.includes(item.token);
                          return (
                            <label key={item.token} className={`db-p3-chip${on ? ' is-selected' : ''}`}>
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={(e) => {
                                  const checked = e.currentTarget.checked;
                                  setRedisRuleTokens((prev) =>
                                    checked ? [...prev, item.token] : prev.filter((t) => t !== item.token),
                                  );
                                }}
                              />
                              <span>{item.label}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>

                    <div className="db-p3-subblock">
                      <span>当前命令规则令牌（{redisRuleTokens.length} 项）</span>
                      <div className="db-toolbar-group">
                        <input
                          className="db-mini-input"
                          aria-label="新增自定义 ACL 规则令牌"
                          placeholder="如 +get 或 -keys"
                          value={redisCustomToken}
                          onChange={(e) => setRedisCustomToken(e.currentTarget.value)}
                        />
                        <button
                          type="button"
                          className="db-tb-btn"
                          onClick={() => {
                            const tok = redisCustomToken.trim();
                            if (!tok || tok.startsWith('>') || tok.startsWith('#')) {
                              setError('请勿在规则令牌中直接填入明文或哈希密码，密码请使用上方专用密码框。');
                              return;
                            }
                            if (!redisRuleTokens.includes(tok)) setRedisRuleTokens((prev) => [...prev, tok]);
                            setRedisCustomToken('');
                          }}
                        >
                          <Plus size={12} aria-hidden="true" />添加令牌
                        </button>
                      </div>
                      <div className="db-pubsub-chips">
                        {redisRuleTokens.map((tok) => (
                          <span key={tok} className="db-pubsub-chip">
                            <code>{tok}</code>
                            <button
                              type="button"
                              className="db-icon-btn"
                              aria-label={`移除规则 ${tok}`}
                              onClick={() => setRedisRuleTokens((prev) => prev.filter((t) => t !== tok))}
                            >
                              <Trash2 size={11} aria-hidden="true" />
                            </button>
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="db-toolbar-group">
                      <button
                        type="button"
                        className="db-tb-btn is-primary"
                        disabled={selectedConn?.readOnly || previewBusy}
                        onClick={handleRedisAclPreview}
                      >
                        {previewBusy ? <Spinner /> : <Eye size={13} aria-hidden="true" />}预览 ACL 变更命令
                      </button>
                    </div>
                  </>
                )}
              </section>
            ) : (
              /* Relational / MongoDB Principal & Privilege Matrix */
              <>
                <section className="db-p3-card">
                  <div className="db-p3-card-head">
                    <div className="db-toolbar-group">
                      <strong>
                        {selected.kind === 'user' ? '用户' : '角色'}：<code>{selected.name}{selected.host ? `@${selected.host}` : ''}</code>
                      </strong>
                      {currentUserInfo?.superuser && <Badge tone="warn">超级用户</Badge>}
                      {currentUserInfo?.locked && <Badge tone="error">已锁定</Badge>}
                      {currentUserInfo?.roles && currentUserInfo.roles.length > 0 && (
                        <Badge tone="info">角色：{currentUserInfo.roles.join(', ')}</Badge>
                      )}
                    </div>
                    <div className="db-toolbar-group">
                      {selected.kind === 'user' && (
                        <>
                          <button
                            type="button"
                            className="db-tb-btn"
                            disabled={selectedConn?.readOnly || previewBusy}
                            onClick={() => {
                              setCreateMode('password');
                              setDraftPassword('');
                            }}
                          >
                            <KeyRound size={12} aria-hidden="true" />修改密码
                          </button>
                          <button
                            type="button"
                            className="db-tb-btn"
                            disabled={selectedConn?.readOnly || previewBusy}
                            onClick={() => void requestPreview({
                              action: 'alter_user',
                              principalName: selected.name,
                              ...(selected.host ? { host: selected.host } : {}),
                              principalKind: 'user',
                              locked: !currentUserInfo?.locked,
                            })}
                          >
                            {currentUserInfo?.locked ? <Unlock size={12} aria-hidden="true" /> : <Lock size={12} aria-hidden="true" />}
                            {currentUserInfo?.locked ? '解锁账户' : '锁定账户'}
                          </button>
                        </>
                      )}
                      <button
                        type="button"
                        className="db-tb-btn is-danger"
                        disabled={selectedConn?.readOnly || previewBusy}
                        onClick={() => void requestPreview({
                          action: selected.kind === 'user' ? 'drop_user' : 'drop_role',
                          principalName: selected.name,
                          ...(selected.host ? { host: selected.host } : {}),
                          principalKind: selected.kind,
                          ifExists: true,
                        })}
                      >
                        <Trash2 size={12} aria-hidden="true" />删除{selected.kind === 'user' ? '用户' : '角色'}
                      </button>
                    </div>
                  </div>

                  {/* Current Grants Table */}
                  <div className="db-p3-subblock">
                    <strong>当前已授权限（{(inspectResult?.grants ?? []).length} 条）</strong>
                    {loadingGrants ? (
                      <p className="rd-loading"><Spinner />正在读取权限明细…</p>
                    ) : !inspectResult || (inspectResult.grants ?? []).length === 0 ? (
                      <p className="db-muted-chip">当前未检测到显式授予的权限记录。</p>
                    ) : (
                      <div className="db-p3-table-wrap">
                        <table className="db-mini-table">
                          <thead>
                            <tr>
                              <th>作用域</th>
                              <th>目标范围 (库 / Schema / 对象)</th>
                              <th>权限列表</th>
                              <th>转授</th>
                              <th>操作</th>
                            </tr>
                          </thead>
                          <tbody>
                            {(inspectResult.grants ?? []).map((g, idx) => (
                              <tr key={idx}>
                                <td><Badge tone="neutral">{DB_PRIVILEGE_SCOPE_LABELS[g.scope] ?? g.scope}</Badge></td>
                                <td>
                                  <code>
                                    {[g.database, g.schema, g.objectName].filter(Boolean).join('.') || '*.*'}
                                    {g.columns && g.columns.length > 0 ? ` (${g.columns.join(', ')})` : ''}
                                  </code>
                                </td>
                                <td>
                                  <div className="db-toolbar-group">
                                    {(g.privileges ?? []).map((p) => <Badge key={p} tone="info">{p}</Badge>)}
                                  </div>
                                </td>
                                <td>{g.withGrantOption ? <Badge tone="warn">WITH GRANT</Badge> : '—'}</td>
                                <td>
                                  <button
                                    type="button"
                                    className="db-tb-btn is-danger"
                                    disabled={selectedConn?.readOnly || previewBusy}
                                    onClick={() => handleQuickRevoke(g)}
                                  >
                                    撤销
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </section>

                {/* Fine-Grained Privilege Matrix Builder */}
                <section className="db-p3-card">
                  <div className="db-p3-card-head">
                    <strong>细粒度权限矩阵编辑</strong>
                    <div className="db-toolbar-group">
                      <button
                        type="button"
                        className={`db-seg-btn${matrixMode === 'grant' ? ' is-active' : ''}`}
                        onClick={() => setMatrixMode('grant')}
                      >
                        授予 (GRANT)
                      </button>
                      <button
                        type="button"
                        className={`db-seg-btn${matrixMode === 'revoke' ? ' is-active' : ''}`}
                        onClick={() => setMatrixMode('revoke')}
                      >
                        撤销 (REVOKE)
                      </button>
                    </div>
                  </div>

                  <div className="db-p3-form-grid">
                    <label className="db-field">
                      <span>权限作用域</span>
                      <select
                        aria-label="权限作用域"
                        value={scope}
                        onChange={(e) => {
                          setScope(e.currentTarget.value as DbPrivilegeScope);
                          setColumnPrivMatrix({});
                        }}
                      >
                        {scopeOptions.map((sc) => (
                          <option key={sc} value={sc}>{DB_PRIVILEGE_SCOPE_LABELS[sc]}</option>
                        ))}
                      </select>
                    </label>
                    {scope !== 'global' && (
                      <div className="db-field" style={{ display: 'grid', gap: '4px' }}>
                        <span>数据库名 {loadingMetaDbs ? '（加载库列表…）' : metaDatabases.length > 0 ? `（可选 ${metaDatabases.length} 个库）` : ''}</span>
                        <select
                          aria-label="选择目标数据库"
                          value={targetDb === '*' || metaDatabases.includes(targetDb) ? targetDb : ''}
                          onChange={(e) => {
                            const nextDb = e.currentTarget.value;
                            setTargetDb(nextDb);
                            setTargetObject('');
                            setColumnPrivMatrix({});
                          }}
                        >
                          <option value="">— 从元数据选择或下方手填 —</option>
                          <option value="*">*（全部数据库）</option>
                          {metaDatabases.map((dbName) => (
                            <option key={dbName} value={dbName}>{dbName}</option>
                          ))}
                        </select>
                        <input
                          aria-label="权限目标数据库"
                          placeholder="* 或手动输入库名"
                          value={targetDb}
                          onChange={(e) => {
                            setTargetDb(e.currentTarget.value);
                            setColumnPrivMatrix({});
                          }}
                        />
                      </div>
                    )}
                    {hasSchemas && (scope === 'schema' || scope === 'table' || scope === 'column' || scope === 'routine') && (
                      <div className="db-field" style={{ display: 'grid', gap: '4px' }}>
                        <span>Schema</span>
                        {metaSchemas.length > 0 && (
                          <select
                            aria-label="选择目标模式"
                            value={targetSchema === '*' || metaSchemas.includes(targetSchema) ? targetSchema : ''}
                            onChange={(e) => {
                              setTargetSchema(e.currentTarget.value);
                              setTargetObject('');
                              setColumnPrivMatrix({});
                            }}
                          >
                            <option value="">— 选择 Schema 或手填 —</option>
                            <option value="*">*（全部模式）</option>
                            {metaSchemas.map((sName) => (
                              <option key={sName} value={sName}>{sName}</option>
                            ))}
                          </select>
                        )}
                        <input
                          aria-label="权限目标模式"
                          placeholder="如 public"
                          value={targetSchema}
                          onChange={(e) => setTargetSchema(e.currentTarget.value)}
                        />
                      </div>
                    )}
                    {(scope === 'table' || scope === 'column' || scope === 'routine' || scope === 'collection') && (
                      <div className="db-field" style={{ display: 'grid', gap: '4px' }}>
                        <span>对象名（表/视图/集合/例程）{loadingMetaTables ? '（加载中…）' : metaTables.length > 0 ? `（${metaTables.length} 项）` : ''}</span>
                        <select
                          aria-label="选择目标对象"
                          value={targetObject === '*' || metaTables.includes(targetObject) ? targetObject : ''}
                          onChange={(e) => {
                            setTargetObject(e.currentTarget.value);
                            setColumnPrivMatrix({});
                          }}
                        >
                          <option value="">— 从元数据选择或下方手填 —</option>
                          <option value="*">*（全部对象）</option>
                          {metaTables.map((objName) => (
                            <option key={objName} value={objName}>{objName}</option>
                          ))}
                        </select>
                        <input
                          aria-label="权限目标对象"
                          placeholder="* 或手动输入对象名"
                          value={targetObject}
                          onChange={(e) => {
                            setTargetObject(e.currentTarget.value);
                            setColumnPrivMatrix({});
                          }}
                        />
                      </div>
                    )}
                    {scope === 'column' && (
                      <label className="db-field">
                        <span>列级范围（手动兜底，逗号分隔）</span>
                        <input aria-label="权限目标列" placeholder="如 id, name（勾选下方矩阵时自动聚合）" value={targetColumns} onChange={(e) => setTargetColumns(e.currentTarget.value)} />
                      </label>
                    )}
                  </div>

                  {/* Column-Level Privilege Checkbox Matrix */}
                  {scope === 'column' && targetObject.trim() !== '' && targetObject.trim() !== '*' && (
                    <div
                      className="db-priv-matrix"
                      aria-label="列级权限勾选矩阵容器"
                      style={{
                        display: 'grid',
                        gap: '8px',
                        padding: '10px',
                        border: '1px solid var(--divider)',
                        borderRadius: '8px',
                        background: 'var(--field)',
                      }}
                    >
                      <div className="db-p3-card-head">
                        <div className="db-toolbar-group">
                          <strong>列级权限勾选矩阵 · <code>{targetObject.trim()}</code></strong>
                          {loadingMetaCols && <Spinner />}
                          {aggregatedColumnMatrix.columns.length > 0 && (
                            <Badge tone="info">
                              已选 {aggregatedColumnMatrix.columns.length} 列 × {aggregatedColumnMatrix.privileges.length} 项权限
                            </Badge>
                          )}
                        </div>
                        {metaColumns.length > 0 && (
                          <div className="db-toolbar-group">
                            <button type="button" className="db-tb-btn" onClick={selectAllColumnMatrix}>矩阵全选</button>
                            <button type="button" className="db-tb-btn" onClick={clearColumnMatrix}>清空矩阵</button>
                          </div>
                        )}
                      </div>

                      {loadingMetaCols && metaColumns.length === 0 ? (
                        <p className="db-muted-pad"><Spinner /> 正在加载表列元数据…</p>
                      ) : metaColumns.length === 0 ? (
                        <p className="db-muted-chip">未获取到该表的列元数据，可在上方「列级范围」手动输入逗号分隔的列名。</p>
                      ) : (
                        <>
                          <div className="db-p3-table-wrap">
                            <table className="db-mini-table" aria-label="列级权限矩阵">
                              <thead>
                                <tr>
                                  <th>列名 / 类型</th>
                                  {COLUMN_PRIVILEGES.map((priv) => {
                                    const allHave = metaColumns.length > 0 && metaColumns.every((c) => (columnPrivMatrix[c.name] ?? []).includes(priv));
                                    return (
                                      <th key={priv}>
                                        <label className="rd-check" style={{ justifyContent: 'center' }}>
                                          <input
                                            type="checkbox"
                                            aria-label={`按权限全选 ${priv}`}
                                            checked={allHave}
                                            onChange={() => togglePrivilegeColumnAll(priv)}
                                          />
                                          <span>{priv}</span>
                                        </label>
                                      </th>
                                    );
                                  })}
                                  <th>按列操作</th>
                                </tr>
                              </thead>
                              <tbody>
                                {metaColumns.map((col) => {
                                  const rowPrivs = columnPrivMatrix[col.name] ?? [];
                                  const rowAll = COLUMN_PRIVILEGES.every((p) => rowPrivs.includes(p));
                                  return (
                                    <tr key={col.name}>
                                      <td>
                                        <div className="db-toolbar-group">
                                          <code>{col.name}</code>
                                          <small style={{ color: 'var(--muted)', fontFamily: 'var(--mono)' }}>{col.type}</small>
                                          {col.primaryKey && <Badge tone="warn">PK</Badge>}
                                        </div>
                                      </td>
                                      {COLUMN_PRIVILEGES.map((priv) => (
                                        <td key={priv} style={{ textAlign: 'center' }}>
                                          <input
                                            type="checkbox"
                                            aria-label={`${col.name} ${priv}`}
                                            checked={rowPrivs.includes(priv)}
                                            onChange={() => toggleColumnCell(col.name, priv)}
                                          />
                                        </td>
                                      ))}
                                      <td>
                                        <button
                                          type="button"
                                          className="db-tb-btn"
                                          aria-label={`按列全选 ${col.name}`}
                                          onClick={() => toggleColumnRowAll(col.name)}
                                        >
                                          {rowAll ? '取消全选' : '全选该列'}
                                        </button>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                          {aggregatedColumnMatrix.columns.length > 0 && (
                            <div style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
                              将聚合生成列级变更：列 <code>{aggregatedColumnMatrix.columns.join(', ')}</code> × 权限 <code>{aggregatedColumnMatrix.privileges.join(', ')}</code>
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {!(scope === 'column' && metaColumns.length > 0) && (
                    <div className="db-p3-subblock">
                      <div className="db-p3-card-head">
                        <span>权限勾选矩阵</span>
                        <div className="db-toolbar-group">
                          <button type="button" className="db-tb-btn" onClick={() => setSelectedPrivs([...availablePrivileges])}>全选</button>
                          <button type="button" className="db-tb-btn" onClick={() => setSelectedPrivs([])}>清空</button>
                        </div>
                      </div>
                      <div className="db-p3-table-chips">
                        {availablePrivileges.map((priv) => {
                          const on = selectedPrivs.includes(priv);
                          return (
                            <label key={priv} className={`db-p3-chip${on ? ' is-selected' : ''}`}>
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={(e) => {
                                  const checked = e.currentTarget.checked;
                                  setSelectedPrivs((prev) => (checked ? [...prev, priv] : prev.filter((p) => p !== priv)));
                                }}
                              />
                              <span>{priv}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {roles.length > 0 && (
                    <div className="db-p3-subblock">
                      <span>角色授予 / 撤销（可选）</span>
                      <div className="db-p3-table-chips">
                        {roles.map((r) => {
                          const on = selectedRoleGrants.includes(r.name);
                          return (
                            <label key={r.name} className={`db-p3-chip${on ? ' is-selected' : ''}`}>
                              <input
                                type="checkbox"
                                checked={on}
                                onChange={(e) => {
                                  const checked = e.currentTarget.checked;
                                  setSelectedRoleGrants((prev) => (checked ? [...prev, r.name] : prev.filter((x) => x !== r.name)));
                                }}
                              />
                              <span>{r.name}</span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  <div className="db-p3-sql-export-row">
                    {matrixMode === 'grant' && (
                      <label className="rd-check">
                        <input type="checkbox" checked={withGrantOption} onChange={(e) => setWithGrantOption(e.currentTarget.checked)} />
                        允许转授权限 (WITH GRANT OPTION)
                      </label>
                    )}
                    <button
                      type="button"
                      className="db-tb-btn is-primary"
                      disabled={selectedConn?.readOnly || previewBusy}
                      onClick={handleMatrixPreview}
                    >
                      {previewBusy ? <Spinner /> : <Eye size={13} aria-hidden="true" />}
                      预览{matrixMode === 'grant' ? '授予' : '撤销'} DDL
                    </button>
                  </div>
                </section>
              </>
            )}
          </div>
        </div>
      )}

      {/* Create User / Create Role / Change Password Modal */}
      {createMode && (
        <Modal
          title={
            createMode === 'user'
              ? (isRedis ? '新建 Redis ACL 用户' : '新建数据库用户')
              : createMode === 'role'
                ? '新建数据库角色'
                : `修改密码 · ${selected?.name ?? ''}`
          }
          description="所有凭据均仅通过安全顶层参数传递，DDL 预览中自动脱敏为 ***，绝不落盘明文。"
          onDismiss={() => { setCreateMode(undefined); setDraftPassword(''); }}
          busy={previewBusy}
        >
          <div className="rd-dialog-body">
            <div className="rd-form">
              {createMode !== 'password' && (
                <label>
                  {createMode === 'user' ? '用户名' : '角色名'}
                  <input
                    data-focus-initial
                    aria-label={createMode === 'user' ? '新用户名' : '新角色名'}
                    placeholder={createMode === 'user' ? '如 app_readonly' : '如 role_analyst'}
                    value={draftName}
                    onChange={(e) => setDraftName(e.currentTarget.value)}
                  />
                </label>
              )}
              {createMode === 'user' && isMysqlFamily && (
                <label>
                  允许来源主机 (Host)
                  <input aria-label="来源主机" value={draftHost} placeholder="%" onChange={(e) => setDraftHost(e.currentTarget.value)} />
                </label>
              )}
              {(createMode === 'user' || createMode === 'password') && (
                <label>
                  {createMode === 'password' ? '新密码' : '初始密码（可选）'}
                  <input
                    type="password"
                    autoComplete="new-password"
                    aria-label={createMode === 'password' ? '输入新密码' : '输入初始密码'}
                    placeholder="密码不会在预览或日志中回显"
                    value={draftPassword}
                    onChange={(e) => setDraftPassword(e.currentTarget.value)}
                  />
                </label>
              )}
              {createMode === 'user' && !isRedis && (
                <div className="db-p3-check-grid">
                  <label className="rd-check">
                    <input type="checkbox" checked={draftCanLogin} onChange={(e) => setDraftCanLogin(e.currentTarget.checked)} />
                    允许登录 (LOGIN)
                  </label>
                  <label className="rd-check">
                    <input type="checkbox" checked={draftCanCreateDb} onChange={(e) => setDraftCanCreateDb(e.currentTarget.checked)} />
                    允许建库 (CREATEDB)
                  </label>
                  <label className="rd-check">
                    <input type="checkbox" checked={draftSuperuser} onChange={(e) => setDraftSuperuser(e.currentTarget.checked)} />
                    超级用户 (SUPERUSER)
                  </label>
                </div>
              )}
            </div>
            {error && <Notice tone="error">{error}</Notice>}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={previewBusy} onClick={() => { setCreateMode(undefined); setDraftPassword(''); }}>取消</button>
            <button type="button" className="rd-button primary" disabled={previewBusy} onClick={handleCreateOrPasswordSubmit}>
              {previewBusy ? <Spinner /> : <Eye size={14} aria-hidden="true" />}下一步：预览脱敏 DDL
            </button>
          </footer>
        </Modal>
      )}

      {/* Clone User Modal */}
      {cloneSource && (
        <Modal
          title={`克隆用户 · ${cloneSource.name}${cloneSource.host ? `@${cloneSource.host}` : ''}`}
          description="基于现有用户快速创建新账户并可选复制全部已授权限；新密码仅在确认执行时通过安全顶层参数传递，绝不落盘或打印到日志。"
          onDismiss={() => { setCloneSource(undefined); setClonePassword(''); }}
          busy={previewBusy}
          className="db-clone-user-modal"
        >
          <div className="rd-dialog-body">
            <Notice tone="info">
              <span>源用户：<code>{cloneSource.name}{cloneSource.host ? `@${cloneSource.host}` : ''}</code></span>
            </Notice>
            <div className="rd-form">
              <label>
                新用户名
                <input
                  data-focus-initial
                  aria-label="克隆目标用户名"
                  placeholder="例如：app_user_v2"
                  value={cloneTargetUser}
                  onChange={(e) => setCloneTargetUser(e.currentTarget.value)}
                />
              </label>
              {isMysqlFamily && (
                <label>
                  目标允许主机 (Host)
                  <input
                    aria-label="克隆目标主机"
                    placeholder="%"
                    value={cloneTargetHost}
                    onChange={(e) => setCloneTargetHost(e.currentTarget.value)}
                  />
                </label>
              )}
              <label>
                新用户密码（可选，预览自动脱敏为 ***）
                <input
                  type="password"
                  autoComplete="new-password"
                  aria-label="克隆目标密码"
                  placeholder="密码绝不落盘或写入日志"
                  value={clonePassword}
                  onChange={(e) => setClonePassword(e.currentTarget.value)}
                />
              </label>
              <label className="rd-check">
                <input
                  type="checkbox"
                  aria-label="同时克隆全部权限"
                  checked={cloneCopyGrants}
                  onChange={(e) => setCloneCopyGrants(e.currentTarget.checked)}
                />
                同时克隆全部权限（包含库/表/列及角色授予）
              </label>
            </div>
            {error && <Notice tone="error">{error}</Notice>}
          </div>
          <footer className="rd-dialog-footer">
            <button
              type="button"
              className="rd-button"
              disabled={previewBusy}
              onClick={() => { setCloneSource(undefined); setClonePassword(''); }}
            >
              取消
            </button>
            <button
              type="button"
              className="rd-button primary"
              disabled={previewBusy}
              onClick={handleCloneSubmit}
            >
              {previewBusy ? <Spinner /> : <Eye size={14} aria-hidden="true" />}下一步：预览克隆 DDL
            </button>
          </footer>
        </Modal>
      )}

      {/* Mandatory Sanitized DDL Preview & Confirm Apply Modal */}
      {pendingPreview && (
        <Modal
          title={`确认权限变更 · ${getAdminActionLabel(pendingPreview.change.action)}`}
          description="以下为脱敏后的待执行语句预览（密码已替换为 ***），核对无误后点击确认执行。"
          onDismiss={() => setPendingPreview(undefined)}
          busy={applyBusy}
          className="db-ddl-modal"
        >
          <div className="rd-dialog-body">
            {pendingPreview.preview.destructive && (
              <Notice tone="error">
                <ShieldAlert size={15} aria-hidden="true" />
                <span>此操作属于高危破坏性权限变更（如删除用户/角色或撤销权限），请务必仔细核对！</span>
              </Notice>
            )}
            {(pendingPreview.preview.warnings ?? []).length > 0 && (
              <Notice tone="warn">{(pendingPreview.preview.warnings ?? []).join('；')}</Notice>
            )}
            <pre className="db-ddl-pre" aria-label="脱敏权限 DDL 预览">
              {(pendingPreview.preview.statements ?? []).join(';\n') || '-- 后端未返回可执行语句'}
            </pre>
            {pendingPreview.password && (
              <Notice tone="info">已就绪独立加密通道密码参数，确认后将在 Go 核心内存中注入执行并立即清除。</Notice>
            )}
            {error && <Notice tone="error">{error}</Notice>}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={applyBusy} onClick={() => setPendingPreview(undefined)}>取消</button>
            <button
              type="button"
              className={`rd-button ${pendingPreview.preview.destructive ? 'danger' : 'primary'}`}
              disabled={applyBusy}
              onClick={() => void confirmApplyPending()}
            >
              {applyBusy ? <Spinner /> : pendingPreview.preview.destructive ? <AlertTriangle size={14} aria-hidden="true" /> : <Check size={14} aria-hidden="true" />}
              确认应用权限变更
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
