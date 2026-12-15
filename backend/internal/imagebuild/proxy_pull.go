package imagebuild

import (
	"archive/tar"
	"bufio"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxOCIManifestBytes = 16 << 20 // 16 MiB manifest/config limit
	maxOCILayerBytes    = 4 << 30  // 4 GiB per-layer safety limit
	maxOCIRedirects     = 10       // redirect hop limit
	ociPullHTTPTimeout  = 20 * time.Minute
	ociTokenHTTPTimeout = 30 * time.Second

	mediaTypeOCIImageIndex      = "application/vnd.oci.image.index.v1+json"
	mediaTypeOCIImageManifest   = "application/vnd.oci.image.manifest.v1+json"
	mediaTypeDockerManifestList = "application/vnd.docker.distribution.manifest.list.v2+json"
	mediaTypeDockerManifestV2   = "application/vnd.docker.distribution.manifest.v2+json"
	ociManifestAcceptHeader     = mediaTypeOCIImageIndex + ", " + mediaTypeDockerManifestList + ", " + mediaTypeOCIImageManifest + ", " + mediaTypeDockerManifestV2
)

var (
	sha256DigestRe  = regexp.MustCompile(`^sha256:([0-9a-f]{64})$`)
	buildxVersionRe = regexp.MustCompile(`v?(\d+)\.(\d+)(?:\.(\d+))?`)

	errRegistryAuthRequired = errors.New("registry authentication required")
	errProxyDialFailed      = errors.New("proxy dial failed")
)

type fromRequirement struct {
	OriginalRef string
	Platforms   []string // canonical linux arch list, e.g. ["arm64"] or ["amd64", "arm64"]
}

type parsedImageRef struct {
	Raw         string
	Registry    string
	Domain      string
	Repository  string
	Tag         string
	Digest      string
	Reference   string
	IsDockerHub bool
}

type ociPullOptions struct {
	Spec            BuildSpec
	Dockerfile      string
	DaemonArch      string
	Proxy           *runtimeProxyConfig
	WorkDir         string
	PreferOCILayout bool
	DialContext     func(ctx context.Context, network, addr string) (net.Conn, error)
	TLSConfig       *tls.Config
	Redact          func(string) string
	LogFn           func(string)
	ProgressFn      func(stage string, pct float64, msg string)
	ProgressStart   float64
	ProgressEnd     float64
}

type pulledBuildContext struct {
	FromRef      string
	OCILayoutDir string
	RelDir       string
}

type prePullResult struct {
	Contexts       []pulledBuildContext
	LoadTarPath    string
	LoadTarSha256  string
	PulledCount    int
	SkippedAuth    []string
	SkippedNoProxy []string
}

type pulledPlatformImage struct {
	Arch              string
	ManifestMediaType string
	ManifestDigest    string
	ManifestBytes     []byte
	ConfigDigest      string
	ConfigBytes       []byte
	Layers            []ociDescriptor
	BlobsDir          string
}

type pulledImageBundle struct {
	FromRef string
	Images  []pulledPlatformImage
}

type ociDescriptor struct {
	MediaType   string            `json:"mediaType,omitempty"`
	Digest      string            `json:"digest"`
	Size        int64             `json:"size"`
	Platform    *ociPlatform      `json:"platform,omitempty"`
	Annotations map[string]string `json:"annotations,omitempty"`
}

type ociPlatform struct {
	Architecture string `json:"architecture"`
	OS           string `json:"os"`
	Variant      string `json:"variant,omitempty"`
}

type ociIndexDoc struct {
	SchemaVersion int             `json:"schemaVersion"`
	MediaType     string          `json:"mediaType,omitempty"`
	Manifests     []ociDescriptor `json:"manifests"`
}

type ociManifestDoc struct {
	SchemaVersion int             `json:"schemaVersion"`
	MediaType     string          `json:"mediaType,omitempty"`
	Config        ociDescriptor   `json:"config"`
	Layers        []ociDescriptor `json:"layers"`
}

func shouldPrePull(spec BuildSpec, proxy *runtimeProxyConfig) bool {
	if proxy.Active() {
		return true
	}
	return spec.ProjectKind == "custom-dockerfile" && strings.TrimSpace(spec.RegistryMirror) != ""
}

func parseMajorMinorVersion(text string) (major, minor int, ok bool) {
	// Skip leading module path like "github.com/docker/buildx" and match version token.
	for _, field := range strings.Fields(text) {
		trimmed := strings.TrimPrefix(strings.TrimPrefix(field, "v"), "V")
		if trimmed == "" || trimmed[0] < '0' || trimmed[0] > '9' {
			continue
		}
		m := buildxVersionRe.FindStringSubmatch(field)
		if len(m) < 3 {
			continue
		}
		// Reject tokens like "3a1.2" where the major.minor match is not at the start.
		if !strings.HasPrefix(trimmed, m[1]+"."+m[2]) {
			continue
		}
		maj, err1 := strconv.Atoi(m[1])
		minV, err2 := strconv.Atoi(m[2])
		if err1 == nil && err2 == nil {
			return maj, minV, true
		}
	}
	return 0, 0, false
}

func versionAtLeast(text string, minMajor, minMinor int) bool {
	maj, minV, ok := parseMajorMinorVersion(text)
	if !ok {
		return false
	}
	return maj > minMajor || (maj == minMajor && minV >= minMinor)
}

func parseBuildxVersion(text string) (major, minor int, ok bool) {
	return parseMajorMinorVersion(text)
}

func buildxSupportsOCILayout(versionText string) bool {
	return versionAtLeast(versionText, 0, 10)
}

func parseBuildxDriver(inspectText string) string {
	scanner := bufio.NewScanner(strings.NewReader(inspectText))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if strings.HasPrefix(line, "Driver:") {
			return strings.ToLower(strings.TrimSpace(strings.TrimPrefix(line, "Driver:")))
		}
	}
	return ""
}

// parseBuildxBuildKitVersion extracts the BuildKit version reported by
// `docker buildx inspect` (supporting both modern "BuildKit version:" and
// Buildx v0.10 "Buildkit:" output). When multiple nodes are present, it
// returns the lowest parsed version so capability checks stay conservative.
func parseBuildxBuildKitVersion(inspectText string) string {
	var best string
	var bestMaj, bestMin int
	var hasBestParsed bool
	scanner := bufio.NewScanner(strings.NewReader(inspectText))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		var raw string
		switch {
		case strings.HasPrefix(line, "BuildKit version:"):
			raw = strings.TrimSpace(strings.TrimPrefix(line, "BuildKit version:"))
		case strings.HasPrefix(line, "Buildkit:"):
			raw = strings.TrimSpace(strings.TrimPrefix(line, "Buildkit:"))
		default:
			continue
		}
		if raw == "" {
			continue
		}
		maj, minV, ok := parseMajorMinorVersion(raw)
		if !ok {
			if best == "" {
				best = raw
			}
			continue
		}
		if !hasBestParsed || maj < bestMaj || (maj == bestMaj && minV < bestMin) {
			best = raw
			bestMaj, bestMin = maj, minV
			hasBestParsed = true
		}
	}
	return best
}

func parseBuildxHasContainerdSnapshotter(inspectText string) bool {
	scanner := bufio.NewScanner(strings.NewReader(inspectText))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if strings.HasPrefix(line, "org.mobyproject.buildkit.worker.snapshotter:") ||
			strings.HasPrefix(line, "org.mobyproject.buildkit.worker.snapshotter=") {
			return true
		}
	}
	return false
}

func parseDockerInfoHasContainerdSnapshotter(driverStatusJSON string) bool {
	trimmed := strings.TrimSpace(driverStatusJSON)
	if trimmed == "" || trimmed == "null" {
		return false
	}
	var pairs [][2]string
	if err := json.Unmarshal([]byte(trimmed), &pairs); err == nil {
		for _, pair := range pairs {
			if strings.Contains(pair[0], "io.containerd.snapshotter.v1") ||
				strings.Contains(pair[1], "io.containerd.snapshotter.v1") {
				return true
			}
		}
		return false
	}
	return strings.Contains(trimmed, "io.containerd.snapshotter.v1")
}

type dockerCapabilityInput struct {
	BuildxAvailable          bool
	BuildxVersion            string
	BuildxDriver             string
	BuildKitVersion          string
	ServerVersion            string
	HasContainerdSnapshotter bool
}

type dockerCapabilities struct {
	SupportsOCILayout      bool
	SupportsDockerExporter bool
	IsolatedDriver         bool
}

// evaluateDockerCapabilities derives real backend BuildKit/Buildx support for
// `--build-context ...=oci-layout://...` and `--output type=docker,dest=...`.
// Classic Moby graphdriver (`Driver: docker` without containerd image store)
// never registers the `oci-layout` source scheme and does not support the
// Buildx docker tar exporter.
func evaluateDockerCapabilities(in dockerCapabilityInput) dockerCapabilities {
	if !in.BuildxAvailable {
		return dockerCapabilities{}
	}
	driver := strings.ToLower(strings.TrimSpace(in.BuildxDriver))
	isolated := driver != "" && driver != "docker"
	supportsExporter := isolated || in.HasContainerdSnapshotter

	var supportsOCI bool
	if buildxSupportsOCILayout(in.BuildxVersion) {
		bkTrim := strings.TrimSpace(in.BuildKitVersion)
		bkMaj, bkMin, bkOK := parseMajorMinorVersion(bkTrim)
		bkSupported := bkOK && (bkMaj > 0 || (bkMaj == 0 && bkMin >= 11))
		if isolated {
			// Standalone buildkitd (docker-container / remote / kubernetes):
			// supports oci-layout when BuildKit >= 0.11 or when the builder is
			// currently inactive / version unknown.
			supportsOCI = !bkOK || bkSupported
		} else if in.HasContainerdSnapshotter {
			// Embedded docker driver supports oci-layout only with containerd
			// image store enabled AND BuildKit >= 0.11 (Docker Engine >= 24.0).
			if bkOK {
				supportsOCI = bkSupported
			} else {
				supportsOCI = versionAtLeast(in.ServerVersion, 24, 0)
			}
		}
	}

	return dockerCapabilities{
		SupportsOCILayout:      supportsOCI,
		SupportsDockerExporter: supportsExporter,
		IsolatedDriver:         isolated,
	}
}

func hasPrePullableFrom(spec BuildSpec, proxy *runtimeProxyConfig, reqs []fromRequirement) bool {
	for _, req := range reqs {
		pullRef := req.OriginalRef
		mirrored := false
		if spec.ProjectKind == "custom-dockerfile" && spec.RegistryMirror != "" {
			rewritten := applyRegistryMirror(req.OriginalRef, spec.RegistryMirror)
			if rewritten != req.OriginalRef {
				pullRef = rewritten
				mirrored = true
			}
		}
		if !proxy.Active() && !mirrored {
			continue
		}
		parsed, err := parseImageReference(pullRef)
		if err != nil {
			return true
		}
		if proxy.Active() && !mirrored && isRegistryNoProxy(parsed, proxy.NoProxy) {
			continue
		}
		return true
	}
	return false
}

func isolatedDriverOCILayoutError(scope, driver, buildxVer, buildkitVer string) error {
	detail := fmt.Sprintf("Buildx 驱动 %s 运行在独立 BuildKit 实例中，无法读取宿主机 docker load 导入的基础镜像", driver)
	reason := "当前环境不支持 oci-layout 注入"
	if !buildxSupportsOCILayout(buildxVer) {
		reason = fmt.Sprintf("当前 Buildx 版本（%s）低于 0.10，不支持 oci-layout 注入", strings.TrimSpace(buildxVer))
	} else if strings.TrimSpace(buildkitVer) != "" {
		reason = fmt.Sprintf("当前 BuildKit 版本（%s）低于 0.11，不支持 oci-layout 注入", strings.TrimSpace(buildkitVer))
	}
	return rpc.Error("IMAGE_BASE_PULL_FAILED",
		fmt.Sprintf("%s%s，且%s；请升级 Buildx（>= 0.10）与 BuildKit（>= 0.11），或切换回默认 docker 驱动（docker buildx use default）后重试", scope, detail, reason))
}

func validatePrePullInjectionCapability(
	scope string,
	spec BuildSpec,
	dockerfile, daemonArch string,
	proxy *runtimeProxyConfig,
	caps dockerCapabilities,
	buildxVer, buildxDriver, buildkitVer string,
) error {
	if caps.SupportsOCILayout || !caps.IsolatedDriver {
		return nil
	}
	reqs := parseDockerfileFroms(dockerfile, spec.TargetArch, daemonArch)
	if !hasPrePullableFrom(spec, proxy, reqs) {
		return nil
	}
	return isolatedDriverOCILayoutError(scope, buildxDriver, buildxVer, buildkitVer)
}

func dockerLoadFallbackReason(status EngineStatus, buildxVer, buildkitVer string, hasContainerd bool) string {
	if !status.BuildxAvailable {
		return "当前环境未启用 Buildx 插件"
	}
	if !buildxSupportsOCILayout(buildxVer) {
		return fmt.Sprintf("当前 Buildx 版本（%s）低于 0.10，不支持 oci-layout 注入", strings.TrimSpace(buildxVer))
	}
	if !hasContainerd {
		return "当前 Buildx docker 驱动使用传统存储后端（未启用 containerd 镜像存储，不支持 oci-layout 注入）"
	}
	bk := strings.TrimSpace(buildkitVer)
	if bk == "" {
		bk = "未知"
	}
	return fmt.Sprintf("当前 Docker/BuildKit 版本不支持 oci-layout 注入（Docker %s，BuildKit %s）", strings.TrimSpace(status.ServerVersion), bk)
}

// parseDockerfileFroms extracts all external FROM image references from a
// Dockerfile, honoring parser escape directives, line continuations, global
// ARG substitution, --platform flags, scratch, and multi-stage aliases.
func parseDockerfileFroms(content, targetArch, daemonArch string) []fromRequirement {
	escapeChar := byte('\\')
	rawLines := strings.Split(strings.ReplaceAll(content, "\r\n", "\n"), "\n")

	// Detect optional parser directive (# escape=...) at the top of Dockerfile.
	startIdx := 0
	for startIdx < len(rawLines) {
		trimmed := strings.TrimSpace(rawLines[startIdx])
		if trimmed == "" {
			startIdx++
			continue
		}
		if !strings.HasPrefix(trimmed, "#") {
			break
		}
		directive := strings.TrimSpace(strings.TrimPrefix(trimmed, "#"))
		if key, val, ok := strings.Cut(directive, "="); ok && strings.EqualFold(strings.TrimSpace(key), "escape") {
			v := strings.TrimSpace(val)
			if len(v) == 1 && (v[0] == '\\' || v[0] == '`') {
				escapeChar = v[0]
			}
			startIdx++
			continue
		}
		break
	}

	// Join logical instructions across escape continuations.
	var instructions []string
	var cur strings.Builder
	continuing := false
	for i := startIdx; i < len(rawLines); i++ {
		line := rawLines[i]
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			if continuing {
				continue
			}
			continue
		}
		trimmedRight := strings.TrimRight(line, " \t")
		hasCont := len(trimmedRight) > 0 && trimmedRight[len(trimmedRight)-1] == escapeChar
		if hasCont {
			part := trimmedRight[:len(trimmedRight)-1]
			if continuing {
				cur.WriteString(strings.TrimLeft(part, " \t"))
			} else {
				cur.WriteString(part)
			}
			continuing = true
			continue
		}
		if continuing {
			cur.WriteString(strings.TrimLeft(trimmedRight, " \t"))
			instructions = append(instructions, strings.TrimSpace(cur.String()))
			cur.Reset()
			continuing = false
		} else {
			instructions = append(instructions, strings.TrimSpace(trimmedRight))
		}
	}
	if cur.Len() > 0 {
		instructions = append(instructions, strings.TrimSpace(cur.String()))
	}

	globalArgs := map[string]string{
		"TARGETOS":       "linux",
		"TARGETARCH":     targetArch,
		"TARGETPLATFORM": "linux/" + targetArch,
		"BUILDOS":        "linux",
	}
	effectiveDaemonArch := daemonArch
	if effectiveDaemonArch == "" {
		effectiveDaemonArch = targetArch
	}
	if effectiveDaemonArch != "" {
		globalArgs["BUILDARCH"] = effectiveDaemonArch
		globalArgs["BUILDPLATFORM"] = "linux/" + effectiveDaemonArch
	}

	// Pre-collect all named build stages across the Dockerfile so COPY --from=<stage>
	// never misidentifies a stage alias as an external image even if declared later.
	allStageAliases := make(map[string]bool)
	for _, instr := range instructions {
		fields := strings.Fields(instr)
		if len(fields) < 4 || !strings.EqualFold(fields[0], "FROM") {
			continue
		}
		idx := 1
		for idx < len(fields) && strings.HasPrefix(fields[idx], "--") {
			idx++
		}
		if idx+2 < len(fields) && strings.EqualFold(fields[idx+1], "AS") {
			if alias := strings.ToLower(strings.TrimSpace(fields[idx+2])); alias != "" {
				allStageAliases[alias] = true
			}
		}
	}

	seenFirstFrom := false
	priorStageAliases := make(map[string]bool)
	indexByRef := make(map[string]int)
	var reqs []fromRequirement
	currentStageArch := targetArch

	addReq := func(ref, arch string) {
		if ref == "" || arch == "" {
			return
		}
		if pos, exists := indexByRef[ref]; exists {
			if !slices.Contains(reqs[pos].Platforms, arch) {
				reqs[pos].Platforms = append(reqs[pos].Platforms, arch)
			}
		} else {
			indexByRef[ref] = len(reqs)
			reqs = append(reqs, fromRequirement{
				OriginalRef: ref,
				Platforms:   []string{arch},
			})
		}
	}

	for _, instr := range instructions {
		fields := strings.Fields(instr)
		if len(fields) < 2 {
			continue
		}
		kw := strings.ToUpper(fields[0])
		if kw == "ARG" && !seenFirstFrom {
			for _, token := range fields[1:] {
				k, v, hasVal := strings.Cut(token, "=")
				k = strings.TrimSpace(k)
				if k == "" {
					continue
				}
				if hasVal {
					v = unquoteDockerArg(v)
					globalArgs[k] = expandDockerArg(v, globalArgs)
				} else if _, exists := globalArgs[k]; !exists {
					globalArgs[k] = ""
				}
			}
			continue
		}
		if kw == "COPY" && seenFirstFrom {
			var copyFrom string
			for _, tok := range fields[1:] {
				if tok == "--" || !strings.HasPrefix(tok, "--") {
					break
				}
				if len(tok) > len("--from=") && strings.EqualFold(tok[:len("--from=")], "--from=") {
					copyFrom = tok[len("--from="):]
				}
			}
			if copyFrom == "" {
				continue
			}
			expanded := strings.TrimSpace(expandDockerArg(unquoteDockerArg(copyFrom), globalArgs))
			if expanded == "" || isAllASCIIUint(expanded) || strings.EqualFold(expanded, "scratch") ||
				allStageAliases[strings.ToLower(expanded)] || strings.Contains(expanded, "$") {
				continue
			}
			addReq(expanded, currentStageArch)
			continue
		}
		if kw != "FROM" {
			continue
		}
		seenFirstFrom = true

		var platformFlag string
		idx := 1
		for idx < len(fields) && strings.HasPrefix(fields[idx], "--") {
			flag := fields[idx]
			if len(flag) > len("--platform=") && strings.EqualFold(flag[:len("--platform=")], "--platform=") {
				platformFlag = flag[len("--platform="):]
			}
			idx++
		}
		if idx >= len(fields) {
			continue
		}
		rawRef := strings.TrimSpace(expandDockerArg(fields[idx], globalArgs))
		isStageAlias := priorStageAliases[strings.ToLower(rawRef)]
		idx++
		if idx+1 < len(fields) && strings.EqualFold(fields[idx], "AS") {
			alias := strings.ToLower(strings.TrimSpace(fields[idx+1]))
			if alias != "" {
				priorStageAliases[alias] = true
			}
		}

		wantArch := targetArch
		if platformFlag != "" {
			expandedPlat := expandDockerArg(platformFlag, globalArgs)
			if parsedOS, parsedArch, ok := parsePlatformSpec(expandedPlat); ok && parsedOS == "linux" {
				wantArch = parsedArch
			}
		}
		if wantArch != "" {
			currentStageArch = wantArch
		}

		if rawRef == "" || strings.EqualFold(rawRef, "scratch") || isStageAlias {
			continue
		}
		if strings.Contains(rawRef, "$") {
			// Unresolved build-time ARG in FROM; leave for Docker native resolution.
			continue
		}
		addReq(rawRef, wantArch)
	}
	return reqs
}

func isAllASCIIUint(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func unquoteDockerArg(v string) string {
	if len(v) >= 2 && ((v[0] == '"' && v[len(v)-1] == '"') || (v[0] == '\'' && v[len(v)-1] == '\'')) {
		return v[1 : len(v)-1]
	}
	return v
}

func expandDockerArg(s string, vars map[string]string) string {
	var b strings.Builder
	for i := 0; i < len(s); {
		if s[i] != '$' {
			b.WriteByte(s[i])
			i++
			continue
		}
		if i+1 >= len(s) {
			b.WriteByte('$')
			break
		}
		if s[i+1] == '{' {
			end := strings.IndexByte(s[i+2:], '}')
			if end < 0 {
				b.WriteString(s[i:])
				break
			}
			expr := s[i+2 : i+2+end]
			b.WriteString(evalDockerVarExpr(expr, vars))
			i = i + 2 + end + 1
			continue
		}
		j := i + 1
		for j < len(s) && (s[j] == '_' || (s[j] >= 'a' && s[j] <= 'z') || (s[j] >= 'A' && s[j] <= 'Z') || (j > i+1 && s[j] >= '0' && s[j] <= '9')) {
			j++
		}
		if j == i+1 {
			b.WriteByte('$')
			i++
			continue
		}
		name := s[i+1 : j]
		if val, ok := vars[name]; ok {
			b.WriteString(val)
		} else {
			b.WriteString(s[i:j])
		}
		i = j
	}
	return b.String()
}

func evalDockerVarExpr(expr string, vars map[string]string) string {
	for _, op := range []string{":-", "-", ":+", "+"} {
		if name, rhs, ok := strings.Cut(expr, op); ok {
			val, exists := vars[name]
			switch op {
			case ":-":
				if exists && val != "" {
					return val
				}
				return expandDockerArg(rhs, vars)
			case "-":
				if exists {
					return val
				}
				return expandDockerArg(rhs, vars)
			case ":+":
				if exists && val != "" {
					return expandDockerArg(rhs, vars)
				}
				return ""
			case "+":
				if exists {
					return expandDockerArg(rhs, vars)
				}
				return ""
			}
		}
	}
	if val, ok := vars[expr]; ok {
		return val
	}
	return "${" + expr + "}"
}

func parsePlatformSpec(raw string) (osName, arch string, ok bool) {
	parts := strings.Split(strings.TrimSpace(raw), "/")
	if len(parts) < 2 {
		return "", "", false
	}
	osName = strings.ToLower(strings.TrimSpace(parts[0]))
	arch = canonicalArch(parts[1])
	if osName == "" || arch == "" {
		return "", "", false
	}
	return osName, arch, true
}

func parseImageReference(ref string) (parsedImageRef, error) {
	raw := strings.TrimSpace(ref)
	if raw == "" || strings.EqualFold(raw, "scratch") {
		return parsedImageRef{}, rpc.Error("IMAGE_BASE_PULL_FAILED", "基础镜像引用无效")
	}
	withoutDigest, digest := raw, ""
	if at := strings.Index(raw, "@"); at >= 0 {
		withoutDigest = raw[:at]
		digest = raw[at+1:]
		if !sha256DigestRe.MatchString(digest) {
			return parsedImageRef{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 的摘要格式无效", raw))
		}
	}

	namePart, tag := withoutDigest, ""
	lastSlash := strings.LastIndex(withoutDigest, "/")
	lastColon := strings.LastIndex(withoutDigest, ":")
	if lastColon > lastSlash {
		namePart = withoutDigest[:lastColon]
		tag = withoutDigest[lastColon+1:]
	}
	if namePart == "" {
		return parsedImageRef{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像名称无效：%s", raw))
	}
	if tag == "" && digest == "" {
		tag = "latest"
	}
	reference := tag
	if digest != "" {
		reference = digest
	}

	out := parsedImageRef{
		Raw:       raw,
		Tag:       tag,
		Digest:    digest,
		Reference: reference,
	}

	first, rest, hasSlash := strings.Cut(namePart, "/")
	if !hasSlash {
		out.IsDockerHub = true
		out.Domain = "docker.io"
		out.Registry = "registry-1.docker.io"
		out.Repository = "library/" + strings.ToLower(namePart)
		return out, nil
	}
	if !strings.ContainsAny(first, ".:") && !strings.EqualFold(first, "localhost") {
		out.IsDockerHub = true
		out.Domain = "docker.io"
		out.Registry = "registry-1.docker.io"
		out.Repository = strings.ToLower(namePart)
		return out, nil
	}
	host := strings.ToLower(first)
	if host == "docker.io" || host == "index.docker.io" || host == "registry-1.docker.io" {
		out.IsDockerHub = true
		out.Domain = "docker.io"
		out.Registry = "registry-1.docker.io"
		if !strings.Contains(rest, "/") {
			out.Repository = "library/" + strings.ToLower(rest)
		} else {
			out.Repository = strings.ToLower(rest)
		}
		return out, nil
	}
	if !isValidHostPort(host) || rest == "" {
		return parsedImageRef{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像仓库地址无效：%s", raw))
	}
	out.Domain = host
	out.Registry = host
	out.Repository = strings.ToLower(rest)
	return out, nil
}

func dockerLoadRepoTag(ref string) (repo, tag string, ok bool) {
	raw := strings.TrimSpace(ref)
	if raw == "" {
		return "", "", false
	}
	withoutDigest, digest := raw, ""
	if at := strings.Index(raw, "@"); at >= 0 {
		withoutDigest = raw[:at]
		digest = raw[at+1:]
	}
	lastSlash := strings.LastIndex(withoutDigest, "/")
	lastColon := strings.LastIndex(withoutDigest, ":")
	if lastColon > lastSlash {
		return withoutDigest[:lastColon], withoutDigest[lastColon+1:], true
	}
	if digest != "" {
		// Digest-only FROM reference cannot be represented as a Docker RepoTag.
		return "", "", false
	}
	return withoutDigest, "latest", true
}

func urlHostWithDefaultPort(u *url.URL) string {
	if u == nil {
		return ""
	}
	host := u.Hostname()
	port := u.Port()
	if port == "" {
		switch strings.ToLower(u.Scheme) {
		case "https":
			port = "443"
		case "http":
			port = "80"
		}
	}
	if port != "" {
		return net.JoinHostPort(host, port)
	}
	return host
}

// matchesNoProxy evaluates standard NO_PROXY patterns (wildcard *, CIDR ranges,
// exact IP addresses, domain suffixes with or without leading dot/wildcard, and
// optional :port filters) using Go standard library only.
func matchesNoProxy(targetHostPort, noProxy string) bool {
	if strings.TrimSpace(noProxy) == "" || strings.TrimSpace(targetHostPort) == "" {
		return false
	}
	targetHost, targetPort := splitHostPortLenient(targetHostPort)
	targetHost = strings.ToLower(strings.Trim(targetHost, "[]"))
	if targetHost == "" {
		return false
	}
	targetIP, isTargetIP := netip.ParseAddr(targetHost)

	for _, rawEntry := range strings.Split(noProxy, ",") {
		entry := strings.TrimSpace(rawEntry)
		if entry == "" {
			continue
		}
		if entry == "*" {
			return true
		}
		if prefix, err := netip.ParsePrefix(entry); err == nil {
			if isTargetIP == nil && prefix.Contains(targetIP) {
				return true
			}
			continue
		}
		pHost, pPort := splitHostPortLenient(entry)
		if pPort != "" && pPort != targetPort {
			continue
		}
		pHost = strings.ToLower(strings.Trim(pHost, "[]"))
		if pHost == "" {
			continue
		}
		if strings.HasPrefix(pHost, "*.") {
			pHost = pHost[1:] // "*.corp.local" -> ".corp.local"
		}
		if pIP, err := netip.ParseAddr(pHost); err == nil {
			if isTargetIP == nil && targetIP == pIP {
				return true
			}
			continue
		}
		if strings.HasPrefix(pHost, ".") {
			trimmed := strings.TrimPrefix(pHost, ".")
			if targetHost == trimmed || strings.HasSuffix(targetHost, pHost) {
				return true
			}
			continue
		}
		if targetHost == pHost || strings.HasSuffix(targetHost, "."+pHost) {
			return true
		}
	}
	return false
}

func splitHostPortLenient(raw string) (host, port string) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return "", ""
	}
	if h, p, err := net.SplitHostPort(raw); err == nil {
		return h, p
	}
	// Bare IPv6 address (with or without brackets) has multiple colons and no port.
	if strings.Count(raw, ":") >= 2 {
		return strings.Trim(raw, "[]"), ""
	}
	if h, p, ok := strings.Cut(raw, ":"); ok && p != "" {
		return h, p
	}
	return strings.Trim(raw, "[]"), ""
}

func sameOriginURL(a, b *url.URL) bool {
	if a == nil || b == nil {
		return false
	}
	return strings.EqualFold(a.Scheme, b.Scheme) &&
		strings.EqualFold(a.Hostname(), b.Hostname()) &&
		effectiveURLPort(a) == effectiveURLPort(b)
}

func effectiveURLPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	default:
		return ""
	}
}

type ociProxyPuller struct {
	opts      ociPullOptions
	client    *http.Client
	transport *http.Transport
	tokens    map[string]string
}

func newOCIProxyPuller(opts ociPullOptions) *ociProxyPuller {
	if opts.Redact == nil {
		opts.Redact = redactText
	}
	tr := &http.Transport{
		TLSHandshakeTimeout:    15 * time.Second,
		ResponseHeaderTimeout:  60 * time.Second,
		IdleConnTimeout:        30 * time.Second,
		MaxResponseHeaderBytes: 128 * 1024,
	}
	if opts.TLSConfig != nil {
		tr.TLSClientConfig = opts.TLSConfig.Clone()
	}
	if opts.DialContext != nil {
		tr.DialContext = opts.DialContext
	} else {
		tr.DialContext = (&net.Dialer{
			Timeout:   15 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext
	}
	if opts.Proxy.Active() {
		tr.Proxy = func(req *http.Request) (*url.URL, error) {
			if req == nil || req.URL == nil {
				return nil, nil
			}
			if matchesNoProxy(urlHostWithDefaultPort(req.URL), opts.Proxy.NoProxy) {
				return nil, nil
			}
			switch strings.ToLower(req.URL.Scheme) {
			case "https":
				if opts.Proxy.HTTPSProxy != nil {
					return opts.Proxy.HTTPSProxy, nil
				}
				return opts.Proxy.HTTPProxy, nil
			case "http":
				return opts.Proxy.HTTPProxy, nil
			default:
				return nil, nil
			}
		}
	}
	client := &http.Client{
		Timeout:   ociPullHTTPTimeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxOCIRedirects {
				return rpc.Error("IMAGE_BASE_PULL_FAILED", "基础镜像下载重定向次数过多")
			}
			prev := via[len(via)-1].URL
			next := req.URL
			if next == nil || next.Hostname() == "" || next.User != nil {
				return rpc.Error("IMAGE_BASE_PULL_FAILED", "拒绝不安全的基础镜像下载重定向地址")
			}
			if strings.EqualFold(prev.Scheme, "https") && !strings.EqualFold(next.Scheme, "https") {
				return rpc.Error("IMAGE_BASE_PULL_FAILED", "拒绝基础镜像下载从 HTTPS 降级到 HTTP 的重定向")
			}
			if !strings.EqualFold(next.Scheme, "https") {
				return rpc.Error("IMAGE_BASE_PULL_FAILED", "拒绝非 HTTPS 协议的基础镜像下载重定向")
			}
			if !sameOriginURL(via[0].URL, next) || !sameOriginURL(prev, next) {
				req.Header.Del("Authorization")
				req.Header.Del("Proxy-Authorization")
			}
			req.Header.Set("User-Agent", "RelayDock-Core")
			return nil
		},
	}
	return &ociProxyPuller{
		opts:      opts,
		client:    client,
		transport: tr,
		tokens:    make(map[string]string),
	}
}

func (p *ociProxyPuller) Close() {
	if p.transport != nil {
		p.transport.CloseIdleConnections()
	}
}

func (p *ociProxyPuller) log(msg string) {
	if p.opts.LogFn != nil {
		p.opts.LogFn(safeLineWithRedact(msg, 2000, p.opts.Redact))
	}
}

func (p *ociProxyPuller) progress(pct float64, msg string) {
	if p.opts.ProgressFn != nil {
		p.opts.ProgressFn("pulling", pct, safeLineWithRedact(msg, 300, p.opts.Redact))
	}
}

func prePullBaseImages(ctx context.Context, opts ociPullOptions) (prePullResult, error) {
	if !shouldPrePull(opts.Spec, opts.Proxy) {
		return prePullResult{}, nil
	}
	reqs := parseDockerfileFroms(opts.Dockerfile, opts.Spec.TargetArch, opts.DaemonArch)
	if len(reqs) == 0 {
		return prePullResult{}, nil
	}
	if err := os.MkdirAll(opts.WorkDir, 0700); err != nil {
		return prePullResult{}, err
	}

	puller := newOCIProxyPuller(opts)
	defer puller.Close()

	startPct := opts.ProgressStart
	endPct := opts.ProgressEnd
	if endPct <= startPct {
		startPct, endPct = 14, 24
	}

	var res prePullResult
	var bundles []pulledImageBundle
	for i, req := range reqs {
		if ctx.Err() != nil {
			return prePullResult{}, ctx.Err()
		}
		pullRef := req.OriginalRef
		mirrored := false
		if opts.Spec.ProjectKind == "custom-dockerfile" && opts.Spec.RegistryMirror != "" {
			rewritten := applyRegistryMirror(req.OriginalRef, opts.Spec.RegistryMirror)
			if rewritten != req.OriginalRef {
				pullRef = rewritten
				mirrored = true
			}
		}
		if !opts.Proxy.Active() && !mirrored {
			continue
		}

		parsed, err := parseImageReference(pullRef)
		if err != nil {
			return prePullResult{}, err
		}

		// Respect NO_PROXY: bypass proxy pre-pull when target registry matches NO_PROXY.
		if opts.Proxy.Active() && !mirrored && isRegistryNoProxy(parsed, opts.Proxy.NoProxy) {
			puller.log(fmt.Sprintf("[pull] 基础镜像 %s（%s）匹配 NO_PROXY，跳过代理改由 Docker 直连拉取", req.OriginalRef, parsed.Domain))
			res.SkippedNoProxy = append(res.SkippedNoProxy, req.OriginalRef)
			continue
		}

		pct := startPct + (endPct-startPct)*float64(i)/float64(len(reqs))
		puller.progress(pct, fmt.Sprintf("正在拉取基础镜像 %s（%s）", req.OriginalRef, strings.Join(req.Platforms, "/")))
		if mirrored {
			puller.log(fmt.Sprintf("[pull] 正在从加速源 %s 预拉取基础镜像 %s（目标架构：%s）", pullRef, req.OriginalRef, strings.Join(req.Platforms, ", ")))
		} else {
			puller.log(fmt.Sprintf("[pull] 正在经代理预拉取基础镜像 %s（目标架构：%s，代理：%s）", req.OriginalRef, strings.Join(req.Platforms, ", "), opts.Proxy.RedactedSummary()))
		}

		relDir := fmt.Sprintf("oci-%d", i)
		layoutDir := filepath.Join(opts.WorkDir, relDir)
		blobsDir := filepath.Join(layoutDir, "blobs", "sha256")
		if err := os.MkdirAll(blobsDir, 0700); err != nil {
			return prePullResult{}, err
		}

		var pulledImages []pulledPlatformImage
		authFallback := false
		for _, arch := range req.Platforms {
			img, pullErr := puller.pullSinglePlatform(ctx, parsed, arch, blobsDir)
			if pullErr != nil {
				if errors.Is(pullErr, errRegistryAuthRequired) {
					puller.log(fmt.Sprintf("[pull] 基础镜像 %s 需要私有仓库鉴权（HTTP 401/403），将回退由 Docker 原生凭据链拉取", req.OriginalRef))
					res.SkippedAuth = append(res.SkippedAuth, req.OriginalRef)
					authFallback = true
					break
				}
				return prePullResult{}, pullErr
			}
			pulledImages = append(pulledImages, img)
		}
		if authFallback || len(pulledImages) == 0 {
			_ = os.RemoveAll(layoutDir)
			continue
		}

		if opts.PreferOCILayout {
			if err := writeOCILayout(layoutDir, pulledImages); err != nil {
				return prePullResult{}, err
			}
			res.Contexts = append(res.Contexts, pulledBuildContext{
				FromRef:      req.OriginalRef,
				OCILayoutDir: layoutDir,
				RelDir:       relDir,
			})
		} else {
			bundles = append(bundles, pulledImageBundle{
				FromRef: req.OriginalRef,
				Images:  pulledImages,
			})
		}
		res.PulledCount++
		puller.log(fmt.Sprintf("[pull] 基础镜像 %s 预拉取并校验通过（%d 个平台清单）", req.OriginalRef, len(pulledImages)))
	}

	if !opts.PreferOCILayout && len(bundles) > 0 {
		loadTar := filepath.Join(opts.WorkDir, "base-images-load.tar")
		written, sha, err := writeDockerLoadTar(ctx, bundles, opts.Spec.TargetArch, loadTar, puller.log)
		if err != nil {
			return prePullResult{}, err
		}
		if written > 0 {
			res.LoadTarPath = loadTar
			res.LoadTarSha256 = sha
		}
	}

	if res.PulledCount > 0 {
		puller.progress(endPct, fmt.Sprintf("基础镜像预拉取完成（共 %d 个）", res.PulledCount))
	}
	return res, nil
}

func isRegistryNoProxy(parsed parsedImageRef, noProxy string) bool {
	if strings.TrimSpace(noProxy) == "" {
		return false
	}
	regHostPort := parsed.Registry
	if !strings.Contains(regHostPort, ":") || strings.HasPrefix(regHostPort, "[") && strings.HasSuffix(regHostPort, "]") {
		regHostPort = net.JoinHostPort(strings.Trim(regHostPort, "[]"), "443")
	}
	if matchesNoProxy(regHostPort, noProxy) {
		return true
	}
	if parsed.Domain != "" && parsed.Domain != parsed.Registry {
		domHostPort := parsed.Domain
		if !strings.Contains(domHostPort, ":") {
			domHostPort = net.JoinHostPort(domHostPort, "443")
		}
		if matchesNoProxy(domHostPort, noProxy) {
			return true
		}
	}
	return false
}

func (p *ociProxyPuller) pullSinglePlatform(ctx context.Context, parsed parsedImageRef, wantArch, blobsDir string) (pulledPlatformImage, error) {
	manifestURL := fmt.Sprintf("https://%s/v2/%s/manifests/%s", parsed.Registry, parsed.Repository, parsed.Reference)
	body, contentType, err := p.doRegistryGetBytes(ctx, parsed, manifestURL, ociManifestAcceptHeader, maxOCIManifestBytes)
	if err != nil {
		return pulledPlatformImage{}, err
	}
	if parsed.Digest != "" {
		if err := verifyDigestBytes(body, parsed.Digest); err != nil {
			return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 的清单 SHA-256 校验失败", parsed.Raw))
		}
	}

	mediaType := normalizeMediaType(contentType)
	var probe struct {
		MediaType string          `json:"mediaType"`
		Manifests []ociDescriptor `json:"manifests"`
		Config    *ociDescriptor  `json:"config"`
	}
	if err := json.Unmarshal(body, &probe); err != nil {
		return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("无法解析基础镜像 %s 的清单 JSON", parsed.Raw))
	}
	if probe.MediaType != "" {
		mediaType = normalizeMediaType(probe.MediaType)
	}

	manifestBytes := body
	manifestMediaType := mediaType
	if isManifestList(mediaType, probe.Manifests, probe.Config) {
		selected, found := selectManifestForArch(probe.Manifests, wantArch)
		if !found {
			return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED",
				fmt.Sprintf("基础镜像 %s 不包含目标架构 linux/%s 的清单（ARM64 绝不回退 x64）", parsed.Raw, wantArch))
		}
		if !sha256DigestRe.MatchString(selected.Digest) {
			return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 的平台清单摘要无效", parsed.Raw))
		}
		childURL := fmt.Sprintf("https://%s/v2/%s/manifests/%s", parsed.Registry, parsed.Repository, selected.Digest)
		childBody, childCT, err := p.doRegistryGetBytes(ctx, parsed, childURL, mediaTypeOCIImageManifest+", "+mediaTypeDockerManifestV2, maxOCIManifestBytes)
		if err != nil {
			return pulledPlatformImage{}, err
		}
		if err := verifyDigestBytes(childBody, selected.Digest); err != nil {
			return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 的平台清单 SHA-256 校验失败", parsed.Raw))
		}
		manifestBytes = childBody
		manifestMediaType = normalizeMediaType(selected.MediaType)
		if manifestMediaType == "" {
			manifestMediaType = normalizeMediaType(childCT)
		}
	}

	var mf ociManifestDoc
	if err := json.Unmarshal(manifestBytes, &mf); err != nil || mf.Config.Digest == "" {
		return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 返回了不支持的镜像清单格式", parsed.Raw))
	}
	if mf.MediaType != "" {
		manifestMediaType = normalizeMediaType(mf.MediaType)
	}
	if manifestMediaType == "" {
		manifestMediaType = mediaTypeOCIImageManifest
	}
	cfgHex, ok := sha256Hex(mf.Config.Digest)
	if !ok {
		return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 的配置摘要格式无效", parsed.Raw))
	}

	// Download & verify config blob.
	cfgURL := fmt.Sprintf("https://%s/v2/%s/blobs/%s", parsed.Registry, parsed.Repository, mf.Config.Digest)
	cfgBytes, _, err := p.doRegistryGetBytes(ctx, parsed, cfgURL, "", maxOCIManifestBytes)
	if err != nil {
		return pulledPlatformImage{}, err
	}
	if err := verifyDigestBytes(cfgBytes, mf.Config.Digest); err != nil {
		return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 的配置 Blob SHA-256 校验失败", parsed.Raw))
	}
	var cfgMeta struct {
		OS           string `json:"os"`
		Architecture string `json:"architecture"`
	}
	if err := json.Unmarshal(cfgBytes, &cfgMeta); err != nil {
		return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("无法解析基础镜像 %s 的配置信息", parsed.Raw))
	}
	imgOS := strings.ToLower(strings.TrimSpace(cfgMeta.OS))
	imgArch := canonicalArch(cfgMeta.Architecture)
	if imgOS != "linux" || imgArch != wantArch {
		return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED",
			fmt.Sprintf("基础镜像 %s 的实际平台为 %s/%s，与目标平台 linux/%s 不符（ARM64 绝不回退 x64）", parsed.Raw, cfgMeta.OS, cfgMeta.Architecture, wantArch))
	}

	// Persist manifest & config blobs under blobs/sha256/.
	mfSum := sha256.Sum256(manifestBytes)
	mfHex := hex.EncodeToString(mfSum[:])
	if err := os.WriteFile(filepath.Join(blobsDir, mfHex), manifestBytes, 0600); err != nil {
		return pulledPlatformImage{}, err
	}
	if err := os.WriteFile(filepath.Join(blobsDir, cfgHex), cfgBytes, 0600); err != nil {
		return pulledPlatformImage{}, err
	}

	// Download & verify each layer blob.
	for idx, layer := range mf.Layers {
		layerHex, ok := sha256Hex(layer.Digest)
		if !ok {
			return pulledPlatformImage{}, rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 的层摘要无效", parsed.Raw))
		}
		destPath := filepath.Join(blobsDir, layerHex)
		if st, statErr := os.Stat(destPath); statErr == nil && st.Mode().IsRegular() && (layer.Size <= 0 || st.Size() == layer.Size) {
			if _, existingHex, hErr := fileSHA256(ctx, destPath); hErr == nil && existingHex == layerHex {
				continue
			}
		}
		layerURL := fmt.Sprintf("https://%s/v2/%s/blobs/%s", parsed.Registry, parsed.Repository, layer.Digest)
		if err := p.downloadAndVerifyBlob(ctx, parsed, layerURL, destPath, layerHex, layer.Size); err != nil {
			return pulledPlatformImage{}, err
		}
		p.log(fmt.Sprintf("[pull] %s（linux/%s）层 %d/%d 校验完成（%s）", parsed.Raw, wantArch, idx+1, len(mf.Layers), layer.Digest[:19]))
	}

	return pulledPlatformImage{
		Arch:              wantArch,
		ManifestMediaType: manifestMediaType,
		ManifestDigest:    "sha256:" + mfHex,
		ManifestBytes:     manifestBytes,
		ConfigDigest:      mf.Config.Digest,
		ConfigBytes:       cfgBytes,
		Layers:            mf.Layers,
		BlobsDir:          blobsDir,
	}, nil
}

func isManifestList(mediaType string, manifests []ociDescriptor, cfg *ociDescriptor) bool {
	if mediaType == mediaTypeOCIImageIndex || mediaType == mediaTypeDockerManifestList {
		return true
	}
	return len(manifests) > 0 && (cfg == nil || cfg.Digest == "")
}

func selectManifestForArch(manifests []ociDescriptor, wantArch string) (ociDescriptor, bool) {
	var fallback *ociDescriptor
	for i := range manifests {
		m := manifests[i]
		if m.Platform == nil {
			continue
		}
		if strings.EqualFold(m.Platform.OS, "unknown") || strings.EqualFold(m.Platform.Architecture, "unknown") {
			continue
		}
		if m.Annotations != nil && m.Annotations["vnd.docker.reference.type"] == "attestation-manifest" {
			continue
		}
		if !strings.EqualFold(m.Platform.OS, "linux") {
			continue
		}
		if canonicalArch(m.Platform.Architecture) != wantArch {
			continue
		}
		variant := strings.ToLower(strings.TrimSpace(m.Platform.Variant))
		if wantArch == "arm64" {
			if variant == "" || variant == "v8" {
				return m, true
			}
			continue
		}
		if variant == "" {
			return m, true
		}
		if fallback == nil {
			cp := m
			fallback = &cp
		}
	}
	if fallback != nil {
		return *fallback, true
	}
	return ociDescriptor{}, false
}

func (p *ociProxyPuller) doRegistryRequest(ctx context.Context, parsed parsedImageRef, endpoint, accept string) (*http.Response, error) {
	tokenKey := parsed.Registry + "/" + parsed.Repository
	send := func(token string) (*http.Response, error) {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
		if err != nil {
			return nil, rpc.Error("IMAGE_BASE_PULL_FAILED", "基础镜像请求地址无效")
		}
		req.Header.Set("User-Agent", "RelayDock-Core")
		if accept != "" {
			req.Header.Set("Accept", accept)
		}
		if token != "" {
			req.Header.Set("Authorization", "Bearer "+token)
		}
		resp, err := p.client.Do(req)
		if err != nil {
			return nil, p.classifyTransportError(ctx, err)
		}
		if resp.StatusCode == http.StatusProxyAuthRequired {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
			return nil, rpc.Error("IMAGE_PROXY_UNAVAILABLE", "代理服务器要求身份验证（HTTP 407），请检查代理用户名与密码")
		}
		return resp, nil
	}

	resp, err := send(p.tokens[tokenKey])
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusUnauthorized {
		return resp, nil
	}

	wwwAuth := resp.Header.Get("WWW-Authenticate")
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()

	realm, service, scope, ok := parseBearerChallenge(wwwAuth)
	if !ok {
		return nil, errRegistryAuthRequired
	}
	token, err := p.fetchBearerToken(ctx, realm, service, scope, parsed.Repository)
	if err != nil {
		return nil, err
	}
	p.tokens[tokenKey] = token
	resp, err = send(token)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
		_ = resp.Body.Close()
		return nil, errRegistryAuthRequired
	}
	return resp, nil
}

func (p *ociProxyPuller) doRegistryGetBytes(ctx context.Context, parsed parsedImageRef, endpoint, accept string, limit int64) ([]byte, string, error) {
	resp, err := p.doRegistryRequest(ctx, parsed, endpoint, accept)
	if err != nil {
		return nil, "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, "", errRegistryAuthRequired
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, "", rpc.Error("IMAGE_BASE_PULL_FAILED",
			fmt.Sprintf("拉取基础镜像 %s 失败：镜像仓库返回 HTTP %d", parsed.Raw, resp.StatusCode))
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return nil, "", p.classifyTransportError(ctx, err)
	}
	if int64(len(data)) > limit {
		return nil, "", rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 元数据响应超出体积上限", parsed.Raw))
	}
	return data, resp.Header.Get("Content-Type"), nil
}

func (p *ociProxyPuller) downloadAndVerifyBlob(ctx context.Context, parsed parsedImageRef, endpoint, destPath, expectedHex string, expectedSize int64) error {
	resp, err := p.doRegistryRequest(ctx, parsed, endpoint, "")
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return errRegistryAuthRequired
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return rpc.Error("IMAGE_BASE_PULL_FAILED",
			fmt.Sprintf("下载基础镜像 %s 层数据失败：HTTP %d", parsed.Raw, resp.StatusCode))
	}

	tmpPath := destPath + ".part"
	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return err
	}
	cleanup := true
	defer func() {
		_ = out.Close()
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	limited := io.LimitReader(resp.Body, maxOCILayerBytes+1)
	written, err := copyContext(ctx, io.MultiWriter(out, hasher), limited)
	if err != nil {
		return p.classifyTransportError(ctx, err)
	}
	if written > maxOCILayerBytes {
		return rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("基础镜像 %s 层体积超过安全上限（4 GiB）", parsed.Raw))
	}
	if expectedSize > 0 && written != expectedSize {
		return rpc.Error("IMAGE_BASE_PULL_FAILED",
			fmt.Sprintf("基础镜像 %s 层体积不匹配（期望 %d 字节，实际 %d 字节）", parsed.Raw, expectedSize, written))
	}
	actualHex := hex.EncodeToString(hasher.Sum(nil))
	if actualHex != expectedHex {
		return rpc.Error("IMAGE_BASE_PULL_FAILED",
			fmt.Sprintf("基础镜像 %s 层 SHA-256 校验不匹配，疑似传输损坏或被篡改", parsed.Raw))
	}
	if err := out.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func (p *ociProxyPuller) fetchBearerToken(ctx context.Context, realm, service, scope, repo string) (string, error) {
	u, err := url.Parse(realm)
	if err != nil || u == nil || u.Hostname() == "" || u.User != nil || !strings.EqualFold(u.Scheme, "https") {
		return "", rpc.Error("IMAGE_BASE_PULL_FAILED", "镜像仓库鉴权地址无效或非 HTTPS")
	}
	q := u.Query()
	if service != "" {
		q.Set("service", service)
	}
	if scope != "" {
		q.Set("scope", scope)
	} else if repo != "" {
		q.Set("scope", "repository:"+repo+":pull")
	}
	u.RawQuery = q.Encode()

	tokCtx, cancel := context.WithTimeout(ctx, ociTokenHTTPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(tokCtx, http.MethodGet, u.String(), nil)
	if err != nil {
		return "", rpc.Error("IMAGE_BASE_PULL_FAILED", "无法构造镜像仓库匿名令牌请求")
	}
	req.Header.Set("User-Agent", "RelayDock-Core")
	req.Header.Set("Accept", "application/json")

	resp, err := p.client.Do(req)
	if err != nil {
		return "", p.classifyTransportError(ctx, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusProxyAuthRequired {
		return "", rpc.Error("IMAGE_PROXY_UNAVAILABLE", "代理服务器要求身份验证（HTTP 407），请检查代理用户名与密码")
	}
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return "", errRegistryAuthRequired
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", rpc.Error("IMAGE_BASE_PULL_FAILED", fmt.Sprintf("镜像仓库匿名令牌换取失败：HTTP %d", resp.StatusCode))
	}
	body, err := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if err != nil {
		return "", p.classifyTransportError(ctx, err)
	}
	var payload struct {
		Token       string `json:"token"`
		AccessToken string `json:"access_token"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return "", rpc.Error("IMAGE_BASE_PULL_FAILED", "镜像仓库返回的令牌响应格式无效")
	}
	tok := strings.TrimSpace(payload.Token)
	if tok == "" {
		tok = strings.TrimSpace(payload.AccessToken)
	}
	if tok == "" {
		return "", errRegistryAuthRequired
	}
	return tok, nil
}

func (p *ociProxyPuller) classifyTransportError(ctx context.Context, err error) error {
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		return rpc.Error(fault.Code, safeLineWithRedact(fault.Message, 280, p.opts.Redact))
	}
	lower := strings.ToLower(err.Error())
	if strings.Contains(lower, "proxy authentication required") || strings.Contains(lower, "status code 407") || strings.Contains(lower, "407 ") {
		return rpc.Error("IMAGE_PROXY_UNAVAILABLE", "代理服务器要求身份验证（HTTP 407），请检查代理用户名与密码")
	}
	if strings.Contains(lower, "username/password authentication failed") ||
		strings.Contains(lower, "no acceptable authentication methods") ||
		(strings.Contains(lower, "socks") && strings.Contains(lower, "authentication failed")) {
		return rpc.Error("IMAGE_PROXY_UNAVAILABLE", "SOCKS5 代理身份验证失败，请检查代理用户名与密码")
	}
	if strings.Contains(lower, "proxyconnect") || strings.Contains(lower, "socks connect") || strings.Contains(lower, "socks") && strings.Contains(lower, "connect") {
		return fmt.Errorf("%w: %w", errProxyDialFailed, rpc.Error("IMAGE_PROXY_UNAVAILABLE",
			"无法连接所配置的代理服务器："+safeLineWithRedact(err.Error(), 180, p.opts.Redact)))
	}
	if p.opts.Proxy.Active() {
		var netErr *net.OpError
		var dnsErr *net.DNSError
		if (errors.As(err, &netErr) && netErr.Op == "dial") || errors.As(err, &dnsErr) {
			return fmt.Errorf("%w: %w", errProxyDialFailed, rpc.Error("IMAGE_PROXY_UNAVAILABLE",
				"无法连接所配置的代理服务器："+safeLineWithRedact(err.Error(), 180, p.opts.Redact)))
		}
	}
	return rpc.Error("IMAGE_BASE_PULL_FAILED", "基础镜像网络拉取失败："+safeLineWithRedact(err.Error(), 200, p.opts.Redact))
}

func parseBearerChallenge(header string) (realm, service, scope string, ok bool) {
	trimmed := strings.TrimSpace(header)
	if len(trimmed) < 7 || !strings.EqualFold(trimmed[:7], "bearer ") {
		return "", "", "", false
	}
	rest := strings.TrimSpace(trimmed[7:])
	params := make(map[string]string)
	for len(rest) > 0 {
		rest = strings.TrimLeft(rest, " \t,")
		if rest == "" {
			break
		}
		eq := strings.IndexByte(rest, '=')
		if eq <= 0 {
			break
		}
		key := strings.ToLower(strings.TrimSpace(rest[:eq]))
		rest = strings.TrimLeft(rest[eq+1:], " \t")
		var val string
		if len(rest) > 0 && rest[0] == '"' {
			rest = rest[1:]
			var sb strings.Builder
			closed := false
			for i := 0; i < len(rest); i++ {
				if rest[i] == '\\' && i+1 < len(rest) {
					sb.WriteByte(rest[i+1])
					i++
					continue
				}
				if rest[i] == '"' {
					rest = rest[i+1:]
					closed = true
					break
				}
				sb.WriteByte(rest[i])
			}
			if !closed {
				return "", "", "", false
			}
			val = sb.String()
		} else {
			comma := strings.IndexByte(rest, ',')
			if comma >= 0 {
				val = strings.TrimSpace(rest[:comma])
				rest = rest[comma+1:]
			} else {
				val = strings.TrimSpace(rest)
				rest = ""
			}
		}
		params[key] = val
	}
	if params["realm"] == "" {
		return "", "", "", false
	}
	return params["realm"], params["service"], params["scope"], true
}

func normalizeMediaType(mt string) string {
	if semi := strings.IndexByte(mt, ';'); semi >= 0 {
		mt = mt[:semi]
	}
	return strings.ToLower(strings.TrimSpace(mt))
}

func sha256Hex(digest string) (string, bool) {
	m := sha256DigestRe.FindStringSubmatch(strings.TrimSpace(digest))
	if len(m) != 2 {
		return "", false
	}
	return m[1], true
}

func verifyDigestBytes(data []byte, expectedDigest string) error {
	expectedHex, ok := sha256Hex(expectedDigest)
	if !ok {
		return fmt.Errorf("invalid digest format")
	}
	sum := sha256.Sum256(data)
	if hex.EncodeToString(sum[:]) != expectedHex {
		return fmt.Errorf("sha256 mismatch")
	}
	return nil
}

// writeOCILayout writes oci-layout and index.json for a single-platform or
// multi-platform image directory. When multiple platforms are present for the
// same FROM reference, index.json points to a single nested OCI image index
// blob so BuildKit resolves the right platform per stage automatically.
func writeOCILayout(layoutDir string, images []pulledPlatformImage) error {
	if len(images) == 0 {
		return errors.New("no images to write to OCI layout")
	}
	if err := os.WriteFile(filepath.Join(layoutDir, "oci-layout"), []byte(`{"imageLayoutVersion":"1.0.0"}`), 0600); err != nil {
		return err
	}
	descs := make([]ociDescriptor, 0, len(images))
	for _, img := range images {
		descs = append(descs, ociDescriptor{
			MediaType: img.ManifestMediaType,
			Digest:    img.ManifestDigest,
			Size:      int64(len(img.ManifestBytes)),
			Platform: &ociPlatform{
				OS:           "linux",
				Architecture: img.Arch,
			},
		})
	}
	var rootIndex ociIndexDoc
	if len(descs) == 1 {
		rootIndex = ociIndexDoc{
			SchemaVersion: 2,
			MediaType:     mediaTypeOCIImageIndex,
			Manifests:     descs,
		}
	} else {
		nested := ociIndexDoc{
			SchemaVersion: 2,
			MediaType:     mediaTypeOCIImageIndex,
			Manifests:     descs,
		}
		nestedBytes, err := json.Marshal(nested)
		if err != nil {
			return err
		}
		sum := sha256.Sum256(nestedBytes)
		nestedHex := hex.EncodeToString(sum[:])
		if err := os.WriteFile(filepath.Join(layoutDir, "blobs", "sha256", nestedHex), nestedBytes, 0600); err != nil {
			return err
		}
		rootIndex = ociIndexDoc{
			SchemaVersion: 2,
			MediaType:     mediaTypeOCIImageIndex,
			Manifests: []ociDescriptor{{
				MediaType: mediaTypeOCIImageIndex,
				Digest:    "sha256:" + nestedHex,
				Size:      int64(len(nestedBytes)),
			}},
		}
	}
	indexBytes, err := json.Marshal(rootIndex)
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(layoutDir, "index.json"), indexBytes, 0600)
}

// packOCILayoutsTar archives one or more OCI layout directories into a single
// uncompressed tar stream (layer blobs are already compressed) for SFTP upload
// to a remote Buildx >= 0.10 engine.
func packOCILayoutsTar(ctx context.Context, contexts []pulledBuildContext, destTar string) (int64, string, error) {
	out, err := os.OpenFile(destTar, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return 0, "", err
	}
	cleanup := true
	defer func() {
		_ = out.Close()
		if cleanup {
			_ = os.Remove(destTar)
		}
	}()

	hasher := sha256.New()
	cw := &countingWriter{w: io.MultiWriter(out, hasher)}
	tw := tar.NewWriter(cw)

	for _, c := range contexts {
		err = filepath.WalkDir(c.OCILayoutDir, func(p string, d os.DirEntry, walkErr error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if walkErr != nil {
				return walkErr
			}
			rel, err := filepath.Rel(c.OCILayoutDir, p)
			if err != nil {
				return err
			}
			if rel == "." {
				return nil
			}
			tarName := path.Join(c.RelDir, filepath.ToSlash(rel))
			if d.IsDir() {
				return tw.WriteHeader(&tar.Header{
					Name:     tarName + "/",
					Typeflag: tar.TypeDir,
					Mode:     0755,
				})
			}
			info, err := d.Info()
			if err != nil || !info.Mode().IsRegular() {
				return err
			}
			if err := tw.WriteHeader(&tar.Header{
				Name: tarName,
				Mode: 0644,
				Size: info.Size(),
			}); err != nil {
				return err
			}
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			_, copyErr := copyContext(ctx, tw, f)
			_ = f.Close()
			return copyErr
		})
		if err != nil {
			return 0, "", err
		}
	}
	if err := tw.Close(); err != nil {
		return 0, "", err
	}
	if err := out.Close(); err != nil {
		return 0, "", err
	}
	cleanup = false
	return cw.n, hex.EncodeToString(hasher.Sum(nil)), nil
}

// writeDockerLoadTar converts pulled base images into a classic Docker
// `docker load -i` tar archive with manifest.json and repositories.
func writeDockerLoadTar(ctx context.Context, bundles []pulledImageBundle, targetArch, destTar string, logFn func(string)) (int64, string, error) {
	out, err := os.OpenFile(destTar, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return 0, "", err
	}
	cleanup := true
	defer func() {
		_ = out.Close()
		if cleanup {
			_ = os.Remove(destTar)
		}
	}()

	hasher := sha256.New()
	cw := &countingWriter{w: io.MultiWriter(out, hasher)}
	tw := tar.NewWriter(cw)

	type dockerManifestEntry struct {
		Config   string   `json:"Config"`
		RepoTags []string `json:"RepoTags"`
		Layers   []string `json:"Layers"`
	}
	var manifestEntries []dockerManifestEntry
	repositories := make(map[string]map[string]string)
	writtenFiles := make(map[string]bool)

	writeBytes := func(name string, data []byte) error {
		if writtenFiles[name] {
			return nil
		}
		writtenFiles[name] = true
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0644, Size: int64(len(data))}); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}

	for _, b := range bundles {
		if len(b.Images) == 0 {
			continue
		}
		repo, tag, hasRepoTag := dockerLoadRepoTag(b.FromRef)
		if !hasRepoTag {
			if logFn != nil {
				logFn(fmt.Sprintf("[pull] 警告：基础镜像 %s 仅包含摘要而无标签，docker load 回退模式无法为其绑定 RepoTag，已跳过导入（如需离线注入摘要镜像，请在启用 containerd 镜像存储或 BuildKit >= 0.11 的 docker-container 驱动且 Buildx >= 0.10 的环境构建）", b.FromRef))
			}
			continue
		}
		if strings.Contains(b.FromRef, "@") && logFn != nil {
			logFn(fmt.Sprintf("[pull] 警告：基础镜像 %s 同时包含标签与摘要，docker load 回退模式仅能按标签 %s:%s 导入且不会写入清单摘要，传统存储后端构建时可能仍需回源校验摘要", b.FromRef, repo, tag))
		}

		// Prefer targetArch when a single reference has multiple platform manifests
		// (e.g. FROM --platform=$BUILDPLATFORM + FROM targetArch); never silently
		// load amd64 in place of arm64.
		img := b.Images[0]
		for _, candidate := range b.Images {
			if candidate.Arch == targetArch {
				img = candidate
				break
			}
		}
		if len(b.Images) > 1 && logFn != nil {
			arches := make([]string, 0, len(b.Images))
			for _, candidate := range b.Images {
				arches = append(arches, candidate.Arch)
			}
			logFn(fmt.Sprintf("[pull] 警告：docker load 回退模式无法为同一镜像标签 %s 同时加载多平台清单（%s），将仅导入目标平台 linux/%s（如需多平台 OCI 布局注入，请启用 containerd 镜像存储或 BuildKit >= 0.11 的 docker-container 驱动）",
				b.FromRef, strings.Join(arches, "/"), img.Arch))
		}

		cfgHex, ok := sha256Hex(img.ConfigDigest)
		if !ok {
			continue
		}
		cfgFile := cfgHex + ".json"
		if err := writeBytes(cfgFile, img.ConfigBytes); err != nil {
			return 0, "", err
		}

		layerPaths := make([]string, 0, len(img.Layers))
		lastID := cfgHex
		for _, layer := range img.Layers {
			lHex, ok := sha256Hex(layer.Digest)
			if !ok {
				continue
			}
			entryName := lHex + "/layer.tar"
			layerPaths = append(layerPaths, entryName)
			lastID = lHex
			if writtenFiles[entryName] {
				continue
			}
			writtenFiles[entryName] = true
			srcPath := filepath.Join(img.BlobsDir, lHex)
			info, err := os.Stat(srcPath)
			if err != nil {
				return 0, "", err
			}
			if err := tw.WriteHeader(&tar.Header{Name: entryName, Mode: 0644, Size: info.Size()}); err != nil {
				return 0, "", err
			}
			f, err := os.Open(srcPath)
			if err != nil {
				return 0, "", err
			}
			_, copyErr := copyContext(ctx, tw, f)
			_ = f.Close()
			if copyErr != nil {
				return 0, "", copyErr
			}
		}

		repoTags := []string{repo + ":" + tag}
		if repositories[repo] == nil {
			repositories[repo] = make(map[string]string)
		}
		repositories[repo][tag] = lastID
		manifestEntries = append(manifestEntries, dockerManifestEntry{
			Config:   cfgFile,
			RepoTags: repoTags,
			Layers:   layerPaths,
		})
	}

	if len(manifestEntries) == 0 {
		return 0, "", nil
	}

	mfBytes, err := json.Marshal(manifestEntries)
	if err != nil {
		return 0, "", err
	}
	if err := writeBytes("manifest.json", mfBytes); err != nil {
		return 0, "", err
	}
	repoBytes, err := json.Marshal(repositories)
	if err != nil {
		return 0, "", err
	}
	if err := writeBytes("repositories", repoBytes); err != nil {
		return 0, "", err
	}
	if err := tw.Close(); err != nil {
		return 0, "", err
	}
	if err := out.Close(); err != nil {
		return 0, "", err
	}
	cleanup = false
	return cw.n, hex.EncodeToString(hasher.Sum(nil)), nil
}
