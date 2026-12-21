import { useCallback, useEffect, useId, useMemo, useState } from 'react';
import {
  Check, Code2, Copy, Cpu, Download, FileCode, FolderOpen, Globe, Hammer,
  Plus, RefreshCw, Save, Search, Server, Trash2, Upload,
} from 'lucide-react';
import type {
  Bridge, Host, ImageBuildPreview, ImageBuildProxy, ImageBuildSpec, ImageEngineStatus,
  ImageEnvEntry, ImageHubRole, ImagePortMapping, ImageProjectKind, ImageProxyMode,
  ImageSourceInspection, Settings,
} from '@relaydock/protocol';
import { requestKey } from '../core';
import {
  Button, Card, DetailList, Empty, Field, Notice, canConnect, exportText,
  faultText, formatBytes, remoteTarget, useAction, useConfirmation,
} from './ui';
import { DockerHubPickerDialog } from './docker-hub-picker';
import {
  MAX_IMAGE_PORTS, allProjectKinds, applyKindDefaults, formatPortMappingsSummary,
  formatProxySummary, formatRegistryMirrorSummary, isLinuxOS, isValidPort, normalizeArch,
  normalizeImageSpec, normalizeSpecPorts, projectKindLabels, proxyModeLabels,
  quickBaseImageRefs, recommendedBaseImagesFor, redactProxyUrl, redactSecretText,
  sanitizeImageSpec, suggestArchiveFileName, suggestNextPort, validateImageNetwork,
  validatePortMappings, withSpecPorts,
} from './image-meta';

type SourceGrant = { token: string; name: string; isDirectory: boolean };
type PreviewTab = 'dockerfile' | 'dockerignore' | 'nginx' | 'deploy';

export interface ImageSpecFormProps {
  api: Bridge;
  hosts: Host[];
  spec: ImageBuildSpec;
  specResetKey?: number;
  onChangeSpec: (next: ImageBuildSpec) => void;
  source: SourceGrant | undefined;
  inspection: ImageSourceInspection | undefined;
  onSourceSelected: (source: SourceGrant, inspection: ImageSourceInspection) => void;
  onTaskSubmitted: (taskId: string) => void;
  onProfileSaved: () => void;
  onOpenDeploy?: () => void;
}

export function ImageSpecForm({
  api, hosts, spec, specResetKey = 0, onChangeSpec, source, inspection, onSourceSelected,
  onTaskSubmitted, onProfileSaved, onOpenDeploy,
}: ImageSpecFormProps) {
  const action = useAction();
  const { confirm, dialog } = useConfirmation();
  const [engineStatus, setEngineStatus] = useState<ImageEngineStatus>();
  const [probingEngine, setProbingEngine] = useState(false);
  const [preview, setPreview] = useState<ImageBuildPreview>();
  const [previewError, setPreviewError] = useState('');
  const [previewTab, setPreviewTab] = useState<PreviewTab>('dockerfile');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);
  const [profileName, setProfileName] = useState('');
  const [profileDesc, setProfileDesc] = useState('');
  const [copiedKey, setCopiedKey] = useState('');
  const [customSaved, setCustomSaved] = useState(false);
  const [proxyPassword, setProxyPassword] = useState('');
  const [systemSettings, setSystemSettings] = useState<Settings>();
  const [loadingSystemProxy, setLoadingSystemProxy] = useState(false);
  const [systemProxyLoadError, setSystemProxyLoadError] = useState('');
  const [systemProxyRevision, setSystemProxyRevision] = useState(0);
  const [hubPickerRole, setHubPickerRole] = useState<ImageHubRole>();
  const baseImageId = useId();
  const builderImageId = useId();

  const linuxHosts = useMemo(
    () => hosts.filter(host => canConnect(host) && isLinuxOS(host.os)),
    [hosts],
  );
  const ports = useMemo(() => normalizeSpecPorts(spec), [spec]);
  const portError = useMemo(() => validatePortMappings(ports), [ports]);
  const proxyMode: ImageProxyMode = spec.proxy?.mode ?? 'none';
  const systemProxyUrl = (systemSettings?.proxyUrl ?? '').trim();
  const systemProxyChecked = proxyMode === 'system' && !loadingSystemProxy && Boolean(systemSettings);
  const systemProxyConfigured = Boolean(systemProxyUrl);
  const networkValidation = useMemo(
    () => validateImageNetwork(spec, proxyPassword, { systemProxyChecked, systemProxyConfigured }),
    [proxyPassword, spec, systemProxyChecked, systemProxyConfigured],
  );
  const previewSpecJson = useMemo(
    () => JSON.stringify(sanitizeImageSpec(spec, { dropInvalidNetwork: true })),
    [spec],
  );
  const inspectionMatchesKind = inspection?.detectedKind === spec.projectKind;
  const activeDetectedRuntime = inspectionMatchesKind ? inspection?.detectedRuntime : undefined;
  const runtimeRecommendedRepos = useMemo(
    () => (inspectionMatchesKind && inspection?.recommendedBaseImages?.length
      ? inspection.recommendedBaseImages
      : recommendedBaseImagesFor(spec.projectKind, 'runtime', activeDetectedRuntime, spec.javaBuildTool, spec.javaPackaging)),
    [activeDetectedRuntime, inspection?.recommendedBaseImages, inspectionMatchesKind, spec.javaBuildTool, spec.javaPackaging, spec.projectKind],
  );
  const runtimeQuickRefs = useMemo(
    () => quickBaseImageRefs(runtimeRecommendedRepos, 6),
    [runtimeRecommendedRepos],
  );
  const builderRecommendedRepos = useMemo(
    () => recommendedBaseImagesFor(spec.projectKind, 'builder', activeDetectedRuntime, spec.javaBuildTool, spec.javaPackaging),
    [activeDetectedRuntime, spec.javaBuildTool, spec.javaPackaging, spec.projectKind],
  );

  // Clear one-time password whenever loading a saved profile/task spec or leaving custom proxy mode.
  useEffect(() => {
    setProxyPassword('');
  }, [specResetKey]);

  useEffect(() => {
    if (proxyMode !== 'custom') setProxyPassword('');
  }, [proxyMode]);

  useEffect(() => {
    if (proxyMode !== 'system') return;
    let live = true;
    setLoadingSystemProxy(true);
    setSystemProxyLoadError('');
    void api.call('settings.get', {})
      .then(next => {
        if (!live) return;
        setSystemSettings(next);
      })
      .catch((error: unknown) => {
        if (!live) return;
        setSystemSettings(undefined);
        setSystemProxyLoadError(faultText(error));
      })
      .finally(() => {
        if (live) setLoadingSystemProxy(false);
      });
    return () => { live = false; };
  }, [api, proxyMode, systemProxyRevision]);

  const probeEngine = useCallback(async (mode: ImageBuildSpec['engineMode'], hostId?: string) => {
    if (mode === 'remote' && !hostId) {
      setEngineStatus(undefined);
      return;
    }
    setProbingEngine(true);
    try {
      const status = await api.call('image.engine.probe', mode === 'remote' ? { mode, hostId } : { mode });
      setEngineStatus(status);
    } catch (error) {
      setEngineStatus({
        available: false,
        mode,
        hostId,
        buildxAvailable: false,
        supportedPlatforms: [],
        message: faultText(error),
      });
    } finally {
      setProbingEngine(false);
    }
  }, [api]);

  useEffect(() => {
    void probeEngine(spec.engineMode, spec.remoteHostId);
  }, [probeEngine, spec.engineMode, spec.remoteHostId]);

  // Refresh Dockerfile / Compose preview whenever sanitized spec or source changes.
  useEffect(() => {
    if (portError) {
      setPreview(undefined);
      setPreviewError(portError);
      return;
    }
    let live = true;
    const normalizedSpec = JSON.parse(previewSpecJson) as ImageBuildSpec;
    const timer = window.setTimeout(() => {
      void api.call('image.preview', { spec: normalizedSpec, ...(source ? { sourceToken: source.token } : {}) })
        .then(next => {
          if (!live) return;
          setPreview(next);
          setPreviewError('');
        })
        .catch((error: unknown) => {
          if (!live) return;
          setPreview(undefined);
          setPreviewError(faultText(error));
        });
    }, 180);
    return () => { live = false; window.clearTimeout(timer); };
  }, [api, portError, previewSpecJson, source]);

  function update<K extends keyof ImageBuildSpec>(key: K, value: ImageBuildSpec[K]) {
    onChangeSpec({ ...spec, [key]: value });
  }

  function changeProxyMode(nextMode: ImageProxyMode) {
    if (nextMode !== 'custom') setProxyPassword('');
    if (nextMode === 'none') {
      const next: ImageBuildSpec = { ...spec };
      delete next.proxy;
      onChangeSpec(next);
      return;
    }
    onChangeSpec({
      ...spec,
      proxy: {
        ...(spec.proxy ?? {}),
        mode: nextMode,
      },
    });
  }

  function updateProxyField(key: 'httpProxy' | 'httpsProxy' | 'noProxy', value: string) {
    const current: ImageBuildProxy = spec.proxy ?? { mode: 'custom' };
    onChangeSpec({
      ...spec,
      proxy: {
        ...current,
        mode: 'custom',
        [key]: value,
      },
    });
  }

  function switchProjectKind(nextKind: ImageProjectKind) {
    onChangeSpec(applyKindDefaults(spec, nextKind));
  }

  function addPort() {
    if (ports.length >= MAX_IMAGE_PORTS) return;
    const suggested = suggestNextPort(ports, spec.projectKind);
    const next: ImagePortMapping[] = [
      ...ports,
      { hostPort: suggested, containerPort: suggested, protocol: 'tcp' },
    ];
    onChangeSpec(withSpecPorts(spec, next));
  }

  function removePort(index: number) {
    const next = ports.filter((_, i) => i !== index);
    onChangeSpec(withSpecPorts(spec, next));
  }

  function updatePortHost(index: number, raw: string) {
    const next = ports.map((entry, i) => {
      if (i !== index) return entry;
      const trimmed = raw.trim();
      if (!trimmed) {
        return {
          containerPort: entry.containerPort,
          protocol: entry.protocol ?? 'tcp',
        };
      }
      const parsed = Number(trimmed);
      return { ...entry, hostPort: Number.isFinite(parsed) ? parsed : 0 };
    });
    onChangeSpec(withSpecPorts(spec, next));
  }

  function updatePortContainer(index: number, raw: string) {
    const next = ports.map((entry, i) => {
      if (i !== index) return entry;
      const trimmed = raw.trim();
      if (!trimmed) {
        return { ...entry, containerPort: 0 };
      }
      const parsed = Number(trimmed);
      return { ...entry, containerPort: Number.isFinite(parsed) ? parsed : 0 };
    });
    onChangeSpec(withSpecPorts(spec, next));
  }

  function updatePortProtocol(index: number, protocol: 'tcp' | 'udp') {
    const next = ports.map((entry, i) => (i === index ? { ...entry, protocol } : entry));
    onChangeSpec(withSpecPorts(spec, next));
  }

  function pickSource(purpose: 'imageSourceFile' | 'imageSourceDirectory') {
    void action.run(async current => {
      const picked = await api.call('dialog.pick', { purpose });
      if (!picked || !current()) return;
      const info = await api.call('image.inspect', { sourceToken: picked.token });
      if (!current()) return;
      const merged: ImageBuildSpec = normalizeImageSpec({
        ...info.suggestedSpec,
        engineMode: spec.engineMode,
        remoteHostId: spec.remoteHostId,
        archiveFormat: spec.archiveFormat,
        keepRemoteImage: spec.keepRemoteImage,
        ...(spec.proxy ? { proxy: { ...spec.proxy } } : {}),
        ...(spec.registryMirror !== undefined ? { registryMirror: spec.registryMirror } : {}),
      });
      onSourceSelected({ token: picked.token, name: picked.name, isDirectory: info.isDirectory }, info);
      onChangeSpec(merged);
      action.setNotice({
        tone: 'info',
        text: `已识别为「${projectKindLabels[info.detectedKind]}」${info.detectedRuntime ? `（${info.detectedRuntime}）` : ''}，已自动填充推荐配置。`,
      });
    });
  }

  function updateEnv(index: number, patch: Partial<ImageEnvEntry>) {
    const next = [...(spec.env ?? [])];
    next[index] = { ...next[index], ...patch };
    update('env', next);
  }

  function addEnv() {
    const next = [...(spec.env ?? []), { key: '', value: '' }];
    update('env', next);
  }

  function removeEnv(index: number) {
    const next = (spec.env ?? []).filter((_, i) => i !== index);
    update('env', next.length ? next : undefined);
  }

  function copySnippet(key: string, text: string) {
    if (!navigator.clipboard?.writeText) return;
    void navigator.clipboard.writeText(text).then(() => {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(old => old === key ? '' : old), 1800);
    });
  }

  function exportCompose() {
    if (!preview?.dockerCompose) return;
    void action.run(async current => {
      if (await exportText(api, preview.dockerCompose, current) && current()) {
        action.setNotice({ tone: 'success', text: '已导出 docker-compose.yml 文件。' });
      }
    });
  }

  function saveToCustomDeploy() {
    if (!preview?.customAppDraft) return;
    const draft = preview.customAppDraft;
    confirm({
      title: '一键填入「自定义部署」？',
      description: '将按当前镜像参数在本机保存一条通用自定义部署定义，不会连接或改动任何远端服务器。如含敏感环境变量占位符，请在启动前补全。',
      acceptLabel: '保存到自定义部署',
      info: [
        ['应用名称', draft.name],
        ['部署目录', <code>{draft.directory}</code>],
        ['启动命令', <code>{draft.startCommand}</code>],
        ['停止命令', <code>{draft.stopCommand}</code>],
      ],
      perform: () => {
        void action.run(async current => {
          const saved = await api.call('custom.save', draft);
          if (!current()) return;
          setCustomSaved(true);
          action.setNotice({ tone: 'success', text: `已将「${saved.name}」保存到自定义部署，可随时前往执行启停与检查。` });
        });
      },
    });
  }

  function saveProfile(event: React.FormEvent) {
    event.preventDefault();
    if (!profileName.trim()) return;
    if (portError) {
      action.setNotice({ tone: 'error', text: portError });
      return;
    }
    if (networkValidation.formatError) {
      action.setNotice({ tone: 'error', text: networkValidation.formatError });
      return;
    }
    const cleanSpec = sanitizeImageSpec(spec);
    void action.run(async current => {
      const saved = await api.call('image.profile.save', {
        id: '',
        name: profileName.trim(),
        description: profileDesc.trim(),
        lastSourceName: source?.name ?? '',
        spec: cleanSpec,
      });
      if (!current()) return;
      setProfileOpen(false);
      setProfileName('');
      setProfileDesc('');
      onProfileSaved();
      action.setNotice({ tone: 'success', text: `已保存构建方案「${saved.name}」（不含本机路径与敏感值）。` });
    });
  }

  function startBuild() {
    if (!source) {
      action.setNotice({ tone: 'error', text: '请先选择本地应用文件或项目目录。' });
      return;
    }
    if (spec.engineMode === 'remote' && !spec.remoteHostId) {
      action.setNotice({ tone: 'error', text: '请先选择一台已验证的远端 Linux Docker 构建主机。' });
      return;
    }
    if (portError) {
      action.setNotice({ tone: 'error', text: portError });
      return;
    }
    if (proxyMode === 'system' && loadingSystemProxy) {
      action.setNotice({ tone: 'info', text: '正在读取系统设置中的代理配置，请稍候。' });
      return;
    }
    if (networkValidation.buildError) {
      action.setNotice({ tone: 'error', text: networkValidation.buildError });
      return;
    }
    const cleanSpec = sanitizeImageSpec(spec);
    const portSummary = formatPortMappingsSummary(ports);
    const targetPlatform = `linux/${spec.targetArch}`;
    const remoteHost = spec.engineMode === 'remote' ? linuxHosts.find(h => h.id === spec.remoteHostId) : undefined;
    const hasOneTimePassword = proxyMode === 'custom' && proxyPassword.length > 0;
    const proxySummary = formatProxySummary(cleanSpec.proxy, {
      hasOneTimePassword,
      systemProxyUrl: systemSettings?.proxyUrl,
      systemProxyPasswordSet: systemSettings?.proxyPasswordSet,
    });
    const mirrorSummary = formatRegistryMirrorSummary(cleanSpec.registryMirror);
    void action.run(async current => {
      const output = await api.call('dialog.pick', {
        purpose: 'imageExport',
        defaultName: suggestArchiveFileName(cleanSpec),
      });
      if (!output || !current()) return;
      confirm({
        title: '确认开始构建并导出 Docker 镜像包？',
        description: spec.engineMode === 'remote'
          ? '将把过滤后的项目上下文流式上传到所选远端构建机执行 Docker 构建，完成后拉回并写入选定镜像包位置，并自动清理远端临时目录。'
          : '将使用本机 Docker 引擎在隔离临时目录构建镜像并导出标准 Docker 镜像包，不会修改项目原目录。',
        acceptLabel: '确认开始打包',
        info: [
          ['本地来源', `${source.name}${source.isDirectory ? '（目录）' : '（文件）'}`],
          ['项目类型', projectKindLabels[spec.projectKind]],
          ...(cleanSpec.baseImage?.trim()
            ? [['运行基础镜像', <code>{cleanSpec.baseImage.trim()}</code>] as const]
            : []),
          ['镜像名与标签', <code>{spec.imageName}:{spec.imageTag}</code>],
          ['目标架构', <code>{targetPlatform}</code>],
          ['端口映射', ports.length ? <code>{portSummary}</code> : portSummary],
          ['构建引擎', spec.engineMode === 'remote' && remoteHost ? `远端构建 · ${remoteTarget(remoteHost)}` : '本机 Docker 引擎'],
          ['网络代理', proxySummary],
          ['镜像加速源', cleanSpec.registryMirror ? <code>{mirrorSummary}</code> : mirrorSummary],
          ['导出文件', <code>{output.name}</code>],
        ],
        perform: () => {
          const oneTimePassword = proxyMode === 'custom' && proxyPassword ? proxyPassword : undefined;
          setProxyPassword('');
          void action.run(async alive => {
            let res: { taskId: string };
            try {
              res = await api.call('image.build', {
                requestKey: requestKey(),
                spec: cleanSpec,
                sourceToken: source.token,
                outputToken: output.token,
                confirmed: true,
                ...(oneTimePassword ? { proxyPassword: oneTimePassword } : {}),
              });
            } catch (error) {
              throw new Error(redactSecretText(faultText(error), [oneTimePassword]));
            }
            if (!alive()) return;
            onTaskSubmitted(res.taskId);
          });
        },
      });
    });
  }

  const targetPlatform = `linux/${spec.targetArch}`;
  const platformSupported = Boolean(engineStatus?.available && engineStatus.supportedPlatforms.includes(targetPlatform));
  const elfMismatch = Boolean(
    spec.projectKind === 'go-binary' &&
    inspection?.detectedArch &&
    (inspection.detectedArch === 'amd64' || inspection.detectedArch === 'arm64') &&
    inspection.detectedArch !== spec.targetArch,
  );
  const elfInvalid = Boolean(
    spec.projectKind === 'go-binary' &&
    inspection?.detectedArch &&
    inspection.detectedArch !== 'amd64' &&
    inspection.detectedArch !== 'arm64',
  );
  const candidateKinds = inspection?.candidateKinds?.length ? inspection.candidateKinds : allProjectKinds;

  return <div className="rd-w-stack">
    <Card
      title="1. 选择本地应用或项目目录"
      subtitle="支持 .jar、.war、.go、.js、.html、已编译 Linux 二进制、后端源码与前端静态/源码项目；仅只读扫描，不修改原项目目录。"
      actions={<>
        <Button variant="primary" disabled={action.busy} onClick={() => pickSource('imageSourceFile')}>
          <Upload aria-hidden="true" size={16} />选择应用文件
        </Button>
        <Button variant={source ? 'quiet' : 'primary'} disabled={action.busy} onClick={() => pickSource('imageSourceDirectory')}>
          <FolderOpen aria-hidden="true" size={16} />选择项目目录
        </Button>
      </>}
    >
      <Notice value={action.notice} />
      {source && inspection ? <section className="rd-w-subcard" aria-label="来源识别结果">
        <div className="rd-w-toolbar">
          <div className="rd-w-actions">
            <strong>{source.name}</strong>
            <span className="rd-w-chip rd-w-chip--accent">{projectKindLabels[inspection.detectedKind]}</span>
            {inspection.detectedArch && (
              <span className={`rd-w-chip ${inspection.detectedArch === 'amd64' || inspection.detectedArch === 'arm64' ? 'rd-w-chip--good' : 'rd-w-chip--error'}`}>
                <Cpu aria-hidden="true" size={13} />{inspection.detectedArch}
              </span>
            )}
            {inspection.hasDockerfile && <span className="rd-w-chip rd-w-chip--good">含已有 Dockerfile</span>}
          </div>
          <span className="rd-w-subtle">{inspection.fileCount} 个文件 · {formatBytes(inspection.estimatedBytes)}</span>
        </div>
        {inspection.detectedRuntime && <p className="rd-w-subtle">识别结果：{inspection.detectedRuntime}</p>}
        {inspection.warnings.map(warn => <Notice key={warn} value={{ tone: 'error', text: warn }} />)}
      </section> : <Empty
        icon={<FileCode size={22} />}
        title="尚未选择应用来源"
        description="点击上方「选择应用文件」选取单个 .jar / .war / .go / .js / .html / Linux 二进制，或点击「选择项目目录」选取前后端源码或 dist 目录。"
      />}
    </Card>

    <Card
      title="2. 构建引擎、架构与镜像参数"
      subtitle="严格遵循目标架构校验（ARM64 绝不回退 x64）；支持本机 Docker 或远端 SSH Docker 主机双引擎。"
      actions={<>
        <Button disabled={probingEngine || action.busy} onClick={() => void probeEngine(spec.engineMode, spec.remoteHostId)}>
          <RefreshCw aria-hidden="true" size={15} />检测构建引擎
        </Button>
        <Button disabled={action.busy} onClick={() => setProfileOpen(v => !v)}>
          <Save aria-hidden="true" size={15} />保存为方案
        </Button>
      </>}
    >
      {profileOpen && <form className="rd-w-subcard rd-w-stack" onSubmit={saveProfile}>
        <div className="rd-w-form-grid">
          <Field label="方案名称"><input value={profileName} onChange={e => setProfileName(e.target.value)} placeholder="如：订单服务 ARM64 打包方案" required maxLength={256} /></Field>
          <Field label="说明（可选）"><input value={profileDesc} onChange={e => setProfileDesc(e.target.value)} placeholder="备注用途或部署环境" maxLength={512} /></Field>
        </div>
        <div className="rd-w-actions">
          <Button type="submit" variant="primary" disabled={action.busy || !profileName.trim() || Boolean(portError) || Boolean(networkValidation.formatError)}>确认保存方案</Button>
          <Button onClick={() => setProfileOpen(false)}>取消</Button>
        </div>
      </form>}

      <div className="rd-w-form-grid">
        <Field label="构建引擎" hint="本机未装 Docker 时，可直接选用主机库中已装 Docker 的远端 Linux 主机。">
          <select
            aria-label="构建引擎"
            value={spec.engineMode}
            disabled={action.busy}
            onChange={e => {
              const mode = e.target.value as ImageBuildSpec['engineMode'];
              onChangeSpec({
                ...spec,
                engineMode: mode,
                remoteHostId: mode === 'remote' ? (spec.remoteHostId || linuxHosts[0]?.id || '') : undefined,
              });
            }}
          >
            <option value="local">本机 Docker 引擎</option>
            <option value="remote">远端 SSH Docker 主机</option>
          </select>
        </Field>

        {spec.engineMode === 'remote' ? (
          <Field label="远端构建主机" hint={linuxHosts.length ? '仅显示已核对指纹且凭据就绪的 Linux 主机。' : '暂无可用 Linux 主机，请先在左侧添加并测试主机。'}>
            <select
              aria-label="远端构建主机"
              value={spec.remoteHostId ?? ''}
              disabled={action.busy || !linuxHosts.length}
              onChange={e => update('remoteHostId', e.target.value || undefined)}
            >
              <option value="">请选择远端 Linux 主机</option>
              {linuxHosts.map(h => (
                <option key={h.id} value={h.id}>
                  {h.name || h.address}（{h.os} {h.osVersion} / {normalizeArch(h.arch) || '架构未知'}）
                </option>
              ))}
            </select>
          </Field>
        ) : (
          <Field label="构建引擎状态" hint="点击右上角「检测构建引擎」可随时刷新。">
            <input readOnly value={probingEngine ? '正在检测本机 Docker…' : (engineStatus?.available ? `就绪 · Docker ${engineStatus.serverVersion}` : '不可用或未启动')} />
          </Field>
        )}
      </div>

      {engineStatus && <section className="rd-w-subcard" aria-label="构建引擎能力">
        <div className="rd-w-toolbar">
          <span className={`rd-w-chip ${engineStatus.available ? 'rd-w-chip--good' : 'rd-w-chip--error'}`}>
            <Server aria-hidden="true" size={13} />{engineStatus.available ? '引擎就绪' : '引擎不可用'}
          </span>
          <div className="rd-w-actions">
            {engineStatus.buildxAvailable && <span className="rd-w-chip rd-w-chip--accent">Buildx 可用</span>}
            {engineStatus.supportedPlatforms.map(p => (
              <span key={p} className={`rd-w-chip ${p === targetPlatform ? 'rd-w-chip--good' : ''}`}>{p}</span>
            ))}
          </div>
        </div>
        <p className="rd-w-subtle">{engineStatus.message}</p>
        {engineStatus.available && !platformSupported && (
          <Notice value={{ tone: 'error', text: `当前构建引擎不支持目标平台 ${targetPlatform}（ARM64 不会自动回退 x64），请启用 Buildx 跨平台构建或切换同架构构建机。` }} />
        )}
      </section>}

      <div className="rd-w-form-grid">
        <Field label="项目类型" hint={inspection ? '已自动识别，可根据需要手动切换。' : '选择本地来源后自动匹配。'}>
          <select aria-label="项目类型" value={spec.projectKind} disabled={action.busy} onChange={e => switchProjectKind(e.target.value as ImageProjectKind)}>
            {Array.from(new Set([...candidateKinds, ...allProjectKinds])).map(kind => (
              <option key={kind} value={kind}>{projectKindLabels[kind]}</option>
            ))}
          </select>
        </Field>
        <Field label="目标架构" hint="强校验输出镜像与部署主机架构一致，ARM64 绝不回退 x64。">
          <select aria-label="目标架构" value={spec.targetArch} disabled={action.busy} onChange={e => update('targetArch', e.target.value as ImageBuildSpec['targetArch'])}>
            <option value="amd64">linux/amd64（x86_64）</option>
            <option value="arm64">linux/arm64（aarch64）</option>
          </select>
        </Field>
        <Field label="镜像名称" hint="小写字母、数字及 ._-/（如 corp/order-service）。">
          <input aria-label="镜像名称" value={spec.imageName} disabled={action.busy} spellCheck={false} maxLength={255} onChange={e => update('imageName', e.target.value)} />
        </Field>
        <Field label="镜像标签" hint="版本号或构建标识（如 1.0.0、latest）。">
          <input aria-label="镜像标签" value={spec.imageTag} disabled={action.busy} spellCheck={false} maxLength={128} onChange={e => update('imageTag', e.target.value)} />
        </Field>
        <Field label="导出包格式" hint="两种格式均支持在目标服务器直接执行 docker load -i 导入。" wide>
          <select aria-label="导出包格式" value={spec.archiveFormat} disabled={action.busy} onChange={e => update('archiveFormat', e.target.value as ImageBuildSpec['archiveFormat'])}>
            <option value="tar.gz">.tar.gz（压缩归档，体积更小，推荐）</option>
            <option value="tar">.tar（原始归档，导出更快）</option>
          </select>
        </Field>
      </div>

      <section className="rd-w-subcard rd-w-stack" aria-label="端口映射（多端口）">
        <div className="rd-w-toolbar">
          <div className="rd-w-actions">
            <strong>端口映射（多端口）</strong>
            <span className="rd-w-chip">{ports.length} / {MAX_IMAGE_PORTS}</span>
          </div>
          <Button
            onClick={addPort}
            disabled={action.busy || ports.length >= MAX_IMAGE_PORTS}
          >
            <Plus aria-hidden="true" size={15} />添加端口映射
          </Button>
        </div>
        <p className="rd-w-subtle">
          可配置多组宿主机端口 → 容器端口映射，支持 TCP/UDP，实时同步到 Dockerfile EXPOSE、nginx.conf、docker run -p 与 docker-compose.yml；全部移除则不暴露端口。
        </p>
        {portError && <Notice value={{ tone: 'error', text: portError }} />}
        {ports.length ? (
          <div className="rd-img-port-list">
            {ports.map((entry, idx) => (
              <div key={idx} className="rd-img-port-row">
                <Field label="宿主机端口（留空同容器端口）">
                  <input
                    className="rd-w-mono"
                    type="number"
                    min={1}
                    max={65535}
                    value={entry.hostPort ?? ''}
                    disabled={action.busy}
                    placeholder={isValidPort(entry.containerPort) ? `留空同 ${entry.containerPort}` : '留空同容器端口'}
                    aria-label={`第 ${idx + 1} 条宿主机端口`}
                    onChange={e => updatePortHost(idx, e.target.value)}
                  />
                </Field>
                <span className="rd-img-port-arrow" aria-hidden="true">→</span>
                <Field label="容器端口">
                  <input
                    className="rd-w-mono"
                    type="number"
                    min={1}
                    max={65535}
                    value={entry.containerPort === 0 ? '' : entry.containerPort}
                    disabled={action.busy}
                    placeholder="如 8080"
                    aria-label={`第 ${idx + 1} 条容器端口`}
                    onChange={e => updatePortContainer(idx, e.target.value)}
                  />
                </Field>
                <Field label="协议">
                  <select
                    aria-label={`第 ${idx + 1} 条协议`}
                    value={entry.protocol ?? 'tcp'}
                    disabled={action.busy}
                    onChange={e => updatePortProtocol(idx, e.target.value as 'tcp' | 'udp')}
                  >
                    <option value="tcp">TCP</option>
                    <option value="udp">UDP</option>
                  </select>
                </Field>
                <Button
                  variant="danger"
                  className="rd-img-port-remove"
                  aria-label={`删除第 ${idx + 1} 条端口映射`}
                  disabled={action.busy}
                  onClick={() => removePort(idx)}
                >
                  <Trash2 aria-hidden="true" size={15} />删除
                </Button>
              </div>
            ))}
          </div>
        ) : (
          <p className="rd-img-port-empty">当前未配置端口映射（无端口映射），构建后将不暴露端口。</p>
        )}
      </section>

      {spec.engineMode === 'remote' && (
        <label className="rd-w-check">
          <input type="checkbox" checked={Boolean(spec.keepRemoteImage)} disabled={action.busy} onChange={e => update('keepRemoteImage', e.target.checked)} />
          同时在远端构建机保留本次构建的镜像（默认拉回镜像包后自动清理远端临时镜像）
        </label>
      )}

      {/* Dynamic project-specific settings */}
      <div className="rd-w-form-grid">
        {spec.projectKind !== 'custom-dockerfile' && (
          <div className="rd-w-field rd-w-field--wide">
            <label htmlFor={baseImageId}>运行基础镜像</label>
            <div className="rd-img-base-input-row">
              <input
                id={baseImageId}
                className="rd-w-mono"
                value={spec.baseImage ?? ''}
                disabled={action.busy}
                spellCheck={false}
                placeholder="如 eclipse-temurin:17-jre 或 harbor.local/library/eclipse-temurin:17-jre"
                onChange={e => update('baseImage', e.target.value)}
              />
              <Button disabled={action.busy} onClick={() => setHubPickerRole('runtime')}>
                <Search aria-hidden="true" size={14} />从 Docker Hub 选择
              </Button>
            </div>
            {runtimeQuickRefs.length > 0 && (
              <div className="rd-img-base-chips" role="group" aria-label="适配当前应用的推荐镜像">
                <span className="rd-img-base-chips-label">适配当前应用的推荐镜像：</span>
                {runtimeQuickRefs.map(ref => {
                  const active = (spec.baseImage ?? '').trim() === ref;
                  return (
                    <button
                      key={ref}
                      type="button"
                      className={`rd-img-base-chip${active ? ' is-selected' : ''}`}
                      disabled={action.busy}
                      aria-pressed={active}
                      onClick={() => update('baseImage', ref)}
                    >
                      {ref}
                    </button>
                  );
                })}
              </div>
            )}
            <small>可点选推荐镜像、从 Docker Hub 检索，或手填内网私有仓库前缀镜像（如 harbor.local/library/eclipse-temurin:17-jre）。</small>
          </div>
        )}

        {(spec.projectKind === 'java-source' || spec.projectKind === 'go-source' || spec.projectKind === 'frontend-source') && (
          <div className="rd-w-field rd-w-field--wide">
            <label htmlFor={builderImageId}>构建阶段镜像</label>
            <div className="rd-img-base-input-row">
              <input
                id={builderImageId}
                className="rd-w-mono"
                value={spec.builderImage ?? ''}
                disabled={action.busy}
                spellCheck={false}
                placeholder="如 maven:3.9-eclipse-temurin-17、golang:1.24-alpine、node:20-alpine"
                onChange={e => update('builderImage', e.target.value)}
              />
              <Button disabled={action.busy} onClick={() => setHubPickerRole('builder')}>
                <Search aria-hidden="true" size={14} />从 Docker Hub 选择
              </Button>
            </div>
            <small>多阶段构建 Builder 基础镜像，可从 Docker Hub 选择兼容目标架构的标签或手填内网镜像。</small>
          </div>
        )}

        {(spec.projectKind === 'java-jar' || (spec.projectKind === 'java-source' && spec.javaPackaging !== 'war')) && (
          <Field label="JVM 参数（JAVA_OPTS）">
            <input value={spec.javaOpts ?? ''} disabled={action.busy} spellCheck={false} placeholder="-Xms256m -Xmx512m" onChange={e => update('javaOpts', e.target.value)} />
          </Field>
        )}

        {(spec.projectKind === 'java-war' || (spec.projectKind === 'java-source' && spec.javaPackaging === 'war')) && <>
          <Field label="WAR 部署上下文名" hint="填 ROOT 部署到根路径 /，或填写应用上下文名。">
            <input value={spec.warContextPath ?? 'ROOT'} disabled={action.busy} spellCheck={false} onChange={e => update('warContextPath', e.target.value)} />
          </Field>
          <Field label="CATALINA_OPTS（可选）">
            <input value={spec.catalinaOpts ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('catalinaOpts', e.target.value)} />
          </Field>
        </>}

        {spec.projectKind === 'java-source' && <>
          <Field label="构建工具">
            <select value={spec.javaBuildTool ?? 'maven'} disabled={action.busy} onChange={e => update('javaBuildTool', e.target.value as 'maven' | 'gradle')}>
              <option value="maven">Maven</option>
              <option value="gradle">Gradle</option>
            </select>
          </Field>
          <Field label="产物类型">
            <select value={spec.javaPackaging ?? 'jar'} disabled={action.busy} onChange={e => update('javaPackaging', e.target.value as 'jar' | 'war')}>
              <option value="jar">JAR 可执行包</option>
              <option value="war">WAR Web 包</option>
            </select>
          </Field>
          <Field label="构建命令" wide>
            <input className="rd-w-mono" value={spec.buildCommand ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('buildCommand', e.target.value)} />
          </Field>
          <Field label="产物匹配路径" hint="如 target/*.jar 或 build/libs/*.war">
            <input className="rd-w-mono" value={spec.artifactPattern ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('artifactPattern', e.target.value)} />
          </Field>
        </>}

        {spec.projectKind === 'go-source' && <>
          <Field label="Go 主入口路径" hint="如 .、./cmd/server 或单文件名 server.go。">
            <input className="rd-w-mono" value={spec.goMainPath ?? '.'} disabled={action.busy} spellCheck={false}
              list="rd-go-entrypoints" onChange={e => update('goMainPath', e.target.value)} />
            {!!inspection?.detectedEntrypoints?.length && (
              <datalist id="rd-go-entrypoints">
                {inspection.detectedEntrypoints.map(ep => <option key={ep} value={ep} />)}
              </datalist>
            )}
          </Field>
          <Field label="GOPROXY（可选）" hint="如 https://goproxy.cn,direct">
            <input className="rd-w-mono" value={spec.goProxy ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('goProxy', e.target.value)} />
          </Field>
          <label className="rd-w-check">
            <input type="checkbox" checked={Boolean(spec.goCgoEnabled)} disabled={action.busy} onChange={e => update('goCgoEnabled', e.target.checked)} />
            启用 CGO（默认关闭以支持高速跨架构静态交叉编译）
          </label>
        </>}

        {(spec.projectKind === 'java-jar' || spec.projectKind === 'go-source' || spec.projectKind === 'go-binary') && (
          <Field label="附加启动参数（可选）" hint="如 --spring.profiles.active=prod 或 --config /etc/app.yaml">
            <input className="rd-w-mono" value={spec.startArgs ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('startArgs', e.target.value)} />
          </Field>
        )}

        {(spec.projectKind === 'node-backend' || spec.projectKind === 'frontend-source') && <>
          <Field label="包管理器">
            <select value={spec.packageManager ?? 'npm'} disabled={action.busy} onChange={e => update('packageManager', e.target.value as 'npm' | 'pnpm' | 'yarn')}>
              <option value="npm">npm</option>
              <option value="pnpm">pnpm</option>
              <option value="yarn">yarn</option>
            </select>
          </Field>
          <Field label="NPM 镜像源（可选）" hint="如 https://registry.npmmirror.com">
            <input className="rd-w-mono" value={spec.npmRegistry ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('npmRegistry', e.target.value)} />
          </Field>
          <Field label="构建命令">
            <input className="rd-w-mono" value={spec.buildCommand ?? ''} disabled={action.busy} spellCheck={false} placeholder="可选，如 npm run build" onChange={e => update('buildCommand', e.target.value)} />
          </Field>
        </>}

        {spec.projectKind === 'node-backend' && (
          <Field label="启动命令">
            <input className="rd-w-mono" value={spec.startCommand ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('startCommand', e.target.value)} />
          </Field>
        )}

        {spec.projectKind === 'frontend-source' && (
          <Field label="构建输出目录" hint="Vite / Vue 通常为 dist，CRA 通常为 build。">
            <input className="rd-w-mono" value={spec.frontendOutputDir ?? 'dist'} disabled={action.busy} spellCheck={false} onChange={e => update('frontendOutputDir', e.target.value)} />
          </Field>
        )}

        {(spec.projectKind === 'frontend-static' || spec.projectKind === 'frontend-source') && (
          <div className="rd-w-actions rd-w-field--wide">
            <label className="rd-w-check">
              <input type="checkbox" checked={spec.spaFallback ?? true} disabled={action.busy} onChange={e => update('spaFallback', e.target.checked)} />
              开启 SPA History 路由回退（try_files 回退 index.html）
            </label>
            <label className="rd-w-check">
              <input type="checkbox" checked={spec.enableGzip ?? true} disabled={action.busy} onChange={e => update('enableGzip', e.target.checked)} />
              开启 Nginx Gzip 静态资源压缩
            </label>
          </div>
        )}

        {spec.projectKind === 'python-backend' && <>
          <Field label="依赖清单文件" hint="如 requirements.txt 或 pyproject.toml">
            <input className="rd-w-mono" value={spec.pythonDepsFile ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('pythonDepsFile', e.target.value)} />
          </Field>
          <Field label="PIP 镜像源（可选）" hint="如 https://pypi.tuna.tsinghua.edu.cn/simple">
            <input className="rd-w-mono" value={spec.pipIndexUrl ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('pipIndexUrl', e.target.value)} />
          </Field>
          <Field label="启动命令" wide>
            <input className="rd-w-mono" value={spec.startCommand ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('startCommand', e.target.value)} />
          </Field>
        </>}

        {spec.projectKind === 'custom-dockerfile' && <>
          <Field label="Dockerfile 相对路径">
            <input className="rd-w-mono" value={spec.dockerfilePath ?? 'Dockerfile'} disabled={action.busy} spellCheck={false} onChange={e => update('dockerfilePath', e.target.value)} />
          </Field>
          <Field label="构建目标阶段（--target，可选）">
            <input className="rd-w-mono" value={spec.dockerfileTarget ?? ''} disabled={action.busy} spellCheck={false} onChange={e => update('dockerfileTarget', e.target.value)} />
          </Field>
        </>}
      </div>

      <section className="rd-w-subcard rd-w-stack" aria-label="网络代理与镜像加速">
        <div className="rd-w-toolbar">
          <div className="rd-w-actions">
            <Globe aria-hidden="true" size={15} />
            <strong>网络代理与镜像加速</strong>
            <span className={`rd-w-chip${proxyMode === 'custom' ? ' rd-w-chip--accent' : proxyMode === 'system' ? (systemProxyConfigured ? ' rd-w-chip--good' : ' rd-w-chip--warning') : ''}`}>
              {proxyModeLabels[proxyMode]}
            </span>
            {Boolean(spec.registryMirror?.trim()) && !networkValidation.registryMirrorError && (
              <span className="rd-w-chip rd-w-chip--accent">已启用镜像加速</span>
            )}
          </div>
          {proxyMode === 'system' && (
            <Button disabled={loadingSystemProxy || action.busy} onClick={() => setSystemProxyRevision(n => n + 1)}>
              <RefreshCw aria-hidden="true" size={14} />刷新系统代理
            </Button>
          )}
        </div>
        <p className="rd-w-subtle">
          用于在受限网络下拉取基础镜像（FROM）与构建期依赖（RUN）；一次性代理密码仅本次打包发送，不会保存到方案、日志或数据库。
        </p>

        <div className="rd-w-form-grid">
          <Field label="代理模式" hint="支持直连、复用「系统设置」全局代理，或为本次打包单独指定代理。">
            <select
              aria-label="代理模式"
              value={proxyMode}
              disabled={action.busy}
              onChange={e => changeProxyMode(e.target.value as ImageProxyMode)}
            >
              <option value="none">不使用代理</option>
              <option value="system">复用系统设置代理</option>
              <option value="custom">自定义代理</option>
            </select>
          </Field>
          <Field
            label="镜像加速前缀（可选）"
            hint={networkValidation.registryMirrorError || '仅对 Docker Hub 官方/默认镜像生效，可与代理独立或组合使用（不支持 http://）。'}
          >
            <input
              className="rd-w-mono"
              aria-label="镜像加速前缀（可选）"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              maxLength={512}
              placeholder="docker.m.daocloud.io 或 harbor.local/dockerhub"
              value={spec.registryMirror ?? ''}
              disabled={action.busy}
              aria-invalid={Boolean(networkValidation.registryMirrorError)}
              onChange={e => update('registryMirror', e.target.value)}
            />
          </Field>
        </div>

        {proxyMode === 'system' && (
          loadingSystemProxy ? (
            <p className="rd-w-subtle" role="status">正在读取系统设置中的代理配置…</p>
          ) : systemProxyLoadError ? (
            <Notice value={{ tone: 'error', text: `读取系统代理配置失败：${systemProxyLoadError}` }} />
          ) : systemProxyConfigured ? (
            <div className="rd-img-proxy-status" aria-label="系统代理状态">
              <span className="rd-w-chip rd-w-chip--good">已配置系统代理</span>
              <code>{redactProxyUrl(systemProxyUrl)}</code>
              <span className={`rd-w-chip${systemSettings?.proxyPasswordSet ? ' rd-w-chip--accent' : ''}`}>
                {systemSettings?.proxyPasswordSet ? '已设置系统代理密码（不回显）' : '未设置系统代理密码'}
              </span>
            </div>
          ) : systemProxyChecked ? (
            <Notice value={{
              tone: 'error',
              text: '当前「系统设置」中尚未配置全局代理地址，无法复用系统代理。请先前往「系统设置」配置代理，或切换为「自定义代理」/「不使用代理」。',
            }} />
          ) : null
        )}

        {proxyMode === 'custom' && <>
          <div className="rd-w-form-grid">
            <Field
              label="代理地址"
              hint={networkValidation.httpProxyError || '支持 http://、https://、socks5://、socks5h://，可带 username@；禁止在地址中直接嵌入密码。'}
            >
              <input
                className="rd-w-mono"
                aria-label="代理地址"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                placeholder="http://127.0.0.1:7890 或 socks5://user@proxy.corp:1080"
                value={spec.proxy?.httpProxy ?? ''}
                disabled={action.busy}
                aria-invalid={Boolean(networkValidation.httpProxyError)}
                onChange={e => updateProxyField('httpProxy', e.target.value)}
              />
            </Field>
            <Field
              label="HTTPS 代理（可选）"
              hint={networkValidation.httpsProxyError || '留空时自动复用上方代理地址；同样禁止在地址中直接嵌入密码。'}
            >
              <input
                className="rd-w-mono"
                aria-label="HTTPS 代理（可选）"
                inputMode="url"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                placeholder="留空自动复用上方代理地址"
                value={spec.proxy?.httpsProxy ?? ''}
                disabled={action.busy}
                aria-invalid={Boolean(networkValidation.httpsProxyError)}
                onChange={e => updateProxyField('httpsProxy', e.target.value)}
              />
            </Field>
            <Field
              label="绕过代理（NO_PROXY，可选）"
              hint={networkValidation.noProxyError || '逗号分隔的主机名、域名后缀、IP 或 CIDR，匹配的内网仓库将直连不走代理。'}
            >
              <input
                className="rd-w-mono"
                aria-label="绕过代理（NO_PROXY，可选）"
                autoComplete="off"
                spellCheck={false}
                maxLength={2048}
                placeholder="localhost,127.0.0.1,.internal,10.0.0.0/8"
                value={spec.proxy?.noProxy ?? ''}
                disabled={action.busy}
                aria-invalid={Boolean(networkValidation.noProxyError)}
                onChange={e => updateProxyField('noProxy', e.target.value)}
              />
            </Field>
            <Field
              label="代理密码（仅本次打包有效，可选）"
              hint={networkValidation.proxyPasswordError || '需在代理地址中包含 用户名@（如 http://user@proxy:8080）；提交后自动清空。'}
            >
              <input
                aria-label="代理密码（仅本次打包有效，可选）"
                type="password"
                autoComplete="new-password"
                maxLength={4096}
                placeholder="仅本次打包发送，不写入方案或日志"
                value={proxyPassword}
                disabled={action.busy}
                aria-invalid={Boolean(networkValidation.proxyPasswordError)}
                onChange={e => setProxyPassword(e.target.value)}
              />
            </Field>
          </div>
          {!(spec.proxy?.httpProxy ?? '').trim() && !(spec.proxy?.httpsProxy ?? '').trim() && !networkValidation.proxyPasswordError && (
            <Notice value={{ tone: 'error', text: '已选择「自定义代理」，请至少填写「代理地址」或「HTTPS 代理」。' }} />
          )}
        </>}
      </section>

      <div>
        <Button variant="text" onClick={() => setShowAdvanced(v => !v)}>
          {showAdvanced ? '收起高级选项（时区、工作目录与环境变量）' : '展开高级选项（时区、工作目录与环境变量）'}
        </Button>
      </div>
      {showAdvanced && <section className="rd-w-subcard rd-w-stack">
        <div className="rd-w-form-grid">
          <Field label="容器工作目录"><input className="rd-w-mono" value={spec.workDir ?? '/app'} disabled={action.busy} onChange={e => update('workDir', e.target.value)} /></Field>
          <Field label="时区（TZ）"><input value={spec.timezone ?? 'Asia/Shanghai'} disabled={action.busy} onChange={e => update('timezone', e.target.value)} /></Field>
        </div>
        <div className="rd-w-toolbar">
          <strong>非敏感环境变量（ENV）</strong>
          <Button onClick={addEnv} disabled={action.busy || (spec.env?.length ?? 0) >= 64}><Plus aria-hidden="true" size={15} />添加变量</Button>
        </div>
        <p className="rd-w-subtle">请勿在此填写密码或令牌；包含 password/token/secret 的键不会被写入镜像层，仅在部署模板中留作占位符。</p>
        {(spec.env ?? []).map((entry, idx) => (
          <div key={idx} className="rd-w-command-row">
            <Field label="变量名"><input className="rd-w-mono" value={entry.key} placeholder="APP_ENV" onChange={e => updateEnv(idx, { key: e.target.value })} /></Field>
            <Field label="默认值"><input value={entry.value} placeholder="production" onChange={e => updateEnv(idx, { value: e.target.value })} /></Field>
            <Button variant="danger" aria-label="删除变量" onClick={() => removeEnv(idx)}><Trash2 aria-hidden="true" size={15} /></Button>
          </div>
        ))}
      </section>}

      {(elfMismatch || elfInvalid) && (
        <Notice value={{
          tone: 'error',
          text: elfInvalid
            ? '所选二进制不是受支持的 Linux amd64/arm64 ELF 可执行文件，无法直接封装进 Linux 容器镜像。'
            : `二进制实际架构为 ${inspection?.detectedArch}，与当前目标架构 linux/${spec.targetArch} 不一致；请切换目标架构或提供匹配架构的二进制。`,
        }} />
      )}
    </Card>

    <Card
      title="3. 预览生成配置并导出镜像包"
      subtitle="构建前核对最终 Dockerfile、忽略规则及配套部署命令，确认后选择保存位置开始打包。"
      actions={
        <Button
          variant="primary"
          disabled={
            action.busy || !source || Boolean(previewError) || Boolean(portError) ||
            Boolean(networkValidation.buildError) || (proxyMode === 'system' && loadingSystemProxy) ||
            elfMismatch || elfInvalid
          }
          onClick={startBuild}
        >
          <Hammer aria-hidden="true" size={16} />选择导出位置并打包
        </Button>
      }
    >
      {previewError && <Notice value={{ tone: 'error', text: previewError }} />}
      {preview?.warnings.map(warn => <Notice key={warn} value={{ tone: 'info', text: warn }} />)}
      {preview && <>
        <div className="rd-w-actions" role="tablist" aria-label="生成配置预览标签">
          <Button aria-pressed={previewTab === 'dockerfile'} onClick={() => setPreviewTab('dockerfile')}><Code2 aria-hidden="true" size={15} />Dockerfile</Button>
          <Button aria-pressed={previewTab === 'dockerignore'} onClick={() => setPreviewTab('dockerignore')}>.dockerignore</Button>
          {preview.nginxConf && <Button aria-pressed={previewTab === 'nginx'} onClick={() => setPreviewTab('nginx')}>nginx.conf</Button>}
          <Button aria-pressed={previewTab === 'deploy'} onClick={() => setPreviewTab('deploy')}>docker run / Compose</Button>
        </div>

        {previewTab === 'dockerfile' && <pre className="rd-w-log" aria-label="Dockerfile 预览">{preview.dockerfile}</pre>}
        {previewTab === 'dockerignore' && <pre className="rd-w-log" aria-label=".dockerignore 预览">{preview.dockerignore}</pre>}
        {previewTab === 'nginx' && preview.nginxConf && <pre className="rd-w-log" aria-label="nginx.conf 预览">{preview.nginxConf}</pre>}
        {previewTab === 'deploy' && <div className="rd-w-stack">
          <DetailList items={[
            ['docker run', <code>{preview.dockerRun}</code>],
            ['停止并移除', <code>{preview.dockerStop}</code>],
            ['状态检查', <code>{preview.dockerStatus}</code>],
          ]} />
          <pre className="rd-w-log" aria-label="docker-compose.yml 预览">{preview.dockerCompose}</pre>
          <div className="rd-w-actions">
            <Button onClick={() => copySnippet('run', preview.dockerRun)}>
              {copiedKey === 'run' ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
              {copiedKey === 'run' ? '已复制 docker run' : '复制 docker run'}
            </Button>
            <Button onClick={() => copySnippet('compose', preview.dockerCompose)}>
              {copiedKey === 'compose' ? <Check aria-hidden="true" size={15} /> : <Copy aria-hidden="true" size={15} />}
              {copiedKey === 'compose' ? '已复制 Compose' : '复制 docker-compose.yml'}
            </Button>
            <Button onClick={exportCompose}><Download aria-hidden="true" size={15} />导出 docker-compose.yml</Button>
            <Button variant="primary" disabled={action.busy} onClick={saveToCustomDeploy}>一键填入自定义部署</Button>
            {customSaved && onOpenDeploy && <Button variant="text" onClick={onOpenDeploy}>前往自定义部署 →</Button>}
          </div>
        </div>}
      </>}
    </Card>
    {dialog}
    <DockerHubPickerDialog
      open={Boolean(hubPickerRole)}
      role={hubPickerRole ?? 'runtime'}
      projectKind={spec.projectKind}
      targetArch={spec.targetArch}
      currentImage={hubPickerRole === 'builder' ? (spec.builderImage ?? '') : (spec.baseImage ?? '')}
      sourceName={source?.name}
      detectedRuntime={activeDetectedRuntime}
      javaBuildTool={spec.javaBuildTool}
      javaPackaging={spec.javaPackaging}
      proxy={spec.proxy}
      proxyPassword={proxyPassword}
      initialRecommended={hubPickerRole === 'builder' ? builderRecommendedRepos : runtimeRecommendedRepos}
      api={api}
      onSelect={imageRef => {
        if (hubPickerRole === 'builder') {
          update('builderImage', imageRef);
        } else {
          update('baseImage', imageRef);
        }
        setHubPickerRole(undefined);
      }}
      onDismiss={() => setHubPickerRole(undefined)}
    />
  </div>;
}
