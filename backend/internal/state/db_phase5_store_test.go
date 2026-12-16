package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/zalando/go-keyring"
)

func TestDbWorkspaceSyncDefaultsAndModesValidation(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	// Verify mode helper.
	for _, m := range []string{
		DbWorkspaceSyncModeDisabled,
		DbWorkspaceSyncModeGitDir,
		DbWorkspaceSyncModeWebDAV,
		DbWorkspaceSyncModeS3,
	} {
		if !ValidDbWorkspaceSyncMode(m) {
			t.Fatalf("ValidDbWorkspaceSyncMode(%q) = false", m)
		}
	}
	for _, bad := range []string{"", "git", "ftp", "gcs", "S3", "webdav "} {
		if ValidDbWorkspaceSyncMode(bad) {
			t.Fatalf("ValidDbWorkspaceSyncMode(%q) = true", bad)
		}
	}

	// Unconfigured store returns safe defaults without touching preferences.
	def, err := s.GetDbWorkspaceSyncConfig(ctx)
	if err != nil {
		t.Fatalf("GetDbWorkspaceSyncConfig default failed: %v", err)
	}
	if def.Mode != DbWorkspaceSyncModeDisabled || !def.EncryptRemote || def.IncludeSecrets ||
		def.HasAuthSecret || def.HasPassphrase || def.AuthSecretRef != "" || def.PassphraseRef != "" {
		t.Fatalf("unexpected default sync config: %+v", def)
	}
	defWire, err := json.Marshal(def)
	if err != nil {
		t.Fatal(err)
	}
	var defMap map[string]any
	if err := json.Unmarshal(defWire, &defMap); err != nil {
		t.Fatal(err)
	}
	if defMap["mode"] != "disabled" || defMap["encryptRemote"] != true || defMap["includeSecrets"] != false ||
		defMap["hasAuthSecret"] != false || defMap["hasPassphrase"] != false {
		t.Fatalf("unexpected default wire JSON: %s", string(defWire))
	}
	for _, omitted := range []string{
		"gitDir", "webdavUrl", "webdavUser", "s3Endpoint", "s3Region", "s3Bucket",
		"s3Prefix", "s3AccessKey", "lastSyncedAt", "lastStatus", "authSecretRef", "passphraseRef",
	} {
		if _, present := defMap[omitted]; present {
			t.Fatalf("expected %q to be omitted from default JSON: %s", omitted, string(defWire))
		}
	}

	// 1) git_dir mode (normalized case + trimmed whitespace).
	gitCfg, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:           "  GIT_DIR  ",
		GitDir:         "  /srv/team/relaydock-workspace  ",
		EncryptRemote:  true,
		IncludeSecrets: false,
	}, SecretPatch{}, SecretPatch{})
	if err != nil {
		t.Fatalf("save git_dir mode failed: %v", err)
	}
	if gitCfg.Mode != DbWorkspaceSyncModeGitDir || gitCfg.GitDir != "/srv/team/relaydock-workspace" || !gitCfg.EncryptRemote {
		t.Fatalf("unexpected git_dir config: %+v", gitCfg)
	}

	// 2) webdav mode (supports scheme normalization & email in path without triggering userinfo guard).
	davCfg, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:           DbWorkspaceSyncModeWebDAV,
		WebDAVURL:      "dav.example.invalid/remote.php/dav/files/alice@example.invalid/RelayDock",
		WebDAVUser:     "alice@example.invalid",
		EncryptRemote:  true,
		IncludeSecrets: true,
	}, SecretPatch{}, SecretPatch{})
	if err != nil {
		t.Fatalf("save webdav mode failed: %v", err)
	}
	if davCfg.Mode != DbWorkspaceSyncModeWebDAV ||
		davCfg.WebDAVURL != "https://dav.example.invalid/remote.php/dav/files/alice@example.invalid/RelayDock" ||
		davCfg.WebDAVUser != "alice@example.invalid" || !davCfg.EncryptRemote || !davCfg.IncludeSecrets {
		t.Fatalf("unexpected webdav config: %+v", davCfg)
	}

	// 3) s3 mode (endpoint + bucket + region + prefix + accessKey; also verify camelCase JSON wire shape).
	s3Cfg, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:           DbWorkspaceSyncModeS3,
		S3Endpoint:     "http://127.0.0.1:9000",
		S3Region:       "us-east-1",
		S3Bucket:       "relaydock-team",
		S3Prefix:       "workspaces/prod/",
		S3AccessKey:    "SYNTHETIC-S3-ACCESS-KEY-01",
		EncryptRemote:  true,
		IncludeSecrets: false,
	}, SecretPatch{}, SecretPatch{})
	if err != nil {
		t.Fatalf("save s3 mode failed: %v", err)
	}
	if s3Cfg.Mode != DbWorkspaceSyncModeS3 || s3Cfg.S3Endpoint != "http://127.0.0.1:9000" ||
		s3Cfg.S3Region != "us-east-1" || s3Cfg.S3Bucket != "relaydock-team" ||
		s3Cfg.S3Prefix != "workspaces/prod/" || s3Cfg.S3AccessKey != "SYNTHETIC-S3-ACCESS-KEY-01" {
		t.Fatalf("unexpected s3 config: %+v", s3Cfg)
	}
	s3Wire, err := json.Marshal(s3Cfg)
	if err != nil {
		t.Fatal(err)
	}
	var s3Map map[string]any
	if err := json.Unmarshal(s3Wire, &s3Map); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"mode", "s3Endpoint", "s3Region", "s3Bucket", "s3Prefix", "s3AccessKey",
		"encryptRemote", "includeSecrets", "hasAuthSecret", "hasPassphrase",
	} {
		if _, ok := s3Map[key]; !ok {
			t.Fatalf("missing camelCase JSON key %q in %s", key, string(s3Wire))
		}
	}

	// s3 mode with region + bucket (empty custom endpoint for AWS default) and IPv6 loopback endpoint both allowed.
	if _, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:          DbWorkspaceSyncModeS3,
		S3Region:      "ap-southeast-1",
		S3Bucket:      "aws-team-bucket",
		EncryptRemote: true,
	}, SecretPatch{}, SecretPatch{}); err != nil {
		t.Fatalf("save s3 region-only mode failed: %v", err)
	}
	if _, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:          DbWorkspaceSyncModeS3,
		S3Endpoint:    "http://[::1]:9000",
		S3Bucket:      "local-v6-bucket",
		EncryptRemote: false,
	}, SecretPatch{}, SecretPatch{}); err != nil {
		t.Fatalf("save s3 IPv6 endpoint mode failed: %v", err)
	}

	// 4) disabled mode allows empty target fields and persists encryptRemote=false faithfully.
	disCfg, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:          DbWorkspaceSyncModeDisabled,
		EncryptRemote: false,
	}, SecretPatch{}, SecretPatch{})
	if err != nil {
		t.Fatalf("save disabled mode failed: %v", err)
	}
	if disCfg.Mode != DbWorkspaceSyncModeDisabled || disCfg.EncryptRemote {
		t.Fatalf("unexpected disabled config: %+v", disCfg)
	}

	// Invalid modes and missing mode-specific required fields must return BAD_PARAMS.
	invalidConfigs := []DbWorkspaceSyncConfig{
		{Mode: ""},
		{Mode: "dropbox"},
		{Mode: DbWorkspaceSyncModeGitDir, GitDir: ""},
		{Mode: DbWorkspaceSyncModeGitDir, GitDir: "   "},
		{Mode: DbWorkspaceSyncModeGitDir, GitDir: "/tmp/bad\x00dir"},
		{Mode: DbWorkspaceSyncModeGitDir, GitDir: "https://alice:syntheticPass@github.invalid/org/repo.git"},
		{Mode: DbWorkspaceSyncModeWebDAV, WebDAVURL: ""},
		{Mode: DbWorkspaceSyncModeS3, S3Endpoint: "https://s3.example.invalid", S3Bucket: ""},
		{Mode: DbWorkspaceSyncModeS3, S3Bucket: "only-bucket-no-endpoint-or-region"},
		{Mode: DbWorkspaceSyncModeS3, S3Endpoint: "https://s3.example.invalid", S3Bucket: "bad/bucket"},
		{Mode: DbWorkspaceSyncModeS3, S3Endpoint: "https://s3.example.invalid", S3Bucket: "bucket", S3Region: "us east"},
		{Mode: DbWorkspaceSyncModeS3, S3Endpoint: "https://s3.example.invalid", S3Bucket: "bucket", S3Prefix: "prefix?token=1"},
		{Mode: DbWorkspaceSyncModeS3, S3Endpoint: "https://s3.example.invalid", S3Bucket: "bucket", S3AccessKey: "bad key with space"},
	}
	for i, bad := range invalidConfigs {
		_, err := s.SaveDbWorkspaceSyncConfig(ctx, bad, SecretPatch{}, SecretPatch{})
		if err == nil {
			t.Fatalf("invalid config case %d (%+v) was not rejected", i, bad)
		}
		assertFault(t, err, "BAD_PARAMS")
	}

	// Regular settings.save / settings.get must not clobber db.workspace.sync.v1.
	settingsCfg := call[Settings](t, s, "settings.get", nil)
	settingsCfg.Theme = "light"
	call[Settings](t, s, "settings.save", settingsInput{Settings: settingsCfg})
	afterSettings, err := s.GetDbWorkspaceSyncConfig(ctx)
	if err != nil || afterSettings.Mode != DbWorkspaceSyncModeDisabled || afterSettings.EncryptRemote {
		t.Fatalf("settings.save clobbered workspace sync config: %+v err=%v", afterSettings, err)
	}
}

func TestDbWorkspaceSyncRejectsEmbeddedURLCredentials(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	forbiddenURLs := []string{
		"https://alice:syntheticPass@dav.example.invalid/files",
		"http://alice:syntheticPass@127.0.0.1:8080/dav",
		"https://alice@dav.example.invalid/files",
		"https://:syntheticPass@dav.example.invalid/files",
		"alice:syntheticPass@dav.example.invalid/files",
		"https://user%3AsyntheticPass@dav.example.invalid/files",
		"https://dav.example.invalid/files?token=synthetic-token",
		"https://dav.example.invalid/files?password=synthetic-pass",
		"https://dav.example.invalid/files?",
		"https://dav.example.invalid/files#secret=1",
		"https://dav.example.invalid/files;password=synthetic-pass",
		"ftp://dav.example.invalid/files",
		"file:///etc/passwd",
		"https://dav.example.invalid:99999/files",
		"https://dav.example.invalid/files\\evil",
		"https://dav.example.invalid/files\nX-Inject: 1",
		"https:///missing-host",
	}

	for i, badURL := range forbiddenURLs {
		// Reject on webdavUrl in webdav mode.
		_, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
			Mode:      DbWorkspaceSyncModeWebDAV,
			WebDAVURL: badURL,
		}, SecretPatch{}, SecretPatch{})
		if err == nil {
			t.Fatalf("webdavUrl case %d (%q) was NOT rejected", i, badURL)
		}
		assertFault(t, err, "BAD_PARAMS")

		// Reject on s3Endpoint in s3 mode.
		_, err = s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
			Mode:       DbWorkspaceSyncModeS3,
			S3Endpoint: badURL,
			S3Bucket:   "team-bucket",
		}, SecretPatch{}, SecretPatch{})
		if err == nil {
			t.Fatalf("s3Endpoint case %d (%q) was NOT rejected", i, badURL)
		}
		assertFault(t, err, "BAD_PARAMS")

		// Reject even in disabled mode so no credentialed URL can sneak into preferences.
		_, err = s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
			Mode:      DbWorkspaceSyncModeDisabled,
			WebDAVURL: badURL,
		}, SecretPatch{}, SecretPatch{})
		if err == nil {
			t.Fatalf("disabled-mode webdavUrl case %d (%q) was NOT rejected", i, badURL)
		}
		assertFault(t, err, "BAD_PARAMS")

		_, err = s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
			Mode:       DbWorkspaceSyncModeDisabled,
			S3Endpoint: badURL,
		}, SecretPatch{}, SecretPatch{})
		if err == nil {
			t.Fatalf("disabled-mode s3Endpoint case %d (%q) was NOT rejected", i, badURL)
		}
		assertFault(t, err, "BAD_PARAMS")
	}
}

func TestDbWorkspaceSyncDualSecretsGCProtectionAndStatusUpdate(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	authSecret1 := "SYNTHETIC-WEBDAV-AUTH-SECRET-11a1"
	passphrase1 := "SYNTHETIC-SYNC-PASSPHRASE-22b2"

	authRef1, err := s.StageSecret(authSecret1)
	if err != nil {
		t.Fatal(err)
	}
	passRef1, err := s.StageSecret(passphrase1)
	if err != nil {
		t.Fatal(err)
	}

	// Duplicate ref across both slots must fail cleanly with BAD_PARAMS.
	_, err = s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:      DbWorkspaceSyncModeWebDAV,
		WebDAVURL: "https://dav.example.invalid/sync",
	}, SecretPatch{Mode: SecretReplace, Ref: authRef1}, SecretPatch{Mode: SecretReplace, Ref: authRef1})
	assertFault(t, err, "BAD_PARAMS")

	saved, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:           DbWorkspaceSyncModeWebDAV,
		WebDAVURL:      "https://dav.example.invalid/sync",
		WebDAVUser:     "sync-bot",
		EncryptRemote:  true,
		IncludeSecrets: true,
	}, SecretPatch{Mode: SecretReplace, Ref: authRef1}, SecretPatch{Mode: SecretReplace, Ref: passRef1})
	if err != nil {
		t.Fatalf("SaveDbWorkspaceSyncConfig with dual secrets failed: %v", err)
	}
	if !saved.HasAuthSecret || !saved.HasPassphrase || saved.AuthSecretRef != authRef1 || saved.PassphraseRef != passRef1 {
		t.Fatalf("unexpected saved dual-secret config: %+v", saved)
	}

	// Verify both slots are registered in secret_refs under (db_workspace_sync, default, auth_secret|passphrase).
	for slot, wantRef := range map[string]string{
		SecretSlotWorkspaceAuth:       authRef1,
		SecretSlotWorkspacePassphrase: passRef1,
	} {
		var gotRef string
		err := s.DB.QueryRowContext(ctx,
			`SELECT ref FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
			SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, slot).Scan(&gotRef)
		if err != nil || gotRef != wantRef {
			t.Fatalf("secret_refs[%s] mismatch: got=%q want=%q err=%v", slot, gotRef, wantRef, err)
		}
	}

	// Verify RPC JSON omits internal refs and never leaks plaintext secrets; SQLite files hold zero plaintext.
	wire, err := json.Marshal(saved)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{authSecret1, passphrase1, authRef1, passRef1, "authSecretRef", "passphraseRef"} {
		if bytes.Contains(wire, []byte(forbidden)) {
			t.Fatalf("sensitive value or internal ref %q leaked into RPC JSON: %s", forbidden, string(wire))
		}
	}
	assertNoSecrets(t, s, authSecret1, passphrase1)

	// Verify preferences[db.workspace.sync.v1] holds only opaque refs, no plaintext.
	var prefRaw string
	if err := s.DB.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, dbWorkspaceSyncPreferenceKey).Scan(&prefRaw); err != nil {
		t.Fatalf("preferences[%s] missing: %v", dbWorkspaceSyncPreferenceKey, err)
	}
	if strings.Contains(prefRaw, authSecret1) || strings.Contains(prefRaw, passphrase1) {
		t.Fatalf("plaintext secret leaked into preferences JSON")
	}
	if !strings.Contains(prefRaw, authRef1) || !strings.Contains(prefRaw, passRef1) {
		t.Fatalf("expected opaque refs in preferences JSON: %s", prefRaw)
	}

	// CRITICAL GC SAFETY TEST: discard staged grace window, force both active refs into vault_gc,
	// and run CollectSecrets -> NEITHER active secret may be deleted because secret_refs protects them!
	s.DiscardStagedSecret(authRef1)
	s.DiscardStagedSecret(passRef1)
	for _, ref := range []string{authRef1, passRef1} {
		if _, err := s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, ref); err != nil {
			t.Fatal(err)
		}
	}
	s.CollectSecrets(ctx)
	if got, err := s.ReadSecret(authRef1); err != nil || got != authSecret1 {
		t.Fatalf("CollectSecrets mistakenly deleted active auth_secret: got=%q err=%v", got, err)
	}
	if got, err := s.ReadSecret(passRef1); err != nil || got != passphrase1 {
		t.Fatalf("CollectSecrets mistakenly deleted active passphrase: got=%q err=%v", got, err)
	}

	// Status update MUST preserve all config fields and both secret refs & secret_refs rows.
	updatedStatus, err := s.UpdateDbWorkspaceSyncStatus(ctx, "2026-12-16T05:10:00Z", "succeeded")
	if err != nil {
		t.Fatalf("UpdateDbWorkspaceSyncStatus failed: %v", err)
	}
	if updatedStatus.LastSyncedAt != "2026-12-16T05:10:00Z" || updatedStatus.LastStatus != "succeeded" ||
		updatedStatus.Mode != DbWorkspaceSyncModeWebDAV || updatedStatus.WebDAVURL != "https://dav.example.invalid/sync" ||
		!updatedStatus.HasAuthSecret || !updatedStatus.HasPassphrase ||
		updatedStatus.AuthSecretRef != authRef1 || updatedStatus.PassphraseRef != passRef1 {
		t.Fatalf("UpdateDbWorkspaceSyncStatus altered config or secret refs: %+v", updatedStatus)
	}
	// Updating only lastStatus preserves prior lastSyncedAt.
	updatedStatus2, err := s.UpdateDbWorkspaceSyncStatus(ctx, "", "warning: 1 conflict skipped")
	if err != nil {
		t.Fatalf("UpdateDbWorkspaceSyncStatus partial update failed: %v", err)
	}
	if updatedStatus2.LastSyncedAt != "2026-12-16T05:10:00Z" || updatedStatus2.LastStatus != "warning: 1 conflict skipped" ||
		updatedStatus2.AuthSecretRef != authRef1 || updatedStatus2.PassphraseRef != passRef1 {
		t.Fatalf("partial UpdateDbWorkspaceSyncStatus mismatch: %+v", updatedStatus2)
	}
	// Invalid status text rejected.
	_, err = s.UpdateDbWorkspaceSyncStatus(ctx, "2026-12-16\x00", "ok")
	assertFault(t, err, "BAD_PARAMS")
	_, err = s.UpdateDbWorkspaceSyncStatus(ctx, "2026-12-16T05:10:00Z", strings.Repeat("x", 600))
	assertFault(t, err, "BAD_PARAMS")

	// Restart persistence: close and reopen store (which runs startup collectSecrets).
	dir := s.Dir
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = reopen(t, dir, vault)
	reloaded, err := s.GetDbWorkspaceSyncConfig(ctx)
	if err != nil {
		t.Fatalf("GetDbWorkspaceSyncConfig after reopen failed: %v", err)
	}
	if reloaded.Mode != DbWorkspaceSyncModeWebDAV || !reloaded.HasAuthSecret || !reloaded.HasPassphrase ||
		reloaded.AuthSecretRef != authRef1 || reloaded.PassphraseRef != passRef1 ||
		reloaded.LastSyncedAt != "2026-12-16T05:10:00Z" || reloaded.LastStatus != "warning: 1 conflict skipped" {
		t.Fatalf("config or secrets lost across reopen: %+v", reloaded)
	}
	if got, err := s.ReadSecret(reloaded.AuthSecretRef); err != nil || got != authSecret1 {
		t.Fatalf("auth_secret unreadable after reopen: got=%q err=%v", got, err)
	}
	if got, err := s.ReadSecret(reloaded.PassphraseRef); err != nil || got != passphrase1 {
		t.Fatalf("passphrase unreadable after reopen: got=%q err=%v", got, err)
	}

	// Forged refs on SaveDbWorkspaceSyncConfig with SecretKeep must be ignored, and prior status preserved when empty.
	forged := reloaded
	forged.WebDAVUser = "sync-bot-v2"
	forged.LastSyncedAt = ""
	forged.LastStatus = ""
	forged.AuthSecretRef = "00000000000000000000000000000000"
	forged.PassphraseRef = "ffffffffffffffffffffffffffffffff"
	kept, err := s.SaveDbWorkspaceSyncConfig(ctx, forged, SecretPatch{Mode: SecretKeep}, SecretPatch{Mode: SecretKeep})
	if err != nil {
		t.Fatalf("SaveDbWorkspaceSyncConfig SecretKeep failed: %v", err)
	}
	if kept.WebDAVUser != "sync-bot-v2" || kept.AuthSecretRef != authRef1 || kept.PassphraseRef != passRef1 ||
		!kept.HasAuthSecret || !kept.HasPassphrase ||
		kept.LastSyncedAt != "2026-12-16T05:10:00Z" || kept.LastStatus != "warning: 1 conflict skipped" {
		t.Fatalf("SecretKeep failed to preserve refs or status: %+v", kept)
	}

	// Transactional rollback check: valid authPatch + invalid passPatch must roll back atomically without
	// losing authRef1 or passRef1.
	authSecretRoll := "SYNTHETIC-ROLLBACK-AUTH-33c3"
	authRefRoll, err := s.StageSecret(authSecretRoll)
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.SaveDbWorkspaceSyncConfig(ctx, kept,
		SecretPatch{Mode: SecretReplace, Ref: authRefRoll},
		SecretPatch{Mode: SecretReplace, Ref: "not-a-valid-hex-ref"},
	)
	assertFault(t, err, "BAD_PARAMS")
	afterRollback, err := s.GetDbWorkspaceSyncConfig(ctx)
	if err != nil || afterRollback.AuthSecretRef != authRef1 || afterRollback.PassphraseRef != passRef1 ||
		!afterRollback.HasAuthSecret || !afterRollback.HasPassphrase {
		t.Fatalf("rollback corrupted stored refs: %+v err=%v", afterRollback, err)
	}
	// Re-using existing slot's ref in the other slot must fail cleanly.
	_, err = s.SaveDbWorkspaceSyncConfig(ctx, kept,
		SecretPatch{Mode: SecretReplace, Ref: passRef1},
		SecretPatch{Mode: SecretKeep},
	)
	assertFault(t, err, "BAD_PARAMS")
	s.DiscardStagedSecret(authRefRoll)
	s.CollectSecrets(ctx)
	if _, err := vault.Get(s.service, authRefRoll); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("discarded uncommitted authRefRoll was not GC'd: %v", err)
	}

	// Replace auth_secret only (keep passphrase) -> old authRef1 is GC'd immediately, passRef1 survives.
	authSecret2 := "SYNTHETIC-S3-SECRET-KEY-44d4"
	authRef2, err := s.StageSecret(authSecret2)
	if err != nil {
		t.Fatal(err)
	}
	replacedAuth, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:          DbWorkspaceSyncModeS3,
		S3Endpoint:    "https://minio.example.invalid:9000",
		S3Region:      "us-east-1",
		S3Bucket:      "relaydock-sync",
		S3AccessKey:   "SYNTHETIC-ACCESS-KEY-2",
		EncryptRemote: true,
	}, SecretPatch{Mode: SecretReplace, Ref: authRef2}, SecretPatch{Mode: SecretKeep})
	if err != nil {
		t.Fatalf("replace auth_secret failed: %v", err)
	}
	if !replacedAuth.HasAuthSecret || !replacedAuth.HasPassphrase ||
		replacedAuth.AuthSecretRef != authRef2 || replacedAuth.PassphraseRef != passRef1 {
		t.Fatalf("unexpected replacedAuth config: %+v", replacedAuth)
	}
	if _, err := vault.Get(s.service, authRef1); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("old authRef1 was not reclaimed by GC: %v", err)
	}
	if got, err := s.ReadSecret(authRef2); err != nil || got != authSecret2 {
		t.Fatalf("new authRef2 unreadable: got=%q err=%v", got, err)
	}
	if got, err := s.ReadSecret(passRef1); err != nil || got != passphrase1 {
		t.Fatalf("kept passRef1 unreadable: got=%q err=%v", got, err)
	}

	// Clear both secrets -> both removed from secret_refs and reclaimed from vault via GC.
	cleared, err := s.SaveDbWorkspaceSyncConfig(ctx, replacedAuth,
		SecretPatch{Mode: SecretClear},
		SecretPatch{Mode: SecretClear},
	)
	if err != nil {
		t.Fatalf("clear dual secrets failed: %v", err)
	}
	if cleared.HasAuthSecret || cleared.HasPassphrase || cleared.AuthSecretRef != "" || cleared.PassphraseRef != "" {
		t.Fatalf("expected cleared secrets, got: %+v", cleared)
	}
	if _, err := vault.Get(s.service, authRef2); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("cleared authRef2 survived GC: %v", err)
	}
	if _, err := vault.Get(s.service, passRef1); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("cleared passRef1 survived GC: %v", err)
	}
	if countRows(t, s.DB, "secret_refs") != 0 {
		t.Fatalf("expected 0 secret_refs rows after clearing both slots, got %d", countRows(t, s.DB, "secret_refs"))
	}

	// Session-only secrets work in-memory, never touch disk, and are cleared on SecretClear.
	sessAuthVal := "SYNTHETIC-SESSION-AUTH-55e5"
	sessPassVal := "SYNTHETIC-SESSION-PASS-66f6"
	sessAuthRef := s.StoreSessionSecret(SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, SecretSlotWorkspaceAuth, sessAuthVal)
	sessPassRef := s.StoreSessionSecret(SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, SecretSlotWorkspacePassphrase, sessPassVal)
	sessCfg, err := s.SaveDbWorkspaceSyncConfig(ctx, cleared,
		SecretPatch{Mode: SecretReplace, Ref: sessAuthRef},
		SecretPatch{Mode: SecretReplace, Ref: sessPassRef},
	)
	if err != nil || !sessCfg.HasAuthSecret || !sessCfg.HasPassphrase {
		t.Fatalf("session secrets save failed: %+v err=%v", sessCfg, err)
	}
	assertNoSecrets(t, s, sessAuthVal, sessPassVal)
	if got, err := s.ReadSecret(sessCfg.AuthSecretRef); err != nil || got != sessAuthVal {
		t.Fatalf("session auth secret unreadable: %q %v", got, err)
	}
	if got, err := s.ReadSecret(sessCfg.PassphraseRef); err != nil || got != sessPassVal {
		t.Fatalf("session passphrase unreadable: %q %v", got, err)
	}
	if _, err := s.SaveDbWorkspaceSyncConfig(ctx, sessCfg, SecretPatch{Mode: SecretClear}, SecretPatch{Mode: SecretClear}); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.ReadSessionSecret(sessAuthRef); ok {
		t.Fatal("session auth secret was not cleared")
	}
	if _, ok := s.ReadSessionSecret(sessPassRef); ok {
		t.Fatal("session passphrase was not cleared")
	}
}

func TestDbWorkspaceSyncStatusOnFreshStoreAndConcurrency(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	// UpdateDbWorkspaceSyncStatus on an unconfigured store initializes safe defaults cleanly.
	initStatus, err := s.UpdateDbWorkspaceSyncStatus(ctx, "2026-12-16T05:15:00Z", "idle")
	if err != nil {
		t.Fatalf("UpdateDbWorkspaceSyncStatus on fresh store failed: %v", err)
	}
	if initStatus.Mode != DbWorkspaceSyncModeDisabled || !initStatus.EncryptRemote ||
		initStatus.LastSyncedAt != "2026-12-16T05:15:00Z" || initStatus.LastStatus != "idle" {
		t.Fatalf("unexpected fresh status result: %+v", initStatus)
	}

	// Bind both secrets and exercise concurrent read/save/status/GC calls under -race.
	authRef, err := s.StageSecret("SYNTHETIC-CONCURRENT-AUTH-77a7")
	if err != nil {
		t.Fatal(err)
	}
	passRef, err := s.StageSecret("SYNTHETIC-CONCURRENT-PASS-88b8")
	if err != nil {
		t.Fatal(err)
	}
	baseCfg, err := s.SaveDbWorkspaceSyncConfig(ctx, DbWorkspaceSyncConfig{
		Mode:          DbWorkspaceSyncModeGitDir,
		GitDir:        "/srv/concurrent/sync",
		EncryptRemote: true,
	}, SecretPatch{Mode: SecretReplace, Ref: authRef}, SecretPatch{Mode: SecretReplace, Ref: passRef})
	if err != nil {
		t.Fatal(err)
	}
	s.DiscardStagedSecret(authRef)
	s.DiscardStagedSecret(passRef)

	var wg sync.WaitGroup
	errCh := make(chan error, 40)
	for i := range 8 {
		wg.Add(4)
		go func() {
			defer wg.Done()
			cfg, err := s.GetDbWorkspaceSyncConfig(ctx)
			if err != nil {
				errCh <- err
				return
			}
			if !cfg.HasAuthSecret || !cfg.HasPassphrase {
				errCh <- fmt.Errorf("expected both secrets present concurrently: %+v", cfg)
			}
		}()
		go func(idx int) {
			defer wg.Done()
			if _, err := s.UpdateDbWorkspaceSyncStatus(ctx, fmt.Sprintf("2026-12-16T05:20:%02dZ", idx), fmt.Sprintf("ok-%d", idx)); err != nil {
				errCh <- err
			}
		}(i)
		go func(idx int) {
			defer wg.Done()
			draft := baseCfg
			draft.GitDir = fmt.Sprintf("/srv/concurrent/sync-%d", idx)
			if _, err := s.SaveDbWorkspaceSyncConfig(ctx, draft, SecretPatch{Mode: SecretKeep}, SecretPatch{Mode: SecretKeep}); err != nil {
				errCh <- err
			}
		}(i)
		go func() {
			defer wg.Done()
			s.CollectSecrets(ctx)
		}()
	}
	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent workspace sync error: %v", err)
	}

	finalCfg, err := s.GetDbWorkspaceSyncConfig(ctx)
	if err != nil || !finalCfg.HasAuthSecret || !finalCfg.HasPassphrase ||
		finalCfg.AuthSecretRef != authRef || finalCfg.PassphraseRef != passRef {
		t.Fatalf("post-concurrency config or secrets corrupted: %+v err=%v", finalCfg, err)
	}
}
