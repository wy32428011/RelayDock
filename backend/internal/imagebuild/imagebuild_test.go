package imagebuild

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func createSyntheticZip(t *testing.T, dest string, files map[string]string) {
	t.Helper()
	f, err := os.Create(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zw := zip.NewWriter(f)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
}

func createSyntheticELF(t *testing.T, dest string, machine uint16) {
	t.Helper()
	hdr := make([]byte, 64)
	hdr[0], hdr[1], hdr[2], hdr[3] = 0x7f, 'E', 'L', 'F'
	hdr[4] = 2 // 64-bit
	hdr[5] = 1 // little-endian
	binary.LittleEndian.PutUint16(hdr[18:20], machine)
	if err := os.WriteFile(dest, hdr, 0755); err != nil {
		t.Fatal(err)
	}
}

func createSyntheticDockerArchive(t *testing.T, dest, imgOS, imgArch, repoTag string, compress bool) {
	t.Helper()
	cfgJSON, _ := json.Marshal(map[string]any{
		"os":           imgOS,
		"architecture": imgArch,
	})
	cfgHash := sha256.Sum256(cfgJSON)
	cfgName := hex.EncodeToString(cfgHash[:]) + ".json"
	manifestJSON, _ := json.Marshal([]map[string]any{{
		"Config":   cfgName,
		"RepoTags": []string{repoTag},
		"Layers":   []string{},
	}})

	f, err := os.Create(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()

	var tw *tar.Writer
	var gz *gzip.Writer
	if compress {
		gz = gzip.NewWriter(f)
		tw = tar.NewWriter(gz)
	} else {
		tw = tar.NewWriter(f)
	}
	writeEntry := func(name string, data []byte) {
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0644, Size: int64(len(data))}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	writeEntry("manifest.json", manifestJSON)
	writeEntry(cfgName, cfgJSON)
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if gz != nil {
		if err := gz.Close(); err != nil {
			t.Fatal(err)
		}
	}
}

func TestInspectAllProjectTypes(t *testing.T) {
	root := t.TempDir()

	// 1. Java Spring Boot JAR
	jarPath := filepath.Join(root, "orders-service.jar")
	createSyntheticZip(t, jarPath, map[string]string{
		"META-INF/MANIFEST.MF": "Manifest-Version: 1.0\nStart-Class: com.example.App\nBuild-Jdk-Spec: 11\n",
		"BOOT-INF/classes/a":   "ok",
	})
	insp, err := InspectSource(jarPath)
	if err != nil {
		t.Fatalf("inspect jar: %v", err)
	}
	if insp.DetectedKind != "java-jar" || insp.SuggestedSpec.BaseImage != "eclipse-temurin:11-jre" {
		t.Fatalf("unexpected jar inspection: %+v", insp)
	}

	// 2. Java Jakarta WAR
	warPath := filepath.Join(root, "portal.war")
	createSyntheticZip(t, warPath, map[string]string{
		"WEB-INF/web.xml": `<web-app xmlns="https://jakarta.ee/xml/ns/jakartaee" version="6.0"></web-app>`,
	})
	insp, err = InspectSource(warPath)
	if err != nil {
		t.Fatalf("inspect war: %v", err)
	}
	if insp.DetectedKind != "java-war" || !strings.Contains(insp.SuggestedSpec.BaseImage, "tomcat:10.1") {
		t.Fatalf("unexpected war inspection: %+v", insp)
	}

	// 3. Go single file & Go module directory
	goFile := filepath.Join(root, "server.go")
	_ = os.WriteFile(goFile, []byte("package main\nfunc main(){}\n"), 0644)
	insp, err = InspectSource(goFile)
	if err != nil || insp.DetectedKind != "go-source" || insp.SuggestedSpec.GoMainPath != "server.go" {
		t.Fatalf("unexpected single .go inspection: %+v err=%v", insp, err)
	}

	goDir := filepath.Join(root, "my-go-api")
	_ = os.MkdirAll(filepath.Join(goDir, "cmd", "api"), 0755)
	_ = os.WriteFile(filepath.Join(goDir, "go.mod"), []byte("module example.com/api\n\ngo 1.23.2\n"), 0644)
	_ = os.WriteFile(filepath.Join(goDir, "cmd", "api", "main.go"), []byte("package main\nfunc main(){}\n"), 0644)
	insp, err = InspectSource(goDir)
	if err != nil || insp.DetectedKind != "go-source" || insp.SuggestedSpec.BuilderImage != "golang:1.23-alpine" || insp.SuggestedSpec.GoMainPath != "./cmd/api" {
		t.Fatalf("unexpected go dir inspection: %+v err=%v", insp, err)
	}

	// 4. Linux ELF amd64 / arm64 and Windows PE warning
	elfArm := filepath.Join(root, "worker-arm64")
	createSyntheticELF(t, elfArm, 183)
	insp, err = InspectSource(elfArm)
	if err != nil || insp.DetectedKind != "go-binary" || insp.DetectedArch != "arm64" || insp.SuggestedSpec.TargetArch != "arm64" {
		t.Fatalf("unexpected arm64 elf inspection: %+v err=%v", insp, err)
	}

	peBin := filepath.Join(root, "tool.exe")
	_ = os.WriteFile(peBin, []byte("MZ\x90\x00test"), 0644)
	insp, err = InspectSource(peBin)
	if err != nil || insp.DetectedArch != "windows-pe" || len(insp.Warnings) == 0 {
		t.Fatalf("expected PE warning, got: %+v err=%v", insp, err)
	}

	// 5. Frontend Vite source + Frontend static dist
	feDir := filepath.Join(root, "admin-web")
	_ = os.MkdirAll(feDir, 0755)
	_ = os.WriteFile(filepath.Join(feDir, "package.json"), []byte(`{"name":"@corp/admin-web","scripts":{"build":"vite build"},"devDependencies":{"vite":"^6.0.0","vue":"^3.5.0"}}`), 0644)
	_ = os.WriteFile(filepath.Join(feDir, "pnpm-lock.yaml"), []byte("lockfileVersion: 9\n"), 0644)
	insp, err = InspectSource(feDir)
	if err != nil || insp.DetectedKind != "frontend-source" || insp.SuggestedSpec.PackageManager != "pnpm" || insp.SuggestedSpec.FrontendOutputDir != "dist" {
		t.Fatalf("unexpected frontend source inspection: %+v err=%v", insp, err)
	}

	distDir := filepath.Join(root, "static-dist")
	_ = os.MkdirAll(distDir, 0755)
	_ = os.WriteFile(filepath.Join(distDir, "index.html"), []byte("<!doctype html>"), 0644)
	insp, err = InspectSource(distDir)
	if err != nil || insp.DetectedKind != "frontend-static" || insp.SuggestedSpec.Port != 80 ||
		len(insp.SuggestedSpec.Ports) != 1 || insp.SuggestedSpec.Ports[0] != (PortMapping{HostPort: 80, ContainerPort: 80, Protocol: "tcp"}) {
		t.Fatalf("unexpected frontend static inspection: %+v err=%v", insp, err)
	}

	// 6. Node backend & Python backend & Java Maven & existing Dockerfile
	nodeDir := filepath.Join(root, "node-api")
	_ = os.MkdirAll(nodeDir, 0755)
	_ = os.WriteFile(filepath.Join(nodeDir, "package.json"), []byte(`{"name":"node-api","scripts":{"start":"node server.js"},"dependencies":{"express":"^4.19.0"}}`), 0644)
	insp, err = InspectSource(nodeDir)
	if err != nil || insp.DetectedKind != "node-backend" || insp.SuggestedSpec.Port != 3000 ||
		len(insp.SuggestedSpec.Ports) != 1 || insp.SuggestedSpec.Ports[0] != (PortMapping{HostPort: 3000, ContainerPort: 3000, Protocol: "tcp"}) {
		t.Fatalf("unexpected node backend inspection: %+v err=%v", insp, err)
	}

	pyDir := filepath.Join(root, "py-api")
	_ = os.MkdirAll(pyDir, 0755)
	_ = os.WriteFile(filepath.Join(pyDir, "requirements.txt"), []byte("fastapi\nuvicorn\n"), 0644)
	_ = os.WriteFile(filepath.Join(pyDir, "main.py"), []byte("print('ok')\n"), 0644)
	insp, err = InspectSource(pyDir)
	if err != nil || insp.DetectedKind != "python-backend" || insp.SuggestedSpec.PythonDepsFile != "requirements.txt" ||
		len(insp.SuggestedSpec.Ports) != 1 || insp.SuggestedSpec.Ports[0] != (PortMapping{HostPort: 8000, ContainerPort: 8000, Protocol: "tcp"}) {
		t.Fatalf("unexpected python inspection: %+v err=%v", insp, err)
	}

	mvnDir := filepath.Join(root, "mvn-app")
	_ = os.MkdirAll(mvnDir, 0755)
	_ = os.WriteFile(filepath.Join(mvnDir, "pom.xml"), []byte(`<project><properties><java.version>17</java.version></properties><packaging>war</packaging></project>`), 0644)
	insp, err = InspectSource(mvnDir)
	if err != nil || insp.DetectedKind != "java-source" || insp.SuggestedSpec.JavaPackaging != "war" ||
		len(insp.SuggestedSpec.Ports) != 1 || insp.SuggestedSpec.Ports[0] != (PortMapping{HostPort: 8080, ContainerPort: 8080, Protocol: "tcp"}) {
		t.Fatalf("unexpected maven inspection: %+v err=%v", insp, err)
	}

	dfDir := filepath.Join(root, "custom-proj")
	_ = os.MkdirAll(dfDir, 0755)
	_ = os.WriteFile(filepath.Join(dfDir, "Dockerfile"), []byte("FROM alpine:3.20\nCMD [\"echo\",\"hi\"]\n"), 0644)
	_ = os.WriteFile(filepath.Join(dfDir, "go.mod"), []byte("module demo\ngo 1.24\n"), 0644)
	insp, err = InspectSource(dfDir)
	if err != nil || !insp.HasDockerfile || insp.DetectedKind != "custom-dockerfile" ||
		len(insp.SuggestedSpec.Ports) != 1 || insp.SuggestedSpec.Ports[0] != (PortMapping{HostPort: 8080, ContainerPort: 8080, Protocol: "tcp"}) {
		t.Fatalf("expected custom-dockerfile priority when Dockerfile exists: %+v err=%v", insp, err)
	}

	dfOnlyDir := filepath.Join(root, "dockerfile-only")
	_ = os.MkdirAll(dfOnlyDir, 0755)
	_ = os.WriteFile(filepath.Join(dfOnlyDir, "Dockerfile"), []byte("FROM alpine:3.20\n"), 0644)
	insp, err = InspectSource(dfOnlyDir)
	if err != nil || !insp.HasDockerfile || insp.DetectedKind != "custom-dockerfile" ||
		insp.SuggestedSpec.Port != 8080 || len(insp.SuggestedSpec.Ports) != 1 ||
		insp.SuggestedSpec.Ports[0] != (PortMapping{HostPort: 8080, ContainerPort: 8080, Protocol: "tcp"}) {
		t.Fatalf("unexpected dockerfile-only inspection: %+v err=%v", insp, err)
	}
}

func TestValidationAndTemplates(t *testing.T) {
	badSpecs := []BuildSpec{
		{ProjectKind: "java-jar", ImageName: "BAD UPPER", ImageTag: "1.0", TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz"},
		{ProjectKind: "java-jar", ImageName: "ok/app", ImageTag: "1.0", TargetArch: "x86", EngineMode: "local", ArchiveFormat: "tar.gz"},
		{ProjectKind: "java-jar", ImageName: "ok/app", ImageTag: "1.0", TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", JavaOpts: "-Xmx512m; rm -rf /"},
		{ProjectKind: "java-jar", ImageName: "ok/app", ImageTag: "1.0", TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", BaseImage: "alpine\nRUN evil"},
		{ProjectKind: "custom-dockerfile", ImageName: "ok/app", ImageTag: "1.0", TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", DockerfilePath: "../escape"},
	}
	for i, sp := range badSpecs {
		if _, err := RenderPreview(sp, ""); err == nil {
			t.Fatalf("case %d: expected validation error", i)
		}
	}

	// Secret env vars must NOT be baked into Dockerfile and must be placeholdered in docker run / compose.
	sp := BuildSpec{
		ProjectKind:   "frontend-source",
		ImageName:     "corp/portal",
		ImageTag:      "2.1.0",
		TargetArch:    "arm64",
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
		Port:          8080,
		Timezone:      "Asia/Shanghai",
		Env: []EnvEntry{
			{Key: "APP_MODE", Value: "prod"},
			{Key: "DB_PASSWORD", Value: "super-secret-value"},
		},
	}
	prev, err := RenderPreview(sp, "")
	if err != nil {
		t.Fatalf("RenderPreview failed: %v", err)
	}
	if strings.Contains(prev.Dockerfile, "super-secret-value") || strings.Contains(prev.DockerRun, "super-secret-value") || strings.Contains(prev.DockerCompose, "super-secret-value") {
		t.Fatalf("secret leaked into generated preview")
	}
	if !strings.Contains(prev.NginxConf, "try_files $uri $uri/ /index.html;") || !strings.Contains(prev.NginxConf, "listen 8080;") {
		t.Fatalf("unexpected nginx.conf: %s", prev.NginxConf)
	}
	if prev.CustomAppDraft.Kind != "GENERIC" || !strings.Contains(prev.CustomAppDraft.StartCommand, "corp/portal:2.1.0") {
		t.Fatalf("unexpected CustomAppDraft: %+v", prev.CustomAppDraft)
	}
}

func TestContextPackingAndArchiveInspection(t *testing.T) {
	root := t.TempDir()
	proj := filepath.Join(root, "proj")
	_ = os.MkdirAll(filepath.Join(proj, ".git"), 0755)
	_ = os.MkdirAll(filepath.Join(proj, "node_modules", "pkg"), 0755)
	_ = os.WriteFile(filepath.Join(proj, ".git", "config"), []byte("git"), 0644)
	_ = os.WriteFile(filepath.Join(proj, ".env"), []byte("SECRET=123"), 0644)
	_ = os.WriteFile(filepath.Join(proj, "node_modules", "pkg", "index.js"), []byte("x"), 0644)
	_ = os.WriteFile(filepath.Join(proj, "package.json"), []byte(`{"name":"demo"}`), 0644)
	_ = os.WriteFile(filepath.Join(proj, "index.html"), []byte("<h1>ok</h1>"), 0644)

	spec := BuildSpec{
		ProjectKind:   "frontend-source",
		ImageName:     "demo/web",
		ImageTag:      "1.0.0",
		TargetArch:    "amd64",
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
	}
	prev, err := RenderPreview(spec, proj)
	if err != nil {
		t.Fatal(err)
	}
	ctxFile := filepath.Join(root, "ctx.tar.gz")
	count, _, _, err := packBuildContext(context.Background(), proj, spec, prev, ctxFile)
	if err != nil {
		t.Fatalf("packBuildContext: %v", err)
	}
	if count != 2 {
		t.Fatalf("expected 2 non-ignored source files (package.json, index.html), got %d", count)
	}

	// Verify ELF arch mismatch is blocked prior to build.
	elfAmd := filepath.Join(root, "svc-amd64")
	createSyntheticELF(t, elfAmd, 62)
	armSpec := BuildSpec{
		ProjectKind: "go-binary", ImageName: "demo/svc", ImageTag: "1.0.0",
		TargetArch: "arm64", EngineMode: "local", ArchiveFormat: "tar.gz",
	}
	armPrev, _ := RenderPreview(armSpec, elfAmd)
	_, _, _, err = packBuildContext(context.Background(), elfAmd, armSpec, armPrev, filepath.Join(root, "bad.tar.gz"))
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "BINARY_PLATFORM_INVALID" {
		t.Fatalf("expected BINARY_PLATFORM_INVALID, got %v", err)
	}

	// Verify Docker archive inspector for tar & tar.gz & corrupt file.
	tarGzPath := filepath.Join(root, "img.tar.gz")
	createSyntheticDockerArchive(t, tarGzPath, "linux", "arm64", "demo/app:1.0.0", true)
	meta, err := inspectDockerArchive(tarGzPath)
	if err != nil || meta.OS != "linux" || meta.Architecture != "arm64" || len(meta.RepoTags) != 1 || meta.RepoTags[0] != "demo/app:1.0.0" {
		t.Fatalf("unexpected archive metadata: %+v err=%v", meta, err)
	}
	badArchive := filepath.Join(root, "bad.tar")
	_ = os.WriteFile(badArchive, []byte("not a tar archive"), 0644)
	if _, err := inspectDockerArchive(badArchive); !errors.As(err, &fault) || fault.Code != "IMAGE_ARCHIVE_INVALID" {
		t.Fatalf("expected IMAGE_ARCHIVE_INVALID, got %v", err)
	}
}

type fakeHostStore struct {
	hosts    map[string]state.Host
	settings state.Settings
	proxyURL *url.URL
	proxySet bool
	proxyErr error
}

func (f *fakeHostStore) Host(_ context.Context, id string) (state.Host, error) {
	h, ok := f.hosts[id]
	if !ok {
		return state.Host{}, rpc.Error("HOST_NOT_FOUND", "host not found")
	}
	return h, nil
}
func (f *fakeHostStore) Settings(context.Context) (state.Settings, error) {
	s := f.settings
	if s.MaxConcurrentHosts == 0 {
		s.MaxConcurrentHosts = 2
	}
	return s, nil
}
func (f *fakeHostStore) ResolveProxy(context.Context) (*url.URL, bool, error) {
	if f.proxyErr != nil {
		return nil, f.proxySet, f.proxyErr
	}
	if !f.proxySet || f.proxyURL == nil {
		return nil, false, nil
	}
	return cloneURL(f.proxyURL), true, nil
}

type fakeLocalEngine struct {
	status          EngineStatus
	block           chan struct{}
	t               *testing.T
	lastRuntimeOpts buildRuntimeOpts
	onBuild         func(ctx context.Context, spec BuildSpec, runtimeOpts buildRuntimeOpts, logFn func(string), progressFn func(string, float64, string)) error
}

func (e *fakeLocalEngine) Probe(context.Context) EngineStatus { return e.status }

func (e *fakeLocalEngine) BuildAndExport(ctx context.Context, spec BuildSpec, _ string, outputPath string, runtimeOpts buildRuntimeOpts, logFn func(string), progressFn func(string, float64, string)) (localBuildResult, error) {
	e.lastRuntimeOpts = runtimeOpts
	progressFn("building", 40, "模拟构建中")
	logFn("step 1: building " + imageRefOf(spec) + " token=mysecret123")
	if e.onBuild != nil {
		if err := e.onBuild(ctx, spec, runtimeOpts, logFn, progressFn); err != nil {
			return localBuildResult{}, err
		}
	}
	if e.block != nil {
		select {
		case <-e.block:
		case <-ctx.Done():
			return localBuildResult{}, ctx.Err()
		}
	}
	raw := filepath.Join(e.t.TempDir(), "raw.tar")
	createSyntheticDockerArchive(e.t, raw, "linux", spec.TargetArch, imageRefOf(spec), false)
	written, digest, err := finalizeExportArchive(ctx, raw, outputPath, spec.ArchiveFormat)
	if err != nil {
		return localBuildResult{}, err
	}
	return localBuildResult{OutputBytes: written, OutputSha256: digest, ImageID: "sha256:deadbeef"}, nil
}

func openTestService(t *testing.T, hosts map[string]state.Host, local localEngine) (*Service, *sql.DB, *[]rpc.Event, *sync.Mutex) {
	t.Helper()
	dir := t.TempDir()
	st, err := state.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })
	var mu sync.Mutex
	var events []rpc.Event
	emit := func(ev rpc.Event) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	}
	svc, err := newService(st.DB, &fakeHostStore{hosts: hosts}, func(context.Context, state.Host) (*ssh.Client, error) {
		return nil, errors.New("not dialed in fake test")
	}, dir, emit)
	if err != nil {
		t.Fatal(err)
	}
	if local != nil {
		svc.local = local
	}
	t.Cleanup(func() { svc.Close() })
	return svc, st.DB, &events, &mu
}

func callRPC[T any](t *testing.T, svc *Service, method string, params any) T {
	t.Helper()
	raw, _ := json.Marshal(params)
	res, err := svc.Handle(context.Background(), method, raw)
	if err != nil {
		t.Fatalf("%s failed: %v", method, err)
	}
	buf, _ := json.Marshal(res)
	var out T
	if err := json.Unmarshal(buf, &out); err != nil {
		t.Fatalf("%s decode: %v", method, err)
	}
	return out
}

func waitTaskDone(t *testing.T, svc *Service, taskID string) Task {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		detail := callRPC[taskDetail](t, svc, "image.task.get", map[string]any{"taskId": taskID})
		if !isActiveState(detail.Task.State) {
			return detail.Task
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("task %s timed out", taskID)
	return Task{}
}

func TestServiceBuildDeployCancelRecoveryAndProfiles(t *testing.T) {
	hosts := map[string]state.Host{
		"h-arm": {ID: "h-arm", Name: "arm-srv", Address: "10.0.0.10", Port: 22, Username: "ops", OS: "ubuntu", OSVersion: "24.04", Arch: "arm64", Fingerprint: "SHA256:arm", CredentialReady: true},
		"h-x64": {ID: "h-x64", Name: "x64-srv", Address: "10.0.0.11", Port: 22, Username: "ops", OS: "ubuntu", OSVersion: "24.04", Arch: "amd64", Fingerprint: "SHA256:x64", CredentialReady: true},
	}
	fakeLocal := &fakeLocalEngine{
		t: t,
		status: EngineStatus{
			Available: true, Mode: "local", DaemonOS: "linux", DaemonArch: "amd64",
			BuildxAvailable: true, SupportedPlatforms: []string{"linux/amd64", "linux/arm64"},
		},
	}
	svc, db, _, _ := openTestService(t, hosts, fakeLocal)

	// 1. Profile CRUD & duplicate name rejection.
	spec := BuildSpec{
		ProjectKind: "java-jar", ImageName: "demo/orders", ImageTag: "1.0.0",
		TargetArch: "arm64", EngineMode: "local", ArchiveFormat: "tar.gz", Port: 8080,
		Env: []EnvEntry{{Key: "API_SECRET", Value: "plain-secret"}},
	}
	saved := callRPC[BuildProfile](t, svc, "image.profile.save", BuildProfile{
		Name: "订单服务镜像", Description: "ARM64 生产包", LastSourceName: "orders.jar", Spec: spec,
	})
	if saved.ID == "" || saved.Spec.Env[0].Value != "" {
		t.Fatalf("expected sanitized secret and generated profile ID: %+v", saved)
	}
	dupRaw, _ := json.Marshal(BuildProfile{Name: "订单服务镜像", Spec: spec})
	if _, err := svc.Handle(context.Background(), "image.profile.save", dupRaw); err == nil {
		t.Fatal("expected duplicate profile conflict")
	}
	profiles := callRPC[[]BuildProfile](t, svc, "image.profile.list", struct{}{})
	if len(profiles) != 1 {
		t.Fatalf("expected 1 profile, got %d", len(profiles))
	}

	// 2. Build task end-to-end + idempotent requestKey + log redaction.
	work := t.TempDir()
	jar := filepath.Join(work, "orders.jar")
	createSyntheticZip(t, jar, map[string]string{"META-INF/MANIFEST.MF": "Main-Class: Demo\n"})
	outArchive := filepath.Join(work, "orders-1.0.0-arm64.tar.gz")

	buildRes := callRPC[map[string]string](t, svc, "image.build", map[string]any{
		"requestKey": "req-build-1", "spec": spec, "sourceToken": jar, "outputToken": outArchive, "confirmed": true,
	})
	buildRes2 := callRPC[map[string]string](t, svc, "image.build", map[string]any{
		"requestKey": "req-build-1", "spec": spec, "sourceToken": jar, "outputToken": outArchive, "confirmed": true,
	})
	if buildRes["taskId"] != buildRes2["taskId"] {
		t.Fatalf("expected idempotent taskId")
	}
	doneTask := waitTaskDone(t, svc, buildRes["taskId"])
	if doneTask.State != succeeded || doneTask.OutputSha256 == "" || doneTask.OutputBytes == 0 {
		t.Fatalf("unexpected build task state: %+v", doneTask)
	}
	detail := callRPC[taskDetail](t, svc, "image.task.get", map[string]any{"taskId": doneTask.ID})
	for _, logEntry := range detail.Logs {
		if strings.Contains(logEntry.Text, "mysecret123") {
			t.Fatalf("secret leaked in task logs: %s", logEntry.Text)
		}
	}

	// 3. Deploy arm64 archive to amd64 host MUST be rejected with ARCH_MISMATCH.
	badDeployRaw, _ := json.Marshal(map[string]any{
		"requestKey": "req-deploy-bad", "hostId": "h-x64", "taskId": doneTask.ID, "confirmed": true,
	})
	_, err := svc.Handle(context.Background(), "image.deploy", badDeployRaw)
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "ARCH_MISMATCH" {
		t.Fatalf("expected ARCH_MISMATCH, got %v", err)
	}

	// 4. Deploy arm64 archive to arm64 host succeeds with fake remote deploy hook.
	svc.runRemoteDeploy = func(_ context.Context, _ string, host state.Host, archivePath, expectedSha string, logFn func(string), progressFn func(string, float64, string)) (deployResult, error) {
		progressFn("loading", 80, "模拟远端 docker load")
		logFn("Loaded image: demo/orders:1.0.0")
		return deployResult{ImageRef: "demo/orders:1.0.0", ImageID: "sha256:deadbeef", OutputBytes: doneTask.OutputBytes, OutputSha256: expectedSha}, nil
	}
	deployRes := callRPC[map[string]string](t, svc, "image.deploy", map[string]any{
		"requestKey": "req-deploy-ok", "hostId": "h-arm", "taskId": doneTask.ID, "confirmed": true,
	})
	deployDone := waitTaskDone(t, svc, deployRes["taskId"])
	if deployDone.State != succeeded || deployDone.ImageRef != "demo/orders:1.0.0" {
		t.Fatalf("unexpected deploy state: %+v", deployDone)
	}

	// 5. Cancellation of running build.
	fakeLocal.block = make(chan struct{})
	cancelOut := filepath.Join(work, "cancel.tar.gz")
	cancelRes := callRPC[map[string]string](t, svc, "image.build", map[string]any{
		"requestKey": "req-cancel-1", "spec": spec, "sourceToken": jar, "outputToken": cancelOut, "confirmed": true,
	})
	time.Sleep(80 * time.Millisecond)
	_ = callRPC[map[string]bool](t, svc, "image.task.cancel", map[string]any{"taskId": cancelRes["taskId"]})
	cancelledTask := waitTaskDone(t, svc, cancelRes["taskId"])
	if cancelledTask.State != cancelled {
		t.Fatalf("expected cancelled state, got %s", cancelledTask.State)
	}

	// 6. Startup recovery marks lingering running task as interrupted.
	_, err = db.Exec(`INSERT INTO image_tasks (id, request_hash, kind, state, stage, percent, message, created_at, updated_at, seq) VALUES ('t-stale','stale-hash','build','running','building',50,'in flight','2026-01-01T00:00:00Z','2026-01-01T00:00:00Z',3)`)
	if err != nil {
		t.Fatal(err)
	}
	if err := initStorage(db); err != nil {
		t.Fatal(err)
	}
	var recoveredState string
	if err := db.QueryRow(`SELECT state FROM image_tasks WHERE id = 't-stale'`).Scan(&recoveredState); err != nil {
		t.Fatal(err)
	}
	if recoveredState != interrupted {
		t.Fatalf("expected interrupted after initStorage recovery, got %s", recoveredState)
	}

	// 7. Delete profile & clear logs.
	_ = callRPC[map[string]bool](t, svc, "image.task.clearLogs", map[string]any{"taskId": doneTask.ID})
	cleared := callRPC[taskDetail](t, svc, "image.task.get", map[string]any{"taskId": doneTask.ID})
	if len(cleared.Logs) != 0 {
		t.Fatalf("expected cleared logs")
	}
	_ = callRPC[map[string]bool](t, svc, "image.profile.delete", map[string]any{"id": saved.ID})
	if len(callRPC[[]BuildProfile](t, svc, "image.profile.list", struct{}{})) != 0 {
		t.Fatalf("expected empty profiles after delete")
	}
}

func TestParseBuildxPlatforms(t *testing.T) {
	sample := `Name: default
Driver: docker
Platforms: linux/amd64, linux/arm64/v8, linux/386, linux/arm64*`
	got := parseBuildxPlatforms(sample)
	if !bytes.Equal([]byte(strings.Join(got, ",")), []byte("linux/amd64,linux/arm64")) {
		t.Fatalf("unexpected platforms: %v", got)
	}
}

func TestLocalDockerScratchBuildAndLoad(t *testing.T) {
	work := t.TempDir()
	eng := &cliLocalEngine{workRoot: work}
	status := eng.Probe(context.Background())
	if !status.Available || status.DaemonOS != "linux" || (status.DaemonArch != "amd64" && status.DaemonArch != "arm64") {
		t.Skipf("local Linux Docker daemon unavailable: %s", status.Message)
	}

	// Build a minimal static ELF matching daemon architecture into FROM scratch (zero network pulls).
	machine := uint16(62)
	if status.DaemonArch == "arm64" {
		machine = 183
	}
	binPath := filepath.Join(work, "hello-svc")
	createSyntheticELF(t, binPath, machine)

	spec := BuildSpec{
		ProjectKind:   "go-binary",
		ImageName:     "relaydock-test/scratch-bin",
		ImageTag:      "0.0.1",
		TargetArch:    status.DaemonArch,
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
		BaseImage:     "scratch",
		Port:          8080,
	}
	preview, err := RenderPreview(spec, binPath)
	if err != nil {
		t.Fatalf("RenderPreview: %v", err)
	}
	ctxTar := filepath.Join(work, "ctx.tar.gz")
	if _, _, _, err := packBuildContext(context.Background(), binPath, spec, preview, ctxTar); err != nil {
		t.Fatalf("packBuildContext: %v", err)
	}
	outFile := filepath.Join(work, "scratch-bin-0.0.1.tar.gz")
	res, err := eng.BuildAndExport(context.Background(), spec, ctxTar, outFile, buildRuntimeOpts{}, func(string) {}, func(string, float64, string) {})
	if err != nil {
		t.Fatalf("BuildAndExport: %v", err)
	}
	if res.OutputBytes <= 0 || len(res.OutputSha256) != 64 || res.ImageID == "" {
		t.Fatalf("unexpected build result: %+v", res)
	}
	meta, err := inspectDockerArchive(outFile)
	if err != nil {
		t.Fatalf("inspectDockerArchive(output): %v", err)
	}
	if meta.OS != "linux" || meta.Architecture != status.DaemonArch {
		t.Fatalf("expected linux/%s, got %s/%s", status.DaemonArch, meta.OS, meta.Architecture)
	}
}

func TestMultiPortMappingsAndValidation(t *testing.T) {
	base := BuildSpec{
		ProjectKind:   "java-jar",
		ImageName:     "corp/gateway",
		ImageTag:      "1.2.0",
		TargetArch:    "amd64",
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
	}

	// 1. Multi-port with host/container remapping, TCP+UDP mix, hostPort fallback,
	//    uppercase protocol normalization, and EXPOSE deduplication.
	multi := base
	multi.Ports = []PortMapping{
		{HostPort: 18080, ContainerPort: 8080, Protocol: "tcp"},
		{HostPort: 28080, ContainerPort: 8080, Protocol: "TCP"}, // duplicate container port, distinct host port
		{ContainerPort: 9090}, // hostPort omitted -> 9090, protocol omitted -> tcp
		{HostPort: 15353, ContainerPort: 5353, Protocol: "UDP"}, // normalized to udp
		{HostPort: 15353, ContainerPort: 5353, Protocol: "tcp"}, // same hostPort as udp, distinct protocol
	}
	specCopy := multi
	if err := validateSpec(&specCopy); err != nil {
		t.Fatalf("validateSpec multi-port failed: %v", err)
	}
	if specCopy.Port != 8080 {
		t.Fatalf("expected spec.Port synced to first containerPort 8080, got %d", specCopy.Port)
	}
	if specCopy.Ports[1].Protocol != "tcp" || specCopy.Ports[2].Protocol != "tcp" || specCopy.Ports[3].Protocol != "udp" {
		t.Fatalf("expected lowercase normalized protocols, got %+v", specCopy.Ports)
	}

	prev, err := RenderPreview(multi, "")
	if err != nil {
		t.Fatalf("RenderPreview multi-port failed: %v", err)
	}
	if !strings.Contains(prev.Dockerfile, "EXPOSE 8080 9090 5353/udp 5353\n") {
		t.Fatalf("unexpected Dockerfile EXPOSE:\n%s", prev.Dockerfile)
	}
	wantRunFlags := "-p 18080:8080 -p 28080:8080 -p 9090:9090 -p 15353:5353/udp -p 15353:5353"
	if !strings.Contains(prev.DockerRun, wantRunFlags) {
		t.Fatalf("unexpected DockerRun: %s", prev.DockerRun)
	}
	if prev.CustomAppDraft.StartCommand != prev.DockerRun {
		t.Fatalf("CustomAppDraft.StartCommand did not inherit DockerRun: %s", prev.CustomAppDraft.StartCommand)
	}
	wantComposePorts := "    ports:\n      - \"18080:8080\"\n      - \"28080:8080\"\n      - \"9090:9090\"\n      - \"15353:5353/udp\"\n      - \"15353:5353\"\n"
	if !strings.Contains(prev.DockerCompose, wantComposePorts) {
		t.Fatalf("unexpected DockerCompose:\n%s", prev.DockerCompose)
	}

	// 2. Frontend multi-port nginx.conf: deduped TCP container ports only; UDP excluded.
	feSpec := base
	feSpec.ProjectKind = "frontend-source"
	feSpec.Ports = []PortMapping{
		{HostPort: 8080, ContainerPort: 80, Protocol: "tcp"},
		{HostPort: 8443, ContainerPort: 8080, Protocol: "tcp"},
		{HostPort: 18080, ContainerPort: 80, Protocol: "tcp"},
		{HostPort: 5353, ContainerPort: 5353, Protocol: "udp"},
	}
	fePrev, err := RenderPreview(feSpec, "")
	if err != nil {
		t.Fatalf("RenderPreview frontend multi-port failed: %v", err)
	}
	if !strings.Contains(fePrev.Dockerfile, "EXPOSE 80 8080 5353/udp\n") {
		t.Fatalf("unexpected frontend Dockerfile:\n%s", fePrev.Dockerfile)
	}
	if strings.Count(fePrev.NginxConf, "listen 80;") != 1 ||
		strings.Count(fePrev.NginxConf, "listen 8080;") != 1 ||
		strings.Contains(fePrev.NginxConf, "listen 5353;") {
		t.Fatalf("unexpected frontend nginx.conf:\n%s", fePrev.NginxConf)
	}

	// 3. Explicit empty ports ([]PortMapping{}): no EXPOSE, no -p, no compose ports:,
	//    and frontend nginx.conf still listens on 80.
	emptyBackend := base
	emptyBackend.Port = 8080 // stale legacy port should be cleared when Ports is explicitly empty
	emptyBackend.Ports = []PortMapping{}
	emptyBackendCopy := emptyBackend
	if err := validateSpec(&emptyBackendCopy); err != nil {
		t.Fatalf("validateSpec explicit empty ports failed: %v", err)
	}
	if emptyBackendCopy.Port != 0 || emptyBackendCopy.Ports == nil || len(emptyBackendCopy.Ports) != 0 {
		t.Fatalf("expected cleared Port and non-nil empty Ports, got port=%d ports=%#v", emptyBackendCopy.Port, emptyBackendCopy.Ports)
	}
	emptyPrev, err := RenderPreview(emptyBackend, "")
	if err != nil {
		t.Fatalf("RenderPreview explicit empty ports failed: %v", err)
	}
	if strings.Contains(emptyPrev.Dockerfile, "EXPOSE") {
		t.Fatalf("expected no EXPOSE for explicit empty ports:\n%s", emptyPrev.Dockerfile)
	}
	if strings.Contains(emptyPrev.DockerRun, " -p ") || strings.Contains(emptyPrev.CustomAppDraft.StartCommand, " -p ") {
		t.Fatalf("expected no -p in docker run for explicit empty ports: %s", emptyPrev.DockerRun)
	}
	if strings.Contains(emptyPrev.DockerCompose, "ports:") {
		t.Fatalf("expected no ports: block in compose for explicit empty ports:\n%s", emptyPrev.DockerCompose)
	}

	emptyFe := base
	emptyFe.ProjectKind = "frontend-static"
	emptyFe.Ports = []PortMapping{}
	emptyFePrev, err := RenderPreview(emptyFe, "")
	if err != nil {
		t.Fatalf("RenderPreview empty frontend ports failed: %v", err)
	}
	if strings.Contains(emptyFePrev.Dockerfile, "EXPOSE") || strings.Contains(emptyFePrev.DockerCompose, "ports:") {
		t.Fatalf("expected no EXPOSE or compose ports for empty frontend ports")
	}
	if !strings.Contains(emptyFePrev.NginxConf, "listen 80;") {
		t.Fatalf("expected default listen 80 in nginx.conf when no TCP ports:\n%s", emptyFePrev.NginxConf)
	}

	udpOnlyFe := base
	udpOnlyFe.ProjectKind = "frontend-static"
	udpOnlyFe.Ports = []PortMapping{{HostPort: 5353, ContainerPort: 5353, Protocol: "udp"}}
	udpOnlyFePrev, err := RenderPreview(udpOnlyFe, "")
	if err != nil {
		t.Fatalf("RenderPreview udp-only frontend failed: %v", err)
	}
	if !strings.Contains(udpOnlyFePrev.NginxConf, "listen 80;") || strings.Contains(udpOnlyFePrev.NginxConf, "listen 5353;") {
		t.Fatalf("expected fallback listen 80 for udp-only frontend:\n%s", udpOnlyFePrev.NginxConf)
	}

	// 4. Legacy single-port compatibility (Ports == nil) and project-kind defaults.
	legacy := base
	legacy.Port = 9001
	legacyPrev, err := RenderPreview(legacy, "")
	if err != nil {
		t.Fatalf("RenderPreview legacy port failed: %v", err)
	}
	if !strings.Contains(legacyPrev.Dockerfile, "EXPOSE 9001\n") ||
		!strings.Contains(legacyPrev.DockerRun, "-p 9001:9001") ||
		!strings.Contains(legacyPrev.DockerCompose, "\"9001:9001\"") {
		t.Fatalf("unexpected legacy port preview: df=%s run=%s compose=%s", legacyPrev.Dockerfile, legacyPrev.DockerRun, legacyPrev.DockerCompose)
	}

	for kind, wantPort := range map[string]string{
		"frontend-static": "80",
		"node-backend":    "3000",
		"python-backend":  "8000",
		"go-binary":       "8080",
	} {
		sp := base
		sp.ProjectKind = kind
		p, err := RenderPreview(sp, "")
		if err != nil {
			t.Fatalf("default port preview for %s: %v", kind, err)
		}
		if !strings.Contains(p.Dockerfile, "EXPOSE "+wantPort+"\n") || !strings.Contains(p.DockerRun, "-p "+wantPort+":"+wantPort) {
			t.Fatalf("kind %s expected default port %s, got df=%s run=%s", kind, wantPort, p.Dockerfile, p.DockerRun)
		}
	}

	// 5. Validation rejection cases: host conflict, invalid port/protocol, >32 ports.
	tooMany := make([]PortMapping, maxPortMappings+1)
	for i := range tooMany {
		tooMany[i] = PortMapping{HostPort: 10000 + i, ContainerPort: 10000 + i, Protocol: "tcp"}
	}
	exactMax := make([]PortMapping, maxPortMappings)
	for i := range exactMax {
		exactMax[i] = PortMapping{HostPort: 10000 + i, ContainerPort: 10000 + i, Protocol: "tcp"}
	}
	okMax := base
	okMax.Ports = exactMax
	if _, err := RenderPreview(okMax, ""); err != nil {
		t.Fatalf("expected exactly %d port mappings to succeed, got %v", maxPortMappings, err)
	}

	badPortCases := [][]PortMapping{
		{{HostPort: 8080, ContainerPort: 8080, Protocol: "tcp"}, {HostPort: 8080, ContainerPort: 9090, Protocol: "tcp"}},
		{{ContainerPort: 8080}, {HostPort: 8080, ContainerPort: 9090, Protocol: "TCP"}}, // implicit hostPort conflict
		{{HostPort: 8080, ContainerPort: 0, Protocol: "tcp"}},
		{{HostPort: 8080, ContainerPort: 65536, Protocol: "tcp"}},
		{{HostPort: -1, ContainerPort: 8080, Protocol: "tcp"}},
		{{HostPort: 70000, ContainerPort: 8080, Protocol: "tcp"}},
		{{HostPort: 8080, ContainerPort: 8080, Protocol: "sctp"}},
		tooMany,
	}
	for i, ports := range badPortCases {
		bad := base
		bad.Ports = ports
		if _, err := RenderPreview(bad, ""); err == nil {
			t.Fatalf("badPortCases[%d]: expected validation error", i)
		}
	}
}

func TestMultiPortJSONAndProfilePersistence(t *testing.T) {
	base := BuildSpec{
		ProjectKind:   "go-binary",
		ImageName:     "demo/worker",
		ImageTag:      "1.0.0",
		TargetArch:    "amd64",
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
	}

	// 1. Nil Ports must be omitted in JSON (never "ports":null).
	legacy := base
	legacy.Port = 8080
	legacyBytes, err := json.Marshal(legacy)
	if err != nil {
		t.Fatalf("marshal legacy spec: %v", err)
	}
	if strings.Contains(string(legacyBytes), `"ports"`) {
		t.Fatalf("expected nil Ports to be omitted from JSON, got: %s", string(legacyBytes))
	}

	// 2. Explicit empty Ports must marshal as "ports":[] (not omitted, not null).
	empty := base
	empty.Ports = []PortMapping{}
	emptyBytes, err := json.Marshal(empty)
	if err != nil {
		t.Fatalf("marshal empty ports spec: %v", err)
	}
	if !strings.Contains(string(emptyBytes), `"ports":[]`) || strings.Contains(string(emptyBytes), `"ports":null`) {
		t.Fatalf("expected explicit empty Ports as \"ports\":[], got: %s", string(emptyBytes))
	}
	var decodedEmpty BuildSpec
	if err := json.Unmarshal(emptyBytes, &decodedEmpty); err != nil {
		t.Fatalf("unmarshal empty ports spec: %v", err)
	}
	if decodedEmpty.Ports == nil || len(decodedEmpty.Ports) != 0 {
		t.Fatalf("expected non-nil empty Ports after JSON round-trip, got %#v", decodedEmpty.Ports)
	}

	// 3. Nil *BuildSpec inside Task must still be omitted.
	deployTaskBytes, err := json.Marshal(Task{ID: "t1", Kind: "deploy"})
	if err != nil {
		t.Fatalf("marshal deploy task: %v", err)
	}
	if strings.Contains(string(deployTaskBytes), `"spec"`) {
		t.Fatalf("expected nil Task.Spec to be omitted, got: %s", string(deployTaskBytes))
	}

	// 4. SQLite profile round-trip via Service for empty, legacy, and multi-port specs.
	svc, _, _, _ := openTestService(t, nil, nil)

	savedEmpty := callRPC[BuildProfile](t, svc, "image.profile.save", BuildProfile{
		Name: "无端口 Worker", Description: "explicit 0 ports", Spec: empty,
	})
	if savedEmpty.Spec.Ports == nil || len(savedEmpty.Spec.Ports) != 0 {
		t.Fatalf("expected empty Ports preserved on save response: %#v", savedEmpty.Spec.Ports)
	}
	savedLegacy := callRPC[BuildProfile](t, svc, "image.profile.save", BuildProfile{
		Name: "旧单端口方案", Description: "legacy port only", Spec: legacy,
	})
	if savedLegacy.Spec.Ports != nil || savedLegacy.Spec.Port != 8080 {
		t.Fatalf("expected legacy Port preserved without Ports: %+v", savedLegacy.Spec)
	}
	multi := base
	multi.Ports = []PortMapping{
		{HostPort: 18080, ContainerPort: 8080, Protocol: "tcp"},
		{HostPort: 19090, ContainerPort: 9090, Protocol: "udp"},
	}
	savedMulti := callRPC[BuildProfile](t, svc, "image.profile.save", BuildProfile{
		Name: "多端口方案", Description: "multi ports", Spec: multi,
	})
	if savedMulti.Spec.Port != 8080 || len(savedMulti.Spec.Ports) != 2 {
		t.Fatalf("expected multi-port profile saved with synced Port: %+v", savedMulti.Spec)
	}

	// Verify listed profiles preserve exact empty vs nil vs multi-port semantics.
	listed := callRPC[[]BuildProfile](t, svc, "image.profile.list", struct{}{})
	byID := make(map[string]BuildProfile, len(listed))
	for _, p := range listed {
		byID[p.ID] = p
	}
	reloadedEmpty := byID[savedEmpty.ID]
	if reloadedEmpty.Spec.Ports == nil || len(reloadedEmpty.Spec.Ports) != 0 {
		t.Fatalf("expected explicit empty Ports preserved after SQLite reload, got %#v", reloadedEmpty.Spec.Ports)
	}
	emptyPreview := callRPC[BuildPreview](t, svc, "image.preview", map[string]any{"spec": reloadedEmpty.Spec})
	if strings.Contains(emptyPreview.Dockerfile, "EXPOSE") || strings.Contains(emptyPreview.DockerRun, " -p ") || strings.Contains(emptyPreview.DockerCompose, "ports:") {
		t.Fatalf("reloaded 0-port profile unexpectedly emitted port config: df=%s run=%s compose=%s", emptyPreview.Dockerfile, emptyPreview.DockerRun, emptyPreview.DockerCompose)
	}
	reloadedMulti := byID[savedMulti.ID]
	multiPreview := callRPC[BuildPreview](t, svc, "image.preview", map[string]any{"spec": reloadedMulti.Spec})
	if !strings.Contains(multiPreview.Dockerfile, "EXPOSE 8080 9090/udp\n") ||
		!strings.Contains(multiPreview.DockerRun, "-p 18080:8080 -p 19090:9090/udp") ||
		!strings.Contains(multiPreview.DockerCompose, "\"19090:9090/udp\"") {
		t.Fatalf("reloaded multi-port profile preview mismatch: df=%s run=%s compose=%s", multiPreview.Dockerfile, multiPreview.DockerRun, multiPreview.DockerCompose)
	}
}

func TestProxyValidationWarningsAndSecretRedaction(t *testing.T) {
	dir := t.TempDir()
	st, err := state.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	hosts := map[string]state.Host{
		"h-x64": {ID: "h-x64", Name: "x64-srv", Address: "10.0.0.11", Port: 22, Username: "ops", OS: "ubuntu", OSVersion: "24.04", Arch: "amd64", Fingerprint: "SHA256:x64", CredentialReady: true},
	}
	fStore := &fakeHostStore{hosts: hosts}
	fakeLocal := &fakeLocalEngine{
		t: t,
		status: EngineStatus{
			Available: true, Mode: "local", DaemonOS: "linux", DaemonArch: "amd64",
			BuildxAvailable: true, SupportedPlatforms: []string{"linux/amd64", "linux/arm64"},
		},
	}
	var mu sync.Mutex
	var events []rpc.Event
	svc, err := newService(st.DB, fStore, func(context.Context, state.Host) (*ssh.Client, error) {
		return nil, errors.New("unused")
	}, dir, func(ev rpc.Event) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})
	if err != nil {
		t.Fatal(err)
	}
	svc.local = fakeLocal
	t.Cleanup(func() { svc.Close() })

	baseSpec := BuildSpec{
		ProjectKind:   "java-jar",
		ImageName:     "demo/proxy-test",
		ImageTag:      "1.0.0",
		TargetArch:    "amd64",
		EngineMode:    "local",
		ArchiveFormat: "tar.gz",
	}

	// 1. image.preview warnings for incomplete edit states, custom-dockerfile mirror, and remote+loopback.
	pSysEmpty := baseSpec
	pSysEmpty.Proxy = &ImageBuildProxy{Mode: "system"}
	prev := callRPC[BuildPreview](t, svc, "image.preview", map[string]any{"spec": pSysEmpty})
	if !strings.Contains(strings.Join(prev.Warnings, "\n"), "尚未配置全局代理") {
		t.Fatalf("expected unconfigured system proxy warning, got: %v", prev.Warnings)
	}

	pCustEmpty := baseSpec
	pCustEmpty.Proxy = &ImageBuildProxy{Mode: "custom"}
	prev = callRPC[BuildPreview](t, svc, "image.preview", map[string]any{"spec": pCustEmpty})
	if !strings.Contains(strings.Join(prev.Warnings, "\n"), "尚未填写 HTTP 或 HTTPS 代理地址") {
		t.Fatalf("expected empty custom proxy warning, got: %v", prev.Warnings)
	}

	pCustomDF := baseSpec
	pCustomDF.ProjectKind = "custom-dockerfile"
	pCustomDF.RegistryMirror = "docker.m.daocloud.io"
	prev = callRPC[BuildPreview](t, svc, "image.preview", map[string]any{"spec": pCustomDF})
	if !strings.Contains(strings.Join(prev.Warnings, "\n"), "不会改写原 Dockerfile") {
		t.Fatalf("expected custom-dockerfile mirror warning, got: %v", prev.Warnings)
	}

	pRemoteLoop := baseSpec
	pRemoteLoop.EngineMode = "remote"
	pRemoteLoop.RemoteHostID = "h-x64"
	pRemoteLoop.Proxy = &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://127.0.0.1:7890"}
	prev = callRPC[BuildPreview](t, svc, "image.preview", map[string]any{"spec": pRemoteLoop})
	if !strings.Contains(strings.Join(prev.Warnings, "\n"), "回环代理") {
		t.Fatalf("expected remote+loopback custom proxy warning, got: %v", prev.Warnings)
	}

	fStore.settings.ProxyURL = "http://localhost:7890"
	pRemoteSysLoop := baseSpec
	pRemoteSysLoop.EngineMode = "remote"
	pRemoteSysLoop.RemoteHostID = "h-x64"
	pRemoteSysLoop.Proxy = &ImageBuildProxy{Mode: "system"}
	prev = callRPC[BuildPreview](t, svc, "image.preview", map[string]any{"spec": pRemoteSysLoop})
	if !strings.Contains(strings.Join(prev.Warnings, "\n"), "回环") {
		t.Fatalf("expected remote+loopback system proxy warning, got: %v", prev.Warnings)
	}
	fStore.settings.ProxyURL = ""

	// 2. Unknown field rejection for proxyPassword in image.preview, image.profile.save, and spec.proxy.
	for _, tc := range []struct {
		method string
		body   map[string]any
	}{
		{"image.preview", map[string]any{"spec": baseSpec, "proxyPassword": "nope"}},
		{"image.profile.save", map[string]any{"name": "bad", "spec": baseSpec, "proxyPassword": "nope"}},
		{"image.build", map[string]any{
			"requestKey": "r-bad-nested", "sourceToken": "/tmp/a", "outputToken": "/tmp/b", "confirmed": true,
			"spec": map[string]any{
				"projectKind": "java-jar", "imageName": "demo/a", "imageTag": "1.0", "targetArch": "amd64",
				"engineMode": "local", "archiveFormat": "tar.gz",
				"proxy": map[string]any{"mode": "custom", "httpProxy": "http://u@p:8080", "proxyPassword": "nope"},
			},
		}},
	} {
		raw, _ := json.Marshal(tc.body)
		_, err := svc.Handle(context.Background(), tc.method, raw)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
			t.Fatalf("%s with misplaced proxyPassword: expected BAD_PARAMS, got %v", tc.method, err)
		}
	}

	// 3. Strict image.build validation: IMAGE_PROXY_INVALID, IMAGE_PROXY_UNAVAILABLE, IMAGE_MIRROR_INVALID.
	work := t.TempDir()
	jar := filepath.Join(work, "demo.jar")
	createSyntheticZip(t, jar, map[string]string{"META-INF/MANIFEST.MF": "Main-Class: Demo\n"})
	outArchive := filepath.Join(work, "out.tar.gz")

	expectBuildCode := func(reqKey string, spec BuildSpec, pw string, wantCode string) {
		t.Helper()
		raw, _ := json.Marshal(map[string]any{
			"requestKey": reqKey, "spec": spec, "sourceToken": jar, "outputToken": outArchive, "confirmed": true, "proxyPassword": pw,
		})
		_, err := svc.Handle(context.Background(), "image.build", raw)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != wantCode {
			t.Fatalf("req %s: expected %s, got %v", reqKey, wantCode, err)
		}
	}

	sCustNoURL := baseSpec
	sCustNoURL.Proxy = &ImageBuildProxy{Mode: "custom"}
	expectBuildCode("r-1", sCustNoURL, "", "IMAGE_PROXY_INVALID")

	sEmbeddedPw := baseSpec
	sEmbeddedPw.Proxy = &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://alice:secret@proxy.local:8080"}
	expectBuildCode("r-2", sEmbeddedPw, "", "IMAGE_PROXY_INVALID")

	sPwNoUser := baseSpec
	sPwNoUser.Proxy = &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://proxy.local:8080"}
	expectBuildCode("r-3", sPwNoUser, "one-time-pw", "IMAGE_PROXY_INVALID")

	sPwOnNone := baseSpec
	sPwOnNone.Proxy = &ImageBuildProxy{Mode: "none"}
	expectBuildCode("r-4", sPwOnNone, "one-time-pw", "IMAGE_PROXY_INVALID")

	sPwOnSystem := baseSpec
	sPwOnSystem.Proxy = &ImageBuildProxy{Mode: "system"}
	expectBuildCode("r-5", sPwOnSystem, "one-time-pw", "IMAGE_PROXY_INVALID")

	sBadNoProxy := baseSpec
	sBadNoProxy.Proxy = &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://proxy.local:8080", NoProxy: "localhost;whoami"}
	expectBuildCode("r-6", sBadNoProxy, "", "IMAGE_PROXY_INVALID")

	sCtrlNoProxy := baseSpec
	sCtrlNoProxy.Proxy = &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://proxy.local:8080", NoProxy: "\nlocalhost\t"}
	expectBuildCode("r-6b", sCtrlNoProxy, "", "IMAGE_PROXY_INVALID")

	sBracketIPv4 := baseSpec
	sBracketIPv4.Proxy = &ImageBuildProxy{Mode: "custom", HTTPProxy: "http://[127.0.0.1]:7890"}
	expectBuildCode("r-6c", sBracketIPv4, "", "IMAGE_PROXY_INVALID")

	sBadMirror := baseSpec
	sBadMirror.RegistryMirror = "http://mirror.local"
	expectBuildCode("r-7", sBadMirror, "", "IMAGE_MIRROR_INVALID")

	// System proxy unconfigured -> IMAGE_PROXY_UNAVAILABLE.
	expectBuildCode("r-8", pSysEmpty, "", "IMAGE_PROXY_UNAVAILABLE")

	// System proxy vault error -> IMAGE_PROXY_UNAVAILABLE.
	fStore.proxySet = true
	fStore.proxyErr = rpc.Error("IMAGE_PROXY_UNAVAILABLE", "vault locked")
	expectBuildCode("r-9", pSysEmpty, "", "IMAGE_PROXY_UNAVAILABLE")
	fStore.proxyErr = nil
	fStore.proxySet = false

	// 4. End-to-end custom proxy with one-time password across http/https/socks5/socks5h + complete secret redaction.
	secretPw := "My!P@ss/W0rd #2026+secret"
	for i, scheme := range []string{"http", "https", "socks5", "socks5h"} {
		sp := baseSpec
		sp.Proxy = &ImageBuildProxy{
			Mode:      "custom",
			HTTPProxy: scheme + "://alice@proxy.example.invalid:8080",
			NoProxy:   "localhost,.corp.local",
		}
		outFile := filepath.Join(work, "out-"+scheme+".tar.gz")
		fakeLocal.onBuild = func(_ context.Context, _ BuildSpec, ro buildRuntimeOpts, logFn func(string), _ func(string, float64, string)) error {
			if ro.Proxy == nil || !ro.Proxy.Active() || !ro.Proxy.HasPassword() {
				return errors.New("expected active authenticated runtime proxy")
			}
			// Simulate noisy tool output attempting to leak every encoding of proxyPassword.
			logFn("raw=" + secretPw)
			logFn("query=" + url.QueryEscape(secretPw))
			logFn("path=" + url.PathEscape(secretPw))
			logFn("userinfo=" + userinfoEscapePassword(secretPw))
			logFn("Proxy-Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte("alice:"+secretPw)))
			logFn("url=" + ro.Proxy.HTTPProxy.String())
			if i == 3 {
				// Also test error message redaction on failure.
				return rpc.Error("IMAGE_BASE_PULL_FAILED", "failed via "+ro.Proxy.HTTPProxy.String()+" pw="+secretPw+" q="+url.QueryEscape(secretPw))
			}
			return nil
		}
		res := callRPC[map[string]string](t, svc, "image.build", map[string]any{
			"requestKey": "r-ok-" + scheme, "spec": sp, "sourceToken": jar, "outputToken": outFile, "confirmed": true, "proxyPassword": secretPw,
		})
		done := waitTaskDone(t, svc, res["taskId"])
		if i < 3 && done.State != succeeded {
			t.Fatalf("scheme %s: expected succeeded, got %+v", scheme, done)
		}
		if i == 3 && done.State != failed {
			t.Fatalf("scheme %s: expected failed, got %+v", scheme, done)
		}
	}

	// 5. System proxy with vault-backed password works in memory and never leaks.
	sysSecret := "Vault!Sys/Secret#8899"
	sysURL, _ := url.Parse("https://sysop@sysproxy.example.invalid:8443")
	sysURL.User = url.UserPassword("sysop", sysSecret)
	fStore.proxyURL = sysURL
	fStore.proxySet = true
	fakeLocal.onBuild = func(_ context.Context, _ BuildSpec, ro buildRuntimeOpts, logFn func(string), _ func(string, float64, string)) error {
		if ro.Proxy == nil || ro.Proxy.Mode != "system" || !ro.Proxy.HasPassword() {
			return errors.New("expected authenticated system runtime proxy")
		}
		logFn("sys leak attempt: " + sysSecret + " " + url.QueryEscape(sysSecret))
		return nil
	}
	sysRes := callRPC[map[string]string](t, svc, "image.build", map[string]any{
		"requestKey": "r-sys-ok", "spec": pSysEmpty, "sourceToken": jar, "outputToken": filepath.Join(work, "out-sys.tar.gz"), "confirmed": true,
	})
	if done := waitTaskDone(t, svc, sysRes["taskId"]); done.State != succeeded {
		t.Fatalf("system proxy build failed: %+v", done)
	}

	// 6. Audit EVERY secret variant across: emitted RPC events, image.task.list/get, AND raw SQLite files!
	needles := []string{
		secretPw,
		url.QueryEscape(secretPw),
		url.PathEscape(secretPw),
		userinfoEscapePassword(secretPw),
		base64.StdEncoding.EncodeToString([]byte("alice:" + secretPw)),
		sysSecret,
		url.QueryEscape(sysSecret),
		url.PathEscape(sysSecret),
		userinfoEscapePassword(sysSecret),
		base64.StdEncoding.EncodeToString([]byte("sysop:" + sysSecret)),
	}

	mu.Lock()
	evJSON, _ := json.Marshal(events)
	mu.Unlock()
	for _, needle := range needles {
		if bytes.Contains(evJSON, []byte(needle)) {
			t.Fatalf("secret variant %q leaked into emitted RPC events", needle)
		}
	}

	tasks := callRPC[[]Task](t, svc, "image.task.list", map[string]any{"limit": 20})
	for _, tk := range tasks {
		detail := callRPC[taskDetail](t, svc, "image.task.get", map[string]any{"taskId": tk.ID})
		detailJSON, _ := json.Marshal(detail)
		for _, needle := range needles {
			if bytes.Contains(detailJSON, []byte(needle)) {
				t.Fatalf("secret variant %q leaked into task detail %s", needle, tk.ID)
			}
		}
	}

	// Scan raw SQLite DB, WAL, and SHM files directly on disk.
	dbEntries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatal(err)
	}
	for _, ent := range dbEntries {
		if ent.IsDir() || !strings.Contains(ent.Name(), ".db") {
			continue
		}
		rawBytes, readErr := os.ReadFile(filepath.Join(dir, ent.Name()))
		if readErr != nil {
			continue
		}
		for _, needle := range needles {
			if bytes.Contains(rawBytes, []byte(needle)) {
				t.Fatalf("secret variant %q leaked into SQLite file %s", needle, ent.Name())
			}
		}
	}
}

func makeSyntheticClassBytes(major uint16) []byte {
	b := make([]byte, 16)
	binary.BigEndian.PutUint32(b[0:4], 0xcafebabe)
	binary.BigEndian.PutUint16(b[6:8], major)
	return b
}

func createSyntheticZipBytes(t *testing.T, dest string, files map[string][]byte) {
	t.Helper()
	f, err := os.Create(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	zw := zip.NewWriter(f)
	for name, body := range files {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write(body); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
}

func createSyntheticELFWithInterp(t *testing.T, dest string, machine uint16, interp string) {
	t.Helper()
	const (
		ehdrSize = 64
		phdrSize = 56
		interpOff = ehdrSize + phdrSize
	)
	interpBytes := append([]byte(interp), 0)
	buf := make([]byte, interpOff+len(interpBytes))
	// ELF64 little-endian header
	copy(buf[0:4], []byte{0x7f, 'E', 'L', 'F'})
	buf[4] = 2 // ELFCLASS64
	buf[5] = 1 // ELFDATA2LSB
	buf[6] = 1 // EV_CURRENT
	binary.LittleEndian.PutUint16(buf[16:18], 3)       // ET_DYN
	binary.LittleEndian.PutUint16(buf[18:20], machine) // EM_X86_64 / EM_AARCH64
	binary.LittleEndian.PutUint32(buf[20:24], 1)       // EV_CURRENT
	binary.LittleEndian.PutUint64(buf[32:40], ehdrSize)
	binary.LittleEndian.PutUint16(buf[52:54], ehdrSize)
	binary.LittleEndian.PutUint16(buf[54:56], phdrSize)
	binary.LittleEndian.PutUint16(buf[56:58], 1) // e_phnum = 1
	// PT_INTERP program header
	binary.LittleEndian.PutUint32(buf[ehdrSize:ehdrSize+4], 3) // PT_INTERP
	binary.LittleEndian.PutUint64(buf[ehdrSize+8:ehdrSize+16], interpOff)
	binary.LittleEndian.PutUint64(buf[ehdrSize+32:ehdrSize+40], uint64(len(interpBytes)))
	binary.LittleEndian.PutUint64(buf[ehdrSize+40:ehdrSize+48], uint64(len(interpBytes)))
	copy(buf[interpOff:], interpBytes)
	if err := os.WriteFile(dest, buf, 0755); err != nil {
		t.Fatal(err)
	}
}

func TestEnhancedDetectionAndSingleFileTemplates(t *testing.T) {
	root := t.TempDir()

	// 1. JAR .class bytecode major version fallback (8/11/17/21) & multi-release skip.
	for _, tc := range []struct {
		name  string
		files map[string][]byte
		want  string
	}{
		{"j8.jar", map[string][]byte{"com/a/App.class": makeSyntheticClassBytes(52)}, "eclipse-temurin:8-jre"},
		{"j11.jar", map[string][]byte{"com/a/App.class": makeSyntheticClassBytes(55)}, "eclipse-temurin:11-jre"},
		{"j17.jar", map[string][]byte{
			"com/a/App.class":                 makeSyntheticClassBytes(61),
			"META-INF/versions/21/Feat.class": makeSyntheticClassBytes(65),
		}, "eclipse-temurin:17-jre"},
		{"j21.jar", map[string][]byte{"com/a/App.class": makeSyntheticClassBytes(65)}, "eclipse-temurin:21-jre"},
	} {
		p := filepath.Join(root, tc.name)
		createSyntheticZipBytes(t, p, tc.files)
		insp, err := InspectSource(p)
		if err != nil || insp.SuggestedSpec.BaseImage != tc.want || len(insp.RecommendedBaseImages) == 0 {
			t.Fatalf("case %s: unexpected inspection %+v err=%v", tc.name, insp, err)
		}
	}

	// 2. WAR Build-Jdk fallback & Jakarta WAR in Maven/Gradle.
	warPath := filepath.Join(root, "legacy.war")
	createSyntheticZip(t, warPath, map[string]string{
		"META-INF/MANIFEST.MF": "Manifest-Version: 1.0\r\nBuild-Jdk: 11.0.22\r\n",
		"WEB-INF/web.xml":      `<web-app xmlns="https://jakarta.ee/xml/ns/jakartaee"></web-app>`,
	})
	warInsp, err := InspectSource(warPath)
	if err != nil || !strings.Contains(warInsp.DetectedRuntime, "JDK 11") || !strings.Contains(warInsp.DetectedRuntime, "Tomcat 10.1") || len(warInsp.RecommendedBaseImages) == 0 {
		t.Fatalf("unexpected war inspection: %+v err=%v", warInsp, err)
	}

	mvnWarDir := filepath.Join(root, "mvn-jakarta-war")
	_ = os.MkdirAll(mvnWarDir, 0755)
	_ = os.WriteFile(filepath.Join(mvnWarDir, "pom.xml"), []byte(`<project><properties><java.version>17</java.version></properties><packaging>war</packaging><dependencies><dependency><groupId>jakarta.servlet</groupId></dependency></dependencies></project>`), 0644)
	mvnInsp, err := InspectSource(mvnWarDir)
	if err != nil || mvnInsp.SuggestedSpec.BaseImage != "tomcat:10.1-jre17-temurin" || len(mvnInsp.RecommendedBaseImages) == 0 {
		t.Fatalf("unexpected maven jakarta war inspection: %+v err=%v", mvnInsp, err)
	}

	gradleWarDir := filepath.Join(root, "gradle-jakarta-war")
	_ = os.MkdirAll(gradleWarDir, 0755)
	_ = os.WriteFile(filepath.Join(gradleWarDir, "build.gradle.kts"), []byte(`plugins { id("war") }
java { toolchain { languageVersion.set(JavaLanguageVersion.of(21)) } }
dependencies { compileOnly("jakarta.servlet:jakarta.servlet-api:6.0.0") }`), 0644)
	gradleInsp, err := InspectSource(gradleWarDir)
	if err != nil || gradleInsp.SuggestedSpec.BaseImage != "tomcat:10.1-jre21-temurin" {
		t.Fatalf("unexpected gradle jakarta war inspection: %+v err=%v", gradleInsp, err)
	}

	// 3. Single-file .js, .html, and .py (shebang) detection + templates + context packing.
	jsPath := filepath.Join(root, "server.js")
	_ = os.WriteFile(jsPath, []byte("console.log('hi');\n"), 0644)
	jsInsp, err := InspectSource(jsPath)
	if err != nil || jsInsp.DetectedKind != "node-backend" || jsInsp.SuggestedSpec.BaseImage != "node:20-alpine" ||
		jsInsp.SuggestedSpec.StartCommand != "node server.js" || jsInsp.SuggestedSpec.Port != 3000 || len(jsInsp.RecommendedBaseImages) == 0 {
		t.Fatalf("unexpected .js inspection: %+v err=%v", jsInsp, err)
	}
	jsPrev, err := RenderPreview(jsInsp.SuggestedSpec, jsPath)
	if err != nil {
		t.Fatalf("RenderPreview(.js): %v", err)
	}
	if strings.Contains(jsPrev.Dockerfile, "package*.json") || strings.Contains(jsPrev.Dockerfile, "npm ci") || !strings.Contains(jsPrev.Dockerfile, `COPY ["server.js","/app/"]`) {
		t.Fatalf("expected single-stage Dockerfile for single .js file, got:\n%s", jsPrev.Dockerfile)
	}

	htmlPath := filepath.Join(root, "landing.html")
	_ = os.WriteFile(htmlPath, []byte("<!doctype html><h1>hello</h1>\n"), 0644)
	htmlInsp, err := InspectSource(htmlPath)
	if err != nil || htmlInsp.DetectedKind != "frontend-static" || htmlInsp.SuggestedSpec.Port != 80 ||
		htmlInsp.SuggestedSpec.SpaFallback == nil || *htmlInsp.SuggestedSpec.SpaFallback || len(htmlInsp.RecommendedBaseImages) == 0 {
		t.Fatalf("unexpected .html inspection: %+v err=%v", htmlInsp, err)
	}
	htmlPrev, err := RenderPreview(htmlInsp.SuggestedSpec, htmlPath)
	if err != nil {
		t.Fatalf("RenderPreview(.html): %v", err)
	}
	if !strings.Contains(htmlPrev.Dockerfile, `COPY ["landing.html","/usr/share/nginx/html/index.html"]`) || htmlPrev.NginxConf == "" {
		t.Fatalf("unexpected .html preview: df=%s nginx=%s", htmlPrev.Dockerfile, htmlPrev.NginxConf)
	}
	htmlCtx := filepath.Join(root, "html-ctx.tar.gz")
	if _, _, _, err := packBuildContext(context.Background(), htmlPath, htmlInsp.SuggestedSpec, htmlPrev, htmlCtx); err != nil {
		t.Fatalf("packBuildContext(.html): %v", err)
	}
	f, err := os.Open(htmlCtx)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	tr := tar.NewReader(gz)
	var hasNginxConf bool
	for {
		hdr, rErr := tr.Next()
		if rErr != nil {
			break
		}
		if hdr.Name == ".relaydock.nginx.conf" {
			hasNginxConf = true
		}
	}
	if !hasNginxConf {
		t.Fatalf("expected .relaydock.nginx.conf packed into single-file frontend-static build context")
	}

	pyPath := filepath.Join(root, "worker.py")
	_ = os.WriteFile(pyPath, []byte("#!/usr/bin/env python3.11\nprint('ok')\n"), 0644)
	pyInsp, err := InspectSource(pyPath)
	if err != nil || pyInsp.SuggestedSpec.BaseImage != "python:3.11-slim" || !strings.Contains(pyInsp.DetectedRuntime, "3.11") {
		t.Fatalf("unexpected .py shebang inspection: %+v err=%v", pyInsp, err)
	}

	// 4. ELF PT_INTERP glibc vs musl vs static.
	glibcBin := filepath.Join(root, "app-glibc")
	createSyntheticELFWithInterp(t, glibcBin, 62, "/lib64/ld-linux-x86-64.so.2")
	glibcInsp, err := InspectSource(glibcBin)
	if err != nil || glibcInsp.SuggestedSpec.BaseImage != "debian:bookworm-slim" || !strings.Contains(glibcInsp.DetectedRuntime, "glibc") ||
		len(glibcInsp.Warnings) == 0 || len(glibcInsp.RecommendedBaseImages) == 0 || glibcInsp.RecommendedBaseImages[0].Repository != "debian" {
		t.Fatalf("unexpected glibc ELF inspection: %+v err=%v", glibcInsp, err)
	}

	muslBin := filepath.Join(root, "app-musl")
	createSyntheticELFWithInterp(t, muslBin, 183, "/lib/ld-musl-aarch64.so.1")
	muslInsp, err := InspectSource(muslBin)
	if err != nil || muslInsp.SuggestedSpec.BaseImage != "alpine:3.20" || !strings.Contains(muslInsp.DetectedRuntime, "musl") ||
		len(muslInsp.RecommendedBaseImages) == 0 || muslInsp.RecommendedBaseImages[0].Repository != "alpine" {
		t.Fatalf("unexpected musl ELF inspection: %+v err=%v", muslInsp, err)
	}

	// 5. Node engines.node / .nvmrc & Python pyproject.toml requires-python / .python-version.
	node22Dir := filepath.Join(root, "node22")
	_ = os.MkdirAll(node22Dir, 0755)
	_ = os.WriteFile(filepath.Join(node22Dir, "package.json"), []byte(`{"name":"n22","engines":{"node":">=22.0.0"},"dependencies":{"express":"^4.19.0"}}`), 0644)
	n22Insp, err := InspectSource(node22Dir)
	if err != nil || n22Insp.SuggestedSpec.BaseImage != "node:22-alpine" || n22Insp.SuggestedSpec.BuilderImage != "node:22-alpine" ||
		len(n22Insp.RecommendedBaseImages) == 0 || n22Insp.RecommendedBaseImages[0].SuggestedTags[0] != "22-alpine" {
		t.Fatalf("unexpected node22 inspection: %+v err=%v", n22Insp, err)
	}

	node18Dir := filepath.Join(root, "node18")
	_ = os.MkdirAll(node18Dir, 0755)
	_ = os.WriteFile(filepath.Join(node18Dir, "package.json"), []byte(`{"name":"n18","dependencies":{"fastify":"^4.0.0"}}`), 0644)
	_ = os.WriteFile(filepath.Join(node18Dir, ".nvmrc"), []byte("v18.20.4\n"), 0644)
	n18Insp, err := InspectSource(node18Dir)
	if err != nil || n18Insp.SuggestedSpec.BaseImage != "node:18-alpine" {
		t.Fatalf("unexpected node18 .nvmrc inspection: %+v err=%v", n18Insp, err)
	}

	pyProjDir := filepath.Join(root, "pyproj")
	_ = os.MkdirAll(pyProjDir, 0755)
	_ = os.WriteFile(filepath.Join(pyProjDir, "pyproject.toml"), []byte("[project]\nname = \"demo\"\nversion = \"3.9.0\"\nrequires-python = \">=3.11\"\n"), 0644)
	pyProjInsp, err := InspectSource(pyProjDir)
	if err != nil || pyProjInsp.SuggestedSpec.BaseImage != "python:3.11-slim" ||
		len(pyProjInsp.RecommendedBaseImages) == 0 || pyProjInsp.RecommendedBaseImages[0].SuggestedTags[0] != "3.11-slim" {
		t.Fatalf("unexpected pyproject requires-python inspection: %+v err=%v", pyProjInsp, err)
	}

	pyVerDir := filepath.Join(root, "pyver")
	_ = os.MkdirAll(pyVerDir, 0755)
	_ = os.WriteFile(filepath.Join(pyVerDir, "requirements.txt"), []byte("flask\n"), 0644)
	_ = os.WriteFile(filepath.Join(pyVerDir, ".python-version"), []byte("3.13.1\n"), 0644)
	pyVerInsp, err := InspectSource(pyVerDir)
	if err != nil || pyVerInsp.SuggestedSpec.BaseImage != "python:3.13-slim" {
		t.Fatalf("unexpected .python-version inspection: %+v err=%v", pyVerInsp, err)
	}
}

func TestRenderDockerfileCopyJSONForm(t *testing.T) {
	root := t.TempDir()

	touchFile := func(name string) string {
		p := filepath.Join(root, name)
		if err := os.WriteFile(p, []byte("synthetic"), 0644); err != nil {
			t.Fatal(err)
		}
		return p
	}
	jarHyphen := touchFile("orders-service-1.0.0.jar")
	jarSpecial := touchFile("my app [v2-1].jar")
	warHyphen := touchFile("portal-1.war")
	binHyphen := touchFile("worker-amd64")
	jsSingle := touchFile("app-server.js")
	pySingle := touchFile("run-api.py")
	htmlSingle := touchFile("landing-page.html")
	pyDir := filepath.Join(root, "py-svc")
	if err := os.MkdirAll(pyDir, 0755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(pyDir, "requirements.txt"), []byte("flask\n"), 0644); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name        string
		spec        BuildSpec
		sourcePath  string
		expectedSrc string
		expectedDst string
	}{
		{
			name: "java-jar hyphenated name",
			spec: BuildSpec{
				ProjectKind: "java-jar", ImageName: "orders", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", WorkDir: "/app",
			},
			sourcePath:  jarHyphen,
			expectedSrc: "orders-service-1.0.0.jar",
			expectedDst: "/app/app.jar",
		},
		{
			name: "java-jar spaces and brackets",
			spec: BuildSpec{
				ProjectKind: "java-jar", ImageName: "orders", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", WorkDir: "/app",
			},
			sourcePath:  jarSpecial,
			expectedSrc: "my app [v2-1].jar",
			expectedDst: "/app/app.jar",
		},
		{
			name: "java-war hyphenated name",
			spec: BuildSpec{
				ProjectKind: "java-war", ImageName: "portal", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", WarContextPath: "ROOT",
			},
			sourcePath:  warHyphen,
			expectedSrc: "portal-1.war",
			expectedDst: "/usr/local/tomcat/webapps/ROOT.war",
		},
		{
			name: "go-binary hyphenated name",
			spec: BuildSpec{
				ProjectKind: "go-binary", ImageName: "worker", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", WorkDir: "/app",
			},
			sourcePath:  binHyphen,
			expectedSrc: "worker-amd64",
			expectedDst: "/app/app",
		},
		{
			name: "node-backend single file",
			spec: BuildSpec{
				ProjectKind: "node-backend", ImageName: "node-svc", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", WorkDir: "/app",
				StartCommand: "node app-server.js",
			},
			sourcePath:  jsSingle,
			expectedSrc: "app-server.js",
			expectedDst: "/app/",
		},
		{
			name: "python-backend single file",
			spec: BuildSpec{
				ProjectKind: "python-backend", ImageName: "py-single", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", WorkDir: "/app",
				StartCommand: "python run-api.py",
			},
			sourcePath:  pySingle,
			expectedSrc: "run-api.py",
			expectedDst: "/app/",
		},
		{
			name: "python-backend directory requirements.txt",
			spec: BuildSpec{
				ProjectKind: "python-backend", ImageName: "py-svc", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz", WorkDir: "/app",
				PythonDepsFile: "requirements.txt", StartCommand: "python main.py",
			},
			sourcePath:  pyDir,
			expectedSrc: "requirements.txt",
			expectedDst: "./",
		},
		{
			name: "frontend-static single html file",
			spec: BuildSpec{
				ProjectKind: "frontend-static", ImageName: "landing", ImageTag: "1.0.0",
				TargetArch: "amd64", EngineMode: "local", ArchiveFormat: "tar.gz",
			},
			sourcePath:  htmlSingle,
			expectedSrc: "landing-page.html",
			expectedDst: "/usr/share/nginx/html/index.html",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			prev, err := RenderPreview(tc.spec, tc.sourcePath)
			if err != nil {
				t.Fatalf("RenderPreview failed: %v", err)
			}
			var found int
			for _, line := range strings.Split(prev.Dockerfile, "\n") {
				trimmed := strings.TrimSpace(line)
				if !strings.HasPrefix(trimmed, "COPY [") {
					continue
				}
				found++
				raw := strings.TrimPrefix(trimmed, "COPY ")
				var arr []string
				if err := json.Unmarshal([]byte(raw), &arr); err != nil {
					t.Fatalf("invalid COPY JSON array %q: %v", trimmed, err)
				}
				if len(arr) != 2 {
					t.Fatalf("expected 2-element COPY JSON array, got %q", trimmed)
				}
				matched, err := path.Match(arr[0], tc.expectedSrc)
				if err != nil || !matched {
					t.Fatalf("COPY pattern %q failed to match %q (matched=%v, err=%v)", arr[0], tc.expectedSrc, matched, err)
				}
				if arr[1] != tc.expectedDst {
					t.Fatalf("COPY destination = %q, want %q", arr[1], tc.expectedDst)
				}
			}
			if found == 0 {
				t.Fatalf("expected at least one JSON-form COPY line in Dockerfile:\n%s", prev.Dockerfile)
			}
		})
	}
}


