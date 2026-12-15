package imagebuild

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	remoteProbeTimeout    = 25 * time.Second
	remoteTransferTimeout = 20 * time.Minute
	remoteBuildTimeout    = 30 * time.Minute
	remoteCleanupTimeout  = 20 * time.Second
)

const remoteDockerProbeScript = `
set +e
if ! command -v docker >/dev/null 2>&1; then
  printf 'RD_STATUS=NO_DOCKER\n'
  exit 0
fi
DC="docker"
VER=$(docker version --format '{{.Client.Version}}|{{.Server.Version}}|{{.Server.Os}}|{{.Server.Arch}}' 2>&1)
RC=$?
SUDO=0
if [ "$RC" -ne 0 ]; then
  VER2=$(sudo -n docker version --format '{{.Client.Version}}|{{.Server.Version}}|{{.Server.Os}}|{{.Server.Arch}}' 2>&1)
  RC2=$?
  if [ "$RC2" -eq 0 ]; then
    DC="sudo -n docker"
    VER="$VER2"
    RC=0
    SUDO=1
  fi
fi
if [ "$RC" -ne 0 ]; then
  case "$VER" in
    *"permission denied"*|*"Permission denied"*) printf 'RD_STATUS=NO_PERM\n' ;;
    *) printf 'RD_STATUS=DAEMON_DOWN\n' ;;
  esac
  exit 0
fi
printf 'RD_STATUS=OK\n'
printf 'RD_SUDO=%s\n' "$SUDO"
printf 'RD_VER=%s\n' "$VER"
DISK=$(df -Pm /tmp 2>/dev/null | awk 'NR==2{print $4}')
printf 'RD_DISK=%s\n' "$DISK"
DRIVER_STATUS=$($DC info --format '{{json .DriverStatus}}' 2>/dev/null | tr -d '\r\n')
printf 'RD_DRIVER_STATUS=%s\n' "$DRIVER_STATUS"
if $DC buildx version >/dev/null 2>&1; then
  printf 'RD_BUILDX=1\n'
  printf 'RD_BUILDX_VER=%s\n' "$($DC buildx version 2>/dev/null | head -n 1)"
  $DC buildx inspect 2>/dev/null | grep -E '^[[:space:]]*((Driver|Platforms|BuildKit version|Buildkit):|org\.mobyproject\.buildkit\.worker\.snapshotter[:=])' | head -n 32 || true
else
  printf 'RD_BUILDX=0\n'
fi
exit 0
`

type remoteProbeMeta struct {
	buildxVersion            string
	buildxDriver             string
	buildkitVersion          string
	hasContainerdSnapshotter bool
	supportsOCILayout        bool
	supportsDockerExporter   bool
	isolatedDriver           bool
}

func (m remoteProbeMeta) capabilities() dockerCapabilities {
	return dockerCapabilities{
		SupportsOCILayout:      m.supportsOCILayout,
		SupportsDockerExporter: m.supportsDockerExporter,
		IsolatedDriver:         m.isolatedDriver,
	}
}

func probeRemoteDocker(ctx context.Context, c *ssh.Client, host state.Host) (EngineStatus, error) {
	status, _, err := probeRemoteDockerDetail(ctx, c, host)
	return status, err
}

func probeRemoteDockerDetail(ctx context.Context, c *ssh.Client, host state.Host) (EngineStatus, remoteProbeMeta, error) {
	status := EngineStatus{
		Mode:               "remote",
		HostID:             host.ID,
		SupportedPlatforms: []string{},
	}
	var meta remoteProbeMeta
	if canonicalOS(host.OS) == "windows" {
		status.Message = "远端构建与分发仅支持 Linux Docker 主机，当前所选主机为 Windows。"
		return status, meta, nil
	}

	probeCtx, cancel := context.WithTimeout(ctx, remoteProbeTimeout)
	defer cancel()

	var lines []string
	err := remote.Run(probeCtx, c, remoteDockerProbeScript, func(line string) {
		lines = append(lines, line)
	})
	if err != nil {
		if ctx.Err() != nil {
			return status, meta, ctx.Err()
		}
		status.Message = "无法在远端主机执行 Docker 环境探测，请检查 SSH 连接与命令权限。"
		return status, meta, nil
	}

	status, meta = parseRemoteDockerProbeOutput(lines, host)
	return status, meta, nil
}

func parseRemoteDockerProbeOutput(lines []string, host state.Host) (EngineStatus, remoteProbeMeta) {
	status := EngineStatus{
		Mode:               "remote",
		HostID:             host.ID,
		SupportedPlatforms: []string{},
	}
	var meta remoteProbeMeta
	var rdStatus, rdVer, rdDriverStatus string
	var buildxLines []string

	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		switch {
		case strings.HasPrefix(trimmed, "RD_STATUS="):
			rdStatus = strings.TrimPrefix(trimmed, "RD_STATUS=")
		case strings.HasPrefix(trimmed, "RD_SUDO="):
			status.CanUseSudo = strings.TrimPrefix(trimmed, "RD_SUDO=") == "1"
		case strings.HasPrefix(trimmed, "RD_VER="):
			rdVer = strings.TrimPrefix(trimmed, "RD_VER=")
		case strings.HasPrefix(trimmed, "RD_DRIVER_STATUS="):
			rdDriverStatus = strings.TrimSpace(strings.TrimPrefix(trimmed, "RD_DRIVER_STATUS="))
		case strings.HasPrefix(trimmed, "RD_BUILDX="):
			status.BuildxAvailable = strings.TrimPrefix(trimmed, "RD_BUILDX=") == "1"
		case strings.HasPrefix(trimmed, "RD_BUILDX_VER="):
			meta.buildxVersion = strings.TrimSpace(strings.TrimPrefix(trimmed, "RD_BUILDX_VER="))
		case strings.HasPrefix(trimmed, "RD_DISK="):
			if mb, parseErr := strconv.ParseInt(strings.TrimSpace(strings.TrimPrefix(trimmed, "RD_DISK=")), 10, 64); parseErr == nil {
				status.DiskFreeMiB = mb
			}
		default:
			buildxLines = append(buildxLines, trimmed)
		}
	}

	switch rdStatus {
	case "NO_DOCKER":
		status.Message = fmt.Sprintf("远端主机 %s 未安装 Docker，可前往「工作区」使用离线安装 Docker 26.1.4。", host.Name)
		return status, meta
	case "NO_PERM":
		status.Message = fmt.Sprintf("远端账号 %s 缺少访问 Docker 的权限，请将其加入 docker 组或配置无密码 sudo。", host.Username)
		return status, meta
	case "DAEMON_DOWN":
		status.Message = fmt.Sprintf("远端主机 %s 已安装 Docker CLI，但 Docker 服务未运行。", host.Name)
		return status, meta
	case "OK":
	default:
		status.Message = "远端主机未返回有效的 Docker 探测结果。"
		return status, meta
	}

	parts := strings.Split(rdVer, "|")
	if len(parts) < 4 {
		status.Message = "无法解析远端 Docker 版本与架构信息。"
		return status, meta
	}
	status.ClientVersion = strings.TrimSpace(parts[0])
	status.ServerVersion = strings.TrimSpace(parts[1])
	status.DaemonOS = strings.ToLower(strings.TrimSpace(parts[2]))
	status.DaemonArch = canonicalArch(parts[3])
	if status.DaemonOS == "linux" && status.DaemonArch != "" {
		status.SupportedPlatforms = append(status.SupportedPlatforms, "linux/"+status.DaemonArch)
	}

	inspectText := strings.Join(buildxLines, "\n")
	if status.BuildxAvailable {
		meta.buildxDriver = parseBuildxDriver(inspectText)
		meta.buildkitVersion = parseBuildxBuildKitVersion(inspectText)
		for _, p := range parseBuildxPlatforms(inspectText) {
			if !slices.Contains(status.SupportedPlatforms, p) {
				status.SupportedPlatforms = append(status.SupportedPlatforms, p)
			}
		}
	}
	meta.hasContainerdSnapshotter = parseDockerInfoHasContainerdSnapshotter(rdDriverStatus) ||
		(status.BuildxAvailable && parseBuildxHasContainerdSnapshotter(inspectText))

	caps := evaluateDockerCapabilities(dockerCapabilityInput{
		BuildxAvailable:          status.BuildxAvailable,
		BuildxVersion:            meta.buildxVersion,
		BuildxDriver:             meta.buildxDriver,
		BuildKitVersion:          meta.buildkitVersion,
		ServerVersion:            status.ServerVersion,
		HasContainerdSnapshotter: meta.hasContainerdSnapshotter,
	})
	meta.supportsOCILayout = caps.SupportsOCILayout
	meta.supportsDockerExporter = caps.SupportsDockerExporter
	meta.isolatedDriver = caps.IsolatedDriver

	if status.DaemonOS != "linux" || status.DaemonArch == "" {
		status.Message = fmt.Sprintf("远端 Docker 平台不受支持（%s/%s）。", status.DaemonOS, parts[3])
		return status, meta
	}

	status.Available = true
	sudoHint := ""
	if status.CanUseSudo {
		sudoHint = " · sudo -n"
	}
	diskHint := ""
	if status.DiskFreeMiB > 0 {
		diskHint = fmt.Sprintf(" · /tmp 可用 %d MiB", status.DiskFreeMiB)
	}
	status.Message = fmt.Sprintf("远端主机 %s Docker %s 就绪（linux/%s%s%s；支持平台：%s）",
		host.Name, status.ServerVersion, status.DaemonArch, sudoHint, diskHint, strings.Join(status.SupportedPlatforms, ", "))
	return status, meta
}

func dockerCmdPrefix(canUseSudo bool) string {
	if canUseSudo {
		return "sudo -n docker"
	}
	return "docker"
}

type remoteRunProxyPlan struct {
	EnvFileContent string   // uploaded to 0600 file in 0700 remoteDir ONLY when non-loopback + HasPassword + !CanUseSudo
	BuildArgFlags  []string // shell-ready "--build-arg ..." fragments
	Notes          []string
}

func planRemoteRunProxy(hostName string, proxy *runtimeProxyConfig, canUseSudo bool) remoteRunProxyPlan {
	var plan remoteRunProxyPlan
	if !proxy.Active() {
		return plan
	}
	if proxy.IsLoopback() {
		plan.Notes = append(plan.Notes, fmt.Sprintf("[remote:%s] 代理为工作站本机回环地址，仅用于工作站侧预拉取基础镜像；远端容器 RUN 阶段无法访问本机回环代理，已跳过注入（如需拉取依赖请配置语言镜像源或远端可达的局域网代理）", hostName))
		return plan
	}
	if proxy.HasPassword() {
		if canUseSudo {
			plan.Notes = append(plan.Notes, fmt.Sprintf("[remote:%s] 远端主机通过 sudo -n docker 执行构建，为避免代理密码写入远端 sudo 审计日志，已跳过远端 RUN 阶段代理密码注入（代理已用于基础镜像预拉取）", hostName))
			return plan
		}
		envPairs, argNames := proxy.buildArgEnvEntries("")
		var sb strings.Builder
		for _, pair := range envPairs {
			if k, v, ok := strings.Cut(pair, "="); ok {
				fmt.Fprintf(&sb, "export %s=%s\n", k, shellQuote(v))
			}
		}
		plan.EnvFileContent = sb.String()
		for _, name := range argNames {
			plan.BuildArgFlags = append(plan.BuildArgFlags, "--build-arg "+shellQuote(name))
		}
		plan.Notes = append(plan.Notes, fmt.Sprintf("[remote:%s] 已通过 0600 临时环境文件与键名 --build-arg 向远端 RUN 阶段安全注入代理（%s）", hostName, proxy.RedactedSummary()))
		return plan
	}
	// Non-loopback without password: safe to pass directly (works under both docker and sudo -n docker).
	envPairs, _ := proxy.buildArgEnvEntries("")
	for _, pair := range envPairs {
		plan.BuildArgFlags = append(plan.BuildArgFlags, "--build-arg "+shellQuote(pair))
	}
	plan.Notes = append(plan.Notes, fmt.Sprintf("[remote:%s] 已向远端构建容器 RUN 阶段注入代理参数（%s）", hostName, proxy.RedactedSummary()))
	return plan
}

func buildRemoteDockerCommand(
	spec BuildSpec,
	status EngineStatus,
	remoteMeta remoteProbeMeta,
	crossArch bool,
	dc, remoteWork, remoteCtxFile, dfRel, ref, targetPlatform, remoteExportTar string,
	remoteBaseDir string,
	pulledContexts []pulledBuildContext,
	remoteEnvFile string,
	runProxyPlan remoteRunProxyPlan,
) (cmd string, useBuildxDirect bool) {
	var b strings.Builder
	fmt.Fprintf(&b, "set -eu; mkdir -m 0700 -p %s && tar -xzf %s -C %s && cd %s && ",
		shellQuote(remoteWork), shellQuote(remoteCtxFile), shellQuote(remoteWork), shellQuote(remoteWork))

	if remoteEnvFile != "" && runProxyPlan.EnvFileContent != "" {
		fmt.Fprintf(&b, ". %s && rm -f -- %s && ", shellQuote(remoteEnvFile), shellQuote(remoteEnvFile))
	}

	useBuildxDirect = status.BuildxAvailable && remoteMeta.supportsDockerExporter && crossArch && !spec.KeepRemoteImage
	if useBuildxDirect {
		fmt.Fprintf(&b, "%s buildx build --platform %s -t %s -f %s --progress=plain",
			dc, shellQuote(targetPlatform), shellQuote(ref), shellQuote(dfRel))
	} else if status.BuildxAvailable {
		fmt.Fprintf(&b, "%s buildx build --load --platform %s -t %s -f %s --progress=plain",
			dc, shellQuote(targetPlatform), shellQuote(ref), shellQuote(dfRel))
	} else {
		fmt.Fprintf(&b, "%s build --platform %s -t %s -f %s",
			dc, shellQuote(targetPlatform), shellQuote(ref), shellQuote(dfRel))
	}

	if status.BuildxAvailable && remoteMeta.supportsOCILayout && remoteBaseDir != "" {
		for _, bc := range pulledContexts {
			ctxArg := bc.FromRef + "=oci-layout://" + path.Join(remoteBaseDir, bc.RelDir)
			fmt.Fprintf(&b, " --build-context %s", shellQuote(ctxArg))
		}
	}
	for _, flag := range runProxyPlan.BuildArgFlags {
		b.WriteByte(' ')
		b.WriteString(flag)
	}
	if spec.ProjectKind == "custom-dockerfile" && spec.DockerfileTarget != "" {
		fmt.Fprintf(&b, " --target %s", shellQuote(spec.DockerfileTarget))
	}
	if useBuildxDirect {
		fmt.Fprintf(&b, " --output %s .", shellQuote("type=docker,dest="+remoteExportTar))
	} else {
		b.WriteString(" .")
	}
	return b.String(), useBuildxDirect
}

func (s *Service) buildRemote(
	ctx context.Context,
	taskID string,
	host state.Host,
	spec BuildSpec,
	ctxTarGz, ctxSha256, outputPath string,
	runtimeOpts buildRuntimeOpts,
	logFn func(string),
	progressFn func(stage string, pct float64, msg string),
) (localBuildResult, error) {
	if canonicalOS(host.OS) == "windows" {
		return localBuildResult{}, rpc.Error("UNSUPPORTED_PLATFORM", "远端镜像构建仅支持 Linux 主机")
	}

	c, err := s.dial(ctx, host)
	if err != nil {
		return localBuildResult{}, err
	}
	defer c.Close()

	progressFn("preflight", 10, fmt.Sprintf("正在探测远端构建机 %s 的 Docker 环境", host.Name))
	status, remoteMeta, err := probeRemoteDockerDetail(ctx, c, host)
	if err != nil {
		return localBuildResult{}, err
	}
	if !status.Available {
		if strings.Contains(status.Message, "权限") {
			return localBuildResult{}, rpc.Error("DOCKER_PERMISSION_DENIED", status.Message)
		}
		return localBuildResult{}, rpc.Error("DOCKER_UNAVAILABLE", status.Message)
	}

	targetPlatform := "linux/" + spec.TargetArch
	crossArch := status.DaemonArch != spec.TargetArch
	if crossArch && (!status.BuildxAvailable || !slices.Contains(status.SupportedPlatforms, targetPlatform)) {
		return localBuildResult{}, rpc.Error("ARCH_BUILD_UNSUPPORTED",
			fmt.Sprintf("远端主机 %s（%s）不支持构建 %s（ARM64 不会回退 x64）；请改选同架构主机或启用 Buildx 跨平台支持", host.Name, status.DaemonArch, targetPlatform))
	}

	logFn(fmt.Sprintf("[remote:%s] %s", host.Name, status.Message))
	dc := dockerCmdPrefix(status.CanUseSudo)
	remoteDir := "/tmp/relaydock-img-" + taskID
	if err := remote.Run(ctx, c, "mkdir -m 0700 -p -- "+shellQuote(remoteDir), nil); err != nil {
		return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "无法在远端主机创建隔离构建目录")
	}

	ref := imageRefOf(spec)
	var imageBuilt bool
	defer func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), remoteCleanupTimeout)
		defer cancel()
		_ = remote.Run(cleanCtx, c, "rm -rf -- "+shellQuote(remoteDir), nil)
		if imageBuilt && !spec.KeepRemoteImage {
			_ = remote.Run(cleanCtx, c, fmt.Sprintf("%s image rm -f -- %s >/dev/null 2>&1 || true", dc, shellQuote(ref)), nil)
		}
	}()

	// 1. Stream context tar.gz to remote host and verify SHA-256.
	progressFn("uploading", 14, "正在上传构建上下文到远端构建机")
	remoteCtxFile := path.Join(remoteDir, "context.tar.gz")
	upCtx, upCancel := context.WithTimeout(ctx, remoteTransferTimeout)
	upBytes, upSha, err := uploadFileSFTP(upCtx, c, ctxTarGz, remoteCtxFile, func(pct float64) {
		progressFn("uploading", 14+pct*0.08, fmt.Sprintf("正在上传构建上下文（%.0f%%）", pct))
	})
	upCancel()
	if err != nil {
		return localBuildResult{}, err
	}
	if upSha != ctxSha256 {
		return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "上传构建上下文时摘要发生变化")
	}
	if err := verifyRemoteSHA256(ctx, c, remoteCtxFile, ctxSha256); err != nil {
		return localBuildResult{}, err
	}
	logFn(fmt.Sprintf("[remote:%s] 构建上下文上传并校验通过（%d 字节）", host.Name, upBytes))

	// 1.5 Pre-pull base images on workstation (with SSH dial fallback for non-loopback LAN proxies),
	//     upload to remoteDir via SFTP, verify remote SHA-256, and inject via --build-context or docker load.
	var pulled prePullResult
	var remoteBaseDir string
	if shouldPrePull(spec, runtimeOpts.Proxy) {
		if err := validatePrePullInjectionCapability(
			fmt.Sprintf("远端主机 %s ", host.Name), spec, runtimeOpts.Dockerfile, status.DaemonArch, runtimeOpts.Proxy,
			remoteMeta.capabilities(), remoteMeta.buildxVersion, remoteMeta.buildxDriver, remoteMeta.buildkitVersion,
		); err != nil {
			return localBuildResult{}, err
		}

		localPullDir, mkErr := os.MkdirTemp(s.workRoot, "remote-base-*")
		if mkErr != nil {
			return localBuildResult{}, mkErr
		}
		defer os.RemoveAll(localPullDir)

		preferOCILayout := status.BuildxAvailable && remoteMeta.supportsOCILayout
		pullOpts := ociPullOptions{
			Spec:            spec,
			Dockerfile:      runtimeOpts.Dockerfile,
			DaemonArch:      status.DaemonArch,
			Proxy:           runtimeOpts.Proxy,
			WorkDir:         filepath.Join(localPullDir, "images"),
			PreferOCILayout: preferOCILayout,
			TLSConfig:       runtimeOpts.TLSConfig,
			Redact:          runtimeOpts.Redact,
			LogFn:           logFn,
			ProgressFn:      progressFn,
			ProgressStart:   23,
			ProgressEnd:     30,
		}
		pulled, err = prePullBaseImages(ctx, pullOpts)
		if err != nil && errors.Is(err, errProxyDialFailed) && runtimeOpts.Proxy.Active() && !runtimeOpts.Proxy.IsLoopback() {
			logFn(fmt.Sprintf("[remote:%s] 工作站直连代理失败，尝试经当前已验证 SSH 链路拨号代理预拉取基础镜像", host.Name))
			_ = os.RemoveAll(pullOpts.WorkDir)
			pullOpts.DialContext = c.DialContext
			pulled, err = prePullBaseImages(ctx, pullOpts)
		}
		if err != nil {
			return localBuildResult{}, err
		}

		if preferOCILayout && len(pulled.Contexts) > 0 {
			localBaseTar := filepath.Join(localPullDir, "base-oci.tar")
			_, baseSha, packErr := packOCILayoutsTar(ctx, pulled.Contexts, localBaseTar)
			if packErr != nil {
				return localBuildResult{}, packErr
			}
			remoteBaseTar := path.Join(remoteDir, "base-oci.tar")
			progressFn("pulling", 31, "正在上传预拉取的基础镜像到远端构建机")
			baseUpCtx, baseUpCancel := context.WithTimeout(ctx, remoteTransferTimeout)
			baseBytes, baseUpSha, upErr := uploadFileSFTP(baseUpCtx, c, localBaseTar, remoteBaseTar, func(pct float64) {
				progressFn("pulling", 31+pct*0.03, fmt.Sprintf("正在上传基础镜像（%.0f%%）", pct))
			})
			baseUpCancel()
			if upErr != nil {
				return localBuildResult{}, upErr
			}
			if baseUpSha != baseSha {
				return localBuildResult{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "上传基础镜像归档时摘要发生变化")
			}
			if err := verifyRemoteSHA256(ctx, c, remoteBaseTar, baseSha); err != nil {
				return localBuildResult{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "远端基础镜像归档 SHA-256 校验失败")
			}
			remoteBaseDir = path.Join(remoteDir, "base-oci")
			extractCmd := fmt.Sprintf("mkdir -m 0700 -p -- %s && tar -xf %s -C %s && rm -f -- %s",
				shellQuote(remoteBaseDir), shellQuote(remoteBaseTar), shellQuote(remoteBaseDir), shellQuote(remoteBaseTar))
			if err := remote.Run(ctx, c, extractCmd, nil); err != nil {
				return localBuildResult{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "无法在远端主机解压预拉取的基础镜像")
			}
			driverName := remoteMeta.buildxDriver
			if driverName == "" {
				driverName = "docker"
			}
			logFn(fmt.Sprintf("[remote:%s] 基础镜像 OCI 布局上传并校验通过（%d 字节，Buildx 驱动：%s，将通过 --build-context 注入）", host.Name, baseBytes, driverName))
		} else if pulled.LoadTarPath != "" {
			if remoteMeta.isolatedDriver {
				return localBuildResult{}, isolatedDriverOCILayoutError(
					fmt.Sprintf("远端主机 %s ", host.Name), remoteMeta.buildxDriver, remoteMeta.buildxVersion, remoteMeta.buildkitVersion,
				)
			}
			remoteBaseTar := path.Join(remoteDir, "base-load.tar")
			progressFn("pulling", 31, "正在上传预拉取的基础镜像到远端构建机")
			baseUpCtx, baseUpCancel := context.WithTimeout(ctx, remoteTransferTimeout)
			baseBytes, baseUpSha, upErr := uploadFileSFTP(baseUpCtx, c, pulled.LoadTarPath, remoteBaseTar, func(pct float64) {
				progressFn("pulling", 31+pct*0.02, fmt.Sprintf("正在上传基础镜像（%.0f%%）", pct))
			})
			baseUpCancel()
			if upErr != nil {
				return localBuildResult{}, upErr
			}
			if baseUpSha != pulled.LoadTarSha256 {
				return localBuildResult{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "上传基础镜像归档时摘要发生变化")
			}
			if err := verifyRemoteSHA256(ctx, c, remoteBaseTar, pulled.LoadTarSha256); err != nil {
				return localBuildResult{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "远端基础镜像归档 SHA-256 校验失败")
			}
			progressFn("pulling", 33, "正在远端执行 docker load 注入基础镜像")
			reason := dockerLoadFallbackReason(status, remoteMeta.buildxVersion, remoteMeta.buildkitVersion, remoteMeta.hasContainerdSnapshotter)
			logFn(fmt.Sprintf("[remote:%s] %s；基础镜像上传并校验通过（%d 字节），正在执行 docker load 注入", host.Name, reason, baseBytes))
			loadCmd := fmt.Sprintf("%s load -i %s && rm -f -- %s", dc, shellQuote(remoteBaseTar), shellQuote(remoteBaseTar))
			if err := remote.Run(ctx, c, loadCmd, func(line string) {
				if clean := safeLineWithRedact(line, 2000, runtimeOpts.Redact); clean != "" {
					logFn(clean)
				}
			}); err != nil {
				return localBuildResult{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "远端 docker load 注入预拉取基础镜像失败")
			}
		}
	}

	// 2. Plan remote RUN proxy injection (writing 0600 env file via SFTP when non-sudo with password).
	runProxyPlan := planRemoteRunProxy(host.Name, runtimeOpts.Proxy, status.CanUseSudo)
	for _, note := range runProxyPlan.Notes {
		logFn(note)
	}
	remoteEnvFile := ""
	if runProxyPlan.EnvFileContent != "" {
		remoteEnvFile = path.Join(remoteDir, "proxy.env")
		if err := uploadBytesSFTP(ctx, c, []byte(runProxyPlan.EnvFileContent), remoteEnvFile, 0600); err != nil {
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "无法向远端安全写入临时代理环境文件")
		}
		defer func() {
			cleanCtx, cancel := context.WithTimeout(context.Background(), remoteCleanupTimeout)
			defer cancel()
			_ = remote.Run(cleanCtx, c, "rm -f -- "+shellQuote(remoteEnvFile), nil)
		}()
	}

	// 3. Extract context and run docker build on remote host.
	progressFn("building", 35, fmt.Sprintf("正在远端主机构建镜像 %s（%s）", ref, targetPlatform))
	remoteWork := path.Join(remoteDir, "ctx")
	dfRel := "Dockerfile"
	if spec.ProjectKind == "custom-dockerfile" && spec.DockerfilePath != "" {
		dfRel = spec.DockerfilePath
	}

	buildCtx, buildCancel := context.WithTimeout(ctx, remoteBuildTimeout)
	defer buildCancel()

	remoteExportTar := path.Join(remoteDir, "image.tar")
	buildCmd, useBuildxDirect := buildRemoteDockerCommand(
		spec, status, remoteMeta, crossArch, dc, remoteWork, remoteCtxFile, dfRel, ref, targetPlatform, remoteExportTar,
		remoteBaseDir, pulled.Contexts, remoteEnvFile, runProxyPlan,
	)

	err = remote.Run(buildCtx, c, buildCmd, func(line string) {
		if clean := safeLineWithRedact(line, 2000, runtimeOpts.Redact); clean != "" {
			logFn(clean)
		}
	})
	if err != nil {
		if ctx.Err() != nil {
			return localBuildResult{}, ctx.Err()
		}
		return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "远端 Docker 构建失败，请查看构建日志")
	}

	if !useBuildxDirect {
		imageBuilt = true
		progressFn("verifying", 65, "正在远端核验镜像架构")
		inspectedOS, inspectedArch, inspectedID, inspErr := inspectRemoteDockerImage(ctx, c, dc, ref)
		if inspErr != nil {
			return localBuildResult{}, inspErr
		}
		if inspectedOS != "linux" || inspectedArch != spec.TargetArch {
			return localBuildResult{}, rpc.Error("ARCH_MISMATCH",
				fmt.Sprintf("远端构建产物架构为 %s/%s，与目标 linux/%s 不符", inspectedOS, inspectedArch, spec.TargetArch))
		}
		logFn(fmt.Sprintf("[remote:%s] 远端架构校验通过：%s/%s (%s)", host.Name, inspectedOS, inspectedArch, inspectedID))

		progressFn("exporting", 72, "正在远端执行 docker save 导出镜像包")
		saveCmd := fmt.Sprintf("%s save -o %s -- %s", dc, shellQuote(remoteExportTar), shellQuote(ref))
		if err := remote.Run(buildCtx, c, saveCmd, func(line string) {
			if clean := safeLineWithRedact(line, 1000, runtimeOpts.Redact); clean != "" {
				logFn(clean)
			}
		}); err != nil {
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "远端 docker save 导出失败")
		}
	}

	// Compress on remote if tar.gz requested to drastically reduce download transfer time.
	remoteDownloadFile := remoteExportTar
	if spec.ArchiveFormat == "tar.gz" {
		progressFn("exporting", 78, "正在远端压缩镜像包 (.tar.gz)")
		gzFile := path.Join(remoteDir, "image.tar.gz")
		if err := remote.Run(buildCtx, c, fmt.Sprintf("gzip -1 -c %s > %s", shellQuote(remoteExportTar), shellQuote(gzFile)), nil); err == nil {
			remoteDownloadFile = gzFile
		} else {
			logFn("[remote] 远端 gzip 不可用，将在本机完成流式压缩。")
		}
	}

	remoteSha, remoteSize, err := remoteFileDigestAndSize(ctx, c, remoteDownloadFile)
	if err != nil {
		return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "无法计算远端导出镜像包的校验和")
	}

	// 3. Stream download to private local temp dir, verify SHA-256 and archive arch, then finalize atomically.
	progressFn("downloading", 82, "正在从远端拉回镜像包")
	localTmpDir, err := os.MkdirTemp(s.workRoot, "remote-pull-*")
	if err != nil {
		return localBuildResult{}, err
	}
	defer os.RemoveAll(localTmpDir)
	localDownloaded := filepath.Join(localTmpDir, path.Base(remoteDownloadFile))

	dlCtx, dlCancel := context.WithTimeout(ctx, remoteTransferTimeout)
	_, dlSha, err := downloadFileSFTP(dlCtx, c, remoteDownloadFile, localDownloaded, remoteSize, func(pct float64) {
		progressFn("downloading", 82+pct*0.12, fmt.Sprintf("正在拉回镜像包（%.0f%%）", pct))
	})
	dlCancel()
	if err != nil {
		return localBuildResult{}, err
	}
	if dlSha != remoteSha {
		return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "拉回的镜像包 SHA-256 与远端不一致，已丢弃")
	}

	progressFn("verifying", 95, "正在本机复核镜像包完整性与架构")
	meta, err := inspectDockerArchive(localDownloaded)
	if err != nil {
		return localBuildResult{}, err
	}
	if meta.OS != "linux" || meta.Architecture != spec.TargetArch {
		return localBuildResult{}, rpc.Error("ARCH_MISMATCH",
			fmt.Sprintf("拉回的镜像包架构为 %s/%s，与目标 linux/%s 不符", meta.OS, meta.Architecture, spec.TargetArch))
	}

	var outBytes int64
	var outSha string
	if spec.ArchiveFormat == "tar.gz" && strings.HasSuffix(remoteDownloadFile, ".tar") {
		outBytes, outSha, err = finalizeExportArchive(ctx, localDownloaded, outputPath, "tar.gz")
	} else {
		outBytes, outSha, err = copyFileAtomic(ctx, localDownloaded, outputPath)
	}
	if err != nil {
		return localBuildResult{}, err
	}

	if spec.KeepRemoteImage {
		logFn(fmt.Sprintf("[remote:%s] 已按设置保留远端镜像 %s", host.Name, ref))
	}
	logFn(fmt.Sprintf("[remote:%s] 镜像包拉回并落盘成功（%d 字节，SHA-256: %s）", host.Name, outBytes, outSha))
	return localBuildResult{
		OutputBytes:  outBytes,
		OutputSha256: outSha,
		ImageID:      meta.ImageID,
	}, nil
}

func inspectRemoteDockerImage(ctx context.Context, c *ssh.Client, dc, ref string) (imgOS, imgArch, imgID string, err error) {
	cmd := fmt.Sprintf("%s image inspect --format '{{.Id}}|{{.Os}}|{{.Architecture}}' -- %s", dc, shellQuote(ref))
	var outLine string
	runErr := remote.Run(ctx, c, cmd, func(line string) {
		if outLine == "" && strings.Contains(line, "|") {
			outLine = strings.TrimSpace(line)
		}
	})
	if runErr != nil || outLine == "" {
		return "", "", "", rpc.Error("IMAGE_VERIFY_FAILED", "无法复查远端 Docker 镜像元数据")
	}
	parts := strings.Split(outLine, "|")
	if len(parts) < 3 {
		return "", "", "", rpc.Error("IMAGE_VERIFY_FAILED", "远端 Docker 镜像元数据格式异常")
	}
	return strings.ToLower(strings.TrimSpace(parts[1])), canonicalArch(parts[2]), strings.TrimSpace(parts[0]), nil
}

func verifyRemoteSHA256(ctx context.Context, c *ssh.Client, remoteFile, expectedHex string) error {
	actual, _, err := remoteFileDigestAndSize(ctx, c, remoteFile)
	if err != nil {
		return rpc.Error("IMAGE_BUILD_FAILED", "无法校验远端上传文件摘要")
	}
	if !strings.EqualFold(actual, expectedHex) {
		return rpc.Error("IMAGE_BUILD_FAILED", "远端文件 SHA-256 校验不匹配")
	}
	return nil
}

func remoteFileDigestAndSize(ctx context.Context, c *ssh.Client, remoteFile string) (digest string, size int64, err error) {
	cmd := fmt.Sprintf("sha256sum -- %s | awk '{print $1}'; wc -c < %s", shellQuote(remoteFile), shellQuote(remoteFile))
	var lines []string
	if runErr := remote.Run(ctx, c, cmd, func(line string) {
		if s := strings.TrimSpace(line); s != "" {
			lines = append(lines, s)
		}
	}); runErr != nil {
		return "", 0, runErr
	}
	if len(lines) < 2 || len(lines[0]) != 64 {
		return "", 0, fmt.Errorf("unexpected remote digest output")
	}
	sz, parseErr := strconv.ParseInt(strings.TrimSpace(lines[1]), 10, 64)
	if parseErr != nil {
		return "", 0, parseErr
	}
	return strings.ToLower(lines[0]), sz, nil
}

func uploadFileSFTP(ctx context.Context, c *ssh.Client, localPath, remotePath string, onProgress func(pct float64)) (int64, string, error) {
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer stop()
	client, err := sftp.NewClient(c)
	if err != nil {
		return 0, "", rpc.Error("SFTP_UNAVAILABLE", "远端主机不支持 SFTP，无法传输镜像或上下文")
	}
	defer client.Close()

	src, err := os.Open(localPath)
	if err != nil {
		return 0, "", err
	}
	defer src.Close()
	info, err := src.Stat()
	if err != nil {
		return 0, "", err
	}
	total := info.Size()

	dst, err := client.OpenFile(remotePath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC)
	if err != nil {
		return 0, "", err
	}
	defer dst.Close()

	hasher := sha256.New()
	buf := make([]byte, 64*1024)
	var sent int64
	lastTick := time.Now()
	for {
		if err := ctx.Err(); err != nil {
			return sent, "", err
		}
		n, rErr := src.Read(buf)
		if n > 0 {
			if _, wErr := dst.Write(buf[:n]); wErr != nil {
				return sent, "", wErr
			}
			_, _ = hasher.Write(buf[:n])
			sent += int64(n)
			if onProgress != nil && total > 0 && time.Since(lastTick) >= 250*time.Millisecond {
				lastTick = time.Now()
				onProgress(float64(sent) * 100 / float64(total))
			}
		}
		if rErr != nil {
			if rErr == io.EOF {
				break
			}
			return sent, "", rErr
		}
	}
	if err := dst.Close(); err != nil {
		return sent, "", err
	}
	if onProgress != nil {
		onProgress(100)
	}
	return sent, hex.EncodeToString(hasher.Sum(nil)), nil
}

func downloadFileSFTP(ctx context.Context, c *ssh.Client, remotePath, localPath string, expectedSize int64, onProgress func(pct float64)) (int64, string, error) {
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer stop()
	client, err := sftp.NewClient(c)
	if err != nil {
		return 0, "", rpc.Error("SFTP_UNAVAILABLE", "远端主机不支持 SFTP，无法拉回镜像包")
	}
	defer client.Close()

	src, err := client.Open(remotePath)
	if err != nil {
		return 0, "", err
	}
	defer src.Close()

	dst, err := os.OpenFile(localPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return 0, "", err
	}
	defer dst.Close()

	hasher := sha256.New()
	buf := make([]byte, 64*1024)
	var got int64
	lastTick := time.Now()
	for {
		if err := ctx.Err(); err != nil {
			return got, "", err
		}
		n, rErr := src.Read(buf)
		if n > 0 {
			if _, wErr := dst.Write(buf[:n]); wErr != nil {
				return got, "", wErr
			}
			_, _ = hasher.Write(buf[:n])
			got += int64(n)
			if onProgress != nil && expectedSize > 0 && time.Since(lastTick) >= 250*time.Millisecond {
				lastTick = time.Now()
				onProgress(float64(got) * 100 / float64(expectedSize))
			}
		}
		if rErr != nil {
			if rErr == io.EOF {
				break
			}
			return got, "", rErr
		}
	}
	if err := dst.Sync(); err != nil {
		return got, "", err
	}
	if err := dst.Close(); err != nil {
		return got, "", err
	}
	if onProgress != nil {
		onProgress(100)
	}
	return got, hex.EncodeToString(hasher.Sum(nil)), nil
}

func uploadBytesSFTP(ctx context.Context, c *ssh.Client, data []byte, remotePath string, perm os.FileMode) error {
	stop := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer stop()
	client, err := sftp.NewClient(c)
	if err != nil {
		return rpc.Error("SFTP_UNAVAILABLE", "远端主机不支持 SFTP，无法写入临时环境文件")
	}
	defer client.Close()

	dst, err := client.OpenFile(remotePath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC)
	if err != nil {
		return err
	}
	if err := client.Chmod(remotePath, perm); err != nil {
		_ = dst.Close()
		_ = client.Remove(remotePath)
		return err
	}
	if _, err := dst.Write(data); err != nil {
		_ = dst.Close()
		_ = client.Remove(remotePath)
		return err
	}
	if err := dst.Close(); err != nil {
		_ = client.Remove(remotePath)
		return err
	}
	return nil
}
