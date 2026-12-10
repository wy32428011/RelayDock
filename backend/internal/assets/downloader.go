package assets

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxDownloadBatch   = 128
	maxDownloadHistory = 256
	downloadProgressHz = 150 * time.Millisecond
)

type DownloadTask struct {
	ID              string   `json:"id"`
	Key             string   `json:"key"`
	AppID           string   `json:"appId"`
	Version         string   `json:"version"`
	OS              string   `json:"os"`
	OSVersion       string   `json:"osVersion"`
	Arch            string   `json:"arch"`
	ManifestDigest  string   `json:"manifestDigest"`
	ArchiveName     string   `json:"archiveName"`
	State           string   `json:"state"`
	Stage           string   `json:"stage"`
	DownloadedBytes int64    `json:"downloadedBytes"`
	TotalBytes      int64    `json:"totalBytes"`
	Percent         int      `json:"percent"`
	Message         string   `json:"message"`
	ReplaceOld      bool     `json:"replaceOld"`
	ReplacedDigests []string `json:"replacedDigests,omitempty"`
	ErrorCode       string   `json:"errorCode,omitempty"`
	CreatedAt       string   `json:"createdAt"`
	UpdatedAt       string   `json:"updatedAt"`
	Seq             int64    `json:"seq"`
}

type downloadJob struct {
	entry     RemoteResource
	allowHTTP bool
	ctx       context.Context
	cancel    context.CancelFunc
	task      DownloadTask
}

func isActiveDownloadState(state string) bool {
	return state == "queued" || state == "downloading" || state == "verifying" || state == "committing"
}

func archiveSuffix(name string) string {
	lower := strings.ToLower(name)
	switch {
	case strings.HasSuffix(lower, ".tar.gz"):
		return ".tar.gz"
	case strings.HasSuffix(lower, ".tgz"):
		return ".tgz"
	default:
		return ".zip"
	}
}

func nowRFC3339() string {
	return time.Now().UTC().Format(time.RFC3339)
}

func (s *Store) emitDownloadEvent(topic string, task DownloadTask) {
	s.mu.Lock()
	emit := s.emit
	s.mu.Unlock()
	if emit != nil {
		emit(rpc.Event{
			V:      rpc.Version,
			Type:   "event",
			Topic:  topic,
			TaskID: task.ID,
			Seq:    task.Seq,
			Data:   task,
		})
	}
}

func (s *Store) startDownloads(ctx context.Context, keys []string, replaceOld bool) ([]DownloadTask, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if len(keys) == 0 || len(keys) > maxDownloadBatch {
		return nil, rpc.Error("BAD_PARAMS", "请至少选择 1 个离线资源，单次最多排队 128 个")
	}
	dedupKeys := make([]string, 0, len(keys))
	seen := make(map[string]bool, len(keys))
	for _, k := range keys {
		if !resourceKeyPattern.MatchString(k) {
			return nil, rpc.Error("BAD_PARAMS", "包含无效的离线资源标识")
		}
		if !seen[k] {
			seen[k] = true
			dedupKeys = append(dedupKeys, k)
		}
	}

	// Ensure remote catalog has all requested keys; refresh once if missing.
	entries, allowHTTP, err := s.lookupRemoteEntries(dedupKeys)
	if err != nil {
		if _, fetchErr := s.listRemote(ctx, false); fetchErr != nil {
			return nil, fetchErr
		}
		entries, allowHTTP, err = s.lookupRemoteEntries(dedupKeys)
		if err != nil {
			return nil, err
		}
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return nil, rpc.Error("CORE_UNAVAILABLE", "资源服务正在关闭")
	}
	result := make([]DownloadTask, 0, len(entries))
	toEmit := make([]DownloadTask, 0, len(entries))

	for _, entry := range entries {
		// Reuse any already queued/running job for the exact same key.
		var existing *downloadJob
		for _, id := range s.dlOrder {
			if candidate := s.dlTasks[id]; candidate != nil && candidate.entry.Key == entry.Key && isActiveDownloadState(candidate.task.State) {
				existing = candidate
				break
			}
		}
		if existing != nil {
			result = append(result, existing.task)
			continue
		}

		ts := nowRFC3339()
		jctx, jcancel := context.WithCancel(s.dlCtx)
		job := &downloadJob{
			entry:     entry,
			allowHTTP: allowHTTP,
			ctx:       jctx,
			cancel:    jcancel,
			task: DownloadTask{
				ID:             "dl-" + rpc.ID()[:16],
				Key:            entry.Key,
				AppID:          entry.AppID,
				Version:        entry.Version,
				OS:             entry.OS,
				OSVersion:      entry.OSVersion,
				Arch:           entry.Arch,
				ManifestDigest: entry.ManifestDigest,
				ArchiveName:    entry.ArchiveName,
				State:          "queued",
				Stage:          "queued",
				TotalBytes:     entry.ArchiveBytes,
				Percent:        0,
				Message:        "已加入下载队列，等待开始…",
				ReplaceOld:     replaceOld,
				CreatedAt:      ts,
				UpdatedAt:      ts,
				Seq:            1,
			},
		}
		s.dlTasks[job.task.ID] = job
		s.dlOrder = append(s.dlOrder, job.task.ID)
		s.dlQueue = append(s.dlQueue, job)
		s.trimDownloadHistoryLocked()
		result = append(result, job.task)
		toEmit = append(toEmit, job.task)
	}
	s.ensureWorkerLocked()
	s.mu.Unlock()

	for _, task := range toEmit {
		s.emitDownloadEvent("resource.download.state", task)
	}
	select {
	case s.dlWake <- struct{}{}:
	default:
	}
	return result, nil
}

func (s *Store) lookupRemoteEntries(keys []string) ([]RemoteResource, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.remoteCache == nil {
		return nil, false, rpc.Error("RESOURCE_NOT_FOUND", "尚未加载在线离线资源目录")
	}
	entries := make([]RemoteResource, 0, len(keys))
	for _, k := range keys {
		entry, ok := s.remoteCache.byKey[k]
		if !ok {
			return nil, false, rpc.Error("RESOURCE_NOT_FOUND", "在线离线资源目录中未找到所选条目，请刷新目录")
		}
		entries = append(entries, entry)
	}
	return entries, s.remoteCache.allowHTTP, nil
}

func (s *Store) listDownloads() []DownloadTask {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]DownloadTask, 0, len(s.dlOrder))
	// Return newest first for convenient UI display.
	for i := len(s.dlOrder) - 1; i >= 0; i-- {
		if j := s.dlTasks[s.dlOrder[i]]; j != nil {
			t := j.task
			t.ReplacedDigests = slices.Clone(t.ReplacedDigests)
			out = append(out, t)
		}
	}
	return out
}

func (s *Store) cancelDownload(taskID string) error {
	s.mu.Lock()
	j := s.dlTasks[taskID]
	if j == nil {
		s.mu.Unlock()
		return rpc.Error("RESOURCE_NOT_FOUND", "找不到指定的离线资源下载任务")
	}
	if !isActiveDownloadState(j.task.State) {
		s.mu.Unlock()
		return nil
	}
	if j.task.State == "queued" {
		for i, waiting := range s.dlQueue {
			if waiting == j {
				copy(s.dlQueue[i:], s.dlQueue[i+1:])
				s.dlQueue[len(s.dlQueue)-1] = nil
				s.dlQueue = s.dlQueue[:len(s.dlQueue)-1]
				break
			}
		}
		j.cancel()
		j.task.State = "cancelled"
		j.task.Stage = "cancelled"
		j.task.Message = "已在队列中取消下载"
		j.task.ErrorCode = "CANCELLED"
		j.task.UpdatedAt = nowRFC3339()
		j.task.Seq++
		snapshot := j.task
		s.mu.Unlock()
		s.emitDownloadEvent("resource.download.state", snapshot)
		return nil
	}
	j.cancel()
	s.mu.Unlock()
	return nil
}

func (s *Store) clearFinishedDownloads() {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := make([]string, 0, len(s.dlOrder))
	for _, id := range s.dlOrder {
		j := s.dlTasks[id]
		if j != nil && isActiveDownloadState(j.task.State) {
			kept = append(kept, id)
		} else {
			delete(s.dlTasks, id)
		}
	}
	s.dlOrder = kept
}

func (s *Store) trimDownloadHistoryLocked() {
	if len(s.dlOrder) <= maxDownloadHistory {
		return
	}
	kept := make([]string, 0, len(s.dlOrder))
	drop := len(s.dlOrder) - maxDownloadHistory
	for _, id := range s.dlOrder {
		j := s.dlTasks[id]
		if drop > 0 && j != nil && !isActiveDownloadState(j.task.State) {
			delete(s.dlTasks, id)
			drop--
			continue
		}
		kept = append(kept, id)
	}
	s.dlOrder = kept
}

func (s *Store) ensureWorkerLocked() {
	if s.dlWorkerStarted {
		return
	}
	s.dlWorkerStarted = true
	s.dlWg.Add(1)
	go s.downloadWorker()
}

func (s *Store) downloadWorker() {
	defer s.dlWg.Done()
	for {
		s.mu.Lock()
		if s.closed {
			s.mu.Unlock()
			return
		}
		if len(s.dlQueue) == 0 {
			s.mu.Unlock()
			select {
			case <-s.dlCtx.Done():
				return
			case <-s.dlWake:
				continue
			}
		}
		job := s.dlQueue[0]
		copy(s.dlQueue, s.dlQueue[1:])
		s.dlQueue[len(s.dlQueue)-1] = nil
		s.dlQueue = s.dlQueue[:len(s.dlQueue)-1]
		s.mu.Unlock()

		s.runDownloadJob(job)
	}
}

func (s *Store) updateDownloadJob(j *downloadJob, topic, state, stage string, downloaded, total int64, percent int, message, errCode string, replaced []string) {
	s.mu.Lock()
	j.task.State = state
	j.task.Stage = stage
	j.task.DownloadedBytes = downloaded
	if total > 0 {
		j.task.TotalBytes = total
	}
	j.task.Percent = percent
	j.task.Message = message
	j.task.ErrorCode = errCode
	if replaced != nil {
		j.task.ReplacedDigests = slices.Clone(replaced)
	}
	j.task.UpdatedAt = nowRFC3339()
	j.task.Seq++
	snapshot := j.task
	snapshot.ReplacedDigests = slices.Clone(snapshot.ReplacedDigests)
	s.mu.Unlock()
	s.emitDownloadEvent(topic, snapshot)
}

func (s *Store) failDownloadJob(j *downloadJob, err error) {
	if errors.Is(err, context.Canceled) || j.ctx.Err() != nil {
		s.updateDownloadJob(j, "resource.download.state", "cancelled", "cancelled", j.task.DownloadedBytes, j.task.TotalBytes, j.task.Percent, "已取消下载，临时文件已清理", "CANCELLED", nil)
		return
	}
	code := "RESOURCE_DOWNLOAD_FAILED"
	msg := "下载或校验离线资源失败，请检查网络连接和磁盘空间后重试"
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		code = fault.Code
		msg = fault.Message
	}
	s.updateDownloadJob(j, "resource.download.state", "failed", "failed", j.task.DownloadedBytes, j.task.TotalBytes, j.task.Percent, msg, code, nil)
}

func (s *Store) runDownloadJob(j *downloadJob) {
	defer j.cancel()
	ctx := j.ctx
	entry := j.entry
	target := Bundle{
		AppID:     entry.AppID,
		Version:   entry.Version,
		OS:        entry.OS,
		OSVersion: entry.OSVersion,
		Arch:      entry.Arch,
	}

	s.updateDownloadJob(j, "resource.download.state", "downloading", "checking", 0, entry.ArchiveBytes, 0, "正在核对本地缓存与空间配额…", "", nil)

	cache, err := s.openCache()
	if err != nil {
		s.failDownloadJob(j, err)
		return
	}
	defer cache.Close()

	// 1. Short-circuit if the exact manifestDigest is already verified in local cache.
	if _, statErr := cache.Lstat(entry.ManifestDigest); statErr == nil {
		if _, verifyErr := s.resolveCached(ctx, cache, entry.ManifestDigest, target); verifyErr == nil {
			replaced, skippedInUse := s.cleanupSuperseded(ctx, cache, target, entry.ManifestDigest, j.task.ReplaceOld)
			msg := "本地已存在相同摘要的离线资源，无需重复下载"
			if len(replaced) > 0 {
				msg = fmt.Sprintf("本地已存在最新版本，已清理 %d 个旧版本缓存", len(replaced))
			} else if skippedInUse > 0 {
				msg = "本地已存在最新版本（旧版本正被活动安装任务占用，已暂留）"
			}
			s.updateDownloadJob(j, "resource.download.state", "succeeded", "succeeded", entry.ArchiveBytes, entry.ArchiveBytes, 100, msg, "", replaced)
			return
		}
	}

	// 2. Pre-check cache quota before transferring large archives over the network.
	ids, err := cacheIDs(ctx, cache)
	if err != nil {
		s.failDownloadJob(j, err)
		return
	}
	reclaimBytes, reclaimCount := s.reclaimableForTarget(ctx, cache, ids, target, entry.ManifestDigest, j.task.ReplaceOld)
	if len(ids)-reclaimCount >= maxResources {
		s.failDownloadJob(j, rpc.Error("RESOURCE_LIMIT", "离线资源缓存已达到资源数量上限"))
		return
	}
	if err := s.checkQuotaWithReclaim(ctx, cache, ids, entry.UnpackedBytes, reclaimBytes); err != nil {
		s.failDownloadJob(j, err)
		return
	}

	// 3. Stream archive download to a temporary file inside cache while computing SHA-256.
	cfg, err := s.loadNetworkConfig(ctx)
	if err != nil {
		s.failDownloadJob(j, err)
		return
	}
	client, cleanup := s.newHTTPClient(cfg, 0, j.allowHTTP)
	defer cleanup()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, entry.DownloadURL, nil)
	if err != nil {
		s.failDownloadJob(j, rpc.Error("RESOURCE_DOWNLOAD_FAILED", "离线资源下载地址无效"))
		return
	}
	req.Header.Set("User-Agent", "RelayDock-Core")
	if err := attachAuthIfSameOrigin(req, cfg); err != nil {
		s.failDownloadJob(j, err)
		return
	}

	s.updateDownloadJob(j, "resource.download.state", "downloading", "downloading", 0, entry.ArchiveBytes, 0, fmt.Sprintf("正在下载 %s…", entry.ArchiveName), "", nil)
	resp, err := client.Do(req)
	if err != nil {
		s.failDownloadJob(j, err)
		return
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		s.failDownloadJob(j, rpc.Retry("RESOURCE_DOWNLOAD_FAILED", fmt.Sprintf("下载离线资源包失败（HTTP %d）", resp.StatusCode)))
		return
	}

	partName := ".download-" + j.task.ID + archiveSuffix(entry.ArchiveName)
	partFile, err := cache.OpenFile(partName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		s.failDownloadJob(j, rpc.Error("RESOURCE_STORAGE", "无法创建下载临时文件，请检查目录权限和磁盘空间"))
		return
	}
	defer func() { _ = cache.Remove(partName) }()

	hasher := sha256.New()
	buf := make([]byte, 128<<10)
	var downloaded int64
	lastEmit := time.Now()
	lastPct := -1
	maxExpected := entry.ArchiveBytes
	reader := io.LimitReader(cancellableReader{ctx: ctx, Reader: resp.Body}, maxExpected+1)

	for {
		nr, rerr := reader.Read(buf)
		if nr > 0 {
			chunk := buf[:nr]
			if _, werr := partFile.Write(chunk); werr != nil {
				_ = partFile.Close()
				s.failDownloadJob(j, rpc.Error("RESOURCE_IO", "写入离线资源临时文件失败，请检查磁盘空间"))
				return
			}
			_, _ = hasher.Write(chunk)
			downloaded += int64(nr)
			if downloaded > maxExpected {
				_ = partFile.Close()
				s.failDownloadJob(j, rpc.Error("RESOURCE_CHECKSUM_MISMATCH", "下载的离线资源包体积超出索引声明，已中止并丢弃"))
				return
			}
			pct := int(downloaded * 100 / max(maxExpected, 1))
			if pct > 99 {
				pct = 99
			}
			now := time.Now()
			if pct != lastPct && (now.Sub(lastEmit) >= downloadProgressHz || pct == 99) {
				lastEmit = now
				lastPct = pct
				s.updateDownloadJob(j, "resource.download.progress", "downloading", "downloading", downloaded, maxExpected, pct, fmt.Sprintf("正在下载 %s（%d%%）…", entry.ArchiveName, pct), "", nil)
			}
		}
		if errors.Is(rerr, io.EOF) {
			break
		}
		if rerr != nil {
			_ = partFile.Close()
			s.failDownloadJob(j, rerr)
			return
		}
	}
	if err := errors.Join(partFile.Sync(), partFile.Close()); err != nil {
		s.failDownloadJob(j, rpc.Error("RESOURCE_STORAGE", "刷新下载临时文件失败，请检查磁盘空间"))
		return
	}

	// 4. Verify archive size and SHA-256 before unpacking.
	s.updateDownloadJob(j, "resource.download.state", "verifying", "verifying", downloaded, maxExpected, 99, "下载完成，正在核验归档 SHA-256 与资源清单…", "", nil)
	actualHash := hex.EncodeToString(hasher.Sum(nil))
	if downloaded != entry.ArchiveBytes || actualHash != entry.ArchiveSha256 {
		s.failDownloadJob(j, rpc.Error("RESOURCE_CHECKSUM_MISMATCH", "下载的离线资源包大小或 SHA-256 与索引不一致，已丢弃临时文件"))
		return
	}

	// 5. Extract and run full manifest + per-file SHA-256 + APT Packages verification.
	partAbs := filepath.Join(s.cache, partName)
	stageDir, bundleRel, plan, err := s.stageArchive(ctx, cache, partAbs)
	if err != nil {
		s.failDownloadJob(j, err)
		return
	}
	defer func() { _ = cache.RemoveAll(stageDir) }()

	if plan.bundle.Digest != entry.ManifestDigest || !sameTarget(plan.bundle, target) {
		s.failDownloadJob(j, rpc.Error("RESOURCE_CHECKSUM_MISMATCH", "解压后的离线资源清单摘要或平台元数据与在线索引不一致"))
		return
	}

	// 6. Commit atomically under the import gate and optionally prune superseded old bundles.
	s.updateDownloadJob(j, "resource.download.state", "committing", "committing", downloaded, maxExpected, 99, "校验通过，正在原子提交到本地离线资源库…", "", nil)
	select {
	case s.imports <- struct{}{}:
		defer func() { <-s.imports }()
	case <-ctx.Done():
		s.failDownloadJob(j, ctx.Err())
		return
	}

	ids, err = cacheIDs(ctx, cache)
	if err != nil {
		s.failDownloadJob(j, err)
		return
	}
	if _, existingErr := cache.Lstat(plan.bundle.Digest); existingErr == nil {
		if _, verifyErr := s.resolveCached(ctx, cache, plan.bundle.Digest, target); verifyErr != nil {
			s.failDownloadJob(j, verifyErr)
			return
		}
	} else if !errors.Is(existingErr, fs.ErrNotExist) {
		s.failDownloadJob(j, rpc.Error("RESOURCE_STORAGE", "无法查询离线资源缓存"))
		return
	} else {
		reclaimBytes, reclaimCount = s.reclaimableForTarget(ctx, cache, ids, target, plan.bundle.Digest, j.task.ReplaceOld)
		if len(ids)-reclaimCount >= maxResources {
			s.failDownloadJob(j, rpc.Error("RESOURCE_LIMIT", "离线资源缓存已达到资源数量上限"))
			return
		}
		if err := s.checkQuotaWithReclaim(ctx, cache, ids, plan.bundle.Bytes, reclaimBytes); err != nil {
			s.failDownloadJob(j, err)
			return
		}
		if err := cache.Rename(bundleRel, plan.bundle.Digest); err != nil {
			if _, verifyErr := s.resolveCached(ctx, cache, plan.bundle.Digest, target); verifyErr != nil {
				s.failDownloadJob(j, rpc.Error("RESOURCE_STORAGE", "离线资源提交失败，已保留原缓存"))
				return
			}
		}
	}

	replaced, skippedInUse := s.cleanupSuperseded(ctx, cache, target, plan.bundle.Digest, j.task.ReplaceOld)
	msg := fmt.Sprintf("已完成下载并校验入库（%d 个文件）", plan.bundle.FileCount)
	if len(replaced) > 0 && skippedInUse == 0 {
		msg = fmt.Sprintf("已完成更新入库，并自动清理 %d 个旧版本缓存", len(replaced))
	} else if skippedInUse > 0 {
		msg = fmt.Sprintf("新版本已入库；另有 %d 个旧版本正被活动安装任务占用，任务完成后可手动删除", skippedInUse)
	}
	s.updateDownloadJob(j, "resource.download.state", "succeeded", "succeeded", downloaded, maxExpected, 100, msg, "", replaced)
}

func (s *Store) isResourceInUse(digest string) bool {
	s.mu.Lock()
	checker := s.inUse
	s.mu.Unlock()
	return checker != nil && checker(digest)
}

func (s *Store) reclaimableForTarget(ctx context.Context, cache *os.Root, ids []string, target Bundle, keepDigest string, replaceOld bool) (int64, int) {
	if !replaceOld {
		return 0, 0
	}
	var bytes int64
	var count int
	for _, id := range ids {
		if id == keepDigest || s.isResourceInUse(id) {
			continue
		}
		root, plan, err := s.openCached(cache, id)
		if err != nil {
			continue
		}
		root.Close()
		if sameTarget(plan.bundle, target) {
			bytes += plan.bundle.Bytes
			count++
		}
	}
	return bytes, count
}

func (s *Store) cleanupSuperseded(ctx context.Context, cache *os.Root, target Bundle, keepDigest string, replaceOld bool) (replaced []string, skippedInUse int) {
	if !replaceOld {
		return nil, 0
	}
	ids, err := cacheIDs(ctx, cache)
	if err != nil {
		return nil, 0
	}
	for _, id := range ids {
		if id == keepDigest {
			continue
		}
		root, plan, err := s.openCached(cache, id)
		if err != nil {
			continue
		}
		root.Close()
		if !sameTarget(plan.bundle, target) {
			continue
		}
		if s.isResourceInUse(id) {
			skippedInUse++
			continue
		}
		if cache.RemoveAll(id) == nil {
			replaced = append(replaced, id)
		}
	}
	return replaced, skippedInUse
}

func cleanOrphanTempEntries(cache *os.Root) {
	fd, err := cache.Open(".")
	if err != nil {
		return
	}
	defer fd.Close()
	for {
		entries, readErr := fd.ReadDir(128)
		for _, entry := range entries {
			name := entry.Name()
			if strings.HasPrefix(name, ".staging-") || strings.HasPrefix(name, ".download-") {
				_ = cache.RemoveAll(name)
			}
		}
		if readErr != nil {
			return
		}
	}
}
