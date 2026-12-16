package dbms

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func mustJSON(t *testing.T, v any) json.RawMessage {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func decodeAs[T any](t *testing.T, v any) T {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	var out T
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatalf("unmarshal %s failed: %v", string(b), err)
	}
	return out
}

func assertFaultCode(t *testing.T, err error, code string) {
	t.Helper()
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != code {
		t.Fatalf("expected fault code %q, got %v", code, err)
	}
}

func TestAll59MethodsDispatched(t *testing.T) {
	dataDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rem := remote.New(st, nil)
	defer rem.Close()
	svc, err := New(st, rem, dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	all59 := []string{
		"db.group.list", "db.group.save", "db.group.delete",
		"db.connection.list", "db.connection.probe", "db.connection.save", "db.connection.delete",
		"db.connection.parseUri", "db.connection.fromHostApp", "db.connection.discoverHost",
		"db.session.open", "db.session.close", "db.session.list", "db.session.useDatabase",
		"db.session.txBegin", "db.session.txCommit", "db.session.txRollback", "db.session.txSavepoint",
		"db.meta.listObjects", "db.meta.inspectObject", "db.meta.getDDL", "db.meta.previewDDL",
		"db.meta.applyDDL", "db.meta.dropObject", "db.meta.renameObject", "db.meta.truncateTable", "db.meta.completionIndex",
		"db.query.execute", "db.query.fetchMore", "db.query.closeCursor", "db.query.readCell",
		"db.query.cancel", "db.query.format", "db.query.explain",
		"db.query.history.list", "db.query.history.delete",
		"db.query.saved.list", "db.query.saved.save", "db.query.saved.delete",
		"db.query.snippet.list", "db.query.snippet.save", "db.query.snippet.delete",
		"db.favorites.list", "db.favorites.save", "db.favorites.delete",
		"db.data.browse", "db.data.lookupFk", "db.data.applyChanges",
		"db.redis.scanKeys", "db.redis.getKey", "db.redis.mutateKey", "db.redis.execCommand", "db.redis.info",
		"db.job.validate", "db.job.start", "db.job.list", "db.job.get", "db.job.cancel", "db.job.clearLogs",
	}
	if len(all59) != 59 {
		t.Fatalf("expected 59 methods, got %d", len(all59))
	}
	for _, m := range all59 {
		_, err := svc.Handle(context.Background(), m, json.RawMessage(`{}`))
		var fault *rpc.Fault
		if errors.As(err, &fault) && fault.Code == "UNKNOWN_METHOD" {
			t.Errorf("method %q returned UNKNOWN_METHOD", m)
		}
	}
}

func TestSQLiteFullWorkbenchE2E(t *testing.T) {
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rem := remote.New(st, nil)
	defer rem.Close()

	var evMu sync.Mutex
	var events []rpc.Event
	emit := func(ev rpc.Event) {
		evMu.Lock()
		events = append(events, ev)
		evMu.Unlock()
	}

	svc, err := New(st, rem, dataDir, emit)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	ctx := context.Background()

	// 1. Groups CRUD
	grpRes, err := svc.Handle(ctx, "db.group.save", mustJSON(t, map[string]any{"name": "Local Dev", "color": "#22c55e", "sortOrder": 1}))
	if err != nil {
		t.Fatal(err)
	}
	grp := decodeAs[state.DbGroup](t, grpRes)

	// 2. Blocking internal state.db path on probe
	_, err = svc.Handle(ctx, "db.connection.probe", mustJSON(t, map[string]any{
		"connection": map[string]any{
			"name":          "Sneaky State",
			"engine":        "sqlite",
			"transportMode": "direct",
			"fileToken":     filepath.Join(dataDir, "state.db"),
		},
	}))
	assertFaultCode(t, err, "DB_SQLITE_FORBIDDEN_PATH")

	// 3. Probe & Save valid SQLite connection
	sqliteFile := filepath.Join(workDir, "workbench.sqlite")
	probeRaw, err := svc.Handle(ctx, "db.connection.probe", mustJSON(t, map[string]any{
		"connection": map[string]any{
			"groupId":       grp.ID,
			"name":          "Workbench SQLite",
			"engine":        "sqlite",
			"envTag":        "dev",
			"safeMode":      true,
			"transportMode": "direct",
			"fileToken":     sqliteFile,
		},
	}))
	if err != nil {
		t.Fatal(err)
	}
	probe := decodeAs[probeReadyResult](t, probeRaw)
	if probe.State != "ready" || probe.ProbeID == "" || probe.ServerVersion == "" {
		t.Fatalf("unexpected probe result: %+v", probe)
	}

	saveRaw, err := svc.Handle(ctx, "db.connection.save", mustJSON(t, map[string]any{"probeId": probe.ProbeID}))
	if err != nil {
		t.Fatal(err)
	}
	conn := decodeAs[ConnectionView](t, saveRaw)
	if conn.FileName != "workbench.sqlite" || !conn.CredentialReady {
		t.Fatalf("unexpected saved connection view: %+v", conn)
	}

	// 4. Open pinned session & verify list
	sessRaw, err := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"purpose":      "query",
	}))
	if err != nil {
		t.Fatal(err)
	}
	sess := decodeAs[session.SessionSummary](t, sessRaw)

	// 5. Preview & Apply DDL (create parent & child tables)
	ddlSpec := driver.DDLChangeSpec{
		Action: "create_table",
		Table: &driver.TableInspect{
			Name: "categories",
			Kind: "table",
			Columns: []driver.ColumnDef{
				{Name: "id", Type: "INTEGER", Nullable: false, PrimaryKey: true, AutoIncrement: true},
				{Name: "title", Type: "TEXT", Nullable: false},
			},
			PrimaryKey: []string{"id"},
		},
	}
	prevRaw, err := svc.Handle(ctx, "db.meta.previewDDL", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"spec":         ddlSpec,
	}))
	if err != nil {
		t.Fatal(err)
	}
	prev := decodeAs[driver.DDLPreview](t, prevRaw)
	if !strings.Contains(prev.SQL, "CREATE TABLE") {
		t.Fatalf("unexpected DDL preview: %+v", prev)
	}

	// Unconfirmed applyDDL must fail with DB_CONFIRM_REQUIRED
	_, err = svc.Handle(ctx, "db.meta.applyDDL", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"spec":         ddlSpec,
		"confirmed":    false,
	}))
	assertFaultCode(t, err, "DB_CONFIRM_REQUIRED")

	// Confirmed applyDDL succeeds
	if _, err := svc.Handle(ctx, "db.meta.applyDDL", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"sessionId":    sess.SessionID,
		"spec":         ddlSpec,
		"confirmed":    true,
		"expectedSql":  prev.SQL,
	})); err != nil {
		t.Fatal(err)
	}

	// Create second table with FK + LOB column via raw_ddl
	if _, err := svc.Handle(ctx, "db.meta.applyDDL", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"sessionId":    sess.SessionID,
		"spec": driver.DDLChangeSpec{
			Action: "raw_ddl",
			SQL:    `CREATE TABLE articles (id INTEGER PRIMARY KEY AUTOINCREMENT, cat_id INTEGER REFERENCES categories(id), title TEXT, body TEXT, raw_bin BLOB);`,
		},
		"confirmed": true,
	})); err != nil {
		t.Fatal(err)
	}

	// Verify completionIndex
	compRaw, err := svc.Handle(ctx, "db.meta.completionIndex", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"sessionId":    sess.SessionID,
	}))
	if err != nil {
		t.Fatal(err)
	}
	comp := decodeAs[driver.CompletionIndex](t, compRaw)
	if len(comp.Tables) != 2 || len(comp.Functions) == 0 {
		t.Fatalf("unexpected completion index: %+v", comp)
	}

	// 6. Data ApplyChanges (previewOnly, insert, update, optimistic conflict, browse, lookupFk)
	if _, err := svc.Handle(ctx, "db.data.applyChanges", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"table":     "categories",
		"confirmed": true,
		"changes": []map[string]any{
			{"op": "insert", "values": map[string]any{"title": "Database"}},
			{"op": "insert", "values": map[string]any{"title": "DevOps"}},
		},
	})); err != nil {
		t.Fatal(err)
	}

	// Stale original value triggers DB_ROW_CONFLICT
	_, err = svc.Handle(ctx, "db.data.applyChanges", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"table":     "categories",
		"confirmed": true,
		"changes": []map[string]any{
			{"op": "update", "key": map[string]any{"id": 1}, "original": map[string]any{"title": "WrongOldValue"}, "values": map[string]any{"title": "Updated"}},
		},
	}))
	assertFaultCode(t, err, "DB_ROW_CONFLICT")

	// Browse + LookupFK
	browseRaw, err := svc.Handle(ctx, "db.data.browse", mustJSON(t, map[string]any{
		"sessionId":  sess.SessionID,
		"table":      "categories",
		"sorts":      []map[string]any{{"column": "id", "direction": "asc"}},
		"countTotal": true,
	}))
	if err != nil {
		t.Fatal(err)
	}
	browse := decodeAs[driver.DataBrowseResult](t, browseRaw)
	if len(browse.Rows) != 2 || !browse.Editable || browse.TotalRows == nil || *browse.TotalRows != 2 {
		t.Fatalf("unexpected browse result: %+v", browse)
	}

	fkRaw, err := svc.Handle(ctx, "db.data.lookupFk", mustJSON(t, map[string]any{
		"sessionId":      sess.SessionID,
		"refTable":       "categories",
		"refColumn":      "id",
		"displayColumns": []string{"title"},
		"search":         "Dev",
	}))
	if err != nil {
		t.Fatal(err)
	}
	fk := decodeAs[driver.LookupFKResult](t, fkRaw)
	if len(fk.Rows) != 1 {
		t.Fatalf("expected 1 FK lookup row, got %+v", fk)
	}

	// 7. Dangerous SQL guardrail in db.query.execute
	dangRaw, err := svc.Handle(ctx, "db.query.execute", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"sql":       "DELETE FROM categories;",
	}))
	if err != nil {
		t.Fatal(err)
	}
	dang := decodeAs[queryExecuteResult](t, dangRaw)
	if !dang.RequiresConfirmation || len(dang.DangerousReasons) == 0 {
		t.Fatalf("expected dangerous SQL confirmation gate, got %+v", dang)
	}

	// 8. Async streaming query with >200 rows + LOB >16 KiB + FetchMore + ReadCell + Export
	bigBody := strings.Repeat("L", 20*1024)
	if _, err := svc.Handle(ctx, "db.data.applyChanges", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"table":     "articles",
		"confirmed": true,
		"changes": []map[string]any{
			{"op": "insert", "values": map[string]any{"cat_id": 1, "title": "Huge Post", "body": bigBody}},
		},
	})); err != nil {
		t.Fatal(err)
	}

	// Insert 15 more rows and query with maxRows=5 to test streaming cursor pagination
	for i := 0; i < 15; i++ {
		_, err := svc.Handle(ctx, "db.data.applyChanges", mustJSON(t, map[string]any{
			"sessionId": sess.SessionID,
			"table":     "articles",
			"confirmed": true,
			"changes": []map[string]any{
				{"op": "insert", "values": map[string]any{"cat_id": 1, "title": fmt.Sprintf("Post %d", i), "body": "short"}},
			},
		}))
		if err != nil {
			t.Fatal(err)
		}
	}

	execRaw, err := svc.Handle(ctx, "db.query.execute", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"sql":       "SELECT id, title, body FROM articles ORDER BY id ASC",
		"maxRows":   5,
	}))
	if err != nil {
		t.Fatal(err)
	}
	execRes := decodeAs[queryExecuteResult](t, execRaw)
	if execRes.ExecutionID == "" || execRes.StatementCount != 1 {
		t.Fatalf("unexpected execute result: %+v", execRes)
	}

	// Wait for db.query.done event
	waitEvent(t, &evMu, &events, func(ev rpc.Event) bool {
		if ev.Topic != "db.query.done" {
			return false
		}
		d := decodeAs[session.QueryDoneEventData](t, ev.Data)
		return d.ExecutionID == execRes.ExecutionID
	})

	// Extract meta + chunk events and verify editableTable detected via independent MetaPool while cursor stayed open
	var cursorID, lobCellID string
	var lobObj map[string]any
	var metaEditable bool
	var metaTable string
	evMu.Lock()
	for _, ev := range events {
		if ev.Topic == "db.query.meta" {
			m := decodeAs[session.QueryResultMeta](t, ev.Data)
			if m.ExecutionID == execRes.ExecutionID {
				metaEditable = m.Editable
				if m.EditableTable != nil {
					metaTable = m.EditableTable.Table
				}
			}
		}
		if ev.Topic == "db.query.chunk" {
			ch := decodeAs[session.QueryRowChunk](t, ev.Data)
			if ch.ExecutionID == execRes.ExecutionID {
				cursorID = ch.CursorID
				if len(ch.Rows) > 0 {
					if m, ok := ch.Rows[0][2].(map[string]any); ok {
						lobObj = m
						if id, ok := m["cellId"].(string); ok {
							lobCellID = id
						}
					}
				}
			}
		}
		if ev.Seq < 0 {
			t.Fatalf("negative seq emitted: %+v", ev)
		}
	}
	evMu.Unlock()

	if !metaEditable || metaTable != "articles" {
		t.Fatalf("expected editable=true table=articles via MetaPool, got editable=%v table=%q", metaEditable, metaTable)
	}
	if cursorID == "" {
		t.Fatal("expected open cursorId for paginated streaming query")
	}
	if lobCellID == "" {
		t.Fatal("expected LobRef cellId for 20 KiB body column")
	}

	// Fetch next page from cursor
	moreRaw, err := svc.Handle(ctx, "db.query.fetchMore", mustJSON(t, map[string]any{
		"cursorId": cursorID,
		"maxRows":  5,
	}))
	if err != nil {
		t.Fatal(err)
	}
	more := decodeAs[session.QueryRowChunk](t, moreRaw)
	if len(more.Rows) != 5 || more.Offset != 5 {
		t.Fatalf("unexpected fetchMore chunk: len=%d offset=%d", len(more.Rows), more.Offset)
	}
	if _, err := svc.Handle(ctx, "db.query.closeCursor", mustJSON(t, map[string]any{"cursorId": cursorID})); err != nil {
		t.Fatal(err)
	}

	// Update a row containing a DbLobRef in original via db.data.applyChanges (P0-2 regression)
	if _, err := svc.Handle(ctx, "db.data.applyChanges", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"table":     "articles",
		"confirmed": true,
		"changes": []map[string]any{
			{
				"op":       "update",
				"key":      map[string]any{"id": 1},
				"original": map[string]any{"id": 1, "title": "Huge Post", "body": lobObj},
				"values":   map[string]any{"title": "Huge Post Edited"},
			},
		},
	})); err != nil {
		t.Fatalf("db.data.applyChanges on LOB row failed: %v", err)
	}

	// Read LOB cell slice & export to authorized local path
	sliceRaw, err := svc.Handle(ctx, "db.query.readCell", mustJSON(t, map[string]any{
		"cellId": lobCellID, "offset": 0, "length": 1024, "encoding": "utf8",
	}))
	if err != nil {
		t.Fatal(err)
	}
	slice := decodeAs[session.ReadCellResult](t, sliceRaw)
	if !slice.HasMore || slice.Length != 1024 || slice.TotalBytes != int64(len(bigBody)) {
		t.Fatalf("unexpected readCell slice: %+v", slice)
	}
	lobOut := filepath.Join(workDir, "exported-lob.txt")
	if _, err := svc.Handle(ctx, "db.query.readCell", mustJSON(t, map[string]any{
		"cellId": lobCellID, "exportToken": lobOut,
	})); err != nil {
		t.Fatal(err)
	}
	if exported, err := os.ReadFile(lobOut); err != nil || len(exported) != len(bigBody) {
		t.Fatalf("LOB export mismatch: len=%d err=%v", len(exported), err)
	}

	// 9. Query history redaction, saved queries, built-in snippets, favorites, format, explain
	execSecretRaw, err := svc.Handle(ctx, "db.query.execute", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"sql":       "SELECT 'ok' -- password = 'LeakMeNot999'",
	}))
	if err != nil {
		t.Fatal(err)
	}
	execSecret := decodeAs[queryExecuteResult](t, execSecretRaw)
	waitEvent(t, &evMu, &events, func(ev rpc.Event) bool {
		if ev.Topic != "db.query.done" {
			return false
		}
		return decodeAs[session.QueryDoneEventData](t, ev.Data).ExecutionID == execSecret.ExecutionID
	})

	histRaw, err := svc.Handle(ctx, "db.query.history.list", mustJSON(t, map[string]any{"connectionId": conn.ID}))
	if err != nil {
		t.Fatal(err)
	}
	hist := decodeAs[[]state.DbQueryHistoryItem](t, histRaw)
	for _, h := range hist {
		if strings.Contains(h.SQLPreview, "LeakMeNot999") {
			t.Fatalf("password leaked into db_query_history: %q", h.SQLPreview)
		}
	}

	snipRaw, err := svc.Handle(ctx, "db.query.snippet.list", mustJSON(t, map[string]any{"engine": "sqlite"}))
	if err != nil {
		t.Fatal(err)
	}
	snips := decodeAs[[]state.DbQuerySnippet](t, snipRaw)
	if len(snips) < 3 {
		t.Fatalf("expected seeded sqlite snippets, got %d", len(snips))
	}

	// 10. Read-only session blocks writes across query, data, and meta
	roSessRaw, err := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"readOnly":     true,
		"purpose":      "query",
	}))
	if err != nil {
		t.Fatal(err)
	}
	roSess := decodeAs[session.SessionSummary](t, roSessRaw)

	_, err = svc.Handle(ctx, "db.query.execute", mustJSON(t, map[string]any{
		"sessionId": roSess.SessionID,
		"sql":       "INSERT INTO categories(title) VALUES ('Blocked')",
	}))
	assertFaultCode(t, err, "DB_READ_ONLY")

	_, err = svc.Handle(ctx, "db.data.applyChanges", mustJSON(t, map[string]any{
		"sessionId": roSess.SessionID,
		"table":     "categories",
		"confirmed": true,
		"changes":   []map[string]any{{"op": "insert", "values": map[string]any{"title": "Blocked"}}},
	}))
	assertFaultCode(t, err, "DB_READ_ONLY")

	_, err = svc.Handle(ctx, "db.meta.dropObject", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"sessionId":    roSess.SessionID,
		"kind":         "table",
		"name":         "articles",
		"confirmed":    true,
	}))
	assertFaultCode(t, err, "DB_READ_ONLY")

	// 11. Persistent dump_sql & run_sql_file jobs through RPC
	dumpPath := filepath.Join(workDir, "rpc-dump.sql")
	startRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "dump_sql",
		"requestKey":         "rpc-dump-req-1",
		"sourceConnectionId": conn.ID,
		"outputToken":        dumpPath,
	}))
	if err != nil {
		t.Fatal(err)
	}
	startRes := decodeAs[struct {
		JobID string `json:"jobId"`
	}](t, startRaw)

	waitEvent(t, &evMu, &events, func(ev rpc.Event) bool {
		if ev.Topic != "db.job.state" || ev.TaskID != startRes.JobID {
			return false
		}
		j := decodeAs[state.DbJob](t, ev.Data)
		return j.State == state.DbJobStateSucceeded
	})
	if b, err := os.ReadFile(dumpPath); err != nil || !strings.Contains(string(b), "Huge Post") {
		t.Fatalf("dump file invalid: err=%v len=%d", err, len(b))
	}

	// Cleanly close sessions
	if _, err := svc.Handle(ctx, "db.session.close", mustJSON(t, map[string]any{"sessionId": sess.SessionID})); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.Handle(ctx, "db.session.close", mustJSON(t, map[string]any{"sessionId": roSess.SessionID})); err != nil {
		t.Fatal(err)
	}
}

func TestURIParserHostAppPrefillAndDiscover(t *testing.T) {
	dataDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	svc, err := New(st, remote.New(st, nil), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	ctx := context.Background()

	// URI parser strips password and preserves structured fields
	parsedRaw, err := svc.Handle(ctx, "db.connection.parseUri", mustJSON(t, map[string]any{
		"uri": "postgresql://app_user:TopSecretPassword@10.0.1.5:5433/orders_db?sslmode=verify-full&search_path=sales",
	}))
	if err != nil {
		t.Fatal(err)
	}
	parsed := decodeAs[ParsedURI](t, parsedRaw)
	if parsed.Engine != "postgresql" || parsed.Host != "10.0.1.5" || parsed.Port != 5433 ||
		parsed.DatabaseName != "orders_db" || parsed.Username != "app_user" ||
		!parsed.HasPassword || parsed.TlsMode != "verify-full" ||
		parsed.Options == nil || parsed.Options.PostgreSQL == nil || parsed.Options.PostgreSQL.SearchPath != "sales" {
		t.Fatalf("unexpected parsed URI: %+v", parsed)
	}
	serialized, _ := json.Marshal(parsed)
	if strings.Contains(string(serialized), "TopSecretPassword") {
		t.Fatalf("password leaked in parseUri response: %s", string(serialized))
	}

	// Seed a synthetic RelayDock host + persisted operation_tasks MariaDB detection
	_, err = st.DB.ExecContext(ctx, `INSERT INTO hosts(id, name, address, port, username, group_name, auth, os, os_version, arch, fingerprint, last_seen, credential_ref)
		VALUES ('host-db-1', 'AppNode-01', '10.10.0.8', 22, 'ops', 'prod', 'password', 'ubuntu', '24.04', 'amd64', 'SHA256:fake', '', '')`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.DB.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS operation_tasks (
		id TEXT PRIMARY KEY, host_id TEXT, app_id TEXT, version TEXT, kind TEXT, state TEXT, updated_at TEXT, result TEXT
	)`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.DB.ExecContext(ctx, `INSERT INTO operation_tasks(id, host_id, app_id, version, kind, state, updated_at, result)
		VALUES ('op-1', 'host-db-1', 'mariadb', '11.4.7', 'detect', 'succeeded', '2026-12-15T08:00:00Z',
		'{"installed":true,"running":true,"version":"11.4.7","port":3307,"bindAddress":"127.0.0.1","allowRemoteEffective":false,"configPath":"/etc/mysql/mariadb.conf.d/50-server.cnf"}')`)
	if err != nil {
		t.Fatal(err)
	}

	prefillRaw, err := svc.Handle(ctx, "db.connection.fromHostApp", mustJSON(t, map[string]any{
		"hostId": "host-db-1",
		"appId":  "mariadb",
	}))
	if err != nil {
		t.Fatal(err)
	}
	prefill := decodeAs[fromHostAppResult](t, prefillRaw)
	if prefill.Draft.Engine != "mariadb" || prefill.Draft.Port != 3307 || prefill.Draft.Host != "127.0.0.1" ||
		prefill.Draft.TransportMode != "relaydock_host" || prefill.Draft.SshHostID != "host-db-1" || prefill.Draft.Password != nil {
		t.Fatalf("unexpected fromHostApp draft: %+v", prefill)
	}

	discRaw, err := svc.Handle(ctx, "db.connection.discoverHost", mustJSON(t, map[string]any{
		"hostId":        "host-db-1",
		"includeDocker": false,
	}))
	if err != nil {
		t.Fatal(err)
	}
	disc := decodeAs[discoverHostResult](t, discRaw)
	if len(disc.Items) != 1 || disc.Items[0].Engine != "mariadb" || disc.Items[0].Port != 3307 || !disc.Items[0].Running {
		t.Fatalf("unexpected discoverHost result: %+v", disc)
	}
}

func TestRedisLoopbackAndGuardrails(t *testing.T) {
	// Lightweight loopback RESP2 Redis simulator supporting PING, INFO, CONFIG GET, SCAN, TYPE, TTL, GET, SET, DEL, HSET, HSCAN, HLEN, OBJECT, MEMORY, DBSIZE
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	var kvMu sync.Mutex
	store := map[string]string{"session:u1": "alice", "session:u2": "bob"}
	go serveMiniRedis(ln, &kvMu, store)

	dataDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	svc, err := New(st, remote.New(st, nil), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	ctx := context.Background()
	port := ln.Addr().(*net.TCPAddr).Port

	saveRaw, err := svc.Handle(ctx, "db.connection.save", mustJSON(t, map[string]any{
		"connection": map[string]any{
			"name":          "Loopback Redis",
			"engine":        "redis",
			"host":          "127.0.0.1",
			"port":          port,
			"transportMode": "direct",
			"tlsMode":       "disabled",
			"authMode":      "none",
		},
	}))
	if err != nil {
		t.Fatal(err)
	}
	conn := decodeAs[ConnectionView](t, saveRaw)

	sessRaw, err := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{"connectionId": conn.ID}))
	if err != nil {
		t.Fatal(err)
	}
	sess := decodeAs[session.SessionSummary](t, sessRaw)

	// SCAN keys
	scanRaw, err := svc.Handle(ctx, "db.redis.scanKeys", mustJSON(t, map[string]any{
		"sessionId":   sess.SessionID,
		"pattern":     "session:*",
		"cursor":      "0",
		"count":       50,
		"includeMeta": true,
	}))
	if err != nil {
		t.Fatal(err)
	}
	scan := decodeAs[driver.RedisScanResult](t, scanRaw)
	if len(scan.Keys) != 2 {
		t.Fatalf("expected 2 scanned Redis keys, got %+v", scan)
	}

	// Get key
	getRaw, err := svc.Handle(ctx, "db.redis.getKey", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"key":       "session:u1",
	}))
	if err != nil {
		t.Fatal(err)
	}
	kv := decodeAs[driver.RedisKeyValue](t, getRaw)
	if kv.Type != "string" || kv.StringValue == nil || *kv.StringValue != "alice" {
		t.Fatalf("unexpected getKey: %+v", kv)
	}

	// Mutate key (set_string)
	if _, err := svc.Handle(ctx, "db.redis.mutateKey", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"key":       "session:u3",
		"action":    "set_string",
		"value":     "charlie",
	})); err != nil {
		t.Fatal(err)
	}

	// KEYS * must be hard-blocked with DB_REDIS_COMMAND_BLOCKED
	_, err = svc.Handle(ctx, "db.redis.execCommand", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"command":   "KEYS",
		"args":      []string{"*"},
	}))
	assertFaultCode(t, err, "DB_REDIS_COMMAND_BLOCKED")

	// FLUSHALL without confirmation must return requiresConfirmation=true
	flushRaw, err := svc.Handle(ctx, "db.redis.execCommand", mustJSON(t, map[string]any{
		"sessionId": sess.SessionID,
		"command":   "FLUSHALL",
	}))
	if err != nil {
		t.Fatal(err)
	}
	flush := decodeAs[driver.RedisExecResult](t, flushRaw)
	if !flush.RequiresConfirmation || flush.OK {
		t.Fatalf("expected FLUSHALL confirmation gate, got %+v", flush)
	}

	// INFO parsing
	infoRaw, err := svc.Handle(ctx, "db.redis.info", mustJSON(t, map[string]any{"sessionId": sess.SessionID}))
	if err != nil {
		t.Fatal(err)
	}
	info := decodeAs[driver.RedisInfoResult](t, infoRaw)
	if info.DBCount != 16 || len(info.Sections) < 2 || len(info.Databases) != 1 {
		t.Fatalf("unexpected Redis INFO: %+v", info)
	}
}

func TestStandaloneSSHTwoPhaseTOFUProbe(t *testing.T) {
	// Spin up a real loopback SSH server just for host-key discovery & wrong-key blocking
	hostKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	signer, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}
	expectedFP := ssh.FingerprintSHA256(signer.PublicKey())
	sshCfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			return &ssh.Permissions{}, nil
		},
	}
	sshCfg.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				sc, _, reqs, err := ssh.NewServerConn(conn, sshCfg)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				_ = sc.Wait()
			}(c)
		}
	}()

	dataDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rem := remote.New(st, nil)
	defer rem.Close()
	svc, err := New(st, rem, dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	sshPort := ln.Addr().(*net.TCPAddr).Port
	draft := map[string]any{
		"name":          "Remote Redis via Jump",
		"engine":        "redis",
		"host":          "127.0.0.1",
		"port":          6379,
		"transportMode": "standalone_ssh",
		"tlsMode":       "disabled",
		"sshTunnel": map[string]any{
			"address":  "127.0.0.1",
			"port":     sshPort,
			"username": "jump",
			"auth":     "password",
			"secret":   "pw",
		},
	}

	// Phase 1: probe without acceptSshFingerprint -> returns state="trust_ssh"
	p1Raw, err := svc.Handle(context.Background(), "db.connection.probe", mustJSON(t, map[string]any{"connection": draft}))
	if err != nil {
		t.Fatal(err)
	}
	p1 := decodeAs[probeTrustSSHResult](t, p1Raw)
	if p1.State != "trust_ssh" || p1.SSHFingerprint != expectedFP || p1.Changed {
		t.Fatalf("unexpected trust_ssh response: %+v (want fp=%q)", p1, expectedFP)
	}

	// Phase 2 with mismatched fingerprint -> HOST_KEY_CHANGED
	_, err = svc.Handle(context.Background(), "db.connection.probe", mustJSON(t, map[string]any{
		"connection":           draft,
		"acceptSshFingerprint": "SHA256:MismatchedFingerprint",
	}))
	assertFaultCode(t, err, "HOST_KEY_CHANGED")
}

func waitEvent(t *testing.T, mu *sync.Mutex, events *[]rpc.Event, pred func(rpc.Event) bool) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		for _, ev := range *events {
			if pred(ev) {
				mu.Unlock()
				return
			}
		}
		mu.Unlock()
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("timed out waiting for expected event")
}

func serveMiniRedis(ln net.Listener, mu *sync.Mutex, kv map[string]string) {
	for {
		c, err := ln.Accept()
		if err != nil {
			return
		}
		go func(conn net.Conn) {
			defer conn.Close()
			r := bufio.NewReader(conn)
			for {
				args, err := readRESPArray(r)
				if err != nil || len(args) == 0 {
					return
				}
				cmd := strings.ToUpper(args[0])
				switch cmd {
				case "HELLO":
					_, _ = conn.Write([]byte("-ERR unknown command 'HELLO'\r\n"))
				case "PING":
					_, _ = conn.Write([]byte("+PONG\r\n"))
				case "SELECT":
					_, _ = conn.Write([]byte("+OK\r\n"))
				case "INFO":
					body := "# Server\r\nredis_version:7.2.3\r\n# Keyspace\r\ndb0:keys=2,expires=0,avg_ttl=0\r\n"
					_, _ = fmt.Fprintf(conn, "$%d\r\n%s\r\n", len(body), body)
				case "CONFIG":
					_, _ = conn.Write([]byte("*2\r\n$9\r\ndatabases\r\n$2\r\n16\r\n"))
				case "DBSIZE":
					mu.Lock()
					n := len(kv)
					mu.Unlock()
					_, _ = fmt.Fprintf(conn, ":%d\r\n", n)
				case "SCAN":
					mu.Lock()
					keys := make([]string, 0, len(kv))
					for k := range kv {
						keys = append(keys, k)
					}
					mu.Unlock()
					var b strings.Builder
					fmt.Fprintf(&b, "*2\r\n$1\r\n0\r\n*%d\r\n", len(keys))
					for _, k := range keys {
						fmt.Fprintf(&b, "$%d\r\n%s\r\n", len(k), k)
					}
					_, _ = conn.Write([]byte(b.String()))
				case "TYPE":
					mu.Lock()
					_, ok := kv[args[1]]
					mu.Unlock()
					if ok {
						_, _ = conn.Write([]byte("+string\r\n"))
					} else {
						_, _ = conn.Write([]byte("+none\r\n"))
					}
				case "TTL":
					_, _ = conn.Write([]byte(":-1\r\n"))
				case "OBJECT":
					_, _ = conn.Write([]byte("$6\r\nembstr\r\n"))
				case "MEMORY":
					_, _ = conn.Write([]byte(":64\r\n"))
				case "GET":
					mu.Lock()
					v, ok := kv[args[1]]
					mu.Unlock()
					if !ok {
						_, _ = conn.Write([]byte("$-1\r\n"))
					} else {
						_, _ = fmt.Fprintf(conn, "$%d\r\n%s\r\n", len(v), v)
					}
				case "SET":
					mu.Lock()
					kv[args[1]] = args[2]
					mu.Unlock()
					_, _ = conn.Write([]byte("+OK\r\n"))
				case "DEL":
					mu.Lock()
					delete(kv, args[1])
					mu.Unlock()
					_, _ = conn.Write([]byte(":1\r\n"))
				default:
					_, _ = conn.Write([]byte("+OK\r\n"))
				}
			}
		}(c)
	}
}

func readRESPArray(r *bufio.Reader) ([]string, error) {
	line, err := r.ReadString('\n')
	if err != nil {
		return nil, err
	}
	line = strings.TrimRight(line, "\r\n")
	if !strings.HasPrefix(line, "*") {
		return strings.Fields(line), nil
	}
	count, err := strconv.Atoi(line[1:])
	if err != nil {
		return nil, err
	}
	out := make([]string, 0, count)
	for i := 0; i < count; i++ {
		hdr, err := r.ReadString('\n')
		if err != nil {
			return nil, err
		}
		hdr = strings.TrimRight(hdr, "\r\n")
		if !strings.HasPrefix(hdr, "$") {
			out = append(out, hdr)
			continue
		}
		ln, err := strconv.Atoi(hdr[1:])
		if err != nil {
			return nil, err
		}
		buf := make([]byte, ln+2)
		if _, err := bufio.NewReader(r).Read(buf[:0]); err != nil {
			return nil, err
		}
		n := 0
		for n < len(buf) {
			k, err := r.Read(buf[n:])
			if err != nil {
				return nil, err
			}
			n += k
		}
		out = append(out, string(buf[:ln]))
	}
	return out, nil
}

type forbidIntrospectConn struct {
	driver.PinnedConn
	t *testing.T
}

func (f *forbidIntrospectConn) Introspector() driver.MetaIntrospector {
	f.t.Fatalf("detectEditableSelect must never invoke sess.Conn.Introspector() while a streaming cursor is open")
	return nil
}

func TestDetectEditableSelectUsesMetaPoolNotPinnedConn(t *testing.T) {
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	svc, err := New(st, remote.New(st, nil), dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	ctx := context.Background()
	sqliteFile := filepath.Join(workDir, "meta-pool-check.sqlite")
	saveRaw, err := svc.Handle(ctx, "db.connection.save", mustJSON(t, map[string]any{
		"connection": map[string]any{
			"name":          "MetaPool Check",
			"engine":        "sqlite",
			"transportMode": "direct",
			"fileToken":     sqliteFile,
		},
	}))
	if err != nil {
		t.Fatal(err)
	}
	conn := decodeAs[ConnectionView](t, saveRaw)

	sessRaw, err := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"purpose":      "query",
	}))
	if err != nil {
		t.Fatal(err)
	}
	sessSummary := decodeAs[session.SessionSummary](t, sessRaw)

	if _, err := svc.Handle(ctx, "db.meta.applyDDL", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"sessionId":    sessSummary.SessionID,
		"spec": driver.DDLChangeSpec{
			Action: "raw_ddl",
			SQL:    `CREATE TABLE widgets (id INTEGER PRIMARY KEY, label TEXT);`,
		},
		"confirmed": true,
	})); err != nil {
		t.Fatal(err)
	}

	pinnedSess, err := svc.sessions.Get(sessSummary.SessionID)
	if err != nil {
		t.Fatal(err)
	}
	guardedSess := &session.PinnedSession{
		ID:             pinnedSess.ID,
		ConnectionID:   pinnedSess.ConnectionID,
		ConnectionName: pinnedSess.ConnectionName,
		Engine:         pinnedSess.Engine,
		Conn:           &forbidIntrospectConn{PinnedConn: pinnedSess.Conn, t: t},
	}

	editable, tbl := svc.detectEditableSelect(ctx, guardedSess, "SELECT id, label FROM widgets", []driver.QueryColumn{
		{Name: "id"}, {Name: "label"},
	})
	if !editable || tbl == nil || tbl.Table != "widgets" || len(tbl.PrimaryKey) != 1 || tbl.PrimaryKey[0] != "id" {
		t.Fatalf("expected editable=true table=widgets pk=[id] via MetaPool, got editable=%v tbl=%+v", editable, tbl)
	}
}
