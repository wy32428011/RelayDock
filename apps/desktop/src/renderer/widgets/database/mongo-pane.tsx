import { useCallback, useEffect, useMemo, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, ChevronDown, ChevronRight,
  Code2, Copy, Download, FileBox, GitBranch, Key, Layers, Lock, Play, Plus, RefreshCw,
  Save, Search, ShieldCheck, Table2, Trash2, TreePine, Upload,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbMongoGridFsFile,
  DbMongoIndexInfo,
  DbMongoMutateOp,
  DbMongoValidationAction,
  DbMongoValidationLevel,
  DbSessionSummary,
} from '@relaydock/protocol';
import { bytesLabel, extractFaultCode, faultText, timeLabel } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import { isDangerousConfirmationError, isMongoEmptyFilter, sanitizeDefaultFileName, splitFileNameExt } from './utils';

type MongoSubTab = 'documents' | 'aggregate' | 'indexes' | 'gridfs';
type MongoDocView = 'tree' | 'json' | 'table';

const AGG_STAGE_TEMPLATES: ReadonlyArray<{ operator: string; label: string; template: string }> = [
  { operator: '$match', label: '$match 筛选', template: '{ "status": "active" }' },
  { operator: '$group', label: '$group 分组聚合', template: '{ "_id": "$category", "count": { "$sum": 1 } }' },
  { operator: '$project', label: '$project 字段投影', template: '{ "_id": 1, "name": 1 }' },
  { operator: '$sort', label: '$sort 排序', template: '{ "createdAt": -1 }' },
  { operator: '$limit', label: '$limit 限制条数', template: '50' },
  { operator: '$unwind', label: '$unwind 展开数组', template: '"$tags"' },
  { operator: '$lookup', label: '$lookup 关联集合', template: '{ "from": "users", "localField": "userId", "foreignField": "_id", "as": "user" }' },
];

interface AggStageItem {
  uid: string;
  operator: string;
  bodyJson: string;
  enabled: boolean;
}

let stageSeq = 1;

function flattenDocument(doc: unknown, prefix = '', out: Record<string, string> = {}): Record<string, string> {
  if (doc === null || doc === undefined) {
    if (prefix) out[prefix] = 'null';
    return out;
  }
  if (typeof doc !== 'object' || Array.isArray(doc)) {
    if (prefix) out[prefix] = typeof doc === 'object' ? JSON.stringify(doc) : String(doc);
    return out;
  }
  const entries = Object.entries(doc as Record<string, unknown>);
  if (entries.length === 0 && prefix) {
    out[prefix] = '{}';
    return out;
  }
  // Keep Extended JSON primitives like {$oid: "..."} compact
  if (entries.length === 1 && entries[0][0].startsWith('$')) {
    out[prefix || entries[0][0]] = JSON.stringify(doc);
    return out;
  }
  for (const [k, v] of entries) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v as Record<string, unknown>).length <= 6) {
      const innerKeys = Object.keys(v as Record<string, unknown>);
      if (innerKeys.length === 1 && innerKeys[0].startsWith('$')) {
        out[key] = JSON.stringify(v);
      } else {
        flattenDocument(v, key, out);
      }
    } else if (v === null || v === undefined) {
      out[key] = 'null';
    } else if (typeof v === 'object') {
      out[key] = JSON.stringify(v);
    } else {
      out[key] = String(v);
    }
  }
  return out;
}

function JsonTreeNode({ label, value, depth = 0 }: { label: string; value: unknown; depth?: number }) {
  const [open, setOpen] = useState(depth < 2);
  const isObj = Boolean(value && typeof value === 'object');
  if (!isObj) {
    const typeClass = value === null ? 'is-null' : typeof value === 'number' ? 'is-num' : typeof value === 'boolean' ? 'is-bool' : 'is-str';
    return (
      <div className="db-json-leaf" style={{ paddingInlineStart: `${depth * 14}px` }}>
        <span className="db-json-key">{label}:</span>{' '}
        <span className={`db-json-val ${typeClass}`}>{value === null ? 'null' : typeof value === 'string' ? `"${value}"` : String(value)}</span>
      </div>
    );
  }
  const entries = Array.isArray(value)
    ? value.map((item, i) => [String(i), item] as const)
    : Object.entries(value as Record<string, unknown>);
  const summary = Array.isArray(value) ? `Array(${entries.length})` : `Object(${entries.length})`;
  return (
    <div className="db-json-branch">
      <button
        type="button"
        className="db-json-toggle"
        style={{ paddingInlineStart: `${depth * 14}px` }}
        onClick={() => setOpen((v) => !v)}
      >
        {open ? <ChevronDown size={11} aria-hidden="true" /> : <ChevronRight size={11} aria-hidden="true" />}
        <span className="db-json-key">{label}</span>
        <small className="db-json-summary">{summary}</small>
      </button>
      {open && entries.map(([k, v]) => (
        <JsonTreeNode key={k} label={k} value={v} depth={depth + 1} />
      ))}
    </div>
  );
}

export interface DbMongoPaneProps {
  api: Bridge;
  connection: DbConnection;
  session?: DbSessionSummary;
  database: string;
  collection?: string;
  initialSubTab?: MongoSubTab;
  onEnsureSession: () => Promise<DbSessionSummary>;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbMongoPane({
  api,
  connection,
  session,
  database,
  collection: initialCollection = '',
  initialSubTab = 'documents',
  onEnsureSession,
  onLog,
}: DbMongoPaneProps) {
  const [subTab, setSubTab] = useState<MongoSubTab>(initialSubTab);
  const [collection, setCollection] = useState(initialCollection);
  const [collections, setCollections] = useState<string[]>([]);

  // Documents state
  const [docView, setDocView] = useState<MongoDocView>('tree');
  const [filterJson, setFilterJson] = useState('{}');
  const [projectionJson, setProjectionJson] = useState('');
  const [sortJson, setSortJson] = useState('');
  const [skip, setSkip] = useState(0);
  const [limit, setLimit] = useState(50);
  const [documents, setDocuments] = useState<unknown[]>([]);
  const [totalEstimate, setTotalEstimate] = useState<number>();
  const [hasMore, setHasMore] = useState(false);
  const [docElapsedMs, setDocElapsedMs] = useState<number>();
  const [docExplain, setDocExplain] = useState<unknown>();
  const [loadingDocs, setLoadingDocs] = useState(false);

  // Mutate modal state
  const [mutateModal, setMutateModal] = useState<{
    op: DbMongoMutateOp;
    filterJson: string;
    documentJson: string;
    updateJson: string;
    upsert: boolean;
  }>();
  const [dangerMutateConfirm, setDangerMutateConfirm] = useState<{
    op: DbMongoMutateOp;
    filterJson: string;
    documentJson?: string;
    updateJson?: string;
    upsert?: boolean;
  }>();

  // Aggregation state
  const [stages, setStages] = useState<AggStageItem[]>([
    { uid: `stg-${stageSeq++}`, operator: '$match', bodyJson: '{}', enabled: true },
    { uid: `stg-${stageSeq++}`, operator: '$limit', bodyJson: '50', enabled: true },
  ]);
  const [addStageOp, setAddStageOp] = useState('$group');
  const [aggDocs, setAggDocs] = useState<unknown[]>([]);
  const [aggStageCount, setAggStageCount] = useState<number>();
  const [aggElapsedMs, setAggElapsedMs] = useState<number>();
  const [aggExplain, setAggExplain] = useState<unknown>();
  const [aggBusy, setAggBusy] = useState(false);

  // Indexes & Validation state
  const [indexes, setIndexes] = useState<DbMongoIndexInfo[]>([]);
  const [loadingIndexes, setLoadingIndexes] = useState(false);
  const [newIdxName, setNewIdxName] = useState('');
  const [newIdxKeys, setNewIdxKeys] = useState('{ "createdAt": -1 }');
  const [newIdxUnique, setNewIdxUnique] = useState(false);
  const [newIdxSparse, setNewIdxSparse] = useState(false);
  const [newIdxTtl, setNewIdxTtl] = useState('');
  const [validatorJson, setValidatorJson] = useState('{}');
  const [validationLevel, setValidationLevel] = useState<DbMongoValidationLevel>('moderate');
  const [validationAction, setValidationAction] = useState<DbMongoValidationAction>('error');
  const [loadingVal, setLoadingVal] = useState(false);

  // GridFS state
  const [bucket, setBucket] = useState('fs');
  const [gridFilter, setGridFilter] = useState('');
  const [gridFiles, setGridFiles] = useState<DbMongoGridFsFile[]>([]);
  const [loadingGrid, setLoadingGrid] = useState(false);
  const [deleteGridTarget, setDeleteGridTarget] = useState<DbMongoGridFsFile>();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  const readOnly = Boolean(connection.readOnly || session?.readOnly);

  // Load collections list
  useEffect(() => {
    let live = true;
    api.call('db.meta.listObjects', {
      connectionId: connection.id,
      ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
      database,
      kind: 'collection',
      limit: 500,
    })
      .then((res) => {
        if (!live) return;
        const names = (res.items ?? []).map((i) => i.name);
        setCollections(names);
        if (!collection && names.length > 0) setCollection(names[0]);
      })
      .catch(() => {});
    return () => { live = false; };
  }, [api, connection.id, database, session?.sessionId]);

  const runFind = useCallback(async (opts?: { nextSkip?: number; nextLimit?: number; explain?: boolean }) => {
    if (!collection.trim()) return;
    setLoadingDocs(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.find', {
        sessionId: activeSession.sessionId,
        database,
        collection: collection.trim(),
        ...(filterJson.trim() ? { filterJson: filterJson.trim() } : {}),
        ...(projectionJson.trim() ? { projectionJson: projectionJson.trim() } : {}),
        ...(sortJson.trim() ? { sortJson: sortJson.trim() } : {}),
        skip: opts?.nextSkip ?? skip,
        limit: opts?.nextLimit ?? limit,
        ...(opts?.explain ? { explain: true } : {}),
      });
      setDocuments(res.documents ?? []);
      setTotalEstimate(res.totalEstimate);
      setHasMore(res.hasMore);
      setDocElapsedMs(res.elapsedMs);
      setDocExplain(opts?.explain ? res.explain : undefined);
      onLog?.('info', `${database}.${collection}`, `查询返回 ${res.documents.length} 条文档（${res.elapsedMs} ms）`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoadingDocs(false);
    }
  }, [api, collection, database, filterJson, limit, onEnsureSession, onLog, projectionJson, session, skip, sortJson]);

  const loadIndexesAndValidation = useCallback(async () => {
    if (!collection.trim()) return;
    setLoadingIndexes(true);
    setLoadingVal(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const [idxRes, valRes] = await Promise.all([
        api.call('db.mongo.indexes', { sessionId: activeSession.sessionId, database, collection: collection.trim(), action: 'list' }),
        api.call('db.mongo.validation', { sessionId: activeSession.sessionId, database, collection: collection.trim(), action: 'get' }).catch(() => undefined),
      ]);
      setIndexes(idxRes.indexes ?? []);
      if (valRes) {
        setValidatorJson(valRes.validatorJson || '{}');
        if (valRes.validationLevel === 'off' || valRes.validationLevel === 'strict' || valRes.validationLevel === 'moderate') {
          setValidationLevel(valRes.validationLevel);
        }
        if (valRes.validationAction === 'error' || valRes.validationAction === 'warn') {
          setValidationAction(valRes.validationAction);
        }
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoadingIndexes(false);
      setLoadingVal(false);
    }
  }, [api, collection, database, onEnsureSession, session]);

  const loadGridFs = useCallback(async () => {
    setLoadingGrid(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.gridfs.list', {
        sessionId: activeSession.sessionId,
        database,
        bucket: bucket.trim() || 'fs',
        limit: 100,
        skip: 0,
        ...(gridFilter.trim() ? { filterName: gridFilter.trim() } : {}),
      });
      setGridFiles(res.files ?? []);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoadingGrid(false);
    }
  }, [api, bucket, database, gridFilter, onEnsureSession, session]);

  useEffect(() => {
    if (subTab === 'documents' && collection) void runFind();
    else if (subTab === 'indexes' && collection) void loadIndexesAndValidation();
    else if (subTab === 'gridfs') void loadGridFs();
  }, [subTab, collection]);

  async function executeMutate(params: {
    op: DbMongoMutateOp;
    filterJson?: string;
    documentJson?: string;
    updateJson?: string;
    upsert?: boolean;
    confirmed?: boolean;
  }) {
    if (readOnly) {
      setError('当前 MongoDB 连接处于只读模式，禁止写操作。');
      return;
    }
    const isRisky = (params.op === 'deleteMany' || params.op === 'updateMany' || params.op === 'deleteOne') && isMongoEmptyFilter(params.filterJson);
    if (isRisky && !params.confirmed) {
      setDangerMutateConfirm({
        op: params.op,
        filterJson: params.filterJson || '{}',
        documentJson: params.documentJson,
        updateJson: params.updateJson,
        upsert: params.upsert,
      });
      return;
    }
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.mutate', {
        sessionId: activeSession.sessionId,
        database,
        collection: collection.trim(),
        op: params.op,
        ...(params.filterJson?.trim() ? { filterJson: params.filterJson.trim() } : {}),
        ...(params.documentJson?.trim() ? { documentJson: params.documentJson.trim() } : {}),
        ...(params.updateJson?.trim() ? { updateJson: params.updateJson.trim() } : {}),
        ...(params.upsert ? { upsert: true } : {}),
        ...(params.confirmed ? { confirmed: true } : {}),
      });
      setMutateModal(undefined);
      setDangerMutateConfirm(undefined);
      const summary = `${params.op} 完成：匹配 ${res.matchedCount}，修改 ${res.modifiedCount}，删除 ${res.deletedCount}${res.insertedIds?.length ? `，插入 ${res.insertedIds.length}` : ''}（${res.elapsedMs} ms）。`;
      setFeedback(summary);
      onLog?.('success', `${database}.${collection}`, summary);
      await runFind();
    } catch (cause) {
      const code = extractFaultCode(cause);
      if (!params.confirmed && isDangerousConfirmationError(code)) {
        setDangerMutateConfirm({
          op: params.op,
          filterJson: params.filterJson || '{}',
          documentJson: params.documentJson,
          updateJson: params.updateJson,
          upsert: params.upsert,
        });
      } else {
        setError(faultText(cause));
      }
    } finally {
      setBusy(false);
    }
  }

  const pipelineJsonText = useMemo(() => {
    const enabled = stages.filter((s) => s.enabled);
    const parts = enabled.map((s) => `{ "${s.operator}": ${s.bodyJson.trim() || '{}'} }`);
    return `[\n  ${parts.join(',\n  ')}\n]`;
  }, [stages]);

  async function runAggregate(explain = false) {
    if (!collection.trim()) { setError('请先选择目标集合。'); return; }
    try {
      JSON.parse(pipelineJsonText);
    } catch {
      setError('聚合管道 JSON 语法有误，请检查各阶段内容。');
      return;
    }
    setAggBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.aggregate', {
        sessionId: activeSession.sessionId,
        database,
        collection: collection.trim(),
        pipelineJson: pipelineJsonText,
        maxDocs: 200,
        ...(explain ? { explain: true } : {}),
      });
      setAggDocs(res.documents ?? []);
      setAggStageCount(res.stageCount);
      setAggElapsedMs(res.elapsedMs);
      setAggExplain(explain ? res.explain : undefined);
      onLog?.('info', `${database}.${collection}`, `聚合管道 (${res.stageCount} 阶段) 返回 ${res.documents.length} 条结果`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setAggBusy(false);
    }
  }

  function addAggStage() {
    const tpl = AGG_STAGE_TEMPLATES.find((t) => t.operator === addStageOp) ?? AGG_STAGE_TEMPLATES[0];
    setStages((prev) => [...prev, { uid: `stg-${stageSeq++}`, operator: tpl.operator, bodyJson: tpl.template, enabled: true }]);
  }

  function moveStage(index: number, delta: -1 | 1) {
    setStages((prev) => {
      const next = index + delta;
      if (next < 0 || next >= prev.length) return prev;
      const copy = [...prev];
      const [item] = copy.splice(index, 1);
      copy.splice(next, 0, item);
      return copy;
    });
  }

  async function handleCreateIndex(e: FormEvent) {
    e.preventDefault();
    if (readOnly || !collection.trim() || !newIdxKeys.trim()) return;
    setBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const ttl = newIdxTtl.trim() ? Number(newIdxTtl) : undefined;
      await api.call('db.mongo.indexes', {
        sessionId: activeSession.sessionId,
        database,
        collection: collection.trim(),
        action: 'create',
        ...(newIdxName.trim() ? { name: newIdxName.trim() } : {}),
        keysJson: newIdxKeys.trim(),
        unique: newIdxUnique,
        sparse: newIdxSparse,
        ...(ttl !== undefined && Number.isFinite(ttl) && ttl >= 0 ? { ttlSeconds: Math.floor(ttl) } : {}),
      });
      setNewIdxName('');
      setFeedback('已创建 MongoDB 索引。');
      await loadIndexesAndValidation();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleDropIndex(name: string) {
    if (readOnly || name === '_id_') return;
    setBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      await api.call('db.mongo.indexes', {
        sessionId: activeSession.sessionId,
        database,
        collection: collection.trim(),
        action: 'drop',
        name,
      });
      setFeedback(`已删除索引 ${name}。`);
      await loadIndexesAndValidation();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveValidation(e: FormEvent) {
    e.preventDefault();
    if (readOnly || !collection.trim()) return;
    setBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      await api.call('db.mongo.validation', {
        sessionId: activeSession.sessionId,
        database,
        collection: collection.trim(),
        action: 'set',
        validatorJson: validatorJson.trim() || '{}',
        validationLevel,
        validationAction,
      });
      setFeedback('已更新集合 Schema 校验规则。');
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleGridFsUpload() {
    if (readOnly || busy) return;
    setBusy(true);
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbBlobImport' });
      if (!picked) return;
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.gridfs.upload', {
        sessionId: activeSession.sessionId,
        database,
        bucket: bucket.trim() || 'fs',
        filename: picked.name,
        fileToken: picked.token,
      });
      setFeedback(`已上传 GridFS 文件 ${res.file.filename}（${bytesLabel(res.file.length)}）。`);
      await loadGridFs();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleGridFsDownload(file: DbMongoGridFsFile) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const { stem, ext } = splitFileNameExt(file.filename);
      const picked = await api.call('dialog.pick', {
        purpose: 'dbBlobExport',
        defaultName: sanitizeDefaultFileName(stem, ext || '.bin', 'gridfs_file'),
      });
      if (!picked) return;
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.gridfs.download', {
        sessionId: activeSession.sessionId,
        database,
        bucket: bucket.trim() || 'fs',
        fileId: file.id,
        outputToken: picked.token,
      });
      setFeedback(`已下载 ${res.filename} 至 ${picked.name}（${bytesLabel(res.bytesWritten)}）。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleGridFsDelete(file: DbMongoGridFsFile) {
    if (readOnly || busy) return;
    setBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      await api.call('db.mongo.gridfs.delete', {
        sessionId: activeSession.sessionId,
        database,
        bucket: bucket.trim() || 'fs',
        fileId: file.id,
        confirmed: true,
      });
      setDeleteGridTarget(undefined);
      setFeedback(`已删除 GridFS 文件 ${file.filename}。`);
      await loadGridFs();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  const flattenedTable = useMemo(() => {
    const rows = documents.map((doc) => flattenDocument(doc));
    const colSet = new Set<string>();
    for (const r of rows) {
      for (const k of Object.keys(r)) colSet.add(k);
    }
    return { cols: Array.from(colSet).slice(0, 40), rows };
  }, [documents]);

  return (
    <div className="db-mongo-pane" aria-label={`MongoDB 工作台 ${database}`}>
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <strong>{connection.name} / {database}</strong>
          {subTab !== 'gridfs' && (
            collections.length > 0 ? (
              <select
                aria-label="选择 MongoDB 集合"
                className="db-tb-select"
                value={collection}
                onChange={(e) => { setCollection(e.currentTarget.value); setSkip(0); }}
              >
                {collections.map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            ) : (
              <input
                aria-label="集合名称"
                className="db-designer-name-input"
                value={collection}
                placeholder="输入集合名…"
                onChange={(e) => setCollection(e.currentTarget.value)}
              />
            )
          )}
          <span className="db-tb-sep" />
          <div className="db-toolbar-group" role="tablist" aria-label="MongoDB 工作台子页签">
            {([
              ['documents', '文档', Code2],
              ['aggregate', '聚合管道', Layers],
              ['indexes', '索引与校验', Key],
              ['gridfs', 'GridFS', FileBox],
            ] as const).map(([id, label, Icon]) => (
              <button
                key={id}
                type="button"
                role="tab"
                aria-selected={subTab === id}
                className={`db-tb-btn${subTab === id ? ' is-active' : ''}`}
                onClick={() => setSubTab(id)}
              >
                <Icon size={13} aria-hidden="true" /><span>{label}</span>
              </button>
            ))}
          </div>
        </div>
        <div className="db-toolbar-group">
          {readOnly && <Badge tone="warn"><Lock size={12} aria-hidden="true" />只读</Badge>}
          {totalEstimate !== undefined && subTab === 'documents' && <span className="db-muted-chip">估算 {totalEstimate} 条</span>}
        </div>
      </div>

      {error && <div className="db-inline-banner"><Notice tone="error">{error}</Notice></div>}
      {feedback && <div className="db-inline-banner"><Notice tone="good">{feedback}</Notice></div>}

      {/* 1. Documents Tab */}
      {subTab === 'documents' && (
        <div className="db-mongo-section">
          <form
            className="db-mongo-query-bar"
            onSubmit={(e) => { e.preventDefault(); setSkip(0); void runFind({ nextSkip: 0 }); }}
          >
            <label>
              <span>Filter</span>
              <input aria-label="MongoDB 筛选条件 JSON" value={filterJson} placeholder="{}" onChange={(e) => setFilterJson(e.currentTarget.value)} />
            </label>
            <label>
              <span>Projection</span>
              <input aria-label="MongoDB 投影 JSON" value={projectionJson} placeholder="{ name: 1 }" onChange={(e) => setProjectionJson(e.currentTarget.value)} />
            </label>
            <label>
              <span>Sort</span>
              <input aria-label="MongoDB 排序 JSON" value={sortJson} placeholder="{ _id: -1 }" onChange={(e) => setSortJson(e.currentTarget.value)} />
            </label>
            <button type="submit" className="db-tb-btn is-primary" disabled={loadingDocs || !collection.trim()}>
              {loadingDocs ? <Spinner /> : <Search size={13} aria-hidden="true" />}查询
            </button>
            <button type="button" className="db-tb-btn" disabled={loadingDocs || !collection.trim()} onClick={() => void runFind({ explain: true })}>
              <GitBranch size={13} aria-hidden="true" />explain()
            </button>
          </form>

          <div className="db-res-grid-bar">
            <div className="db-toolbar-group">
              <button type="button" className={`db-tb-btn${docView === 'tree' ? ' is-active' : ''}`} onClick={() => setDocView('tree')}>
                <TreePine size={13} aria-hidden="true" />树形
              </button>
              <button type="button" className={`db-tb-btn${docView === 'json' ? ' is-active' : ''}`} onClick={() => setDocView('json')}>
                <Code2 size={13} aria-hidden="true" />JSON
              </button>
              <button type="button" className={`db-tb-btn${docView === 'table' ? ' is-active' : ''}`} onClick={() => setDocView('table')}>
                <Table2 size={13} aria-hidden="true" />展开表格
              </button>
              {docElapsedMs !== undefined && <span className="db-muted-chip">{documents.length} 条 · {docElapsedMs} ms</span>}
            </div>
            <div className="db-toolbar-group">
              <button
                type="button"
                className="db-tb-btn is-primary"
                disabled={readOnly || !collection.trim()}
                onClick={() => setMutateModal({ op: 'insertOne', filterJson: '{}', documentJson: '{\n  "name": ""\n}', updateJson: '{ "$set": {} }', upsert: false })}
              >
                <Plus size={13} aria-hidden="true" />插入文档
              </button>
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || !collection.trim()}
                onClick={() => setMutateModal({ op: 'updateMany', filterJson, documentJson: '{}', updateJson: '{ "$set": {} }', upsert: false })}
              >
                批量更新
              </button>
              <button
                type="button"
                className="db-tb-btn is-danger"
                disabled={readOnly || !collection.trim()}
                onClick={() => void executeMutate({ op: 'deleteMany', filterJson })}
              >
                <Trash2 size={13} aria-hidden="true" />按条件删除
              </button>
            </div>
          </div>

          {docExplain !== undefined && (
            <div className="db-mongo-explain-box">
              <div className="db-designer-bar">
                <strong>
                  查询执行计划 (explain)
                  {JSON.stringify(docExplain).includes('COLLSCAN') && <Badge tone="error">COLLSCAN 全集合扫描</Badge>}
                  {JSON.stringify(docExplain).includes('IXSCAN') && <Badge tone="good">IXSCAN 索引扫描</Badge>}
                </strong>
                <button type="button" className="db-tb-btn" onClick={() => setDocExplain(undefined)}>收起 Explain</button>
              </div>
              <pre className="db-ddl-pre">{JSON.stringify(docExplain, null, 2)}</pre>
            </div>
          )}

          <div className="db-mongo-docs-scroll">
            {loadingDocs && documents.length === 0 ? (
              <p className="rd-loading db-pad"><Spinner />正在读取文档…</p>
            ) : documents.length === 0 ? (
              <div className="db-pad">
                <EmptyState icon={<Code2 size={18} />} title="未查询到匹配文档">可调整 Filter JSON 或插入新文档。</EmptyState>
              </div>
            ) : docView === 'tree' ? (
              <div className="db-mongo-tree-list">
                {documents.map((doc, idx) => {
                  const docObj = doc && typeof doc === 'object' ? (doc as Record<string, unknown>) : undefined;
                  const idVal = docObj?._id;
                  const idFilter = idVal !== undefined ? JSON.stringify({ _id: idVal }) : '{}';
                  return (
                    <article key={idx} className="db-mongo-doc-card">
                      <header className="db-mongo-doc-head">
                        <span>#{skip + idx + 1}{idVal !== undefined ? ` · _id: ${typeof idVal === 'object' ? JSON.stringify(idVal) : String(idVal)}` : ''}</span>
                        <div className="db-toolbar-group">
                          <button type="button" className="db-tb-btn" onClick={() => void writeClipboardText(api, JSON.stringify(doc, null, 2)).then(() => setFeedback('已复制文档 JSON'))}>
                            <Copy size={12} aria-hidden="true" />复制
                          </button>
                          {!readOnly && (
                            <>
                              <button
                                type="button"
                                className="db-tb-btn"
                                onClick={() => setMutateModal({ op: 'replaceOne', filterJson: idFilter, documentJson: JSON.stringify(doc, null, 2), updateJson: '{ "$set": {} }', upsert: false })}
                              >
                                编辑
                              </button>
                              <button
                                type="button"
                                className="db-tb-btn is-danger"
                                onClick={() => void executeMutate({ op: 'deleteOne', filterJson: idFilter, confirmed: idVal !== undefined })}
                              >
                                删除
                              </button>
                            </>
                          )}
                        </div>
                      </header>
                      <JsonTreeNode label={`Document[${skip + idx + 1}]`} value={doc} />
                    </article>
                  );
                })}
              </div>
            ) : docView === 'json' ? (
              <pre className="db-ddl-pre db-mongo-raw-json">{JSON.stringify(documents, null, 2)}</pre>
            ) : (
              <div className="db-grid-scroll">
                <table className="db-data-table">
                  <thead>
                    <tr>
                      <th className="db-row-num-th">#</th>
                      {flattenedTable.cols.map((c) => <th key={c}>{c}</th>)}
                    </tr>
                  </thead>
                  <tbody>
                    {flattenedTable.rows.map((row, ri) => (
                      <tr key={ri}>
                        <td className="db-row-num-td">{skip + ri + 1}</td>
                        {flattenedTable.cols.map((c) => <td key={c}>{row[c] ?? <span className="db-null-tag">∅</span>}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <footer className="db-grid-footer">
            <div className="db-pager">
              <button type="button" className="db-tb-btn" disabled={loadingDocs || skip === 0} onClick={() => { const next = Math.max(0, skip - limit); setSkip(next); void runFind({ nextSkip: next }); }}>
                <ArrowLeft size={13} aria-hidden="true" />上一页
              </button>
              <span>跳过 {skip} · 每页 {limit}</span>
              <button type="button" className="db-tb-btn" disabled={loadingDocs || !hasMore} onClick={() => { const next = skip + limit; setSkip(next); void runFind({ nextSkip: next }); }}>
                下一页<ArrowRight size={13} aria-hidden="true" />
              </button>
              <select aria-label="每页文档数" value={limit} onChange={(e) => { const nl = Number(e.currentTarget.value); setLimit(nl); setSkip(0); void runFind({ nextSkip: 0, nextLimit: nl }); }}>
                {[20, 50, 100, 200].map((n) => <option key={n} value={n}>{n} 条/页</option>)}
              </select>
            </div>
          </footer>
        </div>
      )}

      {/* 2. Aggregation Pipeline Tab */}
      {subTab === 'aggregate' && (
        <div className="db-mongo-section db-mongo-agg">
          <div className="db-mongo-agg-builder">
            <div className="db-designer-bar">
              <strong>可视化聚合管道阶段 ({stages.filter((s) => s.enabled).length}/{stages.length})</strong>
              <div className="db-toolbar-group">
                <select aria-label="选择聚合阶段类型" value={addStageOp} onChange={(e) => setAddStageOp(e.currentTarget.value)}>
                  {AGG_STAGE_TEMPLATES.map((t) => <option key={t.operator} value={t.operator}>{t.label}</option>)}
                </select>
                <button type="button" className="db-tb-btn" onClick={addAggStage}>
                  <Plus size={13} aria-hidden="true" />添加阶段
                </button>
                <button type="button" className="db-tb-btn" disabled={aggBusy} onClick={() => void runAggregate(true)}>
                  <GitBranch size={13} aria-hidden="true" />Explain
                </button>
                <button type="button" className="db-tb-btn is-primary" disabled={aggBusy} onClick={() => void runAggregate(false)}>
                  {aggBusy ? <Spinner /> : <Play size={13} aria-hidden="true" />}运行管道
                </button>
              </div>
            </div>

            <div className="db-agg-stages">
              {stages.map((stg, idx) => (
                <div key={stg.uid} className={`db-agg-stage-card${stg.enabled ? '' : ' is-disabled'}`}>
                  <div className="db-agg-stage-head">
                    <div className="db-toolbar-group">
                      <input
                        type="checkbox"
                        aria-label={`启用阶段 ${idx + 1}`}
                        checked={stg.enabled}
                        onChange={(e) => {
                          const v = e.currentTarget.checked;
                          setStages((p) => p.map((x) => (x.uid === stg.uid ? { ...x, enabled: v } : x)));
                        }}
                      />
                      <Badge tone="info">#{idx + 1} {stg.operator}</Badge>
                      <select
                        aria-label={`阶段 ${idx + 1} 操作符`}
                        value={stg.operator}
                        onChange={(e) => {
                          const op = e.currentTarget.value;
                          setStages((p) => p.map((x) => (x.uid === stg.uid ? { ...x, operator: op } : x)));
                        }}
                      >
                        {AGG_STAGE_TEMPLATES.map((t) => <option key={t.operator} value={t.operator}>{t.operator}</option>)}
                      </select>
                    </div>
                    <div className="db-toolbar-group">
                      <button type="button" className="db-icon-btn" aria-label={`上移阶段 ${idx + 1}`} disabled={idx === 0} onClick={() => moveStage(idx, -1)}>
                        <ArrowUp size={12} aria-hidden="true" />
                      </button>
                      <button type="button" className="db-icon-btn" aria-label={`下移阶段 ${idx + 1}`} disabled={idx === stages.length - 1} onClick={() => moveStage(idx, 1)}>
                        <ArrowDown size={12} aria-hidden="true" />
                      </button>
                      <button type="button" className="db-icon-btn" aria-label={`删除阶段 ${idx + 1}`} onClick={() => setStages((p) => p.filter((x) => x.uid !== stg.uid))}>
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                  <textarea
                    rows={3}
                    className="db-cell-textarea"
                    aria-label={`阶段 ${idx + 1} JSON 参数`}
                    value={stg.bodyJson}
                    onChange={(e) => {
                      const v = e.currentTarget.value;
                      setStages((p) => p.map((x) => (x.uid === stg.uid ? { ...x, bodyJson: v } : x)));
                    }}
                  />
                </div>
              ))}
            </div>
          </div>

          <div className="db-mongo-agg-result">
            <div className="db-designer-bar">
              <strong>
                聚合结果预览 ({aggDocs.length} 条{aggStageCount !== undefined ? ` · ${aggStageCount} 阶段` : ''}{aggElapsedMs !== undefined ? ` · ${aggElapsedMs} ms` : ''})
              </strong>
            </div>
            {aggExplain !== undefined && (
              <pre className="db-ddl-pre">{JSON.stringify(aggExplain, null, 2)}</pre>
            )}
            <pre className="db-ddl-pre db-mongo-raw-json">
              {aggDocs.length > 0 ? JSON.stringify(aggDocs, null, 2) : '// 点击「运行管道」预览聚合结果'}
            </pre>
          </div>
        </div>
      )}

      {/* 3. Indexes & Validation Tab */}
      {subTab === 'indexes' && (
        <div className="db-mongo-section db-pad db-subform">
          <section className="db-qb-section">
            <header className="db-qb-section-head">
              <strong><Key size={13} aria-hidden="true" /> 集合索引 ({indexes.length})</strong>
              <button type="button" className="db-tb-btn" disabled={loadingIndexes} onClick={() => void loadIndexesAndValidation()}>
                <RefreshCw size={12} aria-hidden="true" />刷新
              </button>
            </header>
            {!readOnly && (
              <form className="db-redis-add-row" onSubmit={(e) => void handleCreateIndex(e)}>
                <input aria-label="索引键 JSON" placeholder='{ "email": 1 }' value={newIdxKeys} onChange={(e) => setNewIdxKeys(e.currentTarget.value)} required />
                <input aria-label="索引名称（可选）" placeholder="索引名（可选）" value={newIdxName} onChange={(e) => setNewIdxName(e.currentTarget.value)} />
                <input type="number" min={0} aria-label="TTL 秒数" placeholder="TTL 秒（可选）" value={newIdxTtl} onChange={(e) => setNewIdxTtl(e.currentTarget.value)} />
                <label className="rd-check"><input type="checkbox" checked={newIdxUnique} onChange={(e) => setNewIdxUnique(e.currentTarget.checked)} />唯一</label>
                <label className="rd-check"><input type="checkbox" checked={newIdxSparse} onChange={(e) => setNewIdxSparse(e.currentTarget.checked)} />稀疏</label>
                <button type="submit" className="db-tb-btn is-primary" disabled={busy}>创建索引</button>
              </form>
            )}
            <table className="db-mini-table">
              <thead><tr><th>索引名称</th><th>键定义</th><th>属性</th><th>体积</th><th>操作</th></tr></thead>
              <tbody>
                {indexes.map((idx) => (
                  <tr key={idx.name}>
                    <td><code>{idx.name}</code></td>
                    <td><code>{idx.keysJson}</code></td>
                    <td>
                      {idx.unique && <Badge tone="info">UNIQUE</Badge>}
                      {idx.sparse && <Badge tone="neutral">SPARSE</Badge>}
                      {idx.ttlSeconds !== undefined && <Badge tone="warn">TTL {idx.ttlSeconds}s</Badge>}
                    </td>
                    <td>{idx.sizeBytes !== undefined ? bytesLabel(idx.sizeBytes) : '—'}</td>
                    <td>
                      {idx.name !== '_id_' && !readOnly ? (
                        <button type="button" className="db-tb-btn is-danger" disabled={busy} onClick={() => void handleDropIndex(idx.name)}>删除</button>
                      ) : <span className="db-muted-chip">内置</span>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="db-qb-section">
            <header className="db-qb-section-head">
              <strong><ShieldCheck size={13} aria-hidden="true" /> 文档 Schema 校验规则 ($jsonSchema)</strong>
            </header>
            <form className="db-subform" onSubmit={(e) => void handleSaveValidation(e)}>
              <div className="rd-fields">
                <label>
                  校验级别 (validationLevel)
                  <select aria-label="MongoDB 校验级别" value={validationLevel} disabled={readOnly || loadingVal} onChange={(e) => setValidationLevel(e.currentTarget.value as DbMongoValidationLevel)}>
                    <option value="off">关闭 (off)</option>
                    <option value="moderate">温和 (moderate)</option>
                    <option value="strict">严格 (strict)</option>
                  </select>
                </label>
                <label>
                  违规动作 (validationAction)
                  <select aria-label="MongoDB 违规动作" value={validationAction} disabled={readOnly || loadingVal} onChange={(e) => setValidationAction(e.currentTarget.value as DbMongoValidationAction)}>
                    <option value="error">拒绝写入 (error)</option>
                    <option value="warn">仅记录告警 (warn)</option>
                  </select>
                </label>
              </div>
              <textarea
                rows={6}
                className="db-cell-textarea"
                aria-label="MongoDB Validator JSON"
                value={validatorJson}
                readOnly={readOnly}
                onChange={(e) => setValidatorJson(e.currentTarget.value)}
              />
              {!readOnly && (
                <div>
                  <button type="submit" className="db-tb-btn is-primary" disabled={busy}>
                    <Save size={13} aria-hidden="true" />保存校验规则
                  </button>
                </div>
              )}
            </form>
          </section>
        </div>
      )}

      {/* 4. GridFS Tab */}
      {subTab === 'gridfs' && (
        <div className="db-mongo-section db-pad db-subform">
          <div className="db-designer-bar">
            <div className="db-toolbar-group">
              <label className="db-ttl-box">
                <span>存储桶</span>
                <input aria-label="GridFS 存储桶" value={bucket} onChange={(e) => setBucket(e.currentTarget.value)} />
              </label>
              <input aria-label="按文件名筛选 GridFS" placeholder="按文件名筛选…" value={gridFilter} onChange={(e) => setGridFilter(e.currentTarget.value)} />
              <button type="button" className="db-tb-btn" disabled={loadingGrid} onClick={() => void loadGridFs()}>
                <RefreshCw size={12} aria-hidden="true" />刷新
              </button>
            </div>
            <button type="button" className="db-tb-btn is-primary" disabled={readOnly || busy} onClick={() => void handleGridFsUpload()}>
              <Upload size={13} aria-hidden="true" />上传文件到 GridFS
            </button>
          </div>

          {loadingGrid ? (
            <p className="rd-loading"><Spinner />正在读取 GridFS 文件列表…</p>
          ) : gridFiles.length === 0 ? (
            <EmptyState icon={<FileBox size={18} />} title="GridFS 存储桶为空">点击右上角「上传文件到 GridFS」添加大文件对象。</EmptyState>
          ) : (
            <table className="db-mini-table">
              <thead><tr><th>文件名</th><th>大小</th><th>类型</th><th>上传时间</th><th>操作</th></tr></thead>
              <tbody>
                {gridFiles.map((file) => (
                  <tr key={file.id}>
                    <td><strong>{file.filename}</strong></td>
                    <td>{bytesLabel(file.length)}</td>
                    <td><code>{file.contentType || 'application/octet-stream'}</code></td>
                    <td>{file.uploadDate ? timeLabel(file.uploadDate, 'date') : '—'}</td>
                    <td>
                      <div className="db-toolbar-group">
                        <button type="button" className="db-tb-btn" disabled={busy} onClick={() => void handleGridFsDownload(file)}>
                          <Download size={12} aria-hidden="true" />下载
                        </button>
                        {!readOnly && (
                          <button type="button" className="db-tb-btn is-danger" disabled={busy} onClick={() => setDeleteGridTarget(file)}>
                            <Trash2 size={12} aria-hidden="true" />删除
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}

      {/* Insert / Edit / Batch Update Modal */}
      {mutateModal && (
        <Modal
          title={`MongoDB 文档操作 · ${mutateModal.op}`}
          description={`目标集合：${database}.${collection}`}
          onDismiss={() => setMutateModal(undefined)}
          busy={busy}
        >
          <div className="rd-dialog-body">
            <form
              id="db-mongo-mutate-form"
              className="rd-form"
              onSubmit={(e) => {
                e.preventDefault();
                void executeMutate({
                  op: mutateModal.op,
                  filterJson: mutateModal.op === 'insertOne' || mutateModal.op === 'insertMany' ? undefined : mutateModal.filterJson,
                  documentJson: mutateModal.op === 'insertOne' || mutateModal.op === 'insertMany' || mutateModal.op === 'replaceOne' ? mutateModal.documentJson : undefined,
                  updateJson: mutateModal.op === 'updateOne' || mutateModal.op === 'updateMany' ? mutateModal.updateJson : undefined,
                  upsert: mutateModal.upsert,
                });
              }}
            >
              {mutateModal.op !== 'insertOne' && mutateModal.op !== 'insertMany' && (
                <label>
                  匹配条件 Filter JSON
                  <textarea rows={3} className="db-cell-textarea" value={mutateModal.filterJson} onChange={(e) => setMutateModal((m) => (m ? { ...m, filterJson: e.currentTarget.value } : m))} />
                </label>
              )}
              {(mutateModal.op === 'insertOne' || mutateModal.op === 'insertMany' || mutateModal.op === 'replaceOne') && (
                <label>
                  文档内容 JSON
                  <textarea rows={8} className="db-cell-textarea" value={mutateModal.documentJson} onChange={(e) => setMutateModal((m) => (m ? { ...m, documentJson: e.currentTarget.value } : m))} />
                </label>
              )}
              {(mutateModal.op === 'updateOne' || mutateModal.op === 'updateMany') && (
                <>
                  <label>
                    更新表达式 Update JSON
                    <textarea rows={5} className="db-cell-textarea" value={mutateModal.updateJson} onChange={(e) => setMutateModal((m) => (m ? { ...m, updateJson: e.currentTarget.value } : m))} />
                  </label>
                  <label className="rd-check">
                    <input type="checkbox" checked={mutateModal.upsert} onChange={(e) => setMutateModal((m) => (m ? { ...m, upsert: e.currentTarget.checked } : m))} />
                    不存在时插入 (upsert)
                  </label>
                </>
              )}
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={busy} onClick={() => setMutateModal(undefined)}>取消</button>
            <button type="submit" form="db-mongo-mutate-form" className="rd-button primary" disabled={busy}>
              {busy && <Spinner />}执行操作
            </button>
          </footer>
        </Modal>
      )}

      {/* High-Risk Empty Filter Double Confirmation */}
      {dangerMutateConfirm && (
        <Modal
          title="高危空过滤条件二次确认"
          description="当前 MongoDB 写入/删除操作的 Filter 为空对象 `{}`，将影响整个集合的所有文档！"
          onDismiss={() => setDangerMutateConfirm(undefined)}
          busy={busy}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">
              <AlertTriangle size={15} aria-hidden="true" />
              即将对集合 <code>{database}.{collection}</code> 执行 <code>{dangerMutateConfirm.op}</code>，筛选条件：<code>{dangerMutateConfirm.filterJson || '{}'}</code>。
            </Notice>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={busy} onClick={() => setDangerMutateConfirm(undefined)}>取消</button>
            <button
              type="button"
              className="rd-button danger"
              disabled={busy}
              onClick={() => void executeMutate({ ...dangerMutateConfirm, confirmed: true })}
            >
              {busy ? <Spinner /> : <AlertTriangle size={14} aria-hidden="true" />}确认空条件执行
            </button>
          </footer>
        </Modal>
      )}

      {/* GridFS Delete Confirm */}
      {deleteGridTarget && (
        <Modal title={`删除 GridFS 文件 · ${deleteGridTarget.filename}`} onDismiss={() => setDeleteGridTarget(undefined)} busy={busy}>
          <div className="rd-dialog-body">
            <Notice tone="warn">将永久删除 GridFS 存储桶 <code>{bucket}</code> 中的文件 <code>{deleteGridTarget.filename}</code>。</Notice>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={busy} onClick={() => setDeleteGridTarget(undefined)}>取消</button>
            <button type="button" className="rd-button danger" disabled={busy} onClick={() => void handleGridFsDelete(deleteGridTarget)}>确认删除</button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
