// Package driver defines the unified multi-engine database driver interfaces,
// canonical metadata/query/data DTOs, and pure-Go engine implementations
// (SQLite, MySQL/MariaDB, PostgreSQL, Redis).
package driver

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"

	"remoteinstaller.local/core/internal/dbms/netx"
)

const (
	MaxChunkBytes     = 512 * 1024
	InlineTextLimit   = 16 * 1024
	InlineBinaryLimit = 8 * 1024
)

// EngineOptions mirrors DbEngineOptions in packages/protocol/index.ts.
type EngineOptions struct {
	MySQL             *MySQLOptions           `json:"mysql,omitempty"`
	MariaDB           *MySQLOptions           `json:"mariadb,omitempty"`
	PostgreSQL        *PostgresOptions        `json:"postgresql,omitempty"`
	SQLite            *SQLiteOptions          `json:"sqlite,omitempty"`
	Redis             *RedisOptions           `json:"redis,omitempty"`
	MSSQL             *MSSQLOptions           `json:"mssql,omitempty"`
	Oracle            *OracleOptions          `json:"oracle,omitempty"`
	MongoDB           *MongoOptions           `json:"mongodb,omitempty"`
	TiDB              *TiDBOptions            `json:"tidb,omitempty"`
	OceanBaseMySQL    *OceanBaseMySQLOptions  `json:"oceanbaseMysql,omitempty"`
	OceanBaseOracle   *OceanBaseOracleOptions `json:"oceanbaseOracle,omitempty"`
	Kingbase          *KingbaseOptions        `json:"kingbase,omitempty"`
	OpenGauss         *OpenGaussOptions       `json:"opengauss,omitempty"`
	ClickHouse        *ClickHouseOptions      `json:"clickhouse,omitempty"`
	DM                *DMOptions              `json:"dm,omitempty"`
	Elasticsearch     *ElasticsearchOptions   `json:"elasticsearch,omitempty"`
	UseGlobalProxy    bool                    `json:"useGlobalProxy,omitempty"`
	KeepAliveSeconds  int                     `json:"keepAliveSeconds,omitempty"`
	DatabaseWhitelist []string                `json:"databaseWhitelist,omitempty"`
	DatabaseBlacklist []string                `json:"databaseBlacklist,omitempty"`
}

// ProxyConfig mirrors DbConnectionProxyConfig in packages/protocol/index.ts.
// Passwords are NEVER serialized in this struct; they live exclusively in state.Store secret slots.
type ProxyConfig struct {
	Enabled     bool   `json:"enabled"`
	Scheme      string `json:"scheme"` // http | https | socks5 | socks5h
	Host        string `json:"host"`
	Port        int    `json:"port"`
	Username    string `json:"username,omitempty"`
	HasPassword bool   `json:"hasPassword,omitempty"`
}

// ConnectionMetaOptions represents the persisted JSON shape stored in db_connections.options_json
// (combining DbEngineOptions with safe top-level connection metadata).
type ConnectionMetaOptions struct {
	EngineOptions
	Proxy               *ProxyConfig `json:"proxy,omitempty"`
	HideSystemDatabases bool         `json:"hideSystemDatabases,omitempty"`
	CloudPreset         string       `json:"cloudPreset,omitempty"`
}

// ParseConnectionMetaOptions decodes options_json safely, extracting EngineOptions and safe metadata.
func ParseConnectionMetaOptions(raw json.RawMessage) ConnectionMetaOptions {
	var out ConnectionMetaOptions
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &out)
	}
	return out
}

type MySQLOptions struct {
	Charset                 string `json:"charset,omitempty"`
	Collation               string `json:"collation,omitempty"`
	Timezone                string `json:"timezone,omitempty"`
	AllowNativePasswords    *bool  `json:"allowNativePasswords,omitempty"`
	AllowCleartextPasswords *bool  `json:"allowCleartextPasswords,omitempty"`
	ConnectTimeoutSeconds   int    `json:"connectTimeoutSeconds,omitempty"`
}

type PostgresOptions struct {
	Schema                string `json:"schema,omitempty"`
	SearchPath            string `json:"searchPath,omitempty"`
	ApplicationName       string `json:"applicationName,omitempty"`
	StatementTimeoutMs    int    `json:"statementTimeoutMs,omitempty"`
	PreferSimpleProtocol  bool   `json:"preferSimpleProtocol,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type SQLiteOptions struct {
	BusyTimeoutMs  int    `json:"busyTimeoutMs,omitempty"`
	ForeignKeys    *bool  `json:"foreignKeys,omitempty"`
	JournalMode    string `json:"journalMode,omitempty"`
	SyncRemoteWal  bool   `json:"syncRemoteWal,omitempty"`
	RemoteSyncMode string `json:"remoteSyncMode,omitempty"`
}

type RedisOptions struct {
	Mode                  string   `json:"mode,omitempty"`
	DB                    int      `json:"db,omitempty"`
	SentinelMaster        string   `json:"sentinelMaster,omitempty"`
	SentinelAddresses     []string `json:"sentinelAddresses,omitempty"`
	ClusterAddresses      []string `json:"clusterAddresses,omitempty"`
	KeySeparator          string   `json:"keySeparator,omitempty"`
	ProtocolVersion       int      `json:"protocolVersion,omitempty"`
	ConnectTimeoutSeconds int      `json:"connectTimeoutSeconds,omitempty"`
}

type MSSQLOptions struct {
	Auth                   string `json:"auth,omitempty"`
	Instance               string `json:"instance,omitempty"`
	Encrypt                string `json:"encrypt,omitempty"`
	TrustServerCertificate *bool  `json:"trustServerCertificate,omitempty"`
	ApplicationIntent      string `json:"applicationIntent,omitempty"`
	Schema                 string `json:"schema,omitempty"`
	PacketSize             int    `json:"packetSize,omitempty"`
	MultiSubnetFailover    bool   `json:"multiSubnetFailover,omitempty"`
	ConnectTimeoutSeconds  int    `json:"connectTimeoutSeconds,omitempty"`
}

type OracleOptions struct {
	ServiceName           string `json:"serviceName,omitempty"`
	SID                   string `json:"sid,omitempty"`
	Role                  string `json:"role,omitempty"`
	Schema                string `json:"schema,omitempty"`
	PrefetchRows          int    `json:"prefetchRows,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type MongoOptions struct {
	SRV                   bool   `json:"srv,omitempty"`
	ReplicaSet            string `json:"replicaSet,omitempty"`
	AuthSource            string `json:"authSource,omitempty"`
	AuthMechanism         string `json:"authMechanism,omitempty"`
	DirectConnection      *bool  `json:"directConnection,omitempty"`
	ReadPreference        string `json:"readPreference,omitempty"`
	MaxPoolSize           int    `json:"maxPoolSize,omitempty"`
	RetryWrites           *bool  `json:"retryWrites,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type TiDBOptions struct {
	Charset               string `json:"charset,omitempty"`
	Collation             string `json:"collation,omitempty"`
	Timezone              string `json:"timezone,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type OceanBaseMySQLOptions struct {
	Tenant                string `json:"tenant,omitempty"`
	Cluster               string `json:"cluster,omitempty"`
	Charset               string `json:"charset,omitempty"`
	Timezone              string `json:"timezone,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type OceanBaseOracleOptions struct {
	Tenant                string `json:"tenant,omitempty"`
	Cluster               string `json:"cluster,omitempty"`
	ServiceName           string `json:"serviceName,omitempty"`
	Schema                string `json:"schema,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type KingbaseOptions struct {
	Schema                string `json:"schema,omitempty"`
	SearchPath            string `json:"searchPath,omitempty"`
	CompatibleMode        string `json:"compatibleMode,omitempty"`
	ApplicationName       string `json:"applicationName,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type OpenGaussOptions struct {
	Schema                string `json:"schema,omitempty"`
	SearchPath            string `json:"searchPath,omitempty"`
	CompatibleMode        string `json:"compatibleMode,omitempty"`
	ApplicationName       string `json:"applicationName,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type ClickHouseOptions struct {
	HTTPScheme            string `json:"httpScheme,omitempty"`
	Compress              bool   `json:"compress,omitempty"`
	MaxExecutionTimeSec   int    `json:"maxExecutionTimeSec,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type DMOptions struct {
	Schema                string `json:"schema,omitempty"`
	CompatibleMode        string `json:"compatibleMode,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

type ElasticsearchOptions struct {
	Scheme                string `json:"scheme,omitempty"`
	APIKeyMode            bool   `json:"apiKeyMode,omitempty"`
	IndexPattern          string `json:"indexPattern,omitempty"`
	RequestTimeoutSec     int    `json:"requestTimeoutSec,omitempty"`
	ConnectTimeoutSeconds int    `json:"connectTimeoutSeconds,omitempty"`
}

// DriverDescriptor mirrors DbDriverDescriptor in packages/protocol/index.ts.
type DriverDescriptor struct {
	Engine       string       `json:"engine"`
	Label        string       `json:"label"`
	Category     string       `json:"category"`
	DefaultPort  int          `json:"defaultPort"`
	SupportLevel string       `json:"supportLevel"`
	WireFamily   string       `json:"wireFamily"`
	Notes        string       `json:"notes,omitempty"`
	Capabilities Capabilities `json:"capabilities"`
}

// ResolvedConfig carries resolved non-persisted runtime parameters into a driver.
// Secrets stay strictly in memory and are never serialized.
type ResolvedConfig struct {
	ConnectionID          string
	ConnectionName        string
	Engine                string
	DialectVariant        string
	EnvTag                string
	ReadOnly              bool
	SafeMode              bool
	Host                  string
	Port                  int
	DatabaseName          string
	SchemaName            string
	FilePath              string
	RemoteFilePath        string
	ManagedRemoteSnapshot bool
	Username              string
	Password              string
	AuthMode              string
	TLSMode               string
	Options               EngineOptions
	Proxy                 *ProxyConfig
	HideSystemDatabases   bool
	CloudPreset           string
	DataDir               string
	Dialer                *netx.DialerHandle
	TimeoutSeconds        int
}

// Capabilities mirrors DbConnectionCapabilities in packages/protocol/index.ts.
type Capabilities struct {
	Transactions      bool `json:"transactions"`
	Savepoints        bool `json:"savepoints"`
	Schemas           bool `json:"schemas"`
	Views             bool `json:"views"`
	MaterializedViews bool `json:"materializedViews"`
	Routines          bool `json:"routines"`
	Triggers          bool `json:"triggers"`
	Events            bool `json:"events"`
	Sequences         bool `json:"sequences"`
	Explain           bool `json:"explain"`
	KillQuery         bool `json:"killQuery"`
	ServerMonitor     bool `json:"serverMonitor"`
	UserAdmin         bool `json:"userAdmin"`
	InlineEdit        bool `json:"inlineEdit"`
	DDLDesign         bool `json:"ddlDesign"`
	NoSQLDocument     bool `json:"nosqlDocument"`
	NoSQLKeyValue     bool `json:"nosqlKeyValue"`
	SupportsReadOnly  bool `json:"supportsReadOnly"`
}

type ObjectRef struct {
	ConnectionID string `json:"connectionId,omitempty"`
	SessionID    string `json:"sessionId,omitempty"`
	Database     string `json:"database,omitempty"`
	Schema       string `json:"schema,omitempty"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
}

type ObjectSummary struct {
	Kind             string         `json:"kind"`
	Name             string         `json:"name"`
	Database         string         `json:"database,omitempty"`
	Schema           string         `json:"schema,omitempty"`
	Engine           string         `json:"engine,omitempty"`
	RowCountEstimate *int64         `json:"rowCountEstimate,omitempty"`
	DataBytes        *int64         `json:"dataBytes,omitempty"`
	IndexBytes       *int64         `json:"indexBytes,omitempty"`
	Collation        string         `json:"collation,omitempty"`
	Comment          string         `json:"comment,omitempty"`
	CreatedAt        string         `json:"createdAt,omitempty"`
	UpdatedAt        string         `json:"updatedAt,omitempty"`
	Extra            map[string]any `json:"extra,omitempty"`
}

type ColumnDef struct {
	Name            string  `json:"name"`
	PreviousName    string  `json:"previousName,omitempty"`
	Type            string  `json:"type"`
	CanonicalType   string  `json:"canonicalType,omitempty"`
	Nullable        bool    `json:"nullable"`
	DefaultValue    *string `json:"defaultValue,omitempty"`
	DefaultIsExpr   bool    `json:"defaultIsExpr,omitempty"`
	OnUpdate        string  `json:"onUpdate,omitempty"`
	PrimaryKey      bool    `json:"primaryKey,omitempty"`
	AutoIncrement   bool    `json:"autoIncrement,omitempty"`
	Unique          bool    `json:"unique,omitempty"`
	Unsigned        bool    `json:"unsigned,omitempty"`
	Zerofill        bool    `json:"zerofill,omitempty"`
	Length          *int    `json:"length,omitempty"`
	Precision       *int    `json:"precision,omitempty"`
	Scale           *int    `json:"scale,omitempty"`
	Charset         string  `json:"charset,omitempty"`
	Collation       string  `json:"collation,omitempty"`
	GeneratedExpr   string  `json:"generatedExpr,omitempty"`
	GeneratedStored bool    `json:"generatedStored,omitempty"`
	Comment         string  `json:"comment,omitempty"`
	OrdinalPosition int     `json:"ordinalPosition,omitempty"`
	AfterColumn     string  `json:"afterColumn,omitempty"`
}

type IndexDef struct {
	Name              string   `json:"name"`
	Columns           []string `json:"columns"`
	Unique            bool     `json:"unique"`
	Primary           bool     `json:"primary,omitempty"`
	Method            string   `json:"method,omitempty"`
	WhereClause       string   `json:"whereClause,omitempty"`
	IncludeColumns    []string `json:"includeColumns,omitempty"`
	DescendingColumns []string `json:"descendingColumns,omitempty"`
	Tablespace        string   `json:"tablespace,omitempty"`
	Comment           string   `json:"comment,omitempty"`
}

type ForeignKeyDef struct {
	Name              string   `json:"name"`
	Columns           []string `json:"columns"`
	RefDatabase       string   `json:"refDatabase,omitempty"`
	RefSchema         string   `json:"refSchema,omitempty"`
	RefTable          string   `json:"refTable"`
	RefColumns        []string `json:"refColumns"`
	OnUpdate          string   `json:"onUpdate,omitempty"`
	OnDelete          string   `json:"onDelete,omitempty"`
	MatchType         string   `json:"matchType,omitempty"`
	Deferrable        bool     `json:"deferrable,omitempty"`
	InitiallyDeferred bool     `json:"initiallyDeferred,omitempty"`
}

type CheckConstraintDef struct {
	Name       string `json:"name"`
	Expression string `json:"expression"`
	Enforced   *bool  `json:"enforced,omitempty"`
}

type TriggerDef struct {
	Name          string `json:"name"`
	TableName     string `json:"tableName,omitempty"`
	Timing        string `json:"timing"`
	Event         string `json:"event"`
	Statement     string `json:"statement"`
	ForEachRow    *bool  `json:"forEachRow,omitempty"`
	WhenCondition string `json:"whenCondition,omitempty"`
	Enabled       *bool  `json:"enabled,omitempty"`
	Comment       string `json:"comment,omitempty"`
}

type ViewDef struct {
	Name         string   `json:"name"`
	QuerySQL     string   `json:"querySql"`
	Materialized bool     `json:"materialized,omitempty"`
	OrReplace    bool     `json:"orReplace,omitempty"`
	Algorithm    string   `json:"algorithm,omitempty"`
	Security     string   `json:"security,omitempty"`
	CheckOption  string   `json:"checkOption,omitempty"`
	Columns      []string `json:"columns,omitempty"`
	Comment      string   `json:"comment,omitempty"`
}

type RoutineParam struct {
	Name         string `json:"name"`
	Mode         string `json:"mode,omitempty"`
	Type         string `json:"type"`
	DefaultValue string `json:"defaultValue,omitempty"`
}

type RoutineDef struct {
	Kind          string         `json:"kind"`
	Name          string         `json:"name"`
	Params        []RoutineParam `json:"params,omitempty"`
	ReturnType    string         `json:"returnType,omitempty"`
	Language      string         `json:"language,omitempty"`
	Body          string         `json:"body"`
	Deterministic bool           `json:"deterministic,omitempty"`
	Security      string         `json:"security,omitempty"`
	OrReplace     bool           `json:"orReplace,omitempty"`
	Comment       string         `json:"comment,omitempty"`
}

type EventDef struct {
	Name         string `json:"name"`
	Schedule     string `json:"schedule"`
	Body         string `json:"body"`
	Status       string `json:"status,omitempty"`
	OnCompletion string `json:"onCompletion,omitempty"`
	Starts       string `json:"starts,omitempty"`
	Ends         string `json:"ends,omitempty"`
	Comment      string `json:"comment,omitempty"`
}

type SequenceDef struct {
	Name         string `json:"name"`
	DataType     string `json:"dataType,omitempty"`
	StartWith    *int64 `json:"startWith,omitempty"`
	IncrementBy  *int64 `json:"incrementBy,omitempty"`
	MinValue     *int64 `json:"minValue,omitempty"`
	MaxValue     *int64 `json:"maxValue,omitempty"`
	CacheSize    *int64 `json:"cacheSize,omitempty"`
	Cycle        bool   `json:"cycle,omitempty"`
	OwnedBy      string `json:"ownedBy,omitempty"`
	RestartWith  *int64 `json:"restartWith,omitempty"`
	CurrentValue *int64 `json:"currentValue,omitempty"`
	IsCalled     *bool  `json:"isCalled,omitempty"`
	Comment      string `json:"comment,omitempty"`
}

type PartitionDef struct {
	Name             string         `json:"name"`
	Method           string         `json:"method,omitempty"`
	Expression       string         `json:"expression,omitempty"`
	Values           string         `json:"values,omitempty"`
	Tablespace       string         `json:"tablespace,omitempty"`
	Comment          string         `json:"comment,omitempty"`
	Subpartitions    []PartitionDef `json:"subpartitions,omitempty"`
	RowCountEstimate *int64         `json:"rowCountEstimate,omitempty"`
	DataBytes        *int64         `json:"dataBytes,omitempty"`
}

type TableInspect struct {
	Database               string               `json:"database,omitempty"`
	Schema                 string               `json:"schema,omitempty"`
	Name                   string               `json:"name"`
	Kind                   string               `json:"kind"`
	StorageEngine          string               `json:"storageEngine,omitempty"`
	Charset                string               `json:"charset,omitempty"`
	Collation              string               `json:"collation,omitempty"`
	Comment                string               `json:"comment,omitempty"`
	RowCountEstimate       *int64               `json:"rowCountEstimate,omitempty"`
	DataBytes              *int64               `json:"dataBytes,omitempty"`
	IndexBytes             *int64               `json:"indexBytes,omitempty"`
	AutoIncrement          *int64               `json:"autoIncrement,omitempty"`
	RowFormat              string               `json:"rowFormat,omitempty"`
	Tablespace             string               `json:"tablespace,omitempty"`
	Compression            string               `json:"compression,omitempty"`
	Fillfactor             *int                 `json:"fillfactor,omitempty"`
	Unlogged               bool                 `json:"unlogged,omitempty"`
	WithoutRowID           bool                 `json:"withoutRowId,omitempty"`
	Strict                 bool                 `json:"strict,omitempty"`
	PartitionStrategy      string               `json:"partitionStrategy,omitempty"`
	PartitionExpression    string               `json:"partitionExpression,omitempty"`
	SubpartitionStrategy   string               `json:"subpartitionStrategy,omitempty"`
	SubpartitionExpression string               `json:"subpartitionExpression,omitempty"`
	Partitions             []PartitionDef       `json:"partitions,omitempty"`
	Columns                []ColumnDef          `json:"columns"`
	PrimaryKey             []string             `json:"primaryKey"`
	Indexes                []IndexDef           `json:"indexes"`
	ForeignKeys            []ForeignKeyDef      `json:"foreignKeys"`
	Checks                 []CheckConstraintDef `json:"checks"`
	Triggers               []TriggerDef         `json:"triggers"`
	View                   *ViewDef             `json:"view,omitempty"`
	Routine                *RoutineDef          `json:"routine,omitempty"`
	Event                  *EventDef            `json:"event,omitempty"`
	Sequence               *SequenceDef         `json:"sequence,omitempty"`
	DDL                    string               `json:"ddl,omitempty"`
	Definition             string               `json:"definition,omitempty"`
}

type DDLColumnChange struct {
	Op          string     `json:"op"`
	ColumnName  string     `json:"columnName"`
	NewName     string     `json:"newName,omitempty"`
	Column      *ColumnDef `json:"column,omitempty"`
	AfterColumn string     `json:"afterColumn,omitempty"`
	First       bool       `json:"first,omitempty"`
}

type DDLChangeSpec struct {
	Action                 string              `json:"action"`
	Database               string              `json:"database,omitempty"`
	Schema                 string              `json:"schema,omitempty"`
	ObjectKind             string              `json:"objectKind,omitempty"`
	ObjectName             string              `json:"objectName,omitempty"`
	NewName                string              `json:"newName,omitempty"`
	Table                  *TableInspect       `json:"table,omitempty"`
	PreviousTable          *TableInspect       `json:"previousTable,omitempty"`
	ColumnChanges          []DDLColumnChange   `json:"columnChanges,omitempty"`
	Definition             string              `json:"definition,omitempty"`
	Charset                string              `json:"charset,omitempty"`
	Collation              string              `json:"collation,omitempty"`
	Comment                string              `json:"comment,omitempty"`
	StorageEngine          string              `json:"storageEngine,omitempty"`
	AutoIncrement          *int64              `json:"autoIncrement,omitempty"`
	RowFormat              string              `json:"rowFormat,omitempty"`
	Tablespace             string              `json:"tablespace,omitempty"`
	Compression            string              `json:"compression,omitempty"`
	Fillfactor             *int                `json:"fillfactor,omitempty"`
	Unlogged               *bool               `json:"unlogged,omitempty"`
	WithoutRowID           *bool               `json:"withoutRowId,omitempty"`
	Strict                 *bool               `json:"strict,omitempty"`
	PartitionStrategy      string              `json:"partitionStrategy,omitempty"`
	PartitionExpression    string              `json:"partitionExpression,omitempty"`
	SubpartitionStrategy   string              `json:"subpartitionStrategy,omitempty"`
	SubpartitionExpression string              `json:"subpartitionExpression,omitempty"`
	Partitions             []PartitionDef      `json:"partitions,omitempty"`
	Concurrently           bool                `json:"concurrently,omitempty"`
	WithData               *bool               `json:"withData,omitempty"`
	Enabled                *bool               `json:"enabled,omitempty"`
	SequenceValue          *int64              `json:"sequenceValue,omitempty"`
	SequenceIsCalled       *bool               `json:"sequenceIsCalled,omitempty"`
	PackageSpec            string              `json:"packageSpec,omitempty"`
	PackageBody            string              `json:"packageBody,omitempty"`
	SynonymTarget          string              `json:"synonymTarget,omitempty"`
	IsPublic               bool                `json:"isPublic,omitempty"`
	Index                  *IndexDef           `json:"index,omitempty"`
	ForeignKey             *ForeignKeyDef      `json:"foreignKey,omitempty"`
	CheckConstraint        *CheckConstraintDef `json:"checkConstraint,omitempty"`
	Trigger                *TriggerDef         `json:"trigger,omitempty"`
	View                   *ViewDef            `json:"view,omitempty"`
	Routine                *RoutineDef         `json:"routine,omitempty"`
	Event                  *EventDef           `json:"event,omitempty"`
	Sequence               *SequenceDef        `json:"sequence,omitempty"`
	OrReplace              bool                `json:"orReplace,omitempty"`
	IfNotExists            bool                `json:"ifNotExists,omitempty"`
	SQL                    string              `json:"sql,omitempty"`
}

type DDLPreview struct {
	Statements  []string `json:"statements"`
	SQL         string   `json:"sql"`
	Destructive bool     `json:"destructive"`
	Warnings    []string `json:"warnings"`
}

type MaintainObjectResult struct {
	OK        bool             `json:"ok"`
	Action    string           `json:"action"`
	Summary   string           `json:"summary"`
	ElapsedMs int64            `json:"elapsedMs"`
	Rows      []map[string]any `json:"rows,omitempty"`
}

type DependencyEdge struct {
	Kind     string `json:"kind"`
	Database string `json:"database,omitempty"`
	Schema   string `json:"schema,omitempty"`
	Name     string `json:"name"`
	Relation string `json:"relation"`
	Detail   string `json:"detail,omitempty"`
}

type DependenciesResult struct {
	Object       ObjectRef        `json:"object"`
	References   []DependencyEdge `json:"references"`
	ReferencedBy []DependencyEdge `json:"referencedBy"`
}

type CompletionColumn struct {
	Name       string `json:"name"`
	Type       string `json:"type"`
	PrimaryKey bool   `json:"primaryKey,omitempty"`
}

type CompletionTable struct {
	Schema  string             `json:"schema,omitempty"`
	Name    string             `json:"name"`
	Kind    string             `json:"kind"`
	Columns []CompletionColumn `json:"columns"`
}

type CompletionIndex struct {
	ConnectionID string            `json:"connectionId"`
	Database     string            `json:"database,omitempty"`
	Schema       string            `json:"schema,omitempty"`
	GeneratedAt  string            `json:"generatedAt"`
	Schemas      []string          `json:"schemas"`
	Tables       []CompletionTable `json:"tables"`
	Functions    []string          `json:"functions"`
	Keywords     []string          `json:"keywords,omitempty"`
}

type LobRef struct {
	IsLob           bool   `json:"__rdLob"`
	CellID          string `json:"cellId"`
	Binary          bool   `json:"binary"`
	TotalBytes      int64  `json:"totalBytes"`
	Preview         string `json:"preview"`
	PreviewEncoding string `json:"previewEncoding"`
	Truncated       bool   `json:"truncated"`
	MimeHint        string `json:"mimeHint,omitempty"`
}

type QueryColumn struct {
	Name          string `json:"name"`
	OriginalName  string `json:"originalName,omitempty"`
	Table         string `json:"table,omitempty"`
	Database      string `json:"database,omitempty"`
	Schema        string `json:"schema,omitempty"`
	DBType        string `json:"dbType"`
	CanonicalType string `json:"canonicalType"`
	Nullable      bool   `json:"nullable"`
	PrimaryKey    bool   `json:"primaryKey,omitempty"`
	AutoIncrement bool   `json:"autoIncrement,omitempty"`
	Binary        bool   `json:"binary,omitempty"`
}

type EditableTable struct {
	Database   string   `json:"database,omitempty"`
	Schema     string   `json:"schema,omitempty"`
	Table      string   `json:"table"`
	PrimaryKey []string `json:"primaryKey"`
}

type ExplainNode struct {
	ID                  string        `json:"id"`
	Operation           string        `json:"operation"`
	Relation            string        `json:"relation,omitempty"`
	AccessType          string        `json:"accessType,omitempty"`
	IndexName           string        `json:"indexName,omitempty"`
	EstimatedRows       *float64      `json:"estimatedRows,omitempty"`
	ActualRows          *float64      `json:"actualRows,omitempty"`
	Cost                *float64      `json:"cost,omitempty"`
	ActualTimeMs        *float64      `json:"actualTimeMs,omitempty"`
	Loops               *float64      `json:"loops,omitempty"`
	SharedHitBlocks     *int64        `json:"sharedHitBlocks,omitempty"`
	SharedReadBlocks    *int64        `json:"sharedReadBlocks,omitempty"`
	SharedDirtiedBlocks *int64        `json:"sharedDirtiedBlocks,omitempty"`
	SharedWrittenBlocks *int64        `json:"sharedWrittenBlocks,omitempty"`
	TempReadBlocks      *int64        `json:"tempReadBlocks,omitempty"`
	TempWrittenBlocks   *int64        `json:"tempWrittenBlocks,omitempty"`
	Filter              string        `json:"filter,omitempty"`
	RowsRemovedByFilter *float64      `json:"rowsRemovedByFilter,omitempty"`
	FullTableScan       bool          `json:"fullTableScan,omitempty"`
	Extra               string        `json:"extra,omitempty"`
	Children            []ExplainNode `json:"children,omitempty"`
}

type ExplainResult struct {
	Engine    string        `json:"engine"`
	Format    string        `json:"format"`
	Raw       string        `json:"raw"`
	Columns   []QueryColumn `json:"columns,omitempty"`
	Rows      [][]any       `json:"rows,omitempty"`
	PlanNodes []ExplainNode `json:"planNodes,omitempty"`
	Warnings  []string      `json:"warnings,omitempty"`
}

// QueryProfileStage mirrors DbQueryProfileStage in packages/protocol/index.ts.
type QueryProfileStage struct {
	Status             string   `json:"status"`
	DurationSec        float64  `json:"durationSec"`
	CPUUserSec         *float64 `json:"cpuUserSec,omitempty"`
	CPUSystemSec       *float64 `json:"cpuSystemSec,omitempty"`
	ContextVoluntary   *int64   `json:"contextVoluntary,omitempty"`
	ContextInvoluntary *int64   `json:"contextInvoluntary,omitempty"`
	BlockOpsIn         *int64   `json:"blockOpsIn,omitempty"`
	BlockOpsOut        *int64   `json:"blockOpsOut,omitempty"`
	SourceFunction     string   `json:"sourceFunction,omitempty"`
}

// QueryProfileResult mirrors DbQueryProfileResult in packages/protocol/index.ts.
type QueryProfileResult struct {
	Engine          string              `json:"engine"`
	ElapsedMs       float64             `json:"elapsedMs"`
	PlanningTimeMs  *float64            `json:"planningTimeMs,omitempty"`
	ExecutionTimeMs *float64            `json:"executionTimeMs,omitempty"`
	Stages          []QueryProfileStage `json:"stages"`
	StatusDelta     map[string]float64  `json:"statusDelta"`
	ExplainNodes    []ExplainNode       `json:"explainNodes,omitempty"`
	RawText         string              `json:"rawText,omitempty"`
}

type DataFilter struct {
	Column   string `json:"column"`
	Operator string `json:"operator"`
	Value    any    `json:"value,omitempty"`
	Values   []any  `json:"values,omitempty"`
	Logic    string `json:"logic,omitempty"`
}

// DataFilterGroup mirrors recursive DbDataFilterGroup in packages/protocol/index.ts.
type DataFilterGroup struct {
	Logic      string           `json:"logic"`
	Conditions []DataFilterNode `json:"conditions"`
}

// DataFilterNode represents a union element of DbDataFilter | DbDataFilterGroup.
type DataFilterNode struct {
	Filter *DataFilter
	Group  *DataFilterGroup
}

func (n *DataFilterNode) UnmarshalJSON(data []byte) error {
	var probe map[string]json.RawMessage
	if err := json.Unmarshal(data, &probe); err != nil {
		return err
	}
	_, hasConds := probe["conditions"]
	_, hasCol := probe["column"]
	if hasConds && hasCol {
		return errors.New("filter node cannot contain both conditions and column")
	}
	dec := json.NewDecoder(jsonBytesReader(data))
	dec.DisallowUnknownFields()
	if hasConds {
		var g DataFilterGroup
		if err := dec.Decode(&g); err != nil {
			return err
		}
		n.Group = &g
		n.Filter = nil
		return nil
	}
	var f DataFilter
	if err := dec.Decode(&f); err != nil {
		return err
	}
	n.Filter = &f
	n.Group = nil
	return nil
}

func (n DataFilterNode) MarshalJSON() ([]byte, error) {
	if n.Group != nil {
		return json.Marshal(n.Group)
	}
	if n.Filter != nil {
		return json.Marshal(n.Filter)
	}
	return []byte("null"), nil
}

type DataSort struct {
	Column    string `json:"column"`
	Direction string `json:"direction"`
}

type DataBrowseSpec struct {
	Database    string           `json:"database,omitempty"`
	Schema      string           `json:"schema,omitempty"`
	Table       string           `json:"table"`
	Columns     []string         `json:"columns,omitempty"`
	Filters     []DataFilter     `json:"filters,omitempty"`
	FilterGroup *DataFilterGroup `json:"filterGroup,omitempty"`
	WhereSQL    string           `json:"whereSql,omitempty"`
	Sorts       []DataSort       `json:"sorts,omitempty"`
	Limit       int              `json:"limit,omitempty"`
	Offset      int              `json:"offset,omitempty"`
	CountTotal  bool             `json:"countTotal,omitempty"`
}

type DataBrowseResult struct {
	Database    string        `json:"database,omitempty"`
	Schema      string        `json:"schema,omitempty"`
	Table       string        `json:"table"`
	Columns     []QueryColumn `json:"columns"`
	PrimaryKey  []string      `json:"primaryKey"`
	Editable    bool          `json:"editable"`
	Rows        [][]any       `json:"rows"`
	Offset      int           `json:"offset"`
	Limit       int           `json:"limit"`
	HasMore     bool          `json:"hasMore"`
	TotalRows   *int64        `json:"totalRows,omitempty"`
	ElapsedMs   int64         `json:"elapsedMs"`
	ExecutedSQL string        `json:"executedSql,omitempty"`
}

type LookupFKSpec struct {
	Database       string   `json:"database,omitempty"`
	Schema         string   `json:"schema,omitempty"`
	RefTable       string   `json:"refTable"`
	RefColumn      string   `json:"refColumn"`
	DisplayColumns []string `json:"displayColumns,omitempty"`
	Search         string   `json:"search,omitempty"`
	Limit          int      `json:"limit,omitempty"`
	Offset         int      `json:"offset,omitempty"`
}

type LookupFKResult struct {
	Columns []QueryColumn `json:"columns"`
	Rows    [][]any       `json:"rows"`
	HasMore bool          `json:"hasMore"`
}

type DataChange struct {
	Op         string            `json:"op"`
	Key        map[string]any    `json:"key,omitempty"`
	Original   map[string]any    `json:"original,omitempty"`
	Values     map[string]any    `json:"values,omitempty"`
	BlobTokens map[string]string `json:"blobTokens,omitempty"`
	HexUpdates map[string]string `json:"hexUpdates,omitempty"`
}

type DataApplySpec struct {
	Database       string       `json:"database,omitempty"`
	Schema         string       `json:"schema,omitempty"`
	Table          string       `json:"table"`
	Changes        []DataChange `json:"changes"`
	PreviewOnly    bool         `json:"previewOnly,omitempty"`
	UseTransaction *bool        `json:"useTransaction,omitempty"`
	Confirmed      bool         `json:"confirmed,omitempty"`
}

type DataApplyResult struct {
	OK         bool     `json:"ok"`
	PreviewSQL []string `json:"previewSql"`
	Inserted   int      `json:"inserted"`
	Updated    int      `json:"updated"`
	Deleted    int      `json:"deleted"`
	ElapsedMs  int64    `json:"elapsedMs"`
	Warnings   []string `json:"warnings,omitempty"`
}

// Redis types mirroring packages/protocol/index.ts.

type RedisKeySummary struct {
	Key         string `json:"key"`
	Type        string `json:"type"`
	TTLSeconds  int64  `json:"ttlSeconds"`
	Size        *int64 `json:"size,omitempty"`
	MemoryBytes *int64 `json:"memoryBytes,omitempty"`
}

type RedisHashEntry struct {
	Field string `json:"field"`
	Value string `json:"value"`
}

type RedisZSetMember struct {
	Member string  `json:"member"`
	Score  float64 `json:"score"`
}

type RedisStreamEntry struct {
	ID     string            `json:"id"`
	Fields map[string]string `json:"fields"`
}

type RedisBitSample struct {
	Offset int64 `json:"offset"`
	Bit    int   `json:"bit"`
}

type RedisGeoMember struct {
	Member    string  `json:"member"`
	Longitude float64 `json:"longitude"`
	Latitude  float64 `json:"latitude"`
	Geohash   string  `json:"geohash,omitempty"`
}

type RedisKeyValue struct {
	Key             string             `json:"key"`
	DB              int                `json:"db"`
	Type            string             `json:"type"`
	TTLSeconds      int64              `json:"ttlSeconds"`
	Encoding        string             `json:"encoding,omitempty"`
	MemoryBytes     *int64             `json:"memoryBytes,omitempty"`
	Length          *int64             `json:"length,omitempty"`
	StringValue     *string            `json:"stringValue,omitempty"`
	StringBinary    bool               `json:"stringBinary,omitempty"`
	StringTruncated bool               `json:"stringTruncated,omitempty"`
	HashEntries     []RedisHashEntry   `json:"hashEntries,omitempty"`
	ListItems       []string           `json:"listItems,omitempty"`
	SetMembers      []string           `json:"setMembers,omitempty"`
	ZSetMembers     []RedisZSetMember  `json:"zsetMembers,omitempty"`
	StreamEntries   []RedisStreamEntry `json:"streamEntries,omitempty"`
	JSONValue       string             `json:"jsonValue,omitempty"`
	BitCount        *int64             `json:"bitCount,omitempty"`
	BitLength       *int64             `json:"bitLength,omitempty"`
	BitSamples      []RedisBitSample   `json:"bitSamples,omitempty"`
	HLLCount        *int64             `json:"hllCount,omitempty"`
	GeoMembers      []RedisGeoMember   `json:"geoMembers,omitempty"`
	Cursor          string             `json:"cursor,omitempty"`
	HasMore         bool               `json:"hasMore,omitempty"`
}

type RedisScanResult struct {
	DB      int               `json:"db"`
	Cursor  string            `json:"cursor"`
	HasMore bool              `json:"hasMore"`
	DBSize  *int64            `json:"dbSize,omitempty"`
	Keys    []RedisKeySummary `json:"keys"`
}

type RedisMutateSpec struct {
	DB         *int              `json:"db,omitempty"`
	Key        string            `json:"key"`
	Action     string            `json:"action"`
	Value      string            `json:"value,omitempty"`
	NewKey     string            `json:"newKey,omitempty"`
	TTLSeconds *int64            `json:"ttlSeconds,omitempty"`
	Field      string            `json:"field,omitempty"`
	Index      *int64            `json:"index,omitempty"`
	Score      *float64          `json:"score,omitempty"`
	Direction  string            `json:"direction,omitempty"`
	StreamID   string            `json:"streamId,omitempty"`
	Fields     map[string]string `json:"fields,omitempty"`
	BitOffset  *int64            `json:"bitOffset,omitempty"`
	BitValue   *int              `json:"bitValue,omitempty"`
	Members    []string          `json:"members,omitempty"`
	Longitude  *float64          `json:"longitude,omitempty"`
	Latitude   *float64          `json:"latitude,omitempty"`
	JSONPath   string            `json:"jsonPath,omitempty"`
	Confirmed  bool              `json:"confirmed,omitempty"`
}

type RedisExecResult struct {
	OK                   bool   `json:"ok"`
	ReplyType            string `json:"replyType"`
	Text                 string `json:"text"`
	Value                any    `json:"value,omitempty"`
	ElapsedMs            int64  `json:"elapsedMs"`
	RequiresConfirmation bool   `json:"requiresConfirmation,omitempty"`
	DangerousReason      string `json:"dangerousReason,omitempty"`
}

type RedisInfoSection struct {
	Name    string            `json:"name"`
	Entries map[string]string `json:"entries"`
}

type RedisDatabaseInfo struct {
	DB       int    `json:"db"`
	Keys     int64  `json:"keys"`
	Expires  int64  `json:"expires"`
	AvgTTLMs *int64 `json:"avgTtlMs,omitempty"`
}

type RedisInfoResult struct {
	DBCount   int                 `json:"dbCount"`
	Databases []RedisDatabaseInfo `json:"databases"`
	Sections  []RedisInfoSection  `json:"sections"`
	Raw       string              `json:"raw,omitempty"`
}

type RedisPubSubSubscribeResult struct {
	SubscriptionID string   `json:"subscriptionId"`
	Channels       []string `json:"channels"`
	Patterns       []string `json:"patterns"`
}

type RedisPubSubMessage struct {
	SubscriptionID string `json:"subscriptionId"`
	Channel        string `json:"channel"`
	Pattern        string `json:"pattern,omitempty"`
	Payload        string `json:"payload"`
	ReceivedAt     string `json:"receivedAt"`
}

type RedisMemoryAnalyzeSpec struct {
	DB      *int   `json:"db,omitempty"`
	Pattern string `json:"pattern,omitempty"`
	MaxKeys int    `json:"maxKeys,omitempty"`
	TopN    int    `json:"topN,omitempty"`
}

type RedisMemoryTypeStat struct {
	Count int   `json:"count"`
	Bytes int64 `json:"bytes"`
}

type RedisMemoryPrefixStat struct {
	Prefix     string `json:"prefix"`
	KeyCount   int    `json:"keyCount"`
	TotalBytes int64  `json:"totalBytes"`
}

type RedisMemoryAnalyzeResult struct {
	ScannedKeys int                            `json:"scannedKeys"`
	TotalBytes  int64                          `json:"totalBytes"`
	ByType      map[string]RedisMemoryTypeStat `json:"byType"`
	ByPrefix    []RedisMemoryPrefixStat        `json:"byPrefix"`
	TopKeys     []RedisKeySummary              `json:"topKeys"`
	ElapsedMs   int64                          `json:"elapsedMs"`
}

type RedisSnapshotSpec struct {
	DB              *int   `json:"db,omitempty"`
	Action          string `json:"action"`
	Pattern         string `json:"pattern,omitempty"`
	OutputToken     string `json:"outputToken,omitempty"`
	FileToken       string `json:"fileToken,omitempty"`
	ReplaceExisting bool   `json:"replaceExisting,omitempty"`
	Confirmed       bool   `json:"confirmed,omitempty"`
}

type RedisSnapshotResult struct {
	Action         string `json:"action"`
	Summary        string `json:"summary"`
	KeyCount       *int   `json:"keyCount,omitempty"`
	BytesProcessed *int64 `json:"bytesProcessed,omitempty"`
	ElapsedMs      int64  `json:"elapsedMs"`
}

type RedisKeySyncOptions struct {
	SourceDB        *int     `json:"sourceDb,omitempty"`
	TargetDB        *int     `json:"targetDb,omitempty"`
	Action          string   `json:"action"`
	Pattern         string   `json:"pattern,omitempty"`
	Keys            []string `json:"keys,omitempty"`
	ReplaceExisting bool     `json:"replaceExisting,omitempty"`
	PreserveTTL     bool     `json:"preserveTtl,omitempty"`
	MaxKeys         int      `json:"maxKeys,omitempty"`
	Confirmed       bool     `json:"confirmed,omitempty"`
}

type RedisKeyDiffItem struct {
	Key        string `json:"key"`
	Status     string `json:"status"`
	SourceType string `json:"sourceType,omitempty"`
	TargetType string `json:"targetType,omitempty"`
	SourceTTL  *int64 `json:"sourceTtl,omitempty"`
	TargetTTL  *int64 `json:"targetTtl,omitempty"`
}

type RedisKeySyncStats struct {
	OnlySource int `json:"onlySource"`
	OnlyTarget int `json:"onlyTarget"`
	Different  int `json:"different"`
	Same       int `json:"same"`
}

type RedisKeySyncResult struct {
	Action      string             `json:"action"`
	Items       []RedisKeyDiffItem `json:"items"`
	Transferred *int               `json:"transferred,omitempty"`
	Skipped     *int               `json:"skipped,omitempty"`
	Stats       RedisKeySyncStats  `json:"stats"`
	ElapsedMs   int64              `json:"elapsedMs"`
}

// MongoDB types mirroring packages/protocol/index.ts.

type MongoFindSpec struct {
	Database       string `json:"database"`
	Collection     string `json:"collection"`
	FilterJSON     string `json:"filterJson,omitempty"`
	ProjectionJSON string `json:"projectionJson,omitempty"`
	SortJSON       string `json:"sortJson,omitempty"`
	Skip           int64  `json:"skip,omitempty"`
	Limit          int64  `json:"limit,omitempty"`
	Explain        bool   `json:"explain,omitempty"`
}

type MongoFindResult struct {
	Documents     []any  `json:"documents"`
	TotalEstimate *int64 `json:"totalEstimate,omitempty"`
	HasMore       bool   `json:"hasMore"`
	ElapsedMs     int64  `json:"elapsedMs"`
	Explain       any    `json:"explain,omitempty"`
}

type MongoAggregateSpec struct {
	Database     string `json:"database"`
	Collection   string `json:"collection"`
	PipelineJSON string `json:"pipelineJson"`
	Explain      bool   `json:"explain,omitempty"`
	MaxDocs      int64  `json:"maxDocs,omitempty"`
}

type MongoAggregateResult struct {
	Documents  []any `json:"documents"`
	StageCount int   `json:"stageCount"`
	ElapsedMs  int64 `json:"elapsedMs"`
	Explain    any   `json:"explain,omitempty"`
}

type MongoMutateSpec struct {
	Database     string `json:"database"`
	Collection   string `json:"collection"`
	Op           string `json:"op"`
	FilterJSON   string `json:"filterJson,omitempty"`
	DocumentJSON string `json:"documentJson,omitempty"`
	UpdateJSON   string `json:"updateJson,omitempty"`
	Upsert       bool   `json:"upsert,omitempty"`
	Confirmed    bool   `json:"confirmed,omitempty"`
}

type MongoMutateResult struct {
	MatchedCount  int64    `json:"matchedCount"`
	ModifiedCount int64    `json:"modifiedCount"`
	InsertedIDs   []string `json:"insertedIds,omitempty"`
	DeletedCount  int64    `json:"deletedCount"`
	ElapsedMs     int64    `json:"elapsedMs"`
}

type MongoIndexInfo struct {
	Name              string         `json:"name"`
	KeysJSON          string         `json:"keysJson"`
	Keys              map[string]any `json:"keys,omitempty"`
	Unique            bool           `json:"unique,omitempty"`
	Sparse            bool           `json:"sparse,omitempty"`
	TTLSeconds        *int32         `json:"ttlSeconds,omitempty"`
	PartialFilterJSON string         `json:"partialFilterJson,omitempty"`
	SizeBytes         *int64         `json:"sizeBytes,omitempty"`
	Version           *int32         `json:"version,omitempty"`
}

type MongoIndexesSpec struct {
	Database   string `json:"database"`
	Collection string `json:"collection"`
	Action     string `json:"action"`
	Name       string `json:"name,omitempty"`
	KeysJSON   string `json:"keysJson,omitempty"`
	Unique     bool   `json:"unique,omitempty"`
	Sparse     bool   `json:"sparse,omitempty"`
	TTLSeconds *int32 `json:"ttlSeconds,omitempty"`
}

type MongoValidationSpec struct {
	Database         string `json:"database"`
	Collection       string `json:"collection"`
	Action           string `json:"action"`
	ValidatorJSON    string `json:"validatorJson,omitempty"`
	ValidationLevel  string `json:"validationLevel,omitempty"`
	ValidationAction string `json:"validationAction,omitempty"`
}

type MongoValidationResult struct {
	ValidatorJSON    string `json:"validatorJson"`
	ValidationLevel  string `json:"validationLevel"`
	ValidationAction string `json:"validationAction"`
}

type MongoGridFSFile struct {
	ID           string `json:"id"`
	Filename     string `json:"filename"`
	Length       int64  `json:"length"`
	ChunkSize    int32  `json:"chunkSize,omitempty"`
	UploadDate   string `json:"uploadDate,omitempty"`
	ContentType  string `json:"contentType,omitempty"`
	MD5          string `json:"md5,omitempty"`
	MetadataJSON string `json:"metadataJson,omitempty"`
}

type MongoGridFSListSpec struct {
	Database   string `json:"database"`
	Bucket     string `json:"bucket,omitempty"`
	Limit      int64  `json:"limit,omitempty"`
	Skip       int64  `json:"skip,omitempty"`
	FilterName string `json:"filterName,omitempty"`
}

type MongoGridFSUploadSpec struct {
	Database    string `json:"database"`
	Bucket      string `json:"bucket,omitempty"`
	Filename    string `json:"filename"`
	ContentType string `json:"contentType,omitempty"`
	FileToken   string `json:"fileToken"`
}

type MongoGridFSDownloadSpec struct {
	Database    string `json:"database"`
	Bucket      string `json:"bucket,omitempty"`
	FileID      string `json:"fileId"`
	OutputToken string `json:"outputToken"`
}

type MongoGridFSDeleteSpec struct {
	Database  string `json:"database"`
	Bucket    string `json:"bucket,omitempty"`
	FileID    string `json:"fileId"`
	Confirmed bool   `json:"confirmed,omitempty"`
}

type MongoCreateCollectionSpec struct {
	Database           string `json:"database"`
	Name               string `json:"name"`
	Kind               string `json:"kind,omitempty"`
	CappedSizeBytes    *int64 `json:"cappedSizeBytes,omitempty"`
	CappedMaxDocs      *int64 `json:"cappedMaxDocs,omitempty"`
	TimeField          string `json:"timeField,omitempty"`
	MetaField          string `json:"metaField,omitempty"`
	Granularity        string `json:"granularity,omitempty"`
	ExpireAfterSeconds *int64 `json:"expireAfterSeconds,omitempty"`
	ViewOn             string `json:"viewOn,omitempty"`
	PipelineJSON       string `json:"pipelineJson,omitempty"`
	ValidatorJSON      string `json:"validatorJson,omitempty"`
	ValidationLevel    string `json:"validationLevel,omitempty"`
	ValidationAction   string `json:"validationAction,omitempty"`
}

type MongoCreateCollectionResult struct {
	OK        bool   `json:"ok"`
	Name      string `json:"name"`
	Kind      string `json:"kind"`
	ElapsedMs int64  `json:"elapsedMs"`
}

type MongoDiffOptions struct {
	SourceDatabase    string `json:"sourceDatabase"`
	SourceCollection  string `json:"sourceCollection"`
	TargetDatabase    string `json:"targetDatabase"`
	TargetCollection  string `json:"targetCollection"`
	CompareIndexes    *bool  `json:"compareIndexes,omitempty"`
	CompareValidation *bool  `json:"compareValidation,omitempty"`
	CompareDocuments  *bool  `json:"compareDocuments,omitempty"`
	MaxDocs           int    `json:"maxDocs,omitempty"`
}

type MongoDocDiffItem struct {
	ID            string   `json:"id"`
	Status        string   `json:"status"`
	SourceJSON    string   `json:"sourceJson,omitempty"`
	TargetJSON    string   `json:"targetJson,omitempty"`
	ChangedFields []string `json:"changedFields,omitempty"`
}

type MongoValidationDiff struct {
	Different bool                   `json:"different"`
	Source    *MongoValidationResult `json:"source,omitempty"`
	Target    *MongoValidationResult `json:"target,omitempty"`
}

type MongoDocDiffStats struct {
	Inserted      int `json:"inserted"`
	Updated       int `json:"updated"`
	Deleted       int `json:"deleted"`
	Identical     int `json:"identical"`
	ScannedSource int `json:"scannedSource"`
	ScannedTarget int `json:"scannedTarget"`
}

type MongoDiffResult struct {
	IndexOnlyInSource []MongoIndexInfo     `json:"indexOnlyInSource"`
	IndexOnlyInTarget []MongoIndexInfo     `json:"indexOnlyInTarget"`
	ValidationDiff    *MongoValidationDiff `json:"validationDiff,omitempty"`
	DocStats          MongoDocDiffStats    `json:"docStats"`
	DocItems          []MongoDocDiffItem   `json:"docItems"`
	ElapsedMs         int64                `json:"elapsedMs"`
}

type MongoTransferOptions struct {
	SourceDatabase   string `json:"sourceDatabase"`
	SourceCollection string `json:"sourceCollection"`
	TargetDatabase   string `json:"targetDatabase"`
	TargetCollection string `json:"targetCollection"`
	Mode             string `json:"mode,omitempty"`
	CopyIndexes      bool   `json:"copyIndexes,omitempty"`
	CopyValidation   bool   `json:"copyValidation,omitempty"`
	DropTarget       bool   `json:"dropTarget,omitempty"`
	FilterJSON       string `json:"filterJson,omitempty"`
	Confirmed        bool   `json:"confirmed,omitempty"`
}

type MongoTransferResult struct {
	CopiedDocs       int64 `json:"copiedDocs"`
	CopiedIndexes    int   `json:"copiedIndexes"`
	ValidationCopied bool  `json:"validationCopied"`
	ElapsedMs        int64 `json:"elapsedMs"`
}

type MongoBackupSpec struct {
	Database          string   `json:"database"`
	Collections       []string `json:"collections,omitempty"`
	OutputToken       string   `json:"outputToken"`
	IncludeIndexes    *bool    `json:"includeIndexes,omitempty"`
	IncludeValidation *bool    `json:"includeValidation,omitempty"`
	Compress          bool     `json:"compress,omitempty"`
}

type MongoBackupResult struct {
	Collections  int   `json:"collections"`
	Documents    int64 `json:"documents"`
	BytesWritten int64 `json:"bytesWritten"`
	ElapsedMs    int64 `json:"elapsedMs"`
}

type MongoRestoreSpec struct {
	Database          string `json:"database"`
	FileToken         string `json:"fileToken"`
	DropExisting      bool   `json:"dropExisting,omitempty"`
	RestoreIndexes    *bool  `json:"restoreIndexes,omitempty"`
	RestoreValidation *bool  `json:"restoreValidation,omitempty"`
	Confirmed         bool   `json:"confirmed,omitempty"`
}

type MongoRestoreResult struct {
	Collections int   `json:"collections"`
	Documents   int64 `json:"documents"`
	Indexes     int   `json:"indexes"`
	ElapsedMs   int64 `json:"elapsedMs"`
}

// CellRegistrar registers an oversized or binary cell payload in the session's CellStore
// and returns its opaque cellId.
type CellRegistrar func(data []byte, binary bool, mimeHint string) string

// RowStream streams query result rows incrementally without loading the entire result set into memory.
type RowStream interface {
	Columns() []QueryColumn
	Next() bool
	ScanRow(reg CellRegistrar) ([]any, error)
	Err() error
	Close() error
}

// MultiResultStream is optionally implemented by RowStream implementations backed by *sql.Rows
// so stored procedures / multi-result-set statements can advance across all result sets.
type MultiResultStream interface {
	NextResultSet() bool
}

// RawRowScanner is optionally implemented by RowStream implementations to scan complete,
// untruncated cell values (preserving full strings >16 KiB and raw []byte BLOBs) for
// lossless export, transfer, data synchronization, and logical SQL dumps.
type RawRowScanner interface {
	ScanRowRaw() ([]any, error)
}

func jsonBytesReader(b []byte) *bytes.Reader {
	return bytes.NewReader(b)
}

// ParseEngineOptions decodes options_json safely.
func ParseEngineOptions(raw json.RawMessage) EngineOptions {
	var opts EngineOptions
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &opts)
	}
	return opts
}

// QueryRunner is a minimal abstraction shared by data browse/apply/dump helpers.
type QueryRunner interface {
	Dialect() Dialect
	Introspector() MetaIntrospector
	Query(ctx context.Context, sqlText string, args ...any) (RowStream, error)
	Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error)
}
