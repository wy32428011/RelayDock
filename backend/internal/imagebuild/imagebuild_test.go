package imagebuild

import (
	"archive/tar"
	"archive/zip"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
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
	if err != nil || insp.DetectedKind != "frontend-static" || insp.SuggestedSpec.Port != 80 {
		t.Fatalf("unexpected frontend static inspection: %+v err=%v", insp, err)
	}

	// 6. Node backend & Python backend & Java Maven & existing Dockerfile
	nodeDir := filepath.Join(root, "node-api")
	_ = os.MkdirAll(nodeDir, 0755)
	_ = os.WriteFile(filepath.Join(nodeDir, "package.json"), []byte(`{"name":"node-api","scripts":{"start":"node server.js"},"dependencies":{"express":"^4.19.0"}}`), 0644)
	insp, err = InspectSource(nodeDir)
	if err != nil || insp.DetectedKind != "node-backend" || insp.SuggestedSpec.Port != 3000 {
		t.Fatalf("unexpected node backend inspection: %+v err=%v", insp, err)
	}

	pyDir := filepath.Join(root, "py-api")
	_ = os.MkdirAll(pyDir, 0755)
	_ = os.WriteFile(filepath.Join(pyDir, "requirements.txt"), []byte("fastapi\nuvicorn\n"), 0644)
	_ = os.WriteFile(filepath.Join(pyDir, "main.py"), []byte("print('ok')\n"), 0644)
	insp, err = InspectSource(pyDir)
	if err != nil || insp.DetectedKind != "python-backend" || insp.SuggestedSpec.PythonDepsFile != "requirements.txt" {
		t.Fatalf("unexpected python inspection: %+v err=%v", insp, err)
	}

	mvnDir := filepath.Join(root, "mvn-app")
	_ = os.MkdirAll(mvnDir, 0755)
	_ = os.WriteFile(filepath.Join(mvnDir, "pom.xml"), []byte(`<project><properties><java.version>17</java.version></properties><packaging>war</packaging></project>`), 0644)
	insp, err = InspectSource(mvnDir)
	if err != nil || insp.DetectedKind != "java-source" || insp.SuggestedSpec.JavaPackaging != "war" {
		t.Fatalf("unexpected maven inspection: %+v err=%v", insp, err)
	}

	dfDir := filepath.Join(root, "custom-proj")
	_ = os.MkdirAll(dfDir, 0755)
	_ = os.WriteFile(filepath.Join(dfDir, "Dockerfile"), []byte("FROM alpine:3.20\nCMD [\"echo\",\"hi\"]\n"), 0644)
	_ = os.WriteFile(filepath.Join(dfDir, "go.mod"), []byte("module demo\ngo 1.24\n"), 0644)
	insp, err = InspectSource(dfDir)
	if err != nil || !insp.HasDockerfile || insp.DetectedKind != "custom-dockerfile" {
		t.Fatalf("expected custom-dockerfile priority when Dockerfile exists: %+v err=%v", insp, err)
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
	hosts map[string]state.Host
}

func (f *fakeHostStore) Host(_ context.Context, id string) (state.Host, error) {
	h, ok := f.hosts[id]
	if !ok {
		return state.Host{}, rpc.Error("HOST_NOT_FOUND", "host not found")
	}
	return h, nil
}
func (f *fakeHostStore) Settings(context.Context) (state.Settings, error) {
	return state.Settings{MaxConcurrentHosts: 2}, nil
}

type fakeLocalEngine struct {
	status EngineStatus
	block  chan struct{}
	t      *testing.T
}

func (e *fakeLocalEngine) Probe(context.Context) EngineStatus { return e.status }

func (e *fakeLocalEngine) BuildAndExport(ctx context.Context, spec BuildSpec, _ string, outputPath string, logFn func(string), progressFn func(string, float64, string)) (localBuildResult, error) {
	progressFn("building", 40, "模拟构建中")
	logFn("step 1: building " + imageRefOf(spec) + " token=mysecret123")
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
	res, err := eng.BuildAndExport(context.Background(), spec, ctxTar, outFile, func(string) {}, func(string, float64, string) {})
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

