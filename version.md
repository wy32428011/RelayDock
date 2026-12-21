# 版本记录（Version History）

本文件记录 **RelayDock（远程安装应用升级版）** 的版本演进与重要变更。

---

## v0.1.26（2026-12-21）

### 变更内容：修复镜像打包 Dockerfile COPY 语法错误导致 BuildKit 构建失败

1. **统一修复 7 处混用 JSON 数组与外置目标路径的 `COPY` 模板**
   - 在 `backend/internal/imagebuild/template.go` 新增 `writeCopyJSON`，将 `java-jar`、`java-war`、`go-binary`、`node-backend` 单文件、`python-backend` 依赖文件、`python-backend` 单文件与 `frontend-static` 单文件全部改为标准 Dockerfile JSON 数组形式 `COPY ["<src>","<dst>"]`（并对根目录 `workDir` 做尾斜杠规范化），解决 BuildKit 回退为 Shell 解析后将 `["..."]` 当作 glob 字符类并触发 `failed to match includepatterns: syntax error in pattern` 的问题。
2. **新增 `COPY` 源文件名特殊字符 glob 转义**
   - 在 `backend/internal/imagebuild/template.go` 新增 `escapeCopyGlob`，仅对字面源路径中的 `*`、`?`、`[`、`]`、`\` 进行反斜杠转义（普通文件名保持原样），避免文件名包含方括号或通配符时再次触发 BuildKit 匹配错误。
3. **补齐单测与回归校验**
   - 在 `backend/internal/imagebuild/imagebuild_test.go` 更新 `server.js` 与 `landing.html` 单文件模板断言，新增 `TestRenderDockerfileCopyJSONForm` 覆盖全部 7 种 `COPY` 场景（含连字符、空格及方括号 `my app [v2-1].jar`）并用 `json.Unmarshal` 与 `path.Match` 校验。
   - 在 `apps/desktop/src/renderer/widgets/image-workspace.test.tsx` 同步修正 `samplePreview.dockerfile` 的 `COPY` 格式。
4. **同步升级版本号为 `0.1.26`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 中的版本号为 `0.1.26`，并在 `version.md` 记录本次变更。

---

## v0.1.25（2026-12-21）

### 变更内容：镜像打包支持按应用文件从 Docker Hub 选择运行与构建基础镜像

1. **新增跨进程 Docker Hub 基础镜像检索与标签查询契约**
   - 在 `packages/protocol/index.ts` 新增 `image.hub.search` / `image.hub.tags` 方法及 `ImageHub*` 类型，`ImageSourceInspection` 增加 `recommendedBaseImages`。
   - 在 `apps/desktop/src/main/`（`validation.ts`、`faults.ts`、`dialogs.ts`）补齐参数校验、敏感凭据隔离、`IMAGE_HUB_UNAVAILABLE` / `IMAGE_HUB_INVALID_REPO` 中文错误映射及 `.js`/`.mjs`/`.cjs`/`.html`/`.htm` 单文件选择器过滤，并同步更新 `testdata/protocol.jsonl`、`tests/protocol.test.mjs`、`apps/desktop/src/main/boundary.test.ts` 与 `backend/internal/rpc/rpc_test.go`。
2. **升级 Go 核心应用文件识别、Docker Hub 查询与单文件构建模板**
   - 新增 `backend/internal/imagebuild/hub.go`，实现按应用类型与检测运行时推荐基础镜像目录、代理复用与密码脱敏、15s 超时/2 MiB 响应上限与重定向守卫、无凭据 key 2 分钟内存 TTL 缓存、忽略 `unknown` BuildKit attestation、严格匹配 `linux/{targetArch}`（ARM64 绝不回退 amd64）、按 rune 安全截断的中文告警及断网/429 降级回退；在 `types.go`、`service.go` 接通 `image.hub.search` 与 `image.hub.tags`。
   - 在 `backend/internal/imagebuild/detect.go` 增强 JAR/WAR `.class` 魔数 JDK 版本回退识别、`jakarta.servlet`/`jakarta.ee` Tomcat `10.1` 检测、ELF `PT_INTERP` glibc/musl 区分（glibc 默认推荐 `debian:bookworm-slim`）、Node/Python 项目版本识别及 `.js`/`.mjs`/`.cjs`/`.html`/`.htm` 单文件识别，并统一填充 `RecommendedBaseImages`。
   - 在 `backend/internal/imagebuild/template.go` 与 `context.go` 完善单文件 `node-backend` 单阶段 Dockerfile 模板及单文件 `frontend-static` 的 `index.html` + `.relaydock.nginx.conf` 上下文打包，并补充 `hub_test.go`、`imagebuild_test.go` 与 `tests/core-stdio.test.mjs` 用例。
3. **升级镜像打包工作台基础镜像选择体验**
   - 新增 `apps/desktop/src/renderer/widgets/docker-hub-picker.tsx`，在 `image-meta.ts`、`image-spec-form.tsx` 与 `widgets.css` 实现运行/构建双角色「从 Docker Hub 选择」原生 `<dialog>` 弹窗、适配当前应用的推荐镜像快捷选项、目标架构兼容筛选与禁选护栏、离线降级告警与重试、代理安全透传，保留手填私有仓库能力，并在确认弹窗增加「运行基础镜像」核对行；同步补齐 `image-workspace.test.tsx` 单测。
4. **同步升级版本号为 `0.1.25`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 中的版本号为 `0.1.25`，并在 `version.md` 记录本次变更。

---

## v0.1.24（2026-12-18）

### 变更内容：修复数据库新建查询编辑器光标不可见与自动补全提示框配色问题

1. **修复 SQL 查询编辑器输入光标不可见问题**
   - 在 `apps/desktop/src/renderer/widgets/database/sql-editor.tsx` 的 `editorBaseTheme` 中为 CodeMirror 6 `drawSelection()` 渲染的 `.cm-cursor` 与 `.cm-dropCursor` 显式配置主题强调色（`var(--accent)`）与 `2px` 宽度的左边框，覆盖默认浅色基础主题的黑色光标样式，解决深色背景下输入时看不到光标的问题，并同时适配暗/亮双色主题。
2. **修复自动补全提示框、诊断悬浮提示与搜索面板文字和底色对比度不足问题**
   - 在 `editorBaseTheme` 中统一使用语义 CSS 变量（`var(--surface)`、`var(--surface-raised)`、`var(--text)`、`var(--muted)`、`var(--accent)`、`var(--line-control)`、`var(--divider)`）覆盖 `.cm-tooltip`、`.cm-tooltip-autocomplete` 候选列表、选中态 `li[aria-selected]`、匹配高亮 `.cm-completionMatchedText`、详情 `.cm-completionDetail`、文档浮窗 `.cm-completionInfo` 及 `.cm-panels` 搜索栏样式，解决深色模式下补全提示框白底浅字看不清的问题。
3. **同步升级版本号为 `0.1.24`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 中的版本号为 `0.1.24`，并在 `version.md` 记录本次变更。

---

## v0.1.23（2026-12-17）

### 变更内容：「彩釉控制台」UI 视觉与动效全面升级及右键菜单超长滚动支持

1. **新增统一的多色立体图标库，告别单调黑白线框**
   - 新增 `apps/desktop/src/renderer/icons.tsx`，提供 `JewelBadge`、`NavJewelIcon`、`OsJewelIcon`、`AppJewelIcon`、`DbEngineJewelIcon` 与 `DbObjectKindBadge`。
   - 为顶栏品牌徽标、功能模式（主机工作台 / 终端 / 数据库）、工作区子导航（工作区 / 远端文件 / 脚本库 / 自定义部署）、全局工具（镜像打包 / 离线资源 / 任务历史 / 设置）、主机库操作系统标识（Windows / Ubuntu / Debian / CentOS 等）以及应用目录全部中间件组件（MySQL / MariaDB / PostgreSQL / Redis / MongoDB / Elasticsearch / Nginx / Docker / RabbitMQ / Mosquitto / Consul / Traefik / JDK）赋予专属多色渐变徽章与光晕。
2. **升级全局暗/亮双色主题色盘与克制交互动效**
   - 在 `apps/desktop/src/renderer/base.css` 升级深海曜夜与陶瓷清白双色语义令牌，新增图标悬停弹性微浮与釉面扫光（`rd-sheen`）、主机路由单 SSH 隧道流光粒子动效（信任态青紫翠流光 / 待核对态琥珀警示流光）、连接状态呼吸脉冲光环（`rd-pulse-ring`）、活跃任务流光进度条（`rd-shimmer-bar`）及渐变主按钮动效，并完整兼容 `prefers-reduced-motion` 无障碍降级。
   - 在 `App.tsx`、`hosts.tsx`、`overview.tsx` 与 `tasks.tsx` 全面接入新图标与动效组件。
3. **升级数据库工作台彩色视觉与全应用超长右键菜单滚动支持**
   - 在 `apps/desktop/src/renderer/widgets/database/`（`explorer.tsx`、`index.tsx`、`database.css`）接入多引擎立体图标、彩色对象类型徽章（表 / 视图 / 函数 / 过程 / 集合 / 事件）、顶部工具栏语义配色、活跃标签渐变顶条与在线脉冲指示灯。
   - 在 `database.css`、`widgets.css`、`explorer.tsx`、`data-grid.tsx` 与 `database/index.tsx` 为数据库对象树、数据网格、标签页以及终端与远端文件管理器的所有右键菜单增加视口高度自适应限制（`max-height: calc(100dvh - 16px)` 与动态 `maxHeight` 钳制）及纵向滚动条（`overflow-y: auto`、`overscroll-behavior: contain`），并将嵌套子菜单调整为防裁切可滚动结构，避免菜单项过多时超出屏幕无法点击。
4. **同步升级版本号为 `0.1.23`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 中的版本号为 `0.1.23`，并在 `version.md` 记录本次变更。

---

## v0.1.22（2026-12-17）

### 变更内容：数据库右键菜单增强与 Navicat `.nb3` 备份还原、终端右侧文件夹递归下载及 Windows 测试修复

1. **增强数据库连接与对象树右键菜单，新增新建数据库与文件夹整理弹窗**
   - 在 `apps/desktop/src/renderer/widgets/database/explorer.tsx` 重构连接节点右键菜单顺序与功能：`关闭连接` / `打开连接`、`新建查询`、`新建数据库…`、`编辑连接…`、`颜色 >`（7 种预设色标与恢复默认环境色标，即时更新连接图标与侧边色条）、`移动到文件夹…`、`开启只读保护锁 (防误写)` / `关闭只读保护锁`、`复制连接`、`刷新`、`服务器监控`、`用户与权限管理`（Redis 显示 `Redis ACL 管理`）、`还原备份 (含 Navicat .nb3)…`、`备份与还原…`、`工具与同步 >`、`生成数据库文档`、`运维联动 >` 及 `删除连接`；同步补齐数据库节点、文件夹分组行与备份目录右键菜单，并增加视口边界自动防裁切。
   - 在 `apps/desktop/src/renderer/widgets/database/modals.tsx` 新增 `CreateDatabaseModal`（支持 MySQL/MariaDB/TiDB/OceanBase-MySQL 字符集与排序规则、PostgreSQL/Kingbase/openGauss 编码与 `LC_COLLATE`、MSSQL 排序规则及 ClickHouse `IF NOT EXISTS`，实时预览 `CREATE DATABASE` DDL 并受只读锁保护）与 `MoveToFolderModal`（支持移至根目录/指定文件夹及内联新建文件夹），在 `index.tsx` 接通对应状态与刷新逻辑。
   - 修复 `backend/internal/dbms/handlers.go` 无活跃会话执行 `create_database` 时误连尚未创建库名的问题，并在 `backend/internal/dbms/driver/ddl.go` 增加字符集/排序规则标识符安全校验及 ClickHouse `IF NOT EXISTS` 支持。
2. **新增 Navicat `.nb3` 备份文件解析、流式还原与 SQL 提取（纯 Go 实现，零新增依赖）**
   - 新增 `backend/internal/dbms/jobs/navicat_nb3.go`，支持 Navicat 12–18 `.nb3` POSIX tar 归档检测、SHA-1 逐片完整性校验与流式还原，覆盖 MySQL/MariaDB/TiDB/OceanBase-MySQL、PostgreSQL/Kingbase/openGauss 与 SQLite，按依赖拓扑序执行护栏设置、可选逆序 `DROP`、结构 DDL、字符串感知批量多行 `INSERT`、索引/主键/自增、外键、序列校正及视图/触发器/事件，并支持 `extract_sql` 提取标准 SQL 文件。
   - 准确识别并安全拦截加密 `.nb3`（`DB_BACKUP_ENCRYPTED`）、校验和损坏（`DB_BACKUP_CORRUPTED`）、跨引擎不兼容（`DB_BACKUP_ENGINE_MISMATCH`）、格式损坏（`DB_BACKUP_INVALID`）与旧版 Navicat 11 `.psc/.psb`（`DB_BACKUP_LEGACY_PSC`），报错日志经 `sqlutil.RedactSQL` 脱敏；同步接入 `executeRestore`、`executeRunSQLFile`、`Validate` 与 `db.backup.inspectFile` RPC。
   - 在 `packages/protocol/index.ts`、`apps/desktop/src/main/`（`dialogs.ts`、`file-grants.ts`、`validation.ts`、`faults.ts`）、`BackupRestoreModal` 与 `SqlJobModal` 补齐协议契约、`.nb3` 选择器过滤、非消耗令牌复用、中文无泄露错误映射及按对象勾选还原交互。
3. **终端右侧文件管理新增文件夹右键与快捷下载功能**
   - 在 `packages/protocol/index.ts`、`testdata/protocol.jsonl`、`tests/protocol.test.mjs` 与 `backend/internal/rpc/rpc_test.go` 扩展 `files.download` 与 `downloadDirectory` 契约及共用正反例夹具。
   - 在 `backend/internal/remote/`（`files.go`、`transfer.go`、`transfer_remote.go`、`sftp.go`）实现 SFTP 递归文件夹下载与 `os.Root` / 符号链接 / 命名冲突 / 条目上限防护，在 `apps/desktop/src/main/` 与 `terminal-files.tsx` 补齐目录授权、错误映射与「确认下载文件夹」弹窗；并修复 `files_test.go` 在 Windows 路径分隔符下的 `validLocalLeaf` 断言。
4. **同步版本号为 `0.1.22`**
   - 统一保持 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.22`，并在 `version.md` 合并记录本版本全部变更。

---

## v0.1.21（2026-12-16）

### 变更内容：修复数据库工作台打开表报错 `DB_QUERY_FAILED`（并发连接冲突、多库会话错配、跨引擎内省与分页加固及脱敏诊断透出）

1. **修复打开表时的单连接并发碰撞与未关闭游标冲突**
   - 在 `backend/internal/dbms/session/manager.go` 为 `PinnedSession` 增加支持上下文取消的 `LockOp` / `UnlockOp` 串行操作锁与 `IsBusy` 忙态检查，并在 `service.go`、`handlers.go`、`console.go`、`routine.go`、`query_exec.go` 统一保护独占连接调用；执行 `db.data.*` 操作前主动清理同一会话上的残留查询游标。
   - 在 `backend/internal/dbms/handlers.go`（`resolveMetaTargetWithContext`）将 `db.meta.*` 元数据请求路由至并发 `MetaPool`，避免与 `db.data.browse` 争抢同一 `PinnedConn`；同时在 `backend/internal/dbms/driver/data_sql.go`（`BrowseTable` / `LookupFK`）中改为读完主结果集后立即显式关闭流，再执行 `SELECT COUNT(*)`。
   - 在前端 `apps/desktop/src/renderer/widgets/database/`（`index.tsx`、`data-grid.tsx`、`info-inspector.tsx`、`modals.tsx`、`explorer.tsx`）移除元数据查询对 `sessionId` 的强绑定，并屏蔽双击表格时的重复元数据内省请求。
2. **修复多数据库切换时的连接池与会话错配**
   - 将后端 `PoolManager` 缓存键升级为 `(connectionID, database)`（单连接最多缓存 8 个库并按 LRU 回收，`Evict` 统一回收该连接全部库池），并修复 `connections.go` 部分保存时保留未传入的 HTTP 隧道配置项。
   - 在 `BrowseTable` / `LookupFK` 针对 PostgreSQL / Kingbase / openGauss / MSSQL / ClickHouse 增加跨库自动 `UseDatabase` 切换；前端 `ensureSession` 与 `openTableTab` 改为按 `(connectionId, database)` 精准复用或开启对应库会话，避免打开非默认库表时落到默认库导致对象不存在。
3. **加固多引擎元数据内省、分页 SQL 与受限权限降级**
   - 修复 PostgreSQL `InspectObject` 中 `array_position(ix.indkey, a.attnum)` 的 `int2vector` 兼容问题，改为 `JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY`；并将 `pg_relation_size` / `pg_indexes_size` 拆分出主查询仅对常规表/物化视图/TOAST 表尽力读取。
   - 加固 MySQL / MariaDB / TiDB / OceanBase（空值 `COALESCE`、空默认库 `DATABASE()` 兜底）、MSSQL（跨库 `[db].sys.*` 前缀限定）、Oracle 与 SQLite 的元数据结果集关闭与空值处理。
   - 将非 MSSQL/Oracle 分页改为安全整型字面量 `LIMIT %d OFFSET %d` 以规避代理/旧版 MySQL 预处理协议兼容问题，补充 Oracle 11g `ORA-00933` 自动降级 `ROWNUM` 分页及元数据目录受限时的只读 `SELECT *` 降级浏览。
4. **Electron 主进程透出脱敏后的真实数据库诊断原因并补齐回归测试**
   - 在 `apps/desktop/src/main/faults.ts` 新增严格白名单校验的 `safeDbDiagnosticMessage`，对 `DB_QUERY_FAILED` / `DB_NOT_FOUND` 在剥离凭据、本地路径并拦截 Go 堆栈后向界面展示具体数据库错误信息，并补齐各驱动兜底错误前缀。
   - 新增并发单飞压测、多库连接池隔离、跨引擎分页/内省及主进程脱敏边界回归测试（`table_open_concurrency_test.go`、`table_open_fix_test.go`、`pool_lock_test.go`、`boundary.test.ts`、`database-r1-grid.test.tsx`、`database-r1-shell.test.tsx`）。
5. **同步升级版本号至 `0.1.21`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.21`，并在 `version.md` 记录本次变更。

---

## v0.1.20（2026-12-16）

### 变更内容：完整复刻 Navicat Premium 17 全功能（Wave R1–R4：底座与经典工作台、对象全生命周期与画布查询、高速导入导出与双向行级同步、ER/BI/监控/安全锁屏与多窗口）

1. **Wave R1：底座连接治理与经典数据库工作台升级**
   - 在 `backend/internal/dbms/netx/`（`http_tunnel.go`、`proxy.go`、`tls.go`、`dialer.go`）、`connections.go`、`presets.go` 与 `apps/desktop/src/renderer/widgets/database/connection-modal.tsx`、`utils.ts` 补齐 HTTP 隧道、单连接代理凭据策略（`rememberPassword: false` 写入会话内存槽且支持清空数据库黑白名单 `options: {}`）与连接预设。
   - 在 `backend/internal/dbms/console.go`、`query_exec.go`、`sqlutil/linter.go`、`driver/data_sql.go` 与 `console-pane.tsx`、`info-inspector.tsx`、`data-grid.tsx`、`data-grid-editors.tsx`、`sql-editor.tsx` 新增右侧信息检查器、交互式命令行 Console（`F6` / `Ctrl+Shift+K`）、SQL 剖析写/DDL 拦截（`DB_PROFILE_WRITE_FORBIDDEN`）与静态 SQL Linter、数据网格高级编辑器与 8 层嵌套筛选组护栏；修复 SQLite 物理还原前会话释放与 `.xlsx` 超 32,767 字符截断显式告警（`succeeded_with_warning`）。
2. **Wave R2：对象全生命周期设计器、可视化查询画布与 NoSQL 全特性**
   - 在 `backend/internal/dbms/driver/`（`ddl_r2.go`、`introspect_r2.go`、`maintain_deps.go`、`postgres.go`）、`routine.go` 与 `designer.tsx`、`routine-runner-modal.tsx`、`query-builder.tsx` 补齐可视化表设计器与 MySQL/PostgreSQL/Oracle 分区 DDL 智能规整（零双重包裹）、函数/存储过程/触发器/视图/物化视图/依赖分析与表维护、可视化 Query Builder 以及 PostgreSQL 分区表自动补全索引。
   - 在 `backend/internal/dbms/driver/`（`mongo_r2.go`、`redis_r2.go`、`redis.go`）与 `mongo-pane.tsx`、`redis-pane.tsx` 完善 MongoDB 与 Redis 全特性：支持 Redis `Bitmap`/`HLL`/`Geo` 原生类型视图切换与 `MapRedisScanType` 映射、`BGSAVE`/`BGREWRITEAOF` 二次确认与只读模式禁用，以及跨实例同步覆盖确认。
3. **Wave R3：14 格式高速导入导出、双向行级同步、受管备份与数据库文档生成**
   - 在 `backend/internal/dbms/ioengine/`（`formats_r3.go`、`inspect.go`、`reader.go`、`writer.go`）、`jobs/`（`bulk_writer.go`、`exec_import.go`、`exec_export.go`、`exec_nosql_io.go`）与 `import-export-wizard.tsx` 扩展至 14 格式流式导入导出，支持多工作表独立 `createTable` 策略与多表导出单 `.sql` 全写模式原子写入。
   - 在 `backend/internal/dbms/jobs/`（`exec_transfer.go`、`exec_data_sync.go`、`exec_schema_sync.go`、`backup_prune.go`、`exec_backup.go`）、`syncengine/`、`docgen/` 与 `sync-transfer.tsx`、`doc-generator-modal.tsx` 补齐跨库数据传输（含 Redis → Redis 跨 DB 多键/通配符传输、`toSqlFile` 外键禁用/恢复语句配对）、双向结构与行级数据同步（逐行白名单优先于表级开关、反向 Diff 字段高亮）、受管备份防同秒碰撞（毫秒 + 8 位随机十六进制）与 `db.backup.prune` 留存策略，以及 HTML/Markdown/DOCX/XLSX 数据库文档生成器。
4. **Wave R4：ER 建模完全体、BI 多页仪表板、监控告警、列级权限、安全锁屏与独立多窗口**
   - 在 `backend/internal/dbms/modeler/`（`convert.go`、`validate.go`、`types.go`）、`bi/`（`pushdown.go`、`calc.go`、`query.go`、`service.go`）与 `modeler.tsx`、`bi-dashboard.tsx` 补齐 ER 建模概念→逻辑→物理转换、模型验证器、图层分组框、8 模式多选对齐/分布、5 种形状与列级连线，以及 BI 多页仪表板（支持 52,000 行 SQL 下推聚合、计算字段含 `nullif(a, b)` 与利润率模板、17 种图表与透视汇总）。
   - 在 `backend/internal/dbms/monitor/`（`alerts.go`、`slow_queries.go`、`variables_set.go`）、`admin/clone.go`、`workspace/navicat11.go`、`security_lock.go`、`state/db_r4_store.go` 与 `monitor.tsx`、`user-admin.tsx`、`workspace-sync.tsx`、`security-lock-modal.tsx`、`shortcuts.ts`、`App.tsx` 补齐服务器监控多实例对比/慢查询/在线变量/告警规则 `desktopNotify` 桌面通知、列级权限矩阵与克隆用户、Navicat 11 Blowfish & 12+ AES `.ncx` 导入导出、全窗口壳层主密码锁屏重启恢复与全应用闲置锁定、自定义快捷键录制，以及独立多窗口标签分离（含 Preload 早期 `'window.detachedInit'` 有界缓冲与冷启动 DDL 自动拉取）。
5. **跨进程协议契约扩展、安全边界加固与全量验收记录**
   - 同步更新 `packages/protocol/index.ts`、`testdata/protocol.jsonl`（181 行夹具）、`tests/protocol.test.mjs`、`backend/internal/rpc/rpc_test.go` 与 Electron 主进程边界校验/文件授权/原生菜单/独立窗口生命周期（`apps/desktop/src/main/`、`preload/index.ts`），扩展至 231 项 `coreMethods`（含 167 项 `db.*`、4 项 `security.*`）、17 项 `desktopMethods` 与 30 项 `eventTopics`，全程零新增 npm/Go 外部依赖。
   - 在 `docs/VERIFICATION.md` 补充 Wave R1 → Wave R4 四波次全量验收实测数据、Windows `CGO_ENABLED=0` 交叉编译核心体积与未测边界说明。
6. **同步升级版本号至 `0.1.20`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.20`，并在 `version.md` 记录本次变更。

---

## v0.1.19（2026-12-16）

### 变更内容：「数据库」工作台 Phase 5 收官：开放协同工作区、16 引擎扩展、Elasticsearch 轻量化工作台与 PostgreSQL/MongoDB 远端部署补齐

1. **新增开放协同工作台（替代 Navicat Cloud）与多通道端到端加密同步**
   - 在 `backend/internal/dbms/workspace/`、`backend/internal/state/db_phase5_store.go` 与 `apps/desktop/src/renderer/widgets/database/workspace-sync.tsx` 新增 `.rdws` 工作区包导出与导入预演合并：默认零凭据导出，含凭据包采用 `Argon2id + AES-256-GCM` 端到端加密；导入强制剥离本地 SQLite 路径、SSH 私钥路径与外部主机指纹。
   - 支持 Navicat `.ncx` 连接清单导入，并新增 Git 资产目录（经 Electron `FileGrants` 授权且隔离 `dataDir`）、WebDAV 与 S3（纯 Go AWS SigV4）端到端加密同步通道。
2. **扩展 16 引擎驱动目录与国产/分布式数据库协议方言支持**
   - 在 `backend/internal/dbms/driver/`（`catalog.go`、`clickhouse.go`、`dialects_ext.go`）及 SQL 词法、建模、同步类型映射、监控与权限模块扩展至 16 引擎驱动目录：新增纯 Go ClickHouse HTTP(S) 驱动与 Elasticsearch 轻量化控制台，补齐 TiDB、OceanBase（MySQL & Oracle 模式）、人大金仓 KingbaseES、openGauss 协议方言及达梦 DM8 建模/DDL 支持。
3. **新增 Elasticsearch 轻量化工作台并打通主机应用目录一键连库**
   - 在 `backend/internal/dbms/es/` 与 `apps/desktop/src/renderer/widgets/database/es-pane.tsx` 新增 Elasticsearch 轻量化工作台，支持集群健康总览、索引与 Mapping 浏览、DSL 表格化检索以及受控 REST 控制台（含只读保护、`DELETE` 二次确认与防 SSRF 路径校验）。
   - 打通主机应用目录一键连库链路，同步补齐 `packages/protocol/index.ts`、Electron 主进程边界校验/文件授权/对话框与 `testdata/protocol.jsonl` 跨进程协议契约。
4. **应用目录补齐 PostgreSQL 与 MongoDB 远端部署脚本并清理路线图占位**
   - 在 `resources/catalog.json` 与 `resources/scripts/PostgreSQL/`、`resources/scripts/MongoDB/` 补齐 PostgreSQL（16.4 / 15.8）与 MongoDB（7.0.14）远端 Linux 检测、安装与卸载脚本（受管应用总数 13 → 15）。
   - 彻底清除界面与代码中的路线图占位，并更新 `docs/VERIFICATION.md` 验收记录。
5. **同步升级版本号至 `0.1.19`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.19`，并在 `version.md` 记录本次变更。

---

## v0.1.18（2026-12-16）

### 变更内容：新增独立「数据库」工作台（7 大零 CGO 引擎与对象设计、数据网格、SQL 编辑器、同步迁移、ER 建模、BI 仪表板与定时自动化）

1. **新增「数据库」独立保活工作台、三段式顶栏/中文原生菜单与全 7 大纯 Go（零 CGO）引擎**
   - 在 `apps/desktop/src/renderer/App.tsx`、`base.css`、`widgets/database/` 与 Electron 主进程（`desktop.ts`、`menu.ts`、`dialogs.ts`、`lifecycle.ts`）新增「数据库」独立保活工作台与三段式顶栏/中文原生菜单，并补齐 `packages/protocol/`、`validation.ts`、`file-grants.ts`、`faults.ts` 与 `testdata/protocol.jsonl` 全量跨进程协议契约与边界校验。
   - 在 `backend/internal/dbms/` 集成 MySQL/MariaDB、PostgreSQL、SQLite（含远端 SFTP 同步）、Redis（含 Pub/Sub）、SQL Server、Oracle、MongoDB（含聚合管道与 GridFS）全 7 大纯 Go（零 CGO）数据库引擎，以及统一会话管理、SSH 隧道、代理、TLS 与 SQL 脱敏/危检能力（`driver/`、`netx/`、`session/`、`sqlutil/`、`remote/tunnel.go`）。
2. **补齐对象可视化设计、虚拟数据网格、SQL 编辑器、查询构建、导入导出与备份还原**
   - 实现对象可视化设计器（`designer.tsx`）、虚拟数据网格（`data-grid.tsx`，支持 4 视图切换、内联编辑、BLOB 存取与显式事务控制）、CodeMirror 6 SQL 编辑器（`sql-editor.tsx`）、可视化 Query Builder（`query-builder.tsx`）及 Explain 执行计划树。
   - 在 `backend/internal/dbms/ioengine/` 与 `jobs/` 补齐多格式流式导入导出与 Profile 管理（`import-export-wizard.tsx`）、逻辑备份与原地覆盖还原/提取 SQL，以及远端原生 Dump 加速能力。
3. **补齐跨库数据传输、结构/数据同步、数据生成、服务器监控、权限矩阵与全局搜索**
   - 在 `backend/internal/dbms/syncengine/` 与 `datagen/` 补齐跨库数据传输、结构同步（Schema Diff 外键拓扑序）、数据同步（分块哈希 Diff）与外键拓扑数据生成（`sync-transfer.tsx`、`data-gen.tsx`）。
   - 在 `backend/internal/dbms/monitor/`、`admin/`、`search/` 补齐服务器监控（支持直达主机终端与 SFTP 编辑配置）、用户/角色/权限矩阵与 Redis ACL 管理，以及异步全局对象与数据搜索（`monitor.tsx`、`user-admin.tsx`、`global-search.tsx`）。
4. **补齐 ER 数据建模、BI 图表仪表板与自动化批处理/定时调度**
   - 在 `backend/internal/dbms/modeler/`、`modeler.tsx` 与 `diagram-export.ts` 实现基于 `@xyflow/react` 的 ER 数据建模，支持正向/逆向工程与双向同步，以及 SVG/PNG/离屏 PDF 与数据字典导出。
   - 在 `backend/internal/dbms/bi/` 与 `bi-dashboard.tsx` 实现按需 `echarts/core` BI 图表仪表板，支持只读 SQL 守卫、跨图联动与离线 HTML 报告导出。
   - 在 `backend/internal/dbms/automation/` 与 `automation.tsx` 实现自动化批处理与 Cron 定时调度，支持告警密钥托管 `go-keyring` 以及远端 Linux `systemd timer`/`cron` 预览与下发。
5. **升级 `state.db v1→v2` 自动迁移、凭据保护与主机/已装数据库联动，并同步升级版本号至 `0.1.18`**
   - 升级 `backend/internal/state/` 支持 `state.db v1→v2` 自动备份迁移（`db_schema.go`、`db_store.go`、`db_profiles_store.go`、`db_phase4_store.go`）、`secret_refs` 凭据防误 GC（`db_secrets.go`）及 `HOST_IN_USE_BY_DB` 主机删前拦截（`hosts.go`）。
   - 联动主机管理、概览、部署与检测证据（`operations/evidence.go`、`resources/scripts/MariaDB/check_status_linux.sh`），支持已装数据库一键复用主机 SSH 隧道直连。
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.18`，并在 `version.md` 记录本次变更。

---

## v0.1.17（2026-12-15）

### 变更内容：修复「镜像打包」经典 graphdriver 宿主下 `unknown scheme oci-layout: not found` 报错并完善 Buildx 能力探测与回退

1. **完善本机与远端 Docker/Buildx 后端存储与 BuildKit 能力探测**
   - 在 `backend/internal/imagebuild/proxy_pull.go` 新增 `parseMajorMinorVersion`、`versionAtLeast`、`parseBuildxBuildKitVersion`（兼容新版 `BuildKit version:` 与 Buildx v0.10 `Buildkit:`，多节点按最保守版本取值）、`parseBuildxHasContainerdSnapshotter`（`org.mobyproject.buildkit.worker.snapshotter`）与 `parseDockerInfoHasContainerdSnapshotter`（`io.containerd.snapshotter.v1`），并统一经 `evaluateDockerCapabilities` 计算 `SupportsOCILayout`、`SupportsDockerExporter` 与 `IsolatedDriver`。
   - 更新 `backend/internal/imagebuild/engine_local.go`（`probeLocalDetail` / `populateLocalProbeMeta`）与 `backend/internal/imagebuild/engine_remote.go`（`remoteDockerProbeScript` / `parseRemoteDockerProbeOutput`），同步采集 `docker info --format '{{json .DriverStatus}}'` 与 `buildx inspect` 的 `Driver`、`Platforms`、`BuildKit version` 及 containerd snapshotter 标签，并对远端 `grep` 管道加固 `|| true` 与 `exit 0` 以兼容 `pipefail` 远端 Shell。
2. **修复经典 graphdriver 宿主 `oci-layout://` 与 `--output type=docker,dest=` 兼容性问题并加固隔离驱动守卫**
   - 在 `Driver: docker` 且未启用 containerd 镜像存储（如 Docker 26.x + `overlay2`）的本机与远端宿主机上，不再向 Buildx 传入受限的 `--build-context <ref>=oci-layout://...`，改为回退至目标架构优先的 `docker load -i` 离线注入并输出准确的存储驱动说明日志；同步补齐 `writeDockerLoadTar` 对仅 digest、`tag@digest` 及同 tag 双架构 `FROM` 的诊断提示。
   - 当宿主机 `BuildxAvailable && !supportsDockerExporter` 时，本机与远端均不再传入 `--output type=docker,dest=`，改为使用 `docker buildx build --load` 后执行 `docker save` 导出并在结束时清理临时镜像（`docker image rm -f`），避免经典 graphdriver 报错失败。
   - 新增独立隔离驱动守卫（`validatePrePullInjectionCapability` / `isolatedDriverOCILayoutError`）：在 `docker-container`、`remote`、`kubernetes` 等隔离驱动且不支持 `oci-layout`（如 BuildKit `< 0.11` 或 Buildx `< 0.10`）时，若存在需预拉取的 `FROM`，直接返回明确可操作的中文 `IMAGE_BASE_PULL_FAILED` 错误，禁止静默回退至宿主机 `docker load`（不影响仅 `FROM scratch` 或纯 `NO_PROXY` 场景）。
3. **修复 Windows 本机构建 `oci-layout://` 盘符冒号与反斜杠解析问题并补齐回归单测**
   - 在 `backend/internal/imagebuild/engine_local.go` 中通过 `filepath.Abs(tmpDir)` 设置 `cmd.Dir = tmpDir` 并以 `formatLocalOCILayoutContextPath` 生成相对斜杠路径 `oci-layout://base-images/oci-0`，彻底避免 Windows 盘符冒号与反斜杠导致 Buildx 解析失败，同时保持 `-f`、构建上下文与导出路径为绝对路径不受工作目录切换影响。
   - 在 `backend/internal/imagebuild/proxy_pull_test.go` 补齐能力矩阵、隔离驱动守卫、本机与远端参数门控、真实 Docker 26.1.4 `overlay2` / Docker 29 containerd / `docker-container` 探测解析以及 Windows 相对路径处理等全套单元测试。
4. **同步升级版本号至 `0.1.17`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.17`，并在 `version.md` 记录本次变更。

---

## v0.1.16（2026-12-15）

### 变更内容：「镜像打包」配置新增网络代理与镜像加速支持，确保受限网络下基础镜像可靠拉取

1. **扩展跨进程镜像打包协议契约、主进程边界校验与错误码映射**
   - 在 `packages/protocol/index.ts` 新增 `ImageProxyMode`（`'none' | 'system' | 'custom'`）与 `ImageBuildProxy`（`mode`、`httpProxy`、`httpsProxy`、`noProxy`），在 `ImageBuildSpec` 中新增可选 `proxy` 与 `registryMirror`（向后兼容历史方案与任务），并仅在 `image.build` 请求顶层新增一次性写只参数 `proxyPassword`（严禁进入 `ImageBuildSpec`、`image.preview`、`image.profile.save` 与持久化存储）。
   - 在 `apps/desktop/src/main/validation.ts` 与 `faults.ts` 补齐代理地址（支持 `http`/`https`/`socks5`/`socks5h` 与可选 `username@`，禁止地址内嵌密码、控制字符与非法路径/端口）、`noProxy` 壳元字符拦截、`registryMirror` 白名单校验及 4 个稳定中文错误码（`IMAGE_PROXY_INVALID`、`IMAGE_PROXY_UNAVAILABLE`、`IMAGE_MIRROR_INVALID`、`IMAGE_BASE_PULL_FAILED`），并更新 `testdata/protocol.jsonl` 与 `apps/desktop/src/main/boundary.test.ts` 正反例边界测试。
2. **Go 核心新增 OCI v2 代理基础镜像预拉取与本机/远端构建期代理注入**
   - 在 `backend/internal/state/settings.go` 新增 `ResolveProxy`，供「复用系统设置代理」模式在 Go 核心内部直接读取全局代理与系统凭据库密码（密码仅驻留内存、不经 IPC）。
   - 新增 `backend/internal/imagebuild/proxy_pull.go`，以纯 Go 标准库实现 OCI Registry v2 经代理预拉取基础镜像（解决 `dockerd` 拉取 `FROM` / 外部 `COPY --from=<image>` 不走 `--build-arg` 的痛点，且不修改宿主机 `daemon.json`）：支持 `http`/`https`/`socks5`/`socks5h`、Bearer 匿名鉴权、`NO_PROXY` 绕过、`--platform=$BUILDPLATFORM`、全量 Blob SHA-256 与目标架构强校验（ARM64 缺件直接报错，绝不回退 amd64）、多跳跨域重定向剥离认证头及阻止 HTTPS→HTTP 降级、代理 407 鉴权失败精准分类与私有仓库 401 优雅回退 Docker 原生凭据链。
   - 更新 `template.go`、`types.go`、`service.go`、`engine_local.go` 与 `engine_remote.go`：支持 `registryMirror` 改写 Docker Hub 官方/默认镜像并在预览实时可见；本机与远端引擎支持通过 Buildx `--build-context <ref>=oci-layout://<dir>` 离线注入（旧版回退目标架构优先的 `docker load` tar，远端支持 SFTP 上传校验与非回环内网代理 SSH 拨号回退）；构建期 `RUN` 代理采用 `cmd.Env` + 键名形式 `--build-arg`（密码绝不进入 `argv` 与远端 `sudo` 命令行），配合任务级多形态脱敏器擦除密码原文、URL 编码及 `Basic` Base64，并补齐 `proxy_pull_test.go`、`imagebuild_test.go`、`store_test.go` 与 `tests/core-stdio.test.mjs` 测试。
3. **升级「镜像打包」工作区网络代理与镜像加速配置体验**
   - 在 `apps/desktop/src/renderer/widgets/image-meta.ts`、`image-spec-form.tsx`、`image-workspace.tsx`、`image-tasks-panel.tsx` 与 `widgets.css` 新增「网络代理与镜像加速」子卡片，支持「不使用代理 / 复用系统设置代理 / 自定义代理」切换、系统代理状态实时回显与手动刷新、可选镜像加速前缀、防抖预览草稿安全清理、切换源码/类型与加载方案自动保留代理配置，以及确认弹窗和任务详情的脱敏摘要与 `pulling`（经代理拉取基础镜像）阶段展示。
   - 一次性代理密码仅存于前端局部状态，提交、切换模式或加载方案即刻清空，并在前端错误展示层同步擦除敏感口令；同步在 `apps/desktop/src/renderer/widgets/image-workspace.test.tsx` 补齐组件交互与凭据隔离测试。
4. **同步升级版本号至 `0.1.16`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.16`，并在 `version.md` 记录本次变更。

---

## v0.1.15（2026-12-15）

### 变更内容：将终端升级为独立功能，支持同时打开多台服务器终端与分屏协作

1. **扩展跨进程终端协议契约与共享测试夹具**
   - 在 `packages/protocol/index.ts` 新增 `terminal.list` 受控核心方法，以及 `TerminalSession`、`TerminalClosedCause`（`'closed' | 'exited' | 'disconnected'`）、`TerminalOutputEventData` 与 `TerminalClosedEventData` 类型定义，并同步补齐 `testdata/protocol.jsonl` 正反例夹具与 `tests/protocol.test.mjs`、`backend/internal/rpc/rpc_test.go`、`tests/core-stdio.test.mjs` 契约和 stdio 测试。
2. **增强 Go 核心并发终端管理、元信息查询与优雅回收**
   - 在 `backend/internal/remote/service.go` 与 `terminal.go` 将并发终端会话上限从 12 提升至 24（`maxTerminals = 24`），记录会话元信息（`sessionId`、`hostId`、`rows`、`cols`、`createdAt`）并实现 `terminal.list` 查询。
   - 修复 `terminal.close` 与后台回收之间的槽位释放竞态，完善 `Service.Close()` 退出时对所有活跃终端与协程的优雅排空，在 `terminal.closed` 事件中补充结构化 `cause` 字段，并新增 `backend/internal/remote/terminal_test.go` 多机并发与并发关闭回归单测。
3. **补齐 Electron 主进程终端生命周期治理与错误码中文化**
   - 在 `apps/desktop/src/main/validation.ts`、`faults.ts` 与 `desktop.ts` 补齐 `terminal.list` 参数校验，完善 `TERMINAL_CLOSED`、`TERMINAL_LIMIT`、`TERMINAL_UNAVAILABLE`、`TRUST_REQUIRED`、`HOST_CONFLICT` 及 `TERMINAL_*` 兜底简体中文错误文案映射。
   - 新增应用退出前活跃终端会话二次确认提醒，以及渲染进程重载或崩溃时自动清理后端孤儿终端会话的守护机制，并在 `apps/desktop/src/main/boundary.test.ts` 补充对应边界测试。
4. **将「终端」升格为顶栏独立多服务器工作区并支持分屏协作**
   - 在 `apps/desktop/src/renderer/App.tsx`、`hosts.tsx`、`overview.tsx`、`base.css`、`widgets/index.tsx`、`widgets/terminal.tsx`、`widgets/terminal-layout.ts` 与 `widgets/widgets.css` 将「终端」升级为顶栏独立顶层功能页并实现全页常驻保活（切换其他功能页或编辑主机配置均不断开已建立的终端会话），在主机列表与概览页保留直达「打开终端」快捷入口。
   - 内置多服务器启动器（支持多选主机一键并发打开多台终端）与视口自适配服务器选择器，支持单屏、左右分屏、上下分屏、四分屏零卸载同屏交互及右侧 SFTP 文件抽屉随当前焦点窗格联动；修复并发 `opening` 阶段输出缓冲防污染问题与亮色主题终端标签/按钮对比度，并补齐 `apps/desktop/src/renderer/widgets/widgets.test.tsx`、`tests/workbench.test.tsx` 与 `tests/desktop-smoke.mjs` 单测和桌面冒烟验证。
5. **同步升级版本号至 `0.1.15`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.15`，并在 `version.md` 记录本次变更。

---

## v0.1.14（2026-12-14）

### 变更内容：修复远程终端复制粘贴失效问题并完善跨平台快捷键与右键菜单

1. **新增 Electron 主进程受控文本剪贴板 IPC 并收窄会话剪贴板权限白名单**
   - 在 `packages/protocol/index.ts` 与 `apps/desktop/src/preload/channels.ts` 新增受控桌面方法 `clipboard.readText`（`{} -> { text: string }`）与 `clipboard.writeText`（`{ text: string } -> { ok: boolean }`），在 `apps/desktop/src/main/validation.ts` 与 `apps/desktop/src/main/desktop.ts` 补齐基于 UTF-8 字节长度（`<= MAX_FRAME`）的严格校验、受信任窗口来源校验与 Electron 45 异步 `clipboard` 读写实现，全程不记录任何剪贴板内容。
   - 在 `apps/desktop/src/main/validation.ts` 与 `desktop.ts` 抽出 `isSessionPermissionAllowed`，将 `secureSession` 原先全拒绝策略调整为仅对受信任主窗口 `rendererEntry` 主框架放行 `clipboard-read` 与 `clipboard-sanitized-write`（其余权限与子帧/非受信任来源保持严格拒绝），同时恢复应用内其他 `navigator.clipboard` 复制入口并保留 macOS 原生编辑菜单角色。
2. **修复远程终端选区复制、粘贴快捷键、右键菜单与焦点交互体验**
   - 新增共享渲染层剪贴板助手 `apps/desktop/src/renderer/lib/clipboard.ts`（优先调用主进程受控 IPC，并在浏览器预览/测试环境回退至 `navigator.clipboard` 与离屏 `execCommand('copy')`），接入 `apps/desktop/src/renderer/widgets/terminal.tsx` 与 `terminal-files.tsx`。
   - 完善 `terminal.tsx` 跨平台快捷键识别（`classifyTerminalShortcut`，兼容 IME `Process`/`event.code` 并忽略 `Alt` 组合）：Windows/Linux 下 `Ctrl+C` 有选区时复制并清除选区、无选区发送 `SIGINT`（`\x03`），支持 `Ctrl+Shift+C`/`Ctrl+Insert` 复制与 `Ctrl+V`/`Ctrl+Shift+V`/`Shift+Insert` 粘贴；macOS 下 `⌘C`/`⌘V` 与 `Ctrl+Shift+C/V` 负责复制粘贴、保留原生 `Ctrl+C` 中断与 `Ctrl+V` 透传，并补充重复按键抑制、捕获阶段 120ms 粘贴去重、断开会话仍可复制以及工具栏聚焦时原生 `copy` 事件兜底。
   - 新增终端右键菜单（复制、粘贴、全选、清屏，支持视口边界防溢出与快捷键/外部点击关闭）、防止工具栏按钮抢夺焦点与清空选区、用不触发终端高度变化与远端 PTY `SIGWINCH` 的按钮内瞬时「已复制」状态替代横幅提示、补充失焦选区高亮并更新底栏快捷键说明。
3. **补齐主进程边界单测、前端组件单测与 Electron 桌面冒烟验证**
   - 在 `apps/desktop/src/main/boundary.test.ts` 补齐 `clipboard.readText`/`clipboard.writeText` 参数与字节上限校验及 `isSessionPermissionAllowed` 权限边界单测；在 `apps/desktop/src/renderer/lib/clipboard.test.tsx` 与 `widgets.test.tsx` 补齐剪贴板助手与终端快捷键/右键菜单/跨平台交互单测；在 `tests/desktop-smoke.mjs` 增加真实 Electron 剪贴板往返与非法参数拦截检查。
4. **同步升级版本号至 `0.1.14`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.14`，并在 `version.md` 记录本次变更。

---

## v0.1.13（2026-12-14）

### 变更内容：「镜像打包」功能新增多端口映射支持（TCP/UDP、宿主机端口自定义与旧方案兼容）

1. **扩展跨进程 IPC 镜像协议契约与 Electron 主进程参数校验**
   - 在 `packages/protocol/index.ts` 新增 `ImagePortMapping` 类型（`hostPort?: number`、`containerPort: number`、`protocol?: 'tcp' | 'udp'`），并在 `ImageBuildSpec` 中新增可选 `ports?: ImagePortMapping[]`（保留旧 `port?: number` 向后兼容）。
   - 在 `apps/desktop/src/main/validation.ts` 为 `imageSpec` 补充 `ports` 数组白名单校验（0–32 项、端口范围 `1..65535`、协议限定 `tcp`/`udp`），并更新 `testdata/protocol.jsonl` 与 `apps/desktop/src/main/boundary.test.ts` 正反例边界测试。
2. **Go 核心 `imagebuild` 业务域全面支持多端口映射与向后兼容**
   - 在 `backend/internal/imagebuild/types.go` 新增 `PortMapping` 与 `BuildSpec.Ports`，实现自定义 `MarshalJSON()` 确保未配置时不输出 `null` 且显式空数组 `[]` 在 RPC 与 SQLite 持久化往返中完整保留 0 端口语义；新增宿主机 `(effectiveHostPort, protocol)` 冲突拦截、超 32 条拦截与旧单 `port` 自动兼容解析。
   - 更新 `detect.go` 与 `template.go`：项目自动探测同步填充 `Port` 与 `Ports`；生成 Dockerfile 支持按 `(containerPort, protocol)` 去重的多端口 `EXPOSE`（TCP 省略 `/tcp`、UDP 追加 `/udp`、0 端口省略）；前端模板 `nginx.conf` 自动为所有去重 TCP 容器端口生成多条 `listen`；`docker run`、`docker-compose.yml` 与「自定义部署」预填启动命令同步输出全部多端口映射。
   - 在 `backend/internal/imagebuild/imagebuild_test.go` 与 `tests/core-stdio.test.mjs` 补齐多端口探测、模板生成、冲突校验、显式空数组与持久化往返测试。
3. **升级「镜像打包」工作区多端口映射交互体验**
   - 在 `image-meta.ts`、`image-spec-form.tsx`、`image-workspace.tsx` 与 `widgets.css` 将原单端口输入框升级为「端口映射（多端口）」列表，支持添加/编辑/删除多组宿主机端口（留空默认同容器端口）→ 容器端口与 `TCP`/`UDP` 协议（上限 32 条）、实时冲突提示、全部移除无端口暴露、打包确认弹窗展示端口摘要，并自动兼容回显旧方案/历史任务中的单 `port` 字段。
   - 在 `apps/desktop/src/renderer/widgets/image-workspace.test.tsx` 补齐多端口交互、全量移除与旧单 `port` 回显组件单测。
4. **同步升级版本号至 `0.1.13`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.13`，并在 `version.md` 记录本次变更。

---

## v0.1.12（2026-12-10）

### 变更内容：离线资源独立下载链接、应用内在线下载/更新、归档直导与缓存管理

1. **新增独立离线资源静态索引规范与本机打包发布脚本**
   - 新增 `scripts/publish-offline-resources.mjs` 及 `package.json` 快捷脚本（`resources:pack`、`resources:publish`），支持将本机 `offline-resources/` 各组件目录流式打包为确定性 `.zip` 归档（已压缩二进制使用无二次压缩 `STORE` 模式，文本索引使用 `DEFLATE` 模式），自动拦截未拉取实体的 Git LFS 指针与客户端版本号格式 `vX.Y.Z`。
   - 生成机器可读的 `resources-index.json`（相对路径直链，零改写兼容 GitHub Release、OSS、Nginx 与内网静态镜像源）、`SHA256SUMS.txt` 与按应用分组的人工下载清单 `DOWNLOADS.md`，支持 `--filter` 增量打包与发布到独立 GitHub Release（默认 `resources-v1`，强制 `--latest=false`，不覆盖客户端 `Latest` 标签、不触发客户端构建与 Gitee 同步）。
2. **扩展跨进程 IPC 协议与 Electron 主进程安全边界**
   - 在 `packages/protocol/index.ts` 为 `Settings` 新增 `resourceIndexUrl` 字段，为 `dialog.pick` 新增 `resourceArchive` 用途，并新增 `resource.delete`、`resource.remote.list`、`resource.download.start`、`resource.download.list`、`resource.download.cancel`、`resource.download.clear` 共 6 个受控核心方法与下载进度/状态事件类型，同步补齐 `testdata/protocol.jsonl` 共享契约夹具。
   - 在 Electron 主进程（`validation.ts`、`file-grants.ts`、`desktop.ts`、`faults.ts`、`updater.ts`）补齐参数防注入校验、`resourceArchive` 不透明文件授权翻译、退出应用前活跃下载/校验任务拦截提醒、稳定中文错误码映射，以及客户端更新器对非语义化标签（如 `resources-v1`）的防御性隔离。
3. **打通 Go 核心离线资源在线下载、更新替换、归档导入与删除保护**
   - 在 `backend/internal/assets/` 新增 `archive.go`、`remote.go`、`downloader.go` 并扩展 `store.go`：支持 `.zip` / `.tar.gz` / `.tgz` 安全解压（防路径穿越、符号链接与炸弹）并 100% 复用既有 `manifest.json` + 全文件 SHA-256 + Ubuntu ARM64 `Packages` 索引强校验；支持按默认官方索引或自定义 `resourceIndexUrl` 联网拉取目录（沿用系统代理与同源 HTTPS 仓库令牌，跨源重定向自动剥离认证头）；支持串行 FIFO 队列流式下载、归档 SHA-256 核验、原子提交缓存、取消即时清理临时文件。
   - 联动 `operations.Service.UsesResource` 与 `state.Store.ResourceNetworkConfig`：更新同目标离线包时自动扣除可回收旧包配额并清理被替代的旧缓存，避免 `RESOURCE_AMBIGUOUS` 歧义；删除或替换时保护正在被活跃安装任务占用的资源（返回 `RESOURCE_IN_USE` 或暂留旧包不中断安装）。
4. **升级「离线资源」与「设置」工作区界面并同步升级版本号至 `0.1.12`**
   - 在「离线资源」页（`resource-workspace.tsx`、`widgets.css`）新增在线资源目录浏览与更新检测、按应用/系统/架构/状态与当前选中主机平台筛选、一键选中主机所需并批量下载/一键更新全部、单包复制独立直链、实时下载校验队列、「导入资源压缩包（.zip / .tar.gz）」、本地缓存占用进度条与二次确认删除缓存功能；在「设置」页（`settings-workspace.tsx`）新增「离线资源索引地址」配置项。
   - 同步更新 `resources/README.md`、`offline-resources/INVENTORY.md` 与配套单元/集成测试，并统一升级 `package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go` 版本号至 `0.1.12`。

---

## v0.1.11（2026-12-09）

### 变更内容：新增本地应用「镜像打包」功能（双引擎构建、多架构校验与远端一键分发）

1. **新增跨进程 IPC 镜像协议契约与 Electron 安全授权边界**
   - 在 `packages/protocol/index.ts` 新增 `image.engine.probe`、`image.inspect`、`image.preview`、`image.build`、`image.deploy`、`image.task.*`、`image.profile.*` 等 12 个受控方法及 `imageSourceFile` / `imageSourceDirectory` / `imageExport` / `imageArchive` 选择器用途，并同步补充共享契约夹具与测试（`testdata/protocol.jsonl`、`rpc_test.go`、`boundary.test.ts`）。
   - 在 Electron 主进程（`validation.ts`、`file-grants.ts`、`desktop.ts`、`faults.ts`）补齐参数防注入校验、不透明文件授权令牌翻译、应用退出前活跃镜像任务拦截提示与安全错误码脱敏映射。
2. **新增 Go 核心 `imagebuild` 业务域（10 类项目识别、双构建引擎与多架构强校验）**
   - 在 `backend/internal/imagebuild/` 实现 `.jar`、`.war`、Java Maven/Gradle 源码、`.go`/Go 模块、已编译 Linux ELF 二进制、Node.js 后端、Python 后端、前端 `dist` 静态产物、前端源码（Vue/React/Vite）及已有 `Dockerfile` 项目的自动探测与模板生成（含 `Dockerfile`、`.dockerignore`、`nginx.conf`、`docker run` / `docker-compose.yml` 与「自定义部署」预填草稿）。
   - 实现「本机 Docker / Buildx」与「远端 SSH Docker 主机」双构建引擎，严格校验 `linux/amd64` / `linux/arm64` 目标架构（ARM64 绝不回退 x64），支持隔离上下文流式打包、`.tar`/`.tar.gz` 原子导出与 `SHA-256` 校验、SQLite 持久化方案与任务历史、实时日志脱敏及重启中断恢复。
   - 实现远端一键分发管线（本地镜像包架构与完整性核验 → SFTP 流式上传 → `docker load -i` → `docker image inspect` 独立复查 → 清理远端临时目录），并接入 `installer-core/main.go` 与全套单元测试及真实 Go stdio 冒烟测试。
3. **新增「镜像打包」全局工作区页面与「自定义部署」联动**
   - 在左侧「全局工具」新增独立「镜像打包」工作区（`App.tsx`、`widgets/index.tsx`、`image-workspace.tsx`、`image-spec-form.tsx`、`image-tasks-panel.tsx`），提供来源自动识别、引擎探测、动态项目参数配置、生成文件预览、实时任务日志、架构受控多机分发、构建方案复用以及一键填入「自定义部署」能力，并补齐前端组件与桌面冒烟测试。
4. **同步升级版本号至 `0.1.11`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json` 与 `backend/internal/state/store.go` 版本号为 `0.1.11`，并在 `version.md` 记录本次变更。

---

## v0.1.10（2026-12-09）

### 变更内容：新增 Docker CE 26.1.4 多平台离线安装支持与完整离线依赖包

1. **新增 Docker CE `26.1.4` 应用目录条目、配置参数与前端配套**
   - 在 `resources/catalog.json` 新增 `docker`（`容器` 分类，`26.1.4`，支持 `ubuntu` / `centos` 离线安装）及 6 个中文配置参数（数据目录 `data_dir`、网桥子网 `bip`、镜像加速器 `registry_mirrors`、非安全镜像源 `insecure_registries`、单日志大小上限 `log_max_size`、日志轮转文件数 `log_max_file`）。
   - 补充前端容器分类名称映射（`overview.tsx`）、常用配置快捷路径 `/etc/docker/daemon.json`（`file-workspace.tsx`）以及安装/卸载受支持范围提示（`faults.ts`）。
2. **新增 6 组 Linux 全离线依赖闭环资源包并更新清册文档**
   - 在 `offline-resources/` 新增 Ubuntu 22.04 / 24.04（`amd64` / `arm64`，每组 20 个 `.deb` 含 Ubuntu GA Pocket 依赖闭环及本地 `Packages` 索引）与 CentOS 7（`amd64` / `arm64`，每组 28 个 `.rpm` 完整传递依赖闭环）共 6 组、136 个安装包文件（合计 `614.84 MiB`），由 Git LFS 托管并附严格 `manifest.json` 校验清单。
   - 同步更新 `offline-resources/INVENTORY.md`（总计 86 个离线目录、`9.18 GiB`）与 `resources/README.md`。
3. **新增 Docker 100% 离线运维脚本并打通 Go 核心全链路闭环**
   - 在 `resources/scripts/Docker/` 新增 6 份离线脚本（`check_status_linux.sh`、`install_common.sh`、`install_ubuntu.sh`、`install_centos.sh`、`install_linux.sh`、`uninstall_linux.sh`），支持完全断网环境隔离 APT/YUM 安装、`daemon.json` 安全生成与 `dockerd --validate` 校验、状态独立复查及保留数据卸载。
   - 打通 Go 核心 `assets` / `operations` 资产预检（纳入 Ubuntu ARM64 `Packages` 校验并精确放行 Docker 的 CentOS 7 ARM64 组合，同时保留旧版系统包拦截规则）、6 参数防注入校验、SFTP 流式边算 SHA-256 边上传、安装后独立复查及保留数据卸载闭环，并补齐配套单元与集成测试。
4. **同步升级版本号至 `0.1.10`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go` 版本号为 `0.1.10`，并在 `version.md` 记录本次变更。

---

## v0.1.9（2026-11-30）

### 变更内容：优化 Windows 安装包压缩体积并支持本机直连同步 Gitee

1. **压缩 Windows 安装包至 100 MiB 以内以适配 Gitee 发行版附件上限**
   - 在 `scripts/package.mjs` 中启用 `compression: 'maximum'` 与 `nsis.differentialPackage: false`（自研更新器直接校验并下载整包 `.exe`，不使用 `.blockmap`，关闭差分包以恢复 7z 固实压缩）。
   - 配置 `electronLanguages: ['zh-CN', 'en-US']` 裁掉无关 Chromium 语言包，并在 Windows `afterPack` 中移除未使用的 WebGPU 编译器 `dxcompiler.dll` 与 `resources/default_app.asar`，本机 Windows x64 产物从 `120.00 MiB` 缩减至 `96.26 MiB`。
2. **增强 Gitee 安装包同步脚本稳定性与本机直连能力**
   - 优化 `.github/scripts/sync_gitee.py` 上传参数（`--http1.1`、关闭 `Expect: 100-continue`、低速断线重试与脱敏诊断日志），并改用 Python 标准库直连 GitHub Releases API 与资产下载，支持在无 `gh` 的本机直接补发并回读校验 SHA-256。
3. **同步升级版本号至 `0.1.9`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go` 版本号为 `0.1.9`，并在 `version.md` 记录本次变更。

---

## v0.1.8（2026-11-30）

### 变更内容：正式发布后仅向 Gitee 同步完整 Windows 安装包

1. GitHub Release 发布成功后，只向 Gitee 下载仓库复制该版本 x64、ARM64 的两个原始 `.exe`。普通提交、源码、离线资源、Git 历史及 CI ZIP 不同步。
2. 支持 Gitee Release 原生附件或可选的安装包专用 Git LFS 存储；不分卷、不改名、不重新打包。按 GitHub 的 `SHA256SUMS.txt` 校验原包，并回读 Gitee 文件核对摘要。
3. 更新双端发布规则和配置说明，支持手动补发指定版本、最新正式版或已有版本的安装包，无需重新构建。
4. 统一桌面、工作区锁文件和 Go 核心版本号至 `0.1.8`。

---

## v0.1.7（2026-11-26）

### 变更内容：优化右侧远端文件列表右键二级子菜单悬停与展开交互

1. **右侧文件列表二级子菜单新增延迟关闭与状态清理机制**
   - 在 `terminal-files.tsx` 中为「SCP」与「更多」二级子菜单增加 `submenuCloseTimerRef` 定时器控制，鼠标离开子菜单容器时延迟 100ms 关闭，并在重新悬停、点击切换、菜单关闭、点击外部区域、按 `Esc` 及重新右键打开菜单时取消未触发的关闭定时器，避免鼠标移入子菜单过程中误收起。
2. **补充子菜单悬停桥接区域与展开态高亮样式**
   - 在 `widgets.css` 中为展开状态的 `.rd-tf-menu-subwrap.is-open > .rd-tf-menu-item` 添加高亮反馈，并通过 `::after` 伪元素在主菜单与二级子菜单之间构建 8px 隐形桥接区（同步支持左侧展开 `.is-left` 定位），消除跨缝隙移动鼠标导致的子菜单闪烁与意外关闭。
3. **同步升级版本号至 `0.1.7`**
   - 统一更新 `package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go` 中的版本号为 `0.1.7`，并在 `version.md` 中记录本次更新说明。

---

## v0.1.6（2026-11-26）

### 变更内容：右侧远端文件列表支持多选、键盘快捷键与本机剪贴板文件/文件夹粘贴

1. **右侧文件列表支持多选与鼠标/焦点交互增强**
   - 在终端右侧远端文件列表（`terminal-files.tsx`、`widgets.css`）新增单选、`Ctrl/Cmd + 单击` 多选、`Shift + 单击` 连续范围选择与点击空白区域清空选择，顶部统计栏实时展示 `已选 N 项`，焦点行带有左侧高亮标识。
   - 右键菜单保留多选集合并支持批量复制、剪切与删除，在「更多」子菜单补充 `全选 (Ctrl+A)`，将删除快捷键提示更新为 `Delete`。
2. **补齐完整键盘导航与常用快捷键**
   - 支持 `Ctrl+A` / `Cmd+A` 全选、`Delete`（macOS 兼容 `Cmd+Backspace`）删除单个或批量删除已选条目（含二次确认）、`↑`/`↓`/`Home`/`End` 移动焦点行（配合 `Shift` 连续扩选并自动滚动）。
   - 支持 `Enter` 打开目录/编辑文件、`Backspace` 返回上级目录、`F2` 重命名、`F5`/`Ctrl+R` 刷新、`Ctrl+F` 聚焦筛选框、`Ctrl+Alt+E` 编辑、`Esc` 关闭菜单或取消选择，以及 `Ctrl+C` / `Ctrl+X` / `Ctrl+V` 远端多选复制、剪切与跨服务器粘贴。
3. **新增本机剪贴板文件/文件夹直接复制粘贴上传**
   - 新增受控桌面端协议方法 `clipboard.readFiles`（`packages/protocol/index.ts`、`channels.ts`、`validation.ts`、`file-grants.ts`、`desktop.ts`、`clipboard-files.ts`），主进程读取系统剪贴板中的本地文件与文件夹（兼容 Windows `FileNameW` / `GetFileDropList()`、macOS `NSFilenamesPboardType` / `public.file-url` 与 Linux `x-special/gnome-copied-files` / `text/uri-list`），并通过 `FileGrants` 签发不透明授权令牌。
   - 在文件面板按 `Ctrl+V` 或点击右键「粘贴」时自动识别本机剪贴板文件/文件夹，经弹窗核对目标目录与同名冲突后逐项上传。
4. **补充配套单测并升级版本号至 `0.1.6`**
   - 补充剪贴板协议校验与跨平台格式解析单测（`boundary.test.ts`）以及前端全选、方向键导航、批量删除与本机剪贴板粘贴上传单测（`widgets.test.tsx`）。
   - 统一将版本号升级至 `0.1.6`（`package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go`）。

---

## v0.1.5（2026-11-25）

### 变更内容：右侧远端文件列表右键菜单新增「终端切到当前目录」功能

1. **右键菜单快捷操作区新增「终端切到当前目录」**
   - 在右侧文件列表右键菜单顶部快捷操作栏首位新增 **终端切到当前目录** 快捷图标按钮（`terminal-files.tsx`），点击后将当前激活终端会话切换至文件面板所在目录，并保留原「新建文件夹」入口于工具栏与「更多」子菜单中。
2. **实现安全的终端目录切换与命令转义**
   - 在终端面板与会话视图中暴露输入发送句柄（`terminal.tsx`），对含空格及特殊字符的 POSIX 路径自动做单引号安全转义（`cd -- '...'`）并兼容 Windows 远端路径，同时拦截控制字符；终端未连接时给出提示而不盲目发包。
3. **补充配套单测、提交发布规范并升级版本号至 `0.1.5`**
   - 在 `widgets.test.tsx` 中补充未连接提示与含空格路径安全转义发送 `terminal.input` 的前端单元测试，并在 `AGENTS.md` / `CLAUDE.md` 中完善提交与发布规则。
   - 统一将版本号升级至 `0.1.5`（`package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go`）。

---

## v0.1.4（2026-11-24）

### 变更内容：右侧远端文件列表右键菜单新增修改权限功能

1. **右键菜单新增「修改权限」弹窗**
   - 在终端右侧文件列表右键菜单中新增 **修改权限** 入口（`terminal-files.tsx`、`widgets.css`），弹出权限配置弹窗并回显当前文件/目录的 POSIX 权限位。
   - 支持 **用户 / 组 / 任何人** 的 **读 / 写 / 执行** 复选框配置与实时八进制及符号文本预览（如 `权限:776，文本:drwxrwxrw-`），并提供 **sudo 提权**、**快速执行** 与 **递归修改子目录及文件**（目录可用）选项。
2. **新增 `files.chmod` 跨进程协议与 Go 核心权限修改实现**
   - 扩展 `RemoteEntry.mode` 与 `files.chmod` 协议契约及 Electron 主进程白名单校验（`packages/protocol/index.ts`、`core.ts`、`validation.ts`），拒绝根目录 `/` 修改且要求用户显式确认。
   - 在 Go 核心（`backend/internal/remote/chmod.go`、`files.go`、`service.go`）实现 `files.list` 权限位回传及 `files.chmod` 执行逻辑，支持 SFTP 单项/后序递归 `Chmod` 与 SSH `chmod` / `sudo -n chmod` 快速执行模式。
3. **补充配套测试并升级版本号至 `0.1.4`**
   - 补充 Go 核心权限解析、SFTP 递归、快速执行与 `sudo` 命令单测（`chmod_test.go`）及前端权限弹窗交互单测（`widgets.test.tsx`）。
   - 统一将版本号升级至 `0.1.4`（`package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go`）。

---

## v0.1.3（2026-11-24）

### 变更内容：终端三栏工作台重构、右侧文件列表右键菜单与跨服务器文件传输

1. **升级终端视图为三栏工作台并支持多开标签**
   - 终端工作区升级为“左侧服务器列表 + 中间可多开终端标签 + 右侧远端文件列表”的三栏联动布局（`terminal.tsx`、`hosts.tsx`、`App.tsx`），支持拖拽调整右侧栏宽度与快速折叠展开。
   - 切换或关闭终端标签时自动同步右侧当前主机的文件目录，并支持为同一主机或不同主机多开独立终端会话。
2. **右侧远端文件列表新增右键操作菜单与快捷编辑**
   - 新增 `terminal-files.tsx`，在文件条目或空白区域右击可弹出完整操作菜单，覆盖新建文件夹、复制/剪切/粘贴、打开、在线文本编辑（内置编辑弹窗）、刷新、收藏路径、下载/上传文件与目录、SCP 定向传输、压缩/解压、重命名及删除。
3. **支持文件与文件夹跨服务器传输及远端归档解压**
   - 扩展 `files.transfer`、`files.archive`、`files.extract` 跨进程协议与 Electron 主进程白名单校验（`packages/protocol/index.ts`、`core.ts`、`validation.ts`），高危写入与传输动作均需用户显式确认。
   - 在 Go 核心（`backend/internal/remote/transfer_remote.go`）实现同机与跨服务器递归流式文件/目录传输（含复制与剪切、权限保留与覆盖控制）及 `.tar.gz`/`.zip` 归档解压能力。
4. **补充配套测试并升级版本号至 `0.1.3`**
   - 补充 Go 核心跨机传输/归档单元测试（`transfer_remote_test.go`）及前端多开终端与右键菜单单测（`widgets.test.tsx`）。
   - 统一将版本号升级至 `0.1.3`（`package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go`）。

---

## v0.1.2（2026-11-24）

### 变更内容：GitHub Releases 自动更新、Windows 发布工作流与离线资源 Git LFS 托管

1. **接入 GitHub Releases 自动更新引擎**
   - 在 Electron 主进程新增 `AppUpdater`（`apps/desktop/src/main/updater.ts`、`desktop.ts`、`validation.ts`），支持按当前系统架构匹配发行版资产、流式下载安装包与 SHA-256 完整性校验，并在启动 Windows NSIS 安装程序前优雅关闭 Go 核心进程。
2. **完善更新协议、预加载白名单与桌面端界面交互**
   - 扩展 `packages/protocol/index.ts` 与 `apps/desktop/src/preload/channels.ts` 的 `update.*` 接口及严格 IPC 校验。
   - 在设置工作区（`settings-workspace.tsx`）新增版本检测、下载进度展示与一键安装控件，并在应用顶栏（`App.tsx`）增加新版本提示徽标。
3. **新增 Windows 发行版自动打包发布工作流与配套单测**
   - 新增 `.github/workflows/release.yml`，支持推送 `v*` 标签或手动触发构建 Windows `x64` / `arm64` 安装包、生成 `SHA256SUMS.txt` 并自动发布至 GitHub Releases。
   - 补充更新器、IPC 边界校验与设置页组件单元测试（`updater.test.ts`、`boundary.test.ts`、`widgets.test.tsx`）。
4. **离线资源包纳入 Git LFS 托管并升级版本号**
   - 通过 Git LFS 追踪 `offline-resources/` 下 80 组经校验的离线应用与依赖包（同步 `.gitattributes` 与 `offline-resources/INVENTORY.md`），保持 `Packages` 索引二进制完整性以确保 SHA-256 清单一致。
   - 统一将版本号升级至 `0.1.2`（`package.json`、`apps/desktop/package.json`、`package-lock.json`、`backend/internal/state/store.go`）。

---

## v0.1.1（2026-11-23）

### 变更内容：项目开发规范更新与项目级技能安装

- **重写跨工具共享开发规则（`AGENTS.md`）**
  - 补充代码结构速览、文档导航及常用构建/测试命令清单。
  - 细化三层职责隔离、协议先行、架构/离线资源边界、旧行为证据移植、副作用可见性及两代隔离等工程约束与变更验收标准。
- **更新 Claude Code 项目指引（`CLAUDE.md`）**
  - 明确会话启动与按需上下文加载规范、技能使用与高权限/外部操作边界、验证结论汇报口径及文档维护分工。
- **安装并锁定 9 项项目级开发技能（`.claude/skills/`、`skills-lock.json`）**
  - **Go 后端：** `golang-concurrency`、`golang-security`、`golang-testing`、`golang-database`
  - **前端与测试：** `vercel-react-best-practices`、`vitest`、`playwright-best-practices`
  - **脚本与桌面体验：** `bash-defensive-patterns`、`native-feel-cross-platform-desktop`
- **同步技能目录文档（`docs/SKILLS.md`）**
  - 梳理会话内置技能、已安装项目级技能（含上游来源、锁定提交与使用边界）、未安装可选候选及官方文档一手参考，并移除上游已失效的 `partme-ai/full-stack-skills@electron` 条目。

### 初始基线（`7daed80`）

- 完成 **RelayDock v0.1.1** 初始代码提交，包含 Go 核心进程（`backend/`）、Electron + React/TypeScript 桌面工作台（`apps/desktop/`）、跨进程协议契约（`packages/protocol/`）、远端应用目录与脚本（`resources/`）、打包脚本（`packaging/`、`scripts/`）及配套文档与测试套件（`docs/`、`tests/`、`testdata/`）。
