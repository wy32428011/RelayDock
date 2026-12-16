package workspace

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"io"
	"strconv"
	"strings"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

var (
	navicat12AESKey = []byte("libcckeylibcckey")
	navicat12AESIV  = []byte("libcciv libcciv ")
)

// EncryptNavicat12Password encrypts plaintext using the Navicat 12+ AES-128-CBC format (uppercase hex).
// Exposed primarily for deterministic unit test fixtures.
func EncryptNavicat12Password(plain string) (string, error) {
	block, err := aes.NewCipher(navicat12AESKey)
	if err != nil {
		return "", err
	}
	padLen := aes.BlockSize - (len(plain) % aes.BlockSize)
	padded := make([]byte, len(plain)+padLen)
	copy(padded, plain)
	for i := len(plain); i < len(padded); i++ {
		padded[i] = byte(padLen)
	}
	defer clear(padded)

	out := make([]byte, len(padded))
	mode := cipher.NewCBCEncrypter(block, navicat12AESIV)
	mode.CryptBlocks(out, padded)
	return strings.ToUpper(hex.EncodeToString(out)), nil
}

// decryptNavicat12PasswordBytes decrypts a Navicat 12+ AES-128-CBC hex string into a caller-owned byte slice.
// Callers MUST call clear(buf) as soon as the password has been staged into the credential vault.
func decryptNavicat12PasswordBytes(encHex string) ([]byte, bool) {
	trimmed := strings.TrimSpace(encHex)
	if trimmed == "" || len(trimmed)%2 != 0 || len(trimmed) > 8192 {
		return nil, false
	}
	ct, err := hex.DecodeString(trimmed)
	if err != nil || len(ct) == 0 || len(ct)%aes.BlockSize != 0 {
		return nil, false
	}
	block, err := aes.NewCipher(navicat12AESKey)
	if err != nil {
		return nil, false
	}
	plain := make([]byte, len(ct))
	mode := cipher.NewCBCDecrypter(block, navicat12AESIV)
	mode.CryptBlocks(plain, ct)

	padLen := int(plain[len(plain)-1])
	if padLen < 1 || padLen > aes.BlockSize || padLen > len(plain) {
		clear(plain)
		return nil, false
	}
	for i := len(plain) - padLen; i < len(plain); i++ {
		if int(plain[i]) != padLen {
			clear(plain)
			return nil, false
		}
	}
	unpadded := plain[:len(plain)-padLen]
	if !utf8.Valid(unpadded) {
		clear(plain)
		return nil, false
	}
	// Copy to exact-sized slice and wipe the full padded buffer
	res := append([]byte(nil), unpadded...)
	clear(plain)
	return res, true
}

// canDecryptNavicat12Password checks whether encHex is a valid Navicat 12+ AES-128-CBC ciphertext
// without ever exposing or returning any plaintext byte.
func canDecryptNavicat12Password(encHex string) bool {
	buf, ok := decryptNavicat12PasswordBytes(encHex)
	if ok {
		clear(buf)
	}
	return ok
}

type parsedNcxConnection struct {
	index          int
	name           string
	sourceConnType string
	engine         string
	supported      bool
	host           string
	port           int
	databaseName   string
	username       string
	groupName      string
	encPassword    string
	savePassword   bool
	tlsMode        string
	transportMode  string
	sshHost        string
	sshPort        int
	sshUser        string
	sshAuthMethod  string
	encSSHPassword string
	warnings       []string
}

func mapNcxConnType(connType, serverType string) (engine string, supported bool) {
	norm := strings.ToUpper(strings.TrimSpace(connType))
	if norm == "" {
		norm = strings.ToUpper(strings.TrimSpace(serverType))
	}
	switch norm {
	case "MYSQL":
		return "mysql", true
	case "MARIADB":
		return "mariadb", true
	case "PGSQL", "POSTGRESQL", "POSTGRES":
		return "postgresql", true
	case "SQLITE", "SQLITE3":
		return "sqlite", true
	case "MSSQL", "SQLSERVER":
		return "mssql", true
	case "ORA", "ORACLE":
		return "oracle", true
	case "MONGODB", "MONGO":
		return "mongodb", true
	case "REDIS":
		return "redis", true
	case "TIDB":
		return "tidb", true
	case "OCEANBASE", "OCEANBASE_MYSQL":
		return "oceanbase_mysql", true
	case "OCEANBASE_ORACLE":
		return "oceanbase_oracle", true
	case "KINGBASE":
		return "kingbase", true
	case "OPENGAUSS":
		return "opengauss", true
	case "CLICKHOUSE":
		return "clickhouse", true
	case "DM", "DAMENG":
		return "dm", true
	case "ELASTICSEARCH", "ES":
		return "elasticsearch", true
	default:
		return "", false
	}
}

func parseXMLBool(val string) bool {
	v := strings.ToLower(strings.TrimSpace(val))
	return v == "true" || v == "1" || v == "yes"
}

func parseNcxXML(raw []byte) ([]parsedNcxConnection, []string, error) {
	if len(raw) == 0 || len(raw) > MaxWorkspaceFileBytes {
		return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", ".ncx 文件为空或超出大小限制")
	}
	dec := xml.NewDecoder(bytes.NewReader(raw))
	dec.Strict = false

	var (
		seenRoot    bool
		groupStack  []string
		connections []parsedNcxConnection
		warnings    []string
	)

	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "无法解析 Navicat .ncx XML 文件，文件可能已损坏")
		}
		switch t := tok.(type) {
		case xml.StartElement:
			local := strings.ToLower(t.Name.Local)
			attrs := make(map[string]string, len(t.Attr))
			for _, a := range t.Attr {
				attrs[strings.ToLower(a.Name.Local)] = a.Value
			}
			switch local {
			case "connections":
				seenRoot = true
			case "group":
				groupStack = append(groupStack, strings.TrimSpace(attrs["name"]))
			case "connection":
				if !seenRoot {
					seenRoot = true
				}
				name := strings.TrimSpace(attrs["connectionname"])
				if name == "" {
					name = strings.TrimSpace(attrs["name"])
				}
				srcType := strings.TrimSpace(attrs["conntype"])
				if srcType == "" {
					srcType = strings.TrimSpace(attrs["servertype"])
				}
				eng, supported := mapNcxConnType(srcType, attrs["servertype"])
				host := strings.TrimSpace(attrs["host"])
				port, _ := strconv.Atoi(strings.TrimSpace(attrs["port"]))
				if port <= 0 && supported && eng != "sqlite" {
					port = driver.DefaultPort(eng)
				}
				dbName := strings.TrimSpace(attrs["database"])
				if dbName == "" {
					dbName = strings.TrimSpace(attrs["servicename"])
				}
				if dbName == "" {
					dbName = strings.TrimSpace(attrs["initialdatabase"])
				}
				user := strings.TrimSpace(attrs["username"])
				encPass := strings.TrimSpace(attrs["password"])
				savePass := true
				if rawSave, ok := attrs["savepassword"]; ok {
					savePass = parseXMLBool(rawSave)
				}

				tlsMode := "preferred"
				if eng == "sqlite" || eng == "redis" || eng == "clickhouse" || eng == "elasticsearch" {
					tlsMode = "disabled"
				}
				if parseXMLBool(attrs["ssl"]) || parseXMLBool(attrs["usessl"]) {
					tlsMode = "required"
				}

				transport := "direct"
				sshHost := strings.TrimSpace(attrs["ssh_host"])
				sshPort, _ := strconv.Atoi(strings.TrimSpace(attrs["ssh_port"]))
				sshUser := strings.TrimSpace(attrs["ssh_username"])
				sshAuth := strings.ToLower(strings.TrimSpace(attrs["ssh_authenmethod"]))
				encSSHPass := strings.TrimSpace(attrs["ssh_password"])
				var itemWarnings []string

				if parseXMLBool(attrs["ssh"]) && sshHost != "" {
					transport = "standalone_ssh"
					if sshPort <= 0 || sshPort > 65535 {
						sshPort = 22
					}
					if sshUser == "" {
						sshUser = "root"
					}
					itemWarnings = append(itemWarnings, "导入独立 SSH 跳板连接后，首次连接时需手动核对跳板机主机指纹")
				}
				if !supported {
					itemWarnings = append(itemWarnings, fmt.Sprintf("暂不支持 Navicat 连接类型 %q，导入时将自动跳过", srcType))
				}
				if eng == "sqlite" {
					itemWarnings = append(itemWarnings, "出于本地路径安全隔离，SQLite 连接导入后需在界面重新通过文件对话框选择数据库文件")
				}

				groupName := ""
				for i := len(groupStack) - 1; i >= 0; i-- {
					if groupStack[i] != "" {
						groupName = groupStack[i]
						break
					}
				}
				if name == "" {
					name = fmt.Sprintf("%s@%s", srcType, host)
				}

				connections = append(connections, parsedNcxConnection{
					index:          len(connections),
					name:           name,
					sourceConnType: srcType,
					engine:         eng,
					supported:      supported,
					host:           host,
					port:           port,
					databaseName:   dbName,
					username:       user,
					groupName:      groupName,
					encPassword:    encPass,
					savePassword:   savePass,
					tlsMode:        tlsMode,
					transportMode:  transport,
					sshHost:        sshHost,
					sshPort:        sshPort,
					sshUser:        sshUser,
					sshAuthMethod:  sshAuth,
					encSSHPassword: encSSHPass,
					warnings:       itemWarnings,
				})
			}
		case xml.EndElement:
			if strings.EqualFold(t.Name.Local, "group") && len(groupStack) > 0 {
				groupStack = groupStack[:len(groupStack)-1]
			}
		}
	}

	if !seenRoot || len(connections) == 0 {
		return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "未在 .ncx 文件中检测到有效的 Navicat <Connections>/<Connection> 连接节点")
	}
	if warnings == nil {
		warnings = []string{}
	}
	return connections, warnings, nil
}

// ImportNcxPreview implements db.workspace.importNcxPreview.
// It NEVER returns or logs any plaintext password!
func (s *Service) ImportNcxPreview(ctx context.Context, params ImportNcxPreviewParams) (ImportNcxPreviewResult, error) {
	if strings.TrimSpace(params.FileToken) == "" {
		return ImportNcxPreviewResult{}, rpc.Error("BAD_PARAMS", "预览 .ncx 导入需要指定文件路径 fileToken")
	}
	raw, err := readLocalFileBounded(params.FileToken, MaxWorkspaceFileBytes)
	if err != nil {
		return ImportNcxPreviewResult{}, err
	}
	parsed, warnings, err := parseNcxXML(raw)
	if err != nil {
		return ImportNcxPreviewResult{}, err
	}

	existingConns, err := s.store.ListDbConnections(ctx)
	if err != nil {
		return ImportNcxPreviewResult{}, err
	}
	existingNames := make(map[string]bool, len(existingConns))
	for _, c := range existingConns {
		existingNames[strings.ToLower(c.Name)] = true
	}

	out := make([]NcxConnectionPreview, 0, len(parsed))
	for _, p := range parsed {
		hasPass := p.encPassword != "" && p.savePassword
		decryptable := false
		if hasPass {
			if params.DecryptPasswords {
				decryptable = canDecryptNavicat12Password(p.encPassword)
			} else {
				// Structural check only when decryptPasswords is false
				dec, dErr := hex.DecodeString(p.encPassword)
				decryptable = dErr == nil && len(dec) > 0 && len(dec)%aes.BlockSize == 0
			}
		}
		out = append(out, NcxConnectionPreview{
			Index:               p.index,
			Name:                p.name,
			SourceConnType:      p.sourceConnType,
			Engine:              p.engine,
			Supported:           p.supported,
			Host:                p.host,
			Port:                p.port,
			DatabaseName:        p.databaseName,
			Username:            p.username,
			GroupName:           p.groupName,
			TransportMode:       p.transportMode,
			SSHHost:             p.sshHost,
			SSHPort:             p.sshPort,
			SSHUser:             p.sshUser,
			TLSMode:             p.tlsMode,
			HasPassword:         hasPass,
			PasswordDecryptable: decryptable,
			HasSSHPassword:      p.encSSHPassword != "",
			Conflict:            existingNames[strings.ToLower(p.name)],
			Warnings:            p.warnings,
		})
	}
	return ImportNcxPreviewResult{
		Connections: out,
		Warnings:    warnings,
	}, nil
}

// ImportNcxApply implements db.workspace.importNcxApply.
// Decrypted passwords stay strictly in Go memory, write directly into go-keyring (or session memory),
// and are immediately wiped via clear().
func (s *Service) ImportNcxApply(ctx context.Context, params ImportNcxApplyParams) (ImportNcxApplyResult, error) {
	if strings.TrimSpace(params.FileToken) == "" {
		return ImportNcxApplyResult{}, rpc.Error("BAD_PARAMS", "导入 .ncx 连接需要指定文件路径 fileToken")
	}
	policy := strings.ToLower(strings.TrimSpace(params.ConflictPolicy))
	if !validConflictPolicy(policy) {
		return ImportNcxApplyResult{}, rpc.Error("BAD_PARAMS", "冲突策略无效，仅支持 skip/overwrite/rename")
	}
	raw, err := readLocalFileBounded(params.FileToken, MaxWorkspaceFileBytes)
	if err != nil {
		return ImportNcxApplyResult{}, err
	}
	parsed, warnings, err := parseNcxXML(raw)
	if err != nil {
		return ImportNcxApplyResult{}, err
	}

	selectedSet := map[int]bool{}
	if len(params.SelectedIndexes) > 0 {
		for _, idx := range params.SelectedIndexes {
			selectedSet[idx] = true
		}
	}

	existingConns, err := s.store.ListDbConnections(ctx)
	if err != nil {
		return ImportNcxApplyResult{}, err
	}
	byName := map[string]state.DbConnection{}
	usedNames := map[string]bool{}
	for _, c := range existingConns {
		byName[strings.ToLower(c.Name)] = c
		usedNames[strings.ToLower(c.Name)] = true
	}

	existingGroups, err := s.store.ListDbGroups(ctx)
	if err != nil {
		return ImportNcxApplyResult{}, err
	}
	groupByName := map[string]string{}
	for _, g := range existingGroups {
		groupByName[strings.ToLower(g.Name)] = g.ID
	}

	targetGroupID := strings.TrimSpace(params.TargetGroupID)
	if targetGroupID != "" {
		if _, err := s.store.GetDbGroup(ctx, targetGroupID); err != nil {
			return ImportNcxApplyResult{}, rpc.Error("BAD_PARAMS", "指定的目标分组不存在")
		}
	}

	res := ImportNcxApplyResult{
		Warnings: append([]string{}, warnings...),
	}
	sessionWarned := false

	for _, p := range parsed {
		if len(selectedSet) > 0 && !selectedSet[p.index] {
			continue
		}
		if !p.supported || p.engine == "" {
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("已跳过不支持的连接 %q（类型：%s）", p.name, p.sourceConnType))
			continue
		}

		connID := rpc.ID()
		name := p.name
		if ex, exists := byName[strings.ToLower(name)]; exists {
			switch policy {
			case "skip":
				res.Skipped++
				continue
			case "overwrite":
				connID = ex.ID
			case "rename":
				name = makeUniqueName(name, usedNames)
			}
		}

		groupID := targetGroupID
		if groupID == "" && p.groupName != "" {
			if existingGID, ok := groupByName[strings.ToLower(p.groupName)]; ok {
				groupID = existingGID
			} else if savedG, gErr := s.store.SaveDbGroup(ctx, state.DbGroup{Name: p.groupName}); gErr == nil {
				groupID = savedG.ID
				groupByName[strings.ToLower(p.groupName)] = savedG.ID
			}
		}

		// Optional standalone SSH tunnel from .ncx
		var sshTunnelID string
		transportMode := p.transportMode
		if transportMode == "standalone_ssh" && p.sshHost != "" {
			tunID := rpc.ID()
			sshAuth := "password"
			if strings.Contains(p.sshAuthMethod, "key") || strings.Contains(p.sshAuthMethod, "public") {
				sshAuth = "key"
			}
			var tunCredPatch state.SecretPatch
			var tunStagedRef string
			importedSSHSecret := false
			if params.DecryptPasswords && p.encSSHPassword != "" {
				if sshPlain, ok := decryptNavicat12PasswordBytes(p.encSSHPassword); ok {
					credJSON, _ := json.Marshal(map[string]string{"secret": string(sshPlain)})
					clear(sshPlain)
					patch, sr, usedSess, sErr := s.stageSecretWithFallback("db_ssh_tunnel", tunID, "credential", string(credJSON))
					clear(credJSON)
					if sErr == nil {
						tunCredPatch = patch
						tunStagedRef = sr
						importedSSHSecret = true
						if usedSess && !sessionWarned {
							sessionWarned = true
							res.Warnings = append(res.Warnings, "当前环境系统凭据库不可用，解密后的凭据已降级保存至本次会话内存")
						}
					}
				}
			}
			savedTun, tErr := s.store.SaveDbSshTunnel(ctx, state.DbSshTunnel{
				ID:       tunID,
				Name:     fmt.Sprintf("%s@%s:%d", p.sshUser, p.sshHost, p.sshPort),
				Address:  p.sshHost,
				Port:     p.sshPort,
				Username: p.sshUser,
				Auth:     sshAuth,
				// Leave Fingerprint empty so TOFU host-key verification still runs on first connect.
			}, tunCredPatch)
			if tErr != nil {
				if tunStagedRef != "" {
					s.store.DiscardStagedSecret(tunStagedRef)
				}
				transportMode = "direct"
				res.Warnings = append(res.Warnings, fmt.Sprintf("连接 %q 的 SSH 跳板配置导入失败，已回退为直连模式", name))
			} else {
				sshTunnelID = savedTun.ID
				if importedSSHSecret {
					res.SecretsImported++
				}
				res.Warnings = append(res.Warnings, fmt.Sprintf("连接 %q 已导入独立 SSH 跳板机 %s:%d，首次连库前请核对主机指纹", name, p.sshHost, p.sshPort))
			}
		}

		authMode := "password"
		if p.engine == "sqlite" {
			authMode = "none"
		}
		conn := state.DbConnection{
			ID:            connID,
			GroupID:       groupID,
			Name:          name,
			Engine:        p.engine,
			EnvTag:        "dev",
			SafeMode:      true,
			Host:          p.host,
			Port:          p.port,
			DatabaseName:  p.databaseName,
			Username:      p.username,
			AuthMode:      authMode,
			TransportMode: transportMode,
			SshTunnelID:   sshTunnelID,
			TlsMode:       p.tlsMode,
		}
		if p.engine == "sqlite" {
			conn.Host = ""
			conn.Port = 0
			conn.FilePath = ""
		}

		var secrets state.DbConnectionSecrets
		var stagedRef string
		importedDBSecret := false
		if params.DecryptPasswords && p.encPassword != "" && p.savePassword {
			if plainBytes, ok := decryptNavicat12PasswordBytes(p.encPassword); ok {
				patch, sr, usedSess, sErr := s.stageSecretWithFallback("db_connection", conn.ID, "password", string(plainBytes))
				clear(plainBytes)
				if sErr == nil {
					secrets.Password = patch
					stagedRef = sr
					importedDBSecret = true
					if usedSess && !sessionWarned {
						sessionWarned = true
						res.Warnings = append(res.Warnings, "当前环境系统凭据库不可用，解密后的凭据已降级保存至本次会话内存")
					}
				}
			} else {
				res.Warnings = append(res.Warnings, fmt.Sprintf("连接 %q 的密码格式不受 Navicat 12+ AES-128-CBC 解码支持，请在连接表单重新录入", name))
			}
		}

		saved, err := s.store.SaveDbConnection(ctx, conn, secrets)
		if err != nil {
			if stagedRef != "" {
				s.store.DiscardStagedSecret(stagedRef)
			}
			res.Skipped++
			res.Warnings = append(res.Warnings, fmt.Sprintf("连接 %q 保存失败：%s", name, err.Error()))
			continue
		}
		byName[strings.ToLower(saved.Name)] = saved
		usedNames[strings.ToLower(saved.Name)] = true
		res.Imported++
		if importedDBSecret {
			res.SecretsImported++
		}
	}

	return res, nil
}
