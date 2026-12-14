import type { ImageBuildSpec, ImagePortMapping, ImageProjectKind, ImageTargetArch, TaskState } from '@relaydock/protocol';

export const MAX_IMAGE_PORTS = 32;

export const projectKindLabels: Record<ImageProjectKind, string> = {
  'java-jar': 'Java JAR 可执行包',
  'java-war': 'Java WAR Web 包',
  'java-source': 'Java 源码项目（Maven / Gradle）',
  'go-source': 'Go 源码（.go / go.mod）',
  'go-binary': '已编译 Linux 二进制',
  'node-backend': 'Node.js 后端项目',
  'python-backend': 'Python 后端项目',
  'frontend-static': '前端静态产物（dist / build）',
  'frontend-source': '前端源码项目（Vue / React / Vite）',
  'custom-dockerfile': '项目已有 Dockerfile',
};

export const allProjectKinds = Object.keys(projectKindLabels) as ImageProjectKind[];

export const imageStateLabels: Record<TaskState, string> = {
  queued: '排队中',
  preflight: '预检中',
  running: '执行中',
  verifying: '复查中',
  cancelling: '正在取消',
  succeeded: '已完成',
  succeeded_with_warning: '完成，有告警',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '中断，待复查',
};

export const imageStageLabels: Record<string, string> = {
  queued: '等待队列调度',
  preflight: '预检与打包上下文',
  uploading: '正在上传到远端主机',
  building: '正在构建 Docker 镜像',
  exporting: '正在导出并压缩镜像包',
  downloading: '正在从远端拉回镜像包',
  loading: '正在远端执行 docker load',
  verifying: '正在独立复查镜像架构',
  cancelling: '正在取消任务',
  succeeded: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '中断，待复查',
};

export function stageText(stage: string): string {
  return imageStageLabels[stage] ?? stage;
}

export function normalizeArch(raw?: string): ImageTargetArch | '' {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === 'amd64' || v === 'x86_64' || v === 'x64') return 'amd64';
  if (v === 'arm64' || v === 'aarch64') return 'arm64';
  return '';
}

export function isLinuxOS(raw?: string): boolean {
  const v = (raw ?? '').trim().toLowerCase();
  return Boolean(v) && v !== 'windows' && v !== 'win32';
}

export function defaultPortForKind(kind: ImageProjectKind): number {
  switch (kind) {
    case 'node-backend':
      return 3000;
    case 'python-backend':
      return 8000;
    case 'frontend-static':
    case 'frontend-source':
      return 80;
    default:
      return 8080;
  }
}

export function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65535;
}

function makeDefaultPortFields(port: number): Pick<ImageBuildSpec, 'port' | 'ports'> {
  return {
    port,
    ports: [{ hostPort: port, containerPort: port, protocol: 'tcp' }],
  };
}

export function normalizeSpecPorts(spec: ImageBuildSpec): ImagePortMapping[] {
  if (Array.isArray(spec.ports)) {
    return spec.ports.map(entry => ({
      ...(entry.hostPort !== undefined ? { hostPort: entry.hostPort } : {}),
      containerPort: entry.containerPort,
      protocol: entry.protocol ?? 'tcp',
    }));
  }
  if (isValidPort(spec.port)) {
    return [{ hostPort: spec.port, containerPort: spec.port, protocol: 'tcp' }];
  }
  return [];
}

export function withSpecPorts(spec: ImageBuildSpec, ports: ImagePortMapping[]): ImageBuildSpec {
  const next: ImageBuildSpec = { ...spec, ports };
  const firstPort = ports[0]?.containerPort;
  if (isValidPort(firstPort)) {
    next.port = firstPort;
  } else {
    delete next.port;
  }
  return next;
}

export function normalizeImageSpec(spec: ImageBuildSpec): ImageBuildSpec {
  return withSpecPorts(spec, normalizeSpecPorts(spec));
}

export function suggestNextPort(existing: ImagePortMapping[], projectKind: ImageProjectKind): number {
  const usedTcpHostPorts = new Set<number>();
  const usedContainerPorts = new Set<number>();
  for (const entry of existing) {
    if (isValidPort(entry.containerPort)) {
      usedContainerPorts.add(entry.containerPort);
      const effectiveHost = isValidPort(entry.hostPort) ? entry.hostPort : entry.containerPort;
      if ((entry.protocol ?? 'tcp') === 'tcp') {
        usedTcpHostPorts.add(effectiveHost);
      }
    }
  }
  const basePort = existing.length > 0 && isValidPort(existing[existing.length - 1].containerPort)
    ? existing[existing.length - 1].containerPort + 1
    : defaultPortForKind(projectKind);
  let candidate = basePort > 65535 ? 1 : basePort;
  for (let tries = 0; tries < 65535; tries++) {
    if (!usedTcpHostPorts.has(candidate) && !usedContainerPorts.has(candidate)) {
      return candidate;
    }
    candidate = candidate >= 65535 ? 1 : candidate + 1;
  }
  return defaultPortForKind(projectKind);
}

export function validatePortMappings(ports: ImagePortMapping[]): string {
  if (ports.length > MAX_IMAGE_PORTS) {
    return `端口映射最多支持 ${MAX_IMAGE_PORTS} 条。`;
  }
  const seen = new Set<string>();
  for (let i = 0; i < ports.length; i++) {
    const entry = ports[i];
    const row = i + 1;
    if (!isValidPort(entry.containerPort)) {
      return `第 ${row} 条容器端口必填，且须为 1–65535 的整数。`;
    }
    if (entry.hostPort !== undefined && !isValidPort(entry.hostPort)) {
      return `第 ${row} 条宿主机端口须为 1–65535 的整数（留空则默认与容器端口一致）。`;
    }
    const protocol = entry.protocol ?? 'tcp';
    if (protocol !== 'tcp' && protocol !== 'udp') {
      return `第 ${row} 条端口协议仅支持 TCP 或 UDP。`;
    }
    const effectiveHost = entry.hostPort ?? entry.containerPort;
    const key = `${effectiveHost}/${protocol}`;
    if (seen.has(key)) {
      return `宿主机端口 ${effectiveHost}/${protocol} 存在重复映射，请修改后再试。`;
    }
    seen.add(key);
  }
  return '';
}

export function formatPortMappingsSummary(ports: ImagePortMapping[]): string {
  if (!ports.length) return '无端口映射';
  return ports
    .map(entry => {
      const host = isValidPort(entry.hostPort) ? entry.hostPort : entry.containerPort;
      const protocol = entry.protocol === 'udp' ? 'udp' : 'tcp';
      return `${host}→${entry.containerPort}/${protocol}`;
    })
    .join(', ');
}

export function defaultSpec(): ImageBuildSpec {
  return {
    projectKind: 'java-jar',
    imageName: 'relaydock-app',
    imageTag: '1.0.0',
    targetArch: 'amd64',
    engineMode: 'local',
    archiveFormat: 'tar.gz',
    baseImage: 'eclipse-temurin:17-jre',
    ...makeDefaultPortFields(8080),
    workDir: '/app',
    timezone: 'Asia/Shanghai',
    javaOpts: '-Xms256m -Xmx512m',
  };
}

export function applyKindDefaults(current: ImageBuildSpec, nextKind: ImageProjectKind): ImageBuildSpec {
  const base: ImageBuildSpec = {
    projectKind: nextKind,
    imageName: current.imageName || 'relaydock-app',
    imageTag: current.imageTag || '1.0.0',
    targetArch: current.targetArch,
    engineMode: current.engineMode,
    remoteHostId: current.remoteHostId,
    archiveFormat: current.archiveFormat,
    keepRemoteImage: current.keepRemoteImage,
    timezone: current.timezone || 'Asia/Shanghai',
    workDir: current.workDir || '/app',
    env: current.env,
  };
  const portFields = makeDefaultPortFields(defaultPortForKind(nextKind));
  switch (nextKind) {
    case 'java-jar':
      return { ...base, ...portFields, baseImage: 'eclipse-temurin:17-jre', javaOpts: '-Xms256m -Xmx512m' };
    case 'java-war':
      return { ...base, ...portFields, baseImage: 'tomcat:9-jre17-temurin', warContextPath: 'ROOT' };
    case 'java-source':
      return {
        ...base,
        ...portFields,
        javaBuildTool: 'maven',
        javaPackaging: 'jar',
        builderImage: 'maven:3.9-eclipse-temurin-17',
        baseImage: 'eclipse-temurin:17-jre',
        buildCommand: 'mvn -B -DskipTests clean package',
        artifactPattern: 'target/*.jar',
      };
    case 'go-source':
      return {
        ...base,
        ...portFields,
        builderImage: 'golang:1.24-alpine',
        baseImage: 'alpine:3.20',
        goMainPath: '.',
        goCgoEnabled: false,
      };
    case 'go-binary':
      return { ...base, ...portFields, baseImage: 'alpine:3.20' };
    case 'node-backend':
      return {
        ...base,
        ...portFields,
        baseImage: 'node:20-alpine',
        packageManager: 'npm',
        startCommand: 'npm run start',
      };
    case 'python-backend':
      return {
        ...base,
        ...portFields,
        baseImage: 'python:3.12-slim',
        pythonDepsFile: 'requirements.txt',
        startCommand: 'python main.py',
      };
    case 'frontend-static':
      return { ...base, ...portFields, baseImage: 'nginx:1.25-alpine', spaFallback: true, enableGzip: true };
    case 'frontend-source':
      return {
        ...base,
        ...portFields,
        builderImage: 'node:20-alpine',
        baseImage: 'nginx:1.25-alpine',
        packageManager: 'npm',
        buildCommand: 'npm run build',
        frontendOutputDir: 'dist',
        spaFallback: true,
        enableGzip: true,
      };
    case 'custom-dockerfile':
      return { ...base, ...portFields, dockerfilePath: 'Dockerfile' };
  }
}

export function suggestArchiveFileName(spec: Pick<ImageBuildSpec, 'imageName' | 'imageTag' | 'targetArch' | 'archiveFormat'>): string {
  const safeName = (spec.imageName || 'app')
    .replace(/\//g, '-')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'app';
  const safeTag = (spec.imageTag || 'latest').replace(/[^A-Za-z0-9._-]+/g, '-') || 'latest';
  const ext = spec.archiveFormat === 'tar' ? 'tar' : 'tar.gz';
  const candidate = `${safeName}-${safeTag}-${spec.targetArch}.${ext}`;
  return candidate.length <= 128 ? candidate : candidate.slice(0, 128 - ext.length - 1) + '.' + ext;
}
