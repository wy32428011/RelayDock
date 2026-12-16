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
	side   string // "target" | "source"
	kind   string // "insert" | "update" | "delete"
	sql    string
	args   []any
	rawSQL string // dialect-formatted SQL for toSqlFile
}

func dataSyncWriteSides(opts syncengine.DataSyncJobOptions, cachedPlan *syncengine.CachedPlan) (writesTarget, writesSource bool) {
	planDir := ""
	if cachedPlan != nil {
		planDir = cachedPlan.Direction
	}
	for _, t := range opts.Tables {
		dir := syncengine.NormalizeSyncDirection(firstNonEmptyStr(t.Direction, planDir))
		switch dir {
		case "target_to_source":
			writesSource = true
		case "bidirectional":
			writesTarget = true
			writesSource = true
		default:
			writesTarget = true
		}
		for _, rd := range t.RowDirections {
			switch strings.ToLower(strings.TrimSpace(rd)) {
			case "target_to_source":
				writesSource = true
			case "source_to_target":
				writesTarget = true
			}
		}
	}
	return writesTarget, writesSource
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

	// Inherit missing connection/database/matchKeys/columnMappings/direction context from cached data diff plan if planId is provided.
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

	writesTarget, writesSource := dataSyncWriteSides(opts, cachedPlan)

	// Always open dedicated read-only cursor connections on both source and target
	// so streaming reads never collide with write transactions on the same PinnedConn.
	openConn := func(connID, dbName, schemaName string, forceRO bool, sideLabel string) (driver.PinnedConn, error) {
		cfg, cErr := m.resolve(ctx, connID, dbName, schemaName, forceRO)
		if cErr != nil {
			return nil, cErr
		}
		if !forceRO && cfg.ReadOnly {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return nil, rpc.Error("DB_READ_ONLY", fmt.Sprintf("%s数据库连接处于只读模式，禁止执行数据同步写入", sideLabel))
		}
		drv, dErr := driver.Get(cfg.Engine)
		if dErr != nil {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return nil, dErr
		}
		opened, oErr := drv.OpenPinned(ctx, cfg)
		if oErr != nil {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return nil, oErr
		}
		return opened, nil
	}

	srcReadConn, err := openConn(srcConnID, srcDB, srcSchema, true, "源")
	if err != nil {
		return nil, 0, err
	}
	defer srcReadConn.Close()

	tgtReadConn, err := openConn(tgtConnID, tgtDB, tgtSchema, true, "目标")
	if err != nil {
		return nil, 0, err
	}
	defer tgtReadConn.Close()

	var tgtWriteConn, srcWriteConn driver.PinnedConn
	if !opts.ToSQLFile {
		if writesTarget {
			tgtWriteConn, err = openConn(tgtConnID, tgtDB, tgtSchema, false, "目标")
			if err != nil {
				return nil, 0, err
			}
			defer tgtWriteConn.Close()
			rj.setConn(tgtWriteConn)
			defer rj.setConn(nil)
		}
		if writesSource {
			srcWriteConn, err = openConn(srcConnID, srcDB, srcSchema, false, "源")
			if err != nil {
				return nil, 0, err
			}
			defer srcWriteConn.Close()
			if tgtWriteConn == nil {
				rj.setConn(srcWriteConn)
				defer rj.setConn(nil)
			}
		}
	}

	var sqlOut *sqlFileWriter
	if opts.ToSQLFile {
		sqlOut, err = newSQLFileWriter(spec.OutputToken, fmt.Sprintf("RelayDock Data Synchronization (%s <-> %s)", srcReadConn.Engine(), tgtReadConn.Engine()))
		if err != nil {
			return nil, 0, err
		}
		defer sqlOut.Abort()
	}

	srcDB = firstNonEmptyStr(srcDB, srcReadConn.DatabaseName())
	srcSchema = firstNonEmptyStr(srcSchema, srcReadConn.SchemaName())
	tgtDB = firstNonEmptyStr(tgtDB, tgtReadConn.DatabaseName())
	tgtSchema = firstNonEmptyStr(tgtSchema, tgtReadConn.SchemaName())

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "running", fmt.Sprintf("正在同步 %d 张表数据...", len(opts.Tables)), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	var totalInserted, totalUpdated, totalDeleted, totalTargetWrites, totalSourceWrites int64
	warnings := 0

	for idx, tblOpt := range opts.Tables {
		if err := ctx.Err(); err != nil {
			return nil, warnings, err
		}
		srcTblName := strings.TrimSpace(tblOpt.Table)
		tgtTblName := firstNonEmptyStr(tblOpt.TargetTable, srcTblName)
		hasSelectedRows := false
		for _, id := range tblOpt.SelectedRowIDs {
			if strings.TrimSpace(id) != "" {
				hasSelectedRows = true
				break
			}
		}
		if !tblOpt.ApplyInserts && !tblOpt.ApplyUpdates && !tblOpt.ApplyDeletes && !hasSelectedRows {
			continue
		}

		// Inherit matchKeys, columnMappings, and direction from cached plan if omitted
		matchKeys := tblOpt.MatchKeys
		colMappings := tblOpt.ColumnMappings
		tableDir := tblOpt.Direction
		if cachedPlan != nil {
			if tableDir == "" {
				tableDir = cachedPlan.Direction
			}
			if cachedPlan.DataRows != nil {
				if cr, ok := cachedPlan.DataRows[strings.ToLower(srcTblName)]; ok {
					if len(matchKeys) == 0 {
						matchKeys = cr.MatchKeys
					}
					if len(colMappings) == 0 {
						colMappings = cr.ColumnMappings
					}
					if tblOpt.TargetTable == "" && cr.TargetTable != "" {
						tgtTblName = cr.TargetTable
					}
					if tableDir == "" {
						tableDir = cr.Direction
					}
				}
			}
			if len(matchKeys) == 0 && cachedPlan.DataResult != nil {
				for _, ts := range cachedPlan.DataResult.Tables {
					if strings.EqualFold(ts.Table, srcTblName) {
						matchKeys = ts.MatchKeys
						break
					}
				}
			}
		}
		tableDir = syncengine.NormalizeSyncDirection(tableDir)

		res, wCnt, err := m.syncOneTable(
			ctx, job.ID,
			srcReadConn, srcWriteConn, tgtReadConn, tgtWriteConn,
			srcDB, srcSchema, srcTblName,
			tgtDB, tgtSchema, tgtTblName,
			matchKeys, colMappings, tableDir,
			tblOpt.ApplyInserts, tblOpt.ApplyUpdates, tblOpt.ApplyDeletes,
			tblOpt.SelectedRowIDs, tblOpt.ExcludedRowIDs, tblOpt.RowDirections,
			batchSize, throttle, continueOnError, sqlOut,
		)
		warnings += wCnt
		totalInserted += res.inserted
		totalUpdated += res.updated
		totalDeleted += res.deleted
		totalTargetWrites += res.targetWrites
		totalSourceWrites += res.sourceWrites
		if err != nil {
			return nil, warnings, err
		}

		pct := 10.0 + 85.0*float64(idx+1)/float64(len(opts.Tables))
		msg := fmt.Sprintf("表 %s → %s 同步完成（新增 %d / 更新 %d / 删除 %d）", srcTblName, tgtTblName, res.inserted, res.updated, res.deleted)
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
		"targetWrites": totalTargetWrites,
		"sourceWrites": totalSourceWrites,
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

type tableSyncCounts struct {
	inserted     int64
	updated      int64
	deleted      int64
	targetWrites int64
	sourceWrites int64
}

func (m *Manager) syncOneTable(
	ctx context.Context,
	jobID string,
	srcReadConn, srcWriteConn, tgtReadConn, tgtWriteConn driver.PinnedConn,
	srcDB, srcSchema, srcTable string,
	tgtDB, tgtSchema, tgtTable string,
	requestedKeys []string,
	columnMappings map[string]string,
	direction string,
	applyInserts, applyUpdates, applyDeletes bool,
	selectedRowIDs, excludedRowIDs []string,
	rowDirections map[string]string,
	batchSize int,
	throttle time.Duration,
	continueOnError bool,
	sqlOut *sqlFileWriter,
) (counts tableSyncCounts, warnings int, err error) {
	srcInfo, err := srcReadConn.Introspector().InspectObject(ctx, srcDB, srcSchema, "table", srcTable)
	if err != nil {
		return counts, 0, err
	}
	tgtInfo, err := tgtReadConn.Introspector().InspectObject(ctx, tgtDB, tgtSchema, "table", tgtTable)
	if err != nil {
		return counts, 0, err
	}

	// Build normalized columnMappings (lower(srcCol) -> tgtCol)
	colMap := make(map[string]string, len(columnMappings))
	for sc, tc := range columnMappings {
		scT := strings.TrimSpace(sc)
		tcT := strings.TrimSpace(tc)
		if scT != "" && tcT != "" {
			colMap[strings.ToLower(scT)] = tcT
		}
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
		targetLookup := k
		if mapped, ok := colMap[k]; ok {
			targetLookup = strings.ToLower(mapped)
		}
		if tc, ok := tgtColMap[targetLookup]; ok {
			srcCols = append(srcCols, c.Name)
			tgtCols = append(tgtCols, tc)
		}
	}
	if len(srcCols) == 0 {
		return counts, 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 与目标表 %s 无公共列可同步", srcTable, tgtTable))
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
		if !okS {
			continue
		}
		targetLookup := lk
		if mapped, ok := colMap[lk]; ok {
			targetLookup = strings.ToLower(mapped)
		}
		tc, okT := tgtColMap[targetLookup]
		if okT {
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
		return counts, 0, rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 缺少主键或匹配键（matchKeys），无法安全执行数据同步", srcTable))
	}

	selectedSet := make(map[string]bool, len(selectedRowIDs))
	for _, id := range selectedRowIDs {
		if t := strings.TrimSpace(id); t != "" {
			selectedSet[t] = true
		}
	}
	excludedSet := make(map[string]bool, len(excludedRowIDs))
	for _, id := range excludedRowIDs {
		if t := strings.TrimSpace(id); t != "" {
			excludedSet[t] = true
		}
	}
	rowDirOverrides := make(map[string]string, len(rowDirections))
	for id, dir := range rowDirections {
		d := strings.ToLower(strings.TrimSpace(dir))
		if d == "source_to_target" || d == "target_to_source" {
			rowDirOverrides[strings.TrimSpace(id)] = d
		}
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

	sStream, err := openStream(srcReadConn, srcDB, srcSchema, srcTable, srcCols, srcKeys)
	if err != nil {
		return counts, 0, err
	}
	defer sStream.Close()

	tStream, err := openStream(tgtReadConn, tgtDB, tgtSchema, tgtTable, tgtCols, tgtKeys)
	if err != nil {
		return counts, 0, err
	}
	defer tStream.Close()

	nextRow := func(st driver.RowStream) ([]any, bool, error) {
		if st.Next() {
			r, rErr := driver.ScanStreamRowRaw(st)
			if rErr != nil {
				return nil, false, rErr
			}
			return r, true, nil
		}
		return nil, false, st.Err()
	}

	srcDialect := srcReadConn.Dialect()
	srcQuoted := srcDialect.QuoteTable(srcDB, srcSchema, srcTable)
	srcQCols := quoteIdentSlice(srcDialect, srcCols)

	tgtDialect := tgtReadConn.Dialect()
	tgtQuoted := tgtDialect.QuoteTable(tgtDB, tgtSchema, tgtTable)
	tgtQCols := quoteIdentSlice(tgtDialect, tgtCols)

	opsBuf := make([]syncOp, 0, batchSize)

	applyOpsToConn := func(conn driver.PinnedConn, sideName string, ops []syncOp) error {
		if len(ops) == 0 {
			return nil
		}
		if conn == nil {
			return rpc.Error("INTERNAL", fmt.Sprintf("数据同步写入连接（%s）未初始化", sideName))
		}
		inTx := false
		if conn.Capabilities().Transactions && !conn.InTransaction() {
			if err := conn.TxBegin(ctx, false, ""); err == nil {
				inTx = true
			}
		}
		for _, op := range ops {
			if err := ctx.Err(); err != nil {
				if inTx {
					_ = conn.TxRollback(context.Background(), "")
				}
				return err
			}
			if _, _, eErr := conn.Exec(ctx, op.sql, op.args...); eErr != nil {
				warnings++
				m.appendLog(jobID, "warn", fmt.Sprintf("数据同步 %s(%s/%s) 失败：%s", tgtTable, sideName, op.kind, sqlutil.RedactSQL(eErr.Error())))
				if !continueOnError {
					if inTx {
						_ = conn.TxRollback(context.Background(), "")
					}
					return eErr
				}
				continue
			}
			switch op.kind {
			case "insert":
				counts.inserted++
			case "update":
				counts.updated++
			case "delete":
				counts.deleted++
			}
			if op.side == "source" {
				counts.sourceWrites++
			} else {
				counts.targetWrites++
			}
		}
		if inTx {
			if err := conn.TxCommit(ctx); err != nil {
				_ = conn.TxRollback(context.Background(), "")
				return err
			}
		}
		return nil
	}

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
					counts.inserted++
				case "update":
					counts.updated++
				case "delete":
					counts.deleted++
				}
				if op.side == "source" {
					counts.sourceWrites++
				} else {
					counts.targetWrites++
				}
			}
			opsBuf = opsBuf[:0]
			return nil
		}

		var tgtOps, srcOps []syncOp
		for _, op := range opsBuf {
			if op.side == "source" {
				srcOps = append(srcOps, op)
			} else {
				tgtOps = append(tgtOps, op)
			}
		}
		if err := applyOpsToConn(tgtWriteConn, "target", tgtOps); err != nil {
			return err
		}
		if err := applyOpsToConn(srcWriteConn, "source", srcOps); err != nil {
			return err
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

	buildInsertForSide := func(side string, row []any) syncOp {
		d, quoted, qCols := tgtDialect, tgtQuoted, tgtQCols
		if side == "source" {
			d, quoted, qCols = srcDialect, srcQuoted, srcQCols
		}
		phs := make([]string, len(qCols))
		lits := make([]string, len(qCols))
		args := make([]any, len(qCols))
		for i := range qCols {
			phs[i] = d.Placeholder(i + 1)
			var v any
			if i < len(row) {
				v = unwrapForExec(row[i])
			}
			args[i] = v
			lits[i] = d.FormatLiteral(v)
		}
		colsSQL := strings.Join(qCols, ", ")
		return syncOp{
			side:   side,
			kind:   "insert",
			sql:    fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", quoted, colsSQL, strings.Join(phs, ", ")),
			args:   args,
			rawSQL: fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", quoted, colsSQL, strings.Join(lits, ", ")),
		}
	}

	buildUpdateForSide := func(side string, fromRow []any, changedIdx []int) syncOp {
		d, quoted, qCols := tgtDialect, tgtQuoted, tgtQCols
		if side == "source" {
			d, quoted, qCols = srcDialect, srcQuoted, srcQCols
		}
		setParts := make([]string, 0, len(changedIdx))
		rawSetParts := make([]string, 0, len(changedIdx))
		args := make([]any, 0, len(changedIdx)+len(keyIndices))
		p := 1
		for _, ci := range changedIdx {
			var v any
			if ci < len(fromRow) {
				v = unwrapForExec(fromRow[ci])
			}
			setParts = append(setParts, fmt.Sprintf("%s = %s", qCols[ci], d.Placeholder(p)))
			rawSetParts = append(rawSetParts, fmt.Sprintf("%s = %s", qCols[ci], d.FormatLiteral(v)))
			args = append(args, v)
			p++
		}
		whereParts := make([]string, 0, len(keyIndices))
		rawWhereParts := make([]string, 0, len(keyIndices))
		for _, ki := range keyIndices {
			var kv any
			if ki < len(fromRow) {
				kv = unwrapForExec(fromRow[ki])
			}
			if kv == nil {
				whereParts = append(whereParts, fmt.Sprintf("%s IS NULL", qCols[ki]))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s IS NULL", qCols[ki]))
			} else {
				whereParts = append(whereParts, fmt.Sprintf("%s = %s", qCols[ki], d.Placeholder(p)))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s = %s", qCols[ki], d.FormatLiteral(kv)))
				args = append(args, kv)
				p++
			}
		}
		return syncOp{
			side:   side,
			kind:   "update",
			sql:    fmt.Sprintf("UPDATE %s SET %s WHERE %s", quoted, strings.Join(setParts, ", "), strings.Join(whereParts, " AND ")),
			args:   args,
			rawSQL: fmt.Sprintf("UPDATE %s SET %s WHERE %s", quoted, strings.Join(rawSetParts, ", "), strings.Join(rawWhereParts, " AND ")),
		}
	}

	buildDeleteForSide := func(side string, row []any) syncOp {
		d, quoted, qCols := tgtDialect, tgtQuoted, tgtQCols
		if side == "source" {
			d, quoted, qCols = srcDialect, srcQuoted, srcQCols
		}
		whereParts := make([]string, 0, len(keyIndices))
		rawWhereParts := make([]string, 0, len(keyIndices))
		args := make([]any, 0, len(keyIndices))
		p := 1
		for _, ki := range keyIndices {
			var kv any
			if ki < len(row) {
				kv = unwrapForExec(row[ki])
			}
			if kv == nil {
				whereParts = append(whereParts, fmt.Sprintf("%s IS NULL", qCols[ki]))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s IS NULL", qCols[ki]))
			} else {
				whereParts = append(whereParts, fmt.Sprintf("%s = %s", qCols[ki], d.Placeholder(p)))
				rawWhereParts = append(rawWhereParts, fmt.Sprintf("%s = %s", qCols[ki], d.FormatLiteral(kv)))
				args = append(args, kv)
				p++
			}
		}
		return syncOp{
			side:   side,
			kind:   "delete",
			sql:    fmt.Sprintf("DELETE FROM %s WHERE %s", quoted, strings.Join(whereParts, " AND ")),
			args:   args,
			rawSQL: fmt.Sprintf("DELETE FROM %s WHERE %s", quoted, strings.Join(rawWhereParts, " AND ")),
		}
	}

	computeRowID := func(row []any) string {
		km := make(map[string]any, len(keyIndices))
		for _, ki := range keyIndices {
			if ki < len(srcCols) && ki < len(row) {
				km[srcCols[ki]] = row[ki]
			}
		}
		return syncengine.ComputeDiffRowID(km)
	}

	rowAllowed := func(rowID string) bool {
		if len(selectedSet) > 0 && !selectedSet[rowID] {
			return false
		}
		if excludedSet[rowID] {
			return false
		}
		return true
	}

	handleSourceOnly := func(sRow []any) {
		rowID := computeRowID(sRow)
		if !rowAllowed(rowID) {
			return
		}
		whitelistAllow := len(selectedSet) > 0 && selectedSet[rowID]
		effDir := direction
		if ov, ok := rowDirOverrides[rowID]; ok {
			effDir = ov
		}
		switch effDir {
		case "target_to_source":
			if applyDeletes || whitelistAllow {
				opsBuf = append(opsBuf, buildDeleteForSide("source", sRow))
			}
		default: // source_to_target | bidirectional
			if applyInserts || whitelistAllow {
				opsBuf = append(opsBuf, buildInsertForSide("target", sRow))
			}
		}
	}

	handleTargetOnly := func(tRow []any) {
		rowID := computeRowID(tRow)
		if !rowAllowed(rowID) {
			return
		}
		whitelistAllow := len(selectedSet) > 0 && selectedSet[rowID]
		effDir := direction
		if ov, ok := rowDirOverrides[rowID]; ok {
			effDir = ov
		}
		switch effDir {
		case "target_to_source", "bidirectional":
			if applyInserts || whitelistAllow {
				opsBuf = append(opsBuf, buildInsertForSide("source", tRow))
			}
		default: // source_to_target
			if applyDeletes || whitelistAllow {
				opsBuf = append(opsBuf, buildDeleteForSide("target", tRow))
			}
		}
	}

	handleMatchedRows := func(sRow, tRow []any) {
		if !applyUpdates && len(selectedSet) == 0 {
			return
		}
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
		if len(changedIdx) == 0 {
			return
		}
		rowID := computeRowID(sRow)
		if !rowAllowed(rowID) {
			return
		}
		whitelistAllow := len(selectedSet) > 0 && selectedSet[rowID]
		if !applyUpdates && !whitelistAllow {
			return
		}
		effDir := direction
		if ov, ok := rowDirOverrides[rowID]; ok {
			effDir = ov
		}
		if effDir == "target_to_source" {
			opsBuf = append(opsBuf, buildUpdateForSide("source", tRow, changedIdx))
		} else {
			opsBuf = append(opsBuf, buildUpdateForSide("target", sRow, changedIdx))
		}
	}

	sRow, hasS, err := nextRow(sStream)
	if err != nil {
		return counts, warnings, err
	}
	tRow, hasT, err := nextRow(tStream)
	if err != nil {
		return counts, warnings, err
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
			return counts, warnings, err
		}
		switch {
		case hasS && !hasT:
			handleSourceOnly(sRow)
			sRow, hasS, err = nextRow(sStream)
			if err != nil {
				return counts, warnings, err
			}
		case !hasS && hasT:
			handleTargetOnly(tRow)
			tRow, hasT, err = nextRow(tStream)
			if err != nil {
				return counts, warnings, err
			}
		default:
			cmp := compareKeys(sRow, tRow)
			if cmp < 0 {
				handleSourceOnly(sRow)
				sRow, hasS, err = nextRow(sStream)
				if err != nil {
					return counts, warnings, err
				}
			} else if cmp > 0 {
				handleTargetOnly(tRow)
				tRow, hasT, err = nextRow(tStream)
				if err != nil {
					return counts, warnings, err
				}
			} else {
				handleMatchedRows(sRow, tRow)
				sRow, hasS, err = nextRow(sStream)
				if err != nil {
					return counts, warnings, err
				}
				tRow, hasT, err = nextRow(tStream)
				if err != nil {
					return counts, warnings, err
				}
			}
		}

		if len(opsBuf) >= batchSize {
			if err := flushOps(); err != nil {
				return counts, warnings, err
			}
		}
	}

	if err := flushOps(); err != nil {
		return counts, warnings, err
	}
	return counts, warnings, nil
}
