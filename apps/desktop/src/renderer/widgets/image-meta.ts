import type {
  ImageBuildProxy, ImageBuildSpec, ImageHubRepoItem, ImageHubRole,
  ImagePortMapping, ImageProjectKind, ImageProxyMode, ImageTargetArch, TaskState,
} from '@relaydock/protocol';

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

export const proxyModeLabels: Record<ImageProxyMode, string> = {
  none: '不使用代理',
  system: '复用系统设置代理',
  custom: '自定义代理',
};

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
  pulling: '经代理拉取基础镜像',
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
    ...(current.proxy ? { proxy: { ...current.proxy } } : {}),
    ...(current.registryMirror !== undefined ? { registryMirror: current.registryMirror } : {}),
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

const IMAGE_PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
const IMAGE_HOSTNAME_RE = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,253}[A-Za-z0-9])?)$/u;
const IMAGE_NO_PROXY_RE = /^[A-Za-z0-9.,:/*_[\] -]*$/u;
const IMAGE_MIRROR_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidHostPort(hostPort: string): boolean {
  if (!hostPort || hostPort.endsWith(':')) return false;
  let host: string;
  let portText = '';
  if (hostPort.startsWith('[')) {
    const match = /^\[([0-9a-fA-F:.]+)\](?::([1-9][0-9]{0,4}))?$/u.exec(hostPort);
    if (!match) return false;
    host = `[${match[1]}]`;
    portText = match[2] ?? '';
  } else {
    const colonIndex = hostPort.indexOf(':');
    if (colonIndex >= 0) {
      if (hostPort.indexOf(':', colonIndex + 1) >= 0) return false;
      host = hostPort.slice(0, colonIndex);
      portText = hostPort.slice(colonIndex + 1);
      if (!/^[1-9][0-9]{0,4}$/u.test(portText)) return false;
    } else {
      host = hostPort;
    }
  }
  if (!host || host.includes('..') || !IMAGE_HOSTNAME_RE.test(host)) return false;
  if (portText !== '') {
    const portNum = Number(portText);
    if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) return false;
  }
  try {
    const parsed = new URL(`https://${hostPort}`);
    return parsed.protocol === 'https:' && parsed.username === '' && parsed.password === '' &&
      parsed.hostname !== '' && parsed.pathname === '/' && parsed.search === '' && parsed.hash === '';
  } catch {
    return false;
  }
}

export function validateImageProxyUrl(raw: string): string {
  if (hasControlChar(raw)) {
    return '代理地址不能包含控制字符或换行符。';
  }
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.length > 2048) {
    return '代理地址长度不能超过 2048 个字符。';
  }
  if (/\s/u.test(trimmed)) {
    return '代理地址不能包含空白字符。';
  }
  if (/[?#]/u.test(trimmed)) {
    return '代理地址不能包含查询参数（?）或 URL 片段（#）。';
  }
  if (trimmed.includes('\\')) {
    return '代理地址不能包含反斜杠。';
  }
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//u.exec(trimmed);
  if (!schemeMatch) {
    return '代理地址必须包含协议前缀，仅支持 http://、https://、socks5:// 或 socks5h://。';
  }
  const protocol = `${schemeMatch[1].toLowerCase()}:`;
  if (!IMAGE_PROXY_PROTOCOLS.has(protocol)) {
    return '代理协议不受支持，仅允许 http://、https://、socks5:// 或 socks5h://。';
  }
  const rest = trimmed.slice(schemeMatch[0].length);
  const slashIndex = rest.indexOf('/');
  const authority = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
  const trailingPath = slashIndex >= 0 ? rest.slice(slashIndex) : '';
  if (!authority) {
    return '代理地址缺少主机名（示例：http://127.0.0.1:7890）。';
  }
  if (trailingPath !== '' && trailingPath !== '/') {
    return '代理地址不能包含路径，请仅填写 协议://[用户名@]主机[:端口]。';
  }
  const atIndex = authority.indexOf('@');
  let hostPort = authority;
  if (atIndex >= 0) {
    if (authority.indexOf('@', atIndex + 1) >= 0) {
      return '代理地址格式无效，不能包含多个 @ 符号。';
    }
    const userinfo = authority.slice(0, atIndex);
    if (userinfo.includes(':')) {
      return '禁止在代理地址中直接嵌入密码；请仅保留 用户名@主机:端口，并在下方「代理密码」输入框填写一次性密码。';
    }
    if (!userinfo) {
      return '代理地址的 @ 前缺少用户名，请移除 @ 或填写合法用户名。';
    }
    if (userinfo.length > 256) {
      return '代理地址中的用户名长度不能超过 256 个字符。';
    }
    hostPort = authority.slice(atIndex + 1);
  }
  if (!isValidHostPort(hostPort)) {
    return '代理地址的主机名或端口无效（端口须为 1–65535 的整数）。';
  }
  try {
    const parsed = new URL(trimmed);
    if (
      !IMAGE_PROXY_PROTOCOLS.has(parsed.protocol) ||
      parsed.password !== '' ||
      (parsed.pathname !== '' && parsed.pathname !== '/') ||
      parsed.search !== '' ||
      parsed.hash !== ''
    ) {
      return '代理地址格式无效，请检查协议、主机与端口。';
    }
  } catch {
    return '代理地址格式无效，请检查协议、主机与端口。';
  }
  return '';
}

export function proxyUrlHasUsername(raw?: string): boolean {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || validateImageProxyUrl(trimmed)) return false;
  const schemeEnd = trimmed.indexOf('://');
  if (schemeEnd < 0) return false;
  const rest = trimmed.slice(schemeEnd + 3);
  const slashIndex = rest.indexOf('/');
  const authority = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
  const atIndex = authority.indexOf('@');
  return atIndex > 0 && !authority.slice(0, atIndex).includes(':');
}

export function validateImageNoProxy(raw: string): string {
  if (hasControlChar(raw)) {
    return 'NO_PROXY 不能包含换行或控制字符。';
  }
  if (raw.length > 2048) {
    return 'NO_PROXY 长度不能超过 2048 个字符。';
  }
  if (!IMAGE_NO_PROXY_RE.test(raw)) {
    return 'NO_PROXY 包含不允许的特殊字符，请仅填写逗号分隔的主机名、域名后缀、IP 或 CIDR。';
  }
  return '';
}

export function validateImageRegistryMirror(raw: string): string {
  if (hasControlChar(raw)) {
    return '镜像加速前缀不能包含控制字符或换行符。';
  }
  const trimmed = raw.trim();
  if (trimmed === '') return '';
  if (trimmed.length > 512) {
    return '镜像加速前缀长度不能超过 512 个字符。';
  }
  if (/\s/u.test(trimmed)) {
    return '镜像加速前缀不能包含空白字符。';
  }
  if (/[@\\?#]/u.test(trimmed)) {
    return '镜像加速前缀不能包含凭据（@）、反斜杠、查询参数或 URL 片段。';
  }
  let rest = trimmed;
  if (trimmed.includes('://')) {
    if (/^http:\/\//iu.test(trimmed)) {
      return '镜像加速前缀不支持 http://，请填写域名或 https:// 前缀（如 docker.m.daocloud.io）。';
    }
    if (!/^https:\/\//iu.test(trimmed)) {
      return '镜像加速前缀仅支持域名/路径或 https:// 前缀。';
    }
    rest = trimmed.slice('https://'.length);
  }
  if (!rest || rest.startsWith('/')) {
    return '镜像加速前缀缺少合法的主机名（示例：docker.m.daocloud.io 或 harbor.local/dockerhub）。';
  }
  const slashIndex = rest.indexOf('/');
  const hostPort = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
  const rawPrefix = slashIndex >= 0 ? rest.slice(slashIndex + 1) : '';
  if (!isValidHostPort(hostPort)) {
    return '镜像加速前缀的主机名或端口无效（端口须为 1–65535 的整数）。';
  }
  if (rawPrefix === '') return '';
  if (rawPrefix.startsWith('/') || rawPrefix.includes('//')) {
    return '镜像加速前缀的路径不能包含连续斜杠。';
  }
  const prefix = rawPrefix.endsWith('/') ? rawPrefix.slice(0, -1) : rawPrefix;
  if (!prefix) {
    return '镜像加速前缀的路径格式无效。';
  }
  for (const segment of prefix.split('/')) {
    if (segment.includes('..')) {
      return '镜像加速前缀的路径不能包含 .. 片段。';
    }
    if (!IMAGE_MIRROR_SEGMENT_RE.test(segment)) {
      return '镜像加速前缀的路径片段格式无效，仅允许字母、数字及 ._-。';
    }
  }
  return '';
}

export interface ImageNetworkValidation {
  httpProxyError: string;
  httpsProxyError: string;
  noProxyError: string;
  proxyPasswordError: string;
  registryMirrorError: string;
  /** Blocking error for image.profile.save (any field violating boundary format rules). */
  formatError: string;
  /** Blocking error for image.build (includes required proxy URL, password/username pairing, unconfigured system proxy). */
  buildError: string;
}

export function validateImageNetwork(
  spec: ImageBuildSpec,
  proxyPassword: string,
  options: { systemProxyChecked?: boolean; systemProxyConfigured?: boolean } = {},
): ImageNetworkValidation {
  const mode: ImageProxyMode = spec.proxy?.mode ?? 'none';
  const registryMirrorError = validateImageRegistryMirror(spec.registryMirror ?? '');

  let httpProxyError = '';
  let httpsProxyError = '';
  let noProxyError = '';
  let proxyPasswordError = '';
  let missingCustomAddressError = '';
  let systemProxyError = '';

  if (mode === 'custom') {
    const httpRaw = spec.proxy?.httpProxy ?? '';
    const httpsRaw = spec.proxy?.httpsProxy ?? '';
    const noProxyRaw = spec.proxy?.noProxy ?? '';
    httpProxyError = validateImageProxyUrl(httpRaw);
    httpsProxyError = validateImageProxyUrl(httpsRaw);
    noProxyError = validateImageNoProxy(noProxyRaw);

    const httpTrimmed = httpRaw.trim();
    const httpsTrimmed = httpsRaw.trim();
    if (!httpTrimmed && !httpsTrimmed) {
      missingCustomAddressError = '已选择「自定义代理」，请至少填写「代理地址」或「HTTPS 代理」。';
    }

    if (proxyPassword) {
      if (proxyPassword.length > 4096) {
        proxyPasswordError = '代理密码长度不能超过 4096 个字符。';
      } else if (hasControlChar(proxyPassword)) {
        proxyPasswordError = '代理密码不能包含控制字符或换行符。';
      } else if (!httpTrimmed && !httpsTrimmed) {
        proxyPasswordError = '填写代理密码前，请先填写带用户名的代理地址（如 http://user@proxy:8080）。';
      } else if (!httpProxyError && !httpsProxyError && !proxyUrlHasUsername(httpTrimmed) && !proxyUrlHasUsername(httpsTrimmed)) {
        proxyPasswordError = '已填写代理密码，但代理地址未包含用户名（username@）；请在代理地址前加上 用户名@，或清空代理密码。';
      }
    }
  } else if (mode === 'system' && options.systemProxyChecked && !options.systemProxyConfigured) {
    systemProxyError = '当前「系统设置」中尚未配置全局代理地址，请先前往「系统设置」配置代理，或改用「自定义代理」/「不使用代理」。';
  }

  const formatError = httpProxyError || httpsProxyError || noProxyError || registryMirrorError;
  const buildError = formatError || proxyPasswordError || missingCustomAddressError || systemProxyError;

  return {
    httpProxyError,
    httpsProxyError,
    noProxyError,
    proxyPasswordError,
    registryMirrorError,
    formatError,
    buildError,
  };
}

export function sanitizeImageSpec(
  spec: ImageBuildSpec,
  options: { dropInvalidNetwork?: boolean } = {},
): ImageBuildSpec {
  const next = withSpecPorts(spec, normalizeSpecPorts(spec));
  const dropInvalid = Boolean(options.dropInvalidNetwork);

  // Defense-in-depth: never let proxyPassword enter spec, preview, or saved profiles.
  delete (next as unknown as Record<string, unknown>).proxyPassword;

  const mode: ImageProxyMode = next.proxy?.mode ?? 'none';
  if (mode === 'none') {
    delete next.proxy;
  } else if (mode === 'system') {
    next.proxy = { mode: 'system' };
  } else {
    const httpProxy = (next.proxy?.httpProxy ?? '').trim();
    const httpsProxy = (next.proxy?.httpsProxy ?? '').trim();
    const noProxy = (next.proxy?.noProxy ?? '').trim();
    const cleanProxy: ImageBuildProxy = { mode: 'custom' };
    if (httpProxy && (!dropInvalid || !validateImageProxyUrl(httpProxy))) {
      cleanProxy.httpProxy = httpProxy;
    }
    if (httpsProxy && (!dropInvalid || !validateImageProxyUrl(httpsProxy))) {
      cleanProxy.httpsProxy = httpsProxy;
    }
    if (noProxy && (!dropInvalid || !validateImageNoProxy(noProxy))) {
      cleanProxy.noProxy = noProxy;
    }
    next.proxy = cleanProxy;
  }

  const mirror = (next.registryMirror ?? '').trim();
  if (mirror && (!dropInvalid || !validateImageRegistryMirror(mirror))) {
    next.registryMirror = mirror;
  } else {
    delete next.registryMirror;
  }

  return next;
}

export function redactProxyUrl(raw?: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  return trimmed.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s@:]+):[^/\s@]*@/u, '$1:[已脱敏]@');
}

export function redactSecretText(text: string, secrets: readonly (string | undefined)[]): string {
  let safe = text;
  for (const secret of secrets) {
    if (!secret) continue;
    safe = safe.split(secret).join('[已脱敏]');
    const encoded = encodeURIComponent(secret);
    if (encoded && encoded !== secret) {
      safe = safe.split(encoded).join('[已脱敏]');
    }
  }
  return safe.replace(/\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gu, '$1[已脱敏]@');
}

export function formatProxySummary(
  proxy?: ImageBuildProxy,
  options: { hasOneTimePassword?: boolean; systemProxyUrl?: string; systemProxyPasswordSet?: boolean } = {},
): string {
  const mode: ImageProxyMode = proxy?.mode ?? 'none';
  if (mode === 'none') {
    return '不使用代理（直连）';
  }
  if (mode === 'system') {
    const sysUrl = redactProxyUrl(options.systemProxyUrl);
    if (sysUrl) {
      const pwdNote = options.systemProxyPasswordSet ? ' · 已配置系统代理密码' : '';
      return `复用系统设置代理（${sysUrl}${pwdNote}）`;
    }
    return '复用系统设置代理';
  }
  const http = redactProxyUrl(proxy?.httpProxy);
  const https = redactProxyUrl(proxy?.httpsProxy);
  const noProxy = (proxy?.noProxy ?? '').trim();
  const parts: string[] = [];
  if (http && https && http !== https) {
    parts.push(`HTTP: ${http}`, `HTTPS: ${https}`);
  } else if (http) {
    parts.push(http);
  } else if (https) {
    parts.push(`HTTPS: ${https}`);
  } else {
    parts.push('未填写代理地址');
  }
  if (noProxy) {
    parts.push(`绕过: ${noProxy}`);
  }
  if (options.hasOneTimePassword) {
    parts.push('已填写一次性密码');
  }
  return `自定义代理（${parts.join(' · ')}）`;
}

export function formatRegistryMirrorSummary(registryMirror?: string): string {
  const trimmed = (registryMirror ?? '').trim();
  if (!trimmed) return '未配置（默认源）';
  return redactProxyUrl(trimmed);
}

function dedupeStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const val = raw.trim();
    if (!val || seen.has(val)) continue;
    seen.add(val);
    out.push(val);
  }
  return out;
}

function detectJdkVersion(detectedRuntime?: string): '8' | '11' | '17' | '21' {
  const text = (detectedRuntime ?? '').trim();
  if (!text) return '17';
  const explicit = /(?:jdk|java|jre|temurin|corretto)\s*[:/-]?\s*(?:1\.)?(21|17|11|8)\b/i.exec(text);
  if (explicit) return explicit[1] as '8' | '11' | '17' | '21';
  if (/\b1\.8\b/.test(text)) return '8';
  const fallback = /\b(21|17|11|8)\b/.exec(text);
  return fallback ? (fallback[1] as '8' | '11' | '17' | '21') : '17';
}

function detectTomcatVersion(detectedRuntime?: string): '10.1' | '9' {
  const text = (detectedRuntime ?? '').toLowerCase();
  if (text.includes('tomcat 10') || text.includes('10.1') || text.includes('jakarta')) {
    return '10.1';
  }
  return '9';
}

function detectNodeVersion(detectedRuntime?: string): string {
  const text = (detectedRuntime ?? '').trim();
  const match = /(?:node(?:\.js)?\s*v?|v)?(24|22|20|18)(?:\.\d+)?\b/i.exec(text);
  return match ? match[1] : '20';
}

function detectPythonVersion(detectedRuntime?: string): string {
  const text = (detectedRuntime ?? '').trim();
  const match = /(?:python\s*)?(3\.(?:13|12|11|10|9))\b/i.exec(text);
  return match ? match[1] : '3.12';
}

function detectGoVersion(detectedRuntime?: string): string {
  const text = (detectedRuntime ?? '').trim();
  const match = /(?:go\s*)?(1\.(?:26|25|24|23|22|21|20))\b/i.exec(text);
  return match ? match[1] : '1.24';
}

function makeHubRepo(
  repository: string,
  description: string,
  isOfficial: boolean,
  starCount: number,
  pullCount: number,
  recommendedReason: string,
  suggestedTags: string[],
): ImageHubRepoItem {
  const slash = repository.indexOf('/');
  const namespace = slash >= 0 ? repository.slice(0, slash) : (repository === 'scratch' ? '' : 'library');
  const name = slash >= 0 ? repository.slice(slash + 1) : repository;
  return {
    repository,
    namespace,
    name,
    description,
    isOfficial,
    starCount,
    pullCount,
    recommended: true,
    recommendedReason,
    suggestedTags: dedupeStrings(suggestedTags),
  };
}

export function recommendedBaseImagesFor(
  kind: ImageProjectKind,
  role: ImageHubRole,
  detectedRuntime?: string,
  javaBuildTool?: 'maven' | 'gradle',
  javaPackaging?: 'jar' | 'war',
): ImageHubRepoItem[] {
  if (role === 'builder') {
    const jdk = detectJdkVersion(detectedRuntime);
    switch (kind) {
      case 'java-source':
        if (javaBuildTool === 'gradle') {
          return [
            makeHubRepo(
              'gradle',
              'Gradle 官方构建镜像，预置 Gradle 与多版本 JDK。',
              true,
              4000,
              500_000_000,
              `适配当前 Gradle 项目（JDK ${jdk}）`,
              [`8-jdk${jdk}`, `8-jdk${jdk}-alpine`, `8-jdk${jdk}-jammy`],
            ),
          ];
        }
        return [
          makeHubRepo(
            'maven',
            'Apache Maven 官方构建镜像，适合 Java 源码多阶段编译。',
            true,
            4000,
            1_000_000_000,
            `适配当前 Maven 项目（JDK ${jdk}）`,
            [`3.9-eclipse-temurin-${jdk}`, `3.9-eclipse-temurin-${jdk}-alpine`, `3.9-amazoncorretto-${jdk}`],
          ),
        ];
      case 'go-source': {
        const goVer = detectGoVersion(detectedRuntime);
        return [
          makeHubRepo(
            'golang',
            'Go 官方编译镜像，适合跨架构静态编译。',
            true,
            5100,
            1_000_000_000,
            `适配当前 Go 源码项目（Go ${goVer}）`,
            [`${goVer}-alpine`, `${goVer}-bookworm`, '1.24-alpine', '1.23-alpine'],
          ),
        ];
      }
      case 'frontend-source': {
        const nodeVer = detectNodeVersion(detectedRuntime);
        return [
          makeHubRepo(
            'node',
            'Node.js 官方镜像，用于执行前端打包构建。',
            true,
            13_000,
            1_000_000_000,
            `适配当前前端源码项目（Node ${nodeVer}）`,
            [`${nodeVer}-alpine`, '22-alpine', '20-alpine', '18-alpine'],
          ),
        ];
      }
      default:
        return [];
    }
  }

  switch (kind) {
    case 'java-jar':
    case 'java-source':
      if (kind === 'java-source' && javaPackaging === 'war') {
        const jdk = detectJdkVersion(detectedRuntime);
        const tv = detectTomcatVersion(detectedRuntime);
        return [
          makeHubRepo(
            'tomcat',
            'Apache Tomcat 官方镜像，用于托管 Java WAR Web 应用。',
            true,
            3700,
            1_000_000_000,
            `适配 WAR 包（Tomcat ${tv} / JDK ${jdk}）`,
            [`${tv}-jre${jdk}-temurin`, `${tv}-jre${jdk}-temurin-jammy`, `${tv}-jdk${jdk}-corretto`],
          ),
          makeHubRepo(
            'tomee',
            'Apache TomEE 官方镜像，兼容 Jakarta EE / Java EE 规范。',
            true,
            400,
            50_000_000,
            `备选 WAR 应用服务器（JDK ${jdk}）`,
            [`9-jre${jdk}-temurin`, `10-jre${jdk}-temurin`],
          ),
        ];
      }
      {
        const jdk = detectJdkVersion(detectedRuntime);
        return [
          makeHubRepo(
            'eclipse-temurin',
            'Eclipse Adoptium OpenJDK 官方镜像，多架构支持完善。',
            true,
            1500,
            500_000_000,
            `首选 Java 运行时（JDK ${jdk}）`,
            [`${jdk}-jre`, `${jdk}-jre-alpine`, `${jdk}-jre-jammy`, `${jdk}-jdk`],
          ),
          makeHubRepo(
            'amazoncorretto',
            'Amazon Corretto OpenJDK 发行版，长期安全维护。',
            true,
            900,
            500_000_000,
            `备选轻量 OpenJDK（JDK ${jdk}）`,
            [`${jdk}-alpine-jdk`, `${jdk}-al2023-headless`, jdk],
          ),
          makeHubRepo(
            'azul/zulu-openjdk-alpine',
            'Azul Zulu OpenJDK Alpine 镜像，体积精简。',
            false,
            260,
            100_000_000,
            `精简 Alpine 镜像（JDK ${jdk}）`,
            [`${jdk}-jre`, jdk],
          ),
          makeHubRepo(
            'bellsoft/liberica-openjre-alpine',
            'BellSoft Liberica OpenJRE Alpine 运行时。',
            false,
            120,
            50_000_000,
            `精简 OpenJRE 镜像（JDK ${jdk}）`,
            [jdk, 'latest'],
          ),
          makeHubRepo(
            'ibm-semeru-runtimes',
            'IBM Semeru OpenJ9 运行时，内存占用更低。',
            true,
            150,
            10_000_000,
            `低内存占用运行时（JDK ${jdk}）`,
            [`open-${jdk}-jre`, `open-${jdk}-jre-jammy`],
          ),
        ];
      }
    case 'java-war': {
      const jdk = detectJdkVersion(detectedRuntime);
      const tv = detectTomcatVersion(detectedRuntime);
      return [
        makeHubRepo(
          'tomcat',
          'Apache Tomcat 官方镜像，用于托管 Java WAR Web 应用。',
          true,
          3700,
          1_000_000_000,
          `适配 WAR 包（Tomcat ${tv} / JDK ${jdk}）`,
          [`${tv}-jre${jdk}-temurin`, `${tv}-jre${jdk}-temurin-jammy`, `${tv}-jdk${jdk}-corretto`],
        ),
        makeHubRepo(
          'tomee',
          'Apache TomEE 官方镜像，兼容 Jakarta EE / Java EE 规范。',
          true,
          400,
          50_000_000,
          `备选 WAR 应用服务器（JDK ${jdk}）`,
          [`9-jre${jdk}-temurin`, `10-jre${jdk}-temurin`],
        ),
      ];
    }
    case 'go-binary':
    case 'go-source': {
      const isGlibc = /(?:glibc|ld-linux)/i.test(detectedRuntime ?? '');
      if (isGlibc) {
        return [
          makeHubRepo(
            'debian',
            'Debian 官方精简镜像，原生兼容 glibc 动态链接二进制。',
            true,
            5200,
            1_000_000_000,
            '检测到 glibc 动态链接，首选 Debian Slim',
            ['bookworm-slim', 'stable-slim', 'trixie-slim'],
          ),
          makeHubRepo(
            'ubuntu',
            'Ubuntu 官方基础镜像，适合依赖常见系统库的可执行文件。',
            true,
            17_000,
            1_000_000_000,
            '兼容 glibc 动态链接的常见发行版',
            ['24.04', '22.04'],
          ),
          makeHubRepo(
            'alpine',
            'Alpine Linux 轻量镜像（基于 musl libc）。',
            true,
            11_000,
            1_000_000_000,
            '仅静态/musl 兼容，glibc 二进制不可直接运行',
            ['3.20', '3.21'],
          ),
          makeHubRepo(
            'busybox',
            'BusyBox 极简工具集镜像（提供 glibc 与 musl 变体）。',
            true,
            3400,
            1_000_000_000,
            '极简运行时（glibc 动态链接请选 glibc 标签）',
            ['glibc', 'musl'],
          ),
        ];
      }
      return [
        makeHubRepo(
          'alpine',
          'Alpine Linux 极简镜像，适合静态编译 Go / musl 二进制。',
          true,
          11_000,
          1_000_000_000,
          '体积小且含基础 Shell 与 CA 证书',
          ['3.20', '3.21', '3.19'],
        ),
        makeHubRepo(
          'debian',
          'Debian 官方精简镜像，适合需 glibc 或系统动态库的应用。',
          true,
          5200,
          1_000_000_000,
          '如需 glibc 兼容性优先选用',
          ['bookworm-slim', 'stable-slim'],
        ),
        makeHubRepo(
          'ubuntu',
          'Ubuntu 官方基础镜像，生态与系统库完备。',
          true,
          17_000,
          1_000_000_000,
          '常见 Linux 基础镜像',
          ['24.04', '22.04'],
        ),
        makeHubRepo(
          'busybox',
          'BusyBox 极简镜像，包含基础命令行工具。',
          true,
          3400,
          1_000_000_000,
          '极简静态二进制运行时',
          ['latest', 'musl'],
        ),
        makeHubRepo(
          'scratch',
          'Docker 空基础镜像，零额外依赖与最小攻击面。',
          true,
          0,
          0,
          '仅静态编译零依赖',
          ['scratch'],
        ),
      ];
    }
    case 'node-backend': {
      const ver = detectNodeVersion(detectedRuntime);
      return [
        makeHubRepo(
          'node',
          'Node.js 官方运行时镜像，多架构支持完善。',
          true,
          13_000,
          1_000_000_000,
          `首选 Node.js 运行时（Node ${ver}）`,
          [`${ver}-alpine`, `${ver}-slim`, `${ver}-bookworm-slim`, '22-alpine', '20-alpine', '18-alpine'],
        ),
        makeHubRepo(
          'oven/bun',
          'Bun 高性能 JS/TS 运行时镜像。',
          false,
          300,
          50_000_000,
          '备选运行时（需配合 bun 启动命令）',
          ['1-alpine', '1-slim'],
        ),
      ];
    }
    case 'python-backend': {
      const ver = detectPythonVersion(detectedRuntime);
      return [
        makeHubRepo(
          'python',
          'Python 官方镜像，slim 变体兼顾体积与轮子兼容性。',
          true,
          9600,
          1_000_000_000,
          `首选 Python 运行时（Python ${ver}）`,
          [`${ver}-slim`, `${ver}-alpine`, `${ver}-bookworm`, '3.12-slim', '3.11-slim', '3.13-slim'],
        ),
        makeHubRepo(
          'continuumio/miniconda3',
          'Miniconda3 科学计算环境镜像，含 Conda 包管理。',
          false,
          800,
          100_000_000,
          '适合依赖 Conda / 科学计算包的场景',
          ['latest'],
        ),
      ];
    }
    case 'frontend-static':
    case 'frontend-source':
      return [
        makeHubRepo(
          'nginx',
          'Nginx 官方 Web 服务器镜像，适合托管静态资源与 SPA。',
          true,
          20_000,
          1_000_000_000,
          '首选前端静态托管镜像',
          ['1.27-alpine', '1.25-alpine', 'stable-alpine', 'mainline-alpine', '1.27-alpine-slim'],
        ),
        makeHubRepo(
          'nginxinc/nginx-unprivileged',
          '非 root 用户运行的 Nginx 镜像，提升容器安全性。',
          false,
          350,
          100_000_000,
          '非 root 运行，建议将容器端口设为 8080',
          ['1.27-alpine', 'stable-alpine'],
        ),
      ];
    default:
      return [];
  }
}

export function formatHubCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(1).replace(/\.0$/, '')}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(n));
}

export function quickBaseImageRefs(repos: ImageHubRepoItem[], max = 6): string[] {
  if (max <= 0 || !repos.length) return [];
  const refs: string[] = [];
  const seen = new Set<string>();
  const maxTags = repos.reduce((acc, repo) => Math.max(acc, repo.suggestedTags?.length ?? 0), 0);
  const pushRef = (ref: string) => {
    if (!ref || seen.has(ref) || refs.length >= max) return;
    seen.add(ref);
    refs.push(ref);
  };
  for (let tagIndex = 0; tagIndex < Math.max(maxTags, 1) && refs.length < max; tagIndex++) {
    for (const repo of repos) {
      if (refs.length >= max) break;
      const repository = repo.repository.trim();
      if (!repository) continue;
      if (repository === 'scratch') {
        if (tagIndex === 0) pushRef('scratch');
        continue;
      }
      const tag = repo.suggestedTags?.[tagIndex]?.trim();
      if (tag) pushRef(`${repository}:${tag}`);
    }
  }
  return refs;
}

export function extractHubRepository(imageRef: string): string {
  let ref = imageRef.trim();
  if (!ref) return '';
  const digestIdx = ref.indexOf('@');
  if (digestIdx >= 0) ref = ref.slice(0, digestIdx);
  const lastSlash = ref.lastIndexOf('/');
  const lastColon = ref.lastIndexOf(':');
  if (lastColon > lastSlash) ref = ref.slice(0, lastColon);
  if (ref.startsWith('docker.io/')) ref = ref.slice('docker.io/'.length);
  if (ref.startsWith('library/')) ref = ref.slice('library/'.length);
  return ref;
}
