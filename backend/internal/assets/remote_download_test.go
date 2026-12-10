package assets

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

func jsonMarshalStd(v any) ([]byte, error) {
	return json.Marshal(v)
}

func waitDownloadState(t *testing.T, s *Store, taskID string, timeout time.Duration) DownloadTask {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		for _, task := range s.listDownloads() {
			if task.ID == taskID && !isActiveDownloadState(task.State) {
				return task
			}
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatalf("download task %s did not reach terminal state within %s", taskID, timeout)
	return DownloadTask{}
}

func buildTestArchiveBytes(t *testing.T, appID, version, osName, osVersion, arch, pkgName, payload string) (zipBytes []byte, manifestDigest string, zipSha string) {
	t.Helper()
	files, digest := syntheticBundleMap(appID, version, osName, osVersion, arch, pkgName, payload)
	path := filepath.Join(t.TempDir(), "bundle.zip")
	writeZipFile(t, path, files, nil)
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return raw, digest, sha256Hex(raw)
}

func TestRemoteCatalogDownloadUpdateAndReplaceQuota(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	defer s.Close()

	// Build v1 and v2 revisions of the same (traefik, 3.6.13, ubuntu 24.04, amd64) bundle.
	payloadV1 := string(make([]byte, 600*1024)) // ~600 KiB
	payloadV2 := "v2-updated-" + string(make([]byte, 600*1024))
	zipV1, digestV1, shaV1 := buildTestArchiveBytes(t, "traefik", "3.6.13", "ubuntu", "24.04", "amd64", "traefik_v3.6.13_linux_amd64.tar.gz", payloadV1)
	zipV2, digestV2, shaV2 := buildTestArchiveBytes(t, "traefik", "3.6.13", "ubuntu", "24.04", "amd64", "traefik_v3.6.13_linux_amd64.tar.gz", payloadV2)
	zipConsul, digestConsul, shaConsul := buildTestArchiveBytes(t, "consul", "1.22.6", "ubuntu", "24.04", "amd64", "consul_1.22.6_linux_amd64.zip", "consul-synthetic")

	var mu sync.Mutex
	useV2 := false
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		v2 := useV2
		mu.Unlock()
		switch r.URL.Path {
		case "/resources/resources-index.json":
			curZip, curDigest, curSha, curUnpacked := zipV1, digestV1, shaV1, int64(len(payloadV1))
			if v2 {
				curZip, curDigest, curSha, curUnpacked = zipV2, digestV2, shaV2, int64(len(payloadV2))
			}
			doc := map[string]any{
				"schema":      1,
				"generatedAt": "2026-12-10T06:00:00Z",
				"releaseTag":  "resources-v1",
				"sourceName":  "本地回环测试资源源",
				"bundles": []map[string]any{
					{
						"key":            "traefik-3.6.13-ubuntu24.04-amd64",
						"appId":          "traefik",
						"version":        "3.6.13",
						"os":             "ubuntu",
						"osVersion":      "24.04",
						"arch":           "amd64",
						"source":         "synthetic-remote",
						"fileCount":      1,
						"unpackedBytes":  curUnpacked,
						"manifestDigest": curDigest,
						"archiveName":    "traefik-3.6.13-ubuntu24.04-amd64.zip",
						"archiveBytes":   len(curZip),
						"archiveSha256":  curSha,
						"url":            "traefik-3.6.13-ubuntu24.04-amd64.zip",
					},
					{
						"key":            "consul-1.22.6-ubuntu24.04-amd64",
						"appId":          "consul",
						"version":        "1.22.6",
						"os":             "ubuntu",
						"osVersion":      "24.04",
						"arch":           "amd64",
						"source":         "synthetic-remote",
						"fileCount":      1,
						"unpackedBytes":  len("consul-synthetic"),
						"manifestDigest": digestConsul,
						"archiveName":    "consul-1.22.6-ubuntu24.04-amd64.zip",
						"archiveBytes":   len(zipConsul),
						"archiveSha256":  shaConsul,
						"url":            "consul-1.22.6-ubuntu24.04-amd64.zip",
					},
				},
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(doc)
		case "/resources/traefik-3.6.13-ubuntu24.04-amd64.zip":
			if v2 {
				_, _ = w.Write(zipV2)
			} else {
				_, _ = w.Write(zipV1)
			}
		case "/resources/consul-1.22.6-ubuntu24.04-amd64.zip":
			_, _ = w.Write(zipConsul)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()

	// Set 1 MiB quota so holding both 600 KiB V1 and 600 KiB V2 simultaneously would exceed quota unless reclaim works!
	s.SetCacheQuotaProvider(func(context.Context) (int, error) { return 1, nil })
	s.SetNetworkConfigProvider(func(context.Context) (NetworkConfig, error) {
		return NetworkConfig{ResourceIndexURL: server.URL + "/resources"}, nil
	})

	var eventsMu sync.Mutex
	var events []rpc.Event
	s.SetEmitter(func(ev rpc.Event) {
		eventsMu.Lock()
		events = append(events, ev)
		eventsMu.Unlock()
	})

	// 1. Fetch remote catalog -> both should be not_downloaded
	rawCatalog, err := s.Handle(ctx, "resource.remote.list", jsonBytes(t, map[string]any{"forceRefresh": true}))
	if err != nil {
		t.Fatalf("remote list failed: %v", err)
	}
	cat := rawCatalog.(RemoteResourceCatalog)
	if len(cat.Bundles) != 2 || cat.Bundles[0].Status != "not_downloaded" {
		t.Fatalf("unexpected remote catalog: %+v", cat)
	}
	if cat.Bundles[0].DownloadURL != server.URL+"/resources/traefik-3.6.13-ubuntu24.04-amd64.zip" {
		t.Fatalf("unexpected resolved download URL: %s", cat.Bundles[0].DownloadURL)
	}

	// 2. Batch download both bundles serially
	startRes, err := s.Handle(ctx, "resource.download.start", jsonBytes(t, map[string]any{
		"keys":       []string{"traefik-3.6.13-ubuntu24.04-amd64", "consul-1.22.6-ubuntu24.04-amd64"},
		"replaceOld": true,
	}))
	if err != nil {
		t.Fatalf("download start failed: %v", err)
	}
	tasks := startRes.(map[string]any)["tasks"].([]DownloadTask)
	if len(tasks) != 2 {
		t.Fatalf("expected 2 queued tasks, got %d", len(tasks))
	}
	done1 := waitDownloadState(t, s, tasks[0].ID, 5*time.Second)
	done2 := waitDownloadState(t, s, tasks[1].ID, 5*time.Second)
	if done1.State != "succeeded" || done2.State != "succeeded" {
		t.Fatalf("expected succeeded tasks, got %+v and %+v", done1, done2)
	}

	// Verify both bundles resolve offline without any network call
	resolved, err := s.Resolve(ctx, "traefik", "3.6.13", "ubuntu", "24.04", "amd64", "")
	if err != nil || resolved.Digest != digestV1 {
		t.Fatalf("offline resolve V1 failed: %+v %v", resolved, err)
	}

	// 3. Publish V2 on remote server and force refresh -> status must flip to update_available
	mu.Lock()
	useV2 = true
	mu.Unlock()
	rawCatalog, err = s.Handle(ctx, "resource.remote.list", jsonBytes(t, map[string]any{"forceRefresh": true}))
	if err != nil {
		t.Fatalf("remote list v2 failed: %v", err)
	}
	cat = rawCatalog.(RemoteResourceCatalog)
	if cat.Bundles[0].Status != "update_available" || len(cat.Bundles[0].InstalledDigests) != 1 || cat.Bundles[0].InstalledDigests[0] != digestV1 {
		t.Fatalf("expected update_available for traefik, got %+v", cat.Bundles[0])
	}

	// 4. Update V1 -> V2 under 1 MiB quota (must succeed by reclaiming V1 bytes and cleaning V1 after commit)
	updateRes, err := s.Handle(ctx, "resource.download.start", jsonBytes(t, map[string]any{
		"keys":       []string{"traefik-3.6.13-ubuntu24.04-amd64"},
		"replaceOld": true,
	}))
	if err != nil {
		t.Fatalf("update start failed: %v", err)
	}
	updateTask := updateRes.(map[string]any)["tasks"].([]DownloadTask)[0]
	doneUpdate := waitDownloadState(t, s, updateTask.ID, 5*time.Second)
	if doneUpdate.State != "succeeded" || len(doneUpdate.ReplacedDigests) != 1 || doneUpdate.ReplacedDigests[0] != digestV1 {
		t.Fatalf("expected V2 update replacing V1, got %+v", doneUpdate)
	}

	// Resolve without specifying resourceID must succeed unambiguously with V2
	resolved, err = s.Resolve(ctx, "traefik", "3.6.13", "ubuntu", "24.04", "amd64", "")
	if err != nil || resolved.Digest != digestV2 {
		t.Fatalf("offline resolve V2 failed: %+v %v", resolved, err)
	}

	// Confirm progress/state events were emitted
	eventsMu.Lock()
	evCount := len(events)
	eventsMu.Unlock()
	if evCount == 0 {
		t.Fatal("expected download events to be emitted")
	}

	// Clear finished records
	if _, err := s.Handle(ctx, "resource.download.clear", nil); err != nil {
		t.Fatal(err)
	}
	if got := s.listDownloads(); len(got) != 0 {
		t.Fatalf("expected empty downloads after clear, got %d", len(got))
	}
}

func TestRemoteDownloadChecksumMismatchCancelAndRedirectSecurity(t *testing.T) {
	ctx := context.Background()
	s := newTestStore(t)
	defer s.Close()

	zipGood, digestGood, shaGood := buildTestArchiveBytes(t, "traefik", "3.6.13", "ubuntu", "24.04", "amd64", "traefik_v3.6.13_linux_amd64.tar.gz", "good-payload")
	cancelStarted := make(chan struct{})
	cancelRelease := make(chan struct{})
	defer close(cancelRelease)

	// Secondary server to test cross-origin redirect stripping Authorization header
	var cdnGotAuth string
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnGotAuth = r.Header.Get("Authorization")
		_, _ = w.Write(zipGood)
	}))
	defer cdn.Close()

	var serverURL string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/resources-index.json":
			doc := map[string]any{
				"schema": 1,
				"bundles": []map[string]any{
					{
						"key":            "bad-checksum",
						"appId":          "traefik",
						"version":        "3.6.13",
						"os":             "ubuntu",
						"osVersion":      "24.04",
						"arch":           "amd64",
						"source":         "synthetic",
						"fileCount":      1,
						"unpackedBytes":  12,
						"manifestDigest": digestGood,
						"archiveName":    "bad.zip",
						"archiveBytes":   len(zipGood),
						"archiveSha256":  shaGood,
						"url":            "bad.zip",
					},
					{
						"key":            "slow-cancel",
						"appId":          "consul",
						"version":        "1.22.6",
						"os":             "ubuntu",
						"osVersion":      "24.04",
						"arch":           "amd64",
						"source":         "synthetic",
						"fileCount":      1,
						"unpackedBytes":  12,
						"manifestDigest": digestGood,
						"archiveName":    "slow.zip",
						"archiveBytes":   len(zipGood),
						"archiveSha256":  shaGood,
						"url":            "slow.zip",
					},
					{
						"key":            "redirect-cdn",
						"appId":          "traefik",
						"version":        "3.6.13",
						"os":             "centos",
						"osVersion":      "7",
						"arch":           "amd64",
						"source":         "synthetic",
						"fileCount":      1,
						"unpackedBytes":  12,
						"manifestDigest": digestGood,
						"archiveName":    "redirect.zip",
						"archiveBytes":   len(zipGood),
						"archiveSha256":  shaGood,
						"url":            serverURL + "/redirect",
					},
				},
			}
			_ = json.NewEncoder(w).Encode(doc)
		case "/bad.zip":
			corrupted := append([]byte(nil), zipGood...)
			corrupted[len(corrupted)-1] ^= 0xff
			_, _ = w.Write(corrupted)
		case "/slow.zip":
			w.WriteHeader(http.StatusOK)
			if fl, ok := w.(http.Flusher); ok {
				_, _ = w.Write([]byte("partial"))
				fl.Flush()
			}
			select {
			case cancelStarted <- struct{}{}:
			default:
			}
			select {
			case <-r.Context().Done():
			case <-cancelRelease:
			}
		case "/redirect":
			http.Redirect(w, r, cdn.URL+"/file.zip", http.StatusFound)
		default:
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	serverURL = server.URL
	parsedRepo, _ := url.Parse(server.URL)

	s.SetNetworkConfigProvider(func(context.Context) (NetworkConfig, error) {
		return NetworkConfig{
			ResourceIndexURL: server.URL + "/resources-index.json",
			RepositoryURL:    parsedRepo,
			RepositoryToken:  "synthetic-secret-token",
		}, nil
	})

	if _, err := s.Handle(ctx, "resource.remote.list", jsonBytes(t, map[string]any{"forceRefresh": true})); err != nil {
		t.Fatal(err)
	}

	// 1. Checksum mismatch must fail and leave no .download temp files
	res, err := s.Handle(ctx, "resource.download.start", jsonBytes(t, map[string]any{"keys": []string{"bad-checksum"}}))
	if err != nil {
		t.Fatal(err)
	}
	taskID := res.(map[string]any)["tasks"].([]DownloadTask)[0].ID
	done := waitDownloadState(t, s, taskID, 5*time.Second)
	if done.State != "failed" || done.ErrorCode != "RESOURCE_CHECKSUM_MISMATCH" {
		t.Fatalf("expected RESOURCE_CHECKSUM_MISMATCH, got %+v", done)
	}

	// 2. Cancel in-flight download
	res, err = s.Handle(ctx, "resource.download.start", jsonBytes(t, map[string]any{"keys": []string{"slow-cancel"}}))
	if err != nil {
		t.Fatal(err)
	}
	slowID := res.(map[string]any)["tasks"].([]DownloadTask)[0].ID
	select {
	case <-cancelStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("slow download did not start")
	}
	if _, err := s.Handle(ctx, "resource.download.cancel", jsonBytes(t, map[string]string{"taskId": slowID})); err != nil {
		t.Fatal(err)
	}
	doneSlow := waitDownloadState(t, s, slowID, 5*time.Second)
	if doneSlow.State != "cancelled" {
		t.Fatalf("expected cancelled state, got %+v", doneSlow)
	}

	// 3. Cross-origin redirect must NOT receive Authorization header
	res, err = s.Handle(ctx, "resource.download.start", jsonBytes(t, map[string]any{"keys": []string{"redirect-cdn"}}))
	if err != nil {
		t.Fatal(err)
	}
	redirID := res.(map[string]any)["tasks"].([]DownloadTask)[0].ID
	_ = waitDownloadState(t, s, redirID, 5*time.Second)
	if cdnGotAuth != "" {
		t.Fatalf("cross-origin CDN received Authorization header: %q", cdnGotAuth)
	}

	// Verify no orphan .download-* or .staging-* entries remain
	entries, err := os.ReadDir(s.cache)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if entry.Name()[0] == '.' {
			t.Fatalf("leftover temp file/dir in cache: %s", entry.Name())
		}
	}
}
