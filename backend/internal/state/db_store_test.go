package state

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"remoteinstaller.local/core/internal/rpc"
)

func boolPtr(v bool) *bool { return &v }

func TestV1ToV2MigrationWithWALBackup(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "v1 升级 目录")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	dbPath := filepath.Join(dir, databaseName)
	v1db, err := sql.Open("sqlite", sqliteURI(dbPath, "rwc", "foreign_keys(1)", "trusted_schema(0)"))
	if err != nil {
		t.Fatal(err)
	}
	ctx := t.Context()
	var journal string
	if err := v1db.QueryRowContext(ctx, `PRAGMA journal_mode=WAL`).Scan(&journal); err != nil {
		t.Fatal(err)
	}
	if _, err := v1db.ExecContext(ctx, schemaV1); err != nil {
		t.Fatal(err)
	}
	if _, err := v1db.ExecContext(ctx, fmt.Sprintf("PRAGMA application_id=%d; PRAGMA user_version=1", applicationID)); err != nil {
		t.Fatal(err)
	}
	// Disable auto-checkpoint so committed rows stay in the -wal file, proving VACUUM INTO captures WAL frames.
	if _, err := v1db.ExecContext(ctx, `PRAGMA wal_autocheckpoint=0`); err != nil {
		t.Fatal(err)
	}
	if _, err := v1db.ExecContext(ctx, `INSERT INTO hosts (id, name, address, port, username, group_name, auth, os, os_version, arch, fingerprint, last_seen, credential_ref)
		VALUES ('v1-host', '旧版主机', '192.0.2.10', 22, 'ops', '默认', 'password', 'ubuntu', '24.04', 'amd64', 'SHA256:v1fp', '2026-01-01T00:00:00Z', '')`); err != nil {
		t.Fatal(err)
	}
	if _, err := v1db.ExecContext(ctx, `INSERT INTO preferences(key, value) VALUES ('theme', 'light')`); err != nil {
		t.Fatal(err)
	}
	// Close normally after writing; re-open a second connection in WAL mode or verify backup contains WAL data.
	if err := v1db.Close(); err != nil {
		t.Fatal(err)
	}

	vault := &fakeVault{}
	s := reopen(t, dir, vault)

	var appID, version int
	if err := s.DB.QueryRowContext(ctx, `PRAGMA application_id`).Scan(&appID); err != nil {
		t.Fatal(err)
	}
	if err := s.DB.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
		t.Fatal(err)
	}
	if appID != applicationID || version != 2 {
		t.Fatalf("unexpected upgraded metadata: appID=%#x version=%d", appID, version)
	}

	// Verify backup snapshot in <dir>/backups/state.db.v1.*.bak
	matches, err := filepath.Glob(filepath.Join(dir, "backups", "state.db.v1.*.bak"))
	if err != nil || len(matches) != 1 {
		t.Fatalf("expected 1 v1 backup snapshot, got %v (err=%v)", matches, err)
	}
	if err := verifyBackupDatabase(ctx, matches[0], 1); err != nil {
		t.Fatalf("v1 backup failed verification: %v", err)
	}
	bakDB, err := sql.Open("sqlite", sqliteURI(matches[0], "ro", "trusted_schema(0)"))
	if err != nil {
		t.Fatal(err)
	}
	defer bakDB.Close()
	var bakHostName, bakTheme string
	if err := bakDB.QueryRowContext(ctx, `SELECT name FROM hosts WHERE id='v1-host'`).Scan(&bakHostName); err != nil {
		t.Fatalf("backup missing v1 host: %v", err)
	}
	if err := bakDB.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key='theme'`).Scan(&bakTheme); err != nil {
		t.Fatalf("backup missing v1 preference: %v", err)
	}
	if bakHostName != "旧版主机" || bakTheme != "light" {
		t.Fatalf("backup data mismatch: host=%q theme=%q", bakHostName, bakTheme)
	}

	// Verify all 19 schemaV2 tables exist.
	expectedTables := []string{
		"secret_refs", "db_groups", "db_ssh_tunnels", "db_connections",
		"db_saved_queries", "db_query_snippets", "db_query_history", "db_favorites",
		"db_profiles", "db_jobs", "db_job_logs", "db_backups", "db_models",
		"db_bi_workspaces", "db_bi_datasources", "db_bi_dashboards",
		"db_automation_batches", "db_automation_schedules", "db_automation_runs",
	}
	for _, tbl := range expectedTables {
		var name string
		if err := s.DB.QueryRowContext(ctx, `SELECT name FROM sqlite_schema WHERE type='table' AND name=?`, tbl).Scan(&name); err != nil {
			t.Fatalf("missing v2 table %s: %v", tbl, err)
		}
	}
	// Verify required new columns: db_connections.remote_file_path and db_automation_batches.notify_secret_ref
	for _, check := range []struct{ table, col string }{
		{"db_connections", "remote_file_path"},
		{"db_automation_batches", "notify_secret_ref"},
	} {
		var found bool
		rows, err := s.DB.QueryContext(ctx, `PRAGMA table_info(`+check.table+`)`)
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var cid int
			var cname, ctype string
			var notnull, pk int
			var dflt sql.NullString
			if err := rows.Scan(&cid, &cname, &ctype, &notnull, &dflt, &pk); err != nil {
				t.Fatal(err)
			}
			if cname == check.col {
				found = true
			}
		}
		_ = rows.Close()
		if !found {
			t.Fatalf("table %s missing required column %s", check.table, check.col)
		}
	}

	// Verify original v1 data preserved and built-in snippets seeded.
	h, err := s.Host(ctx, "v1-host")
	if err != nil || h.Name != "旧版主机" {
		t.Fatalf("v1 host lost after upgrade: %+v %v", h, err)
	}
	cfg, err := s.Settings(ctx)
	if err != nil || cfg.Theme != "light" {
		t.Fatalf("v1 settings lost after upgrade: %+v %v", cfg, err)
	}
	snippets, err := s.ListDbQuerySnippets(ctx, "")
	if err != nil || len(snippets) < 10 {
		t.Fatalf("expected built-in snippets after upgrade, got %d (err=%v)", len(snippets), err)
	}
}

func TestFutureSchemaVersionRejectedUntouched(t *testing.T) {
	dir := t.TempDir()
	dbPath := filepath.Join(dir, databaseName)
	db, err := sql.Open("sqlite", sqliteURI(dbPath, "rwc"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(t.Context(), fmt.Sprintf("PRAGMA application_id=%d; PRAGMA user_version=99", applicationID)); err != nil {
		t.Fatal(err)
	}
	if err := db.Close(); err != nil {
		t.Fatal(err)
	}
	before, err := os.ReadFile(dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if s, err := openWithVault(dir, &fakeVault{}); err == nil {
		_ = s.Close()
		t.Fatal("expected future schema version to be rejected")
	}
	after, err := os.ReadFile(dbPath)
	if err != nil || !bytes.Equal(before, after) {
		t.Fatal("future schema database was modified on failed open")
	}
}

func TestSecretRefsAndVaultGCSafety(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	dbPass := "SYNTHETIC-DB-PASS-99a1"
	tlsPass := "SYNTHETIC-TLS-KEY-PASS-77b2"
	httpAuth := "SYNTHETIC-HTTP-TUNNEL-TOKEN-66c3"
	extraSecret := "SYNTHETIC-ALERT-SECRET-55d4"

	passRef, err := s.StageSecret(dbPass)
	if err != nil {
		t.Fatal(err)
	}
	tlsRef, err := s.StageSecret(tlsPass)
	if err != nil {
		t.Fatal(err)
	}
	httpRef, err := s.StageSecret(httpAuth)
	if err != nil {
		t.Fatal(err)
	}

	conn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-gc-1",
		Name:          "GC保护测试连接",
		Engine:        "mysql",
		Host:          "192.0.2.50",
		Port:          3306,
		Username:      "dbuser",
		TransportMode: "direct",
		TlsMode:       "verify-full",
	}, DbConnectionSecrets{
		Password:       SecretPatch{Mode: SecretReplace, Ref: passRef},
		TlsKeyPass:     SecretPatch{Mode: SecretReplace, Ref: tlsRef},
		HttpTunnelAuth: SecretPatch{Mode: SecretReplace, Ref: httpRef},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !conn.PasswordSet || !conn.TlsKeyPassSet || !conn.HttpTunnelAuthSet {
		t.Fatalf("expected all secret flags set: %+v", conn)
	}

	// Direct low-level StageSecret + BindSecretTx for automation notify_secret_ref.
	extraRef, err := s.StageSecret(extraSecret)
	if err != nil {
		t.Fatal(err)
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := s.BindSecretTx(tx, extraRef, "db_automation_batch", "batch-1", "notify_secret"); err != nil {
		_ = tx.Rollback()
		t.Fatal(err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}

	// Verify no plaintext secret exists in SQLite files or JSON serialization.
	assertNoSecrets(t, s, dbPass, tlsPass, httpAuth, extraSecret)
	wire, _ := json.Marshal(conn)
	for _, forbidden := range []string{dbPass, tlsPass, httpAuth, passRef, tlsRef, httpRef} {
		if bytes.Contains(wire, []byte(forbidden)) {
			t.Fatalf("secret or ref leaked into DbConnection JSON: %s", forbidden)
		}
	}

	// Force all bound refs into vault_gc and clear staged cache to verify collectSecrets() whitelist protects secret_refs.
	for _, ref := range []string{passRef, tlsRef, httpRef, extraRef} {
		s.DiscardStagedSecret(ref)
		if _, err := s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, ref); err != nil {
			t.Fatal(err)
		}
	}
	s.CollectSecrets(ctx)

	for name, tc := range map[string]struct{ ref, want string }{
		"password":    {passRef, dbPass},
		"tlsKeyPass":  {tlsRef, tlsPass},
		"httpAuth":    {httpRef, httpAuth},
		"notifyToken": {extraRef, extraSecret},
	} {
		got, err := s.ReadSecret(tc.ref)
		if err != nil || got != tc.want {
			t.Fatalf("collectSecrets mistakenly deleted bound %s secret: got=%q err=%v", name, got, err)
		}
	}

	// Replace password -> old passRef must be collected, new ref kept.
	newDbPass := "SYNTHETIC-DB-PASS-NEW-22z9"
	newPassRef, err := s.StageSecret(newDbPass)
	if err != nil {
		t.Fatal(err)
	}
	conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		Password: SecretPatch{Mode: SecretReplace, Ref: newPassRef},
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := vault.Get(s.service, passRef); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("old replaced password ref was not GC'd: %v", err)
	}
	if got, err := s.ReadSecret(newPassRef); err != nil || got != newDbPass {
		t.Fatalf("new password ref not readable: %v", err)
	}

	// Unbind automation secret and verify GC reclaims it.
	tx, err = s.DB.BeginTx(ctx, nil)
	if err != nil {
		t.Fatal(err)
	}
	oldExtra, err := s.UnbindSecretTx(tx, "db_automation_batch", "batch-1", "notify_secret")
	if err != nil || oldExtra != extraRef {
		_ = tx.Rollback()
		t.Fatalf("unexpected UnbindSecretTx result: %q %v", oldExtra, err)
	}
	if err := tx.Commit(); err != nil {
		t.Fatal(err)
	}
	s.CollectSecrets(ctx)
	if _, err := vault.Get(s.service, extraRef); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("unbound automation secret survived GC: %v", err)
	}

	// Delete connection -> all 3 remaining connection secrets must be reclaimed.
	if err := s.DeleteDbConnection(ctx, conn.ID); err != nil {
		t.Fatal(err)
	}
	for _, ref := range []string{newPassRef, tlsRef, httpRef} {
		if _, err := vault.Get(s.service, ref); !errors.Is(err, keyring.ErrNotFound) {
			t.Fatalf("deleted connection secret %s survived GC: %v", ref, err)
		}
	}
	if countRows(t, s.DB, "secret_refs") != 0 {
		t.Fatalf("expected 0 secret_refs remaining, got %d", countRows(t, s.DB, "secret_refs"))
	}

	// Simulate crash after StageSecret without BindSecretTx: reopen must clean up orphan.
	orphanRef, err := s.StageSecret("SYNTHETIC-ORPHAN-CRASH-SECRET")
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = reopen(t, s.Dir, vault)
	if _, err := vault.Get(s.service, orphanRef); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("orphaned staged secret survived restart GC: %v", err)
	}
}

func TestSessionSecretsWhenVaultBlocked(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()
	vault.blocked = true

	if _, err := s.StageSecret("SYNTHETIC-BLOCKED"); err == nil {
		t.Fatal("expected StageSecret to fail when vault is blocked")
	} else {
		assertFault(t, err, "CREDENTIAL_STORE_UNAVAILABLE")
	}

	const sessionPass = "SYNTHETIC-SESSION-ONLY-DB-SECRET-44k1"
	sessRef := s.StoreSessionSecret(secretOwnerDbConnection, "conn-sess-1", "password", sessionPass)
	if !IsSessionSecretRef(sessRef) {
		t.Fatalf("unexpected session ref format: %q", sessRef)
	}
	if got, ok := s.ReadSessionSecret(sessRef); !ok || got != sessionPass {
		t.Fatalf("ReadSessionSecret mismatch: ok=%v", ok)
	}

	conn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-sess-1",
		Name:          "无密钥库会话连接",
		Engine:        "postgresql",
		Host:          "192.0.2.60",
		Port:          5432,
		Username:      "pguser",
		TransportMode: "direct",
	}, DbConnectionSecrets{
		Password: SecretPatch{Mode: SecretReplace, Ref: sessRef},
	})
	if err != nil {
		t.Fatalf("SaveDbConnection with session secret failed while vault blocked: %v", err)
	}
	if !conn.PasswordSet {
		t.Fatal("expected PasswordSet=true for active session secret")
	}
	if got, err := s.ReadSecret(conn.PasswordRef); err != nil || got != sessionPass {
		t.Fatalf("ReadSecret failed on session ref: %v", err)
	}
	assertNoSecrets(t, s, sessionPass)

	// ClearSessionSecrets immediately revokes the in-memory secret.
	s.ClearSessionSecrets(secretOwnerDbConnection, "conn-sess-1")
	if _, ok := s.ReadSessionSecret(sessRef); ok {
		t.Fatal("session secret still present after ClearSessionSecrets")
	}
	_, err = s.ReadSecret(sessRef)
	assertFault(t, err, "AUTH_REQUIRED")

	// Re-store and verify Close + reopen drops session-only secrets cleanly.
	sessRef2 := s.StoreSessionSecret(secretOwnerDbConnection, "conn-sess-1", "password", sessionPass)
	if _, err := s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		Password: SecretPatch{Mode: SecretReplace, Ref: sessRef2},
	}); err != nil {
		t.Fatal(err)
	}
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = reopen(t, s.Dir, vault)
	reloaded, err := s.GetDbConnection(ctx, "conn-sess-1")
	if err != nil {
		t.Fatal(err)
	}
	if reloaded.PasswordSet {
		t.Fatal("session secret survived restart")
	}
	_, err = s.ReadSecret(reloaded.PasswordRef)
	assertFault(t, err, "AUTH_REQUIRED")
}

func TestHostDeleteBlockedByDbConnections(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	h := testHost("host-tunnel-1")
	if _, err := s.SaveHost(ctx, h, Credential{Secret: "synthetic-host-pass"}, false); err != nil {
		t.Fatal(err)
	}
	c1, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "db-ref-1",
		Name:          "生产 MySQL",
		Engine:        "mysql",
		Host:          "127.0.0.1",
		Port:          3306,
		TransportMode: "relaydock_host",
		SshHostID:     h.ID,
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	c2, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "db-ref-2",
		Name:          "报表 MariaDB",
		Engine:        "mariadb",
		Host:          "127.0.0.1",
		Port:          3307,
		TransportMode: "relaydock_host",
		SshHostID:     h.ID,
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	_, err = callRaw(t, s, "host.delete", idParams{ID: h.ID})
	assertFault(t, err, "HOST_IN_USE_BY_DB")

	var inUse *HostInUseError
	if !errors.As(err, &inUse) {
		t.Fatalf("expected *HostInUseError, got %T: %v", err, err)
	}
	if inUse.HostID != h.ID || inUse.Count != 2 || len(inUse.Connections) != 2 {
		t.Fatalf("unexpected HostInUseError details: %+v", inUse)
	}
	if !strings.Contains(err.Error(), "2") || !strings.Contains(err.Error(), "生产 MySQL") || !strings.Contains(err.Error(), "报表 MariaDB") {
		t.Fatalf("error message missing count or connection names: %s", err.Error())
	}
	// Host must still exist.
	if _, err := s.Host(ctx, h.ID); err != nil {
		t.Fatalf("blocked host delete removed host: %v", err)
	}

	// Unbind c1 and delete c2, then host.delete must succeed.
	c1.TransportMode = "direct"
	c1.SshHostID = ""
	if _, err := s.SaveDbConnection(ctx, c1, DbConnectionSecrets{}); err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteDbConnection(ctx, c2.ID); err != nil {
		t.Fatal(err)
	}
	call[okResult](t, s, "host.delete", idParams{ID: h.ID})
	_, err = s.Host(ctx, h.ID)
	assertFault(t, err, "HOST_NOT_FOUND")
}

func TestDbRepositoryCRUDAndHistoryCap(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	// Groups & cycle protection
	rootGrp, err := s.SaveDbGroup(ctx, DbGroup{Name: "生产环境", Color: "#ef4444", SortOrder: 1})
	if err != nil {
		t.Fatal(err)
	}
	childGrp, err := s.SaveDbGroup(ctx, DbGroup{Name: "核心交易", ParentID: rootGrp.ID, SortOrder: 2})
	if err != nil {
		t.Fatal(err)
	}
	rootGrp.ParentID = childGrp.ID
	if _, err := s.SaveDbGroup(ctx, rootGrp); err == nil {
		t.Fatal("expected cycle in group hierarchy to be rejected")
	}

	// Standalone SSH tunnel + in-use protection
	tunnelRef, err := s.StageSecret("SYNTHETIC-JUMP-PASS")
	if err != nil {
		t.Fatal(err)
	}
	tunnel, err := s.SaveDbSshTunnel(ctx, DbSshTunnel{
		Name:        "跳板机 A",
		Address:     "192.0.2.88",
		Port:        2222,
		Username:    "jump",
		Auth:        "password",
		Fingerprint: "SHA256:jumpfp",
	}, SecretPatch{Mode: SecretReplace, Ref: tunnelRef})
	if err != nil {
		t.Fatal(err)
	}
	if !tunnel.CredentialReady {
		t.Fatal("expected tunnel CredentialReady=true")
	}

	// Connection with remote_file_path and standalone SSH tunnel
	conn, err := s.SaveDbConnection(ctx, DbConnection{
		GroupID:        childGrp.ID,
		Name:           "远端 SQLite",
		Engine:         "sqlite",
		EnvTag:         "prod",
		ReadOnly:       true,
		SafeMode:       true,
		RemoteFilePath: "/var/lib/app/data.sqlite",
		TransportMode:  "standalone_ssh",
		SshTunnelID:    tunnel.ID,
		OptionsJSON:    json.RawMessage(`{"sqlite":{"syncRemoteWal":true}}`),
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	if conn.RemoteFilePath != "/var/lib/app/data.sqlite" || !conn.ReadOnly {
		t.Fatalf("unexpected saved connection: %+v", conn)
	}
	if err := s.TouchDbConnectionLastConnected(ctx, conn.ID); err != nil {
		t.Fatal(err)
	}
	// Deleting in-use tunnel fails cleanly.
	err = s.DeleteDbSshTunnel(ctx, tunnel.ID)
	assertFault(t, err, "DB_SSH_TUNNEL_IN_USE")

	// Saved query CRUD
	sq, err := s.SaveDbSavedQuery(ctx, DbSavedQuery{
		ConnectionID: conn.ID,
		DatabaseName: "main",
		Folder:       "报表",
		Title:        "订单汇总",
		Engine:       "sqlite",
		SQLText:      "SELECT COUNT(*) FROM orders;",
		IsFavorite:   true,
	})
	if err != nil {
		t.Fatal(err)
	}
	queries, err := s.ListDbSavedQueries(ctx, conn.ID)
	if err != nil || len(queries) != 1 || queries[0].ID != sq.ID {
		t.Fatalf("unexpected saved queries: %+v %v", queries, err)
	}

	// Snippets filtering (mysql/mariadb/postgresql/sqlite/redis + generic 'any')
	for _, engine := range []string{"mysql", "mariadb", "postgresql", "sqlite", "redis"} {
		list, err := s.ListDbQuerySnippets(ctx, engine)
		if err != nil || len(list) < 3 {
			t.Fatalf("expected built-in snippets for %s, got %d (err=%v)", engine, len(list), err)
		}
	}
	customSn, err := s.SaveDbQuerySnippet(ctx, DbQuerySnippet{
		Category: "自定义",
		Title:    "活跃用户",
		Engine:   "mysql",
		Body:     "SELECT id FROM users WHERE active = 1 LIMIT 50;",
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.DeleteDbQuerySnippet(ctx, customSn.ID); err != nil {
		t.Fatal(err)
	}

	// Favorites CRUD + cascade delete with connection
	fav, err := s.SaveDbFavorite(ctx, DbFavorite{
		ConnectionID: conn.ID,
		ObjectType:   "table",
		DatabaseName: "main",
		ObjectName:   "orders",
		Alias:        "订单表",
	})
	if err != nil {
		t.Fatal(err)
	}
	favs, err := s.ListDbFavorites(ctx, conn.ID)
	if err != nil || len(favs) != 1 || favs[0].ID != fav.ID {
		t.Fatalf("unexpected favorites: %+v %v", favs, err)
	}

	// Query history rolling cap at 500
	baseTime := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	for i := 0; i < MaxDbQueryHistory+15; i++ {
		_, err := s.AppendDbQueryHistory(ctx, DbQueryHistoryItem{
			ConnectionID:   conn.ID,
			ConnectionName: conn.Name,
			Engine:         "sqlite",
			SQLPreview:     fmt.Sprintf("SELECT %d", i),
			Status:         "succeeded",
			ElapsedMs:      int64(i),
			ExecutedAt:     baseTime.Add(time.Duration(i) * time.Second).Format(time.RFC3339Nano),
		})
		if err != nil {
			t.Fatalf("append history #%d failed: %v", i, err)
		}
	}
	if n := countRows(t, s.DB, "db_query_history"); n != MaxDbQueryHistory {
		t.Fatalf("expected history capped at %d, got %d", MaxDbQueryHistory, n)
	}
	latest, err := s.ListDbQueryHistory(ctx, DbQueryHistoryFilter{ConnectionID: conn.ID, Limit: 5})
	if err != nil || len(latest) != 5 || latest[0].SQLPreview != fmt.Sprintf("SELECT %d", MaxDbQueryHistory+14) {
		t.Fatalf("unexpected newest history: %+v %v", latest, err)
	}
	searched, err := s.ListDbQueryHistory(ctx, DbQueryHistoryFilter{Search: "SELECT 514"})
	if err != nil || len(searched) != 1 {
		t.Fatalf("expected search match for SELECT 514, got %+v %v", searched, err)
	}

	// Delete group -> connection.group_id becomes empty (SET NULL)
	if err := s.DeleteDbGroup(ctx, childGrp.ID); err != nil {
		t.Fatal(err)
	}
	reloadedConn, err := s.GetDbConnection(ctx, conn.ID)
	if err != nil || reloadedConn.GroupID != "" {
		t.Fatalf("expected groupId cleared after group delete, got %+v %v", reloadedConn, err)
	}

	// Delete connection -> favorites cascade, saved query connection_id SET NULL, tunnel can now be deleted & GC'd.
	if err := s.DeleteDbConnection(ctx, conn.ID); err != nil {
		t.Fatal(err)
	}
	if countRows(t, s.DB, "db_favorites") != 0 {
		t.Fatal("expected db_favorites cascade deleted")
	}
	sqAfter, err := s.GetDbSavedQuery(ctx, sq.ID)
	if err != nil || sqAfter.ConnectionID != "" {
		t.Fatalf("expected saved query connectionId SET NULL, got %+v %v", sqAfter, err)
	}
	if err := s.DeleteDbSshTunnel(ctx, tunnel.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := vault.Get(s.service, tunnelRef); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("tunnel secret not GC'd after delete: %v", err)
	}
}

func TestDbJobsLifecycleIdempotencyLogCapAndRestart(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	job1, existed, err := s.CreateDbJob(ctx, "req-export-001", DbJob{
		Kind:         "export",
		SourceConnID: "conn-1",
		Message:      "等待导出",
		SpecJSON:     json.RawMessage(`{"format":"csv"}`),
	})
	if err != nil || existed || job1.Seq != 1 || job1.State != DbJobStateQueued {
		t.Fatalf("unexpected created job1: %+v existed=%v err=%v", job1, existed, err)
	}

	// Idempotent duplicate requestKey returns same job.
	dup, existed, err := s.CreateDbJob(ctx, "req-export-001", DbJob{
		Kind:         "export",
		SourceConnID: "conn-1",
	})
	if err != nil || !existed || dup.ID != job1.ID {
		t.Fatalf("expected idempotent replay, got %+v existed=%v err=%v", dup, existed, err)
	}

	// Same requestKey with different kind fails with DB_JOB_CONFLICT.
	_, _, err = s.CreateDbJob(ctx, "req-export-001", DbJob{
		Kind:         "import",
		SourceConnID: "conn-1",
	})
	assertFault(t, err, "DB_JOB_CONFLICT")

	// Second job completed immediately for activeOnly filter test.
	job2, _, err := s.CreateDbJob(ctx, "req-dump-002", DbJob{Kind: "dump_sql", SourceConnID: "conn-1"})
	if err != nil {
		t.Fatal(err)
	}
	job2, err = s.UpdateDbJobState(ctx, job2.ID, DbJobStateSucceeded, "done", "转储完成", 100, json.RawMessage(`{"tables":12}`))
	if err != nil || job2.Seq != 2 || job2.EndedAt == "" {
		t.Fatalf("unexpected completed job2: %+v err=%v", job2, err)
	}

	activeList, err := s.ListDbJobs(ctx, DbJobListFilter{ActiveOnly: true})
	if err != nil || len(activeList) != 1 || activeList[0].ID != job1.ID {
		t.Fatalf("expected only job1 in activeOnly list, got %+v %v", activeList, err)
	}

	// Transition job1 to running and append 5050 logs to test 5000 cap & log_floor.
	job1, err = s.UpdateDbJobState(ctx, job1.ID, DbJobStateRunning, "streaming", "正在导出", 25, nil)
	if err != nil || job1.Seq != 2 {
		t.Fatalf("unexpected running job1: %+v err=%v", job1, err)
	}
	batch := make([]DbJobLog, 250)
	for round := 0; round < 20; round++ {
		for i := range batch {
			batch[i] = DbJobLog{Level: "info", Text: fmt.Sprintf("line-%d", round*250+i)}
		}
		var stamped []DbJobLog
		job1, stamped, err = s.AppendDbJobLogs(ctx, job1.ID, batch)
		if err != nil || len(stamped) != len(batch) {
			t.Fatalf("append batch %d failed: %v", round, err)
		}
	}
	// One more batch of 50 -> total 5050 logs appended; oldest 50 must be trimmed and log_floor advanced.
	extra := make([]DbJobLog, 50)
	for i := range extra {
		extra[i] = DbJobLog{Level: "warn", Text: fmt.Sprintf("extra-%d", i)}
	}
	job1, _, err = s.AppendDbJobLogs(ctx, job1.ID, extra)
	if err != nil {
		t.Fatal(err)
	}
	if n := countRows(t, s.DB, "db_job_logs"); n != MaxDbJobLogRows {
		t.Fatalf("expected exactly %d logs retained, got %d", MaxDbJobLogRows, n)
	}
	if job1.LogFloor <= 0 || job1.Seq != 2+5050 {
		t.Fatalf("expected log_floor > 0 and seq=5052, got floor=%d seq=%d", job1.LogFloor, job1.Seq)
	}
	detail, err := s.GetDbJobDetail(ctx, job1.ID, 0)
	if err != nil || !detail.Truncated || len(detail.Logs) != DbJobLogPage {
		t.Fatalf("unexpected job detail: truncated=%v logs=%d err=%v", detail.Truncated, len(detail.Logs), err)
	}
	if detail.Logs[0].Seq >= detail.Logs[len(detail.Logs)-1].Seq {
		t.Fatal("expected ascending seq order in GetDbJobDetail")
	}

	// Active job cannot clear logs.
	_, err = s.ClearDbJobLogs(ctx, job1.ID)
	assertFault(t, err, "TASK_ACTIVE")

	// Restart Store -> active job1 automatically transitions to interrupted; job2 stays succeeded.
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = reopen(t, s.Dir, vault)
	after1, err := s.GetDbJob(ctx, job1.ID)
	if err != nil || after1.State != DbJobStateInterrupted || after1.Seq != job1.Seq+1 || after1.EndedAt == "" {
		t.Fatalf("expected job1 interrupted on restart, got %+v err=%v", after1, err)
	}
	after2, err := s.GetDbJob(ctx, job2.ID)
	if err != nil || after2.State != DbJobStateSucceeded || after2.Seq != job2.Seq {
		t.Fatalf("expected completed job2 untouched on restart, got %+v err=%v", after2, err)
	}
	// Now that job1 is terminal (interrupted), ClearDbJobLogs succeeds and resets log_floor.
	cleared, err := s.ClearDbJobLogs(ctx, job1.ID)
	if err != nil || cleared.LogFloor != 0 || cleared.Seq != after1.Seq+1 {
		t.Fatalf("unexpected ClearDbJobLogs result: %+v err=%v", cleared, err)
	}
	if countRows(t, s.DB, "db_job_logs") != 0 {
		t.Fatal("expected db_job_logs emptied after ClearDbJobLogs")
	}
}

func TestListHostDetectedApps(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	// Before operation_tasks exists, returns empty slice gracefully.
	apps, err := s.ListHostDetectedApps(ctx, "host-1")
	if err != nil || len(apps) != 0 {
		t.Fatalf("expected empty list before operation_tasks exists, got %+v err=%v", apps, err)
	}

	// Create operation_tasks matching operations/storage.go schema.
	if _, err := s.DB.ExecContext(ctx, `
		CREATE TABLE operation_tasks (
			id TEXT PRIMARY KEY, request_hash TEXT NOT NULL UNIQUE,
			host_id TEXT NOT NULL, app_id TEXT NOT NULL, version TEXT NOT NULL, kind TEXT NOT NULL,
			state TEXT NOT NULL, stage TEXT NOT NULL, percent REAL NOT NULL, message TEXT NOT NULL,
			created_at TEXT NOT NULL, updated_at TEXT NOT NULL, seq INTEGER NOT NULL,
			result TEXT NOT NULL DEFAULT '', batch_id TEXT NOT NULL DEFAULT '', log_floor INTEGER NOT NULL DEFAULT 0
		);`); err != nil {
		t.Fatal(err)
	}
	insertOp := func(id, hostID, appID, version, kind, state, updatedAt, result string) {
		t.Helper()
		_, err := s.DB.ExecContext(ctx, `INSERT INTO operation_tasks
			(id, request_hash, host_id, app_id, version, kind, state, stage, percent, message, created_at, updated_at, seq, result)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, 100, 'ok', ?, ?, 2, ?)`,
			id, rpc.ID(), hostID, appID, version, kind, state, state, updatedAt, updatedAt, result)
		if err != nil {
			t.Fatal(err)
		}
	}

	// Older MySQL detect
	insertOp("t1", "host-1", "mysql", "8.0.35", "detect", "succeeded", "2026-12-01T10:00:00Z",
		`{"installed":true,"running":false,"version":"8.0.35","port":3306,"bindAddress":"127.0.0.1"}`)
	// Newer MySQL detect with updated port & bindAddress
	insertOp("t2", "host-1", "mysql", "8.0.35", "detect", "succeeded", "2026-12-01T11:00:00Z",
		`{"installed":true,"running":true,"version":"8.0.35","port":3307,"bindAddress":"127.0.0.1","configPath":"/etc/mysql/my.cnf"}`)
	// Failed MySQL task must be ignored
	insertOp("t3", "host-1", "mysql", "8.0.35", "detect", "failed", "2026-12-01T12:00:00Z",
		`{"installed":false,"running":false}`)
	// Redis with allowRemoteEffective=true
	insertOp("t4", "host-1", "redis", "7.2.3", "detect", "succeeded_with_warning", "2026-12-01T11:30:00Z",
		`{"installed":true,"running":true,"version":"7.2.3","port":6379,"bindAddress":"0.0.0.0","allowRemoteEffective":true}`)
	// Other host must not leak into host-1
	insertOp("t5", "host-2", "mariadb", "11.4.7", "detect", "succeeded", "2026-12-01T11:30:00Z",
		`{"installed":true,"running":true,"version":"11.4.7","port":3306}`)

	apps, err = s.ListHostDetectedApps(ctx, "host-1")
	if err != nil || len(apps) != 2 {
		t.Fatalf("expected 2 detected apps for host-1, got %+v err=%v", apps, err)
	}
	if apps[0].AppID != "mysql" || apps[0].Port != 3307 || apps[0].BindAddress != "127.0.0.1" || apps[0].ConfigPath != "/etc/mysql/my.cnf" {
		t.Fatalf("unexpected mysql detected app: %+v", apps[0])
	}
	if apps[1].AppID != "redis" || apps[1].Port != 6379 || apps[1].AllowRemoteEffective == nil || !*apps[1].AllowRemoteEffective {
		t.Fatalf("unexpected redis detected app: %+v", apps[1])
	}
	one, found, err := s.GetHostDetectedApp(ctx, "host-1", "redis")
	if err != nil || !found || one.TaskID != "t4" {
		t.Fatalf("unexpected GetHostDetectedApp result: %+v found=%v err=%v", one, found, err)
	}
	_, found, err = s.GetHostDetectedApp(ctx, "host-1", "mariadb")
	if err != nil || found {
		t.Fatalf("expected mariadb absent on host-1, found=%v err=%v", found, err)
	}
}

func TestDbConnectionProxySecretLifecycleAndGCSafety(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	// Invalid ID handling.
	if _, ok, err := s.ReadDbConnectionProxySecret(ctx, "bad/conn/id"); err == nil || ok {
		t.Fatalf("expected BAD_PARAMS for invalid connID, got ok=%v err=%v", ok, err)
	} else {
		assertFault(t, err, "BAD_PARAMS")
	}
	if s.HasDbConnectionProxySecret(ctx, "bad/conn/id") {
		t.Fatal("expected HasDbConnectionProxySecret=false for invalid connID")
	}

	// Absent proxy secret returns ("", false, nil).
	if val, ok, err := s.ReadDbConnectionProxySecret(ctx, "conn-proxy-1"); err != nil || ok || val != "" {
		t.Fatalf("expected empty absent proxy secret, got val=%q ok=%v err=%v", val, ok, err)
	}
	if s.HasDbConnectionProxySecret(ctx, "conn-proxy-1") {
		t.Fatal("expected HasDbConnectionProxySecret=false before binding")
	}

	// Plaintext proxy password inside options_json MUST be rejected.
	for name, badOpts := range map[string]string{
		"nestedProxyPassword": `{"proxy":{"enabled":true,"scheme":"socks5","host":"127.0.0.1","port":1080,"password":"SYNTHETIC-LEAK-PROXY"}}`,
		"rootProxyPassword":   `{"proxyPassword":"SYNTHETIC-LEAK-PROXY"}`,
		"proxyHostCreds":      `{"proxy":{"enabled":true,"scheme":"http","host":"alice:SYNTHETIC-LEAK@proxy.example.com","port":8080}}`,
	} {
		_, err := s.SaveDbConnection(ctx, DbConnection{
			ID:            "conn-proxy-bad",
			Name:          "明文拒绝测试",
			Engine:        "mysql",
			Host:          "192.0.2.90",
			Port:          3306,
			TransportMode: "direct",
			OptionsJSON:   json.RawMessage(badOpts),
		}, DbConnectionSecrets{})
		if err == nil {
			t.Fatalf("%s: expected plaintext proxy secret in options_json to be rejected", name)
		}
		assertFault(t, err, "BAD_PARAMS")
	}

	const (
		dbPass     = "SYNTHETIC-DB-PASS-PROXY-TEST-11a"
		proxyPass1 = "SYNTHETIC-PROXY-PASS-V1-22b"
		proxyPass2 = "SYNTHETIC-PROXY-PASS-V2-33c"
		proxyPass3 = "SYNTHETIC-PROXY-PASS-V3-44d"
	)

	passRef, err := s.StageSecret(dbPass)
	if err != nil {
		t.Fatal(err)
	}
	proxyRef1, err := s.StageSecret(proxyPass1)
	if err != nil {
		t.Fatal(err)
	}

	validProxyOpts := json.RawMessage(`{"proxy":{"enabled":true,"scheme":"socks5h","host":"127.0.0.1","port":1080,"username":"proxyuser","hasPassword":true}}`)
	conn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-proxy-1",
		Name:          "独立代理连接",
		Engine:        "postgresql",
		Host:          "192.0.2.91",
		Port:          5432,
		Username:      "pguser",
		TransportMode: "direct",
		OptionsJSON:   validProxyOpts,
	}, DbConnectionSecrets{
		Password:      SecretPatch{Mode: SecretReplace, Ref: passRef},
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: proxyRef1},
	})
	if err != nil {
		t.Fatalf("SaveDbConnection with ProxyPassword failed: %v", err)
	}

	// Verify secret_refs entry exists for (db_connection, conn.ID, proxy_password).
	var boundProxyRef string
	if err := s.DB.QueryRowContext(ctx,
		`SELECT ref FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
		secretOwnerDbConnection, conn.ID, secretSlotDbProxyPassword,
	).Scan(&boundProxyRef); err != nil || boundProxyRef != proxyRef1 {
		t.Fatalf("secret_refs[proxy_password] mismatch: got=%q want=%q err=%v", boundProxyRef, proxyRef1, err)
	}

	if !s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("expected HasDbConnectionProxySecret=true after bind")
	}
	gotProxy, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID)
	if err != nil || !ok || gotProxy != proxyPass1 {
		t.Fatalf("ReadDbConnectionProxySecret mismatch: got=%q ok=%v err=%v", gotProxy, ok, err)
	}

	// Verify no plaintext secret or proxy ref leaks into SQLite files or DbConnection JSON.
	assertNoSecrets(t, s, dbPass, proxyPass1)
	wire, _ := json.Marshal(conn)
	for _, forbidden := range []string{dbPass, proxyPass1, passRef, proxyRef1} {
		if bytes.Contains(wire, []byte(forbidden)) {
			t.Fatalf("secret or ref leaked into DbConnection JSON: %s", forbidden)
		}
	}

	// Saving with SecretKeep (zero DbConnectionSecrets) must preserve proxy_password binding.
	conn.Name = "独立代理连接-已重命名"
	conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{})
	if err != nil {
		t.Fatalf("SaveDbConnection with SecretKeep failed: %v", err)
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != proxyPass1 {
		t.Fatalf("SecretKeep lost proxy password: got=%q ok=%v err=%v", got, ok, err)
	}

	// CollectSecrets() protection: force proxyRef1 into vault_gc and clear staged cache.
	s.DiscardStagedSecret(proxyRef1)
	if _, err := s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, proxyRef1); err != nil {
		t.Fatal(err)
	}
	s.CollectSecrets(ctx)
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != proxyPass1 {
		t.Fatalf("CollectSecrets mistakenly deleted active proxy secret: got=%q ok=%v err=%v", got, ok, err)
	}
	if val, err := vault.Get(s.service, proxyRef1); err != nil || val != proxyPass1 {
		t.Fatalf("vault entry for active proxyRef1 lost after GC: val=%q err=%v", val, err)
	}

	// Reusing another slot's vault ref must fail cleanly without disturbing existing binding.
	if _, err := s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: passRef},
	}); err == nil {
		t.Fatal("expected duplicate vault ref across password and proxy_password slots to fail")
	} else {
		assertFault(t, err, "BAD_PARAMS")
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != proxyPass1 {
		t.Fatalf("failed save disturbed existing proxy secret: got=%q ok=%v err=%v", got, ok, err)
	}

	// Replace proxy password -> old proxyRef1 must be GC'd, new proxyRef2 protected.
	proxyRef2, err := s.StageSecret(proxyPass2)
	if err != nil {
		t.Fatal(err)
	}
	conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: proxyRef2},
	})
	if err != nil {
		t.Fatalf("SaveDbConnection replace ProxyPassword failed: %v", err)
	}
	if _, err := vault.Get(s.service, proxyRef1); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("old replaced proxyRef1 was not GC'd: %v", err)
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != proxyPass2 {
		t.Fatalf("replaced proxy password unreadable: got=%q ok=%v err=%v", got, ok, err)
	}
	s.DiscardStagedSecret(proxyRef2)
	if _, err := s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, proxyRef2); err != nil {
		t.Fatal(err)
	}
	s.CollectSecrets(ctx)
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != proxyPass2 {
		t.Fatalf("CollectSecrets mistakenly deleted replaced proxyRef2: got=%q ok=%v err=%v", got, ok, err)
	}

	// Clear proxy password -> proxyRef2 GC'd, DB password preserved.
	conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretClear},
	})
	if err != nil {
		t.Fatalf("SaveDbConnection clear ProxyPassword failed: %v", err)
	}
	if _, err := vault.Get(s.service, proxyRef2); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("cleared proxyRef2 was not GC'd: %v", err)
	}
	if s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("expected HasDbConnectionProxySecret=false after SecretClear")
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || ok || got != "" {
		t.Fatalf("expected absent proxy secret after SecretClear, got=%q ok=%v err=%v", got, ok, err)
	}
	if got, err := s.ReadSecret(conn.PasswordRef); err != nil || got != dbPass {
		t.Fatalf("clearing proxy password unexpectedly affected DB password: got=%q err=%v", got, err)
	}

	// Re-bind proxyRef3, then DeleteDbConnection must unbind and GC all connection secrets including proxy_password.
	proxyRef3, err := s.StageSecret(proxyPass3)
	if err != nil {
		t.Fatal(err)
	}
	conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: proxyRef3},
	})
	if err != nil {
		t.Fatalf("SaveDbConnection re-bind ProxyPassword failed: %v", err)
	}
	if !s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("expected HasDbConnectionProxySecret=true after re-bind")
	}

	if err := s.DeleteDbConnection(ctx, conn.ID); err != nil {
		t.Fatalf("DeleteDbConnection failed: %v", err)
	}
	for label, ref := range map[string]string{"password": passRef, "proxy_password": proxyRef3} {
		if _, err := vault.Get(s.service, ref); !errors.Is(err, keyring.ErrNotFound) {
			t.Fatalf("deleted connection %s secret %s survived GC: %v", label, ref, err)
		}
	}
	if countRows(t, s.DB, "secret_refs") != 0 {
		t.Fatalf("expected 0 secret_refs after DeleteDbConnection, got %d", countRows(t, s.DB, "secret_refs"))
	}
	if s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("expected HasDbConnectionProxySecret=false after DeleteDbConnection")
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || ok || got != "" {
		t.Fatalf("expected empty proxy secret after DeleteDbConnection, got=%q ok=%v err=%v", got, ok, err)
	}
}

func TestDbConnectionProxySecretSessionFallbackAndConcurrency(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	// 1. OS vault unavailable -> session memory slot fallback works end-to-end.
	vault.mu.Lock()
	vault.blocked = true
	vault.mu.Unlock()

	const (
		sessConnID     = "conn-proxy-sess-1"
		sessProxyPass1 = "SYNTHETIC-SESSION-PROXY-PASS-1"
		sessProxyPass2 = "SYNTHETIC-SESSION-PROXY-PASS-2"
		vaultProxyPass = "SYNTHETIC-VAULT-PROXY-PASS-9"
	)

	sessRef1 := s.StoreSessionSecret(secretOwnerDbConnection, sessConnID, secretSlotDbProxyPassword, sessProxyPass1)
	conn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            sessConnID,
		Name:          "无密钥库代理会话连接",
		Engine:        "mysql",
		Host:          "192.0.2.92",
		Port:          3306,
		Username:      "myuser",
		TransportMode: "direct",
		OptionsJSON:   json.RawMessage(`{"proxy":{"enabled":true,"scheme":"http","host":"127.0.0.1","port":8080,"username":"u"}}`),
	}, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: sessRef1},
	})
	if err != nil {
		t.Fatalf("SaveDbConnection with session proxy secret while vault blocked failed: %v", err)
	}
	if !s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("expected HasDbConnectionProxySecret=true for session slot")
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != sessProxyPass1 {
		t.Fatalf("ReadDbConnectionProxySecret session mismatch: got=%q ok=%v err=%v", got, ok, err)
	}
	assertNoSecrets(t, s, sessProxyPass1)

	// Mismatched session ref from another connection must be rejected.
	otherSessRef := s.StoreSessionSecret(secretOwnerDbConnection, "other-conn-id", secretSlotDbProxyPassword, "SYNTHETIC-OTHER")
	if _, err := s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: otherSessRef},
	}); err == nil {
		t.Fatal("expected mismatched session ref to be rejected")
	} else {
		assertFault(t, err, "AUTH_REQUIRED")
	}
	s.ClearSessionSecrets(secretOwnerDbConnection, "other-conn-id")

	// SecretKeep preserves the active session proxy secret.
	conn.Name = "无密钥库代理会话连接-更新"
	if conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{}); err != nil {
		t.Fatal(err)
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != sessProxyPass1 {
		t.Fatalf("SecretKeep dropped session proxy secret: got=%q ok=%v err=%v", got, ok, err)
	}

	// SecretClear clears the session memory slot.
	if conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretClear},
	}); err != nil {
		t.Fatal(err)
	}
	if s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("expected session proxy secret cleared after SecretClear")
	}
	if _, _, ok := s.ReadSessionSecretBySlot(secretOwnerDbConnection, conn.ID, secretSlotDbProxyPassword); ok {
		t.Fatal("expected session slot removed after SecretClear")
	}

	// 2. Transitions: session -> vault (clears session slot) and vault -> session (retires vault ref).
	vault.mu.Lock()
	vault.blocked = false
	vault.mu.Unlock()

	sessRef2 := s.StoreSessionSecret(secretOwnerDbConnection, conn.ID, secretSlotDbProxyPassword, sessProxyPass2)
	if conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: sessRef2},
	}); err != nil {
		t.Fatal(err)
	}
	vaultRef1, err := s.StageSecret(vaultProxyPass)
	if err != nil {
		t.Fatal(err)
	}
	if conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: vaultRef1},
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, ok := s.ReadSessionSecretBySlot(secretOwnerDbConnection, conn.ID, secretSlotDbProxyPassword); ok {
		t.Fatal("expected session slot cleared when replaced with vault secret")
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != vaultProxyPass {
		t.Fatalf("expected vault proxy secret after session->vault transition: got=%q ok=%v err=%v", got, ok, err)
	}

	// When vault is blocked while vaultRef1 is bound, Read surfaces CREDENTIAL_STORE_UNAVAILABLE and Has returns false.
	vault.mu.Lock()
	vault.blocked = true
	vault.mu.Unlock()
	if _, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err == nil || ok {
		t.Fatalf("expected vault error when vault blocked, got ok=%v err=%v", ok, err)
	} else {
		assertFault(t, err, "CREDENTIAL_STORE_UNAVAILABLE")
	}
	if s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("expected HasDbConnectionProxySecret=false while vault blocked")
	}
	vault.mu.Lock()
	vault.blocked = false
	vault.mu.Unlock()

	// Transition vault -> session retires vaultRef1 from vault_gc & vault.
	sessRef3 := s.StoreSessionSecret(secretOwnerDbConnection, conn.ID, secretSlotDbProxyPassword, sessProxyPass2)
	if conn, err = s.SaveDbConnection(ctx, conn, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: sessRef3},
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := vault.Get(s.service, vaultRef1); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("vaultRef1 was not GC'd after transitioning to session secret: %v", err)
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || !ok || got != sessProxyPass2 {
		t.Fatalf("expected session secret after vault->session transition: got=%q ok=%v err=%v", got, ok, err)
	}

	// 3. Concurrent -race stress: readers, GC, and proxy secret rotations running in parallel.
	raceRef, err := s.StageSecret("SYNTHETIC-RACE-PROXY-0")
	if err != nil {
		t.Fatal(err)
	}
	raceConn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-proxy-race",
		Name:          "并发代理密钥测试",
		Engine:        "postgresql",
		Host:          "192.0.2.93",
		Port:          5432,
		TransportMode: "direct",
	}, DbConnectionSecrets{
		ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: raceRef},
	})
	if err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	errCh := make(chan error, 16)
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 20; i++ {
				val, ok, rErr := s.ReadDbConnectionProxySecret(ctx, raceConn.ID)
				if rErr != nil || !ok || !strings.HasPrefix(val, "SYNTHETIC-RACE-PROXY-") {
					errCh <- fmt.Errorf("concurrent read failed: val=%q ok=%v err=%v", val, ok, rErr)
					return
				}
				if !s.HasDbConnectionProxySecret(ctx, raceConn.ID) {
					errCh <- errors.New("concurrent HasDbConnectionProxySecret returned false")
					return
				}
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for i := 0; i < 15; i++ {
			s.CollectSecrets(ctx)
		}
	}()
	wg.Add(1)
	go func() {
		defer wg.Done()
		cur := raceConn
		for i := 1; i <= 10; i++ {
			nextRef, sErr := s.StageSecret(fmt.Sprintf("SYNTHETIC-RACE-PROXY-%d", i))
			if sErr != nil {
				errCh <- sErr
				return
			}
			updated, saveErr := s.SaveDbConnection(ctx, cur, DbConnectionSecrets{
				ProxyPassword: SecretPatch{Mode: SecretReplace, Ref: nextRef},
			})
			if saveErr != nil {
				errCh <- saveErr
				return
			}
			cur = updated
		}
	}()
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	// 4. Close + reopen drops session-only proxy secret on conn while preserving vault proxy secret on raceConn.
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = reopen(t, s.Dir, vault)
	if s.HasDbConnectionProxySecret(ctx, conn.ID) {
		t.Fatal("session-only proxy secret survived restart")
	}
	if val, ok, err := s.ReadDbConnectionProxySecret(ctx, conn.ID); err != nil || ok || val != "" {
		t.Fatalf("expected empty session proxy secret after restart, got val=%q ok=%v err=%v", val, ok, err)
	}
	if got, ok, err := s.ReadDbConnectionProxySecret(ctx, raceConn.ID); err != nil || !ok || got != "SYNTHETIC-RACE-PROXY-10" {
		t.Fatalf("vault proxy secret lost after restart: got=%q ok=%v err=%v", got, ok, err)
	}
}
