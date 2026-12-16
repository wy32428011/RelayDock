package jobs

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type syncOp struct {
	kind   string // "insert" | "update" | "delete"
	sql    string
	args   []any
	rawSQL string // dialect-formatted SQL for toSqlFile
}

func (m *Manager) executeDataSync(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在建立源库与目标库连接并准备流式数据同步...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	opts := syncengine.DataSyncJobOptions{}
	if spec.DataSyncOptions != nil {
		opts = *spec.DataSyncOptions
	}
	continueOnError := spec.ContinueOnError || opts.ContinueOnError
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = 500
	}
	if batchSize > 5000 {
		batchSize = 5000
	}
	throttle := time.Duration(max(opts.ThrottleMs, 0)) * time.Millisecond

	srcConnID := spec.SourceConnectionID
	tgtConnID := spec.TargetConnectionID
	srcDB := spec.DatabaseName
	srcSchema := spec.SchemaName
	tgtDB := firstNonEmptyStr(opts.TargetDatabase, spec.DatabaseName)
	tgtSchema := firstNonEmptyStr(opts.TargetSchema, spec.SchemaName)

	// Inherit missing connection/database/matchKeys context from cached data diff plan if planId is provided.
	var cachedPlan *syncengine.CachedPlan
	if strings.TrimSpace(opts.PlanID) != "" && m.plans != nil {
		if cp, ok := m.plans.Get(strings.TrimSpace(opts.PlanID)); ok {
			cachedPlan = cp
			if srcConnID == "" {
				srcConnID = cp.SourceConnectionID
			}
			if tgtConnID == "" {
				tgtConnID = cp.TargetConnectionID
			}
			if srcDB == "" {
				srcDB = cp.SourceDatabase
			}
			if srcSchema == "" {
				srcSchema = cp.SourceSchema
			}
			if tgtDB == "" {
				tgtDB = cp.TargetDatabase
			}
			if tgtSchema == "" {
				tgtSchema = cp.TargetSchema
			}
		}
	}

	if srcConnID == "" || tgtConnID == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "数据同步任务需要同时指定源连接与目标连接")
	}
	if len(opts.Tables) == 0 {
		return nil, 0, rpc.Error("BAD_PARAMS", "数据同步任务至少需要指定一张待同步表")
	}

	srcCfg, err := m.resolve(ctx, srcConnID, srcDB, srcSchema, true)
	if err != nil {
		return nil, 0, err
	}
	srcDrv, err := driver.Get(srcCfg.Engine)
	if err != nil {
		if srcCfg.Dialer != nil {
			srcCfg.Dialer.Close()
		}
		return nil, 0, err
	}
	srcConn, err := srcDrv.OpenPinned(ctx, srcCfg)
	if err != nil {
		if srcCfg.Dialer != nil {
			srcCfg.Dialer.Close()
		}
		return nil, 0, err
	}
	defer srcConn.Close()

	// For toSqlFile we still need to read target rows (read-only) to compute exact incremental INSERT/UPDATE/DELETE!
	tgtCfg, err := m.resolve(ctx, tgtConnID, tgtDB, tgtSchema, opts.ToSQLFile)
	if err != nil {
		return nil, 0, err
	}
	if !opts.ToSQLFile && tgtCfg.ReadOnly {
		if tgtCfg.Dialer != nil {
			tgtCfg.Dialer.Close()
		}
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行数据同步")
	}
	tgtDrv, err := driver.Get(tgtCfg.Engine)
	if err != nil {
		if tgtCfg.Dialer != nil {
			tgtCfg.Dialer.Close()
		}
		return nil, 0, err
	}
	tgtConn, err := tgtDrv.OpenPinned(ctx, tgtCfg)
	if err != nil {
		if tgtCfg.Dialer != nil {
			tgtCfg.Dialer.Close()
		}
		return nil, 0, err
	}
	defer tgtConn.Close()
	rj.setConn(tgtConn)
	defer rj.setConn(nil)

	// Open a separate read-only cursor connection on target when executing writes in parallel
	// so streaming read cursor never conflicts with write transactions on the same PinnedConn.
	tgtReadConn := tgtConn
	if !opts.ToSQLFile {
		rcCfg, rErr := m.resolve(ctx, tgtConnID, tgtDB, tgtSchema, true)
		if rErr == nil {
			if rc, oErr := tgtDrv.OpenPinned(ctx, rcCfg); oErr == nil {
				defer rc.Close()
				tgtReadConn = rc
			} else if rcCfg.Dialer != nil {
				rcCfg.Dialer.Close()
			}
		}
	}

	var sqlOut *sqlFileWriter
	if opts.ToSQLFile {
		sqlOut, err = newSQLFileWriter(spec.OutputToken, fmt.Sprintf("RelayDock Data Synchronization (%s -> %s)", srcConn.Engine(), tgtConn.Engine()))
		if err != nil {
			return nil, 0, err
		}
		defer sqlOut.Abort()
	}

	srcDB = firstNonEmptyStr(srcDB, srcConn.DatabaseName())
	srcSchema = firstNonEmptyStr(srcSchema, srcConn.SchemaName())
	tgtDB = firstNonEmptyStr(tgtDB, tgtConn.DatabaseName())
	tgtSchema = firstNonEmptyStr(tgtSchema, tgtConn.SchemaName())

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "running", fmt.Sprintf("正在同步 %d 张表数据...", len(opts.Tables)), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	var totalInserted, totalUpdated, totalDeleted int64
	warnings := 0

	for idx, tblOpt := range opts.Tables {
		if err := ctx.Err(); err != nil {
			return nil, warnings, err
		}
		srcTblName := strings.TrimSpace(tblOpt.Table)
		tgtTblName := firstNonEmptyStr(tblOpt.TargetTable, srcTblName)
		if !tblOpt.ApplyInserts && !tblOpt.ApplyUpdates && !tblOpt.ApplyDeletes {
			continue
		}

		// Fill default matchKeys from cached plan if omitted
		matchKeys := tblOpt.MatchKeys
		if len(matchKeys) == 0 && cachedPlan != nil && cachedPlan.DataResult != nil {
			for _, ts := range cachedPlan.DataResult.Tables {
				if strings.EqualFold(ts.Table, srcTblName) {
					matchKeys = ts.MatchKeys
					break
				}
			}
		}

		ins, upd, del, wCnt, err := m.syncOneTable(
			ctx, job.ID,
			srcConn, tgtReadConn, tgtConn,
			srcDB, srcSchema, srcTblName,
			tgtDB, tgtSchema, tgtTblName,
			matchKeys, tblOpt.ApplyInserts, tblOpt.ApplyUpdates, tblOpt.ApplyDeletes,
			batchSize, throttle, continueOnError, sqlOut,
		)
		warnings += wCnt
		totalInserted += ins
		totalUpdated += upd
		totalDeleted += del
		if err != nil {
			return nil, warnings, err
		}

		pct := 10.0 + 85.0*float64(idx+1)/float64(len(opts.Tables))
		msg := fmt.Sprintf("表 %s 同步完成（新增 %d / 更新 %d / 删除 %d）", tgtTblName, ins, upd, del)
		m.appendLog(job.ID, "info", msg)
		if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "syncing", msg, pct); ok {
			proc := totalInserted + totalUpdated + totalDeleted
			m.emitProgress(updated, &proc, nil, nil, nil)
		}
	}

	summary := map[string]any{
		"tablesSynced": len(opts.Tables),
		"inserted":     totalInserted,
		"updated":      totalUpdated,
		"deleted":      totalDeleted,
		"toSqlFile":    opts.ToSQLFile,
		"warnings":     warnings,
	}
	if opts.ToSQLFile {
		if err := sqlOut.Commit(); err != nil {
			return nil, warnings, err
		}
		summary["outputFile"] = filepath.Base(spec.OutputToken)
		summary["statementsWritten"] = sqlOut.stmts
		summary["bytesWritten"] = sqlOut.bytes
	}
	return summary, warnings, nil
}

func (m *Manager) syncOneTable(
	ctx context.Context,
	jobID string,
	srcConn, tgtReadConn, tgtWriteConn driver.PinnedConn,
	srcDB, srcSchema, srcTable string,
	tgtDB, tgtSchema, tgtTable string,
	requestedKeys []string,
	applyInserts, applyUpdates, applyDeletes bool,
	batchSize int,
	throttle time.Duration,
	continueOnError bool,
	sqlOut *sqlFileWriter,
) (inserted, updated, deleted int64, warnings int, err error) {
	srcInfo, err := srcConn.Introspector().InspectObject(ctx, srcDB, srcSchema, "table", srcTable)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	tgtInfo, err := tgtReadConn.Introspector().InspectObject(ctx, tgtDB, tgtSchema, "table", tgtTable)
	if err != nil {
		return 0, 0, 0, 0, err
	}

	tgtColMap := make(map[string]string, len(tgtInfo.Columns))
	for _, c := range tgtInfo.Columns {
		tgtColMap[strings.ToLower(c.Name)] = c.Name
	}

	var srcCols, tgtCols []string
	srcColMap := make(map[string]string, len(srcInfo.Columns))
	for _, c := range srcInfo.Columns {
		if strings.TrimSpace(c.GeneratedExpr) != "" {
			continue
		}
		k := strings.ToLower(c.Name)
		srcColMap[k] = c.Name
		if tc, ok := tgtColMap[k]; ok {
			srcCols = append(srcCols, c.Name)
			tgtCols = append(tgtCols, tc)
		}
	}
	if len(srcCols) == 0 {
		return 0, 0, 0, 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 与目标表 %s 无公共列可同步", srcTable, tgtTable))
	}

	candKeys := requestedKeys
	if len(candKeys) == 0 {
		candKeys = srcInfo.PrimaryKey
	}
	var srcKeys, tgtKeys []string
	keySet := make(map[int]bool)
	var keyIndices []int
	for _, k := range candKeys {
		lk := strings.ToLower(strings.TrimSpace(k))
		sc, okS := srcColMap[lk]
		tc, okT := tgtColMap[lk]
		if okS && okT {
			srcKeys = append(srcKeys, sc)
			tgtKeys = append(tgtKeys, tc)
			idx := slices.Index(srcCols, sc)
			if idx >= 0 {
				keySet[idx] = true
				keyIndices = append(keyIndices, idx)
			}
		}
	}
	if len(srcKeys) == 0 {
		return 0, 0, 0, 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 缺少主键或匹配键（matchKeys），无法安全执行数据同步", srcTable))
	}

	openStream := func(conn driver.PinnedConn, db, schema, tbl string, cols, keys []string) (driver.RowStream, error) {
		d := conn.Dialect()
		qCols := quoteIdentSlice(d, cols)
		qOrder := make([]string, len(keys))
		for i, k := range keys {
			qOrder[i] = d.QuoteIdent(k) + " ASC"
		}
		q := fmt.Sprintf("SELECT %s FROM %s ORDER BY %s", strings.Join(qCols, ", "), d.QuoteTable(db, schema, tbl), strings.Join(qOrder, ", "))
		return conn.Query(ctx, q)
	}

	sStream, err := openStream(srcConn, srcDB, srcSchema, srcTable, srcCols, srcKeys)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	defer sStream.Close()

	tStream, err := openStream(tgtReadConn, tgtDB, tgtSchema, tgtTable, tgtCols, tgtKeys)
	if err != nil {
		return 0, 0, 0, 0, err
	}
	defer tStream.Close()

	nextRow := func(st driver.RowStream) ([]any, bool, error) {
		if st.Next() {
			r, rErr := st.ScanRow(nil)
			if rErr != nil {
				return nil, false, rErr
			}
			return r, true, nil
		}
		return nil, false, st.Err()
	}

	tgtDialect := tgtWriteConn.Dialect()
	tgtQuoted := tgtDialect.QuoteTable(tgtDB, tgtSchema, tgtTable)
	tgtQCols := quoteIdentSlice(tgtDialect, tgtCols)

	opsBuf := make([]syncOp, 0, batchSize)

	flushOps := func() error {
		if len(opsBuf) == 0 {
			return nil
		}
		if sqlOut != nil {
			for _, op := range opsBuf {
				if err := sqlOut.WriteStatement(op.rawSQL); err != nil {
					return err
				}
				switch op.kind {
				case "insert":
					inserted++
				case "update":
					updated++
				case "delete":
					deleted++
				}
			}
			opsBuf = opsBuf[:0]
			return nil
		}

		inTx := false
		if tgtWriteConn.Capabilities().Transactions && !tgtWriteConn.InTransaction() {
			if err := tgtWriteConn.TxBegin(ctx, false, ""); err == nil {
				inTx = true
			}
		}
		for _, op := range opsBuf {
			if err := ctx.Err(); err != nil {
				if inTx {
					_ = tgtWriteConn.TxRollback(context.Background(), "")
				}
				return err
			}
			if _, _, eErr := tgtWriteConn.Exec(ctx, op.sql, op.args...); eErr != nil {
				warnings++
				m.appendLog(jobID, "warn", fmt.Sprintf("数据同步 %s(%s) 失败：%s", tgtTable, op.kind, sqlutil.RedactSQL(eErr.Error())))
				if !continueOnError {
					if inTx {
						_ = tgtWriteConn.TxRollback(context.Background(), "")
					}
					return eErr
				}
				continue
			}
			switch op.kind {
			case "insert":
				inserted++
			case "update":
				updated++
			case "delete":
				deleted++
			}
		}
		if inTx {
			if err := tgtWriteConn.TxCommit(ctx); err != nil {
				_ = tgtWriteConn.TxRollback(context.Background(), "")
				return err
			}
		}
		opsBuf = opsBuf[:0]
		if throttle > 0 {
			t := time.NewTimer(throttle)
			select {
			case <-ctx.Done():
				t.Stop()
				return ctx.Err()
			case <-t.C:
			}
		}
		return nil
	}

	buildInsert := func(row []any) syncOp {
		phs := make([]string, len(tgtCols))
		lits := make([]string, len(tgtCols))
		args := make([]any, len(tgtCols))
		for i := range tgtCols {
			phs[i] = tgtDialect.Placeholder(i + 1)
			var v any
			if i < len(row) {
				v = unwrapForExec(row[i])
			}
			args[i] = v
			lits[i] = tgtDialect.FormatLiteral(v)
		}
		colsSQL := strings.Join(tgtQCols, ", ")
		return syncOp{
			kind:   "insert",
			sql:    fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", tgtQuoted, colsSQL, strings.Join(phs, ", ")),
			args:   args,
			rawSQL: fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", tgtQuoted, colsSQL, strings.Join(lits, ", ")),
		}
	}

	buildUpdate := func(sRow []any, changedIdx []int) syncOp {
		setParts := make([]string, 0, len(changedIdx))
		rawSetParts := make([]string, 0, len(changedIdx))
		args := make([]any, 0, len(changedIdx)+len(keyIndices))
		p := 1
		for _, ci := range changedIdx {
			var v any
			if ci < len(sRow) {
				v = unwrapForExec(sRow[ci])
			}
			setParts = append(setParts, fmt.Sprintf("%s = %s", tgtQCols[ci], tgtDialect.Placeholder(p)))
			rawSetParts = append(rawSetParts, fmt.Sprintf("%s = %s", tgtQCols[ci], tgtDialect.FormatLiteral(v)))
			args = append(args, v)
			p++
		}
		whereParts := make([]string, 0, len(keyIndices))
		rawWhereParts := make([]string, 0, len(keyIndices))
		for _, ki := range keyIndices {
			var kv any
			if ki < len(sRow) {
				kv = unwrapForExec(sRow[ki])
			}
			if kv == nil {
				whereParts = append(whereParts, fmt.Sprintf("%s IS NULL", tgtQCols[ki]))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s IS NULL", tgtQCols[ki]))
			} else {
				whereParts = append(whereParts, fmt.Sprintf("%s = %s", tgtQCols[ki], tgtDialect.Placeholder(p)))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s = %s", tgtQCols[ki], tgtDialect.FormatLiteral(kv)))
				args = append(args, kv)
				p++
			}
		}
		return syncOp{
			kind:   "update",
			sql:    fmt.Sprintf("UPDATE %s SET %s WHERE %s", tgtQuoted, strings.Join(setParts, ", "), strings.Join(whereParts, " AND ")),
			args:   args,
			rawSQL: fmt.Sprintf("UPDATE %s SET %s WHERE %s", tgtQuoted, strings.Join(rawSetParts, ", "), strings.Join(rawWhereParts, " AND ")),
		}
	}

	buildDelete := func(tRow []any) syncOp {
		whereParts := make([]string, 0, len(keyIndices))
		rawWhereParts := make([]string, 0, len(keyIndices))
		args := make([]any, 0, len(keyIndices))
		p := 1
		for _, ki := range keyIndices {
			var kv any
			if ki < len(tRow) {
				kv = unwrapForExec(tRow[ki])
			}
			if kv == nil {
				whereParts = append(whereParts, fmt.Sprintf("%s IS NULL", tgtQCols[ki]))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s IS NULL", tgtQCols[ki]))
			} else {
				whereParts = append(whereParts, fmt.Sprintf("%s = %s", tgtQCols[ki], tgtDialect.Placeholder(p)))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s = %s", tgtQCols[ki], tgtDialect.FormatLiteral(kv)))
				args = append(args, kv)
				p++
			}
		}
		return syncOp{
			kind:   "delete",
			sql:    fmt.Sprintf("DELETE FROM %s WHERE %s", tgtQuoted, strings.Join(whereParts, " AND ")),
			args:   args,
			rawSQL: fmt.Sprintf("DELETE FROM %s WHERE %s", tgtQuoted, strings.Join(rawWhereParts, " AND ")),
		}
	}

	sRow, hasS, err := nextRow(sStream)
	if err != nil {
		return 0, 0, 0, warnings, err
	}
	tRow, hasT, err := nextRow(tStream)
	if err != nil {
		return 0, 0, 0, warnings, err
	}

	compareKeys := func(a, b []any) int {
		for _, ki := range keyIndices {
			var av, bv any
			if ki < len(a) {
				av = a[ki]
			}
			if ki < len(b) {
				bv = b[ki]
			}
			if c := syncengine.CompareScalarValues(av, bv); c != 0 {
				return c
			}
		}
		return 0
	}

	for hasS || hasT {
		if err := ctx.Err(); err != nil {
			return inserted, updated, deleted, warnings, err
		}
		switch {
		case hasS && !hasT:
			if applyInserts {
				opsBuf = append(opsBuf, buildInsert(sRow))
			}
			sRow, hasS, err = nextRow(sStream)
			if err != nil {
				return inserted, updated, deleted, warnings, err
			}
		case !hasS && hasT:
			if applyDeletes {
				opsBuf = append(opsBuf, buildDelete(tRow))
			}
			tRow, hasT, err = nextRow(tStream)
			if err != nil {
				return inserted, updated, deleted, warnings, err
			}
		default:
			cmp := compareKeys(sRow, tRow)
			if cmp < 0 {
				if applyInserts {
					opsBuf = append(opsBuf, buildInsert(sRow))
				}
				sRow, hasS, err = nextRow(sStream)
				if err != nil {
					return inserted, updated, deleted, warnings, err
				}
			} else if cmp > 0 {
				if applyDeletes {
					opsBuf = append(opsBuf, buildDelete(tRow))
				}
				tRow, hasT, err = nextRow(tStream)
				if err != nil {
					return inserted, updated, deleted, warnings, err
				}
			} else {
				if applyUpdates {
					var changedIdx []int
					for ci := range tgtCols {
						if keySet[ci] {
							continue
						}
						var sv, tv any
						if ci < len(sRow) {
							sv = sRow[ci]
						}
						if ci < len(tRow) {
							tv = tRow[ci]
						}
						if !syncengine.ValuesEqual(sv, tv) {
							changedIdx = append(changedIdx, ci)
						}
					}
					if len(changedIdx) > 0 {
						opsBuf = append(opsBuf, buildUpdate(sRow, changedIdx))
					}
				}
				sRow, hasS, err = nextRow(sStream)
				if err != nil {
					return inserted, updated, deleted, warnings, err
				}
				tRow, hasT, err = nextRow(tStream)
				if err != nil {
					return inserted, updated, deleted, warnings, err
				}
			}
		}

		if len(opsBuf) >= batchSize {
			if err := flushOps(); err != nil {
				return inserted, updated, deleted, warnings, err
			}
		}
	}

	if err := flushOps(); err != nil {
		return inserted, updated, deleted, warnings, err
	}
	return inserted, updated, deleted, warnings, nil
}
