package jobs

import (
	"context"
	"errors"
	"fmt"
	"io"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type resolvedMapping struct {
	sourceIndex  int
	sourceName   string
	targetColumn string
	targetType   string
	primaryKey   bool
	nullValues   map[string]bool
}

func (m *Manager) executeImport(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在打开导入文件并准备目标数据库连接...", 2); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	opts := ImportJobOptions{}
	if spec.ImportOptions != nil {
		opts = *spec.ImportOptions
	}
	if opts.Format == "" {
		opts.Format = ioengine.DetectFormatFromPath(spec.SourceToken)
	}
	if strings.EqualFold(strings.TrimSpace(opts.Format), "sql") {
		return nil, 0, rpc.Error("BAD_PARAMS", "SQL 脚本文件请使用「运行 SQL 文件」（run_sql_file）任务执行，而非数据导入向导")
	}
	targetTable := strings.TrimSpace(opts.TargetTable)
	if targetTable == "" && len(spec.Objects) > 0 {
		targetTable = strings.TrimSpace(spec.Objects[0])
	}
	if targetTable == "" {
		base := filepath.Base(spec.SourceToken)
		targetTable = strings.TrimSuffix(base, filepath.Ext(base))
	}
	if targetTable == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "导入任务需要指定目标表名（targetTable）")
	}
	targetSchema := strings.TrimSpace(opts.TargetSchema)
	if targetSchema == "" {
		targetSchema = spec.SchemaName
	}

	writeMode := strings.ToLower(strings.TrimSpace(opts.WriteMode))
	if writeMode == "" {
		writeMode = "append"
	}
	switch writeMode {
	case "append", "update", "upsert", "delete_insert", "copy":
	default:
		return nil, 0, rpc.Error("BAD_PARAMS", "不支持的导入写入模式："+writeMode)
	}
	continueOnError := spec.ContinueOnError || opts.ContinueOnError
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = 500
	}
	if batchSize > 5000 {
		batchSize = 5000
	}

	// Optional inspect pass when auto-creating table so inferred SQL types are accurate.
	var inspected *ioengine.InspectFileResult
	if opts.CreateTable {
		res, err := ioengine.InspectFile(ioengine.InspectFileParams{
			FileToken:      spec.SourceToken,
			Format:         opts.Format,
			Encoding:       opts.Encoding,
			Delimiter:      opts.Delimiter,
			Sheet:          opts.Sheet,
			HasHeader:      opts.HasHeader,
			MaxPreviewRows: 50,
		})
		if err != nil {
			return nil, 0, err
		}
		inspected = &res
	}

	reader, resolvedFormat, detectedEnc, _, selectedSheet, err := ioengine.OpenTableReader(spec.SourceToken, ioengine.ReaderOptions{
		Format:    opts.Format,
		Encoding:  opts.Encoding,
		Delimiter: opts.Delimiter,
		QuoteChar: opts.QuoteChar,
		Sheet:     opts.Sheet,
		HasHeader: opts.HasHeader,
		StartRow:  opts.StartRow,
	})
	if err != nil {
		return nil, 0, err
	}
	defer reader.Close()

	srcCols := reader.Columns()
	if len(srcCols) == 0 {
		return nil, 0, rpc.Error("DB_IMPORT_FAILED", "导入文件为空或无法识别任何列")
	}

	connID := m.writeTargetConnID(spec)
	cfg, err := m.resolve(ctx, connID, spec.DatabaseName, targetSchema, false)
	if err != nil {
		return nil, 0, err
	}
	if cfg.ReadOnly {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止导入数据")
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
	if d == nil || conn.Introspector() == nil {
		return nil, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "目标引擎暂不支持关系表数据导入")
	}

	mappings, err := buildImportMappings(srcCols, opts.ColumnMappings, inspected)
	if err != nil {
		return nil, 0, err
	}
	if len(mappings) == 0 {
		return nil, 0, rpc.Error("BAD_PARAMS", "所有列均被跳过，至少需要映射一列进行导入")
	}

	// Auto-create table if requested
	if opts.CreateTable {
		if _, inspectErr := conn.Introspector().InspectObject(ctx, spec.DatabaseName, targetSchema, "table", targetTable); inspectErr != nil {
			tblSpec := driver.TableInspect{
				Database: spec.DatabaseName,
				Schema:   targetSchema,
				Name:     targetTable,
				Kind:     "table",
			}
			for _, mp := range mappings {
				colType := mp.targetType
				if colType == "" {
					colType = "VARCHAR(255)"
					if d.Engine() == "sqlite" {
						colType = "TEXT"
					}
				}
				if mp.primaryKey {
					tblSpec.PrimaryKey = append(tblSpec.PrimaryKey, mp.targetColumn)
				}
				tblSpec.Columns = append(tblSpec.Columns, driver.ColumnDef{
					Name:       mp.targetColumn,
					Type:       colType,
					Nullable:   !mp.primaryKey,
					PrimaryKey: mp.primaryKey,
				})
			}
			preview, ddlErr := driver.PreviewDDL(d, driver.DDLChangeSpec{
				Action:      "create_table",
				Database:    spec.DatabaseName,
				Schema:      targetSchema,
				Table:       &tblSpec,
				IfNotExists: true,
			})
			if ddlErr != nil {
				return nil, 0, ddlErr
			}
			for _, st := range preview.Statements {
				if _, _, eErr := conn.Exec(ctx, st); eErr != nil {
					return nil, 0, rpc.Error("DB_IMPORT_FAILED", "自动建表失败："+sqlutil.RedactSQL(eErr.Error()))
				}
			}
			m.appendLog(job.ID, "info", fmt.Sprintf("已自动创建目标表 %s（%d 列）", targetTable, len(tblSpec.Columns)))
		}
	}

	// Inspect target table primary keys if none specified in mappings for update/upsert/delete_insert
	var pkCols []string
	for _, mp := range mappings {
		if mp.primaryKey {
			pkCols = append(pkCols, mp.targetColumn)
		}
	}
	if len(pkCols) == 0 && (writeMode == "update" || writeMode == "upsert" || writeMode == "delete_insert") {
		if insp, iErr := conn.Introspector().InspectObject(ctx, spec.DatabaseName, targetSchema, "table", targetTable); iErr == nil {
			for _, pk := range insp.PrimaryKey {
				for _, mp := range mappings {
					if strings.EqualFold(mp.targetColumn, pk) {
						pkCols = append(pkCols, mp.targetColumn)
						break
					}
				}
			}
		}
		if len(pkCols) == 0 {
			return nil, 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("写入模式 %s 需要指定主键列（columnMappings[].primaryKey 或表主键）", writeMode))
		}
	}

	targetSQL := d.QuoteTable(spec.DatabaseName, targetSchema, targetTable)

	// Truncate / clear target when truncateFirst or copy mode
	if opts.TruncateFirst || writeMode == "copy" {
		if _, tErr := conn.Introspector().TruncateTable(ctx, spec.DatabaseName, targetSchema, targetTable, false, false); tErr != nil {
			if _, _, dErr := conn.Exec(ctx, "DELETE FROM "+targetSQL); dErr != nil {
				return nil, 0, rpc.Error("DB_IMPORT_FAILED", "清空目标表失败："+sqlutil.RedactSQL(dErr.Error()))
			}
		}
		m.appendLog(job.ID, "info", fmt.Sprintf("已清空目标表 %s 准备写入（模式：%s）", targetTable, writeMode))
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "importing", fmt.Sprintf("正在流式导入 %s → %s...", filepath.Base(spec.SourceToken), targetTable), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}
	m.appendLog(job.ID, "info", fmt.Sprintf("开始导入（格式：%s，编码：%s，模式：%s，批大小：%d，表：%s）", resolvedFormat, detectedEnc, writeMode, batchSize, targetTable))

	var (
		processed    int64
		inserted     int64
		updated      int64
		failed       int64
		lastProgress = time.Now()
	)

	batch := make([][]any, 0, batchSize)
	flushBatch := func() error {
		if len(batch) == 0 {
			return nil
		}
		ins, upd, fail, err := applyImportBatch(ctx, conn, d, targetSQL, mappings, pkCols, writeMode, batch, continueOnError, func(rowOffset int, rErr error) {
			m.appendLog(job.ID, "error", fmt.Sprintf("第 %d 行导入失败：%s", processed-int64(len(batch))+int64(rowOffset)+1, sqlutil.RedactSQL(rErr.Error())))
		})
		inserted += ins
		updated += upd
		failed += fail
		batch = batch[:0]
		return err
	}

	for {
		if err := ctx.Err(); err != nil {
			return map[string]any{"processed": processed, "inserted": inserted, "updated": updated, "failed": failed}, int(failed), err
		}
		rawRow, rErr := reader.Next()
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			if continueOnError {
				failed++
				m.appendLog(job.ID, "error", fmt.Sprintf("读取第 %d 行失败：%s", processed+1, rErr.Error()))
				continue
			}
			return map[string]any{"processed": processed, "inserted": inserted, "updated": updated, "failed": failed}, int(failed), rpc.Error("DB_IMPORT_FAILED", rErr.Error())
		}

		mapped := make([]any, len(mappings))
		for i, mp := range mappings {
			var v any
			if mp.sourceIndex >= 0 && mp.sourceIndex < len(rawRow) {
				v = rawRow[mp.sourceIndex]
			}
			mapped[i] = normalizeImportValue(v, mp)
		}
		batch = append(batch, mapped)
		processed++

		if len(batch) >= batchSize {
			if err := flushBatch(); err != nil {
				return map[string]any{"processed": processed, "inserted": inserted, "updated": updated, "failed": failed}, int(failed), err
			}
			if time.Since(lastProgress) >= 250*time.Millisecond {
				lastProgress = time.Now()
				msg := fmt.Sprintf("已导入 %d 行（新增 %d，更新 %d，失败 %d）", processed, inserted, updated, failed)
				if updatedJob, ok := m.transition(job.ID, state.DbJobStateRunning, "importing", msg, 50); ok {
					p := processed
					m.emitProgress(updatedJob, &p, nil, nil, nil)
				}
			}
		}
	}

	if err := flushBatch(); err != nil {
		return map[string]any{"processed": processed, "inserted": inserted, "updated": updated, "failed": failed}, int(failed), err
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("数据导入完成：处理 %d 行，新增 %d，更新 %d，失败 %d", processed, inserted, updated, failed))
	summary := map[string]any{
		"format":      resolvedFormat,
		"encoding":    detectedEnc,
		"targetTable": targetTable,
		"writeMode":   writeMode,
		"processed":   processed,
		"inserted":    inserted,
		"updated":     updated,
		"failed":      failed,
	}
	if selectedSheet != "" {
		summary["sheet"] = selectedSheet
	}
	return summary, int(failed), nil
}

func buildImportMappings(srcCols []string, explicit []ImportColumnMapping, inspected *ioengine.InspectFileResult) ([]resolvedMapping, error) {
	inferredTypeByIdx := map[int]string{}
	if inspected != nil {
		for _, c := range inspected.Columns {
			inferredTypeByIdx[c.Index] = c.SuggestedSQLType
		}
	}

	if len(explicit) == 0 {
		out := make([]resolvedMapping, len(srcCols))
		for i, name := range srcCols {
			out[i] = resolvedMapping{
				sourceIndex:  i,
				sourceName:   name,
				targetColumn: name,
				targetType:   inferredTypeByIdx[i],
			}
		}
		return out, nil
	}

	nameToIdx := map[string]int{}
	for i, c := range srcCols {
		nameToIdx[strings.ToLower(strings.TrimSpace(c))] = i
	}
	var out []resolvedMapping
	for _, m := range explicit {
		if m.Skip {
			continue
		}
		idx := -1
		if m.SourceIndex != nil && *m.SourceIndex >= 0 && *m.SourceIndex < len(srcCols) {
			idx = *m.SourceIndex
		} else if i, ok := nameToIdx[strings.ToLower(strings.TrimSpace(m.SourceName))]; ok {
			idx = i
		}
		if idx < 0 {
			return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("列映射找不到源列 %q", m.SourceName))
		}
		target := strings.TrimSpace(m.TargetColumn)
		if target == "" {
			target = srcCols[idx]
		}
		tType := strings.TrimSpace(m.TargetType)
		if tType == "" {
			tType = inferredTypeByIdx[idx]
		}
		nullSet := map[string]bool{}
		for _, nv := range m.NullValues {
			nullSet[nv] = true
		}
		out = append(out, resolvedMapping{
			sourceIndex:  idx,
			sourceName:   srcCols[idx],
			targetColumn: target,
			targetType:   tType,
			primaryKey:   m.PrimaryKey,
			nullValues:   nullSet,
		})
	}
	return out, nil
}

func normalizeImportValue(v any, mp resolvedMapping) any {
	if v == nil {
		return nil
	}
	s, isStr := v.(string)
	if !isStr {
		return v
	}
	if len(mp.nullValues) > 0 && mp.nullValues[s] {
		return nil
	}
	if s == "" && len(mp.nullValues) == 0 {
		// Treat empty cell as NULL for numeric/date/bool inferred columns; keep "" for text unless mapped
		up := strings.ToUpper(mp.targetType)
		if strings.Contains(up, "INT") || strings.Contains(up, "DOUBLE") || strings.Contains(up, "FLOAT") ||
			strings.Contains(up, "DEC") || strings.Contains(up, "NUM") || strings.Contains(up, "BOOL") ||
			strings.Contains(up, "DATE") || strings.Contains(up, "TIME") {
			return nil
		}
	}
	up := strings.ToUpper(mp.targetType)
	if strings.Contains(up, "INT") {
		if n, err := strconv.ParseInt(strings.TrimSpace(s), 10, 64); err == nil {
			return n
		}
	} else if strings.Contains(up, "DOUBLE") || strings.Contains(up, "FLOAT") || strings.Contains(up, "REAL") {
		if f, err := strconv.ParseFloat(strings.TrimSpace(s), 64); err == nil {
			return f
		}
	} else if strings.Contains(up, "BOOL") {
		if strings.EqualFold(strings.TrimSpace(s), "true") {
			return true
		}
		if strings.EqualFold(strings.TrimSpace(s), "false") {
			return false
		}
	}
	return s
}

func applyImportBatch(
	ctx context.Context,
	conn driver.PinnedConn,
	d driver.Dialect,
	targetSQL string,
	mappings []resolvedMapping,
	pkCols []string,
	writeMode string,
	batch [][]any,
	continueOnError bool,
	onRowErr func(idx int, err error),
) (inserted, updated, failed int64, err error) {
	startedTx := false
	if !continueOnError && conn.Capabilities().Transactions && !conn.InTransaction() {
		if txErr := conn.TxBegin(ctx, false, ""); txErr == nil {
			startedTx = true
		}
	}

	colNames := make([]string, len(mappings))
	colIdx := map[string]int{}
	for i, mp := range mappings {
		colNames[i] = mp.targetColumn
		colIdx[mp.targetColumn] = i
	}
	pkSet := map[string]bool{}
	for _, pk := range pkCols {
		pkSet[pk] = true
	}
	nonPKCols := make([]string, 0, len(colNames))
	for _, c := range colNames {
		if !pkSet[c] {
			nonPKCols = append(nonPKCols, c)
		}
	}

	// Prebuild SQL templates
	insertSQL := buildInsertTemplate(d, targetSQL, colNames)
	upsertSQL := ""
	if writeMode == "upsert" {
		upsertSQL = buildUpsertTemplate(d, targetSQL, colNames, pkCols, nonPKCols)
	}
	updateSQL := ""
	if len(pkCols) > 0 && len(nonPKCols) > 0 {
		updateSQL = buildUpdateTemplate(d, targetSQL, nonPKCols, pkCols)
	}
	deleteSQL := ""
	if len(pkCols) > 0 {
		deleteSQL = buildDeleteTemplate(d, targetSQL, pkCols)
	}

	for rowIdx, row := range batch {
		if ctx.Err() != nil {
			if startedTx {
				_ = conn.TxRollback(context.Background(), "")
			}
			return inserted, updated, failed, ctx.Err()
		}
		var insDelta, updDelta int64
		var rowErr error

		switch writeMode {
		case "append", "copy":
			_, _, rowErr = conn.Exec(ctx, insertSQL, row...)
			if rowErr == nil {
				insDelta = 1
			}
		case "update":
			if updateSQL == "" {
				rowErr = rpc.Error("BAD_PARAMS", "update 模式至少需要一个非主键列用于 SET 更新")
			} else {
				args := make([]any, 0, len(nonPKCols)+len(pkCols))
				for _, c := range nonPKCols {
					args = append(args, row[colIdx[c]])
				}
				for _, pk := range pkCols {
					args = append(args, row[colIdx[pk]])
				}
				aff, _, e := conn.Exec(ctx, updateSQL, args...)
				rowErr = e
				if e == nil && aff > 0 {
					updDelta = 1
				}
			}
		case "upsert":
			if upsertSQL != "" {
				_, _, rowErr = conn.Exec(ctx, upsertSQL, row...)
				if rowErr == nil {
					insDelta = 1
				}
			} else {
				// Portable fallback (e.g. MSSQL/Oracle): UPDATE by PK; if 0 rows affected, INSERT.
				var aff int64
				if updateSQL != "" {
					args := make([]any, 0, len(nonPKCols)+len(pkCols))
					for _, c := range nonPKCols {
						args = append(args, row[colIdx[c]])
					}
					for _, pk := range pkCols {
						args = append(args, row[colIdx[pk]])
					}
					aff, _, rowErr = conn.Exec(ctx, updateSQL, args...)
				}
				if rowErr == nil {
					if aff > 0 {
						updDelta = 1
					} else {
						_, _, rowErr = conn.Exec(ctx, insertSQL, row...)
						if rowErr == nil {
							insDelta = 1
						}
					}
				}
			}
		case "delete_insert":
			pkArgs := make([]any, len(pkCols))
			for i, pk := range pkCols {
				pkArgs[i] = row[colIdx[pk]]
			}
			if _, _, e := conn.Exec(ctx, deleteSQL, pkArgs...); e != nil {
				rowErr = e
			} else {
				_, _, rowErr = conn.Exec(ctx, insertSQL, row...)
				if rowErr == nil {
					insDelta = 1
				}
			}
		}

		if rowErr != nil {
			failed++
			if onRowErr != nil {
				onRowErr(rowIdx, rowErr)
			}
			if !continueOnError {
				if startedTx {
					_ = conn.TxRollback(context.Background(), "")
				}
				return inserted, updated, failed, rpc.Error("DB_IMPORT_FAILED", sqlutil.RedactSQL(rowErr.Error()))
			}
			continue
		}
		inserted += insDelta
		updated += updDelta
	}

	if startedTx {
		if err := conn.TxCommit(ctx); err != nil {
			_ = conn.TxRollback(context.Background(), "")
			return inserted, updated, failed, err
		}
	}
	return inserted, updated, failed, nil
}

func buildInsertTemplate(d driver.Dialect, targetSQL string, cols []string) string {
	qCols := make([]string, len(cols))
	phs := make([]string, len(cols))
	for i, c := range cols {
		qCols[i] = d.QuoteIdent(c)
		phs[i] = d.Placeholder(i + 1)
	}
	return fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", targetSQL, strings.Join(qCols, ", "), strings.Join(phs, ", "))
}

func buildUpdateTemplate(d driver.Dialect, targetSQL string, nonPKCols, pkCols []string) string {
	sets := make([]string, len(nonPKCols))
	idx := 1
	for i, c := range nonPKCols {
		sets[i] = fmt.Sprintf("%s = %s", d.QuoteIdent(c), d.Placeholder(idx))
		idx++
	}
	wheres := make([]string, len(pkCols))
	for i, pk := range pkCols {
		wheres[i] = fmt.Sprintf("%s = %s", d.QuoteIdent(pk), d.Placeholder(idx))
		idx++
	}
	return fmt.Sprintf("UPDATE %s SET %s WHERE %s", targetSQL, strings.Join(sets, ", "), strings.Join(wheres, " AND "))
}

func buildDeleteTemplate(d driver.Dialect, targetSQL string, pkCols []string) string {
	wheres := make([]string, len(pkCols))
	for i, pk := range pkCols {
		wheres[i] = fmt.Sprintf("%s = %s", d.QuoteIdent(pk), d.Placeholder(i+1))
	}
	return fmt.Sprintf("DELETE FROM %s WHERE %s", targetSQL, strings.Join(wheres, " AND "))
}

func buildUpsertTemplate(d driver.Dialect, targetSQL string, cols, pkCols, nonPKCols []string) string {
	base := buildInsertTemplate(d, targetSQL, cols)
	switch d.Engine() {
	case "sqlite", "postgresql":
		qPK := make([]string, len(pkCols))
		for i, pk := range pkCols {
			qPK[i] = d.QuoteIdent(pk)
		}
		if len(nonPKCols) == 0 {
			return fmt.Sprintf("%s ON CONFLICT (%s) DO NOTHING", base, strings.Join(qPK, ", "))
		}
		upd := make([]string, len(nonPKCols))
		for i, c := range nonPKCols {
			q := d.QuoteIdent(c)
			upd[i] = fmt.Sprintf("%s = excluded.%s", q, q)
		}
		return fmt.Sprintf("%s ON CONFLICT (%s) DO UPDATE SET %s", base, strings.Join(qPK, ", "), strings.Join(upd, ", "))
	case "mysql", "mariadb":
		if len(nonPKCols) == 0 {
			q := d.QuoteIdent(pkCols[0])
			return fmt.Sprintf("%s ON DUPLICATE KEY UPDATE %s = %s", base, q, q)
		}
		upd := make([]string, len(nonPKCols))
		for i, c := range nonPKCols {
			q := d.QuoteIdent(c)
			upd[i] = fmt.Sprintf("%s = VALUES(%s)", q, q)
		}
		return fmt.Sprintf("%s ON DUPLICATE KEY UPDATE %s", base, strings.Join(upd, ", "))
	default:
		// MSSQL/Oracle use portable UPDATE-then-INSERT fallback in applyImportBatch
		return ""
	}
}

func (m *Manager) writeTargetConnID(spec JobSpec) string {
	if spec.TargetConnectionID != "" {
		return spec.TargetConnectionID
	}
	return spec.SourceConnectionID
}

// Keep slices import used for potential future extension checks
var _ = slices.Contains[[]string, string]
