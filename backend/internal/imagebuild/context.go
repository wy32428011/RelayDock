package imagebuild

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

type archiveMetadata struct {
	OS           string
	Architecture string
	ImageID      string
	RepoTags     []string
}

type ignoreMatcher struct {
	patterns []string
}

func newIgnoreMatcher(content string) ignoreMatcher {
	var patterns []string
	scanner := bufio.NewScanner(strings.NewReader(content))
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		line = strings.TrimPrefix(line, "./")
		line = strings.TrimSuffix(line, "/")
		if line != "" {
			patterns = append(patterns, line)
		}
	}
	return ignoreMatcher{patterns: patterns}
}

func (m ignoreMatcher) match(rel string, isDir bool) bool {
	rel = path.Clean(strings.TrimPrefix(rel, "./"))
	base := path.Base(rel)
	parts := strings.Split(rel, "/")
	for _, pat := range m.patterns {
		if strings.HasPrefix(pat, "!") {
			continue
		}
		if pat == rel || pat == base {
			return true
		}
		if ok, _ := path.Match(pat, base); ok {
			return true
		}
		if ok, _ := path.Match(pat, rel); ok {
			return true
		}
		for _, seg := range parts {
			if seg == pat {
				return true
			}
			if ok, _ := path.Match(pat, seg); ok {
				return true
			}
		}
		if isDir && strings.HasPrefix(rel+"/", pat+"/") {
			return true
		}
	}
	return false
}

// packBuildContext creates a sanitized tar.gz archive from the user-authorized
// source file or directory and injects generated Dockerfile / .dockerignore /
// nginx.conf without modifying the original source tree.
func packBuildContext(ctx context.Context, sourcePath string, spec BuildSpec, preview BuildPreview, destTarGz string) (fileCount int, totalBytes int64, digest string, err error) {
	if !validLocalPath(sourcePath) {
		return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "本机来源路径无效")
	}
	clean := filepath.Clean(sourcePath)
	parent, err := os.OpenRoot(filepath.Dir(clean))
	if err != nil {
		return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "无法访问本机来源目录")
	}
	defer parent.Close()
	leaf := filepath.Base(clean)
	info, err := parent.Lstat(leaf)
	if err != nil || info.Mode()&os.ModeSymlink != 0 {
		return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "所选来源不存在或为不支持的符号链接")
	}

	// Hard architecture check for precompiled binaries before packing.
	if !info.IsDir() && spec.ProjectKind == "go-binary" {
		_, binArch, _ := inspectBinaryHeader(parent, leaf)
		if binArch != "amd64" && binArch != "arm64" {
			return 0, 0, "", rpc.Error("BINARY_PLATFORM_INVALID", "所选文件不是受支持的 Linux amd64/arm64 ELF 可执行文件")
		}
		if binArch != spec.TargetArch {
			return 0, 0, "", rpc.Error("BINARY_PLATFORM_INVALID", fmt.Sprintf("所选二进制架构为 %s，与目标架构 linux/%s 不符（禁止跨架构回退）", binArch, spec.TargetArch))
		}
	}

	outFile, err := os.OpenFile(destTarGz, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return 0, 0, "", err
	}
	defer func() {
		_ = outFile.Close()
		if err != nil {
			_ = os.Remove(destTarGz)
		}
	}()

	hasher := sha256.New()
	gz := gzip.NewWriter(io.MultiWriter(outFile, hasher))
	tw := tar.NewWriter(gz)

	addBytes := func(name string, data []byte, mode int64) error {
		hdr := &tar.Header{
			Name: name,
			Mode: mode,
			Size: int64(len(data)),
		}
		if err := tw.WriteHeader(hdr); err != nil {
			return err
		}
		_, err := tw.Write(data)
		return err
	}

	if !info.IsDir() {
		if !info.Mode().IsRegular() {
			return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "仅支持常规文件或项目目录")
		}
		if spec.ProjectKind == "custom-dockerfile" {
			return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "自定义 Dockerfile 模式需要选择项目目录")
		}
		if info.Size() > maxContextSize {
			return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "单个文件超过构建上下文体积上限（2 GiB）")
		}
		f, openErr := parent.Open(leaf)
		if openErr != nil {
			return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "无法读取所选应用文件")
		}
		defer f.Close()
		mode := int64(0644)
		if info.Mode()&0111 != 0 || spec.ProjectKind == "go-binary" {
			mode = 0755
		}
		if err = tw.WriteHeader(&tar.Header{Name: leaf, Mode: mode, Size: info.Size(), ModTime: info.ModTime()}); err != nil {
			return 0, 0, "", err
		}
		if _, err = copyContext(ctx, tw, f); err != nil {
			return 0, 0, "", err
		}
		fileCount = 1
		totalBytes = info.Size()
		if err = addBytes("Dockerfile", []byte(preview.Dockerfile), 0644); err != nil {
			return 0, 0, "", err
		}
		if err = addBytes(".dockerignore", []byte(preview.Dockerignore), 0644); err != nil {
			return 0, 0, "", err
		}
		if preview.NginxConf != "" {
			if err = addBytes(".relaydock.nginx.conf", []byte(preview.NginxConf), 0644); err != nil {
				return 0, 0, "", err
			}
		}
	} else {
		root, openErr := parent.OpenRoot(leaf)
		if openErr != nil {
			return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "无法打开所选项目目录")
		}
		defer root.Close()

		ignoreText := preview.Dockerignore
		if spec.ProjectKind == "custom-dockerfile" {
			if existingIgnore := readSmallFile(root, ".dockerignore", 64*1024); existingIgnore != "" {
				ignoreText = existingIgnore + "\n.git\n.env\n.env.*\n*.pem\n*.key\nid_rsa*\n"
			}
		}
		matcher := newIgnoreMatcher(ignoreText)
		foundCustomDockerfile := false
		customDF := spec.DockerfilePath
		if customDF == "" {
			customDF = "Dockerfile"
		}

		err = fs.WalkDir(root.FS(), ".", func(p string, d fs.DirEntry, walkErr error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if walkErr != nil {
				return rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "读取项目目录条目失败")
			}
			if p == "." {
				return nil
			}
			rel := path.Clean(p)
			if d.Type()&os.ModeSymlink != 0 {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if matcher.match(rel, d.IsDir()) {
				if d.IsDir() {
					return fs.SkipDir
				}
				return nil
			}
			if d.IsDir() {
				return nil
			}
			if spec.ProjectKind != "custom-dockerfile" && (rel == "Dockerfile" || rel == ".dockerignore" || rel == ".relaydock.nginx.conf") {
				return nil
			}
			if spec.ProjectKind == "custom-dockerfile" && rel == customDF {
				foundCustomDockerfile = true
			}
			st, stErr := d.Info()
			if stErr != nil || !st.Mode().IsRegular() {
				return nil
			}
			fileCount++
			totalBytes += st.Size()
			if fileCount > maxContextEnts || totalBytes > maxContextSize {
				return rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "项目构建上下文文件数或体积超出安全上限（40000 文件 / 2 GiB）")
			}
			mode := int64(0644)
			if st.Mode()&0111 != 0 {
				mode = 0755
			}
			if err := tw.WriteHeader(&tar.Header{Name: rel, Mode: mode, Size: st.Size(), ModTime: st.ModTime()}); err != nil {
				return err
			}
			f, fErr := root.Open(rel)
			if fErr != nil {
				return rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "无法读取项目文件："+rel)
			}
			_, copyErr := copyContext(ctx, tw, io.LimitReader(f, st.Size()))
			_ = f.Close()
			return copyErr
		})
		if err != nil {
			return 0, 0, "", err
		}
		if spec.ProjectKind == "custom-dockerfile" {
			if !foundCustomDockerfile {
				return 0, 0, "", rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "项目目录中未找到指定的 Dockerfile："+customDF)
			}
		} else {
			if err = addBytes("Dockerfile", []byte(preview.Dockerfile), 0644); err != nil {
				return 0, 0, "", err
			}
			if err = addBytes(".dockerignore", []byte(preview.Dockerignore), 0644); err != nil {
				return 0, 0, "", err
			}
			if preview.NginxConf != "" {
				if err = addBytes(".relaydock.nginx.conf", []byte(preview.NginxConf), 0644); err != nil {
					return 0, 0, "", err
				}
			}
		}
	}

	if err = tw.Close(); err != nil {
		return 0, 0, "", err
	}
	if err = gz.Close(); err != nil {
		return 0, 0, "", err
	}
	if err = outFile.Close(); err != nil {
		return 0, 0, "", err
	}
	return fileCount, totalBytes, hex.EncodeToString(hasher.Sum(nil)), nil
}

// extractTarGzToDir unpacks a trusted context.tar.gz into a private temp
// directory for local docker build execution.
func extractTarGzToDir(ctx context.Context, tarGzPath, destDir string) error {
	f, err := os.Open(tarGzPath)
	if err != nil {
		return err
	}
	defer f.Close()
	gz, err := gzip.NewReader(f)
	if err != nil {
		return err
	}
	defer gz.Close()
	if err := os.MkdirAll(destDir, 0700); err != nil {
		return err
	}
	root, err := os.OpenRoot(destDir)
	if err != nil {
		return err
	}
	defer root.Close()

	tr := tar.NewReader(gz)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return err
		}
		name, ok := cleanRelPath(hdr.Name)
		if !ok || name == "" || name == "." {
			return rpc.Error("IMAGE_SOURCE_UNSUPPORTED", "构建上下文包含非法路径")
		}
		if hdr.Typeflag == tar.TypeDir {
			if err := mkdirAllRoot(root, name); err != nil {
				return err
			}
			continue
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		if dir := path.Dir(name); dir != "." {
			if err := mkdirAllRoot(root, dir); err != nil {
				return err
			}
		}
		mode := os.FileMode(0644)
		if hdr.Mode&0111 != 0 {
			mode = 0755
		}
		out, err := root.OpenFile(name, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, mode)
		if err != nil {
			return err
		}
		_, copyErr := copyContext(ctx, out, tr)
		closeErr := out.Close()
		if copyErr != nil {
			return copyErr
		}
		if closeErr != nil {
			return closeErr
		}
	}
	return nil
}

func mkdirAllRoot(root *os.Root, rel string) error {
	cur := ""
	for _, seg := range strings.Split(rel, "/") {
		if seg == "" || seg == "." {
			continue
		}
		if cur == "" {
			cur = seg
		} else {
			cur += "/" + seg
		}
		if err := root.Mkdir(cur, 0755); err != nil && !errors.Is(err, os.ErrExist) {
			return err
		}
	}
	return nil
}

func copyContext(ctx context.Context, dst io.Writer, src io.Reader) (int64, error) {
	buf := make([]byte, 64*1024)
	var written int64
	for {
		if err := ctx.Err(); err != nil {
			return written, err
		}
		n, rErr := src.Read(buf)
		if n > 0 {
			w, wErr := dst.Write(buf[:n])
			written += int64(w)
			if wErr != nil {
				return written, wErr
			}
			if w != n {
				return written, io.ErrShortWrite
			}
		}
		if rErr != nil {
			if errors.Is(rErr, io.EOF) {
				return written, nil
			}
			return written, rErr
		}
	}
}

// inspectDockerArchive validates a local .tar or .tar.gz Docker/OCI image
// archive and extracts its image config OS, architecture, ID, and RepoTags.
func inspectDockerArchive(archivePath string) (archiveMetadata, error) {
	if !validLocalPath(archivePath) {
		return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "镜像包路径无效")
	}
	f, err := os.Open(archivePath)
	if err != nil {
		return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "无法打开本地镜像包文件")
	}
	defer f.Close()

	var magic [2]byte
	if _, err := io.ReadFull(f, magic[:]); err != nil {
		return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "镜像包文件为空或已损坏")
	}
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "无法读取本地镜像包")
	}

	var stream io.Reader = f
	var gz *gzip.Reader
	if magic[0] == 0x1f && magic[1] == 0x8b {
		gz, err = gzip.NewReader(f)
		if err != nil {
			return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "镜像包 GZIP 压缩格式损坏")
		}
		defer gz.Close()
		stream = gz
	}

	tr := tar.NewReader(stream)
	jsonEntries := make(map[string][]byte)
	var manifestBytes []byte
	var ociIndexBytes []byte
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "镜像包 TAR 结构损坏")
		}
		if hdr.Typeflag != tar.TypeReg {
			continue
		}
		name := strings.TrimPrefix(path.Clean(strings.ReplaceAll(hdr.Name, "\\", "/")), "./")
		if name == "manifest.json" && hdr.Size <= 2<<20 {
			manifestBytes, _ = io.ReadAll(io.LimitReader(tr, 2<<20))
			continue
		}
		if name == "index.json" && hdr.Size <= 2<<20 {
			ociIndexBytes, _ = io.ReadAll(io.LimitReader(tr, 2<<20))
			continue
		}
		// Keep small config JSON files (Docker save `<hash>.json` or `blobs/sha256/<hash>`).
		if hdr.Size > 0 && hdr.Size <= 512*1024 && (strings.HasSuffix(name, ".json") || strings.HasPrefix(name, "blobs/sha256/")) {
			if len(jsonEntries) < 256 {
				buf, readErr := io.ReadAll(io.LimitReader(tr, 512*1024))
				if readErr == nil && len(buf) > 0 && buf[0] == '{' {
					jsonEntries[name] = buf
				}
			}
		}
	}

	// 1. Standard Docker `docker save` manifest.json
	if len(manifestBytes) > 0 {
		var entries []struct {
			Config   string   `json:"Config"`
			RepoTags []string `json:"RepoTags"`
		}
		if err := json.Unmarshal(manifestBytes, &entries); err == nil && len(entries) > 0 {
			cfgName := strings.TrimPrefix(path.Clean(entries[0].Config), "./")
			cfgBytes := jsonEntries[cfgName]
			if len(cfgBytes) == 0 {
				return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "镜像包缺少镜像配置清单")
			}
			var cfg struct {
				OS           string `json:"os"`
				Architecture string `json:"architecture"`
			}
			if err := json.Unmarshal(cfgBytes, &cfg); err != nil {
				return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "无法解析镜像配置 JSON")
			}
			idSum := sha256.Sum256(cfgBytes)
			return archiveMetadata{
				OS:           strings.ToLower(strings.TrimSpace(cfg.OS)),
				Architecture: canonicalArch(cfg.Architecture),
				ImageID:      "sha256:" + hex.EncodeToString(idSum[:]),
				RepoTags:     entries[0].RepoTags,
			}, nil
		}
	}

	// 2. OCI image layout index.json fallback
	if len(ociIndexBytes) > 0 {
		var idx struct {
			Manifests []struct {
				Digest   string `json:"digest"`
				Platform *struct {
					OS           string `json:"os"`
					Architecture string `json:"architecture"`
				} `json:"platform"`
				Annotations map[string]string `json:"annotations"`
			} `json:"manifests"`
		}
		if err := json.Unmarshal(ociIndexBytes, &idx); err == nil && len(idx.Manifests) > 0 {
			m := idx.Manifests[0]
			var meta archiveMetadata
			if m.Platform != nil {
				meta.OS = strings.ToLower(strings.TrimSpace(m.Platform.OS))
				meta.Architecture = canonicalArch(m.Platform.Architecture)
			}
			if ref := m.Annotations["io.containerd.image.name"]; ref != "" {
				meta.RepoTags = []string{ref}
			}
			if digestHex, ok := strings.CutPrefix(m.Digest, "sha256:"); ok {
				if mfBytes, exists := jsonEntries["blobs/sha256/"+digestHex]; exists {
					var mf struct {
						Config struct {
							Digest string `json:"digest"`
						} `json:"config"`
					}
					if json.Unmarshal(mfBytes, &mf) == nil {
						if cfgHex, ok := strings.CutPrefix(mf.Config.Digest, "sha256:"); ok {
							if cfgBytes, ok := jsonEntries["blobs/sha256/"+cfgHex]; ok {
								var cfg struct {
									OS           string `json:"os"`
									Architecture string `json:"architecture"`
								}
								if json.Unmarshal(cfgBytes, &cfg) == nil {
									if meta.OS == "" {
										meta.OS = strings.ToLower(strings.TrimSpace(cfg.OS))
									}
									if meta.Architecture == "" {
										meta.Architecture = canonicalArch(cfg.Architecture)
									}
									meta.ImageID = "sha256:" + cfgHex
								}
							}
						}
					}
				}
			}
			if meta.OS != "" || meta.Architecture != "" {
				return meta, nil
			}
		}
	}

	return archiveMetadata{}, rpc.Error("IMAGE_ARCHIVE_INVALID", "所选文件不是有效的 Docker 镜像包（缺少 manifest.json）")
}

// finalizeExportArchive streams srcTar into destPath atomically (optionally
// gzip-compressing it when format == "tar.gz") and returns bytes written and
// the final output file SHA-256 digest.
func finalizeExportArchive(ctx context.Context, srcTar, destPath, format string) (written int64, digest string, err error) {
	if !validLocalPath(destPath) {
		return 0, "", rpc.Error("LOCAL_DESTINATION", "导出文件路径无效")
	}
	in, err := os.Open(srcTar)
	if err != nil {
		return 0, "", err
	}
	defer in.Close()

	cleanDest := filepath.Clean(destPath)
	if fi, statErr := os.Lstat(cleanDest); statErr == nil && fi.Mode()&os.ModeSymlink != 0 {
		return 0, "", rpc.Error("LOCAL_DESTINATION", "不能向符号链接写入镜像包")
	}

	var rnd [8]byte
	_, _ = rand.Read(rnd[:])
	tmpPath := filepath.Join(filepath.Dir(cleanDest), ".relaydock-img-"+hex.EncodeToString(rnd[:])+".tmp")
	out, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return 0, "", rpc.Error("LOCAL_DESTINATION", "无法在目标目录创建临时导出文件")
	}
	defer func() {
		if out != nil {
			_ = out.Close()
		}
		if err != nil {
			_ = os.Remove(tmpPath)
		}
	}()

	hasher := sha256.New()
	counter := &countingWriter{w: io.MultiWriter(out, hasher)}

	if format == "tar.gz" {
		gz, gzErr := gzip.NewWriterLevel(counter, gzip.BestSpeed)
		if gzErr != nil {
			return 0, "", gzErr
		}
		if _, err = copyContext(ctx, gz, in); err != nil {
			_ = gz.Close()
			return 0, "", err
		}
		if err = gz.Close(); err != nil {
			return 0, "", err
		}
	} else {
		if _, err = copyContext(ctx, counter, in); err != nil {
			return 0, "", err
		}
	}
	if err = out.Sync(); err != nil {
		return 0, "", err
	}
	if err = out.Close(); err != nil {
		out = nil
		return 0, "", err
	}
	out = nil

	if fi, statErr := os.Lstat(cleanDest); statErr == nil && fi.Mode()&os.ModeSymlink != 0 {
		return 0, "", rpc.Error("LOCAL_DESTINATION", "目标路径已变为符号链接，已取消写入")
	}
	if err = os.Rename(tmpPath, cleanDest); err != nil {
		return 0, "", rpc.Error("LOCAL_DESTINATION", "无法写入选定的导出位置，请检查目录权限")
	}
	return counter.n, hex.EncodeToString(hasher.Sum(nil)), nil
}

// copyFileAtomic copies srcPath (already in final archive format) atomically
// to destPath while computing exact size and SHA-256.
func copyFileAtomic(ctx context.Context, srcPath, destPath string) (int64, string, error) {
	return finalizeExportArchive(ctx, srcPath, destPath, "tar")
}

func fileSHA256(ctx context.Context, filePath string) (int64, string, error) {
	f, err := os.Open(filePath)
	if err != nil {
		return 0, "", err
	}
	defer f.Close()
	h := sha256.New()
	n, err := copyContext(ctx, h, f)
	if err != nil {
		return 0, "", err
	}
	return n, hex.EncodeToString(h.Sum(nil)), nil
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}
