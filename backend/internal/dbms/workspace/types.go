// Package workspace implements RelayDock's open collaborative workspace alternative
// to proprietary cloud sync: Argon2id+AES-256-GCM encrypted .rdws bundles,
// Navicat .ncx XML connection importer, and Git-dir / WebDAV / S3 sync.
package workspace

import (
	"encoding/json"

	"remoteinstaller.local/core/internal/state"
)

const (
	RDWSFormatMagic   = "relaydock.workspace.v1"
	RDWSFormatVersion = 1
	MinPassphraseLen  = 8

	Argon2Time      uint32 = 3
	Argon2MemoryKiB uint32 = 64 * 1024 // 64 MiB
	Argon2Threads   uint8  = 4
	Argon2KeyLen    uint32 = 32 // AES-256

	MaxWorkspaceFileBytes = 64 * 1024 * 1024 // 64 MiB
)

// ExportScope mirrors DbWorkspaceExportScope.
type ExportScope struct {
	Groups       *bool `json:"groups,omitempty"`
	Connections  *bool `json:"connections,omitempty"`
	SavedQueries *bool `json:"savedQueries,omitempty"`
	Snippets     *bool `json:"snippets,omitempty"`
	Favorites    *bool `json:"favorites,omitempty"`
	Profiles     *bool `json:"profiles,omitempty"`
	Models       *bool `json:"models,omitempty"`
	BI           *bool `json:"bi,omitempty"`
	Automation   *bool `json:"automation,omitempty"`
}

// AssetCounts mirrors DbWorkspaceAssetCounts.
type AssetCounts struct {
	Groups              int `json:"groups"`
	Connections         int `json:"connections"`
	SavedQueries        int `json:"savedQueries"`
	Snippets            int `json:"snippets"`
	Favorites           int `json:"favorites"`
	Profiles            int `json:"profiles"`
	Models              int `json:"models"`
	BIWorkspaces        int `json:"biWorkspaces"`
	BIDatasources       int `json:"biDatasources"`
	BIDashboards        int `json:"biDashboards"`
	AutomationBatches   int `json:"automationBatches"`
	AutomationSchedules int `json:"automationSchedules"`
	SSHTunnels          int `json:"sshTunnels,omitempty"`
}

// ImportConflict mirrors DbWorkspaceImportConflict.
type ImportConflict struct {
	Kind              string `json:"kind"`
	ID                string `json:"id,omitempty"`
	Name              string `json:"name"`
	ExistingID        string `json:"existingId,omitempty"`
	ExistingUpdatedAt string `json:"existingUpdatedAt,omitempty"`
	IncomingUpdatedAt string `json:"incomingUpdatedAt,omitempty"`
	Reason            string `json:"reason,omitempty"`
}

// ExportEncryptedParams mirrors DbWorkspaceExportEncryptedParams.
type ExportEncryptedParams struct {
	OutputToken    string       `json:"outputToken"`
	IncludeSecrets bool         `json:"includeSecrets,omitempty"`
	Passphrase     string       `json:"passphrase,omitempty"`
	Include        *ExportScope `json:"include,omitempty"`
}

// ExportEncryptedResult mirrors DbWorkspaceExportEncryptedResult.
type ExportEncryptedResult struct {
	BytesWritten    int64       `json:"bytesWritten"`
	Encrypted       bool        `json:"encrypted"`
	IncludedSecrets bool        `json:"includedSecrets"`
	Counts          AssetCounts `json:"counts"`
}

// ImportPreviewParams mirrors DbWorkspaceImportPreviewParams.
type ImportPreviewParams struct {
	FileToken  string `json:"fileToken"`
	Passphrase string `json:"passphrase,omitempty"`
}

// ImportPreviewResult mirrors DbWorkspaceImportPreviewResult.
// It NEVER contains any plaintext credentials.
type ImportPreviewResult struct {
	FormatVersion int              `json:"formatVersion"`
	Encrypted     bool             `json:"encrypted"`
	HasSecrets    bool             `json:"hasSecrets"`
	Counts        AssetCounts      `json:"counts"`
	Conflicts     []ImportConflict `json:"conflicts"`
	Warnings      []string         `json:"warnings"`
}

// ImportApplyParams mirrors DbWorkspaceImportApplyParams.
type ImportApplyParams struct {
	FileToken      string `json:"fileToken"`
	Passphrase     string `json:"passphrase,omitempty"`
	ConflictPolicy string `json:"conflictPolicy"` // skip | overwrite | rename
	IncludeSecrets bool   `json:"includeSecrets,omitempty"`
	Confirmed      bool   `json:"confirmed,omitempty"`
}

// ImportApplyResult mirrors DbWorkspaceImportApplyResult.
type ImportApplyResult struct {
	Imported        AssetCounts `json:"imported"`
	Skipped         AssetCounts `json:"skipped"`
	SecretsImported int         `json:"secretsImported"`
	Warnings        []string    `json:"warnings"`
}

// NcxConnectionPreview mirrors DbNcxConnectionPreview.
// It NEVER contains any plaintext password.
type NcxConnectionPreview struct {
	Index               int      `json:"index"`
	Name                string   `json:"name"`
	SourceConnType      string   `json:"sourceConnType"`
	Engine              string   `json:"engine,omitempty"`
	Supported           bool     `json:"supported"`
	Host                string   `json:"host,omitempty"`
	Port                int      `json:"port,omitempty"`
	DatabaseName        string   `json:"databaseName,omitempty"`
	Username            string   `json:"username,omitempty"`
	GroupName           string   `json:"groupName,omitempty"`
	TransportMode       string   `json:"transportMode"`
	SSHHost             string   `json:"sshHost,omitempty"`
	SSHPort             int      `json:"sshPort,omitempty"`
	SSHUser             string   `json:"sshUser,omitempty"`
	TLSMode             string   `json:"tlsMode,omitempty"`
	HasPassword         bool     `json:"hasPassword"`
	PasswordDecryptable bool     `json:"passwordDecryptable"`
	HasSSHPassword      bool     `json:"hasSshPassword,omitempty"`
	Conflict            bool     `json:"conflict,omitempty"`
	Warnings            []string `json:"warnings,omitempty"`
}

// ImportNcxPreviewParams mirrors DbWorkspaceImportNcxPreviewParams.
type ImportNcxPreviewParams struct {
	FileToken        string `json:"fileToken"`
	DecryptPasswords bool   `json:"decryptPasswords,omitempty"`
}

// ImportNcxPreviewResult mirrors DbWorkspaceImportNcxPreviewResult.
type ImportNcxPreviewResult struct {
	Connections []NcxConnectionPreview `json:"connections"`
	Warnings    []string               `json:"warnings"`
}

// ImportNcxApplyParams mirrors DbWorkspaceImportNcxApplyParams.
type ImportNcxApplyParams struct {
	FileToken        string `json:"fileToken"`
	SelectedIndexes  []int  `json:"selectedIndexes,omitempty"`
	ConflictPolicy   string `json:"conflictPolicy"` // skip | overwrite | rename
	DecryptPasswords bool   `json:"decryptPasswords,omitempty"`
	TargetGroupID    string `json:"targetGroupId,omitempty"`
	Confirmed        bool   `json:"confirmed,omitempty"`
}

// ImportNcxApplyResult mirrors DbWorkspaceImportNcxApplyResult.
type ImportNcxApplyResult struct {
	Imported        int      `json:"imported"`
	Skipped         int      `json:"skipped"`
	SecretsImported int      `json:"secretsImported"`
	Warnings        []string `json:"warnings"`
}

// ExportNcxParams mirrors DbWorkspaceExportNcxParams in packages/protocol/index.ts.
type ExportNcxParams struct {
	OutputToken               string   `json:"outputToken"`
	ConnectionIDs             []string `json:"connectionIds,omitempty"`
	IncludeEncryptedPasswords bool     `json:"includeEncryptedPasswords,omitempty"`
	NavicatVersion            string   `json:"navicatVersion,omitempty"` // "12" | "11"
}

// ExportNcxResult mirrors DbWorkspaceExportNcxResult in packages/protocol/index.ts.
type ExportNcxResult struct {
	ExportedCount int      `json:"exportedCount"`
	BytesWritten  int64    `json:"bytesWritten"`
	Warnings      []string `json:"warnings,omitempty"`
}

// SyncConfigDraft mirrors DbWorkspaceSyncConfigDraft.
// Local Git directory selection is strictly accepted via top-level DirToken (translated by Electron FileGrants).
type SyncConfigDraft struct {
	Mode           string `json:"mode"`
	WebDAVURL      string `json:"webdavUrl,omitempty"`
	WebDAVUser     string `json:"webdavUser,omitempty"`
	S3Endpoint     string `json:"s3Endpoint,omitempty"`
	S3Region       string `json:"s3Region,omitempty"`
	S3Bucket       string `json:"s3Bucket,omitempty"`
	S3Prefix       string `json:"s3Prefix,omitempty"`
	S3AccessKey    string `json:"s3AccessKey,omitempty"`
	EncryptRemote  *bool  `json:"encryptRemote,omitempty"`
	IncludeSecrets *bool  `json:"includeSecrets,omitempty"`
}

// SyncConfigSaveParams mirrors DbWorkspaceSyncConfigSaveParams.
type SyncConfigSaveParams struct {
	Config          SyncConfigDraft `json:"config"`
	DirToken        string          `json:"dirToken,omitempty"`
	AuthSecret      string          `json:"authSecret,omitempty"`
	ClearAuthSecret bool            `json:"clearAuthSecret,omitempty"`
	Passphrase      string          `json:"passphrase,omitempty"`
	ClearPassphrase bool            `json:"clearPassphrase,omitempty"`
}

// SyncRunParams mirrors DbWorkspaceSyncRunParams.
type SyncRunParams struct {
	Direction      string `json:"direction"` // push | pull | status
	DirToken       string `json:"dirToken,omitempty"`
	ConflictPolicy string `json:"conflictPolicy,omitempty"` // skip | overwrite | rename
	Confirmed      bool   `json:"confirmed,omitempty"`
}

// SyncRunResult mirrors DbWorkspaceSyncRunResult.
type SyncRunResult struct {
	Direction    string           `json:"direction"`
	Mode         string           `json:"mode"`
	Summary      string           `json:"summary"`
	FilesChanged []string         `json:"filesChanged"`
	Conflicts    []ImportConflict `json:"conflicts"`
	SyncedAt     string           `json:"syncedAt"`
	Warnings     []string         `json:"warnings"`
}

// --- Internal .rdws envelope & payload structures ---

type rdwsKDFParams struct {
	Algorithm string `json:"algorithm"`
	Salt      string `json:"salt"`
	Time      uint32 `json:"time"`
	MemoryKiB uint32 `json:"memoryKiB"`
	Threads   uint8  `json:"threads"`
	KeyLen    uint32 `json:"keyLen"`
}

type rdwsEnvelope struct {
	Magic         string          `json:"magic"`
	FormatVersion int             `json:"formatVersion"`
	Encrypted     bool            `json:"encrypted"`
	HasSecrets    bool            `json:"hasSecrets"`
	ExportedAt    string          `json:"exportedAt"`
	KDF           *rdwsKDFParams  `json:"kdf,omitempty"`
	Cipher        string          `json:"cipher,omitempty"`
	Nonce         string          `json:"nonce,omitempty"`
	Ciphertext    string          `json:"ciphertext,omitempty"`
	Payload       json.RawMessage `json:"payload,omitempty"`
}

// workspaceSecrets is strictly present ONLY inside encrypted .rdws payloads when includeSecrets=true.
type workspaceSecrets struct {
	ConnectionPasswords  map[string]string `json:"connectionPasswords,omitempty"`
	ConnectionTlsKeyPass map[string]string `json:"connectionTlsKeyPass,omitempty"`
	ConnectionHttpAuth   map[string]string `json:"connectionHttpAuth,omitempty"`
	SshTunnelCredentials map[string]string `json:"sshTunnelCredentials,omitempty"`
	BatchNotifySecrets   map[string]string `json:"batchNotifySecrets,omitempty"`
}

func (ws *workspaceSecrets) clearAll() {
	if ws == nil {
		return
	}
	clear(ws.ConnectionPasswords)
	clear(ws.ConnectionTlsKeyPass)
	clear(ws.ConnectionHttpAuth)
	clear(ws.SshTunnelCredentials)
	clear(ws.BatchNotifySecrets)
}

func (ws *workspaceSecrets) totalCount() int {
	if ws == nil {
		return 0
	}
	return len(ws.ConnectionPasswords) +
		len(ws.ConnectionTlsKeyPass) +
		len(ws.ConnectionHttpAuth) +
		len(ws.SshTunnelCredentials) +
		len(ws.BatchNotifySecrets)
}

type rdwsPayload struct {
	FormatVersion       int                          `json:"formatVersion"`
	Groups              []state.DbGroup              `json:"groups,omitempty"`
	SSHTunnels          []state.DbSshTunnel          `json:"sshTunnels,omitempty"`
	Connections         []state.DbConnection         `json:"connections,omitempty"`
	SavedQueries        []state.DbSavedQuery         `json:"savedQueries,omitempty"`
	Snippets            []state.DbQuerySnippet       `json:"snippets,omitempty"`
	Favorites           []state.DbFavorite           `json:"favorites,omitempty"`
	Profiles            []state.DbProfile            `json:"profiles,omitempty"`
	Models              []state.DbModel              `json:"models,omitempty"`
	BIWorkspaces        []state.DbBiWorkspace        `json:"biWorkspaces,omitempty"`
	BIDatasources       []state.DbBiDatasource       `json:"biDatasources,omitempty"`
	BIDashboards        []state.DbBiDashboard        `json:"biDashboards,omitempty"`
	AutomationBatches   []state.DbAutomationBatch    `json:"automationBatches,omitempty"`
	AutomationSchedules []state.DbAutomationSchedule `json:"automationSchedules,omitempty"`
	Secrets             *workspaceSecrets            `json:"secrets,omitempty"`
}

func (p *rdwsPayload) counts() AssetCounts {
	return AssetCounts{
		Groups:              len(p.Groups),
		Connections:         len(p.Connections),
		SavedQueries:        len(p.SavedQueries),
		Snippets:            len(p.Snippets),
		Favorites:           len(p.Favorites),
		Profiles:            len(p.Profiles),
		Models:              len(p.Models),
		BIWorkspaces:        len(p.BIWorkspaces),
		BIDatasources:       len(p.BIDatasources),
		BIDashboards:        len(p.BIDashboards),
		AutomationBatches:   len(p.AutomationBatches),
		AutomationSchedules: len(p.AutomationSchedules),
		SSHTunnels:          len(p.SSHTunnels),
	}
}
