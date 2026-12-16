package dbms

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/netx"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const probeTTL = 3 * time.Minute

type sshChallengeKey struct {
	address string
	port    int
}

type pendingSSHChallenge struct {
	fingerprint string
	changed     bool
	expires     time.Time
}

type testedProbe struct {
	draft          connectionDraft
	existing       *state.DbConnection
	sshFingerprint string
	password       string
	passwordDirty  bool
	clearPassword  bool
	rememberPass   bool
	tlsKeyPass     string
	tlsPassDirty   bool
	clearTlsPass   bool
	httpSecret     string
	httpSecDirty   bool
	clearHttpSec   bool
	proxyPassword  string
	proxyPassDirty bool
	clearProxyPass bool
	sshSecret      string
	sshKeyPath     string
	sshCredDirty   bool
	rememberSSH    bool
	expires        time.Time
}

// --- Connection projection & persistence helpers ---

func (s *Service) projectConnection(ctx context.Context, c state.DbConnection) ConnectionView {
	envTag := c.EnvTag
	if envTag == "" {
		envTag = "dev"
	}
	authMode := c.AuthMode
	if authMode == "" {
		if c.Engine == "sqlite" {
			authMode = "none"
		} else {
			authMode = "password"
		}
	}
	tlsMode := c.TlsMode
	if tlsMode == "" {
		if c.Engine == "sqlite" {
			tlsMode = "disabled"
		} else {
			tlsMode = "preferred"
		}
	}

	view := ConnectionView{
		ID:              c.ID,
		GroupID:         c.GroupID,
		Name:            c.Name,
		Engine:          c.Engine,
		DialectVariant:  c.DialectVariant,
		Color:           c.Color,
		EnvTag:          envTag,
		ReadOnly:        c.ReadOnly,
		SafeMode:        c.SafeMode,
		Host:            c.Host,
		Port:            c.Port,
		DatabaseName:    c.DatabaseName,
		RemoteFilePath:  c.RemoteFilePath,
		Username:        c.Username,
		AuthMode:        authMode,
		PasswordSet:     c.PasswordSet,
		TransportMode:   c.TransportMode,
		SshHostID:       c.SshHostID,
		SshTunnelID:     c.SshTunnelID,
		TlsMode:         tlsMode,
		SourceHostID:    c.SourceHostID,
		SourceAppID:     c.SourceAppID,
		SortOrder:       c.SortOrder,
		LastConnectedAt: c.LastConnectedAt,
		CreatedAt:       c.CreatedAt,
		UpdatedAt:       c.UpdatedAt,
	}
	if c.FilePath != "" {
		view.FileName = filepath.Base(c.FilePath)
	}
	if len(c.OptionsJSON) > 0 {
		metaOpts := driver.ParseConnectionMetaOptions(c.OptionsJSON)
		engOpts := metaOpts.EngineOptions
		view.Options = &engOpts
		if metaOpts.Proxy != nil {
			px := *metaOpts.Proxy
			if c.ID != "" && s.store != nil {
				px.HasPassword = s.store.HasDbConnectionProxySecret(ctx, c.ID)
			}
			view.Proxy = &px
		}
		view.HideSystemDatabases = metaOpts.HideSystemDatabases
		view.CloudPreset = metaOpts.CloudPreset
	}
	if len(c.TlsConfigJSON) > 0 || c.TlsKeyPassSet || tlsMode != "disabled" {
		var stored tlsConfigStored
		_ = json.Unmarshal(c.TlsConfigJSON, &stored)
		view.Tls = &tlsConfigView{
			Mode:             tlsMode,
			ServerName:       stored.ServerName,
			MinVersion:       stored.MinVersion,
			AllowLegacyTLS:   stored.AllowLegacyTLS,
			CAConfigured:     stored.CAPath != "",
			CertConfigured:   stored.CertPath != "",
			KeyConfigured:    stored.KeyPath != "",
			KeyPassphraseSet: c.TlsKeyPassSet,
			CAName:           stored.CAName,
			CertName:         stored.CertName,
			KeyName:          stored.KeyName,
		}
	}
	if c.HttpTunnelURL != "" {
		var stored httpTunnelStored
		_ = json.Unmarshal(c.HttpTunnelConfigJSON, &stored)
		view.HttpTunnel = &httpTunnelView{
			URL:               c.HttpTunnelURL,
			AuthMode:          stored.AuthMode,
			Username:          stored.Username,
			AuthSet:           c.HttpTunnelAuthSet,
			AllowInsecureHTTP: stored.AllowInsecureHTTP,
			Headers:           stored.Headers,
			ScriptType:        stored.ScriptType,
			Encoding:          stored.Encoding,
			UseBase64:         stored.UseBase64,
		}
	}

	credReady := true
	switch c.Engine {
	case "sqlite":
		credReady = c.FilePath != "" || c.RemoteFilePath != "" || (c.TransportMode == "http_tunnel" && c.HttpTunnelURL != "")
	case "redis", "dm":
		credReady = true
	case "clickhouse", "elasticsearch":
		if authMode == "api_key" || authMode == "token" {
			credReady = c.PasswordSet
		} else {
			credReady = true
		}
	default:
		if authMode == "password" {
			credReady = c.PasswordSet
		}
	}

	if c.TransportMode == "standalone_ssh" && c.SshTunnelID != "" {
		if tun, err := s.store.GetDbSshTunnel(ctx, c.SshTunnelID); err == nil {
			view.SshTunnel = &tun
			if !tun.CredentialReady {
				credReady = false
			}
		} else {
			credReady = false
		}
	} else if c.TransportMode == "relaydock_host" && c.SshHostID != "" {
		if host, err := s.store.Host(ctx, c.SshHostID); err != nil || !host.CredentialReady {
			credReady = false
		}
	}
	view.CredentialReady = credReady
	return view
}

// resolveSavedConfig loads a saved connection + secrets + builds a DialerHandle.
// Caller must close ResolvedConfig.Dialer on error (or pass ownership to driver OpenPool/OpenPinned).
func (s *Service) resolveSavedConfig(ctx context.Context, connID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error) {
	conn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return driver.ResolvedConfig{}, err
	}
	return s.resolveConfigFromModel(ctx, conn, nil, databaseOverride, schemaOverride, forceReadOnly)
}

type secretOverrides struct {
	password       *string
	tlsKeyPass     *string
	httpSecret     *string
	clearHttpSec   bool
	proxyPassword  *string
	clearProxyPass bool
	sshTunnel      *sshTunnelDraft
	sshFP          string
	sshSecret      string
	sshKeyPath     string
	tlsStored      *tlsConfigStored
	httpStored     *httpTunnelStored
	filePath       string
}

func (s *Service) resolveConfigFromModel(ctx context.Context, conn state.DbConnection, ov *secretOverrides, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error) {
	metaOpts := driver.ParseConnectionMetaOptions(conn.OptionsJSON)
	opts := metaOpts.EngineOptions

	timeoutSec := 30
	if settings, err := s.store.Settings(ctx); err == nil && settings.ConnectionTimeoutSeconds > 0 {
		timeoutSec = settings.ConnectionTimeoutSeconds
	}

	// Password resolution
	var password string
	if ov != nil && ov.password != nil {
		password = *ov.password
	} else if conn.PasswordRef != "" {
		pw, err := s.store.ReadSecret(conn.PasswordRef)
		if err != nil && conn.Engine != "redis" && conn.Engine != "sqlite" {
			return driver.ResolvedConfig{}, err
		}
		password = pw
	}

	// TLS config & key passphrase
	var tlsStored tlsConfigStored
	if ov != nil && ov.tlsStored != nil {
		tlsStored = *ov.tlsStored
	} else if len(conn.TlsConfigJSON) > 0 {
		_ = json.Unmarshal(conn.TlsConfigJSON, &tlsStored)
	}
	var tlsPass string
	if ov != nil && ov.tlsKeyPass != nil {
		tlsPass = *ov.tlsKeyPass
	} else if conn.TlsKeyPassRef != "" {
		tlsPass, _ = s.store.ReadSecret(conn.TlsKeyPassRef)
	}

	// HTTP tunnel config & auth secret
	var httpStored httpTunnelStored
	if ov != nil && ov.httpStored != nil {
		httpStored = *ov.httpStored
	} else if len(conn.HttpTunnelConfigJSON) > 0 {
		_ = json.Unmarshal(conn.HttpTunnelConfigJSON, &httpStored)
	}
	var httpSecret string
	if ov != nil && ov.httpSecret != nil {
		httpSecret = *ov.httpSecret
	} else if (ov == nil || !ov.clearHttpSec) && conn.HttpTunnelAuthRef != "" {
		if sec, err := s.store.ReadSecret(conn.HttpTunnelAuthRef); err == nil {
			httpSecret = sec
		}
	}

	// Per-connection proxy config & proxy_password secret slot
	var netxProxy *netx.ProxyConfig
	if metaOpts.Proxy != nil && metaOpts.Proxy.Enabled {
		var proxyPass string
		if ov != nil && ov.proxyPassword != nil {
			proxyPass = *ov.proxyPassword
		} else if (ov == nil || !ov.clearProxyPass) && conn.ID != "" {
			if sec, ok, err := s.store.ReadDbConnectionProxySecret(ctx, conn.ID); err == nil && ok {
				proxyPass = sec
			}
		}
		netxProxy = &netx.ProxyConfig{
			Enabled:  true,
			Scheme:   metaOpts.Proxy.Scheme,
			Host:     metaOpts.Proxy.Host,
			Port:     metaOpts.Proxy.Port,
			Username: metaOpts.Proxy.Username,
			Password: proxyPass,
		}
	}

	filePath := conn.FilePath
	if ov != nil && ov.filePath != "" {
		filePath = ov.filePath
	}
	managedRemoteSnap := false
	if conn.Engine == "sqlite" && conn.TransportMode == "relaydock_host" && strings.TrimSpace(conn.RemoteFilePath) != "" {
		snapPath := s.remoteSQLiteSnapshotPath(conn.ID)
		needPull := false
		if _, stErr := os.Stat(snapPath); stErr != nil {
			needPull = true
		} else if opts.SQLite != nil && opts.SQLite.RemoteSyncMode == "auto_pull" {
			needPull = true
		}
		if needPull && conn.ID != "" {
			if _, pErr := s.remoteSQLiteSync(ctx, conn.ID, "pull", false); pErr != nil {
				return driver.ResolvedConfig{}, pErr
			}
		}
		if opts.SQLite != nil && opts.SQLite.RemoteSyncMode == "read_only" {
			forceReadOnly = true
		}
		filePath = snapPath
		managedRemoteSnap = true
	}

	// Build netx DialerHandle for networked engines (and SQLite over http_tunnel)
	var dialerHandle *netx.DialerHandle
	if conn.Engine != "sqlite" || conn.TransportMode == "http_tunnel" {
		tcfg := netx.TransportConfig{
			Mode:           conn.TransportMode,
			TargetHost:     conn.Host,
			TargetPort:     conn.Port,
			Timeout:        time.Duration(timeoutSec) * time.Second,
			KeepAlive:      time.Duration(max(opts.KeepAliveSeconds, 30)) * time.Second,
			UseGlobalProxy: opts.UseGlobalProxy,
			Proxy:          netxProxy,
			TLS: netx.TLSOptions{
				Mode:           conn.TlsMode,
				ServerName:     tlsStored.ServerName,
				MinVersion:     tlsStored.MinVersion,
				AllowLegacyTLS: tlsStored.AllowLegacyTLS,
				CAPath:         tlsStored.CAPath,
				CertPath:       tlsStored.CertPath,
				KeyPath:        tlsStored.KeyPath,
				KeyPassphrase:  tlsPass,
			},
			HTTPTunnelURL:     conn.HttpTunnelURL,
			AllowInsecureHTTP: httpStored.AllowInsecureHTTP,
			HTTPTunnel: netx.HTTPTunnelConfig{
				URL:               conn.HttpTunnelURL,
				AuthMode:          httpStored.AuthMode,
				Username:          httpStored.Username,
				Secret:            httpSecret,
				AllowInsecureHTTP: httpStored.AllowInsecureHTTP,
				Headers:           httpStored.Headers,
				ScriptType:        httpStored.ScriptType,
				Encoding:          httpStored.Encoding,
				UseBase64:         httpStored.UseBase64,
			},
		}

		switch conn.TransportMode {
		case "relaydock_host":
			host, err := s.store.Host(ctx, conn.SshHostID)
			if err != nil {
				return driver.ResolvedConfig{}, err
			}
			tcfg.RelayHost = &host

		case "standalone_ssh":
			sshCfg, err := s.resolveStandaloneSSHConfig(ctx, conn.SshTunnelID, ov)
			if err != nil {
				return driver.ResolvedConfig{}, err
			}
			sshCfg.UseProxy = opts.UseGlobalProxy
			sshCfg.Timeout = tcfg.Timeout
			tcfg.StandaloneSSH = &sshCfg
		}

		dh, err := s.dialerFactory.Build(ctx, tcfg)
		if err != nil {
			return driver.ResolvedConfig{}, err
		}
		dialerHandle = dh
	}

	dbName := conn.DatabaseName
	if strings.TrimSpace(databaseOverride) != "" {
		dbName = strings.TrimSpace(databaseOverride)
	}
	schemaName := schemaOverride
	if schemaName == "" {
		if opts.PostgreSQL != nil && opts.PostgreSQL.Schema != "" {
			schemaName = opts.PostgreSQL.Schema
		} else if opts.MSSQL != nil && opts.MSSQL.Schema != "" {
			schemaName = opts.MSSQL.Schema
		} else if opts.Oracle != nil && opts.Oracle.Schema != "" {
			schemaName = opts.Oracle.Schema
		} else if opts.OceanBaseOracle != nil && opts.OceanBaseOracle.Schema != "" {
			schemaName = opts.OceanBaseOracle.Schema
		} else if opts.Kingbase != nil && opts.Kingbase.Schema != "" {
			schemaName = opts.Kingbase.Schema
		} else if opts.OpenGauss != nil && opts.OpenGauss.Schema != "" {
			schemaName = opts.OpenGauss.Schema
		} else if opts.DM != nil && opts.DM.Schema != "" {
			schemaName = opts.DM.Schema
		}
	}

	return driver.ResolvedConfig{
		ConnectionID:          conn.ID,
		ConnectionName:        conn.Name,
		Engine:                conn.Engine,
		DialectVariant:        conn.DialectVariant,
		EnvTag:                conn.EnvTag,
		ReadOnly:              conn.ReadOnly || forceReadOnly,
		SafeMode:              conn.SafeMode,
		Host:                  conn.Host,
		Port:                  conn.Port,
		DatabaseName:          dbName,
		SchemaName:            schemaName,
		FilePath:              filePath,
		RemoteFilePath:        conn.RemoteFilePath,
		ManagedRemoteSnapshot: managedRemoteSnap,
		Username:              conn.Username,
		Password:              password,
		AuthMode:              conn.AuthMode,
		TLSMode:               conn.TlsMode,
		Options:               opts,
		Proxy:                 metaOpts.Proxy,
		HideSystemDatabases:   metaOpts.HideSystemDatabases,
		CloudPreset:           metaOpts.CloudPreset,
		DataDir:               s.dataDir,
		Dialer:                dialerHandle,
		TimeoutSeconds:        timeoutSec,
	}, nil
}

func (s *Service) resolveStandaloneSSHConfig(ctx context.Context, tunnelID string, ov *secretOverrides) (remote.StandaloneSSHConfig, error) {
	var stored *state.DbSshTunnel
	if tunnelID != "" {
		if t, err := s.store.GetDbSshTunnel(ctx, tunnelID); err == nil {
			stored = &t
		}
	}

	var cfg remote.StandaloneSSHConfig
	if ov != nil && ov.sshTunnel != nil {
		cfg.Address = ov.sshTunnel.Address
		cfg.Port = ov.sshTunnel.Port
		cfg.Username = ov.sshTunnel.Username
		cfg.Auth = ov.sshTunnel.Auth
		cfg.Fingerprint = ov.sshFP
		cfg.Secret = ov.sshSecret
		cfg.KeyPath = ov.sshKeyPath
	} else if stored != nil {
		cfg.Address = stored.Address
		cfg.Port = stored.Port
		cfg.Username = stored.Username
		cfg.Auth = stored.Auth
		cfg.Fingerprint = stored.Fingerprint
	} else {
		return remote.StandaloneSSHConfig{}, rpc.Error("BAD_PARAMS", "缺少独立 SSH 隧道配置")
	}

	if ov != nil && ov.sshFP != "" {
		cfg.Fingerprint = ov.sshFP
	}
	if cfg.Fingerprint == "" && stored != nil {
		cfg.Fingerprint = stored.Fingerprint
	}

	// If no new secret/key was supplied in override, load from stored tunnel credential ref
	if cfg.Secret == "" && cfg.KeyPath == "" && stored != nil && stored.CredentialRef != "" {
		raw, err := s.store.ReadSecret(stored.CredentialRef)
		if err != nil {
			return remote.StandaloneSSHConfig{}, err
		}
		var cred sshTunnelCredential
		if json.Unmarshal([]byte(raw), &cred) == nil && (cred.Secret != "" || cred.KeyPath != "") {
			cfg.Secret = cred.Secret
			cfg.KeyPath = cred.KeyPath
		} else {
			cfg.Secret = raw
		}
	}
	return cfg, nil
}

// --- db.connection.probe & db.connection.save ---

func (s *Service) probeConnection(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		Connection            *connectionDraft `json:"connection"`
		ConnectionID          string           `json:"connectionId"`
		AcceptSSHFingerprint  string           `json:"acceptSshFingerprint"`
		ReplaceSSHFingerprint bool             `json:"replaceSshFingerprint"`
		ProxyPassword         *string          `json:"proxyPassword"`
		ClearProxyPassword    bool             `json:"clearProxyPassword"`
	}
	if err := rpc.Decode(raw, &p); err != nil {
		return nil, err
	}
	if p.ClearProxyPassword && p.ProxyPassword != nil && *p.ProxyPassword != "" {
		return nil, rpc.Error("BAD_PARAMS", "proxyPassword 与 clearProxyPassword 不能同时指定")
	}
	if (p.Connection == nil) == (p.ConnectionID == "") {
		return nil, rpc.Error("BAD_PARAMS", "请提供待测试的连接配置或已保存连接 ID")
	}

	var existing *state.DbConnection
	var model state.DbConnection
	var draft connectionDraft

	if p.ConnectionID != "" {
		c, err := s.store.GetDbConnection(ctx, p.ConnectionID)
		if err != nil {
			return nil, err
		}
		existing = &c
		model = c
		draft = draftFromStored(c)
	} else {
		draft = *p.Connection
		if draft.ID != "" {
			if c, err := s.store.GetDbConnection(ctx, draft.ID); err == nil {
				existing = &c
			}
		}
		var err error
		model, err = mergeDraftIntoModel(draft, existing)
		if err != nil {
			return nil, err
		}
	}

	// Validate engine support early
	drv, err := driver.Get(model.Engine)
	if err != nil {
		return nil, err
	}

	isRemoteSQLite := model.Engine == "sqlite" && model.TransportMode == "relaydock_host" && strings.TrimSpace(model.RemoteFilePath) != ""
	isHTTPTunnelSQLite := model.Engine == "sqlite" && model.TransportMode == "http_tunnel"

	// Enforce SQLite path safety before touching any local file
	if model.Engine == "sqlite" && !isRemoteSQLite && !isHTTPTunnelSQLite {
		if _, err := driver.ValidateSQLitePath(model.FilePath, s.dataDir); err != nil {
			return nil, err
		}
	}

	// Validate per-connection proxy early if enabled
	if draft.Proxy != nil && draft.Proxy.Enabled {
		if _, err := netx.ValidateProxyConfig(&netx.ProxyConfig{
			Enabled:  true,
			Scheme:   draft.Proxy.Scheme,
			Host:     draft.Proxy.Host,
			Port:     draft.Proxy.Port,
			Username: draft.Proxy.Username,
		}); err != nil {
			return nil, err
		}
	}

	// Validate HTTP tunnel rules early
	if model.TransportMode == "http_tunnel" {
		allowInsecure := draft.HttpTunnel != nil && draft.HttpTunnel.AllowInsecureHTTP
		if _, err := netx.ValidateHTTPTunnel(model.HttpTunnelURL, allowInsecure); err != nil {
			return nil, err
		}
	}

	// Prepare overrides for probe
	ov := &secretOverrides{
		filePath:       model.FilePath,
		clearProxyPass: p.ClearProxyPassword,
	}
	if draft.Password != nil {
		ov.password = draft.Password
	}
	if p.ProxyPassword != nil && *p.ProxyPassword != "" {
		pp := *p.ProxyPassword
		ov.proxyPassword = &pp
	}
	if draft.Tls != nil {
		tlsSt := mergeTLSStored(existing, draft.Tls)
		ov.tlsStored = &tlsSt
		if draft.Tls.KeyPassphrase != "" {
			kp := draft.Tls.KeyPassphrase
			ov.tlsKeyPass = &kp
		}
	}
	if draft.HttpTunnel != nil {
		hs := httpTunnelStored{
			AuthMode:          draft.HttpTunnel.AuthMode,
			Username:          draft.HttpTunnel.Username,
			AllowInsecureHTTP: draft.HttpTunnel.AllowInsecureHTTP,
			Headers:           draft.HttpTunnel.Headers,
			ScriptType:        draft.HttpTunnel.ScriptType,
			Encoding:          draft.HttpTunnel.Encoding,
			UseBase64:         draft.HttpTunnel.UseBase64,
		}
		ov.httpStored = &hs
		if draft.HttpTunnel.Secret != "" {
			hsSec := draft.HttpTunnel.Secret
			ov.httpSecret = &hsSec
		}
		ov.clearHttpSec = draft.HttpTunnel.ClearSecret
	}

	// Two-phase TOFU SSH fingerprint verification for standalone_ssh
	var acceptedSSHFP string
	if model.TransportMode == "standalone_ssh" {
		var addr string
		var port int
		var priorFP string
		if draft.SshTunnel != nil {
			addr = strings.TrimSpace(draft.SshTunnel.Address)
			port = draft.SshTunnel.Port
			ov.sshTunnel = draft.SshTunnel
			ov.sshSecret = draft.SshTunnel.Secret
			ov.sshKeyPath = draft.SshTunnel.KeyToken
		}
		if model.SshTunnelID != "" {
			if storedTun, err := s.store.GetDbSshTunnel(ctx, model.SshTunnelID); err == nil {
				if addr == "" {
					addr = storedTun.Address
					port = storedTun.Port
				}
				if storedTun.Address == addr && storedTun.Port == port {
					priorFP = storedTun.Fingerprint
				}
			}
		}
		if addr == "" || port < 1 || port > 65535 {
			return nil, rpc.Error("BAD_PARAMS", "独立 SSH 隧道缺少有效的跳板机地址或端口")
		}

		useProxy := draft.Options != nil && draft.Options.UseGlobalProxy
		if p.AcceptSSHFingerprint == "" {
			if priorFP != "" {
				// Probe host key first to detect change cleanly
				observed, dErr := s.tunnels.DiscoverStandaloneFingerprint(ctx, addr, port, useProxy)
				if dErr != nil {
					return nil, dErr
				}
				if subtle.ConstantTimeCompare([]byte(priorFP), []byte(observed)) != 1 {
					s.recordSSHChallenge(addr, port, observed, true)
					return probeTrustSSHResult{
						State:          "trust_ssh",
						SSHFingerprint: observed,
						Changed:        true,
						SSHAddress:     addr,
						SSHPort:        port,
					}, nil
				}
				acceptedSSHFP = priorFP
			} else {
				observed, dErr := s.tunnels.DiscoverStandaloneFingerprint(ctx, addr, port, useProxy)
				if dErr != nil {
					return nil, dErr
				}
				s.recordSSHChallenge(addr, port, observed, false)
				return probeTrustSSHResult{
					State:          "trust_ssh",
					SSHFingerprint: observed,
					Changed:        false,
					SSHAddress:     addr,
					SSHPort:        port,
				}, nil
			}
		} else {
			if priorFP != "" && subtle.ConstantTimeCompare([]byte(priorFP), []byte(p.AcceptSSHFingerprint)) != 1 && !p.ReplaceSSHFingerprint {
				return nil, rpc.Error("HOST_KEY_CHANGED", "独立 SSH 跳板机指纹已变化，请确认是否替换受信任指纹")
			}
			acceptedSSHFP = strings.TrimSpace(p.AcceptSSHFingerprint)
		}
		ov.sshFP = acceptedSSHFP
	}

	var serverVersion string
	var caps driver.Capabilities
	var latency int64
	var warnings []string

	if isRemoteSQLite {
		if strings.TrimSpace(model.SshHostID) == "" {
			return nil, rpc.Error("BAD_PARAMS", "远端 SQLite 连接需要指定关联的 RelayDock 主机")
		}
		host, hErr := s.store.Host(ctx, model.SshHostID)
		if hErr != nil {
			return nil, hErr
		}
		start := time.Now()
		fs, fErr := s.openRemoteSFTP(ctx, host)
		if fErr != nil {
			return nil, fErr
		}
		rInfo, sErr := fs.Stat(strings.TrimSpace(model.RemoteFilePath))
		hasWal, _ := detectRemoteWAL(fs, strings.TrimSpace(model.RemoteFilePath))
		_ = fs.Close()
		if sErr != nil || !rInfo.Mode().IsRegular() {
			return nil, rpc.Error("DB_CONNECT_FAILED", fmt.Sprintf("远端主机上不存在指定的 SQLite 文件：%s", model.RemoteFilePath))
		}
		latency = time.Since(start).Milliseconds()
		serverVersion = "SQLite (Remote SFTP)"
		caps = drv.Capabilities()
		if hasWal {
			warnings = append(warnings, "检测到远端 SQLite 存在活跃 WAL 日志文件，建议以只读模式打开或确认远端进程停止写入后再推送修改")
		}
	} else {
		resolvedCfg, err := s.resolveConfigFromModel(ctx, model, ov, "", "", false)
		if err != nil {
			return nil, err
		}

		start := time.Now()
		pinned, err := drv.OpenPinned(ctx, resolvedCfg)
		if err != nil {
			if resolvedCfg.Dialer != nil && resolvedCfg.Dialer.Close != nil {
				resolvedCfg.Dialer.Close()
			}
			return nil, err
		}
		serverVersion = pinned.ServerVersion()
		caps = pinned.Capabilities()
		_ = pinned.Close()
		latency = time.Since(start).Milliseconds()
	}

	probeID := "dbprobe-" + rpc.ID()[:16]
	tp := testedProbe{
		draft:          draft,
		existing:       existing,
		sshFingerprint: acceptedSSHFP,
		rememberPass:   draft.RememberPassword == nil || *draft.RememberPassword,
		clearPassword:  draft.ClearPassword,
		expires:        time.Now().Add(probeTTL),
	}
	if draft.Password != nil && *draft.Password != "" {
		tp.password = *draft.Password
		tp.passwordDirty = true
	}
	if draft.Tls != nil {
		if draft.Tls.KeyPassphrase != "" {
			tp.tlsKeyPass = draft.Tls.KeyPassphrase
			tp.tlsPassDirty = true
		}
		tp.clearTlsPass = draft.Tls.ClearKeyPassphrase
	}
	if draft.HttpTunnel != nil {
		if draft.HttpTunnel.Secret != "" {
			tp.httpSecret = draft.HttpTunnel.Secret
			tp.httpSecDirty = true
		}
		tp.clearHttpSec = draft.HttpTunnel.ClearSecret
	}
	if p.ProxyPassword != nil && *p.ProxyPassword != "" {
		tp.proxyPassword = *p.ProxyPassword
		tp.proxyPassDirty = true
	}
	tp.clearProxyPass = p.ClearProxyPassword
	if draft.SshTunnel != nil {
		tp.rememberSSH = draft.SshTunnel.Remember == nil || *draft.SshTunnel.Remember
		if draft.SshTunnel.Secret != "" || draft.SshTunnel.KeyToken != "" {
			tp.sshSecret = draft.SshTunnel.Secret
			tp.sshKeyPath = draft.SshTunnel.KeyToken
			tp.sshCredDirty = true
		}
	}

	s.probeMu.Lock()
	s.pruneProbesLocked(time.Now())
	s.probes[probeID] = tp
	s.probeMu.Unlock()

	if model.ID == "" {
		model.ID = rpc.ID()
	}
	if existing == nil {
		now := time.Now().UTC().Format(time.RFC3339)
		model.CreatedAt = now
		model.UpdatedAt = now
	}
	view := s.projectConnection(ctx, model)
	if tp.passwordDirty {
		view.PasswordSet = true
		view.CredentialReady = true
	}
	if view.Proxy != nil {
		if tp.clearProxyPass {
			view.Proxy.HasPassword = false
		} else if tp.proxyPassDirty {
			view.Proxy.HasPassword = true
		}
	}

	return probeReadyResult{
		State:         "ready",
		ProbeID:       probeID,
		Connection:    view,
		ServerVersion: serverVersion,
		LatencyMs:     latency,
		Capabilities:  caps,
		Warnings:      warnings,
	}, nil
}

func (s *Service) saveConnection(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		ProbeID            string           `json:"probeId"`
		Connection         *connectionDraft `json:"connection"`
		ProxyPassword      *string          `json:"proxyPassword"`
		ClearProxyPassword bool             `json:"clearProxyPassword"`
	}
	if err := rpc.Decode(raw, &p); err != nil {
		return nil, err
	}
	if p.ClearProxyPassword && p.ProxyPassword != nil && *p.ProxyPassword != "" {
		return nil, rpc.Error("BAD_PARAMS", "proxyPassword 与 clearProxyPassword 不能同时指定")
	}
	if p.ProbeID == "" && p.Connection == nil {
		return nil, rpc.Error("BAD_PARAMS", "请提供测试通过的 probeId 或连接配置")
	}

	var tested *testedProbe
	if p.ProbeID != "" {
		s.probeMu.Lock()
		tp, ok := s.probes[p.ProbeID]
		if ok {
			delete(s.probes, p.ProbeID)
		}
		s.probeMu.Unlock()
		if !ok || time.Now().After(tp.expires) {
			return nil, rpc.Error("PROBE_EXPIRED", "数据库连接测试结果已过期，请重新测试后再保存")
		}
		tested = &tp
	}

	var draft connectionDraft
	if tested != nil {
		draft = tested.draft
		if p.Connection != nil {
			overlayDraft(&draft, *p.Connection)
		}
	} else {
		draft = *p.Connection
	}

	var existing *state.DbConnection
	if draft.ID != "" {
		if c, err := s.store.GetDbConnection(ctx, draft.ID); err == nil {
			existing = &c
		}
	} else if tested != nil && tested.existing != nil {
		existing = tested.existing
	}

	model, err := mergeDraftIntoModel(draft, existing)
	if err != nil {
		return nil, err
	}
	if model.ID == "" {
		model.ID = rpc.ID()
	}

	// Enforce SQLite path safety on save
	if model.Engine == "sqlite" && model.TransportMode != "http_tunnel" {
		if model.FilePath != "" {
			if _, err := driver.ValidateSQLitePath(model.FilePath, s.dataDir); err != nil {
				return nil, err
			}
		} else if model.RemoteFilePath == "" {
			return nil, rpc.Error("BAD_PARAMS", "SQLite 连接需要选择本地数据库文件")
		}
	}

	// Validate per-connection proxy on save if enabled
	if draft.Proxy != nil && draft.Proxy.Enabled {
		if _, err := netx.ValidateProxyConfig(&netx.ProxyConfig{
			Enabled:  true,
			Scheme:   draft.Proxy.Scheme,
			Host:     draft.Proxy.Host,
			Port:     draft.Proxy.Port,
			Username: draft.Proxy.Username,
		}); err != nil {
			return nil, err
		}
	}

	// Validate HTTP tunnel URL on save
	if model.TransportMode == "http_tunnel" {
		allowInsecure := draft.HttpTunnel != nil && draft.HttpTunnel.AllowInsecureHTTP
		if _, err := netx.ValidateHTTPTunnel(model.HttpTunnelURL, allowInsecure); err != nil {
			return nil, err
		}
	}

	// Save standalone SSH tunnel if present
	if model.TransportMode == "standalone_ssh" && draft.SshTunnel != nil {
		tunID, err := s.saveStandaloneTunnel(ctx, model.SshTunnelID, *draft.SshTunnel, tested)
		if err != nil {
			return nil, err
		}
		model.SshTunnelID = tunID
	}

	// Manage TLS cert copies in <userData>/db-certs/<connId>/
	if draft.Tls != nil {
		tlsStored, err := s.persistManagedTLSCerts(model.ID, existing, draft.Tls)
		if err != nil {
			return nil, err
		}
		b, _ := json.Marshal(tlsStored)
		model.TlsConfigJSON = b
	}

	// Prepare secret patches (never write plaintext secrets to SQLite)
	var stagedRefs []string
	discardStaged := func() {
		for _, r := range stagedRefs {
			s.store.DiscardStagedSecret(r)
		}
	}

	var secrets state.DbConnectionSecrets

	// 1. Database password
	passVal := ""
	passDirty := false
	clearPass := draft.ClearPassword
	rememberPass := draft.RememberPassword == nil || *draft.RememberPassword
	if draft.Password != nil && *draft.Password != "" {
		passVal = *draft.Password
		passDirty = true
	} else if tested != nil && tested.passwordDirty {
		passVal = tested.password
		passDirty = true
		rememberPass = tested.rememberPass
	}
	if clearPass {
		secrets.Password = state.SecretPatch{Mode: state.SecretClear}
	} else if passDirty {
		patch, staged, err := s.stageOrSessionSecret("db_connection", model.ID, "password", passVal, rememberPass)
		if err != nil {
			discardStaged()
			return nil, err
		}
		if staged != "" {
			stagedRefs = append(stagedRefs, staged)
		}
		secrets.Password = patch
	}

	// 2. TLS key passphrase
	tlsPass := ""
	tlsPassDirty := false
	clearTlsPass := draft.Tls != nil && draft.Tls.ClearKeyPassphrase
	if draft.Tls != nil && draft.Tls.KeyPassphrase != "" {
		tlsPass = draft.Tls.KeyPassphrase
		tlsPassDirty = true
	} else if tested != nil && tested.tlsPassDirty {
		tlsPass = tested.tlsKeyPass
		tlsPassDirty = true
	}
	if clearTlsPass {
		secrets.TlsKeyPass = state.SecretPatch{Mode: state.SecretClear}
	} else if tlsPassDirty {
		patch, staged, err := s.stageOrSessionSecret("db_connection", model.ID, "tls_key_pass", tlsPass, true)
		if err != nil {
			discardStaged()
			return nil, err
		}
		if staged != "" {
			stagedRefs = append(stagedRefs, staged)
		}
		secrets.TlsKeyPass = patch
	}

	// 3. HTTP tunnel auth secret
	httpSec := ""
	httpSecDirty := false
	clearHttpSec := draft.HttpTunnel != nil && draft.HttpTunnel.ClearSecret
	if draft.HttpTunnel != nil && draft.HttpTunnel.Secret != "" {
		httpSec = draft.HttpTunnel.Secret
		httpSecDirty = true
	} else if tested != nil && tested.httpSecDirty {
		httpSec = tested.httpSecret
		httpSecDirty = true
	}
	if clearHttpSec {
		secrets.HttpTunnelAuth = state.SecretPatch{Mode: state.SecretClear}
	} else if httpSecDirty {
		patch, staged, err := s.stageOrSessionSecret("db_connection", model.ID, "http_tunnel_auth", httpSec, true)
		if err != nil {
			discardStaged()
			return nil, err
		}
		if staged != "" {
			stagedRefs = append(stagedRefs, staged)
		}
		secrets.HttpTunnelAuth = patch
	}

	// 4. Per-connection proxy password (stored strictly in vault/session slot "proxy_password")
	proxyPass := ""
	proxyPassDirty := false
	clearProxyPass := p.ClearProxyPassword || (tested != nil && tested.clearProxyPass)
	if p.ProxyPassword != nil && *p.ProxyPassword != "" {
		proxyPass = *p.ProxyPassword
		proxyPassDirty = true
	} else if tested != nil && tested.proxyPassDirty {
		proxyPass = tested.proxyPassword
		proxyPassDirty = true
	}
	if clearProxyPass {
		secrets.ProxyPassword = state.SecretPatch{Mode: state.SecretClear}
	} else if proxyPassDirty {
		patch, staged, err := s.stageOrSessionSecret("db_connection", model.ID, "proxy_password", proxyPass, rememberPass)
		if err != nil {
			discardStaged()
			return nil, err
		}
		if staged != "" {
			stagedRefs = append(stagedRefs, staged)
		}
		secrets.ProxyPassword = patch
	}

	saved, err := s.store.SaveDbConnection(ctx, model, secrets)
	if err != nil {
		discardStaged()
		return nil, err
	}

	// Evict stale MetaPool and completion index on connection update
	s.sessions.Pools.Evict(saved.ID)
	s.invalidateCompletion(saved.ID)
	return s.projectConnection(ctx, saved), nil
}

func (s *Service) saveStandaloneTunnel(ctx context.Context, existingID string, td sshTunnelDraft, tested *testedProbe) (string, error) {
	tunID := td.ID
	if tunID == "" {
		tunID = existingID
	}
	if tunID == "" {
		tunID = rpc.ID()
	}

	var prior *state.DbSshTunnel
	if existingID != "" {
		if t, err := s.store.GetDbSshTunnel(ctx, existingID); err == nil {
			prior = &t
		}
	}

	fp := ""
	if tested != nil && tested.sshFingerprint != "" {
		fp = tested.sshFingerprint
	} else if prior != nil && prior.Address == td.Address && prior.Port == td.Port {
		fp = prior.Fingerprint
	}
	if fp == "" {
		return "", rpc.Error("TRUST_REQUIRED", "保存独立 SSH 隧道前请先通过测试连接核对跳板机指纹")
	}

	name := strings.TrimSpace(td.Name)
	if name == "" {
		name = fmt.Sprintf("%s@%s:%d", td.Username, td.Address, td.Port)
	}

	tun := state.DbSshTunnel{
		ID:          tunID,
		Name:        name,
		Address:     td.Address,
		Port:        td.Port,
		Username:    td.Username,
		Auth:        td.Auth,
		Fingerprint: fp,
		LastSeen:    time.Now().UTC().Format(time.RFC3339),
	}

	var credPatch state.SecretPatch
	var stagedRef string
	secret := td.Secret
	keyPath := td.KeyToken
	remember := td.Remember == nil || *td.Remember
	if secret == "" && keyPath == "" && tested != nil && tested.sshCredDirty {
		secret = tested.sshSecret
		keyPath = tested.sshKeyPath
		remember = tested.rememberSSH
	}
	if secret != "" || keyPath != "" {
		credJSON, _ := json.Marshal(sshTunnelCredential{Secret: secret, KeyPath: keyPath})
		var err error
		credPatch, stagedRef, err = s.stageOrSessionSecret("db_ssh_tunnel", tunID, "credential", string(credJSON), remember)
		clear(credJSON)
		if err != nil {
			return "", err
		}
	}

	saved, err := s.store.SaveDbSshTunnel(ctx, tun, credPatch)
	if err != nil {
		if stagedRef != "" {
			s.store.DiscardStagedSecret(stagedRef)
		}
		return "", err
	}
	return saved.ID, nil
}

func (s *Service) stageOrSessionSecret(ownerKind, ownerID, slot, value string, remember bool) (state.SecretPatch, string, error) {
	if remember {
		ref, err := s.store.StageSecret(value)
		if err != nil {
			return state.SecretPatch{}, "", err
		}
		return state.SecretPatch{Mode: state.SecretReplace, Ref: ref}, ref, nil
	}
	sessRef := s.store.StoreSessionSecret(ownerKind, ownerID, slot, value)
	return state.SecretPatch{Mode: state.SecretReplace, Ref: sessRef}, "", nil
}

func (s *Service) persistManagedTLSCerts(connID string, existing *state.DbConnection, td *tlsDraft) (tlsConfigStored, error) {
	var cur tlsConfigStored
	if existing != nil && len(existing.TlsConfigJSON) > 0 {
		_ = json.Unmarshal(existing.TlsConfigJSON, &cur)
	}
	cur.ServerName = td.ServerName
	cur.MinVersion = td.MinVersion
	cur.AllowLegacyTLS = td.AllowLegacyTLS

	certDir := filepath.Join(s.dataDir, "db-certs", connID)
	copyCert := func(srcPath, destName string) (string, string, error) {
		data, err := netx.ReadLocalFileBounded(srcPath, 1<<20)
		if err != nil {
			return "", "", err
		}
		defer clear(data)
		if err := os.MkdirAll(certDir, 0700); err != nil {
			return "", "", rpc.Error("DB_TLS_FAILED", "无法创建本地 TLS 证书托管目录")
		}
		dst := filepath.Join(certDir, destName)
		if err := os.WriteFile(dst, data, 0600); err != nil {
			return "", "", rpc.Error("DB_TLS_FAILED", "保存托管 TLS 证书失败")
		}
		return dst, filepath.Base(srcPath), nil
	}

	if td.ClearCA {
		if cur.CAPath != "" {
			_ = os.Remove(cur.CAPath)
		}
		cur.CAPath, cur.CAName = "", ""
	} else if td.CAToken != "" {
		dst, name, err := copyCert(td.CAToken, "ca.pem")
		if err != nil {
			return cur, err
		}
		cur.CAPath, cur.CAName = dst, name
	}

	if td.ClearCert {
		if cur.CertPath != "" {
			_ = os.Remove(cur.CertPath)
		}
		cur.CertPath, cur.CertName = "", ""
	} else if td.CertToken != "" {
		dst, name, err := copyCert(td.CertToken, "client-cert.pem")
		if err != nil {
			return cur, err
		}
		cur.CertPath, cur.CertName = dst, name
	}

	if td.ClearKey {
		if cur.KeyPath != "" {
			_ = os.Remove(cur.KeyPath)
		}
		cur.KeyPath, cur.KeyName = "", ""
	} else if td.KeyToken != "" {
		dst, name, err := copyCert(td.KeyToken, "client-key.pem")
		if err != nil {
			return cur, err
		}
		cur.KeyPath, cur.KeyName = dst, name
	}

	return cur, nil
}

func mergeTLSStored(existing *state.DbConnection, td *tlsDraft) tlsConfigStored {
	var cur tlsConfigStored
	if existing != nil && len(existing.TlsConfigJSON) > 0 {
		_ = json.Unmarshal(existing.TlsConfigJSON, &cur)
	}
	cur.ServerName = td.ServerName
	cur.MinVersion = td.MinVersion
	cur.AllowLegacyTLS = td.AllowLegacyTLS
	if td.ClearCA {
		cur.CAPath, cur.CAName = "", ""
	} else if td.CAToken != "" {
		cur.CAPath, cur.CAName = td.CAToken, filepath.Base(td.CAToken)
	}
	if td.ClearCert {
		cur.CertPath, cur.CertName = "", ""
	} else if td.CertToken != "" {
		cur.CertPath, cur.CertName = td.CertToken, filepath.Base(td.CertToken)
	}
	if td.ClearKey {
		cur.KeyPath, cur.KeyName = "", ""
	} else if td.KeyToken != "" {
		cur.KeyPath, cur.KeyName = td.KeyToken, filepath.Base(td.KeyToken)
	}
	return cur
}

func mergeDraftIntoModel(draft connectionDraft, existing *state.DbConnection) (state.DbConnection, error) {
	var m state.DbConnection
	if existing != nil {
		m = *existing
	}
	if draft.ID != "" {
		m.ID = draft.ID
	}
	m.GroupID = draft.GroupID
	m.Name = strings.TrimSpace(draft.Name)
	m.Engine = strings.ToLower(strings.TrimSpace(draft.Engine))
	m.DialectVariant = draft.DialectVariant
	m.Color = draft.Color
	if draft.EnvTag != "" {
		m.EnvTag = draft.EnvTag
	} else if m.EnvTag == "" {
		m.EnvTag = "dev"
	}
	if draft.ReadOnly != nil {
		m.ReadOnly = *draft.ReadOnly
	}
	if draft.SafeMode != nil {
		m.SafeMode = *draft.SafeMode
	} else if existing == nil {
		m.SafeMode = true
	}
	m.Host = strings.TrimSpace(draft.Host)
	if draft.Port > 0 {
		m.Port = draft.Port
	} else if m.Port == 0 && m.Engine != "sqlite" {
		m.Port = driver.DefaultPort(m.Engine)
	}
	m.DatabaseName = draft.DatabaseName
	if draft.FileToken != "" {
		m.FilePath = draft.FileToken
	}
	if draft.RemoteFilePath != "" {
		m.RemoteFilePath = draft.RemoteFilePath
	}
	m.Username = draft.Username
	if draft.AuthMode != "" {
		m.AuthMode = draft.AuthMode
	} else if m.AuthMode == "" {
		if m.Engine == "sqlite" {
			m.AuthMode = "none"
		} else {
			m.AuthMode = "password"
		}
	}
	m.TransportMode = draft.TransportMode
	if m.TransportMode == "" {
		m.TransportMode = "direct"
	}
	m.SshHostID = draft.SshHostID
	if draft.SshTunnelID != "" {
		m.SshTunnelID = draft.SshTunnelID
	}
	if draft.Tls != nil && draft.Tls.Mode != "" {
		m.TlsMode = draft.Tls.Mode
	} else if draft.TlsMode != "" {
		m.TlsMode = draft.TlsMode
	} else if m.TlsMode == "" {
		if m.Engine == "sqlite" || m.Engine == "redis" || m.Engine == "clickhouse" || m.Engine == "elasticsearch" {
			m.TlsMode = "disabled"
		} else {
			m.TlsMode = "preferred"
		}
	}
	if draft.HttpTunnel != nil {
		if strings.TrimSpace(draft.HttpTunnel.URL) != "" {
			m.HttpTunnelURL = draft.HttpTunnel.URL
		}
		var hs httpTunnelStored
		if len(m.HttpTunnelConfigJSON) > 0 {
			_ = json.Unmarshal(m.HttpTunnelConfigJSON, &hs)
		}
		if draft.HttpTunnel.ClearSecret {
			hs.AuthMode = ""
			hs.Username = ""
		}
		if draft.HttpTunnel.AuthMode != "" {
			hs.AuthMode = draft.HttpTunnel.AuthMode
		}
		if draft.HttpTunnel.Username != "" {
			hs.Username = draft.HttpTunnel.Username
		}
		hs.AllowInsecureHTTP = draft.HttpTunnel.AllowInsecureHTTP
		if draft.HttpTunnel.Headers != nil {
			hs.Headers = draft.HttpTunnel.Headers
		}
		if draft.HttpTunnel.ScriptType != "" {
			hs.ScriptType = draft.HttpTunnel.ScriptType
		}
		if draft.HttpTunnel.Encoding != "" {
			hs.Encoding = draft.HttpTunnel.Encoding
		}
		hs.UseBase64 = draft.HttpTunnel.UseBase64
		b, _ := json.Marshal(hs)
		m.HttpTunnelConfigJSON = b
	}
	if draft.Options != nil || draft.Proxy != nil || draft.HideSystemDatabases != nil || draft.CloudPreset != "" {
		metaOpts := driver.ParseConnectionMetaOptions(m.OptionsJSON)
		if draft.Options != nil {
			metaOpts.EngineOptions = *draft.Options
		}
		if draft.Proxy != nil {
			metaOpts.Proxy = &driver.ProxyConfig{
				Enabled:  draft.Proxy.Enabled,
				Scheme:   strings.ToLower(strings.TrimSpace(draft.Proxy.Scheme)),
				Host:     strings.TrimSpace(draft.Proxy.Host),
				Port:     draft.Proxy.Port,
				Username: strings.TrimSpace(draft.Proxy.Username),
			}
		}
		if draft.HideSystemDatabases != nil {
			metaOpts.HideSystemDatabases = *draft.HideSystemDatabases
		}
		if strings.TrimSpace(draft.CloudPreset) != "" {
			metaOpts.CloudPreset = strings.TrimSpace(draft.CloudPreset)
		}
		b, _ := json.Marshal(metaOpts)
		m.OptionsJSON = b
	}
	if draft.SourceHostID != "" {
		m.SourceHostID = draft.SourceHostID
	}
	if draft.SourceAppID != "" {
		m.SourceAppID = draft.SourceAppID
	}
	m.SortOrder = draft.SortOrder

	if m.Name == "" || m.Engine == "" {
		return state.DbConnection{}, rpc.Error("BAD_PARAMS", "数据库连接名称和引擎不能为空")
	}
	return m, nil
}

func draftFromStored(c state.DbConnection) connectionDraft {
	ro := c.ReadOnly
	sm := c.SafeMode
	d := connectionDraft{
		ID:             c.ID,
		GroupID:        c.GroupID,
		Name:           c.Name,
		Engine:         c.Engine,
		DialectVariant: c.DialectVariant,
		Color:          c.Color,
		EnvTag:         c.EnvTag,
		ReadOnly:       &ro,
		SafeMode:       &sm,
		Host:           c.Host,
		Port:           c.Port,
		DatabaseName:   c.DatabaseName,
		FileToken:      c.FilePath,
		RemoteFilePath: c.RemoteFilePath,
		Username:       c.Username,
		AuthMode:       c.AuthMode,
		TransportMode:  c.TransportMode,
		SshHostID:      c.SshHostID,
		SshTunnelID:    c.SshTunnelID,
		TlsMode:        c.TlsMode,
		SourceHostID:   c.SourceHostID,
		SourceAppID:    c.SourceAppID,
		SortOrder:      c.SortOrder,
	}
	if len(c.OptionsJSON) > 0 {
		metaOpts := driver.ParseConnectionMetaOptions(c.OptionsJSON)
		engOpts := metaOpts.EngineOptions
		d.Options = &engOpts
		if metaOpts.Proxy != nil {
			d.Proxy = &connectionProxyDraft{
				Enabled:  metaOpts.Proxy.Enabled,
				Scheme:   metaOpts.Proxy.Scheme,
				Host:     metaOpts.Proxy.Host,
				Port:     metaOpts.Proxy.Port,
				Username: metaOpts.Proxy.Username,
			}
		}
		if metaOpts.HideSystemDatabases {
			hs := true
			d.HideSystemDatabases = &hs
		}
		d.CloudPreset = metaOpts.CloudPreset
	}
	if c.HttpTunnelURL != "" {
		var hs httpTunnelStored
		_ = json.Unmarshal(c.HttpTunnelConfigJSON, &hs)
		d.HttpTunnel = &httpTunnelDraft{
			URL:               c.HttpTunnelURL,
			AuthMode:          hs.AuthMode,
			Username:          hs.Username,
			AllowInsecureHTTP: hs.AllowInsecureHTTP,
			Headers:           hs.Headers,
			ScriptType:        hs.ScriptType,
			Encoding:          hs.Encoding,
			UseBase64:         hs.UseBase64,
		}
	}
	return d
}

func overlayDraft(dst *connectionDraft, src connectionDraft) {
	if src.ID != "" {
		dst.ID = src.ID
	}
	if src.GroupID != "" {
		dst.GroupID = src.GroupID
	}
	if src.Name != "" {
		dst.Name = src.Name
	}
	if src.Color != "" {
		dst.Color = src.Color
	}
	if src.EnvTag != "" {
		dst.EnvTag = src.EnvTag
	}
	if src.ReadOnly != nil {
		dst.ReadOnly = src.ReadOnly
	}
	if src.SafeMode != nil {
		dst.SafeMode = src.SafeMode
	}
	if src.HideSystemDatabases != nil {
		dst.HideSystemDatabases = src.HideSystemDatabases
	}
	if src.CloudPreset != "" {
		dst.CloudPreset = src.CloudPreset
	}
	if src.Proxy != nil {
		dst.Proxy = src.Proxy
	}
	if src.Options != nil {
		dst.Options = src.Options
	}
	if src.RememberPassword != nil {
		dst.RememberPassword = src.RememberPassword
	}
	if src.SortOrder != 0 {
		dst.SortOrder = src.SortOrder
	}
}

func (s *Service) recordSSHChallenge(addr string, port int, fp string, changed bool) {
	s.probeMu.Lock()
	s.pruneProbesLocked(time.Now())
	s.sshChallenges[sshChallengeKey{address: addr, port: port}] = pendingSSHChallenge{
		fingerprint: fp,
		changed:     changed,
		expires:     time.Now().Add(probeTTL),
	}
	s.probeMu.Unlock()
}

func (s *Service) pruneProbesLocked(now time.Time) {
	for id, tp := range s.probes {
		if now.After(tp.expires) {
			delete(s.probes, id)
		}
	}
	for k, ch := range s.sshChallenges {
		if now.After(ch.expires) {
			delete(s.sshChallenges, k)
		}
	}
}

func (s *Service) deleteConnection(ctx context.Context, id string) error {
	s.sessions.CloseByConnection(id)
	s.invalidateCompletion(id)
	if err := s.store.DeleteDbConnection(ctx, id); err != nil {
		return err
	}
	// Clean up any managed TLS certificates and remote SQLite sync caches for this connection
	certDir := filepath.Join(s.dataDir, "db-certs", id)
	if fi, err := os.Stat(certDir); err == nil && fi.IsDir() {
		_ = os.RemoveAll(certDir)
	}
	syncDir := s.remoteSQLiteDir(id)
	if fi, err := os.Stat(syncDir); err == nil && fi.IsDir() {
		_ = os.RemoveAll(syncDir)
	}
	return nil
}

func isRowReturningSQL(dialect, stmt string) bool {
	toks := sqlutil.SignificantTokens(dialect, stmt)
	if len(toks) == 0 {
		return false
	}
	up := strings.ToUpper(toks[0].Text)
	switch up {
	case "SELECT", "SHOW", "DESCRIBE", "DESC", "EXPLAIN", "VALUES", "TABLE", "CALL", "EXEC", "EXECUTE":
		return true
	case "PRAGMA":
		// PRAGMA x = y is exec; PRAGMA x or PRAGMA x(...) returns rows
		for _, t := range toks[1:] {
			if t.Kind == sqlutil.TokSymbol && t.Text == "=" {
				return false
			}
		}
		return true
	case "WITH":
		for i := len(toks) - 1; i >= 0; i-- {
			if toks[i].Kind == sqlutil.TokWord && strings.EqualFold(toks[i].Text, "RETURNING") {
				return true
			}
		}
		return !sqlutil.IsWriteStatement(dialect, stmt)
	default:
		// INSERT/UPDATE/DELETE ... RETURNING ... returns rows (PostgreSQL & SQLite 3.35+)
		for _, t := range toks {
			if t.Kind == sqlutil.TokWord && strings.EqualFold(t.Text, "RETURNING") {
				return true
			}
		}
		return false
	}
}

func classifyErrCode(err error) string {
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		return fault.Code
	}
	if errors.Is(err, context.Canceled) {
		return "DB_QUERY_CANCELLED"
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "TIMEOUT"
	}
	return "DB_QUERY_FAILED"
}
