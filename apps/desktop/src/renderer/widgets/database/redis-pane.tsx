import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Activity, AlertTriangle, Archive, ArrowRightLeft, BarChart3, ChevronDown, ChevronRight, Clock,
  Download, Folder, Key, List, Lock, MapPin, Pause, Play, Plus, Radio, RefreshCw, RotateCcw,
  Save, Search, Send, TerminalSquare, Trash2, TreePine, Upload, X,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbRedisInfoSection,
  DbRedisKeyDiffStatus,
  DbRedisKeySummary,
  DbRedisKeySyncResult,
  DbRedisKeyType,
  DbRedisKeyValue,
  DbRedisMemoryAnalyzeResult,
  DbRedisMutateParams,
  DbRedisPubSubMessageEventData,
  DbRedisPubSubSubscribeResult,
  DbRedisSnapshotResult,
  DbSessionSummary,
} from '@relaydock/protocol';
import { bytesLabel, extractFaultCode, faultText, timeLabel } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import {
  buildRedisKeyTree,
  isDangerousConfirmationError,
  isRedisDangerousCommand,
  sanitizeDefaultFileName,
  type RedisTreeNode,
} from './utils';

const MAX_PUBSUB_MESSAGES = 300;

export type RedisSubMode = 'browse' | 'cli' | 'info' | 'pubsub' | 'memory' | 'sync';
type NewRedisKeyType = 'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream' | 'bitmap' | 'hll' | 'geo' | 'json';

export interface DbRedisPaneProps {
  api: Bridge;
  connection: DbConnection;
  connections?: DbConnection[];
  session?: DbSessionSummary;
  initialDb?: number;
  initialKey?: string;
  keyNonce?: number;
  initialSubMode?: RedisSubMode;
  onEnsureSession: () => Promise<DbSessionSummary>;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

interface CliEntry {
  id: number;
  command: string;
  reply: string;
  ok: boolean;
  elapsedMs: number;
}

interface PubSubMessageEntry extends DbRedisPubSubMessageEventData {
  id: number;
}

const KEY_TYPES: ReadonlyArray<{ value: DbRedisKeyType | ''; label: string }> = [
  { value: '', label: '全部类型' },
  { value: 'string', label: 'String' },
  { value: 'hash', label: 'Hash' },
  { value: 'list', label: 'List' },
  { value: 'set', label: 'Set' },
  { value: 'zset', label: 'ZSet' },
  { value: 'stream', label: 'Stream' },
  { value: 'bitmap', label: 'Bitmap' },
  { value: 'hll', label: 'HyperLogLog' },
  { value: 'geo', label: 'Geo' },
  { value: 'json', label: 'RedisJSON' },
];

const SYNC_STATUS_META: Record<DbRedisKeyDiffStatus, { label: string; tone: 'good' | 'warn' | 'info' | 'neutral' }> = {
  only_source: { label: '仅源库', tone: 'good' },
  only_target: { label: '仅目标库', tone: 'info' },
  different: { label: '存在差异', tone: 'warn' },
  same: { label: '一致', tone: 'neutral' },
};

const MEMORY_TYPE_COLORS: Record<string, string> = {
  string: '#3b82f6',
  hash: '#10b981',
  list: '#f59e0b',
  set: '#8b5cf6',
  zset: '#ef4444',
  stream: '#06b6d4',
  json: '#ec4899',
  bitmap: '#14b8a6',
  hll: '#6366f1',
  geo: '#84cc16',
};

export function DbRedisPane({
  api,
  connection,
  connections,
  session,
  initialDb = 0,
  initialKey,
  keyNonce,
  initialSubMode = 'browse',
  onEnsureSession,
  onLog,
}: DbRedisPaneProps) {
  const [subMode, setSubMode] = useState<RedisSubMode>(initialSubMode);
  const [db, setDb] = useState(initialDb);
  const [dbCount, setDbCount] = useState(16);
  const [dbStats, setDbStats] = useState<Array<{ db: number; keys: number; expires: number }>>([]);
  const [infoSections, setInfoSections] = useState<DbRedisInfoSection[]>([]);
  const [pattern, setPattern] = useState('*');
  const [typeFilter, setTypeFilter] = useState<DbRedisKeyType | ''>('');
  const [viewMode, setViewMode] = useState<'tree' | 'flat'>('tree');
  const [expandedFolders, setExpandedFolders] = useState<Record<string, boolean>>({});

  const [keys, setKeys] = useState<DbRedisKeySummary[]>([]);
  const [cursor, setCursor] = useState('0');
  const [hasMore, setHasMore] = useState(false);
  const [dbSize, setDbSize] = useState<number>();
  const [loadingKeys, setLoadingKeys] = useState(true);

  const [selectedKeyName, setSelectedKeyName] = useState<string | undefined>(initialKey);
  const [keyDetail, setKeyDetail] = useState<DbRedisKeyValue>();
  const [loadingKey, setLoadingKey] = useState(false);

  // Key editors
  const [editStringVal, setEditStringVal] = useState('');
  const [editTtl, setEditTtl] = useState('');
  const [renameTarget, setRenameTarget] = useState('');
  const [addFieldKey, setAddFieldKey] = useState('');
  const [addFieldVal, setAddFieldVal] = useState('');
  const [addScore, setAddScore] = useState('0');
  const [listDirection, setListDirection] = useState<'left' | 'right'>('right');

  // Wave R2: Advanced type editors
  const [bitOffsetInput, setBitOffsetInput] = useState('0');
  const [bitValueInput, setBitValueInput] = useState<'0' | '1'>('1');
  const [hllMembersInput, setHllMembersInput] = useState('');
  const [geoMemberInput, setGeoMemberInput] = useState('');
  const [geoLonInput, setGeoLonInput] = useState('116.4074');
  const [geoLatInput, setGeoLatInput] = useState('39.9042');
  const [jsonPathInput, setJsonPathInput] = useState('$');

  // New Key Modal
  const [newKeyOpen, setNewKeyOpen] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyType, setNewKeyType] = useState<NewRedisKeyType>('string');
  const [newKeyValue, setNewKeyValue] = useState('');
  const [newKeyField, setNewKeyField] = useState('');
  const [newKeyScore, setNewKeyScore] = useState('1');
  const [newKeyBitOffset, setNewKeyBitOffset] = useState('0');
  const [newKeyBitValue, setNewKeyBitValue] = useState<'0' | '1'>('1');
  const [newKeyLon, setNewKeyLon] = useState('116.4074');
  const [newKeyLat, setNewKeyLat] = useState('39.9042');
  const [newKeyJsonPath, setNewKeyJsonPath] = useState('$');
  const [newKeyTtl, setNewKeyTtl] = useState('');

  // CLI Console
  const [cliInput, setCliInput] = useState('');
  const [cliHistory, setCliHistory] = useState<CliEntry[]>([]);
  const [cliBusy, setCliBusy] = useState(false);
  const [cliDangerCmd, setCliDangerCmd] = useState<{ command: string; reason: string }>();

  // Pub/Sub state
  const [subChannelsInput, setSubChannelsInput] = useState('notifications');
  const [subPatternsInput, setSubPatternsInput] = useState('');
  const [subscriptions, setSubscriptions] = useState<DbRedisPubSubSubscribeResult[]>([]);
  const [pubsubMessages, setPubsubMessages] = useState<PubSubMessageEntry[]>([]);
  const [pubsubPaused, setPubsubPaused] = useState(false);
  const [pubsubFilter, setPubsubFilter] = useState('');
  const [pubChannel, setPubChannel] = useState('notifications');
  const [pubPayload, setPubPayload] = useState('');
  const [pubsubBusy, setPubsubBusy] = useState(false);
  const pubsubPausedRef = useRef(false);
  pubsubPausedRef.current = pubsubPaused;
  const subscriptionsRef = useRef<DbRedisPubSubSubscribeResult[]>([]);
  subscriptionsRef.current = subscriptions;
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const pubsubSeqRef = useRef(1);

  // Wave R2: Memory Analyze state
  const [memPattern, setMemPattern] = useState('*');
  const [memMaxKeys, setMemMaxKeys] = useState('500');
  const [memTopN, setMemTopN] = useState('20');
  const [memResult, setMemResult] = useState<DbRedisMemoryAnalyzeResult>();
  const [memBusy, setMemBusy] = useState(false);

  // Wave R2: Persistence & RESP Snapshot state
  const [snapPattern, setSnapPattern] = useState('*');
  const [snapBusy, setSnapBusy] = useState(false);
  const [snapResult, setSnapResult] = useState<DbRedisSnapshotResult>();
  const [snapConfirmAction, setSnapConfirmAction] = useState<'bgsave' | 'bgrewriteaof'>();
  const [respImportOpen, setRespImportOpen] = useState(false);
  const [respImportToken, setRespImportToken] = useState('');
  const [respImportFileName, setRespImportFileName] = useState('');
  const [respImportReplace, setRespImportReplace] = useState(false);
  const [respImportConfirm, setRespImportConfirm] = useState(false);

  // Wave R2: String/Bitmap/HLL & ZSet/Geo view override (native Redis TYPE alignment)
  const [detailViewMode, setDetailViewMode] = useState<'auto' | 'string' | 'bitmap' | 'hll' | 'zset' | 'geo'>('auto');
  const selectedKeyNameRef = useRef<string | undefined>(selectedKeyName);
  selectedKeyNameRef.current = selectedKeyName;

  // Wave R2: Cross-Instance Key Sync state
  const redisConnections = useMemo(() => {
    const list = (connections ?? []).filter((c) => c.engine === 'redis');
    return list.some((c) => c.id === connection.id) ? list : [connection, ...list];
  }, [connection, connections]);
  const defaultSyncTarget = useMemo(
    () => redisConnections.find((c) => c.id !== connection.id) ?? connection,
    [connection, redisConnections],
  );
  const [syncTargetConnId, setSyncTargetConnId] = useState(defaultSyncTarget.id);
  const [syncTargetDb, setSyncTargetDb] = useState(defaultSyncTarget.id === connection.id ? (initialDb === 0 ? 1 : 0) : (defaultSyncTarget.options?.redis?.db ?? 0));
  const [syncPattern, setSyncPattern] = useState('*');
  const [syncMaxKeys, setSyncMaxKeys] = useState('500');
  const [syncStatusFilter, setSyncStatusFilter] = useState<'all' | DbRedisKeyDiffStatus>('all');
  const [syncDiffResult, setSyncDiffResult] = useState<DbRedisKeySyncResult>();
  const [syncTransferResult, setSyncTransferResult] = useState<DbRedisKeySyncResult>();
  const [syncSelectedKeys, setSyncSelectedKeys] = useState<Set<string>>(() => new Set());
  const [syncPreserveTtl, setSyncPreserveTtl] = useState(true);
  const [syncReplaceExisting, setSyncReplaceExisting] = useState(false);
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncConfirmOpen, setSyncConfirmOpen] = useState(false);

  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const readOnly = Boolean(connection.readOnly || session?.readOnly);
  const keySeparator = connection.options?.redis?.keySeparator || ':';

  const activeDetailView: DbRedisKeyType | undefined = useMemo(() => {
    if (!keyDetail) return undefined;
    if (keyDetail.type === 'string' || keyDetail.type === 'bitmap' || keyDetail.type === 'hll') {
      if (detailViewMode === 'string' || detailViewMode === 'bitmap' || detailViewMode === 'hll') {
        return detailViewMode;
      }
      if (keyDetail.type === 'bitmap') return 'bitmap';
      if (keyDetail.type === 'hll') return 'hll';
      if (keyDetail.stringBinary && keyDetail.bitCount !== undefined) return 'bitmap';
      return 'string';
    }
    if (keyDetail.type === 'zset' || keyDetail.type === 'geo') {
      if (detailViewMode === 'zset' || detailViewMode === 'geo') {
        return detailViewMode;
      }
      if (keyDetail.type === 'geo') return 'geo';
      if (keyDetail.geoMembers && keyDetail.geoMembers.length > 0) return 'geo';
      return 'zset';
    }
    return keyDetail.type;
  }, [detailViewMode, keyDetail]);

  const loadInfo = useCallback(async () => {
    try {
      const activeSession = session ?? await onEnsureSession();
      const info = await api.call('db.redis.info', { sessionId: activeSession.sessionId });
      setDbCount(Math.max(1, info.dbCount || 16));
      setDbStats(info.databases ?? []);
      setInfoSections(info.sections ?? []);
    } catch {
      /* INFO may be restricted by ACL */
    }
  }, [api, onEnsureSession, session]);

  const scanKeys = useCallback(async (opts?: { reset?: boolean; nextDb?: number; nextPattern?: string; nextType?: DbRedisKeyType | '' }) => {
    const reset = opts?.reset ?? true;
    const targetDb = opts?.nextDb ?? db;
    const targetPattern = opts?.nextPattern ?? pattern;
    const targetType = opts?.nextType ?? typeFilter;
    setLoadingKeys(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.redis.scanKeys', {
        sessionId: activeSession.sessionId,
        db: targetDb,
        pattern: targetPattern.trim() || '*',
        ...(targetType ? { keyType: targetType } : {}),
        cursor: reset ? '0' : cursor,
        count: 200,
        includeMeta: true,
      });
      setCursor(res.cursor);
      setHasMore(res.hasMore);
      setDbSize(res.dbSize);
      setKeys((prev) => {
        if (reset) return res.keys ?? [];
        const existing = new Set(prev.map((k) => k.key));
        return [...prev, ...(res.keys ?? []).filter((k) => !existing.has(k.key))];
      });
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoadingKeys(false);
    }
  }, [api, cursor, db, onEnsureSession, pattern, session, typeFilter]);

  const loadKeyDetail = useCallback(async (
    keyName: string,
    targetDb = db,
    preferredView?: 'auto' | 'string' | 'bitmap' | 'hll' | 'zset' | 'geo',
  ) => {
    if (preferredView !== undefined) {
      setDetailViewMode(preferredView);
    } else if (keyName !== selectedKeyNameRef.current) {
      setDetailViewMode('auto');
    }
    setSelectedKeyName(keyName);
    setLoadingKey(true);
    setError('');
    setNotice('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const detail = await api.call('db.redis.getKey', {
        sessionId: activeSession.sessionId,
        db: targetDb,
        key: keyName,
        count: 200,
        start: 0,
        stop: 199,
      });
      setKeyDetail(detail);
      setEditStringVal(detail.stringValue ?? detail.jsonValue ?? '');
      setEditTtl(detail.ttlSeconds >= 0 ? String(detail.ttlSeconds) : '');
      setRenameTarget(detail.key);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoadingKey(false);
    }
  }, [api, db, onEnsureSession, session]);

  useEffect(() => {
    void loadInfo();
    void scanKeys({ reset: true, nextDb: db });
  }, [connection.id, db]);

  useEffect(() => {
    if (initialKey) {
      setSubMode('browse');
      if (initialDb !== db) setDb(initialDb);
      void loadKeyDetail(initialKey, initialDb);
    }
  }, [initialKey, keyNonce]);

  const keyTree = useMemo(() => buildRedisKeyTree(keys, keySeparator), [keySeparator, keys]);

  async function mutateCurrentKey(params: Omit<DbRedisMutateParams, 'sessionId' | 'db'>) {
    if (readOnly) {
      setError('当前 Redis 连接处于只读模式，禁止修改键值。');
      return;
    }
    setMutating(true);
    setError('');
    setNotice('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.redis.mutateKey', {
        ...params,
        sessionId: activeSession.sessionId,
        db,
      });
      if (res.key) {
        setKeyDetail(res.key);
        setEditStringVal(res.key.stringValue ?? res.key.jsonValue ?? '');
        setEditTtl(res.key.ttlSeconds >= 0 ? String(res.key.ttlSeconds) : '');
        setRenameTarget(res.key.key);
        setSelectedKeyName(res.key.key);
      } else if (selectedKeyName && params.action !== 'delete') {
        await loadKeyDetail(selectedKeyName);
      }
      setNotice('Redis 变更已生效。');
      onLog?.('success', `Redis DB${db}`, `执行 ${params.action}`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setMutating(false);
    }
  }

  async function handleCreateNewKey(e: FormEvent) {
    e.preventDefault();
    if (!newKeyName.trim() || readOnly) return;
    setMutating(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const key = newKeyName.trim();
      const ttl = newKeyTtl.trim() ? Number(newKeyTtl) : undefined;
      if (newKeyType === 'string') {
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'set_string',
          value: newKeyValue,
          ...(ttl !== undefined && ttl > 0 ? { ttlSeconds: ttl } : {}),
        });
      } else if (newKeyType === 'hash') {
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'hash_set',
          field: newKeyField.trim() || 'field1',
          value: newKeyValue,
        });
      } else if (newKeyType === 'list') {
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'list_push',
          value: newKeyValue,
          direction: 'right',
        });
      } else if (newKeyType === 'set') {
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'set_add',
          value: newKeyValue,
        });
      } else if (newKeyType === 'zset') {
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'zset_add',
          value: newKeyValue,
          score: Number(newKeyScore) || 0,
        });
      } else if (newKeyType === 'stream') {
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'stream_add',
          fields: { [newKeyField.trim() || 'message']: newKeyValue },
        });
      } else if (newKeyType === 'bitmap') {
        const offset = Math.max(0, Math.floor(Number(newKeyBitOffset) || 0));
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'bit_set',
          bitOffset: offset,
          bitValue: newKeyBitValue === '1' ? 1 : 0,
        });
      } else if (newKeyType === 'hll') {
        const members = newKeyValue.split(/[,，\r\n]+/).map((s) => s.trim()).filter(Boolean);
        if (members.length === 0) {
          setError('请至少输入一个 HyperLogLog 初始元素。');
          setMutating(false);
          return;
        }
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'hll_add',
          members,
        });
      } else if (newKeyType === 'geo') {
        const lon = Number(newKeyLon);
        const lat = Number(newKeyLat);
        if (!Number.isFinite(lon) || lon < -180 || lon > 180 || !Number.isFinite(lat) || lat < -90 || lat > 90) {
          setError('请输入有效的经度 (-180..180) 与纬度 (-90..90)。');
          setMutating(false);
          return;
        }
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'geo_add',
          value: newKeyValue.trim() || newKeyField.trim() || 'point1',
          longitude: lon,
          latitude: lat,
        });
      } else if (newKeyType === 'json') {
        const rawJson = newKeyValue.trim() || '{}';
        try {
          JSON.parse(rawJson);
        } catch {
          setError('RedisJSON 初始值必须是合法的 JSON 字符串。');
          setMutating(false);
          return;
        }
        await api.call('db.redis.mutateKey', {
          sessionId: activeSession.sessionId,
          db,
          key,
          action: 'json_set',
          jsonPath: newKeyJsonPath.trim() || '$',
          value: rawJson,
        });
      }
      if (ttl !== undefined && ttl > 0 && newKeyType !== 'string') {
        await api.call('db.redis.mutateKey', { sessionId: activeSession.sessionId, db, key, action: 'expire', ttlSeconds: ttl });
      }
      const preferredView = newKeyType === 'bitmap' || newKeyType === 'hll' || newKeyType === 'geo' ? newKeyType : 'auto';
      setNewKeyOpen(false);
      setNewKeyName('');
      setNewKeyValue('');
      setNewKeyField('');
      await scanKeys({ reset: true });
      await loadKeyDetail(key, db, preferredView);
      setNotice(`已创建 Key：${key}`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setMutating(false);
    }
  }

  async function runCliCommand(rawCommand: string, confirmedDangerous = false) {
    const cmd = rawCommand.trim();
    if (!cmd || cliBusy) return;
    if (!confirmedDangerous && isRedisDangerousCommand(cmd)) {
      setCliDangerCmd({
        command: cmd,
        reason: '检测到 Redis 高危清空命令（FLUSHALL / FLUSHDB），将清空当前库或整实例数据。',
      });
      return;
    }
    setCliBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.redis.execCommand', {
        sessionId: activeSession.sessionId,
        db,
        command: cmd,
        ...(confirmedDangerous ? { confirmedDangerous: true } : {}),
      });
      if (res.requiresConfirmation) {
        setCliDangerCmd({ command: cmd, reason: res.dangerousReason || '后端安全护栏要求确认此高危 Redis 命令。' });
        setCliBusy(false);
        return;
      }
      setCliHistory((prev) => [
        ...prev,
        { id: Date.now() + prev.length, command: cmd, reply: res.text, ok: res.ok, elapsedMs: res.elapsedMs },
      ]);
      setCliInput('');
      onLog?.(res.ok ? 'info' : 'error', `Redis CLI (DB${db})`, `${cmd} → ${res.text.slice(0, 80)}`);
    } catch (cause) {
      const code = extractFaultCode(cause);
      if (!confirmedDangerous && (code === 'DB_CONFIRMATION_REQUIRED' || code === 'DB_CONFIRM_REQUIRED')) {
        setCliDangerCmd({ command: cmd, reason: faultText(cause) });
        setCliBusy(false);
        return;
      }
      const msg = faultText(cause);
      if (code === 'DB_REDIS_COMMAND_BLOCKED') {
        setError(msg);
      }
      setCliHistory((prev) => [
        ...prev,
        { id: Date.now() + prev.length, command: cmd, reply: msg, ok: false, elapsedMs: 0 },
      ]);
    } finally {
      setCliBusy(false);
    }
  }

  // Subscribe to streaming Redis Pub/Sub messages (bounded to MAX_PUBSUB_MESSAGES)
  useEffect(() => {
    const off = api.subscribe((event) => {
      if (event.topic !== 'db.redis.pubsub.message' || !event.data || typeof event.data !== 'object') return;
      if (pubsubPausedRef.current) return;
      const msg = event.data as DbRedisPubSubMessageEventData;
      if (!msg.subscriptionId) return;
      const owned = subscriptionsRef.current.some((s) => s.subscriptionId === msg.subscriptionId);
      if (!owned) return;
      setPubsubMessages((prev) => {
        const entry: PubSubMessageEntry = { ...msg, id: pubsubSeqRef.current++ };
        const next = [entry, ...prev];
        return next.length > MAX_PUBSUB_MESSAGES ? next.slice(0, MAX_PUBSUB_MESSAGES) : next;
      });
    });
    return () => {
      off();
      const sid = sessionRef.current?.sessionId;
      if (sid && subscriptionsRef.current.length > 0) {
        void api.call('db.redis.pubsub.unsubscribe', { sessionId: sid }).catch(() => {});
      }
    };
  }, [api]);

  async function handlePubSubSubscribe(e: FormEvent) {
    e.preventDefault();
    if (pubsubBusy) return;
    const channels = subChannelsInput.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    const patterns = subPatternsInput.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean);
    if (channels.length === 0 && patterns.length === 0) {
      setError('请至少输入一个频道名或通配模式（如 order:*）。');
      return;
    }
    setPubsubBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.redis.pubsub.subscribe', {
        sessionId: activeSession.sessionId,
        channels,
        ...(patterns.length > 0 ? { patterns } : {}),
      });
      setSubscriptions((prev) => [...prev.filter((s) => s.subscriptionId !== res.subscriptionId), res]);
      setNotice(`已订阅 ${[...res.channels, ...res.patterns].join(', ')}。`);
      onLog?.('info', 'Redis Pub/Sub', `已创建订阅 ${res.subscriptionId}`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setPubsubBusy(false);
    }
  }

  async function handlePubSubUnsubscribe(subscriptionId?: string) {
    if (pubsubBusy) return;
    setPubsubBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      await api.call('db.redis.pubsub.unsubscribe', {
        sessionId: activeSession.sessionId,
        ...(subscriptionId ? { subscriptionId } : {}),
      });
      setSubscriptions((prev) => (subscriptionId ? prev.filter((s) => s.subscriptionId !== subscriptionId) : []));
      setNotice(subscriptionId ? '已取消该 Pub/Sub 订阅。' : '已取消全部 Pub/Sub 订阅。');
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setPubsubBusy(false);
    }
  }

  async function handlePubSubPublish(e: FormEvent) {
    e.preventDefault();
    if (readOnly) {
      setError('当前 Redis 连接处于只读模式，禁止发布消息。');
      return;
    }
    if (!pubChannel.trim() || pubsubBusy) return;
    setPubsubBusy(true);
    setError('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.redis.pubsub.publish', {
        sessionId: activeSession.sessionId,
        channel: pubChannel.trim(),
        message: pubPayload,
      });
      setPubPayload('');
      setNotice(`已发布消息至频道「${pubChannel.trim()}」，触达 ${res.receivers} 个订阅者。`);
      onLog?.('success', 'Redis Pub/Sub', `PUBLISH ${pubChannel.trim()} → ${res.receivers} receivers`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setPubsubBusy(false);
    }
  }

  const visiblePubSubMessages = useMemo(() => {
    const needle = pubsubFilter.trim().toLowerCase();
    if (!needle) return pubsubMessages;
    return pubsubMessages.filter((m) => `${m.channel} ${m.pattern ?? ''} ${m.payload}`.toLowerCase().includes(needle));
  }, [pubsubFilter, pubsubMessages]);

  const syncTargetConn = useMemo(
    () => redisConnections.find((c) => c.id === syncTargetConnId),
    [redisConnections, syncTargetConnId],
  );
  const syncTargetReadOnly = Boolean(syncTargetConn?.readOnly);

  const visibleSyncItems = useMemo(() => {
    const items = syncDiffResult?.items ?? [];
    if (syncStatusFilter === 'all') return items;
    return items.filter((item) => item.status === syncStatusFilter);
  }, [syncDiffResult, syncStatusFilter]);

  const syncableKeys = useMemo(
    () => visibleSyncItems.filter((item) => item.status !== 'only_target').map((item) => item.key),
    [visibleSyncItems],
  );

  async function handleMemoryAnalyze(e?: FormEvent) {
    e?.preventDefault();
    if (memBusy) return;
    setMemBusy(true);
    setError('');
    setNotice('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const parsedMax = Number(memMaxKeys);
      const maxKeys = Number.isFinite(parsedMax) ? Math.min(5000, Math.max(1, Math.floor(parsedMax))) : 500;
      const parsedTop = Number(memTopN);
      const topN = Number.isFinite(parsedTop) ? Math.min(200, Math.max(1, Math.floor(parsedTop))) : 20;
      const res = await api.call('db.redis.memoryAnalyze', {
        sessionId: activeSession.sessionId,
        db,
        pattern: memPattern.trim() || '*',
        maxKeys,
        topN,
      });
      setMemResult(res);
      const msg = `内存分析完成：扫描 ${res.scannedKeys} 个键，总占用 ${bytesLabel(res.totalBytes)}（${res.elapsedMs} ms）。`;
      setNotice(msg);
      onLog?.('info', `Redis DB${db}`, msg);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setMemBusy(false);
    }
  }

  function handleJumpToKeyFromMemory(keyName: string) {
    setSubMode('browse');
    void loadKeyDetail(keyName, db);
  }

  async function handleSnapshotAction(action: 'bgsave' | 'bgrewriteaof' | 'export_resp', confirmed = false) {
    if (snapBusy) return;
    if ((action === 'bgsave' || action === 'bgrewriteaof') && readOnly) {
      setError('当前处于只读模式，禁止触发服务端持久化命令。');
      return;
    }
    if ((action === 'bgsave' || action === 'bgrewriteaof') && !confirmed) {
      setSnapConfirmAction(action);
      return;
    }
    setSnapBusy(true);
    setError('');
    setNotice('');
    try {
      const activeSession = session ?? await onEnsureSession();
      if (action === 'export_resp') {
        const picked = await api.call('dialog.pick', {
          purpose: 'dbBackupSave',
          defaultName: sanitizeDefaultFileName(`${connection.name}-db${db}`, '.resp', 'redis_snapshot'),
        });
        if (!picked) return;
        const res = await api.call('db.redis.snapshot', {
          sessionId: activeSession.sessionId,
          db,
          action: 'export_resp',
          pattern: snapPattern.trim() || '*',
          outputToken: picked.token,
        });
        setSnapResult(res);
        const msg = `${res.summary}（保存至 ${picked.name}，${res.elapsedMs} ms）`;
        setNotice(msg);
        onLog?.('success', `Redis DB${db}`, msg);
      } else {
        const res = await api.call('db.redis.snapshot', {
          sessionId: activeSession.sessionId,
          db,
          action,
          confirmed: true,
        });
        setSnapConfirmAction(undefined);
        setSnapResult(res);
        const msg = `${res.summary}（${res.elapsedMs} ms）`;
        setNotice(msg);
        onLog?.('success', `Redis DB${db}`, msg);
      }
    } catch (cause) {
      const code = extractFaultCode(cause);
      if ((action === 'bgsave' || action === 'bgrewriteaof') && !confirmed && isDangerousConfirmationError(code)) {
        setSnapConfirmAction(action);
      } else {
        setError(faultText(cause));
      }
    } finally {
      setSnapBusy(false);
    }
  }

  async function handlePickRespImportFile() {
    if (snapBusy) return;
    setError('');
    try {
      const picked = await api.call('dialog.pick', { purpose: 'dbRestoreFile' });
      if (picked) {
        setRespImportToken(picked.token);
        setRespImportFileName(picked.name);
      }
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleImportResp(e: FormEvent) {
    e.preventDefault();
    if (readOnly || snapBusy) return;
    if (!respImportToken) {
      setError('请先选择待导入的 RESP 快照文件。');
      return;
    }
    if (!respImportConfirm) {
      setError('请先勾选导入确认复选框。');
      return;
    }
    setSnapBusy(true);
    setError('');
    setNotice('');
    try {
      const activeSession = session ?? await onEnsureSession();
      const res = await api.call('db.redis.snapshot', {
        sessionId: activeSession.sessionId,
        db,
        action: 'import_resp',
        fileToken: respImportToken,
        replaceExisting: respImportReplace,
        confirmed: true,
      });
      setSnapResult(res);
      setRespImportOpen(false);
      setRespImportToken('');
      setRespImportFileName('');
      setRespImportConfirm(false);
      const msg = `${res.summary}（${res.elapsedMs} ms）`;
      setNotice(msg);
      onLog?.('success', `Redis DB${db}`, msg);
      await loadInfo();
      await scanKeys({ reset: true });
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSnapBusy(false);
    }
  }

  async function handleKeySyncDiff() {
    if (syncBusy) return;
    if (!syncTargetConnId) {
      setError('请选择目标 Redis 连接。');
      return;
    }
    setSyncBusy(true);
    setError('');
    setNotice('');
    try {
      const parsedMax = Number(syncMaxKeys);
      const maxKeys = Number.isFinite(parsedMax) ? Math.min(5000, Math.max(1, Math.floor(parsedMax))) : 500;
      const res = await api.call('db.redis.keySync', {
        sourceConnectionId: connection.id,
        sourceDb: db,
        targetConnectionId: syncTargetConnId,
        targetDb: syncTargetDb,
        action: 'diff',
        pattern: syncPattern.trim() || '*',
        maxKeys,
      });
      setSyncDiffResult(res);
      setSyncTransferResult(undefined);
      setSyncStatusFilter('all');
      setSyncSelectedKeys(new Set());
      const msg = `跨实例对比完成：仅源库 ${res.stats.onlySource}，仅目标库 ${res.stats.onlyTarget}，差异 ${res.stats.different}，一致 ${res.stats.same}（${res.elapsedMs} ms）。`;
      setNotice(msg);
      onLog?.('info', `Redis 同步 DB${db} → DB${syncTargetDb}`, msg);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setSyncBusy(false);
    }
  }

  async function handleKeySyncTransfer(confirmed = false) {
    if (syncBusy) return;
    if (!syncTargetConnId) {
      setError('请选择目标 Redis 连接。');
      return;
    }
    if (syncTargetReadOnly) {
      setError('目标 Redis 连接处于只读模式，禁止同步写入。');
      return;
    }
    const keysToSync = Array.from(syncSelectedKeys);
    if (keysToSync.length === 0) {
      setError('请至少勾选一个要同步的源端 Key。');
      return;
    }
    if (syncReplaceExisting && !confirmed) {
      setSyncConfirmOpen(true);
      return;
    }
    setSyncBusy(true);
    setError('');
    setNotice('');
    try {
      const res = await api.call('db.redis.keySync', {
        sourceConnectionId: connection.id,
        sourceDb: db,
        targetConnectionId: syncTargetConnId,
        targetDb: syncTargetDb,
        action: 'transfer',
        pattern: syncPattern.trim() || '*',
        keys: keysToSync,
        preserveTtl: syncPreserveTtl,
        replaceExisting: syncReplaceExisting,
        ...(confirmed ? { confirmed: true } : {}),
      });
      setSyncConfirmOpen(false);
      setSyncTransferResult(res);
      const msg = `跨实例同步完成：成功传输 ${res.transferred ?? 0} 个键，跳过 ${res.skipped ?? 0} 个键（${res.elapsedMs} ms）。`;
      setNotice(msg);
      onLog?.('success', `Redis 同步 DB${db} → DB${syncTargetDb}`, msg);
    } catch (cause) {
      const code = extractFaultCode(cause);
      if (!confirmed && isDangerousConfirmationError(code)) {
        setSyncConfirmOpen(true);
      } else {
        setError(faultText(cause));
      }
    } finally {
      setSyncBusy(false);
    }
  }

  function renderTreeNodes(nodes: RedisTreeNode[], depth = 0) {
    return nodes.map((node) => {
      if (node.isFolder) {
        const open = Boolean(expandedFolders[node.id]);
        return (
          <li key={node.id}>
            <button
              type="button"
              className="db-redis-tree-row is-folder"
              style={{ paddingInlineStart: `${8 + depth * 14}px` }}
              onClick={() => setExpandedFolders((prev) => ({ ...prev, [node.id]: !open }))}
            >
              {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              <Folder size={13} aria-hidden="true" />
              <span className="db-tree-label">{node.label}</span>
              <small className="db-tree-count">{node.keyCount}</small>
            </button>
            {open && <ul className="db-redis-tree-list">{renderTreeNodes(node.children, depth + 1)}</ul>}
          </li>
        );
      }
      const summary = node.keySummary!;
      const active = selectedKeyName === summary.key;
      return (
        <li key={node.id}>
          <button
            type="button"
            className={`db-redis-tree-row${active ? ' is-selected' : ''}`}
            style={{ paddingInlineStart: `${12 + depth * 14}px` }}
            onClick={() => void loadKeyDetail(summary.key)}
          >
            <Key size={12} aria-hidden="true" />
            <span className="db-tree-label" title={summary.key}>{node.label}</span>
            <span className={`db-redis-type type-${summary.type}`}>{summary.type}</span>
          </button>
        </li>
      );
    });
  }

  return (
    <div className="db-redis-pane">
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group">
          <select
            aria-label="选择 Redis DB"
            className="db-tb-select"
            value={db}
            onChange={(e) => {
              const next = Number(e.currentTarget.value);
              setDb(next);
              setSelectedKeyName(undefined);
              setKeyDetail(undefined);
            }}
          >
            {Array.from({ length: dbCount }, (_, idx) => {
              const stat = dbStats.find((s) => s.db === idx);
              return (
                <option key={idx} value={idx}>
                  DB {idx}{stat ? ` (${stat.keys} keys)` : ''}
                </option>
              );
            })}
          </select>
          <button type="button" className={`db-tb-btn${subMode === 'browse' ? ' is-active' : ''}`} onClick={() => setSubMode('browse')}>
            <Key size={14} aria-hidden="true" /><span>键值浏览</span>
          </button>
          <button type="button" className={`db-tb-btn${subMode === 'cli' ? ' is-active' : ''}`} onClick={() => setSubMode('cli')}>
            <TerminalSquare size={14} aria-hidden="true" /><span>CLI 控制台</span>
          </button>
          <button type="button" className={`db-tb-btn${subMode === 'pubsub' ? ' is-active' : ''}`} onClick={() => setSubMode('pubsub')}>
            <Radio size={14} aria-hidden="true" /><span>Pub/Sub{subscriptions.length > 0 ? ` (${subscriptions.length})` : ''}</span>
          </button>
          <button type="button" className={`db-tb-btn${subMode === 'memory' ? ' is-active' : ''}`} onClick={() => setSubMode('memory')}>
            <BarChart3 size={14} aria-hidden="true" /><span>内存分析</span>
          </button>
          <button type="button" className={`db-tb-btn${subMode === 'sync' ? ' is-active' : ''}`} onClick={() => setSubMode('sync')}>
            <ArrowRightLeft size={14} aria-hidden="true" /><span>跨实例同步</span>
          </button>
          <button type="button" className={`db-tb-btn${subMode === 'info' ? ' is-active' : ''}`} onClick={() => { setSubMode('info'); void loadInfo(); }}>
            <Activity size={14} aria-hidden="true" /><span>INFO 与快照</span>
          </button>
        </div>

        <div className="db-toolbar-group">
          {readOnly && <Badge tone="warn"><Lock size={12} aria-hidden="true" />只读</Badge>}
          {dbSize !== undefined && <span className="db-muted-chip">DBSize: {dbSize}</span>}
          {subMode === 'browse' && (
            <>
              <button type="button" className="db-tb-btn is-primary" disabled={readOnly} onClick={() => setNewKeyOpen(true)}>
                <Plus size={14} aria-hidden="true" /><span>新增 Key</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={loadingKeys} onClick={() => void scanKeys({ reset: true })}>
                <RefreshCw size={14} aria-hidden="true" /><span>刷新</span>
              </button>
            </>
          )}
        </div>
      </div>

      {error && <div className="db-inline-banner"><Notice tone="error">{error}</Notice></div>}
      {notice && <div className="db-inline-banner"><Notice tone="good">{notice}</Notice></div>}

      {subMode === 'browse' && (
        <div className="db-redis-split">
          <div className="db-redis-keys">
            <form
              className="db-redis-filter"
              onSubmit={(e) => {
                e.preventDefault();
                void scanKeys({ reset: true, nextPattern: pattern, nextType: typeFilter });
              }}
            >
              <label className="rd-search">
                <Search size={13} aria-hidden="true" />
                <input
                  aria-label="Key 匹配模式"
                  placeholder="SCAN 模式，如 user:*"
                  value={pattern}
                  onChange={(e) => setPattern(e.currentTarget.value)}
                />
              </label>
              <select
                aria-label="按数据类型筛选"
                value={typeFilter}
                onChange={(e) => {
                  const next = e.currentTarget.value as DbRedisKeyType | '';
                  setTypeFilter(next);
                  void scanKeys({ reset: true, nextType: next });
                }}
              >
                {KEY_TYPES.map((t) => <option key={t.value} value={t.value}>{t.label}</option>)}
              </select>
              <button type="submit" className="db-tb-btn is-primary" disabled={loadingKeys}>SCAN</button>
              <button
                type="button"
                className="db-tb-btn"
                title={viewMode === 'tree' ? '切换为扁平列表' : '切换为命名空间树'}
                onClick={() => setViewMode((v) => (v === 'tree' ? 'flat' : 'tree'))}
              >
                {viewMode === 'tree' ? <List size={14} aria-hidden="true" /> : <TreePine size={14} aria-hidden="true" />}
              </button>
            </form>

            <div className="db-redis-key-scroll">
              {loadingKeys && keys.length === 0 ? (
                <p className="rd-loading db-pad"><Spinner />正在 SCAN 扫描键列表…</p>
              ) : keys.length === 0 ? (
                <div className="db-pad">
                  <EmptyState icon={<Key size={18} />} title="当前 DB 未扫描到匹配键">
                    可修改匹配模式或切换 DB 编号后重新 SCAN。
                  </EmptyState>
                </div>
              ) : viewMode === 'tree' ? (
                <ul className="db-redis-tree-list" role="tree" aria-label="Redis 键命名空间树">
                  {renderTreeNodes(keyTree)}
                </ul>
              ) : (
                <ul className="db-redis-tree-list" role="listbox" aria-label="Redis 键列表">
                  {keys.map((k) => (
                    <li key={k.key}>
                      <button
                        type="button"
                        className={`db-redis-tree-row${selectedKeyName === k.key ? ' is-selected' : ''}`}
                        onClick={() => void loadKeyDetail(k.key)}
                      >
                        <Key size={12} aria-hidden="true" />
                        <span className="db-tree-label">{k.key}</span>
                        <span className={`db-redis-type type-${k.type}`}>{k.type}</span>
                        <small className="db-tree-count">{k.ttlSeconds < 0 ? '永久' : `${k.ttlSeconds}s`}</small>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <footer className="db-redis-keys-foot">
              <span>已加载 {keys.length} 键</span>
              {hasMore && (
                <button type="button" className="db-tb-btn" disabled={loadingKeys} onClick={() => void scanKeys({ reset: false })}>
                  {loadingKeys && <Spinner />}扫描更多 (cursor {cursor})
                </button>
              )}
            </footer>
          </div>

          <div className="db-redis-detail">
            {loadingKey ? (
              <p className="rd-loading db-pad"><Spinner />正在读取键详情…</p>
            ) : !keyDetail ? (
              <div className="db-pad">
                <EmptyState icon={<Key size={20} />} title="选择左侧 Redis Key 查看或编辑">
                  支持 String、Hash、List、Set、ZSet、Stream 全类型可视化读写与 TTL 管理。
                </EmptyState>
              </div>
            ) : (
              <div className="db-redis-editor">
                <header className="db-redis-detail-head">
                  <div className="db-redis-key-title">
                    <span className={`db-redis-type type-${keyDetail.type}`}>{keyDetail.type.toUpperCase()}</span>
                    <input
                      aria-label="Key 名称"
                      value={renameTarget}
                      disabled={readOnly || mutating}
                      onChange={(e) => setRenameTarget(e.currentTarget.value)}
                    />
                    {renameTarget.trim() && renameTarget.trim() !== keyDetail.key && (
                      <button
                        type="button"
                        className="db-tb-btn"
                        disabled={readOnly || mutating}
                        onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'rename', newKey: renameTarget.trim() })}
                      >
                        重命名
                      </button>
                    )}
                  </div>
                  <div className="db-toolbar-group">
                    <label className="db-ttl-box">
                      <Clock size={13} aria-hidden="true" />
                      <span>TTL(秒)</span>
                      <input
                        aria-label="TTL 秒数"
                        type="number"
                        placeholder="永久 (-1)"
                        value={editTtl}
                        disabled={readOnly || mutating}
                        onChange={(e) => setEditTtl(e.currentTarget.value)}
                      />
                    </label>
                    <button
                      type="button"
                      className="db-tb-btn"
                      disabled={readOnly || mutating}
                      onClick={() => {
                        const sec = Number(editTtl);
                        if (!editTtl.trim() || sec < 0) {
                          void mutateCurrentKey({ key: keyDetail.key, action: 'persist' });
                        } else {
                          void mutateCurrentKey({ key: keyDetail.key, action: 'expire', ttlSeconds: sec });
                        }
                      }}
                    >
                      更新 TTL
                    </button>
                    <button
                      type="button"
                      className="db-tb-btn is-danger"
                      disabled={readOnly || mutating}
                      onClick={() => {
                        void mutateCurrentKey({ key: keyDetail.key, action: 'delete', confirmed: true }).then(() => {
                          setKeyDetail(undefined);
                          setSelectedKeyName(undefined);
                          void scanKeys({ reset: true });
                        });
                      }}
                    >
                      <Trash2 size={13} aria-hidden="true" />删除 Key
                    </button>
                  </div>
                </header>

                {(keyDetail.type === 'string' || keyDetail.type === 'bitmap' || keyDetail.type === 'hll') && (
                  <div className="db-toolbar-group" role="group" aria-label="键值视图切换">
                    <button
                      type="button"
                      className={`db-tb-btn${activeDetailView === 'string' ? ' is-active' : ''}`}
                      aria-pressed={activeDetailView === 'string'}
                      onClick={() => setDetailViewMode('string')}
                    >
                      字符串
                    </button>
                    <button
                      type="button"
                      className={`db-tb-btn${activeDetailView === 'bitmap' ? ' is-active' : ''}`}
                      aria-pressed={activeDetailView === 'bitmap'}
                      onClick={() => setDetailViewMode('bitmap')}
                    >
                      Bitmap 位图{keyDetail.bitCount !== undefined ? ` (${keyDetail.bitCount})` : ''}
                    </button>
                    <button
                      type="button"
                      className={`db-tb-btn${activeDetailView === 'hll' ? ' is-active' : ''}`}
                      aria-pressed={activeDetailView === 'hll'}
                      onClick={() => setDetailViewMode('hll')}
                    >
                      HyperLogLog
                    </button>
                  </div>
                )}

                {(keyDetail.type === 'zset' || keyDetail.type === 'geo') && (
                  <div className="db-toolbar-group" role="group" aria-label="键值视图切换">
                    <button
                      type="button"
                      className={`db-tb-btn${activeDetailView === 'zset' ? ' is-active' : ''}`}
                      aria-pressed={activeDetailView === 'zset'}
                      onClick={() => setDetailViewMode('zset')}
                    >
                      有序集合 (ZSet)
                    </button>
                    <button
                      type="button"
                      className={`db-tb-btn${activeDetailView === 'geo' ? ' is-active' : ''}`}
                      aria-pressed={activeDetailView === 'geo'}
                      onClick={() => setDetailViewMode('geo')}
                    >
                      Geo 地理空间{keyDetail.geoMembers && keyDetail.geoMembers.length > 0 ? ` (${keyDetail.geoMembers.length})` : ''}
                    </button>
                  </div>
                )}

                {activeDetailView === 'string' && (
                  <div className="db-redis-body-stack">
                    <textarea
                      className="db-cell-textarea"
                      aria-label="String 键值"
                      value={editStringVal}
                      readOnly={readOnly}
                      onChange={(e) => setEditStringVal(e.currentTarget.value)}
                    />
                    <div className="db-toolbar-group">
                      <button
                        type="button"
                        className="db-tb-btn is-primary"
                        disabled={readOnly || mutating}
                        onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'set_string', value: editStringVal })}
                      >
                        <Save size={13} aria-hidden="true" />保存键值
                      </button>
                    </div>
                  </div>
                )}

                {activeDetailView === 'json' && (
                  <div className="db-redis-body-stack" aria-label="RedisJSON 编辑器">
                    <div className="db-redis-add-row">
                      <input
                        aria-label="JSONPath 路径"
                        placeholder="JSONPath（默认 $）"
                        value={jsonPathInput}
                        disabled={readOnly || mutating}
                        onChange={(e) => setJsonPathInput(e.currentTarget.value)}
                      />
                      <button
                        type="button"
                        className="db-tb-btn is-primary"
                        disabled={readOnly || mutating}
                        onClick={() => {
                          try {
                            JSON.parse(editStringVal.trim() || '{}');
                          } catch {
                            setError('JSON 语法无效，请检查后重试。');
                            return;
                          }
                          void mutateCurrentKey({
                            key: keyDetail.key,
                            action: 'json_set',
                            jsonPath: jsonPathInput.trim() || '$',
                            value: editStringVal,
                          });
                        }}
                      >
                        <Save size={13} aria-hidden="true" />保存 JSON (JSON.SET)
                      </button>
                      <button
                        type="button"
                        className="db-tb-btn is-danger"
                        disabled={readOnly || mutating}
                        onClick={() => void mutateCurrentKey({
                          key: keyDetail.key,
                          action: 'json_del',
                          jsonPath: jsonPathInput.trim() || '$',
                        })}
                      >
                        <Trash2 size={13} aria-hidden="true" />删除路径 (JSON.DEL)
                      </button>
                    </div>
                    <textarea
                      rows={10}
                      className="db-cell-textarea"
                      aria-label="RedisJSON 内容"
                      value={editStringVal}
                      readOnly={readOnly}
                      onChange={(e) => setEditStringVal(e.currentTarget.value)}
                    />
                  </div>
                )}

                {activeDetailView === 'bitmap' && (
                  <div className="db-redis-body-stack" aria-label="Redis Bitmap 编辑器">
                    <div className="db-toolbar-group">
                      <Badge tone="info">置位数量 (BITCOUNT): {keyDetail.bitCount ?? 0}</Badge>
                      <Badge tone="neutral">位总长度: {keyDetail.bitLength ?? 0} bits</Badge>
                      {keyDetail.memoryBytes !== undefined && <span className="db-muted-chip">内存: {bytesLabel(keyDetail.memoryBytes)}</span>}
                    </div>
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const parsedOffset = Number(bitOffsetInput);
                          if (!Number.isFinite(parsedOffset) || parsedOffset < 0) {
                            setError('位偏移量（bitOffset）须为大于等于 0 的整数。');
                            return;
                          }
                          void mutateCurrentKey({
                            key: keyDetail.key,
                            action: 'bit_set',
                            bitOffset: Math.floor(parsedOffset),
                            bitValue: bitValueInput === '1' ? 1 : 0,
                          });
                        }}
                      >
                        <input
                          aria-label="Bitmap 位偏移量"
                          type="number"
                          min={0}
                          placeholder="偏移量 Offset (≥0)"
                          value={bitOffsetInput}
                          onChange={(e) => setBitOffsetInput(e.currentTarget.value)}
                          required
                        />
                        <select
                          aria-label="Bitmap 位值"
                          value={bitValueInput}
                          onChange={(e) => setBitValueInput(e.currentTarget.value as '0' | '1')}
                        >
                          <option value="1">置为 1</option>
                          <option value="0">置为 0</option>
                        </select>
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>设置位 (SETBIT)</button>
                      </form>
                    )}
                    <div className="db-redis-bit-samples" aria-label="已置位偏移列表">
                      <strong>采样置位偏移 ({(keyDetail.bitSamples ?? []).length})</strong>
                      {(keyDetail.bitSamples ?? []).length === 0 ? (
                        <p className="db-muted-pad">暂无已置位采样偏移。</p>
                      ) : (
                        <table className="db-mini-table">
                          <thead><tr><th>位偏移 (Offset)</th><th>位值 (Bit)</th>{!readOnly && <th>快捷切换</th>}</tr></thead>
                          <tbody>
                            {(keyDetail.bitSamples ?? []).map((sample) => (
                              <tr key={sample.offset}>
                                <td><code>{sample.offset}</code></td>
                                <td><Badge tone={sample.bit === 1 ? 'good' : 'neutral'}>{sample.bit}</Badge></td>
                                {!readOnly && (
                                  <td>
                                    <button
                                      type="button"
                                      className="db-tb-btn"
                                      disabled={mutating}
                                      onClick={() => void mutateCurrentKey({
                                        key: keyDetail.key,
                                        action: 'bit_set',
                                        bitOffset: sample.offset,
                                        bitValue: sample.bit === 1 ? 0 : 1,
                                      })}
                                    >
                                      翻转为 {sample.bit === 1 ? 0 : 1}
                                    </button>
                                  </td>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                    </div>
                  </div>
                )}

                {activeDetailView === 'hll' && (
                  <div className="db-redis-body-stack" aria-label="Redis HyperLogLog 编辑器">
                    <div className="db-redis-hll-card">
                      <span>去重基数估算 (PFCOUNT)</span>
                      <strong>{(keyDetail.hllCount ?? 0).toLocaleString('zh-CN')}</strong>
                      <small>HyperLogLog 为概率基数统计结构，标准误差约 0.81%。</small>
                    </div>
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const members = hllMembersInput.split(/[,，\r\n]+/).map((s) => s.trim()).filter(Boolean);
                          if (members.length === 0) {
                            setError('请输入至少一个要加入 HyperLogLog 的元素。');
                            return;
                          }
                          void mutateCurrentKey({
                            key: keyDetail.key,
                            action: 'hll_add',
                            members,
                          }).then(() => setHllMembersInput(''));
                        }}
                      >
                        <input
                          aria-label="HyperLogLog 新增元素"
                          placeholder="输入元素（逗号分隔），如 uv:1001, uv:1002"
                          value={hllMembersInput}
                          onChange={(e) => setHllMembersInput(e.currentTarget.value)}
                          required
                        />
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>PFADD 添加元素</button>
                      </form>
                    )}
                  </div>
                )}

                {activeDetailView === 'geo' && (
                  <div className="db-redis-body-stack" aria-label="Redis Geo 编辑器">
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          const lon = Number(geoLonInput);
                          const lat = Number(geoLatInput);
                          if (!geoMemberInput.trim()) {
                            setError('请输入地理位置成员名称。');
                            return;
                          }
                          if (!Number.isFinite(lon) || lon < -180 || lon > 180 || !Number.isFinite(lat) || lat < -90 || lat > 90) {
                            setError('请输入有效的经度 (-180..180) 与纬度 (-90..90)。');
                            return;
                          }
                          void mutateCurrentKey({
                            key: keyDetail.key,
                            action: 'geo_add',
                            value: geoMemberInput.trim(),
                            longitude: lon,
                            latitude: lat,
                          }).then(() => setGeoMemberInput(''));
                        }}
                      >
                        <input aria-label="Geo 成员名" placeholder="成员名（如 Beijing）" value={geoMemberInput} onChange={(e) => setGeoMemberInput(e.currentTarget.value)} required />
                        <input aria-label="Geo 经度" type="number" step="any" min={-180} max={180} placeholder="经度 Longitude" value={geoLonInput} onChange={(e) => setGeoLonInput(e.currentTarget.value)} required />
                        <input aria-label="Geo 纬度" type="number" step="any" min={-90} max={90} placeholder="纬度 Latitude" value={geoLatInput} onChange={(e) => setGeoLatInput(e.currentTarget.value)} required />
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>
                          <MapPin size={13} aria-hidden="true" />GEOADD 添加点
                        </button>
                      </form>
                    )}
                    <table className="db-mini-table db-redis-geo-table">
                      <thead><tr><th>成员名</th><th>经度 (Lon)</th><th>纬度 (Lat)</th><th>Geohash</th>{!readOnly && <th>操作</th>}</tr></thead>
                      <tbody>
                        {(keyDetail.geoMembers ?? []).length === 0 ? (
                          <tr><td colSpan={readOnly ? 4 : 5} className="db-muted-pad">暂无地理空间坐标成员。</td></tr>
                        ) : (
                          (keyDetail.geoMembers ?? []).map((item) => (
                            <tr key={item.member}>
                              <td><strong>{item.member}</strong></td>
                              <td><code>{item.longitude}</code></td>
                              <td><code>{item.latitude}</code></td>
                              <td><code>{item.geohash || '—'}</code></td>
                              {!readOnly && (
                                <td>
                                  <button
                                    type="button"
                                    className="db-tb-btn is-danger"
                                    disabled={mutating}
                                    onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'geo_rem', value: item.member })}
                                  >
                                    删除
                                  </button>
                                </td>
                              )}
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                )}

                {keyDetail.type === 'hash' && (
                  <div className="db-redis-body-stack">
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!addFieldKey.trim()) return;
                          void mutateCurrentKey({ key: keyDetail.key, action: 'hash_set', field: addFieldKey.trim(), value: addFieldVal }).then(() => {
                            setAddFieldKey('');
                            setAddFieldVal('');
                          });
                        }}
                      >
                        <input placeholder="Field 字段" value={addFieldKey} onChange={(e) => setAddFieldKey(e.currentTarget.value)} required />
                        <input placeholder="Value 值" value={addFieldVal} onChange={(e) => setAddFieldVal(e.currentTarget.value)} />
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>添加/更新 Field</button>
                      </form>
                    )}
                    <table className="db-mini-table">
                      <thead><tr><th>Field</th><th>Value</th>{!readOnly && <th>操作</th>}</tr></thead>
                      <tbody>
                        {(keyDetail.hashEntries ?? []).map((entry) => (
                          <tr key={entry.field}>
                            <td><code>{entry.field}</code></td>
                            <td>{entry.value}</td>
                            {!readOnly && (
                              <td>
                                <button type="button" className="db-tb-btn is-danger" onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'hash_del', field: entry.field })}>删除</button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {keyDetail.type === 'list' && (
                  <div className="db-redis-body-stack">
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void mutateCurrentKey({ key: keyDetail.key, action: 'list_push', value: addFieldVal, direction: listDirection }).then(() => setAddFieldVal(''));
                        }}
                      >
                        <select value={listDirection} onChange={(e) => setListDirection(e.currentTarget.value as 'left' | 'right')}>
                          <option value="right">尾部推入 (RPUSH)</option>
                          <option value="left">头部推入 (LPUSH)</option>
                        </select>
                        <input placeholder="元素值" value={addFieldVal} onChange={(e) => setAddFieldVal(e.currentTarget.value)} required />
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>添加元素</button>
                      </form>
                    )}
                    <table className="db-mini-table">
                      <thead><tr><th>#</th><th>元素</th>{!readOnly && <th>操作</th>}</tr></thead>
                      <tbody>
                        {(keyDetail.listItems ?? []).map((item, idx) => (
                          <tr key={`${idx}-${item}`}>
                            <td>{idx}</td>
                            <td>{item}</td>
                            {!readOnly && (
                              <td>
                                <button type="button" className="db-tb-btn is-danger" onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'list_rem', value: item })}>移除</button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {keyDetail.type === 'set' && (
                  <div className="db-redis-body-stack">
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!addFieldVal.trim()) return;
                          void mutateCurrentKey({ key: keyDetail.key, action: 'set_add', value: addFieldVal }).then(() => setAddFieldVal(''));
                        }}
                      >
                        <input placeholder="新成员值" value={addFieldVal} onChange={(e) => setAddFieldVal(e.currentTarget.value)} required />
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>添加成员</button>
                      </form>
                    )}
                    <table className="db-mini-table">
                      <thead><tr><th>Member</th>{!readOnly && <th>操作</th>}</tr></thead>
                      <tbody>
                        {(keyDetail.setMembers ?? []).map((member) => (
                          <tr key={member}>
                            <td>{member}</td>
                            {!readOnly && (
                              <td>
                                <button type="button" className="db-tb-btn is-danger" onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'set_rem', value: member })}>移除</button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {activeDetailView === 'zset' && (
                  <div className="db-redis-body-stack">
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (!addFieldVal.trim()) return;
                          void mutateCurrentKey({ key: keyDetail.key, action: 'zset_add', value: addFieldVal, score: Number(addScore) || 0 }).then(() => setAddFieldVal(''));
                        }}
                      >
                        <input placeholder="成员 Member" value={addFieldVal} onChange={(e) => setAddFieldVal(e.currentTarget.value)} required />
                        <input type="number" step="any" placeholder="分数 Score" value={addScore} onChange={(e) => setAddScore(e.currentTarget.value)} />
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>添加/更新</button>
                      </form>
                    )}
                    <table className="db-mini-table">
                      <thead><tr><th>Score</th><th>Member</th>{!readOnly && <th>操作</th>}</tr></thead>
                      <tbody>
                        {(keyDetail.zsetMembers ?? []).map((entry) => (
                          <tr key={entry.member}>
                            <td><code>{entry.score}</code></td>
                            <td>{entry.member}</td>
                            {!readOnly && (
                              <td>
                                <button type="button" className="db-tb-btn is-danger" onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'zset_rem', value: entry.member })}>移除</button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {keyDetail.type === 'stream' && (
                  <div className="db-redis-body-stack">
                    {!readOnly && (
                      <form
                        className="db-redis-add-row"
                        onSubmit={(e) => {
                          e.preventDefault();
                          void mutateCurrentKey({
                            key: keyDetail.key,
                            action: 'stream_add',
                            fields: { [addFieldKey.trim() || 'message']: addFieldVal },
                          }).then(() => { setAddFieldKey(''); setAddFieldVal(''); });
                        }}
                      >
                        <input placeholder="字段名 (如 message)" value={addFieldKey} onChange={(e) => setAddFieldKey(e.currentTarget.value)} />
                        <input placeholder="字段值" value={addFieldVal} onChange={(e) => setAddFieldVal(e.currentTarget.value)} required />
                        <button type="submit" className="db-tb-btn is-primary" disabled={mutating}>XADD 写入</button>
                      </form>
                    )}
                    <table className="db-mini-table">
                      <thead><tr><th>Stream ID</th><th>Fields</th>{!readOnly && <th>操作</th>}</tr></thead>
                      <tbody>
                        {(keyDetail.streamEntries ?? []).map((entry) => (
                          <tr key={entry.id}>
                            <td><code>{entry.id}</code></td>
                            <td><code>{JSON.stringify(entry.fields)}</code></td>
                            {!readOnly && (
                              <td>
                                <button type="button" className="db-tb-btn is-danger" onClick={() => void mutateCurrentKey({ key: keyDetail.key, action: 'stream_del', streamId: entry.id })}>删除</button>
                              </td>
                            )}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}

      {subMode === 'cli' && (
        <div className="db-redis-cli">
          <div className="db-redis-cli-output" aria-label="Redis CLI 输出">
            {cliHistory.length === 0 ? (
              <p className="db-muted-pad">输入 Redis 命令执行（如 <code>PING</code>、<code>GET key</code>）；<code>FLUSHALL</code> / <code>FLUSHDB</code> 将触发安全二次确认。</p>
            ) : (
              cliHistory.map((item) => (
                <div key={item.id} className="db-cli-block">
                  <div className="db-cli-cmd"><code>db{db}&gt; {item.command}</code><small>{item.elapsedMs} ms</small></div>
                  <pre className={item.ok ? '' : 'is-error'}>{item.reply}</pre>
                </div>
              ))
            )}
          </div>
          <form
            className="db-redis-cli-input"
            onSubmit={(e) => {
              e.preventDefault();
              void runCliCommand(cliInput);
            }}
          >
            <code>db{db}&gt;</code>
            <input
              aria-label="Redis CLI 命令输入"
              placeholder="输入命令并回车，如 GET session:1 或 FLUSHDB"
              value={cliInput}
              disabled={cliBusy}
              onChange={(e) => setCliInput(e.currentTarget.value)}
            />
            <button type="submit" className="db-tb-btn is-primary" disabled={cliBusy || !cliInput.trim()}>
              {cliBusy ? <Spinner /> : <Play size={13} aria-hidden="true" />}执行
            </button>
          </form>
        </div>
      )}

      {subMode === 'pubsub' && (
        <div className="db-redis-pubsub" aria-label="Redis Pub/Sub 实时面板">
          <div className="db-pubsub-top">
            <form className="db-redis-add-row" onSubmit={(e) => void handlePubSubSubscribe(e)}>
              <input
                aria-label="订阅频道列表"
                placeholder="频道（逗号分隔），如 notifications, alerts"
                value={subChannelsInput}
                disabled={pubsubBusy}
                onChange={(e) => setSubChannelsInput(e.currentTarget.value)}
              />
              <input
                aria-label="订阅通配模式列表"
                placeholder="模式 PSUBSCRIBE（可选），如 order:*"
                value={subPatternsInput}
                disabled={pubsubBusy}
                onChange={(e) => setSubPatternsInput(e.currentTarget.value)}
              />
              <button type="submit" className="db-tb-btn is-primary" disabled={pubsubBusy}>
                {pubsubBusy ? <Spinner /> : <Radio size={13} aria-hidden="true" />}开始订阅
              </button>
              {subscriptions.length > 0 && (
                <button type="button" className="db-tb-btn is-danger" disabled={pubsubBusy} onClick={() => void handlePubSubUnsubscribe()}>
                  取消全部订阅
                </button>
              )}
            </form>

            {subscriptions.length > 0 && (
              <div className="db-pubsub-chips">
                {subscriptions.map((sub) => (
                  <span key={sub.subscriptionId} className="db-pubsub-chip">
                    <Badge tone="good">订阅中</Badge>
                    <code>{[...sub.channels, ...sub.patterns.map((p) => `P:${p}`)].join(', ')}</code>
                    <button
                      type="button"
                      className="db-icon-btn"
                      aria-label={`取消订阅 ${sub.subscriptionId}`}
                      onClick={() => void handlePubSubUnsubscribe(sub.subscriptionId)}
                    >
                      <X size={11} aria-hidden="true" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            <div className="db-res-grid-bar">
              <div className="db-toolbar-group">
                <span>实时消息 ({visiblePubSubMessages.length}/{pubsubMessages.length}，上限 {MAX_PUBSUB_MESSAGES})</span>
                <input
                  aria-label="筛选 Pub/Sub 消息"
                  className="db-designer-name-input"
                  placeholder="过滤频道或内容…"
                  value={pubsubFilter}
                  onChange={(e) => setPubsubFilter(e.currentTarget.value)}
                />
              </div>
              <div className="db-toolbar-group">
                <button
                  type="button"
                  className={`db-tb-btn${pubsubPaused ? ' is-active' : ''}`}
                  onClick={() => setPubsubPaused((v) => !v)}
                >
                  {pubsubPaused ? <Play size={12} aria-hidden="true" /> : <Pause size={12} aria-hidden="true" />}
                  {pubsubPaused ? '恢复接收' : '暂停接收'}
                </button>
                <button type="button" className="db-tb-btn" onClick={() => setPubsubMessages([])}>
                  清空消息
                </button>
              </div>
            </div>
          </div>

          <div className="db-pubsub-stream" aria-label="Pub/Sub 实时消息流">
            {visiblePubSubMessages.length === 0 ? (
              <p className="db-muted-pad">
                {subscriptions.length === 0
                  ? '输入频道或通配模式后点击「开始订阅」，实时消息将在此流式展示。'
                  : pubsubPaused
                    ? '已暂停接收新消息，点击「恢复接收」继续监听。'
                    : '监听中，等待订阅频道的新消息…'}
              </p>
            ) : (
              <ul className="db-msg-list">
                {visiblePubSubMessages.map((msg) => (
                  <li key={msg.id}>
                    <time>{timeLabel(msg.receivedAt)}</time>
                    <strong>[{msg.channel}{msg.pattern ? ` ← ${msg.pattern}` : ''}]</strong>
                    <span>{msg.payload}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <form className="db-redis-cli-input" onSubmit={(e) => void handlePubSubPublish(e)}>
            <input
              aria-label="发布目标频道"
              className="db-pubsub-channel-input"
              placeholder="目标频道"
              value={pubChannel}
              disabled={readOnly || pubsubBusy}
              onChange={(e) => setPubChannel(e.currentTarget.value)}
              required
            />
            <input
              aria-label="发布消息内容"
              placeholder="输入要 PUBLISH 的消息载荷…"
              value={pubPayload}
              disabled={readOnly || pubsubBusy}
              onChange={(e) => setPubPayload(e.currentTarget.value)}
            />
            <button type="submit" className="db-tb-btn is-primary" disabled={readOnly || pubsubBusy || !pubChannel.trim()}>
              <Send size={13} aria-hidden="true" />发布消息
            </button>
          </form>
        </div>
      )}

      {subMode === 'memory' && (
        <div className="db-redis-info" aria-label="Redis 内存分析面板">
          <section className="db-qb-section">
            <header className="db-qb-section-head">
              <strong><BarChart3 size={13} aria-hidden="true" /> 内存占用扫描与大 Key 分析 (DB {db})</strong>
            </header>
            <form className="db-redis-add-row" onSubmit={(e) => void handleMemoryAnalyze(e)}>
              <input
                aria-label="内存分析 Key 模式"
                placeholder="通配符模式，如 * 或 session:*"
                value={memPattern}
                disabled={memBusy}
                onChange={(e) => setMemPattern(e.currentTarget.value)}
              />
              <input
                aria-label="最大扫描键数"
                type="number"
                min={1}
                max={5000}
                placeholder="最大扫描数 (1-5000)"
                value={memMaxKeys}
                disabled={memBusy}
                onChange={(e) => setMemMaxKeys(e.currentTarget.value)}
              />
              <input
                aria-label="大 Key 展示数量"
                type="number"
                min={1}
                max={200}
                placeholder="Top-N (1-200)"
                value={memTopN}
                disabled={memBusy}
                onChange={(e) => setMemTopN(e.currentTarget.value)}
              />
              <button type="submit" className="db-tb-btn is-primary" disabled={memBusy}>
                {memBusy ? <Spinner /> : <Search size={13} aria-hidden="true" />}开始内存分析
              </button>
            </form>
          </section>

          {memResult ? (
            <>
              <section className="db-qb-section" aria-label="内存分析概览">
                <header className="db-qb-section-head">
                  <strong>分析概览（耗时 {memResult.elapsedMs} ms）</strong>
                  <div className="db-toolbar-group">
                    <Badge tone="info">总内存：{bytesLabel(memResult.totalBytes)}</Badge>
                    <Badge tone="neutral">扫描键数：{memResult.scannedKeys}</Badge>
                  </div>
                </header>

                {Object.keys(memResult.byType).length > 0 && (
                  <div className="db-redis-memory-breakdown">
                    <div className="db-redis-memory-bar" role="img" aria-label="按类型内存占比条">
                      {Object.entries(memResult.byType).map(([typeName, stat]) => {
                        const pct = memResult.totalBytes > 0 ? Math.max(2, (stat.bytes / memResult.totalBytes) * 100) : 0;
                        return (
                          <span
                            key={typeName}
                            className="db-redis-memory-bar-seg"
                            style={{ width: `${pct}%`, backgroundColor: MEMORY_TYPE_COLORS[typeName] || '#64748b' }}
                            title={`${typeName}: ${bytesLabel(stat.bytes)} (${stat.count} keys)`}
                          />
                        );
                      })}
                    </div>
                    <div className="db-redis-memory-legend">
                      {Object.entries(memResult.byType).map(([typeName, stat]) => {
                        const pct = memResult.totalBytes > 0 ? ((stat.bytes / memResult.totalBytes) * 100).toFixed(1) : '0.0';
                        return (
                          <span key={typeName} className="db-redis-memory-legend-item">
                            <span
                              className="db-redis-memory-dot"
                              style={{ backgroundColor: MEMORY_TYPE_COLORS[typeName] || '#64748b' }}
                              aria-hidden="true"
                            />
                            <strong>{typeName}</strong>
                            <span>{stat.count} 键 · {bytesLabel(stat.bytes)} ({pct}%)</span>
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}
              </section>

              <section className="db-qb-section" aria-label="按前缀分组统计">
                <header className="db-qb-section-head">
                  <strong>按前缀分组占用 ({memResult.byPrefix.length})</strong>
                </header>
                {memResult.byPrefix.length === 0 ? (
                  <p className="db-muted-pad">无前缀统计数据。</p>
                ) : (
                  <table className="db-mini-table">
                    <thead><tr><th>前缀 (Prefix)</th><th>键数量</th><th>内存占用</th><th>占比</th></tr></thead>
                    <tbody>
                      {memResult.byPrefix.map((row) => {
                        const pct = memResult.totalBytes > 0 ? (row.totalBytes / memResult.totalBytes) * 100 : 0;
                        return (
                          <tr key={row.prefix}>
                            <td><code>{row.prefix}</code></td>
                            <td>{row.keyCount}</td>
                            <td>{bytesLabel(row.totalBytes)}</td>
                            <td>
                              <div className="db-redis-prefix-ratio">
                                <div className="db-redis-memory-bar is-compact">
                                  <span className="db-redis-memory-bar-seg" style={{ width: `${Math.min(100, pct)}%` }} />
                                </div>
                                <small>{pct.toFixed(1)}%</small>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </section>

              <section className="db-qb-section" aria-label="大 Key Top-N 列表">
                <header className="db-qb-section-head">
                  <strong>大 Key Top-{memResult.topKeys.length}（点击可直达查看）</strong>
                </header>
                {memResult.topKeys.length === 0 ? (
                  <p className="db-muted-pad">未发现大 Key。</p>
                ) : (
                  <table className="db-mini-table">
                    <thead><tr><th>#</th><th>Key 名称</th><th>类型</th><th>内存占用</th><th>TTL</th><th>操作</th></tr></thead>
                    <tbody>
                      {memResult.topKeys.map((item, idx) => (
                        <tr key={item.key}>
                          <td>{idx + 1}</td>
                          <td>
                            <button
                              type="button"
                              className="db-inline-link"
                              onClick={() => handleJumpToKeyFromMemory(item.key)}
                            >
                              <code>{item.key}</code>
                            </button>
                          </td>
                          <td><span className={`db-redis-type type-${item.type}`}>{item.type}</span></td>
                          <td><strong>{bytesLabel(item.memoryBytes ?? 0)}</strong></td>
                          <td>{item.ttlSeconds < 0 ? '永久' : `${item.ttlSeconds}s`}</td>
                          <td>
                            <button
                              type="button"
                              className="db-tb-btn"
                              onClick={() => handleJumpToKeyFromMemory(item.key)}
                            >
                              查看 Key
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
              </section>
            </>
          ) : (
            <EmptyState icon={<BarChart3 size={20} />} title="尚未执行内存分析">
              设置匹配模式与扫描上限后点击「开始内存分析」，可查看按类型占比、前缀分布与大 Key Top-N。
            </EmptyState>
          )}
        </div>
      )}

      {subMode === 'sync' && (
        <div className="db-redis-info" aria-label="Redis 跨实例 Key 对比与同步">
          <section className="db-qb-section">
            <header className="db-qb-section-head">
              <strong><ArrowRightLeft size={13} aria-hidden="true" /> 源与目标 Redis 实例配置</strong>
              <span className="db-muted-chip">源：{connection.name} · DB {db}</span>
            </header>
            <div className="rd-fields">
              <label>
                目标 Redis 连接
                <select
                  aria-label="目标 Redis 连接"
                  value={syncTargetConnId}
                  onChange={(e) => {
                    const nextId = e.currentTarget.value;
                    setSyncTargetConnId(nextId);
                    const target = redisConnections.find((c) => c.id === nextId);
                    if (target?.options?.redis?.db !== undefined) {
                      setSyncTargetDb(target.options.redis.db);
                    }
                  }}
                >
                  {redisConnections.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}{c.readOnly ? ' (只读)' : ''}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                目标 DB 编号
                <select
                  aria-label="目标 Redis DB"
                  value={syncTargetDb}
                  onChange={(e) => setSyncTargetDb(Number(e.currentTarget.value))}
                >
                  {Array.from({ length: 16 }, (_, idx) => (
                    <option key={idx} value={idx}>DB {idx}</option>
                  ))}
                </select>
              </label>
              <label>
                匹配模式 (Pattern)
                <input
                  aria-label="同步匹配模式"
                  value={syncPattern}
                  placeholder="*"
                  onChange={(e) => setSyncPattern(e.currentTarget.value)}
                />
              </label>
              <label>
                最大扫描键数 (1–5000)
                <input
                  aria-label="同步最大扫描键数"
                  type="number"
                  min={1}
                  max={5000}
                  value={syncMaxKeys}
                  onChange={(e) => setSyncMaxKeys(e.currentTarget.value)}
                />
              </label>
            </div>
            <div className="db-toolbar-group">
              <button
                type="button"
                className="db-tb-btn is-primary"
                disabled={syncBusy || !syncTargetConnId}
                onClick={() => void handleKeySyncDiff()}
              >
                {syncBusy ? <Spinner /> : <Search size={13} aria-hidden="true" />}对比 Key 差异
              </button>
              {syncTargetReadOnly && <Badge tone="warn">目标连接处于只读模式</Badge>}
            </div>
          </section>

          {syncDiffResult && (
            <section className="db-qb-section" aria-label="跨实例 Key 差异列表">
              <header className="db-qb-section-head">
                <strong>差异比对结果（{syncDiffResult.elapsedMs} ms）</strong>
                <div className="db-toolbar-group">
                  <Badge tone="good">仅源库 {syncDiffResult.stats.onlySource}</Badge>
                  <Badge tone="info">仅目标库 {syncDiffResult.stats.onlyTarget}</Badge>
                  <Badge tone="warn">存在差异 {syncDiffResult.stats.different}</Badge>
                  <Badge tone="neutral">一致 {syncDiffResult.stats.same}</Badge>
                </div>
              </header>

              <div className="db-res-grid-bar">
                <div className="db-toolbar-group" role="group" aria-label="按同步状态筛选">
                  {([
                    ['all', `全部 (${syncDiffResult.items.length})`],
                    ['only_source', `仅源库 (${syncDiffResult.stats.onlySource})`],
                    ['only_target', `仅目标库 (${syncDiffResult.stats.onlyTarget})`],
                    ['different', `存在差异 (${syncDiffResult.stats.different})`],
                    ['same', `一致 (${syncDiffResult.stats.same})`],
                  ] as const).map(([statusKey, label]) => (
                    <button
                      key={statusKey}
                      type="button"
                      className={`db-tb-btn${syncStatusFilter === statusKey ? ' is-active' : ''}`}
                      onClick={() => setSyncStatusFilter(statusKey)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <div className="db-toolbar-group">
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={syncableKeys.length === 0}
                    onClick={() => setSyncSelectedKeys(new Set(syncableKeys))}
                  >
                    全选可同步 Key ({syncableKeys.length})
                  </button>
                  <button
                    type="button"
                    className="db-tb-btn"
                    disabled={syncSelectedKeys.size === 0}
                    onClick={() => setSyncSelectedKeys(new Set())}
                  >
                    清空选择
                  </button>
                </div>
              </div>

              {visibleSyncItems.length === 0 ? (
                <p className="db-muted-pad">当前筛选条件下无 Key 记录。</p>
              ) : (
                <table className="db-mini-table">
                  <thead>
                    <tr>
                      <th>选择</th>
                      <th>Key 名称</th>
                      <th>状态</th>
                      <th>源类型 / TTL</th>
                      <th>目标类型 / TTL</th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleSyncItems.map((item) => {
                      const canSelect = item.status !== 'only_target';
                      const checked = syncSelectedKeys.has(item.key);
                      const meta = SYNC_STATUS_META[item.status];
                      return (
                        <tr key={item.key}>
                          <td>
                            <input
                              type="checkbox"
                              aria-label={`选择同步键 ${item.key}`}
                              disabled={!canSelect}
                              checked={checked}
                              onChange={() => {
                                setSyncSelectedKeys((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(item.key)) next.delete(item.key);
                                  else next.add(item.key);
                                  return next;
                                });
                              }}
                            />
                          </td>
                          <td><code>{item.key}</code></td>
                          <td><Badge tone={meta.tone}>{meta.label}</Badge></td>
                          <td>
                            {item.sourceType ? `${item.sourceType} · ${item.sourceTtl !== undefined && item.sourceTtl >= 0 ? `${item.sourceTtl}s` : '永久'}` : '—'}
                          </td>
                          <td>
                            {item.targetType ? `${item.targetType} · ${item.targetTtl !== undefined && item.targetTtl >= 0 ? `${item.targetTtl}s` : '永久'}` : '—'}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}

              <div className="db-res-grid-bar">
                <div className="db-toolbar-group">
                  <label className="rd-check">
                    <input type="checkbox" checked={syncPreserveTtl} onChange={(e) => setSyncPreserveTtl(e.currentTarget.checked)} />
                    保留原 TTL (preserveTtl)
                  </label>
                  <label className="rd-check">
                    <input type="checkbox" checked={syncReplaceExisting} onChange={(e) => setSyncReplaceExisting(e.currentTarget.checked)} />
                    覆盖目标已有同名 Key (replaceExisting)
                  </label>
                </div>
                <div className="db-toolbar-group">
                  <button
                    type="button"
                    className={`db-tb-btn ${syncReplaceExisting ? 'is-danger' : 'is-primary'}`}
                    disabled={syncBusy || syncTargetReadOnly || syncSelectedKeys.size === 0}
                    onClick={() => void handleKeySyncTransfer(false)}
                  >
                    {syncBusy ? <Spinner /> : <ArrowRightLeft size={13} aria-hidden="true" />}同步所选 Key ({syncSelectedKeys.size})
                  </button>
                  {syncTransferResult && (
                    <span className="db-muted-chip">
                      上次同步：传输 {syncTransferResult.transferred ?? 0}，跳过 {syncTransferResult.skipped ?? 0}
                    </span>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      )}

      {subMode === 'info' && (
        <div className="db-redis-info">
          <section className="db-qb-section" aria-label="Redis 持久化与 RESP 快照">
            <header className="db-qb-section-head">
              <strong><Archive size={13} aria-hidden="true" /> 持久化与 RESP 快照 (DB {db})</strong>
              {snapResult && (
                <span className="db-muted-chip">
                  上次操作：{snapResult.action} · {snapResult.summary}（{snapResult.elapsedMs} ms）
                </span>
              )}
            </header>
            <div className="db-toolbar-group">
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || snapBusy}
                onClick={() => void handleSnapshotAction('bgsave')}
              >
                {snapBusy ? <Spinner /> : <Save size={13} aria-hidden="true" />}触发 BGSAVE
              </button>
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || snapBusy}
                onClick={() => void handleSnapshotAction('bgrewriteaof')}
              >
                <RefreshCw size={13} aria-hidden="true" />触发 BGREWRITEAOF
              </button>
              <span className="db-tb-sep" />
              <input
                aria-label="RESP 导出匹配模式"
                className="db-designer-name-input"
                placeholder="导出模式，如 *"
                value={snapPattern}
                disabled={snapBusy}
                onChange={(e) => setSnapPattern(e.currentTarget.value)}
              />
              <button
                type="button"
                className="db-tb-btn is-primary"
                disabled={snapBusy}
                onClick={() => void handleSnapshotAction('export_resp')}
              >
                <Download size={13} aria-hidden="true" />导出 RESP 快照
              </button>
              <button
                type="button"
                className="db-tb-btn"
                disabled={readOnly || snapBusy}
                onClick={() => {
                  setRespImportConfirm(false);
                  setRespImportOpen(true);
                }}
              >
                <RotateCcw size={13} aria-hidden="true" />导入 RESP 快照
              </button>
            </div>
          </section>

          {infoSections.length === 0 ? (
            <p className="db-muted-pad">暂无 Redis INFO 指标。</p>
          ) : (
            infoSections.map((section) => (
              <section key={section.name} className="db-info-section">
                <h4>{section.name}</h4>
                <dl className="db-info-grid">
                  {Object.entries(section.entries).map(([k, v]) => (
                    <div key={k}><dt>{k}</dt><dd><code>{v}</code></dd></div>
                  ))}
                </dl>
              </section>
            ))
          )}
        </div>
      )}

      {newKeyOpen && (
        <Modal title={`在 DB ${db} 新增 Redis Key`} onDismiss={() => setNewKeyOpen(false)} busy={mutating}>
          <div className="rd-dialog-body">
            <form id="db-redis-new-key-form" className="rd-form" onSubmit={(e) => void handleCreateNewKey(e)}>
              <div className="rd-fields">
                <label>
                  Key 名称
                  <input data-focus-initial required value={newKeyName} placeholder="如 app:config:theme" onChange={(e) => setNewKeyName(e.currentTarget.value)} />
                </label>
                <label>
                  数据类型
                  <select aria-label="新增 Key 数据类型" value={newKeyType} onChange={(e) => setNewKeyType(e.currentTarget.value as NewRedisKeyType)}>
                    <option value="string">String</option>
                    <option value="hash">Hash</option>
                    <option value="list">List</option>
                    <option value="set">Set</option>
                    <option value="zset">ZSet</option>
                    <option value="stream">Stream</option>
                    <option value="bitmap">Bitmap</option>
                    <option value="hll">HyperLogLog</option>
                    <option value="geo">Geo</option>
                    <option value="json">RedisJSON</option>
                  </select>
                </label>
              </div>
              {(newKeyType === 'hash' || newKeyType === 'stream') && (
                <label>
                  初始 Field 名称
                  <input value={newKeyField} placeholder="field1" onChange={(e) => setNewKeyField(e.currentTarget.value)} />
                </label>
              )}
              {newKeyType === 'zset' && (
                <label>
                  初始 Score
                  <input type="number" step="any" value={newKeyScore} onChange={(e) => setNewKeyScore(e.currentTarget.value)} />
                </label>
              )}
              {newKeyType === 'bitmap' && (
                <div className="rd-fields">
                  <label>
                    位偏移量 (bitOffset)
                    <input aria-label="新增 Bitmap 偏移量" type="number" min={0} value={newKeyBitOffset} onChange={(e) => setNewKeyBitOffset(e.currentTarget.value)} />
                  </label>
                  <label>
                    位值 (bitValue)
                    <select aria-label="新增 Bitmap 位值" value={newKeyBitValue} onChange={(e) => setNewKeyBitValue(e.currentTarget.value as '0' | '1')}>
                      <option value="1">1</option>
                      <option value="0">0</option>
                    </select>
                  </label>
                </div>
              )}
              {newKeyType === 'geo' && (
                <div className="rd-fields">
                  <label>
                    经度 (Longitude)
                    <input aria-label="新增 Geo 经度" type="number" step="any" min={-180} max={180} value={newKeyLon} onChange={(e) => setNewKeyLon(e.currentTarget.value)} />
                  </label>
                  <label>
                    纬度 (Latitude)
                    <input aria-label="新增 Geo 纬度" type="number" step="any" min={-90} max={90} value={newKeyLat} onChange={(e) => setNewKeyLat(e.currentTarget.value)} />
                  </label>
                </div>
              )}
              {newKeyType === 'json' && (
                <label>
                  JSONPath 路径
                  <input aria-label="新增 RedisJSON 路径" value={newKeyJsonPath} placeholder="$" onChange={(e) => setNewKeyJsonPath(e.currentTarget.value)} />
                </label>
              )}
              {newKeyType !== 'bitmap' && (
                <label>
                  {newKeyType === 'hll' ? '初始元素列表（逗号或换行分隔）' : newKeyType === 'geo' ? '成员名称' : newKeyType === 'json' ? '初始 JSON 内容' : '初始值'}
                  <textarea
                    rows={4}
                    placeholder={newKeyType === 'json' ? '{"enabled": true}' : newKeyType === 'hll' ? 'u1, u2, u3' : newKeyType === 'geo' ? 'Shanghai' : ''}
                    value={newKeyValue}
                    onChange={(e) => setNewKeyValue(e.currentTarget.value)}
                  />
                </label>
              )}
              <label>
                过期时间 TTL（秒，留空为永久）
                <input type="number" min={1} value={newKeyTtl} onChange={(e) => setNewKeyTtl(e.currentTarget.value)} />
              </label>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={mutating} onClick={() => setNewKeyOpen(false)}>取消</button>
            <button type="submit" form="db-redis-new-key-form" className="rd-button primary" disabled={mutating || !newKeyName.trim()}>创建 Key</button>
          </footer>
        </Modal>
      )}

      {respImportOpen && (
        <Modal
          title={`导入 RESP 快照到 DB ${db}`}
          description="流式解析本地 RESP 协议快照文件并回放到当前 Redis 数据库（自动拦截 FLUSHALL/CONFIG/SHUTDOWN 等危险命令）。"
          onDismiss={() => setRespImportOpen(false)}
          busy={snapBusy}
        >
          <div className="rd-dialog-body">
            <form id="db-redis-resp-import-form" className="rd-form" onSubmit={(e) => void handleImportResp(e)}>
              <div className="key-picker">
                <button type="button" className="rd-button" disabled={snapBusy} onClick={() => void handlePickRespImportFile()}>
                  <Upload size={14} aria-hidden="true" />选择 RESP 快照文件
                </button>
                <span>{respImportFileName || '尚未选择文件'}</span>
              </div>
              <label className="rd-check">
                <input type="checkbox" checked={respImportReplace} onChange={(e) => setRespImportReplace(e.currentTarget.checked)} />
                覆盖目标库中已存在的同名 Key (replaceExisting)
              </label>
              <Notice tone="warn">
                <AlertTriangle size={14} aria-hidden="true" />
                即将向 <code>{connection.name} (DB {db})</code> 写入快照数据{respImportReplace ? '，同名已有键将被覆盖' : ''}。
              </Notice>
              <label className="rd-check">
                <input
                  type="checkbox"
                  aria-label="确认导入 RESP 快照"
                  checked={respImportConfirm}
                  onChange={(e) => setRespImportConfirm(e.currentTarget.checked)}
                />
                我已核对目标实例与 DB 编号，确认执行 RESP 导入
              </label>
            </form>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={snapBusy} onClick={() => setRespImportOpen(false)}>取消</button>
            <button
              type="submit"
              form="db-redis-resp-import-form"
              className={`rd-button ${respImportReplace ? 'danger' : 'primary'}`}
              disabled={snapBusy || !respImportToken || !respImportConfirm}
            >
              {snapBusy ? <Spinner /> : <RotateCcw size={14} aria-hidden="true" />}确认导入 RESP
            </button>
          </footer>
        </Modal>
      )}

      {snapConfirmAction && (
        <Modal
          title={snapConfirmAction === 'bgsave' ? '确认触发 Redis BGSAVE' : '确认触发 Redis BGREWRITEAOF'}
          description="该命令将触发服务端后台磁盘持久化操作，高负载实例上可能产生短暂 CPU、内存与磁盘 I/O 抖动。"
          onDismiss={() => setSnapConfirmAction(undefined)}
          busy={snapBusy}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">
              <AlertTriangle size={15} aria-hidden="true" />
              即将向 Redis 实例 <code>{connection.name} (DB {db})</code> 发送 <code>{snapConfirmAction.toUpperCase()}</code> 持久化命令，请确认后继续。
            </Notice>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={snapBusy} onClick={() => setSnapConfirmAction(undefined)}>取消</button>
            <button type="button" className="rd-button primary" disabled={snapBusy} onClick={() => void handleSnapshotAction(snapConfirmAction, true)}>
              {snapBusy ? <Spinner /> : <Save size={14} aria-hidden="true" />}
              {snapConfirmAction === 'bgsave' ? '确认触发 BGSAVE' : '确认触发 BGREWRITEAOF'}
            </button>
          </footer>
        </Modal>
      )}

      {syncConfirmOpen && (
        <Modal
          title={syncReplaceExisting ? '高危跨实例覆盖同步确认' : '跨实例同步二次确认'}
          description={
            syncReplaceExisting
              ? '当前已勾选「覆盖目标已有同名 Key」，将使用源实例键值替换目标实例上的冲突键。'
              : '仅迁移目标实例中缺失的 Key，不会覆盖目标实例中已存在的同名 Key，请确认后继续执行。'
          }
          onDismiss={() => setSyncConfirmOpen(false)}
          busy={syncBusy}
        >
          <div className="rd-dialog-body">
            <Notice tone={syncReplaceExisting ? 'warn' : 'info'}>
              <AlertTriangle size={15} aria-hidden="true" />
              即将把 <code>{syncSelectedKeys.size}</code> 个 Key 从 <code>{connection.name} (DB {db})</code> 同步至 <code>{syncTargetConn?.name || syncTargetConnId} (DB {syncTargetDb})</code>，
              {syncReplaceExisting ? '并覆盖目标实例上的同名已有键。' : '仅迁移目标缺失键，不覆盖已有同名键。'}
            </Notice>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial disabled={syncBusy} onClick={() => setSyncConfirmOpen(false)}>取消</button>
            <button
              type="button"
              className={`rd-button ${syncReplaceExisting ? 'danger' : 'primary'}`}
              disabled={syncBusy}
              onClick={() => void handleKeySyncTransfer(true)}
            >
              {syncBusy ? <Spinner /> : <AlertTriangle size={14} aria-hidden="true" />}
              {syncReplaceExisting ? '确认覆盖同步' : '确认同步'}
            </button>
          </footer>
        </Modal>
      )}

      {cliDangerCmd && (
        <Modal
          title="拦截高危 Redis 命令"
          description="请确认是否向目标 Redis 实例执行该破坏性命令。"
          onDismiss={() => setCliDangerCmd(undefined)}
        >
          <div className="rd-dialog-body">
            <Notice tone="warn">{cliDangerCmd.reason}</Notice>
            <pre className="db-ddl-pre">{cliDangerCmd.command}</pre>
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" data-focus-initial onClick={() => setCliDangerCmd(undefined)}>取消</button>
            <button
              type="button"
              className="rd-button danger"
              onClick={() => {
                const pendingCmd = cliDangerCmd.command;
                setCliDangerCmd(undefined);
                void runCliCommand(pendingCmd, true);
              }}
            >
              <AlertTriangle size={14} aria-hidden="true" />确认执行高危命令
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}
