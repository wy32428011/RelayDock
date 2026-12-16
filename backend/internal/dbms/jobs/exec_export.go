package jobs

import (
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
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func (m *Manager) executeExport(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在建立只读导出连接并准备输出文件...", 5); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	opts := ExportJobOptions{}
	if spec.ExportOptions != nil {
		opts = *spec.ExportOptions
	}
	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = ioengine.DetectFormatFromPath(spec.OutputToken)
	}
	includeHeader := true
	if opts.IncludeHeader != nil {
		includeHeader = *opts.IncludeHeader
	}
	extendedInsert := true
	if opts.ExtendedInsert != nil {
		extendedInsert = *opts.ExtendedInsert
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

	d := conn.Dialect()
	if d == nil {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持关系数据导出")
	}

	// Resolve export targets: custom querySql OR table list
	querySQL := strings.TrimSpace(opts.QuerySQL)
	var tables []string
	if querySQL == "" {
		tables = append(tables, opts.Tables...)
		if len(tables) == 0 {
			tables = append(tables, spec.Objects...)
		}
		if len(tables) == 0 && conn.Introspector() != nil {
			objs, _, _, lErr := conn.Introspector().ListObjects(ctx, spec.DatabaseName, spec.SchemaName, "table", "", 1000, 0)
			if lErr != nil {
				return nil, lErr
			}
			for _, o := range objs {
				tables = append(tables, o.Name)
			}
		}
		if len(tables) == 0 {
			return nil, rpc.Error("BAD_PARAMS", "导出任务未指定任何表或查询 SQL")
		}
	} else {
		// Enforce read-only safety on custom querySql
		stmts := sqlutil.Split(cfg.Engine, querySQL)
		if len(stmts) != 1 || sqlutil.IsWriteStatement(cfg.Engine, stmts[0].Text) {
			return nil, rpc.Error("DB_READ_ONLY", "导出任务的自定义 querySql 仅允许单条只读查询语句")
		}
		querySQL = stmts[0].Text
	}

	destPath := strings.TrimSpace(spec.OutputToken)
	isDir := false
	if fi, err := os.Stat(destPath); err == nil && fi.IsDir() {
		isDir = true
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", fmt.Sprintf("正在流式导出（格式：%s）...", format), 10); !ok {
		return nil, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始数据导出（引擎：%s，格式：%s，编码：%s）", cfg.Engine, format, nonEmptyOr(opts.Encoding, "utf-8")))

	var totalRows int64
	var totalBytes int64
	var lastDigest string
	var exportedFiles []string
	lastProgress := time.Now()

	exportOne := func(targetFile, tblName, sqlStmt, ddlStmt string) error {
		stream, qErr := conn.Query(ctx, sqlStmt)
		if qErr != nil {
			return qErr
		}
		defer stream.Close()

		dir := filepath.Dir(targetFile)
		tmp, tErr := os.CreateTemp(dir, ".rd-export-*.tmp")
		if tErr != nil {
			return rpc.Error("DB_EXPORT_FAILED", "无法在目标目录创建导出临时文件")
		}
		tmpPath := tmp.Name()
		keep := false
		defer func() {
			if !keep {
				_ = os.Remove(tmpPath)
			}
		}()
		_ = tmp.Chmod(0600)

		hasher := sha256.New()
		mw := io.MultiWriter(tmp, hasher)

		targetTableSQL := ""
		if tblName != "" {
			targetTableSQL = d.QuoteTable(spec.DatabaseName, spec.SchemaName, tblName)
		} else {
			targetTableSQL = d.QuoteIdent("query_result")
		}

		tw, wErr := ioengine.NewTableWriter(mw, ioengine.WriterOptions{
			Format:             format,
			Encoding:           opts.Encoding,
			Delimiter:          opts.Delimiter,
			Sheet:              opts.Sheet,
			IncludeHeader:      includeHeader,
			PrettyJSON:         opts.PrettyJSON,
			ExtendedInsert:     extendedInsert,
			TableName:          tblName,
			TargetTableSQL:     targetTableSQL,
			Dialect:            d,
			NullRepresentation: opts.NullRepresentation,
			DDLStatement:       ddlStmt,
		})
		if wErr != nil {
			_ = tmp.Close()
			return wErr
		}
		defer tw.Close()

		if err := tw.WriteHeader(stream.Columns()); err != nil {
			_ = tmp.Close()
			return rpc.Error("DB_EXPORT_FAILED", "写入导出表头失败："+err.Error())
		}

		for stream.Next() {
			if err := ctx.Err(); err != nil {
				_ = tmp.Close()
				return err
			}
			row, sErr := stream.ScanRow(nil)
			if sErr != nil {
				_ = tmp.Close()
				return rpc.Error("DB_EXPORT_FAILED", "读取数据库行失败："+sErr.Error())
			}
			if err := tw.WriteRow(row); err != nil {
				_ = tmp.Close()
				return rpc.Error("DB_EXPORT_FAILED", "写入导出行失败："+err.Error())
			}
			totalRows++
			if time.Since(lastProgress) >= 250*time.Millisecond {
				lastProgress = time.Now()
				msg := fmt.Sprintf("已导出 %d 行（%s）", totalRows, filepath.Base(targetFile))
				if updatedJob, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", msg, 55); ok {
					r := totalRows
					m.emitProgress(updatedJob, &r, nil, nil, nil)
				}
			}
		}
		if err := stream.Err(); err != nil {
			_ = tmp.Close()
			return err
		}
		if err := tw.Finish(); err != nil {
			_ = tmp.Close()
			return rpc.Error("DB_EXPORT_FAILED", "刷新导出缓冲区失败："+err.Error())
		}
		if fi, err := tmp.Stat(); err == nil {
			totalBytes += fi.Size()
		}
		if err := tmp.Close(); err != nil {
			return rpc.Error("DB_EXPORT_FAILED", "关闭导出文件失败")
		}
		if err := os.Rename(tmpPath, targetFile); err != nil {
			return rpc.Error("DB_EXPORT_FAILED", "保存导出文件失败")
		}
		keep = true
		lastDigest = hex.EncodeToString(hasher.Sum(nil))
		exportedFiles = append(exportedFiles, filepath.Base(targetFile))
		return nil
	}

	if querySQL != "" {
		outFile := destPath
		if isDir {
			outFile = filepath.Join(destPath, fmt.Sprintf("query-%s.%s", time.Now().UTC().Format("20060102-150405"), format))
		}
		if err := exportOne(outFile, "query_result", querySQL, ""); err != nil {
			return nil, err
		}
	} else if !isDir && format == "sql" && len(tables) > 1 {
		// Multi-table SQL into a single file via DumpSQLWithOptions
		dir := filepath.Dir(destPath)
		tmp, err := os.CreateTemp(dir, ".rd-export-*.sql.tmp")
		if err != nil {
			return nil, rpc.Error("DB_EXPORT_FAILED", "无法创建导出临时文件")
		}
		tmpPath := tmp.Name()
		keep := false
		defer func() {
			if !keep {
				_ = os.Remove(tmpPath)
			}
		}()
		_ = tmp.Chmod(0600)
		hasher := sha256.New()
		incDDL := opts.IncludeDDL
		extIns := extendedInsert
		_, rowsCnt, dErr := driver.DumpSQLWithOptions(ctx, conn, spec.DatabaseName, spec.SchemaName, tables, driver.DumpOptions{
			IncludeData:    true,
			IncludeDDL:     &incDDL,
			ExtendedInsert: &extIns,
		}, io.MultiWriter(tmp, hasher), nil)
		if dErr != nil {
			_ = tmp.Close()
			return nil, dErr
		}
		if fi, err := tmp.Stat(); err == nil {
			totalBytes = fi.Size()
		}
		_ = tmp.Close()
		if err := os.Rename(tmpPath, destPath); err != nil {
			return nil, rpc.Error("DB_EXPORT_FAILED", "保存导出文件失败")
		}
		keep = true
		totalRows = rowsCnt
		lastDigest = hex.EncodeToString(hasher.Sum(nil))
		exportedFiles = append(exportedFiles, filepath.Base(destPath))
	} else {
		for idx, tblName := range tables {
			if !isDir && idx > 0 {
				break
			}
			outFile := destPath
			if isDir {
				outFile = filepath.Join(destPath, fmt.Sprintf("%s.%s", sanitizeFilePart(tblName), format))
			}
			target := d.QuoteTable(spec.DatabaseName, spec.SchemaName, tblName)
			stmt := "SELECT * FROM " + target
			if wc := strings.TrimSpace(opts.WhereClause); wc != "" {
				if !sqlutil.ValidateWhereClause(cfg.Engine, wc) {
					return nil, rpc.Error("BAD_PARAMS", "导出 WHERE 条件包含非法语句或写操作")
				}
				stmt += " WHERE " + wc
			}
			var ddlStmt string
			if format == "sql" && opts.IncludeDDL && conn.Introspector() != nil {
				ddlStmt, _ = conn.Introspector().GetDDL(ctx, spec.DatabaseName, spec.SchemaName, "table", tblName)
			}
			if err := exportOne(outFile, tblName, stmt, ddlStmt); err != nil {
				return nil, err
			}
		}
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("数据导出完成：共 %d 行，%d 字节，文件：%s", totalRows, totalBytes, strings.Join(exportedFiles, ", ")))
	return map[string]any{
		"format": format,
		"files":  exportedFiles,
		"rows":   totalRows,
		"bytes":  totalBytes,
		"sha256": lastDigest,
	}, nil
}

func nonEmptyOr(s, fallback string) string {
	if strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	return fallback
}
