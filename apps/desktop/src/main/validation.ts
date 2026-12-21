import {
  DB_MAX_CHUNK_BYTES,
  MAX_FRAME,
  activeStates,
  coreMethods,
  dbAdminChangeActions,
  dbAutomationOnErrors,
  dbAutomationRemoteMethods,
  dbAutomationStepKinds,
  dbAutomationWebhookTypes,
  dbBiAggregationOps,
  dbBiChartTypes,
  dbBiFilterOperators,
  dbBiReportFormats,
  dbBiSourceTypes,
  dbConnectionProxySchemes,
  dbDataFileFormats,
  dbDataGenGenerators,
  dbDdlActions,
  dbDocFormats,
  dbEngines,
  dbEnvTags,
  dbErCardinalities,
  dbErNotations,
  dbErNoteKinds,
  dbErTableShapes,
  dbEsMethods,
  dbHttpTunnelScriptTypes,
  dbImportWriteModes,
  dbJobKinds,
  dbMaintainActions,
  dbModelDictionaryFormats,
  dbModelSyncDirections,
  dbModelTypes,
  dbMonitorAlertMetrics,
  dbMonitorAlertOperators,
  dbMongoCollectionKinds,
  dbMongoTimeSeriesGranularities,
  dbObjectKinds,
  dbPrivilegeScopes,
  dbProfileKinds,
  dbRedisKeySyncActions,
  dbRedisKeyTypes,
  dbRedisMutateActions,
  dbRedisSnapshotActions,
  dbSearchMatchModes,
  dbSearchScopes,
  dbSyncDirections,
  dbTlsModes,
  dbTransportModes,
  dbWorkspaceConflictPolicies,
  dbWorkspaceSyncDirections,
  dbWorkspaceSyncModes,
  dialogBinaryFormats,
  dialogPdfPageSizes,
  dialogPurposes,
  type DialogPurpose,
  type Methods,
} from '../../../../packages/protocol/index';
import { desktopMethods } from '../preload/channels';
import {
  MAX_PDF_HTML_BYTES,
  MAX_PNG_BASE64_CHARS,
  decodeAndValidatePng,
  isSafeSvgMarkup,
  sanitizePrintHtml,
  validateAndEncodeSvg,
} from './diagram-export';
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

export const purposes = dialogPurposes;
export type Purpose = DialogPurpose;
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

const imageHubRole = oneOf(['runtime', 'builder']);
const imageHubQuery: Rule = (value, budget) =>
  str(128)(value, budget) && typeof value === 'string' && !hasControlChar(value);
const imageHubRepoRe = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})?$/u;
const imageHubRepo: Rule = (value, budget) => {
  if (!str(256, 1)(value, budget) || typeof value !== 'string') return false;
  if (hasControlChar(value) || /\s/u.test(value) || value.includes('..') || /[?#\\@:]/u.test(value)) return false;
  if (value.startsWith('/') || value.endsWith('/')) return false;
  if (value === 'scratch') return true;
  if (!imageHubRepoRe.test(value)) return false;
  const slashIndex = value.indexOf('/');
  if (slashIndex >= 0 && value.slice(0, slashIndex).includes('.')) return false;
  return true;
};
const imageHubSearch = shape({}, {
  query: imageHubQuery,
  projectKind: imageProjectKind,
  role: imageHubRole,
  detectedRuntime: str(256),
  javaBuildTool: oneOf(['maven', 'gradle']),
  javaPackaging: oneOf(['jar', 'war']),
  page: num(1, 50),
  pageSize: num(1, 50),
  proxy: imageProxy,
  proxyPassword: imageProxyPassword,
});
const imageHubTags = shape({ repository: imageHubRepo }, {
  query: imageHubQuery,
  targetArch: imageTargetArch,
  page: num(1, 50),
  pageSize: num(1, 50),
  proxy: imageProxy,
  proxyPassword: imageProxyPassword,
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

const forbiddenMapKeys = new Set(['__proto__', 'constructor', 'prototype']);

function hasUnsafeControlChar(value: string, allowWhitespace = false): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (allowWhitespace && (code === 0x0a || code === 0x0d || code === 0x09)) continue;
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

const arr = (item: Rule, max: number, min = 0): Rule => (value, budget) => {
  if (!Array.isArray(value) || value.length < min || value.length > max) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i) || !item(value[i], budget)) return false;
  }
  return true;
};

const floatNum = (min: number, max: number): Rule =>
  value => typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;

const stringMap = (maxKeys: number, keyRule: Rule, valueRule: Rule): Rule => (value, budget) => {
  if (!isRecord(value)) return false;
  const entries = Object.entries(value);
  if (entries.length > maxKeys) return false;
  return entries.every(([key, entryValue]) =>
    !forbiddenMapKeys.has(key) && keyRule(key, budget) && valueRule(entryValue, budget));
};

const notifyTitle: Rule = (value, budget) =>
  str(200, 1)(value, budget) && typeof value === 'string' && !hasControlChar(value) && value.trim().length > 0;
const notifyBody: Rule = (value, budget) =>
  str(1000, 0)(value, budget) && typeof value === 'string' && !hasUnsafeControlChar(value, true);

const dbEngine = oneOf(dbEngines);
const dbEngineOrAny = oneOf([...dbEngines, 'any']);
const dbTransportMode = oneOf(dbTransportModes);
const dbTlsMode = oneOf(dbTlsModes);
const dbEnvTag = oneOf(dbEnvTags);
const dbAuthMode = oneOf(['password', 'none', 'token', 'windows', 'kerberos', 'aws_iam', 'x509']);
const dbObjectKind = oneOf(dbObjectKinds);
const dbCanonicalType = oneOf([
  'int', 'uint', 'decimal', 'float', 'bool', 'string', 'text', 'binary', 'date', 'time',
  'datetime', 'timestamp', 'json', 'uuid', 'geo', 'enum', 'array', 'document', 'unknown',
]);
const dbFilterOperator = oneOf([
  'eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'like', 'not_like', 'in', 'not_in', 'is_null', 'is_not_null', 'between',
]);
const dbRedisKeyType = oneOf(dbRedisKeyTypes);
const dbRedisMutateAction = oneOf(dbRedisMutateActions);
const dbRedisSnapshotAction = oneOf(dbRedisSnapshotActions);
const dbRedisKeySyncAction = oneOf(dbRedisKeySyncActions);
const dbMongoCollectionKind = oneOf(dbMongoCollectionKinds);
const dbMongoTimeSeriesGranularity = oneOf(dbMongoTimeSeriesGranularities);
const dbJobKind = oneOf(dbJobKinds);
const dbDdlAction = oneOf(dbDdlActions);
const dbMaintainAction = oneOf(dbMaintainActions);
const dbDataFileFormat = oneOf(dbDataFileFormats);
const dbProfileKind = oneOf(dbProfileKinds);
const dbMongoMutateOp = oneOf([
  'insertOne', 'insertMany', 'updateOne', 'updateMany', 'replaceOne', 'deleteOne', 'deleteMany',
]);
const dbBackupFormat = oneOf([
  'sql', 'sql_gz', 'native', 'custom', 'tar', 'archive', 'sqlite_file', 'json', 'bson',
]);
const dbImportWriteMode = oneOf(dbImportWriteModes);
const dbSyncDirection = oneOf(dbSyncDirections);
const dbDirectedSyncDirection = oneOf(['source_to_target', 'target_to_source']);
const dbDocFormat = oneOf(dbDocFormats);
const dbColor = str(64);
const dbIdent = str(512, 1);
const dbObjectName = str(4096, 1);
const dbOptName = str(512);
const dbSortOrder = num(-1_000_000, 1_000_000);
const dbFixedWidths = arr(num(1, 4096), 256, 1);
const dbColumnMappings = stringMap(2048, dbIdent, dbIdent);
const dbNoCtrlStr = (max: number, min = 0): Rule => (value, budget) =>
  str(max, min)(value, budget) && typeof value === 'string' && !hasControlChar(value);
const dbNonBlankStr = (max: number): Rule => (value, budget) =>
  dbNoCtrlStr(max, 1)(value, budget) && typeof value === 'string' && value.trim().length > 0;
const dbEsIndexName: Rule = (value, budget) =>
  dbNonBlankStr(512)(value, budget) &&
  typeof value === 'string' &&
  !/[\s/\\?#]/u.test(value) &&
  !value.includes('..');
const dbOptionalEsIndexName: Rule = (value, budget) =>
  value === '' || dbEsIndexName(value, budget);

const dbHttpTunnelUrl: Rule = (value, budget) => {
  if (!dbNoCtrlStr(4096, 1)(value, budget) || typeof value !== 'string') return false;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && parsed.hostname !== '';
  } catch {
    return false;
  }
};

const dbMySqlOptions = shape({}, {
  charset: str(128),
  collation: str(128),
  timezone: str(128),
  allowNativePasswords: bool,
  allowCleartextPasswords: bool,
  connectTimeoutSeconds: num(1, 3600),
});

const dbPostgresOptions = shape({}, {
  schema: str(256),
  searchPath: str(1024),
  applicationName: str(256),
  statementTimeoutMs: num(0, 86_400_000),
  preferSimpleProtocol: bool,
  connectTimeoutSeconds: num(1, 3600),
});

const dbSqliteOptions = shape({}, {
  busyTimeoutMs: num(0, 3_600_000),
  foreignKeys: bool,
  journalMode: oneOf(['DELETE', 'TRUNCATE', 'PERSIST', 'MEMORY', 'WAL', 'OFF']),
  syncRemoteWal: bool,
  remoteSyncMode: oneOf(['manual', 'auto_pull', 'read_only']),
});

const dbRedisOptions = shape({}, {
  mode: oneOf(['standalone', 'sentinel', 'cluster']),
  db: num(0, 1024),
  sentinelMaster: str(256),
  sentinelAddresses: arr(dbNoCtrlStr(512, 1), 64),
  clusterAddresses: arr(dbNoCtrlStr(512, 1), 64),
  keySeparator: str(16),
  protocolVersion: value => value === 2 || value === 3,
  connectTimeoutSeconds: num(1, 3600),
});

const dbMssqlOptions = shape({}, {
  auth: oneOf(['sql', 'windows']),
  instance: str(256),
  encrypt: oneOf(['disable', 'false', 'true', 'strict']),
  trustServerCertificate: bool,
  applicationIntent: oneOf(['ReadWrite', 'ReadOnly']),
  schema: str(256),
  packetSize: num(512, 32767),
  multiSubnetFailover: bool,
  connectTimeoutSeconds: num(1, 3600),
});

const dbOracleOptions = shape({}, {
  serviceName: str(256),
  sid: str(256),
  role: oneOf(['normal', 'sysdba', 'sysoper']),
  schema: str(256),
  prefetchRows: num(0, 100_000),
  connectTimeoutSeconds: num(1, 3600),
});

const dbMongoOptions = shape({}, {
  srv: bool,
  replicaSet: str(256),
  authSource: str(256),
  authMechanism: oneOf(['SCRAM-SHA-256', 'SCRAM-SHA-1', 'MONGODB-X509', 'PLAIN']),
  directConnection: bool,
  readPreference: oneOf(['primary', 'primaryPreferred', 'secondary', 'secondaryPreferred', 'nearest']),
  maxPoolSize: num(1, 10_000),
  retryWrites: bool,
  connectTimeoutSeconds: num(1, 3600),
});

const dbTiDbOptions = shape({}, {
  charset: str(128),
  collation: str(128),
  timezone: str(128),
  connectTimeoutSeconds: num(1, 3600),
});

const dbOceanBaseMySqlOptions = shape({}, {
  tenant: dbNoCtrlStr(256),
  cluster: dbNoCtrlStr(256),
  charset: str(128),
  timezone: str(128),
  connectTimeoutSeconds: num(1, 3600),
});

const dbOceanBaseOracleOptions = shape({}, {
  tenant: dbNoCtrlStr(256),
  cluster: dbNoCtrlStr(256),
  serviceName: str(256),
  schema: str(256),
  connectTimeoutSeconds: num(1, 3600),
});

const dbKingbaseOptions = shape({}, {
  schema: str(256),
  searchPath: str(1024),
  compatibleMode: oneOf(['pg', 'oracle']),
  applicationName: str(256),
  connectTimeoutSeconds: num(1, 3600),
});

const dbOpenGaussOptions = shape({}, {
  schema: str(256),
  searchPath: str(1024),
  compatibleMode: oneOf(['pg', 'oracle']),
  applicationName: str(256),
  connectTimeoutSeconds: num(1, 3600),
});

const dbClickHouseOptions = shape({}, {
  httpScheme: oneOf(['http', 'https']),
  compress: bool,
  maxExecutionTimeSec: num(0, 86_400),
  connectTimeoutSeconds: num(1, 3600),
});

const dbDmOptions = shape({}, {
  schema: str(256),
  compatibleMode: oneOf(['dm', 'oracle', 'mysql']),
  connectTimeoutSeconds: num(1, 3600),
});

const dbElasticsearchOptions = shape({}, {
  scheme: oneOf(['http', 'https']),
  apiKeyMode: bool,
  indexPattern: dbNoCtrlStr(512),
  requestTimeoutSec: num(1, 3600),
  connectTimeoutSeconds: num(1, 3600),
});

const dbEngineOptions = shape({}, {
  mysql: dbMySqlOptions,
  mariadb: dbMySqlOptions,
  postgresql: dbPostgresOptions,
  sqlite: dbSqliteOptions,
  redis: dbRedisOptions,
  mssql: dbMssqlOptions,
  oracle: dbOracleOptions,
  mongodb: dbMongoOptions,
  tidb: dbTiDbOptions,
  oceanbaseMysql: dbOceanBaseMySqlOptions,
  oceanbaseOracle: dbOceanBaseOracleOptions,
  kingbase: dbKingbaseOptions,
  opengauss: dbOpenGaussOptions,
  clickhouse: dbClickHouseOptions,
  dm: dbDmOptions,
  elasticsearch: dbElasticsearchOptions,
  useGlobalProxy: bool,
  keepAliveSeconds: num(0, 86400),
  databaseWhitelist: arr(str(256, 1), 512),
  databaseBlacklist: arr(str(256, 1), 512),
});

const dbGroupDraft = shape({ name: str(256, 1) }, {
  id,
  parentId: str(256),
  color: dbColor,
  sortOrder: dbSortOrder,
});

const dbSshTunnelShape = shape({
  address: label,
  port,
  username: label,
  auth: oneOf(['password', 'key']),
}, {
  id,
  name: label,
  secret: str(65536),
  keyToken: token,
  remember: bool,
});

const dbSshTunnelDraft: Rule = (value, budget) =>
  dbSshTunnelShape(value, budget) && isRecord(value) &&
  (value.keyToken === undefined || value.auth === 'key');

const dbTlsDraft = shape({ mode: dbTlsMode }, {
  serverName: dbNoCtrlStr(512),
  minVersion: oneOf(['1.2', '1.3', '1.0', '1.1']),
  allowLegacyTls: bool,
  caToken: token,
  certToken: token,
  keyToken: token,
  keyPassphrase: str(65536),
  clearCa: bool,
  clearCert: bool,
  clearKey: bool,
  clearKeyPassphrase: bool,
});

const dbHttpTunnelScriptType = oneOf(dbHttpTunnelScriptTypes);
const dbHttpTunnelDraft = shape({ url: dbHttpTunnelUrl }, {
  authMode: oneOf(['none', 'basic', 'bearer', 'shared_secret']),
  username: label,
  secret: str(65536),
  allowInsecureHttp: bool,
  headers: stringMap(64, dbNoCtrlStr(128, 1), dbNoCtrlStr(4096)),
  clearSecret: bool,
  scriptType: dbHttpTunnelScriptType,
  encoding: dbNoCtrlStr(64),
  useBase64: bool,
});

const dbConnectionProxyScheme = oneOf(dbConnectionProxySchemes);
const dbConnectionProxyHost: Rule = (value, budget) => {
  if (!dbNoCtrlStr(512)(value, budget) || typeof value !== 'string') return false;
  if (value === '') return true;
  return !/[\s@/\\?#]/u.test(value) && !value.includes('://');
};
const dbConnectionProxyDraftShape = shape({
  enabled: bool,
  scheme: dbConnectionProxyScheme,
  host: dbConnectionProxyHost,
  port,
}, {
  username: dbNoCtrlStr(256),
});
// Strictly forbid any password/secret/hasPassword fields inside connection.proxy;
// per-connection proxy passwords pass exclusively via top-level proxyPassword on db.connection.{probe,save}.
const dbConnectionProxyDraft: Rule = (value, budget) =>
  dbConnectionProxyDraftShape(value, budget) &&
  isRecord(value) &&
  (value.enabled !== true || (typeof value.host === 'string' && value.host.trim().length > 0));

const dbConnectionDraftShape = shape({
  name: str(512, 1),
  engine: dbEngine,
  transportMode: dbTransportMode,
}, {
  id,
  groupId: str(256),
  dialectVariant: str(128),
  color: dbColor,
  envTag: dbEnvTag,
  readOnly: bool,
  safeMode: bool,
  host: label,
  port: num(0, 65535),
  databaseName: dbOptName,
  fileToken: token,
  remoteFilePath: dbNoCtrlStr(4096),
  username: label,
  authMode: dbAuthMode,
  password: str(65536),
  rememberPassword: bool,
  clearPassword: bool,
  sshHostId: str(256),
  sshTunnelId: str(256),
  sshTunnel: dbSshTunnelDraft,
  tlsMode: dbTlsMode,
  tls: dbTlsDraft,
  httpTunnel: dbHttpTunnelDraft,
  proxy: dbConnectionProxyDraft,
  options: dbEngineOptions,
  hideSystemDatabases: bool,
  cloudPreset: dbNoCtrlStr(128),
  sourceHostId: str(256),
  sourceAppId: str(256),
  sortOrder: dbSortOrder,
});

const dbConnectionDraft: Rule = (value, budget) => {
  if (!dbConnectionDraftShape(value, budget) || !isRecord(value)) return false;
  if (value.fileToken !== undefined && value.engine !== 'sqlite') return false;
  if (typeof value.remoteFilePath === 'string' && value.remoteFilePath.length > 0 && value.engine !== 'sqlite') return false;
  if (typeof value.port === 'number' && value.engine !== 'sqlite' && value.port < 1) return false;
  return true;
};

const dbProxyPassword = dbNoCtrlStr(4096);

const dbConnectionProbeShape = shape({}, {
  connection: dbConnectionDraft,
  connectionId: id,
  acceptSshFingerprint: str(1024),
  replaceSshFingerprint: bool,
  proxyPassword: dbProxyPassword,
  clearProxyPassword: bool,
});

const dbConnectionSaveShape = shape({}, {
  probeId: id,
  connection: dbConnectionDraft,
  proxyPassword: dbProxyPassword,
  clearProxyPassword: bool,
});

const dbLobRef = shape({
  __rdLob: value => value === true,
  cellId: id,
  binary: bool,
  totalBytes: num(0, Number.MAX_SAFE_INTEGER),
  preview: str(65536),
  previewEncoding: oneOf(['utf8', 'hex', 'base64']),
  truncated: bool,
}, { mimeHint: str(256) });

const dbCellValue: Rule = (value, budget) => {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return str(MAX_FRAME - 1)(value, budget);
  return dbLobRef(value, budget);
};

const dbCellRecord = stringMap(512, dbIdent, dbCellValue);
const dbQueryParameters: Rule = (value, budget) =>
  Array.isArray(value) ? arr(dbCellValue, 1024)(value, budget) : dbCellRecord(value, budget);

const dbColumnDef = shape({
  name: dbIdent,
  type: str(256, 1),
  nullable: bool,
}, {
  previousName: dbOptName,
  canonicalType: dbCanonicalType,
  defaultValue: str(4096),
  defaultIsExpr: bool,
  onUpdate: str(512),
  primaryKey: bool,
  autoIncrement: bool,
  unique: bool,
  unsigned: bool,
  zerofill: bool,
  length: num(0, 1_000_000_000),
  precision: num(0, 1000),
  scale: num(-1000, 1000),
  charset: str(128),
  collation: str(128),
  generatedExpr: str(4096),
  generatedStored: bool,
  comment: str(4096),
  ordinalPosition: num(0, 10_000),
  afterColumn: dbOptName,
});

const dbIndexDef = shape({
  name: dbIdent,
  columns: arr(dbIdent, 128),
  unique: bool,
}, {
  primary: bool,
  method: str(64),
  whereClause: str(4096),
  includeColumns: arr(dbIdent, 128),
  descendingColumns: arr(dbIdent, 128),
  tablespace: str(256),
  comment: str(4096),
});

const dbForeignKeyDef = shape({
  name: dbIdent,
  columns: arr(dbIdent, 64, 1),
  refTable: dbIdent,
  refColumns: arr(dbIdent, 64, 1),
}, {
  refDatabase: dbOptName,
  refSchema: dbOptName,
  onUpdate: str(64),
  onDelete: str(64),
  matchType: str(64),
  deferrable: bool,
  initiallyDeferred: bool,
});

const dbCheckConstraintDef = shape({
  name: dbIdent,
  expression: str(4096, 1),
}, { enforced: bool });

const dbTriggerDef = shape({
  name: dbIdent,
  timing: str(64, 1),
  event: str(64, 1),
  statement: str(65536, 1),
}, {
  tableName: dbOptName,
  forEachRow: bool,
  whenCondition: str(4096),
  enabled: bool,
  comment: str(4096),
});

const dbViewDef = shape({
  name: dbIdent,
  querySql: str(MAX_FRAME - 1, 1),
}, {
  materialized: bool,
  orReplace: bool,
  algorithm: str(64),
  security: str(64),
  checkOption: str(64),
  columns: arr(dbIdent, 1024),
  comment: str(4096),
});

const dbRoutineParam = shape({
  name: dbIdent,
  type: str(256, 1),
}, {
  mode: oneOf(['IN', 'OUT', 'INOUT']),
  defaultValue: str(4096),
});

const dbRoutineDef = shape({
  kind: oneOf(['function', 'procedure']),
  name: dbIdent,
  body: str(MAX_FRAME - 1, 1),
}, {
  params: arr(dbRoutineParam, 256),
  returnType: str(256),
  language: str(64),
  deterministic: bool,
  security: str(64),
  orReplace: bool,
  comment: str(4096),
});

const dbEventDef = shape({
  name: dbIdent,
  schedule: str(1024, 1),
  body: str(MAX_FRAME - 1, 1),
}, {
  status: oneOf(['ENABLED', 'DISABLED', 'SLAVESIDE_DISABLED']),
  onCompletion: oneOf(['PRESERVE', 'NOT PRESERVE']),
  starts: str(128),
  ends: str(128),
  comment: str(4096),
});

const dbSequenceDef = shape({
  name: dbIdent,
}, {
  dataType: str(64),
  startWith: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  incrementBy: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  minValue: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  maxValue: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  cacheSize: num(0, Number.MAX_SAFE_INTEGER),
  cycle: bool,
  ownedBy: str(512),
  restartWith: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  currentValue: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  isCalled: bool,
  comment: str(4096),
});

const DB_PARTITION_MAX_DEPTH = 3;
const DB_PARTITION_MAX_COUNT = 256;

const dbPartitionScalarFields: Fields = {
  method: str(64),
  expression: str(4096),
  values: str(4096),
  tablespace: str(256),
  comment: str(4096),
  rowCountEstimate: num(0, Number.MAX_SAFE_INTEGER),
  dataBytes: num(0, Number.MAX_SAFE_INTEGER),
};

function validateDbPartitionDef(
  value: unknown,
  budget: Budget,
  depth: number,
  state: { count: number },
): boolean {
  if (depth > DB_PARTITION_MAX_DEPTH) return false;
  if (++state.count > DB_PARTITION_MAX_COUNT) return false;
  return shape(
    { name: dbIdent },
    {
      ...dbPartitionScalarFields,
      subpartitions: (subVal, subBudget) => validateDbPartitionList(subVal, subBudget, depth + 1, state),
    },
  )(value, budget);
}

function validateDbPartitionList(
  value: unknown,
  budget: Budget,
  depth: number,
  state: { count: number },
): boolean {
  if (!Array.isArray(value) || value.length > DB_PARTITION_MAX_COUNT) return false;
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i) || !validateDbPartitionDef(value[i], budget, depth, state)) return false;
  }
  return true;
}

const dbPartitions: Rule = (value, budget) => validateDbPartitionList(value, budget, 1, { count: 0 });

const dbTableInspect = shape({
  name: dbIdent,
  kind: dbObjectKind,
  columns: arr(dbColumnDef, 2048),
  primaryKey: arr(dbIdent, 128),
  indexes: arr(dbIndexDef, 512),
  foreignKeys: arr(dbForeignKeyDef, 256),
  checks: arr(dbCheckConstraintDef, 256),
  triggers: arr(dbTriggerDef, 256),
}, {
  database: dbOptName,
  schema: dbOptName,
  storageEngine: str(128),
  charset: str(128),
  collation: str(128),
  comment: str(4096),
  rowCountEstimate: num(0, Number.MAX_SAFE_INTEGER),
  dataBytes: num(0, Number.MAX_SAFE_INTEGER),
  indexBytes: num(0, Number.MAX_SAFE_INTEGER),
  autoIncrement: num(0, Number.MAX_SAFE_INTEGER),
  rowFormat: str(64),
  tablespace: str(256),
  compression: str(64),
  fillfactor: num(0, 100),
  unlogged: bool,
  withoutRowId: bool,
  strict: bool,
  partitionStrategy: str(64),
  partitionExpression: str(4096),
  subpartitionStrategy: str(64),
  subpartitionExpression: str(4096),
  partitions: dbPartitions,
  view: dbViewDef,
  routine: dbRoutineDef,
  event: dbEventDef,
  sequence: dbSequenceDef,
  ddl: text,
  definition: text,
});

const dbDdlColumnChangeShape = shape({
  op: oneOf(['add', 'modify', 'rename', 'drop']),
  columnName: dbIdent,
}, {
  newName: dbIdent,
  column: dbColumnDef,
  afterColumn: dbOptName,
  first: bool,
});

const dbDdlColumnChange: Rule = (value, budget) => {
  if (!dbDdlColumnChangeShape(value, budget) || !isRecord(value)) return false;
  if (value.op === 'add' && value.column === undefined) return false;
  if (value.op === 'rename' && value.newName === undefined) return false;
  if (value.first === true && typeof value.afterColumn === 'string' && value.afterColumn.length > 0) return false;
  return true;
};

const dbDdlChangeSpec = shape({
  action: dbDdlAction,
}, {
  database: dbOptName,
  schema: dbOptName,
  objectKind: dbObjectKind,
  objectName: dbOptName,
  newName: dbOptName,
  table: dbTableInspect,
  previousTable: dbTableInspect,
  columnChanges: arr(dbDdlColumnChange, 2048),
  definition: text,
  charset: str(128),
  collation: str(128),
  comment: str(4096),
  storageEngine: str(128),
  autoIncrement: num(0, Number.MAX_SAFE_INTEGER),
  rowFormat: str(64),
  tablespace: str(256),
  compression: str(64),
  fillfactor: num(0, 100),
  unlogged: bool,
  withoutRowId: bool,
  strict: bool,
  partitionStrategy: str(64),
  partitionExpression: str(4096),
  subpartitionStrategy: str(64),
  subpartitionExpression: str(4096),
  partitions: dbPartitions,
  concurrently: bool,
  withData: bool,
  enabled: bool,
  sequenceValue: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  sequenceIsCalled: bool,
  packageSpec: text,
  packageBody: text,
  synonymTarget: str(1024),
  isPublic: bool,
  index: dbIndexDef,
  foreignKey: dbForeignKeyDef,
  checkConstraint: dbCheckConstraintDef,
  trigger: dbTriggerDef,
  view: dbViewDef,
  routine: dbRoutineDef,
  event: dbEventDef,
  sequence: dbSequenceDef,
  orReplace: bool,
  ifNotExists: bool,
  sql: text,
});

const dbRoutineExecuteArg = shape({
  name: dbIdent,
}, {
  mode: oneOf(['IN', 'OUT', 'INOUT']),
  type: str(256),
  value: dbCellValue,
  isNull: bool,
});

const dbMongoCreateCollectionShape = shape({
  sessionId: id,
  database: dbNonBlankStr(512),
  name: dbNonBlankStr(512),
}, {
  kind: dbMongoCollectionKind,
  cappedSizeBytes: num(1, Number.MAX_SAFE_INTEGER),
  cappedMaxDocs: num(1, Number.MAX_SAFE_INTEGER),
  timeField: dbNoCtrlStr(512),
  metaField: dbNoCtrlStr(512),
  granularity: dbMongoTimeSeriesGranularity,
  expireAfterSeconds: num(0, 2_147_483_647),
  viewOn: dbNoCtrlStr(512),
  pipelineJson: text,
  validatorJson: text,
  validationLevel: oneOf(['off', 'strict', 'moderate']),
  validationAction: oneOf(['error', 'warn']),
});

const dbRedisSnapshotShape = shape({
  sessionId: id,
  action: dbRedisSnapshotAction,
}, {
  db: num(0, 1024),
  pattern: str(1024),
  outputToken: token,
  fileToken: token,
  replaceExisting: bool,
  confirmed: bool,
});

const dbSavedQueryParam = shape({ name: str(128, 1) }, {
  type: dbCanonicalType,
  defaultValue: str(4096),
  required: bool,
});

const dbFilterLogic = oneOf(['AND', 'OR']);

const dbDataFilter = shape({
  column: dbIdent,
  operator: dbFilterOperator,
}, {
  value: dbCellValue,
  values: arr(dbCellValue, 1024),
  logic: dbFilterLogic,
});

const DB_FILTER_GROUP_MAX_DEPTH = 8;
const DB_FILTER_GROUP_MAX_CONDITIONS = 128;
const DB_FILTER_GROUP_MAX_GROUPS = 128;

function validateDbDataFilterGroup(
  value: unknown,
  budget: Budget,
  depth: number,
  state: { conditions: number; groups: number },
): boolean {
  if (depth > DB_FILTER_GROUP_MAX_DEPTH) return false;
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 2 || !owns(value, 'logic') || !owns(value, 'conditions')) return false;
  if (!dbFilterLogic(value.logic, budget)) return false;
  if (!Array.isArray(value.conditions) || value.conditions.length > DB_FILTER_GROUP_MAX_CONDITIONS) return false;
  if (++state.groups > DB_FILTER_GROUP_MAX_GROUPS) return false;
  for (let i = 0; i < value.conditions.length; i++) {
    if (!Object.hasOwn(value.conditions, i)) return false;
    const item = value.conditions[i];
    if (!isRecord(item)) return false;
    if (owns(item, 'conditions')) {
      if (!validateDbDataFilterGroup(item, budget, depth + 1, state)) return false;
    } else {
      if (++state.conditions > DB_FILTER_GROUP_MAX_CONDITIONS) return false;
      if (!dbDataFilter(item, budget)) return false;
    }
  }
  return true;
}

const dbDataFilterGroup: Rule = (value, budget) =>
  validateDbDataFilterGroup(value, budget, 1, { conditions: 0, groups: 0 });

const dbDataSort = shape({
  column: dbIdent,
  direction: oneOf(['asc', 'desc']),
});

const DB_HEX_UPDATE_MAX_CHARS = 1024 * 1024;
const dbHexValue: Rule = (value, budget) =>
  str(DB_HEX_UPDATE_MAX_CHARS)(value, budget) &&
  typeof value === 'string' &&
  value.length % 2 === 0 &&
  /^[0-9a-fA-F]*$/u.test(value);

const dbDataChangeShape = shape({
  op: oneOf(['insert', 'update', 'delete']),
}, {
  key: dbCellRecord,
  original: dbCellRecord,
  values: dbCellRecord,
  blobTokens: stringMap(128, dbIdent, token),
  hexUpdates: stringMap(128, dbIdent, dbHexValue),
});

const dbDataChange: Rule = (value, budget) =>
  dbDataChangeShape(value, budget) && isRecord(value) &&
  !(value.op === 'delete' && isRecord(value.blobTokens) && Object.keys(value.blobTokens).length > 0) &&
  !(value.op === 'delete' && value.hexUpdates !== undefined);

const dbProfileSpecJson: Rule = (value, budget) =>
  str(256 * 1024, 1)(value, budget) &&
  typeof value === 'string' &&
  Buffer.byteLength(value, 'utf8') <= 256 * 1024;

const dbProfileDraft = shape({
  kind: dbProfileKind,
  name: dbNonBlankStr(240),
  specJson: dbProfileSpecJson,
}, {
  id,
  description: str(2048),
  sourceConnId: str(256),
  targetConnId: str(256),
});

const dbRedisPubSubSubscribeShape = shape({
  sessionId: id,
  channels: arr(str(1024, 1), 256),
}, {
  patterns: arr(str(1024, 1), 256),
});

const dbImportColumnMapping = shape({
  sourceName: str(512),
  targetColumn: str(512),
}, {
  sourceIndex: num(0, 10_000),
  targetType: str(256),
  primaryKey: bool,
  skip: bool,
  nullValues: arr(str(128), 64),
  dateFormat: str(128),
});

const dbImportSheetMapping = shape({
  sheet: dbNonBlankStr(256),
  targetTable: dbIdent,
}, {
  createTable: bool,
  columnMappings: arr(dbImportColumnMapping, 2048),
});

const dbImportJobOptions = shape({
  format: dbDataFileFormat,
}, {
  encoding: dbNoCtrlStr(64),
  delimiter: str(16),
  quoteChar: str(8),
  sheet: dbNoCtrlStr(256),
  hasHeader: bool,
  startRow: num(0, 10_000_000),
  createTable: bool,
  targetTable: dbOptName,
  targetSchema: dbOptName,
  columnMappings: arr(dbImportColumnMapping, 2048),
  writeMode: dbImportWriteMode,
  batchSize: num(1, 100_000),
  continueOnError: bool,
  truncateFirst: bool,
  fixedWidths: dbFixedWidths,
  sheetMappings: arr(dbImportSheetMapping, 256),
  useBulkFastPath: bool,
  errorOutputToken: token,
  mongoCollection: dbNoCtrlStr(512),
  redisDb: num(0, 1024),
  esIndex: dbOptionalEsIndexName,
});

const dbExportJobOptions = shape({
  format: dbDataFileFormat,
}, {
  encoding: dbNoCtrlStr(64),
  delimiter: str(16),
  sheet: dbNoCtrlStr(256),
  includeHeader: bool,
  prettyJson: bool,
  extendedInsert: bool,
  includeDdl: bool,
  tables: arr(dbIdent, 2000),
  whereClause: str(65536),
  querySql: text,
  nullRepresentation: str(64),
  batchSize: num(1, 100_000),
  fixedWidths: dbFixedWidths,
  sqlWriteMode: oneOf(['insert', 'replace', 'insert_ignore']),
  multiSheetWorkbook: bool,
  mongoCollection: dbNoCtrlStr(512),
  redisDb: num(0, 1024),
  redisPattern: str(1024),
  esIndex: dbOptionalEsIndexName,
});

const dbBackupJobOptions = shape({}, {
  format: dbBackupFormat,
  includeData: bool,
  compress: bool,
  objects: arr(dbIdent, 2000),
  comment: str(4096),
  useNativeTool: bool,
  singleTransaction: bool,
  includeViews: bool,
  includeRoutines: bool,
  includeTriggers: bool,
  includeEvents: bool,
  includeSequences: bool,
  retentionMaxCount: num(0, 10_000),
  retentionMaxDays: num(0, 3650),
});

const dbRestoreJobOptions = shape({}, {
  mode: oneOf(['execute', 'extract_sql']),
  backupId: id,
  objects: arr(dbIdent, 2000),
  continueOnError: bool,
  useNativeTool: bool,
  dropExisting: bool,
});

const dbSchemaTableMapping = shape({
  sourceTable: dbIdent,
  targetTable: dbIdent,
}, {
  columnMappings: dbColumnMappings,
});

const dbSchemaDiffOptions = shape({}, {
  ignoreComments: bool,
  ignoreAutoIncrement: bool,
  ignoreCollation: bool,
  ignoreForeignKeys: bool,
  ignoreTriggers: bool,
  ignoreViews: bool,
  includeDrops: bool,
  direction: dbSyncDirection,
  tableMappings: arr(dbSchemaTableMapping, 2000),
});

const dbDataDiffTableSpec = shape({
  table: dbIdent,
}, {
  targetTable: dbOptName,
  matchKeys: arr(dbIdent, 128),
  columns: arr(dbIdent, 2048),
  columnMappings: dbColumnMappings,
  whereClause: str(65536),
});

const dbDataDiffOptions = shape({}, {
  chunkSize: num(1, 1_000_000),
  maxDiffSamplesPerTable: num(0, 10_000),
  compareDeletes: bool,
  compareUpdates: bool,
  compareInserts: bool,
  throttleMs: num(0, 60_000),
  direction: dbSyncDirection,
});

const dbDataGenGenerator = oneOf(dbDataGenGenerators);
const dbDataGenScalar: Rule = (value, budget) => {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return str(4096)(value, budget);
  return false;
};

const dbDataGenColumnRuleShape = shape({
  column: dbIdent,
  generator: dbDataGenGenerator,
}, {
  nullRate: floatNum(0, 1),
  unique: bool,
  min: floatNum(-Number.MAX_VALUE, Number.MAX_VALUE),
  max: floatNum(-Number.MAX_VALUE, Number.MAX_VALUE),
  mean: floatNum(-Number.MAX_VALUE, Number.MAX_VALUE),
  stdDev: floatNum(0, Number.MAX_VALUE),
  startDate: dbNoCtrlStr(128),
  endDate: dbNoCtrlStr(128),
  pattern: str(4096),
  values: arr(dbDataGenScalar, 1024),
  weights: arr(floatNum(0, Number.MAX_VALUE), 1024),
  fkTable: dbOptName,
  fkColumn: dbOptName,
  constValue: dbDataGenScalar,
  prefix: str(256),
  step: floatNum(-1_000_000_000, 1_000_000_000),
});

const dbDataGenColumnRule: Rule = (value, budget) => {
  if (!dbDataGenColumnRuleShape(value, budget) || !isRecord(value)) return false;
  if (typeof value.min === 'number' && typeof value.max === 'number' && value.min > value.max) return false;
  return true;
};

const dbDataGenTableRule = shape({
  table: dbIdent,
  rowCount: num(1, 10_000_000),
  columns: arr(dbDataGenColumnRule, 512),
});

const dbTransferJobOptions = shape({}, {
  tables: arr(dbIdent, 2000),
  objectKinds: arr(dbObjectKind, 32),
  views: arr(dbIdent, 2000),
  routines: arr(dbIdent, 2000),
  triggers: arr(dbIdent, 2000),
  events: arr(dbIdent, 2000),
  sequences: arr(dbIdent, 2000),
  targetDatabase: dbOptName,
  targetSchema: dbOptName,
  includeStructure: bool,
  includeData: bool,
  dropTarget: bool,
  deferIndexes: bool,
  lockSourceTables: bool,
  disableForeignKeyChecks: bool,
  enableIdentityInsert: bool,
  resetSequences: bool,
  useBulkFastPath: bool,
  batchSize: num(1, 100_000),
  typeOverrides: stringMap(256, str(256, 1), dbNoCtrlStr(256, 1)),
  continueOnError: bool,
  toSqlFile: bool,
});

const dbSchemaSyncJobOptions = shape({}, {
  planId: id,
  targetDatabase: dbOptName,
  targetSchema: dbOptName,
  itemIds: arr(id, 5000),
  statements: arr(str(MAX_FRAME - 1, 1), 5000),
  direction: dbSyncDirection,
  itemDirections: stringMap(5000, id, dbDirectedSyncDirection),
  continueOnError: bool,
  toSqlFile: bool,
});

const dbDataSyncTableOption = shape({
  table: dbIdent,
  applyInserts: bool,
  applyUpdates: bool,
  applyDeletes: bool,
}, {
  targetTable: dbOptName,
  matchKeys: arr(dbIdent, 128),
  columnMappings: dbColumnMappings,
  direction: dbSyncDirection,
  selectedRowIds: arr(id, 10_000),
  excludedRowIds: arr(id, 10_000),
  rowDirections: stringMap(10_000, id, dbDirectedSyncDirection),
});

const dbDataSyncJobOptions = shape({
  tables: arr(dbDataSyncTableOption, 2000, 1),
}, {
  planId: id,
  targetDatabase: dbOptName,
  targetSchema: dbOptName,
  batchSize: num(1, 100_000),
  throttleMs: num(0, 60_000),
  continueOnError: bool,
  toSqlFile: bool,
});

const dbDataGenJobOptions = shape({
  tables: arr(dbDataGenTableRule, 200, 1),
}, {
  batchSize: num(1, 100_000),
  seed: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  continueOnError: bool,
  toSqlFile: bool,
  prodConfirmed: bool,
});

const dbPrivilegeScope = oneOf(dbPrivilegeScopes);
const dbAdminChangeAction = oneOf(dbAdminChangeActions);
const dbAdminPassword = dbNoCtrlStr(4096);

const dbAdminChangeSpecShape = shape({
  action: dbAdminChangeAction,
  principalName: dbNonBlankStr(256),
}, {
  host: dbNoCtrlStr(256),
  principalKind: oneOf(['user', 'role']),
  authPlugin: dbNoCtrlStr(128),
  hasPassword: bool,
  locked: bool,
  superuser: bool,
  canLogin: bool,
  canCreateDb: bool,
  canCreateRole: bool,
  maxConnections: num(-1, 1_000_000),
  validUntil: dbNoCtrlStr(128),
  roles: arr(dbNonBlankStr(256), 256),
  scope: dbPrivilegeScope,
  database: dbOptName,
  schema: dbOptName,
  objectKind: dbObjectKind,
  objectName: dbOptName,
  columns: arr(dbIdent, 512),
  privileges: arr(dbNonBlankStr(128), 256),
  withGrantOption: bool,
  redisAclRules: arr(dbNonBlankStr(1024), 256),
  sourceUser: dbNoCtrlStr(256),
  sourceHost: dbNoCtrlStr(256),
  copyGrants: bool,
  ifExists: bool,
  ifNotExists: bool,
});

const dbAdminChangeSpec: Rule = (value, budget) => {
  if (!dbAdminChangeSpecShape(value, budget) || !isRecord(value)) return false;
  if (value.action === 'clone_user' && (typeof value.sourceUser !== 'string' || value.sourceUser.trim().length === 0)) {
    return false;
  }
  return true;
};

const dbSearchScope = oneOf(dbSearchScopes);
const dbSearchMatchMode = oneOf(dbSearchMatchModes);

const dbJsonValue = (depth = 0): Rule => (value, budget) => {
  if (depth > 6) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return str(65536)(value, budget);
  if (Array.isArray(value)) return arr(dbJsonValue(depth + 1), 256)(value, budget);
  if (isRecord(value)) return stringMap(64, str(128, 1), dbJsonValue(depth + 1))(value, budget);
  return false;
};

const dbJobOptions = stringMap(64, str(128, 1), dbJsonValue(1));

const dbJobSpecShape = shape({
  kind: dbJobKind,
  requestKey: id,
}, {
  profileId: id,
  sourceConnectionId: id,
  targetConnectionId: id,
  databaseName: dbOptName,
  schemaName: dbOptName,
  objects: arr(dbIdent, 2000),
  sourceToken: token,
  outputToken: token,
  errorOutputToken: token,
  executionLocation: oneOf(['local', 'remote_host']),
  remoteHostId: id,
  remotePath: path,
  overwriteConfirmed: bool,
  mode: oneOf(['execute', 'extract_sql']),
  continueOnError: bool,
  importOptions: dbImportJobOptions,
  exportOptions: dbExportJobOptions,
  backupOptions: dbBackupJobOptions,
  restoreOptions: dbRestoreJobOptions,
  transferOptions: dbTransferJobOptions,
  schemaSyncOptions: dbSchemaSyncJobOptions,
  dataSyncOptions: dbDataSyncJobOptions,
  dataGenOptions: dbDataGenJobOptions,
  options: dbJobOptions,
  confirmed: bool,
});

const dbJobToSqlOptionKeys = [
  'transferOptions',
  'schemaSyncOptions',
  'dataSyncOptions',
  'dataGenOptions',
] as const;

const dbJobSpec: Rule = (value, budget) => {
  if (!dbJobSpecShape(value, budget) || !isRecord(value)) return false;
  if (
    value.mode !== undefined &&
    isRecord(value.restoreOptions) &&
    value.restoreOptions.mode !== undefined &&
    value.mode !== value.restoreOptions.mode
  ) {
    return false;
  }
  if (
    value.errorOutputToken !== undefined &&
    isRecord(value.importOptions) &&
    value.importOptions.errorOutputToken !== undefined &&
    value.errorOutputToken !== value.importOptions.errorOutputToken
  ) {
    return false;
  }
  const genericToSql = isRecord(value.options) ? value.options.toSqlFile : undefined;
  if (typeof genericToSql === 'boolean') {
    for (const key of dbJobToSqlOptionKeys) {
      const typed = value[key];
      if (isRecord(typed) && typeof typed.toSqlFile === 'boolean' && typed.toSqlFile !== genericToSql) {
        return false;
      }
    }
  }
  return true;
};

const dbQueryHistoryDeleteShape = shape({}, { id, connectionId: id, clearAll: bool });

const dialogBinaryFormat = oneOf(dialogBinaryFormats);
const dialogPdfPageSize = oneOf(dialogPdfPageSizes);
const dialogExportBinaryShape = shape({
  token,
  format: dialogBinaryFormat,
  data: str(MAX_PNG_BASE64_CHARS, 1),
});
const dialogPrintPdfShape = shape({
  token,
  title: dbNonBlankStr(256),
  html: str(MAX_PDF_HTML_BYTES, 1),
}, {
  landscape: bool,
  pageSize: dialogPdfPageSize,
});

const dbModelType = oneOf(dbModelTypes);
const dbErNotation = oneOf(dbErNotations);
const dbErCardinality = oneOf(dbErCardinalities);
const dbErTableShape = oneOf(dbErTableShapes);
const dbErNoteKind = oneOf(dbErNoteKinds);
const dbModelSyncDirection = oneOf(dbModelSyncDirections);
const dbModelDictionaryFormat = oneOf(dbModelDictionaryFormats);

const dbErColumn = shape({
  name: dbIdent,
  type: str(256, 1),
  nullable: bool,
}, {
  id,
  logicalName: str(512),
  canonicalType: dbCanonicalType,
  primaryKey: bool,
  autoIncrement: bool,
  unique: bool,
  unsigned: bool,
  length: num(0, 1_000_000_000),
  precision: num(0, 1000),
  scale: num(-1000, 1000),
  defaultValue: str(4096),
  defaultIsExpr: bool,
  comment: str(4096),
});

const dbErTable = shape({
  id,
  name: dbIdent,
  columns: arr(dbErColumn, 2048),
}, {
  logicalName: str(512),
  schema: dbOptName,
  engine: str(128),
  charset: str(128),
  collation: str(128),
  comment: str(4096),
  indexes: arr(dbIndexDef, 512),
  checks: arr(dbCheckConstraintDef, 256),
  color: dbColor,
  group: str(256),
  shape: dbErTableShape,
});

const dbErRelation = shape({
  id,
  sourceTable: dbIdent,
  sourceColumns: arr(dbIdent, 64, 1),
  targetTable: dbIdent,
  targetColumns: arr(dbIdent, 64, 1),
  cardinality: dbErCardinality,
}, {
  name: dbOptName,
  identifying: bool,
  onUpdate: str(64),
  onDelete: str(64),
  comment: str(4096),
});

const dbErSchema = shape({
  tables: arr(dbErTable, 1000),
  relations: arr(dbErRelation, 4000),
}, {
  database: dbOptName,
  schema: dbOptName,
});

const dbErNodeLayout = shape({
  tableId: id,
  x: floatNum(-1_000_000, 1_000_000),
  y: floatNum(-1_000_000, 1_000_000),
}, {
  width: floatNum(1, 100_000),
  height: floatNum(1, 100_000),
  collapsed: bool,
  color: dbColor,
  layer: str(256),
});

const dbErNote = shape({
  id,
  text: str(16384),
  x: floatNum(-1_000_000, 1_000_000),
  y: floatNum(-1_000_000, 1_000_000),
}, {
  width: floatNum(1, 100_000),
  height: floatNum(1, 100_000),
  color: dbColor,
  borderColor: dbColor,
  collapsed: bool,
  kind: dbErNoteKind,
});

const dbErDiagram = shape({
  notation: dbErNotation,
  nodes: arr(dbErNodeLayout, 1000),
}, {
  notes: arr(dbErNote, 1000),
  viewport: shape({
    x: floatNum(-1_000_000, 1_000_000),
    y: floatNum(-1_000_000, 1_000_000),
    zoom: floatNum(0.05, 20),
  }),
  showTypes: bool,
  showComments: bool,
  showCardinality: bool,
});

const dbModelDraft = shape({
  name: dbNonBlankStr(240),
  modelType: dbModelType,
  schema: dbErSchema,
}, {
  id,
  targetEngine: dbEngine,
  targetVersion: dbNoCtrlStr(128),
  description: str(4096),
  diagram: dbErDiagram,
  expectedVersionRev: num(0, Number.MAX_SAFE_INTEGER),
});

const dbModelSaveShape = shape({
  model: dbModelDraft,
}, {
  expectedVersionRev: num(0, Number.MAX_SAFE_INTEGER),
});

const dbModelReverseFromSqlShape = shape({
  name: dbNonBlankStr(240),
  targetEngine: dbEngine,
}, {
  sqlText: text,
  fileToken: token,
  modelType: dbModelType,
});

const dbModelForwardDdlShape = shape({}, {
  modelId: id,
  schema: dbErSchema,
  targetEngine: dbEngine,
  includeDrop: bool,
  includeIndexes: bool,
  includeForeignKeys: bool,
  outputToken: token,
});

const dbModelExportDictionaryShape = shape({
  format: dbModelDictionaryFormat,
  outputToken: token,
}, {
  modelId: id,
  schema: dbErSchema,
  title: dbNonBlankStr(256),
});

const dbModelValidateShape = shape({}, {
  modelId: id,
  model: dbModelDraft,
  targetEngine: dbEngine,
});

const dbModelConvertShape = shape({
  targetModelType: dbModelType,
}, {
  modelId: id,
  model: dbModelDraft,
  targetEngine: dbEngine,
  splitManyToMany: bool,
  saveAsNew: bool,
  newName: dbNoCtrlStr(240),
});

const dbBiSourceType = oneOf(dbBiSourceTypes);
const dbBiChartType = oneOf(dbBiChartTypes);
const dbBiFilterOperator = oneOf(dbBiFilterOperators);
const dbBiAggregationOp = oneOf(dbBiAggregationOps);
const dbBiReportFormat = oneOf(dbBiReportFormats);

const dbBiScalar: Rule = (value, budget) => {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return str(4096)(value, budget);
  return false;
};

const dbBiFilter = shape({
  field: dbIdent,
  operator: dbBiFilterOperator,
}, {
  id,
  value: dbBiScalar,
  values: arr(dbBiScalar, 1024),
  label: str(256),
});

const dbBiAggregation = shape({
  field: dbIdent,
  op: dbBiAggregationOp,
}, {
  alias: dbOptName,
});

const dbBiField = shape({
  name: dbIdent,
  dataType: dbCanonicalType,
}, {
  label: str(256),
  role: oneOf(['dimension', 'measure']),
  expression: str(4096),
});

const dbBiQuerySpec = shape({}, {
  database: dbOptName,
  schema: dbOptName,
  sql: text,
  table: dbOptName,
  fileFormat: dbDataFileFormat,
  sheet: dbNoCtrlStr(256),
  delimiter: str(16),
  hasHeader: bool,
  filters: arr(dbBiFilter, 128),
  aggregations: arr(dbBiAggregation, 64),
  groupBy: arr(dbIdent, 64),
  limit: num(1, 100_000),
});

const dbBiWorkspaceDraft = shape({
  name: dbNonBlankStr(240),
}, {
  id,
  description: str(4096),
});

const dbBiDatasourceDraft = shape({
  workspaceId: id,
  name: dbNonBlankStr(240),
  sourceType: dbBiSourceType,
}, {
  id,
  connectionId: str(256),
  querySpec: dbBiQuerySpec,
  fields: arr(dbBiField, 1024),
});

const dbBiDatasourceQueryShape = shape({
  sourceType: dbBiSourceType,
}, {
  datasourceId: id,
  connectionId: id,
  database: dbOptName,
  schema: dbOptName,
  sql: text,
  table: dbOptName,
  fileToken: token,
  filters: arr(dbBiFilter, 128),
  aggregations: arr(dbBiAggregation, 64),
  groupBy: arr(dbIdent, 64),
  calculatedFields: arr(dbBiField, 128),
  pushdownGroupBy: bool,
  limit: num(1, 100_000),
  timeoutMs: num(100, 300_000),
});

const dbBiChartOptionValue: Rule = (value, budget) => {
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return str(4096)(value, budget);
  return false;
};

const dbBiChartConfigShape = shape({
  id,
  title: dbNonBlankStr(240),
  chartType: dbBiChartType,
  datasourceId: id,
}, {
  subtitle: str(512),
  xField: dbOptName,
  yFields: arr(dbIdent, 64),
  y2Fields: arr(dbIdent, 64),
  sizeField: dbOptName,
  seriesField: dbOptName,
  valueField: dbOptName,
  categoryField: dbOptName,
  pivotRows: arr(dbIdent, 32),
  pivotCols: arr(dbIdent, 32),
  pivotShowSubtotals: bool,
  pivotColorScale: bool,
  gaugeMin: floatNum(-Number.MAX_VALUE, Number.MAX_VALUE),
  gaugeMax: floatNum(-Number.MAX_VALUE, Number.MAX_VALUE),
  aggregations: arr(dbBiAggregation, 64),
  filters: arr(dbBiFilter, 128),
  groupBy: arr(dbIdent, 64),
  sortBy: shape({
    field: dbIdent,
    direction: oneOf(['asc', 'desc']),
  }),
  limit: num(1, 100_000),
  colorPalette: arr(dbColor, 64),
  showLegend: bool,
  showLabels: bool,
  unit: str(64),
  kpiCompareField: dbOptName,
  options: stringMap(64, str(128, 1), dbBiChartOptionValue),
});

const dbBiChartConfig: Rule = (value, budget) => {
  if (!dbBiChartConfigShape(value, budget) || !isRecord(value)) return false;
  if (typeof value.gaugeMin === 'number' && typeof value.gaugeMax === 'number' && value.gaugeMin > value.gaugeMax) {
    return false;
  }
  return true;
};

const dbBiLayoutItem = shape({
  chartId: id,
  x: num(0, 1000),
  y: num(0, 10_000),
  w: num(1, 1000),
  h: num(1, 10_000),
}, {
  minW: num(1, 1000),
  minH: num(1, 10_000),
});

const dbBiDashboardLayout = shape({
  items: arr(dbBiLayoutItem, 256),
}, {
  columns: num(1, 64),
  rowHeight: num(10, 1000),
});

const dbBiDashboardPage = shape({
  id,
  title: dbNonBlankStr(240),
  layout: dbBiDashboardLayout,
  charts: arr(dbBiChartConfig, 128),
}, {
  filters: arr(dbBiFilter, 128),
});

const dbBiDashboardDraft = shape({
  workspaceId: id,
  name: dbNonBlankStr(240),
}, {
  id,
  layout: dbBiDashboardLayout,
  charts: arr(dbBiChartConfig, 128),
  filters: arr(dbBiFilter, 128),
  pages: arr(dbBiDashboardPage, 64),
});

const dbBiReportImageDataUrl: Rule = (value, budget) =>
  str(MAX_FRAME - 1, 1)(value, budget) &&
  typeof value === 'string' &&
  /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);base64,[A-Za-z0-9+/=\s]+$/iu.test(value);

const dbBiReportSvgMarkup: Rule = (value, budget) =>
  str(MAX_FRAME - 1, 1)(value, budget) &&
  typeof value === 'string' &&
  isSafeSvgMarkup(value);

const dbBiReportSection = shape({
  title: dbNonBlankStr(256),
}, {
  subtitle: str(512),
  description: str(4096),
  chartType: dbBiChartType,
  imageDataUrl: dbBiReportImageDataUrl,
  svgMarkup: dbBiReportSvgMarkup,
  kpiValue: str(256),
  kpiDelta: str(256),
  columns: arr(str(256), 512),
  rows: arr(arr(dbBiScalar, 512), 10_000),
});

const dbAutomationStepKind = oneOf(dbAutomationStepKinds);
const dbAutomationOnError = oneOf(dbAutomationOnErrors);
const dbAutomationWebhookType = oneOf(dbAutomationWebhookTypes);
const dbAutomationRemoteMethod = oneOf(dbAutomationRemoteMethods);

const dbAutomationStepShape = shape({
  id,
  kind: dbAutomationStepKind,
}, {
  name: str(256),
  profileId: id,
  savedQueryId: id,
  connectionId: id,
  databaseName: dbOptName,
  enabled: bool,
  timeoutSeconds: num(1, 86_400),
});

const dbAutomationStep: Rule = (value, budget) => {
  if (!dbAutomationStepShape(value, budget) || !isRecord(value)) return false;
  if (value.kind === 'profile' && value.profileId === undefined) return false;
  if (value.kind === 'saved_query' && value.savedQueryId === undefined) return false;
  return true;
};

const dbWebhookUrl: Rule = (value, budget) => {
  if (!dbNoCtrlStr(2048)(value, budget) || typeof value !== 'string') return false;
  if (value === '') return true;
  try {
    const parsed = new URL(value);
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname !== '' &&
      parsed.password === '';
  } catch {
    return false;
  }
};

// Strictly forbid any password/secret fields inside notify config; secrets must only pass via top-level notifySecret on db.automation.batch.save.
const dbAutomationNotifyConfig = shape({}, {
  desktop: bool,
  smtpHost: dbNoCtrlStr(256),
  smtpPort: port,
  smtpUser: dbNoCtrlStr(256),
  smtpTo: arr(dbNonBlankStr(320), 64),
  smtpTls: bool,
  webhookType: dbAutomationWebhookType,
  webhookUrl: dbWebhookUrl,
  onSuccess: bool,
  onFailure: bool,
  hasNotifySecret: bool,
});

const dbAutomationBatchDraft = shape({
  name: dbNonBlankStr(240),
  steps: arr(dbAutomationStep, 128, 1),
}, {
  id,
  description: str(4096),
  onError: dbAutomationOnError,
  notify: dbAutomationNotifyConfig,
});

const dbAutomationBatchSaveShape = shape({
  batch: dbAutomationBatchDraft,
}, {
  notifySecret: dbNoCtrlStr(4096),
  clearNotifySecret: bool,
});

const dbAutomationScheduleDraft = shape({
  batchId: id,
  name: dbNonBlankStr(240),
  cronExpr: dbNonBlankStr(128),
}, {
  id,
  timezone: dbNoCtrlStr(128),
  enabled: bool,
});

const dbAutomationRemoteDeployPreviewFields: Fields = {
  batchId: id,
  hostId: id,
  method: dbAutomationRemoteMethod,
  cronExpr: dbNonBlankStr(128),
};

const dbAutomationScriptName: Rule = (value, budget) => str(64, 1)(value, budget) &&
  typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value) && !value.includes('..');

const dbAutomationRemoteDeployOptionalFields: Fields = {
  scheduleId: id,
  remoteDir: dbNoCtrlStr(4096),
  scriptName: dbAutomationScriptName,
};

const dbWorkspaceConflictPolicy = oneOf(dbWorkspaceConflictPolicies);
const dbWorkspaceSyncMode = oneOf(dbWorkspaceSyncModes);
const dbWorkspaceSyncDirection = oneOf(dbWorkspaceSyncDirections);
const dbWorkspaceSecret = dbNoCtrlStr(4096);
const dbUriCredentialRe = /[a-z][a-z0-9+.-]*:\/\/[^/\s@]+@/iu;

const dbWorkspaceExportScope = shape({}, {
  groups: bool,
  connections: bool,
  savedQueries: bool,
  snippets: bool,
  favorites: bool,
  profiles: bool,
  models: bool,
  bi: bool,
  automation: bool,
});

const dbWorkspaceSyncUrl: Rule = (value, budget) => {
  if (!dbNoCtrlStr(2048)(value, budget) || typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (trimmed === '') return true;
  if (/[\s\\?#]/u.test(trimmed)) return false;
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  const schemeEnd = candidate.indexOf('://');
  if (schemeEnd <= 0) return false;
  const afterScheme = candidate.slice(schemeEnd + 3);
  const slashIndex = afterScheme.indexOf('/');
  const authority = slashIndex >= 0 ? afterScheme.slice(0, slashIndex) : afterScheme;
  if (!authority || authority.includes('@')) return false;
  try {
    const parsed = new URL(candidate);
    if (parsed.port !== '') {
      const portNum = Number(parsed.port);
      if (!Number.isSafeInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    }
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname !== '' &&
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.search === '' &&
      parsed.hash === '';
  } catch {
    return false;
  }
};

const dbWorkspaceWebdavUser: Rule = (value, budget) =>
  dbNoCtrlStr(256)(value, budget) && typeof value === 'string' && !dbUriCredentialRe.test(value);

const dbWorkspaceS3Token = (max: number): Rule => (value, budget) => {
  if (!dbNoCtrlStr(max)(value, budget) || typeof value !== 'string') return false;
  return !/[/\\?#@ \t]/u.test(value.trim());
};

const dbWorkspaceS3Prefix: Rule = (value, budget) =>
  dbNoCtrlStr(1024)(value, budget) && typeof value === 'string' && !/[\\?#]/u.test(value) && !dbUriCredentialRe.test(value);

const dbWorkspaceS3AccessKey: Rule = (value, budget) => {
  if (!dbNoCtrlStr(256)(value, budget) || typeof value !== 'string') return false;
  const trimmed = value.trim();
  return !/[ \t]/u.test(trimmed) && !dbUriCredentialRe.test(trimmed);
};

// Strictly forbid any password/token/secret/passphrase fields and raw gitDir paths inside sync config;
// secrets pass via top-level authSecret/passphrase and Git sync directories pass exclusively via top-level dirToken.
const dbWorkspaceSyncConfigDraft = shape({
  mode: dbWorkspaceSyncMode,
}, {
  webdavUrl: dbWorkspaceSyncUrl,
  webdavUser: dbWorkspaceWebdavUser,
  s3Endpoint: dbWorkspaceSyncUrl,
  s3Region: dbWorkspaceS3Token(128),
  s3Bucket: dbWorkspaceS3Token(256),
  s3Prefix: dbWorkspaceS3Prefix,
  s3AccessKey: dbWorkspaceS3AccessKey,
  encryptRemote: bool,
  includeSecrets: bool,
});

const dbWorkspaceSyncConfigSaveShape = shape({
  config: dbWorkspaceSyncConfigDraft,
}, {
  dirToken: token,
  authSecret: dbWorkspaceSecret,
  clearAuthSecret: bool,
  passphrase: dbWorkspaceSecret,
  clearPassphrase: bool,
});

const dbEsMethod = oneOf(dbEsMethods);

const dbEsRequestPath: Rule = (value, budget) => {
  if (!dbNonBlankStr(4096)(value, budget) || typeof value !== 'string') return false;
  if (!value.startsWith('/') || value.startsWith('//') || /[\s\\#]/u.test(value) || value.includes('://')) return false;
  const queryIndex = value.indexOf('?');
  const pathPart = queryIndex >= 0 ? value.slice(0, queryIndex) : value;
  return !pathPart.includes('..');
};

const dbDocGenerateShape = shape({
  connectionId: id,
  format: dbDocFormat,
}, {
  database: dbOptName,
  schema: dbOptName,
  outputToken: token,
  title: dbNoCtrlStr(256),
  tables: arr(dbIdent, 2000),
  includeViews: bool,
  includeRoutines: bool,
  includeTriggers: bool,
  includeIndexes: bool,
  includeForeignKeys: bool,
  includeSampleRows: bool,
  sampleRowLimit: num(1, 20),
});

const dbMonitorAlertMetric = oneOf(dbMonitorAlertMetrics);
const dbMonitorAlertOperator = oneOf(dbMonitorAlertOperators);
const dbMonitorVariableName: Rule = (value, budget) =>
  str(128, 1)(value, budget) &&
  typeof value === 'string' &&
  /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/u.test(value);

const dbMonitorAlertRuleDraft = shape({
  name: dbNonBlankStr(240),
  metric: dbMonitorAlertMetric,
  operator: dbMonitorAlertOperator,
  threshold: floatNum(-Number.MAX_VALUE, Number.MAX_VALUE),
}, {
  id,
  connectionId: dbNoCtrlStr(256),
  enabled: bool,
  cooldownSec: num(0, 86_400),
  webhookUrl: dbWebhookUrl,
  desktopNotify: bool,
});

const securityLockConfigureShape = shape({
  enabled: bool,
}, {
  currentPassword: dbNoCtrlStr(1024),
  newPassword: dbNoCtrlStr(1024),
  idleTimeoutMin: num(0, 1440),
});

export const detachedTabKinds = [
  'overview',
  'table',
  'query',
  'console',
  'redis',
  'designer',
  'mongo',
  'ddl',
  'transfer',
  'schema_sync',
  'data_sync',
  'data_gen',
  'monitor',
  'user_admin',
  'global_search',
  'modeler',
  'bi_dashboard',
  'automation',
  'elasticsearch',
  'workspace_sync',
] as const;
const detachedTabKind = oneOf(detachedTabKinds);
const detachedConnectionRequiredTabKinds = new Set<string>([
  'overview',
  'table',
  'query',
  'console',
  'redis',
  'designer',
  'mongo',
  'ddl',
  'elasticsearch',
]);
const detachedUrlSchemeRe = /(?:[a-z][a-z0-9+.-]*:\/\/|\b(?:javascript|vbscript|data|file|about)\s*:)/iu;
const detachedHtmlTagRe = /<[a-z!/]/iu;
const detachedTitle: Rule = (value, budget) =>
  dbNonBlankStr(200)(value, budget) &&
  typeof value === 'string' &&
  !detachedUrlSchemeRe.test(value) &&
  !detachedHtmlTagRe.test(value);
const detachedIdentifier = (max: number): Rule => (value, budget) =>
  dbNoCtrlStr(max)(value, budget) &&
  typeof value === 'string' &&
  !/\s/u.test(value) &&
  !/[<>]/u.test(value) &&
  !detachedUrlSchemeRe.test(value);
const detachedTargetText = (max: number): Rule => (value, budget) =>
  dbNoCtrlStr(max)(value, budget) &&
  typeof value === 'string' &&
  !detachedUrlSchemeRe.test(value) &&
  !detachedHtmlTagRe.test(value);

const windowOpenDetachedShape = shape({
  title: detachedTitle,
  tabKind: detachedTabKind,
  connectionId: detachedIdentifier(256),
}, {
  database: detachedTargetText(512),
  schema: detachedTargetText(512),
  objectName: detachedTargetText(4096),
  objectKind: dbObjectKind,
  sql: text,
  redisDb: num(0, 1024),
  collection: detachedTargetText(512),
  modelId: detachedIdentifier(256),
  workspaceId: detachedIdentifier(256),
  dashboardId: detachedIdentifier(256),
});

const schemas = {
  'core.status': empty,
  'dialog.pick': shape({ purpose: oneOf(purposes) }, { defaultName: safeFileName }),
  'dialog.export': shape({ token, text }),
  'dialog.exportBinary': (value, budget) => {
    if (!dialogExportBinaryShape(value, budget) || !isRecord(value)) return false;
    try {
      if (value.format === 'png') decodeAndValidatePng(value.data as string);
      else validateAndEncodeSvg(value.data as string);
      return true;
    } catch {
      return false;
    }
  },
  'dialog.printPdf': (value, budget) => {
    if (!dialogPrintPdfShape(value, budget) || !isRecord(value)) return false;
    try {
      sanitizePrintHtml(value.html as string);
      return true;
    } catch {
      return false;
    }
  },
  'clipboard.readFiles': empty,
  'clipboard.readText': empty,
  'clipboard.writeText': shape({ text: clipboardText }),
  'update.status': empty,
  'update.check': empty,
  'update.download': empty,
  'update.cancel': empty,
  'update.install': empty,
  'notify.show': shape({ title: notifyTitle, body: notifyBody }),
  'window.openDetached': (value, budget) =>
    windowOpenDetachedShape(value, budget) &&
    isRecord(value) &&
    (!detachedConnectionRequiredTabKinds.has(value.tabKind as string) ||
      (typeof value.connectionId === 'string' && value.connectionId.length > 0)),
  'window.list': empty,
  'window.focus': shape({ windowId: num(1, Number.MAX_SAFE_INTEGER) }),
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
  'files.download': shape({ ...hostPath, token }, { overwrite: bool }),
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
  'image.hub.search': imageHubSearch,
  'image.hub.tags': imageHubTags,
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
  'security.lock.status': empty,
  'security.lock.configure': (value, budget) => {
    if (!securityLockConfigureShape(value, budget) || !isRecord(value)) return false;
    if (typeof value.newPassword === 'string' && value.newPassword.length > 0 && value.newPassword.length < 6) {
      return false;
    }
    return true;
  },
  'security.lock.lock': empty,
  'security.lock.unlock': shape({ password: dbNoCtrlStr(1024, 1) }),
  'db.group.list': empty,
  'db.group.save': dbGroupDraft,
  'db.group.delete': shape({ id }),
  'db.connection.list': shape({}, { groupId: str(256), engine: dbEngine, sshHostId: id }),
  'db.connection.probe': (value, budget) =>
    dbConnectionProbeShape(value, budget) && isRecord(value) &&
    ((value.connection === undefined) !== (value.connectionId === undefined)) &&
    !(value.clearProxyPassword === true && typeof value.proxyPassword === 'string' && value.proxyPassword.length > 0),
  'db.connection.save': (value, budget) =>
    dbConnectionSaveShape(value, budget) && isRecord(value) &&
    (value.probeId !== undefined || value.connection !== undefined) &&
    !(value.clearProxyPassword === true && typeof value.proxyPassword === 'string' && value.proxyPassword.length > 0),
  'db.connection.delete': shape({ id }),
  'db.connection.parseUri': shape({ uri: dbNoCtrlStr(8192, 1) }, { engineHint: dbEngine }),
  'db.connection.fromHostApp': shape({ hostId: id, appId: id }, { port }),
  'db.connection.discoverHost': shape({ hostId: id }, { includeDocker: bool }),
  'db.connection.presets': empty,
  'db.session.open': shape({ connectionId: id }, {
    databaseName: dbOptName,
    schemaName: dbOptName,
    readOnly: bool,
    purpose: oneOf(['workspace', 'query', 'data', 'console']),
  }),
  'db.session.close': shape({ sessionId: id }, { forceRollback: bool }),
  'db.session.list': shape({}, { connectionId: id, inTransactionOnly: bool }),
  'db.session.useDatabase': shape({ sessionId: id, databaseName: dbIdent }, { schemaName: dbOptName }),
  'db.session.txBegin': shape({ sessionId: id }, { readOnly: bool, isolationLevel: dbNoCtrlStr(64) }),
  'db.session.txCommit': shape({ sessionId: id }),
  'db.session.txRollback': shape({ sessionId: id }, { savepoint: str(128, 1) }),
  'db.session.txSavepoint': shape({ sessionId: id, action: oneOf(['create', 'release', 'rollback']), name: str(128, 1) }),
  'db.meta.listObjects': shape({ connectionId: id, kind: dbObjectKind }, {
    sessionId: id, database: dbOptName, schema: dbOptName, filter: str(512), limit, offset,
  }),
  'db.meta.inspectObject': shape({ connectionId: id, kind: dbObjectKind, name: dbObjectName }, {
    sessionId: id, database: dbOptName, schema: dbOptName,
  }),
  'db.meta.getDDL': shape({ connectionId: id, kind: dbObjectKind, name: dbObjectName }, {
    sessionId: id, database: dbOptName, schema: dbOptName,
  }),
  'db.meta.previewDDL': shape({ connectionId: id, spec: dbDdlChangeSpec }, { sessionId: id }),
  'db.meta.applyDDL': shape({ connectionId: id, spec: dbDdlChangeSpec, confirmed: bool }, {
    sessionId: id, expectedSql: text,
  }),
  'db.meta.dropObject': shape({ connectionId: id, kind: dbObjectKind, name: dbObjectName, confirmed: bool }, {
    sessionId: id, database: dbOptName, schema: dbOptName, cascade: bool, ifExists: bool,
  }),
  'db.meta.renameObject': shape({ connectionId: id, kind: dbObjectKind, name: dbObjectName, newName: dbObjectName, confirmed: bool }, {
    sessionId: id, database: dbOptName, schema: dbOptName,
  }),
  'db.meta.truncateTable': shape({ connectionId: id, name: dbIdent, confirmed: bool }, {
    sessionId: id, database: dbOptName, schema: dbOptName, cascade: bool, restartIdentity: bool,
  }),
  'db.meta.completionIndex': shape({ connectionId: id }, {
    sessionId: id, database: dbOptName, schema: dbOptName, forceRefresh: bool,
  }),
  'db.meta.maintainObject': shape({
    connectionId: id, objectKind: dbObjectKind, objectName: dbObjectName, action: dbMaintainAction,
  }, {
    sessionId: id, database: dbOptName, schema: dbOptName,
  }),
  'db.meta.dependencies': shape({
    connectionId: id, objectKind: dbObjectKind, objectName: dbObjectName,
  }, {
    sessionId: id, database: dbOptName, schema: dbOptName,
  }),
  'db.query.execute': shape({ sessionId: id, sql: str(MAX_FRAME - 1, 1) }, {
    parameters: dbQueryParameters,
    maxRows: num(0, 100_000),
    continueOnError: bool,
    confirmedDangerous: bool,
    databaseName: dbOptName,
    schemaName: dbOptName,
  }),
  'db.query.fetchMore': shape({ cursorId: id }, { maxRows: num(1, 100_000), maxBytes: num(1, DB_MAX_CHUNK_BYTES) }),
  'db.query.closeCursor': shape({ cursorId: id }),
  'db.query.readCell': shape({ cellId: id }, {
    offset,
    length: num(1, DB_MAX_CHUNK_BYTES),
    encoding: oneOf(['utf8', 'hex', 'base64']),
    exportToken: token,
  }),
  'db.query.cancel': shape({ executionId: id }, { sessionId: id }),
  'db.query.format': shape({ engine: dbEngine, sql: text }, { indentSpaces: num(1, 16), uppercaseKeywords: bool }),
  'db.query.explain': shape({ sessionId: id, sql: str(MAX_FRAME - 1, 1) }, {
    analyze: bool, format: oneOf(['text', 'json', 'tree']),
  }),
  'db.query.lint': shape({ engine: dbEngine, sql: text }, {
    database: dbOptName,
    connectionId: id,
  }),
  'db.query.profile': shape({ sessionId: id, sql: str(MAX_FRAME - 1, 1) }, {
    analyze: bool,
  }),
  'db.console.exec': shape({ sessionId: id, input: str(MAX_FRAME - 1, 1) }, {
    confirmed: bool,
  }),
  'db.routine.execute': shape({
    sessionId: id,
    kind: oneOf(['function', 'procedure']),
    name: dbNonBlankStr(1024),
  }, {
    database: dbOptName,
    schema: dbOptName,
    args: arr(dbRoutineExecuteArg, 256),
    confirmed: bool,
  }),
  'db.query.history.list': shape({}, {
    connectionId: id, engine: dbEngine, search: str(512), status: oneOf(['succeeded', 'failed', 'cancelled']), limit, offset,
  }),
  'db.query.history.delete': (value, budget) =>
    dbQueryHistoryDeleteShape(value, budget) && isRecord(value) &&
    (value.id !== undefined || value.connectionId !== undefined || value.clearAll === true),
  'db.query.saved.list': shape({}, {
    connectionId: id, engine: dbEngine, folder: str(512), favoritesOnly: bool, search: str(512),
  }),
  'db.query.saved.save': shape({ title: str(512, 1), engine: dbEngine, sqlText: text }, {
    id, connectionId: str(256), databaseName: dbOptName, folder: str(512), paramsSchema: arr(dbSavedQueryParam, 128), isFavorite: bool,
  }),
  'db.query.saved.delete': shape({ id }),
  'db.query.snippet.list': shape({}, { engine: dbEngineOrAny, category: str(256), search: str(512) }),
  'db.query.snippet.save': shape({ category: str(256, 1), title: str(512, 1), engine: dbEngineOrAny, body: str(65536, 1) }, {
    id, description: str(4096), sortOrder: dbSortOrder,
  }),
  'db.query.snippet.delete': shape({ id }),
  'db.favorites.list': shape({}, { connectionId: id }),
  'db.favorites.save': shape({ connectionId: id, objectType: dbObjectKind, objectName: dbObjectName }, {
    id, databaseName: dbOptName, schemaName: dbOptName, alias: str(512), sortOrder: dbSortOrder,
  }),
  'db.favorites.delete': shape({ id }),
  'db.data.browse': shape({ sessionId: id, table: dbIdent }, {
    database: dbOptName,
    schema: dbOptName,
    columns: arr(dbIdent, 1024),
    filters: arr(dbDataFilter, 128),
    filterGroup: dbDataFilterGroup,
    whereSql: str(65536),
    sorts: arr(dbDataSort, 64),
    limit: num(1, 10_000),
    offset,
    countTotal: bool,
  }),
  'db.data.lookupFk': shape({ sessionId: id, refTable: dbIdent, refColumn: dbIdent }, {
    database: dbOptName, schema: dbOptName, displayColumns: arr(dbIdent, 32), search: str(512), limit: num(1, 1000), offset,
  }),
  'db.data.applyChanges': shape({ sessionId: id, table: dbIdent, changes: arr(dbDataChange, 1000, 1) }, {
    database: dbOptName, schema: dbOptName, previewOnly: bool, useTransaction: bool, confirmed: bool,
  }),
  'db.import.inspectFile': shape({ fileToken: token }, {
    format: dbDataFileFormat,
    encoding: dbNoCtrlStr(64),
    delimiter: str(16),
    sheet: dbNoCtrlStr(256),
    hasHeader: bool,
    maxPreviewRows: num(1, 1000),
    fixedWidths: dbFixedWidths,
  }),
  'db.profile.list': shape({}, { kind: dbProfileKind }),
  'db.profile.save': shape({ profile: dbProfileDraft }),
  'db.profile.delete': shape({ id }),
  'db.backup.list': shape({}, { connectionId: id, database: dbOptName }),
  'db.backup.delete': shape({ id }, { deleteFile: bool }),
  'db.backup.prune': shape({
    connectionId: id,
  }, {
    databaseName: dbOptName,
    keepCount: num(0, 10_000),
    keepDays: num(0, 3650),
    dryRun: bool,
    deleteFiles: bool,
  }),
  'db.backup.inspectFile': shape({ fileToken: token }, { targetConnectionId: id }),
  'db.mongo.find': shape({ sessionId: id, database: dbIdent, collection: dbIdent }, {
    filterJson: text,
    projectionJson: str(65536),
    sortJson: str(16384),
    skip: offset,
    limit: num(1, 10_000),
    explain: bool,
  }),
  'db.mongo.aggregate': shape({
    sessionId: id, database: dbIdent, collection: dbIdent, pipelineJson: str(MAX_FRAME - 1, 1),
  }, {
    explain: bool,
    maxDocs: num(1, 100_000),
  }),
  'db.mongo.mutate': shape({
    sessionId: id, database: dbIdent, collection: dbIdent, op: dbMongoMutateOp,
  }, {
    filterJson: text,
    documentJson: text,
    updateJson: text,
    upsert: bool,
    confirmed: bool,
  }),
  'db.mongo.indexes': shape({
    sessionId: id, database: dbIdent, collection: dbIdent, action: oneOf(['list', 'create', 'drop']),
  }, {
    name: dbOptName,
    keysJson: str(16384),
    unique: bool,
    sparse: bool,
    ttlSeconds: num(0, 2_147_483_647),
  }),
  'db.mongo.validation': shape({
    sessionId: id, database: dbIdent, collection: dbIdent, action: oneOf(['get', 'set']),
  }, {
    validatorJson: text,
    validationLevel: oneOf(['off', 'strict', 'moderate']),
    validationAction: oneOf(['error', 'warn']),
  }),
  'db.mongo.gridfs.list': shape({ sessionId: id, database: dbIdent }, {
    bucket: dbOptName,
    limit: num(1, 10_000),
    skip: offset,
    filterName: str(512),
  }),
  'db.mongo.gridfs.upload': shape({
    sessionId: id, database: dbIdent, filename: dbNonBlankStr(512), fileToken: token,
  }, {
    bucket: dbOptName,
    contentType: dbNoCtrlStr(256),
  }),
  'db.mongo.gridfs.download': shape({
    sessionId: id, database: dbIdent, fileId: id, outputToken: token,
  }, {
    bucket: dbOptName,
  }),
  'db.mongo.gridfs.delete': shape({
    sessionId: id, database: dbIdent, fileId: id,
  }, {
    bucket: dbOptName,
    confirmed: bool,
  }),
  'db.mongo.createCollection': (value, budget) => {
    if (!dbMongoCreateCollectionShape(value, budget) || !isRecord(value)) return false;
    if (value.kind === 'capped' && typeof value.cappedSizeBytes !== 'number') return false;
    if (value.kind === 'timeseries' && (typeof value.timeField !== 'string' || value.timeField.trim().length === 0)) return false;
    if (value.kind === 'view' && (typeof value.viewOn !== 'string' || value.viewOn.trim().length === 0)) return false;
    return true;
  },
  'db.mongo.diff': shape({
    sourceConnectionId: dbNonBlankStr(256),
    sourceDatabase: dbNonBlankStr(512),
    sourceCollection: dbNonBlankStr(512),
    targetConnectionId: dbNonBlankStr(256),
    targetDatabase: dbNonBlankStr(512),
    targetCollection: dbNonBlankStr(512),
  }, {
    compareIndexes: bool,
    compareValidation: bool,
    compareDocuments: bool,
    maxDocs: num(1, 1000),
  }),
  'db.mongo.transfer': shape({
    sourceConnectionId: dbNonBlankStr(256),
    sourceDatabase: dbNonBlankStr(512),
    sourceCollection: dbNonBlankStr(512),
    targetConnectionId: dbNonBlankStr(256),
    targetDatabase: dbNonBlankStr(512),
    targetCollection: dbNonBlankStr(512),
  }, {
    mode: oneOf(['insert', 'upsert']),
    copyIndexes: bool,
    copyValidation: bool,
    dropTarget: bool,
    filterJson: text,
    confirmed: bool,
  }),
  'db.mongo.backup': shape({
    sessionId: id,
    database: dbNonBlankStr(512),
    outputToken: token,
  }, {
    collections: arr(dbNonBlankStr(512), 2000),
    includeIndexes: bool,
    includeValidation: bool,
    compress: bool,
  }),
  'db.mongo.restore': shape({
    sessionId: id,
    database: dbNonBlankStr(512),
    fileToken: token,
  }, {
    dropExisting: bool,
    restoreIndexes: bool,
    restoreValidation: bool,
    confirmed: bool,
  }),
  'db.redis.scanKeys': shape({ sessionId: id }, {
    db: num(0, 1024), pattern: str(1024), keyType: dbRedisKeyType, cursor: str(128), count: num(1, 10_000), includeMeta: bool,
  }),
  'db.redis.getKey': shape({ sessionId: id, key: str(4096, 1) }, {
    db: num(0, 1024), cursor: str(128), match: str(1024), count: num(1, 10_000),
    start: num(-1_000_000, 1_000_000_000), stop: num(-1_000_000, 1_000_000_000),
  }),
  'db.redis.mutateKey': shape({ sessionId: id, key: str(4096, 1), action: dbRedisMutateAction }, {
    db: num(0, 1024),
    value: text,
    newKey: str(4096, 1),
    ttlSeconds: num(-1, 2_147_483_647),
    field: str(4096),
    index: num(-1_000_000_000, 1_000_000_000),
    score: floatNum(-Number.MAX_VALUE, Number.MAX_VALUE),
    direction: oneOf(['left', 'right']),
    streamId: str(256, 1),
    fields: stringMap(256, str(4096, 1), str(65536)),
    bitOffset: num(0, 4_294_967_295),
    bitValue: value => value === 0 || value === 1,
    members: arr(str(65536), 1024),
    longitude: floatNum(-180, 180),
    latitude: floatNum(-90, 90),
    jsonPath: dbNoCtrlStr(1024),
    confirmed: bool,
  }),
  'db.redis.execCommand': shape({ sessionId: id, command: str(65536, 1) }, {
    db: num(0, 1024), args: arr(str(65536), 1024), confirmedDangerous: bool,
  }),
  'db.redis.info': shape({ sessionId: id }, { section: str(128) }),
  'db.redis.pubsub.subscribe': (value, budget) =>
    dbRedisPubSubSubscribeShape(value, budget) && isRecord(value) &&
    ((Array.isArray(value.channels) && value.channels.length > 0) ||
      (Array.isArray(value.patterns) && value.patterns.length > 0)),
  'db.redis.pubsub.unsubscribe': shape({ sessionId: id }, { subscriptionId: id }),
  'db.redis.pubsub.publish': shape({ sessionId: id, channel: str(1024, 1), message: text }),
  'db.redis.memoryAnalyze': shape({
    sessionId: id,
  }, {
    db: num(0, 1024),
    pattern: str(1024),
    maxKeys: num(1, 5000),
    topN: num(1, 200),
  }),
  'db.redis.snapshot': (value, budget) => {
    if (!dbRedisSnapshotShape(value, budget) || !isRecord(value)) return false;
    const hasOutput = value.outputToken !== undefined;
    const hasFile = value.fileToken !== undefined;
    if (value.action === 'export_resp') return hasOutput && !hasFile;
    if (value.action === 'import_resp') return hasFile && !hasOutput;
    return !hasOutput && !hasFile;
  },
  'db.redis.keySync': shape({
    sourceConnectionId: dbNonBlankStr(256),
    targetConnectionId: dbNonBlankStr(256),
    action: dbRedisKeySyncAction,
  }, {
    sourceDb: num(0, 1024),
    targetDb: num(0, 1024),
    pattern: str(1024),
    keys: arr(str(4096, 1), 1000),
    replaceExisting: bool,
    preserveTtl: bool,
    maxKeys: num(1, 5000),
    confirmed: bool,
  }),
  'db.sqlite.remoteSync': shape({
    connectionId: id, action: oneOf(['pull', 'push', 'status']),
  }, {
    forceOverwrite: bool,
  }),
  'db.job.validate': dbJobSpec,
  'db.job.start': dbJobSpec,
  'db.job.list': shape({}, {
    limit, offset, kind: dbJobKind, state, sourceConnectionId: id, targetConnectionId: id, activeOnly: bool,
  }),
  'db.job.get': shape({ jobId: id }, { afterSeq: offset }),
  'db.job.cancel': shape({ jobId: id }),
  'db.job.clearLogs': shape({ jobId: id }),
  'db.diff.schemaPlan': shape({
    sourceConnectionId: id,
    targetConnectionId: id,
  }, {
    sourceDatabase: dbOptName,
    sourceSchema: dbOptName,
    targetDatabase: dbOptName,
    targetSchema: dbOptName,
    tables: arr(dbIdent, 2000),
    options: dbSchemaDiffOptions,
  }),
  'db.diff.dataPlan': shape({
    sourceConnectionId: id,
    targetConnectionId: id,
  }, {
    sourceDatabase: dbOptName,
    sourceSchema: dbOptName,
    targetDatabase: dbOptName,
    targetSchema: dbOptName,
    tables: arr(dbDataDiffTableSpec, 2000),
    options: dbDataDiffOptions,
  }),
  'db.diff.dataRows': shape({
    planId: id,
    table: dbIdent,
  }, {
    actionFilter: oneOf(['all', 'insert', 'update', 'delete']),
    search: str(512),
    offset,
    limit: num(1, 200),
  }),
  'db.diff.cancel': shape({ planId: id }),
  'db.datagen.preview': shape({
    connectionId: id,
    tables: arr(dbDataGenTableRule, 200, 1),
  }, {
    database: dbOptName,
    schema: dbOptName,
    sampleRows: num(1, 1000),
    seed: num(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER),
  }),
  'db.monitor.subscribe': shape({ connectionId: id }, { intervalMs: num(1000, 60_000) }),
  'db.monitor.unsubscribe': shape({}, { subscriptionId: id, sessionId: id }),
  'db.monitor.processList': shape({ connectionId: id }, { includeIdle: bool }),
  'db.monitor.killProcess': shape({ connectionId: id, processId: dbNonBlankStr(256) }, {
    mode: oneOf(['query', 'connection']),
    confirmed: bool,
  }),
  'db.monitor.variables': shape({ connectionId: id }, { filter: dbNoCtrlStr(512) }),
  'db.monitor.setVariable': shape({
    connectionId: id,
    name: dbMonitorVariableName,
    value: dbNoCtrlStr(4096),
  }, {
    scope: oneOf(['global', 'session', 'system']),
    persist: bool,
    confirmed: bool,
  }),
  'db.monitor.locks': shape({ connectionId: id }),
  'db.monitor.slowQueries': shape({ connectionId: id }, {
    limit: num(1, 500),
    minDurationMs: num(0, Number.MAX_SAFE_INTEGER),
  }),
  'db.monitor.alertRule.list': shape({}, { connectionId: dbNoCtrlStr(256) }),
  'db.monitor.alertRule.save': dbMonitorAlertRuleDraft,
  'db.monitor.alertRule.delete': shape({ id }),
  'db.admin.listUsers': shape({ connectionId: id }),
  'db.admin.listRoles': shape({ connectionId: id }),
  'db.admin.inspectGrants': shape({
    connectionId: id,
    principalName: dbNonBlankStr(256),
  }, {
    host: dbNoCtrlStr(256),
    principalKind: oneOf(['user', 'role']),
  }),
  'db.admin.previewGrantDDL': shape({
    connectionId: id,
    change: dbAdminChangeSpec,
  }),
  'db.admin.applyGrantDDL': shape({
    connectionId: id,
    change: dbAdminChangeSpec,
  }, {
    password: dbAdminPassword,
    confirmed: bool,
  }),
  'db.search.start': shape({
    connectionIds: arr(id, 256, 1),
    scope: dbSearchScope,
    query: dbNonBlankStr(1024),
  }, {
    matchMode: dbSearchMatchMode,
    caseSensitive: bool,
    databases: arr(dbIdent, 512),
    objectKinds: arr(dbObjectKind, 32),
    maxHits: num(1, 10_000),
  }),
  'db.search.cancel': shape({ searchId: id }),
  'db.model.list': empty,
  'db.model.get': shape({ id }),
  'db.model.save': (value, budget) => {
    if (!dbModelSaveShape(value, budget) || !isRecord(value) || !isRecord(value.model)) return false;
    if (
      value.expectedVersionRev !== undefined &&
      value.model.expectedVersionRev !== undefined &&
      value.expectedVersionRev !== value.model.expectedVersionRev
    ) {
      return false;
    }
    return true;
  },
  'db.model.delete': shape({ id }),
  'db.model.reverseEngineer': shape({ connectionId: id }, {
    database: dbOptName,
    schema: dbOptName,
    tables: arr(dbIdent, 2000),
    name: dbNonBlankStr(240),
    modelType: dbModelType,
  }),
  'db.model.reverseFromSql': (value, budget) =>
    dbModelReverseFromSqlShape(value, budget) &&
    isRecord(value) &&
    ((typeof value.sqlText === 'string' && value.sqlText.trim().length > 0) || value.fileToken !== undefined),
  'db.model.forwardDDL': (value, budget) =>
    dbModelForwardDdlShape(value, budget) &&
    isRecord(value) &&
    (value.modelId !== undefined || value.schema !== undefined),
  'db.model.syncPlan': shape({
    modelId: id,
    connectionId: id,
    direction: dbModelSyncDirection,
  }, {
    database: dbOptName,
    schema: dbOptName,
    options: dbSchemaDiffOptions,
  }),
  'db.model.exportDictionary': (value, budget) =>
    dbModelExportDictionaryShape(value, budget) &&
    isRecord(value) &&
    (value.modelId !== undefined || value.schema !== undefined),
  'db.model.validate': (value, budget) =>
    dbModelValidateShape(value, budget) &&
    isRecord(value) &&
    (value.modelId !== undefined || value.model !== undefined),
  'db.model.convert': (value, budget) =>
    dbModelConvertShape(value, budget) &&
    isRecord(value) &&
    (value.modelId !== undefined || value.model !== undefined) &&
    (value.newName === undefined || value.newName === '' || (typeof value.newName === 'string' && value.newName.trim().length > 0)),
  'db.bi.workspace.list': empty,
  'db.bi.workspace.save': shape({ workspace: dbBiWorkspaceDraft }),
  'db.bi.workspace.delete': shape({ id }),
  'db.bi.datasource.list': shape({}, { workspaceId: id }),
  'db.bi.datasource.save': shape({ datasource: dbBiDatasourceDraft }),
  'db.bi.datasource.delete': shape({ id }),
  'db.bi.datasource.query': (value, budget) =>
    dbBiDatasourceQueryShape(value, budget) &&
    isRecord(value) &&
    (value.fileToken === undefined || value.sourceType === 'local_file'),
  'db.bi.dashboard.list': shape({}, { workspaceId: id }),
  'db.bi.dashboard.get': shape({ id }),
  'db.bi.dashboard.save': shape({ dashboard: dbBiDashboardDraft }),
  'db.bi.dashboard.delete': shape({ id }),
  'db.bi.exportReport': shape({
    title: dbNonBlankStr(256),
    format: dbBiReportFormat,
    sections: arr(dbBiReportSection, 128, 1),
    outputToken: token,
  }, {
    dashboardId: id,
  }),
  'db.automation.batch.list': empty,
  'db.automation.batch.save': (value, budget) =>
    dbAutomationBatchSaveShape(value, budget) &&
    isRecord(value) &&
    !(value.clearNotifySecret === true && typeof value.notifySecret === 'string' && value.notifySecret.length > 0),
  'db.automation.batch.delete': shape({ id }),
  'db.automation.batch.runNow': shape({ batchId: id }, { confirmed: bool }),
  'db.automation.schedule.list': shape({}, { batchId: id }),
  'db.automation.schedule.save': shape({ schedule: dbAutomationScheduleDraft }),
  'db.automation.schedule.delete': shape({ id }),
  'db.automation.schedule.toggle': shape({ id, enabled: bool }),
  'db.automation.schedule.runs': shape({}, { scheduleId: id, batchId: id, limit }),
  'db.automation.remoteDeployPreview': shape(
    dbAutomationRemoteDeployPreviewFields,
    dbAutomationRemoteDeployOptionalFields,
  ),
  'db.automation.remoteDeployApply': shape(
    { ...dbAutomationRemoteDeployPreviewFields, confirmed: value => value === true },
    dbAutomationRemoteDeployOptionalFields,
  ),
  'db.workspace.exportEncrypted': shape({
    outputToken: token,
  }, {
    includeSecrets: bool,
    passphrase: dbWorkspaceSecret,
    include: dbWorkspaceExportScope,
  }),
  'db.workspace.importPreview': shape({
    fileToken: token,
  }, {
    passphrase: dbWorkspaceSecret,
  }),
  'db.workspace.importApply': shape({
    fileToken: token,
    conflictPolicy: dbWorkspaceConflictPolicy,
  }, {
    passphrase: dbWorkspaceSecret,
    includeSecrets: bool,
    confirmed: bool,
  }),
  'db.workspace.importNcxPreview': shape({
    fileToken: token,
  }, {
    decryptPasswords: bool,
  }),
  'db.workspace.importNcxApply': shape({
    fileToken: token,
    conflictPolicy: dbWorkspaceConflictPolicy,
  }, {
    selectedIndexes: arr(num(0, 100_000), 10_000),
    decryptPasswords: bool,
    targetGroupId: dbNoCtrlStr(256),
    confirmed: bool,
  }),
  'db.workspace.exportNcx': shape({
    outputToken: token,
  }, {
    connectionIds: arr(id, 5000),
    includeEncryptedPasswords: bool,
    navicatVersion: oneOf(['12', '11']),
  }),
  'db.workspace.syncConfig.get': empty,
  'db.workspace.syncConfig.save': (value, budget) =>
    dbWorkspaceSyncConfigSaveShape(value, budget) &&
    isRecord(value) &&
    isRecord(value.config) &&
    (value.dirToken === undefined || value.config.mode === 'git_dir') &&
    !(value.clearAuthSecret === true && typeof value.authSecret === 'string' && value.authSecret.length > 0) &&
    !(value.clearPassphrase === true && typeof value.passphrase === 'string' && value.passphrase.length > 0),
  'db.workspace.syncRun': shape({
    direction: dbWorkspaceSyncDirection,
  }, {
    dirToken: token,
    conflictPolicy: dbWorkspaceConflictPolicy,
    confirmed: bool,
  }),
  'db.es.clusterHealth': shape({ connectionId: id }),
  'db.es.listIndices': shape({ connectionId: id }, { pattern: dbNoCtrlStr(512) }),
  'db.es.getMapping': shape({ connectionId: id, index: dbEsIndexName }),
  'db.es.search': shape({
    connectionId: id,
    index: dbEsIndexName,
  }, {
    queryJson: text,
    from: num(0, 10_000_000),
    size: num(0, 10_000),
  }),
  'db.es.request': shape({
    connectionId: id,
    method: dbEsMethod,
    path: dbEsRequestPath,
  }, {
    bodyJson: text,
    confirmed: bool,
  }),
  'db.driver.catalog': empty,
  'db.doc.generate': (value, budget) =>
    dbDocGenerateShape(value, budget) &&
    isRecord(value) &&
    (value.format === 'pdf' || value.outputToken !== undefined),
} satisfies Record<keyof Methods, Rule>;

export function validate<K extends keyof Methods>(method: K, params: unknown): Methods[K][0] {
  const budgetLimit = method === 'dialog.exportBinary'
    ? MAX_PNG_BASE64_CHARS + 1024
    : method === 'dialog.printPdf'
      ? MAX_PDF_HTML_BYTES + 4096
      : MAX_FRAME;
  if (!schemas[method](params, { remaining: budgetLimit })) throw new DesktopFault('BAD_PARAMS');
  return params as Methods[K][0];
}
