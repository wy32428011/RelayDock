import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent, ReactElement } from 'react';
import {
  BookOpen,
  CheckCircle2,
  Database,
  Download,
  FileCode2,
  FileDown,
  FileSpreadsheet,
  FileText,
  Globe,
  RefreshCw,
  Search,
  Table2,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbDocFormat,
  DbDocGenerateParams,
  DbObjectSummary,
} from '@relaydock/protocol';
import { bytesLabel, faultText } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  DB_ENV_META,
  formatDurationMs,
  getEngineMeta,
  sanitizeDefaultFileName,
} from './utils';

export interface DbDocGeneratedSummary {
  format: DbDocFormat;
  fileName: string;
  tableCount: number;
  viewCount: number;
  routineCount: number;
  bytesWritten: number;
  elapsedMs: number;
}

export interface DbDocGeneratorModalProps {
  api: Bridge;
  connections: DbConnection[];
  defaultConnectionId?: string;
  defaultDatabase?: string;
  defaultSchema?: string;
  defaultTables?: string[];
  onCancel: () => void;
  onGenerated?: (summary: DbDocGeneratedSummary) => void;
}

export interface DbDocFormatCardMeta {
  id: DbDocFormat;
  label: string;
  shortLabel: string;
  ext: string;
  badge?: string;
  description: string;
}

export const DB_DOC_FORMAT_CARDS: readonly DbDocFormatCardMeta[] = [
  {
    id: 'docx',
    label: 'Word 文档 (.docx)',
    shortLabel: 'Word (.docx)',
    ext: '.docx',
    badge: '推荐',
    description: '标准 OOXML 文档，含目录结构、表清单、字段明细、索引与外键',
  },
  {
    id: 'pdf',
    label: 'PDF 文档 (.pdf)',
    shortLabel: 'PDF (.pdf)',
    ext: '.pdf',
    badge: '离线矢量',
    description: '离线矢量打印 PDF，适合评审归档与正式交付',
  },
  {
    id: 'html',
    label: '网页文档 (.html)',
    shortLabel: 'HTML (.html)',
    ext: '.html',
    description: '自包含单文件 HTML，内置目录导航与打印样式，无外链依赖',
  },
  {
    id: 'markdown',
    label: 'Markdown (.md)',
    shortLabel: 'Markdown (.md)',
    ext: '.md',
    description: '纯文本 GFM 表格格式，便于纳入 Git 仓库与团队 Wiki',
  },
  {
    id: 'xlsx',
    label: 'Excel 数据字典 (.xlsx)',
    shortLabel: 'Excel (.xlsx)',
    ext: '.xlsx',
    description: '总览目录表 + 逐表工作表，适合数据治理检索与人工批注',
  },
];

function resolveDefaultSchema(conn?: DbConnection): string {
  if (!conn) return '';
  return (
    conn.options?.postgresql?.schema
    || conn.options?.mssql?.schema
    || conn.options?.oracle?.schema
    || conn.options?.kingbase?.schema
    || conn.options?.opengauss?.schema
    || conn.options?.oceanbaseOracle?.schema
    || ''
  );
}

export function buildDefaultDocTitle(connName?: string, database?: string, schema?: string): string {
  const cleanConn = (connName ?? '').trim();
  const cleanDb = (database ?? '').trim();
  const cleanSchema = (schema ?? '').trim();
  const scope = cleanDb && cleanSchema ? `${cleanDb}.${cleanSchema}` : (cleanDb || cleanSchema);
  if (cleanConn && scope) return `${cleanConn} - ${scope} 数据库设计文档`;
  if (cleanConn) return `${cleanConn} 数据库设计文档`;
  if (scope) return `${scope} 数据库设计文档`;
  return '数据库设计文档';
}

function renderFormatIcon(format: DbDocFormat) {
  switch (format) {
    case 'docx':
      return <FileText size={16} aria-hidden="true" />;
    case 'pdf':
      return <FileDown size={16} aria-hidden="true" />;
    case 'html':
      return <Globe size={16} aria-hidden="true" />;
    case 'markdown':
      return <FileCode2 size={16} aria-hidden="true" />;
    case 'xlsx':
      return <FileSpreadsheet size={16} aria-hidden="true" />;
  }
}

export function DbDocGeneratorModal({
  api,
  connections,
  defaultConnectionId,
  defaultDatabase,
  defaultSchema,
  defaultTables,
  onCancel,
  onGenerated,
}: DbDocGeneratorModalProps): ReactElement {
  const selectableConns = useMemo(
    () => connections.filter((c) => {
      const meta = getEngineMeta(c.engine);
      return meta.isRelational && !meta.isModelingOnly;
    }),
    [connections],
  );

  const initialConn = useMemo(() => {
    if (defaultConnectionId) {
      const matched = selectableConns.find((c) => c.id === defaultConnectionId);
      if (matched) return matched;
    }
    return selectableConns[0];
  }, [defaultConnectionId, selectableConns]);

  const initialDb = defaultDatabase ?? initialConn?.databaseName ?? '';
  const initialSchema = defaultSchema ?? (initialConn && getEngineMeta(initialConn.engine).hasSchemas ? resolveDefaultSchema(initialConn) : '');

  const [connectionId, setConnectionId] = useState(initialConn?.id ?? '');
  const [database, setDatabase] = useState(initialDb);
  const [schema, setSchema] = useState(initialSchema);
  const [title, setTitle] = useState(() => buildDefaultDocTitle(initialConn?.name, initialDb, initialSchema));
  const [titleDirty, setTitleDirty] = useState(false);

  const [format, setFormat] = useState<DbDocFormat>('docx');
  const [includeViews, setIncludeViews] = useState(false);
  const [includeRoutines, setIncludeRoutines] = useState(false);
  const [includeTriggers, setIncludeTriggers] = useState(false);
  const [includeIndexes, setIncludeIndexes] = useState(true);
  const [includeForeignKeys, setIncludeForeignKeys] = useState(true);
  const [includeSampleRows, setIncludeSampleRows] = useState(false);
  const [sampleRowLimit, setSampleRowLimit] = useState(5);

  const [availableTables, setAvailableTables] = useState<DbObjectSummary[]>([]);
  const [tablesLoading, setTablesLoading] = useState(false);
  const [tablesError, setTablesError] = useState('');
  const [tableFilter, setTableFilter] = useState('');
  const [tableReloadSeq, setTableReloadSeq] = useState(0);
  const [selectedTables, setSelectedTables] = useState<string[]>(() => (defaultTables ? Array.from(new Set(defaultTables)) : []));

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [resultSummary, setResultSummary] = useState<DbDocGeneratedSummary>();

  const selectedConn = useMemo(
    () => selectableConns.find((c) => c.id === connectionId),
    [connectionId, selectableConns],
  );
  const selectedEngineMeta = selectedConn ? getEngineMeta(selectedConn.engine) : undefined;
  const showSchemaField = Boolean(selectedEngineMeta?.hasSchemas || schema.trim());

  const selectedTableSet = useMemo(() => new Set(selectedTables), [selectedTables]);

  const filteredTables = useMemo(() => {
    const needle = tableFilter.trim().toLowerCase();
    if (!needle) return availableTables;
    return availableTables.filter((t) => `${t.name} ${t.comment ?? ''}`.toLowerCase().includes(needle));
  }, [availableTables, tableFilter]);

  useEffect(() => {
    if (!connectionId) {
      setAvailableTables([]);
      setTablesError('');
      return;
    }
    let live = true;
    setTablesLoading(true);
    setTablesError('');
    api.call('db.meta.listObjects', {
      connectionId,
      ...(database.trim() ? { database: database.trim() } : {}),
      ...(schema.trim() ? { schema: schema.trim() } : {}),
      kind: 'table',
      limit: 500,
    })
      .then((res) => {
        if (!live) return;
        setAvailableTables(res.items ?? []);
      })
      .catch((cause) => {
        if (!live) return;
        setAvailableTables([]);
        setTablesError(`加载表清单失败（仍可按全部表生成）：${faultText(cause)}`);
      })
      .finally(() => {
        if (live) setTablesLoading(false);
      });
    return () => { live = false; };
  }, [api, connectionId, database, schema, tableReloadSeq]);

  const handleConnectionChange = useCallback((nextId: string) => {
    setConnectionId(nextId);
    const nextConn = selectableConns.find((c) => c.id === nextId);
    const nextDb = nextConn?.databaseName ?? '';
    const nextSchema = nextConn && getEngineMeta(nextConn.engine).hasSchemas ? resolveDefaultSchema(nextConn) : '';
    setDatabase(nextDb);
    setSchema(nextSchema);
    setSelectedTables([]);
    setResultSummary(undefined);
    setError('');
    if (!titleDirty) {
      setTitle(buildDefaultDocTitle(nextConn?.name, nextDb, nextSchema));
    }
  }, [selectableConns, titleDirty]);

  function handleDatabaseChange(nextDb: string) {
    setDatabase(nextDb);
    if (!titleDirty) {
      setTitle(buildDefaultDocTitle(selectedConn?.name, nextDb, schema));
    }
  }

  function handleSchemaChange(nextSchema: string) {
    setSchema(nextSchema);
    if (!titleDirty) {
      setTitle(buildDefaultDocTitle(selectedConn?.name, database, nextSchema));
    }
  }

  function toggleTable(name: string) {
    setSelectedTables((prev) => (prev.includes(name) ? prev.filter((item) => item !== name) : [...prev, name]));
  }

  function selectAllFilteredTables() {
    setSelectedTables((prev) => {
      const next = new Set(prev);
      for (const item of filteredTables) next.add(item.name);
      return Array.from(next);
    });
  }

  function clearSelectedTables() {
    setSelectedTables([]);
  }

  async function handleGenerate(event?: FormEvent) {
    event?.preventDefault();
    if (!connectionId || !selectedConn) {
      setError('请先选择要生成文档的源数据库连接。');
      return;
    }
    const formatMeta = DB_DOC_FORMAT_CARDS.find((c) => c.id === format) ?? DB_DOC_FORMAT_CARDS[0];
    const cleanDb = database.trim();
    const cleanSchema = schema.trim();
    const effectiveTitle = (
      title.trim() || buildDefaultDocTitle(selectedConn.name, cleanDb, cleanSchema)
    ).slice(0, 256);
    const fileBase = [selectedConn.name, cleanDb, cleanSchema, 'doc'].filter(Boolean).join('-') || 'database-doc';
    const clampedSampleLimit = Math.max(1, Math.min(20, Number.isFinite(sampleRowLimit) ? Math.round(sampleRowLimit) : 5));

    setBusy(true);
    setError('');
    setResultSummary(undefined);
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbModelExport',
        defaultName: sanitizeDefaultFileName(fileBase, formatMeta.ext, 'db-doc'),
      });
      if (!picked) return;

      const baseParams: Omit<DbDocGenerateParams, 'format' | 'outputToken'> = {
        connectionId,
        ...(cleanDb ? { database: cleanDb } : {}),
        ...(cleanSchema ? { schema: cleanSchema } : {}),
        title: effectiveTitle,
        ...(selectedTables.length > 0 ? { tables: selectedTables } : {}),
        includeViews,
        includeRoutines,
        includeTriggers,
        includeIndexes,
        includeForeignKeys,
        includeSampleRows,
        ...(includeSampleRows ? { sampleRowLimit: clampedSampleLimit } : {}),
      };

      let summary: DbDocGeneratedSummary;
      if (format === 'pdf') {
        const docRes = await api.call('db.doc.generate', {
          ...baseParams,
          format: 'pdf',
        });
        if (!docRes.html || !docRes.html.trim()) {
          throw new Error('后端未返回可供离线打印的 PDF 文档内容。');
        }
        const pdfRes = await api.call('dialog.printPdf', {
          token: picked.token,
          title: effectiveTitle,
          html: docRes.html,
          pageSize: 'A4',
        });
        summary = {
          format: 'pdf',
          fileName: picked.name,
          tableCount: docRes.tableCount,
          viewCount: docRes.viewCount,
          routineCount: docRes.routineCount,
          bytesWritten: pdfRes.bytesWritten,
          elapsedMs: docRes.elapsedMs,
        };
      } else {
        const docRes = await api.call('db.doc.generate', {
          ...baseParams,
          format,
          outputToken: picked.token,
        });
        summary = {
          format: docRes.format,
          fileName: picked.name,
          tableCount: docRes.tableCount,
          viewCount: docRes.viewCount,
          routineCount: docRes.routineCount,
          bytesWritten: docRes.bytesWritten ?? 0,
          elapsedMs: docRes.elapsedMs,
        };
      }

      setResultSummary(summary);
      onGenerated?.(summary);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="生成数据库设计文档"
      description="直连实库采集表结构、索引、外键、视图、例程与可选示例数据，离线导出 Word (.docx)、PDF、HTML、Markdown 或 Excel 数据字典。"
      onDismiss={onCancel}
      busy={busy}
      className="db-doc-gen-modal"
    >
      <div className="rd-dialog-body">
        {selectableConns.length === 0 ? (
          <EmptyState icon={<Database size={22} />} title="暂无可用的关系型数据库连接">
            实库文档生成需要至少一个可实时连接的关系型数据库（如 MySQL、PostgreSQL、SQLite、SQL Server、Oracle、TiDB、OceanBase 等）。
          </EmptyState>
        ) : (
          <form id="db-doc-gen-form" className="db-doc-gen-form" onSubmit={(e) => void handleGenerate(e)}>
            <section className="db-doc-gen-section">
              <div className="db-doc-gen-section-head">
                <h4>1. 源库与文档标题</h4>
                {selectedConn && (
                  <Badge tone={DB_ENV_META[selectedConn.envTag].badgeTone}>
                    {getEngineMeta(selectedConn.engine).shortLabel} · {DB_ENV_META[selectedConn.envTag].label}
                  </Badge>
                )}
              </div>

              <div className="db-doc-gen-grid">
                <label className="db-field">
                  <span>源数据库连接</span>
                  <select
                    aria-label="源数据库连接"
                    data-focus-initial
                    value={connectionId}
                    disabled={busy}
                    onChange={(e) => handleConnectionChange(e.currentTarget.value)}
                  >
                    {selectableConns.map((conn) => (
                      <option key={conn.id} value={conn.id}>
                        {conn.name} ({getEngineMeta(conn.engine).shortLabel})
                      </option>
                    ))}
                  </select>
                </label>

                <label className="db-field">
                  <span>数据库</span>
                  <input
                    type="text"
                    aria-label="数据库名称"
                    placeholder="留空使用连接默认库"
                    value={database}
                    disabled={busy}
                    onChange={(e) => handleDatabaseChange(e.currentTarget.value)}
                  />
                </label>

                {showSchemaField && (
                  <label className="db-field">
                    <span>模式 (Schema)</span>
                    <input
                      type="text"
                      aria-label="模式 (Schema)"
                      placeholder="如 public / dbo"
                      value={schema}
                      disabled={busy}
                      onChange={(e) => handleSchemaChange(e.currentTarget.value)}
                    />
                  </label>
                )}

                <label className="db-field db-doc-gen-span-all">
                  <span>文档标题</span>
                  <input
                    type="text"
                    aria-label="文档标题"
                    placeholder="例如：订单主库 - shop 数据库设计文档"
                    value={title}
                    disabled={busy}
                    maxLength={256}
                    onChange={(e) => {
                      setTitle(e.currentTarget.value);
                      setTitleDirty(true);
                    }}
                  />
                </label>
              </div>
            </section>

            <section className="db-doc-gen-section">
              <div className="db-doc-gen-section-head">
                <h4>2. 导出格式</h4>
                <small className="db-muted">完全离线本地生成，不访问外部服务</small>
              </div>
              <div className="db-doc-format-grid" role="radiogroup" aria-label="文档导出格式">
                {DB_DOC_FORMAT_CARDS.map((card) => {
                  const active = format === card.id;
                  return (
                    <button
                      key={card.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={busy}
                      className={`db-doc-format-card${active ? ' is-selected' : ''}`}
                      onClick={() => setFormat(card.id)}
                    >
                      <div className="db-doc-format-card-head">
                        <span className="db-doc-format-icon">{renderFormatIcon(card.id)}</span>
                        <strong>{card.label}</strong>
                        {card.badge && <Badge tone={active ? 'info' : 'neutral'}>{card.badge}</Badge>}
                      </div>
                      <p>{card.description}</p>
                    </button>
                  );
                })}
              </div>
            </section>

            <section className="db-doc-gen-section">
              <div className="db-doc-gen-section-head">
                <h4>3. 文档包含内容</h4>
                <small className="db-muted">默认包含全部表结构、索引明细与外键关系</small>
              </div>
              <div className="db-doc-options-grid">
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={includeIndexes}
                    disabled={busy}
                    onChange={(e) => setIncludeIndexes(e.currentTarget.checked)}
                  />
                  索引明细
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={includeForeignKeys}
                    disabled={busy}
                    onChange={(e) => setIncludeForeignKeys(e.currentTarget.checked)}
                  />
                  外键关系
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={includeViews}
                    disabled={busy}
                    onChange={(e) => setIncludeViews(e.currentTarget.checked)}
                  />
                  视图
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={includeRoutines}
                    disabled={busy}
                    onChange={(e) => setIncludeRoutines(e.currentTarget.checked)}
                  />
                  函数与存储过程
                </label>
                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={includeTriggers}
                    disabled={busy}
                    onChange={(e) => setIncludeTriggers(e.currentTarget.checked)}
                  />
                  触发器
                </label>
                <div className="db-doc-sample-row">
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={includeSampleRows}
                      disabled={busy}
                      onChange={(e) => setIncludeSampleRows(e.currentTarget.checked)}
                    />
                    附带示例数据
                  </label>
                  <label className="db-doc-sample-limit">
                    <span>每表行数</span>
                    <input
                      type="number"
                      aria-label="每表示例行数"
                      min={1}
                      max={20}
                      value={sampleRowLimit}
                      disabled={busy || !includeSampleRows}
                      onChange={(e) => {
                        const parsed = Number.parseInt(e.currentTarget.value, 10);
                        setSampleRowLimit(Number.isFinite(parsed) ? Math.max(1, Math.min(20, parsed)) : 5);
                      }}
                    />
                  </label>
                </div>
              </div>
            </section>

            <section className="db-doc-gen-section">
              <div className="db-doc-gen-section-head">
                <div className="db-doc-table-title">
                  <h4>4. 指定数据表（可选）</h4>
                  <Badge tone={selectedTables.length > 0 ? 'info' : 'neutral'}>
                    {selectedTables.length === 0
                      ? `全部表${availableTables.length > 0 ? ` (${availableTables.length})` : ''}`
                      : `已选 ${selectedTables.length} 张表`}
                  </Badge>
                </div>
                <div className="db-doc-table-actions">
                  <label className="rd-search db-inline-search">
                    <Search size={12} aria-hidden="true" />
                    <input
                      aria-label="筛选表名"
                      placeholder="筛选表名…"
                      value={tableFilter}
                      disabled={busy}
                      onChange={(e) => setTableFilter(e.currentTarget.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={busy || filteredTables.length === 0}
                    onClick={selectAllFilteredTables}
                  >
                    全选
                  </button>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={busy || selectedTables.length === 0}
                    onClick={clearSelectedTables}
                  >
                    清空（全部表）
                  </button>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={busy || tablesLoading || !connectionId}
                    onClick={() => setTableReloadSeq((v) => v + 1)}
                  >
                    {tablesLoading ? <Spinner /> : <RefreshCw size={12} aria-hidden="true" />}刷新表清单
                  </button>
                </div>
              </div>

              {tablesError && <Notice tone="warn">{tablesError}</Notice>}

              {tablesLoading ? (
                <p className="rd-loading" role="status"><Spinner />正在从目标库加载表清单…</p>
              ) : filteredTables.length === 0 ? (
                <p className="db-doc-table-empty">
                  {availableTables.length === 0
                    ? '未加载到表列表；不勾选任何表时将自动导出所选库/模式下的全部数据表。'
                    : '没有匹配当前筛选关键词的表。'}
                </p>
              ) : (
                <ul className="db-doc-table-list" aria-label="可选数据表列表">
                  {filteredTables.map((tbl) => {
                    const checked = selectedTableSet.has(tbl.name);
                    return (
                      <li key={tbl.name} className={`db-doc-table-item${checked ? ' is-checked' : ''}`}>
                        <label>
                          <input
                            type="checkbox"
                            checked={checked}
                            disabled={busy}
                            onChange={() => toggleTable(tbl.name)}
                          />
                          <Table2 size={13} aria-hidden="true" />
                          <span className="db-doc-table-name">{tbl.name}</span>
                          {tbl.comment && <small className="db-doc-table-comment">{tbl.comment}</small>}
                          {typeof tbl.rowCountEstimate === 'number' && (
                            <span className="db-doc-table-rows">≈{tbl.rowCountEstimate} 行</span>
                          )}
                        </label>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>

            {error && <Notice tone="error">{error}</Notice>}

            {resultSummary && (
              <div className="db-doc-gen-summary" role="status" aria-label="文档生成结果摘要">
                <div className="db-doc-gen-summary-head">
                  <CheckCircle2 size={16} aria-hidden="true" />
                  <strong>数据库文档已生成：{resultSummary.fileName}</strong>
                  <Badge tone="good">{DB_DOC_FORMAT_CARDS.find((c) => c.id === resultSummary.format)?.shortLabel ?? resultSummary.format.toUpperCase()}</Badge>
                </div>
                <dl className="db-doc-gen-summary-stats">
                  <div><dt>数据表</dt><dd>{resultSummary.tableCount} 张</dd></div>
                  <div><dt>视图</dt><dd>{resultSummary.viewCount} 个</dd></div>
                  <div><dt>函数 / 过程</dt><dd>{resultSummary.routineCount} 个</dd></div>
                  <div><dt>文件体积</dt><dd>{bytesLabel(resultSummary.bytesWritten)} ({resultSummary.bytesWritten} B)</dd></div>
                  <div><dt>生成耗时</dt><dd>{formatDurationMs(resultSummary.elapsedMs)}</dd></div>
                </dl>
              </div>
            )}
          </form>
        )}
      </div>

      <footer className="rd-dialog-footer">
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>
          {resultSummary ? '完成并关闭' : '取消'}
        </button>
        {selectableConns.length > 0 && (
          <button
            type="submit"
            form="db-doc-gen-form"
            className="rd-button primary"
            disabled={busy || !connectionId}
          >
            {busy ? <Spinner /> : format === 'pdf' ? <BookOpen size={14} aria-hidden="true" /> : <Download size={14} aria-hidden="true" />}
            {busy ? '正在生成文档…' : `生成并导出 ${DB_DOC_FORMAT_CARDS.find((c) => c.id === format)?.shortLabel ?? format}`}
          </button>
        )}
      </footer>
    </Modal>
  );
}
