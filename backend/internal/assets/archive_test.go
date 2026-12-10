package assets

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"os"
	"path/filepath"
	"testing"
)

func writeZipFile(t *testing.T, dest string, files map[string]string, symlinks map[string]string) {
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
	for name, target := range symlinks {
		hdr := &zip.FileHeader{Name: name}
		hdr.SetMode(os.ModeSymlink | 0777)
		w, err := zw.CreateHeader(hdr)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := w.Write([]byte(target)); err != nil {
			t.Fatal(err)
		}
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
}

func writeTarGzFile(t *testing.T, dest string, files map[string]string) {
	t.Helper()
	f, err := os.Create(dest)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	gw := gzip.NewWriter(f)
	tw := tar.NewWriter(gw)
	for name, body := range files {
		hdr := &tar.Header{
			Name:     name,
			Mode:     0644,
			Size:     int64(len(body)),
			Typeflag: tar.TypeReg,
		}
		if err := tw.WriteHeader(hdr); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write([]byte(body)); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gw.Close(); err != nil {
		t.Fatal(err)
	}
}

func syntheticBundleMap(appID, version, osName, osVersion, arch, pkgName, payload string) (map[string]string, string) {
	m := manifest{
		Schema:     1,
		AppID:      appID,
		Version:    version,
		OS:         osName,
		OSVersion:  osVersion,
		Arch:       arch,
		Source:     "synthetic-archive-test",
		Entrypoint: pkgName,
		Files: []fileRecord{{
			Path:         pkgName,
			Size:         int64Ptr(int64(len(payload))),
			SHA256:       sha256Hex([]byte(payload)),
			Dependencies: []string{},
		}},
	}
	raw, _ := jsonMarshal(m)
	return map[string]string{
		manifestName: string(raw),
		pkgName:      payload,
	}, sha256Hex(raw)
}

func int64Ptr(v int64) *int64 { return &v }

func jsonMarshal(v any) ([]byte, error) {
	return jsonBytesNoT(v)
}

func jsonBytesNoT(v any) ([]byte, error) {
	return jsonMarshalStd(v)
}

func TestArchiveInspectImportAndDelete(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	defer s.Close()

	// 1. Flat .zip archive inspect -> import -> resolve -> delete
	files, wantDigest := syntheticBundleMap("traefik", "3.6.13", "ubuntu", "24.04", "amd64", "traefik_v3.6.13_linux_amd64.tar.gz", "synthetic-traefik-bytes")
	zipPath := filepath.Join(t.TempDir(), "traefik-3.6.13-ubuntu24.04-amd64.zip")
	writeZipFile(t, zipPath, files, nil)

	v, err := s.Handle(ctx, "resource.inspect", jsonBytes(t, map[string]string{"token": zipPath}))
	if err != nil {
		t.Fatalf("inspect zip failed: %v", err)
	}
	preview := v.(Bundle)
	if preview.Digest != wantDigest || preview.AppID != "traefik" {
		t.Fatalf("unexpected preview: %+v", preview)
	}

	v, err = s.Handle(ctx, "resource.import", jsonBytes(t, map[string]string{"token": zipPath, "digest": preview.Digest}))
	if err != nil {
		t.Fatalf("import zip failed: %v", err)
	}
	imported := v.(Bundle)
	if imported.Digest != wantDigest {
		t.Fatalf("unexpected imported bundle: %+v", imported)
	}
	resolved, err := s.Resolve(ctx, "traefik", "3.6.13", "ubuntu", "24.04", "x86_64", "")
	if err != nil || resolved.Digest != wantDigest {
		t.Fatalf("resolve failed: %+v %v", resolved, err)
	}

	// 2. Wrapped .tar.gz archive (single top-level folder)
	files2, wantDigest2 := syntheticBundleMap("consul", "1.22.6", "centos", "7", "arm64", "consul_1.22.6_linux_arm64.zip", "synthetic-consul-bytes")
	wrapped := map[string]string{}
	for k, val := range files2 {
		wrapped["consul-1.22.6-centos7-arm64/"+k] = val
	}
	tgzPath := filepath.Join(t.TempDir(), "consul-1.22.6-centos7-arm64.tar.gz")
	writeTarGzFile(t, tgzPath, wrapped)

	v, err = s.Handle(ctx, "resource.inspect", jsonBytes(t, map[string]string{"token": tgzPath}))
	if err != nil {
		t.Fatalf("inspect tar.gz failed: %v", err)
	}
	preview2 := v.(Bundle)
	if preview2.Digest != wantDigest2 {
		t.Fatalf("unexpected tar.gz preview: %+v", preview2)
	}
	if _, err := s.Handle(ctx, "resource.import", jsonBytes(t, map[string]string{"token": tgzPath, "digest": preview2.Digest})); err != nil {
		t.Fatalf("import tar.gz failed: %v", err)
	}

	// 3. Delete protection: requires confirmed=true and rejects in-use bundles
	_, err = s.Handle(ctx, "resource.delete", jsonBytes(t, map[string]any{"id": wantDigest, "confirmed": false}))
	faultIs(t, err, "CONFIRM_REQUIRED")

	inUse := true
	s.SetInUseChecker(func(d string) bool { return inUse && d == wantDigest })
	_, err = s.Handle(ctx, "resource.delete", jsonBytes(t, map[string]any{"id": wantDigest, "confirmed": true}))
	faultIs(t, err, "RESOURCE_IN_USE")

	inUse = false
	delRes, err := s.Handle(ctx, "resource.delete", jsonBytes(t, map[string]any{"id": wantDigest, "confirmed": true}))
	if err != nil {
		t.Fatalf("delete failed: %v", err)
	}
	resMap := delRes.(map[string]any)
	if resMap["ok"] != true || resMap["freedBytes"].(int64) != int64(len("synthetic-traefik-bytes")) {
		t.Fatalf("unexpected delete response: %#v", resMap)
	}
	_, err = s.Handle(ctx, "resource.delete", jsonBytes(t, map[string]any{"id": wantDigest, "confirmed": true}))
	faultIs(t, err, "RESOURCE_NOT_FOUND")
}

func TestArchiveSecurityRejections(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	defer s.Close()

	// Path traversal
	badTraversal := filepath.Join(t.TempDir(), "traversal.zip")
	writeZipFile(t, badTraversal, map[string]string{"../escape.txt": "bad"}, nil)
	_, err := s.Handle(ctx, "resource.inspect", jsonBytes(t, map[string]string{"token": badTraversal}))
	faultIs(t, err, "RESOURCE_INVALID")

	// Symlink entry inside zip
	files, _ := syntheticBundleMap("traefik", "3.6.13", "ubuntu", "24.04", "amd64", "traefik_v3.6.13_linux_amd64.tar.gz", "ok")
	badLink := filepath.Join(t.TempDir(), "symlink.zip")
	writeZipFile(t, badLink, files, map[string]string{"link.txt": "/etc/passwd"})
	_, err = s.Handle(ctx, "resource.inspect", jsonBytes(t, map[string]string{"token": badLink}))
	faultIs(t, err, "RESOURCE_INVALID")

	// Undeclared extra file inside zip
	files["extra.txt"] = "unexpected"
	badExtra := filepath.Join(t.TempDir(), "extra.zip")
	writeZipFile(t, badExtra, files, nil)
	_, err = s.Handle(ctx, "resource.inspect", jsonBytes(t, map[string]string{"token": badExtra}))
	faultIs(t, err, "RESOURCE_INVALID")

	// Corrupted payload hash
	tampered, _ := syntheticBundleMap("traefik", "3.6.13", "ubuntu", "24.04", "amd64", "traefik_v3.6.13_linux_amd64.tar.gz", "original")
	tampered["traefik_v3.6.13_linux_amd64.tar.gz"] = "tampered"
	badHash := filepath.Join(t.TempDir(), "tampered.zip")
	writeZipFile(t, badHash, tampered, nil)
	_, err = s.Handle(ctx, "resource.inspect", jsonBytes(t, map[string]string{"token": badHash}))
	faultIs(t, err, "RESOURCE_INVALID")
}
