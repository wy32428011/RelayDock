// Package syncengine implements Phase 3 asynchronous schema diff planning,
// streaming/chunked data diff planning, Kahn FK topological sorting,
// cross-engine canonical type mapping, and TTL plan caching.
package syncengine

import (
	"context"

	"remoteinstaller.local/core/internal/dbms/driver"
)

// ConnResolver resolves a saved connection ID into a driver.ResolvedConfig.
type ConnResolver func(ctx context.Context, connectionID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

// SchemaTableMapping mirrors DbSchemaTableMapping in packages/protocol/index.ts.
type SchemaTableMapping struct {
	SourceTable    string            `json:"sourceTable"`
	TargetTable    string            `json:"targetTable"`
	ColumnMappings map[string]string `json:"columnMappings,omitempty"`
}

// SchemaDiffOptions mirrors DbSchemaDiffOptions in packages/protocol/index.ts.
type SchemaDiffOptions struct {
	IgnoreComments      bool                 `json:"ignoreComments,omitempty"`
	IgnoreAutoIncrement bool                 `json:"ignoreAutoIncrement,omitempty"`
	IgnoreCollation     bool                 `json:"ignoreCollation,omitempty"`
	IgnoreForeignKeys   bool                 `json:"ignoreForeignKeys,omitempty"`
	IgnoreTriggers      bool                 `json:"ignoreTriggers,omitempty"`
	IgnoreViews         bool                 `json:"ignoreViews,omitempty"`
	IncludeDrops        bool                 `json:"includeDrops,omitempty"`
	Direction           string               `json:"direction,omitempty"`
	TableMappings       []SchemaTableMapping `json:"tableMappings,omitempty"`
}

// SchemaDiffPlanParams mirrors DbSchemaDiffPlanParams.
type SchemaDiffPlanParams struct {
	SourceConnectionID string             `json:"sourceConnectionId"`
	SourceDatabase     string             `json:"sourceDatabase,omitempty"`
	SourceSchema       string             `json:"sourceSchema,omitempty"`
	TargetConnectionID string             `json:"targetConnectionId"`
	TargetDatabase     string             `json:"targetDatabase,omitempty"`
	TargetSchema       string             `json:"targetSchema,omitempty"`
	Tables             []string           `json:"tables,omitempty"`
	Options            *SchemaDiffOptions `json:"options,omitempty"`
}

// SchemaDiffItem mirrors DbSchemaDiffItem.
type SchemaDiffItem struct {
	ID                string   `json:"id"`
	Kind              string   `json:"kind"`
	Database          string   `json:"database,omitempty"`
	Schema            string   `json:"schema,omitempty"`
	ObjectName        string   `json:"objectName"`
	TargetObjectName  string   `json:"targetObjectName,omitempty"`
	ChangeType        string   `json:"changeType"`
	Direction         string   `json:"direction,omitempty"`
	ApplyTarget       string   `json:"applyTarget,omitempty"`
	Destructive       bool     `json:"destructive"`
	SelectedByDefault bool     `json:"selectedByDefault"`
	Summary           string   `json:"summary"`
	SourceDDL         string   `json:"sourceDdl,omitempty"`
	TargetDDL         string   `json:"targetDdl,omitempty"`
	Statements        []string `json:"statements"`
	Warnings          []string `json:"warnings,omitempty"`
}

// SchemaDiffPlanResult mirrors DbSchemaDiffPlanResult.
type SchemaDiffPlanResult struct {
	PlanID    string           `json:"planId"`
	Items     []SchemaDiffItem `json:"items"`
	TopoOrder []string         `json:"topoOrder"`
	Warnings  []string         `json:"warnings"`
	ElapsedMs int64            `json:"elapsedMs"`
}

// DataDiffTableSpec mirrors DbDataDiffTableSpec.
type DataDiffTableSpec struct {
	Table          string            `json:"table"`
	TargetTable    string            `json:"targetTable,omitempty"`
	MatchKeys      []string          `json:"matchKeys,omitempty"`
	Columns        []string          `json:"columns,omitempty"`
	ColumnMappings map[string]string `json:"columnMappings,omitempty"`
	WhereClause    string            `json:"whereClause,omitempty"`
}

// DataDiffOptions mirrors DbDataDiffOptions.
type DataDiffOptions struct {
	ChunkSize              int    `json:"chunkSize,omitempty"`
	MaxDiffSamplesPerTable int    `json:"maxDiffSamplesPerTable,omitempty"`
	CompareDeletes         *bool  `json:"compareDeletes,omitempty"`
	CompareUpdates         *bool  `json:"compareUpdates,omitempty"`
	CompareInserts         *bool  `json:"compareInserts,omitempty"`
	ThrottleMs             int    `json:"throttleMs,omitempty"`
	Direction              string `json:"direction,omitempty"`
}

// DataDiffPlanParams mirrors DbDataDiffPlanParams.
type DataDiffPlanParams struct {
	SourceConnectionID string              `json:"sourceConnectionId"`
	SourceDatabase     string              `json:"sourceDatabase,omitempty"`
	SourceSchema       string              `json:"sourceSchema,omitempty"`
	TargetConnectionID string              `json:"targetConnectionId"`
	TargetDatabase     string              `json:"targetDatabase,omitempty"`
	TargetSchema       string              `json:"targetSchema,omitempty"`
	Tables             []DataDiffTableSpec `json:"tables,omitempty"`
	Options            *DataDiffOptions    `json:"options,omitempty"`
}

// DataDiffRowSample mirrors DbDataDiffRowSample.
type DataDiffRowSample struct {
	RowID          string         `json:"rowId,omitempty"`
	Action         string         `json:"action"`
	Direction      string         `json:"direction,omitempty"`
	Key            map[string]any `json:"key"`
	SourceRow      map[string]any `json:"sourceRow,omitempty"`
	TargetRow      map[string]any `json:"targetRow,omitempty"`
	ChangedColumns []string       `json:"changedColumns,omitempty"`
}

// DataDiffTableSummary mirrors DbDataDiffTableSummary.
type DataDiffTableSummary struct {
	Table           string              `json:"table"`
	TargetTable     string              `json:"targetTable,omitempty"`
	MatchKeys       []string            `json:"matchKeys"`
	InsertCount     int64               `json:"insertCount"`
	UpdateCount     int64               `json:"updateCount"`
	DeleteCount     int64               `json:"deleteCount"`
	SameCount       int64               `json:"sameCount"`
	ChunkedVerified bool                `json:"chunkedVerified"`
	Samples         []DataDiffRowSample `json:"samples,omitempty"`
	Warnings        []string            `json:"warnings,omitempty"`
}

// DataDiffPlanResult mirrors DbDataDiffPlanResult.
type DataDiffPlanResult struct {
	PlanID    string                 `json:"planId"`
	Tables    []DataDiffTableSummary `json:"tables"`
	Warnings  []string               `json:"warnings"`
	ElapsedMs int64                  `json:"elapsedMs"`
}

// DataDiffRowsParams mirrors DbDataDiffRowsParams.
type DataDiffRowsParams struct {
	PlanID       string `json:"planId"`
	Table        string `json:"table"`
	ActionFilter string `json:"actionFilter,omitempty"`
	Search       string `json:"search,omitempty"`
	Offset       int    `json:"offset,omitempty"`
	Limit        int    `json:"limit,omitempty"`
}

// DataDiffRowsResult mirrors DbDataDiffRowsResult.
type DataDiffRowsResult struct {
	PlanID      string              `json:"planId"`
	Table       string              `json:"table"`
	TargetTable string              `json:"targetTable,omitempty"`
	MatchKeys   []string            `json:"matchKeys"`
	Columns     []string            `json:"columns"`
	Total       int                 `json:"total"`
	Offset      int                 `json:"offset"`
	Limit       int                 `json:"limit"`
	Rows        []DataDiffRowSample `json:"rows"`
}

// DiffProgressEventData mirrors DbDiffProgressEventData.
type DiffProgressEventData struct {
	PlanID           string  `json:"planId"`
	Kind             string  `json:"kind"`
	Stage            string  `json:"stage"`
	Percent          float64 `json:"percent"`
	Message          string  `json:"message"`
	CurrentObject    string  `json:"currentObject,omitempty"`
	CompletedObjects int     `json:"completedObjects,omitempty"`
	TotalObjects     int     `json:"totalObjects,omitempty"`
}

// DiffDoneEventData mirrors DbDiffDoneEventData.
type DiffDoneEventData struct {
	PlanID       string                `json:"planId"`
	Kind         string                `json:"kind"`
	Status       string                `json:"status"`
	ElapsedMs    int64                 `json:"elapsedMs"`
	SchemaResult *SchemaDiffPlanResult `json:"schemaResult,omitempty"`
	DataResult   *DataDiffPlanResult   `json:"dataResult,omitempty"`
	ErrorCode    string                `json:"errorCode,omitempty"`
	ErrorMessage string                `json:"errorMessage,omitempty"`
}

// TransferJobOptions mirrors DbTransferJobOptions.
type TransferJobOptions struct {
	Tables                  []string          `json:"tables,omitempty"`
	ObjectKinds             []string          `json:"objectKinds,omitempty"`
	Views                   []string          `json:"views,omitempty"`
	Routines                []string          `json:"routines,omitempty"`
	Triggers                []string          `json:"triggers,omitempty"`
	Events                  []string          `json:"events,omitempty"`
	Sequences               []string          `json:"sequences,omitempty"`
	TargetDatabase          string            `json:"targetDatabase,omitempty"`
	TargetSchema            string            `json:"targetSchema,omitempty"`
	IncludeStructure        *bool             `json:"includeStructure,omitempty"`
	IncludeData             *bool             `json:"includeData,omitempty"`
	DropTarget              bool              `json:"dropTarget,omitempty"`
	DeferIndexes            bool              `json:"deferIndexes,omitempty"`
	LockSourceTables        bool              `json:"lockSourceTables,omitempty"`
	DisableForeignKeyChecks bool              `json:"disableForeignKeyChecks,omitempty"`
	EnableIdentityInsert    bool              `json:"enableIdentityInsert,omitempty"`
	ResetSequences          bool              `json:"resetSequences,omitempty"`
	UseBulkFastPath         bool              `json:"useBulkFastPath,omitempty"`
	BatchSize               int               `json:"batchSize,omitempty"`
	TypeOverrides           map[string]string `json:"typeOverrides,omitempty"`
	ContinueOnError         bool              `json:"continueOnError,omitempty"`
	ToSQLFile               bool              `json:"toSqlFile,omitempty"`
}

// SchemaSyncJobOptions mirrors DbSchemaSyncJobOptions.
type SchemaSyncJobOptions struct {
	PlanID          string            `json:"planId,omitempty"`
	TargetDatabase  string            `json:"targetDatabase,omitempty"`
	TargetSchema    string            `json:"targetSchema,omitempty"`
	ItemIDs         []string          `json:"itemIds,omitempty"`
	Statements      []string          `json:"statements,omitempty"`
	Direction       string            `json:"direction,omitempty"`
	ItemDirections  map[string]string `json:"itemDirections,omitempty"`
	ContinueOnError bool              `json:"continueOnError,omitempty"`
	ToSQLFile       bool              `json:"toSqlFile,omitempty"`
}

// DataSyncTableOption mirrors DbDataSyncTableOption.
type DataSyncTableOption struct {
	Table          string            `json:"table"`
	TargetTable    string            `json:"targetTable,omitempty"`
	MatchKeys      []string          `json:"matchKeys,omitempty"`
	ColumnMappings map[string]string `json:"columnMappings,omitempty"`
	Direction      string            `json:"direction,omitempty"`
	ApplyInserts   bool              `json:"applyInserts"`
	ApplyUpdates   bool              `json:"applyUpdates"`
	ApplyDeletes   bool              `json:"applyDeletes"`
	SelectedRowIDs []string          `json:"selectedRowIds,omitempty"`
	ExcludedRowIDs []string          `json:"excludedRowIds,omitempty"`
	RowDirections  map[string]string `json:"rowDirections,omitempty"`
}

// DataSyncJobOptions mirrors DbDataSyncJobOptions.
type DataSyncJobOptions struct {
	PlanID          string                `json:"planId,omitempty"`
	TargetDatabase  string                `json:"targetDatabase,omitempty"`
	TargetSchema    string                `json:"targetSchema,omitempty"`
	Tables          []DataSyncTableOption `json:"tables"`
	BatchSize       int                   `json:"batchSize,omitempty"`
	ThrottleMs      int                   `json:"throttleMs,omitempty"`
	ContinueOnError bool                  `json:"continueOnError,omitempty"`
	ToSQLFile       bool                  `json:"toSqlFile,omitempty"`
}
