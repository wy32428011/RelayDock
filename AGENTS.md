# RelayDock（远程安装应用升级版）· 共享开发规则

本文件适用于本仓库根目录及所有子目录，供人类开发者与各类 AI 编程工具（Claude Code、Codex 等）共同遵循。

**RelayDock** 是运行于运维工作站的 **Go + Electron + React/TypeScript** 桌面客户端，通过 SSH/SFTP 管理用户选定的远端服务器。它不是部署在服务器上的 Web 管理面板，也不要求目标服务器安装 Go、Electron 或客户端程序。工具链与依赖以 `package.json`、`package-lock.json` 和 `backend/go.mod` 为准（当前声明 Node `^22.13.0 || >=24.0.0`、Go `1.26.x`、Electron `45.x`、React `19.x`）。

## 代码结构速览

| 路径 | 职责 |
|---|---|
| `apps/desktop/src/main/` | Electron 主进程：窗口、应用菜单、原生对话框、权限校验、Go 子进程生命周期 |
| `apps/desktop/src/preload/` | 受控 `contextBridge` 预加载层：仅向渲染层暴露有类型的业务方法 |
| `apps/desktop/src/renderer/` | React + TypeScript + Vite + xterm.js 工作台界面（纯展示与交互，无 Node/FS/SSH 权限） |
| `packages/protocol/` | 跨进程 IPC 协议定义（`index.ts`、`envelope.schema.json`），Go 与 TS 共用契约 |
| `backend/cmd/installer-core/` | Go 核心进程入口（通过 stdio 与 Electron 主进程通信） |
| `backend/internal/` | Go 业务域：`rpc`（协议路由）、`state`（SQLite 状态与迁移）、`remote`（SSH/SFTP/PTY/指纹）、`assets`（离线资源预检与校验）、`operations`（安装/检测/卸载/任务队列） |
| `resources/` | 应用目录（`catalog.json`）与远端脚本（`scripts/`，`.sh` / `.ps1`） |
| `packaging/`、`scripts/` | 打包配置（含 `installer.nsh`）及构建、启动、导入、打包脚本 |
| `tests/`、`testdata/` | 协议契约测试、Go stdio 测试、Vitest 组件测试、Playwright 桌面冒烟测试与脱敏夹具 |

## 文档导航（按需查阅）

| 当前任务 | 先读文档 | 负责范围 |
|---|---|---|
| 调整进程划分、IPC 协议、数据库、终端或 UI 架构 | [技术设计](docs/DESIGN.md) | 架构、协议样例、权限边界、数据归属与分发决策 |
| 开发、构建、测试、打包或查看阶段门槛 | [执行方案](docs/EXECUTION.md) | P0–P6 实施顺序、完整构建/测试命令与放行门禁 |
| 核对旧版行为、迁移数据、搬运脚本或评估兼容例外 | [迁移方案](docs/MIGRATION.md) · [旧版基线](docs/BASELINE.md) | 旧版证据映射、逐项验收、兼容限制与回退边界 |
| 查当前安装包、已测范围与未验证平台 | [验收记录](docs/VERIFICATION.md) | 实测环境、构建产物、已验证与待验证矩阵 |
| 选择或评估开发辅助技能 | [技能目录](docs/SKILLS.md) | 可用技能、外部候选与官方一手参考（非构建依赖） |

## 常用构建与测试命令

在仓库根目录执行（完整说明及跨架构打包见 [执行方案](docs/EXECUTION.md)）：

| 用途 | 命令 |
|---|---|
| 安装依赖 | `npm ci` |
| 启动开发版（编译 Go + 前端并拉起 Electron） | `npm run dev` |
| 仅预览前端布局（无 preload/Go 桥接，不连远端） | `npm run preview:ui` |
| 静态检查 | `npm run typecheck`、`npm run lint`、`go -C backend vet ./...` |
| 协议、前端与 Go 单测 | `npm run test:contract`、`npm run test:ui`、`go -C backend test ./...` |
| 构建并验证本地桌面链路 | `npm run build:core`、`npm run build`、`npm run test:core:stdio`、`npm run test:e2e:local` |
| 打包本机安装程序并做打包版冒烟 | `npm run package:local`、`npm run test:e2e:packaged` |

## 不可突破的工程边界

1. **三层职责隔离（React 展示、Electron 授权、Go 执行）**
   - `renderer` 只能调用 `preload` 暴露的有类型业务方法，禁止暴露 Node、文件系统、原始 IPC 或 SSH 客户端。
   - `main` 负责窗口、原生对话框、权限校验与 Go 子进程生命周期管理。
   - Go 核心独占 SQLite 业务库、系统凭据适配、SSH/SFTP/PTY、资源解析与任务队列；禁止在主进程和 Go 中重复实现安装判定逻辑。
2. **协议先行与敏感信息隔离**
   - 变更跨进程接口时，先更新 `packages/protocol/` 的 Schema/类型与正反例夹具，再改 Go 与 TS 两端实现。
   - 严格区分请求 ID、持久任务 ID 与终端会话 ID；远端服务器输出一律视为不可信数据，不得解释为本地操作指令。
   - 密码、私钥、口令等凭据禁止进入参数日志、命令审计、任务事件、报错文本或导出件。
3. **区分工作站架构、远端目标与离线资源包**
   - 桌面壳与 Go 可执行文件按**运维电脑** OS/CPU 配对；中间件与脚本按**远端主机**应用、版本、系统发行版与 CPU 选择。
   - Linux 远端架构未知时先重新检测；**ARM64 绝不回退到 x64**；缺件、依赖缺失或哈希/签名校验不通过必须在上传前停止。
   - 禁止将整套旧版离线二进制目录打包进基础桌面安装包。
4. **旧行为按证据移植，禁止臆测“优化”**
   - 安装结果须综合脚本信号与安装后复查，不能仅凭进程退出码判定；未安装不等于检测失败。
   - 批量安装保持全局串行（FIFO），批量检测/卸载沿用旧版并发边界。若需改变既有语义，必须记录旧行为、变更理由与新验收样例。
5. **副作用可见且默认使用隔离测试环境**
   - 首次连接 SSH 主机必须由用户显式核对指纹；已知主机指纹变化时直接阻止连接。
   - 上传、覆盖、删除、执行自定义命令等高危副作用必须可追溯到用户选定的目标与动作。
   - 开发与回归默认使用回环模拟器、脱敏夹具、合成库或可还原的授权测试机，不接触生产主机或个人真实凭据。
6. **两代产品严格隔离运行**
   - 相邻的旧版目录（`远程安装应用`）仅作只读参考证据，禁止写入或修改其工作树、数据库、脚本与资源。
   - 新版使用独立应用标识、用户数据目录与数据库；旧库导入以一致性快照为输入；回退不得通过“反向修改旧库”或自动卸载远端服务实现。

## 提交与发布规则

每次代码或文档改动后，按以下流程完成提交与发布（本地提交与发布默认**不执行测试和验证**）：

1. **记录版本变更：** 将本次改动信息写入根目录 [version.md](version.md)，按既有格式新增 `## v<版本号>（YYYY-MM-DD）` 章节并清晰列出更新要点。
2. **同步升级版本号：** 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 中的版本号，确保与 `version.md` 保持一致。
3. **先拉取合并再提交推送：** 提交推送前先从远端拉取最新变更并完成合并，解决冲突后再提交并推送到远端分支。
4. **中文编号提交注释：** 提交信息使用简体中文撰写，并在正文按 `1.`、`2.`、`3.`、`4.` 等编号逐条列出本次修改点。
5. **从 GitHub 发布，仅向 Gitee 同步安装包：** 推送与新版本号一致的 `v<版本号>` 标签，由 `.github/workflows/release.yml` 打包并从 `version.md` 生成 GitHub Release 说明。发布成功后，`.github/workflows/sync-gitee.yml` 仅将该版本 Windows x64、ARM64 的两个完整原始 `.exe` 同步到 Gitee 下载仓库。普通提交仅推送 GitHub；不镜像源码、提交历史、离线资源、CI ZIP 或其他附件，不分卷、不在 Gitee 重建安装包。
6. **以两端原包可下载为完成条件：** Gitee 端两个 `.exe` 的 SHA-256 必须与 GitHub 校验清单一致。目标未配置、附件超限或上传失败时如实报告，只补发安装包，不用 GitHub 外链冒充已同步；配置与补发见[执行方案](docs/EXECUTION.md#gitee-sync)。
7. **免本地测试与验证：** 按本规则提交、推送与触发发布时，无需在本地运行单测、静态检查或打包冒烟验证。

## 变更验收标准

- **改协议 / 任务队列：** 补齐 Go 与 TS 共用夹具，覆盖坏消息、重复请求、取消/断连及终态事件；任务必须先持久化终态再通知 UI。
- **改组件 / 离线资源：** 明确影响的远端 OS/CPU 组合与脚本/清单出处，同时测试匹配资源与不匹配/损坏资源；不把“可管理该远端系统”写成“该系统可运行桌面客户端”。
- **改凭据 / 旧库导入：** 仅用合成数据，验证失败回滚后原库不变、重复导入不产生重复记录、无系统密钥库时不落明文。
- **改构建 / 打包：** 使用打包产物（非开发模式或 Vite 预览）验证同架构 Go 启动、断网打开 UI、退出无残留子进程，并记录 OS/CPU、产物格式、签名状态与未测组合。
- **改界面与安装向导文案：** Windows 安装/卸载向导、工作台与应用菜单统一使用简体中文；保留产品名、系统名、技术标识、用户输入与远端原始输出；操作系统原生控件遵循系统语言。
- **如实报告验证证据：** 明确区分“单测通过 / 模拟链路通过 / 打包试装通过 / 未测或受阻”，不用 Windows 构建替代 Linux/macOS 验证，也不用旧版记录冒充新版结果。

---

**维护原则：** 跨工具共享约束统一维护在本文件；详细设计、阶段门禁、迁移映射与实测记录归入 `docs/` 对应专题；各 AI 工具入口文件（如 `CLAUDE.md`）仅保留工具专用指引，不复制本文件内容。
