import { activeDownloadStates, activeStates } from '@relaydock/protocol';
import type { CoreEvent, CoreMethods, DbJobSummary, DbSessionSummary, TerminalSession } from '@relaydock/protocol';
import { BridgeError } from './faults';
import { isRecord } from './protocol';

export interface CoreLifecycleClient {
  readonly status: { ready: boolean };
  readonly hasPendingRequests: boolean;
  call<K extends keyof CoreMethods>(method: K, params: CoreMethods[K][0], timeout?: number): Promise<CoreMethods[K][1]>;
}

export function isMethodUnsupportedError(error: unknown): boolean {
  return error instanceof BridgeError &&
    (error.fault.code === 'METHOD_NOT_FOUND' || error.fault.code === 'UNKNOWN_METHOD');
}

function countUniqueTasks<T extends { id: string }>(lists: T[][]): number {
  const ids = new Set<string>();
  let anonymous = 0;
  for (const list of lists) {
    for (const item of list) {
      if (typeof item?.id === 'string' && item.id) ids.add(item.id);
      else anonymous += 1;
    }
  }
  return ids.size + anonymous;
}

export async function listActiveTerminals(core: CoreLifecycleClient, timeout = 1500): Promise<TerminalSession[]> {
  if (!core.status.ready) return [];
  try {
    const sessions = await core.call('terminal.list', {}, timeout);
    return Array.isArray(sessions) ? sessions : [];
  } catch {
    return [];
  }
}

async function listActiveDbJobs(core: CoreLifecycleClient, timeout = 1500): Promise<DbJobSummary[]> {
  try {
    const jobs = await core.call('db.job.list', { activeOnly: true }, timeout);
    return jobs;
  } catch (error) {
    if (isMethodUnsupportedError(error)) return [];
    throw error;
  }
}

async function listDbSessions(core: CoreLifecycleClient, timeout = 1500): Promise<DbSessionSummary[]> {
  try {
    const sessions = await core.call('db.session.list', {}, timeout);
    return sessions;
  } catch (error) {
    if (isMethodUnsupportedError(error)) return [];
    throw error;
  }
}

function fallbackUnknownWarning(terminalCount: number, dbTxCount: number): string {
  const known: string[] = [];
  if (terminalCount > 0) known.push(`${terminalCount} 个已连接的终端会话`);
  if (dbTxCount > 0) known.push(`${dbTxCount} 个未提交的数据库事务`);
  if (known.length > 0) {
    return `当前有 ${known.join('和')}，且无法确认是否仍有活动任务。`;
  }
  return '无法确认是否仍有任务。';
}

export async function computeQuitWarning(
  core: CoreLifecycleClient,
  coreWasReady: boolean,
): Promise<string | undefined> {
  if (!core.status.ready) return coreWasReady ? '无法确认是否仍有任务。' : undefined;
  if (core.hasPendingRequests) return '本地核心仍在处理请求。';
  const terminalsPromise = listActiveTerminals(core, 1500);
  const dbSessionsPromise = listDbSessions(core, 1500);
  try {
    const [opLists, imgLists, dlList, terminals, dbJobs, dbSessions] = await Promise.all([
      Promise.all(activeStates.map(state => core.call('operation.list', { state, limit: 200 }, 1500))),
      Promise.all(activeStates.map(state => core.call('image.task.list', { state, limit: 200 }, 1500))),
      core.call('resource.download.list', {}, 1500),
      terminalsPromise,
      listActiveDbJobs(core, 1500),
      dbSessionsPromise,
    ]);
    const terminalCount = terminals.length;
    const validDbSessions = Array.isArray(dbSessions);
    const dbTxCount = validDbSessions
      ? dbSessions.filter(session => session?.inTransaction === true).length
      : 0;
    if (
      opLists.some(list => !Array.isArray(list)) ||
      imgLists.some(list => !Array.isArray(list)) ||
      !Array.isArray(dlList) ||
      !Array.isArray(dbJobs) ||
      !validDbSessions
    ) {
      return fallbackUnknownWarning(terminalCount, dbTxCount);
    }
    const opCount = countUniqueTasks(opLists);
    const imgCount = countUniqueTasks(imgLists);
    const dlCount = dlList.filter(item => activeDownloadStates.includes(item.state)).length;
    const dbJobCount = countUniqueTasks([dbJobs.filter(item => item && activeStates.includes(item.state))]);
    const activeTaskCount = opCount + imgCount + dlCount + dbJobCount;
    const activeLabels = [
      ...(opCount > 0 ? ['部署'] : []),
      ...(imgCount > 0 ? ['镜像打包/分发'] : []),
      ...(dlCount > 0 ? ['离线资源下载/校验'] : []),
      ...(dbJobCount > 0 ? ['数据库后台'] : []),
    ];
    if (dbTxCount > 0) {
      const parts: string[] = [];
      if (activeTaskCount > 0) parts.push(`${activeTaskCount} 项活动任务`);
      if (terminalCount > 0) parts.push(`${terminalCount} 个已连接的终端会话`);
      parts.push(`${dbTxCount} 个未提交的数据库事务`);
      if (parts.length === 1) {
        return `当前有 ${dbTxCount} 个未提交的数据库事务，现在退出将直接关闭会话并回滚未提交变更。`;
      }
      return `当前有 ${parts.join('、')}，现在退出将中断活动操作并关闭会话（未提交的数据库事务将被回滚）。`;
    }
    if (activeTaskCount > 0 && terminalCount > 0) {
      return `当前有 ${activeTaskCount} 项活动任务和 ${terminalCount} 个已连接的终端会话，现在退出将中断终端连接并取消尚未完成的本地任务。`;
    }
    if (terminalCount > 0) {
      return `当前有 ${terminalCount} 个已连接的终端会话，现在退出将断开所有远端终端连接。`;
    }
    if (activeLabels.length > 0) return `仍有${activeLabels.join('与')}任务在等待或运行。`;
    return undefined;
  } catch {
    const [terminals, dbSessions] = await Promise.all([
      terminalsPromise,
      dbSessionsPromise.catch(() => [] as DbSessionSummary[]),
    ]);
    const dbTxCount = Array.isArray(dbSessions)
      ? dbSessions.filter(session => session?.inTransaction === true).length
      : 0;
    return fallbackUnknownWarning(terminals.length, dbTxCount);
  }
}

export async function closeOrphanDbSessions(
  core: CoreLifecycleClient,
  trackedSessionIds: Iterable<string>,
  shouldStop: () => boolean,
): Promise<void> {
  if (shouldStop() || !core.status.ready) return;
  try {
    const ids = new Set<string>();
    for (const sessionId of trackedSessionIds) {
      if (typeof sessionId === 'string' && sessionId.length > 0) ids.add(sessionId);
    }
    try {
      const listed = await listDbSessions(core, 2000);
      if (Array.isArray(listed)) {
        for (const session of listed) {
          if (typeof session?.sessionId === 'string' && session.sessionId.length > 0) {
            ids.add(session.sessionId);
          }
        }
      }
    } catch {
      // Fall back to tracked window session IDs when listing fails.
    }
    const sessionIds = Array.from(ids);
    if (sessionIds.length === 0) return;
    const concurrency = 4;
    for (let i = 0; i < sessionIds.length; i += concurrency) {
      if (shouldStop() || !core.status.ready) return;
      const batch = sessionIds.slice(i, i + concurrency);
      await Promise.allSettled(
        batch.map(sessionId =>
          core.call('db.session.close', { sessionId, forceRollback: true }, 2000).catch(() => undefined)),
      );
    }
  } catch {
    // Best-effort orphan DB session cleanup must never block navigation or shutdown.
  }
}

const MAX_RECENT_COMPLETED = 128;

function rememberCompleted(set: Set<string>, id: string): void {
  if (set.has(id)) return;
  if (set.size >= MAX_RECENT_COMPLETED) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
  set.add(id);
}

export interface OrphanDbActivities {
  monitorSubscriptionIds: Iterable<string>;
  diffPlanIds: Iterable<string>;
  searchIds: Iterable<string>;
}

export interface DrainedDbActivities {
  monitorSubscriptionIds: string[];
  diffPlanIds: string[];
  searchIds: string[];
}

export function hasOrphanDbActivities(activities: DrainedDbActivities): boolean {
  return (
    activities.monitorSubscriptionIds.length > 0 ||
    activities.diffPlanIds.length > 0 ||
    activities.searchIds.length > 0
  );
}

export class DbWindowActivityTracker {
  private readonly monitorSubscriptions = new Map<string, string | undefined>();
  private readonly diffPlanIds = new Set<string>();
  private readonly searchIds = new Set<string>();
  private readonly completedDiffPlanIds = new Set<string>();
  private readonly completedSearchIds = new Set<string>();

  trackMonitorSubscription(subscriptionId: string, sessionId?: string): void {
    if (!subscriptionId) return;
    this.monitorSubscriptions.set(subscriptionId, sessionId && sessionId.length > 0 ? sessionId : undefined);
  }

  untrackMonitorSubscription(params: { subscriptionId?: string; sessionId?: string }): void {
    if (typeof params.subscriptionId === 'string' && params.subscriptionId.length > 0) {
      this.monitorSubscriptions.delete(params.subscriptionId);
      return;
    }
    if (typeof params.sessionId === 'string' && params.sessionId.length > 0) {
      for (const [subId, sessId] of this.monitorSubscriptions) {
        if (sessId === params.sessionId) this.monitorSubscriptions.delete(subId);
      }
      return;
    }
    this.monitorSubscriptions.clear();
  }

  trackDiffPlan(planId: string): void {
    if (!planId) return;
    if (this.completedDiffPlanIds.delete(planId)) return;
    this.diffPlanIds.add(planId);
  }

  untrackDiffPlan(planId: string): void {
    if (!planId) return;
    this.diffPlanIds.delete(planId);
  }

  trackSearch(searchId: string): void {
    if (!searchId) return;
    if (this.completedSearchIds.delete(searchId)) return;
    this.searchIds.add(searchId);
  }

  untrackSearch(searchId: string): void {
    if (!searchId) return;
    this.searchIds.delete(searchId);
  }

  onCoreEvent(event: Pick<CoreEvent, 'topic' | 'sessionId' | 'data'>): void {
    const data = isRecord(event.data) ? event.data : undefined;
    if (event.topic === 'db.diff.done') {
      const planId = typeof data?.planId === 'string' ? data.planId : '';
      if (planId && !this.diffPlanIds.delete(planId)) {
        rememberCompleted(this.completedDiffPlanIds, planId);
      }
      return;
    }
    if (event.topic === 'db.search.done') {
      const searchId = typeof data?.searchId === 'string' ? data.searchId : '';
      if (searchId && !this.searchIds.delete(searchId)) {
        rememberCompleted(this.completedSearchIds, searchId);
      }
      return;
    }
    if (event.topic === 'db.session.state' && data?.state === 'closed') {
      const sessionId = typeof data.sessionId === 'string' ? data.sessionId : event.sessionId;
      if (typeof sessionId === 'string' && sessionId.length > 0) {
        for (const [subId, sessId] of this.monitorSubscriptions) {
          if (sessId === sessionId) this.monitorSubscriptions.delete(subId);
        }
      }
    }
  }

  drain(): DrainedDbActivities {
    const monitorSubscriptionIds = Array.from(this.monitorSubscriptions.keys());
    const diffPlanIds = Array.from(this.diffPlanIds);
    const searchIds = Array.from(this.searchIds);
    this.monitorSubscriptions.clear();
    this.diffPlanIds.clear();
    this.searchIds.clear();
    this.completedDiffPlanIds.clear();
    this.completedSearchIds.clear();
    return { monitorSubscriptionIds, diffPlanIds, searchIds };
  }
}

export async function cleanupOrphanDbActivities(
  core: CoreLifecycleClient,
  activities: OrphanDbActivities,
  shouldStop: () => boolean,
): Promise<void> {
  if (shouldStop() || !core.status.ready) return;
  try {
    const tasks: Array<() => Promise<unknown>> = [];
    const seenMonitor = new Set<string>();
    for (const subscriptionId of activities.monitorSubscriptionIds) {
      if (typeof subscriptionId === 'string' && subscriptionId.length > 0 && !seenMonitor.has(subscriptionId)) {
        seenMonitor.add(subscriptionId);
        tasks.push(() => core.call('db.monitor.unsubscribe', { subscriptionId }, 2000));
      }
    }
    const seenDiff = new Set<string>();
    for (const planId of activities.diffPlanIds) {
      if (typeof planId === 'string' && planId.length > 0 && !seenDiff.has(planId)) {
        seenDiff.add(planId);
        tasks.push(() => core.call('db.diff.cancel', { planId }, 2000));
      }
    }
    const seenSearch = new Set<string>();
    for (const searchId of activities.searchIds) {
      if (typeof searchId === 'string' && searchId.length > 0 && !seenSearch.has(searchId)) {
        seenSearch.add(searchId);
        tasks.push(() => core.call('db.search.cancel', { searchId }, 2000));
      }
    }
    if (tasks.length === 0) return;
    const concurrency = 4;
    for (let i = 0; i < tasks.length; i += concurrency) {
      if (shouldStop() || !core.status.ready) return;
      const batch = tasks.slice(i, i + concurrency);
      await Promise.allSettled(batch.map(run => run().catch(() => undefined)));
    }
  } catch {
    // Best-effort orphan DB monitor/diff/search cleanup must never block navigation or shutdown.
  }
}
