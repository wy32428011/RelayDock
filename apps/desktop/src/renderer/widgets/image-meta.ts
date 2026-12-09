import type { ImageBuildSpec, ImageProjectKind, ImageTargetArch, TaskState } from '@relaydock/protocol';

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

export function defaultSpec(): ImageBuildSpec {
  return {
    projectKind: 'java-jar',
    imageName: 'relaydock-app',
    imageTag: '1.0.0',
    targetArch: 'amd64',
    engineMode: 'local',
    archiveFormat: 'tar.gz',
    baseImage: 'eclipse-temurin:17-jre',
    port: 8080,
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
  switch (nextKind) {
    case 'java-jar':
      return { ...base, baseImage: 'eclipse-temurin:17-jre', port: 8080, javaOpts: '-Xms256m -Xmx512m' };
    case 'java-war':
      return { ...base, baseImage: 'tomcat:9-jre17-temurin', port: 8080, warContextPath: 'ROOT' };
    case 'java-source':
      return {
        ...base,
        javaBuildTool: 'maven',
        javaPackaging: 'jar',
        builderImage: 'maven:3.9-eclipse-temurin-17',
        baseImage: 'eclipse-temurin:17-jre',
        buildCommand: 'mvn -B -DskipTests clean package',
        artifactPattern: 'target/*.jar',
        port: 8080,
      };
    case 'go-source':
      return {
        ...base,
        builderImage: 'golang:1.24-alpine',
        baseImage: 'alpine:3.20',
        goMainPath: '.',
        goCgoEnabled: false,
        port: 8080,
      };
    case 'go-binary':
      return { ...base, baseImage: 'alpine:3.20', port: 8080 };
    case 'node-backend':
      return {
        ...base,
        baseImage: 'node:20-alpine',
        packageManager: 'npm',
        startCommand: 'npm run start',
        port: 3000,
      };
    case 'python-backend':
      return {
        ...base,
        baseImage: 'python:3.12-slim',
        pythonDepsFile: 'requirements.txt',
        startCommand: 'python main.py',
        port: 8000,
      };
    case 'frontend-static':
      return { ...base, baseImage: 'nginx:1.25-alpine', port: 80, spaFallback: true, enableGzip: true };
    case 'frontend-source':
      return {
        ...base,
        builderImage: 'node:20-alpine',
        baseImage: 'nginx:1.25-alpine',
        packageManager: 'npm',
        buildCommand: 'npm run build',
        frontendOutputDir: 'dist',
        port: 80,
        spaFallback: true,
        enableGzip: true,
      };
    case 'custom-dockerfile':
      return { ...base, dockerfilePath: 'Dockerfile', port: 8080 };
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
