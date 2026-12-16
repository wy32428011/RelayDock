package driver

import (
	"context"
	"errors"
	"path/filepath"
	"strings"
	"testing"

	"github.com/microsoft/go-mssqldb/msdsn"

	"remoteinstaller.local/core/internal/rpc"
)

func TestPhase2DriversRegisteredAndConfigBuilders(t *testing.T) {
	for _, eng := range []string{"sqlite", "mysql", "mariadb", "postgresql", "redis", "mssql", "sqlserver", "oracle", "mongodb", "mongo"} {
		d, err := Get(eng)
		if err != nil || d == nil {
			t.Fatalf("expected driver %q registered, got err=%v", eng, err)
		}
	}

	// MSSQL config builder
	tscFalse := false
	mCfg, err := BuildMSSQLConfig(ResolvedConfig{
		Host:         "sql.internal",
		Port:         1433,
		DatabaseName: "sales",
		Username:     "sa",
		Password:     "TopSecret!",
		ReadOnly:     true,
		TLSMode:      "required",
		Options: EngineOptions{
			MSSQL: &MSSQLOptions{
				Instance:               "SQLEXPRESS",
				Encrypt:                "strict",
				TrustServerCertificate: &tscFalse,
				ApplicationIntent:      "ReadOnly",
				PacketSize:             8192,
				MultiSubnetFailover:    true,
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if mCfg.Encryption != msdsn.EncryptionStrict || mCfg.TrustServerCertificate || !mCfg.ReadOnlyIntent || mCfg.PacketSize != 8192 || !mCfg.MultiSubnetFailover || mCfg.Instance != "SQLEXPRESS" {
		t.Fatalf("unexpected MSSQL config: %+v", mCfg)
	}

	// Oracle DSN builder
	dsn, urlOpts, err := BuildOracleDSN(ResolvedConfig{
		Host:     "ora.internal",
		Port:     1521,
		Username: "sys",
		Password: "OraSecret#1",
		TLSMode:  "verify-full",
		Options: EngineOptions{
			Oracle: &OracleOptions{
				ServiceName:  "ORCLPDB1",
				Role:         "sysdba",
				PrefetchRows: 200,
			},
		},
	}, false)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(dsn, "ORCLPDB1") || urlOpts["DBA PRIVILEGE"] != "SYSDBA" || urlOpts["SSL"] != "true" || urlOpts["SSL VERIFY"] != "true" || urlOpts["PREFETCH_ROWS"] != "200" {
		t.Fatalf("unexpected Oracle DSN/opts: %q %+v", dsn, urlOpts)
	}

	// MongoDB client options builder
	direct := true
	retryW := false
	mongoOpts, err := BuildMongoClientOptions(ResolvedConfig{
		Host:         "mongo.internal",
		Port:         27017,
		DatabaseName: "analytics",
		Username:     "appuser",
		Password:     "MongoPass99",
		Options: EngineOptions{
			MongoDB: &MongoOptions{
				ReplicaSet:       "rs0",
				AuthSource:       "admin",
				AuthMechanism:    "SCRAM-SHA-256",
				DirectConnection: &direct,
				ReadPreference:   "secondaryPreferred",
				MaxPoolSize:      12,
				RetryWrites:      &retryW,
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if mongoOpts.ReplicaSet == nil || *mongoOpts.ReplicaSet != "rs0" || mongoOpts.Auth == nil || mongoOpts.Auth.AuthSource != "admin" || mongoOpts.ReadPreference == nil {
		t.Fatalf("unexpected MongoDB options: %+v", mongoOpts)
	}
}

func TestMSSQLAndOraclePaginationSQL(t *testing.T) {
	// MSSQL with no explicit ORDER BY must inject fallback ORDER BY and use OFFSET @pN ROWS FETCH NEXT @pM ROWS ONLY
	msSQL, msArgs := BuildPaginatedSelectSQL(mssqlDialect{}, "[id], [name]", "[dbo].[orders]", " WHERE [status] = @p1", "", "[id] ASC", []any{"paid"}, 50, 100)
	if !strings.Contains(msSQL, "ORDER BY [id] ASC OFFSET @p2 ROWS FETCH NEXT @p3 ROWS ONLY") {
		t.Fatalf("unexpected MSSQL pagination SQL: %s", msSQL)
	}
	if len(msArgs) != 3 || msArgs[1] != 100 || msArgs[2] != 50 {
		t.Fatalf("unexpected MSSQL pagination args (offset first, then limit): %+v", msArgs)
	}

	// Oracle offset=0 uses FETCH FIRST :N ROWS ONLY
	oraSQL0, oraArgs0 := BuildPaginatedSelectSQL(oracleDialect{}, `"ID"`, `"HR"."EMP"`, " WHERE \"DEPT\" = :1", "", "", []any{10}, 25, 0)
	if !strings.Contains(oraSQL0, "FETCH FIRST :2 ROWS ONLY") || len(oraArgs0) != 2 || oraArgs0[1] != 25 {
		t.Fatalf("unexpected Oracle offset=0 SQL/args: %s %+v", oraSQL0, oraArgs0)
	}

	// Oracle offset>0 uses OFFSET :2 ROWS FETCH NEXT :3 ROWS ONLY
	oraSQL1, oraArgs1 := BuildPaginatedSelectSQL(oracleDialect{}, `"ID"`, `"HR"."EMP"`, " WHERE \"DEPT\" = :1", "", "", []any{10}, 25, 50)
	if !strings.Contains(oraSQL1, "OFFSET :2 ROWS FETCH NEXT :3 ROWS ONLY") || len(oraArgs1) != 3 || oraArgs1[1] != 50 || oraArgs1[2] != 25 {
		t.Fatalf("unexpected Oracle offset>0 SQL/args: %s %+v", oraSQL1, oraArgs1)
	}

	// Legacy ROWNUM helper
	rnSQL, rnArgs := BuildOracleRownumSQL(oracleDialect{}, `SELECT "ID" FROM "EMP"`, nil, 20, 40)
	if !strings.Contains(rnSQL, "ROWNUM <= :1") || !strings.Contains(rnSQL, "rd_rn > :2") || len(rnArgs) != 2 || rnArgs[0] != 60 || rnArgs[1] != 40 {
		t.Fatalf("unexpected Oracle ROWNUM SQL/args: %s %+v", rnSQL, rnArgs)
	}
}

func TestMongoGuardrailsAndExtJSON(t *testing.T) {
	// Invalid JSON -> DB_MONGO_INVALID_QUERY
	_, err := ParseMongoDoc("{bad json", false)
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_MONGO_INVALID_QUERY" {
		t.Fatalf("expected DB_MONGO_INVALID_QUERY, got %v", err)
	}

	// Aggregate $out / $merge blocked in readOnly mode -> DB_READ_ONLY
	for _, pipe := range []string{`[{"$match":{"ok":true}},{"$out":"archive"}]`, `[{"$merge":{"into":"summary"}}]`} {
		_, err := ParseMongoPipeline(pipe, true)
		if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
			t.Fatalf("expected DB_READ_ONLY for %s, got %v", pipe, err)
		}
	}
	// Normal pipeline allowed in readOnly mode
	stages, err := ParseMongoPipeline(`[{"$match":{"level":"info"}},{"$group":{"_id":"$tag","n":{"$sum":1}}}]`, true)
	if err != nil || len(stages) != 2 {
		t.Fatalf("expected valid 2-stage pipeline, got len=%d err=%v", len(stages), err)
	}

	// Mutate readOnly -> DB_READ_ONLY
	_, _, _, _, err = ValidateMongoMutateGuard(MongoMutateSpec{
		Database:     "db1",
		Collection:   "items",
		Op:           "insertOne",
		DocumentJSON: `{"a":1}`,
	}, true)
	if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY on mutate, got %v", err)
	}

	// Empty filter deleteMany / updateMany without confirmed -> DB_CONFIRM_REQUIRED
	_, _, _, _, err = ValidateMongoMutateGuard(MongoMutateSpec{
		Database:   "db1",
		Collection: "items",
		Op:         "deleteMany",
		FilterJSON: `{}`,
		Confirmed:  false,
	}, false)
	if !errors.As(err, &fault) || fault.Code != "DB_CONFIRM_REQUIRED" {
		t.Fatalf("expected DB_CONFIRM_REQUIRED on empty deleteMany, got %v", err)
	}

	_, _, _, _, err = ValidateMongoMutateGuard(MongoMutateSpec{
		Database:   "db1",
		Collection: "items",
		Op:         "updateMany",
		FilterJSON: ``,
		UpdateJSON: `{"$set":{"archived":true}}`,
		Confirmed:  false,
	}, false)
	if !errors.As(err, &fault) || fault.Code != "DB_CONFIRM_REQUIRED" {
		t.Fatalf("expected DB_CONFIRM_REQUIRED on empty updateMany, got %v", err)
	}

	// Confirmed empty deleteMany passes validation
	flt, _, _, _, err := ValidateMongoMutateGuard(MongoMutateSpec{
		Database:   "db1",
		Collection: "items",
		Op:         "deleteMany",
		FilterJSON: `{}`,
		Confirmed:  true,
	}, false)
	if err != nil || len(flt) != 0 {
		t.Fatalf("expected confirmed deleteMany ok, got flt=%v err=%v", flt, err)
	}
}

func TestPhase2ObjectDesignerDDLAndSQLiteRebuild(t *testing.T) {
	// Test DDL preview across engines: sequences, events, routines, triggers, materialized views, FKs, checks
	start10 := int64(10)
	inc2 := int64(2)
	pgPrev, err := PreviewDDL(postgresDialect{}, DDLChangeSpec{
		Action: "create_sequence",
		Schema: "public",
		Sequence: &SequenceDef{
			Name:        "order_seq",
			StartWith:   &start10,
			IncrementBy: &inc2,
			Cycle:       true,
		},
	})
	if err != nil || !strings.Contains(pgPrev.SQL, `CREATE SEQUENCE "public"."order_seq" INCREMENT BY 2 START WITH 10 CYCLE`) {
		t.Fatalf("unexpected PG sequence DDL: %+v err=%v", pgPrev, err)
	}

	myEv, err := PreviewDDL(mysqlDialect{engine: "mysql"}, DDLChangeSpec{
		Action:   "create_event",
		Database: "app",
		Event: &EventDef{
			Name:     "nightly_cleanup",
			Schedule: "EVERY 1 DAY",
			Status:   "ENABLED",
			Body:     "DELETE FROM temp_logs WHERE created_at < NOW() - INTERVAL 7 DAY",
		},
	})
	if err != nil || !strings.Contains(myEv.SQL, "CREATE EVENT `app`.`nightly_cleanup` ON SCHEDULE EVERY 1 DAY ENABLE DO") {
		t.Fatalf("unexpected MySQL event DDL: %+v err=%v", myEv, err)
	}

	myRt, err := PreviewDDL(mysqlDialect{engine: "mysql"}, DDLChangeSpec{
		Action: "create_function",
		Routine: &RoutineDef{
			Kind:          "function",
			Name:          "add_tax",
			Params:        []RoutineParam{{Name: "amount", Type: "DECIMAL(10,2)"}},
			ReturnType:    "DECIMAL(10,2)",
			Deterministic: true,
			Body:          "RETURN amount * 1.1;",
		},
	})
	if err != nil || !strings.Contains(myRt.SQL, "CREATE FUNCTION `add_tax`(`amount` DECIMAL(10,2)) RETURNS DECIMAL(10,2) DETERMINISTIC") {
		t.Fatalf("unexpected MySQL routine DDL: %+v err=%v", myRt, err)
	}

	pgMV, err := PreviewDDL(postgresDialect{}, DDLChangeSpec{
		Action: "create_materialized_view",
		Schema: "public",
		View: &ViewDef{
			Name:         "mv_sales",
			Materialized: true,
			QuerySQL:     "SELECT region, SUM(amount) FROM orders GROUP BY region",
		},
	})
	if err != nil || !strings.Contains(pgMV.SQL, `CREATE MATERIALIZED VIEW "public"."mv_sales" AS SELECT`) {
		t.Fatalf("unexpected PG materialized view DDL: %+v err=%v", pgMV, err)
	}

	// End-to-end SQLite safe temp-table rebuild preserving existing data!
	dataDir := t.TempDir()
	workDir := t.TempDir()
	dbFile := filepath.Join(workDir, "rebuild.sqlite")
	drv, _ := Get("sqlite")
	conn, err := drv.OpenPinned(context.Background(), ResolvedConfig{
		ConnectionID: "c-rebuild",
		Engine:       "sqlite",
		FilePath:     dbFile,
		DataDir:      dataDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	for _, s := range []string{
		`CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, full_name TEXT NOT NULL, legacy_col TEXT, tier TEXT DEFAULT 'free')`,
		`CREATE INDEX idx_cust_tier ON customers(tier)`,
		`INSERT INTO customers(full_name, legacy_col, tier) VALUES ('Alice', 'old1', 'pro'), ('Bob', 'old2', 'free')`,
	} {
		if _, _, err := conn.Exec(context.Background(), s); err != nil {
			t.Fatal(err)
		}
	}

	before, err := conn.Introspector().InspectObject(context.Background(), "main", "", "table", "customers")
	if err != nil {
		t.Fatal(err)
	}

	defActive := "1"
	after := before
	after.Columns = []ColumnDef{
		{Name: "id", Type: "INTEGER", Nullable: false, PrimaryKey: true, AutoIncrement: true},
		{Name: "display_name", PreviousName: "full_name", Type: "VARCHAR(120)", Nullable: false},
		{Name: "tier", Type: "TEXT", Nullable: false, DefaultValue: strPtr("starter")},
		{Name: "is_active", Type: "INTEGER", Nullable: false, DefaultValue: &defActive},
		// legacy_col dropped!
	}

	preview, err := PreviewDDL(conn.Dialect(), DDLChangeSpec{
		Action:        "alter_table",
		Database:      "main",
		PreviousTable: &before,
		Table:         &after,
	})
	if err != nil {
		t.Fatalf("PreviewDDL rebuild failed: %v", err)
	}
	if !preview.Destructive || !strings.Contains(preview.SQL, "__rd_tmp_customers") || !strings.Contains(preview.SQL, "PRAGMA foreign_keys = OFF") {
		t.Fatalf("expected SQLite temp-table rebuild DDL, got: %+v", preview)
	}

	for _, stmt := range preview.Statements {
		if _, _, err := conn.Exec(context.Background(), stmt); err != nil {
			t.Fatalf("executing rebuild stmt failed (%s): %v", stmt, err)
		}
	}

	// Verify data & schema survived intact!
	rebuilt, err := conn.Introspector().InspectObject(context.Background(), "main", "", "table", "customers")
	if err != nil {
		t.Fatal(err)
	}
	if len(rebuilt.Columns) != 4 || rebuilt.Columns[1].Name != "display_name" || rebuilt.Columns[3].Name != "is_active" {
		t.Fatalf("unexpected rebuilt columns: %+v", rebuilt.Columns)
	}
	browse, err := BrowseTable(context.Background(), conn, DataBrowseSpec{Table: "customers", Sorts: []DataSort{{Column: "id", Direction: "asc"}}}, nil)
	if err != nil || len(browse.Rows) != 2 {
		t.Fatalf("expected 2 preserved rows after SQLite rebuild, got %+v err=%v", browse, err)
	}
	if browse.Rows[0][1] != "Alice" || browse.Rows[1][1] != "Bob" || browse.Rows[0][3] != int64(1) {
		t.Fatalf("unexpected preserved row values: %+v", browse.Rows)
	}
}

func TestSQLiteMaintainObjectAndDependencies(t *testing.T) {
	dataDir := t.TempDir()
	workDir := t.TempDir()
	dbFile := filepath.Join(workDir, "deps.sqlite")
	drv, _ := Get("sqlite")
	conn, err := drv.OpenPinned(context.Background(), ResolvedConfig{
		ConnectionID: "c-deps",
		Engine:       "sqlite",
		FilePath:     dbFile,
		DataDir:      dataDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	for _, s := range []string{
		`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT)`,
		`CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id), total REAL)`,
		`CREATE VIEW v_active_orders AS SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id`,
		`CREATE TRIGGER trg_orders_log AFTER INSERT ON orders BEGIN SELECT 1; END`,
	} {
		if _, _, err := conn.Exec(context.Background(), s); err != nil {
			t.Fatal(err)
		}
	}

	// MaintainObject: analyze, vacuum, reindex, optimize, check
	for _, act := range []string{"analyze", "vacuum", "reindex", "optimize", "check"} {
		res, err := conn.Introspector().MaintainObject(context.Background(), "main", "", "table", "orders", act)
		if err != nil || !res.OK {
			t.Fatalf("MaintainObject(%s) failed: %+v err=%v", act, res, err)
		}
		if act == "check" && len(res.Rows) == 0 {
			t.Fatalf("expected integrity_check rows for check action")
		}
	}
	if _, err := conn.Introspector().MaintainObject(context.Background(), "main", "", "table", "orders", "repair"); err == nil {
		t.Fatal("expected repair unsupported on SQLite")
	}

	// Dependencies on orders: references customers, referencedBy v_active_orders & trg_orders_log
	deps, err := conn.Introspector().Dependencies(context.Background(), "c-deps", "main", "", "table", "orders")
	if err != nil {
		t.Fatal(err)
	}
	if len(deps.References) != 1 || deps.References[0].Name != "customers" || deps.References[0].Relation != "foreign_key" {
		t.Fatalf("expected orders to reference customers, got %+v", deps.References)
	}
	if len(deps.ReferencedBy) < 2 {
		t.Fatalf("expected orders to be referenced by view and trigger, got %+v", deps.ReferencedBy)
	}
}

func TestSQLiteRebuildWithTriggerAndRename(t *testing.T) {
	dataDir := t.TempDir()
	workDir := t.TempDir()
	dbFile := filepath.Join(workDir, "trig_rebuild.sqlite")
	drv, _ := Get("sqlite")
	conn, err := drv.OpenPinned(context.Background(), ResolvedConfig{
		ConnectionID: "c-trig-rebuild",
		Engine:       "sqlite",
		FilePath:     dbFile,
		DataDir:      dataDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	for _, s := range []string{
		`CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT)`,
		`CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, old_col TEXT)`,
		`CREATE TRIGGER trg_accounts_ins AFTER INSERT ON accounts FOR EACH ROW BEGIN INSERT INTO audit(note) VALUES (NEW.name); END`,
		`INSERT INTO accounts(name, old_col) VALUES ('Alice', 'x')`,
	} {
		if _, _, err := conn.Exec(context.Background(), s); err != nil {
			t.Fatal(err)
		}
	}

	before, err := conn.Introspector().InspectObject(context.Background(), "main", "", "table", "accounts")
	if err != nil {
		t.Fatal(err)
	}
	if len(before.Triggers) != 1 || strings.HasPrefix(strings.ToUpper(before.Triggers[0].Statement), "CREATE") {
		t.Fatalf("expected clean normalized trigger body from InspectObject, got: %+v", before.Triggers)
	}

	// Rebuild dropping old_col AND renaming table to accounts_v2
	after := before
	after.Name = "accounts_v2"
	after.Columns = []ColumnDef{
		{Name: "id", Type: "INTEGER", Nullable: false, PrimaryKey: true, AutoIncrement: true},
		{Name: "name", Type: "TEXT", Nullable: false},
	}

	preview, err := PreviewDDL(conn.Dialect(), DDLChangeSpec{
		Action:        "alter_table",
		Database:      "main",
		PreviousTable: &before,
		Table:         &after,
	})
	if err != nil {
		t.Fatalf("PreviewDDL failed: %v", err)
	}
	if strings.Contains(preview.SQL, "FOR EACH ROW CREATE TRIGGER") {
		t.Fatalf("double-wrapped CREATE TRIGGER detected in SQL:\n%s", preview.SQL)
	}

	for _, stmt := range preview.Statements {
		if _, _, err := conn.Exec(context.Background(), stmt); err != nil {
			t.Fatalf("rebuild stmt failed (%s): %v", stmt, err)
		}
	}

	// Inserting into accounts_v2 must fire the recreated trigger and write to audit!
	if _, _, err := conn.Exec(context.Background(), `INSERT INTO accounts_v2(name) VALUES ('Bob')`); err != nil {
		t.Fatal(err)
	}
	br, err := BrowseTable(context.Background(), conn, DataBrowseSpec{Table: "audit", Sorts: []DataSort{{Column: "id", Direction: "asc"}}}, nil)
	if err != nil || len(br.Rows) != 2 || br.Rows[1][1] != "Bob" {
		t.Fatalf("expected recreated trigger to log Bob into audit, got %+v err=%v", br.Rows, err)
	}

	// Even if a caller passes a full CREATE TRIGGER DDL string directly to buildTriggerDDL, it must NOT double-wrap!
	rawTrgPrev, err := PreviewDDL(sqliteDialect{}, DDLChangeSpec{
		Action:     "create_trigger",
		ObjectName: "accounts_v2",
		Trigger: &TriggerDef{
			Name:      "trg_raw",
			Timing:    "AFTER",
			Event:     "INSERT",
			Statement: "CREATE TRIGGER trg_raw AFTER INSERT ON accounts WHEN (NEW.name IS NOT NULL) BEGIN SELECT 1; END;",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Count(strings.ToUpper(rawTrgPrev.SQL), "CREATE TRIGGER") != 1 {
		t.Fatalf("expected single CREATE TRIGGER, got: %s", rawTrgPrev.SQL)
	}

	// PostgreSQL full pg_get_triggerdef normalization check
	pgBody, pgWhen := NormalizeTriggerBody("postgresql", `CREATE TRIGGER trg_u AFTER UPDATE ON public.users FOR EACH ROW WHEN ((old.status IS DISTINCT FROM new.status)) EXECUTE FUNCTION audit_fn()`)
	if pgBody != "EXECUTE FUNCTION audit_fn()" || !strings.Contains(pgWhen, "old.status IS DISTINCT FROM new.status") {
		t.Fatalf("unexpected PG trigger normalize: body=%q when=%q", pgBody, pgWhen)
	}
}

func TestViewEventAndTableTriggerDDLNormalization(t *testing.T) {
	// 1. alter_view with full CREATE VIEW ... AS prefix must strip prefix cleanly
	vPrev, err := PreviewDDL(sqliteDialect{}, DDLChangeSpec{
		Action:     "alter_view",
		ObjectName: "v_users",
		Definition: `CREATE VIEW "v_users" AS SELECT id, name FROM users WHERE active = 1;`,
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToUpper(vPrev.SQL), "AS CREATE VIEW") || !strings.Contains(vPrev.SQL, `CREATE VIEW "v_users" AS SELECT id, name FROM users WHERE active = 1`) {
		t.Fatalf("unexpected alter_view DDL: %s", vPrev.SQL)
	}

	// MySQL DEFINER/ALGORITHM view prefix stripping
	stripped := StripCreateViewPrefix("CREATE OR REPLACE ALGORITHM=UNDEFINED DEFINER=`root`@`localhost` SQL SECURITY DEFINER VIEW `shop`.`v_paid` (`id`, `total`) AS SELECT id, total FROM orders")
	if stripped != "SELECT id, total FROM orders" {
		t.Fatalf("unexpected stripped MySQL view query: %q", stripped)
	}

	// 2. buildEventDDL with leading "DO " must NOT emit "DO DO"
	evPrev, err := PreviewDDL(mysqlDialect{engine: "mysql"}, DDLChangeSpec{
		Action: "create_event",
		Event: &EventDef{
			Name:     "ev_prune",
			Schedule: "EVERY 1 HOUR",
			Body:     "DO BEGIN DELETE FROM sessions WHERE expired = 1; END",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(strings.ToUpper(evPrev.SQL), "DO DO") || !strings.Contains(evPrev.SQL, " DO BEGIN DELETE FROM sessions") {
		t.Fatalf("unexpected event DDL: %s", evPrev.SQL)
	}

	// 3. create_table and alter_table emit trigger DDL
	ctPrev, err := PreviewDDL(mysqlDialect{engine: "mysql"}, DDLChangeSpec{
		Action: "create_table",
		Table: &TableInspect{
			Name:    "items",
			Columns: []ColumnDef{{Name: "id", Type: "INT", PrimaryKey: true}},
			Triggers: []TriggerDef{
				{Name: "trg_items_ins", Timing: "AFTER", Event: "INSERT", Statement: "BEGIN SET @x = 1; END"},
			},
		},
	})
	if err != nil || !strings.Contains(ctPrev.SQL, "CREATE TRIGGER `trg_items_ins`") {
		t.Fatalf("expected create_table to emit trigger DDL, got %+v err=%v", ctPrev, err)
	}

	prevTbl := TableInspect{
		Name:    "items",
		Columns: []ColumnDef{{Name: "id", Type: "INT", PrimaryKey: true}},
		Triggers: []TriggerDef{
			{Name: "trg_old", Timing: "AFTER", Event: "INSERT", Statement: "BEGIN SET @x = 1; END"},
		},
	}
	curTbl := TableInspect{
		Name:    "items",
		Columns: []ColumnDef{{Name: "id", Type: "INT", PrimaryKey: true}},
		Triggers: []TriggerDef{
			{Name: "trg_new", Timing: "BEFORE", Event: "UPDATE", Statement: "BEGIN SET @y = 2; END"},
		},
	}
	atPrev, err := PreviewDDL(mysqlDialect{engine: "mysql"}, DDLChangeSpec{
		Action:        "alter_table",
		PreviousTable: &prevTbl,
		Table:         &curTbl,
	})
	if err != nil || !strings.Contains(atPrev.SQL, "DROP TRIGGER IF EXISTS `trg_old`") || !strings.Contains(atPrev.SQL, "CREATE TRIGGER `trg_new`") {
		t.Fatalf("expected alter_table trigger diff DDL, got %+v err=%v", atPrev, err)
	}
}

func strPtr(s string) *string { return &s }
