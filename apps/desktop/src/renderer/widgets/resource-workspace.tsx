import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive, Box, CheckCircle2, CloudDownload, Copy, Download, FolderOpen,
  PackageCheck, RefreshCw, Trash2, X,
} from 'lucide-react';
import { activeDownloadStates } from '@relaydock/protocol';
import type {
  AppEntry, Bridge, Host, OfflineResource, RemoteResource,
  RemoteResourceCatalog, RemoteResourceStatus, ResourceDownloadTask,
} from '@relaydock/protocol';
import {
  Button, Card, DetailList, Empty, Field, Notice, PaneHeading,
  formatBytes, useAction, useConfirmation, useLocalQuery,
} from './ui';

function architecture(value: string) {
  const arch = value.trim().toLowerCase();
  return arch === 'x64' || arch === 'x86_64' || arch === 'amd64' ? 'amd64' : arch === 'aarch64' || arch === 'arm64' ? 'arm64' : '';
}
function targetOf(value: Pick<Host, 'os' | 'osVersion' | 'arch'>) {
  return [value.os, value.osVersion, value.arch].filter(Boolean).join(' / ') || '未识别目标平台';
}
function matchesHost(resource: Pick<OfflineResource, 'os' | 'osVersion' | 'arch'>, host: Host) {
  const arch = architecture(host.arch);
  return Boolean(arch && host.osVersion) && resource.os === host.os.trim().toLowerCase() && resource.osVersion === host.osVersion && resource.arch === arch;
}
function targetKey(item: Pick<OfflineResource, 'appId' | 'version' | 'os' | 'osVersion' | 'arch'>) {
  return `${item.appId}\0${item.version}\0${item.os}\0${item.osVersion}\0${item.arch}`;
}
function TrustChip({ trust }: { trust: OfflineResource['trust'] }) {
  return <span className={`rd-w-chip rd-w-chip--${trust === 'signed' ? 'good' : 'warning'}`}>{trust === 'signed' ? '签名已验证' : '本地核验 · 未签名'}</span>;
}

const remoteStatusLabel: Record<RemoteResourceStatus, string> = {
  not_downloaded: '未下载',
  up_to_date: '已是最新',
  update_available: '有更新可用',
};
const remoteStatusTone: Record<RemoteResourceStatus, 'accent' | 'good' | 'warning' | undefined> = {
  not_downloaded: undefined,
  up_to_date: 'good',
  update_available: 'warning',
};

const dlStateLabel: Record<ResourceDownloadTask['state'], string> = {
  queued: '排队中',
  downloading: '下载中',
  verifying: '校验中',
  committing: '入库中',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
};
const dlStateTone: Partial<Record<ResourceDownloadTask['state'], 'accent' | 'good' | 'warning' | 'error'>> = {
  queued: 'accent',
  downloading: 'accent',
  verifying: 'warning',
  committing: 'warning',
  succeeded: 'good',
  failed: 'error',
  cancelled: 'warning',
};

function isDownloadTask(value: unknown): value is ResourceDownloadTask {
  return !!value && typeof value === 'object' &&
    typeof (value as ResourceDownloadTask).id === 'string' &&
    typeof (value as ResourceDownloadTask).key === 'string' &&
    typeof (value as ResourceDownloadTask).state === 'string';
}

function mergeDownloadTask(list: ResourceDownloadTask[], next: ResourceDownloadTask): ResourceDownloadTask[] {
  const idx = list.findIndex(item => item.id === next.id);
  if (idx === -1) return [next, ...list];
  const prev = list[idx];
  const prevTerminal = !activeDownloadStates.includes(prev.state);
  const nextTerminal = !activeDownloadStates.includes(next.state);
  if (prevTerminal && !nextTerminal) return list;
  if (prev.seq > next.seq) return list;
  const copy = [...list];
  copy[idx] = next;
  return copy;
}

export function ResourceWorkspace({ api, host, catalog }: { api: Bridge; host?: Host | undefined; catalog: AppEntry[] }) {
  const load = useCallback(() => api.call('resource.list', {}), [api]);
  const query = useLocalQuery(load);
  const action = useAction();
  const remoteAction = useAction();
  const { confirm, dialog } = useConfirmation();

  const [preview, setPreview] = useState<{ name: string; token: string; kind: 'directory' | 'archive'; record: OfflineResource }>();
  const [filter, setFilter] = useState('');
  const [limitToHost, setLimitToHost] = useState(false);
  const [cacheLimitMiB, setCacheLimitMiB] = useState<number>();

  // Online resource catalog & download queue state
  const [remoteCatalog, setRemoteCatalog] = useState<RemoteResourceCatalog>();
  const [remoteApp, setRemoteApp] = useState('');
  const [remoteOS, setRemoteOS] = useState('');
  const [remoteArch, setRemoteArch] = useState('');
  const [remoteStatus, setRemoteStatus] = useState<'' | RemoteResourceStatus>('');
  const [remoteLimitToHost, setRemoteLimitToHost] = useState(false);
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [replaceOld, setReplaceOld] = useState(true);
  const [downloads, setDownloads] = useState<ResourceDownloadTask[]>([]);
  const [copiedKey, setCopiedKey] = useState<string>();
  const refreshRef = useRef(query.refresh);
  refreshRef.current = query.refresh;

  const labels = useMemo(() => new Map(catalog.map(app => [app.id, app.label])), [catalog]);
  const localResources = useMemo(() => query.data ?? [], [query.data]);

  useEffect(() => {
    let live = true;
    api.call('settings.get', {}).then(cfg => {
      if (live && cfg && typeof cfg.cacheLimitMiB === 'number') setCacheLimitMiB(cfg.cacheLimitMiB);
    }).catch(() => { /* Optional quota bar; ignore in minimal test stubs. */ });
    api.call('resource.download.list', {}).then(items => {
      if (live && Array.isArray(items)) setDownloads(items);
    }).catch(() => { /* Optional download list; ignore in minimal test stubs. */ });
    const unsubscribe = api.subscribe(event => {
      if ((event.topic === 'resource.download.progress' || event.topic === 'resource.download.state') && isDownloadTask(event.data)) {
        const next = event.data;
        setDownloads(prev => mergeDownloadTask(prev, next));
        if (event.topic === 'resource.download.state' && next.state === 'succeeded') {
          refreshRef.current();
        }
      }
    });
    return () => { live = false; unsubscribe(); };
  }, [api]);

  const localByTarget = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const item of localResources) {
      const k = targetKey(item);
      const list = map.get(k);
      if (list) list.push(item.digest);
      else map.set(k, [item.digest]);
    }
    return map;
  }, [localResources]);

  const annotatedRemoteBundles = useMemo(() => {
    if (!remoteCatalog) return [];
    return remoteCatalog.bundles.map(item => {
      const installed = localByTarget.get(targetKey(item)) ?? [];
      const status: RemoteResourceStatus = installed.includes(item.manifestDigest)
        ? 'up_to_date'
        : installed.length > 0
          ? 'update_available'
          : 'not_downloaded';
      return { ...item, status, installedDigests: installed };
    });
  }, [remoteCatalog, localByTarget]);

  const remoteByTarget = useMemo(() => {
    const map = new Map<string, RemoteResource>();
    for (const item of annotatedRemoteBundles) map.set(targetKey(item), item);
    return map;
  }, [annotatedRemoteBundles]);

  const activeDownloadByKey = useMemo(() => {
    const map = new Map<string, ResourceDownloadTask>();
    for (const task of downloads) {
      if (activeDownloadStates.includes(task.state) && !map.has(task.key)) {
        map.set(task.key, task);
      }
    }
    return map;
  }, [downloads]);

  const hostReady = Boolean(host && host.os && host.osVersion && architecture(host.arch));
  const resources = localResources.filter(entry => (!filter || entry.appId === filter) && (!limitToHost || !host || matchesHost(entry, host)));
  const totalCachedBytes = useMemo(() => localResources.reduce((sum, item) => sum + item.bytes, 0), [localResources]);
  const cacheLimitBytes = cacheLimitMiB ? cacheLimitMiB * 1024 * 1024 : undefined;
  const cachePercent = cacheLimitBytes && cacheLimitBytes > 0 ? Math.min(100, Math.round((totalCachedBytes * 100) / cacheLimitBytes)) : 0;

  const filteredRemote = useMemo(() => annotatedRemoteBundles.filter(item =>
    (!remoteApp || item.appId === remoteApp) &&
    (!remoteOS || item.os === remoteOS) &&
    (!remoteArch || item.arch === remoteArch) &&
    (!remoteStatus || item.status === remoteStatus) &&
    (!remoteLimitToHost || !host || matchesHost(item, host)),
  ), [annotatedRemoteBundles, remoteApp, remoteOS, remoteArch, remoteStatus, remoteLimitToHost, host]);

  const hostMissingOrUpdatable = useMemo(() => {
    if (!host || !hostReady) return [];
    return annotatedRemoteBundles.filter(item => matchesHost(item, host) && item.status !== 'up_to_date');
  }, [annotatedRemoteBundles, host, hostReady]);

  const allUpdatable = useMemo(
    () => annotatedRemoteBundles.filter(item => item.status === 'update_available'),
    [annotatedRemoteBundles],
  );

  const visibleDownloadableKeys = useMemo(
    () => filteredRemote.filter(item => item.status !== 'up_to_date' && !activeDownloadByKey.has(item.key)).map(item => item.key),
    [filteredRemote, activeDownloadByKey],
  );

  const selectedValidKeys = useMemo(
    () => Array.from(selectedKeys).filter(key => {
      const entry = annotatedRemoteBundles.find(item => item.key === key);
      return Boolean(entry && entry.status !== 'up_to_date' && !activeDownloadByKey.has(key));
    }),
    [selectedKeys, annotatedRemoteBundles, activeDownloadByKey],
  );

  const hasFinishedDownloads = downloads.some(item => !activeDownloadStates.includes(item.state));

  function inspect(kind: 'directory' | 'archive') {
    void action.run(async current => {
      const selected = await api.call('dialog.pick', { purpose: kind === 'archive' ? 'resourceArchive' : 'resource' });
      if (!selected || !current()) return;
      setPreview(undefined);
      const result = await api.call('resource.inspect', { token: selected.token });
      if (current()) setPreview({ ...selected, kind, record: result });
    });
  }

  function importResource() {
    if (!preview || !preview.record.digest) return;
    const { name, token, kind, record } = preview;
    confirm({
      title: '导入这个离线资源？',
      description: record.trust === 'signed'
        ? '核心会重新核验所选内容与预览摘要，成功后写入本地资源库，不连接主机。'
        : '此资源完成了本地清单与文件核验，但未验证发布签名。仅继续导入你确认来源的内容，不会发起安装。',
      acceptLabel: '确认导入',
      danger: record.trust !== 'signed',
      info: [
        [kind === 'archive' ? '来源压缩包' : '来源目录', name],
        ['声明来源', record.source],
        ['应用 / 版本', `${labels.get(record.appId) ?? record.appId} ${record.version}`],
        ['目标平台', targetOf(record)],
        ['核验摘要', <code>{record.digest}</code>],
      ],
      perform: () => {
        void action.run(async current => {
          // File grants are single-use for import. A failed attempt must be selected and checked again.
          setPreview(undefined);
          const imported = await api.call('resource.import', { token, digest: record.digest });
          if (!current()) return;
          if (imported.digest !== record.digest) throw new Error('导入返回的摘要与已确认预览不同，请刷新资源库核对。');
          query.refresh();
          action.setNotice({ tone: 'success', text: `资源已写入本地库：${labels.get(imported.appId) ?? imported.appId} ${imported.version}。` });
        });
      },
    });
  }

  function fetchRemoteCatalog(forceRefresh: boolean) {
    void remoteAction.run(async current => {
      const result = await api.call('resource.remote.list', { forceRefresh });
      if (!current()) return;
      setRemoteCatalog(result);
      setSelectedKeys(new Set());
      const updates = result.bundles.filter(item => item.status === 'update_available').length;
      const cached = result.bundles.filter(item => item.status === 'up_to_date').length;
      remoteAction.setNotice({
        tone: 'success',
        text: `已获取 ${result.bundles.length} 个在线离线资源（本地最新 ${cached} 个${updates > 0 ? `，可更新 ${updates} 个` : ''}）。`,
      });
    });
  }

  function startDownload(keys: string[], modeLabel: string) {
    if (keys.length === 0) return;
    void remoteAction.run(async current => {
      const result = await api.call('resource.download.start', { keys, replaceOld });
      if (!current()) return;
      if (Array.isArray(result.tasks)) {
        setDownloads(prev => result.tasks.reduce((acc, item) => mergeDownloadTask(acc, item), prev));
      }
      setSelectedKeys(prev => {
        const next = new Set(prev);
        for (const key of keys) next.delete(key);
        return next;
      });
      remoteAction.setNotice({
        tone: 'info',
        text: `已加入下载队列（${keys.length} 项：${modeLabel}），将按顺序流式下载并执行 SHA-256 校验。`,
      });
    });
  }

  function cancelDownload(taskId: string) {
    void remoteAction.run(async current => {
      await api.call('resource.download.cancel', { taskId });
      if (current()) {
        remoteAction.setNotice({ tone: 'info', text: '已请求取消该资源下载任务。' });
      }
    });
  }

  function clearFinished() {
    void remoteAction.run(async current => {
      await api.call('resource.download.clear', {});
      if (current()) {
        setDownloads(prev => prev.filter(item => activeDownloadStates.includes(item.state)));
      }
    });
  }

  function copyDownloadUrl(item: RemoteResource) {
    if (!navigator.clipboard?.writeText) {
      remoteAction.setNotice({ tone: 'info', text: `请手动复制独立下载链接：${item.downloadUrl}` });
      return;
    }
    void navigator.clipboard.writeText(item.downloadUrl).then(() => {
      setCopiedKey(item.key);
      remoteAction.setNotice({ tone: 'success', text: `已复制 ${item.archiveName} 的独立下载链接，可直接用浏览器或下载工具获取后导入。` });
    }).catch(() => {
      remoteAction.setNotice({ tone: 'info', text: `剪贴板不可用，请展开详情复制链接：${item.downloadUrl}` });
    });
  }

  function toggleSelected(key: string, checked: boolean) {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function toggleSelectAllVisible(checked: boolean) {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      for (const key of visibleDownloadableKeys) {
        if (checked) next.add(key);
        else next.delete(key);
      }
      return next;
    });
  }

  function selectHostMissing() {
    if (!host || !hostReady) return;
    setRemoteLimitToHost(true);
    setSelectedKeys(new Set(hostMissingOrUpdatable.filter(item => !activeDownloadByKey.has(item.key)).map(item => item.key)));
  }

  function deleteLocalResource(item: OfflineResource) {
    confirm({
      title: '删除这个本地离线资源？',
      description: '删除仅移除本机缓存中的离线安装包，不会影响远端已安装的服务。如果后续需要再次离线安装该组合，可重新下载或导入。',
      acceptLabel: '确认删除',
      danger: true,
      info: [
        ['应用 / 版本', `${labels.get(item.appId) ?? item.appId} ${item.version}`],
        ['目标平台', targetOf(item)],
        ['释放空间', `${formatBytes(item.bytes)}（${item.fileCount} 个文件）`],
        ['核验摘要', <code>{item.digest}</code>],
      ],
      perform: () => {
        void action.run(async current => {
          const result = await api.call('resource.delete', { id: item.id, confirmed: true });
          if (!current()) return;
          query.refresh();
          action.setNotice({
            tone: 'success',
            text: `已删除本地缓存资源：${labels.get(item.appId) ?? item.appId} ${item.version}${result.freedBytes > 0 ? `（释放 ${formatBytes(result.freedBytes)}）` : ''}。`,
          });
        });
      },
    });
  }

  const remoteApps = useMemo(
    () => Array.from(new Set(annotatedRemoteBundles.map(item => item.appId))).sort(),
    [annotatedRemoteBundles],
  );
  const allVisibleSelected = visibleDownloadableKeys.length > 0 && visibleDownloadableKeys.every(k => selectedKeys.has(k));

  return <>
    <PaneHeading
      title="离线资源库"
      description="有网时可从独立下载源按需下载或更新离线包到本地缓存，也支持复制直链或手动导入目录/压缩包；无网时直接用本地缓存执行离线安装。"
      icon={<Box size={25} />}
      host={host}
    />

    <Card
      title="在线资源目录与更新"
      subtitle="仅在您点击刷新或下载时联网；留空时默认使用 GitHub Release（resources-v1），可在「设置 → 离线资源索引地址」切换为自建静态镜像源。"
      actions={<div className="rd-w-actions">
        <Button variant="primary" onClick={() => fetchRemoteCatalog(true)} disabled={remoteAction.busy}>
          <CloudDownload aria-hidden="true" size={16} />{remoteAction.busy ? '正在获取目录…' : remoteCatalog ? '刷新目录 / 检查更新' : '获取在线资源目录'}
        </Button>
      </div>}
    >
      <Notice value={remoteAction.notice} />
      {remoteCatalog ? <>
        <DetailList items={[
          ['资源源', `${remoteCatalog.sourceName}${remoteCatalog.releaseTag ? ` (${remoteCatalog.releaseTag})` : ''}`],
          ['索引地址', <code>{remoteCatalog.sourceUrl}</code>],
          ['目录统计', `共 ${annotatedRemoteBundles.length} 个包 · 本地最新 ${annotatedRemoteBundles.filter(i => i.status === 'up_to_date').length} 个 · 可更新 ${allUpdatable.length} 个`],
        ]} />

        <div className="rd-res-filters">
          <Field label="按应用筛选">
            <select value={remoteApp} onChange={e => setRemoteApp(e.target.value)}>
              <option value="">所有应用</option>
              {remoteApps.map(id => <option key={id} value={id}>{labels.get(id) ?? id}</option>)}
            </select>
          </Field>
          <Field label="按系统筛选">
            <select value={remoteOS} onChange={e => setRemoteOS(e.target.value)}>
              <option value="">所有系统</option>
              <option value="ubuntu">Ubuntu</option>
              <option value="centos">CentOS</option>
              <option value="windows">Windows</option>
            </select>
          </Field>
          <Field label="按架构筛选">
            <select value={remoteArch} onChange={e => setRemoteArch(e.target.value)}>
              <option value="">所有架构</option>
              <option value="amd64">amd64 (x64)</option>
              <option value="arm64">arm64 (ARM64)</option>
            </select>
          </Field>
          <Field label="按本地状态筛选">
            <select value={remoteStatus} onChange={e => setRemoteStatus(e.target.value as '' | RemoteResourceStatus)}>
              <option value="">全部状态</option>
              <option value="not_downloaded">未下载</option>
              <option value="update_available">有更新可用</option>
              <option value="up_to_date">已是最新</option>
            </select>
          </Field>
        </div>

        <div className="rd-res-batch-bar">
          <div className="rd-w-actions">
            {host && <label className="rd-w-check">
              <input type="checkbox" checked={remoteLimitToHost} onChange={e => setRemoteLimitToHost(e.target.checked)} />
              仅看所选主机平台（{targetOf(host)}）
            </label>}
            <label className="rd-w-check">
              <input type="checkbox" checked={replaceOld} onChange={e => setReplaceOld(e.target.checked)} />
              更新时自动替换同目标旧版本缓存
            </label>
          </div>
          <div className="rd-w-actions">
            {host && hostReady && hostMissingOrUpdatable.length > 0 && <Button onClick={selectHostMissing} disabled={remoteAction.busy}>
              选中当前主机所需（{hostMissingOrUpdatable.length}）
            </Button>}
            {allUpdatable.length > 0 && <Button onClick={() => startDownload(allUpdatable.map(i => i.key), '全部可更新资源')} disabled={remoteAction.busy}>
              <RefreshCw aria-hidden="true" size={15} />一键更新全部（{allUpdatable.length}）
            </Button>}
            <Button
              variant="primary"
              disabled={remoteAction.busy || selectedValidKeys.length === 0}
              onClick={() => startDownload(selectedValidKeys, '已勾选资源')}
            >
              <Download aria-hidden="true" size={15} />下载 / 更新所选（{selectedValidKeys.length}）
            </Button>
          </div>
        </div>

        {filteredRemote.length ? <div className="rd-w-table-wrap"><table className="rd-w-table">
          <caption className="rd-w-sr">在线可下载离线资源目录</caption>
          <thead>
            <tr>
              <th scope="col" className="rd-res-check-cell">
                <input
                  type="checkbox"
                  aria-label="全选当前筛选结果"
                  checked={allVisibleSelected}
                  disabled={visibleDownloadableKeys.length === 0}
                  onChange={e => toggleSelectAllVisible(e.target.checked)}
                />
              </th>
              <th scope="col">应用 / 版本</th>
              <th scope="col">目标平台</th>
              <th scope="col">归档体积 / 文件</th>
              <th scope="col">本地状态</th>
              <th scope="col">操作与独立链接</th>
            </tr>
          </thead>
          <tbody>
            {filteredRemote.map(item => {
              const activeDl = activeDownloadByKey.get(item.key);
              const hostMatch = Boolean(host && matchesHost(item, host));
              const selectable = item.status !== 'up_to_date' && !activeDl;
              return <tr key={item.key}>
                <td className="rd-res-check-cell">
                  <input
                    type="checkbox"
                    aria-label={`选择 ${labels.get(item.appId) ?? item.appId} ${item.version} ${targetOf(item)}`}
                    checked={selectedKeys.has(item.key)}
                    disabled={!selectable}
                    onChange={e => toggleSelected(item.key, e.target.checked)}
                  />
                </td>
                <th scope="row">{labels.get(item.appId) ?? item.appId} · {item.version}</th>
                <td>
                  <div>{targetOf(item)}</div>
                  {hostMatch && <span className="rd-w-chip rd-w-chip--accent">匹配当前主机</span>}
                </td>
                <td>{formatBytes(item.archiveBytes)} / {item.fileCount} 个</td>
                <td>
                  {activeDl
                    ? <span className={`rd-w-chip${dlStateTone[activeDl.state] ? ` rd-w-chip--${dlStateTone[activeDl.state]}` : ''}`}>
                      {dlStateLabel[activeDl.state]}{activeDl.state === 'downloading' ? ` ${activeDl.percent}%` : ''}
                    </span>
                    : <span className={`rd-w-chip${remoteStatusTone[item.status] ? ` rd-w-chip--${remoteStatusTone[item.status]}` : ''}`}>
                      {remoteStatusLabel[item.status]}
                    </span>}
                </td>
                <td>
                  <div className="rd-res-row-actions">
                    {activeDl ? (
                      <Button onClick={() => cancelDownload(activeDl.id)}><X aria-hidden="true" size={14} />取消</Button>
                    ) : item.status === 'up_to_date' ? (
                      <span className="rd-w-subtle"><CheckCircle2 aria-hidden="true" size={14} /> 已就绪</span>
                    ) : (
                      <Button
                        variant={item.status === 'update_available' ? 'primary' : 'quiet'}
                        disabled={remoteAction.busy}
                        onClick={() => startDownload([item.key], `${labels.get(item.appId) ?? item.appId} ${item.version}`)}
                      >
                        <Download aria-hidden="true" size={14} />{item.status === 'update_available' ? '更新' : '下载'}
                      </Button>
                    )}
                    <Button onClick={() => copyDownloadUrl(item)}>
                      <Copy aria-hidden="true" size={14} />{copiedKey === item.key ? '已复制' : '复制链接'}
                    </Button>
                  </div>
                  <details>
                    <summary>独立直链与校验摘要</summary>
                    <p className="rd-w-subtle">{item.source}</p>
                    <code className="rd-res-url-code">{item.downloadUrl}</code>
                    <p className="rd-w-subtle">归档 SHA-256：<code>{item.archiveSha256}</code></p>
                    <p className="rd-w-subtle">清单摘要：<code>{item.manifestDigest}</code></p>
                  </details>
                </td>
              </tr>;
            })}
          </tbody>
        </table></div> : <Empty
          icon={<CloudDownload size={22} />}
          title="当前筛选条件下没有在线离线资源"
          description={remoteLimitToHost && host && !hostReady
            ? '所选主机的系统版本或 CPU 架构尚未识别，请先测试连接，或取消勾选「仅看所选主机平台」。'
            : '请调整应用、系统、架构或状态筛选条件。'}
        />}
      </> : <Empty
        icon={<CloudDownload size={22} />}
        title="尚未拉取在线资源目录"
        description="点击上方「获取在线资源目录」可在有网环境下浏览、按主机筛选并一键下载或更新离线包；无网环境下可直接使用下方本地缓存或手动导入。"
      />}
    </Card>

    {downloads.length > 0 && <Card
      title="下载与校验队列"
      subtitle="下载任务串行执行，边下载边计算 SHA-256 并校验 manifest.json 与依赖索引，完成后原子写入本地资源库。"
      actions={hasFinishedDownloads ? <Button onClick={clearFinished} disabled={remoteAction.busy}>清空已结束记录</Button> : undefined}
    >
      <div className="rd-res-dl-list">
        {downloads.map(task => {
          const isActive = activeDownloadStates.includes(task.state);
          const tone = dlStateTone[task.state];
          return <div className="rd-res-dl-item" key={task.id}>
            <div className="rd-w-toolbar">
              <div>
                <strong>{labels.get(task.appId) ?? task.appId} · {task.version}</strong>
                {' '}
                <span className="rd-w-subtle">{targetOf(task)} · {task.archiveName}</span>
              </div>
              <div className="rd-w-actions">
                <span className={`rd-w-chip${tone ? ` rd-w-chip--${tone}` : ''}`}>{dlStateLabel[task.state]}</span>
                {isActive && <Button onClick={() => cancelDownload(task.id)}><X aria-hidden="true" size={14} />取消</Button>}
              </div>
            </div>
            {(task.state === 'downloading' || task.state === 'verifying' || task.state === 'committing') && <div className="rd-w-progress">
              <progress max={100} value={task.percent} aria-label={`${task.archiveName} 下载进度`} />
              <span>{task.percent}% · {formatBytes(task.downloadedBytes)} / {formatBytes(task.totalBytes)}</span>
            </div>}
            <p className="rd-w-subtle">{task.message}</p>
          </div>;
        })}
      </div>
    </Card>}

    <Card
      title="核对并导入（手动 / 纯内网搬运）"
      subtitle="选择包含 manifest.json 的本地目录，或直接选择通过独立下载链接获取的 .zip / .tar.gz 离线资源压缩包。先完成核验，再决定是否导入。"
      actions={<div className="rd-w-actions">
        <Button variant={preview ? 'quiet' : 'primary'} onClick={() => inspect('directory')} disabled={action.busy}>
          <FolderOpen aria-hidden="true" size={16} />{preview ? '重新选择目录' : '选择资源目录'}
        </Button>
        <Button onClick={() => inspect('archive')} disabled={action.busy}>
          <Archive aria-hidden="true" size={16} />导入资源压缩包
        </Button>
      </div>}
    >
      <Notice value={action.notice} />
      {action.busy && <p className="rd-w-subtle" role="status">正在操作离线资源，大文件解压与 SHA-256 校验可能需要一些时间…</p>}
      {preview && <section className="rd-w-subcard" aria-label="资源核对结果">
        <div className="rd-w-toolbar">
          <strong>{labels.get(preview.record.appId) ?? preview.record.appId} {preview.record.version}</strong>
          <TrustChip trust={preview.record.trust} />
        </div>
        <DetailList items={[
          [preview.kind === 'archive' ? '本地压缩包' : '本地选择', preview.name],
          ['声明来源', preview.record.source],
          ['适用远端', targetOf(preview.record)],
          ['文件 / 体积', `${preview.record.fileCount} 个 · ${formatBytes(preview.record.bytes)}`],
          ['核验摘要', <code>{preview.record.digest}</code>],
        ]} />
        {host && !!host.osVersion && !!architecture(host.arch) && <p className="rd-w-subtle">
          {matchesHost(preview.record, host) ? '所选主机的平台元数据相符；安装时仍需独立预检。' : '此资源的平台与所选主机不符，仍可导入供其他目标使用。'}
        </p>}
        <div className="rd-w-actions">
          <Button disabled={action.busy} onClick={() => setPreview(undefined)}>放弃预览</Button>
          <Button variant="primary" disabled={action.busy || !preview.record.digest} onClick={importResource}>
            <PackageCheck aria-hidden="true" size={16} />核对并导入
          </Button>
        </div>
      </section>}
    </Card>

    <Card
      title="已导入资源"
      subtitle="平台筛选只比较资源的目标元数据，不代表该安装组合已经真机验证；断网环境下可直接用于离线安装。"
      actions={<Button disabled={query.pending} onClick={query.refresh}><RefreshCw aria-hidden="true" size={16} />刷新列表</Button>}
    >
      <div className="rd-res-stats">
        <div className="rd-res-stats-row">
          <span>本机离线缓存：<strong>{localResources.length} 个资源包</strong> · 已占用 <strong>{formatBytes(totalCachedBytes)}</strong></span>
          {cacheLimitBytes && <span>缓存上限：<strong>{formatBytes(cacheLimitBytes)}</strong>（{cachePercent}%，可在「设置」调整）</span>}
        </div>
        {cacheLimitBytes && <div className="rd-w-progress">
          <progress max={100} value={cachePercent} aria-label="本地离线资源缓存占用比例" />
        </div>}
      </div>
      <div className="rd-w-command-row">
        <Field label="按应用浏览"><select value={filter} onChange={event => setFilter(event.target.value)}><option value="">所有应用</option>
          {Array.from(new Set(localResources.map(item => item.appId))).sort().map(id => <option key={id} value={id}>{labels.get(id) ?? id}</option>)}
        </select></Field>
        {host && <label className="rd-w-check"><input type="checkbox" checked={limitToHost} onChange={event => setLimitToHost(event.target.checked)} />仅看所选主机平台</label>}
      </div>
      <Notice value={query.error ? { tone: 'error', text: query.error } : undefined} />
      {query.pending ? <p className="rd-w-subtle" role="status">正在读取资源库…</p> : query.data && (
        resources.length ? <div className="rd-w-table-wrap"><table className="rd-w-table">
          <caption className="rd-w-sr">离线资源清单</caption>
          <thead>
            <tr>
              <th scope="col">应用 / 版本</th>
              <th scope="col">目标平台</th>
              <th scope="col">体积 / 数量</th>
              <th scope="col">核验状态</th>
              <th scope="col">详情</th>
              <th scope="col">管理</th>
            </tr>
          </thead>
          <tbody>{resources.map(item => {
            const remoteEntry = remoteByTarget.get(targetKey(item));
            const hasUpdate = Boolean(remoteEntry && remoteEntry.manifestDigest !== item.digest);
            return <tr key={item.id}>
              <th scope="row">{labels.get(item.appId) ?? item.appId} · {item.version}</th>
              <td>{targetOf(item)}</td>
              <td>{formatBytes(item.bytes)} / {item.fileCount} 个</td>
              <td>
                <div className="rd-w-actions">
                  <TrustChip trust={item.trust} />
                  {hasUpdate && <span className="rd-w-chip rd-w-chip--warning">有新版可更新</span>}
                </div>
              </td>
              <td><details><summary>来源与摘要</summary><p>{item.source}</p><code>{item.digest}</code></details></td>
              <td>
                <div className="rd-res-row-actions">
                  {hasUpdate && remoteEntry && <Button
                    variant="primary"
                    disabled={remoteAction.busy || activeDownloadByKey.has(remoteEntry.key)}
                    onClick={() => startDownload([remoteEntry.key], `${labels.get(item.appId) ?? item.appId} ${item.version}`)}
                  >
                    <Download aria-hidden="true" size={14} />更新
                  </Button>}
                  <Button
                    variant="danger"
                    disabled={action.busy}
                    onClick={() => deleteLocalResource(item)}
                  >
                    <Trash2 aria-hidden="true" size={14} />删除
                  </Button>
                </div>
              </td>
            </tr>;
          })}</tbody>
        </table></div> : <Empty
          icon={<Box size={22} />}
          title="没有符合条件的资源"
          description={limitToHost && host && (!host.osVersion || !architecture(host.arch))
            ? '所选主机的系统版本或 CPU 尚未识别。请先测试连接，或关闭此筛选。'
            : '可改变筛选条件，从上方在线目录下载，或先核对并导入适用于所需远端平台的资源。'}
        />
      )}
    </Card>
    {dialog}
  </>;
}
