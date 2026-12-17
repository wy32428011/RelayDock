package dbms

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/admin"
	"remoteinstaller.local/core/internal/dbms/bi"
	"remoteinstaller.local/core/internal/dbms/modeler"
	"remoteinstaller.local/core/internal/dbms/monitor"
	"remoteinstaller.local/core/internal/dbms/workspace"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func mustUnmarshal(t *testing.T, v any, dst any) {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatalf("marshal failed: %v", err)
	}
	if err := json.Unmarshal(raw, dst); err != nil {
		t.Fatalf("unmarshal %s failed: %v", string(raw), err)
	}
}

func TestAll167DbMethodsAnd4SecurityLockMethodsDispatched(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)
	all167 := []string{
		// Phase 1 (59)
		"db.group.list", "db.group.save", "db.group.delete",
		"db.connection.list", "db.connection.probe", "db.connection.save", "db.connection.delete",
		"db.connection.parseUri", "db.connection.fromHostApp", "db.connection.discoverHost",
		"db.session.open", "db.session.close", "db.session.list", "db.session.useDatabase",
		"db.session.txBegin", "db.session.txCommit", "db.session.txRollback", "db.session.txSavepoint",
		"db.meta.listObjects", "db.meta.inspectObject", "db.meta.getDDL", "db.meta.previewDDL",
		"db.meta.applyDDL", "db.meta.dropObject", "db.meta.renameObject", "db.meta.truncateTable",
		"db.meta.completionIndex",
		"db.query.execute", "db.query.fetchMore", "db.query.closeCursor", "db.query.readCell",
		"db.query.cancel", "db.query.format", "db.query.explain",
		"db.query.history.list", "db.query.history.delete",
		"db.query.saved.list", "db.query.saved.save", "db.query.saved.delete",
		"db.query.snippet.list", "db.query.snippet.save", "db.query.snippet.delete",
		"db.favorites.list", "db.favorites.save", "db.favorites.delete",
		"db.data.browse", "db.data.lookupFk", "db.data.applyChanges",
		"db.redis.scanKeys", "db.redis.getKey", "db.redis.mutateKey", "db.redis.execCommand", "db.redis.info",
		"db.job.validate", "db.job.start", "db.job.list", "db.job.get", "db.job.cancel", "db.job.clearLogs",
		// Phase 2 (21)
		"db.meta.maintainObject", "db.meta.dependencies",
		"db.import.inspectFile",
		"db.profile.list", "db.profile.save", "db.profile.delete",
		"db.backup.list", "db.backup.delete",
		"db.mongo.find", "db.mongo.aggregate", "db.mongo.mutate", "db.mongo.indexes", "db.mongo.validation",
		"db.mongo.gridfs.list", "db.mongo.gridfs.upload", "db.mongo.gridfs.download", "db.mongo.gridfs.delete",
		"db.redis.pubsub.subscribe", "db.redis.pubsub.unsubscribe", "db.redis.pubsub.publish",
		"db.sqlite.remoteSync",
		// Phase 3 (17)
		"db.diff.schemaPlan", "db.diff.dataPlan", "db.diff.cancel",
		"db.datagen.preview",
		"db.monitor.subscribe", "db.monitor.unsubscribe", "db.monitor.processList",
		"db.monitor.killProcess", "db.monitor.variables", "db.monitor.locks",
		"db.admin.listUsers", "db.admin.listRoles", "db.admin.inspectGrants",
		"db.admin.previewGrantDDL", "db.admin.applyGrantDDL",
		"db.search.start", "db.search.cancel",
		// Phase 4 (32)
		"db.model.list", "db.model.get", "db.model.save", "db.model.delete",
		"db.model.reverseEngineer", "db.model.reverseFromSql", "db.model.forwardDDL",
		"db.model.syncPlan", "db.model.exportDictionary",
		"db.bi.workspace.list", "db.bi.workspace.save", "db.bi.workspace.delete",
		"db.bi.datasource.list", "db.bi.datasource.save", "db.bi.datasource.delete", "db.bi.datasource.query",
		"db.bi.dashboard.list", "db.bi.dashboard.get", "db.bi.dashboard.save", "db.bi.dashboard.delete",
		"db.bi.exportReport",
		"db.automation.batch.list", "db.automation.batch.save", "db.automation.batch.delete", "db.automation.batch.runNow",
		"db.automation.schedule.list", "db.automation.schedule.save", "db.automation.schedule.delete",
		"db.automation.schedule.toggle", "db.automation.schedule.runs",
		"db.automation.remoteDeployPreview", "db.automation.remoteDeployApply",
		// Phase 5 (14)
		"db.workspace.exportEncrypted", "db.workspace.importPreview", "db.workspace.importApply",
		"db.workspace.importNcxPreview", "db.workspace.importNcxApply",
		"db.workspace.syncConfig.get", "db.workspace.syncConfig.save", "db.workspace.syncRun",
		"db.es.clusterHealth", "db.es.listIndices", "db.es.getMapping", "db.es.search", "db.es.request",
		"db.driver.catalog",
		// Wave R1 (5)
		"db.query.lint", "db.query.profile", "db.console.exec",
		"db.monitor.slowQueries", "db.connection.presets",
		// Wave R2 (9)
		"db.routine.execute",
		"db.mongo.createCollection", "db.mongo.diff", "db.mongo.transfer", "db.mongo.backup", "db.mongo.restore",
		"db.redis.memoryAnalyze", "db.redis.snapshot", "db.redis.keySync",
		// Wave R3 (3)
		"db.diff.dataRows", "db.backup.prune", "db.doc.generate",
		// Wave R4 (7)
		"db.model.validate", "db.model.convert",
		"db.monitor.setVariable", "db.monitor.alertRule.list", "db.monitor.alertRule.save", "db.monitor.alertRule.delete",
		"db.workspace.exportNcx",
		// Backup inspect (1)
		"db.backup.inspectFile",
	}
	if len(all167) != 168 {
		t.Fatalf("expected 168 db.* methods, got %d", len(all167))
	}
	seen := make(map[string]bool, len(all167))
	for _, m := range all167 {
		if seen[m] {
			t.Fatalf("duplicate method %q", m)
		}
		seen[m] = true
		_, err := svc.Handle(context.Background(), m, json.RawMessage(`{}`))
		var fault *rpc.Fault
		if errors.As(err, &fault) && fault.Code == "UNKNOWN_METHOD" {
			t.Fatalf("method %q returned UNKNOWN_METHOD", m)
		}
	}

	secMethods := []string{
		"security.lock.status",
		"security.lock.configure",
		"security.lock.lock",
		"security.lock.unlock",
	}
	for _, m := range secMethods {
		_, err := svc.HandleSecurityLock(context.Background(), m, json.RawMessage(`{}`))
		var fault *rpc.Fault
		if errors.As(err, &fault) && fault.Code == "UNKNOWN_METHOD" {
			t.Fatalf("security method %q returned UNKNOWN_METHOD", m)
		}
	}
}

func TestWaveR4ModelValidateConvertAndLayerPersistence(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)

	// 1. Validate empty model -> MODEL_EMPTY error.
	emptyResAny, err := callRPC(t, svc, "db.model.validate", map[string]any{
		"model": map[string]any{
			"name":      "空模型",
			"modelType": "physical",
			"schema":    map[string]any{"tables": []any{}, "relations": []any{}},
		},
		"targetEngine": "mysql",
	})
	if err != nil {
		t.Fatalf("db.model.validate empty failed: %v", err)
	}
	var emptyRes modeler.ValidateResult
	mustUnmarshal(t, emptyResAny, &emptyRes)
	if emptyRes.Valid || emptyRes.ErrorCount == 0 || emptyRes.Issues[0].Code != "MODEL_EMPTY" {
		t.Fatalf("expected MODEL_EMPTY error, got %+v", emptyRes)
	}

	// 2. Validate rich broken model covering duplicate table/column, no columns, no PK,
	// empty col type, reserved keyword, invalid ident, missing FK table/column, type mismatch,
	// self-referencing non-null orphan, and unsplit N:M hint.
	brokenDraft := modeler.ModelDraft{
		Name:         "诊断测试模型",
		ModelType:    "physical",
		TargetEngine: "mysql",
		Schema: modeler.ErSchema{
			Tables: []modeler.ErTable{
				{
					ID:    "tbl-1",
					Name:  "select", // reserved keyword
					Shape: "rounded",
					Columns: []modeler.ErColumn{
						{Name: "id", Type: "BIGINT", CanonicalType: "int", PrimaryKey: true, Nullable: false},
						{Name: "id", Type: "BIGINT", CanonicalType: "int", Nullable: false}, // duplicate col
						{Name: "bad col", Type: "", Nullable: true},                         // invalid ident + empty type
					},
				},
				{
					ID:      "tbl-dup",
					Name:    "SELECT", // duplicate table (case-insensitive)
					Columns: []modeler.ErColumn{}, // no columns
				},
				{
					ID:   "tbl-logs",
					Name: "audit_logs", // missing PK warning
					Columns: []modeler.ErColumn{
						{Name: "user_ref", Type: "VARCHAR(64)", CanonicalType: "string", Nullable: false},
						{Name: "parent_ref", Type: "VARCHAR(64)", CanonicalType: "string", Nullable: false},
					},
				},
				{
					ID:   "tbl-users",
					Name: "users",
					Columns: []modeler.ErColumn{
						{Name: "id", Type: "BIGINT", CanonicalType: "int", PrimaryKey: true, Nullable: false},
					},
				},
			},
			Relations: []modeler.ErRelation{
				{
					ID:            "rel-bad-type",
					SourceTable:   "audit_logs",
					SourceColumns: []string{"user_ref"},
					TargetTable:   "users",
					TargetColumns: []string{"id"}, // string vs int incompatible
					Cardinality:   "N:1",
				},
				{
					ID:            "rel-missing-tbl",
					SourceTable:   "ghost_src",
					SourceColumns: []string{"a"},
					TargetTable:   "ghost_tgt",
					TargetColumns: []string{"b"},
					Cardinality:   "N:1",
				},
				{
					ID:            "rel-self-orphan",
					SourceTable:   "audit_logs",
					SourceColumns: []string{"parent_ref"},
					TargetTable:   "audit_logs",
					TargetColumns: []string{"user_ref"},
					Cardinality:   "N:1",
				},
				{
					ID:          "rel-m2m",
					SourceTable: "users",
					TargetTable: "audit_logs",
					Cardinality: "N:M",
				},
			},
		},
	}

	valResAny, err := callRPC(t, svc, "db.model.validate", map[string]any{
		"model":        brokenDraft,
		"targetEngine": "mysql",
	})
	if err != nil {
		t.Fatalf("db.model.validate broken failed: %v", err)
	}
	var valRes modeler.ValidateResult
	mustUnmarshal(t, valResAny, &valRes)
	if valRes.Valid || valRes.ErrorCount == 0 || valRes.WarningCount == 0 {
		t.Fatalf("expected validation errors and warnings, got %+v", valRes)
	}
	codes := map[string]bool{}
	for _, iss := range valRes.Issues {
		codes[iss.Code] = true
	}
	for _, wantCode := range []string{
		"MODEL_DUPLICATE_TABLE",
		"MODEL_TABLE_NO_COLUMNS",
		"MODEL_DUPLICATE_COLUMN",
		"MODEL_EMPTY_COLUMN_TYPE",
		"MODEL_MISSING_PK",
		"MODEL_RESERVED_KEYWORD",
		"MODEL_INVALID_IDENTIFIER",
		"MODEL_FK_TYPE_INCOMPATIBLE",
		"MODEL_FK_SOURCE_TABLE_MISSING",
		"MODEL_FK_TARGET_TABLE_MISSING",
		"MODEL_SELF_REF_ORPHAN",
		"MODEL_MANY_TO_MANY_UNSPLIT",
	} {
		if !codes[wantCode] {
			t.Fatalf("expected issue code %s in %+v", wantCode, valRes.Issues)
		}
	}

	// 3. Save a conceptual model with Shape + Layer Note (BorderColor, Collapsed) and verify lossless round-trip!
	conceptualDraft := modeler.ModelDraft{
		Name:      "电商概念模型",
		ModelType: "conceptual",
		Schema: modeler.ErSchema{
			Database: "shop",
			Tables: []modeler.ErTable{
				{
					ID:    "tbl-orders",
					Name:  "orders",
					Shape: "rounded",
					Color: "#2563eb",
					Columns: []modeler.ErColumn{
						{Name: "id", CanonicalType: "int", PrimaryKey: true, AutoIncrement: true, Nullable: false},
						{Name: "order_no", CanonicalType: "string", Nullable: false},
						{Name: "amount", CanonicalType: "decimal", Nullable: false},
						{Name: "payload", CanonicalType: "json", Nullable: true},
					},
				},
				{
					ID:    "tbl-tags",
					Name:  "tags",
					Shape: "stadium",
					Columns: []modeler.ErColumn{
						{Name: "id", CanonicalType: "int", PrimaryKey: true, AutoIncrement: true, Nullable: false},
						{Name: "label", CanonicalType: "string", Nullable: false},
					},
				},
			},
			Relations: []modeler.ErRelation{
				{
					ID:          "rel-orders-tags",
					SourceTable: "orders",
					TargetTable: "tags",
					Cardinality: "N:M",
				},
			},
		},
		Diagram: &modeler.ErDiagram{
			Notation: "crows_foot",
			Nodes: []modeler.ErNodeLayout{
				{TableID: "tbl-orders", X: 40, Y: 60},
				{TableID: "tbl-tags", X: 420, Y: 60},
			},
			Notes: []modeler.ErNote{
				{
					ID:          "layer-core",
					Text:        "交易核心域",
					X:           20,
					Y:           20,
					Width:       680,
					Height:      360,
					Color:       "#eff6ff",
					BorderColor: "#3b82f6",
					Collapsed:   true,
					Kind:        "layer",
				},
			},
		},
	}

	savedAny, err := callRPC(t, svc, "db.model.save", map[string]any{"model": conceptualDraft})
	if err != nil {
		t.Fatalf("db.model.save conceptual failed: %v", err)
	}
	var savedWrap struct {
		Model modeler.Model `json:"model"`
	}
	mustUnmarshal(t, savedAny, &savedWrap)
	gotAny, err := callRPC(t, svc, "db.model.get", map[string]any{"id": savedWrap.Model.ID})
	if err != nil {
		t.Fatalf("db.model.get failed: %v", err)
	}
	var gotWrap struct {
		Model modeler.Model `json:"model"`
	}
	mustUnmarshal(t, gotAny, &gotWrap)
	if gotWrap.Model.Schema.Tables[0].Shape != "rounded" || gotWrap.Model.Schema.Tables[1].Shape != "stadium" {
		t.Fatalf("shape lost on round-trip: %+v", gotWrap.Model.Schema.Tables)
	}
	if len(gotWrap.Model.Diagram.Notes) != 1 || gotWrap.Model.Diagram.Notes[0].Kind != "layer" ||
		gotWrap.Model.Diagram.Notes[0].BorderColor != "#3b82f6" || !gotWrap.Model.Diagram.Notes[0].Collapsed {
		t.Fatalf("layer note fields lost on round-trip: %+v", gotWrap.Model.Diagram.Notes)
	}

	// 4. Convert conceptual -> logical with splitManyToMany: true.
	splitTrue := true
	logicalAny, err := callRPC(t, svc, "db.model.convert", map[string]any{
		"modelId":         savedWrap.Model.ID,
		"targetModelType": "logical",
		"splitManyToMany": splitTrue,
		"saveAsNew":       false,
	})
	if err != nil {
		t.Fatalf("db.model.convert conceptual->logical failed: %v", err)
	}
	var logicalRes modeler.ConvertResult
	mustUnmarshal(t, logicalAny, &logicalRes)
	if logicalRes.Model.ModelType != "logical" {
		t.Fatalf("expected logical modelType, got %q", logicalRes.Model.ModelType)
	}
	if len(logicalRes.CreatedJunctionTables) != 1 || logicalRes.CreatedJunctionTables[0] != "orders_tags" {
		t.Fatalf("expected junction table orders_tags, got %+v", logicalRes.CreatedJunctionTables)
	}
	if len(logicalRes.Model.Schema.Tables) != 3 || len(logicalRes.Model.Schema.Relations) != 2 {
		t.Fatalf("expected 3 tables and 2 split relations, got %d tables / %d rels",
			len(logicalRes.Model.Schema.Tables), len(logicalRes.Model.Schema.Relations))
	}
	for _, r := range logicalRes.Model.Schema.Relations {
		if r.Cardinality != "1:N" || r.SourceTable != "orders_tags" {
			t.Fatalf("unexpected split relation: %+v", r)
		}
	}

	// 5. Convert conceptual -> physical (PostgreSQL + saveAsNew: true) and verify physical types + MySQL defaults.
	physPGAny, err := callRPC(t, svc, "db.model.convert", map[string]any{
		"modelId":         savedWrap.Model.ID,
		"targetModelType": "physical",
		"targetEngine":    "postgresql",
		"splitManyToMany": true,
		"saveAsNew":       true,
		"newName":         "电商物理模型_PG",
	})
	if err != nil {
		t.Fatalf("db.model.convert -> physical PG failed: %v", err)
	}
	var physPGRes modeler.ConvertResult
	mustUnmarshal(t, physPGAny, &physPGRes)
	if physPGRes.SavedModel == nil || physPGRes.SavedModel.Name != "电商物理模型_PG" {
		t.Fatalf("expected savedModel with custom name, got %+v", physPGRes.SavedModel)
	}
	if physPGRes.TypeMappings < 6 {
		t.Fatalf("expected type mappings >= 6, got %d", physPGRes.TypeMappings)
	}
	// Verify JSON canonical type mapped to JSONB on PG and layer note preserved.
	foundJSONB := false
	for _, col := range physPGRes.SavedModel.Schema.Tables[0].Columns {
		if col.Name == "payload" && strings.EqualFold(col.Type, "JSONB") {
			foundJSONB = true
		}
	}
	if !foundJSONB {
		t.Fatalf("expected payload column mapped to JSONB in PostgreSQL, got %+v", physPGRes.SavedModel.Schema.Tables[0].Columns)
	}
	if len(physPGRes.SavedModel.Diagram.Notes) != 1 || physPGRes.SavedModel.Diagram.Notes[0].Kind != "layer" {
		t.Fatalf("layer note lost after convert+saveAsNew: %+v", physPGRes.SavedModel.Diagram.Notes)
	}

	// Validate the converted physical PG model -> must have 0 errors!
	postValAny, err := callRPC(t, svc, "db.model.validate", map[string]any{
		"modelId":      physPGRes.SavedModel.ID,
		"targetEngine": "postgresql",
	})
	if err != nil {
		t.Fatalf("post-convert validate failed: %v", err)
	}
	var postVal modeler.ValidateResult
	mustUnmarshal(t, postValAny, &postVal)
	if !postVal.Valid || postVal.ErrorCount != 0 {
		t.Fatalf("expected valid converted physical model, got %+v", postVal)
	}

	// Verify MySQL physical defaults (InnoDB + utf8mb4) & DM/ClickHouse mappings.
	for _, eng := range []string{"mysql", "dm", "clickhouse", "sqlite", "mssql", "oracle"} {
		cRes, cErr := modeler.ConvertModel(conceptualDraft, "physical", eng, true)
		if cErr != nil {
			t.Fatalf("ConvertModel(%s) failed: %v", eng, cErr)
		}
		if cRes.TypeMappings == 0 {
			t.Fatalf("ConvertModel(%s) mapped 0 types", eng)
		}
		if eng == "mysql" {
			t0 := cRes.Model.Schema.Tables[0]
			if t0.Engine != "InnoDB" || t0.Charset != "utf8mb4" {
				t.Fatalf("expected InnoDB/utf8mb4 defaults for mysql, got engine=%q charset=%q", t0.Engine, t0.Charset)
			}
		}
	}
}

func TestWaveR4BIPushdownCalculatedFieldsAndMultiPageWorkbook(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "r4_bi_pushdown.db")

	// Seed 52,000 rows in SQLite (> MaxPreAggScanRows = 50,000!) to prove SQL GROUP BY pushdown
	// aggregates directly in the database engine and breaks the 50,000-row in-memory ceiling!
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE sales (id INTEGER PRIMARY KEY, region TEXT NOT NULL, category TEXT NOT NULL, revenue REAL NOT NULL, cost REAL NOT NULL, qty INTEGER NOT NULL)`); err != nil {
		t.Fatal(err)
	}
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	stmt, err := tx.Prepare(`INSERT INTO sales(region, category, revenue, cost, qty) VALUES(?,?,?,?,?)`)
	if err != nil {
		t.Fatal(err)
	}
	regions := []string{"East", "West", "North", "South"}
	categories := []string{"Cloud", "DB"}
	for i := 0; i < 52000; i++ {
		reg := regions[i%len(regions)]
		cat := categories[i%len(categories)]
		if _, err := stmt.Exec(reg, cat, 100.0, 40.0, 2); err != nil {
			t.Fatal(err)
		}
	}
	_ = stmt.Close()
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	conn := saveSQLiteConn(t, st, "R4 BI SQLite", dbPath, true)

	// 1. SQL GROUP BY pushdown on db_query across 52,000 rows!
	resAny, err := callRPC(t, svc, "db.bi.datasource.query", map[string]any{
		"connectionId":    conn.ID,
		"sourceType":      "db_query",
		"sql":             "SELECT region, category, revenue, cost, qty FROM sales",
		"filters":         []map[string]any{{"field": "category", "operator": "eq", "value": "Cloud"}},
		"groupBy":         []string{"region"},
		"aggregations":    []map[string]any{{"field": "revenue", "op": "sum", "alias": "total_rev"}, {"field": "cost", "op": "sum", "alias": "total_cost"}, {"field": "*", "op": "count", "alias": "row_cnt"}},
		"calculatedFields": []map[string]any{{"name": "net_margin", "dataType": "float", "expression": "round((total_rev - total_cost) / total_rev * 100, 1)"}},
		"pushdownGroupBy": true,
	})
	if err != nil {
		t.Fatalf("BI pushdown db_query failed: %v", err)
	}
	var pushRes bi.DatasourceQueryResult
	mustUnmarshal(t, resAny, &pushRes)
	if !pushRes.PushedDown {
		t.Fatalf("expected pushedDown=true for SQL GROUP BY pushdown")
	}
	// Out of 52,000 rows: category='Cloud' matches even indices (i%2==0), which maps exclusively to East (i%4==0 -> 13,000) and North (i%4==2 -> 13,000)!
	// Total scanned by DB = 52,000 (> 50,000 in-memory limit!), exact count per matching region = 13,000, sum revenue = 1,300,000!
	if len(pushRes.Rows) != 2 {
		t.Fatalf("expected 2 grouped regions for Cloud, got %d rows: %+v", len(pushRes.Rows), pushRes.Rows)
	}
	// Columns: region, total_rev, total_cost, row_cnt, net_margin
	if len(pushRes.Columns) != 5 || pushRes.Columns[4].Name != "net_margin" {
		t.Fatalf("expected 5 columns ending with net_margin, got %+v", pushRes.Columns)
	}
	for _, r := range pushRes.Rows {
		if fmt.Sprint(r[3]) != "13000" {
			t.Fatalf("expected exact 13000 rows per region (proving >50k pushdown!), got row %+v", r)
		}
		if fmt.Sprint(r[4]) != "60" {
			t.Fatalf("expected net_margin=60, got %+v", r[4])
		}
	}

	// 2. SQL GROUP BY pushdown on db_table across ALL 52,000 rows -> 4 regions x 13,000 rows = 52,000 exact!
	tblResAny, err := callRPC(t, svc, "db.bi.datasource.query", map[string]any{
		"connectionId":    conn.ID,
		"sourceType":      "db_table",
		"table":           "sales",
		"groupBy":         []string{"region"},
		"aggregations":    []map[string]any{{"field": "*", "op": "count", "alias": "cnt"}},
		"pushdownGroupBy": true,
	})
	if err != nil {
		t.Fatalf("BI pushdown db_table failed: %v", err)
	}
	var tblRes bi.DatasourceQueryResult
	mustUnmarshal(t, tblResAny, &tblRes)
	if !tblRes.PushedDown || len(tblRes.Rows) != 4 {
		t.Fatalf("expected pushedDown=true and 4 regions, got pushedDown=%v rows=%+v", tblRes.PushedDown, tblRes.Rows)
	}
	totalCnt := int64(0)
	for _, r := range tblRes.Rows {
		if f, ok := r[1].(float64); ok {
			totalCnt += int64(f)
		}
	}
	if totalCnt != 52000 {
		t.Fatalf("expected total grouped count 52000 across all 4 regions, got %d", totalCnt)
	}

	// 3. Calculated fields evaluator (math, comparison, if, string funcs, coalesce) + graceful fallback
	// when aggregating over a calculated field (`profit = revenue - cost`).
	calcResAny, err := callRPC(t, svc, "db.bi.datasource.query", map[string]any{
		"connectionId": conn.ID,
		"sourceType":   "db_query",
		"sql":          "SELECT region, revenue, cost, qty FROM sales LIMIT 20",
		"calculatedFields": []map[string]any{
			{"name": "profit", "dataType": "float", "expression": "revenue - cost"},
			{"name": "unit_rev", "dataType": "float", "expression": "round(revenue / qty, 2)"},
			{"name": "tag", "dataType": "string", "expression": "if(profit >= 50, concat(upper(substr(region, 1, 2)), '-HI'), lower(region))"},
			{"name": "safe_len", "dataType": "int", "expression": "length(coalesce(region, 'none')) + abs(-1) + ceil(0.2) + floor(1.9)"},
		},
		"pushdownGroupBy": true,
	})
	if err != nil {
		t.Fatalf("BI calculated fields raw query failed: %v", err)
	}
	var calcRes bi.DatasourceQueryResult
	mustUnmarshal(t, calcResAny, &calcRes)
	if len(calcRes.Columns) != 8 || len(calcRes.Rows) != 20 {
		t.Fatalf("expected 8 columns and 20 rows, got cols=%d rows=%d", len(calcRes.Columns), len(calcRes.Rows))
	}
	// Row 0: East, 100, 40, 2 -> profit=60, unit_rev=50, tag='EA-HI', safe_len=4+1+1+1=7
	r0 := calcRes.Rows[0]
	if fmt.Sprint(r0[4]) != "60" || fmt.Sprint(r0[5]) != "50" || fmt.Sprint(r0[6]) != "EA-HI" || fmt.Sprint(r0[7]) != "7" {
		t.Fatalf("unexpected calculated row0: %+v", r0)
	}

	// Aggregating over a calculated field gracefully falls back to in-memory (pushedDown: false)!
	fbResAny, err := callRPC(t, svc, "db.bi.datasource.query", map[string]any{
		"connectionId": conn.ID,
		"sourceType":   "db_query",
		"sql":          "SELECT region, revenue, cost FROM sales LIMIT 8",
		"groupBy":      []string{"region"},
		"aggregations": []map[string]any{{"field": "profit", "op": "sum", "alias": "sum_profit"}},
		"calculatedFields": []map[string]any{
			{"name": "profit", "dataType": "float", "expression": "revenue - cost"},
		},
		"pushdownGroupBy": true,
	})
	if err != nil {
		t.Fatalf("BI calc fallback aggregation failed: %v", err)
	}
	var fbRes bi.DatasourceQueryResult
	mustUnmarshal(t, fbResAny, &fbRes)
	if fbRes.PushedDown {
		t.Fatalf("expected pushedDown=false when aggregating over calculated field")
	}
	if len(fbRes.Rows) != 4 || fmt.Sprint(fbRes.Rows[0][1]) != "120" {
		t.Fatalf("expected 4 regions with sum_profit=120 each, got %+v", fbRes.Rows)
	}

	// Disallowed function in calculated field must be rejected with BAD_PARAMS!
	_, err = callRPC(t, svc, "db.bi.datasource.query", map[string]any{
		"connectionId":     conn.ID,
		"sourceType":       "db_query",
		"sql":              "SELECT region FROM sales LIMIT 1",
		"calculatedFields": []map[string]any{{"name": "evil", "dataType": "string", "expression": "eval('1+1')"}},
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for disallowed calc function, got %v", err)
	}

	// 4. Multi-page BI workbook + ChartConfig new fields lossless persistence.
	wsAny, err := callRPC(t, svc, "db.bi.workspace.save", map[string]any{
		"workspace": map[string]any{"name": "R4 BI 工作区"},
	})
	if err != nil {
		t.Fatalf("save BI workspace failed: %v", err)
	}
	var wsWrap struct {
		Workspace bi.Workspace `json:"workspace"`
	}
	mustUnmarshal(t, wsAny, &wsWrap)

	subtotals := true
	colorScale := true
	gMin := 0.0
	gMax := 200.0
	dashDraft := bi.DashboardDraft{
		WorkspaceID: wsWrap.Workspace.ID,
		Name:        "经营多页工作簿",
		Pages: []bi.DashboardPage{
			{
				ID:    "page-1",
				Title: "总览页",
				Layout: bi.DashboardLayout{
					Columns: 12,
					Items:   []bi.LayoutItem{{ChartID: "c-combo", X: 0, Y: 0, W: 6, H: 4}},
				},
				Charts: []bi.ChartConfig{
					{
						ID:                 "c-combo",
						Title:              "营收与利润率组合图",
						ChartType:          "combo",
						DatasourceID:       "ds-1",
						XField:             "region",
						YFields:            []string{"revenue"},
						Y2Fields:           []string{"margin_pct"},
						SizeField:          "qty",
						PivotShowSubtotals: &subtotals,
						PivotColorScale:    &colorScale,
						GaugeMin:           &gMin,
						GaugeMax:           &gMax,
					},
				},
			},
			{
				ID:    "page-2",
				Title: "透视与仪表盘页",
				Layout: bi.DashboardLayout{
					Columns: 12,
					Items:   []bi.LayoutItem{{ChartID: "c-gauge", X: 0, Y: 0, W: 4, H: 3}},
				},
				Charts: []bi.ChartConfig{
					{
						ID:           "c-gauge",
						Title:        "SLA 达标率",
						ChartType:    "gauge",
						DatasourceID: "ds-1",
						ValueField:   "sla_pct",
						GaugeMin:     &gMin,
						GaugeMax:     &gMax,
					},
				},
			},
		},
	}

	dashSaveAny, err := callRPC(t, svc, "db.bi.dashboard.save", map[string]any{"dashboard": dashDraft})
	if err != nil {
		t.Fatalf("save multi-page dashboard failed: %v", err)
	}
	var dashSaveWrap struct {
		Dashboard bi.Dashboard `json:"dashboard"`
	}
	mustUnmarshal(t, dashSaveAny, &dashSaveWrap)

	dashGetAny, err := callRPC(t, svc, "db.bi.dashboard.get", map[string]any{"id": dashSaveWrap.Dashboard.ID})
	if err != nil {
		t.Fatalf("get multi-page dashboard failed: %v", err)
	}
	var dashGetWrap struct {
		Dashboard bi.Dashboard `json:"dashboard"`
	}
	mustUnmarshal(t, dashGetAny, &dashGetWrap)

	d := dashGetWrap.Dashboard
	if len(d.Pages) != 2 || d.Pages[0].Title != "总览页" || d.Pages[1].Title != "透视与仪表盘页" {
		t.Fatalf("expected 2 persisted pages, got %+v", d.Pages)
	}
	c0 := d.Pages[0].Charts[0]
	if len(c0.Y2Fields) != 1 || c0.Y2Fields[0] != "margin_pct" || c0.SizeField != "qty" ||
		c0.PivotShowSubtotals == nil || !*c0.PivotShowSubtotals ||
		c0.PivotColorScale == nil || !*c0.PivotColorScale ||
		c0.GaugeMin == nil || *c0.GaugeMin != 0 || c0.GaugeMax == nil || *c0.GaugeMax != 200 {
		t.Fatalf("ChartConfig Wave R4 fields lost on persistence: %+v", c0)
	}
	// Verify backward-compatible page-0 mirroring to top-level charts/layout.
	if len(d.Charts) != 1 || d.Charts[0].ID != "c-combo" {
		t.Fatalf("expected page-0 mirrored to top-level charts, got %+v", d.Charts)
	}
}

func TestWaveR4MonitorSetVariableAlertRulesAndWebhook(t *testing.T) {
	svc, st, collector, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "r4_monitor.db")
	execSQLiteStmts(t, dbPath, `CREATE TABLE t (id INTEGER PRIMARY KEY)`)

	roConn := saveSQLiteConn(t, st, "R4 Monitor RO", dbPath, true)
	rwConn := saveSQLiteConn(t, st, "R4 Monitor RW", dbPath, false)

	// 1. setVariable guards: readOnly -> DB_READ_ONLY, unconfirmed -> DB_CONFIRM_REQUIRED, bad name -> BAD_PARAMS.
	_, err := callRPC(t, svc, "db.monitor.setVariable", map[string]any{
		"connectionId": roConn.ID,
		"name":         "busy_timeout",
		"value":        "5000",
		"confirmed":    true,
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY, got %v", err)
	}

	_, err = callRPC(t, svc, "db.monitor.setVariable", map[string]any{
		"connectionId": rwConn.ID,
		"name":         "busy_timeout",
		"value":        "5000",
		"confirmed":    false,
	})
	if !errors.As(err, &fault) || fault.Code != "DB_CONFIRM_REQUIRED" {
		t.Fatalf("expected DB_CONFIRM_REQUIRED, got %v", err)
	}

	_, err = callRPC(t, svc, "db.monitor.setVariable", map[string]any{
		"connectionId": rwConn.ID,
		"name":         "cache_size; DROP TABLE t",
		"value":        "1000",
		"confirmed":    true,
	})
	if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for SQL injection var name, got %v", err)
	}

	// 2. Real SQLite setVariable execution on busy_timeout & cache_size.
	setResAny, err := callRPC(t, svc, "db.monitor.setVariable", map[string]any{
		"connectionId": rwConn.ID,
		"name":         "busy_timeout",
		"value":        "7500",
		"scope":        "session",
		"confirmed":    true,
	})
	if err != nil {
		t.Fatalf("SQLite setVariable failed: %v", err)
	}
	var setRes monitor.SetVariableResult
	mustUnmarshal(t, setResAny, &setRes)
	if !setRes.OK || setRes.ExecutedSQL != "PRAGMA busy_timeout = 7500" || setRes.NewValue != "7500" {
		t.Fatalf("unexpected SQLite setVariable result: %+v", setRes)
	}

	// 3. Dialect SQL builder verification for MySQL, PG, Redis, Oracle, ClickHouse.
	sqlCases := []struct {
		eng, name, val, scope string
		persist               bool
		want                  string
	}{
		{"mysql", "max_connections", "500", "global", true, "SET PERSIST max_connections = 500"},
		{"mysql", "wait_timeout", "120", "session", false, "SET SESSION wait_timeout = 120"},
		{"postgresql", "work_mem", "64MB", "system", true, "ALTER SYSTEM SET work_mem = '64MB'"},
		{"postgresql", "statement_timeout", "5000", "session", false, "SET statement_timeout = '5000'"},
		{"redis", "maxmemory", "2gb", "global", true, "CONFIG SET maxmemory '2gb'; CONFIG REWRITE"},
		{"oracle", "open_cursors", "500", "global", true, "ALTER SYSTEM SET open_cursors = 500 SCOPE=BOTH"},
	}
	for _, tc := range sqlCases {
		got, _, bErr := monitor.BuildSetVariableSQL(tc.eng, tc.name, tc.val, tc.scope, tc.persist)
		if bErr != nil || got != tc.want {
			t.Fatalf("BuildSetVariableSQL(%s) = %q, err=%v; want %q", tc.eng, got, bErr, tc.want)
		}
	}

	// 4. Alert rules CRUD + real-time 'db.monitor.alert' event + cooldown + async webhook delivery!
	var webhookMu sync.Mutex
	var webhookPayloads []string
	webhookDone := make(chan struct{}, 2)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		webhookMu.Lock()
		webhookPayloads = append(webhookPayloads, string(body))
		webhookMu.Unlock()
		select {
		case webhookDone <- struct{}{}:
		default:
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	savedRuleAny, err := callRPC(t, svc, "db.monitor.alertRule.save", map[string]any{
		"name":          "连接活跃阈值告警",
		"connectionId":  rwConn.ID,
		"metric":        "connections_active",
		"operator":      ">=",
		"threshold":     1,
		"enabled":       true,
		"cooldownSec":   60,
		"webhookUrl":    srv.URL,
		"desktopNotify": true,
	})
	if err != nil {
		t.Fatalf("db.monitor.alertRule.save failed: %v", err)
	}
	var savedRule state.DbMonitorAlertRule
	mustUnmarshal(t, savedRuleAny, &savedRule)

	listAny, err := callRPC(t, svc, "db.monitor.alertRule.list", map[string]any{"connectionId": rwConn.ID})
	if err != nil {
		t.Fatalf("db.monitor.alertRule.list failed: %v", err)
	}
	var rules []state.DbMonitorAlertRule
	mustUnmarshal(t, listAny, &rules)
	if len(rules) != 1 || rules[0].ID != savedRule.ID {
		t.Fatalf("expected 1 alert rule, got %+v", rules)
	}

	// Subscribe to real SQLite monitor: immediate snapshot has connectionsActive=1 >= 1 -> triggers 'db.monitor.alert'!
	subAny, err := callRPC(t, svc, "db.monitor.subscribe", map[string]any{
		"connectionId": rwConn.ID,
		"intervalMs":   1000,
	})
	if err != nil {
		t.Fatalf("db.monitor.subscribe failed: %v", err)
	}
	var subRes monitor.SubscribeResult
	mustUnmarshal(t, subAny, &subRes)
	defer func() {
		_, _ = callRPC(t, svc, "db.monitor.unsubscribe", map[string]any{"subscriptionId": subRes.SubscriptionID})
	}()

	alertEv := collector.waitFor(t, 5*time.Second, func(e rpc.Event) bool {
		return e.Topic == "db.monitor.alert" && e.SessionID == subRes.SessionID
	})
	var alertData monitor.AlertEventData
	mustUnmarshal(t, alertEv.Data, &alertData)
	if alertData.RuleID != savedRule.ID || alertData.Metric != "connections_active" || alertData.Value < 1 {
		t.Fatalf("unexpected alert event payload: %+v", alertData)
	}

	// Wait for async webhook delivery (non-blocking, timeout 5s).
	select {
	case <-webhookDone:
	case <-time.After(5 * time.Second):
		t.Fatalf("timed out waiting for async alert webhook delivery")
	}
	webhookMu.Lock()
	whCount := len(webhookPayloads)
	webhookMu.Unlock()
	if whCount != 1 {
		t.Fatalf("expected 1 webhook delivery, got %d", whCount)
	}

	// Verify cooldown suppresses immediate duplicate fire on same rule!
	dupFired := svc.Monitor().EvaluateMetrics(context.Background(), subRes.SessionID, nil, monitor.MetricsEventData{
		ConnectionID:      rwConn.ID,
		ConnectionsActive: 5,
	})
	if len(dupFired) != 0 {
		t.Fatalf("expected cooldown to suppress duplicate alert fire, got %+v", dupFired)
	}

	// Delete rule cleanly.
	delAny, err := callRPC(t, svc, "db.monitor.alertRule.delete", map[string]any{"id": savedRule.ID})
	if err != nil {
		t.Fatalf("db.monitor.alertRule.delete failed: %v", err)
	}
	var delRes map[string]bool
	mustUnmarshal(t, delAny, &delRes)
	if !delRes["ok"] {
		t.Fatalf("expected ok=true on alert rule delete, got %+v", delRes)
	}
}

func TestWaveR4AdminCloneUserDDL(t *testing.T) {
	const pw = "Cl0ne$ecret#2026"
	copyTrue := true

	// 1. MySQL clone_user with source grants & role inheritance + strict password redaction.
	mysqlSrc := &admin.InspectGrantsResult{
		Principal: admin.UserInfo{Name: "app_src", Host: "%", Kind: "user", AuthPlugin: "caching_sha2_password", Roles: []string{"r_ro"}},
		Grants: []admin.PrivilegeGrant{
			{Scope: "global", Privileges: []string{"USAGE"}}, // implicit USAGE must be skipped
			{Scope: "database", Database: "shop", Privileges: []string{"SELECT", "INSERT"}},
			{Scope: "column", Database: "shop", ObjectName: "users", Columns: []string{"email"}, Privileges: []string{"SELECT"}, WithGrantOption: true},
		},
	}
	myPlan, err := admin.BuildCloneUserPlan("mysql", admin.ChangeSpec{
		Action:        "clone_user",
		SourceUser:    "app_src",
		SourceHost:    "%",
		PrincipalName: "app_clone",
		Host:          "10.0.%",
		HasPassword:   true,
		CopyGrants:    &copyTrue,
	}, mysqlSrc, pw)
	if err != nil {
		t.Fatalf("mysql clone_user failed: %v", err)
	}
	myPreview := strings.Join(myPlan.PreviewStatements, "\n")
	if strings.Contains(myPreview, pw) {
		t.Fatalf("LEAKED password into mysql clone_user preview: %s", myPreview)
	}
	if !strings.Contains(myPreview, "CREATE USER 'app_clone'@'10.0.%' IDENTIFIED WITH caching_sha2_password BY '***'") ||
		!strings.Contains(myPreview, "GRANT SELECT, INSERT ON `shop`.* TO 'app_clone'@'10.0.%'") ||
		!strings.Contains(myPreview, "GRANT SELECT (`email`) ON `shop`.`users` TO 'app_clone'@'10.0.%' WITH GRANT OPTION") {
		t.Fatalf("unexpected mysql clone_user preview:\n%s", myPreview)
	}

	// 2. PostgreSQL clone_user covering table, column, routine, sequence, and role memberships.
	pgSrc := &admin.InspectGrantsResult{
		Principal: admin.UserInfo{Name: "pg_src", Kind: "user", Roles: []string{"analyst_role"}},
		Grants: []admin.PrivilegeGrant{
			{Scope: "table", Schema: "public", ObjectKind: "table", ObjectName: "orders", Privileges: []string{"SELECT", "UPDATE"}},
			{Scope: "column", Schema: "public", ObjectKind: "table", ObjectName: "users", Columns: []string{"email", "name"}, Privileges: []string{"SELECT"}},
			{Scope: "routine", Schema: "public", ObjectKind: "function", ObjectName: "calc_tax", Privileges: []string{"EXECUTE"}},
			{Scope: "table", Schema: "public", ObjectKind: "sequence", ObjectName: "orders_id_seq", Privileges: []string{"USAGE"}},
		},
	}
	pgPlan, err := admin.BuildCloneUserPlan("postgresql", admin.ChangeSpec{
		Action:        "clone_user",
		SourceUser:    "pg_src",
		PrincipalName: "pg_clone",
		HasPassword:   true,
		CopyGrants:    &copyTrue,
	}, pgSrc, pw)
	if err != nil {
		t.Fatalf("pg clone_user failed: %v", err)
	}
	pgPreview := strings.Join(pgPlan.PreviewStatements, "\n")
	if strings.Contains(pgPreview, pw) {
		t.Fatalf("LEAKED password into pg clone_user preview")
	}
	for _, want := range []string{
		`CREATE ROLE "pg_clone" WITH LOGIN PASSWORD '***'`,
		`GRANT "analyst_role" TO "pg_clone"`,
		`GRANT SELECT, UPDATE ON TABLE "public"."orders" TO "pg_clone"`,
		`GRANT SELECT ("email", "name") ON TABLE "public"."users" TO "pg_clone"`,
		`GRANT EXECUTE ON FUNCTION "public"."calc_tax" TO "pg_clone"`,
		`GRANT USAGE ON SEQUENCE "public"."orders_id_seq" TO "pg_clone"`,
	} {
		if !strings.Contains(pgPreview, want) {
			t.Fatalf("missing %q in pg clone_user preview:\n%s", want, pgPreview)
		}
	}

	// 3. Oracle & MSSQL clone_user DDL generation.
	oraSrc := &admin.InspectGrantsResult{
		Principal: admin.UserInfo{Name: "ORA_SRC", Kind: "user", Roles: []string{"CONNECT"}},
		Grants: []admin.PrivilegeGrant{
			{Scope: "global", Privileges: []string{"CREATE SESSION"}},
			{Scope: "table", Schema: "HR", ObjectName: "EMPLOYEES", Privileges: []string{"SELECT"}, WithGrantOption: true},
		},
	}
	oraPlan, err := admin.BuildCloneUserPlan("oracle", admin.ChangeSpec{
		Action:        "clone_user",
		SourceUser:    "ORA_SRC",
		PrincipalName: "ORA_CLONE",
		HasPassword:   true,
		CopyGrants:    &copyTrue,
	}, oraSrc, pw)
	if err != nil {
		t.Fatalf("oracle clone_user failed: %v", err)
	}
	oraPreview := strings.Join(oraPlan.PreviewStatements, "\n")
	if strings.Contains(oraPreview, pw) || !strings.Contains(oraPreview, `GRANT "CONNECT" TO "ORA_CLONE"`) ||
		!strings.Contains(oraPreview, `GRANT SELECT ON "HR"."EMPLOYEES" TO "ORA_CLONE" WITH GRANT OPTION`) {
		t.Fatalf("unexpected oracle clone_user preview:\n%s", oraPreview)
	}

	msSrc := &admin.InspectGrantsResult{
		Principal: admin.UserInfo{Name: "ms_src", Kind: "user", Roles: []string{"db_datareader"}},
		Grants: []admin.PrivilegeGrant{
			{Scope: "table", Schema: "dbo", ObjectName: "invoices", Privileges: []string{"SELECT"}, WithGrantOption: true},
		},
	}
	msPlan, err := admin.BuildCloneUserPlan("mssql", admin.ChangeSpec{
		Action:        "clone_user",
		SourceUser:    "ms_src",
		PrincipalName: "ms_clone",
		HasPassword:   true,
		CopyGrants:    &copyTrue,
	}, msSrc, pw)
	if err != nil {
		t.Fatalf("mssql clone_user failed: %v", err)
	}
	msPreview := strings.Join(msPlan.PreviewStatements, "\n")
	if strings.Contains(msPreview, pw) || !strings.Contains(msPreview, `CREATE LOGIN [ms_clone] WITH PASSWORD = '***'`) ||
		!strings.Contains(msPreview, `ALTER ROLE [db_datareader] ADD MEMBER [ms_clone]`) ||
		!strings.Contains(msPreview, `GRANT SELECT ON [dbo].[invoices] TO [ms_clone] WITH GRANT OPTION`) {
		t.Fatalf("unexpected mssql clone_user preview:\n%s", msPreview)
	}
}

func TestWaveR4Navicat11BlowfishAndNcxExportImportRoundTrip(t *testing.T) {
	// 1. Verify official Navicat 11 Blowfish test vector ("123456" -> "15057D7BA390").
	enc123456, err := workspace.EncryptNavicat11Password("123456")
	if err != nil {
		t.Fatalf("EncryptNavicat11Password failed: %v", err)
	}
	if enc123456 != "15057D7BA390" {
		t.Fatalf("Navicat 11 Blowfish vector mismatch: got %q, want 15057D7BA390", enc123456)
	}

	svc, st, _, dir := setupP3Service(t)
	ctx := context.Background()

	grp, err := st.SaveDbGroup(ctx, state.DbGroup{Name: "生产集群"})
	if err != nil {
		t.Fatal(err)
	}

	const dbSecret = "NavicatR4!Pass#9988"
	const sshSecret = "BastionR4!Key#7766"

	tunID := rpc.ID()
	sshCredJSON, _ := json.Marshal(map[string]string{"secret": sshSecret})
	sshRef := st.StoreSessionSecret("db_ssh_tunnel", tunID, "credential", string(sshCredJSON))
	tun, err := st.SaveDbSshTunnel(ctx, state.DbSshTunnel{
		ID:       tunID,
		Name:     "ops@10.20.0.1:22",
		Address:  "10.20.0.1",
		Port:     22,
		Username: "ops",
		Auth:     "password",
	}, state.SecretPatch{Mode: state.SecretReplace, Ref: sshRef})
	if err != nil {
		t.Fatal(err)
	}

	connID := rpc.ID()
	pwRef := st.StoreSessionSecret("db_connection", connID, "password", dbSecret)
	conn, err := st.SaveDbConnection(ctx, state.DbConnection{
		ID:            connID,
		GroupID:       grp.ID,
		Name:          "订单主库 MySQL",
		Engine:        "mysql",
		Host:          "db.internal.example",
		Port:          3306,
		DatabaseName:  "orders",
		Username:      "app_writer",
		AuthMode:      "password",
		TransportMode: "standalone_ssh",
		SshTunnelID:   tun.ID,
		TlsMode:       "required",
	}, state.DbConnectionSecrets{
		Password: state.SecretPatch{Mode: state.SecretReplace, Ref: pwRef},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 2. Export without passwords (default): plaintext and ciphertext must both be absent.
	noPassPath := filepath.Join(dir, "export_nopass.ncx")
	expNoPassAny, err := callRPC(t, svc, "db.workspace.exportNcx", map[string]any{
		"outputToken":               noPassPath,
		"connectionIds":             []string{conn.ID},
		"includeEncryptedPasswords": false,
	})
	if err != nil {
		t.Fatalf("exportNcx nopass failed: %v", err)
	}
	var expNoPass workspace.ExportNcxResult
	mustUnmarshal(t, expNoPassAny, &expNoPass)
	if expNoPass.ExportedCount != 1 || expNoPass.BytesWritten == 0 {
		t.Fatalf("unexpected exportNcx nopass result: %+v", expNoPass)
	}
	rawNoPass, _ := os.ReadFile(noPassPath)
	if strings.Contains(string(rawNoPass), dbSecret) || strings.Contains(string(rawNoPass), sshSecret) {
		t.Fatalf("LEAKED plaintext password into .ncx export!")
	}

	// 3. Export with Navicat 11 Blowfish encrypted passwords -> verify zero plaintext -> import into fresh store -> verify exact password restored!
	for _, navVer := range []string{"11", "12"} {
		outPath := filepath.Join(dir, fmt.Sprintf("export_v%s.ncx", navVer))
		expAny, err := callRPC(t, svc, "db.workspace.exportNcx", map[string]any{
			"outputToken":               outPath,
			"connectionIds":             []string{conn.ID},
			"includeEncryptedPasswords": true,
			"navicatVersion":            navVer,
		})
		if err != nil {
			t.Fatalf("exportNcx v%s failed: %v", navVer, err)
		}
		var expRes workspace.ExportNcxResult
		mustUnmarshal(t, expAny, &expRes)
		if expRes.ExportedCount != 1 || expRes.BytesWritten <= 0 {
			t.Fatalf("unexpected exportNcx v%s result: %+v", navVer, expRes)
		}
		rawBytes, err := os.ReadFile(outPath)
		if err != nil {
			t.Fatal(err)
		}
		rawText := string(rawBytes)
		if strings.Contains(rawText, dbSecret) || strings.Contains(rawText, sshSecret) {
			t.Fatalf("v%s .ncx file leaked plaintext secret!", navVer)
		}
		wantVerAttr := `Ver="1.2"`
		if navVer == "11" {
			wantVerAttr = `Ver="1.1"`
		}
		if !strings.Contains(rawText, wantVerAttr) {
			t.Fatalf("expected %s in exported .ncx:\n%s", wantVerAttr, rawText)
		}

		// Import into a brand new clean Service/Store to verify full round-trip decryption!
		svc2, st2, _, _ := setupP3Service(t)
		prevAny, err := callRPC(t, svc2, "db.workspace.importNcxPreview", map[string]any{
			"fileToken":        outPath,
			"decryptPasswords": true,
		})
		if err != nil {
			t.Fatalf("importNcxPreview v%s failed: %v", navVer, err)
		}
		var prev workspace.ImportNcxPreviewResult
		mustUnmarshal(t, prevAny, &prev)
		if len(prev.Connections) != 1 {
			t.Fatalf("expected 1 preview connection for v%s, got %+v", navVer, prev)
		}
		p0 := prev.Connections[0]
		if !p0.HasPassword || !p0.PasswordDecryptable || p0.GroupName != "生产集群" || p0.SSHHost != "10.20.0.1" || p0.TLSMode != "required" {
			t.Fatalf("v%s preview mismatch: %+v", navVer, p0)
		}

		applyAny, err := callRPC(t, svc2, "db.workspace.importNcxApply", map[string]any{
			"fileToken":        outPath,
			"conflictPolicy":   "overwrite",
			"decryptPasswords": true,
			"confirmed":        true,
		})
		if err != nil {
			t.Fatalf("importNcxApply v%s failed: %v", navVer, err)
		}
		var applyRes workspace.ImportNcxApplyResult
		mustUnmarshal(t, applyAny, &applyRes)
		if applyRes.Imported != 1 || applyRes.SecretsImported != 2 {
			t.Fatalf("expected 1 imported conn and 2 secrets (DB+SSH) for v%s, got %+v", navVer, applyRes)
		}

		importedConns, err := st2.ListDbConnections(ctx)
		if err != nil || len(importedConns) != 1 {
			t.Fatalf("expected 1 conn in target store, got %d err=%v", len(importedConns), err)
		}
		gotDBPass, err := st2.ReadSecret(importedConns[0].PasswordRef)
		if err != nil || gotDBPass != dbSecret {
			t.Fatalf("v%s round-trip DB password mismatch: got %q err=%v", navVer, gotDBPass, err)
		}
		importedTuns, err := st2.ListDbSshTunnels(ctx)
		if err != nil || len(importedTuns) != 1 {
			t.Fatalf("expected 1 ssh tunnel in target store, got %d err=%v", len(importedTuns), err)
		}
		gotSSHCred, err := st2.ReadSecret(importedTuns[0].CredentialRef)
		if err != nil || !strings.Contains(gotSSHCred, sshSecret) {
			t.Fatalf("v%s round-trip SSH password mismatch: got %q err=%v", navVer, gotSSHCred, err)
		}
	}
}

func TestWaveR4SecurityLockInterceptionSessionRevokeAndUnlockRecovery(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	ctx := context.Background()

	// Verify lock allowlist policy.
	for _, allowed := range []string{"hello", "security.lock.status", "security.lock.configure", "security.lock.lock", "security.lock.unlock", "settings.get"} {
		if !IsAllowedWhileLocked(allowed) {
			t.Fatalf("expected %q to be allowed while locked", allowed)
		}
	}
	for _, blocked := range []string{"db.connection.list", "host.list", "terminal.open", "files.list", "operation.install", "settings.save"} {
		if IsAllowedWhileLocked(blocked) {
			t.Fatalf("expected %q to be blocked while locked", blocked)
		}
	}

	// Setup SQLite DB, open an active session, and seed an in-memory session secret.
	dbPath := filepath.Join(dir, "r4_lock.db")
	execSQLiteStmts(t, dbPath, `CREATE TABLE items (id INTEGER PRIMARY KEY)`)
	conn := saveSQLiteConn(t, st, "R4 Lock SQLite", dbPath, false)
	st.StoreSessionSecret("db_connection", conn.ID, "password", "ephemeral-session-token")

	sessAny, err := callRPC(t, svc, "db.session.open", map[string]any{"connectionId": conn.ID})
	if err != nil {
		t.Fatalf("db.session.open failed: %v", err)
	}
	var sessSummary struct {
		SessionID string `json:"sessionId"`
	}
	mustUnmarshal(t, sessAny, &sessSummary)
	if sessSummary.SessionID == "" {
		t.Fatalf("expected non-empty sessionId")
	}

	callLock := func(method string, params any) (any, error) {
		raw, err := json.Marshal(params)
		if err != nil {
			t.Fatal(err)
		}
		return svc.HandleSecurityLock(ctx, method, raw)
	}

	// 1. Initial status: unconfigured & unlocked.
	st0Any, err := callLock("security.lock.status", map[string]any{})
	if err != nil {
		t.Fatalf("security.lock.status failed: %v", err)
	}
	var st0 state.SecurityLockStatus
	mustUnmarshal(t, st0Any, &st0)
	if st0.Configured || st0.Locked {
		t.Fatalf("expected unconfigured unlocked initially, got %+v", st0)
	}

	// 2. Enable master password via security.lock.configure.
	const masterPass = "MasterLock#WaveR4!"
	cfgAny, err := callLock("security.lock.configure", map[string]any{
		"enabled":        true,
		"newPassword":    masterPass,
		"idleTimeoutMin": 15,
	})
	if err != nil {
		t.Fatalf("security.lock.configure failed: %v", err)
	}
	var cfgStatus state.SecurityLockStatus
	mustUnmarshal(t, cfgAny, &cfgStatus)
	if !cfgStatus.Configured || cfgStatus.Locked || cfgStatus.IdleTimeoutMin != 15 {
		t.Fatalf("unexpected configure status: %+v", cfgStatus)
	}

	// 3. Engage lock -> must wipe in-memory session secrets AND revoke active DB sessions!
	lockAny, err := callLock("security.lock.lock", map[string]any{})
	if err != nil {
		t.Fatalf("security.lock.lock failed: %v", err)
	}
	var lockRes SecurityLockLockResult
	mustUnmarshal(t, lockAny, &lockRes)
	if !lockRes.Locked || lockRes.ClearedSessionSecrets < 1 {
		t.Fatalf("expected locked=true and clearedSessionSecrets>=1, got %+v", lockRes)
	}
	if !st.IsAppLocked() {
		t.Fatalf("expected store.IsAppLocked() == true")
	}

	// 4. While locked, db.* RPCs must be blocked with APP_LOCKED!
	_, err = callRPC(t, svc, "db.connection.list", map[string]any{})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "APP_LOCKED" {
		t.Fatalf("expected APP_LOCKED on db.connection.list while locked, got %v", err)
	}

	// 5. Wrong password unlock returns unlocked: false + remainingAttempts: 4.
	wrongAny, err := callLock("security.lock.unlock", map[string]any{"password": "wrong-password"})
	if err != nil {
		t.Fatalf("security.lock.unlock wrong failed: %v", err)
	}
	var wrongRes SecurityLockUnlockResult
	mustUnmarshal(t, wrongAny, &wrongRes)
	if wrongRes.Unlocked || wrongRes.RemainingAttempts == nil || *wrongRes.RemainingAttempts != 4 {
		t.Fatalf("expected unlocked=false remainingAttempts=4, got %+v", wrongRes)
	}

	// 6. Correct password unlocks and restores full DB operations (and previous session was revoked).
	okAny, err := callLock("security.lock.unlock", map[string]any{"password": masterPass})
	if err != nil {
		t.Fatalf("security.lock.unlock valid failed: %v", err)
	}
	var okRes SecurityLockUnlockResult
	mustUnmarshal(t, okAny, &okRes)
	if !okRes.Unlocked || okRes.RemainingAttempts != nil || okRes.LockoutUntil != "" {
		t.Fatalf("expected clean unlock, got %+v", okRes)
	}
	if st.IsAppLocked() {
		t.Fatalf("expected store.IsAppLocked() == false after unlock")
	}

	// Verify previously open session was revoked during lock.
	listSessAny, err := callRPC(t, svc, "db.session.list", map[string]any{})
	if err != nil {
		t.Fatalf("db.session.list after unlock failed: %v", err)
	}
	var sessList []map[string]any
	mustUnmarshal(t, listSessAny, &sessList)
	if len(sessList) != 0 {
		t.Fatalf("expected 0 active sessions after lock revocation, got %d", len(sessList))
	}

	// Verify a new DB session can be opened cleanly after unlock (session.Manager still operational!).
	newSessAny, err := callRPC(t, svc, "db.session.open", map[string]any{"connectionId": conn.ID})
	if err != nil {
		t.Fatalf("db.session.open after unlock failed: %v", err)
	}
	var newSess struct {
		SessionID string `json:"sessionId"`
	}
	mustUnmarshal(t, newSessAny, &newSess)
	if newSess.SessionID == "" {
		t.Fatalf("expected new sessionId after unlock")
	}
}
