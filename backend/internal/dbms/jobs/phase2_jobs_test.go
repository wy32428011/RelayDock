package jobs

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/transform"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func setupPhase2JobEnv(t *testing.T) (string, string, *state.Store, state.DbConnection, *Manager) {
	t.Helper()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	sqlitePath := filepath.Join(workDir, "main.sqlite")
	conn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Phase2 SQLite",
		Engine:        "sqlite",
		FilePath:      sqlitePath,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	resolver := func(ctx context.Context, connID, dbOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error) {
		c, err := st.GetDbConnection(ctx, connID)
		if err != nil {
			return driver.ResolvedConfig{}, err
		}
		return driver.ResolvedConfig{
			ConnectionID: c.ID,
			Engine:       c.Engine,
			Host:         c.Host,
			Port:         c.Port,
			DatabaseName: dbOverride,
			Username:     c.Username,
			Password:     "SecretFromVault#99",
			FilePath:     c.FilePath,
			DataDir:      dataDir,
			ReadOnly:     c.ReadOnly || forceReadOnly,
		}, nil
	}

	mgr := NewManager(st, resolver, session.NewSafeEmitter(nil))
	mgr.SetDataDir(dataDir)
	t.Cleanup(func() { mgr.Close() })
	return dataDir, workDir, st, conn, mgr
}

func TestImportAllFiveWriteModesAndExportFormats(t *testing.T) {
	dataDir, workDir, st, conn, mgr := setupPhase2JobEnv(t)

	// Write GBK-encoded CSV to test encoding auto-detection + createTable + append
	gbkCSV, _, err := transform.Bytes(simplifiedchinese.GBK.NewEncoder(), []byte("id,name,price\n1,键盘,199.5\n2,鼠标,89.0\n"))
	if err != nil {
		t.Fatal(err)
	}
	csvFile := filepath.Join(workDir, "items_gbk.csv")
	if err := os.WriteFile(csvFile, gbkCSV, 0600); err != nil {
		t.Fatal(err)
	}

	// 1. CreateTable + append
	j1, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "import",
		RequestKey:         "imp-append-1",
		TargetConnectionID: conn.ID,
		SourceToken:        csvFile,
		Confirmed:          true,
		ImportOptions: &ImportJobOptions{
			Format:      "csv",
			CreateTable: true,
			TargetTable: "items",
			WriteMode:   "append",
			ColumnMappings: []ImportColumnMapping{
				{SourceName: "id", TargetColumn: "id", TargetType: "INTEGER", PrimaryKey: true},
				{SourceName: "name", TargetColumn: "name", TargetType: "TEXT"},
				{SourceName: "price", TargetColumn: "price", TargetType: "REAL"},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, j1.ID, state.DbJobStateSucceeded)

	// 2. Upsert (updates id=2, inserts id=3)
	upsertCSV := filepath.Join(workDir, "items_upsert.csv")
	if err := os.WriteFile(upsertCSV, []byte("id,name,price\n2,静音鼠标,99.0\n3,显示器,1299.0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	j2, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "import",
		RequestKey:         "imp-upsert-1",
		TargetConnectionID: conn.ID,
		SourceToken:        upsertCSV,
		Confirmed:          true,
		ImportOptions: &ImportJobOptions{
			Format:      "csv",
			TargetTable: "items",
			WriteMode:   "upsert",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, j2.ID, state.DbJobStateSucceeded)

	// 3. Update mode (updates id=1 price)
	updCSV := filepath.Join(workDir, "items_update.csv")
	if err := os.WriteFile(updCSV, []byte("id,name,price\n1,机械键盘,259.0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	j3, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "import",
		RequestKey:         "imp-update-1",
		TargetConnectionID: conn.ID,
		SourceToken:        updCSV,
		Confirmed:          true,
		ImportOptions: &ImportJobOptions{
			Format:      "csv",
			TargetTable: "items",
			WriteMode:   "update",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, j3.ID, state.DbJobStateSucceeded)

	// 4. Delete_insert mode (replaces id=3)
	diCSV := filepath.Join(workDir, "items_delins.csv")
	if err := os.WriteFile(diCSV, []byte("id,name,price\n3,4K显示器,1999.0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	j4, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "import",
		RequestKey:         "imp-delins-1",
		TargetConnectionID: conn.ID,
		SourceToken:        diCSV,
		Confirmed:          true,
		ImportOptions: &ImportJobOptions{
			Format:      "csv",
			TargetTable: "items",
			WriteMode:   "delete_insert",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, j4.ID, state.DbJobStateSucceeded)

	// Verify table contents after append + upsert + update + delete_insert
	drv, _ := driver.Get("sqlite")
	pConn, err := drv.OpenPinned(context.Background(), driver.ResolvedConfig{
		ConnectionID: conn.ID, Engine: "sqlite", FilePath: conn.FilePath, DataDir: dataDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	browse, err := driver.BrowseTable(context.Background(), pConn, driver.DataBrowseSpec{
		Table: "items",
		Sorts: []driver.DataSort{{Column: "id", Direction: "asc"}},
	}, nil)
	_ = pConn.Close()
	if err != nil || len(browse.Rows) != 3 {
		t.Fatalf("expected 3 rows in items, got %+v err=%v", browse.Rows, err)
	}
	if browse.Rows[0][1] != "机械键盘" || browse.Rows[1][1] != "静音鼠标" || browse.Rows[2][1] != "4K显示器" {
		t.Fatalf("unexpected row values after 4 write modes: %+v", browse.Rows)
	}

	// 5. Export to XLSX, JSON, and offline HTML
	for _, fm := range []string{"xlsx", "json", "html"} {
		outFile := filepath.Join(workDir, "out."+fm)
		ej, err := mgr.Start(context.Background(), JobSpec{
			Kind:               "export",
			RequestKey:         "exp-" + fm,
			SourceConnectionID: conn.ID,
			OutputToken:        outFile,
			Objects:            []string{"items"},
			ExportOptions:      &ExportJobOptions{Format: fm, PrettyJSON: true},
		})
		if err != nil {
			t.Fatal(err)
		}
		waitJobDone(t, st, ej.ID, state.DbJobStateSucceeded)
		fi, err := os.Stat(outFile)
		if err != nil || fi.Size() == 0 {
			t.Fatalf("expected non-empty exported %s file", fm)
		}
	}

	// 6. Copy mode from the exported XLSX replaces table with exact rows
	xlsxFile := filepath.Join(workDir, "out.xlsx")
	j5, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "import",
		RequestKey:         "imp-copy-xlsx",
		TargetConnectionID: conn.ID,
		SourceToken:        xlsxFile,
		Confirmed:          true,
		ImportOptions: &ImportJobOptions{
			Format:      "xlsx",
			TargetTable: "items",
			WriteMode:   "copy",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, j5.ID, state.DbJobStateSucceeded)

	// 7. continueOnError=true should complete with warning state when one row violates PK
	dupCSV := filepath.Join(workDir, "items_dup.csv")
	if err := os.WriteFile(dupCSV, []byte("id,name,price\n1,duplicate_pk,1.0\n4,扩展坞,129.0\n"), 0600); err != nil {
		t.Fatal(err)
	}
	j6, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "import",
		RequestKey:         "imp-warn-1",
		TargetConnectionID: conn.ID,
		SourceToken:        dupCSV,
		ContinueOnError:    true,
		Confirmed:          true,
		ImportOptions: &ImportJobOptions{
			Format:          "csv",
			TargetTable:     "items",
			WriteMode:       "append",
			ContinueOnError: true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, j6.ID, state.DbJobStateWarning)
}

func TestBackupRestoreExecuteAndExtractSQL(t *testing.T) {
	dataDir, workDir, st, conn, mgr := setupPhase2JobEnv(t)

	// Seed two tables in source SQLite DB
	drv, _ := driver.Get("sqlite")
	pConn, err := drv.OpenPinned(context.Background(), driver.ResolvedConfig{
		ConnectionID: conn.ID, Engine: "sqlite", FilePath: conn.FilePath, DataDir: dataDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{
		`CREATE TABLE orders (id INTEGER PRIMARY KEY, code TEXT)`,
		`CREATE TABLE audit_logs (id INTEGER PRIMARY KEY, msg TEXT)`,
		`INSERT INTO orders VALUES (1, 'ORD-001'), (2, 'ORD-002')`,
		`INSERT INTO audit_logs VALUES (1, 'boot')`,
	} {
		if _, _, err := pConn.Exec(context.Background(), s); err != nil {
			t.Fatal(err)
		}
	}
	_ = pConn.Close()

	// 1. Run managed gzipped backup (writes into <dataDir>/db-backups/<connId>/ + saves db_backups row)
	bJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "backup",
		RequestKey:         "bk-gz-1",
		SourceConnectionID: conn.ID,
		BackupOptions: &BackupJobOptions{
			Format:   "sql_gz",
			Compress: true,
			Comment:  "daily snapshot",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, bJob.ID, state.DbJobStateSucceeded)

	backups, err := st.ListDbBackups(context.Background(), conn.ID, "")
	if err != nil || len(backups) != 1 || backups[0].Format != "sql_gz" || len(backups[0].SHA256) != 64 || backups[0].SizeBytes <= 0 {
		t.Fatalf("unexpected persisted db_backups record: %+v err=%v", backups, err)
	}
	backupID := backups[0].ID

	// 2. Restore with mode='extract_sql' filtering ONLY 'orders' (must NOT require confirmed or modify target DB)
	extractedPath := filepath.Join(workDir, "only_orders.sql")
	exJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:        "restore",
		RequestKey:  "rst-extract-1",
		Mode:        "extract_sql",
		OutputToken: extractedPath,
		RestoreOptions: &RestoreJobOptions{
			Mode:     "extract_sql",
			BackupID: backupID,
			Objects:  []string{"orders"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, exJob.ID, state.DbJobStateSucceeded)

	extractedBytes, err := os.ReadFile(extractedPath)
	if err != nil {
		t.Fatal(err)
	}
	extractedSQL := string(extractedBytes)
	if !strings.Contains(extractedSQL, "ORD-001") || !strings.Contains(extractedSQL, "CREATE TABLE orders") {
		t.Fatalf("expected orders DDL+data in extracted SQL:\n%s", extractedSQL)
	}
	if strings.Contains(extractedSQL, "audit_logs") || strings.Contains(extractedSQL, "boot") {
		t.Fatalf("audit_logs should have been filtered out of extracted SQL:\n%s", extractedSQL)
	}

	// 3. Restore with mode='execute' from gzipped backupId into a brand new SQLite DB
	dstPath := filepath.Join(workDir, "restored.sqlite")
	dstConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Restored Target",
		Engine:        "sqlite",
		FilePath:      dstPath,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	rJob, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "restore",
		RequestKey:         "rst-exec-1",
		TargetConnectionID: dstConn.ID,
		Mode:               "execute",
		Confirmed:          true,
		RestoreOptions: &RestoreJobOptions{
			Mode:     "execute",
			BackupID: backupID,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, rJob.ID, state.DbJobStateSucceeded)

	// Verify restored SQLite DB holds both tables & rows
	rConn, err := drv.OpenPinned(context.Background(), driver.ResolvedConfig{
		ConnectionID: dstConn.ID, Engine: "sqlite", FilePath: dstPath, DataDir: dataDir,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer rConn.Close()
	br, err := driver.BrowseTable(context.Background(), rConn, driver.DataBrowseSpec{Table: "orders"}, nil)
	if err != nil || len(br.Rows) != 2 {
		t.Fatalf("expected 2 restored orders rows, got %+v err=%v", br.Rows, err)
	}
}

type mockRemoteRunner struct {
	mu         sync.Mutex
	fileExists bool
	lastScript string
	lastStdin  string
	calls      []string
}

func (m *mockRemoteRunner) RunHostCommand(_ context.Context, _ state.Host, script string, stdin []byte) (string, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.calls = append(m.calls, script)
	if strings.Contains(script, "echo EXISTS") {
		if m.fileExists {
			return "EXISTS\n", "", nil
		}
		return "ABSENT\n", "", nil
	}
	if strings.Contains(script, "stat -c") {
		return "4096\n" + strings.Repeat("a", 64) + "\n", "", nil
	}
	m.lastScript = script
	m.lastStdin = string(stdin)
	return "ok", "", nil
}

func TestRemoteNativeDumpSecurityZeroPasswordInArgvAndOverwriteGuard(t *testing.T) {
	const secretPass = "UltraSecretP@ssw0rd!2026"

	// 1. Verify BuildRemoteNativeCommand NEVER leaks plaintext password in Script (argv) for MySQL/PG/MongoDB
	for _, tc := range []struct {
		engine string
		op     string
		tool   string
	}{
		{"mysql", "dump", "mysqldump"},
		{"mysql", "restore", "mysql"},
		{"postgresql", "dump", "pg_dump"},
		{"postgresql", "restore", "psql"},
		{"mongodb", "dump", "mongodump"},
		{"mongodb", "restore", "mongorestore"},
	} {
		cmd, err := BuildRemoteNativeCommand(driver.ResolvedConfig{
			Engine:       tc.engine,
			Host:         "127.0.0.1",
			Port:         driver.DefaultPort(tc.engine),
			DatabaseName: "app_prod",
			Username:     "dbadmin",
			Password:     secretPass,
		}, tc.op, "/backups/app_prod.dump", "app_prod", nil, true, true)
		if err != nil {
			t.Fatalf("BuildRemoteNativeCommand(%s/%s) failed: %v", tc.engine, tc.op, err)
		}
		if cmd.Tool != tc.tool {
			t.Fatalf("expected tool %q, got %q", tc.tool, cmd.Tool)
		}
		if strings.Contains(cmd.Script, secretPass) {
			t.Fatalf("SECURITY VIOLATION: password appeared in SSH script/argv for %s/%s:\n%s", tc.engine, tc.op, cmd.Script)
		}
		if !strings.Contains(cmd.Script, "umask 077") || !strings.Contains(cmd.Script, "chmod 600") || !strings.Contains(cmd.Script, `trap 'rm -f "$CRED_FILE"' EXIT INT TERM`) {
			t.Fatalf("expected secure 0600 temp cred file cleanup trap for %s/%s:\n%s", tc.engine, tc.op, cmd.Script)
		}
		if !strings.Contains(string(cmd.Stdin), secretPass) {
			t.Fatalf("expected password streamed exclusively via stdin for %s/%s", tc.engine, tc.op)
		}
	}

	// 2. End-to-end remote backup job with overwriteConfirmed guardrail
	_, _, st, _, mgr := setupPhase2JobEnv(t)
	host, err := st.SaveHost(context.Background(), state.Host{
		Name:        "db-host-1",
		Address:     "10.0.0.10",
		Port:        22,
		Username:    "ops",
		Auth:        "password",
		Fingerprint: "SHA256:fakefingerprint",
	}, state.Credential{Secret: "sshpass"}, false)
	if err != nil {
		t.Fatal(err)
	}

	mysqlConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Prod MySQL",
		Engine:        "mysql",
		Host:          "127.0.0.1",
		Port:          3306,
		DatabaseName:  "shop",
		Username:      "root",
		TransportMode: "relaydock_host",
		SshHostID:     host.ID,
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	mock := &mockRemoteRunner{fileExists: true}
	mgr.SetRemoteRunner(mock)

	// Existing remote file without overwriteConfirmed -> fails with DB_REMOTE_FILE_CONFLICT
	jFail, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "backup",
		RequestKey:         "rem-bk-conflict",
		SourceConnectionID: mysqlConn.ID,
		ExecutionLocation:  "remote_host",
		RemoteHostID:       host.ID,
		RemotePath:         "/backups/shop.sql.gz",
		OverwriteConfirmed: false,
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jFail.ID, state.DbJobStateFailed)
	failedJob, _ := st.GetDbJob(context.Background(), jFail.ID)
	if !strings.Contains(failedJob.Message, "已存在文件") {
		t.Fatalf("expected overwrite conflict failure message, got: %q", failedJob.Message)
	}

	// With overwriteConfirmed=true -> succeeds and records remote:// backup metadata
	jOk, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "backup",
		RequestKey:         "rem-bk-ok",
		SourceConnectionID: mysqlConn.ID,
		ExecutionLocation:  "remote_host",
		RemoteHostID:       host.ID,
		RemotePath:         "/backups/shop.sql.gz",
		OverwriteConfirmed: true,
		BackupOptions:      &BackupJobOptions{Compress: true, Comment: "remote native"},
	})
	if err != nil {
		t.Fatal(err)
	}
	waitJobDone(t, st, jOk.ID, state.DbJobStateSucceeded)

	if strings.Contains(mock.lastScript, "SecretFromVault") {
		t.Fatalf("SECURITY VIOLATION: password leaked into executed remote script")
	}
	var sum map[string]any
	okJob, _ := st.GetDbJob(context.Background(), jOk.ID)
	_ = json.Unmarshal(okJob.SummaryJSON, &sum)
	if sum["tool"] != "mysqldump" || sum["backupId"] == "" {
		t.Fatalf("unexpected remote backup summary: %+v", sum)
	}
	recs, _ := st.ListDbBackups(context.Background(), mysqlConn.ID, "")
	if len(recs) != 1 || !strings.HasPrefix(recs[0].StoragePath, "remote://") {
		t.Fatalf("expected remote:// backup record, got: %+v", recs)
	}

	// 3. Remote restore using ONLY restoreOptions.backupId (auto-resolves remote://<hostId><remotePath>)
	jRestore, err := mgr.Start(context.Background(), JobSpec{
		Kind:               "restore",
		RequestKey:         "rem-rst-by-backup-id",
		TargetConnectionID: mysqlConn.ID,
		ExecutionLocation:  "remote_host",
		Confirmed:          true,
		RestoreOptions: &RestoreJobOptions{
			Mode:     "execute",
			BackupID: recs[0].ID,
		},
	})
	if err != nil {
		t.Fatalf("expected remote restore by backupId to start cleanly, got %v", err)
	}
	waitJobDone(t, st, jRestore.ID, state.DbJobStateSucceeded)
	if !strings.Contains(mock.lastScript, "mysql --defaults-extra-file") || strings.Contains(mock.lastScript, "SecretFromVault") {
		t.Fatalf("unexpected remote restore script: %s", mock.lastScript)
	}

	// 4. Validate guardrails: MongoDB rejects local export & local backup (allows remote_host backup); import rejects format='sql'
	mongoConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Prod Mongo",
		Engine:        "mongodb",
		Host:          "127.0.0.1",
		Port:          27017,
		DatabaseName:  "analytics",
		TransportMode: "relaydock_host",
		SshHostID:     host.ID,
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	var fault *rpc.Fault
	if _, err := mgr.Validate(context.Background(), JobSpec{
		Kind: "export", RequestKey: "v-mongo-exp", SourceConnectionID: mongoConn.ID, OutputToken: "/tmp/out.csv",
	}); !errors.As(err, &fault) || fault.Code != "DB_ENGINE_UNSUPPORTED" {
		t.Fatalf("expected DB_ENGINE_UNSUPPORTED for mongodb export, got %v", err)
	}
	if _, err := mgr.Validate(context.Background(), JobSpec{
		Kind: "backup", RequestKey: "v-mongo-bk-local", SourceConnectionID: mongoConn.ID,
	}); !errors.As(err, &fault) || fault.Code != "DB_ENGINE_UNSUPPORTED" {
		t.Fatalf("expected DB_ENGINE_UNSUPPORTED for mongodb local backup, got %v", err)
	}
	if _, err := mgr.Validate(context.Background(), JobSpec{
		Kind: "backup", RequestKey: "v-mongo-bk-rem", SourceConnectionID: mongoConn.ID, ExecutionLocation: "remote_host", RemoteHostID: host.ID, RemotePath: "/backups/mongo.archive.gz",
	}); err != nil {
		t.Fatalf("expected mongodb remote_host backup allowed in Validate, got %v", err)
	}

	sqlScript := filepath.Join(t.TempDir(), "script.sql")
	_ = os.WriteFile(sqlScript, []byte("SELECT 1;"), 0600)
	if _, err := mgr.Validate(context.Background(), JobSpec{
		Kind: "import", RequestKey: "v-imp-sql", TargetConnectionID: mysqlConn.ID, SourceToken: sqlScript, ImportOptions: &ImportJobOptions{Format: "sql"},
	}); !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for import format=sql, got %v", err)
	}

	// Bad remotePath with newline injection -> rejected at Validate
	_, err = mgr.Validate(context.Background(), JobSpec{
		Kind:               "dump_sql",
		RequestKey:         "rem-bad-path",
		SourceConnectionID: mysqlConn.ID,
		ExecutionLocation:  "remote_host",
		RemoteHostID:       host.ID,
		RemotePath:         "/tmp/a.sql\nrm -rf /",
	})
	if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for newline in remotePath, got %v", err)
	}
}
