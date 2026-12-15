export const VERSION = 1 as const;
export const MAX_FRAME = 2 * 1024 * 1024;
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
export interface AppStatus { installed: boolean | null; running: boolean | null; version?: string; port?: number; residue?: boolean }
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
export interface CoreEvent {
  v: 1; type: 'event'; topic: string; taskId?: string; sessionId?: string; seq?: number; data: unknown;
}
export type Empty = Record<string, never>;
type HostPath = {hostId: string; path: string};
export interface ElectronMethods {
  'core.status': [Empty, {ready: boolean; version?: string; platform: string; arch: string; detail?: string}];
  'dialog.pick': [{
    purpose: 'key'|'upload'|'uploadDirectory'|'download'|'resource'|'resourceArchive'|'migration'|'export'|'imageSourceFile'|'imageSourceDirectory'|'imageExport'|'imageArchive';
    defaultName?: string;
  }, {token: string; name: string}|null];
  'dialog.export': [{token: string; text: string}, {ok: boolean}];
  'clipboard.readFiles': [Empty, {token: string; name: string; directory: boolean}[]];
  'clipboard.readText': [Empty, {text: string}];
  'clipboard.writeText': [{text: string}, {ok: boolean}];
  'update.status': [Empty, UpdateState];
  'update.check': [Empty, UpdateState];
  'update.download': [Empty, UpdateState];
  'update.cancel': [Empty, UpdateState];
  'update.install': [Empty, {ok: boolean}];
}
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
  'files.download': [HostPath & {token: string}, {ok: boolean}];
  'files.transfer': [{sourceHostId: string; sourcePath: string; targetHostId: string; targetPath: string; mode: 'copy'|'move'; overwrite?: boolean; confirmed: boolean}, {ok: boolean; files: number; dirs: number; bytes: number}];
  'files.archive': [HostPath & {destination: string; overwrite?: boolean; confirmed: boolean}, {ok: boolean; path: string; files: number; bytes: number}];
  'files.extract': [HostPath & {destination: string; overwrite?: boolean; confirmed: boolean}, {ok: boolean; path: string; files: number; dirs: number}];
  'files.chmod': [HostPath & {mode: string; recursive?: boolean; sudo?: boolean; fast?: boolean; confirmed: boolean}, {ok: boolean; updated: number}];
  'custom.list': [Empty, CustomApp[]];
  'custom.save': [CustomApp, CustomApp];
  'custom.delete': [{id: string}, {ok: boolean}];
  'custom.run': [{hostId: string; appId: string; action: 'start'|'stop'|'restart'|'status'|'upload'|'uploadFrontend'|'uploadAndStart'; token?: string; confirmed: boolean}, {output: string}];
  'image.engine.probe': [{mode: ImageEngineMode; hostId?: string}, ImageEngineStatus];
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
}
export const coreMethods = [
  'host.list','host.probe','host.save','host.delete','catalog.list',
  'operation.validate','operation.start','operation.batch','operation.list','operation.get','operation.cancel','operation.clearLogs',
  'resource.list','resource.inspect','resource.import','resource.delete',
  'resource.remote.list','resource.download.start','resource.download.list','resource.download.cancel','resource.download.clear',
  'terminal.open','terminal.list','terminal.input','terminal.resize','terminal.close',
  'files.list','files.read','files.write','files.mkdir','files.rename','files.delete','files.upload','files.download','files.transfer','files.archive','files.extract','files.chmod',
  'custom.list','custom.save','custom.delete','custom.run',
  'image.engine.probe','image.inspect','image.preview','image.build','image.deploy',
  'image.task.list','image.task.get','image.task.cancel','image.task.clearLogs',
  'image.profile.list','image.profile.save','image.profile.delete',
  'settings.get','settings.save','settings.updateCheck','migration.preview','migration.apply','migration.history',
] as const satisfies readonly (keyof CoreMethods)[];
export type Methods = CoreMethods & ElectronMethods;
export interface Bridge {
  call<K extends keyof Methods>(method: K, params: Methods[K][0]): Promise<Methods[K][1]>;
  subscribe(listener: (event: CoreEvent) => void): () => void;
}
export interface Fault { code: string; message: string; retryable: boolean }
export type Result = { ok: true; result: unknown } | { ok: false; error: Fault };
