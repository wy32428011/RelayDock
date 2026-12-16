package jobs

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"
	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/state"
)

func TestLosslessLOBExportTransferDataSyncAndMultiSheetXLSX(t *testing.T) {
	ctx := context.Background()
	_, workDir, st, srcConn, mgr := setupPhase2JobEnv(t)

	// Populate source SQLite with 2 tables: one containing >36KiB text & >20KiB binary BLOB, and a second table.
	srcDB, err := sql.Open("sqlite", srcConn.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = srcDB.Exec(`
		CREATE TABLE blobs_a (id INTEGER PRIMARY KEY, title TEXT, big_text TEXT, big_blob BLOB);
		CREATE TABLE metrics_b (id INTEGER PRIMARY KEY, metric TEXT, val REAL);
	`)
	if err != nil {
		t.Fatal(err)
	}

	bigText := strings.Repeat("RelayDock-Export-Lossless-中文内容-9876543210-", 1000) // ~46 KiB
	bigBlob := make([]byte, 20*1024)                                               // 20 KiB
	for i := range bigBlob {
		bigBlob[i] = byte((i*31 + 7) % 256)
	}
	bigBlob[0], bigBlob[1], bigBlob[2], bigBlob[3] = 0x89, 0x50, 0x4E, 0x47
	bigBlob[4] = 0x00

	if _, err := srcDB.Exec(`INSERT INTO blobs_a (id, title, big_text, big_blob) VALUES (?, ?, ?, ?)`, 1, "doc-1", bigText, bigBlob); err != nil {
		t.Fatal(err)
	}
	if _, err := srcDB.Exec(`INSERT INTO metrics_b (id, metric, val) VALUES (1, 'cpu', 42.5), (2, 'mem', 71.25)`); err != nil {
		t.Fatal(err)
	}
	_ = srcDB.Close()

	// 1. Export CSV -> full 46 KiB text and full 20 KiB hex blob
	csvOut := filepath.Join(workDir, "blobs.csv")
	jCSV, err := mgr.Start(ctx, JobSpec{
		Kind:               "export",
		RequestKey:         "r1-exp-csv",
		SourceConnectionID: srcConn.ID,
		OutputToken:        csvOut,
		ExportOptions:      &ExportJobOptions{Format: "csv", Tables: []string{"blobs_a"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jCSV.ID, state.DbJobStateSucceeded)
	csvBytes, err := os.ReadFile(csvOut)
	if err != nil {
		t.Fatal(err)
	}
	recs, err := csv.NewReader(bytes.NewReader(csvBytes)).ReadAll()
	if err != nil || len(recs) != 2 {
		t.Fatalf("unexpected CSV rows: len=%d err=%v", len(recs), err)
	}
	if recs[1][2] != bigText {
		t.Fatalf("CSV big_text truncated: got %d want %d", len(recs[1][2]), len(bigText))
	}
	wantHex := "0x" + hex.EncodeToString(bigBlob)
	if recs[1][3] != wantHex {
		t.Fatalf("CSV big_blob truncated: got len=%d want len=%d", len(recs[1][3]), len(wantHex))
	}

	// 2. Export JSON -> full text and base64-encoded full 20 KiB blob
	jsonOut := filepath.Join(workDir, "blobs.json")
	jJSON, err := mgr.Start(ctx, JobSpec{
		Kind:               "export",
		RequestKey:         "r1-exp-json",
		SourceConnectionID: srcConn.ID,
		OutputToken:        jsonOut,
		ExportOptions:      &ExportJobOptions{Format: "json", Tables: []string{"blobs_a"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jJSON.ID, state.DbJobStateSucceeded)
	jsonBytes, err := os.ReadFile(jsonOut)
	if err != nil {
		t.Fatal(err)
	}
	var jsonRows []map[string]any
	if err := json.Unmarshal(jsonBytes, &jsonRows); err != nil || len(jsonRows) != 1 {
		t.Fatalf("JSON export parse failed: %v", err)
	}
	if jsonRows[0]["big_text"] != bigText {
		t.Fatalf("JSON big_text mismatch")
	}
	decodedBlob, err := base64.StdEncoding.DecodeString(jsonRows[0]["big_blob"].(string))
	if err != nil || !bytes.Equal(decodedBlob, bigBlob) {
		t.Fatalf("JSON big_blob mismatch: err=%v len=%d want=%d", err, len(decodedBlob), len(bigBlob))
	}

	// 3. Multi-table export to a SINGLE .xlsx file -> BOTH tables appear as distinct sheets;
	// because blobs_a contains 2 cells exceeding Excel's 32,767-char hard ceiling, the job MUST
	// complete as succeeded_with_warning with explicit truncatedCells count and warning log.
	xlsxOut := filepath.Join(workDir, "multi_tables.xlsx")
	jXLSX, err := mgr.Start(ctx, JobSpec{
		Kind:               "export",
		RequestKey:         "r1-exp-xlsx-multi",
		SourceConnectionID: srcConn.ID,
		OutputToken:        xlsxOut,
		ExportOptions:      &ExportJobOptions{Format: "xlsx", Tables: []string{"blobs_a", "metrics_b"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jXLSX.ID, state.DbJobStateWarning)
	xlsxJob, err := st.GetDbJob(ctx, jXLSX.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(xlsxJob.SummaryJSON), `"truncatedCells":2`) {
		t.Fatalf("expected truncatedCells:2 in xlsx summary, got %s", string(xlsxJob.SummaryJSON))
	}
	xlsxDetail, err := st.GetDbJobDetail(ctx, jXLSX.ID, 0)
	if err != nil {
		t.Fatal(err)
	}
	foundWarnLog := false
	for _, lg := range xlsxDetail.Logs {
		if lg.Level == "warn" && strings.Contains(lg.Text, "32767") && strings.Contains(lg.Text, "CSV") {
			foundWarnLog = true
			break
		}
	}
	if !foundWarnLog {
		t.Fatalf("expected explicit 32767-char warning log in xlsx job logs: %+v", xlsxDetail.Logs)
	}

	xf, err := excelize.OpenFile(xlsxOut)
	if err != nil {
		t.Fatalf("open multi-sheet xlsx failed: %v", err)
	}
	defer xf.Close()
	sheets := xf.GetSheetList()
	if len(sheets) != 2 || sheets[0] != "blobs_a" || sheets[1] != "metrics_b" {
		t.Fatalf("expected sheets [blobs_a metrics_b], got %v", sheets)
	}
	mRows, err := xf.GetRows("metrics_b")
	if err != nil || len(mRows) != 3 {
		t.Fatalf("expected 3 rows (header + 2 data) in metrics_b sheet, got %v err=%v", mRows, err)
	}

	// Normal-size XLSX export (<= 32,767 chars) finishes cleanly as succeeded (no warnings)
	xlsxCleanOut := filepath.Join(workDir, "metrics_clean.xlsx")
	jXLSXClean, err := mgr.Start(ctx, JobSpec{
		Kind:               "export",
		RequestKey:         "r1-exp-xlsx-clean",
		SourceConnectionID: srcConn.ID,
		OutputToken:        xlsxCleanOut,
		ExportOptions:      &ExportJobOptions{Format: "xlsx", Tables: []string{"metrics_b"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jXLSXClean.ID, state.DbJobStateSucceeded)

	// 4. Transfer to a second SQLite DB -> verify exact byte-for-byte big_text & big_blob
	tgtPath := filepath.Join(workDir, "target_transfer.sqlite")
	tgtConn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "Transfer Target",
		Engine:        "sqlite",
		FilePath:      tgtPath,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	jTr, err := mgr.Start(ctx, JobSpec{
		Kind:               "transfer",
		RequestKey:         "r1-transfer-lob",
		SourceConnectionID: srcConn.ID,
		TargetConnectionID: tgtConn.ID,
		Confirmed:          true,
		TransferOptions:    &syncengine.TransferJobOptions{Tables: []string{"blobs_a", "metrics_b"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jTr.ID, state.DbJobStateSucceeded)

	verifyLOBInSQLite(t, tgtPath, 1, bigText, bigBlob)

	// 5. Data Sync: update source row with new >40KiB text & >18KiB blob, run data_sync, verify bit-for-bit equality
	bigText2 := strings.Repeat("Updated-Sync-Payload-UTF8-同步测试-", 1200)
	bigBlob2 := make([]byte, 18*1024)
	for i := range bigBlob2 {
		bigBlob2[i] = byte((i*17 + 3) % 256)
	}
	srcDB2, err := sql.Open("sqlite", srcConn.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := srcDB2.Exec(`UPDATE blobs_a SET big_text = ?, big_blob = ? WHERE id = 1`, bigText2, bigBlob2); err != nil {
		t.Fatal(err)
	}
	_ = srcDB2.Close()

	jSync, err := mgr.Start(ctx, JobSpec{
		Kind:               "data_sync",
		RequestKey:         "r1-sync-lob",
		SourceConnectionID: srcConn.ID,
		TargetConnectionID: tgtConn.ID,
		Confirmed:          true,
		DataSyncOptions: &syncengine.DataSyncJobOptions{
			Tables: []syncengine.DataSyncTableOption{
				{Table: "blobs_a", MatchKeys: []string{"id"}, ApplyInserts: true, ApplyUpdates: true, ApplyDeletes: false},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jSync.ID, state.DbJobStateSucceeded)
	verifyLOBInSQLite(t, tgtPath, 1, bigText2, bigBlob2)

	// 6. Verify buildUpsertTemplate supports domestic dialects via BaseSQLFamily
	for _, eng := range []string{"tidb", "oceanbase_mysql"} {
		drv, _ := driver.Get(eng)
		up := buildUpsertTemplate(drv.Dialect(), "`t`", []string{"id", "v"}, []string{"id"}, []string{"v"})
		if !strings.Contains(up, "ON DUPLICATE KEY UPDATE") {
			t.Fatalf("%s expected MySQL upsert template, got %q", eng, up)
		}
	}
	for _, eng := range []string{"kingbase", "opengauss"} {
		drv, _ := driver.Get(eng)
		up := buildUpsertTemplate(drv.Dialect(), `"t"`, []string{"id", "v"}, []string{"id"}, []string{"v"})
		if !strings.Contains(up, "ON CONFLICT") {
			t.Fatalf("%s expected PG upsert template, got %q", eng, up)
		}
	}
}

func verifyLOBInSQLite(t *testing.T, dbPath string, id int, wantText string, wantBlob []byte) {
	t.Helper()
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	var gotText string
	var gotBlob []byte
	if err := db.QueryRow(`SELECT big_text, big_blob FROM blobs_a WHERE id = ?`, id).Scan(&gotText, &gotBlob); err != nil {
		t.Fatalf("querying %s failed: %v", dbPath, err)
	}
	if sha256.Sum256([]byte(gotText)) != sha256.Sum256([]byte(wantText)) {
		t.Fatalf("text SHA-256 mismatch in %s (got len=%d want len=%d)", dbPath, len(gotText), len(wantText))
	}
	if sha256.Sum256(gotBlob) != sha256.Sum256(wantBlob) {
		t.Fatalf("blob SHA-256 mismatch in %s (got len=%d want len=%d)", dbPath, len(gotBlob), len(wantBlob))
	}
}

func TestSQLitePhysicalBackupAndRestoreRoundTrip(t *testing.T) {
	ctx := context.Background()
	_, workDir, st, conn, mgr := setupPhase2JobEnv(t)

	// Create initial data in SQLite DB
	db, err := sql.Open("sqlite", conn.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT, balance REAL); INSERT INTO accounts VALUES (1, 'Alice', 500.5), (2, 'Bob', 250.25);`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	// 1. Run sqlite_file physical backup (VACUUM INTO)
	jBak, err := mgr.Start(ctx, JobSpec{
		Kind:               "backup",
		RequestKey:         "r1-sqlite-phys-bak",
		SourceConnectionID: conn.ID,
		BackupOptions:      &BackupJobOptions{Format: "sqlite_file", Comment: "pre-migration snapshot"},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jBak.ID, state.DbJobStateSucceeded)
	doneBak, err := st.GetDbJob(ctx, jBak.ID)
	if err != nil {
		t.Fatal(err)
	}
	var bakSum struct {
		BackupID string `json:"backupId"`
		Format   string `json:"format"`
	}
	if err := json.Unmarshal(doneBak.SummaryJSON, &bakSum); err != nil || bakSum.BackupID == "" || bakSum.Format != "sqlite_file" {
		t.Fatalf("unexpected sqlite_file backup summary: %s", string(doneBak.SummaryJSON))
	}

	// 2. Destructively mutate target SQLite DB (drop accounts table)
	db2, err := sql.Open("sqlite", conn.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db2.Exec(`DROP TABLE accounts; CREATE TABLE trash (x INT);`); err != nil {
		t.Fatal(err)
	}
	_ = db2.Close()

	// 3. Restore from sqlite_file backupId -> must atomically restore accounts + pass integrity_check!
	jRes, err := mgr.Start(ctx, JobSpec{
		Kind:               "restore",
		RequestKey:         "r1-sqlite-phys-restore",
		TargetConnectionID: conn.ID,
		Confirmed:          true,
		RestoreOptions:     &RestoreJobOptions{BackupID: bakSum.BackupID, Mode: "execute"},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jRes.ID, state.DbJobStateSucceeded)
	doneRes, err := st.GetDbJob(ctx, jRes.ID)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(doneRes.SummaryJSON), `"sqlite_file"`) || !strings.Contains(string(doneRes.SummaryJSON), `"ok"`) {
		t.Fatalf("unexpected physical restore summary: %s", string(doneRes.SummaryJSON))
	}

	// Verify restored data & integrity_check
	db3, err := sql.Open("sqlite", conn.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	defer db3.Close()
	var ic string
	if err := db3.QueryRow(`PRAGMA integrity_check`).Scan(&ic); err != nil || ic != "ok" {
		t.Fatalf("restored DB integrity_check failed: %q err=%v", ic, err)
	}
	var cnt int
	var sumBal float64
	if err := db3.QueryRow(`SELECT COUNT(*), SUM(balance) FROM accounts`).Scan(&cnt, &sumBal); err != nil || cnt != 2 || sumBal != 750.75 {
		t.Fatalf("restored DB data mismatch: cnt=%d sum=%v err=%v", cnt, sumBal, err)
	}

	// 4. Attempting to restore a corrupt sqlite_file must fail cleanly without touching the target DB
	corruptPath := filepath.Join(workDir, "corrupt.db")
	corruptBytes := append([]byte("SQLite format 3\x00"), bytes.Repeat([]byte{0xFF}, 4096)...)
	if err := os.WriteFile(corruptPath, corruptBytes, 0600); err != nil {
		t.Fatal(err)
	}
	jBad, err := mgr.Start(ctx, JobSpec{
		Kind:               "restore",
		RequestKey:         "r1-sqlite-corrupt-restore",
		TargetConnectionID: conn.ID,
		SourceToken:        corruptPath,
		Confirmed:          true,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jBad.ID, state.DbJobStateFailed)

	// Target DB must still be completely intact!
	if err := db3.QueryRow(`SELECT COUNT(*) FROM accounts`).Scan(&cnt); err != nil || cnt != 2 {
		t.Fatalf("target DB corrupted after failed restore: cnt=%d err=%v", cnt, err)
	}
}
