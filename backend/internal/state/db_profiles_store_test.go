package state

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestDbProfilesCRUDAndAllKinds(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	srcConn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-prof-src",
		Name:          "源 MySQL",
		Engine:        "mysql",
		Host:          "192.0.2.10",
		Port:          3306,
		TransportMode: "direct",
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	dstConn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-prof-dst",
		Name:          "目标 PG",
		Engine:        "postgresql",
		Host:          "192.0.2.20",
		Port:          5432,
		TransportMode: "direct",
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// Empty list returns non-nil empty slice.
	empty, err := s.ListDbProfiles(ctx, "")
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v err=%v", empty, err)
	}

	// Verify all 8 whitelisted kinds can be saved and listed.
	allKinds := []string{
		DbProfileKindImport,
		DbProfileKindExport,
		DbProfileKindTransfer,
		DbProfileKindSchemaSync,
		DbProfileKindDataSync,
		DbProfileKindBackup,
		DbProfileKindDataGen,
		DbProfileKindDumpSQL,
	}
	for _, kind := range allKinds {
		if !ValidDbProfileKind(kind) {
			t.Fatalf("ValidDbProfileKind(%q) = false", kind)
		}
		p, err := s.SaveDbProfile(ctx, DbProfile{
			Kind:         kind,
			Name:         "共享名称", // Same name across different kinds is allowed by UNIQUE(kind, name_key).
			Description:  "描述-" + kind,
			SourceConnID: srcConn.ID,
			TargetConnID: dstConn.ID,
			SpecJSON:     "", // Empty defaults to "{}"
		})
		if err != nil {
			t.Fatalf("SaveDbProfile(%s) failed: %v", kind, err)
		}
		if p.ID == "" || p.SpecJSON != "{}" || p.CreatedAt == "" || p.UpdatedAt == "" {
			t.Fatalf("unexpected saved profile for %s: %+v", kind, p)
		}
	}

	all, err := s.ListDbProfiles(ctx, "")
	if err != nil || len(all) != len(allKinds) {
		t.Fatalf("expected %d profiles, got %d (err=%v)", len(allKinds), len(all), err)
	}

	// Filter by kind (case-insensitive input trimmed).
	imports, err := s.ListDbProfiles(ctx, " IMPORT ")
	if err != nil || len(imports) != 1 || imports[0].Kind != DbProfileKindImport {
		t.Fatalf("unexpected import profiles: %+v err=%v", imports, err)
	}

	// Verify camelCase JSON wire shape.
	rawJSON, err := json.Marshal(imports[0])
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rawJSON, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "kind", "name", "description", "sourceConnId", "targetConnId", "specJson", "createdAt", "updatedAt"} {
		if _, ok := decoded[key]; !ok {
			t.Fatalf("missing expected camelCase JSON key %q in %s", key, string(rawJSON))
		}
	}

	// Update existing profile: preserves CreatedAt, updates Name/Description/SpecJSON, allows same-ID case change.
	orig := imports[0]
	time.Sleep(2 * time.Millisecond)
	legitSpec := `{"format":"csv","encoding":"utf-8","delimiter":",","hasHeader":true,"targetTable":"orders","writeMode":"upsert","batchSize":1000,"primaryKey":["id"],"foreignKeys":["user_id"],"matchKeys":["order_no"],"keySeparator":":","bypassTriggers":false,"authMode":"none","tokenizer":"standard","whereClause":"status = 'paid' AND password_hash IS NOT NULL","comment":"nightly import by ops@example.com","docUrl":"https://docs.example.com/import","note":"Basic configuration for nightly import"}`
	updated, err := s.SaveDbProfile(ctx, DbProfile{
		ID:           orig.ID,
		Kind:         DbProfileKindImport,
		Name:         "  订单导入方案  ",
		Description:  "多行说明\n第二行",
		SourceConnID: srcConn.ID,
		SpecJSON:     legitSpec,
	})
	if err != nil {
		t.Fatalf("update profile failed: %v", err)
	}
	if updated.CreatedAt != orig.CreatedAt {
		t.Fatalf("CreatedAt changed on update: %q -> %q", orig.CreatedAt, updated.CreatedAt)
	}
	if updated.Name != "订单导入方案" || updated.TargetConnID != "" || updated.SpecJSON != legitSpec {
		t.Fatalf("unexpected updated profile: %+v", updated)
	}
	fetched, err := s.GetDbProfile(ctx, orig.ID)
	if err != nil || fetched != updated {
		t.Fatalf("GetDbProfile mismatch: got=%+v want=%+v err=%v", fetched, updated, err)
	}

	// Deleting a referenced DbConnection triggers ON DELETE SET NULL on source_conn_id / target_conn_id.
	if err := s.DeleteDbConnection(ctx, srcConn.ID); err != nil {
		t.Fatal(err)
	}
	afterConnDel, err := s.GetDbProfile(ctx, orig.ID)
	if err != nil || afterConnDel.SourceConnID != "" {
		t.Fatalf("expected sourceConnId cleared via ON DELETE SET NULL, got %+v err=%v", afterConnDel, err)
	}

	// Referencing non-existent connection returns DB_NOT_FOUND.
	_, err = s.SaveDbProfile(ctx, DbProfile{
		Kind:         DbProfileKindExport,
		Name:         "无效源连接",
		SourceConnID: "conn-does-not-exist",
		SpecJSON:     `{}`,
	})
	assertFault(t, err, "DB_NOT_FOUND")

	// Delete profile returns true once, false on repeat, and Get returns DB_NOT_FOUND.
	deleted, err := s.DeleteDbProfile(ctx, orig.ID)
	if err != nil || !deleted {
		t.Fatalf("expected DeleteDbProfile=true, got %v err=%v", deleted, err)
	}
	deletedAgain, err := s.DeleteDbProfile(ctx, orig.ID)
	if err != nil || deletedAgain {
		t.Fatalf("expected repeat DeleteDbProfile=false, got %v err=%v", deletedAgain, err)
	}
	_, err = s.GetDbProfile(ctx, orig.ID)
	assertFault(t, err, "DB_NOT_FOUND")
}

func TestDbProfilesCaseInsensitiveConflict(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	p1, err := s.SaveDbProfile(ctx, DbProfile{
		Kind:     DbProfileKindExport,
		Name:     "Nightly Export",
		SpecJSON: `{"format":"csv"}`,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Different ID, same kind, different case + whitespace -> DB_PROFILE_CONFLICT.
	for _, conflictingName := range []string{"nightly export", "  NIGHTLY EXPORT  ", "NiGhTlY eXpOrT"} {
		_, err := s.SaveDbProfile(ctx, DbProfile{
			Kind:     DbProfileKindExport,
			Name:     conflictingName,
			SpecJSON: `{"format":"json"}`,
		})
		assertFault(t, err, "DB_PROFILE_CONFLICT")
	}

	// Updating the SAME profile ID with different case succeeds.
	p1.Name = "nightly export"
	p1, err = s.SaveDbProfile(ctx, p1)
	if err != nil || p1.Name != "nightly export" {
		t.Fatalf("self case-change update failed: %+v err=%v", p1, err)
	}

	// Same name under a different kind succeeds.
	p2, err := s.SaveDbProfile(ctx, DbProfile{
		Kind:     DbProfileKindBackup,
		Name:     "NIGHTLY EXPORT",
		SpecJSON: `{"format":"sql"}`,
	})
	if err != nil {
		t.Fatalf("same name in different kind should succeed: %v", err)
	}

	// Moving p2 into export kind where p1 holds the same name_key triggers DB_PROFILE_CONFLICT.
	p2.Kind = DbProfileKindExport
	_, err = s.SaveDbProfile(ctx, p2)
	assertFault(t, err, "DB_PROFILE_CONFLICT")
}

func TestDbProfilesValidationAndSecretGuard(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	// Invalid kinds rejected on both Save and List.
	for _, badKind := range []string{"", "restore", "batch_run", "run_sql_file", "unknown", "export;DROP"} {
		if ValidDbProfileKind(badKind) {
			t.Fatalf("ValidDbProfileKind(%q) should be false", badKind)
		}
		_, err := s.SaveDbProfile(ctx, DbProfile{
			Kind:     badKind,
			Name:     "bad-kind-" + strings.ReplaceAll(badKind, " ", "_"),
			SpecJSON: `{}`,
		})
		assertFault(t, err, "BAD_PARAMS")
		if badKind != "" {
			_, err = s.ListDbProfiles(ctx, badKind)
			assertFault(t, err, "BAD_PARAMS")
		}
	}

	// Invalid JSON rejected.
	invalidSpecs := []string{
		"{bad json",
		"not json at all",
		"null",
		"123",
		`"plain string"`,
		`["array","not","object"]`,
		`{"a":1}{"b":2}`,
		strings.Repeat(`{"a":`, 70) + `1` + strings.Repeat(`}`, 70),
		`{"pad":"` + strings.Repeat("x", maxDbProfileSpecBytes+1) + `"}`,
	}
	for i, badSpec := range invalidSpecs {
		_, err := s.SaveDbProfile(ctx, DbProfile{
			Kind:     DbProfileKindExport,
			Name:     "invalid-json",
			SpecJSON: badSpec,
		})
		if err == nil {
			t.Fatalf("case %d: expected invalid spec_json to be rejected", i)
		}
		assertFault(t, err, "BAD_PARAMS")
	}

	// Plaintext password/secret keys rejected (top-level, nested, in arrays, unicode-escaped, compact).
	secretKeySpecs := []string{
		`{"password":"synthetic-secret-1"}`,
		`{"dbPassword":"synthetic-secret-2"}`,
		`{"nested":{"root_password":"synthetic-secret-3"}}`,
		`{"steps":[{"passwd":"synthetic-secret-4"}]}`,
		`{"auth_cfg":{"pwd":"synthetic-secret-5"}}`,
		`{"tls":{"keyPassphrase":"synthetic-secret-6"}}`,
		`{"tls":{"tlsKeyPass":"synthetic-secret-7"}}`,
		`{"tls":{"privateKey":"abc"}}`,
		`{"ssh":{"ssh_key":"abc"}}`,
		`{"apiKey":"synthetic-key"}`,
		`{"apikey":"synthetic-key"}`,
		`{"access_key":"synthetic-key"}`,
		`{"secretKey":"synthetic-key"}`,
		`{"clientSecret":"synthetic-secret"}`,
		`{"token":"synthetic-token"}`,
		`{"accessToken":"synthetic-token"}`,
		`{"auth_token":"synthetic-token"}`,
		`{"repositoryToken":"synthetic-token"}`,
		`{"httpTunnelAuth":"synthetic-auth"}`,
		`{"headers":{"Authorization":"Bearer synthetic"}}`,
		`{"credential":"synthetic-cred"}`,
		`{"\u0070assword":"unicode-escaped-secret"}`,
	}
	for i, spec := range secretKeySpecs {
		_, err := s.SaveDbProfile(ctx, DbProfile{
			Kind:     DbProfileKindTransfer,
			Name:     "secret-key-test",
			SpecJSON: spec,
		})
		if err == nil {
			t.Fatalf("secret key case %d (%s): expected rejection", i, spec)
		}
		assertFault(t, err, "BAD_PARAMS")
	}

	// Secret leak patterns inside string values (including duplicate JSON keys) rejected.
	secretValueSpecs := []string{
		`{"dsn":"mysql://root:syntheticPass99@127.0.0.1:3306/app"}`,
		`{"dsn":"postgres://admin:secret@192.0.2.5:5432/prod"}`,
		`{"url":"https://ops:topsecret@proxy.example.com:8080"}`,
		`{"dsn":"Server=127.0.0.1;Uid=sa;Pwd=SyntheticPass123!;"}`,
		`{"dsn":"host=127.0.0.1 user=pg password=synthetic_pg_pass dbname=app"}`,
		`{"pem":"-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"}`,
		`{"pem":"-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjE=\n-----END OPENSSH PRIVATE KEY-----"}`,
		`{"initSql":"ALTER USER 'root'@'localhost' IDENTIFIED BY 'syntheticPass123'"}`,
		`{"initSql":"ALTER ROLE app WITH PASSWORD 'syntheticPgPass'"}`,
		`{"header":"Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"}`,
		`{"header":"Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"}`,
		`{"cmd":"CONFIG SET requirepass syntheticRedisPass"}`,
		`{"cmd":"ACL SETUSER default on >syntheticRedisPass"}`,
		`{"note":"ghp_1234567890abcdefghij1234567890abcd"}`,
		`{"note":"AKIAIOSFODNN7EXAMPLE"}`,
		`{"note":"sk-live-1234567890abcdefghij1234"}`,
		// Duplicate JSON key trying to hide leaked URI in the first value:
		`{"note":"mysql://root:hidden@127.0.0.1:3306/db","note":"harmless"}`,
	}
	for i, spec := range secretValueSpecs {
		_, err := s.SaveDbProfile(ctx, DbProfile{
			Kind:     DbProfileKindBackup,
			Name:     "secret-value-test",
			SpecJSON: spec,
		})
		if err == nil {
			t.Fatalf("secret value case %d (%s): expected rejection", i, spec)
		}
		assertFault(t, err, "BAD_PARAMS")
	}
}

func TestDbBackupsCRUDAndCascadeDelete(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	conn1, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-bak-1",
		Name:          "主业务库",
		Engine:        "mysql",
		Host:          "192.0.2.30",
		Port:          3306,
		TransportMode: "direct",
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	conn2, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-bak-2",
		Name:          "分析库",
		Engine:        "postgresql",
		Host:          "192.0.2.31",
		Port:          5432,
		TransportMode: "direct",
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// Empty list returns non-nil empty slice.
	empty, err := s.ListDbBackups(ctx, "", "")
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty backup slice, got %#v err=%v", empty, err)
	}

	sum1 := strings.Repeat("a1", 32)
	sum2 := strings.Repeat("b2", 32)
	sum3 := strings.Repeat("c3", 32)

	b1, err := s.SaveDbBackup(ctx, DbBackupRecord{
		ConnectionID: conn1.ID,
		DatabaseName: "orders",
		JobID:        "job-bak-1",
		Format:       "SQL", // Normalized to lowercase
		StoragePath:  "/backups/orders_20261215.sql",
		SizeBytes:    1048576,
		SHA256:       strings.ToUpper(sum1), // Normalized to lowercase
		Comment:      "发版前快照",
		CreatedAt:    "2026-12-15T01:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	if b1.ID == "" || b1.Format != "sql" || b1.SHA256 != sum1 || b1.CreatedAt != "2026-12-15T01:00:00Z" {
		t.Fatalf("unexpected saved backup b1: %+v", b1)
	}

	// Verify camelCase JSON tags on DbBackupRecord.
	rawJSON, err := json.Marshal(b1)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rawJSON, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "connectionId", "databaseName", "jobId", "format", "storagePath", "sizeBytes", "sha256", "comment", "createdAt"} {
		if _, ok := decoded[key]; !ok {
			t.Fatalf("missing expected camelCase JSON key %q in %s", key, string(rawJSON))
		}
	}

	b2, err := s.SaveDbBackup(ctx, DbBackupRecord{
		ConnectionID: conn1.ID,
		DatabaseName: "users",
		Format:       "sql.gz",
		StoragePath:  "/backups/users_20261215.sql.gz",
		SizeBytes:    2048,
		SHA256:       sum2,
		CreatedAt:    "2026-12-15T02:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	b3, err := s.SaveDbBackup(ctx, DbBackupRecord{
		ConnectionID: conn2.ID,
		DatabaseName: "orders",
		Format:       "custom",
		StoragePath:  "/backups/pg_orders.dump",
		SizeBytes:    4096,
		SHA256:       sum3,
		CreatedAt:    "2026-12-15T03:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}

	// List all (ordered by created_at DESC).
	all, err := s.ListDbBackups(ctx, "", "")
	if err != nil || len(all) != 3 || all[0].ID != b3.ID || all[1].ID != b2.ID || all[2].ID != b1.ID {
		t.Fatalf("unexpected all backups order: %+v err=%v", all, err)
	}
	// Filter by connectionID only.
	byConn1, err := s.ListDbBackups(ctx, conn1.ID, "")
	if err != nil || len(byConn1) != 2 || byConn1[0].ID != b2.ID || byConn1[1].ID != b1.ID {
		t.Fatalf("unexpected conn1 backups: %+v err=%v", byConn1, err)
	}
	// Filter by databaseName only.
	byDb, err := s.ListDbBackups(ctx, "", "orders")
	if err != nil || len(byDb) != 2 || byDb[0].ID != b3.ID || byDb[1].ID != b1.ID {
		t.Fatalf("unexpected orders backups: %+v err=%v", byDb, err)
	}
	// Filter by both connectionID and databaseName.
	byBoth, err := s.ListDbBackups(ctx, conn1.ID, "orders")
	if err != nil || len(byBoth) != 1 || byBoth[0].ID != b1.ID {
		t.Fatalf("unexpected conn1+orders backups: %+v err=%v", byBoth, err)
	}

	// Update existing backup preserves CreatedAt and updates Comment/SizeBytes.
	b1.Comment = "已校验可恢复"
	b1.SizeBytes = 1048600
	b1.CreatedAt = "2099-01-01T00:00:00Z" // Should be ignored on update.
	b1Updated, err := s.SaveDbBackup(ctx, b1)
	if err != nil {
		t.Fatal(err)
	}
	if b1Updated.CreatedAt != "2026-12-15T01:00:00Z" || b1Updated.Comment != "已校验可恢复" || b1Updated.SizeBytes != 1048600 {
		t.Fatalf("unexpected updated backup: %+v", b1Updated)
	}
	gotB1, err := s.GetDbBackup(ctx, b1.ID)
	if err != nil || gotB1 != b1Updated {
		t.Fatalf("GetDbBackup mismatch: got=%+v want=%+v err=%v", gotB1, b1Updated, err)
	}

	// Validation checks.
	_, err = s.SaveDbBackup(ctx, DbBackupRecord{ConnectionID: "missing-conn", StoragePath: "/tmp/x.sql"})
	assertFault(t, err, "DB_NOT_FOUND")
	_, err = s.SaveDbBackup(ctx, DbBackupRecord{ConnectionID: conn1.ID, StoragePath: ""})
	assertFault(t, err, "BAD_PARAMS")
	_, err = s.SaveDbBackup(ctx, DbBackupRecord{ConnectionID: conn1.ID, StoragePath: "/tmp/x.sql", SizeBytes: -1})
	assertFault(t, err, "BAD_PARAMS")
	_, err = s.SaveDbBackup(ctx, DbBackupRecord{ConnectionID: conn1.ID, StoragePath: "/tmp/x.sql", SHA256: "not-a-sha256"})
	assertFault(t, err, "BAD_PARAMS")

	// Explicit DeleteDbBackup on b2.
	deleted, err := s.DeleteDbBackup(ctx, b2.ID)
	if err != nil || !deleted {
		t.Fatalf("expected DeleteDbBackup=true, got %v err=%v", deleted, err)
	}
	deletedAgain, err := s.DeleteDbBackup(ctx, b2.ID)
	if err != nil || deletedAgain {
		t.Fatalf("expected repeat DeleteDbBackup=false, got %v err=%v", deletedAgain, err)
	}
	_, err = s.GetDbBackup(ctx, b2.ID)
	assertFault(t, err, "DB_NOT_FOUND")

	// Cascade delete: deleting conn1 automatically deletes b1, while conn2's b3 remains intact.
	if err := s.DeleteDbConnection(ctx, conn1.ID); err != nil {
		t.Fatal(err)
	}
	_, err = s.GetDbBackup(ctx, b1.ID)
	assertFault(t, err, "DB_NOT_FOUND")
	remaining, err := s.ListDbBackups(ctx, "", "")
	if err != nil || len(remaining) != 1 || remaining[0].ID != b3.ID {
		t.Fatalf("expected only conn2 backup b3 remaining after conn1 cascade delete, got %+v err=%v", remaining, err)
	}
}

func TestDbConnectionRemoteFilePathPersistence(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	h := testHost("host-sftp-sqlite")
	if _, err := s.SaveHost(ctx, h, Credential{Secret: "synthetic-ssh-pass"}, false); err != nil {
		t.Fatal(err)
	}

	saved, err := s.SaveDbConnection(ctx, DbConnection{
		ID:             "conn-remote-sqlite",
		Name:           "远端 SFTP SQLite",
		Engine:         "sqlite",
		EnvTag:         "staging",
		ReadOnly:       false,
		SafeMode:       true,
		FilePath:       "/cache/sqlite/conn-remote-sqlite.db",
		RemoteFilePath: "  /opt/服务数据/app.sqlite3  ",
		TransportMode:  "relaydock_host",
		SshHostID:      h.ID,
		OptionsJSON:    json.RawMessage(`{"sqlite":{"syncRemoteWal":true}}`),
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	if saved.RemoteFilePath != "/opt/服务数据/app.sqlite3" {
		t.Fatalf("expected trimmed RemoteFilePath, got %q", saved.RemoteFilePath)
	}

	// Verify camelCase JSON serialization of remoteFilePath.
	wire, err := json.Marshal(saved)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(wire, &m); err != nil {
		t.Fatal(err)
	}
	if m["remoteFilePath"] != "/opt/服务数据/app.sqlite3" {
		t.Fatalf("expected JSON remoteFilePath=/opt/服务数据/app.sqlite3, got %v", m["remoteFilePath"])
	}

	// Verify GetDbConnection and ListDbConnections read back RemoteFilePath.
	got, err := s.GetDbConnection(ctx, saved.ID)
	if err != nil || got.RemoteFilePath != "/opt/服务数据/app.sqlite3" || got.FilePath != "/cache/sqlite/conn-remote-sqlite.db" {
		t.Fatalf("GetDbConnection RemoteFilePath mismatch: %+v err=%v", got, err)
	}
	list, err := s.ListDbConnections(ctx)
	if err != nil || len(list) != 1 || list[0].RemoteFilePath != "/opt/服务数据/app.sqlite3" {
		t.Fatalf("ListDbConnections RemoteFilePath mismatch: %+v err=%v", list, err)
	}

	// Verify update of RemoteFilePath persists across Close + reopen.
	got.RemoteFilePath = "/var/lib/relaydock/updated.sqlite"
	if _, err := s.SaveDbConnection(ctx, got, DbConnectionSecrets{}); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = reopen(t, s.Dir, vault)
	reloaded, err := s.GetDbConnection(ctx, saved.ID)
	if err != nil || reloaded.RemoteFilePath != "/var/lib/relaydock/updated.sqlite" {
		t.Fatalf("RemoteFilePath lost across reopen: %+v err=%v", reloaded, err)
	}

	// Verify clearing RemoteFilePath omits remoteFilePath in JSON.
	reloaded.RemoteFilePath = ""
	cleared, err := s.SaveDbConnection(ctx, reloaded, DbConnectionSecrets{})
	if err != nil || cleared.RemoteFilePath != "" {
		t.Fatalf("clearing RemoteFilePath failed: %+v err=%v", cleared, err)
	}
	clearedWire, _ := json.Marshal(cleared)
	if strings.Contains(string(clearedWire), "remoteFilePath") {
		t.Fatalf("expected empty remoteFilePath omitted in JSON: %s", string(clearedWire))
	}

	// Verify invalid control character in RemoteFilePath rejected.
	reloaded.RemoteFilePath = "/var/lib/app\nrm -rf /"
	_, err = s.SaveDbConnection(ctx, reloaded, DbConnectionSecrets{})
	assertFault(t, err, "BAD_PARAMS")
}
