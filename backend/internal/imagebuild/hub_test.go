package imagebuild

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func newHubTestSvc(t *testing.T, srv *httptest.Server, store *fakeHostStore) *Service {
	t.Helper()
	dir := t.TempDir()
	st, err := state.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	if store == nil {
		store = &fakeHostStore{}
	}
	svc, err := newService(st.DB, store, nil, dir, nil)
	if err != nil {
		t.Fatal(err)
	}
	if srv != nil {
		svc.hubBaseURL = srv.URL
		if tr, ok := srv.Client().Transport.(*http.Transport); ok && tr.TLSClientConfig != nil {
			svc.hubTLSConfig = tr.TLSClientConfig.Clone()
		}
	}
	t.Cleanup(func() { svc.Close() })
	return svc
}

func TestParseDockerHubRepo(t *testing.T) {
	validCases := []struct {
		raw       string
		canonical string
		ns        string
		repo      string
		scratch   bool
	}{
		{"nginx", "nginx", "library", "nginx", false},
		{"library/nginx", "nginx", "library", "nginx", false},
		{"azul/zulu-openjdk-alpine", "azul/zulu-openjdk-alpine", "azul", "zulu-openjdk-alpine", false},
		{"bellsoft/liberica-openjre-alpine", "bellsoft/liberica-openjre-alpine", "bellsoft", "liberica-openjre-alpine", false},
		{"scratch", "scratch", "", "scratch", true},
		{"  Library/Eclipse-Temurin  ", "eclipse-temurin", "library", "eclipse-temurin", false},
	}
	for _, tc := range validCases {
		gotCanon, gotNS, gotRepo, gotScratch, err := parseDockerHubRepo(tc.raw)
		if err != nil {
			t.Fatalf("parseDockerHubRepo(%q) unexpected error: %v", tc.raw, err)
		}
		if gotCanon != tc.canonical || gotNS != tc.ns || gotRepo != tc.repo || gotScratch != tc.scratch {
			t.Fatalf("parseDockerHubRepo(%q) = (%q,%q,%q,%v), want (%q,%q,%q,%v)",
				tc.raw, gotCanon, gotNS, gotRepo, gotScratch, tc.canonical, tc.ns, tc.repo, tc.scratch)
		}
	}

	invalidCases := []string{
		"",
		"   ",
		"nginx\n",
		"nginx\t",
		"my nginx",
		"../nginx",
		"a..b",
		"nginx:latest",
		"nginx@sha256:abcdef",
		"nginx?page=1",
		"nginx#frag",
		`library\nginx`,
		"a/b/c",
		"/nginx",
		"nginx/",
		"harbor.local/nginx",
		"docker.io/nginx",
		"localhost/nginx",
	}
	for _, raw := range invalidCases {
		_, _, _, _, err := parseDockerHubRepo(raw)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "IMAGE_HUB_INVALID_REPO" {
			t.Fatalf("parseDockerHubRepo(%q) expected IMAGE_HUB_INVALID_REPO, got %v", raw, err)
		}
	}
}

func TestRecommendedHubRepos(t *testing.T) {
	jarRecs := recommendedHubRepos("java-jar", "runtime", "Spring Boot JAR（推荐 JDK 21）", "", "")
	if len(jarRecs) < 5 || jarRecs[0].Repository != "eclipse-temurin" || !containsStr(jarRecs[0].SuggestedTags, "21-jre-alpine") {
		t.Fatalf("unexpected java-jar recommendations: %+v", jarRecs)
	}
	warRecs := recommendedHubRepos("java-war", "runtime", "Java WAR Web 应用（Tomcat 10.1 / JDK 21）", "", "war")
	if len(warRecs) < 2 || warRecs[0].Repository != "tomcat" || !containsStr(warRecs[0].SuggestedTags, "10.1-jre21-temurin") {
		t.Fatalf("unexpected java-war recommendations: %+v", warRecs)
	}
	glibcRecs := recommendedHubRepos("go-binary", "runtime", "Linux ELF 可执行文件（amd64 · glibc 动态链接）", "", "")
	if len(glibcRecs) < 4 || glibcRecs[0].Repository != "debian" || !strings.Contains(glibcRecs[2].RecommendedReason, "glibc") {
		t.Fatalf("unexpected glibc go-binary recommendations: %+v", glibcRecs)
	}
	staticRecs := recommendedHubRepos("go-binary", "runtime", "Linux ELF 可执行文件（arm64）", "", "")
	if len(staticRecs) < 5 || staticRecs[0].Repository != "alpine" || staticRecs[len(staticRecs)-1].Repository != "scratch" {
		t.Fatalf("unexpected static go-binary recommendations: %+v", staticRecs)
	}
	nodeRecs := recommendedHubRepos("node-backend", "runtime", "Node.js 22 后端项目（pnpm）", "", "")
	if len(nodeRecs) < 2 || nodeRecs[0].Repository != "node" || nodeRecs[0].SuggestedTags[0] != "22-alpine" || nodeRecs[1].Repository != "oven/bun" {
		t.Fatalf("unexpected node-backend recommendations: %+v", nodeRecs)
	}
	pyRecs := recommendedHubRepos("python-backend", "runtime", "Python 3.11 后端项目", "", "")
	if len(pyRecs) < 2 || pyRecs[0].Repository != "python" || pyRecs[0].SuggestedTags[0] != "3.11-slim" {
		t.Fatalf("unexpected python-backend recommendations: %+v", pyRecs)
	}
	feRecs := recommendedHubRepos("frontend-static", "runtime", "前端静态页面文件", "", "")
	if len(feRecs) < 2 || feRecs[0].Repository != "nginx" || feRecs[1].Repository != "nginxinc/nginx-unprivileged" {
		t.Fatalf("unexpected frontend-static recommendations: %+v", feRecs)
	}
	mvnBuild := recommendedHubRepos("java-source", "builder", "Maven Java 11 项目（JAR）", "maven", "jar")
	if len(mvnBuild) != 1 || mvnBuild[0].Repository != "maven" || !containsStr(mvnBuild[0].SuggestedTags, "3.9-eclipse-temurin-11") {
		t.Fatalf("unexpected maven builder recommendations: %+v", mvnBuild)
	}
	gradleBuild := recommendedHubRepos("java-source", "builder", "Gradle Java 21 项目（WAR）", "gradle", "war")
	if len(gradleBuild) != 1 || gradleBuild[0].Repository != "gradle" || !containsStr(gradleBuild[0].SuggestedTags, "8-jdk21-alpine") {
		t.Fatalf("unexpected gradle builder recommendations: %+v", gradleBuild)
	}
	goBuild := recommendedHubRepos("go-source", "builder", "Go 1.23 源码项目", "", "")
	if len(goBuild) != 1 || goBuild[0].Repository != "golang" || goBuild[0].SuggestedTags[0] != "1.23-alpine" {
		t.Fatalf("unexpected go builder recommendations: %+v", goBuild)
	}
	feBuild := recommendedHubRepos("frontend-source", "builder", "前端源码项目（Node 22 / npm -> Nginx）", "", "")
	if len(feBuild) != 1 || feBuild[0].Repository != "node" || feBuild[0].SuggestedTags[0] != "22-alpine" {
		t.Fatalf("unexpected frontend builder recommendations: %+v", feBuild)
	}
}

func containsStr(list []string, target string) bool {
	for _, s := range list {
		if s == target {
			return true
		}
	}
	return false
}

func TestHubSearchAndTagsLiveAndCache(t *testing.T) {
	var searchHits, tagHits atomic.Int32
	srv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("User-Agent") != "RelayDock-Core" {
			http.Error(w, "missing user-agent", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/v2/search/repositories/":
			searchHits.Add(1)
			longDesc := "Line1\x1b[31m\n\tLine2 " + strings.Repeat("x", 400)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"count": 3,
				"next":  "",
				"results": []map[string]any{
					{
						"repo_name":         "eclipse-temurin",
						"short_description": longDesc,
						"star_count":        1200,
						"pull_count":        99000000,
						"is_official":       true,
					},
					{
						"namespace":   "azul",
						"name":        "zulu-openjdk-alpine",
						"description": "Zulu Alpine\r\nJRE",
						"star_count":  -5,
						"pull_count":  50000,
						"is_official": false,
					},
					{
						// Invalid repo should be filtered out.
						"repo_name": "harbor.local/evil",
					},
					{
						// Invalid repo with tag should be filtered out.
						"slug": "nginx:latest",
					},
				},
			})
		case "/v2/namespaces/library/repositories/eclipse-temurin/tags":
			tagHits.Add(1)
			_ = json.NewEncoder(w).Encode(map[string]any{
				"count": 4,
				"results": []map[string]any{
					{
						"name":         "17-jre-alpine",
						"full_size":    999999,
						"last_updated": "2026-12-01T00:00:00Z",
						"digest":       "sha256:aaa",
						"images": []map[string]any{
							{"os": "linux", "architecture": "amd64", "size": 55500, "digest": "sha256:amd"},
							{"os": "linux", "architecture": "arm64", "variant": "v8", "size": 44400, "digest": "sha256:arm"},
							{"os": "unknown", "architecture": "unknown", "size": 1234, "digest": "sha256:att"},
						},
					},
					{
						"name":         "17-amd64-only",
						"full_size":    77700,
						"last_updated": "2026-12-01T00:00:00Z",
						"images": []map[string]any{
							{"os": "linux", "architecture": "amd64", "size": 77700},
							{"os": "unknown", "architecture": "unknown", "size": 500},
						},
					},
					{
						"name":         "17-no-platform",
						"full_size":    33300,
						"last_updated": "2026-12-01T00:00:00Z",
						"images": []map[string]any{
							{"os": "unknown", "architecture": "unknown", "size": 500},
						},
					},
					{
						// Malicious tag name must be filtered out.
						"name":      "bad;rm -rf /",
						"full_size": 100,
					},
				},
			})
		case "/v2/namespaces/library/repositories/nonexistent-xyz/tags":
			http.NotFound(w, r)
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	svc := newHubTestSvc(t, srv, nil)

	// 1. Empty query must NOT hit network.
	emptyRes := callRPC[HubSearchResult](t, svc, "image.hub.search", HubSearchParams{
		Query:           "",
		ProjectKind:     "java-jar",
		Role:            "runtime",
		DetectedRuntime: "Spring Boot JAR（推荐 JDK 17）",
	})
	if searchHits.Load() != 0 || emptyRes.Source != "live" || len(emptyRes.Recommended) < 5 || len(emptyRes.Items) != len(emptyRes.Recommended) {
		t.Fatalf("unexpected empty search result: hits=%d res=%+v", searchHits.Load(), emptyRes)
	}

	// 2. Live search sanitizes untrusted descriptions, filters invalid repos, marks recommended, and caches.
	searchParams := HubSearchParams{
		Query:           "openjdk",
		ProjectKind:     "java-jar",
		Role:            "runtime",
		DetectedRuntime: "JDK 17",
		Page:            1,
		PageSize:        20,
	}
	res1 := callRPC[HubSearchResult](t, svc, "image.hub.search", searchParams)
	if res1.Source != "live" || len(res1.Items) != 2 {
		t.Fatalf("unexpected live search result: %+v", res1)
	}
	if !res1.Items[0].Recommended || strings.ContainsAny(res1.Items[0].Description, "\r\n\t\x1b") || len([]rune(res1.Items[0].Description)) > hubMaxDescRunes {
		t.Fatalf("description sanitization or recommendation flag failed: %+v", res1.Items[0])
	}
	if res1.Items[1].StarCount != 0 || res1.Items[1].Repository != "azul/zulu-openjdk-alpine" {
		t.Fatalf("unexpected second search item: %+v", res1.Items[1])
	}
	res2 := callRPC[HubSearchResult](t, svc, "image.hub.search", searchParams)
	if searchHits.Load() != 1 || len(res2.Items) != 2 {
		t.Fatalf("expected cached search response (hits=1), got hits=%d", searchHits.Load())
	}

	// 3. Live tags: skip unknown/unknown attestation, strict ARM64 match, malicious tag dropped, cache hit.
	tagParams := HubTagsParams{Repository: "library/eclipse-temurin", TargetArch: "arm64", Page: 1, PageSize: 20}
	t1 := callRPC[HubTagsResult](t, svc, "image.hub.tags", tagParams)
	if t1.Source != "live" || t1.Repository != "eclipse-temurin" || len(t1.Tags) != 3 {
		t.Fatalf("unexpected tags result: %+v", t1)
	}
	tag0 := t1.Tags[0]
	if tag0.Name != "17-jre-alpine" || len(tag0.Platforms) != 2 || !tag0.SupportsTargetArch || tag0.SizeBytes != 44400 {
		t.Fatalf("unexpected multi-arch arm64 tag: %+v", tag0)
	}
	tag1 := t1.Tags[1]
	if tag1.Name != "17-amd64-only" || tag1.SupportsTargetArch || tag1.ArchUnknown {
		t.Fatalf("ARM64 MUST NOT fall back to amd64-only tag: %+v", tag1)
	}
	tag2 := t1.Tags[2]
	if tag2.Name != "17-no-platform" || !tag2.ArchUnknown || !tag2.SupportsTargetArch || len(tag2.Platforms) != 0 {
		t.Fatalf("unexpected unknown-platform tag: %+v", tag2)
	}
	_ = callRPC[HubTagsResult](t, svc, "image.hub.tags", tagParams)
	if tagHits.Load() != 1 {
		t.Fatalf("expected cached tags response (hits=1), got hits=%d", tagHits.Load())
	}

	// 4. HTTP 404 returns live empty list with warning.
	nf := callRPC[HubTagsResult](t, svc, "image.hub.tags", HubTagsParams{Repository: "nonexistent-xyz"})
	if nf.Source != "live" || len(nf.Tags) != 0 || nf.Tags == nil || !strings.Contains(nf.Warning, "未找到") {
		t.Fatalf("unexpected 404 tags result: %+v", nf)
	}

	// 5. scratch returns synthetic linux/amd64 + linux/arm64 tag without network hit.
	hitsBefore := tagHits.Load()
	sc := callRPC[HubTagsResult](t, svc, "image.hub.tags", HubTagsParams{Repository: "scratch", TargetArch: "arm64"})
	if tagHits.Load() != hitsBefore || sc.Source != "live" || len(sc.Tags) != 1 || sc.Tags[0].FullRef != "scratch" || len(sc.Tags[0].Platforms) != 2 {
		t.Fatalf("unexpected scratch tags result: %+v", sc)
	}
}

func TestHubFallbackRedirectGuardAndProxyRedaction(t *testing.T) {
	// 1. HTTP 429 fallback to built-in recommendations.
	rateSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
	}))
	defer rateSrv.Close()
	rateSvc := newHubTestSvc(t, rateSrv, nil)

	sRes := callRPC[HubSearchResult](t, rateSvc, "image.hub.search", HubSearchParams{
		Query:           "temurin",
		ProjectKind:     "java-jar",
		Role:            "runtime",
		DetectedRuntime: "JDK 17",
	})
	if sRes.Source != "fallback" || !strings.Contains(sRes.Warning, "网络代理与镜像加速") || len(sRes.Items) != 1 || sRes.Items[0].Repository != "eclipse-temurin" {
		t.Fatalf("unexpected 429 fallback search: %+v", sRes)
	}
	tRes := callRPC[HubTagsResult](t, rateSvc, "image.hub.tags", HubTagsParams{Repository: "eclipse-temurin", TargetArch: "arm64"})
	if tRes.Source != "fallback" || !strings.Contains(tRes.Warning, "网络代理与镜像加速") || len(tRes.Tags) == 0 || !tRes.Tags[0].ArchUnknown || !tRes.Tags[0].SupportsTargetArch {
		t.Fatalf("unexpected 429 fallback tags for known repo: %+v", tRes)
	}
	tUnknown := callRPC[HubTagsResult](t, rateSvc, "image.hub.tags", HubTagsParams{Repository: "customorg/privateish"})
	if tUnknown.Source != "fallback" || tUnknown.Tags == nil || len(tUnknown.Tags) != 0 {
		t.Fatalf("unexpected 429 fallback tags for unknown repo: %+v", tUnknown)
	}

	// 2. Oversized body (>2 MiB) falls back cleanly.
	bigSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(bytes.Repeat([]byte("a"), hubMaxBodyBytes+1024))
	}))
	defer bigSrv.Close()
	bigSvc := newHubTestSvc(t, bigSrv, nil)
	bigRes := callRPC[HubSearchResult](t, bigSvc, "image.hub.search", HubSearchParams{Query: "nginx", ProjectKind: "frontend-static"})
	if bigRes.Source != "fallback" || !strings.Contains(bigRes.Warning, "大小限制") {
		t.Fatalf("expected oversized fallback, got: %+v", bigRes)
	}

	// 3. Redirect to untrusted host MUST be refused (never followed).
	var evilHits atomic.Int32
	evilSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		evilHits.Add(1)
		http.Error(w, "evil", http.StatusOK)
	}))
	defer evilSrv.Close()
	redirSrv := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, evilSrv.URL+"/steal", http.StatusFound)
	}))
	defer redirSrv.Close()
	redirSvc := newHubTestSvc(t, redirSrv, nil)
	redirRes := callRPC[HubTagsResult](t, redirSvc, "image.hub.tags", HubTagsParams{Repository: "nginx"})
	if evilHits.Load() != 0 || redirRes.Source != "fallback" {
		t.Fatalf("expected untrusted redirect blocked, evilHits=%d res=%+v", evilHits.Load(), redirRes)
	}

	// 4. Invalid proxy / unconfigured system proxy MUST return RPC errors, NOT fallback!
	badProxyRaw, _ := json.Marshal(HubSearchParams{
		Query: "nginx",
		Proxy: &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://user:pass@proxy.local:8080"},
	})
	_, err := rateSvc.Handle(context.Background(), "image.hub.search", badProxyRaw)
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "IMAGE_PROXY_INVALID" {
		t.Fatalf("expected IMAGE_PROXY_INVALID, got %v", err)
	}
	sysUnconfRaw, _ := json.Marshal(HubTagsParams{
		Repository: "nginx",
		Proxy:      &ImageBuildProxy{Mode: "system"},
	})
	_, err = rateSvc.Handle(context.Background(), "image.hub.tags", sysUnconfRaw)
	if !errors.As(err, &fault) || fault.Code != "IMAGE_PROXY_UNAVAILABLE" {
		t.Fatalf("expected IMAGE_PROXY_UNAVAILABLE, got %v", err)
	}

	// 5. Proxy authentication header is sent & proxyPassword NEVER leaks on failure warning.
	secretPw := "Hub!Secret/Pw#2026"
	var sawProxyAuth atomic.Bool
	var proxyHits atomic.Int32
	proxySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		if strings.HasPrefix(r.Header.Get("Proxy-Authorization"), "Basic ") {
			sawProxyAuth.Store(true)
		}
		http.Error(w, "proxy denied "+secretPw+" "+url.QueryEscape(secretPw), http.StatusBadGateway)
	}))
	defer proxySrv.Close()
	pu, _ := url.Parse(proxySrv.URL)
	proxyRes := callRPC[HubTagsResult](t, rateSvc, "image.hub.tags", HubTagsParams{
		Repository:    "nginx",
		Proxy:         &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://alice@" + pu.Host},
		ProxyPassword: secretPw,
	})
	if proxyHits.Load() == 0 || !sawProxyAuth.Load() {
		t.Fatalf("expected request routed through authenticated proxy (hits=%d auth=%v)", proxyHits.Load(), sawProxyAuth.Load())
	}
	if proxyRes.Source != "fallback" {
		t.Fatalf("expected fallback on proxy 502, got: %+v", proxyRes)
	}
	for _, needle := range []string{secretPw, url.QueryEscape(secretPw), url.PathEscape(secretPw), userinfoEscapePassword(secretPw)} {
		if strings.Contains(proxyRes.Warning, needle) {
			t.Fatalf("proxy password variant %q leaked in warning: %s", needle, proxyRes.Warning)
		}
	}

	// 6. NO_PROXY bypasses proxy completely.
	targetURL, _ := url.Parse(rateSrv.URL)
	hitsBeforeBypass := proxyHits.Load()
	_ = callRPC[HubTagsResult](t, rateSvc, "image.hub.tags", HubTagsParams{
		Repository: "nginx",
		Proxy:      &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://" + pu.Host, NoProxy: targetURL.Hostname()},
	})
	if proxyHits.Load() != hitsBeforeBypass {
		t.Fatalf("expected NO_PROXY to bypass proxy server")
	}

	// 7. TTL cache expires entries cleanly.
	cache := newDockerHubCache(20*time.Millisecond, 2)
	cache.set("k1", "v1")
	var out string
	if !cache.get("k1", &out) || out != "v1" {
		t.Fatalf("expected cache hit")
	}
	time.Sleep(30 * time.Millisecond)
	if cache.get("k1", &out) {
		t.Fatalf("expected cache miss after TTL expiry")
	}
	cache.set("a", "1")
	cache.set("b", "2")
	cache.set("c", "3")
	if len(cache.entries) > 2 {
		t.Fatalf("expected cache maxEntries cap=2, got %d", len(cache.entries))
	}
}

func TestHubFallbackWarningUTF8AndRedaction(t *testing.T) {
	secretPw := "边界!密码/Secret#2026"
	redact := newTaskRedactor(secretPw)
	longErr := errors.New(
		"无法连接上游代理节点：" + strings.Repeat("连接超时中文诊断信息", 8) +
			" 凭据=" + secretPw + " escaped=" + url.QueryEscape(secretPw) +
			"\n\x1b[31m" + strings.Repeat("后续诊断", 10),
	)
	if len(longErr.Error()) <= 150 {
		t.Fatalf("expected synthetic error >150 bytes, got %d", len(longErr.Error()))
	}

	got := hubFallbackWarning("无法连接 Docker Hub 搜索接口，已切换至内置推荐列表", longErr, redact)
	if !utf8.ValidString(got) || strings.ContainsRune(got, utf8.RuneError) {
		t.Fatalf("warning contains invalid UTF-8 or replacement char: %q", got)
	}
	if !strings.Contains(got, "配置代理后重试。") {
		t.Fatalf("warning lost trailing proxy configuration hint: %q", got)
	}
	if !strings.Contains(got, "…") {
		t.Fatalf("expected long detail to be truncated with ellipsis: %q", got)
	}
	for _, needle := range []string{secretPw, url.QueryEscape(secretPw), url.PathEscape(secretPw), userinfoEscapePassword(secretPw), "\n", "\x1b"} {
		if strings.Contains(got, needle) {
			t.Fatalf("warning leaked sensitive/control sequence %q: %q", needle, got)
		}
	}

	// Verify secret spanning the 100-rune boundary is redacted before truncation.
	boundarySecret := "SPAN_SECRET_2026_LONG_TOKEN"
	boundaryRedact := newTaskRedactor(boundarySecret)
	boundaryErr := errors.New(strings.Repeat("a", 92) + boundarySecret + strings.Repeat("z", 20))
	boundaryGot := hubFallbackWarning("无法连接 Docker Hub 标签接口", boundaryErr, boundaryRedact)
	if !utf8.ValidString(boundaryGot) || strings.ContainsRune(boundaryGot, utf8.RuneError) {
		t.Fatalf("boundary warning invalid UTF-8: %q", boundaryGot)
	}
	if strings.Contains(boundaryGot, boundarySecret) || strings.Contains(boundaryGot, "SPAN_SECRET") {
		t.Fatalf("partial secret leaked at truncation boundary: %q", boundaryGot)
	}
	if !strings.Contains(boundaryGot, "配置代理后重试。") {
		t.Fatalf("boundary warning lost trailing proxy hint: %q", boundaryGot)
	}
}
