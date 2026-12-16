package syncengine

import (
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	defaultDataDiffChunkSize  = 1000
	defaultMaxSamplesPerTable = 50
	maxSamplesPerTableCap     = 200
	maxTotalSamplesPerEvent   = 400
)

// StartDataPlan validates inputs and launches an asynchronous streaming/chunked data diff plan,
// immediately returning planId while progress and results stream via SafeEmitter.
func (e *Engine) StartDataPlan(ctx context.Context, params DataDiffPlanParams) (string, error) {
	if strings.TrimSpace(params.SourceConnectionID) == "" || strings.TrimSpace(params.TargetConnectionID) == "" {
		return "", rpc.Error("BAD_PARAMS", "数据比对需要同时指定源连接与目标连接")
	}
	srcConn, err := e.store.GetDbConnection(ctx, params.SourceConnectionID)
	if err != nil {
		return "", err
	}
	tgtConn, err := e.store.GetDbConnection(ctx, params.TargetConnectionID)
	if err != nil {
		return "", err
	}
	if !isSQLSyncEngine(srcConn.Engine) || !isSQLSyncEngine(tgtConn.Engine) {
		return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "数据同步与比对仅支持关系型 SQL 数据库引擎")
	}

	planID := newPlanID("ddiff")
	planCtx, cancel := context.WithCancel(e.lifeCtx)
	e.plans.registerActive(planID, cancel)
	e.wg.Add(1)

	go func() {
		defer e.wg.Done()
		defer e.plans.clearActive(planID)
		defer cancel()
		e.runDataPlan(planCtx, planID, params)
	}()

	return planID, nil
}

func (e *Engine) runDataPlan(ctx context.Context, planID string, params DataDiffPlanParams) {
	start := time.Now()
	var seq atomic.Int64
	emitProgress := func(stage string, pct float64, msg, currentObj string, done, total int) {
		e.emitter.EmitBounded(rpc.Event{
			Topic: "db.diff.progress",
			Seq:   seq.Add(1),
			Data: DiffProgressEventData{
				PlanID:           planID,
				Kind:             "data",
				Stage:            stage,
				Percent:          pct,
				Message:          msg,
				CurrentObject:    currentObj,
				CompletedObjects: done,
				TotalObjects:     total,
			},
		})
	}
	emitError := func(err error) {
		status := "failed"
		code := "DB_QUERY_FAILED"
		msg := sqlutil.RedactSQL(err.Error())
		if errors.Is(err, context.Canceled) || ctx.Err() != nil {
			status = "cancelled"
			code = "DB_DIFF_CANCELLED"
			msg = "数据比对规划已取消"
		} else {
			var f *rpc.Fault
			if errors.As(err, &f) {
				code = f.Code
				msg = f.Message
			}
		}
		e.emitter.EmitBounded(rpc.Event{
			Topic: "db.diff.done",
			Seq:   seq.Add(1),
			Data: DiffDoneEventData{
				PlanID:       planID,
				Kind:         "data",
				Status:       status,
				ElapsedMs:    time.Since(start).Milliseconds(),
				ErrorCode:    code,
				ErrorMessage: msg,
			},
		})
	}

	opts := DataDiffOptions{}
	if params.Options != nil {
		opts = *params.Options
	}
	chunkSize := opts.ChunkSize
	if chunkSize <= 0 {
		chunkSize = defaultDataDiffChunkSize
	}
	if chunkSize < 10 {
		chunkSize = 10
	}
	if chunkSize > 50000 {
		chunkSize = 50000
	}
	maxSamples := opts.MaxDiffSamplesPerTable
	if maxSamples <= 0 {
		maxSamples = defaultMaxSamplesPerTable
	}
	if maxSamples > maxSamplesPerTableCap {
		maxSamples = maxSamplesPerTableCap
	}
	cmpInserts := opts.CompareInserts == nil || *opts.CompareInserts
	cmpUpdates := opts.CompareUpdates == nil || *opts.CompareUpdates
	cmpDeletes := opts.CompareDeletes == nil || *opts.CompareDeletes
	throttle := time.Duration(max(opts.ThrottleMs, 0)) * time.Millisecond

	emitProgress("connecting", 5, "正在连接源库与目标库并准备数据比对...", "", 0, 0)

	srcConn, err := e.openReadOnlyPinned(ctx, params.SourceConnectionID, params.SourceDatabase, params.SourceSchema)
	if err != nil {
		emitError(err)
		return
	}
	defer srcConn.Close()

	tgtConn, err := e.openReadOnlyPinned(ctx, params.TargetConnectionID, params.TargetDatabase, params.TargetSchema)
	if err != nil {
		emitError(err)
		return
	}
	defer tgtConn.Close()

	srcDB := firstNonEmpty(params.SourceDatabase, srcConn.DatabaseName())
	srcSchema := firstNonEmpty(params.SourceSchema, srcConn.SchemaName())
	tgtDB := firstNonEmpty(params.TargetDatabase, tgtConn.DatabaseName())
	tgtSchema := firstNonEmpty(params.TargetSchema, tgtConn.SchemaName())

	specs := params.Tables
	if len(specs) == 0 {
		srcObjs, _, _, sErr := srcConn.Introspector().ListObjects(ctx, srcDB, srcSchema, "table", "", 2000, 0)
		if sErr != nil {
			emitError(sErr)
			return
		}
		tgtObjs, _, _, tErr := tgtConn.Introspector().ListObjects(ctx, tgtDB, tgtSchema, "table", "", 2000, 0)
		if tErr != nil {
			emitError(tErr)
			return
		}
		tgtSet := map[string]string{}
		for _, o := range tgtObjs {
			tgtSet[strings.ToLower(o.Name)] = o.Name
		}
		for _, o := range srcObjs {
			if tn, ok := tgtSet[strings.ToLower(o.Name)]; ok {
				specs = append(specs, DataDiffTableSpec{Table: o.Name, TargetTable: tn})
			}
		}
	}

	var summaries []DataDiffTableSummary
	var warnings []string
	totalTables := len(specs)
	remainingEventSamples := maxTotalSamplesPerEvent

	for idx, spec := range specs {
		if err := ctx.Err(); err != nil {
			emitError(err)
			return
		}
		srcTblName := strings.TrimSpace(spec.Table)
		tgtTblName := firstNonEmpty(spec.TargetTable, srcTblName)
		pct := 10.0 + 85.0*float64(idx)/float64(max(totalTables, 1))
		emitProgress("comparing", pct, fmt.Sprintf("正在比对表 %s 数据...", srcTblName), srcTblName, idx, totalTables)

		perTableSampleCap := min(maxSamples, remainingEventSamples)
		sum, tErr := diffSingleTable(
			ctx, srcConn, tgtConn,
			srcDB, srcSchema, srcTblName,
			tgtDB, tgtSchema, tgtTblName,
			spec, chunkSize, perTableSampleCap,
			cmpInserts, cmpUpdates, cmpDeletes, throttle,
		)
		if tErr != nil {
			if errors.Is(tErr, context.Canceled) || ctx.Err() != nil {
				emitError(tErr)
				return
			}
			warnings = append(warnings, fmt.Sprintf("表 %s 数据比对失败：%s", srcTblName, sqlutil.RedactSQL(tErr.Error())))
			continue
		}
		remainingEventSamples -= len(sum.Samples)
		if remainingEventSamples < 0 {
			remainingEventSamples = 0
		}
		summaries = append(summaries, sum)
	}

	if summaries == nil {
		summaries = []DataDiffTableSummary{}
	}
	if warnings == nil {
		warnings = []string{}
	}

	elapsed := time.Since(start).Milliseconds()
	result := &DataDiffPlanResult{
		PlanID:    planID,
		Tables:    summaries,
		Warnings:  warnings,
		ElapsedMs: elapsed,
	}

	e.plans.Put(&CachedPlan{
		PlanID:             planID,
		Kind:               "data",
		SourceConnectionID: params.SourceConnectionID,
		SourceDatabase:     srcDB,
		SourceSchema:       srcSchema,
		TargetConnectionID: params.TargetConnectionID,
		TargetDatabase:     tgtDB,
		TargetSchema:       tgtSchema,
		DataResult:         result,
	})

	emitProgress("done", 100, fmt.Sprintf("数据比对完成，共分析 %d 张表", len(summaries)), "", totalTables, totalTables)
	e.emitter.EmitBounded(rpc.Event{
		Topic: "db.diff.done",
		Seq:   seq.Add(1),
		Data: DiffDoneEventData{
			PlanID:     planID,
			Kind:       "data",
			Status:     "succeeded",
			ElapsedMs:  elapsed,
			DataResult: result,
		},
	})
}

func diffSingleTable(
	ctx context.Context,
	srcConn, tgtConn driver.PinnedConn,
	srcDB, srcSchema, srcTable string,
	tgtDB, tgtSchema, tgtTable string,
	spec DataDiffTableSpec,
	chunkSize, maxSamples int,
	cmpInserts, cmpUpdates, cmpDeletes bool,
	throttle time.Duration,
) (DataDiffTableSummary, error) {
	srcInfo, err := srcConn.Introspector().InspectObject(ctx, srcDB, srcSchema, "table", srcTable)
	if err != nil {
		return DataDiffTableSummary{}, err
	}
	tgtInfo, err := tgtConn.Introspector().InspectObject(ctx, tgtDB, tgtSchema, "table", tgtTable)
	if err != nil {
		return DataDiffTableSummary{}, err
	}

	// Build common columns mapping (srcName -> tgtName) preserving order.
	tgtColLookup := make(map[string]string, len(tgtInfo.Columns))
	for _, c := range tgtInfo.Columns {
		tgtColLookup[strings.ToLower(c.Name)] = c.Name
	}

	requested := make(map[string]bool, len(spec.Columns))
	for _, c := range spec.Columns {
		if k := strings.ToLower(strings.TrimSpace(c)); k != "" {
			requested[k] = true
		}
	}

	var srcCols, tgtCols []string
	srcColLookup := make(map[string]string, len(srcInfo.Columns))
	for _, c := range srcInfo.Columns {
		k := strings.ToLower(c.Name)
		srcColLookup[k] = c.Name
		if len(requested) > 0 && !requested[k] {
			continue
		}
		if tgtCol, ok := tgtColLookup[k]; ok {
			srcCols = append(srcCols, c.Name)
			tgtCols = append(tgtCols, tgtCol)
		}
	}
	if len(srcCols) == 0 {
		return DataDiffTableSummary{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 与目标表 %s 之间没有可比对的公共列", srcTable, tgtTable))
	}

	var warnings []string
	var matchKeys []string
	var tgtMatchKeys []string
	candidateKeys := spec.MatchKeys
	if len(candidateKeys) == 0 {
		candidateKeys = srcInfo.PrimaryKey
	}
	for _, mk := range candidateKeys {
		k := strings.ToLower(strings.TrimSpace(mk))
		sc, okS := srcColLookup[k]
		tc, okT := tgtColLookup[k]
		if okS && okT {
			matchKeys = append(matchKeys, sc)
			tgtMatchKeys = append(tgtMatchKeys, tc)
			// Ensure match key is present in selected columns
			if !slices.Contains(srcCols, sc) {
				srcCols = append([]string{sc}, srcCols...)
				tgtCols = append([]string{tc}, tgtCols...)
			}
		}
	}
	if len(matchKeys) == 0 {
		matchKeys = append([]string(nil), srcCols...)
		tgtMatchKeys = append([]string(nil), tgtCols...)
		warnings = append(warnings, fmt.Sprintf("表 %s 未检测到可用主键或匹配键，已回退按全部公共列归并比对", srcTable))
	}

	whereClause := sanitizeOptionalWhere(spec.WhereClause)

	srcCount, _ := countTableRows(ctx, srcConn, srcDB, srcSchema, srcTable, whereClause)
	tgtCount, _ := countTableRows(ctx, tgtConn, tgtDB, tgtSchema, tgtTable, whereClause)

	summary := DataDiffTableSummary{
		Table:       srcTable,
		TargetTable: tgtTable,
		MatchKeys:   matchKeys,
		Warnings:    warnings,
	}

	// Choose chunked PK hash drill-down when table has single match key and exceeds chunkSize rows.
	if len(matchKeys) == 1 && (srcCount >= int64(chunkSize) || tgtCount >= int64(chunkSize)) && (srcCount > 0 || tgtCount > 0) {
		summary.ChunkedVerified = true
		err = diffTableChunked(
			ctx, srcConn, tgtConn,
			srcDB, srcSchema, srcTable, srcCols, matchKeys[0],
			tgtDB, tgtSchema, tgtTable, tgtCols, tgtMatchKeys[0],
			whereClause, chunkSize, maxSamples,
			cmpInserts, cmpUpdates, cmpDeletes, throttle,
			&summary,
		)
		return summary, err
	}

	// Small table / composite key: direct streaming ordered cursor merge.
	err = diffTableStreamingMerge(
		ctx, srcConn, tgtConn,
		srcDB, srcSchema, srcTable, srcCols, matchKeys,
		tgtDB, tgtSchema, tgtTable, tgtCols, tgtMatchKeys,
		whereClause, nil, nil,
		maxSamples, cmpInserts, cmpUpdates, cmpDeletes,
		chunkSize, throttle, &summary,
	)
	return summary, err
}

func sanitizeOptionalWhere(where string) string {
	w := strings.TrimSpace(where)
	if w == "" {
		return ""
	}
	// Strip leading WHERE if user supplied it
	if len(w) >= 6 && strings.EqualFold(w[:6], "WHERE ") {
		w = strings.TrimSpace(w[6:])
	}
	return w
}

func countTableRows(ctx context.Context, conn driver.PinnedConn, db, schema, table, where string) (int64, error) {
	d := conn.Dialect()
	q := fmt.Sprintf("SELECT COUNT(*) FROM %s", d.QuoteTable(db, schema, table))
	if where != "" {
		q += " WHERE " + where
	}
	st, err := conn.Query(ctx, q)
	if err != nil {
		return 0, err
	}
	defer st.Close()
	if st.Next() {
		row, rErr := st.ScanRow(nil)
		if rErr == nil && len(row) > 0 {
			if n, ok := asInt64(row[0]); ok {
				return n, nil
			}
		}
	}
	return 0, st.Err()
}

type pkBound struct {
	start any
	end   any
}

// diffTableChunked partitions the primary key space into contiguous chunks of chunkSize,
// computes deterministic block checksums on source and target, skips identical chunks immediately,
// and drills down with streaming ordered merge ONLY on differing chunks.
func diffTableChunked(
	ctx context.Context,
	srcConn, tgtConn driver.PinnedConn,
	srcDB, srcSchema, srcTable string, srcCols []string, srcPK string,
	tgtDB, tgtSchema, tgtTable string, tgtCols []string, tgtPK string,
	where string,
	chunkSize, maxSamples int,
	cmpInserts, cmpUpdates, cmpDeletes bool,
	throttle time.Duration,
	summary *DataDiffTableSummary,
) error {
	// Step 1: Collect unified chunk boundary keys from source & target (lightweight PK-only streaming pass).
	bounds, err := buildChunkBoundaries(ctx, srcConn, tgtConn, srcDB, srcSchema, srcTable, srcPK, tgtDB, tgtSchema, tgtTable, tgtPK, where, chunkSize)
	if err != nil {
		return err
	}
	if len(bounds) == 0 {
		return nil
	}

	// Step 2: Verify each chunk [lo, hi] via block count + SHA-256 hash before drilling down.
	for i, b := range bounds {
		if err := ctx.Err(); err != nil {
			return err
		}
		if i > 0 && throttle > 0 {
			if err := sleepCtx(ctx, throttle); err != nil {
				return err
			}
		}

		srcCnt, srcHash, err := computeChunkHash(ctx, srcConn, srcDB, srcSchema, srcTable, srcCols, srcPK, where, b.start, b.end)
		if err != nil {
			return err
		}
		tgtCnt, tgtHash, err := computeChunkHash(ctx, tgtConn, tgtDB, tgtSchema, tgtTable, tgtCols, tgtPK, where, b.start, b.end)
		if err != nil {
			return err
		}

		if srcCnt == tgtCnt && srcHash == tgtHash {
			// Entire chunk matches identically — skip row-level drill-down!
			summary.SameCount += srcCnt
			continue
		}

		// Chunk differs -> drill down with exact streaming ordered cursor merge on [b.start, b.end].
		rangeWhereSrc := buildRangeFilter(srcConn.Dialect(), srcPK, where, b.start, b.end)
		rangeWhereTgt := buildRangeFilter(tgtConn.Dialect(), tgtPK, where, b.start, b.end)
		if err := diffTableStreamingMerge(
			ctx, srcConn, tgtConn,
			srcDB, srcSchema, srcTable, srcCols, []string{srcPK},
			tgtDB, tgtSchema, tgtTable, tgtCols, []string{tgtPK},
			rangeWhereSrc, []any{b.start, b.end},
			&rangeOverride{tgtWhere: rangeWhereTgt, tgtArgs: []any{b.start, b.end}},
			maxSamples, cmpInserts, cmpUpdates, cmpDeletes,
			chunkSize, 0, summary,
		); err != nil {
			return err
		}
	}
	return nil
}

type rangeOverride struct {
	tgtWhere string
	tgtArgs  []any
}

func buildRangeFilter(d driver.Dialect, pkCol, baseWhere string, _, _ any) string {
	cond := fmt.Sprintf("(%s >= %s AND %s <= %s)", d.QuoteIdent(pkCol), d.Placeholder(1), d.QuoteIdent(pkCol), d.Placeholder(2))
	if baseWhere != "" {
		return fmt.Sprintf("(%s) AND %s", baseWhere, cond)
	}
	return cond
}

func buildChunkBoundaries(
	ctx context.Context,
	srcConn, tgtConn driver.PinnedConn,
	srcDB, srcSchema, srcTable, srcPK string,
	tgtDB, tgtSchema, tgtTable, tgtPK string,
	where string,
	chunkSize int,
) ([]pkBound, error) {
	openKeys := func(conn driver.PinnedConn, db, schema, tbl, pk string) (driver.RowStream, error) {
		d := conn.Dialect()
		q := fmt.Sprintf("SELECT %s FROM %s", d.QuoteIdent(pk), d.QuoteTable(db, schema, tbl))
		if where != "" {
			q += " WHERE " + where
		}
		q += " ORDER BY " + d.QuoteIdent(pk) + " ASC"
		return conn.Query(ctx, q)
	}
	sStream, err := openKeys(srcConn, srcDB, srcSchema, srcTable, srcPK)
	if err != nil {
		return nil, err
	}
	defer sStream.Close()
	tStream, err := openKeys(tgtConn, tgtDB, tgtSchema, tgtTable, tgtPK)
	if err != nil {
		return nil, err
	}
	defer tStream.Close()

	nextVal := func(st driver.RowStream) (any, bool, error) {
		for st.Next() {
			r, err := st.ScanRow(nil)
			if err != nil {
				return nil, false, err
			}
			if len(r) > 0 && r[0] != nil {
				return r[0], true, nil
			}
		}
		return nil, false, st.Err()
	}

	sv, hasS, err := nextVal(sStream)
	if err != nil {
		return nil, err
	}
	tv, hasT, err := nextVal(tStream)
	if err != nil {
		return nil, err
	}

	var bounds []pkBound
	var curStart, curEnd any
	inChunk := 0

	pushKey := func(k any) {
		if inChunk == 0 {
			curStart = k
		}
		curEnd = k
		inChunk++
		if inChunk >= chunkSize {
			bounds = append(bounds, pkBound{start: curStart, end: curEnd})
			inChunk = 0
		}
	}

	for hasS || hasT {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		switch {
		case hasS && !hasT:
			pushKey(sv)
			sv, hasS, err = nextVal(sStream)
			if err != nil {
				return nil, err
			}
		case !hasS && hasT:
			pushKey(tv)
			tv, hasT, err = nextVal(tStream)
			if err != nil {
				return nil, err
			}
		default:
			cmp := compareScalarValues(sv, tv)
			if cmp < 0 {
				pushKey(sv)
				sv, hasS, err = nextVal(sStream)
				if err != nil {
					return nil, err
				}
			} else if cmp > 0 {
				pushKey(tv)
				tv, hasT, err = nextVal(tStream)
				if err != nil {
					return nil, err
				}
			} else {
				pushKey(sv)
				sv, hasS, err = nextVal(sStream)
				if err != nil {
					return nil, err
				}
				tv, hasT, err = nextVal(tStream)
				if err != nil {
					return nil, err
				}
			}
		}
	}
	if inChunk > 0 {
		bounds = append(bounds, pkBound{start: curStart, end: curEnd})
	}
	return bounds, nil
}

func computeChunkHash(
	ctx context.Context,
	conn driver.PinnedConn,
	db, schema, table string,
	cols []string,
	pkCol, baseWhere string,
	lo, hi any,
) (int64, string, error) {
	d := conn.Dialect()
	quotedCols := make([]string, len(cols))
	for i, c := range cols {
		quotedCols[i] = d.QuoteIdent(c)
	}
	cond := buildRangeFilter(d, pkCol, baseWhere, lo, hi)
	q := fmt.Sprintf("SELECT %s FROM %s WHERE %s ORDER BY %s ASC",
		strings.Join(quotedCols, ", "),
		d.QuoteTable(db, schema, table),
		cond,
		d.QuoteIdent(pkCol),
	)
	st, err := conn.Query(ctx, q, lo, hi)
	if err != nil {
		return 0, "", err
	}
	defer st.Close()

	h := sha256.New()
	var count int64
	var lenBuf [8]byte
	for st.Next() {
		if err := ctx.Err(); err != nil {
			return 0, "", err
		}
		row, rErr := st.ScanRow(nil)
		if rErr != nil {
			return 0, "", rErr
		}
		count++
		for _, cell := range row {
			s := canonicalCellHashToken(cell)
			binary.LittleEndian.PutUint64(lenBuf[:], uint64(len(s)))
			h.Write(lenBuf[:])
			h.Write([]byte(s))
		}
		h.Write([]byte{0x1e})
	}
	if err := st.Err(); err != nil {
		return 0, "", err
	}
	return count, hex.EncodeToString(h.Sum(nil)), nil
}

// diffTableStreamingMerge performs an O(N + M) two-pointer ordered merge over source and target row streams.
func diffTableStreamingMerge(
	ctx context.Context,
	srcConn, tgtConn driver.PinnedConn,
	srcDB, srcSchema, srcTable string, srcCols, srcKeys []string,
	tgtDB, tgtSchema, tgtTable string, tgtCols, tgtKeys []string,
	srcWhere string, srcArgs []any,
	tgtOverride *rangeOverride,
	maxSamples int,
	cmpInserts, cmpUpdates, cmpDeletes bool,
	throttleEvery int,
	throttle time.Duration,
	summary *DataDiffTableSummary,
) error {
	tgtWhere := srcWhere
	tgtArgs := srcArgs
	if tgtOverride != nil {
		tgtWhere = tgtOverride.tgtWhere
		tgtArgs = tgtOverride.tgtArgs
	}

	openOrdered := func(conn driver.PinnedConn, db, schema, tbl string, cols, keys []string, where string, args []any) (driver.RowStream, error) {
		d := conn.Dialect()
		qCols := make([]string, len(cols))
		for i, c := range cols {
			qCols[i] = d.QuoteIdent(c)
		}
		qOrder := make([]string, len(keys))
		for i, k := range keys {
			qOrder[i] = d.QuoteIdent(k) + " ASC"
		}
		q := fmt.Sprintf("SELECT %s FROM %s", strings.Join(qCols, ", "), d.QuoteTable(db, schema, tbl))
		if where != "" {
			q += " WHERE " + where
		}
		q += " ORDER BY " + strings.Join(qOrder, ", ")
		return conn.Query(ctx, q, args...)
	}

	srcKeyIdx := locateColIndices(srcCols, srcKeys)
	tgtKeyIdx := locateColIndices(tgtCols, tgtKeys)

	sStream, err := openOrdered(srcConn, srcDB, srcSchema, srcTable, srcCols, srcKeys, srcWhere, srcArgs)
	if err != nil {
		return err
	}
	defer sStream.Close()

	tStream, err := openOrdered(tgtConn, tgtDB, tgtSchema, tgtTable, tgtCols, tgtKeys, tgtWhere, tgtArgs)
	if err != nil {
		return err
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

	sRow, hasS, err := nextRow(sStream)
	if err != nil {
		return err
	}
	tRow, hasT, err := nextRow(tStream)
	if err != nil {
		return err
	}

	processed := 0
	for hasS || hasT {
		if err := ctx.Err(); err != nil {
			return err
		}
		processed++
		if throttle > 0 && throttleEvery > 0 && processed%throttleEvery == 0 {
			if err := sleepCtx(ctx, throttle); err != nil {
				return err
			}
		}

		switch {
		case hasS && !hasT:
			if cmpInserts {
				summary.InsertCount++
				if len(summary.Samples) < maxSamples {
					summary.Samples = append(summary.Samples, DataDiffRowSample{
						Action:    "insert",
						Key:       extractKeyMap(srcCols, srcKeyIdx, sRow),
						SourceRow: buildBoundedRowMap(srcCols, sRow),
					})
				}
			}
			sRow, hasS, err = nextRow(sStream)
			if err != nil {
				return err
			}

		case !hasS && hasT:
			if cmpDeletes {
				summary.DeleteCount++
				if len(summary.Samples) < maxSamples {
					summary.Samples = append(summary.Samples, DataDiffRowSample{
						Action:    "delete",
						Key:       extractKeyMap(srcCols, tgtKeyIdx, tRow),
						TargetRow: buildBoundedRowMap(srcCols, tRow),
					})
				}
			}
			tRow, hasT, err = nextRow(tStream)
			if err != nil {
				return err
			}

		default:
			cmp := compareRowKeys(sRow, srcKeyIdx, tRow, tgtKeyIdx)
			if cmp < 0 {
				if cmpInserts {
					summary.InsertCount++
					if len(summary.Samples) < maxSamples {
						summary.Samples = append(summary.Samples, DataDiffRowSample{
							Action:    "insert",
							Key:       extractKeyMap(srcCols, srcKeyIdx, sRow),
							SourceRow: buildBoundedRowMap(srcCols, sRow),
						})
					}
				}
				sRow, hasS, err = nextRow(sStream)
				if err != nil {
					return err
				}
			} else if cmp > 0 {
				if cmpDeletes {
					summary.DeleteCount++
					if len(summary.Samples) < maxSamples {
						summary.Samples = append(summary.Samples, DataDiffRowSample{
							Action:    "delete",
							Key:       extractKeyMap(srcCols, tgtKeyIdx, tRow),
							TargetRow: buildBoundedRowMap(srcCols, tRow),
						})
					}
				}
				tRow, hasT, err = nextRow(tStream)
				if err != nil {
					return err
				}
			} else {
				changed := diffRowColumns(srcCols, sRow, tRow)
				if len(changed) == 0 {
					summary.SameCount++
				} else if cmpUpdates {
					summary.UpdateCount++
					if len(summary.Samples) < maxSamples {
						summary.Samples = append(summary.Samples, DataDiffRowSample{
							Action:         "update",
							Key:            extractKeyMap(srcCols, srcKeyIdx, sRow),
							SourceRow:      buildBoundedRowMap(srcCols, sRow),
							TargetRow:      buildBoundedRowMap(srcCols, tRow),
							ChangedColumns: changed,
						})
					}
				}
				sRow, hasS, err = nextRow(sStream)
				if err != nil {
					return err
				}
				tRow, hasT, err = nextRow(tStream)
				if err != nil {
					return err
				}
			}
		}
	}
	return nil
}

func locateColIndices(cols, keys []string) []int {
	idxMap := make(map[string]int, len(cols))
	for i, c := range cols {
		idxMap[strings.ToLower(c)] = i
	}
	out := make([]int, len(keys))
	for i, k := range keys {
		out[i] = idxMap[strings.ToLower(k)]
	}
	return out
}

func compareRowKeys(sRow []any, sIdx []int, tRow []any, tIdx []int) int {
	for i := range sIdx {
		var sv, tv any
		if sIdx[i] < len(sRow) {
			sv = sRow[sIdx[i]]
		}
		if tIdx[i] < len(tRow) {
			tv = tRow[tIdx[i]]
		}
		if c := compareScalarValues(sv, tv); c != 0 {
			return c
		}
	}
	return 0
}

// CompareScalarValues compares two normalized database cell values deterministically.
func CompareScalarValues(a, b any) int {
	return compareScalarValues(a, b)
}

func compareScalarValues(a, b any) int {
	if a == nil && b == nil {
		return 0
	}
	if a == nil {
		return -1
	}
	if b == nil {
		return 1
	}
	af, aNum := asFloat64(a)
	bf, bNum := asFloat64(b)
	if aNum && bNum {
		if af < bf {
			return -1
		}
		if af > bf {
			return 1
		}
		return 0
	}
	as := canonicalCellHashToken(a)
	bs := canonicalCellHashToken(b)
	return strings.Compare(as, bs)
}

// ValuesEqual reports whether two database cell values are semantically identical.
func ValuesEqual(a, b any) bool {
	if a == nil && b == nil {
		return true
	}
	if a == nil || b == nil {
		return false
	}
	af, aNum := asFloat64(a)
	bf, bNum := asFloat64(b)
	if aNum && bNum {
		if math.IsNaN(af) && math.IsNaN(bf) {
			return true
		}
		return math.Abs(af-bf) <= 1e-12
	}
	return canonicalCellHashToken(a) == canonicalCellHashToken(b)
}

func diffRowColumns(cols []string, sRow, tRow []any) []string {
	var changed []string
	n := min(len(cols), min(len(sRow), len(tRow)))
	for i := 0; i < n; i++ {
		if !ValuesEqual(sRow[i], tRow[i]) {
			changed = append(changed, cols[i])
		}
	}
	return changed
}

func canonicalCellHashToken(v any) string {
	if v == nil {
		return "\x00NULL"
	}
	switch x := v.(type) {
	case bool:
		if x {
			return "B:1"
		}
		return "B:0"
	case int:
		return "N:" + strconv.Itoa(x)
	case int64:
		return "N:" + strconv.FormatInt(x, 10)
	case float64:
		if x == math.Trunc(x) && !math.IsInf(x, 0) && !math.IsNaN(x) && math.Abs(x) < 1e15 {
			return "N:" + strconv.FormatInt(int64(x), 10)
		}
		return "N:" + strconv.FormatFloat(x, 'g', 15, 64)
	case []byte:
		return "X:" + hex.EncodeToString(x)
	case driver.LobRef:
		return fmt.Sprintf("L:%t:%d:%s", x.Binary, x.TotalBytes, x.Preview)
	case string:
		return "S:" + x
	default:
		return "S:" + fmt.Sprint(x)
	}
}

func asInt64(v any) (int64, bool) {
	switch x := v.(type) {
	case int:
		return int64(x), true
	case int32:
		return int64(x), true
	case int64:
		return x, true
	case float64:
		return int64(x), true
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64)
		return n, err == nil
	default:
		return 0, false
	}
}

func asFloat64(v any) (float64, bool) {
	switch x := v.(type) {
	case int:
		return float64(x), true
	case int32:
		return float64(x), true
	case int64:
		return float64(x), true
	case uint64:
		return float64(x), true
	case float32:
		return float64(x), true
	case float64:
		return x, true
	case bool:
		if x {
			return 1, true
		}
		return 0, true
	default:
		return 0, false
	}
}

func extractKeyMap(cols []string, keyIdx []int, row []any) map[string]any {
	m := make(map[string]any, len(keyIdx))
	for _, idx := range keyIdx {
		if idx < len(cols) && idx < len(row) {
			m[cols[idx]] = boundSampleCell(row[idx])
		}
	}
	return m
}

func buildBoundedRowMap(cols []string, row []any) map[string]any {
	m := make(map[string]any, len(cols))
	for i, c := range cols {
		if i < len(row) {
			m[c] = boundSampleCell(row[i])
		}
	}
	return m
}

func boundSampleCell(v any) any {
	switch x := v.(type) {
	case string:
		if len(x) > 512 {
			return trimUTF8Bytes(x, 512) + "..."
		}
		return x
	case []byte:
		if len(x) > 256 {
			return hex.EncodeToString(x[:256]) + "..."
		}
		return hex.EncodeToString(x)
	default:
		return v
	}
}

func sleepCtx(ctx context.Context, d time.Duration) error {
	if d <= 0 {
		return nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
