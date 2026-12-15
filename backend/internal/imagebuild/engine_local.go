package imagebuild

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	localProbeTimeout = 15 * time.Second
	localBuildTimeout = 30 * time.Minute
)

type localBuildResult struct {
	OutputBytes  int64
	OutputSha256 string
	ImageID      string
}

type buildRuntimeOpts struct {
	Proxy      *runtimeProxyConfig
	Dockerfile string
	Redact     func(string) string
	TLSConfig  *tls.Config
}

type localProbeMeta struct {
	buildxVersion            string
	buildxDriver             string
	buildkitVersion          string
	hasContainerdSnapshotter bool
	supportsOCILayout        bool
	supportsDockerExporter   bool
	isolatedDriver           bool
}

func (m localProbeMeta) capabilities() dockerCapabilities {
	return dockerCapabilities{
		SupportsOCILayout:      m.supportsOCILayout,
		SupportsDockerExporter: m.supportsDockerExporter,
		IsolatedDriver:         m.isolatedDriver,
	}
}

type localEngine interface {
	Probe(ctx context.Context) EngineStatus
	BuildAndExport(ctx context.Context, spec BuildSpec, ctxTarGz, outputPath string, runtimeOpts buildRuntimeOpts, logFn func(string), progressFn func(stage string, pct float64, msg string)) (localBuildResult, error)
}

type cliLocalEngine struct {
	workRoot string
}

func findLocalDocker() (string, error) {
	if bin, err := exec.LookPath("docker"); err == nil {
		return bin, nil
	}
	if runtime.GOOS == "windows" {
		for _, candidate := range []string{
			`C:\Program Files\Docker\Docker\resources\bin\docker.exe`,
			`C:\ProgramData\DockerDesktop\version-bin\docker.exe`,
		} {
			if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
				return candidate, nil
			}
		}
	}
	return "", errors.New("docker not found")
}

func (e *cliLocalEngine) Probe(ctx context.Context) EngineStatus {
	status, _ := e.probeLocalDetail(ctx)
	return status
}

func (e *cliLocalEngine) probeLocalDetail(ctx context.Context) (EngineStatus, localProbeMeta) {
	status := EngineStatus{
		Mode:               "local",
		SupportedPlatforms: []string{},
	}
	var meta localProbeMeta
	bin, err := findLocalDocker()
	if err != nil {
		status.Message = "未检测到工作站本机 Docker CLI，请安装并启动 Docker Desktop，或切换为「远端 SSH Docker 主机」构建。"
		return status, meta
	}

	probeCtx, cancel := context.WithTimeout(ctx, localProbeTimeout)
	defer cancel()

	out, err := exec.CommandContext(probeCtx, bin, "version", "--format", "{{json .}}").CombinedOutput()
	if err != nil {
		msg := strings.ToLower(string(out))
		if strings.Contains(msg, "permission denied") {
			status.Message = "本机 Docker 权限不足，请将当前用户加入 docker 用户组或切换为远端 SSH Docker 主机。"
		} else {
			status.Message = "已找到 Docker CLI，但本机 Docker 守护进程未启动或不可连接，请先启动 Docker Desktop / dockerd，或改用远端构建机。"
		}
		return status, meta
	}

	var parsed struct {
		Client struct {
			Version string `json:"Version"`
		} `json:"Client"`
		Server struct {
			Version string `json:"Version"`
			Os      string `json:"Os"`
			Arch    string `json:"Arch"`
		} `json:"Server"`
	}
	if err := json.Unmarshal(bytes.TrimSpace(out), &parsed); err != nil || parsed.Server.Version == "" {
		status.Message = "无法解析本机 Docker 服务状态，请检查 Docker 守护进程是否正常运行。"
		return status, meta
	}

	status.ClientVersion = parsed.Client.Version
	status.ServerVersion = parsed.Server.Version
	status.DaemonOS = strings.ToLower(strings.TrimSpace(parsed.Server.Os))
	status.DaemonArch = canonicalArch(parsed.Server.Arch)
	if status.DaemonOS == "linux" && status.DaemonArch != "" {
		status.SupportedPlatforms = append(status.SupportedPlatforms, "linux/"+status.DaemonArch)
	}

	// Probe storage driver status, buildx version, driver, BuildKit version, and multi-platform capabilities.
	var driverStatusJSON, buildxVer, inspectStr string
	if infoOut, infoErr := exec.CommandContext(probeCtx, bin, "info", "--format", "{{json .DriverStatus}}").Output(); infoErr == nil {
		driverStatusJSON = strings.TrimSpace(string(infoOut))
	}
	if bxOut, bxErr := exec.CommandContext(probeCtx, bin, "buildx", "version").Output(); bxErr == nil {
		status.BuildxAvailable = true
		buildxVer = strings.TrimSpace(string(bxOut))
		if inspectOut, inspErr := exec.CommandContext(probeCtx, bin, "buildx", "inspect").Output(); inspErr == nil {
			inspectStr = string(inspectOut)
			for _, p := range parseBuildxPlatforms(inspectStr) {
				if !slices.Contains(status.SupportedPlatforms, p) {
					status.SupportedPlatforms = append(status.SupportedPlatforms, p)
				}
			}
		}
	}
	meta = populateLocalProbeMeta(status, buildxVer, inspectStr, driverStatusJSON)

	if status.DaemonOS != "linux" {
		status.Available = false
		status.Message = fmt.Sprintf("检测到本机 Docker %s 当前处于 %s 容器模式，请切换为 Linux 容器模式或使用远端 Linux Docker 主机。", status.ServerVersion, status.DaemonOS)
		return status, meta
	}

	status.Available = true
	status.Message = fmt.Sprintf("本机 Docker %s 就绪（Daemon linux/%s；支持平台：%s）",
		status.ServerVersion, status.DaemonArch, strings.Join(status.SupportedPlatforms, ", "))
	return status, meta
}

func populateLocalProbeMeta(status EngineStatus, buildxVersion, inspectText, driverStatusJSON string) localProbeMeta {
	meta := localProbeMeta{
		buildxVersion: strings.TrimSpace(buildxVersion),
	}
	if status.BuildxAvailable {
		meta.buildxDriver = parseBuildxDriver(inspectText)
		meta.buildkitVersion = parseBuildxBuildKitVersion(inspectText)
	}
	meta.hasContainerdSnapshotter = parseDockerInfoHasContainerdSnapshotter(driverStatusJSON) ||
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
	return meta
}

func parseBuildxPlatforms(text string) []string {
	var out []string
	scanner := bufio.NewScanner(strings.NewReader(text))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if !strings.HasPrefix(line, "Platforms:") {
			continue
		}
		rest := strings.TrimSpace(strings.TrimPrefix(line, "Platforms:"))
		for _, item := range strings.Split(rest, ",") {
			p := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(item), "*"))
			switch p {
			case "linux/amd64", "linux/arm64":
				if !slices.Contains(out, p) {
					out = append(out, p)
				}
			case "linux/arm64/v8":
				if !slices.Contains(out, "linux/arm64") {
					out = append(out, "linux/arm64")
				}
			}
		}
	}
	return out
}

func toSlashPathClean(p string) string {
	s := strings.ReplaceAll(strings.TrimSpace(p), `\`, "/")
	for strings.HasSuffix(s, "/") && len(s) > 1 {
		s = strings.TrimSuffix(s, "/")
	}
	return s
}

// formatLocalOCILayoutContextPath builds the `oci-layout://...` value for
// `docker buildx build --build-context`. When workDir is provided (and set as
// cmd.Dir), a slash-normalized relative path (e.g. `oci-layout://base-images/oci-0`)
// is emitted so Windows drive letters (`C:\...`) never trigger Buildx < 0.31's
// `strings.Cut(localPath, ":")` colon-splitting bug or backslash issues.
func formatLocalOCILayoutContextPath(workDir string, bc pulledBuildContext) string {
	layoutSlash := toSlashPathClean(bc.OCILayoutDir)
	workSlash := toSlashPathClean(workDir)
	if workSlash != "" && layoutSlash != "" {
		prefix := workSlash + "/"
		if workSlash == "/" {
			prefix = "/"
		}
		if strings.HasPrefix(layoutSlash, prefix) {
			rel := strings.TrimPrefix(layoutSlash, prefix)
			if rel != "" && !strings.HasPrefix(rel, "/") && !strings.ContainsAny(rel, ":@") {
				return "oci-layout://" + rel
			}
		}
	}
	return "oci-layout://" + layoutSlash
}

func buildLocalDockerArgsAndEnv(
	spec BuildSpec,
	targetPlatform, ref, dfAbs, ctxDir, rawTar, workDir string,
	status EngineStatus,
	meta localProbeMeta,
	pulled prePullResult,
	proxy *runtimeProxyConfig,
	hostOS string,
) (args []string, extraEnv []string, notes []string, useBuildxDirect bool) {
	useBuildxDirect = status.BuildxAvailable && meta.supportsDockerExporter
	if useBuildxDirect {
		args = []string{
			"buildx", "build",
			"--platform", targetPlatform,
			"-t", ref,
			"-f", dfAbs,
			"--progress=plain",
			"--output", "type=docker,dest=" + rawTar,
		}
	} else if status.BuildxAvailable {
		args = []string{
			"buildx", "build",
			"--load",
			"--platform", targetPlatform,
			"-t", ref,
			"-f", dfAbs,
			"--progress=plain",
		}
		notes = append(notes, "[local] 当前 Buildx docker 驱动未启用 containerd 镜像存储，将改用 --load 构建并通过 docker save 导出镜像包")
	} else {
		args = []string{"build", "--platform", targetPlatform, "-t", ref, "-f", dfAbs}
	}
	if status.BuildxAvailable && meta.supportsOCILayout {
		for _, bc := range pulled.Contexts {
			args = append(args, "--build-context", bc.FromRef+"="+formatLocalOCILayoutContextPath(workDir, bc))
		}
	}
	if spec.ProjectKind == "custom-dockerfile" && spec.DockerfileTarget != "" {
		args = append(args, "--target", spec.DockerfileTarget)
	}

	if proxy.Active() {
		rewriteHost := ""
		if proxy.IsLoopback() {
			if hostOS == "windows" || hostOS == "darwin" {
				rewriteHost = "host.docker.internal"
				notes = append(notes, "[local] 检测到本机回环代理，构建容器 RUN 阶段将自动映射为 host.docker.internal")
			} else {
				// Linux: use --network=host when classic docker build or buildx docker driver;
				// avoid --network=host on docker-container / remote drivers where it is disallowed by default.
				if !status.BuildxAvailable || meta.buildxDriver == "" || meta.buildxDriver == "docker" {
					args = append(args, "--network=host")
					notes = append(notes, "[local] 检测到本机回环代理，构建容器 RUN 阶段将启用 --network=host 访问本机代理")
				} else {
					rewriteHost = "host.docker.internal"
					args = append(args, "--add-host=host.docker.internal:host-gateway")
					notes = append(notes, fmt.Sprintf("[local] 检测到本机回环代理与 %s Buildx 驱动，已跳过 --network=host 并改用 host.docker.internal 映射（若代理仅监听 127.0.0.1，请允许局域网访问或改用 docker 驱动）", meta.buildxDriver))
				}
			}
		}
		envPairs, argNames := proxy.buildArgEnvEntries(rewriteHost)
		extraEnv = envPairs
		// Pass key-only --build-arg KEY so proxy URLs and passwords never appear in process argv.
		for _, name := range argNames {
			args = append(args, "--build-arg", name)
		}
	}

	args = append(args, ctxDir)
	return args, extraEnv, notes, useBuildxDirect
}

func mergeProcessEnv(base, overrides []string) []string {
	if len(overrides) == 0 {
		return nil
	}
	overrideKeys := make(map[string]bool, len(overrides))
	for _, entry := range overrides {
		if k, _, ok := strings.Cut(entry, "="); ok {
			overrideKeys[strings.ToUpper(k)] = true
		}
	}
	merged := make([]string, 0, len(base)+len(overrides))
	for _, entry := range base {
		if k, _, ok := strings.Cut(entry, "="); ok && overrideKeys[strings.ToUpper(k)] {
			continue
		}
		merged = append(merged, entry)
	}
	merged = append(merged, overrides...)
	return merged
}

func (e *cliLocalEngine) BuildAndExport(
	ctx context.Context,
	spec BuildSpec,
	ctxTarGz, outputPath string,
	runtimeOpts buildRuntimeOpts,
	logFn func(string),
	progressFn func(stage string, pct float64, msg string),
) (localBuildResult, error) {
	status, meta := e.probeLocalDetail(ctx)
	if !status.Available {
		return localBuildResult{}, rpc.Error("DOCKER_UNAVAILABLE", status.Message)
	}
	targetPlatform := "linux/" + spec.TargetArch
	crossArch := status.DaemonArch != spec.TargetArch
	if crossArch && (!status.BuildxAvailable || !slices.Contains(status.SupportedPlatforms, targetPlatform)) {
		return localBuildResult{}, rpc.Error("ARCH_BUILD_UNSUPPORTED",
			fmt.Sprintf("本机 Docker（%s）不支持跨架构构建 %s（ARM64 不会回退 x64）；请启用 Buildx/QEMU 或改选同架构远端构建主机", status.DaemonArch, targetPlatform))
	}

	bin, err := findLocalDocker()
	if err != nil {
		return localBuildResult{}, rpc.Error("DOCKER_UNAVAILABLE", "未找到本机 Docker 可执行文件")
	}

	buildCtx, cancel := context.WithTimeout(ctx, localBuildTimeout)
	defer cancel()

	tmpDir, err := os.MkdirTemp(e.workRoot, "local-build-*")
	if err != nil {
		return localBuildResult{}, err
	}
	if absTmp, absErr := filepath.Abs(tmpDir); absErr == nil {
		tmpDir = absTmp
	}
	defer os.RemoveAll(tmpDir)

	ctxDir := filepath.Join(tmpDir, "ctx")
	if err := extractTarGzToDir(buildCtx, ctxTarGz, ctxDir); err != nil {
		return localBuildResult{}, err
	}

	dfRel := "Dockerfile"
	if spec.ProjectKind == "custom-dockerfile" && spec.DockerfilePath != "" {
		dfRel = spec.DockerfilePath
	}
	dfAbs := filepath.Join(ctxDir, filepath.FromSlash(dfRel))
	ref := imageRefOf(spec)
	rawTar := filepath.Join(tmpDir, "image.tar")

	// Pre-pull base images via Go OCI v2 client when proxy or custom-dockerfile mirror is active.
	var pulled prePullResult
	if shouldPrePull(spec, runtimeOpts.Proxy) {
		dfContent := runtimeOpts.Dockerfile
		if diskBytes, readErr := os.ReadFile(dfAbs); readErr == nil && len(diskBytes) > 0 {
			dfContent = string(diskBytes)
		}
		if err := validatePrePullInjectionCapability(
			"本机 ", spec, dfContent, status.DaemonArch, runtimeOpts.Proxy,
			meta.capabilities(), meta.buildxVersion, meta.buildxDriver, meta.buildkitVersion,
		); err != nil {
			return localBuildResult{}, err
		}
		preferOCILayout := status.BuildxAvailable && meta.supportsOCILayout
		pulled, err = prePullBaseImages(buildCtx, ociPullOptions{
			Spec:            spec,
			Dockerfile:      dfContent,
			DaemonArch:      status.DaemonArch,
			Proxy:           runtimeOpts.Proxy,
			WorkDir:         filepath.Join(tmpDir, "base-images"),
			PreferOCILayout: preferOCILayout,
			TLSConfig:       runtimeOpts.TLSConfig,
			Redact:          runtimeOpts.Redact,
			LogFn:           logFn,
			ProgressFn:      progressFn,
			ProgressStart:   14,
			ProgressEnd:     23,
		})
		if err != nil {
			return localBuildResult{}, err
		}
		if preferOCILayout && len(pulled.Contexts) > 0 {
			driverName := meta.buildxDriver
			if driverName == "" {
				driverName = "docker"
			}
			logFn(fmt.Sprintf("[local] 已准备 %d 个基础镜像 OCI 布局（Buildx 驱动：%s，将通过 --build-context oci-layout:// 注入）", len(pulled.Contexts), driverName))
		} else if !preferOCILayout && pulled.LoadTarPath != "" {
			if meta.isolatedDriver {
				return localBuildResult{}, isolatedDriverOCILayoutError("本机 ", meta.buildxDriver, meta.buildxVersion, meta.buildkitVersion)
			}
			progressFn("pulling", 24, "正在向本机 Docker 注入预拉取的基础镜像")
			reason := dockerLoadFallbackReason(status, meta.buildxVersion, meta.buildkitVersion, meta.hasContainerdSnapshotter)
			logFn(fmt.Sprintf("[local] %s，将通过 docker load 注入预拉取的基础镜像", reason))
			if loadErr := runLocalCommandStream(buildCtx, bin, []string{"load", "-i", pulled.LoadTarPath}, nil, "", runtimeOpts.Redact, logFn); loadErr != nil {
				if ctx.Err() != nil {
					return localBuildResult{}, ctx.Err()
				}
				return localBuildResult{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "本机 docker load 导入预拉取基础镜像失败，请查看构建日志")
			}
		}
	}

	progressFn("building", 25, fmt.Sprintf("正在通过本机 Docker 构建 %s（%s）", ref, targetPlatform))
	logFn(fmt.Sprintf("[local] 开始构建镜像 %s，目标平台 %s", ref, targetPlatform))

	var localImageBuilt bool
	defer func() {
		if localImageBuilt {
			cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cleanCancel()
			_ = exec.CommandContext(cleanCtx, bin, "image", "rm", "-f", ref).Run()
		}
	}()

	args, extraEnv, notes, useBuildxDirect := buildLocalDockerArgsAndEnv(spec, targetPlatform, ref, dfAbs, ctxDir, rawTar, tmpDir, status, meta, pulled, runtimeOpts.Proxy, runtime.GOOS)
	for _, note := range notes {
		logFn(note)
	}

	if useBuildxDirect {
		if err := runLocalCommandStream(buildCtx, bin, args, extraEnv, tmpDir, runtimeOpts.Redact, logFn); err != nil {
			if ctx.Err() != nil {
				return localBuildResult{}, ctx.Err()
			}
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "本机 Docker Buildx 构建失败，请查看构建日志")
		}
	} else {
		// Load into local daemon then export via docker save (used when buildx is absent
		// or when Buildx docker driver uses classic graphdriver without containerd store).
		if err := runLocalCommandStream(buildCtx, bin, args, extraEnv, tmpDir, runtimeOpts.Redact, logFn); err != nil {
			if ctx.Err() != nil {
				return localBuildResult{}, ctx.Err()
			}
			if status.BuildxAvailable {
				return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "本机 Docker Buildx 构建失败，请查看构建日志")
			}
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "本机 Docker 构建失败，请查看构建日志")
		}
		localImageBuilt = true
		progressFn("exporting", 70, "正在执行 docker save 导出镜像包")
		logFn("[local] 正在导出镜像归档...")
		if err := runLocalCommandStream(buildCtx, bin, []string{"save", "-o", rawTar, ref}, nil, "", runtimeOpts.Redact, logFn); err != nil {
			if ctx.Err() != nil {
				return localBuildResult{}, ctx.Err()
			}
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "本机 docker save 导出失败")
		}
	}

	progressFn("verifying", 82, "正在核验镜像归档架构与清单")
	metaArch, err := inspectDockerArchive(rawTar)
	if err != nil {
		return localBuildResult{}, err
	}
	if metaArch.OS != "linux" || metaArch.Architecture != spec.TargetArch {
		return localBuildResult{}, rpc.Error("ARCH_MISMATCH",
			fmt.Sprintf("构建产物实际架构为 %s/%s，与目标 linux/%s 不符，已中止导出", metaArch.OS, metaArch.Architecture, spec.TargetArch))
	}
	logFn(fmt.Sprintf("[local] 架构校验通过：%s/%s，Image ID: %s", metaArch.OS, metaArch.Architecture, metaArch.ImageID))

	progressFn("exporting", 90, fmt.Sprintf("正在封装 %s 并计算 SHA-256", spec.ArchiveFormat))
	written, digest, err := finalizeExportArchive(buildCtx, rawTar, outputPath, spec.ArchiveFormat)
	if err != nil {
		return localBuildResult{}, err
	}
	logFn(fmt.Sprintf("[local] 镜像包导出完成（%d 字节，SHA-256: %s）", written, digest))
	return localBuildResult{
		OutputBytes:  written,
		OutputSha256: digest,
		ImageID:      metaArch.ImageID,
	}, nil
}

func runLocalCommandStream(ctx context.Context, bin string, args []string, extraEnv []string, workDir string, redact func(string) string, logFn func(string)) error {
	cmd := exec.CommandContext(ctx, bin, args...)
	if workDir != "" {
		cmd.Dir = workDir
	}
	if len(extraEnv) > 0 {
		cmd.Env = mergeProcessEnv(os.Environ(), extraEnv)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	deliver := func(r io.Reader) {
		defer wg.Done()
		scanner := bufio.NewScanner(r)
		scanner.Buffer(make([]byte, 8192), 256*1024)
		for scanner.Scan() {
			line := safeLineWithRedact(scanner.Text(), 2000, redact)
			if line != "" && logFn != nil {
				mu.Lock()
				logFn(line)
				mu.Unlock()
			}
		}
	}
	wg.Add(2)
	go deliver(stdout)
	go deliver(stderr)
	wg.Wait()
	return cmd.Wait()
}
