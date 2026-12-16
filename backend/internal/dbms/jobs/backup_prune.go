package jobs

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// BackupPruneParams mirrors DbBackupPruneParams in packages/protocol/index.ts.
type BackupPruneParams struct {
	ConnectionID string `json:"connectionId"`
	DatabaseName string `json:"databaseName,omitempty"`
	KeepCount    *int   `json:"keepCount,omitempty"`
	KeepDays     *int   `json:"keepDays,omitempty"`
	DryRun       bool   `json:"dryRun,omitempty"`
	DeleteFiles  bool   `json:"deleteFiles,omitempty"`
}

// BackupPruneResult mirrors DbBackupPruneResult in packages/protocol/index.ts.
type BackupPruneResult struct {
	PrunedCount int      `json:"prunedCount"`
	FreedBytes  int64    `json:"freedBytes"`
	PrunedIDs   []string `json:"prunedIds"`
	DryRun      bool     `json:"dryRun"`
}

// ValidateManagedBackupFilePath validates that storagePath resolves (without symlinks or path traversal)
// strictly inside <dataDir>/db-backups/ or <dataDir>/db_backups/ and returns the cleaned real path.
func ValidateManagedBackupFilePath(storagePath, dataDir string) (string, error) {
	storagePath = strings.TrimSpace(storagePath)
	dataDir = strings.TrimSpace(dataDir)
	if storagePath == "" || dataDir == "" || strings.HasPrefix(storagePath, "remote://") || !filepath.IsAbs(storagePath) {
		return "", rpc.Error("BAD_PARAMS", "仅允许删除托管备份目录（db-backups / db_backups）内的本地备份文件")
	}

	absTarget, err := filepath.Abs(storagePath)
	if err != nil {
		return "", rpc.Error("BAD_PARAMS", "备份文件路径无效")
	}

	// Reject deleting through a symlink directly.
	if linfo, lErr := os.Lstat(absTarget); lErr == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			return "", rpc.Error("BAD_PARAMS", "禁止通过符号链接删除备份文件")
		}
		if !linfo.Mode().IsRegular() {
			return "", rpc.Error("BAD_PARAMS", "目标备份路径不是常规文件")
		}
	} else if !errors.Is(lErr, os.ErrNotExist) {
		return "", rpc.Error("BAD_PARAMS", "无法检查备份文件状态")
	}

	resolvedTarget, err := evalSymlinksAllowMissing(absTarget)
	if err != nil {
		return "", rpc.Error("BAD_PARAMS", "无法解析备份文件真实路径")
	}

	inManaged := false
	for _, sub := range []string{"db-backups", "db_backups"} {
		absManaged, mErr := filepath.Abs(filepath.Join(dataDir, sub))
		if mErr != nil {
			continue
		}
		resolvedManaged, rErr := evalSymlinksAllowMissing(absManaged)
		if rErr != nil {
			continue
		}
		if isStrictSubpath(resolvedTarget, resolvedManaged) {
			inManaged = true
			break
		}
	}
	if !inManaged {
		return "", rpc.Error("BAD_PARAMS", "出于安全隔离，仅允许删除 RelayDock 托管备份目录（db-backups / db_backups）内的备份文件")
	}
	return resolvedTarget, nil
}

// DeleteManagedBackupFile deletes a backup file ONLY if its symlink-resolved real path
// resides strictly inside <dataDir>/db-backups/ or <dataDir>/db_backups/
// (defending against path traversal, arbitrary paths, remote:// paths, and symlink escapes).
func DeleteManagedBackupFile(storagePath, dataDir string) error {
	resolvedTarget, err := ValidateManagedBackupFilePath(storagePath, dataDir)
	if err != nil {
		return err
	}
	if err := os.Remove(resolvedTarget); err != nil && !errors.Is(err, os.ErrNotExist) {
		return rpc.Error("INTERNAL", "删除本地托管备份文件失败")
	}
	return nil
}

func evalSymlinksAllowMissing(absPath string) (string, error) {
	resolved, err := filepath.EvalSymlinks(absPath)
	if err == nil {
		return filepath.Clean(resolved), nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	parent := filepath.Dir(absPath)
	leaf := filepath.Base(absPath)
	if parent == absPath {
		return filepath.Clean(absPath), nil
	}
	resolvedParent, pErr := evalSymlinksAllowMissing(parent)
	if pErr != nil {
		return "", pErr
	}
	return filepath.Clean(filepath.Join(resolvedParent, leaf)), nil
}

func isStrictSubpath(target, baseDir string) bool {
	t := filepath.Clean(target)
	b := filepath.Clean(baseDir)
	if runtime.GOOS == "windows" {
		t = strings.ToLower(t)
		b = strings.ToLower(b)
	}
	if t == b {
		return false
	}
	rel, err := filepath.Rel(b, t)
	if err != nil {
		return false
	}
	return rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

func parseBackupTime(raw string) time.Time {
	s := strings.TrimSpace(raw)
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.UTC()
		}
	}
	return time.Time{}
}

// PruneBackups evaluates keepCount and/or keepDays retention policies against persisted backup records,
// supporting dry-run previews and managed-directory-isolated file deletion.
func PruneBackups(ctx context.Context, store *state.Store, dataDir string, params BackupPruneParams, strictManagedFiles bool) (BackupPruneResult, error) {
	connID := strings.TrimSpace(params.ConnectionID)
	if connID == "" {
		return BackupPruneResult{}, rpc.Error("BAD_PARAMS", "清理备份记录需要指定数据库连接 connectionId")
	}
	if params.KeepCount != nil && (*params.KeepCount < 0 || *params.KeepCount > 10000) {
		return BackupPruneResult{}, rpc.Error("BAD_PARAMS", "保留份数 keepCount 必须在 0 到 10000 之间")
	}
	if params.KeepDays != nil && (*params.KeepDays < 0 || *params.KeepDays > 3650) {
		return BackupPruneResult{}, rpc.Error("BAD_PARAMS", "保留天数 keepDays 必须在 0 到 3650 之间")
	}
	if params.KeepCount == nil && params.KeepDays == nil {
		return BackupPruneResult{
			PrunedCount: 0,
			FreedBytes:  0,
			PrunedIDs:   []string{},
			DryRun:      params.DryRun,
		}, nil
	}

	records, err := store.ListDbBackups(ctx, connID, strings.TrimSpace(params.DatabaseName))
	if err != nil {
		return BackupPruneResult{}, err
	}

	// Sort newest-first deterministically so keepCount preserves the most recent backups.
	slices.SortFunc(records, func(a, b state.DbBackupRecord) int {
		ta := parseBackupTime(a.CreatedAt)
		tb := parseBackupTime(b.CreatedAt)
		if !ta.Equal(tb) {
			if ta.After(tb) {
				return -1
			}
			return 1
		}
		return strings.Compare(b.ID, a.ID)
	})

	now := time.Now().UTC()
	var cutoff time.Time
	hasCutoff := false
	if params.KeepDays != nil {
		cutoff = now.Add(-time.Duration(*params.KeepDays) * 24 * time.Hour)
		hasCutoff = true
	}

	var candidates []state.DbBackupRecord
	for idx, rec := range records {
		exceedsCount := params.KeepCount != nil && idx >= *params.KeepCount
		exceedsAge := false
		if hasCutoff {
			ts := parseBackupTime(rec.CreatedAt)
			if !ts.IsZero() && ts.Before(cutoff) {
				exceedsAge = true
			}
		}
		if exceedsCount || exceedsAge {
			candidates = append(candidates, rec)
		}
	}

	prunedIDs := make([]string, 0, len(candidates))
	var freedBytes int64

	if params.DryRun {
		for _, rec := range candidates {
			prunedIDs = append(prunedIDs, rec.ID)
			freedBytes += max(rec.SizeBytes, 0)
		}
		return BackupPruneResult{
			PrunedCount: len(prunedIDs),
			FreedBytes:  freedBytes,
			PrunedIDs:   prunedIDs,
			DryRun:      true,
		}, nil
	}

	// Pre-validate ALL candidate paths before deleting any file or record when strictManagedFiles is enabled,
	// so path traversal or symlink escape aborts atomically with zero side effects.
	if params.DeleteFiles && strictManagedFiles {
		for _, rec := range candidates {
			if _, vErr := ValidateManagedBackupFilePath(rec.StoragePath, dataDir); vErr != nil {
				return BackupPruneResult{}, vErr
			}
		}
	}

	for _, rec := range candidates {
		fileBytes := max(rec.SizeBytes, 0)
		if params.DeleteFiles {
			if fi, sErr := os.Lstat(strings.TrimSpace(rec.StoragePath)); sErr == nil && fi.Mode().IsRegular() {
				fileBytes = fi.Size()
			}
			if dErr := DeleteManagedBackupFile(rec.StoragePath, dataDir); dErr != nil {
				if strictManagedFiles {
					return BackupPruneResult{}, dErr
				}
				// In non-strict auto-retention mode, never delete unmanaged files; still remove expired metadata record.
				fileBytes = 0
			}
		}
		deleted, delErr := store.DeleteDbBackup(ctx, rec.ID)
		if delErr != nil {
			return BackupPruneResult{}, delErr
		}
		if deleted {
			prunedIDs = append(prunedIDs, rec.ID)
			freedBytes += fileBytes
		}
	}

	return BackupPruneResult{
		PrunedCount: len(prunedIDs),
		FreedBytes:  freedBytes,
		PrunedIDs:   prunedIDs,
		DryRun:      false,
	}, nil
}
