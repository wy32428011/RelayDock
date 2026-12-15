import { MAX_FRAME, activeStates, coreMethods, type ElectronMethods, type Methods } from '../../../../packages/protocol/index';
import { desktopMethods } from '../preload/channels';
import { DesktopFault } from './faults';
import { rendererPath } from './paths';
import { isRecord } from './protocol';

const allowed = new Set<string>([...coreMethods, ...desktopMethods]);
export function isMethod(value: unknown): value is keyof Methods {
  return typeof value === 'string' && allowed.has(value);
}

const sessionClipboardPermissions = new Set<string>(['clipboard-read', 'clipboard-sanitized-write']);
export interface SessionPermissionContext {
  trustedWindow: boolean;
  mainFrameUrl?: string;
  expectedEntry: string;
  isMainFrame?: boolean;
  requestingUrl?: string;
}

export function isSessionPermissionAllowed(permission: string, context: SessionPermissionContext): boolean {
  if (!context.trustedWindow || !sessionClipboardPermissions.has(permission)) return false;
  if (context.isMainFrame !== true) return false;
  if (!context.mainFrameUrl || rendererPath(context.mainFrameUrl) !== context.expectedEntry) return false;
  if (context.requestingUrl !== undefined && context.requestingUrl !== '' && rendererPath(context.requestingUrl) !== context.expectedEntry) {
    return false;
  }
  return true;
}

export const purposes = [
  'key', 'upload', 'uploadDirectory', 'download', 'resource', 'resourceArchive', 'migration', 'export',
  'imageSourceFile', 'imageSourceDirectory', 'imageExport', 'imageArchive',
] as const satisfies readonly ElectronMethods['dialog.pick'][0]['purpose'][];
export type Purpose = typeof purposes[number];
export const uploadActions = ['upload', 'uploadFrontend', 'uploadAndStart'] as const;
export function isUploadAction(value: unknown): boolean {
  return uploadActions.some(action => action === value);
}

type Budget = { remaining: number };
type Rule = (value: unknown, budget: Budget) => boolean;
type Fields = Record<string, Rule>;
const owns = (object: object, key: string) => Object.hasOwn(object, key);
const bool: Rule = value => typeof value === 'boolean';
const num = (min: number, max: number): Rule => value => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
const str = (max: number, min = 0): Rule => (value, budget) =>
  typeof value === 'string' && value.length >= min && value.length <= max && !value.includes('\0') && (budget.remaining -= value.length) >= 0;
const oneOf = (values: readonly string[]): Rule => value => typeof value === 'string' && values.includes(value);
function shape(required: Fields, optional: Fields = {}): Rule {
  return (value, budget) => {
    if (!isRecord(value) || !Object.keys(required).every(key => owns(value, key))) return false;
    return Object.keys(value).every(key => {
      if (owns(required, key)) return required[key](value[key], budget);
      // Optional TS fields may be sent explicitly as undefined by structured clone.
      return owns(optional, key) && (value[key] === undefined || optional[key](value[key], budget));
    });
  };
}
const empty = shape({});
const id = str(256, 1);
const label = str(4096);
const path = str(32767);
const text = str(MAX_FRAME - 1);
const port = num(1, 65535);
const limit = num(0, 10_000);
const offset = num(0, Number.MAX_SAFE_INTEGER);
export const isFileToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/u.test(value);
const token: Rule = isFileToken;
const safeFileName: Rule = (value, budget) => str(128, 1)(value, budget) &&
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value) && !value.includes('..');
const kind = oneOf(['detect', 'install', 'uninstall']);
const state = oneOf([...activeStates, 'succeeded', 'succeeded_with_warning', 'failed', 'cancelled', 'interrupted']);
const hostPath = { hostId: id, path };
const fileMode: Rule = value => typeof value === 'string' && /^[0-7]{3,4}$/u.test(value);
const taskId = { taskId: id };
const dimensions = { rows: num(1, 1000), cols: num(1, 1000) };
const parameterValue = str(65536);
const parameters: Rule = (value, budget) => isRecord(value) && Object.keys(value).length <= 64 &&
  Object.entries(value).every(([key, val]) => /^[A-Za-z0-9_.-]{1,128}$/u.test(key) &&
    !['__proto__', 'constructor', 'prototype'].includes(key) && parameterValue(val, budget));
const operation = shape({ hostId: id, appId: id, kind, requestKey: id }, {
  version: str(256), sourceMode: oneOf(['offline', 'online']), resourceId: id,
  parameters, keepData: bool, confirmed: bool,
});
const host = shape({ name: label, address: label, port, username: label, group: label, auth: oneOf(['password', 'key']) }, {
  id, secret: str(65536), keyToken: token, remember: bool,
});
const probe = shape({}, { host, hostId: id, acceptFingerprint: str(1024), replaceFingerprint: bool });
const customRun = shape({ hostId: id, appId: id, action: oneOf(['start', 'stop', 'restart', 'status', ...uploadActions]), confirmed: bool }, { token });
const imageProjectKind = oneOf([
  'java-jar', 'java-war', 'java-source', 'go-source', 'go-binary',
  'node-backend', 'python-backend', 'frontend-static', 'frontend-source', 'custom-dockerfile',
]);
const imageTargetArch = oneOf(['amd64', 'arm64']);
const imageEngineMode = oneOf(['local', 'remote']);
const imageArchiveFormat = oneOf(['tar.gz', 'tar']);
const imageTaskKind = oneOf(['build', 'deploy']);
const imageEnvEntry = shape({ key: str(128, 1), value: str(4096) });
const imageEnvList: Rule = (value, budget) => Array.isArray(value) && value.length <= 64 &&
  Array.from(value).every(entry => imageEnvEntry(entry, budget));
const imagePortMapping = shape({ containerPort: port }, { hostPort: port, protocol: oneOf(['tcp', 'udp']) });
const imagePortList: Rule = (value, budget) => Array.isArray(value) && value.length <= 32 &&
  Array.from(value).every(entry => imagePortMapping(entry, budget));

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const imageProxyProtocols = new Set(['http:', 'https:', 'socks5:', 'socks5h:']);
const imageHostnameRe = /^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,253}[A-Za-z0-9])?)$/u;
const imageNoProxyRe = /^[A-Za-z0-9.,:/*_[\] -]*$/u;
const imageMirrorSegmentRe = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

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
  if (!host || host.includes('..') || !imageHostnameRe.test(host)) return false;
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

const imageProxyUrl: Rule = (value, budget) => {
  if (!str(2048)(value, budget) || typeof value !== 'string') return false;
  if (hasControlChar(value)) return false;
  const trimmed = value.trim();
  if (trimmed === '') return true;
  if (/\s/u.test(trimmed) || /[\\?#]/u.test(trimmed)) return false;
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//u.exec(trimmed);
  if (!schemeMatch) return false;
  const rest = trimmed.slice(schemeMatch[0].length);
  const slashIndex = rest.indexOf('/');
  const authority = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
  const trailingPath = slashIndex >= 0 ? rest.slice(slashIndex) : '';
  if (!authority || (trailingPath !== '' && trailingPath !== '/')) return false;
  const atIndex = authority.indexOf('@');
  let hostPort = authority;
  if (atIndex >= 0) {
    // Reject multiple '@', empty username ('@host'), or embedded password ('user:pass@', 'user:@', ':pass@').
    if (authority.indexOf('@', atIndex + 1) >= 0) return false;
    const userinfo = authority.slice(0, atIndex);
    if (!userinfo || userinfo.length > 256 || userinfo.includes(':')) return false;
    hostPort = authority.slice(atIndex + 1);
  }
  if (!isValidHostPort(hostPort)) return false;
  try {
    const parsed = new URL(trimmed);
    return imageProxyProtocols.has(parsed.protocol) && parsed.password === '' &&
      (parsed.pathname === '' || parsed.pathname === '/') && parsed.search === '' && parsed.hash === '';
  } catch {
    return false;
  }
};

const imageNoProxy: Rule = (value, budget) =>
  str(2048)(value, budget) && typeof value === 'string' && !hasControlChar(value) && imageNoProxyRe.test(value);

const imageRegistryMirror: Rule = (value, budget) => {
  if (!str(512)(value, budget) || typeof value !== 'string') return false;
  if (value === '') return true;
  if (hasControlChar(value) || /\s/u.test(value) || /[@\\?#]/u.test(value)) return false;
  let rest = value;
  if (value.includes('://')) {
    if (!/^https:\/\//iu.test(value)) return false;
    rest = value.slice('https://'.length);
  }
  if (!rest || rest.startsWith('/')) return false;
  const slashIndex = rest.indexOf('/');
  const hostPort = slashIndex >= 0 ? rest.slice(0, slashIndex) : rest;
  const rawPrefix = slashIndex >= 0 ? rest.slice(slashIndex + 1) : '';
  if (!isValidHostPort(hostPort)) return false;
  if (rawPrefix === '') return true;
  if (rawPrefix.startsWith('/')) return false;
  const prefix = rawPrefix.endsWith('/') ? rawPrefix.slice(0, -1) : rawPrefix;
  if (!prefix) return false;
  return prefix.split('/').every(segment => imageMirrorSegmentRe.test(segment) && !segment.includes('..'));
};

const imageProxyPassword: Rule = (value, budget) =>
  str(4096)(value, budget) && typeof value === 'string' && !hasControlChar(value);

const imageProxy = shape({ mode: oneOf(['none', 'system', 'custom']) }, {
  httpProxy: imageProxyUrl,
  httpsProxy: imageProxyUrl,
  noProxy: imageNoProxy,
});

const imageSpec = shape({
  projectKind: imageProjectKind,
  imageName: str(256, 1),
  imageTag: str(128, 1),
  targetArch: imageTargetArch,
  engineMode: imageEngineMode,
  archiveFormat: imageArchiveFormat,
}, {
  remoteHostId: str(256),
  keepRemoteImage: bool,
  baseImage: str(512),
  builderImage: str(512),
  port,
  ports: imagePortList,
  workDir: str(512),
  timezone: str(128),
  javaOpts: str(2048),
  catalinaOpts: str(2048),
  warContextPath: str(128),
  javaBuildTool: oneOf(['maven', 'gradle']),
  javaPackaging: oneOf(['jar', 'war']),
  buildCommand: str(2048),
  artifactPattern: str(256),
  goMainPath: str(512),
  goCgoEnabled: bool,
  goProxy: str(1024),
  packageManager: oneOf(['npm', 'pnpm', 'yarn']),
  startCommand: str(2048),
  startArgs: str(2048),
  pythonDepsFile: str(256),
  pipIndexUrl: str(1024),
  npmRegistry: str(1024),
  frontendOutputDir: str(256),
  spaFallback: bool,
  enableGzip: bool,
  dockerfilePath: str(512),
  dockerfileTarget: str(128),
  env: imageEnvList,
  proxy: imageProxy,
  registryMirror: imageRegistryMirror,
});
const imageEngineProbe = shape({ mode: imageEngineMode }, { hostId: id });
const imageDeploy = shape({ requestKey: id, hostId: id, confirmed: bool }, { taskId: id, archiveToken: token });
const imageProfile = shape({
  id: str(256),
  name: str(256, 1),
  description: str(2048),
  lastSourceName: str(512),
  spec: imageSpec,
}, { updatedAt: str(128) });

// Match the Go terminal input limit (16 KiB decoded, padded base64).
const terminalBytes: Rule = (value, budget) => {
  if (typeof value !== 'string' || value.length === 0 || value.length > 21_848 || value.length % 4 !== 0 ||
      (budget.remaining -= value.length) < 0) return false;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length <= 16_384 && bytes.toString('base64') === value;
};

const sha256Id: Rule = value => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value);
const resourceKey: Rule = (value, budget) => str(128, 1)(value, budget) &&
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(value);
const resourceKeys: Rule = (value, budget) => Array.isArray(value) && value.length > 0 && value.length <= 128 &&
  Array.from(value).every(entry => resourceKey(entry, budget));

const clipboardText: Rule = (value, budget) => {
  if (typeof value !== 'string') return false;
  const bytes = Buffer.byteLength(value, 'utf8');
  return bytes <= MAX_FRAME && (budget.remaining -= bytes) >= 0;
};

const schemas = {
  'core.status': empty,
  'dialog.pick': shape({ purpose: oneOf(purposes) }, { defaultName: safeFileName }),
  'dialog.export': shape({ token, text }),
  'clipboard.readFiles': empty,
  'clipboard.readText': empty,
  'clipboard.writeText': shape({ text: clipboardText }),
  'update.status': empty,
  'update.check': empty,
  'update.download': empty,
  'update.cancel': empty,
  'update.install': empty,
  'host.list': empty,
  'host.probe': (value, budget) => {
    if (!probe(value, budget) || !isRecord(value) || (value.host === undefined) === (value.hostId === undefined)) return false;
    return !isRecord(value.host) || value.host.keyToken === undefined || value.host.auth === 'key';
  },
  'host.save': shape({ probeId: id }),
  'host.delete': shape({ id }),
  'catalog.list': empty,
  'operation.validate': operation,
  'operation.start': operation,
  'operation.batch': shape({ items: (value, budget) => Array.isArray(value) && value.length > 0 && value.length <= 200 &&
    Array.from(value).every(item => operation(item, budget)) }),
  'operation.list': shape({}, { limit, offset, hostId: id, appId: id, kind, state }),
  'operation.get': shape(taskId, { afterSeq: offset }),
  'operation.cancel': shape(taskId),
  'operation.clearLogs': shape(taskId),
  'resource.list': empty,
  'resource.inspect': shape({ token }),
  'resource.import': shape({ token, digest: str(256, 1) }),
  'resource.delete': shape({ id: sha256Id, confirmed: bool }),
  'resource.remote.list': shape({}, { forceRefresh: bool }),
  'resource.download.start': shape({ keys: resourceKeys }, { replaceOld: bool }),
  'resource.download.list': empty,
  'resource.download.cancel': shape(taskId),
  'resource.download.clear': empty,
  'terminal.open': shape({ hostId: id, ...dimensions }),
  'terminal.list': empty,
  'terminal.input': shape({ sessionId: id, bytesB64: terminalBytes }),
  'terminal.resize': shape({ sessionId: id, ...dimensions }),
  'terminal.close': shape({ sessionId: id }),
  'files.list': shape(hostPath),
  'files.read': shape(hostPath),
  'files.write': shape({ ...hostPath, content: text, expectedDigest: str(256, 1), confirmed: bool }),
  'files.mkdir': shape(hostPath),
  'files.rename': shape({ ...hostPath, to: path, confirmed: bool }),
  'files.delete': shape({ ...hostPath, confirmed: bool }, { recursive: bool }),
  'files.upload': shape({ ...hostPath, token, confirmed: bool }, { overwrite: bool }),
  'files.download': shape({ ...hostPath, token }),
  'files.transfer': shape({ sourceHostId: id, sourcePath: path, targetHostId: id, targetPath: path, mode: oneOf(['copy', 'move']), confirmed: bool }, { overwrite: bool }),
  'files.archive': shape({ ...hostPath, destination: path, confirmed: bool }, { overwrite: bool }),
  'files.extract': shape({ ...hostPath, destination: path, confirmed: bool }, { overwrite: bool }),
  'files.chmod': shape({ ...hostPath, mode: fileMode, confirmed: bool }, { recursive: bool, sudo: bool, fast: bool }),
  'custom.list': empty,
  'custom.save': shape({ id: str(256), name: label, kind: oneOf(['SUPPORT', 'GENERIC', 'CUSTOM']), description: str(65536),
    directory: path, frontendDirectory: path, configPath: path, startCommand: str(65536), stopCommand: str(65536),
    statusCommand: str(65536), logsPath: path, enabled: bool }),
  'custom.delete': shape({ id }),
  'custom.run': (value, budget) => customRun(value, budget) && isRecord(value) &&
    ((value.token !== undefined) === isUploadAction(value.action)),
  'image.engine.probe': (value, budget) => imageEngineProbe(value, budget) && isRecord(value) &&
    ((value.mode === 'remote') === (value.hostId !== undefined)),
  'image.inspect': shape({ sourceToken: token }),
  'image.preview': shape({ spec: imageSpec }, { sourceToken: token }),
  'image.build': shape(
    { requestKey: id, spec: imageSpec, sourceToken: token, outputToken: token, confirmed: bool },
    { proxyPassword: imageProxyPassword },
  ),
  'image.deploy': (value, budget) => imageDeploy(value, budget) && isRecord(value) &&
    ((value.taskId !== undefined) !== (value.archiveToken !== undefined)),
  'image.task.list': shape({}, { limit, offset, kind: imageTaskKind, state }),
  'image.task.get': shape(taskId, { afterSeq: offset }),
  'image.task.cancel': shape(taskId),
  'image.task.clearLogs': shape(taskId),
  'image.profile.list': empty,
  'image.profile.save': imageProfile,
  'image.profile.delete': shape({ id }),
  'settings.get': empty,
  'settings.save': shape({ theme: oneOf(['dark', 'light', 'system']), connectionTimeoutSeconds: num(1, 86400),
    retryCount: num(0, 100), retryIntervalSeconds: num(0, 86400), maxConcurrentHosts: num(1, 1000),
    repositoryUrl: str(8192), updateCheckUrl: str(8192), proxyUrl: str(8192), cacheLimitMiB: num(0, Number.MAX_SAFE_INTEGER),
  }, { resourceIndexUrl: str(8192), repositoryTokenSet: bool, proxyPasswordSet: bool, repositoryToken: str(65536), proxyPassword: str(65536) }),
  'settings.updateCheck': empty,
  'migration.preview': shape({ token }),
  'migration.apply': shape({ previewId: id }, { hostsOnly: bool, acceptUpdates: bool }),
  'migration.history': shape({}, { limit, offset }),
} satisfies Record<keyof Methods, Rule>;

export function validate<K extends keyof Methods>(method: K, params: unknown): Methods[K][0] {
  if (!schemas[method](params, { remaining: MAX_FRAME })) throw new DesktopFault('BAD_PARAMS');
  return params as Methods[K][0];
}
