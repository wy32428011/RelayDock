package driver

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func TestDriverCatalog16Engines(t *testing.T) {
	cat := Catalog()
	if len(cat) != 16 {
		t.Fatalf("expected 16 engines in Catalog(), got %d", len(cat))
	}
	wantEngines := map[string]struct {
		port         int
		supportLevel string
		category     string
	}{
		"mysql":            {3306, "native_pure_go", "relational"},
		"mariadb":          {3306, "native_pure_go", "relational"},
		"postgresql":       {5432, "native_pure_go", "relational"},
		"sqlite":           {0, "native_pure_go", "relational"},
		"mssql":            {1433, "native_pure_go", "relational"},
		"oracle":           {1521, "native_pure_go", "relational"},
		"redis":            {6379, "native_pure_go", "nosql"},
		"mongodb":          {27017, "native_pure_go", "nosql"},
		"tidb":             {4000, "dialect_compatible", "cloud_domestic"},
		"oceanbase_mysql":  {2881, "dialect_compatible", "cloud_domestic"},
		"oceanbase_oracle": {2881, "dialect_compatible", "cloud_domestic"},
		"kingbase":         {54321, "dialect_compatible", "cloud_domestic"},
		"opengauss":        {5432, "dialect_compatible", "cloud_domestic"},
		"clickhouse":       {8123, "native_pure_go", "cloud_domestic"},
		"dm":               {5236, "modeling_only", "cloud_domestic"},
		"elasticsearch":    {9200, "native_pure_go", "search"},
	}

	seen := map[string]bool{}
	for _, desc := range cat {
		if seen[desc.Engine] {
			t.Fatalf("duplicate engine %q in catalog", desc.Engine)
		}
		seen[desc.Engine] = true
		want, ok := wantEngines[desc.Engine]
		if !ok {
			t.Fatalf("unexpected engine %q in catalog", desc.Engine)
		}
		if desc.DefaultPort != want.port || desc.SupportLevel != want.supportLevel || desc.Category != want.category {
			t.Fatalf("engine %s mismatch: got port=%d level=%s cat=%s, want %+v",
				desc.Engine, desc.DefaultPort, desc.SupportLevel, desc.Category, want)
		}
		if desc.WireFamily == "" || desc.Label == "" {
			t.Fatalf("engine %s missing wireFamily or label: %+v", desc.Engine, desc)
		}
		drv, err := Get(desc.Engine)
		if err != nil {
			t.Fatalf("driver.Get(%q) failed: %v", desc.Engine, err)
		}
		if drv.Engine() != desc.Engine {
			t.Fatalf("driver.Get(%q).Engine() = %q", desc.Engine, drv.Engine())
		}
		if DefaultPort(desc.Engine) != want.port {
			t.Fatalf("DefaultPort(%q) = %d, want %d", desc.Engine, DefaultPort(desc.Engine), want.port)
		}
	}
	if len(seen) != len(wantEngines) {
		t.Fatalf("expected %d unique engines, got %d", len(wantEngines), len(seen))
	}
}

func TestOceanBaseUsernameAndDialectAdapters(t *testing.T) {
	if got := FormatOceanBaseUsername("root", "sys", "obcluster"); got != "root@sys#obcluster" {
		t.Fatalf("got %q", got)
	}
	if got := FormatOceanBaseUsername("root", "my_tenant", ""); got != "root@my_tenant" {
		t.Fatalf("got %q", got)
	}
	if got := FormatOceanBaseUsername("root@existing#c1", "other", "c2"); got != "root@existing#c1" {
		t.Fatalf("should not double-qualify, got %q", got)
	}
	if got := FormatOceanBaseUsername("root", "", "c2"); got != "root" {
		t.Fatalf("without tenant should stay unchanged, got %q", got)
	}

	obCfg := adaptOceanBaseMySQLConfig(ResolvedConfig{
		Engine:   "oceanbase_mysql",
		Username: "admin",
		Options: EngineOptions{
			OceanBaseMySQL: &OceanBaseMySQLOptions{
				Tenant:                "prod_t",
				Cluster:               "ob01",
				Charset:               "utf8mb4",
				ConnectTimeoutSeconds: 12,
			},
		},
	})
	if obCfg.Username != "admin@prod_t#ob01" || obCfg.Port != 2881 || obCfg.Engine != "mysql" {
		t.Fatalf("unexpected adapted oceanbase_mysql cfg: %+v", obCfg)
	}
	if obCfg.Options.MySQL == nil || obCfg.Options.MySQL.Charset != "utf8mb4" || obCfg.Options.MySQL.ConnectTimeoutSeconds != 12 {
		t.Fatalf("unexpected adapted mysql options: %+v", obCfg.Options.MySQL)
	}

	kbCfg := adaptKingbaseConfig(ResolvedConfig{
		Engine: "kingbase",
		Options: EngineOptions{
			Kingbase: &KingbaseOptions{Schema: "app", SearchPath: "app,public", ApplicationName: "rd-kb"},
		},
	})
	if kbCfg.Port != 54321 || kbCfg.Engine != "postgresql" || kbCfg.SchemaName != "app" || kbCfg.Options.PostgreSQL.SearchPath != "app,public" {
		t.Fatalf("unexpected adapted kingbase cfg: %+v", kbCfg)
	}

	ogCfg := adaptOpenGaussConfig(ResolvedConfig{
		Engine: "opengauss",
		Options: EngineOptions{
			OpenGauss: &OpenGaussOptions{Schema: "core", ApplicationName: "rd-og"},
		},
	})
	if ogCfg.Port != 5432 || ogCfg.Engine != "postgresql" || ogCfg.SchemaName != "core" {
		t.Fatalf("unexpected adapted opengauss cfg: %+v", ogCfg)
	}
}

func TestDM8ModelingOnlyAndDDL(t *testing.T) {
	drv, err := Get("dm")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := drv.OpenPool(context.Background(), ResolvedConfig{Engine: "dm"}); err == nil {
		t.Fatal("expected DM8 OpenPool to fail")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_ENGINE_UNSUPPORTED" {
			t.Fatalf("expected DB_ENGINE_UNSUPPORTED for DM8 OpenPool, got %v", err)
		}
	}
	if _, err := drv.OpenPinned(context.Background(), ResolvedConfig{Engine: "dm"}); err == nil {
		t.Fatal("expected DM8 OpenPinned to fail")
	}

	// DDL forward generation and SQL formatting must work for DM8
	preview, err := PreviewDDL(drv.Dialect(), DDLChangeSpec{
		Action:      "create_table",
		Schema:      "SYSDBA",
		IfNotExists: true,
		Table: &TableInspect{
			Name:    "ORDERS",
			Comment: "订单主表",
			Columns: []ColumnDef{
				{Name: "ID", Type: "NUMBER(19)", PrimaryKey: true, AutoIncrement: true, Nullable: false, Comment: "主键"},
				{Name: "CODE", Type: "VARCHAR2(64 CHAR)", Nullable: false},
			},
			PrimaryKey: []string{"ID"},
		},
	})
	if err != nil {
		t.Fatalf("DM8 PreviewDDL failed: %v", err)
	}
	if !strings.Contains(preview.SQL, `CREATE TABLE IF NOT EXISTS "SYSDBA"."ORDERS"`) ||
		!strings.Contains(preview.SQL, `IDENTITY(1,1)`) ||
		!strings.Contains(preview.SQL, `COMMENT ON TABLE "SYSDBA"."ORDERS" IS '订单主表'`) {
		t.Fatalf("unexpected DM8 DDL:\n%s", preview.SQL)
	}
	formatted := sqlutil.Format("dm", "select id, code from orders where id > 1 order by id desc;", 2, true)
	if !strings.Contains(formatted, "SELECT") || !strings.Contains(formatted, "ORDER BY") {
		t.Fatalf("unexpected DM8 formatted SQL: %s", formatted)
	}
}

func TestClickHouseDriverEndToEndHTTPTest(t *testing.T) {
	var mu sync.Mutex
	var seenQueries []string
	var lastReadOnlyParam string
	var authUser, authPass string

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != "analyst" || p != "ch-pass-123" {
			w.WriteHeader(http.StatusUnauthorized)
			_, _ = w.Write([]byte("Authentication failed"))
			return
		}
		bodyBytes, _ := io.ReadAll(r.Body)
		sqlText := strings.TrimSpace(string(bodyBytes))
		low := strings.ToLower(sqlText)

		mu.Lock()
		authUser, authPass = u, p
		seenQueries = append(seenQueries, sqlText)
		lastReadOnlyParam = r.URL.Query().Get("readonly")
		mu.Unlock()

		writeCompact := func(meta [][2]string, rows [][]any) {
			type col struct {
				Name string `json:"name"`
				Type string `json:"type"`
			}
			m := make([]col, len(meta))
			for i, pair := range meta {
				m[i] = col{Name: pair[0], Type: pair[1]}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"meta": m,
				"data": rows,
				"rows": len(rows),
			})
		}

		switch {
		case low == "select version()":
			writeCompact([][2]string{{"version()", "String"}}, [][]any{{"24.8.3.59"}})
		case low == "select currentdatabase()":
			writeCompact([][2]string{{"currentDatabase()", "String"}}, [][]any{{r.URL.Query().Get("database")}})
		case strings.Contains(low, "from system.databases"):
			writeCompact(
				[][2]string{{"name", "String"}, {"engine", "String"}, {"comment", "String"}},
				[][]any{{"analytics", "Atomic", "分析库"}, {"default", "Atomic", ""}},
			)
		case strings.Contains(low, "from system.tables") && strings.Contains(low, "limit 1"):
			writeCompact(
				[][2]string{{"engine", "String"}, {"total_rows", "Nullable(UInt64)"}, {"total_bytes", "Nullable(UInt64)"}, {"comment", "String"}, {"create_table_query", "String"}},
				[][]any{{"MergeTree", 2, 1024, "事件日志", "CREATE TABLE analytics.events (id UInt64, msg String) ENGINE = MergeTree ORDER BY id"}},
			)
		case strings.Contains(low, "from system.tables"):
			writeCompact(
				[][2]string{{"name", "String"}, {"database", "String"}, {"engine", "String"}, {"total_rows", "Nullable(UInt64)"}, {"total_bytes", "Nullable(UInt64)"}, {"comment", "String"}},
				[][]any{{"events", "analytics", "MergeTree", 2, 1024, "事件日志"}},
			)
		case strings.Contains(low, "from system.columns") && strings.Contains(low, "and table ="):
			writeCompact(
				[][2]string{{"name", "String"}, {"type", "String"}, {"default_kind", "String"}, {"default_expression", "String"}, {"comment", "String"}, {"is_in_primary_key", "UInt8"}, {"position", "UInt64"}},
				[][]any{
					{"id", "UInt64", "", "", "主键", 1, 1},
					{"msg", "Nullable(String)", "", "", "内容", 0, 2},
				},
			)
		case strings.Contains(low, "from system.columns"):
			writeCompact(
				[][2]string{{"table", "String"}, {"name", "String"}, {"type", "String"}, {"is_in_primary_key", "UInt8"}},
				[][]any{{"events", "id", "UInt64", 1}, {"events", "msg", "Nullable(String)", 0}},
			)
		case strings.HasPrefix(low, "show create table"):
			writeCompact([][2]string{{"statement", "String"}}, [][]any{{"CREATE TABLE analytics.events (id UInt64, msg Nullable(String)) ENGINE = MergeTree ORDER BY id"}})
		case strings.HasPrefix(low, "explain "):
			writeCompact([][2]string{{"explain", "String"}}, [][]any{{"Expression ((Projection + Before ORDER BY))"}, {"  ReadFromMergeTree (analytics.events)"}})
		case strings.HasPrefix(low, "select `id`, `msg` from `analytics`.`events`"):
			// Paginated browse returns 2 rows
			writeCompact(
				[][2]string{{"id", "UInt64"}, {"msg", "Nullable(String)"}},
				[][]any{{101, "alpha"}, {102, "beta"}},
			)
		case strings.HasPrefix(low, "insert into"):
			if r.URL.Query().Get("readonly") == "1" {
				w.WriteHeader(http.StatusForbidden)
				_, _ = w.Write([]byte("Cannot execute query in readonly mode"))
				return
			}
			w.Header().Set("X-ClickHouse-Summary", `{"written_rows":"3"}`)
			w.WriteHeader(http.StatusOK)
		case strings.HasPrefix(low, "optimize table") || strings.HasPrefix(low, "check table"):
			w.WriteHeader(http.StatusOK)
		default:
			writeCompact([][2]string{{"ok", "UInt8"}}, [][]any{{1}})
		}
	}))
	defer srv.Close()

	host, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)

	drv, err := Get("clickhouse")
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()

	// 1. Read-only connection verifies Basic Auth, version, introspection, SHOW CREATE TABLE, EXPLAIN, BrowseTable, and readOnly guard.
	roCfg := ResolvedConfig{
		Engine:       "clickhouse",
		Host:         host,
		Port:         port,
		DatabaseName: "analytics",
		Username:     "analyst",
		Password:     "ch-pass-123",
		ReadOnly:     true,
		Options: EngineOptions{
			ClickHouse: &ClickHouseOptions{HTTPScheme: "http", MaxExecutionTimeSec: 15},
		},
	}
	pinned, err := drv.OpenPinned(ctx, roCfg)
	if err != nil {
		t.Fatalf("ClickHouse OpenPinned failed: %v", err)
	}
	defer pinned.Close()

	if pinned.ServerVersion() != "ClickHouse 24.8.3.59" {
		t.Fatalf("unexpected version: %q", pinned.ServerVersion())
	}

	dbs, total, _, err := pinned.Introspector().ListObjects(ctx, "", "", "database", "", 50, 0)
	if err != nil || total != 2 || dbs[0].Name != "analytics" {
		t.Fatalf("ListObjects(database) failed: dbs=%+v total=%d err=%v", dbs, total, err)
	}
	tbls, _, _, err := pinned.Introspector().ListObjects(ctx, "analytics", "", "table", "", 50, 0)
	if err != nil || len(tbls) != 1 || tbls[0].Name != "events" {
		t.Fatalf("ListObjects(table) failed: tbls=%+v err=%v", tbls, err)
	}
	insp, err := pinned.Introspector().InspectObject(ctx, "analytics", "", "table", "events")
	if err != nil || len(insp.Columns) != 2 || len(insp.PrimaryKey) != 1 || insp.PrimaryKey[0] != "id" || !insp.Columns[1].Nullable {
		t.Fatalf("InspectObject failed: %+v err=%v", insp, err)
	}
	ddl, err := pinned.Introspector().GetDDL(ctx, "analytics", "", "table", "events")
	if err != nil || !strings.Contains(ddl, "CREATE TABLE analytics.events") {
		t.Fatalf("GetDDL failed: ddl=%q err=%v", ddl, err)
	}
	exp, err := pinned.Explain(ctx, "SELECT * FROM analytics.events", false, "plan")
	if err != nil || len(exp.PlanNodes) != 2 || !strings.Contains(exp.Raw, "ReadFromMergeTree") {
		t.Fatalf("Explain failed: %+v err=%v", exp, err)
	}

	// Paginated BrowseTable with filter + limit/offset
	browse, err := BrowseTable(ctx, pinned, DataBrowseSpec{
		Database: "analytics",
		Table:    "events",
		Limit:    10,
		Offset:   0,
	}, nil)
	if err != nil || len(browse.Rows) != 2 || browse.Rows[0][1] != "alpha" {
		t.Fatalf("BrowseTable failed: %+v err=%v", browse, err)
	}

	// Read-only write interception
	if _, _, err := pinned.Exec(ctx, "INSERT INTO analytics.events VALUES (1, 'x')"); err == nil {
		t.Fatal("expected DB_READ_ONLY in readonly mode")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
			t.Fatalf("expected DB_READ_ONLY, got %v", err)
		}
	}
	if _, err := pinned.Query(ctx, "DROP TABLE analytics.events"); err == nil {
		t.Fatal("expected DB_READ_ONLY for DROP TABLE via Query in readonly mode")
	}

	// 2. Writable connection executes INSERT and reads X-ClickHouse-Summary written_rows
	rwCfg := roCfg
	rwCfg.ReadOnly = false
	rwPinned, err := drv.OpenPinned(ctx, rwCfg)
	if err != nil {
		t.Fatalf("ClickHouse writable OpenPinned failed: %v", err)
	}
	defer rwPinned.Close()
	written, _, err := rwPinned.Exec(ctx, "INSERT INTO analytics.events VALUES (?, ?)", 103, "gamma")
	if err != nil || written != 3 {
		t.Fatalf("writable Exec failed: written=%d err=%v", written, err)
	}

	// 3. Bad password returns DB_AUTH_FAILED
	badCfg := roCfg
	badCfg.Password = "wrong-pass"
	if _, err := drv.OpenPool(ctx, badCfg); err == nil {
		t.Fatal("expected auth failure")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_AUTH_FAILED" {
			t.Fatalf("expected DB_AUTH_FAILED, got %v", err)
		}
	}

	mu.Lock()
	if authUser != "analyst" || authPass != "ch-pass-123" || len(seenQueries) < 7 {
		t.Fatalf("unexpected server observations: user=%s queries=%d ro=%s", authUser, len(seenQueries), lastReadOnlyParam)
	}
	mu.Unlock()
}
