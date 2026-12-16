import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowRightLeft, Bookmark, Check, Copy, Database, Download,
  FileCode2, GitCompare, Play, Plus, RefreshCw, Save, Search, ShieldAlert,
  Square, Table2, Trash2,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbDataDiffOptions,
  DbDataDiffPlanResult,
  DbDataDiffRowAction,
  DbDataDiffTableSpec,
  DbDataSyncTableOption,
  DbDiffDoneEventData,
  DbDiffProgressEventData,
  DbJobSpec,
  DbJobSummary,
  DbProfile,
  DbSchemaDiffItem,
  DbSchemaDiffOptions,
  DbSchemaDiffPlanResult,
} from '@relaydock/protocol';
import { faultText, percent, requestKey } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Notice, Spinner } from '../../ui';
import {
  DB_ENV_META,
  DB_OBJECT_KIND_LABELS,
  getEngineMeta,
  sanitizeDefaultFileName,
} from './utils';

export type DbSyncTransferMode = 'transfer' | 'schema_sync' | 'data_sync';

export interface DbSyncTransferPaneProps {
  api: Bridge;
  mode: DbSyncTransferMode;
  connections: DbConnection[];
  defaultSourceConnectionId?: string;
  defaultSourceDatabase?: string;
  defaultSourceSchema?: string;
  defaultTargetConnectionId?: string;
  defaultTargetDatabase?: string;
  defaultTargetSchema?: string;
  defaultTables?: string[];
  initialProfile?: DbProfile;
  initialSchemaPlan?: DbSchemaDiffPlanResult;
  onProfilesChanged?: () => void;
  onJobStarted: (jobId: string, job?: DbJobSummary) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface TypeOverrideRow {
  id: string;
  sourceType: string;
  targetType: string;
}

interface DataTableConfig {
  targetTable: string;
  matchKeysText: string;
  whereClause: string;
}

interface DataSyncActionChoice {
  applyInserts: boolean;
  applyUpdates: boolean;
  applyDeletes: boolean;
}

const MODE_META: Record<DbSyncTransferMode, { title: string; subtitle: string; runLabel: string }> = {
  transfer: {
    title: '数据传输',
    subtitle: '同构或异构数据库间多表流式迁移，支持结构转换、字段类型覆盖、延迟索引与导出 SQL 脚本。',
    runLabel: '开始数据传输',
  },
  schema_sync: {
    title: '结构同步 (Schema Diff)',
    subtitle: '异步采集源/目标结构并按外键拓扑排序生成增量 DDL，破坏性变更默认不勾选且显式警示。',
    runLabel: '执行结构同步',
  },
  data_sync: {
    title: '数据同步 (Data Diff)',
    subtitle: '按主键或自定义匹配键流式比对新增、修改、删除行，支持逐表勾选操作与限速批同步。',
    runLabel: '执行数据同步',
  },
};

export function orderSchemaItemsByTopo(items: DbSchemaDiffItem[], topoOrder: string[]): DbSchemaDiffItem[] {
  if (!items || items.length === 0) return [];
  if (!topoOrder || topoOrder.length === 0) {
    const nonDrops = items.filter((item) => item.changeType !== 'drop');
    const drops = items.filter((item) => item.changeType === 'drop');
    return [...nonDrops, ...drops];
  }
  const rank = new Map<string, number>();
  topoOrder.forEach((key, idx) => rank.set(key, idx));
  const lookupRank = (item: DbSchemaDiffItem) => rank.get(item.id) ?? rank.get(item.objectName);

  const nonDrops = items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.changeType !== 'drop')
    .sort((a, b) => {
      const ra = lookupRank(a.item) ?? Number.MAX_SAFE_INTEGER;
      const rb = lookupRank(b.item) ?? Number.MAX_SAFE_INTEGER;
      return ra !== rb ? ra - rb : a.idx - b.idx;
    })
    .map(({ item }) => item);

  const drops = items
    .map((item, idx) => ({ item, idx }))
    .filter(({ item }) => item.changeType === 'drop')
    .sort((a, b) => {
      const ra = lookupRank(a.item);
      const rb = lookupRank(b.item);
      // Reverse topological order for DROP: drop child (higher topo rank) before parent (lower topo rank).
      if (ra !== undefined && rb !== undefined && ra !== rb) return rb - ra;
      return a.idx - b.idx;
    })
    .map(({ item }) => item);

  return [...nonDrops, ...drops];
}

function formatRowValue(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  return String(val);
}

let overrideRowSeq = 1;

export function DbSyncTransferPane({
  api,
  mode,
  connections,
  defaultSourceConnectionId,
  defaultSourceDatabase,
  defaultSourceSchema,
  defaultTargetConnectionId,
  defaultTargetDatabase,
  defaultTargetSchema,
  defaultTables,
  initialProfile,
  initialSchemaPlan,
  onProfilesChanged,
  onJobStarted,
  onLog,
}: DbSyncTransferPaneProps) {
  const relationalConns = useMemo(
    () => connections.filter((c) => getEngineMeta(c.engine).isRelational),
    [connections],
  );

  const initialSourceId = useMemo(() => {
    const candidate = initialProfile?.sourceConnId ?? defaultSourceConnectionId;
    if (candidate && relationalConns.some((c) => c.id === candidate)) return candidate;
    return relationalConns[0]?.id ?? '';
  }, [defaultSourceConnectionId, initialProfile?.sourceConnId, relationalConns]);

  const initialTargetId = useMemo(() => {
    const candidate = initialProfile?.targetConnId ?? defaultTargetConnectionId;
    if (candidate && relationalConns.some((c) => c.id === candidate)) return candidate;
    return relationalConns.find((c) => c.id !== initialSourceId)?.id ?? relationalConns[0]?.id ?? '';
  }, [defaultTargetConnectionId, initialProfile?.targetConnId, initialSourceId, relationalConns]);

  // Source & Target selection
  const [sourceConnId, setSourceConnId] = useState(initialSourceId);
  const [sourceDb, setSourceDb] = useState(defaultSourceDatabase ?? '');
  const [sourceSchema, setSourceSchema] = useState(defaultSourceSchema ?? '');
  const [targetConnId, setTargetConnId] = useState(initialTargetId);
  const [targetDb, setTargetDb] = useState(defaultTargetDatabase ?? '');
  const [targetSchema, setTargetSchema] = useState(defaultTargetSchema ?? '');

  const [sourceDbs, setSourceDbs] = useState<string[]>([]);
  const [targetDbs, setTargetDbs] = useState<string[]>([]);
  const [sourceTables, setSourceTables] = useState<string[]>([]);
  const [loadingTables, setLoadingTables] = useState(false);
  const [tableFilter, setTableFilter] = useState('');
  const [selectedTables, setSelectedTables] = useState<string[]>(() => defaultTables ?? []);

  // Profiles
  const [profiles, setProfiles] = useState<DbProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState(initialProfile?.id ?? '');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');

  // Shared SQL file export
  const [toSqlFile, setToSqlFile] = useState(false);
  const [outputToken, setOutputToken] = useState('');
  const [outputFileName, setOutputFileName] = useState('');
  const [continueOnError, setContinueOnError] = useState(false);

  // Mode: transfer options
  const [includeStructure, setIncludeStructure] = useState(true);
  const [includeData, setIncludeData] = useState(true);
  const [dropTarget, setDropTarget] = useState(false);
  const [deferIndexes, setDeferIndexes] = useState(true);
  const [batchSize, setBatchSize] = useState(1000);
  const [typeOverrides, setTypeOverrides] = useState<TypeOverrideRow[]>([]);
  const [transferDangerConfirmed, setTransferDangerConfirmed] = useState(false);

  // Mode: schema_sync options & async diff plan state
  const [schemaDiffOpts, setSchemaDiffOpts] = useState<DbSchemaDiffOptions>({
    ignoreComments: false,
    ignoreAutoIncrement: true,
    ignoreCollation: false,
    ignoreForeignKeys: false,
    ignoreTriggers: false,
    ignoreViews: false,
    includeDrops: false,
  });
  const [schemaPlanResult, setSchemaPlanResult] = useState<DbSchemaDiffPlanResult | undefined>(() => {
    if (!initialSchemaPlan) return undefined;
    const ordered = orderSchemaItemsByTopo(initialSchemaPlan.items ?? [], initialSchemaPlan.topoOrder ?? []);
    return { ...initialSchemaPlan, items: ordered };
  });
  const [selectedDiffItemIds, setSelectedDiffItemIds] = useState<Set<string>>(() => {
    if (!initialSchemaPlan) return new Set();
    const safe = new Set<string>();
    for (const item of initialSchemaPlan.items ?? []) {
      if (item.selectedByDefault && !item.destructive) safe.add(item.id);
    }
    return safe;
  });
  const [activeDiffItemId, setActiveDiffItemId] = useState<string | undefined>(() => {
    if (!initialSchemaPlan) return undefined;
    const ordered = orderSchemaItemsByTopo(initialSchemaPlan.items ?? [], initialSchemaPlan.topoOrder ?? []);
    return ordered[0]?.id;
  });
  const [schemaSyncConfirmed, setSchemaSyncConfirmed] = useState(false);
  const [copiedDdl, setCopiedDdl] = useState(false);

  // Mode: data_sync options & async diff plan state
  const [dataDiffOpts, setDataDiffOpts] = useState<DbDataDiffOptions>({
    chunkSize: 10000,
    maxDiffSamplesPerTable: 50,
    compareInserts: true,
    compareUpdates: true,
    compareDeletes: true,
    throttleMs: 0,
  });
  const [dataTableConfigs, setDataTableConfigs] = useState<Record<string, DataTableConfig>>({});
  const [dataPlanResult, setDataPlanResult] = useState<DbDataDiffPlanResult>();
  const [dataSyncActions, setDataSyncActions] = useState<Record<string, DataSyncActionChoice>>({});
  const [activeDataTable, setActiveDataTable] = useState<string>();
  const [sampleActionFilter, setSampleActionFilter] = useState<'all' | DbDataDiffRowAction>('all');
  const [dataSyncConfirmed, setDataSyncConfirmed] = useState(false);

  // Async diff execution status
  const [planning, setPlanning] = useState(false);
  const [diffProgress, setDiffProgress] = useState<DbDiffProgressEventData>();
  const activePlanIdRef = useRef<string | undefined>(undefined);
  const pendingDiffDoneRef = useRef<Map<string, DbDiffDoneEventData>>(new Map());
  const pendingDiffProgressRef = useRef<Map<string, DbDiffProgressEventData>>(new Map());

  // Validation & job submit state
  const [validation, setValidation] = useState<{ ok: boolean; summary: string; warnings?: string[]; destructive?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const sourceConn = relationalConns.find((c) => c.id === sourceConnId);
  const targetConn = relationalConns.find((c) => c.id === targetConnId);
  const sourceMeta = sourceConn ? getEngineMeta(sourceConn.engine) : undefined;
  const targetMeta = targetConn ? getEngineMeta(targetConn.engine) : undefined;

  const applyProfileJson = useCallback((prof: DbProfile) => {
    try {
      const parsed = JSON.parse(prof.specJson) as Record<string, unknown>;
      if (prof.sourceConnId && relationalConns.some((c) => c.id === prof.sourceConnId)) {
        setSourceConnId(prof.sourceConnId);
      }
      if (prof.targetConnId && relationalConns.some((c) => c.id === prof.targetConnId)) {
        setTargetConnId(prof.targetConnId);
      }
      if (typeof parsed.sourceDatabase === 'string') setSourceDb(parsed.sourceDatabase);
      if (typeof parsed.sourceSchema === 'string') setSourceSchema(parsed.sourceSchema);
      if (typeof parsed.targetDatabase === 'string') setTargetDb(parsed.targetDatabase);
      if (typeof parsed.targetSchema === 'string') setTargetSchema(parsed.targetSchema);
      if (Array.isArray(parsed.tables)) {
        setSelectedTables(parsed.tables.filter((t): t is string => typeof t === 'string'));
      }
      if (typeof parsed.toSqlFile === 'boolean') setToSqlFile(parsed.toSqlFile);
      if (typeof parsed.continueOnError === 'boolean') setContinueOnError(parsed.continueOnError);
      if (typeof parsed.batchSize === 'number' && parsed.batchSize >= 1) setBatchSize(parsed.batchSize);

      if (mode === 'transfer') {
        if (typeof parsed.includeStructure === 'boolean') setIncludeStructure(parsed.includeStructure);
        if (typeof parsed.includeData === 'boolean') setIncludeData(parsed.includeData);
        if (typeof parsed.dropTarget === 'boolean') setDropTarget(parsed.dropTarget);
        if (typeof parsed.deferIndexes === 'boolean') setDeferIndexes(parsed.deferIndexes);
        if (parsed.typeOverrides && typeof parsed.typeOverrides === 'object' && !Array.isArray(parsed.typeOverrides)) {
          setTypeOverrides(
            Object.entries(parsed.typeOverrides as Record<string, unknown>)
              .filter(([, v]) => typeof v === 'string')
              .map(([k, v]) => ({ id: `ov-${overrideRowSeq++}`, sourceType: k, targetType: v as string })),
          );
        }
      } else if (mode === 'schema_sync' && parsed.options && typeof parsed.options === 'object') {
        setSchemaDiffOpts((prev) => ({ ...prev, ...(parsed.options as DbSchemaDiffOptions) }));
      } else if (mode === 'data_sync') {
        if (parsed.options && typeof parsed.options === 'object') {
          setDataDiffOpts((prev) => ({ ...prev, ...(parsed.options as DbDataDiffOptions) }));
        }
        if (parsed.tableConfigs && typeof parsed.tableConfigs === 'object') {
          setDataTableConfigs(parsed.tableConfigs as Record<string, DataTableConfig>);
        }
      }
      setProfileName(prof.name);
      setNotice(`已加载${MODE_META[mode].title}方案「${prof.name}」。`);
      setError('');
    } catch {
      setError('无法解析所选方案的 JSON 配置。');
    }
  }, [mode, relationalConns]);

  useEffect(() => {
    let live = true;
    api.call('db.profile.list', { kind: mode })
      .then((res) => { if (live) setProfiles(res.profiles ?? []); })
      .catch(() => {});
    if (initialProfile) applyProfileJson(initialProfile);
    return () => { live = false; };
  }, [api, applyProfileJson, initialProfile, mode]);

  // Load source & target databases
  useEffect(() => {
    if (!sourceConnId) { setSourceDbs([]); return; }
    const conn = relationalConns.find((c) => c.id === sourceConnId);
    if (!conn) return;
    if (conn.engine === 'sqlite') {
      const def = conn.databaseName || 'main';
      setSourceDbs([def]);
      if (!sourceDb) setSourceDb(def);
      return;
    }
    let live = true;
    api.call('db.meta.listObjects', { connectionId: sourceConnId, kind: 'database', limit: 200 })
      .then((res) => {
        if (!live) return;
        const names = (res.items ?? []).map((i) => i.name);
        setSourceDbs(names);
        if (!sourceDb && conn.databaseName) setSourceDb(conn.databaseName);
      })
      .catch(() => { if (live) setSourceDbs([]); });
    return () => { live = false; };
  }, [api, relationalConns, sourceConnId]);

  useEffect(() => {
    if (!targetConnId) { setTargetDbs([]); return; }
    const conn = relationalConns.find((c) => c.id === targetConnId);
    if (!conn) return;
    if (conn.engine === 'sqlite') {
      const def = conn.databaseName || 'main';
      setTargetDbs([def]);
      if (!targetDb) setTargetDb(def);
      return;
    }
    let live = true;
    api.call('db.meta.listObjects', { connectionId: targetConnId, kind: 'database', limit: 200 })
      .then((res) => {
        if (!live) return;
        const names = (res.items ?? []).map((i) => i.name);
        setTargetDbs(names);
        if (!targetDb && conn.databaseName) setTargetDb(conn.databaseName);
      })
      .catch(() => { if (live) setTargetDbs([]); });
    return () => { live = false; };
  }, [api, relationalConns, targetConnId]);

  // Load source tables
  const loadSourceTables = useCallback(async () => {
    if (!sourceConnId) { setSourceTables([]); return; }
    setLoadingTables(true);
    try {
      const res = await api.call('db.meta.listObjects', {
        connectionId: sourceConnId,
        ...(sourceDb.trim() ? { database: sourceDb.trim() } : {}),
        ...(sourceSchema.trim() ? { schema: sourceSchema.trim() } : {}),
        kind: 'table',
        limit: 500,
      });
      const names = (res.items ?? []).map((i) => i.name);
      setSourceTables(names);
      setSelectedTables((prev) => {
        const kept = prev.filter((t) => names.includes(t));
        if (kept.length > 0) return kept;
        if (defaultTables && defaultTables.length > 0) {
          const validDefaults = defaultTables.filter((t) => names.includes(t));
          if (validDefaults.length > 0) return validDefaults;
        }
        return names;
      });
    } catch {
      setSourceTables([]);
    } finally {
      setLoadingTables(false);
    }
  }, [api, defaultTables, sourceConnId, sourceDb, sourceSchema]);

  useEffect(() => {
    void loadSourceTables();
  }, [loadSourceTables]);

  const applyDiffDone = useCallback((done: DbDiffDoneEventData) => {
    setPlanning(false);
    activePlanIdRef.current = undefined;
    if (done.status === 'cancelled') {
      setNotice('已中止比对规划任务。');
      return;
    }
    if (done.status === 'failed') {
      setError(done.errorMessage || '比对规划失败，请检查源与目标连接权限。');
      return;
    }
    if (done.kind === 'schema' && done.schemaResult) {
      const ordered = orderSchemaItemsByTopo(done.schemaResult.items ?? [], done.schemaResult.topoOrder ?? []);
      const normalized: DbSchemaDiffPlanResult = {
        ...done.schemaResult,
        items: ordered,
      };
      setSchemaPlanResult(normalized);
      // Security & Safety: destructive items MUST NEVER be selected by default
      const defaultSelected = new Set(
        ordered
          .filter((item) => !item.destructive && item.selectedByDefault !== false)
          .map((item) => item.id),
      );
      setSelectedDiffItemIds(defaultSelected);
      setActiveDiffItemId(ordered[0]?.id);
      setSchemaSyncConfirmed(false);
      setNotice(`结构比对完成：共发现 ${ordered.length} 项差异（耗时 ${done.elapsedMs} ms）。`);
      onLog?.('success', '结构同步', `比对完成：${ordered.length} 项差异，安全默认勾选 ${defaultSelected.size} 项`);
    } else if (done.kind === 'data' && done.dataResult) {
      const result = done.dataResult;
      setDataPlanResult(result);
      const nextChoices: Record<string, DataSyncActionChoice> = {};
      for (const tbl of result.tables ?? []) {
        nextChoices[tbl.table] = {
          applyInserts: tbl.insertCount > 0,
          applyUpdates: tbl.updateCount > 0,
          // Deletes are destructive; keep unchecked by default until explicitly opted in
          applyDeletes: false,
        };
      }
      setDataSyncActions(nextChoices);
      setActiveDataTable(result.tables?.[0]?.table);
      setDataSyncConfirmed(false);
      setNotice(`数据比对完成：共比对 ${(result.tables ?? []).length} 张表（耗时 ${done.elapsedMs} ms）。`);
      onLog?.('success', '数据同步', `数据比对完成：共 ${(result.tables ?? []).length} 张表`);
    }
  }, [onLog]);

  // Subscribe to async diff events
  useEffect(() => {
    if (mode === 'transfer') return;
    const expectedKind = mode === 'schema_sync' ? 'schema' : 'data';
    const off = api.subscribe((event) => {
      if (event.topic === 'db.diff.progress' && event.data && typeof event.data === 'object') {
        const prog = event.data as DbDiffProgressEventData;
        if (prog.kind !== expectedKind) return;
        if (activePlanIdRef.current && prog.planId === activePlanIdRef.current) {
          setDiffProgress(prog);
        } else {
          pendingDiffProgressRef.current.set(prog.planId, prog);
        }
      } else if (event.topic === 'db.diff.done' && event.data && typeof event.data === 'object') {
        const done = event.data as DbDiffDoneEventData;
        if (done.kind !== expectedKind) return;
        if (activePlanIdRef.current && done.planId === activePlanIdRef.current) {
          applyDiffDone(done);
        } else {
          pendingDiffDoneRef.current.set(done.planId, done);
        }
      }
    });
    return () => {
      off();
      const runningPlan = activePlanIdRef.current;
      if (runningPlan) {
        activePlanIdRef.current = undefined;
        void api.call('db.diff.cancel', { planId: runningPlan }).catch(() => {});
      }
    };
  }, [api, applyDiffDone, mode]);

  const filteredTables = useMemo(() => {
    const needle = tableFilter.trim().toLowerCase();
    if (!needle) return sourceTables;
    return sourceTables.filter((t) => t.toLowerCase().includes(needle));
  }, [sourceTables, tableFilter]);

  function toggleTable(name: string) {
    setSelectedTables((prev) => (prev.includes(name) ? prev.filter((t) => t !== name) : [...prev, name]));
    setValidation(undefined);
  }

  async function pickOutputSqlFile() {
    setError('');
    try {
      const stem = `${mode}-${sourceDb || sourceConn?.name || 'sync'}`;
      const picked = await api.call('dialog.pick', {
        purpose: 'dbSqlSave',
        defaultName: sanitizeDefaultFileName(stem, '.sql', mode),
      });
      if (picked) {
        setOutputToken(picked.token);
        setOutputFileName(picked.name);
        setValidation(undefined);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function saveProfile() {
    const cleanName = profileName.trim();
    if (!cleanName) {
      setError('请输入方案名称后再保存。');
      return;
    }
    setError('');
    try {
      const typeOverrideMap: Record<string, string> = {};
      for (const row of typeOverrides) {
        if (row.sourceType.trim() && row.targetType.trim()) {
          typeOverrideMap[row.sourceType.trim()] = row.targetType.trim();
        }
      }
      const specObj: Record<string, unknown> = {
        sourceDatabase: sourceDb.trim(),
        sourceSchema: sourceSchema.trim(),
        targetDatabase: targetDb.trim(),
        targetSchema: targetSchema.trim(),
        tables: selectedTables,
        toSqlFile,
        continueOnError,
        batchSize,
      };
      if (mode === 'transfer') {
        Object.assign(specObj, {
          includeStructure,
          includeData,
          dropTarget,
          deferIndexes,
          typeOverrides: typeOverrideMap,
        });
      } else if (mode === 'schema_sync') {
        specObj.options = schemaDiffOpts;
      } else {
        specObj.options = dataDiffOpts;
        specObj.tableConfigs = dataTableConfigs;
      }
      const res = await api.call('db.profile.save', {
        profile: {
          ...(selectedProfileId ? { id: selectedProfileId } : {}),
          kind: mode,
          name: cleanName,
          description: `${sourceConn?.name ?? ''} → ${targetConn?.name ?? ''}`,
          ...(sourceConnId ? { sourceConnId } : {}),
          ...(targetConnId ? { targetConnId } : {}),
          specJson: JSON.stringify(specObj),
        },
      });
      setSelectedProfileId(res.profile.id);
      const list = await api.call('db.profile.list', { kind: mode });
      setProfiles(list.profiles ?? []);
      onProfilesChanged?.();
      setNotice(`已保存方案「${res.profile.name}」。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  // Schema Diff & Data Diff async plan starters
  async function startDiffPlan() {
    if (!sourceConnId || !targetConnId) {
      setError('请选择源数据库连接与目标数据库连接。');
      return;
    }
    setError('');
    setNotice('');
    setPlanning(true);
    setDiffProgress(undefined);
    setValidation(undefined);
    try {
      let planId = '';
      if (mode === 'schema_sync') {
        setSchemaPlanResult(undefined);
        const res = await api.call('db.diff.schemaPlan', {
          sourceConnectionId: sourceConnId,
          targetConnectionId: targetConnId,
          ...(sourceDb.trim() ? { sourceDatabase: sourceDb.trim() } : {}),
          ...(sourceSchema.trim() ? { sourceSchema: sourceSchema.trim() } : {}),
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          ...(selectedTables.length > 0 ? { tables: selectedTables } : {}),
          options: schemaDiffOpts,
        });
        planId = res.planId;
      } else if (mode === 'data_sync') {
        setDataPlanResult(undefined);
        const tableSpecs: DbDataDiffTableSpec[] = selectedTables.map((tbl) => {
          const cfg = dataTableConfigs[tbl];
          const matchKeys = (cfg?.matchKeysText ?? '')
            .split(/[,，]/)
            .map((s) => s.trim())
            .filter(Boolean);
          return {
            table: tbl,
            ...(cfg?.targetTable?.trim() ? { targetTable: cfg.targetTable.trim() } : {}),
            ...(matchKeys.length > 0 ? { matchKeys } : {}),
            ...(cfg?.whereClause?.trim() ? { whereClause: cfg.whereClause.trim() } : {}),
          };
        });
        const res = await api.call('db.diff.dataPlan', {
          sourceConnectionId: sourceConnId,
          targetConnectionId: targetConnId,
          ...(sourceDb.trim() ? { sourceDatabase: sourceDb.trim() } : {}),
          ...(sourceSchema.trim() ? { sourceSchema: sourceSchema.trim() } : {}),
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          ...(tableSpecs.length > 0 ? { tables: tableSpecs } : {}),
          options: dataDiffOpts,
        });
        planId = res.planId;
      }
      activePlanIdRef.current = planId;
      const bufferedProg = pendingDiffProgressRef.current.get(planId);
      if (bufferedProg) {
        pendingDiffProgressRef.current.delete(planId);
        setDiffProgress(bufferedProg);
      }
      const bufferedDone = pendingDiffDoneRef.current.get(planId);
      if (bufferedDone) {
        pendingDiffDoneRef.current.delete(planId);
        applyDiffDone(bufferedDone);
      }
    } catch (cause) {
      setPlanning(false);
      setError(faultText(cause));
    }
  }

  async function cancelDiffPlan() {
    const pid = activePlanIdRef.current;
    if (!pid) return;
    try {
      await api.call('db.diff.cancel', { planId: pid });
      setNotice('已请求中止比对规划…');
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  const orderedSchemaItems = useMemo(
    () => (schemaPlanResult ? orderSchemaItemsByTopo(schemaPlanResult.items, schemaPlanResult.topoOrder) : []),
    [schemaPlanResult],
  );

  const selectedSchemaItems = useMemo(
    () => orderedSchemaItems.filter((item) => selectedDiffItemIds.has(item.id)),
    [orderedSchemaItems, selectedDiffItemIds],
  );

  const selectedDestructiveCount = useMemo(
    () => selectedSchemaItems.filter((item) => item.destructive).length,
    [selectedSchemaItems],
  );

  const combinedSchemaDdl = useMemo(
    () => selectedSchemaItems.flatMap((item) => item.statements ?? []).join(';\n\n'),
    [selectedSchemaItems],
  );

  const selectedDataSyncTableOptions = useMemo<DbDataSyncTableOption[]>(() => {
    if (!dataPlanResult) return [];
    const out: DbDataSyncTableOption[] = [];
    for (const tbl of dataPlanResult.tables ?? []) {
      const choice = dataSyncActions[tbl.table];
      if (!choice) continue;
      if (!choice.applyInserts && !choice.applyUpdates && !choice.applyDeletes) continue;
      out.push({
        table: tbl.table,
        ...(tbl.targetTable ? { targetTable: tbl.targetTable } : {}),
        ...((tbl.matchKeys ?? []).length > 0 ? { matchKeys: tbl.matchKeys } : {}),
        applyInserts: choice.applyInserts,
        applyUpdates: choice.applyUpdates,
        applyDeletes: choice.applyDeletes,
      });
    }
    return out;
  }, [dataPlanResult, dataSyncActions]);

  const hasSelectedDataDeletes = useMemo(
    () => selectedDataSyncTableOptions.some((t) => t.applyDeletes),
    [selectedDataSyncTableOptions],
  );

  function buildJobSpec(): DbJobSpec | null {
    if (!sourceConnId) {
      setError('请选择源数据库连接。');
      return null;
    }
    if (!toSqlFile && !targetConnId) {
      setError('请选择目标数据库连接，或勾选导出为 .sql 文件。');
      return null;
    }
    if (toSqlFile && !outputToken) {
      setError('已勾选导出 SQL 脚本，请先点击「选择保存路径 (.sql)」。');
      return null;
    }

    const base: DbJobSpec = {
      kind: mode,
      requestKey: requestKey(),
      sourceConnectionId: sourceConnId,
      ...(targetConnId ? { targetConnectionId: targetConnId } : {}),
      ...(sourceDb.trim() ? { databaseName: sourceDb.trim() } : {}),
      ...(sourceSchema.trim() ? { schemaName: sourceSchema.trim() } : {}),
      ...(toSqlFile ? { outputToken } : {}),
      continueOnError,
      confirmed: true,
    };

    if (mode === 'transfer') {
      if (!includeStructure && !includeData) {
        setError('请至少勾选「传输表结构」或「传输表数据」之一。');
        return null;
      }
      if (selectedTables.length === 0) {
        setError('请至少选择一张源表进行传输。');
        return null;
      }
      const cleanOverrides: Record<string, string> = {};
      for (const row of typeOverrides) {
        const k = row.sourceType.trim();
        const v = row.targetType.trim();
        if (k && v) cleanOverrides[k] = v;
      }
      return {
        ...base,
        objects: selectedTables,
        transferOptions: {
          tables: selectedTables,
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          includeStructure,
          includeData,
          dropTarget,
          deferIndexes,
          batchSize: Math.max(1, Math.min(100_000, Math.round(batchSize) || 1000)),
          ...(Object.keys(cleanOverrides).length > 0 ? { typeOverrides: cleanOverrides } : {}),
          continueOnError,
          toSqlFile,
        },
      };
    }

    if (mode === 'schema_sync') {
      if (!schemaPlanResult || selectedSchemaItems.length === 0) {
        setError('请先执行结构比对并至少勾选一项差异变更。');
        return null;
      }
      const hasPlanId = Boolean(schemaPlanResult.planId);
      const fallbackStatements = !hasPlanId
        ? selectedSchemaItems.flatMap((i) => i.statements ?? []).filter((s) => s.trim().length > 0)
        : [];
      return {
        ...base,
        schemaSyncOptions: {
          ...(hasPlanId ? { planId: schemaPlanResult.planId, itemIds: selectedSchemaItems.map((i) => i.id) } : {}),
          ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
          ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
          ...(fallbackStatements.length > 0 ? { statements: fallbackStatements } : {}),
          continueOnError,
          toSqlFile,
        },
      };
    }

    // data_sync
    if (!dataPlanResult || selectedDataSyncTableOptions.length === 0) {
      setError('请先执行数据比对并至少为一张表勾选新增、修改或删除同步操作。');
      return null;
    }
    return {
      ...base,
      dataSyncOptions: {
        planId: dataPlanResult.planId,
        ...(targetDb.trim() ? { targetDatabase: targetDb.trim() } : {}),
        ...(targetSchema.trim() ? { targetSchema: targetSchema.trim() } : {}),
        tables: selectedDataSyncTableOptions,
        batchSize: Math.max(1, Math.min(100_000, Math.round(batchSize) || 1000)),
        throttleMs: Math.max(0, Math.min(60_000, Math.round(dataDiffOpts.throttleMs ?? 0) || 0)),
        continueOnError,
        toSqlFile,
      },
    };
  }

  async function runValidate() {
    setError('');
    const spec = buildJobSpec();
    if (!spec) return;
    setBusy(true);
    try {
      const res = await api.call('db.job.validate', spec);
      setValidation(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runStartJob() {
    setError('');
    if (mode === 'transfer' && !toSqlFile && (dropTarget || targetConn?.envTag === 'prod') && !transferDangerConfirmed) {
      setError('目标为生产环境或勾选了删除目标表，请先勾选下方安全确认项。');
      return;
    }
    if (mode === 'schema_sync' && !schemaSyncConfirmed) {
      setError('请先核对增量 DDL 预览并勾选确认执行结构同步。');
      return;
    }
    if (mode === 'data_sync' && !dataSyncConfirmed) {
      setError('请先核对表差异统计并勾选确认执行数据同步。');
      return;
    }
    const spec = buildJobSpec();
    if (!spec) return;
    setBusy(true);
    try {
      if (mode === 'transfer') {
        const check = await api.call('db.job.validate', spec);
        setValidation(check);
        if (!check.ok) {
          setError(check.summary || '预检未通过，请修正配置后重试。');
          setBusy(false);
          return;
        }
      }
      const res = await api.call('db.job.start', spec);
      if (toSqlFile) {
        setOutputToken('');
        setOutputFileName('');
      }
      setNotice(`已启动${MODE_META[mode].title}任务：${res.jobId}`);
      onLog?.('info', MODE_META[mode].title, `已启动后台任务 ${res.jobId}`);
      onJobStarted(res.jobId, res.job);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  function applyCrossEnginePreset() {
    if (!sourceConn || !targetConn) return;
    const preset: Array<[string, string]> =
      targetConn.engine === 'postgresql'
        ? [['tinyint(1)', 'boolean'], ['datetime', 'timestamp'], ['longtext', 'text'], ['json', 'jsonb']]
        : targetConn.engine === 'mysql' || targetConn.engine === 'mariadb'
          ? [['boolean', 'tinyint(1)'], ['jsonb', 'json'], ['bytea', 'longblob'], ['uuid', 'char(36)']]
          : [['datetime', 'text'], ['json', 'text']];
    setTypeOverrides(preset.map(([sourceType, targetType]) => ({ id: `ov-${overrideRowSeq++}`, sourceType, targetType })));
  }

  if (relationalConns.length === 0) {
    return (
      <div className="db-p3-pane">
        <div className="db-pad">
          <EmptyState icon={<Database size={22} />} title="暂无可用的关系型数据库连接">
            请先新建 MySQL、MariaDB、PostgreSQL、SQLite、SQL Server 或 Oracle 连接后再使用{MODE_META[mode].title}。
          </EmptyState>
        </div>
      </div>
    );
  }

  const activeSchemaItem = orderedSchemaItems.find((i) => i.id === activeDiffItemId) ?? orderedSchemaItems[0];
  const activeDataSummary = dataPlanResult?.tables.find((t) => t.table === activeDataTable) ?? dataPlanResult?.tables[0];
  const filteredSamples = (activeDataSummary?.samples ?? []).filter(
    (s) => sampleActionFilter === 'all' || s.action === sampleActionFilter,
  );

  return (
    <div className="db-p3-pane">
      {/* Top Toolbar */}
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          {mode === 'transfer' ? <ArrowRightLeft size={15} aria-hidden="true" /> : <GitCompare size={15} aria-hidden="true" />}
          <strong>{MODE_META[mode].title}</strong>
          <span className="db-muted-chip">{MODE_META[mode].subtitle}</span>
        </div>
        <div className="db-toolbar-group">
          <button type="button" className="db-tb-btn" disabled={busy || planning} onClick={() => void runValidate()}>
            <FileCode2 size={13} aria-hidden="true" />预检
          </button>
          <button
            type="button"
            className={`db-tb-btn ${(selectedDestructiveCount > 0 || hasSelectedDataDeletes || dropTarget || targetConn?.envTag === 'prod') && !toSqlFile ? 'is-danger' : 'is-primary'}`}
            disabled={busy || planning}
            onClick={() => void runStartJob()}
          >
            {busy ? <Spinner /> : toSqlFile ? <Download size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            {toSqlFile ? '导出 SQL 脚本' : MODE_META[mode].runLabel}
          </button>
        </div>
      </div>

      <div className="db-p3-scroll">
        {/* Saved Profile Bar */}
        <section className="db-p3-card">
          <div className="db-profile-bar">
            <Bookmark size={14} aria-hidden="true" />
            <select
              aria-label="加载已保存方案"
              value={selectedProfileId}
              onChange={(e) => {
                const pid = e.currentTarget.value;
                setSelectedProfileId(pid);
                const found = profiles.find((p) => p.id === pid);
                if (found) applyProfileJson(found);
              }}
            >
              <option value="">— 选择已保存{MODE_META[mode].title}方案 ({profiles.length}) —</option>
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>{p.name}{p.description ? ` (${p.description})` : ''}</option>
              ))}
            </select>
            <input
              className="db-mini-input"
              aria-label="方案名称"
              placeholder="输入方案名称…"
              value={profileName}
              onChange={(e) => setProfileName(e.currentTarget.value)}
            />
            <button type="button" className="db-tb-btn" onClick={() => void saveProfile()}>
              <Save size={13} aria-hidden="true" />保存方案
            </button>
          </div>
        </section>

        {/* Source & Target Connection Pickers */}
        <section className="db-p3-grid-2">
          <div className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>源数据库 (Source)</strong>
              {sourceConn && <Badge tone={DB_ENV_META[sourceConn.envTag].badgeTone}>{DB_ENV_META[sourceConn.envTag].label}</Badge>}
            </div>
            <div className="db-p3-form-grid">
              <label className="db-field">
                <span>源连接</span>
                <select
                  aria-label="源数据库连接"
                  value={sourceConnId}
                  onChange={(e) => {
                    setSourceConnId(e.currentTarget.value);
                    setSourceDb('');
                    setSourceSchema('');
                    setSchemaPlanResult(undefined);
                    setDataPlanResult(undefined);
                    setValidation(undefined);
                  }}
                >
                  {relationalConns.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                  ))}
                </select>
              </label>
              <label className="db-field">
                <span>源库名</span>
                {sourceDbs.length > 0 ? (
                  <select aria-label="源数据库名" value={sourceDb} onChange={(e) => setSourceDb(e.currentTarget.value)}>
                    <option value="">（默认库）</option>
                    {sourceDbs.map((db) => <option key={db} value={db}>{db}</option>)}
                  </select>
                ) : (
                  <input aria-label="源数据库名" value={sourceDb} placeholder={sourceConn?.databaseName || '默认库'} onChange={(e) => setSourceDb(e.currentTarget.value)} />
                )}
              </label>
              {sourceMeta?.hasSchemas && (
                <label className="db-field">
                  <span>源 Schema</span>
                  <input aria-label="源模式" value={sourceSchema} placeholder="如 public / dbo" onChange={(e) => setSourceSchema(e.currentTarget.value)} />
                </label>
              )}
            </div>
          </div>

          <div className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>目标数据库 (Target)</strong>
              <div className="db-toolbar-group">
                {targetConn && <Badge tone={DB_ENV_META[targetConn.envTag].badgeTone}>{DB_ENV_META[targetConn.envTag].label}</Badge>}
                {targetConn?.readOnly && <Badge tone="warn">只读</Badge>}
              </div>
            </div>
            <div className="db-p3-form-grid">
              <label className="db-field">
                <span>目标连接</span>
                <select
                  aria-label="目标数据库连接"
                  value={targetConnId}
                  onChange={(e) => {
                    setTargetConnId(e.currentTarget.value);
                    setTargetDb('');
                    setTargetSchema('');
                    setSchemaPlanResult(undefined);
                    setDataPlanResult(undefined);
                    setValidation(undefined);
                  }}
                >
                  {relationalConns.map((c) => (
                    <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                  ))}
                </select>
              </label>
              <label className="db-field">
                <span>目标库名</span>
                {targetDbs.length > 0 ? (
                  <select aria-label="目标数据库名" value={targetDb} onChange={(e) => setTargetDb(e.currentTarget.value)}>
                    <option value="">（默认库）</option>
                    {targetDbs.map((db) => <option key={db} value={db}>{db}</option>)}
                  </select>
                ) : (
                  <input aria-label="目标数据库名" value={targetDb} placeholder={targetConn?.databaseName || '默认库'} onChange={(e) => setTargetDb(e.currentTarget.value)} />
                )}
              </label>
              {targetMeta?.hasSchemas && (
                <label className="db-field">
                  <span>目标 Schema</span>
                  <input aria-label="目标模式" value={targetSchema} placeholder="如 public / dbo" onChange={(e) => setTargetSchema(e.currentTarget.value)} />
                </label>
              )}
            </div>
            {targetConn?.readOnly && !toSqlFile && (
              <Notice tone="warn">目标连接处于只读模式，直接写入将被后端安全拦截；可勾选「导出为 .sql 脚本文件」。</Notice>
            )}
          </div>
        </section>

        {/* Source Table Multi-Select */}
        <section className="db-p3-card">
          <div className="db-p3-card-head">
            <div className="db-toolbar-group">
              <Table2 size={14} aria-hidden="true" />
              <strong>源表范围（已选 {selectedTables.length}/{sourceTables.length}）</strong>
            </div>
            <div className="db-toolbar-group">
              <label className="rd-search db-inline-search">
                <Search size={13} aria-hidden="true" />
                <input aria-label="筛选源表" placeholder="筛选表名…" value={tableFilter} onChange={(e) => setTableFilter(e.currentTarget.value)} />
              </label>
              <button type="button" className="db-tb-btn" onClick={() => setSelectedTables([...sourceTables])}>全选</button>
              <button type="button" className="db-tb-btn" onClick={() => setSelectedTables([])}>清空</button>
              <button type="button" className="db-tb-btn" disabled={loadingTables} onClick={() => void loadSourceTables()}>
                {loadingTables ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新表
              </button>
            </div>
          </div>
          {sourceTables.length === 0 ? (
            <p className="db-muted-pad">{loadingTables ? '正在加载源表列表…' : '当前源库暂无可选表（您也可以不限定表范围以对比整库）。'}</p>
          ) : (
            <div className="db-p3-table-chips">
              {filteredTables.map((tbl) => {
                const checked = selectedTables.includes(tbl);
                return (
                  <label key={tbl} className={`db-p3-chip${checked ? ' is-selected' : ''}`}>
                    <input type="checkbox" checked={checked} onChange={() => toggleTable(tbl)} />
                    <span>{tbl}</span>
                  </label>
                );
              })}
            </div>
          )}
        </section>

        {/* Mode-Specific Configuration */}
        {mode === 'transfer' && (
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>传输选项与异构类型映射</strong>
              {sourceConn && targetConn && sourceConn.engine !== targetConn.engine && (
                <button type="button" className="db-tb-btn" onClick={applyCrossEnginePreset}>
                  填入 {getEngineMeta(sourceConn.engine).shortLabel} → {getEngineMeta(targetConn.engine).shortLabel} 常用映射
                </button>
              )}
            </div>
            <div className="db-p3-check-grid">
              <label className="rd-check">
                <input type="checkbox" checked={includeStructure} onChange={(e) => setIncludeStructure(e.currentTarget.checked)} />
                传输表结构 (includeStructure)
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={includeData} onChange={(e) => setIncludeData(e.currentTarget.checked)} />
                传输表数据 (includeData)
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={deferIndexes} onChange={(e) => setDeferIndexes(e.currentTarget.checked)} />
                延迟创建索引与外键 (deferIndexes)
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={dropTarget} onChange={(e) => { setDropTarget(e.currentTarget.checked); setTransferDangerConfirmed(false); }} />
                <span className={dropTarget ? 'db-text-danger' : undefined}>传输前删除目标同名表 (dropTarget)</span>
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={continueOnError} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
                遇单表/单行错误继续执行 (continueOnError)
              </label>
              <label className="db-inline-num-field">
                <span>批大小 (batchSize)</span>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={batchSize}
                  onChange={(e) => setBatchSize(Math.max(1, Number(e.currentTarget.value) || 1000))}
                />
              </label>
            </div>

            {/* Type Overrides */}
            <div className="db-p3-subblock">
              <div className="db-p3-card-head">
                <span>字段类型覆盖 (typeOverrides)</span>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => setTypeOverrides((prev) => [...prev, { id: `ov-${overrideRowSeq++}`, sourceType: '', targetType: '' }])}
                >
                  <Plus size={12} aria-hidden="true" />新增类型映射
                </button>
              </div>
              {typeOverrides.length === 0 ? (
                <p className="db-muted-chip">未配置自定义类型覆盖，将使用内置规范类型自动转换。</p>
              ) : (
                <div className="db-p3-kv-list">
                  {typeOverrides.map((row) => (
                    <div key={row.id} className="db-p3-kv-row">
                      <input
                        aria-label="源字段类型"
                        placeholder="源类型，如 tinyint(1)"
                        value={row.sourceType}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          setTypeOverrides((prev) => prev.map((r) => (r.id === row.id ? { ...r, sourceType: val } : r)));
                        }}
                      />
                      <span>→</span>
                      <input
                        aria-label="目标字段类型"
                        placeholder="目标类型，如 boolean"
                        value={row.targetType}
                        onChange={(e) => {
                          const val = e.currentTarget.value;
                          setTypeOverrides((prev) => prev.map((r) => (r.id === row.id ? { ...r, targetType: val } : r)));
                        }}
                      />
                      <button
                        type="button"
                        className="db-icon-btn"
                        aria-label="删除类型映射"
                        onClick={() => setTypeOverrides((prev) => prev.filter((r) => r.id !== row.id))}
                      >
                        <Trash2 size={13} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {!toSqlFile && (dropTarget || targetConn?.envTag === 'prod') && (
              <Notice tone="warn">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={transferDangerConfirmed}
                    onChange={(e) => setTransferDangerConfirmed(e.currentTarget.checked)}
                  />
                  <span>
                    我已确认向 <strong>{targetConn?.name}</strong> 执行数据传输
                    {dropTarget ? '（含 DROP 目标同名表）' : ''}
                    {targetConn?.envTag === 'prod' ? '（生产环境）' : ''}
                  </span>
                </label>
              </Notice>
            )}
          </section>
        )}

        {mode === 'schema_sync' && (
          <>
            <section className="db-p3-card">
              <div className="db-p3-card-head">
                <strong>结构比对忽略规则</strong>
                <div className="db-toolbar-group">
                  {planning ? (
                    <button type="button" className="db-tb-btn is-danger" onClick={() => void cancelDiffPlan()}>
                      <Square size={12} aria-hidden="true" />停止比对
                    </button>
                  ) : (
                    <button type="button" className="db-tb-btn is-primary" onClick={() => void startDiffPlan()}>
                      <GitCompare size={13} aria-hidden="true" />开始结构比对
                    </button>
                  )}
                </div>
              </div>
              <div className="db-p3-check-grid">
                {([
                  ['ignoreComments', '忽略注释差异'],
                  ['ignoreAutoIncrement', '忽略自增值差异'],
                  ['ignoreCollation', '忽略字符集/排序规则'],
                  ['ignoreForeignKeys', '忽略外键差异'],
                  ['ignoreTriggers', '忽略触发器差异'],
                  ['ignoreViews', '忽略视图差异'],
                  ['includeDrops', '包含目标多余对象的 DROP 项'],
                ] as const).map(([key, label]) => (
                  <label key={key} className="rd-check">
                    <input
                      type="checkbox"
                      checked={Boolean(schemaDiffOpts[key])}
                      onChange={(e) => {
                        const checked = e.currentTarget.checked;
                        setSchemaDiffOpts((prev) => ({ ...prev, [key]: checked }));
                      }}
                    />
                    {label}
                  </label>
                ))}
              </div>
              {planning && (
                <div className="db-p3-progress-box" role="status">
                  <div className="db-p3-progress-head">
                    <Spinner />
                    <span>{diffProgress?.message || '正在采集源/目标结构并计算拓扑序…'}</span>
                    <strong>{percent(diffProgress?.percent ?? 0)}%</strong>
                  </div>
                  <div className="db-p3-progress-bar">
                    <div className="db-p3-progress-fill" style={{ width: `${percent(diffProgress?.percent ?? 15)}%` }} />
                  </div>
                </div>
              )}
            </section>

            {schemaPlanResult && (
              <section className="db-p3-card">
                <div className="db-p3-card-head">
                  <div className="db-toolbar-group">
                    <strong>差异树（按外键拓扑序 · 共 {orderedSchemaItems.length} 项，已勾选 {selectedSchemaItems.length} 项）</strong>
                    {selectedDestructiveCount > 0 && (
                      <Badge tone="error"><ShieldAlert size={11} aria-hidden="true" />含 {selectedDestructiveCount} 项破坏性变更</Badge>
                    )}
                  </div>
                  <div className="db-toolbar-group">
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => setSelectedDiffItemIds(new Set(orderedSchemaItems.filter((i) => !i.destructive).map((i) => i.id)))}
                    >
                      仅选安全项
                    </button>
                    <button
                      type="button"
                      className="db-tb-btn"
                      onClick={() => setSelectedDiffItemIds(new Set(orderedSchemaItems.map((i) => i.id)))}
                    >
                      全选（含破坏性）
                    </button>
                    <button type="button" className="db-tb-btn" onClick={() => setSelectedDiffItemIds(new Set())}>清空</button>
                  </div>
                </div>

                {schemaPlanResult.warnings.length > 0 && (
                  <Notice tone="warn">{schemaPlanResult.warnings.join('；')}</Notice>
                )}

                {orderedSchemaItems.length === 0 ? (
                  <Notice tone="good">源库与目标库结构完全一致，无需同步变更。</Notice>
                ) : (
                  <div className="db-p3-diff-split">
                    <div className="db-p3-diff-list" role="list" aria-label="结构差异列表">
                      {orderedSchemaItems.map((item, idx) => {
                        const checked = selectedDiffItemIds.has(item.id);
                        const isActive = activeSchemaItem?.id === item.id;
                        return (
                          <div
                            key={item.id}
                            role="listitem"
                            className={`db-p3-diff-row${isActive ? ' is-active' : ''}${item.destructive ? ' is-destructive' : ''}`}
                            onClick={() => setActiveDiffItemId(item.id)}
                          >
                            <input
                              type="checkbox"
                              aria-label={`选择结构差异 ${item.objectName}`}
                              checked={checked}
                              onClick={(e) => e.stopPropagation()}
                              onChange={(e) => {
                                const on = e.currentTarget.checked;
                                setSelectedDiffItemIds((prev) => {
                                  const next = new Set(prev);
                                  if (on) next.add(item.id);
                                  else next.delete(item.id);
                                  return next;
                                });
                                setSchemaSyncConfirmed(false);
                              }}
                            />
                            <span className="db-p3-topo-idx">#{idx + 1}</span>
                            <Badge tone={item.changeType === 'create' ? 'good' : item.changeType === 'drop' ? 'error' : 'warn'}>
                              {item.changeType.toUpperCase()}
                            </Badge>
                            <span className="db-p3-diff-name">
                              <strong>{item.objectName}</strong>
                              <small>{DB_OBJECT_KIND_LABELS[item.kind]} · {item.summary}</small>
                            </span>
                            {item.destructive && (
                              <Badge tone="error"><AlertTriangle size={11} aria-hidden="true" />破坏性变更</Badge>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    <div className="db-p3-diff-detail">
                      {activeSchemaItem && (
                        <>
                          <div className="db-p3-card-head">
                            <strong>{activeSchemaItem.objectName} · 差异详情</strong>
                            {activeSchemaItem.destructive && <Badge tone="error">破坏性 DDL · 默认不勾选</Badge>}
                          </div>
                          {activeSchemaItem.warnings && activeSchemaItem.warnings.length > 0 && (
                            <Notice tone="warn">{activeSchemaItem.warnings.join('；')}</Notice>
                          )}
                          {(activeSchemaItem.sourceDdl || activeSchemaItem.targetDdl) && (
                            <div className="db-p3-ddl-compare">
                              <div>
                                <small>源端定义</small>
                                <pre className="db-ddl-pre">{activeSchemaItem.sourceDdl || '-- （源端不存在）'}</pre>
                              </div>
                              <div>
                                <small>目标端定义</small>
                                <pre className="db-ddl-pre">{activeSchemaItem.targetDdl || '-- （目标端不存在）'}</pre>
                              </div>
                            </div>
                          )}
                        </>
                      )}

                      <div className="db-p3-card-head">
                        <strong>已选增量同步 DDL 预览（{selectedSchemaItems.length} 项）</strong>
                        <button
                          type="button"
                          className="db-tb-btn"
                          disabled={!combinedSchemaDdl}
                          onClick={() => {
                            void writeClipboardText(api, combinedSchemaDdl).then(() => {
                              setCopiedDdl(true);
                              window.setTimeout(() => setCopiedDdl(false), 1500);
                            });
                          }}
                        >
                          {copiedDdl ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                          {copiedDdl ? '已复制' : '复制 DDL'}
                        </button>
                      </div>
                      <pre className="db-ddl-pre db-p3-ddl-preview">
                        {combinedSchemaDdl || '-- 请在左侧勾选需要同步的差异项'}
                      </pre>

                      {selectedDestructiveCount > 0 && (
                        <Notice tone="error">
                          已勾选 {selectedDestructiveCount} 项破坏性变更（如 DROP 或缩窄列类型），执行可能导致目标库数据丢失，请务必逐句核对！
                        </Notice>
                      )}
                      <label className="rd-check">
                        <input
                          type="checkbox"
                          checked={schemaSyncConfirmed}
                          onChange={(e) => setSchemaSyncConfirmed(e.currentTarget.checked)}
                        />
                        <span>我已核对以上增量 DDL 预览，确认{toSqlFile ? '导出同步 SQL 脚本' : '在目标库应用所选结构同步'}</span>
                      </label>
                    </div>
                  </div>
                )}
              </section>
            )}
          </>
        )}

        {mode === 'data_sync' && (
          <>
            <section className="db-p3-card">
              <div className="db-p3-card-head">
                <strong>数据比对参数与表匹配键</strong>
                <div className="db-toolbar-group">
                  {planning ? (
                    <button type="button" className="db-tb-btn is-danger" onClick={() => void cancelDiffPlan()}>
                      <Square size={12} aria-hidden="true" />停止比对
                    </button>
                  ) : (
                    <button type="button" className="db-tb-btn is-primary" onClick={() => void startDiffPlan()}>
                      <GitCompare size={13} aria-hidden="true" />开始数据比对
                    </button>
                  )}
                </div>
              </div>
              <div className="db-p3-check-grid">
                <label className="db-inline-num-field">
                  <span>分块大小 (chunkSize)</span>
                  <input
                    type="number"
                    min={1}
                    max={1000000}
                    value={dataDiffOpts.chunkSize ?? 10000}
                    onChange={(e) => {
                      const val = Math.max(1, Number(e.currentTarget.value) || 10000);
                      setDataDiffOpts((prev) => ({ ...prev, chunkSize: val }));
                    }}
                  />
                </label>
                <label className="db-inline-num-field">
                  <span>限速间隔 ms (throttleMs)</span>
                  <input
                    type="number"
                    min={0}
                    max={60000}
                    value={dataDiffOpts.throttleMs ?? 0}
                    onChange={(e) => {
                      const val = Math.max(0, Number(e.currentTarget.value) || 0);
                      setDataDiffOpts((prev) => ({ ...prev, throttleMs: val }));
                    }}
                  />
                </label>
                <label className="db-inline-num-field">
                  <span>每表样本上限</span>
                  <input
                    type="number"
                    min={0}
                    max={10000}
                    value={dataDiffOpts.maxDiffSamplesPerTable ?? 50}
                    onChange={(e) => {
                      const val = Math.max(0, Number(e.currentTarget.value) || 50);
                      setDataDiffOpts((prev) => ({ ...prev, maxDiffSamplesPerTable: val }));
                    }}
                  />
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataDiffOpts.compareInserts !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setDataDiffOpts((prev) => ({ ...prev, compareInserts: checked }));
                    }}
                  />
                  比对新增行
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataDiffOpts.compareUpdates !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setDataDiffOpts((prev) => ({ ...prev, compareUpdates: checked }));
                    }}
                  />
                  比对修改行
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataDiffOpts.compareDeletes !== false}
                    onChange={(e) => {
                      const checked = e.currentTarget.checked;
                      setDataDiffOpts((prev) => ({ ...prev, compareDeletes: checked }));
                    }}
                  />
                  比对删除行
                </label>
              </div>

              {selectedTables.length > 0 && (
                <div className="db-p3-subblock">
                  <table className="db-mini-table">
                    <thead>
                      <tr>
                        <th>源表</th>
                        <th>目标表名（留空同名）</th>
                        <th>自定义匹配键 matchKeys（逗号分隔，留空自动用主键）</th>
                        <th>过滤条件 WHERE（可选）</th>
                      </tr>
                    </thead>
                    <tbody>
                      {selectedTables.map((tbl) => {
                        const cfg = dataTableConfigs[tbl] ?? { targetTable: '', matchKeysText: '', whereClause: '' };
                        return (
                          <tr key={tbl}>
                            <td><code>{tbl}</code></td>
                            <td>
                              <input
                                className="db-cell-mini-input"
                                aria-label={`${tbl} 目标表名`}
                                placeholder={tbl}
                                value={cfg.targetTable}
                                onChange={(e) => {
                                  const val = e.currentTarget.value;
                                  setDataTableConfigs((prev) => ({ ...prev, [tbl]: { ...cfg, targetTable: val } }));
                                }}
                              />
                            </td>
                            <td>
                              <input
                                className="db-cell-mini-input"
                                aria-label={`${tbl} 匹配键`}
                                placeholder="默认主键，如 id 或 tenant_id,code"
                                value={cfg.matchKeysText}
                                onChange={(e) => {
                                  const val = e.currentTarget.value;
                                  setDataTableConfigs((prev) => ({ ...prev, [tbl]: { ...cfg, matchKeysText: val } }));
                                }}
                              />
                            </td>
                            <td>
                              <input
                                className="db-cell-mini-input"
                                aria-label={`${tbl} 过滤条件`}
                                placeholder="如 updated_at >= '2026-01-01'"
                                value={cfg.whereClause}
                                onChange={(e) => {
                                  const val = e.currentTarget.value;
                                  setDataTableConfigs((prev) => ({ ...prev, [tbl]: { ...cfg, whereClause: val } }));
                                }}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {planning && (
                <div className="db-p3-progress-box" role="status">
                  <div className="db-p3-progress-head">
                    <Spinner />
                    <span>{diffProgress?.message || '正在分块校验并比对数据行差异…'}</span>
                    <strong>{percent(diffProgress?.percent ?? 0)}%</strong>
                  </div>
                  <div className="db-p3-progress-bar">
                    <div className="db-p3-progress-fill" style={{ width: `${percent(diffProgress?.percent ?? 15)}%` }} />
                  </div>
                </div>
              )}
            </section>

            {dataPlanResult && (
              <section className="db-p3-card">
                <div className="db-p3-card-head">
                  <strong>数据差异汇总与逐表同步操作（共 {dataPlanResult.tables.length} 张表）</strong>
                  <div className="db-toolbar-group">
                    <label className="db-inline-num-field">
                      <span>批大小</span>
                      <input
                        type="number"
                        min={1}
                        max={100000}
                        value={batchSize}
                        onChange={(e) => setBatchSize(Math.max(1, Number(e.currentTarget.value) || 1000))}
                      />
                    </label>
                    <label className="rd-check">
                      <input type="checkbox" checked={continueOnError} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
                      遇错继续
                    </label>
                  </div>
                </div>

                {dataPlanResult.warnings.length > 0 && (
                  <Notice tone="warn">{dataPlanResult.warnings.join('；')}</Notice>
                )}

                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>表</th>
                      <th>匹配键</th>
                      <th>新增</th>
                      <th>修改</th>
                      <th>删除</th>
                      <th>一致</th>
                      <th>应用新增</th>
                      <th>应用修改</th>
                      <th>应用删除</th>
                    </tr>
                  </thead>
                  <tbody>
                    {dataPlanResult.tables.map((tbl) => {
                      const choice = dataSyncActions[tbl.table] ?? { applyInserts: false, applyUpdates: false, applyDeletes: false };
                      const isActive = activeDataSummary?.table === tbl.table;
                      return (
                        <tr
                          key={tbl.table}
                          className={isActive ? 'is-selected' : undefined}
                          onClick={() => setActiveDataTable(tbl.table)}
                        >
                          <td>
                            <strong>{tbl.table}</strong>
                            {tbl.targetTable && tbl.targetTable !== tbl.table && <small> → {tbl.targetTable}</small>}
                            {tbl.chunkedVerified && <Badge tone="info">分块校验</Badge>}
                          </td>
                          <td><code>{tbl.matchKeys.join(', ') || '—'}</code></td>
                          <td><Badge tone={tbl.insertCount > 0 ? 'good' : 'neutral'}>+{tbl.insertCount}</Badge></td>
                          <td><Badge tone={tbl.updateCount > 0 ? 'warn' : 'neutral'}>~{tbl.updateCount}</Badge></td>
                          <td><Badge tone={tbl.deleteCount > 0 ? 'error' : 'neutral'}>-{tbl.deleteCount}</Badge></td>
                          <td>{tbl.sameCount}</td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              aria-label={`${tbl.table} 应用新增`}
                              checked={choice.applyInserts}
                              disabled={tbl.insertCount === 0}
                              onChange={(e) => {
                                const on = e.currentTarget.checked;
                                setDataSyncActions((prev) => ({ ...prev, [tbl.table]: { ...choice, applyInserts: on } }));
                                setDataSyncConfirmed(false);
                              }}
                            />
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              aria-label={`${tbl.table} 应用修改`}
                              checked={choice.applyUpdates}
                              disabled={tbl.updateCount === 0}
                              onChange={(e) => {
                                const on = e.currentTarget.checked;
                                setDataSyncActions((prev) => ({ ...prev, [tbl.table]: { ...choice, applyUpdates: on } }));
                                setDataSyncConfirmed(false);
                              }}
                            />
                          </td>
                          <td onClick={(e) => e.stopPropagation()}>
                            <input
                              type="checkbox"
                              aria-label={`${tbl.table} 应用删除`}
                              checked={choice.applyDeletes}
                              disabled={tbl.deleteCount === 0}
                              onChange={(e) => {
                                const on = e.currentTarget.checked;
                                setDataSyncActions((prev) => ({ ...prev, [tbl.table]: { ...choice, applyDeletes: on } }));
                                setDataSyncConfirmed(false);
                              }}
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>

                {/* Sample Rows Comparison */}
                {activeDataSummary && (
                  <div className="db-p3-subblock">
                    <div className="db-p3-card-head">
                      <strong>样本行对比 · {activeDataSummary.table}（展示 {filteredSamples.length} 条）</strong>
                      <div className="db-toolbar-group">
                        {(['all', 'insert', 'update', 'delete'] as const).map((act) => (
                          <button
                            key={act}
                            type="button"
                            className={`db-seg-btn${sampleActionFilter === act ? ' is-active' : ''}`}
                            onClick={() => setSampleActionFilter(act)}
                          >
                            {act === 'all' ? '全部' : act === 'insert' ? '新增' : act === 'update' ? '修改' : '删除'}
                          </button>
                        ))}
                      </div>
                    </div>
                    {filteredSamples.length === 0 ? (
                      <p className="db-muted-chip">当前筛选下无样本行。</p>
                    ) : (
                      <div className="db-p3-sample-wrap">
                        <table className="db-mini-table">
                          <thead>
                            <tr><th>动作</th><th>匹配键值</th><th>变更列</th><th>源端行数据</th><th>目标端行数据</th></tr>
                          </thead>
                          <tbody>
                            {filteredSamples.map((sample, idx) => (
                              <tr key={idx}>
                                <td>
                                  <Badge tone={sample.action === 'insert' ? 'good' : sample.action === 'delete' ? 'error' : 'warn'}>
                                    {sample.action === 'insert' ? '新增' : sample.action === 'delete' ? '删除' : '修改'}
                                  </Badge>
                                </td>
                                <td><code>{formatRowValue(sample.key)}</code></td>
                                <td>
                                  {sample.changedColumns && sample.changedColumns.length > 0
                                    ? sample.changedColumns.map((col) => <Badge key={col} tone="warn">{col}</Badge>)
                                    : '—'}
                                </td>
                                <td><code className="db-sql-preview">{sample.sourceRow ? formatRowValue(sample.sourceRow) : '—'}</code></td>
                                <td><code className="db-sql-preview">{sample.targetRow ? formatRowValue(sample.targetRow) : '—'}</code></td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                )}

                {hasSelectedDataDeletes && (
                  <Notice tone="error">已勾选包含「应用删除 (DELETE)」的同步项，执行将删除目标库中多余记录，请谨慎核对！</Notice>
                )}
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={dataSyncConfirmed}
                    onChange={(e) => setDataSyncConfirmed(e.currentTarget.checked)}
                  />
                  <span>我已核对以上各表差异统计与样本行，确认{toSqlFile ? '导出增量 SQL 文件' : '执行数据同步'}</span>
                </label>
              </section>
            )}
          </>
        )}

        {/* SQL Script Export Mode */}
        <section className="db-p3-card">
          <div className="db-p3-sql-export-row">
            <label className="rd-check">
              <input
                type="checkbox"
                checked={toSqlFile}
                onChange={(e) => {
                  setToSqlFile(e.currentTarget.checked);
                  setValidation(undefined);
                }}
              />
              <span>导出为 .sql 脚本文件（不直接写入目标数据库）</span>
            </label>
            {toSqlFile && (
              <div className="db-toolbar-group">
                <button type="button" className="db-tb-btn" onClick={() => void pickOutputSqlFile()}>
                  <Download size={13} aria-hidden="true" />选择保存路径 (.sql)
                </button>
                <span className="db-muted-chip">{outputFileName || '尚未选择导出路径'}</span>
              </div>
            )}
          </div>
        </section>

        {validation && (
          <Notice tone={validation.ok ? (validation.destructive ? 'warn' : 'good') : 'error'}>
            <div>
              <strong>{validation.summary}</strong>
              {validation.warnings && validation.warnings.length > 0 && <p>{validation.warnings.join('；')}</p>}
            </div>
          </Notice>
        )}
        {notice && <Notice tone="good">{notice}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>
    </div>
  );
}
