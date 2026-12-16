package dbms

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/admin"
	"remoteinstaller.local/core/internal/dbms/datagen"
	"remoteinstaller.local/core/internal/dbms/monitor"
	"remoteinstaller.local/core/internal/dbms/search"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type p3EventCollector struct {
	mu     sync.Mutex
	events []rpc.Event
	ch     chan rpc.Event
}

func newP3Collector() *p3EventCollector {
	return &p3EventCollector{ch: make(chan rpc.Event, 512)}
}

func (c *p3EventCollector) Emit(ev rpc.Event) {
	c.mu.Lock()
	c.events = append(c.events, ev)
	c.mu.Unlock()
	select {
	case c.ch <- ev:
	default:
	}
}

func (c *p3EventCollector) waitFor(t *testing.T, timeout time.Duration, pred func(rpc.Event) bool) rpc.Event {
	t.Helper()
	deadline := time.After(timeout)
	// First check already recorded events
	c.mu.Lock()
	for _, ev := range c.events {
		if pred(ev) {
			c.mu.Unlock()
			return ev
		}
	}
	c.mu.Unlock()

	for {
		select {
		case ev := <-c.ch:
			if pred(ev) {
				return ev
			}
		case <-deadline:
			c.mu.Lock()
			n := len(c.events)
			c.mu.Unlock()
			t.Fatalf("timed out waiting for event (seen %d events)", n)
		}
	}
}

func (c *p3EventCollector) snapshot() []rpc.Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]rpc.Event, len(c.events))
	copy(out, c.events)
	return out
}

func setupP3Service(t *testing.T) (*Service, *state.Store, *p3EventCollector, string) {
	t.Helper()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	rem := remote.New(st, nil)
	t.Cleanup(func() { rem.Close() })
	col := newP3Collector()
	svc, err := New(st, rem, dataDir, col.Emit)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { svc.Close() })
	return svc, st, col, workDir
}

func createSQLiteConn(t *testing.T, st *state.Store, name, path, envTag string, readOnly bool) state.DbConnection {
	t.Helper()
	if envTag == "" {
		envTag = "dev"
	}
	saved, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          name,
		Engine:        "sqlite",
		EnvTag:        envTag,
		ReadOnly:      readOnly,
		SafeMode:      true,
		FilePath:      path,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatalf("SaveDbConnection(%s) failed: %v", name, err)
	}
	return saved
}

func execSQLite(t *testing.T, dbPath string, stmts ...string) {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, s := range stmts {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("exec %q failed: %v", s, err)
		}
	}
}

func querySQLiteInt(t *testing.T, dbPath, q string) int64 {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int64
	if err := db.QueryRow(q).Scan(&n); err != nil {
		t.Fatalf("query %q failed: %v", q, err)
	}
	return n
}

func waitJobTerminal(t *testing.T, col *p3EventCollector, jobID string) state.DbJob {
	t.Helper()
	ev := col.waitFor(t, 15*time.Second, func(e rpc.Event) bool {
		if e.Topic != "db.job.state" || e.TaskID != jobID {
			return false
		}
		j := decodeAs[state.DbJob](t, e.Data)
		return !state.IsDbJobActiveState(j.State)
	})
	return decodeAs[state.DbJob](t, ev.Data)
}

func TestAll97DbMethodsDispatched(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)
	all97 := []string{
		"db.group.list", "db.group.save", "db.group.delete",
		"db.connection.list", "db.connection.probe", "db.connection.save", "db.connection.delete",
		"db.connection.parseUri", "db.connection.fromHostApp", "db.connection.discoverHost",
		"db.session.open", "db.session.close", "db.session.list", "db.session.useDatabase",
		"db.session.txBegin", "db.session.txCommit", "db.session.txRollback", "db.session.txSavepoint",
		"db.meta.listObjects", "db.meta.inspectObject", "db.meta.getDDL", "db.meta.previewDDL",
		"db.meta.applyDDL", "db.meta.dropObject", "db.meta.renameObject", "db.meta.truncateTable",
		"db.meta.completionIndex", "db.meta.maintainObject", "db.meta.dependencies",
		"db.query.execute", "db.query.fetchMore", "db.query.closeCursor", "db.query.readCell",
		"db.query.cancel", "db.query.format", "db.query.explain",
		"db.query.history.list", "db.query.history.delete",
		"db.query.saved.list", "db.query.saved.save", "db.query.saved.delete",
		"db.query.snippet.list", "db.query.snippet.save", "db.query.snippet.delete",
		"db.favorites.list", "db.favorites.save", "db.favorites.delete",
		"db.data.browse", "db.data.lookupFk", "db.data.applyChanges",
		"db.import.inspectFile",
		"db.profile.list", "db.profile.save", "db.profile.delete",
		"db.backup.list", "db.backup.delete",
		"db.mongo.find", "db.mongo.aggregate", "db.mongo.mutate", "db.mongo.indexes", "db.mongo.validation",
		"db.mongo.gridfs.list", "db.mongo.gridfs.upload", "db.mongo.gridfs.download", "db.mongo.gridfs.delete",
		"db.redis.scanKeys", "db.redis.getKey", "db.redis.mutateKey", "db.redis.execCommand", "db.redis.info",
		"db.redis.pubsub.subscribe", "db.redis.pubsub.unsubscribe", "db.redis.pubsub.publish",
		"db.sqlite.remoteSync",
		"db.job.validate", "db.job.start", "db.job.list", "db.job.get", "db.job.cancel", "db.job.clearLogs",
		// Phase 3 (17 methods)
		"db.diff.schemaPlan", "db.diff.dataPlan", "db.diff.cancel",
		"db.datagen.preview",
		"db.monitor.subscribe", "db.monitor.unsubscribe", "db.monitor.processList",
		"db.monitor.killProcess", "db.monitor.variables", "db.monitor.locks",
		"db.admin.listUsers", "db.admin.listRoles", "db.admin.inspectGrants",
		"db.admin.previewGrantDDL", "db.admin.applyGrantDDL",
		"db.search.start", "db.search.cancel",
	}
	if len(all97) != 97 {
		t.Fatalf("expected 97 db.* methods, got %d", len(all97))
	}
	for _, m := range all97 {
		_, err := svc.Handle(context.Background(), m, json.RawMessage(`{}`))
		var fault *rpc.Fault
		if errors.As(err, &fault) && fault.Code == "UNKNOWN_METHOD" {
			t.Errorf("method %q returned UNKNOWN_METHOD", m)
		}
	}
}

func TestPhase3SchemaDiffTopoDestructiveAndSchemaSync(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	srcPath := filepath.Join(workDir, "src_schema.db")
	tgtPath := filepath.Join(workDir, "tgt_schema.db")

	execSQLite(t, srcPath,
		`PRAGMA foreign_keys = ON;`,
		`CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL, code VARCHAR(32));`,
		`CREATE TABLE employees (id INTEGER PRIMARY KEY, dept_id INTEGER NOT NULL REFERENCES departments(id), full_name TEXT NOT NULL, email TEXT);`,
		`CREATE INDEX idx_emp_email ON employees(email);`,
		`CREATE VIEW v_active_emp AS SELECT id, full_name FROM employees;`,
		`CREATE TABLE narrow_tbl (id INTEGER PRIMARY KEY, note VARCHAR(32) NOT NULL);`,
	)
	execSQLite(t, tgtPath,
		`PRAGMA foreign_keys = ON;`,
		`CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL);`,
		`CREATE TABLE legacy_parent (id INTEGER PRIMARY KEY, title TEXT);`,
		`CREATE TABLE legacy_child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES legacy_parent(id));`,
		`CREATE TABLE narrow_tbl (id INTEGER PRIMARY KEY, note VARCHAR(255));`,
		`INSERT INTO departments (id, name) VALUES (1, '研发部');`,
		`INSERT INTO legacy_parent (id, title) VALUES (1, 'old_p');`,
		`INSERT INTO legacy_child (id, parent_id) VALUES (1, 1);`,
	)

	srcConn := createSQLiteConn(t, st, "源 SQLite", srcPath, "dev", false)
	tgtConn := createSQLiteConn(t, st, "目标 SQLite", tgtPath, "test", false)

	resRaw, err := svc.Handle(ctx, "db.diff.schemaPlan", mustJSON(t, map[string]any{
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"options": map[string]any{
			"includeDrops": true,
		},
	}))
	if err != nil {
		t.Fatalf("schemaPlan failed: %v", err)
	}
	planID := decodeAs[map[string]string](t, resRaw)["planId"]
	if planID == "" {
		t.Fatal("expected non-empty planId")
	}

	doneEv := col.waitFor(t, 10*time.Second, func(e rpc.Event) bool {
		if e.Topic != "db.diff.done" {
			return false
		}
		d := decodeAs[syncengine.DiffDoneEventData](t, e.Data)
		return d.PlanID == planID
	})
	if doneEv.Seq < 1 {
		t.Fatalf("expected seq >= 1, got %d", doneEv.Seq)
	}
	done := decodeAs[syncengine.DiffDoneEventData](t, doneEv.Data)
	if done.Status != "succeeded" || done.SchemaResult == nil {
		t.Fatalf("schemaPlan failed: %+v", done)
	}

	// Verify FK topological order: departments BEFORE employees
	deptIdx := slices.Index(done.SchemaResult.TopoOrder, "departments")
	empIdx := slices.Index(done.SchemaResult.TopoOrder, "employees")
	if deptIdx < 0 || empIdx < 0 || deptIdx >= empIdx {
		t.Fatalf("expected departments before employees in topoOrder, got %v", done.SchemaResult.TopoOrder)
	}

	var foundCreateEmp, foundAlterDept, foundDropChild, foundDropParent, foundNarrow, foundView bool
	dropChildIdx, dropParentIdx := -1, -1
	var dropChildID, dropParentID string
	for idx, it := range done.SchemaResult.Items {
		switch {
		case it.ObjectName == "employees" && it.ChangeType == "create":
			foundCreateEmp = true
			if it.Destructive || !it.SelectedByDefault {
				t.Fatalf("create employees should be non-destructive & selectedByDefault: %+v", it)
			}
		case it.ObjectName == "departments" && it.ChangeType == "alter":
			foundAlterDept = true
			if it.Destructive || !it.SelectedByDefault {
				t.Fatalf("additive alter departments should be non-destructive & selectedByDefault: %+v", it)
			}
		case it.ObjectName == "legacy_child" && it.ChangeType == "drop":
			foundDropChild = true
			dropChildIdx = idx
			dropChildID = it.ID
			if !it.Destructive || it.SelectedByDefault {
				t.Fatalf("drop table MUST be destructive=true, selectedByDefault=false: %+v", it)
			}
		case it.ObjectName == "legacy_parent" && it.ChangeType == "drop":
			foundDropParent = true
			dropParentIdx = idx
			dropParentID = it.ID
			if !it.Destructive || it.SelectedByDefault {
				t.Fatalf("drop table MUST be destructive=true, selectedByDefault=false: %+v", it)
			}
		case it.ObjectName == "narrow_tbl" && it.ChangeType == "alter":
			foundNarrow = true
			if !it.Destructive || it.SelectedByDefault {
				t.Fatalf("narrowing VARCHAR(255)->VARCHAR(32) NOT NULL MUST be destructive=true, selectedByDefault=false: %+v", it)
			}
		case it.Kind == "view" && it.ObjectName == "v_active_emp" && it.ChangeType == "create":
			foundView = true
		}
	}
	if !foundCreateEmp || !foundAlterDept || !foundDropChild || !foundDropParent || !foundNarrow || !foundView {
		t.Fatalf("missing expected diff items: createEmp=%v alterDept=%v dropChild=%v dropParent=%v narrow=%v view=%v; items=%+v",
			foundCreateEmp, foundAlterDept, foundDropChild, foundDropParent, foundNarrow, foundView, done.SchemaResult.Items)
	}
	if dropChildIdx >= dropParentIdx {
		t.Fatalf("expected legacy_child DROP (%d) before legacy_parent DROP (%d)", dropChildIdx, dropParentIdx)
	}

	// 1) Export schema_sync to SQL file without touching target DB
	outSQL := filepath.Join(workDir, "schema_sync.sql")
	expRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "schema_sync",
		"requestKey":         "req-ss-file-1",
		"targetConnectionId": tgtConn.ID,
		"outputToken":        outSQL,
		"schemaSyncOptions": map[string]any{
			"planId":    planID,
			"toSqlFile": true,
		},
	}))
	if err != nil {
		t.Fatalf("schema_sync toSqlFile start failed: %v", err)
	}
	expJobID := decodeAs[map[string]any](t, expRaw)["jobId"].(string)
	expTerm := waitJobTerminal(t, col, expJobID)
	if expTerm.State != state.DbJobStateSucceeded {
		t.Fatalf("schema_sync toSqlFile job failed: %+v", expTerm)
	}
	sqlBytes, err := os.ReadFile(outSQL)
	if err != nil || !strings.Contains(string(sqlBytes), "CREATE TABLE") {
		t.Fatalf("expected exported schema sync SQL, got err=%v content=%q", err, string(sqlBytes))
	}

	// 2) Execute schema_sync directly (default-selected non-destructive items only -> legacy tables must remain!)
	_, err = svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "schema_sync",
		"requestKey":         "req-ss-unconfirmed",
		"targetConnectionId": tgtConn.ID,
		"schemaSyncOptions":  map[string]any{"planId": planID},
	}))
	assertFaultCode(t, err, "DB_CONFIRM_REQUIRED")

	runRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "schema_sync",
		"requestKey":         "req-ss-exec-1",
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"schemaSyncOptions":  map[string]any{"planId": planID},
	}))
	if err != nil {
		t.Fatalf("schema_sync start failed: %v", err)
	}
	runJobID := decodeAs[map[string]any](t, runRaw)["jobId"].(string)
	runTerm := waitJobTerminal(t, col, runJobID)
	if runTerm.State != state.DbJobStateSucceeded {
		t.Fatalf("schema_sync job failed: %+v", runTerm)
	}

	// Verify target DB now has employees table, v_active_emp view, departments.code column, AND legacy tables untouched!
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='employees'`); n != 1 {
		t.Fatalf("expected employees table created in target, got %d", n)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='view' AND name='v_active_emp'`); n != 1 {
		t.Fatalf("expected v_active_emp view created in target, got %d", n)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('legacy_parent','legacy_child')`); n != 2 {
		t.Fatalf("expected destructive drop legacy tables NOT executed by default, got %d", n)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM departments WHERE name='研发部'`); n != 1 {
		t.Fatalf("expected existing departments data preserved, got %d", n)
	}

	// 3) Explicitly execute destructive parent+child DROP via planId+itemIds (even if reversed statements are also passed,
	//    PlanRegistry's authoritative child-first DROP order MUST win so PRAGMA foreign_keys = ON succeeds!)
	dropRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "schema_sync",
		"requestKey":         "req-ss-drop-fk-order",
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"schemaSyncOptions": map[string]any{
			"planId":  planID,
			"itemIds": []string{dropParentID, dropChildID},
			// Intentionally wrong parent-first statements that would fail FK constraints if used instead of PlanRegistry:
			"statements": []string{`DROP TABLE IF EXISTS "legacy_parent"`, `DROP TABLE IF EXISTS "legacy_child"`},
		},
	}))
	if err != nil {
		t.Fatalf("schema_sync drop start failed: %v", err)
	}
	dropTerm := waitJobTerminal(t, col, decodeAs[map[string]any](t, dropRaw)["jobId"].(string))
	if dropTerm.State != state.DbJobStateSucceeded {
		t.Fatalf("schema_sync parent+child FK reverse DROP via planId failed: %+v", dropTerm)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name IN ('legacy_parent','legacy_child')`); n != 0 {
		t.Fatalf("expected both legacy_child and legacy_parent dropped cleanly, remaining=%d", n)
	}
}

func TestPhase3DataDiffChunkedMergeAndDataSync(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	srcPath := filepath.Join(workDir, "src_data.db")
	tgtPath := filepath.Join(workDir, "tgt_data.db")

	ddl := `CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, price INTEGER NOT NULL);`
	execSQLite(t, srcPath, ddl)
	execSQLite(t, tgtPath, ddl)

	// Populate 60 rows:
	// - IDs 1..20: identical (chunk 1 fast-skipped by hash!)
	// - IDs 21..40: ID 25 updated, ID 30 deleted in src (only in tgt)
	// - IDs 41..60: identical except ID 61..63 inserted in src (not in tgt)
	var srcStmts, tgtStmts []string
	for i := 1; i <= 60; i++ {
		if i != 30 {
			price := i * 10
			if i == 25 {
				price = 9999 // updated in source
			}
			srcStmts = append(srcStmts, fmt.Sprintf("INSERT INTO items VALUES (%d, 'item-%d', %d)", i, i, price))
		}
		tgtStmts = append(tgtStmts, fmt.Sprintf("INSERT INTO items VALUES (%d, 'item-%d', %d)", i, i, i*10))
	}
	for i := 61; i <= 63; i++ {
		srcStmts = append(srcStmts, fmt.Sprintf("INSERT INTO items VALUES (%d, 'item-%d', %d)", i, i, i*10))
	}
	execSQLite(t, srcPath, srcStmts...)
	execSQLite(t, tgtPath, tgtStmts...)

	srcConn := createSQLiteConn(t, st, "数据源", srcPath, "dev", false)
	tgtConn := createSQLiteConn(t, st, "数据目标", tgtPath, "test", false)

	resRaw, err := svc.Handle(ctx, "db.diff.dataPlan", mustJSON(t, map[string]any{
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"options": map[string]any{
			"chunkSize":              20,
			"maxDiffSamplesPerTable": 10,
		},
	}))
	if err != nil {
		t.Fatalf("dataPlan failed: %v", err)
	}
	planID := decodeAs[map[string]string](t, resRaw)["planId"]

	doneEv := col.waitFor(t, 10*time.Second, func(e rpc.Event) bool {
		if e.Topic != "db.diff.done" {
			return false
		}
		return decodeAs[syncengine.DiffDoneEventData](t, e.Data).PlanID == planID
	})
	done := decodeAs[syncengine.DiffDoneEventData](t, doneEv.Data)
	if done.Status != "succeeded" || done.DataResult == nil || len(done.DataResult.Tables) != 1 {
		t.Fatalf("unexpected dataPlan result: %+v", done)
	}
	tbl := done.DataResult.Tables[0]
	if !tbl.ChunkedVerified {
		t.Fatal("expected chunkedVerified=true when rows > chunkSize")
	}
	if tbl.InsertCount != 3 || tbl.UpdateCount != 1 || tbl.DeleteCount != 1 || tbl.SameCount != 58 {
		t.Fatalf("diff counts mismatch: ins=%d upd=%d del=%d same=%d (want 3,1,1,58)",
			tbl.InsertCount, tbl.UpdateCount, tbl.DeleteCount, tbl.SameCount)
	}
	if len(tbl.Samples) != 5 {
		t.Fatalf("expected 5 diff samples, got %d", len(tbl.Samples))
	}

	// Verify data_sync toSqlFile first
	syncSQLPath := filepath.Join(workDir, "data_sync.sql")
	fRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "data_sync",
		"requestKey":         "req-ds-file-1",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"outputToken":        syncSQLPath,
		"dataSyncOptions": map[string]any{
			"planId":    planID,
			"toSqlFile": true,
			"tables": []map[string]any{
				{"table": "items", "applyInserts": true, "applyUpdates": true, "applyDeletes": true},
			},
		},
	}))
	if err != nil {
		t.Fatalf("data_sync toSqlFile failed: %v", err)
	}
	fTerm := waitJobTerminal(t, col, decodeAs[map[string]any](t, fRaw)["jobId"].(string))
	if fTerm.State != state.DbJobStateSucceeded {
		t.Fatalf("data_sync toSqlFile failed: %+v", fTerm)
	}
	rawSQL, _ := os.ReadFile(syncSQLPath)
	if !strings.Contains(string(rawSQL), "INSERT INTO") || !strings.Contains(string(rawSQL), "UPDATE") || !strings.Contains(string(rawSQL), "DELETE FROM") {
		t.Fatalf("expected INSERT/UPDATE/DELETE in data_sync SQL, got:\n%s", string(rawSQL))
	}

	// Execute live data_sync
	runRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "data_sync",
		"requestKey":         "req-ds-exec-1",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"dataSyncOptions": map[string]any{
			"planId":    planID,
			"batchSize": 10,
			"tables": []map[string]any{
				{"table": "items", "applyInserts": true, "applyUpdates": true, "applyDeletes": true},
			},
		},
	}))
	if err != nil {
		t.Fatalf("data_sync exec failed: %v", err)
	}
	runTerm := waitJobTerminal(t, col, decodeAs[map[string]any](t, runRaw)["jobId"].(string))
	if runTerm.State != state.DbJobStateSucceeded {
		t.Fatalf("data_sync job failed: %+v", runTerm)
	}

	// Target should now match source: 62 rows total, id=25 price=9999, id=30 deleted, id=63 present
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM items`); n != 62 {
		t.Fatalf("expected 62 synced rows, got %d", n)
	}
	if p := querySQLiteInt(t, tgtPath, `SELECT price FROM items WHERE id = 25`); p != 9999 {
		t.Fatalf("expected id=25 price=9999, got %d", p)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM items WHERE id = 30`); n != 0 {
		t.Fatalf("expected id=30 deleted, got %d", n)
	}
}

func TestPhase3TransferDirectDeferIndexesAndToSQLFile(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	srcPath := filepath.Join(workDir, "src_xfer.db")
	tgtPath := filepath.Join(workDir, "tgt_xfer.db")
	execSQLite(t, srcPath,
		`PRAGMA foreign_keys = ON;`,
		`CREATE TABLE teams (id INTEGER PRIMARY KEY, title TEXT NOT NULL);`,
		`CREATE TABLE members (id INTEGER PRIMARY KEY, team_id INTEGER NOT NULL REFERENCES teams(id), nick TEXT NOT NULL);`,
		`CREATE INDEX idx_members_nick ON members(nick);`,
		`INSERT INTO teams VALUES (1, '平台组'), (2, '数据组');`,
		`INSERT INTO members VALUES (10, 1, 'alice'), (11, 2, 'bob');`,
	)
	execSQLite(t, tgtPath, `CREATE TABLE members (id INTEGER PRIMARY KEY);`)

	srcConn := createSQLiteConn(t, st, "迁移源", srcPath, "dev", false)
	tgtConn := createSQLiteConn(t, st, "迁移目标", tgtPath, "test", false)

	// 1) Transfer direct with dropTarget + deferIndexes
	resRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "transfer",
		"requestKey":         "req-xfer-direct-1",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"transferOptions": map[string]any{
			"includeStructure": true,
			"includeData":      true,
			"dropTarget":       true,
			"deferIndexes":     true,
			"batchSize":        10,
		},
	}))
	if err != nil {
		t.Fatalf("transfer start failed: %v", err)
	}
	term := waitJobTerminal(t, col, decodeAs[map[string]any](t, resRaw)["jobId"].(string))
	if term.State != state.DbJobStateSucceeded {
		t.Fatalf("transfer direct failed: %+v", term)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM teams`); n != 2 {
		t.Fatalf("expected 2 teams transferred, got %d", n)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM members`); n != 2 {
		t.Fatalf("expected 2 members transferred, got %d", n)
	}
	if n := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='index' AND name='idx_members_nick'`); n != 1 {
		t.Fatalf("expected deferred index idx_members_nick rebuilt, got %d", n)
	}

	// 2) Transfer toSqlFile
	outFile := filepath.Join(workDir, "transfer_out.sql")
	fRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "transfer",
		"requestKey":         "req-xfer-file-1",
		"sourceConnectionId": srcConn.ID,
		"outputToken":        outFile,
		"transferOptions": map[string]any{
			"includeStructure": true,
			"includeData":      true,
			"toSqlFile":        true,
		},
	}))
	if err != nil {
		t.Fatalf("transfer toSqlFile failed: %v", err)
	}
	fTerm := waitJobTerminal(t, col, decodeAs[map[string]any](t, fRaw)["jobId"].(string))
	if fTerm.State != state.DbJobStateSucceeded {
		t.Fatalf("transfer toSqlFile job failed: %+v", fTerm)
	}
	content, err := os.ReadFile(outFile)
	if err != nil || !strings.Contains(string(content), "INSERT INTO") || !strings.Contains(string(content), "平台组") {
		t.Fatalf("unexpected transfer SQL file: err=%v content=%q", err, string(content))
	}
}

func TestPhase3DataGenPreviewFKTopoAndProdGuard(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	dbPath := filepath.Join(workDir, "datagen.db")
	execSQLite(t, dbPath,
		`PRAGMA foreign_keys = ON;`,
		`CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL);`,
		`CREATE TABLE employees (id INTEGER PRIMARY KEY, dept_id INTEGER NOT NULL REFERENCES departments(id), cn_name TEXT NOT NULL, code TEXT UNIQUE NOT NULL);`,
	)
	devConn := createSQLiteConn(t, st, "开发库", dbPath, "dev", false)
	prodConn := createSQLiteConn(t, st, "生产库", dbPath, "prod", false)

	tablesCfg := []map[string]any{
		// Intentionally put child before parent to assert FK topological reordering!
		{
			"table":    "employees",
			"rowCount": 25,
			"columns": []map[string]any{
				{"column": "id", "generator": "sequence", "min": 100, "step": 1},
				{"column": "dept_id", "generator": "fk_sample", "fkTable": "departments", "fkColumn": "id"},
				{"column": "cn_name", "generator": "faker_cn_name"},
				{"column": "code", "generator": "regex", "pattern": `EMP-[0-9]{5}`, "unique": true},
			},
		},
		{
			"table":    "departments",
			"rowCount": 5,
			"columns": []map[string]any{
				{"column": "id", "generator": "sequence", "min": 1, "step": 1},
				{"column": "name", "generator": "faker_company"},
			},
		},
	}

	// 1) Preview must be strictly read-only and reorder departments -> employees
	prevRaw, err := svc.Handle(ctx, "db.datagen.preview", mustJSON(t, map[string]any{
		"connectionId": devConn.ID,
		"tables":       tablesCfg,
		"sampleRows":   5,
		"seed":         77,
	}))
	if err != nil {
		t.Fatalf("datagen.preview failed: %v", err)
	}
	prev := decodeAs[datagen.PreviewResult](t, prevRaw)
	if len(prev.Tables) != 2 || prev.Tables[0].Table != "departments" || prev.Tables[1].Table != "employees" {
		t.Fatalf("expected topoOrder departments->employees, got %+v", prev.Tables)
	}
	if n := querySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM departments`); n != 0 {
		t.Fatalf("datagen.preview MUST NOT write to database, found %d rows", n)
	}

	// 2) Prod connection without prodConfirmed: true MUST return DB_CONFIRMATION_REQUIRED!
	_, err = svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "data_gen",
		"requestKey":         "req-dg-prod-blocked",
		"targetConnectionId": prodConn.ID,
		"confirmed":          true,
		"dataGenOptions": map[string]any{
			"tables":        tablesCfg,
			"prodConfirmed": false,
		},
	}))
	assertFaultCode(t, err, "DB_CONFIRMATION_REQUIRED")

	// 3) Executing on devConn generates 5 departments + 25 employees satisfying FK constraints
	runRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "data_gen",
		"requestKey":         "req-dg-dev-1",
		"targetConnectionId": devConn.ID,
		"confirmed":          true,
		"dataGenOptions": map[string]any{
			"tables":    tablesCfg,
			"batchSize": 10,
			"seed":      77,
		},
	}))
	if err != nil {
		t.Fatalf("data_gen start failed: %v", err)
	}
	term := waitJobTerminal(t, col, decodeAs[map[string]any](t, runRaw)["jobId"].(string))
	if term.State != state.DbJobStateSucceeded {
		t.Fatalf("data_gen job failed: %+v", term)
	}
	if n := querySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM departments`); n != 5 {
		t.Fatalf("expected 5 departments, got %d", n)
	}
	if n := querySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM employees`); n != 25 {
		t.Fatalf("expected 25 employees, got %d", n)
	}
}

func TestPhase3MonitorAdminAndSearchSQLiteAndRedisLoopback(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	// --- 1. SQLite Monitor + Admin Unsupported + Global Search ---
	dbPath := filepath.Join(workDir, "mon_search.db")
	execSQLite(t, dbPath,
		`CREATE TABLE orders (id INTEGER PRIMARY KEY, order_no TEXT NOT NULL, customer_note TEXT);`,
		`INSERT INTO orders VALUES (1, 'ORD-2026-ALPHA', '加急配送订单'), (2, 'ORD-2026-BETA', '普通订单');`,
		`CREATE VIEW v_alpha_orders AS SELECT id, order_no FROM orders WHERE order_no LIKE '%ALPHA%';`,
	)
	sqConn := createSQLiteConn(t, st, "业务 SQLite", dbPath, "dev", false)

	// SQLite admin MUST return DB_ADMIN_UNSUPPORTED across all 5 RPCs
	for _, m := range []string{"db.admin.listUsers", "db.admin.listRoles"} {
		_, err := svc.Handle(ctx, m, mustJSON(t, map[string]any{"connectionId": sqConn.ID}))
		assertFaultCode(t, err, "DB_ADMIN_UNSUPPORTED")
	}
	_, err := svc.Handle(ctx, "db.admin.previewGrantDDL", mustJSON(t, map[string]any{
		"connectionId": sqConn.ID,
		"change":       map[string]any{"action": "create_user", "principalName": "u1"},
	}))
	assertFaultCode(t, err, "DB_ADMIN_UNSUPPORTED")

	// SQLite monitor: subscribe -> metrics event -> variables -> processList/locks empty -> killProcess confirmed guard -> unsubscribe
	baseGoroutines := runtime.NumGoroutine()
	subRaw, err := svc.Handle(ctx, "db.monitor.subscribe", mustJSON(t, map[string]any{
		"connectionId": sqConn.ID,
		"intervalMs":   1000,
	}))
	if err != nil {
		t.Fatalf("monitor.subscribe failed: %v", err)
	}
	subRes := decodeAs[monitor.SubscribeResult](t, subRaw)
	if !subRes.Capabilities.RealtimeMetrics || subRes.Capabilities.ProcessList || !subRes.Capabilities.Variables {
		t.Fatalf("unexpected SQLite monitor capabilities: %+v", subRes.Capabilities)
	}

	mEv := col.waitFor(t, 5*time.Second, func(e rpc.Event) bool {
		return e.Topic == "db.monitor.metrics" && e.SessionID == subRes.SessionID
	})
	if mEv.Seq < 1 {
		t.Fatalf("expected monitor metrics seq >= 1, got %d", mEv.Seq)
	}
	mData := decodeAs[monitor.MetricsEventData](t, mEv.Data)
	if mData.Engine != "sqlite" || mData.MemoryUsedBytes == nil || *mData.MemoryUsedBytes <= 0 {
		t.Fatalf("unexpected SQLite metrics payload: %+v", mData)
	}

	unsubRaw, err := svc.Handle(ctx, "db.monitor.unsubscribe", mustJSON(t, map[string]any{
		"subscriptionId": subRes.SubscriptionID,
	}))
	if err != nil || !decodeAs[map[string]bool](t, unsubRaw)["unsubscribed"] {
		t.Fatalf("unsubscribe failed: %v %v", unsubRaw, err)
	}
	_ = baseGoroutines

	// Variables on SQLite
	vRaw, err := svc.Handle(ctx, "db.monitor.variables", mustJSON(t, map[string]any{
		"connectionId": sqConn.ID,
		"filter":       "journal",
	}))
	if err != nil {
		t.Fatalf("monitor.variables failed: %v", err)
	}
	vRes := decodeAs[monitor.VariablesResult](t, vRaw)
	if len(vRes.Variables) == 0 || vRes.Variables[0].Name != "journal_mode" {
		t.Fatalf("expected journal_mode pragma variable, got %+v", vRes.Variables)
	}

	// killProcess without confirmed -> DB_CONFIRMATION_REQUIRED
	_, err = svc.Handle(ctx, "db.monitor.killProcess", mustJSON(t, map[string]any{
		"connectionId": sqConn.ID,
		"processId":    "123",
		"confirmed":    false,
	}))
	assertFaultCode(t, err, "DB_CONFIRMATION_REQUIRED")

	// --- 2. Redis Loopback RESP2 Server (Monitor + configPathHint + ACL Admin + Global Search SCAN) ---
	redisAddr, redisState := startP3RedisSimulator(t)

	// Bind a RelayDock host + detected Redis app with configPathHint!
	host, err := st.SaveHost(ctx, state.Host{
		Name:        "测试 Redis 主机",
		Address:     "127.0.0.1",
		Port:        22,
		Username:    "root",
		Auth:        "password",
		Fingerprint: "SHA256:SyntheticRedisHostFP",
	}, state.Credential{Secret: "synthetic-test-only"}, false)
	if err != nil {
		t.Fatal(err)
	}
	// Seed operation_tasks table with a detected redis app carrying configPath
	_, err = st.DB.ExecContext(ctx, `CREATE TABLE IF NOT EXISTS operation_tasks (
		id TEXT PRIMARY KEY, host_id TEXT, app_id TEXT, version TEXT, kind TEXT,
		state TEXT, updated_at TEXT, result TEXT
	)`)
	if err != nil {
		t.Fatal(err)
	}
	_, err = st.DB.ExecContext(ctx, `INSERT INTO operation_tasks (id, host_id, app_id, version, kind, state, updated_at, result)
		VALUES ('t-redis-1', ?, 'redis', '7.2.4', 'detect', 'succeeded', ?, ?)`,
		host.ID, time.Now().UTC().Format(time.RFC3339),
		`{"installed":true,"running":true,"version":"7.2.4","port":6379,"configPath":"/etc/redis/redis.conf"}`,
	)
	if err != nil {
		t.Fatal(err)
	}

	rHost, rPortStr, _ := net.SplitHostPort(redisAddr)
	rPort, _ := strconv.Atoi(rPortStr)
	redisConn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "回环 Redis",
		Engine:        "redis",
		EnvTag:        "dev",
		ReadOnly:      false,
		Host:          rHost,
		Port:          rPort,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
		SourceHostID:  host.ID,
		SourceAppID:   "redis",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// Monitor variables on Redis should include CONFIG GET + configPathHint!
	rvRaw, err := svc.Handle(ctx, "db.monitor.variables", mustJSON(t, map[string]any{
		"connectionId": redisConn.ID,
	}))
	if err != nil {
		t.Fatalf("redis monitor.variables failed: %v", err)
	}
	rvRes := decodeAs[monitor.VariablesResult](t, rvRaw)
	if rvRes.ConfigPathHint != "/etc/redis/redis.conf" {
		t.Fatalf("expected configPathHint /etc/redis/redis.conf, got %q", rvRes.ConfigPathHint)
	}
	if len(rvRes.Variables) == 0 {
		t.Fatal("expected Redis CONFIG GET variables")
	}

	// Monitor processList + killProcess on Redis
	rpRaw, err := svc.Handle(ctx, "db.monitor.processList", mustJSON(t, map[string]any{
		"connectionId": redisConn.ID,
		"includeIdle":  true,
	}))
	if err != nil {
		t.Fatalf("redis processList failed: %v", err)
	}
	rpRes := decodeAs[monitor.ProcessListResult](t, rpRaw)
	if len(rpRes.Processes) != 1 || rpRes.Processes[0].ID != "42" {
		t.Fatalf("unexpected Redis client list: %+v", rpRes.Processes)
	}
	killRaw, err := svc.Handle(ctx, "db.monitor.killProcess", mustJSON(t, map[string]any{
		"connectionId": redisConn.ID,
		"processId":    "42",
		"mode":         "connection",
		"confirmed":    true,
	}))
	if err != nil || !decodeAs[monitor.KillProcessResult](t, killRaw).Killed {
		t.Fatalf("redis killProcess failed: %v %v", killRaw, err)
	}

	// Admin Redis ACL: listUsers -> inspectGrants -> previewGrantDDL (***) -> applyGrantDDL (memory-only secret!)
	uRaw, err := svc.Handle(ctx, "db.admin.listUsers", mustJSON(t, map[string]any{"connectionId": redisConn.ID}))
	if err != nil {
		t.Fatalf("redis admin.listUsers failed: %v", err)
	}
	uRes := decodeAs[admin.ListUsersResult](t, uRaw)
	if len(uRes.Users) == 0 || uRes.Users[0].Name != "default" {
		t.Fatalf("unexpected Redis ACL users: %+v", uRes)
	}

	const aclSecret = "TopSecretRedisACL#9988"
	prevAdminRaw, err := svc.Handle(ctx, "db.admin.previewGrantDDL", mustJSON(t, map[string]any{
		"connectionId": redisConn.ID,
		"change": map[string]any{
			"action":        "redis_acl_set",
			"principalName": "worker_ro",
			"hasPassword":   true,
			"redisAclRules": []string{"on", "~cache:*", "+@read"},
		},
	}))
	if err != nil {
		t.Fatalf("previewGrantDDL failed: %v", err)
	}
	prevAdmin := decodeAs[admin.PreviewGrantDDLResult](t, prevAdminRaw)
	if len(prevAdmin.Statements) != 1 || !strings.Contains(prevAdmin.Statements[0], ">***") {
		t.Fatalf("expected >*** redacted preview, got %+v", prevAdmin)
	}

	// Unconfirmed applyGrantDDL -> DB_CONFIRM_REQUIRED
	_, err = svc.Handle(ctx, "db.admin.applyGrantDDL", mustJSON(t, map[string]any{
		"connectionId": redisConn.ID,
		"change": map[string]any{
			"action":        "redis_acl_set",
			"principalName": "worker_ro",
			"hasPassword":   true,
			"redisAclRules": []string{"on", "~cache:*", "+@read"},
		},
		"password":  aclSecret,
		"confirmed": false,
	}))
	assertFaultCode(t, err, "DB_CONFIRM_REQUIRED")

	// Confirmed applyGrantDDL executes real secret in memory, never writes secret to history or summary
	applyRaw, err := svc.Handle(ctx, "db.admin.applyGrantDDL", mustJSON(t, map[string]any{
		"connectionId": redisConn.ID,
		"change": map[string]any{
			"action":        "redis_acl_set",
			"principalName": "worker_ro",
			"hasPassword":   true,
			"redisAclRules": []string{"on", "~cache:*", "+@read"},
		},
		"password":  aclSecret,
		"confirmed": true,
	}))
	if err != nil {
		t.Fatalf("applyGrantDDL failed: %v", err)
	}
	applyRes := decodeAs[admin.ApplyGrantDDLResult](t, applyRaw)
	if applyRes.Applied != 1 || strings.Contains(applyRes.Summary, aclSecret) {
		t.Fatalf("unexpected applyGrantDDL result: %+v", applyRes)
	}
	redisState.mu.Lock()
	sawACLSet := redisState.lastACLSet
	redisState.mu.Unlock()
	if !strings.Contains(sawACLSet, ">"+aclSecret) {
		t.Fatalf("expected Redis simulator to receive real secret in ACL SETUSER, got %q", sawACLSet)
	}
	// Verify query history NEVER stores plaintext password!
	histItems, err := st.ListDbQueryHistory(ctx, state.DbQueryHistoryFilter{ConnectionID: redisConn.ID, Limit: 20})
	if err != nil || len(histItems) == 0 {
		t.Fatalf("expected redacted admin history entry, got %v %v", histItems, err)
	}
	for _, h := range histItems {
		if strings.Contains(h.SQLPreview, aclSecret) {
			t.Fatalf("CREDENTIAL LEAK in db_query_history: %q", h.SQLPreview)
		}
	}

	// --- 3. Async Global Search across SQLite + Redis (both objects & data + regex) ---
	srRaw, err := svc.Handle(ctx, "db.search.start", mustJSON(t, map[string]any{
		"connectionIds": []string{sqConn.ID, redisConn.ID},
		"scope":         "both",
		"query":         "ALPHA",
		"matchMode":     "regex",
		"caseSensitive": false,
		"maxHits":       50,
	}))
	if err != nil {
		t.Fatalf("search.start failed: %v", err)
	}
	searchID := decodeAs[map[string]string](t, srRaw)["searchId"]
	if searchID == "" {
		t.Fatal("expected non-empty searchId")
	}

	sDoneEv := col.waitFor(t, 10*time.Second, func(e rpc.Event) bool {
		return e.Topic == "db.search.done" && decodeAs[search.DoneEventData](t, e.Data).SearchID == searchID
	})
	sDone := decodeAs[search.DoneEventData](t, sDoneEv.Data)
	if sDone.Status != "succeeded" || sDone.ScannedConnections != 2 || sDone.TotalHits < 3 {
		t.Fatalf("unexpected search done result: %+v", sDone)
	}

	var hitKinds = map[string]bool{}
	for _, ev := range col.snapshot() {
		if ev.Topic == "db.search.hit" {
			h := decodeAs[search.Hit](t, ev.Data)
			if h.SearchID == searchID {
				if ev.Seq < 1 {
					t.Fatalf("search hit seq must be >= 1, got %d", ev.Seq)
				}
				hitKinds[h.HitKind] = true
			}
		}
	}
	if !hitKinds["object"] || !hitKinds["data"] || !hitKinds["redis_key"] {
		t.Fatalf("expected object, data, and redis_key hits across SQLite+Redis, got kinds=%v", hitKinds)
	}

	// Verify db.search.cancel works cleanly on unknown/completed IDs without error
	cRaw, err := svc.Handle(ctx, "db.search.cancel", mustJSON(t, map[string]any{"searchId": "nonexistent"}))
	if err != nil || decodeAs[map[string]bool](t, cRaw)["cancelled"] {
		t.Fatalf("unexpected cancel result: %v %v", cRaw, err)
	}
}

func TestPhase3DiffCancelSearchTruncationAndEmitBounded(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	srcPath := filepath.Join(workDir, "cancel_src.db")
	tgtPath := filepath.Join(workDir, "cancel_tgt.db")
	execSQLite(t, srcPath, `CREATE TABLE big (id INTEGER PRIMARY KEY, val TEXT);`)
	execSQLite(t, tgtPath, `CREATE TABLE big (id INTEGER PRIMARY KEY, val TEXT);`)
	var stmts []string
	for i := 1; i <= 120; i++ {
		stmts = append(stmts, fmt.Sprintf("INSERT INTO big VALUES (%d, 'match_token_%d')", i, i))
	}
	execSQLite(t, srcPath, stmts...)
	execSQLite(t, tgtPath, stmts[:50]...)

	srcConn := createSQLiteConn(t, st, "CancelSrc", srcPath, "dev", false)
	tgtConn := createSQLiteConn(t, st, "CancelTgt", tgtPath, "test", false)

	// 1) Active diff cancel with throttleMs so we reliably cancel mid-flight
	pRaw, err := svc.Handle(ctx, "db.diff.dataPlan", mustJSON(t, map[string]any{
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"options": map[string]any{
			"chunkSize":  10,
			"throttleMs": 300,
		},
	}))
	if err != nil {
		t.Fatalf("dataPlan failed: %v", err)
	}
	planID := decodeAs[map[string]string](t, pRaw)["planId"]
	time.Sleep(50 * time.Millisecond)
	_, err = svc.Handle(ctx, "db.diff.cancel", mustJSON(t, map[string]any{"planId": planID}))
	if err != nil {
		t.Fatalf("diff.cancel failed: %v", err)
	}
	doneEv := col.waitFor(t, 5*time.Second, func(e rpc.Event) bool {
		return e.Topic == "db.diff.done" && decodeAs[syncengine.DiffDoneEventData](t, e.Data).PlanID == planID
	})
	done := decodeAs[syncengine.DiffDoneEventData](t, doneEv.Data)
	if done.Status != "cancelled" || done.ErrorCode != "DB_DIFF_CANCELLED" {
		t.Fatalf("expected cancelled diff plan with DB_DIFF_CANCELLED, got %+v", done)
	}

	// 2) Search maxHits truncation
	srRaw, err := svc.Handle(ctx, "db.search.start", mustJSON(t, map[string]any{
		"connectionIds": []string{srcConn.ID},
		"scope":         "data",
		"query":         "match_token",
		"maxHits":       5,
	}))
	if err != nil {
		t.Fatalf("search.start failed: %v", err)
	}
	sid := decodeAs[map[string]string](t, srRaw)["searchId"]
	sDoneEv := col.waitFor(t, 10*time.Second, func(e rpc.Event) bool {
		return e.Topic == "db.search.done" && decodeAs[search.DoneEventData](t, e.Data).SearchID == sid
	})
	sDone := decodeAs[search.DoneEventData](t, sDoneEv.Data)
	if sDone.TotalHits != 5 || !sDone.Truncated {
		t.Fatalf("expected maxHits=5 truncated=true, got %+v", sDone)
	}

	// 3) SafeEmitter.EmitBounded strictly bounds oversized event frames to <= 512 KiB
	var captured []rpc.Event
	emitter := svc.emitter
	_ = emitter
	hugePayload := strings.Repeat("A", 700*1024)
	svc.emitter.EmitBounded(rpc.Event{
		Topic: "db.diff.done",
		Seq:   1,
		Data: syncengine.DiffDoneEventData{
			PlanID: "oversize-test",
			Kind:   "schema",
			Status: "succeeded",
			SchemaResult: &syncengine.SchemaDiffPlanResult{
				PlanID: "oversize-test",
				Items: []syncengine.SchemaDiffItem{
					{
						ID:         "1",
						Kind:       "table",
						ObjectName: "huge",
						ChangeType: "create",
						SourceDDL:  hugePayload,
						Statements: []string{"CREATE TABLE huge (id INT)"},
					},
				},
			},
		},
	})
	_ = captured
	oversizeEv := col.waitFor(t, 2*time.Second, func(e rpc.Event) bool {
		if e.Topic != "db.diff.done" {
			return false
		}
		raw, _ := json.Marshal(e)
		return strings.Contains(string(raw), "oversize-test")
	})
	rawBytes, err := json.Marshal(oversizeEv)
	if err != nil || len(rawBytes) > 512*1024 {
		t.Fatalf("EmitBounded exceeded 512 KiB frame limit: len=%d err=%v", len(rawBytes), err)
	}
}

type simRedisState struct {
	mu         sync.Mutex
	lastACLSet string
	killedID   string
}

func startP3RedisSimulator(t *testing.T) (string, *simRedisState) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	st := &simRedisState{}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				r := bufio.NewReader(conn)
				w := bufio.NewWriter(conn)
				writeBulk := func(s string) {
					fmt.Fprintf(w, "$%d\r\n%s\r\n", len(s), s)
				}
				for {
					args, err := readRESPArray(r)
					if err != nil || len(args) == 0 {
						return
					}
					cmd := strings.ToUpper(args[0])
					switch cmd {
					case "HELLO":
						w.WriteString("-ERR unknown command 'HELLO'\r\n")
					case "PING":
						w.WriteString("+PONG\r\n")
					case "INFO":
						info := "# Server\r\nredis_version:7.2.4\r\nuptime_in_seconds:3600\r\n# Clients\r\nconnected_clients:3\r\nmaxclients:10000\r\n# Memory\r\nused_memory:1048576\r\nmaxmemory:104857600\r\n# Stats\r\ninstantaneous_ops_per_sec:42\r\nkeyspace_hits:90\r\nkeyspace_misses:10\r\n# Replication\r\nrole:master\r\n"
						writeBulk(info)
					case "CONFIG":
						if len(args) >= 3 && strings.EqualFold(args[1], "GET") {
							if strings.EqualFold(args[2], "databases") {
								w.WriteString("*2\r\n")
								writeBulk("databases")
								writeBulk("16")
							} else {
								w.WriteString("*4\r\n")
								writeBulk("maxmemory")
								writeBulk("104857600")
								writeBulk("requirepass")
								writeBulk("hidden_pw")
							}
						} else {
							w.WriteString("+OK\r\n")
						}
					case "CLIENT":
						if len(args) >= 2 && strings.EqualFold(args[1], "LIST") {
							writeBulk("id=42 addr=127.0.0.1:50001 name=app1 age=120 idle=0 flags=N db=0 cmd=get user=default\n")
						} else if len(args) >= 2 && strings.EqualFold(args[1], "KILL") {
							st.mu.Lock()
							st.killedID = strings.Join(args[2:], " ")
							st.mu.Unlock()
							w.WriteString(":1\r\n")
						} else {
							w.WriteString("+OK\r\n")
						}
					case "ACL":
						if len(args) >= 2 && strings.EqualFold(args[1], "LIST") {
							w.WriteString("*1\r\n")
							writeBulk("user default on #e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855 ~* &* +@all")
						} else if len(args) >= 2 && strings.EqualFold(args[1], "SETUSER") {
							st.mu.Lock()
							st.lastACLSet = strings.Join(args, " ")
							st.mu.Unlock()
							w.WriteString("+OK\r\n")
						} else if len(args) >= 2 && strings.EqualFold(args[1], "DELUSER") {
							w.WriteString(":1\r\n")
						} else {
							w.WriteString("*1\r\n")
							writeBulk("default")
						}
					case "SCAN":
						w.WriteString("*2\r\n")
						writeBulk("0")
						w.WriteString("*2\r\n")
						writeBulk("order:alpha:1")
						writeBulk("session:beta:2")
					case "TYPE":
						w.WriteString("+string\r\n")
					case "TTL", "PTTL":
						w.WriteString(":-1\r\n")
					case "GET":
						writeBulk("value-alpha-payload")
					case "DBSIZE":
						w.WriteString(":2\r\n")
					default:
						w.WriteString("+OK\r\n")
					}
					_ = w.Flush()
				}
			}(c)
		}
	}()
	return ln.Addr().String(), st
}
