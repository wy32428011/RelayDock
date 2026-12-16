package driver

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"remoteinstaller.local/core/internal/rpc"
)

func TestSQLitePathIsolationAndSymlinkBlock(t *testing.T) {
	dataDir := t.TempDir()
	stateFile := filepath.Join(dataDir, "state.db")
	if err := os.WriteFile(stateFile, []byte{}, 0600); err != nil {
		t.Fatal(err)
	}
	backupDir := filepath.Join(dataDir, "backups")
	if err := os.MkdirAll(backupDir, 0700); err != nil {
		t.Fatal(err)
	}
	backupFile := filepath.Join(backupDir, "state.db.v1.bak")
	if err := os.WriteFile(backupFile, []byte{}, 0600); err != nil {
		t.Fatal(err)
	}

	// Direct path inside userData must be blocked with DB_SQLITE_FORBIDDEN_PATH
	for _, blocked := range []string{stateFile, backupFile, filepath.Join(dataDir, "other.db")} {
		_, err := ValidateSQLitePath(blocked, dataDir)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_SQLITE_FORBIDDEN_PATH" {
			t.Fatalf("expected DB_SQLITE_FORBIDDEN_PATH for %q, got %v", blocked, err)
		}
	}

	// Symlink outside userData pointing into state.db must also be blocked via EvalSymlinks
	outsideDir := t.TempDir()
	linkPath := filepath.Join(outsideDir, "sneaky.sqlite")
	if err := os.Symlink(stateFile, linkPath); err == nil {
		_, err := ValidateSQLitePath(linkPath, dataDir)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_SQLITE_FORBIDDEN_PATH" {
			t.Fatalf("expected symlink to state.db blocked, got %v", err)
		}
	}

	// Normal file outside userData must succeed
	safeFile := filepath.Join(outsideDir, "app.sqlite")
	if _, err := ValidateSQLitePath(safeFile, dataDir); err != nil {
		t.Fatalf("expected safe SQLite file allowed, got %v", err)
	}
}

func TestSQLiteEndToEndDriver(t *testing.T) {
	dataDir := t.TempDir()
	workDir := t.TempDir()
	dbFile := filepath.Join(workDir, "demo.sqlite")

	drv, err := Get("sqlite")
	if err != nil {
		t.Fatal(err)
	}
	cfg := ResolvedConfig{
		ConnectionID: "c1",
		Engine:       "sqlite",
		FilePath:     dbFile,
		DataDir:      dataDir,
	}
	conn, err := drv.OpenPinned(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	// Create schema with FK, index, trigger, view
	ddls := []string{
		`CREATE TABLE departments (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`,
		`CREATE TABLE employees (id INTEGER PRIMARY KEY AUTOINCREMENT, dept_id INTEGER NOT NULL REFERENCES departments(id), name TEXT NOT NULL, salary REAL, bio TEXT, avatar BLOB)`,
		`CREATE INDEX idx_emp_dept ON employees(dept_id)`,
		`CREATE VIEW active_employees AS SELECT id, name, dept_id FROM employees`,
		`CREATE TRIGGER trg_emp_insert AFTER INSERT ON employees BEGIN SELECT 1; END`,
	}
	for _, s := range ddls {
		if _, _, err := conn.Exec(context.Background(), s); err != nil {
			t.Fatalf("DDL failed (%s): %v", s, err)
		}
	}

	// Introspection
	tables, total, _, err := conn.Introspector().ListObjects(context.Background(), "main", "", "table", "", 100, 0)
	if err != nil || total != 2 || len(tables) != 2 {
		t.Fatalf("ListObjects tables = %+v (total=%d, err=%v)", tables, total, err)
	}
	insp, err := conn.Introspector().InspectObject(context.Background(), "main", "", "table", "employees")
	if err != nil {
		t.Fatal(err)
	}
	if len(insp.Columns) != 6 || len(insp.PrimaryKey) != 1 || insp.PrimaryKey[0] != "id" {
		t.Fatalf("unexpected inspect columns/pk: %+v", insp)
	}
	if len(insp.ForeignKeys) != 1 || insp.ForeignKeys[0].RefTable != "departments" {
		t.Fatalf("expected 1 FK to departments, got %+v", insp.ForeignKeys)
	}
	if len(insp.Triggers) != 1 || insp.Triggers[0].Name != "trg_emp_insert" {
		t.Fatalf("expected 1 trigger, got %+v", insp.Triggers)
	}

	// Completion index
	comp, err := conn.Introspector().BuildCompletionIndex(context.Background(), "c1", "main", "")
	if err != nil || len(comp.Tables) != 3 || len(comp.Functions) == 0 {
		t.Fatalf("unexpected completion index: %+v, err=%v", comp, err)
	}

	// Parameterized ApplyChanges (insert, update, optimistic conflict check, delete)
	res, err := ApplyChanges(context.Background(), conn, DataApplySpec{
		Table:     "departments",
		Confirmed: true,
		Changes: []DataChange{
			{Op: "insert", Values: map[string]any{"name": "Engineering"}},
			{Op: "insert", Values: map[string]any{"name": "Operations"}},
		},
	})
	if err != nil || res.Inserted != 2 {
		t.Fatalf("ApplyChanges departments failed: %+v, err=%v", res, err)
	}

	bigBio := strings.Repeat("Z", 20*1024) // > 16 KiB -> DbLobRef
	_, _, err = conn.Exec(context.Background(), `INSERT INTO employees(dept_id, name, salary, bio, avatar) VALUES (?, ?, ?, ?, ?)`,
		1, "Alice", 9500.5, bigBio, []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01})
	if err != nil {
		t.Fatal(err)
	}

	// Browse with filter, sort, COUNT(*), and LOB registration
	lobCount := 0
	browse, err := BrowseTable(context.Background(), conn, DataBrowseSpec{
		Table:      "employees",
		Filters:    []DataFilter{{Column: "dept_id", Operator: "eq", Value: 1}},
		Sorts:      []DataSort{{Column: "id", Direction: "asc"}},
		Limit:      10,
		CountTotal: true,
	}, func(data []byte, binary bool, mime string) string {
		lobCount++
		return "cell-test"
	})
	if err != nil || len(browse.Rows) != 1 || browse.TotalRows == nil || *browse.TotalRows != 1 || !browse.Editable {
		t.Fatalf("unexpected browse result: %+v, err=%v", browse, err)
	}
	if lobCount != 2 {
		t.Fatalf("expected 2 LOB cells (big bio + png blob), got %d", lobCount)
	}
	bioRef, ok := browse.Rows[0][4].(LobRef)
	if !ok || !bioRef.IsLob || bioRef.Binary || !bioRef.Truncated {
		t.Fatalf("expected text LobRef for bio, got %#v", browse.Rows[0][4])
	}
	imgRef, ok := browse.Rows[0][5].(LobRef)
	if !ok || !imgRef.IsLob || !imgRef.Binary || imgRef.MimeHint != "image/png" {
		t.Fatalf("expected image/png LobRef for avatar, got %#v", browse.Rows[0][5])
	}

	// LookupFK
	fkRes, err := LookupFK(context.Background(), conn, LookupFKSpec{
		RefTable:       "departments",
		RefColumn:      "id",
		DisplayColumns: []string{"name"},
		Search:         "Eng",
	}, nil)
	if err != nil || len(fkRes.Rows) != 1 {
		t.Fatalf("LookupFK failed: %+v, err=%v", fkRes, err)
	}

	// EXPLAIN QUERY PLAN
	exp, err := conn.Explain(context.Background(), `SELECT * FROM employees WHERE dept_id = 1`, false, "tree")
	if err != nil || len(exp.PlanNodes) == 0 || exp.PlanNodes[0].IndexName != "idx_emp_dept" {
		t.Fatalf("Explain failed: %+v, err=%v", exp, err)
	}

	// Transaction with Savepoint rollback + commit
	if err := conn.TxBegin(context.Background(), false, ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := conn.Exec(context.Background(), `INSERT INTO departments(name) VALUES ('Finance')`); err != nil {
		t.Fatal(err)
	}
	if err := conn.TxSavepoint(context.Background(), "create", "sp1"); err != nil {
		t.Fatal(err)
	}
	if _, _, err := conn.Exec(context.Background(), `INSERT INTO departments(name) VALUES ('Temp')`); err != nil {
		t.Fatal(err)
	}
	if err := conn.TxRollback(context.Background(), "sp1"); err != nil {
		t.Fatal(err)
	}
	if err := conn.TxCommit(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Pure-Go DumpSQL (schema + data)
	var dumpBuf bytes.Buffer
	tblCount, rowCount, err := DumpSQL(context.Background(), conn, "main", "", nil, &dumpBuf, nil)
	if err != nil || tblCount != 2 || rowCount != 4 {
		t.Fatalf("DumpSQL failed: tables=%d rows=%d err=%v", tblCount, rowCount, err)
	}
	dumpText := dumpBuf.String()
	if !strings.Contains(dumpText, "CREATE TABLE") || !strings.Contains(dumpText, "Finance") || strings.Contains(dumpText, "Temp") {
		t.Fatalf("unexpected dump content:\n%s", dumpText)
	}

	// Pure-Go DumpSQLWithOptions (schema-only: IncludeData=false)
	var ddlOnlyBuf bytes.Buffer
	tblCount2, rowCount2, err := DumpSQLWithOptions(context.Background(), conn, "main", "", nil, DumpOptions{IncludeData: false}, &ddlOnlyBuf, nil)
	if err != nil || tblCount2 != 2 || rowCount2 != 0 {
		t.Fatalf("DumpSQLWithOptions(IncludeData=false) failed: tables=%d rows=%d err=%v", tblCount2, rowCount2, err)
	}
	ddlOnlyText := ddlOnlyBuf.String()
	if !strings.Contains(ddlOnlyText, "CREATE TABLE") || strings.Contains(ddlOnlyText, "INSERT INTO") {
		t.Fatalf("expected DDL-only dump without INSERT INTO, got:\n%s", ddlOnlyText)
	}

	// ApplyChanges on a row containing DbLobRef placeholders (both JSON-decoded map[string]any and LobRef struct) in original
	lobMap := map[string]any{
		"__rdLob":         true,
		"cellId":          "cell-123",
		"binary":          false,
		"totalBytes":      20480,
		"preview":         "ZZZZ",
		"previewEncoding": "utf8",
		"truncated":       true,
	}
	updRes, err := ApplyChanges(context.Background(), conn, DataApplySpec{
		Table:     "employees",
		Confirmed: true,
		Changes: []DataChange{
			{
				Op:  "update",
				Key: map[string]any{"id": int64(1)},
				Original: map[string]any{
					"id":      int64(1),
					"dept_id": int64(1),
					"name":    "Alice",
					"salary":  9500.5,
					"bio":     lobMap,
					"avatar":  imgRef,
				},
				Values: map[string]any{"name": "Alice Updated"},
			},
		},
	})
	if err != nil || updRes.Updated != 1 {
		t.Fatalf("ApplyChanges update on LOB row failed: %+v, err=%v", updRes, err)
	}

	// Attempting to pass a DbLobRef map inside Values must be cleanly rejected with BAD_PARAMS
	_, err = ApplyChanges(context.Background(), conn, DataApplySpec{
		Table:     "employees",
		Confirmed: true,
		Changes: []DataChange{
			{
				Op:     "update",
				Key:    map[string]any{"id": int64(1)},
				Values: map[string]any{"bio": lobMap},
			},
		},
	})
	var badFault *rpc.Fault
	if !errors.As(err, &badFault) || badFault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS when passing DbLobRef map in Values, got %v", err)
	}

	// Delete LOB row with DbLobRef in original succeeds via primary key
	delRes, err := ApplyChanges(context.Background(), conn, DataApplySpec{
		Table:     "employees",
		Confirmed: true,
		Changes: []DataChange{
			{
				Op:  "delete",
				Key: map[string]any{"id": int64(1)},
				Original: map[string]any{
					"id":     int64(1),
					"name":   "Alice Updated",
					"bio":    lobMap,
					"avatar": imgRef,
				},
			},
		},
	})
	if err != nil || delRes.Deleted != 1 {
		t.Fatalf("ApplyChanges delete on LOB row failed: %+v, err=%v", delRes, err)
	}

	// Read-only mode enforcement via mode=ro
	roCfg := cfg
	roCfg.ReadOnly = true
	roConn, err := drv.OpenPinned(context.Background(), roCfg)
	if err != nil {
		t.Fatal(err)
	}
	defer roConn.Close()
	if _, _, err := roConn.Exec(context.Background(), `INSERT INTO departments(name) VALUES ('Blocked')`); err == nil {
		t.Fatal("expected read-only SQLite connection to reject write")
	}
}

func TestDialectsDDLAndRedisInfoParser(t *testing.T) {
	// Verify all 4+1 engines are registered
	for _, eng := range []string{"sqlite", "mysql", "mariadb", "postgresql", "redis"} {
		drv, err := Get(eng)
		if err != nil {
			t.Fatalf("driver %s not registered: %v", eng, err)
		}
		if drv.Dialect() == nil {
			t.Fatalf("driver %s missing dialect", eng)
		}
	}

	// Test DDL generation across MySQL, PostgreSQL, SQLite
	for _, eng := range []string{"mysql", "postgresql", "sqlite"} {
		drv, _ := Get(eng)
		prev, err := PreviewDDL(drv.Dialect(), DDLChangeSpec{
			Action: "create_table",
			Table: &TableInspect{
				Name: "orders",
				Kind: "table",
				Columns: []ColumnDef{
					{Name: "id", Type: "BIGINT", Nullable: false, PrimaryKey: true, AutoIncrement: true},
					{Name: "title", Type: "VARCHAR(120)", Nullable: false},
				},
				PrimaryKey: []string{"id"},
				Indexes:    []IndexDef{{Name: "idx_title", Columns: []string{"title"}}},
			},
		})
		if err != nil || len(prev.Statements) != 2 {
			t.Fatalf("PreviewDDL(%s) failed: %+v, err=%v", eng, prev, err)
		}
	}

	// Test PG JSON Explain parser
	pgPlan := `[{"Plan":{"Node Type":"Seq Scan","Relation Name":"users","Plan Rows":1200,"Total Cost":42.5}}]`
	nodes := parsePGJSONExplain(pgPlan)
	if len(nodes) != 1 || !nodes[0].FullTableScan || nodes[0].Relation != "users" {
		t.Fatalf("unexpected PG explain nodes: %+v", nodes)
	}

	// Test Redis INFO parser
	rawInfo := "# Server\r\nredis_version:7.2.3\r\n# Keyspace\r\ndb0:keys=42,expires=5,avg_ttl=12000\r\ndb2:keys=7,expires=0,avg_ttl=0\r\n"
	sections, dbs := ParseRedisInfo(rawInfo)
	if len(sections) != 2 || len(dbs) != 2 || dbs[0].DB != 0 || dbs[0].Keys != 42 || dbs[1].DB != 2 {
		t.Fatalf("unexpected Redis INFO parse: sections=%+v dbs=%+v", sections, dbs)
	}
}
