import type { Fault } from '@relaydock/protocol';

export class BridgeError extends Error {
  readonly fault: Fault;

  constructor(code: string, message: string, retryable = false) {
    super(message);
    this.fault = { code, message, retryable };
  }
}

// Core errors may be assembled from paths, network errors, or script output.
// Only relay stable codes, never the raw text or a child-process error stack.
const messages: Readonly<Record<string, string>> = {
  APP_LOCKED: '工作台已安全锁定，请先输入主密码解锁。',
  AUTH_REQUIRED: '缺少可用的连接凭据，请重新录入并测试连接。',
  AUTH_FAILED: '身份验证失败，请检查用户名、密码或私钥。',
  BAD_FRAME: '本地核心返回了无效的协议消息，请重新打开应用。',
  BAD_PARAMS: '参数格式无效，请检查后重试。',
  BUSY: '本地核心正在处理其他请求，请稍后重试。',
  CANCELLED: '请求已取消。',
  CATALOG_INVALID: '内置应用目录缺失或格式不正确，请检查客户端安装。',
  CONFIRM_REQUIRED: '请确认操作后再继续。',
  CONFIRMATION_REQUIRED: '请核对主机、来源和变更范围后确认操作。',
  CORE_TIMEOUT: '本地核心响应超时，结果未知。请检查任务状态，不要直接重试写操作。',
  CORE_UNAVAILABLE: '本地核心不可用，请重新打开应用。',
  CREDENTIAL_STORE_UNAVAILABLE: '系统凭据库不可用。请解锁后重试，或取消记住凭据并重新录入。',
  DIGEST_MISMATCH: '文件内容已变化，请重新查看并确认。',
  FRAME_LIMIT: '结果过大，请缩小查询范围。',
  HOST_KEY_CHANGED: '主机指纹已变化，请先核对服务器身份。',
  HOST_CHANGED: '主机连接信息已变更，请核对目标并重新提交。',
  HOST_CONFLICT: '主机配置已被其他操作更新，请刷新后重试。',
  HOST_KEY_REQUIRED: '请重新测试连接并核对主机指纹。',
  HOST_NOT_FOUND: '找不到该主机，请刷新主机列表。',
  HOST_UNTRUSTED: '请先测试连接并核对主机指纹。',
  INSTALL_UNSUPPORTED: '当前提供 Ubuntu 24.04 上 Mosquitto 2.1.2 与 Ubuntu 22.04/24.04、CentOS 7 上 Docker 26.1.4 的离线安装。其他远端组合可执行状态检测。',
  KEY_PASSPHRASE_INVALID: '无法解锁私钥，请检查口令。',
  KEY_PASSPHRASE_REQUIRED: '此私钥已加密，请输入私钥口令。',
  KEY_UNAVAILABLE: '无法读取选定的私钥，请检查格式、权限或重新选择。',
  ONLINE_UNSUPPORTED: '当前应用目录仅提供离线安装。',
  PLATFORM_UNKNOWN: '无法识别远端系统，请检查 SSH 命令权限并重新测试连接。',
  PROBE_EXPIRED: '连接测试已过期，请重新测试后保存。',
  RESOURCE_CHANGED: '选定的资源已变化，请重新检查后确认。',
  RESOURCE_CHECKSUM_MISMATCH: '下载的离线资源包 SHA-256 校验失败，已丢弃临时文件，请重试。',
  RESOURCE_CONFIRM_REQUIRED: '请先检查选定的资源，再确认导入。',
  RESOURCE_DOWNLOAD_FAILED: '下载离线资源包失败，请检查网络连接、代理或自定义资源源后重试。',
  RESOURCE_IN_USE: '该离线资源正被运行中的安装任务使用，请等待任务结束后再删除。',
  RESOURCE_INDEX_INVALID: '在线离线资源索引格式无效或包含不受支持的条目。',
  RESOURCE_MISMATCH: '离线资源与选择的应用版本、目标系统或架构不匹配。',
  RESOURCE_NOT_FOUND: '找不到指定的离线资源条目，请刷新资源目录。',
  RESOURCE_REMOTE_UNAVAILABLE: '无法获取在线离线资源索引，请检查网络连接、代理或设置中的离线资源索引地址。',
  RESOURCE_REQUIRED: '请先导入或下载匹配的离线资源。',
  RESOURCE_LIMIT: '离线资源缓存已达到上限，请检查设置或删除不需要的缓存资源。',
  RESOURCE_UNTRUSTED: '主包或依赖的摘要不在已核对清单内，请选用匹配的离线资源。',
  SCRIPT_UNAVAILABLE: '未找到适用于选定系统与操作的内置脚本。',
  SFTP_UNAVAILABLE: '主机不支持 SFTP，仍可使用已授权的 SSH 功能。',
  TERMINAL_CLOSED: '该终端会话已关闭，请重新连接。',
  TERMINAL_LIMIT: '已达到同时打开的终端数量上限，请关闭部分终端后再试。',
  TERMINAL_UNAVAILABLE: '无法启动远端终端会话，请检查主机的 SSH 与 Shell 配置。',
  TIMEOUT: '操作超时，请检查连接或确认任务状态后再继续。',
  TRUST_REQUIRED: '该主机尚未完成指纹核对，请先核对主机指纹后再连接。',
  UNKNOWN_METHOD: '当前版本不支持此操作。',
  UNINSTALL_UNSUPPORTED: '当前提供本版安装的 Ubuntu 24.04 Mosquitto 2.1.2 及 Ubuntu 22.04/24.04、CentOS 7 Docker 的保留数据卸载。',
  UNSUPPORTED_PLATFORM: '尚不支持选定的远端系统或架构。',
  VERSION_MISMATCH: '桌面应用与本地核心不兼容，请使用同一版本的安装包。',
  VERSION_UNSUPPORTED: '应用目录不包含选定的版本。',
  DOCKER_UNAVAILABLE: '未检测到可用的 Docker 引擎或服务未启动，请启动本机 Docker 或切换为远端 SSH Docker 主机。',
  DOCKER_PERMISSION_DENIED: '当前账号缺少访问 Docker 守护进程的权限，请检查用户组或无密码 sudo 权限。',
  ARCH_BUILD_UNSUPPORTED: '当前构建引擎不支持所选目标架构（ARM64 不会自动回退 x64），请启用 Buildx 跨平台构建或切换同架构构建机。',
  ARCH_MISMATCH: '镜像包架构与目标主机架构不匹配（ARM64 绝不回退 x64），请改选同架构镜像或重新构建。',
  BINARY_PLATFORM_INVALID: '所选文件不是匹配目标架构的 Linux ELF 可执行文件，请改选源码目录或提供对应架构的 Linux 二进制。',
  IMAGE_SOURCE_UNSUPPORTED: '所选本地文件或目录不受支持、体积超限或包含不安全符号链接，请检查后重新选择。',
  IMAGE_ARCHIVE_INVALID: '所选文件不是有效的 Docker 镜像归档（.tar / .tar.gz）或已发生变化，请重新核对。',
  IMAGE_BUILD_FAILED: 'Docker 镜像构建或导出未完成，请查看任务日志排查原因。',
  IMAGE_PROXY_INVALID: '镜像打包代理配置无效，请检查代理地址、NO_PROXY 或用户名与密码配对（不要在地址中直接嵌入密码）。',
  IMAGE_PROXY_UNAVAILABLE: '所选代理不可用或系统代理未配置，请检查代理服务连通性、系统代理设置及凭据库状态。',
  IMAGE_MIRROR_INVALID: '镜像仓库加速前缀无效，请填写合法的域名或 HTTPS 前缀（不含凭据、空白、查询参数与 http://）。',
  IMAGE_BASE_PULL_FAILED: '经代理拉取基础镜像失败，请检查代理连通性、镜像加速源、基础镜像名称与目标架构，并查看任务日志排查原因。',
  IMAGE_HUB_UNAVAILABLE: '无法连接 Docker Hub 查询镜像目录或标签，请检查网络连接、代理设置后重试。',
  IMAGE_HUB_INVALID_REPO: 'Docker Hub 仓库名称格式无效，请输入官方镜像名（如 eclipse-temurin）或 命名空间/仓库名（如 azul/zulu-openjdk-alpine）。',
  IMAGE_DEPLOY_FAILED: '镜像包分发或远端导入未完成，请查看任务日志并复查远端镜像列表。',
  IMAGE_PROFILE_CONFLICT: '已存在同名的镜像构建方案，请更换名称。',
  IMAGE_PROFILE_NOT_FOUND: '找不到该镜像构建方案，请刷新列表。',
  IMAGE_TASK_NOT_FOUND: '找不到该镜像任务记录，请刷新列表。',
  REQUEST_CONFLICT: '请求标识冲突或已用于另一项任务，请重新提交。',
  HOST_IN_USE_BY_DB: '该主机仍被数据库连接作为 SSH 隧道引用，请先在数据库工作台中解除绑定或删除相关连接后再试。',
  STATE_MIGRATION_FAILED: '本地状态数据库升级失败，原数据已保留未改动，请检查本机数据目录权限或备份后重试。',
  DB_NOT_FOUND: '找不到指定的数据库连接或对象，请刷新列表后重试。',
  DB_ENGINE_UNSUPPORTED: '当前版本暂不支持所选数据库引擎或该引擎的此项功能。',
  DB_CONNECT_FAILED: '无法连接到数据库服务器，请检查地址、端口、网络连通性及防火墙配置。',
  DB_AUTH_FAILED: '数据库身份验证失败，请检查用户名、密码或认证方式。',
  DB_TLS_FAILED: '数据库 TLS/SSL 握手或证书校验失败，请检查 TLS 模式、CA 证书及客户端证书配置。',
  DB_SSH_TUNNEL_FAILED: '数据库 SSH 隧道建立失败，请检查跳板机连通性、凭据及主机指纹状态。',
  DB_SSH_TUNNEL_IN_USE: '该独立 SSH 隧道仍被数据库连接引用，请先修改或删除相关连接后再试。',
  DB_SESSION_NOT_FOUND: '数据库会话不存在或已关闭，请重新连接。',
  DB_SESSION_LIMIT: '已达到同时打开的数据库会话数量上限，请关闭部分会话后再试。',
  DB_SESSION_BUSY: '当前数据库会话正在执行其他查询，请等待完成或取消后再试。',
  DB_CURSOR_NOT_FOUND: '查询结果游标已失效或已关闭，请重新执行查询。',
  DB_CELL_NOT_FOUND: '找不到指定的单元格大对象缓存，请重新查询后再查看。',
  DB_READ_ONLY: '当前连接或会话处于只读模式，已拦截写入操作。',
  DB_DANGEROUS_SQL: '检测到高危 SQL 语句（如无条件更新/删除或破坏性 DDL），请核对语句影响范围并显式确认。',
  DB_CONFIRM_REQUIRED: '该数据库操作存在数据或结构变更风险，请核对影响范围并确认后再执行。',
  DB_CONFIRMATION_REQUIRED: '该数据库操作存在数据或结构变更风险，请核对影响范围并确认后再执行。',
  DB_QUERY_FAILED: 'SQL 或数据库命令执行失败，请检查语法、对象名称及访问权限。',
  DB_QUERY_CANCELLED: '查询执行已取消。',
  DB_TX_REQUIRED: '当前没有活动中的事务，请先开启事务后再执行提交或回滚。',
  DB_TX_ACTIVE: '当前会话已处于事务中，请先提交或回滚后再开启新事务。',
  DB_ROW_CONFLICT: '目标数据行已被其他操作修改或删除，请刷新数据后重新编辑。',
  DB_SQLITE_FORBIDDEN_PATH: '不允许将 RelayDock 内部数据目录或应用状态库作为用户 SQLite 连接打开，请选择其他数据库文件。',
  DB_UNSAFE_PATH: '不允许访问 RelayDock 内部数据目录或受限路径作为用户数据库文件，请选择其他位置。',
  DB_URI_INVALID: '数据库连接 URI 格式无效，请检查协议头、主机端口及参数格式。',
  DB_JOB_NOT_FOUND: '找不到指定的数据库后台任务记录，请刷新任务列表。',
  DB_JOB_CONFLICT: '数据库后台任务请求冲突或存在互斥任务正在运行，请稍后重试。',
  DB_JOB_TERMINAL: '该数据库后台任务已结束，不能再执行取消或变更操作。',
  DB_REDIS_COMMAND_BLOCKED: '该 Redis 高危命令已被安全护栏拦截，请核对风险并显式确认后再执行。',
  DB_REMOTE_FILE_CONFLICT: '远端 SQLite 文件自上次同步后已发生变化，请先拉取最新快照或确认后再强制覆盖。',
  DB_IMPORT_FAILED: '数据导入未完成，请检查源文件格式、编码、列映射及目标表约束后查看任务日志。',
  DB_EXPORT_FAILED: '数据导出未完成，请检查查询范围、导出格式及目标路径权限后查看任务日志。',
  DB_MONGO_INVALID_QUERY: 'MongoDB 查询、聚合管道或校验规则 JSON 格式无效，请检查语法后重试。',
  DB_PROFILE_CONFLICT: '同类型下已存在同名的配置方案，请更换方案名称。',
  DB_DIFF_CANCELLED: '结构或数据比对规划已取消。',
  DB_SEARCH_CANCELLED: '全局搜索已取消。',
  DB_MONITOR_UNSUPPORTED: '当前数据库引擎或版本不支持此项服务器监控功能。',
  DB_ADMIN_UNSUPPORTED: '当前数据库引擎不支持用户、角色与权限管理。',
  DB_MODEL_CONFLICT: 'ER 模型已被其他操作更新，请刷新最新版本后重试。',
  DB_BI_QUERY_FORBIDDEN: 'BI 数据源仅允许执行只读查询，已拦截写入或结构变更语句。',
  DB_CRON_INVALID: 'Cron 定时表达式无效，请检查字段数量与取值范围。',
  DB_AUTOMATION_FAILED: '自动化批处理执行失败，请查看步骤结果与任务日志排查原因。',
  DB_WORKSPACE_INVALID_FORMAT: '工作区或连接导入文件格式无效、版本不受支持或已损坏，请检查所选 .rdws / .ncx 文件。',
  DB_WORKSPACE_BAD_PASSPHRASE: '工作区加密口令不正确、缺失或认证标签校验失败，请核对口令后重试。',
  DB_SYNC_REMOTE_FAILED: '工作区远端同步失败，请检查 Git 目录、WebDAV/S3 端点连通性、鉴权凭据与加密口令。',
  DB_ES_REQUEST_FAILED: 'Elasticsearch 请求执行失败，请检查连接地址、索引名称、查询语句与访问权限。',
  DB_BACKUP_INVALID: '所选备份文件格式无效、缺少元数据或不是受支持的 Navicat .nb3 归档，请核对后重试。',
  DB_BACKUP_ENCRYPTED: '暂不支持还原已加密的 Navicat .nb3 备份文件；请在 Navicat 中关闭加密重新备份或先提取为 .sql 脚本。',
  DB_BACKUP_ENGINE_MISMATCH: '所选 Navicat 备份的来源数据库引擎与当前目标连接不兼容，请切换匹配的数据库连接后重试。',
  DB_BACKUP_CORRUPTED: '所选 Navicat .nb3 备份文件校验失败（SHA-1 不匹配或归档成员损坏），已停止还原以防写入残缺数据。',
  DB_BACKUP_LEGACY_PSC: '暂不支持 Navicat 11 旧版私有二进制 .psc/.psb 备份文件；请先在 Navicat 中提取为 .sql 或另存为 .nb3 后再还原。',
  TASK_ACTIVE: '任务仍在等待或运行中，请等待任务结束后再清空日志。',
  PROXY_AUTH_FAILED: '代理服务器认证失败，请检查设置中的代理用户名与密码配置。',
  PROXY_UNSUPPORTED: '不支持的代理协议，仅支持 http、https、socks5 或 socks5h 代理。',
  PROXY_CONNECTION: '无法通过代理服务器建立连接，请检查代理地址、网络连通性及目标访问权限。',
  FILE_LINK: '暂不支持直接操作或遍历符号链接，请改为选择实际文件或目录。',
  FILE_EXISTS: '目标位置已存在同名文件或文件夹；如需覆盖，请勾选覆盖选项后重试。',
  FILE_NAME_CONFLICT: '目录中存在在目标系统下大小写冲突的文件名，已停止操作以防相互覆盖。',
  LOCAL_DESTINATION: '本地保存位置无效、类型冲突、包含不受支持的文件名或符号链接，请重新选择保存位置后重试。',
  PROTECTED_PATH: '不能直接操作远端根目录或受保护路径，请选择具体的子目录或文件。',
  DOWNLOAD_LIMIT: '远端目录包含过多条目或层级过深，已超出单次下载上限，请分批下载或先压缩后下载。',
  DOWNLOAD_PARTIAL: '文件夹下载在中途中断，目标目录中可能已有部分文件，请核对后重新下载。',
  DOWNLOAD_FAILED: '文件或文件夹下载未完成，请检查网络连接、远端权限和本地磁盘空间后重试。',
  FILE_CONFLICT: '目标文件在操作过程中发生变化，为避免数据不一致已中止本次操作，请刷新后重试。',
  NOT_REGULAR_FILE: '所选远端条目不是常规文件，无法按常规文件方式操作。',
  NOT_REGULAR: '目录中包含非常规文件（如管道、套接字或设备文件），已停止当前操作。',
  DIRECTORY_LIMIT: '远端目录条目过多或目录列表超出单次读取限制，请分批处理或缩小范围。',
};

export function redactSensitive(text: string): string {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gu, '[私钥已脱敏]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@<>"']+@/giu, '$1[已脱敏]@')
    .replace(/(\bauthorization["']?\s*[:=]\s*["']?(?:basic|bearer)[ \t]+)[^\s,"';]+/giu, '$1[已脱敏]')
    .replace(/(\b(?:[\w-]*(?:password|passwd|passphrase|token|secret)|api[-_ ]?key)["']?\s*[:=]\s*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|[^\s,;&]+)/giu, '$1[已脱敏]');
}

function stripControlChars(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f) out += text[i];
  }
  return out;
}

function safeHostInUseMessage(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return messages.HOST_IN_USE_BY_DB;
  const cleaned = stripControlChars(redactSensitive(raw)).trim();
  const match = /^该主机(?:正|仍)被\s*([1-9][0-9]{0,5})\s*个数据库连接作为\s*SSH\s*隧道引用(?:（([^）]{1,300})）)?/u.exec(cleaned);
  if (!match) return messages.HOST_IN_USE_BY_DB;
  const count = match[1];
  const detail = match[2]?.trim();
  if (detail) {
    return `该主机正被 ${count} 个数据库连接作为 SSH 隧道引用（${detail}），请先在数据库工作台中解除绑定或删除相关连接后再试。`;
  }
  return `该主机正被 ${count} 个数据库连接作为 SSH 隧道引用，请先在数据库工作台中解除绑定或删除相关连接后再试。`;
}

const dbDiagnosticBasePrefix: Readonly<Record<string, string>> = {
  DB_QUERY_FAILED: 'SQL 或数据库命令执行失败',
  DB_NOT_FOUND: '找不到指定的数据库连接或对象',
};

const DB_DIAGNOSTIC_MAX_CHARS = 240;

const goRuntimeInternalPattern = /goroutine\s|\.go:|panic:|runtime error:/iu;

const allowedDbDiagnosticPrefixPattern =
  /^(?:MySQL(?:\/MariaDB)? |PostgreSQL(?: \[| )|SQL Server |ORA-|Oracle |ClickHouse|SQLite|MongoDB|Redis|Error \d+|ERROR:|表 |对象 |找不到|未在 |未获取到|查询|执行|当前|不支持|无法|参数|SQL )/u;

const windowsDrivePathPattern = /\b[A-Za-z]:(?:\\|\/(?!\/))[^\s"'`<>|;,)\]}，。；：）]+/gu;
const windowsUncPathPattern = /\\\\[^\s"'`<>|;,)\]}，。；：）]+/gu;
const posixAbsolutePathPattern =
  /(^|[^A-Za-z0-9._/-]|file:\/\/)(\/(?:home|Users|tmp|var|opt|etc|root|secret|private|srv|mnt|usr|proc|sys|dev|run|Library|Volumes)(?:\/[^\s"'`<>|;,)\]}，。；：）]*|(?=[\s"'`<>|;,)\]}，。；：）]|$)))/giu;

function scrubLocalPaths(text: string): string {
  return text
    .replace(windowsDrivePathPattern, '[路径已脱敏]')
    .replace(windowsUncPathPattern, '[路径已脱敏]')
    .replace(posixAbsolutePathPattern, '$1[路径已脱敏]');
}

function truncateDiagnostic(text: string, maxLen = DB_DIAGNOSTIC_MAX_CHARS): string {
  if (text.length <= maxLen) return text;
  let end = maxLen - 1;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return `${text.slice(0, end).trimEnd()}…`;
}

// Surface strictly allowlisted, redacted DBMS diagnostics for query/not-found failures
// while rejecting Go stack traces, arbitrary upstream strings, secrets, and local paths.
function safeDbDiagnosticMessage(code: string, raw: string): string {
  const fallback = safeMessage(code);
  const basePrefix = Object.hasOwn(dbDiagnosticBasePrefix, code) ? dbDiagnosticBasePrefix[code] : '';
  if (!basePrefix || typeof raw !== 'string' || raw.trim().length === 0) return fallback;

  const cleaned = redactSensitive(stripControlChars(redactSensitive(raw).replace(/[\r\n\t]+/gu, ' ')))
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned || cleaned === fallback || cleaned === basePrefix) return fallback;
  if (goRuntimeInternalPattern.test(cleaned)) return fallback;
  if (!allowedDbDiagnosticPrefixPattern.test(cleaned)) return fallback;

  const detail = truncateDiagnostic(scrubLocalPaths(cleaned));
  return `${basePrefix}：${detail}`;
}

function safeMessage(code: string): string {
  if (Object.hasOwn(messages, code)) return messages[code];
  if (code.startsWith('DB_')) return '数据库操作未完成，请检查连接配置、语法、权限或任务日志。';
  if (code.startsWith('STATE_')) return '本地状态数据操作未完成，请检查本机数据目录权限与磁盘空间。';
  if (code.startsWith('PROXY_')) return '代理连接未完成，请检查设置中的代理地址、协议与凭据。';
  if (code.startsWith('IMAGE_')) return '镜像打包或分发操作未完成，请检查输入参数、构建环境与任务日志。';
  if (code.startsWith('DOCKER_')) return 'Docker 引擎操作未完成，请检查本机或远端 Docker 状态与权限。';
  if (code.startsWith('RESOURCE_')) return '无法使用选定的离线资源，请检查格式、完整性和适用平台。';
  if (code.startsWith('MIGRATION_')) return '无法完成迁移，请检查快照一致性、访问权限和预览结果。';
  if (code.startsWith('SSH_')) return 'SSH 操作未完成，请检查地址、凭据和连接状态。';
  if (code.startsWith('TERMINAL_')) return '终端操作未完成，请检查连接状态或重新打开终端。';
  if (code.startsWith('FILE_')) return '文件操作未完成，请检查所选文件、目标路径和权限。';
  return '操作未完成，请检查输入、连接和访问权限。';
}

export class DesktopFault extends BridgeError {
  constructor(code: string, retryable = false, message = safeMessage(code)) {
    super(code, message, retryable);
  }
}

export function coreFault(fault: Fault): DesktopFault {
  const message = fault.code === 'HOST_IN_USE_BY_DB'
    ? safeHostInUseMessage(fault.message)
    : (fault.code === 'DB_QUERY_FAILED' || fault.code === 'DB_NOT_FOUND')
      ? safeDbDiagnosticMessage(fault.code, fault.message)
      : safeMessage(fault.code);
  return new DesktopFault(fault.code, fault.retryable, message);
}

export function publicFault(error: unknown): Fault {
  return error instanceof BridgeError ? error.fault : {
    code: 'INTERNAL', message: '桌面操作未完成，请检查权限或重试。', retryable: false,
  };
}
