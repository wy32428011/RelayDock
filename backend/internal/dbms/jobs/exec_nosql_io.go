package jobs

import (
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/es"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// --- MongoDB Import & Export ---

func (m *Manager) executeMongoImport(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec, opts ImportJobOptions, cfg driver.ResolvedConfig) (map[string]any, int, error) {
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

	docExec := conn.Document()
	if docExec == nil {
		return nil, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 MongoDB 文档导入")
	}

	dbName := firstNonEmptyStr(spec.DatabaseName, cfg.DatabaseName, "test")
	collection := firstNonEmptyStr(opts.MongoCollection, opts.TargetTable)
	if collection == "" && len(spec.Objects) > 0 {
		collection = strings.TrimSpace(spec.Objects[0])
	}
	if collection == "" {
		base := filepath.Base(spec.SourceToken)
		collection = strings.TrimSuffix(base, filepath.Ext(base))
	}
	if collection == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "MongoDB 导入任务需要指定目标集合名（mongoCollection 或 targetTable）")
	}

	writeMode := strings.ToLower(strings.TrimSpace(opts.WriteMode))
	if writeMode == "" {
		writeMode = "append"
	}
	continueOnError := spec.ContinueOnError || opts.ContinueOnError
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = 500
	}
	if batchSize > 5000 {
		batchSize = 5000
	}

	errWriter := newImportErrorWriter(firstNonEmptyStr(spec.ErrorOutputToken, opts.ErrorOutputToken), false)
	defer errWriter.Abort()

	if opts.TruncateFirst || writeMode == "copy" {
		if _, dErr := docExec.Mutate(ctx, driver.MongoMutateSpec{
			Database:   dbName,
			Collection: collection,
			Op:         "deleteMany",
			FilterJSON: "{}",
			Confirmed:  true,
		}, false); dErr != nil {
			return nil, 0, dErr
		}
		m.appendLog(job.ID, "info", fmt.Sprintf("已清空目标 MongoDB 集合 %s.%s", dbName, collection))
	}

	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = ioengine.DetectFormatFromPath(spec.SourceToken)
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "importing", fmt.Sprintf("正在流式导入 %s → MongoDB %s.%s...", filepath.Base(spec.SourceToken), dbName, collection), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	var processed, inserted, updated, failed int64
	lastProgress := time.Now()

	type pendingDoc struct {
		rowNum int64
		json   string
		idJSON string
		rawRow []any
	}
	var srcCols []string
	batch := make([]pendingDoc, 0, batchSize)

	flushDocs := func() error {
		if len(batch) == 0 {
			return nil
		}
		defer func() { batch = batch[:0] }()

		if writeMode == "upsert" || writeMode == "replace" || writeMode == "update" {
			for _, d := range batch {
				if err := ctx.Err(); err != nil {
					return err
				}
				var mErr error
				if d.idJSON != "" {
					_, mErr = docExec.Mutate(ctx, driver.MongoMutateSpec{
						Database:     dbName,
						Collection:   collection,
						Op:           "replaceOne",
						FilterJSON:   fmt.Sprintf(`{"_id":%s}`, d.idJSON),
						DocumentJSON: d.json,
						Upsert:       writeMode != "update",
						Confirmed:    true,
					}, false)
					if mErr == nil {
						updated++
					}
				} else if writeMode != "update" {
					_, mErr = docExec.Mutate(ctx, driver.MongoMutateSpec{
						Database:     dbName,
						Collection:   collection,
						Op:           "insertOne",
						DocumentJSON: d.json,
						Confirmed:    true,
					}, false)
					if mErr == nil {
						inserted++
					}
				}
				if mErr != nil {
					failed++
					errWriter.WriteErrorRow("", d.rowNum, mErr.Error(), srcCols, d.rawRow)
					m.appendLog(job.ID, "error", fmt.Sprintf("第 %d 条文档写入失败：%s", d.rowNum, sqlutil.RedactSQL(mErr.Error())))
					if !continueOnError {
						return mErr
					}
				}
			}
			return nil
		}

		// append / copy / insert_ignore: try insertMany batch first
		docsArr := make([]string, len(batch))
		for i, d := range batch {
			docsArr[i] = d.json
		}
		payload := "[" + strings.Join(docsArr, ",") + "]"
		res, mErr := docExec.Mutate(ctx, driver.MongoMutateSpec{
			Database:     dbName,
			Collection:   collection,
			Op:           "insertMany",
			DocumentJSON: payload,
			Confirmed:    true,
		}, false)
		if mErr == nil {
			if len(res.InsertedIDs) > 0 {
				inserted += int64(len(res.InsertedIDs))
			} else {
				inserted += int64(len(batch))
			}
			return nil
		}
		if !continueOnError && writeMode != "insert_ignore" {
			return mErr
		}
		// Fallback to single-document inserts for insert_ignore or per-row error recording.
		for _, d := range batch {
			if err := ctx.Err(); err != nil {
				return err
			}
			_, oneErr := docExec.Mutate(ctx, driver.MongoMutateSpec{
				Database:     dbName,
				Collection:   collection,
				Op:           "insertOne",
				DocumentJSON: d.json,
				Confirmed:    true,
			}, false)
			if oneErr != nil {
				if writeMode == "insert_ignore" && strings.Contains(strings.ToLower(oneErr.Error()), "duplicate") {
					continue
				}
				failed++
				errWriter.WriteErrorRow("", d.rowNum, oneErr.Error(), srcCols, d.rawRow)
				m.appendLog(job.ID, "error", fmt.Sprintf("第 %d 条文档写入失败：%s", d.rowNum, sqlutil.RedactSQL(oneErr.Error())))
				if !continueOnError {
					return oneErr
				}
				continue
			}
			inserted++
		}
		return nil
	}

	if format == "bson" {
		f, root, _, oErr := ioengine.OpenLocalFileRoot(spec.SourceToken)
		if oErr != nil {
			return nil, 0, oErr
		}
		defer func() { _ = f.Close(); _ = root.Close() }()
		br := bufio.NewReaderSize(f, ioengine.StreamBufSize)
		srcCols = []string{"document"}
		for {
			if err := ctx.Err(); err != nil {
				return nil, int(failed), err
			}
			doc, rErr := ioengine.ReadNextBSONDocument(br)
			if errors.Is(rErr, io.EOF) {
				break
			}
			if rErr != nil {
				if continueOnError {
					failed++
					errWriter.WriteErrorRow("", processed+1, rErr.Error(), srcCols, []any{""})
					continue
				}
				return nil, int(failed), rErr
			}
			processed++
			extBytes, _ := bson.MarshalExtJSON(doc, true, false)
			idJSON := ""
			for _, elem := range doc {
				if elem.Key == "_id" {
					if ib, err := bson.MarshalExtJSON(bson.D{{Key: "v", Value: elem.Value}}, true, false); err == nil {
						var tmp map[string]json.RawMessage
						if json.Unmarshal(ib, &tmp) == nil {
							idJSON = string(tmp["v"])
						}
					}
					break
				}
			}
			batch = append(batch, pendingDoc{rowNum: processed, json: string(extBytes), idJSON: idJSON, rawRow: []any{string(extBytes)}})
			if len(batch) >= batchSize {
				if err := flushDocs(); err != nil {
					return nil, int(failed), err
				}
			}
		}
	} else {
		reader, _, _, _, _, rErr := ioengine.OpenTableReader(spec.SourceToken, ioengine.ReaderOptions{
			Format:      opts.Format,
			Encoding:    opts.Encoding,
			Delimiter:   opts.Delimiter,
			QuoteChar:   opts.QuoteChar,
			Sheet:       opts.Sheet,
			HasHeader:   opts.HasHeader,
			StartRow:    opts.StartRow,
			FixedWidths: opts.FixedWidths,
		})
		if rErr != nil {
			return nil, 0, rErr
		}
		defer reader.Close()
		srcCols = reader.Columns()
		for {
			if err := ctx.Err(); err != nil {
				return nil, int(failed), err
			}
			rawRow, nErr := reader.Next()
			if errors.Is(nErr, io.EOF) {
				break
			}
			if nErr != nil {
				if continueOnError {
					failed++
					errWriter.WriteErrorRow("", processed+1, nErr.Error(), srcCols, nil)
					continue
				}
				return nil, int(failed), rpc.Error("DB_IMPORT_FAILED", nErr.Error())
			}
			processed++
			docMap := make(map[string]any, len(srcCols))
			for i, col := range srcCols {
				if i < len(rawRow) {
					docMap[col] = rawRow[i]
				}
			}
			docBytes, _ := json.Marshal(docMap)
			idJSON := ""
			if idVal, hasID := docMap["_id"]; hasID && idVal != nil && fmt.Sprint(idVal) != "" {
				if ib, err := json.Marshal(idVal); err == nil {
					idJSON = string(ib)
				}
			}
			batch = append(batch, pendingDoc{rowNum: processed, json: string(docBytes), idJSON: idJSON, rawRow: rawRow})
			if len(batch) >= batchSize {
				if err := flushDocs(); err != nil {
					return nil, int(failed), err
				}
				if time.Since(lastProgress) >= 250*time.Millisecond {
					lastProgress = time.Now()
					if updJob, ok := m.transition(job.ID, state.DbJobStateRunning, "importing", fmt.Sprintf("已导入 %d 条文档到 %s", processed, collection), 50); ok {
						p := processed
						m.emitProgress(updJob, &p, nil, nil, nil)
					}
				}
			}
		}
	}

	if err := flushDocs(); err != nil {
		return nil, int(failed), err
	}
	errWritten, errCommit := errWriter.Commit()
	if errCommit != nil {
		m.appendLog(job.ID, "warn", "保存错误行文件失败："+errCommit.Error())
	}

	summary := map[string]any{
		"engine":             "mongodb",
		"format":             format,
		"collection":         collection,
		"writeMode":          writeMode,
		"processed":          processed,
		"inserted":           inserted,
		"updated":            updated,
		"failed":             failed,
		"errorRowsCount":     failed,
		"errorOutputWritten": errWritten,
	}
	if errWritten {
		summary["errorOutputName"] = filepath.Base(errWriter.destPath)
	}
	return summary, int(failed), nil
}

func (m *Manager) executeMongoExport(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec, opts ExportJobOptions, cfg driver.ResolvedConfig) (map[string]any, int, error) {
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

	docExec := conn.Document()
	if docExec == nil {
		return nil, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 MongoDB 文档导出")
	}

	dbName := firstNonEmptyStr(spec.DatabaseName, cfg.DatabaseName, "test")
	collection := firstNonEmptyStr(opts.MongoCollection)
	if collection == "" && len(opts.Tables) > 0 {
		collection = strings.TrimSpace(opts.Tables[0])
	}
	if collection == "" && len(spec.Objects) > 0 {
		collection = strings.TrimSpace(spec.Objects[0])
	}
	if collection == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "MongoDB 导出需要指定集合名（mongoCollection 或 tables[0]）")
	}

	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = ioengine.DetectFormatFromPath(spec.OutputToken)
	}
	includeHeader := opts.IncludeHeader == nil || *opts.IncludeHeader
	outFile := strings.TrimSpace(spec.OutputToken)
	if fi, err := os.Stat(outFile); err == nil && fi.IsDir() {
		outFile = filepath.Join(outFile, fmt.Sprintf("%s.%s", sanitizeFilePart(collection), format))
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", fmt.Sprintf("正在导出 MongoDB 集合 %s.%s（格式：%s）...", dbName, collection, format), 15); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	var allDocs []bson.D
	var allMaps []map[string]any
	colOrder := []string{}
	colSeen := map[string]bool{}
	pageSize := int64(opts.BatchSize)
	if pageSize <= 0 || pageSize > 500 {
		pageSize = 200
	}
	var skip int64
	for {
		if err := ctx.Err(); err != nil {
			return nil, 0, err
		}
		res, fErr := docExec.Find(ctx, driver.MongoFindSpec{
			Database:   dbName,
			Collection: collection,
			FilterJSON: opts.WhereClause,
			Skip:       skip,
			Limit:      pageSize,
		})
		if fErr != nil {
			return nil, 0, fErr
		}
		if len(res.Documents) == 0 {
			break
		}
		for _, rawDoc := range res.Documents {
			var docBytes []byte
			if s, ok := rawDoc.(string); ok {
				docBytes = []byte(s)
			} else if b, err := json.Marshal(rawDoc); err == nil {
				docBytes = b
			} else {
				continue
			}
			if format == "bson" {
				var d bson.D
				if err := bson.UnmarshalExtJSON(docBytes, false, &d); err == nil {
					allDocs = append(allDocs, d)
				}
			} else {
				var mp map[string]any
				if err := json.Unmarshal(docBytes, &mp); err == nil {
					allMaps = append(allMaps, mp)
					for k := range mp {
						if !colSeen[k] {
							colSeen[k] = true
							colOrder = append(colOrder, k)
						}
					}
				}
			}
		}
		skip += int64(len(res.Documents))
		if !res.HasMore || int64(len(res.Documents)) < pageSize {
			break
		}
	}
	slices.Sort(colOrder)
	// Keep _id first when present.
	if idx := slices.Index(colOrder, "_id"); idx > 0 {
		colOrder = append([]string{"_id"}, append(colOrder[:idx], colOrder[idx+1:]...)...)
	}

	dir := filepath.Dir(outFile)
	tmp, err := os.CreateTemp(dir, ".rd-mongo-export-*.tmp")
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

	var totalRows int64
	if format == "bson" {
		bw := bufio.NewWriterSize(mw, ioengine.StreamBufSize)
		for _, d := range allDocs {
			raw, bErr := bson.Marshal(d)
			if bErr != nil {
				_ = tmp.Close()
				return nil, 0, rpc.Error("DB_EXPORT_FAILED", "序列化 BSON 文档失败："+bErr.Error())
			}
			if _, wErr := bw.Write(raw); wErr != nil {
				_ = tmp.Close()
				return nil, 0, wErr
			}
			totalRows++
		}
		if err := bw.Flush(); err != nil {
			_ = tmp.Close()
			return nil, 0, err
		}
	} else {
		tw, wErr := ioengine.NewTableWriter(mw, ioengine.WriterOptions{
			Format:             format,
			Encoding:           opts.Encoding,
			Delimiter:          opts.Delimiter,
			Sheet:              opts.Sheet,
			IncludeHeader:      includeHeader,
			PrettyJSON:         opts.PrettyJSON,
			TableName:          collection,
			NullRepresentation: opts.NullRepresentation,
			FixedWidths:        opts.FixedWidths,
		})
		if wErr != nil {
			_ = tmp.Close()
			return nil, 0, wErr
		}
		defer tw.Close()
		qCols := make([]driver.QueryColumn, len(colOrder))
		for i, c := range colOrder {
			qCols[i] = driver.QueryColumn{Name: c}
		}
		if err := tw.WriteHeader(qCols); err != nil {
			_ = tmp.Close()
			return nil, 0, err
		}
		for _, mp := range allMaps {
			row := make([]any, len(colOrder))
			for i, c := range colOrder {
				v := mp[c]
				switch v.(type) {
				case map[string]any, []any:
					if format != "json" && format != "ndjson" {
						if b, err := json.Marshal(v); err == nil {
							v = string(b)
						}
					}
				}
				row[i] = v
			}
			if err := tw.WriteRow(row); err != nil {
				_ = tmp.Close()
				return nil, 0, err
			}
			totalRows++
		}
		if err := tw.Finish(); err != nil {
			_ = tmp.Close()
			return nil, 0, err
		}
	}

	var totalBytes int64
	if fi, err := tmp.Stat(); err == nil {
		totalBytes = fi.Size()
	}
	if err := tmp.Close(); err != nil {
		return nil, 0, err
	}
	if err := os.Rename(tmpPath, outFile); err != nil {
		return nil, 0, err
	}
	keep = true

	return map[string]any{
		"engine": "mongodb",
		"format": format,
		"files":  []string{filepath.Base(outFile)},
		"rows":   totalRows,
		"bytes":  totalBytes,
		"sha256": hex.EncodeToString(hasher.Sum(nil)),
	}, 0, nil
}

// --- Redis Import & Export ---

func (m *Manager) executeRedisImport(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec, opts ImportJobOptions, cfg driver.ResolvedConfig) (map[string]any, int, error) {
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

	kv := conn.KV()
	if kv == nil {
		return nil, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 Redis 键值导入")
	}

	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = ioengine.DetectFormatFromPath(spec.SourceToken)
	}
	writeMode := strings.ToLower(strings.TrimSpace(opts.WriteMode))
	if writeMode == "" {
		writeMode = "append"
	}
	continueOnError := spec.ContinueOnError || opts.ContinueOnError
	errWriter := newImportErrorWriter(firstNonEmptyStr(spec.ErrorOutputToken, opts.ErrorOutputToken), false)
	defer errWriter.Abort()

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "importing", fmt.Sprintf("正在流式导入 %s → Redis（格式：%s）...", filepath.Base(spec.SourceToken), format), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	var processed, inserted, failed int64

	if format == "resp" {
		f, root, _, oErr := ioengine.OpenLocalFileRoot(spec.SourceToken)
		if oErr != nil {
			return nil, 0, oErr
		}
		defer func() { _ = f.Close(); _ = root.Close() }()

		_, sErr := driver.StreamRESPCommands(f, func(cmd []string) error {
			if err := ctx.Err(); err != nil {
				return err
			}
			if len(cmd) == 0 {
				return nil
			}
			processed++
			verb := strings.ToUpper(strings.TrimSpace(cmd[0]))
			if driver.IsBlockedRedisReplayCommand(verb) {
				bErr := rpc.Error("DB_REDIS_COMMAND_BLOCKED", fmt.Sprintf("RESP 文件包含被安全护栏拦截的高危命令：%s", verb))
				if continueOnError {
					failed++
					errWriter.WriteErrorRow("", processed, bErr.Error(), []string{"command", "key", "args"}, []any{verb, safeArgAt(cmd, 1), strings.Join(cmd[min(2, len(cmd)):], " ")})
					return nil
				}
				return bErr
			}
			if writeMode == "insert_ignore" && len(cmd) >= 2 && verb == "SET" {
				if res, eErr := kv.ExecCommand(ctx, opts.RedisDB, "EXISTS", []string{cmd[1]}, false, false, false); eErr == nil && strings.TrimSpace(res.Text) == "1" {
					return nil
				}
			}
			if _, eErr := kv.ExecCommand(ctx, opts.RedisDB, verb, cmd[1:], false, true, false); eErr != nil {
				failed++
				errWriter.WriteErrorRow("", processed, eErr.Error(), []string{"command", "key", "args"}, []any{verb, safeArgAt(cmd, 1), strings.Join(cmd[min(2, len(cmd)):], " ")})
				m.appendLog(job.ID, "error", fmt.Sprintf("第 %d 条 RESP 命令执行失败：%s", processed, sqlutil.RedactSQL(eErr.Error())))
				if !continueOnError {
					return eErr
				}
				return nil
			}
			inserted++
			return nil
		})
		if sErr != nil {
			return nil, int(failed), sErr
		}
	} else {
		reader, _, _, _, _, rErr := ioengine.OpenTableReader(spec.SourceToken, ioengine.ReaderOptions{
			Format:      opts.Format,
			Encoding:    opts.Encoding,
			Delimiter:   opts.Delimiter,
			QuoteChar:   opts.QuoteChar,
			Sheet:       opts.Sheet,
			HasHeader:   opts.HasHeader,
			StartRow:    opts.StartRow,
			FixedWidths: opts.FixedWidths,
		})
		if rErr != nil {
			return nil, 0, rErr
		}
		defer reader.Close()

		cols := reader.Columns()
		idxOf := func(names ...string) int {
			for _, target := range names {
				for i, c := range cols {
					if strings.EqualFold(strings.TrimSpace(c), target) {
						return i
					}
				}
			}
			return -1
		}
		cmdIdx := idxOf("command", "cmd")
		keyIdx := idxOf("key", "k")
		valIdx := idxOf("value", "val", "v")
		typeIdx := idxOf("type", "key_type")
		ttlIdx := idxOf("ttl", "ttlSeconds", "ttl_seconds")
		argsIdx := idxOf("args")

		for {
			if err := ctx.Err(); err != nil {
				return nil, int(failed), err
			}
			row, nErr := reader.Next()
			if errors.Is(nErr, io.EOF) {
				break
			}
			if nErr != nil {
				if continueOnError {
					failed++
					errWriter.WriteErrorRow("", processed+1, nErr.Error(), cols, nil)
					continue
				}
				return nil, int(failed), rpc.Error("DB_IMPORT_FAILED", nErr.Error())
			}
			processed++
			var execErr error
			if cmdIdx >= 0 && cmdIdx < len(row) {
				verb := strings.ToUpper(strings.TrimSpace(fmt.Sprint(row[cmdIdx])))
				if driver.IsBlockedRedisReplayCommand(verb) {
					execErr = rpc.Error("DB_REDIS_COMMAND_BLOCKED", fmt.Sprintf("包含被拦截的高危 Redis 命令：%s", verb))
				} else {
					var args []string
					if keyIdx >= 0 && keyIdx < len(row) && row[keyIdx] != nil {
						args = append(args, fmt.Sprint(row[keyIdx]))
					}
					if argsIdx >= 0 && argsIdx < len(row) && row[argsIdx] != nil {
						rawArgs := strings.TrimSpace(fmt.Sprint(row[argsIdx]))
						var parsed []string
						if strings.HasPrefix(rawArgs, "[") && json.Unmarshal([]byte(rawArgs), &parsed) == nil {
							args = append(args, parsed...)
						} else if rawArgs != "" {
							args = append(args, rawArgs)
						}
					}
					_, execErr = kv.ExecCommand(ctx, opts.RedisDB, verb, args, false, true, false)
				}
			} else {
				keyName := ""
				if keyIdx >= 0 && keyIdx < len(row) && row[keyIdx] != nil {
					keyName = fmt.Sprint(row[keyIdx])
				} else if len(row) > 0 && row[0] != nil {
					keyName = fmt.Sprint(row[0])
				}
				if strings.TrimSpace(keyName) == "" {
					execErr = rpc.Error("BAD_PARAMS", "Redis 导入行缺少键名（key）")
				} else {
					kt := "string"
					if typeIdx >= 0 && typeIdx < len(row) && row[typeIdx] != nil {
						if t := strings.ToLower(strings.TrimSpace(fmt.Sprint(row[typeIdx]))); t != "" {
							kt = t
						}
					}
					valStr := ""
					if valIdx >= 0 && valIdx < len(row) && row[valIdx] != nil {
						valStr = fmt.Sprint(row[valIdx])
					} else if len(row) > 1 && row[1] != nil {
						valStr = fmt.Sprint(row[1])
					}
					var ttlPtr *int64
					if ttlIdx >= 0 && ttlIdx < len(row) && row[ttlIdx] != nil {
						if n, pErr := strconv.ParseInt(strings.TrimSpace(fmt.Sprint(row[ttlIdx])), 10, 64); pErr == nil && n > 0 {
							ttlPtr = &n
						}
					}
					if writeMode == "insert_ignore" {
						if res, eErr := kv.ExecCommand(ctx, opts.RedisDB, "EXISTS", []string{keyName}, false, false, false); eErr == nil && strings.TrimSpace(res.Text) == "1" {
							continue
						}
					}
					if kt == "string" || kt == "" {
						_, execErr = kv.MutateKey(ctx, driver.RedisMutateSpec{
							DB:         opts.RedisDB,
							Key:        keyName,
							Action:     "set_string",
							Value:      valStr,
							TTLSeconds: ttlPtr,
						}, false)
					} else {
						execErr = importTypedRedisKey(ctx, kv, opts.RedisDB, keyName, kt, valStr, ttlPtr)
					}
				}
			}
			if execErr != nil {
				failed++
				errWriter.WriteErrorRow("", processed, execErr.Error(), cols, row)
				m.appendLog(job.ID, "error", fmt.Sprintf("第 %d 行 Redis 导入失败：%s", processed, sqlutil.RedactSQL(execErr.Error())))
				if !continueOnError {
					return nil, int(failed), execErr
				}
				continue
			}
			inserted++
		}
	}

	errWritten, _ := errWriter.Commit()
	summary := map[string]any{
		"engine":             "redis",
		"format":             format,
		"writeMode":          writeMode,
		"processed":          processed,
		"inserted":           inserted,
		"failed":             failed,
		"errorRowsCount":     failed,
		"errorOutputWritten": errWritten,
	}
	if errWritten {
		summary["errorOutputName"] = filepath.Base(errWriter.destPath)
	}
	return summary, int(failed), nil
}

func safeArgAt(s []string, idx int) string {
	if idx >= 0 && idx < len(s) {
		return s[idx]
	}
	return ""
}

func importTypedRedisKey(ctx context.Context, kv driver.KVExecutor, db *int, key, keyType, valStr string, ttl *int64) error {
	switch keyType {
	case "hash":
		var mp map[string]any
		if err := json.Unmarshal([]byte(valStr), &mp); err == nil && len(mp) > 0 {
			args := make([]string, 0, 1+len(mp)*2)
			args = append(args, key)
			for k, v := range mp {
				args = append(args, k, fmt.Sprint(v))
			}
			if _, err := kv.ExecCommand(ctx, db, "HSET", args, false, true, false); err != nil {
				return err
			}
			if ttl != nil && *ttl > 0 {
				_, _ = kv.ExecCommand(ctx, db, "EXPIRE", []string{key, strconv.FormatInt(*ttl, 10)}, false, true, false)
			}
			return nil
		}
	case "list":
		var arr []any
		if err := json.Unmarshal([]byte(valStr), &arr); err == nil && len(arr) > 0 {
			args := make([]string, 0, 1+len(arr))
			args = append(args, key)
			for _, v := range arr {
				args = append(args, fmt.Sprint(v))
			}
			if _, err := kv.ExecCommand(ctx, db, "RPUSH", args, false, true, false); err != nil {
				return err
			}
			if ttl != nil && *ttl > 0 {
				_, _ = kv.ExecCommand(ctx, db, "EXPIRE", []string{key, strconv.FormatInt(*ttl, 10)}, false, true, false)
			}
			return nil
		}
	case "set":
		var arr []any
		if err := json.Unmarshal([]byte(valStr), &arr); err == nil && len(arr) > 0 {
			args := make([]string, 0, 1+len(arr))
			args = append(args, key)
			for _, v := range arr {
				args = append(args, fmt.Sprint(v))
			}
			if _, err := kv.ExecCommand(ctx, db, "SADD", args, false, true, false); err != nil {
				return err
			}
			if ttl != nil && *ttl > 0 {
				_, _ = kv.ExecCommand(ctx, db, "EXPIRE", []string{key, strconv.FormatInt(*ttl, 10)}, false, true, false)
			}
			return nil
		}
	}
	_, err := kv.MutateKey(ctx, driver.RedisMutateSpec{
		DB:         db,
		Key:        key,
		Action:     "set_string",
		Value:      valStr,
		TTLSeconds: ttl,
	}, false)
	return err
}

func (m *Manager) executeRedisExport(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec, opts ExportJobOptions, cfg driver.ResolvedConfig) (map[string]any, int, error) {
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

	kv := conn.KV()
	if kv == nil {
		return nil, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 Redis 键值导出")
	}

	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = ioengine.DetectFormatFromPath(spec.OutputToken)
	}
	pattern := firstNonEmptyStr(opts.RedisPattern, "*")
	outFile := strings.TrimSpace(spec.OutputToken)
	if fi, err := os.Stat(outFile); err == nil && fi.IsDir() {
		outFile = filepath.Join(outFile, fmt.Sprintf("redis-export-%s.%s", time.Now().UTC().Format("20060102-150405"), format))
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", fmt.Sprintf("正在导出 Redis 键（匹配：%s，格式：%s）...", pattern, format), 15); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	if format == "resp" {
		snap, sErr := kv.Snapshot(ctx, driver.RedisSnapshotSpec{
			DB:          opts.RedisDB,
			Action:      "export_resp",
			Pattern:     pattern,
			OutputToken: outFile,
		}, false)
		if sErr != nil {
			return nil, 0, sErr
		}
		var rows, bytesWritten int64
		if snap.KeyCount != nil {
			rows = int64(*snap.KeyCount)
		}
		if snap.BytesProcessed != nil {
			bytesWritten = *snap.BytesProcessed
		}
		digest, sz, _ := hashLocalFile(outFile)
		if sz > 0 {
			bytesWritten = sz
		}
		return map[string]any{
			"engine": "redis",
			"format": "resp",
			"files":  []string{filepath.Base(outFile)},
			"rows":   rows,
			"bytes":  bytesWritten,
			"sha256": digest,
		}, 0, nil
	}

	includeHeader := opts.IncludeHeader == nil || *opts.IncludeHeader
	dir := filepath.Dir(outFile)
	tmp, err := os.CreateTemp(dir, ".rd-redis-export-*.tmp")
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
	tw, wErr := ioengine.NewTableWriter(io.MultiWriter(tmp, hasher), ioengine.WriterOptions{
		Format:             format,
		Encoding:           opts.Encoding,
		Delimiter:          opts.Delimiter,
		Sheet:              opts.Sheet,
		IncludeHeader:      includeHeader,
		PrettyJSON:         opts.PrettyJSON,
		TableName:          "redis_keys",
		NullRepresentation: opts.NullRepresentation,
		FixedWidths:        opts.FixedWidths,
	})
	if wErr != nil {
		_ = tmp.Close()
		return nil, 0, wErr
	}
	defer tw.Close()

	if err := tw.WriteHeader([]driver.QueryColumn{
		{Name: "key"}, {Name: "type"}, {Name: "ttl"}, {Name: "value"},
	}); err != nil {
		_ = tmp.Close()
		return nil, 0, err
	}

	var totalRows int64
	cursor := "0"
	seen := map[string]bool{}
	for {
		if err := ctx.Err(); err != nil {
			_ = tmp.Close()
			return nil, 0, err
		}
		scanRes, sErr := kv.ScanKeys(ctx, opts.RedisDB, pattern, "", cursor, 200, true)
		if sErr != nil {
			_ = tmp.Close()
			return nil, 0, sErr
		}
		for _, k := range scanRes.Keys {
			if seen[k.Key] {
				continue
			}
			seen[k.Key] = true
			kvVal, gErr := kv.GetKey(ctx, opts.RedisDB, k.Key, "", "", 1000, nil, nil)
			if gErr != nil {
				continue
			}
			valStr := formatRedisKeyValueExport(kvVal)
			if err := tw.WriteRow([]any{kvVal.Key, kvVal.Type, kvVal.TTLSeconds, valStr}); err != nil {
				_ = tmp.Close()
				return nil, 0, err
			}
			totalRows++
		}
		if scanRes.Cursor == "" || scanRes.Cursor == "0" || !scanRes.HasMore {
			break
		}
		cursor = scanRes.Cursor
	}
	if err := tw.Finish(); err != nil {
		_ = tmp.Close()
		return nil, 0, err
	}
	var totalBytes int64
	if fi, err := tmp.Stat(); err == nil {
		totalBytes = fi.Size()
	}
	if err := tmp.Close(); err != nil {
		return nil, 0, err
	}
	if err := os.Rename(tmpPath, outFile); err != nil {
		return nil, 0, err
	}
	keep = true

	return map[string]any{
		"engine": "redis",
		"format": format,
		"files":  []string{filepath.Base(outFile)},
		"rows":   totalRows,
		"bytes":  totalBytes,
		"sha256": hex.EncodeToString(hasher.Sum(nil)),
	}, 0, nil
}

func formatRedisKeyValueExport(v driver.RedisKeyValue) string {
	switch v.Type {
	case "string":
		if v.StringValue != nil {
			return *v.StringValue
		}
		return ""
	case "hash":
		mp := make(map[string]string, len(v.HashEntries))
		for _, e := range v.HashEntries {
			mp[e.Field] = e.Value
		}
		b, _ := json.Marshal(mp)
		return string(b)
	case "list":
		b, _ := json.Marshal(v.ListItems)
		return string(b)
	case "set":
		b, _ := json.Marshal(v.SetMembers)
		return string(b)
	case "zset":
		b, _ := json.Marshal(v.ZSetMembers)
		return string(b)
	case "stream":
		b, _ := json.Marshal(v.StreamEntries)
		return string(b)
	case "json":
		return v.JSONValue
	default:
		if v.StringValue != nil && *v.StringValue != "" {
			return *v.StringValue
		}
		b, _ := json.Marshal(v)
		return string(b)
	}
}

// --- Elasticsearch Import & Export ---

func (m *Manager) executeESImport(ctx context.Context, job state.DbJob, spec JobSpec, opts ImportJobOptions, cfg driver.ResolvedConfig) (map[string]any, int, error) {
	if cfg.Dialer != nil && cfg.Dialer.Close != nil {
		defer cfg.Dialer.Close()
	}
	indexName := firstNonEmptyStr(opts.ESIndex, opts.TargetTable, spec.DatabaseName)
	if indexName == "" && len(spec.Objects) > 0 {
		indexName = strings.TrimSpace(spec.Objects[0])
	}
	if indexName == "" {
		base := filepath.Base(spec.SourceToken)
		indexName = strings.ToLower(strings.TrimSuffix(base, filepath.Ext(base)))
	}
	if indexName == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "Elasticsearch 导入任务需要指定目标索引名（esIndex 或 targetTable）")
	}

	writeMode := strings.ToLower(strings.TrimSpace(opts.WriteMode))
	if writeMode == "" {
		writeMode = "append"
	}
	opType := "index"
	if writeMode == "insert_ignore" {
		opType = "create"
	}
	continueOnError := spec.ContinueOnError || opts.ContinueOnError
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = 500
	}
	if batchSize > 5000 {
		batchSize = 5000
	}

	reader, resolvedFormat, _, _, _, err := ioengine.OpenTableReader(spec.SourceToken, ioengine.ReaderOptions{
		Format:      opts.Format,
		Encoding:    opts.Encoding,
		Delimiter:   opts.Delimiter,
		QuoteChar:   opts.QuoteChar,
		Sheet:       opts.Sheet,
		HasHeader:   opts.HasHeader,
		StartRow:    opts.StartRow,
		FixedWidths: opts.FixedWidths,
	})
	if err != nil {
		return nil, 0, err
	}
	defer reader.Close()
	cols := reader.Columns()

	errWriter := newImportErrorWriter(firstNonEmptyStr(spec.ErrorOutputToken, opts.ErrorOutputToken), false)
	defer errWriter.Abort()

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "importing", fmt.Sprintf("正在批量导入 %s → Elasticsearch 索引 %s...", filepath.Base(spec.SourceToken), indexName), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	var processed, inserted, failed int64
	type batchEntry struct {
		rowNum int64
		doc    es.BulkDoc
		rawRow []any
	}
	batch := make([]batchEntry, 0, batchSize)

	flushBatch := func() error {
		if len(batch) == 0 {
			return nil
		}
		docs := make([]es.BulkDoc, len(batch))
		for i, b := range batch {
			docs[i] = b.doc
		}
		okCnt, itemErrs, bErr := es.BulkIndexDocuments(ctx, cfg, indexName, docs, opType)
		if bErr != nil {
			batch = batch[:0]
			return bErr
		}
		inserted += okCnt
		for _, ie := range itemErrs {
			if writeMode == "insert_ignore" && ie.Status == 409 {
				continue
			}
			failed++
			var rowNum int64
			var raw []any
			if ie.Index >= 0 && ie.Index < len(batch) {
				rowNum = batch[ie.Index].rowNum
				raw = batch[ie.Index].rawRow
			}
			errWriter.WriteErrorRow("", rowNum, ie.Reason, cols, raw)
			m.appendLog(job.ID, "error", fmt.Sprintf("第 %d 条文档写入 ES 失败：%s", rowNum, ie.Reason))
			if !continueOnError {
				batch = batch[:0]
				return rpc.Error("DB_IMPORT_FAILED", ie.Reason)
			}
		}
		batch = batch[:0]
		return nil
	}

	for {
		if err := ctx.Err(); err != nil {
			return nil, int(failed), err
		}
		rawRow, nErr := reader.Next()
		if errors.Is(nErr, io.EOF) {
			break
		}
		if nErr != nil {
			if continueOnError {
				failed++
				errWriter.WriteErrorRow("", processed+1, nErr.Error(), cols, nil)
				continue
			}
			return nil, int(failed), rpc.Error("DB_IMPORT_FAILED", nErr.Error())
		}
		processed++
		srcMap := make(map[string]any, len(cols))
		docID := ""
		for i, col := range cols {
			if i >= len(rawRow) {
				continue
			}
			if col == "_id" && rawRow[i] != nil {
				docID = strings.TrimSpace(fmt.Sprint(rawRow[i]))
				continue
			}
			srcMap[col] = rawRow[i]
		}
		batch = append(batch, batchEntry{
			rowNum: processed,
			doc:    es.BulkDoc{ID: docID, Source: srcMap},
			rawRow: rawRow,
		})
		if len(batch) >= batchSize {
			if err := flushBatch(); err != nil {
				return nil, int(failed), err
			}
		}
	}
	if err := flushBatch(); err != nil {
		return nil, int(failed), err
	}
	errWritten, _ := errWriter.Commit()

	summary := map[string]any{
		"engine":             "elasticsearch",
		"format":             resolvedFormat,
		"esIndex":            indexName,
		"writeMode":          writeMode,
		"processed":          processed,
		"inserted":           inserted,
		"failed":             failed,
		"errorRowsCount":     failed,
		"errorOutputWritten": errWritten,
	}
	if errWritten {
		summary["errorOutputName"] = filepath.Base(errWriter.destPath)
	}
	return summary, int(failed), nil
}

func (m *Manager) executeESExport(ctx context.Context, job state.DbJob, spec JobSpec, opts ExportJobOptions, cfg driver.ResolvedConfig) (map[string]any, int, error) {
	if cfg.Dialer != nil && cfg.Dialer.Close != nil {
		defer cfg.Dialer.Close()
	}
	indexName := firstNonEmptyStr(opts.ESIndex, spec.DatabaseName)
	if indexName == "" && len(opts.Tables) > 0 {
		indexName = strings.TrimSpace(opts.Tables[0])
	}
	if indexName == "" && len(spec.Objects) > 0 {
		indexName = strings.TrimSpace(spec.Objects[0])
	}
	if indexName == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "Elasticsearch 导出需要指定索引名（esIndex 或 tables[0]）")
	}

	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = ioengine.DetectFormatFromPath(spec.OutputToken)
	}
	includeHeader := opts.IncludeHeader == nil || *opts.IncludeHeader
	outFile := strings.TrimSpace(spec.OutputToken)
	if fi, err := os.Stat(outFile); err == nil && fi.IsDir() {
		outFile = filepath.Join(outFile, fmt.Sprintf("%s.%s", sanitizeFilePart(indexName), format))
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "exporting", fmt.Sprintf("正在导出 Elasticsearch 索引 %s（格式：%s）...", indexName, format), 15); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	type esHitRow struct {
		id  string
		src map[string]any
	}
	var hits []esHitRow
	colSeen := map[string]bool{"_id": true}
	colOrder := []string{"_id"}

	_, err := es.ExportDocuments(ctx, cfg, indexName, opts.WhereClause, opts.BatchSize, func(id string, source map[string]any) error {
		hits = append(hits, esHitRow{id: id, src: source})
		for k := range source {
			if !colSeen[k] {
				colSeen[k] = true
				colOrder = append(colOrder, k)
			}
		}
		return nil
	})
	if err != nil {
		return nil, 0, err
	}
	if len(colOrder) > 1 {
		slices.Sort(colOrder[1:])
	}

	dir := filepath.Dir(outFile)
	tmp, err := os.CreateTemp(dir, ".rd-es-export-*.tmp")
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
	tw, wErr := ioengine.NewTableWriter(io.MultiWriter(tmp, hasher), ioengine.WriterOptions{
		Format:             format,
		Encoding:           opts.Encoding,
		Delimiter:          opts.Delimiter,
		Sheet:              opts.Sheet,
		IncludeHeader:      includeHeader,
		PrettyJSON:         opts.PrettyJSON,
		TableName:          indexName,
		NullRepresentation: opts.NullRepresentation,
		FixedWidths:        opts.FixedWidths,
	})
	if wErr != nil {
		_ = tmp.Close()
		return nil, 0, wErr
	}
	defer tw.Close()

	qCols := make([]driver.QueryColumn, len(colOrder))
	for i, c := range colOrder {
		qCols[i] = driver.QueryColumn{Name: c}
	}
	if err := tw.WriteHeader(qCols); err != nil {
		_ = tmp.Close()
		return nil, 0, err
	}
	var totalRows int64
	for _, h := range hits {
		row := make([]any, len(colOrder))
		row[0] = h.id
		for i := 1; i < len(colOrder); i++ {
			v := h.src[colOrder[i]]
			switch v.(type) {
			case map[string]any, []any:
				if format != "json" && format != "ndjson" {
					if b, err := json.Marshal(v); err == nil {
						v = string(b)
					}
				}
			}
			row[i] = v
		}
		if err := tw.WriteRow(row); err != nil {
			_ = tmp.Close()
			return nil, 0, err
		}
		totalRows++
	}
	if err := tw.Finish(); err != nil {
		_ = tmp.Close()
		return nil, 0, err
	}
	var totalBytes int64
	if fi, err := tmp.Stat(); err == nil {
		totalBytes = fi.Size()
	}
	if err := tmp.Close(); err != nil {
		return nil, 0, err
	}
	if err := os.Rename(tmpPath, outFile); err != nil {
		return nil, 0, err
	}
	keep = true

	return map[string]any{
		"engine": "elasticsearch",
		"format": format,
		"files":  []string{filepath.Base(outFile)},
		"rows":   totalRows,
		"bytes":  totalBytes,
		"sha256": hex.EncodeToString(hasher.Sum(nil)),
	}, 0, nil
}
