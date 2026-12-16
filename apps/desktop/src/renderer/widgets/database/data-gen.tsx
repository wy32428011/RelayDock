import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle, Bookmark, Database, Download, Eye, GitBranch, Play,
  RefreshCw, Save, ShieldAlert, Sparkles, Table2,
} from 'lucide-react';
import type {
  Bridge,
  DbColumnDef,
  DbConnection,
  DbDataGenColumnRule,
  DbDataGenGenerator,
  DbDataGenPreviewResult,
  DbDataGenTableRule,
  DbForeignKeyDef,
  DbJobSpec,
  DbJobSummary,
  DbProfile,
  DbTableInspect,
} from '@relaydock/protocol';
import { faultText, requestKey } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  computeFkTopoOrder,
  DB_DATAGEN_GENERATOR_META,
  DB_ENV_META,
  getEngineMeta,
  sanitizeDefaultFileName,
} from './utils';

export interface DbDataGenPaneProps {
  api: Bridge;
  connections: DbConnection[];
  defaultConnectionId?: string;
  defaultDatabase?: string;
  defaultSchema?: string;
  defaultTables?: string[];
  initialProfile?: DbProfile;
  onProfilesChanged?: () => void;
  onJobStarted: (jobId: string, job?: DbJobSummary) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface TableRuleState {
  rowCount: number;
  columns: DbDataGenColumnRule[];
  foreignKeys: DbForeignKeyDef[];
  columnTypes: Record<string, string>;
}

function inferDefaultColumnRule(col: DbColumnDef, foreignKeys: DbForeignKeyDef[]): DbDataGenColumnRule {
  const fk = foreignKeys.find((f) => f.columns.includes(col.name));
  if (fk) {
    const idx = fk.columns.indexOf(col.name);
    return {
      column: col.name,
      generator: 'fk_sample',
      fkTable: fk.refTable,
      fkColumn: fk.refColumns[idx] ?? fk.refColumns[0] ?? 'id',
      nullRate: col.nullable ? 0.05 : 0,
    };
  }

  const lowerName = col.name.toLowerCase();
  const lowerType = (col.type || '').toLowerCase();

  if (col.autoIncrement || (col.primaryKey && (col.canonicalType === 'int' || col.canonicalType === 'uint' || lowerType.includes('int')))) {
    return { column: col.name, generator: 'sequence', min: 1, step: 1, unique: true, nullRate: 0 };
  }
  if (/phone|mobile|tel/.test(lowerName)) {
    return { column: col.name, generator: 'faker_phone', nullRate: col.nullable ? 0.05 : 0 };
  }
  if (/email|mail/.test(lowerName)) {
    return { column: col.name, generator: 'faker_email', nullRate: col.nullable ? 0.05 : 0 };
  }
  if (/addr|address|street|city/.test(lowerName)) {
    return { column: col.name, generator: 'faker_address', nullRate: col.nullable ? 0.05 : 0 };
  }
  if (/company|corp|org|vendor|enterprise/.test(lowerName)) {
    return { column: col.name, generator: 'faker_company', nullRate: col.nullable ? 0.05 : 0 };
  }
  if (/uuid|guid/.test(lowerName) || col.canonicalType === 'uuid') {
    return { column: col.name, generator: 'faker_uuid', unique: Boolean(col.primaryKey || col.unique), nullRate: 0 };
  }
  if (/(^|_)ip(v4|addr|_addr)?$/.test(lowerName)) {
    return { column: col.name, generator: 'faker_ip', nullRate: col.nullable ? 0.05 : 0 };
  }
  if (/url|website|homepage|link/.test(lowerName)) {
    return { column: col.name, generator: 'faker_url', nullRate: col.nullable ? 0.05 : 0 };
  }
  if (/name|author|owner|contact|nick/.test(lowerName)) {
    return { column: col.name, generator: 'faker_cn_name', nullRate: col.nullable ? 0.05 : 0 };
  }
  if (col.canonicalType === 'date' || col.canonicalType === 'datetime' || col.canonicalType === 'timestamp' || /date|time/.test(lowerType)) {
    return {
      column: col.name,
      generator: 'date_range',
      startDate: '2024-01-01',
      endDate: '2026-12-31',
      nullRate: col.nullable ? 0.05 : 0,
    };
  }
  if (col.canonicalType === 'bool' || lowerType.includes('bool') || lowerType === 'tinyint(1)') {
    return { column: col.name, generator: 'enum', values: [true, false], weights: [1, 1], nullRate: 0 };
  }
  if (col.canonicalType === 'float' || col.canonicalType === 'decimal' || /float|double|dec|num/.test(lowerType)) {
    return { column: col.name, generator: 'float_range', min: 1, max: 1000, nullRate: col.nullable ? 0.05 : 0 };
  }
  if (col.canonicalType === 'int' || col.canonicalType === 'uint' || lowerType.includes('int')) {
    return { column: col.name, generator: 'int_range', min: 1, max: 10000, nullRate: col.nullable ? 0.05 : 0 };
  }
  return { column: col.name, generator: 'faker_text', nullRate: col.nullable ? 0.05 : 0 };
}

function sanitizeColumnRuleForRpc(rule: DbDataGenColumnRule): DbDataGenColumnRule {
  const out: DbDataGenColumnRule = {
    column: rule.column,
    generator: rule.generator,
  };
  if (typeof rule.nullRate === 'number' && Number.isFinite(rule.nullRate)) {
    out.nullRate = Math.min(1, Math.max(0, rule.nullRate));
  }
  if (rule.unique) out.unique = true;

  switch (rule.generator) {
    case 'sequence':
      if (typeof rule.min === 'number' && Number.isFinite(rule.min)) out.min = rule.min;
      if (typeof rule.step === 'number' && Number.isFinite(rule.step)) out.step = rule.step;
      if (rule.prefix) out.prefix = rule.prefix;
      break;
    case 'int_range':
    case 'float_range': {
      const minVal = typeof rule.min === 'number' && Number.isFinite(rule.min) ? rule.min : 1;
      const maxVal = typeof rule.max === 'number' && Number.isFinite(rule.max) ? rule.max : Math.max(minVal, 1000);
      out.min = Math.min(minVal, maxVal);
      out.max = Math.max(minVal, maxVal);
      break;
    }
    case 'normal':
      out.mean = typeof rule.mean === 'number' && Number.isFinite(rule.mean) ? rule.mean : 100;
      out.stdDev = typeof rule.stdDev === 'number' && Number.isFinite(rule.stdDev) && rule.stdDev >= 0 ? rule.stdDev : 15;
      if (typeof rule.min === 'number' && Number.isFinite(rule.min)) out.min = rule.min;
      if (typeof rule.max === 'number' && Number.isFinite(rule.max)) {
        out.max = out.min !== undefined ? Math.max(out.min, rule.max) : rule.max;
      }
      break;
    case 'date_range':
      if (rule.startDate?.trim()) out.startDate = rule.startDate.trim();
      if (rule.endDate?.trim()) out.endDate = rule.endDate.trim();
      break;
    case 'regex':
    case 'expr':
      if (rule.pattern) out.pattern = rule.pattern;
      break;
    case 'enum':
      if (rule.values && rule.values.length > 0) out.values = rule.values;
      if (rule.weights && rule.weights.length > 0) {
        out.weights = rule.weights.map((w) => (Number.isFinite(w) && w >= 0 ? w : 1));
      }
      break;
    case 'fk_sample':
      if (rule.fkTable?.trim()) out.fkTable = rule.fkTable.trim();
      if (rule.fkColumn?.trim()) out.fkColumn = rule.fkColumn.trim();
      break;
    case 'const':
      if (rule.constValue !== undefined) out.constValue = rule.constValue;
      break;
    default:
      break;
  }
  return out;
}

function parseEnumValues(text: string): Array<string | number | boolean | null> {
  return text
    .split(/[,，]/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => {
      if (part === 'NULL' || part === 'null') return null;
      if (part === 'true') return true;
      if (part === 'false') return false;
      if (/^-?\d+(?:\.\d+)?$/.test(part)) return Number(part);
      return part;
    });
}

function parseWeights(text: string): number[] {
  return text
    .split(/[,，]/)
    .map((part) => Number(part.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0);
}

export function DbDataGenPane({
  api,
  connections,
  defaultConnectionId,
  defaultDatabase,
  defaultSchema,
  defaultTables,
  initialProfile,
  onProfilesChanged,
  onJobStarted,
  onLog,
}: DbDataGenPaneProps) {
  const relationalConns = useMemo(
    () => connections.filter((c) => getEngineMeta(c.engine).isRelational),
    [connections],
  );

  const initialConnId = useMemo(() => {
    const candidate = initialProfile?.targetConnId ?? defaultConnectionId;
    if (candidate && relationalConns.some((c) => c.id === candidate)) return candidate;
    return relationalConns[0]?.id ?? '';
  }, [defaultConnectionId, initialProfile?.targetConnId, relationalConns]);

  const [connectionId, setConnectionId] = useState(initialConnId);
  const [database, setDatabase] = useState(defaultDatabase ?? '');
  const [schema, setSchema] = useState(defaultSchema ?? '');
  const [databases, setDatabases] = useState<string[]>([]);
  const [availableTables, setAvailableTables] = useState<string[]>([]);
  const [selectedTables, setSelectedTables] = useState<string[]>(() => defaultTables ?? []);
  const [activeTable, setActiveTable] = useState<string>(() => defaultTables?.[0] ?? '');
  const [tableRules, setTableRules] = useState<Record<string, TableRuleState>>({});
  const [loadingTables, setLoadingTables] = useState(false);

  // Global generation parameters
  const [batchSize, setBatchSize] = useState(500);
  const [seedText, setSeedText] = useState('');
  const [continueOnError, setContinueOnError] = useState(false);
  const [toSqlFile, setToSqlFile] = useState(false);
  const [outputToken, setOutputToken] = useState('');
  const [outputFileName, setOutputFileName] = useState('');

  // Profiles
  const [profiles, setProfiles] = useState<DbProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState(initialProfile?.id ?? '');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');

  // Preview state
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewResult, setPreviewResult] = useState<DbDataGenPreviewResult>();
  const [previewActiveTable, setPreviewActiveTable] = useState('');

  // Production confirmation modal
  const [prodModalOpen, setProdModalOpen] = useState(false);
  const [prodConfirmInput, setProdConfirmInput] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = relationalConns.find((c) => c.id === connectionId);
  const engineMeta = selectedConn ? getEngineMeta(selectedConn.engine) : undefined;
  const isProd = selectedConn?.envTag === 'prod';

  const applyProfileJson = useCallback((prof: DbProfile) => {
    try {
      const parsed = JSON.parse(prof.specJson) as Partial<{
        database: string;
        schema: string;
        tables: DbDataGenTableRule[];
        batchSize: number;
        seed: number;
        continueOnError: boolean;
        toSqlFile: boolean;
      }>;
      if (prof.targetConnId && relationalConns.some((c) => c.id === prof.targetConnId)) {
        setConnectionId(prof.targetConnId);
      }
      if (parsed.database !== undefined) setDatabase(parsed.database);
      if (parsed.schema !== undefined) setSchema(parsed.schema);
      if (parsed.batchSize) setBatchSize(parsed.batchSize);
      if (parsed.seed !== undefined) setSeedText(String(parsed.seed));
      if (parsed.continueOnError !== undefined) setContinueOnError(parsed.continueOnError);
      if (parsed.toSqlFile !== undefined) setToSqlFile(parsed.toSqlFile);
      if (Array.isArray(parsed.tables) && parsed.tables.length > 0) {
        const names = parsed.tables.map((t) => t.table);
        setSelectedTables(names);
        setActiveTable(names[0]);
        setTableRules((prev) => {
          const next = { ...prev };
          for (const t of parsed.tables!) {
            next[t.table] = {
              rowCount: t.rowCount,
              columns: t.columns,
              foreignKeys: prev[t.table]?.foreignKeys ?? [],
              columnTypes: prev[t.table]?.columnTypes ?? {},
            };
          }
          return next;
        });
      }
      setProfileName(prof.name);
      setNotice(`已加载数据生成方案「${prof.name}」。`);
      setError('');
    } catch {
      setError('无法解析所选数据生成方案配置。');
    }
  }, [relationalConns]);

  useEffect(() => {
    let live = true;
    api.call('db.profile.list', { kind: 'data_gen' })
      .then((res) => { if (live) setProfiles(res.profiles ?? []); })
      .catch(() => {});
    if (initialProfile) applyProfileJson(initialProfile);
    return () => { live = false; };
  }, [api, applyProfileJson, initialProfile]);

  useEffect(() => {
    if (!connectionId) { setDatabases([]); return; }
    const conn = relationalConns.find((c) => c.id === connectionId);
    if (!conn) return;
    if (conn.engine === 'sqlite') {
      const def = conn.databaseName || 'main';
      setDatabases([def]);
      if (!database) setDatabase(def);
      return;
    }
    let live = true;
    api.call('db.meta.listObjects', { connectionId, kind: 'database', limit: 200 })
      .then((res) => {
        if (!live) return;
        setDatabases((res.items ?? []).map((i) => i.name));
        if (!database && conn.databaseName) setDatabase(conn.databaseName);
      })
      .catch(() => { if (live) setDatabases([]); });
    return () => { live = false; };
  }, [api, connectionId, relationalConns]);

  const inspectTableForRules = useCallback(async (tblName: string) => {
    if (!connectionId) return;
    try {
      const info: DbTableInspect = await api.call('db.meta.inspectObject', {
        connectionId,
        ...(database.trim() ? { database: database.trim() } : {}),
        ...(schema.trim() ? { schema: schema.trim() } : {}),
        kind: 'table',
        name: tblName,
      });
      const colTypes: Record<string, string> = {};
      for (const col of info.columns) colTypes[col.name] = col.type;
      setTableRules((prev) => {
        const existing = prev[tblName];
        if (existing && existing.columns.length > 0) {
          return {
            ...prev,
            [tblName]: {
              ...existing,
              foreignKeys: info.foreignKeys ?? [],
              columnTypes: colTypes,
            },
          };
        }
        return {
          ...prev,
          [tblName]: {
            rowCount: existing?.rowCount ?? 100,
            columns: (info.columns ?? []).map((col) => inferDefaultColumnRule(col, info.foreignKeys ?? [])),
            foreignKeys: info.foreignKeys ?? [],
            columnTypes: colTypes,
          },
        };
      });
    } catch {
      /* Inspect best-effort */
    }
  }, [api, connectionId, database, schema]);

  const loadTables = useCallback(async () => {
    if (!connectionId) { setAvailableTables([]); return; }
    setLoadingTables(true);
    try {
      const res = await api.call('db.meta.listObjects', {
        connectionId,
        ...(database.trim() ? { database: database.trim() } : {}),
        ...(schema.trim() ? { schema: schema.trim() } : {}),
        kind: 'table',
        limit: 500,
      });
      const names = (res.items ?? []).map((i) => i.name);
      setAvailableTables(names);
      if (names.length > 0 && selectedTables.length === 0) {
        const init = defaultTables?.filter((t) => names.includes(t)) ?? [];
        const picked = init.length > 0 ? init : [names[0]];
        setSelectedTables(picked);
        setActiveTable(picked[0]);
        for (const t of picked) void inspectTableForRules(t);
      } else {
        for (const t of selectedTables) {
          if (names.includes(t)) void inspectTableForRules(t);
        }
      }
    } catch {
      setAvailableTables([]);
    } finally {
      setLoadingTables(false);
    }
  }, [api, connectionId, database, defaultTables, inspectTableForRules, schema]);

  useEffect(() => {
    void loadTables();
  }, [loadTables]);

  function toggleTableSelection(tbl: string) {
    setSelectedTables((prev) => {
      if (prev.includes(tbl)) {
        const next = prev.filter((x) => x !== tbl);
        if (activeTable === tbl) setActiveTable(next[0] ?? '');
        return next;
      }
      void inspectTableForRules(tbl);
      if (!activeTable) setActiveTable(tbl);
      return [...prev, tbl];
    });
  }

  // Compute FK topological order (parent tables first)
  const topoInfo = useMemo(() => {
    const deps: Record<string, string[]> = {};
    for (const tbl of selectedTables) {
      const state = tableRules[tbl];
      const fkParents = (state?.foreignKeys ?? []).map((fk) => fk.refTable);
      const ruleParents = (state?.columns ?? [])
        .filter((c) => c.generator === 'fk_sample' && c.fkTable)
        .map((c) => c.fkTable!);
      deps[tbl] = Array.from(new Set([...fkParents, ...ruleParents]));
    }
    return computeFkTopoOrder(selectedTables, deps);
  }, [selectedTables, tableRules]);

  function updateColumnRule(tbl: string, colName: string, patch: Partial<DbDataGenColumnRule>) {
    setTableRules((prev) => {
      const st = prev[tbl];
      if (!st) return prev;
      return {
        ...prev,
        [tbl]: {
          ...st,
          columns: st.columns.map((c) => (c.column === colName ? { ...c, ...patch } : c)),
        },
      };
    });
  }

  function buildCleanedTableRules(): DbDataGenTableRule[] {
    return topoInfo.order.map((tbl) => {
      const st = tableRules[tbl];
      return {
        table: tbl,
        rowCount: Math.max(1, Math.min(10_000_000, Math.round(st?.rowCount ?? 100) || 100)),
        columns: (st?.columns ?? []).map(sanitizeColumnRuleForRpc),
      };
    });
  }

  function parseSeed(): number | undefined {
    const trimmed = seedText.trim();
    if (!trimmed) return undefined;
    const num = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(num) ? num : undefined;
  }

  async function pickOutputSqlFile() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbSqlSave',
        defaultName: sanitizeDefaultFileName(`datagen-${database || selectedConn?.name}`, '.sql', 'datagen'),
      });
      if (picked) {
        setOutputToken(picked.token);
        setOutputFileName(picked.name);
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
    if (selectedTables.length === 0) {
      setError('请至少选择一张表后再保存方案。');
      return;
    }
    setError('');
    try {
      const seed = parseSeed();
      const res = await api.call('db.profile.save', {
        profile: {
          ...(selectedProfileId ? { id: selectedProfileId } : {}),
          kind: 'data_gen',
          name: cleanName,
          description: `${selectedConn?.name ?? ''} · ${selectedTables.length} 张表`,
          targetConnId: connectionId,
          specJson: JSON.stringify({
            database: database.trim(),
            schema: schema.trim(),
            tables: buildCleanedTableRules(),
            batchSize,
            ...(seed !== undefined ? { seed } : {}),
            continueOnError,
            toSqlFile,
          }),
        },
      });
      setSelectedProfileId(res.profile.id);
      const list = await api.call('db.profile.list', { kind: 'data_gen' });
      setProfiles(list.profiles ?? []);
      onProfilesChanged?.();
      setNotice(`已保存数据生成方案「${res.profile.name}」。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function runPreview() {
    if (!connectionId || selectedTables.length === 0) {
      setError('请先选择目标连接与至少一张表。');
      return;
    }
    setPreviewBusy(true);
    setError('');
    setNotice('');
    try {
      const seed = parseSeed();
      const res = await api.call('db.datagen.preview', {
        connectionId,
        ...(database.trim() ? { database: database.trim() } : {}),
        ...(schema.trim() ? { schema: schema.trim() } : {}),
        tables: buildCleanedTableRules(),
        sampleRows: 20,
        ...(seed !== undefined ? { seed } : {}),
      });
      const sorted = [...(res.tables ?? [])].sort((a, b) => a.topoOrder - b.topoOrder);
      setPreviewResult({ tables: sorted });
      setPreviewActiveTable(sorted[0]?.table ?? '');
      setNotice(`样例预览已生成（最多 20 行/表，纯只读未写入目标库）。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setPreviewBusy(false);
    }
  }

  async function submitDataGenJob(prodConfirmed: boolean) {
    if (!connectionId || selectedTables.length === 0) {
      setError('请先选择目标连接与至少一张表。');
      return;
    }
    if (toSqlFile && !outputToken) {
      setError('已勾选导出 .sql 文件，请先选择保存路径。');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const seed = parseSeed();
      const spec: DbJobSpec = {
        kind: 'data_gen',
        requestKey: requestKey(),
        targetConnectionId: connectionId,
        ...(database.trim() ? { databaseName: database.trim() } : {}),
        ...(schema.trim() ? { schemaName: schema.trim() } : {}),
        objects: topoInfo.order,
        ...(toSqlFile ? { outputToken } : {}),
        continueOnError,
        dataGenOptions: {
          tables: buildCleanedTableRules(),
          batchSize: Math.max(1, Math.min(100_000, Math.round(batchSize) || 500)),
          ...(seed !== undefined ? { seed } : {}),
          continueOnError,
          toSqlFile,
          ...(prodConfirmed ? { prodConfirmed: true } : {}),
        },
        confirmed: true,
      };
      const res = await api.call('db.job.start', spec);
      setProdModalOpen(false);
      setProdConfirmInput('');
      if (toSqlFile) {
        setOutputToken('');
        setOutputFileName('');
      }
      setNotice(`已启动数据生成任务：${res.jobId}`);
      onLog?.('info', '数据生成', `已启动数据生成任务 ${res.jobId}（${topoInfo.order.length} 张表）`);
      onJobStarted(res.jobId, res.job);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  function handleStartClick() {
    setError('');
    if (!connectionId || selectedTables.length === 0) {
      setError('请先选择目标连接与至少一张表。');
      return;
    }
    if (toSqlFile && !outputToken) {
      setError('已勾选导出 .sql 文件，请先选择保存路径。');
      return;
    }
    if (isProd) {
      setProdConfirmInput('');
      setProdModalOpen(true);
      return;
    }
    void submitDataGenJob(false);
  }

  if (relationalConns.length === 0) {
    return (
      <div className="db-p3-pane">
        <div className="db-pad">
          <EmptyState icon={<Database size={22} />} title="暂无可用的关系型数据库连接">
            请先新建关系型数据库连接后再使用外键拓扑数据生成器。
          </EmptyState>
        </div>
      </div>
    );
  }

  const activeRuleState = activeTable ? tableRules[activeTable] : undefined;
  const activePreviewTbl = previewResult?.tables.find((t) => t.table === previewActiveTable) ?? previewResult?.tables[0];

  return (
    <div className="db-p3-pane">
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <Sparkles size={15} aria-hidden="true" />
          <strong>外键拓扑数据生成器</strong>
          {selectedConn && <Badge tone={DB_ENV_META[selectedConn.envTag].badgeTone}>{DB_ENV_META[selectedConn.envTag].label}</Badge>}
        </div>
        <div className="db-toolbar-group">
          <button type="button" className="db-tb-btn" disabled={previewBusy || busy || selectedTables.length === 0} onClick={() => void runPreview()}>
            {previewBusy ? <Spinner /> : <Eye size={13} aria-hidden="true" />}预览样例
          </button>
          <button
            type="button"
            className={`db-tb-btn ${isProd ? 'is-danger' : 'is-primary'}`}
            disabled={busy || selectedTables.length === 0}
            onClick={handleStartClick}
          >
            {busy ? <Spinner /> : toSqlFile ? <Download size={13} aria-hidden="true" /> : <Play size={13} aria-hidden="true" />}
            {toSqlFile ? '生成并导出 SQL' : '开始生成数据'}
          </button>
        </div>
      </div>

      <div className="db-p3-scroll">
        {isProd && (
          <Notice tone="error">
            <div>
              <strong>生产环境强制护栏已激活</strong>
              <p>当前目标连接「{selectedConn?.name}」标记为生产环境（prod）。提交生成任务前，系统将弹窗要求您手动输入完整连接名称以二次确认。</p>
            </div>
          </Notice>
        )}

        {/* Profile Bar */}
        <section className="db-p3-card">
          <div className="db-profile-bar">
            <Bookmark size={14} aria-hidden="true" />
            <select
              aria-label="加载数据生成方案"
              value={selectedProfileId}
              onChange={(e) => {
                const pid = e.currentTarget.value;
                setSelectedProfileId(pid);
                const found = profiles.find((p) => p.id === pid);
                if (found) applyProfileJson(found);
              }}
            >
              <option value="">— 选择已保存数据生成方案 ({profiles.length}) —</option>
              {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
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

        {/* Target Selection & Global Options */}
        <section className="db-p3-card">
          <div className="db-p3-form-grid">
            <label className="db-field">
              <span>目标连接</span>
              <select
                aria-label="数据生成目标连接"
                value={connectionId}
                onChange={(e) => {
                  setConnectionId(e.currentTarget.value);
                  setDatabase('');
                  setSchema('');
                  setSelectedTables([]);
                  setTableRules({});
                  setPreviewResult(undefined);
                }}
              >
                {relationalConns.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} ({getEngineMeta(c.engine).shortLabel} · {DB_ENV_META[c.envTag].label})
                  </option>
                ))}
              </select>
            </label>
            <label className="db-field">
              <span>目标数据库</span>
              {databases.length > 0 ? (
                <select aria-label="目标数据库" value={database} onChange={(e) => setDatabase(e.currentTarget.value)}>
                  <option value="">（默认库）</option>
                  {databases.map((d) => <option key={d} value={d}>{d}</option>)}
                </select>
              ) : (
                <input aria-label="目标数据库" value={database} placeholder={selectedConn?.databaseName || '默认库'} onChange={(e) => setDatabase(e.currentTarget.value)} />
              )}
            </label>
            {engineMeta?.hasSchemas && (
              <label className="db-field">
                <span>目标 Schema</span>
                <input aria-label="目标模式" value={schema} placeholder="如 public / dbo" onChange={(e) => setSchema(e.currentTarget.value)} />
              </label>
            )}
            <label className="db-field">
              <span>批大小 (batchSize)</span>
              <input type="number" min={1} max={100000} value={batchSize} onChange={(e) => setBatchSize(Math.max(1, Number(e.currentTarget.value) || 500))} />
            </label>
            <label className="db-field">
              <span>随机种子 (seed，可选)</span>
              <input placeholder="留空随机，填整数可复现" value={seedText} onChange={(e) => setSeedText(e.currentTarget.value)} />
            </label>
          </div>
          <div className="db-p3-sql-export-row">
            <label className="rd-check">
              <input type="checkbox" checked={continueOnError} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
              遇单行约束错误继续生成
            </label>
            <label className="rd-check">
              <input type="checkbox" checked={toSqlFile} onChange={(e) => setToSqlFile(e.currentTarget.checked)} />
              导出为 .sql 文件（不直接写库）
            </label>
            {toSqlFile && (
              <div className="db-toolbar-group">
                <button type="button" className="db-tb-btn" onClick={() => void pickOutputSqlFile()}>
                  <Download size={13} aria-hidden="true" />选择保存路径 (.sql)
                </button>
                <span className="db-muted-chip">{outputFileName || '未选择导出路径'}</span>
              </div>
            )}
          </div>
        </section>

        {/* Table Picker & FK Topological Order */}
        <section className="db-p3-card">
          <div className="db-p3-card-head">
            <div className="db-toolbar-group">
              <Table2 size={14} aria-hidden="true" />
              <strong>选择要生成的表（已选 {selectedTables.length}）</strong>
            </div>
            <button type="button" className="db-tb-btn" disabled={loadingTables} onClick={() => void loadTables()}>
              {loadingTables ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新表
            </button>
          </div>
          <div className="db-p3-table-chips">
            {availableTables.map((tbl) => {
              const checked = selectedTables.includes(tbl);
              return (
                <label key={tbl} className={`db-p3-chip${checked ? ' is-selected' : ''}`}>
                  <input type="checkbox" checked={checked} onChange={() => toggleTableSelection(tbl)} />
                  <span>{tbl}</span>
                </label>
              );
            })}
          </div>

          {topoInfo.order.length > 0 && (
            <div className="db-p3-topo-bar" aria-label="外键拓扑生成顺序">
              <GitBranch size={13} aria-hidden="true" />
              <span>外键拓扑执行顺序（父表优先）：</span>
              <div className="db-p3-topo-steps">
                {topoInfo.order.map((tbl, idx) => (
                  <button
                    key={tbl}
                    type="button"
                    className={`db-p3-topo-pill${activeTable === tbl ? ' is-active' : ''}`}
                    onClick={() => setActiveTable(tbl)}
                  >
                    <span className="db-p3-topo-idx">#{idx + 1}</span>
                    <strong>{tbl}</strong>
                    <small>{tableRules[tbl]?.rowCount ?? 100} 行</small>
                  </button>
                ))}
              </div>
            </div>
          )}
          {topoInfo.hasCycle && (
            <Notice tone="warn">
              检测到外键循环依赖（涉及表：{topoInfo.cycleTables.join('、')}），后端将自动告警并按回退顺序生成。
            </Notice>
          )}
        </section>

        {/* Per-Table & Per-Column Generator Configuration */}
        {activeTable && activeRuleState && (
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <div className="db-toolbar-group">
                <strong>表列生成规则 · <code>{activeTable}</code></strong>
                <Badge tone="neutral">{activeRuleState.columns.length} 列</Badge>
              </div>
              <label className="db-inline-num-field">
                <span>生成行数 (rowCount)</span>
                <input
                  type="number"
                  aria-label={`${activeTable} 生成行数`}
                  min={1}
                  max={10_000_000}
                  value={activeRuleState.rowCount}
                  onChange={(e) => {
                    const nextCount = Math.max(1, Number(e.currentTarget.value) || 1);
                    setTableRules((prev) => ({
                      ...prev,
                      [activeTable]: { ...prev[activeTable], rowCount: nextCount },
                    }));
                  }}
                />
              </label>
            </div>

            <div className="db-p3-table-wrap">
              <table className="db-mini-table db-datagen-table">
                <thead>
                  <tr>
                    <th>列名</th>
                    <th>生成器（20 种）</th>
                    <th>参数配置</th>
                    <th>空值率 (0-1)</th>
                    <th>唯一</th>
                  </tr>
                </thead>
                <tbody>
                  {activeRuleState.columns.map((rule) => (
                    <tr key={rule.column}>
                      <td>
                        <strong>{rule.column}</strong>
                        {activeRuleState.columnTypes[rule.column] && (
                          <div><small className="db-muted-chip">{activeRuleState.columnTypes[rule.column]}</small></div>
                        )}
                      </td>
                      <td>
                        <select
                          aria-label={`${rule.column} 生成器`}
                          value={rule.generator}
                          onChange={(e) => updateColumnRule(activeTable, rule.column, { generator: e.currentTarget.value as DbDataGenGenerator })}
                        >
                          {DB_DATAGEN_GENERATOR_META.map((meta) => (
                            <option key={meta.id} value={meta.id}>{meta.label}</option>
                          ))}
                        </select>
                      </td>
                      <td>
                        <div className="db-datagen-params">
                          {rule.generator === 'sequence' && (
                            <>
                              <input
                                type="number"
                                aria-label={`${rule.column} 起始值`}
                                placeholder="起始"
                                value={rule.min ?? 1}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { min: Number(e.currentTarget.value) || 1 })}
                              />
                              <input
                                type="number"
                                aria-label={`${rule.column} 步长`}
                                placeholder="步长"
                                value={rule.step ?? 1}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { step: Number(e.currentTarget.value) || 1 })}
                              />
                              <input
                                aria-label={`${rule.column} 前缀`}
                                placeholder="前缀(可选)"
                                value={rule.prefix ?? ''}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { prefix: e.currentTarget.value })}
                              />
                            </>
                          )}
                          {(rule.generator === 'int_range' || rule.generator === 'float_range') && (
                            <>
                              <input
                                type="number"
                                aria-label={`${rule.column} 最小值`}
                                placeholder="最小值"
                                value={rule.min ?? 1}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { min: Number(e.currentTarget.value) })}
                              />
                              <span>~</span>
                              <input
                                type="number"
                                aria-label={`${rule.column} 最大值`}
                                placeholder="最大值"
                                value={rule.max ?? 1000}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { max: Number(e.currentTarget.value) })}
                              />
                            </>
                          )}
                          {rule.generator === 'normal' && (
                            <>
                              <input
                                type="number"
                                aria-label={`${rule.column} 均值`}
                                placeholder="均值 mean"
                                value={rule.mean ?? 100}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { mean: Number(e.currentTarget.value) })}
                              />
                              <input
                                type="number"
                                min={0}
                                aria-label={`${rule.column} 标准差`}
                                placeholder="标准差 stdDev"
                                value={rule.stdDev ?? 15}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { stdDev: Math.max(0, Number(e.currentTarget.value)) })}
                              />
                            </>
                          )}
                          {rule.generator === 'date_range' && (
                            <>
                              <input
                                aria-label={`${rule.column} 开始日期`}
                                placeholder="2024-01-01"
                                value={rule.startDate ?? '2024-01-01'}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { startDate: e.currentTarget.value })}
                              />
                              <span>~</span>
                              <input
                                aria-label={`${rule.column} 结束日期`}
                                placeholder="2026-12-31"
                                value={rule.endDate ?? '2026-12-31'}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { endDate: e.currentTarget.value })}
                              />
                            </>
                          )}
                          {(rule.generator === 'regex' || rule.generator === 'expr') && (
                            <input
                              className="db-datagen-wide-input"
                              aria-label={`${rule.column} 模式`}
                              placeholder={rule.generator === 'regex' ? '如 ORD-[0-9]{6}' : '如 user_{{row}}'}
                              value={rule.pattern ?? ''}
                              onChange={(e) => updateColumnRule(activeTable, rule.column, { pattern: e.currentTarget.value })}
                            />
                          )}
                          {rule.generator === 'enum' && (
                            <>
                              <input
                                aria-label={`${rule.column} 枚举值`}
                                placeholder="值(逗号分隔)，如 pending,paid,done"
                                value={(rule.values ?? []).map((v) => (v === null ? 'NULL' : String(v))).join(', ')}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { values: parseEnumValues(e.currentTarget.value) })}
                              />
                              <input
                                aria-label={`${rule.column} 权重`}
                                placeholder="权重(可选)，如 5,3,2"
                                value={(rule.weights ?? []).join(', ')}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { weights: parseWeights(e.currentTarget.value) })}
                              />
                            </>
                          )}
                          {rule.generator === 'fk_sample' && (
                            <>
                              <input
                                aria-label={`${rule.column} 参照父表`}
                                placeholder="父表名"
                                value={rule.fkTable ?? ''}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { fkTable: e.currentTarget.value })}
                              />
                              <input
                                aria-label={`${rule.column} 参照父列`}
                                placeholder="父列名"
                                value={rule.fkColumn ?? ''}
                                onChange={(e) => updateColumnRule(activeTable, rule.column, { fkColumn: e.currentTarget.value })}
                              />
                            </>
                          )}
                          {rule.generator === 'const' && (
                            <input
                              className="db-datagen-wide-input"
                              aria-label={`${rule.column} 常量值`}
                              placeholder="固定值"
                              value={rule.constValue === null || rule.constValue === undefined ? '' : String(rule.constValue)}
                              onChange={(e) => updateColumnRule(activeTable, rule.column, { constValue: e.currentTarget.value })}
                            />
                          )}
                          {!['sequence', 'int_range', 'float_range', 'normal', 'date_range', 'regex', 'expr', 'enum', 'fk_sample', 'const'].includes(rule.generator) && (
                            <span className="db-muted-chip">
                              {DB_DATAGEN_GENERATOR_META.find((m) => m.id === rule.generator)?.hint}
                            </span>
                          )}
                        </div>
                      </td>
                      <td>
                        <input
                          type="number"
                          className="db-nullrate-input"
                          aria-label={`${rule.column} 空值率`}
                          min={0}
                          max={1}
                          step={0.05}
                          value={rule.nullRate ?? 0}
                          onChange={(e) => {
                            const n = Number(e.currentTarget.value);
                            updateColumnRule(activeTable, rule.column, { nullRate: Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 0 });
                          }}
                        />
                      </td>
                      <td>
                        <input
                          type="checkbox"
                          aria-label={`${rule.column} 唯一去重`}
                          checked={Boolean(rule.unique)}
                          onChange={(e) => updateColumnRule(activeTable, rule.column, { unique: e.currentTarget.checked })}
                        />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* Preview Sample Table */}
        {previewResult && (
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <div className="db-toolbar-group">
                <strong>生成样例预览（最多 20 行）</strong>
                <Badge tone="info">纯预览 · 未写入数据库</Badge>
              </div>
              <div className="db-toolbar-group">
                {previewResult.tables.map((t) => (
                  <button
                    key={t.table}
                    type="button"
                    className={`db-seg-btn${activePreviewTbl?.table === t.table ? ' is-active' : ''}`}
                    onClick={() => setPreviewActiveTable(t.table)}
                  >
                    #{t.topoOrder + 1} {t.table} ({t.rows.length}行)
                  </button>
                ))}
              </div>
            </div>
            {activePreviewTbl && (
              <div className="db-p3-sample-wrap">
                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>#</th>
                      {activePreviewTbl.columns.map((c) => <th key={c}>{c}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {activePreviewTbl.rows.map((row, rIdx) => (
                      <tr key={rIdx}>
                        <td>{rIdx + 1}</td>
                        {row.map((val, cIdx) => (
                          <td key={cIdx}>
                            {val === null || val === undefined
                              ? <span className="db-null-tag">NULL</span>
                              : String(val)}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {notice && <Notice tone="good">{notice}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>

      {/* Production Environment Forced Confirmation Modal */}
      {prodModalOpen && selectedConn && (
        <Modal
          title="生产环境数据生成强确认"
          description="目标连接标记为生产环境 (prod)。为防止误向生产库灌入测试数据，请手动输入完整连接名称后方可继续。"
          onDismiss={() => setProdModalOpen(false)}
          busy={busy}
        >
          <div className="rd-dialog-body">
            <Notice tone="error">
              <ShieldAlert size={15} aria-hidden="true" />
              <div>
                <strong>即将向生产连接「{selectedConn.name}」执行数据生成</strong>
                <p>涉及 {topoInfo.order.length} 张表（{topoInfo.order.join(' → ')}）{toSqlFile ? '，输出至 .sql 文件' : '，将直接写入目标库'}。</p>
              </div>
            </Notice>
            <label className="db-field">
              <span>请输入完整生产连接名称 <code>{selectedConn.name}</code> 以确认</span>
              <input
                data-focus-initial
                aria-label="输入生产连接名称确认"
                placeholder={selectedConn.name}
                value={prodConfirmInput}
                disabled={busy}
                onChange={(e) => setProdConfirmInput(e.currentTarget.value)}
              />
            </label>
            {error && <Notice tone="error">{error}</Notice>}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={busy} onClick={() => setProdModalOpen(false)}>取消</button>
            <button
              type="button"
              className="rd-button danger"
              disabled={busy || prodConfirmInput.trim() !== selectedConn.name}
              onClick={() => void submitDataGenJob(true)}
            >
              {busy ? <Spinner /> : <AlertTriangle size={14} aria-hidden="true" />}确认向生产连接生成
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
