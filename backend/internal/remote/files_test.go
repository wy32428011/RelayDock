package remote

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/pkg/sftp"

	"remoteinstaller.local/core/internal/state"
)

func fixtureSFTP(t *testing.T, s *Service) *sftp.Client {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	sshClient, err := s.Dial(ctx, "local-host")
	if err != nil {
		t.Fatal(err)
	}
	c, err := sftp.NewClient(sshClient)
	if err != nil {
		_ = sshClient.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sshClient.Close(); _ = c.Close() })
	return c
}

func putFixtureFile(t *testing.T, c *sftp.Client, name, content string) {
	t.Helper()
	w, err := c.Create(name)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(w, content); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
}

func fileRequest(path string) map[string]any {
	return map[string]any{"hostId": "local-host", "path": path}
}

func TestSFTPEditDetectsConcurrentAndExternalChanges(t *testing.T) {
	f := startSSH(t, false, false, nil)
	s := startService(t, f.savedStore(), nil)
	fixture := fixtureSFTP(t, s)
	initial := "标题: 测试\r\n# 原注释\r\n"
	putFixtureFile(t, fixture, "/配置.yml", initial)
	p := fileRequest("/配置.yml")
	snapshot := mustCall(t, s, "files.read", p).(textResult)
	if snapshot.Content != initial || snapshot.Digest != digestBytes([]byte(initial)) {
		t.Fatalf("did not preserve original bytes: %+v", snapshot)
	}
	putFixtureFile(t, fixture, "/配置.yml", "external edit\n")
	p["expectedDigest"], p["content"], p["confirmed"] = snapshot.Digest, "should not overwrite", true
	_, err := call(s, "files.write", p)
	wantCode(t, err, "FILE_CONFLICT")
	current := mustCall(t, s, "files.read", fileRequest("/配置.yml")).(textResult)
	if current.Content != "external edit\n" {
		t.Fatal("stale write overwrote original")
	}
	p["expectedDigest"] = current.Digest
	p["confirmed"] = false
	_, err = call(s, "files.write", p)
	wantCode(t, err, "CONFIRM_REQUIRED")
	errors := make(chan error, 2)
	for _, body := range []string{"edit A", "edit B"} {
		go func() {
			params := fileRequest("/配置.yml")
			params["content"], params["expectedDigest"], params["confirmed"] = body, current.Digest, true
			result, err := call(s, "files.write", params)
			if err == nil && result.(map[string]string)["digest"] != digestBytes([]byte(body)) {
				t.Error("write did not return new digest")
			}
			errors <- err
		}()
	}
	first, second := <-errors, <-errors
	if first != nil {
		first, second = second, first
	}
	if first != nil {
		t.Fatalf("neither concurrent edit succeeded: %v / %v", first, second)
	}
	wantCode(t, second, "FILE_CONFLICT")
	listed := mustCall(t, s, "files.list", fileRequest(".")).(directoryResult)
	if listed.Path != "/" || len(listed.Entries) != 1 || listed.Entries[0].Path != "/配置.yml" {
		t.Fatalf("unexpected listing or staging leftovers: %+v", listed)
	}
}

func TestSFTPWithoutAtomicReplacementLeavesOriginal(t *testing.T) {
	if err := sftp.SetSFTPExtensions(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		if err := sftp.SetSFTPExtensions("hardlink@openssh.com", posixRename, "statvfs@openssh.com"); err != nil {
			t.Fatal(err)
		}
	})
	f := startSSH(t, false, false, nil)
	s := startService(t, f.savedStore(), nil)
	fixture := fixtureSFTP(t, s)
	putFixtureFile(t, fixture, "/original.txt", "original\n")
	p := fileRequest("/original.txt")
	snapshot := mustCall(t, s, "files.read", p).(textResult)
	p["expectedDigest"], p["content"], p["confirmed"] = snapshot.Digest, "replacement\n", true
	_, err := call(s, "files.write", p)
	wantCode(t, err, "ATOMIC_REPLACE_UNAVAILABLE")
	current := mustCall(t, s, "files.read", fileRequest("/original.txt")).(textResult)
	if current != snapshot {
		t.Fatal("server without atomic replace lost the original file")
	}
}

func TestSFTPDirectoryUploadDownloadRenameAndSafeDelete(t *testing.T) {
	f := startSSH(t, false, false, nil)
	s := startService(t, f.savedStore(), nil)
	fixture := fixtureSFTP(t, s)
	mustCall(t, s, "files.mkdir", fileRequest("/work"))
	source := filepath.Join(t.TempDir(), "合成目录")
	if err := os.MkdirAll(filepath.Join(source, "sub"), 0o755); err != nil {
		t.Fatal(err)
	}
	data := bytes.Repeat([]byte{0, 1, 0xff, 0x1b}, 52*1024)
	if err := os.WriteFile(filepath.Join(source, "sub", "opaque.bin"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	upload := fileRequest("/work/project")
	upload["token"], upload["confirmed"] = source, true
	mustCall(t, s, "files.upload", upload)
	_, err := call(s, "files.upload", upload)
	wantCode(t, err, "FILE_EXISTS")
	upload["overwrite"] = true
	mustCall(t, s, "files.upload", upload)
	_, err = call(s, "files.read", fileRequest("/work/project/sub/opaque.bin"))
	wantCode(t, err, "FILE_TEXT_LIMIT")
	download := fileRequest("/work/project/sub/opaque.bin")
	target := filepath.Join(t.TempDir(), "下载.bin")
	download["token"] = target
	mustCall(t, s, "files.download", download)
	got, err := os.ReadFile(target)
	if err != nil || !bytes.Equal(data, got) {
		t.Fatal("download did not preserve binary bytes")
	}
	rename := fileRequest("/work/project/sub/opaque.bin")
	rename["confirmed"], rename["to"] = true, "/work/project/sub/renamed.bin"
	mustCall(t, s, "files.rename", rename)
	putFixtureFile(t, fixture, "/outside.txt", "do not delete\n")
	if err := fixture.Symlink("/", "/work/project/jump"); err != nil {
		t.Fatal(err)
	}
	listed := mustCall(t, s, "files.list", fileRequest("/work/project")).(directoryResult)
	if len(listed.Entries) != 2 || !listed.Entries[1].Link || listed.Entries[1].Directory {
		t.Fatalf("directory link not identified: %+v", listed)
	}
	_, err = call(s, "files.read", fileRequest("/work/project/jump/outside.txt"))
	wantCode(t, err, "FILE_LINK")
	_, err = call(s, "files.list", fileRequest("/work/project/jump"))
	wantCode(t, err, "FILE_LINK")
	_, err = call(s, "files.list", fileRequest("/work/../"))
	wantCode(t, err, "REMOTE_PATH")
	remove := fileRequest("/")
	remove["confirmed"], remove["recursive"] = true, true
	_, err = call(s, "files.delete", remove)
	wantCode(t, err, "PROTECTED_PATH")
	remove["path"] = "/work/project"
	mustCall(t, s, "files.delete", remove)
	if text := mustCall(t, s, "files.read", fileRequest("/outside.txt")).(textResult).Content; text != "do not delete\n" {
		t.Fatal("recursive deletion traversed a link")
	}
	_, err = call(s, "files.list", fileRequest("/work/project"))
	wantCode(t, err, "FILE_NOT_FOUND")
}

func TestWindowsPathVolumeAndAliasValidation(t *testing.T) {
	w := &remoteFS{windows: true, home: "/C:/Users/operator", nativeDrivePath: true}
	for input, want := range map[string]string{
		".": "/C:/Users/operator", "/": "/C:/", `d:\deploy\微服务`: "/D:/deploy/微服务", "C:": "/C:/",
		"/D:/": "/D:/", "./sub/file.txt": "/C:/Users/operator/sub/file.txt", "/server/log": "/C:/server/log",
	} {
		got, err := w.resolve(input)
		if err != nil || got != want {
			t.Fatalf("resolve %q = %q, %v; want %q", input, got, err, want)
		}
	}
	for _, input := range []string{`\\server\share`, `\\?\C:\Windows`, `C:relative`, `C:\..\Windows`, `C:\. \Windows`, `C:\LPT1.log`, `C:\file:stream`, `C:\a\b.`} {
		_, err := w.resolve(input)
		wantCode(t, err, "REMOTE_PATH")
	}
	if !w.protected("/D:/") || !w.protected("/C:/users") || w.protected("/C:/Users/operator/projects") || w.wire("/D:/") != "D:/" || w.parent("/D:/file") != "/D:/" {
		t.Fatal("incorrect Windows path/root rules")
	}
}

func TestExplicitCustomActionsUseStoredCommandsAndSafeOutput(t *testing.T) {
	f := startSSH(t, false, false, nil)
	store := f.savedStore()
	store.app = state.CustomApp{ID: "synthetic-app", Name: "Fixture", Kind: "SUPPORT", Enabled: true,
		StartCommand: "test-start", StopCommand: "test-stop", StatusCommand: "test-status", Directory: "/deploy/backend", FrontendDirectory: "/deploy/frontend"}
	s := startService(t, store, nil)
	p := map[string]any{"hostId": "local-host", "appId": "synthetic-app", "action": "restart", "confirmed": false}
	_, err := call(s, "custom.run", p)
	wantCode(t, err, "CONFIRM_REQUIRED")
	p["confirmed"], p["command"] = true, "not a saved command"
	_, err = call(s, "custom.run", p)
	wantCode(t, err, "BAD_PARAMS")
	delete(p, "command")
	if len(f.commands()) != 0 {
		t.Fatal("executed an unconfirmed or arbitrary command")
	}
	mustCall(t, s, "custom.run", p)
	if !slices.Equal(f.commands(), []string{"test-stop", "test-start"}) {
		t.Fatal("restart did not use stored commands in order")
	}
	p["action"] = "status"
	out := mustCall(t, s, "custom.run", p).(map[string]string)["output"]
	if strings.Contains(out, syntheticSecret) || !strings.Contains(out, "fixture output") {
		t.Fatalf("unexpected status output: %q", out)
	}
	source := filepath.Join(t.TempDir(), "front.js")
	if err := os.WriteFile(source, []byte("// synthetic frontend\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p["action"], p["token"] = "uploadFrontend", source
	mustCall(t, s, "custom.run", p)
	text := mustCall(t, s, "files.read", fileRequest("/deploy/frontend/front.js")).(textResult)
	if text.Content != "// synthetic frontend\n" {
		t.Fatal("frontend deployment did not use the stored target")
	}
	p["action"] = "uploadAndStart"
	mustCall(t, s, "custom.run", p)
	commands := f.commands()
	if commands[len(commands)-1] != "test-start" {
		t.Fatal("did not start once upload completed")
	}
	absoluteMissing := filepath.Join(t.TempDir(), "not-present")
	p["token"] = absoluteMissing
	_, err = call(s, "custom.run", p)
	wantCode(t, err, "LOCAL_SOURCE")
	if !slices.Equal(f.commands(), commands) {
		t.Fatal("started application after failed upload")
	}
	_, err = s.Handle(context.Background(), "exec", json.RawMessage(`{}`))
	wantCode(t, err, "UNKNOWN_METHOD")
}

func assertNoTempDownloads(t *testing.T, root string) {
	t.Helper()
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if strings.HasPrefix(d.Name(), ".remoteinstaller-") && strings.HasSuffix(d.Name(), ".download") {
			t.Fatalf("leftover temp download file: %s", p)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestSFTPFolderDownloadNestedEmptyOverwriteAndBinary(t *testing.T) {
	f := startSSH(t, false, false, nil)
	s := startService(t, f.savedStore(), nil)
	fixture := fixtureSFTP(t, s)

	// Single-file download regression + stats + overwrite existing regular file + reject existing dir.
	singleBin := bytes.Repeat([]byte{0x00, 0x7f, 0xff, 0x1b, 0x42}, 8*1024)
	if err := fixture.MkdirAll("/release/应用服务/bin"); err != nil {
		t.Fatal(err)
	}
	if err := fixture.MkdirAll("/release/应用服务/logs/archive"); err != nil {
		t.Fatal(err)
	}
	if err := fixture.MkdirAll("/release/空目录"); err != nil {
		t.Fatal(err)
	}
	ymlBody := "名称: 合成服务\r\nport: 8080\r\n"
	putFixtureFile(t, fixture, "/release/应用服务/配置.yml", ymlBody)
	putFixtureFile(t, fixture, "/release/应用服务/bin/payload.bin", string(singleBin))
	putFixtureFile(t, fixture, "/release/应用服务/empty.dat", "")

	singleTarget := filepath.Join(t.TempDir(), "payload.bin")
	singleReq := fileRequest("/release/应用服务/bin/payload.bin")
	singleReq["token"] = singleTarget
	singleRes := mustCall(t, s, "files.download", singleReq).(downloadResult)
	if !singleRes.OK || singleRes.Files != 1 || singleRes.Dirs != 0 || singleRes.Bytes != int64(len(singleBin)) {
		t.Fatalf("unexpected single-file download result: %+v", singleRes)
	}
	gotSingle, err := os.ReadFile(singleTarget)
	if err != nil || !bytes.Equal(gotSingle, singleBin) {
		t.Fatal("single-file download bytes mismatch")
	}
	// Overwrite existing regular file via single-file download still succeeds.
	mustCall(t, s, "files.download", singleReq)
	// Single-file download targeting an existing directory fails with LOCAL_DESTINATION.
	badSingleReq := fileRequest("/release/应用服务/配置.yml")
	badSingleReq["token"] = t.TempDir()
	_, err = call(s, "files.download", badSingleReq)
	wantCode(t, err, "LOCAL_DESTINATION")

	// Folder download with nested subdirs, empty subdir, 0-byte file, UTF-8 & binary content.
	destDir := t.TempDir()
	dirReq := fileRequest("/release/应用服务")
	dirReq["token"] = destDir
	dirRes := mustCall(t, s, "files.download", dirReq).(downloadResult)
	wantBytes := int64(len(ymlBody) + len(singleBin))
	if !dirRes.OK || dirRes.Files != 3 || dirRes.Dirs != 4 || dirRes.Bytes != wantBytes {
		t.Fatalf("unexpected folder download result: %+v (want files=3 dirs=4 bytes=%d)", dirRes, wantBytes)
	}
	gotYml, err := os.ReadFile(filepath.Join(destDir, "应用服务", "配置.yml"))
	if err != nil || string(gotYml) != ymlBody {
		t.Fatalf("downloaded UTF-8 file mismatch: %q, err=%v", string(gotYml), err)
	}
	gotBin, err := os.ReadFile(filepath.Join(destDir, "应用服务", "bin", "payload.bin"))
	if err != nil || !bytes.Equal(gotBin, singleBin) {
		t.Fatalf("downloaded binary file mismatch: err=%v", err)
	}
	gotEmpty, err := os.ReadFile(filepath.Join(destDir, "应用服务", "empty.dat"))
	if err != nil || len(gotEmpty) != 0 {
		t.Fatalf("downloaded empty file mismatch: len=%d err=%v", len(gotEmpty), err)
	}
	emptyDirInfo, err := os.Stat(filepath.Join(destDir, "应用服务", "logs", "archive"))
	if err != nil || !emptyDirInfo.IsDir() {
		t.Fatalf("nested empty directory missing: %v", err)
	}
	assertNoTempDownloads(t, destDir)

	// Standalone empty directory download -> Files: 0, Dirs: 1, Bytes: 0.
	emptyReq := fileRequest("/release/空目录")
	emptyReq["token"] = destDir
	emptyRes := mustCall(t, s, "files.download", emptyReq).(downloadResult)
	if !emptyRes.OK || emptyRes.Files != 0 || emptyRes.Dirs != 1 || emptyRes.Bytes != 0 {
		t.Fatalf("unexpected empty dir download result: %+v", emptyRes)
	}
	if st, err := os.Stat(filepath.Join(destDir, "空目录")); err != nil || !st.IsDir() {
		t.Fatalf("standalone empty dir not created: %v", err)
	}

	// overwrite=false must reject existing target folder without writing anything.
	updatedYml := "名称: 已更新\r\nport: 9090\r\n"
	putFixtureFile(t, fixture, "/release/应用服务/配置.yml", updatedYml)
	putFixtureFile(t, fixture, "/release/应用服务/extra.txt", "new file\n")
	dirReq["overwrite"] = false
	_, err = call(s, "files.download", dirReq)
	wantCode(t, err, "FILE_EXISTS")
	gotYmlAfterReject, err := os.ReadFile(filepath.Join(destDir, "应用服务", "配置.yml"))
	if err != nil || string(gotYmlAfterReject) != ymlBody {
		t.Fatal("overwrite=false modified existing local file")
	}
	if _, err := os.Stat(filepath.Join(destDir, "应用服务", "extra.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("overwrite=false created new local file")
	}

	// overwrite=true merges existing dirs, preserves unrelated local files, and replaces colliding files.
	localOnlyPath := filepath.Join(destDir, "应用服务", "local-only.txt")
	if err := os.WriteFile(localOnlyPath, []byte("keep me"), 0o600); err != nil {
		t.Fatal(err)
	}
	dirReq["overwrite"] = true
	overwriteRes := mustCall(t, s, "files.download", dirReq).(downloadResult)
	wantOverwriteBytes := int64(len(updatedYml) + len(singleBin) + len("new file\n"))
	if !overwriteRes.OK || overwriteRes.Files != 4 || overwriteRes.Dirs != 4 || overwriteRes.Bytes != wantOverwriteBytes {
		t.Fatalf("unexpected overwrite folder download result: %+v", overwriteRes)
	}
	gotUpdatedYml, err := os.ReadFile(filepath.Join(destDir, "应用服务", "配置.yml"))
	if err != nil || string(gotUpdatedYml) != updatedYml {
		t.Fatalf("overwrite=true did not update file: %q, err=%v", string(gotUpdatedYml), err)
	}
	gotExtra, err := os.ReadFile(filepath.Join(destDir, "应用服务", "extra.txt"))
	if err != nil || string(gotExtra) != "new file\n" {
		t.Fatalf("overwrite=true did not write new file: %q, err=%v", string(gotExtra), err)
	}
	gotLocalOnly, err := os.ReadFile(localOnlyPath)
	if err != nil || string(gotLocalOnly) != "keep me" {
		t.Fatalf("overwrite=true lost unrelated local file: %q, err=%v", string(gotLocalOnly), err)
	}
	assertNoTempDownloads(t, destDir)
}

func TestSFTPFolderDownloadSecuritySymlinksTypeMismatchesAndRoot(t *testing.T) {
	f := startSSH(t, false, false, nil)
	s := startService(t, f.savedStore(), nil)
	fixture := fixtureSFTP(t, s)

	if err := fixture.MkdirAll("/work/clean/sub"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/work/clean/a.txt", "alpha\n")
	putFixtureFile(t, fixture, "/work/clean/sub/b.txt", "beta\n")
	if err := fixture.MkdirAll("/work/has-link/sub"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/work/has-link/a.txt", "should-not-download\n")
	if err := fixture.Symlink("/work/clean/a.txt", "/work/has-link/sub/jump"); err != nil {
		t.Fatal(err)
	}
	if err := fixture.Symlink("/work/clean", "/work/link-root"); err != nil {
		t.Fatal(err)
	}

	// Remote root directory must be rejected with PROTECTED_PATH.
	destRoot := t.TempDir()
	rootReq := fileRequest("/")
	rootReq["token"] = destRoot
	_, err := call(s, "files.download", rootReq)
	wantCode(t, err, "PROTECTED_PATH")
	if items, _ := os.ReadDir(destRoot); len(items) != 0 {
		t.Fatal("root download created local entries")
	}

	// Remote symlink at root rejected with FILE_LINK.
	linkRootReq := fileRequest("/work/link-root")
	linkRootReq["token"] = destRoot
	_, err = call(s, "files.download", linkRootReq)
	wantCode(t, err, "FILE_LINK")

	// Remote folder containing a nested symlink fails fast with FILE_LINK and zero local writes.
	nestedLinkReq := fileRequest("/work/has-link")
	nestedLinkReq["token"] = destRoot
	_, err = call(s, "files.download", nestedLinkReq)
	wantCode(t, err, "FILE_LINK")
	if _, err := os.Stat(filepath.Join(destRoot, "has-link")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("folder with nested symlink wrote local target before failing")
	}

	// Local target must be an existing non-symlink directory.
	missingTarget := filepath.Join(t.TempDir(), "does-not-exist")
	req := fileRequest("/work/clean")
	req["token"] = missingTarget
	_, err = call(s, "files.download", req)
	wantCode(t, err, "LOCAL_DESTINATION")

	regularTarget := filepath.Join(t.TempDir(), "not-a-dir.txt")
	if err := os.WriteFile(regularTarget, []byte("file"), 0o600); err != nil {
		t.Fatal(err)
	}
	req["token"] = regularTarget
	_, err = call(s, "files.download", req)
	wantCode(t, err, "LOCAL_DESTINATION")

	realDir := t.TempDir()
	linkTarget := filepath.Join(t.TempDir(), "dir-link")
	if err := os.Symlink(realDir, linkTarget); err != nil {
		t.Fatal(err)
	}
	req["token"] = linkTarget
	_, err = call(s, "files.download", req)
	wantCode(t, err, "LOCAL_DESTINATION")

	// Existing local regular file with same name as remote folder fails with LOCAL_DESTINATION even when overwrite=true.
	topFileConflictDir := t.TempDir()
	topFile := filepath.Join(topFileConflictDir, "clean")
	if err := os.WriteFile(topFile, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, overwrite := range []bool{false, true} {
		req := fileRequest("/work/clean")
		req["token"], req["overwrite"] = topFileConflictDir, overwrite
		_, err = call(s, "files.download", req)
		wantCode(t, err, "LOCAL_DESTINATION")
	}
	if got, err := os.ReadFile(topFile); err != nil || string(got) != "keep" {
		t.Fatal("top-level file was overwritten by folder download")
	}

	// Existing local symlink with same name as remote folder fails with LOCAL_DESTINATION.
	topLinkConflictDir := t.TempDir()
	outsideDir := t.TempDir()
	if err := os.Symlink(outsideDir, filepath.Join(topLinkConflictDir, "clean")); err != nil {
		t.Fatal(err)
	}
	req = fileRequest("/work/clean")
	req["token"], req["overwrite"] = topLinkConflictDir, true
	_, err = call(s, "files.download", req)
	wantCode(t, err, "LOCAL_DESTINATION")
	if items, _ := os.ReadDir(outsideDir); len(items) != 0 {
		t.Fatal("folder download followed top-level local symlink")
	}

	// Nested local file where remote has directory -> LOCAL_DESTINATION, zero writes.
	nestedDirMismatch := t.TempDir()
	if err := os.MkdirAll(filepath.Join(nestedDirMismatch, "clean"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(nestedDirMismatch, "clean", "sub"), []byte("file-not-dir"), 0o600); err != nil {
		t.Fatal(err)
	}
	req = fileRequest("/work/clean")
	req["token"], req["overwrite"] = nestedDirMismatch, true
	_, err = call(s, "files.download", req)
	wantCode(t, err, "LOCAL_DESTINATION")
	if _, err := os.Stat(filepath.Join(nestedDirMismatch, "clean", "a.txt")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("nested dir mismatch wrote sibling file before failing")
	}

	// Nested local directory where remote has regular file -> LOCAL_DESTINATION, zero writes.
	nestedFileMismatch := t.TempDir()
	if err := os.MkdirAll(filepath.Join(nestedFileMismatch, "clean", "a.txt"), 0o755); err != nil {
		t.Fatal(err)
	}
	req = fileRequest("/work/clean")
	req["token"], req["overwrite"] = nestedFileMismatch, true
	_, err = call(s, "files.download", req)
	wantCode(t, err, "LOCAL_DESTINATION")
	if _, err := os.Stat(filepath.Join(nestedFileMismatch, "clean", "sub")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("nested file mismatch created sub directory before failing")
	}

	// Nested local symlink directory -> LOCAL_DESTINATION, zero writes.
	nestedLocalLink := t.TempDir()
	outsideSub := t.TempDir()
	if err := os.MkdirAll(filepath.Join(nestedLocalLink, "clean"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(outsideSub, filepath.Join(nestedLocalLink, "clean", "sub")); err != nil {
		t.Fatal(err)
	}
	req = fileRequest("/work/clean")
	req["token"], req["overwrite"] = nestedLocalLink, true
	_, err = call(s, "files.download", req)
	wantCode(t, err, "LOCAL_DESTINATION")
	if items, _ := os.ReadDir(outsideSub); len(items) != 0 {
		t.Fatal("folder download followed nested local symlink")
	}
}

func TestSFTPFolderDownloadLocalWindowsNamesCaseCollisionAndLimits(t *testing.T) {
	// Direct helper unit tests for validLocalLeaf and localPathKey.
	for _, valid := range []string{"app", "配置.yml", "file.tar.gz", "sub-1_2", ".env"} {
		if !validLocalLeaf(valid, false) || !validLocalLeaf(valid, true) {
			t.Fatalf("expected %q to be valid on both Unix and Windows", valid)
		}
	}
	for _, alwaysInvalid := range []string{"", ".", "..", "a/b", "bad\x00name", "line\nbreak"} {
		if validLocalLeaf(alwaysInvalid, false) || validLocalLeaf(alwaysInvalid, true) {
			t.Fatalf("expected %q to be rejected everywhere", alwaysInvalid)
		}
	}
	for _, winInvalid := range []string{`a\b`, "a:b", "a*b", "a?b", `a"b`, "a<b", "a>b", "a|b", "trail.", "trail ", "CON", "con.txt", "NUL", "AUX .dat", "PRN.log", "COM1", "com9.bin", "LPT1.txt", "CONIN$"} {
		if validLocalLeaf(winInvalid, true) {
			t.Fatalf("expected Windows invalid leaf %q to be rejected", winInvalid)
		}
		expectPosix := !(filepath.Separator != '/' && strings.ContainsRune(winInvalid, filepath.Separator))
		if validLocalLeaf(winInvalid, false) != expectPosix {
			t.Fatalf("expected validLocalLeaf(%q, false) == %v", winInvalid, expectPosix)
		}
	}
	if localPathKey("App/Sub/File.txt", true) != "app/sub/file.txt" || localPathKey("App/Sub/File.txt", false) != "App/Sub/File.txt" {
		t.Fatal("unexpected localPathKey normalization")
	}

	// End-to-end SFTP tests simulating Windows/case-insensitive local workstations.
	f := startSSH(t, false, false, nil)
	s := startService(t, f.savedStore(), nil)
	fixture := fixtureSFTP(t, s)

	if err := fixture.MkdirAll("/wincheck/bad-leaf"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/wincheck/bad-leaf/ok.txt", "ok\n")
	putFixtureFile(t, fixture, "/wincheck/bad-leaf/CON.txt", "reserved\n")

	if err := fixture.MkdirAll("/wincheck/bad-colon"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/wincheck/bad-colon/a:b.txt", "colon\n")

	if err := fixture.MkdirAll("/wincheck/collision"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/wincheck/collision/Readme.md", "upper\n")
	putFixtureFile(t, fixture, "/wincheck/collision/readme.md", "lower\n")

	if err := fixture.MkdirAll("/wincheck/dir-collision/Sub"); err != nil {
		t.Fatal(err)
	}
	if err := fixture.MkdirAll("/wincheck/dir-collision/sub"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/wincheck/dir-collision/Sub/a.txt", "a\n")
	putFixtureFile(t, fixture, "/wincheck/dir-collision/sub/b.txt", "b\n")

	if err := fixture.MkdirAll("/limits/deep/a/b/c"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/limits/deep/a/b/c/leaf.txt", "deep\n")

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	sshClient, err := s.Dial(ctx, "local-host")
	if err != nil {
		t.Fatal(err)
	}
	defer sshClient.Close()

	_, err = withRemoteFS(ctx, sshClient, false, func(rfs *remoteFS) (any, error) {
		// Windows-illegal filenames rejected with LOCAL_DESTINATION and zero writes.
		for _, remoteDir := range []string{"/wincheck/bad-leaf", "/wincheck/bad-colon"} {
			dst := t.TempDir()
			_, dlErr := rfs.downloadDirWithOptions(ctx, remoteDir, dst, false, true, true)
			wantCode(t, dlErr, "LOCAL_DESTINATION")
			if items, _ := os.ReadDir(dst); len(items) != 0 {
				t.Fatalf("Windows-invalid download %s created local entries", remoteDir)
			}
		}

		// Case-insensitive collisions rejected with FILE_NAME_CONFLICT and zero writes.
		for _, remoteDir := range []string{"/wincheck/collision", "/wincheck/dir-collision"} {
			dst := t.TempDir()
			_, dlErr := rfs.downloadDirWithOptions(ctx, remoteDir, dst, false, false, true)
			wantCode(t, dlErr, "FILE_NAME_CONFLICT")
			if items, _ := os.ReadDir(dst); len(items) != 0 {
				t.Fatalf("case-collision download %s created local entries", remoteDir)
			}
		}

		// Entry count & depth limits produce DOWNLOAD_LIMIT.
		_, _, limitErr := rfs.walkEntriesBounded(ctx, "/limits/deep", "DOWNLOAD_LIMIT", 3, maxTreeDepth)
		wantCode(t, limitErr, "DOWNLOAD_LIMIT")
		_, _, depthErr := rfs.walkEntriesBounded(ctx, "/limits/deep", "DOWNLOAD_LIMIT", maxTreeEntries, 2)
		wantCode(t, depthErr, "DOWNLOAD_LIMIT")
		return nil, nil
	})
	if err != nil {
		t.Fatal(err)
	}
}

func TestSFTPFolderDownloadWindowsRemotePaths(t *testing.T) {
	f := startSSH(t, true, false, nil)
	store := f.savedStore()
	store.h.OS = "windows"
	s := startService(t, store, nil)
	fixture := fixtureSFTP(t, s)

	if err := fixture.MkdirAll("/C:/deploy/微服务/conf"); err != nil {
		t.Fatal(err)
	}
	if err := fixture.MkdirAll("/C:/deploy/微服务/empty"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/C:/deploy/微服务/conf/app.yml", "env: win\r\n")

	destDir := t.TempDir()
	req := fileRequest(`C:\deploy\微服务`)
	req["token"] = destDir
	res := mustCall(t, s, "files.download", req).(downloadResult)
	if !res.OK || res.Files != 1 || res.Dirs != 3 || res.Bytes != int64(len("env: win\r\n")) {
		t.Fatalf("unexpected Windows remote folder download result: %+v", res)
	}
	got, err := os.ReadFile(filepath.Join(destDir, "微服务", "conf", "app.yml"))
	if err != nil || string(got) != "env: win\r\n" {
		t.Fatalf("Windows remote downloaded file mismatch: %q, err=%v", string(got), err)
	}
	if st, err := os.Stat(filepath.Join(destDir, "微服务", "empty")); err != nil || !st.IsDir() {
		t.Fatalf("Windows remote empty dir missing: %v", err)
	}

	// Downloading Windows volume root must be rejected with PROTECTED_PATH.
	rootReq := fileRequest(`C:\`)
	rootReq["token"] = t.TempDir()
	_, err = call(s, "files.download", rootReq)
	wantCode(t, err, "PROTECTED_PATH")
}

type cancelOnRead struct {
	base       sftp.FileReader
	targetPath string
	cancel     context.CancelFunc
}

func (c *cancelOnRead) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	ra, err := c.base.Fileread(r)
	if err != nil || r.Filepath != c.targetPath {
		return ra, err
	}
	return readerAtFunc(func(p []byte, off int64) (int, error) {
		c.cancel()
		return ra.ReadAt(p, off)
	}), nil
}

type readerAtFunc func(p []byte, off int64) (int, error)

func (fn readerAtFunc) ReadAt(p []byte, off int64) (int, error) { return fn(p, off) }

func TestSFTPFolderDownloadCancellationAndTempCleanup(t *testing.T) {
	f := startSSH(t, false, false, nil)
	s := startService(t, f.savedStore(), nil)
	fixture := fixtureSFTP(t, s)

	if err := fixture.MkdirAll("/cancel/app"); err != nil {
		t.Fatal(err)
	}
	putFixtureFile(t, fixture, "/cancel/app/01-first.bin", strings.Repeat("A", 16*1024))
	putFixtureFile(t, fixture, "/cancel/app/02-second.bin", strings.Repeat("B", 128*1024))

	// 1. Pre-cancelled context fails with context.Canceled and creates nothing.
	preDest := t.TempDir()
	preCtx, preCancel := context.WithCancel(context.Background())
	preCancel()
	raw, err := json.Marshal(map[string]any{"hostId": "local-host", "path": "/cancel/app", "token": preDest})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.Handle(preCtx, "files.download", raw)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("pre-cancelled err = %v, want context.Canceled", err)
	}
	if items, _ := os.ReadDir(preDest); len(items) != 0 {
		t.Fatal("pre-cancelled download created local entries")
	}

	// 2. Mid-stream cancellation on second file returns DOWNLOAD_PARTIAL and cleans up temp file.
	midDest := t.TempDir()
	midCtx, midCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer midCancel()
	origGet := f.handlers.FileGet
	f.handlers.FileGet = &cancelOnRead{base: origGet, targetPath: "/cancel/app/02-second.bin", cancel: midCancel}
	rawMid, err := json.Marshal(map[string]any{"hostId": "local-host", "path": "/cancel/app", "token": midDest})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.Handle(midCtx, "files.download", rawMid)
	f.handlers.FileGet = origGet
	wantCode(t, err, "DOWNLOAD_PARTIAL")
	assertNoTempDownloads(t, midDest)
	if _, err := os.Stat(filepath.Join(midDest, "app", "02-second.bin")); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("cancelled second file should not have been committed")
	}

	// 3. Single-file mid-stream cancellation cleans up temp file and leaves destination absent.
	singleDir := t.TempDir()
	singleDst := filepath.Join(singleDir, "02-second.bin")
	singleCtx, singleCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer singleCancel()
	f.handlers.FileGet = &cancelOnRead{base: origGet, targetPath: "/cancel/app/02-second.bin", cancel: singleCancel}
	rawSingle, err := json.Marshal(map[string]any{"hostId": "local-host", "path": "/cancel/app/02-second.bin", "token": singleDst})
	if err != nil {
		t.Fatal(err)
	}
	_, err = s.Handle(singleCtx, "files.download", rawSingle)
	f.handlers.FileGet = origGet
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("single-file mid-cancel err = %v, want context.Canceled", err)
	}
	assertNoTempDownloads(t, singleDir)
	if _, err := os.Stat(singleDst); !errors.Is(err, fs.ErrNotExist) {
		t.Fatal("cancelled single file should not exist")
	}
}
