package dbms

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/zalando/go-keyring"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/es"
	"remoteinstaller.local/core/internal/dbms/modeler"
	"remoteinstaller.local/core/internal/dbms/monitor"
	"remoteinstaller.local/core/internal/dbms/workspace"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func TestAll143DbMethodsDispatched(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)
	all143 := []string{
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
	}
	if len(all143) != 143 {
		t.Fatalf("expected 143 db.* methods, got %d", len(all143))
	}
	seen := make(map[string]bool, len(all143))
	for _, m := range all143 {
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

func TestPhase5DriverCatalogDiscoveryAndDM8ModelingRPC(t *testing.T) {
	ctx := context.Background()
	svc, st, _, _ := setupP3Service(t)

	// 1. db.driver.catalog returns all 16 engines
	rawCat, err := svc.Handle(ctx, "db.driver.catalog", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("db.driver.catalog failed: %v", err)
	}
	catRes := decodeAs[struct {
		Drivers []driver.DriverDescriptor `json:"drivers"`
	}](t, rawCat)
	if len(catRes.Drivers) != 16 {
		t.Fatalf("expected 16 drivers, got %d", len(catRes.Drivers))
	}

	// 2. discovery mapCatalogAppToEngine & classifyDockerImage cover all new engines
	for _, app := range []struct{ id, wantEng string }{
		{"mongodb", "mongodb"},
		{"elasticsearch", "elasticsearch"},
		{"postgresql", "postgresql"},
		{"mysql", "mysql"},
	} {
		eng, _, ok := mapCatalogAppToEngine(app.id)
		if !ok || eng != app.wantEng {
			t.Fatalf("mapCatalogAppToEngine(%q) = (%q,%v), want %q", app.id, eng, ok, app.wantEng)
		}
	}
	for _, img := range []struct {
		image, wantEng string
		wantPort       int
	}{
		{"clickhouse/clickhouse-server:24.8", "clickhouse", 8123},
		{"pingcap/tidb:v8.1.0", "tidb", 4000},
		{"oceanbase/oceanbase-ce:4.2", "oceanbase_mysql", 2881},
		{"docker.elastic.co/elasticsearch/elasticsearch:8.15.0", "elasticsearch", 9200},
		{"postgres:16.4", "postgresql", 5432},
		{"mongo:7.0.14", "mongodb", 27017},
	} {
		eng, _, port := classifyDockerImage(img.image)
		if eng != img.wantEng || port != img.wantPort {
			t.Fatalf("classifyDockerImage(%q) = (%q,%d), want (%q,%d)", img.image, eng, port, img.wantEng, img.wantPort)
		}
	}

	// 3. DM8 connection can be saved & used for ForwardDDL, while live probe returns DB_ENGINE_UNSUPPORTED
	savedDM, err := svc.Handle(ctx, "db.connection.save", mustJSON(t, map[string]any{
		"connection": map[string]any{
			"name":          "达梦设计库",
			"engine":        "dm",
			"host":          "10.0.0.50",
			"port":          5236,
			"username":      "SYSDBA",
			"transportMode": "direct",
		},
	}))
	if err != nil {
		t.Fatalf("saving DM8 connection failed: %v", err)
	}
	dmView := decodeAs[ConnectionView](t, savedDM)
	if dmView.Engine != "dm" || dmView.Port != 5236 {
		t.Fatalf("unexpected DM8 view: %+v", dmView)
	}
	if _, err := svc.Handle(ctx, "db.connection.probe", mustJSON(t, map[string]any{"connectionId": dmView.ID})); err == nil {
		t.Fatal("expected DM8 probe to return DB_ENGINE_UNSUPPORTED")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_ENGINE_UNSUPPORTED" {
			t.Fatalf("expected DB_ENGINE_UNSUPPORTED for DM8 probe, got %v", err)
		}
	}

	ddlRaw, err := svc.Handle(ctx, "db.model.forwardDDL", mustJSON(t, map[string]any{
		"targetEngine": "dm",
		"schema": map[string]any{
			"schema": "SYSDBA",
			"tables": []map[string]any{
				{
					"name": "CUSTOMERS",
					"columns": []map[string]any{
						{"name": "ID", "type": "BIGINT", "primaryKey": true, "autoIncrement": true, "nullable": false},
						{"name": "TITLE", "type": "VARCHAR(128)", "nullable": false},
					},
				},
			},
		},
	}))
	if err != nil {
		t.Fatalf("db.model.forwardDDL(dm) failed: %v", err)
	}
	ddlRes := decodeAs[modeler.ForwardDDLResult](t, ddlRaw)
	if !strings.Contains(ddlRes.SQL, `CREATE TABLE IF NOT EXISTS "SYSDBA"."CUSTOMERS"`) || !strings.Contains(ddlRes.SQL, "IDENTITY(1,1)") {
		t.Fatalf("unexpected DM8 forwardDDL output:\n%s", ddlRes.SQL)
	}

	// 4. Phase 5 URI parsing
	if parsed, err := ParseConnectionURI("clickhouse://default:secret@127.0.0.1:8123/analytics", ""); err != nil ||
		parsed.Engine != "clickhouse" || parsed.Port != 8123 || !parsed.HasPassword {
		t.Fatalf("ParseConnectionURI(clickhouse) failed: %+v err=%v", parsed, err)
	}
	_ = st
}

func TestPhase5ClickHouseMonitorAndESAndWorkspaceRPCEndToEnd(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()
	svc, st, _, workDir := setupP3Service(t)

	// 1. ClickHouse monitor RPCs via httptest (system.processes / system.metrics / system.settings / KILL QUERY)
	killedQID := ""
	chSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		sqlText := strings.TrimSpace(string(body))
		low := strings.ToLower(sqlText)
		writeCompact := func(meta [][2]string, rows [][]any) {
			type col struct {
				Name string `json:"name"`
				Type string `json:"type"`
			}
			m := make([]col, len(meta))
			for i, p := range meta {
				m[i] = col{Name: p[0], Type: p[1]}
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{"meta": m, "data": rows, "rows": len(rows)})
		}
		switch {
		case low == "select version()":
			writeCompact([][2]string{{"version()", "String"}}, [][]any{{"24.8.1"}})
		case strings.Contains(low, "from system.processes"):
			writeCompact(
				[][2]string{{"query_id", "String"}, {"user", "String"}, {"addr", "String"}, {"elapsed", "Float64"}, {"read_rows", "UInt64"}, {"memory_usage", "Int64"}, {"query", "String"}},
				[][]any{{"ch-qid-42", "default", "127.0.0.1", 1.25, 5000, 1048576, "SELECT count() FROM big_table"}},
			)
		case strings.Contains(low, "from system.metrics"):
			writeCompact([][2]string{{"metric", "String"}, {"value", "Int64"}}, [][]any{{"Query", 2}, {"HTTPConnection", 4}, {"MemoryTracking", 2097152}})
		case strings.Contains(low, "from system.events"):
			writeCompact([][2]string{{"event", "String"}, {"value", "UInt64"}}, [][]any{{"Query", 120}})
		case strings.Contains(low, "from system.settings"):
			writeCompact([][2]string{{"name", "String"}, {"value", "String"}, {"changed", "UInt8"}, {"description", "String"}}, [][]any{{"max_threads", "8", 0, "Max threads"}})
		case strings.HasPrefix(low, "kill query where query_id"):
			killedQID = sqlText
			w.WriteHeader(http.StatusOK)
		default:
			writeCompact([][2]string{{"ok", "UInt8"}}, [][]any{{1}})
		}
	}))
	defer chSrv.Close()
	chHost, chPortStr, _ := net.SplitHostPort(strings.TrimPrefix(chSrv.URL, "http://"))
	chPort, _ := strconv.Atoi(chPortStr)

	chConn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "ClickHouse 测试库",
		Engine:        "clickhouse",
		Host:          chHost,
		Port:          chPort,
		DatabaseName:  "default",
		Username:      "default",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	plRaw, err := svc.Handle(ctx, "db.monitor.processList", mustJSON(t, map[string]any{"connectionId": chConn.ID}))
	if err != nil {
		t.Fatalf("db.monitor.processList(clickhouse) failed: %v", err)
	}
	plRes := decodeAs[monitor.ProcessListResult](t, plRaw)
	if len(plRes.Processes) != 1 || plRes.Processes[0].ID != "ch-qid-42" {
		t.Fatalf("unexpected ClickHouse processList: %+v", plRes)
	}

	varRaw, err := svc.Handle(ctx, "db.monitor.variables", mustJSON(t, map[string]any{"connectionId": chConn.ID}))
	if err != nil {
		t.Fatalf("db.monitor.variables(clickhouse) failed: %v", err)
	}
	varRes := decodeAs[monitor.VariablesResult](t, varRaw)
	if len(varRes.Variables) != 1 || varRes.Variables[0].Name != "max_threads" {
		t.Fatalf("unexpected ClickHouse variables: %+v", varRes)
	}

	if _, err := svc.Handle(ctx, "db.monitor.killProcess", mustJSON(t, map[string]any{
		"connectionId": chConn.ID,
		"processId":    "ch-qid-42",
		"mode":         "query",
		"confirmed":    true,
	})); err != nil {
		t.Fatalf("db.monitor.killProcess(clickhouse) failed: %v", err)
	}
	if !strings.Contains(killedQID, "ch-qid-42") {
		t.Fatalf("expected KILL QUERY for ch-qid-42, got %q", killedQID)
	}

	// 2. Elasticsearch RPCs via dbms.Service.Handle (plus db.connection.probe!)
	esSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/":
			_, _ = w.Write([]byte(`{"cluster_name":"es-rpc-test","version":{"number":"8.15.0"}}`))
		case "/_cluster/health":
			_, _ = w.Write([]byte(`{"cluster_name":"es-rpc-test","status":"green","number_of_nodes":1,"active_primary_shards":2,"active_shards":2,"relocating_shards":0,"initializing_shards":0,"unassigned_shards":0}`))
		case "/orders/_search":
			_, _ = w.Write([]byte(`{"took":3,"timed_out":false,"hits":{"total":{"value":1},"hits":[{"_index":"orders","_id":"o1","_score":1.0,"_source":{"code":"A1"}}]}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer esSrv.Close()
	esHost, esPortStr, _ := net.SplitHostPort(strings.TrimPrefix(esSrv.URL, "http://"))
	esPort, _ := strconv.Atoi(esPortStr)

	esConn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "ES 测试集群",
		Engine:        "elasticsearch",
		Host:          esHost,
		Port:          esPort,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	probeRaw, err := svc.Handle(ctx, "db.connection.probe", mustJSON(t, map[string]any{"connectionId": esConn.ID}))
	if err != nil {
		t.Fatalf("db.connection.probe(elasticsearch) failed: %v", err)
	}
	probeRes := decodeAs[probeReadyResult](t, probeRaw)
	if probeRes.State != "ready" || !strings.Contains(probeRes.ServerVersion, "8.15.0") {
		t.Fatalf("unexpected ES probe result: %+v", probeRes)
	}

	healthRaw, err := svc.Handle(ctx, "db.es.clusterHealth", mustJSON(t, map[string]any{"connectionId": esConn.ID}))
	if err != nil {
		t.Fatalf("db.es.clusterHealth RPC failed: %v", err)
	}
	healthRes := decodeAs[es.ClusterHealthResult](t, healthRaw)
	if healthRes.Status != "green" || healthRes.Version != "8.15.0" {
		t.Fatalf("unexpected ES health RPC result: %+v", healthRes)
	}

	searchRaw, err := svc.Handle(ctx, "db.es.search", mustJSON(t, map[string]any{
		"connectionId": esConn.ID,
		"index":        "orders",
	}))
	if err != nil {
		t.Fatalf("db.es.search RPC failed: %v", err)
	}
	searchRes := decodeAs[es.SearchResult](t, searchRaw)
	if searchRes.Total != 1 || len(searchRes.Hits) != 1 {
		t.Fatalf("unexpected ES search RPC result: %+v", searchRes)
	}

	// 3. Workspace RPCs via dbms.Service.Handle (exportEncrypted -> importPreview -> syncConfig.get)
	outFile := filepath.Join(workDir, "rpc_test.rdws")
	expRaw, err := svc.Handle(ctx, "db.workspace.exportEncrypted", mustJSON(t, map[string]any{
		"outputToken":    outFile,
		"includeSecrets": false,
		"passphrase":     "RpcPassPhrase#2026",
	}))
	if err != nil {
		t.Fatalf("db.workspace.exportEncrypted RPC failed: %v", err)
	}
	expRes := decodeAs[workspace.ExportEncryptedResult](t, expRaw)
	if !expRes.Encrypted || expRes.Counts.Connections != 2 {
		t.Fatalf("unexpected exportEncrypted RPC result: %+v", expRes)
	}
	prevRaw, err := svc.Handle(ctx, "db.workspace.importPreview", mustJSON(t, map[string]any{
		"fileToken":  outFile,
		"passphrase": "RpcPassPhrase#2026",
	}))
	if err != nil {
		t.Fatalf("db.workspace.importPreview RPC failed: %v", err)
	}
	prevRes := decodeAs[workspace.ImportPreviewResult](t, prevRaw)
	if prevRes.Counts.Connections != 2 || len(prevRes.Conflicts) != 2 {
		t.Fatalf("unexpected importPreview RPC result: %+v", prevRes)
	}
	cfgRaw, err := svc.Handle(ctx, "db.workspace.syncConfig.get", json.RawMessage(`{}`))
	if err != nil {
		t.Fatalf("db.workspace.syncConfig.get RPC failed: %v", err)
	}
	cfgRes := decodeAs[struct {
		Config state.DbWorkspaceSyncConfig `json:"config"`
	}](t, cfgRaw)
	if cfgRes.Config.Mode != state.DbWorkspaceSyncModeDisabled {
		t.Fatalf("unexpected default syncConfig: %+v", cfgRes.Config)
	}

	// P1-1 RPC boundary: raw config.gitDir must be rejected with BAD_PARAMS, and dataDir dirToken with DB_UNSAFE_PATH
	if _, err := svc.Handle(ctx, "db.workspace.syncConfig.save", mustJSON(t, map[string]any{
		"config": map[string]any{
			"mode":   "git_dir",
			"gitDir": workDir,
		},
	})); err == nil {
		t.Fatal("expected db.workspace.syncConfig.save to reject raw config.gitDir")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
			t.Fatalf("expected BAD_PARAMS for raw config.gitDir, got %v", err)
		}
	}
	if _, err := svc.Handle(ctx, "db.workspace.syncConfig.save", mustJSON(t, map[string]any{
		"config":   map[string]any{"mode": "git_dir"},
		"dirToken": st.Dir,
	})); err == nil {
		t.Fatal("expected db.workspace.syncConfig.save to reject dataDir")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_UNSAFE_PATH" {
			t.Fatalf("expected DB_UNSAFE_PATH for dataDir dirToken, got %v", err)
		}
	}
}
