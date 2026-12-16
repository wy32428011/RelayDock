package state

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	// MaxDbQueryHistory is the rolling retention limit for db_query_history.
	MaxDbQueryHistory = 500
	// MaxDbJobLogRows is the per-job log retention limit before advancing log_floor.
	MaxDbJobLogRows = 5000
	// DbJobLogPage is the maximum number of log lines returned per GetDbJobDetail page.
	DbJobLogPage = 160

	DbJobStateQueued      = "queued"
	DbJobStatePreflight   = "preflight"
	DbJobStateRunning     = "running"
	DbJobStateVerifying   = "verifying"
	DbJobStateCancelling  = "cancelling"
	DbJobStateSucceeded   = "succeeded"
	DbJobStateWarning     = "succeeded_with_warning"
	DbJobStateFailed      = "failed"
	DbJobStateCancelled   = "cancelled"
	DbJobStateInterrupted = "interrupted"

	secretOwnerDbConnection   = "db_connection"
	secretOwnerDbSshTunnel    = "db_ssh_tunnel"
	secretSlotDbProxyPassword = "proxy_password"
)

func nowUTC() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func boolToInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

func nullableString(s string) sql.NullString {
	if s == "" {
		return sql.NullString{}
	}
	return sql.NullString{String: s, Valid: true}
}

func rawJSONToString(raw json.RawMessage, maxBytes int) (string, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return "", nil
	}
	if len(trimmed) > maxBytes || !json.Valid([]byte(trimmed)) {
		return "", rpc.Error("BAD_PARAMS", "JSON 配置字段无效或超出大小限制")
	}
	return trimmed, nil
}

func stringToRawJSON(s string) json.RawMessage {
	if strings.TrimSpace(s) == "" {
		return nil
	}
	return json.RawMessage(s)
}

func validDbEngine(engine string) bool {
	if len(engine) < 2 || len(engine) > 32 {
		return false
	}
	for i, c := range engine {
		if i == 0 && !(c >= 'a' && c <= 'z') {
			return false
		}
		if !(c >= 'a' && c <= 'z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return false
		}
	}
	return true
}

func validTransportMode(mode string) bool {
	switch mode {
	case "direct", "relaydock_host", "standalone_ssh", "http_tunnel":
		return true
	default:
		return false
	}
}

func validTlsMode(mode string) bool {
	switch mode {
	case "disabled", "preferred", "required", "verify-ca", "verify-full":
		return true
	default:
		return false
	}
}

func validEnvTag(tag string) bool {
	switch tag {
	case "", "dev", "test", "staging", "prod":
		return true
	default:
		return false
	}
}

func truncateUTF8(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}

// IsDbJobActiveState reports whether a db_jobs state is non-terminal.
func IsDbJobActiveState(state string) bool {
	switch state {
	case DbJobStateQueued, DbJobStatePreflight, DbJobStateRunning, DbJobStateVerifying, DbJobStateCancelling:
		return true
	default:
		return false
	}
}

// ValidDbJobState reports whether state is a recognized db_jobs lifecycle state.
func ValidDbJobState(state string) bool {
	if IsDbJobActiveState(state) {
		return true
	}
	switch state {
	case DbJobStateSucceeded, DbJobStateWarning, DbJobStateFailed, DbJobStateCancelled, DbJobStateInterrupted:
		return true
	default:
		return false
	}
}

// --- db_groups ---

// DbGroup organizes database connections in a tree hierarchy.
type DbGroup struct {
	ID        string `json:"id"`
	ParentID  string `json:"parentId,omitempty"`
	Name      string `json:"name"`
	Color     string `json:"color,omitempty"`
	SortOrder int    `json:"sortOrder"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

const dbGroupColumns = `id, parent_id, name, color, sort_order, created_at, updated_at`

func scanDbGroup(row scanner) (DbGroup, error) {
	var g DbGroup
	var parent sql.NullString
	err := row.Scan(&g.ID, &parent, &g.Name, &g.Color, &g.SortOrder, &g.CreatedAt, &g.UpdatedAt)
	if parent.Valid {
		g.ParentID = parent.String
	}
	return g, err
}

func (s *Store) ListDbGroups(ctx context.Context) ([]DbGroup, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT `+dbGroupColumns+` FROM db_groups ORDER BY sort_order, name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbGroup{}
	for rows.Next() {
		g, err := scanDbGroup(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (s *Store) GetDbGroup(ctx context.Context, id string) (DbGroup, error) {
	if !validID(id) {
		return DbGroup{}, rpc.Error("BAD_PARAMS", "分组 ID 无效")
	}
	g, err := scanDbGroup(s.DB.QueryRowContext(ctx, `SELECT `+dbGroupColumns+` FROM db_groups WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbGroup{}, rpc.Error("DB_NOT_FOUND", "数据库分组不存在或已删除")
	}
	return g, err
}

func (s *Store) SaveDbGroup(ctx context.Context, g DbGroup) (DbGroup, error) {
	if g.ID == "" {
		g.ID = rpc.ID()
	}
	g.Name = strings.TrimSpace(g.Name)
	g.Color = strings.TrimSpace(g.Color)
	g.ParentID = strings.TrimSpace(g.ParentID)
	if !validID(g.ID) || g.Name == "" || !validText(g.Name, 160, false) || !validText(g.Color, 64, false) {
		return DbGroup{}, rpc.Error("BAD_PARAMS", "数据库分组名称或属性无效")
	}
	if g.ParentID != "" {
		if !validID(g.ParentID) || g.ParentID == g.ID {
			return DbGroup{}, rpc.Error("BAD_PARAMS", "上级分组无效，不能指向自身")
		}
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbGroup{}, err
	}
	defer tx.Rollback()

	if g.ParentID != "" {
		// Prevent cycles in parent hierarchy.
		cur := g.ParentID
		for depth := 0; cur != ""; depth++ {
			if depth > 64 {
				return DbGroup{}, rpc.Error("BAD_PARAMS", "分组层级过深或存在循环引用")
			}
			if cur == g.ID {
				return DbGroup{}, rpc.Error("BAD_PARAMS", "分组不能形成循环嵌套")
			}
			var next sql.NullString
			err := tx.QueryRowContext(ctx, `SELECT parent_id FROM db_groups WHERE id=?`, cur).Scan(&next)
			if errors.Is(err, sql.ErrNoRows) {
				return DbGroup{}, rpc.Error("DB_NOT_FOUND", "指定的上级分组不存在")
			}
			if err != nil {
				return DbGroup{}, err
			}
			if !next.Valid {
				break
			}
			cur = next.String
		}
	}

	ts := nowUTC()
	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_groups WHERE id=?`, g.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbGroup{}, err
	}
	if existingCreated != "" {
		g.CreatedAt = existingCreated
	} else {
		g.CreatedAt = ts
	}
	g.UpdatedAt = ts

	result, err := tx.ExecContext(ctx, `INSERT INTO db_groups (`+dbGroupColumns+`) VALUES (?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id, name=excluded.name,
		color=excluded.color, sort_order=excluded.sort_order, updated_at=excluded.updated_at`,
		g.ID, nullableString(g.ParentID), g.Name, g.Color, g.SortOrder, g.CreatedAt, g.UpdatedAt)
	if err := requireOne(result, err); err != nil {
		return DbGroup{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbGroup{}, err
	}
	return g, nil
}

func (s *Store) DeleteDbGroup(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "分组 ID 无效")
	}
	_, err := s.DB.ExecContext(ctx, `DELETE FROM db_groups WHERE id=?`, id)
	return err
}

// --- db_ssh_tunnels ---

// DbSshTunnel stores a standalone SSH jump-host definition (never exposing CredentialRef via JSON).
type DbSshTunnel struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Address         string `json:"address"`
	Port            int    `json:"port"`
	Username        string `json:"username"`
	Auth            string `json:"auth"`
	Fingerprint     string `json:"fingerprint"`
	CredentialRef   string `json:"-"`
	CredentialReady bool   `json:"credentialReady"`
	LastSeen        string `json:"lastSeen,omitempty"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
}

const dbSshTunnelColumns = `id, name, address, port, username, auth, fingerprint, credential_ref, last_seen, created_at, updated_at`

func scanDbSshTunnel(row scanner) (DbSshTunnel, error) {
	var t DbSshTunnel
	err := row.Scan(&t.ID, &t.Name, &t.Address, &t.Port, &t.Username, &t.Auth,
		&t.Fingerprint, &t.CredentialRef, &t.LastSeen, &t.CreatedAt, &t.UpdatedAt)
	return t, err
}

func validDbSshTunnel(t DbSshTunnel) bool {
	return validID(t.ID) && t.Name != "" && validText(t.Name, 240, false) &&
		t.Address != "" && validText(t.Address, 512, false) && !strings.ContainsAny(t.Address, "/\\@?# ") &&
		t.Port >= 1 && t.Port <= 65535 &&
		t.Username != "" && validText(t.Username, 256, false) &&
		(t.Auth == "password" || t.Auth == "key") &&
		validText(t.Fingerprint, 256, false) && validText(t.LastSeen, 64, false)
}

func (s *Store) ListDbSshTunnels(ctx context.Context) ([]DbSshTunnel, error) {
	if err := acquire(ctx, s.secretGate); err != nil {
		return nil, err
	}
	defer func() { <-s.secretGate }()
	rows, err := s.DB.QueryContext(ctx, `SELECT `+dbSshTunnelColumns+` FROM db_ssh_tunnels ORDER BY name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []DbSshTunnel{}
	for rows.Next() {
		t, err := scanDbSshTunnel(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range items {
		items[i].CredentialReady = s.hasSecretLocked(items[i].CredentialRef)
	}
	return items, nil
}

func (s *Store) GetDbSshTunnel(ctx context.Context, id string) (DbSshTunnel, error) {
	if !validID(id) {
		return DbSshTunnel{}, rpc.Error("BAD_PARAMS", "SSH 隧道 ID 无效")
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return DbSshTunnel{}, err
	}
	defer func() { <-s.secretGate }()
	t, err := scanDbSshTunnel(s.DB.QueryRowContext(ctx, `SELECT `+dbSshTunnelColumns+` FROM db_ssh_tunnels WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbSshTunnel{}, rpc.Error("DB_NOT_FOUND", "独立 SSH 隧道配置不存在或已删除")
	}
	if err != nil {
		return DbSshTunnel{}, err
	}
	t.CredentialReady = s.hasSecretLocked(t.CredentialRef)
	return t, nil
}

func (s *Store) SaveDbSshTunnel(ctx context.Context, t DbSshTunnel, credPatch SecretPatch) (DbSshTunnel, error) {
	if t.ID == "" {
		t.ID = rpc.ID()
	}
	t.Name = strings.TrimSpace(t.Name)
	t.Address = strings.TrimSpace(t.Address)
	t.Username = strings.TrimSpace(t.Username)
	t.Fingerprint = strings.TrimSpace(t.Fingerprint)
	if !validDbSshTunnel(t) {
		return DbSshTunnel{}, rpc.Error("BAD_PARAMS", "独立 SSH 隧道参数无效")
	}

	if err := acquire(ctx, s.secretGate); err != nil {
		return DbSshTunnel{}, err
	}
	defer func() { <-s.secretGate }()
	defer s.collectSecrets(ctx)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbSshTunnel{}, err
	}
	defer tx.Rollback()

	var existingCreated, existingRef string
	err = tx.QueryRowContext(ctx, `SELECT created_at, credential_ref FROM db_ssh_tunnels WHERE id=?`, t.ID).Scan(&existingCreated, &existingRef)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbSshTunnel{}, err
	}
	newRef, clearSession, err := s.applySecretPatchTx(tx, secretOwnerDbSshTunnel, t.ID, "credential", existingRef, credPatch)
	if err != nil {
		return DbSshTunnel{}, err
	}
	t.CredentialRef = newRef

	ts := nowUTC()
	if existingCreated != "" {
		t.CreatedAt = existingCreated
	} else {
		t.CreatedAt = ts
	}
	t.UpdatedAt = ts

	result, err := tx.ExecContext(ctx, `INSERT INTO db_ssh_tunnels (`+dbSshTunnelColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, address=excluded.address, port=excluded.port,
		username=excluded.username, auth=excluded.auth, fingerprint=excluded.fingerprint,
		credential_ref=excluded.credential_ref, last_seen=excluded.last_seen, updated_at=excluded.updated_at`,
		t.ID, t.Name, t.Address, t.Port, t.Username, t.Auth, t.Fingerprint, t.CredentialRef, t.LastSeen, t.CreatedAt, t.UpdatedAt)
	if err := requireOne(result, err); err != nil {
		return DbSshTunnel{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbSshTunnel{}, err
	}
	if clearSession {
		s.ClearSessionSecretSlot(secretOwnerDbSshTunnel, t.ID, "credential")
	}
	t.CredentialReady = s.hasSecretLocked(t.CredentialRef)
	return t, nil
}

func (s *Store) DeleteDbSshTunnel(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "SSH 隧道 ID 无效")
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return err
	}
	defer func() { <-s.secretGate }()
	defer s.collectSecrets(ctx)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	var count int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM db_connections WHERE ssh_tunnel_id=?`, id).Scan(&count); err != nil {
		return err
	}
	if count > 0 {
		return rpc.Error("DB_SSH_TUNNEL_IN_USE", fmt.Sprintf("该独立 SSH 隧道正被 %d 个数据库连接引用，请先解除绑定后再删除", count))
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_ssh_tunnels WHERE id=?`, id); err != nil {
		return err
	}
	if _, err := s.UnbindOwnerSecretsTx(tx, secretOwnerDbSshTunnel, id); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.ClearSessionSecrets(secretOwnerDbSshTunnel, id)
	return nil
}

// --- db_connections ---

// DbConnection represents a database connection profile persisted in state.db.
// Secret reference fields are never serialized to JSON.
type DbConnection struct {
	ID                   string          `json:"id"`
	GroupID              string          `json:"groupId,omitempty"`
	Name                 string          `json:"name"`
	Engine               string          `json:"engine"`
	DialectVariant       string          `json:"dialectVariant,omitempty"`
	Color                string          `json:"color,omitempty"`
	EnvTag               string          `json:"envTag,omitempty"`
	ReadOnly             bool            `json:"readOnly"`
	SafeMode             bool            `json:"safeMode"`
	Host                 string          `json:"host,omitempty"`
	Port                 int             `json:"port,omitempty"`
	DatabaseName         string          `json:"databaseName,omitempty"`
	FilePath             string          `json:"filePath,omitempty"`
	RemoteFilePath       string          `json:"remoteFilePath,omitempty"`
	Username             string          `json:"username,omitempty"`
	AuthMode             string          `json:"authMode,omitempty"`
	PasswordRef          string          `json:"-"`
	PasswordSet          bool            `json:"passwordSet"`
	TransportMode        string          `json:"transportMode"`
	SshHostID            string          `json:"sshHostId,omitempty"`
	SshTunnelID          string          `json:"sshTunnelId,omitempty"`
	TlsMode              string          `json:"tlsMode,omitempty"`
	TlsConfigJSON        json.RawMessage `json:"tlsConfig,omitempty"`
	TlsKeyPassRef        string          `json:"-"`
	TlsKeyPassSet        bool            `json:"tlsKeyPassSet,omitempty"`
	HttpTunnelURL        string          `json:"httpTunnelUrl,omitempty"`
	HttpTunnelConfigJSON json.RawMessage `json:"httpTunnelConfig,omitempty"`
	HttpTunnelAuthRef    string          `json:"-"`
	HttpTunnelAuthSet    bool            `json:"httpTunnelAuthSet,omitempty"`
	OptionsJSON          json.RawMessage `json:"options,omitempty"`
	SourceHostID         string          `json:"sourceHostId,omitempty"`
	SourceAppID          string          `json:"sourceAppId,omitempty"`
	SortOrder            int             `json:"sortOrder"`
	LastConnectedAt      string          `json:"lastConnectedAt,omitempty"`
	CreatedAt            string          `json:"createdAt"`
	UpdatedAt            string          `json:"updatedAt"`
}

// DbConnectionSecrets controls atomic secret binding updates for a DbConnection.
type DbConnectionSecrets struct {
	Password       SecretPatch
	TlsKeyPass     SecretPatch
	HttpTunnelAuth SecretPatch
	ProxyPassword  SecretPatch
}

const dbConnectionColumns = `id, group_id, name, engine, dialect_variant, color, env_tag,
	read_only, safe_mode, host, port, database_name, file_path, remote_file_path,
	username, auth_mode, password_ref, transport_mode, ssh_host_id, ssh_tunnel_id,
	tls_mode, tls_config_json, tls_key_pass_ref, http_tunnel_url, http_tunnel_config_json,
	http_tunnel_auth_ref, options_json, source_host_id, source_app_id, sort_order,
	last_connected_at, created_at, updated_at`

func scanDbConnection(row scanner) (DbConnection, error) {
	var c DbConnection
	var groupID, sshHostID, sshTunnelID sql.NullString
	var readOnly, safeMode int
	var tlsCfg, httpCfg, opts string
	err := row.Scan(
		&c.ID, &groupID, &c.Name, &c.Engine, &c.DialectVariant, &c.Color, &c.EnvTag,
		&readOnly, &safeMode, &c.Host, &c.Port, &c.DatabaseName, &c.FilePath, &c.RemoteFilePath,
		&c.Username, &c.AuthMode, &c.PasswordRef, &c.TransportMode, &sshHostID, &sshTunnelID,
		&c.TlsMode, &tlsCfg, &c.TlsKeyPassRef, &c.HttpTunnelURL, &httpCfg,
		&c.HttpTunnelAuthRef, &opts, &c.SourceHostID, &c.SourceAppID, &c.SortOrder,
		&c.LastConnectedAt, &c.CreatedAt, &c.UpdatedAt,
	)
	if err != nil {
		return DbConnection{}, err
	}
	if groupID.Valid {
		c.GroupID = groupID.String
	}
	if sshHostID.Valid {
		c.SshHostID = sshHostID.String
	}
	if sshTunnelID.Valid {
		c.SshTunnelID = sshTunnelID.String
	}
	c.ReadOnly = readOnly != 0
	c.SafeMode = safeMode != 0
	c.TlsConfigJSON = stringToRawJSON(tlsCfg)
	c.HttpTunnelConfigJSON = stringToRawJSON(httpCfg)
	c.OptionsJSON = stringToRawJSON(opts)
	return c, nil
}

func (s *Store) populateDbConnectionSecretsLocked(c *DbConnection) {
	c.PasswordSet = s.hasSecretLocked(c.PasswordRef)
	c.TlsKeyPassSet = s.hasSecretLocked(c.TlsKeyPassRef)
	c.HttpTunnelAuthSet = s.hasSecretLocked(c.HttpTunnelAuthRef)
}

func (s *Store) ListDbConnections(ctx context.Context) ([]DbConnection, error) {
	if err := acquire(ctx, s.secretGate); err != nil {
		return nil, err
	}
	defer func() { <-s.secretGate }()
	rows, err := s.DB.QueryContext(ctx, `SELECT `+dbConnectionColumns+` FROM db_connections ORDER BY sort_order, name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []DbConnection{}
	for rows.Next() {
		c, err := scanDbConnection(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range items {
		s.populateDbConnectionSecretsLocked(&items[i])
	}
	return items, nil
}

func (s *Store) GetDbConnection(ctx context.Context, id string) (DbConnection, error) {
	if !validID(id) {
		return DbConnection{}, rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return DbConnection{}, err
	}
	defer func() { <-s.secretGate }()
	c, err := scanDbConnection(s.DB.QueryRowContext(ctx, `SELECT `+dbConnectionColumns+` FROM db_connections WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbConnection{}, rpc.Error("DB_NOT_FOUND", "数据库连接不存在或已删除")
	}
	if err != nil {
		return DbConnection{}, err
	}
	s.populateDbConnectionSecretsLocked(&c)
	return c, nil
}

// ListHostDbConnections returns all database connections referencing hostID as their SSH tunnel host.
func (s *Store) ListHostDbConnections(ctx context.Context, hostID string) ([]HostConnectionRef, error) {
	if !validID(hostID) {
		return nil, rpc.Error("BAD_PARAMS", "主机 ID 无效")
	}
	return queryHostDbConnections(ctx, s.DB, hostID)
}

func (s *Store) SaveDbConnection(ctx context.Context, c DbConnection, secrets DbConnectionSecrets) (DbConnection, error) {
	if c.ID == "" {
		c.ID = rpc.ID()
	}
	c.Name = strings.TrimSpace(c.Name)
	c.Engine = strings.ToLower(strings.TrimSpace(c.Engine))
	c.DialectVariant = strings.TrimSpace(c.DialectVariant)
	c.Color = strings.TrimSpace(c.Color)
	c.EnvTag = strings.ToLower(strings.TrimSpace(c.EnvTag))
	c.Host = strings.TrimSpace(c.Host)
	c.DatabaseName = strings.TrimSpace(c.DatabaseName)
	c.FilePath = strings.TrimSpace(c.FilePath)
	c.RemoteFilePath = strings.TrimSpace(c.RemoteFilePath)
	c.Username = strings.TrimSpace(c.Username)
	c.AuthMode = strings.TrimSpace(c.AuthMode)
	c.TransportMode = strings.TrimSpace(c.TransportMode)
	if c.TransportMode == "" {
		c.TransportMode = "direct"
	}
	c.TlsMode = strings.TrimSpace(c.TlsMode)
	if c.TlsMode == "" {
		c.TlsMode = "preferred"
	}
	c.GroupID = strings.TrimSpace(c.GroupID)
	c.SshHostID = strings.TrimSpace(c.SshHostID)
	c.SshTunnelID = strings.TrimSpace(c.SshTunnelID)
	c.HttpTunnelURL = strings.TrimSpace(c.HttpTunnelURL)
	c.SourceHostID = strings.TrimSpace(c.SourceHostID)
	c.SourceAppID = strings.TrimSpace(c.SourceAppID)

	if !validID(c.ID) || c.Name == "" || !validText(c.Name, 240, false) ||
		!validDbEngine(c.Engine) || !validText(c.DialectVariant, 64, false) ||
		!validText(c.Color, 64, false) || !validEnvTag(c.EnvTag) ||
		!validText(c.Host, 512, false) || c.Port < 0 || c.Port > 65535 ||
		!validText(c.DatabaseName, 256, false) || !validText(c.FilePath, 4096, false) ||
		!validText(c.RemoteFilePath, 4096, false) || !validText(c.Username, 256, false) ||
		!validText(c.AuthMode, 64, false) || !validTransportMode(c.TransportMode) ||
		!validTlsMode(c.TlsMode) || !validText(c.HttpTunnelURL, 2048, false) ||
		!validText(c.SourceHostID, 128, false) || !validText(c.SourceAppID, 128, false) {
		return DbConnection{}, rpc.Error("BAD_PARAMS", "数据库连接配置参数无效")
	}
	if c.GroupID != "" && !validID(c.GroupID) {
		return DbConnection{}, rpc.Error("BAD_PARAMS", "分组 ID 无效")
	}
	if c.SshHostID != "" && !validID(c.SshHostID) {
		return DbConnection{}, rpc.Error("BAD_PARAMS", "关联主机 ID 无效")
	}
	if c.SshTunnelID != "" && !validID(c.SshTunnelID) {
		return DbConnection{}, rpc.Error("BAD_PARAMS", "独立 SSH 隧道 ID 无效")
	}
	if c.TransportMode == "relaydock_host" && c.SshHostID == "" {
		return DbConnection{}, rpc.Error("BAD_PARAMS", "复用主机 SSH 隧道模式必须指定关联主机")
	}
	if c.TransportMode == "standalone_ssh" && c.SshTunnelID == "" {
		return DbConnection{}, rpc.Error("BAD_PARAMS", "独立 SSH 隧道模式必须指定隧道配置")
	}
	if c.HttpTunnelURL != "" {
		if _, err := normalizeURL(c.HttpTunnelURL, false); err != nil {
			return DbConnection{}, rpc.Error("BAD_PARAMS", "HTTP 隧道地址无效，禁止在 URL 中嵌入密码或令牌")
		}
	}

	tlsCfgStr, err := rawJSONToString(c.TlsConfigJSON, 64*1024)
	if err != nil {
		return DbConnection{}, err
	}
	httpCfgStr, err := rawJSONToString(c.HttpTunnelConfigJSON, 64*1024)
	if err != nil {
		return DbConnection{}, err
	}
	optsStr, err := rawJSONToString(c.OptionsJSON, 64*1024)
	if err != nil {
		return DbConnection{}, err
	}
	if err := validateDbConnectionOptionsNoProxySecret(optsStr); err != nil {
		return DbConnection{}, err
	}

	if err := acquire(ctx, s.secretGate); err != nil {
		return DbConnection{}, err
	}
	defer func() { <-s.secretGate }()
	defer s.collectSecrets(ctx)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbConnection{}, err
	}
	defer tx.Rollback()

	var existingCreated, existingLastConn, oldPassRef, oldTlsRef, oldHttpRef string
	err = tx.QueryRowContext(ctx,
		`SELECT created_at, last_connected_at, password_ref, tls_key_pass_ref, http_tunnel_auth_ref FROM db_connections WHERE id=?`,
		c.ID).Scan(&existingCreated, &existingLastConn, &oldPassRef, &oldTlsRef, &oldHttpRef)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbConnection{}, err
	}
	var oldProxyRef string
	err = tx.QueryRowContext(ctx,
		`SELECT ref FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
		secretOwnerDbConnection, c.ID, secretSlotDbProxyPassword).Scan(&oldProxyRef)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbConnection{}, err
	}

	if secrets.ProxyPassword.Mode == SecretReplace && IsSessionSecretRef(secrets.ProxyPassword.Ref) {
		slotRef, _, ok := s.ReadSessionSecretBySlot(secretOwnerDbConnection, c.ID, secretSlotDbProxyPassword)
		if !ok || slotRef != secrets.ProxyPassword.Ref {
			return DbConnection{}, rpc.Error("AUTH_REQUIRED", "会话凭据无效或已过期，请重新录入")
		}
	}
	if err := ensureDistinctSecretRefs(
		resolvedPatchRef(oldPassRef, secrets.Password),
		resolvedPatchRef(oldTlsRef, secrets.TlsKeyPass),
		resolvedPatchRef(oldHttpRef, secrets.HttpTunnelAuth),
		resolvedPatchRef(oldProxyRef, secrets.ProxyPassword),
	); err != nil {
		return DbConnection{}, err
	}

	newPassRef, clearPassSess, err := s.applySecretPatchTx(tx, secretOwnerDbConnection, c.ID, "password", oldPassRef, secrets.Password)
	if err != nil {
		return DbConnection{}, err
	}
	newTlsRef, clearTlsSess, err := s.applySecretPatchTx(tx, secretOwnerDbConnection, c.ID, "tls_key_pass", oldTlsRef, secrets.TlsKeyPass)
	if err != nil {
		return DbConnection{}, err
	}
	newHttpRef, clearHttpSess, err := s.applySecretPatchTx(tx, secretOwnerDbConnection, c.ID, "http_tunnel_auth", oldHttpRef, secrets.HttpTunnelAuth)
	if err != nil {
		return DbConnection{}, err
	}
	_, clearProxySess, err := s.applySecretPatchTx(tx, secretOwnerDbConnection, c.ID, secretSlotDbProxyPassword, oldProxyRef, secrets.ProxyPassword)
	if err != nil {
		return DbConnection{}, err
	}

	c.PasswordRef = newPassRef
	c.TlsKeyPassRef = newTlsRef
	c.HttpTunnelAuthRef = newHttpRef
	c.TlsConfigJSON = stringToRawJSON(tlsCfgStr)
	c.HttpTunnelConfigJSON = stringToRawJSON(httpCfgStr)
	c.OptionsJSON = stringToRawJSON(optsStr)

	ts := nowUTC()
	if existingCreated != "" {
		c.CreatedAt = existingCreated
	} else {
		c.CreatedAt = ts
	}
	if c.LastConnectedAt == "" {
		c.LastConnectedAt = existingLastConn
	}
	c.UpdatedAt = ts

	result, err := tx.ExecContext(ctx, `INSERT INTO db_connections (`+dbConnectionColumns+`)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
			group_id=excluded.group_id, name=excluded.name, engine=excluded.engine,
			dialect_variant=excluded.dialect_variant, color=excluded.color, env_tag=excluded.env_tag,
			read_only=excluded.read_only, safe_mode=excluded.safe_mode, host=excluded.host,
			port=excluded.port, database_name=excluded.database_name, file_path=excluded.file_path,
			remote_file_path=excluded.remote_file_path, username=excluded.username, auth_mode=excluded.auth_mode,
			password_ref=excluded.password_ref, transport_mode=excluded.transport_mode,
			ssh_host_id=excluded.ssh_host_id, ssh_tunnel_id=excluded.ssh_tunnel_id,
			tls_mode=excluded.tls_mode, tls_config_json=excluded.tls_config_json,
			tls_key_pass_ref=excluded.tls_key_pass_ref, http_tunnel_url=excluded.http_tunnel_url,
			http_tunnel_config_json=excluded.http_tunnel_config_json,
			http_tunnel_auth_ref=excluded.http_tunnel_auth_ref, options_json=excluded.options_json,
			source_host_id=excluded.source_host_id, source_app_id=excluded.source_app_id,
			sort_order=excluded.sort_order, last_connected_at=excluded.last_connected_at,
			updated_at=excluded.updated_at`,
		c.ID, nullableString(c.GroupID), c.Name, c.Engine, c.DialectVariant, c.Color, c.EnvTag,
		boolToInt(c.ReadOnly), boolToInt(c.SafeMode), c.Host, c.Port, c.DatabaseName, c.FilePath, c.RemoteFilePath,
		c.Username, c.AuthMode, c.PasswordRef, c.TransportMode, nullableString(c.SshHostID), nullableString(c.SshTunnelID),
		c.TlsMode, tlsCfgStr, c.TlsKeyPassRef, c.HttpTunnelURL, httpCfgStr,
		c.HttpTunnelAuthRef, optsStr, c.SourceHostID, c.SourceAppID, c.SortOrder,
		c.LastConnectedAt, c.CreatedAt, c.UpdatedAt,
	)
	if err := requireOne(result, err); err != nil {
		return DbConnection{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbConnection{}, err
	}
	if clearPassSess {
		s.ClearSessionSecretSlot(secretOwnerDbConnection, c.ID, "password")
	}
	if clearTlsSess {
		s.ClearSessionSecretSlot(secretOwnerDbConnection, c.ID, "tls_key_pass")
	}
	if clearHttpSess {
		s.ClearSessionSecretSlot(secretOwnerDbConnection, c.ID, "http_tunnel_auth")
	}
	if clearProxySess {
		s.ClearSessionSecretSlot(secretOwnerDbConnection, c.ID, secretSlotDbProxyPassword)
	}
	s.populateDbConnectionSecretsLocked(&c)
	return c, nil
}

func validateDbConnectionOptionsNoProxySecret(optsStr string) error {
	if optsStr == "" {
		return nil
	}
	var root map[string]any
	if err := json.Unmarshal([]byte(optsStr), &root); err != nil {
		return nil
	}
	for k, v := range root {
		lk := strings.ToLower(strings.TrimSpace(k))
		switch lk {
		case "proxypassword", "proxy_password", "proxysecret", "proxy_secret", "proxypass", "proxy_pass":
			if v != nil {
				return rpc.Error("BAD_PARAMS", "代理密码禁止以明文写入连接选项 options_json，请通过独立代理凭据槽保存")
			}
		case "proxy":
			proxyObj, ok := v.(map[string]any)
			if !ok {
				continue
			}
			for pk, pv := range proxyObj {
				lpk := strings.ToLower(strings.TrimSpace(pk))
				switch lpk {
				case "password", "passwd", "pass", "proxypassword", "proxy_password", "secret", "passphrase", "token", "auth", "authorization":
					if pv != nil {
						return rpc.Error("BAD_PARAMS", "代理密码禁止以明文写入连接选项 options_json，请通过独立代理凭据槽保存")
					}
				case "host", "url", "address", "endpoint":
					if sv, ok := pv.(string); ok && (strings.Contains(sv, "@") || reProfileURICredential.MatchString(sv)) {
						return rpc.Error("BAD_PARAMS", "代理地址禁止内嵌明文用户名或密码")
					}
				}
			}
		}
	}
	return nil
}

func resolvedPatchRef(existingRef string, patch SecretPatch) string {
	switch patch.Mode {
	case SecretKeep:
		return existingRef
	case SecretReplace:
		return patch.Ref
	default:
		return ""
	}
}

func ensureDistinctSecretRefs(refs ...string) error {
	seen := make(map[string]struct{}, len(refs))
	for _, ref := range refs {
		if ref == "" {
			continue
		}
		if _, dup := seen[ref]; dup {
			return rpc.Error("BAD_PARAMS", "同一数据库连接的不同凭据槽位不能复用同一凭据引用")
		}
		seen[ref] = struct{}{}
	}
	return nil
}

// ReadDbConnectionProxySecret resolves the per-connection proxy password for connID from
// secret_refs (OS credential vault) or, when no vault secret is bound, from the in-memory
// session secret slot ("db_connection", connID, "proxy_password").
// It returns ("", false, nil) when no proxy password is configured.
func (s *Store) ReadDbConnectionProxySecret(ctx context.Context, connID string) (string, bool, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if !validID(connID) {
		return "", false, rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return "", false, err
	}
	defer func() { <-s.secretGate }()
	return s.readDbConnectionProxySecretLocked(ctx, connID)
}

func (s *Store) readDbConnectionProxySecretLocked(ctx context.Context, connID string) (string, bool, error) {
	var ref string
	err := s.DB.QueryRowContext(ctx,
		`SELECT ref FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
		secretOwnerDbConnection, connID, secretSlotDbProxyPassword).Scan(&ref)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", false, err
	}
	if err == nil && ref != "" {
		val, readErr := s.readVaultSecretLocked(ref)
		if readErr != nil {
			return "", false, readErr
		}
		if val == "" {
			return "", false, nil
		}
		return val, true, nil
	}
	if _, val, ok := s.ReadSessionSecretBySlot(secretOwnerDbConnection, connID, secretSlotDbProxyPassword); ok && val != "" {
		return val, true, nil
	}
	return "", false, nil
}

// HasDbConnectionProxySecret reports whether connID currently has a usable proxy password
// in either the OS credential vault (via secret_refs) or the in-memory session slot,
// without exposing the secret value.
func (s *Store) HasDbConnectionProxySecret(ctx context.Context, connID string) bool {
	if ctx == nil {
		ctx = context.Background()
	}
	if !validID(connID) {
		return false
	}
	val, ok, err := s.ReadDbConnectionProxySecret(ctx, connID)
	return err == nil && ok && val != ""
}

func (s *Store) TouchDbConnectionLastConnected(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
	}
	ts := nowUTC()
	_, err := s.DB.ExecContext(ctx, `UPDATE db_connections SET last_connected_at=?, updated_at=? WHERE id=?`, ts, ts, id)
	return err
}

func (s *Store) DeleteDbConnection(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return err
	}
	defer func() { <-s.secretGate }()
	defer s.collectSecrets(ctx)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, `DELETE FROM db_connections WHERE id=?`, id); err != nil {
		return err
	}
	if _, err := s.UnbindOwnerSecretsTx(tx, secretOwnerDbConnection, id); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.ClearSessionSecrets(secretOwnerDbConnection, id)
	return nil
}

// --- db_saved_queries ---

type DbSavedQuery struct {
	ID               string          `json:"id"`
	ConnectionID     string          `json:"connectionId,omitempty"`
	DatabaseName     string          `json:"databaseName,omitempty"`
	Folder           string          `json:"folder"`
	Title            string          `json:"title"`
	Engine           string          `json:"engine"`
	SQLText          string          `json:"sqlText"`
	ParamsSchemaJSON json.RawMessage `json:"paramsSchema,omitempty"`
	IsFavorite       bool            `json:"isFavorite"`
	CreatedAt        string          `json:"createdAt"`
	UpdatedAt        string          `json:"updatedAt"`
}

const dbSavedQueryColumns = `id, connection_id, database_name, folder, title, engine, sql_text, params_schema_json, is_favorite, created_at, updated_at`

func scanDbSavedQuery(row scanner) (DbSavedQuery, error) {
	var q DbSavedQuery
	var connID sql.NullString
	var paramsStr string
	var fav int
	err := row.Scan(&q.ID, &connID, &q.DatabaseName, &q.Folder, &q.Title, &q.Engine, &q.SQLText, &paramsStr, &fav, &q.CreatedAt, &q.UpdatedAt)
	if connID.Valid {
		q.ConnectionID = connID.String
	}
	q.ParamsSchemaJSON = stringToRawJSON(paramsStr)
	q.IsFavorite = fav != 0
	return q, err
}

func (s *Store) ListDbSavedQueries(ctx context.Context, connectionID string) ([]DbSavedQuery, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if connectionID != "" {
		if !validID(connectionID) {
			return nil, rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
		}
		rows, err = s.DB.QueryContext(ctx, `SELECT `+dbSavedQueryColumns+` FROM db_saved_queries WHERE connection_id=? ORDER BY is_favorite DESC, updated_at DESC, id`, connectionID)
	} else {
		rows, err = s.DB.QueryContext(ctx, `SELECT `+dbSavedQueryColumns+` FROM db_saved_queries ORDER BY is_favorite DESC, updated_at DESC, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbSavedQuery{}
	for rows.Next() {
		q, err := scanDbSavedQuery(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, q)
	}
	return out, rows.Err()
}

func (s *Store) GetDbSavedQuery(ctx context.Context, id string) (DbSavedQuery, error) {
	if !validID(id) {
		return DbSavedQuery{}, rpc.Error("BAD_PARAMS", "已保存查询 ID 无效")
	}
	q, err := scanDbSavedQuery(s.DB.QueryRowContext(ctx, `SELECT `+dbSavedQueryColumns+` FROM db_saved_queries WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbSavedQuery{}, rpc.Error("DB_NOT_FOUND", "已保存查询不存在或已删除")
	}
	return q, err
}

func (s *Store) SaveDbSavedQuery(ctx context.Context, q DbSavedQuery) (DbSavedQuery, error) {
	if q.ID == "" {
		q.ID = rpc.ID()
	}
	q.Title = strings.TrimSpace(q.Title)
	q.ConnectionID = strings.TrimSpace(q.ConnectionID)
	q.DatabaseName = strings.TrimSpace(q.DatabaseName)
	q.Folder = strings.TrimSpace(q.Folder)
	q.Engine = strings.ToLower(strings.TrimSpace(q.Engine))
	if !validID(q.ID) || q.Title == "" || !validText(q.Title, 240, false) ||
		!validText(q.DatabaseName, 256, false) || !validText(q.Folder, 240, false) ||
		(q.Engine != "" && !validDbEngine(q.Engine)) ||
		(q.ConnectionID != "" && !validID(q.ConnectionID)) ||
		len(q.SQLText) > 512*1024 || !utf8.ValidString(q.SQLText) {
		return DbSavedQuery{}, rpc.Error("BAD_PARAMS", "已保存查询标题、引擎或内容无效")
	}
	paramsStr, err := rawJSONToString(q.ParamsSchemaJSON, 64*1024)
	if err != nil {
		return DbSavedQuery{}, err
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbSavedQuery{}, err
	}
	defer tx.Rollback()

	ts := nowUTC()
	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_saved_queries WHERE id=?`, q.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbSavedQuery{}, err
	}
	if existingCreated != "" {
		q.CreatedAt = existingCreated
	} else {
		q.CreatedAt = ts
	}
	q.UpdatedAt = ts
	q.ParamsSchemaJSON = stringToRawJSON(paramsStr)

	result, err := tx.ExecContext(ctx, `INSERT INTO db_saved_queries (`+dbSavedQueryColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET connection_id=excluded.connection_id, database_name=excluded.database_name,
		folder=excluded.folder, title=excluded.title, engine=excluded.engine, sql_text=excluded.sql_text,
		params_schema_json=excluded.params_schema_json, is_favorite=excluded.is_favorite, updated_at=excluded.updated_at`,
		q.ID, nullableString(q.ConnectionID), q.DatabaseName, q.Folder, q.Title, q.Engine, q.SQLText,
		paramsStr, boolToInt(q.IsFavorite), q.CreatedAt, q.UpdatedAt)
	if err := requireOne(result, err); err != nil {
		return DbSavedQuery{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbSavedQuery{}, err
	}
	return q, nil
}

func (s *Store) DeleteDbSavedQuery(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "已保存查询 ID 无效")
	}
	_, err := s.DB.ExecContext(ctx, `DELETE FROM db_saved_queries WHERE id=?`, id)
	return err
}

// --- db_query_snippets ---

type DbQuerySnippet struct {
	ID          string `json:"id"`
	Category    string `json:"category"`
	Title       string `json:"title"`
	Engine      string `json:"engine"`
	Description string `json:"description"`
	Body        string `json:"body"`
	IsBuiltin   bool   `json:"isBuiltin"`
	SortOrder   int    `json:"sortOrder"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

const dbQuerySnippetColumns = `id, category, title, engine, description, body, is_builtin, sort_order, created_at, updated_at`

func scanDbQuerySnippet(row scanner) (DbQuerySnippet, error) {
	var sn DbQuerySnippet
	var builtin int
	err := row.Scan(&sn.ID, &sn.Category, &sn.Title, &sn.Engine, &sn.Description, &sn.Body, &builtin, &sn.SortOrder, &sn.CreatedAt, &sn.UpdatedAt)
	sn.IsBuiltin = builtin != 0
	if sn.Engine == "" {
		sn.Engine = "any"
	}
	return sn, err
}

func (s *Store) ListDbQuerySnippets(ctx context.Context, engine string) ([]DbQuerySnippet, error) {
	engine = strings.ToLower(strings.TrimSpace(engine))
	var (
		rows *sql.Rows
		err  error
	)
	switch {
	case engine == "" || engine == "any":
		rows, err = s.DB.QueryContext(ctx, `SELECT `+dbQuerySnippetColumns+` FROM db_query_snippets ORDER BY sort_order, title COLLATE NOCASE, id`)
	case engine == "mariadb":
		rows, err = s.DB.QueryContext(ctx, `SELECT `+dbQuerySnippetColumns+` FROM db_query_snippets WHERE engine IN ('mariadb','mysql','any','') ORDER BY sort_order, title COLLATE NOCASE, id`)
	default:
		if !validDbEngine(engine) {
			return nil, rpc.Error("BAD_PARAMS", "数据库引擎标识无效")
		}
		rows, err = s.DB.QueryContext(ctx, `SELECT `+dbQuerySnippetColumns+` FROM db_query_snippets WHERE engine IN (?,'any','') ORDER BY sort_order, title COLLATE NOCASE, id`, engine)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbQuerySnippet{}
	for rows.Next() {
		sn, err := scanDbQuerySnippet(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sn)
	}
	return out, rows.Err()
}

func (s *Store) GetDbQuerySnippet(ctx context.Context, id string) (DbQuerySnippet, error) {
	if !validID(id) {
		return DbQuerySnippet{}, rpc.Error("BAD_PARAMS", "代码片段 ID 无效")
	}
	sn, err := scanDbQuerySnippet(s.DB.QueryRowContext(ctx, `SELECT `+dbQuerySnippetColumns+` FROM db_query_snippets WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbQuerySnippet{}, rpc.Error("DB_NOT_FOUND", "查询代码片段不存在或已删除")
	}
	return sn, err
}

func (s *Store) SaveDbQuerySnippet(ctx context.Context, sn DbQuerySnippet) (DbQuerySnippet, error) {
	if sn.ID == "" {
		sn.ID = rpc.ID()
	}
	sn.Category = strings.TrimSpace(sn.Category)
	sn.Title = strings.TrimSpace(sn.Title)
	sn.Engine = strings.ToLower(strings.TrimSpace(sn.Engine))
	if sn.Engine == "" {
		sn.Engine = "any"
	}
	sn.Description = strings.TrimSpace(sn.Description)
	if !validID(sn.ID) || sn.Title == "" || !validText(sn.Title, 240, false) ||
		!validText(sn.Category, 120, false) || !validText(sn.Description, 1024, true) ||
		!validDbEngine(sn.Engine) ||
		strings.TrimSpace(sn.Body) == "" || len(sn.Body) > 64*1024 || !utf8.ValidString(sn.Body) {
		return DbQuerySnippet{}, rpc.Error("BAD_PARAMS", "查询代码片段参数无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbQuerySnippet{}, err
	}
	defer tx.Rollback()

	ts := nowUTC()
	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_query_snippets WHERE id=?`, sn.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbQuerySnippet{}, err
	}
	if existingCreated != "" {
		sn.CreatedAt = existingCreated
	} else {
		sn.CreatedAt = ts
	}
	sn.UpdatedAt = ts

	result, err := tx.ExecContext(ctx, `INSERT INTO db_query_snippets (`+dbQuerySnippetColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET category=excluded.category, title=excluded.title, engine=excluded.engine,
		description=excluded.description, body=excluded.body, is_builtin=excluded.is_builtin,
		sort_order=excluded.sort_order, updated_at=excluded.updated_at`,
		sn.ID, sn.Category, sn.Title, sn.Engine, sn.Description, sn.Body, boolToInt(sn.IsBuiltin), sn.SortOrder, sn.CreatedAt, sn.UpdatedAt)
	if err := requireOne(result, err); err != nil {
		return DbQuerySnippet{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbQuerySnippet{}, err
	}
	return sn, nil
}

func (s *Store) DeleteDbQuerySnippet(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "代码片段 ID 无效")
	}
	_, err := s.DB.ExecContext(ctx, `DELETE FROM db_query_snippets WHERE id=?`, id)
	return err
}

// --- db_query_history ---

type DbQueryHistoryItem struct {
	ID             string `json:"id"`
	ConnectionID   string `json:"connectionId,omitempty"`
	ConnectionName string `json:"connectionName"`
	Engine         string `json:"engine"`
	DatabaseName   string `json:"databaseName,omitempty"`
	SQLPreview     string `json:"sqlPreview"`
	SQLHash        string `json:"sqlHash"`
	Status         string `json:"status"`
	ElapsedMs      int64  `json:"elapsedMs"`
	AffectedRows   int64  `json:"affectedRows,omitempty"`
	ErrorCode      string `json:"errorCode,omitempty"`
	ErrorSummary   string `json:"errorSummary,omitempty"`
	ExecutedAt     string `json:"executedAt"`
}

type DbQueryHistoryFilter struct {
	ConnectionID string
	Status       string
	Search       string
	Limit        int
	Offset       int
}

const dbQueryHistoryColumns = `id, connection_id, connection_name, engine, database_name, sql_preview, sql_hash, status, elapsed_ms, affected_rows, error_code, error_summary, executed_at`

func scanDbQueryHistory(row scanner) (DbQueryHistoryItem, error) {
	var h DbQueryHistoryItem
	err := row.Scan(&h.ID, &h.ConnectionID, &h.ConnectionName, &h.Engine, &h.DatabaseName,
		&h.SQLPreview, &h.SQLHash, &h.Status, &h.ElapsedMs, &h.AffectedRows,
		&h.ErrorCode, &h.ErrorSummary, &h.ExecutedAt)
	return h, err
}

func validHistoryStatus(status string) bool {
	return status == "succeeded" || status == "failed" || status == "cancelled"
}

// AppendDbQueryHistory records a sanitized query execution entry and enforces the
// rolling MaxDbQueryHistory (500) cap inside the same write transaction.
func (s *Store) AppendDbQueryHistory(ctx context.Context, item DbQueryHistoryItem) (DbQueryHistoryItem, error) {
	if item.ID == "" {
		item.ID = rpc.ID()
	}
	if item.ExecutedAt == "" {
		item.ExecutedAt = nowUTC()
	}
	item.Engine = strings.ToLower(strings.TrimSpace(item.Engine))
	item.SQLPreview = truncateUTF8(strings.TrimSpace(item.SQLPreview), 8192)
	item.ErrorSummary = truncateUTF8(strings.TrimSpace(item.ErrorSummary), 1024)
	item.ErrorCode = truncateUTF8(strings.TrimSpace(item.ErrorCode), 64)
	if item.SQLHash == "" {
		item.SQLHash = textDigest(item.SQLPreview)
	}
	if !validID(item.ID) || !validHistoryStatus(item.Status) || item.SQLPreview == "" {
		return DbQueryHistoryItem{}, rpc.Error("BAD_PARAMS", "查询历史记录参数无效")
	}
	if item.ElapsedMs < 0 {
		item.ElapsedMs = 0
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbQueryHistoryItem{}, err
	}
	defer tx.Rollback()

	result, err := tx.ExecContext(ctx, `INSERT INTO db_query_history (`+dbQueryHistoryColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		item.ID, item.ConnectionID, item.ConnectionName, item.Engine, item.DatabaseName,
		item.SQLPreview, item.SQLHash, item.Status, item.ElapsedMs, item.AffectedRows,
		item.ErrorCode, item.ErrorSummary, item.ExecutedAt)
	if err := requireOne(result, err); err != nil {
		return DbQueryHistoryItem{}, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_query_history WHERE id IN (
		SELECT id FROM db_query_history ORDER BY executed_at DESC, rowid DESC LIMIT -1 OFFSET ?
	)`, MaxDbQueryHistory); err != nil {
		return DbQueryHistoryItem{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbQueryHistoryItem{}, err
	}
	return item, nil
}

func (s *Store) ListDbQueryHistory(ctx context.Context, filter DbQueryHistoryFilter) ([]DbQueryHistoryItem, error) {
	limit := filter.Limit
	if limit == 0 {
		limit = 100
	}
	if limit < 0 || limit > MaxDbQueryHistory || filter.Offset < 0 {
		return nil, rpc.Error("BAD_PARAMS", "查询历史分页参数无效")
	}
	if filter.Status != "" && !validHistoryStatus(filter.Status) {
		return nil, rpc.Error("BAD_PARAMS", "查询历史状态筛选无效")
	}

	var b strings.Builder
	b.WriteString(`SELECT ` + dbQueryHistoryColumns + ` FROM db_query_history WHERE 1=1`)
	args := make([]any, 0, 6)
	if filter.ConnectionID != "" {
		b.WriteString(` AND connection_id = ?`)
		args = append(args, filter.ConnectionID)
	}
	if filter.Status != "" {
		b.WriteString(` AND status = ?`)
		args = append(args, filter.Status)
	}
	if q := strings.TrimSpace(filter.Search); q != "" {
		like := "%" + escapeLike(q) + "%"
		b.WriteString(` AND (sql_preview LIKE ? ESCAPE '\' OR connection_name LIKE ? ESCAPE '\' OR database_name LIKE ? ESCAPE '\')`)
		args = append(args, like, like, like)
	}
	b.WriteString(` ORDER BY executed_at DESC, rowid DESC LIMIT ? OFFSET ?`)
	args = append(args, limit, filter.Offset)

	rows, err := s.DB.QueryContext(ctx, b.String(), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbQueryHistoryItem{}
	for rows.Next() {
		item, err := scanDbQueryHistory(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return out, rows.Err()
}

func escapeLike(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `%`, `\%`)
	s = strings.ReplaceAll(s, `_`, `\_`)
	return s
}

func (s *Store) DeleteDbQueryHistory(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "查询历史 ID 无效")
	}
	_, err := s.DB.ExecContext(ctx, `DELETE FROM db_query_history WHERE id=?`, id)
	return err
}

func (s *Store) ClearDbQueryHistory(ctx context.Context, connectionID string) error {
	if connectionID != "" {
		if !validID(connectionID) {
			return rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
		}
		_, err := s.DB.ExecContext(ctx, `DELETE FROM db_query_history WHERE connection_id=?`, connectionID)
		return err
	}
	_, err := s.DB.ExecContext(ctx, `DELETE FROM db_query_history`)
	return err
}

// --- db_favorites ---

type DbFavorite struct {
	ID           string `json:"id"`
	ConnectionID string `json:"connectionId"`
	ObjectType   string `json:"objectType"`
	DatabaseName string `json:"databaseName,omitempty"`
	SchemaName   string `json:"schemaName,omitempty"`
	ObjectName   string `json:"objectName"`
	Alias        string `json:"alias,omitempty"`
	SortOrder    int    `json:"sortOrder"`
	CreatedAt    string `json:"createdAt"`
}

const dbFavoriteColumns = `id, connection_id, object_type, database_name, schema_name, object_name, alias, sort_order, created_at`

func scanDbFavorite(row scanner) (DbFavorite, error) {
	var f DbFavorite
	err := row.Scan(&f.ID, &f.ConnectionID, &f.ObjectType, &f.DatabaseName, &f.SchemaName, &f.ObjectName, &f.Alias, &f.SortOrder, &f.CreatedAt)
	return f, err
}

func (s *Store) ListDbFavorites(ctx context.Context, connectionID string) ([]DbFavorite, error) {
	var (
		rows *sql.Rows
		err  error
	)
	if connectionID != "" {
		if !validID(connectionID) {
			return nil, rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
		}
		rows, err = s.DB.QueryContext(ctx, `SELECT `+dbFavoriteColumns+` FROM db_favorites WHERE connection_id=? ORDER BY sort_order, created_at DESC, id`, connectionID)
	} else {
		rows, err = s.DB.QueryContext(ctx, `SELECT `+dbFavoriteColumns+` FROM db_favorites ORDER BY sort_order, created_at DESC, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbFavorite{}
	for rows.Next() {
		f, err := scanDbFavorite(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, rows.Err()
}

func (s *Store) SaveDbFavorite(ctx context.Context, f DbFavorite) (DbFavorite, error) {
	if f.ID == "" {
		f.ID = rpc.ID()
	}
	f.ConnectionID = strings.TrimSpace(f.ConnectionID)
	f.ObjectType = strings.TrimSpace(f.ObjectType)
	f.DatabaseName = strings.TrimSpace(f.DatabaseName)
	f.SchemaName = strings.TrimSpace(f.SchemaName)
	f.ObjectName = strings.TrimSpace(f.ObjectName)
	f.Alias = strings.TrimSpace(f.Alias)
	if !validID(f.ID) || !validID(f.ConnectionID) || f.ObjectType == "" || !validText(f.ObjectType, 64, false) ||
		f.ObjectName == "" || !validText(f.ObjectName, 512, false) ||
		!validText(f.DatabaseName, 256, false) || !validText(f.SchemaName, 256, false) ||
		!validText(f.Alias, 240, false) {
		return DbFavorite{}, rpc.Error("BAD_PARAMS", "收藏对象参数无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbFavorite{}, err
	}
	defer tx.Rollback()

	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_favorites WHERE id=?`, f.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbFavorite{}, err
	}
	if existingCreated != "" {
		f.CreatedAt = existingCreated
	} else {
		f.CreatedAt = nowUTC()
	}

	result, err := tx.ExecContext(ctx, `INSERT INTO db_favorites (`+dbFavoriteColumns+`) VALUES (?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET connection_id=excluded.connection_id, object_type=excluded.object_type,
		database_name=excluded.database_name, schema_name=excluded.schema_name, object_name=excluded.object_name,
		alias=excluded.alias, sort_order=excluded.sort_order`,
		f.ID, f.ConnectionID, f.ObjectType, f.DatabaseName, f.SchemaName, f.ObjectName, f.Alias, f.SortOrder, f.CreatedAt)
	if err := requireOne(result, err); err != nil {
		return DbFavorite{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbFavorite{}, err
	}
	return f, nil
}

func (s *Store) DeleteDbFavorite(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "收藏 ID 无效")
	}
	_, err := s.DB.ExecContext(ctx, `DELETE FROM db_favorites WHERE id=?`, id)
	return err
}

// --- db_jobs + db_job_logs ---

type DbJob struct {
	ID           string          `json:"id"`
	RequestHash  string          `json:"-"`
	Kind         string          `json:"kind"`
	ProfileID    string          `json:"profileId,omitempty"`
	ScheduleID   string          `json:"scheduleId,omitempty"`
	SourceConnID string          `json:"sourceConnectionId,omitempty"`
	TargetConnID string          `json:"targetConnectionId,omitempty"`
	State        string          `json:"state"`
	Stage        string          `json:"stage"`
	Percent      float64         `json:"percent"`
	Message      string          `json:"message"`
	SummaryJSON  json.RawMessage `json:"summary,omitempty"`
	SpecJSON     json.RawMessage `json:"-"`
	LogFloor     int64           `json:"-"`
	Seq          int64           `json:"seq"`
	CreatedAt    string          `json:"createdAt"`
	UpdatedAt    string          `json:"updatedAt"`
	EndedAt      string          `json:"endedAt,omitempty"`
}

type DbJobLog struct {
	JobID string `json:"-"`
	Seq   int64  `json:"seq"`
	Level string `json:"level"`
	Text  string `json:"text"`
	At    string `json:"at"`
}

type DbJobListFilter struct {
	Kind         string
	State        string
	SourceConnID string
	TargetConnID string
	ActiveOnly   bool
	Limit        int
	Offset       int
}

type DbJobDetail struct {
	Job       DbJob      `json:"job"`
	Logs      []DbJobLog `json:"logs"`
	Truncated bool       `json:"truncated,omitempty"`
}

const dbJobColumns = `id, request_hash, kind, profile_id, schedule_id, source_conn_id, target_conn_id,
	state, stage, percent, message, summary_json, spec_json, log_floor, seq, created_at, updated_at, ended_at`

func scanDbJob(row scanner) (DbJob, error) {
	var j DbJob
	var summaryStr, specStr string
	err := row.Scan(
		&j.ID, &j.RequestHash, &j.Kind, &j.ProfileID, &j.ScheduleID, &j.SourceConnID, &j.TargetConnID,
		&j.State, &j.Stage, &j.Percent, &j.Message, &summaryStr, &specStr, &j.LogFloor, &j.Seq,
		&j.CreatedAt, &j.UpdatedAt, &j.EndedAt,
	)
	if err != nil {
		return DbJob{}, err
	}
	j.SummaryJSON = stringToRawJSON(summaryStr)
	j.SpecJSON = stringToRawJSON(specStr)
	return j, nil
}

// InterruptActiveDbJobs transitions all non-terminal db_jobs to interrupted on startup.
func (s *Store) InterruptActiveDbJobs(ctx context.Context) (int64, error) {
	ts := nowUTC()
	res, err := s.DB.ExecContext(ctx, `UPDATE db_jobs
		SET state = ?, stage = ?, message = ?, updated_at = ?, ended_at = ?, seq = seq + 1
		WHERE state IN (?,?,?,?,?)`,
		DbJobStateInterrupted, DbJobStateInterrupted, "核心已重启，数据库任务已中断，请只读复查目标状态", ts, ts,
		DbJobStateQueued, DbJobStatePreflight, DbJobStateRunning, DbJobStateVerifying, DbJobStateCancelling)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// CreateDbJob persists a new database job idempotently keyed by requestKey (stored as SHA-256 request_hash).
// If requestKey was already submitted with matching kind and connection targets, existing is true and the prior job is returned.
func (s *Store) CreateDbJob(ctx context.Context, requestKey string, job DbJob) (DbJob, bool, error) {
	requestKey = strings.TrimSpace(requestKey)
	if requestKey == "" || len(requestKey) > 256 || !validText(requestKey, 256, false) {
		return DbJob{}, false, rpc.Error("BAD_PARAMS", "任务幂等请求标识无效")
	}
	job.Kind = strings.TrimSpace(job.Kind)
	if job.Kind == "" || !validID(job.Kind) {
		return DbJob{}, false, rpc.Error("BAD_PARAMS", "数据库任务类型无效")
	}
	if job.State == "" {
		job.State = DbJobStateQueued
	}
	if !ValidDbJobState(job.State) {
		return DbJob{}, false, rpc.Error("BAD_PARAMS", "数据库任务状态无效")
	}
	if job.Stage == "" {
		job.Stage = job.State
	}
	summaryStr, err := rawJSONToString(job.SummaryJSON, 128*1024)
	if err != nil {
		return DbJob{}, false, err
	}
	specStr, err := rawJSONToString(job.SpecJSON, 256*1024)
	if err != nil {
		return DbJob{}, false, err
	}

	reqHash := textDigest(requestKey)
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbJob{}, false, err
	}
	defer tx.Rollback()

	prior, err := scanDbJob(tx.QueryRowContext(ctx, `SELECT `+dbJobColumns+` FROM db_jobs WHERE request_hash=?`, reqHash))
	if err == nil {
		if prior.Kind != job.Kind || prior.SourceConnID != job.SourceConnID || prior.TargetConnID != job.TargetConnID {
			return DbJob{}, false, rpc.Error("DB_JOB_CONFLICT", "请求标识已用于另一项数据库任务")
		}
		return prior, true, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return DbJob{}, false, err
	}

	if job.ID == "" {
		job.ID = rpc.ID()
	}
	if !validID(job.ID) {
		return DbJob{}, false, rpc.Error("BAD_PARAMS", "数据库任务 ID 无效")
	}
	ts := nowUTC()
	job.RequestHash = reqHash
	job.Seq = 1
	job.Percent = math.Max(0, math.Min(100, job.Percent))
	job.CreatedAt = ts
	job.UpdatedAt = ts
	if !IsDbJobActiveState(job.State) {
		job.EndedAt = ts
	}
	job.SummaryJSON = stringToRawJSON(summaryStr)
	job.SpecJSON = stringToRawJSON(specStr)

	result, err := tx.ExecContext(ctx, `INSERT INTO db_jobs (`+dbJobColumns+`)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		job.ID, job.RequestHash, job.Kind, job.ProfileID, job.ScheduleID, job.SourceConnID, job.TargetConnID,
		job.State, job.Stage, job.Percent, job.Message, summaryStr, specStr, 0, job.Seq,
		job.CreatedAt, job.UpdatedAt, job.EndedAt)
	if err := requireOne(result, err); err != nil {
		return DbJob{}, false, err
	}
	if err := tx.Commit(); err != nil {
		return DbJob{}, false, err
	}
	return job, false, nil
}

// UpdateDbJobState atomically persists a job state/progress transition with strictly monotonic seq
// before callers emit any event to the UI.
func (s *Store) UpdateDbJobState(ctx context.Context, id, state, stage, message string, percent float64, summaryJSON json.RawMessage) (DbJob, error) {
	if !validID(id) || !ValidDbJobState(state) {
		return DbJob{}, rpc.Error("BAD_PARAMS", "数据库任务状态更新参数无效")
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbJob{}, err
	}
	defer tx.Rollback()

	cur, err := scanDbJob(tx.QueryRowContext(ctx, `SELECT `+dbJobColumns+` FROM db_jobs WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbJob{}, rpc.Error("DB_JOB_NOT_FOUND", "没有找到该数据库任务")
	}
	if err != nil {
		return DbJob{}, err
	}
	if !IsDbJobActiveState(cur.State) {
		return DbJob{}, rpc.Error("DB_JOB_TERMINAL", "数据库任务已处于终态，不能再次变更状态")
	}

	if stage == "" {
		stage = state
	}
	nextPercent := math.Max(cur.Percent, math.Max(0, math.Min(100, percent)))
	if state == DbJobStateSucceeded || state == DbJobStateWarning {
		nextPercent = 100
	}
	summaryStr := string(cur.SummaryJSON)
	if len(summaryJSON) > 0 {
		var err error
		summaryStr, err = rawJSONToString(summaryJSON, 128*1024)
		if err != nil {
			return DbJob{}, err
		}
	}

	ts := nowUTC()
	cur.State = state
	cur.Stage = stage
	cur.Message = message
	cur.Percent = nextPercent
	cur.SummaryJSON = stringToRawJSON(summaryStr)
	cur.Seq++
	cur.UpdatedAt = ts
	if !IsDbJobActiveState(state) {
		cur.EndedAt = ts
	}

	result, err := tx.ExecContext(ctx, `UPDATE db_jobs
		SET state=?, stage=?, percent=?, message=?, summary_json=?, seq=?, updated_at=?, ended_at=?
		WHERE id=?`,
		cur.State, cur.Stage, cur.Percent, cur.Message, summaryStr, cur.Seq, cur.UpdatedAt, cur.EndedAt, cur.ID)
	if err := requireOne(result, err); err != nil {
		return DbJob{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbJob{}, err
	}
	return cur, nil
}

// AppendDbJobLogs atomically assigns monotonic seq numbers, persists log rows,
// trims logs beyond MaxDbJobLogRows (5000), and advances db_jobs.log_floor.
func (s *Store) AppendDbJobLogs(ctx context.Context, jobID string, entries []DbJobLog) (DbJob, []DbJobLog, error) {
	if !validID(jobID) {
		return DbJob{}, nil, rpc.Error("BAD_PARAMS", "数据库任务 ID 无效")
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbJob{}, nil, err
	}
	defer tx.Rollback()

	cur, err := scanDbJob(tx.QueryRowContext(ctx, `SELECT `+dbJobColumns+` FROM db_jobs WHERE id=?`, jobID))
	if errors.Is(err, sql.ErrNoRows) {
		return DbJob{}, nil, rpc.Error("DB_JOB_NOT_FOUND", "没有找到该数据库任务")
	}
	if err != nil {
		return DbJob{}, nil, err
	}
	if len(entries) == 0 {
		return cur, nil, nil
	}

	stmt, err := tx.PrepareContext(ctx, `INSERT INTO db_job_logs(job_id, seq, level, text, at) VALUES (?,?,?,?,?)`)
	if err != nil {
		return DbJob{}, nil, err
	}
	defer stmt.Close()

	ts := nowUTC()
	stamped := make([]DbJobLog, len(entries))
	for i, entry := range entries {
		cur.Seq++
		level := strings.ToLower(strings.TrimSpace(entry.Level))
		if level == "" {
			level = "info"
		}
		at := entry.At
		if at == "" {
			at = ts
		}
		text := truncateUTF8(entry.Text, 4096)
		if _, err := stmt.ExecContext(ctx, jobID, cur.Seq, level, text, at); err != nil {
			return DbJob{}, nil, err
		}
		stamped[i] = DbJobLog{JobID: jobID, Seq: cur.Seq, Level: level, Text: text, At: at}
	}

	var floor int64
	err = tx.QueryRowContext(ctx, `SELECT seq FROM db_job_logs WHERE job_id=? ORDER BY seq DESC LIMIT 1 OFFSET ?`, jobID, MaxDbJobLogRows).Scan(&floor)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbJob{}, nil, err
	}
	if floor > 0 {
		if _, err := tx.ExecContext(ctx, `DELETE FROM db_job_logs WHERE job_id=? AND seq <= ?`, jobID, floor); err != nil {
			return DbJob{}, nil, err
		}
		if floor > cur.LogFloor {
			cur.LogFloor = floor
		}
	}
	cur.UpdatedAt = ts
	if _, err := tx.ExecContext(ctx, `UPDATE db_jobs SET seq=?, updated_at=?, log_floor=MAX(log_floor, ?) WHERE id=?`,
		cur.Seq, cur.UpdatedAt, floor, jobID); err != nil {
		return DbJob{}, nil, err
	}
	if err := tx.Commit(); err != nil {
		return DbJob{}, nil, err
	}
	return cur, stamped, nil
}

func (s *Store) GetDbJob(ctx context.Context, id string) (DbJob, error) {
	if !validID(id) {
		return DbJob{}, rpc.Error("BAD_PARAMS", "数据库任务 ID 无效")
	}
	j, err := scanDbJob(s.DB.QueryRowContext(ctx, `SELECT `+dbJobColumns+` FROM db_jobs WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbJob{}, rpc.Error("DB_JOB_NOT_FOUND", "没有找到该数据库任务")
	}
	return j, err
}

func (s *Store) ListDbJobs(ctx context.Context, filter DbJobListFilter) ([]DbJob, error) {
	limit := filter.Limit
	if limit == 0 {
		limit = 50
	}
	if limit < 0 || limit > 200 || filter.Offset < 0 ||
		(filter.State != "" && !ValidDbJobState(filter.State)) ||
		(filter.Kind != "" && !validID(filter.Kind)) ||
		(filter.SourceConnID != "" && !validID(filter.SourceConnID)) ||
		(filter.TargetConnID != "" && !validID(filter.TargetConnID)) {
		return nil, rpc.Error("BAD_PARAMS", "数据库任务筛选或分页参数无效")
	}

	var b strings.Builder
	b.WriteString(`SELECT ` + dbJobColumns + ` FROM db_jobs WHERE 1=1`)
	args := make([]any, 0, 8)
	if filter.ActiveOnly {
		b.WriteString(` AND state IN (?,?,?,?,?)`)
		args = append(args, DbJobStateQueued, DbJobStatePreflight, DbJobStateRunning, DbJobStateVerifying, DbJobStateCancelling)
	}
	if filter.Kind != "" {
		b.WriteString(` AND kind = ?`)
		args = append(args, filter.Kind)
	}
	if filter.State != "" {
		b.WriteString(` AND state = ?`)
		args = append(args, filter.State)
	}
	if filter.SourceConnID != "" {
		b.WriteString(` AND source_conn_id = ?`)
		args = append(args, filter.SourceConnID)
	}
	if filter.TargetConnID != "" {
		b.WriteString(` AND target_conn_id = ?`)
		args = append(args, filter.TargetConnID)
	}
	b.WriteString(` ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
	args = append(args, limit, filter.Offset)

	rows, err := s.DB.QueryContext(ctx, b.String(), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbJob{}
	for rows.Next() {
		j, err := scanDbJob(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, j)
	}
	return out, rows.Err()
}

func (s *Store) GetDbJobDetail(ctx context.Context, jobID string, afterSeq int64) (DbJobDetail, error) {
	if !validID(jobID) || afterSeq < 0 {
		return DbJobDetail{}, rpc.Error("BAD_PARAMS", "数据库任务标识或日志游标无效")
	}
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return DbJobDetail{}, err
	}
	defer tx.Rollback()

	job, err := scanDbJob(tx.QueryRowContext(ctx, `SELECT `+dbJobColumns+` FROM db_jobs WHERE id=?`, jobID))
	if errors.Is(err, sql.ErrNoRows) {
		return DbJobDetail{}, rpc.Error("DB_JOB_NOT_FOUND", "没有找到该数据库任务")
	}
	if err != nil {
		return DbJobDetail{}, err
	}

	rows, err := tx.QueryContext(ctx, `SELECT seq, level, text, at FROM db_job_logs
		WHERE job_id=? AND seq > ? ORDER BY seq DESC LIMIT ?`, jobID, afterSeq, DbJobLogPage+1)
	if err != nil {
		return DbJobDetail{}, err
	}
	defer rows.Close()

	detail := DbJobDetail{
		Job:       job,
		Logs:      []DbJobLog{},
		Truncated: afterSeq < job.LogFloor,
	}
	for rows.Next() {
		var entry DbJobLog
		entry.JobID = jobID
		if err := rows.Scan(&entry.Seq, &entry.Level, &entry.Text, &entry.At); err != nil {
			return DbJobDetail{}, err
		}
		if len(detail.Logs) == DbJobLogPage {
			detail.Truncated = true
			break
		}
		detail.Logs = append(detail.Logs, entry)
	}
	if err := rows.Err(); err != nil {
		return DbJobDetail{}, err
	}
	for i, j := 0, len(detail.Logs)-1; i < j; i, j = i+1, j-1 {
		detail.Logs[i], detail.Logs[j] = detail.Logs[j], detail.Logs[i]
	}
	return detail, nil
}

func (s *Store) ClearDbJobLogs(ctx context.Context, jobID string) (DbJob, error) {
	if !validID(jobID) {
		return DbJob{}, rpc.Error("BAD_PARAMS", "数据库任务 ID 无效")
	}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbJob{}, err
	}
	defer tx.Rollback()

	cur, err := scanDbJob(tx.QueryRowContext(ctx, `SELECT `+dbJobColumns+` FROM db_jobs WHERE id=?`, jobID))
	if errors.Is(err, sql.ErrNoRows) {
		return DbJob{}, rpc.Error("DB_JOB_NOT_FOUND", "没有找到该数据库任务")
	}
	if err != nil {
		return DbJob{}, err
	}
	if IsDbJobActiveState(cur.State) {
		return DbJob{}, rpc.Error("TASK_ACTIVE", "请等任务结束后清理日志")
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_job_logs WHERE job_id=?`, jobID); err != nil {
		return DbJob{}, err
	}
	cur.LogFloor = 0
	cur.Seq++
	cur.UpdatedAt = nowUTC()
	if _, err := tx.ExecContext(ctx, `UPDATE db_jobs SET log_floor=0, seq=?, updated_at=? WHERE id=?`,
		cur.Seq, cur.UpdatedAt, jobID); err != nil {
		return DbJob{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbJob{}, err
	}
	return cur, nil
}

// --- Read-only host detected/installed app query helper ---

// HostDetectedApp summarizes the latest persisted detect/install/uninstall result
// for an application on a RelayDock host, for use by db.connection.fromHostApp
// and db.connection.discoverHost.
type HostDetectedApp struct {
	HostID               string `json:"hostId"`
	AppID                string `json:"appId"`
	TaskID               string `json:"taskId"`
	Kind                 string `json:"kind"`
	TaskState            string `json:"taskState"`
	Installed            *bool  `json:"installed"`
	Running              *bool  `json:"running"`
	Version              string `json:"version,omitempty"`
	Port                 int    `json:"port,omitempty"`
	Residue              bool   `json:"residue,omitempty"`
	BindAddress          string `json:"bindAddress,omitempty"`
	ConfigPath           string `json:"configPath,omitempty"`
	AllowRemoteEffective *bool  `json:"allowRemoteEffective,omitempty"`
	UpdatedAt            string `json:"updatedAt"`
}

type storedAppStatus struct {
	Installed            *bool  `json:"installed"`
	Running              *bool  `json:"running"`
	Version              string `json:"version"`
	Port                 int    `json:"port"`
	Residue              bool   `json:"residue"`
	BindAddress          string `json:"bindAddress"`
	ConfigPath           string `json:"configPath"`
	AllowRemoteEffective *bool  `json:"allowRemoteEffective"`
}

// ListHostDetectedApps returns the latest observed status for each application
// recorded in operation_tasks for hostID. If operation_tasks has not been
// initialized yet, it returns an empty slice and nil error.
func (s *Store) ListHostDetectedApps(ctx context.Context, hostID string) ([]HostDetectedApp, error) {
	if !validID(hostID) {
		return nil, rpc.Error("BAD_PARAMS", "主机 ID 无效")
	}
	var exists int
	err := s.DB.QueryRowContext(ctx, `SELECT 1 FROM sqlite_schema WHERE type='table' AND name='operation_tasks'`).Scan(&exists)
	if errors.Is(err, sql.ErrNoRows) {
		return []HostDetectedApp{}, nil
	}
	if err != nil {
		return nil, err
	}

	rows, err := s.DB.QueryContext(ctx, `SELECT id, app_id, version, kind, state, updated_at, result
		FROM operation_tasks
		WHERE host_id = ? AND result <> '' AND state IN ('succeeded', 'succeeded_with_warning')
		ORDER BY updated_at DESC, rowid DESC`, hostID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	seen := make(map[string]HostDetectedApp)
	for rows.Next() {
		var taskID, appID, taskVersion, kind, taskState, updatedAt, rawResult string
		if err := rows.Scan(&taskID, &appID, &taskVersion, &kind, &taskState, &updatedAt, &rawResult); err != nil {
			return nil, err
		}
		if _, ok := seen[appID]; ok {
			continue
		}
		var st storedAppStatus
		if json.Unmarshal([]byte(rawResult), &st) != nil {
			continue
		}
		ver := strings.TrimSpace(st.Version)
		if ver == "" && st.Installed != nil && *st.Installed {
			ver = strings.TrimSpace(taskVersion)
		}
		seen[appID] = HostDetectedApp{
			HostID:               hostID,
			AppID:                appID,
			TaskID:               taskID,
			Kind:                 kind,
			TaskState:            taskState,
			Installed:            st.Installed,
			Running:              st.Running,
			Version:              ver,
			Port:                 st.Port,
			Residue:              st.Residue,
			BindAddress:          strings.TrimSpace(st.BindAddress),
			ConfigPath:           strings.TrimSpace(st.ConfigPath),
			AllowRemoteEffective: st.AllowRemoteEffective,
			UpdatedAt:            updatedAt,
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	out := make([]HostDetectedApp, 0, len(seen))
	for _, app := range seen {
		out = append(out, app)
	}
	slices.SortFunc(out, func(a, b HostDetectedApp) int {
		return strings.Compare(a.AppID, b.AppID)
	})
	return out, nil
}

// GetHostDetectedApp returns the latest persisted detect/install observation for one app on hostID.
func (s *Store) GetHostDetectedApp(ctx context.Context, hostID, appID string) (HostDetectedApp, bool, error) {
	if !validID(hostID) || !validID(appID) {
		return HostDetectedApp{}, false, rpc.Error("BAD_PARAMS", "主机 ID 或应用 ID 无效")
	}
	apps, err := s.ListHostDetectedApps(ctx, hostID)
	if err != nil {
		return HostDetectedApp{}, false, err
	}
	for _, app := range apps {
		if app.AppID == appID {
			return app, true, nil
		}
	}
	return HostDetectedApp{}, false, nil
}
