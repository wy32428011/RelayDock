package jobs

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func (m *Manager) executeBackup(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, error) {
	if spec.ExecutionLocation == "remote_host" {
		return m.executeRemoteDumpOrBackup(ctx, job, spec, true)
	}

	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在建立一致性备份连接并准备目标文件...", 5); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	opts := BackupJobOptions{}
	if spec.BackupOptions != nil {
		opts = *spec.BackupOptions
	}
	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		if opts.Compress {
			format = "sql_gz"
		} else {
			format = "sql"
		}
	}
	if opts.Compress && format == "sql" {
		format = "sql_gz"
	}
	includeData := true
	if opts.IncludeData != nil {
		includeData = *opts.IncludeData
	}

	objects := opts.Objects
	if len(objects) == 0 {
		objects = spec.Objects
	}

	cfg, err := m.resolve(ctx, spec.SourceConnectionID, spec.DatabaseName, spec.SchemaName, true)
	if err != nil {
		return nil, err
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, err
	}
	defer conn.Close()
	rj.setConn(conn)
	defer rj.setConn(nil)

	ext := ".sql"
	if format == "sql_gz" {
		ext = ".sql.gz"
	} else if format == "sqlite_file" {
		ext = ".db"
	}

	destPath, err := m.resolveBackupDestPath(spec, cfg.ConnectionID, ext)
	if err != nil {
		return nil, err
	}

	// Consistent snapshot transaction when supported
	singleTx := true
	if opts.SingleTransaction != nil {
		singleTx = *opts.SingleTransaction
	}
	startedTx := false
	if singleTx && format != "sqlite_file" && conn.Capabilities().Transactions {
		if err := conn.TxBegin(ctx, true, "REPEATABLE READ"); err == nil {
			startedTx = true
			defer func() {
				if startedTx {
					_ = conn.TxRollback(context.Background(), "")
				}
			}()
		}
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "backing_up", fmt.Sprintf("正在生成一致性逻辑备份（%s）...", format), 15); !ok {
		return nil, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始备份数据库（引擎：%s，格式：%s，输出：%s）", cfg.Engine, format, filepath.Base(destPath)))

	dir := filepath.Dir(destPath)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return nil, rpc.Error("INTERNAL", "无法创建备份存储目录")
	}

	tmp, err := os.CreateTemp(dir, ".rd-backup-*.tmp")
	if err != nil {
		return nil, rpc.Error("INTERNAL", "无法创建备份临时文件")
	}
	tmpPath := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()
	_ = tmp.Chmod(0600)

	var tablesCount int
	var totalRows int64
	var totalBytes int64
	var digest string

	if format == "sqlite_file" && cfg.Engine == "sqlite" {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		// Run SQLite VACUUM INTO for a hot consistent snapshot without mutating the source file.
		// Note: executeBackup opens `conn` with forceReadOnly=true (which sets query_only=ON and blocks Exec),
		// so we open a dedicated handle to execute read-only-source VACUUM INTO directly.
		quotedTmp := conn.Dialect().FormatLiteral(tmpPath)
		vacuumOK := false
		for _, roFlag := range []bool{true, false} {
			if srcDB, oErr := sql.Open("sqlite", sqliteLocalFileDSN(cfg.FilePath, roFlag)); oErr == nil {
				if _, vErr := srcDB.ExecContext(ctx, "VACUUM INTO "+quotedTmp); vErr == nil {
					vacuumOK = true
				}
				_ = srcDB.Close()
			}
			if vacuumOK {
				break
			}
			_ = os.Remove(tmpPath)
		}
		if !vacuumOK {
			return nil, rpc.Error("DB_EXPORT_FAILED", "SQLite 物理快照备份失败：无法执行 VACUUM INTO 导出一致性快照")
		}
		_ = os.Chmod(tmpPath, 0600)
		if vErr := verifySQLiteFileIntegrity(ctx, tmpPath); vErr != nil {
			return nil, rpc.Error("DB_EXPORT_FAILED", "SQLite 物理快照完整性校验失败："+vErr.Error())
		}
		h, sz, hErr := hashLocalFile(tmpPath)
		if hErr != nil {
			return nil, hErr
		}
		digest, totalBytes = h, sz
	} else {
		hasher := sha256.New()
		fileMW := io.MultiWriter(tmp, hasher)
		var outWriter io.Writer
		var gzWriter *gzip.Writer
		var bw *bufio.Writer

		if format == "sql_gz" {
			gzWriter = gzip.NewWriter(fileMW)
			bw = bufio.NewWriterSize(gzWriter, ioengine.StreamBufSize)
			outWriter = bw
		} else {
			bw = bufio.NewWriterSize(fileMW, ioengine.StreamBufSize)
			outWriter = bw
		}

		lastProgress := time.Now()
		var dumpErr error
		tablesCount, totalRows, dumpErr = driver.DumpSQLWithOptions(ctx, conn, spec.DatabaseName, spec.SchemaName, objects, driver.DumpOptions{
			IncludeData:      includeData,
			IncludeViews:     opts.IncludeViews,
			IncludeRoutines:  opts.IncludeRoutines,
			IncludeTriggers:  opts.IncludeTriggers,
			IncludeEvents:    opts.IncludeEvents,
			IncludeSequences: opts.IncludeSequences,
		}, outWriter, func(table string, rows, written int64) {
			if time.Since(lastProgress) >= 250*time.Millisecond {
				lastProgress = time.Now()
				if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "backing_up", fmt.Sprintf("正在备份表 %s（累计 %d 行）", table, rows), 55); ok {
					r, b := rows, written
					m.emitProgress(updated, &r, nil, &b, nil)
				}
			}
		})
		if dumpErr != nil {
			if gzWriter != nil {
				_ = gzWriter.Close()
			}
			_ = tmp.Close()
			return nil, dumpErr
		}
		if err := bw.Flush(); err != nil {
			_ = tmp.Close()
			return nil, rpc.Error("INTERNAL", "刷新备份缓冲区失败")
		}
		if gzWriter != nil {
			if err := gzWriter.Close(); err != nil {
				_ = tmp.Close()
				return nil, rpc.Error("INTERNAL", "关闭 gzip 压缩流失败")
			}
		}
		if fi, err := tmp.Stat(); err == nil {
			totalBytes = fi.Size()
		}
		if err := tmp.Close(); err != nil {
			return nil, rpc.Error("INTERNAL", "关闭备份文件失败")
		}
		digest = hex.EncodeToString(hasher.Sum(nil))
	}

	if err := os.Rename(tmpPath, destPath); err != nil {
		return nil, rpc.Error("INTERNAL", "保存备份目标文件失败")
	}
	keep = true

	rec, saveErr := m.store.SaveDbBackup(ctx, state.DbBackupRecord{
		ConnectionID: spec.SourceConnectionID,
		DatabaseName: spec.DatabaseName,
		JobID:        job.ID,
		Format:       format,
		StoragePath:  destPath,
		SizeBytes:    totalBytes,
		SHA256:       digest,
		Comment:      opts.Comment,
	})
	if saveErr != nil {
		m.appendLog(job.ID, "warn", "备份文件已写入但元数据入库失败："+saveErr.Error())
	}

	summary := map[string]any{
		"backupId":   rec.ID,
		"outputName": filepath.Base(destPath),
		"format":     format,
		"tables":     tablesCount,
		"rows":       totalRows,
		"bytes":      totalBytes,
		"sha256":     digest,
	}

	// Automatically enforce retention policy if configured on BackupJobOptions.
	if saveErr == nil && (opts.RetentionMaxCount != nil || opts.RetentionMaxDays != nil) {
		pruneRes, pErr := PruneBackups(ctx, m.store, m.dataDir, BackupPruneParams{
			ConnectionID: spec.SourceConnectionID,
			DatabaseName: spec.DatabaseName,
			KeepCount:    opts.RetentionMaxCount,
			KeepDays:     opts.RetentionMaxDays,
			DryRun:       false,
			DeleteFiles:  true,
		}, false)
		if pErr != nil {
			m.appendLog(job.ID, "warn", "备份保留策略自动清理遇到警告："+pErr.Error())
		} else if pruneRes.PrunedCount > 0 {
			summary["prunedCount"] = pruneRes.PrunedCount
			summary["prunedIds"] = pruneRes.PrunedIDs
			summary["freedBytes"] = pruneRes.FreedBytes
			m.appendLog(job.ID, "info", fmt.Sprintf("已按保留策略自动清理 %d 份过期备份（释放 %d 字节）", pruneRes.PrunedCount, pruneRes.FreedBytes))
		}
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("备份完成：%d 张表，%d 行，%d 字节，SHA-256=%s", tablesCount, totalRows, totalBytes, digest[:16]+"..."))
	return summary, nil
}

func (m *Manager) resolveBackupDestPath(spec JobSpec, connID, ext string) (string, error) {
	dbPart := sanitizeFilePart(nonEmptyOr(spec.DatabaseName, "database"))
	ts := time.Now().UTC().Format("20060102-150405.000")
	var suffixBytes [4]byte
	_, _ = rand.Read(suffixBytes[:])
	fileName := fmt.Sprintf("%s-%s-%s%s", dbPart, ts, hex.EncodeToString(suffixBytes[:]), ext)

	if strings.TrimSpace(spec.OutputToken) != "" {
		dest := strings.TrimSpace(spec.OutputToken)
		if fi, err := os.Stat(dest); err == nil && fi.IsDir() {
			return filepath.Join(dest, fileName), nil
		}
		return dest, nil
	}
	if strings.TrimSpace(m.dataDir) == "" {
		return "", rpc.Error("BAD_PARAMS", "请指定备份输出文件路径或托管备份目录")
	}
	return filepath.Join(m.dataDir, "db-backups", connID, fileName), nil
}

func (m *Manager) executeRestore(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	if spec.ExecutionLocation == "remote_host" {
		return m.executeRemoteRestore(ctx, job, spec)
	}

	mode := strings.ToLower(strings.TrimSpace(spec.Mode))
	if mode == "" && spec.RestoreOptions != nil {
		mode = strings.ToLower(strings.TrimSpace(spec.RestoreOptions.Mode))
	}
	if mode == "" {
		mode = "execute"
	}

	dropExisting := spec.RestoreOptions != nil && spec.RestoreOptions.DropExisting

	sourcePath, backupFormat, err := m.resolveRestoreSourceInfo(ctx, spec)
	if err != nil {
		return nil, 0, err
	}

	var filterObjs []string
	if spec.RestoreOptions != nil && len(spec.RestoreOptions.Objects) > 0 {
		filterObjs = spec.RestoreOptions.Objects
	} else if len(spec.Objects) > 0 {
		filterObjs = spec.Objects
	}

	isNB3, nb3Err := IsNavicatNB3File(sourcePath)
	if nb3Err != nil {
		return nil, 0, nb3Err
	}
	if isNB3 {
		if mode == "extract_sql" {
			summary, exErr := m.executeExtractNavicatNB3(ctx, job, spec, sourcePath, filterObjs, dropExisting)
			return summary, 0, exErr
		}
		return m.executeRestoreNavicatNB3(ctx, rj, job, spec, sourcePath, filterObjs, dropExisting)
	}

	isSQLitePhysical, magicErr := isSQLitePhysicalBackup(sourcePath, backupFormat)
	if magicErr != nil {
		return nil, 0, magicErr
	}

	if mode == "extract_sql" {
		if isSQLitePhysical {
			return nil, 0, rpc.Error("BAD_PARAMS", "SQLite 物理快照备份（.db）不支持 extract_sql 文本提取，请直接执行还原或先打开该 SQLite 文件进行逻辑转储")
		}
		summary, exErr := m.executeExtractSQL(ctx, job, spec, sourcePath, filterObjs, dropExisting)
		return summary, 0, exErr
	}

	if isSQLitePhysical {
		summary, sErr := m.executeRestoreSQLiteFile(ctx, job, spec, sourcePath)
		return summary, 0, sErr
	}

	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在打开备份文件并建立目标连接...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	srcReader, closeSrc, totalBytes, err := openBackupSQLReader(sourcePath)
	if err != nil {
		return nil, 0, err
	}
	defer closeSrc()

	connID := m.writeTargetConnID(spec)
	cfg, err := m.resolve(ctx, connID, spec.DatabaseName, spec.SchemaName, false)
	if err != nil {
		return nil, 0, err
	}
	if cfg.ReadOnly {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行还原任务")
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, err
	}
	defer conn.Close()
	rj.setConn(conn)
	defer rj.setConn(nil)

	continueOnError := spec.ContinueOnError || (spec.RestoreOptions != nil && spec.RestoreOptions.ContinueOnError)

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "restoring", "正在流式还原 SQL 备份...", 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始从 %s 还原数据库（引擎：%s，对象过滤：%d 项，覆盖已有对象：%v）", filepath.Base(sourcePath), cfg.Engine, len(filterObjs), dropExisting))

	if dropExisting && strings.EqualFold(cfg.Engine, "sqlite") {
		if _, _, fkErr := conn.Exec(ctx, "PRAGMA foreign_keys = OFF"); fkErr != nil {
			m.appendLog(job.ID, "warn", "还原前关闭 SQLite 外键检查失败："+sqlutil.RedactSQL(fkErr.Error()))
		} else {
			defer func() {
				_, _, _ = conn.Exec(context.Background(), "PRAGMA foreign_keys = ON")
			}()
		}
	}

	cr := &countingReader{r: srcReader}
	scanner := sqlutil.NewStreamScanner(cr, cfg.Engine)

	var (
		executed       int64
		succeeded      int64
		failed         int64
		skipped        int64
		totalAffected  int64
		lastDroppedKey string
		lastProgress   = time.Now()
	)

	for {
		if err := ctx.Err(); err != nil {
			return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed, "skipped": skipped}, int(failed), err
		}
		stmt, nextErr := scanner.Next()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed}, int(failed), nextErr
		}
		if len(filterObjs) > 0 && !statementMatchesObjects(cfg.Engine, stmt.Text, filterObjs) {
			skipped++
			continue
		}

		nextDroppedKey := ""
		if dropExisting {
			if dropKey, isDrop := parseDropTargetKey(cfg.Engine, stmt.Text); isDrop {
				nextDroppedKey = dropKey
			} else if target, isCreate := parseCreateDropTarget(cfg.Engine, stmt.Text); isCreate {
				if target.normKey == "" || target.normKey != lastDroppedKey {
					if dropErr := execPreDropForRestore(ctx, conn, cfg.Engine, target); dropErr != nil {
						failed++
						safeErr := sqlutil.RedactSQL(dropErr.Error())
						m.appendLog(job.ID, "error", fmt.Sprintf("还原第 %d 句（第 %d 行）前置 DROP 失败：%s", executed+1, stmt.StartLine, safeErr))
						if !continueOnError {
							return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed, "skipped": skipped}, int(failed), rpc.Error("DB_QUERY_FAILED", safeErr)
						}
					}
				}
			}
		}

		executed++
		aff, execErr := execAnyStatement(ctx, conn, stmt.Text)
		if execErr != nil {
			lastDroppedKey = ""
			failed++
			safeErr := sqlutil.RedactSQL(execErr.Error())
			m.appendLog(job.ID, "error", fmt.Sprintf("还原第 %d 句（第 %d 行）失败：%s", executed, stmt.StartLine, safeErr))
			if !continueOnError {
				return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed, "skipped": skipped}, int(failed), rpc.Error("DB_QUERY_FAILED", safeErr)
			}
		} else {
			lastDroppedKey = nextDroppedKey
			succeeded++
			totalAffected += aff
		}

		if time.Since(lastProgress) >= 250*time.Millisecond {
			lastProgress = time.Now()
			pct := 50.0
			if totalBytes > 0 {
				pct = min(95.0, 10.0+85.0*float64(cr.n)/float64(totalBytes))
			}
			if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "restoring", fmt.Sprintf("已还原 %d 句 SQL（成功 %d，失败 %d）", executed, succeeded, failed), pct); ok {
				ex := executed
				m.emitProgress(updated, &ex, nil, nil, nil)
			}
		}
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("数据库还原完成：执行 %d 句，成功 %d，失败 %d，跳过 %d", executed, succeeded, failed, skipped))
	return map[string]any{
		"mode":         "execute",
		"sourceName":   filepath.Base(sourcePath),
		"executed":     executed,
		"succeeded":    succeeded,
		"failed":       failed,
		"skipped":      skipped,
		"affectedRows": totalAffected,
	}, int(failed), nil
}

func (m *Manager) executeExtractSQL(ctx context.Context, job state.DbJob, spec JobSpec, sourcePath string, filterObjs []string, dropExisting bool) (map[string]any, error) {
	if strings.TrimSpace(spec.OutputToken) == "" {
		return nil, rpc.Error("BAD_PARAMS", "extract_sql 提取模式需要指定输出 SQL 文件路径（outputToken）")
	}
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在打开备份文件准备提取 SQL...", 5); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	srcReader, closeSrc, _, err := openBackupSQLReader(sourcePath)
	if err != nil {
		return nil, err
	}
	defer closeSrc()

	destPath := strings.TrimSpace(spec.OutputToken)
	if fi, err := os.Stat(destPath); err == nil && fi.IsDir() {
		destPath = filepath.Join(destPath, fmt.Sprintf("extracted-%s.sql", time.Now().UTC().Format("20060102-150405")))
	}
	dir := filepath.Dir(destPath)
	tmp, err := os.CreateTemp(dir, ".rd-extract-*.sql.tmp")
	if err != nil {
		return nil, rpc.Error("DB_EXPORT_FAILED", "无法创建提取 SQL 临时文件")
	}
	tmpPath := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()
	_ = tmp.Chmod(0600)

	dialect := ""
	if connID := m.targetConnID(spec); connID != "" {
		if c, cErr := m.store.GetDbConnection(ctx, connID); cErr == nil {
			dialect = c.Engine
		}
	}
	if dialect == "" && spec.RestoreOptions != nil && strings.TrimSpace(spec.RestoreOptions.BackupID) != "" {
		if rec, rErr := m.store.GetDbBackup(ctx, spec.RestoreOptions.BackupID); rErr == nil && rec.ConnectionID != "" {
			if c, cErr := m.store.GetDbConnection(ctx, rec.ConnectionID); cErr == nil {
				dialect = c.Engine
			}
		}
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "extracting", "正在从备份按对象选择性提取 SQL（不修改数据库）...", 15); !ok {
		_ = tmp.Close()
		return nil, errors.New("无法更新任务状态")
	}

	hasher := sha256.New()
	bw := bufio.NewWriterSize(io.MultiWriter(tmp, hasher), ioengine.StreamBufSize)
	_, _ = fmt.Fprintf(bw, "-- RelayDock Extracted SQL from %s\n-- Generated: %s\n\n", filepath.Base(sourcePath), time.Now().UTC().Format(time.RFC3339))

	scanner := sqlutil.NewStreamScanner(srcReader, dialect)
	var (
		extracted      int64
		skipped        int64
		lastDroppedKey string
	)
	for {
		if err := ctx.Err(); err != nil {
			_ = tmp.Close()
			return nil, err
		}
		stmt, nextErr := scanner.Next()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			_ = tmp.Close()
			return nil, nextErr
		}
		if len(filterObjs) > 0 && !statementMatchesObjects(dialect, stmt.Text, filterObjs) {
			skipped++
			continue
		}
		if dropExisting {
			if dropKey, isDrop := parseDropTargetKey(dialect, stmt.Text); isDrop {
				lastDroppedKey = dropKey
			} else {
				if target, isCreate := parseCreateDropTarget(dialect, stmt.Text); isCreate {
					if target.normKey == "" || target.normKey != lastDroppedKey {
						if dropSQL, _, _, ok := buildDropSQLForRestore(dialect, target); ok {
							if _, err := bw.WriteString(dropSQL + ";\n\n"); err != nil {
								_ = tmp.Close()
								return nil, err
							}
							extracted++
						}
					}
				}
				lastDroppedKey = ""
			}
		}
		text := strings.TrimSpace(stmt.Text)
		if !strings.HasSuffix(text, ";") {
			text += ";"
		}
		if _, err := bw.WriteString(text + "\n\n"); err != nil {
			_ = tmp.Close()
			return nil, err
		}
		extracted++
	}

	if err := bw.Flush(); err != nil {
		_ = tmp.Close()
		return nil, rpc.Error("DB_EXPORT_FAILED", "刷新提取 SQL 文件缓冲失败")
	}
	var totalBytes int64
	if fi, err := tmp.Stat(); err == nil {
		totalBytes = fi.Size()
	}
	if err := tmp.Close(); err != nil {
		return nil, rpc.Error("DB_EXPORT_FAILED", "关闭提取 SQL 文件失败")
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return nil, rpc.Error("DB_EXPORT_FAILED", "保存提取 SQL 文件失败")
	}
	keep = true

	digest := hex.EncodeToString(hasher.Sum(nil))
	m.appendLog(job.ID, "info", fmt.Sprintf("SQL 提取完成：提取 %d 句，跳过 %d 句，输出 %s（%d 字节）", extracted, skipped, filepath.Base(destPath), totalBytes))
	return map[string]any{
		"mode":       "extract_sql",
		"sourceName": filepath.Base(sourcePath),
		"outputName": filepath.Base(destPath),
		"extracted":  extracted,
		"skipped":    skipped,
		"bytes":      totalBytes,
		"sha256":     digest,
	}, nil
}

func (m *Manager) resolveRestoreSourcePath(ctx context.Context, spec JobSpec) (string, error) {
	path, _, err := m.resolveRestoreSourceInfo(ctx, spec)
	return path, err
}

func (m *Manager) resolveRestoreSourceInfo(ctx context.Context, spec JobSpec) (string, string, error) {
	if strings.TrimSpace(spec.SourceToken) != "" {
		format := ""
		if spec.BackupOptions != nil {
			format = strings.TrimSpace(spec.BackupOptions.Format)
		}
		return strings.TrimSpace(spec.SourceToken), format, nil
	}
	if spec.RestoreOptions != nil && strings.TrimSpace(spec.RestoreOptions.BackupID) != "" {
		rec, err := m.store.GetDbBackup(ctx, spec.RestoreOptions.BackupID)
		if err != nil {
			return "", "", err
		}
		if strings.HasPrefix(rec.StoragePath, "remote://") {
			return "", "", rpc.Error("BAD_PARAMS", "所选备份位于远端主机，请使用 executionLocation: 'remote_host' 还原")
		}
		return rec.StoragePath, rec.Format, nil
	}
	return "", "", rpc.Error("BAD_PARAMS", "还原任务需要提供本地备份文件（sourceToken）或备份记录 ID（restoreOptions.backupId）")
}

var sqlite3MagicHeader = []byte("SQLite format 3\x00")

func isSQLitePhysicalBackup(filePath, formatHint string) (bool, error) {
	if strings.EqualFold(strings.TrimSpace(formatHint), "sqlite_file") {
		return true, nil
	}
	f, root, _, err := ioengine.OpenLocalFileRoot(filePath)
	if err != nil {
		return false, err
	}
	defer func() {
		_ = f.Close()
		_ = root.Close()
	}()
	var hdr [16]byte
	n, _ := io.ReadFull(f, hdr[:])
	if n == len(sqlite3MagicHeader) && bytes.Equal(hdr[:], sqlite3MagicHeader) {
		return true, nil
	}
	return false, nil
}

func sqliteLocalFileDSN(path string, readOnly bool) string {
	slash := filepath.ToSlash(path)
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	mode := "rwc"
	if readOnly {
		mode = "ro"
	}
	q := url.Values{
		"mode":    {mode},
		"_pragma": {"busy_timeout(5000)", "trusted_schema(0)"},
	}
	return (&url.URL{Scheme: "file", Path: slash, RawQuery: q.Encode()}).String()
}

func verifySQLiteFileIntegrity(ctx context.Context, dbPath string) error {
	db, err := sql.Open("sqlite", sqliteLocalFileDSN(dbPath, true))
	if err != nil {
		return rpc.Error("DB_QUERY_FAILED", "无法打开 SQLite 物理备份文件进行完整性校验")
	}
	defer db.Close()
	var res string
	if err := db.QueryRowContext(ctx, "PRAGMA integrity_check").Scan(&res); err != nil {
		return rpc.Error("DB_QUERY_FAILED", "SQLite 物理备份文件完整性检查失败："+sqlutil.RedactSQL(err.Error()))
	}
	if !strings.EqualFold(strings.TrimSpace(res), "ok") {
		return rpc.Error("DB_QUERY_FAILED", "SQLite 物理备份文件完整性异常："+res)
	}
	return nil
}

func (m *Manager) executeRestoreSQLiteFile(ctx context.Context, job state.DbJob, spec JobSpec, sourcePath string) (map[string]any, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在校验 SQLite 物理备份完整性并准备目标路径...", 10); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	connID := m.writeTargetConnID(spec)
	cfg, err := m.resolve(ctx, connID, spec.DatabaseName, spec.SchemaName, false)
	if err != nil {
		return nil, err
	}
	if cfg.Dialer != nil && cfg.Dialer.Close != nil {
		defer cfg.Dialer.Close()
	}
	if cfg.ReadOnly {
		return nil, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行还原任务")
	}
	if !strings.EqualFold(cfg.Engine, "sqlite") {
		return nil, rpc.Error("BAD_PARAMS", "SQLite 物理备份文件（sqlite_file / .db）仅允许还原至 SQLite 目标连接")
	}

	var targetPath string
	if cfg.ManagedRemoteSnapshot {
		targetPath, err = driver.ValidateManagedRemoteSQLitePath(cfg.FilePath, m.dataDir, cfg.ConnectionID)
	} else {
		targetPath, err = driver.ValidateSQLitePath(cfg.FilePath, m.dataDir)
	}
	if err != nil {
		return nil, err
	}

	// Verify source SQLite file header + PRAGMA integrity_check before touching target.
	if err := verifySQLiteFileIntegrity(ctx, sourcePath); err != nil {
		return nil, err
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "restoring", "正在安全写入并验证 SQLite 物理数据库...", 45); !ok {
		return nil, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始物理还原 SQLite 备份 %s -> %s", filepath.Base(sourcePath), filepath.Base(targetPath)))

	targetDir := filepath.Dir(targetPath)
	if err := os.MkdirAll(targetDir, 0700); err != nil {
		return nil, rpc.Error("INTERNAL", "无法创建目标 SQLite 所在目录")
	}
	tmp, err := os.CreateTemp(targetDir, ".rd-sqlite-restore-*.db.tmp")
	if err != nil {
		return nil, rpc.Error("INTERNAL", "无法创建 SQLite 还原临时文件")
	}
	tmpPath := tmp.Name()
	_ = tmp.Close()
	_ = os.Remove(tmpPath)
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()

	// Prefer VACUUM INTO for a compacted, consistent single-file image; fall back to streaming file copy if VACUUM INTO is disallowed.
	vacuumed := false
	if srcDB, oErr := sql.Open("sqlite", sqliteLocalFileDSN(sourcePath, true)); oErr == nil {
		quotedTmp := "'" + strings.ReplaceAll(tmpPath, "'", "''") + "'"
		if _, vErr := srcDB.ExecContext(ctx, "VACUUM INTO "+quotedTmp); vErr == nil {
			vacuumed = true
		}
		_ = srcDB.Close()
	}
	if !vacuumed {
		sf, root, _, oErr := ioengine.OpenLocalFileRoot(sourcePath)
		if oErr != nil {
			return nil, oErr
		}
		dst, cErr := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
		if cErr != nil {
			_ = sf.Close()
			_ = root.Close()
			return nil, rpc.Error("INTERNAL", "无法写入 SQLite 还原临时文件")
		}
		_, cpErr := io.Copy(dst, sf)
		syncErr := dst.Sync()
		closeErr := dst.Close()
		_ = sf.Close()
		_ = root.Close()
		if cpErr != nil || syncErr != nil || closeErr != nil {
			return nil, rpc.Error("INTERNAL", "复制 SQLite 物理备份文件失败")
		}
	}
	_ = os.Chmod(tmpPath, 0600)

	// Re-verify integrity of the staged destination file before atomic replacement.
	if err := verifySQLiteFileIntegrity(ctx, tmpPath); err != nil {
		return nil, err
	}
	digest, totalBytes, err := hashLocalFile(tmpPath)
	if err != nil {
		return nil, err
	}

	if _, ok := m.transition(job.ID, state.DbJobStateVerifying, "verifying", "完整性校验通过，正在释放连接句柄并原子替换目标 SQLite 文件...", 85); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	// Close all active PinnedSessions and evict MetaPool entries for this connection BEFORE
	// deleting WAL/SHM sidecars or renaming the database file (prevents stale inodes on Linux
	// and file-in-use rename errors on Windows).
	if m.closeConn != nil && connID != "" {
		m.closeConn(connID)
		m.appendLog(job.ID, "info", "已关闭目标 SQLite 连接的活跃会话并释放连接池句柄")
	}

	// Clean stale WAL/SHM/journal sidecars before atomic rename so SQLite opens the fresh image cleanly.
	for _, suffix := range []string{"-wal", "-shm", "-journal"} {
		_ = os.Remove(targetPath + suffix)
	}
	if err := os.Rename(tmpPath, targetPath); err != nil {
		return nil, rpc.Error("INTERNAL", "原子替换目标 SQLite 数据库文件失败")
	}
	keep = true

	m.appendLog(job.ID, "info", fmt.Sprintf("SQLite 物理还原完成：%s（%d 字节，PRAGMA integrity_check = ok）", filepath.Base(targetPath), totalBytes))
	return map[string]any{
		"mode":       "sqlite_file",
		"format":     "sqlite_file",
		"sourceName": filepath.Base(sourcePath),
		"targetName": filepath.Base(targetPath),
		"bytes":      totalBytes,
		"sha256":     digest,
		"integrity":  "ok",
		"vacuumed":   vacuumed,
	}, nil
}

func openBackupSQLReader(filePath string) (io.Reader, func(), int64, error) {
	f, root, _, err := ioengine.OpenLocalFileRoot(filePath)
	if err != nil {
		return nil, nil, 0, err
	}
	var size int64
	if fi, sErr := f.Stat(); sErr == nil {
		size = fi.Size()
	}
	br := bufio.NewReaderSize(f, ioengine.StreamBufSize)
	magic, _ := br.Peek(2)
	if len(magic) == 2 && magic[0] == 0x1F && magic[1] == 0x8B {
		gz, gErr := gzip.NewReader(br)
		if gErr != nil {
			_ = f.Close()
			_ = root.Close()
			return nil, nil, 0, rpc.Error("BAD_PARAMS", "无法解压 .gz 备份文件："+gErr.Error())
		}
		return gz, func() {
			_ = gz.Close()
			_ = f.Close()
			_ = root.Close()
		}, size, nil
	}
	return br, func() {
		_ = f.Close()
		_ = root.Close()
	}, size, nil
}

func statementMatchesObjects(dialect, stmtText string, objects []string) bool {
	if len(objects) == 0 {
		return true
	}
	want := make(map[string]bool, len(objects))
	for _, o := range objects {
		n := strings.ToLower(stripSQLQuotes(strings.TrimSpace(o)))
		if n != "" {
			want[n] = true
		}
	}
	toks := sqlutil.SignificantTokens(dialect, stmtText)
	if len(toks) < 2 {
		return false
	}
	up0 := strings.ToUpper(toks[0].Text)
	// Extract target object name from CREATE/DROP/ALTER/INSERT/TRUNCATE/UPDATE/DELETE statements
	var candidates []string
	switch up0 {
	case "CREATE":
		// CREATE [OR REPLACE] [UNIQUE] [TEMP|TEMPORARY|MATERIALIZED] TABLE|VIEW|INDEX|TRIGGER [IF NOT EXISTS] <name> [ON <table>]
		for idx := 1; idx < len(toks); idx++ {
			u := strings.ToUpper(toks[idx].Text)
			if u == "TABLE" || u == "VIEW" || u == "INDEX" || u == "TRIGGER" || u == "FUNCTION" || u == "PROCEDURE" || u == "SEQUENCE" {
				nameIdx := idx + 1
				if nameIdx+2 < len(toks) && strings.EqualFold(toks[nameIdx].Text, "IF") && strings.EqualFold(toks[nameIdx+1].Text, "NOT") && strings.EqualFold(toks[nameIdx+2].Text, "EXISTS") {
					nameIdx += 3
				}
				if nameIdx < len(toks) {
					candidates = append(candidates, extractTargetName(toks, nameIdx))
				}
				// Also capture ON <table> for CREATE INDEX / CREATE TRIGGER
				if u == "INDEX" || u == "TRIGGER" {
					for k := nameIdx; k+1 < len(toks); k++ {
						if strings.EqualFold(toks[k].Text, "ON") {
							candidates = append(candidates, extractTargetName(toks, k+1))
							break
						}
					}
				}
				break
			}
		}
	case "INSERT", "REPLACE":
		for idx := 1; idx < len(toks); idx++ {
			if strings.EqualFold(toks[idx].Text, "INTO") && idx+1 < len(toks) {
				candidates = append(candidates, extractTargetName(toks, idx+1))
				break
			}
		}
		if len(candidates) == 0 && len(toks) > 1 {
			candidates = append(candidates, extractTargetName(toks, 1))
		}
	case "ALTER", "DROP", "TRUNCATE":
		for idx := 1; idx < len(toks); idx++ {
			u := strings.ToUpper(toks[idx].Text)
			if u == "TABLE" || u == "VIEW" || u == "INDEX" || u == "TRIGGER" {
				nameIdx := idx + 1
				if nameIdx+1 < len(toks) && strings.EqualFold(toks[nameIdx].Text, "IF") && strings.EqualFold(toks[nameIdx+1].Text, "EXISTS") {
					nameIdx += 2
				}
				if nameIdx < len(toks) {
					candidates = append(candidates, extractTargetName(toks, nameIdx))
				}
				break
			}
		}
	case "UPDATE":
		candidates = append(candidates, extractTargetName(toks, 1))
	case "DELETE":
		for idx := 1; idx < len(toks); idx++ {
			if strings.EqualFold(toks[idx].Text, "FROM") && idx+1 < len(toks) {
				candidates = append(candidates, extractTargetName(toks, idx+1))
				break
			}
		}
	}

	for _, c := range candidates {
		if want[strings.ToLower(c)] {
			return true
		}
	}
	return false
}

func extractTargetName(toks []sqlutil.Token, idx int) string {
	name := stripSQLQuotes(toks[idx].Text)
	// Handle qualified db.table or schema.table
	for idx+2 < len(toks) && toks[idx+1].Text == "." {
		idx += 2
		name = stripSQLQuotes(toks[idx].Text)
	}
	return name
}

func stripSQLQuotes(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 {
		if (s[0] == '"' && s[len(s)-1] == '"') ||
			(s[0] == '`' && s[len(s)-1] == '`') ||
			(s[0] == '[' && s[len(s)-1] == ']') {
			return s[1 : len(s)-1]
		}
	}
	return s
}

func hashLocalFile(path string) (string, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", 0, err
	}
	defer f.Close()
	h := sha256.New()
	n, err := io.CopyBuffer(h, f, make([]byte, ioengine.StreamBufSize))
	if err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

type createDropTarget struct {
	kind     string // "TABLE", "VIEW", "MATERIALIZED VIEW", "TRIGGER"
	target   string // safely preserved/quoted qualified object name
	onTarget string // target table after ON for CREATE TRIGGER (required by PostgreSQL DROP TRIGGER)
	normKey  string // normalized dedup key ("KIND|...")
}

func tokenizeWithSignificantIndices(dialect, stmtText string) ([]sqlutil.Token, []int) {
	allToks := sqlutil.Tokenize(dialect, stmtText)
	sig := make([]int, 0, len(allToks))
	for i, t := range allToks {
		if t.Kind == sqlutil.TokWhitespace || t.Kind == sqlutil.TokComment {
			continue
		}
		sig = append(sig, i)
	}
	return allToks, sig
}

func isValidUnquotedIdent(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		b := s[i]
		isStart := (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_' || b >= 0x80
		if i == 0 {
			if !isStart {
				return false
			}
		} else if !isStart && !(b >= '0' && b <= '9') && b != '$' {
			return false
		}
	}
	return true
}

func isValidQuotedIdent(s string, mysqlMode bool) bool {
	if len(s) < 3 || strings.IndexByte(s, 0) >= 0 {
		return false
	}
	openCh := s[0]
	closeCh := s[len(s)-1]
	innerEnd := len(s) - 1
	switch {
	case openCh == '"' && closeCh == '"':
		for i := 1; i < innerEnd; i++ {
			if mysqlMode && s[i] == '\\' && i+1 < innerEnd {
				i++
				continue
			}
			if s[i] == '"' {
				if i+1 < innerEnd && s[i+1] == '"' {
					i++
					continue
				}
				return false
			}
		}
		return true
	case openCh == '`' && closeCh == '`':
		for i := 1; i < innerEnd; i++ {
			if s[i] == '`' {
				if i+1 < innerEnd && s[i+1] == '`' {
					i++
					continue
				}
				return false
			}
		}
		return true
	case openCh == '[' && closeCh == ']':
		for i := 1; i < innerEnd; i++ {
			if s[i] == ']' {
				if i+1 < innerEnd && s[i+1] == ']' {
					i++
					continue
				}
				return false
			}
		}
		return true
	default:
		return false
	}
}

func unquoteSQLIdent(s string) string {
	s = strings.TrimSpace(s)
	if len(s) < 2 {
		return s
	}
	switch {
	case s[0] == '"' && s[len(s)-1] == '"':
		return strings.ReplaceAll(s[1:len(s)-1], `""`, `"`)
	case s[0] == '`' && s[len(s)-1] == '`':
		return strings.ReplaceAll(s[1:len(s)-1], "``", "`")
	case s[0] == '[' && s[len(s)-1] == ']':
		return strings.ReplaceAll(s[1:len(s)-1], "]]", "]")
	default:
		return s
	}
}

func extractQualifiedTargetFromTokens(dialect string, allToks []sqlutil.Token, sig []int, pos int) (string, string, int, bool) {
	eng := strings.ToLower(strings.TrimSpace(dialect))
	mysqlMode := eng == "mysql" || eng == "mariadb"
	caseSensitiveQuoted := eng == "postgresql" || eng == "postgres" || eng == "pg" || eng == "oracle"

	readSegment := func(cur int) (string, string, int, bool) {
		if cur >= len(sig) {
			return "", "", cur, false
		}
		tokIdx := sig[cur]
		tok := allToks[tokIdx]
		switch tok.Kind {
		case sqlutil.TokWord:
			if !isValidUnquotedIdent(tok.Text) {
				return "", "", cur, false
			}
			norm := strings.ToLower(tok.Text)
			if caseSensitiveQuoted {
				norm = "u:" + norm
			}
			return tok.Text, norm, cur + 1, true
		case sqlutil.TokIdent:
			if !isValidQuotedIdent(tok.Text, mysqlMode) {
				return "", "", cur, false
			}
			unq := unquoteSQLIdent(tok.Text)
			norm := strings.ToLower(unq)
			if caseSensitiveQuoted {
				norm = "q:" + unq
			}
			return tok.Text, norm, cur + 1, true
		case sqlutil.TokSymbol:
			// Fallback for [bracket ident] when dialect is empty (e.g. extract_sql without target connection).
			if tok.Text != "[" {
				return "", "", cur, false
			}
			var b strings.Builder
			b.WriteByte('[')
			closedAt := -1
			for k := tokIdx + 1; k < len(allToks); k++ {
				txt := allToks[k].Text
				if strings.ContainsAny(txt, ";\x00") {
					return "", "", cur, false
				}
				if allToks[k].Kind == sqlutil.TokSymbol && txt == "]" {
					if k+1 < len(allToks) && allToks[k+1].Kind == sqlutil.TokSymbol && allToks[k+1].Text == "]" {
						b.WriteString("]]")
						k++
						continue
					}
					b.WriteByte(']')
					closedAt = k
					break
				}
				b.WriteString(txt)
			}
			if closedAt < 0 {
				return "", "", cur, false
			}
			rawSeg := b.String()
			if !isValidQuotedIdent(rawSeg, false) {
				return "", "", cur, false
			}
			nextCur := cur + 1
			for nextCur < len(sig) && sig[nextCur] <= closedAt {
				nextCur++
			}
			unq := unquoteSQLIdent(rawSeg)
			norm := strings.ToLower(unq)
			if caseSensitiveQuoted {
				norm = "q:" + unq
			}
			return rawSeg, norm, nextCur, true
		default:
			return "", "", cur, false
		}
	}

	raw0, norm0, next, ok := readSegment(pos)
	if !ok {
		return "", "", pos, false
	}
	rawParts := []string{raw0}
	normParts := []string{norm0}

	// Allow up to 3-part qualified object names (catalog.schema.object).
	for len(rawParts) < 3 && next < len(sig) {
		dotTok := allToks[sig[next]]
		if dotTok.Kind != sqlutil.TokSymbol || dotTok.Text != "." {
			break
		}
		segRaw, segNorm, afterSeg, segOK := readSegment(next + 1)
		if !segOK {
			return "", "", pos, false
		}
		rawParts = append(rawParts, segRaw)
		normParts = append(normParts, segNorm)
		next = afterSeg
	}

	return strings.Join(rawParts, "."), strings.Join(normParts, "."), next, true
}

func parseCreateDropTarget(dialect, stmtText string) (createDropTarget, bool) {
	allToks, sig := tokenizeWithSignificantIndices(dialect, stmtText)
	if len(sig) < 3 {
		return createDropTarget{}, false
	}
	first := allToks[sig[0]]
	if first.Kind != sqlutil.TokWord || !strings.EqualFold(first.Text, "CREATE") {
		return createDropTarget{}, false
	}

	var objKind string
	isMaterialized := false
	pos := 1
	for pos < len(sig) {
		t := allToks[sig[pos]]
		if t.Kind != sqlutil.TokWord {
			return createDropTarget{}, false
		}
		switch strings.ToUpper(t.Text) {
		case "OR":
			if pos+1 < len(sig) && allToks[sig[pos+1]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos+1]].Text, "REPLACE") {
				pos += 2
				continue
			}
			return createDropTarget{}, false
		case "NO":
			if pos+1 < len(sig) && allToks[sig[pos+1]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos+1]].Text, "FORCE") {
				pos += 2
				continue
			}
			return createDropTarget{}, false
		case "TEMP", "TEMPORARY", "GLOBAL", "LOCAL", "UNLOGGED", "VIRTUAL", "RECURSIVE", "FORCE", "EDITIONABLE", "NONEDITIONABLE", "CONSTRAINT", "TRANSIENT", "PRIVATE":
			pos++
			continue
		case "MATERIALIZED":
			isMaterialized = true
			pos++
			continue
		case "ALGORITHM":
			if pos+2 < len(sig) && allToks[sig[pos+1]].Kind == sqlutil.TokSymbol && allToks[sig[pos+1]].Text == "=" {
				pos += 3
				continue
			}
			return createDropTarget{}, false
		case "SQL":
			if pos+2 < len(sig) && allToks[sig[pos+1]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos+1]].Text, "SECURITY") {
				pos += 3
				continue
			}
			return createDropTarget{}, false
		case "DEFINER":
			if pos+2 >= len(sig) || allToks[sig[pos+1]].Kind != sqlutil.TokSymbol || allToks[sig[pos+1]].Text != "=" {
				return createDropTarget{}, false
			}
			pos += 2
			if allToks[sig[pos]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos]].Text, "CURRENT_USER") {
				pos++
				if pos+1 < len(sig) && allToks[sig[pos]].Text == "(" && allToks[sig[pos+1]].Text == ")" {
					pos += 2
				}
				continue
			}
			pos++
			if pos+1 < len(sig) && allToks[sig[pos]].Text == "@" {
				pos += 2
			}
			continue
		case "TABLE":
			if isMaterialized {
				return createDropTarget{}, false
			}
			objKind = "TABLE"
			pos++
		case "VIEW":
			if isMaterialized {
				objKind = "MATERIALIZED VIEW"
			} else {
				objKind = "VIEW"
			}
			pos++
		case "TRIGGER":
			if isMaterialized {
				return createDropTarget{}, false
			}
			objKind = "TRIGGER"
			pos++
		default:
			return createDropTarget{}, false
		}
		if objKind != "" {
			break
		}
	}
	if objKind == "" || pos >= len(sig) {
		return createDropTarget{}, false
	}

	// Skip optional IF NOT EXISTS
	if pos+2 < len(sig) &&
		allToks[sig[pos]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos]].Text, "IF") &&
		allToks[sig[pos+1]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos+1]].Text, "NOT") &&
		allToks[sig[pos+2]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos+2]].Text, "EXISTS") {
		pos += 3
	}

	targetRaw, normTarget, nextPos, ok := extractQualifiedTargetFromTokens(dialect, allToks, sig, pos)
	if !ok || targetRaw == "" {
		return createDropTarget{}, false
	}

	var onTarget string
	if objKind == "TRIGGER" {
		for k := nextPos; k < len(sig); k++ {
			t := allToks[sig[k]]
			if t.Kind != sqlutil.TokWord {
				continue
			}
			if strings.EqualFold(t.Text, "ON") {
				if onRaw, _, _, onOK := extractQualifiedTargetFromTokens(dialect, allToks, sig, k+1); onOK {
					onTarget = onRaw
				}
				break
			}
			if strings.EqualFold(t.Text, "BEGIN") || strings.EqualFold(t.Text, "EXECUTE") {
				break
			}
		}
	}

	return createDropTarget{
		kind:     objKind,
		target:   targetRaw,
		onTarget: onTarget,
		normKey:  objKind + "|" + normTarget,
	}, true
}

func parseDropTargetKey(dialect, stmtText string) (string, bool) {
	allToks, sig := tokenizeWithSignificantIndices(dialect, stmtText)
	if len(sig) < 3 {
		return "", false
	}
	if allToks[sig[0]].Kind != sqlutil.TokWord || !strings.EqualFold(allToks[sig[0]].Text, "DROP") {
		return "", false
	}
	pos := 1
	if pos < len(sig) && allToks[sig[pos]].Kind == sqlutil.TokWord && (strings.EqualFold(allToks[sig[pos]].Text, "TEMP") || strings.EqualFold(allToks[sig[pos]].Text, "TEMPORARY")) {
		pos++
	}
	if pos >= len(sig) || allToks[sig[pos]].Kind != sqlutil.TokWord {
		return "", false
	}
	var objKind string
	switch strings.ToUpper(allToks[sig[pos]].Text) {
	case "TABLE":
		objKind = "TABLE"
		pos++
	case "VIEW":
		objKind = "VIEW"
		pos++
	case "TRIGGER":
		objKind = "TRIGGER"
		pos++
	case "MATERIALIZED":
		if pos+1 < len(sig) && allToks[sig[pos+1]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos+1]].Text, "VIEW") {
			objKind = "MATERIALIZED VIEW"
			pos += 2
		} else {
			return "", false
		}
	default:
		return "", false
	}
	if pos+1 < len(sig) &&
		allToks[sig[pos]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos]].Text, "IF") &&
		allToks[sig[pos+1]].Kind == sqlutil.TokWord && strings.EqualFold(allToks[sig[pos+1]].Text, "EXISTS") {
		pos += 2
	}
	_, normTarget, _, ok := extractQualifiedTargetFromTokens(dialect, allToks, sig, pos)
	if !ok || normTarget == "" {
		return "", false
	}
	return objKind + "|" + normTarget, true
}

func buildDropSQLForRestore(dialect string, t createDropTarget) (primarySQL, fallbackSQL string, ignoreNotExists, ok bool) {
	if t.kind == "" || t.target == "" {
		return "", "", false, false
	}
	eng := strings.ToLower(strings.TrimSpace(dialect))
	switch eng {
	case "oracle":
		// Oracle (<23ai) does not support IF EXISTS; run DROP directly and ignore not-exists errors.
		return fmt.Sprintf("DROP %s %s", t.kind, t.target), "", true, true
	case "mssql", "sqlserver", "sql server":
		// SQL Server 2016+ supports DROP ... IF EXISTS; fall back to plain DROP on older servers.
		return fmt.Sprintf("DROP %s IF EXISTS %s", t.kind, t.target), fmt.Sprintf("DROP %s %s", t.kind, t.target), true, true
	case "postgresql", "postgres", "pg":
		if t.kind == "TRIGGER" {
			if t.onTarget == "" {
				return "", "", false, false
			}
			return fmt.Sprintf("DROP TRIGGER IF EXISTS %s ON %s", t.target, t.onTarget), "", false, true
		}
		return fmt.Sprintf("DROP %s IF EXISTS %s", t.kind, t.target), "", false, true
	default:
		// sqlite, sqlite3, mysql, mariadb, or "" (generic extract_sql)
		return fmt.Sprintf("DROP %s IF EXISTS %s", t.kind, t.target), "", false, true
	}
}

func execPreDropForRestore(ctx context.Context, conn driver.PinnedConn, engine string, target createDropTarget) error {
	primarySQL, fallbackSQL, ignoreNotExists, ok := buildDropSQLForRestore(engine, target)
	if !ok {
		return nil
	}
	_, dropErr := execAnyStatement(ctx, conn, primarySQL)
	if dropErr == nil {
		return nil
	}
	if fallbackSQL != "" && isDropIfExistsUnsupportedErr(dropErr) {
		_, dropErr = execAnyStatement(ctx, conn, fallbackSQL)
		if dropErr == nil {
			return nil
		}
	}
	if ignoreNotExists && isDropObjectNotFoundErr(dropErr) {
		return nil
	}
	return dropErr
}

func isDropIfExistsUnsupportedErr(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "incorrect syntax near 'exists'") ||
		strings.Contains(low, "incorrect syntax near 'if'") ||
		strings.Contains(low, "ora-00933") ||
		strings.Contains(low, "ora-00922")
}

func isDropObjectNotFoundErr(err error) bool {
	if err == nil {
		return false
	}
	low := strings.ToLower(err.Error())
	return strings.Contains(low, "ora-00942") ||
		strings.Contains(low, "ora-04080") ||
		strings.Contains(low, "ora-12003") ||
		strings.Contains(low, "does not exist") ||
		strings.Contains(low, "doesn't exist") ||
		strings.Contains(low, "no such table") ||
		strings.Contains(low, "no such view") ||
		strings.Contains(low, "no such trigger") ||
		strings.Contains(low, "not exist") ||
		strings.Contains(low, "不存在")
}
