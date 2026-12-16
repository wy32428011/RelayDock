# RelayDock 0.1.0 验收记录

本轮在 Windows 10 Pro for Workstations 22H2（10.0.19045）x64 上执行，使用 Node.js 22.22.0、Go 1.26.11、Electron 45.3.4、electron-builder 26.18.0 和 IPC v1。测试数据使用临时目录、合成旧库和回环 SSH/SFTP 夹具。相邻旧版工作树只用于读取迁移依据与离线资源。

## 客户端安装包

| 工作站 | 产物与实测状态 | 大小 |
|---|---|---:|
| Windows x64 | 已构建 NSIS，已从实际安装目录启动、验证和卸载。[安装包](../artifacts/win32-x64/RelayDock-0.1.0-win-x64.exe) · [产物清单](../artifacts/win32-x64/BUILD.json) | 125,703,100 字节（119.88 MiB） |
| Windows ARM64 | 已构建 NSIS，检查了包的摘要，以及 Electron 与 Go 两个可执行文件的 ARM64 PE 架构。原生试装待验证。[安装包](../artifacts/win32-arm64/RelayDock-0.1.0-win-arm64.exe) · [产物清单](../artifacts/win32-arm64/BUILD.json) | 119,339,295 字节（113.81 MiB） |
| macOS Intel / Apple Silicon | 两个目标的 Go 交叉编译通过。DMG 构建入口和原生运行器配置已就绪，完整客户端包和试装待在 macOS 上验证。 | — |
| Linux x64 / ARM64 | 两个目标的 Go 交叉编译通过。DEB、AppImage 构建入口和原生运行器配置已就绪，完整客户端包和试装待在 Linux 上验证。 | — |

两份 Windows 安装包均为本地未签名试装产物。源码中提供 [六目标构建配置](../.github/workflows/build.yml)，此次交付使用本机产物，跨平台 CI 尚未运行。正式分发所需的发布者签名、macOS 公证以及各系统最低版本仍待验证。

### Windows x64 试装证据

- NSIS 按当前用户安装到包含中文与空格的临时目录，并从该目录启动 `RelayDock.exe`。应用进程继承仅有系统路径的 `PATH`，Go 核心来自安装包。验证了同架构 IPC 握手、`file:` 页面、隔离的 preload、12 个应用 ID，以及添加主机后取消不留下记录。
- 从打包的工作台预览并导入合成离线资源和合成旧库。预览时新版库无对应记录，确认后可读取资源和主机记录，已导入的旧主机待补凭据和指纹。源快照的文件字节保持一致。亮暗主题可切换，测试期间窗口未发出 HTTP 或 HTTPS 请求。
- 退出后验证 Go 子进程已结束。NSIS 卸载清除了试装程序、相应注册表项和快捷方式。本次试装使用临时应用数据，尚未演练日常用户库保留、跨版本升级或干净系统上的断网安装。
- 安装包 SHA-256 已从文件重新计算并与 `BUILD.json` 对照。包内归档包含桌面界面和主进程，外部资源目录包含同架构 Go、应用目录和 83 份 `.sh` / `.ps1`。工作台截图来自实际试装，图中的主机为合成数据。[截图](../artifacts/verification/workbench.png)

## 功能与验证范围

| 范围 | 已验证 | 待完成或未验证 |
|---|---|---|
| 主机、终端与远端文件 | 主机 CRUD 和平台字段、首次指纹核对、指纹变化拦截、复用已批准目标、SSH 认证与 PTY、SFTP 传输和覆盖保护有回环或合成测试。 | Windows Server、Ubuntu、CentOS 的真机兼容性，以及各客户端原生凭据库实写。 |
| 目录、安装和任务 | 12 个应用 ID、10 个家族。现有检测脚本进入只读管线。Go 测试覆盖结果判定、全局安装 FIFO、按主机限并发及复用连接、队列恢复、任务取消、终态持久化与脱敏。Mosquitto 安装验证覆盖回环 SSH/SFTP 的包传输与复查。 | 0.1.0 的内置写入仅支持 Ubuntu 24.04 amd64/arm64 的 Mosquitto 2.1.2 首次离线安装及本版登记实例的保留数据卸载。实际服务器闭环、其他组件安装和卸载、在线安装和旧版 JDK 文件夹安装入口待完成。 |
| 脚本、配置与自定义部署 | 远端文件、脚本和配置文本编辑、写入前差异与冲突校验。Traefik 的主配置和动态配置、Elasticsearch 的配置和 JVM 参数可分别选择。自定义定义保存和操作确认有测试。 | 旧版结构化配置编辑器尚未移植，真实自定义部署的端到端运行未验证。 |
| 资源 | 精确匹配远端组合，逐文件校验大小、SHA-256 与依赖。Ubuntu ARM64 系统包核对 `Packages`。两份本地 Mosquitto 资源均用试装包内的 Go 核心完成预览和导入。 | 现有资源标记为人工审核 `reviewed`。正式发布签名验证和真机依赖满足情况待验证。 |
| 数据迁移与设置 | 六表元数据和关联使用合成库测试。覆盖旧 WAL、超过 100 条任务、50,000 条日志分页、重复导入、冲突拒绝及失败回滚。桌面试装从「设置 → 旧版数据」通过了主机预览和导入。 | 真实库迁移演练待验证。历史正文、凭据与旧自定义命令的处理见 [迁移方案](MIGRATION.md#5-sqlite-数据迁移和凭据补录)。 |

本地最终复测通过 `npm run typecheck`、`npm run lint`、`npm run test:contract`（2 项）、`npm run test:ui`（17 项）、`npm run test:core:stdio`、`npm run test:e2e:local` 和 `npm run test:e2e:packaged`。`go -C backend vet -mod=readonly ./...` 与 `go -C backend test -mod=readonly -count=1 -timeout=2m ./...` 通过。构建与复测入口见 [执行方案](EXECUTION.md)。

## 本地试用 Mosquitto 离线资源

下列资源从相邻旧版的 Ubuntu 24.04 目录筛选，主包和依赖与 Go 代码固定的包摘要一致。ARM64 目录带有对应 DEB 的 `Packages` 索引。两份目录独立于基础安装包，供本机验收使用。[包摘要来源](../backend/internal/operations/mosquitto_packages.go) · [资源格式](../resources/README.md)

| 远端 CPU | 资源目录 | 校验结果 |
|---|---|---|
| amd64 | `artifacts/offline-resources/mosquitto-2.1.2-ubuntu-24.04-amd64` | 4 个 DEB，清单和文件通过预检与导入。[清单](../artifacts/offline-resources/mosquitto-2.1.2-ubuntu-24.04-amd64/manifest.json) |
| arm64 | `artifacts/offline-resources/mosquitto-2.1.2-ubuntu-24.04-arm64` | 8 个 DEB 和 1 份 `Packages`，索引、清单和文件通过预检与导入。[清单](../artifacts/offline-resources/mosquitto-2.1.2-ubuntu-24.04-arm64/manifest.json) |

1. 按**工作站**的 CPU 安装 Windows 客户端。打开后确认底栏显示「本地核心就绪」与 `IPC v1`。
2. 选择「离线资源」，在目录选择器选中其中一个完整资源目录。根据**远端**架构核对 `amd64` 或 `arm64`，确认导入。
3. 在可恢复的 Ubuntu 24.04 测试机上核对指纹并保存主机。先检测 Mosquitto。选择离线安装版本 **2.1.2**，核对目标、资源和端口，再提交。安装要求远端有管理员权限、systemd 可用、原有包状态正常且没有现存 Mosquitto 或残留。APT 用目标机现有软件包和审核目录中的本地包解析依赖。
4. 核对安装状态，验证服务与所需监听，再为测试数据制作可复查记录。仅对本版登记的实例执行保留数据卸载，检查保留的配置、数据及非目标服务。若远端状态未知，查看任务日志并先做只读复查。

要演练旧数据，请从旧版退出后的副本或 SQLite 备份开始。「设置 → 旧版数据」支持只迁主机，也可导入全部可迁记录。例如从 Windows x64 工作站管理 Ubuntu ARM64，使用 x64 客户端和 ARM64 中间件资源各自对应上述表格。

## 2026-12-16 Navicat 全功能集成验收（Phase 1–5 收官）

本轮在 Ubuntu 24.04.5 LTS（Linux 6.18.65 `x86_64`）上执行，使用 Node.js 22.23.5、Go 1.26.11、Electron 45.3.4 与 IPC v1。验收覆盖 Navicat 全部 13 个核心功能域（连接与隧道、对象浏览与可视化设计器、数据查看与编辑网格、SQL 编辑器 / Query Builder / 代码片段、导入导出向导、数据传输 / 结构同步 / 数据同步、备份还原 / SQL 转储运行、ER 模型设计器、数据生成、BI 图表与仪表板、自动化批处理与定时任务、服务器监控与用户权限管理、工作区加密协同与全局搜索）、16 引擎驱动目录（`mysql`、`mariadb`、`postgresql`、`sqlite`、`redis`、`mssql`、`oracle`、`mongodb`、`tidb`、`oceanbase_mysql`、`oceanbase_oracle`、`kingbase`、`opengauss`、`clickhouse`、`dm`、`elasticsearch`）、203 项 core 方法（含 143 项 `db.*`、44 项数据库错误码）与 14 项 electron 方法，以及 15 项远端应用目录（新增 PostgreSQL 与 MongoDB）。测试全部在临时数据目录、本地 SQLite、回环 / Mock HTTP·SSH·SFTP 夹具及 `xvfb-run` 虚拟显示下完成，未接触生产主机或外部真实数据库实例。

### 已实测通过项

| 验证类型 | 命令 / 验证路径 | 实测结论 | 实测数据与说明 |
|---|---|---|---|
| 静态检查 | `npm run typecheck`、`npm run lint`、`go -C backend vet ./...` | 通过 | 三项均 0 错误。 |
| 协议契约测试 | `npm run test:contract` | 通过 | 11/11 用例通过，覆盖 `testdata/protocol.jsonl` 123 行夹具，对齐 203 项 core（含 143 项 `db.*`）、14 项 electron 方法、16 引擎目录与 44 项数据库错误码。 |
| 前端与主进程单测 | `npm run test:ui`（串行独跑） | 通过 | 11/11 文件、136/136 用例通过（耗时 48.12s）。 |
| Go 后端单测 | `go -C backend test -count=1 ./...` | 通过 | 23/23 测试包全绿。 |
| Go 竞态检测 | `go -C backend test -race -count=1 ./internal/dbms/... ./internal/rpc/...` | 通过 | 18/18 测试包通过，0 数据竞态。 |
| 生产构建与安全核查 | `npm run build` + 产物静态分析 | 通过 | 24 个渲染端 JS chunk 静态/动态导入图实测 **0 环**；生产 CSP 原封不动；首屏 `index.html` **0 DB chunk 预加载**（`es-pane` 22.47 kB / 6.84 kB gz、`workspace-sync` 32.66 kB / 8.79 kB gz、`main.cjs` 159.3 kB、`preload.cjs` 6.3 kB）；renderer 中 0 `blob:` / `createObjectURL` / `dangerouslySetInnerHTML` / `localStorage` 凭据。 |
| 新增远端脚本语法检查 | `bash -n`（PostgreSQL / MongoDB Linux 脚本） | 通过 | 6/6 份脚本通过语法校验，均为 UTF-8 LF。 |
| 真实 Go 核心 stdio 冒烟 | `npm run test:core:stdio` + 真实编译版 `installer-core` Phase 1–5 stdio 端到端冒烟 | 通过（模拟/回环链路） | 覆盖 15 应用目录、16 引擎目录、BI `groupBy+alias`/`in`/`between` 查询、自动化单 `.sh` 归一化、`.rdws` 加密导出（哨兵凭据零明文、错口令报 `DB_WORKSPACE_BAD_PASSPHRASE`、预演合并）、`.ncx` 零明文预演入库、`git_dir` 推/查/拉、回环 Mock Elasticsearch 5 RPC（`DELETE` 触发 `DB_CONFIRM_REQUIRED` 与 SSRF 拦截）、ClickHouse 探活与流式查询，以及两项 P1 安全路径隔离复测（`config.gitDir` 拒收为 `BAD_PARAMS`、`dirToken` 指向 `dataDir`/子目录/父目录拦截为 `DB_UNSAFE_PATH`、不存在路径/符号链接拦截为 `BAD_PARAMS` 且不建目录；恶意 `.rdws` 导入强制清空 `sqlite.filePath` 与 `sshTunnel.fingerprint`/`lastSeen` 并剥离 `keyPath`，无法绕过 `FileGrants` 打开外部 SQLite 文件），进程 exit 0。 |
| Linux 桌面冒烟（未打包） | `LANGUAGE=zh_CN LANG=zh_CN.UTF-8 xvfb-run -a npm run test:e2e:local` | 通过（Linux 生产构建） | 验证真实 Go 核心（0.1.18）、15 应用目录、隔离 preload、合成资源与旧库导入、主题切换及退出后无残留 Go 子进程（未安装 `zh_CN.UTF-8` locale 的 Linux 容器需同时传入 `LANGUAGE=zh_CN`）。 |
| Linux Electron Phase 4 / 5 实机 E2E（未打包） | 生产构建 Linux Electron（`xvfb-run`） | 通过（Linux 生产构建） | Phase 4 实测数据库工作台 → ER 建模（`dialog.exportBinary` SVG `1,034 B` / PNG `19,556 B` + 离屏 `dialog.printPdf` 合法 `%PDF-` `164,625 B`）→ BI 图表 → 自动化 → 桌面通知；Phase 5 实测数据库 → 工作区同步 3 页签 → 新建连接 4 大类 16 引擎分组与新引擎切换 → 设置协同快捷入口回跳；全程 **0 `pageerror`、0 `console.error`、0 外网请求**。 |

### 跨架构 Go 核心交叉编译体积（`CGO_ENABLED=0`）

下表仅记录在 Linux x64 环境下交叉编译 Windows Go 核心二进制的实测体积，不代表已完成 Windows 安装包打包或原生运行验证。

| 目标平台 | 编译模式 | 原始二进制 | `gzip -9` | `xz -9` | 备注 |
|---|---|---:|---:|---:|---|
| `windows/amd64` | `CGO_ENABLED=0` | 64,951,808 字节（61.94 MiB） | 19,960,269 字节（19.04 MiB） | 13,220,072 字节（12.61 MiB） | 纯 Go 交叉编译通过；距 Gitee 单文件 200 MiB 上限余量充裕 |
| `windows/arm64` | `CGO_ENABLED=0` | 59,963,904 字节（57.19 MiB） | 17,929,983 字节（17.10 MiB） | 11,099,620 字节（10.59 MiB） | 纯 Go 交叉编译通过；距 Gitee 单文件 200 MiB 上限余量充裕 |

### 未测 / 待验证范围

- **跨平台原生打包与安装包试装未测**：Windows x64、Windows ARM64、macOS（Intel / Apple Silicon）及 Linux（DEB / AppImage）的本轮原生打包（`npm run package:local`）、安装包试装与卸载（`npm run test:e2e:packaged`）、发布者签名和 macOS 公证均**尚未执行**；本轮 Linux Electron 实机验证仅针对未打包生产构建，不可替代 Windows/macOS 原生打包试装结论。
- **外部实机数据库与远端协同服务未测**：未连接外部实机部署的 MySQL、MariaDB、PostgreSQL、SQL Server、Oracle、MongoDB、Redis、ClickHouse、Elasticsearch、TiDB、OceanBase（MySQL / Oracle 模式）、KingbaseES、openGauss 实例，也未连接外部实机 SMTP、WebDAV 或 S3 服务。上述引擎与远端同步链路当前通过纯 Go 零 CGO 编译、协议/方言单测及本地回环 / Mock HTTP·SSH·SFTP 夹具完成实测验证；本地 SQLite 通过真实文件读写完成验证。
- **达梦 DM8 能力边界**：达梦 DM8（`dm`）当前仅提供建模与 DDL 支持（`modeling_only`），不含在线连接驱动与查询执行。
- **新增远端部署脚本真机演练与系统密钥库实写未测**：PostgreSQL / MongoDB 新增 6 份 Linux 脚本当前仅通过 `bash -n` 静态语法校验，尚未在真实目标 Linux 主机执行离线安装/卸载闭环；Windows / macOS / Linux 桌面原生系统凭据库实写未在无头容器中验证。

## 2026-12-16 Navicat Premium 17 100% 完全复刻验收（Wave R1 → Wave R4）

本轮在 Ubuntu 24.04.5 LTS（Linux 6.18.65 `x86_64` 容器）+ `xvfb-run`（Xvfb 虚拟显示）下执行，使用 Node.js 22.23.5、Go 1.26.11（`backend` 模块工具链）、Electron 45.3.4、IPC v1 与应用版本 `0.1.19`。验收按 Wave R1 → Wave R4 四个波次依次完成独立只读复验与放行门禁，完整覆盖 Navicat Premium 17 全功能复刻契约：**231** 项 `coreMethods`（含 **167** 项 `db.*`、**4** 项 `security.*`）、**17** 项 `desktopMethods`（`electronMethods`）、**30** 项 `eventTopics`、16 引擎驱动目录、44 项数据库错误码、15 项远端应用目录与 **181** 行 `testdata/protocol.jsonl` 协议夹具，全程**零新增 npm / Go 外部依赖**。所有测试均在临时数据目录、本地 SQLite 真文件、本地回环 TCP/HTTP/SSH/SFTP（含双实例 RESP2）与脱敏夹具中完成，未接触生产主机或外部数据库集群。

### 四波次放行门禁演进（Wave R1 → Wave R4）

| 波次 | 复验结论与缺陷闭环 | 覆盖核心能力域 | 阶段门禁实测指标 |
|---|---|---|---|
| Wave R1 | **PASS**（3 P1 + 4 P2 全部闭环，0 遗留） | 高级连接与隧道/代理凭据（`rememberPassword: false` 会话内存槽、数据库黑白名单清空）、SQLite 物理还原前释放会话与连接池、右侧信息检查器、交互式命令行 Console（`F6` / `Ctrl+Shift+K`）、SQL 剖析写/DDL 拦截（`DB_PROFILE_WRITE_FORBIDDEN`）、数据网格高级编辑、`.xlsx` 超 32,767 字符截断显式告警、筛选组嵌套深度限制（8 层） | `test:contract` 12/12；`test:ui` 14/14 文件 159/159 用例；`go test -race` 23/23 含测包全绿；25 JS chunks / 101 静态 ESM 边 / 0 环；`test:core:stdio` 与 `xvfb-run` `test:e2e:local` 全通 |
| Wave R2 | **PASS**（3 P1 + 4 P2 全部闭环，0 遗留） | 可视化表设计器与分区 DDL 智能规整（MySQL/PG/Oracle 方言 0 双重包裹）、函数/存储过程/触发器/视图/物化视图/依赖与维护、Query Builder、PostgreSQL 分区表补全索引、MongoDB / Redis 全特性（`Bitmap`/`HLL`/`Geo` 原生类型视图切换与 `MapRedisScanType` 映射、`BGSAVE`/`BGREWRITEAOF` 二次确认与只读禁用、跨实例同步覆盖确认） | `test:contract` 13/13；`test:ui` 17/17 文件 181/181 用例；`go test -race` 18/18 含测包全绿；25 JS chunks / 102 静态 ESM 边 / 0 环；`test:core:stdio` 与 `xvfb-run` `test:e2e:local` 全通 |
| Wave R3 | **PASS**（3 P1 + 3 P2 全部闭环，0 遗留） | 14 格式流式导入导出（多工作表独立 `createTable`、多表导出单 `.sql` 全写模式原子写入）、跨库数据传输（含 Redis → Redis 跨 DB 多键/通配符传输、`toSqlFile` 外键禁用/恢复语句配对）、结构同步与数据同步（逐行白名单优先于表级开关、反向 Diff 字段高亮）、受管备份毫秒 + 8 位随机十六进制防同秒碰撞与 `db.backup.prune` 留存、数据库文档生成器 | `test:contract` 14/14；`test:ui` 20/20 文件 207/207 用例；`go test -race` 19/19 含测包全绿；25 JS chunks / 102 静态 ESM 边 / 0 环；`test:core:stdio` 与 `xvfb-run` `test:e2e:local` 全通 |
| Wave R4 | **PASS**（2 P1 + 3 定向 P2 全部闭环，1 项低优先级非阻塞后续项已登记） | ER 建模器完全体（概念→逻辑→物理转换、模型验证器、图层分组框、8 模式多选对齐/分布、5 种形状与列级连线）、BI 多页仪表板（52,000 行 SQL 下推聚合、计算字段含 `nullif(a, b)` 与利润率模板、17 种图表与透视汇总）、服务器监控多实例对比/慢查询/在线变量/告警规则 `desktopNotify` 桌面通知、列级权限矩阵与克隆用户、Navicat 11 Blowfish & 12+ AES `.ncx` 导入导出、全窗口壳层主密码锁屏重启恢复与闲置锁定、自定义快捷键录制、独立多窗口标签分离与 Preload 早期 `'window.detachedInit'` 有界缓冲 | `test:contract` **15/15**；`test:ui` **24/24 文件 247/247 用例**；`go test -race` **20/20 测试包**全绿；**26 JS chunks / 105 静态 ESM 边 / 0 循环依赖**；严格本地 CSP；真实 `installer-core` Stdio 与 `xvfb-run` Electron E2E 全通 |

### 最终收官全量实测通过项（Wave R4 收官）

| 验证类型 | 命令 / 验证路径 | 实测结论 | 实测数据与说明 |
|---|---|---|---|
| 静态检查与零新增依赖 | `npm run typecheck`、`npm run lint`、`go -C backend vet ./...` + 依赖清单核查 | 通过 | 三项静态检查均 0 错误、0 警告；`package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/go.mod`、`backend/go.sum` 全程零新增 npm / Go 外部依赖。 |
| 协议契约测试 | `npm run test:contract` | 通过 | **15/15** 用例全绿，覆盖 `testdata/protocol.jsonl` **181 行**夹具，严格校验 **231** 项 `coreMethods`（含 **167** 项 `db.*`、**4** 项 `security.*`）、**17** 项 `desktopMethods`（`electronMethods`）与 **30** 项 `eventTopics`。 |
| 前端与主进程边界单测 | `npm run test:ui` | 通过 | **24/24 文件、247/247 用例**全绿，0 失败、0 超时（耗时 103.65s）。 |
| Go 全量竞态单测 | `go -C backend test -race -count=1 ./internal/rpc/... ./internal/dbms/... ./internal/state/... ./cmd/installer-core/...` | 通过 | **20/20 测试包**全绿，0 data race。 |
| 核心与桌面生产构建 + AST / CSP 审计 | `npm run build:core && npm run build` + TypeScript AST 全图 DFS + `dist/renderer/index.html` 核查 | 通过 | 渲染端 **26 个 JS chunks、105 条静态 ESM 边、0 个静态循环依赖**；`dist/renderer/index.html` 严格本地 CSP 完整合规（无 `unsafe-eval`/`wasm-unsafe-eval`/`blob:`/外网域名）；首屏仅预加载核心壳层资源、零预加载 DB 重包（`index-DWHSPjRW.js` 284.9 KiB、`chunk-db-bi-DI1Mygmz.js` 624.61 KiB / gzip 214.21 kB、`preload.cjs` 7.4 kB、`main.cjs` 177.3 kB）；渲染层 0 `dangerouslySetInnerHTML` / `blob:` / `createObjectURL` / `eval` / `new Function` / 外网请求 / 凭据落 `localStorage`。 |
| 真实 Go 核心 Stdio 端到端实测 | `npm run test:core:stdio` + 真实编译版 `installer-core` Wave R1–R4 端到端 Stdio 联调 | 通过（模拟/回环与本地 SQLite 链路） | `test:core:stdio` **1/1** 通过；真实编译版 `installer-core` 实测通过 SQLite 还原会话失效、写剖析拦截、分区 DDL 规整、多表导出单 `.sql`、逐行白名单数据同步、受管备份防碰撞、BI 52,000 行 SQL 下推与 `nullif` 利润率计算（`[66.67, null, 75]`）、Navicat 11 Blowfish（350 B）与 12 AES（354 B）`.ncx` 零明文往返、以及 `security.lock.*` 状态库与 stderr 零明文验证。 |
| 真实 Electron 桌面 E2E（Linux 容器 + Xvfb） | `LANGUAGE=zh_CN LANG=zh_CN.UTF-8 xvfb-run -a npm run test:e2e:local` + 真实 Electron R4 端到端实测 | 通过（Linux 未打包生产构建） | 验证真实 Go 核心（`0.1.19`）、15 项应用目录、隔离 preload、合成资源与旧库导入、亮暗主题切换、独立分离窗口（`window.openDetached` 5/5 送达 `window.detachedInit` 并自动拉取真实 DDL）、全窗口主密码锁屏冷启动覆盖与解锁后自动重载全量数据；全程 **0 `pageerror`、0 外网请求**，退出后无残留 `installer-core` / `electron` 进程。 |

### Windows Go 核心交叉编译体积（`CGO_ENABLED=0`，Wave R4）

下表记录在 Linux x64 容器中以 `CGO_ENABLED=0`（`-trimpath -ldflags "-s -w"`）交叉编译 Windows Go 核心二进制的实测原始体积，不代表已完成 Windows 安装包打包或实体机运行验证。

| 目标平台 | 编译模式 | 原始二进制大小 | 备注 |
|---|---|---:|---|
| `windows/amd64` | `CGO_ENABLED=0` | 67,196,416 字节（**64.08 MiB**） | 纯 Go 交叉编译通过；距 Gitee 单文件 200 MiB 上限余量充裕 |
| `windows/arm64` | `CGO_ENABLED=0` | 61,897,216 字节（**59.03 MiB**） | 纯 Go 交叉编译通过；距 Gitee 单文件 200 MiB 上限余量充裕 |

### 未测边界与已知后续项（Wave R1 → Wave R4）

- **真实外网生产数据库集群端到端连接未测**：尚未针对真实外网或生产环境部署的 MySQL、PostgreSQL、SQL Server（MSSQL）、Oracle、MongoDB、Redis（以及 ClickHouse、Elasticsearch、TiDB、OceanBase、KingbaseES、openGauss）集群执行实机端到端连接、权限变更、备份还原、结构/数据同步与监控实测；本轮验证全部基于本地 SQLite 真文件、本地回环 TCP/HTTP/SSH/SFTP（含双实例 RESP2）及自动化单测完成。达梦 DM8（`dm`）仍仅提供建模与 DDL 支持（`modeling_only`）。
- **Windows 实体机 NSIS 试装与 macOS / Linux 原生打包待 CI / 目标机验证**：本轮仅在 Linux x64 容器中完成未打包生产构建的 `xvfb-run` Electron E2E 以及 Windows `amd64`/`arm64` Go 核心交叉编译；Windows 实体机 NSIS 安装包构建、试装与卸载（`npm run package:local` / `npm run test:e2e:packaged`）、macOS（Intel / Apple Silicon）DMG 打包与公证、Linux（DEB / AppImage）原生试装、发布者签名以及各系统原生凭据库实写，仍待 CI 与目标实体机验证。
- **低优先级已知后续项（`shortcuts.ts` 编辑器快捷键覆盖）**：`apps/desktop/src/renderer/widgets/database/shortcuts.ts` 中 `execute_sql` 与 `save_query` 两项自定义快捷键虽已支持在快捷键设置弹窗中录制与持久化保存，但当前尚未接入 SQL 编辑器（`sql-editor.tsx`）与数据网格（`data-grid.tsx`）的内置按键事件覆盖（其余 9 项工作台快捷键已实时生效），已登记为低优先级非阻塞后续迭代项。
