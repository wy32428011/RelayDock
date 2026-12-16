import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import {
  Activity, AlertTriangle, ChevronDown, ChevronRight, Clock, Folder, Key, List, Lock,
  Pause, Play, Plus, Radio, RefreshCw, Save, Search, Send, TerminalSquare, Trash2, TreePine, X,
} from 'lucide-react';
import type {
  Bridge,
  DbConnection,
  DbRedisInfoSection,
  DbRedisKeySummary,
  DbRedisKeyType,
  DbRedisKeyValue,
  DbRedisMutateParams,
  DbRedisPubSubMessageEventData,
  DbRedisPubSubSubscribeResult,
  DbSessionSummary,
} from '@relaydock/protocol';
import { extractFaultCode, faultText, timeLabel } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import { buildRedisKeyTree, isRedisDangerousCommand, type RedisTreeNode } from './utils';

const MAX_PUBSUB_MESSAGES = 300;

export interface DbRedisPaneProps {
  api: Bridge;
  connection: DbConnection;
  session?: DbSessionSummary;
  initialDb?: number;
  initialKey?: string;
  keyNonce?: number;
  initialSubMode?: 'browse' | 'cli' | 'info' | 'pubsub';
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
];

export function DbRedisPane({
  api,
  connection,
  session,
  initialDb = 0,
  initialKey,
  keyNonce,
  initialSubMode = 'browse',
  onEnsureSession,
  onLog,
}: DbRedisPaneProps) {
  const [subMode, setSubMode] = useState<'browse' | 'cli' | 'info' | 'pubsub'>(initialSubMode);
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

  // New Key Modal
  const [newKeyOpen, setNewKeyOpen] = useState(false);
  const [newKeyName, setNewKeyName] = useState('');
  const [newKeyType, setNewKeyType] = useState<'string' | 'hash' | 'list' | 'set' | 'zset' | 'stream'>('string');
  const [newKeyValue, setNewKeyValue] = useState('');
  const [newKeyField, setNewKeyField] = useState('');
  const [newKeyScore, setNewKeyScore] = useState('1');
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

  const [mutating, setMutating] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const readOnly = Boolean(connection.readOnly || session?.readOnly);
  const keySeparator = connection.options?.redis?.keySeparator || ':';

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

  const loadKeyDetail = useCallback(async (keyName: string, targetDb = db) => {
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
      }
      if (ttl !== undefined && ttl > 0 && newKeyType !== 'string') {
        await api.call('db.redis.mutateKey', { sessionId: activeSession.sessionId, db, key, action: 'expire', ttlSeconds: ttl });
      }
      setNewKeyOpen(false);
      setNewKeyName('');
      setNewKeyValue('');
      setNewKeyField('');
      await scanKeys({ reset: true });
      await loadKeyDetail(key);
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
          <button type="button" className={`db-tb-btn${subMode === 'info' ? ' is-active' : ''}`} onClick={() => { setSubMode('info'); void loadInfo(); }}>
            <Activity size={14} aria-hidden="true" /><span>INFO 信息</span>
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

                {(keyDetail.type === 'string' || keyDetail.type === 'json') && (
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

                {keyDetail.type === 'zset' && (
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

      {subMode === 'info' && (
        <div className="db-redis-info">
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
                  <select value={newKeyType} onChange={(e) => setNewKeyType(e.currentTarget.value as typeof newKeyType)}>
                    <option value="string">String</option>
                    <option value="hash">Hash</option>
                    <option value="list">List</option>
                    <option value="set">Set</option>
                    <option value="zset">ZSet</option>
                    <option value="stream">Stream</option>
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
              <label>
                初始值
                <textarea rows={4} value={newKeyValue} onChange={(e) => setNewKeyValue(e.currentTarget.value)} />
              </label>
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
