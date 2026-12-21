package imagebuild

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	defaultDockerHubBaseURL = "https://hub.docker.com"
	hubHTTPTimeout          = 15 * time.Second
	hubMaxBodyBytes         = 2 << 20 // 2 MiB response body cap
	hubMaxRedirects         = 5
	hubCacheTTL             = 2 * time.Minute
	hubCacheMaxEntries      = 64
	hubMaxDescRunes         = 300
	hubDefaultPage          = 1
	hubDefaultPageSize      = 20
	hubMaxPageSize          = 50
	hubMaxPage              = 100
	hubMaxQueryLen          = 128
)

var (
	hubRepoSegRe        = regexp.MustCompile(`^[a-z0-9]+(?:[._-][a-z0-9]+)*$`)
	hubJDKRuntimeRe     = regexp.MustCompile(`(?i)(?:jdk|jre)\s*(?:1\.)?(8|11|17|21)\b`)
	hubJavaRuntimeRe    = regexp.MustCompile(`(?i)java\s*(?:1\.)?(8|11|17|21)\b`)
	hubNodeRuntimeRe    = regexp.MustCompile(`(?i)(?:node(?:\.js)?\s*v?|(?:^|[^0-9.])v?)(24|22|20|18)(?:[^0-9]|$)`)
	hubPythonRuntimeRe  = regexp.MustCompile(`(?i)(?:python[- ]?)?(3\.(?:13|12|11|10|9))\b`)
	hubGoRuntimeRe      = regexp.MustCompile(`\b(1\.\d{1,2})\b`)
	hubDigestSafeRe     = regexp.MustCompile(`^[A-Za-z0-9_+.:=-]{1,128}$`)
	hubWhitespaceSpanRe = regexp.MustCompile(`\s+`)
)

type hubCacheEntry struct {
	payload   []byte
	expiresAt time.Time
}

type dockerHubCache struct {
	mu         sync.Mutex
	ttl        time.Duration
	maxEntries int
	entries    map[string]hubCacheEntry
}

func newDockerHubCache(ttl time.Duration, maxEntries int) *dockerHubCache {
	return &dockerHubCache{
		ttl:        ttl,
		maxEntries: maxEntries,
		entries:    make(map[string]hubCacheEntry),
	}
}

func (c *dockerHubCache) get(key string, out any) bool {
	if c == nil {
		return false
	}
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	ent, ok := c.entries[key]
	if !ok {
		return false
	}
	if !now.Before(ent.expiresAt) {
		delete(c.entries, key)
		return false
	}
	return json.Unmarshal(ent.payload, out) == nil
}

func (c *dockerHubCache) set(key string, value any) {
	if c == nil || c.maxEntries <= 0 {
		return
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return
	}
	now := time.Now()
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, ent := range c.entries {
		if !now.Before(ent.expiresAt) {
			delete(c.entries, k)
		}
	}
	if _, exists := c.entries[key]; !exists && len(c.entries) >= c.maxEntries {
		var oldestKey string
		var oldestTime time.Time
		for k, ent := range c.entries {
			if oldestKey == "" || ent.expiresAt.Before(oldestTime) {
				oldestKey = k
				oldestTime = ent.expiresAt
			}
		}
		if oldestKey != "" {
			delete(c.entries, oldestKey)
		}
	}
	c.entries[key] = hubCacheEntry{
		payload:   raw,
		expiresAt: now.Add(c.ttl),
	}
}

func extractJDKVersion(detectedRuntime string) string {
	if m := hubJDKRuntimeRe.FindStringSubmatch(detectedRuntime); len(m) == 2 {
		return m[1]
	}
	if m := hubJavaRuntimeRe.FindStringSubmatch(detectedRuntime); len(m) == 2 {
		return m[1]
	}
	return "17"
}

func extractTomcatVersion(detectedRuntime string) string {
	lower := strings.ToLower(detectedRuntime)
	if strings.Contains(lower, "10.1") || strings.Contains(lower, "tomcat 10") || strings.Contains(lower, "jakarta") {
		return "10.1"
	}
	return "9"
}

func extractNodeVersion(detectedRuntime string) string {
	if m := hubNodeRuntimeRe.FindStringSubmatch(detectedRuntime); len(m) == 2 {
		return m[1]
	}
	return "20"
}

func extractPythonVersion(detectedRuntime string) string {
	if m := hubPythonRuntimeRe.FindStringSubmatch(detectedRuntime); len(m) == 2 {
		return m[1]
	}
	return "3.12"
}

func extractGoVersion(detectedRuntime string) string {
	if m := hubGoRuntimeRe.FindStringSubmatch(detectedRuntime); len(m) == 2 {
		return m[1]
	}
	return "1.24"
}

func dedupeStrings(items []string) []string {
	out := make([]string, 0, len(items))
	for _, s := range items {
		if s == "" || slices.Contains(out, s) {
			continue
		}
		out = append(out, s)
	}
	return out
}

func makeRecommendedRepo(repo, description, reason string, isOfficial bool, tags ...string) HubRepoItem {
	ns := "library"
	name := repo
	if repo == "scratch" {
		ns = ""
	} else if first, rest, ok := strings.Cut(repo, "/"); ok {
		ns = first
		name = rest
	}
	return HubRepoItem{
		Repository:        repo,
		Namespace:         ns,
		Name:              name,
		Description:       description,
		IsOfficial:        isOfficial,
		Recommended:       true,
		RecommendedReason: reason,
		SuggestedTags:     dedupeStrings(tags),
	}
}

func recommendedHubRepos(projectKind, role, detectedRuntime, javaBuildTool, javaPackaging string) []HubRepoItem {
	r := strings.ToLower(strings.TrimSpace(role))
	if r == "" {
		r = "runtime"
	}
	kind := strings.TrimSpace(projectKind)

	if r == "builder" {
		switch kind {
		case "java-source":
			jdk := extractJDKVersion(detectedRuntime)
			if strings.EqualFold(strings.TrimSpace(javaBuildTool), "gradle") {
				return []HubRepoItem{
					makeRecommendedRepo("gradle", "Gradle 官方构建镜像", "适合 Gradle Java "+jdk+" 项目编译打包", true,
						"8-jdk"+jdk, "8-jdk"+jdk+"-alpine", "8-jdk"+jdk+"-jammy"),
				}
			}
			return []HubRepoItem{
				makeRecommendedRepo("maven", "Apache Maven 官方构建镜像", "适合 Maven Java "+jdk+" 项目编译打包", true,
					"3.9-eclipse-temurin-"+jdk, "3.9-eclipse-temurin-"+jdk+"-alpine", "3.9-amazoncorretto-"+jdk),
			}
		case "go-source":
			goVer := extractGoVersion(detectedRuntime)
			return []HubRepoItem{
				makeRecommendedRepo("golang", "Go 官方编译工具链镜像", "适配 Go "+goVer+" 源码交叉编译", true,
					goVer+"-alpine", goVer+"-bookworm", "1.24-alpine", "1.23-alpine"),
			}
		case "frontend-source":
			nodeVer := extractNodeVersion(detectedRuntime)
			return []HubRepoItem{
				makeRecommendedRepo("node", "Node.js 官方前端构建镜像", "适配 Node.js "+nodeVer+" 前端工程构建", true,
					nodeVer+"-alpine", "22-alpine", "20-alpine", "18-alpine"),
			}
		default:
			return []HubRepoItem{}
		}
	}

	switch {
	case kind == "java-jar" || (kind == "java-source" && strings.ToLower(strings.TrimSpace(javaPackaging)) != "war"):
		jdk := extractJDKVersion(detectedRuntime)
		return []HubRepoItem{
			makeRecommendedRepo("eclipse-temurin", "Eclipse Adoptium Temurin OpenJDK 官方镜像", "推荐 JDK "+jdk+" 运行环境，社区维护活跃且多架构齐全", true,
				jdk+"-jre", jdk+"-jre-alpine", jdk+"-jre-jammy", jdk+"-jdk"),
			makeRecommendedRepo("amazoncorretto", "Amazon Corretto OpenJDK 发行版", "AWS 长期支持 JDK "+jdk+"，支持 Alpine 与 Amazon Linux", true,
				jdk+"-alpine-jdk", jdk+"-al2023-headless", jdk),
			makeRecommendedRepo("azul/zulu-openjdk-alpine", "Azul Zulu Alpine OpenJDK 镜像", "体积轻量的 Alpine JRE/JDK "+jdk+" 运行时", false,
				jdk+"-jre", jdk),
			makeRecommendedRepo("bellsoft/liberica-openjre-alpine", "BellSoft Liberica OpenJRE Alpine", "精简 musl Alpine JRE "+jdk+"，适合小体积 Java 容器", false,
				jdk, "latest"),
			makeRecommendedRepo("ibm-semeru-runtimes", "IBM Semeru OpenJ9 运行时镜像", "低内存占用 OpenJ9 JVM，适合 JDK "+jdk+" 微服务", true,
				"open-"+jdk+"-jre", "open-"+jdk+"-jre-jammy"),
		}

	case kind == "java-war" || (kind == "java-source" && strings.ToLower(strings.TrimSpace(javaPackaging)) == "war"):
		tv := extractTomcatVersion(detectedRuntime)
		jdk := extractJDKVersion(detectedRuntime)
		return []HubRepoItem{
			makeRecommendedRepo("tomcat", "Apache Tomcat 官方 Servlet 容器", "适配 Tomcat "+tv+" / JDK "+jdk+" WAR 应用部署", true,
				tv+"-jre"+jdk+"-temurin", tv+"-jre"+jdk+"-temurin-jammy", tv+"-jdk"+jdk+"-corretto"),
			makeRecommendedRepo("tomee", "Apache TomEE Java EE 容器镜像", "适合需要 Jakarta EE / MicroProfile 能力的 WAR 包", true,
				"9-jre"+jdk+"-temurin", "10-jre"+jdk+"-temurin"),
		}

	case kind == "go-binary" || kind == "go-source":
		if strings.Contains(strings.ToLower(detectedRuntime), "glibc") {
			return []HubRepoItem{
				makeRecommendedRepo("debian", "Debian 官方精简基础镜像", "原生包含 glibc，兼容动态链接 Linux 二进制", true,
					"bookworm-slim", "stable-slim", "trixie-slim"),
				makeRecommendedRepo("ubuntu", "Ubuntu 官方基础镜像", "完整 glibc 运行库，适合需要常见系统依赖的二进制", true,
					"24.04", "22.04"),
				makeRecommendedRepo("alpine", "Alpine Linux 超轻量镜像", "仅静态/musl 兼容，glibc 动态链接二进制无法直接运行", true,
					"3.20", "3.21"),
				makeRecommendedRepo("busybox", "BusyBox 极简工具集镜像", "可选 glibc 或 musl 变体，适合轻量运行环境", true,
					"glibc", "musl"),
			}
		}
		return []HubRepoItem{
			makeRecommendedRepo("alpine", "Alpine Linux 超轻量镜像", "体积极小，适合静态编译 Go / musl 二进制", true,
				"3.20", "3.21", "3.19"),
			makeRecommendedRepo("debian", "Debian 官方精简基础镜像", "完整 glibc 兼容层，适合 CGO 或动态链接二进制", true,
				"bookworm-slim", "stable-slim"),
			makeRecommendedRepo("ubuntu", "Ubuntu 官方基础镜像", "通用 glibc 环境与成熟软件源", true,
				"24.04", "22.04"),
			makeRecommendedRepo("busybox", "BusyBox 极简工具集镜像", "仅含基础 shell 工具，镜像体积最小化", true,
				"latest", "musl"),
			makeRecommendedRepo("scratch", "Docker 内置空白基础镜像", "仅静态编译零依赖二进制适用（无 shell / 证书 / 时区数据）", true,
				"scratch"),
		}

	case kind == "node-backend":
		ver := extractNodeVersion(detectedRuntime)
		return []HubRepoItem{
			makeRecommendedRepo("node", "Node.js 官方运行时镜像", "适配 Node.js "+ver+" 后端服务", true,
				ver+"-alpine", ver+"-slim", ver+"-bookworm-slim", "22-alpine", "20-alpine", "18-alpine"),
			makeRecommendedRepo("oven/bun", "Bun 高性能 JS/TS 运行时", "备选高速运行时，需配合 bun 启动命令使用", false,
				"1-alpine", "1-slim"),
		}

	case kind == "python-backend":
		ver := extractPythonVersion(detectedRuntime)
		return []HubRepoItem{
			makeRecommendedRepo("python", "Python 官方运行时镜像", "适配 Python "+ver+" 后端服务", true,
				ver+"-slim", ver+"-alpine", ver+"-bookworm", "3.12-slim", "3.11-slim", "3.13-slim"),
			makeRecommendedRepo("continuumio/miniconda3", "Miniconda3 Python 科学计算发行版", "适合依赖 Conda 环境与科学计算包的应用", false,
				"latest"),
		}

	case kind == "frontend-static" || kind == "frontend-source":
		return []HubRepoItem{
			makeRecommendedRepo("nginx", "Nginx 官方静态资源服务器", "适合托管 SPA / 静态前端资源，支持多架构 Alpine 变体", true,
				"1.27-alpine", "1.25-alpine", "stable-alpine", "mainline-alpine", "1.27-alpine-slim"),
			makeRecommendedRepo("nginxinc/nginx-unprivileged", "Nginx 非 root 安全镜像", "默认非 root 用户运行，建议将容器端口设为 8080", false,
				"1.27-alpine", "stable-alpine"),
		}

	default:
		return []HubRepoItem{}
	}
}

func allFallbackHubRepos() []HubRepoItem {
	sources := [][]HubRepoItem{
		recommendedHubRepos("java-jar", "runtime", "JDK 17", "", ""),
		recommendedHubRepos("java-war", "runtime", "Tomcat 9 / JDK 17", "", "war"),
		recommendedHubRepos("go-binary", "runtime", "Linux ELF", "", ""),
		recommendedHubRepos("node-backend", "runtime", "Node.js 20", "", ""),
		recommendedHubRepos("python-backend", "runtime", "Python 3.12", "", ""),
		recommendedHubRepos("frontend-static", "runtime", "", "", ""),
		recommendedHubRepos("java-source", "builder", "JDK 17", "maven", "jar"),
		recommendedHubRepos("java-source", "builder", "JDK 17", "gradle", "jar"),
		recommendedHubRepos("go-source", "builder", "Go 1.24", "", ""),
		recommendedHubRepos("frontend-source", "builder", "Node.js 20", "", ""),
	}
	seen := make(map[string]bool)
	out := make([]HubRepoItem, 0, 24)
	for _, list := range sources {
		for _, item := range list {
			if seen[item.Repository] {
				continue
			}
			seen[item.Repository] = true
			out = append(out, item)
		}
	}
	return out
}

func parseDockerHubRepo(raw string) (canonical, namespace, repo string, isScratch bool, err error) {
	bad := rpc.Error("IMAGE_HUB_INVALID_REPO", "Docker Hub 仓库名称无效；仅支持官方镜像名（如 nginx）或 namespace/repo（不含域名、标签、摘要与特殊字符）")
	if hasControlChar(raw) {
		return "", "", "", false, bad
	}
	v := strings.TrimSpace(raw)
	if v == "" || len(v) > 128 {
		return "", "", "", false, bad
	}
	if strings.ContainsAny(v, " \t\r\n:@?#\\") || strings.Contains(v, "..") {
		return "", "", "", false, bad
	}
	if strings.Count(v, "/") > 1 {
		return "", "", "", false, bad
	}
	v = strings.ToLower(v)
	if !strings.Contains(v, "/") {
		if !hubRepoSegRe.MatchString(v) || !imageNamePattern.MatchString(v) {
			return "", "", "", false, bad
		}
		if v == "scratch" {
			return "scratch", "", "scratch", true, nil
		}
		return v, "library", v, false, nil
	}
	ns, name, _ := strings.Cut(v, "/")
	if ns == "" || name == "" || strings.Contains(ns, ".") || ns == "localhost" {
		return "", "", "", false, bad
	}
	if !hubRepoSegRe.MatchString(ns) || !hubRepoSegRe.MatchString(name) {
		return "", "", "", false, bad
	}
	if ns == "library" {
		return name, "library", name, false, nil
	}
	canonical = ns + "/" + name
	if !imageNamePattern.MatchString(canonical) {
		return "", "", "", false, bad
	}
	return canonical, ns, name, false, nil
}

func cleanHubText(raw string, maxRunes int) string {
	var b strings.Builder
	b.Grow(len(raw))
	for _, r := range raw {
		if r == '\r' || r == '\n' || r == '\t' {
			b.WriteByte(' ')
			continue
		}
		if r < 0x20 || r == 0x7f || (r >= 0x80 && r <= 0x9f) {
			continue
		}
		b.WriteRune(r)
	}
	s := strings.TrimSpace(hubWhitespaceSpanRe.ReplaceAllString(b.String(), " "))
	if maxRunes > 0 && utf8.RuneCountInString(s) > maxRunes {
		runes := []rune(s)
		return strings.TrimSpace(string(runes[:maxRunes]))
	}
	return s
}

func cleanHubDigest(raw string) string {
	v := strings.TrimSpace(raw)
	if v == "" || hasControlChar(v) || !hubDigestSafeRe.MatchString(v) {
		return ""
	}
	return v
}

func isAllowedDockerHubHost(host string) bool {
	h := strings.ToLower(strings.TrimSuffix(strings.TrimSpace(host), "."))
	return h == "hub.docker.com" || strings.HasSuffix(h, ".docker.com")
}

func normalizeHubPagination(page, pageSize int) (int, int) {
	if page <= 0 {
		page = hubDefaultPage
	} else if page > hubMaxPage {
		page = hubMaxPage
	}
	if pageSize <= 0 {
		pageSize = hubDefaultPageSize
	} else if pageSize > hubMaxPageSize {
		pageSize = hubMaxPageSize
	}
	return page, pageSize
}

func (s *Service) newHubHTTPClient(proxyCfg *runtimeProxyConfig) (*http.Client, *http.Transport, string, error) {
	baseURLStr := strings.TrimRight(strings.TrimSpace(s.hubBaseURL), "/")
	if baseURLStr == "" {
		baseURLStr = defaultDockerHubBaseURL
	}
	baseParsed, err := url.Parse(baseURLStr)
	if err != nil || baseParsed.Hostname() == "" || (baseParsed.Scheme != "https" && baseParsed.Scheme != "http") {
		return nil, nil, "", errors.New("Docker Hub 地址无效")
	}
	tr := &http.Transport{
		TLSHandshakeTimeout:    10 * time.Second,
		ResponseHeaderTimeout:  hubHTTPTimeout,
		IdleConnTimeout:        30 * time.Second,
		MaxResponseHeaderBytes: 64 * 1024,
		DialContext: (&net.Dialer{
			Timeout:   10 * time.Second,
			KeepAlive: 30 * time.Second,
		}).DialContext,
	}
	if s.hubTLSConfig != nil {
		tr.TLSClientConfig = s.hubTLSConfig.Clone()
	}
	if proxyCfg.Active() {
		tr.Proxy = func(req *http.Request) (*url.URL, error) {
			if req == nil || req.URL == nil {
				return nil, nil
			}
			if matchesNoProxy(urlHostWithDefaultPort(req.URL), proxyCfg.NoProxy) {
				return nil, nil
			}
			switch strings.ToLower(req.URL.Scheme) {
			case "https":
				if proxyCfg.HTTPSProxy != nil {
					return proxyCfg.HTTPSProxy, nil
				}
				return proxyCfg.HTTPProxy, nil
			case "http":
				return proxyCfg.HTTPProxy, nil
			default:
				return nil, nil
			}
		}
	}
	client := &http.Client{
		Timeout:   hubHTTPTimeout,
		Transport: tr,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > hubMaxRedirects {
				return errors.New("重定向次数过多")
			}
			prev := via[len(via)-1].URL
			next := req.URL
			if next == nil || next.Hostname() == "" || next.User != nil {
				return errors.New("拒绝不安全的重定向地址")
			}
			if strings.EqualFold(prev.Scheme, "https") && !strings.EqualFold(next.Scheme, "https") {
				return errors.New("拒绝从 HTTPS 降级到 HTTP 的重定向")
			}
			if !sameOriginURL(baseParsed, next) && !isAllowedDockerHubHost(next.Hostname()) {
				return errors.New("拒绝跳转到非 Docker Hub 域名")
			}
			if !sameOriginURL(via[0].URL, next) || !sameOriginURL(prev, next) {
				req.Header.Del("Authorization")
				req.Header.Del("Proxy-Authorization")
			}
			req.Header.Set("User-Agent", "RelayDock-Core")
			return nil
		},
	}
	return client, tr, baseURLStr, nil
}

func (s *Service) resolveHubProxy(ctx context.Context, p *ImageBuildProxy, proxyPassword string) (*runtimeProxyConfig, func(string) string, error) {
	if err := validateProxySpec(p); err != nil {
		return nil, nil, err
	}
	proxyCfg, err := s.resolveRuntimeProxy(ctx, p, proxyPassword)
	if err != nil {
		return nil, nil, err
	}
	var secrets []string
	if proxyCfg != nil {
		secrets = append(secrets, proxyCfg.Secrets...)
	}
	if proxyPassword != "" {
		secrets = append(secrets, proxyPassword)
	}
	return proxyCfg, newTaskRedactor(secrets...), nil
}

func hubFallbackWarning(base string, err error, redact func(string) string) string {
	if redact == nil {
		redact = redactText
	}
	msg := cleanHubText(redact(base), 120)
	if err != nil {
		detail := cleanHubText(redact(err.Error()), 0)
		if detail != "" {
			if utf8.RuneCountInString(detail) > 100 {
				runes := []rune(detail)
				detail = strings.TrimSpace(string(runes[:100])) + "…"
			}
			msg += "（" + detail + "）"
		}
	}
	return cleanHubText(redact(msg+"；若当前网络无法直连，可在「网络代理与镜像加速」中配置代理后重试。"), 0)
}

func filterHubReposByQuery(list []HubRepoItem, query string) []HubRepoItem {
	q := strings.ToLower(strings.TrimSpace(query))
	if q == "" {
		out := make([]HubRepoItem, len(list))
		copy(out, list)
		return out
	}
	out := make([]HubRepoItem, 0, len(list))
	for _, item := range list {
		if strings.Contains(strings.ToLower(item.Repository), q) ||
			strings.Contains(strings.ToLower(item.Description), q) ||
			strings.Contains(strings.ToLower(item.RecommendedReason), q) {
			out = append(out, item)
		}
	}
	return out
}

func (s *Service) searchDockerHub(ctx context.Context, p HubSearchParams) (HubSearchResult, error) {
	if hasControlChar(p.Query) || len(p.Query) > hubMaxQueryLen {
		return HubSearchResult{}, rpc.Error("BAD_PARAMS", "搜索关键词格式无效或长度超限")
	}
	projectKind := strings.TrimSpace(p.ProjectKind)
	if projectKind != "" && !validProjectKinds[projectKind] {
		return HubSearchResult{}, rpc.Error("BAD_PARAMS", "不支持的应用项目类型")
	}
	role := strings.ToLower(strings.TrimSpace(p.Role))
	if role == "" {
		role = "runtime"
	}
	if role != "runtime" && role != "builder" {
		return HubSearchResult{}, rpc.Error("BAD_PARAMS", "镜像用途仅支持 runtime 或 builder")
	}
	javaBuildTool := strings.ToLower(strings.TrimSpace(p.JavaBuildTool))
	if javaBuildTool != "" && javaBuildTool != "maven" && javaBuildTool != "gradle" {
		return HubSearchResult{}, rpc.Error("BAD_PARAMS", "Java 构建工具仅支持 maven 或 gradle")
	}
	javaPackaging := strings.ToLower(strings.TrimSpace(p.JavaPackaging))
	if javaPackaging != "" && javaPackaging != "jar" && javaPackaging != "war" {
		return HubSearchResult{}, rpc.Error("BAD_PARAMS", "Java 打包产物类型仅支持 jar 或 war")
	}
	proxyCfg, redact, err := s.resolveHubProxy(ctx, p.Proxy, p.ProxyPassword)
	if err != nil {
		return HubSearchResult{}, err
	}

	page, pageSize := normalizeHubPagination(p.Page, p.PageSize)
	query := strings.TrimSpace(p.Query)
	detectedRuntime := cleanHubText(p.DetectedRuntime, 200)
	recommended := recommendedHubRepos(projectKind, role, detectedRuntime, javaBuildTool, javaPackaging)
	if recommended == nil {
		recommended = []HubRepoItem{}
	}

	if query == "" {
		items := make([]HubRepoItem, len(recommended))
		copy(items, recommended)
		return HubSearchResult{
			Query:       "",
			Source:      "live",
			TotalCount:  len(items),
			Page:        page,
			HasMore:     false,
			Recommended: recommended,
			Items:       items,
		}, nil
	}

	baseURLStr := strings.TrimRight(strings.TrimSpace(s.hubBaseURL), "/")
	if baseURLStr == "" {
		baseURLStr = defaultDockerHubBaseURL
	}
	cacheKey := fmt.Sprintf("search|%s|%s|%s|%s|%s|%s|%s|%d|%d",
		baseURLStr, strings.ToLower(query), projectKind, role, detectedRuntime, javaBuildTool, javaPackaging, page, pageSize)
	var cached HubSearchResult
	if s.hubCache.get(cacheKey, &cached) {
		if cached.Recommended == nil {
			cached.Recommended = []HubRepoItem{}
		}
		if cached.Items == nil {
			cached.Items = []HubRepoItem{}
		}
		return cached, nil
	}

	fallbackPool := recommended
	if len(fallbackPool) == 0 {
		fallbackPool = allFallbackHubRepos()
	}
	makeFallback := func(reason string, cause error) HubSearchResult {
		items := filterHubReposByQuery(fallbackPool, query)
		if items == nil {
			items = []HubRepoItem{}
		}
		return HubSearchResult{
			Query:       query,
			Source:      "fallback",
			Warning:     hubFallbackWarning(reason, cause, redact),
			TotalCount:  len(items),
			Page:        1,
			HasMore:     false,
			Recommended: recommended,
			Items:       items,
		}
	}

	client, tr, resolvedBase, err := s.newHubHTTPClient(proxyCfg)
	if err != nil {
		return makeFallback("无法初始化 Docker Hub 查询客户端", err), nil
	}
	defer tr.CloseIdleConnections()

	reqURL := fmt.Sprintf("%s/v2/search/repositories/?query=%s&page=%d&page_size=%d",
		resolvedBase, url.QueryEscape(query), page, pageSize)
	reqCtx, cancel := context.WithTimeout(ctx, hubHTTPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, reqURL, nil)
	if err != nil {
		return makeFallback("构造 Docker Hub 搜索请求失败", err), nil
	}
	req.Header.Set("User-Agent", "RelayDock-Core")
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return HubSearchResult{}, ctx.Err()
		}
		return makeFallback("无法连接 Docker Hub 搜索接口，已切换至内置推荐列表", err), nil
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusTooManyRequests {
		return makeFallback("Docker Hub 请求频率受限（HTTP 429），已切换至内置推荐列表", nil), nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return makeFallback(fmt.Sprintf("Docker Hub 搜索接口返回 HTTP %d，已切换至内置推荐列表", resp.StatusCode), nil), nil
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, hubMaxBodyBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return HubSearchResult{}, ctx.Err()
		}
		return makeFallback("读取 Docker Hub 搜索响应失败，已切换至内置推荐列表", err), nil
	}
	if len(body) > hubMaxBodyBytes {
		return makeFallback("Docker Hub 搜索响应超过大小限制，已切换至内置推荐列表", nil), nil
	}

	var payload struct {
		Count   int    `json:"count"`
		Next    string `json:"next"`
		Results []struct {
			RepoName         string `json:"repo_name"`
			Slug             string `json:"slug"`
			Namespace        string `json:"namespace"`
			Name             string `json:"name"`
			ShortDescription string `json:"short_description"`
			Description      string `json:"description"`
			StarCount        int64  `json:"star_count"`
			PullCount        int64  `json:"pull_count"`
			IsOfficial       bool   `json:"is_official"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return makeFallback("解析 Docker Hub 搜索结果失败，已切换至内置推荐列表", err), nil
	}

	recMap := make(map[string]HubRepoItem, len(recommended))
	for _, item := range recommended {
		recMap[item.Repository] = item
	}

	items := make([]HubRepoItem, 0, len(payload.Results))
	seen := make(map[string]bool, len(payload.Results))
	for _, r := range payload.Results {
		rawRepo := strings.TrimSpace(r.RepoName)
		if rawRepo == "" {
			rawRepo = strings.TrimSpace(r.Slug)
		}
		if rawRepo == "" {
			ns := strings.TrimSpace(r.Namespace)
			nm := strings.TrimSpace(r.Name)
			if ns != "" && nm != "" {
				rawRepo = ns + "/" + nm
			} else {
				rawRepo = nm
			}
		}
		canonical, ns, name, isScratch, repoErr := parseDockerHubRepo(rawRepo)
		if repoErr != nil || isScratch || seen[canonical] {
			continue
		}
		seen[canonical] = true
		desc := r.ShortDescription
		if strings.TrimSpace(desc) == "" {
			desc = r.Description
		}
		item := HubRepoItem{
			Repository:  canonical,
			Namespace:   ns,
			Name:        name,
			Description: cleanHubText(desc, hubMaxDescRunes),
			IsOfficial:  r.IsOfficial || ns == "library",
			StarCount:   max(int64(0), r.StarCount),
			PullCount:   max(int64(0), r.PullCount),
		}
		if rec, ok := recMap[canonical]; ok {
			item.Recommended = true
			item.RecommendedReason = rec.RecommendedReason
			item.SuggestedTags = append([]string(nil), rec.SuggestedTags...)
		}
		items = append(items, item)
	}

	hasMore := strings.TrimSpace(payload.Next) != "" || (payload.Count > page*pageSize && len(payload.Results) >= pageSize)
	result := HubSearchResult{
		Query:       query,
		Source:      "live",
		TotalCount:  max(payload.Count, len(items)),
		Page:        page,
		HasMore:     hasMore,
		Recommended: recommended,
		Items:       items,
	}
	s.hubCache.set(cacheKey, result)
	return result, nil
}

func fallbackHubTags(canonical, query, targetArch string, page int, warning string) HubTagsResult {
	q := strings.ToLower(strings.TrimSpace(query))
	tags := []HubTagItem{}
	for _, repo := range allFallbackHubRepos() {
		if repo.Repository != canonical {
			continue
		}
		for _, tagName := range repo.SuggestedTags {
			if !imageTagPattern.MatchString(tagName) {
				continue
			}
			fullRef := canonical + ":" + tagName
			if canonical == "scratch" {
				fullRef = "scratch"
			}
			if !baseImagePattern.MatchString(fullRef) {
				continue
			}
			if q != "" && !strings.Contains(strings.ToLower(tagName), q) {
				continue
			}
			tags = append(tags, HubTagItem{
				Name:               tagName,
				FullRef:            fullRef,
				SizeBytes:          0,
				LastUpdated:        "",
				Platforms:          []HubTagPlatform{},
				SupportsTargetArch: true,
				ArchUnknown:        true,
			})
		}
		break
	}
	_ = targetArch
	return HubTagsResult{
		Repository: canonical,
		Source:     "fallback",
		Warning:    warning,
		TotalCount: len(tags),
		Page:       page,
		HasMore:    false,
		Tags:       tags,
	}
}

func (s *Service) listDockerHubTags(ctx context.Context, p HubTagsParams) (HubTagsResult, error) {
	canonical, namespace, repo, isScratch, err := parseDockerHubRepo(p.Repository)
	if err != nil {
		return HubTagsResult{}, err
	}
	if hasControlChar(p.Query) || len(p.Query) > hubMaxQueryLen {
		return HubTagsResult{}, rpc.Error("BAD_PARAMS", "标签筛选关键词格式无效或长度超限")
	}
	targetArch := ""
	if strings.TrimSpace(p.TargetArch) != "" {
		targetArch = canonicalArch(p.TargetArch)
		if targetArch == "" {
			return HubTagsResult{}, rpc.Error("BAD_PARAMS", "目标架构仅支持 amd64 或 arm64")
		}
	}
	proxyCfg, redact, err := s.resolveHubProxy(ctx, p.Proxy, p.ProxyPassword)
	if err != nil {
		return HubTagsResult{}, err
	}

	if isScratch {
		return HubTagsResult{
			Repository: "scratch",
			Source:     "live",
			TotalCount: 1,
			Page:       1,
			HasMore:    false,
			Tags: []HubTagItem{
				{
					Name:        "scratch",
					FullRef:     "scratch",
					SizeBytes:   0,
					LastUpdated: "",
					Platforms: []HubTagPlatform{
						{OS: "linux", Architecture: "amd64", SizeBytes: 0},
						{OS: "linux", Architecture: "arm64", SizeBytes: 0},
					},
					SupportsTargetArch: true,
				},
			},
		}, nil
	}

	page, pageSize := normalizeHubPagination(p.Page, p.PageSize)
	query := strings.TrimSpace(p.Query)
	baseURLStr := strings.TrimRight(strings.TrimSpace(s.hubBaseURL), "/")
	if baseURLStr == "" {
		baseURLStr = defaultDockerHubBaseURL
	}
	cacheKey := fmt.Sprintf("tags|%s|%s/%s|%s|%s|%d|%d",
		baseURLStr, namespace, repo, strings.ToLower(query), targetArch, page, pageSize)
	var cached HubTagsResult
	if s.hubCache.get(cacheKey, &cached) {
		if cached.Tags == nil {
			cached.Tags = []HubTagItem{}
		}
		return cached, nil
	}

	client, tr, resolvedBase, err := s.newHubHTTPClient(proxyCfg)
	if err != nil {
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning("无法初始化 Docker Hub 标签查询客户端", err, redact)), nil
	}
	defer tr.CloseIdleConnections()

	reqURL := fmt.Sprintf("%s/v2/namespaces/%s/repositories/%s/tags?page=%d&page_size=%d&ordering=last_updated",
		resolvedBase, url.PathEscape(namespace), url.PathEscape(repo), page, pageSize)
	if query != "" {
		reqURL += "&name=" + url.QueryEscape(query)
	}
	reqCtx, cancel := context.WithTimeout(ctx, hubHTTPTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, reqURL, nil)
	if err != nil {
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning("构造 Docker Hub 标签请求失败", err, redact)), nil
	}
	req.Header.Set("User-Agent", "RelayDock-Core")
	req.Header.Set("Accept", "application/json")

	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return HubTagsResult{}, ctx.Err()
		}
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning("无法连接 Docker Hub 标签接口", err, redact)), nil
	}
	defer resp.Body.Close()

	if resp.StatusCode == http.StatusNotFound {
		return HubTagsResult{
			Repository: canonical,
			Source:     "live",
			Warning:    "Docker Hub 中未找到该仓库，请核对仓库名称。",
			TotalCount: 0,
			Page:       page,
			HasMore:    false,
			Tags:       []HubTagItem{},
		}, nil
	}
	if resp.StatusCode == http.StatusTooManyRequests {
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning("Docker Hub 请求频率受限（HTTP 429）", nil, redact)), nil
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning(fmt.Sprintf("Docker Hub 标签接口返回 HTTP %d", resp.StatusCode), nil, redact)), nil
	}

	body, err := io.ReadAll(io.LimitReader(resp.Body, hubMaxBodyBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return HubTagsResult{}, ctx.Err()
		}
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning("读取 Docker Hub 标签响应失败", err, redact)), nil
	}
	if len(body) > hubMaxBodyBytes {
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning("Docker Hub 标签响应超过大小限制", nil, redact)), nil
	}

	var payload struct {
		Count   int    `json:"count"`
		Next    string `json:"next"`
		Results []struct {
			Name        string `json:"name"`
			FullSize    int64  `json:"full_size"`
			LastUpdated string `json:"last_updated"`
			Digest      string `json:"digest"`
			Images      []struct {
				OS           string `json:"os"`
				Architecture string `json:"architecture"`
				Variant      string `json:"variant"`
				Size         int64  `json:"size"`
				Digest       string `json:"digest"`
			} `json:"images"`
		} `json:"results"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return fallbackHubTags(canonical, query, targetArch, 1, hubFallbackWarning("解析 Docker Hub 标签结果失败", err, redact)), nil
	}

	tags := make([]HubTagItem, 0, len(payload.Results))
	for _, r := range payload.Results {
		if hasControlChar(r.Name) {
			continue
		}
		tagName := strings.TrimSpace(r.Name)
		if !imageTagPattern.MatchString(tagName) {
			continue
		}
		fullRef := canonical + ":" + tagName
		if !baseImagePattern.MatchString(fullRef) {
			continue
		}

		platforms := make([]HubTagPlatform, 0, len(r.Images))
		seenPlatform := make(map[string]bool, len(r.Images))
		for _, img := range r.Images {
			osName := strings.ToLower(strings.TrimSpace(img.OS))
			rawArch := strings.ToLower(strings.TrimSpace(img.Architecture))
			// Ignore BuildKit attestation / unknown placeholder entries.
			if osName == "unknown" || rawArch == "unknown" || osName != "linux" {
				continue
			}
			arch := canonicalArch(rawArch)
			if arch == "" {
				arch = cleanHubText(rawArch, 32)
			}
			if arch == "" {
				continue
			}
			variant := cleanHubText(img.Variant, 32)
			key := osName + "/" + arch + "/" + variant
			if seenPlatform[key] {
				continue
			}
			seenPlatform[key] = true
			platforms = append(platforms, HubTagPlatform{
				OS:           osName,
				Architecture: arch,
				Variant:      variant,
				SizeBytes:    max(int64(0), img.Size),
				Digest:       cleanHubDigest(img.Digest),
			})
		}

		sizeBytes := max(int64(0), r.FullSize)
		supportsArch := true
		archUnknown := false
		if len(platforms) == 0 {
			archUnknown = true
			supportsArch = true
		} else if targetArch == "amd64" || targetArch == "arm64" {
			supportsArch = false
			for _, pl := range platforms {
				if pl.OS == "linux" && pl.Architecture == targetArch {
					supportsArch = true
					if pl.SizeBytes > 0 {
						sizeBytes = pl.SizeBytes
					}
					break
				}
			}
		} else if sizeBytes == 0 && platforms[0].SizeBytes > 0 {
			sizeBytes = platforms[0].SizeBytes
		}

		tags = append(tags, HubTagItem{
			Name:               tagName,
			FullRef:            fullRef,
			SizeBytes:          sizeBytes,
			LastUpdated:        cleanHubText(r.LastUpdated, 64),
			Digest:             cleanHubDigest(r.Digest),
			Platforms:          platforms,
			SupportsTargetArch: supportsArch,
			ArchUnknown:        archUnknown,
		})
	}

	hasMore := strings.TrimSpace(payload.Next) != "" || (payload.Count > page*pageSize && len(payload.Results) >= pageSize)
	result := HubTagsResult{
		Repository: canonical,
		Source:     "live",
		TotalCount: max(payload.Count, len(tags)),
		Page:       page,
		HasMore:    hasMore,
		Tags:       tags,
	}
	s.hubCache.set(cacheKey, result)
	return result, nil
}
