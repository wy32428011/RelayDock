// Package search implements Phase 3 asynchronous global object and data search
// across multiple database connections with bounded concurrency, streaming pagination,
// Redis SCAN safety, maxHits capping, and real-time cancellation.
package search

import (
	"context"

	"remoteinstaller.local/core/internal/dbms/driver"
)

// ConnResolver resolves a saved connection ID into a driver.ResolvedConfig.
type ConnResolver func(ctx context.Context, connectionID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

// StartParams mirrors DbSearchStartParams in packages/protocol/index.ts.
type StartParams struct {
	ConnectionIDs []string `json:"connectionIds"`
	Scope         string   `json:"scope"` // "objects" | "data" | "both"
	Query         string   `json:"query"`
	MatchMode     string   `json:"matchMode,omitempty"` // "contains" | "exact" | "regex"
	CaseSensitive bool     `json:"caseSensitive,omitempty"`
	Databases     []string `json:"databases,omitempty"`
	ObjectKinds   []string `json:"objectKinds,omitempty"`
	MaxHits       int      `json:"maxHits,omitempty"`
}

// Hit mirrors DbSearchHit in packages/protocol/index.ts.
type Hit struct {
	SearchID       string         `json:"searchId"`
	ConnectionID   string         `json:"connectionId"`
	ConnectionName string         `json:"connectionName"`
	Engine         string         `json:"engine"`
	Database       string         `json:"database,omitempty"`
	Schema         string         `json:"schema,omitempty"`
	HitKind        string         `json:"hitKind"` // "object" | "column" | "source" | "data" | "redis_key"
	ObjectKind     string         `json:"objectKind,omitempty"`
	ObjectName     string         `json:"objectName"`
	ColumnName     string         `json:"columnName,omitempty"`
	Snippet        string         `json:"snippet"`
	PrimaryKey     map[string]any `json:"primaryKey,omitempty"`
}

// DoneEventData mirrors DbSearchDoneEventData in packages/protocol/index.ts.
type DoneEventData struct {
	SearchID           string   `json:"searchId"`
	Status             string   `json:"status"` // "succeeded" | "failed" | "cancelled"
	TotalHits          int      `json:"totalHits"`
	Truncated          bool     `json:"truncated,omitempty"`
	ScannedConnections int      `json:"scannedConnections"`
	ScannedObjects     int      `json:"scannedObjects"`
	ElapsedMs          int64    `json:"elapsedMs"`
	Warnings           []string `json:"warnings,omitempty"`
	ErrorCode          string   `json:"errorCode,omitempty"`
	ErrorMessage       string   `json:"errorMessage,omitempty"`
}
