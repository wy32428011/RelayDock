import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle, Archive, Bookmark, CheckCircle2, CloudDownload, CloudUpload,
  Download, FileCode2, FileSpreadsheet, FolderOpen, HardDrive, Play, Plus,
  RefreshCw, RotateCcw, Save, Search, Server, ShieldAlert, Trash2, Upload,
} from 'lucide-react';
import type {
  Bridge,
  DbBackupFormat,
  DbBackupInspectFileResult,
  DbBackupPruneResult,
  DbBackupRecord,
  DbConnection,
  DbDataFileFormat,
  DbImportColumnMapping,
  DbImportInspectFileResult,
  DbImportSheetMapping,
  DbImportWriteMode,
  DbJobSpec,
  DbJobSummary,
  DbProfile,
  DbSqliteRemoteSyncResult,
  Host,
} from '@relaydock/protocol';
import { dbDataFileFormats } from '@relaydock/protocol';
import { bytesLabel, endpoint, extractFaultCode, faultText, requestKey, timeLabel } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  DB_BACKUP_FORMAT_LABELS,
  DB_DATA_FORMAT_META,
  getEngineMeta,
  parseRemoteBackupPath,
  sanitizeDefaultFileName,
} from './utils';

const IMPORT_DATA_FORMATS: readonly DbDataFileFormat[] = dbDataFileFormats.filter((fmt) => fmt !== 'sql');

interface SafeDataFormatMeta {
  label: string;
  ext: string;
  supportsDelimiter?: boolean;
  supportsSheet?: boolean;
}

const FORMAT_FALLBACK_META: Partial<Record<DbDataFileFormat, SafeDataFormatMeta>> = {
  fixed_width: { label: '固定宽度文本 (TXT)', ext: '.txt' },
  markdown: { label: 'Markdown 表格 (.md)', ext: '.md' },
  yaml: { label: 'YAML (.yaml)', ext: '.yaml' },
  bson: { label: 'BSON 文档流 (.bson)', ext: '.bson' },
  resp: { label: 'Redis RESP 快照 (.resp)', ext: '.resp' },
};

function getFormatMeta(fmt: DbDataFileFormat): SafeDataFormatMeta {
  const fromUtils = (DB_DATA_FORMAT_META as Partial<Record<DbDataFileFormat, SafeDataFormatMeta>>)[fmt];
  if (fromUtils) return fromUtils;
  const fallback = FORMAT_FALLBACK_META[fmt];
  if (fallback) return fallback;
  return { label: fmt.toUpperCase(), ext: `.${fmt}` };
}

function sortConnectionsRelationalFirst(connections: DbConnection[]): DbConnection[] {
  const relational: DbConnection[] = [];
  const nosql: DbConnection[] = [];
  for (const conn of connections) {
    if (getEngineMeta(conn.engine).isRelational) {
      relational.push(conn);
    } else {
      nosql.push(conn);
    }
  }
  return [...relational, ...nosql];
}

function isNoSqlEngine(engine?: DbConnection['engine']): boolean {
  return engine === 'mongodb' || engine === 'redis' || engine === 'elasticsearch';
}

function guessImportFormatFromExt(ext: string, currentFormat: DbDataFileFormat): DbDataFileFormat | undefined {
  const clean = ext.trim().toLowerCase();
  if (!clean) return undefined;
  if (clean === 'md' || clean === 'markdown') return 'markdown';
  if (clean === 'yml' || clean === 'yaml') return 'yaml';
  if (clean === 'bson') return 'bson';
  if (clean === 'resp') return 'resp';
  if (clean === 'txt' && currentFormat === 'fixed_width') return 'fixed_width';
  if ((IMPORT_DATA_FORMATS as readonly string[]).includes(clean)) {
    return clean as DbDataFileFormat;
  }
  return undefined;
}

function sanitizeFixedWidths(widths: readonly number[]): number[] {
  const result: number[] = [];
  for (const raw of widths) {
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n >= 1) {
      result.push(Math.min(4096, n));
      if (result.length >= 256) break;
    }
  }
  return result;
}

function parseFixedWidthsInput(raw: string): number[] {
  return sanitizeFixedWidths(
    raw
      .split(/[\s,，;；]+/)
      .map((part) => Number.parseInt(part.trim(), 10))
      .filter((n) => Number.isFinite(n) && n > 0),
  );
}

function sliceFixedWidthLine(line: string, widths: readonly number[]): string[] {
  const chars = Array.from(line);
  const parts: string[] = [];
  let cursor = 0;
  for (const w of widths) {
    const safeW = Math.max(1, Math.floor(w));
    parts.push(chars.slice(cursor, cursor + safeW).join(''));
    cursor += safeW;
  }
  if (cursor < chars.length) {
    parts.push(chars.slice(cursor).join(''));
  }
  return parts;
}

function sanitizeSheetTableName(sheetName: string, fallback: string): string {
  const cleaned = sheetName.trim().replace(/\s+/g, '_');
  return cleaned || fallback;
}

function parseOptionalIntInRange(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isFinite(parsed)) return undefined;
  return Math.max(min, Math.min(max, parsed));
}

interface SheetImportRow {
  sheet: string;
  enabled: boolean;
  targetTable: string;
  createTable: boolean;
}

const WRITE_MODE_LABELS: ReadonlyArray<{ value: DbImportWriteMode; label: string; hint: string }> = [
  { value: 'append', label: '追加写入 (Append)', hint: '保留目标表原有记录，仅追加新行' },
  { value: 'update', label: '按主键更新 (Update)', hint: '根据映射的主键列更新已存在记录' },
  { value: 'upsert', label: '插入或更新 (Upsert)', hint: '存在则更新、不存在则插入' },
  { value: 'replace', label: '替换写入 (REPLACE INTO)', hint: '主键或唯一索引冲突时整行替换写入' },
  { value: 'insert_ignore', label: '忽略冲突 (INSERT IGNORE)', hint: '跳过主键或唯一索引冲突行，仅插入新记录' },
  { value: 'delete_insert', label: '先删后插 (Delete + Insert)', hint: '先按主键删除冲突行再写入' },
  { value: 'copy', label: '高速批量导入 (Copy)', hint: '大批量流式写入模式' },
];

const SQL_EXPORT_WRITE_MODES: ReadonlyArray<{ value: 'insert' | 'replace' | 'insert_ignore'; label: string }> = [
  { value: 'insert', label: 'INSERT INTO（标准插入）' },
  { value: 'replace', label: 'REPLACE INTO（替换写入）' },
  { value: 'insert_ignore', label: 'INSERT IGNORE（忽略冲突）' },
];

export interface ImportWizardModalProps {
  api: Bridge;
  connections: DbConnection[];
  defaultConnectionId?: string;
  defaultDatabase?: string;
  defaultSchema?: string;
  defaultTable?: string;
  initialProfile?: DbProfile;
  onProfilesChanged?: () => void;
  onCancel: () => void;
  onStarted: (jobId: string, job?: DbJobSummary) => void;
}

export function ImportWizardModal({
  api,
  connections,
  defaultConnectionId,
  defaultDatabase,
  defaultSchema,
  defaultTable,
  initialProfile,
  onProfilesChanged,
  onCancel,
  onStarted,
}: ImportWizardModalProps) {
  const orderedConns = useMemo(
    () => sortConnectionsRelationalFirst(connections),
    [connections],
  );
  const initialConnId = useMemo(() => {
    const candidate = initialProfile?.targetConnId ?? defaultConnectionId;
    if (candidate && orderedConns.some((c) => c.id === candidate)) return candidate;
    return orderedConns[0]?.id ?? '';
  }, [defaultConnectionId, initialProfile?.targetConnId, orderedConns]);
  const initialConn = useMemo(
    () => orderedConns.find((c) => c.id === initialConnId),
    [initialConnId, orderedConns],
  );

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [fileToken, setFileToken] = useState('');
  const [pickedName, setPickedName] = useState('');
  const [format, setFormat] = useState<DbDataFileFormat>(initialConn?.engine === 'redis' ? 'resp' : 'csv');
  const [encoding, setEncoding] = useState('UTF-8');
  const [delimiter, setDelimiter] = useState(',');
  const [sheet, setSheet] = useState('');
  const [hasHeader, setHasHeader] = useState(true);
  const [fixedWidths, setFixedWidths] = useState<number[]>([10, 20, 20]);
  const [multiSheetImport, setMultiSheetImport] = useState(false);
  const [sheetRows, setSheetRows] = useState<SheetImportRow[]>([]);
  const [inspectResult, setInspectResult] = useState<DbImportInspectFileResult>();
  const [inspectBusy, setInspectBusy] = useState(false);

  const [targetConnectionId, setTargetConnectionId] = useState(initialConnId);
  const [databaseName, setDatabaseName] = useState(defaultDatabase ?? '');
  const [schemaName, setSchemaName] = useState(defaultSchema ?? '');
  const [existingTables, setExistingTables] = useState<string[]>([]);
  const [createTable, setCreateTable] = useState(!defaultTable);
  const [targetTable, setTargetTable] = useState(
    initialConn && !isNoSqlEngine(initialConn.engine) ? (defaultTable ?? '') : '',
  );
  const [mongoCollection, setMongoCollection] = useState(
    initialConn?.engine === 'mongodb' ? (defaultTable ?? '') : '',
  );
  const [redisDb, setRedisDb] = useState<number>(() => {
    if (initialConn?.engine === 'redis') {
      if (typeof initialConn.options?.redis?.db === 'number') return initialConn.options.redis.db;
      if (defaultDatabase && /^\d+$/.test(defaultDatabase.trim())) return Number.parseInt(defaultDatabase.trim(), 10);
    }
    return 0;
  });
  const [esIndex, setEsIndex] = useState(
    initialConn?.engine === 'elasticsearch' ? (defaultTable ?? '') : '',
  );
  const [mappings, setMappings] = useState<DbImportColumnMapping[]>([]);

  const [writeMode, setWriteMode] = useState<DbImportWriteMode>('append');
  const [useBulkFastPath, setUseBulkFastPath] = useState(false);
  const [batchSize, setBatchSize] = useState(1000);
  const [continueOnError, setContinueOnError] = useState(false);
  const [errorOutputToken, setErrorOutputToken] = useState('');
  const [errorPickedName, setErrorPickedName] = useState('');
  const [truncateFirst, setTruncateFirst] = useState(false);

  const [profiles, setProfiles] = useState<DbProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState(initialProfile?.id ?? '');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');
  const [validation, setValidation] = useState<{ ok: boolean; summary: string; warnings?: string[]; destructive?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = orderedConns.find((c) => c.id === targetConnectionId);
  const isMongo = selectedConn?.engine === 'mongodb';
  const isRedis = selectedConn?.engine === 'redis';
  const isEs = selectedConn?.engine === 'elasticsearch';
  const isNoSql = isMongo || isRedis || isEs;
  const formatMeta = getFormatMeta(format);
  const hasMultipleSheets = format === 'xlsx' && Boolean(inspectResult?.sheets && inspectResult.sheets.length > 1);

  const handleConnectionChange = useCallback((nextId: string) => {
    setTargetConnectionId(nextId);
    setValidation(undefined);
    const nextConn = orderedConns.find((c) => c.id === nextId);
    if (!nextConn) return;
    if (nextConn.engine === 'redis') {
      setRedisDb(typeof nextConn.options?.redis?.db === 'number' ? nextConn.options.redis.db : 0);
      if (format !== 'resp' && format !== 'json') {
        setFormat('resp');
      }
    } else if (nextConn.engine === 'mongodb') {
      if (!mongoCollection.trim() && targetTable.trim()) {
        setMongoCollection(targetTable.trim());
      }
    } else if (nextConn.engine === 'elasticsearch') {
      if (!esIndex.trim() && targetTable.trim()) {
        setEsIndex(targetTable.trim());
      }
    }
  }, [esIndex, format, mongoCollection, orderedConns, targetTable]);

  const applyProfileJson = useCallback((prof: DbProfile) => {
    try {
      const parsed = JSON.parse(prof.specJson) as Partial<{
        format: DbDataFileFormat;
        encoding: string;
        delimiter: string;
        sheet: string;
        hasHeader: boolean;
        fixedWidths: number[];
        multiSheetImport: boolean;
        sheetMappings: DbImportSheetMapping[];
        databaseName: string;
        schemaName: string;
        createTable: boolean;
        targetTable: string;
        mongoCollection: string;
        redisDb: number;
        esIndex: string;
        writeMode: DbImportWriteMode;
        useBulkFastPath: boolean;
        batchSize: number;
        continueOnError: boolean;
        truncateFirst: boolean;
        columnMappings: DbImportColumnMapping[];
      }>;
      if (prof.targetConnId && orderedConns.some((c) => c.id === prof.targetConnId)) {
        setTargetConnectionId(prof.targetConnId);
      }
      if (parsed.format === 'sql') {
        setError('SQL 脚本方案请改用「运行 SQL 文件」功能执行，数据导入向导仅支持结构化数据文件。');
      } else if (parsed.format && IMPORT_DATA_FORMATS.includes(parsed.format)) {
        setFormat(parsed.format);
      }
      if (parsed.encoding) setEncoding(parsed.encoding);
      if (parsed.delimiter !== undefined) setDelimiter(parsed.delimiter);
      if (parsed.sheet !== undefined) setSheet(parsed.sheet);
      if (parsed.hasHeader !== undefined) setHasHeader(parsed.hasHeader);
      if (parsed.fixedWidths && parsed.fixedWidths.length > 0) {
        const clean = sanitizeFixedWidths(parsed.fixedWidths);
        if (clean.length > 0) setFixedWidths(clean);
      }
      if (parsed.multiSheetImport !== undefined) setMultiSheetImport(parsed.multiSheetImport);
      if (parsed.sheetMappings && parsed.sheetMappings.length > 0) {
        setSheetRows(parsed.sheetMappings.map((m) => ({
          sheet: m.sheet,
          enabled: true,
          targetTable: m.targetTable,
          createTable: m.createTable ?? true,
        })));
      }
      if (parsed.databaseName !== undefined) setDatabaseName(parsed.databaseName);
      if (parsed.schemaName !== undefined) setSchemaName(parsed.schemaName);
      if (parsed.createTable !== undefined) setCreateTable(parsed.createTable);
      if (parsed.targetTable !== undefined) setTargetTable(parsed.targetTable);
      if (parsed.mongoCollection !== undefined) setMongoCollection(parsed.mongoCollection);
      if (typeof parsed.redisDb === 'number') setRedisDb(Math.max(0, Math.floor(parsed.redisDb)));
      if (parsed.esIndex !== undefined) setEsIndex(parsed.esIndex);
      if (parsed.writeMode) setWriteMode(parsed.writeMode);
      if (parsed.useBulkFastPath !== undefined) setUseBulkFastPath(parsed.useBulkFastPath);
      if (parsed.batchSize) setBatchSize(parsed.batchSize);
      if (parsed.continueOnError !== undefined) setContinueOnError(parsed.continueOnError);
      if (parsed.truncateFirst !== undefined) setTruncateFirst(parsed.truncateFirst);
      if (parsed.columnMappings) setMappings(parsed.columnMappings);
      setProfileName(prof.name);
      if (parsed.format !== 'sql') {
        setNotice(`已加载导入方案「${prof.name}」，请确认导入源文件后启动任务。`);
      }
    } catch {
      setError('无法解析所选导入方案的 JSON 配置。');
    }
  }, [orderedConns]);

  useEffect(() => {
    let live = true;
    api.call('db.profile.list', { kind: 'import' })
      .then((res) => { if (live) setProfiles(res.profiles ?? []); })
      .catch(() => {});
    if (initialProfile) applyProfileJson(initialProfile);
    return () => { live = false; };
  }, [api, applyProfileJson, initialProfile]);

  useEffect(() => {
    if (!targetConnectionId || selectedConn?.engine === 'redis' || selectedConn?.engine === 'elasticsearch') {
      setExistingTables([]);
      return;
    }
    let live = true;
    api.call('db.meta.listObjects', {
      connectionId: targetConnectionId,
      ...(databaseName.trim() ? { database: databaseName.trim() } : {}),
      ...(schemaName.trim() ? { schema: schemaName.trim() } : {}),
      kind: selectedConn?.engine === 'mongodb' ? 'collection' : 'table',
      limit: 500,
    })
      .then((res) => { if (live) setExistingTables((res.items ?? []).map((i) => i.name)); })
      .catch(() => { if (live) setExistingTables([]); });
    return () => { live = false; };
  }, [api, databaseName, schemaName, selectedConn?.engine, targetConnectionId]);

  const inspectPickedFile = useCallback(async (
    token: string,
    opts?: {
      fmt?: DbDataFileFormat;
      enc?: string;
      delim?: string;
      sh?: string;
      header?: boolean;
      widths?: number[];
    },
  ) => {
    if (!token) return;
    setInspectBusy(true);
    setError('');
    try {
      const effectiveFmt = opts?.fmt;
      const effectiveWidths = effectiveFmt === 'fixed_width'
        ? sanitizeFixedWidths(opts?.widths ?? fixedWidths)
        : undefined;
      const res = await api.call('db.import.inspectFile', {
        fileToken: token,
        ...(effectiveFmt ? { format: effectiveFmt } : {}),
        ...(opts?.enc ? { encoding: opts.enc } : {}),
        ...(opts?.delim ? { delimiter: opts.delim } : {}),
        ...(opts?.sh ? { sheet: opts.sh } : {}),
        ...(effectiveWidths && effectiveWidths.length > 0 ? { fixedWidths: effectiveWidths } : {}),
        hasHeader: opts?.header ?? hasHeader,
        maxPreviewRows: 20,
      });
      if (res.format === 'sql') {
        setInspectResult(undefined);
        setMappings([]);
        setError('SQL 脚本文件请使用顶部工具栏的「运行 SQL 文件」功能执行，数据导入向导仅用于表格/结构化数据文件。');
        return;
      }
      setInspectResult(res);
      setFormat(res.format);
      setEncoding(res.detectedEncoding || 'UTF-8');
      if (res.selectedSheet) setSheet(res.selectedSheet);
      if (res.sheets && res.sheets.length > 0) {
        setSheetRows((prev) => {
          const prevMap = new Map(prev.map((row) => [row.sheet, row]));
          return res.sheets!.map((s, idx) => prevMap.get(s) ?? {
            sheet: s,
            enabled: true,
            targetTable: sanitizeSheetTableName(s, `sheet_${idx + 1}`),
            createTable: true,
          });
        });
      }
      setMappings(
        (res.columns ?? []).map((col) => ({
          sourceIndex: col.index,
          sourceName: col.name,
          targetColumn: col.name,
          targetType: col.suggestedSqlType ?? 'VARCHAR(255)',
          primaryKey: col.index === 0 && col.name.toLowerCase() === 'id',
          skip: false,
        })),
      );
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setInspectBusy(false);
    }
  }, [api, fixedWidths, hasHeader]);

  async function pickImportFile() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbDataImport' });
      if (!picked) return;
      const ext = picked.name.split('.').pop()?.toLowerCase() ?? '';
      if (ext === 'sql') {
        setFileToken('');
        setPickedName('');
        setInspectResult(undefined);
        setMappings([]);
        setError('检测到 .sql 脚本文件，请关闭本向导并改用「运行 SQL 文件」执行 SQL 脚本。');
        return;
      }
      setFileToken(picked.token);
      setPickedName(picked.name);
      const stem = picked.name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_]+/g, '_');
      if (stem) {
        if (!targetTable.trim() && !isNoSql) setTargetTable(stem);
        if (!mongoCollection.trim() && isMongo) setMongoCollection(stem);
        if (!esIndex.trim() && isEs) setEsIndex(stem.toLowerCase());
      }
      const guessedFormat = guessImportFormatFromExt(ext, format);
      await inspectPickedFile(picked.token, {
        fmt: guessedFormat,
        delim: guessedFormat === 'tsv' ? '\t' : undefined,
        header: hasHeader,
        widths: guessedFormat === 'fixed_width' ? fixedWidths : undefined,
      });
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function pickErrorOutputFile() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbDataExport',
        defaultName: 'import-errors.csv',
      });
      if (!picked) return;
      setErrorOutputToken(picked.token);
      setErrorPickedName(picked.name);
      setValidation(undefined);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function buildImportSpec(): DbJobSpec {
    const activeMappings = mappings.filter((m) => !m.skip && m.targetColumn.trim());
    const cleanFixedWidths = format === 'fixed_width' ? sanitizeFixedWidths(fixedWidths) : [];
    const activeSheetMappings: DbImportSheetMapping[] = (hasMultipleSheets && multiSheetImport && !isNoSql)
      ? sheetRows
        .filter((row) => row.enabled && row.targetTable.trim())
        .map((row) => ({
          sheet: row.sheet,
          targetTable: row.targetTable.trim(),
          createTable: row.createTable,
          ...(row.sheet === sheet && activeMappings.length > 0 ? { columnMappings: activeMappings } : {}),
        }))
      : [];
    const effectiveErrorToken = continueOnError && errorOutputToken ? errorOutputToken : '';

    return {
      kind: 'import',
      requestKey: requestKey(),
      ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
      targetConnectionId,
      ...(!isRedis && !isEs && databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
      ...(!isNoSql && schemaName.trim() ? { schemaName: schemaName.trim() } : {}),
      sourceToken: fileToken,
      ...(effectiveErrorToken ? { errorOutputToken: effectiveErrorToken } : {}),
      executionLocation: 'local',
      continueOnError,
      importOptions: {
        format,
        ...(encoding.trim() ? { encoding: encoding.trim() } : {}),
        ...(formatMeta.supportsDelimiter && delimiter ? { delimiter } : {}),
        ...(sheet.trim() && !(hasMultipleSheets && multiSheetImport) ? { sheet: sheet.trim() } : {}),
        hasHeader,
        ...(cleanFixedWidths.length > 0 ? { fixedWidths: cleanFixedWidths } : {}),
        ...(activeSheetMappings.length > 0 ? { sheetMappings: activeSheetMappings } : {}),
        ...(!isNoSql ? {
          ...(activeSheetMappings.length === 0 ? { createTable } : {}),
          ...(activeSheetMappings.length === 0 && targetTable.trim() ? { targetTable: targetTable.trim() } : {}),
          ...(schemaName.trim() ? { targetSchema: schemaName.trim() } : {}),
        } : {}),
        ...(isMongo && mongoCollection.trim() ? { mongoCollection: mongoCollection.trim() } : {}),
        ...(isRedis ? { redisDb: Math.max(0, Math.floor(Number.isFinite(redisDb) ? redisDb : 0)) } : {}),
        ...(isEs && esIndex.trim() ? { esIndex: esIndex.trim() } : {}),
        ...(activeMappings.length > 0 && activeSheetMappings.length === 0 ? { columnMappings: activeMappings } : {}),
        writeMode,
        useBulkFastPath,
        batchSize: Math.max(1, Math.min(100000, batchSize || 1000)),
        continueOnError,
        ...(effectiveErrorToken ? { errorOutputToken: effectiveErrorToken } : {}),
        truncateFirst,
      },
      confirmed: true,
    };
  }

  async function saveProfile() {
    if (!profileName.trim()) {
      setError('请输入方案名称后再保存。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const activeSheetMappings: DbImportSheetMapping[] = sheetRows
        .filter((row) => row.enabled && row.targetTable.trim())
        .map((row) => ({
          sheet: row.sheet,
          targetTable: row.targetTable.trim(),
          createTable: row.createTable,
        }));
      const specJson = JSON.stringify({
        format,
        encoding,
        delimiter,
        sheet,
        hasHeader,
        ...(format === 'fixed_width' ? { fixedWidths: sanitizeFixedWidths(fixedWidths) } : {}),
        multiSheetImport,
        ...(activeSheetMappings.length > 0 ? { sheetMappings: activeSheetMappings } : {}),
        databaseName,
        schemaName,
        createTable,
        targetTable,
        ...(isMongo ? { mongoCollection } : {}),
        ...(isRedis ? { redisDb } : {}),
        ...(isEs ? { esIndex } : {}),
        writeMode,
        useBulkFastPath,
        batchSize,
        continueOnError,
        truncateFirst,
        columnMappings: mappings,
      });
      const targetDesc = isMongo
        ? (mongoCollection || '目标集合')
        : isRedis
          ? `DB ${redisDb}`
          : isEs
            ? (esIndex || '目标索引')
            : (targetTable || '目标表');
      const res = await api.call('db.profile.save', {
        profile: {
          ...(selectedProfileId ? { id: selectedProfileId } : {}),
          kind: 'import',
          name: profileName.trim(),
          description: `${format.toUpperCase()} → ${targetDesc} (${writeMode})`,
          ...(targetConnectionId ? { targetConnId: targetConnectionId } : {}),
          specJson,
        },
      });
      setSelectedProfileId(res.profile.id);
      setNotice(`已保存导入方案「${res.profile.name}」。`);
      const list = await api.call('db.profile.list', { kind: 'import' });
      setProfiles(list.profiles ?? []);
      onProfilesChanged?.();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  function validateInputs(): string | undefined {
    if (!fileToken) return '请先选择要导入的本地数据文件。';
    if (!targetConnectionId) return '请选择目标数据库连接。';
    if (format === 'fixed_width' && sanitizeFixedWidths(fixedWidths).length === 0) {
      return '固定宽度格式至少需要配置 1 个正整数列宽。';
    }
    if (isMongo) {
      if (!mongoCollection.trim()) return '请填写目标 MongoDB 集合名称。';
      return undefined;
    }
    if (isRedis) {
      if (!Number.isFinite(redisDb) || redisDb < 0) return '目标 Redis DB 必须为非负整数。';
      return undefined;
    }
    if (isEs) {
      if (!esIndex.trim()) return '请填写目标 Elasticsearch 索引名称。';
      return undefined;
    }
    if (hasMultipleSheets && multiSheetImport) {
      const enabledCount = sheetRows.filter((row) => row.enabled && row.targetTable.trim()).length;
      if (enabledCount === 0) return '多工作表批量导入请至少勾选 1 个工作表并填写目标表名。';
      return undefined;
    }
    if (!targetTable.trim()) return '请选择或填写目标表名称。';
    return undefined;
  }

  async function runValidate() {
    const issue = validateInputs();
    if (issue) { setError(issue); return; }
    setBusy(true);
    setError('');
    try {
      const res = await api.call('db.job.validate', buildImportSpec());
      setValidation(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runStart(e: FormEvent) {
    e.preventDefault();
    const issue = validateInputs();
    if (issue) { setError(issue); return; }
    setBusy(true);
    setError('');
    try {
      const res = await api.call('db.job.start', buildImportSpec());
      onStarted(res.jobId, res.job);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  const renderMultiSheetGrid = () => (
    <div
      className="db-sheet-map-grid"
      style={{ display: 'grid', gap: 8, padding: 10, border: '1px solid var(--line)', borderRadius: 6 }}
    >
      <div className="db-designer-bar">
        <strong>
          <FileSpreadsheet size={13} aria-hidden="true" /> Excel 多工作表映射（已选 {sheetRows.filter((r) => r.enabled).length} / {sheetRows.length} 个工作表）
        </strong>
      </div>
      <div style={{ display: 'grid', gap: 6 }}>
        {sheetRows.map((row, idx) => (
          <div
            key={row.sheet}
            style={{ display: 'grid', gridTemplateColumns: 'auto minmax(90px, auto) 1fr auto', gap: 8, alignItems: 'center' }}
          >
            <input
              type="checkbox"
              aria-label={`启用工作表 ${row.sheet}`}
              checked={row.enabled}
              disabled={busy}
              onChange={(e) => {
                const checked = e.currentTarget.checked;
                setSheetRows((prev) => prev.map((item, i) => (i === idx ? { ...item, enabled: checked } : item)));
              }}
            />
            <code>{row.sheet}</code>
            <input
              aria-label={`工作表 ${row.sheet} 目标表名`}
              value={row.targetTable}
              placeholder="输入目标表名"
              disabled={busy || !row.enabled}
              onChange={(e) => {
                const val = e.currentTarget.value;
                setSheetRows((prev) => prev.map((item, i) => (i === idx ? { ...item, targetTable: val } : item)));
              }}
            />
            <label className="rd-check">
              <input
                type="checkbox"
                aria-label={`工作表 ${row.sheet} 自动建表`}
                checked={row.createTable}
                disabled={busy || !row.enabled}
                onChange={(e) => {
                  const checked = e.currentTarget.checked;
                  setSheetRows((prev) => prev.map((item, i) => (i === idx ? { ...item, createTable: checked } : item)));
                }}
              />
              自动建表
            </label>
          </div>
        ))}
      </div>
    </div>
  );

  const cumulativeOffsets = useMemo(() => {
    const offsets: number[] = [];
    let acc = 0;
    for (const w of fixedWidths) {
      acc += Math.max(1, Math.floor(w));
      offsets.push(acc);
    }
    return offsets;
  }, [fixedWidths]);

  return (
    <Modal
      title="数据导入向导"
      description="支持 CSV / TSV / TXT / 定宽文本 / Excel (.xlsx) / JSON / NDJSON / XML / HTML / Markdown / YAML / BSON / RESP 解析预览、多工作表与关系型/NoSQL 目标导入（SQL 脚本请使用「运行 SQL 文件」）。"
      onDismiss={onCancel}
      busy={busy}
      className="db-wizard-modal"
    >
      <div className="rd-dialog-body">
        <div className="db-wizard-steps" role="tablist" aria-label="导入向导步骤">
          {([
            [1, '1. 文件与解析预览'],
            [2, '2. 目标对象与列映射'],
            [3, '3. 写入模式与执行'],
          ] as const).map(([idx, label]) => (
            <button
              key={idx}
              type="button"
              role="tab"
              aria-selected={step === idx}
              className={`db-modal-tab${step === idx ? ' is-active' : ''}`}
              onClick={() => setStep(idx)}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Profile quick loader */}
        {profiles.length > 0 && (
          <div className="db-profile-bar">
            <Bookmark size={14} aria-hidden="true" />
            <select
              aria-label="加载已有导入方案"
              value={selectedProfileId}
              onChange={(e) => {
                const pid = e.currentTarget.value;
                setSelectedProfileId(pid);
                const found = profiles.find((p) => p.id === pid);
                if (found) applyProfileJson(found);
              }}
            >
              <option value="">加载已保存导入方案…</option>
              {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        )}

        <form id="db-import-wizard-form" className="rd-form" onSubmit={(e) => void runStart(e)}>
          {step === 1 && (
            <div className="db-subform">
              <div className="key-picker">
                <button type="button" className="rd-button primary" disabled={busy || inspectBusy} onClick={() => void pickImportFile()}>
                  {inspectBusy ? <Spinner /> : <Upload size={15} aria-hidden="true" />}
                  选择导入文件
                </button>
                <span>{pickedName || '支持 CSV / TSV / TXT / 定宽 / XLSX / JSON / NDJSON / XML / HTML / Markdown / YAML / BSON / RESP（.sql 脚本请用「运行 SQL 文件」）'}</span>
              </div>

              <div className="rd-fields">
                <label>
                  文件格式
                  <select
                    aria-label="导入文件格式"
                    value={format}
                    disabled={busy || inspectBusy}
                    onChange={(e) => {
                      const nextFmt = e.currentTarget.value as DbDataFileFormat;
                      const nextDelim = nextFmt === 'tsv' ? '\t' : ',';
                      setFormat(nextFmt);
                      setDelimiter(nextDelim);
                      if (fileToken) {
                        void inspectPickedFile(fileToken, {
                          fmt: nextFmt,
                          enc: encoding,
                          delim: getFormatMeta(nextFmt).supportsDelimiter ? nextDelim : undefined,
                          header: hasHeader,
                          widths: nextFmt === 'fixed_width' ? fixedWidths : undefined,
                        });
                      }
                    }}
                  >
                    {IMPORT_DATA_FORMATS.map((fmt) => (
                      <option key={fmt} value={fmt}>{getFormatMeta(fmt).label}</option>
                    ))}
                  </select>
                </label>
                <label>
                  文件编码
                  <input
                    aria-label="导入文件编码"
                    value={encoding}
                    disabled={busy || inspectBusy}
                    onChange={(e) => setEncoding(e.currentTarget.value)}
                  />
                </label>
                {formatMeta.supportsDelimiter && (
                  <label>
                    字段分隔符
                    <select
                      aria-label="字段分隔符"
                      value={delimiter}
                      disabled={busy || inspectBusy}
                      onChange={(e) => {
                        const d = e.currentTarget.value;
                        setDelimiter(d);
                        if (fileToken) void inspectPickedFile(fileToken, { fmt: format, enc: encoding, delim: d, header: hasHeader });
                      }}
                    >
                      <option value=",">逗号 (,)</option>
                      <option value={'\t'}>制表符 (Tab)</option>
                      <option value=";">分号 (;)</option>
                      <option value="|">竖线 (|)</option>
                    </select>
                  </label>
                )}
                {inspectResult?.sheets && inspectResult.sheets.length > 0 && (
                  <label>
                    Excel 工作表 (Sheet)
                    <select
                      aria-label="选择 Excel Sheet"
                      value={sheet}
                      disabled={busy || inspectBusy}
                      onChange={(e) => {
                        const nextSheet = e.currentTarget.value;
                        setSheet(nextSheet);
                        if (fileToken) void inspectPickedFile(fileToken, { fmt: format, enc: encoding, sh: nextSheet, header: hasHeader });
                      }}
                    >
                      {inspectResult.sheets.map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </label>
                )}
              </div>

              <div className="db-inline-checks">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={hasHeader}
                    disabled={busy || inspectBusy}
                    onChange={(e) => {
                      const next = e.currentTarget.checked;
                      setHasHeader(next);
                      if (fileToken) {
                        void inspectPickedFile(fileToken, {
                          fmt: format,
                          enc: encoding,
                          delim: formatMeta.supportsDelimiter ? delimiter : undefined,
                          sh: sheet,
                          header: next,
                          widths: format === 'fixed_width' ? fixedWidths : undefined,
                        });
                      }
                    }}
                  />
                  首行作为字段列名
                </label>
                {hasMultipleSheets && (
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      aria-label="多工作表批量导入"
                      checked={multiSheetImport}
                      disabled={busy || inspectBusy}
                      onChange={(e) => setMultiSheetImport(e.currentTarget.checked)}
                    />
                    多工作表批量导入
                  </label>
                )}
                {fileToken && (
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={inspectBusy}
                    onClick={() => void inspectPickedFile(fileToken, {
                      fmt: format,
                      enc: encoding,
                      delim: formatMeta.supportsDelimiter ? delimiter : undefined,
                      sh: sheet,
                      header: hasHeader,
                      widths: format === 'fixed_width' ? fixedWidths : undefined,
                    })}
                  >
                    <RefreshCw size={12} aria-hidden="true" />重新探测预览
                  </button>
                )}
              </div>

              {format === 'fixed_width' && (
                <div
                  className="db-fw-ruler"
                  style={{ display: 'grid', gap: 8, padding: 10, border: '1px solid var(--line)', borderRadius: 6 }}
                >
                  <div className="db-designer-bar">
                    <strong>固定宽度列标尺（共 {fixedWidths.length} 列 · 总宽 {cumulativeOffsets[cumulativeOffsets.length - 1] ?? 0} 字符）</strong>
                    <div className="db-toolbar-group">
                      <button
                        type="button"
                        className="db-tb-btn"
                        disabled={busy || inspectBusy || fixedWidths.length >= 256}
                        onClick={() => setFixedWidths((prev) => [...prev, 12])}
                      >
                        <Plus size={12} aria-hidden="true" />添加列宽
                      </button>
                      <button
                        type="button"
                        className="db-tb-btn is-primary"
                        disabled={!fileToken || busy || inspectBusy || sanitizeFixedWidths(fixedWidths).length === 0}
                        onClick={() => void inspectPickedFile(fileToken, {
                          fmt: 'fixed_width',
                          enc: encoding,
                          header: hasHeader,
                          widths: sanitizeFixedWidths(fixedWidths),
                        })}
                      >
                        <RefreshCw size={12} aria-hidden="true" />按当前列宽重新解析
                      </button>
                    </div>
                  </div>

                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                    {fixedWidths.map((w, idx) => (
                      <div
                        key={idx}
                        style={{
                          display: 'inline-flex',
                          alignItems: 'center',
                          gap: 4,
                          padding: '3px 6px',
                          border: '1px solid var(--line)',
                          borderRadius: 5,
                          background: 'var(--surface)',
                        }}
                      >
                        <span style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>列 {idx + 1}</span>
                        <input
                          type="number"
                          min={1}
                          max={4096}
                          aria-label={`第 ${idx + 1} 列宽度`}
                          value={w}
                          disabled={busy || inspectBusy}
                          style={{ width: 58, padding: '2px 4px' }}
                          onChange={(e) => {
                            const nextVal = Math.max(1, Math.min(4096, Number.parseInt(e.currentTarget.value, 10) || 1));
                            setFixedWidths((prev) => prev.map((item, i) => (i === idx ? nextVal : item)));
                          }}
                        />
                        <button
                          type="button"
                          className="db-tb-btn is-danger"
                          aria-label={`删除第 ${idx + 1} 列宽`}
                          disabled={busy || inspectBusy || fixedWidths.length <= 1}
                          onClick={() => setFixedWidths((prev) => prev.filter((_, i) => i !== idx))}
                        >
                          <Trash2 size={11} aria-hidden="true" />
                        </button>
                      </div>
                    ))}
                  </div>

                  {/* Interactive visual column ruler bar */}
                  <div
                    aria-label="固定宽度标尺分割条"
                    style={{
                      display: 'flex',
                      overflowX: 'auto',
                      fontFamily: 'monospace',
                      fontSize: '0.75rem',
                      border: '1px solid var(--line)',
                      borderRadius: 4,
                      background: 'var(--chrome)',
                    }}
                  >
                    {fixedWidths.map((w, idx) => (
                      <div
                        key={idx}
                        style={{
                          flex: `0 0 ${Math.max(4, Math.min(40, w))}ch`,
                          padding: '3px 4px',
                          borderRight: '2px dashed var(--accent)',
                          display: 'flex',
                          justifyContent: 'space-between',
                          gap: 4,
                          whiteSpace: 'nowrap',
                        }}
                      >
                        <span>列{idx + 1}({w})</span>
                        <small style={{ color: 'var(--muted)' }}>{cumulativeOffsets[idx]}</small>
                      </div>
                    ))}
                  </div>

                  {inspectResult?.sampleLines && inspectResult.sampleLines.length > 0 ? (
                    <div
                      aria-label="固定宽度原始样本行预览"
                      style={{
                        maxHeight: 160,
                        overflow: 'auto',
                        fontFamily: 'monospace',
                        fontSize: '0.76rem',
                        lineHeight: 1.5,
                        padding: 8,
                        border: '1px solid var(--line)',
                        borderRadius: 4,
                        background: 'var(--surface)',
                        whiteSpace: 'pre',
                      }}
                    >
                      {inspectResult.sampleLines.slice(0, 12).map((line, li) => {
                        const slices = sliceFixedWidthLine(line, fixedWidths);
                        return (
                          <div key={li} style={{ display: 'flex', minWidth: 'max-content' }}>
                            <span style={{ color: 'var(--muted)', width: '3ch', marginRight: 6, userSelect: 'none' }}>{li + 1}</span>
                            {slices.map((seg, si) => (
                              <span
                                key={si}
                                style={{
                                  borderRight: si < fixedWidths.length ? '1px dashed var(--accent)' : undefined,
                                  background: si % 2 === 1 ? 'color-mix(in srgb, var(--accent) 7%, transparent)' : undefined,
                                  paddingRight: 2,
                                }}
                              >
                                {seg}
                              </span>
                            ))}
                          </div>
                        );
                      })}
                    </div>
                  ) : (
                    <p className="db-muted-pad">选择固定宽度文本文件并探测后，将在此展示原始等宽样本行与列切割预览。</p>
                  )}
                </div>
              )}

              {hasMultipleSheets && multiSheetImport && renderMultiSheetGrid()}

              {inspectResult && (
                <div className="db-inspect-preview">
                  <div className="db-designer-bar">
                    <strong>
                      <FileSpreadsheet size={13} aria-hidden="true" /> 已推断 {inspectResult.columns.length} 列 · 预览前 {inspectResult.sampleRows.length} 行（采样共 {inspectResult.totalSampled} 行 · 编码 {inspectResult.detectedEncoding}）
                    </strong>
                  </div>
                  <div className="db-fk-table-wrap">
                    <table className="db-mini-table">
                      <thead>
                        <tr>
                          {inspectResult.columns.map((c) => (
                            <th key={c.index}>
                              {c.name} <small className="db-col-type">{c.suggestedSqlType || c.inferredType}</small>
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {inspectResult.sampleRows.slice(0, 20).map((row, ri) => (
                          <tr key={ri}>
                            {row.map((cell, ci) => (
                              <td key={ci}>{cell === null || cell === undefined ? <span className="db-null-tag">NULL</span> : String(cell)}</td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}

          {step === 2 && (
            <div className="db-subform">
              <div className="rd-fields">
                <label>
                  目标数据库连接
                  <select
                    aria-label="导入目标连接"
                    value={targetConnectionId}
                    disabled={busy || orderedConns.length === 0}
                    onChange={(e) => handleConnectionChange(e.currentTarget.value)}
                  >
                    {orderedConns.length === 0 && (
                      <option value="">暂无可用数据库连接</option>
                    )}
                    {orderedConns.map((c) => (
                      <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                    ))}
                  </select>
                </label>

                {!isRedis && !isEs && (
                  <label>
                    目标数据库（可选）
                    <input value={databaseName} placeholder={selectedConn?.databaseName || '使用默认库'} disabled={busy} onChange={(e) => setDatabaseName(e.currentTarget.value)} />
                  </label>
                )}

                {!isNoSql && (
                  <>
                    <label>
                      目标 Schema（可选）
                      <input value={schemaName} placeholder="如 public / dbo" disabled={busy} onChange={(e) => setSchemaName(e.currentTarget.value)} />
                    </label>
                    {!(hasMultipleSheets && multiSheetImport) && (
                      <label className="rd-check db-align-end">
                        <input type="checkbox" checked={createTable} disabled={busy} onChange={(e) => setCreateTable(e.currentTarget.checked)} />
                        不存在时自动建表 (Create Table)
                      </label>
                    )}
                  </>
                )}

                {isMongo && (
                  <label>
                    目标 MongoDB 集合
                    <input
                      aria-label="目标 MongoDB 集合"
                      value={mongoCollection}
                      placeholder="如 orders / events"
                      disabled={busy}
                      onChange={(e) => setMongoCollection(e.currentTarget.value)}
                    />
                  </label>
                )}

                {isRedis && (
                  <label>
                    目标 Redis DB
                    <input
                      type="number"
                      min={0}
                      max={15}
                      aria-label="目标 Redis DB"
                      value={redisDb}
                      disabled={busy}
                      onChange={(e) => setRedisDb(Math.max(0, Number.parseInt(e.currentTarget.value, 10) || 0))}
                    />
                  </label>
                )}

                {isEs && (
                  <label>
                    目标 Elasticsearch 索引
                    <input
                      aria-label="目标 Elasticsearch 索引"
                      value={esIndex}
                      placeholder="如 logs-2026"
                      disabled={busy}
                      onChange={(e) => setEsIndex(e.currentTarget.value)}
                    />
                  </label>
                )}
              </div>

              {isMongo && existingTables.length > 0 && (
                <div className="db-export-tables">
                  <span className="db-field-label">快捷选择已有集合</span>
                  <div className="db-qb-col-chips">
                    {existingTables.map((col) => (
                      <button
                        key={col}
                        type="button"
                        className={`db-tb-btn${mongoCollection === col ? ' is-active' : ''}`}
                        onClick={() => setMongoCollection(col)}
                      >
                        {col}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {isRedis && (
                <Notice tone="info">Redis 导入默认推荐使用 RESP 命令流 (.resp) 或 JSON (.json) 格式写入目标 DB {redisDb}。</Notice>
              )}

              {isEs && (
                <Notice tone="info">Elasticsearch 导入支持 JSON / NDJSON / CSV 文档批量索引至目标索引。</Notice>
              )}

              {!isNoSql && (hasMultipleSheets && multiSheetImport ? (
                renderMultiSheetGrid()
              ) : (
                <label>
                  目标表名称
                  {!createTable && existingTables.length > 0 ? (
                    <select aria-label="选择已有目标表" value={targetTable} disabled={busy} onChange={(e) => setTargetTable(e.currentTarget.value)}>
                      <option value="">选择目标表…</option>
                      {existingTables.map((t) => <option key={t} value={t}>{t}</option>)}
                    </select>
                  ) : (
                    <input aria-label="目标表名称" value={targetTable} placeholder="输入目标表名" disabled={busy} onChange={(e) => setTargetTable(e.currentTarget.value)} />
                  )}
                </label>
              ))}

              {!isNoSql && (mappings.length > 0 ? (
                <div className="db-fk-table-wrap">
                  <table className="db-mini-table db-designer-table">
                    <thead>
                      <tr><th>源列名</th><th>目标列名</th><th>目标类型</th><th>主键</th><th>跳过</th></tr>
                    </thead>
                    <tbody>
                      {mappings.map((m, idx) => (
                        <tr key={`${m.sourceName}-${idx}`}>
                          <td><code>{m.sourceName}</code></td>
                          <td>
                            <input
                              aria-label={`映射目标列 ${m.sourceName}`}
                              value={m.targetColumn}
                              disabled={busy || m.skip}
                              onChange={(e) => {
                                const v = e.currentTarget.value;
                                setMappings((p) => p.map((x, i) => (i === idx ? { ...x, targetColumn: v } : x)));
                              }}
                            />
                          </td>
                          <td>
                            <input
                              value={m.targetType ?? ''}
                              disabled={busy || m.skip}
                              onChange={(e) => {
                                const v = e.currentTarget.value;
                                setMappings((p) => p.map((x, i) => (i === idx ? { ...x, targetType: v } : x)));
                              }}
                            />
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={Boolean(m.primaryKey)}
                              disabled={busy || m.skip}
                              onChange={(e) => {
                                const v = e.currentTarget.checked;
                                setMappings((p) => p.map((x, i) => (i === idx ? { ...x, primaryKey: v } : x)));
                              }}
                            />
                          </td>
                          <td>
                            <input
                              type="checkbox"
                              checked={Boolean(m.skip)}
                              disabled={busy}
                              onChange={(e) => {
                                const v = e.currentTarget.checked;
                                setMappings((p) => p.map((x, i) => (i === idx ? { ...x, skip: v } : x)));
                              }}
                            />
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              ) : (
                <Notice tone="info">在第一步选择并解析文件后，将自动列出源字段与目标列映射表。</Notice>
              ))}
            </div>
          )}

          {step === 3 && (
            <div className="db-subform">
              <div className="rd-fields">
                <label>
                  写入模式
                  <select aria-label="导入写入模式" value={writeMode} disabled={busy} onChange={(e) => setWriteMode(e.currentTarget.value as DbImportWriteMode)}>
                    {WRITE_MODE_LABELS.map((item) => (
                      <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                  </select>
                </label>
                <label>
                  批处理大小 (Batch Size)
                  <input type="number" min={1} max={100000} value={batchSize} disabled={busy} onChange={(e) => setBatchSize(Number(e.currentTarget.value) || 1000)} />
                </label>
              </div>
              <p className="db-muted-pad">{WRITE_MODE_LABELS.find((m) => m.value === writeMode)?.hint}</p>

              <div className="db-inline-checks">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    aria-label="启用高速批量写入通道"
                    checked={useBulkFastPath}
                    disabled={busy}
                    onChange={(e) => setUseBulkFastPath(e.currentTarget.checked)}
                  />
                  启用高速批量写入通道（CopyFrom / CopyIn / 多行批插）
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={continueOnError}
                    disabled={busy}
                    onChange={(e) => {
                      const next = e.currentTarget.checked;
                      setContinueOnError(next);
                      if (!next) {
                        setErrorOutputToken('');
                        setErrorPickedName('');
                      }
                    }}
                  />
                  遇单行错误继续导入后续记录
                </label>
                <label className="rd-check">
                  <input type="checkbox" checked={truncateFirst} disabled={busy} onChange={(e) => setTruncateFirst(e.currentTarget.checked)} />
                  导入前清空目标表 (TRUNCATE)
                </label>
              </div>

              {continueOnError && (
                <div className="key-picker">
                  <button type="button" className="rd-button" disabled={busy} onClick={() => void pickErrorOutputFile()}>
                    <Download size={14} aria-hidden="true" />选择错误行导出文件…
                  </button>
                  <span>{errorPickedName || '可选：将失败行号、错误原因与原始列值独立导出为 CSV'}</span>
                  {errorOutputToken && (
                    <button
                      type="button"
                      className="db-tb-btn"
                      disabled={busy}
                      onClick={() => { setErrorOutputToken(''); setErrorPickedName(''); }}
                    >
                      清除
                    </button>
                  )}
                </div>
              )}

              <div className="db-profile-save-row">
                <input
                  aria-label="导入方案名称"
                  placeholder="输入方案名称以复用此映射配置…"
                  value={profileName}
                  disabled={busy}
                  onChange={(e) => setProfileName(e.currentTarget.value)}
                />
                <button type="button" className="rd-button" disabled={busy || !profileName.trim()} onClick={() => void saveProfile()}>
                  <Save size={14} aria-hidden="true" />保存为方案
                </button>
              </div>

              {selectedConn?.envTag === 'prod' && (
                <Notice tone="warn">当前目标为生产环境连接，建议先点击「预检」确认写入模式与映射配置。</Notice>
              )}
            </div>
          )}
        </form>

        {notice && <Notice tone="good">{notice}</Notice>}
        {validation && (
          <Notice tone={validation.ok ? (validation.destructive ? 'warn' : 'good') : 'error'}>
            <div>
              <strong>{validation.summary}</strong>
              {validation.warnings?.length ? <p>{validation.warnings.join('；')}</p> : null}
            </div>
          </Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>

      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>取消</button>
        {step > 1 && (
          <button type="button" className="rd-button" disabled={busy} onClick={() => setStep((s) => (s === 3 ? 2 : 1))}>上一步</button>
        )}
        {step < 3 ? (
          <button type="button" className="rd-button primary" disabled={busy} onClick={() => setStep((s) => (s === 1 ? 2 : 3))}>下一步</button>
        ) : (
          <>
            <button type="button" className="rd-button" disabled={busy} onClick={() => void runValidate()}>
              <FileCode2 size={14} aria-hidden="true" />预检
            </button>
            <button type="submit" form="db-import-wizard-form" className="rd-button primary" disabled={busy}>
              {busy ? <Spinner /> : <Play size={14} aria-hidden="true" />}开始导入
            </button>
          </>
        )}
      </footer>
    </Modal>
  );
}

export interface ExportWizardModalProps {
  api: Bridge;
  connections: DbConnection[];
  defaultConnectionId?: string;
  defaultDatabase?: string;
  defaultSchema?: string;
  defaultTable?: string;
  initialProfile?: DbProfile;
  onProfilesChanged?: () => void;
  onCancel: () => void;
  onStarted: (jobId: string, job?: DbJobSummary) => void;
}

export function ExportWizardModal({
  api,
  connections,
  defaultConnectionId,
  defaultDatabase,
  defaultSchema,
  defaultTable,
  initialProfile,
  onProfilesChanged,
  onCancel,
  onStarted,
}: ExportWizardModalProps) {
  const orderedConns = useMemo(
    () => sortConnectionsRelationalFirst(connections),
    [connections],
  );
  const initialExportConnId = useMemo(() => {
    const candidate = initialProfile?.sourceConnId ?? defaultConnectionId;
    if (candidate && orderedConns.some((c) => c.id === candidate)) return candidate;
    return orderedConns[0]?.id ?? '';
  }, [defaultConnectionId, initialProfile?.sourceConnId, orderedConns]);
  const initialExportConn = useMemo(
    () => orderedConns.find((c) => c.id === initialExportConnId),
    [initialExportConnId, orderedConns],
  );

  const [sourceConnectionId, setSourceConnectionId] = useState(initialExportConnId);
  const [databaseName, setDatabaseName] = useState(defaultDatabase ?? '');
  const [schemaName, setSchemaName] = useState(defaultSchema ?? '');
  const [availableTables, setAvailableTables] = useState<string[]>([]);
  const [selectedTables, setSelectedTables] = useState<string[]>(
    defaultTable && !(initialExportConn && isNoSqlEngine(initialExportConn.engine)) ? [defaultTable] : [],
  );
  const [mongoCollection, setMongoCollection] = useState(
    initialExportConn?.engine === 'mongodb' ? (defaultTable ?? '') : '',
  );
  const [redisDb, setRedisDb] = useState<number>(() => {
    if (initialExportConn?.engine === 'redis') {
      if (typeof initialExportConn.options?.redis?.db === 'number') return initialExportConn.options.redis.db;
      if (defaultDatabase && /^\d+$/.test(defaultDatabase.trim())) return Number.parseInt(defaultDatabase.trim(), 10);
    }
    return 0;
  });
  const [redisPattern, setRedisPattern] = useState('*');
  const [esIndex, setEsIndex] = useState(
    initialExportConn?.engine === 'elasticsearch' ? (defaultTable ?? '') : '',
  );
  const [whereClause, setWhereClause] = useState('');
  const [format, setFormat] = useState<DbDataFileFormat>(
    initialExportConn?.engine === 'redis' ? 'resp' : 'csv',
  );
  const [encoding, setEncoding] = useState('UTF-8');
  const [delimiter, setDelimiter] = useState(',');
  const [sheet, setSheet] = useState('Sheet1');
  const [fixedWidthsText, setFixedWidthsText] = useState('12, 24, 24');
  const [sqlWriteMode, setSqlWriteMode] = useState<'insert' | 'replace' | 'insert_ignore'>('insert');
  const [multiSheetWorkbook, setMultiSheetWorkbook] = useState(true);
  const [includeHeader, setIncludeHeader] = useState(true);
  const [prettyJson, setPrettyJson] = useState(true);
  const [extendedInsert, setExtendedInsert] = useState(true);
  const [includeDdl, setIncludeDdl] = useState(false);
  const [nullRepresentation, setNullRepresentation] = useState('');
  const [outputMode, setOutputMode] = useState<'file' | 'dir'>('file');
  const [outputToken, setOutputToken] = useState('');
  const [pickedName, setPickedName] = useState('');

  const [profiles, setProfiles] = useState<DbProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState(initialProfile?.id ?? '');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');
  const [validation, setValidation] = useState<{ ok: boolean; summary: string; warnings?: string[] }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = orderedConns.find((c) => c.id === sourceConnectionId);
  const isMongo = selectedConn?.engine === 'mongodb';
  const isRedis = selectedConn?.engine === 'redis';
  const isEs = selectedConn?.engine === 'elasticsearch';
  const isNoSql = isMongo || isRedis || isEs;
  const formatMeta = getFormatMeta(format);
  const parsedExportFixedWidths = useMemo(() => parseFixedWidthsInput(fixedWidthsText), [fixedWidthsText]);

  const handleSourceConnectionChange = useCallback((nextId: string) => {
    setSourceConnectionId(nextId);
    setValidation(undefined);
    const nextConn = orderedConns.find((c) => c.id === nextId);
    if (!nextConn) return;
    if (nextConn.engine === 'redis') {
      setRedisDb(typeof nextConn.options?.redis?.db === 'number' ? nextConn.options.redis.db : 0);
      if (format !== 'resp' && format !== 'json') {
        setFormat('resp');
      }
    } else if (nextConn.engine === 'mongodb') {
      if (format === 'sql' || format === 'resp') {
        setFormat('json');
      }
    } else if (nextConn.engine === 'elasticsearch') {
      if (format === 'sql' || format === 'resp') {
        setFormat('ndjson');
      }
    }
  }, [format, orderedConns]);

  const applyProfile = useCallback((prof: DbProfile) => {
    try {
      const parsed = JSON.parse(prof.specJson) as Partial<{
        databaseName: string;
        schemaName: string;
        tables: string[];
        mongoCollection: string;
        redisDb: number;
        redisPattern: string;
        esIndex: string;
        whereClause: string;
        format: DbDataFileFormat;
        encoding: string;
        delimiter: string;
        sheet: string;
        fixedWidths: number[];
        sqlWriteMode: 'insert' | 'replace' | 'insert_ignore';
        multiSheetWorkbook: boolean;
        includeHeader: boolean;
        prettyJson: boolean;
        extendedInsert: boolean;
        includeDdl: boolean;
        nullRepresentation: string;
      }>;
      if (prof.sourceConnId && orderedConns.some((c) => c.id === prof.sourceConnId)) {
        setSourceConnectionId(prof.sourceConnId);
      }
      if (parsed.databaseName !== undefined) setDatabaseName(parsed.databaseName);
      if (parsed.schemaName !== undefined) setSchemaName(parsed.schemaName);
      if (parsed.tables) setSelectedTables(parsed.tables);
      if (parsed.mongoCollection !== undefined) setMongoCollection(parsed.mongoCollection);
      if (typeof parsed.redisDb === 'number') setRedisDb(Math.max(0, Math.floor(parsed.redisDb)));
      if (parsed.redisPattern !== undefined) setRedisPattern(parsed.redisPattern);
      if (parsed.esIndex !== undefined) setEsIndex(parsed.esIndex);
      if (parsed.whereClause !== undefined) setWhereClause(parsed.whereClause);
      if (parsed.format) setFormat(parsed.format);
      if (parsed.encoding) setEncoding(parsed.encoding);
      if (parsed.delimiter !== undefined) setDelimiter(parsed.delimiter);
      if (parsed.sheet) setSheet(parsed.sheet);
      if (parsed.fixedWidths && parsed.fixedWidths.length > 0) {
        setFixedWidthsText(sanitizeFixedWidths(parsed.fixedWidths).join(', '));
      }
      if (parsed.sqlWriteMode) setSqlWriteMode(parsed.sqlWriteMode);
      if (parsed.multiSheetWorkbook !== undefined) setMultiSheetWorkbook(parsed.multiSheetWorkbook);
      if (parsed.includeHeader !== undefined) setIncludeHeader(parsed.includeHeader);
      if (parsed.prettyJson !== undefined) setPrettyJson(parsed.prettyJson);
      if (parsed.extendedInsert !== undefined) setExtendedInsert(parsed.extendedInsert);
      if (parsed.includeDdl !== undefined) setIncludeDdl(parsed.includeDdl);
      if (parsed.nullRepresentation !== undefined) setNullRepresentation(parsed.nullRepresentation);
      setProfileName(prof.name);
      setNotice(`已加载导出方案「${prof.name}」，请选择导出目标路径。`);
    } catch {
      setError('无法解析导出方案 JSON。');
    }
  }, [orderedConns]);

  useEffect(() => {
    let live = true;
    api.call('db.profile.list', { kind: 'export' })
      .then((res) => { if (live) setProfiles(res.profiles ?? []); })
      .catch(() => {});
    if (initialProfile) applyProfile(initialProfile);
    return () => { live = false; };
  }, [api, applyProfile, initialProfile]);

  useEffect(() => {
    if (!sourceConnectionId || selectedConn?.engine === 'redis' || selectedConn?.engine === 'elasticsearch') {
      setAvailableTables([]);
      return;
    }
    let live = true;
    api.call('db.meta.listObjects', {
      connectionId: sourceConnectionId,
      ...(databaseName.trim() ? { database: databaseName.trim() } : {}),
      ...(schemaName.trim() ? { schema: schemaName.trim() } : {}),
      kind: selectedConn?.engine === 'mongodb' ? 'collection' : 'table',
      limit: 500,
    })
      .then((res) => { if (live) setAvailableTables((res.items ?? []).map((i) => i.name)); })
      .catch(() => { if (live) setAvailableTables([]); });
    return () => { live = false; };
  }, [api, databaseName, schemaName, selectedConn?.engine, sourceConnectionId]);

  async function pickOutputTarget(mode: 'file' | 'dir') {
    setError('');
    try {
      const ext = formatMeta.ext;
      const stem = (isMongo ? mongoCollection.trim() : '')
        || (isEs ? esIndex.trim() : '')
        || (isRedis ? `redis_db${redisDb}` : '')
        || selectedTables[0]
        || databaseName
        || selectedConn?.name
        || 'export';
      const picked = mode === 'dir'
        ? await api.call('dialog.pick', { purpose: 'dbExportDir' })
        : await api.call('dialog.pick', {
            purpose: 'dbDataExport',
            defaultName: sanitizeDefaultFileName(stem, ext, 'export'),
          });
      if (!picked) return;
      setOutputMode(mode);
      setOutputToken(picked.token);
      setPickedName(picked.name);
      setValidation(undefined);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function buildExportSpec(): DbJobSpec {
    const isMultiSheetXlsx = format === 'xlsx' && !isNoSql && selectedTables.length > 1;
    return {
      kind: 'export',
      requestKey: requestKey(),
      ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
      sourceConnectionId,
      ...(!isRedis && !isEs && databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
      ...(!isNoSql && schemaName.trim() ? { schemaName: schemaName.trim() } : {}),
      ...(!isNoSql && selectedTables.length > 0 ? { objects: selectedTables } : {}),
      outputToken,
      executionLocation: 'local',
      exportOptions: {
        format,
        ...(encoding.trim() ? { encoding: encoding.trim() } : {}),
        ...(formatMeta.supportsDelimiter && delimiter ? { delimiter } : {}),
        ...(format === 'xlsx' && !isMultiSheetXlsx && sheet.trim() ? { sheet: sheet.trim() } : {}),
        ...(format === 'fixed_width' && parsedExportFixedWidths.length > 0 ? { fixedWidths: parsedExportFixedWidths } : {}),
        ...(format === 'sql' ? { sqlWriteMode } : {}),
        ...(isMultiSheetXlsx ? { multiSheetWorkbook } : {}),
        includeHeader,
        prettyJson,
        extendedInsert,
        includeDdl,
        ...(!isNoSql && selectedTables.length > 0 ? { tables: selectedTables } : {}),
        ...(!isNoSql && whereClause.trim() ? { whereClause: whereClause.trim() } : {}),
        ...(isMongo && mongoCollection.trim() ? { mongoCollection: mongoCollection.trim() } : {}),
        ...(isRedis ? {
          redisDb: Math.max(0, Math.floor(Number.isFinite(redisDb) ? redisDb : 0)),
          ...(redisPattern.trim() ? { redisPattern: redisPattern.trim() } : {}),
        } : {}),
        ...(isEs && esIndex.trim() ? { esIndex: esIndex.trim() } : {}),
        ...(nullRepresentation ? { nullRepresentation } : {}),
      },
      confirmed: true,
    };
  }

  async function saveProfile() {
    if (!profileName.trim()) { setError('请输入方案名称。'); return; }
    setBusy(true);
    setError('');
    try {
      const targetDesc = isMongo
        ? (mongoCollection || 'MongoDB 集合')
        : isRedis
          ? `Redis DB ${redisDb} (${redisPattern || '*'})`
          : isEs
            ? (esIndex || 'ES 索引')
            : (selectedTables.join(', ') || databaseName || '全库');
      const res = await api.call('db.profile.save', {
        profile: {
          ...(selectedProfileId ? { id: selectedProfileId } : {}),
          kind: 'export',
          name: profileName.trim(),
          description: `${targetDesc} → ${format.toUpperCase()}`,
          ...(sourceConnectionId ? { sourceConnId: sourceConnectionId } : {}),
          specJson: JSON.stringify({
            databaseName,
            schemaName,
            tables: selectedTables,
            ...(isMongo ? { mongoCollection } : {}),
            ...(isRedis ? { redisDb, redisPattern } : {}),
            ...(isEs ? { esIndex } : {}),
            whereClause,
            format,
            encoding,
            delimiter,
            sheet,
            ...(format === 'fixed_width' ? { fixedWidths: parsedExportFixedWidths } : {}),
            ...(format === 'sql' ? { sqlWriteMode } : {}),
            multiSheetWorkbook,
            includeHeader,
            prettyJson,
            extendedInsert,
            includeDdl,
            nullRepresentation,
          }),
        },
      });
      setSelectedProfileId(res.profile.id);
      setNotice(`已保存导出方案「${res.profile.name}」。`);
      const list = await api.call('db.profile.list', { kind: 'export' });
      setProfiles(list.profiles ?? []);
      onProfilesChanged?.();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runAction(validateOnly: boolean) {
    if (!sourceConnectionId) { setError('请选择源数据库连接。'); return; }
    if (isMongo && !mongoCollection.trim()) { setError('请填写或选择要导出的 MongoDB 集合名称。'); return; }
    if (isEs && !esIndex.trim()) { setError('请填写要导出的 Elasticsearch 索引名称。'); return; }
    if (format === 'fixed_width' && parsedExportFixedWidths.length === 0) {
      setError('固定宽度导出请至少配置 1 个正整数列宽。');
      return;
    }
    if (!outputToken) { setError('请先选择本机导出文件路径或目录。'); return; }
    setBusy(true);
    setError('');
    try {
      if (validateOnly) {
        setValidation(await api.call('db.job.validate', buildExportSpec()));
      } else {
        const res = await api.call('db.job.start', buildExportSpec());
        onStarted(res.jobId, res.job);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="数据导出向导"
      description="支持 CSV / TSV / TXT / 定宽文本 / Excel (.xlsx 多工作表) / JSON / NDJSON / XML / HTML / SQL / Markdown / YAML / BSON / RESP 多格式流式导出，全面覆盖关系型与 NoSQL 数据源。"
      onDismiss={onCancel}
      busy={busy}
      className="db-wizard-modal"
    >
      <div className="rd-dialog-body">
        {profiles.length > 0 && (
          <div className="db-profile-bar">
            <Bookmark size={14} aria-hidden="true" />
            <select
              aria-label="加载已有导出方案"
              value={selectedProfileId}
              onChange={(e) => {
                const pid = e.currentTarget.value;
                setSelectedProfileId(pid);
                const found = profiles.find((p) => p.id === pid);
                if (found) applyProfile(found);
              }}
            >
              <option value="">加载已保存导出方案…</option>
              {profiles.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            </select>
          </div>
        )}

        <form id="db-export-wizard-form" className="rd-form" onSubmit={(e) => { e.preventDefault(); void runAction(false); }}>
          <div className="rd-fields">
            <label>
              源数据库连接
              <select
                aria-label="导出源连接"
                value={sourceConnectionId}
                disabled={busy || orderedConns.length === 0}
                onChange={(e) => handleSourceConnectionChange(e.currentTarget.value)}
              >
                {orderedConns.length === 0 && (
                  <option value="">暂无可用数据库连接</option>
                )}
                {orderedConns.map((c) => (
                  <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                ))}
              </select>
            </label>
            {!isRedis && !isEs && (
              <label>
                源数据库（可选）
                <input value={databaseName} placeholder={selectedConn?.databaseName || '默认库'} disabled={busy} onChange={(e) => setDatabaseName(e.currentTarget.value)} />
              </label>
            )}
            <label>
              导出格式
              <select
                aria-label="导出格式"
                value={format}
                disabled={busy}
                onChange={(e) => {
                  const fmt = e.currentTarget.value as DbDataFileFormat;
                  setFormat(fmt);
                  setDelimiter(fmt === 'tsv' ? '\t' : ',');
                }}
              >
                {dbDataFileFormats.map((fmt) => (
                  <option key={fmt} value={fmt}>{getFormatMeta(fmt).label}</option>
                ))}
              </select>
            </label>
            <label>
              文件编码
              <select aria-label="导出编码" value={encoding} disabled={busy} onChange={(e) => setEncoding(e.currentTarget.value)}>
                <option value="UTF-8">UTF-8</option>
                <option value="UTF-8-BOM">UTF-8 (带 BOM，兼容 Excel)</option>
                <option value="GB18030">GB18030 / GBK</option>
              </select>
            </label>
          </div>

          {isMongo && (
            <div className="db-subform">
              <label>
                源 MongoDB 集合
                <input
                  aria-label="导出 MongoDB 集合"
                  value={mongoCollection}
                  placeholder="如 orders / events"
                  disabled={busy}
                  onChange={(e) => setMongoCollection(e.currentTarget.value)}
                />
              </label>
              {availableTables.length > 0 && (
                <div className="db-qb-col-chips">
                  {availableTables.map((col) => (
                    <button
                      key={col}
                      type="button"
                      className={`db-tb-btn${mongoCollection === col ? ' is-active' : ''}`}
                      onClick={() => setMongoCollection(col)}
                    >
                      {col}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {isRedis && (
            <div className="rd-fields">
              <label>
                源 Redis DB
                <input
                  type="number"
                  min={0}
                  max={15}
                  aria-label="导出 Redis DB"
                  value={redisDb}
                  disabled={busy}
                  onChange={(e) => setRedisDb(Math.max(0, Number.parseInt(e.currentTarget.value, 10) || 0))}
                />
              </label>
              <label>
                键匹配模式 (Pattern)
                <input
                  aria-label="导出 Redis 键模式"
                  value={redisPattern}
                  placeholder="如 * 或 session:*"
                  disabled={busy}
                  onChange={(e) => setRedisPattern(e.currentTarget.value)}
                />
              </label>
            </div>
          )}

          {isEs && (
            <label>
              源 Elasticsearch 索引
              <input
                aria-label="导出 Elasticsearch 索引"
                value={esIndex}
                placeholder="如 logs-2026"
                disabled={busy}
                onChange={(e) => setEsIndex(e.currentTarget.value)}
              />
            </label>
          )}

          {!isNoSql && (
            <div className="db-export-tables">
              <span className="db-field-label">选择导出表（已选 {selectedTables.length} 项）</span>
              {availableTables.length > 0 ? (
                <div className="db-qb-col-chips">
                  {availableTables.map((tbl) => (
                    <label key={tbl} className="db-qb-col-chip">
                      <input
                        type="checkbox"
                        checked={selectedTables.includes(tbl)}
                        onChange={() => setSelectedTables((prev) => (prev.includes(tbl) ? prev.filter((t) => t !== tbl) : [...prev, tbl]))}
                      />
                      <span>{tbl}</span>
                    </label>
                  ))}
                </div>
              ) : (
                <input
                  aria-label="手动输入导出表名"
                  placeholder="多个表名用逗号分隔，如 users, orders"
                  value={selectedTables.join(', ')}
                  onChange={(e) => setSelectedTables(e.currentTarget.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean))}
                />
              )}
            </div>
          )}

          {format === 'fixed_width' && (
            <div
              className="db-fw-ruler"
              style={{ display: 'grid', gap: 6, padding: 10, border: '1px solid var(--line)', borderRadius: 6 }}
            >
              <label>
                导出固定列宽（逗号分隔正整数字符宽度）
                <input
                  aria-label="导出固定列宽"
                  value={fixedWidthsText}
                  placeholder="如 10, 24, 16"
                  disabled={busy}
                  onChange={(e) => setFixedWidthsText(e.currentTarget.value)}
                />
              </label>
              <div className="db-toolbar-group">
                {parsedExportFixedWidths.map((w, idx) => (
                  <Badge key={idx} tone="info">列 {idx + 1}: {w} 字符</Badge>
                ))}
              </div>
            </div>
          )}

          <div className="rd-fields">
            {formatMeta.supportsDelimiter && (
              <label>
                分隔符
                <select value={delimiter} disabled={busy} onChange={(e) => setDelimiter(e.currentTarget.value)}>
                  <option value=",">逗号 (,)</option>
                  <option value={'\t'}>制表符 (Tab)</option>
                  <option value=";">分号 (;)</option>
                  <option value="|">竖线 (|)</option>
                </select>
              </label>
            )}
            {format === 'xlsx' && !(selectedTables.length > 1 && multiSheetWorkbook) && (
              <label>
                工作表名 (Sheet)
                <input value={sheet} disabled={busy} onChange={(e) => setSheet(e.currentTarget.value)} />
              </label>
            )}
            {format === 'sql' && (
              <label>
                SQL 写入语句模式
                <select
                  aria-label="SQL 写入语句模式"
                  value={sqlWriteMode}
                  disabled={busy}
                  onChange={(e) => setSqlWriteMode(e.currentTarget.value as 'insert' | 'replace' | 'insert_ignore')}
                >
                  {SQL_EXPORT_WRITE_MODES.map((opt) => (
                    <option key={opt.value} value={opt.value}>{opt.label}</option>
                  ))}
                </select>
              </label>
            )}
            {!isNoSql && (
              <label>
                WHERE 筛选条件（可选）
                <input value={whereClause} placeholder="如 status = 'active'" disabled={busy} onChange={(e) => setWhereClause(e.currentTarget.value)} />
              </label>
            )}
            <label>
              NULL 值表示（可选）
              <input value={nullRepresentation} placeholder="默认留空或 NULL" disabled={busy} onChange={(e) => setNullRepresentation(e.currentTarget.value)} />
            </label>
          </div>

          <div className="db-inline-checks">
            <label className="rd-check">
              <input type="checkbox" checked={includeHeader} disabled={busy} onChange={(e) => setIncludeHeader(e.currentTarget.checked)} />
              包含列头
            </label>
            {format === 'xlsx' && !isNoSql && selectedTables.length > 1 && (
              <label className="rd-check">
                <input
                  type="checkbox"
                  aria-label="多表合并为单 Excel 多工作表"
                  checked={multiSheetWorkbook}
                  disabled={busy}
                  onChange={(e) => setMultiSheetWorkbook(e.currentTarget.checked)}
                />
                多表合并为单 Excel 多工作表
              </label>
            )}
            {(format === 'json' || format === 'ndjson') && (
              <label className="rd-check">
                <input type="checkbox" checked={prettyJson} disabled={busy} onChange={(e) => setPrettyJson(e.currentTarget.checked)} />
                美化缩进 JSON
              </label>
            )}
            {format === 'sql' && (
              <>
                <label className="rd-check">
                  <input type="checkbox" checked={extendedInsert} disabled={busy} onChange={(e) => setExtendedInsert(e.currentTarget.checked)} />
                  合并批量 INSERT
                </label>
                <label className="rd-check">
                  <input type="checkbox" checked={includeDdl} disabled={busy} onChange={(e) => setIncludeDdl(e.currentTarget.checked)} />
                  附加建表 DDL
                </label>
              </>
            )}
          </div>

          <div className="key-picker">
            <button type="button" className="rd-button primary" disabled={busy} onClick={() => void pickOutputTarget('file')}>
              <Download size={14} aria-hidden="true" />选择导出文件
            </button>
            <button type="button" className="rd-button" disabled={busy} onClick={() => void pickOutputTarget('dir')}>
              <FolderOpen size={14} aria-hidden="true" />选择导出目录（多表）
            </button>
            <span>{pickedName ? `${outputMode === 'dir' ? '[目录] ' : ''}${pickedName}` : '尚未选择本机导出目标'}</span>
          </div>

          <div className="db-profile-save-row">
            <input
              aria-label="导出方案名称"
              placeholder="输入方案名称以保存此导出配置…"
              value={profileName}
              disabled={busy}
              onChange={(e) => setProfileName(e.currentTarget.value)}
            />
            <button type="button" className="rd-button" disabled={busy || !profileName.trim()} onClick={() => void saveProfile()}>
              <Save size={14} aria-hidden="true" />保存为方案
            </button>
          </div>
        </form>

        {notice && <Notice tone="good">{notice}</Notice>}
        {validation && <Notice tone={validation.ok ? 'good' : 'error'}>{validation.summary}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>

      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" className="rd-button" disabled={busy} onClick={() => void runAction(true)}>
          <FileCode2 size={14} aria-hidden="true" />预检
        </button>
        <button type="submit" form="db-export-wizard-form" className="rd-button primary" disabled={busy}>
          {busy ? <Spinner /> : <Play size={14} aria-hidden="true" />}开始导出
        </button>
      </footer>
    </Modal>
  );
}

export interface BackupRestoreModalProps {
  api: Bridge;
  connections: DbConnection[];
  hosts: Host[];
  defaultConnectionId?: string;
  defaultDatabase?: string;
  initialTab?: 'backup' | 'restore';
  initialRestoreMode?: 'execute' | 'extract_sql';
  initialBackupId?: string;
  initialProfile?: DbProfile;
  onProfilesChanged?: () => void;
  onBackupsChanged?: (connectionId: string, database?: string) => void;
  onCancel: () => void;
  onStarted: (jobId: string, job?: DbJobSummary) => void;
}

export function BackupRestoreModal({
  api,
  connections,
  hosts,
  defaultConnectionId,
  defaultDatabase,
  initialTab = 'backup',
  initialRestoreMode = 'execute',
  initialBackupId,
  initialProfile,
  onProfilesChanged,
  onBackupsChanged,
  onCancel,
  onStarted,
}: BackupRestoreModalProps) {
  const [tab, setTab] = useState<'backup' | 'restore'>(initialTab);
  const [connectionId, setConnectionId] = useState(
    initialProfile?.sourceConnId ?? defaultConnectionId ?? connections[0]?.id ?? '',
  );
  const [databaseName, setDatabaseName] = useState(defaultDatabase ?? '');

  // Backup fields
  const [format, setFormat] = useState<DbBackupFormat>('sql');
  const [includeData, setIncludeData] = useState(true);
  const [includeViews, setIncludeViews] = useState(true);
  const [includeRoutines, setIncludeRoutines] = useState(true);
  const [includeTriggers, setIncludeTriggers] = useState(true);
  const [includeEvents, setIncludeEvents] = useState(true);
  const [includeSequences, setIncludeSequences] = useState(true);
  const [compress, setCompress] = useState(false);
  const [singleTransaction, setSingleTransaction] = useState(true);
  const [useNativeTool, setUseNativeTool] = useState(false);
  const [retentionMaxCountInput, setRetentionMaxCountInput] = useState('');
  const [retentionMaxDaysInput, setRetentionMaxDaysInput] = useState('');
  const [comment, setComment] = useState('');
  const [executionLocation, setExecutionLocation] = useState<'local' | 'remote_host'>('local');
  const [remoteHostId, setRemoteHostId] = useState(hosts[0]?.id ?? '');
  const [remotePath, setRemotePath] = useState('');
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [backupOutputToken, setBackupOutputToken] = useState('');
  const [backupPickedName, setBackupPickedName] = useState('');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');

  // Retention prune preview & confirmation
  const [prunePreview, setPrunePreview] = useState<DbBackupPruneResult>();
  const [pruneConfirmChecked, setPruneConfirmChecked] = useState(false);
  const [pruneBusy, setPruneBusy] = useState(false);

  // Restore fields
  const [backups, setBackups] = useState<DbBackupRecord[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [selectedBackupId, setSelectedBackupId] = useState(initialBackupId ?? '');
  const [restoreSourceToken, setRestoreSourceToken] = useState('');
  const [restorePickedName, setRestorePickedName] = useState('');
  const [inspectingRestore, setInspectingRestore] = useState(false);
  const [restoreInspect, setRestoreInspect] = useState<DbBackupInspectFileResult>();
  const [selectedRestoreObjects, setSelectedRestoreObjects] = useState<string[]>([]);
  const [restoreObjFilter, setRestoreObjFilter] = useState('');
  const [restoreMode, setRestoreMode] = useState<'execute' | 'extract_sql'>(initialRestoreMode);
  const [extractOutputToken, setExtractOutputToken] = useState('');
  const [extractPickedName, setExtractPickedName] = useState('');
  const [continueOnError, setContinueOnError] = useState(false);
  const [dropExisting, setDropExisting] = useState(false);
  const [restoreNative, setRestoreNative] = useState(false);

  const [validation, setValidation] = useState<{ ok: boolean; summary: string; warnings?: string[]; destructive?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = connections.find((c) => c.id === connectionId);

  useEffect(() => {
    const linkedHost = selectedConn?.sshHostId || selectedConn?.sourceHostId;
    if (linkedHost) setRemoteHostId(linkedHost);
  }, [selectedConn?.sourceHostId, selectedConn?.sshHostId]);

  const loadBackups = useCallback(async () => {
    if (!connectionId) return;
    setLoadingBackups(true);
    try {
      const res = await api.call('db.backup.list', {
        connectionId,
        ...(databaseName.trim() ? { database: databaseName.trim() } : {}),
      });
      setBackups(res.backups ?? []);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoadingBackups(false);
    }
  }, [api, connectionId, databaseName]);

  useEffect(() => {
    if (tab === 'restore') void loadBackups();
  }, [loadBackups, tab]);

  useEffect(() => {
    if (!initialProfile) return;
    try {
      const parsed = JSON.parse(initialProfile.specJson) as Partial<{
        databaseName: string;
        format: DbBackupFormat;
        includeData: boolean;
        includeViews: boolean;
        includeRoutines: boolean;
        includeTriggers: boolean;
        includeEvents: boolean;
        includeSequences: boolean;
        compress: boolean;
        singleTransaction: boolean;
        useNativeTool: boolean;
        retentionMaxCount: number;
        retentionMaxDays: number;
        executionLocation: 'local' | 'remote_host';
        remoteHostId: string;
        remotePath: string;
        comment: string;
      }>;
      if (parsed.databaseName !== undefined) setDatabaseName(parsed.databaseName);
      if (parsed.format) setFormat(parsed.format);
      if (parsed.includeData !== undefined) setIncludeData(parsed.includeData);
      if (parsed.includeViews !== undefined) setIncludeViews(parsed.includeViews);
      if (parsed.includeRoutines !== undefined) setIncludeRoutines(parsed.includeRoutines);
      if (parsed.includeTriggers !== undefined) setIncludeTriggers(parsed.includeTriggers);
      if (parsed.includeEvents !== undefined) setIncludeEvents(parsed.includeEvents);
      if (parsed.includeSequences !== undefined) setIncludeSequences(parsed.includeSequences);
      if (parsed.compress !== undefined) setCompress(parsed.compress);
      if (parsed.singleTransaction !== undefined) setSingleTransaction(parsed.singleTransaction);
      if (parsed.useNativeTool !== undefined) setUseNativeTool(parsed.useNativeTool);
      if (typeof parsed.retentionMaxCount === 'number') setRetentionMaxCountInput(String(parsed.retentionMaxCount));
      if (typeof parsed.retentionMaxDays === 'number') setRetentionMaxDaysInput(String(parsed.retentionMaxDays));
      if (parsed.executionLocation) setExecutionLocation(parsed.executionLocation);
      if (parsed.remoteHostId) setRemoteHostId(parsed.remoteHostId);
      if (parsed.remotePath) setRemotePath(parsed.remotePath);
      if (parsed.comment) setComment(parsed.comment);
    } catch { /* ignore malformed */ }
  }, [initialProfile]);

  async function pickBackupSave() {
    setError('');
    try {
      const ext = format === 'sql_gz' ? '.sql.gz' : format === 'tar' ? '.tar' : format === 'sqlite_file' ? '.db' : format === 'json' ? '.json' : '.sql';
      const picked = await api.call('dialog.pick', {
        purpose: 'dbBackupSave',
        defaultName: sanitizeDefaultFileName(databaseName || selectedConn?.name, ext, 'backup'),
      });
      if (picked) {
        setBackupOutputToken(picked.token);
        setBackupPickedName(picked.name);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  const inspectRestoreFile = useCallback(async (fileToken: string, targetConnId: string, resetSelection: boolean) => {
    if (!fileToken) return;
    setInspectingRestore(true);
    try {
      const info = await api.call('db.backup.inspectFile', {
        fileToken,
        ...(targetConnId ? { targetConnectionId: targetConnId } : {}),
      });
      setRestoreInspect(info);
      if (resetSelection) {
        if (info.format === 'navicat_nb3') {
          setSelectedRestoreObjects((info.objects ?? []).map((o) => o.name));
          setRestoreObjFilter('');
          setDropExisting(true);
        } else {
          setSelectedRestoreObjects([]);
          setRestoreObjFilter('');
        }
      }
    } catch (cause) {
      const code = extractFaultCode(cause);
      if (code && code.startsWith('DB_BACKUP_')) {
        setRestoreInspect(undefined);
        setSelectedRestoreObjects([]);
        setError(faultText(cause));
      }
    } finally {
      setInspectingRestore(false);
    }
  }, [api]);

  async function pickRestoreFile() {
    setError('');
    setValidation(undefined);
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbRestoreFile' });
      if (picked) {
        setRestoreSourceToken(picked.token);
        setRestorePickedName(picked.name);
        setSelectedBackupId('');
        setRestoreInspect(undefined);
        await inspectRestoreFile(picked.token, connectionId, true);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  useEffect(() => {
    if (tab === 'restore' && restoreSourceToken) {
      void inspectRestoreFile(restoreSourceToken, connectionId, false);
    }
  }, [connectionId, inspectRestoreFile, restoreSourceToken, tab]);

  async function pickExtractSqlOutput() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbSqlSave',
        defaultName: sanitizeDefaultFileName(databaseName || selectedConn?.name, '.sql', 'extracted'),
      });
      if (picked) {
        setExtractOutputToken(picked.token);
        setExtractPickedName(picked.name);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  const selectedBackup = useMemo(
    () => backups.find((b) => b.id === selectedBackupId),
    [backups, selectedBackupId],
  );
  const selectedRemoteBackup = useMemo(
    () => (selectedBackup ? parseRemoteBackupPath(selectedBackup.storagePath) : undefined),
    [selectedBackup],
  );

  useEffect(() => {
    if (selectedRemoteBackup && restoreMode !== 'execute') {
      setRestoreMode('execute');
    }
  }, [restoreMode, selectedRemoteBackup]);

  useEffect(() => {
    if (selectedConn?.engine === 'mongodb' && hosts.length > 0 && executionLocation === 'local') {
      setExecutionLocation('remote_host');
    }
  }, [executionLocation, hosts.length, selectedConn?.engine]);

  async function deleteBackup(bk: DbBackupRecord) {
    setBusy(true);
    setError('');
    setNotice('');
    const isRemote = bk.storagePath.trim().startsWith('remote://');
    try {
      if (isRemote) {
        await api.call('db.backup.delete', { id: bk.id, deleteFile: false });
        setNotice('已移除远端备份记录（未删除远端主机上的备份文件）。');
      } else {
        try {
          await api.call('db.backup.delete', { id: bk.id, deleteFile: true });
          setNotice('已删除备份记录与托管备份文件。');
        } catch (cause) {
          if (extractFaultCode(cause) !== 'BAD_PARAMS') throw cause;
          await api.call('db.backup.delete', { id: bk.id, deleteFile: false });
          setNotice('已删除备份记录（自定义目录中的本地文件因安全隔离未被自动删除）。');
        }
      }
      if (selectedBackupId === bk.id) setSelectedBackupId('');
      await loadBackups();
      onBackupsChanged?.(connectionId, databaseName || undefined);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runPrune(dryRun: boolean) {
    if (!connectionId) {
      setError('请选择目标数据库连接。');
      return;
    }
    const keepCount = parseOptionalIntInRange(retentionMaxCountInput, 0, 10000);
    const keepDays = parseOptionalIntInRange(retentionMaxDaysInput, 0, 3650);
    if (keepCount === undefined && keepDays === undefined) {
      setError('请至少填写「最多保留份数」或「最多保留天数」后再执行清理。');
      return;
    }
    setPruneBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.call('db.backup.prune', {
        connectionId,
        ...(databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
        ...(keepCount !== undefined ? { keepCount } : {}),
        ...(keepDays !== undefined ? { keepDays } : {}),
        dryRun,
        deleteFiles: true,
      });
      if (dryRun) {
        setPrunePreview(res);
        setPruneConfirmChecked(false);
      } else {
        setPrunePreview(undefined);
        setPruneConfirmChecked(false);
        setNotice(`已完成旧备份清理：共清理 ${res.prunedCount} 份旧备份，释放空间 ${bytesLabel(res.freedBytes)}。`);
        await loadBackups();
        onBackupsChanged?.(connectionId, databaseName || undefined);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setPruneBusy(false);
    }
  }

  function buildBackupSpec(): DbJobSpec {
    const retentionMaxCount = parseOptionalIntInRange(retentionMaxCountInput, 0, 10000);
    const retentionMaxDays = parseOptionalIntInRange(retentionMaxDaysInput, 0, 3650);
    return {
      kind: 'backup',
      requestKey: requestKey(),
      sourceConnectionId: connectionId,
      ...(databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
      executionLocation,
      ...(executionLocation === 'local'
        ? (backupOutputToken ? { outputToken: backupOutputToken } : {})
        : {
            remoteHostId,
            remotePath: remotePath.trim(),
            overwriteConfirmed,
          }),
      backupOptions: {
        format,
        includeData,
        includeViews,
        includeRoutines,
        includeTriggers,
        includeEvents,
        includeSequences,
        compress,
        singleTransaction,
        useNativeTool: executionLocation === 'remote_host' ? true : useNativeTool,
        ...(retentionMaxCount !== undefined && retentionMaxCount > 0 ? { retentionMaxCount } : {}),
        ...(retentionMaxDays !== undefined && retentionMaxDays > 0 ? { retentionMaxDays } : {}),
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      },
      confirmed: true,
    };
  }

  function buildRestoreSpec(): DbJobSpec {
    const effectiveMode: 'execute' | 'extract_sql' = selectedRemoteBackup ? 'execute' : restoreMode;
    const allNb3Objs = restoreInspect?.format === 'navicat_nb3' ? (restoreInspect.objects ?? []) : [];
    const partialObjectFilter =
      allNb3Objs.length > 0 &&
      selectedRestoreObjects.length > 0 &&
      selectedRestoreObjects.length < allNb3Objs.length
        ? selectedRestoreObjects
        : undefined;
    return {
      kind: 'restore',
      requestKey: requestKey(),
      targetConnectionId: connectionId,
      ...(databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
      ...(selectedRemoteBackup
        ? {
            executionLocation: 'remote_host' as const,
            remoteHostId: selectedRemoteBackup.hostId,
            remotePath: selectedRemoteBackup.remotePath,
          }
        : {}),
      ...(restoreSourceToken ? { sourceToken: restoreSourceToken } : {}),
      // Strict contract (#42): execute mode MUST NOT send outputToken; extract_sql sends outputToken
      ...(effectiveMode === 'extract_sql' ? { outputToken: extractOutputToken } : {}),
      mode: effectiveMode,
      continueOnError,
      restoreOptions: {
        mode: effectiveMode,
        ...(selectedBackupId ? { backupId: selectedBackupId } : {}),
        ...(partialObjectFilter ? { objects: partialObjectFilter } : {}),
        continueOnError,
        dropExisting,
        useNativeTool: selectedRemoteBackup ? true : restoreNative,
      },
      confirmed: true,
    };
  }

  async function saveBackupProfile() {
    if (!profileName.trim()) { setError('请输入备份方案名称。'); return; }
    setBusy(true);
    setError('');
    try {
      const retentionMaxCount = parseOptionalIntInRange(retentionMaxCountInput, 0, 10000);
      const retentionMaxDays = parseOptionalIntInRange(retentionMaxDaysInput, 0, 3650);
      await api.call('db.profile.save', {
        profile: {
          kind: 'backup',
          name: profileName.trim(),
          description: `${selectedConn?.name ?? ''} · ${format} (${executionLocation === 'remote_host' ? '远端原生加速' : '本机'})`,
          sourceConnId: connectionId,
          specJson: JSON.stringify({
            databaseName,
            format,
            includeData,
            includeViews,
            includeRoutines,
            includeTriggers,
            includeEvents,
            includeSequences,
            compress,
            singleTransaction,
            useNativeTool,
            ...(retentionMaxCount !== undefined ? { retentionMaxCount } : {}),
            ...(retentionMaxDays !== undefined ? { retentionMaxDays } : {}),
            executionLocation,
            remoteHostId,
            remotePath,
            comment,
          }),
        },
      });
      setNotice(`已保存备份方案「${profileName.trim()}」。`);
      onProfilesChanged?.();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function runSubmit(validateOnly: boolean) {
    if (!connectionId) { setError('请选择目标数据库连接。'); return; }
    if (tab === 'backup') {
      if (selectedConn?.engine === 'mongodb' && executionLocation === 'local') {
        setError('MongoDB 仅支持通过远端主机执行 mongodump 备份，请先选择关联的 RelayDock 远端主机。');
        return;
      }
      if (executionLocation === 'remote_host' && (!remoteHostId || !remotePath.trim())) {
        setError('远端原生加速备份需要选择 RelayDock 主机并填写远端输出路径。');
        return;
      }
    } else {
      if (!selectedBackupId && !restoreSourceToken) {
        setError('请从备份列表选择一条快照，或选择本地备份文件。');
        return;
      }
      const effectiveMode = selectedRemoteBackup ? 'execute' : restoreMode;
      if (restoreInspect?.encrypted) {
        setError('该 Navicat .nb3 备份已启用加密，暂不支持直接还原或提取 SQL。');
        return;
      }
      if (effectiveMode === 'execute' && restoreInspect?.compatibleWithTarget === false) {
        setError('备份来源数据库类型与当前所选目标连接引擎不兼容，请切换匹配的连接后再执行还原。');
        return;
      }
      if (
        restoreInspect?.format === 'navicat_nb3' &&
        (restoreInspect.objects?.length ?? 0) > 0 &&
        selectedRestoreObjects.length === 0
      ) {
        setError('请至少选择一个要还原或提取的备份对象。');
        return;
      }
      if (effectiveMode === 'extract_sql' && !extractOutputToken) {
        setError('提取 SQL 模式请先选择导出的 .sql 保存位置。');
        return;
      }
    }
    const spec = tab === 'backup' ? buildBackupSpec() : buildRestoreSpec();
    setBusy(true);
    setError('');
    try {
      if (validateOnly) {
        setValidation(await api.call('db.job.validate', spec));
      } else {
        const res = await api.call('db.job.start', spec);
        onStarted(res.jobId, res.job);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  const renderRetentionPanel = () => (
    <div
      className="db-retention-panel"
      style={{ display: 'grid', gap: 8, padding: 10, border: '1px solid var(--line)', borderRadius: 6 }}
    >
      <div className="db-designer-bar">
        <strong>自动保留策略与旧备份清理</strong>
        <button
          type="button"
          className="db-tb-btn"
          disabled={busy || pruneBusy || !connectionId}
          onClick={() => void runPrune(true)}
        >
          {pruneBusy ? <Spinner /> : <ShieldAlert size={12} aria-hidden="true" />}预览清理
        </button>
      </div>
      <div className="rd-fields">
        <label>
          最多保留份数
          <input
            type="number"
            min={0}
            max={10000}
            aria-label="最多保留份数"
            placeholder="留空不限，如 7"
            value={retentionMaxCountInput}
            disabled={busy || pruneBusy}
            onChange={(e) => {
              setRetentionMaxCountInput(e.currentTarget.value);
              setPrunePreview(undefined);
              setPruneConfirmChecked(false);
            }}
          />
        </label>
        <label>
          最多保留天数
          <input
            type="number"
            min={0}
            max={3650}
            aria-label="最多保留天数"
            placeholder="留空不限，如 30"
            value={retentionMaxDaysInput}
            disabled={busy || pruneBusy}
            onChange={(e) => {
              setRetentionMaxDaysInput(e.currentTarget.value);
              setPrunePreview(undefined);
              setPruneConfirmChecked(false);
            }}
          />
        </label>
      </div>

      {prunePreview && (
        prunePreview.prunedCount === 0 ? (
          <Notice tone="info">预览结果：当前没有符合清理条件的旧备份（将清理 0 份，预计释放空间 0 B）。</Notice>
        ) : (
          <Notice tone="warn">
            <div className="db-subform">
              <strong>
                预览结果：将清理 {prunePreview.prunedCount} 份旧备份，预计释放空间 {bytesLabel(prunePreview.freedBytes)}
              </strong>
              {prunePreview.prunedIds.length > 0 && (
                <p>
                  涉及备份 ID：<code>{prunePreview.prunedIds.slice(0, 8).join(', ')}{prunePreview.prunedIds.length > 8 ? ' …' : ''}</code>
                </p>
              )}
              <label className="rd-check">
                <input
                  type="checkbox"
                  aria-label="确认清理旧备份"
                  checked={pruneConfirmChecked}
                  disabled={busy || pruneBusy}
                  onChange={(e) => setPruneConfirmChecked(e.currentTarget.checked)}
                />
                我已核对预览清理范围，确认删除上述旧备份记录及受管备份文件
              </label>
              <div>
                <button
                  type="button"
                  className="rd-button danger"
                  disabled={!pruneConfirmChecked || busy || pruneBusy}
                  onClick={() => void runPrune(false)}
                >
                  {pruneBusy ? <Spinner /> : <Trash2 size={13} aria-hidden="true" />}立即清理旧备份
                </button>
              </div>
            </div>
          </Notice>
        )
      )}
    </div>
  );

  return (
    <Modal
      title="逻辑备份与还原"
      description="支持全对象本机快照、Navicat (.nb3) 备份文件还原、自动保留策略清理与远端主机原生加速备份，提供直接执行还原与从备份提取 SQL 双模式。"
      onDismiss={onCancel}
      busy={busy || pruneBusy}
      className="db-wizard-modal"
    >
      <div className="rd-dialog-body">
        <div className="db-modal-tabs" role="tablist" aria-label="备份与还原页签">
          <button type="button" role="tab" aria-selected={tab === 'backup'} className={`db-modal-tab${tab === 'backup' ? ' is-active' : ''}`} onClick={() => { setTab('backup'); setValidation(undefined); }}>
            <Archive size={13} aria-hidden="true" /> 新建逻辑快照备份
          </button>
          <button type="button" role="tab" aria-selected={tab === 'restore'} className={`db-modal-tab${tab === 'restore' ? ' is-active' : ''}`} onClick={() => { setTab('restore'); setValidation(undefined); }}>
            <RotateCcw size={13} aria-hidden="true" /> 备份列表与还原
          </button>
        </div>

        <div className="rd-fields">
          <label>
            目标数据库连接
            <select
              aria-label="备份连接"
              value={connectionId}
              disabled={busy || pruneBusy}
              onChange={(e) => {
                setConnectionId(e.currentTarget.value);
                setValidation(undefined);
                setPrunePreview(undefined);
                setPruneConfirmChecked(false);
              }}
            >
              {connections.map((c) => (
                <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
              ))}
            </select>
          </label>
          <label>
            目标数据库（可选）
            <input
              value={databaseName}
              placeholder={selectedConn?.databaseName || '默认库'}
              disabled={busy || pruneBusy}
              onChange={(e) => {
                setDatabaseName(e.currentTarget.value);
                setPrunePreview(undefined);
                setPruneConfirmChecked(false);
              }}
            />
          </label>
        </div>

        {tab === 'backup' ? (
          <div className="db-subform">
            <div className="rd-fields">
              <label>
                备份格式
                <select aria-label="备份格式" value={format} disabled={busy} onChange={(e) => setFormat(e.currentTarget.value as DbBackupFormat)}>
                  {(Object.keys(DB_BACKUP_FORMAT_LABELS) as DbBackupFormat[]).map((fmt) => (
                    <option key={fmt} value={fmt}>{DB_BACKUP_FORMAT_LABELS[fmt]}</option>
                  ))}
                </select>
              </label>
              <label>
                执行位置与加速模式
                <select
                  aria-label="备份执行位置"
                  value={executionLocation}
                  disabled={busy}
                  onChange={(e) => setExecutionLocation(e.currentTarget.value as 'local' | 'remote_host')}
                >
                  <option value="local" disabled={selectedConn?.engine === 'mongodb'}>本机工作站（跨网络拉取快照）</option>
                  {hosts.length > 0 && <option value="remote_host">远端主机原生加速 (mysqldump / pg_dump / mongodump)</option>}
                </select>
              </label>
            </div>

            {selectedConn?.engine === 'mongodb' && hosts.length === 0 && (
              <Notice tone="warn">MongoDB 逻辑备份仅支持在远端主机通过 mongodump 执行，请先在「主机」页添加关联服务器。</Notice>
            )}

            {executionLocation === 'local' ? (
              <div className="key-picker">
                <button type="button" className="rd-button" disabled={busy} onClick={() => void pickBackupSave()}>
                  <HardDrive size={14} aria-hidden="true" />选择本地备份文件（留空则存入工作区默认备份目录）
                </button>
                <span>{backupPickedName || '使用 RelayDock 默认本地备份目录'}</span>
              </div>
            ) : (
              <div className="rd-fields">
                <label>
                  远端执行主机
                  <select aria-label="远端备份主机" value={remoteHostId} disabled={busy} onChange={(e) => setRemoteHostId(e.currentTarget.value)}>
                    {hosts.map((h) => <option key={h.id} value={h.id}>{h.name} ({endpoint(h)})</option>)}
                  </select>
                </label>
                <label>
                  远端输出文件路径
                  <input aria-label="远端备份路径" value={remotePath} placeholder="/var/backups/orders_2026.sql" disabled={busy} onChange={(e) => setRemotePath(e.currentTarget.value)} />
                </label>
                <label className="rd-check db-span-2">
                  <input type="checkbox" checked={overwriteConfirmed} disabled={busy} onChange={(e) => setOverwriteConfirmed(e.currentTarget.checked)} />
                  允许覆盖远端主机上的同名备份文件
                </label>
              </div>
            )}

            <div className="db-inline-checks">
              <label className="rd-check">
                <input type="checkbox" checked={includeData} disabled={busy} onChange={(e) => setIncludeData(e.currentTarget.checked)} />
                包含表数据
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={compress} disabled={busy} onChange={(e) => setCompress(e.currentTarget.checked)} />
                启用 Gzip 压缩
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={singleTransaction} disabled={busy} onChange={(e) => setSingleTransaction(e.currentTarget.checked)} />
                一致性单事务快照
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={executionLocation === 'remote_host' || useNativeTool} disabled={busy || executionLocation === 'remote_host'} onChange={(e) => setUseNativeTool(e.currentTarget.checked)} />
                优先使用数据库原生工具
              </label>
            </div>

            <div className="db-subform">
              <span className="db-field-label">全对象逻辑转储范围</span>
              <div className="db-inline-checks">
                <label className="rd-check">
                  <input type="checkbox" aria-label="包含视图" checked={includeViews} disabled={busy} onChange={(e) => setIncludeViews(e.currentTarget.checked)} />
                  视图 (Views)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="包含函数与存储过程" checked={includeRoutines} disabled={busy} onChange={(e) => setIncludeRoutines(e.currentTarget.checked)} />
                  函数与存储过程 (Routines)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="包含触发器" checked={includeTriggers} disabled={busy} onChange={(e) => setIncludeTriggers(e.currentTarget.checked)} />
                  触发器 (Triggers)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="包含事件" checked={includeEvents} disabled={busy} onChange={(e) => setIncludeEvents(e.currentTarget.checked)} />
                  事件 (Events)
                </label>
                <label className="rd-check">
                  <input type="checkbox" aria-label="包含序列" checked={includeSequences} disabled={busy} onChange={(e) => setIncludeSequences(e.currentTarget.checked)} />
                  序列 (Sequences)
                </label>
              </div>
            </div>

            {renderRetentionPanel()}

            <label>
              备份备注（可选）
              <input value={comment} placeholder="如：发版前生产快照" disabled={busy} onChange={(e) => setComment(e.currentTarget.value)} />
            </label>

            <div className="db-profile-save-row">
              <input aria-label="备份方案名称" placeholder="输入方案名称以复用此备份配置…" value={profileName} disabled={busy} onChange={(e) => setProfileName(e.currentTarget.value)} />
              <button type="button" className="rd-button" disabled={busy || !profileName.trim()} onClick={() => void saveBackupProfile()}>
                <Save size={14} aria-hidden="true" />保存为方案
              </button>
            </div>
          </div>
        ) : (
          <div className="db-subform">
            <div className="db-designer-bar">
              <strong>已有逻辑快照 ({backups.length})</strong>
              <div className="db-toolbar-group">
                <button type="button" className="db-tb-btn" disabled={loadingBackups} onClick={() => void loadBackups()}>
                  <RefreshCw size={12} aria-hidden="true" />刷新列表
                </button>
                <button type="button" className="db-tb-btn" disabled={busy} onClick={() => void pickRestoreFile()}>
                  <Upload size={12} aria-hidden="true" />选择本地备份文件 (.sql / .nb3)…
                </button>
              </div>
            </div>

            {restorePickedName && !restoreInspect && !inspectingRestore && (
              <Notice tone="info">已选择外部本地备份文件：<code>{restorePickedName}</code></Notice>
            )}

            {inspectingRestore && (
              <p className="rd-loading"><Spinner />正在解析备份文件结构与兼容性…</p>
            )}

            {restoreInspect && (() => {
              const allObjs = restoreInspect.objects ?? [];
              const filterNeedle = restoreObjFilter.trim().toLowerCase();
              const visibleObjs = filterNeedle
                ? allObjs.filter((o) => o.name.toLowerCase().includes(filterNeedle) || o.type.toLowerCase().includes(filterNeedle))
                : allObjs;
              const selectedSet = new Set(selectedRestoreObjects);
              const fmtLabel =
                restoreInspect.format === 'navicat_nb3'
                  ? 'Navicat .nb3'
                  : restoreInspect.format === 'sql_gz'
                    ? 'Gzip SQL (.sql.gz)'
                    : restoreInspect.format === 'sqlite_file'
                      ? 'SQLite 物理快照 (.db)'
                      : 'SQL 脚本 (.sql)';
              const objTypeLabel = (t: string) => {
                const map: Record<string, string> = {
                  table: '表',
                  view: '视图',
                  materialized_view: '物化视图',
                  function: '函数',
                  procedure: '存储过程',
                  trigger: '触发器',
                  event: '事件',
                  sequence: '序列',
                  extension: '扩展',
                  type: '类型',
                  domain: '域',
                };
                return map[t] ?? t;
              };
              return (
                <div className="db-nb3-inspect-card" aria-label="备份文件解析详情">
                  <div className="db-nb3-inspect-head">
                    <Badge tone="info">{fmtLabel}</Badge>
                    {restoreInspect.databaseType && <Badge tone="neutral">{restoreInspect.databaseType}</Badge>}
                    {restoreInspect.encrypted ? (
                      <Badge tone="error">已加密</Badge>
                    ) : restoreInspect.compatibleWithTarget === false ? (
                      <Badge tone="error">与目标引擎不兼容</Badge>
                    ) : restoreInspect.compatibleWithTarget === true ? (
                      <Badge tone="good">兼容目标引擎</Badge>
                    ) : null}
                    <code className="db-nb3-filename">{restoreInspect.fileName}</code>
                    <small>{bytesLabel(restoreInspect.sizeBytes)}</small>
                  </div>

                  {restoreInspect.format === 'navicat_nb3' && (
                    <div className="db-nb3-meta-grid">
                      {restoreInspect.sourceDatabase && (
                        <span>来源库：<code>{restoreInspect.sourceDatabase}{restoreInspect.sourceSchema && restoreInspect.sourceSchema !== restoreInspect.sourceDatabase ? `.${restoreInspect.sourceSchema}` : ''}</code></span>
                      )}
                      {restoreInspect.createdAt && <span>备份时间：{timeLabel(restoreInspect.createdAt, 'date')}</span>}
                      <span>对象数：<strong>{restoreInspect.objectCount ?? allObjs.length}</strong> 项</span>
                      <span>预计总行数：<strong>{restoreInspect.totalRows ?? 0}</strong> 行</span>
                      {restoreInspect.comment && <span>备注：{restoreInspect.comment}</span>}
                    </div>
                  )}

                  {restoreInspect.warnings && restoreInspect.warnings.length > 0 && (
                    <Notice tone={restoreInspect.encrypted || restoreInspect.compatibleWithTarget === false ? 'error' : 'warn'}>
                      {restoreInspect.warnings.join('；')}
                    </Notice>
                  )}

                  {restoreInspect.format === 'navicat_nb3' && !restoreInspect.encrypted && allObjs.length > 0 && (
                    <div className="db-nb3-objects-wrap">
                      <div className="db-nb3-obj-toolbar">
                        <strong>选择要还原的对象 ({selectedRestoreObjects.length} / {allObjs.length})</strong>
                        <div className="db-toolbar-group">
                          <label className="rd-search db-nb3-obj-search">
                            <Search size={12} aria-hidden="true" />
                            <input
                              aria-label="筛选备份对象"
                              placeholder="筛选表/视图/函数…"
                              value={restoreObjFilter}
                              disabled={busy}
                              onChange={(e) => setRestoreObjFilter(e.currentTarget.value)}
                            />
                          </label>
                          <button
                            type="button"
                            className="db-tb-btn"
                            disabled={busy}
                            onClick={() => setSelectedRestoreObjects(allObjs.map((o) => o.name))}
                          >
                            全选
                          </button>
                          <button
                            type="button"
                            className="db-tb-btn"
                            disabled={busy}
                            onClick={() => setSelectedRestoreObjects([])}
                          >
                            清空
                          </button>
                        </div>
                      </div>
                      <div className="db-nb3-obj-list" role="group" aria-label="Navicat 备份对象清单">
                        {visibleObjs.map((obj) => {
                          const checked = selectedSet.has(obj.name);
                          return (
                            <label key={`${obj.type}:${obj.name}`} className="db-nb3-obj-row">
                              <input
                                type="checkbox"
                                checked={checked}
                                disabled={busy}
                                onChange={(e) => {
                                  const nextChecked = e.currentTarget.checked;
                                  setSelectedRestoreObjects((prev) =>
                                    nextChecked
                                      ? Array.from(new Set([...prev, obj.name]))
                                      : prev.filter((n) => n !== obj.name),
                                  );
                                }}
                              />
                              <span className="db-nb3-obj-name" title={obj.name}>{obj.name}</span>
                              <Badge tone="neutral">{objTypeLabel(obj.type)}</Badge>
                              {obj.rows !== undefined && <small className="db-tree-count">{obj.rows} 行</small>}
                            </label>
                          );
                        })}
                        {visibleObjs.length === 0 && (
                          <div className="db-tree-empty">没有匹配的备份对象</div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {loadingBackups ? (
              <p className="rd-loading"><Spinner />正在读取备份快照列表…</p>
            ) : backups.length === 0 ? (
              <EmptyState icon={<Archive size={18} />} title="暂无已记录快照">
                可切换到「新建逻辑快照备份」创建备份，或点击上方「选择本地备份文件 (.sql / .nb3)…」还原外部 SQL 或 Navicat .nb3 备份文件。
              </EmptyState>
            ) : (
              <div className="db-fk-table-wrap">
                <table className="db-mini-table">
                  <thead><tr><th>选择</th><th>时间</th><th>格式</th><th>大小</th><th>备注 / 路径</th><th>操作</th></tr></thead>
                  <tbody>
                    {backups.map((bk) => {
                      const isRemote = Boolean(parseRemoteBackupPath(bk.storagePath));
                      return (
                        <tr key={bk.id} className={selectedBackupId === bk.id ? 'is-dirty' : undefined}>
                          <td>
                            <input
                              type="radio"
                              name="selected-backup"
                              aria-label={`选择备份 ${bk.id}`}
                              checked={selectedBackupId === bk.id}
                              onChange={() => {
                                setSelectedBackupId(bk.id);
                                setRestoreSourceToken('');
                                setRestorePickedName('');
                                setRestoreInspect(undefined);
                                setSelectedRestoreObjects([]);
                                setRestoreObjFilter('');
                                if (isRemote) setRestoreMode('execute');
                              }}
                            />
                          </td>
                          <td>{timeLabel(bk.createdAt, 'date')}</td>
                          <td>
                            <div className="db-toolbar-group">
                              <Badge tone="info">{bk.format}</Badge>
                              {isRemote && <Badge tone="warn">远端快照</Badge>}
                            </div>
                          </td>
                          <td>{bytesLabel(bk.sizeBytes)}</td>
                          <td title={bk.storagePath}>{bk.comment || bk.storagePath}</td>
                          <td>
                            <button type="button" className="db-tb-btn is-danger" aria-label={`删除备份 ${bk.id}`} disabled={busy} onClick={() => void deleteBackup(bk)}>
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {renderRetentionPanel()}

            {selectedRemoteBackup && (
              <Notice tone="info">
                已选中远端主机快照（主机 <code>{selectedRemoteBackup.hostId}</code> · 路径 <code>{selectedRemoteBackup.remotePath}</code>），将通过远端原生加速直接执行还原（不支持提取 SQL 到本机）。
              </Notice>
            )}

            <div className="db-seg-group" role="radiogroup" aria-label="还原模式">
              <button
                type="button"
                role="radio"
                aria-checked={restoreMode === 'execute'}
                className={`db-seg-btn${restoreMode === 'execute' ? ' is-active' : ''}`}
                onClick={() => setRestoreMode('execute')}
              >
                直接执行还原 (Execute)
              </button>
              <button
                type="button"
                role="radio"
                aria-checked={restoreMode === 'extract_sql'}
                disabled={Boolean(selectedRemoteBackup)}
                title={selectedRemoteBackup ? '远端快照仅支持在远端主机直接执行还原' : undefined}
                className={`db-seg-btn${restoreMode === 'extract_sql' ? ' is-active' : ''}`}
                onClick={() => setRestoreMode('extract_sql')}
              >
                从备份提取 SQL (Extract SQL)
              </button>
            </div>

            {restoreMode === 'extract_sql' ? (
              <div className="key-picker">
                <button type="button" className="rd-button primary" disabled={busy} onClick={() => void pickExtractSqlOutput()}>
                  <Download size={14} aria-hidden="true" />选择提取 SQL 保存路径 (.sql)
                </button>
                <span>{extractPickedName || '尚未选择导出 .sql 文件'}</span>
              </div>
            ) : (
              <div className="db-inline-checks">
                <label className="rd-check">
                  <input type="checkbox" checked={continueOnError} disabled={busy} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
                  遇单句错误继续执行
                </label>
                <label className="rd-check">
                  <input type="checkbox" checked={dropExisting} disabled={busy} onChange={(e) => setDropExisting(e.currentTarget.checked)} />
                  还原前删除已有同名对象 (DROP)
                </label>
                {restoreInspect?.format !== 'navicat_nb3' && (
                  <label className="rd-check">
                    <input type="checkbox" checked={Boolean(selectedRemoteBackup) || restoreNative} disabled={busy || Boolean(selectedRemoteBackup)} onChange={(e) => setRestoreNative(e.currentTarget.checked)} />
                    使用原生工具还原
                  </label>
                )}
              </div>
            )}

            {restoreMode === 'execute' && selectedConn?.envTag === 'prod' && (
              <Notice tone="warn">当前目标为生产环境，直接还原将写入线上数据库，强烈建议先使用「从备份提取 SQL」审阅脚本或先执行预检！</Notice>
            )}
          </div>
        )}

        {notice && <Notice tone="good">{notice}</Notice>}
        {validation && (
          <Notice tone={validation.ok ? (validation.destructive ? 'warn' : 'good') : 'error'}>
            {validation.summary}
          </Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}
      </div>

      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={busy || pruneBusy} onClick={onCancel}>取消</button>
        <button type="button" className="rd-button" disabled={busy || pruneBusy || inspectingRestore} onClick={() => void runSubmit(true)}>
          <FileCode2 size={14} aria-hidden="true" />预检
        </button>
        <button
          type="button"
          className={`rd-button ${tab === 'restore' && restoreMode === 'execute' ? 'danger' : 'primary'}`}
          disabled={
            busy ||
            pruneBusy ||
            inspectingRestore ||
            (tab === 'restore' && Boolean(restoreInspect?.encrypted)) ||
            (tab === 'restore' && restoreMode === 'execute' && restoreInspect?.compatibleWithTarget === false)
          }
          onClick={() => void runSubmit(false)}
        >
          {busy ? <Spinner /> : <Play size={14} aria-hidden="true" />}
          {tab === 'backup' ? '开始备份' : restoreMode === 'extract_sql' ? '提取 SQL' : '开始还原'}
        </button>
      </footer>
    </Modal>
  );
}

export function RemoteSqliteSyncModal({
  api,
  connection,
  host,
  initialAction,
  onSynced,
  onCancel,
}: {
  api: Bridge;
  connection: DbConnection;
  host?: Host;
  initialAction?: 'pull' | 'push';
  onSynced?: (result: DbSqliteRemoteSyncResult) => void;
  onCancel: () => void;
}) {
  const [status, setStatus] = useState<DbSqliteRemoteSyncResult>();
  const [loading, setLoading] = useState(true);
  const [busyAction, setBusyAction] = useState<'pull' | 'push' | 'status'>();
  const [conflict, setConflict] = useState<{ action: 'pull' | 'push'; message: string }>();
  const [forceOverwrite, setForceOverwrite] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  const runSync = useCallback(async (action: 'status' | 'pull' | 'push', force = false) => {
    setBusyAction(action);
    if (action === 'status') setLoading(true);
    setError('');
    setFeedback('');
    try {
      const res = await api.call('db.sqlite.remoteSync', {
        connectionId: connection.id,
        action,
        ...(force ? { forceOverwrite: true } : {}),
      });
      setStatus(res);
      setConflict(undefined);
      setForceOverwrite(false);
      onSynced?.(res);
      if (action === 'pull') {
        setFeedback('已从远端主机拉取最新 SQLite 快照至本地缓存。');
      } else if (action === 'push') {
        setFeedback('已将本地修改安全推送回远端主机 SQLite 文件。');
      }
    } catch (cause) {
      const code = extractFaultCode(cause);
      const msg = faultText(cause);
      if (code === 'DB_REMOTE_FILE_CONFLICT' && action !== 'status') {
        setConflict({ action, message: msg });
        // Refresh status best-effort to display both hashes
        void api.call('db.sqlite.remoteSync', { connectionId: connection.id, action: 'status' }).then(setStatus).catch(() => {});
      } else {
        setError(msg);
      }
    } finally {
      setBusyAction(undefined);
      setLoading(false);
    }
  }, [api, connection.id, onSynced]);

  useEffect(() => {
    void runSync(initialAction ?? 'status');
  }, [initialAction, runSync]);

  return (
    <Modal
      title={`远端 SQLite SFTP 同步 · ${connection.name}`}
      description="通过 RelayDock SFTP 通道拉取远端 SQLite 文件快照，并在核对 SHA-256 哈希后安全推回。"
      onDismiss={onCancel}
      busy={Boolean(busyAction)}
      className="db-discover-modal"
    >
      <div className="rd-dialog-body">
        <dl className="review-data">
          {host && <div><dt>关联主机</dt><dd><Server size={13} aria-hidden="true" /> {host.name} (<code>{endpoint(host)}</code>)</dd></div>}
          <div><dt>远端文件路径</dt><dd><code>{status?.remotePath || connection.remoteFilePath || '未配置'}</code></dd></div>
          {status && (
            <>
              <div><dt>远端 SHA-256</dt><dd><code>{status.remoteSha256 || '—'}</code></dd></div>
              <div><dt>本地快照 SHA-256</dt><dd><code>{status.localSha256 || '尚未拉取'}</code></dd></div>
              <div>
                <dt>同步状态</dt>
                <dd>
                  <Badge tone={status.localPathReady ? 'good' : 'neutral'}>{status.localPathReady ? '本地快照就绪' : '未拉取'}</Badge>
                  {status.dirty && <Badge tone="warn">本地存在未推送变更</Badge>}
                  {status.syncedAt && <span> · 上次同步 {timeLabel(status.syncedAt, 'date')}</span>}
                </dd>
              </div>
            </>
          )}
        </dl>

        {loading && <p className="rd-loading"><Spinner />正在检查远端 SQLite 文件与哈希状态…</p>}

        {status && (status.hasWal || status.readOnlyRecommended) && (
          <Notice tone="warn">
            <div>
              <strong><AlertTriangle size={14} aria-hidden="true" /> 检测到远端存在活跃 -wal 日志，建议使用只读模式</strong>
              <p>远端进程可能正以 WAL 模式写入此 SQLite 数据库，直接推回覆盖存在事务损坏风险；建议仅拉取快照只读分析。</p>
            </div>
          </Notice>
        )}

        {conflict && (
          <Notice tone="error">
            <div className="db-subform">
              <strong><AlertTriangle size={14} aria-hidden="true" /> 远端文件冲突 (DB_REMOTE_FILE_CONFLICT)</strong>
              <p>{conflict.message}</p>
              {status && (
                <div className="db-conflict-compare">
                  <div><small>本地基准哈希</small><code>{status.localSha256 || '无'}</code></div>
                  <div><small>远端最新哈希</small><code>{status.remoteSha256 || '无'}</code></div>
                </div>
              )}
              <label className="rd-check">
                <input
                  type="checkbox"
                  checked={forceOverwrite}
                  disabled={Boolean(busyAction)}
                  onChange={(e) => setForceOverwrite(e.currentTarget.checked)}
                />
                我已核对双方哈希差异，确认强制覆盖 (forceOverwrite)
              </label>
              <div>
                <button
                  type="button"
                  className="rd-button danger"
                  disabled={!forceOverwrite || Boolean(busyAction)}
                  onClick={() => void runSync(conflict.action, true)}
                >
                  {busyAction && <Spinner />}确认强制{conflict.action === 'push' ? '推送覆盖远端' : '拉取覆盖本地'}
                </button>
              </div>
            </div>
          </Notice>
        )}

        {feedback && <Notice tone="good"><CheckCircle2 size={14} aria-hidden="true" /> {feedback}</Notice>}
        {error && <Notice tone="error">{error}</Notice>}
      </div>

      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={Boolean(busyAction)} onClick={onCancel}>关闭</button>
        <button type="button" className="rd-button" disabled={Boolean(busyAction)} onClick={() => void runSync('status')}>
          <RefreshCw size={14} aria-hidden="true" />刷新状态
        </button>
        <button type="button" className="rd-button primary" disabled={Boolean(busyAction)} onClick={() => void runSync('pull')}>
          {busyAction === 'pull' ? <Spinner /> : <CloudDownload size={14} aria-hidden="true" />}拉取远端快照 (Pull)
        </button>
        <button
          type="button"
          className="rd-button subtle-accent"
          disabled={Boolean(busyAction) || connection.readOnly}
          title={connection.readOnly ? '只读连接禁止推送回远端' : undefined}
          onClick={() => void runSync('push')}
        >
          {busyAction === 'push' ? <Spinner /> : <CloudUpload size={14} aria-hidden="true" />}推送回远端 (Push)
        </button>
      </footer>
    </Modal>
  );
}
