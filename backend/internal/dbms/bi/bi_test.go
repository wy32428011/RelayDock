package bi_test

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/bi"
	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func setupBIEnv(t *testing.T) (*bi.Service, *state.Store, string) {
	t.Helper()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	resolver := func(ctx context.Context, connID, dbOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error) {
		c, err := st.GetDbConnection(ctx, connID)
		if err != nil {
			return driver.ResolvedConfig{}, err
		}
		return driver.ResolvedConfig{
			ConnectionID:   c.ID,
			ConnectionName: c.Name,
			Engine:         c.Engine,
			EnvTag:         c.EnvTag,
			ReadOnly:       c.ReadOnly || forceReadOnly,
			FilePath:       c.FilePath,
			DatabaseName:   dbOverride,
			SchemaName:     schemaOverride,
			DataDir:        dataDir,
		}, nil
	}
	return bi.New(st, resolver), st, workDir
}

func TestBIReadOnlyGuardForbiddenQueries(t *testing.T) {
	forbidden := []string{
		"INSERT INTO sales (region, amount) VALUES ('East', 100)",
		"UPDATE sales SET amount = 0 WHERE id = 1",
		"DELETE FROM sales WHERE id = 1",
		"DROP TABLE sales",
		"ALTER TABLE sales ADD COLUMN extra TEXT",
		"CREATE TABLE hack (id INT)",
		"TRUNCATE TABLE sales",
		"GRANT ALL ON sales TO public",
		"CALL proc_mut()",
		"SELECT * FROM sales; DROP TABLE sales",
		"WITH d AS (DELETE FROM sales RETURNING *) SELECT * FROM d",
		"SELECT * INTO sales_copy FROM sales",
		"SELECT * FROM sales FOR UPDATE",
		"PRAGMA user_version = 99",
		"EXPLAIN ANALYZE SELECT * FROM sales",
	}
	for _, q := range forbidden {
		_, err := bi.ValidateReadOnlySQL("postgresql", q)
		var f *rpc.Fault
		if !errors.As(err, &f) || f.Code != "DB_BI_QUERY_FORBIDDEN" {
			t.Errorf("expected DB_BI_QUERY_FORBIDDEN for %q, got %v", q, err)
		}
	}

	allowed := []string{
		"SELECT region, SUM(amount) FROM sales GROUP BY region",
		"WITH top AS (SELECT * FROM sales WHERE amount > 10) SELECT * FROM top",
		"EXPLAIN SELECT * FROM sales",
		"PRAGMA table_info('sales')",
		"SHOW TABLES",
	}
	for _, q := range allowed {
		if _, err := bi.ValidateReadOnlySQL("sqlite", q); err != nil {
			t.Errorf("expected read-only query %q to be allowed, got %v", q, err)
		}
	}
}

func TestBIWorkspacesQueriesLocalFileAggregationsAndOfflineReport(t *testing.T) {
	ctx := context.Background()
	svc, st, workDir := setupBIEnv(t)

	dbPath := filepath.Join(workDir, "bi_sales.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{
		`CREATE TABLE sales (id INTEGER PRIMARY KEY, region TEXT NOT NULL, status TEXT NOT NULL, amount REAL NOT NULL, note TEXT);`,
		`INSERT INTO sales (id, region, status, amount, note) VALUES
			(1, '华东', 'paid', 100.0, '首单'),
			(2, '华东', 'paid', 200.0, NULL),
			(3, '华东', 'cancelled', 50.0, '退款'),
			(4, '华南', 'paid', 300.0, 'VIP'),
			(5, '华北', 'pending', 150.0, NULL);`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	_ = db.Close()

	conn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "BI SQLite",
		Engine:        "sqlite",
		EnvTag:        "dev",
		FilePath:      dbPath,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Workspace / Datasource / Dashboard CRUD
	ws, err := svc.SaveWorkspace(ctx, bi.WorkspaceDraft{Name: "运营分析空间", Description: "营收与转化分析"})
	if err != nil {
		t.Fatal(err)
	}
	ds, err := svc.SaveDatasource(ctx, bi.DatasourceDraft{
		WorkspaceID:  ws.ID,
		Name:         "订单销售数据源",
		SourceType:   "db_query",
		ConnectionID: conn.ID,
		QuerySpec:    &bi.QuerySpec{SQL: "SELECT id, region, status, amount, note FROM sales"},
	})
	if err != nil {
		t.Fatal(err)
	}
	dash, err := svc.SaveDashboard(ctx, bi.DashboardDraft{
		WorkspaceID: ws.ID,
		Name:        "区域营收看板",
		Layout: &bi.DashboardLayout{
			Columns:   12,
			RowHeight: 80,
			Items:     []bi.LayoutItem{{ChartID: "c1", X: 0, Y: 0, W: 6, H: 4}},
		},
		Charts: []bi.ChartConfig{{ID: "c1", Title: "区域营收", ChartType: "bar", DatasourceID: ds.ID}},
	})
	if err != nil {
		t.Fatal(err)
	}
	fetchedDash, err := svc.GetDashboard(ctx, dash.ID)
	if err != nil || fetchedDash.Layout.Columns != 12 || len(fetchedDash.Layout.Items) != 1 {
		t.Fatalf("unexpected dashboard layout: %+v err=%v", fetchedDash, err)
	}
	wsList, err := svc.ListWorkspaces(ctx)
	if err != nil || len(wsList) != 1 || wsList[0].DatasourceCount != 1 || wsList[0].DashboardCount != 1 {
		t.Fatalf("unexpected workspace counts: %+v err=%v", wsList, err)
	}

	// 2. db_query with filters + groupBy + all aggregations
	qRes, err := svc.QueryDatasource(ctx, bi.DatasourceQueryParams{
		DatasourceID: ds.ID,
		SourceType:   "db_query",
		Filters: []bi.Filter{
			{Field: "status", Operator: "neq", Value: "cancelled"},
			{Field: "amount", Operator: ">=", Value: 100},
		},
		GroupBy: []string{"region"},
		Aggregations: []bi.Aggregation{
			{Field: "id", Op: "count", Alias: "cnt"},
			{Field: "status", Op: "count_distinct", Alias: "uniq_status"},
			{Field: "amount", Op: "sum", Alias: "sum_amt"},
			{Field: "amount", Op: "avg", Alias: "avg_amt"},
			{Field: "amount", Op: "min", Alias: "min_amt"},
			{Field: "amount", Op: "max", Alias: "max_amt"},
		},
	})
	if err != nil {
		t.Fatalf("QueryDatasource(db_query) failed: %v", err)
	}
	if len(qRes.Rows) != 3 {
		t.Fatalf("expected 3 grouped regions, got %d: %+v", len(qRes.Rows), qRes.Rows)
	}
	// Verify 华东 row: ids 1(100), 2(200) -> cnt=2, uniq=1, sum=300, avg=150, min=100, max=200
	foundEast := false
	for _, r := range qRes.Rows {
		if r[0] == "华东" {
			foundEast = true
			if r[1] != int64(2) || r[2] != int64(1) || r[3] != float64(300) || r[4] != float64(150) {
				t.Fatalf("unexpected 华东 aggregation row: %+v", r)
			}
		}
	}
	if !foundEast {
		t.Fatalf("missing 华东 group in %+v", qRes.Rows)
	}

	// 3. db_query write statement blocked with DB_BI_QUERY_FORBIDDEN
	_, err = svc.QueryDatasource(ctx, bi.DatasourceQueryParams{
		ConnectionID: conn.ID,
		SourceType:   "db_query",
		SQL:          "DELETE FROM sales",
	})
	var f *rpc.Fault
	if !errors.As(err, &f) || f.Code != "DB_BI_QUERY_FORBIDDEN" {
		t.Fatalf("expected DB_BI_QUERY_FORBIDDEN, got %v", err)
	}

	// 4. db_table parameterized query with filters + truncation check
	tblRes, err := svc.QueryDatasource(ctx, bi.DatasourceQueryParams{
		ConnectionID: conn.ID,
		SourceType:   "db_table",
		Table:        "sales",
		Filters: []bi.Filter{
			{Field: "status", Operator: "in", Values: []any{"paid", "pending"}},
			{Field: "note", Operator: "is_not_null"},
		},
		Limit: 1,
	})
	if err != nil {
		t.Fatalf("QueryDatasource(db_table) failed: %v", err)
	}
	if len(tblRes.Rows) != 1 || !tblRes.Truncated {
		t.Fatalf("expected 1 row with truncated=true, got len=%d truncated=%v", len(tblRes.Rows), tblRes.Truncated)
	}

	// 5. local_file CSV query via ioengine with filters & groupBy
	csvPath := filepath.Join(workDir, "metrics.csv")
	csvContent := "channel,city,orders,revenue\nWeb,Shanghai,12,2400.5\nApp,Shanghai,8,1600.5\nWeb,Beijing,5,1000\n"
	if err := os.WriteFile(csvPath, []byte(csvContent), 0600); err != nil {
		t.Fatal(err)
	}
	csvRes, err := svc.QueryDatasource(ctx, bi.DatasourceQueryParams{
		SourceType: "local_file",
		FileToken:  csvPath,
		Filters:    []bi.Filter{{Field: "city", Operator: "contains", Value: "shang"}},
		GroupBy:    []string{"city"},
		Aggregations: []bi.Aggregation{
			{Field: "revenue", Op: "sum", Alias: "total_rev"},
			{Field: "orders", Op: "sum", Alias: "total_orders"},
		},
	})
	if err != nil {
		t.Fatalf("QueryDatasource(local_file CSV) failed: %v", err)
	}
	if len(csvRes.Rows) != 1 || csvRes.Rows[0][0] != "Shanghai" || csvRes.Rows[0][1] != float64(4001) || csvRes.Rows[0][2] != float64(20) {
		t.Fatalf("unexpected CSV aggregation result: %+v", csvRes.Rows)
	}

	// Verify response frame stays < 1.5 MiB
	encoded, _ := json.Marshal(csvRes)
	if len(encoded) >= 1536*1024 {
		t.Fatalf("response exceeded 1.5 MiB: %d", len(encoded))
	}

	// 6. ExportReport: offline HTML with valid PNG data URL + safe inline SVG, zero CDN, zero <script>
	validPNG := append([]byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}, []byte("fake-png-ihdr-chunk")...)
	pngDataURL := "data:image/png;base64," + base64.StdEncoding.EncodeToString(validPNG)
	safeSVG := `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect x="10" y="10" width="80" height="40" fill="#2563eb"/></svg>`

	reportPath := filepath.Join(workDir, "bi_report.html")
	written, err := svc.ExportReport(ctx, bi.ExportReportParams{
		DashboardID: dash.ID,
		Title:       "Q4 离线经营报告",
		Format:      "html",
		OutputToken: reportPath,
		Sections: []bi.ReportSection{
			{Title: "总营收", KpiValue: "¥750.00", KpiDelta: "+18.5%"},
			{Title: "趋势图", SvgMarkup: safeSVG},
			{Title: "快照图", ImageDataURL: pngDataURL, Columns: []string{"区域", "金额"}, Rows: [][]any{{"华东", 300}, {"华南", 300}}},
		},
	})
	if err != nil || written <= 0 {
		t.Fatalf("ExportReport failed: bytes=%d err=%v", written, err)
	}
	reportHTML, err := os.ReadFile(reportPath)
	if err != nil {
		t.Fatal(err)
	}
	htmlStr := string(reportHTML)
	if strings.Contains(strings.ToLower(htmlStr), "<script") {
		t.Fatalf("offline BI report MUST NOT contain <script>")
	}
	// Strip standard W3C SVG xmlns before checking zero external URLs
	noXmlns := strings.ReplaceAll(htmlStr, "http://www.w3.org/2000/svg", "")
	if strings.Contains(noXmlns, "http://") || strings.Contains(noXmlns, "https://") {
		t.Fatalf("offline BI report MUST NOT reference any external CDN/URLs")
	}

	// Reject malicious SVG with <script> or external CDN URL
	_, err = svc.ExportReport(ctx, bi.ExportReportParams{
		Title:       "XSS Test",
		Format:      "html",
		OutputToken: filepath.Join(workDir, "bad_report.html"),
		Sections: []bi.ReportSection{
			{Title: "Bad", SvgMarkup: `<svg><script>alert(1)</script></svg>`},
		},
	})
	if err == nil {
		t.Fatalf("expected ExportReport to reject SVG containing <script>")
	}
}

func TestBICalcFieldNullifAndProfitRateTemplate(t *testing.T) {
	// 1. Direct expression evaluation: exact built-in frontend template for profit_rate.
	expr, err := bi.CompileCalcExpr("round((revenue - cost) / nullif(revenue, 0) * 100, 2)")
	if err != nil {
		t.Fatalf("CompileCalcExpr(profit_rate) failed: %v", err)
	}
	colIdx := map[string]int{"revenue": 0, "cost": 1}

	if got := expr.Eval([]any{300.0, 100.0}, colIdx); got != float64(66.67) {
		t.Fatalf("expected profit_rate=66.67 for revenue=300 cost=100, got %#v", got)
	}
	if got := expr.Eval([]any{200.0, 50.0}, colIdx); got != float64(75) {
		t.Fatalf("expected profit_rate=75 for revenue=200 cost=50, got %#v", got)
	}
	if got := expr.Eval([]any{0.0, 50.0}, colIdx); got != nil {
		t.Fatalf("expected profit_rate=nil when revenue==0, got %#v", got)
	}
	if got := expr.Eval([]any{int64(0), int64(20)}, colIdx); got != nil {
		t.Fatalf("expected profit_rate=nil when int64 revenue==0, got %#v", got)
	}

	// 2. String and null semantics of nullif(a, b).
	strExpr, err := bi.CompileCalcExpr("nullif(tag, 'N/A')")
	if err != nil {
		t.Fatalf("CompileCalcExpr(nullif string) failed: %v", err)
	}
	strCols := map[string]int{"tag": 0}
	if got := strExpr.Eval([]any{"N/A"}, strCols); got != nil {
		t.Fatalf("expected nullif('N/A', 'N/A') == nil, got %#v", got)
	}
	if got := strExpr.Eval([]any{"VIP"}, strCols); got != "VIP" {
		t.Fatalf("expected nullif('VIP', 'N/A') == 'VIP', got %#v", got)
	}
	if got := strExpr.Eval([]any{nil}, strCols); got != nil {
		t.Fatalf("expected nullif(nil, 'N/A') == nil, got %#v", got)
	}
	nullBExpr, err := bi.CompileCalcExpr("nullif(revenue, null)")
	if err != nil {
		t.Fatalf("CompileCalcExpr(nullif null) failed: %v", err)
	}
	if got := nullBExpr.Eval([]any{123.0, 0.0}, colIdx); got != float64(123) {
		t.Fatalf("expected nullif(123, null) == 123, got %#v", got)
	}

	// 3. Arity enforcement (must be exactly 2 arguments).
	for _, bad := range []string{"nullif(revenue)", "nullif(revenue, 0, 1)", "nullif()"} {
		_, cErr := bi.CompileCalcExpr(bad)
		var f *rpc.Fault
		if !errors.As(cErr, &f) || f.Code != "BAD_PARAMS" {
			t.Fatalf("expected BAD_PARAMS for %q, got %v", bad, cErr)
		}
	}

	// 4. End-to-end QueryDatasource against real SQLite with positive-revenue and zero-revenue rows.
	ctx := context.Background()
	svc, st, workDir := setupBIEnv(t)
	dbPath := filepath.Join(workDir, "bi_nullif.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	for _, stmt := range []string{
		`CREATE TABLE pnl (id INTEGER PRIMARY KEY, dept TEXT NOT NULL, revenue REAL NOT NULL, cost REAL NOT NULL);`,
		`INSERT INTO pnl (id, dept, revenue, cost) VALUES (1, 'A', 300.0, 100.0), (2, 'B', 0.0, 40.0), (3, 'C', 200.0, 50.0);`,
	} {
		if _, err := db.Exec(stmt); err != nil {
			t.Fatal(err)
		}
	}
	_ = db.Close()

	conn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "BI Nullif SQLite",
		Engine:        "sqlite",
		EnvTag:        "dev",
		FilePath:      dbPath,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	res, err := svc.QueryDatasource(ctx, bi.DatasourceQueryParams{
		ConnectionID: conn.ID,
		SourceType:   "db_query",
		SQL:          "SELECT dept, revenue, cost FROM pnl ORDER BY id",
		CalculatedFields: []bi.Field{
			{
				Name:       "profit_rate",
				DataType:   "decimal",
				Role:       "measure",
				Expression: "round((revenue - cost) / nullif(revenue, 0) * 100, 2)",
			},
		},
	})
	if err != nil {
		t.Fatalf("QueryDatasource with profit_rate nullif template failed: %v", err)
	}
	if len(res.Rows) != 3 || len(res.Columns) != 4 || res.Columns[3].Name != "profit_rate" {
		t.Fatalf("unexpected columns/rows: cols=%+v rows=%+v", res.Columns, res.Rows)
	}
	if res.Rows[0][3] != float64(66.67) {
		t.Fatalf("dept A expected profit_rate=66.67, got %#v", res.Rows[0][3])
	}
	if res.Rows[1][3] != nil {
		t.Fatalf("dept B (revenue=0) expected profit_rate=nil, got %#v", res.Rows[1][3])
	}
	if res.Rows[2][3] != float64(75) {
		t.Fatalf("dept C expected profit_rate=75, got %#v", res.Rows[2][3])
	}
}

