package dbms

import (
	"context"
	"encoding/json"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/dbms/jobs"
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
			if err := jobs.DeleteManagedBackupFile(rec.StoragePath, s.dataDir); err != nil {
				return nil, err
			}
		}
		deleted, err := s.store.DeleteDbBackup(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	case "db.backup.prune":
		var p jobs.BackupPruneParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return jobs.PruneBackups(ctx, s.store, s.dataDir, p, true)

	case "db.backup.inspectFile":
		var p struct {
			FileToken          string `json:"fileToken"`
			TargetConnectionID string `json:"targetConnectionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if strings.TrimSpace(p.FileToken) == "" {
			return nil, rpc.Error("BAD_PARAMS", "请先选择要检查的备份文件")
		}
		targetEngine := ""
		if strings.TrimSpace(p.TargetConnectionID) != "" {
			if conn, cErr := s.store.GetDbConnection(ctx, strings.TrimSpace(p.TargetConnectionID)); cErr == nil {
				targetEngine = conn.Engine
			}
		}
		return jobs.InspectBackupFile(strings.TrimSpace(p.FileToken), targetEngine)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的备份记录操作")
	}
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

	case "db.mongo.createCollection":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoCreateCollectionSpec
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
		res, err := sess.Conn.Document().CreateCollection(ctx, p.MongoCreateCollectionSpec, sess.Conn.ReadOnly())
		if err != nil {
			return nil, err
		}
		s.invalidateCompletion(sess.ConnectionID)
		return res, nil

	case "db.mongo.diff":
		var p struct {
			SourceConnectionID string `json:"sourceConnectionId"`
			TargetConnectionID string `json:"targetConnectionId"`
			driver.MongoDiffOptions
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		srcDoc, _, err := s.resolveMongoExecutorByConn(ctx, p.SourceConnectionID, p.SourceDatabase)
		if err != nil {
			return nil, err
		}
		dstDoc, _, err := s.resolveMongoExecutorByConn(ctx, p.TargetConnectionID, p.TargetDatabase)
		if err != nil {
			return nil, err
		}
		return srcDoc.DiffCollection(ctx, dstDoc, p.MongoDiffOptions)

	case "db.mongo.transfer":
		var p struct {
			SourceConnectionID string `json:"sourceConnectionId"`
			TargetConnectionID string `json:"targetConnectionId"`
			driver.MongoTransferOptions
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		srcDoc, _, err := s.resolveMongoExecutorByConn(ctx, p.SourceConnectionID, p.SourceDatabase)
		if err != nil {
			return nil, err
		}
		dstDoc, dstConn, err := s.resolveMongoExecutorByConn(ctx, p.TargetConnectionID, p.TargetDatabase)
		if err != nil {
			return nil, err
		}
		if dstConn.ReadOnly {
			return nil, rpc.Error("DB_READ_ONLY", "目标 MongoDB 连接处于只读模式，已拦截集合迁移")
		}
		if (p.DropTarget || (dstConn.EnvTag == "prod" && dstConn.SafeMode)) && !p.Confirmed {
			return nil, rpc.Error("DB_CONFIRM_REQUIRED", "执行目标集合覆盖或生产环境集合迁移前必须显式确认（confirmed: true）")
		}
		return srcDoc.TransferCollection(ctx, dstDoc, p.MongoTransferOptions, dstConn.ReadOnly)

	case "db.mongo.backup":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoBackupSpec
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
		return sess.Conn.Document().BackupDatabase(ctx, p.MongoBackupSpec)

	case "db.mongo.restore":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.MongoRestoreSpec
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
		if sess.Conn.ReadOnly() {
			return nil, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截备份恢复操作")
		}
		if (p.DropExisting || (sess.EnvTag == "prod" && sess.SafeMode)) && !p.Confirmed {
			return nil, rpc.Error("DB_CONFIRM_REQUIRED", "恢复 MongoDB 备份前必须显式确认（confirmed: true）")
		}
		res, err := sess.Conn.Document().RestoreDatabase(ctx, p.MongoRestoreSpec, sess.Conn.ReadOnly())
		if err != nil {
			return nil, err
		}
		s.invalidateCompletion(sess.ConnectionID)
		return res, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的 MongoDB 操作")
	}
}

func (s *Service) resolveMongoExecutorByConn(ctx context.Context, connID, database string) (driver.DocumentExecutor, state.DbConnection, error) {
	conn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, state.DbConnection{}, err
	}
	if !strings.EqualFold(conn.Engine, "mongodb") {
		return nil, conn, rpc.Error("DB_ENGINE_UNSUPPORTED", "所选连接不是 MongoDB 连接")
	}
	effectiveDB := strings.TrimSpace(database)
	if effectiveDB == "" {
		effectiveDB = strings.TrimSpace(conn.DatabaseName)
	}
	if pool, ok := s.sessions.Pools.PeekForDB(conn.ID, effectiveDB, conn.UpdatedAt); ok {
		if pool.Document() == nil {
			return nil, conn, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 MongoDB 文档操作")
		}
		return pool.Document(), conn, nil
	}
	cfg, err := s.resolveConfigFromModel(ctx, conn, nil, effectiveDB, "", false)
	if err != nil {
		return nil, conn, err
	}
	pool, err := s.sessions.Pools.Get(ctx, cfg, conn.UpdatedAt)
	if err != nil {
		if cfg.Dialer != nil && cfg.Dialer.Close != nil {
			cfg.Dialer.Close()
		}
		return nil, conn, err
	}
	if pool.Document() == nil {
		return nil, conn, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 MongoDB 文档操作")
	}
	return pool.Document(), conn, nil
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
