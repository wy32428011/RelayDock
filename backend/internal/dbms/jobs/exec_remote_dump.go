package jobs

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// RemoteSSHRunner abstracts SSH command execution on a RelayDock host (for production remote.Service & unit test mocks).
type RemoteSSHRunner interface {
	RunHostCommand(ctx context.Context, host state.Host, script string, stdin []byte) (stdout string, stderr string, err error)
}

type sshDialerAdapter interface {
	DialSSHClient(ctx context.Context, host state.Host) (*ssh.Client, func(), error)
}

type defaultRemoteSSHRunner struct {
	dialer sshDialerAdapter
}

func (r *defaultRemoteSSHRunner) RunHostCommand(ctx context.Context, host state.Host, script string, stdin []byte) (string, string, error) {
	client, release, err := r.dialer.DialSSHClient(ctx, host)
	if err != nil {
		return "", "", err
	}
	defer release()

	sess, err := client.NewSession()
	if err != nil {
		return "", "", rpc.Error("SSH_COMMAND_FAILED", "无法在远端主机打开 SSH 命令会话")
	}
	defer sess.Close()

	if len(stdin) > 0 {
		sess.Stdin = bytes.NewReader(stdin)
	}
	var outBuf, errBuf bytes.Buffer
	sess.Stdout = &limitedBuffer{buf: &outBuf, max: 256 * 1024}
	sess.Stderr = &limitedBuffer{buf: &errBuf, max: 256 * 1024}

	done := make(chan error, 1)
	go func() {
		done <- sess.Run(script)
	}()

	select {
	case <-ctx.Done():
		_ = sess.Signal(ssh.SIGTERM)
		_ = sess.Close()
		return outBuf.String(), errBuf.String(), ctx.Err()
	case err := <-done:
		return outBuf.String(), errBuf.String(), err
	}
}

type limitedBuffer struct {
	buf *bytes.Buffer
	max int
}

func (l *limitedBuffer) Write(p []byte) (int, error) {
	rem := l.max - l.buf.Len()
	if rem > 0 {
		if len(p) > rem {
			l.buf.Write(p[:rem])
		} else {
			l.buf.Write(p)
		}
	}
	return len(p), nil
}

// RemoteNativeCommand holds a shell script and separate stdin credential payload.
// SECURITY INVARIANT: Plaintext passwords MUST NEVER appear in Script or CLI argv;
// they are streamed exclusively via Stdin into a temporary 0600 credential file
// guarded by `umask 077` and `trap 'rm -f "$CRED_FILE"' EXIT INT TERM`.
type RemoteNativeCommand struct {
	Tool   string
	Script string
	Stdin  []byte
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func validateRemotePath(p string) (string, error) {
	p = strings.TrimSpace(p)
	if p == "" || len(p) > 4096 || strings.ContainsAny(p, "\x00\r\n") {
		return "", rpc.Error("BAD_PARAMS", "远端文件路径无效，不允许包含换行或控制字符")
	}
	return p, nil
}

// BuildRemoteNativeCommand builds a zero-password-in-argv shell command for remote native
// mysqldump/mysql, pg_dump/psql, or mongodump/mongorestore (exported for security unit tests).
func BuildRemoteNativeCommand(cfg driver.ResolvedConfig, op string, remotePath string, database string, objects []string, compress bool, includeData bool) (RemoteNativeCommand, error) {
	cleanPath, err := validateRemotePath(remotePath)
	if err != nil {
		return RemoteNativeCommand{}, err
	}
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = driver.DefaultPort(cfg.Engine)
	}
	dbName := strings.TrimSpace(database)
	if dbName == "" {
		dbName = strings.TrimSpace(cfg.DatabaseName)
	}

	switch cfg.Engine {
	case "mysql", "mariadb":
		var credBuf bytes.Buffer
		credBuf.WriteString("[client]\n")
		if cfg.Username != "" {
			credBuf.WriteString("user=" + escapeMySQLOptionVal(cfg.Username) + "\n")
		}
		if cfg.Password != "" {
			credBuf.WriteString("password=" + escapeMySQLOptionVal(cfg.Password) + "\n")
		}
		if op == "restore" {
			var cmd string
			if strings.HasSuffix(strings.ToLower(cleanPath), ".gz") || compress {
				cmd = fmt.Sprintf("gzip -dc %s | mysql --defaults-extra-file=\"$CRED_FILE\" -h %s -P %d %s",
					shellQuote(cleanPath), shellQuote(host), port, shellQuote(dbName))
			} else {
				cmd = fmt.Sprintf("mysql --defaults-extra-file=\"$CRED_FILE\" -h %s -P %d %s < %s",
					shellQuote(host), port, shellQuote(dbName), shellQuote(cleanPath))
			}
			script := wrapZeroArgvCredScript(cmd)
			return RemoteNativeCommand{Tool: "mysql", Script: script, Stdin: credBuf.Bytes()}, nil
		}

		args := []string{
			"mysqldump",
			`--defaults-extra-file="$CRED_FILE"`,
			"-h", shellQuote(host),
			"-P", strconv.Itoa(port),
			"--single-transaction",
			"--routines",
			"--triggers",
		}
		if !includeData {
			args = append(args, "--no-data")
		}
		if dbName != "" {
			args = append(args, shellQuote(dbName))
		}
		for _, obj := range objects {
			if o := strings.TrimSpace(obj); o != "" {
				args = append(args, shellQuote(o))
			}
		}
		cmd := strings.Join(args, " ")
		if compress || strings.HasSuffix(strings.ToLower(cleanPath), ".gz") {
			cmd += " | gzip -c > " + shellQuote(cleanPath)
		} else {
			cmd += " > " + shellQuote(cleanPath)
		}
		return RemoteNativeCommand{Tool: "mysqldump", Script: wrapZeroArgvCredScript(cmd), Stdin: credBuf.Bytes()}, nil

	case "postgresql":
		pgPassLine := fmt.Sprintf("%s:%d:%s:%s:%s\n",
			escapePGPassField(host),
			port,
			escapePGPassField(nonEmptyOr(dbName, "*")),
			escapePGPassField(cfg.Username),
			escapePGPassField(cfg.Password),
		)
		if op == "restore" {
			var cmd string
			if strings.HasSuffix(strings.ToLower(cleanPath), ".gz") || compress {
				cmd = fmt.Sprintf("gzip -dc %s | PGPASSFILE=\"$CRED_FILE\" psql -h %s -p %d -U %s -d %s -v ON_ERROR_STOP=1",
					shellQuote(cleanPath), shellQuote(host), port, shellQuote(cfg.Username), shellQuote(nonEmptyOr(dbName, "postgres")))
			} else {
				cmd = fmt.Sprintf("PGPASSFILE=\"$CRED_FILE\" psql -h %s -p %d -U %s -d %s -v ON_ERROR_STOP=1 -f %s",
					shellQuote(host), port, shellQuote(cfg.Username), shellQuote(nonEmptyOr(dbName, "postgres")), shellQuote(cleanPath))
			}
			return RemoteNativeCommand{Tool: "psql", Script: wrapZeroArgvCredScript(cmd), Stdin: []byte(pgPassLine)}, nil
		}

		args := []string{
			`PGPASSFILE="$CRED_FILE"`,
			"pg_dump",
			"-h", shellQuote(host),
			"-p", strconv.Itoa(port),
			"-U", shellQuote(cfg.Username),
			"-d", shellQuote(nonEmptyOr(dbName, "postgres")),
		}
		if !includeData {
			args = append(args, "--schema-only")
		}
		for _, obj := range objects {
			if o := strings.TrimSpace(obj); o != "" {
				args = append(args, "-t", shellQuote(o))
			}
		}
		cmd := strings.Join(args, " ")
		if compress || strings.HasSuffix(strings.ToLower(cleanPath), ".gz") {
			cmd += " | gzip -c > " + shellQuote(cleanPath)
		} else {
			cmd += " > " + shellQuote(cleanPath)
		}
		return RemoteNativeCommand{Tool: "pg_dump", Script: wrapZeroArgvCredScript(cmd), Stdin: []byte(pgPassLine)}, nil

	case "mongodb":
		var yamlBuf bytes.Buffer
		if cfg.Password != "" {
			// YAML double-quoted scalar keeps secrets strictly inside 0600 config file
			fmt.Fprintf(&yamlBuf, "password: %q\n", cfg.Password)
		}
		authSource := "admin"
		if cfg.Options.MongoDB != nil && strings.TrimSpace(cfg.Options.MongoDB.AuthSource) != "" {
			authSource = strings.TrimSpace(cfg.Options.MongoDB.AuthSource)
		}
		commonArgs := []string{
			"--host", shellQuote(host),
			"--port", strconv.Itoa(port),
		}
		if cfg.Username != "" {
			commonArgs = append(commonArgs, "--username", shellQuote(cfg.Username), "--authenticationDatabase", shellQuote(authSource))
		}
		if cfg.Password != "" {
			commonArgs = append(commonArgs, `--config="$CRED_FILE"`)
		}
		if dbName != "" {
			commonArgs = append(commonArgs, "--db", shellQuote(dbName))
		}

		if op == "restore" {
			args := append([]string{"mongorestore"}, commonArgs...)
			args = append(args, "--archive="+shellQuote(cleanPath))
			if compress || strings.HasSuffix(strings.ToLower(cleanPath), ".gz") {
				args = append(args, "--gzip")
			}
			return RemoteNativeCommand{Tool: "mongorestore", Script: wrapZeroArgvCredScript(strings.Join(args, " ")), Stdin: yamlBuf.Bytes()}, nil
		}

		args := append([]string{"mongodump"}, commonArgs...)
		args = append(args, "--archive="+shellQuote(cleanPath))
		if compress || strings.HasSuffix(strings.ToLower(cleanPath), ".gz") {
			args = append(args, "--gzip")
		}
		return RemoteNativeCommand{Tool: "mongodump", Script: wrapZeroArgvCredScript(strings.Join(args, " ")), Stdin: yamlBuf.Bytes()}, nil

	default:
		return RemoteNativeCommand{}, rpc.Error("DB_ENGINE_UNSUPPORTED", fmt.Sprintf("远端主机原生 Dump 加速仅支持 MySQL/MariaDB、PostgreSQL 与 MongoDB（当前引擎：%s）", cfg.Engine))
	}
}

func wrapZeroArgvCredScript(execCmd string) string {
	return strings.Join([]string{
		"set -euo pipefail",
		"umask 077",
		`CRED_FILE="$(mktemp)"`,
		`trap 'rm -f "$CRED_FILE"' EXIT INT TERM`,
		`chmod 600 "$CRED_FILE"`,
		`cat > "$CRED_FILE"`,
		execCmd,
	}, "\n")
}

func escapeMySQLOptionVal(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", ``, "\r", ``)
	return `"` + r.Replace(s) + `"`
}

func escapePGPassField(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `:`, `\:`, "\n", ``, "\r", ``)
	return r.Replace(s)
}

func (m *Manager) resolveRemoteHost(ctx context.Context, spec JobSpec, conn state.DbConnection) (state.Host, error) {
	hostID := strings.TrimSpace(spec.RemoteHostID)
	if hostID == "" {
		hostID = strings.TrimSpace(conn.SshHostID)
	}
	if hostID == "" {
		return state.Host{}, rpc.Error("BAD_PARAMS", "远端主机直写模式需要指定目标主机（remoteHostId）或绑定 RelayDock 主机隧道")
	}
	return m.store.Host(ctx, hostID)
}

func (m *Manager) executeRemoteDumpOrBackup(ctx context.Context, job state.DbJob, spec JobSpec, recordBackup bool) (map[string]any, error) {
	if m.remoteRunner == nil {
		return nil, rpc.Error("INTERNAL", "远端 SSH 执行器未初始化")
	}
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在校验远端主机路径与本地连接配置...", 5); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	connModel, err := m.store.GetDbConnection(ctx, spec.SourceConnectionID)
	if err != nil {
		return nil, err
	}
	host, err := m.resolveRemoteHost(ctx, spec, connModel)
	if err != nil {
		return nil, err
	}
	remotePath, err := validateRemotePath(spec.RemotePath)
	if err != nil {
		return nil, err
	}

	// Check overwrite protection BEFORE executing remote dump!
	if !spec.OverwriteConfirmed {
		checkOut, _, _ := m.remoteRunner.RunHostCommand(ctx, host, fmt.Sprintf("if [ -e %s ]; then echo EXISTS; else echo ABSENT; fi", shellQuote(remotePath)), nil)
		if strings.Contains(checkOut, "EXISTS") {
			return nil, rpc.Error("DB_REMOTE_FILE_CONFLICT", fmt.Sprintf("远端路径 %s 已存在文件，请勾选允许覆盖（overwriteConfirmed）或更换目标路径", remotePath))
		}
	}

	// Resolve credentials without dialing DB locally (remote tool runs on remote host directly)
	cfg, err := m.resolve(ctx, spec.SourceConnectionID, spec.DatabaseName, spec.SchemaName, true)
	if err != nil {
		return nil, err
	}
	if cfg.Dialer != nil && cfg.Dialer.Close != nil {
		cfg.Dialer.Close()
		cfg.Dialer = nil
	}

	compress := false
	includeData := true
	comment := ""
	objects := spec.Objects
	if spec.BackupOptions != nil {
		compress = spec.BackupOptions.Compress || spec.BackupOptions.Format == "sql_gz"
		if spec.BackupOptions.IncludeData != nil {
			includeData = *spec.BackupOptions.IncludeData
		}
		comment = spec.BackupOptions.Comment
		if len(spec.BackupOptions.Objects) > 0 {
			objects = spec.BackupOptions.Objects
		}
	}
	if spec.Options != nil {
		if b, ok := spec.Options["includeData"].(bool); ok {
			includeData = b
		}
		if b, ok := spec.Options["compress"].(bool); ok {
			compress = b
		}
	}

	cmdSpec, err := BuildRemoteNativeCommand(cfg, "dump", remotePath, spec.DatabaseName, objects, compress, includeData)
	if err != nil {
		return nil, err
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "remote_dump", fmt.Sprintf("正在远端主机「%s」执行原生 %s...", host.Name, cmdSpec.Tool), 20); !ok {
		return nil, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始远端原生转储（主机：%s，工具：%s，目标：%s）", host.Name, cmdSpec.Tool, remotePath))

	stdout, stderr, runErr := m.remoteRunner.RunHostCommand(ctx, host, cmdSpec.Script, cmdSpec.Stdin)
	clear(cmdSpec.Stdin)
	if strings.TrimSpace(stderr) != "" {
		m.appendLog(job.ID, "info", sqlutil.RedactSQL(strings.TrimSpace(stderr)))
	}
	if runErr != nil {
		return nil, rpc.Error("DB_EXPORT_FAILED", fmt.Sprintf("远端原生 %s 执行失败：%s", cmdSpec.Tool, sqlutil.RedactSQL(nonEmptyOr(stderr, runErr.Error()))))
	}
	if strings.TrimSpace(stdout) != "" {
		m.appendLog(job.ID, "info", sqlutil.RedactSQL(strings.TrimSpace(stdout)))
	}

	// Collect remote file size & SHA-256
	var sizeBytes int64
	var digest string
	metaOut, _, metaErr := m.remoteRunner.RunHostCommand(ctx, host, fmt.Sprintf("stat -c '%%s' %s && (sha256sum %s 2>/dev/null || shasum -a 256 %s 2>/dev/null) | awk '{print $1}'",
		shellQuote(remotePath), shellQuote(remotePath), shellQuote(remotePath)), nil)
	if metaErr == nil {
		lines := strings.Split(strings.TrimSpace(metaOut), "\n")
		if len(lines) >= 1 {
			sizeBytes, _ = strconv.ParseInt(strings.TrimSpace(lines[0]), 10, 64)
		}
		if len(lines) >= 2 && len(strings.TrimSpace(lines[1])) == 64 {
			digest = strings.ToLower(strings.TrimSpace(lines[1]))
		}
	}

	summary := map[string]any{
		"executionLocation": "remote_host",
		"remoteHostId":      host.ID,
		"remotePath":        remotePath,
		"tool":              cmdSpec.Tool,
		"bytes":             sizeBytes,
		"sha256":            digest,
	}

	if recordBackup {
		fmtName := "native"
		if compress {
			fmtName = "sql_gz"
		}
		rec, saveErr := m.store.SaveDbBackup(ctx, state.DbBackupRecord{
			ConnectionID: spec.SourceConnectionID,
			DatabaseName: spec.DatabaseName,
			JobID:        job.ID,
			Format:       fmtName,
			StoragePath:  fmt.Sprintf("remote://%s%s", host.ID, remotePath),
			SizeBytes:    sizeBytes,
			SHA256:       digest,
			Comment:      comment,
		})
		if saveErr == nil {
			summary["backupId"] = rec.ID
		}
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("远端原生转储完成：%s（%d 字节）", remotePath, sizeBytes))
	return summary, nil
}

// ParseRemoteStoragePath parses "remote://<hostId><remotePath>" or "remote://<hostId>:<remotePath>".
func ParseRemoteStoragePath(storagePath string) (hostID, remotePath string, ok bool) {
	s := strings.TrimSpace(storagePath)
	if !strings.HasPrefix(s, "remote://") {
		return "", "", false
	}
	rest := strings.TrimPrefix(s, "remote://")
	if rest == "" {
		return "", "", false
	}
	slashIdx := strings.IndexByte(rest, '/')
	colonIdx := strings.IndexByte(rest, ':')
	switch {
	case colonIdx > 0 && (slashIdx < 0 || colonIdx < slashIdx):
		hostID = strings.TrimSpace(rest[:colonIdx])
		remotePath = strings.TrimSpace(rest[colonIdx+1:])
	case slashIdx > 0:
		hostID = strings.TrimSpace(rest[:slashIdx])
		remotePath = strings.TrimSpace(rest[slashIdx:])
	default:
		return "", "", false
	}
	if hostID == "" || remotePath == "" {
		return "", "", false
	}
	return hostID, remotePath, true
}

func (m *Manager) resolveRemoteRestoreTarget(ctx context.Context, spec JobSpec) (connID, hostID, remotePath string, err error) {
	connID = m.writeTargetConnID(spec)
	hostID = strings.TrimSpace(spec.RemoteHostID)
	remotePath = strings.TrimSpace(spec.RemotePath)

	if (remotePath == "" || hostID == "" || connID == "") && spec.RestoreOptions != nil && strings.TrimSpace(spec.RestoreOptions.BackupID) != "" {
		rec, gErr := m.store.GetDbBackup(ctx, spec.RestoreOptions.BackupID)
		if gErr != nil {
			return "", "", "", gErr
		}
		bHostID, bPath, ok := ParseRemoteStoragePath(rec.StoragePath)
		if !ok {
			return "", "", "", rpc.Error("BAD_PARAMS", "所选备份记录并非远端主机快照（非 remote:// 路径），请使用本地还原模式")
		}
		if hostID == "" {
			hostID = bHostID
		}
		if remotePath == "" {
			remotePath = bPath
		}
		if connID == "" {
			connID = rec.ConnectionID
		}
	}

	remotePath, err = validateRemotePath(remotePath)
	if err != nil {
		return "", "", "", err
	}
	return connID, hostID, remotePath, nil
}

func (m *Manager) executeRemoteRestore(ctx context.Context, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	if m.remoteRunner == nil {
		return nil, 0, rpc.Error("INTERNAL", "远端 SSH 执行器未初始化")
	}
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在校验远端还原文件与目标连接...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	connID, resolvedHostID, remotePath, err := m.resolveRemoteRestoreTarget(ctx, spec)
	if err != nil {
		return nil, 0, err
	}
	if connID == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "远端还原任务需要指定目标数据库连接")
	}
	connModel, err := m.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, 0, err
	}
	if connModel.ReadOnly {
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行远端还原")
	}
	specCopy := spec
	if resolvedHostID != "" {
		specCopy.RemoteHostID = resolvedHostID
	}
	host, err := m.resolveRemoteHost(ctx, specCopy, connModel)
	if err != nil {
		return nil, 0, err
	}

	checkOut, _, _ := m.remoteRunner.RunHostCommand(ctx, host, fmt.Sprintf("if [ -f %s ]; then echo EXISTS; else echo ABSENT; fi", shellQuote(remotePath)), nil)
	if !strings.Contains(checkOut, "EXISTS") {
		return nil, 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("远端主机上不存在待还原的文件：%s", remotePath))
	}

	cfg, err := m.resolve(ctx, connID, spec.DatabaseName, spec.SchemaName, false)
	if err != nil {
		return nil, 0, err
	}
	if cfg.Dialer != nil && cfg.Dialer.Close != nil {
		cfg.Dialer.Close()
		cfg.Dialer = nil
	}

	compress := strings.HasSuffix(strings.ToLower(remotePath), ".gz")
	cmdSpec, err := BuildRemoteNativeCommand(cfg, "restore", remotePath, spec.DatabaseName, nil, compress, true)
	if err != nil {
		return nil, 0, err
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "remote_restore", fmt.Sprintf("正在远端主机「%s」执行原生 %s 还原...", host.Name, cmdSpec.Tool), 20); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始远端原生还原（主机：%s，工具：%s，来源：%s）", host.Name, cmdSpec.Tool, remotePath))

	stdout, stderr, runErr := m.remoteRunner.RunHostCommand(ctx, host, cmdSpec.Script, cmdSpec.Stdin)
	clear(cmdSpec.Stdin)
	if strings.TrimSpace(stderr) != "" {
		m.appendLog(job.ID, "info", sqlutil.RedactSQL(strings.TrimSpace(stderr)))
	}
	if runErr != nil {
		return nil, 1, rpc.Error("DB_QUERY_FAILED", fmt.Sprintf("远端原生 %s 还原失败：%s", cmdSpec.Tool, sqlutil.RedactSQL(nonEmptyOr(stderr, runErr.Error()))))
	}
	if strings.TrimSpace(stdout) != "" {
		m.appendLog(job.ID, "info", sqlutil.RedactSQL(strings.TrimSpace(stdout)))
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("远端原生还原完成：%s", remotePath))
	return map[string]any{
		"executionLocation": "remote_host",
		"remoteHostId":      host.ID,
		"remotePath":        remotePath,
		"tool":              cmdSpec.Tool,
	}, 0, nil
}

// Keep io import used cleanly if needed
var _ io.Reader
