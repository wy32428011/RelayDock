package assets

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	// DefaultResourceIndexURL points to the dedicated offline-resources GitHub Release
	// (published with --latest=false so it never interferes with desktop app releases).
	DefaultResourceIndexURL = "https://github.com/wy32428011/RelayDock/releases/download/resources-v1/resources-index.json"

	maxRemoteIndexBytes = 4 << 20
	maxRemoteBundles    = 512
	maxRedirects        = 8
	remoteCacheTTL      = 2 * time.Minute
	indexFetchTimeout   = 25 * time.Second
)

var resourceKeyPattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)

// NetworkConfig carries optional user-configured resource source, proxy, and
// same-origin HTTPS bearer token injected from the state store.
type NetworkConfig struct {
	ResourceIndexURL string
	RepositoryURL    *url.URL
	ProxyURL         *url.URL
	RepositoryToken  string
	TokenError       string
}

type RemoteResource struct {
	Key              string   `json:"key"`
	AppID            string   `json:"appId"`
	Version          string   `json:"version"`
	OS               string   `json:"os"`
	OSVersion        string   `json:"osVersion"`
	Arch             string   `json:"arch"`
	Source           string   `json:"source"`
	FileCount        int      `json:"fileCount"`
	UnpackedBytes    int64    `json:"unpackedBytes"`
	ManifestDigest   string   `json:"manifestDigest"`
	ArchiveName      string   `json:"archiveName"`
	ArchiveBytes     int64    `json:"archiveBytes"`
	ArchiveSha256    string   `json:"archiveSha256"`
	DownloadURL      string   `json:"downloadUrl"`
	UpdatedAt        string   `json:"updatedAt,omitempty"`
	Status           string   `json:"status"`
	InstalledDigests []string `json:"installedDigests"`
}

type RemoteResourceCatalog struct {
	SourceURL   string           `json:"sourceUrl"`
	SourceName  string           `json:"sourceName"`
	ReleaseTag  string           `json:"releaseTag,omitempty"`
	GeneratedAt string           `json:"generatedAt,omitempty"`
	FetchedAt   string           `json:"fetchedAt"`
	Bundles     []RemoteResource `json:"bundles"`
}

type remoteIndexDoc struct {
	Schema      int                `json:"schema"`
	GeneratedAt string             `json:"generatedAt,omitempty"`
	ReleaseTag  string             `json:"releaseTag,omitempty"`
	SourceName  string             `json:"sourceName,omitempty"`
	Bundles     []remoteIndexEntry `json:"bundles"`
}

type remoteIndexEntry struct {
	Key            string `json:"key"`
	AppID          string `json:"appId"`
	Version        string `json:"version"`
	OS             string `json:"os"`
	OSVersion      string `json:"osVersion"`
	Arch           string `json:"arch"`
	Source         string `json:"source"`
	FileCount      int    `json:"fileCount"`
	UnpackedBytes  *int64 `json:"unpackedBytes"`
	ManifestDigest string `json:"manifestDigest"`
	ArchiveName    string `json:"archiveName"`
	ArchiveBytes   *int64 `json:"archiveBytes"`
	ArchiveSha256  string `json:"archiveSha256"`
	URL            string `json:"url"`
	UpdatedAt      string `json:"updatedAt,omitempty"`
}

type cachedRemoteIndex struct {
	sourceURL   string
	sourceName  string
	releaseTag  string
	generatedAt string
	fetchedAt   time.Time
	allowHTTP   bool
	bundles     []RemoteResource
	byKey       map[string]RemoteResource
}

func validDisplayText(value string, maxLen int) bool {
	if len(value) > maxLen || !utf8.ValidString(value) {
		return false
	}
	return !strings.ContainsFunc(value, func(r rune) bool {
		return unicode.IsControl(r) || unicode.In(r, unicode.Cf)
	})
}

func urlPort(u *url.URL) string {
	if p := u.Port(); p != "" {
		return p
	}
	switch strings.ToLower(u.Scheme) {
	case "https":
		return "443"
	case "http":
		return "80"
	}
	return ""
}

func sameOrigin(a, b *url.URL) bool {
	return a != nil && b != nil &&
		strings.EqualFold(a.Scheme, b.Scheme) &&
		strings.EqualFold(a.Hostname(), b.Hostname()) &&
		urlPort(a) == urlPort(b)
}

func resolveIndexURL(configured string) (*url.URL, error) {
	raw := strings.TrimSpace(configured)
	if raw == "" {
		raw = DefaultResourceIndexURL
	}
	if !strings.Contains(raw, "://") {
		raw = "https://" + raw
	}
	u, err := url.Parse(raw)
	if err != nil || u == nil || u.Hostname() == "" || u.User != nil || u.Opaque != "" || u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "#") {
		return nil, rpc.Error("RESOURCE_REMOTE_UNAVAILABLE", "离线资源索引地址无效，请检查系统设置")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	if u.Scheme != "https" && u.Scheme != "http" {
		return nil, rpc.Error("RESOURCE_REMOTE_UNAVAILABLE", "离线资源索引地址必须使用 HTTP 或 HTTPS")
	}
	if !strings.HasSuffix(strings.ToLower(u.Path), ".json") {
		trimmed := strings.TrimRight(u.EscapedPath(), "/")
		escaped := trimmed + "/resources-index.json"
		u.Path, _ = url.PathUnescape(escaped)
		u.RawPath = escaped
	}
	return u, nil
}

func resolveDownloadURL(indexURL *url.URL, raw string, allowHTTP bool) (*url.URL, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || !validDisplayText(raw, 2048) || strings.ContainsAny(raw, "\\#") {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引中的下载地址无效")
	}
	parsed, err := url.Parse(raw)
	if err != nil || parsed == nil || parsed.Opaque != "" || parsed.User != nil {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引中的下载地址格式无效")
	}
	resolved := indexURL.ResolveReference(parsed)
	resolved.Scheme = strings.ToLower(resolved.Scheme)
	if resolved.Hostname() == "" || resolved.User != nil || resolved.Fragment != "" {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引中的下载地址不安全")
	}
	if resolved.Scheme != "https" && !(allowHTTP && resolved.Scheme == "http") {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源下载地址必须使用 HTTPS")
	}
	return resolved, nil
}

func (s *Store) loadNetworkConfig(ctx context.Context) (NetworkConfig, error) {
	s.mu.Lock()
	provider := s.netConfig
	s.mu.Unlock()
	if provider == nil {
		return NetworkConfig{}, nil
	}
	return provider(ctx)
}

func (s *Store) newHTTPClient(cfg NetworkConfig, timeout time.Duration, allowHTTP bool) (*http.Client, func()) {
	s.mu.Lock()
	customTransport := s.transport
	s.mu.Unlock()

	var transport http.RoundTripper
	cleanup := func() {}
	if customTransport != nil {
		transport = customTransport
	} else {
		p := &http.Transport{
			TLSHandshakeTimeout:    10 * time.Second,
			ResponseHeaderTimeout:  30 * time.Second,
			MaxResponseHeaderBytes: 64 * 1024,
			IdleConnTimeout:        30 * time.Second,
		}
		if cfg.ProxyURL != nil {
			p.Proxy = http.ProxyURL(cfg.ProxyURL)
		}
		transport = p
		cleanup = p.CloseIdleConnections
	}

	client := &http.Client{
		Timeout:   timeout,
		Transport: transport,
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) >= maxRedirects {
				return rpc.Retry("RESOURCE_DOWNLOAD_FAILED", "下载请求重定向次数过多，请稍后重试")
			}
			prev := via[len(via)-1].URL
			next := req.URL
			nextScheme := strings.ToLower(next.Scheme)
			if next.Hostname() == "" || next.User != nil {
				return rpc.Error("RESOURCE_DOWNLOAD_FAILED", "拒绝不安全的下载重定向地址")
			}
			if strings.EqualFold(prev.Scheme, "https") && nextScheme != "https" {
				return rpc.Error("RESOURCE_DOWNLOAD_FAILED", "拒绝从 HTTPS 降级到 HTTP 的重定向")
			}
			if nextScheme != "https" && !(allowHTTP && nextScheme == "http") {
				return rpc.Error("RESOURCE_DOWNLOAD_FAILED", "拒绝非受信任协议的下载重定向")
			}
			if cfg.RepositoryToken != "" {
				if nextScheme != "https" || !sameOrigin(next, cfg.RepositoryURL) {
					req.Header.Del("Authorization")
					if strings.Contains(next.String(), cfg.RepositoryToken) || strings.Contains(next.String(), url.QueryEscape(cfg.RepositoryToken)) {
						return rpc.Error("RESOURCE_DOWNLOAD_FAILED", "拒绝携带敏感令牌的跨源重定向")
					}
				} else {
					req.Header.Set("Authorization", "Bearer "+cfg.RepositoryToken)
				}
			}
			req.Header.Set("User-Agent", "RelayDock-Core")
			return nil
		},
	}
	return client, cleanup
}

func attachAuthIfSameOrigin(req *http.Request, cfg NetworkConfig) error {
	if cfg.RepositoryURL == nil || !strings.EqualFold(req.URL.Scheme, "https") || !sameOrigin(req.URL, cfg.RepositoryURL) {
		return nil
	}
	if cfg.TokenError != "" {
		return rpc.Error("RESOURCE_REMOTE_UNAVAILABLE", cfg.TokenError)
	}
	if cfg.RepositoryToken != "" {
		req.Header.Set("Authorization", "Bearer "+cfg.RepositoryToken)
	}
	return nil
}

func targetTuple(appID, version, osName, osVersion, arch string) string {
	return appID + "\x00" + version + "\x00" + osName + "\x00" + osVersion + "\x00" + arch
}

func (s *Store) listRemote(ctx context.Context, forceRefresh bool) (RemoteResourceCatalog, error) {
	if err := ctx.Err(); err != nil {
		return RemoteResourceCatalog{}, err
	}
	cfg, err := s.loadNetworkConfig(ctx)
	if err != nil {
		return RemoteResourceCatalog{}, err
	}
	indexURL, err := resolveIndexURL(cfg.ResourceIndexURL)
	if err != nil {
		return RemoteResourceCatalog{}, err
	}

	var snapshot *cachedRemoteIndex
	if !forceRefresh {
		s.mu.Lock()
		if s.remoteCache != nil && s.remoteCache.sourceURL == indexURL.String() && time.Since(s.remoteCache.fetchedAt) < remoteCacheTTL {
			snapshot = s.remoteCache
		}
		s.mu.Unlock()
	}

	if snapshot == nil {
		fetched, err := s.fetchRemoteIndex(ctx, cfg, indexURL)
		if err != nil {
			return RemoteResourceCatalog{}, err
		}
		s.mu.Lock()
		s.remoteCache = fetched
		s.mu.Unlock()
		snapshot = fetched
	}

	return s.annotateRemoteCatalog(ctx, snapshot)
}

func (s *Store) fetchRemoteIndex(ctx context.Context, cfg NetworkConfig, indexURL *url.URL) (*cachedRemoteIndex, error) {
	allowHTTP := indexURL.Scheme == "http"
	client, cleanup := s.newHTTPClient(cfg, indexFetchTimeout, allowHTTP)
	defer cleanup()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, indexURL.String(), nil)
	if err != nil {
		return nil, rpc.Error("RESOURCE_REMOTE_UNAVAILABLE", "无法构造离线资源索引请求")
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "RelayDock-Core")
	if err := attachAuthIfSameOrigin(req, cfg); err != nil {
		return nil, err
	}

	resp, err := client.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		var fault *rpc.Fault
		if isFault(err, &fault) {
			return nil, fault
		}
		return nil, rpc.Retry("RESOURCE_REMOTE_UNAVAILABLE", "无法连接离线资源索引源，请检查网络、代理或自定义资源源地址")
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, rpc.Retry("RESOURCE_REMOTE_UNAVAILABLE", fmt.Sprintf("获取离线资源索引失败（HTTP %d）", resp.StatusCode))
	}

	body, err := io.ReadAll(io.LimitReader(cancellableReader{ctx: ctx, Reader: resp.Body}, maxRemoteIndexBytes+1))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("RESOURCE_REMOTE_UNAVAILABLE", "读取离线资源索引响应失败，请稍后重试")
	}
	if len(body) == 0 || len(body) > maxRemoteIndexBytes {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引为空或体积超过限制")
	}

	var doc remoteIndexDoc
	if !utf8.Valid(body) || !uniqueJSONKeys(body) || !strictJSON(body, &doc) || doc.Schema != 1 {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引 JSON 格式或 schema 版本无效")
	}
	if len(doc.Bundles) > maxRemoteBundles {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引条目数量超过上限")
	}
	sourceName := strings.TrimSpace(doc.SourceName)
	if sourceName == "" {
		sourceName = "RelayDock 离线资源源"
	}
	if !validDisplayText(sourceName, 256) || !validDisplayText(doc.ReleaseTag, 128) || !validDisplayText(doc.GeneratedAt, 128) {
		return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引元信息包含非法字符")
	}

	seenKeys := make(map[string]bool, len(doc.Bundles))
	seenTargets := make(map[string]bool, len(doc.Bundles))
	bundles := make([]RemoteResource, 0, len(doc.Bundles))
	byKey := make(map[string]RemoteResource, len(doc.Bundles))

	for _, entry := range doc.Bundles {
		if !resourceKeyPattern.MatchString(entry.Key) || seenKeys[entry.Key] {
			return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引包含无效或重复的资源键")
		}
		osName := normalizedOS(entry.OS)
		arch := architecture(entry.Arch)
		idx, ok := s.byID[entry.AppID]
		if !ok || !slices.Contains(s.catalog[idx].Versions, entry.Version) || !slices.Contains(s.catalog[idx].Platforms, osName) ||
			!osVersionValid(entry.OSVersion) || (arch != "amd64" && arch != "arm64") ||
			!knownOfflineCombination(entry.AppID, osName, entry.OSVersion, arch) {
			return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引包含不受支持的应用、版本、系统或架构组合")
		}
		targetKey := targetTuple(entry.AppID, entry.Version, osName, entry.OSVersion, arch)
		if seenTargets[targetKey] {
			return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引包含重复的目标平台资源条目")
		}
		if strings.TrimSpace(entry.Source) == "" || !validDisplayText(entry.Source, 256) || !validDisplayText(entry.UpdatedAt, 128) {
			return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引条目缺少合法的来源说明")
		}
		if entry.FileCount < 1 || entry.FileCount > maxFiles ||
			entry.UnpackedBytes == nil || *entry.UnpackedBytes < 0 || *entry.UnpackedBytes > maxBundleBytes ||
			entry.ArchiveBytes == nil || *entry.ArchiveBytes < 1 || *entry.ArchiveBytes > maxArchiveBytes ||
			!hashString(entry.ManifestDigest) || !hashString(entry.ArchiveSha256) ||
			!safePath(entry.ArchiveName) || strings.Contains(entry.ArchiveName, "/") || !isArchivePath(entry.ArchiveName) {
			return nil, rpc.Error("RESOURCE_INDEX_INVALID", "离线资源索引条目包含无效的文件数量、体积、摘要或归档名称")
		}
		dlURL, err := resolveDownloadURL(indexURL, entry.URL, allowHTTP)
		if err != nil {
			return nil, err
		}

		item := RemoteResource{
			Key:              entry.Key,
			AppID:            entry.AppID,
			Version:          entry.Version,
			OS:               osName,
			OSVersion:        entry.OSVersion,
			Arch:             arch,
			Source:           strings.TrimSpace(entry.Source),
			FileCount:        entry.FileCount,
			UnpackedBytes:    *entry.UnpackedBytes,
			ManifestDigest:   entry.ManifestDigest,
			ArchiveName:      entry.ArchiveName,
			ArchiveBytes:     *entry.ArchiveBytes,
			ArchiveSha256:    entry.ArchiveSha256,
			DownloadURL:      dlURL.String(),
			UpdatedAt:        strings.TrimSpace(entry.UpdatedAt),
			Status:           "not_downloaded",
			InstalledDigests: []string{},
		}
		seenKeys[entry.Key] = true
		seenTargets[targetKey] = true
		bundles = append(bundles, item)
		byKey[entry.Key] = item
	}

	return &cachedRemoteIndex{
		sourceURL:   indexURL.String(),
		sourceName:  sourceName,
		releaseTag:  strings.TrimSpace(doc.ReleaseTag),
		generatedAt: strings.TrimSpace(doc.GeneratedAt),
		fetchedAt:   time.Now().UTC(),
		allowHTTP:   allowHTTP,
		bundles:     bundles,
		byKey:       byKey,
	}, nil
}

func (s *Store) annotateRemoteCatalog(ctx context.Context, snap *cachedRemoteIndex) (RemoteResourceCatalog, error) {
	localBundles, err := s.list(ctx)
	if err != nil {
		return RemoteResourceCatalog{}, err
	}
	byTarget := make(map[string][]string, len(localBundles))
	for _, b := range localBundles {
		k := targetTuple(b.AppID, b.Version, b.OS, b.OSVersion, b.Arch)
		byTarget[k] = append(byTarget[k], b.Digest)
	}
	for k := range byTarget {
		slices.Sort(byTarget[k])
	}

	out := make([]RemoteResource, len(snap.bundles))
	for i, item := range snap.bundles {
		k := targetTuple(item.AppID, item.Version, item.OS, item.OSVersion, item.Arch)
		digests := slices.Clone(byTarget[k])
		if digests == nil {
			digests = []string{}
		}
		item.InstalledDigests = digests
		switch {
		case slices.Contains(digests, item.ManifestDigest):
			item.Status = "up_to_date"
		case len(digests) > 0:
			item.Status = "update_available"
		default:
			item.Status = "not_downloaded"
		}
		out[i] = item
	}

	return RemoteResourceCatalog{
		SourceURL:   snap.sourceURL,
		SourceName:  snap.sourceName,
		ReleaseTag:  snap.releaseTag,
		GeneratedAt: snap.generatedAt,
		FetchedAt:   snap.fetchedAt.Format(time.RFC3339),
		Bundles:     out,
	}, nil
}

func isFault(err error, dst **rpc.Fault) bool {
	return errors.As(err, dst)
}
