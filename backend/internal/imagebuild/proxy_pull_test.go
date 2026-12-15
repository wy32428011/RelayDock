package imagebuild

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"remoteinstaller.local/core/internal/rpc"
)

func TestDockerfileFromParsing(t *testing.T) {
	df := `# escape=\
ARG BASE_REPO=node
ARG BASE_TAG=20-alpine
ARG EMPTY_VAR
FROM --platform=$BUILDPLATFORM golang:1.24-alpine AS builder
WORKDIR /src
COPY --from=hosttool:1 /bin/tool /usr/local/bin/tool

FROM \
    ${BASE_REPO}:${BASE_TAG:-18-alpine} AS mid
COPY --from=composer:2 /usr/bin/composer /usr/bin/composer
COPY --from=0 /src/a /a
COPY --from=builder /src/b /b
COPY --from=late_stage /src/c /c
RUN echo hi

FROM builder AS intermediate
FROM mid
FROM scratch
FROM --platform=$BUILDPLATFORM alpine:3.20 AS host-helper
FROM alpine:3.20 AS late_stage
FROM busybox:1.36 AS busybox:1.36
`
	reqs := parseDockerfileFroms(df, "arm64", "amd64")
	got := make(map[string][]string, len(reqs))
	for _, r := range reqs {
		got[r.OriginalRef] = r.Platforms
	}
	want := map[string][]string{
		"golang:1.24-alpine": {"amd64"},
		"hosttool:1":         {"amd64"},
		"node:20-alpine":     {"arm64"},
		"composer:2":         {"arm64"},
		"alpine:3.20":        {"amd64", "arm64"},
		"busybox:1.36":       {"arm64"},
	}
	if len(got) != len(want) {
		t.Fatalf("unexpected parsed FROM set: got=%+v want=%+v", got, want)
	}
	for k, wantPlats := range want {
		if strings.Join(got[k], ",") != strings.Join(wantPlats, ",") {
			t.Fatalf("ref %q platforms=%v, want %v", k, got[k], wantPlats)
		}
	}

	// Custom backtick escape directive.
	dfBacktick := "# escape=`\nFROM `\n  eclipse-temurin:17-jre\n"
	btReqs := parseDockerfileFroms(dfBacktick, "arm64", "amd64")
	if len(btReqs) != 1 || btReqs[0].OriginalRef != "eclipse-temurin:17-jre" || strings.Join(btReqs[0].Platforms, ",") != "arm64" {
		t.Fatalf("unexpected backtick escape parse: %+v", btReqs)
	}
}

func TestRegistryMirrorNormalizationAndRewriting(t *testing.T) {
	good := map[string]string{
		"":                              "",
		"  docker.m.daocloud.io  ":      "docker.m.daocloud.io",
		"https://docker.m.daocloud.io/": "docker.m.daocloud.io",
		"HTTPS://Harbor.Local:8443/MyTeam/DockerHub/": "harbor.local:8443/myteam/dockerhub",
		"harbor.local/TeamA/Proxy-Cache":              "harbor.local/teama/proxy-cache",
		"[::1]:5000/Mirror":                           "[::1]:5000/mirror",
	}
	for in, want := range good {
		got, err := normalizeRegistryMirror(in)
		if err != nil || got != want {
			t.Fatalf("normalizeRegistryMirror(%q) = (%q, %v), want (%q, nil)", in, got, err, want)
		}
	}

	bad := []string{
		"http://docker.m.daocloud.io",
		"ftp://mirror.local",
		"user@docker.m.daocloud.io",
		"docker.m.daocloud.io/a..b",
		"docker.m.daocloud.io/../evil",
		"docker.m.daocloud.io//double",
		"docker.m.daocloud.io/path with space",
		"docker.m.daocloud.io?foo=bar",
		"docker.m.daocloud.io#frag",
		"docker.m.daocloud.io:0",
		"docker.m.daocloud.io:70000",
		"[127.0.0.1]:5000",
		"https://",
	}
	for _, in := range bad {
		_, err := normalizeRegistryMirror(in)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "IMAGE_MIRROR_INVALID" {
			t.Fatalf("normalizeRegistryMirror(%q) expected IMAGE_MIRROR_INVALID, got %v", in, err)
		}
	}

	mirror := "docker.m.daocloud.io"
	cases := map[string]string{
		"node:20-alpine":                     "docker.m.daocloud.io/library/node:20-alpine",
		"alpine":                             "docker.m.daocloud.io/library/alpine",
		"org/app:1":                          "docker.m.daocloud.io/org/app:1",
		"docker.io/node:20-alpine":           "docker.m.daocloud.io/library/node:20-alpine",
		"docker.io/library/node:20-alpine":   "docker.m.daocloud.io/library/node:20-alpine",
		"docker.io/org/app:1":                "docker.m.daocloud.io/org/app:1",
		"index.docker.io/library/nginx:1.25": "docker.m.daocloud.io/library/nginx:1.25",
		"scratch":                            "scratch",
		"ghcr.io/org/app:1":                  "ghcr.io/org/app:1",
		"quay.io/prometheus/exporter:v1":     "quay.io/prometheus/exporter:v1",
		"localhost:5000/my/app:1":            "localhost:5000/my/app:1",
		"harbor.local/proj/app:1":            "harbor.local/proj/app:1",
	}
	for in, want := range cases {
		if got := applyRegistryMirror(in, mirror); got != want {
			t.Fatalf("applyRegistryMirror(%q) = %q, want %q", in, got, want)
		}
	}

	// Verify built-in template preview rewrites Docker Hub images live, while keeping scratch & private images untouched.
	prev, err := RenderPreview(BuildSpec{
		ProjectKind:    "frontend-source",
		ImageName:      "demo/web",
		ImageTag:       "1.0.0",
		TargetArch:     "arm64",
		EngineMode:     "local",
		ArchiveFormat:  "tar.gz",
		RegistryMirror: "https://docker.m.daocloud.io/",
	}, "")
	if err != nil {
		t.Fatalf("RenderPreview with mirror: %v", err)
	}
	if !strings.Contains(prev.Dockerfile, "FROM docker.m.daocloud.io/library/node:20-alpine AS builder\n") ||
		!strings.Contains(prev.Dockerfile, "FROM docker.m.daocloud.io/library/nginx:1.25-alpine\n") {
		t.Fatalf("expected mirrored FROM lines in preview:\n%s", prev.Dockerfile)
	}

	privPrev, err := RenderPreview(BuildSpec{
		ProjectKind:    "go-source",
		ImageName:      "demo/api",
		ImageTag:       "1.0.0",
		TargetArch:     "arm64",
		EngineMode:     "local",
		ArchiveFormat:  "tar.gz",
		BuilderImage:   "ghcr.io/myorg/golang:1.24",
		BaseImage:      "scratch",
		RegistryMirror: "docker.m.daocloud.io",
	}, "")
	if err != nil {
		t.Fatalf("RenderPreview private+scratch: %v", err)
	}
	if !strings.Contains(privPrev.Dockerfile, "FROM --platform=$BUILDPLATFORM ghcr.io/myorg/golang:1.24 AS builder\n") ||
		!strings.Contains(privPrev.Dockerfile, "FROM scratch\n") {
		t.Fatalf("private registry or scratch was unexpectedly rewritten:\n%s", privPrev.Dockerfile)
	}
}

func TestNoProxyAndBuildxHelpers(t *testing.T) {
	noProxy := "localhost, 127.0.0.1, .corp.local, harbor.internal:5000, 10.0.0.0/8, *.dev.example, ::1"
	shouldMatch := []string{
		"localhost:443",
		"127.0.0.1:5000",
		"registry.corp.local:443",
		"corp.local:443",
		"harbor.internal:5000",
		"10.20.30.40:443",
		"a.dev.example:443",
		"[::1]:5000",
	}
	for _, target := range shouldMatch {
		if !matchesNoProxy(target, noProxy) {
			t.Fatalf("expected %q to match NO_PROXY %q", target, noProxy)
		}
	}
	shouldNotMatch := []string{
		"registry-1.docker.io:443",
		"harbor.internal:443",
		"mycorp.local:443",
		"192.168.1.10:443",
	}
	for _, target := range shouldNotMatch {
		if matchesNoProxy(target, noProxy) {
			t.Fatalf("did not expect %q to match NO_PROXY %q", target, noProxy)
		}
	}
	if !matchesNoProxy("anything.example:443", "*") {
		t.Fatal("wildcard * should match any host")
	}

	if !buildxSupportsOCILayout("github.com/docker/buildx v0.39.0 360040a") {
		t.Fatal("expected buildx v0.39.0 to support oci-layout")
	}
	if !buildxSupportsOCILayout("github.com/docker/buildx v0.10.0") {
		t.Fatal("expected buildx v0.10.0 to support oci-layout")
	}
	if buildxSupportsOCILayout("github.com/docker/buildx v0.9.1") {
		t.Fatal("expected buildx v0.9.1 NOT to support oci-layout")
	}
	if d := parseBuildxDriver("Name: mybuilder\nDriver: docker-container\nPlatforms: linux/amd64"); d != "docker-container" {
		t.Fatalf("unexpected buildx driver: %q", d)
	}
}

// --- Loopback HTTP CONNECT Proxy & Fake TLS OCI v2 Registry Test Fixtures ---

type fakeConnectProxy struct {
	server       *httptest.Server
	requiredAuth string // "Basic <base64>" if auth enforced
	mu           sync.Mutex
	targets      []string
	authFailures int
}

func startFakeConnectProxy(t *testing.T, username, password string) *fakeConnectProxy {
	t.Helper()
	fp := &fakeConnectProxy{}
	if username != "" {
		fp.requiredAuth = "Basic " + base64.StdEncoding.EncodeToString([]byte(username+":"+password))
	}
	fp.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if fp.requiredAuth != "" && r.Header.Get("Proxy-Authorization") != fp.requiredAuth {
			fp.mu.Lock()
			fp.authFailures++
			fp.mu.Unlock()
			w.Header().Set("Proxy-Authenticate", `Basic realm="fake-proxy"`)
			w.WriteHeader(http.StatusProxyAuthRequired)
			return
		}
		if r.Method != http.MethodConnect {
			w.WriteHeader(http.StatusMethodNotAllowed)
			return
		}
		fp.mu.Lock()
		fp.targets = append(fp.targets, r.Host)
		fp.mu.Unlock()

		upstream, err := net.Dial("tcp", r.Host)
		if err != nil {
			http.Error(w, "upstream dial failed", http.StatusBadGateway)
			return
		}
		hj, ok := w.(http.Hijacker)
		if !ok {
			_ = upstream.Close()
			http.Error(w, "hijack unsupported", http.StatusInternalServerError)
			return
		}
		clientConn, bufRW, err := hj.Hijack()
		if err != nil {
			_ = upstream.Close()
			return
		}
		_, _ = bufRW.WriteString("HTTP/1.1 200 Connection Established\r\n\r\n")
		_ = bufRW.Flush()

		var wg sync.WaitGroup
		wg.Add(2)
		go func() {
			defer wg.Done()
			_, _ = io.Copy(upstream, bufRW)
			if tc, ok := upstream.(*net.TCPConn); ok {
				_ = tc.CloseWrite()
			}
		}()
		go func() {
			defer wg.Done()
			_, _ = io.Copy(clientConn, upstream)
			if tc, ok := clientConn.(*net.TCPConn); ok {
				_ = tc.CloseWrite()
			}
		}()
		wg.Wait()
		_ = upstream.Close()
		_ = clientConn.Close()
	}))
	t.Cleanup(fp.server.Close)
	return fp
}

func (fp *fakeConnectProxy) hostPort() string {
	u, _ := url.Parse(fp.server.URL)
	return u.Host
}

func (fp *fakeConnectProxy) hitCount() int {
	fp.mu.Lock()
	defer fp.mu.Unlock()
	return len(fp.targets)
}

type fakeImageArtifact struct {
	arch          string
	manifestBytes []byte
	manifestDgst  string
	configBytes   []byte
	configDgst    string
	layerBytes    []byte
	layerDgst     string
}

func buildSyntheticOCIArtifact(t *testing.T, arch, markerText string) fakeImageArtifact {
	t.Helper()
	var tarBuf bytes.Buffer
	tw := tar.NewWriter(&tarBuf)
	data := []byte(markerText)
	if err := tw.WriteHeader(&tar.Header{Name: "base-marker.txt", Mode: 0644, Size: int64(len(data))}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	diffSum := sha256.Sum256(tarBuf.Bytes())
	diffID := "sha256:" + hex.EncodeToString(diffSum[:])

	var gzBuf bytes.Buffer
	gz := gzip.NewWriter(&gzBuf)
	if _, err := gz.Write(tarBuf.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	layerBytes := gzBuf.Bytes()
	layerSum := sha256.Sum256(layerBytes)
	layerDgst := "sha256:" + hex.EncodeToString(layerSum[:])

	cfgBytes, _ := json.Marshal(map[string]any{
		"architecture": arch,
		"os":           "linux",
		"rootfs":       map[string]any{"type": "layers", "diff_ids": []string{diffID}},
		"config":       map[string]any{},
	})
	cfgSum := sha256.Sum256(cfgBytes)
	cfgDgst := "sha256:" + hex.EncodeToString(cfgSum[:])

	mfBytes, _ := json.Marshal(ociManifestDoc{
		SchemaVersion: 2,
		MediaType:     mediaTypeDockerManifestV2,
		Config: ociDescriptor{
			MediaType: "application/vnd.docker.container.image.v1+json",
			Digest:    cfgDgst,
			Size:      int64(len(cfgBytes)),
		},
		Layers: []ociDescriptor{{
			MediaType: "application/vnd.docker.image.rootfs.diff.tar.gzip",
			Digest:    layerDgst,
			Size:      int64(len(layerBytes)),
		}},
	})
	mfSum := sha256.Sum256(mfBytes)
	mfDgst := "sha256:" + hex.EncodeToString(mfSum[:])
	return fakeImageArtifact{
		arch:          arch,
		manifestBytes: mfBytes,
		manifestDgst:  mfDgst,
		configBytes:   cfgBytes,
		configDgst:    cfgDgst,
		layerBytes:    layerBytes,
		layerDgst:     layerDgst,
	}
}

type fakeOCIRegistry struct {
	server          *httptest.Server
	authServer      *httptest.Server
	cdnServer       *httptest.Server
	httpDownServer  *httptest.Server
	tlsConfig       *tls.Config
	requireBearer   bool
	expectedToken   string
	rejectAllAuth   bool
	redirectBlobCDN bool
	downgradeBlob   bool
	tamperLayer     bool
	tamperConfig    bool
	cdnSawAuthHdr   bool
	tokenRequests   int
	manifestsByRef  map[string][]byte
	manifestCT      map[string]string
	blobsByDigest   map[string][]byte
	mu              sync.Mutex
}

func startFakeOCIRegistry(t *testing.T) *fakeOCIRegistry {
	t.Helper()
	reg := &fakeOCIRegistry{
		expectedToken:  "synthetic-bearer-token-xyz",
		manifestsByRef: make(map[string][]byte),
		manifestCT:     make(map[string]string),
		blobsByDigest:  make(map[string][]byte),
	}

	reg.authServer = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reg.mu.Lock()
		reg.tokenRequests++
		reject := reg.rejectAllAuth
		tok := reg.expectedToken
		reg.mu.Unlock()
		if reject {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"token": tok})
	}))
	t.Cleanup(reg.authServer.Close)

	reg.cdnServer = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" || r.Header.Get("Proxy-Authorization") != "" {
			reg.mu.Lock()
			reg.cdnSawAuthHdr = true
			reg.mu.Unlock()
			http.Error(w, "auth header leaked to CDN", http.StatusBadRequest)
			return
		}
		dgst := strings.TrimPrefix(r.URL.Path, "/cdn/")
		reg.mu.Lock()
		data, ok := reg.blobsByDigest[dgst]
		reg.mu.Unlock()
		if !ok {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(data)
	}))
	t.Cleanup(reg.cdnServer.Close)

	reg.httpDownServer = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("insecure-http-payload"))
	}))
	t.Cleanup(reg.httpDownServer.Close)

	reg.server = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		reg.mu.Lock()
		reqBearer := reg.requireBearer
		expTok := reg.expectedToken
		rejectAll := reg.rejectAllAuth
		redirectCDN := reg.redirectBlobCDN
		downgrade := reg.downgradeBlob
		tamperLayer := reg.tamperLayer
		tamperConfig := reg.tamperConfig
		reg.mu.Unlock()

		if rejectAll {
			w.Header().Set("WWW-Authenticate", `Basic realm="private-registry"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if reqBearer && r.Header.Get("Authorization") != "Bearer "+expTok {
			w.Header().Set("WWW-Authenticate", fmt.Sprintf(`Bearer realm="%s/token",service="fake-registry",scope="repository:demo/app:pull"`, reg.authServer.URL))
			w.WriteHeader(http.StatusUnauthorized)
			return
		}

		// /v2/<repo>/manifests/<ref> or /v2/<repo>/blobs/<digest>
		if idx := strings.Index(r.URL.Path, "/manifests/"); idx > 0 {
			key := r.URL.Path[len("/v2/"):]
			reg.mu.Lock()
			data, ok := reg.manifestsByRef[key]
			ct := reg.manifestCT[key]
			reg.mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			if ct != "" {
				w.Header().Set("Content-Type", ct)
			}
			_, _ = w.Write(data)
			return
		}
		if idx := strings.Index(r.URL.Path, "/blobs/"); idx > 0 {
			dgst := r.URL.Path[idx+len("/blobs/"):]
			if downgrade {
				http.Redirect(w, r, reg.httpDownServer.URL+"/blob", http.StatusTemporaryRedirect)
				return
			}
			if redirectCDN {
				http.Redirect(w, r, reg.cdnServer.URL+"/cdn/"+dgst, http.StatusTemporaryRedirect)
				return
			}
			reg.mu.Lock()
			data, ok := reg.blobsByDigest[dgst]
			reg.mu.Unlock()
			if !ok {
				http.NotFound(w, r)
				return
			}
			out := append([]byte(nil), data...)
			isConfig := len(out) > 0 && out[0] == '{'
			if (isConfig && tamperConfig) || (!isConfig && tamperLayer) {
				out[len(out)-1] ^= 0xff
			}
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(out)
			return
		}
		http.NotFound(w, r)
	}))
	t.Cleanup(reg.server.Close)

	pool := x509.NewCertPool()
	pool.AddCert(reg.server.Certificate())
	pool.AddCert(reg.authServer.Certificate())
	pool.AddCert(reg.cdnServer.Certificate())
	reg.tlsConfig = &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}
	return reg
}

func (r *fakeOCIRegistry) hostPort() string {
	u, _ := url.Parse(r.server.URL)
	return u.Host
}

func (r *fakeOCIRegistry) addMultiArch(repo, tag string, artifacts ...fakeImageArtifact) {
	descs := make([]ociDescriptor, 0, len(artifacts))
	for _, a := range artifacts {
		descs = append(descs, ociDescriptor{
			MediaType: mediaTypeDockerManifestV2,
			Digest:    a.manifestDgst,
			Size:      int64(len(a.manifestBytes)),
			Platform:  &ociPlatform{OS: "linux", Architecture: a.arch},
		})
		r.manifestsByRef[repo+"/manifests/"+a.manifestDgst] = a.manifestBytes
		r.manifestCT[repo+"/manifests/"+a.manifestDgst] = mediaTypeDockerManifestV2
		r.blobsByDigest[a.configDgst] = a.configBytes
		r.blobsByDigest[a.layerDgst] = a.layerBytes
	}
	listBytes, _ := json.Marshal(ociIndexDoc{
		SchemaVersion: 2,
		MediaType:     mediaTypeDockerManifestList,
		Manifests:     descs,
	})
	r.manifestsByRef[repo+"/manifests/"+tag] = listBytes
	r.manifestCT[repo+"/manifests/"+tag] = mediaTypeDockerManifestList
}

func (r *fakeOCIRegistry) addSingleArch(repo, tag string, a fakeImageArtifact) {
	r.manifestsByRef[repo+"/manifests/"+tag] = a.manifestBytes
	r.manifestCT[repo+"/manifests/"+tag] = mediaTypeDockerManifestV2
	r.blobsByDigest[a.configDgst] = a.configBytes
	r.blobsByDigest[a.layerDgst] = a.layerBytes
}

func TestOCIProxyPullScenarios(t *testing.T) {
	amdArt := buildSyntheticOCIArtifact(t, "amd64", "amd64-payload")
	armArt := buildSyntheticOCIArtifact(t, "arm64", "arm64-payload")

	// 1. Multi-arch manifest list + Bearer auth + Cross-origin CDN redirect + Authenticated HTTP CONNECT proxy.
	t.Run("MultiArchBearerAuthAndCrossOriginCDNThroughProxy", func(t *testing.T) {
		proxyUser, proxyPass := "alice", "P@ss/w0rd! #2026"
		proxy := startFakeConnectProxy(t, proxyUser, proxyPass)
		reg := startFakeOCIRegistry(t)
		reg.requireBearer = true
		reg.redirectBlobCDN = true
		reg.addMultiArch("demo/app", "1.0", amdArt, armArt)

		runtimeProxy, err := buildCustomRuntimeProxy(&ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: fmt.Sprintf("http://%s@%s", proxyUser, proxy.hostPort()),
		}, proxyPass)
		if err != nil {
			t.Fatal(err)
		}

		fromRef := fmt.Sprintf("%s/demo/app:1.0", reg.hostPort())
		work := t.TempDir()
		var logs []string
		res, err := prePullBaseImages(context.Background(), ociPullOptions{
			Spec: BuildSpec{
				ProjectKind: "custom-dockerfile",
				TargetArch:  "arm64",
			},
			Dockerfile:      fmt.Sprintf("FROM --platform=$BUILDPLATFORM %s AS builder\nFROM %s\n", fromRef, fromRef),
			DaemonArch:      "amd64",
			Proxy:           runtimeProxy,
			WorkDir:         work,
			PreferOCILayout: true,
			TLSConfig:       reg.tlsConfig,
			Redact:          newTaskRedactor(runtimeProxy.Secrets...),
			LogFn:           func(s string) { logs = append(logs, s) },
		})
		if err != nil {
			t.Fatalf("prePullBaseImages failed: %v", err)
		}
		if res.PulledCount != 1 || len(res.Contexts) != 1 || res.Contexts[0].FromRef != fromRef {
			t.Fatalf("unexpected prePullResult: %+v", res)
		}
		if proxy.hitCount() < 2 {
			t.Fatalf("expected traffic through CONNECT proxy, got %d hits", proxy.hitCount())
		}
		if reg.tokenRequests == 0 {
			t.Fatal("expected Bearer token exchange")
		}
		if reg.cdnSawAuthHdr {
			t.Fatal("Authorization or Proxy-Authorization leaked on cross-origin CDN redirect")
		}
		// Verify nested OCI index contains both amd64 and arm64 manifests.
		idxBytes, err := os.ReadFile(filepath.Join(res.Contexts[0].OCILayoutDir, "index.json"))
		if err != nil {
			t.Fatal(err)
		}
		var rootIdx ociIndexDoc
		if err := json.Unmarshal(idxBytes, &rootIdx); err != nil || len(rootIdx.Manifests) != 1 || rootIdx.Manifests[0].MediaType != mediaTypeOCIImageIndex {
			t.Fatalf("expected nested OCI index in index.json, got: %s", string(idxBytes))
		}
		nestedHex, _ := sha256Hex(rootIdx.Manifests[0].Digest)
		nestedBytes, err := os.ReadFile(filepath.Join(res.Contexts[0].OCILayoutDir, "blobs", "sha256", nestedHex))
		if err != nil {
			t.Fatal(err)
		}
		var nestedIdx ociIndexDoc
		if err := json.Unmarshal(nestedBytes, &nestedIdx); err != nil || len(nestedIdx.Manifests) != 2 {
			t.Fatalf("expected 2 platform manifests in nested index, got: %s", string(nestedBytes))
		}
		for _, line := range logs {
			if strings.Contains(line, proxyPass) || strings.Contains(line, url.QueryEscape(proxyPass)) {
				t.Fatalf("proxy password leaked in logs: %s", line)
			}
		}
	})

	// 2. ARM64 missing in manifest list -> MUST fail with IMAGE_BASE_PULL_FAILED, NEVER fallback to amd64.
	t.Run("MissingArm64NeverFallsBackToAmd64", func(t *testing.T) {
		proxy := startFakeConnectProxy(t, "", "")
		reg := startFakeOCIRegistry(t)
		reg.addMultiArch("demo/amdonly", "1.0", amdArt)
		reg.addSingleArch("demo/singleamd", "1.0", amdArt)

		runtimeProxy, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: "http://" + proxy.hostPort(),
		}, "")

		for _, repo := range []string{"demo/amdonly", "demo/singleamd"} {
			fromRef := fmt.Sprintf("%s/%s:1.0", reg.hostPort(), repo)
			_, err := prePullBaseImages(context.Background(), ociPullOptions{
				Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
				Dockerfile:      "FROM " + fromRef + "\n",
				DaemonArch:      "amd64",
				Proxy:           runtimeProxy,
				WorkDir:         t.TempDir(),
				PreferOCILayout: true,
				TLSConfig:       reg.tlsConfig,
			})
			var fault *rpc.Fault
			if !errors.As(err, &fault) || fault.Code != "IMAGE_BASE_PULL_FAILED" {
				t.Fatalf("repo %s: expected IMAGE_BASE_PULL_FAILED when arm64 missing, got %v", repo, err)
			}
		}
	})

	// 3. HTTPS -> HTTP redirect downgrade MUST be blocked.
	t.Run("RejectsHTTPSToHTTPDowngradeRedirect", func(t *testing.T) {
		proxy := startFakeConnectProxy(t, "", "")
		reg := startFakeOCIRegistry(t)
		reg.downgradeBlob = true
		reg.addSingleArch("demo/down", "1.0", armArt)

		runtimeProxy, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: "http://" + proxy.hostPort(),
		}, "")
		fromRef := fmt.Sprintf("%s/demo/down:1.0", reg.hostPort())
		_, err := prePullBaseImages(context.Background(), ociPullOptions{
			Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
			Dockerfile:      "FROM " + fromRef + "\n",
			DaemonArch:      "amd64",
			Proxy:           runtimeProxy,
			WorkDir:         t.TempDir(),
			PreferOCILayout: true,
			TLSConfig:       reg.tlsConfig,
		})
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "IMAGE_BASE_PULL_FAILED" || !strings.Contains(fault.Message, "HTTPS") {
			t.Fatalf("expected IMAGE_BASE_PULL_FAILED blocking HTTPS->HTTP downgrade, got %v", err)
		}
	})

	// 4. Config & Layer SHA-256 tamper detection.
	t.Run("DetectsBlobSHA256Tampering", func(t *testing.T) {
		proxy := startFakeConnectProxy(t, "", "")
		runtimeProxy, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: "http://" + proxy.hostPort(),
		}, "")

		for _, mode := range []string{"config", "layer"} {
			reg := startFakeOCIRegistry(t)
			if mode == "config" {
				reg.tamperConfig = true
			} else {
				reg.tamperLayer = true
			}
			reg.addSingleArch("demo/tamper", "1.0", armArt)
			fromRef := fmt.Sprintf("%s/demo/tamper:1.0", reg.hostPort())
			_, err := prePullBaseImages(context.Background(), ociPullOptions{
				Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
				Dockerfile:      "FROM " + fromRef + "\n",
				DaemonArch:      "amd64",
				Proxy:           runtimeProxy,
				WorkDir:         t.TempDir(),
				PreferOCILayout: true,
				TLSConfig:       reg.tlsConfig,
			})
			var fault *rpc.Fault
			if !errors.As(err, &fault) || fault.Code != "IMAGE_BASE_PULL_FAILED" || !strings.Contains(fault.Message, "SHA-256") {
				t.Fatalf("tamper %s: expected IMAGE_BASE_PULL_FAILED with SHA-256 message, got %v", mode, err)
			}
		}
	})

	// 5. Proxy 407 -> immediate IMAGE_PROXY_UNAVAILABLE with full redaction.
	t.Run("Proxy407ReturnsUnavailableRedacted", func(t *testing.T) {
		proxy := startFakeConnectProxy(t, "alice", "correct-secret")
		reg := startFakeOCIRegistry(t)
		reg.addSingleArch("demo/app", "1.0", armArt)

		wrongPass := "Wrong!Secret@407/pass"
		runtimeProxy, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: "http://alice@" + proxy.hostPort(),
		}, wrongPass)
		fromRef := fmt.Sprintf("%s/demo/app:1.0", reg.hostPort())
		_, err := prePullBaseImages(context.Background(), ociPullOptions{
			Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
			Dockerfile:      "FROM " + fromRef + "\n",
			DaemonArch:      "amd64",
			Proxy:           runtimeProxy,
			WorkDir:         t.TempDir(),
			PreferOCILayout: true,
			TLSConfig:       reg.tlsConfig,
			Redact:          newTaskRedactor(runtimeProxy.Secrets...),
		})
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "IMAGE_PROXY_UNAVAILABLE" {
			t.Fatalf("expected IMAGE_PROXY_UNAVAILABLE on 407, got %v", err)
		}
		if strings.Contains(fault.Message, wrongPass) || strings.Contains(fault.Message, url.QueryEscape(wrongPass)) {
			t.Fatalf("secret leaked in 407 fault message: %s", fault.Message)
		}
	})

	// 6. Private registry 401 -> graceful fallback to Docker native pull.
	t.Run("PrivateRegistry401FallsBackGracefully", func(t *testing.T) {
		proxy := startFakeConnectProxy(t, "", "")
		reg := startFakeOCIRegistry(t)
		reg.rejectAllAuth = true
		reg.addSingleArch("private/app", "1.0", armArt)

		runtimeProxy, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: "http://" + proxy.hostPort(),
		}, "")
		fromRef := fmt.Sprintf("%s/private/app:1.0", reg.hostPort())
		var logs []string
		res, err := prePullBaseImages(context.Background(), ociPullOptions{
			Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
			Dockerfile:      "FROM " + fromRef + "\n",
			DaemonArch:      "amd64",
			Proxy:           runtimeProxy,
			WorkDir:         t.TempDir(),
			PreferOCILayout: true,
			TLSConfig:       reg.tlsConfig,
			LogFn:           func(s string) { logs = append(logs, s) },
		})
		if err != nil {
			t.Fatalf("expected graceful fallback on registry 401, got err=%v", err)
		}
		if res.PulledCount != 0 || len(res.SkippedAuth) != 1 || res.SkippedAuth[0] != fromRef {
			t.Fatalf("unexpected fallback result: %+v", res)
		}
		if !strings.Contains(strings.Join(logs, "\n"), "回退") {
			t.Fatalf("expected fallback hint in logs: %v", logs)
		}
	})

	// 7. NO_PROXY bypass skips proxy and pre-pull cleanly.
	t.Run("NoProxyBypassSkipsProxy", func(t *testing.T) {
		proxy := startFakeConnectProxy(t, "", "")
		reg := startFakeOCIRegistry(t)
		reg.addSingleArch("corp/app", "1.0", armArt)

		runtimeProxy, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: "http://" + proxy.hostPort(),
			NoProxy:   reg.hostPort(),
		}, "")
		fromRef := fmt.Sprintf("%s/corp/app:1.0", reg.hostPort())
		res, err := prePullBaseImages(context.Background(), ociPullOptions{
			Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
			Dockerfile:      "FROM " + fromRef + "\n",
			DaemonArch:      "amd64",
			Proxy:           runtimeProxy,
			WorkDir:         t.TempDir(),
			PreferOCILayout: true,
			TLSConfig:       reg.tlsConfig,
		})
		if err != nil {
			t.Fatalf("NO_PROXY pull failed: %v", err)
		}
		if proxy.hitCount() != 0 {
			t.Fatalf("expected 0 proxy hits for NO_PROXY host, got %d", proxy.hitCount())
		}
		if len(res.SkippedNoProxy) != 1 || res.SkippedNoProxy[0] != fromRef {
			t.Fatalf("expected %s in SkippedNoProxy, got %+v", fromRef, res)
		}
	})

	// 8. Classic docker load tar fallback + custom-dockerfile registryMirror without proxy.
	t.Run("DockerLoadTarAndCustomDockerfileMirror", func(t *testing.T) {
		reg := startFakeOCIRegistry(t)
		reg.addMultiArch("library/mybase", "1.0", amdArt, armArt)

		res, err := prePullBaseImages(context.Background(), ociPullOptions{
			Spec: BuildSpec{
				ProjectKind:    "custom-dockerfile",
				TargetArch:     "arm64",
				RegistryMirror: reg.hostPort(),
			},
			Dockerfile:      "FROM mybase:1.0\n",
			DaemonArch:      "arm64",
			Proxy:           nil, // no proxy, only custom-dockerfile + registryMirror
			WorkDir:         t.TempDir(),
			PreferOCILayout: false,
			TLSConfig:       reg.tlsConfig,
		})
		if err != nil {
			t.Fatalf("custom-dockerfile mirror pull failed: %v", err)
		}
		if res.PulledCount != 1 || res.LoadTarPath == "" || len(res.LoadTarSha256) != 64 {
			t.Fatalf("expected valid docker load tar result, got %+v", res)
		}
		meta, err := inspectDockerArchive(res.LoadTarPath)
		if err != nil {
			t.Fatalf("inspectDockerArchive(load tar): %v", err)
		}
		if meta.OS != "linux" || meta.Architecture != "arm64" || len(meta.RepoTags) != 1 || meta.RepoTags[0] != "mybase:1.0" {
			t.Fatalf("unexpected docker load tar metadata: %+v", meta)
		}
	})
}

func TestLocalBuildxOfflineOCILayoutSmokeThroughProxy(t *testing.T) {
	work := t.TempDir()
	eng := &cliLocalEngine{workRoot: work}
	status, meta := eng.probeLocalDetail(context.Background())
	if !status.Available || !status.BuildxAvailable || !meta.buildxSupportsOCILayout || status.DaemonOS != "linux" ||
		(status.DaemonArch != "amd64" && status.DaemonArch != "arm64") {
		t.Skipf("local Linux Docker Buildx >= 0.10 unavailable: %s (ver=%s)", status.Message, meta.buildxVersion)
	}

	proxyUser, proxyPass := "smokeuser", "Sm0ke!P@ss/Word"
	proxy := startFakeConnectProxy(t, proxyUser, proxyPass)
	reg := startFakeOCIRegistry(t)
	reg.requireBearer = true
	art := buildSyntheticOCIArtifact(t, status.DaemonArch, "pulled-via-relaydock-proxy\n")
	reg.addMultiArch("smoke/base", "1.0", art)

	fromRef := fmt.Sprintf("%s/smoke/base:1.0", reg.hostPort())
	projDir := filepath.Join(work, "proj")
	if err := os.MkdirAll(projDir, 0755); err != nil {
		t.Fatal(err)
	}
	dfContent := fmt.Sprintf("FROM %s\nLABEL com.relaydock.proxy.smoke=\"ok\"\n", fromRef)
	if err := os.WriteFile(filepath.Join(projDir, "Dockerfile"), []byte(dfContent), 0644); err != nil {
		t.Fatal(err)
	}

	spec := BuildSpec{
		ProjectKind:   "custom-dockerfile",
		ImageName:     "relaydock-test/proxy-smoke",
		ImageTag:      "0.0.1",
		TargetArch:    status.DaemonArch,
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
		Proxy: &ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: fmt.Sprintf("http://%s@%s", proxyUser, proxy.hostPort()),
		},
	}
	preview, err := RenderPreview(spec, projDir)
	if err != nil {
		t.Fatalf("RenderPreview: %v", err)
	}
	ctxTar := filepath.Join(work, "ctx.tar.gz")
	if _, _, _, err := packBuildContext(context.Background(), projDir, spec, preview, ctxTar); err != nil {
		t.Fatalf("packBuildContext: %v", err)
	}
	runtimeProxy, err := buildCustomRuntimeProxy(spec.Proxy, proxyPass)
	if err != nil {
		t.Fatal(err)
	}
	redact := newTaskRedactor(runtimeProxy.Secrets...)
	var logs []string
	var stages []string
	outFile := filepath.Join(work, "proxy-smoke.tar.gz")

	res, err := eng.BuildAndExport(
		context.Background(),
		spec,
		ctxTar,
		outFile,
		buildRuntimeOpts{
			Proxy:      runtimeProxy,
			Dockerfile: preview.Dockerfile,
			Redact:     redact,
			TLSConfig:  reg.tlsConfig,
		},
		func(line string) { logs = append(logs, line) },
		func(stage string, _ float64, _ string) { stages = append(stages, stage) },
	)
	if err != nil {
		t.Fatalf("BuildAndExport with proxy pre-pull failed: %v\nlogs:\n%s", err, strings.Join(logs, "\n"))
	}
	if proxy.hitCount() == 0 {
		t.Fatal("expected base image pull to traverse fake CONNECT proxy")
	}
	if res.OutputBytes <= 0 || len(res.OutputSha256) != 64 {
		t.Fatalf("unexpected build result: %+v", res)
	}
	if !strings.Contains(strings.Join(stages, ","), "pulling") {
		t.Fatalf("expected pulling stage in progress events, got: %v", stages)
	}
	outMeta, err := inspectDockerArchive(outFile)
	if err != nil {
		t.Fatalf("inspectDockerArchive: %v", err)
	}
	if outMeta.OS != "linux" || outMeta.Architecture != status.DaemonArch {
		t.Fatalf("unexpected output arch: %+v", outMeta)
	}
	allLogs := strings.Join(logs, "\n")
	for _, secret := range runtimeProxy.Secrets {
		if strings.Contains(allLogs, secret) {
			t.Fatalf("secret variant leaked in smoke logs")
		}
	}
}

func TestLocalAndRemoteRunProxyArgsAndSecurity(t *testing.T) {
	secret := "S3cr3t!P@ss/word=1"
	proxyCfg, err := buildCustomRuntimeProxy(&ImageBuildProxy{
		Mode:       "custom",
		HTTPProxy:  "http://alice@127.0.0.1:7890",
		HTTPSProxy: "socks5h://alice@127.0.0.1:1080",
		NoProxy:    "localhost,.corp.local",
	}, secret)
	if err != nil {
		t.Fatal(err)
	}

	spec := BuildSpec{ProjectKind: "java-jar", ImageName: "demo/app", ImageTag: "1.0", TargetArch: "amd64"}
	statusBX := EngineStatus{BuildxAvailable: true, DaemonArch: "amd64"}

	// 1. Local Linux docker driver: --network=host + key-only --build-arg (NO password in argv!).
	argsLin, envLin, _ := buildLocalDockerArgsAndEnv(spec, "linux/amd64", "demo/app:1.0", "/tmp/Dockerfile", "/tmp/ctx", "/tmp/out.tar", statusBX, localProbeMeta{buildxDriver: "docker"}, prePullResult{}, proxyCfg, "linux")
	argvLin := strings.Join(argsLin, " ")
	if !strings.Contains(argvLin, "--network=host") {
		t.Fatalf("expected --network=host on Linux docker driver: %s", argvLin)
	}
	if !strings.Contains(argvLin, "--build-arg HTTP_PROXY") || !strings.Contains(argvLin, "--build-arg ALL_PROXY") || !strings.Contains(argvLin, "--build-arg NO_PROXY") {
		t.Fatalf("expected key-only --build-arg flags: %s", argvLin)
	}
	if strings.Contains(argvLin, secret) || strings.Contains(argvLin, url.QueryEscape(secret)) || strings.Contains(argvLin, "127.0.0.1:7890") {
		t.Fatalf("proxy URL or password leaked into process argv: %s", argvLin)
	}
	if !strings.Contains(strings.Join(envLin, "\n"), "ALL_PROXY=socks5h://alice:") {
		t.Fatalf("expected ALL_PROXY in cmd.Env: %v", envLin)
	}

	// 2. Local Linux docker-container driver: MUST NOT pass --network=host; rewrites to host.docker.internal + --add-host.
	argsDC, envDC, _ := buildLocalDockerArgsAndEnv(spec, "linux/amd64", "demo/app:1.0", "/tmp/Dockerfile", "/tmp/ctx", "/tmp/out.tar", statusBX, localProbeMeta{buildxDriver: "docker-container"}, prePullResult{}, proxyCfg, "linux")
	argvDC := strings.Join(argsDC, " ")
	if strings.Contains(argvDC, "--network=host") {
		t.Fatalf("docker-container driver must NOT receive --network=host: %s", argvDC)
	}
	if !strings.Contains(argvDC, "--add-host=host.docker.internal:host-gateway") {
		t.Fatalf("expected host-gateway add-host for docker-container driver: %s", argvDC)
	}
	if !strings.Contains(strings.Join(envDC, "\n"), "host.docker.internal:7890") {
		t.Fatalf("expected host.docker.internal rewrite in env for docker-container: %v", envDC)
	}

	// 3. Local Windows/macOS: rewrites loopback to host.docker.internal, no --network=host.
	for _, goos := range []string{"windows", "darwin"} {
		argsOS, envOS, _ := buildLocalDockerArgsAndEnv(spec, "linux/amd64", "demo/app:1.0", "/tmp/Dockerfile", "/tmp/ctx", "/tmp/out.tar", statusBX, localProbeMeta{buildxDriver: "docker"}, prePullResult{}, proxyCfg, goos)
		if strings.Contains(strings.Join(argsOS, " "), "--network=host") {
			t.Fatalf("%s must not pass --network=host", goos)
		}
		if !strings.Contains(strings.Join(envOS, "\n"), "host.docker.internal:7890") ||
			!strings.Contains(strings.Join(envOS, "\n"), "host.docker.internal:1080") {
			t.Fatalf("%s expected host.docker.internal rewrite in env: %v", goos, envOS)
		}
		if strings.Contains(strings.Join(argsOS, " "), secret) {
			t.Fatalf("%s leaked password into argv", goos)
		}
	}

	// 4. Remote RUN proxy plans:
	// 4a. Loopback -> skipped with clear Chinese note.
	loopPlan := planRemoteRunProxy("srv-1", proxyCfg, false)
	if loopPlan.EnvFileContent != "" || len(loopPlan.BuildArgFlags) != 0 || len(loopPlan.Notes) == 0 {
		t.Fatalf("expected loopback remote RUN proxy skipped with note: %+v", loopPlan)
	}

	// 4b. Non-loopback with password + non-sudo -> 0600 env file + key-only --build-arg (NO password in command string!).
	lanAuthProxy, err := buildCustomRuntimeProxy(&ImageBuildProxy{
		Mode:      "custom",
		HTTPProxy: "http://bob@10.0.0.5:8080",
	}, secret)
	if err != nil {
		t.Fatal(err)
	}
	nonSudoPlan := planRemoteRunProxy("srv-1", lanAuthProxy, false)
	if nonSudoPlan.EnvFileContent == "" || !strings.Contains(nonSudoPlan.EnvFileContent, "export HTTP_PROXY=") {
		t.Fatalf("expected env file content for non-sudo authenticated remote proxy: %+v", nonSudoPlan)
	}
	cmdStr, _ := buildRemoteDockerCommand(spec, statusBX, false, "docker", "/tmp/w/ctx", "/tmp/w/context.tar.gz", "Dockerfile", "demo/app:1.0", "linux/amd64", "/tmp/w/image.tar", "", nil, "/tmp/w/proxy.env", nonSudoPlan)
	if strings.Contains(cmdStr, secret) || strings.Contains(cmdStr, url.QueryEscape(secret)) || strings.Contains(cmdStr, userinfoEscapePassword(secret)) {
		t.Fatalf("password leaked into remote SSH command string: %s", cmdStr)
	}
	if !strings.Contains(cmdStr, ". '/tmp/w/proxy.env' && rm -f -- '/tmp/w/proxy.env'") || !strings.Contains(cmdStr, "--build-arg 'HTTP_PROXY'") {
		t.Fatalf("expected env file sourcing and key-only build-arg in remote command: %s", cmdStr)
	}

	// 4c. Non-loopback with password + sudo -n -> skipped (never leaks into auth.log!).
	sudoPlan := planRemoteRunProxy("srv-1", lanAuthProxy, true)
	if sudoPlan.EnvFileContent != "" || len(sudoPlan.BuildArgFlags) != 0 || !strings.Contains(strings.Join(sudoPlan.Notes, "\n"), "sudo") {
		t.Fatalf("expected sudo authenticated remote proxy skipped with note: %+v", sudoPlan)
	}

	// 4d. Non-loopback without password -> direct --build-arg works even under sudo -n.
	lanNoPass, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
		Mode:      "custom",
		HTTPProxy: "http://10.0.0.5:8080",
		NoProxy:   "10.0.0.0/8",
	}, "")
	noPassPlan := planRemoteRunProxy("srv-1", lanNoPass, true)
	if noPassPlan.EnvFileContent != "" || !strings.Contains(strings.Join(noPassPlan.BuildArgFlags, " "), "HTTP_PROXY=http://10.0.0.5:8080") {
		t.Fatalf("unexpected non-password remote plan: %+v", noPassPlan)
	}
}

func TestMultiHopSubdomainRedirectStripsAuthorization(t *testing.T) {
	puller := newOCIProxyPuller(ociPullOptions{})
	defer puller.Close()
	if puller.transport.DialContext == nil {
		t.Fatal("expected default DialContext with timeout when opts.DialContext is nil")
	}

	originReq, _ := http.NewRequest(http.MethodGet, "https://example.com/v2/demo/blobs/sha256:abcd", nil)
	originReq.Header.Set("Authorization", "Bearer top-secret-token")
	originReq.Header.Set("Proxy-Authorization", "Basic c2VjcmV0")

	hop1Req, _ := http.NewRequest(http.MethodGet, "https://cdn.example.com/hop1", nil)
	hop1Req.Header.Set("Authorization", "Bearer top-secret-token")
	hop1Req.Header.Set("Proxy-Authorization", "Basic c2VjcmV0")
	if err := puller.client.CheckRedirect(hop1Req, []*http.Request{originReq}); err != nil {
		t.Fatalf("hop 1 CheckRedirect unexpected err: %v", err)
	}
	if hop1Req.Header.Get("Authorization") != "" || hop1Req.Header.Get("Proxy-Authorization") != "" {
		t.Fatalf("hop 1 leaked auth headers: %v", hop1Req.Header)
	}

	// Simulate Go http.Client re-copying Authorization from via[0] onto hop 2 (same CDN subdomain host).
	hop2Req, _ := http.NewRequest(http.MethodGet, "https://cdn.example.com/hop2", nil)
	hop2Req.Header.Set("Authorization", "Bearer top-secret-token")
	hop2Req.Header.Set("Proxy-Authorization", "Basic c2VjcmV0")
	if err := puller.client.CheckRedirect(hop2Req, []*http.Request{originReq, hop1Req}); err != nil {
		t.Fatalf("hop 2 CheckRedirect unexpected err: %v", err)
	}
	if hop2Req.Header.Get("Authorization") != "" || hop2Req.Header.Get("Proxy-Authorization") != "" {
		t.Fatalf("hop 2 leaked auth headers on multi-hop subdomain redirect: %v", hop2Req.Header)
	}
}

func TestDockerLoadFallbackSelectsTargetArchAndWarnsDigestOnly(t *testing.T) {
	amdArt := buildSyntheticOCIArtifact(t, "amd64", "amd64-load-test")
	armArt := buildSyntheticOCIArtifact(t, "arm64", "arm64-load-test")
	proxy := startFakeConnectProxy(t, "", "")
	reg := startFakeOCIRegistry(t)
	reg.addMultiArch("demo/multi", "1.0", amdArt, armArt)
	reg.addSingleArch("demo/pinned", armArt.manifestDgst, armArt)

	runtimeProxy, _ := buildCustomRuntimeProxy(&ImageBuildProxy{
		Mode:      "custom",
		HTTPProxy: "http://" + proxy.hostPort(),
	}, "")

	// 1. Multi-platform FROM ($BUILDPLATFORM=amd64 first, target=arm64 second) in docker load fallback:
	//    MUST select arm64 (NEVER silently load amd64!) and emit clear warning.
	fromRef := fmt.Sprintf("%s/demo/multi:1.0", reg.hostPort())
	var logs []string
	res, err := prePullBaseImages(context.Background(), ociPullOptions{
		Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
		Dockerfile:      fmt.Sprintf("FROM --platform=$BUILDPLATFORM %s AS h\nFROM %s\n", fromRef, fromRef),
		DaemonArch:      "amd64",
		Proxy:           runtimeProxy,
		WorkDir:         t.TempDir(),
		PreferOCILayout: false,
		TLSConfig:       reg.tlsConfig,
		LogFn:           func(s string) { logs = append(logs, s) },
	})
	if err != nil {
		t.Fatalf("multi-platform docker load fallback failed: %v", err)
	}
	if res.LoadTarPath == "" {
		t.Fatal("expected non-empty LoadTarPath")
	}
	meta, err := inspectDockerArchive(res.LoadTarPath)
	if err != nil {
		t.Fatalf("inspectDockerArchive: %v", err)
	}
	if meta.OS != "linux" || meta.Architecture != "arm64" {
		t.Fatalf("expected docker load fallback to select targetArch arm64, got %s/%s", meta.OS, meta.Architecture)
	}
	if !strings.Contains(strings.Join(logs, "\n"), "多平台清单") {
		t.Fatalf("expected multi-platform docker load warning in logs: %v", logs)
	}

	// 2. Digest-only FROM reference in docker load fallback emits clear warning and skips dangling load tar.
	digestRef := fmt.Sprintf("%s/demo/pinned@%s", reg.hostPort(), armArt.manifestDgst)
	var digestLogs []string
	resDigest, err := prePullBaseImages(context.Background(), ociPullOptions{
		Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
		Dockerfile:      "FROM " + digestRef + "\n",
		DaemonArch:      "arm64",
		Proxy:           runtimeProxy,
		WorkDir:         t.TempDir(),
		PreferOCILayout: false,
		TLSConfig:       reg.tlsConfig,
		LogFn:           func(s string) { digestLogs = append(digestLogs, s) },
	})
	if err != nil {
		t.Fatalf("digest-only fallback pull failed: %v", err)
	}
	if resDigest.LoadTarPath != "" {
		t.Fatalf("expected empty LoadTarPath for digest-only docker load fallback, got %q", resDigest.LoadTarPath)
	}
	if !strings.Contains(strings.Join(digestLogs, "\n"), "仅包含摘要而无标签") {
		t.Fatalf("expected digest-only warning in logs: %v", digestLogs)
	}
}

type fakeSOCKS5Proxy struct {
	ln           net.Listener
	username     string
	password     string
	mu           sync.Mutex
	targets      []string
	authFailures int
}

func startFakeSOCKS5Proxy(t *testing.T, username, password string) *fakeSOCKS5Proxy {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	sp := &fakeSOCKS5Proxy{ln: ln, username: username, password: password}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go sp.handleConn(conn)
		}
	}()
	return sp
}

func (sp *fakeSOCKS5Proxy) hostPort() string { return sp.ln.Addr().String() }

func (sp *fakeSOCKS5Proxy) hitCount() int {
	sp.mu.Lock()
	defer sp.mu.Unlock()
	return len(sp.targets)
}

func (sp *fakeSOCKS5Proxy) handleConn(conn net.Conn) {
	defer conn.Close()
	hdr := make([]byte, 2)
	if _, err := io.ReadFull(conn, hdr); err != nil || hdr[0] != 0x05 {
		return
	}
	methods := make([]byte, hdr[1])
	if _, err := io.ReadFull(conn, methods); err != nil {
		return
	}
	if sp.username != "" {
		hasUserPass := false
		for _, m := range methods {
			if m == 0x02 {
				hasUserPass = true
				break
			}
		}
		if !hasUserPass {
			_, _ = conn.Write([]byte{0x05, 0xff})
			return
		}
		_, _ = conn.Write([]byte{0x05, 0x02})
		authHdr := make([]byte, 2)
		if _, err := io.ReadFull(conn, authHdr); err != nil || authHdr[0] != 0x01 {
			return
		}
		uBytes := make([]byte, authHdr[1])
		if _, err := io.ReadFull(conn, uBytes); err != nil {
			return
		}
		pLen := make([]byte, 1)
		if _, err := io.ReadFull(conn, pLen); err != nil {
			return
		}
		pBytes := make([]byte, pLen[0])
		if _, err := io.ReadFull(conn, pBytes); err != nil {
			return
		}
		if string(uBytes) != sp.username || string(pBytes) != sp.password {
			sp.mu.Lock()
			sp.authFailures++
			sp.mu.Unlock()
			_, _ = conn.Write([]byte{0x01, 0x01})
			return
		}
		_, _ = conn.Write([]byte{0x01, 0x00})
	} else {
		_, _ = conn.Write([]byte{0x05, 0x00})
	}

	req := make([]byte, 4)
	if _, err := io.ReadFull(conn, req); err != nil || req[0] != 0x05 || req[1] != 0x01 {
		return
	}
	var host string
	switch req[3] {
	case 0x01: // IPv4
		addr := make([]byte, 4)
		if _, err := io.ReadFull(conn, addr); err != nil {
			return
		}
		host = net.IP(addr).String()
	case 0x03: // Domain (socks5h)
		l := make([]byte, 1)
		if _, err := io.ReadFull(conn, l); err != nil {
			return
		}
		dom := make([]byte, l[0])
		if _, err := io.ReadFull(conn, dom); err != nil {
			return
		}
		host = string(dom)
	case 0x04: // IPv6
		addr := make([]byte, 16)
		if _, err := io.ReadFull(conn, addr); err != nil {
			return
		}
		host = net.IP(addr).String()
	default:
		return
	}
	portBytes := make([]byte, 2)
	if _, err := io.ReadFull(conn, portBytes); err != nil {
		return
	}
	port := int(portBytes[0])<<8 | int(portBytes[1])
	target := net.JoinHostPort(host, fmt.Sprintf("%d", port))

	sp.mu.Lock()
	sp.targets = append(sp.targets, target)
	sp.mu.Unlock()

	upstream, err := net.Dial("tcp", target)
	if err != nil {
		_, _ = conn.Write([]byte{0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}
	defer upstream.Close()
	_, _ = conn.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0})

	var wg sync.WaitGroup
	wg.Add(2)
	go func() {
		defer wg.Done()
		_, _ = io.Copy(upstream, conn)
	}()
	go func() {
		defer wg.Done()
		_, _ = io.Copy(conn, upstream)
	}()
	wg.Wait()
}

func TestSOCKS5hProxyPullAndAuthFailure(t *testing.T) {
	armArt := buildSyntheticOCIArtifact(t, "arm64", "socks5h-arm64")
	reg := startFakeOCIRegistry(t)
	reg.addSingleArch("demo/socks", "1.0", armArt)
	fromRef := fmt.Sprintf("%s/demo/socks:1.0", reg.hostPort())

	socksUser, socksPass := "socksop", "S0cks!P@ss/99"
	sp := startFakeSOCKS5Proxy(t, socksUser, socksPass)

	// 1. Valid SOCKS5h credentials succeed end-to-end.
	okProxy, err := buildCustomRuntimeProxy(&ImageBuildProxy{
		Mode:      "custom",
		HTTPProxy: fmt.Sprintf("socks5h://%s@%s", socksUser, sp.hostPort()),
	}, socksPass)
	if err != nil {
		t.Fatal(err)
	}
	res, err := prePullBaseImages(context.Background(), ociPullOptions{
		Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
		Dockerfile:      "FROM " + fromRef + "\n",
		DaemonArch:      "amd64",
		Proxy:           okProxy,
		WorkDir:         t.TempDir(),
		PreferOCILayout: true,
		TLSConfig:       reg.tlsConfig,
		Redact:          newTaskRedactor(okProxy.Secrets...),
	})
	if err != nil {
		t.Fatalf("SOCKS5h authenticated pull failed: %v", err)
	}
	if res.PulledCount != 1 || sp.hitCount() == 0 {
		t.Fatalf("expected 1 pulled image via SOCKS5h proxy, got res=%+v hits=%d", res, sp.hitCount())
	}

	// 2. Wrong SOCKS5h password -> IMAGE_PROXY_UNAVAILABLE, NOT wrapped in errProxyDialFailed, fully redacted.
	badPass := "Bad!S0cks/Secret"
	badProxy, err := buildCustomRuntimeProxy(&ImageBuildProxy{
		Mode:      "custom",
		HTTPProxy: fmt.Sprintf("socks5h://%s@%s", socksUser, sp.hostPort()),
	}, badPass)
	if err != nil {
		t.Fatal(err)
	}
	_, err = prePullBaseImages(context.Background(), ociPullOptions{
		Spec:            BuildSpec{ProjectKind: "custom-dockerfile", TargetArch: "arm64"},
		Dockerfile:      "FROM " + fromRef + "\n",
		DaemonArch:      "amd64",
		Proxy:           badProxy,
		WorkDir:         t.TempDir(),
		PreferOCILayout: true,
		TLSConfig:       reg.tlsConfig,
		Redact:          newTaskRedactor(badProxy.Secrets...),
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "IMAGE_PROXY_UNAVAILABLE" {
		t.Fatalf("expected IMAGE_PROXY_UNAVAILABLE on SOCKS5h auth failure, got %v", err)
	}
	if errors.Is(err, errProxyDialFailed) {
		t.Fatalf("SOCKS5h auth failure must NOT wrap errProxyDialFailed (would trigger futile SSH retry): %v", err)
	}
	if !strings.Contains(fault.Message, "身份验证") {
		t.Fatalf("expected auth failure message, got: %s", fault.Message)
	}
	if strings.Contains(fault.Message, badPass) || strings.Contains(fault.Message, url.QueryEscape(badPass)) {
		t.Fatalf("password leaked in SOCKS5h auth failure message: %s", fault.Message)
	}
}
