package dbms

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/jobs"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func TestDbBackupInspectFileRPCAndCreateDatabaseDDL(t *testing.T) {
	svc, st, _, _ := setupP3Service(t)
	ctx := context.Background()

	// Create a saved MySQL connection to verify engine compatibility checking in db.backup.inspectFile
	mysqlConn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "Test MySQL",
		Engine:        "mysql",
		Host:          "127.0.0.1",
		Port:          3306,
		Username:      "root",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	pgConn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "Test PG",
		Engine:        "postgresql",
		Host:          "127.0.0.1",
		Port:          5432,
		Username:      "postgres",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// Build a minimal valid MySQL Navicat .nb3 archive
	var gzBuf bytes.Buffer
	gw := gzip.NewWriter(&gzBuf)
	_, _ = gw.Write([]byte(`{"Name":"orders","Type":"Table","DDL":"CREATE TABLE orders (id INT)"}`))
	_ = gw.Close()
	metaGz := gzBuf.Bytes()
	sum := sha1.Sum(metaGz)
	manifest, _ := json.Marshal(map[string]any{
		"MetaVersion":  "30101",
		"DatabaseType": "MYSQL",
		"Schema":       "shop",
		"StartTime":    "1735689600",
		"Objects": []map[string]any{
			{
				"UUID": "obj-1",
				"Type": "Table",
				"Name": "orders",
				"Rows": 5,
				"Metadata": map[string]any{
					"Filename": "obj-1.meta.json.gz",
					"Checksum": strings.ToUpper(hex.EncodeToString(sum[:])),
				},
			},
		},
	})
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	_ = tw.WriteHeader(&tar.Header{Name: "meta.json", Mode: 0600, Size: int64(len(manifest))})
	_, _ = tw.Write(manifest)
	_ = tw.WriteHeader(&tar.Header{Name: "obj-1.meta.json.gz", Mode: 0600, Size: int64(len(metaGz))})
	_, _ = tw.Write(metaGz)
	_ = tw.Close()

	nb3File := filepath.Join(t.TempDir(), "shop.nb3")
	if err := os.WriteFile(nb3File, tarBuf.Bytes(), 0600); err != nil {
		t.Fatal(err)
	}

	// 1. db.backup.inspectFile compatible with MySQL
	rawParams, _ := json.Marshal(map[string]any{
		"fileToken":          nb3File,
		"targetConnectionId": mysqlConn.ID,
	})
	res, err := svc.Handle(ctx, "db.backup.inspectFile", rawParams)
	if err != nil {
		t.Fatalf("db.backup.inspectFile mysql failed: %v", err)
	}
	var inspected jobs.BackupInspectResult
	mustUnmarshal(t, res, &inspected)
	if inspected.Format != "navicat_nb3" || inspected.DatabaseType != "MYSQL" || inspected.CompatibleWithTarget == nil || !*inspected.CompatibleWithTarget {
		t.Fatalf("unexpected inspect result for mysql: %+v", inspected)
	}

	// 2. db.backup.inspectFile incompatible with PostgreSQL
	rawParamsPG, _ := json.Marshal(map[string]any{
		"fileToken":          nb3File,
		"targetConnectionId": pgConn.ID,
	})
	resPG, err := svc.Handle(ctx, "db.backup.inspectFile", rawParamsPG)
	if err != nil {
		t.Fatalf("db.backup.inspectFile pg failed: %v", err)
	}
	var inspectedPG jobs.BackupInspectResult
	mustUnmarshal(t, resPG, &inspectedPG)
	if inspectedPG.CompatibleWithTarget == nil || *inspectedPG.CompatibleWithTarget {
		t.Fatalf("expected incompatible flag for postgresql target, got %+v", inspectedPG)
	}

	// 3. db.meta.previewDDL for create_database (MySQL + PG + injection guard)
	previewRaw, _ := json.Marshal(map[string]any{
		"connectionId": mysqlConn.ID,
		"spec": map[string]any{
			"action":      "create_database",
			"database":    "app_new",
			"charset":     "utf8mb4",
			"collation":   "utf8mb4_unicode_ci",
			"ifNotExists": true,
		},
	})
	prevRes, err := svc.Handle(ctx, "db.meta.previewDDL", previewRaw)
	if err != nil {
		t.Fatalf("db.meta.previewDDL create_database failed: %v", err)
	}
	var preview driver.DDLPreview
	mustUnmarshal(t, prevRes, &preview)
	wantSQL := "CREATE DATABASE IF NOT EXISTS `app_new` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;"
	if strings.TrimSpace(preview.SQL) != wantSQL {
		t.Fatalf("expected %q, got %q", wantSQL, preview.SQL)
	}

	// Malicious charset must be rejected with BAD_PARAMS
	badCharsetRaw, _ := json.Marshal(map[string]any{
		"connectionId": mysqlConn.ID,
		"spec": map[string]any{
			"action":   "create_database",
			"database": "app_new",
			"charset":  "utf8mb4; DROP TABLE users",
		},
	})
	_, err = svc.Handle(ctx, "db.meta.previewDDL", badCharsetRaw)
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for malicious charset, got %v", err)
	}

	// PostgreSQL create_database preview
	pgPreviewRaw, _ := json.Marshal(map[string]any{
		"connectionId": pgConn.ID,
		"spec": map[string]any{
			"action":    "create_database",
			"database":  "analytics_v2",
			"charset":   "UTF8",
			"collation": "en_US.UTF-8",
		},
	})
	pgPrevRes, err := svc.Handle(ctx, "db.meta.previewDDL", pgPreviewRaw)
	if err != nil {
		t.Fatalf("PG create_database preview failed: %v", err)
	}
	var pgPrev driver.DDLPreview
	mustUnmarshal(t, pgPrevRes, &pgPrev)
	if !strings.Contains(pgPrev.SQL, `CREATE DATABASE "analytics_v2"`) || !strings.Contains(pgPrev.SQL, "ENCODING 'UTF8'") || !strings.Contains(pgPrev.SQL, "LC_COLLATE 'en_US.UTF-8'") {
		t.Fatalf("unexpected PG create_database SQL: %s", pgPrev.SQL)
	}
}
