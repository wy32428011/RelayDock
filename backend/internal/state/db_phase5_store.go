package state

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	// DbWorkspaceSyncModeDisabled disables automatic/manual remote workspace synchronization.
	DbWorkspaceSyncModeDisabled = "disabled"
	// DbWorkspaceSyncModeGitDir synchronizes workspace bundles into a local/Git-tracked directory.
	DbWorkspaceSyncModeGitDir = "git_dir"
	// DbWorkspaceSyncModeWebDAV synchronizes workspace bundles against a WebDAV endpoint.
	DbWorkspaceSyncModeWebDAV = "webdav"
	// DbWorkspaceSyncModeS3 synchronizes workspace bundles against an S3-compatible object store.
	DbWorkspaceSyncModeS3 = "s3"

	// SecretOwnerDbWorkspaceSync identifies secret_refs entries owned by the workspace sync configuration.
	SecretOwnerDbWorkspaceSync = "db_workspace_sync"
	// DbWorkspaceSyncOwnerID is the singleton owner_id in secret_refs for workspace sync secrets.
	DbWorkspaceSyncOwnerID = "default"
	// SecretSlotWorkspaceAuth is the secret_refs slot for WebDAV password/token or S3 secret key.
	SecretSlotWorkspaceAuth = "auth_secret"
	// SecretSlotWorkspacePassphrase is the secret_refs slot for remote bundle encryption passphrase.
	SecretSlotWorkspacePassphrase = "passphrase"

	dbWorkspaceSyncPreferenceKey = "db.workspace.sync.v1"
)

// ValidDbWorkspaceSyncMode reports whether mode is a recognized workspace sync mode.
func ValidDbWorkspaceSyncMode(mode string) bool {
	switch mode {
	case DbWorkspaceSyncModeDisabled, DbWorkspaceSyncModeGitDir, DbWorkspaceSyncModeWebDAV, DbWorkspaceSyncModeS3:
		return true
	default:
		return false
	}
}

// DbWorkspaceSyncConfig stores workspace collaborative sync configuration.
// AuthSecretRef and PassphraseRef remain strictly internal and are never serialized to RPC JSON.
type DbWorkspaceSyncConfig struct {
	Mode           string `json:"mode"`
	GitDir         string `json:"gitDir,omitempty"`
	WebDAVURL      string `json:"webdavUrl,omitempty"`
	WebDAVUser     string `json:"webdavUser,omitempty"`
	S3Endpoint     string `json:"s3Endpoint,omitempty"`
	S3Region       string `json:"s3Region,omitempty"`
	S3Bucket       string `json:"s3Bucket,omitempty"`
	S3Prefix       string `json:"s3Prefix,omitempty"`
	S3AccessKey    string `json:"s3AccessKey,omitempty"`
	EncryptRemote  bool   `json:"encryptRemote"`
	IncludeSecrets bool   `json:"includeSecrets"`
	LastSyncedAt   string `json:"lastSyncedAt,omitempty"`
	LastStatus     string `json:"lastStatus,omitempty"`
	HasAuthSecret  bool   `json:"hasAuthSecret"`
	HasPassphrase  bool   `json:"hasPassphrase"`

	AuthSecretRef string `json:"-"`
	PassphraseRef string `json:"-"`
}

// dbWorkspaceSyncRecord is the internal JSON representation stored in preferences[db.workspace.sync.v1].
// It stores only non-sensitive metadata and opaque vault/session secret references, never plaintext secrets.
type dbWorkspaceSyncRecord struct {
	Mode           string `json:"mode"`
	GitDir         string `json:"gitDir,omitempty"`
	WebDAVURL      string `json:"webdavUrl,omitempty"`
	WebDAVUser     string `json:"webdavUser,omitempty"`
	S3Endpoint     string `json:"s3Endpoint,omitempty"`
	S3Region       string `json:"s3Region,omitempty"`
	S3Bucket       string `json:"s3Bucket,omitempty"`
	S3Prefix       string `json:"s3Prefix,omitempty"`
	S3AccessKey    string `json:"s3AccessKey,omitempty"`
	EncryptRemote  bool   `json:"encryptRemote"`
	IncludeSecrets bool   `json:"includeSecrets"`
	LastSyncedAt   string `json:"lastSyncedAt,omitempty"`
	LastStatus     string `json:"lastStatus,omitempty"`
	AuthSecretRef  string `json:"authSecretRef,omitempty"`
	PassphraseRef  string `json:"passphraseRef,omitempty"`
}

func defaultDbWorkspaceSyncRecord() dbWorkspaceSyncRecord {
	return dbWorkspaceSyncRecord{
		Mode:          DbWorkspaceSyncModeDisabled,
		EncryptRemote: true,
	}
}

func (r dbWorkspaceSyncRecord) toConfig() DbWorkspaceSyncConfig {
	return DbWorkspaceSyncConfig{
		Mode:           r.Mode,
		GitDir:         r.GitDir,
		WebDAVURL:      r.WebDAVURL,
		WebDAVUser:     r.WebDAVUser,
		S3Endpoint:     r.S3Endpoint,
		S3Region:       r.S3Region,
		S3Bucket:       r.S3Bucket,
		S3Prefix:       r.S3Prefix,
		S3AccessKey:    r.S3AccessKey,
		EncryptRemote:  r.EncryptRemote,
		IncludeSecrets: r.IncludeSecrets,
		LastSyncedAt:   r.LastSyncedAt,
		LastStatus:     r.LastStatus,
		AuthSecretRef:  r.AuthSecretRef,
		PassphraseRef:  r.PassphraseRef,
	}
}

func isSafePersistedSecretRef(ref string) bool {
	return ref == "" || validRef(ref) || IsSessionSecretRef(ref)
}

func loadDbWorkspaceSyncRecord(ctx context.Context, q queryer) (dbWorkspaceSyncRecord, bool, error) {
	var raw string
	err := q.QueryRowContext(ctx, `SELECT value FROM preferences WHERE key=?`, dbWorkspaceSyncPreferenceKey).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return defaultDbWorkspaceSyncRecord(), false, nil
	}
	if err != nil {
		return dbWorkspaceSyncRecord{}, false, err
	}
	var rec dbWorkspaceSyncRecord
	if err := json.Unmarshal([]byte(raw), &rec); err != nil {
		return dbWorkspaceSyncRecord{}, true, rpc.Error("STATE_VERIFY", "工作区同步配置数据损坏，请重新保存同步配置")
	}
	if !ValidDbWorkspaceSyncMode(rec.Mode) {
		rec.Mode = DbWorkspaceSyncModeDisabled
	}
	if !isSafePersistedSecretRef(rec.AuthSecretRef) {
		rec.AuthSecretRef = ""
	}
	if !isSafePersistedSecretRef(rec.PassphraseRef) {
		rec.PassphraseRef = ""
	}
	return rec, true, nil
}

func writeDbWorkspaceSyncRecord(ctx context.Context, tx *sql.Tx, rec dbWorkspaceSyncRecord) error {
	if !isSafePersistedSecretRef(rec.AuthSecretRef) || !isSafePersistedSecretRef(rec.PassphraseRef) {
		return rpc.Error("STATE_VERIFY", "工作区同步凭据引用格式无效，已拒绝持久化")
	}
	encoded, err := json.Marshal(rec)
	if err != nil {
		return err
	}
	return writePreference(ctx, tx, dbWorkspaceSyncPreferenceKey, string(encoded))
}

func normalizeWorkspaceSyncURL(raw, label string) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", nil
	}
	if containsProfileSecretLeakPattern(trimmed) {
		return "", rpc.Error("BAD_PARAMS", label+" 禁止内嵌明文密码、令牌或凭据信息")
	}
	u, err := normalizeURL(trimmed, false)
	if err != nil {
		return "", rpc.Error("BAD_PARAMS", label+" 无效；请使用有效的 HTTP/HTTPS 地址，不要在 URL 中内嵌用户名、密码、令牌、查询参数或片段")
	}
	return urlString(u), nil
}

func (s *Store) populateDbWorkspaceSyncSecretsLocked(cfg *DbWorkspaceSyncConfig) {
	cfg.HasAuthSecret = s.hasSecretLocked(cfg.AuthSecretRef)
	cfg.HasPassphrase = s.hasSecretLocked(cfg.PassphraseRef)
}

// GetDbWorkspaceSyncConfig returns the persisted workspace sync configuration with live
// HasAuthSecret and HasPassphrase flags. When unconfigured, it returns safe defaults
// (mode: "disabled", encryptRemote: true).
func (s *Store) GetDbWorkspaceSyncConfig(ctx context.Context) (DbWorkspaceSyncConfig, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	defer func() { <-s.secretGate }()

	rec, _, err := loadDbWorkspaceSyncRecord(ctx, s.DB)
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	cfg := rec.toConfig()
	s.populateDbWorkspaceSyncSecretsLocked(&cfg)
	return cfg, nil
}

// SaveDbWorkspaceSyncConfig validates and persists the workspace sync configuration in
// preferences[db.workspace.sync.v1], atomically binds/replaces/clears the auth_secret and
// passphrase slots in secret_refs inside a single write transaction, and collects retired vault_gc entries.
func (s *Store) SaveDbWorkspaceSyncConfig(ctx context.Context, cfg DbWorkspaceSyncConfig, authPatch, passPatch SecretPatch) (DbWorkspaceSyncConfig, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	cfg.Mode = strings.ToLower(strings.TrimSpace(cfg.Mode))
	cfg.GitDir = strings.TrimSpace(cfg.GitDir)
	cfg.WebDAVURL = strings.TrimSpace(cfg.WebDAVURL)
	cfg.WebDAVUser = strings.TrimSpace(cfg.WebDAVUser)
	cfg.S3Endpoint = strings.TrimSpace(cfg.S3Endpoint)
	cfg.S3Region = strings.TrimSpace(cfg.S3Region)
	cfg.S3Bucket = strings.TrimSpace(cfg.S3Bucket)
	cfg.S3Prefix = strings.TrimSpace(cfg.S3Prefix)
	cfg.S3AccessKey = strings.TrimSpace(cfg.S3AccessKey)
	cfg.LastSyncedAt = strings.TrimSpace(cfg.LastSyncedAt)
	cfg.LastStatus = strings.TrimSpace(cfg.LastStatus)
	// Never trust caller-supplied internal refs or derived flags.
	cfg.AuthSecretRef = ""
	cfg.PassphraseRef = ""
	cfg.HasAuthSecret = false
	cfg.HasPassphrase = false

	if !ValidDbWorkspaceSyncMode(cfg.Mode) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "工作区同步模式无效，仅支持 disabled/git_dir/webdav/s3")
	}
	if !validText(cfg.GitDir, 4096, false) || reProfileURICredential.MatchString(cfg.GitDir) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "同步目录路径无效，禁止包含控制字符或内嵌凭据的 URL")
	}
	if !validText(cfg.WebDAVUser, 256, false) || reProfileURICredential.MatchString(cfg.WebDAVUser) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "WebDAV 用户名无效")
	}
	if !validText(cfg.S3Region, 128, false) || strings.ContainsAny(cfg.S3Region, "/\\?#@ \t") {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "S3 区域标识无效")
	}
	if !validText(cfg.S3Bucket, 256, false) || strings.ContainsAny(cfg.S3Bucket, "/\\?#@ \t") {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "S3 存储桶名称无效")
	}
	if !validText(cfg.S3Prefix, 1024, false) || strings.ContainsAny(cfg.S3Prefix, "\\?#") || reProfileURICredential.MatchString(cfg.S3Prefix) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "S3 对象前缀无效")
	}
	if !validText(cfg.S3AccessKey, 256, false) || strings.ContainsAny(cfg.S3AccessKey, " \t") || reProfileURICredential.MatchString(cfg.S3AccessKey) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "S3 Access Key 无效")
	}
	if !validText(cfg.LastSyncedAt, 64, false) || !validText(cfg.LastStatus, 512, false) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "工作区同步状态元信息无效")
	}

	normalizedWebDAV, err := normalizeWorkspaceSyncURL(cfg.WebDAVURL, "WebDAV 地址")
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	normalizedS3, err := normalizeWorkspaceSyncURL(cfg.S3Endpoint, "S3 端点地址")
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	cfg.WebDAVURL = normalizedWebDAV
	cfg.S3Endpoint = normalizedS3

	switch cfg.Mode {
	case DbWorkspaceSyncModeGitDir:
		if cfg.GitDir == "" {
			return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "Git/本地目录同步模式必须指定同步目录路径")
		}
	case DbWorkspaceSyncModeWebDAV:
		if cfg.WebDAVURL == "" {
			return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "WebDAV 同步模式必须指定有效的 WebDAV 服务地址")
		}
	case DbWorkspaceSyncModeS3:
		if cfg.S3Bucket == "" {
			return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "S3 同步模式必须指定存储桶名称")
		}
		if cfg.S3Endpoint == "" && cfg.S3Region == "" {
			return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "S3 同步模式必须指定服务端点或区域")
		}
	}

	if authPatch.Mode == SecretReplace && passPatch.Mode == SecretReplace &&
		authPatch.Ref != "" && authPatch.Ref == passPatch.Ref {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "认证密钥与加密口令不能复用同一凭据引用")
	}

	if err := acquire(ctx, s.secretGate); err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	defer func() { <-s.secretGate }()
	defer s.collectSecrets(ctx)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	defer tx.Rollback()

	existing, exists, err := loadDbWorkspaceSyncRecord(ctx, tx)
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	if exists {
		if cfg.LastSyncedAt == "" {
			cfg.LastSyncedAt = existing.LastSyncedAt
		}
		if cfg.LastStatus == "" {
			cfg.LastStatus = existing.LastStatus
		}
	}

	if (authPatch.Mode == SecretReplace && authPatch.Ref != "" && passPatch.Mode == SecretKeep && authPatch.Ref == existing.PassphraseRef) ||
		(passPatch.Mode == SecretReplace && passPatch.Ref != "" && authPatch.Mode == SecretKeep && passPatch.Ref == existing.AuthSecretRef) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "认证密钥与加密口令不能复用同一凭据引用")
	}

	newAuthRef, clearAuthSess, err := s.applySecretPatchTx(
		tx, SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, SecretSlotWorkspaceAuth, existing.AuthSecretRef, authPatch,
	)
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	newPassRef, clearPassSess, err := s.applySecretPatchTx(
		tx, SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, SecretSlotWorkspacePassphrase, existing.PassphraseRef, passPatch,
	)
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}

	rec := dbWorkspaceSyncRecord{
		Mode:           cfg.Mode,
		GitDir:         cfg.GitDir,
		WebDAVURL:      cfg.WebDAVURL,
		WebDAVUser:     cfg.WebDAVUser,
		S3Endpoint:     cfg.S3Endpoint,
		S3Region:       cfg.S3Region,
		S3Bucket:       cfg.S3Bucket,
		S3Prefix:       cfg.S3Prefix,
		S3AccessKey:    cfg.S3AccessKey,
		EncryptRemote:  cfg.EncryptRemote,
		IncludeSecrets: cfg.IncludeSecrets,
		LastSyncedAt:   cfg.LastSyncedAt,
		LastStatus:     cfg.LastStatus,
		AuthSecretRef:  newAuthRef,
		PassphraseRef:  newPassRef,
	}
	if err := writeDbWorkspaceSyncRecord(ctx, tx, rec); err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbWorkspaceSyncConfig{}, err
	}

	if clearAuthSess {
		s.ClearSessionSecretSlot(SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, SecretSlotWorkspaceAuth)
	}
	if clearPassSess {
		s.ClearSessionSecretSlot(SecretOwnerDbWorkspaceSync, DbWorkspaceSyncOwnerID, SecretSlotWorkspacePassphrase)
	}

	out := rec.toConfig()
	s.populateDbWorkspaceSyncSecretsLocked(&out)
	return out, nil
}

// UpdateDbWorkspaceSyncStatus updates lastSyncedAt and lastStatus while preserving all
// existing sync configuration fields and bound secret references.
func (s *Store) UpdateDbWorkspaceSyncStatus(ctx context.Context, lastSyncedAt, lastStatus string) (DbWorkspaceSyncConfig, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	lastSyncedAt = strings.TrimSpace(lastSyncedAt)
	lastStatus = strings.TrimSpace(lastStatus)
	if !validText(lastSyncedAt, 64, false) || !validText(lastStatus, 512, false) {
		return DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "工作区同步状态元信息无效")
	}

	if err := acquire(ctx, s.secretGate); err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	defer func() { <-s.secretGate }()

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	defer tx.Rollback()

	rec, _, err := loadDbWorkspaceSyncRecord(ctx, tx)
	if err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	if lastSyncedAt != "" {
		rec.LastSyncedAt = lastSyncedAt
	}
	if lastStatus != "" {
		rec.LastStatus = lastStatus
	}
	if err := writeDbWorkspaceSyncRecord(ctx, tx, rec); err != nil {
		return DbWorkspaceSyncConfig{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbWorkspaceSyncConfig{}, err
	}

	out := rec.toConfig()
	s.populateDbWorkspaceSyncSecretsLocked(&out)
	return out, nil
}
