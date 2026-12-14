import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Bridge, CoreEvent, Host, ImageBuildPreview, ImageBuildProfile,
  ImageBuildSpec, ImageSourceInspection, ImageTask, Methods,
} from '@relaydock/protocol';
import { WorkspacePane } from './index';
import {
  applyKindDefaults, defaultSpec, formatPortMappingsSummary,
  normalizeSpecPorts, validatePortMappings,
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
  dockerfile: 'FROM eclipse-temurin:17-jre\nCOPY ["orders-service.jar"] /app/app.jar\nEXPOSE 8080\n',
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
});
