// Package datagen implements foreign-key topological synthetic data generation
// using pure-Go gofakeit/v7, built-in Chinese dictionaries, bounded ReDoS-safe regex
// generation, weighted enums, FK parent sampling, and read-only preview.
package datagen

import (
	"context"

	"remoteinstaller.local/core/internal/dbms/driver"
)

// ConnResolver resolves a saved connection ID into a driver.ResolvedConfig.
type ConnResolver func(ctx context.Context, connectionID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

// ColumnRule mirrors DbDataGenColumnRule in packages/protocol/index.ts.
type ColumnRule struct {
	Column     string    `json:"column"`
	Generator  string    `json:"generator"`
	NullRate   *float64  `json:"nullRate,omitempty"`
	Unique     bool      `json:"unique,omitempty"`
	Min        *float64  `json:"min,omitempty"`
	Max        *float64  `json:"max,omitempty"`
	Mean       *float64  `json:"mean,omitempty"`
	StdDev     *float64  `json:"stdDev,omitempty"`
	StartDate  string    `json:"startDate,omitempty"`
	EndDate    string    `json:"endDate,omitempty"`
	Pattern    string    `json:"pattern,omitempty"`
	Values     []any     `json:"values,omitempty"`
	Weights    []float64 `json:"weights,omitempty"`
	FkTable    string    `json:"fkTable,omitempty"`
	FkColumn   string    `json:"fkColumn,omitempty"`
	ConstValue any       `json:"constValue,omitempty"`
	Prefix     string    `json:"prefix,omitempty"`
	Step       *float64  `json:"step,omitempty"`
}

// TableRule mirrors DbDataGenTableRule in packages/protocol/index.ts.
type TableRule struct {
	Table    string       `json:"table"`
	RowCount int          `json:"rowCount"`
	Columns  []ColumnRule `json:"columns"`
}

// PreviewParams mirrors DbDataGenPreviewParams in packages/protocol/index.ts.
type PreviewParams struct {
	ConnectionID string      `json:"connectionId"`
	Database     string      `json:"database,omitempty"`
	Schema       string      `json:"schema,omitempty"`
	Tables       []TableRule `json:"tables"`
	SampleRows   int         `json:"sampleRows,omitempty"`
	Seed         *int64      `json:"seed,omitempty"`
}

// PreviewTable mirrors DbDataGenPreviewTable.
type PreviewTable struct {
	Table     string   `json:"table"`
	Columns   []string `json:"columns"`
	Rows      [][]any  `json:"rows"`
	TopoOrder int      `json:"topoOrder"`
}

// PreviewResult mirrors DbDataGenPreviewResult.
type PreviewResult struct {
	Tables []PreviewTable `json:"tables"`
}

// JobOptions mirrors DbDataGenJobOptions in packages/protocol/index.ts.
type JobOptions struct {
	Tables          []TableRule `json:"tables"`
	BatchSize       int         `json:"batchSize,omitempty"`
	Seed            *int64      `json:"seed,omitempty"`
	ContinueOnError bool        `json:"continueOnError,omitempty"`
	ToSQLFile       bool        `json:"toSqlFile,omitempty"`
	ProdConfirmed   bool        `json:"prodConfirmed,omitempty"`
}
