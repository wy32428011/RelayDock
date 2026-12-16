package dbms

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func mapCatalogAppToEngine(appID string) (engine, display string, ok bool) {
	switch strings.ToLower(strings.TrimSpace(appID)) {
	case "mysql":
		return "mysql", "MySQL", true
	case "mariadb":
		return "mariadb", "MariaDB", true
	case "redis":
		return "redis", "Redis", true
	case "postgresql", "postgres":
		return "postgresql", "PostgreSQL", true
	case "mongodb", "mongo":
		return "mongodb", "MongoDB", true
	case "elasticsearch", "es":
		return "elasticsearch", "Elasticsearch", true
	default:
		return "", "", false
	}
}

func targetHostForTunnel(bindAddr string) string {
	b := strings.TrimSpace(bindAddr)
	if b == "" || b == "0.0.0.0" || b == "::" || b == "*" || strings.EqualFold(b, "unknown") {
		return "127.0.0.1"
	}
	// Comma-separated bind addresses (e.g. Redis "127.0.0.1 ::1") -> take first usable address
	fields := strings.Fields(strings.ReplaceAll(b, ",", " "))
	if len(fields) > 0 && fields[0] != "0.0.0.0" && fields[0] != "::" && fields[0] != "*" {
		return fields[0]
	}
	return "127.0.0.1"
}

func boolPtr(v bool) *bool { return &v }

// FromHostApp pre-fills a non-sensitive DbConnectionDraft bound to a RelayDock host SSH tunnel
// using Store.GetHostDetectedApp (never touching or reading historical install passwords).
func (s *Service) fromHostApp(ctx context.Context, hostID, appID string, portOverride int) (fromHostAppResult, error) {
	host, err := s.store.Host(ctx, hostID)
	if err != nil {
		return fromHostAppResult{}, err
	}
	engine, display, ok := mapCatalogAppToEngine(appID)
	if !ok {
		return fromHostAppResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", fmt.Sprintf("应用 %s 当前不支持作为数据库工作台连接（支持 mysql、mariadb、redis、postgresql、mongodb、elasticsearch）", appID))
	}

	var warnings []string
	var detectedView *appStatusView
	port := portOverride
	targetHost := "127.0.0.1"

	detected, found, err := s.store.GetHostDetectedApp(ctx, hostID, appID)
	if err != nil {
		return fromHostAppResult{}, err
	}
	if found {
		detectedView = &appStatusView{
			Installed:            detected.Installed,
			Running:              detected.Running,
			Version:              detected.Version,
			Port:                 detected.Port,
			Residue:              detected.Residue,
			BindAddress:          detected.BindAddress,
			ConfigPath:           detected.ConfigPath,
			AllowRemoteEffective: detected.AllowRemoteEffective,
		}
		if port <= 0 && detected.Port > 0 {
			port = detected.Port
		}
		targetHost = targetHostForTunnel(detected.BindAddress)
		if detected.Installed != nil && !*detected.Installed {
			warnings = append(warnings, fmt.Sprintf("最近检测显示 %s 尚未在该主机安装", display))
		} else if detected.Running != nil && !*detected.Running {
			warnings = append(warnings, fmt.Sprintf("最近检测显示 %s 服务未运行，测试连接前请确认远端服务已启动", display))
		}
		if detected.AllowRemoteEffective != nil && !*detected.AllowRemoteEffective {
			warnings = append(warnings, "该数据库仅监听本机回环地址，已自动为您配置复用主机 SSH 隧道转发")
		}
	} else {
		warnings = append(warnings, fmt.Sprintf("未找到该主机上 %s 的历史检测记录，已按默认端口预填，请先补录密码并测试连接", display))
	}
	if port <= 0 {
		port = driver.DefaultPort(engine)
	}

	authMode := "password"
	tlsMode := "preferred"
	if engine == "redis" || engine == "elasticsearch" || engine == "clickhouse" {
		tlsMode = "disabled"
	}

	draft := connectionDraft{
		Name:          fmt.Sprintf("%s · %s", host.Name, display),
		Engine:        engine,
		EnvTag:        "dev",
		SafeMode:      boolPtr(true),
		Host:          targetHost,
		Port:          port,
		Username:      driver.DefaultUsername(engine),
		AuthMode:      authMode,
		TransportMode: "relaydock_host",
		SshHostID:     host.ID,
		TlsMode:       tlsMode,
		SourceHostID:  host.ID,
		SourceAppID:   appID,
	}

	existingID := s.findExistingHostConnection(ctx, hostID, appID, engine, port)
	return fromHostAppResult{
		Draft:                draft,
		ExistingConnectionID: existingID,
		DetectedStatus:       detectedView,
		Warnings:             warnings,
	}, nil
}

// DiscoverHost combines persisted Store.ListHostDetectedApps with an optional strictly read-only
// SSH `docker ps` inspection to discover database instances on a RelayDock host.
func (s *Service) discoverHost(ctx context.Context, hostID string, includeDocker bool) (discoverHostResult, error) {
	host, err := s.store.Host(ctx, hostID)
	if err != nil {
		return discoverHostResult{}, err
	}

	res := discoverHostResult{
		HostID: hostID,
		Items:  []discoveredDatabase{},
	}

	// 1. Read-only persisted catalog detections from operation_tasks
	apps, err := s.store.ListHostDetectedApps(ctx, hostID)
	if err != nil {
		return discoverHostResult{}, err
	}
	for _, app := range apps {
		engine, display, ok := mapCatalogAppToEngine(app.AppID)
		if !ok {
			continue
		}
		if app.Installed != nil && !*app.Installed && (app.Running == nil || !*app.Running) {
			continue
		}
		port := app.Port
		if port <= 0 {
			port = driver.DefaultPort(engine)
		}
		targetHost := targetHostForTunnel(app.BindAddress)
		running := app.Running != nil && *app.Running
		tlsMode := "preferred"
		if engine == "redis" {
			tlsMode = "disabled"
		}
		label := display
		if app.Version != "" {
			label = display + " " + app.Version
		}
		res.Items = append(res.Items, discoveredDatabase{
			ID:                   fmt.Sprintf("catalog:%s:%d", app.AppID, port),
			HostID:               hostID,
			Source:               "catalog_app",
			Engine:               engine,
			Name:                 label,
			AppID:                app.AppID,
			Version:              app.Version,
			Host:                 targetHost,
			Port:                 port,
			BindAddress:          app.BindAddress,
			ConfigPath:           app.ConfigPath,
			AllowRemoteEffective: app.AllowRemoteEffective,
			Running:              running,
			ExistingConnectionID: s.findExistingHostConnection(ctx, hostID, app.AppID, engine, port),
			SuggestedDraft: connectionDraft{
				Name:          fmt.Sprintf("%s · %s", host.Name, display),
				Engine:        engine,
				EnvTag:        "dev",
				SafeMode:      boolPtr(true),
				Host:          targetHost,
				Port:          port,
				Username:      driver.DefaultUsername(engine),
				AuthMode:      "password",
				TransportMode: "relaydock_host",
				SshHostID:     hostID,
				TlsMode:       tlsMode,
				SourceHostID:  hostID,
				SourceAppID:   app.AppID,
			},
		})
	}

	// 2. Optional read-only SSH `docker ps` probe for containerized databases
	if includeDocker && s.rem != nil {
		dockerCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		client, closeFn, dialErr := s.rem.DialSSHClient(dockerCtx, host)
		if dialErr != nil {
			res.Warnings = append(res.Warnings, "无法通过 SSH 连接主机以探测 Docker 数据库容器，已仅返回已检测应用列表")
		} else {
			defer closeFn()
			var lines []string
			cmd := `docker ps --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}' 2>/dev/null || sudo -n docker ps --format '{{.ID}}\t{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.Status}}' 2>/dev/null`
			_ = remote.Run(dockerCtx, client, cmd, func(line string) {
				if strings.TrimSpace(line) != "" && len(lines) < 200 {
					lines = append(lines, line)
				}
			})
			for _, line := range lines {
				if item, ok := parseDockerDBLine(host, line); ok {
					item.ExistingConnectionID = s.findExistingHostConnection(ctx, hostID, "", item.Engine, item.Port)
					res.Items = append(res.Items, item)
				}
			}
		}
	}

	return res, nil
}

func (s *Service) findExistingHostConnection(ctx context.Context, hostID, appID, engine string, port int) string {
	conns, err := s.store.ListDbConnections(ctx)
	if err != nil {
		return ""
	}
	for _, c := range conns {
		if appID != "" && c.SourceHostID == hostID && c.SourceAppID == appID {
			return c.ID
		}
		if c.SshHostID == hostID && c.Engine == engine && c.Port == port {
			return c.ID
		}
	}
	return ""
}

var reDockerPort = regexp.MustCompile(`(?:(\d{1,3}(?:\.\d{1,3}){3}|\[::\]|::):)?(\d+)->(\d+)/tcp`)

func parseDockerDBLine(host state.Host, line string) (discoveredDatabase, bool) {
	parts := strings.Split(line, "\t")
	if len(parts) < 4 {
		return discoveredDatabase{}, false
	}
	cid := strings.TrimSpace(parts[0])
	cname := strings.TrimSpace(parts[1])
	image := strings.TrimSpace(parts[2])
	portsStr := strings.TrimSpace(parts[3])

	engine, display, defaultPort := classifyDockerImage(image)
	if engine == "" {
		return discoveredDatabase{}, false
	}

	bindAddr := "127.0.0.1"
	pubPort := defaultPort
	matches := reDockerPort.FindAllStringSubmatch(portsStr, -1)
	if len(matches) > 0 {
		chosen := matches[0]
		for _, m := range matches {
			if m[3] == strconv.Itoa(defaultPort) {
				chosen = m
				break
			}
		}
		if chosen[1] != "" && chosen[1] != "0.0.0.0" && chosen[1] != "::" && chosen[1] != "[::]" {
			bindAddr = chosen[1]
		}
		if p, err := strconv.Atoi(chosen[2]); err == nil && p > 0 && p <= 65535 {
			pubPort = p
		}
	}

	tlsMode := "preferred"
	if engine == "redis" || engine == "elasticsearch" || engine == "clickhouse" {
		tlsMode = "disabled"
	}
	return discoveredDatabase{
		ID:            fmt.Sprintf("docker:%s:%d", cid, pubPort),
		HostID:        host.ID,
		Source:        "docker_container",
		Engine:        engine,
		Name:          fmt.Sprintf("%s (%s)", cname, image),
		ContainerID:   cid,
		ContainerName: cname,
		Image:         image,
		Host:          bindAddr,
		Port:          pubPort,
		BindAddress:   bindAddr,
		Running:       true,
		SuggestedDraft: connectionDraft{
			Name:          fmt.Sprintf("%s · %s (%s)", host.Name, display, cname),
			Engine:        engine,
			EnvTag:        "dev",
			SafeMode:      boolPtr(true),
			Host:          bindAddr,
			Port:          pubPort,
			Username:      driver.DefaultUsername(engine),
			AuthMode:      "password",
			TransportMode: "relaydock_host",
			SshHostID:     host.ID,
			TlsMode:       tlsMode,
			SourceHostID:  host.ID,
		},
	}, true
}

func classifyDockerImage(image string) (engine, display string, defaultPort int) {
	low := strings.ToLower(image)
	// Strip registry & tag for clearer matching
	repo := low
	if idx := strings.LastIndex(repo, "/"); idx >= 0 {
		repo = repo[idx+1:]
	}
	if idx := strings.Index(repo, ":"); idx >= 0 {
		repo = repo[:idx]
	}
	switch {
	case strings.Contains(repo, "tidb"):
		return "tidb", "TiDB", 4000
	case strings.Contains(repo, "oceanbase"):
		return "oceanbase_mysql", "OceanBase", 2881
	case strings.Contains(repo, "clickhouse"):
		return "clickhouse", "ClickHouse", 8123
	case strings.Contains(repo, "elasticsearch") || strings.Contains(repo, "opensearch"):
		return "elasticsearch", "Elasticsearch", 9200
	case strings.Contains(repo, "kingbase"):
		return "kingbase", "KingbaseES", 54321
	case strings.Contains(repo, "opengauss"):
		return "opengauss", "openGauss", 5432
	case strings.Contains(repo, "mariadb"):
		return "mariadb", "MariaDB", 3306
	case strings.Contains(repo, "mysql") || strings.Contains(repo, "percona"):
		return "mysql", "MySQL", 3306
	case strings.Contains(repo, "postgres") || strings.Contains(repo, "postgis") || strings.Contains(repo, "timescaledb"):
		return "postgresql", "PostgreSQL", 5432
	case strings.Contains(repo, "redis") || strings.Contains(repo, "valkey") || strings.Contains(repo, "dragonfly"):
		return "redis", "Redis", 6379
	case strings.Contains(repo, "mongo"):
		return "mongodb", "MongoDB", 27017
	case strings.Contains(repo, "mssql") || strings.Contains(repo, "sqlserver"):
		return "mssql", "SQL Server", 1433
	default:
		return "", "", 0
	}
}
