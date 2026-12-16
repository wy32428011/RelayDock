import { useMemo, useState } from 'react';
import { Code2, Copy, Play, Plus, Trash2, Wand2 } from 'lucide-react';
import type { DbCompletionIndex, DbEngine } from '@relaydock/protocol';
import { Badge } from '../../ui';
import { quoteIdent, quoteSqlLiteral } from './utils';

export type QbJoinType = 'INNER' | 'LEFT' | 'RIGHT' | 'FULL';
export type QbAggFn = '' | 'COUNT' | 'SUM' | 'AVG' | 'MIN' | 'MAX';
export type QbWhereOp = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'LIKE' | 'IN' | 'IS NULL' | 'IS NOT NULL';

interface QbTableEntry {
  uid: string;
  tableName: string;
  schema?: string;
  alias: string;
  joinType?: QbJoinType;
  joinLeftRef?: string; // alias.col
  joinRightCol?: string;
}

interface QbSelectField {
  uid: string;
  tableAlias: string;
  column: string;
  agg: QbAggFn;
  alias: string;
}

interface QbWhereItem {
  uid: string;
  logic: 'AND' | 'OR';
  columnRef: string;
  op: QbWhereOp;
  value: string;
}

interface QbOrderItem {
  uid: string;
  columnRef: string;
  direction: 'ASC' | 'DESC';
}

let qbUid = 1;
function nextUid(prefix: string) {
  return `${prefix}-${qbUid++}`;
}

function quoteColumnRef(ref: string, engine: DbEngine): string {
  const parts = ref.split('.').map((p) => p.trim()).filter(Boolean);
  if (parts.length === 2) {
    return `${quoteIdent(parts[0], engine)}.${parts[1] === '*' ? '*' : quoteIdent(parts[1], engine)}`;
  }
  return ref === '*' ? '*' : quoteIdent(ref, engine);
}

export function generateBuilderSql(params: {
  engine: DbEngine;
  tables: QbTableEntry[];
  selects: QbSelectField[];
  distinct: boolean;
  wheres: QbWhereItem[];
  groupBy: string[];
  having: string;
  orders: QbOrderItem[];
  limit: string;
}): string {
  const { engine, tables, selects, distinct, wheres, groupBy, having, orders, limit } = params;
  if (tables.length === 0) return '-- 请先从上方添加至少一张数据表';

  const limitNum = limit.trim() ? Number.parseInt(limit.trim(), 10) : Number.NaN;
  const hasLimit = Number.isFinite(limitNum) && limitNum > 0;

  const selectCols = selects.length > 0
    ? selects.map((f) => {
        const ref = f.column === '*'
          ? `${quoteIdent(f.tableAlias, engine)}.*`
          : `${quoteIdent(f.tableAlias, engine)}.${quoteIdent(f.column, engine)}`;
        const expr = f.agg ? `${f.agg}(${ref})` : ref;
        return f.alias.trim() ? `${expr} AS ${quoteIdent(f.alias.trim(), engine)}` : expr;
      })
    : [`${quoteIdent(tables[0].alias, engine)}.*`];

  const distinctKw = distinct ? 'DISTINCT ' : '';
  const mssqlTop = engine === 'mssql' && hasLimit ? `TOP (${limitNum}) ` : '';
  const lines: string[] = [];
  lines.push(`SELECT ${distinctKw}${mssqlTop}${selectCols.join(', ')}`);

  const first = tables[0];
  const firstFull = first.schema
    ? `${quoteIdent(first.schema, engine)}.${quoteIdent(first.tableName, engine)}`
    : quoteIdent(first.tableName, engine);
  lines.push(`FROM ${firstFull} AS ${quoteIdent(first.alias, engine)}`);

  for (let i = 1; i < tables.length; i++) {
    const tbl = tables[i];
    const tblFull = tbl.schema
      ? `${quoteIdent(tbl.schema, engine)}.${quoteIdent(tbl.tableName, engine)}`
      : quoteIdent(tbl.tableName, engine);
    const jt = tbl.joinType ?? 'INNER';
    const leftExpr = tbl.joinLeftRef ? quoteColumnRef(tbl.joinLeftRef, engine) : `${quoteIdent(tables[0].alias, engine)}.${quoteIdent('id', engine)}`;
    const rightExpr = `${quoteIdent(tbl.alias, engine)}.${quoteIdent(tbl.joinRightCol || 'id', engine)}`;
    lines.push(`${jt} JOIN ${tblFull} AS ${quoteIdent(tbl.alias, engine)} ON ${leftExpr} = ${rightExpr}`);
  }

  const validWheres = wheres.filter((w) => w.columnRef.trim());
  if (validWheres.length > 0) {
    const clauses = validWheres.map((w, idx) => {
      const colSql = quoteColumnRef(w.columnRef, engine);
      let cond: string;
      if (w.op === 'IS NULL' || w.op === 'IS NOT NULL') {
        cond = `${colSql} ${w.op}`;
      } else if (w.op === 'IN') {
        const items = w.value
          .split(/[,，]/)
          .map((s) => s.trim())
          .filter(Boolean)
          .map((item) => (/^-?\d+(?:\.\d+)?$/.test(item) ? item : quoteSqlLiteral(item)));
        cond = `${colSql} IN (${items.length > 0 ? items.join(', ') : "''"})`;
      } else {
        const valTrim = w.value.trim();
        const lit = w.op !== 'LIKE' && /^-?\d+(?:\.\d+)?$/.test(valTrim)
          ? valTrim
          : quoteSqlLiteral(w.value);
        cond = `${colSql} ${w.op} ${lit}`;
      }
      return idx === 0 ? cond : `${w.logic} ${cond}`;
    });
    lines.push(`WHERE ${clauses.join(' ')}`);
  }

  if (groupBy.length > 0) {
    lines.push(`GROUP BY ${groupBy.map((g) => quoteColumnRef(g, engine)).join(', ')}`);
  }

  if (having.trim()) {
    lines.push(`HAVING ${having.trim()}`);
  }

  const validOrders = orders.filter((o) => o.columnRef.trim());
  if (validOrders.length > 0) {
    lines.push(`ORDER BY ${validOrders.map((o) => `${quoteColumnRef(o.columnRef, engine)} ${o.direction}`).join(', ')}`);
  }

  if (hasLimit && engine !== 'mssql') {
    if (engine === 'oracle' || engine === 'oceanbase_oracle') {
      lines.push(`FETCH FIRST ${limitNum} ROWS ONLY`);
    } else {
      lines.push(`LIMIT ${limitNum}`);
    }
  }

  return `${lines.join('\n')};`;
}

export interface VisualQueryBuilderProps {
  engine: DbEngine;
  completionIndex?: DbCompletionIndex;
  onApplySql: (sql: string, runImmediately?: boolean) => void;
  onCopySql?: (sql: string) => void;
}

export function VisualQueryBuilder({
  engine,
  completionIndex,
  onApplySql,
  onCopySql,
}: VisualQueryBuilderProps) {
  const availableTables = useMemo(() => completionIndex?.tables ?? [], [completionIndex?.tables]);
  const [pickTableName, setPickTableName] = useState('');
  const [tables, setTables] = useState<QbTableEntry[]>([]);
  const [selects, setSelects] = useState<QbSelectField[]>([]);
  const [distinct, setDistinct] = useState(false);
  const [wheres, setWheres] = useState<QbWhereItem[]>([]);
  const [groupBy, setGroupBy] = useState<string[]>([]);
  const [having, setHaving] = useState('');
  const [orders, setOrders] = useState<QbOrderItem[]>([]);
  const [limit, setLimit] = useState('100');

  const columnsByAlias = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const t of tables) {
      const meta = availableTables.find((a) => a.name === t.tableName && (!t.schema || a.schema === t.schema));
      map.set(t.alias, meta ? meta.columns.map((c) => c.name) : ['id']);
    }
    return map;
  }, [availableTables, tables]);

  const allColumnRefs = useMemo(() => {
    const refs: string[] = [];
    for (const t of tables) {
      const cols = columnsByAlias.get(t.alias) ?? [];
      for (const c of cols) refs.push(`${t.alias}.${c}`);
    }
    return refs;
  }, [columnsByAlias, tables]);

  const generatedSql = useMemo(
    () => generateBuilderSql({ engine, tables, selects, distinct, wheres, groupBy, having, orders, limit }),
    [distinct, engine, groupBy, having, limit, orders, selects, tables, wheres],
  );

  function addTable(tableNameRaw?: string) {
    const chosen = (tableNameRaw ?? pickTableName).trim() || availableTables[0]?.name;
    if (!chosen) return;
    const meta = availableTables.find((t) => t.name === chosen);
    const alias = `t${tables.length + 1}`;
    const prevAlias = tables[tables.length - 1]?.alias;
    const prevCols = prevAlias ? (columnsByAlias.get(prevAlias) ?? ['id']) : [];
    const newCols = meta ? meta.columns.map((c) => c.name) : ['id'];

    const entry: QbTableEntry = {
      uid: nextUid('tbl'),
      tableName: chosen,
      schema: meta?.schema,
      alias,
      ...(tables.length > 0
        ? {
            joinType: 'INNER',
            joinLeftRef: `${prevAlias}.${prevCols[0] ?? 'id'}`,
            joinRightCol: newCols[0] ?? 'id',
          }
        : {}),
    };
    setTables((prev) => [...prev, entry]);
    // Auto-select first 3 columns for convenience
    const initialCols = newCols.slice(0, 3);
    setSelects((prev) => [
      ...prev,
      ...initialCols.map((col) => ({
        uid: nextUid('sel'),
        tableAlias: alias,
        column: col,
        agg: '' as QbAggFn,
        alias: '',
      })),
    ]);
    setPickTableName('');
  }

  function removeTable(uid: string) {
    const target = tables.find((t) => t.uid === uid);
    if (!target) return;
    setTables((prev) => prev.filter((t) => t.uid !== uid));
    setSelects((prev) => prev.filter((s) => s.tableAlias !== target.alias));
    setWheres((prev) => prev.filter((w) => !w.columnRef.startsWith(`${target.alias}.`)));
    setGroupBy((prev) => prev.filter((g) => !g.startsWith(`${target.alias}.`)));
    setOrders((prev) => prev.filter((o) => !o.columnRef.startsWith(`${target.alias}.`)));
  }

  function toggleColumnSelected(tableAlias: string, column: string) {
    const exists = selects.find((s) => s.tableAlias === tableAlias && s.column === column && !s.agg);
    if (exists) {
      setSelects((prev) => prev.filter((s) => s.uid !== exists.uid));
    } else {
      setSelects((prev) => [...prev, { uid: nextUid('sel'), tableAlias, column, agg: '', alias: '' }]);
    }
  }

  function toggleGroupBy(ref: string) {
    setGroupBy((prev) => (prev.includes(ref) ? prev.filter((x) => x !== ref) : [...prev, ref]));
  }

  return (
    <div className="db-qb-pane" aria-label="可视化查询创建工具">
      <div className="db-qb-body">
        {/* 1. Tables & JOINs */}
        <section className="db-qb-section">
          <header className="db-qb-section-head">
            <strong>1. 选择数据表与 JOIN 关联</strong>
            <div className="db-toolbar-group">
              {availableTables.length > 0 ? (
                <select
                  aria-label="选择要加入查询的表"
                  value={pickTableName}
                  onChange={(e) => setPickTableName(e.currentTarget.value)}
                >
                  <option value="">选择表…</option>
                  {availableTables.map((t) => (
                    <option key={`${t.schema ?? ''}.${t.name}`} value={t.name}>
                      {t.schema ? `${t.schema}.${t.name}` : t.name}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  aria-label="手动输入表名"
                  placeholder="输入表名，如 orders"
                  value={pickTableName}
                  onChange={(e) => setPickTableName(e.currentTarget.value)}
                />
              )}
              <button type="button" className="db-tb-btn is-primary" onClick={() => addTable()}>
                <Plus size={13} aria-hidden="true" />添加表
              </button>
            </div>
          </header>

          {tables.length === 0 ? (
            <p className="db-muted-pad">请选择并添加一张或多张表以构建可视化查询。</p>
          ) : (
            <div className="db-qb-table-cards">
              {tables.map((t, idx) => {
                const cols = columnsByAlias.get(t.alias) ?? [];
                const prevRefs = tables
                  .slice(0, idx)
                  .flatMap((pt) => (columnsByAlias.get(pt.alias) ?? []).map((c) => `${pt.alias}.${c}`));
                return (
                  <div key={t.uid} className="db-qb-table-card">
                    <div className="db-qb-table-head">
                      <span>
                        <strong>{t.tableName}</strong> <Badge tone="info">AS {t.alias}</Badge>
                      </span>
                      <button type="button" className="db-icon-btn" aria-label={`移除表 ${t.tableName}`} onClick={() => removeTable(t.uid)}>
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </div>

                    {idx > 0 && (
                      <div className="db-qb-join-row">
                        <select
                          aria-label={`${t.alias} JOIN 类型`}
                          value={t.joinType ?? 'INNER'}
                          onChange={(e) => {
                            const jt = e.currentTarget.value as QbJoinType;
                            setTables((prev) => prev.map((x) => (x.uid === t.uid ? { ...x, joinType: jt } : x)));
                          }}
                        >
                          <option value="INNER">INNER JOIN</option>
                          <option value="LEFT">LEFT JOIN</option>
                          <option value="RIGHT">RIGHT JOIN</option>
                          <option value="FULL">FULL JOIN</option>
                        </select>
                        <span>ON</span>
                        <select
                          aria-label={`${t.alias} 左关联列`}
                          value={t.joinLeftRef ?? ''}
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            setTables((prev) => prev.map((x) => (x.uid === t.uid ? { ...x, joinLeftRef: val } : x)));
                          }}
                        >
                          {prevRefs.map((r) => <option key={r} value={r}>{r}</option>)}
                        </select>
                        <span>=</span>
                        <select
                          aria-label={`${t.alias} 右关联列`}
                          value={t.joinRightCol ?? ''}
                          onChange={(e) => {
                            const val = e.currentTarget.value;
                            setTables((prev) => prev.map((x) => (x.uid === t.uid ? { ...x, joinRightCol: val } : x)));
                          }}
                        >
                          {cols.map((c) => <option key={c} value={c}>{t.alias}.{c}</option>)}
                        </select>
                      </div>
                    )}

                    <div className="db-qb-col-chips">
                      {cols.map((col) => {
                        const checked = selects.some((s) => s.tableAlias === t.alias && s.column === col);
                        return (
                          <label key={col} className="db-qb-col-chip">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleColumnSelected(t.alias, col)}
                            />
                            <span>{col}</span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {/* 2. Projection & Aggregates */}
        {tables.length > 0 && (
          <section className="db-qb-section">
            <header className="db-qb-section-head">
              <strong>2. 投影列与聚合函数 (SELECT)</strong>
              <div className="db-toolbar-group">
                <label className="rd-check">
                  <input type="checkbox" checked={distinct} onChange={(e) => setDistinct(e.currentTarget.checked)} />
                  DISTINCT 去重
                </label>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => setSelects((prev) => [
                    ...prev,
                    { uid: nextUid('sel'), tableAlias: tables[0].alias, column: '*', agg: 'COUNT', alias: 'total_count' },
                  ])}
                >
                  <Plus size={12} aria-hidden="true" />添加聚合列
                </button>
              </div>
            </header>
            <div className="db-qb-list">
              {selects.map((sel) => {
                const cols = columnsByAlias.get(sel.tableAlias) ?? [];
                return (
                  <div key={sel.uid} className="db-filter-row">
                    <select
                      aria-label="投影表别名"
                      value={sel.tableAlias}
                      onChange={(e) => {
                        const a = e.currentTarget.value;
                        const nextCol = (columnsByAlias.get(a) ?? ['*'])[0];
                        setSelects((p) => p.map((x) => (x.uid === sel.uid ? { ...x, tableAlias: a, column: nextCol } : x)));
                      }}
                    >
                      {tables.map((t) => <option key={t.alias} value={t.alias}>{t.alias} ({t.tableName})</option>)}
                    </select>
                    <select
                      aria-label="投影列"
                      value={sel.column}
                      onChange={(e) => {
                        const c = e.currentTarget.value;
                        setSelects((p) => p.map((x) => (x.uid === sel.uid ? { ...x, column: c } : x)));
                      }}
                    >
                      <option value="*">*</option>
                      {cols.map((c) => <option key={c} value={c}>{c}</option>)}
                    </select>
                    <select
                      aria-label="聚合函数"
                      value={sel.agg}
                      onChange={(e) => {
                        const fn = e.currentTarget.value as QbAggFn;
                        setSelects((p) => p.map((x) => (x.uid === sel.uid ? { ...x, agg: fn } : x)));
                      }}
                    >
                      <option value="">无聚合</option>
                      <option value="COUNT">COUNT</option>
                      <option value="SUM">SUM</option>
                      <option value="AVG">AVG</option>
                      <option value="MIN">MIN</option>
                      <option value="MAX">MAX</option>
                    </select>
                    <input
                      aria-label="列别名"
                      placeholder="AS 别名（可选）"
                      value={sel.alias}
                      onChange={(e) => {
                        const v = e.currentTarget.value;
                        setSelects((p) => p.map((x) => (x.uid === sel.uid ? { ...x, alias: v } : x)));
                      }}
                    />
                    <button type="button" className="db-icon-btn" aria-label="移除投影列" onClick={() => setSelects((p) => p.filter((x) => x.uid !== sel.uid))}>
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* 3. WHERE, GROUP BY / HAVING, ORDER BY / LIMIT */}
        {tables.length > 0 && (
          <div className="db-qb-two-col">
            <section className="db-qb-section">
              <header className="db-qb-section-head">
                <strong>3. WHERE 筛选条件</strong>
                <button
                  type="button"
                  className="db-tb-btn"
                  onClick={() => setWheres((p) => [
                    ...p,
                    { uid: nextUid('wh'), logic: 'AND', columnRef: allColumnRefs[0] ?? `${tables[0].alias}.id`, op: '=', value: '' },
                  ])}
                >
                  <Plus size={12} aria-hidden="true" />添加条件
                </button>
              </header>
              {wheres.map((w, idx) => (
                <div key={w.uid} className="db-filter-row">
                  {idx > 0 && (
                    <select value={w.logic} onChange={(e) => { const v = e.currentTarget.value as 'AND' | 'OR'; setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, logic: v } : x))); }}>
                      <option value="AND">AND</option>
                      <option value="OR">OR</option>
                    </select>
                  )}
                  <select aria-label="WHERE 列" value={w.columnRef} onChange={(e) => { const v = e.currentTarget.value; setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, columnRef: v } : x))); }}>
                    {allColumnRefs.map((r) => <option key={r} value={r}>{r}</option>)}
                  </select>
                  <select aria-label="WHERE 操作符" value={w.op} onChange={(e) => { const v = e.currentTarget.value as QbWhereOp; setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, op: v } : x))); }}>
                    {(['=', '!=', '>', '>=', '<', '<=', 'LIKE', 'IN', 'IS NULL', 'IS NOT NULL'] as QbWhereOp[]).map((op) => (
                      <option key={op} value={op}>{op}</option>
                    ))}
                  </select>
                  {w.op !== 'IS NULL' && w.op !== 'IS NOT NULL' && (
                    <input aria-label="WHERE 值" placeholder="值或 :param" value={w.value} onChange={(e) => { const v = e.currentTarget.value; setWheres((p) => p.map((x) => (x.uid === w.uid ? { ...x, value: v } : x))); }} />
                  )}
                  <button type="button" className="db-icon-btn" aria-label="移除 WHERE 条件" onClick={() => setWheres((p) => p.filter((x) => x.uid !== w.uid))}>
                    <Trash2 size={12} aria-hidden="true" />
                  </button>
                </div>
              ))}
            </section>

            <section className="db-qb-section">
              <header className="db-qb-section-head">
                <strong>4. GROUP BY / HAVING / ORDER BY / LIMIT</strong>
              </header>
              <div className="db-qb-subblock">
                <span className="db-field-label">GROUP BY 分组列</span>
                <div className="db-qb-col-chips">
                  {allColumnRefs.slice(0, 20).map((ref) => (
                    <label key={ref} className="db-qb-col-chip">
                      <input type="checkbox" checked={groupBy.includes(ref)} onChange={() => toggleGroupBy(ref)} />
                      <span>{ref}</span>
                    </label>
                  ))}
                </div>
                <input
                  aria-label="HAVING 条件"
                  placeholder="HAVING 表达式（可选），如 COUNT(*) > 1"
                  value={having}
                  onChange={(e) => setHaving(e.currentTarget.value)}
                />
              </div>

              <div className="db-qb-subblock">
                <div className="db-qb-section-head">
                  <span className="db-field-label">ORDER BY 与 LIMIT</span>
                  <button
                    type="button"
                    className="db-tb-btn"
                    onClick={() => setOrders((p) => [...p, { uid: nextUid('ord'), columnRef: allColumnRefs[0] ?? `${tables[0].alias}.id`, direction: 'DESC' }])}
                  >
                    <Plus size={12} aria-hidden="true" />添加排序
                  </button>
                </div>
                {orders.map((o) => (
                  <div key={o.uid} className="db-filter-row">
                    <select aria-label="排序列" value={o.columnRef} onChange={(e) => { const v = e.currentTarget.value; setOrders((p) => p.map((x) => (x.uid === o.uid ? { ...x, columnRef: v } : x))); }}>
                      {allColumnRefs.map((r) => <option key={r} value={r}>{r}</option>)}
                    </select>
                    <select aria-label="排序方向" value={o.direction} onChange={(e) => { const v = e.currentTarget.value as 'ASC' | 'DESC'; setOrders((p) => p.map((x) => (x.uid === o.uid ? { ...x, direction: v } : x))); }}>
                      <option value="ASC">升序 (ASC)</option>
                      <option value="DESC">降序 (DESC)</option>
                    </select>
                    <button type="button" className="db-icon-btn" aria-label="移除排序" onClick={() => setOrders((p) => p.filter((x) => x.uid !== o.uid))}>
                      <Trash2 size={12} aria-hidden="true" />
                    </button>
                  </div>
                ))}
                <label className="db-qb-limit-row">
                  <span>LIMIT 行数上限</span>
                  <input
                    type="number"
                    min={0}
                    aria-label="LIMIT 行数"
                    value={limit}
                    placeholder="留空不限制"
                    onChange={(e) => setLimit(e.currentTarget.value)}
                  />
                </label>
              </div>
            </section>
          </div>
        )}
      </div>

      {/* Live SQL Preview & Actions */}
      <div className="db-qb-preview">
        <div className="db-qb-preview-head">
          <span><Code2 size={13} aria-hidden="true" /> 实时生成 SQL（{engine.toUpperCase()} 方言）</span>
          <div className="db-toolbar-group">
            {onCopySql && (
              <button type="button" className="db-tb-btn" disabled={tables.length === 0} onClick={() => onCopySql(generatedSql)}>
                <Copy size={13} aria-hidden="true" />复制 SQL
              </button>
            )}
            <button type="button" className="db-tb-btn" disabled={tables.length === 0} onClick={() => onApplySql(generatedSql, false)}>
              <Wand2 size={13} aria-hidden="true" />回填 SQL 编辑器
            </button>
            <button type="button" className="db-tb-btn is-primary" disabled={tables.length === 0} onClick={() => onApplySql(generatedSql, true)}>
              <Play size={13} aria-hidden="true" />回填并运行
            </button>
          </div>
        </div>
        <pre className="db-ddl-pre" aria-label="可视化生成的 SQL">{generatedSql}</pre>
      </div>
    </div>
  );
}
