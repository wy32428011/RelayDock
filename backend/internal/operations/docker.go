package operations

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/netip"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/assets"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	defaultDockerDataDir    = "/var/lib/docker"
	defaultDockerLogMaxSize = "100m"
	defaultDockerLogMaxFile = "3"
	maxDockerListItems      = 16
)

var (
	dockerDataDirPattern = regexp.MustCompile(`^/[A-Za-z0-9._/-]{1,240}$`)
	dockerLogSizePattern = regexp.MustCompile(`^[1-9][0-9]{0,8}[kKmMgG]?$`)
	dockerDNSLabel       = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$`)
	dockerURLPathPattern = regexp.MustCompile(`^/[A-Za-z0-9._/@~-]*$`)
	scriptFilePattern    = regexp.MustCompile(`^[A-Za-z0-9._-]{1,120}\.sh$`)
	dockerForbiddenRoots = map[string]bool{
		"/": true, "/bin": true, "/boot": true, "/dev": true, "/etc": true,
		"/home": true, "/lib": true, "/lib64": true, "/opt": true, "/proc": true,
		"/root": true, "/run": true, "/sbin": true, "/sys": true, "/tmp": true,
		"/usr": true, "/var": true, "/var/lib": true,
	}
)

func supportsDockerWrite(p plan) bool {
	if p.appID != "docker" || canonicalArch(p.host.Arch) == "" {
		return false
	}
	switch canonicalOS(p.host.OS) {
	case "ubuntu":
		return p.host.OSVersion == "22.04" || p.host.OSVersion == "24.04"
	case "centos":
		return p.host.OSVersion == "7"
	default:
		return false
	}
}

func (s *Service) prepareDocker(ctx context.Context, app assets.App, op operation, p plan) (plan, error) {
	if !supportsDockerWrite(p) {
		if op.Kind == "uninstall" {
			return plan{}, rpc.Error("UNINSTALL_UNSUPPORTED", "仅开放 Ubuntu 22.04/24.04 与 CentOS 7（amd64/arm64）上的 Docker 保留数据卸载")
		}
		return plan{}, rpc.Error("INSTALL_UNSUPPORTED", "仅开放 Ubuntu 22.04/24.04 与 CentOS 7（amd64/arm64）上的 Docker 离线安装")
	}
	if err := validateDockerParams(p.parameters, op.Kind); err != nil {
		return plan{}, err
	}
	scriptDir, scriptEntry, err := s.assets.Script(p.host.OS, app.ID, p.version, op.Kind)
	if err != nil {
		return plan{}, err
	}
	p.scriptFiles, err = readScriptBundle(scriptDir, scriptEntry)
	if err != nil {
		return plan{}, err
	}
	p.scriptEntry = scriptEntry

	detectDir, detectEntry, err := s.assets.Script(p.host.OS, app.ID, p.version, "detect")
	if err != nil {
		return plan{}, err
	}
	p.detect, err = readDetection(detectDir, detectEntry, false)
	if err != nil {
		return plan{}, err
	}

	if op.Kind == "uninstall" {
		if op.KeepData != nil && !*op.KeepData {
			return plan{}, rpc.Error("UNINSTALL_UNSUPPORTED", "Docker 仅开放保留数据卸载")
		}
		dataDesc := "自动识别配置中的数据目录（默认 /var/lib/docker）"
		if p.parameters["DATA_DIR"] != "" {
			dataDesc = p.parameters["DATA_DIR"]
		}
		p.summary = fmt.Sprintf("%s · 移除 Docker 软件包；保留数据目录（%s）、配置及系统基础依赖；需要远端管理员身份",
			targetSummary(p.host, app.Label), dataDesc)
		return p, nil
	}

	p.bundle, err = s.assets.Resolve(ctx, app.ID, p.version, p.host.OS, p.host.OSVersion, p.host.Arch, op.ResourceID)
	if err != nil {
		return plan{}, err
	}
	if err := checkBundle(p); err != nil {
		return plan{}, err
	}
	if _, err := dockerPayload(p.bundle, canonicalOS(p.host.OS), canonicalArch(p.host.Arch)); err != nil {
		return plan{}, err
	}
	trustLabel := "已核对"
	if p.bundle.Trust == "signed" {
		trustLabel = "已签名"
	}
	p.summary = fmt.Sprintf("%s %s · 离线资源 %s（%s） · 数据目录 %s，日志上限 %s×%s；需要远端管理员身份",
		targetSummary(p.host, app.Label), p.version, safeText(p.bundle.ID, maxID), trustLabel,
		p.parameters["DATA_DIR"], p.parameters["LOG_MAX_SIZE"], p.parameters["LOG_MAX_FILE"])
	return p, nil
}

func validateDockerParams(params map[string]string, kind string) error {
	dataDir := params["DATA_DIR"]
	if dataDir == "" && kind == "install" {
		dataDir = defaultDockerDataDir
	}
	if dataDir != "" {
		normalizedDir, err := validateDockerDataDir(dataDir)
		if err != nil {
			return err
		}
		params["DATA_DIR"] = normalizedDir
	}

	if kind != "install" {
		return nil
	}
	bip, err := validateDockerBIP(params["BIP"])
	if err != nil {
		return err
	}
	params["BIP"] = bip

	mirrors, err := validateDockerMirrors(params["REGISTRY_MIRRORS"])
	if err != nil {
		return err
	}
	params["REGISTRY_MIRRORS"] = mirrors

	insecure, err := validateDockerInsecureRegistries(params["INSECURE_REGISTRIES"])
	if err != nil {
		return err
	}
	params["INSECURE_REGISTRIES"] = insecure

	maxSize, err := validateDockerLogMaxSize(params["LOG_MAX_SIZE"])
	if err != nil {
		return err
	}
	params["LOG_MAX_SIZE"] = maxSize

	maxFile, err := validateDockerLogMaxFile(params["LOG_MAX_FILE"])
	if err != nil {
		return err
	}
	params["LOG_MAX_FILE"] = maxFile
	return nil
}

func validateDockerDataDir(value string) (string, error) {
	if strings.TrimSpace(value) != value || !path.IsAbs(value) || path.Clean(value) != value ||
		!dockerDataDirPattern.MatchString(value) || dockerForbiddenRoots[value] {
		return "", rpc.Error("BAD_PARAMS", "Docker 数据目录必须是安全的远端绝对路径，且不能指向系统根目录")
	}
	for _, prefix := range []string{"/proc/", "/sys/", "/dev/", "/etc/"} {
		if strings.HasPrefix(value, prefix) {
			return "", rpc.Error("BAD_PARAMS", "Docker 数据目录不能位于系统受保护目录内")
		}
	}
	return value, nil
}

func validateDockerBIP(value string) (string, error) {
	if value == "" {
		return "", nil
	}
	if strings.TrimSpace(value) != value {
		return "", rpc.Error("BAD_PARAMS", "Docker 默认网桥网段不能包含首尾空白")
	}
	prefix, err := netip.ParsePrefix(value)
	if err != nil || !prefix.IsValid() || !prefix.Addr().Is4() || prefix.Bits() < 8 || prefix.Bits() > 30 {
		return "", rpc.Error("BAD_PARAMS", "Docker 默认网桥网段须为合法 IPv4 CIDR（如 172.26.0.1/16，掩码 8-30）")
	}
	addr4 := prefix.Addr().As4()
	ip := uint32(addr4[0])<<24 | uint32(addr4[1])<<16 | uint32(addr4[2])<<8 | uint32(addr4[3])
	hostMask := uint32(1)<<(32-prefix.Bits()) - 1
	if ip&hostMask == 0 || ip&hostMask == hostMask {
		return "", rpc.Error("BAD_PARAMS", "Docker 默认网桥网段须填写网段内网关地址，不能是网络地址或广播地址")
	}
	return prefix.String(), nil
}

func validateDockerMirrors(value string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "", nil
	}
	parts := strings.Split(value, ",")
	if len(parts) > maxDockerListItems {
		return "", rpc.Error("BAD_PARAMS", "Docker 镜像加速地址数量不能超过 16 个")
	}
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		item := strings.TrimSpace(part)
		if item == "" || len(item) > 256 || strings.ContainsAny(item, " \t\r\n\"'\\;`$<>|&") {
			return "", rpc.Error("BAD_PARAMS", "Docker 镜像加速地址必须是以逗号分隔的合法 http(s):// 地址")
		}
		u, err := url.Parse(item)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil ||
			u.RawQuery != "" || u.Fragment != "" || !validRegistryHostPort(u.Host) {
			return "", rpc.Error("BAD_PARAMS", "Docker 镜像加速地址必须是以逗号分隔的合法 http(s):// 地址，且不得包含凭据或查询参数")
		}
		if u.Path != "" && (!dockerURLPathPattern.MatchString(u.Path) || strings.Contains(u.Path, "..")) {
			return "", rpc.Error("BAD_PARAMS", "Docker 镜像加速地址路径包含非法字符")
		}
		out = append(out, item)
	}
	return strings.Join(out, ","), nil
}

func validateDockerInsecureRegistries(value string) (string, error) {
	if strings.TrimSpace(value) == "" {
		return "", nil
	}
	parts := strings.Split(value, ",")
	if len(parts) > maxDockerListItems {
		return "", rpc.Error("BAD_PARAMS", "Docker 私有仓库白名单数量不能超过 16 个")
	}
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		item := strings.TrimSpace(part)
		if item == "" || len(item) > 256 || strings.Contains(item, "://") || strings.ContainsAny(item, " \t\r\n\"'\\;`$<>|&") {
			return "", rpc.Error("BAD_PARAMS", "Docker 私有仓库白名单必须是以逗号分隔的 host[:port] 或 IPv4 CIDR")
		}
		if strings.Contains(item, "/") {
			prefix, err := netip.ParsePrefix(item)
			if err != nil || !prefix.IsValid() || !prefix.Addr().Is4() || prefix.Bits() < 1 || prefix.Bits() > 32 {
				return "", rpc.Error("BAD_PARAMS", "Docker 私有仓库白名单中的网段须为合法 IPv4 CIDR")
			}
			out = append(out, prefix.String())
			continue
		}
		if !validRegistryHostPort(item) {
			return "", rpc.Error("BAD_PARAMS", "Docker 私有仓库白名单须为合法的 host 或 host:port")
		}
		out = append(out, item)
	}
	return strings.Join(out, ","), nil
}

func validRegistryHostPort(raw string) bool {
	if raw == "" {
		return false
	}
	if strings.HasPrefix(raw, "[") {
		if strings.HasSuffix(raw, "]") {
			addr, err := netip.ParseAddr(raw[1 : len(raw)-1])
			return err == nil && addr.Is6() && addr.Zone() == ""
		}
		host, portStr, err := net.SplitHostPort(raw)
		if err != nil {
			return false
		}
		addr, err := netip.ParseAddr(host)
		return err == nil && addr.Is6() && addr.Zone() == "" && validTCPPort(portStr)
	}
	if strings.Contains(raw, ":") {
		host, portStr, err := net.SplitHostPort(raw)
		if err != nil || !validTCPPort(portStr) {
			return false
		}
		return validRegistryHost(host)
	}
	return validRegistryHost(raw)
}

func validTCPPort(raw string) bool {
	if raw == "" || strings.HasPrefix(raw, "+") || strings.HasPrefix(raw, "-") {
		return false
	}
	n, err := strconv.Atoi(raw)
	return err == nil && n >= 1 && n <= 65535 && strconv.Itoa(n) == raw
}

func validRegistryHost(host string) bool {
	if host == "" || len(host) > 253 || strings.HasSuffix(host, ".") {
		return false
	}
	if addr, err := netip.ParseAddr(host); err == nil {
		return addr.Is4() && addr.Zone() == ""
	}
	for _, label := range strings.Split(host, ".") {
		if !dockerDNSLabel.MatchString(label) {
			return false
		}
	}
	return true
}

func validateDockerLogMaxSize(value string) (string, error) {
	if value == "" {
		return defaultDockerLogMaxSize, nil
	}
	if !dockerLogSizePattern.MatchString(value) {
		return "", rpc.Error("BAD_PARAMS", "Docker 单日志文件上限须符合正整数加单位格式（如 50m、100m、1g）")
	}
	return strings.ToLower(value), nil
}

func validateDockerLogMaxFile(value string) (string, error) {
	if value == "" {
		return defaultDockerLogMaxFile, nil
	}
	n, err := strconv.Atoi(value)
	if err != nil || n < 1 || n > 20 {
		return "", rpc.Error("BAD_PARAMS", "Docker 日志保留份数必须是 1 到 20 之间的整数")
	}
	return strconv.Itoa(n), nil
}

func readScriptBundle(dir, entry string) (map[string]string, error) {
	bad := rpc.Error("SCRIPT_UNAVAILABLE", "应用的内置操作脚本不可读")
	if !filepath.IsAbs(dir) || !scriptFilePattern.MatchString(entry) || filepath.Base(entry) != entry {
		return nil, bad
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, bad
	}
	defer root.Close()
	fd, err := root.Open(".")
	if err != nil {
		return nil, bad
	}
	defer fd.Close()
	entries, err := fd.ReadDir(65)
	if err != nil && err != io.EOF {
		return nil, bad
	}
	if len(entries) > 64 {
		return nil, bad
	}
	files := make(map[string]string)
	for _, item := range entries {
		name := item.Name()
		if !scriptFilePattern.MatchString(name) {
			continue
		}
		body, err := readScriptFile(root, name)
		if err != nil {
			return nil, bad
		}
		files[name] = body
	}
	if _, ok := files[entry]; !ok {
		return nil, bad
	}
	return files, nil
}

func readScriptFile(root *os.Root, name string) (string, error) {
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() {
		return "", err
	}
	f, err := root.Open(name)
	if err != nil {
		return "", err
	}
	defer f.Close()
	const maxScript = 128 * 1024
	b, err := io.ReadAll(io.LimitReader(f, maxScript+1))
	if err != nil || len(b) == 0 || len(b) > maxScript {
		return "", rpc.Error("SCRIPT_UNAVAILABLE", "内置脚本文件大小无效")
	}
	b = bytes.TrimPrefix(b, []byte{0xef, 0xbb, 0xbf})
	if len(b) == 0 || !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 {
		return "", rpc.Error("SCRIPT_UNAVAILABLE", "内置脚本文件编码无效")
	}
	return strings.ReplaceAll(strings.ReplaceAll(string(b), "\r\n", "\n"), "\r", "\n"), nil
}

func dockerPayload(b assets.Bundle, osName, arch string) ([]payloadFile, error) {
	invalid := rpc.Error("RESOURCE_INVALID", "Docker 离线包清单已变化或含有无效文件")
	mismatch := rpc.Error("RESOURCE_MISMATCH", "离线资源缺少与所选版本、系统和 CPU 架构一致的 Docker 主包")
	if !filepath.IsAbs(b.Dir) || (osName != "ubuntu" && osName != "centos") || (arch != "amd64" && arch != "arm64") {
		return nil, invalid
	}
	root, err := os.OpenRoot(b.Dir)
	if err != nil {
		return nil, invalid
	}
	defer root.Close()
	file, err := root.Open("manifest.json")
	if err != nil {
		return nil, invalid
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, (2<<20)+1))
	if err != nil || len(data) > 2<<20 {
		return nil, invalid
	}
	digest := sha256.Sum256(data)
	if hex.EncodeToString(digest[:]) != b.Digest {
		return nil, invalid
	}
	var manifest struct {
		Files []payloadFile `json:"files"`
	}
	if json.Unmarshal(data, &manifest) != nil || len(manifest.Files) != b.FileCount || len(manifest.Files) == 0 {
		return nil, invalid
	}
	rpmArch := "x86_64"
	if arch == "arm64" {
		rpmArch = "aarch64"
	}
	hasPrimary := false
	hasIndex := false
	seenDeb := make(map[string]bool)
	files := make([]payloadFile, 0, len(manifest.Files))
	for _, f := range manifest.Files {
		if !filepath.IsLocal(filepath.FromSlash(f.Path)) || path.Clean(f.Path) != f.Path ||
			strings.HasPrefix(f.Path, "/") || strings.ContainsAny(f.Path, `\:`) || f.Size <= 0 || len(f.SHA256) != 64 {
			return nil, invalid
		}
		base := path.Base(f.Path)
		lower := strings.ToLower(base)
		switch osName {
		case "ubuntu":
			if base == "Packages" {
				hasIndex = true
			} else if strings.HasSuffix(lower, ".deb") {
				matches := debName.FindStringSubmatch(base)
				if matches == nil || seenDeb[matches[1]] {
					return nil, invalid
				}
				seenDeb[matches[1]] = true
				if matches[3] != arch && matches[3] != "all" {
					return nil, mismatch
				}
				if matches[1] == "docker-ce" {
					if matches[3] != arch || !debVersionMatches(matches[2], b.Version) {
						return nil, mismatch
					}
					hasPrimary = true
				}
			} else if strings.HasSuffix(lower, ".rpm") {
				return nil, mismatch
			}
		case "centos":
			if strings.HasSuffix(lower, ".rpm") {
				if !strings.HasSuffix(lower, "."+rpmArch+".rpm") && !strings.HasSuffix(lower, ".noarch.rpm") {
					return nil, mismatch
				}
				if strings.HasPrefix(base, "docker-ce-"+b.Version+"-") && strings.HasSuffix(lower, "."+rpmArch+".rpm") {
					hasPrimary = true
				}
			} else if strings.HasSuffix(lower, ".deb") {
				return nil, mismatch
			}
		}
		files = append(files, f)
	}
	if !hasPrimary || (osName == "ubuntu" && !hasIndex) {
		return nil, mismatch
	}
	return files, nil
}

func dockerPreflightCommand(p plan) string {
	osName := canonicalOS(p.host.OS)
	osVersion := p.host.OSVersion
	arch := canonicalArch(p.host.Arch)
	unameArch := "x86_64"
	if arch == "arm64" {
		unameArch = "aarch64"
	}
	script := `set -euo pipefail
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $(id -u) == 0 ]] || fail '该操作需要以 root 管理员身份连接'
[[ -r /etc/os-release ]] || fail '无法读取远端系统版本'
id_val=$(awk -F= '$1=="ID"{gsub(/^["'\'']|["'\'']$/,"",$2); print tolower($2); exit}' /etc/os-release)
ver_val=$(awk -F= '$1=="VERSION_ID"{gsub(/^["'\'']|["'\'']$/,"",$2); print $2; exit}' /etc/os-release)
[[ $id_val == "$1" && $ver_val == "$2" ]] || fail "远端系统版本与主机记录不符（期望 $1 $2，实际 ${id_val:-未知} ${ver_val:-未知}）"
real_uname=$(uname -m 2>/dev/null || true)
[[ $real_uname == "$4" ]] || fail "远端 CPU 架构与主机记录不符（期望 $4，实际 ${real_uname:-未知}）"
if [[ $1 == ubuntu ]]; then
    real_deb=$(dpkg --print-architecture 2>/dev/null || true)
    [[ $real_deb == "$3" ]] || fail "远端 DEB 架构与主机记录不符（期望 $3，实际 ${real_deb:-未知}）"
fi
`
	return "env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin LANG=C LC_ALL=C bash --noprofile --norc -c " +
		shellQuote(script) + " -- " +
		shellQuote(osName) + " " + shellQuote(osVersion) + " " + shellQuote(arch) + " " + shellQuote(unameArch)
}

func dockerRunCommand(p plan, workDir string) string {
	pkgDir := ""
	if p.kind == "install" {
		pkgDir = path.Join(workDir, "pkg")
	}
	envPairs := [][2]string{
		{"PATH", "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"},
		{"LANG", "C"},
		{"LC_ALL", "C"},
		{"OFFLINE_PACKAGE_DIR", pkgDir},
		{"APP_VERSION", p.version},
		{"TARGET_OS", canonicalOS(p.host.OS)},
		{"TARGET_OS_VERSION", p.host.OSVersion},
		{"TARGET_ARCH", canonicalArch(p.host.Arch)},
		{"DATA_DIR", p.parameters["DATA_DIR"]},
		{"BIP", p.parameters["BIP"]},
		{"REGISTRY_MIRRORS", p.parameters["REGISTRY_MIRRORS"]},
		{"INSECURE_REGISTRIES", p.parameters["INSECURE_REGISTRIES"]},
		{"LOG_MAX_SIZE", p.parameters["LOG_MAX_SIZE"]},
		{"LOG_MAX_FILE", p.parameters["LOG_MAX_FILE"]},
		{"KEEP_DATA", "true"},
	}
	var b strings.Builder
	b.WriteString("env -i")
	for _, kv := range envPairs {
		b.WriteByte(' ')
		b.WriteString(kv[0])
		b.WriteByte('=')
		b.WriteString(shellQuote(kv[1]))
	}
	b.WriteString(" bash --noprofile --norc ")
	b.WriteString(shellQuote(path.Join(workDir, "scripts", p.scriptEntry)))
	return b.String()
}

func (s *Service) dockerOperation(j *job, c *ssh.Client) (out completion) {
	p := j.plan
	ctx, stop := context.WithTimeout(j.ctx, detectionTimeout)
	_, err := s.collect(j, func(line func(string)) error {
		return remote.Run(ctx, c, dockerPreflightCommand(p), line)
	})
	stop()
	if err != nil {
		return operationFailure(err, "远端执行前检查失败（请确认 root 权限及远端 OS/架构与主机记录一致）")
	}

	var bundle assets.Bundle
	var files []payloadFile
	if p.kind == "install" {
		resolveCtx, resolveStop := context.WithTimeout(j.ctx, transferTimeout)
		bundle, err = s.assets.Resolve(resolveCtx, p.appID, p.version, p.host.OS, p.host.OSVersion, p.host.Arch, p.bundle.ID)
		resolveStop()
		if err != nil || bundle.Digest != p.bundle.Digest {
			return operationFailure(err, "已核对的 Docker 离线资源发生变化，请重新选择")
		}
		files, err = dockerPayload(bundle, canonicalOS(p.host.OS), canonicalArch(p.host.Arch))
		if err != nil {
			return operationFailure(err, "Docker 离线资源不可读")
		}
	}

	dir := "/tmp/remote-installer." + j.id
	var changeAttempted, remoteExited bool
	stageCtx, stageStop := context.WithTimeout(j.ctx, transferTimeout)
	defer stageStop()
	if !stagingPath.MatchString(dir) || remote.Run(stageCtx, c, "mkdir -m 0700 -- "+shellQuote(dir), nil) != nil {
		return completion{state: failed, message: "无法创建私有的远端任务暂存目录"}
	}
	defer func() {
		if !changeAttempted || remoteExited {
			if err := removeStaging(c, dir); err != nil {
				s.log(j, []TaskLog{{Text: "远端暂存目录未确认清理：" + dir, At: now()}})
				if out.state == succeeded {
					out.state, out.message = warning, "操作完成，远端暂存目录未确认清理"
				}
			}
		} else {
			s.log(j, []TaskLog{{Text: "远端状态未知，暂存目录需人工复查：" + dir, At: now()}})
		}
	}()
	if err := uploadDockerStaging(stageCtx, c, bundle, dir, files, p.scriptFiles); err != nil {
		return operationFailure(err, "Docker 脚本或离线资源上传失败，请检查远端 SFTP 和剩余空间")
	}
	stageStop()

	if err := s.checkTarget(j); err != nil {
		return operationFailure(err, "主机信息已改变，请重新提交任务")
	}
	if !s.phase(j, running, 20, "正在执行远端 Docker 操作") || !s.beginChange(j) {
		return completion{state: cancelled, message: "任务已取消"}
	}
	changeAttempted = true
	execCtx, execStop := context.WithTimeout(j.ctx, writeTimeout)
	script, err := s.collect(j, func(line func(string)) error {
		return remote.Run(execCtx, c, dockerRunCommand(p, dir), line)
	})
	execStop()
	remoteExited = completedCommand(err)
	if !remoteExited {
		return completion{state: interrupted, message: "连接中断或远端退出状态未知，请只读复查后续状态"}
	}
	if !s.phase(j, verifying, 94, "正在独立复查 Docker 状态") {
		return completion{state: interrupted, message: "执行后复查已中断"}
	}
	status, _, verifyErr := s.detect(j, c, false)
	if verifyErr != nil {
		status = nil
	}
	scriptFailed := err != nil || script.outcome == failed
	if p.kind == "uninstall" {
		return uninstallDecision(script, scriptFailed, status)
	}
	if status != nil && yes(status.Installed) {
		if status.Version != "" && status.Version != p.version {
			return completion{failed, "安装后的 Docker 版本与所选版本不符", status}
		}
		if status.Version == "" {
			return completion{warning, "已检测到 Docker 安装，版本信息仍需复查", status}
		}
	}
	return installDecision(script, scriptFailed, status)
}

func uploadDockerStaging(ctx context.Context, c *ssh.Client, b assets.Bundle, dir string, files []payloadFile, scripts map[string]string) error {
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer stop()
	client, err := sftp.NewClient(c)
	if err != nil {
		return rpc.Error("SFTP_UNAVAILABLE", "此主机没有可用的 SFTP，无法上传离线资源与脚本")
	}
	defer client.Close()

	scriptsDir := path.Join(dir, "scripts")
	if err := client.Mkdir(scriptsDir); err != nil {
		return err
	}
	names := make([]string, 0, len(scripts))
	for name := range scripts {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err := sendScriptFile(client, scriptsDir, name, scripts[name]); err != nil {
			return err
		}
	}
	if len(files) == 0 {
		return ctx.Err()
	}
	pkgDir := path.Join(dir, "pkg")
	if err := client.Mkdir(pkgDir); err != nil {
		return err
	}
	root, err := os.OpenRoot(b.Dir)
	if err != nil {
		return err
	}
	defer root.Close()
	createdDirs := map[string]bool{".": true}
	for _, item := range files {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		relDir := path.Dir(item.Path)
		if relDir != "." && !createdDirs[relDir] {
			if err := ensureRemoteDir(client, pkgDir, relDir, createdDirs); err != nil {
				return err
			}
		}
		if err := sendRelativePayloadFile(root, client, pkgDir, item); err != nil {
			return err
		}
	}
	return ctx.Err()
}

func ensureRemoteDir(client *sftp.Client, base, relDir string, created map[string]bool) error {
	cur := ""
	for _, part := range strings.Split(relDir, "/") {
		if cur == "" {
			cur = part
		} else {
			cur += "/" + part
		}
		if created[cur] {
			continue
		}
		if err := client.Mkdir(path.Join(base, cur)); err != nil {
			if info, statErr := client.Stat(path.Join(base, cur)); statErr != nil || !info.IsDir() {
				return err
			}
		}
		created[cur] = true
	}
	return nil
}

func sendScriptFile(client *sftp.Client, dir, name, body string) error {
	out, err := client.OpenFile(path.Join(dir, name), os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	_, writeErr := io.WriteString(out, body)
	closeErr := out.Close()
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}

func sendRelativePayloadFile(root *os.Root, client *sftp.Client, dir string, item payloadFile) error {
	invalid := rpc.Error("RESOURCE_INVALID", "离线包文件在上传前或上传期间发生变化")
	name := filepath.FromSlash(item.Path)
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() || info.Size() != item.Size {
		return invalid
	}
	in, err := root.Open(name)
	if err != nil {
		return invalid
	}
	defer in.Close()
	out, err := client.OpenFile(path.Join(dir, item.Path), os.O_WRONLY|os.O_CREATE|os.O_EXCL)
	if err != nil {
		return err
	}
	h := sha256.New()
	written, err := io.Copy(out, io.TeeReader(io.LimitReader(in, item.Size+1), h))
	closeErr := out.Close()
	if err != nil {
		return err
	}
	if closeErr != nil {
		return closeErr
	}
	if written != item.Size || hex.EncodeToString(h.Sum(nil)) != item.SHA256 {
		return invalid
	}
	return nil
}
