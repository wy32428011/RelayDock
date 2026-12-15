import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft, ArrowRight, Check, Code2, Copy, Download, RefreshCw,
  RotateCcw, Send, Square, Trash2, Upload, X,
} from 'lucide-react';
import { activeStates } from '@relaydock/protocol';
import type {
  Bridge, Host, ImageBuildPreview, ImageBuildSpec, ImageTask,
  ImageTaskKind, TaskLog, TaskState,
} from '@relaydock/protocol';
import { requestKey } from '../core';
import { redactExport } from './text';
import {
  Button, Card, DetailList, Empty, Field, Notice, canConnect, exportText,
  faultText, formatBytes, formatDate, remoteTarget, requireOk, useAction,
  useConfirmation, useLocalQuery,
} from './ui';
import {
  formatProxySummary, formatRegistryMirrorSummary, imageStateLabels,
  isLinuxOS, normalizeArch, sanitizeImageSpec, stageText,
} from './image-meta';

const PAGE = 15;
const MAX_LOCAL_LOGS = 1000;

function StateChip({ state }: { state: TaskState }) {
  const tone = state === 'succeeded' ? 'good'
    : state === 'failed' ? 'error'
    : state === 'succeeded_with_warning' || state === 'interrupted' || state === 'cancelling' ? 'warning'
    : activeStates.includes(state) ? 'accent' : '';
  return <span className={`rd-w-chip${tone ? ` rd-w-chip--${tone}` : ''}`}>{imageStateLabels[state]}</span>;
}

export interface ImageTasksPanelProps {
  api: Bridge;
  hosts: Host[];
  liveTasks: Map<string, ImageTask>;
  focusedTaskId: string | undefined;
  onFocusTask: (taskId: string | undefined) => void;
  onReuseSpec: (spec: ImageBuildSpec) => void;
  onOpenDeploy?: () => void;
  refreshSignal: number;
}

export function ImageTasksPanel({
  api, hosts, liveTasks, focusedTaskId, onFocusTask, onReuseSpec, onOpenDeploy, refreshSignal,
}: ImageTasksPanelProps) {
  const [page, setPage] = useState(0);
  const [kindFilter, setKindFilter] = useState<ImageTaskKind | ''>('');
  const [stateFilter, setStateFilter] = useState<TaskState | ''>('');
  const [deployTarget, setDeployTarget] = useState<{ task?: ImageTask; archive?: { token: string; name: string } }>();
  const [snippetTask, setSnippetTask] = useState<ImageTask>();
  const action = useAction();

  const load = useCallback(() => api.call('image.task.list', {
    limit: PAGE + 1,
    offset: page * PAGE,
    ...(kindFilter ? { kind: kindFilter } : {}),
    ...(stateFilter ? { state: stateFilter } : {}),
  }), [api, page, kindFilter, stateFilter]);
  const query = useLocalQuery(load);

  useEffect(() => {
    if (refreshSignal > 0) query.refresh();
  }, [query.refresh, refreshSignal]);

  const hostNames = useMemo(() => new Map(hosts.map(h => [h.id, h.name || h.address])), [hosts]);
  const rows = useMemo(() => {
    return (query.data ?? []).slice(0, PAGE).map(task => {
      const fresh = liveTasks.get(task.id);
      return fresh && fresh.seq >= task.seq ? fresh : task;
    });
  }, [liveTasks, query.data]);

  const focusedTask = useMemo(() => {
    if (!focusedTaskId) return undefined;
    return liveTasks.get(focusedTaskId) ?? rows.find(t => t.id === focusedTaskId);
  }, [focusedTaskId, liveTasks, rows]);

  function pickArchiveForDeploy() {
    void action.run(async current => {
      const picked = await api.call('dialog.pick', { purpose: 'imageArchive' });
      if (picked && current()) setDeployTarget({ archive: picked });
    });
  }

  return <div className="rd-w-stack">
    <Card
      title="构建与分发任务"
      subtitle="查看本地打包与远端 docker load 历史，支持增量实时日志、架构核验、一键分发与参数复用。"
      actions={<>
        <Button variant="primary" disabled={action.busy} onClick={pickArchiveForDeploy}>
          <Upload aria-hidden="true" size={15} />选择本地镜像包分发
        </Button>
        <Button disabled={query.pending} onClick={query.refresh}>
          <RefreshCw aria-hidden="true" size={15} />刷新
        </Button>
      </>}
    >
      <div className="rd-w-form-grid">
        <Field label="任务类型">
          <select aria-label="任务类型" value={kindFilter} onChange={e => { setKindFilter(e.target.value as ImageTaskKind | ''); setPage(0); }}>
            <option value="">全部任务</option>
            <option value="build">镜像构建</option>
            <option value="deploy">远端分发</option>
          </select>
        </Field>
        <Field label="任务状态">
          <select aria-label="任务状态" value={stateFilter} onChange={e => { setStateFilter(e.target.value as TaskState | ''); setPage(0); }}>
            <option value="">所有状态</option>
            {Object.entries(imageStateLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          </select>
        </Field>
      </div>
      <Notice value={action.notice} />
      <Notice value={query.error ? { tone: 'error', text: query.error } : undefined} />
      {query.pending ? <p className="rd-w-subtle" role="status">正在读取镜像任务列表…</p> : rows.length ? (
        <div className="rd-w-table-wrap">
          <table className="rd-w-table">
            <caption className="rd-w-sr">镜像打包与分发任务列表</caption>
            <thead>
              <tr>
                <th scope="col">镜像 / 来源</th>
                <th scope="col">类型与目标</th>
                <th scope="col">架构</th>
                <th scope="col">状态</th>
                <th scope="col">体积</th>
                <th scope="col">时间</th>
                <th scope="col">操作</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(task => (
                <tr key={task.id} className={focusedTaskId === task.id ? 'rd-w-row-selected' : undefined}>
                  <th scope="row">
                    <div><code>{task.imageRef || task.outputName || task.sourceName}</code></div>
                    {task.outputName && <small className="rd-w-subtle">{task.outputName}</small>}
                  </th>
                  <td>
                    <span className="rd-w-chip">{task.kind === 'build' ? '构建导出' : '远端分发'}</span>{' '}
                    <small className="rd-w-subtle">
                      {task.hostId ? (hostNames.get(task.hostId) ?? task.hostId) : '本机 Docker'}
                    </small>
                  </td>
                  <td><code>linux/{task.targetArch}</code></td>
                  <td><StateChip state={task.state} /></td>
                  <td>{task.outputBytes ? formatBytes(task.outputBytes) : '—'}</td>
                  <td>{formatDate(task.updatedAt)}</td>
                  <td>
                    <div className="rd-w-actions">
                      <Button variant="text" onClick={() => onFocusTask(task.id)}>日志</Button>
                      {task.kind === 'build' && task.state === 'succeeded' && (
                        <Button variant="text" onClick={() => setDeployTarget({ task })}>
                          <Send aria-hidden="true" size={14} />分发
                        </Button>
                      )}
                      {task.spec && (
                        <Button variant="text" onClick={() => setSnippetTask(task)}>
                          <Code2 aria-hidden="true" size={14} />部署配置
                        </Button>
                      )}
                      {task.spec && (
                        <Button variant="text" onClick={() => onReuseSpec(task.spec!)}>
                          <RotateCcw aria-hidden="true" size={14} />复用
                        </Button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <Empty title="暂无镜像构建或分发记录" description="在「打包构建」中导出镜像包，或点击右上角选择本地已有镜像包进行远端分发。" />
      )}
      <nav className="rd-w-page-nav" aria-label="任务分页">
        <Button disabled={!page || query.pending} onClick={() => setPage(p => Math.max(0, p - 1))}>
          <ArrowLeft aria-hidden="true" size={15} />上一页
        </Button>
        <span>第 {page + 1} 页</span>
        <Button disabled={(query.data?.length ?? 0) <= PAGE || query.pending} onClick={() => setPage(p => p + 1)}>
          下一页<ArrowRight aria-hidden="true" size={15} />
        </Button>
      </nav>
    </Card>

    {focusedTaskId && (
      <ImageTaskDetail
        key={focusedTaskId}
        api={api}
        taskId={focusedTaskId}
        initialTask={focusedTask}
        hostNames={hostNames}
        onClose={() => onFocusTask(undefined)}
        onOpenDeployDialog={task => setDeployTarget({ task })}
        onOpenSnippets={task => setSnippetTask(task)}
        onChanged={query.refresh}
      />
    )}

    {deployTarget && (
      <RemoteDeployDialog
        api={api}
        hosts={hosts}
        target={deployTarget}
        onDismiss={() => setDeployTarget(undefined)}
        onSubmitted={(firstTaskId, count) => {
          setDeployTarget(undefined);
          action.setNotice({ tone: 'success', text: `已提交 ${count} 项远端分发任务（SFTP 上传 + docker load + 独立复查）。` });
          query.refresh();
          onFocusTask(firstTaskId);
        }}
      />
    )}

    {snippetTask && snippetTask.spec && (
      <DeploySnippetsDialog
        api={api}
        task={snippetTask}
        onDismiss={() => setSnippetTask(undefined)}
        onOpenDeploy={onOpenDeploy}
      />
    )}
  </div>;
}

function ImageTaskDetail({
  api, taskId, initialTask, hostNames, onClose, onOpenDeployDialog, onOpenSnippets, onChanged,
}: {
  api: Bridge;
  taskId: string;
  initialTask?: ImageTask;
  hostNames: Map<string, string>;
  onClose: () => void;
  onOpenDeployDialog: (task: ImageTask) => void;
  onOpenSnippets: (task: ImageTask) => void;
  onChanged: () => void;
}) {
  const [task, setTask] = useState<ImageTask | undefined>(initialTask);
  const [logs, setLogs] = useState<TaskLog[]>([]);
  const [incomplete, setIncomplete] = useState(false);
  const [following, setFollowing] = useState(true);
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [copiedSha, setCopiedSha] = useState(false);
  const tailSeq = useRef(0);
  const logRef = useRef<HTMLPreElement>(null);
  const action = useAction();
  const { confirm, dialog } = useConfirmation();

  useEffect(() => {
    tailSeq.current = 0;
    setLogs([]);
    setIncomplete(false);
  }, [taskId, revision]);

  useEffect(() => {
    let live = true;
    let inFlight = false;
    let queued = false;
    let timer: number | undefined;

    function schedule() {
      if (inFlight) { queued = true; return; }
      if (timer !== undefined || !live) return;
      timer = window.setTimeout(() => { timer = undefined; void pull(); }, 180);
    }

    async function pull() {
      if (!live) return;
      inFlight = true;
      try {
        const data = await api.call('image.task.get', { taskId, ...(tailSeq.current > 0 ? { afterSeq: tailSeq.current } : {}) });
        if (!live) return;
        setTask(prev => (!prev || data.task.seq >= prev.seq) ? data.task : prev);
        setError('');
        const nextTail = Math.max(tailSeq.current, data.task.seq, ...data.logs.map(l => l.seq));
        tailSeq.current = nextTail;
        if (data.truncated) setIncomplete(true);
        if (data.logs.length) {
          setLogs(prev => {
            const seen = new Set(prev.map(l => l.seq));
            const merged = [...prev, ...data.logs.filter(l => !seen.has(l.seq))].sort((a, b) => a.seq - b.seq);
            return merged.slice(-MAX_LOCAL_LOGS);
          });
        }
      } catch (err) {
        if (live) setError(faultText(err));
      } finally {
        inFlight = false;
        if (live && queued) { queued = false; schedule(); }
      }
    }

    const off = api.subscribe(event => {
      if (event.taskId === taskId && event.topic.startsWith('image.task.')) schedule();
    });
    void pull();
    return () => { live = false; off(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [api, revision, taskId]);

  useLayoutEffect(() => {
    const el = logRef.current;
    if (following && el) el.scrollTop = el.scrollHeight;
  }, [following, logs]);

  const active = Boolean(task && activeStates.includes(task.state));

  function cancelTask() {
    confirm({
      title: '确认取消当前镜像任务？',
      description: '将终止本机或远端构建/上传进程，并清理隔离临时目录。',
      acceptLabel: '确认取消任务',
      danger: true,
      perform: () => {
        void action.run(async current => {
          requireOk(await api.call('image.task.cancel', { taskId }), '核心未确认取消请求。');
          if (!current()) return;
          action.setNotice({ tone: 'info', text: '已提交取消请求，等待核心回收资源。' });
          setRevision(r => r + 1);
          onChanged();
        });
      },
    });
  }

  function exportLogs() {
    if (!task) return;
    const header = `RelayDock · 镜像任务日志\n任务 ID: ${task.id}\n镜像: ${task.imageRef} (linux/${task.targetArch})\n状态: ${imageStateLabels[task.state]} · ${task.message}\nSHA-256: ${task.outputSha256 || '—'}\n\n`;
    const body = logs.map(l => `${formatDate(l.at)}  ${l.text}`).join('\n');
    const clean = redactExport(header + body + '\n');
    void action.run(async current => {
      if (await exportText(api, clean, current) && current()) {
        action.setNotice({ tone: 'success', text: '已导出脱敏后的镜像任务日志。' });
      }
    });
  }

  function clearLogs() {
    if (!task || active) return;
    confirm({
      title: '清空该任务的本地日志？',
      description: '不会删除任务记录或已导出的镜像包文件，但本地日志清除后不可恢复。',
      acceptLabel: '清空日志',
      danger: true,
      perform: () => {
        void action.run(async current => {
          requireOk(await api.call('image.task.clearLogs', { taskId }), '核心未确认日志已清空。');
          if (!current()) return;
          setRevision(r => r + 1);
          action.setNotice({ tone: 'success', text: '已清空本地任务日志。' });
        });
      },
    });
  }

  return <Card
    title={task ? `${task.kind === 'build' ? '构建任务' : '分发任务'} · ${task.imageRef}` : '任务详情'}
    subtitle="实时日志与产物校验信息均持久化保存在本机数据库。"
    actions={<>
      {task?.kind === 'build' && task.state === 'succeeded' && (
        <Button variant="primary" onClick={() => onOpenDeployDialog(task)}>
          <Send aria-hidden="true" size={15} />一键分发到远端主机
        </Button>
      )}
      {task?.spec && (
        <Button onClick={() => onOpenSnippets(task)}>
          <Code2 aria-hidden="true" size={15} />docker run / Compose
        </Button>
      )}
      {active && task?.state !== 'cancelling' && (
        <Button variant="danger" disabled={action.busy} onClick={cancelTask}>
          <Square aria-hidden="true" size={14} />请求取消
        </Button>
      )}
      <Button disabled={!task || action.busy} onClick={exportLogs}>
        <Download aria-hidden="true" size={15} />导出日志
      </Button>
      <Button aria-label="关闭任务详情" onClick={onClose}><X aria-hidden="true" size={16} /></Button>
    </>}
  >
    {error && <Notice value={{ tone: 'error', text: error }} />}
    <Notice value={action.notice} />
    {task && <>
      <div className="rd-w-progress">
        <div className="rd-w-toolbar">
          <span><StateChip state={task.state} /> {stageText(task.stage)} · {task.message}</span>
          <span>{Math.round(task.percent)}%</span>
        </div>
        <progress max={100} value={Math.min(100, Math.max(0, Math.round(task.percent)))} aria-label="镜像任务进度" />
      </div>
      <DetailList items={[
        ['任务 ID', <code>{task.id}</code>],
        ['镜像与架构', <><code>{task.imageRef}</code> · <code>linux/{task.targetArch}</code></>],
        ['执行节点', task.hostId ? (hostNames.get(task.hostId) ?? task.hostId) : '本机 Docker 引擎'],
        ...(task.spec?.proxy && task.spec.proxy.mode !== 'none'
          ? [['网络代理', formatProxySummary(task.spec.proxy)] as const]
          : []),
        ...(task.spec?.registryMirror?.trim()
          ? [['镜像加速源', <code>{formatRegistryMirrorSummary(task.spec.registryMirror)}</code>] as const]
          : []),
        ...(task.outputName ? [['镜像包文件', <><code>{task.outputName}</code>{task.outputBytes ? `（${formatBytes(task.outputBytes)}）` : ''}</>] as const] : []),
        ...(task.outputSha256 ? [['SHA-256 校验', (
          <div className="rd-w-actions">
            <code>{task.outputSha256}</code>
            <Button variant="text" onClick={() => {
              if (navigator.clipboard?.writeText) {
                void navigator.clipboard.writeText(task.outputSha256!);
                setCopiedSha(true);
                window.setTimeout(() => setCopiedSha(false), 1600);
              }
            }}>
              {copiedSha ? <Check aria-hidden="true" size={14} /> : <Copy aria-hidden="true" size={14} />}
              {copiedSha ? '已复制' : '复制'}
            </Button>
          </div>
        )] as const] : []),
        ...(task.imageId ? [['Image ID', <code>{task.imageId}</code>] as const] : []),
        ['更新时间', formatDate(task.updatedAt)],
      ]} />
    </>}
    <div className="rd-w-toolbar">
      <strong>实时任务日志</strong>
      <div className="rd-w-actions">
        <label className="rd-w-check">
          <input type="checkbox" checked={following} onChange={e => setFollowing(e.target.checked)} />跟随末尾
        </label>
        <Button variant="danger" disabled={active || !logs.length || action.busy} onClick={clearLogs}>
          <Trash2 aria-hidden="true" size={15} />清空日志
        </Button>
      </div>
    </div>
    {incomplete && <p className="rd-w-subtle">部分较早日志已截断，仅展示当前可读取区间。</p>}
    <pre
      ref={logRef}
      className="rd-w-log"
      tabIndex={0}
      aria-label="镜像任务日志正文"
      onScroll={() => {
        const el = logRef.current;
        if (el && following && el.scrollHeight - el.clientHeight - el.scrollTop > 24) setFollowing(false);
      }}
    >
      {logs.length ? logs.map(l => `${formatDate(l.at)}  ${l.text}`).join('\n') : '暂无日志输出…'}
    </pre>
    {dialog}
  </Card>;
}

function RemoteDeployDialog({
  api, hosts, target, onDismiss, onSubmitted,
}: {
  api: Bridge;
  hosts: Host[];
  target: { task?: ImageTask; archive?: { token: string; name: string } };
  onDismiss: () => void;
  onSubmitted: (firstTaskId: string, count: number) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const action = useAction();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.showModal();
    return () => { if (el.open) el.close(); };
  }, []);

  const expectedArch = target.task?.targetArch;
  const hostRows = useMemo(() => {
    return hosts.map(host => {
      const arch = normalizeArch(host.arch);
      let disabledReason = '';
      if (!canConnect(host)) disabledReason = '尚未测试连接或缺少凭据';
      else if (!isLinuxOS(host.os)) disabledReason = '仅支持 Linux Docker 主机';
      else if (!arch) disabledReason = 'CPU 架构未知，请先测试连接';
      else if (expectedArch && arch !== expectedArch) disabledReason = `架构不匹配（镜像 linux/${expectedArch} ≠ 主机 linux/${arch}）`;
      return { host, arch, disabledReason };
    });
  }, [expectedArch, hosts]);

  // Single archiveToken can only be consumed once, so archive file mode allows selecting 1 host.
  const singleHostOnly = Boolean(target.archive);

  function toggleHost(hostId: string) {
    if (singleHostOnly) {
      setSelectedIds([hostId]);
      return;
    }
    setSelectedIds(prev => prev.includes(hostId) ? prev.filter(id => id !== hostId) : [...prev, hostId]);
  }

  function submit() {
    if (!selectedIds.length) return;
    void action.run(async current => {
      const created: string[] = [];
      for (const hostId of selectedIds) {
        const res = await api.call('image.deploy', {
          requestKey: requestKey(),
          hostId,
          ...(target.task ? { taskId: target.task.id } : { archiveToken: target.archive!.token }),
          confirmed: true,
        });
        created.push(res.taskId);
      }
      if (current() && created.length) onSubmitted(created[0], created.length);
    });
  }

  return <dialog ref={ref} className="rd-w-dialog" aria-label="分发镜像包到远端主机" onCancel={e => { e.preventDefault(); onDismiss(); }}>
    <div className="rd-w-dialog-header">
      <span className="rd-w-glyph"><Send aria-hidden="true" size={20} /></span>
      <div>
        <h3>一键分发到远端主机</h3>
        <p>通过 SFTP 流式上传镜像包并校验 SHA-256，在远端执行 <code>docker load -i</code> 并独立复查镜像架构。</p>
      </div>
      <Button variant="text" aria-label="关闭分发窗口" onClick={onDismiss}><X aria-hidden="true" size={18} /></Button>
    </div>

    <DetailList items={[
      ['镜像来源', target.task ? <code>{target.task.imageRef}</code> : <code>{target.archive?.name}</code>],
      ...(target.task ? [
        ['镜像架构', <code>linux/{target.task.targetArch}</code>] as const,
        ['文件校验', <code>{target.task.outputSha256?.slice(0, 16)}…</code>] as const,
      ] : []),
    ]} />

    <Notice value={action.notice} />

    {hostRows.length ? (
      <div className="rd-w-choice-list" role="group" aria-label="选择目标主机">
        {hostRows.map(({ host, arch, disabledReason }) => {
          const checked = selectedIds.includes(host.id);
          return <label key={host.id} className={`rd-w-subcard rd-img-host-row${disabledReason ? ' is-disabled' : ''}`}>
            <input
              type={singleHostOnly ? 'radio' : 'checkbox'}
              name="deploy-host"
              disabled={Boolean(disabledReason) || action.busy}
              checked={checked}
              onChange={() => toggleHost(host.id)}
            />
            <span className="rd-img-host-meta">
              <strong>{remoteTarget(host)}</strong>
              <small className="rd-w-subtle">
                {disabledReason || `${host.os} ${host.osVersion} · linux/${arch}（架构匹配）`}
              </small>
            </span>
          </label>;
        })}
      </div>
    ) : (
      <Empty title="主机库为空" description="请先在左侧添加并验证远端 Linux 主机。" />
    )}

    <footer className="rd-w-actions rd-w-dialog-footer">
      <Button disabled={action.busy} onClick={onDismiss}>取消</Button>
      <Button variant="primary" disabled={action.busy || !selectedIds.length} onClick={submit}>
        <Send aria-hidden="true" size={15} />确认上传并导入（{selectedIds.length} 台）
      </Button>
    </footer>
  </dialog>;
}

function DeploySnippetsDialog({
  api, task, onDismiss, onOpenDeploy,
}: {
  api: Bridge;
  task: ImageTask;
  onDismiss: () => void;
  onOpenDeploy?: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [preview, setPreview] = useState<ImageBuildPreview>();
  const [appName, setAppName] = useState('');
  const [savedName, setSavedName] = useState('');
  const [copied, setCopied] = useState('');
  const action = useAction();

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.showModal();
    return () => { if (el.open) el.close(); };
  }, []);

  useEffect(() => {
    if (!task.spec) return;
    let live = true;
    void api.call('image.preview', { spec: sanitizeImageSpec(task.spec, { dropInvalidNetwork: true }) })
      .then(res => {
        if (!live) return;
        setPreview(res);
        setAppName(res.customAppDraft.name);
      })
      .catch(err => {
        if (live) action.setNotice({ tone: 'error', text: faultText(err) });
      });
    return () => { live = false; };
  }, [api, task.spec]);

  function copy(key: string, text: string) {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopied(key);
      window.setTimeout(() => setCopied(old => old === key ? '' : old), 1600);
    });
  }

  function exportYaml() {
    if (!preview) return;
    void action.run(async current => {
      if (await exportText(api, preview.dockerCompose, current) && current()) {
        action.setNotice({ tone: 'success', text: '已导出 docker-compose.yml。' });
      }
    });
  }

  function saveCustom() {
    if (!preview || !appName.trim()) return;
    void action.run(async current => {
      const saved = await api.call('custom.save', { ...preview.customAppDraft, name: appName.trim() });
      if (!current()) return;
      setSavedName(saved.name);
      action.setNotice({ tone: 'success', text: `已保存到「自定义部署」：${saved.name}（未触发远端执行）。` });
    });
  }

  return <dialog ref={ref} className="rd-w-dialog rd-img-snippet-dialog" aria-label="部署配置与自定义部署联动" onCancel={e => { e.preventDefault(); onDismiss(); }}>
    <div className="rd-w-dialog-header">
      <span className="rd-w-glyph"><Code2 aria-hidden="true" size={20} /></span>
      <div>
        <h3>容器部署参考（{task.imageRef}）</h3>
        <p>可复制 <code>docker run</code> / <code>docker-compose.yml</code>，或一键保存为「自定义部署」应用定义。</p>
      </div>
      <Button variant="text" aria-label="关闭部署配置" onClick={onDismiss}><X aria-hidden="true" size={18} /></Button>
    </div>

    <Notice value={action.notice} />

    {preview && <div className="rd-w-stack">
      <DetailList items={[
        ['docker run', <code>{preview.dockerRun}</code>],
        ['停止命令', <code>{preview.dockerStop}</code>],
        ['状态命令', <code>{preview.dockerStatus}</code>],
      ]} />
      <pre className="rd-w-log">{preview.dockerCompose}</pre>
      <div className="rd-w-actions">
        <Button onClick={() => copy('run', preview.dockerRun)}>
          {copied === 'run' ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
          {copied === 'run' ? '已复制 docker run' : '复制 docker run'}
        </Button>
        <Button onClick={() => copy('compose', preview.dockerCompose)}>
          {copied === 'compose' ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
          {copied === 'compose' ? '已复制 Compose' : '复制 docker-compose.yml'}
        </Button>
        <Button onClick={exportYaml}><Download aria-hidden="true" size={15} />导出 YAML</Button>
      </div>
      <section className="rd-w-subcard rd-w-command-row">
        <Field label="自定义部署应用名称" hint="将写入本地「自定义部署」列表，支持后续一键启动/停止/查看状态。">
          <input value={appName} onChange={e => setAppName(e.target.value)} maxLength={256} />
        </Field>
        <Button variant="primary" disabled={action.busy || !appName.trim()} onClick={saveCustom}>一键填入自定义部署</Button>
      </section>
      {savedName && onOpenDeploy && (
        <div className="rd-w-actions">
          <Button variant="text" onClick={() => { onDismiss(); onOpenDeploy(); }}>前往「自定义部署」查看 {savedName} →</Button>
        </div>
      )}
    </div>}

    <footer className="rd-w-actions rd-w-dialog-footer">
      <Button onClick={onDismiss}>关闭</Button>
    </footer>
  </dialog>;
}
