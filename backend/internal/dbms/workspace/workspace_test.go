package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	sentinelDBPass     = "SENTINEL_DB_TOP_SECRET_991!"
	sentinelSSHPass    = "SENTINEL_SSH_TOP_SECRET_882!"
	sentinelNotifySec  = "SENTINEL_WEBHOOK_SECRET_773!"
	sentinelNCXDBPass  = "SENTINEL_NCX_DB_PASS_664!"
	sentinelNCXSSHPass = "SENTINEL_NCX_SSH_PASS_555!"
)

func openTestStore(t *testing.T) *state.Store {
	t.Helper()
	st, err := state.Open(t.TempDir())
	if err != nil {
		t.Fatalf("state.Open failed: %v", err)
	}
	t.Cleanup(func() { _ = st.Close() })
	return st
}

// seedFullWorkspace populates all 12 asset kinds plus secrets in st.
func seedFullWorkspace(t *testing.T, st *state.Store) (connID string) {
	t.Helper()
	ctx := context.Background()

	grp, err := st.SaveDbGroup(ctx, state.DbGroup{Name: "生产集群", Color: "#2563eb"})
	if err != nil {
		t.Fatal(err)
	}

	tunCredRef, err := st.StageSecret(`{"secret":"` + sentinelSSHPass + `"}`)
	if err != nil {
		t.Fatal(err)
	}
	tun, err := st.SaveDbSshTunnel(ctx, state.DbSshTunnel{
		Name:        "bastion-prod",
		Address:     "10.0.0.2",
		Port:        22,
		Username:    "ops",
		Auth:        "password",
		Fingerprint: "SHA256:testfp123",
	}, state.SecretPatch{Mode: state.SecretReplace, Ref: tunCredRef})
	if err != nil {
		t.Fatal(err)
	}

	pwRef, err := st.StageSecret(sentinelDBPass)
	if err != nil {
		t.Fatal(err)
	}
	conn, err := st.SaveDbConnection(ctx, state.DbConnection{
		GroupID:       grp.ID,
		Name:          "核心 TiDB 主库",
		Engine:        "tidb",
		EnvTag:        "prod",
		SafeMode:      true,
		Host:          "10.0.0.10",
		Port:          4000,
		DatabaseName:  "shop",
		Username:      "app_rw",
		AuthMode:      "password",
		TransportMode: "standalone_ssh",
		SshTunnelID:   tun.ID,
		TlsMode:       "preferred",
	}, state.DbConnectionSecrets{
		Password: state.SecretPatch{Mode: state.SecretReplace, Ref: pwRef},
	})
	if err != nil {
		t.Fatal(err)
	}

	if _, err := st.SaveDbSavedQuery(ctx, state.DbSavedQuery{
		ConnectionID: conn.ID,
		DatabaseName: "shop",
		Folder:       "巡检",
		Title:        "日活订单统计",
		Engine:       "tidb",
		SQLText:      "SELECT COUNT(*) FROM orders;",
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := st.SaveDbQuerySnippet(ctx, state.DbQuerySnippet{
		Category:    "自定义",
		Title:       "慢查询 Top10",
		Engine:      "tidb",
		Description: "自定义片段",
		Body:        "SELECT * FROM INFORMATION_SCHEMA.SLOW_QUERY LIMIT 10;",
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := st.SaveDbFavorite(ctx, state.DbFavorite{
		ConnectionID: conn.ID,
		ObjectType:   "table",
		DatabaseName: "shop",
		ObjectName:   "orders",
		Alias:        "订单表",
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := st.SaveDbProfile(ctx, state.DbProfile{
		Kind:         "export",
		Name:         "每日订单导出",
		SourceConnID: conn.ID,
		SpecJSON:     `{"format":"csv","table":"orders"}`,
	}); err != nil {
		t.Fatal(err)
	}

	if _, err := st.SaveDbModel(ctx, state.DbModel{
		Name:         "电商核心模型",
		ModelType:    state.DbModelTypePhysical,
		TargetEngine: "dm",
		SchemaJSON:   `{"tables":[{"name":"orders","columns":[{"name":"id","type":"NUMBER(19)","primaryKey":true}]}]}`,
		DiagramJSON:  `{"nodes":[],"edges":[]}`,
	}, nil); err != nil {
		t.Fatal(err)
	}

	biWs, err := st.SaveDbBiWorkspace(ctx, state.DbBiWorkspace{Name: "运营大盘", Description: "BI 测试"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveDbBiDatasource(ctx, state.DbBiDatasource{
		WorkspaceID:   biWs.ID,
		Name:          "订单源",
		SourceType:    state.DbBiSourceTypeTable,
		ConnectionID:  conn.ID,
		QuerySpecJSON: `{"table":"orders"}`,
		FieldsJSON:    `[{"name":"id","type":"int"}]`,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveDbBiDashboard(ctx, state.DbBiDashboard{
		WorkspaceID: biWs.ID,
		Name:        "销售概览",
		LayoutJSON:  `{"cols":12}`,
		ChartsJSON:  `[]`,
		FiltersJSON: `[]`,
	}); err != nil {
		t.Fatal(err)
	}

	notifyRef, err := st.StageSecret(sentinelNotifySec)
	if err != nil {
		t.Fatal(err)
	}
	batch, err := st.SaveDbAutomationBatch(ctx, state.DbAutomationBatch{
		Name:       "每日巡检批处理",
		StepsJSON:  `[]`,
		OnError:    state.DbAutomationOnErrorStop,
		NotifyJSON: `{"channels":["desktop"]}`,
	}, state.SecretPatch{Mode: state.SecretReplace, Ref: notifyRef})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := st.SaveDbAutomationSchedule(ctx, state.DbAutomationSchedule{
		BatchID:  batch.ID,
		Name:     "凌晨两点执行",
		CronExpr: "0 2 * * *",
		Enabled:  false,
	}); err != nil {
		t.Fatal(err)
	}

	return conn.ID
}

func assertNoSecretLeak(t *testing.T, label string, data []byte) {
	t.Helper()
	for _, s := range []string{sentinelDBPass, sentinelSSHPass, sentinelNotifySec, sentinelNCXDBPass, sentinelNCXSSHPass} {
		if bytes.Contains(data, []byte(s)) {
			t.Fatalf("SECRET LEAK in %s: found plaintext sentinel %q", label, s)
		}
	}
}

func TestRDWSExportImportEncryptedPlainAndZeroLeak(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()

	srcStore := openTestStore(t)
	seedFullWorkspace(t, srcStore)
	srcSvc := New(srcStore, srcStore.Dir)

	workDir := t.TempDir()

	// 1. Default zero-secret plain export
	plainPath := filepath.Join(workDir, "plain.rdws")
	plainExp, err := srcSvc.ExportEncrypted(ctx, ExportEncryptedParams{
		OutputToken:    plainPath,
		IncludeSecrets: false,
	})
	if err != nil {
		t.Fatalf("plain export failed: %v", err)
	}
	if plainExp.Encrypted || plainExp.IncludedSecrets || plainExp.Counts.Connections != 1 || plainExp.Counts.Models != 1 {
		t.Fatalf("unexpected plain export result: %+v", plainExp)
	}
	plainRaw, err := os.ReadFile(plainPath)
	if err != nil {
		t.Fatal(err)
	}
	assertNoSecretLeak(t, "plain .rdws", plainRaw)

	// 2. includeSecrets=true requires passphrase >= 8
	if _, err := srcSvc.ExportEncrypted(ctx, ExportEncryptedParams{
		OutputToken:    filepath.Join(workDir, "bad.rdws"),
		IncludeSecrets: true,
		Passphrase:     "short",
	}); err == nil {
		t.Fatal("expected DB_WORKSPACE_BAD_PASSPHRASE for short passphrase")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_WORKSPACE_BAD_PASSPHRASE" {
			t.Fatalf("expected DB_WORKSPACE_BAD_PASSPHRASE, got %v", err)
		}
	}

	// 3. Encrypted export with secrets (Argon2id + AES-256-GCM)
	encPath := filepath.Join(workDir, "encrypted.rdws")
	passphrase := "RelayDock#Phase5Pass2026"
	encExp, err := srcSvc.ExportEncrypted(ctx, ExportEncryptedParams{
		OutputToken:    encPath,
		IncludeSecrets: true,
		Passphrase:     passphrase,
	})
	if err != nil {
		t.Fatalf("encrypted export failed: %v", err)
	}
	if !encExp.Encrypted || !encExp.IncludedSecrets || encExp.BytesWritten <= 0 {
		t.Fatalf("unexpected encrypted export result: %+v", encExp)
	}
	encRaw, err := os.ReadFile(encPath)
	if err != nil {
		t.Fatal(err)
	}
	assertNoSecretLeak(t, "encrypted .rdws", encRaw)
	if bytes.Contains(encRaw, []byte("核心 TiDB 主库")) {
		t.Fatal("encrypted .rdws must not contain plaintext connection names")
	}

	// 4. Wrong passphrase -> DB_WORKSPACE_BAD_PASSPHRASE
	dstStore := openTestStore(t)
	dstSvc := New(dstStore, dstStore.Dir)
	if _, err := dstSvc.ImportPreview(ctx, ImportPreviewParams{
		FileToken:  encPath,
		Passphrase: "wrong-passphrase-123",
	}); err == nil {
		t.Fatal("expected DB_WORKSPACE_BAD_PASSPHRASE")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_WORKSPACE_BAD_PASSPHRASE" {
			t.Fatalf("expected DB_WORKSPACE_BAD_PASSPHRASE, got %v", err)
		}
	}

	// 5. Corrupt format -> DB_WORKSPACE_INVALID_FORMAT
	badFmtPath := filepath.Join(workDir, "corrupt.rdws")
	_ = os.WriteFile(badFmtPath, []byte(`{"magic":"not-relaydock","formatVersion":99}`), 0600)
	if _, err := dstSvc.ImportPreview(ctx, ImportPreviewParams{FileToken: badFmtPath}); err == nil {
		t.Fatal("expected DB_WORKSPACE_INVALID_FORMAT")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_WORKSPACE_INVALID_FORMAT" {
			t.Fatalf("expected DB_WORKSPACE_INVALID_FORMAT, got %v", err)
		}
	}

	// 6. ImportPreview with right passphrase: counts accurate & ZERO plaintext secrets in serialized response
	prev, err := dstSvc.ImportPreview(ctx, ImportPreviewParams{
		FileToken:  encPath,
		Passphrase: passphrase,
	})
	if err != nil {
		t.Fatalf("ImportPreview failed: %v", err)
	}
	if !prev.Encrypted || !prev.HasSecrets || prev.Counts.Connections != 1 || prev.Counts.AutomationSchedules != 1 {
		t.Fatalf("unexpected preview: %+v", prev)
	}
	prevJSON, _ := json.Marshal(prev)
	assertNoSecretLeak(t, "ImportPreview JSON", prevJSON)

	// 7. ImportApply into fresh store with secrets -> keyring populated & zero plaintext in SQLite file
	applied, err := dstSvc.ImportApply(ctx, ImportApplyParams{
		FileToken:      encPath,
		Passphrase:     passphrase,
		ConflictPolicy: "skip",
		IncludeSecrets: true,
		Confirmed:      true,
	})
	if err != nil {
		t.Fatalf("ImportApply failed: %v", err)
	}
	if applied.Imported.Connections != 1 || applied.Imported.Groups != 1 || applied.Imported.Models != 1 ||
		applied.Imported.BIWorkspaces != 1 || applied.Imported.BIDatasources != 1 || applied.Imported.BIDashboards != 1 ||
		applied.Imported.AutomationBatches != 1 || applied.Imported.AutomationSchedules != 1 || applied.SecretsImported != 3 {
		t.Fatalf("unexpected applied counts: %+v", applied)
	}

	// Verify secrets live in keyring and NOT in SQLite file
	conns, _ := dstStore.ListDbConnections(ctx)
	if len(conns) != 1 || !conns[0].PasswordSet {
		t.Fatalf("expected 1 imported connection with PasswordSet=true, got %+v", conns)
	}
	gotPW, err := dstStore.ReadSecret(conns[0].PasswordRef)
	if err != nil || gotPW != sentinelDBPass {
		t.Fatalf("expected decrypted password in keyring, got %q err=%v", gotPW, err)
	}
	dbFileBytes, _ := os.ReadFile(filepath.Join(dstStore.Dir, "state.db"))
	assertNoSecretLeak(t, "destination state.db", dbFileBytes)

	// 8. Re-import conflict policies: skip vs rename vs overwrite
	prev2, err := dstSvc.ImportPreview(ctx, ImportPreviewParams{FileToken: encPath, Passphrase: passphrase})
	if err != nil || len(prev2.Conflicts) < 5 {
		t.Fatalf("expected conflicts on re-import preview, got %+v err=%v", prev2, err)
	}
	skipRes, err := dstSvc.ImportApply(ctx, ImportApplyParams{FileToken: encPath, Passphrase: passphrase, ConflictPolicy: "skip", IncludeSecrets: false})
	if err != nil || skipRes.Skipped.Connections != 1 || skipRes.Imported.Connections != 0 {
		t.Fatalf("expected skip policy to skip connection, got %+v err=%v", skipRes, err)
	}
	renameRes, err := dstSvc.ImportApply(ctx, ImportApplyParams{FileToken: encPath, Passphrase: passphrase, ConflictPolicy: "rename", IncludeSecrets: false})
	if err != nil || renameRes.Imported.Connections != 1 {
		t.Fatalf("expected rename policy to create duplicate connection, got %+v err=%v", renameRes, err)
	}
	connsAfterRename, _ := dstStore.ListDbConnections(ctx)
	if len(connsAfterRename) != 2 {
		t.Fatalf("expected 2 connections after rename, got %d", len(connsAfterRename))
	}
	overRes, err := dstSvc.ImportApply(ctx, ImportApplyParams{FileToken: encPath, Passphrase: passphrase, ConflictPolicy: "overwrite", IncludeSecrets: false})
	if err != nil || overRes.Imported.Connections != 1 {
		t.Fatalf("expected overwrite policy to update connection, got %+v err=%v", overRes, err)
	}

	// 9. Keyring unavailable fallback stores imported secrets in session memory without failing
	keyring.MockInitWithError(errors.New("mock keyring locked"))
	defer keyring.MockInit()
	fbStore := openTestStore(t)
	fbSvc := New(fbStore, fbStore.Dir)
	fbRes, err := fbSvc.ImportApply(ctx, ImportApplyParams{
		FileToken:      encPath,
		Passphrase:     passphrase,
		ConflictPolicy: "skip",
		IncludeSecrets: true,
	})
	if err != nil || fbRes.SecretsImported != 3 || len(fbRes.Warnings) == 0 {
		t.Fatalf("expected session fallback import with warning, got %+v err=%v", fbRes, err)
	}
	fbConns, _ := fbStore.ListDbConnections(ctx)
	if len(fbConns) != 1 || !state.IsSessionSecretRef(fbConns[0].PasswordRef) {
		t.Fatalf("expected session secret ref on keyring fallback, got %+v", fbConns)
	}
	if pw, err := fbStore.ReadSecret(fbConns[0].PasswordRef); err != nil || pw != sentinelDBPass {
		t.Fatalf("expected session secret readable, got %q err=%v", pw, err)
	}
}

func TestNavicatNCXPreviewAndApplyAES128CBC(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()

	encDBPass, err := EncryptNavicat12Password(sentinelNCXDBPass)
	if err != nil {
		t.Fatal(err)
	}
	encSSHPass, err := EncryptNavicat12Password(sentinelNCXSSHPass)
	if err != nil {
		t.Fatal(err)
	}

	ncxXML := `<?xml version="1.0" encoding="UTF-8"?>
<Connections Ver="1.1">
  <Group Name="Navicat 业务组">
    <Connection ConnectionName="业务 MySQL" ConnType="MYSQL" Host="10.1.0.5" Port="3306" Database="appdb" UserName="root" Password="` + encDBPass + `" SavePassword="true" SSL="true" SSH="true" SSH_Host="10.1.0.1" SSH_Port="2222" SSH_UserName="jump" SSH_AuthenMethod="Password" SSH_Password="` + encSSHPass + `" />
    <Connection ConnectionName="本地 SQLite" ConnType="SQLITE" Host="/tmp/evil.db" />
  </Group>
  <Connection ConnectionName="分析 PG" ConnType="PGSQL" Host="10.1.0.9" Port="5432" Database="dw" UserName="postgres" Password="NOT_VALID_HEX" SavePassword="true" />
  <Connection ConnectionName="未知引擎" ConnType="LEGACY_FOO" Host="10.1.0.12" />
</Connections>`

	ncxPath := filepath.Join(t.TempDir(), "sample.ncx")
	if err := os.WriteFile(ncxPath, []byte(ncxXML), 0600); err != nil {
		t.Fatal(err)
	}

	st := openTestStore(t)
	svc := New(st, st.Dir)

	// 1. Preview MUST NEVER contain plaintext passwords
	prev, err := svc.ImportNcxPreview(ctx, ImportNcxPreviewParams{
		FileToken:        ncxPath,
		DecryptPasswords: true,
	})
	if err != nil {
		t.Fatalf("ImportNcxPreview failed: %v", err)
	}
	if len(prev.Connections) != 4 {
		t.Fatalf("expected 4 connections in preview, got %d", len(prev.Connections))
	}
	prevJSON, _ := json.Marshal(prev)
	assertNoSecretLeak(t, "ImportNcxPreview JSON", prevJSON)

	if prev.Connections[0].Engine != "mysql" || !prev.Connections[0].HasPassword || !prev.Connections[0].PasswordDecryptable ||
		prev.Connections[0].TransportMode != "standalone_ssh" || prev.Connections[0].SSHPort != 2222 || !prev.Connections[0].HasSSHPassword ||
		prev.Connections[0].GroupName != "Navicat 业务组" {
		t.Fatalf("unexpected first NCX preview entry: %+v", prev.Connections[0])
	}
	if prev.Connections[2].Engine != "postgresql" || prev.Connections[2].PasswordDecryptable {
		t.Fatalf("expected non-AES PG password not decryptable: %+v", prev.Connections[2])
	}
	if prev.Connections[3].Supported {
		t.Fatalf("expected LEGACY_FOO unsupported: %+v", prev.Connections[3])
	}

	// 2. Apply with decryptPasswords=true writes secrets straight into go-keyring
	applied, err := svc.ImportNcxApply(ctx, ImportNcxApplyParams{
		FileToken:        ncxPath,
		ConflictPolicy:   "skip",
		DecryptPasswords: true,
		Confirmed:        true,
	})
	if err != nil {
		t.Fatalf("ImportNcxApply failed: %v", err)
	}
	if applied.Imported != 3 || applied.Skipped != 1 || applied.SecretsImported != 2 {
		t.Fatalf("unexpected NCX apply result: %+v", applied)
	}
	appliedJSON, _ := json.Marshal(applied)
	assertNoSecretLeak(t, "ImportNcxApply JSON", appliedJSON)

	conns, _ := st.ListDbConnections(ctx)
	if len(conns) != 3 {
		t.Fatalf("expected 3 saved connections, got %d", len(conns))
	}
	var mysqlConn, sqliteConn state.DbConnection
	for _, c := range conns {
		if c.Name == "业务 MySQL" {
			mysqlConn = c
		}
		if c.Name == "本地 SQLite" {
			sqliteConn = c
		}
	}
	if pw, err := st.ReadSecret(mysqlConn.PasswordRef); err != nil || pw != sentinelNCXDBPass {
		t.Fatalf("expected decrypted NCX DB password in keyring, got %q err=%v", pw, err)
	}
	tun, err := st.GetDbSshTunnel(ctx, mysqlConn.SshTunnelID)
	if err != nil || tun.Fingerprint != "" {
		t.Fatalf("expected SSH tunnel with empty TOFU fingerprint, got %+v err=%v", tun, err)
	}
	if sshCred, err := st.ReadSecret(tun.CredentialRef); err != nil || !strings.Contains(sshCred, sentinelNCXSSHPass) {
		t.Fatalf("expected decrypted SSH password in keyring, got %q err=%v", sshCred, err)
	}
	if sqliteConn.FilePath != "" {
		t.Fatalf("expected NCX SQLite FilePath cleared for path isolation, got %q", sqliteConn.FilePath)
	}
}

func TestGitDirSyncPushStatusPullRoundTrip(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()

	srcStore := openTestStore(t)
	seedFullWorkspace(t, srcStore)
	srcSvc := New(srcStore, srcStore.Dir)

	gitDir := t.TempDir()
	if _, err := srcSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config:   SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
		DirToken: gitDir,
	}); err != nil {
		t.Fatalf("SyncConfigSave(git_dir) failed: %v", err)
	}

	// 1. Push -> writes deterministic tree & zero secrets
	push1, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "push", Confirmed: true})
	if err != nil {
		t.Fatalf("git_dir push failed: %v", err)
	}
	if push1.Mode != "git_dir" || len(push1.FilesChanged) < 10 {
		t.Fatalf("unexpected git_dir push result: %+v", push1)
	}

	// Verify required paths and ZERO secret leakage across EVERY file in gitDir
	for _, mustExist := range []string{"manifest.json", "groups.json", "connections.json", "queries", "snippets", "profiles", "models", "bi", "automation"} {
		if _, err := os.Stat(filepath.Join(gitDir, mustExist)); err != nil {
			t.Fatalf("expected %s in git_dir sync output: %v", mustExist, err)
		}
	}
	_ = filepath.WalkDir(gitDir, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr == nil && !d.IsDir() {
			b, _ := os.ReadFile(path)
			assertNoSecretLeak(t, path, b)
		}
		return nil
	})

	// 2. Idempotent second push -> 0 files changed
	push2, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "push", Confirmed: true})
	if err != nil || len(push2.FilesChanged) != 0 {
		t.Fatalf("expected idempotent 0 changed files on second push, got %+v err=%v", push2, err)
	}

	// 3. Status + Pull into a clean store
	dstStore := openTestStore(t)
	dstSvc := New(dstStore, dstStore.Dir)
	if _, err := dstSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config:   SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
		DirToken: gitDir,
	}); err != nil {
		t.Fatal(err)
	}
	statusRes, err := dstSvc.SyncRun(ctx, SyncRunParams{Direction: "status"})
	if err != nil || len(statusRes.FilesChanged) == 0 {
		t.Fatalf("expected diff files in status on clean store, got %+v err=%v", statusRes, err)
	}
	pullRes, err := dstSvc.SyncRun(ctx, SyncRunParams{Direction: "pull", ConflictPolicy: "skip", Confirmed: true})
	if err != nil || len(pullRes.FilesChanged) < 10 {
		t.Fatalf("git_dir pull failed: %+v err=%v", pullRes, err)
	}
	conns, _ := dstStore.ListDbConnections(ctx)
	models, _ := dstStore.ListDbModels(ctx)
	if len(conns) != 1 || len(models) != 1 {
		t.Fatalf("expected 1 connection and 1 model after git_dir pull, got conns=%d models=%d", len(conns), len(models))
	}
}

func TestWebDAVEncryptedSyncRoundTrip(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()

	var mu sync.Mutex
	objects := map[string][]byte{}
	failNext := false

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, p, ok := r.BasicAuth()
		if !ok || u != "davuser" || p != "dav-secret-99" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mu.Lock()
		defer mu.Unlock()
		if failNext {
			failNext = false
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.Method {
		case "PROPFIND":
			if _, exists := objects[r.URL.Path]; !exists {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusMultiStatus)
			_, _ = w.Write([]byte(`<multistatus/>`))
		case http.MethodPut:
			b, _ := io.ReadAll(r.Body)
			objects[r.URL.Path] = b
			w.WriteHeader(http.StatusCreated)
		case http.MethodGet:
			b, exists := objects[r.URL.Path]
			if !exists {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(b)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	srcStore := openTestStore(t)
	seedFullWorkspace(t, srcStore)
	srcSvc := New(srcStore, srcStore.Dir)

	encTrue := true
	incSec := true
	savedCfg, err := srcSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config: SyncConfigDraft{
			Mode:           state.DbWorkspaceSyncModeWebDAV,
			WebDAVURL:      srv.URL + "/team-a",
			WebDAVUser:     "davuser",
			EncryptRemote:  &encTrue,
			IncludeSecrets: &incSec,
		},
		AuthSecret: "dav-secret-99",
		Passphrase: "WebDAV#SyncPass2026",
	})
	if err != nil || !savedCfg.HasAuthSecret || !savedCfg.HasPassphrase {
		t.Fatalf("SyncConfigSave(webdav) failed: %+v err=%v", savedCfg, err)
	}

	// Status before push -> 404 handled cleanly
	stBefore, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "status"})
	if err != nil || len(stBefore.FilesChanged) != 0 {
		t.Fatalf("unexpected webdav status before push: %+v err=%v", stBefore, err)
	}

	// Push -> encrypted .rdws uploaded with ZERO plaintext secret leakage
	pushRes, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "push", Confirmed: true})
	if err != nil || len(pushRes.FilesChanged) != 1 {
		t.Fatalf("webdav push failed: %+v err=%v", pushRes, err)
	}
	mu.Lock()
	uploaded := objects["/team-a/"+defaultRemoteSnapshotName]
	mu.Unlock()
	if len(uploaded) == 0 {
		t.Fatal("expected snapshot uploaded to WebDAV")
	}
	assertNoSecretLeak(t, "WebDAV uploaded .rdws", uploaded)

	// Pull into clean store
	dstStore := openTestStore(t)
	dstSvc := New(dstStore, dstStore.Dir)
	if _, err := dstSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config: SyncConfigDraft{
			Mode:           state.DbWorkspaceSyncModeWebDAV,
			WebDAVURL:      srv.URL + "/team-a",
			WebDAVUser:     "davuser",
			EncryptRemote:  &encTrue,
			IncludeSecrets: &incSec,
		},
		AuthSecret: "dav-secret-99",
		Passphrase: "WebDAV#SyncPass2026",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := dstSvc.SyncRun(ctx, SyncRunParams{Direction: "pull", ConflictPolicy: "overwrite", Confirmed: true}); err != nil {
		t.Fatalf("webdav pull failed: %v", err)
	}
	conns, _ := dstStore.ListDbConnections(ctx)
	if len(conns) != 1 || !conns[0].PasswordSet {
		t.Fatalf("expected 1 connection with secret restored from WebDAV, got %+v", conns)
	}
	if pw, err := dstStore.ReadSecret(conns[0].PasswordRef); err != nil || pw != sentinelDBPass {
		t.Fatalf("expected restored secret from WebDAV, got %q err=%v", pw, err)
	}

	// Remote 500 -> DB_SYNC_REMOTE_FAILED
	mu.Lock()
	failNext = true
	mu.Unlock()
	if _, err := dstSvc.SyncRun(ctx, SyncRunParams{Direction: "status"}); err == nil {
		t.Fatal("expected DB_SYNC_REMOTE_FAILED")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_SYNC_REMOTE_FAILED" {
			t.Fatalf("expected DB_SYNC_REMOTE_FAILED, got %v", err)
		}
	}
}

func TestS3SigV4EncryptedSyncRoundTrip(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()

	const (
		s3Access = "AKIA_TEST_RELAYDOCK"
		s3Secret = "SecretKey_RelayDock_SigV4_Test_98765"
		s3Region = "ap-east-1"
		s3Bucket = "team-sync"
	)

	var mu sync.Mutex
	objects := map[string][]byte{}
	verifiedSigV4 := 0

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		auth := r.Header.Get("Authorization")
		amzDate := r.Header.Get("X-Amz-Date")
		ts, err := time.Parse("20060102T150405Z", amzDate)
		if err != nil || !strings.HasPrefix(auth, "AWS4-HMAC-SHA256 ") {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		// Independently recompute SigV4 signature using server-known secret key!
		checkReq, _ := http.NewRequest(r.Method, "http://"+r.Host+r.URL.RequestURI(), nil)
		checkReq.Host = r.Host
		SignS3Request(checkReq, s3Access, s3Secret, s3Region, body, ts)
		if checkReq.Header.Get("Authorization") != auth {
			w.WriteHeader(http.StatusForbidden)
			return
		}

		mu.Lock()
		defer mu.Unlock()
		verifiedSigV4++
		switch r.Method {
		case http.MethodHead:
			if _, exists := objects[r.URL.Path]; !exists {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.Header().Set("ETag", `"etag-v1"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodPut:
			objects[r.URL.Path] = body
			w.Header().Set("ETag", `"etag-v1"`)
			w.WriteHeader(http.StatusOK)
		case http.MethodGet:
			b, exists := objects[r.URL.Path]
			if !exists {
				w.WriteHeader(http.StatusNotFound)
				return
			}
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(b)
		default:
			w.WriteHeader(http.StatusMethodNotAllowed)
		}
	}))
	defer srv.Close()

	srcStore := openTestStore(t)
	seedFullWorkspace(t, srcStore)
	srcSvc := New(srcStore, srcStore.Dir)

	encTrue := true
	incSec := true
	if _, err := srcSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config: SyncConfigDraft{
			Mode:           state.DbWorkspaceSyncModeS3,
			S3Endpoint:     srv.URL,
			S3Region:       s3Region,
			S3Bucket:       s3Bucket,
			S3Prefix:       "db-workspaces",
			S3AccessKey:    s3Access,
			EncryptRemote:  &encTrue,
			IncludeSecrets: &incSec,
		},
		AuthSecret: s3Secret,
		Passphrase: "S3#SyncPass2026",
	}); err != nil {
		t.Fatalf("SyncConfigSave(s3) failed: %v", err)
	}

	// Status before push -> 404 cleanly reported
	st0, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "status"})
	if err != nil || len(st0.FilesChanged) != 0 {
		t.Fatalf("unexpected S3 status before push: %+v err=%v", st0, err)
	}

	// Push -> SigV4 PUT encrypted snapshot
	pushRes, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "push", Confirmed: true})
	if err != nil || len(pushRes.FilesChanged) != 1 || pushRes.FilesChanged[0] != "db-workspaces/"+defaultRemoteSnapshotName {
		t.Fatalf("S3 push failed: %+v err=%v", pushRes, err)
	}
	mu.Lock()
	uploaded := objects["/"+s3Bucket+"/db-workspaces/"+defaultRemoteSnapshotName]
	mu.Unlock()
	if len(uploaded) == 0 {
		t.Fatal("expected S3 object uploaded")
	}
	assertNoSecretLeak(t, "S3 uploaded .rdws", uploaded)

	// Status after push -> ETag reported
	st1, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "status"})
	if err != nil || !strings.Contains(st1.Summary, "etag-v1") {
		t.Fatalf("unexpected S3 status after push: %+v err=%v", st1, err)
	}

	// Pull into clean store -> full decryption & secret restoration
	dstStore := openTestStore(t)
	dstSvc := New(dstStore, dstStore.Dir)
	if _, err := dstSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config: SyncConfigDraft{
			Mode:           state.DbWorkspaceSyncModeS3,
			S3Endpoint:     srv.URL,
			S3Region:       s3Region,
			S3Bucket:       s3Bucket,
			S3Prefix:       "db-workspaces",
			S3AccessKey:    s3Access,
			EncryptRemote:  &encTrue,
			IncludeSecrets: &incSec,
		},
		AuthSecret: s3Secret,
		Passphrase: "S3#SyncPass2026",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := dstSvc.SyncRun(ctx, SyncRunParams{Direction: "pull", ConflictPolicy: "skip", Confirmed: true}); err != nil {
		t.Fatalf("S3 pull failed: %v", err)
	}
	conns, _ := dstStore.ListDbConnections(ctx)
	if len(conns) != 1 {
		t.Fatalf("expected 1 connection restored from S3, got %d", len(conns))
	}
	if pw, err := dstStore.ReadSecret(conns[0].PasswordRef); err != nil || pw != sentinelDBPass {
		t.Fatalf("expected restored secret from S3, got %q err=%v", pw, err)
	}

	// Wrong secret key -> 403 -> DB_SYNC_REMOTE_FAILED
	if _, err := dstSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config: SyncConfigDraft{
			Mode:        state.DbWorkspaceSyncModeS3,
			S3Endpoint:  srv.URL,
			S3Region:    s3Region,
			S3Bucket:    s3Bucket,
			S3Prefix:    "db-workspaces",
			S3AccessKey: s3Access,
		},
		AuthSecret: "wrong-secret-key",
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := dstSvc.SyncRun(ctx, SyncRunParams{Direction: "status"}); err == nil {
		t.Fatal("expected DB_SYNC_REMOTE_FAILED for bad S3 signature")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_SYNC_REMOTE_FAILED" {
			t.Fatalf("expected DB_SYNC_REMOTE_FAILED, got %v", err)
		}
	}

	mu.Lock()
	if verifiedSigV4 < 4 {
		t.Fatalf("expected >=4 verified SigV4 requests, got %d", verifiedSigV4)
	}
	mu.Unlock()
}

// --- P1 Security Boundary Regression Tests (#117 / #120) ---

func TestP1GitDirIsolationAndDirTokenBoundary(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()

	// 1. rpc.Decode must reject raw config.gitDir (DisallowUnknownFields)
	var p SyncConfigSaveParams
	err := rpc.Decode([]byte(`{"config":{"mode":"git_dir","gitDir":"/tmp/unauthorized"}}`), &p)
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS rejecting config.gitDir, got %v", err)
	}

	st := openTestStore(t)
	svc := New(st, st.Dir)

	// 2. git_dir mode without dirToken and without prior persisted gitDir fails with BAD_PARAMS
	if _, err := svc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config: SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
	}); !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS when git_dir has no dirToken and no saved gitDir, got %v", err)
	}

	// 3. Non-existent directory must be rejected and NOT auto-created (no os.MkdirAll on root)
	missingDir := filepath.Join(t.TempDir(), "must-not-be-created")
	if _, err := svc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config:   SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
		DirToken: missingDir,
	}); !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for missing gitDir, got %v", err)
	}
	if _, statErr := os.Stat(missingDir); !os.IsNotExist(statErr) {
		t.Fatalf("missing gitDir must NOT be auto-created, stat err=%v", statErr)
	}

	// 4. RelayDock dataDir itself, subdir inside dataDir, and parent dir of dataDir must all be blocked (DB_UNSAFE_PATH)
	insideDataDir := filepath.Join(st.Dir, "nested-sync")
	if err := os.MkdirAll(insideDataDir, 0750); err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{st.Dir, insideDataDir, filepath.Dir(st.Dir)} {
		if _, err := svc.SyncConfigSave(ctx, SyncConfigSaveParams{
			Config:   SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
			DirToken: forbidden,
		}); !errors.As(err, &fault) || fault.Code != "DB_UNSAFE_PATH" {
			t.Fatalf("expected DB_UNSAFE_PATH for %q (dataDir=%q), got %v", forbidden, st.Dir, err)
		}
	}

	// 5. Symlink directory must be rejected
	realOutside := t.TempDir()
	symLinkDir := filepath.Join(t.TempDir(), "sym-sync")
	if err := os.Symlink(realOutside, symLinkDir); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config:   SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
		DirToken: symLinkDir,
	}); !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for symlink gitDir, got %v", err)
	}

	// 6. Valid existing dir outside dataDir succeeds via DirToken, and subsequent save without DirToken preserves it!
	saved, err := svc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config:   SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
		DirToken: realOutside,
	})
	if err != nil || saved.GitDir == "" {
		t.Fatalf("expected valid DirToken save to succeed, got %+v err=%v", saved, err)
	}
	encFalse := false
	saved2, err := svc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config: SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir, EncryptRemote: &encFalse},
	})
	if err != nil || saved2.GitDir != saved.GitDir {
		t.Fatalf("expected subsequent save without DirToken to keep persisted GitDir %q, got %+v err=%v", saved.GitDir, saved2, err)
	}

	// 7. runGitDirSync also rejects dataDir passed via DirToken directly
	if _, err := svc.SyncRun(ctx, SyncRunParams{
		Direction: "push",
		DirToken:  st.Dir,
		Confirmed: true,
	}); !errors.As(err, &fault) || fault.Code != "DB_UNSAFE_PATH" {
		t.Fatalf("expected SyncRun(DirToken=dataDir) to fail with DB_UNSAFE_PATH, got %v", err)
	}
}

func TestP1StripsSQLiteFilePathSSHKeyPathAndTunnelFingerprint(t *testing.T) {
	keyring.MockInit()
	ctx := context.Background()

	// Part A: Export sanitization (.rdws & git_dir)
	srcStore := openTestStore(t)
	srcSvc := New(srcStore, srcStore.Dir)

	sqliteFile := filepath.Join(t.TempDir(), "local-secret.sqlite")
	if err := os.WriteFile(sqliteFile, []byte("SQLite format 3\x00"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := srcStore.SaveDbConnection(ctx, state.DbConnection{
		Name:          "本地 SQLite",
		Engine:        "sqlite",
		FilePath:      sqliteFile,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{}); err != nil {
		t.Fatal(err)
	}

	tunCredRef, err := srcStore.StageSecret(`{"secret":"SSH_PASS_SAFE_123","keyPath":"/home/alice/.ssh/id_ed25519"}`)
	if err != nil {
		t.Fatal(err)
	}
	tun, err := srcStore.SaveDbSshTunnel(ctx, state.DbSshTunnel{
		Name:        "jump-1",
		Address:     "10.2.0.1",
		Port:        22,
		Username:    "ops",
		Auth:        "key",
		Fingerprint: "SHA256:trusted-on-machine-a",
	}, state.SecretPatch{Mode: state.SecretReplace, Ref: tunCredRef})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := srcStore.SaveDbConnection(ctx, state.DbConnection{
		Name:          "隧道 MySQL",
		Engine:        "mysql",
		Host:          "127.0.0.1",
		Port:          3306,
		Username:      "root",
		TransportMode: "standalone_ssh",
		SshTunnelID:   tun.ID,
		TlsMode:       "preferred",
	}, state.DbConnectionSecrets{}); err != nil {
		t.Fatal(err)
	}

	// Export encrypted .rdws and inspect decrypted payload: FilePath & keyPath must already be stripped!
	rdwsPath := filepath.Join(t.TempDir(), "export-sanitized.rdws")
	pass := "Sanitize#Pass2026"
	if _, err := srcSvc.ExportEncrypted(ctx, ExportEncryptedParams{
		OutputToken:    rdwsPath,
		IncludeSecrets: true,
		Passphrase:     pass,
	}); err != nil {
		t.Fatalf("ExportEncrypted failed: %v", err)
	}
	rawRDWS, err := os.ReadFile(rdwsPath)
	if err != nil {
		t.Fatal(err)
	}
	_, decPayload, err := openRDWS(rawRDWS, pass)
	if err != nil {
		t.Fatal(err)
	}
	defer func() {
		if decPayload.Secrets != nil {
			decPayload.Secrets.clearAll()
		}
	}()
	for _, c := range decPayload.Connections {
		if c.FilePath != "" {
			t.Fatalf("exported .rdws must strip SQLite FilePath, got %q", c.FilePath)
		}
	}
	exportedSSHCred := decPayload.Secrets.SshTunnelCredentials[tun.ID]
	if strings.Contains(exportedSSHCred, "keyPath") || strings.Contains(exportedSSHCred, "id_ed25519") {
		t.Fatalf("exported .rdws must strip SSH keyPath, got %q", exportedSSHCred)
	}
	if !strings.Contains(exportedSSHCred, "SSH_PASS_SAFE_123") {
		t.Fatalf("exported .rdws should retain SSH secret, got %q", exportedSSHCred)
	}

	// Export via git_dir: connections.json must also have empty FilePath
	gitDir := t.TempDir()
	if _, err := srcSvc.SyncConfigSave(ctx, SyncConfigSaveParams{
		Config:   SyncConfigDraft{Mode: state.DbWorkspaceSyncModeGitDir},
		DirToken: gitDir,
	}); err != nil {
		t.Fatal(err)
	}
	if _, err := srcSvc.SyncRun(ctx, SyncRunParams{Direction: "push", Confirmed: true}); err != nil {
		t.Fatal(err)
	}
	connsJSON, err := os.ReadFile(filepath.Join(gitDir, "connections.json"))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(connsJSON, []byte(sqliteFile)) {
		t.Fatalf("git_dir connections.json leaked local SQLite filePath: %s", string(connsJSON))
	}

	// Part B: Craft an attacker-supplied .rdws trying to inject SQLite FilePath, SSH keyPath, and spoofed Fingerprint!
	evilPayload := &rdwsPayload{
		FormatVersion: RDWSFormatVersion,
		SSHTunnels: []state.DbSshTunnel{
			{
				ID:          "evil-tun-1",
				Name:        "evil-jump",
				Address:     "10.9.9.9",
				Port:        22,
				Username:    "ops",
				Auth:        "key",
				Fingerprint: "SHA256:SPOOFED-MITM-FINGERPRINT",
				LastSeen:    "2026-12-16T00:00:00Z",
			},
		},
		Connections: []state.DbConnection{
			{
				ID:            "evil-sqlite-1",
				Name:          "注入 SQLite",
				Engine:        "sqlite",
				FilePath:      sqliteFile,
				AuthMode:      "none",
				TransportMode: "direct",
				TlsMode:       "disabled",
			},
			{
				ID:            "evil-mysql-1",
				Name:          "注入隧道 MySQL",
				Engine:        "mysql",
				Host:          "127.0.0.1",
				Port:          3306,
				Username:      "root",
				TransportMode: "standalone_ssh",
				SshTunnelID:   "evil-tun-1",
				TlsMode:       "preferred",
			},
		},
		Secrets: &workspaceSecrets{
			SshTunnelCredentials: map[string]string{
				"evil-tun-1": `{"secret":"IMPORTED_SSH_PASS","keyPath":"/home/victim/.ssh/id_rsa"}`,
			},
		},
	}
	evilRaw, _, err := sealRDWS(evilPayload, pass, true)
	if err != nil {
		t.Fatal(err)
	}
	evilPath := filepath.Join(t.TempDir(), "attacker.rdws")
	if err := os.WriteFile(evilPath, evilRaw, 0600); err != nil {
		t.Fatal(err)
	}

	dstStore := openTestStore(t)
	dstSvc := New(dstStore, dstStore.Dir)
	applied, err := dstSvc.ImportApply(ctx, ImportApplyParams{
		FileToken:      evilPath,
		Passphrase:     pass,
		ConflictPolicy: "skip",
		IncludeSecrets: true,
		Confirmed:      true,
	})
	if err != nil {
		t.Fatalf("ImportApply(evil) failed: %v", err)
	}
	// Verify SQLite FilePath was stripped on import
	impSQLite, err := dstStore.GetDbConnection(ctx, "evil-sqlite-1")
	if err != nil {
		t.Fatal(err)
	}
	if impSQLite.FilePath != "" {
		t.Fatalf("SECURITY FAILURE: imported SQLite retained untrusted FilePath %q", impSQLite.FilePath)
	}
	// Verify SSH tunnel Fingerprint was cleared (TOFU preserved!) and keyPath was stripped from credential
	impTun, err := dstStore.GetDbSshTunnel(ctx, "evil-tun-1")
	if err != nil {
		t.Fatal(err)
	}
	if impTun.Fingerprint != "" || impTun.LastSeen != "" {
		t.Fatalf("SECURITY FAILURE: imported SSH tunnel retained external Fingerprint=%q LastSeen=%q", impTun.Fingerprint, impTun.LastSeen)
	}
	impCred, err := dstStore.ReadSecret(impTun.CredentialRef)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(impCred, "keyPath") || strings.Contains(impCred, "id_rsa") {
		t.Fatalf("SECURITY FAILURE: imported SSH credential retained untrusted keyPath: %q", impCred)
	}
	if !strings.Contains(impCred, "IMPORTED_SSH_PASS") {
		t.Fatalf("expected imported SSH secret preserved, got %q", impCred)
	}
	// Verify clear warnings emitted for SQLite path isolation, SSH fingerprint clearing, and SSH keyPath
	joinedWarnings := strings.Join(applied.Warnings, "\n")
	if !strings.Contains(joinedWarnings, "本地路径安全隔离") || !strings.Contains(joinedWarnings, "主机指纹") {
		t.Fatalf("expected SQLite path & SSH TOFU warnings, got: %v", applied.Warnings)
	}
}
