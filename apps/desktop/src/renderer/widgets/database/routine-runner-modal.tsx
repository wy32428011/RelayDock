import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import {
  AlertTriangle, Check, Copy, Play, Plus, RefreshCw, Terminal, Trash2,
} from 'lucide-react';
import type {
  Bridge,
  DbCellValue,
  DbConnection,
  DbRoutineExecuteArg,
  DbRoutineExecuteResult,
  DbRoutineParam,
  DbSessionSummary,
} from '@relaydock/protocol';
import { extractFaultCode, faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import { cellDisplaySummary, getEngineMeta } from './utils';

export interface DbRoutineRunnerModalProps {
  api: Bridge;
  connection: DbConnection;
  session?: DbSessionSummary;
  database?: string;
  schema?: string;
  kind: 'function' | 'procedure';
  name: string;
  params?: DbRoutineParam[];
  onEnsureSession: (connectionId?: string, database?: string) => Promise<DbSessionSummary>;
  onSessionChange: (session: DbSessionSummary) => void;
  onClose: () => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface RunnerParamRow {
  uid: string;
  name: string;
  mode: 'IN' | 'OUT' | 'INOUT';
  type: string;
  value: string;
  isNull: boolean;
  adHoc?: boolean;
}

let runnerParamSeq = 1;

function toParamRow(param: DbRoutineParam, adHoc = false): RunnerParamRow {
  const mode = param.mode === 'OUT' || param.mode === 'INOUT' ? param.mode : 'IN';
  return {
    uid: `rp-${runnerParamSeq++}`,
    name: param.name,
    mode,
    type: param.type ?? '',
    value: param.defaultValue ?? '',
    isNull: false,
    adHoc,
  };
}

function coerceRoutineArgValue(raw: string, sqlType?: string): DbCellValue {
  const typeLower = (sqlType ?? '').trim().toLowerCase();
  const trimmed = raw.trim();
  if (/^(bool|boolean|bit)\b/.test(typeLower)) {
    if (trimmed.toLowerCase() === 'true' || trimmed === '1') return true;
    if (trimmed.toLowerCase() === 'false' || trimmed === '0') return false;
  }
  if (
    /^(tinyint|smallint|mediumint|int|integer|bigint|int2|int4|int8|serial|bigserial|float|double|real|decimal|numeric|number|money|smallmoney)\b/.test(typeLower)
    && trimmed !== ''
    && /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    const num = Number(trimmed);
    if (Number.isFinite(num)) return num;
  }
  return raw;
}

function modeBadgeTone(mode: 'IN' | 'OUT' | 'INOUT'): 'info' | 'warn' | 'good' {
  if (mode === 'OUT') return 'good';
  if (mode === 'INOUT') return 'warn';
  return 'info';
}

export function DbRoutineRunnerModal({
  api,
  connection,
  session,
  database,
  schema,
  kind,
  name,
  params,
  onEnsureSession,
  onSessionChange,
  onClose,
  onLog,
}: DbRoutineRunnerModalProps): ReactElement {
  const kindLabel = kind === 'function' ? '函数' : '存储过程';
  const [activeSession, setActiveSession] = useState<DbSessionSummary | undefined>(session);
  const [paramRows, setParamRows] = useState<RunnerParamRow[]>(() => (params ? params.map((p) => toParamRow(p)) : []));
  const [loadingParams, setLoadingParams] = useState(params === undefined);
  const [executing, setExecuting] = useState(false);
  const [error, setError] = useState('');
  const [confirmPrompt, setConfirmPrompt] = useState('');
  const [result, setResult] = useState<DbRoutineExecuteResult>();
  const [activeResultSetIdx, setActiveResultSetIdx] = useState(0);
  const [copiedSql, setCopiedSql] = useState(false);
  const [copiedReturn, setCopiedReturn] = useState(false);

  const activeSessionRef = useRef<DbSessionSummary | undefined>(activeSession);
  activeSessionRef.current = activeSession;
  const onEnsureSessionRef = useRef(onEnsureSession);
  onEnsureSessionRef.current = onEnsureSession;
  const onSessionChangeRef = useRef(onSessionChange);
  onSessionChangeRef.current = onSessionChange;
  const loadedRoutineKeyRef = useRef('');

  useEffect(() => {
    if (session) {
      activeSessionRef.current = session;
      setActiveSession(session);
    }
  }, [session]);

  const ensureCurrentSession = useCallback(async (): Promise<DbSessionSummary> => {
    if (activeSessionRef.current) return activeSessionRef.current;
    const ensured = await onEnsureSessionRef.current(connection.id, database);
    activeSessionRef.current = ensured;
    setActiveSession(ensured);
    onSessionChangeRef.current(ensured);
    return ensured;
  }, [connection.id, database]);

  const loadRoutineParams = useCallback(async () => {
    setLoadingParams(true);
    setError('');
    try {
      const sess = await ensureCurrentSession();
      const info = await api.call('db.meta.inspectObject', {
        connectionId: connection.id,
        sessionId: sess.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        kind,
        name,
      });
      const fetched = info.routine?.params ?? [];
      setParamRows(fetched.map((p) => toParamRow(p)));
    } catch (cause) {
      setError(`读取${kindLabel}参数定义失败：${faultText(cause)}`);
    } finally {
      setLoadingParams(false);
    }
  }, [api, connection.id, database, ensureCurrentSession, kind, kindLabel, name, schema]);

  useEffect(() => {
    if (params !== undefined) {
      setParamRows(params.map((p) => toParamRow(p)));
      setLoadingParams(false);
      return;
    }
    const targetKey = `${connection.id}|${database ?? ''}|${schema ?? ''}|${kind}|${name}`;
    if (loadedRoutineKeyRef.current === targetKey) return;
    loadedRoutineKeyRef.current = targetKey;
    void loadRoutineParams();
  }, [connection.id, database, kind, loadRoutineParams, name, params, schema]);

  const readOnly = Boolean(connection.readOnly || activeSession?.readOnly);

  const outParamEntries = useMemo(
    () => (result?.outParams ? Object.entries(result.outParams) : []),
    [result],
  );

  const activeResultSet = useMemo(() => {
    if (!result?.resultSets?.length) return undefined;
    return result.resultSets[activeResultSetIdx] ?? result.resultSets[0];
  }, [activeResultSetIdx, result]);

  const executeRoutine = useCallback(async (confirmed = false) => {
    setExecuting(true);
    setError('');
    if (confirmed) setConfirmPrompt('');
    try {
      const sess = await ensureCurrentSession();
      const args: DbRoutineExecuteArg[] = paramRows.map((row, idx) => {
        const cleanName = row.name.trim() || `arg_${idx + 1}`;
        const cleanType = row.type.trim();
        if (row.mode === 'OUT') {
          return {
            name: cleanName,
            mode: 'OUT',
            ...(cleanType ? { type: cleanType } : {}),
          };
        }
        return {
          name: cleanName,
          mode: row.mode,
          ...(cleanType ? { type: cleanType } : {}),
          ...(row.isNull
            ? { isNull: true, value: null }
            : { isNull: false, value: coerceRoutineArgValue(row.value, cleanType) }),
        };
      });

      const res = await api.call('db.routine.execute', {
        sessionId: sess.sessionId,
        ...(database ? { database } : {}),
        ...(schema ? { schema } : {}),
        kind,
        name,
        args,
        ...(confirmed ? { confirmed: true } : {}),
      });
      setResult(res);
      setActiveResultSetIdx(0);
      setConfirmPrompt('');
      onLog?.(
        'success',
        `${kindLabel}执行器`,
        `${name} 执行成功（耗时 ${res.elapsedMs} ms${res.resultSets.length > 0 ? `，返回 ${res.resultSets.length} 个结果集` : ''}）。`,
      );
    } catch (cause) {
      const code = extractFaultCode(cause);
      const msg = faultText(cause);
      if (!confirmed && (code === 'DB_CONFIRM_REQUIRED' || code === 'DB_CONFIRMATION_REQUIRED')) {
        setConfirmPrompt(msg || `执行${kindLabel}「${name}」触发安全护栏，请确认后继续执行。`);
      } else {
        setError(msg);
        onLog?.('error', `${kindLabel}执行器`, `${name} 执行失败：${msg}`);
      }
    } finally {
      setExecuting(false);
    }
  }, [api, database, ensureCurrentSession, kind, kindLabel, name, onLog, paramRows, schema]);

  function updateRow(uid: string, patch: Partial<RunnerParamRow>) {
    setParamRows((prev) => prev.map((row) => (row.uid === uid ? { ...row, ...patch } : row)));
  }

  function addAdHocParam() {
    setParamRows((prev) => [
      ...prev,
      toParamRow({ name: `p_${prev.length + 1}`, mode: 'IN', type: 'VARCHAR' }, true),
    ]);
  }

  function removeRow(uid: string) {
    setParamRows((prev) => prev.filter((row) => row.uid !== uid));
  }

  const qualifiedName = [database, schema, name].filter(Boolean).join('.');

  return (
    <Modal
      title={`运行${kindLabel} · ${name}`}
      description={`配置参数并调用 ${getEngineMeta(connection.engine).label} ${kindLabel} ${qualifiedName}。`}
      onDismiss={onClose}
      busy={executing}
      className="db-wizard-modal db-routine-runner"
    >
      <div
        className="rd-dialog-body db-routine-runner"
        style={{ display: 'grid', gap: 12, maxHeight: '72vh', overflow: 'auto' }}
      >
        <div
          className="db-toolbar-group"
          style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
        >
          <div className="db-toolbar-group" style={{ gap: 6, flexWrap: 'wrap' }}>
            <Badge tone="info">{getEngineMeta(connection.engine).shortLabel}</Badge>
            <Badge tone="neutral">{kindLabel}</Badge>
            {database && <span className="db-muted-chip">{database}{schema ? `.${schema}` : ''}</span>}
            {readOnly && <Badge tone="warn">只读会话</Badge>}
          </div>
          <div className="db-toolbar-group" style={{ gap: 6 }}>
            <button
              type="button"
              className="db-tb-btn"
              disabled={loadingParams || executing}
              onClick={() => void loadRoutineParams()}
            >
              {loadingParams ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}
              <span>重新加载参数</span>
            </button>
            <button
              type="button"
              className="db-tb-btn"
              disabled={loadingParams || executing}
              onClick={addAdHocParam}
            >
              <Plus size={12} aria-hidden="true" />
              <span>添加临时参数</span>
            </button>
          </div>
        </div>

        {readOnly && kind === 'procedure' && (
          <Notice tone="warn">当前连接处于只读模式，后端安全护栏会拦截可能产生写入副作用的存储过程执行。</Notice>
        )}
        {error && <Notice tone="error">{error}</Notice>}

        {confirmPrompt && (
          <div
            role="alertdialog"
            aria-label="危险执行确认"
            style={{
              display: 'grid',
              gap: 8,
              padding: 10,
              borderRadius: 8,
              border: '1px solid var(--warn)',
              background: 'color-mix(in srgb, var(--warn) 10%, var(--surface))',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 600 }}>
              <AlertTriangle size={15} aria-hidden="true" />
              <span>危险操作二次确认</span>
            </div>
            <p style={{ margin: 0, fontSize: '0.82rem' }}>{confirmPrompt}</p>
            <div className="db-toolbar-group" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button
                type="button"
                className="rd-button"
                disabled={executing}
                onClick={() => setConfirmPrompt('')}
              >
                取消
              </button>
              <button
                type="button"
                className="rd-button primary"
                disabled={executing}
                onClick={() => void executeRoutine(true)}
              >
                {executing ? <Spinner /> : <Play size={13} aria-hidden="true" />}确认执行
              </button>
            </div>
          </div>
        )}

        {/* Parameter Inputs Section */}
        <section
          aria-label="例程参数配置"
          style={{
            display: 'grid',
            gap: 8,
            padding: 10,
            borderRadius: 8,
            border: '1px solid var(--line)',
            background: 'var(--chrome)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <strong style={{ fontSize: '0.84rem' }}>参数列表 ({paramRows.length})</strong>
            <span style={{ fontSize: '0.75rem', color: 'var(--muted)' }}>
              IN / INOUT 支持传入值或勾选 NULL；OUT 参数由服务端执行后回显
            </span>
          </div>

          {loadingParams ? (
            <p className="rd-loading"><Spinner />正在读取{kindLabel}参数定义…</p>
          ) : paramRows.length === 0 ? (
            <p className="db-muted-pad" style={{ margin: 0 }}>
              当前{kindLabel}未声明参数，可直接点击「执行」，或按需添加临时调用参数。
            </p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="db-mini-table db-designer-table">
                <thead>
                  <tr>
                    <th>参数名</th>
                    <th>方向</th>
                    <th>数据类型</th>
                    <th>输入值</th>
                    <th>NULL</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {paramRows.map((row, idx) => (
                    <tr key={row.uid}>
                      <td>
                        {row.adHoc ? (
                          <input
                            aria-label={`临时参数名 ${idx + 1}`}
                            value={row.name}
                            disabled={executing}
                            onChange={(e) => updateRow(row.uid, { name: e.currentTarget.value })}
                          />
                        ) : (
                          <code>{row.name}</code>
                        )}
                      </td>
                      <td>
                        {row.adHoc ? (
                          <select
                            aria-label={`临时参数方向 ${idx + 1}`}
                            value={row.mode}
                            disabled={executing}
                            onChange={(e) => updateRow(row.uid, { mode: e.currentTarget.value as 'IN' | 'OUT' | 'INOUT' })}
                          >
                            <option value="IN">IN</option>
                            <option value="INOUT">INOUT</option>
                            <option value="OUT">OUT</option>
                          </select>
                        ) : (
                          <Badge tone={modeBadgeTone(row.mode)}>{row.mode}</Badge>
                        )}
                      </td>
                      <td>
                        {row.adHoc ? (
                          <input
                            aria-label={`临时参数类型 ${idx + 1}`}
                            value={row.type}
                            disabled={executing}
                            placeholder="VARCHAR"
                            onChange={(e) => updateRow(row.uid, { type: e.currentTarget.value })}
                          />
                        ) : (
                          <Badge tone="neutral">{row.type || 'ANY'}</Badge>
                        )}
                      </td>
                      <td>
                        {row.mode === 'OUT' ? (
                          <span style={{ fontSize: '0.76rem', color: 'var(--muted)' }}>
                            输出参数（执行后回显）
                          </span>
                        ) : (
                          <input
                            aria-label={`参数 ${row.name} 值`}
                            value={row.value}
                            disabled={executing || row.isNull}
                            placeholder={row.isNull ? 'NULL' : `输入 ${row.type || '值'}`}
                            onChange={(e) => updateRow(row.uid, { value: e.currentTarget.value })}
                          />
                        )}
                      </td>
                      <td style={{ textAlign: 'center' }}>
                        {row.mode === 'OUT' ? (
                          <span style={{ color: 'var(--quiet)' }}>—</span>
                        ) : (
                          <input
                            type="checkbox"
                            aria-label={`参数 ${row.name} 置为 NULL`}
                            checked={row.isNull}
                            disabled={executing}
                            onChange={(e) => updateRow(row.uid, { isNull: e.currentTarget.checked })}
                          />
                        )}
                      </td>
                      <td>
                        {row.adHoc ? (
                          <button
                            type="button"
                            className="db-icon-btn"
                            aria-label={`移除参数 ${row.name}`}
                            disabled={executing}
                            onClick={() => removeRow(row.uid)}
                          >
                            <Trash2 size={12} aria-hidden="true" />
                          </button>
                        ) : (
                          <span style={{ color: 'var(--quiet)', fontSize: '0.74rem' }}>声明</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>

        {/* Execution Results Section */}
        {result && (
          <section
            className="db-routine-results"
            aria-label="例程执行结果"
            style={{
              display: 'grid',
              gap: 10,
              padding: 10,
              borderRadius: 8,
              border: '1px solid var(--line)',
              background: 'var(--surface)',
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <strong style={{ fontSize: '0.84rem' }}>执行结果</strong>
              <div className="db-toolbar-group" style={{ gap: 6, flexWrap: 'wrap' }}>
                <Badge tone="good">耗时 {result.elapsedMs} ms</Badge>
                {result.affectedRows !== undefined && (
                  <Badge tone="info">影响行数 {result.affectedRows}</Badge>
                )}
                <Badge tone="neutral">结果集 {result.resultSets.length}</Badge>
              </div>
            </div>

            {result.warnings && result.warnings.length > 0 && (
              <Notice tone="warn">{result.warnings.join('；')}</Notice>
            )}

            {/* Return Value Card */}
            {result.returnValue !== undefined && (
              <div
                aria-label="返回值卡片"
                style={{
                  display: 'grid',
                  gap: 6,
                  padding: '8px 10px',
                  borderRadius: 6,
                  border: '1px solid var(--accent-line, var(--line))',
                  background: 'var(--chrome)',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <strong style={{ fontSize: '0.78rem', color: 'var(--accent)' }}>返回值 (RETURN)</strong>
                  <button
                    type="button"
                    className="db-tb-btn"
                    onClick={() => {
                      const val = result.returnValue;
                      const text = val === undefined || val === null ? 'NULL' : cellDisplaySummary(val);
                      void writeClipboardText(api, text)
                        .then(() => { setCopiedReturn(true); window.setTimeout(() => setCopiedReturn(false), 1500); });
                    }}
                  >
                    {copiedReturn ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    <span>{copiedReturn ? '已复制' : '复制返回值'}</span>
                  </button>
                </div>
                <pre
                  style={{
                    margin: 0,
                    fontFamily: 'var(--mono)',
                    fontSize: '0.82rem',
                    whiteSpace: 'pre-wrap',
                    wordBreak: 'break-all',
                    color: result.returnValue === null ? 'var(--quiet)' : 'var(--text)',
                  }}
                >
                  {result.returnValue === null ? 'NULL' : cellDisplaySummary(result.returnValue)}
                </pre>
              </div>
            )}

            {/* OUT / INOUT Params Table */}
            {outParamEntries.length > 0 && (
              <div style={{ display: 'grid', gap: 6 }}>
                <strong style={{ fontSize: '0.8rem' }}>输出参数 (OUT / INOUT)</strong>
                <div style={{ overflowX: 'auto' }}>
                  <table className="db-mini-table" aria-label="输出参数结果表">
                    <thead>
                      <tr>
                        <th>参数名</th>
                        <th>输出值</th>
                      </tr>
                    </thead>
                    <tbody>
                      {outParamEntries.map(([paramName, paramValue]) => (
                        <tr key={paramName}>
                          <td><code>{paramName}</code></td>
                          <td
                            style={{
                              fontFamily: 'var(--mono)',
                              fontStyle: paramValue === null ? 'italic' : 'normal',
                              color: paramValue === null ? 'var(--quiet)' : 'var(--text)',
                            }}
                          >
                            {paramValue === null ? 'NULL' : cellDisplaySummary(paramValue)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Multi Result Sets Tabs */}
            {result.resultSets.length > 0 && (
              <div style={{ display: 'grid', gap: 6 }}>
                <div
                  className="db-designer-subtabs"
                  role="tablist"
                  aria-label="结果集标签页"
                  style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}
                >
                  {result.resultSets.map((rs, idx) => (
                    <button
                      key={idx}
                      type="button"
                      role="tab"
                      aria-selected={activeResultSetIdx === idx}
                      className={`db-res-tab${activeResultSetIdx === idx ? ' is-active' : ''}`}
                      onClick={() => setActiveResultSetIdx(idx)}
                    >
                      结果集 {idx + 1} ({rs.rows.length} 行){rs.truncated ? ' · 已截断' : ''}
                    </button>
                  ))}
                </div>
                {activeResultSet && (
                  <div style={{ overflow: 'auto', maxHeight: 240, border: '1px solid var(--divider)', borderRadius: 6 }}>
                    {activeResultSet.columns.length === 0 ? (
                      <p className="db-muted-pad">该结果集无返回列。</p>
                    ) : (
                      <table className="db-mini-table" aria-label={`结果集 ${activeResultSetIdx + 1} 表格`}>
                        <thead>
                          <tr>
                            {activeResultSet.columns.map((col, cIdx) => (
                              <th key={`${col.name}-${cIdx}`}>
                                <span>{col.name}</span>
                                {col.dbType && (
                                  <span style={{ marginLeft: 4, fontSize: '0.68rem', color: 'var(--quiet)', fontWeight: 400 }}>
                                    {col.dbType}
                                  </span>
                                )}
                              </th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {activeResultSet.rows.length === 0 ? (
                            <tr>
                              <td colSpan={activeResultSet.columns.length} style={{ textAlign: 'center', color: 'var(--muted)' }}>
                                当前结果集返回 0 行数据。
                              </td>
                            </tr>
                          ) : (
                            activeResultSet.rows.map((row, rIdx) => (
                              <tr key={rIdx}>
                                {activeResultSet.columns.map((_, cIdx) => {
                                  const cell = row[cIdx] ?? null;
                                  return (
                                    <td
                                      key={cIdx}
                                      style={{
                                        fontFamily: 'var(--mono)',
                                        fontStyle: cell === null ? 'italic' : 'normal',
                                        color: cell === null ? 'var(--quiet)' : 'var(--text)',
                                      }}
                                    >
                                      {cell === null ? 'NULL' : cellDisplaySummary(cell)}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Executed SQL */}
            {result.executedSql && (
              <div style={{ display: 'grid', gap: 6 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: '0.78rem', fontWeight: 600 }}>
                    <Terminal size={13} aria-hidden="true" />
                    实际执行 SQL
                  </span>
                  <button
                    type="button"
                    className="db-tb-btn"
                    onClick={() =>
                      void writeClipboardText(api, result.executedSql)
                        .then(() => { setCopiedSql(true); window.setTimeout(() => setCopiedSql(false), 1500); })}
                  >
                    {copiedSql ? <Check size={12} aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
                    <span>{copiedSql ? '已复制' : '复制 SQL'}</span>
                  </button>
                </div>
                <pre className="db-ddl-pre" aria-label="实际执行 SQL">{result.executedSql}</pre>
              </div>
            )}
          </section>
        )}
      </div>

      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={executing} onClick={onClose}>
          关闭
        </button>
        <button
          type="button"
          className="rd-button primary"
          data-focus-initial
          disabled={loadingParams || executing}
          onClick={() => void executeRoutine(false)}
        >
          {executing ? <Spinner /> : <Play size={13} aria-hidden="true" />}
          <span>执行</span>
        </button>
      </footer>
    </Modal>
  );
}
