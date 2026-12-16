import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  AlertTriangle, Archive, ArrowDown, ArrowLeft, ArrowRight, ArrowRightLeft, ArrowUp, ChevronDown, ChevronRight,
  Code2, Copy, Download, FileBox, GitBranch, GitCompare, Key, Layers, Lock, Play, Plus, RefreshCw,
  RotateCcw, Save, Search, ShieldCheck, Table2, Trash2, TreePine, Upload,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbMongoCollectionKind,
  DbMongoDiffResult,
  DbMongoGridFsFile,
  DbMongoIndexInfo,
  DbMongoMutateOp,
  DbMongoTimeSeriesGranularity,
  DbMongoTransferResult,
  DbMongoValidationAction,
  DbMongoValidationLevel,
  DbSessionSummary,
} from '@relaydock/protocol';
import { bytesLabel, extractFaultCode, faultText, timeLabel } from '../../core';
import { writeClipboardText } from '../../lib/clipboard';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import { isDangerousConfirmationError, isMongoEmptyFilter, sanitizeDefaultFileName, splitFileNameExt } from './utils';

export type MongoSubTab = 'documents' | 'aggregate' | 'indexes' | 'gridfs' | 'diff_transfer';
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
  connections?: DbConnection[];
  session?: DbSessionSummary;
  database: string;
  collection?: string;
  initialSubTab?: MongoSubTab;
  createCollectionNonce?: number;
  onCollectionCreated?: (name: string, kind: DbMongoCollectionKind) => void;
  onEnsureSession: () => Promise<DbSessionSummary>;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbMongoPane({
  api,
  connection,
  connections,
  session,
  database,
  collection: initialCollection = '',
  initialSubTab = 'documents',
  createCollectionNonce,
  onCollectionCreated,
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

  // Wave R2: Create Collection modal state
  const [createCollOpen, setCreateCollOpen] = useState(false);
  const [createCollName, setCreateCollName] = useState('');
  const [createCollKind, setCreateCollKind] = useState<DbMongoCollectionKind>('standard');
  const [cappedSizeBytes, setCappedSizeBytes] = useState('10485760');
  const [cappedMaxDocs, setCappedMaxDocs] = useState('');
  const [tsTimeField, setTsTimeField] = useState('timestamp');
  const [tsMetaField, setTsMetaField] = useState('');
  const [tsGranularity, setTsGranularity] = useState<DbMongoTimeSeriesGranularity>('seconds');
  const [tsExpireAfterSeconds, setTsExpireAfterSeconds] = useState('');
  const [viewOn, setViewOn] = useState('');
  const [viewPipelineJson, setViewPipelineJson] = useState('[\n  { "$match": {} }\n]');
  const [createUseValidator, setCreateUseValidator] = useState(false);
  const [createValidatorJson, setCreateValidatorJson] = useState('{\n  "$jsonSchema": {\n    "bsonType": "object",\n    "required": []\n  }\n}');
  const [createValLevel, setCreateValLevel] = useState<DbMongoValidationLevel>('moderate');
  const [createValAction, setCreateValAction] = useState<DbMongoValidationAction>('error');
  const lastCreateNonceRef = useRef<number | undefined>(undefined);

  // Wave R2: Collection Diff & Transfer state
  const mongoConnections = useMemo(() => {
    const list = (connections ?? []).filter((c) => c.engine === 'mongodb');
    return list.some((c) => c.id === connection.id) ? list : [connection, ...list];
  }, [connection, connections]);
  const defaultTargetConn = useMemo(
    () => mongoConnections.find((c) => c.id !== connection.id) ?? connection,
    [connection, mongoConnections],
  );
  const [targetConnId, setTargetConnId] = useState(defaultTargetConn.id);
  const [targetDb, setTargetDb] = useState(defaultTargetConn.databaseName || database);
  const [targetColl, setTargetColl] = useState(initialCollection || '');
  const [compareIndexes, setCompareIndexes] = useState(true);
  const [compareValidation, setCompareValidation] = useState(true);
  const [compareDocuments, setCompareDocuments] = useState(true);
  const [diffMaxDocs, setDiffMaxDocs] = useState('200');
  const [diffResult, setDiffResult] = useState<DbMongoDiffResult>();
  const [diffStatusFilter, setDiffStatusFilter] = useState<'all' | 'insert' | 'update' | 'delete'>('all');
  const [diffBusy, setDiffBusy] = useState(false);
  const [transferMode, setTransferMode] = useState<'insert' | 'upsert'>('upsert');
  const [transferCopyIndexes, setTransferCopyIndexes] = useState(true);
  const [transferCopyValidation, setTransferCopyValidation] = useState(true);
  const [transferDropTarget, setTransferDropTarget] = useState(false);
  const [transferFilterJson, setTransferFilterJson] = useState('');
  const [transferBusy, setTransferBusy] = useState(false);
  const [transferResult, setTransferResult] = useState<DbMongoTransferResult>();
  const [transferConfirmOpen, setTransferConfirmOpen] = useState(false);

  // Wave R2: EJSON Backup & Restore state
  const [ejsonBackupOpen, setEjsonBackupOpen] = useState(false);
  const [ejsonBackupScope, setEjsonBackupScope] = useState<'all' | 'current'>('all');
  const [ejsonBackupIncludeIndexes, setEjsonBackupIncludeIndexes] = useState(true);
  const [ejsonBackupIncludeValidation, setEjsonBackupIncludeValidation] = useState(true);
  const [ejsonBackupCompress, setEjsonBackupCompress] = useState(true);
  const [ejsonRestoreOpen, setEjsonRestoreOpen] = useState(false);
  const [ejsonRestoreToken, setEjsonRestoreToken] = useState('');
  const [ejsonRestoreFileName, setEjsonRestoreFileName] = useState('');
  const [ejsonRestoreDropExisting, setEjsonRestoreDropExisting] = useState(false);
  const [ejsonRestoreDropConfirmed, setEjsonRestoreDropConfirmed] = useState(false);
  const [ejsonRestoreIndexes, setEjsonRestoreIndexes] = useState(true);
  const [ejsonRestoreValidation, setEjsonRestoreValidation] = useState(true);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [feedback, setFeedback] = useState('');

  const readOnly = Boolean(connection.readOnly || session?.readOnly);

  const refreshCollections = useCallback(async () => {
    try {
      const res = await api.call('db.meta.listObjects', {
        connectionId: connection.id,
        ...(session?.sessionId ? { sessionId: session.sessionId } : {}),
        database,
        kind: 'collection',
        limit: 500,
      });
      const names = (res.items ?? []).map((i) => i.name);
      setCollections(names);
      setCollection((prev) => (prev || names[0] || ''));
    } catch {
      /* best-effort collection listing */
    }
  }, [api, connection.id, database, session?.sessionId]);

  // Load collections list
  useEffect(() => {
    void refreshCollections();
  }, [refreshCollections]);

  // Keep targetColl synced when collection initializes and targetColl is empty
  useEffect(() => {
    if (collection && !targetColl) {
      setTargetColl(collection);
    }
  }, [collection, targetColl]);

  // Open Create Collection modal when triggered externally from Explorer
  useEffect(() => {
    if (createCollectionNonce && createCollectionNonce !== lastCreateNonceRef.current) {
      lastCreateNonceRef.current = createCollectionNonce;
      if (!readOnly) {
        setCreateCollOpen(true);
      }
    }
  }, [createCollectionNonce, readOnly]);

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

  async function handleCreateCollection(e: FormEvent) {
    e.preventDefault();
    if (readOnly || busy) return;
    const trimmedName = createCollName.trim();
    if (!trimmedName) {
      setError('请填写集合名称。');
      return;
    }
    let sizeBytesNum: number | undefined;
    let maxDocsNum: number | undefined;
    let expireNum: number | undefined;

    if (createCollKind === 'capped') {
      const parsedSize = Number(cappedSizeBytes);
      if (!Number.isFinite(parsedSize) || parsedSize <= 0) {
        setError('固定集合大小（字节）必须为大于 0 的数字。');
        return;
      }
      sizeBytesNum = Math.floor(parsedSize);
      if (cappedMaxDocs.trim()) {
        const parsedMax = Number(cappedMaxDocs);
        if (!Number.isFinite(parsedMax) || parsedMax <= 0) {
          setError('最大文档数必须为大于 0 的整数。');
          return;
        }
        maxDocsNum = Math.floor(parsedMax);
      }
    } else if (createCollKind === 'timeseries') {
      if (!tsTimeField.trim()) {
        setError('时间序列集合必须填写时间字段名（timeField）。');
        return;
      }
      if (tsExpireAfterSeconds.trim()) {
        const parsedExp = Number(tsExpireAfterSeconds);
        if (!Number.isFinite(parsedExp) || parsedExp < 0) {
          setError('过期秒数（expireAfterSeconds）须为非负整数。');
          return;
        }
        expireNum = Math.floor(parsedExp);
      }
    } else if (createCollKind === 'view') {
      if (!viewOn.trim()) {
        setError('创建视图必须指定源集合（viewOn）。');
        return;
      }
      try {
        const parsed = JSON.parse(viewPipelineJson.trim() || '[]');
        if (!Array.isArray(parsed)) {
          setError('视图聚合管道（pipelineJson）必须为 JSON 数组。');
          return;
        }
      } catch {
        setError('视图聚合管道 JSON 语法有误，请检查后重试。');
        return;
      }
    }

    if (createCollKind !== 'view' && createUseValidator && createValidatorJson.trim()) {
      try {
        JSON.parse(createValidatorJson);
      } catch {
        setError('JSON Schema 校验规则语法有误，请检查后重试。');
        return;
      }
    }

    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.createCollection', {
        sessionId: activeSession.sessionId,
        database,
        name: trimmedName,
        kind: createCollKind,
        ...(createCollKind === 'capped' ? {
          cappedSizeBytes: sizeBytesNum,
          ...(maxDocsNum !== undefined ? { cappedMaxDocs: maxDocsNum } : {}),
        } : {}),
        ...(createCollKind === 'timeseries' ? {
          timeField: tsTimeField.trim(),
          ...(tsMetaField.trim() ? { metaField: tsMetaField.trim() } : {}),
          granularity: tsGranularity,
          ...(expireNum !== undefined ? { expireAfterSeconds: expireNum } : {}),
        } : {}),
        ...(createCollKind === 'view' ? {
          viewOn: viewOn.trim(),
          pipelineJson: viewPipelineJson.trim() || '[]',
        } : {}),
        ...(createCollKind !== 'view' && createUseValidator && createValidatorJson.trim() ? {
          validatorJson: createValidatorJson.trim(),
          validationLevel: createValLevel,
          validationAction: createValAction,
        } : {}),
      });
      setCreateCollOpen(false);
      setCreateCollName('');
      setCollections((prev) => (prev.includes(res.name) ? prev : [...prev, res.name]));
      setCollection(res.name);
      const summary = `已创建集合 ${res.name}（类型：${res.kind}，耗时 ${res.elapsedMs} ms）。`;
      setFeedback(summary);
      onLog?.('success', `${database}`, summary);
      onCollectionCreated?.(res.name, res.kind);
      void refreshCollections();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  const targetConn = useMemo(
    () => mongoConnections.find((c) => c.id === targetConnId),
    [mongoConnections, targetConnId],
  );
  const targetReadOnly = Boolean(targetConn?.readOnly);

  async function handleRunDiff() {
    if (!collection.trim()) {
      setError('请先选择源集合。');
      return;
    }
    if (!targetConnId || !targetDb.trim() || !targetColl.trim()) {
      setError('请完整选择目标 MongoDB 连接、目标库与目标集合。');
      return;
    }
    const parsedMax = Number(diffMaxDocs);
    const maxDocs = Number.isFinite(parsedMax) ? Math.min(1000, Math.max(1, Math.floor(parsedMax))) : 200;
    setDiffBusy(true);
    setError('');
    setFeedback('');
    try {
      const res = await api.call('db.mongo.diff', {
        sourceConnectionId: connection.id,
        sourceDatabase: database,
        sourceCollection: collection.trim(),
        targetConnectionId: targetConnId,
        targetDatabase: targetDb.trim(),
        targetCollection: targetColl.trim(),
        compareIndexes,
        compareValidation,
        compareDocuments,
        maxDocs,
      });
      setDiffResult(res);
      setDiffStatusFilter('all');
      const summary = `集合对比完成：新增 ${res.docStats.inserted}，修改 ${res.docStats.updated}，删除 ${res.docStats.deleted}，一致 ${res.docStats.identical}（${res.elapsedMs} ms）。`;
      setFeedback(summary);
      onLog?.('info', `${database}.${collection}`, summary);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setDiffBusy(false);
    }
  }

  async function handleRunTransfer(confirmed = false) {
    if (!collection.trim()) {
      setError('请先选择源集合。');
      return;
    }
    if (!targetConnId || !targetDb.trim() || !targetColl.trim()) {
      setError('请完整选择目标 MongoDB 连接、目标库与目标集合。');
      return;
    }
    if (targetReadOnly) {
      setError('目标 MongoDB 连接处于只读模式，禁止执行迁移写入。');
      return;
    }
    if (transferFilterJson.trim()) {
      try {
        JSON.parse(transferFilterJson);
      } catch {
        setError('迁移筛选条件 JSON 语法有误，请检查后重试。');
        return;
      }
    }
    if (transferDropTarget && !confirmed) {
      setTransferConfirmOpen(true);
      return;
    }
    setTransferBusy(true);
    setError('');
    setFeedback('');
    try {
      const res = await api.call('db.mongo.transfer', {
        sourceConnectionId: connection.id,
        sourceDatabase: database,
        sourceCollection: collection.trim(),
        targetConnectionId: targetConnId,
        targetDatabase: targetDb.trim(),
        targetCollection: targetColl.trim(),
        mode: transferMode,
        copyIndexes: transferCopyIndexes,
        copyValidation: transferCopyValidation,
        dropTarget: transferDropTarget,
        ...(transferFilterJson.trim() ? { filterJson: transferFilterJson.trim() } : {}),
        ...(confirmed ? { confirmed: true } : {}),
      });
      setTransferConfirmOpen(false);
      setTransferResult(res);
      const summary = `集合迁移完成：写入 ${res.copiedDocs} 条文档，复制 ${res.copiedIndexes} 个索引${res.validationCopied ? '，已同步校验规则' : ''}（${res.elapsedMs} ms）。`;
      setFeedback(summary);
      onLog?.('success', `${database}.${collection}`, summary);
    } catch (cause) {
      const code = extractFaultCode(cause);
      if (!confirmed && isDangerousConfirmationError(code)) {
        setTransferConfirmOpen(true);
      } else {
        setError(faultText(cause));
      }
    } finally {
      setTransferBusy(false);
    }
  }

  async function handleEjsonBackup(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const picked = await api.call('dialog.pick', {
        purpose: 'dbBackupSave',
        defaultName: sanitizeDefaultFileName(database, ejsonBackupCompress ? '.ejson.gz' : '.ejson', 'mongo_backup'),
      });
      if (!picked) return;
      const activeSession = session ?? await onEnsureSession();
      const targetCollections = ejsonBackupScope === 'current' && collection.trim() ? [collection.trim()] : undefined;
      const res = await api.call('db.mongo.backup', {
        sessionId: activeSession.sessionId,
        database,
        ...(targetCollections ? { collections: targetCollections } : {}),
        outputToken: picked.token,
        includeIndexes: ejsonBackupIncludeIndexes,
        includeValidation: ejsonBackupIncludeValidation,
        compress: ejsonBackupCompress,
      });
      setEjsonBackupOpen(false);
      const summary = `EJSON 备份完成（${picked.name}）：${res.collections} 个集合，${res.documents} 条文档，写入 ${bytesLabel(res.bytesWritten)}（${res.elapsedMs} ms）。`;
      setFeedback(summary);
      onLog?.('success', `${database}`, summary);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handlePickEjsonRestoreFile() {
    if (busy) return;
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbRestoreFile' });
      if (picked) {
        setEjsonRestoreToken(picked.token);
        setEjsonRestoreFileName(picked.name);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleEjsonRestore(e: FormEvent) {
    e.preventDefault();
    if (readOnly || busy) return;
    if (!ejsonRestoreToken) {
      setError('请先选择待还原的 EJSON 快照文件。');
      return;
    }
    if (ejsonRestoreDropExisting && !ejsonRestoreDropConfirmed) {
      setError('请勾选危险覆盖确认后再执行清空还原。');
      return;
    }
    setBusy(true);
    setError('');
    setFeedback('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.mongo.restore', {
        sessionId: activeSession.sessionId,
        database,
        fileToken: ejsonRestoreToken,
        dropExisting: ejsonRestoreDropExisting,
        restoreIndexes: ejsonRestoreIndexes,
        restoreValidation: ejsonRestoreValidation,
        confirmed: true,
      });
      setEjsonRestoreOpen(false);
      setEjsonRestoreToken('');
      setEjsonRestoreFileName('');
      setEjsonRestoreDropConfirmed(false);
      const summary = `EJSON 还原完成：恢复 ${res.collections} 个集合、${res.documents} 条文档、${res.indexes} 个索引（${res.elapsedMs} ms）。`;
      setFeedback(summary);
      onLog?.('success', `${database}`, summary);
      await refreshCollections();
      if (subTab === 'documents' && collection) void runFind();
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  const visibleDiffItems = useMemo(() => {
    const items = diffResult?.docItems ?? [];
    if (diffStatusFilter === 'all') return items;
    return items.filter((item) => item.status === diffStatusFilter);
  }, [diffResult, diffStatusFilter]);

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
          <button
            type="button"
            className="db-tb-btn"
            disabled={readOnly || busy}
            onClick={() => {
              setCreateCollName('');
              setViewOn(collection || collections[0] || '');
              setCreateCollOpen(true);
            }}
          >
            <Plus size={13} aria-hidden="true" /><span>新建集合</span>
          </button>
          <span className="db-tb-sep" />
          <div className="db-toolbar-group" role="tablist" aria-label="MongoDB 工作台子页签">
            {([
              ['documents', '文档', Code2],
              ['aggregate', '聚合管道', Layers],
              ['indexes', '索引与校验', Key],
              ['gridfs', 'GridFS', FileBox],
              ['diff_transfer', '对比与迁移', GitCompare],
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
          <button type="button" className="db-tb-btn" disabled={busy} onClick={() => setEjsonBackupOpen(true)}>
            <Archive size={13} aria-hidden="true" /><span>EJSON 备份</span>
          </button>
          <button
            type="button"
            className="db-tb-btn"
            disabled={readOnly || busy}
            onClick={() => {
              setEjsonRestoreDropConfirmed(false);
              setEjsonRestoreOpen(true);
            }}
          >
            <RotateCcw size={13} aria-hidden="true" /><span>EJSON 还原</span>
          </button>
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

      {/* 5. Collection Diff & Transfer Tab (Wave R2) */}
      {subTab === 'diff_transfer' && (
        <div className="db-mongo-section db-pad db-subform" aria-label="MongoDB 集合对比与迁移">
          <section className="db-qb-section">
            <header className="db-qb-section-head">
              <strong><GitCompare size={13} aria-hidden="true" /> 源与目标集合配置</strong>
              <span className="db-muted-chip">源：{connection.name} / {database}.{collection || '(未选择)'}</span>
            </header>
            <div className="rd-fields">
              <label>
                目标 MongoDB 连接
                <select
                  aria-label="目标 MongoDB 连接"
                  value={targetConnId}
                  onChange={(e) => {
                    const nextId = e.currentTarget.value;
                    setTargetConnId(nextId);
                    const nextConn = mongoConnections.find((c) => c.id === nextId);
                    if (nextConn?.databaseName) setTargetDb(nextConn.databaseName);
                  }}
                >
                  {mongoConnections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}{c.readOnly ? ' (只读)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                目标数据库
                <input
                  aria-label="目标数据库"
                  value={targetDb}
                  placeholder={database}
                  onChange={(e) => setTargetDb(e.currentTarget.value)}
                />
              </label>
              <label>
                目标集合
                <input
                  aria-label="目标集合"
                  value={targetColl}
                  placeholder={collection || '输入目标集合名'}
                  onChange={(e) => setTargetColl(e.currentTarget.value)}
                />
              </label>
              <label>
                最大比对文档数 (1–1000)
                <input
                  aria-label="最大比对文档数"
                  type="number"
                  min={1}
                  max={1000}
                  value={diffMaxDocs}
                  onChange={(e) => setDiffMaxDocs(e.currentTarget.value)}
                />
              </label>
            </div>
            <div className="db-toolbar-group">
              <label className="rd-check">
                <input type="checkbox" checked={compareIndexes} onChange={(e) => setCompareIndexes(e.currentTarget.checked)} />
                对比索引
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={compareValidation} onChange={(e) => setCompareValidation(e.currentTarget.checked)} />
                对比校验规则
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={compareDocuments} onChange={(e) => setCompareDocuments(e.currentTarget.checked)} />
                按 _id 对比文档
              </label>
              <button
                type="button"
                className="db-tb-btn is-primary"
                disabled={diffBusy || !collection.trim() || !targetDb.trim() || !targetColl.trim()}
                onClick={() => void handleRunDiff()}
              >
                {diffBusy ? <Spinner /> : <GitCompare size={13} aria-hidden="true" />}对比差异
              </button>
            </div>
          </section>

          {diffResult && (
            <section className="db-qb-section" aria-label="集合差异比对结果">
              <header className="db-qb-section-head">
                <strong>差异比对结果（{diffResult.elapsedMs} ms）</strong>
                <div className="db-toolbar-group">
                  <Badge tone="good">新增 {diffResult.docStats.inserted}</Badge>
                  <Badge tone="warn">修改 {diffResult.docStats.updated}</Badge>
                  <Badge tone="error">删除 {diffResult.docStats.deleted}</Badge>
                  <Badge tone="neutral">一致 {diffResult.docStats.identical}</Badge>
                  <span className="db-muted-chip">
                    扫描：源 {diffResult.docStats.scannedSource} / 目标 {diffResult.docStats.scannedTarget}
                  </span>
                </div>
              </header>

              <div className="db-mongo-diff-overview">
                <article className="db-mongo-diff-card">
                  <header className="db-mongo-diff-card-head">
                    <strong>仅源库存在的索引 ({diffResult.indexOnlyInSource.length})</strong>
                  </header>
                  {diffResult.indexOnlyInSource.length === 0 ? (
                    <p className="db-muted-pad">无仅源库索引差异</p>
                  ) : (
                    <ul className="db-mongo-diff-list">
                      {diffResult.indexOnlyInSource.map((idx) => (
                        <li key={idx.name}>
                          <code>{idx.name}</code>
                          <span>{idx.keysJson}</span>
                          {idx.unique && <Badge tone="info">UNIQUE</Badge>}
                        </li>
                      ))}
                    </ul>
                  )}
                </article>

                <article className="db-mongo-diff-card">
                  <header className="db-mongo-diff-card-head">
                    <strong>仅目标库存在的索引 ({diffResult.indexOnlyInTarget.length})</strong>
                  </header>
                  {diffResult.indexOnlyInTarget.length === 0 ? (
                    <p className="db-muted-pad">无仅目标库索引差异</p>
                  ) : (
                    <ul className="db-mongo-diff-list">
                      {diffResult.indexOnlyInTarget.map((idx) => (
                        <li key={idx.name}>
                          <code>{idx.name}</code>
                          <span>{idx.keysJson}</span>
                          {idx.unique && <Badge tone="info">UNIQUE</Badge>}
                        </li>
                      ))}
                    </ul>
                  )}
                </article>
              </div>

              {diffResult.validationDiff && (
                <article className="db-mongo-diff-card">
                  <header className="db-mongo-diff-card-head">
                    <strong>校验规则 ($jsonSchema) 比对</strong>
                    <Badge tone={diffResult.validationDiff.different ? 'warn' : 'good'}>
                      {diffResult.validationDiff.different ? '校验规则存在变更' : '校验规则一致'}
                    </Badge>
                  </header>
                  {diffResult.validationDiff.different && (
                    <div className="db-mongo-diff-json-grid">
                      <div>
                        <small>源集合 ({diffResult.validationDiff.source?.validationLevel || 'off'} / {diffResult.validationDiff.source?.validationAction || 'error'})</small>
                        <pre className="db-ddl-pre">{diffResult.validationDiff.source?.validatorJson || '{}'}</pre>
                      </div>
                      <div>
                        <small>目标集合 ({diffResult.validationDiff.target?.validationLevel || 'off'} / {diffResult.validationDiff.target?.validationAction || 'error'})</small>
                        <pre className="db-ddl-pre">{diffResult.validationDiff.target?.validatorJson || '{}'}</pre>
                      </div>
                    </div>
                  )}
                </article>
              )}

              <div className="db-res-grid-bar">
                <div className="db-toolbar-group" role="group" aria-label="按变更类型筛选文档差异">
                  {([
                    ['all', `全部 (${diffResult.docItems.length})`],
                    ['insert', `新增 (${diffResult.docStats.inserted})`],
                    ['update', `修改 (${diffResult.docStats.updated})`],
                    ['delete', `删除 (${diffResult.docStats.deleted})`],
                  ] as const).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      className={`db-tb-btn${diffStatusFilter === key ? ' is-active' : ''}`}
                      onClick={() => setDiffStatusFilter(key)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              {visibleDiffItems.length === 0 ? (
                <p className="db-muted-pad">当前筛选条件下无文档差异明细。</p>
              ) : (
                <div className="db-mongo-diff-items">
                  {visibleDiffItems.map((item) => (
                    <article key={`${item.status}:${item.id}`} className={`db-mongo-diff-card is-${item.status}`}>
                      <header className="db-mongo-diff-card-head">
                        <div className="db-toolbar-group">
                          <Badge tone={item.status === 'insert' ? 'good' : item.status === 'update' ? 'warn' : 'error'}>
                            {item.status === 'insert' ? '新增' : item.status === 'update' ? '修改' : '删除'}
                          </Badge>
                          <code>_id: {item.id}</code>
                        </div>
                        {item.changedFields && item.changedFields.length > 0 && (
                          <div className="db-mongo-diff-fields" aria-label="变更字段">
                            <span>变更字段：</span>
                            {item.changedFields.map((f) => <code key={f} className="db-p3-stat-pill">{f}</code>)}
                          </div>
                        )}
                      </header>
                      <div className="db-mongo-diff-json-grid">
                        <div>
                          <small>源文档</small>
                          <pre className="db-ddl-pre">{item.sourceJson || '(无)'}</pre>
                        </div>
                        <div>
                          <small>目标文档</small>
                          <pre className="db-ddl-pre">{item.targetJson || '(无)'}</pre>
                        </div>
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          )}

          <section className="db-qb-section" aria-label="MongoDB 集合迁移执行">
            <header className="db-qb-section-head">
              <strong><ArrowRightLeft size={13} aria-hidden="true" /> 执行集合迁移</strong>
              {targetReadOnly && <Badge tone="warn">目标连接只读</Badge>}
            </header>
            <div className="rd-fields">
              <label>
                写入模式
                <select
                  aria-label="迁移写入模式"
                  value={transferMode}
                  onChange={(e) => setTransferMode(e.currentTarget.value as 'insert' | 'upsert')}
                >
                  <option value="upsert">按 _id 覆盖更新 (upsert)</option>
                  <option value="insert">仅插入新文档 (insert)</option>
                </select>
              </label>
              <label>
                源筛选条件 Filter JSON（可选）
                <input
                  aria-label="迁移筛选条件 JSON"
                  placeholder='{ "status": "active" }'
                  value={transferFilterJson}
                  onChange={(e) => setTransferFilterJson(e.currentTarget.value)}
                />
              </label>
            </div>
            <div className="db-toolbar-group">
              <label className="rd-check">
                <input type="checkbox" checked={transferCopyIndexes} onChange={(e) => setTransferCopyIndexes(e.currentTarget.checked)} />
                复制索引
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={transferCopyValidation} onChange={(e) => setTransferCopyValidation(e.currentTarget.checked)} />
                复制校验规则
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={transferDropTarget} onChange={(e) => setTransferDropTarget(e.currentTarget.checked)} />
                迁移前清空目标集合 (dropTarget)
              </label>
            </div>
            {transferDropTarget && (
              <Notice tone="warn">
                <AlertTriangle size={14} aria-hidden="true" />
                已勾选「清空目标集合」，执行前将弹出二次危险确认，目标集合现有数据将被彻底删除！
              </Notice>
            )}
            <div className="db-toolbar-group">
              <button
                type="button"
                className={`db-tb-btn ${transferDropTarget ? 'is-danger' : 'is-primary'}`}
                disabled={transferBusy || targetReadOnly || !collection.trim() || !targetDb.trim() || !targetColl.trim()}
                onClick={() => void handleRunTransfer(false)}
              >
                {transferBusy ? <Spinner /> : <ArrowRightLeft size={13} aria-hidden="true" />}执行迁移
              </button>
              {transferResult && (
                <span className="db-muted-chip">
                  上次迁移：文档 {transferResult.copiedDocs} 条 · 索引 {transferResult.copiedIndexes} 个 · {transferResult.elapsedMs} ms
                </span>
              )}
            </div>
          </section>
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

      {/* Wave R2: Create Collection Modal */}
      {createCollOpen && (
        <Modal
          title={`新建 MongoDB 集合 · ${database}`}
          description="支持普通集合、固定集合（Capped）、时间序列集合（Time Series）与只读聚合视图（View）。"
          onDismiss={() => setCreateCollOpen(false)}
          busy={busy}
        >
          <div className="rd-dialog-body">
            <form id="db-mongo-create-coll-form" className="rd-form" onSubmit={(e) => void handleCreateCollection(e)}>
              <div className="rd-fields">
                <label>
                  集合名称
                  <input
                    data-focus-initial
                    aria-label="新建集合名称"
                    required
                    value={createCollName}
                    placeholder="如 audit_logs 或 metrics_ts"
                    onChange={(e) => setCreateCollName(e.currentTarget.value)}
                  />
                </label>
                <label>
                  集合类型
                  <select
                    aria-label="新建集合类型"
                    value={createCollKind}
                    onChange={(e) => setCreateCollKind(e.currentTarget.value as DbMongoCollectionKind)}
                  >
                    <option value="standard">普通集合 (standard)</option>
                    <option value="capped">固定集合 (capped)</option>
                    <option value="timeseries">时间序列集合 (timeseries)</option>
                    <option value="view">视图 (view)</option>
                  </select>
                </label>
              </div>

              {createCollKind === 'capped' && (
                <div className="rd-fields">
                  <label>
                    最大空间（字节）
                    <input
                      aria-label="固定集合大小字节"
                      type="number"
                      min={1}
                      required
                      value={cappedSizeBytes}
                      onChange={(e) => setCappedSizeBytes(e.currentTarget.value)}
                    />
                  </label>
                  <label>
                    最大文档数（可选）
                    <input
                      aria-label="固定集合最大文档数"
                      type="number"
                      min={1}
                      placeholder="不限"
                      value={cappedMaxDocs}
                      onChange={(e) => setCappedMaxDocs(e.currentTarget.value)}
                    />
                  </label>
                </div>
              )}

              {createCollKind === 'timeseries' && (
                <div className="rd-fields">
                  <label>
                    时间字段 (timeField)
                    <input
                      aria-label="时间序列 timeField"
                      required
                      value={tsTimeField}
                      placeholder="timestamp"
                      onChange={(e) => setTsTimeField(e.currentTarget.value)}
                    />
                  </label>
                  <label>
                    元数据字段 (metaField，可选)
                    <input
                      aria-label="时间序列 metaField"
                      value={tsMetaField}
                      placeholder="sensorId"
                      onChange={(e) => setTsMetaField(e.currentTarget.value)}
                    />
                  </label>
                  <label>
                    时间粒度 (granularity)
                    <select
                      aria-label="时间序列粒度"
                      value={tsGranularity}
                      onChange={(e) => setTsGranularity(e.currentTarget.value as DbMongoTimeSeriesGranularity)}
                    >
                      <option value="seconds">秒级 (seconds)</option>
                      <option value="minutes">分级 (minutes)</option>
                      <option value="hours">小时级 (hours)</option>
                    </select>
                  </label>
                  <label>
                    文档过期秒数 (expireAfterSeconds，可选)
                    <input
                      aria-label="时间序列过期秒数"
                      type="number"
                      min={0}
                      placeholder="留空则不过期"
                      value={tsExpireAfterSeconds}
                      onChange={(e) => setTsExpireAfterSeconds(e.currentTarget.value)}
                    />
                  </label>
                </div>
              )}

              {createCollKind === 'view' && (
                <>
                  <label>
                    源集合 (viewOn)
                    <input
                      aria-label="视图源集合 viewOn"
                      required
                      value={viewOn}
                      placeholder={collections[0] || 'orders'}
                      onChange={(e) => setViewOn(e.currentTarget.value)}
                    />
                  </label>
                  <label>
                    聚合管道 JSON (pipelineJson)
                    <textarea
                      aria-label="视图聚合管道 JSON"
                      rows={5}
                      className="db-cell-textarea"
                      value={viewPipelineJson}
                      onChange={(e) => setViewPipelineJson(e.currentTarget.value)}
                    />
                  </label>
                </>
              )}

              {createCollKind !== 'view' && (
                <>
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      checked={createUseValidator}
                      onChange={(e) => setCreateUseValidator(e.currentTarget.checked)}
                    />
                    同时配置 JSON Schema 文档校验规则
                  </label>
                  {createUseValidator && (
                    <>
                      <div className="rd-fields">
                        <label>
                          校验级别
                          <select
                            aria-label="新建集合校验级别"
                            value={createValLevel}
                            onChange={(e) => setCreateValLevel(e.currentTarget.value as DbMongoValidationLevel)}
                          >
                            <option value="moderate">温和 (moderate)</option>
                            <option value="strict">严格 (strict)</option>
                            <option value="off">关闭 (off)</option>
                          </select>
                        </label>
                        <label>
                          违规动作
                          <select
                            aria-label="新建集合违规动作"
                            value={createValAction}
                            onChange={(e) => setCreateValAction(e.currentTarget.value as DbMongoValidationAction)}
                          >
                            <option value="error">拒绝写入 (error)</option>
                            <option value="warn">仅记录告警 (warn)</option>
                          </select>
                        </label>
                      </div>
                      <label>
                        校验规则 JSON ($jsonSchema)
                        <textarea
                          aria-label="新建集合校验规则 JSON"
                          rows={5}
                          className="db-cell-textarea"
                          value={createValidatorJson}
                          onChange={(e) => setCreateValidatorJson(e.currentTarget.value)}
                        />
                      </label>
                    </>
                  )}
                </>
              )}
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={busy} onClick={() => setCreateCollOpen(false)}>取消</button>
            <button type="submit" form="db-mongo-create-coll-form" className="rd-button primary" disabled={busy || !createCollName.trim()}>
              {busy ? <Spinner /> : <Plus size={14} aria-hidden="true" />}确认创建集合
            </button>
          </footer>
        </Modal>
      )}

      {/* Wave R2: Transfer DropTarget Double Confirm Modal */}
      {transferConfirmOpen && (
        <Modal
          title="高危集合迁移二次确认"
          description="本次迁移将先清空目标集合数据或触发目标库高危操作护栏，请核对目标后确认执行。"
          onDismiss={() => setTransferConfirmOpen(false)}
          busy={transferBusy}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">
              <AlertTriangle size={15} aria-hidden="true" />
              源集合：<code>{database}.{collection}</code> → 目标：<code>{targetConn?.name || targetConnId} / {targetDb}.{targetColl}</code>
              {transferDropTarget ? '（将清空目标集合原有全部文档！）' : ''}
            </Notice>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={transferBusy} onClick={() => setTransferConfirmOpen(false)}>取消</button>
            <button type="button" className="rd-button danger" disabled={transferBusy} onClick={() => void handleRunTransfer(true)}>
              {transferBusy ? <Spinner /> : <AlertTriangle size={14} aria-hidden="true" />}确认执行迁移
            </button>
          </footer>
        </Modal>
      )}

      {/* Wave R2: EJSON Backup Modal */}
      {ejsonBackupOpen && (
        <Modal
          title={`EJSON 快照备份 · ${database}`}
          description="使用纯 Go Extended JSON 流式格式导出集合文档、索引与校验规则，零外部二进制依赖。"
          onDismiss={() => setEjsonBackupOpen(false)}
          busy={busy}
        >
          <div className="rd-dialog-body">
            <form id="db-mongo-ejson-backup-form" className="rd-form" onSubmit={(e) => void handleEjsonBackup(e)}>
              <label>
                备份范围
                <select
                  aria-label="EJSON 备份范围"
                  value={ejsonBackupScope}
                  onChange={(e) => setEjsonBackupScope(e.currentTarget.value as 'all' | 'current')}
                >
                  <option value="all">当前库全部集合（{collections.length || '全部'}）</option>
                  {collection.trim() && <option value="current">仅当前集合 ({collection})</option>}
                </select>
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={ejsonBackupIncludeIndexes} onChange={(e) => setEjsonBackupIncludeIndexes(e.currentTarget.checked)} />
                包含集合索引定义
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={ejsonBackupIncludeValidation} onChange={(e) => setEjsonBackupIncludeValidation(e.currentTarget.checked)} />
                包含 Schema 校验规则
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={ejsonBackupCompress} onChange={(e) => setEjsonBackupCompress(e.currentTarget.checked)} />
                启用 Gzip 压缩（生成 <code>.ejson.gz</code>）
              </label>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={busy} onClick={() => setEjsonBackupOpen(false)}>取消</button>
            <button type="submit" form="db-mongo-ejson-backup-form" className="rd-button primary" disabled={busy}>
              {busy ? <Spinner /> : <Archive size={14} aria-hidden="true" />}选择路径并备份
            </button>
          </footer>
        </Modal>
      )}

      {/* Wave R2: EJSON Restore Modal */}
      {ejsonRestoreOpen && (
        <Modal
          title={`EJSON 快照还原 · ${database}`}
          description="从本地 .ejson 或 .ejson.gz 快照文件流式恢复集合文档、索引与校验规则。"
          onDismiss={() => setEjsonRestoreOpen(false)}
          busy={busy}
        >
          <div className="rd-dialog-body">
            <form id="db-mongo-ejson-restore-form" className="rd-form" onSubmit={(e) => void handleEjsonRestore(e)}>
              <div className="key-picker">
                <button type="button" className="rd-button" disabled={busy} onClick={() => void handlePickEjsonRestoreFile()}>
                  <Upload size={14} aria-hidden="true" />选择 EJSON 快照文件
                </button>
                <span>{ejsonRestoreFileName || '尚未选择文件'}</span>
              </div>
              <label className="rd-check">
                <input type="checkbox" checked={ejsonRestoreIndexes} onChange={(e) => setEjsonRestoreIndexes(e.currentTarget.checked)} />
                同时还原集合索引
              </label>
              <label className="rd-check">
                <input type="checkbox" checked={ejsonRestoreValidation} onChange={(e) => setEjsonRestoreValidation(e.currentTarget.checked)} />
                同时还原 Schema 校验规则
              </label>
              <label className="rd-check">
                <input
                  type="checkbox"
                  checked={ejsonRestoreDropExisting}
                  onChange={(e) => {
                    setEjsonRestoreDropExisting(e.currentTarget.checked);
                    if (!e.currentTarget.checked) setEjsonRestoreDropConfirmed(false);
                  }}
                />
                还原前清空/覆盖已有同名集合 (dropExisting)
              </label>
              {ejsonRestoreDropExisting && (
                <>
                  <Notice tone="warn">
                    <AlertTriangle size={14} aria-hidden="true" />
                    危险操作：勾选清空覆盖后，目标库 <code>{database}</code> 中的同名集合将被先删除再重建，原数据不可恢复！
                  </Notice>
                  <label className="rd-check">
                    <input
                      type="checkbox"
                      aria-label="确认覆盖已有同名集合"
                      checked={ejsonRestoreDropConfirmed}
                      onChange={(e) => setEjsonRestoreDropConfirmed(e.currentTarget.checked)}
                    />
                    我已确认上述风险，允许覆盖目标库同名集合
                  </label>
                </>
              )}
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={busy} onClick={() => setEjsonRestoreOpen(false)}>取消</button>
            <button
              type="submit"
              form="db-mongo-ejson-restore-form"
              className={`rd-button ${ejsonRestoreDropExisting ? 'danger' : 'primary'}`}
              disabled={busy || !ejsonRestoreToken || (ejsonRestoreDropExisting && !ejsonRestoreDropConfirmed)}
            >
              {busy ? <Spinner /> : <RotateCcw size={14} aria-hidden="true" />}开始 EJSON 还原
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
