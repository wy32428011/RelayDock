package jobs

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type testNB3Object struct {
	UUID          string
	Type          string
	Name          string
	Rows          int64
	DDL           string
	SubDDL        []string
	AutoIncrement string
	Fields        []string
	IndexDDL      []string
	TriggerDDL    []string
	DataChunks    []string // raw uncompressed SQL tuple strings separated by \x1e\n
	CorruptMeta   bool
	CorruptData   bool
}

type testNB3Spec struct {
	DatabaseType string
	Catalog      string
	Schema       string
	StartTime    string
	Comment      string
	Encryption   string
	MetaVersion  string
	Objects      []testNB3Object
}

func gzipBytes(t *testing.T, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gw := gzip.NewWriter(&buf)
	if _, err := gw.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func sha1UpperHex(data []byte) string {
	sum := sha1.Sum(data)
	return strings.ToUpper(hex.EncodeToString(sum[:]))
}

func buildTestNB3(t *testing.T, dir, filename string, spec testNB3Spec) string {
	t.Helper()
	if spec.MetaVersion == "" {
		spec.MetaVersion = "30101"
	}
	if spec.StartTime == "" {
		spec.StartTime = "1735689600"
	}

	type tarEntry struct {
		name string
		data []byte
	}
	var entries []tarEntry
	manifestObjs := make([]map[string]any, 0, len(spec.Objects))

	for _, obj := range spec.Objects {
		var dataRefs []map[string]any
		for i, chunk := range obj.DataChunks {
			dataName := obj.UUID + ".data." + strings.Repeat("0", 5-len(string(rune('0'+i+1)))) + string(rune('0'+i+1)) + ".sql.gz"
			gz := gzipBytes(t, []byte(chunk))
			csum := sha1UpperHex(gz)
			if obj.CorruptData {
				csum = strings.Repeat("A", 40)
			}
			entries = append(entries, tarEntry{name: dataName, data: gz})
			dataRefs = append(dataRefs, map[string]any{
				"Filename": dataName,
				"Checksum": csum,
			})
		}

		objMetaPayload := map[string]any{
			"Name": obj.Name,
			"Type": obj.Type,
			"DDL":  obj.DDL,
		}
		if len(obj.SubDDL) > 0 {
			objMetaPayload["SubDDL"] = obj.SubDDL
		}
		if obj.AutoIncrement != "" {
			objMetaPayload["AutoIncrement"] = obj.AutoIncrement
		}
		if len(obj.Fields) > 0 {
			objMetaPayload["Fields"] = obj.Fields
		}
		if len(obj.IndexDDL) > 0 {
			objMetaPayload["IndexDDL"] = obj.IndexDDL
		}
		if len(obj.TriggerDDL) > 0 {
			objMetaPayload["TriggerDDL"] = obj.TriggerDDL
		}
		if len(dataRefs) > 0 {
			objMetaPayload["Data"] = dataRefs
		}

		rawObjMeta, err := json.Marshal(objMetaPayload)
		if err != nil {
			t.Fatal(err)
		}
		gzMeta := gzipBytes(t, rawObjMeta)
		metaFilename := obj.UUID + ".meta.json.gz"
		metaCsum := sha1UpperHex(gzMeta)
		if obj.CorruptMeta {
			metaCsum = strings.Repeat("F", 40)
		}
		entries = append(entries, tarEntry{name: metaFilename, data: gzMeta})

		manifestEntry := map[string]any{
			"UUID": obj.UUID,
			"Type": obj.Type,
			"Name": obj.Name,
			"Metadata": map[string]any{
				"Filename": metaFilename,
				"Checksum": metaCsum,
			},
		}
		if obj.Rows > 0 || len(obj.DataChunks) > 0 {
			manifestEntry["Rows"] = obj.Rows
		}
		manifestObjs = append(manifestObjs, manifestEntry)
	}

	manifest := map[string]any{
		"MetaVersion":  spec.MetaVersion,
		"DatabaseType": spec.DatabaseType,
		"Catalog":      spec.Catalog,
		"Schema":       spec.Schema,
		"StartTime":    spec.StartTime,
		"Comment":      spec.Comment,
		"Encryption":   spec.Encryption,
		"Objects":      manifestObjs,
	}
	rawManifest, err := json.Marshal(manifest)
	if err != nil {
		t.Fatal(err)
	}

	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	writeMember := func(name string, payload []byte) {
		hdr := &tar.Header{
			Name: name,
			Mode: 0600,
			Size: int64(len(payload)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(payload); err != nil {
			t.Fatal(err)
		}
	}
	writeMember("meta.json", rawManifest)
	for _, e := range entries {
		writeMember(e.name, e.data)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}

	outPath := filepath.Join(dir, filename)
	if err := os.WriteFile(outPath, tarBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}
	return outPath
}

func waitNB3Job(t *testing.T, mgr *Manager, jobID string) state.DbJob {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		detail, err := mgr.Get(context.Background(), jobID, 0)
		if err != nil {
			t.Fatal(err)
		}
		if detail.Job.State == state.DbJobStateSucceeded || detail.Job.State == state.DbJobStateFailed || detail.Job.State == state.DbJobStateCancelled || detail.Job.State == state.DbJobStateWarning {
			return detail.Job
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("job %s did not reach terminal state in time", jobID)
	return state.DbJob{}
}

func TestNavicatNB3InspectAndStreamMySQL(t *testing.T) {
	dir := t.TempDir()
	nb3Path := buildTestNB3(t, dir, "shop_mysql.nb3", testNB3Spec{
		DatabaseType: "MYSQL",
		Schema:       "shop",
		Comment:      "发版前 Navicat 备份",
		Objects: []testNB3Object{
			{
				UUID: "u-view-1",
				Type: "View",
				Name: "v_order_totals",
				DDL:  "CREATE VIEW `v_order_totals` AS SELECT `id`, `customer` FROM `orders`",
			},
			{
				UUID: "u-table-orders",
				Type: "Table",
				Name: "orders",
				Rows: 2,
				DDL:  "CREATE TABLE `orders` (`id` INT NOT NULL, `customer` VARCHAR(64), `note` TEXT, PRIMARY KEY (`id`)) ENGINE=InnoDB",
				Fields: []string{
					"`id`",
					"`customer`",
					"`note`",
				},
				AutoIncrement: "ALTER TABLE `orders` AUTO_INCREMENT = 100",
				IndexDDL:      []string{"CREATE INDEX `idx_orders_customer` ON `orders` (`customer`)"},
				SubDDL: []string{
					"ALTER TABLE `orders` ADD CONSTRAINT `fk_orders_user` FOREIGN KEY (`id`) REFERENCES `users` (`id`)",
				},
				TriggerDDL: []string{
					"CREATE TRIGGER `trg_orders_audit` AFTER INSERT ON `orders` FOR EACH ROW BEGIN SET @x = 1; END",
				},
				DataChunks: []string{
					"(1, 'O\\'Brien', 'line1\\nwith\x1esep')\x1e\n(2, 'Alice', 'plain')\x1e\n",
				},
			},
			{
				UUID: "u-table-users",
				Type: "Table",
				Name: "users",
				Rows: 1,
				DDL:  "CREATE TABLE `users` (`id` INT NOT NULL PRIMARY KEY, `name` VARCHAR(64))",
				Fields: []string{
					"`id`",
					"`name`",
				},
				DataChunks: []string{
					"(1, 'Bob')\x1e\n",
				},
			},
			{
				UUID: "u-proc-1",
				Type: "Procedure",
				Name: "sp_ping",
				DDL:  "CREATE PROCEDURE `sp_ping`() BEGIN SELECT 1; END",
			},
		},
	})

	// Inspect compatibility against MySQL & TiDB vs PostgreSQL
	mysqlInspect, err := InspectBackupFile(nb3Path, "tidb")
	if err != nil {
		t.Fatalf("InspectBackupFile mysql failed: %v", err)
	}
	if mysqlInspect.Format != "navicat_nb3" || mysqlInspect.DatabaseType != "MYSQL" || mysqlInspect.SourceDatabase != "shop" {
		t.Fatalf("unexpected inspect metadata: %+v", mysqlInspect)
	}
	if mysqlInspect.CompatibleWithTarget == nil || !*mysqlInspect.CompatibleWithTarget {
		t.Fatalf("expected tidb to be compatible with MYSQL .nb3")
	}
	if mysqlInspect.ObjectCount != 4 || mysqlInspect.TotalRows != 3 {
		t.Fatalf("expected 4 objects / 3 rows, got %d / %d", mysqlInspect.ObjectCount, mysqlInspect.TotalRows)
	}

	pgInspect, err := InspectBackupFile(nb3Path, "postgresql")
	if err != nil {
		t.Fatalf("InspectBackupFile pg failed: %v", err)
	}
	if pgInspect.CompatibleWithTarget == nil || *pgInspect.CompatibleWithTarget {
		t.Fatalf("expected postgresql to be incompatible with MYSQL .nb3")
	}

	// Stream SQL for extract file and verify ordering + escaping + DELIMITER
	arc, err := OpenNavicatNB3(nb3Path, false)
	if err != nil {
		t.Fatalf("OpenNavicatNB3 failed: %v", err)
	}
	var stmts []NB3EmittedStatement
	err = arc.StreamStatements(context.Background(), NB3StreamOptions{
		DropExisting:   true,
		ForExtractFile: true,
	}, func(st NB3EmittedStatement) error {
		stmts = append(stmts, st)
		return nil
	})
	if err != nil {
		t.Fatalf("StreamStatements failed: %v", err)
	}

	var stages []string
	var joined strings.Builder
	var delimFound bool
	var fkIdx, indexIdx, dataIdx, viewIdx, triggerIdx, cleanupIdx int
	for i, s := range stmts {
		stages = append(stages, s.Stage)
		joined.WriteString(s.SQL + "\n")
		if strings.Contains(s.RawForFile, "DELIMITER ;;") {
			delimFound = true
		}
		if s.Stage == "data" && strings.Contains(s.SQL, "orders") {
			dataIdx = i
		}
		if s.Stage == "indexes" && strings.Contains(s.SQL, "idx_orders_customer") {
			indexIdx = i
		}
		if s.Stage == "foreign_keys" && strings.Contains(s.SQL, "fk_orders_user") {
			fkIdx = i
		}
		if s.Stage == "post_objects" && strings.Contains(s.SQL, "v_order_totals") {
			viewIdx = i
		}
		if s.Stage == "triggers" && strings.Contains(s.SQL, "trg_orders_audit") {
			triggerIdx = i
		}
		if s.Stage == "cleanup" && strings.Contains(s.SQL, "FOREIGN_KEY_CHECKS = 1") {
			cleanupIdx = i
		}
	}
	allSQL := joined.String()
	if !strings.Contains(allSQL, "SET FOREIGN_KEY_CHECKS = 0") {
		t.Fatalf("missing SET FOREIGN_KEY_CHECKS = 0 in MySQL stream")
	}
	if !strings.Contains(allSQL, `'O\'Brien', 'line1\nwith`+"\x1e"+`sep'`) {
		t.Fatalf("expected backslash escape and quoted \\x1e to survive tuple scanner, got:\n%s", allSQL)
	}
	if !delimFound {
		t.Fatalf("expected DELIMITER ;; wrapper for MySQL procedure/trigger on extract")
	}
	if !(dataIdx > 0 && indexIdx > dataIdx && fkIdx > indexIdx && viewIdx > fkIdx && triggerIdx > viewIdx && cleanupIdx > triggerIdx) {
		t.Fatalf("unexpected MySQL statement order: data=%d idx=%d fk=%d view=%d trig=%d cleanup=%d stages=%v",
			dataIdx, indexIdx, fkIdx, viewIdx, triggerIdx, cleanupIdx, stages)
	}
}

func TestNavicatNB3StreamPostgreSQL(t *testing.T) {
	dir := t.TempDir()
	nb3Path := buildTestNB3(t, dir, "app_pg.nb3", testNB3Spec{
		DatabaseType: "PGSQL",
		Catalog:      "appdb",
		Schema:       "sales",
		Objects: []testNB3Object{
			{
				UUID: "pg-seq-1",
				Type: "Sequence",
				Name: "orders_id_seq",
				DDL:  `CREATE SEQUENCE "sales"."orders_id_seq"`,
				SubDDL: []string{
					`SELECT setval('"sales"."orders_id_seq"', 42, true)`,
				},
			},
			{
				UUID: "pg-tbl-1",
				Type: "Table",
				Name: "orders",
				Rows: 2,
				DDL:  `CREATE TABLE "orders" ("id" int4 GENERATED ALWAYS AS IDENTITY, "memo" text)`,
				Fields: []string{
					`"id"`,
					`"memo"`,
				},
				SubDDL: []string{
					`ALTER TABLE "orders" ADD CONSTRAINT "orders_pkey" PRIMARY KEY ("id")`,
					`ALTER TABLE "orders" ADD CONSTRAINT "fk_parent" FOREIGN KEY ("id") REFERENCES "users" ("id")`,
				},
				DataChunks: []string{
					"(1, 'it''s ok')\x1e\n(2, E'escaped\\'quote')\x1e\n",
				},
			},
		},
	})

	arc, err := OpenNavicatNB3(nb3Path, false)
	if err != nil {
		t.Fatalf("OpenNavicatNB3 PG failed: %v", err)
	}
	var stmts []NB3EmittedStatement
	if err := arc.StreamStatements(context.Background(), NB3StreamOptions{DropExisting: true}, func(st NB3EmittedStatement) error {
		stmts = append(stmts, st)
		return nil
	}); err != nil {
		t.Fatalf("StreamStatements PG failed: %v", err)
	}

	var all strings.Builder
	var pkIdx, fkIdx, seqIdx int
	for i, s := range stmts {
		all.WriteString(s.SQL + "\n")
		if strings.Contains(s.SQL, "orders_pkey") {
			pkIdx = i
		}
		if strings.Contains(s.SQL, "fk_parent") {
			fkIdx = i
		}
		if strings.Contains(s.SQL, "setval") {
			seqIdx = i
		}
	}
	text := all.String()
	for _, want := range []string{
		"SET check_function_bodies = false",
		`CREATE SCHEMA "sales"`,
		`SET search_path TO "sales", public`,
		"OVERRIDING SYSTEM VALUE",
		"(1, 'it''s ok')",
		"(2, E'escaped\\'quote')",
		"SET check_function_bodies = true",
	} {
		if !strings.Contains(text, want) {
			t.Fatalf("PostgreSQL stream missing %q in:\n%s", want, text)
		}
	}
	if !(pkIdx > 0 && fkIdx > pkIdx && seqIdx > fkIdx) {
		t.Fatalf("expected PK (%d) < FK (%d) < setval (%d)", pkIdx, fkIdx, seqIdx)
	}
}

func TestNavicatNB3EndToEndSQLiteRestoreAndExtract(t *testing.T) {
	_, workDir, _, conn, mgr := setupPhase2JobEnv(t)
	ctx := context.Background()

	// Seed an existing conflicting table in SQLite target so DropExisting=true is genuinely verified.
	db, err := sql.Open("sqlite", conn.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT); INSERT INTO users VALUES (999, 'stale');`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	nb3Path := buildTestNB3(t, workDir, "sqlite_backup.nb3", testNB3Spec{
		DatabaseType: "SQLITE",
		Catalog:      "main",
		Objects: []testNB3Object{
			{
				UUID:   "sq-users",
				Type:   "Table",
				Name:   "users",
				Rows:   2,
				DDL:    `CREATE TABLE "users" ("id" INTEGER PRIMARY KEY, "name" TEXT NOT NULL)`,
				Fields: []string{`"id"`, `"name"`},
				DataChunks: []string{
					"(1, 'Alice')\x1e\n(2, 'O''Brien\x1eTag')\x1e\n",
				},
			},
			{
				UUID:   "sq-orders",
				Type:   "Table",
				Name:   "orders",
				Rows:   2,
				DDL:    `CREATE TABLE "orders" ("id" INTEGER PRIMARY KEY, "user_id" INTEGER REFERENCES "users"("id"), "amount" INTEGER)`,
				Fields: []string{`"id"`, `"user_id"`, `"amount"`},
				DataChunks: []string{
					"(10, 1, 500)\x1e\n(11, 2, 750)\x1e\n",
				},
			},
			{
				UUID: "sq-view",
				Type: "View",
				Name: "v_user_orders",
				DDL:  `CREATE VIEW "v_user_orders" AS SELECT u.name, o.amount FROM users u JOIN orders o ON o.user_id = u.id`,
			},
		},
	})

	// 1. Validate restore spec
	valRes, err := mgr.Validate(ctx, JobSpec{
		Kind:               "restore",
		RequestKey:         "nb3-val-1",
		TargetConnectionID: conn.ID,
		SourceToken:        nb3Path,
		Mode:               "execute",
		RestoreOptions:     &RestoreJobOptions{Mode: "execute", DropExisting: true},
	})
	if err != nil || !valRes.OK || !strings.Contains(valRes.Summary, "Navicat .nb3") {
		t.Fatalf("Validate failed: res=%+v err=%v", valRes, err)
	}

	// 2. Execute live restore into real SQLite DB
	j, err := mgr.Start(ctx, JobSpec{
		Kind:               "restore",
		RequestKey:         "nb3-exec-1",
		TargetConnectionID: conn.ID,
		SourceToken:        nb3Path,
		Mode:               "execute",
		Confirmed:          true,
		RestoreOptions:     &RestoreJobOptions{Mode: "execute", DropExisting: true},
	})
	if err != nil {
		t.Fatalf("Start restore failed: %v", err)
	}
	done := waitNB3Job(t, mgr, j.ID)
	if done.State != state.DbJobStateSucceeded {
		t.Fatalf("expected restore succeeded, got state=%s err=%s summary=%s", done.State, done.Message, done.SummaryJSON)
	}

	// Query restored SQLite database
	db, err = sql.Open("sqlite", conn.FilePath)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()

	var userCount int
	if err := db.QueryRow(`SELECT COUNT(*) FROM users`).Scan(&userCount); err != nil || userCount != 2 {
		t.Fatalf("expected 2 restored users (stale row replaced), got %d err=%v", userCount, err)
	}
	var specialName string
	if err := db.QueryRow(`SELECT name FROM users WHERE id = 2`).Scan(&specialName); err != nil || specialName != "O'Brien\x1eTag" {
		t.Fatalf("expected exact special string with quote + \\x1e, got %q err=%v", specialName, err)
	}
	var viewSum int
	if err := db.QueryRow(`SELECT SUM(amount) FROM v_user_orders`).Scan(&viewSum); err != nil || viewSum != 1250 {
		t.Fatalf("expected view sum 1250, got %d err=%v", viewSum, err)
	}

	// 3. Extract SQL to file with selective object filter (only users)
	extractPath := filepath.Join(workDir, "extracted_users.sql")
	jEx, err := mgr.Start(ctx, JobSpec{
		Kind:               "restore",
		RequestKey:         "nb3-extract-1",
		TargetConnectionID: conn.ID,
		SourceToken:        nb3Path,
		OutputToken:        extractPath,
		Mode:               "extract_sql",
		Confirmed:          true,
		RestoreOptions: &RestoreJobOptions{
			Mode:         "extract_sql",
			DropExisting: true,
			Objects:      []string{"users"},
		},
	})
	if err != nil {
		t.Fatalf("Start extract_sql failed: %v", err)
	}
	doneEx := waitNB3Job(t, mgr, jEx.ID)
	if doneEx.State != state.DbJobStateSucceeded {
		t.Fatalf("expected extract_sql succeeded, got %s (%s)", doneEx.State, doneEx.Message)
	}
	extractedBytes, err := os.ReadFile(extractPath)
	if err != nil {
		t.Fatal(err)
	}
	extractedText := string(extractedBytes)
	if !strings.Contains(extractedText, `CREATE TABLE "users"`) || strings.Contains(extractedText, `CREATE TABLE "orders"`) {
		t.Fatalf("expected selective extract to include only users, got:\n%s", extractedText)
	}

	// 4. Direct run_sql_file on .nb3 also works seamlessly
	jRun, err := mgr.Start(ctx, JobSpec{
		Kind:               "run_sql_file",
		RequestKey:         "nb3-runsql-1",
		TargetConnectionID: conn.ID,
		SourceToken:        nb3Path,
		Confirmed:          true,
	})
	if err != nil {
		t.Fatalf("Start run_sql_file on .nb3 failed: %v", err)
	}
	doneRun := waitNB3Job(t, mgr, jRun.ID)
	if doneRun.State != state.DbJobStateSucceeded {
		t.Fatalf("expected run_sql_file on .nb3 succeeded, got %s (%s)", doneRun.State, doneRun.Message)
	}
}

func TestNavicatNB3ErrorPaths(t *testing.T) {
	_, workDir, _, sqliteConn, mgr := setupPhase2JobEnv(t)
	ctx := context.Background()

	assertFaultCode := func(t *testing.T, err error, want string) {
		t.Helper()
		var fault *rpc.Fault
		if !errors.As(err, &fault) {
			t.Fatalf("expected rpc.Fault(%s), got %T (%v)", want, err, err)
		}
		if fault.Code != want {
			t.Fatalf("expected fault code %s, got %s (%s)", want, fault.Code, fault.Message)
		}
	}

	// 1. Legacy Navicat 11 .psc
	pscPath := filepath.Join(workDir, "legacy.psc")
	if err := os.WriteFile(pscPath, []byte("legacy navicat 11 backup"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err := InspectBackupFile(pscPath, "mysql")
	assertFaultCode(t, err, "DB_BACKUP_LEGACY_PSC")

	// 2. Corrupted .nb3 (non-tar garbage)
	badPath := filepath.Join(workDir, "broken.nb3")
	if err := os.WriteFile(badPath, []byte("not a tar archive at all"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err = InspectBackupFile(badPath, "mysql")
	assertFaultCode(t, err, "DB_BACKUP_INVALID")

	// 3. Encrypted .nb3 -> Inspect succeeds with Encrypted=true, Validate rejects with DB_BACKUP_ENCRYPTED
	encPath := buildTestNB3(t, workDir, "encrypted.nb3", testNB3Spec{
		DatabaseType: "MYSQL",
		Schema:       "secret_db",
		Encryption:   "AES",
		Objects: []testNB3Object{
			{UUID: "e-1", Type: "Table", Name: "secrets", Rows: 10, DDL: "CREATE TABLE secrets (id INT)"},
		},
	})
	encInfo, err := InspectBackupFile(encPath, "mysql")
	if err != nil {
		t.Fatalf("InspectBackupFile encrypted preview should succeed, got %v", err)
	}
	if !encInfo.Encrypted || len(encInfo.Warnings) == 0 {
		t.Fatalf("expected encrypted=true with warnings, got %+v", encInfo)
	}
	_, err = mgr.Validate(ctx, JobSpec{
		Kind:               "restore",
		RequestKey:         "nb3-enc-1",
		TargetConnectionID: sqliteConn.ID,
		SourceToken:        encPath,
		Mode:               "execute",
	})
	assertFaultCode(t, err, "DB_BACKUP_ENCRYPTED")

	// 4. Corrupted metadata SHA-1 checksum -> DB_BACKUP_CORRUPTED
	corruptMetaPath := buildTestNB3(t, workDir, "corrupt_meta.nb3", testNB3Spec{
		DatabaseType: "SQLITE",
		Objects: []testNB3Object{
			{UUID: "c-1", Type: "Table", Name: "t1", DDL: "CREATE TABLE t1 (id INT)", CorruptMeta: true},
		},
	})
	_, err = OpenNavicatNB3(corruptMetaPath, false)
	assertFaultCode(t, err, "DB_BACKUP_CORRUPTED")

	// 5. Corrupted data chunk SHA-1 checksum -> DB_BACKUP_CORRUPTED during stream
	corruptDataPath := buildTestNB3(t, workDir, "corrupt_data.nb3", testNB3Spec{
		DatabaseType: "SQLITE",
		Objects: []testNB3Object{
			{
				UUID:        "c-2",
				Type:        "Table",
				Name:        "t2",
				Rows:        1,
				DDL:         "CREATE TABLE t2 (id INT)",
				Fields:      []string{"id"},
				DataChunks:  []string{"(1)\x1e\n"},
				CorruptData: true,
			},
		},
	})
	arc, err := OpenNavicatNB3(corruptDataPath, false)
	if err != nil {
		t.Fatalf("opening archive with corrupt data chunk should succeed until chunk read: %v", err)
	}
	err = arc.StreamStatements(ctx, NB3StreamOptions{}, func(NB3EmittedStatement) error { return nil })
	assertFaultCode(t, err, "DB_BACKUP_CORRUPTED")

	// 6. Cross-engine restore (MySQL .nb3 into SQLite connection) -> DB_BACKUP_ENGINE_MISMATCH
	mysqlPath := buildTestNB3(t, workDir, "mysql_only.nb3", testNB3Spec{
		DatabaseType: "MYSQL",
		Schema:       "app",
		Objects: []testNB3Object{
			{UUID: "m-1", Type: "Table", Name: "users", DDL: "CREATE TABLE users (id INT)"},
		},
	})
	_, err = mgr.Validate(ctx, JobSpec{
		Kind:               "restore",
		RequestKey:         "nb3-mismatch-1",
		TargetConnectionID: sqliteConn.ID,
		SourceToken:        mysqlPath,
		Mode:               "execute",
	})
	assertFaultCode(t, err, "DB_BACKUP_ENGINE_MISMATCH")
}
