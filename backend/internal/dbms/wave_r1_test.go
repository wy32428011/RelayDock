package dbms

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/zalando/go-keyring"
	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/monitor"
	"remoteinstaller.local/core/internal/dbms/netx"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func TestAll148DbMethodsDispatched(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)
	all148 := []string{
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
	}
	if len(all148) != 148 {
		t.Fatalf("expected 148 db.* methods, got %d", len(all148))
	}
	seen := make(map[string]bool, len(all148))
	for _, m := range all148 {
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

func TestWaveR1PresetsLintProfileConsoleAndSlowQueriesRPC(t *testing.T) {
	ctx := context.Background()
	svc, st, _, workDir := setupP3Service(t)

	// 1. db.connection.presets
	rawPresets, err := svc.Handle(ctx, "db.connection.presets", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("db.connection.presets failed: %v", err)
	}
	presetsRes := decodeAs[ConnectionPresetsResult](t, rawPresets)
	if len(presetsRes.Presets) < 10 {
		t.Fatalf("expected >=10 cloud presets, got %d", len(presetsRes.Presets))
	}
	presetIDs := map[string]bool{}
	for _, p := range presetsRes.Presets {
		presetIDs[p.ID] = true
	}
	for _, want := range []string{"aws-rds-mysql", "aliyun-rds-mysql", "tencent-tdsql-mysql", "huawei-gaussdb", "azure-sql", "mongodb-atlas", "tidb-cloud", "clickhouse-cloud"} {
		if !presetIDs[want] {
			t.Errorf("missing expected cloud preset %q", want)
		}
	}

	// 2. db.query.lint
	rawLint, err := svc.Handle(ctx, "db.query.lint", json.RawMessage(`{"engine":"postgresql","sql":"SELECT * FROM users;\nUPDATE users SET name = 'x';"}`))
	if err != nil {
		t.Fatalf("db.query.lint failed: %v", err)
	}
	lintRes := decodeAs[struct {
		Diagnostics []sqlutil.Diagnostic `json:"diagnostics"`
	}](t, rawLint)
	if len(lintRes.Diagnostics) < 2 {
		t.Fatalf("expected >=2 lint diagnostics, got %+v", lintRes.Diagnostics)
	}

	// Setup a real SQLite database for profile, console, and slowQueries RPC tests
	dbPath := filepath.Join(workDir, "r1_studio.sqlite")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`
		CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, role TEXT);
		INSERT INTO users VALUES (1, 'Alice', 'admin'), (2, 'Bob', 'ops');
	`)
	if err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	conn := createSQLiteConn(t, st, "R1 SQLite", dbPath, "dev", false)
	roConn := createSQLiteConn(t, st, "R1 SQLite RO", dbPath, "prod", true)

	openRaw, err := svc.Handle(ctx, "db.session.open", json.RawMessage(`{"connectionId":"`+conn.ID+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	sess := decodeAs[struct {
		SessionID string `json:"sessionId"`
	}](t, openRaw)

	// 3. db.query.profile (SQLite + MySQL SHOW PROFILE parser)
	profRaw, err := svc.Handle(ctx, "db.query.profile", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","sql":"SELECT id, name FROM users ORDER BY id","analyze":true}`))
	if err != nil {
		t.Fatalf("db.query.profile failed: %v", err)
	}
	profRes := decodeAs[driver.QueryProfileResult](t, profRaw)
	if profRes.Engine != "sqlite" || len(profRes.Stages) < 2 || profRes.PlanningTimeMs == nil || profRes.ExecutionTimeMs == nil {
		t.Fatalf("unexpected sqlite profile result: %+v", profRes)
	}
	if profRes.StatusDelta["Rows_processed"] != 2 {
		t.Fatalf("expected Rows_processed=2, got %+v", profRes.StatusDelta)
	}

	myStages := ParseMySQLProfileRows(
		[]driver.QueryColumn{{Name: "Status"}, {Name: "Duration"}, {Name: "CPU_user"}, {Name: "Source_function"}},
		[][]any{{"starting", 0.00012, 0.0001, "dispatch_command"}, {"executing", 0.0045, 0.003, "Query_expression::execute"}},
	)
	if len(myStages) != 2 || myStages[1].Status != "executing" || myStages[1].CPUUserSec == nil || *myStages[1].CPUUserSec != 0.003 {
		t.Fatalf("unexpected parsed MySQL profile stages: %+v", myStages)
	}

	// 4. db.console.exec (\dt, \d users, \l, \timing, SELECT, dangerous guard, readOnly guard)
	dtRaw, err := svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"\\dt"}`))
	if err != nil {
		t.Fatalf("console \\dt failed: %v", err)
	}
	dtRes := decodeAs[ConsoleExecResult](t, dtRaw)
	if !dtRes.IsMetaCommand || len(dtRes.Rows) != 1 || dtRes.Rows[0][1] != "users" {
		t.Fatalf("unexpected \\dt console result: %+v", dtRes)
	}

	dRaw, err := svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"\\d users"}`))
	if err != nil {
		t.Fatalf("console \\d users failed: %v", err)
	}
	dRes := decodeAs[ConsoleExecResult](t, dRaw)
	if !dRes.IsMetaCommand || len(dRes.Rows) != 3 {
		t.Fatalf("unexpected \\d users console result: %+v", dRes)
	}

	// \timing toggle + SELECT
	_, err = svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"\\timing on"}`))
	if err != nil {
		t.Fatal(err)
	}
	selRaw, err := svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"SELECT name FROM users WHERE id = 1"}`))
	if err != nil {
		t.Fatal(err)
	}
	selRes := decodeAs[ConsoleExecResult](t, selRaw)
	if len(selRes.Rows) != 1 || selRes.Rows[0][0] != "Alice" || !strings.Contains(strings.Join(selRes.OutputLines, "\n"), "耗时：") {
		t.Fatalf("unexpected console SELECT result: %+v", selRes)
	}

	// Dangerous DELETE without WHERE blocked unless confirmed=true
	_, err = svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"DELETE FROM users"}`))
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_CONFIRM_REQUIRED" {
		t.Fatalf("expected DB_CONFIRM_REQUIRED on unconfirmed DELETE, got %v", err)
	}

	// Read-only session blocks writes in console
	roRaw, err := svc.Handle(ctx, "db.session.open", json.RawMessage(`{"connectionId":"`+roConn.ID+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	roSess := decodeAs[struct {
		SessionID string `json:"sessionId"`
	}](t, roRaw)
	_, err = svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+roSess.SessionID+`","input":"INSERT INTO users VALUES (3, 'Eve', 'guest')"}`))
	if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY on read-only console write, got %v", err)
	}

	// MongoDB mongosh shell parser tests
	mFind, err := ParseMongoShellCommand(`db.orders.find({status: 'paid', total: {$gt: 100}}).sort({createdAt: -1}).limit(20)`)
	if err != nil || mFind.collection != "orders" || mFind.method != "find" || mFind.limit != 20 {
		t.Fatalf("unexpected parsed mongo find command: %+v, err=%v", mFind, err)
	}
	if !json.Valid([]byte(normalizeRelaxedJSON(mFind.argsRaw[0]))) || !json.Valid([]byte(mFind.sortJSON)) {
		t.Fatalf("normalized mongo JSON invalid: filter=%q sort=%q", normalizeRelaxedJSON(mFind.argsRaw[0]), mFind.sortJSON)
	}
	if mUse, err := ParseMongoShellCommand("use analytics;"); err != nil || mUse.kind != "use" || mUse.dbName != "analytics" {
		t.Fatalf("unexpected parsed mongo use command: %+v, err=%v", mUse, err)
	}

	// 5. db.monitor.slowQueries aggregates local query history by SQL fingerprint
	_, _ = st.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
		ConnectionID: conn.ID, ConnectionName: conn.Name, Engine: "sqlite",
		SQLPreview: "SELECT id, name FROM users WHERE id = 1", Status: "succeeded", ElapsedMs: 120,
	})
	_, _ = st.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
		ConnectionID: conn.ID, ConnectionName: conn.Name, Engine: "sqlite",
		SQLPreview: "SELECT id, name FROM users WHERE id = 2", Status: "succeeded", ElapsedMs: 240,
	})
	_, _ = st.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
		ConnectionID: conn.ID, ConnectionName: conn.Name, Engine: "sqlite",
		SQLPreview: "SELECT 1", Status: "succeeded", ElapsedMs: 2,
	})

	slowRaw, err := svc.Handle(ctx, "db.monitor.slowQueries", json.RawMessage(`{"connectionId":"`+conn.ID+`","limit":10,"minDurationMs":50}`))
	if err != nil {
		t.Fatalf("db.monitor.slowQueries failed: %v", err)
	}
	slowRes := decodeAs[monitor.SlowQueriesResult](t, slowRaw)
	if slowRes.Source != "local_query_history" || len(slowRes.Items) != 1 {
		t.Fatalf("unexpected slowQueries result: %+v", slowRes)
	}
	if slowRes.Items[0].Count != 2 || slowRes.Items[0].TotalTimeMs != 360 || slowRes.Items[0].AvgTimeMs != 180 || slowRes.Items[0].MaxTimeMs != 240 {
		t.Fatalf("unexpected aggregated slow query stats: %+v", slowRes.Items[0])
	}
	if slowRes.Items[0].DigestSQL != "SELECT id, name FROM users WHERE id = ?" {
		t.Fatalf("unexpected slow query digest SQL: %q", slowRes.Items[0].DigestSQL)
	}
}

func TestWaveR1HTTPTunnelProxySecretsAndDatabaseFiltersRPC(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()
	svc, st, _, _ := setupP3Service(t)

	// Start a mock Navicat binary ntunnel HTTP server returning databases + query rows
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer ht-secret-abc" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		_ = r.ParseForm()
		dec := func(v string) string {
			if r.Form.Get("encodeBase64") == "1" {
				if b, err := base64.StdEncoding.DecodeString(v); err == nil {
					return string(b)
				}
			}
			return v
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		switch r.Form.Get("actn") {
		case "C", "P":
			_, _ = w.Write(netx.EncodeNavicatBinaryConnInfo(0, "tunnel-host", "10", "8.0.36-http", ""))
		case "Q":
			q := strings.ToUpper(strings.TrimSpace(dec(r.Form.Get("q[]"))))
			if q == "SHOW DATABASES" {
				_, _ = w.Write(netx.EncodeNavicatBinaryResultSet(0, "", 0, 0,
					[]netx.HTTPTunnelColumn{{Name: "Database"}},
					[][]any{{"information_schema"}, {"mysql"}, {"performance_schema"}, {"sys"}, {"app_prod"}, {"app_staging"}, {"blocked_db"}},
				))
				return
			}
			_, _ = w.Write(netx.EncodeNavicatBinaryResultSet(0, "", 0, 0,
				[]netx.HTTPTunnelColumn{{Name: "answer"}},
				[][]any{{"hello-from-http-tunnel"}},
			))
		}
	}))
	defer srv.Close()

	// 1. Probe + Save HTTP tunnel connection with Base64 + Bearer secret + hideSystemDatabases + databaseBlacklist + cloudPreset
	probePayload, _ := json.Marshal(map[string]any{
		"connection": map[string]any{
			"name":                "MySQL via HTTP Tunnel",
			"engine":              "mysql",
			"host":                "127.0.0.1",
			"port":                3306,
			"username":            "root",
			"password":            "dbpass",
			"transportMode":       "http_tunnel",
			"tlsMode":             "disabled",
			"hideSystemDatabases": true,
			"cloudPreset":         "aliyun-rds-mysql",
			"options": map[string]any{
				"databaseBlacklist": []string{"blocked_db"},
			},
			"httpTunnel": map[string]any{
				"url":               srv.URL + "/ntunnel_mysql.php",
				"authMode":          "bearer",
				"secret":            "ht-secret-abc",
				"allowInsecureHttp": true,
				"scriptType":        "php",
				"encoding":          "utf8mb4",
				"useBase64":         true,
			},
		},
	})
	probeRaw, err := svc.Handle(ctx, "db.connection.probe", probePayload)
	if err != nil {
		t.Fatalf("http_tunnel probe failed: %v", err)
	}
	probeRes := decodeAs[probeReadyResult](t, probeRaw)
	if probeRes.State != "ready" || probeRes.ServerVersion != "8.0.36-http" {
		t.Fatalf("unexpected http_tunnel probe result: %+v", probeRes)
	}

	savePayload, _ := json.Marshal(map[string]any{
		"probeId":       probeRes.ProbeID,
		"proxyPassword": "ProxySecret#2026",
		"connection": map[string]any{
			"name": "MySQL via HTTP Tunnel Saved",
			"proxy": map[string]any{
				"enabled":  false,
				"scheme":   "socks5",
				"host":     "127.0.0.1",
				"port":     1080,
				"username": "proxy-user",
			},
		},
	})
	saveRaw, err := svc.Handle(ctx, "db.connection.save", savePayload)
	if err != nil {
		t.Fatalf("http_tunnel save failed: %v", err)
	}
	savedView := decodeAs[ConnectionView](t, saveRaw)
	if savedView.HttpTunnel == nil || !savedView.HttpTunnel.AuthSet || !savedView.HttpTunnel.UseBase64 || savedView.HttpTunnel.ScriptType != "php" {
		t.Fatalf("unexpected saved httpTunnel view: %+v", savedView.HttpTunnel)
	}
	if !savedView.HideSystemDatabases || savedView.CloudPreset != "aliyun-rds-mysql" {
		t.Fatalf("hideSystemDatabases/cloudPreset not persisted: %+v", savedView)
	}
	if savedView.Proxy == nil || !savedView.Proxy.HasPassword || savedView.Proxy.Scheme != "socks5" {
		t.Fatalf("unexpected saved proxy view: %+v", savedView.Proxy)
	}

	// Verify raw SQLite options_json contains NO plaintext proxyPassword!
	rawModel, err := st.GetDbConnection(ctx, savedView.ID)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawModel.OptionsJSON), "ProxySecret#2026") {
		t.Fatalf("LEAK: proxy password stored in options_json: %s", string(rawModel.OptionsJSON))
	}
	if sec, ok, err := st.ReadDbConnectionProxySecret(ctx, savedView.ID); err != nil || !ok || sec != "ProxySecret#2026" {
		t.Fatalf("ReadDbConnectionProxySecret failed: sec=%q ok=%v err=%v", sec, ok, err)
	}

	// 2. Open session over saved HTTP tunnel (must load HttpTunnelAuth from vault!) + execute query
	sessRaw, err := svc.Handle(ctx, "db.session.open", json.RawMessage(`{"connectionId":"`+savedView.ID+`"}`))
	if err != nil {
		t.Fatalf("http_tunnel session.open failed: %v", err)
	}
	sess := decodeAs[struct {
		SessionID string `json:"sessionId"`
	}](t, sessRaw)

	consRaw, err := svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"SELECT 1"}`))
	if err != nil {
		t.Fatalf("http_tunnel console query failed: %v", err)
	}
	consRes := decodeAs[ConsoleExecResult](t, consRaw)
	if len(consRes.Rows) != 1 || consRes.Rows[0][0] != "hello-from-http-tunnel" {
		t.Fatalf("unexpected http_tunnel console rows: %+v", consRes)
	}

	// 3. db.meta.listObjects(kind="database") enforces hideSystemDatabases + databaseBlacklist!
	dbListRaw, err := svc.Handle(ctx, "db.meta.listObjects", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","kind":"database"}`))
	if err != nil {
		t.Fatalf("db.meta.listObjects(database) failed: %v", err)
	}
	dbList := decodeAs[struct {
		Items []driver.ObjectSummary `json:"items"`
		Total int                    `json:"total"`
	}](t, dbListRaw)
	if dbList.Total != 2 || len(dbList.Items) != 2 || dbList.Items[0].Name != "app_prod" || dbList.Items[1].Name != "app_staging" {
		t.Fatalf("expected filtered databases [app_prod app_staging], got %+v", dbList)
	}

	// 4. Clear proxyPassword via clearProxyPassword=true
	clearPayload, _ := json.Marshal(map[string]any{
		"clearProxyPassword": true,
		"connection": map[string]any{
			"id":            savedView.ID,
			"name":          savedView.Name,
			"engine":        "mysql",
			"transportMode": "http_tunnel",
			"httpTunnel": map[string]any{
				"url":               srv.URL + "/ntunnel_mysql.php",
				"allowInsecureHttp": true,
			},
		},
	})
	clearedRaw, err := svc.Handle(ctx, "db.connection.save", clearPayload)
	if err != nil {
		t.Fatalf("clearProxyPassword save failed: %v", err)
	}
	clearedView := decodeAs[ConnectionView](t, clearedRaw)
	if clearedView.Proxy != nil && clearedView.Proxy.HasPassword {
		t.Fatalf("expected HasPassword=false after clearProxyPassword, got %+v", clearedView.Proxy)
	}

	// 5. Clearing databaseBlacklist by saving empty options: {} must persist cleared list (P2-#1)
	clearOptsPayload, _ := json.Marshal(map[string]any{
		"connection": map[string]any{
			"id":                  savedView.ID,
			"name":                savedView.Name,
			"engine":              "mysql",
			"transportMode":       "http_tunnel",
			"hideSystemDatabases": true,
			"options":             map[string]any{},
			"httpTunnel": map[string]any{
				"url":               srv.URL + "/ntunnel_mysql.php",
				"allowInsecureHttp": true,
			},
		},
	})
	if _, err := svc.Handle(ctx, "db.connection.save", clearOptsPayload); err != nil {
		t.Fatalf("clearing databaseBlacklist via empty options failed: %v", err)
	}
	dbListAfterClearRaw, err := svc.Handle(ctx, "db.meta.listObjects", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","kind":"database"}`))
	if err != nil {
		t.Fatalf("db.meta.listObjects after clearing blacklist failed: %v", err)
	}
	dbListAfterClear := decodeAs[struct {
		Items []driver.ObjectSummary `json:"items"`
		Total int                    `json:"total"`
	}](t, dbListAfterClearRaw)
	if dbListAfterClear.Total != 3 {
		t.Fatalf("expected blocked_db restored after clearing blacklist (total=3), got %+v", dbListAfterClear)
	}
}

func TestWaveR1ProfileWriteGuardAndSQLiteRestoreSessionRelease(t *testing.T) {
	ctx := context.Background()
	svc, st, _, workDir := setupP3Service(t)

	dbPath := filepath.Join(workDir, "guard_restore.sqlite")
	rawDB, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := rawDB.Exec(`CREATE TABLE kv (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO kv VALUES (1, 'orig-1');`); err != nil {
		t.Fatal(err)
	}
	_ = rawDB.Close()

	conn := createSQLiteConn(t, st, "Guard Restore SQLite", dbPath, "dev", false)
	openRaw, err := svc.Handle(ctx, "db.session.open", json.RawMessage(`{"connectionId":"`+conn.ID+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	sess := decodeAs[struct {
		SessionID string `json:"sessionId"`
	}](t, openRaw)

	// Populate MetaPool as well so we verify both PinnedSession AND MetaPool handles are released on restore.
	if _, err := svc.Handle(ctx, "db.meta.listObjects", json.RawMessage(`{"connectionId":"`+conn.ID+`","kind":"table"}`)); err != nil {
		t.Fatal(err)
	}

	// P1-#2: db.query.profile MUST reject UPDATE, DELETE, DROP (both analyze:true and analyze:false) with DB_PROFILE_WRITE_FORBIDDEN
	for _, tc := range []struct {
		sql     string
		analyze bool
	}{
		{"UPDATE kv SET val = 'hacked' WHERE id = 1", true},
		{"UPDATE kv SET val = 'hacked' WHERE id = 1", false},
		{"DELETE FROM kv", true},
		{"DROP TABLE kv", true},
		{"DROP TABLE kv", false},
	} {
		req, _ := json.Marshal(map[string]any{
			"sessionId": sess.SessionID,
			"sql":       tc.sql,
			"analyze":   tc.analyze,
		})
		_, err := svc.Handle(ctx, "db.query.profile", req)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_PROFILE_WRITE_FORBIDDEN" {
			t.Fatalf("expected DB_PROFILE_WRITE_FORBIDDEN for %q (analyze=%v), got %v", tc.sql, tc.analyze, err)
		}
	}

	// Verify DB is completely untouched after rejected profile attempts
	chkRaw, err := svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"SELECT val FROM kv WHERE id = 1"}`))
	if err != nil {
		t.Fatal(err)
	}
	chkRes := decodeAs[ConsoleExecResult](t, chkRaw)
	if len(chkRes.Rows) != 1 || chkRes.Rows[0][0] != "orig-1" {
		t.Fatalf("DB mutated despite DB_PROFILE_WRITE_FORBIDDEN: %+v", chkRes)
	}

	// P1-#1: SQLite physical backup -> mutate via open session -> physical restore -> old session MUST be closed & new session reads orig-1!
	bakReq, _ := json.Marshal(map[string]any{
		"kind":               "backup",
		"requestKey":         "r1-sess-rel-bak",
		"sourceConnectionId": conn.ID,
		"backupOptions":      map[string]any{"format": "sqlite_file"},
	})
	bakStartRaw, err := svc.Handle(ctx, "db.job.start", bakReq)
	if err != nil {
		t.Fatalf("backup job start failed: %v", err)
	}
	bakJobWrap := decodeAs[struct {
		Job state.DbJob `json:"job"`
	}](t, bakStartRaw)
	bakDone := waitDbJobTerminal(t, st, bakJobWrap.Job.ID, state.DbJobStateSucceeded)
	var bakSummary struct {
		BackupID string `json:"backupId"`
	}
	if err := json.Unmarshal(bakDone.SummaryJSON, &bakSummary); err != nil || bakSummary.BackupID == "" {
		t.Fatalf("missing backupId in backup summary: %s", string(bakDone.SummaryJSON))
	}

	// Mutate row via active open session
	if _, err := svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"UPDATE kv SET val = 'mutated-1' WHERE id = 1"}`)); err != nil {
		t.Fatalf("mutate via open session failed: %v", err)
	}

	// Run physical restore while sess.SessionID is STILL OPEN
	resReq, _ := json.Marshal(map[string]any{
		"kind":               "restore",
		"requestKey":         "r1-sess-rel-res",
		"targetConnectionId": conn.ID,
		"confirmed":          true,
		"restoreOptions":     map[string]any{"backupId": bakSummary.BackupID, "mode": "execute"},
	})
	resStartRaw, err := svc.Handle(ctx, "db.job.start", resReq)
	if err != nil {
		t.Fatalf("restore job start failed: %v", err)
	}
	resJobWrap := decodeAs[struct {
		Job state.DbJob `json:"job"`
	}](t, resStartRaw)
	waitDbJobTerminal(t, st, resJobWrap.Job.ID, state.DbJobStateSucceeded)

	// Old session MUST now be closed (DB_SESSION_NOT_FOUND) rather than reading stale unlinked inode!
	_, err = svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess.SessionID+`","input":"SELECT val FROM kv WHERE id = 1"}`))
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_SESSION_NOT_FOUND" {
		t.Fatalf("expected old session to be closed (DB_SESSION_NOT_FOUND) after sqlite_file restore, got %v", err)
	}

	// Opening a new session reads the restored original data ('orig-1')
	openRaw2, err := svc.Handle(ctx, "db.session.open", json.RawMessage(`{"connectionId":"`+conn.ID+`"}`))
	if err != nil {
		t.Fatal(err)
	}
	sess2 := decodeAs[struct {
		SessionID string `json:"sessionId"`
	}](t, openRaw2)
	afterRaw, err := svc.Handle(ctx, "db.console.exec", json.RawMessage(`{"sessionId":"`+sess2.SessionID+`","input":"SELECT val FROM kv WHERE id = 1"}`))
	if err != nil {
		t.Fatal(err)
	}
	afterRes := decodeAs[ConsoleExecResult](t, afterRaw)
	if len(afterRes.Rows) != 1 || afterRes.Rows[0][0] != "orig-1" {
		t.Fatalf("expected restored value 'orig-1', got %+v", afterRes)
	}
}

func waitDbJobTerminal(t *testing.T, st *state.Store, jobID, wantState string) state.DbJob {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		j, err := st.GetDbJob(context.Background(), jobID)
		if err != nil {
			t.Fatal(err)
		}
		switch j.State {
		case state.DbJobStateSucceeded, state.DbJobStateWarning, state.DbJobStateFailed, state.DbJobStateCancelled, state.DbJobStateInterrupted:
			if j.State != wantState {
				t.Fatalf("job %s ended in state %q (want %q): msg=%q", jobID, j.State, wantState, j.Message)
			}
			return j
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for job %s", jobID)
	return state.DbJob{}
}
