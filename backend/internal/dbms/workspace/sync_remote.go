package workspace

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"path"
	"slices"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	defaultRemoteSnapshotName = "relaydock-workspace.rdws"
	remoteSyncHTTPTimeout     = 45 * time.Second
)

// SyncConfigGet implements db.workspace.syncConfig.get.
func (s *Service) SyncConfigGet(ctx context.Context) (state.DbWorkspaceSyncConfig, error) {
	return s.store.GetDbWorkspaceSyncConfig(ctx)
}

// SyncConfigSave implements db.workspace.syncConfig.save.
func (s *Service) SyncConfigSave(ctx context.Context, params SyncConfigSaveParams) (state.DbWorkspaceSyncConfig, error) {
	mode := strings.ToLower(strings.TrimSpace(params.Config.Mode))
	if !state.ValidDbWorkspaceSyncMode(mode) {
		return state.DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "工作区同步模式无效，仅支持 disabled/git_dir/webdav/s3")
	}

	var gitDir string
	if mode == state.DbWorkspaceSyncModeGitDir {
		if strings.TrimSpace(params.DirToken) != "" {
			validated, err := s.validateGitSyncDir(params.DirToken)
			if err != nil {
				return state.DbWorkspaceSyncConfig{}, err
			}
			gitDir = validated
		} else {
			existing, err := s.store.GetDbWorkspaceSyncConfig(ctx)
			if err != nil {
				return state.DbWorkspaceSyncConfig{}, err
			}
			if strings.TrimSpace(existing.GitDir) == "" {
				return state.DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "Git/本地目录同步模式必须通过目录选择器授权目标目录（dirToken）")
			}
			validated, err := s.validateGitSyncDir(existing.GitDir)
			if err != nil {
				return state.DbWorkspaceSyncConfig{}, err
			}
			gitDir = validated
		}
	} else if strings.TrimSpace(params.DirToken) != "" {
		return state.DbWorkspaceSyncConfig{}, rpc.Error("BAD_PARAMS", "仅 git_dir 同步模式允许传入 dirToken")
	}
	encryptRemote := true
	if params.Config.EncryptRemote != nil {
		encryptRemote = *params.Config.EncryptRemote
	}
	includeSecrets := false
	if params.Config.IncludeSecrets != nil {
		includeSecrets = *params.Config.IncludeSecrets
	}

	cfg := state.DbWorkspaceSyncConfig{
		Mode:           mode,
		GitDir:         gitDir,
		WebDAVURL:      params.Config.WebDAVURL,
		WebDAVUser:     params.Config.WebDAVUser,
		S3Endpoint:     params.Config.S3Endpoint,
		S3Region:       params.Config.S3Region,
		S3Bucket:       params.Config.S3Bucket,
		S3Prefix:       params.Config.S3Prefix,
		S3AccessKey:    params.Config.S3AccessKey,
		EncryptRemote:  encryptRemote,
		IncludeSecrets: includeSecrets,
	}

	var stagedRefs []string
	discardStaged := func() {
		for _, r := range stagedRefs {
			s.store.DiscardStagedSecret(r)
		}
	}

	var authPatch state.SecretPatch
	if params.ClearAuthSecret {
		authPatch = state.SecretPatch{Mode: state.SecretClear}
	} else if params.AuthSecret != "" {
		p, sr, _, err := s.stageSecretWithFallback(
			state.SecretOwnerDbWorkspaceSync, state.DbWorkspaceSyncOwnerID, state.SecretSlotWorkspaceAuth, params.AuthSecret,
		)
		if err != nil {
			discardStaged()
			return state.DbWorkspaceSyncConfig{}, err
		}
		if sr != "" {
			stagedRefs = append(stagedRefs, sr)
		}
		authPatch = p
	}

	var passPatch state.SecretPatch
	if params.ClearPassphrase {
		passPatch = state.SecretPatch{Mode: state.SecretClear}
	} else if params.Passphrase != "" {
		if len([]rune(params.Passphrase)) < MinPassphraseLen || strings.TrimSpace(params.Passphrase) == "" {
			discardStaged()
			return state.DbWorkspaceSyncConfig{}, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "远端同步加密口令长度至少为 8 位")
		}
		p, sr, _, err := s.stageSecretWithFallback(
			state.SecretOwnerDbWorkspaceSync, state.DbWorkspaceSyncOwnerID, state.SecretSlotWorkspacePassphrase, params.Passphrase,
		)
		if err != nil {
			discardStaged()
			return state.DbWorkspaceSyncConfig{}, err
		}
		if sr != "" {
			stagedRefs = append(stagedRefs, sr)
		}
		passPatch = p
	}

	saved, err := s.store.SaveDbWorkspaceSyncConfig(ctx, cfg, authPatch, passPatch)
	if err != nil {
		discardStaged()
		return state.DbWorkspaceSyncConfig{}, err
	}
	return saved, nil
}

// SyncRun implements db.workspace.syncRun for git_dir, webdav, and s3 modes.
func (s *Service) SyncRun(ctx context.Context, params SyncRunParams) (SyncRunResult, error) {
	direction := strings.ToLower(strings.TrimSpace(params.Direction))
	switch direction {
	case "push", "pull", "status":
	default:
		return SyncRunResult{}, rpc.Error("BAD_PARAMS", "同步方向无效，仅支持 push/pull/status")
	}
	params.Direction = direction

	policy := strings.ToLower(strings.TrimSpace(params.ConflictPolicy))
	if policy == "" {
		policy = "skip"
	}
	if !validConflictPolicy(policy) {
		return SyncRunResult{}, rpc.Error("BAD_PARAMS", "冲突策略无效，仅支持 skip/overwrite/rename")
	}

	cfg, err := s.store.GetDbWorkspaceSyncConfig(ctx)
	if err != nil {
		return SyncRunResult{}, err
	}

	switch cfg.Mode {
	case state.DbWorkspaceSyncModeDisabled, "":
		return SyncRunResult{}, rpc.Error("BAD_PARAMS", "工作区同步尚未启用，请先配置 Git 目录、WebDAV 或 S3 同步")
	case state.DbWorkspaceSyncModeGitDir:
		return s.runGitDirSync(ctx, cfg, params, policy)
	case state.DbWorkspaceSyncModeWebDAV:
		return s.runWebDAVSync(ctx, cfg, params, policy)
	case state.DbWorkspaceSyncModeS3:
		return s.runS3Sync(ctx, cfg, params, policy)
	default:
		return SyncRunResult{}, rpc.Error("BAD_PARAMS", "不支持的工作区同步模式")
	}
}

func newRemoteSyncHTTPClient() *http.Client {
	return &http.Client{
		Timeout: remoteSyncHTTPTimeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
}

func (s *Service) readSyncSecretOptional(ref string) (string, error) {
	if ref == "" {
		return "", nil
	}
	return s.store.ReadSecret(ref)
}

func (s *Service) resolveRemotePassphrase(cfg state.DbWorkspaceSyncConfig) (string, bool, error) {
	encrypt := cfg.EncryptRemote || cfg.IncludeSecrets
	if !encrypt {
		if cfg.PassphraseRef != "" {
			if p, err := s.store.ReadSecret(cfg.PassphraseRef); err == nil && strings.TrimSpace(p) != "" {
				return p, true, nil
			}
		}
		return "", false, nil
	}
	if cfg.PassphraseRef == "" {
		return "", true, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "远端同步已开启端到端加密，请先在同步配置中设置至少 8 位的加密口令")
	}
	pass, err := s.store.ReadSecret(cfg.PassphraseRef)
	if err != nil || len([]rune(pass)) < MinPassphraseLen {
		return "", true, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "远端同步加密口令缺失或无效，请重新配置至少 8 位的加密口令")
	}
	return pass, true, nil
}

// --- WebDAV sync (PROPFIND / GET / PUT + Basic/Bearer + Argon2id+AES-256-GCM .rdws) ---

func buildWebDAVSnapshotURL(baseURL string) (string, string, error) {
	u, err := url.Parse(strings.TrimSpace(baseURL))
	if err != nil || u == nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", "", rpc.Error("BAD_PARAMS", "WebDAV 地址无效")
	}
	if strings.HasSuffix(strings.ToLower(u.Path), ".rdws") {
		return u.String(), path.Base(u.Path), nil
	}
	u.Path = strings.TrimRight(u.Path, "/") + "/" + defaultRemoteSnapshotName
	return u.String(), defaultRemoteSnapshotName, nil
}

func applyWebDAVAuth(req *http.Request, user, secret string) {
	if secret == "" && user == "" {
		return
	}
	if strings.TrimSpace(user) != "" {
		req.SetBasicAuth(strings.TrimSpace(user), secret)
	} else if secret != "" {
		req.Header.Set("Authorization", "Bearer "+secret)
	}
}

func (s *Service) runWebDAVSync(ctx context.Context, cfg state.DbWorkspaceSyncConfig, params SyncRunParams, policy string) (SyncRunResult, error) {
	targetURL, fileName, err := buildWebDAVSnapshotURL(cfg.WebDAVURL)
	if err != nil {
		return SyncRunResult{}, err
	}
	authSecret, err := s.readSyncSecretOptional(cfg.AuthSecretRef)
	if err != nil {
		return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "无法读取 WebDAV 认证凭据，请重新配置")
	}
	client := newRemoteSyncHTTPClient()
	now := time.Now().UTC().Format(time.RFC3339)

	switch params.Direction {
	case "status":
		req, err := http.NewRequestWithContext(ctx, "PROPFIND", targetURL, nil)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "构建 WebDAV PROPFIND 请求失败")
		}
		req.Header.Set("Depth", "0")
		applyWebDAVAuth(req, cfg.WebDAVUser, authSecret)
		resp, err := client.Do(req)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "连接 WebDAV 服务失败，请检查地址与网络连通性")
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 256*1024))
		resp.Body.Close()

		// Fallback to HEAD if server disables PROPFIND on leaf object
		if resp.StatusCode == http.StatusMethodNotAllowed {
			hReq, _ := http.NewRequestWithContext(ctx, http.MethodHead, targetURL, nil)
			applyWebDAVAuth(hReq, cfg.WebDAVUser, authSecret)
			hResp, hErr := client.Do(hReq)
			if hErr != nil {
				return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "WebDAV 状态探测失败")
			}
			_, _ = io.Copy(io.Discard, io.LimitReader(hResp.Body, 64*1024))
			hResp.Body.Close()
			resp = hResp
		}

		if resp.StatusCode == http.StatusNotFound {
			return SyncRunResult{
				Direction:    "status",
				Mode:         state.DbWorkspaceSyncModeWebDAV,
				Summary:      "WebDAV 远端尚无工作区快照，可执行推送创建初始快照",
				FilesChanged: []string{},
				Conflicts:    []ImportConflict{},
				SyncedAt:     now,
				Warnings:     []string{},
			}, nil
		}
		if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("WebDAV 鉴权失败（HTTP %d）", resp.StatusCode))
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("WebDAV 状态探测失败（HTTP %d）", resp.StatusCode))
		}
		return SyncRunResult{
			Direction:    "status",
			Mode:         state.DbWorkspaceSyncModeWebDAV,
			Summary:      fmt.Sprintf("WebDAV 远端快照 %s 可用（HTTP %d）", fileName, resp.StatusCode),
			FilesChanged: []string{fileName},
			Conflicts:    []ImportConflict{},
			SyncedAt:     now,
			Warnings:     []string{},
		}, nil

	case "push":
		pass, encrypt, pErr := s.resolveRemotePassphrase(cfg)
		if pErr != nil {
			return SyncRunResult{}, pErr
		}
		payload, err := s.buildSnapshot(ctx, resolveExportScope(nil), cfg.IncludeSecrets)
		if err != nil {
			return SyncRunResult{}, err
		}
		defer func() {
			if payload.Secrets != nil {
				payload.Secrets.clearAll()
			}
		}()
		raw, encrypted, err := sealRDWS(payload, pass, encrypt)
		if err != nil {
			return SyncRunResult{}, err
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL, bytes.NewReader(raw))
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "构建 WebDAV PUT 请求失败")
		}
		req.Header.Set("Content-Type", "application/json")
		applyWebDAVAuth(req, cfg.WebDAVUser, authSecret)
		resp, err := client.Do(req)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "上传工作区快照到 WebDAV 失败")
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("WebDAV 写入失败（HTTP %d）", resp.StatusCode))
		}

		encLabel := "未加密"
		if encrypted {
			encLabel = "端到端加密"
		}
		summary := fmt.Sprintf("已将%s工作区快照推送至 WebDAV（%s，%d 字节）", encLabel, fileName, len(raw))
		_, _ = s.store.UpdateDbWorkspaceSyncStatus(ctx, now, summary)
		return SyncRunResult{
			Direction:    "push",
			Mode:         state.DbWorkspaceSyncModeWebDAV,
			Summary:      summary,
			FilesChanged: []string{fileName},
			Conflicts:    []ImportConflict{},
			SyncedAt:     now,
			Warnings:     []string{},
		}, nil

	case "pull":
		pass, _, pErr := s.resolveRemotePassphrase(cfg)
		if pErr != nil && cfg.EncryptRemote {
			return SyncRunResult{}, pErr
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "构建 WebDAV GET 请求失败")
		}
		applyWebDAVAuth(req, cfg.WebDAVUser, authSecret)
		resp, err := client.Do(req)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "从 WebDAV 下载工作区快照失败")
		}
		body, rErr := io.ReadAll(io.LimitReader(resp.Body, MaxWorkspaceFileBytes+1))
		resp.Body.Close()
		if rErr != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "读取 WebDAV 快照数据失败")
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("从 WebDAV 拉取快照失败（HTTP %d）", resp.StatusCode))
		}
		if int64(len(body)) > MaxWorkspaceFileBytes {
			return SyncRunResult{}, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "WebDAV 远端工作区快照超出 64 MiB 限制")
		}

		_, payload, err := openRDWS(body, pass)
		if err != nil {
			return SyncRunResult{}, err
		}
		defer func() {
			if payload.Secrets != nil {
				payload.Secrets.clearAll()
			}
		}()
		conflicts, err := s.computeConflicts(ctx, payload)
		if err != nil {
			return SyncRunResult{}, err
		}
		applied, err := s.applyPayload(ctx, payload, policy, cfg.IncludeSecrets)
		if err != nil {
			return SyncRunResult{}, err
		}
		summary := fmt.Sprintf("已从 WebDAV 拉取并合并快照 %s（导入连接 %d 个、查询 %d 个、模型 %d 个）",
			fileName, applied.Imported.Connections, applied.Imported.SavedQueries, applied.Imported.Models)
		_, _ = s.store.UpdateDbWorkspaceSyncStatus(ctx, now, summary)
		return SyncRunResult{
			Direction:    "pull",
			Mode:         state.DbWorkspaceSyncModeWebDAV,
			Summary:      summary,
			FilesChanged: []string{fileName},
			Conflicts:    conflicts,
			SyncedAt:     now,
			Warnings:     applied.Warnings,
		}, nil

	default:
		return SyncRunResult{}, rpc.Error("BAD_PARAMS", "同步方向无效")
	}
}

// --- S3 sync (HEAD / GET / PUT + AWS SigV4 HMAC-SHA256 + Argon2id+AES-256-GCM .rdws) ---

func buildS3ObjectURL(cfg state.DbWorkspaceSyncConfig) (targetURL, objectKey, region string, err error) {
	bucket := strings.TrimSpace(cfg.S3Bucket)
	if bucket == "" {
		return "", "", "", rpc.Error("BAD_PARAMS", "S3 同步缺少存储桶名称")
	}
	region = strings.TrimSpace(cfg.S3Region)
	if region == "" {
		region = "us-east-1"
	}
	prefix := strings.Trim(strings.TrimSpace(cfg.S3Prefix), "/")
	if prefix == "" {
		objectKey = defaultRemoteSnapshotName
	} else if strings.HasSuffix(strings.ToLower(prefix), ".rdws") {
		objectKey = prefix
	} else {
		objectKey = prefix + "/" + defaultRemoteSnapshotName
	}

	var base *url.URL
	if ep := strings.TrimSpace(cfg.S3Endpoint); ep != "" {
		base, err = url.Parse(ep)
		if err != nil || base == nil || base.Host == "" || (base.Scheme != "http" && base.Scheme != "https") {
			return "", "", "", rpc.Error("BAD_PARAMS", "S3 端点地址无效")
		}
	} else {
		base, _ = url.Parse(fmt.Sprintf("https://s3.%s.amazonaws.com", region))
	}

	basePath := strings.TrimRight(base.Path, "/")
	keySegments := strings.Split(objectKey, "/")
	escapedSegs := make([]string, len(keySegments))
	for i, seg := range keySegments {
		escapedSegs[i] = awsURIEncode(seg, true)
	}
	escapedBucket := awsURIEncode(bucket, true)
	fullPath := basePath + "/" + escapedBucket + "/" + strings.Join(escapedSegs, "/")
	u := *base
	u.Path = fullPath
	u.RawPath = fullPath
	return u.String(), objectKey, region, nil
}

// awsURIEncode implements RFC 3986 percent-encoding required by AWS Signature Version 4.
func awsURIEncode(s string, encodeSlash bool) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') ||
			c == '_' || c == '-' || c == '~' || c == '.' || (!encodeSlash && c == '/') {
			b.WriteByte(c)
		} else {
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}

func hmacSHA256(key, data []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(data)
	return mac.Sum(nil)
}

// SignS3Request signs an HTTP request using AWS Signature Version 4 (HMAC-SHA256).
func SignS3Request(req *http.Request, accessKey, secretKey, region string, payload []byte, now time.Time) {
	nowUTC := now.UTC()
	amzDate := nowUTC.Format("20060102T150405Z")
	dateStamp := nowUTC.Format("20060102")
	payloadHash := sha256Hex(payload)

	req.Header.Set("X-Amz-Date", amzDate)
	req.Header.Set("X-Amz-Content-Sha256", payloadHash)
	if req.Host == "" {
		req.Host = req.URL.Host
	}

	canonicalURI := req.URL.EscapedPath()
	if canonicalURI == "" {
		canonicalURI = "/"
	}

	// Canonical query string (sorted by parameter name, then value)
	q := req.URL.Query()
	var qPairs []string
	for k, vals := range q {
		for _, v := range vals {
			qPairs = append(qPairs, awsURIEncode(k, true)+"="+awsURIEncode(v, true))
		}
	}
	slices.Sort(qPairs)
	canonicalQuery := strings.Join(qPairs, "&")

	canonicalHeaders := fmt.Sprintf("host:%s\nx-amz-content-sha256:%s\nx-amz-date:%s\n",
		strings.ToLower(req.Host), payloadHash, amzDate)
	signedHeaders := "host;x-amz-content-sha256;x-amz-date"

	canonicalRequest := strings.Join([]string{
		req.Method,
		canonicalURI,
		canonicalQuery,
		canonicalHeaders,
		signedHeaders,
		payloadHash,
	}, "\n")

	credentialScope := fmt.Sprintf("%s/%s/s3/aws4_request", dateStamp, region)
	stringToSign := strings.Join([]string{
		"AWS4-HMAC-SHA256",
		amzDate,
		credentialScope,
		sha256Hex([]byte(canonicalRequest)),
	}, "\n")

	kSecret := []byte("AWS4" + secretKey)
	defer clear(kSecret)
	kDate := hmacSHA256(kSecret, []byte(dateStamp))
	kRegion := hmacSHA256(kDate, []byte(region))
	kService := hmacSHA256(kRegion, []byte("s3"))
	kSigning := hmacSHA256(kService, []byte("aws4_request"))
	signature := hex.EncodeToString(hmacSHA256(kSigning, []byte(stringToSign)))

	authHeader := fmt.Sprintf("AWS4-HMAC-SHA256 Credential=%s/%s, SignedHeaders=%s, Signature=%s",
		accessKey, credentialScope, signedHeaders, signature)
	req.Header.Set("Authorization", authHeader)
}

func (s *Service) runS3Sync(ctx context.Context, cfg state.DbWorkspaceSyncConfig, params SyncRunParams, policy string) (SyncRunResult, error) {
	targetURL, objectKey, region, err := buildS3ObjectURL(cfg)
	if err != nil {
		return SyncRunResult{}, err
	}
	accessKey := strings.TrimSpace(cfg.S3AccessKey)
	secretKey, err := s.readSyncSecretOptional(cfg.AuthSecretRef)
	if err != nil {
		return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "无法读取 S3 Secret Key，请重新配置")
	}
	if accessKey == "" || secretKey == "" {
		return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "S3 同步缺少 Access Key 或 Secret Key")
	}

	client := newRemoteSyncHTTPClient()
	nowTime := time.Now().UTC()
	now := nowTime.Format(time.RFC3339)

	switch params.Direction {
	case "status":
		req, err := http.NewRequestWithContext(ctx, http.MethodHead, targetURL, nil)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "构建 S3 HEAD 请求失败")
		}
		SignS3Request(req, accessKey, secretKey, region, nil, nowTime)
		resp, err := client.Do(req)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "连接 S3 端点失败，请检查地址与网络连通性")
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
		resp.Body.Close()

		if resp.StatusCode == http.StatusNotFound {
			return SyncRunResult{
				Direction:    "status",
				Mode:         state.DbWorkspaceSyncModeS3,
				Summary:      fmt.Sprintf("S3 桶 %s 中尚无工作区快照 %s，可执行推送创建", cfg.S3Bucket, objectKey),
				FilesChanged: []string{},
				Conflicts:    []ImportConflict{},
				SyncedAt:     now,
				Warnings:     []string{},
			}, nil
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("S3 对象状态查询失败（HTTP %d）", resp.StatusCode))
		}
		return SyncRunResult{
			Direction:    "status",
			Mode:         state.DbWorkspaceSyncModeS3,
			Summary:      fmt.Sprintf("S3 远端快照 s3://%s/%s 可用（ETag=%s）", cfg.S3Bucket, objectKey, strings.Trim(resp.Header.Get("ETag"), `"`)),
			FilesChanged: []string{objectKey},
			Conflicts:    []ImportConflict{},
			SyncedAt:     now,
			Warnings:     []string{},
		}, nil

	case "push":
		pass, encrypt, pErr := s.resolveRemotePassphrase(cfg)
		if pErr != nil {
			return SyncRunResult{}, pErr
		}
		payload, err := s.buildSnapshot(ctx, resolveExportScope(nil), cfg.IncludeSecrets)
		if err != nil {
			return SyncRunResult{}, err
		}
		defer func() {
			if payload.Secrets != nil {
				payload.Secrets.clearAll()
			}
		}()
		raw, encrypted, err := sealRDWS(payload, pass, encrypt)
		if err != nil {
			return SyncRunResult{}, err
		}

		req, err := http.NewRequestWithContext(ctx, http.MethodPut, targetURL, bytes.NewReader(raw))
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "构建 S3 PUT 请求失败")
		}
		req.Header.Set("Content-Type", "application/json")
		SignS3Request(req, accessKey, secretKey, region, raw, nowTime)
		resp, err := client.Do(req)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "上传工作区快照到 S3 失败")
		}
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64*1024))
		resp.Body.Close()
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("S3 写入失败（HTTP %d）", resp.StatusCode))
		}

		encLabel := "未加密"
		if encrypted {
			encLabel = "端到端加密"
		}
		summary := fmt.Sprintf("已将%s工作区快照推送至 s3://%s/%s（%d 字节）", encLabel, cfg.S3Bucket, objectKey, len(raw))
		_, _ = s.store.UpdateDbWorkspaceSyncStatus(ctx, now, summary)
		return SyncRunResult{
			Direction:    "push",
			Mode:         state.DbWorkspaceSyncModeS3,
			Summary:      summary,
			FilesChanged: []string{objectKey},
			Conflicts:    []ImportConflict{},
			SyncedAt:     now,
			Warnings:     []string{},
		}, nil

	case "pull":
		pass, _, pErr := s.resolveRemotePassphrase(cfg)
		if pErr != nil && cfg.EncryptRemote {
			return SyncRunResult{}, pErr
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "构建 S3 GET 请求失败")
		}
		SignS3Request(req, accessKey, secretKey, region, nil, nowTime)
		resp, err := client.Do(req)
		if err != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "从 S3 下载工作区快照失败")
		}
		body, rErr := io.ReadAll(io.LimitReader(resp.Body, MaxWorkspaceFileBytes+1))
		resp.Body.Close()
		if rErr != nil {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "读取 S3 快照数据失败")
		}
		if resp.StatusCode < 200 || resp.StatusCode >= 300 {
			return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("从 S3 拉取快照失败（HTTP %d）", resp.StatusCode))
		}
		if int64(len(body)) > MaxWorkspaceFileBytes {
			return SyncRunResult{}, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "S3 远端工作区快照超出 64 MiB 限制")
		}

		_, payload, err := openRDWS(body, pass)
		if err != nil {
			return SyncRunResult{}, err
		}
		defer func() {
			if payload.Secrets != nil {
				payload.Secrets.clearAll()
			}
		}()
		conflicts, err := s.computeConflicts(ctx, payload)
		if err != nil {
			return SyncRunResult{}, err
		}
		applied, err := s.applyPayload(ctx, payload, policy, cfg.IncludeSecrets)
		if err != nil {
			return SyncRunResult{}, err
		}
		summary := fmt.Sprintf("已从 s3://%s/%s 拉取并合并工作区（导入连接 %d 个、查询 %d 个、模型 %d 个）",
			cfg.S3Bucket, objectKey, applied.Imported.Connections, applied.Imported.SavedQueries, applied.Imported.Models)
		_, _ = s.store.UpdateDbWorkspaceSyncStatus(ctx, now, summary)
		return SyncRunResult{
			Direction:    "pull",
			Mode:         state.DbWorkspaceSyncModeS3,
			Summary:      summary,
			FilesChanged: []string{objectKey},
			Conflicts:    conflicts,
			SyncedAt:     now,
			Warnings:     applied.Warnings,
		}, nil

	default:
		return SyncRunResult{}, rpc.Error("BAD_PARAMS", "同步方向无效")
	}
}
