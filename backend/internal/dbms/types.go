// Package dbms implements RelayDock's multi-engine database management workbench core,
// dispatching all 59 db.* RPC methods with strict protocol alignment, credential isolation,
// SSH tunnel sharing, streaming cursors, and persistent job management.
package dbms

import (
	"encoding/json"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/state"
)

type okResult struct {
	OK bool `json:"ok"`
}

type idParams struct {
	ID string `json:"id"`
}

// --- Connection / TLS / SSH Tunnel / HTTP Tunnel protocol DTOs ---

type sshTunnelDraft struct {
	ID       string `json:"id,omitempty"`
	Name     string `json:"name,omitempty"`
	Address  string `json:"address"`
	Port     int    `json:"port"`
	Username string `json:"username"`
	Auth     string `json:"auth"`
	Secret   string `json:"secret,omitempty"`
	KeyToken string `json:"keyToken,omitempty"`
	Remember *bool  `json:"remember,omitempty"`
}

type tlsDraft struct {
	Mode               string `json:"mode"`
	ServerName         string `json:"serverName,omitempty"`
	MinVersion         string `json:"minVersion,omitempty"`
	AllowLegacyTLS     bool   `json:"allowLegacyTls,omitempty"`
	CAToken            string `json:"caToken,omitempty"`
	CertToken          string `json:"certToken,omitempty"`
	KeyToken           string `json:"keyToken,omitempty"`
	KeyPassphrase      string `json:"keyPassphrase,omitempty"`
	ClearCA            bool   `json:"clearCa,omitempty"`
	ClearCert          bool   `json:"clearCert,omitempty"`
	ClearKey           bool   `json:"clearKey,omitempty"`
	ClearKeyPassphrase bool   `json:"clearKeyPassphrase,omitempty"`
}

type tlsConfigStored struct {
	ServerName     string `json:"serverName,omitempty"`
	MinVersion     string `json:"minVersion,omitempty"`
	AllowLegacyTLS bool   `json:"allowLegacyTls,omitempty"`
	CAPath         string `json:"caPath,omitempty"`
	CertPath       string `json:"certPath,omitempty"`
	KeyPath        string `json:"keyPath,omitempty"`
	CAName         string `json:"caName,omitempty"`
	CertName       string `json:"certName,omitempty"`
	KeyName        string `json:"keyName,omitempty"`
}

type tlsConfigView struct {
	Mode             string `json:"mode"`
	ServerName       string `json:"serverName,omitempty"`
	MinVersion       string `json:"minVersion,omitempty"`
	AllowLegacyTLS   bool   `json:"allowLegacyTls,omitempty"`
	CAConfigured     bool   `json:"caConfigured,omitempty"`
	CertConfigured   bool   `json:"certConfigured,omitempty"`
	KeyConfigured    bool   `json:"keyConfigured,omitempty"`
	KeyPassphraseSet bool   `json:"keyPassphraseSet,omitempty"`
	CAName           string `json:"caName,omitempty"`
	CertName         string `json:"certName,omitempty"`
	KeyName          string `json:"keyName,omitempty"`
}

type httpTunnelDraft struct {
	URL               string            `json:"url"`
	AuthMode          string            `json:"authMode,omitempty"`
	Username          string            `json:"username,omitempty"`
	Secret            string            `json:"secret,omitempty"`
	AllowInsecureHTTP bool              `json:"allowInsecureHttp,omitempty"`
	Headers           map[string]string `json:"headers,omitempty"`
	ClearSecret       bool              `json:"clearSecret,omitempty"`
	ScriptType        string            `json:"scriptType,omitempty"`
	Encoding          string            `json:"encoding,omitempty"`
	UseBase64         bool              `json:"useBase64,omitempty"`
}

type httpTunnelStored struct {
	AuthMode          string            `json:"authMode,omitempty"`
	Username          string            `json:"username,omitempty"`
	AllowInsecureHTTP bool              `json:"allowInsecureHttp,omitempty"`
	Headers           map[string]string `json:"headers,omitempty"`
	ScriptType        string            `json:"scriptType,omitempty"`
	Encoding          string            `json:"encoding,omitempty"`
	UseBase64         bool              `json:"useBase64,omitempty"`
}

type httpTunnelView struct {
	URL               string            `json:"url"`
	AuthMode          string            `json:"authMode,omitempty"`
	Username          string            `json:"username,omitempty"`
	AuthSet           bool              `json:"authSet,omitempty"`
	AllowInsecureHTTP bool              `json:"allowInsecureHttp,omitempty"`
	Headers           map[string]string `json:"headers,omitempty"`
	ScriptType        string            `json:"scriptType,omitempty"`
	Encoding          string            `json:"encoding,omitempty"`
	UseBase64         bool              `json:"useBase64,omitempty"`
}

type connectionProxyDraft struct {
	Enabled  bool   `json:"enabled"`
	Scheme   string `json:"scheme"`
	Host     string `json:"host"`
	Port     int    `json:"port"`
	Username string `json:"username,omitempty"`
}

type connectionDraft struct {
	ID                  string                `json:"id,omitempty"`
	GroupID             string                `json:"groupId,omitempty"`
	Name                string                `json:"name"`
	Engine              string                `json:"engine"`
	DialectVariant      string                `json:"dialectVariant,omitempty"`
	Color               string                `json:"color,omitempty"`
	EnvTag              string                `json:"envTag,omitempty"`
	ReadOnly            *bool                 `json:"readOnly,omitempty"`
	SafeMode            *bool                 `json:"safeMode,omitempty"`
	Host                string                `json:"host,omitempty"`
	Port                int                   `json:"port,omitempty"`
	DatabaseName        string                `json:"databaseName,omitempty"`
	FileToken           string                `json:"fileToken,omitempty"`
	RemoteFilePath      string                `json:"remoteFilePath,omitempty"`
	Username            string                `json:"username,omitempty"`
	AuthMode            string                `json:"authMode,omitempty"`
	Password            *string               `json:"password,omitempty"`
	RememberPassword    *bool                 `json:"rememberPassword,omitempty"`
	ClearPassword       bool                  `json:"clearPassword,omitempty"`
	TransportMode       string                `json:"transportMode"`
	SshHostID           string                `json:"sshHostId,omitempty"`
	SshTunnelID         string                `json:"sshTunnelId,omitempty"`
	SshTunnel           *sshTunnelDraft       `json:"sshTunnel,omitempty"`
	TlsMode             string                `json:"tlsMode,omitempty"`
	Tls                 *tlsDraft             `json:"tls,omitempty"`
	HttpTunnel          *httpTunnelDraft      `json:"httpTunnel,omitempty"`
	Proxy               *connectionProxyDraft `json:"proxy,omitempty"`
	Options             *driver.EngineOptions `json:"options,omitempty"`
	HideSystemDatabases *bool                 `json:"hideSystemDatabases,omitempty"`
	CloudPreset         string                `json:"cloudPreset,omitempty"`
	SourceHostID        string                `json:"sourceHostId,omitempty"`
	SourceAppID         string                `json:"sourceAppId,omitempty"`
	SortOrder           int                   `json:"sortOrder,omitempty"`
}

// ConnectionView mirrors DbConnection in packages/protocol/index.ts (no secret refs or raw local paths).
type ConnectionView struct {
	ID                  string                `json:"id"`
	GroupID             string                `json:"groupId,omitempty"`
	Name                string                `json:"name"`
	Engine              string                `json:"engine"`
	DialectVariant      string                `json:"dialectVariant,omitempty"`
	Color               string                `json:"color,omitempty"`
	EnvTag              string                `json:"envTag"`
	ReadOnly            bool                  `json:"readOnly"`
	SafeMode            bool                  `json:"safeMode"`
	Host                string                `json:"host"`
	Port                int                   `json:"port"`
	DatabaseName        string                `json:"databaseName,omitempty"`
	FileName            string                `json:"fileName,omitempty"`
	RemoteFilePath      string                `json:"remoteFilePath,omitempty"`
	Username            string                `json:"username"`
	AuthMode            string                `json:"authMode"`
	PasswordSet         bool                  `json:"passwordSet"`
	CredentialReady     bool                  `json:"credentialReady"`
	TransportMode       string                `json:"transportMode"`
	SshHostID           string                `json:"sshHostId,omitempty"`
	SshTunnelID         string                `json:"sshTunnelId,omitempty"`
	SshTunnel           *state.DbSshTunnel    `json:"sshTunnel,omitempty"`
	TlsMode             string                `json:"tlsMode"`
	Tls                 *tlsConfigView        `json:"tls,omitempty"`
	HttpTunnel          *httpTunnelView       `json:"httpTunnel,omitempty"`
	Proxy               *driver.ProxyConfig   `json:"proxy,omitempty"`
	Options             *driver.EngineOptions `json:"options,omitempty"`
	HideSystemDatabases bool                  `json:"hideSystemDatabases,omitempty"`
	CloudPreset         string                `json:"cloudPreset,omitempty"`
	SourceHostID        string                `json:"sourceHostId,omitempty"`
	SourceAppID         string                `json:"sourceAppId,omitempty"`
	SortOrder           int                   `json:"sortOrder"`
	LastConnectedAt     string                `json:"lastConnectedAt,omitempty"`
	CreatedAt           string                `json:"createdAt"`
	UpdatedAt           string                `json:"updatedAt"`
}

type probeTrustSSHResult struct {
	State          string `json:"state"`
	SSHFingerprint string `json:"sshFingerprint"`
	Changed        bool   `json:"changed"`
	SSHAddress     string `json:"sshAddress"`
	SSHPort        int    `json:"sshPort"`
}

type probeReadyResult struct {
	State         string              `json:"state"`
	ProbeID       string              `json:"probeId"`
	Connection    ConnectionView      `json:"connection"`
	ServerVersion string              `json:"serverVersion"`
	LatencyMs     int64               `json:"latencyMs"`
	Capabilities  driver.Capabilities `json:"capabilities"`
	Warnings      []string            `json:"warnings,omitempty"`
}

// ParsedURI mirrors DbParsedUri (never returning plaintext password).
type ParsedURI struct {
	Engine       string                `json:"engine"`
	Host         string                `json:"host,omitempty"`
	Port         int                   `json:"port,omitempty"`
	DatabaseName string                `json:"databaseName,omitempty"`
	Username     string                `json:"username,omitempty"`
	HasPassword  bool                  `json:"hasPassword"`
	TlsMode      string                `json:"tlsMode,omitempty"`
	Options      *driver.EngineOptions `json:"options,omitempty"`
	Warnings     []string              `json:"warnings,omitempty"`
}

type appStatusView struct {
	Installed            *bool  `json:"installed"`
	Running              *bool  `json:"running"`
	Version              string `json:"version,omitempty"`
	Port                 int    `json:"port,omitempty"`
	Residue              bool   `json:"residue,omitempty"`
	BindAddress          string `json:"bindAddress,omitempty"`
	ConfigPath           string `json:"configPath,omitempty"`
	AllowRemoteEffective *bool  `json:"allowRemoteEffective,omitempty"`
}

type fromHostAppResult struct {
	Draft                connectionDraft `json:"draft"`
	ExistingConnectionID string          `json:"existingConnectionId,omitempty"`
	DetectedStatus       *appStatusView  `json:"detectedStatus,omitempty"`
	Warnings             []string        `json:"warnings,omitempty"`
}

type discoveredDatabase struct {
	ID                   string          `json:"id"`
	HostID               string          `json:"hostId"`
	Source               string          `json:"source"`
	Engine               string          `json:"engine"`
	Name                 string          `json:"name"`
	AppID                string          `json:"appId,omitempty"`
	ContainerID          string          `json:"containerId,omitempty"`
	ContainerName        string          `json:"containerName,omitempty"`
	Image                string          `json:"image,omitempty"`
	Version              string          `json:"version,omitempty"`
	Host                 string          `json:"host"`
	Port                 int             `json:"port"`
	BindAddress          string          `json:"bindAddress,omitempty"`
	ConfigPath           string          `json:"configPath,omitempty"`
	AllowRemoteEffective *bool           `json:"allowRemoteEffective,omitempty"`
	Running              bool            `json:"running"`
	ExistingConnectionID string          `json:"existingConnectionId,omitempty"`
	SuggestedDraft       connectionDraft `json:"suggestedDraft"`
}

type discoverHostResult struct {
	HostID   string               `json:"hostId"`
	Items    []discoveredDatabase `json:"items"`
	Warnings []string             `json:"warnings,omitempty"`
}

// sshTunnelCredential is stored inside go-keyring / session memory (never in SQLite).
type sshTunnelCredential struct {
	Secret  string `json:"secret,omitempty"`
	KeyPath string `json:"keyPath,omitempty"`
}

type queryExecuteParams struct {
	SessionID          string          `json:"sessionId"`
	SQL                string          `json:"sql"`
	Parameters         json.RawMessage `json:"parameters,omitempty"`
	MaxRows            int             `json:"maxRows,omitempty"`
	ContinueOnError    bool            `json:"continueOnError,omitempty"`
	ConfirmedDangerous bool            `json:"confirmedDangerous,omitempty"`
	DatabaseName       string          `json:"databaseName,omitempty"`
	SchemaName         string          `json:"schemaName,omitempty"`
}

type queryExecuteResult struct {
	ExecutionID          string   `json:"executionId"`
	StatementCount       int      `json:"statementCount"`
	RequiresConfirmation bool     `json:"requiresConfirmation,omitempty"`
	DangerousReasons     []string `json:"dangerousReasons,omitempty"`
	DangerousStatements  []string `json:"dangerousStatements,omitempty"`
}
