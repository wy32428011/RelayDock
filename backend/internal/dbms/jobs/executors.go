package jobs

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

func (m *Manager) executeRunSQLFile(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	isNB3, nb3Err := IsNavicatNB3File(spec.SourceToken)
	if nb3Err != nil {
		return nil, 0, nb3Err
	}
	if isNB3 {
		dropExisting := true
		var filterObjs []string
		if spec.RestoreOptions != nil {
			dropExisting = spec.RestoreOptions.DropExisting
			if len(spec.RestoreOptions.Objects) > 0 {
				filterObjs = spec.RestoreOptions.Objects
			}
		}
		if len(filterObjs) == 0 && len(spec.Objects) > 0 {
			filterObjs = spec.Objects
		}
		return m.executeRestoreNavicatNB3(ctx, rj, job, spec, spec.SourceToken, filterObjs, dropExisting)
	}

	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在打开 SQL 文件与目标数据库连接...", 2); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	srcReader, closeSrc, totalBytes, err := openBackupSQLReader(spec.SourceToken)
	if err != nil {
		return nil, 0, err
	}
	defer closeSrc()

	connID := m.targetConnID(spec)
	cfg, err := m.resolve(ctx, connID, spec.DatabaseName, spec.SchemaName, false)
	if err != nil {
		return nil, 0, err
	}
	if cfg.ReadOnly {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接为只读模式，禁止执行 SQL 脚本")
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

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "running", "正在流式分句执行 SQL 文件...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始流式执行 %s（%d 字节，引擎：%s）", filepath.Base(spec.SourceToken), totalBytes, cfg.Engine))

	cr := &countingReader{r: srcReader}
	scanner := sqlutil.NewStreamScanner(cr, cfg.Engine)

	var (
		executed      int64
		succeeded     int64
		failed        int64
		totalAffected int64
		lastProgress  = time.Now()
	)

	for {
		if err := ctx.Err(); err != nil {
			return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed, "affectedRows": totalAffected}, int(failed), err
		}
		stmt, nextErr := scanner.Next()
		if errors.Is(nextErr, io.EOF) {
			break
		}
		if nextErr != nil {
			return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed}, int(failed), nextErr
		}
		executed++

		// Execute statement (rows-returning statements are drained cleanly; DML records affected rows).
		affected, execErr := execAnyStatement(ctx, conn, stmt.Text)
		if execErr != nil {
			failed++
			safeErr := sqlutil.RedactSQL(execErr.Error())
			m.appendLog(job.ID, "error", fmt.Sprintf("第 %d 句（第 %d 行）执行失败：%s", executed, stmt.StartLine, safeErr))
			if !spec.ContinueOnError {
				return map[string]any{
					"executed":     executed,
					"succeeded":    succeeded,
					"failed":       failed,
					"affectedRows": totalAffected,
					"errorLine":    stmt.StartLine,
				}, int(failed), rpc.Error("DB_QUERY_FAILED", fmt.Sprintf("第 %d 句（第 %d 行）执行失败：%s", executed, stmt.StartLine, safeErr))
			}
		} else {
			succeeded++
			totalAffected += affected
		}

		if time.Since(lastProgress) >= 250*time.Millisecond {
			lastProgress = time.Now()
			pct := 5.0
			if totalBytes > 0 {
				pct = 5.0 + 90.0*float64(cr.n)/float64(totalBytes)
				if pct > 95 {
					pct = 95
				}
			}
			msg := fmt.Sprintf("已执行 %d 句 SQL（成功 %d，失败 %d）", executed, succeeded, failed)
			if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "running", msg, pct); ok {
				procBytes := cr.n
				totBytes := totalBytes
				m.emitProgress(updated, &executed, nil, &procBytes, &totBytes)
			}
		}
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("SQL 文件执行完成：共 %d 句，成功 %d 句，失败 %d 句，影响 %d 行", executed, succeeded, failed, totalAffected))
	return map[string]any{
		"fileName":     filepath.Base(spec.SourceToken),
		"executed":     executed,
		"succeeded":    succeeded,
		"failed":       failed,
		"affectedRows": totalAffected,
		"bytesRead":    cr.n,
	}, int(failed), nil
}

func execAnyStatement(ctx context.Context, conn driver.PinnedConn, sqlText string) (int64, error) {
	if !sqlutil.IsWriteStatement(conn.Engine(), sqlText) {
		stream, err := conn.Query(ctx, sqlText)
		if err != nil {
			return 0, err
		}
		for stream.Next() {
			// Drain cleanly
		}
		sErr := stream.Err()
		_ = stream.Close()
		return 0, sErr
	}
	affected, _, err := conn.Exec(ctx, sqlText)
	return affected, err
}

func (m *Manager) executeDumpSQL(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, error) {
	if spec.ExecutionLocation == "remote_host" {
		return m.executeRemoteDumpOrBackup(ctx, job, spec, false)
	}
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在建立只读快照连接并准备输出文件...", 5); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	destPath := spec.OutputToken
	if fi, err := os.Stat(destPath); err == nil && fi.IsDir() {
		dbLabel := spec.DatabaseName
		if dbLabel == "" {
			dbLabel = "dump"
		}
		destPath = filepath.Join(destPath, fmt.Sprintf("%s-%s.sql", sanitizeFilePart(dbLabel), time.Now().UTC().Format("20060102-150405")))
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

	// Start a read-only consistent snapshot transaction where supported
	startedTx := false
	if conn.Capabilities().Transactions {
		if err := conn.TxBegin(ctx, true, "REPEATABLE READ"); err == nil {
			startedTx = true
			defer func() {
				if startedTx {
					_ = conn.TxRollback(context.Background(), "")
				}
			}()
		}
	}

	dir := filepath.Dir(destPath)
	tmp, err := os.CreateTemp(dir, ".rd-dump-*.sql.tmp")
	if err != nil {
		return nil, rpc.Error("INTERNAL", "无法在目标目录创建 SQL 转储临时文件")
	}
	tmpPath := tmp.Name()
	keepFile := false
	defer func() {
		if !keepFile {
			_ = os.Remove(tmpPath)
		}
	}()
	_ = tmp.Chmod(0600)

	includeData := true
	var includeViews *bool
	includeRoutines := false
	includeTriggers := false
	includeEvents := false
	includeSequences := false
	if spec.BackupOptions != nil {
		if spec.BackupOptions.IncludeData != nil {
			includeData = *spec.BackupOptions.IncludeData
		}
		includeViews = spec.BackupOptions.IncludeViews
		includeRoutines = spec.BackupOptions.IncludeRoutines
		includeTriggers = spec.BackupOptions.IncludeTriggers
		includeEvents = spec.BackupOptions.IncludeEvents
		includeSequences = spec.BackupOptions.IncludeSequences
	}
	if spec.Options != nil {
		if rawVal, ok := spec.Options["includeData"]; ok {
			if b, ok := rawVal.(bool); ok {
				includeData = b
			}
		}
		if rawVal, ok := spec.Options["includeViews"]; ok {
			if b, ok := rawVal.(bool); ok {
				v := b
				includeViews = &v
			}
		}
		if rawVal, ok := spec.Options["includeRoutines"]; ok {
			if b, ok := rawVal.(bool); ok {
				includeRoutines = b
			}
		}
		if rawVal, ok := spec.Options["includeTriggers"]; ok {
			if b, ok := rawVal.(bool); ok {
				includeTriggers = b
			}
		}
		if rawVal, ok := spec.Options["includeEvents"]; ok {
			if b, ok := rawVal.(bool); ok {
				includeEvents = b
			}
		}
		if rawVal, ok := spec.Options["includeSequences"]; ok {
			if b, ok := rawVal.(bool); ok {
				includeSequences = b
			}
		}
	}

	dumpStageMsg := "正在流式导出表结构与数据..."
	dumpModeLabel := "结构与数据"
	if !includeData {
		dumpStageMsg = "正在导出表与对象 DDL 结构（不含数据）..."
		dumpModeLabel = "仅 DDL 结构"
	}
	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "dumping", dumpStageMsg, 10); !ok {
		_ = tmp.Close()
		return nil, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始逻辑 SQL 转储（引擎：%s，模式：%s，输出：%s）", cfg.Engine, dumpModeLabel, filepath.Base(destPath)))

	hasher := sha256.New()
	bw := bufio.NewWriterSize(tmp, 64*1024)
	mw := io.MultiWriter(bw, hasher)

	var lastProgress = time.Now()
	var totalBytes int64
	tablesCount, totalRows, dumpErr := driver.DumpSQLWithOptions(ctx, conn, spec.DatabaseName, spec.SchemaName, spec.Objects, driver.DumpOptions{
		IncludeData:      includeData,
		IncludeViews:     includeViews,
		IncludeRoutines:  includeRoutines,
		IncludeTriggers:  includeTriggers,
		IncludeEvents:    includeEvents,
		IncludeSequences: includeSequences,
	}, mw, func(table string, rows int64, bytesWritten int64) {
		totalBytes = bytesWritten
		if time.Since(lastProgress) >= 250*time.Millisecond {
			lastProgress = time.Now()
			msg := fmt.Sprintf("正在导出表 %s（累计 %d 行）", table, rows)
			if !includeData {
				msg = fmt.Sprintf("正在导出表结构 %s", table)
			}
			if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "dumping", msg, 50); ok {
				r := rows
				b := bytesWritten
				m.emitProgress(updated, &r, nil, &b, nil)
			}
		}
	})
	if dumpErr != nil {
		_ = tmp.Close()
		return nil, dumpErr
	}
	if err := bw.Flush(); err != nil {
		_ = tmp.Close()
		return nil, rpc.Error("INTERNAL", "刷新 SQL 转储缓冲失败")
	}
	if fi, err := tmp.Stat(); err == nil {
		totalBytes = fi.Size()
	}
	if err := tmp.Close(); err != nil {
		return nil, rpc.Error("INTERNAL", "关闭 SQL 转储文件失败")
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return nil, rpc.Error("INTERNAL", "保存 SQL 转储目标文件失败")
	}
	keepFile = true

	digest := hex.EncodeToString(hasher.Sum(nil))
	m.appendLog(job.ID, "info", fmt.Sprintf("SQL 转储完成（%s）：导出 %d 张表，共 %d 行，%d 字节，SHA-256=%s",
		dumpModeLabel, tablesCount, totalRows, totalBytes, digest[:16]+"..."))

	return map[string]any{
		"outputName":  filepath.Base(destPath),
		"includeData": includeData,
		"tables":      tablesCount,
		"rows":        totalRows,
		"bytes":       totalBytes,
		"sha256":      digest,
	}, nil
}

func sanitizeFilePart(s string) string {
	var b strings.Builder
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "dump"
	}
	return b.String()
}
