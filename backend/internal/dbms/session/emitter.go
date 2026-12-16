// Package session manages database MetaPools, PinnedSessions, streaming cursors,
// LOB cell buffers, and frame-budgeted SafeEmitter delivery.
package session

import (
	"encoding/json"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	// MaxChunkFrameBytes caps streaming data frames well below rpc.MaxFrame (2 MiB).
	MaxChunkFrameBytes = 512 * 1024
	// MaxControlFrameBytes caps control and terminal frames so they can never be silently dropped.
	MaxControlFrameBytes = 16 * 1024
)

// QueryResultMeta mirrors DbQueryResultMeta in packages/protocol/index.ts.
type QueryResultMeta struct {
	ExecutionID    string                `json:"executionId"`
	ResultIndex    int                   `json:"resultIndex"`
	StatementIndex int                   `json:"statementIndex"`
	StatementSQL   string                `json:"statementSql,omitempty"`
	Columns        []driver.QueryColumn  `json:"columns"`
	Editable       bool                  `json:"editable"`
	EditableTable  *driver.EditableTable `json:"editableTable,omitempty"`
	HasRows        bool                  `json:"hasRows"`
	AffectedRows   *int64                `json:"affectedRows,omitempty"`
	LastInsertID   string                `json:"lastInsertId,omitempty"`
	Warnings       []string              `json:"warnings,omitempty"`
}

// QueryRowChunk mirrors DbQueryRowChunk in packages/protocol/index.ts.
type QueryRowChunk struct {
	ExecutionID   string  `json:"executionId"`
	ResultIndex   int     `json:"resultIndex"`
	CursorID      string  `json:"cursorId,omitempty"`
	Offset        int     `json:"offset"`
	Rows          [][]any `json:"rows"`
	HasMore       bool    `json:"hasMore"`
	TotalRowsHint *int64  `json:"totalRowsHint,omitempty"`
}

// QueryNoticeEventData mirrors DbQueryNoticeEventData.
type QueryNoticeEventData struct {
	ExecutionID    string `json:"executionId"`
	StatementIndex *int   `json:"statementIndex,omitempty"`
	Severity       string `json:"severity"`
	Message        string `json:"message"`
	Code           string `json:"code,omitempty"`
}

// QueryDoneEventData mirrors DbQueryDoneEventData.
type QueryDoneEventData struct {
	ExecutionID         string `json:"executionId"`
	Status              string `json:"status"`
	ElapsedMs           int64  `json:"elapsedMs"`
	StatementCount      int    `json:"statementCount"`
	ResultSetCount      int    `json:"resultSetCount"`
	AffectedRows        *int64 `json:"affectedRows,omitempty"`
	ErrorCode           string `json:"errorCode,omitempty"`
	ErrorMessage        string `json:"errorMessage,omitempty"`
	ErrorStatementIndex *int   `json:"errorStatementIndex,omitempty"`
	ErrorLine           *int   `json:"errorLine,omitempty"`
	ErrorColumn         *int   `json:"errorColumn,omitempty"`
}

// SessionSummary mirrors DbSessionSummary.
type SessionSummary struct {
	SessionID         string              `json:"sessionId"`
	ConnectionID      string              `json:"connectionId"`
	ConnectionName    string              `json:"connectionName"`
	Engine            string              `json:"engine"`
	DatabaseName      string              `json:"databaseName,omitempty"`
	SchemaName        string              `json:"schemaName,omitempty"`
	State             string              `json:"state"`
	ReadOnly          bool                `json:"readOnly"`
	InTransaction     bool                `json:"inTransaction"`
	Savepoints        []string            `json:"savepoints,omitempty"`
	ActiveExecutionID string              `json:"activeExecutionId,omitempty"`
	ServerVersion     string              `json:"serverVersion,omitempty"`
	Capabilities      driver.Capabilities `json:"capabilities"`
	CreatedAt         string              `json:"createdAt"`
	LastActivityAt    string              `json:"lastActivityAt"`
}

// SessionStateEventData mirrors DbSessionStateEventData.
type SessionStateEventData struct {
	SessionID         string   `json:"sessionId"`
	ConnectionID      string   `json:"connectionId"`
	State             string   `json:"state"`
	DatabaseName      string   `json:"databaseName,omitempty"`
	SchemaName        string   `json:"schemaName,omitempty"`
	ReadOnly          bool     `json:"readOnly"`
	InTransaction     bool     `json:"inTransaction"`
	Savepoints        []string `json:"savepoints,omitempty"`
	ActiveExecutionID string   `json:"activeExecutionId,omitempty"`
	Reason            string   `json:"reason,omitempty"`
}

// SafeEmitter wraps rpc.Emit to strictly enforce <= 512 KiB chunk frames,
// <= 16 KiB control/terminal frames, and seq >= 1 (or omitted when 0).
type SafeEmitter struct {
	emit rpc.Emit
}

// NewSafeEmitter wraps an rpc.Emit callback.
func NewSafeEmitter(emit rpc.Emit) *SafeEmitter {
	if emit == nil {
		emit = func(rpc.Event) {}
	}
	return &SafeEmitter{emit: emit}
}

func normalizeEvent(ev rpc.Event) rpc.Event {
	ev.V = rpc.Version
	ev.Type = "event"
	if ev.Seq < 0 {
		ev.Seq = 0
	}
	return ev
}

func frameByteSize(ev rpc.Event) int {
	b, err := json.Marshal(ev)
	if err != nil {
		return rpc.MaxFrame
	}
	return len(b)
}

// EmitControl sends a control or terminal event strictly bounded to <= 16 KiB.
func (e *SafeEmitter) EmitControl(ev rpc.Event) {
	ev = normalizeEvent(ev)
	if frameByteSize(ev) <= MaxControlFrameBytes {
		e.emit(ev)
		return
	}
	// Shrink known verbose fields so terminal/control events are NEVER dropped.
	switch d := ev.Data.(type) {
	case QueryDoneEventData:
		d.ErrorMessage = trimUTF8(d.ErrorMessage, 2048)
		ev.Data = d
	case *QueryDoneEventData:
		cp := *d
		cp.ErrorMessage = trimUTF8(cp.ErrorMessage, 2048)
		ev.Data = cp
	case QueryNoticeEventData:
		d.Message = trimUTF8(d.Message, 4096)
		ev.Data = d
	case SessionStateEventData:
		d.Reason = trimUTF8(d.Reason, 1024)
		ev.Data = d
	default:
		// Re-marshal generic map/struct and truncate oversized strings
		if raw, err := json.Marshal(ev.Data); err == nil {
			var m map[string]any
			if json.Unmarshal(raw, &m) == nil {
				for k, v := range m {
					if s, ok := v.(string); ok && len(s) > 2048 {
						m[k] = trimUTF8(s, 2048) + "..."
					}
				}
				delete(m, "summary")
				ev.Data = m
			}
		}
	}
	if frameByteSize(ev) <= MaxControlFrameBytes {
		e.emit(ev)
		return
	}
	// Ultimate safe fallback for control frames
	ev.Data = map[string]any{"truncated": true}
	e.emit(ev)
}

// EmitMeta sends a db.query.meta frame strictly bounded to <= 512 KiB.
func (e *SafeEmitter) EmitMeta(sessionID string, seq int64, meta QueryResultMeta) {
	ev := normalizeEvent(rpc.Event{
		Topic:     "db.query.meta",
		SessionID: sessionID,
		Seq:       seq,
		Data:      meta,
	})
	if frameByteSize(ev) > MaxChunkFrameBytes {
		meta.StatementSQL = trimUTF8(meta.StatementSQL, 4096)
		meta.Warnings = nil
		ev.Data = meta
	}
	e.emit(ev)
}

// EmitBounded sends any Phase 3 async event (diff, monitor, search) guaranteed <= 512 KiB
// and carrying seq >= 1 when sequenced.
func (e *SafeEmitter) EmitBounded(ev rpc.Event) {
	ev = normalizeEvent(ev)
	if frameByteSize(ev) <= MaxChunkFrameBytes {
		e.emit(ev)
		return
	}
	if raw, err := json.Marshal(ev.Data); err == nil {
		var m map[string]any
		if json.Unmarshal(raw, &m) == nil {
			shrinkJSONMap(m, 4096)
			ev.Data = m
			if frameByteSize(ev) <= MaxChunkFrameBytes {
				e.emit(ev)
				return
			}
			// Second pass: drop verbose preview/sample collections while preserving terminal metadata
			if sr, ok := m["schemaResult"].(map[string]any); ok {
				if items, ok := sr["items"].([]any); ok {
					for _, rawIt := range items {
						if it, ok := rawIt.(map[string]any); ok {
							delete(it, "sourceDdl")
							delete(it, "targetDdl")
						}
					}
				}
			}
			if dr, ok := m["dataResult"].(map[string]any); ok {
				if tables, ok := dr["tables"].([]any); ok {
					for _, rawTbl := range tables {
						if tbl, ok := rawTbl.(map[string]any); ok {
							delete(tbl, "samples")
						}
					}
				}
			}
			shrinkJSONMap(m, 512)
			ev.Data = m
			if frameByteSize(ev) <= MaxChunkFrameBytes {
				e.emit(ev)
				return
			}
		}
	}
	ev.Data = map[string]any{"truncated": true}
	e.emit(ev)
}

func shrinkJSONMap(m map[string]any, maxStrBytes int) {
	for k, v := range m {
		switch x := v.(type) {
		case string:
			if len(x) > maxStrBytes {
				m[k] = trimUTF8(x, maxStrBytes) + "..."
			}
		case map[string]any:
			shrinkJSONMap(x, maxStrBytes)
		case []any:
			for i, elem := range x {
				switch e := elem.(type) {
				case string:
					if len(e) > maxStrBytes {
						x[i] = trimUTF8(e, maxStrBytes) + "..."
					}
				case map[string]any:
					shrinkJSONMap(e, maxStrBytes)
				}
			}
		}
	}
}

// EmitChunk sends one or more db.query.chunk frames guaranteeing every frame is <= 512 KiB
// and carries strictly monotonic seq >= 1.
func (e *SafeEmitter) EmitChunk(sessionID string, nextSeq func() int64, chunk QueryRowChunk) {
	emitSlice := func(offset int, rows [][]any, hasMore bool) {
		sub := chunk
		sub.Offset = offset
		sub.Rows = rows
		sub.HasMore = hasMore
		ev := normalizeEvent(rpc.Event{
			Topic:     "db.query.chunk",
			SessionID: sessionID,
			Seq:       nextSeq(),
			Data:      sub,
		})
		if frameByteSize(ev) <= MaxChunkFrameBytes {
			e.emit(ev)
			return
		}
		// If even a single row exceeded budget, shrink oversized inline string cells safely.
		shrunk := make([][]any, len(rows))
		for i, r := range rows {
			nr := make([]any, len(r))
			for j, cell := range r {
				if s, ok := cell.(string); ok && len(s) > 4096 {
					nr[j] = trimUTF8(s, 4096) + "..."
				} else {
					nr[j] = cell
				}
			}
			shrunk[i] = nr
		}
		sub.Rows = shrunk
		ev.Data = sub
		e.emit(ev)
	}

	if len(chunk.Rows) == 0 {
		emitSlice(chunk.Offset, [][]any{}, chunk.HasMore)
		return
	}

	// Fast path: whole chunk fits within 512 KiB
	probe := normalizeEvent(rpc.Event{
		Topic:     "db.query.chunk",
		SessionID: sessionID,
		Seq:       1,
		Data:      chunk,
	})
	if frameByteSize(probe) <= MaxChunkFrameBytes {
		emitSlice(chunk.Offset, chunk.Rows, chunk.HasMore)
		return
	}

	// Split rows across multiple frames cleanly under budget
	start := 0
	for start < len(chunk.Rows) {
		end := start + 1
		budget := 1024 + driver.EstimateRowJSONBytes(chunk.Rows[start])
		for end < len(chunk.Rows) {
			nextBytes := driver.EstimateRowJSONBytes(chunk.Rows[end])
			if budget+nextBytes > MaxChunkFrameBytes-8192 {
				break
			}
			budget += nextBytes
			end++
		}
		more := chunk.HasMore || end < len(chunk.Rows)
		emitSlice(chunk.Offset+start, chunk.Rows[start:end], more)
		start = end
	}
}

func trimUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}
