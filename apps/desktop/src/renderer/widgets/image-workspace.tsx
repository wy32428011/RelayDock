import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bookmark, Clock3, Hammer, Package, RefreshCw, RotateCcw, Trash2 } from 'lucide-react';
import { activeStates } from '@relaydock/protocol';
import type {
  Bridge, CoreEvent, Host, ImageBuildProfile, ImageBuildSpec,
  ImageSourceInspection, ImageTask,
} from '@relaydock/protocol';
import {
  Button, Card, Empty, Notice, PaneHeading, formatDate, requireOk,
  useAction, useConfirmation, useLocalQuery,
} from './ui';
import { defaultSpec, normalizeImageSpec, projectKindLabels } from './image-meta';
import { ImageSpecForm } from './image-spec-form';
import { ImageTasksPanel } from './image-tasks-panel';

type ImageTab = 'build' | 'tasks' | 'profiles';
type SourceGrant = { token: string; name: string; isDirectory: boolean };

function taskFromEvent(event: CoreEvent): ImageTask | undefined {
  if (event.topic !== 'image.task.state' && event.topic !== 'image.task.progress') return undefined;
  const data = event.data as Partial<ImageTask> | null;
  if (!data || typeof data !== 'object' || typeof data.id !== 'string' || typeof data.seq !== 'number' || typeof data.state !== 'string') {
    return undefined;
  }
  return data as ImageTask;
}

export function ImageWorkspace({
  api, hosts, onOpenDeploy,
}: {
  api: Bridge;
  hosts: Host[];
  onOpenDeploy?: () => void;
}) {
  const [tab, setTab] = useState<ImageTab>('build');
  const [spec, setSpec] = useState<ImageBuildSpec>(() => defaultSpec());
  const [specResetKey, setSpecResetKey] = useState(0);
  const [source, setSource] = useState<SourceGrant>();
  const [inspection, setInspection] = useState<ImageSourceInspection>();
  const [focusedTaskId, setFocusedTaskId] = useState<string>();
  const [liveTasks, setLiveTasks] = useState<Map<string, ImageTask>>(() => new Map());
  const [taskRefreshSignal, setTaskRefreshSignal] = useState(0);
  const [feedback, setFeedback] = useState('');
  const action = useAction();
  const { confirm, dialog } = useConfirmation();

  const loadProfiles = useCallback(() => api.call('image.profile.list', {}), [api]);
  const profilesQuery = useLocalQuery(loadProfiles);

  // Hydrate active tasks once on mount and track live image.task.* events.
  useEffect(() => {
    let live = true;
    void api.call('image.task.list', { limit: 30 }).then(items => {
      if (!live) return;
      setLiveTasks(new Map(items.map(t => [t.id, t])));
    }).catch(() => { /* Handled when opening the tasks tab. */ });

    const off = api.subscribe(event => {
      const task = taskFromEvent(event);
      if (!task) return;
      setLiveTasks(prev => {
        const existing = prev.get(task.id);
        if (existing && task.seq < existing.seq) return prev;
        const next = new Map(prev);
        next.set(task.id, task);
        return next;
      });
      if (event.topic === 'image.task.state') {
        setTaskRefreshSignal(n => n + 1);
      }
    });
    return () => { live = false; off(); };
  }, [api]);

  const activeCount = useMemo(
    () => Array.from(liveTasks.values()).filter(t => activeStates.includes(t.state)).length,
    [liveTasks],
  );

  function applyReusableSpec(nextSpec: ImageBuildSpec, label: string) {
    setSpec(normalizeImageSpec(nextSpec));
    setSpecResetKey(n => n + 1);
    setTab('build');
    const proxyHint = nextSpec.proxy?.mode === 'custom' ? '（自定义代理密码需按需重新填写）' : '';
    setFeedback(`已载入「${label}」的构建参数${proxyHint}；请重新选择本机应用文件或项目目录后打包。`);
  }

  function removeProfile(profile: ImageBuildProfile) {
    confirm({
      title: '删除本地镜像构建方案？',
      description: '仅删除本机保存的参数模板，不影响已导出的镜像包或远端服务器。',
      acceptLabel: '删除方案',
      danger: true,
      info: [['方案名称', profile.name], ['镜像名', <code>{profile.spec.imageName}:{profile.spec.imageTag}</code>]],
      perform: () => {
        void action.run(async current => {
          requireOk(await api.call('image.profile.delete', { id: profile.id }), '核心未确认方案已删除。');
          if (!current()) return;
          profilesQuery.refresh();
          action.setNotice({ tone: 'success', text: `已删除构建方案「${profile.name}」。` });
        });
      },
    });
  }

  return <>
    <PaneHeading
      title="镜像打包"
      description="将本地 .jar、.war、.go、后端或前端项目构建为标准 Docker 镜像包（.tar / .tar.gz），支持本机/远端双引擎、多架构校验、一键分发与自定义部署联动。"
      icon={<Package size={25} />}
    />

    <div className="rd-w-actions" role="tablist" aria-label="镜像打包功能切换">
      <Button role="tab" aria-selected={tab === 'build'} aria-pressed={tab === 'build'} onClick={() => setTab('build')}>
        <Hammer aria-hidden="true" size={16} />打包构建
      </Button>
      <Button role="tab" aria-selected={tab === 'tasks'} aria-pressed={tab === 'tasks'} onClick={() => setTab('tasks')}>
        <Clock3 aria-hidden="true" size={16} />
        <span>任务与分发</span>
        {activeCount > 0 && <span className="rd-w-chip rd-w-chip--accent">{activeCount}</span>}
      </Button>
      <Button role="tab" aria-selected={tab === 'profiles'} aria-pressed={tab === 'profiles'} onClick={() => setTab('profiles')}>
        <Bookmark aria-hidden="true" size={16} />
        <span>已保存方案</span>
        {!!profilesQuery.data?.length && <span className="rd-w-chip">{profilesQuery.data.length}</span>}
      </Button>
    </div>

    {feedback && (
      <Notice value={{ tone: 'info', text: feedback }} />
    )}

    {tab === 'build' && (
      <ImageSpecForm
        api={api}
        hosts={hosts}
        spec={spec}
        specResetKey={specResetKey}
        onChangeSpec={next => { setSpec(next); setFeedback(''); }}
        source={source}
        inspection={inspection}
        onSourceSelected={(src, info) => { setSource(src); setInspection(info); setFeedback(''); }}
        onTaskSubmitted={taskId => {
          setSource(undefined);
          setFocusedTaskId(taskId);
          setTaskRefreshSignal(n => n + 1);
          setTab('tasks');
          setFeedback('已提交 Docker 镜像打包任务，下方实时显示构建与导出日志。');
        }}
        onProfileSaved={profilesQuery.refresh}
        onOpenDeploy={onOpenDeploy}
      />
    )}

    {tab === 'tasks' && (
      <ImageTasksPanel
        api={api}
        hosts={hosts}
        liveTasks={liveTasks}
        focusedTaskId={focusedTaskId}
        onFocusTask={setFocusedTaskId}
        onReuseSpec={reused => applyReusableSpec(reused, `${reused.imageName}:${reused.imageTag}`)}
        onOpenDeploy={onOpenDeploy}
        refreshSignal={taskRefreshSignal}
      />
    )}

    {tab === 'profiles' && (
      <Card
        title="已保存构建方案"
        subtitle="方案仅保存镜像参数与项目类型模板，不保存本机绝对路径或敏感凭据。"
        actions={<Button disabled={profilesQuery.pending} onClick={profilesQuery.refresh}><RefreshCw aria-hidden="true" size={15} />刷新</Button>}
      >
        <Notice value={action.notice} />
        <Notice value={profilesQuery.error ? { tone: 'error', text: profilesQuery.error } : undefined} />
        {profilesQuery.pending ? (
          <p className="rd-w-subtle" role="status">正在读取已保存方案…</p>
        ) : profilesQuery.data?.length ? (
          <div className="rd-w-table-wrap">
            <table className="rd-w-table">
              <caption className="rd-w-sr">已保存镜像构建方案</caption>
              <thead>
                <tr>
                  <th scope="col">方案名称</th>
                  <th scope="col">项目类型</th>
                  <th scope="col">镜像与架构</th>
                  <th scope="col">最近来源名</th>
                  <th scope="col">更新时间</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {profilesQuery.data.map(profile => (
                  <tr key={profile.id}>
                    <th scope="row">
                      <div>{profile.name}</div>
                      {profile.description && <small className="rd-w-subtle">{profile.description}</small>}
                      {(profile.spec.proxy && profile.spec.proxy.mode !== 'none' || profile.spec.registryMirror?.trim()) && (
                        <div className="rd-w-actions">
                          {profile.spec.proxy?.mode === 'system' && <span className="rd-w-chip">系统代理</span>}
                          {profile.spec.proxy?.mode === 'custom' && <span className="rd-w-chip">自定义代理</span>}
                          {profile.spec.registryMirror?.trim() && <span className="rd-w-chip">镜像加速</span>}
                        </div>
                      )}
                    </th>
                    <td>{projectKindLabels[profile.spec.projectKind]}</td>
                    <td><code>{profile.spec.imageName}:{profile.spec.imageTag}</code> · <code>linux/{profile.spec.targetArch}</code></td>
                    <td>{profile.lastSourceName || '—'}</td>
                    <td>{formatDate(profile.updatedAt)}</td>
                    <td>
                      <div className="rd-w-actions">
                        <Button variant="primary" onClick={() => applyReusableSpec(profile.spec, profile.name)}>
                          <RotateCcw aria-hidden="true" size={14} />载入参数
                        </Button>
                        <Button variant="danger" disabled={action.busy} onClick={() => removeProfile(profile)}>
                          <Trash2 aria-hidden="true" size={14} />删除
                        </Button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <Empty
            icon={<Bookmark size={22} />}
            title="还没有保存的构建方案"
            description="在「打包构建」页面配置好常用应用参数后，点击「保存为方案」即可在此反复复用。"
          />
        )}
      </Card>
    )}
    {dialog}
  </>;
}
