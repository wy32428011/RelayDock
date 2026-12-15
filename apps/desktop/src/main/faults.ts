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
  IMAGE_DEPLOY_FAILED: '镜像包分发或远端导入未完成，请查看任务日志并复查远端镜像列表。',
  IMAGE_PROFILE_CONFLICT: '已存在同名的镜像构建方案，请更换名称。',
  IMAGE_PROFILE_NOT_FOUND: '找不到该镜像构建方案，请刷新列表。',
  IMAGE_TASK_NOT_FOUND: '找不到该镜像任务记录，请刷新列表。',
  REQUEST_CONFLICT: '请求标识冲突或已用于另一项任务，请重新提交。',
};

function safeMessage(code: string): string {
  if (Object.hasOwn(messages, code)) return messages[code];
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
  constructor(code: string, retryable = false) {
    super(code, safeMessage(code), retryable);
  }
}

export function coreFault(fault: Fault): DesktopFault {
  return new DesktopFault(fault.code, fault.retryable);
}

export function publicFault(error: unknown): Fault {
  return error instanceof BridgeError ? error.fault : {
    code: 'INTERNAL', message: '桌面操作未完成，请检查权限或重试。', retryable: false,
  };
}
