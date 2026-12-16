import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle, Archive, Bookmark, CheckCircle2, CloudDownload, CloudUpload,
  Download, FileCode2, FileSpreadsheet, FolderOpen, HardDrive, Play,
  RefreshCw, RotateCcw, Save, Server, Trash2, Upload,
} from 'lucide-react';
import type {
  Bridge,
  DbBackupFormat,
  DbBackupRecord,
  DbConnection,
  DbDataFileFormat,
  DbImportColumnMapping,
  DbImportInspectFileResult,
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

const WRITE_MODE_LABELS: ReadonlyArray<{ value: DbImportWriteMode; label: string; hint: string }> = [
  { value: 'append', label: '追加写入 (Append)', hint: '保留目标表原有记录，仅追加新行' },
  { value: 'update', label: '按主键更新 (Update)', hint: '根据映射的主键列更新已存在记录' },
  { value: 'upsert', label: '插入或更新 (Upsert)', hint: '存在则更新、不存在则插入' },
  { value: 'delete_insert', label: '先删后插 (Delete + Insert)', hint: '先按主键删除冲突行再写入' },
  { value: 'copy', label: '高速批量导入 (Copy)', hint: '大批量流式写入模式' },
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
  const relationalConns = useMemo(
    () => connections.filter((c) => getEngineMeta(c.engine).isRelational),
    [connections],
  );
  const initialConnId = useMemo(() => {
    const candidate = initialProfile?.targetConnId ?? defaultConnectionId;
    if (candidate && relationalConns.some((c) => c.id === candidate)) return candidate;
    return relationalConns[0]?.id ?? '';
  }, [defaultConnectionId, initialProfile?.targetConnId, relationalConns]);

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [fileToken, setFileToken] = useState('');
  const [pickedName, setPickedName] = useState('');
  const [format, setFormat] = useState<DbDataFileFormat>('csv');
  const [encoding, setEncoding] = useState('UTF-8');
  const [delimiter, setDelimiter] = useState(',');
  const [sheet, setSheet] = useState('');
  const [hasHeader, setHasHeader] = useState(true);
  const [inspectResult, setInspectResult] = useState<DbImportInspectFileResult>();
  const [inspectBusy, setInspectBusy] = useState(false);

  const [targetConnectionId, setTargetConnectionId] = useState(initialConnId);
  const [databaseName, setDatabaseName] = useState(defaultDatabase ?? '');
  const [schemaName, setSchemaName] = useState(defaultSchema ?? '');
  const [existingTables, setExistingTables] = useState<string[]>([]);
  const [createTable, setCreateTable] = useState(!defaultTable);
  const [targetTable, setTargetTable] = useState(defaultTable ?? '');
  const [mappings, setMappings] = useState<DbImportColumnMapping[]>([]);

  const [writeMode, setWriteMode] = useState<DbImportWriteMode>('append');
  const [batchSize, setBatchSize] = useState(1000);
  const [continueOnError, setContinueOnError] = useState(false);
  const [truncateFirst, setTruncateFirst] = useState(false);

  const [profiles, setProfiles] = useState<DbProfile[]>([]);
  const [selectedProfileId, setSelectedProfileId] = useState(initialProfile?.id ?? '');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');
  const [validation, setValidation] = useState<{ ok: boolean; summary: string; warnings?: string[]; destructive?: boolean }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const selectedConn = relationalConns.find((c) => c.id === targetConnectionId);

  const applyProfileJson = useCallback((prof: DbProfile) => {
    try {
      const parsed = JSON.parse(prof.specJson) as Partial<{
        format: DbDataFileFormat;
        encoding: string;
        delimiter: string;
        sheet: string;
        hasHeader: boolean;
        databaseName: string;
        schemaName: string;
        createTable: boolean;
        targetTable: string;
        writeMode: DbImportWriteMode;
        batchSize: number;
        continueOnError: boolean;
        truncateFirst: boolean;
        columnMappings: DbImportColumnMapping[];
      }>;
      if (prof.targetConnId && relationalConns.some((c) => c.id === prof.targetConnId)) {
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
      if (parsed.databaseName !== undefined) setDatabaseName(parsed.databaseName);
      if (parsed.schemaName !== undefined) setSchemaName(parsed.schemaName);
      if (parsed.createTable !== undefined) setCreateTable(parsed.createTable);
      if (parsed.targetTable !== undefined) setTargetTable(parsed.targetTable);
      if (parsed.writeMode) setWriteMode(parsed.writeMode);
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
  }, [relationalConns]);

  useEffect(() => {
    let live = true;
    api.call('db.profile.list', { kind: 'import' })
      .then((res) => { if (live) setProfiles(res.profiles ?? []); })
      .catch(() => {});
    if (initialProfile) applyProfileJson(initialProfile);
    return () => { live = false; };
  }, [api, applyProfileJson, initialProfile]);

  useEffect(() => {
    if (!targetConnectionId) return;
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
    opts?: { fmt?: DbDataFileFormat; enc?: string; delim?: string; sh?: string; header?: boolean },
  ) => {
    if (!token) return;
    setInspectBusy(true);
    setError('');
    try {
      const res = await api.call('db.import.inspectFile', {
        fileToken: token,
        ...(opts?.fmt ? { format: opts.fmt } : {}),
        ...(opts?.enc ? { encoding: opts.enc } : {}),
        ...(opts?.delim ? { delimiter: opts.delim } : {}),
        ...(opts?.sh ? { sheet: opts.sh } : {}),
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
  }, [api, hasHeader]);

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
      if (!targetTable.trim()) {
        const stem = picked.name.replace(/\.[^.]+$/, '').replace(/[^A-Za-z0-9_]+/g, '_');
        if (stem) setTargetTable(stem);
      }
      const guessedFormat = (IMPORT_DATA_FORMATS as readonly string[]).includes(ext) ? (ext as DbDataFileFormat) : undefined;
      await inspectPickedFile(picked.token, {
        fmt: guessedFormat,
        delim: guessedFormat === 'tsv' ? '\t' : undefined,
        header: hasHeader,
      });
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function buildImportSpec(): DbJobSpec {
    const activeMappings = mappings.filter((m) => !m.skip && m.targetColumn.trim());
    return {
      kind: 'import',
      requestKey: requestKey(),
      ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
      targetConnectionId,
      ...(databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
      ...(schemaName.trim() ? { schemaName: schemaName.trim() } : {}),
      sourceToken: fileToken,
      executionLocation: 'local',
      continueOnError,
      importOptions: {
        format,
        ...(encoding.trim() ? { encoding: encoding.trim() } : {}),
        ...(DB_DATA_FORMAT_META[format].supportsDelimiter && delimiter ? { delimiter } : {}),
        ...(sheet.trim() ? { sheet: sheet.trim() } : {}),
        hasHeader,
        createTable,
        ...(targetTable.trim() ? { targetTable: targetTable.trim() } : {}),
        ...(schemaName.trim() ? { targetSchema: schemaName.trim() } : {}),
        ...(activeMappings.length > 0 ? { columnMappings: activeMappings } : {}),
        writeMode,
        batchSize: Math.max(1, Math.min(100000, batchSize || 1000)),
        continueOnError,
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
      const specJson = JSON.stringify({
        format,
        encoding,
        delimiter,
        sheet,
        hasHeader,
        databaseName,
        schemaName,
        createTable,
        targetTable,
        writeMode,
        batchSize,
        continueOnError,
        truncateFirst,
        columnMappings: mappings,
      });
      const res = await api.call('db.profile.save', {
        profile: {
          ...(selectedProfileId ? { id: selectedProfileId } : {}),
          kind: 'import',
          name: profileName.trim(),
          description: `${format.toUpperCase()} → ${targetTable || '目标表'} (${writeMode})`,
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

  return (
    <Modal
      title="数据导入向导"
      description="支持 CSV / TSV / TXT / Excel (.xlsx) / JSON / NDJSON / XML / HTML 解析预览、字段映射、5 种写入模式与方案保存（SQL 脚本请使用「运行 SQL 文件」）。"
      onDismiss={onCancel}
      busy={busy}
      className="db-wizard-modal"
    >
      <div className="rd-dialog-body">
        <div className="db-wizard-steps" role="tablist" aria-label="导入向导步骤">
          {([
            [1, '1. 文件与解析预览'],
            [2, '2. 目标表与列映射'],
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
                <span>{pickedName || '支持 CSV / TSV / TXT / XLSX / JSON / NDJSON / XML / HTML（.sql 脚本请用「运行 SQL 文件」）'}</span>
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
                      if (fileToken) void inspectPickedFile(fileToken, { fmt: nextFmt, enc: encoding, delim: nextDelim, header: hasHeader });
                    }}
                  >
                    {IMPORT_DATA_FORMATS.map((fmt) => (
                      <option key={fmt} value={fmt}>{DB_DATA_FORMAT_META[fmt].label}</option>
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
                {DB_DATA_FORMAT_META[format].supportsDelimiter && (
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
                      if (fileToken) void inspectPickedFile(fileToken, { fmt: format, enc: encoding, delim: delimiter, sh: sheet, header: next });
                    }}
                  />
                  首行作为字段列名
                </label>
                {fileToken && (
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={inspectBusy}
                    onClick={() => void inspectPickedFile(fileToken, { fmt: format, enc: encoding, delim: delimiter, sh: sheet, header: hasHeader })}
                  >
                    <RefreshCw size={12} aria-hidden="true" />重新探测预览
                  </button>
                )}
              </div>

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
                  <select aria-label="导入目标连接" value={targetConnectionId} disabled={busy || relationalConns.length === 0} onChange={(e) => setTargetConnectionId(e.currentTarget.value)}>
                    {relationalConns.length === 0 && (
                      <option value="">暂无可用关系型连接（MongoDB 请使用专属工作台）</option>
                    )}
                    {relationalConns.map((c) => (
                      <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                    ))}
                  </select>
                </label>
                <label>
                  目标数据库（可选）
                  <input value={databaseName} placeholder={selectedConn?.databaseName || '使用默认库'} disabled={busy} onChange={(e) => setDatabaseName(e.currentTarget.value)} />
                </label>
                <label>
                  目标 Schema（可选）
                  <input value={schemaName} placeholder="如 public / dbo" disabled={busy} onChange={(e) => setSchemaName(e.currentTarget.value)} />
                </label>
                <label className="rd-check db-align-end">
                  <input type="checkbox" checked={createTable} disabled={busy} onChange={(e) => setCreateTable(e.currentTarget.checked)} />
                  不存在时自动建表 (Create Table)
                </label>
              </div>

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

              {mappings.length > 0 ? (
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
              )}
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
                  <input type="checkbox" checked={continueOnError} disabled={busy} onChange={(e) => setContinueOnError(e.currentTarget.checked)} />
                  遇单行错误继续导入后续记录
                </label>
                <label className="rd-check">
                  <input type="checkbox" checked={truncateFirst} disabled={busy} onChange={(e) => setTruncateFirst(e.currentTarget.checked)} />
                  导入前清空目标表 (TRUNCATE)
                </label>
              </div>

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
  const exportableConns = useMemo(
    () => connections.filter((c) => getEngineMeta(c.engine).isRelational),
    [connections],
  );
  const initialExportConnId = useMemo(() => {
    const candidate = initialProfile?.sourceConnId ?? defaultConnectionId;
    if (candidate && exportableConns.some((c) => c.id === candidate)) return candidate;
    return exportableConns[0]?.id ?? '';
  }, [defaultConnectionId, exportableConns, initialProfile?.sourceConnId]);

  const [sourceConnectionId, setSourceConnectionId] = useState(initialExportConnId);
  const [databaseName, setDatabaseName] = useState(defaultDatabase ?? '');
  const [schemaName, setSchemaName] = useState(defaultSchema ?? '');
  const [availableTables, setAvailableTables] = useState<string[]>([]);
  const [selectedTables, setSelectedTables] = useState<string[]>(defaultTable ? [defaultTable] : []);
  const [whereClause, setWhereClause] = useState('');
  const [format, setFormat] = useState<DbDataFileFormat>('csv');
  const [encoding, setEncoding] = useState('UTF-8');
  const [delimiter, setDelimiter] = useState(',');
  const [sheet, setSheet] = useState('Sheet1');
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

  const selectedConn = exportableConns.find((c) => c.id === sourceConnectionId);

  const applyProfile = useCallback((prof: DbProfile) => {
    try {
      const parsed = JSON.parse(prof.specJson) as Partial<{
        databaseName: string;
        schemaName: string;
        tables: string[];
        whereClause: string;
        format: DbDataFileFormat;
        encoding: string;
        delimiter: string;
        sheet: string;
        includeHeader: boolean;
        prettyJson: boolean;
        extendedInsert: boolean;
        includeDdl: boolean;
        nullRepresentation: string;
      }>;
      if (prof.sourceConnId && exportableConns.some((c) => c.id === prof.sourceConnId)) {
        setSourceConnectionId(prof.sourceConnId);
      }
      if (parsed.databaseName !== undefined) setDatabaseName(parsed.databaseName);
      if (parsed.schemaName !== undefined) setSchemaName(parsed.schemaName);
      if (parsed.tables) setSelectedTables(parsed.tables);
      if (parsed.whereClause !== undefined) setWhereClause(parsed.whereClause);
      if (parsed.format) setFormat(parsed.format);
      if (parsed.encoding) setEncoding(parsed.encoding);
      if (parsed.delimiter !== undefined) setDelimiter(parsed.delimiter);
      if (parsed.sheet) setSheet(parsed.sheet);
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
  }, [exportableConns]);

  useEffect(() => {
    let live = true;
    api.call('db.profile.list', { kind: 'export' })
      .then((res) => { if (live) setProfiles(res.profiles ?? []); })
      .catch(() => {});
    if (initialProfile) applyProfile(initialProfile);
    return () => { live = false; };
  }, [api, applyProfile, initialProfile]);

  useEffect(() => {
    if (!sourceConnectionId) return;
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
      const ext = DB_DATA_FORMAT_META[format].ext;
      const stem = selectedTables[0] || databaseName || selectedConn?.name || 'export';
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
    return {
      kind: 'export',
      requestKey: requestKey(),
      ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
      sourceConnectionId,
      ...(databaseName.trim() ? { databaseName: databaseName.trim() } : {}),
      ...(schemaName.trim() ? { schemaName: schemaName.trim() } : {}),
      ...(selectedTables.length > 0 ? { objects: selectedTables } : {}),
      outputToken,
      executionLocation: 'local',
      exportOptions: {
        format,
        ...(encoding.trim() ? { encoding: encoding.trim() } : {}),
        ...(DB_DATA_FORMAT_META[format].supportsDelimiter && delimiter ? { delimiter } : {}),
        ...(format === 'xlsx' && sheet.trim() ? { sheet: sheet.trim() } : {}),
        includeHeader,
        prettyJson,
        extendedInsert,
        includeDdl,
        ...(selectedTables.length > 0 ? { tables: selectedTables } : {}),
        ...(whereClause.trim() ? { whereClause: whereClause.trim() } : {}),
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
      const res = await api.call('db.profile.save', {
        profile: {
          ...(selectedProfileId ? { id: selectedProfileId } : {}),
          kind: 'export',
          name: profileName.trim(),
          description: `${selectedTables.join(', ') || databaseName || '全库'} → ${format.toUpperCase()}`,
          ...(sourceConnectionId ? { sourceConnId: sourceConnectionId } : {}),
          specJson: JSON.stringify({
            databaseName, schemaName, tables: selectedTables, whereClause, format, encoding, delimiter, sheet,
            includeHeader, prettyJson, extendedInsert, includeDdl, nullRepresentation,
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
      description="支持 CSV / TSV / TXT / Excel (.xlsx) / JSON / NDJSON / XML / HTML / SQL 多格式流式导出与方案复用。"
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
              <select aria-label="导出源连接" value={sourceConnectionId} disabled={busy || exportableConns.length === 0} onChange={(e) => setSourceConnectionId(e.currentTarget.value)}>
                {exportableConns.length === 0 && (
                  <option value="">暂无可用关系型连接（MongoDB 请使用专属工作台与远端备份）</option>
                )}
                {exportableConns.map((c) => (
                  <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
                ))}
              </select>
            </label>
            <label>
              源数据库（可选）
              <input value={databaseName} placeholder={selectedConn?.databaseName || '默认库'} disabled={busy} onChange={(e) => setDatabaseName(e.currentTarget.value)} />
            </label>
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
                  <option key={fmt} value={fmt}>{DB_DATA_FORMAT_META[fmt].label}</option>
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

          <div className="rd-fields">
            {DB_DATA_FORMAT_META[format].supportsDelimiter && (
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
            {format === 'xlsx' && (
              <label>
                工作表名 (Sheet)
                <input value={sheet} disabled={busy} onChange={(e) => setSheet(e.currentTarget.value)} />
              </label>
            )}
            <label>
              WHERE 筛选条件（可选）
              <input value={whereClause} placeholder="如 status = 'active'" disabled={busy} onChange={(e) => setWhereClause(e.currentTarget.value)} />
            </label>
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
  const [compress, setCompress] = useState(false);
  const [singleTransaction, setSingleTransaction] = useState(true);
  const [useNativeTool, setUseNativeTool] = useState(false);
  const [comment, setComment] = useState('');
  const [executionLocation, setExecutionLocation] = useState<'local' | 'remote_host'>('local');
  const [remoteHostId, setRemoteHostId] = useState(hosts[0]?.id ?? '');
  const [remotePath, setRemotePath] = useState('');
  const [overwriteConfirmed, setOverwriteConfirmed] = useState(false);
  const [backupOutputToken, setBackupOutputToken] = useState('');
  const [backupPickedName, setBackupPickedName] = useState('');
  const [profileName, setProfileName] = useState(initialProfile?.name ?? '');

  // Restore fields
  const [backups, setBackups] = useState<DbBackupRecord[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [selectedBackupId, setSelectedBackupId] = useState(initialBackupId ?? '');
  const [restoreSourceToken, setRestoreSourceToken] = useState('');
  const [restorePickedName, setRestorePickedName] = useState('');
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
        compress: boolean;
        singleTransaction: boolean;
        useNativeTool: boolean;
        executionLocation: 'local' | 'remote_host';
        remoteHostId: string;
        remotePath: string;
        comment: string;
      }>;
      if (parsed.databaseName !== undefined) setDatabaseName(parsed.databaseName);
      if (parsed.format) setFormat(parsed.format);
      if (parsed.includeData !== undefined) setIncludeData(parsed.includeData);
      if (parsed.compress !== undefined) setCompress(parsed.compress);
      if (parsed.singleTransaction !== undefined) setSingleTransaction(parsed.singleTransaction);
      if (parsed.useNativeTool !== undefined) setUseNativeTool(parsed.useNativeTool);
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

  async function pickRestoreFile() {
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbRestoreFile' });
      if (picked) {
        setRestoreSourceToken(picked.token);
        setRestorePickedName(picked.name);
        setSelectedBackupId('');
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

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

  function buildBackupSpec(): DbJobSpec {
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
        compress,
        singleTransaction,
        useNativeTool: executionLocation === 'remote_host' ? true : useNativeTool,
        ...(comment.trim() ? { comment: comment.trim() } : {}),
      },
      confirmed: true,
    };
  }

  function buildRestoreSpec(): DbJobSpec {
    const effectiveMode: 'execute' | 'extract_sql' = selectedRemoteBackup ? 'execute' : restoreMode;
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
      await api.call('db.profile.save', {
        profile: {
          kind: 'backup',
          name: profileName.trim(),
          description: `${selectedConn?.name ?? ''} · ${format} (${executionLocation === 'remote_host' ? '远端原生加速' : '本机'})`,
          sourceConnId: connectionId,
          specJson: JSON.stringify({
            databaseName, format, includeData, compress, singleTransaction,
            useNativeTool, executionLocation, remoteHostId, remotePath, comment,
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

  return (
    <Modal
      title="逻辑备份与还原"
      description="支持本机快照与远端主机原生加速备份，提供直接执行还原与从备份提取 SQL 双模式。"
      onDismiss={onCancel}
      busy={busy}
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
            <select aria-label="备份连接" value={connectionId} disabled={busy} onChange={(e) => { setConnectionId(e.currentTarget.value); setValidation(undefined); }}>
              {connections.map((c) => (
                <option key={c.id} value={c.id}>{c.name} ({getEngineMeta(c.engine).shortLabel})</option>
              ))}
            </select>
          </label>
          <label>
            目标数据库（可选）
            <input value={databaseName} placeholder={selectedConn?.databaseName || '默认库'} disabled={busy} onChange={(e) => setDatabaseName(e.currentTarget.value)} />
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
                  <Upload size={12} aria-hidden="true" />选择本地备份文件…
                </button>
              </div>
            </div>

            {restorePickedName && (
              <Notice tone="info">已选择外部本地备份文件：<code>{restorePickedName}</code></Notice>
            )}

            {loadingBackups ? (
              <p className="rd-loading"><Spinner />正在读取备份快照列表…</p>
            ) : backups.length === 0 ? (
              <EmptyState icon={<Archive size={18} />} title="暂无已记录快照">
                可切换到「新建逻辑快照备份」创建备份，或点击上方「选择本地备份文件…」还原外部文件。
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
                <label className="rd-check">
                  <input type="checkbox" checked={Boolean(selectedRemoteBackup) || restoreNative} disabled={busy || Boolean(selectedRemoteBackup)} onChange={(e) => setRestoreNative(e.currentTarget.checked)} />
                  使用原生工具还原
                </label>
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
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>取消</button>
        <button type="button" className="rd-button" disabled={busy} onClick={() => void runSubmit(true)}>
          <FileCode2 size={14} aria-hidden="true" />预检
        </button>
        <button
          type="button"
          className={`rd-button ${tab === 'restore' && restoreMode === 'execute' ? 'danger' : 'primary'}`}
          disabled={busy}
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
