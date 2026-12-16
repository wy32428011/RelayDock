// Package monitor implements Phase 3 database server real-time monitoring,
// process list inspection & termination, server configuration variables (with SFTP configPathHint),
// and active lock wait inspection across all 7 engines.
package monitor

import (
	"context"

	"remoteinstaller.local/core/internal/dbms/driver"
)

// ConnResolver resolves a saved connection ID into a driver.ResolvedConfig.
type ConnResolver func(ctx context.Context, connectionID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

// Capabilities mirrors DbMonitorCapabilities in packages/protocol/index.ts.
type Capabilities struct {
	RealtimeMetrics bool `json:"realtimeMetrics"`
	ProcessList     bool `json:"processList"`
	KillQuery       bool `json:"killQuery"`
	KillConnection  bool `json:"killConnection"`
	Variables       bool `json:"variables"`
	Locks           bool `json:"locks"`
	Replication     bool `json:"replication,omitempty"`
	SlowQueries     bool `json:"slowQueries,omitempty"`
}

// SubscribeParams mirrors DbMonitorSubscribeParams.
type SubscribeParams struct {
	ConnectionID string `json:"connectionId"`
	IntervalMs   int    `json:"intervalMs,omitempty"`
}

// SubscribeResult mirrors DbMonitorSubscribeResult.
type SubscribeResult struct {
	SubscriptionID string       `json:"subscriptionId"`
	SessionID      string       `json:"sessionId"`
	IntervalMs     int          `json:"intervalMs"`
	Capabilities   Capabilities `json:"capabilities"`
}

// UnsubscribeParams mirrors DbMonitorUnsubscribeParams.
type UnsubscribeParams struct {
	SubscriptionID string `json:"subscriptionId,omitempty"`
	SessionID      string `json:"sessionId,omitempty"`
}

// MetricsEventData mirrors DbMonitorMetricsEventData.
type MetricsEventData struct {
	SubscriptionID    string         `json:"subscriptionId"`
	ConnectionID      string         `json:"connectionId"`
	Engine            string         `json:"engine"`
	CollectedAt       string         `json:"collectedAt"`
	ConnectionsActive int64          `json:"connectionsActive"`
	ConnectionsMax    *int64         `json:"connectionsMax,omitempty"`
	QPS               *float64       `json:"qps,omitempty"`
	TPS               *float64       `json:"tps,omitempty"`
	CacheHitRatio     *float64       `json:"cacheHitRatio,omitempty"`
	MemoryUsedBytes   *int64         `json:"memoryUsedBytes,omitempty"`
	MemoryMaxBytes    *int64         `json:"memoryMaxBytes,omitempty"`
	ReplicationLagSec *float64       `json:"replicationLagSec,omitempty"`
	SlowQueries       *int64         `json:"slowQueries,omitempty"`
	UptimeSec         *int64         `json:"uptimeSec,omitempty"`
	Extra             map[string]any `json:"extra,omitempty"`
}

// ProcessInfo mirrors DbProcessInfo.
type ProcessInfo struct {
	ID              string `json:"id"`
	User            string `json:"user,omitempty"`
	Host            string `json:"host,omitempty"`
	Database        string `json:"database,omitempty"`
	Command         string `json:"command,omitempty"`
	State           string `json:"state,omitempty"`
	DurationMs      *int64 `json:"durationMs,omitempty"`
	Query           string `json:"query,omitempty"`
	WaitEvent       string `json:"waitEvent,omitempty"`
	BlockingPID     string `json:"blockingPid,omitempty"`
	ApplicationName string `json:"applicationName,omitempty"`
	Idle            bool   `json:"idle,omitempty"`
	Killable        bool   `json:"killable,omitempty"`
}

// ProcessListParams mirrors DbMonitorProcessListParams.
type ProcessListParams struct {
	ConnectionID string `json:"connectionId"`
	IncludeIdle  bool   `json:"includeIdle,omitempty"`
}

// ProcessListResult mirrors DbMonitorProcessListResult.
type ProcessListResult struct {
	Processes   []ProcessInfo `json:"processes"`
	CollectedAt string        `json:"collectedAt"`
}

// KillProcessParams mirrors DbMonitorKillProcessParams.
type KillProcessParams struct {
	ConnectionID string `json:"connectionId"`
	ProcessID    string `json:"processId"`
	Mode         string `json:"mode,omitempty"` // "query" | "connection"
	Confirmed    bool   `json:"confirmed,omitempty"`
}

// KillProcessResult mirrors DbMonitorKillProcessResult.
type KillProcessResult struct {
	Killed  bool   `json:"killed"`
	Summary string `json:"summary"`
}

// ServerVariable mirrors DbServerVariable.
type ServerVariable struct {
	Name         string `json:"name"`
	Value        string `json:"value"`
	Category     string `json:"category,omitempty"`
	Unit         string `json:"unit,omitempty"`
	Description  string `json:"description,omitempty"`
	Dynamic      *bool  `json:"dynamic,omitempty"`
	DefaultValue string `json:"defaultValue,omitempty"`
	Source       string `json:"source,omitempty"`
}

// VariablesParams mirrors DbMonitorVariablesParams.
type VariablesParams struct {
	ConnectionID string `json:"connectionId"`
	Filter       string `json:"filter,omitempty"`
}

// VariablesResult mirrors DbMonitorVariablesResult.
type VariablesResult struct {
	Variables      []ServerVariable `json:"variables"`
	ConfigPathHint string           `json:"configPathHint,omitempty"`
}

// LockInfo mirrors DbLockInfo.
type LockInfo struct {
	ID            string `json:"id,omitempty"`
	LockType      string `json:"lockType"`
	Mode          string `json:"mode,omitempty"`
	Status        string `json:"status,omitempty"`
	Database      string `json:"database,omitempty"`
	ObjectName    string `json:"objectName,omitempty"`
	WaitingPID    string `json:"waitingPid,omitempty"`
	BlockingPID   string `json:"blockingPid,omitempty"`
	WaitingUser   string `json:"waitingUser,omitempty"`
	BlockingUser  string `json:"blockingUser,omitempty"`
	WaitingQuery  string `json:"waitingQuery,omitempty"`
	BlockingQuery string `json:"blockingQuery,omitempty"`
	WaitDuration  *int64 `json:"waitDurationMs,omitempty"`
}

// LocksParams mirrors DbMonitorLocksParams.
type LocksParams struct {
	ConnectionID string `json:"connectionId"`
}

// LocksResult mirrors DbMonitorLocksResult.
type LocksResult struct {
	Locks       []LockInfo `json:"locks"`
	CollectedAt string     `json:"collectedAt"`
}

// SlowQueryDigest mirrors DbSlowQueryDigest in packages/protocol/index.ts.
type SlowQueryDigest struct {
	DigestSQL       string   `json:"digestSql"`
	SampleSQL       string   `json:"sampleSql,omitempty"`
	Count           int64    `json:"count"`
	TotalTimeMs     float64  `json:"totalTimeMs"`
	AvgTimeMs       float64  `json:"avgTimeMs"`
	MaxTimeMs       float64  `json:"maxTimeMs"`
	RowsExaminedAvg *float64 `json:"rowsExaminedAvg,omitempty"`
	RowsSentAvg     *float64 `json:"rowsSentAvg,omitempty"`
	Schema          string   `json:"schema,omitempty"`
	LastSeenAt      string   `json:"lastSeenAt,omitempty"`
}

// SlowQueriesParams mirrors DbMonitorSlowQueriesParams.
type SlowQueriesParams struct {
	ConnectionID  string  `json:"connectionId"`
	Limit         int     `json:"limit,omitempty"`
	MinDurationMs float64 `json:"minDurationMs,omitempty"`
}

// SlowQueriesResult mirrors DbMonitorSlowQueriesResult.
type SlowQueriesResult struct {
	Items       []SlowQueryDigest `json:"items"`
	Source      string            `json:"source"`
	CollectedAt string            `json:"collectedAt"`
}

// SetVariableParams mirrors DbMonitorSetVariableParams in packages/protocol/index.ts.
type SetVariableParams struct {
	ConnectionID string `json:"connectionId"`
	Name         string `json:"name"`
	Value        string `json:"value"`
	Scope        string `json:"scope,omitempty"` // "global" | "session" | "system"
	Persist      bool   `json:"persist,omitempty"`
	Confirmed    bool   `json:"confirmed,omitempty"`
}

// SetVariableResult mirrors DbMonitorSetVariableResult in packages/protocol/index.ts.
type SetVariableResult struct {
	OK            bool     `json:"ok"`
	Name          string   `json:"name"`
	PreviousValue string   `json:"previousValue,omitempty"`
	NewValue      string   `json:"newValue"`
	ExecutedSQL   string   `json:"executedSql"`
	Warnings      []string `json:"warnings,omitempty"`
}

// AlertEventData mirrors DbMonitorAlertEventData in packages/protocol/index.ts.
type AlertEventData struct {
	RuleID       string  `json:"ruleId"`
	RuleName     string  `json:"ruleName"`
	ConnectionID string  `json:"connectionId"`
	Metric       string  `json:"metric"`
	Value        float64 `json:"value"`
	Threshold    float64 `json:"threshold"`
	Operator     string  `json:"operator"`
	Message      string  `json:"message"`
	TriggeredAt  string  `json:"triggeredAt"`
}
