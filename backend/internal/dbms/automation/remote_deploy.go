package automation

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// RemoteDeployer abstracts SSH/SFTP file deployment and command execution on a managed Linux host
// (implemented by defaultRemoteDeployer over remote.Service, and mockable in unit tests).
type RemoteDeployer interface {
	WriteRemoteFile(ctx context.Context, host state.Host, remotePath string, content []byte, perm os.FileMode) error
	RunRemoteCommand(ctx context.Context, host state.Host, script string) (stdout, stderr string, err error)
}

type sshDialerAdapter interface {
	DialSSHClient(ctx context.Context, host state.Host) (*ssh.Client, func(), error)
}

type defaultRemoteDeployer struct {
	dialer sshDialerAdapter
}

func (d *defaultRemoteDeployer) WriteRemoteFile(ctx context.Context, host state.Host, remotePath string, content []byte, perm os.FileMode) error {
	client, release, err := d.dialer.DialSSHClient(ctx, host)
	if err != nil {
		return err
	}
	defer release()

	sc, err := sftp.NewClient(client)
	if err != nil {
		return rpc.Error("DB_SSH_TUNNEL_FAILED", "无法在远端主机打开 SFTP 子系统")
	}
	defer sc.Close()

	dir := path.Dir(remotePath)
	if dir != "" && dir != "." && dir != "/" {
		if err := sc.MkdirAll(dir); err != nil {
			return rpc.Error("SSH_COMMAND_FAILED", fmt.Sprintf("无法创建远端目录 %s：%s", dir, err.Error()))
		}
	}

	tmpPath := fmt.Sprintf("%s.rdtmp.%d", remotePath, time.Now().UnixNano())
	f, err := sc.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC)
	if err != nil {
		return rpc.Error("SSH_COMMAND_FAILED", fmt.Sprintf("无法创建远端临时文件 %s：%s", tmpPath, err.Error()))
	}
	_, wErr := io.Copy(f, bytes.NewReader(content))
	cErr := f.Close()
	if wErr != nil || cErr != nil {
		_ = sc.Remove(tmpPath)
		return rpc.Error("SSH_COMMAND_FAILED", fmt.Sprintf("写入远端文件 %s 失败", remotePath))
	}
	if err := sc.Chmod(tmpPath, perm); err != nil {
		_ = sc.Remove(tmpPath)
		return rpc.Error("SSH_COMMAND_FAILED", fmt.Sprintf("设置远端文件 %s 权限失败", remotePath))
	}
	if err := sc.PosixRename(tmpPath, remotePath); err != nil {
		_ = sc.Remove(remotePath)
		if rErr := sc.Rename(tmpPath, remotePath); rErr != nil {
			_ = sc.Remove(tmpPath)
			return rpc.Error("SSH_COMMAND_FAILED", fmt.Sprintf("原子替换远端文件 %s 失败：%s", remotePath, rErr.Error()))
		}
	}
	return nil
}

func (d *defaultRemoteDeployer) RunRemoteCommand(ctx context.Context, host state.Host, script string) (string, string, error) {
	client, release, err := d.dialer.DialSSHClient(ctx, host)
	if err != nil {
		return "", "", err
	}
	defer release()

	sess, err := client.NewSession()
	if err != nil {
		return "", "", rpc.Error("SSH_COMMAND_FAILED", "无法在远端主机打开 SSH 会话")
	}
	defer sess.Close()

	var outBuf, errBuf bytes.Buffer
	sess.Stdout = &outBuf
	sess.Stderr = &errBuf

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

var (
	reSafeScriptName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`)
	reSafeRemoteDir  = regexp.MustCompile(`^/[A-Za-z0-9._/-]{1,240}$`)
)

// RemoteDeployPreview validates batchId, hostId, method, and cronExpr (DB_CRON_INVALID),
// and generates a zero-plaintext-password deployment preview for Linux systemd_timer or cron.
func (s *Service) RemoteDeployPreview(ctx context.Context, params RemoteDeployPreviewParams) (RemoteDeployPreviewResult, error) {
	batchID := strings.TrimSpace(params.BatchID)
	hostID := strings.TrimSpace(params.HostID)
	method := strings.ToLower(strings.TrimSpace(params.Method))

	if batchID == "" || hostID == "" {
		return RemoteDeployPreviewResult{}, rpc.Error("BAD_PARAMS", "远端定时下发预览需要同时指定 batchId 与 hostId")
	}
	if method != "systemd_timer" && method != "cron" {
		return RemoteDeployPreviewResult{}, rpc.Error("BAD_PARAMS", "远端定时托管方式无效，仅支持 systemd_timer 或 cron")
	}

	// Validate cron expression strictly using robfig/cron/v3 (returns DB_CRON_INVALID).
	if _, _, _, err := ParseCronAndNext(params.CronExpr, "UTC", time.Now().UTC()); err != nil {
		return RemoteDeployPreviewResult{}, err
	}

	batchRow, err := s.store.GetDbAutomationBatch(ctx, batchID)
	if err != nil {
		return RemoteDeployPreviewResult{}, err
	}
	batch := batchFromState(batchRow)

	host, err := s.store.Host(ctx, hostID)
	if err != nil {
		return RemoteDeployPreviewResult{}, err
	}

	remoteDir := strings.TrimSpace(params.RemoteDir)
	if remoteDir == "" {
		remoteDir = "/opt/relaydock-jobs"
	}
	remoteDir = path.Clean(remoteDir)
	if !reSafeRemoteDir.MatchString(remoteDir) || strings.Contains(remoteDir, "..") {
		return RemoteDeployPreviewResult{}, rpc.Error("BAD_PARAMS", "远端部署目录 remoteDir 必须为合法的 POSIX 绝对路径且不能包含空白或非法字符")
	}

	scriptName := strings.TrimSpace(params.ScriptName)
	if scriptName == "" {
		scriptName = sanitizeScriptName(batch.Name)
		if scriptName == "" {
			scriptName = "batch_" + sanitizeScriptName(batch.ID)
		}
	}
	scriptName = stripShellSuffix(scriptName)
	if !reSafeScriptName.MatchString(scriptName) {
		return RemoteDeployPreviewResult{}, rpc.Error("BAD_PARAMS", "脚本名称 scriptName 仅允许字母、数字、下划线、点与连字符（1~64 位）")
	}

	cronExpr := strings.Join(strings.Fields(params.CronExpr), " ")
	scriptPath := path.Join(remoteDir, scriptName+".sh")
	credFilePath := path.Join(remoteDir, "."+scriptName+".env")
	logFilePath := path.Join(remoteDir, scriptName+".log")

	scriptContent := buildSafeRemoteScript(batch, scriptName, credFilePath, logFilePath)
	warnings := []string{
		fmt.Sprintf("出于安全隔离，生成的脚本绝不包含任何数据库明文密码；请先在远端主机「%s」创建权限为 0600 的独立凭据文件 %s 后再启用定时任务", host.Name, credFilePath),
	}

	var files []RemoteDeployFile
	var commands []string

	switch method {
	case "systemd_timer":
		unitBase := "relaydock-" + scriptName
		servicePath := path.Join("/etc/systemd/system", unitBase+".service")
		timerPath := path.Join("/etc/systemd/system", unitBase+".timer")

		onCalendar, calWarn := cronToSystemdOnCalendar(cronExpr)
		if calWarn != "" {
			warnings = append(warnings, calWarn)
		}

		serviceContent := fmt.Sprintf(`[Unit]
Description=RelayDock Automation Batch (%s)
After=network-online.target

[Service]
Type=oneshot
UMask=0077
EnvironmentFile=-%s
ExecStart=/usr/bin/env bash %s
StandardOutput=append:%s
StandardError=append:%s
`, sanitizeUnitDesc(batch.Name), credFilePath, scriptPath, logFilePath, logFilePath)

		timerContent := fmt.Sprintf(`[Unit]
Description=RelayDock Timer for %s

[Timer]
OnCalendar=%s
Persistent=true
Unit=%s.service

[Install]
WantedBy=timers.target
`, sanitizeUnitDesc(scriptName), onCalendar, unitBase)

		files = []RemoteDeployFile{
			{Path: scriptPath, Content: scriptContent, Mode: "0700"},
			{Path: servicePath, Content: serviceContent, Mode: "0644"},
			{Path: timerPath, Content: timerContent, Mode: "0644"},
		}
		commands = []string{
			fmt.Sprintf("mkdir -p %s && chmod 0700 %s", shellQuote(remoteDir), shellQuote(remoteDir)),
			fmt.Sprintf("install -m 0600 /dev/null %s", shellQuote(credFilePath)),
			"systemctl daemon-reload",
			fmt.Sprintf("systemctl enable --now %s.timer", unitBase),
		}

	case "cron":
		cronFilePath := path.Join(remoteDir, "relaydock-"+scriptName+".cron")
		beginMark := "# BEGIN RELAYDOCK:" + scriptName
		endMark := "# END RELAYDOCK:" + scriptName
		cronLine := fmt.Sprintf("%s /usr/bin/env bash %s >> %s 2>&1", cronExpr, scriptPath, logFilePath)
		cronBlock := fmt.Sprintf("%s\n%s\n%s\n", beginMark, cronLine, endMark)

		files = []RemoteDeployFile{
			{Path: scriptPath, Content: scriptContent, Mode: "0700"},
			{Path: cronFilePath, Content: cronBlock, Mode: "0644"},
		}
		commands = []string{
			fmt.Sprintf("mkdir -p %s && chmod 0700 %s", shellQuote(remoteDir), shellQuote(remoteDir)),
			fmt.Sprintf("install -m 0600 /dev/null %s", shellQuote(credFilePath)),
			buildCrontabUpdateCommand(scriptName, cronFilePath),
		}
	}

	return RemoteDeployPreviewResult{
		HostID:   host.ID,
		Method:   method,
		Files:    files,
		Commands: commands,
		Warnings: warnings,
	}, nil
}

// RemoteDeployApply enforces confirmed: true (DB_CONFIRMATION_REQUIRED), writes previewed files
// with restricted permissions via SFTP, and activates the systemd timer or marker-scoped crontab block.
func (s *Service) RemoteDeployApply(ctx context.Context, params RemoteDeployApplyParams) (RemoteDeployApplyResult, error) {
	if !params.Confirmed {
		return RemoteDeployApplyResult{}, rpc.Error("DB_CONFIRMATION_REQUIRED", "向远端 Linux 主机写入定时脚本属于高危操作，必须先核对预览并显式确认 confirmed: true")
	}
	deployer := s.getDeployer()
	if deployer == nil {
		return RemoteDeployApplyResult{}, rpc.Error("INTERNAL", "远端 SSH/SFTP 部署器未初始化")
	}

	preview, err := s.RemoteDeployPreview(ctx, params.RemoteDeployPreviewParams)
	if err != nil {
		return RemoteDeployApplyResult{}, err
	}
	host, err := s.store.Host(ctx, preview.HostID)
	if err != nil {
		return RemoteDeployApplyResult{}, err
	}

	written := make([]string, 0, len(preview.Files))
	for _, f := range preview.Files {
		perm := parseOctalMode(f.Mode, 0644)
		if err := deployer.WriteRemoteFile(ctx, host, f.Path, []byte(f.Content), perm); err != nil {
			return RemoteDeployApplyResult{}, err
		}
		written = append(written, f.Path)
	}

	var summary string
	switch preview.Method {
	case "systemd_timer":
		unitBase := strings.TrimSuffix(path.Base(preview.Files[len(preview.Files)-1].Path), ".timer")
		reloadCmd := fmt.Sprintf("systemctl daemon-reload && systemctl enable --now %s.timer", shellQuote(unitBase))
		_, stderr, runErr := deployer.RunRemoteCommand(ctx, host, reloadCmd)
		if runErr != nil {
			summary = fmt.Sprintf("已写入 %d 个部署文件到主机「%s」，但启用 systemd timer 需 root/sudo 权限：%s（请手动执行预览中的 systemctl 命令）",
				len(written), host.Name, strings.TrimSpace(firstNonEmpty(stderr, runErr.Error())))
		} else {
			summary = fmt.Sprintf("已向主机「%s」下发 %d 个文件并成功重载启用 %s.timer", host.Name, len(written), unitBase)
		}

	case "cron":
		cronFilePath := preview.Files[1].Path
		scriptName := strings.TrimSuffix(path.Base(preview.Files[0].Path), ".sh")
		cmd := buildCrontabUpdateCommand(scriptName, cronFilePath)
		_, stderr, runErr := deployer.RunRemoteCommand(ctx, host, cmd)
		if runErr != nil {
			return RemoteDeployApplyResult{}, rpc.Error("SSH_COMMAND_FAILED",
				fmt.Sprintf("已写入脚本但更新远端 crontab 失败：%s", strings.TrimSpace(firstNonEmpty(stderr, runErr.Error()))))
		}
		summary = fmt.Sprintf("已向主机「%s」下发 %d 个文件并安全更新受标记区块的 crontab 定时项", host.Name, len(written))
	}

	return RemoteDeployApplyResult{
		Deployed:     true,
		FilesWritten: written,
		Summary:      summary,
	}, nil
}

func buildSafeRemoteScript(batch Batch, scriptName, credFilePath, logFilePath string) string {
	var b strings.Builder
	b.WriteString("#!/usr/bin/env bash\n")
	b.WriteString("set -euo pipefail\n")
	b.WriteString("umask 077\n\n")
	fmt.Fprintf(&b, "# RelayDock 远端定时批处理脚本：%s (%s)\n", sanitizeUnitDesc(batch.Name), scriptName)
	b.WriteString("# 安全约束：严禁在脚本或命令行参数中内联明文密码。\n")
	b.WriteString("# 请在远端主机将数据库凭据写入权限为 0600 的独立凭据/环境变量文件。\n")
	fmt.Fprintf(&b, "CRED_FILE=%s\n", shellQuote(credFilePath))
	fmt.Fprintf(&b, "LOG_FILE=%s\n\n", shellQuote(logFilePath))

	b.WriteString(`if [[ -f "$CRED_FILE" ]]; then
  PERMS="$(stat -c '%a' "$CRED_FILE" 2>/dev/null || stat -f '%Lp' "$CRED_FILE" 2>/dev/null || echo '')"
  if [[ "$PERMS" != "600" && "$PERMS" != "400" ]]; then
    echo "[RelayDock] ERROR: 凭据文件 $CRED_FILE 权限必须为 0600（当前：$PERMS）" >&2
    exit 1
  fi
  set -a
  # shellcheck disable=SC1090
  source "$CRED_FILE"
  set +a
else
  echo "[RelayDock] WARN: 未检测到凭据文件 $CRED_FILE，请创建 0600 凭据文件（如 MYSQL_PWD / PGPASSFILE / MYSQL_DEFAULTS_FILE）" >&2
fi

echo "[RelayDock] $(date -u '+%Y-%m-%dT%H:%M:%SZ') start batch: ` + sanitizeUnitDesc(batch.Name) + `"
`)

	if len(batch.Steps) == 0 {
		b.WriteString("echo \"[RelayDock] 批处理未包含可执行步骤\"\n")
	}
	for i, step := range batch.Steps {
		label := sanitizeUnitDesc(firstNonEmpty(step.Name, step.ID))
		fmt.Fprintf(&b, "\n# Step %d: [%s] %s\n", i+1, step.Kind, label)
		fmt.Fprintf(&b, "echo \"[RelayDock] step %d/%d (%s): %s\"\n", i+1, len(batch.Steps), step.Kind, label)
		switch step.Kind {
		case "profile":
			b.WriteString("# 如需在远端主机直接调用 mysqldump / pg_dump，请使用 --defaults-extra-file=\"${MYSQL_DEFAULTS_FILE}\" 或 PGPASSFILE，严禁使用 -p 明文密码\n")
		case "saved_query":
			b.WriteString("# 如需在远端主机直接执行 SQL，请通过 0600 凭据文件加载连接信息后调用 mysql/psql/sqlite3 CLI\n")
		}
	}

	b.WriteString("\necho \"[RelayDock] $(date -u '+%Y-%m-%dT%H:%M:%SZ') done\"\n")
	return b.String()
}

func buildCrontabUpdateCommand(scriptName, cronFilePath string) string {
	beginMark := "# BEGIN RELAYDOCK:" + scriptName
	endMark := "# END RELAYDOCK:" + scriptName
	return fmt.Sprintf(
		`(crontab -l 2>/dev/null | awk -v b=%s -v e=%s '$0==b{skip=1;next} $0==e{skip=0;next} !skip{print}'; cat %s) | crontab -`,
		shellQuote(beginMark),
		shellQuote(endMark),
		shellQuote(cronFilePath),
	)
}

// cronToSystemdOnCalendar converts a standard 5-field cron expression (min hour dom month dow)
// into a systemd OnCalendar specification, returning an optional warning when approximation is needed.
func cronToSystemdOnCalendar(cronExpr string) (string, string) {
	parts := strings.Fields(cronExpr)
	if len(parts) != 5 {
		return "daily", "无法精确转换 Cron 表达式，已回退为 daily"
	}
	minF, hourF, domF, monF, dowF := parts[0], parts[1], parts[2], parts[3], parts[4]

	formatField := func(f string, pad int) string {
		if f == "*" {
			return "*"
		}
		if strings.HasPrefix(f, "*/") {
			return "0/" + strings.TrimPrefix(f, "*/")
		}
		if pad > 0 {
			if n, err := strconv.Atoi(f); err == nil {
				return fmt.Sprintf("%0*d", pad, n)
			}
		}
		return f
	}

	dowPrefix := ""
	var warn string
	if dowF != "*" {
		dowPrefix = mapCronDowToSystemd(dowF) + " "
		if domF != "*" {
			warn = "systemd OnCalendar 同时指定日期(DOM)与星期(DOW)时语义为逻辑与(AND)，与传统 cron 的逻辑或(OR)存在差异，请部署前复核"
		}
	}
	cal := fmt.Sprintf("%s*-%s-%s %s:%s:00",
		dowPrefix,
		formatField(monF, 2),
		formatField(domF, 2),
		formatField(hourF, 2),
		formatField(minF, 2),
	)
	return cal, warn
}

func mapCronDowToSystemd(dow string) string {
	names := map[string]string{
		"0": "Sun", "7": "Sun", "sun": "Sun",
		"1": "Mon", "mon": "Mon",
		"2": "Tue", "tue": "Tue",
		"3": "Wed", "wed": "Wed",
		"4": "Thu", "thu": "Thu",
		"5": "Fri", "fri": "Fri",
		"6": "Sat", "sat": "Sat",
	}
	parts := strings.Split(dow, ",")
	mapped := make([]string, 0, len(parts))
	for _, p := range parts {
		if strings.Contains(p, "-") {
			bounds := strings.SplitN(p, "-", 2)
			a := names[strings.ToLower(strings.TrimSpace(bounds[0]))]
			b := names[strings.ToLower(strings.TrimSpace(bounds[1]))]
			if a != "" && b != "" {
				mapped = append(mapped, a+".."+b)
				continue
			}
		}
		if n, ok := names[strings.ToLower(strings.TrimSpace(p))]; ok {
			mapped = append(mapped, n)
		} else {
			mapped = append(mapped, p)
		}
	}
	return strings.Join(mapped, ",")
}

func sanitizeScriptName(s string) string {
	var b strings.Builder
	for _, r := range strings.TrimSpace(s) {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '-' || r == '.' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	res := strings.Trim(b.String(), "._-")
	if len(res) > 48 {
		res = res[:48]
	}
	return res
}

func stripShellSuffix(s string) string {
	for len(s) >= 3 && strings.EqualFold(s[len(s)-3:], ".sh") {
		s = strings.TrimSuffix(s, s[len(s)-3:])
	}
	return s
}

func sanitizeUnitDesc(s string) string {
	return strings.NewReplacer("\r", " ", "\n", " ", "\"", "'", "`", "'", "$", "").Replace(strings.TrimSpace(s))
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func parseOctalMode(modeStr string, fallback os.FileMode) os.FileMode {
	s := strings.TrimSpace(modeStr)
	if s == "" {
		return fallback
	}
	v, err := strconv.ParseUint(s, 8, 32)
	if err != nil || v == 0 {
		return fallback
	}
	return os.FileMode(v)
}
