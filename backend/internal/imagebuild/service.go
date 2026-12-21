package imagebuild

import (
	"context"
	"crypto/tls"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type hostStore interface {
	Host(context.Context, string) (state.Host, error)
	Settings(context.Context) (state.Settings, error)
	ResolveProxy(context.Context) (*url.URL, bool, error)
}

type taskListParams struct {
	Limit  int    `json:"limit"`
	Offset int    `json:"offset"`
	Kind   string `json:"kind"`
	State  string `json:"state"`
}

type job struct {
	id           string
	kind         string // "build" | "deploy"
	slotKey      string // "local" or remote host fingerprint
	spec         BuildSpec
	sourcePath   string
	outputPath   string
	archivePath  string
	expectedSha  string
	host         state.Host
	ctx          context.Context
	cancel       context.CancelFunc
	task         Task
	persistPath  string
	storeErr     bool
	runtimeProxy *runtimeProxyConfig
	redact       func(string) string
}

type Service struct {
	db       *sql.DB
	hosts    hostStore
	dial     func(context.Context, state.Host) (*ssh.Client, error)
	emit     rpc.Emit
	workRoot string
	local    localEngine

	hubBaseURL   string
	hubTLSConfig *tls.Config
	hubCache     *dockerHubCache

	// Overridable hooks for isolated tests.
	runRemoteBuild  func(ctx context.Context, taskID string, host state.Host, spec BuildSpec, ctxTarGz, ctxSha, outputPath string, runtimeOpts buildRuntimeOpts, logFn func(string), progressFn func(string, float64, string)) (localBuildResult, error)
	runRemoteDeploy func(ctx context.Context, taskID string, host state.Host, archivePath, expectedSha string, logFn func(string), progressFn func(string, float64, string)) (deployResult, error)
	probeRemote     func(ctx context.Context, host state.Host) (EngineStatus, error)

	ctx    context.Context
	stop   context.CancelFunc
	mu     sync.Mutex
	wg     sync.WaitGroup
	closed bool
	limit  int
	queue  []*job
	jobs   map[string]*job
	busy   map[string]*job
}

func New(store *state.Store, rem *remote.Service, dataDir string, emit rpc.Emit) (*Service, error) {
	return newService(store.DB, store, rem.DialPinned, dataDir, emit)
}

func newService(db *sql.DB, hosts hostStore, dial func(context.Context, state.Host) (*ssh.Client, error), dataDir string, emit rpc.Emit) (*Service, error) {
	if err := initStorage(db); err != nil {
		return nil, err
	}
	workRoot := filepath.Join(dataDir, "tmp", "imagebuild")
	if err := os.MkdirAll(workRoot, 0700); err != nil {
		return nil, err
	}
	if emit == nil {
		emit = func(rpc.Event) {}
	}
	ctx, stop := context.WithCancel(context.Background())
	s := &Service{
		db:         db,
		hosts:      hosts,
		dial:       dial,
		emit:       emit,
		workRoot:   workRoot,
		local:      &cliLocalEngine{workRoot: workRoot},
		hubBaseURL: defaultDockerHubBaseURL,
		hubCache:   newDockerHubCache(hubCacheTTL, hubCacheMaxEntries),
		ctx:        ctx,
		stop:       stop,
		limit:      2,
		jobs:       make(map[string]*job),
		busy:       make(map[string]*job),
	}
	s.runRemoteBuild = s.buildRemote
	s.runRemoteDeploy = s.executeDeploy
	s.probeRemote = s.defaultProbeRemote
	return s, nil
}

func (s *Service) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	queued := append([]*job(nil), s.queue...)
	s.queue = nil
	for _, j := range queued {
		delete(s.jobs, j.id)
		j.cancel()
		j.runtimeProxy = nil
		_ = s.transitionLocked(j, interrupted, interrupted, "核心已关闭，排队任务已中断", j.task.Percent)
	}
	for _, j := range s.jobs {
		j.cancel()
	}
	s.mu.Unlock()
	s.stop()
	s.wg.Wait()
}

func (s *Service) Handle(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "image.engine.probe":
		var p struct {
			Mode   string `json:"mode"`
			HostID string `json:"hostId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if p.Mode == "local" {
			if p.HostID != "" {
				return nil, rpc.Error("BAD_PARAMS", "本机 Docker 探测不需要指定主机")
			}
			return s.local.Probe(ctx), nil
		}
		if p.Mode != "remote" || !validID(p.HostID) {
			return nil, rpc.Error("BAD_PARAMS", "请选择有效的远端 Linux 主机进行 Docker 探测")
		}
		host, err := s.trustedLinuxHost(ctx, p.HostID)
		if err != nil {
			return nil, err
		}
		return s.probeRemote(ctx, host)

	case "image.inspect":
		var p struct {
			SourceToken string `json:"sourceToken"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return InspectSource(p.SourceToken)

	case "image.preview":
		var p struct {
			Spec        BuildSpec `json:"spec"`
			SourceToken string    `json:"sourceToken"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.renderPreview(ctx, p.Spec, p.SourceToken)

	case "image.build":
		var p struct {
			RequestKey    string    `json:"requestKey"`
			Spec          BuildSpec `json:"spec"`
			SourceToken   string    `json:"sourceToken"`
			OutputToken   string    `json:"outputToken"`
			Confirmed     bool      `json:"confirmed"`
			ProxyPassword string    `json:"proxyPassword"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		id, err := s.submitBuild(ctx, p.RequestKey, p.Spec, p.SourceToken, p.OutputToken, p.Confirmed, p.ProxyPassword)
		if err != nil {
			return nil, err
		}
		return map[string]string{"taskId": id}, nil

	case "image.deploy":
		var p struct {
			RequestKey   string `json:"requestKey"`
			HostID       string `json:"hostId"`
			TaskID       string `json:"taskId"`
			ArchiveToken string `json:"archiveToken"`
			Confirmed    bool   `json:"confirmed"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		id, err := s.submitDeploy(ctx, p.RequestKey, p.HostID, p.TaskID, p.ArchiveToken, p.Confirmed)
		if err != nil {
			return nil, err
		}
		return map[string]string{"taskId": id}, nil

	case "image.task.list":
		var p taskListParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.listTasks(ctx, p)

	case "image.task.get":
		var p struct {
			TaskID   string `json:"taskId"`
			AfterSeq int64  `json:"afterSeq"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.getTask(ctx, p.TaskID, p.AfterSeq)

	case "image.task.cancel":
		var p struct {
			TaskID string `json:"taskId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		err := s.cancelTask(ctx, p.TaskID)
		return map[string]bool{"ok": err == nil}, err

	case "image.task.clearLogs":
		var p struct {
			TaskID string `json:"taskId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		err := s.clearTaskLogs(ctx, p.TaskID)
		return map[string]bool{"ok": err == nil}, err

	case "image.profile.list":
		if err := rpc.Decode(raw, &struct{}{}); err != nil {
			return nil, err
		}
		return s.listProfiles(ctx)

	case "image.profile.save":
		var p BuildProfile
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.saveProfile(ctx, p)

	case "image.profile.delete":
		var p struct {
			ID string `json:"id"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		err := s.deleteProfile(ctx, p.ID)
		return map[string]bool{"ok": err == nil}, err

	case "image.hub.search":
		var p HubSearchParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.searchDockerHub(ctx, p)

	case "image.hub.tags":
		var p HubTagsParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.listDockerHubTags(ctx, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的镜像打包操作")
	}
}

func (s *Service) defaultProbeRemote(ctx context.Context, host state.Host) (EngineStatus, error) {
	c, err := s.dial(ctx, host)
	if err != nil {
		return EngineStatus{
			Available:          false,
			Mode:               "remote",
			HostID:             host.ID,
			SupportedPlatforms: []string{},
			Message:            "无法建立 SSH 连接以探测远端 Docker，请先检查主机连通性与凭据。",
		}, nil
	}
	defer c.Close()
	return probeRemoteDocker(ctx, c, host)
}

func (s *Service) trustedLinuxHost(ctx context.Context, hostID string) (state.Host, error) {
	host, err := s.hosts.Host(ctx, hostID)
	if err != nil {
		return state.Host{}, err
	}
	if host.Fingerprint == "" {
		return state.Host{}, rpc.Error("HOST_UNTRUSTED", "请先测试连接并核对主机指纹")
	}
	if !host.CredentialReady {
		return state.Host{}, rpc.Error("AUTH_REQUIRED", "请先为主机录入可用凭据并测试连接")
	}
	if canonicalOS(host.OS) == "windows" {
		return state.Host{}, rpc.Error("UNSUPPORTED_PLATFORM", "远端 Docker 构建与分发仅支持 Linux 主机")
	}
	return host, nil
}

func (s *Service) renderPreview(ctx context.Context, spec BuildSpec, sourcePath string) (BuildPreview, error) {
	preview, err := RenderPreview(spec, sourcePath)
	if err != nil {
		return BuildPreview{}, err
	}
	if spec.Proxy != nil && strings.TrimSpace(spec.Proxy.Mode) == "system" && s.hosts != nil {
		if settings, sErr := s.hosts.Settings(ctx); sErr == nil {
			if strings.TrimSpace(settings.ProxyURL) == "" {
				preview.Warnings = append(preview.Warnings, "已选择复用系统设置代理，但当前尚未配置全局代理地址；执行打包前请先在「系统设置」中配置代理或切换为自定义代理。")
			} else if u, pErr := parseProxyURL(settings.ProxyURL); pErr == nil && u != nil && spec.EngineMode == "remote" && isLoopbackHost(u.Hostname()) {
				preview.Warnings = append(preview.Warnings, "远端 Docker 构建搭配本机回环系统代理时，基础镜像将由工作站经本机代理预拉取并上传，但远端容器 RUN 阶段无法使用本机回环代理。")
			}
		}
	}
	return preview, nil
}

func (s *Service) resolveRuntimeProxy(ctx context.Context, p *ImageBuildProxy, proxyPassword string) (*runtimeProxyConfig, error) {
	if err := validateBuildProxyInput(p, proxyPassword); err != nil {
		return nil, err
	}
	if p == nil || p.Mode == "" || p.Mode == "none" {
		return nil, nil
	}
	if p.Mode == "system" {
		sysURL, configured, err := s.hosts.ResolveProxy(ctx)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			var fault *rpc.Fault
			if errors.As(err, &fault) {
				return nil, err
			}
			return nil, rpc.Error("IMAGE_PROXY_UNAVAILABLE", "无法读取系统设置中的代理配置或凭据库不可用，请检查系统设置")
		}
		if !configured || sysURL == nil {
			return nil, rpc.Error("IMAGE_PROXY_UNAVAILABLE", "系统设置中尚未配置全局代理，请先前往「系统设置」配置代理或切换为自定义代理")
		}
		return buildSystemRuntimeProxy(sysURL, p.NoProxy), nil
	}
	return buildCustomRuntimeProxy(p, proxyPassword)
}

func (s *Service) submitBuild(ctx context.Context, reqKey string, spec BuildSpec, sourcePath, outputPath string, confirmed bool, proxyPassword string) (string, error) {
	if !confirmed {
		return "", rpc.Error("CONFIRMATION_REQUIRED", "请先确认镜像构建配置与导出位置")
	}
	if !validID(reqKey) {
		return "", rpc.Error("BAD_PARAMS", "请求标识无效")
	}
	if err := validateSpec(&spec); err != nil {
		return "", err
	}
	if err := validateBuildProxyInput(spec.Proxy, proxyPassword); err != nil {
		return "", err
	}
	if !validLocalPath(sourcePath) {
		return "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "应用来源路径无效或已过期，请重新选择")
	}
	if !validLocalPath(outputPath) {
		return "", rpc.Error("LOCAL_DESTINATION", "镜像包导出位置无效，请重新选择")
	}

	s.mu.Lock()
	existingID, found, err := s.findByRequestKey(ctx, reqKey, "build")
	s.mu.Unlock()
	if err != nil || found {
		return existingID, err
	}

	var host state.Host
	slotKey := "local"
	if spec.EngineMode == "remote" {
		host, err = s.trustedLinuxHost(ctx, spec.RemoteHostID)
		if err != nil {
			return "", err
		}
		slotKey = "host:" + host.Fingerprint
	}

	runtimeProxy, err := s.resolveRuntimeProxy(ctx, spec.Proxy, proxyPassword)
	if err != nil {
		return "", err
	}
	var secrets []string
	if runtimeProxy != nil {
		secrets = append(secrets, runtimeProxy.Secrets...)
	}
	if proxyPassword != "" {
		secrets = append(secrets, proxyPassword)
	}
	taskRedact := newTaskRedactor(secrets...)

	settings, err := s.hosts.Settings(ctx)
	if err != nil {
		return "", err
	}

	sanitizedSpec := sanitizeSpecForStorage(spec)
	ts := now()
	id := rpc.ID()
	task := Task{
		ID:            id,
		Kind:          "build",
		State:         queued,
		Stage:         queued,
		Percent:       0,
		Message:       "等待执行镜像构建",
		CreatedAt:     ts,
		UpdatedAt:     ts,
		Seq:           1,
		ImageRef:      imageRefOf(spec),
		TargetArch:    spec.TargetArch,
		EngineMode:    spec.EngineMode,
		HostID:        spec.RemoteHostID,
		SourceName:    filepath.Base(sourcePath),
		OutputName:    filepath.Base(outputPath),
		ArchiveFormat: spec.ArchiveFormat,
		Spec:          &sanitizedSpec,
	}

	j := &job{
		id:           id,
		kind:         "build",
		slotKey:      slotKey,
		spec:         spec,
		sourcePath:   sourcePath,
		outputPath:   outputPath,
		host:         host,
		task:         task,
		persistPath:  outputPath,
		runtimeProxy: runtimeProxy,
		redact:       taskRedact,
	}
	return s.enqueue(ctx, reqKey, j, settings)
}

func (s *Service) submitDeploy(ctx context.Context, reqKey, hostID, sourceTaskID, archivePath string, confirmed bool) (string, error) {
	if !confirmed {
		return "", rpc.Error("CONFIRMATION_REQUIRED", "请确认分发目标主机与镜像信息后再继续")
	}
	if !validID(reqKey) || !validID(hostID) {
		return "", rpc.Error("BAD_PARAMS", "请求标识或目标主机无效")
	}
	if (sourceTaskID == "") == (archivePath == "") {
		return "", rpc.Error("BAD_PARAMS", "请选择已构建任务或本地镜像包之一进行分发")
	}

	s.mu.Lock()
	existingID, found, err := s.findByRequestKey(ctx, reqKey, "deploy")
	s.mu.Unlock()
	if err != nil || found {
		return existingID, err
	}

	host, err := s.trustedLinuxHost(ctx, hostID)
	if err != nil {
		return "", err
	}
	hostArch := canonicalArch(host.Arch)
	if hostArch == "" {
		return "", rpc.Error("PLATFORM_UNKNOWN", "目标主机架构未知，请先测试连接识别 CPU 架构")
	}

	var imageRef, expectedSha, sourceName, archFormat, targetArch string
	if sourceTaskID != "" {
		if !validID(sourceTaskID) {
			return "", rpc.Error("BAD_PARAMS", "来源构建任务 ID 无效")
		}
		st, err := s.taskByID(ctx, sourceTaskID)
		if err != nil {
			return "", err
		}
		if st.Kind != "build" || st.State != succeeded || st.OutputPath == "" {
			return "", rpc.Error("IMAGE_ARCHIVE_INVALID", "仅支持从已成功导出的镜像构建任务分发")
		}
		archivePath = st.OutputPath
		expectedSha = st.OutputSha256
		imageRef = st.ImageRef
		sourceName = st.OutputName
		archFormat = st.ArchiveFormat
		targetArch = st.TargetArch
	} else {
		if !validLocalPath(archivePath) {
			return "", rpc.Error("IMAGE_ARCHIVE_INVALID", "所选镜像包路径无效，请重新选择")
		}
		sourceName = filepath.Base(archivePath)
		archFormat = "tar"
		ext := strings.ToLower(filepath.Ext(sourceName))
		if ext == ".gz" || ext == ".tgz" {
			archFormat = "tar.gz"
		}
	}

	meta, err := inspectDockerArchive(archivePath)
	if err != nil {
		return "", err
	}
	if meta.OS != "linux" || (meta.Architecture != "amd64" && meta.Architecture != "arm64") {
		return "", rpc.Error("IMAGE_ARCHIVE_INVALID", "镜像包平台不受支持，仅支持 linux/amd64 或 linux/arm64")
	}
	if meta.Architecture != hostArch {
		return "", rpc.Error("ARCH_MISMATCH",
			fmt.Sprintf("镜像包架构为 linux/%s，与目标主机 %s（linux/%s）不匹配（ARM64 绝不回退 x64）", meta.Architecture, host.Name, hostArch))
	}
	if targetArch == "" {
		targetArch = meta.Architecture
	}
	if imageRef == "" {
		if len(meta.RepoTags) > 0 {
			imageRef = meta.RepoTags[0]
		} else {
			imageRef = sourceName
		}
	}

	settings, err := s.hosts.Settings(ctx)
	if err != nil {
		return "", err
	}

	ts := now()
	id := rpc.ID()
	task := Task{
		ID:            id,
		Kind:          "deploy",
		State:         queued,
		Stage:         queued,
		Percent:       0,
		Message:       fmt.Sprintf("等待分发到 %s", host.Name),
		CreatedAt:     ts,
		UpdatedAt:     ts,
		Seq:           1,
		ImageRef:      imageRef,
		TargetArch:    targetArch,
		EngineMode:    "remote",
		HostID:        host.ID,
		SourceName:    sourceName,
		OutputName:    sourceName,
		ArchiveFormat: archFormat,
	}

	j := &job{
		id:          id,
		kind:        "deploy",
		slotKey:     "host:" + host.Fingerprint,
		archivePath: archivePath,
		expectedSha: expectedSha,
		host:        host,
		task:        task,
	}
	return s.enqueue(ctx, reqKey, j, settings)
}

func (s *Service) enqueue(ctx context.Context, reqKey string, j *job, settings state.Settings) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if existingID, found, err := s.findByRequestKey(ctx, reqKey, j.kind); err != nil || found {
		return existingID, err
	}
	if s.closed {
		return "", rpc.Error("CORE_UNAVAILABLE", "镜像服务已关闭")
	}
	if len(s.queue) >= maxPending {
		return "", rpc.Retry("BUSY", "待执行镜像任务较多，请稍后重试")
	}
	if err := s.insertTask(ctx, reqKey, j.task, j.persistPath); err != nil {
		return "", err
	}
	s.limit = max(1, settings.MaxConcurrentHosts)
	j.ctx, j.cancel = context.WithCancel(s.ctx)
	s.jobs[j.id] = j
	s.queue = append(s.queue, j)
	s.emitEvent("image.task.state", j.task, j.task)
	s.dispatchLocked()
	return j.id, nil
}

func (s *Service) dispatchLocked() {
	if s.closed || len(s.busy) >= s.limit {
		return
	}
	waiting := s.queue[:0]
	for _, j := range s.queue {
		if len(s.busy) >= s.limit || s.busy[j.slotKey] != nil {
			waiting = append(waiting, j)
			continue
		}
		s.busy[j.slotKey] = j
		s.wg.Add(1)
		go s.work(j)
	}
	clear(s.queue[len(waiting):])
	s.queue = waiting
}

func (s *Service) work(j *job) {
	defer s.wg.Done()
	defer func() { j.runtimeProxy = nil }()

	var finalState, finalMsg string
	if j.kind == "build" {
		finalState, finalMsg = s.runBuildJob(j)
	} else {
		finalState, finalMsg = s.runDeployJob(j)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		finalState, finalMsg = interrupted, "核心已关闭，镜像任务状态需人工复核"
	} else if j.storeErr {
		finalState, finalMsg = failed, "任务记录写入失败"
	} else if j.ctx.Err() != nil && finalState != succeeded {
		finalState, finalMsg = cancelled, "镜像任务已取消"
	}
	j.cancel()
	pct := j.task.Percent
	if finalState == succeeded {
		pct = 100
	}
	_ = s.transitionLocked(j, finalState, finalState, finalMsg, pct)
	delete(s.jobs, j.id)
	delete(s.busy, j.slotKey)
	s.dispatchLocked()
}

func (s *Service) runBuildJob(j *job) (string, string) {
	if !s.phase(j, preflight, "preflight", 4, "正在生成构建模板并打包上下文") {
		return cancelled, "镜像构建已取消"
	}
	preview, err := RenderPreview(j.spec, j.sourcePath)
	if err != nil {
		return failed, faultMessageWithRedact(err, "构建配置校验失败", j.redact)
	}
	for _, w := range preview.Warnings {
		s.log(j, "[提示] "+w)
	}
	if j.runtimeProxy.Active() {
		s.log(j, fmt.Sprintf("已启用构建代理（模式：%s，%s）", j.runtimeProxy.Mode, j.runtimeProxy.RedactedSummary()))
	}
	if j.spec.RegistryMirror != "" {
		s.log(j, fmt.Sprintf("已启用 Docker Hub 镜像加速前缀：%s", j.spec.RegistryMirror))
	}

	tmpDir, err := os.MkdirTemp(s.workRoot, "ctx-*")
	if err != nil {
		return failed, "无法创建本地临时构建目录"
	}
	defer os.RemoveAll(tmpDir)

	ctxTarGz := filepath.Join(tmpDir, "context.tar.gz")
	fileCount, rawBytes, ctxSha, err := packBuildContext(j.ctx, j.sourcePath, j.spec, preview, ctxTarGz)
	if err != nil {
		if j.ctx.Err() != nil {
			return cancelled, "镜像构建已取消"
		}
		return failed, faultMessageWithRedact(err, "打包本地构建上下文失败", j.redact)
	}
	s.log(j, fmt.Sprintf("上下文打包完成：%d 个文件（原始 %d 字节），目标平台 linux/%s", fileCount, rawBytes, j.spec.TargetArch))

	if !s.phase(j, running, "running", 12, "正在启动 Docker 构建管线") {
		return cancelled, "镜像构建已取消"
	}

	logFn := func(line string) { s.log(j, line) }
	progressFn := func(stage string, pct float64, msg string) {
		stateName := running
		if stage == verifying {
			stateName = verifying
		} else if stage == preflight {
			stateName = preflight
		}
		s.phase(j, stateName, stage, pct, msg)
	}
	runtimeOpts := buildRuntimeOpts{
		Proxy:      j.runtimeProxy,
		Dockerfile: preview.Dockerfile,
		Redact:     j.redact,
	}

	var res localBuildResult
	if j.spec.EngineMode == "local" {
		res, err = s.local.BuildAndExport(j.ctx, j.spec, ctxTarGz, j.outputPath, runtimeOpts, logFn, progressFn)
	} else {
		res, err = s.runRemoteBuild(j.ctx, j.id, j.host, j.spec, ctxTarGz, ctxSha, j.outputPath, runtimeOpts, logFn, progressFn)
	}
	if err != nil {
		if j.ctx.Err() != nil {
			return cancelled, "镜像构建已取消"
		}
		return failed, faultMessageWithRedact(err, "Docker 镜像构建或导出失败", j.redact)
	}

	s.mu.Lock()
	j.task.OutputBytes = res.OutputBytes
	j.task.OutputSha256 = res.OutputSha256
	j.task.ImageID = res.ImageID
	s.mu.Unlock()
	return succeeded, fmt.Sprintf("镜像包已导出：%s（linux/%s）", j.task.OutputName, j.spec.TargetArch)
}

func (s *Service) runDeployJob(j *job) (string, string) {
	if !s.phase(j, preflight, "preflight", 4, fmt.Sprintf("准备分发镜像到 %s", j.host.Name)) {
		return cancelled, "镜像分发已取消"
	}
	logFn := func(line string) { s.log(j, line) }
	progressFn := func(stage string, pct float64, msg string) {
		stateName := running
		if stage == verifying {
			stateName = verifying
		} else if stage == preflight {
			stateName = preflight
		}
		s.phase(j, stateName, stage, pct, msg)
	}

	res, err := s.runRemoteDeploy(j.ctx, j.id, j.host, j.archivePath, j.expectedSha, logFn, progressFn)
	if err != nil {
		if j.ctx.Err() != nil {
			return cancelled, "镜像分发已取消"
		}
		return failed, faultMessageWithRedact(err, "远端镜像导入失败", j.redact)
	}

	s.mu.Lock()
	j.task.ImageRef = res.ImageRef
	j.task.ImageID = res.ImageID
	j.task.OutputBytes = res.OutputBytes
	j.task.OutputSha256 = res.OutputSha256
	s.mu.Unlock()
	return succeeded, fmt.Sprintf("已在 %s 成功导入镜像 %s", j.host.Name, res.ImageRef)
}

func (s *Service) cancelTask(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "镜像任务标识无效")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	j, ok := s.jobs[id]
	if !ok {
		st, err := s.taskByID(ctx, id)
		if err != nil {
			return err
		}
		if !isActiveState(st.State) {
			return rpc.Error("TASK_FINISHED", "该镜像任务已结束")
		}
		return rpc.Error("TASK_NOT_RUNNING", "该镜像任务未在活动队列中")
	}
	for i, queuedJob := range s.queue {
		if queuedJob == j {
			s.queue = append(s.queue[:i], s.queue[i+1:]...)
			delete(s.jobs, id)
			j.cancel()
			j.runtimeProxy = nil
			return s.transitionLocked(j, cancelled, cancelled, "镜像任务已取消", j.task.Percent)
		}
	}
	if j.task.State != cancelling {
		_ = s.transitionLocked(j, cancelling, cancelling, "正在取消镜像任务…", j.task.Percent)
	}
	j.cancel()
	return nil
}

func (s *Service) phase(j *job, stateName, stage string, pct float64, msg string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || j.ctx.Err() != nil || j.storeErr {
		return false
	}
	topic := "image.task.progress"
	if stateName != j.task.State {
		topic = "image.task.state"
	}
	if err := s.writeTransitionLocked(j, stateName, stage, msg, pct, topic); err != nil {
		j.storeErr = true
		return false
	}
	return true
}

func (s *Service) transitionLocked(j *job, stateName, stage, msg string, pct float64) error {
	return s.writeTransitionLocked(j, stateName, stage, msg, pct, "image.task.state")
}

func (s *Service) writeTransitionLocked(j *job, stateName, stage, msg string, pct float64, topic string) error {
	j.task.State = stateName
	j.task.Stage = stage
	j.task.Message = safeLineWithRedact(msg, 300, j.redact)
	j.task.Percent = pct
	j.task.UpdatedAt = now()
	j.task.Seq++
	if err := s.updateTask(context.Background(), j.task, j.persistPath); err != nil {
		return err
	}
	s.emitEvent(topic, j.task, j.task)
	return nil
}

func (s *Service) log(j *job, text string) {
	clean := safeLineWithRedact(text, 2000, j.redact)
	if clean == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if j.storeErr {
		return
	}
	j.task.Seq++
	at := now()
	j.task.UpdatedAt = at
	entry := TaskLog{Seq: j.task.Seq, Text: clean, At: at}
	if err := s.appendTaskLog(context.Background(), j.id, entry.Seq, entry.Text, entry.At); err != nil {
		j.storeErr = true
		return
	}
	s.emitEvent("image.task.log", j.task, entry)
}

func (s *Service) emitEvent(topic string, t Task, data any) {
	s.emit(rpc.Event{
		Topic:  topic,
		TaskID: t.ID,
		Seq:    t.Seq,
		Data:   data,
	})
}

func faultMessage(err error, fallback string) string {
	return faultMessageWithRedact(err, fallback, redactText)
}

func faultMessageWithRedact(err error, fallback string, redact func(string) string) string {
	var fault *rpc.Fault
	if errors.As(err, &fault) && fault.Message != "" {
		return safeLineWithRedact(fault.Message, 280, redact)
	}
	return fallback
}
