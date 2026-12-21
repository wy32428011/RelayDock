import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge, CoreEvent, Host, ImageBuildPreview, ImageBuildProfile,
  ImageBuildSpec, ImageHubSearchResult, ImageHubTagsResult, ImageSourceInspection,
  ImageTask, Methods, Settings,
} from '@relaydock/protocol';
import { WorkspacePane } from './index';
import {
  applyKindDefaults, defaultSpec, extractHubRepository, formatHubCount,
  formatPortMappingsSummary, formatProxySummary, formatRegistryMirrorSummary,
  normalizeSpecPorts, proxyUrlHasUsername, quickBaseImageRefs,
  recommendedBaseImagesFor, redactSecretText, sanitizeImageSpec, stageText,
  validateImageNetwork, validateImageNoProxy, validateImageProxyUrl,
  validateImageRegistryMirror, validatePortMappings,
} from './image-meta';

const armHost: Host = {
  id: 'h-arm', name: 'ARM 生产机', address: '10.0.0.2', port: 22, username: 'ops', group: 'prod',
  auth: 'password', os: 'ubuntu', osVersion: '24.04', arch: 'arm64', fingerprint: 'SHA256:arm', credentialReady: true,
};
const x64Host: Host = {
  id: 'h-x64', name: 'x64 测试机', address: '10.0.0.3', port: 22, username: 'ops', group: 'test',
  auth: 'password', os: 'ubuntu', osVersion: '24.04', arch: 'amd64', fingerprint: 'SHA256:x64', credentialReady: true,
};

const jarInspection: ImageSourceInspection = {
  sourceName: 'orders-service.jar',
  isDirectory: false,
  detectedKind: 'java-jar',
  candidateKinds: ['java-jar'],
  hasDockerfile: false,
  detectedRuntime: 'Spring Boot JAR（推荐 JDK 17）',
  fileCount: 1,
  estimatedBytes: 25 * 1024 * 1024,
  suggestedSpec: {
    projectKind: 'java-jar',
    imageName: 'orders-service',
    imageTag: '1.0.0',
    targetArch: 'arm64',
    engineMode: 'local',
    archiveFormat: 'tar.gz',
    baseImage: 'eclipse-temurin:17-jre',
    port: 8080,
    javaOpts: '-Xms256m -Xmx512m',
  },
  warnings: [],
};

const samplePreview: ImageBuildPreview = {
  dockerfile: 'FROM eclipse-temurin:17-jre\nCOPY ["orders-service.jar","/app/app.jar"]\nEXPOSE 8080\n',
  dockerignore: '.git\n.env\n',
  dockerRun: 'docker run -d --name orders-service --restart unless-stopped -p 8080:8080 orders-service:1.0.0',
  dockerStop: 'docker stop orders-service && docker rm orders-service',
  dockerStatus: 'docker ps -a --filter name=^/orders-service$',
  dockerCompose: 'services:\n  orders-service:\n    image: orders-service:1.0.0\n',
  customAppDraft: {
    id: '',
    name: 'orders-service',
    kind: 'GENERIC',
    description: '由镜像打包生成的容器部署（orders-service:1.0.0 · linux/arm64）',
    directory: '/opt/orders-service',
    frontendDirectory: '',
    configPath: '',
    startCommand: 'docker run -d --name orders-service --restart unless-stopped -p 8080:8080 orders-service:1.0.0',
    stopCommand: 'docker stop orders-service && docker rm orders-service',
    statusCommand: 'docker ps -a --filter name=^/orders-service$',
    logsPath: '',
    enabled: true,
  },
  warnings: [],
};

function createFixture(handlers: Partial<Record<keyof Methods, (params: unknown) => unknown>>) {
  const listeners = new Set<(event: CoreEvent) => void>();
  const call = vi.fn(async (method: keyof Methods, params: unknown) => {
    const handler = handlers[method];
    if (!handler) throw new Error(`Unexpected test method ${method}`);
    return handler(params);
  });
  const api: Bridge = {
    call: call as Bridge['call'],
    subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
  };
  return { api, call, emit: (event: CoreEvent) => { for (const listener of listeners) listener(event); } };
}

beforeEach(() => {
  if (!HTMLDialogElement.prototype.showModal) {
    Object.defineProperty(HTMLDialogElement.prototype, 'showModal', {
      configurable: true,
      value(this: HTMLDialogElement) { this.setAttribute('open', ''); },
    });
    Object.defineProperty(HTMLDialogElement.prototype, 'close', {
      configurable: true,
      value(this: HTMLDialogElement) { this.removeAttribute('open'); },
    });
  }
});

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('镜像打包工作区（ImageWorkspace）', () => {
  it('选择本地应用后自动识别并预览 Dockerfile，支持提交打包并查看实时任务日志', async () => {
    const builtTask: ImageTask = {
      id: 'img-task-1',
      kind: 'build',
      state: 'succeeded',
      stage: 'succeeded',
      percent: 100,
      message: '镜像包已导出：orders-service-1.0.0-arm64.tar.gz（linux/arm64）',
      createdAt: '2026-12-09T06:00:00Z',
      updatedAt: '2026-12-09T06:01:00Z',
      seq: 5,
      imageRef: 'orders-service:1.0.0',
      targetArch: 'arm64',
      engineMode: 'local',
      outputName: 'orders-service-1.0.0-arm64.tar.gz',
      outputBytes: 42 * 1024 * 1024,
      outputSha256: 'b'.repeat(64),
      imageId: 'sha256:123456',
      archiveFormat: 'tar.gz',
      spec: jarInspection.suggestedSpec,
    };
    const tasks: ImageTask[] = [];
    const { api, call } = createFixture({
      'image.engine.probe': () => ({
        available: true,
        mode: 'local',
        serverVersion: '26.1.4',
        daemonOS: 'linux',
        daemonArch: 'amd64',
        buildxAvailable: true,
        supportedPlatforms: ['linux/amd64', 'linux/arm64'],
        message: '本机 Docker 26.1.4 就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => tasks,
      'dialog.pick': params => {
        const { purpose } = params as { purpose: string };
        if (purpose === 'imageSourceFile') return { token: 'A'.repeat(43), name: 'orders-service.jar' };
        if (purpose === 'imageExport') return { token: 'B'.repeat(43), name: 'orders-service-1.0.0-arm64.tar.gz' };
        return null;
      },
      'image.inspect': () => jarInspection,
      'image.preview': () => samplePreview,
      'image.build': () => {
        tasks.unshift(builtTask);
        return { taskId: builtTask.id };
      },
      'image.task.get': () => ({
        task: builtTask,
        logs: [{ seq: 2, text: '[local] 架构校验通过：linux/arm64', at: '2026-12-09T06:00:30Z' }],
      }),
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost, x64Host]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(within(screen.getByLabelText('来源识别结果')).getByText(/Spring Boot JAR/)).toBeTruthy());
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览').textContent).toContain('eclipse-temurin:17-jre'));

    fireEvent.click(screen.getByRole('button', { name: '选择导出位置并打包' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('8080→8080/tcp');
    fireEvent.click(within(dialog).getByRole('button', { name: '确认开始打包' }));

    await waitFor(() => expect(call).toHaveBeenCalledWith('image.build', expect.objectContaining({
      sourceToken: 'A'.repeat(43),
      outputToken: 'B'.repeat(43),
      confirmed: true,
    })));
    await waitFor(() => expect(screen.getByLabelText('镜像任务日志正文').textContent).toContain('架构校验通过：linux/arm64'));
  });

  it('一键分发弹窗禁用架构不匹配主机，并支持一键保存到自定义部署', async () => {
    const builtTask: ImageTask = {
      id: 'img-task-arm',
      kind: 'build',
      state: 'succeeded',
      stage: 'succeeded',
      percent: 100,
      message: '完成',
      createdAt: '2026-12-09T06:00:00Z',
      updatedAt: '2026-12-09T06:01:00Z',
      seq: 3,
      imageRef: 'orders-service:1.0.0',
      targetArch: 'arm64',
      engineMode: 'local',
      outputName: 'orders-service-1.0.0-arm64.tar.gz',
      outputBytes: 1024,
      outputSha256: 'c'.repeat(64),
      spec: jarInspection.suggestedSpec,
    };
    const onOpenDeploy = vi.fn();
    const { api, call } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [],
      'image.task.list': () => [builtTask],
      'image.task.get': () => ({ task: builtTask, logs: [] }),
      'image.preview': () => samplePreview,
      'image.deploy': () => ({ taskId: 'deploy-task-1' }),
      'custom.save': params => params,
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost, x64Host]} onOpenDeploy={onOpenDeploy} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    // Switch to Tasks & Distribution tab.
    fireEvent.click(screen.getByRole('tab', { name: /任务与分发/ }));
    await waitFor(() => expect(screen.getByText('orders-service:1.0.0')).toBeTruthy());

    // Open remote deploy dialog: arm64 host enabled, amd64 host disabled with mismatch reason.
    fireEvent.click(screen.getByRole('button', { name: '分发' }));
    const deployDialog = await screen.findByRole('dialog');
    const checkboxes = within(deployDialog).getAllByRole('checkbox') as HTMLInputElement[];
    expect(checkboxes[0].disabled).toBe(false);
    expect(checkboxes[1].disabled).toBe(true);
    expect(deployDialog.textContent).toContain('架构不匹配');

    fireEvent.click(checkboxes[0]);
    fireEvent.click(within(deployDialog).getByRole('button', { name: /确认上传并导入/ }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('image.deploy', expect.objectContaining({
      hostId: 'h-arm',
      taskId: 'img-task-arm',
      confirmed: true,
    })));

    // Open deploy config dialog and save to Custom Deploy.
    fireEvent.click(await screen.findByRole('button', { name: '部署配置' }));
    const snippetDialog = await screen.findByRole('dialog');
    await waitFor(() => expect(snippetDialog.textContent).toContain('docker run -d'));
    fireEvent.click(within(snippetDialog).getByRole('button', { name: '一键填入自定义部署' }));
    await waitFor(() => expect(call).toHaveBeenCalledWith('custom.save', expect.objectContaining({
      name: 'orders-service',
      kind: 'GENERIC',
    })));
  });

  it('支持新增、编辑与删除多端口映射（含 TCP/UDP 与留空宿主机端口），实时同步到预览与打包请求', async () => {
    const builtTask: ImageTask = {
      id: 'img-task-ports',
      kind: 'build',
      state: 'succeeded',
      stage: 'succeeded',
      percent: 100,
      message: '完成',
      createdAt: '2026-12-09T06:00:00Z',
      updatedAt: '2026-12-09T06:01:00Z',
      seq: 2,
      imageRef: 'orders-service:1.0.0',
      targetArch: 'arm64',
      engineMode: 'local',
      outputName: 'orders-service-1.0.0-arm64.tar.gz',
      outputBytes: 2048,
      outputSha256: 'd'.repeat(64),
    };
    const previewSpecs: ImageBuildSpec[] = [];
    const buildSpecs: ImageBuildSpec[] = [];
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'dialog.pick': params => {
        const { purpose } = params as { purpose: string };
        if (purpose === 'imageSourceFile') return { token: 'E'.repeat(43), name: 'orders-service.jar' };
        if (purpose === 'imageExport') return { token: 'F'.repeat(43), name: 'orders-service-1.0.0-arm64.tar.gz' };
        return null;
      },
      'image.inspect': () => jarInspection,
      'image.preview': params => {
        const { spec } = params as { spec: ImageBuildSpec };
        previewSpecs.push(spec);
        return samplePreview;
      },
      'image.build': params => {
        const { spec } = params as { spec: ImageBuildSpec };
        buildSpecs.push(spec);
        return { taskId: builtTask.id };
      },
      'image.task.get': () => ({ task: builtTask, logs: [] }),
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(within(screen.getByLabelText('来源识别结果')).getByText(/Spring Boot JAR/)).toBeTruthy());

    // Add a 2nd port mapping: host 19090 -> container 9090 / UDP.
    fireEvent.click(screen.getByRole('button', { name: '添加端口映射' }));
    fireEvent.change(screen.getByLabelText('第 2 条宿主机端口'), { target: { value: '19090' } });
    fireEvent.change(screen.getByLabelText('第 2 条容器端口'), { target: { value: '9090' } });
    fireEvent.change(screen.getByLabelText('第 2 条协议'), { target: { value: 'udp' } });

    // Add a 3rd port mapping with blank hostPort (defaults to containerPort 7070 / TCP).
    fireEvent.click(screen.getByRole('button', { name: '添加端口映射' }));
    fireEvent.change(screen.getByLabelText('第 3 条宿主机端口'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('第 3 条容器端口'), { target: { value: '7070' } });

    await waitFor(() => {
      const latest = previewSpecs[previewSpecs.length - 1];
      expect(latest?.ports).toEqual([
        { hostPort: 8080, containerPort: 8080, protocol: 'tcp' },
        { hostPort: 19090, containerPort: 9090, protocol: 'udp' },
        { containerPort: 7070, protocol: 'tcp' },
      ]);
      expect(latest?.port).toBe(8080);
    });

    // Remove the 3rd mapping and submit build.
    fireEvent.click(screen.getByRole('button', { name: '删除第 3 条端口映射' }));
    await waitFor(() => {
      const latest = previewSpecs[previewSpecs.length - 1];
      expect(latest?.ports).toEqual([
        { hostPort: 8080, containerPort: 8080, protocol: 'tcp' },
        { hostPort: 19090, containerPort: 9090, protocol: 'udp' },
      ]);
    });

    fireEvent.click(screen.getByRole('button', { name: '选择导出位置并打包' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(confirmDialog.textContent).toContain('8080→8080/tcp, 19090→9090/udp');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认开始打包' }));

    await waitFor(() => expect(buildSpecs.length).toBe(1));
    expect(buildSpecs[0].ports).toEqual([
      { hostPort: 8080, containerPort: 8080, protocol: 'tcp' },
      { hostPort: 19090, containerPort: 9090, protocol: 'udp' },
    ]);
    expect(buildSpecs[0].port).toBe(8080);
  });

  it('全部移除端口映射时展示无端口映射提示并提交空 ports 数组', async () => {
    const previewSpecs: ImageBuildSpec[] = [];
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'dialog.pick': params => {
        const { purpose } = params as { purpose: string };
        if (purpose === 'imageSourceFile') return { token: 'G'.repeat(43), name: 'orders-service.jar' };
        if (purpose === 'imageExport') return { token: 'H'.repeat(43), name: 'orders-service-1.0.0-arm64.tar.gz' };
        return null;
      },
      'image.inspect': () => jarInspection,
      'image.preview': params => {
        const { spec } = params as { spec: ImageBuildSpec };
        previewSpecs.push(spec);
        return samplePreview;
      },
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(screen.getByLabelText('来源识别结果')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '删除第 1 条端口映射' }));
    expect(screen.getByText(/无端口映射/)).toBeTruthy();

    await waitFor(() => {
      const latest = previewSpecs[previewSpecs.length - 1];
      expect(latest?.ports).toEqual([]);
      expect(latest?.port).toBeUndefined();
    });

    fireEvent.click(screen.getByRole('button', { name: '选择导出位置并打包' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(confirmDialog.textContent).toContain('无端口映射');
  });

  it('载入仅有旧 port 字段的已保存方案时自动补齐 ports 回显，切换项目类型同步默认端口', async () => {
    const legacyProfile: ImageBuildProfile = {
      id: 'prof-legacy',
      name: '旧版订单服务方案',
      description: '仅包含旧单 port 字段',
      lastSourceName: 'legacy.jar',
      spec: {
        projectKind: 'java-jar',
        imageName: 'legacy-order',
        imageTag: '0.9.0',
        targetArch: 'amd64',
        engineMode: 'local',
        archiveFormat: 'tar.gz',
        baseImage: 'eclipse-temurin:17-jre',
        port: 9001,
      },
      updatedAt: '2026-12-01T08:00:00Z',
    };
    const previewSpecs: ImageBuildSpec[] = [];
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [legacyProfile],
      'image.task.list': () => [],
      'image.preview': params => {
        const { spec } = params as { spec: ImageBuildSpec };
        previewSpecs.push(spec);
        return samplePreview;
      },
    });

    render(<WorkspacePane api={api} pane="images" hosts={[x64Host]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('tab', { name: /已保存方案/ }));
    await waitFor(() => expect(screen.getByText('旧版订单服务方案')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '载入参数' }));
    await waitFor(() => expect((screen.getByLabelText('第 1 条宿主机端口') as HTMLInputElement).value).toBe('9001'));
    expect((screen.getByLabelText('第 1 条容器端口') as HTMLInputElement).value).toBe('9001');
    expect((screen.getByLabelText('第 1 条协议') as HTMLSelectElement).value).toBe('tcp');

    await waitFor(() => {
      const latest = previewSpecs[previewSpecs.length - 1];
      expect(latest?.ports).toEqual([{ hostPort: 9001, containerPort: 9001, protocol: 'tcp' }]);
      expect(latest?.port).toBe(9001);
    });

    // Switching project kind updates default port mapping accordingly.
    fireEvent.change(screen.getByLabelText('项目类型'), { target: { value: 'frontend-static' } });
    expect((screen.getByLabelText('第 1 条宿主机端口') as HTMLInputElement).value).toBe('80');
    expect((screen.getByLabelText('第 1 条容器端口') as HTMLInputElement).value).toBe('80');
  });

  it('image-meta 端口辅助函数覆盖兼容旧字段、显式空数组、冲突检测与摘要格式化', () => {
    const base = defaultSpec();
    expect(base.port).toBe(8080);
    expect(base.ports).toEqual([{ hostPort: 8080, containerPort: 8080, protocol: 'tcp' }]);

    const nodeSpec = applyKindDefaults(base, 'node-backend');
    expect(nodeSpec.port).toBe(3000);
    expect(nodeSpec.ports).toEqual([{ hostPort: 3000, containerPort: 3000, protocol: 'tcp' }]);

    const legacyOnly: ImageBuildSpec = { ...base, port: 8888 };
    delete legacyOnly.ports;
    expect(normalizeSpecPorts(legacyOnly)).toEqual([{ hostPort: 8888, containerPort: 8888, protocol: 'tcp' }]);
    expect(normalizeSpecPorts({ ...base, ports: [] })).toEqual([]);

    expect(validatePortMappings([
      { hostPort: 8080, containerPort: 8080, protocol: 'tcp' },
      { hostPort: 8080, containerPort: 9090, protocol: 'tcp' },
    ])).toContain('重复映射');
    expect(validatePortMappings([
      { hostPort: 8080, containerPort: 8080, protocol: 'tcp' },
      { hostPort: 8080, containerPort: 8080, protocol: 'udp' },
    ])).toBe('');

    expect(formatPortMappingsSummary([])).toBe('无端口映射');
    expect(formatPortMappingsSummary([
      { hostPort: 8080, containerPort: 8080, protocol: 'tcp' },
      { hostPort: 19090, containerPort: 9090, protocol: 'tcp' },
    ])).toBe('8080→8080/tcp, 19090→9090/tcp');
  });

  it('支持切换系统代理模式并调用 settings.get 回显已配置与未配置状态', async () => {
    let settingsResponse: Settings = {
      theme: 'dark',
      connectionTimeoutSeconds: 15,
      retryCount: 2,
      retryIntervalSeconds: 2,
      maxConcurrentHosts: 4,
      repositoryUrl: '',
      updateCheckUrl: '',
      proxyUrl: 'https://ops@corp-proxy.local:8443',
      cacheLimitMiB: 2048,
      proxyPasswordSet: true,
    };
    const buildRequests: unknown[] = [];
    const builtTask: ImageTask = {
      id: 'img-task-sysproxy',
      kind: 'build',
      state: 'succeeded',
      stage: 'succeeded',
      percent: 100,
      message: '完成',
      createdAt: '2026-12-09T06:00:00Z',
      updatedAt: '2026-12-09T06:01:00Z',
      seq: 2,
      imageRef: 'orders-service:1.0.0',
      targetArch: 'arm64',
      engineMode: 'local',
      spec: { ...jarInspection.suggestedSpec, proxy: { mode: 'system' } },
    };
    const { api, call } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'settings.get': () => settingsResponse,
      'dialog.pick': params => {
        const { purpose } = params as { purpose: string };
        if (purpose === 'imageSourceFile') return { token: 'I'.repeat(43), name: 'orders-service.jar' };
        if (purpose === 'imageExport') return { token: 'J'.repeat(43), name: 'orders-service-1.0.0-arm64.tar.gz' };
        return null;
      },
      'image.inspect': () => jarInspection,
      'image.preview': () => samplePreview,
      'image.build': params => {
        buildRequests.push(params);
        return { taskId: builtTask.id };
      },
      'image.task.get': () => ({ task: builtTask, logs: [] }),
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(screen.getByLabelText('来源识别结果')).toBeTruthy());

    // Default mode is none: settings.get should not be called yet.
    expect(call).not.toHaveBeenCalledWith('settings.get', expect.anything());

    // Switch to system proxy mode -> configured state.
    fireEvent.change(screen.getByLabelText('代理模式'), { target: { value: 'system' } });
    await waitFor(() => expect(call).toHaveBeenCalledWith('settings.get', {}));
    const statusBox = await screen.findByLabelText('系统代理状态');
    expect(statusBox.textContent).toContain('https://ops@corp-proxy.local:8443');
    expect(statusBox.textContent).toContain('已设置系统代理密码');

    const buildButton = screen.getByRole('button', { name: '选择导出位置并打包' }) as HTMLButtonElement;
    expect(buildButton.disabled).toBe(false);

    // Simulate unconfigured system proxy after refreshing settings.
    settingsResponse = { ...settingsResponse, proxyUrl: '', proxyPasswordSet: false };
    fireEvent.click(screen.getByRole('button', { name: '刷新系统代理' }));
    await waitFor(() => expect(screen.getByText(/尚未配置全局代理地址/)).toBeTruthy());
    expect((screen.getByRole('button', { name: '选择导出位置并打包' }) as HTMLButtonElement).disabled).toBe(true);

    // Restore configured system proxy and confirm build summary + payload.
    settingsResponse = { ...settingsResponse, proxyUrl: 'https://ops@corp-proxy.local:8443', proxyPasswordSet: true };
    fireEvent.click(screen.getByRole('button', { name: '刷新系统代理' }));
    await waitFor(() => expect(screen.getByLabelText('系统代理状态')).toBeTruthy());
    await waitFor(() => expect((screen.getByRole('button', { name: '选择导出位置并打包' }) as HTMLButtonElement).disabled).toBe(false));

    fireEvent.click(screen.getByRole('button', { name: '选择导出位置并打包' }));
    const confirmDialog = await screen.findByRole('dialog');
    expect(confirmDialog.textContent).toContain('复用系统设置代理（https://ops@corp-proxy.local:8443 · 已配置系统代理密码）');
    fireEvent.click(within(confirmDialog).getByRole('button', { name: '确认开始打包' }));

    await waitFor(() => expect(buildRequests.length).toBe(1));
    const req = buildRequests[0] as Record<string, unknown>;
    expect(req.proxyPassword).toBeUndefined();
    expect((req.spec as ImageBuildSpec).proxy).toEqual({ mode: 'system' });
  });

  it('拦截自定义代理嵌入密码、非法镜像加速源与密码缺少用户名，并保障草稿不触发 preview BAD_PARAMS', async () => {
    const previewPayloads: Array<{ spec: ImageBuildSpec }> = [];
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'dialog.pick': params => {
        const { purpose } = params as { purpose: string };
        if (purpose === 'imageSourceFile') return { token: 'K'.repeat(43), name: 'orders-service.jar' };
        return null;
      },
      'image.inspect': () => jarInspection,
      'image.preview': params => {
        const payload = params as { spec: ImageBuildSpec };
        previewPayloads.push(payload);
        return {
          ...samplePreview,
          dockerfile: payload.spec.registryMirror
            ? `FROM ${payload.spec.registryMirror}/library/eclipse-temurin:17-jre\n`
            : samplePreview.dockerfile,
        };
      },
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(screen.getByLabelText('来源识别结果')).toBeTruthy());
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览')).toBeTruthy());

    // Switch to custom mode without filling proxy URL -> blocks build.
    fireEvent.change(screen.getByLabelText('代理模式'), { target: { value: 'custom' } });
    expect(screen.getByText(/请至少填写「代理地址」或「HTTPS 代理」/)).toBeTruthy();
    expect((screen.getByRole('button', { name: '选择导出位置并打包' }) as HTMLButtonElement).disabled).toBe(true);

    // Embedded password in proxy URL -> inline error, blocks build, and omitted from image.preview.
    const proxyInput = screen.getByLabelText('代理地址');
    fireEvent.change(proxyInput, { target: { value: 'http://user:secret123@proxy.corp:8080' } });
    expect(screen.getByText(/禁止在代理地址中直接嵌入密码/)).toBeTruthy();
    expect(proxyInput.getAttribute('aria-invalid')).toBe('true');
    expect((screen.getByRole('button', { name: '选择导出位置并打包' }) as HTMLButtonElement).disabled).toBe(true);

    // Invalid registryMirror (http://) -> inline error and omitted from image.preview.
    const mirrorInput = screen.getByLabelText('镜像加速前缀（可选）');
    fireEvent.change(mirrorInput, { target: { value: 'http://insecure.mirror.local' } });
    expect(screen.getByText(/镜像加速前缀不支持 http:\/\//)).toBeTruthy();
    expect(mirrorInput.getAttribute('aria-invalid')).toBe('true');

    // Fix mirror with leading/trailing spaces -> trimmed and reflected in Dockerfile preview!
    fireEvent.change(mirrorInput, { target: { value: '  docker.m.daocloud.io  ' } });
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览').textContent).toContain('docker.m.daocloud.io/library/eclipse-temurin:17-jre'));
    // Verify none of the preview calls ever carried the embedded-password URL or insecure http:// mirror.
    for (const callPayload of previewPayloads) {
      expect(callPayload.spec.proxy?.httpProxy ?? '').not.toContain('secret123');
      expect(callPayload.spec.registryMirror ?? '').not.toContain('http://');
      expect(Object.hasOwn(callPayload, 'proxyPassword')).toBe(false);
      expect(Object.hasOwn(callPayload.spec, 'proxyPassword')).toBe(false);
    }

    // Valid proxy without username@ + filled one-time password -> inline pairing error, blocks build.
    fireEvent.change(proxyInput, { target: { value: 'http://127.0.0.1:7890' } });
    const pwdInput = screen.getByLabelText('代理密码（仅本次打包有效，可选）');
    fireEvent.change(pwdInput, { target: { value: 'OneTimePwd!99' } });
    expect(screen.getByText(/代理地址未包含用户名/)).toBeTruthy();
    expect(pwdInput.getAttribute('aria-invalid')).toBe('true');
    expect((screen.getByRole('button', { name: '选择导出位置并打包' }) as HTMLButtonElement).disabled).toBe(true);

    // Add username@ -> pairing becomes valid and build button unlocks.
    fireEvent.change(proxyInput, { target: { value: 'http://alice@proxy.corp:8080' } });
    await waitFor(() => expect((screen.getByRole('button', { name: '选择导出位置并打包' }) as HTMLButtonElement).disabled).toBe(false));
  });

  it('严格隔离代理密码：preview 与 profile.save 绝不携带密码，build 仅顶层发送，确认弹窗与错误文案均脱敏且提交后清空', async () => {
    const rawSecret = 'MyTopSecret#2026!';
    const previewCalls: unknown[] = [];
    const profileSaveCalls: unknown[] = [];
    const buildCalls: unknown[] = [];
    let failBuild = true;
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.profile.save': params => {
        profileSaveCalls.push(params);
        return { ...(params as ImageBuildProfile), id: 'prof-proxy-1' };
      },
      'image.task.list': () => [],
      'dialog.pick': params => {
        const { purpose } = params as { purpose: string };
        if (purpose === 'imageSourceFile') return { token: 'L'.repeat(43), name: 'orders-service.jar' };
        if (purpose === 'imageExport') return { token: 'M'.repeat(43), name: 'orders-service-1.0.0-arm64.tar.gz' };
        return null;
      },
      'image.inspect': () => jarInspection,
      'image.preview': params => {
        previewCalls.push(params);
        return samplePreview;
      },
      'image.build': params => {
        buildCalls.push(params);
        if (failBuild) {
          throw new Error(`代理认证失败：${rawSecret} / ${encodeURIComponent(rawSecret)}`);
        }
        return { taskId: 'task-proxy-ok' };
      },
      'image.task.get': () => ({
        task: {
          id: 'task-proxy-ok', kind: 'build', state: 'running', stage: 'pulling', percent: 20,
          message: '正在拉取基础镜像', createdAt: '2026-12-09T06:00:00Z', updatedAt: '2026-12-09T06:00:05Z',
          seq: 2, imageRef: 'orders-service:1.0.0', targetArch: 'arm64', engineMode: 'local',
        },
        logs: [],
      }),
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(screen.getByLabelText('来源识别结果')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('代理模式'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('代理地址'), { target: { value: 'http://alice@proxy.corp:8080' } });
    fireEvent.change(screen.getByLabelText('绕过代理（NO_PROXY，可选）'), { target: { value: 'localhost,.internal' } });
    fireEvent.change(screen.getByLabelText('镜像加速前缀（可选）'), { target: { value: 'harbor.local/dockerhub' } });
    const pwdInput = screen.getByLabelText('代理密码（仅本次打包有效，可选）') as HTMLInputElement;
    fireEvent.change(pwdInput, { target: { value: rawSecret } });

    // Save profile -> saves proxy & registryMirror, NEVER proxyPassword.
    fireEvent.click(screen.getByRole('button', { name: '保存为方案' }));
    fireEvent.change(screen.getByPlaceholderText(/订单服务 ARM64/), { target: { value: '内网代理方案' } });
    fireEvent.click(screen.getByRole('button', { name: '确认保存方案' }));
    await waitFor(() => expect(profileSaveCalls.length).toBe(1));
    expect(JSON.stringify(profileSaveCalls[0])).not.toContain(rawSecret);
    expect(JSON.stringify(profileSaveCalls[0])).not.toContain('proxyPassword');
    expect((profileSaveCalls[0] as ImageBuildProfile).spec.proxy).toEqual({
      mode: 'custom',
      httpProxy: 'http://alice@proxy.corp:8080',
      noProxy: 'localhost,.internal',
    });
    expect((profileSaveCalls[0] as ImageBuildProfile).spec.registryMirror).toBe('harbor.local/dockerhub');

    // Wait for debounced preview and assert password never appears in any preview call.
    await waitFor(() => expect(previewCalls.some(c => JSON.stringify(c).includes('harbor.local/dockerhub'))).toBe(true));
    for (const p of previewCalls) {
      expect(JSON.stringify(p)).not.toContain(rawSecret);
      expect(JSON.stringify(p)).not.toContain('proxyPassword');
    }

    // Open build confirmation dialog -> redacted summary, never raw password.
    fireEvent.click(screen.getByRole('button', { name: '选择导出位置并打包' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('http://alice@proxy.corp:8080');
    expect(dialog.textContent).toContain('已填写一次性密码');
    expect(dialog.textContent).toContain('harbor.local/dockerhub');
    expect(dialog.textContent).not.toContain(rawSecret);

    // Submit build (1st attempt rejects with secret in error) -> payload sends proxyPassword ONLY at top level,
    // input clears immediately, and error alert redacts both raw and URL-encoded secret!
    fireEvent.click(within(dialog).getByRole('button', { name: '确认开始打包' }));
    await waitFor(() => expect(buildCalls.length).toBe(1));
    const buildPayload = buildCalls[0] as { spec: Record<string, unknown>; proxyPassword?: string };
    expect(buildPayload.proxyPassword).toBe(rawSecret);
    expect(Object.hasOwn(buildPayload.spec, 'proxyPassword')).toBe(false);
    expect(JSON.stringify(buildPayload.spec)).not.toContain(rawSecret);
    expect(pwdInput.value).toBe('');

    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('[已脱敏]');
    expect(alert.textContent).not.toContain(rawSecret);
    expect(alert.textContent).not.toContain(encodeURIComponent(rawSecret));

    // 2nd attempt succeeds without password (since input was cleared).
    failBuild = false;
    fireEvent.click(screen.getByRole('button', { name: '选择导出位置并打包' }));
    const dialog2 = await screen.findByRole('dialog');
    expect(dialog2.textContent).not.toContain('已填写一次性密码');
    fireEvent.click(within(dialog2).getByRole('button', { name: '确认开始打包' }));
    await waitFor(() => expect(buildCalls.length).toBe(2));
    expect((buildCalls[1] as Record<string, unknown>).proxyPassword).toBeUndefined();
  });

  it('切换源码、切换应用类型保留代理与镜像加速，载入已保存方案恢复代理配置并清空一次性密码', async () => {
    const savedProfile: ImageBuildProfile = {
      id: 'prof-custom-proxy',
      name: '带代理的 Go 方案',
      description: '公司代理 + 加速源',
      lastSourceName: 'go-app',
      spec: {
        projectKind: 'go-source',
        imageName: 'go-api',
        imageTag: '2.0.0',
        targetArch: 'arm64',
        engineMode: 'local',
        archiveFormat: 'tar.gz',
        baseImage: 'alpine:3.20',
        builderImage: 'golang:1.24-alpine',
        port: 8080,
        proxy: {
          mode: 'custom',
          httpProxy: 'socks5://corp@10.1.2.3:1080',
          noProxy: 'localhost,.corp.local',
        },
        registryMirror: 'docker.m.daocloud.io',
      },
      updatedAt: '2026-12-10T08:00:00Z',
    };
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [savedProfile],
      'image.task.list': () => [],
      'dialog.pick': params => {
        const { purpose } = params as { purpose: string };
        if (purpose === 'imageSourceFile') return { token: 'N'.repeat(43), name: 'orders-service.jar' };
        return null;
      },
      'image.inspect': () => jarInspection,
      'image.preview': () => samplePreview,
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    // Configure proxy, password, and mirror before picking source & switching kind.
    fireEvent.change(screen.getByLabelText('代理模式'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('代理地址'), { target: { value: 'http://bob@proxy.local:7890' } });
    fireEvent.change(screen.getByLabelText('镜像加速前缀（可选）'), { target: { value: 'harbor.local/hub' } });
    fireEvent.change(screen.getByLabelText('代理密码（仅本次打包有效，可选）'), { target: { value: 'TempPass123' } });

    // Pick source -> preserves proxy & registryMirror.
    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(screen.getByLabelText('来源识别结果')).toBeTruthy());
    expect((screen.getByLabelText('代理模式') as HTMLSelectElement).value).toBe('custom');
    expect((screen.getByLabelText('代理地址') as HTMLInputElement).value).toBe('http://bob@proxy.local:7890');
    expect((screen.getByLabelText('镜像加速前缀（可选）') as HTMLInputElement).value).toBe('harbor.local/hub');

    // Switch project kind -> preserves proxy & registryMirror.
    fireEvent.change(screen.getByLabelText('项目类型'), { target: { value: 'node-backend' } });
    expect((screen.getByLabelText('代理模式') as HTMLSelectElement).value).toBe('custom');
    expect((screen.getByLabelText('代理地址') as HTMLInputElement).value).toBe('http://bob@proxy.local:7890');
    expect((screen.getByLabelText('镜像加速前缀（可选）') as HTMLInputElement).value).toBe('harbor.local/hub');

    // Load saved profile -> restores profile's proxy & mirror AND resets one-time password to empty.
    fireEvent.click(screen.getByRole('tab', { name: /已保存方案/ }));
    await waitFor(() => expect(screen.getByText('带代理的 Go 方案')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '载入参数' }));

    await waitFor(() => expect((screen.getByLabelText('代理地址') as HTMLInputElement).value).toBe('socks5://corp@10.1.2.3:1080'));
    expect((screen.getByLabelText('绕过代理（NO_PROXY，可选）') as HTMLInputElement).value).toBe('localhost,.corp.local');
    expect((screen.getByLabelText('镜像加速前缀（可选）') as HTMLInputElement).value).toBe('docker.m.daocloud.io');
    expect((screen.getByLabelText('代理密码（仅本次打包有效，可选）') as HTMLInputElement).value).toBe('');
  });

  it('任务详情面板正确渲染 pulling 阶段标签与脱敏后的代理/镜像加速源摘要', async () => {
    const pullingTask: ImageTask = {
      id: 'img-task-pulling',
      kind: 'build',
      state: 'running',
      stage: 'pulling',
      percent: 25,
      message: '正在经代理拉取 eclipse-temurin:17-jre（linux/arm64）',
      createdAt: '2026-12-10T09:00:00Z',
      updatedAt: '2026-12-10T09:00:10Z',
      seq: 4,
      imageRef: 'orders-service:1.0.0',
      targetArch: 'arm64',
      engineMode: 'local',
      spec: {
        ...jarInspection.suggestedSpec,
        proxy: {
          mode: 'custom',
          httpProxy: 'http://ops@proxy.corp:8080',
          noProxy: 'localhost,.internal',
        },
        registryMirror: 'docker.m.daocloud.io',
      },
    };
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [pullingTask],
      'image.task.get': () => ({
        task: pullingTask,
        logs: [{ seq: 3, text: '[pull] 通过代理拉取基础镜像 linux/arm64', at: '2026-12-10T09:00:08Z' }],
      }),
      'image.preview': () => samplePreview,
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('tab', { name: /任务与分发/ }));
    await waitFor(() => expect(screen.getByText('orders-service:1.0.0')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '日志' }));

    await waitFor(() => expect(screen.getByText(/经代理拉取基础镜像/)).toBeTruthy());
    expect(screen.getByText(/自定义代理（http:\/\/ops@proxy\.corp:8080 · 绕过: localhost,\.internal）/)).toBeTruthy();
    expect(screen.getByText('docker.m.daocloud.io')).toBeTruthy();
  });

  it('image-meta 代理与加速源校验、清理、脱敏与摘要纯函数覆盖边界用例', () => {
    expect(stageText('pulling')).toBe('经代理拉取基础镜像');

    const withProxy: ImageBuildSpec = {
      ...defaultSpec(),
      proxy: { mode: 'custom', httpProxy: 'http://127.0.0.1:7890', noProxy: 'localhost' },
      registryMirror: 'docker.m.daocloud.io',
    };
    const switched = applyKindDefaults(withProxy, 'go-source');
    expect(switched.proxy).toEqual(withProxy.proxy);
    expect(switched.registryMirror).toBe('docker.m.daocloud.io');

    // Proxy URL validation
    expect(validateImageProxyUrl('')).toBe('');
    expect(validateImageProxyUrl('http://127.0.0.1:7890')).toBe('');
    expect(validateImageProxyUrl('https://alice@proxy.corp:8443')).toBe('');
    expect(validateImageProxyUrl('socks5://[::1]:1080')).toBe('');
    expect(validateImageProxyUrl('socks5h://user@proxy.corp:1080/')).toBe('');
    expect(validateImageProxyUrl('http://user:pass@proxy.corp:8080')).toContain('禁止在代理地址中直接嵌入密码');
    expect(validateImageProxyUrl('http://user:@proxy.corp:8080')).toContain('禁止在代理地址中直接嵌入密码');
    expect(validateImageProxyUrl('http://:pass@proxy.corp:8080')).toContain('禁止在代理地址中直接嵌入密码');
    expect(validateImageProxyUrl('http://127.0.0.1:7890/path')).toContain('不能包含路径');
    expect(validateImageProxyUrl('http://127.0.0.1:7890?a=1')).toContain('查询参数');
    expect(validateImageProxyUrl('ftp://127.0.0.1:21')).toContain('不受支持');
    expect(validateImageProxyUrl('http://127.0.0.1:70000')).toContain('端口无效');

    // Username detection
    expect(proxyUrlHasUsername('http://alice@proxy.corp:8080')).toBe(true);
    expect(proxyUrlHasUsername('http://127.0.0.1:7890')).toBe(false);
    expect(proxyUrlHasUsername('http://alice:secret@proxy.corp:8080')).toBe(false);

    // NO_PROXY validation
    expect(validateImageNoProxy('localhost,127.0.0.1,.internal,10.0.0.0/8,[::1]')).toBe('');
    expect(validateImageNoProxy('localhost;rm -rf /')).toContain('不允许的特殊字符');
    expect(validateImageNoProxy('localhost\n127.0.0.1')).toContain('控制字符');

    // Registry mirror validation
    expect(validateImageRegistryMirror('')).toBe('');
    expect(validateImageRegistryMirror('docker.m.daocloud.io')).toBe('');
    expect(validateImageRegistryMirror('  https://harbor.local:8443/dockerhub/  ')).toBe('');
    expect(validateImageRegistryMirror('http://docker.m.daocloud.io')).toContain('不支持 http://');
    expect(validateImageRegistryMirror('user@docker.m.daocloud.io')).toContain('凭据');
    expect(validateImageRegistryMirror('harbor.local/../evil')).toContain('..');
    expect(validateImageRegistryMirror('harbor.local/a?b=1')).toContain('查询参数');

    // Sanitize for preview drops invalid drafts and strips password/whitespace
    const dirtySpec = {
      ...defaultSpec(),
      proxy: { mode: 'custom' as const, httpProxy: 'http://user:secret@bad:8080', noProxy: '  localhost  ' },
      registryMirror: '  docker.m.daocloud.io  ',
      proxyPassword: 'leaked',
    } as unknown as ImageBuildSpec;
    const previewSafe = sanitizeImageSpec(dirtySpec, { dropInvalidNetwork: true });
    expect(previewSafe.proxy).toEqual({ mode: 'custom', noProxy: 'localhost' });
    expect(previewSafe.registryMirror).toBe('docker.m.daocloud.io');
    expect(Object.hasOwn(previewSafe, 'proxyPassword')).toBe(false);

    // Validation + summaries + redaction
    const badNet = validateImageNetwork(
      { ...defaultSpec(), proxy: { mode: 'custom', httpProxy: 'http://127.0.0.1:7890' } },
      'secret!',
    );
    expect(badNet.proxyPasswordError).toContain('未包含用户名');
    expect(badNet.buildError).toBeTruthy();

    expect(formatProxySummary(undefined)).toBe('不使用代理（直连）');
    expect(formatProxySummary({ mode: 'custom', httpProxy: 'http://user:leak@proxy:8080' }, { hasOneTimePassword: true }))
      .toBe('自定义代理（http://user:[已脱敏]@proxy:8080 · 已填写一次性密码）');
    expect(formatRegistryMirrorSummary('')).toBe('未配置（默认源）');
    expect(formatRegistryMirrorSummary('docker.m.daocloud.io')).toBe('docker.m.daocloud.io');
    expect(redactSecretText('err s#1 and s%231', ['s#1'])).toBe('err [已脱敏] and [已脱敏]');
  });

  it('按应用文件（JAR / Python / glibc ELF）展示推荐基础镜像快捷项，点击立即更新并刷新 Dockerfile 预览且不自动访问 Docker Hub', async () => {
    const inspections: ImageSourceInspection[] = [
      jarInspection,
      {
        sourceName: 'app.py',
        isDirectory: false,
        detectedKind: 'python-backend',
        candidateKinds: ['python-backend'],
        hasDockerfile: false,
        detectedRuntime: 'Python 3.11 脚本',
        fileCount: 1,
        estimatedBytes: 2048,
        suggestedSpec: {
          projectKind: 'python-backend',
          imageName: 'py-app',
          imageTag: '1.0.0',
          targetArch: 'amd64',
          engineMode: 'local',
          archiveFormat: 'tar.gz',
          baseImage: 'python:3.11-slim',
          port: 8000,
          startCommand: 'python app.py',
        },
        warnings: [],
      },
      {
        sourceName: 'server-linux',
        isDirectory: false,
        detectedKind: 'go-binary',
        candidateKinds: ['go-binary'],
        hasDockerfile: false,
        detectedArch: 'amd64',
        detectedRuntime: 'Linux ELF 可执行文件（amd64 · glibc 动态链接）',
        fileCount: 1,
        estimatedBytes: 8 * 1024 * 1024,
        suggestedSpec: {
          projectKind: 'go-binary',
          imageName: 'server-linux',
          imageTag: '1.0.0',
          targetArch: 'amd64',
          engineMode: 'local',
          archiveFormat: 'tar.gz',
          baseImage: 'debian:bookworm-slim',
          port: 8080,
        },
        warnings: ['检测到 glibc 动态链接，默认推荐 Debian Slim'],
      },
    ];
    let pickIdx = 0;
    const { api, call } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'dialog.pick': () => {
        const current = inspections[pickIdx];
        return { token: String(pickIdx + 1).repeat(43), name: current.sourceName };
      },
      'image.inspect': () => inspections[pickIdx],
      'image.preview': params => {
        const { spec } = params as { spec: ImageBuildSpec };
        return {
          ...samplePreview,
          dockerfile: `FROM ${spec.baseImage}\n`,
        };
      },
    });

    render(<WorkspacePane api={api} pane="images" hosts={[x64Host]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    // Mounting must never call image.hub.* automatically.
    expect(call).not.toHaveBeenCalledWith('image.hub.search', expect.anything());
    expect(call).not.toHaveBeenCalledWith('image.hub.tags', expect.anything());

    // 1) JAR inspection -> click eclipse-temurin:17-jre-alpine chip.
    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(within(screen.getByLabelText('来源识别结果')).getByText(/Spring Boot JAR/)).toBeTruthy());
    const jarChips = screen.getByRole('group', { name: '适配当前应用的推荐镜像' });
    fireEvent.click(within(jarChips).getByRole('button', { name: 'eclipse-temurin:17-jre-alpine' }));
    expect((screen.getByLabelText('运行基础镜像') as HTMLInputElement).value).toBe('eclipse-temurin:17-jre-alpine');
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览').textContent).toContain('FROM eclipse-temurin:17-jre-alpine'));

    // 2) Python inspection -> shows python:3.11-slim & oven/bun NOT present.
    pickIdx = 1;
    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(within(screen.getByLabelText('来源识别结果')).getByText(/Python 3\.11/)).toBeTruthy());
    const pyChips = screen.getByRole('group', { name: '适配当前应用的推荐镜像' });
    expect(within(pyChips).getByRole('button', { name: 'python:3.11-slim' })).toBeTruthy();
    fireEvent.click(within(pyChips).getByRole('button', { name: 'python:3.11-alpine' }));
    expect((screen.getByLabelText('运行基础镜像') as HTMLInputElement).value).toBe('python:3.11-alpine');
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览').textContent).toContain('FROM python:3.11-alpine'));

    // 3) glibc ELF -> debian:bookworm-slim recommended first and ubuntu:24.04 clickable.
    pickIdx = 2;
    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(within(screen.getByLabelText('来源识别结果')).getByText(/Linux ELF 可执行文件（amd64 · glibc 动态链接）/)).toBeTruthy());
    const elfChips = screen.getByRole('group', { name: '适配当前应用的推荐镜像' });
    expect(within(elfChips).getAllByRole('button')[0].textContent).toBe('debian:bookworm-slim');
    fireEvent.click(within(elfChips).getByRole('button', { name: 'ubuntu:24.04' }));
    expect((screen.getByLabelText('运行基础镜像') as HTMLInputElement).value).toBe('ubuntu:24.04');
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览').textContent).toContain('FROM ubuntu:24.04'));

    // Still zero automatic Docker Hub RPCs.
    expect(call).not.toHaveBeenCalledWith('image.hub.search', expect.anything());
    expect(call).not.toHaveBeenCalledWith('image.hub.tags', expect.anything());
  });

  it('从 Docker Hub 选择弹窗支持搜索仓库、筛选标签、禁用不支持 ARM64 的标签，并回填确认镜像与刷新预览', async () => {
    const searchCalls: Array<Record<string, unknown>> = [];
    const tagCalls: Array<Record<string, unknown>> = [];
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'dialog.pick': () => ({ token: 'P'.repeat(43), name: 'orders-service.jar' }),
      'image.inspect': () => jarInspection,
      'image.preview': params => {
        const { spec } = params as { spec: ImageBuildSpec };
        return { ...samplePreview, dockerfile: `FROM ${spec.baseImage}\n` };
      },
      'image.hub.search': params => {
        const p = params as Record<string, unknown>;
        searchCalls.push(p);
        const query = String(p.query ?? '').trim();
        const recommended = recommendedBaseImagesFor('java-jar', 'runtime', 'JDK 17');
        if (!query) {
          const result: ImageHubSearchResult = {
            query: '', source: 'live', totalCount: recommended.length, page: 1, hasMore: false,
            recommended, items: recommended,
          };
          return result;
        }
        const result: ImageHubSearchResult = {
          query, source: 'live', totalCount: 1, page: 1, hasMore: false, recommended,
          items: [{
            repository: 'azul/zulu-openjdk-alpine',
            namespace: 'azul',
            name: 'zulu-openjdk-alpine',
            description: 'Azul Zulu OpenJDK Alpine 镜像',
            isOfficial: false,
            starCount: 260,
            pullCount: 120_000_000,
            recommended: true,
            recommendedReason: '精简 Alpine JDK 17',
            suggestedTags: ['17-jre', '17'],
          }],
        };
        return result;
      },
      'image.hub.tags': params => {
        const p = params as Record<string, unknown>;
        tagCalls.push(p);
        const repo = String(p.repository ?? '');
        const query = String(p.query ?? '');
        if (repo === 'azul/zulu-openjdk-alpine') {
          const allTags = [
            {
              name: '17-amd64-only',
              fullRef: 'azul/zulu-openjdk-alpine:17-amd64-only',
              sizeBytes: 98 * 1024 * 1024,
              lastUpdated: '2026-12-01T00:00:00Z',
              platforms: [{ os: 'linux', architecture: 'amd64', sizeBytes: 98 * 1024 * 1024 }],
              supportsTargetArch: false,
            },
            {
              name: '17-jre',
              fullRef: 'azul/zulu-openjdk-alpine:17-jre',
              sizeBytes: 86 * 1024 * 1024,
              lastUpdated: '2026-12-05T00:00:00Z',
              platforms: [
                { os: 'linux', architecture: 'amd64', sizeBytes: 88 * 1024 * 1024 },
                { os: 'linux', architecture: 'arm64', sizeBytes: 86 * 1024 * 1024 },
              ],
              supportsTargetArch: true,
            },
          ];
          const filtered = query ? allTags.filter(t => t.name.includes(query)) : allTags;
          const res: ImageHubTagsResult = {
            repository: repo, source: 'live', totalCount: filtered.length, page: 1, hasMore: false, tags: filtered,
          };
          return res;
        }
        const res: ImageHubTagsResult = {
          repository: repo,
          source: 'live',
          totalCount: 1,
          page: 1,
          hasMore: false,
          tags: [{
            name: '17-jre',
            fullRef: `${repo}:17-jre`,
            sizeBytes: 90 * 1024 * 1024,
            lastUpdated: '2026-12-01T00:00:00Z',
            platforms: [{ os: 'linux', architecture: 'arm64', sizeBytes: 90 * 1024 * 1024 }],
            supportsTargetArch: true,
          }],
        };
        return res;
      },
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '选择应用文件' }));
    await waitFor(() => expect(screen.getByLabelText('来源识别结果')).toBeTruthy());

    // Open Docker Hub picker for runtime base image.
    fireEvent.click(screen.getByRole('button', { name: '从 Docker Hub 选择' }));
    const dialog = await screen.findByRole('dialog', { name: '从 Docker Hub 选择运行基础镜像' });
    await waitFor(() => expect(searchCalls.length).toBe(1));
    await waitFor(() => expect(tagCalls.length).toBe(1));
    expect(searchCalls[0].role).toBe('runtime');
    expect(tagCalls[0].repository).toBe('eclipse-temurin');
    expect(tagCalls[0].targetArch).toBe('arm64');
    expect(dialog.textContent).toContain('ARM64 绝不回退 x64');

    // Search for azul/zulu-openjdk-alpine.
    fireEvent.change(within(dialog).getByLabelText('搜索 Docker Hub 仓库'), { target: { value: 'zulu' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '搜索' }));
    await waitFor(() => expect(within(dialog).getByText('azul/zulu-openjdk-alpine')).toBeTruthy());
    await waitFor(() => expect(tagCalls.some(c => c.repository === 'azul/zulu-openjdk-alpine')).toBe(true));

    // Uncheck "仅显示支持 linux/arm64 的标签" to reveal the incompatible amd64-only tag and verify it is disabled.
    const onlySupportedCheck = within(dialog).getByLabelText(/仅显示支持 linux\/arm64 的标签/) as HTMLInputElement;
    expect(onlySupportedCheck.checked).toBe(true);
    expect(within(dialog).queryByText('17-amd64-only')).toBeNull();
    fireEvent.click(onlySupportedCheck);
    const badTagOption = (await within(dialog).findByRole('option', { name: /17-amd64-only/ })) as HTMLButtonElement;
    expect(badTagOption.disabled).toBe(true);
    expect(badTagOption.textContent).toContain('不支持 linux/arm64');

    // Filter tags by "jre".
    fireEvent.change(within(dialog).getByLabelText('筛选标签'), { target: { value: '17-jre' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '筛选' }));
    await waitFor(() => expect(tagCalls.some(c => c.query === '17-jre')).toBe(true));

    // Select compatible arm64 tag and confirm.
    const goodTagOption = (await within(dialog).findByRole('option', { name: /17-jre/ })) as HTMLButtonElement;
    expect(goodTagOption.disabled).toBe(false);
    fireEvent.click(goodTagOption);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认使用' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect((screen.getByLabelText('运行基础镜像') as HTMLInputElement).value).toBe('azul/zulu-openjdk-alpine:17-jre');
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览').textContent).toContain('FROM azul/zulu-openjdk-alpine:17-jre'));
  });

  it('Docker Hub 离线降级时展示告警提示，并仍可选用内置推荐标签', async () => {
    const recommended = recommendedBaseImagesFor('java-jar', 'runtime', 'JDK 17');
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'image.preview': params => {
        const { spec } = params as { spec: ImageBuildSpec };
        return { ...samplePreview, dockerfile: `FROM ${spec.baseImage}\n` };
      },
      'image.hub.search': () => {
        const res: ImageHubSearchResult = {
          query: '', source: 'fallback', warning: '无法连接 Docker Hub，已切换为内置推荐目录（可在「网络代理与镜像加速」配置代理）。',
          totalCount: recommended.length, page: 1, hasMore: false, recommended, items: recommended,
        };
        return res;
      },
      'image.hub.tags': params => {
        const { repository } = params as { repository: string };
        const res: ImageHubTagsResult = {
          repository, source: 'fallback', warning: '标签查询失败，以下为内置推荐标签。',
          totalCount: 1, page: 1, hasMore: false,
          tags: [{
            name: '17-jre-alpine',
            fullRef: `${repository}:17-jre-alpine`,
            sizeBytes: 0,
            lastUpdated: '',
            platforms: [],
            supportsTargetArch: true,
            archUnknown: true,
          }],
        };
        return res;
      },
    });

    render(<WorkspacePane api={api} pane="images" hosts={[armHost]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    fireEvent.click(screen.getByRole('button', { name: '从 Docker Hub 选择' }));
    const dialog = await screen.findByRole('dialog', { name: '从 Docker Hub 选择运行基础镜像' });
    await waitFor(() => expect(dialog.textContent).toContain('无法连接 Docker Hub'));
    await waitFor(() => expect(dialog.textContent).toContain('标签查询失败，以下为内置推荐标签。'));
    expect(within(dialog).getAllByRole('button', { name: '重试查询' }).length).toBeGreaterThanOrEqual(1);

    const fallbackTag = await within(dialog).findByRole('option', { name: /17-jre-alpine/ });
    expect(fallbackTag.textContent).toContain('待构建时校验架构');
    fireEvent.click(fallbackTag);
    fireEvent.click(within(dialog).getByRole('button', { name: '确认使用' }));

    await waitFor(() => expect((screen.getByLabelText('运行基础镜像') as HTMLInputElement).value).toBe('eclipse-temurin:17-jre-alpine'));
    await waitFor(() => expect(screen.getByLabelText('Dockerfile 预览').textContent).toContain('FROM eclipse-temurin:17-jre-alpine'));
  });

  it('多阶段项目点击「构建阶段镜像」旁的按钮以 role=builder 查询并更新 builderImage', async () => {
    const searchCalls: Array<Record<string, unknown>> = [];
    const tagCalls: Array<Record<string, unknown>> = [];
    const { api } = createFixture({
      'image.engine.probe': () => ({
        available: true, mode: 'local', buildxAvailable: true, supportedPlatforms: ['linux/amd64', 'linux/arm64'], message: '就绪',
      }),
      'image.profile.list': () => [] as ImageBuildProfile[],
      'image.task.list': () => [],
      'image.preview': () => samplePreview,
      'image.hub.search': params => {
        const p = params as Record<string, unknown>;
        searchCalls.push(p);
        const rec = recommendedBaseImagesFor('go-source', 'builder', 'Go 1.24');
        const res: ImageHubSearchResult = {
          query: '', source: 'live', totalCount: rec.length, page: 1, hasMore: false, recommended: rec, items: rec,
        };
        return res;
      },
      'image.hub.tags': params => {
        const p = params as Record<string, unknown>;
        tagCalls.push(p);
        const res: ImageHubTagsResult = {
          repository: 'golang', source: 'live', totalCount: 1, page: 1, hasMore: false,
          tags: [{
            name: '1.24-bookworm',
            fullRef: 'golang:1.24-bookworm',
            sizeBytes: 300 * 1024 * 1024,
            lastUpdated: '2026-12-08T00:00:00Z',
            platforms: [{ os: 'linux', architecture: 'amd64', sizeBytes: 300 * 1024 * 1024 }],
            supportsTargetArch: true,
          }],
        };
        return res;
      },
    });

    render(<WorkspacePane api={api} pane="images" hosts={[x64Host]} catalog={[]} tasks={[]} onTheme={() => undefined} />);

    // Switch to multi-stage Go source project.
    fireEvent.change(screen.getByLabelText('项目类型'), { target: { value: 'go-source' } });
    const builderInput = screen.getByLabelText('构建阶段镜像') as HTMLInputElement;
    const builderField = builderInput.closest('.rd-w-field') as HTMLElement;
    fireEvent.click(within(builderField).getByRole('button', { name: '从 Docker Hub 选择' }));

    const dialog = await screen.findByRole('dialog', { name: '从 Docker Hub 选择构建阶段镜像' });
    await waitFor(() => expect(searchCalls.length).toBe(1));
    expect(searchCalls[0].role).toBe('builder');
    expect(searchCalls[0].projectKind).toBe('go-source');
    await waitFor(() => expect(tagCalls[0]?.repository).toBe('golang'));

    fireEvent.click(await within(dialog).findByRole('option', { name: /1\.24-bookworm/ }));
    fireEvent.click(within(dialog).getByRole('button', { name: '确认使用' }));

    await waitFor(() => expect(builderInput.value).toBe('golang:1.24-bookworm'));
  });

  it('image-meta 推荐目录、计数格式化、快捷镜像提取与仓库规范化纯函数覆盖关键场景', () => {
    expect(formatHubCount(0)).toBe('0');
    expect(formatHubCount(850)).toBe('850');
    expect(formatHubCount(3400)).toBe('3.4k');
    expect(formatHubCount(1_200_000)).toBe('1.2M');
    expect(formatHubCount(2_000_000_000)).toBe('2B');

    expect(extractHubRepository('eclipse-temurin:17-jre')).toBe('eclipse-temurin');
    expect(extractHubRepository('docker.io/library/nginx:1.27-alpine')).toBe('nginx');
    expect(extractHubRepository('azul/zulu-openjdk-alpine:17-jre@sha256:abc')).toBe('azul/zulu-openjdk-alpine');
    expect(extractHubRepository('scratch')).toBe('scratch');

    const staticGo = recommendedBaseImagesFor('go-binary', 'runtime', '静态链接 ELF');
    expect(staticGo[0].repository).toBe('alpine');
    const staticQuick = quickBaseImageRefs(staticGo, 6);
    expect(staticQuick).toContain('scratch');
    expect(staticQuick).not.toContain('scratch:scratch');

    const glibcGo = recommendedBaseImagesFor('go-binary', 'runtime', 'glibc 动态链接');
    expect(glibcGo[0].repository).toBe('debian');

    const gradleBuilder = recommendedBaseImagesFor('java-source', 'builder', 'JDK 21', 'gradle');
    expect(gradleBuilder[0].repository).toBe('gradle');
    expect(gradleBuilder[0].suggestedTags?.[0]).toBe('8-jdk21');
  });
});
