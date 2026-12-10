package assets

import (
	"archive/tar"
	"archive/zip"
	"compress/gzip"
	"context"
	"errors"
	"io"
	"os"
	"path"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxArchiveEntries = maxFiles + 1 // payload files + manifest.json
	maxArchiveBytes   = maxBundleBytes + maxManifestBytes
)

func isArchivePath(name string) bool {
	lower := strings.ToLower(name)
	return strings.HasSuffix(lower, ".zip") || strings.HasSuffix(lower, ".tar.gz") || strings.HasSuffix(lower, ".tgz")
}

func isRegularFile(name string) (os.FileInfo, bool) {
	info, err := os.Lstat(name)
	if err != nil || !info.Mode().IsRegular() {
		return nil, false
	}
	return info, true
}

func normalizeArchiveEntryPath(raw string) (string, bool, bool) {
	if raw == "" || strings.ContainsRune(raw, '\\') || strings.ContainsRune(raw, 0) {
		return "", false, false
	}
	isDir := strings.HasSuffix(raw, "/")
	trimmed := strings.TrimPrefix(raw, "./")
	trimmed = strings.TrimSuffix(trimmed, "/")
	if trimmed == "" || trimmed == "." {
		return "", isDir, true
	}
	if strings.HasPrefix(trimmed, "/") || strings.Contains(trimmed, "//") {
		return "", false, false
	}
	if !safePath(trimmed) {
		return "", false, false
	}
	return trimmed, isDir, true
}

// extractArchive unpacks a verified local .zip or .tar.gz/.tgz archive into dst
// (an isolated staging root). It returns the relative subdirectory inside dst
// that holds manifest.json ("" if flat at root, or a single top-level wrapper
// directory name if the archive wraps the bundle in one directory).
func extractArchive(ctx context.Context, archivePath string, dst *os.Root) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	before, err := os.Lstat(archivePath)
	if err != nil || !before.Mode().IsRegular() {
		return "", rpc.Error("RESOURCE_INVALID", "所选离线资源压缩包不可读，或是链接/非普通文件")
	}
	if before.Size() <= 0 || before.Size() > maxArchiveBytes {
		return "", rpc.Error("RESOURCE_INVALID", "离线资源压缩包为空或超过大小限制")
	}
	f, err := os.OpenFile(archivePath, sourceOpenFlags, 0)
	if err != nil {
		return "", rpc.Error("RESOURCE_INVALID", "无法打开所选离线资源压缩包")
	}
	defer f.Close()
	after, err := f.Stat()
	if err != nil || !after.Mode().IsRegular() || !os.SameFile(before, after) || after.Size() != before.Size() {
		return "", rpc.Error("RESOURCE_CHANGED", "所选离线资源压缩包已变化，请重新检查")
	}

	lower := strings.ToLower(archivePath)
	switch {
	case strings.HasSuffix(lower, ".zip"):
		if err := extractZip(ctx, f, after.Size(), dst); err != nil {
			return "", err
		}
	case strings.HasSuffix(lower, ".tar.gz"), strings.HasSuffix(lower, ".tgz"):
		if err := extractTarGz(ctx, f, dst); err != nil {
			return "", err
		}
	default:
		return "", rpc.Error("RESOURCE_INVALID", "仅支持 .zip、.tar.gz 或 .tgz 格式的离线资源压缩包")
	}
	return locateExtractedBundleRoot(dst)
}

func extractZip(ctx context.Context, r io.ReaderAt, size int64, dst *os.Root) error {
	zr, err := zip.NewReader(r, size)
	if err != nil {
		return rpc.Error("RESOURCE_INVALID", "无法解析 ZIP 离线资源压缩包，文件可能已损坏")
	}
	if len(zr.File) == 0 || len(zr.File) > maxArchiveEntries*4 {
		return rpc.Error("RESOURCE_INVALID", "ZIP 离线资源压缩包为空或条目数超过限制")
	}

	folded := make(map[string]string, len(zr.File))
	fileCount := 0
	var totalBytes int64
	buf := make([]byte, 128<<10)

	for _, entry := range zr.File {
		if err := ctx.Err(); err != nil {
			return err
		}
		mode := entry.Mode()
		if mode&os.ModeSymlink != 0 || (mode != 0 && !mode.IsDir() && !mode.IsRegular()) {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包不能包含符号链接或特殊文件")
		}
		rel, isDir, ok := normalizeArchiveEntryPath(entry.Name)
		if !ok {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包含有不安全的路径或文件名")
		}
		if rel == "" {
			continue
		}
		if mode.IsDir() {
			isDir = true
		}
		key := strings.ToLower(rel)
		if prev, dup := folded[key]; dup {
			if !isDir || prev != rel {
				return rpc.Error("RESOURCE_INVALID", "离线资源压缩包含有重复或大小写冲突的路径")
			}
			continue
		}
		folded[key] = rel

		if isDir {
			if err := dst.MkdirAll(rel, 0700); err != nil {
				return rpc.Error("RESOURCE_STORAGE", "无法创建压缩包解压目录")
			}
			continue
		}

		fileCount++
		if fileCount > maxArchiveEntries {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包文件数量超过限制")
		}
		if entry.UncompressedSize64 > uint64(maxFileBytes) {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包内单文件超过大小限制")
		}
		rc, err := entry.Open()
		if err != nil {
			return rpc.Error("RESOURCE_INVALID", "无法读取离线资源压缩包内的文件")
		}
		written, copyErr := writeExtractedFile(ctx, dst, rel, rc, &totalBytes, buf)
		closeErr := rc.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包文件校验或关闭失败")
		}
		if uint64(written) != entry.UncompressedSize64 {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包解压大小与文件头不一致")
		}
	}
	if fileCount == 0 {
		return rpc.Error("RESOURCE_INVALID", "离线资源压缩包不包含有效文件")
	}
	return nil
}

func extractTarGz(ctx context.Context, r io.Reader, dst *os.Root) error {
	gz, err := gzip.NewReader(cancellableReader{ctx: ctx, Reader: r})
	if err != nil {
		return rpc.Error("RESOURCE_INVALID", "无法解析 GZIP 离线资源压缩包，文件可能已损坏")
	}
	defer gz.Close()

	tr := tar.NewReader(cancellableReader{ctx: ctx, Reader: gz})
	folded := make(map[string]string)
	fileCount := 0
	var totalBytes int64
	buf := make([]byte, 128<<10)

	for {
		if err := ctx.Err(); err != nil {
			return err
		}
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			return rpc.Error("RESOURCE_INVALID", "无法读取 TAR 离线资源压缩包，文件可能已损坏")
		}
		switch hdr.Typeflag {
		case tar.TypeDir, tar.TypeReg, tar.TypeRegA:
		case tar.TypeXHeader, tar.TypeXGlobalHeader, tar.TypeGNULongName:
			continue
		default:
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包不能包含符号链接、硬链接或特殊文件")
		}
		rel, isDir, ok := normalizeArchiveEntryPath(hdr.Name)
		if !ok {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包含有不安全的路径或文件名")
		}
		if rel == "" {
			continue
		}
		if hdr.Typeflag == tar.TypeDir {
			isDir = true
		}
		key := strings.ToLower(rel)
		if prev, dup := folded[key]; dup {
			if !isDir || prev != rel {
				return rpc.Error("RESOURCE_INVALID", "离线资源压缩包含有重复或大小写冲突的路径")
			}
			continue
		}
		folded[key] = rel

		if isDir {
			if err := dst.MkdirAll(rel, 0700); err != nil {
				return rpc.Error("RESOURCE_STORAGE", "无法创建压缩包解压目录")
			}
			continue
		}
		fileCount++
		if fileCount > maxArchiveEntries {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包文件数量超过限制")
		}
		if hdr.Size < 0 || hdr.Size > maxFileBytes {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包内单文件大小无效或超过限制")
		}
		written, copyErr := writeExtractedFile(ctx, dst, rel, tr, &totalBytes, buf)
		if copyErr != nil {
			return copyErr
		}
		if written != hdr.Size {
			return rpc.Error("RESOURCE_INVALID", "离线资源压缩包文件大小与归档头不一致")
		}
	}
	if fileCount == 0 {
		return rpc.Error("RESOURCE_INVALID", "离线资源压缩包不包含有效文件")
	}
	return nil
}

func writeExtractedFile(ctx context.Context, dst *os.Root, rel string, src io.Reader, totalBytes *int64, buf []byte) (int64, error) {
	dir := path.Dir(rel)
	if dir != "." {
		if err := dst.MkdirAll(dir, 0700); err != nil {
			return 0, rpc.Error("RESOURCE_STORAGE", "无法建立资源暂存目录")
		}
	}
	out, err := dst.OpenFile(rel, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return 0, rpc.Error("RESOURCE_INVALID", "离线资源压缩包存在文件名与目录冲突或重复条目")
	}
	remaining := maxArchiveBytes - *totalBytes
	if remaining < 0 {
		_ = out.Close()
		return 0, rpc.Error("RESOURCE_INVALID", "离线资源压缩包解压总大小超过限制")
	}
	limit := min(int64(maxFileBytes), remaining)
	n, copyErr := io.CopyBuffer(out, io.LimitReader(cancellableReader{ctx: ctx, Reader: src}, limit+1), buf)
	syncErr := out.Sync()
	closeErr := out.Close()
	if copyErr != nil {
		if ctx.Err() != nil {
			return 0, ctx.Err()
		}
		return 0, rpc.Error("RESOURCE_IO", "解压离线资源压缩包失败，请检查文件完整性和磁盘空间")
	}
	if n > limit {
		return 0, rpc.Error("RESOURCE_INVALID", "离线资源压缩包单文件或总解压大小超过限制")
	}
	if syncErr != nil || closeErr != nil {
		return 0, rpc.Error("RESOURCE_STORAGE", "写入解压暂存文件失败，请检查磁盘空间")
	}
	*totalBytes += n
	return n, nil
}

func locateExtractedBundleRoot(dst *os.Root) (string, error) {
	if info, err := dst.Lstat(manifestName); err == nil && info.Mode().IsRegular() {
		return "", nil
	}
	fd, err := dst.Open(".")
	if err != nil {
		return "", rpc.Error("RESOURCE_STORAGE", "无法读取解压后的暂存目录")
	}
	entries, err := fd.ReadDir(4)
	_ = fd.Close()
	if err != nil && !errors.Is(err, io.EOF) {
		return "", rpc.Error("RESOURCE_STORAGE", "无法读取解压后的暂存目录")
	}
	if len(entries) == 1 && entries[0].IsDir() {
		sub := entries[0].Name()
		child, err := openChildDirectory(dst, sub)
		if err == nil {
			defer child.Close()
			if info, statErr := child.Lstat(manifestName); statErr == nil && info.Mode().IsRegular() {
				return sub, nil
			}
		}
	}
	return "", rpc.Error("RESOURCE_INVALID", "离线资源压缩包缺少根目录或顶层子目录中的 manifest.json")
}

// stageArchive extracts an archive into a new temporary staging directory under
// cache, validates manifest.json + full file hashes + APT Packages index, and
// returns the staging directory name, the relative bundle path inside cache
// (for atomic rename), and the validated resourcePlan.
// Caller is always responsible for removing cache/<stageDir>.
func (s *Store) stageArchive(ctx context.Context, cache *os.Root, archivePath string) (stageDir, bundleRel string, plan resourcePlan, err error) {
	stageDir = ".staging-" + rpc.ID()
	if mkErr := cache.Mkdir(stageDir, 0700); mkErr != nil {
		return "", "", resourcePlan{}, rpc.Error("RESOURCE_STORAGE", "无法创建资源暂存目录")
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = cache.RemoveAll(stageDir)
		}
	}()
	stageRoot, openErr := openChildDirectory(cache, stageDir)
	if openErr != nil {
		return "", "", resourcePlan{}, rpc.Error("RESOURCE_STORAGE", "无法打开资源暂存目录")
	}
	sub, extErr := extractArchive(ctx, archivePath, stageRoot)
	if extErr != nil {
		_ = stageRoot.Close()
		return "", "", resourcePlan{}, extErr
	}
	bundleRoot := stageRoot
	bundleRel = stageDir
	if sub != "" {
		child, childErr := openChildDirectory(stageRoot, sub)
		_ = stageRoot.Close()
		if childErr != nil {
			return "", "", resourcePlan{}, rpc.Error("RESOURCE_INVALID", "无法打开解压后的离线资源目录")
		}
		bundleRoot = child
		bundleRel = path.Join(stageDir, sub)
	}
	plan, err = s.readManifest(bundleRoot)
	if err == nil {
		err = plan.verify(ctx, bundleRoot, nil)
	}
	closeErr := bundleRoot.Close()
	if err != nil {
		return "", "", resourcePlan{}, err
	}
	if closeErr != nil {
		return "", "", resourcePlan{}, rpc.Error("RESOURCE_STORAGE", "无法关闭暂存目录句柄")
	}
	cleanup = false
	return stageDir, bundleRel, plan, nil
}
