package imagebuild

import (
	"context"
	"fmt"
	"path"
	"path/filepath"
	"strings"

	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type deployResult struct {
	ImageRef     string
	ImageID      string
	OutputBytes  int64
	OutputSha256 string
}

func (s *Service) executeDeploy(
	ctx context.Context,
	taskID string,
	host state.Host,
	archivePath, expectedSha256 string,
	logFn func(string),
	progressFn func(stage string, pct float64, msg string),
) (deployResult, error) {
	if canonicalOS(host.OS) == "windows" {
		return deployResult{}, rpc.Error("UNSUPPORTED_PLATFORM", "镜像包远端导入目前仅支持 Linux 主机")
	}
	hostArch := canonicalArch(host.Arch)
	if hostArch == "" {
		return deployResult{}, rpc.Error("PLATFORM_UNKNOWN", "目标主机架构尚未识别，请先测试主机连接后再分发镜像")
	}

	progressFn("preflight", 5, "正在核验本地镜像包完整性与架构")
	bytesSize, actualSha, err := fileSHA256(ctx, archivePath)
	if err != nil {
		return deployResult{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "无法读取本地镜像包文件，请确认文件未被移动或删除")
	}
	if expectedSha256 != "" && !strings.EqualFold(actualSha, expectedSha256) {
		return deployResult{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "本地镜像包 SHA-256 与构建记录不符，文件已被修改，已阻止分发")
	}
	meta, err := inspectDockerArchive(archivePath)
	if err != nil {
		return deployResult{}, err
	}
	if meta.OS != "linux" || (meta.Architecture != "amd64" && meta.Architecture != "arm64") {
		return deployResult{}, rpc.Error("IMAGE_ARCHIVE_INVALID", fmt.Sprintf("镜像包平台不受支持（%s/%s）", meta.OS, meta.Architecture))
	}
	if meta.Architecture != hostArch {
		return deployResult{}, rpc.Error("ARCH_MISMATCH",
			fmt.Sprintf("镜像包架构为 linux/%s，目标主机 %s 为 linux/%s（ARM64 绝不回退 x64）", meta.Architecture, host.Name, hostArch))
	}
	logFn(fmt.Sprintf("[deploy] 本地镜像包核验通过：%s/%s，体积 %d 字节，SHA-256: %s", meta.OS, meta.Architecture, bytesSize, actualSha))

	c, err := s.dial(ctx, host)
	if err != nil {
		return deployResult{}, err
	}
	defer c.Close()

	progressFn("preflight", 14, fmt.Sprintf("正在检查目标主机 %s 的 Docker 状态", host.Name))
	status, err := probeRemoteDocker(ctx, c, host)
	if err != nil {
		return deployResult{}, err
	}
	if !status.Available {
		if strings.Contains(status.Message, "权限") {
			return deployResult{}, rpc.Error("DOCKER_PERMISSION_DENIED", status.Message)
		}
		return deployResult{}, rpc.Error("DOCKER_UNAVAILABLE", status.Message)
	}
	if status.DaemonArch != meta.Architecture {
		return deployResult{}, rpc.Error("ARCH_MISMATCH",
			fmt.Sprintf("远端 Docker 实际架构为 linux/%s，与镜像包 linux/%s 不符", status.DaemonArch, meta.Architecture))
	}
	logFn(fmt.Sprintf("[deploy:%s] %s", host.Name, status.Message))

	dc := dockerCmdPrefix(status.CanUseSudo)
	remoteDir := "/tmp/relaydock-load-" + taskID
	if err := remote.Run(ctx, c, "mkdir -m 0700 -p -- "+shellQuote(remoteDir), nil); err != nil {
		return deployResult{}, rpc.Error("IMAGE_DEPLOY_FAILED", "无法在目标主机创建临时导入目录")
	}
	defer func() {
		cleanCtx, cancel := context.WithTimeout(context.Background(), remoteCleanupTimeout)
		defer cancel()
		_ = remote.Run(cleanCtx, c, "rm -rf -- "+shellQuote(remoteDir), nil)
	}()

	ext := ".tar"
	if strings.HasSuffix(strings.ToLower(filepath.Base(archivePath)), ".gz") || strings.HasSuffix(strings.ToLower(filepath.Base(archivePath)), ".tgz") {
		ext = ".tar.gz"
	}
	remoteFile := path.Join(remoteDir, "image"+ext)

	progressFn("uploading", 20, fmt.Sprintf("正在通过 SFTP 上传镜像包到 %s", host.Name))
	upCtx, upCancel := context.WithTimeout(ctx, remoteTransferTimeout)
	_, uploadedSha, err := uploadFileSFTP(upCtx, c, archivePath, remoteFile, func(pct float64) {
		progressFn("uploading", 20+pct*0.48, fmt.Sprintf("正在上传镜像包到 %s（%.0f%%）", host.Name, pct))
	})
	upCancel()
	if err != nil {
		return deployResult{}, err
	}
	if !strings.EqualFold(uploadedSha, actualSha) {
		return deployResult{}, rpc.Error("IMAGE_DEPLOY_FAILED", "上传过程中本地镜像包发生变化")
	}
	if err := verifyRemoteSHA256(ctx, c, remoteFile, actualSha); err != nil {
		return deployResult{}, rpc.Error("IMAGE_DEPLOY_FAILED", "远端镜像包 SHA-256 校验失败，已中止导入")
	}
	logFn(fmt.Sprintf("[deploy:%s] 镜像包上传并校验完成", host.Name))

	progressFn("loading", 74, fmt.Sprintf("正在 %s 执行 docker load 导入镜像", host.Name))
	loadCtx, loadCancel := context.WithTimeout(ctx, remoteBuildTimeout)
	defer loadCancel()

	var loadedRef, loadedID string
	loadCmd := fmt.Sprintf("%s load -i %s", dc, shellQuote(remoteFile))
	err = remote.Run(loadCtx, c, loadCmd, func(line string) {
		clean := safeLine(line, 1000)
		if clean == "" {
			return
		}
		logFn(clean)
		if ref, ok := strings.CutPrefix(clean, "Loaded image: "); ok {
			loadedRef = strings.TrimSpace(ref)
		} else if id, ok := strings.CutPrefix(clean, "Loaded image ID: "); ok {
			loadedID = strings.TrimSpace(id)
		}
	})
	if err != nil {
		if ctx.Err() != nil {
			return deployResult{}, ctx.Err()
		}
		return deployResult{}, rpc.Error("IMAGE_DEPLOY_FAILED", "远端 docker load 导入失败，请查看任务日志")
	}

	inspectTarget := loadedRef
	if inspectTarget == "" && len(meta.RepoTags) > 0 {
		inspectTarget = meta.RepoTags[0]
	}
	if inspectTarget == "" {
		inspectTarget = loadedID
	}
	if inspectTarget == "" {
		inspectTarget = meta.ImageID
	}
	if inspectTarget == "" {
		return deployResult{}, rpc.Error("IMAGE_DEPLOY_FAILED", "docker load 未返回可核验的镜像名称或 ID")
	}

	progressFn("verifying", 90, "正在远端独立复查已导入镜像")
	inspOS, inspArch, inspID, inspErr := inspectRemoteDockerImage(ctx, c, dc, inspectTarget)
	if inspErr != nil {
		return deployResult{}, rpc.Error("IMAGE_DEPLOY_FAILED", "远端镜像导入后复查失败，请登录目标主机核对 docker images")
	}
	if inspOS != "linux" || inspArch != meta.Architecture {
		return deployResult{}, rpc.Error("ARCH_MISMATCH",
			fmt.Sprintf("远端复查到镜像架构为 %s/%s，与预期 linux/%s 不符", inspOS, inspArch, meta.Architecture))
	}
	finalRef := loadedRef
	if finalRef == "" && len(meta.RepoTags) > 0 {
		finalRef = meta.RepoTags[0]
	}
	if finalRef == "" {
		finalRef = inspID
	}
	logFn(fmt.Sprintf("[deploy:%s] 远端复查通过：%s（%s/%s · %s）", host.Name, finalRef, inspOS, inspArch, inspID))

	return deployResult{
		ImageRef:     finalRef,
		ImageID:      inspID,
		OutputBytes:  bytesSize,
		OutputSha256: actualSha,
	}, nil
}
