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

func (m *Manager) executeExport(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在建立只读导出连接并准备输出文件...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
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
		return nil, 0, err
	}

	// Dispatch NoSQL export channels directly.
	switch strings.ToLower(strings.TrimSpace(cfg.Engine)) {
	case "mongodb":
		return m.executeMongoExport(ctx, rj, job, spec, opts, cfg)
	case "redis":
		return m.executeRedisExport(ctx, rj, job, spec, opts, cfg)
	case "elasticsearch":
		return m.executeESExport(ctx, job, spec, opts, cfg)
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

	d := conn.Dialect()
	if d == nil {
		return nil, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持关系数据导出")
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
				return nil, 0, lErr
			}
			for _, o := range objs {
				tables = append(tables, o.Name)
			}
		}
		if len(tables) == 0 {
			return nil, 0, rpc.Error("BAD_PARAMS", "导出任务未指定任何表或查询 SQL")
		}
	} else {
		// Enforce read-only safety on custom querySql
		stmts := sqlutil.Split(cfg.Engine, querySQL)
		if len(stmts) != 1 || sqlutil.IsWriteStatement(cfg.Engine, stmts[0].Text) {
			return nil, 0, rpc.Error("DB_READ_ONLY", "导出任务的自定义 querySql 仅允许单条只读查询语句")
		}
		querySQL = stmts[0].Text
	}

	destPath := strings.TrimSpace(spec.OutputToken)
	isDir := false
	if fi, err := os.Stat(destPath); err == nil && fi.IsDir() {
		isDir = true
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", fmt.Sprintf("正在流式导出（格式：%s）...", format), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始数据导出（引擎：%s，格式：%s，编码：%s）", cfg.Engine, format, nonEmptyOr(opts.Encoding, "utf-8")))

	var totalRows int64
	var totalBytes int64
	var xlsxTruncatedCells int64
	var lastDigest string
	var exportedFiles []string
	var sheetNames []string
	lastProgress := time.Now()

	exportOne := func(targetFile, tblName, sqlStmt, ddlStmt string, primaryKeys []string) error {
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
			FixedWidths:        opts.FixedWidths,
			SQLWriteMode:       opts.SQLWriteMode,
			PrimaryKeys:        primaryKeys,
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
			row, sErr := driver.ScanStreamRowRaw(stream)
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
		if rep, ok := tw.(ioengine.TruncationReporter); ok {
			xlsxTruncatedCells += rep.TruncatedCells()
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

	useMultiSheetXLSX := querySQL == "" && format == "xlsx" && (opts.MultiSheetWorkbook || (!isDir && len(tables) > 1))

	if querySQL != "" {
		outFile := destPath
		if isDir {
			outFile = filepath.Join(destPath, fmt.Sprintf("query-%s.%s", time.Now().UTC().Format("20060102-150405"), format))
		}
		if err := exportOne(outFile, "query_result", querySQL, "", nil); err != nil {
			return nil, 0, err
		}
	} else if !isDir && format == "sql" && len(tables) > 1 {
		// Multi-table SQL into a single atomic .sql file (supports insert, replace, insert_ignore, DDL, WHERE, and encoding)
		sqlWriteMode := strings.ToLower(strings.TrimSpace(opts.SQLWriteMode))
		dir := filepath.Dir(destPath)
		tmp, err := os.CreateTemp(dir, ".rd-export-*.sql.tmp")
		if err != nil {
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "无法创建导出临时文件")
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
		encW, encErr := ioengine.WrapEncodedWriter(mw, opts.Encoding)
		if encErr != nil {
			_ = tmp.Close()
			return nil, 0, encErr
		}

		header := fmt.Sprintf("-- RelayDock SQL Export\n-- Engine: %s\n-- Database: %s\n-- Mode: %s\n-- Generated: %s\n\n",
			cfg.Engine, spec.DatabaseName, nonEmptyOr(sqlWriteMode, "insert"), time.Now().UTC().Format(time.RFC3339))
		if _, wErr := io.WriteString(encW, header); wErr != nil {
			_ = tmp.Close()
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "写入 SQL 导出文件头失败："+wErr.Error())
		}

		for idx, tblName := range tables {
			if err := ctx.Err(); err != nil {
				_ = tmp.Close()
				return nil, 0, err
			}
			target := d.QuoteTable(spec.DatabaseName, spec.SchemaName, tblName)
			stmt := "SELECT * FROM " + target
			if wc := strings.TrimSpace(opts.WhereClause); wc != "" {
				if !sqlutil.ValidateWhereClause(cfg.Engine, wc) {
					_ = tmp.Close()
					return nil, 0, rpc.Error("BAD_PARAMS", "导出 WHERE 条件包含非法语句或写操作")
				}
				stmt += " WHERE " + wc
			}
			var ddlStmt string
			var primaryKeys []string
			if conn.Introspector() != nil {
				if opts.IncludeDDL {
					ddlStmt, _ = conn.Introspector().GetDDL(ctx, spec.DatabaseName, spec.SchemaName, "table", tblName)
				}
				if sqlWriteMode == "replace" {
					if insp, iErr := conn.Introspector().InspectObject(ctx, spec.DatabaseName, spec.SchemaName, "table", tblName); iErr == nil {
						primaryKeys = insp.PrimaryKey
					}
				}
			}

			stream, qErr := conn.Query(ctx, stmt)
			if qErr != nil {
				_ = tmp.Close()
				return nil, 0, qErr
			}

			if idx > 0 {
				if _, wErr := io.WriteString(encW, "\n"); wErr != nil {
					_ = stream.Close()
					_ = tmp.Close()
					return nil, 0, rpc.Error("DB_EXPORT_FAILED", "写入 SQL 分隔符失败："+wErr.Error())
				}
			}
			if _, wErr := io.WriteString(encW, fmt.Sprintf("-- Table: %s\n", tblName)); wErr != nil {
				_ = stream.Close()
				_ = tmp.Close()
				return nil, 0, rpc.Error("DB_EXPORT_FAILED", "写入 SQL 表注释失败："+wErr.Error())
			}

			tw, wErr := ioengine.NewTableWriter(encW, ioengine.WriterOptions{
				Format:         "sql",
				Encoding:       "utf-8",
				ExtendedInsert: extendedInsert,
				TableName:      tblName,
				TargetTableSQL: target,
				Dialect:        d,
				DDLStatement:   ddlStmt,
				SQLWriteMode:   sqlWriteMode,
				PrimaryKeys:    primaryKeys,
			})
			if wErr != nil {
				_ = stream.Close()
				_ = tmp.Close()
				return nil, 0, wErr
			}

			if err := tw.WriteHeader(stream.Columns()); err != nil {
				_ = tw.Close()
				_ = stream.Close()
				_ = tmp.Close()
				return nil, 0, rpc.Error("DB_EXPORT_FAILED", "写入导出表头失败："+err.Error())
			}

			for stream.Next() {
				if err := ctx.Err(); err != nil {
					_ = tw.Close()
					_ = stream.Close()
					_ = tmp.Close()
					return nil, 0, err
				}
				row, sErr := driver.ScanStreamRowRaw(stream)
				if sErr != nil {
					_ = tw.Close()
					_ = stream.Close()
					_ = tmp.Close()
					return nil, 0, rpc.Error("DB_EXPORT_FAILED", "读取数据库行失败："+sErr.Error())
				}
				if err := tw.WriteRow(row); err != nil {
					_ = tw.Close()
					_ = stream.Close()
					_ = tmp.Close()
					return nil, 0, rpc.Error("DB_EXPORT_FAILED", "写入导出行失败："+err.Error())
				}
				totalRows++
				if time.Since(lastProgress) >= 250*time.Millisecond {
					lastProgress = time.Now()
					msg := fmt.Sprintf("已导出 %d 行（表 %s）", totalRows, tblName)
					if updatedJob, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", msg, 55); ok {
						r := totalRows
						m.emitProgress(updatedJob, &r, nil, nil, nil)
					}
				}
			}
			streamErr := stream.Err()
			_ = stream.Close()
			if streamErr != nil {
				_ = tw.Close()
				_ = tmp.Close()
				return nil, 0, streamErr
			}
			if err := tw.Finish(); err != nil {
				_ = tw.Close()
				_ = tmp.Close()
				return nil, 0, rpc.Error("DB_EXPORT_FAILED", "刷新导出缓冲区失败："+err.Error())
			}
			_ = tw.Close()
		}

		if closer, ok := encW.(io.Closer); ok {
			if err := closer.Close(); err != nil {
				_ = tmp.Close()
				return nil, 0, rpc.Error("DB_EXPORT_FAILED", "刷新编码输出流失败："+err.Error())
			}
		}
		if fi, err := tmp.Stat(); err == nil {
			totalBytes = fi.Size()
		}
		if err := tmp.Close(); err != nil {
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "关闭导出文件失败")
		}
		if err := os.Rename(tmpPath, destPath); err != nil {
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "保存导出文件失败")
		}
		keep = true
		lastDigest = hex.EncodeToString(hasher.Sum(nil))
		exportedFiles = append(exportedFiles, filepath.Base(destPath))
	} else if useMultiSheetXLSX {
		// Multi-table Excel into a single .xlsx workbook with one sheet per table
		targetWorkbook := destPath
		if isDir {
			targetWorkbook = filepath.Join(destPath, fmt.Sprintf("export-%s.xlsx", time.Now().UTC().Format("20060102-150405")))
		}
		dir := filepath.Dir(targetWorkbook)
		tmp, err := os.CreateTemp(dir, ".rd-export-*.xlsx.tmp")
		if err != nil {
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "无法创建导出临时文件")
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
		wb := ioengine.NewXLSXWorkbookWriter(io.MultiWriter(tmp, hasher), includeHeader, opts.NullRepresentation)
		defer wb.Close()

		for _, tblName := range tables {
			if err := ctx.Err(); err != nil {
				_ = tmp.Close()
				return nil, 0, err
			}
			target := d.QuoteTable(spec.DatabaseName, spec.SchemaName, tblName)
			stmt := "SELECT * FROM " + target
			if wc := strings.TrimSpace(opts.WhereClause); wc != "" {
				if !sqlutil.ValidateWhereClause(cfg.Engine, wc) {
					_ = tmp.Close()
					return nil, 0, rpc.Error("BAD_PARAMS", "导出 WHERE 条件包含非法语句或写操作")
				}
				stmt += " WHERE " + wc
			}
			stream, qErr := conn.Query(ctx, stmt)
			if qErr != nil {
				_ = tmp.Close()
				return nil, 0, qErr
			}
			shName, sErr := wb.StartSheet(tblName, stream.Columns())
			if sErr != nil {
				_ = stream.Close()
				_ = tmp.Close()
				return nil, 0, sErr
			}
			sheetNames = append(sheetNames, shName)
			for stream.Next() {
				if err := ctx.Err(); err != nil {
					_ = stream.Close()
					_ = tmp.Close()
					return nil, 0, err
				}
				row, rErr := driver.ScanStreamRowRaw(stream)
				if rErr != nil {
					_ = stream.Close()
					_ = tmp.Close()
					return nil, 0, rpc.Error("DB_EXPORT_FAILED", "读取数据库行失败："+rErr.Error())
				}
				if wErr := wb.WriteRow(row); wErr != nil {
					_ = stream.Close()
					_ = tmp.Close()
					return nil, 0, rpc.Error("DB_EXPORT_FAILED", "写入 Excel 工作表失败："+wErr.Error())
				}
				totalRows++
				if time.Since(lastProgress) >= 250*time.Millisecond {
					lastProgress = time.Now()
					msg := fmt.Sprintf("已导出 %d 行（表 %s）", totalRows, tblName)
					if updatedJob, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", msg, 55); ok {
						r := totalRows
						m.emitProgress(updatedJob, &r, nil, nil, nil)
					}
				}
			}
			streamErr := stream.Err()
			_ = stream.Close()
			if streamErr != nil {
				_ = tmp.Close()
				return nil, 0, streamErr
			}
		}
		if err := wb.Finish(); err != nil {
			_ = tmp.Close()
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "写入多工作表 Excel 文件失败："+err.Error())
		}
		xlsxTruncatedCells += wb.TruncatedCells()
		if fi, err := tmp.Stat(); err == nil {
			totalBytes = fi.Size()
		}
		if err := tmp.Close(); err != nil {
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "关闭导出文件失败")
		}
		if err := os.Rename(tmpPath, targetWorkbook); err != nil {
			return nil, 0, rpc.Error("DB_EXPORT_FAILED", "保存导出文件失败")
		}
		keep = true
		lastDigest = hex.EncodeToString(hasher.Sum(nil))
		exportedFiles = append(exportedFiles, filepath.Base(targetWorkbook))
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
					return nil, 0, rpc.Error("BAD_PARAMS", "导出 WHERE 条件包含非法语句或写操作")
				}
				stmt += " WHERE " + wc
			}
			var ddlStmt string
			var primaryKeys []string
			if format == "sql" && conn.Introspector() != nil {
				if opts.IncludeDDL {
					ddlStmt, _ = conn.Introspector().GetDDL(ctx, spec.DatabaseName, spec.SchemaName, "table", tblName)
				}
				if strings.EqualFold(opts.SQLWriteMode, "replace") {
					if insp, iErr := conn.Introspector().InspectObject(ctx, spec.DatabaseName, spec.SchemaName, "table", tblName); iErr == nil {
						primaryKeys = insp.PrimaryKey
					}
				}
			}
			if err := exportOne(outFile, tblName, stmt, ddlStmt, primaryKeys); err != nil {
				return nil, 0, err
			}
		}
	}

	summary := map[string]any{
		"format": format,
		"files":  exportedFiles,
		"rows":   totalRows,
		"bytes":  totalBytes,
		"sha256": lastDigest,
	}
	if len(sheetNames) > 0 {
		summary["sheets"] = sheetNames
	}
	warningsCount := 0
	if xlsxTruncatedCells > 0 {
		warnMsg := fmt.Sprintf("检测到 %d 个单元格内容超过 Excel 单个单元格 %d 字符上限，已按上限截断；如需无损导出超长文本或二进制大对象，请改用 CSV、JSON 或 SQL 格式导出", xlsxTruncatedCells, ioengine.ExcelMaxCellChars)
		m.appendLog(job.ID, "warn", warnMsg)
		summary["truncatedCells"] = xlsxTruncatedCells
		summary["warnings"] = []string{warnMsg}
		warningsCount = 1
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("数据导出完成：共 %d 行，%d 字节，文件：%s", totalRows, totalBytes, strings.Join(exportedFiles, ", ")))
	return summary, warningsCount, nil
}

func nonEmptyOr(s, fallback string) string {
	if strings.TrimSpace(s) != "" {
		return strings.TrimSpace(s)
	}
	return fallback
}
