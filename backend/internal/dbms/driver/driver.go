package driver

import (
	"context"
	"strings"
	"sync"

	"remoteinstaller.local/core/internal/rpc"
)

// Dialect encapsulates engine-specific quoting, type mapping, literals, and completion symbols.
type Dialect interface {
	Engine() string
	QuoteIdent(name string) string
	QuoteTable(database, schema, table string) string
	Placeholder(index int) string
	MapCanonicalType(dbType string) string
	FormatLiteral(v any) string
	BuiltinFunctions() []string
	BuiltinKeywords() []string
}

// MetaIntrospector handles lazy metadata discovery, inspection, DDL inspection, maintenance, dependencies, and completion indexing.
type MetaIntrospector interface {
	ListObjects(ctx context.Context, database, schema, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error)
	InspectObject(ctx context.Context, database, schema, kind, name string) (TableInspect, error)
	GetDDL(ctx context.Context, database, schema, kind, name string) (string, error)
	DropObject(ctx context.Context, database, schema, kind, name string, cascade, ifExists bool) (string, error)
	RenameObject(ctx context.Context, database, schema, kind, name, newName string) (string, error)
	TruncateTable(ctx context.Context, database, schema, name string, cascade, restartIdentity bool) (string, error)
	BuildCompletionIndex(ctx context.Context, connID, database, schema string) (CompletionIndex, error)
	MaintainObject(ctx context.Context, database, schema, objectKind, objectName, action string) (MaintainObjectResult, error)
	Dependencies(ctx context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error)
}

// KVExecutor implements Redis keyspace browsing, mutation, command execution, Pub/Sub, memory analysis, snapshots, cross-instance sync, and server INFO.
type KVExecutor interface {
	ScanKeys(ctx context.Context, db *int, pattern, keyType, cursor string, count int, includeMeta bool) (RedisScanResult, error)
	GetKey(ctx context.Context, db *int, key, cursor, match string, count int, start, stop *int64) (RedisKeyValue, error)
	MutateKey(ctx context.Context, spec RedisMutateSpec, readOnly bool) (*RedisKeyValue, error)
	ExecCommand(ctx context.Context, db *int, command string, args []string, readOnly, confirmedDangerous, isProd bool) (RedisExecResult, error)
	Info(ctx context.Context, section string) (RedisInfoResult, error)
	Subscribe(ctx context.Context, channels, patterns []string, onMessage func(RedisPubSubMessage)) (RedisPubSubSubscribeResult, error)
	Unsubscribe(ctx context.Context, subscriptionID string) (bool, error)
	Publish(ctx context.Context, channel, message string, readOnly bool) (int64, error)
	MemoryAnalyze(ctx context.Context, spec RedisMemoryAnalyzeSpec) (RedisMemoryAnalyzeResult, error)
	Snapshot(ctx context.Context, spec RedisSnapshotSpec, readOnly bool) (RedisSnapshotResult, error)
	KeySync(ctx context.Context, target KVExecutor, opts RedisKeySyncOptions, targetReadOnly bool) (RedisKeySyncResult, error)
}

// DocumentExecutor implements MongoDB document query, aggregation, mutation, indexes, validation, GridFS, collection creation, diff, transfer, and EJSON backup/restore.
type DocumentExecutor interface {
	Find(ctx context.Context, spec MongoFindSpec) (MongoFindResult, error)
	Aggregate(ctx context.Context, spec MongoAggregateSpec, readOnly bool) (MongoAggregateResult, error)
	Mutate(ctx context.Context, spec MongoMutateSpec, readOnly bool) (MongoMutateResult, error)
	Indexes(ctx context.Context, spec MongoIndexesSpec, readOnly bool) ([]MongoIndexInfo, error)
	Validation(ctx context.Context, spec MongoValidationSpec, readOnly bool) (MongoValidationResult, error)
	GridFSList(ctx context.Context, spec MongoGridFSListSpec) ([]MongoGridFSFile, bool, error)
	GridFSUpload(ctx context.Context, spec MongoGridFSUploadSpec, readOnly bool) (MongoGridFSFile, error)
	GridFSDownload(ctx context.Context, spec MongoGridFSDownloadSpec) (int64, string, error)
	GridFSDelete(ctx context.Context, spec MongoGridFSDeleteSpec, readOnly bool) (bool, error)
	CreateCollection(ctx context.Context, spec MongoCreateCollectionSpec, readOnly bool) (MongoCreateCollectionResult, error)
	DiffCollection(ctx context.Context, target DocumentExecutor, opts MongoDiffOptions) (MongoDiffResult, error)
	TransferCollection(ctx context.Context, target DocumentExecutor, opts MongoTransferOptions, targetReadOnly bool) (MongoTransferResult, error)
	BackupDatabase(ctx context.Context, spec MongoBackupSpec) (MongoBackupResult, error)
	RestoreDatabase(ctx context.Context, spec MongoRestoreSpec, readOnly bool) (MongoRestoreResult, error)
}

// RedisRawExecutor is optionally implemented by KVExecutor to run low-level monitor/ACL commands directly.
type RedisRawExecutor interface {
	RawDo(ctx context.Context, args ...any) (any, error)
	RawConfigGet(ctx context.Context, pattern string) (map[string]string, error)
}

// MongoCommandRunner is optionally implemented by DocumentExecutor to run database admin/monitor commands.
type MongoCommandRunner interface {
	DefaultDatabase() string
	RunCommand(ctx context.Context, database string, cmd any) (map[string]any, error)
}

// Pool represents a small shared connection pool (MetaPool, MaxOpen=4) for browsing & metadata.
type Pool interface {
	Engine() string
	Capabilities() Capabilities
	ServerVersion() string
	Dialect() Dialect
	Ping(ctx context.Context) error
	Introspector() MetaIntrospector
	KV() KVExecutor
	Document() DocumentExecutor
	Close() error
}

// PinnedConn represents a dedicated single underlying connection bound to one dbSessionId.
// It preserves transaction state, savepoints, selected database/schema, and supports dual-layer cancellation.
type PinnedConn interface {
	Engine() string
	Capabilities() Capabilities
	ServerVersion() string
	DatabaseName() string
	SchemaName() string
	ReadOnly() bool
	Dialect() Dialect
	Ping(ctx context.Context) error
	UseDatabase(ctx context.Context, database, schema string) error
	TxBegin(ctx context.Context, readOnly bool, isolationLevel string) error
	TxCommit(ctx context.Context) error
	TxRollback(ctx context.Context, savepoint string) error
	TxSavepoint(ctx context.Context, action, name string) error
	InTransaction() bool
	Savepoints() []string
	Query(ctx context.Context, sqlText string, args ...any) (RowStream, error)
	Exec(ctx context.Context, sqlText string, args ...any) (affected int64, lastInsertID string, err error)
	CancelActive(ctx context.Context) error
	Explain(ctx context.Context, sqlText string, analyze bool, format string) (ExplainResult, error)
	Introspector() MetaIntrospector
	KV() KVExecutor
	Document() DocumentExecutor
	Close() error
}

// BulkInserter is optionally implemented by PinnedConn (PostgreSQL/Kingbase/openGauss via pgx.CopyFrom
// and MSSQL via mssql.CopyIn) to execute native high-throughput bulk streaming loads.
type BulkInserter interface {
	BulkInsert(ctx context.Context, database, schema, table string, columns []string, rows [][]any) (int64, error)
}

// PinnedUnwrapper is implemented by dialect alias wrappers so callers can unwrap the underlying PinnedConn.
type PinnedUnwrapper interface {
	UnwrapPinned() PinnedConn
}

// AsBulkInserter unwraps dialect alias wrappers and returns the native BulkInserter if supported.
func AsBulkInserter(c PinnedConn) (BulkInserter, bool) {
	for c != nil {
		if bi, ok := c.(BulkInserter); ok {
			return bi, true
		}
		u, ok := c.(PinnedUnwrapper)
		if !ok {
			return nil, false
		}
		next := u.UnwrapPinned()
		if next == c {
			return nil, false
		}
		c = next
	}
	return nil, false
}

// Driver is the factory interface implemented by each database engine.
type Driver interface {
	Engine() string
	Capabilities() Capabilities
	Dialect() Dialect
	OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error)
	OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error)
}

var (
	registryMu sync.RWMutex
	registry   = map[string]Driver{}
)

// Register registers a database driver under one or more engine names.
func Register(d Driver, aliases ...string) {
	registryMu.Lock()
	defer registryMu.Unlock()
	registry[strings.ToLower(d.Engine())] = d
	for _, a := range aliases {
		registry[strings.ToLower(a)] = d
	}
}

// Get looks up a registered pure-Go driver by engine identifier.
func Get(engine string) (Driver, error) {
	registryMu.RLock()
	d, ok := registry[strings.ToLower(strings.TrimSpace(engine))]
	registryMu.RUnlock()
	if !ok {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前版本暂不支持该数据库引擎（支持 16 种引擎，含 MySQL/MariaDB/PostgreSQL/SQLite/Redis/SQL Server/Oracle/MongoDB/TiDB/OceanBase/KingbaseES/openGauss/ClickHouse/达梦 DM8/Elasticsearch）")
	}
	return d, nil
}

// BaseSQLFamily maps dialect-compatible engines to their underlying SQL dialect family.
func BaseSQLFamily(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "mysql", "mariadb", "tidb", "oceanbase_mysql":
		return "mysql"
	case "postgresql", "postgres", "pg", "kingbase", "opengauss":
		return "postgresql"
	case "oracle", "oceanbase_oracle":
		return "oracle"
	case "sqlite", "sqlite3":
		return "sqlite"
	case "mssql", "sqlserver":
		return "mssql"
	case "clickhouse":
		return "clickhouse"
	case "dm":
		return "dm"
	default:
		return strings.ToLower(strings.TrimSpace(engine))
	}
}

// DefaultPort returns the standard TCP port for an engine.
func DefaultPort(engine string) int {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "mysql", "mariadb":
		return 3306
	case "postgresql", "opengauss":
		return 5432
	case "redis":
		return 6379
	case "mssql":
		return 1433
	case "oracle":
		return 1521
	case "mongodb":
		return 27017
	case "tidb":
		return 4000
	case "oceanbase_mysql", "oceanbase_oracle":
		return 2881
	case "kingbase":
		return 54321
	case "clickhouse":
		return 8123
	case "dm":
		return 5236
	case "elasticsearch":
		return 9200
	default:
		return 0
	}
}

// DefaultUsername returns a sensible default login username for an engine.
func DefaultUsername(engine string) string {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "mysql", "mariadb", "tidb", "oceanbase_mysql":
		return "root"
	case "postgresql":
		return "postgres"
	case "mssql":
		return "sa"
	case "oracle", "kingbase":
		return "system"
	case "oceanbase_oracle":
		return "SYS"
	case "opengauss":
		return "omm"
	case "clickhouse":
		return "default"
	case "dm":
		return "SYSDBA"
	default:
		return ""
	}
}

// MapCanonicalTypeCommon normalizes common SQL type strings to DbCanonicalType.
func MapCanonicalTypeCommon(dbType string) string {
	t := strings.ToLower(strings.TrimSpace(dbType))
	if idx := strings.IndexByte(t, '('); idx >= 0 {
		t = strings.TrimSpace(t[:idx])
	}
	switch {
	case t == "":
		return "unknown"
	case strings.Contains(t, "unsigned") && (strings.Contains(t, "int") || strings.Contains(t, "serial")):
		return "uint"
	case t == "bool" || t == "boolean" || t == "bit":
		return "bool"
	case strings.Contains(t, "int") || strings.Contains(t, "serial") || t == "year" || t == "pls_integer" || t == "binary_integer":
		return "int"
	case strings.Contains(t, "decimal") || strings.Contains(t, "numeric") || strings.Contains(t, "money") || t == "number":
		return "decimal"
	case strings.Contains(t, "float") || strings.Contains(t, "double") || strings.Contains(t, "real") || strings.Contains(t, "binary_double") || strings.Contains(t, "binary_float"):
		return "float"
	case strings.Contains(t, "json"):
		return "json"
	case strings.Contains(t, "uuid") || t == "uniqueidentifier":
		return "uuid"
	case strings.Contains(t, "blob") || strings.Contains(t, "binary") || strings.Contains(t, "bytea") || strings.Contains(t, "raw") || t == "image" || t == "bfile" || t == "rowversion":
		return "binary"
	case strings.Contains(t, "timestamp"):
		return "timestamp"
	case strings.Contains(t, "datetime") || t == "smalldatetime":
		return "datetime"
	case t == "date":
		return "date"
	case strings.HasPrefix(t, "time"):
		return "time"
	case strings.Contains(t, "enum") || strings.Contains(t, "set"):
		return "enum"
	case strings.Contains(t, "geom") || strings.Contains(t, "geog") || strings.Contains(t, "point") || strings.Contains(t, "polygon") || strings.Contains(t, "line"):
		return "geo"
	case strings.HasSuffix(t, "[]") || strings.Contains(t, "array"):
		return "array"
	case strings.Contains(t, "text") || strings.Contains(t, "clob") || strings.Contains(t, "xml") || t == "long":
		return "text"
	case strings.Contains(t, "char") || strings.Contains(t, "string") || strings.Contains(t, "citext") || strings.Contains(t, "name") || t == "rowid" || t == "urowid" || t == "sysname":
		return "string"
	default:
		return "unknown"
	}
}
