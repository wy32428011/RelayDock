package dbms

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// --- db.import.* ---

func (s *Service) handleImport(_ context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.import.inspectFile":
		var p ioengine.InspectFileParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return ioengine.InspectFile(p)
	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据导入操作")
	}
}

// --- db.profile.* ---

func (s *Service) handleProfile(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.profile.list":
		var p struct {
			Kind string `json:"kind"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		profiles, err := s.store.ListDbProfiles(ctx, p.Kind)
		if err != nil {
			return nil, err
		}
		return map[string]any{"profiles": profiles}, nil

	case "db.profile.save":
		var p struct {
			Profile struct {
				ID           string `json:"id"`
				Kind         string `json:"kind"`
				Name         string `json:"name"`
				Description  string `json:"description"`
				SourceConnID string `json:"sourceConnId"`
				TargetConnID string `json:"targetConnId"`
				SpecJSON     string `json:"specJson"`
			} `json:"profile"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		saved, err := s.store.SaveDbProfile(ctx, state.DbProfile{
			ID:           p.Profile.ID,
			Kind:         p.Profile.Kind,
			Name:         p.Profile.Name,
			Description:  p.Profile.Description,
			SourceConnID: p.Profile.SourceConnID,
			TargetConnID: p.Profile.TargetConnID,
			SpecJSON:     p.Profile.SpecJSON,
		})
		if err != nil {
			return nil, err
		}
		return map[string]any{"profile": saved}, nil

	case "db.profile.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.store.DeleteDbProfile(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的配置方案操作")
	}
}

// --- db.backup.* ---

func (s *Service) handleBackup(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.backup.list":
		var p struct {
			ConnectionID string `json:"connectionId"`
			Database     string `json:"database"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		backups, err := s.store.ListDbBackups(ctx, p.ConnectionID, p.Database)
		if err != nil {
			return nil, err
		}
		return map[string]any{"backups": backups}, nil

	case "db.backup.delete":
		var p struct {
			ID         string `json:"id"`
			DeleteFile bool   `json:"deleteFile"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if p.DeleteFile {
			rec, err := s.store.GetDbBackup(ctx, p.ID)
			if err != nil {
				return nil, err
			}
			if err := deleteManagedBackupFile(rec.StoragePath, s.dataDir); err != nil {
				return nil, err
			}
		}
		deleted, err := s.store.DeleteDbBackup(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的备份记录操作")
	}
}

// deleteManagedBackupFile deletes a backup file ONLY if its symlink-resolved real path
// resides strictly inside <dataDir>/db-backups/ (defending against path traversal and symlink escapes).
func deleteManagedBackupFile(storagePath, dataDir string) error {
	storagePath = strings.TrimSpace(storagePath)
	dataDir = strings.TrimSpace(dataDir)
	if storagePath == "" || dataDir == "" || strings.HasPrefix(storagePath, "remote://") || !filepath.IsAbs(storagePath) {
		return rpc.Error("BAD_PARAMS", "仅允许删除托管目录（db-backups）内的本地备份文件")
	}
	managedBase := filepath.Join(dataDir, "db-backups")
	absManaged, err := filepath.Abs(managedBase)
	if err != nil {
		return rpc.Error("BAD_PARAMS", "无法解析托管备份目录路径")
	}
	resolvedManaged, err := evalSymlinksAllowMissing(absManaged)
	if err != nil {
		return rpc.Error("BAD_PARAMS", "无法校验托管备份目录边界")
	}

	absTarget, err := filepath.Abs(storagePath)
	if err != nil {
		return rpc.Error("BAD_PARAMS", "备份文件路径无效")
	}

	// Reject deleting through a symlink directly
	if linfo, lErr := os.Lstat(absTarget); lErr == nil {
		if linfo.Mode()&os.ModeSymlink != 0 {
			return rpc.Error("BAD_PARAMS", "禁止通过符号链接删除备份文件")
		}
		if !linfo.Mode().IsRegular() {
			return rpc.Error("BAD_PARAMS", "目标备份路径不是常规文件")
		}
	} else if !errors.Is(lErr, os.ErrNotExist) {
		return rpc.Error("BAD_PARAMS", "无法检查备份文件状态")
	}

	resolvedTarget, err := evalSymlinksAllowMissing(absTarget)
	if err != nil {
		return rpc.Error("BAD_PARAMS", "无法解析备份文件真实路径")
	}
	if !isStrictSubpath(resolvedTarget, resolvedManaged) {
		return rpc.Error("BAD_PARAMS", "出于安全隔离，仅允许删除 RelayDock 托管备份目录（db-backups）内的备份文件")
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

// --- db.mongo.* ---

func (s *Service) handleMongo(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.mongo.find":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoFindSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		return sess.Conn.Document().Find(ctx, p.MongoFindSpec)

	case "db.mongo.aggregate":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoAggregateSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		return sess.Conn.Document().Aggregate(ctx, p.MongoAggregateSpec, sess.Conn.ReadOnly())

	case "db.mongo.mutate":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoMutateSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		return sess.Conn.Document().Mutate(ctx, p.MongoMutateSpec, sess.Conn.ReadOnly())

	case "db.mongo.indexes":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoIndexesSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		indexes, err := sess.Conn.Document().Indexes(ctx, p.MongoIndexesSpec, sess.Conn.ReadOnly())
		if err != nil {
			return nil, err
		}
		return map[string]any{"indexes": indexes}, nil

	case "db.mongo.validation":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoValidationSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		return sess.Conn.Document().Validation(ctx, p.MongoValidationSpec, sess.Conn.ReadOnly())

	case "db.mongo.gridfs.list":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoGridFSListSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		files, hasMore, err := sess.Conn.Document().GridFSList(ctx, p.MongoGridFSListSpec)
		if err != nil {
			return nil, err
		}
		return map[string]any{"files": files, "hasMore": hasMore}, nil

	case "db.mongo.gridfs.upload":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoGridFSUploadSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		file, err := sess.Conn.Document().GridFSUpload(ctx, p.MongoGridFSUploadSpec, sess.Conn.ReadOnly())
		if err != nil {
			return nil, err
		}
		return map[string]any{"file": file}, nil

	case "db.mongo.gridfs.download":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoGridFSDownloadSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		bytesWritten, filename, err := sess.Conn.Document().GridFSDownload(ctx, p.MongoGridFSDownloadSpec)
		if err != nil {
			return nil, err
		}
		return map[string]any{"bytesWritten": bytesWritten, "filename": filename}, nil

	case "db.mongo.gridfs.delete":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoGridFSDeleteSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.Document() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 MongoDB 连接")
		}
		deleted, err := sess.Conn.Document().GridFSDelete(ctx, p.MongoGridFSDeleteSpec, sess.Conn.ReadOnly())
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的 MongoDB 操作")
	}
}

// --- db.sqlite.* ---

func (s *Service) handleSQLite(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.sqlite.remoteSync":
		var p struct {
			ConnectionID   string `json:"connectionId"`
			Action         string `json:"action"`
			ForceOverwrite bool   `json:"forceOverwrite"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.remoteSQLiteSync(ctx, p.ConnectionID, p.Action, p.ForceOverwrite)
	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的 SQLite 操作")
	}
}
