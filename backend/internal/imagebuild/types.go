// Package imagebuild inspects local applications, builds multi-arch Docker
// image archives via local or remote SSH Docker engines, and deploys them to
// trusted remote hosts.
package imagebuild

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	queued      = "queued"
	preflight   = "preflight"
	running     = "running"
	verifying   = "verifying"
	cancelling  = "cancelling"
	succeeded   = "succeeded"
	warning     = "succeeded_with_warning"
	failed      = "failed"
	cancelled   = "cancelled"
	interrupted = "interrupted"

	maxPending      = 64
	maxLogRows      = 5000
	logPage         = 200
	maxContextSize  = 2 << 30 // 2 GiB context safety cap
	maxContextEnts  = 40000
	maxID           = 128
	maxPortMappings = 32
)

var (
	validProjectKinds = map[string]bool{
		"java-jar":          true,
		"java-war":          true,
		"java-source":       true,
		"go-source":         true,
		"go-binary":         true,
		"node-backend":      true,
		"python-backend":    true,
		"frontend-static":   true,
		"frontend-source":   true,
		"custom-dockerfile": true,
	}
	imageNamePattern     = regexp.MustCompile(`^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?(?:/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$`)
	imageTagPattern      = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$`)
	baseImagePattern     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/@-]{0,255}$`)
	workDirPattern       = regexp.MustCompile(`^/[A-Za-z0-9._/-]{1,200}$`)
	timezonePattern      = regexp.MustCompile(`^[A-Za-z0-9_/+.-]{1,64}$`)
	contextNamePattern   = regexp.MustCompile(`^[A-Za-z0-9._-]{1,64}$`)
	envKeyPattern        = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,127}$`)
	relPathPattern       = regexp.MustCompile(`^[A-Za-z0-9._/@*+-]+(?:/[A-Za-z0-9._/@*+-]+)*$`)
	targetStagePattern   = regexp.MustCompile(`^[A-Za-z0-9._-]{1,128}$`)
	safeURLPattern       = regexp.MustCompile(`^[A-Za-z0-9._:/@,%+=-]{1,512}$`)
	containerNameCleanRe = regexp.MustCompile(`[^a-zA-Z0-9_.-]+`)
	imageHostnameRe      = regexp.MustCompile(`^(?:\[[0-9a-fA-F:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9._-]{0,253}[A-Za-z0-9])?)$`)
	imagePortRe          = regexp.MustCompile(`^[1-9][0-9]{0,4}$`)
	imageNoProxyRe       = regexp.MustCompile(`^[A-Za-z0-9.,:/*_\[\] -]*$`)
	imageMirrorSegmentRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

	redactPrivateKeyRe = regexp.MustCompile(`-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)`)
	redactURLCredsRe   = regexp.MustCompile(`(?i)(\b[a-z][a-z0-9+.-]*://)[^/\s@<>"']+@`)
	redactAuthHeaderRe = regexp.MustCompile(`(?i)(\b(?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:basic|bearer|digest)[ \t]+)[^\s,"';]+`)
	redactSecretKVRe   = regexp.MustCompile(`(?i)(\b(?:[\w-]*(?:password|passwd|passphrase|token|secret)|api[-_ ]?key)["']?\s*[:=]\s*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|[^\s,;&]+)`)
	secretKeyNameRe    = regexp.MustCompile(`(?i)(password|passwd|passphrase|token|secret|api[-_]?key|private[-_]?key|credential)`)
)

type EngineStatus struct {
	Available          bool     `json:"available"`
	Mode               string   `json:"mode"`
	HostID             string   `json:"hostId,omitempty"`
	ClientVersion      string   `json:"clientVersion,omitempty"`
	ServerVersion      string   `json:"serverVersion,omitempty"`
	DaemonOS           string   `json:"daemonOS,omitempty"`
	DaemonArch         string   `json:"daemonArch,omitempty"`
	BuildxAvailable    bool     `json:"buildxAvailable"`
	SupportedPlatforms []string `json:"supportedPlatforms"`
	CanUseSudo         bool     `json:"canUseSudo,omitempty"`
	DiskFreeMiB        int64    `json:"diskFreeMiB,omitempty"`
	Message            string   `json:"message"`
}

type EnvEntry struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type PortMapping struct {
	HostPort      int    `json:"hostPort,omitempty"`
	ContainerPort int    `json:"containerPort"`
	Protocol      string `json:"protocol,omitempty"`
}

type ImageBuildProxy struct {
	Mode       string `json:"mode"`
	HTTPProxy  string `json:"httpProxy,omitempty"`
	HTTPSProxy string `json:"httpsProxy,omitempty"`
	NoProxy    string `json:"noProxy,omitempty"`
}

type BuildSpec struct {
	ProjectKind       string           `json:"projectKind"`
	ImageName         string           `json:"imageName"`
	ImageTag          string           `json:"imageTag"`
	TargetArch        string           `json:"targetArch"`
	EngineMode        string           `json:"engineMode"`
	RemoteHostID      string           `json:"remoteHostId,omitempty"`
	ArchiveFormat     string           `json:"archiveFormat"`
	KeepRemoteImage   bool             `json:"keepRemoteImage,omitempty"`
	BaseImage         string           `json:"baseImage,omitempty"`
	BuilderImage      string           `json:"builderImage,omitempty"`
	Port              int              `json:"port,omitempty"`
	Ports             []PortMapping    `json:"ports,omitempty"`
	WorkDir           string           `json:"workDir,omitempty"`
	Timezone          string           `json:"timezone,omitempty"`
	JavaOpts          string           `json:"javaOpts,omitempty"`
	CatalinaOpts      string           `json:"catalinaOpts,omitempty"`
	WarContextPath    string           `json:"warContextPath,omitempty"`
	JavaBuildTool     string           `json:"javaBuildTool,omitempty"`
	JavaPackaging     string           `json:"javaPackaging,omitempty"`
	BuildCommand      string           `json:"buildCommand,omitempty"`
	ArtifactPattern   string           `json:"artifactPattern,omitempty"`
	GoMainPath        string           `json:"goMainPath,omitempty"`
	GoCgoEnabled      bool             `json:"goCgoEnabled,omitempty"`
	GoProxy           string           `json:"goProxy,omitempty"`
	PackageManager    string           `json:"packageManager,omitempty"`
	StartCommand      string           `json:"startCommand,omitempty"`
	StartArgs         string           `json:"startArgs,omitempty"`
	PythonDepsFile    string           `json:"pythonDepsFile,omitempty"`
	PipIndexUrl       string           `json:"pipIndexUrl,omitempty"`
	NpmRegistry       string           `json:"npmRegistry,omitempty"`
	FrontendOutputDir string           `json:"frontendOutputDir,omitempty"`
	SpaFallback       *bool            `json:"spaFallback,omitempty"`
	EnableGzip        *bool            `json:"enableGzip,omitempty"`
	DockerfilePath    string           `json:"dockerfilePath,omitempty"`
	DockerfileTarget  string           `json:"dockerfileTarget,omitempty"`
	Env               []EnvEntry       `json:"env,omitempty"`
	Proxy             *ImageBuildProxy `json:"proxy,omitempty"`
	RegistryMirror    string           `json:"registryMirror,omitempty"`
}

// MarshalJSON ensures a nil Ports slice is omitted (never emitted as JSON null,
// which the main-process validator rejects), while an explicit empty slice
// ([]PortMapping{}) is preserved as "ports":[] across RPC and SQLite round-trips.
func (s BuildSpec) MarshalJSON() ([]byte, error) {
	type buildSpecAlias BuildSpec
	if s.Ports != nil && len(s.Ports) == 0 {
		type buildSpecEmptyPorts struct {
			buildSpecAlias
			Ports []PortMapping `json:"ports"`
		}
		return json.Marshal(buildSpecEmptyPorts{
			buildSpecAlias: buildSpecAlias(s),
			Ports:          []PortMapping{},
		})
	}
	return json.Marshal(buildSpecAlias(s))
}

type HubRepoItem struct {
	Repository        string   `json:"repository"`
	Namespace         string   `json:"namespace"`
	Name              string   `json:"name"`
	Description       string   `json:"description"`
	IsOfficial        bool     `json:"isOfficial"`
	StarCount         int64    `json:"starCount"`
	PullCount         int64    `json:"pullCount"`
	Recommended       bool     `json:"recommended,omitempty"`
	RecommendedReason string   `json:"recommendedReason,omitempty"`
	SuggestedTags     []string `json:"suggestedTags,omitempty"`
}

type HubSearchResult struct {
	Query       string        `json:"query"`
	Source      string        `json:"source"`
	Warning     string        `json:"warning,omitempty"`
	TotalCount  int           `json:"totalCount"`
	Page        int           `json:"page"`
	HasMore     bool          `json:"hasMore"`
	Recommended []HubRepoItem `json:"recommended"`
	Items       []HubRepoItem `json:"items"`
}

type HubTagPlatform struct {
	OS           string `json:"os"`
	Architecture string `json:"architecture"`
	Variant      string `json:"variant,omitempty"`
	SizeBytes    int64  `json:"sizeBytes"`
	Digest       string `json:"digest,omitempty"`
}

type HubTagItem struct {
	Name               string           `json:"name"`
	FullRef            string           `json:"fullRef"`
	SizeBytes          int64            `json:"sizeBytes"`
	LastUpdated        string           `json:"lastUpdated"`
	Digest             string           `json:"digest,omitempty"`
	Platforms          []HubTagPlatform `json:"platforms"`
	SupportsTargetArch bool             `json:"supportsTargetArch"`
	ArchUnknown        bool             `json:"archUnknown,omitempty"`
}

type HubTagsResult struct {
	Repository string       `json:"repository"`
	Source     string       `json:"source"`
	Warning    string       `json:"warning,omitempty"`
	TotalCount int          `json:"totalCount"`
	Page       int          `json:"page"`
	HasMore    bool         `json:"hasMore"`
	Tags       []HubTagItem `json:"tags"`
}

type HubSearchParams struct {
	Query           string           `json:"query"`
	ProjectKind     string           `json:"projectKind"`
	Role            string           `json:"role"`
	DetectedRuntime string           `json:"detectedRuntime"`
	JavaBuildTool   string           `json:"javaBuildTool"`
	JavaPackaging   string           `json:"javaPackaging"`
	Page            int              `json:"page"`
	PageSize        int              `json:"pageSize"`
	Proxy           *ImageBuildProxy `json:"proxy"`
	ProxyPassword   string           `json:"proxyPassword"`
}

type HubTagsParams struct {
	Repository    string           `json:"repository"`
	Query         string           `json:"query"`
	TargetArch    string           `json:"targetArch"`
	Page          int              `json:"page"`
	PageSize      int              `json:"pageSize"`
	Proxy         *ImageBuildProxy `json:"proxy"`
	ProxyPassword string           `json:"proxyPassword"`
}

type SourceInspection struct {
	SourceName            string        `json:"sourceName"`
	IsDirectory           bool          `json:"isDirectory"`
	DetectedKind          string        `json:"detectedKind"`
	CandidateKinds        []string      `json:"candidateKinds"`
	HasDockerfile         bool          `json:"hasDockerfile"`
	DockerfilePath        string        `json:"dockerfilePath,omitempty"`
	DetectedArch          string        `json:"detectedArch,omitempty"`
	DetectedRuntime       string        `json:"detectedRuntime,omitempty"`
	DetectedEntrypoints   []string      `json:"detectedEntrypoints,omitempty"`
	FileCount             int           `json:"fileCount"`
	EstimatedBytes        int64         `json:"estimatedBytes"`
	SuggestedSpec         BuildSpec     `json:"suggestedSpec"`
	RecommendedBaseImages []HubRepoItem `json:"recommendedBaseImages,omitempty"`
	Warnings              []string      `json:"warnings"`
}

type BuildPreview struct {
	Dockerfile     string          `json:"dockerfile"`
	Dockerignore   string          `json:"dockerignore"`
	NginxConf      string          `json:"nginxConf,omitempty"`
	DockerRun      string          `json:"dockerRun"`
	DockerStop     string          `json:"dockerStop"`
	DockerStatus   string          `json:"dockerStatus"`
	DockerCompose  string          `json:"dockerCompose"`
	CustomAppDraft state.CustomApp `json:"customAppDraft"`
	Warnings       []string        `json:"warnings"`
}

type Task struct {
	ID            string     `json:"id"`
	Kind          string     `json:"kind"`
	State         string     `json:"state"`
	Stage         string     `json:"stage"`
	Percent       float64    `json:"percent"`
	Message       string     `json:"message"`
	CreatedAt     string     `json:"createdAt"`
	UpdatedAt     string     `json:"updatedAt"`
	Seq           int64      `json:"seq"`
	ImageRef      string     `json:"imageRef"`
	TargetArch    string     `json:"targetArch"`
	EngineMode    string     `json:"engineMode"`
	HostID        string     `json:"hostId,omitempty"`
	SourceName    string     `json:"sourceName,omitempty"`
	OutputName    string     `json:"outputName,omitempty"`
	OutputBytes   int64      `json:"outputBytes,omitempty"`
	OutputSha256  string     `json:"outputSha256,omitempty"`
	ImageID       string     `json:"imageId,omitempty"`
	ArchiveFormat string     `json:"archiveFormat,omitempty"`
	Spec          *BuildSpec `json:"spec,omitempty"`
}

type TaskLog struct {
	Seq  int64  `json:"seq"`
	Text string `json:"text"`
	At   string `json:"at"`
}

type BuildProfile struct {
	ID             string    `json:"id"`
	Name           string    `json:"name"`
	Description    string    `json:"description"`
	LastSourceName string    `json:"lastSourceName"`
	Spec           BuildSpec `json:"spec"`
	UpdatedAt      string    `json:"updatedAt,omitempty"`
}

func boolPtr(v bool) *bool { return &v }

func boolVal(p *bool, fallback bool) bool {
	if p == nil {
		return fallback
	}
	return *p
}

func validID(id string) bool {
	if len(id) == 0 || len(id) > maxID {
		return false
	}
	for _, c := range id {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || strings.ContainsRune("._:-", c)) {
			return false
		}
	}
	return true
}

func validState(s string) bool {
	switch s {
	case queued, preflight, running, verifying, cancelling, succeeded, warning, failed, cancelled, interrupted:
		return true
	default:
		return false
	}
}

func validTaskKind(k string) bool { return k == "build" || k == "deploy" }

func canonicalArch(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "amd64", "x86_64", "x64":
		return "amd64"
	case "arm64", "aarch64":
		return "arm64"
	default:
		return ""
	}
}

func canonicalOS(raw string) string {
	v := strings.ToLower(strings.TrimSpace(raw))
	if v == "win32" {
		return "windows"
	}
	return v
}

func singleLineSafe(s string, maxLen int) bool {
	if len(s) > maxLen {
		return false
	}
	for _, r := range s {
		if r == 0 || r == '\r' || r == '\n' || (r < 0x20 && r != '\t') || r == 0x7f {
			return false
		}
	}
	return true
}

func noShellInject(s string, maxLen int) bool {
	if !singleLineSafe(s, maxLen) {
		return false
	}
	for _, bad := range []string{"`", "$(", "${", ";", "&&", "||", "|", ">", "<"} {
		if strings.Contains(s, bad) {
			return false
		}
	}
	return true
}

func cleanRelPath(raw string) (string, bool) {
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", true
	}
	v = strings.ReplaceAll(v, "\\", "/")
	if strings.HasPrefix(v, "/") || strings.Contains(v, "..") || !relPathPattern.MatchString(v) {
		return "", false
	}
	cleaned := path.Clean(v)
	if cleaned == ".." || strings.HasPrefix(cleaned, "../") || strings.HasPrefix(cleaned, "/") {
		return "", false
	}
	return cleaned, true
}

func validLocalPath(p string) bool {
	if strings.TrimSpace(p) == "" || len(p) > 4096 || strings.ContainsRune(p, 0) || !filepath.IsAbs(p) {
		return false
	}
	if runtime.GOOS == "windows" {
		canonical := filepath.ToSlash(p)
		if strings.HasPrefix(canonical, "//./") || strings.HasPrefix(canonical, "//?/") {
			return false
		}
	}
	clean := filepath.Clean(p)
	return filepath.Dir(clean) != clean
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

func sanitizeImageName(raw string) string {
	base := strings.ToLower(strings.TrimSpace(raw))
	for _, suffix := range []string{".jar", ".war", ".go", ".py", ".tar.gz", ".tar", ".exe", ".bin"} {
		base = strings.TrimSuffix(base, suffix)
	}
	var b strings.Builder
	prevSep := true
	for _, r := range base {
		switch {
		case r >= 'a' && r <= 'z', r >= '0' && r <= '9':
			b.WriteRune(r)
			prevSep = false
		case r == '-' || r == '_' || r == '.':
			if !prevSep {
				b.WriteRune('-')
				prevSep = true
			}
		default:
			if !prevSep {
				b.WriteRune('-')
				prevSep = true
			}
		}
	}
	out := strings.Trim(b.String(), "-._")
	if out == "" || !imageNamePattern.MatchString(out) {
		return "relaydock-app"
	}
	if len(out) > 64 {
		out = strings.Trim(out[:64], "-._")
	}
	if out == "" {
		return "relaydock-app"
	}
	return out
}

func sanitizeContainerName(imageName string) string {
	last := imageName
	if idx := strings.LastIndex(last, "/"); idx >= 0 {
		last = last[idx+1:]
	}
	name := strings.Trim(containerNameCleanRe.ReplaceAllString(last, "-"), "-._")
	if name == "" {
		return "relaydock-app"
	}
	return name
}

func imageRefOf(spec BuildSpec) string {
	return spec.ImageName + ":" + spec.ImageTag
}

func defaultPortForKind(kind string) int {
	switch kind {
	case "frontend-static", "frontend-source":
		return 80
	case "node-backend":
		return 3000
	case "python-backend":
		return 8000
	default:
		return 8080
	}
}

func defaultPortMappings(port int) []PortMapping {
	return []PortMapping{{HostPort: port, ContainerPort: port, Protocol: "tcp"}}
}

// resolvePortMappings returns effective port mappings for Dockerfile, nginx.conf,
// docker run, and docker-compose.yml generation:
//   - len(spec.Ports) > 0: use normalized spec.Ports entries
//   - spec.Ports != nil && len(spec.Ports) == 0: explicit 0 port mappings
//   - spec.Ports == nil && spec.Port > 0: legacy single-port compatibility
//   - spec.Ports == nil && spec.Port == 0: project-kind default single port
func resolvePortMappings(spec BuildSpec) []PortMapping {
	if spec.Ports != nil {
		if len(spec.Ports) == 0 {
			return []PortMapping{}
		}
		out := make([]PortMapping, len(spec.Ports))
		for i, p := range spec.Ports {
			hostPort := p.HostPort
			if hostPort == 0 {
				hostPort = p.ContainerPort
			}
			proto := strings.ToLower(strings.TrimSpace(p.Protocol))
			if proto == "" {
				proto = "tcp"
			}
			out[i] = PortMapping{
				HostPort:      hostPort,
				ContainerPort: p.ContainerPort,
				Protocol:      proto,
			}
		}
		return out
	}
	port := spec.Port
	if port <= 0 {
		port = defaultPortForKind(spec.ProjectKind)
	}
	return defaultPortMappings(port)
}

func validateSpec(spec *BuildSpec) error {
	spec.ProjectKind = strings.TrimSpace(spec.ProjectKind)
	if !validProjectKinds[spec.ProjectKind] {
		return rpc.Error("BAD_PARAMS", "不支持的应用项目类型")
	}
	spec.ImageName = strings.TrimSpace(spec.ImageName)
	if len(spec.ImageName) == 0 || len(spec.ImageName) > 255 || !imageNamePattern.MatchString(spec.ImageName) {
		return rpc.Error("BAD_PARAMS", "镜像名称格式无效（仅支持小写字母、数字及 ._-/ 分隔符）")
	}
	spec.ImageTag = strings.TrimSpace(spec.ImageTag)
	if !imageTagPattern.MatchString(spec.ImageTag) {
		return rpc.Error("BAD_PARAMS", "镜像标签格式无效（仅支持字母、数字及 ._-）")
	}
	spec.TargetArch = canonicalArch(spec.TargetArch)
	if spec.TargetArch != "amd64" && spec.TargetArch != "arm64" {
		return rpc.Error("BAD_PARAMS", "目标架构仅支持 amd64 或 arm64")
	}
	spec.EngineMode = strings.TrimSpace(spec.EngineMode)
	if spec.EngineMode != "local" && spec.EngineMode != "remote" {
		return rpc.Error("BAD_PARAMS", "构建引擎仅支持 local 或 remote")
	}
	spec.RemoteHostID = strings.TrimSpace(spec.RemoteHostID)
	if spec.EngineMode == "remote" && !validID(spec.RemoteHostID) {
		return rpc.Error("BAD_PARAMS", "使用远端 Docker 构建时必须选择有效的远端主机")
	}
	if spec.EngineMode == "local" {
		spec.RemoteHostID = ""
		spec.KeepRemoteImage = false
	}
	spec.ArchiveFormat = strings.TrimSpace(spec.ArchiveFormat)
	if spec.ArchiveFormat != "tar.gz" && spec.ArchiveFormat != "tar" {
		return rpc.Error("BAD_PARAMS", "导出格式仅支持 tar.gz 或 tar")
	}
	spec.BaseImage = strings.TrimSpace(spec.BaseImage)
	if spec.BaseImage != "" && !baseImagePattern.MatchString(spec.BaseImage) {
		return rpc.Error("BAD_PARAMS", "基础镜像名称格式无效")
	}
	spec.BuilderImage = strings.TrimSpace(spec.BuilderImage)
	if spec.BuilderImage != "" && !baseImagePattern.MatchString(spec.BuilderImage) {
		return rpc.Error("BAD_PARAMS", "构建阶段基础镜像名称格式无效")
	}
	if spec.Port < 0 || spec.Port > 65535 {
		return rpc.Error("BAD_PARAMS", "服务端口范围须为 1-65535")
	}
	if len(spec.Ports) > maxPortMappings {
		return rpc.Error("BAD_PARAMS", "端口映射数量不能超过 32 组")
	}
	if spec.Ports != nil {
		type hostBinding struct {
			hostPort int
			protocol string
		}
		seenBindings := make(map[hostBinding]bool, len(spec.Ports))
		for i := range spec.Ports {
			p := spec.Ports[i]
			if p.ContainerPort < 1 || p.ContainerPort > 65535 {
				return rpc.Error("BAD_PARAMS", "容器端口范围须为 1-65535")
			}
			if p.HostPort < 0 || p.HostPort > 65535 {
				return rpc.Error("BAD_PARAMS", "宿主机端口范围须为 1-65535")
			}
			proto := strings.ToLower(strings.TrimSpace(p.Protocol))
			if proto == "" {
				proto = "tcp"
			}
			if proto != "tcp" && proto != "udp" {
				return rpc.Error("BAD_PARAMS", "端口协议仅支持 tcp 或 udp")
			}
			effectiveHostPort := p.HostPort
			if effectiveHostPort == 0 {
				effectiveHostPort = p.ContainerPort
			}
			binding := hostBinding{hostPort: effectiveHostPort, protocol: proto}
			if seenBindings[binding] {
				return rpc.Error("BAD_PARAMS", fmt.Sprintf("宿主机端口 %d/%s 存在重复映射冲突", effectiveHostPort, proto))
			}
			seenBindings[binding] = true
			spec.Ports[i].Protocol = proto
		}
		if len(spec.Ports) > 0 {
			spec.Port = spec.Ports[0].ContainerPort
		} else {
			spec.Port = 0
		}
	}
	spec.WorkDir = strings.TrimSpace(spec.WorkDir)
	if spec.WorkDir != "" && (!workDirPattern.MatchString(spec.WorkDir) || strings.Contains(spec.WorkDir, "..")) {
		return rpc.Error("BAD_PARAMS", "容器工作目录必须是合法的绝对路径")
	}
	spec.Timezone = strings.TrimSpace(spec.Timezone)
	if spec.Timezone != "" && !timezonePattern.MatchString(spec.Timezone) {
		return rpc.Error("BAD_PARAMS", "时区格式无效（例如 Asia/Shanghai）")
	}
	spec.JavaOpts = strings.TrimSpace(spec.JavaOpts)
	if !noShellInject(spec.JavaOpts, 1024) {
		return rpc.Error("BAD_PARAMS", "JAVA_OPTS 包含不安全或非法字符")
	}
	spec.CatalinaOpts = strings.TrimSpace(spec.CatalinaOpts)
	if !noShellInject(spec.CatalinaOpts, 1024) {
		return rpc.Error("BAD_PARAMS", "CATALINA_OPTS 包含不安全或非法字符")
	}
	spec.WarContextPath = strings.TrimSpace(spec.WarContextPath)
	if spec.WarContextPath != "" && !contextNamePattern.MatchString(spec.WarContextPath) {
		return rpc.Error("BAD_PARAMS", "WAR 上下文路径仅支持字母、数字及 ._-（默认 ROOT）")
	}
	spec.JavaBuildTool = strings.TrimSpace(spec.JavaBuildTool)
	if spec.JavaBuildTool != "" && spec.JavaBuildTool != "maven" && spec.JavaBuildTool != "gradle" {
		return rpc.Error("BAD_PARAMS", "Java 构建工具仅支持 maven 或 gradle")
	}
	spec.JavaPackaging = strings.TrimSpace(spec.JavaPackaging)
	if spec.JavaPackaging != "" && spec.JavaPackaging != "jar" && spec.JavaPackaging != "war" {
		return rpc.Error("BAD_PARAMS", "Java 打包产物类型仅支持 jar 或 war")
	}
	spec.BuildCommand = strings.TrimSpace(spec.BuildCommand)
	if !singleLineSafe(spec.BuildCommand, 1024) {
		return rpc.Error("BAD_PARAMS", "构建命令须为单行有效文本")
	}
	var ok bool
	if spec.ArtifactPattern, ok = cleanRelPath(spec.ArtifactPattern); !ok {
		return rpc.Error("BAD_PARAMS", "构建产物匹配路径无效")
	}
	if spec.GoMainPath, ok = cleanRelPath(spec.GoMainPath); !ok {
		return rpc.Error("BAD_PARAMS", "Go 入口路径须为项目内相对路径")
	}
	spec.GoProxy = strings.TrimSpace(spec.GoProxy)
	if spec.GoProxy != "" && !safeURLPattern.MatchString(spec.GoProxy) {
		return rpc.Error("BAD_PARAMS", "GOPROXY 格式无效")
	}
	spec.PackageManager = strings.TrimSpace(spec.PackageManager)
	if spec.PackageManager != "" && spec.PackageManager != "npm" && spec.PackageManager != "pnpm" && spec.PackageManager != "yarn" {
		return rpc.Error("BAD_PARAMS", "包管理器仅支持 npm、pnpm 或 yarn")
	}
	spec.StartCommand = strings.TrimSpace(spec.StartCommand)
	if !singleLineSafe(spec.StartCommand, 1024) {
		return rpc.Error("BAD_PARAMS", "启动命令须为单行有效文本")
	}
	spec.StartArgs = strings.TrimSpace(spec.StartArgs)
	if !noShellInject(spec.StartArgs, 1024) {
		return rpc.Error("BAD_PARAMS", "启动参数包含不安全或非法字符")
	}
	if spec.PythonDepsFile, ok = cleanRelPath(spec.PythonDepsFile); !ok {
		return rpc.Error("BAD_PARAMS", "Python 依赖文件路径无效")
	}
	spec.PipIndexUrl = strings.TrimSpace(spec.PipIndexUrl)
	if spec.PipIndexUrl != "" && !safeURLPattern.MatchString(spec.PipIndexUrl) {
		return rpc.Error("BAD_PARAMS", "PIP 镜像源地址格式无效")
	}
	spec.NpmRegistry = strings.TrimSpace(spec.NpmRegistry)
	if spec.NpmRegistry != "" && !safeURLPattern.MatchString(spec.NpmRegistry) {
		return rpc.Error("BAD_PARAMS", "NPM 镜像源地址格式无效")
	}
	if spec.FrontendOutputDir, ok = cleanRelPath(spec.FrontendOutputDir); !ok {
		return rpc.Error("BAD_PARAMS", "前端构建输出目录路径无效")
	}
	if spec.DockerfilePath, ok = cleanRelPath(spec.DockerfilePath); !ok {
		return rpc.Error("BAD_PARAMS", "Dockerfile 路径须为项目内相对路径")
	}
	spec.DockerfileTarget = strings.TrimSpace(spec.DockerfileTarget)
	if spec.DockerfileTarget != "" && !targetStagePattern.MatchString(spec.DockerfileTarget) {
		return rpc.Error("BAD_PARAMS", "Dockerfile target 阶段名格式无效")
	}
	if len(spec.Env) > 64 {
		return rpc.Error("BAD_PARAMS", "环境变量数量不能超过 64 项")
	}
	seenEnv := make(map[string]bool, len(spec.Env))
	for i := range spec.Env {
		k := strings.TrimSpace(spec.Env[i].Key)
		v := spec.Env[i].Value
		if !envKeyPattern.MatchString(k) || !singleLineSafe(v, 2048) {
			return rpc.Error("BAD_PARAMS", fmt.Sprintf("环境变量 %q 格式无效", k))
		}
		if seenEnv[k] {
			return rpc.Error("BAD_PARAMS", fmt.Sprintf("环境变量 %q 重复定义", k))
		}
		seenEnv[k] = true
		spec.Env[i].Key = k
	}
	if err := validateProxySpec(spec.Proxy); err != nil {
		return err
	}
	mirror, err := normalizeRegistryMirror(spec.RegistryMirror)
	if err != nil {
		return err
	}
	spec.RegistryMirror = mirror
	return nil
}

func hasControlChar(s string) bool {
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
			return true
		}
	}
	return false
}

func isValidHostPort(hostPort string) bool {
	if hostPort == "" || strings.HasSuffix(hostPort, ":") {
		return false
	}
	var host, portText string
	if strings.HasPrefix(hostPort, "[") {
		end := strings.Index(hostPort, "]")
		if end <= 1 {
			return false
		}
		ipLiteral := hostPort[1:end]
		if addr, err := netip.ParseAddr(ipLiteral); err != nil || !addr.Is6() {
			return false
		}
		host = hostPort[:end+1]
		rest := hostPort[end+1:]
		if rest != "" {
			if !strings.HasPrefix(rest, ":") {
				return false
			}
			portText = rest[1:]
			if !imagePortRe.MatchString(portText) {
				return false
			}
		}
	} else {
		if colon := strings.Index(hostPort, ":"); colon >= 0 {
			if strings.Index(hostPort[colon+1:], ":") >= 0 {
				return false
			}
			host = hostPort[:colon]
			portText = hostPort[colon+1:]
			if !imagePortRe.MatchString(portText) {
				return false
			}
		} else {
			host = hostPort
		}
	}
	if host == "" || strings.Contains(host, "..") || !imageHostnameRe.MatchString(host) {
		return false
	}
	if portText != "" {
		p, err := strconv.Atoi(portText)
		if err != nil || p < 1 || p > 65535 {
			return false
		}
	}
	parsed, err := url.Parse("https://" + hostPort)
	if err != nil || parsed == nil || parsed.Scheme != "https" || parsed.User != nil ||
		parsed.Hostname() == "" || parsed.Path != "" || parsed.RawQuery != "" || parsed.Fragment != "" {
		return false
	}
	return true
}

func parseProxyURL(raw string) (*url.URL, error) {
	bad := rpc.Error("IMAGE_PROXY_INVALID", "代理地址格式无效；仅支持 http/https/socks5/socks5h，可带用户名但严禁在 URL 中嵌入密码或路径")
	if len(raw) > 2048 || hasControlChar(raw) {
		return nil, bad
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return nil, nil
	}
	if strings.ContainsAny(trimmed, " \t\r\n\\?#") {
		return nil, bad
	}
	schemePart, rest, hasScheme := strings.Cut(trimmed, "://")
	if !hasScheme || schemePart == "" {
		return nil, bad
	}
	scheme := strings.ToLower(schemePart)
	if scheme != "http" && scheme != "https" && scheme != "socks5" && scheme != "socks5h" {
		return nil, bad
	}
	authority, trailingPath := rest, ""
	if slash := strings.Index(rest, "/"); slash >= 0 {
		authority = rest[:slash]
		trailingPath = rest[slash:]
	}
	if authority == "" || (trailingPath != "" && trailingPath != "/") {
		return nil, bad
	}
	hostPort := authority
	if at := strings.Index(authority, "@"); at >= 0 {
		// Reject multiple '@', empty username ('@host'), or embedded password ('u:p@', 'u:@', ':p@').
		if strings.Index(authority[at+1:], "@") >= 0 {
			return nil, bad
		}
		userinfo := authority[:at]
		if userinfo == "" || len(userinfo) > 256 || strings.Contains(userinfo, ":") {
			return nil, bad
		}
		hostPort = authority[at+1:]
	}
	if !isValidHostPort(hostPort) {
		return nil, bad
	}
	u, err := url.Parse(trimmed)
	if err != nil || u == nil || u.Hostname() == "" || u.Opaque != "" || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
		return nil, bad
	}
	if u.Path != "" && u.Path != "/" {
		return nil, bad
	}
	if u.User != nil {
		if _, set := u.User.Password(); set || u.User.Username() == "" || len(u.User.Username()) > 256 {
			return nil, bad
		}
	}
	u.Scheme = scheme
	u.Host = strings.ToLower(hostPort)
	u.Path, u.RawPath = "", ""
	return u, nil
}

func normalizeRegistryMirror(raw string) (string, error) {
	bad := rpc.Error("IMAGE_MIRROR_INVALID", "镜像仓库加速前缀无效，请填写合法的域名或 HTTPS 前缀（不含凭据、空白、查询参数与 http://）")
	if len(raw) > 512 || hasControlChar(raw) {
		return "", bad
	}
	v := strings.TrimSpace(raw)
	if v == "" {
		return "", nil
	}
	if strings.ContainsAny(v, " \t\r\n@\\?#") {
		return "", bad
	}
	if strings.Contains(v, "://") {
		if !strings.HasPrefix(strings.ToLower(v), "https://") {
			return "", bad
		}
		v = v[len("https://"):]
	}
	if v == "" || strings.HasPrefix(v, "/") {
		return "", bad
	}
	hostPort, rawPrefix := v, ""
	if slash := strings.Index(v, "/"); slash >= 0 {
		hostPort = v[:slash]
		rawPrefix = v[slash+1:]
	}
	if !isValidHostPort(hostPort) {
		return "", bad
	}
	hostPort = strings.ToLower(hostPort)
	if rawPrefix == "" {
		return hostPort, nil
	}
	if strings.HasPrefix(rawPrefix, "/") {
		return "", bad
	}
	prefix := strings.TrimSuffix(rawPrefix, "/")
	if prefix == "" {
		return hostPort, nil
	}
	for _, seg := range strings.Split(prefix, "/") {
		if seg == "" || strings.Contains(seg, "..") || !imageMirrorSegmentRe.MatchString(seg) {
			return "", bad
		}
	}
	return hostPort + "/" + strings.ToLower(prefix), nil
}

func validateProxySpec(p *ImageBuildProxy) error {
	if p == nil {
		return nil
	}
	mode := strings.TrimSpace(p.Mode)
	if mode != "none" && mode != "system" && mode != "custom" {
		return rpc.Error("IMAGE_PROXY_INVALID", "代理模式仅支持 none、system 或 custom")
	}
	p.Mode = mode
	httpU, err := parseProxyURL(p.HTTPProxy)
	if err != nil {
		return err
	}
	httpsU, err := parseProxyURL(p.HTTPSProxy)
	if err != nil {
		return err
	}
	if httpU != nil {
		p.HTTPProxy = httpU.String()
	} else {
		p.HTTPProxy = ""
	}
	if httpsU != nil {
		p.HTTPSProxy = httpsU.String()
	} else {
		p.HTTPSProxy = ""
	}
	if len(p.NoProxy) > 2048 || hasControlChar(p.NoProxy) {
		return rpc.Error("IMAGE_PROXY_INVALID", "NO_PROXY 格式无效或包含非法字符")
	}
	noProxy := strings.TrimSpace(p.NoProxy)
	if !imageNoProxyRe.MatchString(noProxy) {
		return rpc.Error("IMAGE_PROXY_INVALID", "NO_PROXY 格式无效或包含非法字符")
	}
	p.NoProxy = noProxy
	return nil
}

func validateBuildProxyInput(p *ImageBuildProxy, proxyPassword string) error {
	if len(proxyPassword) > 4096 || hasControlChar(proxyPassword) {
		return rpc.Error("IMAGE_PROXY_INVALID", "代理密码格式无效或长度超限")
	}
	mode := "none"
	if p != nil && p.Mode != "" {
		mode = p.Mode
	}
	if mode != "custom" {
		if proxyPassword != "" {
			return rpc.Error("IMAGE_PROXY_INVALID", "一次性代理密码仅适用于自定义代理模式，系统代理密码请在「系统设置」中管理")
		}
		return nil
	}
	if p == nil || (p.HTTPProxy == "" && p.HTTPSProxy == "") {
		return rpc.Error("IMAGE_PROXY_INVALID", "自定义代理模式至少需要填写 HTTP 代理或 HTTPS 代理地址")
	}
	httpU, err := parseProxyURL(p.HTTPProxy)
	if err != nil {
		return err
	}
	httpsU, err := parseProxyURL(p.HTTPSProxy)
	if err != nil {
		return err
	}
	if proxyPassword != "" {
		hasUser := (httpU != nil && httpU.User != nil && httpU.User.Username() != "") ||
			(httpsU != nil && httpsU.User != nil && httpsU.User.Username() != "")
		if !hasUser {
			return rpc.Error("IMAGE_PROXY_INVALID", "填写代理密码时，代理地址必须显式包含用户名（如 http://user@host:port）")
		}
	}
	return nil
}

func isLoopbackHost(host string) bool {
	h := strings.ToLower(strings.Trim(strings.TrimSpace(host), "[]"))
	if h == "" {
		return false
	}
	if h == "localhost" || h == "0.0.0.0" || h == "::" || h == "::1" {
		return true
	}
	if ip, err := netip.ParseAddr(h); err == nil {
		return ip.IsLoopback() || ip.IsUnspecified()
	}
	return false
}

func cloneURL(u *url.URL) *url.URL {
	if u == nil {
		return nil
	}
	cp := *u
	if u.User != nil {
		if pw, ok := u.User.Password(); ok {
			cp.User = url.UserPassword(u.User.Username(), pw)
		} else {
			cp.User = url.User(u.User.Username())
		}
	}
	return &cp
}

// runtimeProxyConfig holds resolved proxy URLs (including in-memory credentials)
// solely for the duration of a single build task. It must never be JSON-encoded,
// persisted to SQLite, or emitted in RPC events.
type runtimeProxyConfig struct {
	Mode       string
	HTTPProxy  *url.URL
	HTTPSProxy *url.URL
	NoProxy    string
	Secrets    []string
}

func buildCustomRuntimeProxy(p *ImageBuildProxy, proxyPassword string) (*runtimeProxyConfig, error) {
	if err := validateBuildProxyInput(p, proxyPassword); err != nil {
		return nil, err
	}
	httpU, err := parseProxyURL(p.HTTPProxy)
	if err != nil {
		return nil, err
	}
	httpsU, err := parseProxyURL(p.HTTPSProxy)
	if err != nil {
		return nil, err
	}
	if httpsU == nil && httpU != nil {
		httpsU = cloneURL(httpU)
	}
	if proxyPassword != "" {
		if httpU != nil && httpU.User != nil && httpU.User.Username() != "" {
			httpU.User = url.UserPassword(httpU.User.Username(), proxyPassword)
		}
		if httpsU != nil && httpsU.User != nil && httpsU.User.Username() != "" {
			httpsU.User = url.UserPassword(httpsU.User.Username(), proxyPassword)
		}
	}
	cfg := &runtimeProxyConfig{
		Mode:       "custom",
		HTTPProxy:  httpU,
		HTTPSProxy: httpsU,
		NoProxy:    p.NoProxy,
	}
	cfg.Secrets = collectProxySecrets(cfg, proxyPassword)
	return cfg, nil
}

func buildSystemRuntimeProxy(sysURL *url.URL, noProxy string) *runtimeProxyConfig {
	if sysURL == nil {
		return nil
	}
	cfg := &runtimeProxyConfig{
		Mode:       "system",
		HTTPProxy:  cloneURL(sysURL),
		HTTPSProxy: cloneURL(sysURL),
		NoProxy:    strings.TrimSpace(noProxy),
	}
	cfg.Secrets = collectProxySecrets(cfg, "")
	return cfg
}

func (c *runtimeProxyConfig) Active() bool {
	return c != nil && (c.HTTPProxy != nil || c.HTTPSProxy != nil)
}

func (c *runtimeProxyConfig) HasPassword() bool {
	if c == nil {
		return false
	}
	for _, u := range []*url.URL{c.HTTPProxy, c.HTTPSProxy} {
		if u != nil && u.User != nil {
			if pw, ok := u.User.Password(); ok && pw != "" {
				return true
			}
		}
	}
	return false
}

func (c *runtimeProxyConfig) IsLoopback() bool {
	if c == nil {
		return false
	}
	for _, u := range []*url.URL{c.HTTPProxy, c.HTTPSProxy} {
		if u != nil && isLoopbackHost(u.Hostname()) {
			return true
		}
	}
	return false
}

func (c *runtimeProxyConfig) AllProxyURL() *url.URL {
	if c == nil {
		return nil
	}
	for _, u := range []*url.URL{c.HTTPSProxy, c.HTTPProxy} {
		if u != nil && (u.Scheme == "socks5" || u.Scheme == "socks5h") {
			return u
		}
	}
	return nil
}

func redactProxyURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	cp := cloneURL(u)
	if cp.User != nil {
		cp.User = url.User(cp.User.Username())
	}
	return cp.String()
}

func (c *runtimeProxyConfig) RedactedSummary() string {
	if !c.Active() {
		return "未启用"
	}
	parts := make([]string, 0, 3)
	if c.HTTPProxy != nil {
		parts = append(parts, "HTTP="+redactProxyURL(c.HTTPProxy))
	}
	if c.HTTPSProxy != nil && (c.HTTPProxy == nil || redactProxyURL(c.HTTPSProxy) != redactProxyURL(c.HTTPProxy)) {
		parts = append(parts, "HTTPS="+redactProxyURL(c.HTTPSProxy))
	}
	if c.NoProxy != "" {
		parts = append(parts, "NO_PROXY="+c.NoProxy)
	}
	return strings.Join(parts, ", ")
}

func rewriteURLHostIfLoopback(u *url.URL, replacementHost string) *url.URL {
	if u == nil {
		return nil
	}
	cp := cloneURL(u)
	if replacementHost == "" || !isLoopbackHost(cp.Hostname()) {
		return cp
	}
	if port := cp.Port(); port != "" {
		cp.Host = net.JoinHostPort(replacementHost, port)
	} else {
		cp.Host = replacementHost
	}
	return cp
}

// buildArgEnvEntries returns environment variable KEY=VALUE pairs (for cmd.Env
// or a 0600 env file) and the matching key-only names for --build-arg KEY.
func (c *runtimeProxyConfig) buildArgEnvEntries(rewriteLoopbackHost string) (envPairs []string, argNames []string) {
	if !c.Active() {
		return nil, nil
	}
	add := func(upper, lower, val string) {
		if val == "" {
			return
		}
		envPairs = append(envPairs, upper+"="+val, lower+"="+val)
		argNames = append(argNames, upper, lower)
	}
	if c.HTTPProxy != nil {
		u := rewriteURLHostIfLoopback(c.HTTPProxy, rewriteLoopbackHost)
		add("HTTP_PROXY", "http_proxy", u.String())
	}
	if c.HTTPSProxy != nil {
		u := rewriteURLHostIfLoopback(c.HTTPSProxy, rewriteLoopbackHost)
		add("HTTPS_PROXY", "https_proxy", u.String())
	}
	if allU := c.AllProxyURL(); allU != nil {
		u := rewriteURLHostIfLoopback(allU, rewriteLoopbackHost)
		add("ALL_PROXY", "all_proxy", u.String())
	}
	if c.NoProxy != "" {
		add("NO_PROXY", "no_proxy", c.NoProxy)
	}
	return envPairs, argNames
}

func userinfoEscapePassword(pw string) string {
	u := &url.URL{User: url.UserPassword("u", pw)}
	if after, ok := strings.CutPrefix(u.User.String(), "u:"); ok {
		return after
	}
	return pw
}

func collectProxySecrets(cfg *runtimeProxyConfig, extraPassword string) []string {
	seen := make(map[string]bool)
	var out []string
	add := func(s string) {
		if s == "" || seen[s] {
			return
		}
		seen[s] = true
		out = append(out, s)
	}
	addPassword := func(user, pw string) {
		if pw == "" {
			return
		}
		add(pw)
		add(url.QueryEscape(pw))
		add(url.PathEscape(pw))
		add(userinfoEscapePassword(pw))
		if user != "" {
			add(base64.StdEncoding.EncodeToString([]byte(user + ":" + pw)))
		}
	}
	addPassword("", extraPassword)
	if cfg != nil {
		for _, u := range []*url.URL{cfg.HTTPProxy, cfg.HTTPSProxy} {
			if u != nil && u.User != nil {
				if pw, ok := u.User.Password(); ok && pw != "" {
					addPassword(u.User.Username(), pw)
				}
			}
		}
	}
	slices.SortFunc(out, func(a, b string) int {
		if len(a) != len(b) {
			return len(b) - len(a)
		}
		return strings.Compare(a, b)
	})
	return out
}

func newTaskRedactor(secrets ...string) func(string) string {
	var variants []string
	seen := make(map[string]bool)
	add := func(s string) {
		if s == "" || seen[s] {
			return
		}
		seen[s] = true
		variants = append(variants, s)
	}
	for _, s := range secrets {
		if s == "" {
			continue
		}
		add(s)
		add(url.QueryEscape(s))
		add(url.PathEscape(s))
		add(userinfoEscapePassword(s))
	}
	if len(variants) == 0 {
		return redactText
	}
	slices.SortFunc(variants, func(a, b string) int {
		if len(a) != len(b) {
			return len(b) - len(a)
		}
		return strings.Compare(a, b)
	})
	pairs := make([]string, 0, len(variants)*2)
	for _, v := range variants {
		pairs = append(pairs, v, "[已脱敏]")
	}
	replacer := strings.NewReplacer(pairs...)
	return func(text string) string {
		return redactText(replacer.Replace(text))
	}
}

func redactText(text string) string {
	out := redactPrivateKeyRe.ReplaceAllString(text, "[私钥已脱敏]")
	out = redactURLCredsRe.ReplaceAllString(out, "$1[已脱敏]@")
	out = redactAuthHeaderRe.ReplaceAllString(out, "$1[已脱敏]")
	out = redactSecretKVRe.ReplaceAllString(out, "$1[已脱敏]")
	return out
}

// sanitizeSpecForStorage strips sensitive environment values before writing
// durable task snapshots or profiles to SQLite.
func sanitizeSpecForStorage(spec BuildSpec) BuildSpec {
	cloned := spec
	if spec.Ports != nil {
		cloned.Ports = make([]PortMapping, len(spec.Ports))
		copy(cloned.Ports, spec.Ports)
	}
	if len(spec.Env) > 0 {
		cloned.Env = make([]EnvEntry, len(spec.Env))
		for i, entry := range spec.Env {
			v := redactText(entry.Value)
			if secretKeyNameRe.MatchString(entry.Key) && v != "" {
				v = ""
			}
			cloned.Env[i] = EnvEntry{Key: entry.Key, Value: v}
		}
	}
	if spec.Proxy != nil {
		p := *spec.Proxy
		if u, err := parseProxyURL(p.HTTPProxy); err == nil && u != nil {
			p.HTTPProxy = redactProxyURL(u)
		} else {
			p.HTTPProxy = redactText(p.HTTPProxy)
		}
		if u, err := parseProxyURL(p.HTTPSProxy); err == nil && u != nil {
			p.HTTPSProxy = redactProxyURL(u)
		} else {
			p.HTTPSProxy = redactText(p.HTTPSProxy)
		}
		p.NoProxy = redactText(p.NoProxy)
		cloned.Proxy = &p
	}
	cloned.RegistryMirror = redactText(cloned.RegistryMirror)
	cloned.GoProxy = redactText(cloned.GoProxy)
	cloned.PipIndexUrl = redactText(cloned.PipIndexUrl)
	cloned.NpmRegistry = redactText(cloned.NpmRegistry)
	return cloned
}

func safeLine(text string, limit int) string {
	return safeLineWithRedact(text, limit, redactText)
}

func safeLineWithRedact(text string, limit int, redact func(string) string) string {
	if redact == nil {
		redact = redactText
	}
	clean := strings.TrimSpace(redact(text))
	clean = strings.ReplaceAll(clean, "\r", "")
	if len(clean) > limit {
		return clean[:limit] + "…"
	}
	return clean
}
