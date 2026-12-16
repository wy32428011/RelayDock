import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent, ReactElement } from 'react';
import {
  AlertTriangle, Copy, Eraser, HelpCircle, Lock, Send, Terminal, X,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbEngine,
  DbQueryColumn,
  DbSessionSummary,
} from '@relaydock/protocol';
import { extractFaultCode, faultText } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, Modal, Notice, Spinner } from '../../ui';
import { DB_ENV_META, getEngineMeta, isDangerousConfirmationError } from './utils';

export interface DbConsolePaneProps {
  api: Bridge;
  connection: DbConnection;
  session?: DbSessionSummary;
  database?: string;
  schema?: string;
  onEnsureSession: (connectionId?: string, database?: string) => Promise<DbSessionSummary>;
  onSessionChange: (session: DbSessionSummary) => void;
  onDatabaseChange?: (database: string) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface ConsoleEntry {
  id: number;
  prompt: string;
  input: string;
  executedAt: string;
  elapsedMs: number;
  outputLines: string[];
  columns?: DbQueryColumn[];
  rows?: unknown[][];
  affectedRows?: number;
  isMetaCommand?: boolean;
  error?: string;
}

interface QuickCommandSpec {
  label: string;
  insertText: string;
  hint: string;
}

const MAX_COMMAND_HISTORY = 200;
const MAX_CONSOLE_ENTRIES = 500;

const SQL_QUICK_COMMANDS: readonly QuickCommandSpec[] = [
  { label: '\\h', insertText: '\\h', hint: '查看元命令帮助' },
  { label: '\\l', insertText: '\\l', hint: '列出全部数据库' },
  { label: '\\dt', insertText: '\\dt', hint: '列出当前库数据表' },
  { label: '\\d', insertText: '\\d ', hint: '查看指定表结构（如 \\d users）' },
  { label: '\\c', insertText: '\\c ', hint: '切换当前数据库（如 \\c app_db）' },
];

const MONGO_QUICK_COMMANDS: readonly QuickCommandSpec[] = [
  { label: 'show dbs', insertText: 'show dbs', hint: '列出所有数据库' },
  { label: 'show collections', insertText: 'show collections', hint: '列出当前库所有集合' },
  { label: 'db.stats()', insertText: 'db.stats()', hint: '查看当前数据库统计信息' },
  { label: 'help', insertText: 'help', hint: '查看 MongoDB 控制台命令帮助' },
];

function promptPrefixForEngine(engine: DbEngine): string {
  switch (engine) {
    case 'mongodb':
      return 'mongo';
    case 'postgresql':
    case 'kingbase':
    case 'opengauss':
      return 'postgres';
    case 'mysql':
    case 'mariadb':
    case 'tidb':
    case 'oceanbase_mysql':
      return 'mysql';
    case 'sqlite':
      return 'sqlite';
    case 'mssql':
      return 'mssql';
    case 'oracle':
    case 'oceanbase_oracle':
    case 'dm':
      return 'oracle';
    case 'clickhouse':
      return 'clickhouse';
    case 'redis':
      return 'redis';
    case 'elasticsearch':
      return 'es';
    default:
      return engine;
  }
}

function isConsoleConfirmationRequired(cause: unknown): boolean {
  const code = extractFaultCode(cause);
  if (isDangerousConfirmationError(code) || code === 'DANGEROUS_SQL_CONFIRMATION_REQUIRED') {
    return true;
  }
  if (cause && typeof cause === 'object' && 'message' in cause && typeof cause.message === 'string') {
    return (
      cause.message.includes('DANGEROUS_SQL_CONFIRMATION_REQUIRED')
      || cause.message.includes('DB_CONFIRMATION_REQUIRED')
    );
  }
  return false;
}

function formatConsoleCell(value: unknown): { text: string; isNull: boolean } {
  if (value === null || value === undefined) {
    return { text: 'NULL', isNull: true };
  }
  if (typeof value === 'string') {
    return { text: value, isNull: false };
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return { text: String(value), isNull: false };
  }
  try {
    return { text: JSON.stringify(value), isNull: false };
  } catch {
    return { text: String(value), isNull: false };
  }
}

function formatClockTime(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

function entryToCopyText(entry: ConsoleEntry): string {
  const parts: string[] = [`${entry.prompt} ${entry.input}`];
  if (entry.error) {
    parts.push(`ERROR: ${entry.error}`);
  }
  if (entry.outputLines.length > 0) {
    parts.push(entry.outputLines.join('\n'));
  }
  if (entry.columns && entry.columns.length > 0) {
    parts.push(entry.columns.map((c) => c.name).join('\t'));
    for (const row of entry.rows ?? []) {
      parts.push(row.map((cell) => formatConsoleCell(cell).text).join('\t'));
    }
  }
  if (entry.affectedRows !== undefined) {
    parts.push(`影响行数: ${entry.affectedRows}`);
  }
  return parts.join('\n');
}

export function DbConsolePane({
  api,
  connection,
  session,
  database,
  schema,
  onEnsureSession,
  onSessionChange,
  onDatabaseChange,
  onLog,
}: DbConsolePaneProps): ReactElement {
  const [currentDb, setCurrentDb] = useState<string>(
    database ?? session?.databaseName ?? connection.databaseName ?? '',
  );
  const [promptOverride, setPromptOverride] = useState<string>('');
  const [entries, setEntries] = useState<ConsoleEntry[]>([]);
  const [input, setInput] = useState<string>('');
  const [busy, setBusy] = useState<boolean>(false);
  const [helpOpen, setHelpOpen] = useState<boolean>(false);
  const [feedback, setFeedback] = useState<string>('');
  const [cmdHistory, setCmdHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [dangerConfirm, setDangerConfirm] = useState<{ command: string; reason: string }>();

  const draftInputRef = useRef<string>('');
  const entrySeqRef = useRef<number>(1);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const outputEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (database !== undefined) {
      setCurrentDb(database);
      setPromptOverride('');
    }
  }, [database]);

  useEffect(() => {
    if (!database && session?.databaseName) {
      setCurrentDb(session.databaseName);
    }
  }, [database, session?.databaseName]);

  useEffect(() => {
    setPromptOverride('');
  }, [connection.id, connection.engine]);

  useEffect(() => {
    outputEndRef.current?.scrollIntoView?.({ block: 'end' });
  }, [entries.length]);

  const envMeta = DB_ENV_META[connection.envTag];
  const engineMeta = getEngineMeta(connection.engine);
  const readOnly = Boolean(connection.readOnly || session?.readOnly);
  const isMongo = connection.engine === 'mongodb';
  const quickCommands = isMongo ? MONGO_QUICK_COMMANDS : SQL_QUICK_COMMANDS;
  const accentColor = connection.color || envMeta.colorHex;

  const activePrompt = useMemo(() => {
    if (promptOverride) return promptOverride;
    const prefix = promptPrefixForEngine(connection.engine);
    const dbPart = currentDb || connection.databaseName || 'default';
    return `${prefix} [${dbPart}]>`;
  }, [connection.databaseName, connection.engine, currentDb, promptOverride]);

  const pushHistory = useCallback((cmd: string) => {
    setCmdHistory((prev) => {
      if (prev.length > 0 && prev[prev.length - 1] === cmd) {
        return prev;
      }
      const next = [...prev, cmd];
      return next.length > MAX_COMMAND_HISTORY ? next.slice(next.length - MAX_COMMAND_HISTORY) : next;
    });
    setHistoryCursor(-1);
    draftInputRef.current = '';
  }, []);

  const appendEntry = useCallback((entry: ConsoleEntry) => {
    setEntries((prev) => {
      const next = [...prev, entry];
      return next.length > MAX_CONSOLE_ENTRIES ? next.slice(next.length - MAX_CONSOLE_ENTRIES) : next;
    });
  }, []);

  const executeCommand = useCallback(async (rawCommand: string, confirmed = false) => {
    const cmd = rawCommand.trim();
    if (!cmd || busy) return;

    if (!confirmed) {
      pushHistory(cmd);
    }
    setBusy(true);
    setFeedback('');

    const usedPrompt = activePrompt;
    const executedAt = formatClockTime(new Date());

    try {
      const activeSession = session ?? await onEnsureSession(connection.id, currentDb || undefined);
      const res = await api.call('db.console.exec', {
        sessionId: activeSession.sessionId,
        input: cmd,
        ...(confirmed ? { confirmed: true } : {}),
      });

      const resolvedPrompt = res.promptLabel || usedPrompt;
      if (res.promptLabel) {
        setPromptOverride(res.promptLabel);
      }

      if (res.currentDatabase && res.currentDatabase !== currentDb) {
        setCurrentDb(res.currentDatabase);
        setPromptOverride(res.promptLabel ?? '');
        onDatabaseChange?.(res.currentDatabase);
        onSessionChange({ ...activeSession, databaseName: res.currentDatabase });
      }

      setInput('');

      if (res.isMetaCommand && cmd.toLowerCase() === 'clear') {
        setEntries([]);
        if (res.outputLines && res.outputLines.length > 0) {
          appendEntry({
            id: entrySeqRef.current++,
            prompt: resolvedPrompt,
            input: cmd,
            executedAt,
            elapsedMs: res.elapsedMs,
            outputLines: res.outputLines,
            isMetaCommand: true,
          });
        }
        onLog?.('info', `${connection.name} Console`, '已清空控制台输出');
        return;
      }

      appendEntry({
        id: entrySeqRef.current++,
        prompt: resolvedPrompt,
        input: cmd,
        executedAt,
        elapsedMs: res.elapsedMs,
        outputLines: Array.isArray(res.outputLines) ? res.outputLines : [],
        columns: res.columns,
        rows: res.rows,
        affectedRows: res.affectedRows,
        isMetaCommand: res.isMetaCommand,
      });

      const summary = res.columns?.length
        ? `${res.rows?.length ?? 0} 行`
        : res.affectedRows !== undefined
          ? `影响 ${res.affectedRows} 行`
          : `${res.elapsedMs} ms`;
      onLog?.('info', `${connection.name} Console`, `${cmd.slice(0, 80)} → ${summary}`);
    } catch (cause) {
      if (!confirmed && isConsoleConfirmationRequired(cause)) {
        setDangerConfirm({
          command: cmd,
          reason: faultText(cause),
        });
        return;
      }

      const msg = faultText(cause);
      appendEntry({
        id: entrySeqRef.current++,
        prompt: usedPrompt,
        input: cmd,
        executedAt,
        elapsedMs: 0,
        outputLines: [],
        error: msg,
      });
      setInput('');
      onLog?.('error', `${connection.name} Console`, msg);
    } finally {
      setBusy(false);
      queueMicrotask(() => {
        inputRef.current?.focus();
      });
    }
  }, [
    activePrompt,
    api,
    appendEntry,
    busy,
    connection.id,
    connection.name,
    currentDb,
    onDatabaseChange,
    onEnsureSession,
    onLog,
    onSessionChange,
    pushHistory,
    session,
  ]);

  function handleInsertQuickCommand(insertText: string) {
    setInput(insertText);
    setHistoryCursor(-1);
    const el = inputRef.current;
    if (el) {
      el.focus();
      const pos = insertText.length;
      queueMicrotask(() => {
        el.setSelectionRange?.(pos, pos);
      });
    }
  }

  function handleInputKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.nativeEvent.isComposing) return;

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void executeCommand(input, false);
      return;
    }

    if (e.key === 'ArrowUp') {
      const el = e.currentTarget;
      const beforeCursor = el.value.slice(0, el.selectionStart ?? 0);
      const onFirstLine = !beforeCursor.includes('\n');
      if (!onFirstLine || cmdHistory.length === 0) return;

      e.preventDefault();
      if (historyCursor === -1) {
        draftInputRef.current = input;
        const nextIdx = cmdHistory.length - 1;
        setHistoryCursor(nextIdx);
        setInput(cmdHistory[nextIdx]);
      } else if (historyCursor > 0) {
        const nextIdx = historyCursor - 1;
        setHistoryCursor(nextIdx);
        setInput(cmdHistory[nextIdx]);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      const el = e.currentTarget;
      const afterCursor = el.value.slice(el.selectionEnd ?? el.value.length);
      const onLastLine = !afterCursor.includes('\n');
      if (!onLastLine || historyCursor === -1) return;

      e.preventDefault();
      if (historyCursor < cmdHistory.length - 1) {
        const nextIdx = historyCursor + 1;
        setHistoryCursor(nextIdx);
        setInput(cmdHistory[nextIdx]);
      } else {
        setHistoryCursor(-1);
        setInput(draftInputRef.current);
      }
    }
  }

  return (
    <div
      className="db-console-pane"
      style={{
        display: 'flex',
        flexDirection: 'column',
        flex: '1 1 0',
        minHeight: 0,
        minWidth: 0,
        overflow: 'hidden',
        borderTop: `2px solid ${accentColor}`,
      }}
    >
      {connection.envTag === 'prod' && (
        <div className="db-prod-ribbon">
          <AlertTriangle size={14} aria-hidden="true" />
          <span>生产环境命令行终端（{connection.name}）· 高危写命令将触发二次安全确认</span>
        </div>
      )}

      {/* Top Session Status Bar */}
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group" style={{ flexWrap: 'wrap' }}>
          <Terminal size={15} aria-hidden="true" />
          <strong>{connection.name}</strong>
          <Badge tone="info">{engineMeta.label}</Badge>
          <Badge tone={envMeta.badgeTone}>{envMeta.label}</Badge>
          {readOnly && <Badge tone="warn"><Lock size={12} aria-hidden="true" />只读</Badge>}
          <span className="db-muted-chip" aria-label="当前数据库">
            库: <code>{currentDb || '默认库'}</code>
          </span>
          {schema && (
            <span className="db-muted-chip">
              模式: <code>{schema}</code>
            </span>
          )}
          <Badge tone={session?.state === 'connected' ? 'good' : 'neutral'}>
            {session?.state === 'connected' ? '已连接' : '待连接'}
          </Badge>
          {session?.inTransaction && <Badge tone="warn">事务中</Badge>}
          {session?.serverVersion && <span className="db-muted-chip">v{session.serverVersion}</span>}
        </div>

        <div className="db-toolbar-group">
          <button
            type="button"
            className="db-tb-btn"
            onClick={() => { setEntries([]); setFeedback('已清空终端输出。'); }}
            title="清空终端输出记录"
          >
            <Eraser size={13} aria-hidden="true" /><span>清屏</span>
          </button>
          <button
            type="button"
            className={`db-tb-btn${helpOpen ? ' is-active' : ''}`}
            onClick={() => setHelpOpen((v) => !v)}
            title="查看常用快捷元命令帮助"
          >
            <HelpCircle size={13} aria-hidden="true" /><span>命令帮助</span>
          </button>
        </div>
      </div>

      {feedback && (
        <div className="db-inline-banner">
          <Notice tone="good">{feedback}</Notice>
        </div>
      )}

      {helpOpen && (
        <div
          aria-label="控制台命令帮助"
          style={{
            padding: '8px 12px',
            borderBottom: '1px solid var(--divider)',
            background: 'var(--surface-raised)',
            fontSize: '0.78rem',
            display: 'grid',
            gap: '6px',
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <strong>{isMongo ? 'MongoDB 命令行常用指令' : 'SQL 命令行常用元命令'}</strong>
            <button
              type="button"
              className="db-icon-btn"
              aria-label="关闭命令帮助"
              onClick={() => setHelpOpen(false)}
            >
              <X size={13} aria-hidden="true" />
            </button>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px 16px' }}>
            {quickCommands.map((cmd) => (
              <span key={cmd.label}>
                <code>{cmd.label}</code> — {cmd.hint}
              </span>
            ))}
            <span><code>Enter</code> 执行 · <code>Shift+Enter</code> 换行 · <code>↑ / ↓</code> 历史命令（最多 200 条）</span>
          </div>
        </div>
      )}

      {/* Terminal Transcript Output */}
      <div
        className="db-console-output"
        role="log"
        aria-label="控制台输出区"
        style={{
          flex: '1 1 0',
          minHeight: 0,
          overflowY: 'auto',
          padding: '10px 12px',
          fontFamily: 'var(--mono)',
          fontSize: '0.8rem',
          display: 'flex',
          flexDirection: 'column',
          gap: '12px',
        }}
      >
        {entries.length === 0 && (
          <div className="db-muted-pad" style={{ padding: '4px 0' }}>
            <p style={{ margin: '0 0 4px' }}>
              已就绪：<strong>{connection.name}</strong>（{engineMeta.label}），提示符 <code>{activePrompt}</code>。
            </p>
            <p style={{ margin: 0 }}>
              输入 {isMongo ? 'MongoDB 命令（如 show dbs、show collections、db.users.find({})）' : 'SQL 语句或元命令（如 \\h、\\l、\\dt、\\d table、\\c db）'}，按 <code>Enter</code> 执行、<code>Shift+Enter</code> 换行、<code>↑/↓</code> 翻阅历史。
            </p>
          </div>
        )}

        {entries.map((entry) => (
          <div
            key={entry.id}
            className="db-cli-block"
            style={{
              display: 'grid',
              gap: '6px',
              paddingBottom: '10px',
              borderBottom: '1px dashed var(--divider)',
            }}
          >
            <div
              className="db-cli-cmd"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: '8px',
                flexWrap: 'wrap',
              }}
            >
              <span style={{ display: 'inline-flex', alignItems: 'baseline', gap: '6px', wordBreak: 'break-all' }}>
                <strong style={{ color: accentColor }}>{entry.prompt}</strong>
                <span>{entry.input}</span>
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: '6px', fontSize: '0.72rem', color: 'var(--muted)' }}>
                {entry.isMetaCommand && <Badge tone="neutral">元命令</Badge>}
                <span>{entry.elapsedMs} ms</span>
                <span>{entry.executedAt}</span>
                <button
                  type="button"
                  className="db-icon-btn"
                  aria-label="复制该条命令输出"
                  title="复制命令与输出"
                  onClick={() => void writeClipboardText(api, entryToCopyText(entry)).then(() => setFeedback('已复制命令输出。'))}
                >
                  <Copy size={12} aria-hidden="true" />
                </button>
              </span>
            </div>

            {entry.error && (
              <pre
                className="is-error"
                style={{
                  margin: 0,
                  padding: '6px 8px',
                  borderRadius: '5px',
                  background: 'color-mix(in srgb, var(--danger) 12%, var(--field))',
                  color: 'var(--danger)',
                  whiteSpace: 'pre-wrap',
                }}
              >
                {entry.error}
              </pre>
            )}

            {entry.outputLines.length > 0 && (
              <pre
                style={{
                  margin: 0,
                  padding: '6px 8px',
                  borderRadius: '5px',
                  background: 'var(--field)',
                  whiteSpace: 'pre-wrap',
                  overflowX: 'auto',
                }}
              >
                {entry.outputLines.join('\n')}
              </pre>
            )}

            {entry.columns && entry.columns.length > 0 && (
              <div style={{ overflowX: 'auto', border: '1px solid var(--divider)', borderRadius: '5px' }}>
                <table
                  className="db-mini-table"
                  style={{
                    width: '100%',
                    borderCollapse: 'collapse',
                    fontFamily: 'var(--mono)',
                    fontSize: '0.76rem',
                  }}
                >
                  <thead>
                    <tr>
                      {entry.columns.map((col, ci) => (
                        <th
                          key={`${col.name}-${ci}`}
                          style={{
                            padding: '4px 8px',
                            textAlign: 'left',
                            borderBottom: '1px solid var(--divider)',
                            background: 'var(--chrome)',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {col.name}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {(entry.rows ?? []).length === 0 ? (
                      <tr>
                        <td
                          colSpan={entry.columns.length}
                          style={{ padding: '6px 8px', color: 'var(--muted)', textAlign: 'center' }}
                        >
                          （空结果集）
                        </td>
                      </tr>
                    ) : (
                      (entry.rows ?? []).map((row, ri) => (
                        <tr key={ri}>
                          {entry.columns!.map((_, ci) => {
                            const formatted = formatConsoleCell(row[ci]);
                            return (
                              <td
                                key={ci}
                                style={{
                                  padding: '3px 8px',
                                  borderBottom: '1px solid var(--divider)',
                                  whiteSpace: 'nowrap',
                                  maxWidth: '320px',
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                }}
                              >
                                {formatted.isNull ? <span className="db-null-tag">NULL</span> : formatted.text}
                              </td>
                            );
                          })}
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
                <div style={{ padding: '3px 8px', fontSize: '0.72rem', color: 'var(--muted)', background: 'var(--chrome)' }}>
                  返回 {(entry.rows ?? []).length} 行
                </div>
              </div>
            )}

            {entry.affectedRows !== undefined && (
              <div style={{ fontSize: '0.74rem', color: 'var(--muted)' }}>
                影响行数：<strong>{entry.affectedRows}</strong>
              </div>
            )}
          </div>
        ))}
        <div ref={outputEndRef} />
      </div>

      {/* Bottom Command Input Area */}
      <div
        className="db-console-input"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: '6px',
          padding: '8px 10px',
          borderTop: '1px solid var(--divider)',
          background: 'var(--chrome)',
          flexShrink: 0,
        }}
      >
        <div
          className="db-toolbar-group"
          role="toolbar"
          aria-label="快捷元命令"
          style={{ flexWrap: 'wrap', gap: '4px' }}
        >
          <span className="db-muted-chip">快捷命令：</span>
          {quickCommands.map((cmd) => (
            <button
              key={cmd.label}
              type="button"
              className="db-tb-btn"
              title={cmd.hint}
              onClick={() => handleInsertQuickCommand(cmd.insertText)}
            >
              <code>{cmd.label}</code>
            </button>
          ))}
          {cmdHistory.length > 0 && (
            <span className="db-muted-chip" style={{ marginInlineStart: 'auto' }}>
              历史 {cmdHistory.length}/{MAX_COMMAND_HISTORY}
            </span>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'flex-start', gap: '8px' }}>
          <span
            style={{
              fontFamily: 'var(--mono)',
              fontSize: '0.8rem',
              fontWeight: 600,
              color: accentColor,
              paddingTop: '6px',
              whiteSpace: 'nowrap',
            }}
          >
            {activePrompt}
          </span>
          <textarea
            ref={inputRef}
            aria-label="控制台命令输入"
            rows={2}
            value={input}
            disabled={busy}
            placeholder={
              isMongo
                ? '输入 MongoDB 命令，Enter 执行，Shift+Enter 换行，↑/↓ 翻阅历史…'
                : '输入 SQL 或元命令（\\h 查看帮助），Enter 执行，Shift+Enter 换行，↑/↓ 翻阅历史…'
            }
            onChange={(e) => {
              setInput(e.currentTarget.value);
              if (historyCursor !== -1) setHistoryCursor(-1);
            }}
            onKeyDown={handleInputKeyDown}
            style={{
              flex: '1 1 0',
              minWidth: 0,
              padding: '6px 8px',
              borderRadius: '5px',
              border: '1px solid var(--line-control)',
              background: 'var(--field)',
              color: 'var(--text)',
              fontFamily: 'var(--mono)',
              fontSize: '0.82rem',
              resize: 'vertical',
              minHeight: '36px',
            }}
          />
          <button
            type="button"
            className="db-tb-btn is-primary"
            disabled={busy || !input.trim()}
            onClick={() => void executeCommand(input, false)}
            style={{ minHeight: '36px' }}
          >
            {busy ? <Spinner /> : <Send size={13} aria-hidden="true" />}
            <span>执行</span>
          </button>
        </div>
      </div>

      {/* Dangerous Command Confirmation Modal */}
      {dangerConfirm && (
        <Modal
          title="高危命令安全确认"
          description="检测到可能造成数据变更或不可逆影响的危险命令，请核对后决定是否继续执行。"
          onDismiss={() => setDangerConfirm(undefined)}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">{dangerConfirm.reason}</Notice>
            <dl className="review-data">
              <div><dt>目标连接</dt><dd>{connection.name} ({engineMeta.label} · {envMeta.label}环境)</dd></div>
              {currentDb && <div><dt>当前库</dt><dd><code>{currentDb}</code></dd></div>}
            </dl>
            <pre className="db-ddl-pre">{dangerConfirm.command}</pre>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial onClick={() => setDangerConfirm(undefined)}>
              取消
            </button>
            <button
              type="button"
              className="rd-button danger"
              onClick={() => {
                const pending = dangerConfirm.command;
                setDangerConfirm(undefined);
                void executeCommand(pending, true);
              }}
            >
              <AlertTriangle size={14} aria-hidden="true" />确认执行
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}

export default DbConsolePane;
