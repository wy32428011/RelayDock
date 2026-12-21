export const VERSION = 1 as const;
export const MAX_FRAME = 2 * 1024 * 1024;
export const DB_MAX_CHUNK_BYTES = 512 * 1024;
export const DB_INLINE_TEXT_LIMIT = 16 * 1024;
export const DB_INLINE_BINARY_LIMIT = 8 * 1024;
export type Theme = 'dark' | 'light' | 'system';
export interface Host {
  id: string; name: string; address: string; port: number; username: string; group: string;
  auth: 'password' | 'key'; os: string; osVersion: string; arch: string; fingerprint: string;
  credentialReady: boolean; lastSeen?: string;
}
export interface HostDraft {
  id?: string; name: string; address: string; port: number; username: string; group: string;
  auth: 'password' | 'key'; secret?: string; keyToken?: string; remember?: boolean;
}
export type Probe = { state: 'trust'; fingerprint: string; changed: boolean } |
  { state: 'ready'; probeId: string; host: Host; sftp: boolean };
export interface Settings {
  theme: Theme; connectionTimeoutSeconds: number; retryCount: number; retryIntervalSeconds: number;
  maxConcurrentHosts: number; repositoryUrl: string; updateCheckUrl: string; proxyUrl: string;
  resourceIndexUrl?: string;
  cacheLimitMiB: number; repositoryTokenSet?: boolean; proxyPasswordSet?: boolean;
}
export interface AppParameter {
  key: string; label: string; type: 'text' | 'number' | 'secret' | 'boolean' | 'select';
  default?: string; required?: boolean; options?: string[]; hint?: string;
}
export interface AppEntry {
  id: string; label: string; family?: string; description: string; category: string;
  versions: string[]; params: AppParameter[]; platforms: string[]; supportsOnline: boolean;
}
export type Kind = 'detect' | 'install' | 'uninstall';
export type TaskState = 'queued' | 'preflight' | 'running' | 'verifying' | 'cancelling' |
  'succeeded' | 'succeeded_with_warning' | 'failed' | 'cancelled' | 'interrupted';
export const activeStates: readonly TaskState[] = ['queued','preflight','running','verifying','cancelling'];
export interface AppStatus {
  installed: boolean | null;
  running: boolean | null;
  version?: string;
  port?: number;
  residue?: boolean;
  bindAddress?: string;
  configPath?: string;
  allowRemoteEffective?: boolean;
}
export interface Task {
  id: string; hostId: string; appId: string; version: string; kind: Kind; state: TaskState;
  stage: string; percent: number; message: string; createdAt: string; updatedAt: string; seq: number;
  result?: AppStatus; batchId?: string;
}
export interface TaskLog { seq: number; text: string; at: string }
export interface Operation {
  hostId: string; appId: string; version?: string; kind: Kind; requestKey: string;
  sourceMode?: 'offline' | 'online'; resourceId?: string; parameters?: Record<string, string>;
  keepData?: boolean; confirmed?: boolean;
}
export interface OfflineResource {
  id: string; appId: string; version: string; os: string; osVersion: string; arch: string;
  source: string; bytes: number; fileCount: number; digest: string; trust: 'reviewed' | 'signed';
}
export type RemoteResourceStatus = 'not_downloaded' | 'up_to_date' | 'update_available';
export interface RemoteResource {
  key: string; appId: string; version: string; os: string; osVersion: string; arch: string;
  source: string; fileCount: number; unpackedBytes: number; manifestDigest: string;
  archiveName: string; archiveBytes: number; archiveSha256: string; downloadUrl: string;
  updatedAt?: string; status: RemoteResourceStatus; installedDigests: string[];
}
export interface RemoteResourceCatalog {
  sourceUrl: string; sourceName: string; releaseTag?: string; generatedAt?: string;
  fetchedAt: string; bundles: RemoteResource[];
}
export type ResourceDownloadState = 'queued' | 'downloading' | 'verifying' | 'committing' | 'succeeded' | 'failed' | 'cancelled';
export const activeDownloadStates: readonly ResourceDownloadState[] = ['queued', 'downloading', 'verifying', 'committing'];
export interface ResourceDownloadTask {
  id: string; key: string; appId: string; version: string; os: string; osVersion: string; arch: string;
  manifestDigest: string; archiveName: string; state: ResourceDownloadState; stage: string;
  downloadedBytes: number; totalBytes: number; percent: number; message: string;
  replaceOld: boolean; replacedDigests?: string[]; errorCode?: string;
  createdAt: string; updatedAt: string; seq: number;
}
export interface TerminalSession {
  sessionId: string; hostId: string; rows: number; cols: number; createdAt: string;
}
export type TerminalClosedCause = 'closed' | 'exited' | 'disconnected';
export type TerminalOutputEventData = { bytesB64: string };
export type TerminalClosedEventData = { reason: string; cause?: TerminalClosedCause };
export interface FileEntry { name: string; path: string; size: number; directory: boolean; modifiedAt?: string; link?: boolean; mode?: number }
export interface CustomApp {
  id: string; name: string; kind: 'SUPPORT' | 'GENERIC' | 'CUSTOM'; description: string; directory: string;
  frontendDirectory: string; configPath: string; startCommand: string; stopCommand: string;
  statusCommand: string; logsPath: string; enabled: boolean;
}
export interface MigrationPreview {
  previewId: string; totals: Record<string, number>; needsCredentials: number;
  changes: { table: string; key: string; kind: 'add'|'reuse'|'update'|'conflict'|'missing'; label?: string }[];
  warnings: string[];
}
export interface LegacyRecord { kind: string; id: string; summary: string; at: string; detail?: string }
export type UpdateStatus = 'idle' | 'checking' | 'available' | 'up-to-date' | 'downloading' | 'downloaded' | 'error' | 'unsupported';
export interface UpdateState {
  status: UpdateStatus;
  currentVersion: string;
  platform: string;
  arch: string;
  repo: string;
  latestVersion?: string;
  releaseName?: string;
  releaseNotes?: string;
  releaseUrl?: string;
  publishedAt?: string;
  assetName?: string;
  assetSize?: number;
  downloadedBytes?: number;
  percent?: number;
  verified?: boolean;
  canInstall: boolean;
  message: string;
}
export type ImageProjectKind =
  | 'java-jar'
  | 'java-war'
  | 'java-source'
  | 'go-source'
  | 'go-binary'
  | 'node-backend'
  | 'python-backend'
  | 'frontend-static'
  | 'frontend-source'
  | 'custom-dockerfile';
export type ImageTargetArch = 'amd64' | 'arm64';
export type ImageEngineMode = 'local' | 'remote';
export type ImageArchiveFormat = 'tar.gz' | 'tar';
export type ImageTaskKind = 'build' | 'deploy';
export interface ImageEngineStatus {
  available: boolean;
  mode: ImageEngineMode;
  hostId?: string;
  clientVersion?: string;
  serverVersion?: string;
  daemonOS?: string;
  daemonArch?: string;
  buildxAvailable: boolean;
  supportedPlatforms: string[];
  canUseSudo?: boolean;
  diskFreeMiB?: number;
  message: string;
}
export interface ImageEnvEntry {
  key: string;
  value: string;
}
export interface ImagePortMapping {
  hostPort?: number;
  containerPort: number;
  protocol?: 'tcp' | 'udp';
}
export type ImageProxyMode = 'none' | 'system' | 'custom';
export interface ImageBuildProxy {
  mode: ImageProxyMode;
  httpProxy?: string;
  httpsProxy?: string;
  noProxy?: string;
}
export interface ImageBuildSpec {
  projectKind: ImageProjectKind;
  imageName: string;
  imageTag: string;
  targetArch: ImageTargetArch;
  engineMode: ImageEngineMode;
  remoteHostId?: string;
  archiveFormat: ImageArchiveFormat;
  keepRemoteImage?: boolean;
  baseImage?: string;
  builderImage?: string;
  port?: number;
  ports?: ImagePortMapping[];
  workDir?: string;
  timezone?: string;
  javaOpts?: string;
  catalinaOpts?: string;
  warContextPath?: string;
  javaBuildTool?: 'maven' | 'gradle';
  javaPackaging?: 'jar' | 'war';
  buildCommand?: string;
  artifactPattern?: string;
  goMainPath?: string;
  goCgoEnabled?: boolean;
  goProxy?: string;
  packageManager?: 'npm' | 'pnpm' | 'yarn';
  startCommand?: string;
  startArgs?: string;
  pythonDepsFile?: string;
  pipIndexUrl?: string;
  npmRegistry?: string;
  frontendOutputDir?: string;
  spaFallback?: boolean;
  enableGzip?: boolean;
  dockerfilePath?: string;
  dockerfileTarget?: string;
  env?: ImageEnvEntry[];
  proxy?: ImageBuildProxy;
  registryMirror?: string;
}
export type ImageHubRole = 'runtime' | 'builder';

export interface ImageHubSearchParams {
  query?: string;
  projectKind?: ImageProjectKind;
  role?: ImageHubRole;
  detectedRuntime?: string;
  javaBuildTool?: 'maven' | 'gradle';
  javaPackaging?: 'jar' | 'war';
  page?: number;
  pageSize?: number;
  proxy?: ImageBuildProxy;
  proxyPassword?: string;
}

export interface ImageHubRepoItem {
  repository: string;       // 规范 Docker Hub 仓库名（官方仓库省略 library/，如 "eclipse-temurin"；第三方如 "azul/zulu-openjdk-alpine"；特例 "scratch"）
  namespace: string;        // 如 "library"、"azul"、""（scratch）
  name: string;             // 如 "eclipse-temurin"、"zulu-openjdk-alpine"、"scratch"
  description: string;
  isOfficial: boolean;
  starCount: number;
  pullCount: number;
  recommended?: boolean;
  recommendedReason?: string;
  suggestedTags?: string[];
}

export interface ImageHubSearchResult {
  query: string;
  source: 'live' | 'fallback';
  warning?: string;
  totalCount: number;
  page: number;
  hasMore: boolean;
  recommended: ImageHubRepoItem[];
  items: ImageHubRepoItem[];
}

export interface ImageHubTagsParams {
  repository: string;
  query?: string;
  targetArch?: ImageTargetArch;
  page?: number;
  pageSize?: number;
  proxy?: ImageBuildProxy;
  proxyPassword?: string;
}

export interface ImageHubTagPlatform {
  os: string;
  architecture: string;     // 规范化值："amd64"、"arm64" 等
  variant?: string;
  sizeBytes: number;
  digest?: string;
}

export interface ImageHubTagItem {
  name: string;             // 如 "17-jre-alpine"
  fullRef: string;          // 如 "eclipse-temurin:17-jre-alpine"
  sizeBytes: number;
  lastUpdated: string;
  digest?: string;
  platforms: ImageHubTagPlatform[];
  supportsTargetArch: boolean;
  archUnknown?: boolean;
}

export interface ImageHubTagsResult {
  repository: string;
  source: 'live' | 'fallback';
  warning?: string;
  totalCount: number;
  page: number;
  hasMore: boolean;
  tags: ImageHubTagItem[];
}

export interface ImageSourceInspection {
  sourceName: string;
  isDirectory: boolean;
  detectedKind: ImageProjectKind;
  candidateKinds: ImageProjectKind[];
  hasDockerfile: boolean;
  dockerfilePath?: string;
  detectedArch?: string;
  detectedRuntime?: string;
  detectedEntrypoints?: string[];
  fileCount: number;
  estimatedBytes: number;
  suggestedSpec: ImageBuildSpec;
  recommendedBaseImages?: ImageHubRepoItem[];
  warnings: string[];
}
export interface ImageBuildPreview {
  dockerfile: string;
  dockerignore: string;
  nginxConf?: string;
  dockerRun: string;
  dockerStop: string;
  dockerStatus: string;
  dockerCompose: string;
  customAppDraft: CustomApp;
  warnings: string[];
}
export interface ImageTask {
  id: string;
  kind: ImageTaskKind;
  state: TaskState;
  stage: string;
  percent: number;
  message: string;
  createdAt: string;
  updatedAt: string;
  seq: number;
  imageRef: string;
  targetArch: ImageTargetArch;
  engineMode: ImageEngineMode;
  hostId?: string;
  sourceName?: string;
  outputName?: string;
  outputBytes?: number;
  outputSha256?: string;
  imageId?: string;
  archiveFormat?: ImageArchiveFormat;
  spec?: ImageBuildSpec;
}
export interface ImageBuildProfile {
  id: string;
  name: string;
  description: string;
  lastSourceName: string;
  spec: ImageBuildSpec;
  updatedAt?: string;
}
export type DbEngine =
  | 'mysql'
  | 'mariadb'
  | 'postgresql'
  | 'sqlite'
  | 'redis'
  | 'mssql'
  | 'oracle'
  | 'mongodb'
  | 'tidb'
  | 'oceanbase_mysql'
  | 'oceanbase_oracle'
  | 'kingbase'
  | 'opengauss'
  | 'clickhouse'
  | 'dm'
  | 'elasticsearch';
export const dbEngines = [
  'mysql', 'mariadb', 'postgresql', 'sqlite', 'redis', 'mssql', 'oracle', 'mongodb',
  'tidb', 'oceanbase_mysql', 'oceanbase_oracle', 'kingbase', 'opengauss', 'clickhouse', 'dm', 'elasticsearch',
] as const satisfies readonly DbEngine[];

export type DbTransportMode = 'direct' | 'relaydock_host' | 'standalone_ssh' | 'http_tunnel';
export const dbTransportModes = [
  'direct', 'relaydock_host', 'standalone_ssh', 'http_tunnel',
] as const satisfies readonly DbTransportMode[];

export type DbTlsMode = 'disabled' | 'preferred' | 'required' | 'verify-ca' | 'verify-full';
export const dbTlsModes = [
  'disabled', 'preferred', 'required', 'verify-ca', 'verify-full',
] as const satisfies readonly DbTlsMode[];

export type DbEnvTag = 'dev' | 'test' | 'staging' | 'prod';
export const dbEnvTags = [
  'dev', 'test', 'staging', 'prod',
] as const satisfies readonly DbEnvTag[];

export type DbAuthMode = 'password' | 'none' | 'token' | 'windows' | 'kerberos' | 'aws_iam' | 'x509';

export const dbErrorCodes = [
  'HOST_IN_USE_BY_DB',
  'DB_NOT_FOUND',
  'DB_ENGINE_UNSUPPORTED',
  'DB_CONNECT_FAILED',
  'DB_AUTH_FAILED',
  'DB_TLS_FAILED',
  'DB_SSH_TUNNEL_FAILED',
  'DB_SSH_TUNNEL_IN_USE',
  'DB_SESSION_NOT_FOUND',
  'DB_SESSION_LIMIT',
  'DB_SESSION_BUSY',
  'DB_CURSOR_NOT_FOUND',
  'DB_CELL_NOT_FOUND',
  'DB_READ_ONLY',
  'DB_DANGEROUS_SQL',
  'DB_CONFIRM_REQUIRED',
  'DB_QUERY_FAILED',
  'DB_QUERY_CANCELLED',
  'DB_TX_REQUIRED',
  'DB_TX_ACTIVE',
  'DB_ROW_CONFLICT',
  'DB_SQLITE_FORBIDDEN_PATH',
  'DB_URI_INVALID',
  'DB_JOB_NOT_FOUND',
  'DB_JOB_CONFLICT',
  'DB_JOB_TERMINAL',
  'DB_REDIS_COMMAND_BLOCKED',
  'DB_REMOTE_FILE_CONFLICT',
  'DB_IMPORT_FAILED',
  'DB_EXPORT_FAILED',
  'DB_MONGO_INVALID_QUERY',
  'DB_PROFILE_CONFLICT',
  'DB_DIFF_CANCELLED',
  'DB_SEARCH_CANCELLED',
  'DB_MONITOR_UNSUPPORTED',
  'DB_ADMIN_UNSUPPORTED',
  'DB_MODEL_CONFLICT',
  'DB_BI_QUERY_FORBIDDEN',
  'DB_CRON_INVALID',
  'DB_AUTOMATION_FAILED',
  'DB_WORKSPACE_INVALID_FORMAT',
  'DB_WORKSPACE_BAD_PASSPHRASE',
  'DB_SYNC_REMOTE_FAILED',
  'DB_ES_REQUEST_FAILED',
  'DB_BACKUP_INVALID',
  'DB_BACKUP_ENCRYPTED',
  'DB_BACKUP_ENGINE_MISMATCH',
  'DB_BACKUP_CORRUPTED',
  'DB_BACKUP_LEGACY_PSC',
] as const;
export type DbErrorCode = typeof dbErrorCodes[number];

export interface DbMySqlOptions {
  charset?: string;
  collation?: string;
  timezone?: string;
  allowNativePasswords?: boolean;
  allowCleartextPasswords?: boolean;
  connectTimeoutSeconds?: number;
}
export interface DbPostgresOptions {
  schema?: string;
  searchPath?: string;
  applicationName?: string;
  statementTimeoutMs?: number;
  preferSimpleProtocol?: boolean;
  connectTimeoutSeconds?: number;
}
export interface DbSqliteOptions {
  busyTimeoutMs?: number;
  foreignKeys?: boolean;
  journalMode?: 'DELETE' | 'TRUNCATE' | 'PERSIST' | 'MEMORY' | 'WAL' | 'OFF';
  syncRemoteWal?: boolean;
  remoteSyncMode?: 'manual' | 'auto_pull' | 'read_only';
}
export interface DbRedisOptions {
  mode?: 'standalone' | 'sentinel' | 'cluster';
  db?: number;
  sentinelMaster?: string;
  sentinelAddresses?: string[];
  clusterAddresses?: string[];
  keySeparator?: string;
  protocolVersion?: 2 | 3;
  connectTimeoutSeconds?: number;
}
export interface DbMssqlOptions {
  auth?: 'sql' | 'windows';
  instance?: string;
  encrypt?: 'disable' | 'false' | 'true' | 'strict';
  trustServerCertificate?: boolean;
  applicationIntent?: 'ReadWrite' | 'ReadOnly';
  schema?: string;
  packetSize?: number;
  multiSubnetFailover?: boolean;
  connectTimeoutSeconds?: number;
}
export interface DbOracleOptions {
  serviceName?: string;
  sid?: string;
  role?: 'normal' | 'sysdba' | 'sysoper';
  schema?: string;
  prefetchRows?: number;
  connectTimeoutSeconds?: number;
}
export interface DbMongoOptions {
  srv?: boolean;
  replicaSet?: string;
  authSource?: string;
  authMechanism?: 'SCRAM-SHA-256' | 'SCRAM-SHA-1' | 'MONGODB-X509' | 'PLAIN';
  directConnection?: boolean;
  readPreference?: 'primary' | 'primaryPreferred' | 'secondary' | 'secondaryPreferred' | 'nearest';
  maxPoolSize?: number;
  retryWrites?: boolean;
  connectTimeoutSeconds?: number;
}
export interface DbTiDbOptions {
  charset?: string;
  collation?: string;
  timezone?: string;
  connectTimeoutSeconds?: number;
}
export interface DbOceanBaseMySqlOptions {
  tenant?: string;
  cluster?: string;
  charset?: string;
  timezone?: string;
  connectTimeoutSeconds?: number;
}
export interface DbOceanBaseOracleOptions {
  tenant?: string;
  cluster?: string;
  serviceName?: string;
  schema?: string;
  connectTimeoutSeconds?: number;
}
export interface DbKingbaseOptions {
  schema?: string;
  searchPath?: string;
  compatibleMode?: 'pg' | 'oracle';
  applicationName?: string;
  connectTimeoutSeconds?: number;
}
export interface DbOpenGaussOptions {
  schema?: string;
  searchPath?: string;
  compatibleMode?: 'pg' | 'oracle';
  applicationName?: string;
  connectTimeoutSeconds?: number;
}
export interface DbClickHouseOptions {
  httpScheme?: 'http' | 'https';
  compress?: boolean;
  maxExecutionTimeSec?: number;
  connectTimeoutSeconds?: number;
}
export interface DbDmOptions {
  schema?: string;
  compatibleMode?: 'dm' | 'oracle' | 'mysql';
  connectTimeoutSeconds?: number;
}
export interface DbElasticsearchOptions {
  scheme?: 'http' | 'https';
  apiKeyMode?: boolean;
  indexPattern?: string;
  requestTimeoutSec?: number;
  connectTimeoutSeconds?: number;
}
export interface DbEngineOptions {
  mysql?: DbMySqlOptions;
  mariadb?: DbMySqlOptions;
  postgresql?: DbPostgresOptions;
  sqlite?: DbSqliteOptions;
  redis?: DbRedisOptions;
  mssql?: DbMssqlOptions;
  oracle?: DbOracleOptions;
  mongodb?: DbMongoOptions;
  tidb?: DbTiDbOptions;
  oceanbaseMysql?: DbOceanBaseMySqlOptions;
  oceanbaseOracle?: DbOceanBaseOracleOptions;
  kingbase?: DbKingbaseOptions;
  opengauss?: DbOpenGaussOptions;
  clickhouse?: DbClickHouseOptions;
  dm?: DbDmOptions;
  elasticsearch?: DbElasticsearchOptions;
  useGlobalProxy?: boolean;
  keepAliveSeconds?: number;
  databaseWhitelist?: string[];
  databaseBlacklist?: string[];
}

export interface DbGroup {
  id: string;
  parentId?: string;
  name: string;
  color?: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}
export interface DbGroupDraft {
  id?: string;
  parentId?: string;
  name: string;
  color?: string;
  sortOrder?: number;
}

export interface DbSshTunnel {
  id: string;
  name: string;
  address: string;
  port: number;
  username: string;
  auth: 'password' | 'key';
  fingerprint: string;
  credentialReady: boolean;
  lastSeen?: string;
  createdAt?: string;
  updatedAt?: string;
}
export interface DbSshTunnelDraft {
  id?: string;
  name?: string;
  address: string;
  port: number;
  username: string;
  auth: 'password' | 'key';
  secret?: string;
  keyToken?: string;
  remember?: boolean;
}

export interface DbTlsConfig {
  mode: DbTlsMode;
  serverName?: string;
  minVersion?: '1.2' | '1.3' | '1.0' | '1.1';
  allowLegacyTls?: boolean;
  caConfigured?: boolean;
  certConfigured?: boolean;
  keyConfigured?: boolean;
  keyPassphraseSet?: boolean;
  caName?: string;
  certName?: string;
  keyName?: string;
}
export interface DbTlsDraft {
  mode: DbTlsMode;
  serverName?: string;
  minVersion?: '1.2' | '1.3' | '1.0' | '1.1';
  allowLegacyTls?: boolean;
  caToken?: string;
  certToken?: string;
  keyToken?: string;
  keyPassphrase?: string;
  clearCa?: boolean;
  clearCert?: boolean;
  clearKey?: boolean;
  clearKeyPassphrase?: boolean;
}

export const dbHttpTunnelScriptTypes = ['php', 'asp', 'jsp', 'generic'] as const;
export type DbHttpTunnelScriptType = typeof dbHttpTunnelScriptTypes[number];

export interface DbHttpTunnelConfig {
  url: string;
  authMode?: 'none' | 'basic' | 'bearer' | 'shared_secret';
  username?: string;
  authSet?: boolean;
  allowInsecureHttp?: boolean;
  headers?: Record<string, string>;
  scriptType?: DbHttpTunnelScriptType;
  encoding?: string;
  useBase64?: boolean;
}
export interface DbHttpTunnelDraft {
  url: string;
  authMode?: 'none' | 'basic' | 'bearer' | 'shared_secret';
  username?: string;
  secret?: string;
  allowInsecureHttp?: boolean;
  headers?: Record<string, string>;
  clearSecret?: boolean;
  scriptType?: DbHttpTunnelScriptType;
  encoding?: string;
  useBase64?: boolean;
}

export const dbConnectionProxySchemes = ['http', 'https', 'socks5', 'socks5h'] as const;
export type DbConnectionProxyScheme = typeof dbConnectionProxySchemes[number];

export interface DbConnectionProxyConfig {
  enabled: boolean;
  scheme: DbConnectionProxyScheme;
  host: string;
  port: number;
  username?: string;
  hasPassword?: boolean;
}
export interface DbConnectionProxyDraft {
  enabled: boolean;
  scheme: DbConnectionProxyScheme;
  host: string;
  port: number;
  username?: string;
}

export interface DbConnectionCapabilities {
  transactions: boolean;
  savepoints: boolean;
  schemas: boolean;
  views: boolean;
  materializedViews: boolean;
  routines: boolean;
  triggers: boolean;
  events: boolean;
  sequences: boolean;
  explain: boolean;
  killQuery: boolean;
  serverMonitor: boolean;
  userAdmin: boolean;
  inlineEdit: boolean;
  ddlDesign: boolean;
  nosqlDocument: boolean;
  nosqlKeyValue: boolean;
  supportsReadOnly: boolean;
}

export interface DbConnection {
  id: string;
  groupId?: string;
  name: string;
  engine: DbEngine;
  dialectVariant?: string;
  color?: string;
  envTag: DbEnvTag;
  readOnly: boolean;
  safeMode: boolean;
  host: string;
  port: number;
  databaseName?: string;
  fileName?: string;
  remoteFilePath?: string;
  username: string;
  authMode: DbAuthMode;
  passwordSet: boolean;
  credentialReady: boolean;
  transportMode: DbTransportMode;
  sshHostId?: string;
  sshTunnelId?: string;
  sshTunnel?: DbSshTunnel;
  tlsMode: DbTlsMode;
  tls?: DbTlsConfig;
  httpTunnel?: DbHttpTunnelConfig;
  proxy?: DbConnectionProxyConfig;
  options?: DbEngineOptions;
  hideSystemDatabases?: boolean;
  cloudPreset?: string;
  sourceHostId?: string;
  sourceAppId?: string;
  sortOrder: number;
  lastConnectedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface DbConnectionDraft {
  id?: string;
  groupId?: string;
  name: string;
  engine: DbEngine;
  dialectVariant?: string;
  color?: string;
  envTag?: DbEnvTag;
  readOnly?: boolean;
  safeMode?: boolean;
  host?: string;
  port?: number;
  databaseName?: string;
  fileToken?: string;
  remoteFilePath?: string;
  username?: string;
  authMode?: DbAuthMode;
  password?: string;
  rememberPassword?: boolean;
  clearPassword?: boolean;
  transportMode: DbTransportMode;
  sshHostId?: string;
  sshTunnelId?: string;
  sshTunnel?: DbSshTunnelDraft;
  tlsMode?: DbTlsMode;
  tls?: DbTlsDraft;
  httpTunnel?: DbHttpTunnelDraft;
  proxy?: DbConnectionProxyDraft;
  options?: DbEngineOptions;
  hideSystemDatabases?: boolean;
  cloudPreset?: string;
  sourceHostId?: string;
  sourceAppId?: string;
  sortOrder?: number;
}

export interface DbConnectionProbeParams {
  connection?: DbConnectionDraft;
  connectionId?: string;
  acceptSshFingerprint?: string;
  replaceSshFingerprint?: boolean;
  proxyPassword?: string;
  clearProxyPassword?: boolean;
}

export interface DbConnectionSaveParams {
  probeId?: string;
  connection?: DbConnectionDraft;
  proxyPassword?: string;
  clearProxyPassword?: boolean;
}

export type DbConnectionProbeResult =
  | { state: 'trust_ssh'; sshFingerprint: string; changed: boolean; sshAddress: string; sshPort: number }
  | {
      state: 'ready';
      probeId: string;
      connection: DbConnection;
      serverVersion: string;
      latencyMs: number;
      capabilities: DbConnectionCapabilities;
      warnings?: string[];
    };

export interface DbParsedUri {
  engine: DbEngine;
  host?: string;
  port?: number;
  databaseName?: string;
  username?: string;
  hasPassword: boolean;
  tlsMode?: DbTlsMode;
  options?: DbEngineOptions;
  warnings?: string[];
}

export interface DbFromHostAppResult {
  draft: DbConnectionDraft;
  existingConnectionId?: string;
  detectedStatus?: AppStatus;
  warnings?: string[];
}

export type DbDiscoverySource = 'catalog_app' | 'docker_container' | 'listening_port';
export interface DbDiscoveredDatabase {
  id: string;
  hostId: string;
  source: DbDiscoverySource;
  engine: DbEngine;
  name: string;
  appId?: string;
  containerId?: string;
  containerName?: string;
  image?: string;
  version?: string;
  host: string;
  port: number;
  bindAddress?: string;
  configPath?: string;
  allowRemoteEffective?: boolean;
  running: boolean;
  existingConnectionId?: string;
  suggestedDraft: DbConnectionDraft;
}

export interface DbDiscoverHostResult {
  hostId: string;
  items: DbDiscoveredDatabase[];
  warnings?: string[];
}

export interface DbCloudPreset {
  id: string;
  provider: string;
  label: string;
  engine: DbEngine;
  defaultPort: number;
  tlsMode: DbTlsMode;
  defaultUsername?: string;
  description: string;
  options?: DbEngineOptions;
}

export interface DbConnectionPresetsResult {
  presets: DbCloudPreset[];
}

export type DbSessionState = 'connected' | 'busy' | 'reconnecting' | 'disconnected' | 'closed';
export interface DbSessionSummary {
  sessionId: string;
  connectionId: string;
  connectionName: string;
  engine: DbEngine;
  databaseName?: string;
  schemaName?: string;
  state: DbSessionState;
  readOnly: boolean;
  inTransaction: boolean;
  savepoints?: string[];
  activeExecutionId?: string;
  serverVersion?: string;
  capabilities: DbConnectionCapabilities;
  createdAt: string;
  lastActivityAt: string;
}

export interface DbSessionStateEventData {
  sessionId: string;
  connectionId: string;
  state: DbSessionState;
  databaseName?: string;
  schemaName?: string;
  readOnly: boolean;
  inTransaction: boolean;
  savepoints?: string[];
  activeExecutionId?: string;
  reason?: string;
}

export const dbObjectKinds = [
  'database',
  'schema',
  'table',
  'view',
  'materialized_view',
  'function',
  'procedure',
  'trigger',
  'event',
  'sequence',
  'index',
  'collection',
  'redis_db',
  'redis_key',
  'package',
  'synonym',
  'tablespace',
] as const;
export type DbObjectKind = typeof dbObjectKinds[number];

export interface DbObjectRef {
  connectionId?: string;
  sessionId?: string;
  database?: string;
  schema?: string;
  kind: DbObjectKind;
  name: string;
}

export interface DbObjectSummary {
  kind: DbObjectKind;
  name: string;
  database?: string;
  schema?: string;
  engine?: string;
  rowCountEstimate?: number;
  dataBytes?: number;
  indexBytes?: number;
  collation?: string;
  comment?: string;
  createdAt?: string;
  updatedAt?: string;
  extra?: Record<string, string | number | boolean>;
}

export type DbCanonicalType =
  | 'int' | 'uint' | 'decimal' | 'float' | 'bool'
  | 'string' | 'text' | 'binary' | 'date' | 'time'
  | 'datetime' | 'timestamp' | 'json' | 'uuid'
  | 'geo' | 'enum' | 'array' | 'document' | 'unknown';

export interface DbColumnDef {
  name: string;
  previousName?: string;
  type: string;
  canonicalType?: DbCanonicalType;
  nullable: boolean;
  defaultValue?: string;
  defaultIsExpr?: boolean;
  onUpdate?: string;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  unique?: boolean;
  unsigned?: boolean;
  zerofill?: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  charset?: string;
  collation?: string;
  generatedExpr?: string;
  generatedStored?: boolean;
  comment?: string;
  ordinalPosition?: number;
  afterColumn?: string;
}

export interface DbIndexDef {
  name: string;
  columns: string[];
  unique: boolean;
  primary?: boolean;
  method?: string;
  whereClause?: string;
  includeColumns?: string[];
  descendingColumns?: string[];
  tablespace?: string;
  comment?: string;
}

export interface DbForeignKeyDef {
  name: string;
  columns: string[];
  refDatabase?: string;
  refSchema?: string;
  refTable: string;
  refColumns: string[];
  onUpdate?: string;
  onDelete?: string;
  matchType?: string;
  deferrable?: boolean;
  initiallyDeferred?: boolean;
}

export interface DbCheckConstraintDef {
  name: string;
  expression: string;
  enforced?: boolean;
}

export interface DbTriggerDef {
  name: string;
  tableName?: string;
  timing: string;
  event: string;
  statement: string;
  forEachRow?: boolean;
  whenCondition?: string;
  enabled?: boolean;
  comment?: string;
}

export interface DbViewDef {
  name: string;
  querySql: string;
  materialized?: boolean;
  orReplace?: boolean;
  algorithm?: string;
  security?: string;
  checkOption?: string;
  columns?: string[];
  comment?: string;
}

export interface DbRoutineParam {
  name: string;
  mode?: 'IN' | 'OUT' | 'INOUT';
  type: string;
  defaultValue?: string;
}

export interface DbRoutineDef {
  kind: 'function' | 'procedure';
  name: string;
  params?: DbRoutineParam[];
  returnType?: string;
  language?: string;
  body: string;
  deterministic?: boolean;
  security?: string;
  orReplace?: boolean;
  comment?: string;
}

export interface DbEventDef {
  name: string;
  schedule: string;
  body: string;
  status?: 'ENABLED' | 'DISABLED' | 'SLAVESIDE_DISABLED';
  onCompletion?: 'PRESERVE' | 'NOT PRESERVE';
  starts?: string;
  ends?: string;
  comment?: string;
}

export interface DbSequenceDef {
  name: string;
  dataType?: string;
  startWith?: number;
  incrementBy?: number;
  minValue?: number;
  maxValue?: number;
  cacheSize?: number;
  cycle?: boolean;
  ownedBy?: string;
  restartWith?: number;
  currentValue?: number;
  isCalled?: boolean;
  comment?: string;
}

export interface DbPartitionDef {
  name: string;
  method?: string;
  expression?: string;
  values?: string;
  tablespace?: string;
  comment?: string;
  subpartitions?: DbPartitionDef[];
  rowCountEstimate?: number;
  dataBytes?: number;
}

export interface DbTableInspect {
  database?: string;
  schema?: string;
  name: string;
  kind: DbObjectKind;
  storageEngine?: string;
  charset?: string;
  collation?: string;
  comment?: string;
  rowCountEstimate?: number;
  dataBytes?: number;
  indexBytes?: number;
  autoIncrement?: number;
  rowFormat?: string;
  tablespace?: string;
  compression?: string;
  fillfactor?: number;
  unlogged?: boolean;
  withoutRowId?: boolean;
  strict?: boolean;
  partitionStrategy?: string;
  partitionExpression?: string;
  subpartitionStrategy?: string;
  subpartitionExpression?: string;
  partitions?: DbPartitionDef[];
  columns: DbColumnDef[];
  primaryKey: string[];
  indexes: DbIndexDef[];
  foreignKeys: DbForeignKeyDef[];
  checks: DbCheckConstraintDef[];
  triggers: DbTriggerDef[];
  view?: DbViewDef;
  routine?: DbRoutineDef;
  event?: DbEventDef;
  sequence?: DbSequenceDef;
  ddl?: string;
  definition?: string;
}

export const dbDdlActions = [
  'create_database',
  'alter_database',
  'create_schema',
  'create_table',
  'alter_table',
  'create_view',
  'alter_view',
  'create_materialized_view',
  'alter_materialized_view',
  'refresh_materialized_view',
  'create_index',
  'drop_index',
  'create_foreign_key',
  'drop_foreign_key',
  'create_check',
  'drop_check',
  'create_trigger',
  'alter_trigger',
  'drop_trigger',
  'toggle_trigger',
  'create_function',
  'alter_function',
  'create_procedure',
  'alter_procedure',
  'create_event',
  'alter_event',
  'toggle_event',
  'create_sequence',
  'alter_sequence',
  'set_sequence_value',
  'create_package',
  'alter_package',
  'create_synonym',
  'create_tablespace',
  'raw_ddl',
] as const;
export type DbDdlAction = typeof dbDdlActions[number];

export interface DbDdlColumnChange {
  op: 'add' | 'modify' | 'rename' | 'drop';
  columnName: string;
  newName?: string;
  column?: DbColumnDef;
  afterColumn?: string;
  first?: boolean;
}

export interface DbDdlChangeSpec {
  action: DbDdlAction;
  database?: string;
  schema?: string;
  objectKind?: DbObjectKind;
  objectName?: string;
  newName?: string;
  table?: DbTableInspect;
  previousTable?: DbTableInspect;
  columnChanges?: DbDdlColumnChange[];
  definition?: string;
  charset?: string;
  collation?: string;
  comment?: string;
  storageEngine?: string;
  autoIncrement?: number;
  rowFormat?: string;
  tablespace?: string;
  compression?: string;
  fillfactor?: number;
  unlogged?: boolean;
  withoutRowId?: boolean;
  strict?: boolean;
  partitionStrategy?: string;
  partitionExpression?: string;
  subpartitionStrategy?: string;
  subpartitionExpression?: string;
  partitions?: DbPartitionDef[];
  concurrently?: boolean;
  withData?: boolean;
  enabled?: boolean;
  sequenceValue?: number;
  sequenceIsCalled?: boolean;
  packageSpec?: string;
  packageBody?: string;
  synonymTarget?: string;
  isPublic?: boolean;
  index?: DbIndexDef;
  foreignKey?: DbForeignKeyDef;
  checkConstraint?: DbCheckConstraintDef;
  trigger?: DbTriggerDef;
  view?: DbViewDef;
  routine?: DbRoutineDef;
  event?: DbEventDef;
  sequence?: DbSequenceDef;
  orReplace?: boolean;
  ifNotExists?: boolean;
  sql?: string;
}

export interface DbDdlPreview {
  statements: string[];
  sql: string;
  destructive: boolean;
  warnings: string[];
}

export const dbMaintainActions = [
  'analyze',
  'optimize',
  'vacuum',
  'reindex',
  'check',
  'repair',
  'refresh_mview',
  'refresh_mview_concurrent',
  'enable_trigger',
  'disable_trigger',
  'enable_event',
  'disable_event',
] as const;
export type DbMaintainAction = typeof dbMaintainActions[number];

export interface DbMaintainObjectParams {
  connectionId: string;
  sessionId?: string;
  database?: string;
  schema?: string;
  objectKind: DbObjectKind;
  objectName: string;
  action: DbMaintainAction;
}

export interface DbMaintainObjectResult {
  ok: boolean;
  action: string;
  summary: string;
  elapsedMs: number;
  rows?: Array<Record<string, unknown>>;
}

export type DbDependencyRelation = 'foreign_key' | 'view' | 'trigger' | 'routine' | 'index' | 'other';

export interface DbDependencyEdge {
  kind: DbObjectKind;
  database?: string;
  schema?: string;
  name: string;
  relation: DbDependencyRelation;
  detail?: string;
}

export interface DbDependenciesParams {
  connectionId: string;
  sessionId?: string;
  database?: string;
  schema?: string;
  objectKind: DbObjectKind;
  objectName: string;
}

export interface DbDependenciesResult {
  object: DbObjectRef;
  references: DbDependencyEdge[];
  referencedBy: DbDependencyEdge[];
}

export interface DbCompletionIndex {
  connectionId: string;
  database?: string;
  schema?: string;
  generatedAt: string;
  schemas: string[];
  tables: {
    schema?: string;
    name: string;
    kind: 'table' | 'view' | 'materialized_view';
    columns: { name: string; type: string; primaryKey?: boolean }[];
  }[];
  functions: string[];
  keywords?: string[];
}

export interface DbLobRef {
  __rdLob: true;
  cellId: string;
  binary: boolean;
  totalBytes: number;
  preview: string;
  previewEncoding: 'utf8' | 'hex' | 'base64';
  truncated: boolean;
  mimeHint?: string;
}
export type DbCellValue = string | number | boolean | null | DbLobRef;

export interface DbQueryColumn {
  name: string;
  originalName?: string;
  table?: string;
  database?: string;
  schema?: string;
  dbType: string;
  canonicalType: DbCanonicalType;
  nullable: boolean;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  binary?: boolean;
}

export interface DbQueryResultMeta {
  executionId: string;
  resultIndex: number;
  statementIndex: number;
  statementSql?: string;
  columns: DbQueryColumn[];
  editable: boolean;
  editableTable?: { database?: string; schema?: string; table: string; primaryKey: string[] };
  hasRows: boolean;
  affectedRows?: number;
  lastInsertId?: string;
  warnings?: string[];
}

export interface DbQueryRowChunk {
  executionId: string;
  resultIndex: number;
  cursorId?: string;
  offset: number;
  rows: DbCellValue[][];
  hasMore: boolean;
  totalRowsHint?: number;
}

export interface DbQueryNoticeEventData {
  executionId: string;
  statementIndex?: number;
  severity: 'info' | 'warning' | 'notice';
  message: string;
  code?: string;
}

export interface DbQueryDoneEventData {
  executionId: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  elapsedMs: number;
  statementCount: number;
  resultSetCount: number;
  affectedRows?: number;
  errorCode?: string;
  errorMessage?: string;
  errorStatementIndex?: number;
  errorLine?: number;
  errorColumn?: number;
}

export interface DbQueryExecuteParams {
  sessionId: string;
  sql: string;
  parameters?: Record<string, DbCellValue> | DbCellValue[];
  maxRows?: number;
  continueOnError?: boolean;
  confirmedDangerous?: boolean;
  databaseName?: string;
  schemaName?: string;
}

export interface DbQueryExecuteResult {
  executionId: string;
  statementCount: number;
  requiresConfirmation?: boolean;
  dangerousReasons?: string[];
  dangerousStatements?: string[];
}

export interface DbQueryReadCellResult {
  cellId: string;
  offset: number;
  length: number;
  totalBytes: number;
  hasMore: boolean;
  encoding: 'utf8' | 'hex' | 'base64';
  data?: string;
  mimeHint?: string;
  exported?: boolean;
}

export interface DbExplainNode {
  id: string;
  operation: string;
  relation?: string;
  accessType?: string;
  indexName?: string;
  estimatedRows?: number;
  actualRows?: number;
  cost?: number;
  actualTimeMs?: number;
  loops?: number;
  sharedHitBlocks?: number;
  sharedReadBlocks?: number;
  sharedDirtiedBlocks?: number;
  sharedWrittenBlocks?: number;
  tempReadBlocks?: number;
  tempWrittenBlocks?: number;
  filter?: string;
  rowsRemovedByFilter?: number;
  fullTableScan?: boolean;
  extra?: string;
  children?: DbExplainNode[];
}

export interface DbQueryExplainResult {
  engine: DbEngine;
  format: 'text' | 'json' | 'tree';
  raw: string;
  columns?: DbQueryColumn[];
  rows?: DbCellValue[][];
  planNodes?: DbExplainNode[];
  warnings?: string[];
}

export interface DbQueryProfileStage {
  status: string;
  durationSec: number;
  cpuUserSec?: number;
  cpuSystemSec?: number;
  contextVoluntary?: number;
  contextInvoluntary?: number;
  blockOpsIn?: number;
  blockOpsOut?: number;
  sourceFunction?: string;
}

export interface DbQueryProfileParams {
  sessionId: string;
  sql: string;
  analyze?: boolean;
}

export interface DbQueryProfileResult {
  engine: DbEngine;
  elapsedMs: number;
  planningTimeMs?: number;
  executionTimeMs?: number;
  stages: DbQueryProfileStage[];
  statusDelta: Record<string, number>;
  explainNodes?: DbExplainNode[];
  rawText?: string;
}

export const dbSqlDiagnosticSeverities = ['error', 'warning', 'info'] as const;
export type DbSqlDiagnosticSeverity = typeof dbSqlDiagnosticSeverities[number];

export interface DbSqlDiagnostic {
  severity: DbSqlDiagnosticSeverity;
  code: string;
  message: string;
  suggestion?: string;
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
}

export interface DbQueryLintParams {
  engine: DbEngine;
  sql: string;
  database?: string;
  connectionId?: string;
}

export interface DbQueryLintResult {
  diagnostics: DbSqlDiagnostic[];
}

export interface DbConsoleExecParams {
  sessionId: string;
  input: string;
  confirmed?: boolean;
}

export interface DbConsoleExecResult {
  outputLines: string[];
  columns?: DbQueryColumn[];
  rows?: unknown[][];
  affectedRows?: number;
  elapsedMs: number;
  currentDatabase?: string;
  isMetaCommand?: boolean;
  promptLabel?: string;
}

export interface DbRoutineExecuteArg {
  name: string;
  mode?: 'IN' | 'OUT' | 'INOUT';
  type?: string;
  value?: DbCellValue;
  isNull?: boolean;
}

export interface DbRoutineExecuteParams {
  sessionId: string;
  database?: string;
  schema?: string;
  kind: 'function' | 'procedure';
  name: string;
  args?: DbRoutineExecuteArg[];
  confirmed?: boolean;
}

export interface DbRoutineResultSet {
  columns: DbQueryColumn[];
  rows: DbCellValue[][];
  truncated?: boolean;
}

export interface DbRoutineExecuteResult {
  kind: 'function' | 'procedure';
  name: string;
  returnValue?: DbCellValue;
  outParams: Record<string, DbCellValue>;
  resultSets: DbRoutineResultSet[];
  affectedRows?: number;
  elapsedMs: number;
  executedSql: string;
  warnings?: string[];
}

export interface DbQueryHistoryItem {
  id: string;
  connectionId?: string;
  connectionName: string;
  engine: DbEngine;
  databaseName?: string;
  sqlPreview: string;
  sqlHash: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  elapsedMs: number;
  affectedRows?: number;
  errorCode?: string;
  errorSummary?: string;
  executedAt: string;
}

export interface DbSavedQueryParam {
  name: string;
  type?: DbCanonicalType;
  defaultValue?: string;
  required?: boolean;
}
export interface DbSavedQuery {
  id: string;
  connectionId?: string;
  databaseName?: string;
  folder: string;
  title: string;
  engine: DbEngine;
  sqlText: string;
  paramsSchema?: DbSavedQueryParam[];
  isFavorite: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface DbSavedQueryDraft {
  id?: string;
  connectionId?: string;
  databaseName?: string;
  folder?: string;
  title: string;
  engine: DbEngine;
  sqlText: string;
  paramsSchema?: DbSavedQueryParam[];
  isFavorite?: boolean;
}

export interface DbQuerySnippet {
  id: string;
  category: string;
  title: string;
  engine: DbEngine | 'any';
  description: string;
  body: string;
  isBuiltin: boolean;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}
export interface DbQuerySnippetDraft {
  id?: string;
  category: string;
  title: string;
  engine: DbEngine | 'any';
  description?: string;
  body: string;
  sortOrder?: number;
}

export interface DbFavorite {
  id: string;
  connectionId: string;
  objectType: DbObjectKind;
  databaseName?: string;
  schemaName?: string;
  objectName: string;
  alias?: string;
  sortOrder: number;
  createdAt: string;
}
export interface DbFavoriteDraft {
  id?: string;
  connectionId: string;
  objectType: DbObjectKind;
  databaseName?: string;
  schemaName?: string;
  objectName: string;
  alias?: string;
  sortOrder?: number;
}

export type DbFilterOperator =
  | 'eq' | 'neq' | 'gt' | 'gte' | 'lt' | 'lte'
  | 'like' | 'not_like' | 'in' | 'not_in'
  | 'is_null' | 'is_not_null' | 'between';

export interface DbDataFilter {
  column: string;
  operator: DbFilterOperator;
  value?: DbCellValue;
  values?: DbCellValue[];
  logic?: 'AND' | 'OR';
}
export interface DbDataFilterGroup {
  logic: 'AND' | 'OR';
  conditions: Array<DbDataFilter | DbDataFilterGroup>;
}
export interface DbDataSort {
  column: string;
  direction: 'asc' | 'desc';
}
export interface DbDataBrowseParams {
  sessionId: string;
  database?: string;
  schema?: string;
  table: string;
  columns?: string[];
  filters?: DbDataFilter[];
  filterGroup?: DbDataFilterGroup;
  whereSql?: string;
  sorts?: DbDataSort[];
  limit?: number;
  offset?: number;
  countTotal?: boolean;
}
export interface DbDataBrowseResult {
  database?: string;
  schema?: string;
  table: string;
  columns: DbQueryColumn[];
  primaryKey: string[];
  editable: boolean;
  rows: DbCellValue[][];
  offset: number;
  limit: number;
  hasMore: boolean;
  totalRows?: number;
  elapsedMs: number;
  executedSql?: string;
}
export interface DbLookupFkParams {
  sessionId: string;
  database?: string;
  schema?: string;
  refTable: string;
  refColumn: string;
  displayColumns?: string[];
  search?: string;
  limit?: number;
  offset?: number;
}
export interface DbLookupFkResult {
  columns: DbQueryColumn[];
  rows: DbCellValue[][];
  hasMore: boolean;
}
export interface DbDataChange {
  op: 'insert' | 'update' | 'delete';
  key?: Record<string, DbCellValue>;
  original?: Record<string, DbCellValue>;
  values?: Record<string, DbCellValue>;
  blobTokens?: Record<string, string>;
  hexUpdates?: Record<string, string>;
}
export interface DbDataApplyChangesParams {
  sessionId: string;
  database?: string;
  schema?: string;
  table: string;
  changes: DbDataChange[];
  previewOnly?: boolean;
  useTransaction?: boolean;
  confirmed?: boolean;
}
export interface DbDataApplyChangesResult {
  ok: boolean;
  previewSql: string[];
  inserted: number;
  updated: number;
  deleted: number;
  elapsedMs: number;
  warnings?: string[];
}

export const dbRedisKeyTypes = [
  'string', 'hash', 'list', 'set', 'zset', 'stream', 'json', 'bitmap', 'hll', 'geo', 'none', 'unknown',
] as const;
export type DbRedisKeyType = typeof dbRedisKeyTypes[number];
export interface DbRedisKeySummary {
  key: string;
  type: DbRedisKeyType;
  ttlSeconds: number;
  size?: number;
  memoryBytes?: number;
}
export interface DbRedisHashEntry { field: string; value: string }
export interface DbRedisZSetMember { member: string; score: number }
export interface DbRedisStreamEntry { id: string; fields: Record<string, string> }
export interface DbRedisBitSample { offset: number; bit: 0 | 1 }
export interface DbRedisGeoMember { member: string; longitude: number; latitude: number; geohash?: string }
export interface DbRedisKeyValue {
  key: string;
  db: number;
  type: DbRedisKeyType;
  ttlSeconds: number;
  encoding?: string;
  memoryBytes?: number;
  length?: number;
  stringValue?: string;
  stringBinary?: boolean;
  stringTruncated?: boolean;
  hashEntries?: DbRedisHashEntry[];
  listItems?: string[];
  setMembers?: string[];
  zsetMembers?: DbRedisZSetMember[];
  streamEntries?: DbRedisStreamEntry[];
  jsonValue?: string;
  bitCount?: number;
  bitLength?: number;
  bitSamples?: DbRedisBitSample[];
  hllCount?: number;
  geoMembers?: DbRedisGeoMember[];
  cursor?: string;
  hasMore?: boolean;
}
export const dbRedisMutateActions = [
  'set_string',
  'rename',
  'delete',
  'expire',
  'persist',
  'hash_set',
  'hash_del',
  'list_push',
  'list_set',
  'list_rem',
  'set_add',
  'set_rem',
  'zset_add',
  'zset_rem',
  'stream_add',
  'stream_del',
  'bit_set',
  'hll_add',
  'geo_add',
  'geo_rem',
  'json_set',
  'json_del',
] as const;
export type DbRedisMutateAction = typeof dbRedisMutateActions[number];
export interface DbRedisMutateParams {
  sessionId: string;
  db?: number;
  key: string;
  action: DbRedisMutateAction;
  value?: string;
  newKey?: string;
  ttlSeconds?: number;
  field?: string;
  index?: number;
  score?: number;
  direction?: 'left' | 'right';
  streamId?: string;
  fields?: Record<string, string>;
  bitOffset?: number;
  bitValue?: 0 | 1;
  members?: string[];
  longitude?: number;
  latitude?: number;
  jsonPath?: string;
  confirmed?: boolean;
}
export interface DbRedisExecResult {
  ok: boolean;
  replyType: 'string' | 'integer' | 'array' | 'null' | 'error' | 'status';
  text: string;
  value?: unknown;
  elapsedMs: number;
  requiresConfirmation?: boolean;
  dangerousReason?: string;
}
export interface DbRedisInfoSection {
  name: string;
  entries: Record<string, string>;
}
export interface DbRedisPubSubSubscribeParams {
  sessionId: string;
  channels: string[];
  patterns?: string[];
}
export interface DbRedisPubSubSubscribeResult {
  subscriptionId: string;
  channels: string[];
  patterns: string[];
}
export interface DbRedisPubSubUnsubscribeParams {
  sessionId: string;
  subscriptionId?: string;
}
export interface DbRedisPubSubPublishParams {
  sessionId: string;
  channel: string;
  message: string;
}
export interface DbRedisPubSubMessageEventData {
  subscriptionId: string;
  channel: string;
  pattern?: string;
  payload: string;
  receivedAt: string;
}
export interface DbRedisMemoryAnalyzeParams {
  sessionId: string;
  db?: number;
  pattern?: string;
  maxKeys?: number;
  topN?: number;
}
export interface DbRedisMemoryPrefixStat {
  prefix: string;
  keyCount: number;
  totalBytes: number;
}
export interface DbRedisMemoryAnalyzeResult {
  scannedKeys: number;
  totalBytes: number;
  byType: Record<string, { count: number; bytes: number }>;
  byPrefix: DbRedisMemoryPrefixStat[];
  topKeys: DbRedisKeySummary[];
  elapsedMs: number;
}
export const dbRedisSnapshotActions = ['bgsave', 'bgrewriteaof', 'export_resp', 'import_resp'] as const;
export type DbRedisSnapshotAction = typeof dbRedisSnapshotActions[number];
export interface DbRedisSnapshotParams {
  sessionId: string;
  db?: number;
  action: DbRedisSnapshotAction;
  pattern?: string;
  outputToken?: string;
  fileToken?: string;
  replaceExisting?: boolean;
  confirmed?: boolean;
}
export interface DbRedisSnapshotResult {
  action: DbRedisSnapshotAction;
  summary: string;
  keyCount?: number;
  bytesProcessed?: number;
  elapsedMs: number;
}
export const dbRedisKeySyncActions = ['diff', 'transfer'] as const;
export type DbRedisKeySyncAction = typeof dbRedisKeySyncActions[number];
export const dbRedisKeyDiffStatuses = ['only_source', 'only_target', 'different', 'same'] as const;
export type DbRedisKeyDiffStatus = typeof dbRedisKeyDiffStatuses[number];
export interface DbRedisKeySyncParams {
  sourceConnectionId: string;
  sourceDb?: number;
  targetConnectionId: string;
  targetDb?: number;
  action: DbRedisKeySyncAction;
  pattern?: string;
  keys?: string[];
  replaceExisting?: boolean;
  preserveTtl?: boolean;
  maxKeys?: number;
  confirmed?: boolean;
}
export interface DbRedisKeyDiffItem {
  key: string;
  status: DbRedisKeyDiffStatus;
  sourceType?: DbRedisKeyType;
  targetType?: DbRedisKeyType;
  sourceTtl?: number;
  targetTtl?: number;
}
export interface DbRedisKeySyncStats {
  onlySource: number;
  onlyTarget: number;
  different: number;
  same: number;
}
export interface DbRedisKeySyncResult {
  action: DbRedisKeySyncAction;
  items: DbRedisKeyDiffItem[];
  transferred?: number;
  skipped?: number;
  stats: DbRedisKeySyncStats;
  elapsedMs: number;
}

export interface DbMongoFindParams {
  sessionId: string;
  database: string;
  collection: string;
  filterJson?: string;
  projectionJson?: string;
  sortJson?: string;
  skip?: number;
  limit?: number;
  explain?: boolean;
}
export interface DbMongoFindResult {
  documents: unknown[];
  totalEstimate?: number;
  hasMore: boolean;
  elapsedMs: number;
  explain?: unknown;
}
export interface DbMongoAggregateParams {
  sessionId: string;
  database: string;
  collection: string;
  pipelineJson: string;
  explain?: boolean;
  maxDocs?: number;
}
export interface DbMongoAggregateResult {
  documents: unknown[];
  stageCount: number;
  elapsedMs: number;
  explain?: unknown;
}
export type DbMongoMutateOp =
  | 'insertOne'
  | 'insertMany'
  | 'updateOne'
  | 'updateMany'
  | 'replaceOne'
  | 'deleteOne'
  | 'deleteMany';
export interface DbMongoMutateParams {
  sessionId: string;
  database: string;
  collection: string;
  op: DbMongoMutateOp;
  filterJson?: string;
  documentJson?: string;
  updateJson?: string;
  upsert?: boolean;
  confirmed?: boolean;
}
export interface DbMongoMutateResult {
  matchedCount: number;
  modifiedCount: number;
  insertedIds?: string[];
  deletedCount: number;
  elapsedMs: number;
}
export interface DbMongoIndexInfo {
  name: string;
  keysJson: string;
  keys?: Record<string, number | string>;
  unique?: boolean;
  sparse?: boolean;
  ttlSeconds?: number;
  partialFilterJson?: string;
  sizeBytes?: number;
  version?: number;
}
export interface DbMongoIndexesParams {
  sessionId: string;
  database: string;
  collection: string;
  action: 'list' | 'create' | 'drop';
  name?: string;
  keysJson?: string;
  unique?: boolean;
  sparse?: boolean;
  ttlSeconds?: number;
}
export type DbMongoValidationLevel = 'off' | 'strict' | 'moderate';
export type DbMongoValidationAction = 'error' | 'warn';
export interface DbMongoValidationParams {
  sessionId: string;
  database: string;
  collection: string;
  action: 'get' | 'set';
  validatorJson?: string;
  validationLevel?: DbMongoValidationLevel;
  validationAction?: DbMongoValidationAction;
}
export interface DbMongoValidationResult {
  validatorJson: string;
  validationLevel: string;
  validationAction: string;
}
export interface DbMongoGridFsFile {
  id: string;
  filename: string;
  length: number;
  chunkSize?: number;
  uploadDate?: string;
  contentType?: string;
  md5?: string;
  metadataJson?: string;
}
export interface DbMongoGridFsListParams {
  sessionId: string;
  database: string;
  bucket?: string;
  limit?: number;
  skip?: number;
  filterName?: string;
}
export interface DbMongoGridFsUploadParams {
  sessionId: string;
  database: string;
  bucket?: string;
  filename: string;
  contentType?: string;
  fileToken: string;
}
export interface DbMongoGridFsDownloadParams {
  sessionId: string;
  database: string;
  bucket?: string;
  fileId: string;
  outputToken: string;
}
export interface DbMongoGridFsDeleteParams {
  sessionId: string;
  database: string;
  bucket?: string;
  fileId: string;
  confirmed?: boolean;
}
export const dbMongoCollectionKinds = ['standard', 'capped', 'timeseries', 'view'] as const;
export type DbMongoCollectionKind = typeof dbMongoCollectionKinds[number];
export const dbMongoTimeSeriesGranularities = ['seconds', 'minutes', 'hours'] as const;
export type DbMongoTimeSeriesGranularity = typeof dbMongoTimeSeriesGranularities[number];
export interface DbMongoCreateCollectionParams {
  sessionId: string;
  database: string;
  name: string;
  kind?: DbMongoCollectionKind;
  cappedSizeBytes?: number;
  cappedMaxDocs?: number;
  timeField?: string;
  metaField?: string;
  granularity?: DbMongoTimeSeriesGranularity;
  expireAfterSeconds?: number;
  viewOn?: string;
  pipelineJson?: string;
  validatorJson?: string;
  validationLevel?: DbMongoValidationLevel;
  validationAction?: DbMongoValidationAction;
}
export interface DbMongoCreateCollectionResult {
  ok: boolean;
  name: string;
  kind: DbMongoCollectionKind;
  elapsedMs: number;
}
export interface DbMongoDiffParams {
  sourceConnectionId: string;
  sourceDatabase: string;
  sourceCollection: string;
  targetConnectionId: string;
  targetDatabase: string;
  targetCollection: string;
  compareIndexes?: boolean;
  compareValidation?: boolean;
  compareDocuments?: boolean;
  maxDocs?: number;
}
export interface DbMongoDocDiffItem {
  id: string;
  status: 'insert' | 'update' | 'delete';
  sourceJson?: string;
  targetJson?: string;
  changedFields?: string[];
}
export interface DbMongoValidationDiff {
  different: boolean;
  source?: DbMongoValidationResult;
  target?: DbMongoValidationResult;
}
export interface DbMongoDocDiffStats {
  inserted: number;
  updated: number;
  deleted: number;
  identical: number;
  scannedSource: number;
  scannedTarget: number;
}
export interface DbMongoDiffResult {
  indexOnlyInSource: DbMongoIndexInfo[];
  indexOnlyInTarget: DbMongoIndexInfo[];
  validationDiff?: DbMongoValidationDiff;
  docStats: DbMongoDocDiffStats;
  docItems: DbMongoDocDiffItem[];
  elapsedMs: number;
}
export interface DbMongoTransferParams {
  sourceConnectionId: string;
  sourceDatabase: string;
  sourceCollection: string;
  targetConnectionId: string;
  targetDatabase: string;
  targetCollection: string;
  mode?: 'insert' | 'upsert';
  copyIndexes?: boolean;
  copyValidation?: boolean;
  dropTarget?: boolean;
  filterJson?: string;
  confirmed?: boolean;
}
export interface DbMongoTransferResult {
  copiedDocs: number;
  copiedIndexes: number;
  validationCopied: boolean;
  elapsedMs: number;
}
export interface DbMongoBackupParams {
  sessionId: string;
  database: string;
  collections?: string[];
  outputToken: string;
  includeIndexes?: boolean;
  includeValidation?: boolean;
  compress?: boolean;
}
export interface DbMongoBackupResult {
  collections: number;
  documents: number;
  bytesWritten: number;
  elapsedMs: number;
}
export interface DbMongoRestoreParams {
  sessionId: string;
  database: string;
  fileToken: string;
  dropExisting?: boolean;
  restoreIndexes?: boolean;
  restoreValidation?: boolean;
  confirmed?: boolean;
}
export interface DbMongoRestoreResult {
  collections: number;
  documents: number;
  indexes: number;
  elapsedMs: number;
}

export type DbSqliteRemoteSyncAction = 'pull' | 'push' | 'status';
export interface DbSqliteRemoteSyncParams {
  connectionId: string;
  action: DbSqliteRemoteSyncAction;
  forceOverwrite?: boolean;
}
export interface DbSqliteRemoteSyncResult {
  localPathReady: boolean;
  remotePath: string;
  remoteSha256: string;
  localSha256: string;
  hasWal: boolean;
  dirty: boolean;
  readOnlyRecommended: boolean;
  syncedAt?: string;
}

export const dbDataFileFormats = [
  'csv', 'tsv', 'txt', 'xlsx', 'json', 'ndjson', 'xml', 'html', 'sql',
  'fixed_width', 'markdown', 'yaml', 'bson', 'resp',
] as const;
export type DbDataFileFormat = typeof dbDataFileFormats[number];

export interface DbImportInferredColumn {
  index: number;
  name: string;
  inferredType: DbCanonicalType;
  suggestedSqlType?: string;
  nullable: boolean;
  maxLength?: number;
  sampleValues?: string[];
}
export interface DbImportInspectFileParams {
  fileToken: string;
  format?: DbDataFileFormat;
  encoding?: string;
  delimiter?: string;
  sheet?: string;
  hasHeader?: boolean;
  maxPreviewRows?: number;
  fixedWidths?: number[];
}
export interface DbImportInspectFileResult {
  format: DbDataFileFormat;
  detectedEncoding: string;
  sheets?: string[];
  selectedSheet?: string;
  columns: DbImportInferredColumn[];
  sampleRows: unknown[][];
  sampleLines?: string[];
  totalSampled: number;
}

export const dbProfileKinds = [
  'import', 'export', 'transfer', 'schema_sync', 'data_sync', 'backup', 'data_gen', 'dump_sql',
] as const;
export type DbProfileKind = typeof dbProfileKinds[number];

export interface DbProfile {
  id: string;
  kind: DbProfileKind;
  name: string;
  description?: string;
  sourceConnId?: string;
  targetConnId?: string;
  specJson: string;
  createdAt: string;
  updatedAt: string;
}
export interface DbProfileDraft {
  id?: string;
  kind: DbProfileKind;
  name: string;
  description?: string;
  sourceConnId?: string;
  targetConnId?: string;
  specJson: string;
}

export interface DbBackupRecord {
  id: string;
  connectionId: string;
  databaseName?: string;
  jobId?: string;
  format: string;
  storagePath: string;
  sizeBytes: number;
  sha256?: string;
  comment?: string;
  createdAt: string;
}
export interface DbBackupPruneParams {
  connectionId: string;
  databaseName?: string;
  keepCount?: number;
  keepDays?: number;
  dryRun?: boolean;
  deleteFiles?: boolean;
}
export interface DbBackupPruneResult {
  prunedCount: number;
  freedBytes: number;
  prunedIds: string[];
  dryRun: boolean;
}

export const dbImportWriteModes = [
  'append', 'update', 'upsert', 'delete_insert', 'copy', 'replace', 'insert_ignore',
] as const;
export type DbImportWriteMode = typeof dbImportWriteModes[number];
export interface DbImportColumnMapping {
  sourceIndex?: number;
  sourceName: string;
  targetColumn: string;
  targetType?: string;
  primaryKey?: boolean;
  skip?: boolean;
  nullValues?: string[];
  dateFormat?: string;
}
export interface DbImportSheetMapping {
  sheet: string;
  targetTable: string;
  createTable?: boolean;
  columnMappings?: DbImportColumnMapping[];
}
export interface DbImportJobOptions {
  format: DbDataFileFormat;
  encoding?: string;
  delimiter?: string;
  quoteChar?: string;
  sheet?: string;
  hasHeader?: boolean;
  startRow?: number;
  createTable?: boolean;
  targetTable?: string;
  targetSchema?: string;
  columnMappings?: DbImportColumnMapping[];
  writeMode?: DbImportWriteMode;
  batchSize?: number;
  continueOnError?: boolean;
  truncateFirst?: boolean;
  fixedWidths?: number[];
  sheetMappings?: DbImportSheetMapping[];
  useBulkFastPath?: boolean;
  errorOutputToken?: string;
  mongoCollection?: string;
  redisDb?: number;
  esIndex?: string;
}
export interface DbExportJobOptions {
  format: DbDataFileFormat;
  encoding?: string;
  delimiter?: string;
  sheet?: string;
  includeHeader?: boolean;
  prettyJson?: boolean;
  extendedInsert?: boolean;
  includeDdl?: boolean;
  tables?: string[];
  whereClause?: string;
  querySql?: string;
  nullRepresentation?: string;
  batchSize?: number;
  fixedWidths?: number[];
  sqlWriteMode?: 'insert' | 'replace' | 'insert_ignore';
  multiSheetWorkbook?: boolean;
  mongoCollection?: string;
  redisDb?: number;
  redisPattern?: string;
  esIndex?: string;
}
export type DbBackupFormat =
  | 'sql'
  | 'sql_gz'
  | 'native'
  | 'custom'
  | 'tar'
  | 'archive'
  | 'sqlite_file'
  | 'json'
  | 'bson';
export interface DbBackupJobOptions {
  format?: DbBackupFormat;
  includeData?: boolean;
  compress?: boolean;
  objects?: string[];
  comment?: string;
  useNativeTool?: boolean;
  singleTransaction?: boolean;
  includeViews?: boolean;
  includeRoutines?: boolean;
  includeTriggers?: boolean;
  includeEvents?: boolean;
  includeSequences?: boolean;
  retentionMaxCount?: number;
  retentionMaxDays?: number;
}
export interface DbRestoreJobOptions {
  mode?: 'execute' | 'extract_sql';
  backupId?: string;
  objects?: string[];
  continueOnError?: boolean;
  useNativeTool?: boolean;
  dropExisting?: boolean;
}
export type DbBackupInspectFormat =
  | 'navicat_nb3'
  | 'sql'
  | 'sql_gz'
  | 'sqlite_file'
  | 'unknown';
export interface DbBackupInspectObject {
  name: string;
  type: string;
  rows?: number;
  hasData?: boolean;
}
export interface DbBackupInspectFileParams {
  fileToken: string;
  targetConnectionId?: string;
}
export interface DbBackupInspectFileResult {
  format: DbBackupInspectFormat;
  fileName: string;
  sizeBytes: number;
  databaseType?: string;
  compatibleEngines?: DbEngine[];
  compatibleWithTarget?: boolean;
  sourceDatabase?: string;
  sourceSchema?: string;
  createdAt?: string;
  comment?: string;
  encrypted?: boolean;
  metaVersion?: string;
  objectCount?: number;
  totalRows?: number;
  objects?: DbBackupInspectObject[];
  warnings?: string[];
}

export type DbDiffKind = 'schema' | 'data';

export const dbSyncDirections = ['source_to_target', 'target_to_source', 'bidirectional'] as const;
export type DbSyncDirection = typeof dbSyncDirections[number];

export const dbSchemaDiffChangeTypes = ['create', 'alter', 'drop'] as const;
export type DbSchemaDiffChangeType = typeof dbSchemaDiffChangeTypes[number];

export interface DbSchemaTableMapping {
  sourceTable: string;
  targetTable: string;
  columnMappings?: Record<string, string>;
}
export interface DbSchemaDiffOptions {
  ignoreComments?: boolean;
  ignoreAutoIncrement?: boolean;
  ignoreCollation?: boolean;
  ignoreForeignKeys?: boolean;
  ignoreTriggers?: boolean;
  ignoreViews?: boolean;
  includeDrops?: boolean;
  direction?: DbSyncDirection;
  tableMappings?: DbSchemaTableMapping[];
}
export interface DbSchemaDiffPlanParams {
  sourceConnectionId: string;
  sourceDatabase?: string;
  sourceSchema?: string;
  targetConnectionId: string;
  targetDatabase?: string;
  targetSchema?: string;
  tables?: string[];
  options?: DbSchemaDiffOptions;
}
export interface DbSchemaDiffItem {
  id: string;
  kind: DbObjectKind;
  database?: string;
  schema?: string;
  objectName: string;
  targetObjectName?: string;
  changeType: DbSchemaDiffChangeType;
  direction?: 'source_to_target' | 'target_to_source';
  applyTarget?: 'target' | 'source';
  destructive: boolean;
  selectedByDefault: boolean;
  summary: string;
  sourceDdl?: string;
  targetDdl?: string;
  statements: string[];
  warnings?: string[];
}
export interface DbSchemaDiffPlanResult {
  planId: string;
  items: DbSchemaDiffItem[];
  topoOrder: string[];
  warnings: string[];
  elapsedMs: number;
}

export interface DbDataDiffTableSpec {
  table: string;
  targetTable?: string;
  matchKeys?: string[];
  columns?: string[];
  columnMappings?: Record<string, string>;
  whereClause?: string;
}
export interface DbDataDiffOptions {
  chunkSize?: number;
  maxDiffSamplesPerTable?: number;
  compareDeletes?: boolean;
  compareUpdates?: boolean;
  compareInserts?: boolean;
  throttleMs?: number;
  direction?: DbSyncDirection;
}
export interface DbDataDiffPlanParams {
  sourceConnectionId: string;
  sourceDatabase?: string;
  sourceSchema?: string;
  targetConnectionId: string;
  targetDatabase?: string;
  targetSchema?: string;
  tables?: DbDataDiffTableSpec[];
  options?: DbDataDiffOptions;
}
export type DbDataDiffRowAction = 'insert' | 'update' | 'delete';
export interface DbDataDiffRowSample {
  rowId?: string;
  action: DbDataDiffRowAction;
  direction?: 'source_to_target' | 'target_to_source';
  key: Record<string, unknown>;
  sourceRow?: Record<string, unknown>;
  targetRow?: Record<string, unknown>;
  changedColumns?: string[];
}
export interface DbDataDiffTableSummary {
  table: string;
  targetTable?: string;
  matchKeys: string[];
  insertCount: number;
  updateCount: number;
  deleteCount: number;
  sameCount: number;
  chunkedVerified: boolean;
  samples?: DbDataDiffRowSample[];
  warnings?: string[];
}
export interface DbDataDiffPlanResult {
  planId: string;
  tables: DbDataDiffTableSummary[];
  warnings: string[];
  elapsedMs: number;
}
export interface DbDataDiffRowsParams {
  planId: string;
  table: string;
  actionFilter?: 'all' | 'insert' | 'update' | 'delete';
  search?: string;
  offset?: number;
  limit?: number;
}
export interface DbDataDiffRowsResult {
  planId: string;
  table: string;
  targetTable?: string;
  matchKeys: string[];
  columns: string[];
  total: number;
  offset: number;
  limit: number;
  rows: DbDataDiffRowSample[];
}
export interface DbDiffProgressEventData {
  planId: string;
  kind: DbDiffKind;
  stage: string;
  percent: number;
  message: string;
  currentObject?: string;
  completedObjects?: number;
  totalObjects?: number;
}
export interface DbDiffDoneEventData {
  planId: string;
  kind: DbDiffKind;
  status: 'succeeded' | 'failed' | 'cancelled';
  elapsedMs: number;
  schemaResult?: DbSchemaDiffPlanResult;
  dataResult?: DbDataDiffPlanResult;
  errorCode?: string;
  errorMessage?: string;
}

export const dbDataGenGenerators = [
  'sequence',
  'int_range',
  'float_range',
  'normal',
  'date_range',
  'faker_name',
  'faker_cn_name',
  'faker_phone',
  'faker_email',
  'faker_address',
  'faker_company',
  'faker_uuid',
  'faker_ip',
  'faker_url',
  'faker_text',
  'regex',
  'enum',
  'fk_sample',
  'const',
  'expr',
] as const;
export type DbDataGenGenerator = typeof dbDataGenGenerators[number];

export interface DbDataGenColumnRule {
  column: string;
  generator: DbDataGenGenerator;
  nullRate?: number;
  unique?: boolean;
  min?: number;
  max?: number;
  mean?: number;
  stdDev?: number;
  startDate?: string;
  endDate?: string;
  pattern?: string;
  values?: Array<string | number | boolean | null>;
  weights?: number[];
  fkTable?: string;
  fkColumn?: string;
  constValue?: string | number | boolean | null;
  prefix?: string;
  step?: number;
}
export interface DbDataGenTableRule {
  table: string;
  rowCount: number;
  columns: DbDataGenColumnRule[];
}
export interface DbDataGenPreviewParams {
  connectionId: string;
  database?: string;
  schema?: string;
  tables: DbDataGenTableRule[];
  sampleRows?: number;
  seed?: number;
}
export interface DbDataGenPreviewTable {
  table: string;
  columns: string[];
  rows: unknown[][];
  topoOrder: number;
}
export interface DbDataGenPreviewResult {
  tables: DbDataGenPreviewTable[];
}

export interface DbTransferJobOptions {
  tables?: string[];
  objectKinds?: DbObjectKind[];
  views?: string[];
  routines?: string[];
  triggers?: string[];
  events?: string[];
  sequences?: string[];
  targetDatabase?: string;
  targetSchema?: string;
  includeStructure?: boolean;
  includeData?: boolean;
  dropTarget?: boolean;
  deferIndexes?: boolean;
  lockSourceTables?: boolean;
  disableForeignKeyChecks?: boolean;
  enableIdentityInsert?: boolean;
  resetSequences?: boolean;
  useBulkFastPath?: boolean;
  batchSize?: number;
  typeOverrides?: Record<string, string>;
  continueOnError?: boolean;
  toSqlFile?: boolean;
}
export interface DbSchemaSyncJobOptions {
  planId?: string;
  targetDatabase?: string;
  targetSchema?: string;
  itemIds?: string[];
  statements?: string[];
  direction?: DbSyncDirection;
  itemDirections?: Record<string, 'source_to_target' | 'target_to_source'>;
  continueOnError?: boolean;
  toSqlFile?: boolean;
}
export interface DbDataSyncTableOption {
  table: string;
  targetTable?: string;
  matchKeys?: string[];
  columnMappings?: Record<string, string>;
  direction?: DbSyncDirection;
  applyInserts: boolean;
  applyUpdates: boolean;
  applyDeletes: boolean;
  selectedRowIds?: string[];
  excludedRowIds?: string[];
  rowDirections?: Record<string, 'source_to_target' | 'target_to_source'>;
}
export interface DbDataSyncJobOptions {
  planId?: string;
  targetDatabase?: string;
  targetSchema?: string;
  tables: DbDataSyncTableOption[];
  batchSize?: number;
  throttleMs?: number;
  continueOnError?: boolean;
  toSqlFile?: boolean;
}
export interface DbDataGenJobOptions {
  tables: DbDataGenTableRule[];
  batchSize?: number;
  seed?: number;
  continueOnError?: boolean;
  toSqlFile?: boolean;
  prodConfirmed?: boolean;
}

export interface DbMonitorCapabilities {
  realtimeMetrics: boolean;
  processList: boolean;
  killQuery: boolean;
  killConnection: boolean;
  variables: boolean;
  locks: boolean;
  replication?: boolean;
  slowQueries?: boolean;
}
export interface DbMonitorSubscribeParams {
  connectionId: string;
  intervalMs?: number;
}
export interface DbMonitorSubscribeResult {
  subscriptionId: string;
  sessionId: string;
  intervalMs: number;
  capabilities: DbMonitorCapabilities;
}
export interface DbMonitorUnsubscribeParams {
  subscriptionId?: string;
  sessionId?: string;
}
export interface DbMonitorMetricsEventData {
  subscriptionId: string;
  connectionId: string;
  engine: DbEngine;
  collectedAt: string;
  connectionsActive: number;
  connectionsMax?: number;
  qps?: number;
  tps?: number;
  cacheHitRatio?: number;
  memoryUsedBytes?: number;
  memoryMaxBytes?: number;
  replicationLagSec?: number;
  slowQueries?: number;
  uptimeSec?: number;
  extra?: Record<string, string | number>;
}
export interface DbProcessInfo {
  id: string;
  user?: string;
  host?: string;
  database?: string;
  command?: string;
  state?: string;
  durationMs?: number;
  query?: string;
  waitEvent?: string;
  blockingPid?: string;
  applicationName?: string;
  idle?: boolean;
  killable?: boolean;
}
export interface DbMonitorProcessListParams {
  connectionId: string;
  includeIdle?: boolean;
}
export interface DbMonitorProcessListResult {
  processes: DbProcessInfo[];
  collectedAt: string;
}
export interface DbMonitorKillProcessParams {
  connectionId: string;
  processId: string;
  mode?: 'query' | 'connection';
  confirmed?: boolean;
}
export interface DbMonitorKillProcessResult {
  killed: boolean;
  summary: string;
}
export interface DbServerVariable {
  name: string;
  value: string;
  category?: string;
  unit?: string;
  description?: string;
  dynamic?: boolean;
  defaultValue?: string;
  source?: string;
}
export interface DbMonitorVariablesParams {
  connectionId: string;
  filter?: string;
}
export interface DbMonitorVariablesResult {
  variables: DbServerVariable[];
  configPathHint?: string;
}
export interface DbLockInfo {
  id?: string;
  lockType: string;
  mode?: string;
  status?: string;
  database?: string;
  objectName?: string;
  waitingPid?: string;
  blockingPid?: string;
  waitingUser?: string;
  blockingUser?: string;
  waitingQuery?: string;
  blockingQuery?: string;
  waitDurationMs?: number;
}
export interface DbMonitorLocksParams {
  connectionId: string;
}
export interface DbMonitorLocksResult {
  locks: DbLockInfo[];
  collectedAt: string;
}
export interface DbSlowQueryDigest {
  digestSql: string;
  sampleSql?: string;
  count: number;
  totalTimeMs: number;
  avgTimeMs: number;
  maxTimeMs: number;
  rowsExaminedAvg?: number;
  rowsSentAvg?: number;
  schema?: string;
  lastSeenAt?: string;
}
export interface DbMonitorSlowQueriesParams {
  connectionId: string;
  limit?: number;
  minDurationMs?: number;
}
export interface DbMonitorSlowQueriesResult {
  items: DbSlowQueryDigest[];
  source: string;
  collectedAt: string;
}
export const dbMonitorAlertMetrics = [
  'cpu_pct',
  'qps',
  'connections_active',
  'connections_usage_pct',
  'buffer_hit_pct',
  'replication_lag_sec',
  'slow_queries',
  'lock_waits',
  'memory_used_mb',
] as const;
export type DbMonitorAlertMetric = typeof dbMonitorAlertMetrics[number];
export const dbMonitorAlertOperators = ['>', '>=', '<', '<=', '=='] as const;
export type DbMonitorAlertOperator = typeof dbMonitorAlertOperators[number];
export interface DbMonitorAlertRule {
  id: string;
  name: string;
  connectionId?: string;
  metric: DbMonitorAlertMetric;
  operator: DbMonitorAlertOperator;
  threshold: number;
  enabled: boolean;
  cooldownSec?: number;
  webhookUrl?: string;
  desktopNotify?: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface DbMonitorAlertRuleDraft {
  id?: string;
  name: string;
  connectionId?: string;
  metric: DbMonitorAlertMetric;
  operator: DbMonitorAlertOperator;
  threshold: number;
  enabled?: boolean;
  cooldownSec?: number;
  webhookUrl?: string;
  desktopNotify?: boolean;
}
export interface DbMonitorSetVariableParams {
  connectionId: string;
  name: string;
  value: string;
  scope?: 'global' | 'session' | 'system';
  persist?: boolean;
  confirmed?: boolean;
}
export interface DbMonitorSetVariableResult {
  ok: boolean;
  name: string;
  previousValue?: string;
  newValue: string;
  executedSql: string;
  warnings?: string[];
}
export interface DbMonitorAlertEventData {
  ruleId: string;
  ruleName: string;
  connectionId: string;
  metric: DbMonitorAlertMetric;
  value: number;
  threshold: number;
  operator: DbMonitorAlertOperator;
  message: string;
  triggeredAt: string;
}

export interface DbUserInfo {
  name: string;
  host?: string;
  database?: string;
  kind: 'user';
  locked?: boolean;
  superuser?: boolean;
  canLogin?: boolean;
  authPlugin?: string;
  roles?: string[];
  maxConnections?: number;
  passwordExpired?: boolean;
  validUntil?: string;
  aclRules?: string[];
  extra?: Record<string, string | number | boolean>;
}
export interface DbRoleInfo {
  name: string;
  host?: string;
  database?: string;
  kind: 'role';
  superuser?: boolean;
  inherit?: boolean;
  canCreateDb?: boolean;
  canCreateRole?: boolean;
  members?: string[];
  memberOf?: string[];
  builtin?: boolean;
  extra?: Record<string, string | number | boolean>;
}
export const dbPrivilegeScopes = [
  'global',
  'database',
  'schema',
  'table',
  'column',
  'routine',
  'collection',
  'redis_acl',
] as const;
export type DbPrivilegeScope = typeof dbPrivilegeScopes[number];
export interface DbPrivilegeGrant {
  scope: DbPrivilegeScope;
  database?: string;
  schema?: string;
  objectKind?: DbObjectKind;
  objectName?: string;
  columns?: string[];
  privileges: string[];
  withGrantOption?: boolean;
  rawStatement?: string;
}
export const dbAdminChangeActions = [
  'create_user',
  'alter_user',
  'drop_user',
  'set_password',
  'create_role',
  'drop_role',
  'grant',
  'revoke',
  'redis_acl_set',
  'redis_acl_del',
  'clone_user',
] as const;
export type DbAdminChangeAction = typeof dbAdminChangeActions[number];
export interface DbAdminChangeSpec {
  action: DbAdminChangeAction;
  principalName: string;
  host?: string;
  principalKind?: 'user' | 'role';
  authPlugin?: string;
  hasPassword?: boolean;
  locked?: boolean;
  superuser?: boolean;
  canLogin?: boolean;
  canCreateDb?: boolean;
  canCreateRole?: boolean;
  maxConnections?: number;
  validUntil?: string;
  roles?: string[];
  scope?: DbPrivilegeScope;
  database?: string;
  schema?: string;
  objectKind?: DbObjectKind;
  objectName?: string;
  columns?: string[];
  privileges?: string[];
  withGrantOption?: boolean;
  redisAclRules?: string[];
  sourceUser?: string;
  sourceHost?: string;
  copyGrants?: boolean;
  ifExists?: boolean;
  ifNotExists?: boolean;
}
export interface DbAdminInspectGrantsParams {
  connectionId: string;
  principalName: string;
  host?: string;
  principalKind?: 'user' | 'role';
}
export interface DbAdminInspectGrantsResult {
  principal: DbUserInfo | DbRoleInfo;
  grants: DbPrivilegeGrant[];
  availablePrivileges: string[];
  rawCommands?: string[];
}
export interface DbAdminPreviewGrantDDLParams {
  connectionId: string;
  change: DbAdminChangeSpec;
}
export interface DbAdminPreviewGrantDDLResult {
  statements: string[];
  warnings: string[];
  destructive: boolean;
}
export interface DbAdminApplyGrantDDLParams {
  connectionId: string;
  change: DbAdminChangeSpec;
  password?: string;
  confirmed?: boolean;
}
export interface DbAdminApplyGrantDDLResult {
  applied: number;
  summary: string;
  elapsedMs: number;
}

export const dbSearchScopes = ['objects', 'data', 'both'] as const;
export type DbSearchScope = typeof dbSearchScopes[number];
export const dbSearchMatchModes = ['contains', 'exact', 'regex'] as const;
export type DbSearchMatchMode = typeof dbSearchMatchModes[number];
export const dbSearchHitKinds = ['object', 'column', 'source', 'data', 'redis_key'] as const;
export type DbSearchHitKind = typeof dbSearchHitKinds[number];
export interface DbSearchStartParams {
  connectionIds: string[];
  scope: DbSearchScope;
  query: string;
  matchMode?: DbSearchMatchMode;
  caseSensitive?: boolean;
  databases?: string[];
  objectKinds?: DbObjectKind[];
  maxHits?: number;
}
export interface DbSearchHit {
  searchId: string;
  connectionId: string;
  connectionName: string;
  engine: DbEngine;
  database?: string;
  schema?: string;
  hitKind: DbSearchHitKind;
  objectKind?: DbObjectKind;
  objectName: string;
  columnName?: string;
  snippet: string;
  primaryKey?: Record<string, unknown>;
}
export interface DbSearchDoneEventData {
  searchId: string;
  status: 'succeeded' | 'failed' | 'cancelled';
  totalHits: number;
  truncated?: boolean;
  scannedConnections: number;
  scannedObjects: number;
  elapsedMs: number;
  warnings?: string[];
  errorCode?: string;
  errorMessage?: string;
}

export const dialogBinaryFormats = ['png', 'svg'] as const;
export type DialogBinaryFormat = typeof dialogBinaryFormats[number];
export const dialogPdfPageSizes = ['A4', 'A3', 'Letter'] as const;
export type DialogPdfPageSize = typeof dialogPdfPageSizes[number];

export const dbModelTypes = ['conceptual', 'logical', 'physical'] as const;
export type DbModelType = typeof dbModelTypes[number];
export const dbErNotations = ['crows_foot', 'idef1x', 'uml'] as const;
export type DbErNotation = typeof dbErNotations[number];
export const dbErCardinalities = ['1:1', '1:N', 'N:1', 'N:M'] as const;
export type DbErCardinality = typeof dbErCardinalities[number];
export const dbErTableShapes = ['table', 'entity', 'rounded', 'diamond', 'stadium'] as const;
export type DbErTableShape = typeof dbErTableShapes[number];
export const dbErNoteKinds = ['note', 'group', 'label', 'layer'] as const;
export type DbErNoteKind = typeof dbErNoteKinds[number];
export const dbModelValidationSeverities = ['error', 'warning', 'info'] as const;
export type DbModelValidationSeverity = typeof dbModelValidationSeverities[number];
export const dbModelSyncDirections = ['model_to_db', 'db_to_model'] as const;
export type DbModelSyncDirection = typeof dbModelSyncDirections[number];
export const dbModelDictionaryFormats = ['markdown', 'html', 'xlsx'] as const;
export type DbModelDictionaryFormat = typeof dbModelDictionaryFormats[number];

export interface DbErColumn {
  id?: string;
  name: string;
  logicalName?: string;
  type: string;
  canonicalType?: DbCanonicalType;
  nullable: boolean;
  primaryKey?: boolean;
  autoIncrement?: boolean;
  unique?: boolean;
  unsigned?: boolean;
  length?: number;
  precision?: number;
  scale?: number;
  defaultValue?: string;
  defaultIsExpr?: boolean;
  comment?: string;
}
export interface DbErTable {
  id: string;
  name: string;
  logicalName?: string;
  schema?: string;
  engine?: string;
  charset?: string;
  collation?: string;
  comment?: string;
  columns: DbErColumn[];
  indexes?: DbIndexDef[];
  checks?: DbCheckConstraintDef[];
  color?: string;
  group?: string;
  shape?: DbErTableShape;
}
export interface DbErRelation {
  id: string;
  name?: string;
  sourceTable: string;
  sourceColumns: string[];
  targetTable: string;
  targetColumns: string[];
  cardinality: DbErCardinality;
  identifying?: boolean;
  onUpdate?: string;
  onDelete?: string;
  comment?: string;
}
export interface DbErSchema {
  database?: string;
  schema?: string;
  tables: DbErTable[];
  relations: DbErRelation[];
}
export interface DbErNodeLayout {
  tableId: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  collapsed?: boolean;
  color?: string;
  layer?: string;
}
export interface DbErNote {
  id: string;
  text: string;
  x: number;
  y: number;
  width?: number;
  height?: number;
  color?: string;
  borderColor?: string;
  collapsed?: boolean;
  kind?: DbErNoteKind;
}
export interface DbErDiagram {
  notation: DbErNotation;
  nodes: DbErNodeLayout[];
  notes?: DbErNote[];
  viewport?: { x: number; y: number; zoom: number };
  showTypes?: boolean;
  showComments?: boolean;
  showCardinality?: boolean;
}
export interface DbModelSummary {
  id: string;
  name: string;
  modelType: DbModelType;
  targetEngine?: DbEngine;
  targetVersion?: string;
  description?: string;
  tableCount: number;
  relationCount: number;
  versionRev: number;
  createdAt: string;
  updatedAt: string;
}
export interface DbModel {
  id: string;
  name: string;
  modelType: DbModelType;
  targetEngine?: DbEngine;
  targetVersion?: string;
  description?: string;
  schema: DbErSchema;
  diagram: DbErDiagram;
  versionRev: number;
  createdAt: string;
  updatedAt: string;
}
export interface DbModelDraft {
  id?: string;
  name: string;
  modelType: DbModelType;
  targetEngine?: DbEngine;
  targetVersion?: string;
  description?: string;
  schema: DbErSchema;
  diagram?: DbErDiagram;
  expectedVersionRev?: number;
}
export interface DbModelSaveParams {
  model: DbModelDraft;
  expectedVersionRev?: number;
}
export interface DbModelReverseEngineerParams {
  connectionId: string;
  database?: string;
  schema?: string;
  tables?: string[];
  name?: string;
  modelType?: DbModelType;
}
export interface DbModelReverseFromSqlParams {
  name: string;
  targetEngine: DbEngine;
  sqlText?: string;
  fileToken?: string;
  modelType?: DbModelType;
}
export interface DbModelReverseResult {
  model: DbModel;
  tableCount: number;
  relationCount: number;
  warnings: string[];
}
export interface DbModelForwardDdlParams {
  modelId?: string;
  schema?: DbErSchema;
  targetEngine?: DbEngine;
  includeDrop?: boolean;
  includeIndexes?: boolean;
  includeForeignKeys?: boolean;
  outputToken?: string;
}
export interface DbModelForwardDdlResult {
  statements: string[];
  sql: string;
  warnings: string[];
  bytesWritten?: number;
}
export interface DbModelSyncPlanParams {
  modelId: string;
  connectionId: string;
  database?: string;
  schema?: string;
  direction: DbModelSyncDirection;
  options?: DbSchemaDiffOptions;
}
export interface DbModelSyncPlanResult {
  planId: string;
  direction: DbModelSyncDirection;
  items: DbSchemaDiffItem[];
  topoOrder: string[];
  warnings: string[];
  updatedSchema?: DbErSchema;
}
export interface DbModelExportDictionaryParams {
  modelId?: string;
  schema?: DbErSchema;
  title?: string;
  format: DbModelDictionaryFormat;
  outputToken: string;
}
export interface DbModelExportDictionaryResult {
  bytesWritten: number;
  tableCount: number;
}
export interface DbModelValidationIssue {
  id: string;
  severity: DbModelValidationSeverity;
  code: string;
  tableName?: string;
  columnName?: string;
  relationId?: string;
  message: string;
  suggestion?: string;
}
export interface DbModelValidateParams {
  modelId?: string;
  model?: DbModelDraft;
  targetEngine?: DbEngine;
}
export interface DbModelValidateResult {
  valid: boolean;
  errorCount: number;
  warningCount: number;
  infoCount: number;
  issues: DbModelValidationIssue[];
}
export interface DbModelConvertParams {
  modelId?: string;
  model?: DbModelDraft;
  targetModelType: DbModelType;
  targetEngine?: DbEngine;
  splitManyToMany?: boolean;
  saveAsNew?: boolean;
  newName?: string;
}
export interface DbModelConvertResult {
  model: DbModelDraft;
  savedModel?: DbModel;
  createdJunctionTables: string[];
  typeMappings: number;
  warnings: string[];
}

export const dbBiSourceTypes = ['db_query', 'db_table', 'local_file'] as const;
export type DbBiSourceType = typeof dbBiSourceTypes[number];
export const dbBiChartTypes = [
  'bar',
  'stacked_bar',
  'line',
  'area',
  'pie',
  'donut',
  'scatter',
  'heatmap',
  'funnel',
  'radar',
  'kpi',
  'pivot',
  'table',
  'boxplot',
  'bubble',
  'gauge',
  'combo',
] as const;
export type DbBiChartType = typeof dbBiChartTypes[number];
export const dbBiFilterOperators = [
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'contains',
  'in',
  'not_in',
  'between',
  'is_null',
  'is_not_null',
] as const;
export type DbBiFilterOperator = typeof dbBiFilterOperators[number];
export const dbBiAggregationOps = [
  'count',
  'count_distinct',
  'sum',
  'avg',
  'min',
  'max',
] as const;
export type DbBiAggregationOp = typeof dbBiAggregationOps[number];
export const dbBiReportFormats = ['html'] as const;
export type DbBiReportFormat = typeof dbBiReportFormats[number];

export interface DbBiFilter {
  id?: string;
  field: string;
  operator: DbBiFilterOperator;
  value?: string | number | boolean | null;
  values?: Array<string | number | boolean | null>;
  label?: string;
}
export interface DbBiAggregation {
  field: string;
  op: DbBiAggregationOp;
  alias?: string;
}
export interface DbBiField {
  name: string;
  label?: string;
  dataType: DbCanonicalType;
  role?: 'dimension' | 'measure';
  expression?: string;
}
export interface DbBiQuerySpec {
  database?: string;
  schema?: string;
  sql?: string;
  table?: string;
  fileFormat?: DbDataFileFormat;
  sheet?: string;
  delimiter?: string;
  hasHeader?: boolean;
  filters?: DbBiFilter[];
  aggregations?: DbBiAggregation[];
  groupBy?: string[];
  limit?: number;
}
export interface DbBiWorkspace {
  id: string;
  name: string;
  description?: string;
  datasourceCount?: number;
  dashboardCount?: number;
  createdAt: string;
  updatedAt: string;
}
export interface DbBiWorkspaceDraft {
  id?: string;
  name: string;
  description?: string;
}
export interface DbBiDatasource {
  id: string;
  workspaceId: string;
  name: string;
  sourceType: DbBiSourceType;
  connectionId?: string;
  querySpec: DbBiQuerySpec;
  fields: DbBiField[];
  createdAt: string;
  updatedAt: string;
}
export interface DbBiDatasourceDraft {
  id?: string;
  workspaceId: string;
  name: string;
  sourceType: DbBiSourceType;
  connectionId?: string;
  querySpec?: DbBiQuerySpec;
  fields?: DbBiField[];
}
export interface DbBiDatasourceQueryParams {
  datasourceId?: string;
  connectionId?: string;
  database?: string;
  schema?: string;
  sourceType: DbBiSourceType;
  sql?: string;
  table?: string;
  fileToken?: string;
  filters?: DbBiFilter[];
  aggregations?: DbBiAggregation[];
  groupBy?: string[];
  calculatedFields?: DbBiField[];
  pushdownGroupBy?: boolean;
  limit?: number;
  timeoutMs?: number;
}
export interface DbBiDatasourceQueryResult {
  columns: DbQueryColumn[];
  rows: unknown[][];
  truncated: boolean;
  elapsedMs: number;
  pushedDown?: boolean;
  totalRowsScanned?: number;
}
export interface DbBiChartConfig {
  id: string;
  title: string;
  subtitle?: string;
  chartType: DbBiChartType;
  datasourceId: string;
  xField?: string;
  yFields?: string[];
  y2Fields?: string[];
  sizeField?: string;
  seriesField?: string;
  valueField?: string;
  categoryField?: string;
  pivotRows?: string[];
  pivotCols?: string[];
  pivotShowSubtotals?: boolean;
  pivotColorScale?: boolean;
  gaugeMin?: number;
  gaugeMax?: number;
  aggregations?: DbBiAggregation[];
  filters?: DbBiFilter[];
  groupBy?: string[];
  sortBy?: { field: string; direction: 'asc' | 'desc' };
  limit?: number;
  colorPalette?: string[];
  showLegend?: boolean;
  showLabels?: boolean;
  unit?: string;
  kpiCompareField?: string;
  options?: Record<string, string | number | boolean>;
}
export interface DbBiLayoutItem {
  chartId: string;
  x: number;
  y: number;
  w: number;
  h: number;
  minW?: number;
  minH?: number;
}
export interface DbBiDashboardLayout {
  columns?: number;
  rowHeight?: number;
  items: DbBiLayoutItem[];
}
export interface DbBiDashboardPage {
  id: string;
  title: string;
  layout: DbBiDashboardLayout;
  charts: DbBiChartConfig[];
  filters?: DbBiFilter[];
}
export interface DbBiDashboard {
  id: string;
  workspaceId: string;
  name: string;
  layout: DbBiDashboardLayout;
  charts: DbBiChartConfig[];
  filters: DbBiFilter[];
  pages?: DbBiDashboardPage[];
  createdAt: string;
  updatedAt: string;
}
export interface DbBiDashboardDraft {
  id?: string;
  workspaceId: string;
  name: string;
  layout?: DbBiDashboardLayout;
  charts?: DbBiChartConfig[];
  filters?: DbBiFilter[];
  pages?: DbBiDashboardPage[];
}
export interface DbBiReportSection {
  title: string;
  subtitle?: string;
  description?: string;
  chartType?: DbBiChartType;
  imageDataUrl?: string;
  svgMarkup?: string;
  kpiValue?: string;
  kpiDelta?: string;
  columns?: string[];
  rows?: Array<Array<string | number | boolean | null>>;
}
export interface DbBiExportReportParams {
  dashboardId?: string;
  title: string;
  format: DbBiReportFormat;
  sections: DbBiReportSection[];
  outputToken: string;
}

export const dbAutomationStepKinds = ['profile', 'saved_query'] as const;
export type DbAutomationStepKind = typeof dbAutomationStepKinds[number];
export const dbAutomationOnErrors = ['stop', 'continue'] as const;
export type DbAutomationOnError = typeof dbAutomationOnErrors[number];
export const dbAutomationWebhookTypes = ['generic', 'wecom', 'dingtalk', 'feishu'] as const;
export type DbAutomationWebhookType = typeof dbAutomationWebhookTypes[number];
export const dbAutomationTriggerTypes = ['manual', 'schedule'] as const;
export type DbAutomationTriggerType = typeof dbAutomationTriggerTypes[number];
export const dbAutomationRunStates = ['running', 'succeeded', 'failed', 'cancelled', 'interrupted'] as const;
export type DbAutomationRunState = typeof dbAutomationRunStates[number];
export const dbAutomationStepStates = ['pending', 'running', 'succeeded', 'failed', 'skipped', 'cancelled'] as const;
export type DbAutomationStepState = typeof dbAutomationStepStates[number];
export const dbAutomationRemoteMethods = ['systemd_timer', 'cron'] as const;
export type DbAutomationRemoteMethod = typeof dbAutomationRemoteMethods[number];

export interface DbAutomationStep {
  id: string;
  name?: string;
  kind: DbAutomationStepKind;
  profileId?: string;
  savedQueryId?: string;
  connectionId?: string;
  databaseName?: string;
  enabled?: boolean;
  timeoutSeconds?: number;
}
export interface DbAutomationNotifyConfig {
  desktop?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpTo?: string[];
  smtpTls?: boolean;
  webhookType?: DbAutomationWebhookType;
  webhookUrl?: string;
  onSuccess?: boolean;
  onFailure?: boolean;
  hasNotifySecret?: boolean;
}
export interface DbAutomationBatch {
  id: string;
  name: string;
  description?: string;
  steps: DbAutomationStep[];
  onError: DbAutomationOnError;
  notify: DbAutomationNotifyConfig;
  hasNotifySecret: boolean;
  createdAt: string;
  updatedAt: string;
}
export interface DbAutomationBatchDraft {
  id?: string;
  name: string;
  description?: string;
  steps: DbAutomationStep[];
  onError?: DbAutomationOnError;
  notify?: DbAutomationNotifyConfig;
}
export interface DbAutomationBatchSaveParams {
  batch: DbAutomationBatchDraft;
  notifySecret?: string;
  clearNotifySecret?: boolean;
}
export interface DbAutomationSchedule {
  id: string;
  batchId: string;
  name: string;
  cronExpr: string;
  timezone?: string;
  enabled: boolean;
  lastRunAt?: string;
  nextRunAt?: string;
  lastStatus?: string;
  createdAt: string;
  updatedAt: string;
}
export interface DbAutomationScheduleDraft {
  id?: string;
  batchId: string;
  name: string;
  cronExpr: string;
  timezone?: string;
  enabled?: boolean;
}
export interface DbAutomationStepResult {
  stepId: string;
  stepName?: string;
  kind: DbAutomationStepKind;
  jobId?: string;
  state: DbAutomationStepState;
  message?: string;
  errorCode?: string;
  startedAt?: string;
  endedAt?: string;
  elapsedMs?: number;
}
export interface DbAutomationRun {
  id: string;
  scheduleId?: string;
  batchId: string;
  batchName?: string;
  triggerType: DbAutomationTriggerType;
  state: DbAutomationRunState;
  stepResults: DbAutomationStepResult[];
  startedAt: string;
  endedAt?: string;
}
export interface DbAutomationRunEventData {
  runId: string;
  batchId: string;
  scheduleId?: string;
  triggerType: DbAutomationTriggerType;
  state: DbAutomationRunState;
  currentStepIndex?: number;
  totalSteps?: number;
  message?: string;
  stepResults: DbAutomationStepResult[];
  startedAt: string;
  endedAt?: string;
  desktopNotifyTitle?: string;
  desktopNotifyBody?: string;
}
export interface DbAutomationRemoteDeployFile {
  path: string;
  content: string;
  mode: string;
}
export interface DbAutomationRemoteDeployPreviewParams {
  batchId: string;
  scheduleId?: string;
  hostId: string;
  method: DbAutomationRemoteMethod;
  cronExpr: string;
  remoteDir?: string;
  scriptName?: string;
}
export interface DbAutomationRemoteDeployPreviewResult {
  hostId: string;
  method: DbAutomationRemoteMethod;
  files: DbAutomationRemoteDeployFile[];
  commands: string[];
  warnings: string[];
}
export interface DbAutomationRemoteDeployApplyParams extends DbAutomationRemoteDeployPreviewParams {
  confirmed: true;
}
export interface DbAutomationRemoteDeployApplyResult {
  deployed: boolean;
  filesWritten: string[];
  summary: string;
}

export const dbWorkspaceConflictPolicies = ['skip', 'overwrite', 'rename'] as const;
export type DbWorkspaceConflictPolicy = typeof dbWorkspaceConflictPolicies[number];
export const dbWorkspaceSyncModes = ['disabled', 'git_dir', 'webdav', 's3'] as const;
export type DbWorkspaceSyncMode = typeof dbWorkspaceSyncModes[number];
export const dbWorkspaceSyncDirections = ['push', 'pull', 'status'] as const;
export type DbWorkspaceSyncDirection = typeof dbWorkspaceSyncDirections[number];
export const dbWorkspaceAssetKinds = [
  'group',
  'connection',
  'saved_query',
  'snippet',
  'favorite',
  'profile',
  'model',
  'bi_workspace',
  'bi_datasource',
  'bi_dashboard',
  'automation_batch',
  'automation_schedule',
] as const;
export type DbWorkspaceAssetKind = typeof dbWorkspaceAssetKinds[number];

export interface DbWorkspaceExportScope {
  groups?: boolean;
  connections?: boolean;
  savedQueries?: boolean;
  snippets?: boolean;
  favorites?: boolean;
  profiles?: boolean;
  models?: boolean;
  bi?: boolean;
  automation?: boolean;
}
export interface DbWorkspaceAssetCounts {
  groups: number;
  connections: number;
  savedQueries: number;
  snippets: number;
  favorites: number;
  profiles: number;
  models: number;
  biWorkspaces: number;
  biDatasources: number;
  biDashboards: number;
  automationBatches: number;
  automationSchedules: number;
  sshTunnels?: number;
}
export interface DbWorkspaceImportConflict {
  kind: DbWorkspaceAssetKind;
  id?: string;
  name: string;
  existingId?: string;
  existingUpdatedAt?: string;
  incomingUpdatedAt?: string;
  reason?: string;
}
export interface DbWorkspaceExportEncryptedParams {
  outputToken: string;
  includeSecrets?: boolean;
  passphrase?: string;
  include?: DbWorkspaceExportScope;
}
export interface DbWorkspaceExportEncryptedResult {
  bytesWritten: number;
  encrypted: boolean;
  includedSecrets: boolean;
  counts: DbWorkspaceAssetCounts;
}
export interface DbWorkspaceImportPreviewParams {
  fileToken: string;
  passphrase?: string;
}
export interface DbWorkspaceImportPreviewResult {
  formatVersion: number;
  encrypted: boolean;
  hasSecrets: boolean;
  counts: DbWorkspaceAssetCounts;
  conflicts: DbWorkspaceImportConflict[];
  warnings: string[];
}
export interface DbWorkspaceImportApplyParams {
  fileToken: string;
  passphrase?: string;
  conflictPolicy: DbWorkspaceConflictPolicy;
  includeSecrets?: boolean;
  confirmed?: boolean;
}
export interface DbWorkspaceImportApplyResult {
  imported: DbWorkspaceAssetCounts;
  skipped: DbWorkspaceAssetCounts;
  secretsImported: number;
  warnings: string[];
}
export interface DbNcxConnectionPreview {
  index: number;
  name: string;
  sourceConnType: string;
  engine?: DbEngine;
  supported: boolean;
  host?: string;
  port?: number;
  databaseName?: string;
  username?: string;
  groupName?: string;
  transportMode: DbTransportMode;
  sshHost?: string;
  sshPort?: number;
  sshUser?: string;
  tlsMode?: DbTlsMode;
  hasPassword: boolean;
  passwordDecryptable: boolean;
  hasSshPassword?: boolean;
  conflict?: boolean;
  warnings?: string[];
}
export interface DbWorkspaceImportNcxPreviewParams {
  fileToken: string;
  decryptPasswords?: boolean;
}
export interface DbWorkspaceImportNcxPreviewResult {
  connections: DbNcxConnectionPreview[];
  warnings: string[];
}
export interface DbWorkspaceImportNcxApplyParams {
  fileToken: string;
  selectedIndexes?: number[];
  conflictPolicy: DbWorkspaceConflictPolicy;
  decryptPasswords?: boolean;
  targetGroupId?: string;
  confirmed?: boolean;
}
export interface DbWorkspaceImportNcxApplyResult {
  imported: number;
  skipped: number;
  secretsImported: number;
  warnings: string[];
}
export interface DbWorkspaceExportNcxParams {
  outputToken: string;
  connectionIds?: string[];
  includeEncryptedPasswords?: boolean;
  navicatVersion?: '12' | '11';
}
export interface DbWorkspaceExportNcxResult {
  exportedCount: number;
  bytesWritten: number;
  warnings?: string[];
}
export interface DbWorkspaceSyncConfig {
  mode: DbWorkspaceSyncMode;
  gitDir?: string;
  webdavUrl?: string;
  webdavUser?: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKey?: string;
  encryptRemote: boolean;
  includeSecrets: boolean;
  lastSyncedAt?: string;
  lastStatus?: string;
  hasAuthSecret: boolean;
  hasPassphrase: boolean;
}
export interface DbWorkspaceSyncConfigDraft {
  mode: DbWorkspaceSyncMode;
  webdavUrl?: string;
  webdavUser?: string;
  s3Endpoint?: string;
  s3Region?: string;
  s3Bucket?: string;
  s3Prefix?: string;
  s3AccessKey?: string;
  encryptRemote?: boolean;
  includeSecrets?: boolean;
}
export interface DbWorkspaceSyncConfigSaveParams {
  config: DbWorkspaceSyncConfigDraft;
  dirToken?: string;
  authSecret?: string;
  clearAuthSecret?: boolean;
  passphrase?: string;
  clearPassphrase?: boolean;
}
export interface DbWorkspaceSyncRunParams {
  direction: DbWorkspaceSyncDirection;
  dirToken?: string;
  conflictPolicy?: DbWorkspaceConflictPolicy;
  confirmed?: boolean;
}
export interface DbWorkspaceSyncRunResult {
  direction: DbWorkspaceSyncDirection;
  mode: DbWorkspaceSyncMode;
  summary: string;
  filesChanged: string[];
  conflicts: DbWorkspaceImportConflict[];
  syncedAt: string;
  warnings: string[];
}

export const dbEsMethods = ['GET', 'POST', 'PUT', 'DELETE', 'HEAD'] as const;
export type DbEsMethod = typeof dbEsMethods[number];
export const dbEsHealthStatuses = ['green', 'yellow', 'red', 'unknown'] as const;
export type DbEsHealthStatus = typeof dbEsHealthStatuses[number];

export interface DbEsClusterHealthParams {
  connectionId: string;
}
export interface DbEsClusterHealthResult {
  clusterName: string;
  status: DbEsHealthStatus;
  version?: string;
  numberOfNodes: number;
  activePrimaryShards: number;
  activeShards: number;
  relocatingShards: number;
  initializingShards: number;
  unassignedShards: number;
}
export interface DbEsIndexSummary {
  name: string;
  health: DbEsHealthStatus;
  status: string;
  uuid?: string;
  primaryShards: number;
  replicaShards: number;
  docsCount: number;
  docsDeleted?: number;
  storeSizeBytes?: number;
  storeSize?: string;
  aliases?: string[];
}
export interface DbEsListIndicesParams {
  connectionId: string;
  pattern?: string;
}
export interface DbEsListIndicesResult {
  indices: DbEsIndexSummary[];
}
export interface DbEsGetMappingParams {
  connectionId: string;
  index: string;
}
export interface DbEsGetMappingResult {
  index: string;
  mappingJson: string;
  settingsJson?: string;
}
export interface DbEsHit {
  index: string;
  id: string;
  score?: number;
  source: Record<string, unknown>;
  sourceJson?: string;
  highlight?: Record<string, string[]>;
}
export interface DbEsSearchParams {
  connectionId: string;
  index: string;
  queryJson?: string;
  from?: number;
  size?: number;
}
export interface DbEsSearchResult {
  total: number;
  tookMs: number;
  timedOut: boolean;
  columns: string[];
  hits: DbEsHit[];
}
export interface DbEsRequestParams {
  connectionId: string;
  method: DbEsMethod;
  path: string;
  bodyJson?: string;
  confirmed?: boolean;
}
export interface DbEsRequestResult {
  statusCode: number;
  elapsedMs: number;
  bodyJson: string;
  truncated: boolean;
}

export const dbDriverCategories = ['relational', 'nosql', 'search', 'cloud_domestic'] as const;
export type DbDriverCategory = typeof dbDriverCategories[number];
export const dbDriverSupportLevels = ['native_pure_go', 'dialect_compatible', 'modeling_only'] as const;
export type DbDriverSupportLevel = typeof dbDriverSupportLevels[number];

export interface DbDriverDescriptor {
  engine: DbEngine;
  label: string;
  category: DbDriverCategory;
  defaultPort: number;
  supportLevel: DbDriverSupportLevel;
  wireFamily: string;
  notes?: string;
  capabilities: DbConnectionCapabilities;
}
export interface DbDriverCatalogResult {
  drivers: DbDriverDescriptor[];
}

export const dbDocFormats = ['docx', 'markdown', 'html', 'xlsx', 'pdf'] as const;
export type DbDocFormat = typeof dbDocFormats[number];
export interface DbDocGenerateParams {
  connectionId: string;
  database?: string;
  schema?: string;
  format: DbDocFormat;
  outputToken?: string;
  title?: string;
  tables?: string[];
  includeViews?: boolean;
  includeRoutines?: boolean;
  includeTriggers?: boolean;
  includeIndexes?: boolean;
  includeForeignKeys?: boolean;
  includeSampleRows?: boolean;
  sampleRowLimit?: number;
}
export interface DbDocGenerateResult {
  format: DbDocFormat;
  tableCount: number;
  viewCount: number;
  routineCount: number;
  bytesWritten?: number;
  html?: string;
  elapsedMs: number;
}

export type DbJobKind =
  | 'import'
  | 'export'
  | 'transfer'
  | 'schema_sync'
  | 'data_sync'
  | 'dump_sql'
  | 'run_sql_file'
  | 'backup'
  | 'restore'
  | 'data_gen'
  | 'batch_run';
export const dbJobKinds = [
  'import', 'export', 'transfer', 'schema_sync', 'data_sync',
  'dump_sql', 'run_sql_file', 'backup', 'restore', 'data_gen', 'batch_run',
] as const satisfies readonly DbJobKind[];

export interface DbJobSummary {
  id: string;
  kind: DbJobKind;
  profileId?: string;
  scheduleId?: string;
  sourceConnectionId?: string;
  targetConnectionId?: string;
  state: TaskState;
  stage: string;
  percent: number;
  message: string;
  summary?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  endedAt?: string;
  seq: number;
}
export interface DbJobLogEntry {
  seq: number;
  level: 'info' | 'warn' | 'error';
  text: string;
  at: string;
}
export interface DbJobProgressEventData {
  id: string;
  kind: DbJobKind;
  state: TaskState;
  stage: string;
  percent: number;
  message: string;
  processedRows?: number;
  totalRows?: number;
  processedBytes?: number;
  totalBytes?: number;
  updatedAt?: string;
}
export interface DbJobSpec {
  kind: DbJobKind;
  requestKey: string;
  profileId?: string;
  sourceConnectionId?: string;
  targetConnectionId?: string;
  databaseName?: string;
  schemaName?: string;
  objects?: string[];
  sourceToken?: string;
  outputToken?: string;
  errorOutputToken?: string;
  executionLocation?: 'local' | 'remote_host';
  remoteHostId?: string;
  remotePath?: string;
  overwriteConfirmed?: boolean;
  mode?: 'execute' | 'extract_sql';
  continueOnError?: boolean;
  importOptions?: DbImportJobOptions;
  exportOptions?: DbExportJobOptions;
  backupOptions?: DbBackupJobOptions;
  restoreOptions?: DbRestoreJobOptions;
  transferOptions?: DbTransferJobOptions;
  schemaSyncOptions?: DbSchemaSyncJobOptions;
  dataSyncOptions?: DbDataSyncJobOptions;
  dataGenOptions?: DbDataGenJobOptions;
  options?: Record<string, unknown>;
  confirmed?: boolean;
}

export const menuActionIds = [
  'new_connection',
  'new_query',
  'open_sql_file',
  'import_connections',
  'export_connections',
  'import_workspace',
  'export_workspace',
  'mode_hosts',
  'mode_terminal',
  'mode_database',
  'toggle_db_explorer',
  'toggle_db_bottom_dock',
  'toggle_db_inspector',
  'open_command_palette',
  'db_transfer',
  'db_schema_sync',
  'db_data_sync',
  'db_import_wizard',
  'db_export_wizard',
  'db_backup_restore',
  'db_data_gen',
  'db_er_model',
  'db_bi_charts',
  'db_automation',
  'db_server_monitor',
  'db_user_admin',
  'db_global_search',
  'show_shortcuts',
  'check_updates',
] as const;
export type MenuActionId = typeof menuActionIds[number];
export interface MenuActionEventData {
  action: MenuActionId;
}

export const dialogReadPurposes = [
  'key',
  'upload',
  'resourceArchive',
  'migration',
  'imageSourceFile',
  'imageArchive',
  'dbSqliteOpen',
  'dbTlsCa',
  'dbTlsCert',
  'dbTlsKey',
  'dbSqlOpen',
  'dbDataImport',
  'dbBlobImport',
  'dbRestoreFile',
  'dbModelImport',
  'dbConnImport',
  'dbWorkspaceImport',
] as const;
export const dialogWritePurposes = [
  'download',
  'export',
  'imageExport',
  'dbSqliteCreate',
  'dbSqlSave',
  'dbDataExport',
  'dbBlobExport',
  'dbBackupSave',
  'dbModelExport',
  'dbDiagramExport',
  'dbConnExport',
  'dbWorkspaceExport',
] as const;
export const dialogDirectoryPurposes = [
  'uploadDirectory',
  'downloadDirectory',
  'resource',
  'imageSourceDirectory',
  'dbBackupDir',
  'dbExportDir',
  'dbGitSyncDir',
] as const;
export const dialogPurposes = [
  ...dialogReadPurposes,
  ...dialogWritePurposes,
  ...dialogDirectoryPurposes,
] as const;
export type DialogReadPurpose = typeof dialogReadPurposes[number];
export type DialogWritePurpose = typeof dialogWritePurposes[number];
export type DialogDirectoryPurpose = typeof dialogDirectoryPurposes[number];
export type DialogPurpose = typeof dialogPurposes[number];

export interface SecurityLockStatus {
  configured: boolean;
  locked: boolean;
  idleTimeoutMin: number;
  failedAttempts: number;
  lockoutUntil?: string;
}
export interface SecurityLockConfigureParams {
  enabled: boolean;
  currentPassword?: string;
  newPassword?: string;
  idleTimeoutMin?: number;
}
export interface SecurityLockLockResult {
  locked: boolean;
  clearedSessionSecrets: number;
}
export interface SecurityLockUnlockParams {
  password: string;
}
export interface SecurityLockUnlockResult {
  unlocked: boolean;
  remainingAttempts?: number;
  lockoutUntil?: string;
}

export interface DetachedTabPayload {
  title: string;
  tabKind: string;
  connectionId: string;
  database?: string;
  schema?: string;
  objectName?: string;
  objectKind?: DbObjectKind;
  sql?: string;
  redisDb?: number;
  collection?: string;
  modelId?: string;
  workspaceId?: string;
  dashboardId?: string;
}
export interface DesktopWindowSummary {
  windowId: number;
  title: string;
  isMain: boolean;
  focused: boolean;
}
export type WindowDetachedInitEventData = DetachedTabPayload & { windowId: number };

export const mainProcessEventTopics = [
  'core.status',
  'update.status',
  'menu.action',
  'window.detachedInit',
] as const;
export const eventTopics = [
  'core.status',
  'update.status',
  'menu.action',
  'window.detachedInit',
  'task.state',
  'task.progress',
  'task.log',
  'image.task.state',
  'image.task.progress',
  'image.task.log',
  'resource.download.state',
  'resource.download.progress',
  'terminal.output',
  'terminal.closed',
  'db.query.meta',
  'db.query.chunk',
  'db.query.notice',
  'db.query.done',
  'db.session.state',
  'db.job.state',
  'db.job.progress',
  'db.job.log',
  'db.redis.pubsub.message',
  'db.diff.progress',
  'db.diff.done',
  'db.monitor.metrics',
  'db.monitor.alert',
  'db.search.hit',
  'db.search.done',
  'db.automation.run',
] as const;
export type EventTopic = typeof eventTopics[number];
export interface EventPayloadMap {
  'core.status': ElectronMethods['core.status'][1];
  'update.status': UpdateState;
  'menu.action': MenuActionEventData;
  'window.detachedInit': WindowDetachedInitEventData;
  'task.state': Task;
  'task.progress': Task | { stage: string; percent: number; message?: string };
  'task.log': TaskLog | string;
  'image.task.state': ImageTask;
  'image.task.progress': ImageTask | { stage: string; percent: number; message?: string };
  'image.task.log': TaskLog;
  'resource.download.state': ResourceDownloadTask;
  'resource.download.progress': ResourceDownloadTask;
  'terminal.output': TerminalOutputEventData;
  'terminal.closed': TerminalClosedEventData;
  'db.query.meta': DbQueryResultMeta;
  'db.query.chunk': DbQueryRowChunk;
  'db.query.notice': DbQueryNoticeEventData;
  'db.query.done': DbQueryDoneEventData;
  'db.session.state': DbSessionStateEventData;
  'db.job.state': DbJobSummary;
  'db.job.progress': DbJobProgressEventData;
  'db.job.log': DbJobLogEntry;
  'db.redis.pubsub.message': DbRedisPubSubMessageEventData;
  'db.diff.progress': DbDiffProgressEventData;
  'db.diff.done': DbDiffDoneEventData;
  'db.monitor.metrics': DbMonitorMetricsEventData;
  'db.monitor.alert': DbMonitorAlertEventData;
  'db.search.hit': DbSearchHit;
  'db.search.done': DbSearchDoneEventData;
  'db.automation.run': DbAutomationRunEventData;
}
export interface CoreEvent<T extends string = string, D = unknown> {
  v: 1; type: 'event'; topic: T; taskId?: string; sessionId?: string; seq?: number; data: D;
}
export type TypedCoreEvent<K extends EventTopic = EventTopic> = {
  [P in K]: CoreEvent<P, EventPayloadMap[P]>;
}[K];
export type Empty = Record<string, never>;
type HostPath = {hostId: string; path: string};
export interface ElectronMethods {
  'core.status': [Empty, {ready: boolean; version?: string; platform: string; arch: string; detail?: string}];
  'dialog.pick': [{
    purpose: DialogPurpose;
    defaultName?: string;
  }, {token: string; name: string}|null];
  'dialog.export': [{token: string; text: string}, {ok: boolean}];
  'dialog.exportBinary': [{token: string; format: DialogBinaryFormat; data: string}, {bytesWritten: number}];
  'dialog.printPdf': [{token: string; title: string; html: string; landscape?: boolean; pageSize?: DialogPdfPageSize}, {bytesWritten: number}];
  'clipboard.readFiles': [Empty, {token: string; name: string; directory: boolean}[]];
  'clipboard.readText': [Empty, {text: string}];
  'clipboard.writeText': [{text: string}, {ok: boolean}];
  'update.status': [Empty, UpdateState];
  'update.check': [Empty, UpdateState];
  'update.download': [Empty, UpdateState];
  'update.cancel': [Empty, UpdateState];
  'update.install': [Empty, {ok: boolean}];
  'notify.show': [{title: string; body: string}, {shown: boolean}];
  'window.openDetached': [DetachedTabPayload, {windowId: number; opened: boolean}];
  'window.list': [Empty, DesktopWindowSummary[]];
  'window.focus': [{windowId: number}, {ok: boolean}];
}
export type DesktopMethods = ElectronMethods;
export const electronMethods = [
  'core.status', 'dialog.pick', 'dialog.export', 'dialog.exportBinary', 'dialog.printPdf',
  'clipboard.readFiles', 'clipboard.readText', 'clipboard.writeText',
  'update.status', 'update.check', 'update.download', 'update.cancel', 'update.install',
  'notify.show',
  'window.openDetached', 'window.list', 'window.focus',
] as const satisfies readonly (keyof ElectronMethods)[];
export const desktopMethods = electronMethods;
export interface CoreMethods {
  'host.list': [Empty, Host[]];
  'host.probe': [{host?: HostDraft; hostId?: string; acceptFingerprint?: string; replaceFingerprint?: boolean}, Probe];
  'host.save': [{probeId: string}, Host];
  'host.delete': [{id: string}, {ok: boolean}];
  'catalog.list': [Empty, AppEntry[]];
  'operation.validate': [Operation, {ok: boolean; summary: string}];
  'operation.start': [Operation, {taskId: string}];
  'operation.batch': [{items: Operation[]}, {batchId: string; taskIds: string[]}];
  'operation.list': [{limit?: number; offset?: number; hostId?: string; appId?: string; kind?: Kind; state?: TaskState}, Task[]];
  'operation.get': [{taskId: string; afterSeq?: number}, {task: Task; logs: TaskLog[]; truncated?: boolean}];
  'operation.cancel': [{taskId: string}, {ok: boolean}];
  'operation.clearLogs': [{taskId: string}, {ok: boolean}];
  'resource.list': [Empty, OfflineResource[]];
  'resource.inspect': [{token: string}, OfflineResource];
  'resource.import': [{token: string; digest: string}, OfflineResource];
  'resource.delete': [{id: string; confirmed: boolean}, {ok: boolean; freedBytes: number}];
  'resource.remote.list': [{forceRefresh?: boolean}, RemoteResourceCatalog];
  'resource.download.start': [{keys: string[]; replaceOld?: boolean}, {tasks: ResourceDownloadTask[]}];
  'resource.download.list': [Empty, ResourceDownloadTask[]];
  'resource.download.cancel': [{taskId: string}, {ok: boolean}];
  'resource.download.clear': [Empty, {ok: boolean}];
  'terminal.open': [{hostId: string; rows: number; cols: number}, {sessionId: string}];
  'terminal.list': [Empty, TerminalSession[]];
  'terminal.input': [{sessionId: string; bytesB64: string}, {ok: boolean}];
  'terminal.resize': [{sessionId: string; rows: number; cols: number}, {ok: boolean}];
  'terminal.close': [{sessionId: string}, {ok: boolean}];
  'files.list': [HostPath, {path: string; entries: FileEntry[]}];
  'files.read': [HostPath, {content: string; digest: string}];
  'files.write': [HostPath & {content: string; expectedDigest: string; confirmed: boolean}, {digest: string}];
  'files.mkdir': [HostPath, {ok: boolean}];
  'files.rename': [HostPath & {to: string; confirmed: boolean}, {ok: boolean}];
  'files.delete': [HostPath & {recursive?: boolean; confirmed: boolean}, {ok: boolean}];
  'files.upload': [HostPath & {token: string; overwrite?: boolean; confirmed: boolean}, {ok: boolean}];
  'files.download': [HostPath & {token: string; overwrite?: boolean}, {ok: boolean; files?: number; dirs?: number; bytes?: number}];
  'files.transfer': [{sourceHostId: string; sourcePath: string; targetHostId: string; targetPath: string; mode: 'copy'|'move'; overwrite?: boolean; confirmed: boolean}, {ok: boolean; files: number; dirs: number; bytes: number}];
  'files.archive': [HostPath & {destination: string; overwrite?: boolean; confirmed: boolean}, {ok: boolean; path: string; files: number; bytes: number}];
  'files.extract': [HostPath & {destination: string; overwrite?: boolean; confirmed: boolean}, {ok: boolean; path: string; files: number; dirs: number}];
  'files.chmod': [HostPath & {mode: string; recursive?: boolean; sudo?: boolean; fast?: boolean; confirmed: boolean}, {ok: boolean; updated: number}];
  'custom.list': [Empty, CustomApp[]];
  'custom.save': [CustomApp, CustomApp];
  'custom.delete': [{id: string}, {ok: boolean}];
  'custom.run': [{hostId: string; appId: string; action: 'start'|'stop'|'restart'|'status'|'upload'|'uploadFrontend'|'uploadAndStart'; token?: string; confirmed: boolean}, {output: string}];
  'image.engine.probe': [{mode: ImageEngineMode; hostId?: string}, ImageEngineStatus];
  'image.hub.search': [ImageHubSearchParams, ImageHubSearchResult];
  'image.hub.tags': [ImageHubTagsParams, ImageHubTagsResult];
  'image.inspect': [{sourceToken: string}, ImageSourceInspection];
  'image.preview': [{spec: ImageBuildSpec; sourceToken?: string}, ImageBuildPreview];
  'image.build': [{requestKey: string; spec: ImageBuildSpec; sourceToken: string; outputToken: string; confirmed: boolean; proxyPassword?: string}, {taskId: string}];
  'image.deploy': [{requestKey: string; hostId: string; taskId?: string; archiveToken?: string; confirmed: boolean}, {taskId: string}];
  'image.task.list': [{limit?: number; offset?: number; kind?: ImageTaskKind; state?: TaskState}, ImageTask[]];
  'image.task.get': [{taskId: string; afterSeq?: number}, {task: ImageTask; logs: TaskLog[]; truncated?: boolean}];
  'image.task.cancel': [{taskId: string}, {ok: boolean}];
  'image.task.clearLogs': [{taskId: string}, {ok: boolean}];
  'image.profile.list': [Empty, ImageBuildProfile[]];
  'image.profile.save': [ImageBuildProfile, ImageBuildProfile];
  'image.profile.delete': [{id: string}, {ok: boolean}];
  'settings.get': [Empty, Settings];
  'settings.save': [Settings & {repositoryToken?: string; proxyPassword?: string}, Settings];
  'settings.updateCheck': [Empty, {current: string; latest?: string; available: boolean; message: string}];
  'migration.preview': [{token: string}, MigrationPreview];
  'migration.apply': [{previewId: string; hostsOnly?: boolean; acceptUpdates?: boolean}, {imported: Record<string, number>; skipped: Record<string, number>; message: string}];
  'migration.history': [{limit?: number; offset?: number}, LegacyRecord[]];
  'security.lock.status': [Empty, SecurityLockStatus];
  'security.lock.configure': [SecurityLockConfigureParams, SecurityLockStatus];
  'security.lock.lock': [Empty, SecurityLockLockResult];
  'security.lock.unlock': [SecurityLockUnlockParams, SecurityLockUnlockResult];
  'db.group.list': [Empty, DbGroup[]];
  'db.group.save': [DbGroupDraft, DbGroup];
  'db.group.delete': [{id: string}, {ok: boolean}];
  'db.connection.list': [{groupId?: string; engine?: DbEngine; sshHostId?: string}, DbConnection[]];
  'db.connection.probe': [DbConnectionProbeParams, DbConnectionProbeResult];
  'db.connection.save': [DbConnectionSaveParams, DbConnection];
  'db.connection.delete': [{id: string}, {ok: boolean}];
  'db.connection.parseUri': [{uri: string; engineHint?: DbEngine}, DbParsedUri];
  'db.connection.fromHostApp': [{hostId: string; appId: string; port?: number}, DbFromHostAppResult];
  'db.connection.discoverHost': [{hostId: string; includeDocker?: boolean}, DbDiscoverHostResult];
  'db.connection.presets': [Empty, DbConnectionPresetsResult];
  'db.session.open': [{connectionId: string; databaseName?: string; schemaName?: string; readOnly?: boolean; purpose?: 'workspace'|'query'|'data'|'console'}, DbSessionSummary];
  'db.session.close': [{sessionId: string; forceRollback?: boolean}, {ok: boolean; rolledBack?: boolean}];
  'db.session.list': [{connectionId?: string; inTransactionOnly?: boolean}, DbSessionSummary[]];
  'db.session.useDatabase': [{sessionId: string; databaseName: string; schemaName?: string}, DbSessionSummary];
  'db.session.txBegin': [{sessionId: string; readOnly?: boolean; isolationLevel?: string}, DbSessionSummary];
  'db.session.txCommit': [{sessionId: string}, DbSessionSummary];
  'db.session.txRollback': [{sessionId: string; savepoint?: string}, DbSessionSummary];
  'db.session.txSavepoint': [{sessionId: string; action: 'create'|'release'|'rollback'; name: string}, DbSessionSummary];
  'db.meta.listObjects': [{connectionId: string; sessionId?: string; database?: string; schema?: string; kind: DbObjectKind; filter?: string; limit?: number; offset?: number}, {items: DbObjectSummary[]; total?: number; hasMore?: boolean}];
  'db.meta.inspectObject': [{connectionId: string; sessionId?: string; database?: string; schema?: string; kind: DbObjectKind; name: string}, DbTableInspect];
  'db.meta.getDDL': [{connectionId: string; sessionId?: string; database?: string; schema?: string; kind: DbObjectKind; name: string}, {ddl: string; dialect: DbEngine}];
  'db.meta.previewDDL': [{connectionId: string; sessionId?: string; spec: DbDdlChangeSpec}, DbDdlPreview];
  'db.meta.applyDDL': [{connectionId: string; sessionId?: string; spec: DbDdlChangeSpec; confirmed: boolean; expectedSql?: string}, {ok: boolean; statementsExecuted: number; elapsedMs: number; warnings?: string[]}];
  'db.meta.dropObject': [{connectionId: string; sessionId?: string; database?: string; schema?: string; kind: DbObjectKind; name: string; cascade?: boolean; ifExists?: boolean; confirmed: boolean}, {ok: boolean; ddl: string; elapsedMs: number}];
  'db.meta.renameObject': [{connectionId: string; sessionId?: string; database?: string; schema?: string; kind: DbObjectKind; name: string; newName: string; confirmed: boolean}, {ok: boolean; ddl: string; elapsedMs: number}];
  'db.meta.truncateTable': [{connectionId: string; sessionId?: string; database?: string; schema?: string; name: string; cascade?: boolean; restartIdentity?: boolean; confirmed: boolean}, {ok: boolean; ddl: string; elapsedMs: number}];
  'db.meta.completionIndex': [{connectionId: string; sessionId?: string; database?: string; schema?: string; forceRefresh?: boolean}, DbCompletionIndex];
  'db.meta.maintainObject': [DbMaintainObjectParams, DbMaintainObjectResult];
  'db.meta.dependencies': [DbDependenciesParams, DbDependenciesResult];
  'db.query.execute': [DbQueryExecuteParams, DbQueryExecuteResult];
  'db.query.fetchMore': [{cursorId: string; maxRows?: number; maxBytes?: number}, DbQueryRowChunk];
  'db.query.closeCursor': [{cursorId: string}, {ok: boolean}];
  'db.query.readCell': [{cellId: string; offset?: number; length?: number; encoding?: 'utf8'|'hex'|'base64'; exportToken?: string}, DbQueryReadCellResult];
  'db.query.cancel': [{executionId: string; sessionId?: string}, {ok: boolean; cancelled: boolean}];
  'db.query.format': [{engine: DbEngine; sql: string; indentSpaces?: number; uppercaseKeywords?: boolean}, {sql: string}];
  'db.query.explain': [{sessionId: string; sql: string; analyze?: boolean; format?: 'text'|'json'|'tree'}, DbQueryExplainResult];
  'db.query.lint': [DbQueryLintParams, DbQueryLintResult];
  'db.query.profile': [DbQueryProfileParams, DbQueryProfileResult];
  'db.console.exec': [DbConsoleExecParams, DbConsoleExecResult];
  'db.routine.execute': [DbRoutineExecuteParams, DbRoutineExecuteResult];
  'db.query.history.list': [{connectionId?: string; engine?: DbEngine; search?: string; status?: 'succeeded'|'failed'|'cancelled'; limit?: number; offset?: number}, DbQueryHistoryItem[]];
  'db.query.history.delete': [{id?: string; connectionId?: string; clearAll?: boolean}, {ok: boolean; deleted: number}];
  'db.query.saved.list': [{connectionId?: string; engine?: DbEngine; folder?: string; favoritesOnly?: boolean; search?: string}, DbSavedQuery[]];
  'db.query.saved.save': [DbSavedQueryDraft, DbSavedQuery];
  'db.query.saved.delete': [{id: string}, {ok: boolean}];
  'db.query.snippet.list': [{engine?: DbEngine|'any'; category?: string; search?: string}, DbQuerySnippet[]];
  'db.query.snippet.save': [DbQuerySnippetDraft, DbQuerySnippet];
  'db.query.snippet.delete': [{id: string}, {ok: boolean}];
  'db.favorites.list': [{connectionId?: string}, DbFavorite[]];
  'db.favorites.save': [DbFavoriteDraft, DbFavorite];
  'db.favorites.delete': [{id: string}, {ok: boolean}];
  'db.data.browse': [DbDataBrowseParams, DbDataBrowseResult];
  'db.data.lookupFk': [DbLookupFkParams, DbLookupFkResult];
  'db.data.applyChanges': [DbDataApplyChangesParams, DbDataApplyChangesResult];
  'db.import.inspectFile': [DbImportInspectFileParams, DbImportInspectFileResult];
  'db.profile.list': [{kind?: DbProfileKind}, {profiles: DbProfile[]}];
  'db.profile.save': [{profile: DbProfileDraft}, {profile: DbProfile}];
  'db.profile.delete': [{id: string}, {deleted: boolean}];
  'db.backup.list': [{connectionId?: string; database?: string}, {backups: DbBackupRecord[]}];
  'db.backup.delete': [{id: string; deleteFile?: boolean}, {deleted: boolean}];
  'db.backup.prune': [DbBackupPruneParams, DbBackupPruneResult];
  'db.backup.inspectFile': [DbBackupInspectFileParams, DbBackupInspectFileResult];
  'db.mongo.find': [DbMongoFindParams, DbMongoFindResult];
  'db.mongo.aggregate': [DbMongoAggregateParams, DbMongoAggregateResult];
  'db.mongo.mutate': [DbMongoMutateParams, DbMongoMutateResult];
  'db.mongo.indexes': [DbMongoIndexesParams, {indexes: DbMongoIndexInfo[]}];
  'db.mongo.validation': [DbMongoValidationParams, DbMongoValidationResult];
  'db.mongo.gridfs.list': [DbMongoGridFsListParams, {files: DbMongoGridFsFile[]; hasMore: boolean}];
  'db.mongo.gridfs.upload': [DbMongoGridFsUploadParams, {file: DbMongoGridFsFile}];
  'db.mongo.gridfs.download': [DbMongoGridFsDownloadParams, {bytesWritten: number; filename: string}];
  'db.mongo.gridfs.delete': [DbMongoGridFsDeleteParams, {deleted: boolean}];
  'db.mongo.createCollection': [DbMongoCreateCollectionParams, DbMongoCreateCollectionResult];
  'db.mongo.diff': [DbMongoDiffParams, DbMongoDiffResult];
  'db.mongo.transfer': [DbMongoTransferParams, DbMongoTransferResult];
  'db.mongo.backup': [DbMongoBackupParams, DbMongoBackupResult];
  'db.mongo.restore': [DbMongoRestoreParams, DbMongoRestoreResult];
  'db.redis.scanKeys': [{sessionId: string; db?: number; pattern?: string; keyType?: DbRedisKeyType; cursor?: string; count?: number; includeMeta?: boolean}, {db: number; cursor: string; hasMore: boolean; dbSize?: number; keys: DbRedisKeySummary[]}];
  'db.redis.getKey': [{sessionId: string; db?: number; key: string; cursor?: string; match?: string; count?: number; start?: number; stop?: number}, DbRedisKeyValue];
  'db.redis.mutateKey': [DbRedisMutateParams, {ok: boolean; key?: DbRedisKeyValue}];
  'db.redis.execCommand': [{sessionId: string; db?: number; command: string; args?: string[]; confirmedDangerous?: boolean}, DbRedisExecResult];
  'db.redis.info': [{sessionId: string; section?: string}, {dbCount: number; databases: {db: number; keys: number; expires: number; avgTtlMs?: number}[]; sections: DbRedisInfoSection[]; raw?: string}];
  'db.redis.pubsub.subscribe': [DbRedisPubSubSubscribeParams, DbRedisPubSubSubscribeResult];
  'db.redis.pubsub.unsubscribe': [DbRedisPubSubUnsubscribeParams, {unsubscribed: boolean}];
  'db.redis.pubsub.publish': [DbRedisPubSubPublishParams, {receivers: number}];
  'db.redis.memoryAnalyze': [DbRedisMemoryAnalyzeParams, DbRedisMemoryAnalyzeResult];
  'db.redis.snapshot': [DbRedisSnapshotParams, DbRedisSnapshotResult];
  'db.redis.keySync': [DbRedisKeySyncParams, DbRedisKeySyncResult];
  'db.sqlite.remoteSync': [DbSqliteRemoteSyncParams, DbSqliteRemoteSyncResult];
  'db.job.validate': [DbJobSpec, {ok: boolean; summary: string; warnings?: string[]; destructive?: boolean}];
  'db.job.start': [DbJobSpec, {jobId: string; job?: DbJobSummary}];
  'db.job.list': [{limit?: number; offset?: number; kind?: DbJobKind; state?: TaskState; sourceConnectionId?: string; targetConnectionId?: string; activeOnly?: boolean}, DbJobSummary[]];
  'db.job.get': [{jobId: string; afterSeq?: number}, {job: DbJobSummary; logs: DbJobLogEntry[]; truncated?: boolean}];
  'db.job.cancel': [{jobId: string}, {ok: boolean}];
  'db.job.clearLogs': [{jobId: string}, {ok: boolean}];
  'db.diff.schemaPlan': [DbSchemaDiffPlanParams, {planId: string}];
  'db.diff.dataPlan': [DbDataDiffPlanParams, {planId: string}];
  'db.diff.dataRows': [DbDataDiffRowsParams, DbDataDiffRowsResult];
  'db.diff.cancel': [{planId: string}, {cancelled: boolean}];
  'db.datagen.preview': [DbDataGenPreviewParams, DbDataGenPreviewResult];
  'db.monitor.subscribe': [DbMonitorSubscribeParams, DbMonitorSubscribeResult];
  'db.monitor.unsubscribe': [DbMonitorUnsubscribeParams, {unsubscribed: boolean}];
  'db.monitor.processList': [DbMonitorProcessListParams, DbMonitorProcessListResult];
  'db.monitor.killProcess': [DbMonitorKillProcessParams, DbMonitorKillProcessResult];
  'db.monitor.variables': [DbMonitorVariablesParams, DbMonitorVariablesResult];
  'db.monitor.setVariable': [DbMonitorSetVariableParams, DbMonitorSetVariableResult];
  'db.monitor.locks': [DbMonitorLocksParams, DbMonitorLocksResult];
  'db.monitor.slowQueries': [DbMonitorSlowQueriesParams, DbMonitorSlowQueriesResult];
  'db.monitor.alertRule.list': [{connectionId?: string}, DbMonitorAlertRule[]];
  'db.monitor.alertRule.save': [DbMonitorAlertRuleDraft, DbMonitorAlertRule];
  'db.monitor.alertRule.delete': [{id: string}, {ok: boolean}];
  'db.admin.listUsers': [{connectionId: string}, {users: DbUserInfo[]; engine: DbEngine}];
  'db.admin.listRoles': [{connectionId: string}, {roles: DbRoleInfo[]; engine: DbEngine}];
  'db.admin.inspectGrants': [DbAdminInspectGrantsParams, DbAdminInspectGrantsResult];
  'db.admin.previewGrantDDL': [DbAdminPreviewGrantDDLParams, DbAdminPreviewGrantDDLResult];
  'db.admin.applyGrantDDL': [DbAdminApplyGrantDDLParams, DbAdminApplyGrantDDLResult];
  'db.search.start': [DbSearchStartParams, {searchId: string}];
  'db.search.cancel': [{searchId: string}, {cancelled: boolean}];
  'db.model.list': [Empty, {models: DbModelSummary[]}];
  'db.model.get': [{id: string}, {model: DbModel}];
  'db.model.save': [DbModelSaveParams, {model: DbModel}];
  'db.model.delete': [{id: string}, {deleted: boolean}];
  'db.model.reverseEngineer': [DbModelReverseEngineerParams, DbModelReverseResult];
  'db.model.reverseFromSql': [DbModelReverseFromSqlParams, DbModelReverseResult];
  'db.model.forwardDDL': [DbModelForwardDdlParams, DbModelForwardDdlResult];
  'db.model.syncPlan': [DbModelSyncPlanParams, DbModelSyncPlanResult];
  'db.model.exportDictionary': [DbModelExportDictionaryParams, DbModelExportDictionaryResult];
  'db.model.validate': [DbModelValidateParams, DbModelValidateResult];
  'db.model.convert': [DbModelConvertParams, DbModelConvertResult];
  'db.bi.workspace.list': [Empty, {workspaces: DbBiWorkspace[]}];
  'db.bi.workspace.save': [{workspace: DbBiWorkspaceDraft}, {workspace: DbBiWorkspace}];
  'db.bi.workspace.delete': [{id: string}, {deleted: boolean}];
  'db.bi.datasource.list': [{workspaceId?: string}, {datasources: DbBiDatasource[]}];
  'db.bi.datasource.save': [{datasource: DbBiDatasourceDraft}, {datasource: DbBiDatasource}];
  'db.bi.datasource.delete': [{id: string}, {deleted: boolean}];
  'db.bi.datasource.query': [DbBiDatasourceQueryParams, DbBiDatasourceQueryResult];
  'db.bi.dashboard.list': [{workspaceId?: string}, {dashboards: DbBiDashboard[]}];
  'db.bi.dashboard.get': [{id: string}, {dashboard: DbBiDashboard}];
  'db.bi.dashboard.save': [{dashboard: DbBiDashboardDraft}, {dashboard: DbBiDashboard}];
  'db.bi.dashboard.delete': [{id: string}, {deleted: boolean}];
  'db.bi.exportReport': [DbBiExportReportParams, {bytesWritten: number}];
  'db.automation.batch.list': [Empty, {batches: DbAutomationBatch[]}];
  'db.automation.batch.save': [DbAutomationBatchSaveParams, {batch: DbAutomationBatch}];
  'db.automation.batch.delete': [{id: string}, {deleted: boolean}];
  'db.automation.batch.runNow': [{batchId: string; confirmed?: boolean}, {runId: string; batchId: string}];
  'db.automation.schedule.list': [{batchId?: string}, {schedules: DbAutomationSchedule[]}];
  'db.automation.schedule.save': [{schedule: DbAutomationScheduleDraft}, {schedule: DbAutomationSchedule}];
  'db.automation.schedule.delete': [{id: string}, {deleted: boolean}];
  'db.automation.schedule.toggle': [{id: string; enabled: boolean}, {schedule: DbAutomationSchedule}];
  'db.automation.schedule.runs': [{scheduleId?: string; batchId?: string; limit?: number}, {runs: DbAutomationRun[]}];
  'db.automation.remoteDeployPreview': [DbAutomationRemoteDeployPreviewParams, DbAutomationRemoteDeployPreviewResult];
  'db.automation.remoteDeployApply': [DbAutomationRemoteDeployApplyParams, DbAutomationRemoteDeployApplyResult];
  'db.workspace.exportEncrypted': [DbWorkspaceExportEncryptedParams, DbWorkspaceExportEncryptedResult];
  'db.workspace.importPreview': [DbWorkspaceImportPreviewParams, DbWorkspaceImportPreviewResult];
  'db.workspace.importApply': [DbWorkspaceImportApplyParams, DbWorkspaceImportApplyResult];
  'db.workspace.importNcxPreview': [DbWorkspaceImportNcxPreviewParams, DbWorkspaceImportNcxPreviewResult];
  'db.workspace.importNcxApply': [DbWorkspaceImportNcxApplyParams, DbWorkspaceImportNcxApplyResult];
  'db.workspace.exportNcx': [DbWorkspaceExportNcxParams, DbWorkspaceExportNcxResult];
  'db.workspace.syncConfig.get': [Empty, {config: DbWorkspaceSyncConfig}];
  'db.workspace.syncConfig.save': [DbWorkspaceSyncConfigSaveParams, {config: DbWorkspaceSyncConfig}];
  'db.workspace.syncRun': [DbWorkspaceSyncRunParams, DbWorkspaceSyncRunResult];
  'db.es.clusterHealth': [DbEsClusterHealthParams, DbEsClusterHealthResult];
  'db.es.listIndices': [DbEsListIndicesParams, DbEsListIndicesResult];
  'db.es.getMapping': [DbEsGetMappingParams, DbEsGetMappingResult];
  'db.es.search': [DbEsSearchParams, DbEsSearchResult];
  'db.es.request': [DbEsRequestParams, DbEsRequestResult];
  'db.driver.catalog': [Empty, DbDriverCatalogResult];
  'db.doc.generate': [DbDocGenerateParams, DbDocGenerateResult];
}
export const coreMethods = [
  'host.list','host.probe','host.save','host.delete','catalog.list',
  'operation.validate','operation.start','operation.batch','operation.list','operation.get','operation.cancel','operation.clearLogs',
  'resource.list','resource.inspect','resource.import','resource.delete',
  'resource.remote.list','resource.download.start','resource.download.list','resource.download.cancel','resource.download.clear',
  'terminal.open','terminal.list','terminal.input','terminal.resize','terminal.close',
  'files.list','files.read','files.write','files.mkdir','files.rename','files.delete','files.upload','files.download','files.transfer','files.archive','files.extract','files.chmod',
  'custom.list','custom.save','custom.delete','custom.run',
  'image.engine.probe','image.hub.search','image.hub.tags','image.inspect','image.preview','image.build','image.deploy',
  'image.task.list','image.task.get','image.task.cancel','image.task.clearLogs',
  'image.profile.list','image.profile.save','image.profile.delete',
  'settings.get','settings.save','settings.updateCheck','migration.preview','migration.apply','migration.history',
  'security.lock.status','security.lock.configure','security.lock.lock','security.lock.unlock',
  'db.group.list','db.group.save','db.group.delete',
  'db.connection.list','db.connection.probe','db.connection.save','db.connection.delete','db.connection.parseUri','db.connection.fromHostApp','db.connection.discoverHost','db.connection.presets',
  'db.session.open','db.session.close','db.session.list','db.session.useDatabase','db.session.txBegin','db.session.txCommit','db.session.txRollback','db.session.txSavepoint',
  'db.meta.listObjects','db.meta.inspectObject','db.meta.getDDL','db.meta.previewDDL','db.meta.applyDDL','db.meta.dropObject','db.meta.renameObject','db.meta.truncateTable','db.meta.completionIndex',
  'db.meta.maintainObject','db.meta.dependencies',
  'db.query.execute','db.query.fetchMore','db.query.closeCursor','db.query.readCell','db.query.cancel','db.query.format','db.query.explain','db.query.lint','db.query.profile',
  'db.console.exec','db.routine.execute',
  'db.query.history.list','db.query.history.delete',
  'db.query.saved.list','db.query.saved.save','db.query.saved.delete',
  'db.query.snippet.list','db.query.snippet.save','db.query.snippet.delete',
  'db.favorites.list','db.favorites.save','db.favorites.delete',
  'db.data.browse','db.data.lookupFk','db.data.applyChanges',
  'db.import.inspectFile',
  'db.profile.list','db.profile.save','db.profile.delete',
  'db.backup.list','db.backup.delete','db.backup.prune','db.backup.inspectFile',
  'db.mongo.find','db.mongo.aggregate','db.mongo.mutate','db.mongo.indexes','db.mongo.validation',
  'db.mongo.gridfs.list','db.mongo.gridfs.upload','db.mongo.gridfs.download','db.mongo.gridfs.delete',
  'db.mongo.createCollection','db.mongo.diff','db.mongo.transfer','db.mongo.backup','db.mongo.restore',
  'db.redis.scanKeys','db.redis.getKey','db.redis.mutateKey','db.redis.execCommand','db.redis.info',
  'db.redis.pubsub.subscribe','db.redis.pubsub.unsubscribe','db.redis.pubsub.publish',
  'db.redis.memoryAnalyze','db.redis.snapshot','db.redis.keySync',
  'db.sqlite.remoteSync',
  'db.job.validate','db.job.start','db.job.list','db.job.get','db.job.cancel','db.job.clearLogs',
  'db.diff.schemaPlan','db.diff.dataPlan','db.diff.dataRows','db.diff.cancel',
  'db.datagen.preview',
  'db.monitor.subscribe','db.monitor.unsubscribe','db.monitor.processList','db.monitor.killProcess','db.monitor.variables','db.monitor.setVariable','db.monitor.locks','db.monitor.slowQueries',
  'db.monitor.alertRule.list','db.monitor.alertRule.save','db.monitor.alertRule.delete',
  'db.admin.listUsers','db.admin.listRoles','db.admin.inspectGrants','db.admin.previewGrantDDL','db.admin.applyGrantDDL',
  'db.search.start','db.search.cancel',
  'db.model.list','db.model.get','db.model.save','db.model.delete','db.model.reverseEngineer','db.model.reverseFromSql','db.model.forwardDDL','db.model.syncPlan','db.model.exportDictionary','db.model.validate','db.model.convert',
  'db.bi.workspace.list','db.bi.workspace.save','db.bi.workspace.delete',
  'db.bi.datasource.list','db.bi.datasource.save','db.bi.datasource.delete','db.bi.datasource.query',
  'db.bi.dashboard.list','db.bi.dashboard.get','db.bi.dashboard.save','db.bi.dashboard.delete',
  'db.bi.exportReport',
  'db.automation.batch.list','db.automation.batch.save','db.automation.batch.delete','db.automation.batch.runNow',
  'db.automation.schedule.list','db.automation.schedule.save','db.automation.schedule.delete','db.automation.schedule.toggle','db.automation.schedule.runs',
  'db.automation.remoteDeployPreview','db.automation.remoteDeployApply',
  'db.workspace.exportEncrypted','db.workspace.importPreview','db.workspace.importApply',
  'db.workspace.importNcxPreview','db.workspace.importNcxApply','db.workspace.exportNcx',
  'db.workspace.syncConfig.get','db.workspace.syncConfig.save','db.workspace.syncRun',
  'db.es.clusterHealth','db.es.listIndices','db.es.getMapping','db.es.search','db.es.request',
  'db.driver.catalog','db.doc.generate',
] as const satisfies readonly (keyof CoreMethods)[];
type _AssertExactKeys<Expected, Actual extends Expected> = Exclude<Expected, Actual> extends never ? true : never;
const _assertDbEnginesExact: _AssertExactKeys<DbEngine, typeof dbEngines[number]> = true;
const _assertCoreMethodsExact: _AssertExactKeys<keyof CoreMethods, typeof coreMethods[number]> = true;
const _assertElectronMethodsExact: _AssertExactKeys<keyof ElectronMethods, typeof electronMethods[number]> = true;
const _assertEventTopicsExact: _AssertExactKeys<keyof EventPayloadMap, typeof eventTopics[number]> = true;
void _assertDbEnginesExact;
void _assertCoreMethodsExact;
void _assertElectronMethodsExact;
void _assertEventTopicsExact;
export type Methods = CoreMethods & ElectronMethods;
export interface Bridge {
  call<K extends keyof Methods>(method: K, params: Methods[K][0]): Promise<Methods[K][1]>;
  subscribe(listener: (event: CoreEvent) => void): () => void;
}
export interface Fault { code: string; message: string; retryable: boolean }
export type Result = { ok: true; result: unknown } | { ok: false; error: Fault };
