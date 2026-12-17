// Package jobs implements the persistent database long-running job queue
// backed by state.Store (db_jobs / db_job_logs) with strict commit-before-emit,
// requestKey idempotency, cancellation, and streaming SQL file / dump execution.
package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"remoteinstaller.local/core/internal/dbms/datagen"
	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type ImportColumnMapping struct {
	SourceIndex  *int     `json:"sourceIndex,omitempty"`
	SourceName   string   `json:"sourceName"`
	TargetColumn string   `json:"targetColumn"`
	TargetType   string   `json:"targetType,omitempty"`
	PrimaryKey   bool     `json:"primaryKey,omitempty"`
	Skip         bool     `json:"skip,omitempty"`
	NullValues   []string `json:"nullValues,omitempty"`
	DateFormat   string   `json:"dateFormat,omitempty"`
}

type ImportSheetMapping struct {
	Sheet          string                `json:"sheet"`
	TargetTable    string                `json:"targetTable"`
	CreateTable    bool                  `json:"createTable,omitempty"`
	ColumnMappings []ImportColumnMapping `json:"columnMappings,omitempty"`
}

type ImportJobOptions struct {
	Format           string                `json:"format"`
	Encoding         string                `json:"encoding,omitempty"`
	Delimiter        string                `json:"delimiter,omitempty"`
	QuoteChar        string                `json:"quoteChar,omitempty"`
	Sheet            string                `json:"sheet,omitempty"`
	HasHeader        *bool                 `json:"hasHeader,omitempty"`
	StartRow         int                   `json:"startRow,omitempty"`
	CreateTable      bool                  `json:"createTable,omitempty"`
	TargetTable      string                `json:"targetTable,omitempty"`
	TargetSchema     string                `json:"targetSchema,omitempty"`
	ColumnMappings   []ImportColumnMapping `json:"columnMappings,omitempty"`
	WriteMode        string                `json:"writeMode,omitempty"`
	BatchSize        int                   `json:"batchSize,omitempty"`
	ContinueOnError  bool                  `json:"continueOnError,omitempty"`
	TruncateFirst    bool                  `json:"truncateFirst,omitempty"`
	FixedWidths      []int                 `json:"fixedWidths,omitempty"`
	SheetMappings    []ImportSheetMapping  `json:"sheetMappings,omitempty"`
	UseBulkFastPath  bool                  `json:"useBulkFastPath,omitempty"`
	ErrorOutputToken string                `json:"errorOutputToken,omitempty"`
	MongoCollection  string                `json:"mongoCollection,omitempty"`
	RedisDB          *int                  `json:"redisDb,omitempty"`
	ESIndex          string                `json:"esIndex,omitempty"`
}

type ExportJobOptions struct {
	Format             string   `json:"format"`
	Encoding           string   `json:"encoding,omitempty"`
	Delimiter          string   `json:"delimiter,omitempty"`
	Sheet              string   `json:"sheet,omitempty"`
	IncludeHeader      *bool    `json:"includeHeader,omitempty"`
	PrettyJSON         bool     `json:"prettyJson,omitempty"`
	ExtendedInsert     *bool    `json:"extendedInsert,omitempty"`
	IncludeDDL         bool     `json:"includeDdl,omitempty"`
	Tables             []string `json:"tables,omitempty"`
	WhereClause        string   `json:"whereClause,omitempty"`
	QuerySQL           string   `json:"querySql,omitempty"`
	NullRepresentation string   `json:"nullRepresentation,omitempty"`
	BatchSize          int      `json:"batchSize,omitempty"`
	FixedWidths        []int    `json:"fixedWidths,omitempty"`
	SQLWriteMode       string   `json:"sqlWriteMode,omitempty"`
	MultiSheetWorkbook bool     `json:"multiSheetWorkbook,omitempty"`
	MongoCollection    string   `json:"mongoCollection,omitempty"`
	RedisDB            *int     `json:"redisDb,omitempty"`
	RedisPattern       string   `json:"redisPattern,omitempty"`
	ESIndex            string   `json:"esIndex,omitempty"`
}

type BackupJobOptions struct {
	Format            string   `json:"format,omitempty"`
	IncludeData       *bool    `json:"includeData,omitempty"`
	Compress          bool     `json:"compress,omitempty"`
	Objects           []string `json:"objects,omitempty"`
	Comment           string   `json:"comment,omitempty"`
	UseNativeTool     bool     `json:"useNativeTool,omitempty"`
	SingleTransaction *bool    `json:"singleTransaction,omitempty"`
	IncludeViews      *bool    `json:"includeViews,omitempty"`
	IncludeRoutines   bool     `json:"includeRoutines,omitempty"`
	IncludeTriggers   bool     `json:"includeTriggers,omitempty"`
	IncludeEvents     bool     `json:"includeEvents,omitempty"`
	IncludeSequences  bool     `json:"includeSequences,omitempty"`
	RetentionMaxCount *int     `json:"retentionMaxCount,omitempty"`
	RetentionMaxDays  *int     `json:"retentionMaxDays,omitempty"`
}

type RestoreJobOptions struct {
	Mode            string   `json:"mode,omitempty"`
	BackupID        string   `json:"backupId,omitempty"`
	Objects         []string `json:"objects,omitempty"`
	ContinueOnError bool     `json:"continueOnError,omitempty"`
	UseNativeTool   bool     `json:"useNativeTool,omitempty"`
	DropExisting    bool     `json:"dropExisting,omitempty"`
}

// JobSpec mirrors DbJobSpec in packages/protocol/index.ts.
type JobSpec struct {
	Kind               string                           `json:"kind"`
	RequestKey         string                           `json:"requestKey"`
	ProfileID          string                           `json:"profileId,omitempty"`
	SourceConnectionID string                           `json:"sourceConnectionId,omitempty"`
	TargetConnectionID string                           `json:"targetConnectionId,omitempty"`
	DatabaseName       string                           `json:"databaseName,omitempty"`
	SchemaName         string                           `json:"schemaName,omitempty"`
	Objects            []string                         `json:"objects,omitempty"`
	SourceToken        string                           `json:"sourceToken,omitempty"`
	OutputToken        string                           `json:"outputToken,omitempty"`
	ErrorOutputToken   string                           `json:"errorOutputToken,omitempty"`
	ExecutionLocation  string                           `json:"executionLocation,omitempty"`
	RemoteHostID       string                           `json:"remoteHostId,omitempty"`
	RemotePath         string                           `json:"remotePath,omitempty"`
	OverwriteConfirmed bool                             `json:"overwriteConfirmed,omitempty"`
	Mode               string                           `json:"mode,omitempty"`
	ContinueOnError    bool                             `json:"continueOnError,omitempty"`
	ImportOptions      *ImportJobOptions                `json:"importOptions,omitempty"`
	ExportOptions      *ExportJobOptions                `json:"exportOptions,omitempty"`
	BackupOptions      *BackupJobOptions                `json:"backupOptions,omitempty"`
	RestoreOptions     *RestoreJobOptions               `json:"restoreOptions,omitempty"`
	TransferOptions    *syncengine.TransferJobOptions   `json:"transferOptions,omitempty"`
	SchemaSyncOptions  *syncengine.SchemaSyncJobOptions `json:"schemaSyncOptions,omitempty"`
	DataSyncOptions    *syncengine.DataSyncJobOptions   `json:"dataSyncOptions,omitempty"`
	DataGenOptions     *datagen.JobOptions              `json:"dataGenOptions,omitempty"`
	Options            map[string]any                   `json:"options,omitempty"`
	Confirmed          bool                             `json:"confirmed,omitempty"`
}

// ValidateResult mirrors db.job.validate response.
type ValidateResult struct {
	OK          bool     `json:"ok"`
	Summary     string   `json:"summary"`
	Warnings    []string `json:"warnings,omitempty"`
	Destructive bool     `json:"destructive,omitempty"`
}

// ProgressEventData mirrors DbJobProgressEventData in packages/protocol/index.ts.
type ProgressEventData struct {
	ID             string  `json:"id"`
	Kind           string  `json:"kind"`
	State          string  `json:"state"`
	Stage          string  `json:"stage"`
	Percent        float64 `json:"percent"`
	Message        string  `json:"message"`
	ProcessedRows  *int64  `json:"processedRows,omitempty"`
	TotalRows      *int64  `json:"totalRows,omitempty"`
	ProcessedBytes *int64  `json:"processedBytes,omitempty"`
	TotalBytes     *int64  `json:"totalBytes,omitempty"`
	UpdatedAt      string  `json:"updatedAt,omitempty"`
}

// ConnResolver resolves a saved database connection ID into a ready driver.ResolvedConfig.
type ConnResolver func(ctx context.Context, connectionID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

type runningJob struct {
	id         string
	cancel     context.CancelFunc
	mu         sync.Mutex
	activeConn driver.PinnedConn
	cancelReq  bool
}

func (r *runningJob) setConn(c driver.PinnedConn) {
	r.mu.Lock()
	r.activeConn = c
	r.mu.Unlock()
}

func (r *runningJob) requestCancel() {
	r.mu.Lock()
	r.cancelReq = true
	conn := r.activeConn
	r.mu.Unlock()
	r.cancel()
	if conn != nil {
		go func() {
			ctx, stop := context.WithTimeout(context.Background(), 3*time.Second)
			defer stop()
			_ = conn.CancelActive(ctx)
		}()
	}
}

func (r *runningJob) isCancelRequested() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.cancelReq
}

// Manager coordinates persistent db_jobs execution.
type Manager struct {
	store        *state.Store
	resolve      ConnResolver
	emitter      *session.SafeEmitter
	dataDir      string
	remoteRunner RemoteSSHRunner
	plans        *syncengine.PlanRegistry
	closeConn    func(connectionID string)

	lifeCtx context.Context
	lifeEnd context.CancelFunc
	mu      sync.Mutex
	closed  bool
	active  map[string]*runningJob
	wg      sync.WaitGroup
}

// NewManager creates a database job Manager.
func NewManager(store *state.Store, resolve ConnResolver, emitter *session.SafeEmitter) *Manager {
	if emitter == nil {
		emitter = session.NewSafeEmitter(nil)
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Manager{
		store:   store,
		resolve: resolve,
		emitter: emitter,
		lifeCtx: ctx,
		lifeEnd: cancel,
		active:  make(map[string]*runningJob),
	}
}

// SetDataDir configures the managed <userData> directory used for default db-backups storage.
func (m *Manager) SetDataDir(dir string) {
	m.dataDir = dir
}

// SetPlanRegistry attaches the syncengine.PlanRegistry for schema_sync and data_sync jobs.
func (m *Manager) SetPlanRegistry(plans *syncengine.PlanRegistry) {
	m.plans = plans
}

// SetConnectionCloser registers a hook that closes active PinnedSessions and evicts MetaPool
// entries for connectionID (required before replacing a SQLite database file on disk).
func (m *Manager) SetConnectionCloser(fn func(connectionID string)) {
	m.closeConn = fn
}

// SetSSHDialer binds a remote.Service (implementing DialSSHClient) for remote native dump/restore.
func (m *Manager) SetSSHDialer(dialer sshDialerAdapter) {
	if dialer != nil {
		m.remoteRunner = &defaultRemoteSSHRunner{dialer: dialer}
	}
}

// SetRemoteRunner installs a custom RemoteSSHRunner (primarily for unit tests).
func (m *Manager) SetRemoteRunner(r RemoteSSHRunner) {
	m.remoteRunner = r
}

func isWriteJobSpec(spec JobSpec) bool {
	if spec.Kind == "restore" {
		mode := strings.ToLower(strings.TrimSpace(spec.Mode))
		if mode == "" && spec.RestoreOptions != nil {
			mode = strings.ToLower(strings.TrimSpace(spec.RestoreOptions.Mode))
		}
		if mode == "extract_sql" {
			return false
		}
		return true
	}
	switch spec.Kind {
	case "transfer":
		return spec.TransferOptions == nil || !spec.TransferOptions.ToSQLFile
	case "schema_sync":
		return spec.SchemaSyncOptions == nil || !spec.SchemaSyncOptions.ToSQLFile
	case "data_sync":
		return spec.DataSyncOptions == nil || !spec.DataSyncOptions.ToSQLFile
	case "data_gen":
		return spec.DataGenOptions == nil || !spec.DataGenOptions.ToSQLFile
	case "run_sql_file", "import", "batch_run":
		return true
	default:
		return false
	}
}

func (m *Manager) dataGenTargetConnID(spec JobSpec) string {
	if strings.TrimSpace(spec.TargetConnectionID) != "" {
		return strings.TrimSpace(spec.TargetConnectionID)
	}
	return strings.TrimSpace(spec.SourceConnectionID)
}

func (m *Manager) targetConnID(spec JobSpec) string {
	if spec.Kind == "run_sql_file" || spec.Kind == "import" || spec.Kind == "restore" || spec.Kind == "data_gen" || spec.Kind == "schema_sync" {
		if spec.TargetConnectionID != "" {
			return spec.TargetConnectionID
		}
		return spec.SourceConnectionID
	}
	if spec.SourceConnectionID != "" {
		return spec.SourceConnectionID
	}
	return spec.TargetConnectionID
}

// Validate checks job parameters, permissions, read-only rules, and local/remote accessibility.
func (m *Manager) Validate(ctx context.Context, spec JobSpec) (ValidateResult, error) {
	if strings.TrimSpace(spec.RequestKey) == "" {
		return ValidateResult{}, rpc.Error("BAD_PARAMS", "缺少任务幂等请求标识 requestKey")
	}

	if spec.ExecutionLocation == "remote_host" {
		switch spec.Kind {
		case "dump_sql", "backup", "restore":
			return m.validateRemoteJob(ctx, spec)
		default:
			return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", fmt.Sprintf("任务类型 %s 不支持远端主机直写执行", spec.Kind))
		}
	}

	var warnings []string
	switch spec.Kind {
	case "run_sql_file":
		connID := m.targetConnID(spec)
		if connID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "执行 SQL 文件任务需要指定目标数据库连接")
		}
		conn, err := m.store.GetDbConnection(ctx, connID)
		if err != nil {
			return ValidateResult{}, err
		}
		if conn.ReadOnly {
			return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，不允许执行 SQL 脚本文件")
		}
		if conn.Engine == "redis" || conn.Engine == "mongodb" {
			return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该引擎不支持执行 SQL 脚本文件")
		}
		if strings.TrimSpace(spec.SourceToken) == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "请先选择要执行的本地 SQL 文件")
		}
		fi, err := os.Stat(spec.SourceToken)
		if err != nil || !fi.Mode().IsRegular() {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "所选 SQL 文件不存在或不是常规文件")
		}
		if conn.EnvTag == "prod" {
			warnings = append(warnings, "目标连接已标记为生产环境（prod），执行 SQL 文件将直接变更线上数据或结构")
		}
		isNB3, nb3Err := IsNavicatNB3File(spec.SourceToken)
		if nb3Err != nil {
			return ValidateResult{}, nb3Err
		}
		if isNB3 {
			arc, openErr := OpenNavicatNB3(spec.SourceToken, false)
			if openErr != nil {
				return ValidateResult{}, openErr
			}
			if engErr := arc.CheckTargetEngine(conn.Engine); engErr != nil {
				return ValidateResult{}, engErr
			}
			summary := fmt.Sprintf("将在连接「%s」（%s）上还原 Navicat .nb3 备份 %s（来源：%s，%d 个对象，约 %d 行）",
				conn.Name, conn.Engine, filepath.Base(spec.SourceToken), arc.manifest.DatabaseType, len(arc.objects), arc.TotalRows())
			return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil
		}
		summary := fmt.Sprintf("将在连接「%s」（%s）上流式执行 SQL 文件 %s（%.1f KiB）",
			conn.Name, conn.Engine, filepath.Base(spec.SourceToken), float64(fi.Size())/1024.0)
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil

	case "dump_sql":
		connID := spec.SourceConnectionID
		if connID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "SQL 转储任务需要指定源数据库连接")
		}
		conn, err := m.store.GetDbConnection(ctx, connID)
		if err != nil {
			return ValidateResult{}, err
		}
		if conn.Engine == "redis" || conn.Engine == "mongodb" {
			return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该引擎不支持 SQL 逻辑转储")
		}
		if strings.TrimSpace(spec.OutputToken) == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "请先选择 SQL 转储导出文件或目标目录")
		}
		scope := "全部表与视图"
		if len(spec.Objects) > 0 {
			scope = fmt.Sprintf("选定的 %d 张表", len(spec.Objects))
		}
		summary := fmt.Sprintf("将从连接「%s」（%s）导出%s到 %s",
			conn.Name, conn.Engine, scope, filepath.Base(spec.OutputToken))
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil

	case "import":
		connID := m.writeTargetConnID(spec)
		if connID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据导入任务需要指定目标数据库连接")
		}
		conn, err := m.store.GetDbConnection(ctx, connID)
		if err != nil {
			return ValidateResult{}, err
		}
		if conn.ReadOnly {
			return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行数据导入")
		}
		if strings.TrimSpace(spec.SourceToken) == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "请先选择要导入的本地数据文件")
		}
		if fi, err := os.Stat(spec.SourceToken); err != nil || !fi.Mode().IsRegular() {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "所选导入文件不存在或不是常规文件")
		}
		impFmt := ""
		if spec.ImportOptions != nil {
			impFmt = strings.ToLower(strings.TrimSpace(spec.ImportOptions.Format))
		}
		if impFmt == "" && strings.EqualFold(filepath.Ext(spec.SourceToken), ".sql") {
			impFmt = "sql"
		}
		if impFmt == "sql" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "SQL 脚本文件请使用「运行 SQL 文件」（run_sql_file）任务执行，而非数据导入向导")
		}
		mode := "append"
		if spec.ImportOptions != nil && spec.ImportOptions.WriteMode != "" {
			mode = strings.ToLower(strings.TrimSpace(spec.ImportOptions.WriteMode))
		}
		switch mode {
		case "append", "update", "upsert", "delete_insert", "copy", "replace", "insert_ignore":
		default:
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "不支持的导入写入模式："+mode)
		}
		if conn.EnvTag == "prod" {
			warnings = append(warnings, "目标连接已标记为生产环境（prod），导入将直接写入线上数据")
		}
		if mode == "copy" || (spec.ImportOptions != nil && spec.ImportOptions.TruncateFirst) {
			warnings = append(warnings, "写入前将清空目标原有数据")
		}
		summary := fmt.Sprintf("将流式导入 %s 到连接「%s」（%s，模式：%s）", filepath.Base(spec.SourceToken), conn.Name, conn.Engine, mode)
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil

	case "export":
		connID := spec.SourceConnectionID
		if connID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据导出任务需要指定源数据库连接")
		}
		conn, err := m.store.GetDbConnection(ctx, connID)
		if err != nil {
			return ValidateResult{}, err
		}
		if strings.TrimSpace(spec.OutputToken) == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "请先选择导出输出文件或目标目录")
		}
		fmtName := "csv"
		if spec.ExportOptions != nil && spec.ExportOptions.Format != "" {
			fmtName = spec.ExportOptions.Format
		}
		summary := fmt.Sprintf("将从连接「%s」（%s）流式导出数据为 %s 到 %s", conn.Name, conn.Engine, strings.ToUpper(fmtName), filepath.Base(spec.OutputToken))
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil

	case "backup":
		connID := spec.SourceConnectionID
		if connID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据库备份任务需要指定源数据库连接")
		}
		conn, err := m.store.GetDbConnection(ctx, connID)
		if err != nil {
			return ValidateResult{}, err
		}
		if conn.Engine == "redis" || conn.Engine == "mongodb" {
			return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该引擎不支持本地逻辑 SQL 备份（MongoDB 请选择远端主机原生 mongodump 备份）")
		}
		if strings.TrimSpace(spec.OutputToken) == "" && strings.TrimSpace(m.dataDir) == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "请指定备份保存位置")
		}
		summary := fmt.Sprintf("将为连接「%s」（%s）创建一致性逻辑备份并记录到备份历史", conn.Name, conn.Engine)
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil

	case "restore":
		mode := strings.ToLower(strings.TrimSpace(spec.Mode))
		if mode == "" && spec.RestoreOptions != nil {
			mode = strings.ToLower(strings.TrimSpace(spec.RestoreOptions.Mode))
		}
		if mode == "" {
			mode = "execute"
		}
		srcPath, err := m.resolveRestoreSourcePath(ctx, spec)
		if err != nil {
			return ValidateResult{}, err
		}
		if fi, sErr := os.Stat(srcPath); sErr != nil || !fi.Mode().IsRegular() {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "指定的备份文件不存在或不可读")
		}
		isNB3, nb3Err := IsNavicatNB3File(srcPath)
		if nb3Err != nil {
			return ValidateResult{}, nb3Err
		}
		var nb3Arc *NavicatNB3Archive
		if isNB3 {
			arc, openErr := OpenNavicatNB3(srcPath, false)
			if openErr != nil {
				return ValidateResult{}, openErr
			}
			nb3Arc = arc
		}
		if mode == "extract_sql" {
			if strings.TrimSpace(spec.OutputToken) == "" {
				return ValidateResult{}, rpc.Error("BAD_PARAMS", "从备份提取 SQL 模式（extract_sql）需要指定输出 SQL 文件路径")
			}
			if nb3Arc != nil {
				summary := fmt.Sprintf("将从 Navicat .nb3 备份 %s（来源：%s，%d 个对象，约 %d 行）提取 SQL 到 %s（不修改目标库）",
					filepath.Base(srcPath), nb3Arc.manifest.DatabaseType, len(nb3Arc.objects), nb3Arc.TotalRows(), filepath.Base(spec.OutputToken))
				return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil
			}
			summary := fmt.Sprintf("将从备份 %s 选择性提取 SQL 到 %s（不修改目标库）", filepath.Base(srcPath), filepath.Base(spec.OutputToken))
			return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil
		}
		connID := m.writeTargetConnID(spec)
		if connID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "还原数据库需要指定目标数据库连接")
		}
		conn, err := m.store.GetDbConnection(ctx, connID)
		if err != nil {
			return ValidateResult{}, err
		}
		if conn.ReadOnly {
			return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行还原任务")
		}
		if nb3Arc != nil {
			if engErr := nb3Arc.CheckTargetEngine(conn.Engine); engErr != nil {
				return ValidateResult{}, engErr
			}
		}
		if conn.EnvTag == "prod" {
			warnings = append(warnings, "目标连接已标记为生产环境（prod），还原操作将直接修改线上数据")
		}
		if nb3Arc != nil {
			summary := fmt.Sprintf("将从 Navicat .nb3 备份 %s（来源：%s，%d 个对象，约 %d 行）还原到连接「%s」（%s）",
				filepath.Base(srcPath), nb3Arc.manifest.DatabaseType, len(nb3Arc.objects), nb3Arc.TotalRows(), conn.Name, conn.Engine)
			return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil
		}
		summary := fmt.Sprintf("将从备份 %s 还原到连接「%s」（%s）", filepath.Base(srcPath), conn.Name, conn.Engine)
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil

	case "transfer":
		if strings.TrimSpace(spec.SourceConnectionID) == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据传输任务需要指定源数据库连接")
		}
		srcConn, err := m.store.GetDbConnection(ctx, spec.SourceConnectionID)
		if err != nil {
			return ValidateResult{}, err
		}
		srcIsNoSQL := srcConn.Engine == "redis" || srcConn.Engine == "mongodb" || srcConn.Engine == "elasticsearch"
		toFile := spec.TransferOptions != nil && spec.TransferOptions.ToSQLFile
		if toFile {
			if srcIsNoSQL {
				return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "NoSQL 引擎不支持导出 SQL 迁移脚本（请使用数据导出或直连传输）")
			}
			if strings.TrimSpace(spec.OutputToken) == "" {
				return ValidateResult{}, rpc.Error("BAD_PARAMS", "导出传输 SQL 脚本需要指定输出文件 outputToken")
			}
			summary := fmt.Sprintf("将从连接「%s」（%s）生成迁移 SQL 文件 %s", srcConn.Name, srcConn.Engine, filepath.Base(spec.OutputToken))
			return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil
		}
		if strings.TrimSpace(spec.TargetConnectionID) == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据传输任务需要指定目标数据库连接")
		}
		tgtConn, err := m.store.GetDbConnection(ctx, spec.TargetConnectionID)
		if err != nil {
			return ValidateResult{}, err
		}
		if tgtConn.ReadOnly {
			return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行数据传输")
		}
		tgtIsNoSQL := tgtConn.Engine == "redis" || tgtConn.Engine == "mongodb" || tgtConn.Engine == "elasticsearch"
		if srcIsNoSQL || tgtIsNoSQL {
			if !((srcConn.Engine == "mongodb" && tgtConn.Engine == "mongodb") || (srcConn.Engine == "redis" && tgtConn.Engine == "redis")) {
				return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "跨库数据传输仅支持 SQL→SQL、MongoDB→MongoDB 或 Redis→Redis")
			}
		}
		if tgtConn.EnvTag == "prod" {
			warnings = append(warnings, "目标连接已标记为生产环境（prod），数据传输将直接写入目标库")
		}
		if spec.TransferOptions != nil && spec.TransferOptions.DropTarget {
			warnings = append(warnings, "已启用 dropTarget：传输前将覆盖/删除目标库同名对象")
		}
		summary := fmt.Sprintf("将从「%s」（%s）传输对象与数据到「%s」（%s）", srcConn.Name, srcConn.Engine, tgtConn.Name, tgtConn.Engine)
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil

	case "schema_sync":
		plan, err := m.resolveSchemaSyncPlan(spec)
		if err != nil {
			return ValidateResult{}, err
		}
		toFile := spec.SchemaSyncOptions != nil && spec.SchemaSyncOptions.ToSQLFile
		if toFile {
			if strings.TrimSpace(spec.OutputToken) == "" {
				return ValidateResult{}, rpc.Error("BAD_PARAMS", "导出结构同步脚本需要指定输出文件 outputToken")
			}
			summary := fmt.Sprintf("将导出 %d 条结构同步 DDL 到 %s（不修改数据库）", len(plan.steps), filepath.Base(spec.OutputToken))
			return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil
		}
		var targetLabels []string
		if plan.writesTarget || (!plan.writesSource && !plan.writesTarget) {
			if plan.targetConnID == "" {
				return ValidateResult{}, rpc.Error("BAD_PARAMS", "结构同步需要指定目标数据库连接")
			}
			tgtConn, cErr := m.store.GetDbConnection(ctx, plan.targetConnID)
			if cErr != nil {
				return ValidateResult{}, cErr
			}
			if tgtConn.ReadOnly {
				return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行结构同步")
			}
			if tgtConn.EnvTag == "prod" {
				warnings = append(warnings, "目标连接已标记为生产环境（prod），结构同步将直接变更线上表结构")
			}
			targetLabels = append(targetLabels, fmt.Sprintf("目标「%s」（%s）", tgtConn.Name, tgtConn.Engine))
		}
		if plan.writesSource {
			if plan.sourceConnID == "" {
				return ValidateResult{}, rpc.Error("BAD_PARAMS", "反向/双向结构同步需要指定源数据库连接")
			}
			srcConn, cErr := m.store.GetDbConnection(ctx, plan.sourceConnID)
			if cErr != nil {
				return ValidateResult{}, cErr
			}
			if srcConn.ReadOnly {
				return ValidateResult{}, rpc.Error("DB_READ_ONLY", "源数据库连接处于只读模式，禁止执行反向/双向结构同步")
			}
			if srcConn.EnvTag == "prod" {
				warnings = append(warnings, "源连接已标记为生产环境（prod），反向/双向结构同步将直接变更源库线上表结构")
			}
			targetLabels = append(targetLabels, fmt.Sprintf("源「%s」（%s）", srcConn.Name, srcConn.Engine))
		}
		summary := fmt.Sprintf("将在%s上按序执行 %d 条结构同步 DDL", strings.Join(targetLabels, " 与 "), len(plan.steps))
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil

	case "data_sync":
		if spec.DataSyncOptions == nil || len(spec.DataSyncOptions.Tables) == 0 {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据同步任务需要指定待同步表配置（dataSyncOptions.tables）")
		}
		srcID := spec.SourceConnectionID
		tgtID := spec.TargetConnectionID
		var cachedPlan *syncengine.CachedPlan
		if strings.TrimSpace(spec.DataSyncOptions.PlanID) != "" && m.plans != nil {
			if cp, ok := m.plans.Get(strings.TrimSpace(spec.DataSyncOptions.PlanID)); ok {
				cachedPlan = cp
				if srcID == "" {
					srcID = cp.SourceConnectionID
				}
				if tgtID == "" {
					tgtID = cp.TargetConnectionID
				}
			}
		}
		if srcID == "" || tgtID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据同步任务需要同时指定源连接与目标连接")
		}
		srcConn, err := m.store.GetDbConnection(ctx, srcID)
		if err != nil {
			return ValidateResult{}, err
		}
		tgtConn, err := m.store.GetDbConnection(ctx, tgtID)
		if err != nil {
			return ValidateResult{}, err
		}
		if srcConn.Engine == "redis" || srcConn.Engine == "mongodb" || tgtConn.Engine == "redis" || tgtConn.Engine == "mongodb" {
			return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "数据同步仅支持关系型 SQL 引擎")
		}
		if spec.DataSyncOptions.ToSQLFile {
			if strings.TrimSpace(spec.OutputToken) == "" {
				return ValidateResult{}, rpc.Error("BAD_PARAMS", "导出数据同步 SQL 脚本需要指定输出文件 outputToken")
			}
			summary := fmt.Sprintf("将生成 %d 张表的增量数据同步 SQL 到 %s", len(spec.DataSyncOptions.Tables), filepath.Base(spec.OutputToken))
			return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil
		}
		writesTarget, writesSource := dataSyncWriteSides(*spec.DataSyncOptions, cachedPlan)
		if writesTarget {
			if tgtConn.ReadOnly {
				return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行数据同步")
			}
			if tgtConn.EnvTag == "prod" {
				warnings = append(warnings, "目标连接已标记为生产环境（prod），数据同步将直接增改删目标数据")
			}
		}
		if writesSource {
			if srcConn.ReadOnly {
				return ValidateResult{}, rpc.Error("DB_READ_ONLY", "源数据库连接处于只读模式，禁止执行反向/双向数据同步")
			}
			if srcConn.EnvTag == "prod" {
				warnings = append(warnings, "源连接已标记为生产环境（prod），反向/双向数据同步将直接增改删源库数据")
			}
		}
		summary := fmt.Sprintf("将在「%s」与「%s」之间流式同步 %d 张表数据", srcConn.Name, tgtConn.Name, len(spec.DataSyncOptions.Tables))
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil

	case "data_gen":
		if spec.DataGenOptions == nil || len(spec.DataGenOptions.Tables) == 0 {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据生成任务需要配置 dataGenOptions.tables")
		}
		if err := datagen.ValidateTableRules(spec.DataGenOptions.Tables); err != nil {
			return ValidateResult{}, err
		}
		connID := m.dataGenTargetConnID(spec)
		if connID == "" {
			return ValidateResult{}, rpc.Error("BAD_PARAMS", "数据生成任务需要指定目标数据库连接")
		}
		conn, err := m.store.GetDbConnection(ctx, connID)
		if err != nil {
			return ValidateResult{}, err
		}
		if conn.Engine == "redis" || conn.Engine == "mongodb" {
			return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "数据生成仅支持关系型 SQL 引擎")
		}
		var totalRows int64
		for _, t := range spec.DataGenOptions.Tables {
			totalRows += int64(t.RowCount)
		}
		if spec.DataGenOptions.ToSQLFile {
			if strings.TrimSpace(spec.OutputToken) == "" {
				return ValidateResult{}, rpc.Error("BAD_PARAMS", "导出生成数据 SQL 文件需要指定输出路径 outputToken")
			}
			summary := fmt.Sprintf("将按外键拓扑顺序生成 %d 张表共 %d 行模拟数据到 SQL 文件 %s", len(spec.DataGenOptions.Tables), totalRows, filepath.Base(spec.OutputToken))
			return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: false}, nil
		}
		if conn.ReadOnly {
			return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止写入生成数据")
		}
		if strings.EqualFold(conn.EnvTag, "prod") {
			warnings = append(warnings, "目标连接已标记为生产环境（prod），写入模拟数据前必须显式确认 dataGenOptions.prodConfirmed: true")
		}
		summary := fmt.Sprintf("将按外键拓扑顺序向连接「%s」（%s）生成 %d 张表共 %d 行模拟数据", conn.Name, conn.Engine, len(spec.DataGenOptions.Tables), totalRows)
		return ValidateResult{OK: true, Summary: summary, Warnings: warnings, Destructive: true}, nil

	default:
		return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", fmt.Sprintf("当前阶段不支持的数据库任务类型：%s", spec.Kind))
	}
}

func (m *Manager) validateRemoteJob(ctx context.Context, spec JobSpec) (ValidateResult, error) {
	if m.remoteRunner == nil {
		return ValidateResult{}, rpc.Error("INTERNAL", "远端主机 SSH 服务未就绪")
	}
	var connID, remoteHostID, remotePath string
	var err error
	if spec.Kind == "restore" {
		mode := strings.ToLower(strings.TrimSpace(spec.Mode))
		if mode == "" && spec.RestoreOptions != nil {
			mode = strings.ToLower(strings.TrimSpace(spec.RestoreOptions.Mode))
		}
		if mode == "extract_sql" {
			return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "远端主机快照暂不支持 extract_sql 提取模式，仅支持直接执行还原")
		}
		connID, remoteHostID, remotePath, err = m.resolveRemoteRestoreTarget(ctx, spec)
		if err != nil {
			return ValidateResult{}, err
		}
	} else {
		connID = spec.SourceConnectionID
		remoteHostID = spec.RemoteHostID
		remotePath, err = validateRemotePath(spec.RemotePath)
		if err != nil {
			return ValidateResult{}, err
		}
	}
	if connID == "" {
		return ValidateResult{}, rpc.Error("BAD_PARAMS", "远端任务需要指定关联数据库连接")
	}
	conn, err := m.store.GetDbConnection(ctx, connID)
	if err != nil {
		return ValidateResult{}, err
	}
	switch conn.Engine {
	case "mysql", "mariadb", "postgresql", "mongodb":
	default:
		return ValidateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "远端主机原生 Dump 加速支持 MySQL/MariaDB、PostgreSQL 与 MongoDB")
	}
	if spec.Kind == "restore" && conn.ReadOnly {
		return ValidateResult{}, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止远端还原")
	}
	specCopy := spec
	if remoteHostID != "" {
		specCopy.RemoteHostID = remoteHostID
	}
	host, err := m.resolveRemoteHost(ctx, specCopy, conn)
	if err != nil {
		return ValidateResult{}, err
	}
	destructive := spec.Kind == "restore"
	summary := fmt.Sprintf("将在远端主机「%s」使用原生工具执行 %s（路径：%s）", host.Name, spec.Kind, remotePath)
	return ValidateResult{OK: true, Summary: summary, Destructive: destructive}, nil
}

// Start validates, idempotently persists, and asynchronously runs a database job.
func (m *Manager) Start(ctx context.Context, spec JobSpec) (state.DbJob, error) {
	val, err := m.Validate(ctx, spec)
	if err != nil {
		return state.DbJob{}, err
	}
	// Production safety guard for data_gen: MUST reject with DB_CONFIRMATION_REQUIRED if envTag == 'prod' and !prodConfirmed.
	if spec.Kind == "data_gen" && (spec.DataGenOptions == nil || !spec.DataGenOptions.ToSQLFile) {
		connID := m.dataGenTargetConnID(spec)
		if conn, cErr := m.store.GetDbConnection(ctx, connID); cErr == nil && strings.EqualFold(conn.EnvTag, "prod") {
			if spec.DataGenOptions == nil || !spec.DataGenOptions.ProdConfirmed {
				return state.DbJob{}, rpc.Error("DB_CONFIRMATION_REQUIRED", "目标连接为生产环境（prod），写入模拟数据必须显式确认 dataGenOptions.prodConfirmed: true")
			}
		}
	}
	if isWriteJobSpec(spec) && !spec.Confirmed {
		return state.DbJob{}, rpc.Error("DB_CONFIRM_REQUIRED", "执行写入类数据库后台任务前请显式确认")
	}

	// Sanitize spec before persisting (never store plaintext credentials or full local paths).
	sanitizedSpec := map[string]any{
		"kind":               spec.Kind,
		"sourceConnectionId": spec.SourceConnectionID,
		"targetConnectionId": spec.TargetConnectionID,
		"databaseName":       spec.DatabaseName,
		"schemaName":         spec.SchemaName,
		"objectsCount":       len(spec.Objects),
		"executionLocation":  spec.ExecutionLocation,
		"remoteHostId":       spec.RemoteHostID,
		"mode":               spec.Mode,
		"continueOnError":    spec.ContinueOnError,
	}
	if spec.SourceToken != "" {
		sanitizedSpec["sourceName"] = filepath.Base(spec.SourceToken)
	}
	if spec.OutputToken != "" {
		sanitizedSpec["outputName"] = filepath.Base(spec.OutputToken)
	}
	errOut := strings.TrimSpace(spec.ErrorOutputToken)
	if errOut == "" && spec.ImportOptions != nil {
		errOut = strings.TrimSpace(spec.ImportOptions.ErrorOutputToken)
	}
	if errOut != "" {
		sanitizedSpec["errorOutputName"] = filepath.Base(errOut)
	}
	specBytes, _ := json.Marshal(sanitizedSpec)

	jobRecord := state.DbJob{
		Kind:         spec.Kind,
		ProfileID:    spec.ProfileID,
		SourceConnID: spec.SourceConnectionID,
		TargetConnID: spec.TargetConnectionID,
		State:        state.DbJobStateQueued,
		Stage:        "queued",
		Percent:      0,
		Message:      val.Summary,
		SpecJSON:     specBytes,
	}

	created, existing, err := m.store.CreateDbJob(ctx, spec.RequestKey, jobRecord)
	if err != nil {
		return state.DbJob{}, err
	}
	if existing {
		return created, nil
	}

	// Commit already succeeded in CreateDbJob; emit initial queued state.
	m.emitJobState(created)

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		updated, uErr := m.store.UpdateDbJobState(context.Background(), created.ID, state.DbJobStateInterrupted, "interrupted", "核心正在关闭，任务未启动", 0, nil)
		if uErr == nil {
			m.emitJobState(updated)
		}
		return created, nil
	}
	jobCtx, cancel := context.WithCancel(m.lifeCtx)
	rj := &runningJob{id: created.ID, cancel: cancel}
	m.active[created.ID] = rj
	m.wg.Add(1)
	m.mu.Unlock()

	go m.runJob(jobCtx, rj, created, spec)
	return created, nil
}

func (m *Manager) runJob(ctx context.Context, rj *runningJob, initial state.DbJob, spec JobSpec) {
	defer m.wg.Done()
	defer func() {
		rj.cancel()
		m.mu.Lock()
		delete(m.active, rj.id)
		m.mu.Unlock()
	}()

	var err error
	var summary map[string]any
	var warnings int

	switch spec.Kind {
	case "run_sql_file":
		summary, warnings, err = m.executeRunSQLFile(ctx, rj, initial, spec)
	case "dump_sql":
		summary, err = m.executeDumpSQL(ctx, rj, initial, spec)
	case "import":
		summary, warnings, err = m.executeImport(ctx, rj, initial, spec)
	case "export":
		summary, warnings, err = m.executeExport(ctx, rj, initial, spec)
	case "backup":
		summary, err = m.executeBackup(ctx, rj, initial, spec)
	case "restore":
		summary, warnings, err = m.executeRestore(ctx, rj, initial, spec)
	case "transfer":
		summary, warnings, err = m.executeTransfer(ctx, rj, initial, spec)
	case "schema_sync":
		summary, warnings, err = m.executeSchemaSync(ctx, rj, initial, spec)
	case "data_sync":
		summary, warnings, err = m.executeDataSync(ctx, rj, initial, spec)
	case "data_gen":
		summary, warnings, err = m.executeDataGen(ctx, rj, initial, spec)
	default:
		err = rpc.Error("DB_ENGINE_UNSUPPORTED", "不支持的后台任务类型")
	}

	summaryRaw, _ := json.Marshal(summary)

	// Strictly commit terminal state to SQLite FIRST, then emit!
	finalState := state.DbJobStateSucceeded
	finalMsg := "数据库后台任务执行完成"
	var pct float64 = 100

	switch {
	case err != nil && (rj.isCancelRequested() || errors.Is(err, context.Canceled)):
		if m.lifeCtx.Err() != nil && !rj.isCancelRequested() {
			finalState = state.DbJobStateInterrupted
			finalMsg = "本地核心关闭，数据库后台任务已中断，请复查目标状态"
		} else {
			finalState = state.DbJobStateCancelled
			finalMsg = "数据库后台任务已取消"
		}
		pct = 0
	case err != nil:
		finalState = state.DbJobStateFailed
		finalMsg = sqlutil.RedactSQL(err.Error())
		if len(finalMsg) > 512 {
			finalMsg = finalMsg[:512]
		}
		pct = 0
		m.appendLog(initial.ID, "error", "任务失败："+finalMsg)
	case warnings > 0:
		finalState = state.DbJobStateWarning
		finalMsg = fmt.Sprintf("数据库后台任务已完成，包含 %d 条警告/跳过的错误", warnings)
	}

	persistCtx, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	updated, commitErr := m.store.UpdateDbJobState(persistCtx, initial.ID, finalState, finalState, finalMsg, pct, summaryRaw)
	if commitErr != nil {
		// Commit failed -> NEVER emit fake terminal event!
		return
	}
	m.emitJobState(updated)
}

func (m *Manager) transition(jobID, jobState, stage, message string, percent float64) (state.DbJob, bool) {
	persistCtx, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	updated, err := m.store.UpdateDbJobState(persistCtx, jobID, jobState, stage, sqlutil.RedactSQL(message), percent, nil)
	if err != nil {
		return state.DbJob{}, false
	}
	m.emitJobState(updated)
	return updated, true
}

func (m *Manager) appendLog(jobID, level, text string) {
	persistCtx, stop := context.WithTimeout(context.Background(), 10*time.Second)
	defer stop()
	clean := sqlutil.RedactSQL(text)
	_, stamped, err := m.store.AppendDbJobLogs(persistCtx, jobID, []state.DbJobLog{
		{Level: level, Text: clean},
	})
	if err != nil {
		return
	}
	for _, entry := range stamped {
		m.emitter.EmitControl(rpc.Event{
			Topic:  "db.job.log",
			TaskID: jobID,
			Seq:    entry.Seq,
			Data:   entry,
		})
	}
}

func (m *Manager) emitJobState(job state.DbJob) {
	m.emitter.EmitControl(rpc.Event{
		Topic:  "db.job.state",
		TaskID: job.ID,
		Seq:    job.Seq,
		Data:   job,
	})
}

func (m *Manager) emitProgress(job state.DbJob, processedRows, totalRows, processedBytes, totalBytes *int64) {
	m.emitter.EmitControl(rpc.Event{
		Topic:  "db.job.progress",
		TaskID: job.ID,
		Seq:    job.Seq,
		Data: ProgressEventData{
			ID:             job.ID,
			Kind:           job.Kind,
			State:          job.State,
			Stage:          job.Stage,
			Percent:        job.Percent,
			Message:        job.Message,
			ProcessedRows:  processedRows,
			TotalRows:      totalRows,
			ProcessedBytes: processedBytes,
			TotalBytes:     totalBytes,
			UpdatedAt:      job.UpdatedAt,
		},
	})
}

// Cancel transitions an active job to cancelling and aborts its execution context & backend query.
func (m *Manager) Cancel(ctx context.Context, jobID string) error {
	job, err := m.store.GetDbJob(ctx, jobID)
	if err != nil {
		return err
	}
	if !state.IsDbJobActiveState(job.State) {
		return nil
	}
	m.mu.Lock()
	rj, ok := m.active[jobID]
	m.mu.Unlock()

	if updated, err := m.store.UpdateDbJobState(ctx, jobID, state.DbJobStateCancelling, "cancelling", "正在取消数据库后台任务...", job.Percent, nil); err == nil {
		m.emitJobState(updated)
	}
	if ok {
		rj.requestCancel()
	}
	return nil
}

// List forwards filtered job listing (including activeOnly) to state.Store.
func (m *Manager) List(ctx context.Context, filter state.DbJobListFilter) ([]state.DbJob, error) {
	return m.store.ListDbJobs(ctx, filter)
}

// Get returns a job snapshot and paginated logs after afterSeq.
func (m *Manager) Get(ctx context.Context, jobID string, afterSeq int64) (state.DbJobDetail, error) {
	return m.store.GetDbJobDetail(ctx, jobID, afterSeq)
}

// ClearLogs removes persisted logs for a completed/terminal job.
func (m *Manager) ClearLogs(ctx context.Context, jobID string) error {
	updated, err := m.store.ClearDbJobLogs(ctx, jobID)
	if err != nil {
		return err
	}
	m.emitJobState(updated)
	return nil
}

// Close cancels all running jobs and waits for clean shutdown and terminal state persistence.
func (m *Manager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	m.mu.Unlock()

	m.lifeEnd()
	m.wg.Wait()
}
