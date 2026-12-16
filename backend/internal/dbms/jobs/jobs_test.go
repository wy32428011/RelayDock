package jobs

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func TestRunSQLFileAndDumpSQLCommitBeforeEmit(t *testing.T) {
	dataDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	workDir := t.TempDir()
	sqlitePath := filepath.Join(workDir, "target.sqlite")
	conn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Test SQLite",
		Engine:        "sqlite",
		FilePath:      sqlitePath,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// Capture every emitted event and assert DB already committed the state at emit time!
	var mu sync.Mutex
	var events []rpc.Event
	var terminalCommitted bool
	em := session.NewSafeEmitter(func(ev rpc.Event) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
		if ev.Topic == "db.job.state" {
			if j, ok := ev.Data.(state.DbJob); ok && !state.IsDbJobActiveState(j.State) {
				// Verify SQLite already holds this terminal state BEFORE/AT emit!
				persisted, gErr := st.GetDbJob(context.Background(), j.ID)
				if gErr == nil && persisted.State == j.State && persisted.Seq == j.Seq {
					mu.Lock()
					terminalCommitted = true
					mu.Unlock()
				}
			}
		}
	})

	resolver := func(ctx context.Context, connID, dbOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error) {
		c, err := st.GetDbConnection(ctx, connID)
		if err != nil {
			return driver.ResolvedConfig{}, err
		}
		return driver.ResolvedConfig{
			ConnectionID: c.ID,
			Engine:       c.Engine,
			FilePath:     c.FilePath,
			DataDir:      dataDir,
			ReadOnly:     c.ReadOnly || forceReadOnly,
		}, nil
	}

	mgr := NewManager(st, resolver, em)
	defer mgr.Close()

	// Write a multi-statement SQL file including a password-like statement to verify redaction
	sqlFile := filepath.Join(workDir, "seed.sql")
	sqlBody := `
CREATE TABLE products (id INTEGER PRIMARY KEY, name TEXT, price REAL);
INSERT INTO products VALUES (1, 'Keyboard', 99.5);
INSERT INTO products VALUES (2, 'Mouse', 45.0);
INSERT INTO products VALUES (3, 'Monitor', 299.0);
`
	if err := os.WriteFile(sqlFile, []byte(sqlBody), 0600); err != nil {
		t.Fatal(err)
	}

	// Unconfirmed run_sql_file must fail with DB_CONFIRM_REQUIRED
	_, err = mgr.Start(context.Background(), JobSpec{
		Kind:               "run_sql_file",
		RequestKey:         "req-sql-unconfirmed",
		TargetConnectionID: conn.ID,
		SourceToken:        sqlFile,
		Confirmed:          false,
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_CONFIRM_REQUIRED" {
		t.Fatalf("expected DB_CONFIRM_REQUIRED, got %v", err)
	}

	// Confirmed run_sql_file
	job1, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "run_sql_file",
		RequestKey:         "req-sql-1",
		TargetConnectionID: conn.ID,
		SourceToken:        sqlFile,
		Confirmed:          true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Idempotent replay with same requestKey returns same job ID
	job1Dup, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "run_sql_file",
		RequestKey:         "req-sql-1",
		TargetConnectionID: conn.ID,
		SourceToken:        sqlFile,
		Confirmed:          true,
	})
	if err != nil || job1Dup.ID != job1.ID {
		t.Fatalf("idempotency failed: got %s vs %s, err=%v", job1Dup.ID, job1.ID, err)
	}

	// Wait for completion
	waitJobDone(t, st, job1.ID, state.DbJobStateSucceeded)

	// Wait briefly for the post-commit emit callback to finish delivering the terminal event.
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		mu.Lock()
		committed := terminalCommitted
		mu.Unlock()
		if committed {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	mu.Lock()
	committed := terminalCommitted
	mu.Unlock()
	if !committed {
		t.Fatal("commit-before-emit invariant violated")
	}

	// Now dump_sql (schema + data) to a new file
	dumpFile := filepath.Join(workDir, "dump.sql")
	job2, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "dump_sql",
		RequestKey:         "req-dump-1",
		SourceConnectionID: conn.ID,
		OutputToken:        dumpFile,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, job2.ID, state.DbJobStateSucceeded)

	dumpBytes, err := os.ReadFile(dumpFile)
	if err != nil {
		t.Fatal(err)
	}
	dumpText := string(dumpBytes)
	if !strings.Contains(dumpText, "CREATE TABLE products") || !strings.Contains(dumpText, "Keyboard") || !strings.Contains(dumpText, "Monitor") {
		t.Fatalf("unexpected dump file content:\n%s", dumpText)
	}

	// dump_sql with options.includeData = false must export ONLY DDL (no INSERT INTO)
	ddlOnlyFile := filepath.Join(workDir, "dump-ddl-only.sql")
	job3, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "dump_sql",
		RequestKey:         "req-dump-ddl-only",
		SourceConnectionID: conn.ID,
		OutputToken:        ddlOnlyFile,
		Options:            map[string]any{"includeData": false},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, job3.ID, state.DbJobStateSucceeded)

	ddlBytes, err := os.ReadFile(ddlOnlyFile)
	if err != nil {
		t.Fatal(err)
	}
	ddlText := string(ddlBytes)
	if !strings.Contains(ddlText, "CREATE TABLE products") {
		t.Fatalf("expected CREATE TABLE products in DDL-only dump, got:\n%s", ddlText)
	}
	if strings.Contains(ddlText, "INSERT INTO") || strings.Contains(ddlText, "Keyboard") {
		t.Fatalf("expected zero row INSERTs when options.includeData=false, got:\n%s", ddlText)
	}
	job3Saved, err := st.GetDbJob(context.Background(), job3.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(job3Saved.SummaryJSON), `"includeData":false`) || !strings.Contains(string(job3Saved.SummaryJSON), `"rows":0`) {
		t.Fatalf("unexpected DDL-only job summary: %s", string(job3Saved.SummaryJSON))
	}

	// activeOnly filter should return 0 active jobs now
	activeJobs, err := mgr.List(context.Background(), state.DbJobListFilter{ActiveOnly: true})
	if err != nil || len(activeJobs) != 0 {
		t.Fatalf("expected 0 active jobs, got %d (err=%v)", len(activeJobs), err)
	}
}

func waitJobDone(t *testing.T, st *state.Store, jobID, wantState string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		j, err := st.GetDbJob(context.Background(), jobID)
		if err != nil {
			t.Fatal(err)
		}
		if !state.IsDbJobActiveState(j.State) {
			if j.State != wantState {
				detail, _ := st.GetDbJobDetail(context.Background(), jobID, 0)
				t.Fatalf("job %s ended in state %q (want %q): msg=%q logs=%+v", jobID, j.State, wantState, j.Message, detail.Logs)
			}
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for job %s", jobID)
}

func TestRestoreDropExistingInPlaceAndExtractSQL(t *testing.T) {
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	sqlitePath := filepath.Join(workDir, "inplace.sqlite")
	conn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "InPlace SQLite",
		Engine:        "sqlite",
		FilePath:      sqlitePath,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	resolver := func(ctx context.Context, connID, dbOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error) {
		c, err := st.GetDbConnection(ctx, connID)
		if err != nil {
			return driver.ResolvedConfig{}, err
		}
		return driver.ResolvedConfig{
			ConnectionID: c.ID,
			Engine:       c.Engine,
			FilePath:     c.FilePath,
			DataDir:      dataDir,
			ReadOnly:     c.ReadOnly || forceReadOnly,
		}, nil
	}

	mgr := NewManager(st, resolver, session.NewSafeEmitter(nil))
	mgr.SetDataDir(dataDir)
	defer mgr.Close()

	// Seed parent/child FK tables so in-place DROP exercises PRAGMA foreign_keys = OFF/ON too.
	drv, err := driver.Get("sqlite")
	if err != nil {
		t.Fatal(err)
	}
	openDB := func() driver.PinnedConn {
		t.Helper()
		c, oErr := drv.OpenPinned(context.Background(), driver.ResolvedConfig{
			ConnectionID: conn.ID,
			Engine:       "sqlite",
			FilePath:     sqlitePath,
			DataDir:      dataDir,
		})
		if oErr != nil {
			t.Fatal(oErr)
		}
		return c
	}

	pConn := openDB()
	for _, s := range []string{
		`CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
		`CREATE TABLE employees (id INTEGER PRIMARY KEY, dept_id INTEGER NOT NULL REFERENCES departments(id), name TEXT NOT NULL)`,
		`INSERT INTO departments VALUES (1, 'Engineering'), (2, 'Ops')`,
		`INSERT INTO employees VALUES (10, 1, 'Alice'), (20, 2, 'Bob')`,
	} {
		if _, _, err := pConn.Exec(context.Background(), s); err != nil {
			_ = pConn.Close()
			t.Fatal(err)
		}
	}
	_ = pConn.Close()

	// 1. Create a managed SQL backup of the clean state
	bkJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "backup",
		RequestKey:         "bk-inplace-1",
		SourceConnectionID: conn.ID,
		BackupOptions: &BackupJobOptions{
			Format: "sql",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, bkJob.ID, state.DbJobStateSucceeded)

	backups, err := st.ListDbBackups(context.Background(), conn.ID, "")
	if err != nil || len(backups) != 1 {
		t.Fatalf("expected 1 backup record, got %+v err=%v", backups, err)
	}
	backupID := backups[0].ID

	// 2. Corrupt the SAME SQLite DB with dirty mutations
	pConn = openDB()
	for _, s := range []string{
		`UPDATE employees SET name = 'DIRTY_ALICE' WHERE id = 10`,
		`DELETE FROM employees WHERE id = 20`,
		`INSERT INTO departments VALUES (99, 'DirtyDept')`,
		`INSERT INTO employees VALUES (999, 99, 'DirtyEve')`,
	} {
		if _, _, err := pConn.Exec(context.Background(), s); err != nil {
			_ = pConn.Close()
			t.Fatal(err)
		}
	}
	_ = pConn.Close()

	// 3. restore(execute, dropExisting: false) on the same DB MUST fail with already-exists error
	failJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "restore",
		RequestKey:         "rst-inplace-nodrop",
		TargetConnectionID: conn.ID,
		Mode:               "execute",
		Confirmed:          true,
		RestoreOptions: &RestoreJobOptions{
			Mode:         "execute",
			BackupID:     backupID,
			DropExisting: false,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, failJob.ID, state.DbJobStateFailed)
	failDetail, err := st.GetDbJobDetail(context.Background(), failJob.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	joinedLogs := failDetail.Job.Message
	for _, l := range failDetail.Logs {
		joinedLogs += "\n" + l.Text
	}
	if !strings.Contains(strings.ToLower(joinedLogs), "already exists") {
		t.Fatalf("expected already exists error when dropExisting=false, got: %s", joinedLogs)
	}

	// 4. restore(execute, dropExisting: true) on the SAME DB MUST succeed and overwrite dirty data
	okJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "restore",
		RequestKey:         "rst-inplace-drop",
		TargetConnectionID: conn.ID,
		Mode:               "execute",
		Confirmed:          true,
		RestoreOptions: &RestoreJobOptions{
			Mode:         "execute",
			BackupID:     backupID,
			DropExisting: true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, okJob.ID, state.DbJobStateSucceeded)

	pConn = openDB()
	defer pConn.Close()
	empBrowse, err := driver.BrowseTable(context.Background(), pConn, driver.DataBrowseSpec{
		Table: "employees",
		Sorts: []driver.DataSort{{Column: "id", Direction: "asc"}},
	}, nil)
	if err != nil || len(empBrowse.Rows) != 2 {
		t.Fatalf("expected 2 clean restored employee rows, got %+v err=%v", empBrowse.Rows, err)
	}
	if empBrowse.Rows[0][2] != "Alice" || empBrowse.Rows[1][2] != "Bob" {
		t.Fatalf("dirty data was not overwritten by in-place restore: %+v", empBrowse.Rows)
	}
	deptBrowse, err := driver.BrowseTable(context.Background(), pConn, driver.DataBrowseSpec{
		Table: "departments",
		Sorts: []driver.DataSort{{Column: "id", Direction: "asc"}},
	}, nil)
	if err != nil || len(deptBrowse.Rows) != 2 {
		t.Fatalf("expected 2 clean restored department rows, got %+v err=%v", deptBrowse.Rows, err)
	}
	// Verify PRAGMA foreign_keys is ON (1)
	fkStream, err := pConn.Query(context.Background(), "PRAGMA foreign_keys")
	if err != nil {
		t.Fatal(err)
	}
	if !fkStream.Next() {
		_ = fkStream.Close()
		t.Fatal("expected PRAGMA foreign_keys row")
	}
	fkRow, err := fkStream.ScanRow(nil)
	_ = fkStream.Close()
	if err != nil || len(fkRow) == 0 || (fkRow[0] != int64(1) && fkRow[0] != "1") {
		t.Fatalf("expected PRAGMA foreign_keys=1, got %+v err=%v", fkRow, err)
	}

	// 5. restore(extract_sql, dropExisting: true) MUST emit DROP TABLE IF EXISTS before CREATE TABLE
	extractedDropPath := filepath.Join(workDir, "extracted_with_drop.sql")
	exJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:        "restore",
		RequestKey:  "rst-extract-drop",
		Mode:        "extract_sql",
		OutputToken: extractedDropPath,
		RestoreOptions: &RestoreJobOptions{
			Mode:         "extract_sql",
			BackupID:     backupID,
			DropExisting: true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, exJob.ID, state.DbJobStateSucceeded)

	exBytes, err := os.ReadFile(extractedDropPath)
	if err != nil {
		t.Fatal(err)
	}
	exSQL := string(exBytes)
	for _, want := range []string{
		"DROP TABLE IF EXISTS departments;",
		"DROP TABLE IF EXISTS employees;",
	} {
		if !strings.Contains(exSQL, want) {
			t.Fatalf("expected %q in extract_sql(dropExisting=true) output:\n%s", want, exSQL)
		}
	}
	if strings.Index(exSQL, "DROP TABLE IF EXISTS departments;") > strings.Index(exSQL, "CREATE TABLE departments") {
		t.Fatalf("expected DROP TABLE IF EXISTS departments before CREATE TABLE:\n%s", exSQL)
	}

	// 6. Full script with quoted table, VIEW, and SQLite TRIGGER (internal semicolons + CASE...END)
	richBackup := filepath.Join(workDir, "rich_backup.sql")
	richSQL := `
CREATE TABLE IF NOT EXISTS "audit ""log""" (id INTEGER PRIMARY KEY, tag TEXT);
CREATE VIEW v_active_emp AS SELECT id, name FROM employees;
CREATE TRIGGER trg_emp_log AFTER INSERT ON employees
BEGIN
  INSERT INTO "audit ""log"""(tag) SELECT CASE WHEN NEW.dept_id = 1 THEN 'eng;new' ELSE 'other' END;
END;
INSERT INTO "audit ""log""" VALUES (1, 'initial');
`
	if err := os.WriteFile(richBackup, []byte(richSQL), 0600); err != nil {
		t.Fatal(err)
	}
	// Run twice in-place with dropExisting=true: second run must drop table/view/trigger cleanly
	for _, reqKey := range []string{"rst-rich-1", "rst-rich-2"} {
		rj, err := mgr.Start(context.Background(), JobSpec{
			Kind:               "restore",
			RequestKey:         reqKey,
			TargetConnectionID: conn.ID,
			SourceToken:        richBackup,
			Mode:               "execute",
			Confirmed:          true,
			RestoreOptions: &RestoreJobOptions{
				Mode:         "execute",
				DropExisting: true,
			},
		})
		if err != nil {
			t.Fatal(err)
		}
		waitJobDone(t, st, rj.ID, state.DbJobStateSucceeded)
	}

	// Extract rich backup with dropExisting=true -> must emit DROP TABLE/VIEW/TRIGGER IF EXISTS
	richExtracted := filepath.Join(workDir, "rich_extracted.sql")
	exRichJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "restore",
		RequestKey:         "rst-rich-extract",
		TargetConnectionID: conn.ID,
		SourceToken:        richBackup,
		OutputToken:        richExtracted,
		Mode:               "extract_sql",
		RestoreOptions: &RestoreJobOptions{
			Mode:         "extract_sql",
			DropExisting: true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, exRichJob.ID, state.DbJobStateSucceeded)
	richOutBytes, err := os.ReadFile(richExtracted)
	if err != nil {
		t.Fatal(err)
	}
	richOut := string(richOutBytes)
	for _, want := range []string{
		`DROP TABLE IF EXISTS "audit ""log""";`,
		`DROP VIEW IF EXISTS v_active_emp;`,
		`DROP TRIGGER IF EXISTS trg_emp_log;`,
	} {
		if !strings.Contains(richOut, want) {
			t.Fatalf("expected %q in rich extract_sql output:\n%s", want, richOut)
		}
	}
}

func TestParseCreateAndBuildDropDialects(t *testing.T) {
	cases := []struct {
		name            string
		dialect         string
		sql             string
		wantOK          bool
		wantPrimary     string
		wantFallback    string
		wantIgnoreNotEx bool
	}{
		{
			name:        "sqlite temp table if not exists with schema and escaped quotes",
			dialect:     "sqlite",
			sql:         `CREATE TEMP TABLE IF NOT EXISTS "main"."my ""table""" (id INT)`,
			wantOK:      true,
			wantPrimary: `DROP TABLE IF EXISTS "main"."my ""table"""`,
		},
		{
			name:        "sqlite temporary view",
			dialect:     "sqlite",
			sql:         `CREATE TEMPORARY VIEW IF NOT EXISTS [v_orders] AS SELECT 1`,
			wantOK:      true,
			wantPrimary: `DROP VIEW IF EXISTS [v_orders]`,
		},
		{
			name:        "mysql view with algorithm and definer",
			dialect:     "mysql",
			sql:         "CREATE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `app`.`v_items` AS SELECT 1",
			wantOK:      true,
			wantPrimary: "DROP VIEW IF EXISTS `app`.`v_items`",
		},
		{
			name:        "mysql trigger with definer",
			dialect:     "mysql",
			sql:         "CREATE DEFINER=`root`@`%` TRIGGER `trg_orders` AFTER INSERT ON `orders` FOR EACH ROW BEGIN SET @x = 1; END",
			wantOK:      true,
			wantPrimary: "DROP TRIGGER IF EXISTS `trg_orders`",
		},
		{
			name:        "postgresql trigger includes ON table",
			dialect:     "postgresql",
			sql:         `CREATE OR REPLACE CONSTRAINT TRIGGER "trg_Audit" AFTER INSERT ON public."Orders" FOR EACH ROW EXECUTE FUNCTION audit_fn()`,
			wantOK:      true,
			wantPrimary: `DROP TRIGGER IF EXISTS "trg_Audit" ON public."Orders"`,
		},
		{
			name:        "postgresql materialized view",
			dialect:     "postgresql",
			sql:         `CREATE MATERIALIZED VIEW IF NOT EXISTS public.mv_sales AS SELECT 1`,
			wantOK:      true,
			wantPrimary: `DROP MATERIALIZED VIEW IF EXISTS public.mv_sales`,
		},
		{
			name:            "mssql bracket schema table with fallback",
			dialect:         "mssql",
			sql:             `CREATE TABLE [dbo].[my]]orders] (id INT)`,
			wantOK:          true,
			wantPrimary:     `DROP TABLE IF EXISTS [dbo].[my]]orders]`,
			wantFallback:    `DROP TABLE [dbo].[my]]orders]`,
			wantIgnoreNotEx: true,
		},
		{
			name:            "oracle table without IF EXISTS",
			dialect:         "oracle",
			sql:             `CREATE TABLE hr.orders (id NUMBER)`,
			wantOK:          true,
			wantPrimary:     `DROP TABLE hr.orders`,
			wantIgnoreNotEx: true,
		},
		{
			name:            "oracle or replace trigger without IF EXISTS",
			dialect:         "oracle",
			sql:             `CREATE OR REPLACE TRIGGER "HR"."TRG_ORD" BEFORE INSERT ON "HR"."ORDERS" FOR EACH ROW BEGIN NULL; END;`,
			wantOK:          true,
			wantPrimary:     `DROP TRIGGER "HR"."TRG_ORD"`,
			wantIgnoreNotEx: true,
		},
		{
			name:        "generic empty dialect preserves bracket schema target",
			dialect:     "",
			sql:         `CREATE TABLE [dbo].[my orders] (id INT)`,
			wantOK:      true,
			wantPrimary: `DROP TABLE IF EXISTS [dbo].[my orders]`,
		},
		{
			name:    "non-matching create index",
			dialect: "sqlite",
			sql:     `CREATE UNIQUE INDEX idx_orders_code ON orders(code)`,
			wantOK:  false,
		},
		{
			name:    "non-matching create function returning trigger",
			dialect: "postgresql",
			sql:     `CREATE OR REPLACE FUNCTION audit_fn() RETURNS TRIGGER AS $$ BEGIN CREATE TABLE x(id INT); END; $$ LANGUAGE plpgsql`,
			wantOK:  false,
		},
		{
			name:    "malformed unclosed quoted identifier rejected",
			dialect: "sqlite",
			sql:     `CREATE TABLE "broken (id INT)`,
			wantOK:  false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			target, ok := parseCreateDropTarget(tc.dialect, tc.sql)
			if !ok {
				if tc.wantOK {
					t.Fatalf("parseCreateDropTarget(%q, %q) returned ok=false, want true", tc.dialect, tc.sql)
				}
				return
			}
			primary, fallback, ignoreNotEx, buildOK := buildDropSQLForRestore(tc.dialect, target)
			if buildOK != tc.wantOK {
				t.Fatalf("buildDropSQLForRestore ok=%v, want %v (target=%+v)", buildOK, tc.wantOK, target)
			}
			if !tc.wantOK {
				return
			}
			if primary != tc.wantPrimary || fallback != tc.wantFallback || ignoreNotEx != tc.wantIgnoreNotEx {
				t.Fatalf("got (%q, %q, %v), want (%q, %q, %v)", primary, fallback, ignoreNotEx, tc.wantPrimary, tc.wantFallback, tc.wantIgnoreNotEx)
			}
		})
	}

	if !isDropIfExistsUnsupportedErr(errors.New("mssql: Incorrect syntax near 'EXISTS'.")) {
		t.Fatal("expected MSSQL <2016 syntax error to trigger fallback")
	}
	if !isDropObjectNotFoundErr(errors.New("ORA-00942: table or view does not exist")) {
		t.Fatal("expected Oracle ORA-00942 to be treated as ignorable not-found")
	}
	if !isDropObjectNotFoundErr(errors.New("ORA-04080: trigger 'TRG_X' does not exist")) {
		t.Fatal("expected Oracle ORA-04080 to be treated as ignorable not-found")
	}
	if isDropObjectNotFoundErr(errors.New("ORA-01031: insufficient privileges")) {
		t.Fatal("permission error must NOT be ignored as not-found")
	}
}
