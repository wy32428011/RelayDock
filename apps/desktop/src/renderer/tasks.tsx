import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Activity, ArrowUpRight, Clock3, Database, ListTodo, ScrollText, Square } from 'lucide-react';
import type { AppEntry, Bridge, CoreEvent, DbJobLogEntry, DbJobProgressEventData, DbJobSummary, Host, Task, TaskLog } from '@relaydock/protocol';
import { dbJobKindLabels, faultText, isActive, kindLabel, percent, statusLabel, taskLabels, taskStageLabel, timeLabel } from './core';
import { Badge, EmptyState, Modal, Notice, Spinner } from './ui';
import { AppJewelIcon, NavJewelIcon } from './icons';

const RECENT_LIMIT = 200;
const VIEW_LOG_LIMIT = 600;

export function newerTask(previous: Task | undefined, task: Task): Task {
  if (!previous) return task;
  if (task.seq < previous.seq || (!isActive(previous) && isActive(task))) return previous;
  return task;
}

export function mergeTasks(current: Task[], incoming: Task[]): Task[] {
  const byId = new Map(current.map((task) => [task.id, task]));
  for (const task of incoming) byId.set(task.id, newerTask(byId.get(task.id), task));
  return Array.from(byId.values()).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export function newerDbJob(previous: DbJobSummary | undefined, job: DbJobSummary): DbJobSummary {
  if (!previous) return job;
  if (job.seq < previous.seq || (!isActive(previous) && isActive(job))) return previous;
  return job;
}

export function mergeDbJobs(current: DbJobSummary[], incoming: DbJobSummary[]): DbJobSummary[] {
  const byId = new Map(current.map((job) => [job.id, job]));
  for (const job of incoming) byId.set(job.id, newerDbJob(byId.get(job.id), job));
  return Array.from(byId.values()).sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

function taskFromEvent(event: CoreEvent): Task | undefined {
  if (event.topic !== 'task.state' && event.topic !== 'task.progress') return;
  const data = event.data as Partial<Task> | null;
  if (!data || typeof data !== 'object' || typeof data.id !== 'string' || data.id !== event.taskId ||
      typeof data.seq !== 'number' || !Number.isSafeInteger(data.seq) ||
      typeof data.kind !== 'string' || !Object.hasOwn(kindLabel, data.kind) ||
      typeof data.state !== 'string' || !Object.hasOwn(taskLabels, data.state) ||
      typeof data.percent !== 'number' || typeof data.hostId !== 'string' || typeof data.appId !== 'string' ||
      typeof data.version !== 'string' || typeof data.updatedAt !== 'string' || typeof data.createdAt !== 'string' ||
      typeof data.stage !== 'string' || typeof data.message !== 'string') return;
  return data as Task;
}

function dbJobFromStateEvent(event: CoreEvent): DbJobSummary | undefined {
  if (event.topic !== 'db.job.state') return;
  const data = event.data as Partial<DbJobSummary> | null;
  if (!data || typeof data !== 'object' || typeof data.id !== 'string' ||
      typeof data.kind !== 'string' || !Object.hasOwn(dbJobKindLabels, data.kind) ||
      typeof data.state !== 'string' || !Object.hasOwn(taskLabels, data.state) ||
      typeof data.percent !== 'number' || typeof data.stage !== 'string' ||
      typeof data.message !== 'string' || typeof data.createdAt !== 'string' ||
      typeof data.updatedAt !== 'string') return;
  return { ...data, seq: typeof data.seq === 'number' ? data.seq : (event.seq ?? 1) } as DbJobSummary;
}

export function useDbJobFeed(api: Bridge | undefined, ready: boolean) {
  const [jobs, setJobs] = useState<DbJobSummary[]>([]);
  const [revision, setRevision] = useState(0);

  const ingest = useCallback((incoming: DbJobSummary[]) => {
    if (!incoming.length) return;
    setJobs((current) => {
      let terminalCount = 0;
      return mergeDbJobs(current, incoming).filter((job) => isActive(job) || terminalCount++ < RECENT_LIMIT);
    });
  }, []);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!api || !ready) return;
    let live = true;
    let timer: number | undefined;
    const buffered = new Map<string, DbJobSummary>();
    const gaps = new Set<string>();

    function schedule() {
      if (live && timer === undefined) timer = window.setTimeout(flush, 120);
    }

    function flush() {
      timer = undefined;
      if (!live || !api) return;
      if (buffered.size) {
        ingest([...buffered.values()]);
        buffered.clear();
      }
      for (const jobId of [...gaps].slice(0, 5)) {
        gaps.delete(jobId);
        api.call('db.job.get', { jobId, afterSeq: Number.MAX_SAFE_INTEGER })
          .then(({ job }) => { if (live) ingest([job]); })
          .catch(() => { /* Ignore transient backfill failures. */ });
      }
    }

    const unsubscribe = api.subscribe((event) => {
      if (!['db.job.state', 'db.job.progress', 'db.job.log'].includes(event.topic)) return;
      if (event.topic === 'db.job.state') {
        const job = dbJobFromStateEvent(event);
        if (job) {
          buffered.set(job.id, newerDbJob(buffered.get(job.id), job));
          schedule();
        }
      } else if (event.topic === 'db.job.progress') {
        const prog = event.data as Partial<DbJobProgressEventData> | null;
        if (prog && typeof prog.id === 'string' && typeof prog.state === 'string' && Object.hasOwn(taskLabels, prog.state)) {
          setJobs((current) => current.map((item) => (
            item.id === prog.id ? {
              ...item,
              state: prog.state!,
              stage: prog.stage ?? item.stage,
              percent: typeof prog.percent === 'number' ? prog.percent : item.percent,
              message: prog.message ?? item.message,
              updatedAt: prog.updatedAt ?? new Date().toISOString(),
              seq: typeof event.seq === 'number' ? Math.max(item.seq, event.seq) : item.seq,
            } : item
          )));
        } else if (event.taskId) {
          gaps.add(event.taskId);
          schedule();
        }
      } else if (event.topic === 'db.job.log' && event.taskId) {
        // Only trigger refresh if job isn't known yet.
        setJobs((current) => {
          if (!current.some((j) => j.id === event.taskId)) {
            gaps.add(event.taskId!);
            schedule();
          }
          return current;
        });
      }
    });

    return () => {
      live = false;
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api, ingest, ready]);

  useEffect(() => {
    if (!api || !ready) return;
    let live = true;
    api.call('db.job.list', { limit: RECENT_LIMIT })
      .then((list) => { if (live && Array.isArray(list)) ingest(list); })
      .catch(() => { /* Silently degrade when DB jobs are unavailable in older cores or partial test mocks. */ });
    return () => { live = false; };
  }, [api, ingest, ready, revision]);

  return { jobs, ingest, refresh };
}

export function useTaskFeed(api: Bridge | undefined, ready: boolean) {
  const [tasks, setTasks] = useState<Task[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);
  const [revision, setRevision] = useState(0);

  const ingest = useCallback((incoming: Task[]) => {
    if (!incoming.length) return;
    setTasks((current) => {
      let terminalCount = 0;
      return mergeTasks(current, incoming).filter((task) => isActive(task) || terminalCount++ < RECENT_LIMIT);
    });
  }, []);
  const refresh = useCallback(() => setRevision((value) => value + 1), []);

  useEffect(() => {
    if (!api || !ready) return;
    let live = true;
    let timer: number | undefined;
    const buffered = new Map<string, Task>();
    const seen = new Map<string, number>();
    const gaps = new Set<string>();
    let activeReads = 0;

    function schedule() {
      if (live && timer === undefined) timer = window.setTimeout(flush, 120);
    }

    function flush() {
      timer = undefined;
      if (!live || !api) return;
      if (buffered.size) {
        ingest([...buffered.values()]);
        buffered.clear();
      }
      // Fetch the durable snapshot for missing frames. The detail pane uses its own log cursor.
      const ids = [...gaps].slice(0, Math.max(0, 5 - activeReads));
      for (const taskId of ids) {
        gaps.delete(taskId);
        activeReads++;
        api.call('operation.get', { taskId, afterSeq: Number.MAX_SAFE_INTEGER })
          .then(({ task }) => { if (live) ingest([task]); })
          .catch((cause: unknown) => { if (live) setError(faultText(cause)); })
          .finally(() => { activeReads--; if (gaps.size) schedule(); });
      }
    }

    const unsubscribe = api.subscribe((event) => {
      const { taskId, seq, topic } = event;
      if (!taskId || !['task.state', 'task.progress', 'task.log'].includes(topic)) return;
      const previous = seen.get(taskId) ?? 0;
      if (typeof seq === 'number') {
        if (seq <= previous) return;
        if (seq > previous + 1) gaps.add(taskId);
        // Insertion order bounds sequence bookkeeping even in long-lived windows.
        seen.delete(taskId);
        seen.set(taskId, seq);
        const oldest = seen.keys().next().value;
        if (seen.size > 1_400 && oldest) seen.delete(oldest);
      }
      const task = taskFromEvent(event);
      if (task) buffered.set(task.id, newerTask(buffered.get(task.id), task));
      else if (topic !== 'task.log') gaps.add(taskId);
      if (buffered.size || gaps.size) schedule();
    });
    return () => {
      live = false;
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api, ingest, ready]);

  useEffect(() => {
    if (!api || !ready) return;
    let live = true;
    setLoading(true);
    // The active-state filters also recover older jobs after a renderer reload.
    Promise.allSettled([
      api.call('operation.list', { limit: RECENT_LIMIT }),
      ...(['queued', 'preflight', 'running', 'verifying', 'cancelling'] as const).map((state) => api.call('operation.list', { limit: RECENT_LIMIT, state })),
    ]).then((replies) => {
      if (!live) return;
      ingest(replies.flatMap((reply) => reply.status === 'fulfilled' ? reply.value : []));
      const rejection = replies.find((reply) => reply.status === 'rejected');
      setError(rejection?.status === 'rejected' ? faultText(rejection.reason) : '');
      setLoading(false);
    });
    return () => { live = false; };
  }, [api, ingest, ready, revision]);

  return { tasks, error, loading: ready && loading, ingest, refresh };
}

function Progress({ value: rawValue, label }: { value: number; label: string }) {
  const value = percent(rawValue);
  return <div className="task-progress">
    <progress max={100} value={value} aria-label={label} />
    <span>{value}%</span>
  </div>;
}

export function TaskRail({ tasks, dbJobs = [], hosts, catalog, ready, loading, error, onTask, onDbJob, onHistory }: {
  tasks: Task[]; dbJobs?: DbJobSummary[]; hosts: Host[]; catalog: AppEntry[]; ready: boolean; loading: boolean; error: string;
  onTask: (id: string) => void; onDbJob?: (id: string) => void; onHistory: () => void;
}) {
  const active = tasks.filter(isActive);
  const activeDb = dbJobs.filter(isActive);
  const totalActive = active.length + activeDb.length;
  const recent = tasks.filter((task) => !isActive(task)).slice(0, 6);
  const recentDb = dbJobs.filter((job) => !isActive(job)).slice(0, 4);
  const names = useMemo(() => new Map(hosts.map((host) => [host.id, host.name])), [hosts]);
  const apps = useMemo(() => new Map(catalog.map((app) => [app.id, app.label])), [catalog]);
  const title = (task: Task) => `${kindLabel[task.kind]} ${apps.get(task.appId) ?? task.appId}`;
  const target = (task: Task) => names.get(task.hostId) ?? '原主机记录不可用';
  const latest = recent[0];

  return <aside className="task-rail" aria-label="任务与事件">
    <p className="sr-only" role="status">{latest && `${target(latest)}：${title(latest)}，${taskLabels[latest.state].label}。${timeLabel(latest.updatedAt)}`}</p>
    <div className="task-rail-head"><div className="rail-title"><NavJewelIcon id="tasks" size={24} /><h2>任务队列</h2><span className="rail-count" aria-label={`${totalActive} 项活动任务`}>{totalActive}</span></div></div>
    <div className="task-rail-content" aria-busy={loading}>
      {error && <Notice tone="error">无法同步任务：{error}</Notice>}
      {!ready && tasks.length > 0 && <Notice tone="warn">核心不可用。下方为上次同步的状态。</Notice>}
      {loading && !tasks.length && <p className="rd-loading"><Spinner />正在同步任务…</p>}
      {totalActive === 0 && !loading && <EmptyState icon={<ListTodo size={20} />} title={ready ? '没有活动任务' : '队列未同步'}>
        {ready ? '检测、安装、卸载和数据库后台任务会在这里显示进度。' : '本地核心就绪后，将从本机读取任务。'}
      </EmptyState>}
      {totalActive > 0 && <ul className="active-tasks">
        {active.slice(0, 12).map((task) => {
          const state = taskLabels[task.state];
          return <li key={task.id}>
            <button className="active-task" onClick={() => onTask(task.id)}>
              <div className="task-item-title">
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 7, minWidth: 0 }}>
                  <AppJewelIcon appId={task.appId} size={22} />
                  <strong>{title(task)}</strong>
                </span>
                <ArrowUpRight size={15} aria-hidden="true" />
              </div>
              <div className="task-item-meta"><small>{target(task)}</small><Badge tone={state.tone}>{state.label}</Badge></div>
              {task.stage !== task.state && <small className="task-stage">{taskStageLabel(task.stage)}</small>}
              <Progress value={task.percent} label={`${kindLabel[task.kind]}任务进度`} />
            </button>
          </li>;
        })}
        {activeDb.slice(0, 8).map((job) => {
          const state = taskLabels[job.state];
          return <li key={`db:${job.id}`}>
            <button className="active-task" onClick={() => onDbJob?.(job.id)}>
              <div className="task-item-title"><strong><Database size={13} aria-hidden="true" /> {dbJobKindLabels[job.kind] ?? job.kind}</strong><ArrowUpRight size={15} aria-hidden="true" /></div>
              <div className="task-item-meta"><small>{job.message || job.stage}</small><Badge tone={state.tone}>{state.label}</Badge></div>
              <Progress value={job.percent} label={`${dbJobKindLabels[job.kind] ?? job.kind}进度`} />
            </button>
          </li>;
        })}
      </ul>}
      {active.length > 12 && <button className="rd-button text-button more-tasks" onClick={onHistory}>还有 {active.length - 12} 项，查看任务历史</button>}
      <section className="task-activity" aria-labelledby="task-activity-title">
        <div className="activity-heading"><Activity size={16} aria-hidden="true" /><h3 id="task-activity-title">最近事件</h3></div>
        {recent.length === 0 && recentDb.length === 0 ? <p className="activity-empty">{ready ? '任务结束后会在这里留下记录。' : '尚未读取任务记录。'}</p> : <ol>
          {recent.map((task) => {
            const state = taskLabels[task.state];
            return <li key={task.id}><button className="event-row" onClick={() => onTask(task.id)}>
              <time dateTime={task.updatedAt} title={timeLabel(task.updatedAt, 'date')}>{timeLabel(task.updatedAt)}</time>
              <span><strong>{title(task)}</strong><small>{target(task)}</small><Badge tone={state.tone}>{state.label}</Badge></span>
            </button></li>;
          })}
          {recentDb.map((job) => {
            const state = taskLabels[job.state];
            return <li key={`db:${job.id}`}><button className="event-row" onClick={() => onDbJob?.(job.id)}>
              <time dateTime={job.updatedAt} title={timeLabel(job.updatedAt, 'date')}>{timeLabel(job.updatedAt)}</time>
              <span><strong>数据库 · {dbJobKindLabels[job.kind] ?? job.kind}</strong><small>{job.message || job.stage}</small><Badge tone={state.tone}>{state.label}</Badge></span>
            </button></li>;
          })}
        </ol>}
      </section>
    </div>
    <div className="task-rail-foot"><button className="rd-button text-button" onClick={onHistory}><Clock3 size={16} aria-hidden="true" />查看完整任务历史<ArrowUpRight size={14} aria-hidden="true" /></button></div>
  </aside>;
}

export function TaskDialog({ api, taskId, currentTask, hosts, catalog, available, onDismiss, onSnapshot }: {
  api: Bridge; taskId: string; currentTask?: Task; hosts: Host[]; catalog: AppEntry[];
  available: boolean; onDismiss: () => void; onSnapshot: (tasks: Task[]) => void;
}) {
  const [snapshot, setSnapshot] = useState<Task>();
  const [logs, setLogs] = useState<TaskLog[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [following, setFollowing] = useState(true);
  const [error, setError] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [requested, setRequested] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [revision, setRevision] = useState(0);
  const tail = useRef(0);
  const logBox = useRef<HTMLDivElement>(null);
  const task = currentTask ? newerTask(snapshot, currentTask) : snapshot;
  const stage = task && task.stage !== task.state ? taskStageLabel(task.stage) : undefined;
  const result = task?.result;
  const resultStatus = result && statusLabel(result);
  const cancellable = task && isActive(task) && task.state !== 'cancelling' && !requested;

  useEffect(() => {
    if (!available) return;
    let live = true;
    let timer: number | undefined;
    let reading = false;
    let dirty = false;

    function schedule() {
      dirty = true;
      if (timer === undefined && !reading) timer = window.setTimeout(() => { timer = undefined; void load(); }, 220);
    }

    async function load() {
      if (!live) return;
      reading = true;
      dirty = false;
      try {
        const detail = await api.call('operation.get', { taskId, afterSeq: tail.current });
        if (!live) return;
        setSnapshot((previous) => newerTask(previous, detail.task));
        onSnapshot([detail.task]);
        setError('');
        if (detail.truncated) setTruncated(true);
        // Move past the snapshot sequence, including non-log state events.
        tail.current = Math.max(tail.current, detail.task.seq, ...detail.logs.map((log) => log.seq));
        if (detail.logs.length || detail.truncated) setLogs((previous) => {
          const merged = detail.truncated ? detail.logs : [...previous, ...detail.logs];
          return merged.slice(-VIEW_LOG_LIMIT);
        });
      } catch (cause) {
        if (live) setError(faultText(cause));
      } finally {
        reading = false;
        if (live && dirty) schedule();
      }
    }

    const unsubscribe = api.subscribe((event) => {
      if (event.taskId === taskId && event.topic.startsWith('task.')) schedule();
    });
    void load();
    return () => {
      live = false;
      unsubscribe();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api, available, onSnapshot, revision, taskId]);

  useLayoutEffect(() => {
    const scroller = logBox.current;
    if (scroller && following) scroller.scrollTop = scroller.scrollHeight;
  }, [following, logs]);

  async function cancel() {
    if (!available || !cancellable || cancelling) return;
    setCancelling(true);
    setCancelError('');
    try {
      const response = await api.call('operation.cancel', { taskId });
      if (!response.ok) throw new Error('本地核心没有接受此取消请求。');
      setRequested(true);
      setConfirmCancel(false);
    } catch (cause) { setCancelError(faultText(cause)); }
    finally { setCancelling(false); setRevision((value) => value + 1); }
  }

  const app = task ? catalog.find((entry) => entry.id === task.appId)?.label ?? task.appId : '';
  const target = task ? hosts.find((host) => host.id === task.hostId)?.name ?? '原主机记录不可用' : '';
  return <Modal title={task ? `${kindLabel[task.kind]} ${app}` : '任务详情'} description="任务状态与日志来自本机持久记录。" onDismiss={onDismiss} busy={cancelling} className="task-detail-dialog">
    <div className="rd-dialog-body">
      {!available && <Notice tone="warn">本地核心不可用，无法刷新状态或读取更多日志。</Notice>}
      {error && <Notice tone="error">{error}</Notice>}
      {!task && available && !error && <p className="rd-loading"><Spinner />正在读取任务详情…</p>}
      {task && <>
        <div className="task-detail-summary">
          <div className="task-item-title"><strong>{target}</strong><Badge tone={taskLabels[task.state].tone}>{taskLabels[task.state].label}</Badge></div>
          <p role="status">{taskLabels[task.state].label}{stage ? `：${stage}` : ''}{task.message && `。${task.message}`}</p>
          <Progress value={task.percent} label={`${kindLabel[task.kind]}任务进度`} />
          <dl className="review-data">
            <div><dt>任务标识</dt><dd><code>{task.id}</code></dd></div>
            {task.batchId && <div><dt>批次标识</dt><dd><code>{task.batchId}</code></dd></div>}
            <div><dt>更新时间</dt><dd>{timeLabel(task.updatedAt, 'date')}</dd></div>
            {result && resultStatus && <div><dt>远端复查</dt><dd><Badge tone={resultStatus.tone}>{resultStatus.label}</Badge>{result.version && <code>{result.version}</code>}{result.port ? <code>:{result.port}</code> : null}</dd></div>}
          </dl>
        </div>
        {requested && isActive(task) && <Notice tone="warn">已提交取消请求；是否停止以最终状态为准。</Notice>}
        {confirmCancel && cancellable && <Notice tone="warn"><p>向本地核心请求取消？已开始的远端操作可能无法立即停止。</p><div className="rd-actions">
          <button className="rd-button" disabled={cancelling} onClick={() => setConfirmCancel(false)}>保留任务</button><button className="rd-button danger" disabled={!available || cancelling} onClick={() => void cancel()}>{cancelling && <Spinner />}确认请求取消</button>
        </div></Notice>}
        {cancelError && <Notice tone="error">{cancelError}</Notice>}
        <section className="task-log-section" aria-labelledby="task-logs-title">
          <header><h3 id="task-logs-title"><ScrollText size={17} aria-hidden="true" />任务日志</h3><button className="rd-button text-button" onClick={() => setFollowing((value) => !value)}>{following ? '暂停跟随' : '跟随末尾'}</button></header>
          {(truncated || logs.length >= VIEW_LOG_LIMIT) && <p className="rd-help">仅显示可取得的近期日志；更早的记录可能已截断。</p>}
          <div ref={logBox} className="task-log-scroll" aria-label="任务日志正文" tabIndex={0} onScroll={(event) => {
            const node = event.currentTarget;
            if (node.scrollHeight - node.scrollTop - node.clientHeight > 28) setFollowing(false);
          }}>
            {logs.length ? <ol>{logs.map((log) => <li key={log.seq}><time dateTime={log.at}>{timeLabel(log.at)}</time><span>{log.text}</span></li>)}</ol>
              : <p>当前没有可显示的日志。</p>}
          </div>
        </section>
      </>}
    </div>
    <footer className="rd-dialog-footer">
      {cancellable && <button className="rd-button" disabled={!available || cancelling || confirmCancel} onClick={() => setConfirmCancel(true)}><Square size={14} aria-hidden="true" />请求取消</button>}
      <button className="rd-button" disabled={!available || cancelling} onClick={() => setRevision((value) => value + 1)}>刷新状态</button>
      <button className="rd-button primary" data-focus-initial onClick={onDismiss} disabled={cancelling}>关闭</button>
    </footer>
  </Modal>;
}

export function DbJobDialog({ api, jobId, currentJob, available, onDismiss, onSnapshot }: {
  api: Bridge; jobId: string; currentJob?: DbJobSummary; available: boolean;
  onDismiss: () => void; onSnapshot: (jobs: DbJobSummary[]) => void;
}) {
  const [snapshot, setSnapshot] = useState<DbJobSummary>();
  const [logs, setLogs] = useState<DbJobLogEntry[]>([]);
  const [truncated, setTruncated] = useState(false);
  const [following, setFollowing] = useState(true);
  const [error, setError] = useState('');
  const [cancelError, setCancelError] = useState('');
  const [requested, setRequested] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [revision, setRevision] = useState(0);
  const tail = useRef(0);
  const logBox = useRef<HTMLDivElement>(null);
  const job = currentJob ? newerDbJob(snapshot, currentJob) : snapshot;
  const cancellable = job && isActive(job) && job.state !== 'cancelling' && !requested;

  useEffect(() => {
    if (!available) return;
    let live = true;
    let timer: number | undefined;
    let reading = false;
    let dirty = false;

    function schedule() {
      dirty = true;
      if (timer === undefined && !reading) timer = window.setTimeout(() => { timer = undefined; void load(); }, 220);
    }

    async function load() {
      if (!live) return;
      reading = true;
      dirty = false;
      try {
        const detail = await api.call('db.job.get', { jobId, afterSeq: tail.current });
        if (!live) return;
        setSnapshot((prev) => newerDbJob(prev, detail.job));
        onSnapshot([detail.job]);
        setError('');
        if (detail.truncated) setTruncated(true);
        tail.current = Math.max(tail.current, detail.job.seq, ...detail.logs.map((l) => l.seq));
        if (detail.logs.length || detail.truncated) {
          setLogs((prev) => (detail.truncated ? detail.logs : [...prev, ...detail.logs]).slice(-VIEW_LOG_LIMIT));
        }
      } catch (cause) {
        if (live) setError(faultText(cause));
      } finally {
        reading = false;
        if (live && dirty) schedule();
      }
    }

    const off = api.subscribe((event) => {
      if (event.topic.startsWith('db.job.') && (event.taskId === jobId || (event.data && typeof event.data === 'object' && 'id' in event.data && (event.data as { id?: string }).id === jobId))) {
        schedule();
      }
    });
    void load();
    return () => {
      live = false;
      off();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api, available, jobId, onSnapshot, revision]);

  useLayoutEffect(() => {
    const scroller = logBox.current;
    if (scroller && following) scroller.scrollTop = scroller.scrollHeight;
  }, [following, logs]);

  async function cancel() {
    if (!available || !cancellable || cancelling) return;
    setCancelling(true);
    setCancelError('');
    try {
      const reply = await api.call('db.job.cancel', { jobId });
      if (!reply.ok) throw new Error('本地核心未接受取消请求。');
      setRequested(true);
      setConfirmCancel(false);
    } catch (cause) {
      setCancelError(faultText(cause));
    } finally {
      setCancelling(false);
      setRevision((v) => v + 1);
    }
  }

  const label = job ? (dbJobKindLabels[job.kind] ?? job.kind) : '数据库后台任务';
  return <Modal title={`数据库任务 · ${label}`} description="状态与日志来自本地核心持久化记录。" onDismiss={onDismiss} busy={cancelling} className="task-detail-dialog">
    <div className="rd-dialog-body">
      {error && <Notice tone="error">{error}</Notice>}
      {!job && available && !error && <p className="rd-loading"><Spinner />正在读取数据库任务详情…</p>}
      {job && <>
        <div className="task-detail-summary">
          <div className="task-item-title"><strong>{label}</strong><Badge tone={taskLabels[job.state].tone}>{taskLabels[job.state].label}</Badge></div>
          <p role="status">{taskLabels[job.state].label}{job.stage ? `：${job.stage}` : ''}{job.message ? `。${job.message}` : ''}</p>
          <Progress value={job.percent} label={`${label}进度`} />
          <dl className="review-data">
            <div><dt>任务标识</dt><dd><code>{job.id}</code></dd></div>
            <div><dt>更新时间</dt><dd>{timeLabel(job.updatedAt, 'date')}</dd></div>
          </dl>
        </div>
        {confirmCancel && cancellable && <Notice tone="warn"><p>确认停止该数据库后台任务？已提交的部分语句或文件写入不会自动回退。</p><div className="rd-actions">
          <button className="rd-button" disabled={cancelling} onClick={() => setConfirmCancel(false)}>继续运行</button>
          <button className="rd-button danger" disabled={cancelling} onClick={() => void cancel()}>{cancelling && <Spinner />}确认停止</button>
        </div></Notice>}
        {cancelError && <Notice tone="error">{cancelError}</Notice>}
        <section className="task-log-section" aria-labelledby="db-job-logs-title">
          <header><h3 id="db-job-logs-title"><ScrollText size={17} aria-hidden="true" />任务日志</h3><button className="rd-button text-button" onClick={() => setFollowing((v) => !v)}>{following ? '暂停跟随' : '跟随末尾'}</button></header>
          {(truncated || logs.length >= VIEW_LOG_LIMIT) && <p className="rd-help">仅显示近期日志；更早的记录可能已截断。</p>}
          <div ref={logBox} className="task-log-scroll" aria-label="数据库任务日志正文" tabIndex={0}>
            {logs.length ? <ol>{logs.map((log) => <li key={log.seq}><time dateTime={log.at}>{timeLabel(log.at)}</time><span>[{log.level}] {log.text}</span></li>)}</ol>
              : <p>当前没有可显示的日志。</p>}
          </div>
        </section>
      </>}
    </div>
    <footer className="rd-dialog-footer">
      {cancellable && <button className="rd-button" disabled={!available || cancelling || confirmCancel} onClick={() => setConfirmCancel(true)}><Square size={14} aria-hidden="true" />停止任务</button>}
      <button className="rd-button" disabled={!available || cancelling} onClick={() => setRevision((v) => v + 1)}>刷新状态</button>
      <button className="rd-button primary" data-focus-initial onClick={onDismiss} disabled={cancelling}>关闭</button>
    </footer>
  </Modal>;
}
