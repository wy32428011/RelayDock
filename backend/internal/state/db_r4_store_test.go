package state

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/argon2"

	"remoteinstaller.local/core/internal/rpc"
)

func r4BoolPtr(v bool) *bool { return &v }
func r4IntPtr(v int) *int    { return &v }

func assertFaultCode(t *testing.T, err error, wantCode string) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error code %q, got nil", wantCode)
	}
	var fault *rpc.Fault
	if !errors.As(err, &fault) {
		t.Fatalf("expected *rpc.Fault with code %q, got %T (%v)", wantCode, err, err)
	}
	if fault.Code != wantCode {
		t.Fatalf("expected fault code %q, got %q (msg=%q)", wantCode, fault.Code, fault.Message)
	}
}

func TestDbMonitorAlertRulesCRUDAndFiltering(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	for _, metric := range []string{
		DbMonitorAlertMetricCPUPct,
		DbMonitorAlertMetricQPS,
		DbMonitorAlertMetricConnectionsActive,
		DbMonitorAlertMetricConnectionsUsagePct,
		DbMonitorAlertMetricBufferHitPct,
		DbMonitorAlertMetricReplicationLagSec,
		DbMonitorAlertMetricSlowQueries,
		DbMonitorAlertMetricLockWaits,
		DbMonitorAlertMetricMemoryUsedMB,
	} {
		if !ValidDbMonitorAlertMetric(metric) {
			t.Fatalf("ValidDbMonitorAlertMetric(%q) = false", metric)
		}
	}
	for _, bad := range []string{"", "disk_pct", "CPU_PCT", "qps "} {
		if ValidDbMonitorAlertMetric(bad) {
			t.Fatalf("ValidDbMonitorAlertMetric(%q) = true", bad)
		}
	}
	for _, op := range []string{">", ">=", "<", "<=", "=="} {
		if !ValidDbMonitorAlertOperator(op) {
			t.Fatalf("ValidDbMonitorAlertOperator(%q) = false", op)
		}
	}
	for _, bad := range []string{"", "=", "!=", "~"} {
		if ValidDbMonitorAlertOperator(bad) {
			t.Fatalf("ValidDbMonitorAlertOperator(%q) = true", bad)
		}
	}

	// Empty list returns non-nil JSON array [].
	empty, err := s.ListDbMonitorAlertRules(ctx, "")
	if err != nil {
		t.Fatalf("ListDbMonitorAlertRules empty failed: %v", err)
	}
	if empty == nil || len(empty) != 0 {
		t.Fatalf("expected empty non-nil slice, got %#v", empty)
	}
	if raw, err := json.Marshal(empty); err != nil || string(raw) != "[]" {
		t.Fatalf("expected JSON [], got %q (err=%v)", string(raw), err)
	}

	// Create global rule (omits Enabled -> defaults true; omits DesktopNotify -> defaults false).
	globalRule, err := s.SaveDbMonitorAlertRule(ctx, DbMonitorAlertRuleDraft{
		Name:        "全局 CPU 告警",
		Metric:      DbMonitorAlertMetricCPUPct,
		Operator:    DbMonitorAlertOpGTE,
		Threshold:   85.5,
		CooldownSec: 120,
		WebhookURL:  "HTTPS://alerts.example.invalid/hook",
	})
	if err != nil {
		t.Fatalf("save global rule failed: %v", err)
	}
	if globalRule.ID == "" || !strings.HasPrefix(globalRule.ID, "mon-rule-") {
		t.Fatalf("unexpected generated id: %q", globalRule.ID)
	}
	if !globalRule.Enabled || globalRule.DesktopNotify || globalRule.ConnectionID != "" {
		t.Fatalf("unexpected global rule defaults: %+v", globalRule)
	}
	if globalRule.WebhookURL != "https://alerts.example.invalid/hook" {
		t.Fatalf("expected normalized webhookUrl scheme, got %q", globalRule.WebhookURL)
	}
	if globalRule.CreatedAt == "" || globalRule.UpdatedAt == "" {
		t.Fatalf("expected timestamps, got %+v", globalRule)
	}

	// Create connection-specific rules for db-conn-1 and db-conn-2.
	conn1Rule, err := s.SaveDbMonitorAlertRule(ctx, DbMonitorAlertRuleDraft{
		ID:            "mon-rule-conn1",
		Name:          "连接使用率告警",
		ConnectionID:  "db-conn-1",
		Metric:        DbMonitorAlertMetricConnectionsUsagePct,
		Operator:      DbMonitorAlertOpGTE,
		Threshold:     80,
		Enabled:       r4BoolPtr(true),
		CooldownSec:   300,
		DesktopNotify: r4BoolPtr(true),
	})
	if err != nil {
		t.Fatalf("save conn1 rule failed: %v", err)
	}
	if conn1Rule.ID != "mon-rule-conn1" || !conn1Rule.DesktopNotify || conn1Rule.ConnectionID != "db-conn-1" {
		t.Fatalf("unexpected conn1 rule: %+v", conn1Rule)
	}

	conn2Rule, err := s.SaveDbMonitorAlertRule(ctx, DbMonitorAlertRuleDraft{
		ID:            "mon-rule-conn2",
		Name:          "复制延迟告警",
		ConnectionID:  "db-conn-2",
		Metric:        DbMonitorAlertMetricReplicationLagSec,
		Operator:      DbMonitorAlertOpGT,
		Threshold:     10,
		Enabled:       r4BoolPtr(false),
		CooldownSec:   60,
		DesktopNotify: r4BoolPtr(true),
	})
	if err != nil {
		t.Fatalf("save conn2 rule failed: %v", err)
	}
	if conn2Rule.Enabled {
		t.Fatalf("expected conn2 rule disabled: %+v", conn2Rule)
	}

	// Filter checks: empty -> all 3; db-conn-1 -> global + conn1; db-conn-2 -> global + conn2; other -> global only.
	allRules, err := s.ListDbMonitorAlertRules(ctx, "")
	if err != nil || len(allRules) != 3 {
		t.Fatalf("expected 3 total rules, got %d (err=%v)", len(allRules), err)
	}
	c1Rules, err := s.ListDbMonitorAlertRules(ctx, "db-conn-1")
	if err != nil || len(c1Rules) != 2 {
		t.Fatalf("expected 2 rules for db-conn-1 (global + conn1), got %+v (err=%v)", c1Rules, err)
	}
	for _, r := range c1Rules {
		if r.ConnectionID != "" && r.ConnectionID != "db-conn-1" {
			t.Fatalf("unexpected rule in db-conn-1 list: %+v", r)
		}
	}
	c2Rules, err := s.ListDbMonitorAlertRules(ctx, "db-conn-2")
	if err != nil || len(c2Rules) != 2 {
		t.Fatalf("expected 2 rules for db-conn-2, got %+v (err=%v)", c2Rules, err)
	}
	otherRules, err := s.ListDbMonitorAlertRules(ctx, "db-conn-unmatched")
	if err != nil || len(otherRules) != 1 || otherRules[0].ID != globalRule.ID {
		t.Fatalf("expected only global rule for unmatched connection, got %+v (err=%v)", otherRules, err)
	}

	// Update existing rule: preserves CreatedAt and omitted optional booleans, updates fields.
	time.Sleep(2 * time.Millisecond)
	updated, err := s.SaveDbMonitorAlertRule(ctx, DbMonitorAlertRuleDraft{
		ID:           conn1Rule.ID,
		Name:         "连接使用率告警（更新）",
		ConnectionID: "db-conn-1",
		Metric:       DbMonitorAlertMetricConnectionsUsagePct,
		Operator:     DbMonitorAlertOpGT,
		Threshold:    90,
		CooldownSec:  600,
		WebhookURL:   "http://127.0.0.1:8080/alerts/hook",
	})
	if err != nil {
		t.Fatalf("update rule failed: %v", err)
	}
	if updated.CreatedAt != conn1Rule.CreatedAt {
		t.Fatalf("CreatedAt changed on update: %q vs %q", updated.CreatedAt, conn1Rule.CreatedAt)
	}
	if updated.UpdatedAt == conn1Rule.UpdatedAt {
		t.Fatalf("expected UpdatedAt to refresh on update")
	}
	if !updated.Enabled || !updated.DesktopNotify || updated.Threshold != 90 || updated.Operator != ">" {
		t.Fatalf("unexpected updated rule: %+v", updated)
	}

	// Verify camelCase JSON wire shape matches protocol.
	wire, err := json.Marshal(updated)
	if err != nil {
		t.Fatal(err)
	}
	var m map[string]any
	if err := json.Unmarshal(wire, &m); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "name", "connectionId", "metric", "operator", "threshold", "enabled", "cooldownSec", "webhookUrl", "desktopNotify", "createdAt", "updatedAt"} {
		if _, ok := m[key]; !ok {
			t.Fatalf("expected JSON key %q in %s", key, string(wire))
		}
	}

	// Verify persisted under preferences["db.monitor.alert_rules"].
	var rawPref string
	if err := s.DB.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, dbMonitorAlertRulesPreferenceKey).Scan(&rawPref); err != nil {
		t.Fatalf("preferences[%s] missing: %v", dbMonitorAlertRulesPreferenceKey, err)
	}

	// Delete rule: true on first delete, false on second delete.
	deleted, err := s.DeleteDbMonitorAlertRule(ctx, conn2Rule.ID)
	if err != nil || !deleted {
		t.Fatalf("expected DeleteDbMonitorAlertRule=true, got deleted=%v err=%v", deleted, err)
	}
	deletedAgain, err := s.DeleteDbMonitorAlertRule(ctx, conn2Rule.ID)
	if err != nil || deletedAgain {
		t.Fatalf("expected second delete=false, got deleted=%v err=%v", deletedAgain, err)
	}

	// Reopen DB to verify ACID persistence across restarts.
	dir := s.Dir
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s2, err := openWithVault(dir, vault)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()
	afterRestart, err := s2.ListDbMonitorAlertRules(ctx, "")
	if err != nil || len(afterRestart) != 2 {
		t.Fatalf("expected 2 persisted rules after reopen, got %+v (err=%v)", afterRestart, err)
	}
}

func TestDbMonitorAlertRulesValidation(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	badDrafts := []struct {
		label string
		draft DbMonitorAlertRuleDraft
	}{
		{
			label: "empty name",
			draft: DbMonitorAlertRuleDraft{Name: "   ", Metric: "qps", Operator: ">", Threshold: 100},
		},
		{
			label: "invalid metric",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "unknown_metric", Operator: ">", Threshold: 10},
		},
		{
			label: "invalid operator",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: "!=", Threshold: 10},
		},
		{
			label: "NaN threshold",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: math.NaN()},
		},
		{
			label: "Inf threshold",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: math.Inf(1)},
		},
		{
			label: "negative cooldown",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: 10, CooldownSec: -1},
		},
		{
			label: "invalid id",
			draft: DbMonitorAlertRuleDraft{ID: "bad/id", Name: "r", Metric: "qps", Operator: ">", Threshold: 10},
		},
		{
			label: "invalid connectionId",
			draft: DbMonitorAlertRuleDraft{Name: "r", ConnectionID: "bad conn", Metric: "qps", Operator: ">", Threshold: 10},
		},
		{
			label: "ftp webhook",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: 10, WebhookURL: "ftp://alerts.example.invalid/hook"},
		},
		{
			label: "javascript webhook",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: 10, WebhookURL: "javascript:alert(1)"},
		},
		{
			label: "file webhook",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: 10, WebhookURL: "file:///etc/passwd"},
		},
		{
			label: "missing scheme webhook",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: 10, WebhookURL: "alerts.example.invalid/hook"},
		},
		{
			label: "embedded credentials webhook",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: 10, WebhookURL: "https://user:secret@alerts.example.invalid/hook"},
		},
		{
			label: "invalid port webhook",
			draft: DbMonitorAlertRuleDraft{Name: "r", Metric: "qps", Operator: ">", Threshold: 10, WebhookURL: "https://alerts.example.invalid:70000/hook"},
		},
	}
	for _, tc := range badDrafts {
		t.Run(tc.label, func(t *testing.T) {
			_, err := s.SaveDbMonitorAlertRule(ctx, tc.draft)
			assertFaultCode(t, err, "BAD_PARAMS")
		})
	}

	if _, err := s.DeleteDbMonitorAlertRule(ctx, "bad/id"); err == nil {
		t.Fatal("expected invalid id error on delete")
	} else {
		assertFaultCode(t, err, "BAD_PARAMS")
	}
	if _, err := s.ListDbMonitorAlertRules(ctx, "bad/id"); err == nil {
		t.Fatal("expected invalid connectionId error on list")
	} else {
		assertFaultCode(t, err, "BAD_PARAMS")
	}

	// Corrupted preferences JSON must fail with STATE_VERIFY.
	if _, err := s.DB.ExecContext(ctx, `INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
		dbMonitorAlertRulesPreferenceKey, "{not-an-array"); err != nil {
		t.Fatal(err)
	}
	_, err := s.ListDbMonitorAlertRules(ctx, "")
	assertFaultCode(t, err, "STATE_VERIFY")
}

func TestClearAllSessionSecretsZeroesMemoryAndReturnsCount(t *testing.T) {
	s, _ := testStore(t)

	ref1 := s.StoreSessionSecret(secretOwnerDbConnection, "conn-1", "password", "SyntheticDbPass#1")
	ref2 := s.StoreSessionSecret(secretOwnerDbConnection, "conn-1", "tls_key_pass", "SyntheticTlsPass#2")
	ref3 := s.StoreSessionSecret(SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, SecretSlotWorkspaceAuth, "SyntheticSyncTok#3")

	// Also add an SSH host session-only credential.
	s.secretGate <- struct{}{}
	s.session["host-1"] = Credential{Secret: "SyntheticHostPass#4"}
	<-s.secretGate

	if got := s.SessionSecretCount(); got != 4 {
		t.Fatalf("expected 4 active session secrets, got %d", got)
	}

	// Hold backing slice references before wiping so we can verify in-place zeroing.
	s.sessionMu.RLock()
	buf1 := s.sessionByRef[ref1].value
	buf2 := s.sessionByRef[ref2].value
	buf3 := s.sessionByRef[ref3].value
	s.sessionMu.RUnlock()

	cleared := s.ClearAllSessionSecrets()
	if cleared != 4 {
		t.Fatalf("expected ClearAllSessionSecrets()=4, got %d", cleared)
	}
	if got := s.SessionSecretCount(); got != 0 {
		t.Fatalf("expected 0 session secrets after clear, got %d", got)
	}
	if cleared2 := s.ClearAllSessionSecrets(); cleared2 != 0 {
		t.Fatalf("expected second ClearAllSessionSecrets()=0, got %d", cleared2)
	}

	for name, buf := range map[string][]byte{"buf1": buf1, "buf2": buf2, "buf3": buf3} {
		for i, b := range buf {
			if b != 0 {
				t.Fatalf("%s byte[%d] was not zeroed (got %d)", name, i, b)
			}
		}
	}
	for _, ref := range []string{ref1, ref2, ref3} {
		if _, ok := s.ReadSessionSecret(ref); ok {
			t.Fatalf("session ref %q still readable after ClearAllSessionSecrets", ref)
		}
	}
	if _, _, ok := s.ReadSessionSecretBySlot(secretOwnerDbConnection, "conn-1", "password"); ok {
		t.Fatal("session secret still readable by slot after ClearAllSessionSecrets")
	}

	// Ensure existing scoped ClearSessionSecrets(ownerKind, ownerID) remains intact and zeroes bytes.
	refA := s.StoreSessionSecret(secretOwnerDbConnection, "conn-A", "password", "SyntheticScoped#A")
	refB := s.StoreSessionSecret(secretOwnerDbConnection, "conn-B", "password", "SyntheticScoped#B")
	s.sessionMu.RLock()
	bufA := s.sessionByRef[refA].value
	s.sessionMu.RUnlock()

	s.ClearSessionSecrets(secretOwnerDbConnection, "conn-A")
	for i, b := range bufA {
		if b != 0 {
			t.Fatalf("scoped clear did not zero byte[%d]", i)
		}
	}
	if _, ok := s.ReadSessionSecret(refA); ok {
		t.Fatal("conn-A secret still present")
	}
	if val, ok := s.ReadSessionSecret(refB); !ok || val != "SyntheticScoped#B" {
		t.Fatalf("conn-B secret unexpectedly affected: ok=%v val=%q", ok, val)
	}
}

func TestSecurityLockArgon2idConfigureAndZeroPlaintext(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	// Unconfigured initial state.
	if s.IsAppLocked() {
		t.Fatal("expected IsAppLocked()=false before configuration")
	}
	st, err := s.GetSecurityLockStatus(ctx)
	if err != nil {
		t.Fatalf("GetSecurityLockStatus failed: %v", err)
	}
	if st.Configured || st.Locked || st.IdleTimeoutMin != 0 || st.FailedAttempts != 0 || st.LockoutUntil != "" {
		t.Fatalf("unexpected initial lock status: %+v", st)
	}

	// LockApp when disabled must be a no-op and must NOT clear session secrets.
	ref := s.StoreSessionSecret(secretOwnerDbConnection, "conn-1", "password", "SyntheticKeepMe#1")
	locked, cleared, err := s.LockApp(ctx)
	if err != nil || locked || cleared != 0 {
		t.Fatalf("LockApp when unconfigured returned locked=%v cleared=%d err=%v", locked, cleared, err)
	}
	if _, ok := s.ReadSessionSecret(ref); !ok {
		t.Fatal("LockApp when unconfigured must not clear session secrets")
	}

	// Validation errors: short passwords, whitespace-only password, out-of-range idleTimeoutMin.
	for _, badPwd := range []string{"", "12345", "短密码五位", "      "} {
		_, err := s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
			Enabled:        true,
			NewPassword:    badPwd,
			IdleTimeoutMin: r4IntPtr(15),
		})
		assertFaultCode(t, err, "BAD_PARAMS")
	}
	for _, badIdle := range []int{-1, 1441, 99999} {
		_, err := s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
			Enabled:        true,
			NewPassword:    "SyntheticMaster#1",
			IdleTimeoutMin: r4IntPtr(badIdle),
		})
		assertFaultCode(t, err, "BAD_PARAMS")
	}

	// Enable with valid password & idleTimeoutMin=15.
	masterPwd := "SyntheticMasterPass#2026!"
	st, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:        true,
		NewPassword:    masterPwd,
		IdleTimeoutMin: r4IntPtr(15),
	})
	if err != nil {
		t.Fatalf("ConfigureSecurityLock enable failed: %v", err)
	}
	if !st.Configured || st.Locked || st.IdleTimeoutMin != 15 || st.FailedAttempts != 0 || st.LockoutUntil != "" {
		t.Fatalf("unexpected configured status: %+v", st)
	}
	if s.IsAppLocked() {
		t.Fatal("newly configured session should stay unlocked until LockApp or restart")
	}

	// Inspect preferences["app.security.lock"] and full DB file on disk: ZERO plaintext password!
	var rawPref string
	if err := s.DB.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, appSecurityLockPreferenceKey).Scan(&rawPref); err != nil {
		t.Fatalf("preferences[%s] missing: %v", appSecurityLockPreferenceKey, err)
	}
	if strings.Contains(rawPref, masterPwd) {
		t.Fatal("plaintext master password leaked into preferences JSON!")
	}
	var rec securityLockRecord
	if err := json.Unmarshal([]byte(rawPref), &rec); err != nil {
		t.Fatalf("invalid security lock preference JSON: %v", err)
	}
	if !rec.Enabled || rec.IdleTimeoutMin != 15 {
		t.Fatalf("unexpected persisted lock record: %+v", rec)
	}
	salt, err := base64.StdEncoding.DecodeString(rec.SaltBase64)
	if err != nil || len(salt) != 16 {
		t.Fatalf("expected 16-byte base64 salt, got len=%d err=%v", len(salt), err)
	}
	storedHash, err := base64.StdEncoding.DecodeString(rec.HashBase64)
	if err != nil || len(storedHash) != 32 {
		t.Fatalf("expected 32-byte base64 Argon2id hash, got len=%d err=%v", len(storedHash), err)
	}
	recomputed := argon2.IDKey([]byte(masterPwd), salt, 3, 64*1024, 2, 32)
	if !bytes.Equal(storedHash, recomputed) {
		t.Fatal("stored hash does not match argon2.IDKey(pwd, salt, 3, 64*1024, 2, 32)")
	}

	// Checkpoint WAL and verify raw DB file bytes never contain the plaintext password.
	if _, err := s.DB.ExecContext(ctx, `PRAGMA wal_checkpoint(TRUNCATE)`); err != nil {
		t.Fatal(err)
	}
	dbBytes, err := os.ReadFile(filepath.Join(s.Dir, databaseName))
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(dbBytes, []byte(masterPwd)) {
		t.Fatal("plaintext master password found in state.db file on disk!")
	}

	// Modifying idleTimeoutMin without currentPassword or with wrong currentPassword MUST fail.
	_, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:        true,
		IdleTimeoutMin: r4IntPtr(30),
	})
	assertFaultCode(t, err, "AUTH_FAILED")

	_, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:         true,
		CurrentPassword: "WrongCurrentPassword#1",
		IdleTimeoutMin:  r4IntPtr(30),
	})
	assertFaultCode(t, err, "AUTH_FAILED")

	// Update idleTimeoutMin only (keeping existing password).
	st, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:         true,
		CurrentPassword: masterPwd,
		IdleTimeoutMin:  r4IntPtr(30),
	})
	if err != nil {
		t.Fatalf("update idleTimeoutMin failed: %v", err)
	}
	if !st.Configured || st.IdleTimeoutMin != 30 {
		t.Fatalf("expected idleTimeoutMin=30, got %+v", st)
	}

	// Rotate password (requires currentPassword, generates fresh random salt).
	newPwd := "SyntheticRotatedPass#99"
	st, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:         true,
		CurrentPassword: masterPwd,
		NewPassword:     newPwd,
	})
	if err != nil {
		t.Fatalf("password rotation failed: %v", err)
	}
	if st.IdleTimeoutMin != 30 {
		t.Fatalf("expected omitted idleTimeoutMin to preserve 30, got %d", st.IdleTimeoutMin)
	}
	var rawPref2 string
	if err := s.DB.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, appSecurityLockPreferenceKey).Scan(&rawPref2); err != nil {
		t.Fatal(err)
	}
	var rec2 securityLockRecord
	if err := json.Unmarshal([]byte(rawPref2), &rec2); err != nil {
		t.Fatal(err)
	}
	if rec2.SaltBase64 == rec.SaltBase64 || rec2.HashBase64 == rec.HashBase64 {
		t.Fatal("password rotation must generate a fresh random salt and hash")
	}

	// Disable with wrong currentPassword fails; disable with rotated password succeeds and wipes hash/salt.
	_, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:         false,
		CurrentPassword: masterPwd, // old password no longer valid
	})
	assertFaultCode(t, err, "AUTH_FAILED")

	st, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:         false,
		CurrentPassword: newPwd,
	})
	if err != nil {
		t.Fatalf("disable security lock failed: %v", err)
	}
	if st.Configured || st.Locked || st.IdleTimeoutMin != 0 || st.FailedAttempts != 0 {
		t.Fatalf("unexpected disabled status: %+v", st)
	}
	var rawDisabled string
	if err := s.DB.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, appSecurityLockPreferenceKey).Scan(&rawDisabled); err != nil {
		t.Fatal(err)
	}
	var recDisabled securityLockRecord
	if err := json.Unmarshal([]byte(rawDisabled), &recDisabled); err != nil {
		t.Fatal(err)
	}
	if recDisabled.Enabled || recDisabled.SaltBase64 != "" || recDisabled.HashBase64 != "" {
		t.Fatalf("expected disabled record to clear salt/hash, got %+v", recDisabled)
	}
}

func TestSecurityLockScreenWipeAndUnlockBackoff(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	clockNow := time.Date(2026, 12, 16, 13, 0, 0, 0, time.UTC)
	s.setSecurityLockClock(func() time.Time { return clockNow })

	masterPwd := "SyntheticLockBackoff#42"
	if _, err := s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:        true,
		NewPassword:    masterPwd,
		IdleTimeoutMin: r4IntPtr(10),
	}); err != nil {
		t.Fatalf("configure failed: %v", err)
	}

	// Seed 3 in-memory session secrets (2 DB + 1 SSH host).
	ref1 := s.StoreSessionSecret(secretOwnerDbConnection, "conn-1", "password", "TempDbPass#1")
	ref2 := s.StoreSessionSecret(secretOwnerDbSshTunnel, "tun-1", "credential", "TempTunPass#2")
	s.secretGate <- struct{}{}
	s.session["host-lock-1"] = Credential{Secret: "TempHostPass#3"}
	<-s.secretGate

	// LockApp enters locked state and clears all 3 session secrets immediately.
	locked, cleared, err := s.LockApp(ctx)
	if err != nil || !locked || cleared != 3 {
		t.Fatalf("expected locked=true cleared=3 err=nil, got locked=%v cleared=%d err=%v", locked, cleared, err)
	}
	if !s.IsAppLocked() {
		t.Fatal("expected IsAppLocked()=true after LockApp")
	}
	if s.SessionSecretCount() != 0 {
		t.Fatalf("expected 0 session secrets after LockApp, got %d", s.SessionSecretCount())
	}
	if _, ok := s.ReadSessionSecret(ref1); ok {
		t.Fatal("ref1 still present after LockApp")
	}
	if _, ok := s.ReadSessionSecret(ref2); ok {
		t.Fatal("ref2 still present after LockApp")
	}

	// ConfigureSecurityLock must be blocked while app is locked.
	_, err = s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:         false,
		CurrentPassword: masterPwd,
	})
	assertFaultCode(t, err, "APP_LOCKED")

	// Attempts 1..4: remaining attempts count down 4, 3, 2, 1 with no lockout.
	for attempt := 1; attempt <= 4; attempt++ {
		unlocked, rem, until, err := s.UnlockApp(ctx, fmt.Sprintf("WrongPass#%d", attempt))
		if err != nil {
			t.Fatalf("attempt %d returned unexpected error: %v", attempt, err)
		}
		wantRem := 5 - attempt
		if unlocked || rem != wantRem || until != "" {
			t.Fatalf("attempt %d: got unlocked=%v rem=%d until=%q; want false/%d/\"\"", attempt, unlocked, rem, until, wantRem)
		}
	}

	// Attempt 5: triggers 30-second lockout.
	wantUntil30 := clockNow.Add(30 * time.Second).Format(time.RFC3339)
	unlocked, rem, until, err := s.UnlockApp(ctx, "WrongPass#5")
	if err != nil || unlocked || rem != 0 || until != wantUntil30 {
		t.Fatalf("attempt 5: got unlocked=%v rem=%d until=%q err=%v; want false/0/%q/nil", unlocked, rem, until, err, wantUntil30)
	}
	st, err := s.GetSecurityLockStatus(ctx)
	if err != nil || !st.Locked || st.FailedAttempts != 5 || st.LockoutUntil != wantUntil30 {
		t.Fatalf("unexpected status during 30s lockout: %+v (err=%v)", st, err)
	}

	// During 30s lockout (t+15s & t+29s): even the CORRECT password is blocked and failedAttempts stays 5.
	clockNow = clockNow.Add(15 * time.Second)
	unlocked, rem, until, err = s.UnlockApp(ctx, masterPwd)
	if err != nil || unlocked || rem != 0 || until != wantUntil30 {
		t.Fatalf("during lockout correct pwd: got unlocked=%v rem=%d until=%q err=%v", unlocked, rem, until, err)
	}
	clockNow = clockNow.Add(14 * time.Second) // t+29s
	unlocked, rem, until, err = s.UnlockApp(ctx, masterPwd)
	if err != nil || unlocked || rem != 0 || until != wantUntil30 {
		t.Fatalf("at t+29s lockout should still hold: got unlocked=%v rem=%d until=%q", unlocked, rem, until)
	}
	st, _ = s.GetSecurityLockStatus(ctx)
	if st.FailedAttempts != 5 {
		t.Fatalf("attempts during active lockout must not increment failedAttempts, got %d", st.FailedAttempts)
	}

	// At t+30s: lockout expires. Status clears lockoutUntil.
	clockNow = clockNow.Add(1 * time.Second) // t+30s
	st, _ = s.GetSecurityLockStatus(ctx)
	if st.LockoutUntil != "" {
		t.Fatalf("expected expired lockoutUntil cleared in status, got %q", st.LockoutUntil)
	}

	// Attempts 6..9: remaining attempts count down 4, 3, 2, 1.
	for i := 1; i <= 4; i++ {
		unlocked, rem, until, err := s.UnlockApp(ctx, fmt.Sprintf("WrongPass#%d", 5+i))
		if err != nil || unlocked || rem != 5-i || until != "" {
			t.Fatalf("attempt %d: got unlocked=%v rem=%d until=%q err=%v", 5+i, unlocked, rem, until, err)
		}
	}

	// Attempt 10: triggers 5-minute lockout!
	wantUntil5m := clockNow.Add(5 * time.Minute).Format(time.RFC3339)
	unlocked, rem, until, err = s.UnlockApp(ctx, "WrongPass#10")
	if err != nil || unlocked || rem != 0 || until != wantUntil5m {
		t.Fatalf("attempt 10: got unlocked=%v rem=%d until=%q err=%v; want false/0/%q/nil", unlocked, rem, until, err, wantUntil5m)
	}

	// At t+4m59s: still locked out even with correct password.
	clockNow = clockNow.Add(4*time.Minute + 59*time.Second)
	unlocked, rem, until, err = s.UnlockApp(ctx, masterPwd)
	if err != nil || unlocked || rem != 0 || until != wantUntil5m {
		t.Fatalf("at 4m59s 5m lockout must hold: got unlocked=%v rem=%d until=%q", unlocked, rem, until)
	}

	// At t+5m00s: lockout expires; correct password succeeds and resets failedAttempts to 0!
	clockNow = clockNow.Add(1 * time.Second)
	unlocked, rem, until, err = s.UnlockApp(ctx, masterPwd)
	if err != nil || !unlocked || rem != 0 || until != "" {
		t.Fatalf("expected unlock success after 5m expiry, got unlocked=%v rem=%d until=%q err=%v", unlocked, rem, until, err)
	}
	if s.IsAppLocked() {
		t.Fatal("expected IsAppLocked()=false after successful unlock")
	}
	st, err = s.GetSecurityLockStatus(ctx)
	if err != nil || st.Locked || st.FailedAttempts != 0 || st.LockoutUntil != "" {
		t.Fatalf("expected clean unlocked status after unlock, got %+v (err=%v)", st, err)
	}

	// Verify failure counter reset: after locking again, 5 wrong attempts triggers 30s (not 5m).
	if _, _, err := s.LockApp(ctx); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 4; i++ {
		if _, _, _, err := s.UnlockApp(ctx, "WrongAgain"); err != nil {
			t.Fatal(err)
		}
	}
	wantReset30 := clockNow.Add(30 * time.Second).Format(time.RFC3339)
	unlocked, rem, until, err = s.UnlockApp(ctx, "WrongAgain5")
	if err != nil || unlocked || rem != 0 || until != wantReset30 {
		t.Fatalf("expected fresh 30s lockout after reset, got unlocked=%v rem=%d until=%q (want %q)", unlocked, rem, until, wantReset30)
	}
}

func TestSecurityLockRestartDefaultsToLocked(t *testing.T) {
	s1, vault := testStore(t)
	ctx := t.Context()
	dir := s1.Dir

	masterPwd := "SyntheticRestartPwd#1"
	if _, err := s1.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:        true,
		NewPassword:    masterPwd,
		IdleTimeoutMin: r4IntPtr(20),
	}); err != nil {
		t.Fatalf("configure s1 failed: %v", err)
	}
	if s1.IsAppLocked() {
		t.Fatal("s1 should be unlocked right after configure")
	}
	if err := s1.Close(); err != nil {
		t.Fatal(err)
	}

	// Simulated restart #1: calling IsAppLocked() FIRST must immediately report locked=true.
	s2, err := openWithVault(dir, vault)
	if err != nil {
		t.Fatal(err)
	}
	if !s2.IsAppLocked() {
		t.Fatal("freshly restarted Store with enabled=true MUST default to IsAppLocked()=true")
	}
	st2, err := s2.GetSecurityLockStatus(ctx)
	if err != nil || !st2.Configured || !st2.Locked || st2.IdleTimeoutMin != 20 {
		t.Fatalf("unexpected restarted status: %+v (err=%v)", st2, err)
	}
	if unlocked, _, _, err := s2.UnlockApp(ctx, masterPwd); err != nil || !unlocked {
		t.Fatalf("expected restart unlock to succeed, got unlocked=%v err=%v", unlocked, err)
	}
	if s2.IsAppLocked() {
		t.Fatal("expected s2 unlocked after UnlockApp")
	}
	if err := s2.Close(); err != nil {
		t.Fatal(err)
	}

	// Simulated restart #2: calling GetSecurityLockStatus() FIRST also reports locked=true.
	s3, err := openWithVault(dir, vault)
	if err != nil {
		t.Fatal(err)
	}
	st3, err := s3.GetSecurityLockStatus(ctx)
	if err != nil || !st3.Configured || !st3.Locked {
		t.Fatalf("expected s3 status locked=true on first call, got %+v (err=%v)", st3, err)
	}
	if unlocked, _, _, err := s3.UnlockApp(ctx, masterPwd); err != nil || !unlocked {
		t.Fatalf("unlock s3 failed: unlocked=%v err=%v", unlocked, err)
	}
	if _, err := s3.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:         false,
		CurrentPassword: masterPwd,
	}); err != nil {
		t.Fatalf("disable on s3 failed: %v", err)
	}
	if err := s3.Close(); err != nil {
		t.Fatal(err)
	}

	// Simulated restart #3 after disabling: must start unlocked.
	s4, err := openWithVault(dir, vault)
	if err != nil {
		t.Fatal(err)
	}
	defer s4.Close()
	if s4.IsAppLocked() {
		t.Fatal("restarted Store after disabling lock must start unlocked")
	}
	st4, err := s4.GetSecurityLockStatus(ctx)
	if err != nil || st4.Configured || st4.Locked {
		t.Fatalf("expected unconfigured unlocked status after disable+restart, got %+v (err=%v)", st4, err)
	}
}

func TestSecurityLockCorruptedRecordFailClosed(t *testing.T) {
	s1, vault := testStore(t)
	ctx := t.Context()
	dir := s1.Dir

	if _, err := s1.DB.ExecContext(ctx,
		`INSERT INTO preferences(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
		appSecurityLockPreferenceKey, `{"enabled":true,"salt":"not-valid-b64","hash":"bad"}`); err != nil {
		t.Fatal(err)
	}
	if err := s1.Close(); err != nil {
		t.Fatal(err)
	}

	s2, err := openWithVault(dir, vault)
	if err != nil {
		t.Fatal(err)
	}
	defer s2.Close()

	if !s2.IsAppLocked() {
		t.Fatal("corrupted security lock record must fail closed (IsAppLocked()=true)")
	}
	_, err = s2.GetSecurityLockStatus(ctx)
	assertFaultCode(t, err, "STATE_VERIFY")
}

func TestR4ConcurrencyRaceSafety(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	masterPwd := "SyntheticRacePass#1"
	if _, err := s.ConfigureSecurityLock(ctx, SecurityLockConfigureInput{
		Enabled:        true,
		NewPassword:    masterPwd,
		IdleTimeoutMin: r4IntPtr(5),
	}); err != nil {
		t.Fatal(err)
	}

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		idx := i
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 5; j++ {
				_, _ = s.SaveDbMonitorAlertRule(ctx, DbMonitorAlertRuleDraft{
					Name:         fmt.Sprintf("并发规则-%d-%d", idx, j),
					ConnectionID: fmt.Sprintf("db-conn-%d", idx%2),
					Metric:       DbMonitorAlertMetricQPS,
					Operator:     DbMonitorAlertOpGTE,
					Threshold:    float64(100 + j),
					WebhookURL:   "https://alerts.example.invalid/hook",
				})
				_, _ = s.ListDbMonitorAlertRules(ctx, fmt.Sprintf("db-conn-%d", idx%2))
				ref := s.StoreSessionSecret(secretOwnerDbConnection, fmt.Sprintf("conn-%d", idx), "password", "SyntheticRaceSec")
				_, _ = s.ReadSessionSecret(ref)
				_ = s.IsAppLocked()
				_, _ = s.GetSecurityLockStatus(ctx)
			}
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		for j := 0; j < 4; j++ {
			_, _, _ = s.LockApp(ctx)
			_, _, _, _ = s.UnlockApp(ctx, masterPwd)
		}
	}()
	wg.Wait()

	rules, err := s.ListDbMonitorAlertRules(ctx, "")
	if err != nil || len(rules) != 30 {
		t.Fatalf("expected 30 alert rules after concurrent saves, got %d (err=%v)", len(rules), err)
	}
}
