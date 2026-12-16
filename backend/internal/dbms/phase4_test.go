package dbms

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/dbms/automation"
	"remoteinstaller.local/core/internal/dbms/bi"
	"remoteinstaller.local/core/internal/dbms/modeler"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func TestAll129DbMethodsDispatched(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)
	all129 := []string{
		// Phase 1 (47)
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
		// Phase 2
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
	}
	if len(all129) != 129 {
		t.Fatalf("expected 129 db.* methods, got %d", len(all129))
	}
	seen := make(map[string]bool, len(all129))
	for _, m := range all129 {
		if seen[m] {
			t.Fatalf("duplicate method %q in test list", m)
		}
		seen[m] = true
		_, err := svc.Handle(context.Background(), m, json.RawMessage(`{}`))
		var fault *rpc.Fault
		if errors.As(err, &fault) && fault.Code == "UNKNOWN_METHOD" {
			t.Errorf("method %q returned UNKNOWN_METHOD", m)
		}
	}
}

func TestPhase4ModelSyncPlanToSchemaSyncJobEndToEnd(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	// Source model parsed from SQL via RPC db.model.reverseFromSql
	revRaw, err := svc.Handle(ctx, "db.model.reverseFromSql", mustJSON(t, map[string]any{
		"name":         "订单建模同步测试",
		"targetEngine": "sqlite",
		"sqlText": `
CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code VARCHAR(32) NOT NULL UNIQUE
);
CREATE TABLE invoices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  total DECIMAL(10,2) NOT NULL
);`,
	}))
	if err != nil {
		t.Fatalf("db.model.reverseFromSql failed: %v", err)
	}
	rev := decodeAs[modeler.ReverseResult](t, revRaw)
	if rev.TableCount != 2 || rev.RelationCount != 1 {
		t.Fatalf("unexpected reverse result: %+v", rev)
	}

	// Empty live target SQLite database
	tgtPath := filepath.Join(workDir, "model_sync_target.db")
	execSQLite(t, tgtPath, `CREATE TABLE accounts (id INTEGER PRIMARY KEY AUTOINCREMENT, code VARCHAR(32) NOT NULL);`)
	tgtConn := createSQLiteConn(t, st, "目标 SQLite", tgtPath, "dev", false)

	// Compute model_to_db syncPlan via RPC
	planRaw, err := svc.Handle(ctx, "db.model.syncPlan", mustJSON(t, map[string]any{
		"modelId":      rev.Model.ID,
		"connectionId": tgtConn.ID,
		"direction":    "model_to_db",
	}))
	if err != nil {
		t.Fatalf("db.model.syncPlan failed: %v", err)
	}
	plan := decodeAs[modeler.SyncPlanResult](t, planRaw)
	if plan.PlanID == "" || len(plan.Items) == 0 {
		t.Fatalf("expected non-empty planId and diff items, got %+v", plan)
	}

	// Execute model_to_db plan via downstream schema_sync job!
	startRaw, err := svc.Handle(ctx, "db.job.start", mustJSON(t, map[string]any{
		"kind":               "schema_sync",
		"requestKey":         "model-sync-job-1",
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"schemaSyncOptions": map[string]any{
			"planId": plan.PlanID,
		},
	}))
	if err != nil {
		t.Fatalf("db.job.start(schema_sync from model plan) failed: %v", err)
	}
	startRes := decodeAs[struct {
		JobID string `json:"jobId"`
	}](t, startRaw)
	term := waitJobTerminal(t, col, startRes.JobID)
	if term.State != state.DbJobStateSucceeded {
		t.Fatalf("expected schema_sync from model plan to succeed, got state=%s msg=%s", term.State, term.Message)
	}

	// Verify invoices table now exists in live SQLite target DB!
	cnt := querySQLiteInt(t, tgtPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='invoices'`)
	if cnt != 1 {
		t.Fatalf("expected invoices table created by schema_sync, got count=%d", cnt)
	}
}

func TestPhase4BIAndAutomationRPCEndToEnd(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupP3Service(t)

	dbPath := filepath.Join(workDir, "p4_e2e.db")
	execSQLite(t, dbPath,
		`CREATE TABLE metrics (id INTEGER PRIMARY KEY AUTOINCREMENT, category TEXT NOT NULL, val INTEGER NOT NULL);`,
		`INSERT INTO metrics (category, val) VALUES ('A', 10), ('A', 20), ('B', 5);`,
	)
	conn := createSQLiteConn(t, st, "P4 SQLite", dbPath, "dev", false)

	// BI RPCs: workspace -> datasource -> query -> dashboard
	wsRaw, err := svc.Handle(ctx, "db.bi.workspace.save", mustJSON(t, map[string]any{
		"workspace": map[string]any{"name": "核心看板"},
	}))
	if err != nil {
		t.Fatalf("db.bi.workspace.save failed: %v", err)
	}
	ws := decodeAs[struct {
		Workspace bi.Workspace `json:"workspace"`
	}](t, wsRaw).Workspace

	qRaw, err := svc.Handle(ctx, "db.bi.datasource.query", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"sourceType":   "db_table",
		"table":        "metrics",
		"groupBy":      []string{"category"},
		"aggregations": []map[string]any{{"field": "val", "op": "sum", "alias": "total"}},
	}))
	if err != nil {
		t.Fatalf("db.bi.datasource.query failed: %v", err)
	}
	qRes := decodeAs[bi.DatasourceQueryResult](t, qRaw)
	if len(qRes.Rows) != 2 {
		t.Fatalf("expected 2 grouped BI rows, got %+v", qRes.Rows)
	}

	// BI write query must return DB_BI_QUERY_FORBIDDEN via RPC
	_, err = svc.Handle(ctx, "db.bi.datasource.query", mustJSON(t, map[string]any{
		"connectionId": conn.ID,
		"sourceType":   "db_query",
		"sql":          "DROP TABLE metrics",
	}))
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_BI_QUERY_FORBIDDEN" {
		t.Fatalf("expected DB_BI_QUERY_FORBIDDEN, got %v", err)
	}
	_ = ws

	// Automation RPCs: saved_query -> batch.save -> batch.runNow -> schedule.runs
	sq, err := st.SaveDbSavedQuery(ctx, state.DbSavedQuery{
		ConnectionID: conn.ID,
		Title:        "追加指标",
		Engine:       "sqlite",
		SQLText:      `INSERT INTO metrics (category, val) VALUES ('C', 99);`,
	})
	if err != nil {
		t.Fatal(err)
	}
	batchRaw, err := svc.Handle(ctx, "db.automation.batch.save", mustJSON(t, map[string]any{
		"batch": map[string]any{
			"name":    "E2E 批处理",
			"onError": "stop",
			"steps":   []map[string]any{{"id": "step-1", "name": "写入 C", "kind": "saved_query", "savedQueryId": sq.ID}},
		},
	}))
	if err != nil {
		t.Fatalf("db.automation.batch.save failed: %v", err)
	}
	batch := decodeAs[struct {
		Batch automation.Batch `json:"batch"`
	}](t, batchRaw).Batch

	runRaw, err := svc.Handle(ctx, "db.automation.batch.runNow", mustJSON(t, map[string]any{
		"batchId":   batch.ID,
		"confirmed": true,
	}))
	if err != nil {
		t.Fatalf("db.automation.batch.runNow failed: %v", err)
	}
	runRes := decodeAs[struct {
		RunID string `json:"runId"`
	}](t, runRaw)

	ev := col.waitFor(t, 10*time.Second, func(e rpc.Event) bool {
		if e.Topic != "db.automation.run" || e.TaskID != runRes.RunID {
			return false
		}
		d := decodeAs[automation.RunEventData](t, e.Data)
		return d.State == "succeeded" || d.State == "failed"
	})
	evData := decodeAs[automation.RunEventData](t, ev.Data)
	if evData.State != "succeeded" || ev.Seq < 1 {
		t.Fatalf("unexpected automation run event: seq=%d data=%+v", ev.Seq, evData)
	}

	runsRaw, err := svc.Handle(ctx, "db.automation.schedule.runs", mustJSON(t, map[string]any{
		"batchId": batch.ID,
		"limit":   10,
	}))
	if err != nil {
		t.Fatalf("db.automation.schedule.runs failed: %v", err)
	}
	runsResp := decodeAs[struct {
		Runs []automation.Run `json:"runs"`
	}](t, runsRaw)
	if len(runsResp.Runs) != 1 || runsResp.Runs[0].State != "succeeded" {
		t.Fatalf("expected 1 succeeded run in history, got %+v", runsResp.Runs)
	}
}
