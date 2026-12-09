package imagebuild

import (
	"bufio"
	"bytes"
	"context"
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

type localEngine interface {
	Probe(ctx context.Context) EngineStatus
	BuildAndExport(ctx context.Context, spec BuildSpec, ctxTarGz, outputPath string, logFn func(string), progressFn func(stage string, pct float64, msg string)) (localBuildResult, error)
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
	status := EngineStatus{
		Mode:               "local",
		SupportedPlatforms: []string{},
	}
	bin, err := findLocalDocker()
	if err != nil {
		status.Message = "未检测到工作站本机 Docker CLI，请安装并启动 Docker Desktop，或切换为「远端 SSH Docker 主机」构建。"
		return status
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
		return status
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
		return status
	}

	status.ClientVersion = parsed.Client.Version
	status.ServerVersion = parsed.Server.Version
	status.DaemonOS = strings.ToLower(strings.TrimSpace(parsed.Server.Os))
	status.DaemonArch = canonicalArch(parsed.Server.Arch)
	if status.DaemonOS == "linux" && status.DaemonArch != "" {
		status.SupportedPlatforms = append(status.SupportedPlatforms, "linux/"+status.DaemonArch)
	}

	// Probe buildx and multi-platform capabilities.
	if bxErr := exec.CommandContext(probeCtx, bin, "buildx", "version").Run(); bxErr == nil {
		status.BuildxAvailable = true
		if inspectOut, inspErr := exec.CommandContext(probeCtx, bin, "buildx", "inspect").Output(); inspErr == nil {
			for _, p := range parseBuildxPlatforms(string(inspectOut)) {
				if !slices.Contains(status.SupportedPlatforms, p) {
					status.SupportedPlatforms = append(status.SupportedPlatforms, p)
				}
			}
		}
	}

	if status.DaemonOS != "linux" {
		status.Available = false
		status.Message = fmt.Sprintf("检测到本机 Docker %s 当前处于 %s 容器模式，请切换为 Linux 容器模式或使用远端 Linux Docker 主机。", status.ServerVersion, status.DaemonOS)
		return status
	}

	status.Available = true
	status.Message = fmt.Sprintf("本机 Docker %s 就绪（Daemon linux/%s；支持平台：%s）",
		status.ServerVersion, status.DaemonArch, strings.Join(status.SupportedPlatforms, ", "))
	return status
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

func (e *cliLocalEngine) BuildAndExport(
	ctx context.Context,
	spec BuildSpec,
	ctxTarGz, outputPath string,
	logFn func(string),
	progressFn func(stage string, pct float64, msg string),
) (localBuildResult, error) {
	status := e.Probe(ctx)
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

	progressFn("building", 25, fmt.Sprintf("正在通过本机 Docker 构建 %s（%s）", ref, targetPlatform))
	logFn(fmt.Sprintf("[local] 开始构建镜像 %s，目标平台 %s", ref, targetPlatform))

	if status.BuildxAvailable {
		args := []string{
			"buildx", "build",
			"--platform", targetPlatform,
			"-t", ref,
			"-f", dfAbs,
			"--progress=plain",
			"--output", "type=docker,dest=" + rawTar,
		}
		if spec.ProjectKind == "custom-dockerfile" && spec.DockerfileTarget != "" {
			args = append(args, "--target", spec.DockerfileTarget)
		}
		args = append(args, ctxDir)
		if err := runLocalCommandStream(buildCtx, bin, args, logFn); err != nil {
			if ctx.Err() != nil {
				return localBuildResult{}, ctx.Err()
			}
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "本机 Docker Buildx 构建失败，请查看构建日志")
		}
	} else {
		// Classic same-arch fallback when buildx plugin is absent.
		args := []string{"build", "--platform", targetPlatform, "-t", ref, "-f", dfAbs}
		if spec.ProjectKind == "custom-dockerfile" && spec.DockerfileTarget != "" {
			args = append(args, "--target", spec.DockerfileTarget)
		}
		args = append(args, ctxDir)
		if err := runLocalCommandStream(buildCtx, bin, args, logFn); err != nil {
			if ctx.Err() != nil {
				return localBuildResult{}, ctx.Err()
			}
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "本机 Docker 构建失败，请查看构建日志")
		}
		progressFn("exporting", 70, "正在执行 docker save 导出镜像包")
		logFn("[local] 正在导出镜像归档...")
		if err := runLocalCommandStream(buildCtx, bin, []string{"save", "-o", rawTar, ref}, logFn); err != nil {
			return localBuildResult{}, rpc.Error("IMAGE_BUILD_FAILED", "本机 docker save 导出失败")
		}
	}

	progressFn("verifying", 82, "正在核验镜像归档架构与清单")
	meta, err := inspectDockerArchive(rawTar)
	if err != nil {
		return localBuildResult{}, err
	}
	if meta.OS != "linux" || meta.Architecture != spec.TargetArch {
		return localBuildResult{}, rpc.Error("ARCH_MISMATCH",
			fmt.Sprintf("构建产物实际架构为 %s/%s，与目标 linux/%s 不符，已中止导出", meta.OS, meta.Architecture, spec.TargetArch))
	}
	logFn(fmt.Sprintf("[local] 架构校验通过：%s/%s，Image ID: %s", meta.OS, meta.Architecture, meta.ImageID))

	progressFn("exporting", 90, fmt.Sprintf("正在封装 %s 并计算 SHA-256", spec.ArchiveFormat))
	written, digest, err := finalizeExportArchive(buildCtx, rawTar, outputPath, spec.ArchiveFormat)
	if err != nil {
		return localBuildResult{}, err
	}
	logFn(fmt.Sprintf("[local] 镜像包导出完成（%d 字节，SHA-256: %s）", written, digest))
	return localBuildResult{
		OutputBytes:  written,
		OutputSha256: digest,
		ImageID:      meta.ImageID,
	}, nil
}

func runLocalCommandStream(ctx context.Context, bin string, args []string, logFn func(string)) error {
	cmd := exec.CommandContext(ctx, bin, args...)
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
			line := safeLine(scanner.Text(), 2000)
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
