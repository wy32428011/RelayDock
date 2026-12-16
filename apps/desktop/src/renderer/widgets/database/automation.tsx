import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowDown, ArrowUp, Bell, CheckCircle2, Clock3, FileCode2,
  ListChecks, Play, Plus, RefreshCw, Save, Server, Shield, Trash2, UploadCloud,
} from 'lucide-react';
import type {
  Bridge,
  DbAutomationBatch,
  DbAutomationBatchDraft,
  DbAutomationNotifyConfig,
  DbAutomationOnError,
  DbAutomationRemoteDeployApplyResult,
  DbAutomationRemoteDeployPreviewResult,
  DbAutomationRemoteMethod,
  DbAutomationRun,
  DbAutomationRunEventData,
  DbAutomationSchedule,
  DbAutomationStep,
  DbAutomationStepKind,
  DbAutomationWebhookType,
  DbConnection,
  DbProfile,
  DbSavedQuery,
  Host,
} from '@relaydock/protocol';
import {
  dbAutomationRemoteMethods,
  dbAutomationWebhookTypes,
} from '@relaydock/protocol';
import { endpoint, faultText, timeLabel } from '../../core';
import { Badge, EmptyState, Modal, Notice, Spinner } from '../../ui';
import { claimAutomationDesktopNotify } from './store';
import {
  DB_AUTOMATION_RUN_STATE_LABELS,
  DB_AUTOMATION_STEP_STATE_LABELS,
  DB_AUTOMATION_WEBHOOK_LABELS,
  DB_PROFILE_KIND_LABELS,
  describeCronExpr,
  sanitizeDefaultFileName,
  validateCronExpr5,
} from './utils';

type CronPresetKind = 'hourly' | 'daily' | 'weekly' | 'monthly' | 'custom';

const REMOTE_SCRIPT_BASE_MAX_LEN = 64;

export function sanitizeRemoteScriptBaseName(raw: string | undefined, fallback = 'db-batch'): string {
  const safeFallback = fallback.replace(/[^A-Za-z0-9._-]/g, '').replace(/^[^A-Za-z0-9]+/, '').slice(0, REMOTE_SCRIPT_BASE_MAX_LEN) || 'db-batch';
  let preTrimmed = (raw ?? '').trim();
  while (preTrimmed.toLowerCase().endsWith('.sh')) {
    preTrimmed = preTrimmed.slice(0, -3).trim();
  }
  const withExt = sanitizeDefaultFileName(preTrimmed, '.sh', safeFallback);
  let base = withExt;
  while (base.length > 3 && base.toLowerCase().endsWith('.sh')) {
    base = base.slice(0, -3).replace(/[._-]+$/, '');
  }
  base = base.slice(0, REMOTE_SCRIPT_BASE_MAX_LEN).replace(/[._-]+$/, '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(base) || base.includes('..')) {
    return safeFallback;
  }
  return base;
}

function makeAutoId(prefix: string): string {
  const rand = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID().slice(0, 8)
    : Math.random().toString(36).slice(2, 10);
  return `${prefix}-${rand}`;
}

function buildCronFromPreset(
  preset: CronPresetKind,
  minute: number,
  hour: number,
  dow: number,
  dom: number,
  custom: string,
): string {
  const m = Math.max(0, Math.min(59, Math.floor(minute)));
  const h = Math.max(0, Math.min(23, Math.floor(hour)));
  const d = Math.max(1, Math.min(31, Math.floor(dom)));
  const w = Math.max(0, Math.min(6, Math.floor(dow)));
  switch (preset) {
    case 'hourly': return `${m} * * * *`;
    case 'daily': return `${m} ${h} * * *`;
    case 'weekly': return `${m} ${h} * * ${w}`;
    case 'monthly': return `${m} ${h} ${d} * *`;
    default: return custom.trim();
  }
}

export interface DbAutomationPaneProps {
  api: Bridge;
  connections: DbConnection[];
  hosts: Host[];
  initialBatchId?: string;
  onBatchesChanged?: (batches: DbAutomationBatch[]) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'success', source: string, text: string) => void;
}

export function DbAutomationPane({
  api,
  connections,
  hosts,
  initialBatchId,
  onBatchesChanged,
  onLog,
}: DbAutomationPaneProps) {
  const [batches, setBatches] = useState<DbAutomationBatch[]>([]);
  const [schedules, setSchedules] = useState<DbAutomationSchedule[]>([]);
  const [runs, setRuns] = useState<DbAutomationRun[]>([]);
  const [profiles, setProfiles] = useState<DbProfile[]>([]);
  const [savedQueries, setSavedQueries] = useState<DbSavedQuery[]>([]);
  const [loading, setLoading] = useState(true);

  const [activeSubTab, setActiveSubTab] = useState<'batch' | 'schedule' | 'runs'>('batch');
  const [selectedBatchId, setSelectedBatchId] = useState<string>(initialBatchId ?? '');
  const [expandedRunId, setExpandedRunId] = useState<string>();

  // Batch draft form state (secret strictly kept separate from notify config!)
  const [batchId, setBatchId] = useState<string | undefined>();
  const [batchName, setBatchName] = useState('');
  const [batchDesc, setBatchDesc] = useState('');
  const [batchOnError, setBatchOnError] = useState<DbAutomationOnError>('stop');
  const [steps, setSteps] = useState<DbAutomationStep[]>([]);
  const [notifyDesktop, setNotifyDesktop] = useState(true);
  const [notifyOnSuccess, setNotifyOnSuccess] = useState(false);
  const [notifyOnFailure, setNotifyOnFailure] = useState(true);
  const [smtpHost, setSmtpHost] = useState('');
  const [smtpPort, setSmtpPort] = useState('');
  const [smtpUser, setSmtpUser] = useState('');
  const [smtpToText, setSmtpToText] = useState('');
  const [smtpTls, setSmtpTls] = useState(true);
  const [webhookType, setWebhookType] = useState<DbAutomationWebhookType>('generic');
  const [webhookUrl, setWebhookUrl] = useState('');
  const [hasStoredSecret, setHasStoredSecret] = useState(false);
  // Transient secret: NEVER written to batch.notify or localStorage!
  const [notifySecret, setNotifySecret] = useState('');
  const [clearNotifySecret, setClearNotifySecret] = useState(false);

  // Schedule editor form state
  const [schedId, setSchedId] = useState<string | undefined>();
  const [schedName, setSchedName] = useState('');
  const [schedBatchId, setSchedBatchId] = useState('');
  const [cronPreset, setCronPreset] = useState<CronPresetKind>('daily');
  const [cronMinute, setCronMinute] = useState(0);
  const [cronHour, setCronHour] = useState(2);
  const [cronDow, setCronDow] = useState(1);
  const [cronDom, setCronDom] = useState(1);
  const [cronCustom, setCronCustom] = useState('0 2 * * *');
  const [schedTimezone, setSchedTimezone] = useState(() => {
    try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai'; } catch { return 'Asia/Shanghai'; }
  });
  const [schedEnabled, setSchedEnabled] = useState(true);

  // Remote Linux managed deploy modal state
  const [remoteModalOpen, setRemoteModalOpen] = useState(false);
  const [remoteBatchId, setRemoteBatchId] = useState('');
  const [remoteScheduleId, setRemoteScheduleId] = useState<string | undefined>();
  const [remoteHostId, setRemoteHostId] = useState('');
  const [remoteMethod, setRemoteMethod] = useState<DbAutomationRemoteMethod>('systemd_timer');
  const [remoteCron, setRemoteCron] = useState('0 2 * * *');
  const [remoteDir, setRemoteDir] = useState('/opt/relaydock-automation');
  const [remoteScriptName, setRemoteScriptName] = useState('db-batch');
  const [remotePreview, setRemotePreview] = useState<DbAutomationRemoteDeployPreviewResult>();
  const [remoteConfirmed, setRemoteConfirmed] = useState(false);
  const [remoteBusy, setRemoteBusy] = useState(false);
  const [remoteApplyResult, setRemoteApplyResult] = useState<DbAutomationRemoteDeployApplyResult>();

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const linuxHosts = useMemo(
    () => hosts.filter((h) => !h.os.toLowerCase().includes('win')),
    [hosts],
  );

  const loadBatchIntoForm = useCallback((b: DbAutomationBatch) => {
    setSelectedBatchId(b.id);
    setBatchId(b.id);
    setBatchName(b.name);
    setBatchDesc(b.description ?? '');
    setBatchOnError(b.onError || 'stop');
    setSteps((b.steps ?? []).map((s) => ({ ...s })));
    const n = b.notify ?? {};
    setNotifyDesktop(Boolean(n.desktop));
    setNotifyOnSuccess(Boolean(n.onSuccess));
    setNotifyOnFailure(n.onFailure !== false);
    setSmtpHost(n.smtpHost ?? '');
    setSmtpPort(n.smtpPort ? String(n.smtpPort) : '');
    setSmtpUser(n.smtpUser ?? '');
    setSmtpToText((n.smtpTo ?? []).join(', '));
    setSmtpTls(n.smtpTls !== false);
    setWebhookType(n.webhookType ?? 'generic');
    setWebhookUrl(n.webhookUrl ?? '');
    setHasStoredSecret(Boolean(b.hasNotifySecret || n.hasNotifySecret));
    setNotifySecret('');
    setClearNotifySecret(false);
  }, []);

  const startNewBatchForm = useCallback((profs: DbProfile[] = profiles, queries: DbSavedQuery[] = savedQueries) => {
    setSelectedBatchId('');
    setBatchId(undefined);
    setBatchName('');
    setBatchDesc('');
    setBatchOnError('stop');
    const defaultStep: DbAutomationStep | undefined = profs[0]
      ? { id: makeAutoId('step'), name: profs[0].name, kind: 'profile', profileId: profs[0].id, enabled: true }
      : queries[0]
        ? { id: makeAutoId('step'), name: queries[0].title, kind: 'saved_query', savedQueryId: queries[0].id, connectionId: queries[0].connectionId, enabled: true }
        : undefined;
    setSteps(defaultStep ? [defaultStep] : []);
    setNotifyDesktop(true);
    setNotifyOnSuccess(false);
    setNotifyOnFailure(true);
    setSmtpHost('');
    setSmtpPort('');
    setSmtpUser('');
    setSmtpToText('');
    setSmtpTls(true);
    setWebhookType('generic');
    setWebhookUrl('');
    setHasStoredSecret(false);
    setNotifySecret('');
    setClearNotifySecret(false);
  }, [profiles, savedQueries]);

  const onBatchesChangedRef = useRef(onBatchesChanged);
  onBatchesChangedRef.current = onBatchesChanged;

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      const [batchRes, schedRes, runsRes, profRes, savedRes] = await Promise.all([
        api.call('db.automation.batch.list', {}).catch(() => ({ batches: [] as DbAutomationBatch[] })),
        api.call('db.automation.schedule.list', {}).catch(() => ({ schedules: [] as DbAutomationSchedule[] })),
        api.call('db.automation.schedule.runs', { limit: 50 }).catch(() => ({ runs: [] as DbAutomationRun[] })),
        api.call('db.profile.list', {}).catch(() => ({ profiles: [] as DbProfile[] })),
        api.call('db.query.saved.list', {}).catch(() => [] as DbSavedQuery[]),
      ]);
      const nextBatches = batchRes?.batches ?? [];
      const nextSchedules = schedRes?.schedules ?? [];
      const nextRuns = runsRes?.runs ?? [];
      const nextProfs = profRes?.profiles ?? [];
      const nextSaved = savedRes ?? [];
      setBatches(nextBatches);
      setSchedules(nextSchedules);
      setRuns(nextRuns);
      setProfiles(nextProfs);
      setSavedQueries(nextSaved);
      onBatchesChangedRef.current?.(nextBatches);

      if (initialBatchId) {
        const target = nextBatches.find((b) => b.id === initialBatchId);
        if (target) loadBatchIntoForm(target);
      } else if (!batchId && nextBatches.length > 0) {
        loadBatchIntoForm(nextBatches[0]);
      } else if (!batchId && nextBatches.length === 0) {
        startNewBatchForm(nextProfs, nextSaved);
      }

      if (!schedBatchId && nextBatches[0]) {
        setSchedBatchId(nextBatches[0].id);
      }
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setLoading(false);
    }
  }, [api, batchId, initialBatchId, loadBatchIntoForm, schedBatchId, startNewBatchForm]);

  useEffect(() => {
    void loadAll();
  }, [initialBatchId]);

  // Subscribe to realtime db.automation.run events & controlled desktop notifications
  useEffect(() => {
    const off = api.subscribe((event) => {
      if (event.topic !== 'db.automation.run' || !event.data || typeof event.data !== 'object') return;
      const ev = event.data as DbAutomationRunEventData;
      if (!ev.runId) return;

      setRuns((prev) => {
        const batchMatch = batches.find((b) => b.id === ev.batchId);
        const updated: DbAutomationRun = {
          id: ev.runId,
          batchId: ev.batchId,
          batchName: batchMatch?.name,
          ...(ev.scheduleId ? { scheduleId: ev.scheduleId } : {}),
          triggerType: ev.triggerType,
          state: ev.state,
          stepResults: ev.stepResults ?? [],
          startedAt: ev.startedAt,
          ...(ev.endedAt ? { endedAt: ev.endedAt } : {}),
        };
        const exists = prev.some((r) => r.id === ev.runId);
        return exists ? prev.map((r) => (r.id === ev.runId ? { ...r, ...updated, batchName: r.batchName || updated.batchName } : r)) : [updated, ...prev];
      });

      if (ev.desktopNotifyTitle && ev.desktopNotifyTitle.trim().length > 0) {
        const key = `${ev.runId}:${ev.state}:${ev.desktopNotifyTitle}`;
        if (claimAutomationDesktopNotify(key)) {
          void api.call('notify.show', {
            title: ev.desktopNotifyTitle.trim().slice(0, 200),
            body: (ev.desktopNotifyBody || ev.message || `批处理状态：${DB_AUTOMATION_RUN_STATE_LABELS[ev.state]?.label ?? ev.state}`).slice(0, 1000),
          }).catch(() => { /* Desktop notification is best-effort */ });
        }
      }
    });
    return off;
  }, [api, batches]);

  const effectiveCronExpr = useMemo(
    () => buildCronFromPreset(cronPreset, cronMinute, cronHour, cronDow, cronDom, cronCustom),
    [cronCustom, cronDom, cronDow, cronHour, cronMinute, cronPreset],
  );
  const cronValidationError = useMemo(() => validateCronExpr5(effectiveCronExpr), [effectiveCronExpr]);

  function addStep(kind: DbAutomationStepKind) {
    if (kind === 'profile') {
      const p = profiles[0];
      setSteps((prev) => [
        ...prev,
        {
          id: makeAutoId('step'),
          name: p ? p.name : `方案步骤 ${prev.length + 1}`,
          kind: 'profile',
          profileId: p?.id ?? '',
          enabled: true,
        },
      ]);
    } else {
      const sq = savedQueries[0];
      setSteps((prev) => [
        ...prev,
        {
          id: makeAutoId('step'),
          name: sq ? sq.title : `查询步骤 ${prev.length + 1}`,
          kind: 'saved_query',
          savedQueryId: sq?.id ?? '',
          ...(sq?.connectionId ? { connectionId: sq.connectionId } : {}),
          ...(sq?.databaseName ? { databaseName: sq.databaseName } : {}),
          enabled: true,
        },
      ]);
    }
  }

  function moveStep(idx: number, delta: -1 | 1) {
    const nextIdx = idx + delta;
    if (nextIdx < 0 || nextIdx >= steps.length) return;
    setSteps((prev) => {
      const copy = [...prev];
      const [moved] = copy.splice(idx, 1);
      copy.splice(nextIdx, 0, moved);
      return copy;
    });
  }

  async function handleSaveBatch(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!batchName.trim()) {
      setError('请填写批处理名称。');
      return;
    }
    if (steps.length === 0) {
      setError('请至少添加一个批处理步骤（已有方案或已保存 SQL 查询）。');
      return;
    }
    for (const st of steps) {
      if (st.kind === 'profile' && !st.profileId) {
        setError(`步骤「${st.name || st.id}」尚未选择数据库方案。`);
        return;
      }
      if (st.kind === 'saved_query' && !st.savedQueryId) {
        setError(`步骤「${st.name || st.id}」尚未选择已保存查询。`);
        return;
      }
    }

    const parsedPort = smtpPort.trim() ? Number.parseInt(smtpPort.trim(), 10) : undefined;
    if (parsedPort !== undefined && (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535)) {
      setError('SMTP 端口需为 1–65535 之间的整数。');
      return;
    }
    const recipients = smtpToText.split(/[,\n;]+/).map((s) => s.trim()).filter(Boolean);

    // Strictly build DbAutomationNotifyConfig WITHOUT any secret/password field
    const notify: DbAutomationNotifyConfig = {
      desktop: notifyDesktop,
      onSuccess: notifyOnSuccess,
      onFailure: notifyOnFailure,
      ...(smtpHost.trim() ? { smtpHost: smtpHost.trim() } : {}),
      ...(parsedPort !== undefined ? { smtpPort: parsedPort } : {}),
      ...(smtpUser.trim() ? { smtpUser: smtpUser.trim() } : {}),
      ...(recipients.length > 0 ? { smtpTo: recipients } : {}),
      ...(smtpHost.trim() ? { smtpTls } : {}),
      ...(webhookUrl.trim() ? { webhookType, webhookUrl: webhookUrl.trim() } : {}),
    };

    const cleanSteps: DbAutomationStep[] = steps.map((s) => ({
      id: s.id || makeAutoId('step'),
      ...(s.name?.trim() ? { name: s.name.trim() } : {}),
      kind: s.kind,
      ...(s.kind === 'profile' && s.profileId ? { profileId: s.profileId } : {}),
      ...(s.kind === 'saved_query' && s.savedQueryId ? { savedQueryId: s.savedQueryId } : {}),
      ...(s.connectionId ? { connectionId: s.connectionId } : {}),
      ...(s.databaseName?.trim() ? { databaseName: s.databaseName.trim() } : {}),
      enabled: s.enabled !== false,
      ...(s.timeoutSeconds && s.timeoutSeconds > 0 ? { timeoutSeconds: s.timeoutSeconds } : {}),
    }));

    const draft: DbAutomationBatchDraft = {
      ...(batchId ? { id: batchId } : {}),
      name: batchName.trim(),
      ...(batchDesc.trim() ? { description: batchDesc.trim() } : {}),
      steps: cleanSteps,
      onError: batchOnError,
      notify,
    };

    setBusy(true);
    setError('');
    setNotice('');
    try {
      const secretToPass = notifySecret.length > 0 ? notifySecret : undefined;
      const shouldClear = !secretToPass && clearNotifySecret;
      const res = await api.call('db.automation.batch.save', {
        batch: draft,
        ...(secretToPass ? { notifySecret: secretToPass } : {}),
        ...(shouldClear ? { clearNotifySecret: true } : {}),
      });
      // Immediately scrub transient secret from React memory
      setNotifySecret('');
      setClearNotifySecret(false);
      const saved = res.batch;
      const next = [saved, ...batches.filter((b) => b.id !== saved.id)];
      setBatches(next);
      onBatchesChanged?.(next);
      loadBatchIntoForm(saved);
      if (!schedBatchId) setSchedBatchId(saved.id);
      setNotice(`已保存批处理「${saved.name}」${saved.hasNotifySecret ? '（告警密钥已由系统密钥库安全托管）' : ''}。`);
      onLog?.('success', '自动化', `保存批处理「${saved.name}」`);
    } catch (cause) {
      setError(faultText(cause, [notifySecret]));
    } finally {
      setBusy(false);
    }
  }

  async function handleDeleteBatch(id: string) {
    setError('');
    try {
      await api.call('db.automation.batch.delete', { id });
      const next = batches.filter((b) => b.id !== id);
      setBatches(next);
      onBatchesChanged?.(next);
      if (batchId === id) {
        if (next[0]) loadBatchIntoForm(next[0]);
        else startNewBatchForm();
      }
      setNotice('已删除批处理定义。');
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleRunBatchNow(targetBatchId: string) {
    if (!targetBatchId || busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await api.call('db.automation.batch.runNow', { batchId: targetBatchId, confirmed: true });
      setNotice(`已启动批处理试跑（运行 ID：${res.runId}），正在实时追踪单步执行状态。`);
      setActiveSubTab('runs');
      setExpandedRunId(res.runId);
      onLog?.('info', '自动化', `触发批处理试跑 ${res.runId}`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveSchedule(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (!schedBatchId) {
      setError('请先选择要调度的批处理。');
      return;
    }
    if (!schedName.trim()) {
      setError('请填写定时计划名称。');
      return;
    }
    if (cronValidationError) {
      setError(cronValidationError);
      return;
    }
    setBusy(true);
    setError('');
    try {
      const res = await api.call('db.automation.schedule.save', {
        schedule: {
          ...(schedId ? { id: schedId } : {}),
          batchId: schedBatchId,
          name: schedName.trim(),
          cronExpr: effectiveCronExpr,
          ...(schedTimezone.trim() ? { timezone: schedTimezone.trim() } : {}),
          enabled: schedEnabled,
        },
      });
      const saved = res.schedule;
      setSchedules((prev) => [saved, ...prev.filter((s) => s.id !== saved.id)]);
      setSchedId(saved.id);
      setNotice(`已保存定时计划「${saved.name}」（下次触发：${saved.nextRunAt ? timeLabel(saved.nextRunAt, 'date') : '已暂停'}）。`);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function handleToggleSchedule(sched: DbAutomationSchedule) {
    setError('');
    try {
      const res = await api.call('db.automation.schedule.toggle', { id: sched.id, enabled: !sched.enabled });
      setSchedules((prev) => prev.map((s) => (s.id === sched.id ? res.schedule : s)));
      setNotice(`已${res.schedule.enabled ? '启用' : '暂停'}定时计划「${res.schedule.name}」。`);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  async function handleDeleteSchedule(id: string) {
    setError('');
    try {
      await api.call('db.automation.schedule.delete', { id });
      setSchedules((prev) => prev.filter((s) => s.id !== id));
      if (schedId === id) setSchedId(undefined);
    } catch (cause) {
      setError(faultText(cause));
    }
  }

  function openRemoteDeployModal(targetBatchId: string, schedule?: DbAutomationSchedule) {
    const batch = batches.find((b) => b.id === targetBatchId);
    setRemoteBatchId(targetBatchId);
    setRemoteScheduleId(schedule?.id);
    setRemoteHostId(linuxHosts[0]?.id ?? hosts[0]?.id ?? '');
    setRemoteMethod('systemd_timer');
    setRemoteCron(schedule?.cronExpr || effectiveCronExpr || '0 2 * * *');
    setRemoteDir('/opt/relaydock-automation');
    setRemoteScriptName(sanitizeRemoteScriptBaseName(batch?.name || 'db-batch', 'db-batch'));
    setRemotePreview(undefined);
    setRemoteConfirmed(false);
    setRemoteApplyResult(undefined);
    setRemoteModalOpen(true);
  }

  async function handleRemoteDeployPreview() {
    if (!remoteBatchId || !remoteHostId || remoteBusy) return;
    const cronErr = validateCronExpr5(remoteCron);
    if (cronErr) {
      setError(cronErr);
      return;
    }
    setRemoteBusy(true);
    setError('');
    setRemotePreview(undefined);
    setRemoteConfirmed(false);
    setRemoteApplyResult(undefined);
    try {
      const res = await api.call('db.automation.remoteDeployPreview', {
        batchId: remoteBatchId,
        ...(remoteScheduleId ? { scheduleId: remoteScheduleId } : {}),
        hostId: remoteHostId,
        method: remoteMethod,
        cronExpr: remoteCron.trim(),
        ...(remoteDir.trim() ? { remoteDir: remoteDir.trim() } : {}),
        ...(remoteScriptName.trim() ? { scriptName: sanitizeRemoteScriptBaseName(remoteScriptName, 'db-batch') } : {}),
      });
      setRemotePreview(res);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setRemoteBusy(false);
    }
  }

  async function handleRemoteDeployApply() {
    if (!remotePreview || !remoteConfirmed || remoteBusy) return;
    setRemoteBusy(true);
    setError('');
    try {
      const res = await api.call('db.automation.remoteDeployApply', {
        batchId: remoteBatchId,
        ...(remoteScheduleId ? { scheduleId: remoteScheduleId } : {}),
        hostId: remoteHostId,
        method: remoteMethod,
        cronExpr: remoteCron.trim(),
        ...(remoteDir.trim() ? { remoteDir: remoteDir.trim() } : {}),
        ...(remoteScriptName.trim() ? { scriptName: sanitizeRemoteScriptBaseName(remoteScriptName, 'db-batch') } : {}),
        confirmed: true,
      });
      setRemoteApplyResult(res);
      setNotice(`远端托管定时下发完成：${res.summary}`);
      onLog?.('success', '远端托管定时', res.summary);
    } catch (cause) {
      setError(faultText(cause));
    } finally {
      setRemoteBusy(false);
    }
  }

  return (
    <div className="db-p4-pane db-auto-pane" aria-label="自动化批处理与定时调度工作台">
      {/* Toolbar */}
      <div className="db-pane-toolbar">
        <div className="db-toolbar-group" role="tablist" aria-label="自动化功能视图">
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'batch'}
            className={`db-tb-btn${activeSubTab === 'batch' ? ' is-active' : ''}`}
            onClick={() => setActiveSubTab('batch')}
          >
            <ListChecks size={14} aria-hidden="true" /><span>批处理作业 ({batches.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'schedule'}
            className={`db-tb-btn${activeSubTab === 'schedule' ? ' is-active' : ''}`}
            onClick={() => setActiveSubTab('schedule')}
          >
            <Clock3 size={14} aria-hidden="true" /><span>定时计划 ({schedules.length})</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeSubTab === 'runs'}
            className={`db-tb-btn${activeSubTab === 'runs' ? ' is-active' : ''}`}
            onClick={() => setActiveSubTab('runs')}
          >
            <CheckCircle2 size={14} aria-hidden="true" /><span>运行记录 ({runs.length})</span>
          </button>
        </div>

        <div className="db-toolbar-group">
          <button type="button" className="db-tb-btn" onClick={() => void loadAll()}>
            <RefreshCw size={13} aria-hidden="true" /><span>刷新</span>
          </button>
          {batchId && (
            <>
              <button type="button" className="db-tb-btn is-primary" disabled={busy} onClick={() => void handleRunBatchNow(batchId)}>
                <Play size={13} aria-hidden="true" /><span>立即试跑</span>
              </button>
              <button type="button" className="db-tb-btn" disabled={hosts.length === 0} onClick={() => openRemoteDeployModal(batchId)}>
                <UploadCloud size={13} aria-hidden="true" /><span>远端 Linux 托管定时…</span>
              </button>
            </>
          )}
        </div>
      </div>

      {error && <div className="db-p4-banner"><Notice tone="error">{error}</Notice></div>}
      {notice && <div className="db-p4-banner"><Notice tone="good">{notice}</Notice></div>}

      {loading ? (
        <p className="rd-loading db-pad"><Spinner /> 正在加载批处理与定时计划…</p>
      ) : activeSubTab === 'batch' ? (
        <div className="db-admin-body">
          {/* Left Batch List */}
          <aside className="db-admin-sidebar" aria-label="已保存批处理列表">
            <div className="db-er-section-head db-pad">
              <strong>批处理列表</strong>
              <button type="button" className="db-tb-btn" onClick={() => startNewBatchForm()}>
                <Plus size={12} aria-hidden="true" />新建
              </button>
            </div>
            <div className="db-admin-list-scroll">
              {batches.length === 0 ? (
                <p className="db-muted-pad">暂无批处理作业，请在右侧编排步骤后保存。</p>
              ) : (
                <ul className="db-simple-list">
                  {batches.map((b) => (
                    <li key={b.id} className="db-simple-row">
                      <button
                        type="button"
                        className={`db-simple-main${selectedBatchId === b.id ? ' is-selected' : ''}`}
                        onClick={() => loadBatchIntoForm(b)}
                      >
                        <ListChecks size={13} aria-hidden="true" />
                        <div>
                          <strong>{b.name}</strong>
                          <small>{(b.steps ?? []).length} 步骤 · {b.onError === 'continue' ? '遇错继续' : '遇错中止'}</small>
                        </div>
                      </button>
                      <button type="button" className="db-icon-btn" aria-label={`立即试跑 ${b.name}`} onClick={() => void handleRunBatchNow(b.id)}>
                        <Play size={12} aria-hidden="true" />
                      </button>
                      <button type="button" className="db-icon-btn" aria-label={`删除批处理 ${b.name}`} onClick={() => void handleDeleteBatch(b.id)}>
                        <Trash2 size={12} aria-hidden="true" />
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </aside>

          {/* Right Batch Editor */}
          <form className="db-admin-main" onSubmit={(e) => void handleSaveBatch(e)}>
            <section className="db-p3-card">
              <div className="db-p3-card-head">
                <strong>{batchId ? `编辑批处理 · ${batchName}` : '新建自动化批处理'}</strong>
                <div className="db-toolbar-group">
                  <button type="submit" className="db-tb-btn is-primary" disabled={busy}>
                    {busy ? <Spinner /> : <Save size={13} aria-hidden="true" />}保存批处理
                  </button>
                </div>
              </div>
              <div className="db-p3-form-grid">
                <label className="db-field">
                  <span>批处理名称</span>
                  <input aria-label="批处理名称" required value={batchName} placeholder="如：每日凌晨全库备份与校验" onChange={(e) => setBatchName(e.currentTarget.value)} />
                </label>
                <label className="db-field">
                  <span>错误处理策略 (onError)</span>
                  <select aria-label="错误处理策略" value={batchOnError} onChange={(e) => setBatchOnError(e.currentTarget.value as DbAutomationOnError)}>
                    <option value="stop">遇错中止后续步骤 (stop)</option>
                    <option value="continue">遇错继续执行后续步骤 (continue)</option>
                  </select>
                </label>
                <label className="db-field">
                  <span>说明（可选）</span>
                  <input aria-label="批处理说明" value={batchDesc} onChange={(e) => setBatchDesc(e.currentTarget.value)} />
                </label>
              </div>
            </section>

            {/* Visual Steps Editor */}
            <section className="db-p3-card">
              <div className="db-p3-card-head">
                <strong>执行步骤队列（按顺序串行执行，共 {steps.length} 步）</strong>
                <div className="db-toolbar-group">
                  <button type="button" className="db-tb-btn" onClick={() => addStep('profile')}>
                    <Plus size={12} aria-hidden="true" />添加方案步骤
                  </button>
                  <button type="button" className="db-tb-btn" onClick={() => addStep('saved_query')}>
                    <FileCode2 size={12} aria-hidden="true" />添加查询步骤
                  </button>
                </div>
              </div>
              {steps.length === 0 ? (
                <p className="db-muted-pad">请点击上方按钮从已保存的数据库方案（备份/同步/导入导出/数据生成）或已保存 SQL 查询中添加步骤。</p>
              ) : (
                <ol className="db-auto-step-list">
                  {steps.map((step, idx) => (
                    <li key={step.id} className={`db-auto-step-row${step.enabled === false ? ' is-disabled' : ''}`}>
                      <span className="db-p3-topo-idx">#{idx + 1}</span>
                      <input
                        type="checkbox"
                        aria-label={`启用步骤 ${idx + 1}`}
                        checked={step.enabled !== false}
                        onChange={(e) => {
                          const enabled = e.currentTarget.checked;
                          setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, enabled } : s)));
                        }}
                      />
                      <Badge tone={step.kind === 'profile' ? 'info' : 'good'}>
                        {step.kind === 'profile' ? '数据库方案' : '已保存查询'}
                      </Badge>
                      <input
                        aria-label={`步骤名称 ${idx + 1}`}
                        className="db-mini-input"
                        value={step.name ?? ''}
                        placeholder="步骤名称"
                        onChange={(e) => {
                          const name = e.currentTarget.value;
                          setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, name } : s)));
                        }}
                      />
                      {step.kind === 'profile' ? (
                        <select
                          aria-label={`步骤 ${idx + 1} 选择方案`}
                          className="db-tb-select"
                          value={step.profileId ?? ''}
                          onChange={(e) => {
                            const profileId = e.currentTarget.value;
                            const found = profiles.find((p) => p.id === profileId);
                            setSteps((prev) => prev.map((s, i) => (
                              i === idx ? { ...s, profileId, name: s.name || found?.name || '' } : s
                            )));
                          }}
                        >
                          <option value="">-- 选择已保存方案 --</option>
                          {profiles.map((p) => (
                            <option key={p.id} value={p.id}>[{DB_PROFILE_KIND_LABELS[p.kind]}] {p.name}</option>
                          ))}
                        </select>
                      ) : (
                        <>
                          <select
                            aria-label={`步骤 ${idx + 1} 选择已保存查询`}
                            className="db-tb-select"
                            value={step.savedQueryId ?? ''}
                            onChange={(e) => {
                              const savedQueryId = e.currentTarget.value;
                              const found = savedQueries.find((q) => q.id === savedQueryId);
                              setSteps((prev) => prev.map((s, i) => (
                                i === idx ? { ...s, savedQueryId, connectionId: found?.connectionId ?? s.connectionId, name: s.name || found?.title || '' } : s
                              )));
                            }}
                          >
                            <option value="">-- 选择已保存查询 --</option>
                            {savedQueries.map((q) => (
                              <option key={q.id} value={q.id}>[{q.folder}] {q.title}</option>
                            ))}
                          </select>
                          <select
                            aria-label={`步骤 ${idx + 1} 执行连接`}
                            className="db-tb-select"
                            value={step.connectionId ?? ''}
                            onChange={(e) => {
                              const connectionId = e.currentTarget.value || undefined;
                              setSteps((prev) => prev.map((s, i) => (i === idx ? { ...s, connectionId } : s)));
                            }}
                          >
                            <option value="">沿用查询默认连接</option>
                            {connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                          </select>
                        </>
                      )}
                      <div className="db-toolbar-group">
                        <button type="button" className="db-icon-btn" disabled={idx === 0} aria-label={`上移步骤 ${idx + 1}`} onClick={() => moveStep(idx, -1)}>
                          <ArrowUp size={12} aria-hidden="true" />
                        </button>
                        <button type="button" className="db-icon-btn" disabled={idx === steps.length - 1} aria-label={`下移步骤 ${idx + 1}`} onClick={() => moveStep(idx, 1)}>
                          <ArrowDown size={12} aria-hidden="true" />
                        </button>
                        <button type="button" className="db-icon-btn" aria-label={`删除步骤 ${idx + 1}`} onClick={() => setSteps((prev) => prev.filter((_, i) => i !== idx))}>
                          <Trash2 size={12} aria-hidden="true" />
                        </button>
                      </div>
                    </li>
                  ))}
                </ol>
              )}
            </section>

            {/* Notification Config & Strictly Isolated Secret Channel */}
            <section className="db-p3-card">
              <div className="db-p3-card-head">
                <strong><Bell size={14} aria-hidden="true" /> 运行通知与告警密钥（安全隔离通道）</strong>
                {hasStoredSecret && <Badge tone="good"><Shield size={11} aria-hidden="true" />已安全托管密钥</Badge>}
              </div>
              <div className="db-p3-check-grid">
                <label className="db-inline-mini-check">
                  <input type="checkbox" checked={notifyDesktop} onChange={(e) => setNotifyDesktop(e.currentTarget.checked)} />
                  桌面通知
                </label>
                <label className="db-inline-mini-check">
                  <input type="checkbox" checked={notifyOnSuccess} onChange={(e) => setNotifyOnSuccess(e.currentTarget.checked)} />
                  成功时通知
                </label>
                <label className="db-inline-mini-check">
                  <input type="checkbox" checked={notifyOnFailure} onChange={(e) => setNotifyOnFailure(e.currentTarget.checked)} />
                  失败时告警
                </label>
              </div>

              <div className="db-p3-form-grid">
                <label className="db-field">
                  <span>SMTP 服务器主机</span>
                  <input aria-label="SMTP 主机" value={smtpHost} placeholder="如：smtp.example.com" onChange={(e) => setSmtpHost(e.currentTarget.value)} />
                </label>
                <label className="db-field">
                  <span>SMTP 端口</span>
                  <input aria-label="SMTP 端口" type="number" min={1} max={65535} value={smtpPort} placeholder="465 / 587" onChange={(e) => setSmtpPort(e.currentTarget.value)} />
                </label>
                <label className="db-field">
                  <span>SMTP 发件账号</span>
                  <input aria-label="SMTP 发件人" value={smtpUser} placeholder="alerts@example.com" onChange={(e) => setSmtpUser(e.currentTarget.value)} />
                </label>
                <label className="db-field">
                  <span>收件人列表（逗号分隔）</span>
                  <input aria-label="SMTP 收件人" value={smtpToText} placeholder="ops@example.com, dba@example.com" onChange={(e) => setSmtpToText(e.currentTarget.value)} />
                </label>
              </div>
              <label className="db-inline-mini-check">
                <input type="checkbox" checked={smtpTls} onChange={(e) => setSmtpTls(e.currentTarget.checked)} />
                启用 SMTP TLS 加密传输
              </label>

              <div className="db-p3-form-grid">
                <label className="db-field">
                  <span>Webhook 渠道类型</span>
                  <select aria-label="Webhook 类型" value={webhookType} onChange={(e) => setWebhookType(e.currentTarget.value as DbAutomationWebhookType)}>
                    {dbAutomationWebhookTypes.map((wt) => <option key={wt} value={wt}>{DB_AUTOMATION_WEBHOOK_LABELS[wt]}</option>)}
                  </select>
                </label>
                <label className="db-field">
                  <span>Webhook URL（不含密钥参数，key / secret 请填下方「告警密钥」）</span>
                  <input
                    aria-label="Webhook URL"
                    value={webhookUrl}
                    placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send"
                    onChange={(e) => setWebhookUrl(e.currentTarget.value)}
                  />
                </label>
                <label className="db-field">
                  <span>告警密钥（SMTP 密码 / Webhook 签名密钥，独立安全提交）</span>
                  <input
                    aria-label="告警密钥"
                    type="password"
                    autoComplete="new-password"
                    value={notifySecret}
                    placeholder={hasStoredSecret ? '留空保持已存密钥不变，输入则更新' : '仅通过顶层 notifySecret 存入系统密钥库'}
                    onChange={(e) => {
                      setNotifySecret(e.currentTarget.value);
                      if (e.currentTarget.value) setClearNotifySecret(false);
                    }}
                  />
                </label>
              </div>
              {hasStoredSecret && (
                <label className="db-inline-mini-check">
                  <input
                    type="checkbox"
                    checked={clearNotifySecret}
                    disabled={notifySecret.length > 0}
                    onChange={(e) => setClearNotifySecret(e.currentTarget.checked)}
                  />
                  保存时清除系统密钥库中的已存告警密钥
                </label>
              )}
            </section>
          </form>
        </div>
      ) : activeSubTab === 'schedule' ? (
        <div className="db-p3-scroll">
          <Notice tone="info">
            本机定时计划由 RelayDock 客户端在运行期间调度触发（<strong>绝不静默篡改操作系统计划任务</strong>）。如需在客户端关闭后 7×24 持续执行，请点击计划行的「远端托管」按钮显式预览并下发到 Linux 服务器（systemd timer / cron）。
          </Notice>

          {/* Schedule Builder Form */}
          <form className="db-p3-card" onSubmit={(e) => void handleSaveSchedule(e)}>
            <div className="db-p3-card-head">
              <strong>{schedId ? '编辑定时计划' : '新建定时计划'}</strong>
              {schedId && (
                <button type="button" className="db-tb-btn" onClick={() => { setSchedId(undefined); setSchedName(''); }}>
                  切换为新建
                </button>
              )}
            </div>
            <div className="db-p3-form-grid">
              <label className="db-field">
                <span>计划名称</span>
                <input aria-label="定时计划名称" required value={schedName} placeholder="如：每日凌晨 02:00 备份" onChange={(e) => setSchedName(e.currentTarget.value)} />
              </label>
              <label className="db-field">
                <span>关联批处理</span>
                <select aria-label="关联批处理" value={schedBatchId} onChange={(e) => setSchedBatchId(e.currentTarget.value)}>
                  <option value="">-- 选择批处理 --</option>
                  {batches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </label>
              <label className="db-field">
                <span>触发频率模板</span>
                <select aria-label="Cron 频率模板" value={cronPreset} onChange={(e) => setCronPreset(e.currentTarget.value as CronPresetKind)}>
                  <option value="hourly">每小时</option>
                  <option value="daily">每日</option>
                  <option value="weekly">每周</option>
                  <option value="monthly">每月</option>
                  <option value="custom">自定义 5 段 Cron</option>
                </select>
              </label>
              <label className="db-field">
                <span>时区 (IANA)</span>
                <input aria-label="计划时区" value={schedTimezone} onChange={(e) => setSchedTimezone(e.currentTarget.value)} />
              </label>
            </div>

            <div className="db-p3-form-grid">
              {cronPreset !== 'custom' && (
                <label className="db-field">
                  <span>分钟 (0–59)</span>
                  <input aria-label="Cron 分钟" type="number" min={0} max={59} value={cronMinute} onChange={(e) => setCronMinute(Number(e.currentTarget.value))} />
                </label>
              )}
              {(cronPreset === 'daily' || cronPreset === 'weekly' || cronPreset === 'monthly') && (
                <label className="db-field">
                  <span>小时 (0–23)</span>
                  <input aria-label="Cron 小时" type="number" min={0} max={23} value={cronHour} onChange={(e) => setCronHour(Number(e.currentTarget.value))} />
                </label>
              )}
              {cronPreset === 'weekly' && (
                <label className="db-field">
                  <span>星期几</span>
                  <select aria-label="Cron 星期" value={cronDow} onChange={(e) => setCronDow(Number(e.currentTarget.value))}>
                    <option value={1}>周一</option>
                    <option value={2}>周二</option>
                    <option value={3}>周三</option>
                    <option value={4}>周四</option>
                    <option value={5}>周五</option>
                    <option value={6}>周六</option>
                    <option value={0}>周日</option>
                  </select>
                </label>
              )}
              {cronPreset === 'monthly' && (
                <label className="db-field">
                  <span>每月日期 (1–31)</span>
                  <input aria-label="Cron 日期" type="number" min={1} max={31} value={cronDom} onChange={(e) => setCronDom(Number(e.currentTarget.value))} />
                </label>
              )}
              {cronPreset === 'custom' && (
                <label className="db-field">
                  <span>5 段 Cron 表达式（分 时 日 月 周）</span>
                  <input aria-label="自定义 Cron 表达式" value={cronCustom} placeholder="*/30 * * * *" onChange={(e) => setCronCustom(e.currentTarget.value)} />
                </label>
              )}
            </div>

            <div className="db-p3-sql-export-row">
              <div className="db-toolbar-group">
                <code>{effectiveCronExpr}</code>
                <span className="db-muted-chip">{cronValidationError ?? describeCronExpr(effectiveCronExpr)}</span>
                <label className="db-inline-mini-check">
                  <input type="checkbox" checked={schedEnabled} onChange={(e) => setSchedEnabled(e.currentTarget.checked)} />
                  创建后立即启用
                </label>
              </div>
              <button type="submit" className="db-tb-btn is-primary" disabled={busy || Boolean(cronValidationError) || !schedBatchId}>
                <Save size={13} aria-hidden="true" />保存定时计划
              </button>
            </div>
          </form>

          {/* Schedules Table */}
          <section className="db-p3-card">
            <strong>已配置定时计划 ({schedules.length})</strong>
            {schedules.length === 0 ? (
              <p className="db-muted-pad">尚未配置本机定时计划。</p>
            ) : (
              <table className="db-mini-table">
                <thead>
                  <tr>
                    <th>计划名称</th>
                    <th>关联批处理</th>
                    <th>Cron / 时区</th>
                    <th>状态</th>
                    <th>上次运行 / 状态</th>
                    <th>下次触发</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {schedules.map((sched) => {
                    const batch = batches.find((b) => b.id === sched.batchId);
                    return (
                      <tr key={sched.id}>
                        <td><strong>{sched.name}</strong></td>
                        <td>{batch?.name ?? sched.batchId}</td>
                        <td><code>{sched.cronExpr}</code> <small>{sched.timezone || '本机'}</small></td>
                        <td>
                          <Badge tone={sched.enabled ? 'good' : 'neutral'}>{sched.enabled ? '已启用' : '已暂停'}</Badge>
                        </td>
                        <td>
                          {sched.lastRunAt ? `${timeLabel(sched.lastRunAt, 'date')} (${sched.lastStatus ?? '—'})` : '尚未运行'}
                        </td>
                        <td>{sched.nextRunAt ? timeLabel(sched.nextRunAt, 'date') : '—'}</td>
                        <td>
                          <div className="db-toolbar-group">
                            <button
                              type="button"
                              className="db-tb-btn"
                              aria-label={`编辑定时计划 ${sched.name}`}
                              onClick={() => {
                                setSchedId(sched.id);
                                setSchedName(sched.name);
                                setSchedBatchId(sched.batchId);
                                setCronPreset('custom');
                                setCronCustom(sched.cronExpr);
                                setSchedTimezone(sched.timezone || 'Asia/Shanghai');
                                setSchedEnabled(sched.enabled);
                              }}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="db-tb-btn"
                              aria-label={`${sched.enabled ? '暂停' : '启用'}定时计划 ${sched.name}`}
                              onClick={() => void handleToggleSchedule(sched)}
                            >
                              {sched.enabled ? '暂停' : '启用'}
                            </button>
                            <button
                              type="button"
                              className="db-tb-btn is-primary"
                              aria-label={`立即试跑计划 ${sched.name}`}
                              onClick={() => void handleRunBatchNow(sched.batchId)}
                            >
                              <Play size={12} aria-hidden="true" />立即试跑
                            </button>
                            <button
                              type="button"
                              className="db-tb-btn"
                              disabled={hosts.length === 0}
                              aria-label={`远端托管定时 ${sched.name}`}
                              onClick={() => openRemoteDeployModal(sched.batchId, sched)}
                            >
                              <Server size={12} aria-hidden="true" />远端托管
                            </button>
                            <button
                              type="button"
                              className="db-icon-btn"
                              aria-label={`删除定时计划 ${sched.name}`}
                              onClick={() => void handleDeleteSchedule(sched.id)}
                            >
                              <Trash2 size={12} aria-hidden="true" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </section>
        </div>
      ) : (
        /* Runs History & Step Details */
        <div className="db-p3-scroll">
          <section className="db-p3-card">
            <div className="db-p3-card-head">
              <strong>实时与历史运行记录 ({runs.length})</strong>
              <button
                type="button"
                className="db-tb-btn"
                onClick={() => void api.call('db.automation.schedule.runs', { limit: 50 }).then((r) => setRuns(r?.runs ?? [])).catch(() => {})}
              >
                <RefreshCw size={12} aria-hidden="true" />刷新记录
              </button>
            </div>
            {runs.length === 0 ? (
              <EmptyState icon={<CheckCircle2 size={22} />} title="暂无运行记录">
                点击「立即试跑」或等待启用中的定时计划触发后，此处将实时推送每一步的执行状态与耗时。
              </EmptyState>
            ) : (
              <div className="db-auto-runs-list">
                {runs.map((run) => {
                  const stMeta = DB_AUTOMATION_RUN_STATE_LABELS[run.state] ?? { label: run.state, tone: 'neutral' as const };
                  const expanded = expandedRunId === run.id;
                  const batchNameLabel = run.batchName || batches.find((b) => b.id === run.batchId)?.name || run.batchId;
                  return (
                    <div key={run.id} className="db-auto-run-card">
                      <button
                        type="button"
                        className="db-auto-run-head"
                        aria-expanded={expanded}
                        onClick={() => setExpandedRunId(expanded ? undefined : run.id)}
                      >
                        <Badge tone={stMeta.tone}>{stMeta.label}</Badge>
                        <strong>{batchNameLabel}</strong>
                        <Badge tone="neutral">{run.triggerType === 'schedule' ? '定时触发' : '手动试跑'}</Badge>
                        <span className="db-muted-chip">开始：{timeLabel(run.startedAt, 'date')}</span>
                        {run.endedAt && <span className="db-muted-chip">结束：{timeLabel(run.endedAt)}</span>}
                        <span className="db-muted-chip">步骤：{(run.stepResults ?? []).length}</span>
                      </button>
                      {expanded && (
                        <div className="db-auto-run-steps">
                          {(run.stepResults ?? []).length === 0 ? (
                            <p className="db-muted-pad">暂无单步结果明细。</p>
                          ) : (
                            <table className="db-mini-table">
                              <thead>
                                <tr><th>步骤</th><th>类型</th><th>状态</th><th>耗时</th><th>详情</th></tr>
                              </thead>
                              <tbody>
                                {(run.stepResults ?? []).map((sr) => {
                                  const stepMeta = DB_AUTOMATION_STEP_STATE_LABELS[sr.state] ?? { label: sr.state, tone: 'neutral' as const };
                                  return (
                                    <tr key={sr.stepId}>
                                      <td><strong>{sr.stepName || sr.stepId}</strong></td>
                                      <td>{sr.kind === 'profile' ? '方案' : '查询'}</td>
                                      <td><Badge tone={stepMeta.tone}>{stepMeta.label}</Badge></td>
                                      <td>{sr.elapsedMs !== undefined ? `${sr.elapsedMs} ms` : '—'}</td>
                                      <td>{sr.message || sr.errorCode || '—'}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      )}

      {/* Modal: Remote Linux Managed Timer/Cron Deploy */}
      {remoteModalOpen && (
        <Modal
          title="远端 Linux 托管定时部署预览与下发"
          description="先预览将在目标 Linux 主机生成的脚本、systemd timer / cron 文件、0600 凭据说明与执行命令，确认勾选后才下发。"
          onDismiss={() => setRemoteModalOpen(false)}
          className="db-ddl-modal"
          busy={remoteBusy}
        >
          <div className="rd-dialog-body">
            <div className="rd-fields">
              <label>
                目标 RelayDock Linux 主机
                <select
                  aria-label="远端托管目标主机"
                  value={remoteHostId}
                  onChange={(e) => {
                    setRemoteHostId(e.currentTarget.value);
                    setRemotePreview(undefined);
                    setRemoteConfirmed(false);
                  }}
                >
                  {hosts.map((h) => (
                    <option key={h.id} value={h.id}>{h.name} ({endpoint(h)} · {h.os})</option>
                  ))}
                </select>
              </label>
              <label>
                托管方式
                <select
                  aria-label="远端托管方式"
                  value={remoteMethod}
                  onChange={(e) => {
                    setRemoteMethod(e.currentTarget.value as DbAutomationRemoteMethod);
                    setRemotePreview(undefined);
                    setRemoteConfirmed(false);
                  }}
                >
                  {dbAutomationRemoteMethods.map((m) => (
                    <option key={m} value={m}>{m === 'systemd_timer' ? 'systemd service + timer (推荐)' : 'Linux Cron (crontab / cron.d)'}</option>
                  ))}
                </select>
              </label>
              <label>
                5 段 Cron 表达式
                <input
                  aria-label="远端托管 Cron"
                  value={remoteCron}
                  onChange={(e) => {
                    setRemoteCron(e.currentTarget.value);
                    setRemotePreview(undefined);
                    setRemoteConfirmed(false);
                  }}
                />
              </label>
              <label>
                远端部署目录
                <input
                  aria-label="远端部署目录"
                  value={remoteDir}
                  onChange={(e) => {
                    setRemoteDir(e.currentTarget.value);
                    setRemotePreview(undefined);
                    setRemoteConfirmed(false);
                  }}
                />
              </label>
              <label>
                脚本基础名（不含 .sh，最长 64 字符）
                <input
                  aria-label="远端脚本文件名"
                  placeholder="db-batch"
                  value={remoteScriptName}
                  onChange={(e) => {
                    setRemoteScriptName(e.currentTarget.value);
                    setRemotePreview(undefined);
                    setRemoteConfirmed(false);
                  }}
                />
              </label>
            </div>

            <div className="db-toolbar-group">
              <button
                type="button"
                className="rd-button primary"
                disabled={remoteBusy || !remoteHostId}
                onClick={() => void handleRemoteDeployPreview()}
              >
                {remoteBusy ? <Spinner /> : <FileCode2 size={14} aria-hidden="true" />}生成远端部署预览
              </button>
            </div>

            {remotePreview && (
              <div className="db-p3-card">
                <strong>预览结果：将生成 {(remotePreview.files ?? []).length} 个远端文件、执行 {(remotePreview.commands ?? []).length} 条命令</strong>
                {(remotePreview.warnings ?? []).length > 0 && (
                  <Notice tone="warn">
                    <div>
                      <strong><AlertTriangle size={13} aria-hidden="true" /> 安全与 0600 凭据说明：</strong>
                      <ul>
                        {remotePreview.warnings.map((w, i) => <li key={i}>{w}</li>)}
                      </ul>
                    </div>
                  </Notice>
                )}

                <div className="db-auto-preview-files">
                  {(remotePreview.files ?? []).map((file) => (
                    <div key={file.path} className="db-auto-preview-file">
                      <div className="db-p3-card-head">
                        <code>{file.path}</code>
                        <Badge tone={file.mode === '0600' ? 'warn' : 'info'}>chmod {file.mode}</Badge>
                      </div>
                      <pre className="db-ddl-pre">{file.content}</pre>
                    </div>
                  ))}
                </div>

                {(remotePreview.commands ?? []).length > 0 && (
                  <div>
                    <span className="db-field-label">将执行的远端注册命令</span>
                    <pre className="db-ddl-pre">{remotePreview.commands.join('\n')}</pre>
                  </div>
                )}

                <label className="rd-check">
                  <input
                    type="checkbox"
                    checked={remoteConfirmed}
                    onChange={(e) => setRemoteConfirmed(e.currentTarget.checked)}
                  />
                  我已核对以上完整文件列表、0600 凭据权限说明、安全告警与远端执行命令，确认下发到所选 Linux 主机
                </label>
              </div>
            )}

            {remoteApplyResult && (
              <Notice tone="good">
                <div>
                  <strong>{remoteApplyResult.summary}</strong>
                  {(remoteApplyResult.filesWritten ?? []).length > 0 && (
                    <p>已写入文件：<code>{remoteApplyResult.filesWritten.join(', ')}</code></p>
                  )}
                </div>
              </Notice>
            )}
          </div>
          <footer className="rd-dialog-footer">
            <button type="button" className="rd-button" disabled={remoteBusy} onClick={() => setRemoteModalOpen(false)}>关闭</button>
            <button
              type="button"
              className="rd-button primary"
              disabled={remoteBusy || !remotePreview || !remoteConfirmed}
              onClick={() => void handleRemoteDeployApply()}
            >
              {remoteBusy ? <Spinner /> : <UploadCloud size={14} aria-hidden="true" />}确认下发到远端主机
            </button>
          </footer>
        </Modal>
      )}
    </div>
  );
}

export default DbAutomationPane;
