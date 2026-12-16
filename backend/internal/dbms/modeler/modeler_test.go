package modeler_test

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/modeler"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func setupModelerEnv(t *testing.T) (*modeler.Service, *state.Store, *syncengine.PlanRegistry, string) {
	t.Helper()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	plans := syncengine.NewPlanRegistry()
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
	return modeler.New(st, resolver, plans), st, plans, workDir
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

func saveSQLiteConn(t *testing.T, st *state.Store, name, path string) state.DbConnection {
	t.Helper()
	saved, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          name,
		Engine:        "sqlite",
		EnvTag:        "dev",
		FilePath:      path,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func TestModelerReverseForwardSyncDictionaryAndConflict(t *testing.T) {
	ctx := context.Background()
	svc, st, plans, workDir := setupModelerEnv(t)

	dbPath := filepath.Join(workDir, "er_source.db")
	execSQLite(t, dbPath,
		`PRAGMA foreign_keys = ON;`,
		`CREATE TABLE customers (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			email VARCHAR(128) NOT NULL UNIQUE,
			full_name VARCHAR(64) NOT NULL
		);`,
		`CREATE TABLE customer_profiles (
			customer_id INTEGER PRIMARY KEY REFERENCES customers(id) ON DELETE CASCADE,
			bio TEXT
		);`,
		`CREATE TABLE orders (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			customer_id INTEGER NOT NULL REFERENCES customers(id) ON DELETE RESTRICT,
			order_no VARCHAR(64) NOT NULL,
			total_amount DECIMAL(12,2) NOT NULL DEFAULT 0
		);`,
		`CREATE UNIQUE INDEX idx_orders_no ON orders(order_no);`,
	)
	conn := saveSQLiteConn(t, st, "ER 源 SQLite", dbPath)

	// 1. Reverse Engineer from live SQLite
	rev, err := svc.ReverseEngineer(ctx, modeler.ReverseEngineerParams{
		ConnectionID: conn.ID,
		Name:         "电商核心模型",
		ModelType:    "physical",
	})
	if err != nil {
		t.Fatalf("ReverseEngineer failed: %v", err)
	}
	if rev.TableCount != 3 || rev.RelationCount != 2 {
		t.Fatalf("expected 3 tables & 2 relations, got tables=%d rels=%d", rev.TableCount, rev.RelationCount)
	}
	if rev.Model.VersionRev != 1 || len(rev.Model.Diagram.Nodes) != 3 {
		t.Fatalf("unexpected model meta/diagram: rev=%d nodes=%d", rev.Model.VersionRev, len(rev.Model.Diagram.Nodes))
	}

	// Verify inferred cardinalities: customer_profiles->customers is 1:1 (PK), orders->customers is N:1
	cardBySource := map[string]string{}
	for _, r := range rev.Model.Schema.Relations {
		cardBySource[r.SourceTable] = r.Cardinality
	}
	if cardBySource["customer_profiles"] != "1:1" {
		t.Fatalf("expected customer_profiles->customers 1:1, got %q", cardBySource["customer_profiles"])
	}
	if cardBySource["orders"] != "N:1" {
		t.Fatalf("expected orders->customers N:1, got %q", cardBySource["orders"])
	}

	// 2. List & Optimistic Concurrency Conflict (DB_MODEL_CONFLICT)
	summaries, err := svc.List(ctx)
	if err != nil || len(summaries) != 1 || summaries[0].TableCount != 3 || summaries[0].RelationCount != 2 {
		t.Fatalf("List mismatch: %+v err=%v", summaries, err)
	}
	rev1 := 1
	updated, err := svc.Save(ctx, modeler.SaveParams{
		Model: modeler.ModelDraft{
			ID:           rev.Model.ID,
			Name:         "电商核心模型 v2",
			ModelType:    "physical",
			TargetEngine: "sqlite",
			Schema:       rev.Model.Schema,
			Diagram:      &rev.Model.Diagram,
		},
		ExpectedVersionRev: &rev1,
	})
	if err != nil || updated.VersionRev != 2 {
		t.Fatalf("Save v2 failed: %+v err=%v", updated, err)
	}
	// Stale versionRev=1 must fail with DB_MODEL_CONFLICT
	_, err = svc.Save(ctx, modeler.SaveParams{
		Model: modeler.ModelDraft{
			ID:           rev.Model.ID,
			Name:         "冲突写入",
			ModelType:    "physical",
			TargetEngine: "sqlite",
			Schema:       rev.Model.Schema,
		},
		ExpectedVersionRev: &rev1,
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_MODEL_CONFLICT" {
		t.Fatalf("expected DB_MODEL_CONFLICT, got %v", err)
	}

	// 3. Forward DDL across dialects (PostgreSQL + MySQL + MSSQL + Oracle) + file output
	ddlFile := filepath.Join(workDir, "forward_pg.sql")
	ddlRes, err := svc.ForwardDDL(ctx, modeler.ForwardDDLParams{
		ModelID:      rev.Model.ID,
		TargetEngine: "postgresql",
		IncludeDrop:  true,
		OutputToken:  ddlFile,
	})
	if err != nil {
		t.Fatalf("ForwardDDL(postgresql) failed: %v", err)
	}
	if ddlRes.BytesWritten == nil || *ddlRes.BytesWritten <= 0 {
		t.Fatalf("expected bytesWritten > 0, got %+v", ddlRes.BytesWritten)
	}
	// Verify Kahn ordering: customers created BEFORE orders; orders dropped BEFORE customers.
	createCustomers := strings.Index(ddlRes.SQL, `CREATE TABLE "customers"`)
	createOrders := strings.Index(ddlRes.SQL, `CREATE TABLE "orders"`)
	dropOrders := strings.Index(ddlRes.SQL, `DROP TABLE IF EXISTS "orders"`)
	dropCustomers := strings.Index(ddlRes.SQL, `DROP TABLE IF EXISTS "customers"`)
	if createCustomers < 0 || createOrders < 0 || createCustomers >= createOrders {
		t.Fatalf("expected CREATE customers before CREATE orders in:\n%s", ddlRes.SQL)
	}
	if dropOrders < 0 || dropCustomers < 0 || dropOrders >= dropCustomers {
		t.Fatalf("expected DROP orders before DROP customers in:\n%s", ddlRes.SQL)
	}
	if !strings.Contains(ddlRes.SQL, "FOREIGN KEY") || !strings.Contains(ddlRes.SQL, "CREATE UNIQUE INDEX") {
		t.Fatalf("expected FK and index in forward DDL:\n%s", ddlRes.SQL)
	}
	for _, eng := range []string{"mysql", "mssql", "oracle", "sqlite"} {
		r, fErr := svc.ForwardDDL(ctx, modeler.ForwardDDLParams{
			ModelID:      rev.Model.ID,
			TargetEngine: eng,
		})
		if fErr != nil || len(r.Statements) == 0 {
			t.Fatalf("ForwardDDL(%s) failed: err=%v stmts=%d", eng, fErr, len(r.Statements))
		}
	}

	// 4. ReverseFromSQL (both inline SQL and fileToken via os.OpenRoot)
	sqlFile := filepath.Join(workDir, "schema_import.sql")
	rawSQL := `
CREATE TABLE orgs (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY COMMENT '组织ID',
  org_name VARCHAR(120) NOT NULL COMMENT '组织名称'
) ENGINE=InnoDB COMMENT='组织表';

CREATE TABLE members (
  id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
  org_id BIGINT NOT NULL,
  username VARCHAR(64) NOT NULL UNIQUE,
  CONSTRAINT fk_members_org FOREIGN KEY (org_id) REFERENCES orgs(id) ON DELETE CASCADE
);

CREATE INDEX idx_members_org ON members(org_id);
`
	if err := os.WriteFile(sqlFile, []byte(rawSQL), 0600); err != nil {
		t.Fatal(err)
	}
	fromFile, err := svc.ReverseFromSQL(ctx, modeler.ReverseFromSQLParams{
		Name:         "SQL 文件导入模型",
		TargetEngine: "mysql",
		FileToken:    sqlFile,
	})
	if err != nil {
		t.Fatalf("ReverseFromSQL(fileToken) failed: %v", err)
	}
	if fromFile.TableCount != 2 || fromFile.RelationCount != 1 {
		t.Fatalf("expected 2 tables & 1 relation from SQL file, got %d/%d", fromFile.TableCount, fromFile.RelationCount)
	}
	if fromFile.Model.Schema.Tables[0].Name != "orgs" {
		t.Fatalf("expected parent table orgs first via topo sort, got %q", fromFile.Model.Schema.Tables[0].Name)
	}

	// 5. Bidirectional SyncPlan: model_to_db (registered in PlanRegistry) & db_to_model (updatedSchema)
	tgtPath := filepath.Join(workDir, "er_target.db")
	execSQLite(t, tgtPath,
		`CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, email VARCHAR(128) NOT NULL);`,
		`CREATE TABLE extra_live_tbl (id INTEGER PRIMARY KEY, tag TEXT);`,
	)
	tgtConn := saveSQLiteConn(t, st, "ER 目标 SQLite", tgtPath)

	m2d, err := svc.SyncPlan(ctx, modeler.SyncPlanParams{
		ModelID:      rev.Model.ID,
		ConnectionID: tgtConn.ID,
		Direction:    "model_to_db",
	})
	if err != nil {
		t.Fatalf("SyncPlan(model_to_db) failed: %v", err)
	}
	if m2d.PlanID == "" || len(m2d.Items) < 2 {
		t.Fatalf("expected planId and diff items for model_to_db, got %+v", m2d)
	}
	if _, ok := plans.Get(m2d.PlanID); !ok {
		t.Fatalf("expected plan %q to be registered in PlanRegistry", m2d.PlanID)
	}

	d2m, err := svc.SyncPlan(ctx, modeler.SyncPlanParams{
		ModelID:      rev.Model.ID,
		ConnectionID: tgtConn.ID,
		Direction:    "db_to_model",
	})
	if err != nil {
		t.Fatalf("SyncPlan(db_to_model) failed: %v", err)
	}
	if d2m.UpdatedSchema == nil {
		t.Fatalf("expected updatedSchema for db_to_model")
	}
	foundExtra := false
	for _, tbl := range d2m.UpdatedSchema.Tables {
		if tbl.Name == "extra_live_tbl" {
			foundExtra = true
		}
	}
	if !foundExtra {
		t.Fatalf("expected extra_live_tbl in updatedSchema, got %+v", d2m.UpdatedSchema.Tables)
	}

	// 6. ExportDictionary: Markdown, zero-CDN HTML, and valid XLSX (PK header + sheets)
	mdPath := filepath.Join(workDir, "dict.md")
	mdRes, err := svc.ExportDictionary(ctx, modeler.ExportDictionaryParams{
		ModelID:     rev.Model.ID,
		Format:      "markdown",
		OutputToken: mdPath,
	})
	if err != nil || mdRes.TableCount != 3 || mdRes.BytesWritten <= 0 {
		t.Fatalf("ExportDictionary(markdown) failed: %+v err=%v", mdRes, err)
	}
	mdBytes, _ := os.ReadFile(mdPath)
	if !strings.Contains(string(mdBytes), "## 表目录") || !strings.Contains(string(mdBytes), "orders") {
		t.Fatalf("unexpected markdown dictionary content")
	}

	htmlPath := filepath.Join(workDir, "dict.html")
	htmlRes, err := svc.ExportDictionary(ctx, modeler.ExportDictionaryParams{
		ModelID:     rev.Model.ID,
		Format:      "html",
		OutputToken: htmlPath,
	})
	if err != nil || htmlRes.BytesWritten <= 0 {
		t.Fatalf("ExportDictionary(html) failed: %+v err=%v", htmlRes, err)
	}
	htmlStr := string(mustReadFile(t, htmlPath))
	if strings.Contains(strings.ToLower(htmlStr), "<script") || strings.Contains(htmlStr, "http://") || strings.Contains(htmlStr, "https://") {
		t.Fatalf("HTML dictionary must be 100%% offline with zero scripts and zero external URLs")
	}

	xlsxPath := filepath.Join(workDir, "dict.xlsx")
	xlsxRes, err := svc.ExportDictionary(ctx, modeler.ExportDictionaryParams{
		ModelID:     rev.Model.ID,
		Format:      "xlsx",
		OutputToken: xlsxPath,
	})
	if err != nil || xlsxRes.BytesWritten <= 0 {
		t.Fatalf("ExportDictionary(xlsx) failed: %+v err=%v", xlsxRes, err)
	}
	xlsxBytes := mustReadFile(t, xlsxPath)
	if len(xlsxBytes) < 4 || !bytes.Equal(xlsxBytes[:4], []byte{'P', 'K', 0x03, 0x04}) {
		t.Fatalf("XLSX file does not start with valid ZIP/PK header")
	}
	xf, err := excelize.OpenFile(xlsxPath)
	if err != nil {
		t.Fatalf("excelize.OpenFile failed: %v", err)
	}
	sheets := xf.GetSheetList()
	_ = xf.Close()
	if len(sheets) < 5 { // 表目录 + 外键关系 + 3 tables
		t.Fatalf("expected >=5 sheets in XLSX dictionary, got %v", sheets)
	}

	// 7. Delete model
	delOK, err := svc.Delete(ctx, rev.Model.ID)
	if err != nil || !delOK {
		t.Fatalf("Delete failed: ok=%v err=%v", delOK, err)
	}
}

func mustReadFile(t *testing.T, p string) []byte {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return b
}
