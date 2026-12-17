package remote

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"runtime"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

type contextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r contextReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

func validLocalPath(p string) bool {
	if !filepath.IsAbs(p) || !smallText(p, 4096) {
		return false
	}
	if runtime.GOOS == "windows" {
		canonical := filepath.ToSlash(p)
		if strings.HasPrefix(canonical, "//./") || strings.HasPrefix(canonical, "//?/") || strings.Contains(p[len(filepath.VolumeName(p)):], ":") {
			return false
		}
	}
	clean := filepath.Clean(p)
	return filepath.Dir(clean) != clean
}

func openLocalParent(p string) (*os.Root, string, error) {
	if !validLocalPath(p) {
		return nil, "", errors.New("invalid authorized local path")
	}
	p = filepath.Clean(p)
	root, err := os.OpenRoot(filepath.Dir(p))
	return root, filepath.Base(p), err
}

func localSourceError() error {
	return rpc.Error("LOCAL_SOURCE", "本机来源不可读、类型不受支持或已变化，请重新选择")
}
func localDestinationError() error {
	return rpc.Error("LOCAL_DESTINATION", "无法安全写入选定位置；请检查本机文件、空间与权限后重新选择")
}

func sameFileState(before, after fs.FileInfo) bool {
	return before != nil && after != nil && before.Mode() == after.Mode() && before.Size() == after.Size() && before.ModTime().Equal(after.ModTime())
}

type uploadItem struct {
	local string
	info  fs.FileInfo
}

type fileUpload struct {
	uploadItem
	remote string
	before fs.FileInfo
}

type uploadPlan struct {
	dirs  []string
	known map[string]bool // path -> existed when planning, false if planned for creation
	files []fileUpload
}

func (f *remoteFS) pathID(p string) string {
	if f.windows {
		return strings.ToLower(p)
	}
	return p
}

func (f *remoteFS) upload(ctx context.Context, source, target string, intoDir, overwrite bool) error {
	if rootPath(target, f.windows) {
		return protectedPath()
	}
	parent, leaf, err := openLocalParent(source)
	if err != nil {
		return localSourceError()
	}
	defer parent.Close()
	info, err := parent.Lstat(leaf)
	if err != nil || isLink(info) || (!info.IsDir() && !info.Mode().IsRegular()) {
		return localSourceError()
	}
	root := parent
	var items []uploadItem
	if info.IsDir() {
		root, err = parent.OpenRoot(leaf)
		if err != nil {
			return localSourceError()
		}
		defer root.Close()
		actual, err := root.Stat(".")
		if err != nil || !os.SameFile(info, actual) {
			return localSourceError()
		}
		err = fs.WalkDir(root.FS(), ".", func(p string, entry fs.DirEntry, err error) error {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err != nil {
				return localSourceError()
			}
			if len(items) >= maxTreeEntries || len(p) > maxRemotePath || strings.Count(p, "/") > maxTreeDepth {
				return rpc.Error("UPLOAD_LIMIT", "选定目录的条目过多或层级过深，请分批上传")
			}
			st, err := entry.Info()
			if err != nil || isLink(st) || (!st.IsDir() && !st.Mode().IsRegular()) {
				return localSourceError()
			}
			items = append(items, uploadItem{local: p, info: st})
			return nil
		})
		if err != nil {
			return err
		}
	} else {
		items = []uploadItem{{local: leaf, info: info}}
	}

	plan := uploadPlan{known: make(map[string]bool)}
	if intoDir {
		if err := f.planDirectory(&plan, target, true); err != nil {
			return err
		}
		if !info.IsDir() {
			target, err = f.child(target, leaf)
			if err != nil {
				return err
			}
		}
	} else if err := f.planDirectory(&plan, f.parent(target), false); err != nil {
		return err
	}

	seen := make(map[string]bool, len(items))
	for _, item := range items {
		if err := ctx.Err(); err != nil {
			return err
		}
		p := target
		if info.IsDir() && item.local != "." {
			for component := range strings.SplitSeq(item.local, "/") {
				p, err = f.child(p, component)
				if err != nil {
					return err
				}
			}
		}
		key := f.pathID(p)
		if seen[key] {
			return rpc.Error("FILE_NAME_CONFLICT", "本机来源中的名称在目标系统上重复，未上传任何文件")
		}
		seen[key] = true
		if item.info.IsDir() {
			if err := f.planDirectory(&plan, p, true); err != nil {
				return err
			}
			continue
		}
		var before fs.FileInfo
		if plan.known[f.pathID(f.parent(p))] {
			before, err = f.optionallyStat(p)
			if err != nil {
				return err
			}
		}
		if before != nil {
			if !overwrite || !before.Mode().IsRegular() {
				return fileExists()
			}
			if err := f.atomicReplacement(); err != nil {
				return err
			}
		}
		plan.files = append(plan.files, fileUpload{uploadItem: item, remote: p, before: before})
	}

	changed := false
	return f.applyUpload(ctx, root, plan, &changed)
}

func (f *remoteFS) planDirectory(plan *uploadPlan, dir string, create bool) error {
	key := f.pathID(dir)
	if _, known := plan.known[key]; known {
		return nil
	}
	isRoot := rootPath(dir, f.windows)
	if !isRoot {
		if err := f.planDirectory(plan, f.parent(dir), create); err != nil {
			return err
		}
	}
	var info fs.FileInfo
	if isRoot || plan.known[f.pathID(f.parent(dir))] {
		var err error
		info, err = f.optionallyStat(dir)
		if err != nil {
			return err
		}
	}
	if info != nil {
		if isLink(info) {
			return rpc.Error("FILE_LINK", "不会通过目录链接上传，请选择实际路径")
		}
		if !info.IsDir() {
			return rpc.Error("NOT_DIRECTORY", "上传目标包含非目录条目")
		}
		plan.known[key] = true
		return nil
	}
	if !create || isRoot {
		return fs.ErrNotExist
	}
	plan.known[key] = false
	plan.dirs = append(plan.dirs, dir)
	return nil
}

func (f *remoteFS) applyUpload(ctx context.Context, root *os.Root, plan uploadPlan, changed *bool) (err error) {
	defer func() {
		if err != nil && *changed {
			err = rpc.Error("UPLOAD_PARTIAL", "仅完成部分上传，请核对远端文件后再操作；不会自动回滚或重试")
		}
	}()
	for _, p := range plan.dirs {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := f.mkdir(p); err != nil {
			return err
		}
		*changed = true
	}
	for _, spec := range plan.files {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := f.uploadFile(ctx, root, spec); err != nil {
			return err
		}
		*changed = true
	}
	return nil
}

func (f *remoteFS) uploadFile(ctx context.Context, root *os.Root, spec fileUpload) error {
	current, err := root.Lstat(spec.local)
	if err != nil || !os.SameFile(current, spec.info) || !sameFileState(current, spec.info) {
		return localSourceError()
	}
	local, err := openRegular(root, spec.local, current)
	if err != nil {
		return localSourceError()
	}
	defer local.Close()
	// New uploads inherit readable/executable bits from the local creator,
	// without propagating group/world write, setuid, setgid, or sticky bits.
	perm := spec.info.Mode().Perm() & 0o755
	if spec.before != nil {
		perm = spec.before.Mode().Perm()
	}
	return f.stageFile(ctx, spec.remote, local, perm, func() (bool, error) {
		latest, err := local.Stat()
		if err != nil || !sameFileState(latest, spec.info) {
			return false, localSourceError()
		}
		remote, err := f.optionallyStat(spec.remote)
		if err != nil {
			return false, err
		}
		if spec.before == nil {
			if remote != nil {
				return false, fileExists()
			}
			return false, nil
		}
		if !sameFileState(spec.before, remote) {
			return false, fileConflict()
		}
		return true, nil
	})
}

type downloadResult struct {
	OK    bool  `json:"ok"`
	Files int   `json:"files"`
	Dirs  int   `json:"dirs"`
	Bytes int64 `json:"bytes"`
}

type localDownloadFile struct {
	remote     string
	remoteInfo fs.FileInfo
	localRel   string
	before     fs.FileInfo
}

type localDownloadPlan struct {
	dirs     []string
	knownDir map[string]bool
	files    []localDownloadFile
	dirCount int
}

func validLocalLeaf(name string, windows bool) bool {
	if !validPathLeaf(name, windows) {
		return false
	}
	if !windows && filepath.Separator != '/' && strings.ContainsRune(name, filepath.Separator) {
		return false
	}
	return true
}

func localPathKey(rel string, caseInsensitive bool) string {
	if caseInsensitive {
		return strings.ToLower(rel)
	}
	return rel
}

func isLocalCaseInsensitive() bool {
	return runtime.GOOS == "windows" || runtime.GOOS == "darwin"
}

func checkLocalDir(root *os.Root, relDir string) error {
	if relDir == "" || relDir == "." {
		return nil
	}
	current := ""
	for part := range strings.SplitSeq(relDir, "/") {
		if current == "" {
			current = part
		} else {
			current += "/" + part
		}
		info, err := root.Lstat(filepath.FromSlash(current))
		if err != nil || isLink(info) || !info.IsDir() {
			return localDestinationError()
		}
	}
	return nil
}

func (f *remoteFS) download(ctx context.Context, source, target string, overwrite bool) (downloadResult, error) {
	if err := f.checkDir(f.parent(source)); err != nil {
		return downloadResult{}, err
	}
	before, err := f.stat(source)
	if err != nil {
		return downloadResult{}, err
	}
	if isLink(before) {
		return downloadResult{}, rpc.Error("FILE_LINK", "不支持直接下载符号链接，请选择实际文件或目录")
	}
	if before.IsDir() {
		return f.downloadDir(ctx, source, target, overwrite)
	}
	if !before.Mode().IsRegular() {
		return downloadResult{}, rpc.Error("NOT_REGULAR_FILE", "只允许读取、下载或编辑常规文件或目录，不跟随链接")
	}
	return f.downloadFile(ctx, source, before, target)
}

func (f *remoteFS) downloadFile(ctx context.Context, source string, before fs.FileInfo, target string) (downloadResult, error) {
	dir, leaf, err := openLocalParent(target)
	if err != nil {
		return downloadResult{}, localDestinationError()
	}
	defer dir.Close()
	old, err := dir.Lstat(leaf)
	if (err != nil && !errors.Is(err, fs.ErrNotExist)) || (old != nil && !old.Mode().IsRegular()) {
		return downloadResult{}, localDestinationError()
	}
	remote, err := f.client.Open(f.wire(source))
	if err != nil {
		return downloadResult{}, err
	}
	defer remote.Close()
	tmp := ".remoteinstaller-" + rpc.ID() + ".download"
	local, err := dir.OpenFile(tmp, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return downloadResult{}, localDestinationError()
	}
	committed := false
	defer func() {
		if !committed {
			_ = dir.Remove(tmp)
		}
	}()
	n, copyErr := io.Copy(local, contextReader{ctx: ctx, r: remote})
	var syncErr error
	if copyErr == nil {
		syncErr = local.Sync()
	}
	closeErr := local.Close()
	if ctx.Err() != nil {
		return downloadResult{}, ctx.Err()
	}
	if copyErr != nil || syncErr != nil || closeErr != nil {
		return downloadResult{}, rpc.Error("DOWNLOAD_FAILED", "传输未完成，未替换本机目标；请检查连接、磁盘空间和权限")
	}
	after, err := f.regular(source)
	if err != nil {
		return downloadResult{}, err
	}
	if n != before.Size() || !sameFileState(before, after) {
		return downloadResult{}, fileConflict()
	}
	current, err := dir.Lstat(leaf)
	if old == nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return downloadResult{}, localDestinationError()
		}
	} else if err != nil || !os.SameFile(old, current) || !sameFileState(old, current) {
		return downloadResult{}, localDestinationError()
	}
	if ctx.Err() != nil {
		return downloadResult{}, ctx.Err()
	}
	if err := dir.Rename(tmp, leaf); err != nil {
		return downloadResult{}, localDestinationError()
	}
	committed = true
	return downloadResult{OK: true, Files: 1, Dirs: 0, Bytes: n}, nil
}

func (f *remoteFS) downloadDir(ctx context.Context, source, target string, overwrite bool) (downloadResult, error) {
	return f.downloadDirWithOptions(ctx, source, target, overwrite, runtime.GOOS == "windows", isLocalCaseInsensitive())
}

func (f *remoteFS) downloadDirWithOptions(ctx context.Context, source, target string, overwrite, windowsLocal, caseInsensitiveLocal bool) (downloadResult, error) {
	if rootPath(source, f.windows) {
		return downloadResult{}, protectedPath()
	}
	folderName := path.Base(source)
	if !validLocalLeaf(folderName, windowsLocal) {
		return downloadResult{}, localDestinationError()
	}

	parent, leaf, err := openLocalParent(target)
	if err != nil {
		return downloadResult{}, localDestinationError()
	}
	defer parent.Close()
	targetInfo, err := parent.Lstat(leaf)
	if err != nil || isLink(targetInfo) || !targetInfo.IsDir() {
		return downloadResult{}, localDestinationError()
	}
	destRoot, err := parent.OpenRoot(leaf)
	if err != nil {
		return downloadResult{}, localDestinationError()
	}
	defer destRoot.Close()
	actualTarget, err := destRoot.Stat(".")
	if err != nil || !os.SameFile(targetInfo, actualTarget) {
		return downloadResult{}, localDestinationError()
	}

	entries, walkedInfo, err := f.walkEntriesWithLimit(ctx, source, "DOWNLOAD_LIMIT")
	if err != nil {
		return downloadResult{}, err
	}
	if len(entries) == 0 || !walkedInfo.IsDir() {
		return downloadResult{}, fileConflict()
	}

	plan, err := planLocalDownload(ctx, destRoot, target, folderName, entries, overwrite, windowsLocal, caseInsensitiveLocal)
	if err != nil {
		return downloadResult{}, err
	}

	changed := false
	wrapErr := func(err error) error {
		if err != nil && changed {
			return rpc.Error("DOWNLOAD_PARTIAL", "仅完成部分下载，请核对本机目标目录后再操作；不会自动回滚或重试")
		}
		return err
	}
	for _, dir := range plan.dirs {
		if err := ctx.Err(); err != nil {
			return downloadResult{}, wrapErr(err)
		}
		if parentDir := path.Dir(dir); parentDir != "." {
			if err := checkLocalDir(destRoot, parentDir); err != nil {
				return downloadResult{}, wrapErr(err)
			}
		}
		if err := destRoot.Mkdir(filepath.FromSlash(dir), 0o755); err != nil {
			return downloadResult{}, wrapErr(localDestinationError())
		}
		changed = true
	}

	var totalBytes int64
	for _, spec := range plan.files {
		if err := ctx.Err(); err != nil {
			return downloadResult{}, wrapErr(err)
		}
		n, err := f.downloadFileIntoRoot(ctx, destRoot, spec)
		if err != nil {
			return downloadResult{}, wrapErr(err)
		}
		totalBytes += n
		changed = true
	}

	return downloadResult{
		OK:    true,
		Files: len(plan.files),
		Dirs:  plan.dirCount,
		Bytes: totalBytes,
	}, nil
}

func planLocalDownload(ctx context.Context, destRoot *os.Root, target, folderName string, entries []remoteEntry, overwrite, windowsLocal, caseInsensitiveLocal bool) (localDownloadPlan, error) {
	plan := localDownloadPlan{knownDir: make(map[string]bool)}
	topNative := filepath.FromSlash(folderName)
	topKey := localPathKey(folderName, caseInsensitiveLocal)
	topStat, err := destRoot.Lstat(topNative)
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return localDownloadPlan{}, localDestinationError()
	}
	if topStat != nil {
		if isLink(topStat) || !topStat.IsDir() {
			return localDownloadPlan{}, localDestinationError()
		}
		if !overwrite {
			return localDownloadPlan{}, fileExists()
		}
		plan.knownDir[topKey] = true
	} else {
		plan.knownDir[topKey] = false
		plan.dirs = append(plan.dirs, folderName)
	}

	seen := make(map[string]bool, len(entries))
	for _, entry := range entries {
		if err := ctx.Err(); err != nil {
			return localDownloadPlan{}, err
		}
		localRel := folderName
		if entry.rel != "" {
			for component := range strings.SplitSeq(entry.rel, "/") {
				if !validLocalLeaf(component, windowsLocal) {
					return localDownloadPlan{}, localDestinationError()
				}
				localRel += "/" + component
			}
		}
		if len(target)+1+len(localRel) > maxRemotePath {
			return localDownloadPlan{}, localDestinationError()
		}
		key := localPathKey(localRel, caseInsensitiveLocal)
		if seen[key] {
			return localDownloadPlan{}, rpc.Error("FILE_NAME_CONFLICT", "远端目录中的名称在本机系统上存在重名冲突，未下载任何文件")
		}
		seen[key] = true

		if entry.info.IsDir() {
			plan.dirCount++
			if entry.rel == "" {
				continue
			}
			parentKey := localPathKey(path.Dir(localRel), caseInsensitiveLocal)
			if plan.knownDir[parentKey] {
				st, err := destRoot.Lstat(filepath.FromSlash(localRel))
				if err != nil && !errors.Is(err, fs.ErrNotExist) {
					return localDownloadPlan{}, localDestinationError()
				}
				if st != nil {
					if isLink(st) || !st.IsDir() {
						return localDownloadPlan{}, localDestinationError()
					}
					plan.knownDir[key] = true
					continue
				}
			}
			plan.knownDir[key] = false
			plan.dirs = append(plan.dirs, localRel)
			continue
		}

		var before fs.FileInfo
		parentKey := localPathKey(path.Dir(localRel), caseInsensitiveLocal)
		if plan.knownDir[parentKey] {
			st, err := destRoot.Lstat(filepath.FromSlash(localRel))
			if err != nil && !errors.Is(err, fs.ErrNotExist) {
				return localDownloadPlan{}, localDestinationError()
			}
			if st != nil {
				if isLink(st) || !st.Mode().IsRegular() {
					return localDownloadPlan{}, localDestinationError()
				}
				if !overwrite {
					return localDownloadPlan{}, fileExists()
				}
				before = st
			}
		}
		plan.files = append(plan.files, localDownloadFile{
			remote:     entry.path,
			remoteInfo: entry.info,
			localRel:   localRel,
			before:     before,
		})
	}
	return plan, nil
}

func (f *remoteFS) downloadFileIntoRoot(ctx context.Context, destRoot *os.Root, spec localDownloadFile) (int64, error) {
	relParent := path.Dir(spec.localRel)
	if err := checkLocalDir(destRoot, relParent); err != nil {
		return 0, err
	}
	beforeRemote, err := f.regular(spec.remote)
	if err != nil {
		return 0, err
	}
	if !sameFileState(beforeRemote, spec.remoteInfo) {
		return 0, fileConflict()
	}
	remoteFile, err := f.client.Open(f.wire(spec.remote))
	if err != nil {
		return 0, err
	}
	defer remoteFile.Close()

	tmpRel := relParent + "/.remoteinstaller-" + rpc.ID() + ".download"
	tmpNative := filepath.FromSlash(tmpRel)
	localFile, err := destRoot.OpenFile(tmpNative, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return 0, localDestinationError()
	}
	committed := false
	defer func() {
		if !committed {
			_ = destRoot.Remove(tmpNative)
		}
	}()

	n, copyErr := io.Copy(localFile, contextReader{ctx: ctx, r: remoteFile})
	var syncErr error
	if copyErr == nil {
		syncErr = localFile.Sync()
	}
	closeErr := localFile.Close()
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	if copyErr != nil || syncErr != nil || closeErr != nil {
		return 0, rpc.Error("DOWNLOAD_FAILED", "传输未完成，未替换本机目标；请检查连接、磁盘空间和权限")
	}

	afterRemote, err := f.regular(spec.remote)
	if err != nil {
		return 0, err
	}
	if n != beforeRemote.Size() || !sameFileState(beforeRemote, afterRemote) {
		return 0, fileConflict()
	}
	if err := checkLocalDir(destRoot, relParent); err != nil {
		return 0, err
	}
	dstNative := filepath.FromSlash(spec.localRel)
	current, err := destRoot.Lstat(dstNative)
	if spec.before == nil {
		if !errors.Is(err, fs.ErrNotExist) {
			return 0, localDestinationError()
		}
	} else if err != nil || !os.SameFile(spec.before, current) || !sameFileState(spec.before, current) {
		return 0, localDestinationError()
	}
	if ctx.Err() != nil {
		return 0, ctx.Err()
	}
	if err := destRoot.Rename(tmpNative, dstNative); err != nil {
		return 0, localDestinationError()
	}
	committed = true
	return n, nil
}
