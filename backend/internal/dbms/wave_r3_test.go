package dbms

import (
	"archive/zip"
	"bufio"
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/xuri/excelize/v2"
	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/docgen"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/dbms/jobs"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func TestAll160DbMethodsDispatched(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)
	all160 := []string{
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
	}
	if len(all160) != 160 {
		t.Fatalf("expected 160 db.* methods, got %d", len(all160))
	}
	seen := make(map[string]bool, len(all160))
	for _, m := range all160 {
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
}

func startAndWaitJob(t *testing.T, svc *Service, spec map[string]any) state.DbJob {
	t.Helper()
	res, err := callRPC(t, svc, "db.job.start", spec)
	if err != nil {
		t.Fatalf("db.job.start failed: %v", err)
	}
	raw, _ := json.Marshal(res)
	var startResp struct {
		Job state.DbJob `json:"job"`
	}
	if err := json.Unmarshal(raw, &startResp); err != nil || startResp.Job.ID == "" {
		// Some callers return state.DbJob directly
		var direct state.DbJob
		_ = json.Unmarshal(raw, &direct)
		if direct.ID == "" {
			t.Fatalf("could not parse job id from %s", string(raw))
		}
		startResp.Job = direct
	}
	deadline := time.Now().Add(15 * time.Second)
	for time.Now().Before(deadline) {
		got, err := callRPC(t, svc, "db.job.get", map[string]any{"jobId": startResp.Job.ID})
		if err != nil {
			t.Fatalf("db.job.get failed: %v", err)
		}
		b, _ := json.Marshal(got)
		var detail state.DbJobDetail
		_ = json.Unmarshal(b, &detail)
		if !state.IsDbJobActiveState(detail.Job.State) {
			return detail.Job
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("job %s timed out", startResp.Job.ID)
	return state.DbJob{}
}

func waitForDiffDoneEvent(t *testing.T, collector *p3EventCollector, planID string) syncengine.DiffDoneEventData {
	t.Helper()
	ev := collector.waitFor(t, 10*time.Second, func(e rpc.Event) bool {
		if e.Topic != "db.diff.done" {
			return false
		}
		raw, _ := json.Marshal(e.Data)
		var d syncengine.DiffDoneEventData
		return json.Unmarshal(raw, &d) == nil && d.PlanID == planID
	})
	raw, _ := json.Marshal(ev.Data)
	var done syncengine.DiffDoneEventData
	if err := json.Unmarshal(raw, &done); err != nil {
		t.Fatal(err)
	}
	return done
}

func saveSQLiteConn(t *testing.T, st *state.Store, name, dbPath string, readOnly bool) state.DbConnection {
	t.Helper()
	conn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          name,
		Engine:        "sqlite",
		FilePath:      dbPath,
		ReadOnly:      readOnly,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	return conn
}

func execSQLiteStmts(t *testing.T, dbPath string, stmts ...string) {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	for _, s := range stmts {
		if _, err := db.Exec(s); err != nil {
			t.Fatalf("sqlite exec %q failed: %v", s, err)
		}
	}
}

func r3QuerySQLiteInt(t *testing.T, dbPath, query string) int {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var n int
	if err := db.QueryRow(query).Scan(&n); err != nil {
		t.Fatalf("query %q failed: %v", query, err)
	}
	return n
}

func querySQLiteString(t *testing.T, dbPath, query string) string {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var s string
	if err := db.QueryRow(query).Scan(&s); err != nil {
		t.Fatalf("query %q failed: %v", query, err)
	}
	return s
}

func TestWaveR3ImportBulkFastPathReplaceIgnoreErrorRowsAndMultiSheet(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "r3_import.db")
	execSQLiteStmts(t, dbPath,
		`CREATE TABLE metrics (id INTEGER PRIMARY KEY, label TEXT NOT NULL, score INTEGER CHECK (score >= 0))`,
	)
	conn := saveSQLiteConn(t, st, "R3 Import SQLite", dbPath, false)

	// 1. Bulk fast path importing 1,200 rows (crosses SQLite 900-param multi-row chunk boundary!).
	bulkCSV := filepath.Join(dir, "bulk_1200.csv")
	var cb strings.Builder
	cb.WriteString("id,label,score\n")
	for i := 1; i <= 1200; i++ {
		fmt.Fprintf(&cb, "%d,item_%d,%d\n", i, i, i%100)
	}
	if err := os.WriteFile(bulkCSV, []byte(cb.String()), 0600); err != nil {
		t.Fatal(err)
	}
	bulkJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-imp-bulk-1200",
		"targetConnectionId": conn.ID,
		"sourceToken":        bulkCSV,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format":          "csv",
			"targetTable":     "metrics",
			"writeMode":       "append",
			"useBulkFastPath": true,
			"batchSize":       600,
		},
	})
	if bulkJob.State != state.DbJobStateSucceeded {
		t.Fatalf("bulk import failed: state=%s msg=%s", bulkJob.State, bulkJob.Message)
	}
	if cnt := r3QuerySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM metrics`); cnt != 1200 {
		t.Fatalf("expected 1200 rows after bulk fast path, got %d", cnt)
	}

	// 2. writeMode="replace" overwrites id=1 and inserts id=1201
	repCSV := filepath.Join(dir, "replace.csv")
	_ = os.WriteFile(repCSV, []byte("id,label,score\n1,REPLACED_1,99\n1201,NEW_1201,88\n"), 0600)
	repJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-imp-replace",
		"targetConnectionId": conn.ID,
		"sourceToken":        repCSV,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format":      "csv",
			"targetTable": "metrics",
			"writeMode":   "replace",
		},
	})
	if repJob.State != state.DbJobStateSucceeded {
		t.Fatalf("replace import failed: %s %s", repJob.State, repJob.Message)
	}
	if lbl := querySQLiteString(t, dbPath, `SELECT label FROM metrics WHERE id=1`); lbl != "REPLACED_1" {
		t.Fatalf("expected REPLACED_1, got %q", lbl)
	}
	if cnt := r3QuerySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM metrics`); cnt != 1201 {
		t.Fatalf("expected 1201 rows, got %d", cnt)
	}

	// 3. writeMode="insert_ignore" skips existing id=1 and inserts id=1202
	ignCSV := filepath.Join(dir, "ignore.csv")
	_ = os.WriteFile(ignCSV, []byte("id,label,score\n1,SHOULD_NOT_OVERWRITE,1\n1202,NEW_1202,77\n"), 0600)
	ignJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-imp-ignore",
		"targetConnectionId": conn.ID,
		"sourceToken":        ignCSV,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format":      "csv",
			"targetTable": "metrics",
			"writeMode":   "insert_ignore",
		},
	})
	if ignJob.State != state.DbJobStateSucceeded {
		t.Fatalf("insert_ignore import failed: %s %s", ignJob.State, ignJob.Message)
	}
	if lbl := querySQLiteString(t, dbPath, `SELECT label FROM metrics WHERE id=1`); lbl != "REPLACED_1" {
		t.Fatalf("insert_ignore should preserve REPLACED_1, got %q", lbl)
	}
	if cnt := r3QuerySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM metrics`); cnt != 1202 {
		t.Fatalf("expected 1202 rows, got %d", cnt)
	}

	// 4. continueOnError + errorOutputToken exports failing rows cleanly to CSV!
	errCSV := filepath.Join(dir, "with_errors.csv")
	errOut := filepath.Join(dir, "failed_rows.csv")
	_ = os.WriteFile(errCSV, []byte("id,label,score\n2001,good_one,10\n2002,bad_neg,-5\n2003,good_two,20\n2004,bad_neg2,-99\n"), 0600)
	errJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-imp-err-file",
		"targetConnectionId": conn.ID,
		"sourceToken":        errCSV,
		"errorOutputToken":   errOut,
		"continueOnError":    true,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format":          "csv",
			"targetTable":     "metrics",
			"writeMode":       "append",
			"useBulkFastPath": true,
			"continueOnError": true,
		},
	})
	if errJob.State != state.DbJobStateWarning {
		t.Fatalf("expected warning state with 2 failed rows, got %s (%s)", errJob.State, errJob.Message)
	}
	var errSummary map[string]any
	_ = json.Unmarshal(errJob.SummaryJSON, &errSummary)
	if errSummary["errorOutputWritten"] != true || errSummary["errorRowsCount"] != float64(2) {
		t.Fatalf("unexpected error summary: %+v", errSummary)
	}
	rawErrFile, err := os.ReadFile(errOut)
	if err != nil {
		t.Fatalf("expected error output CSV at %s: %v", errOut, err)
	}
	errRecs, err := csv.NewReader(strings.NewReader(string(rawErrFile))).ReadAll()
	if err != nil || len(errRecs) != 3 { // header + 2 bad rows
		t.Fatalf("expected 3 CSV records (header + 2 failed rows), got %d: %v", len(errRecs), errRecs)
	}
	if errRecs[1][0] != "2" || errRecs[2][0] != "4" {
		t.Fatalf("expected failed row numbers 2 and 4, got %v / %v", errRecs[1], errRecs[2])
	}

	// 5. Multi-sheet Excel import (sheetMappings[]) + multiSheetWorkbook export!
	xlsxIn := filepath.Join(dir, "multi_in.xlsx")
	xf := excelize.NewFile()
	_ = xf.SetSheetName("Sheet1", "Depts")
	_ = xf.SetSheetRow("Depts", "A1", &[]any{"id", "name"})
	_ = xf.SetSheetRow("Depts", "A2", &[]any{10, "Engineering"})
	_ = xf.SetSheetRow("Depts", "A3", &[]any{20, "Operations"})
	_, _ = xf.NewSheet("Roles")
	_ = xf.SetSheetRow("Roles", "A1", &[]any{"id", "title"})
	_ = xf.SetSheetRow("Roles", "A2", &[]any{1, "SRE"})
	_ = xf.SetSheetRow("Roles", "A3", &[]any{2, "DBA"})
	if err := xf.SaveAs(xlsxIn); err != nil {
		t.Fatal(err)
	}
	_ = xf.Close()

	msJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-imp-multisheet",
		"targetConnectionId": conn.ID,
		"sourceToken":        xlsxIn,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format": "xlsx",
			"sheetMappings": []map[string]any{
				{"sheet": "Depts", "targetTable": "ms_depts", "createTable": true},
				{"sheet": "Roles", "targetTable": "ms_roles", "createTable": true},
			},
		},
	})
	if msJob.State != state.DbJobStateSucceeded {
		t.Fatalf("multi-sheet import failed: %s %s", msJob.State, msJob.Message)
	}
	if cnt := r3QuerySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM ms_depts`); cnt != 2 {
		t.Fatalf("expected 2 ms_depts, got %d", cnt)
	}
	if cnt := r3QuerySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM ms_roles`); cnt != 2 {
		t.Fatalf("expected 2 ms_roles, got %d", cnt)
	}

	// Multi-table single Excel workbook export
	xlsxOut := filepath.Join(dir, "multi_out.xlsx")
	expMSJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "export",
		"requestKey":         "r3-exp-multisheet",
		"sourceConnectionId": conn.ID,
		"outputToken":        xlsxOut,
		"exportOptions": map[string]any{
			"format":             "xlsx",
			"tables":             []string{"ms_depts", "ms_roles"},
			"multiSheetWorkbook": true,
		},
	})
	if expMSJob.State != state.DbJobStateSucceeded {
		t.Fatalf("multi-sheet export failed: %s %s", expMSJob.State, expMSJob.Message)
	}
	outBook, err := excelize.OpenFile(xlsxOut)
	if err != nil {
		t.Fatal(err)
	}
	defer outBook.Close()
	if len(outBook.GetSheetList()) != 2 {
		t.Fatalf("expected 2 sheets in multi-sheet workbook, got %v", outBook.GetSheetList())
	}

	// 6. Export SQLite table to fixed_width, markdown, yaml, bson, resp + sqlWriteMode=replace!
	for _, fmtName := range []string{"fixed_width", "markdown", "yaml", "bson", "resp", "sql"} {
		outFile := filepath.Join(dir, "export_depts."+fmtName)
		expOpts := map[string]any{
			"format": fmtName,
			"tables": []string{"ms_depts"},
		}
		if fmtName == "fixed_width" {
			expOpts["fixedWidths"] = []int{6, 16}
		}
		if fmtName == "sql" {
			expOpts["sqlWriteMode"] = "replace"
		}
		ej := startAndWaitJob(t, svc, map[string]any{
			"kind":               "export",
			"requestKey":         "r3-exp-" + fmtName,
			"sourceConnectionId": conn.ID,
			"outputToken":        outFile,
			"exportOptions":      expOpts,
		})
		if ej.State != state.DbJobStateSucceeded {
			t.Fatalf("export format %s failed: %s %s", fmtName, ej.State, ej.Message)
		}
		rawBytes, rErr := os.ReadFile(outFile)
		if rErr != nil || len(rawBytes) == 0 {
			t.Fatalf("export format %s empty or missing: %v", fmtName, rErr)
		}
		if fmtName == "sql" && !strings.Contains(string(rawBytes), "INSERT OR REPLACE INTO") {
			t.Fatalf("expected INSERT OR REPLACE INTO in sql export, got:\n%s", string(rawBytes))
		}
	}

	// Verify db.import.inspectFile returns sampleLines for fixed_width
	fwPath := filepath.Join(dir, "export_depts.fixed_width")
	inspAny, err := callRPC(t, svc, "db.import.inspectFile", map[string]any{
		"fileToken":   fwPath,
		"format":      "fixed_width",
		"fixedWidths": []int{6, 16},
	})
	if err != nil {
		t.Fatal(err)
	}
	inspBytes, _ := json.Marshal(inspAny)
	var inspRes ioengine.InspectFileResult
	_ = json.Unmarshal(inspBytes, &inspRes)
	if len(inspRes.SampleLines) < 3 || len(inspRes.SampleRows) != 2 {
		t.Fatalf("unexpected fixed_width inspect result: %+v", inspRes)
	}
}

func TestWaveR3ElasticsearchMockImportExport(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)

	var mu sync.Mutex
	storedDocs := map[string]map[string]any{}

	esMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/_bulk"):
			sc := bufio.NewScanner(r.Body)
			var items []map[string]any
			for sc.Scan() {
				hdrLine := strings.TrimSpace(sc.Text())
				if hdrLine == "" {
					continue
				}
				if !sc.Scan() {
					break
				}
				bodyLine := strings.TrimSpace(sc.Text())
				var hdr map[string]map[string]any
				var src map[string]any
				_ = json.Unmarshal([]byte(hdrLine), &hdr)
				_ = json.Unmarshal([]byte(bodyLine), &src)
				action := "index"
				var meta map[string]any
				for k, v := range hdr {
					action = k
					meta = v
				}
				id := fmt.Sprint(meta["_id"])
				if id == "" || id == "<nil>" {
					mu.Lock()
					id = fmt.Sprintf("auto_%d", len(storedDocs)+1)
					mu.Unlock()
				}
				mu.Lock()
				storedDocs[id] = src
				mu.Unlock()
				items = append(items, map[string]any{action: map[string]any{"_id": id, "status": 201}})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"errors": false, "items": items})

		case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/_search"):
			mu.Lock()
			hits := make([]map[string]any, 0, len(storedDocs))
			for id, src := range storedDocs {
				hits = append(hits, map[string]any{"_id": id, "_source": src})
			}
			mu.Unlock()
			_ = json.NewEncoder(w).Encode(map[string]any{
				"took":      3,
				"timed_out": false,
				"hits": map[string]any{
					"total": map[string]any{"value": len(hits)},
					"hits":  hits,
				},
			})

		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer esMock.Close()

	u, _ := url.Parse(esMock.URL)
	port, _ := strconv.Atoi(u.Port())

	esConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Mock ES",
		Engine:        "elasticsearch",
		Host:          u.Hostname(),
		Port:          port,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	esROConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Mock ES RO",
		Engine:        "elasticsearch",
		Host:          u.Hostname(),
		Port:          port,
		ReadOnly:      true,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	ndjsonIn := filepath.Join(dir, "es_docs.ndjson")
	_ = os.WriteFile(ndjsonIn, []byte("{\"_id\":\"d1\",\"title\":\"Alpha\",\"views\":10}\n{\"_id\":\"d2\",\"title\":\"Beta\",\"views\":25}\n"), 0600)

	// Read-only ES connection MUST reject import
	_, roErr := callRPC(t, svc, "db.job.validate", map[string]any{
		"kind":               "import",
		"requestKey":         "r3-es-ro-block",
		"targetConnectionId": esROConn.ID,
		"sourceToken":        ndjsonIn,
		"importOptions":      map[string]any{"format": "ndjson", "esIndex": "articles"},
	})
	var fault *rpc.Fault
	if !errors.As(roErr, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY for RO ES import, got %v", roErr)
	}

	// Import NDJSON into ES mock
	impJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-es-imp",
		"targetConnectionId": esConn.ID,
		"sourceToken":        ndjsonIn,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format":  "ndjson",
			"esIndex": "articles",
		},
	})
	if impJob.State != state.DbJobStateSucceeded {
		t.Fatalf("ES import failed: %s %s", impJob.State, impJob.Message)
	}
	mu.Lock()
	docCount := len(storedDocs)
	mu.Unlock()
	if docCount != 2 {
		t.Fatalf("expected 2 indexed docs in ES mock, got %d", docCount)
	}

	// Export from ES mock to CSV
	csvOut := filepath.Join(dir, "es_export.csv")
	expJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "export",
		"requestKey":         "r3-es-exp",
		"sourceConnectionId": esConn.ID,
		"outputToken":        csvOut,
		"exportOptions": map[string]any{
			"format":  "csv",
			"esIndex": "articles",
		},
	})
	if expJob.State != state.DbJobStateSucceeded {
		t.Fatalf("ES export failed: %s %s", expJob.State, expJob.Message)
	}
	rawCSV, err := os.ReadFile(csvOut)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawCSV), "Alpha") || !strings.Contains(string(rawCSV), "Beta") {
		t.Fatalf("expected Alpha and Beta in ES CSV export, got:\n%s", string(rawCSV))
	}
}

func TestWaveR3BidirectionalSchemaDiffAndTableColumnMapping(t *testing.T) {
	svc, st, collector, dir := setupP3Service(t)
	srcDB := filepath.Join(dir, "schema_src.db")
	tgtDB := filepath.Join(dir, "schema_tgt.db")

	execSQLiteStmts(t, srcDB,
		`CREATE TABLE users_old (id INTEGER PRIMARY KEY, full_name TEXT NOT NULL, src_badge TEXT)`,
		`CREATE TABLE src_only (id INTEGER PRIMARY KEY, note TEXT)`,
	)
	execSQLiteStmts(t, tgtDB,
		`CREATE TABLE users_new (id INTEGER PRIMARY KEY, display_name TEXT NOT NULL, tgt_flag INTEGER)`,
		`CREATE TABLE tgt_only (id INTEGER PRIMARY KEY, val TEXT)`,
	)

	srcConn := saveSQLiteConn(t, st, "Schema Src", srcDB, false)
	tgtConn := saveSQLiteConn(t, st, "Schema Tgt", tgtDB, false)

	planAny, err := callRPC(t, svc, "db.diff.schemaPlan", map[string]any{
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"options": map[string]any{
			"direction": "bidirectional",
			"tableMappings": []map[string]any{
				{
					"sourceTable":    "users_old",
					"targetTable":    "users_new",
					"columnMappings": map[string]string{"full_name": "display_name"},
				},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	planID := planAny.(map[string]string)["planId"]
	done := waitForDiffDoneEvent(t, collector, planID)
	if done.Status != "succeeded" || done.SchemaResult == nil {
		t.Fatalf("bidirectional schema plan failed: %+v", done)
	}

	var hasTargetCreate, hasSourceCreate, hasTargetAlter, hasSourceAlter bool
	for _, it := range done.SchemaResult.Items {
		if it.ChangeType == "drop" {
			t.Fatalf("unexpected drop item when includeDrops=false: %+v", it)
		}
		if it.ObjectName == "src_only" && it.ApplyTarget == "target" && it.ChangeType == "create" {
			hasTargetCreate = true
		}
		if it.ObjectName == "tgt_only" && it.ApplyTarget == "source" && it.ChangeType == "create" {
			hasSourceCreate = true
		}
		if it.ObjectName == "users_old" && it.TargetObjectName == "users_new" && it.ApplyTarget == "target" && it.ChangeType == "alter" {
			hasTargetAlter = true
			// Mapped column full_name->display_name must NOT trigger redundant ADD COLUMN display_name!
			joined := strings.Join(it.Statements, "\n")
			if !strings.Contains(joined, "src_badge") {
				t.Fatalf("expected target alter to add src_badge, got: %s", joined)
			}
		}
		if it.ObjectName == "users_old" && it.TargetObjectName == "users_new" && it.ApplyTarget == "source" && it.ChangeType == "alter" {
			hasSourceAlter = true
			joined := strings.Join(it.Statements, "\n")
			if !strings.Contains(joined, "tgt_flag") {
				t.Fatalf("expected source alter to add tgt_flag, got: %s", joined)
			}
		}
	}
	if !hasTargetCreate || !hasSourceCreate || !hasTargetAlter || !hasSourceAlter {
		t.Fatalf("missing expected bidirectional items: tgtCreate=%v srcCreate=%v tgtAlter=%v srcAlter=%v items=%+v",
			hasTargetCreate, hasSourceCreate, hasTargetAlter, hasSourceAlter, done.SchemaResult.Items)
	}

	// Read-only source guard MUST block bidirectional schema_sync!
	srcConn.ReadOnly = true
	if _, err := st.SaveDbConnection(context.Background(), srcConn, state.DbConnectionSecrets{}); err != nil {
		t.Fatal(err)
	}
	_, roErr := callRPC(t, svc, "db.job.validate", map[string]any{
		"kind":               "schema_sync",
		"requestKey":         "r3-bi-schema-ro",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"schemaSyncOptions":  map[string]any{"planId": planID},
	})
	var fault *rpc.Fault
	if !errors.As(roErr, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY blocking source write in bidirectional schema_sync, got %v", roErr)
	}

	// Re-enable source writes and execute bidirectional schema_sync!
	srcConn.ReadOnly = false
	if _, err := st.SaveDbConnection(context.Background(), srcConn, state.DbConnectionSecrets{}); err != nil {
		t.Fatal(err)
	}
	syncJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "schema_sync",
		"requestKey":         "r3-bi-schema-run",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"schemaSyncOptions":  map[string]any{"planId": planID},
	})
	if syncJob.State != state.DbJobStateSucceeded {
		t.Fatalf("bidirectional schema_sync failed: %s %s", syncJob.State, syncJob.Message)
	}

	// Verify BOTH databases converged!
	if cnt := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='src_only'`); cnt != 1 {
		t.Fatalf("expected src_only created in target")
	}
	if cnt := r3QuerySQLiteInt(t, srcDB, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='tgt_only'`); cnt != 1 {
		t.Fatalf("expected tgt_only created in source")
	}
	if cnt := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM pragma_table_info('users_new') WHERE name='src_badge'`); cnt != 1 {
		t.Fatalf("expected src_badge added to target users_new")
	}
	if cnt := r3QuerySQLiteInt(t, srcDB, `SELECT COUNT(*) FROM pragma_table_info('users_old') WHERE name='tgt_flag'`); cnt != 1 {
		t.Fatalf("expected tgt_flag added to source users_old")
	}
}

func TestWaveR3DataDiffDataRowsPaginationAndRowLevelSync(t *testing.T) {
	svc, st, collector, dir := setupP3Service(t)
	srcDB := filepath.Join(dir, "data_src.db")
	tgtDB := filepath.Join(dir, "data_tgt.db")

	execSQLiteStmts(t, srcDB,
		`CREATE TABLE orders_src (id INTEGER PRIMARY KEY, amount_cents INTEGER, status TEXT)`,
		`INSERT INTO orders_src VALUES (1, 100, 'paid')`,     // identical
		`INSERT INTO orders_src VALUES (2, 200, 'src_edit')`, // update (we'll flip direction target_to_source!)
		`INSERT INTO orders_src VALUES (3, 300, 'src_edit')`, // update (we'll exclude!)
		`INSERT INTO orders_src VALUES (4, 400, 'new_src')`,  // insert src -> tgt (selected)
		`INSERT INTO orders_src VALUES (5, 500, 'skip_src')`, // insert src -> tgt (not selected)
	)
	execSQLiteStmts(t, tgtDB,
		`CREATE TABLE orders_tgt (id INTEGER PRIMARY KEY, total_cents INTEGER, status TEXT)`,
		`INSERT INTO orders_tgt VALUES (1, 100, 'paid')`,
		`INSERT INTO orders_tgt VALUES (2, 250, 'tgt_wins')`,
		`INSERT INTO orders_tgt VALUES (3, 350, 'tgt_other')`,
		`INSERT INTO orders_tgt VALUES (6, 600, 'new_tgt')`, // target-only -> bidirectional insert into src (selected)
	)

	srcConn := saveSQLiteConn(t, st, "Data Src", srcDB, false)
	tgtConn := saveSQLiteConn(t, st, "Data Tgt", tgtDB, false)

	planAny, err := callRPC(t, svc, "db.diff.dataPlan", map[string]any{
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"tables": []map[string]any{
			{
				"table":          "orders_src",
				"targetTable":    "orders_tgt",
				"matchKeys":      []string{"id"},
				"columnMappings": map[string]string{"amount_cents": "total_cents"},
			},
		},
		"options": map[string]any{
			"direction": "bidirectional",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	planID := planAny.(map[string]string)["planId"]
	done := waitForDiffDoneEvent(t, collector, planID)
	if done.Status != "succeeded" || done.DataResult == nil || len(done.DataResult.Tables) != 1 {
		t.Fatalf("data diff plan failed: %+v", done)
	}

	// Paginated db.diff.dataRows query (limit=2, offset=0 then offset=2)
	page1Any, err := callRPC(t, svc, "db.diff.dataRows", map[string]any{
		"planId":       planID,
		"table":        "orders_src",
		"actionFilter": "all",
		"offset":       0,
		"limit":        2,
	})
	if err != nil {
		t.Fatal(err)
	}
	var page1 syncengine.DataDiffRowsResult
	b1, _ := json.Marshal(page1Any)
	_ = json.Unmarshal(b1, &page1)
	if page1.Total != 5 || len(page1.Rows) != 2 {
		t.Fatalf("expected total=5 page1=2 rows, got total=%d rows=%d", page1.Total, len(page1.Rows))
	}

	// Fetch all rows + verify search & actionFilter
	allAny, err := callRPC(t, svc, "db.diff.dataRows", map[string]any{
		"planId":       planID,
		"table":        "orders_src",
		"actionFilter": "all",
		"offset":       0,
		"limit":        50,
	})
	if err != nil {
		t.Fatal(err)
	}
	var allRows syncengine.DataDiffRowsResult
	ba, _ := json.Marshal(allAny)
	_ = json.Unmarshal(ba, &allRows)

	rowIDByPK := map[int]string{}
	for _, r := range allRows.Rows {
		if r.RowID == "" {
			t.Fatalf("expected deterministic rowId on diff row: %+v", r)
		}
		pk := int(r.Key["id"].(float64))
		rowIDByPK[pk] = r.RowID
	}
	if len(rowIDByPK) != 5 {
		t.Fatalf("expected 5 differing PKs (2,3,4,5,6), got %+v", rowIDByPK)
	}

	// Verify actionFilter="update" + search="tgt_wins"
	updAny, err := callRPC(t, svc, "db.diff.dataRows", map[string]any{
		"planId":       planID,
		"table":        "orders_src",
		"actionFilter": "update",
		"search":       "tgt_wins",
	})
	if err != nil {
		t.Fatal(err)
	}
	var updRes syncengine.DataDiffRowsResult
	bu, _ := json.Marshal(updAny)
	_ = json.Unmarshal(bu, &updRes)
	if updRes.Total != 1 || updRes.Rows[0].RowID != rowIDByPK[2] {
		t.Fatalf("expected 1 matching update row for tgt_wins, got %+v", updRes)
	}

	// Execute row-level bidirectional data_sync:
	// - select rows 2 (flipped target_to_source!), 4 (src->tgt insert), 6 (tgt->src insert), plus 3 in excludedRowIds
	syncJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "data_sync",
		"requestKey":         "r3-bi-data-sync",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"dataSyncOptions": map[string]any{
			"planId": planID,
			"tables": []map[string]any{
				{
					"table":          "orders_src",
					"targetTable":    "orders_tgt",
					"matchKeys":      []string{"id"},
					"columnMappings": map[string]string{"amount_cents": "total_cents"},
					"direction":      "bidirectional",
					"applyInserts":   true,
					"applyUpdates":   true,
					"applyDeletes":   false,
					"selectedRowIds": []string{rowIDByPK[2], rowIDByPK[3], rowIDByPK[4], rowIDByPK[6]},
					"excludedRowIds": []string{rowIDByPK[3]},
					"rowDirections":  map[string]string{rowIDByPK[2]: "target_to_source"},
				},
			},
		},
	})
	if syncJob.State != state.DbJobStateSucceeded {
		t.Fatalf("bidirectional data_sync failed: %s %s", syncJob.State, syncJob.Message)
	}

	// Verify exact row-level outcomes:
	// - row 2 flipped target_to_source -> src updated to amount_cents=250, status='tgt_wins'
	if amt := r3QuerySQLiteInt(t, srcDB, `SELECT amount_cents FROM orders_src WHERE id=2`); amt != 250 {
		t.Fatalf("expected row 2 synced target->source amount_cents=250, got %d", amt)
	}
	// - row 3 excluded -> tgt remains 350 and src remains 300
	if amt := r3QuerySQLiteInt(t, tgtDB, `SELECT total_cents FROM orders_tgt WHERE id=3`); amt != 350 {
		t.Fatalf("expected excluded row 3 unchanged in target (350), got %d", amt)
	}
	// - row 4 selected -> inserted into target as total_cents=400
	if amt := r3QuerySQLiteInt(t, tgtDB, `SELECT total_cents FROM orders_tgt WHERE id=4`); amt != 400 {
		t.Fatalf("expected selected row 4 inserted into target total_cents=400, got %d", amt)
	}
	// - row 5 NOT selected -> absent from target
	if cnt := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM orders_tgt WHERE id=5`); cnt != 0 {
		t.Fatalf("expected unselected row 5 absent from target, got %d", cnt)
	}
	// - row 6 selected (target-only) -> inserted into source as amount_cents=600
	if amt := r3QuerySQLiteInt(t, srcDB, `SELECT amount_cents FROM orders_src WHERE id=6`); amt != 600 {
		t.Fatalf("expected selected row 6 synced target->source amount_cents=600, got %d", amt)
	}
}

func TestWaveR3FullObjectTransferAdvancedOptionsAndDump(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	srcDB := filepath.Join(dir, "xfer_src.db")
	tgtDB := filepath.Join(dir, "xfer_tgt.db")

	execSQLiteStmts(t, srcDB,
		`PRAGMA foreign_keys = ON`,
		`CREATE TABLE teams (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL)`,
		`CREATE TABLE members (id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL REFERENCES teams(id), name TEXT NOT NULL)`,
		`CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, msg TEXT)`,
		`INSERT INTO teams (id, name) VALUES (500, 'Platform')`,
		`INSERT INTO members (id, team_id, name) VALUES (700, 500, 'Lin')`,
		`CREATE VIEW v_team_members AS SELECT m.id, m.name AS member_name, t.name AS team_name FROM members m JOIN teams t ON m.team_id = t.id`,
		`CREATE TRIGGER trg_member_audit AFTER INSERT ON members BEGIN INSERT INTO audit_log(msg) VALUES (NEW.name); END`,
	)
	execSQLiteStmts(t, tgtDB, `SELECT 1`)

	srcConn := saveSQLiteConn(t, st, "Xfer Src", srcDB, false)
	tgtConn := saveSQLiteConn(t, st, "Xfer Tgt", tgtDB, false)

	xferJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "transfer",
		"requestKey":         "r3-full-xfer",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"transferOptions": map[string]any{
			"objectKinds":             []string{"table", "view", "trigger"},
			"lockSourceTables":        true,
			"disableForeignKeyChecks": true,
			"resetSequences":          true,
			"useBulkFastPath":         true,
		},
	})
	if xferJob.State != state.DbJobStateSucceeded {
		t.Fatalf("full object transfer failed: %s %s", xferJob.State, xferJob.Message)
	}

	// Verify tables, data, view, trigger, and NO spurious trigger firing during bulk load!
	if cnt := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM v_team_members`); cnt != 1 {
		t.Fatalf("expected view v_team_members returning 1 row in target, got %d", cnt)
	}
	if cnt := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM sqlite_master WHERE type='trigger' AND name='trg_member_audit'`); cnt != 1 {
		t.Fatalf("expected trigger trg_member_audit created in target")
	}
	if cnt := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM audit_log`); cnt != 0 {
		t.Fatalf("trigger should be created after data load so audit_log stays 0, got %d", cnt)
	}
	// Verify resetSequences: inserting a new team gets id > 500, and trigger fires on new member!
	execSQLiteStmts(t, tgtDB, `INSERT INTO teams (name) VALUES ('Security')`)
	newTeamID := r3QuerySQLiteInt(t, tgtDB, `SELECT id FROM teams WHERE name='Security'`)
	if newTeamID <= 500 {
		t.Fatalf("expected resetSequences next team id > 500, got %d", newTeamID)
	}
	execSQLiteStmts(t, tgtDB, fmt.Sprintf(`INSERT INTO members (team_id, name) VALUES (%d, 'NewMember')`, newTeamID))
	if cnt := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM audit_log WHERE msg='NewMember'`); cnt != 1 {
		t.Fatalf("expected transferred trigger to fire on new insert, got audit_log count=%d", cnt)
	}

	// Full-object dump_sql with includeViews + includeTriggers
	dumpFile := filepath.Join(dir, "full_dump.sql")
	dumpJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "dump_sql",
		"requestKey":         "r3-full-dump",
		"sourceConnectionId": srcConn.ID,
		"outputToken":        dumpFile,
		"backupOptions": map[string]any{
			"includeData":     true,
			"includeViews":    true,
			"includeTriggers": true,
		},
	})
	if dumpJob.State != state.DbJobStateSucceeded {
		t.Fatalf("full dump_sql failed: %s %s", dumpJob.State, dumpJob.Message)
	}
	rawDump, err := os.ReadFile(dumpFile)
	if err != nil {
		t.Fatal(err)
	}
	dumpText := string(rawDump)
	if !strings.Contains(dumpText, "-- View: v_team_members") || !strings.Contains(dumpText, "-- Trigger: trg_member_audit") {
		t.Fatalf("expected View and Trigger DDLs in full dump:\n%s", dumpText)
	}
}

func TestWaveR3BackupPruneSecurityAndAutoRetention(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "bk_test.db")
	execSQLiteStmts(t, dbPath, `CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT)`, `INSERT INTO kv VALUES ('a', '1')`)
	conn := saveSQLiteConn(t, st, "Backup SQLite", dbPath, false)

	managedDir1 := filepath.Join(svc.dataDir, "db-backups", conn.ID)
	managedDir2 := filepath.Join(svc.dataDir, "db_backups", conn.ID)
	_ = os.MkdirAll(managedDir1, 0700)
	_ = os.MkdirAll(managedDir2, 0700)

	f1 := filepath.Join(managedDir1, "b1.sql")
	f2 := filepath.Join(managedDir2, "b2.sql")
	f3 := filepath.Join(managedDir1, "b3.sql")
	outsideFile := filepath.Join(dir, "do_not_touch.sql")
	symlinkEscape := filepath.Join(managedDir2, "escape.sql")
	_ = os.WriteFile(f1, []byte("-- old 1"), 0600)
	_ = os.WriteFile(f2, []byte("-- old 2"), 0600)
	_ = os.WriteFile(f3, []byte("-- newest 3"), 0600)
	_ = os.WriteFile(outsideFile, []byte("-- sacred outside"), 0600)
	_ = os.Symlink(outsideFile, symlinkEscape)

	now := time.Now().UTC()
	bOld1, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: conn.ID, Format: "sql", StoragePath: f1, SizeBytes: 8,
		CreatedAt: now.Add(-40 * 24 * time.Hour).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	bOld2, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: conn.ID, Format: "sql", StoragePath: f2, SizeBytes: 8,
		CreatedAt: now.Add(-10 * 24 * time.Hour).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	bNew3, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: conn.ID, Format: "sql", StoragePath: f3, SizeBytes: 11,
		CreatedAt: now.Add(-1 * time.Hour).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Dry-run preview (keepCount=1, keepDays=30 -> prunes bOld1 + bOld2 without deleting!)
	dryAny, err := callRPC(t, svc, "db.backup.prune", map[string]any{
		"connectionId": conn.ID,
		"keepCount":    1,
		"keepDays":     30,
		"dryRun":       true,
		"deleteFiles":  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var dryRes jobs.BackupPruneResult
	bd, _ := json.Marshal(dryAny)
	_ = json.Unmarshal(bd, &dryRes)
	if !dryRes.DryRun || dryRes.PrunedCount != 2 {
		t.Fatalf("expected dryRun=true prunedCount=2, got %+v", dryRes)
	}
	if _, err := os.Stat(f1); err != nil {
		t.Fatalf("dryRun must not delete f1: %v", err)
	}

	// 2. Path traversal & symlink escape guard when deleteFiles=true!
	bTraversal, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: conn.ID, Format: "sql", StoragePath: filepath.Join(managedDir2, "..", "..", "do_not_touch.sql"), SizeBytes: 17,
		CreatedAt: now.Add(-60 * 24 * time.Hour).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	bSymlink, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: conn.ID, Format: "sql", StoragePath: symlinkEscape, SizeBytes: 17,
		CreatedAt: now.Add(-61 * 24 * time.Hour).Format(time.RFC3339),
	})
	if err != nil {
		t.Fatal(err)
	}
	_, blockErr := callRPC(t, svc, "db.backup.prune", map[string]any{
		"connectionId": conn.ID,
		"keepCount":    1,
		"dryRun":       false,
		"deleteFiles":  true,
	})
	var fault *rpc.Fault
	if !errors.As(blockErr, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS blocking outside/symlink deletion in db.backup.prune, got %v", blockErr)
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("outsideFile MUST NOT be deleted by path traversal/symlink prune: %v", err)
	}
	// Remove traversal/symlink metadata rows (without deleteFile) so we can verify legitimate managed prune cleanly.
	_, _ = st.DeleteDbBackup(context.Background(), bTraversal.ID)
	_, _ = st.DeleteDbBackup(context.Background(), bSymlink.ID)

	// 3. Execute managed prune (deleteFiles=true, keepCount=1) -> removes bOld1 (db-backups) and bOld2 (db_backups), keeps bNew3!
	pruneAny, err := callRPC(t, svc, "db.backup.prune", map[string]any{
		"connectionId": conn.ID,
		"keepCount":    1,
		"dryRun":       false,
		"deleteFiles":  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var pruneRes jobs.BackupPruneResult
	bp, _ := json.Marshal(pruneAny)
	_ = json.Unmarshal(bp, &pruneRes)
	if pruneRes.PrunedCount != 2 || pruneRes.DryRun {
		t.Fatalf("expected 2 pruned managed backups, got %+v", pruneRes)
	}
	if _, err := os.Stat(f1); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected f1 deleted, stat err=%v", err)
	}
	if _, err := os.Stat(f2); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected f2 deleted, stat err=%v", err)
	}
	if _, err := os.Stat(f3); err != nil {
		t.Fatalf("expected newest f3 preserved: %v", err)
	}
	_ = bOld1
	_ = bOld2
	_ = bNew3

	// 4. Backup job auto-retention (retentionMaxCount: 1) prunes previous backup automatically!
	bkJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "backup",
		"requestKey":         "r3-bk-auto-ret",
		"sourceConnectionId": conn.ID,
		"backupOptions": map[string]any{
			"format":            "sql",
			"retentionMaxCount": 1,
		},
	})
	if bkJob.State != state.DbJobStateSucceeded {
		t.Fatalf("backup job with retention failed: %s %s", bkJob.State, bkJob.Message)
	}
	remaining, err := st.ListDbBackups(context.Background(), conn.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 1 {
		t.Fatalf("expected auto-retention to keep exactly 1 backup, got %d", len(remaining))
	}
}

func TestWaveR3DocGenerateAll5Formats(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "docgen_live.db")
	execSQLiteStmts(t, dbPath,
		`PRAGMA foreign_keys = ON`,
		`CREATE TABLE departments (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
		`CREATE TABLE employees (id INTEGER PRIMARY KEY, dept_id INTEGER NOT NULL REFERENCES departments(id), full_name TEXT NOT NULL, note TEXT)`,
		`CREATE INDEX idx_emp_dept ON employees(dept_id)`,
		`CREATE VIEW v_emp_summary AS SELECT e.id, e.full_name, d.name AS dept FROM employees e JOIN departments d ON e.dept_id = d.id`,
		`CREATE TRIGGER trg_emp_noop AFTER INSERT ON employees BEGIN SELECT 1; END`,
		`INSERT INTO departments VALUES (1, 'R&D <Core>')`,
		`INSERT INTO employees VALUES (10, 1, 'Alice & Bob', '<script>alert(1)</script>')`,
	)
	conn := saveSQLiteConn(t, st, "DocGen SQLite", dbPath, false)

	// 1. OOXML Word (.docx) + zip & XML validity verification!
	docxPath := filepath.Join(dir, "schema.docx")
	docxAny, err := callRPC(t, svc, "db.doc.generate", map[string]any{
		"connectionId":      conn.ID,
		"format":            "docx",
		"outputToken":       docxPath,
		"title":             "核心业务库文档",
		"includeViews":      true,
		"includeTriggers":   true,
		"includeIndexes":    true,
		"includeForeignKeys": true,
		"includeSampleRows": true,
		"sampleRowLimit":    5,
	})
	if err != nil {
		t.Fatalf("docx docgen failed: %v", err)
	}
	var docxRes docgen.GenerateResult
	bDocx, _ := json.Marshal(docxAny)
	_ = json.Unmarshal(bDocx, &docxRes)
	if docxRes.Format != "docx" || docxRes.TableCount != 2 || docxRes.ViewCount != 1 || docxRes.BytesWritten == nil || *docxRes.BytesWritten <= 0 {
		t.Fatalf("unexpected docx result: %+v", docxRes)
	}
	zr, err := zip.OpenReader(docxPath)
	if err != nil {
		t.Fatalf("generated .docx is not a valid zip: %v", err)
	}
	defer zr.Close()
	requiredParts := map[string]bool{
		"[Content_Types].xml":          false,
		"_rels/.rels":                  false,
		"word/_rels/document.xml.rels": false,
		"word/styles.xml":              false,
		"word/document.xml":            false,
	}
	var docXMLText string
	for _, zf := range zr.File {
		if _, wanted := requiredParts[zf.Name]; wanted {
			requiredParts[zf.Name] = true
		}
		rc, oErr := zf.Open()
		if oErr != nil {
			t.Fatal(oErr)
		}
		partBytes, rErr := io.ReadAll(rc)
		_ = rc.Close()
		if rErr != nil {
			t.Fatal(rErr)
		}
		// Validate every XML part is strictly well-formed XML!
		dec := xml.NewDecoder(strings.NewReader(string(partBytes)))
		for {
			if _, tokErr := dec.Token(); tokErr != nil {
				if errors.Is(tokErr, io.EOF) {
					break
				}
				t.Fatalf("malformed XML in docx part %s: %v", zf.Name, tokErr)
			}
		}
		if zf.Name == "word/document.xml" {
			docXMLText = string(partBytes)
		}
	}
	for part, found := range requiredParts {
		if !found {
			t.Fatalf("missing required OOXML part %s in .docx", part)
		}
	}
	if !strings.Contains(docXMLText, "employees") || !strings.Contains(docXMLText, "v_emp_summary") || !strings.Contains(docXMLText, "Alice &amp; Bob") {
		t.Fatalf("word/document.xml missing expected table/view/escaped sample content")
	}

	// 2. Markdown (.md)
	mdPath := filepath.Join(dir, "schema.md")
	if _, err := callRPC(t, svc, "db.doc.generate", map[string]any{
		"connectionId":      conn.ID,
		"format":            "markdown",
		"outputToken":       mdPath,
		"includeSampleRows": true,
	}); err != nil {
		t.Fatalf("markdown docgen failed: %v", err)
	}
	mdRaw, _ := os.ReadFile(mdPath)
	if !strings.Contains(string(mdRaw), "## 1. 数据表目录") || !strings.Contains(string(mdRaw), "idx_emp_dept") || !strings.Contains(string(mdRaw), "v_emp_summary") {
		t.Fatalf("markdown doc missing expected sections")
	}

	// 3. Offline HTML (.html)
	htmlPath := filepath.Join(dir, "schema.html")
	if _, err := callRPC(t, svc, "db.doc.generate", map[string]any{
		"connectionId":      conn.ID,
		"format":            "html",
		"outputToken":       htmlPath,
		"includeSampleRows": true,
	}); err != nil {
		t.Fatalf("html docgen failed: %v", err)
	}
	htmlRaw, _ := os.ReadFile(htmlPath)
	htmlStr := string(htmlRaw)
	if strings.Contains(htmlStr, "<script>") || strings.Contains(htmlStr, "http://") || strings.Contains(htmlStr, "https://") {
		t.Fatalf("offline HTML must contain zero raw <script> tags and zero CDN URLs")
	}
	if !strings.Contains(htmlStr, "&lt;script&gt;alert(1)&lt;/script&gt;") || !strings.Contains(htmlStr, "@media print") {
		t.Fatalf("offline HTML missing escaped sample content or @media print")
	}

	// 4. Multi-sheet Excel (.xlsx)
	xlsxPath := filepath.Join(dir, "schema.xlsx")
	if _, err := callRPC(t, svc, "db.doc.generate", map[string]any{
		"connectionId":      conn.ID,
		"format":            "xlsx",
		"outputToken":       xlsxPath,
		"includeSampleRows": true,
	}); err != nil {
		t.Fatalf("xlsx docgen failed: %v", err)
	}
	xf, err := excelize.OpenFile(xlsxPath)
	if err != nil {
		t.Fatalf("generated doc .xlsx invalid: %v", err)
	}
	defer xf.Close()
	sheets := xf.GetSheetList()
	if len(sheets) < 4 { // 总览 + departments + employees + 视图
		t.Fatalf("expected >=4 sheets in doc xlsx, got %v", sheets)
	}

	// 5. Print-ready PDF HTML (no outputToken needed)
	pdfAny, err := callRPC(t, svc, "db.doc.generate", map[string]any{
		"connectionId":      conn.ID,
		"format":            "pdf",
		"includeSampleRows": true,
	})
	if err != nil {
		t.Fatalf("pdf docgen failed: %v", err)
	}
	var pdfRes docgen.GenerateResult
	bPDF, _ := json.Marshal(pdfAny)
	_ = json.Unmarshal(bPDF, &pdfRes)
	if pdfRes.Format != "pdf" || pdfRes.HTML == "" || !strings.Contains(pdfRes.HTML, "@media print") || strings.Contains(pdfRes.HTML, "<script>") {
		t.Fatalf("unexpected pdf docgen result: format=%s htmlLen=%d", pdfRes.Format, len(pdfRes.HTML))
	}
}

// --- Wave R3 Regression Tests (P1-1, P1-2, P1-3, P2-1, P2-2, P2-3) ---

type r3RedisDBData struct {
	strings map[string][]byte
	hashes  map[string]map[string]string
	ttlsSec map[string]int64
}

func newR3RedisDBData() *r3RedisDBData {
	return &r3RedisDBData{
		strings: map[string][]byte{},
		hashes:  map[string]map[string]string{},
		ttlsSec: map[string]int64{},
	}
}

type r3MultiDBRedisStore struct {
	mu  sync.Mutex
	dbs map[int]*r3RedisDBData
}

func newR3MultiDBRedisStore() *r3MultiDBRedisStore {
	return &r3MultiDBRedisStore{
		dbs: map[int]*r3RedisDBData{},
	}
}

func (s *r3MultiDBRedisStore) dbLocked(n int) *r3RedisDBData {
	if s.dbs[n] == nil {
		s.dbs[n] = newR3RedisDBData()
	}
	return s.dbs[n]
}

func (d *r3RedisDBData) keyType(k string) string {
	if _, ok := d.strings[k]; ok {
		return "string"
	}
	if _, ok := d.hashes[k]; ok {
		return "hash"
	}
	return "none"
}

func (d *r3RedisDBData) allKeys() []string {
	set := map[string]bool{}
	for k := range d.strings {
		set[k] = true
	}
	for k := range d.hashes {
		set[k] = true
	}
	out := make([]string, 0, len(set))
	for k := range set {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func (d *r3RedisDBData) delKey(k string) int {
	existed := d.keyType(k) != "none"
	delete(d.strings, k)
	delete(d.hashes, k)
	delete(d.ttlsSec, k)
	if existed {
		return 1
	}
	return 0
}

func startR3MultiDBRedisServer(t *testing.T, store *r3MultiDBRedisStore) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go handleR3MultiDBRedisConn(conn, store)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() { _ = ln.Close() }
}

func handleR3MultiDBRedisConn(conn net.Conn, store *r3MultiDBRedisStore) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	bw := bufio.NewWriter(conn)
	curDB := 0
	for {
		args, err := readRESPCommand(br)
		if err != nil || len(args) == 0 {
			return
		}
		cmd := strings.ToUpper(args[0])
		store.mu.Lock()
		db := store.dbLocked(curDB)
		switch cmd {
		case "PING":
			bw.WriteString("+PONG\r\n")
		case "SELECT":
			if len(args) >= 2 {
				if n, pErr := strconv.Atoi(args[1]); pErr == nil && n >= 0 {
					curDB = n
					bw.WriteString("+OK\r\n")
				} else {
					bw.WriteString("-ERR invalid DB index\r\n")
				}
			} else {
				bw.WriteString("-ERR wrong number of arguments\r\n")
			}
		case "INFO":
			writeRESPBulk(bw, "# Server\r\nredis_version:7.2.5\r\n")
		case "SCAN":
			pat := "*"
			for i := 2; i+1 < len(args); i++ {
				if strings.EqualFold(args[i], "MATCH") {
					pat = args[i+1]
				}
			}
			var matched []string
			for _, k := range db.allKeys() {
				if pat != "*" && !(strings.HasSuffix(pat, "*") && strings.HasPrefix(k, strings.TrimSuffix(pat, "*"))) && k != pat {
					continue
				}
				matched = append(matched, k)
			}
			bw.WriteString("*2\r\n")
			writeRESPBulk(bw, "0")
			fmt.Fprintf(bw, "*%d\r\n", len(matched))
			for _, k := range matched {
				writeRESPBulk(bw, k)
			}
		case "TYPE":
			fmt.Fprintf(bw, "+%s\r\n", db.keyType(args[1]))
		case "TTL":
			if db.keyType(args[1]) == "none" {
				bw.WriteString(":-2\r\n")
			} else if ttl, ok := db.ttlsSec[args[1]]; ok && ttl > 0 {
				fmt.Fprintf(bw, ":%d\r\n", ttl)
			} else {
				bw.WriteString(":-1\r\n")
			}
		case "PTTL":
			if db.keyType(args[1]) == "none" {
				bw.WriteString(":-2\r\n")
			} else if ttl, ok := db.ttlsSec[args[1]]; ok && ttl > 0 {
				fmt.Fprintf(bw, ":%d\r\n", ttl*1000)
			} else {
				bw.WriteString(":-1\r\n")
			}
		case "PEXPIRE":
			if len(args) >= 3 {
				if ms, pErr := strconv.ParseInt(args[2], 10, 64); pErr == nil && ms > 0 {
					db.ttlsSec[args[1]] = max(ms/1000, int64(1))
				}
			}
			bw.WriteString(":1\r\n")
		case "EXPIRE":
			if len(args) >= 3 {
				if sec, pErr := strconv.ParseInt(args[2], 10, 64); pErr == nil && sec > 0 {
					db.ttlsSec[args[1]] = sec
				}
			}
			bw.WriteString(":1\r\n")
		case "DEL":
			cnt := 0
			for _, k := range args[1:] {
				cnt += db.delKey(k)
			}
			fmt.Fprintf(bw, ":%d\r\n", cnt)
		case "GET":
			if v, ok := db.strings[args[1]]; ok {
				writeRESPBulk(bw, string(v))
			} else {
				bw.WriteString("$-1\r\n")
			}
		case "SET":
			db.delKey(args[1])
			db.strings[args[1]] = []byte(args[2])
			bw.WriteString("+OK\r\n")
		case "HSET":
			if db.hashes[args[1]] == nil {
				db.hashes[args[1]] = map[string]string{}
			}
			for i := 2; i+1 < len(args); i += 2 {
				db.hashes[args[1]][args[i]] = args[i+1]
			}
			bw.WriteString(":1\r\n")
		case "HGETALL":
			h := db.hashes[args[1]]
			var fs []string
			for f := range h {
				fs = append(fs, f)
			}
			slices.Sort(fs)
			fmt.Fprintf(bw, "*%d\r\n", len(fs)*2)
			for _, f := range fs {
				writeRESPBulk(bw, f)
				writeRESPBulk(bw, h[f])
			}
		case "DUMP":
			bw.WriteString("-ERR unknown command 'DUMP'\r\n")
		default:
			fmt.Fprintf(bw, "-ERR unknown command '%s'\r\n", cmd)
		}
		store.mu.Unlock()
		if err := bw.Flush(); err != nil {
			return
		}
	}
}

func TestWaveR3RedisTransferMultiKeyCrossDB(t *testing.T) {
	svc, st, _, _ := setupP3Service(t)

	srcStore := newR3MultiDBRedisStore()
	srcStore.mu.Lock()
	srcStore.dbLocked(0).strings["db0:ignore"] = []byte("should-not-copy")
	srcDB1 := srcStore.dbLocked(1)
	srcDB1.strings["k:alpha"] = []byte("val-alpha")
	srcDB1.ttlsSec["k:alpha"] = 600
	srcDB1.strings["k:beta"] = []byte("val-beta")
	srcDB1.hashes["h:profile"] = map[string]string{"name": "Alice", "role": "sre"}
	srcDB1.strings["k:exact_only"] = []byte("single-exact")
	srcDB1.strings["wild:1"] = []byte("w1")
	srcDB1.strings["wild:2"] = []byte("w2")
	srcStore.mu.Unlock()

	dstStore := newR3MultiDBRedisStore()
	srcPort, stopSrc := startR3MultiDBRedisServer(t, srcStore)
	defer stopSrc()
	dstPort, stopDst := startR3MultiDBRedisServer(t, dstStore)
	defer stopDst()

	srcConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name: "R3 Redis Src", Engine: "redis", Host: "127.0.0.1", Port: srcPort,
		TransportMode: "direct", TlsMode: "disabled", AuthMode: "none",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	dstConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name: "R3 Redis Dst", Engine: "redis", Host: "127.0.0.1", Port: dstPort,
		TransportMode: "direct", TlsMode: "disabled", AuthMode: "none",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Multi-key cross-DB transfer (source DB 1 -> target DB 2) via explicit Keys passthrough
	multiJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "transfer",
		"requestKey":         "r3-redis-xfer-multi-db",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": dstConn.ID,
		"databaseName":       "1",
		"confirmed":          true,
		"transferOptions": map[string]any{
			"targetDatabase": "2",
			"tables":         []string{"k:alpha", "k:beta", "h:profile"},
		},
	})
	if multiJob.State != state.DbJobStateSucceeded {
		t.Fatalf("Redis multi-key transfer failed: state=%s msg=%s", multiJob.State, multiJob.Message)
	}
	var sum map[string]any
	_ = json.Unmarshal(multiJob.SummaryJSON, &sum)
	if sum["keysTransferred"] != float64(3) {
		t.Fatalf("expected 3 keysTransferred, got %+v", sum)
	}
	dstStore.mu.Lock()
	if got := string(dstStore.dbLocked(2).strings["k:alpha"]); got != "val-alpha" {
		dstStore.mu.Unlock()
		t.Fatalf("expected target DB 2 k:alpha='val-alpha', got %q", got)
	}
	if ttl := dstStore.dbLocked(2).ttlsSec["k:alpha"]; ttl <= 0 {
		dstStore.mu.Unlock()
		t.Fatalf("expected target DB 2 k:alpha TTL preserved, got %d", ttl)
	}
	if got := string(dstStore.dbLocked(2).strings["k:beta"]); got != "val-beta" {
		dstStore.mu.Unlock()
		t.Fatalf("expected target DB 2 k:beta='val-beta', got %q", got)
	}
	if h := dstStore.dbLocked(2).hashes["h:profile"]; h["name"] != "Alice" || h["role"] != "sre" {
		dstStore.mu.Unlock()
		t.Fatalf("expected target DB 2 h:profile copied, got %+v", h)
	}
	if _, leaked := dstStore.dbLocked(2).strings["k:exact_only"]; leaked {
		dstStore.mu.Unlock()
		t.Fatalf("unselected key k:exact_only should not be transferred to DB 2")
	}
	if _, leaked := dstStore.dbLocked(0).strings["k:alpha"]; leaked {
		dstStore.mu.Unlock()
		t.Fatalf("k:alpha must NOT land in target DB 0 when targetDatabase='2'")
	}
	dstStore.mu.Unlock()

	// 2. Single exact key (no wildcards) using "db1" -> "db3"
	exactJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "transfer",
		"requestKey":         "r3-redis-xfer-single-exact",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": dstConn.ID,
		"databaseName":       "db1",
		"confirmed":          true,
		"transferOptions": map[string]any{
			"targetDatabase": "db3",
			"tables":         []string{"k:exact_only"},
		},
	})
	if exactJob.State != state.DbJobStateSucceeded {
		t.Fatalf("Redis single exact key transfer failed: %s %s", exactJob.State, exactJob.Message)
	}
	dstStore.mu.Lock()
	if got := string(dstStore.dbLocked(3).strings["k:exact_only"]); got != "single-exact" || len(dstStore.dbLocked(3).allKeys()) != 1 {
		dstStore.mu.Unlock()
		t.Fatalf("expected only k:exact_only in target DB 3, got %v", dstStore.dbLocked(3).allKeys())
	}
	dstStore.mu.Unlock()

	// 3. Single wildcard pattern "wild:*" from DB 1 -> DB 4
	patJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "transfer",
		"requestKey":         "r3-redis-xfer-pattern",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": dstConn.ID,
		"databaseName":       "1",
		"confirmed":          true,
		"transferOptions": map[string]any{
			"targetDatabase": "4",
			"tables":         []string{"wild:*"},
		},
	})
	if patJob.State != state.DbJobStateSucceeded {
		t.Fatalf("Redis wildcard pattern transfer failed: %s %s", patJob.State, patJob.Message)
	}
	dstStore.mu.Lock()
	db4Keys := dstStore.dbLocked(4).allKeys()
	dstStore.mu.Unlock()
	if len(db4Keys) != 2 || db4Keys[0] != "wild:1" || db4Keys[1] != "wild:2" {
		t.Fatalf("expected [wild:1 wild:2] in target DB 4, got %v", db4Keys)
	}
}

func TestWaveR3MultiTableSingleSQLFileExportAllModes(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "multi_sql_export.db")
	execSQLiteStmts(t, dbPath,
		`CREATE TABLE alpha_items (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`,
		`CREATE TABLE beta_orders (id INTEGER PRIMARY KEY, code TEXT NOT NULL)`,
		`CREATE TABLE gamma_tags (id INTEGER PRIMARY KEY, tag TEXT NOT NULL)`,
		`INSERT INTO alpha_items VALUES (1, 'A-ONE'), (2, 'A-TWO')`,
		`INSERT INTO beta_orders VALUES (10, 'ORD-10'), (20, 'ORD-20')`,
		`INSERT INTO gamma_tags VALUES (100, 'TAG-100')`,
	)
	conn := saveSQLiteConn(t, st, "Multi SQL Export", dbPath, false)

	cases := []struct {
		mode       string
		wantPrefix string
	}{
		{"", "INSERT INTO"},
		{"insert", "INSERT INTO"},
		{"replace", "INSERT OR REPLACE INTO"},
		{"insert_ignore", "INSERT OR IGNORE INTO"},
	}

	for _, tc := range cases {
		outPath := filepath.Join(dir, fmt.Sprintf("all_tables_%s.sql", nonEmptyLabel(tc.mode, "default")))
		expOpts := map[string]any{
			"format":     "sql",
			"tables":     []string{"alpha_items", "beta_orders", "gamma_tags"},
			"includeDdl": true,
		}
		if tc.mode != "" {
			expOpts["sqlWriteMode"] = tc.mode
		}
		ej := startAndWaitJob(t, svc, map[string]any{
			"kind":               "export",
			"requestKey":         "r3-multi-sql-" + nonEmptyLabel(tc.mode, "default"),
			"sourceConnectionId": conn.ID,
			"outputToken":        outPath,
			"exportOptions":      expOpts,
		})
		if ej.State != state.DbJobStateSucceeded {
			t.Fatalf("multi-table SQL export (mode=%q) failed: %s %s", tc.mode, ej.State, ej.Message)
		}
		var sum map[string]any
		_ = json.Unmarshal(ej.SummaryJSON, &sum)
		if sum["rows"] != float64(5) {
			t.Fatalf("mode=%q expected 5 total rows across 3 tables, got %+v", tc.mode, sum)
		}
		raw, err := os.ReadFile(outPath)
		if err != nil {
			t.Fatalf("mode=%q read exported SQL failed: %v", tc.mode, err)
		}
		text := string(raw)
		for _, mustHave := range []string{
			"CREATE TABLE alpha_items",
			"CREATE TABLE beta_orders",
			"CREATE TABLE gamma_tags",
			tc.wantPrefix + ` "alpha_items"`,
			tc.wantPrefix + ` "beta_orders"`,
			tc.wantPrefix + ` "gamma_tags"`,
			"'A-ONE'",
			"'ORD-20'",
			"'TAG-100'",
		} {
			if !strings.Contains(text, mustHave) {
				t.Fatalf("mode=%q missing %q in exported single .sql:\n%s", tc.mode, mustHave, text)
			}
		}

		// Execute exported SQL against a fresh SQLite DB to verify syntax & completeness end-to-end
		replayDB := filepath.Join(dir, fmt.Sprintf("replay_%s.db", nonEmptyLabel(tc.mode, "default")))
		execSQLiteStmts(t, replayDB, text)
		if c := r3QuerySQLiteInt(t, replayDB, `SELECT COUNT(*) FROM alpha_items`); c != 2 {
			t.Fatalf("mode=%q replay alpha_items count=%d, want 2", tc.mode, c)
		}
		if c := r3QuerySQLiteInt(t, replayDB, `SELECT COUNT(*) FROM beta_orders`); c != 2 {
			t.Fatalf("mode=%q replay beta_orders count=%d, want 2", tc.mode, c)
		}
		if c := r3QuerySQLiteInt(t, replayDB, `SELECT COUNT(*) FROM gamma_tags`); c != 1 {
			t.Fatalf("mode=%q replay gamma_tags count=%d, want 1", tc.mode, c)
		}
	}
}

func nonEmptyLabel(v, fallback string) string {
	if strings.TrimSpace(v) == "" {
		return fallback
	}
	return v
}

func TestWaveR3DataSyncRowWhitelistOverridesTableActionFlags(t *testing.T) {
	svc, st, collector, dir := setupP3Service(t)
	srcDB := filepath.Join(dir, "wl_src.db")
	tgtDB := filepath.Join(dir, "wl_tgt.db")

	execSQLiteStmts(t, srcDB,
		`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
		`INSERT INTO items VALUES (1, 'same')`,
		`INSERT INTO items VALUES (2, 'src_updated')`,
		`INSERT INTO items VALUES (3, 'src_insert')`,
	)
	execSQLiteStmts(t, tgtDB,
		`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)`,
		`INSERT INTO items VALUES (1, 'same')`,
		`INSERT INTO items VALUES (2, 'tgt_original')`,
		`INSERT INTO items VALUES (4, 'tgt_delete_selected')`,
		`INSERT INTO items VALUES (5, 'tgt_delete_unselected')`,
	)

	srcConn := saveSQLiteConn(t, st, "WL Src", srcDB, false)
	tgtConn := saveSQLiteConn(t, st, "WL Tgt", tgtDB, false)

	planAny, err := callRPC(t, svc, "db.diff.dataPlan", map[string]any{
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"tables":             []map[string]any{{"table": "items", "matchKeys": []string{"id"}}},
		"options":            map[string]any{"direction": "source_to_target"},
	})
	if err != nil {
		t.Fatal(err)
	}
	planID := planAny.(map[string]string)["planId"]
	done := waitForDiffDoneEvent(t, collector, planID)
	if done.Status != "succeeded" {
		t.Fatalf("data diff plan failed: %+v", done)
	}

	rowsAny, err := callRPC(t, svc, "db.diff.dataRows", map[string]any{
		"planId":       planID,
		"table":        "items",
		"actionFilter": "all",
		"offset":       0,
		"limit":        50,
	})
	if err != nil {
		t.Fatal(err)
	}
	var diffRows syncengine.DataDiffRowsResult
	rawRows, _ := json.Marshal(rowsAny)
	_ = json.Unmarshal(rawRows, &diffRows)
	rowIDByPK := map[int]string{}
	for _, r := range diffRows.Rows {
		rowIDByPK[int(r.Key["id"].(float64))] = r.RowID
	}
	for _, pk := range []int{2, 3, 4, 5} {
		if rowIDByPK[pk] == "" {
			t.Fatalf("missing rowId for pk=%d in %+v", pk, rowIDByPK)
		}
	}

	// Case 1: applyDeletes=false + selectedRowIds=[rowID(4)] -> deletes ONLY row 4 and leaves rows 2, 3, 5 untouched!
	job1 := startAndWaitJob(t, svc, map[string]any{
		"kind":               "data_sync",
		"requestKey":         "r3-wl-delete-override",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"dataSyncOptions": map[string]any{
			"planId": planID,
			"tables": []map[string]any{
				{
					"table":          "items",
					"matchKeys":      []string{"id"},
					"direction":      "source_to_target",
					"applyInserts":   true,
					"applyUpdates":   true,
					"applyDeletes":   false,
					"selectedRowIds": []string{rowIDByPK[4]},
				},
			},
		},
	})
	if job1.State != state.DbJobStateSucceeded {
		t.Fatalf("whitelist delete sync failed: %s %s", job1.State, job1.Message)
	}
	if c := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM items WHERE id=4`); c != 0 {
		t.Fatalf("expected selected row 4 deleted even when applyDeletes=false, got count=%d", c)
	}
	if c := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM items WHERE id=5`); c != 1 {
		t.Fatalf("expected unselected row 5 preserved, got count=%d", c)
	}
	if name := querySQLiteString(t, tgtDB, `SELECT name FROM items WHERE id=2`); name != "tgt_original" {
		t.Fatalf("expected unselected row 2 unchanged ('tgt_original'), got %q", name)
	}
	if c := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM items WHERE id=3`); c != 0 {
		t.Fatalf("expected unselected row 3 not inserted, got count=%d", c)
	}

	// Case 2: ALL three table toggles false + selectedRowIds=[2, 3, 5] -> table MUST NOT be skipped and all 3 actions execute!
	job2 := startAndWaitJob(t, svc, map[string]any{
		"kind":               "data_sync",
		"requestKey":         "r3-wl-all-toggles-off",
		"sourceConnectionId": srcConn.ID,
		"targetConnectionId": tgtConn.ID,
		"confirmed":          true,
		"dataSyncOptions": map[string]any{
			"planId": planID,
			"tables": []map[string]any{
				{
					"table":          "items",
					"matchKeys":      []string{"id"},
					"direction":      "source_to_target",
					"applyInserts":   false,
					"applyUpdates":   false,
					"applyDeletes":   false,
					"selectedRowIds": []string{rowIDByPK[2], rowIDByPK[3], rowIDByPK[5]},
				},
			},
		},
	})
	if job2.State != state.DbJobStateSucceeded {
		t.Fatalf("whitelist all-toggles-off sync failed: %s %s", job2.State, job2.Message)
	}
	if name := querySQLiteString(t, tgtDB, `SELECT name FROM items WHERE id=2`); name != "src_updated" {
		t.Fatalf("expected whitelisted update row 2 applied, got %q", name)
	}
	if name := querySQLiteString(t, tgtDB, `SELECT name FROM items WHERE id=3`); name != "src_insert" {
		t.Fatalf("expected whitelisted insert row 3 applied, got %q", name)
	}
	if c := r3QuerySQLiteInt(t, tgtDB, `SELECT COUNT(*) FROM items WHERE id=5`); c != 0 {
		t.Fatalf("expected whitelisted delete row 5 applied, got count=%d", c)
	}
}

func TestWaveR3TransferToSQLFileIncludesForeignKeyRestore(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	srcDB := filepath.Join(dir, "fk_sqlfile_src.db")
	execSQLiteStmts(t, srcDB,
		`PRAGMA foreign_keys = ON`,
		`CREATE TABLE parents (id INTEGER PRIMARY KEY, title TEXT NOT NULL)`,
		`CREATE TABLE children (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parents(id), note TEXT)`,
		`INSERT INTO parents VALUES (1, 'P1')`,
		`INSERT INTO children VALUES (10, 1, 'C1')`,
	)
	srcConn := saveSQLiteConn(t, st, "FK SQLFile Src", srcDB, false)

	// Target metadata connections for MySQL, PostgreSQL, and MSSQL (toSqlFile only reads dialect metadata)
	saveMetaConn := func(name, engine string) state.DbConnection {
		c, err := st.SaveDbConnection(context.Background(), state.DbConnection{
			Name: name, Engine: engine, Host: "127.0.0.1", Port: 3306, DatabaseName: "appdb",
			TransportMode: "direct", TlsMode: "disabled",
		}, state.DbConnectionSecrets{})
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	mysqlMeta := saveMetaConn("Meta MySQL", "mysql")
	pgMeta := saveMetaConn("Meta PG", "postgresql")
	mssqlMeta := saveMetaConn("Meta MSSQL", "mssql")

	cases := []struct {
		name     string
		targetID string
		wantOff  string
		wantOn   string
	}{
		{"sqlite", "", "PRAGMA foreign_keys = OFF;", "PRAGMA foreign_keys = ON;"},
		{"mysql", mysqlMeta.ID, "SET FOREIGN_KEY_CHECKS = 0;", "SET FOREIGN_KEY_CHECKS = 1;"},
		{"postgresql", pgMeta.ID, "SET session_replication_role = 'replica';", "SET session_replication_role = 'origin';"},
		{"mssql", mssqlMeta.ID, "NOCHECK CONSTRAINT ALL;", "WITH CHECK CHECK CONSTRAINT ALL;"},
	}

	for _, tc := range cases {
		sqlFile := filepath.Join(dir, "xfer_fk_"+tc.name+".sql")
		req := map[string]any{
			"kind":               "transfer",
			"requestKey":         "r3-xfer-fk-sqlfile-" + tc.name,
			"sourceConnectionId": srcConn.ID,
			"outputToken":        sqlFile,
			"transferOptions": map[string]any{
				"toSqlFile":               true,
				"disableForeignKeyChecks": true,
			},
		}
		if tc.targetID != "" {
			req["targetConnectionId"] = tc.targetID
		}
		j := startAndWaitJob(t, svc, req)
		if j.State != state.DbJobStateSucceeded {
			t.Fatalf("transfer toSqlFile (%s) failed: %s %s", tc.name, j.State, j.Message)
		}
		raw, err := os.ReadFile(sqlFile)
		if err != nil {
			t.Fatalf("read %s failed: %v", sqlFile, err)
		}
		text := string(raw)
		offIdx := strings.Index(text, tc.wantOff)
		onIdx := strings.LastIndex(text, tc.wantOn)
		if offIdx < 0 || onIdx < 0 || onIdx <= offIdx {
			t.Fatalf("dialect=%s expected both %q before %q in exported SQL:\n%s", tc.name, tc.wantOff, tc.wantOn, text)
		}
	}
}

func TestWaveR3MultiSheetImportRespectsPerSheetCreateTable(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "ms_create_table.db")
	execSQLiteStmts(t, dbPath, `CREATE TABLE existing_sheet_tbl (id INTEGER PRIMARY KEY, name TEXT)`)
	conn := saveSQLiteConn(t, st, "MS CreateTable SQLite", dbPath, false)

	xlsxPath := filepath.Join(dir, "per_sheet_create.xlsx")
	xf := excelize.NewFile()
	_ = xf.SetSheetName("Sheet1", "SheetA")
	_ = xf.SetSheetRow("SheetA", "A1", &[]any{"id", "name"})
	_ = xf.SetSheetRow("SheetA", "A2", &[]any{1, "Alpha"})
	_, _ = xf.NewSheet("SheetB")
	_ = xf.SetSheetRow("SheetB", "A1", &[]any{"id", "label"})
	_ = xf.SetSheetRow("SheetB", "A2", &[]any{10, "Beta"})
	if err := xf.SaveAs(xlsxPath); err != nil {
		t.Fatal(err)
	}
	_ = xf.Close()

	// Top-level createTable=true MUST NOT override per-sheet createTable=false!
	failJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-ms-no-override",
		"targetConnectionId": conn.ID,
		"sourceToken":        xlsxPath,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format":      "xlsx",
			"createTable": true,
			"sheetMappings": []map[string]any{
				{"sheet": "SheetA", "targetTable": "existing_sheet_tbl", "createTable": false},
				{"sheet": "SheetB", "targetTable": "should_not_auto_create", "createTable": false},
			},
		},
	})
	if failJob.State != state.DbJobStateFailed {
		t.Fatalf("expected failure when sheet createTable=false targets missing table even with top-level createTable=true, got state=%s msg=%s", failJob.State, failJob.Message)
	}
	if c := r3QuerySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='should_not_auto_create'`); c != 0 {
		t.Fatalf("table should_not_auto_create must NOT have been auto-created")
	}
	// Reset existing_sheet_tbl before verifying mixed per-sheet flags (SheetA already inserted id=1 before SheetB failed).
	execSQLiteStmts(t, dbPath, `DELETE FROM existing_sheet_tbl`)

	// Mixed per-sheet flags: SheetA createTable=false (existing) + SheetB createTable=true (auto-create) -> succeeds!
	okJob := startAndWaitJob(t, svc, map[string]any{
		"kind":               "import",
		"requestKey":         "r3-ms-mixed-create",
		"targetConnectionId": conn.ID,
		"sourceToken":        xlsxPath,
		"confirmed":          true,
		"importOptions": map[string]any{
			"format":      "xlsx",
			"createTable": true,
			"sheetMappings": []map[string]any{
				{"sheet": "SheetA", "targetTable": "existing_sheet_tbl", "createTable": false},
				{"sheet": "SheetB", "targetTable": "auto_created_sheet_tbl", "createTable": true},
			},
		},
	})
	if okJob.State != state.DbJobStateSucceeded {
		t.Fatalf("mixed multi-sheet import failed: %s %s", okJob.State, okJob.Message)
	}
	if c := r3QuerySQLiteInt(t, dbPath, `SELECT COUNT(*) FROM auto_created_sheet_tbl`); c != 1 {
		t.Fatalf("expected 1 row in auto_created_sheet_tbl, got %d", c)
	}
}

func TestWaveR3ManagedBackupNoSameSecondCollisionAndPruneSafe(t *testing.T) {
	svc, st, _, dir := setupP3Service(t)
	dbPath := filepath.Join(dir, "bk_collision.db")
	execSQLiteStmts(t, dbPath, `CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT)`, `INSERT INTO notes VALUES (1, 'hello')`)
	conn := saveSQLiteConn(t, st, "BK Collision SQLite", dbPath, false)

	// Run 3 back-to-back managed backups rapidly (within the same second)
	for i := 1; i <= 3; i++ {
		j := startAndWaitJob(t, svc, map[string]any{
			"kind":               "backup",
			"requestKey":         fmt.Sprintf("r3-bk-rapid-%d", i),
			"sourceConnectionId": conn.ID,
			"backupOptions":      map[string]any{"format": "sql"},
		})
		if j.State != state.DbJobStateSucceeded {
			t.Fatalf("rapid backup #%d failed: %s %s", i, j.State, j.Message)
		}
	}

	backups, err := st.ListDbBackups(context.Background(), conn.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(backups) != 3 {
		t.Fatalf("expected 3 backup records, got %d", len(backups))
	}
	seenPaths := map[string]bool{}
	for _, b := range backups {
		if seenPaths[b.StoragePath] {
			t.Fatalf("collision detected! duplicate backup storagePath: %s", b.StoragePath)
		}
		seenPaths[b.StoragePath] = true
		if fi, sErr := os.Stat(b.StoragePath); sErr != nil || fi.Size() == 0 {
			t.Fatalf("expected distinct non-empty backup file %s: err=%v", b.StoragePath, sErr)
		}
	}

	// Prune keepCount=1 with deleteFiles=true -> MUST NOT delete the surviving backup's file!
	pruneAny, err := callRPC(t, svc, "db.backup.prune", map[string]any{
		"connectionId": conn.ID,
		"keepCount":    1,
		"dryRun":       false,
		"deleteFiles":  true,
	})
	if err != nil {
		t.Fatalf("prune failed: %v", err)
	}
	var pruneRes jobs.BackupPruneResult
	bp, _ := json.Marshal(pruneAny)
	_ = json.Unmarshal(bp, &pruneRes)
	if pruneRes.PrunedCount != 2 {
		t.Fatalf("expected 2 pruned backups, got %+v", pruneRes)
	}

	remaining, err := st.ListDbBackups(context.Background(), conn.ID, "")
	if err != nil {
		t.Fatal(err)
	}
	if len(remaining) != 1 {
		t.Fatalf("expected 1 surviving backup, got %d", len(remaining))
	}
	if fi, sErr := os.Stat(remaining[0].StoragePath); sErr != nil || fi.Size() == 0 {
		t.Fatalf("surviving backup file %s was mistakenly removed or empty: err=%v", remaining[0].StoragePath, sErr)
	}
}

