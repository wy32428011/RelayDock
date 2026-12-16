package state

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math"
	"net/url"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
	"weak"

	"golang.org/x/crypto/argon2"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	dbMonitorAlertRulesPreferenceKey = "db.monitor.alert_rules"
	appSecurityLockPreferenceKey     = "app.security.lock"

	// Monitor alert metric identifiers aligned with packages/protocol/index.ts.
	DbMonitorAlertMetricCPUPct              = "cpu_pct"
	DbMonitorAlertMetricQPS                 = "qps"
	DbMonitorAlertMetricConnectionsActive   = "connections_active"
	DbMonitorAlertMetricConnectionsUsagePct = "connections_usage_pct"
	DbMonitorAlertMetricBufferHitPct        = "buffer_hit_pct"
	DbMonitorAlertMetricReplicationLagSec   = "replication_lag_sec"
	DbMonitorAlertMetricSlowQueries         = "slow_queries"
	DbMonitorAlertMetricLockWaits           = "lock_waits"
	DbMonitorAlertMetricMemoryUsedMB        = "memory_used_mb"

	// Monitor alert comparison operators aligned with packages/protocol/index.ts.
	DbMonitorAlertOpGT  = ">"
	DbMonitorAlertOpGTE = ">="
	DbMonitorAlertOpLT  = "<"
	DbMonitorAlertOpLTE = "<="
	DbMonitorAlertOpEQ  = "=="

	maxDbMonitorAlertRules       = 500
	maxDbMonitorAlertCooldownSec = 7 * 24 * 3600

	// Argon2id parameters: time=3, memory=64 MiB, threads=2, keyLen=32 bytes, salt=16 bytes.
	securityLockArgonTime        = 3
	securityLockArgonMemoryKiB   = 64 * 1024
	securityLockArgonThreads     = 2
	securityLockArgonKeyLen      = 32
	securityLockSaltBytes        = 16
	securityLockMinPasswordRunes = 6
	securityLockMaxPasswordBytes = 1024
	securityLockMaxIdleMinutes   = 1440
	securityLockAttemptsPerStep  = 5
	securityLockShortLockout     = 30 * time.Second
	securityLockLongLockout      = 5 * time.Minute
)

// ValidDbMonitorAlertMetric reports whether metric is one of the 9 supported monitor alert metrics.
func ValidDbMonitorAlertMetric(metric string) bool {
	switch metric {
	case DbMonitorAlertMetricCPUPct,
		DbMonitorAlertMetricQPS,
		DbMonitorAlertMetricConnectionsActive,
		DbMonitorAlertMetricConnectionsUsagePct,
		DbMonitorAlertMetricBufferHitPct,
		DbMonitorAlertMetricReplicationLagSec,
		DbMonitorAlertMetricSlowQueries,
		DbMonitorAlertMetricLockWaits,
		DbMonitorAlertMetricMemoryUsedMB:
		return true
	default:
		return false
	}
}

// ValidDbMonitorAlertOperator reports whether op is one of the 5 supported alert comparison operators.
func ValidDbMonitorAlertOperator(op string) bool {
	switch op {
	case DbMonitorAlertOpGT,
		DbMonitorAlertOpGTE,
		DbMonitorAlertOpLT,
		DbMonitorAlertOpLTE,
		DbMonitorAlertOpEQ:
		return true
	default:
		return false
	}
}

// DbMonitorAlertRule describes a persisted server monitor threshold alert rule.
type DbMonitorAlertRule struct {
	ID            string  `json:"id"`
	Name          string  `json:"name"`
	ConnectionID  string  `json:"connectionId,omitempty"`
	Metric        string  `json:"metric"`
	Operator      string  `json:"operator"`
	Threshold     float64 `json:"threshold"`
	Enabled       bool    `json:"enabled"`
	CooldownSec   int     `json:"cooldownSec,omitempty"`
	WebhookURL    string  `json:"webhookUrl,omitempty"`
	DesktopNotify bool    `json:"desktopNotify"`
	CreatedAt     string  `json:"createdAt"`
	UpdatedAt     string  `json:"updatedAt"`
}

// DbMonitorAlertRuleDraft is the input payload for creating or updating a monitor alert rule.
type DbMonitorAlertRuleDraft struct {
	ID            string  `json:"id,omitempty"`
	Name          string  `json:"name"`
	ConnectionID  string  `json:"connectionId,omitempty"`
	Metric        string  `json:"metric"`
	Operator      string  `json:"operator"`
	Threshold     float64 `json:"threshold"`
	Enabled       *bool   `json:"enabled,omitempty"`
	CooldownSec   int     `json:"cooldownSec,omitempty"`
	WebhookURL    string  `json:"webhookUrl,omitempty"`
	DesktopNotify *bool   `json:"desktopNotify,omitempty"`
}

func normalizeAlertRuleWebhookURL(raw string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	bad := rpc.Error("BAD_PARAMS", "告警 Webhook 地址无效；仅允许 http:// 或 https:// 且不得内嵌凭据")
	if !validText(trimmed, 2048, false) || strings.ContainsAny(trimmed, "\\") {
		return "", bad
	}
	u, err := url.Parse(trimmed)
	if err != nil || u == nil || u.Hostname() == "" || u.Opaque != "" || u.User != nil {
		return "", bad
	}
	u.Scheme = strings.ToLower(u.Scheme)
	if u.Scheme != "http" && u.Scheme != "https" {
		return "", bad
	}
	if port := u.Port(); port != "" {
		p, err := strconv.Atoi(port)
		if err != nil || p < 1 || p > 65535 {
			return "", bad
		}
	}
	return u.String(), nil
}

func loadDbMonitorAlertRules(ctx context.Context, q queryer) ([]DbMonitorAlertRule, error) {
	var raw string
	err := q.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, dbMonitorAlertRulesPreferenceKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return []DbMonitorAlertRule{}, nil
	}
	if err != nil {
		return nil, err
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return []DbMonitorAlertRule{}, nil
	}
	var rules []DbMonitorAlertRule
	if err := json.Unmarshal([]byte(trimmed), &rules); err != nil {
		return nil, rpc.Error("STATE_VERIFY", "监控告警规则配置数据损坏，请重新保存或清理")
	}
	if rules == nil {
		return []DbMonitorAlertRule{}, nil
	}
	return rules, nil
}

func writeDbMonitorAlertRules(ctx context.Context, tx *sql.Tx, rules []DbMonitorAlertRule) error {
	if rules == nil {
		rules = []DbMonitorAlertRule{}
	}
	encoded, err := json.Marshal(rules)
	if err != nil {
		return err
	}
	return writePreference(ctx, tx, dbMonitorAlertRulesPreferenceKey, string(encoded))
}

// ListDbMonitorAlertRules returns persisted server monitor alert rules from preferences.
// When connectionID is non-empty, it returns rules bound to that connection plus global rules (empty connectionId).
func (s *Store) ListDbMonitorAlertRules(ctx context.Context, connectionID string) ([]DbMonitorAlertRule, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	connID := strings.TrimSpace(connectionID)
	if connID != "" && !validID(connID) {
		return nil, rpc.Error("BAD_PARAMS", "关联连接 ID 无效")
	}
	rules, err := loadDbMonitorAlertRules(ctx, s.DB)
	if err != nil {
		return nil, err
	}
	out := make([]DbMonitorAlertRule, 0, len(rules))
	for _, r := range rules {
		if connID == "" || r.ConnectionID == "" || r.ConnectionID == connID {
			out = append(out, r)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].CreatedAt != out[j].CreatedAt {
			return out[i].CreatedAt < out[j].CreatedAt
		}
		return out[i].ID < out[j].ID
	})
	return out, nil
}

// SaveDbMonitorAlertRule validates and atomically creates or updates a monitor alert rule
// stored in preferences["db.monitor.alert_rules"].
func (s *Store) SaveDbMonitorAlertRule(ctx context.Context, draft DbMonitorAlertRuleDraft) (DbMonitorAlertRule, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	id := strings.TrimSpace(draft.ID)
	if id != "" && !validID(id) {
		return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "告警规则 ID 无效")
	}
	name := strings.TrimSpace(draft.Name)
	if name == "" || !validText(name, 256, false) {
		return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "告警规则名称不能为空且长度不得超过 256 字节")
	}
	connID := strings.TrimSpace(draft.ConnectionID)
	if connID != "" && !validID(connID) {
		return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "关联连接 ID 无效")
	}
	metric := strings.TrimSpace(draft.Metric)
	if !ValidDbMonitorAlertMetric(metric) {
		return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "不受支持的监控告警指标")
	}
	operator := strings.TrimSpace(draft.Operator)
	if !ValidDbMonitorAlertOperator(operator) {
		return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "不受支持的监控告警比较运算符")
	}
	if math.IsNaN(draft.Threshold) || math.IsInf(draft.Threshold, 0) {
		return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "告警阈值必须为有效数值")
	}
	if draft.CooldownSec < 0 || draft.CooldownSec > maxDbMonitorAlertCooldownSec {
		return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "告警冷却时间超出有效范围（0..604800 秒）")
	}
	webhookURL, err := normalizeAlertRuleWebhookURL(draft.WebhookURL)
	if err != nil {
		return DbMonitorAlertRule{}, err
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbMonitorAlertRule{}, err
	}
	defer tx.Rollback()

	rules, err := loadDbMonitorAlertRules(ctx, tx)
	if err != nil {
		return DbMonitorAlertRule{}, err
	}

	now := nowUTC()
	existingIdx := -1
	if id != "" {
		for i := range rules {
			if rules[i].ID == id {
				existingIdx = i
				break
			}
		}
	} else {
		id = "mon-rule-" + rpc.ID()
	}

	var saved DbMonitorAlertRule
	if existingIdx >= 0 {
		prev := rules[existingIdx]
		enabled := prev.Enabled
		if draft.Enabled != nil {
			enabled = *draft.Enabled
		}
		desktopNotify := prev.DesktopNotify
		if draft.DesktopNotify != nil {
			desktopNotify = *draft.DesktopNotify
		}
		createdAt := prev.CreatedAt
		if createdAt == "" {
			createdAt = now
		}
		saved = DbMonitorAlertRule{
			ID:            id,
			Name:          name,
			ConnectionID:  connID,
			Metric:        metric,
			Operator:      operator,
			Threshold:     draft.Threshold,
			Enabled:       enabled,
			CooldownSec:   draft.CooldownSec,
			WebhookURL:    webhookURL,
			DesktopNotify: desktopNotify,
			CreatedAt:     createdAt,
			UpdatedAt:     now,
		}
		rules[existingIdx] = saved
	} else {
		if len(rules) >= maxDbMonitorAlertRules {
			return DbMonitorAlertRule{}, rpc.Error("BAD_PARAMS", "监控告警规则数量已达上限（500 条）")
		}
		enabled := true
		if draft.Enabled != nil {
			enabled = *draft.Enabled
		}
		desktopNotify := false
		if draft.DesktopNotify != nil {
			desktopNotify = *draft.DesktopNotify
		}
		saved = DbMonitorAlertRule{
			ID:            id,
			Name:          name,
			ConnectionID:  connID,
			Metric:        metric,
			Operator:      operator,
			Threshold:     draft.Threshold,
			Enabled:       enabled,
			CooldownSec:   draft.CooldownSec,
			WebhookURL:    webhookURL,
			DesktopNotify: desktopNotify,
			CreatedAt:     now,
			UpdatedAt:     now,
		}
		rules = append(rules, saved)
	}

	if err := writeDbMonitorAlertRules(ctx, tx, rules); err != nil {
		return DbMonitorAlertRule{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbMonitorAlertRule{}, err
	}
	return saved, nil
}

// DeleteDbMonitorAlertRule removes the alert rule with the specified id from preferences["db.monitor.alert_rules"].
// It returns true if a matching rule was found and deleted, or false if no rule matched.
func (s *Store) DeleteDbMonitorAlertRule(ctx context.Context, id string) (bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	trimmedID := strings.TrimSpace(id)
	if !validID(trimmedID) {
		return false, rpc.Error("BAD_PARAMS", "告警规则 ID 无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	rules, err := loadDbMonitorAlertRules(ctx, tx)
	if err != nil {
		return false, err
	}
	targetIdx := -1
	for i := range rules {
		if rules[i].ID == trimmedID {
			targetIdx = i
			break
		}
	}
	if targetIdx < 0 {
		return false, nil
	}
	updated := make([]DbMonitorAlertRule, 0, len(rules)-1)
	updated = append(updated, rules[:targetIdx]...)
	updated = append(updated, rules[targetIdx+1:]...)
	if err := writeDbMonitorAlertRules(ctx, tx, updated); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return true, nil
}

// --- Application Master Password Security Lock ---

// SecurityLockStatus represents the public status of the application master-password lock.
type SecurityLockStatus struct {
	Configured     bool   `json:"configured"`
	Locked         bool   `json:"locked"`
	IdleTimeoutMin int    `json:"idleTimeoutMin"`
	FailedAttempts int    `json:"failedAttempts"`
	LockoutUntil   string `json:"lockoutUntil,omitempty"`
}

// SecurityLockConfigureInput configures, updates, or disables the application master-password lock.
type SecurityLockConfigureInput struct {
	Enabled         bool   `json:"enabled"`
	CurrentPassword string `json:"currentPassword,omitempty"`
	NewPassword     string `json:"newPassword,omitempty"`
	IdleTimeoutMin  *int   `json:"idleTimeoutMin,omitempty"`
}

// securityLockRecord is persisted as JSON under preferences["app.security.lock"].
// It stores only Argon2id hash (base64), 16-byte random salt (base64), enabled flag,
// and idleTimeoutMin; plaintext passwords are never persisted.
type securityLockRecord struct {
	Enabled        bool   `json:"enabled"`
	IdleTimeoutMin int    `json:"idleTimeoutMin"`
	SaltBase64     string `json:"salt,omitempty"`
	HashBase64     string `json:"hash,omitempty"`
	UpdatedAt      string `json:"updatedAt,omitempty"`
}

type securityLockRuntime struct {
	mu             sync.Mutex
	initialized    bool
	locked         bool
	failedAttempts int
	lockoutUntil   time.Time
	nowFn          func() time.Time
}

func (rt *securityLockRuntime) now() time.Time {
	if rt.nowFn != nil {
		return rt.nowFn().UTC()
	}
	return time.Now().UTC()
}

var (
	securityLockRegistryMu sync.Mutex
	securityLockRegistry   = make(map[weak.Pointer[Store]]*securityLockRuntime)
)

func (s *Store) securityLockState() *securityLockRuntime {
	wp := weak.Make(s)
	securityLockRegistryMu.Lock()
	defer securityLockRegistryMu.Unlock()
	if rt, ok := securityLockRegistry[wp]; ok {
		return rt
	}
	rt := &securityLockRuntime{}
	securityLockRegistry[wp] = rt
	runtime.AddCleanup(s, func(w weak.Pointer[Store]) {
		securityLockRegistryMu.Lock()
		delete(securityLockRegistry, w)
		securityLockRegistryMu.Unlock()
	}, wp)
	return rt
}

// setSecurityLockClock overrides the runtime clock for deterministic backoff tests.
func (s *Store) setSecurityLockClock(nowFn func() time.Time) {
	rt := s.securityLockState()
	rt.mu.Lock()
	rt.nowFn = nowFn
	rt.mu.Unlock()
}

func deriveSecurityLockKey(password string, salt []byte) []byte {
	pwdBytes := []byte(password)
	defer clear(pwdBytes)
	return argon2.IDKey(
		pwdBytes,
		salt,
		securityLockArgonTime,
		securityLockArgonMemoryKiB,
		securityLockArgonThreads,
		securityLockArgonKeyLen,
	)
}

func hashSecurityLockPassword(password string) (saltB64, hashB64 string, err error) {
	salt := make([]byte, securityLockSaltBytes)
	if _, err := rand.Read(salt); err != nil {
		return "", "", err
	}
	derived := deriveSecurityLockKey(password, salt)
	defer clear(derived)
	return base64.StdEncoding.EncodeToString(salt), base64.StdEncoding.EncodeToString(derived), nil
}

func verifySecurityLockPassword(password string, rec securityLockRecord) (bool, error) {
	if !rec.Enabled || rec.SaltBase64 == "" || rec.HashBase64 == "" {
		return false, nil
	}
	salt, err := base64.StdEncoding.DecodeString(rec.SaltBase64)
	if err != nil || len(salt) != securityLockSaltBytes {
		return false, rpc.Error("STATE_VERIFY", "安全锁屏凭据摘要数据损坏")
	}
	expectedHash, err := base64.StdEncoding.DecodeString(rec.HashBase64)
	if err != nil || len(expectedHash) != securityLockArgonKeyLen {
		return false, rpc.Error("STATE_VERIFY", "安全锁屏凭据摘要数据损坏")
	}
	derived := deriveSecurityLockKey(password, salt)
	defer clear(derived)
	return subtle.ConstantTimeCompare(derived, expectedHash) == 1, nil
}

func validateNewMasterPassword(password string) error {
	if !utf8.ValidString(password) || strings.ContainsRune(password, 0) {
		return rpc.Error("BAD_PARAMS", "主密码包含不受支持的非法字符")
	}
	if len(password) > securityLockMaxPasswordBytes {
		return rpc.Error("BAD_PARAMS", "主密码长度超出允许上限")
	}
	if strings.TrimSpace(password) == "" || utf8.RuneCountInString(password) < securityLockMinPasswordRunes {
		return rpc.Error("BAD_PARAMS", "启用主密码锁屏时，新密码长度至少需要 6 位")
	}
	return nil
}

func loadSecurityLockRecord(ctx context.Context, q queryer) (securityLockRecord, error) {
	var raw string
	err := q.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, appSecurityLockPreferenceKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return securityLockRecord{}, nil
	}
	if err != nil {
		return securityLockRecord{}, err
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return securityLockRecord{}, nil
	}
	var rec securityLockRecord
	if err := json.Unmarshal([]byte(trimmed), &rec); err != nil {
		return securityLockRecord{}, rpc.Error("STATE_VERIFY", "安全锁屏配置数据损坏")
	}
	if rec.IdleTimeoutMin < 0 || rec.IdleTimeoutMin > securityLockMaxIdleMinutes {
		rec.IdleTimeoutMin = 0
	}
	if rec.Enabled {
		salt, saltErr := base64.StdEncoding.DecodeString(rec.SaltBase64)
		hash, hashErr := base64.StdEncoding.DecodeString(rec.HashBase64)
		if saltErr != nil || len(salt) != securityLockSaltBytes || hashErr != nil || len(hash) != securityLockArgonKeyLen {
			return securityLockRecord{}, rpc.Error("STATE_VERIFY", "安全锁屏凭据摘要数据损坏")
		}
	}
	return rec, nil
}

func writeSecurityLockRecord(ctx context.Context, tx *sql.Tx, rec securityLockRecord) error {
	encoded, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return writePreference(ctx, tx, appSecurityLockPreferenceKey, string(encoded))
}

// ensureSecurityLockLoadedLocked initializes runtime lock state on first access for this Store instance:
// if preferences["app.security.lock"] has enabled=true, a newly started process defaults to locked=true.
func (s *Store) ensureSecurityLockLoadedLocked(ctx context.Context, q queryer, rt *securityLockRuntime) (securityLockRecord, error) {
	rec, err := loadSecurityLockRecord(ctx, q)
	if err != nil {
		return securityLockRecord{}, err
	}
	if !rt.initialized {
		rt.locked = rec.Enabled
		rt.initialized = true
	} else if !rec.Enabled {
		rt.locked = false
	}
	return rec, nil
}

func buildSecurityLockStatus(rec securityLockRecord, rt *securityLockRuntime, now time.Time) SecurityLockStatus {
	if !rt.lockoutUntil.IsZero() && !now.Before(rt.lockoutUntil) {
		rt.lockoutUntil = time.Time{}
	}
	status := SecurityLockStatus{
		Configured:     rec.Enabled,
		Locked:         rec.Enabled && rt.locked,
		IdleTimeoutMin: 0,
		FailedAttempts: rt.failedAttempts,
	}
	if rec.Enabled {
		status.IdleTimeoutMin = rec.IdleTimeoutMin
	}
	if !rt.lockoutUntil.IsZero() && now.Before(rt.lockoutUntil) {
		status.LockoutUntil = rt.lockoutUntil.UTC().Format(time.RFC3339)
	}
	return status
}

// IsAppLocked reports whether the application is currently in the master-password locked state.
// On a freshly opened Store, if preferences["app.security.lock"] has enabled=true, this defaults to true.
func (s *Store) IsAppLocked() bool {
	if s == nil || s.DB == nil {
		return false
	}
	rt := s.securityLockState()
	rt.mu.Lock()
	defer rt.mu.Unlock()
	if rt.initialized {
		return rt.locked
	}
	rec, err := loadSecurityLockRecord(context.Background(), s.DB)
	if err != nil {
		// Fail closed if the persisted security lock record itself is corrupted.
		var fault *rpc.Fault
		if errors.As(err, &fault) && fault.Code == "STATE_VERIFY" {
			return true
		}
		return rt.locked
	}
	rt.locked = rec.Enabled
	rt.initialized = true
	return rt.locked
}

// GetSecurityLockStatus returns the current application master-password lock configuration and runtime state.
func (s *Store) GetSecurityLockStatus(ctx context.Context) (SecurityLockStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rt := s.securityLockState()
	rt.mu.Lock()
	defer rt.mu.Unlock()

	rec, err := s.ensureSecurityLockLoadedLocked(ctx, s.DB, rt)
	if err != nil {
		return SecurityLockStatus{}, err
	}
	return buildSecurityLockStatus(rec, rt, rt.now()), nil
}

// ConfigureSecurityLock enables, updates, or disables the application master-password lock.
// Enabling requires a new password of at least 6 characters; modifying or disabling while already
// enabled requires verifying currentPassword against the persisted Argon2id hash.
func (s *Store) ConfigureSecurityLock(ctx context.Context, in SecurityLockConfigureInput) (SecurityLockStatus, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if in.IdleTimeoutMin != nil && (*in.IdleTimeoutMin < 0 || *in.IdleTimeoutMin > securityLockMaxIdleMinutes) {
		return SecurityLockStatus{}, rpc.Error("BAD_PARAMS", "闲置自动锁屏时间必须位于 0..1440 分钟范围内")
	}

	rt := s.securityLockState()
	rt.mu.Lock()
	defer rt.mu.Unlock()

	now := rt.now()
	rec, err := s.ensureSecurityLockLoadedLocked(ctx, s.DB, rt)
	if err != nil {
		return SecurityLockStatus{}, err
	}

	if rec.Enabled {
		if rt.locked {
			return SecurityLockStatus{}, rpc.Error("APP_LOCKED", "应用当前处于锁定状态，请先解锁后再修改锁屏配置")
		}
		if !rt.lockoutUntil.IsZero() && now.Before(rt.lockoutUntil) {
			return SecurityLockStatus{}, rpc.Error("APP_LOCKED", "主密码验证失败次数过多，请等待冷却时间结束后再试")
		}
		if in.CurrentPassword == "" {
			return SecurityLockStatus{}, rpc.Error("AUTH_FAILED", "修改或关闭主密码锁屏时必须提供当前主密码")
		}
		ok, err := verifySecurityLockPassword(in.CurrentPassword, rec)
		if err != nil {
			return SecurityLockStatus{}, err
		}
		if !ok {
			return SecurityLockStatus{}, rpc.Error("AUTH_FAILED", "当前主密码不正确")
		}
	}

	var next securityLockRecord
	if !in.Enabled {
		next = securityLockRecord{
			Enabled:        false,
			IdleTimeoutMin: 0,
			UpdatedAt:      nowUTC(),
		}
	} else {
		idleTimeoutMin := rec.IdleTimeoutMin
		if !rec.Enabled {
			idleTimeoutMin = 0
		}
		if in.IdleTimeoutMin != nil {
			idleTimeoutMin = *in.IdleTimeoutMin
		}

		saltB64, hashB64 := rec.SaltBase64, rec.HashBase64
		if !rec.Enabled || in.NewPassword != "" {
			if err := validateNewMasterPassword(in.NewPassword); err != nil {
				return SecurityLockStatus{}, err
			}
			saltB64, hashB64, err = hashSecurityLockPassword(in.NewPassword)
			if err != nil {
				return SecurityLockStatus{}, err
			}
		}
		next = securityLockRecord{
			Enabled:        true,
			IdleTimeoutMin: idleTimeoutMin,
			SaltBase64:     saltB64,
			HashBase64:     hashB64,
			UpdatedAt:      nowUTC(),
		}
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return SecurityLockStatus{}, err
	}
	defer tx.Rollback()
	if err := writeSecurityLockRecord(ctx, tx, next); err != nil {
		return SecurityLockStatus{}, err
	}
	if err := tx.Commit(); err != nil {
		return SecurityLockStatus{}, err
	}

	rt.initialized = true
	rt.locked = false
	rt.failedAttempts = 0
	rt.lockoutUntil = time.Time{}
	return buildSecurityLockStatus(next, rt, now), nil
}

// LockApp enters the locked state when master-password lock is enabled and immediately
// wipes all in-memory session credentials via ClearAllSessionSecrets.
// If master-password lock is not enabled, it returns (false, 0, nil) without clearing secrets.
func (s *Store) LockApp(ctx context.Context) (locked bool, clearedSecrets int, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rt := s.securityLockState()
	rt.mu.Lock()
	defer rt.mu.Unlock()

	rec, err := s.ensureSecurityLockLoadedLocked(ctx, s.DB, rt)
	if err != nil {
		return false, 0, err
	}
	if !rec.Enabled {
		return false, 0, nil
	}
	rt.locked = true
	cleared := s.ClearAllSessionSecrets()
	return true, cleared, nil
}

// UnlockApp verifies password against the persisted Argon2id hash using constant-time comparison
// and enforces exponential step backoff on repeated failures:
// 5th consecutive failure triggers a 30-second lockout; 10th (and every 5th thereafter) triggers a 5-minute lockout.
// Successful unlock clears the failure counter and unlocks the application.
func (s *Store) UnlockApp(ctx context.Context, password string) (unlocked bool, remainingAttempts int, lockoutUntil string, err error) {
	if ctx == nil {
		ctx = context.Background()
	}
	rt := s.securityLockState()
	rt.mu.Lock()
	defer rt.mu.Unlock()

	rec, err := s.ensureSecurityLockLoadedLocked(ctx, s.DB, rt)
	if err != nil {
		return false, 0, "", err
	}
	if !rec.Enabled {
		rt.locked = false
		rt.failedAttempts = 0
		rt.lockoutUntil = time.Time{}
		return true, 0, "", nil
	}

	now := rt.now()
	if !rt.lockoutUntil.IsZero() && now.Before(rt.lockoutUntil) {
		return false, 0, rt.lockoutUntil.UTC().Format(time.RFC3339), nil
	}
	if !rt.lockoutUntil.IsZero() && !now.Before(rt.lockoutUntil) {
		rt.lockoutUntil = time.Time{}
	}

	matched := false
	if password != "" && len(password) <= securityLockMaxPasswordBytes && utf8.ValidString(password) {
		matched, err = verifySecurityLockPassword(password, rec)
		if err != nil {
			return false, 0, "", err
		}
	}
	if matched {
		rt.locked = false
		rt.failedAttempts = 0
		rt.lockoutUntil = time.Time{}
		return true, 0, "", nil
	}

	rt.failedAttempts++
	if rt.failedAttempts%securityLockAttemptsPerStep == 0 {
		backoff := securityLockShortLockout
		if rt.failedAttempts >= 2*securityLockAttemptsPerStep {
			backoff = securityLockLongLockout
		}
		rt.lockoutUntil = now.Add(backoff)
		return false, 0, rt.lockoutUntil.UTC().Format(time.RFC3339), nil
	}
	rem := securityLockAttemptsPerStep - (rt.failedAttempts % securityLockAttemptsPerStep)
	return false, rem, "", nil
}
