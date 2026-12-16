package driver

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/netx"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

const maxBlobUploadBytes = 64 * 1024 * 1024 // 64 MiB per cell upload

func autoSwitchBrowseDatabase(ctx context.Context, conn PinnedConn, dbName, schemaName string) error {
	if dbName == "" || strings.EqualFold(dbName, conn.DatabaseName()) || conn.InTransaction() {
		return nil
	}
	switch BaseSQLFamily(conn.Dialect().Engine()) {
	case "postgresql", "mssql", "clickhouse":
		return conn.UseDatabase(ctx, dbName, schemaName)
	case "mysql":
		if conn.DatabaseName() == "" {
			_ = conn.UseDatabase(ctx, dbName, "")
		}
	}
	return nil
}

// BrowseTable executes a parameterized paginated table browse with filters, sorting, and optional COUNT(*).
func BrowseTable(ctx context.Context, conn PinnedConn, spec DataBrowseSpec, reg CellRegistrar) (DataBrowseResult, error) {
	start := time.Now()
	d := conn.Dialect()
	if d == nil || conn.Introspector() == nil {
		return DataBrowseResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持关系表数据浏览")
	}
	dbName := spec.Database
	if dbName == "" {
		dbName = conn.DatabaseName()
	}
	schemaName := spec.Schema
	if schemaName == "" {
		schemaName = conn.SchemaName()
	}
	if err := autoSwitchBrowseDatabase(ctx, conn, dbName, schemaName); err != nil {
		return DataBrowseResult{}, err
	}
	if schemaName == "" {
		schemaName = conn.SchemaName()
	}

	limit := spec.Limit
	if limit <= 0 {
		limit = 200
	}
	if limit > 10000 {
		limit = 10000
	}
	offset := spec.Offset
	if offset < 0 {
		offset = 0
	}

	inspect, err := conn.Introspector().InspectObject(ctx, dbName, schemaName, "table", spec.Table)
	if err != nil {
		// Fall back to inspecting as view or materialized_view if not a table
		if vInspect, vErr := conn.Introspector().InspectObject(ctx, dbName, schemaName, "view", spec.Table); vErr == nil {
			inspect = vInspect
			err = nil
		} else if mvInspect, mvErr := conn.Introspector().InspectObject(ctx, dbName, schemaName, "materialized_view", spec.Table); mvErr == nil {
			inspect = mvInspect
			err = nil
		}
	}
	if err != nil {
		var fault *rpc.Fault
		isNotFoundOrCancelled := errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) ||
			(errors.As(err, &fault) && (fault.Code == "DB_NOT_FOUND" || fault.Code == "DB_QUERY_CANCELLED"))
		canFallback := !isNotFoundOrCancelled &&
			len(spec.Columns) == 0 &&
			len(spec.Filters) == 0 &&
			spec.FilterGroup == nil &&
			strings.TrimSpace(spec.WhereSQL) == "" &&
			len(spec.Sorts) == 0
		if !canFallback {
			return DataBrowseResult{}, err
		}
		// Restricted metadata privilege fallback: browse read-only via SELECT * and surface any real SELECT error.
		inspect = TableInspect{
			Database: dbName,
			Schema:   schemaName,
			Name:     spec.Table,
			Kind:     "view",
		}
	}

	colMeta := make(map[string]ColumnDef, len(inspect.Columns))
	for _, c := range inspect.Columns {
		colMeta[c.Name] = c
	}

	selectCols := spec.Columns
	if len(selectCols) == 0 {
		selectCols = make([]string, len(inspect.Columns))
		for i, c := range inspect.Columns {
			selectCols[i] = c.Name
		}
	} else {
		for _, c := range selectCols {
			if _, ok := colMeta[c]; !ok {
				return DataBrowseResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 中不存在列 %s", spec.Table, c))
			}
		}
	}

	quotedSelect := "*"
	if len(selectCols) > 0 {
		quotedSelect = strings.Join(quoteSlice(d, selectCols), ", ")
	}
	target := d.QuoteTable(dbName, schemaName, spec.Table)

	whereClause, args, err := buildWhereSQL(d, colMeta, spec.Filters, spec.FilterGroup, spec.WhereSQL)
	if err != nil {
		return DataBrowseResult{}, err
	}

	var orderClause string
	if len(spec.Sorts) > 0 {
		parts := make([]string, 0, len(spec.Sorts))
		for _, s := range spec.Sorts {
			if _, ok := colMeta[s.Column]; !ok {
				return DataBrowseResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("排序列 %s 不存在于表 %s", s.Column, spec.Table))
			}
			dir := "ASC"
			if strings.EqualFold(s.Direction, "desc") {
				dir = "DESC"
			}
			parts = append(parts, d.QuoteIdent(s.Column)+" "+dir)
		}
		orderClause = " ORDER BY " + strings.Join(parts, ", ")
	}

	// Fetch limit+1 rows to determine hasMore accurately without mandatory COUNT(*).
	fallbackOrder := ""
	if len(inspect.PrimaryKey) > 0 {
		fallbackOrder = d.QuoteIdent(inspect.PrimaryKey[0]) + " ASC"
	} else if len(selectCols) > 0 {
		fallbackOrder = d.QuoteIdent(selectCols[0]) + " ASC"
	}
	querySQL, queryArgs := BuildPaginatedSelectSQL(d, quotedSelect, target, whereClause, orderClause, fallbackOrder, args, limit+1, offset)

	usedOracleRownum := false
	stream, err := conn.Query(ctx, querySQL, queryArgs...)
	if err != nil && BaseSQLFamily(d.Engine()) == "oracle" && strings.Contains(strings.ToUpper(err.Error()), "ORA-00933") {
		innerSQL := fmt.Sprintf("SELECT %s FROM %s%s%s", quotedSelect, target, whereClause, orderClause)
		rownumSQL, rownumArgs := BuildOracleRownumSQL(d, innerSQL, args, limit+1, offset)
		if rStream, rErr := conn.Query(ctx, rownumSQL, rownumArgs...); rErr == nil {
			stream = rStream
			querySQL = rownumSQL
			usedOracleRownum = true
			err = nil
		} else {
			err = rErr
		}
	}
	if err != nil {
		return DataBrowseResult{}, err
	}
	streamClosed := false
	closeStream := func() {
		if !streamClosed {
			streamClosed = true
			_ = stream.Close()
		}
	}
	defer closeStream()

	cols := stream.Columns()
	dropRownumCol := false
	if usedOracleRownum && len(cols) > 0 && strings.EqualFold(cols[len(cols)-1].Name, "rd_rn") {
		dropRownumCol = true
		cols = cols[:len(cols)-1]
	}
	pkSet := make(map[string]bool, len(inspect.PrimaryKey))
	for _, pk := range inspect.PrimaryKey {
		pkSet[pk] = true
	}
	for i := range cols {
		if cm, ok := colMeta[cols[i].Name]; ok {
			cols[i].Table = spec.Table
			cols[i].Database = dbName
			cols[i].Schema = schemaName
			if cm.Type != "" {
				cols[i].DBType = cm.Type
			}
			if cm.CanonicalType != "" {
				cols[i].CanonicalType = cm.CanonicalType
			}
			cols[i].Nullable = cm.Nullable
			cols[i].PrimaryKey = pkSet[cols[i].Name]
			cols[i].AutoIncrement = cm.AutoIncrement
			cols[i].Binary = cols[i].CanonicalType == "binary"
		}
	}

	rows := make([][]any, 0, min(limit, 256))
	hasMore := false
	for stream.Next() {
		if len(rows) >= limit {
			hasMore = true
			break
		}
		row, err := stream.ScanRow(reg)
		if err != nil {
			return DataBrowseResult{}, err
		}
		if dropRownumCol && len(row) > len(cols) {
			row = row[:len(cols)]
		}
		rows = append(rows, row)
	}
	if err := stream.Err(); err != nil {
		return DataBrowseResult{}, err
	}
	// Explicitly close the primary row stream BEFORE issuing COUNT(*) on the same PinnedConn.
	closeStream()

	var totalRows *int64
	if spec.CountTotal {
		countSQL := fmt.Sprintf("SELECT COUNT(*) FROM %s%s", target, whereClause)
		cStream, cErr := conn.Query(ctx, countSQL, args...)
		if cErr == nil {
			if cStream.Next() {
				if r, sErr := cStream.ScanRow(nil); sErr == nil && len(r) == 1 {
					if n, ok := toInt64(r[0]); ok {
						totalRows = &n
					}
				}
			}
			_ = cStream.Close()
		}
	}

	pk := inspect.PrimaryKey
	if pk == nil {
		pk = []string{}
	}
	editable := !conn.ReadOnly() && inspect.Kind == "table" && len(pk) > 0

	return DataBrowseResult{
		Database:    dbName,
		Schema:      schemaName,
		Table:       spec.Table,
		Columns:     cols,
		PrimaryKey:  pk,
		Editable:    editable,
		Rows:        rows,
		Offset:      offset,
		Limit:       limit,
		HasMore:     hasMore,
		TotalRows:   totalRows,
		ElapsedMs:   time.Since(start).Milliseconds(),
		ExecutedSQL: querySQL,
	}, nil
}

// LookupFK fetches candidate parent rows for a foreign key column with optional keyword filtering.
func LookupFK(ctx context.Context, conn PinnedConn, spec LookupFKSpec, reg CellRegistrar) (LookupFKResult, error) {
	d := conn.Dialect()
	if d == nil || conn.Introspector() == nil {
		return LookupFKResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持外键参照查询")
	}
	dbName := spec.Database
	if dbName == "" {
		dbName = conn.DatabaseName()
	}
	schemaName := spec.Schema
	if schemaName == "" {
		schemaName = conn.SchemaName()
	}
	if err := autoSwitchBrowseDatabase(ctx, conn, dbName, schemaName); err != nil {
		return LookupFKResult{}, err
	}
	if schemaName == "" {
		schemaName = conn.SchemaName()
	}
	limit := spec.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 1000 {
		limit = 1000
	}
	offset := spec.Offset
	if offset < 0 {
		offset = 0
	}

	inspect, err := conn.Introspector().InspectObject(ctx, dbName, schemaName, "table", spec.RefTable)
	if err != nil {
		return LookupFKResult{}, err
	}
	colSet := make(map[string]bool, len(inspect.Columns))
	for _, c := range inspect.Columns {
		colSet[c.Name] = true
	}
	if !colSet[spec.RefColumn] {
		return LookupFKResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("参照表 %s 中不存在列 %s", spec.RefTable, spec.RefColumn))
	}

	cols := []string{spec.RefColumn}
	seen := map[string]bool{spec.RefColumn: true}
	for _, dc := range spec.DisplayColumns {
		if !seen[dc] && colSet[dc] {
			seen[dc] = true
			cols = append(cols, dc)
		}
	}

	target := d.QuoteTable(dbName, schemaName, spec.RefTable)
	var where string
	var args []any
	if q := strings.TrimSpace(spec.Search); q != "" {
		likeVal := "%" + q + "%"
		conds := make([]string, 0, len(cols))
		for _, c := range cols {
			args = append(args, likeVal)
			ph := d.Placeholder(len(args))
			switch BaseSQLFamily(d.Engine()) {
			case "postgresql":
				conds = append(conds, fmt.Sprintf("CAST(%s AS TEXT) ILIKE %s", d.QuoteIdent(c), ph))
			case "sqlite":
				conds = append(conds, fmt.Sprintf("CAST(%s AS TEXT) LIKE %s", d.QuoteIdent(c), ph))
			case "clickhouse":
				conds = append(conds, fmt.Sprintf("toString(%s) ILIKE %s", d.QuoteIdent(c), ph))
			case "mssql":
				conds = append(conds, fmt.Sprintf("CAST(%s AS NVARCHAR(MAX)) LIKE %s", d.QuoteIdent(c), ph))
			case "oracle", "dm":
				conds = append(conds, fmt.Sprintf("TO_CHAR(%s) LIKE %s", d.QuoteIdent(c), ph))
			default:
				conds = append(conds, fmt.Sprintf("CAST(%s AS CHAR) LIKE %s", d.QuoteIdent(c), ph))
			}
		}
		where = " WHERE " + strings.Join(conds, " OR ")
	}

	orderClause := " ORDER BY " + d.QuoteIdent(spec.RefColumn) + " ASC"
	querySQL, queryArgs := BuildPaginatedSelectSQL(d, strings.Join(quoteSlice(d, cols), ", "), target, where, orderClause, "", args, limit+1, offset)

	stream, err := conn.Query(ctx, querySQL, queryArgs...)
	if err != nil {
		return LookupFKResult{}, err
	}
	streamClosed := false
	closeStream := func() {
		if !streamClosed {
			streamClosed = true
			_ = stream.Close()
		}
	}
	defer closeStream()

	resCols := stream.Columns()
	rows := make([][]any, 0, min(limit, 64))
	hasMore := false
	for stream.Next() {
		if len(rows) >= limit {
			hasMore = true
			break
		}
		row, err := stream.ScanRow(reg)
		if err != nil {
			return LookupFKResult{}, err
		}
		rows = append(rows, row)
	}
	if err := stream.Err(); err != nil {
		return LookupFKResult{}, err
	}
	closeStream()
	return LookupFKResult{
		Columns: resCols,
		Rows:    rows,
		HasMore: hasMore,
	}, nil
}

// ApplyChanges previews or atomically applies parameterized inline INSERT/UPDATE/DELETE mutations.
func ApplyChanges(ctx context.Context, conn PinnedConn, spec DataApplySpec) (DataApplyResult, error) {
	start := time.Now()
	d := conn.Dialect()
	if d == nil || conn.Introspector() == nil {
		return DataApplyResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持内联表数据编辑")
	}
	if !spec.PreviewOnly && conn.ReadOnly() {
		return DataApplyResult{}, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截数据写入")
	}
	if len(spec.Changes) == 0 {
		return DataApplyResult{}, rpc.Error("BAD_PARAMS", "没有待提交的数据变更")
	}

	dbName := spec.Database
	if dbName == "" {
		dbName = conn.DatabaseName()
	}
	schemaName := spec.Schema
	if schemaName == "" {
		schemaName = conn.SchemaName()
	}

	inspect, err := conn.Introspector().InspectObject(ctx, dbName, schemaName, "table", spec.Table)
	if err != nil {
		return DataApplyResult{}, err
	}
	colSet := make(map[string]ColumnDef, len(inspect.Columns))
	for _, c := range inspect.Columns {
		colSet[c.Name] = c
	}
	target := d.QuoteTable(dbName, schemaName, spec.Table)

	type preparedOp struct {
		op         string
		sql        string
		args       []any
		previewSQL string
	}
	ops := make([]preparedOp, 0, len(spec.Changes))

	for idx, ch := range spec.Changes {
		values := make(map[string]any, len(ch.Values)+len(ch.BlobTokens)+len(ch.HexUpdates))
		for k, v := range ch.Values {
			if _, ok := colSet[k]; !ok {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("变更 #%d 引用了不存在的列 %s", idx+1, k))
			}
			if !isScalarBindable(v) {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("变更 #%d 的列 %s 包含无法直接绑定的非标量或大对象占位符，请通过二进制文件上传更新", idx+1, k))
			}
			values[k] = v
		}
		for colName, blobPath := range ch.BlobTokens {
			if _, ok := colSet[colName]; !ok {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("变更 #%d 的二进制文件引用了不存在的列 %s", idx+1, colName))
			}
			if spec.PreviewOnly {
				values[colName] = "<BLOB file>"
			} else {
				data, err := netx.ReadLocalFileBounded(blobPath, maxBlobUploadBytes)
				if err != nil {
					return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("读取列 %s 的本地二进制文件失败", colName))
				}
				values[colName] = data
			}
		}
		if ch.Op == "delete" && len(ch.HexUpdates) > 0 {
			return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("变更 #%d 的删除操作不允许携带 hexUpdates", idx+1))
		}
		for colName, hexRaw := range ch.HexUpdates {
			if _, ok := colSet[colName]; !ok {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("变更 #%d 的 Hex 更新引用了不存在的列 %s", idx+1, colName))
			}
			decoded, err := decodeEditableHex(hexRaw)
			if err != nil {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("变更 #%d 列 %s 的十六进制内容无效：%s", idx+1, colName, err.Error()))
			}
			values[colName] = decoded
		}

		switch ch.Op {
		case "insert":
			if len(values) == 0 {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("插入操作 #%d 未提供任何列值", idx+1))
			}
			cols := orderedKeys(inspect.Columns, values)
			placeholders := make([]string, len(cols))
			previewVals := make([]string, len(cols))
			args := make([]any, len(cols))
			for i, col := range cols {
				placeholders[i] = d.Placeholder(i + 1)
				args[i] = values[col]
				previewVals[i] = d.FormatLiteral(values[col])
			}
			qCols := strings.Join(quoteSlice(d, cols), ", ")
			sqlStr := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", target, qCols, strings.Join(placeholders, ", "))
			prevStr := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", target, qCols, strings.Join(previewVals, ", "))
			ops = append(ops, preparedOp{op: "insert", sql: sqlStr, args: args, previewSQL: prevStr})

		case "update":
			if len(values) == 0 {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("更新操作 #%d 未提供修改字段", idx+1))
			}
			match := buildRowMatchMap(ch.Key, ch.Original, values)
			if len(match) == 0 {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("更新操作 #%d 缺少主键或可用的标量定位条件", idx+1))
			}
			for k := range match {
				if _, ok := colSet[k]; !ok {
					return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("更新条件列 %s 不存在", k))
				}
			}
			setCols := orderedKeys(inspect.Columns, values)
			matchCols := orderedKeys(inspect.Columns, match)
			var args []any
			setParts := make([]string, len(setCols))
			prevSet := make([]string, len(setCols))
			for i, col := range setCols {
				args = append(args, values[col])
				setParts[i] = fmt.Sprintf("%s = %s", d.QuoteIdent(col), d.Placeholder(len(args)))
				prevSet[i] = fmt.Sprintf("%s = %s", d.QuoteIdent(col), d.FormatLiteral(values[col]))
			}
			whereParts, prevWhere, whereArgs := buildExactMatchWhere(d, matchCols, match, len(args))
			if len(whereParts) == 0 {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("更新操作 #%d 缺少有效的行定位条件", idx+1))
			}
			args = append(args, whereArgs...)
			sqlStr := fmt.Sprintf("UPDATE %s SET %s WHERE %s", target, strings.Join(setParts, ", "), strings.Join(whereParts, " AND "))
			prevStr := fmt.Sprintf("UPDATE %s SET %s WHERE %s", target, strings.Join(prevSet, ", "), strings.Join(prevWhere, " AND "))
			ops = append(ops, preparedOp{op: "update", sql: sqlStr, args: args, previewSQL: prevStr})

		case "delete":
			match := buildRowMatchMap(ch.Key, ch.Original, nil)
			if len(match) == 0 {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("删除操作 #%d 缺少主键或可用的标量定位条件", idx+1))
			}
			for k := range match {
				if _, ok := colSet[k]; !ok {
					return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("删除条件列 %s 不存在", k))
				}
			}
			matchCols := orderedKeys(inspect.Columns, match)
			whereParts, prevWhere, args := buildExactMatchWhere(d, matchCols, match, 0)
			if len(whereParts) == 0 {
				return DataApplyResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("删除操作 #%d 缺少有效的行定位条件", idx+1))
			}
			sqlStr := fmt.Sprintf("DELETE FROM %s WHERE %s", target, strings.Join(whereParts, " AND "))
			prevStr := fmt.Sprintf("DELETE FROM %s WHERE %s", target, strings.Join(prevWhere, " AND "))
			ops = append(ops, preparedOp{op: "delete", sql: sqlStr, args: args, previewSQL: prevStr})

		default:
			return DataApplyResult{}, rpc.Error("BAD_PARAMS", "不支持的数据变更操作类型")
		}
	}

	previewList := make([]string, len(ops))
	for i, op := range ops {
		previewList[i] = op.previewSQL
	}

	if spec.PreviewOnly {
		return DataApplyResult{
			OK:         true,
			PreviewSQL: previewList,
			ElapsedMs:  time.Since(start).Milliseconds(),
		}, nil
	}
	if !spec.Confirmed {
		return DataApplyResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "请确认数据变更影响范围后再提交写入")
	}

	useTx := true
	if spec.UseTransaction != nil {
		useTx = *spec.UseTransaction
	}
	startedOwnTx := false
	savepointName := ""
	if useTx && conn.Capabilities().Transactions {
		if conn.InTransaction() {
			if conn.Capabilities().Savepoints {
				savepointName = fmt.Sprintf("rd_apply_%d", time.Now().UnixNano())
				if err := conn.TxSavepoint(ctx, "create", savepointName); err != nil {
					return DataApplyResult{}, err
				}
			}
		} else {
			if err := conn.TxBegin(ctx, false, ""); err != nil {
				return DataApplyResult{}, err
			}
			startedOwnTx = true
		}
	}

	rollbackOnErr := func() {
		if savepointName != "" {
			_ = conn.TxSavepoint(context.Background(), "rollback", savepointName)
			_ = conn.TxSavepoint(context.Background(), "release", savepointName)
		} else if startedOwnTx {
			_ = conn.TxRollback(context.Background(), "")
		}
	}

	var inserted, updated, deleted int
	for _, op := range ops {
		affected, _, err := conn.Exec(ctx, op.sql, op.args...)
		if err != nil {
			rollbackOnErr()
			return DataApplyResult{}, err
		}
		if (op.op == "update" || op.op == "delete") && affected == 0 {
			rollbackOnErr()
			return DataApplyResult{}, rpc.Error("DB_ROW_CONFLICT", "目标行在编辑期间已被修改或删除（影响行数为 0），已回滚本次批量变更")
		}
		switch op.op {
		case "insert":
			inserted++
		case "update":
			updated++
		case "delete":
			deleted++
		}
	}

	if savepointName != "" {
		if err := conn.TxSavepoint(ctx, "release", savepointName); err != nil {
			return DataApplyResult{}, err
		}
	} else if startedOwnTx {
		if err := conn.TxCommit(ctx); err != nil {
			return DataApplyResult{}, err
		}
	}

	return DataApplyResult{
		OK:         true,
		PreviewSQL: previewList,
		Inserted:   inserted,
		Updated:    updated,
		Deleted:    deleted,
		ElapsedMs:  time.Since(start).Milliseconds(),
	}, nil
}

// BuildPaginatedSelectSQL generates a dialect-accurate parameterized paginated SELECT statement.
// MSSQL uses ORDER BY ... OFFSET @pN ROWS FETCH NEXT @pM ROWS ONLY.
// Oracle uses OFFSET :N ROWS FETCH NEXT :M ROWS ONLY.
// Other SQL dialects use LIMIT ... OFFSET ... .
func BuildPaginatedSelectSQL(d Dialect, quotedSelect, target, whereClause, orderClause, fallbackOrder string, baseArgs []any, limit, offset int) (string, []any) {
	if limit < 0 {
		limit = 0
	}
	if offset < 0 {
		offset = 0
	}
	queryArgs := append([]any(nil), baseArgs...)
	switch BaseSQLFamily(d.Engine()) {
	case "mssql":
		ord := orderClause
		if strings.TrimSpace(ord) == "" {
			if strings.TrimSpace(fallbackOrder) != "" {
				ord = " ORDER BY " + fallbackOrder
			} else {
				ord = " ORDER BY (SELECT NULL)"
			}
		}
		pOffset := d.Placeholder(len(queryArgs) + 1)
		pLimit := d.Placeholder(len(queryArgs) + 2)
		queryArgs = append(queryArgs, offset, limit)
		return fmt.Sprintf("SELECT %s FROM %s%s%s OFFSET %s ROWS FETCH NEXT %s ROWS ONLY",
			quotedSelect, target, whereClause, ord, pOffset, pLimit), queryArgs

	case "oracle":
		if offset == 0 {
			pLimit := d.Placeholder(len(queryArgs) + 1)
			queryArgs = append(queryArgs, limit)
			return fmt.Sprintf("SELECT %s FROM %s%s%s FETCH FIRST %s ROWS ONLY",
				quotedSelect, target, whereClause, orderClause, pLimit), queryArgs
		}
		pOffset := d.Placeholder(len(queryArgs) + 1)
		pLimit := d.Placeholder(len(queryArgs) + 2)
		queryArgs = append(queryArgs, offset, limit)
		return fmt.Sprintf("SELECT %s FROM %s%s%s OFFSET %s ROWS FETCH NEXT %s ROWS ONLY",
			quotedSelect, target, whereClause, orderClause, pOffset, pLimit), queryArgs

	default:
		return fmt.Sprintf("SELECT %s FROM %s%s%s LIMIT %d OFFSET %d",
			quotedSelect, target, whereClause, orderClause, limit, offset), queryArgs
	}
}

// BuildOracleRownumSQL builds a legacy Oracle 11g-compatible ROWNUM pagination wrapper.
func BuildOracleRownumSQL(d Dialect, innerSelect string, baseArgs []any, limit, offset int) (string, []any) {
	args := append([]any(nil), baseArgs...)
	endRow := offset + limit
	pEnd := d.Placeholder(len(args) + 1)
	pStart := d.Placeholder(len(args) + 2)
	args = append(args, endRow, offset)
	sqlText := fmt.Sprintf("SELECT * FROM (SELECT rd_inner.*, ROWNUM AS rd_rn FROM (%s) rd_inner WHERE ROWNUM <= %s) WHERE rd_rn > %s",
		innerSelect, pEnd, pStart)
	return sqlText, args
}

// DumpOptions configures pure-Go logical SQL dump behavior.
type DumpOptions struct {
	IncludeData      bool
	IncludeDDL       *bool
	ExtendedInsert   *bool
	IncludeViews     *bool
	IncludeRoutines  bool
	IncludeTriggers  bool
	IncludeEvents    bool
	IncludeSequences bool
}

// DumpSQL writes a pure-Go logical SQL dump (DDL + batched INSERTs) for selected tables to w.
func DumpSQL(ctx context.Context, conn PinnedConn, database, schema string, objects []string, w io.Writer, onProgress func(table string, rows int64, bytes int64)) (int, int64, error) {
	return DumpSQLWithOptions(ctx, conn, database, schema, objects, DumpOptions{IncludeData: true}, w, onProgress)
}

// DumpSQLWithOptions writes a pure-Go logical SQL dump to w, optionally omitting row INSERTs when opts.IncludeData is false.
func DumpSQLWithOptions(ctx context.Context, conn PinnedConn, database, schema string, objects []string, opts DumpOptions, w io.Writer, onProgress func(table string, rows int64, bytes int64)) (int, int64, error) {
	d := conn.Dialect()
	intro := conn.Introspector()
	if d == nil || intro == nil {
		return 0, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持逻辑 SQL 转储")
	}
	if database == "" {
		database = conn.DatabaseName()
	}
	if schema == "" {
		schema = conn.SchemaName()
	}
	includeDDL := true
	if opts.IncludeDDL != nil {
		includeDDL = *opts.IncludeDDL
	}
	extendedInsert := true
	if opts.ExtendedInsert != nil {
		extendedInsert = *opts.ExtendedInsert
	}
	if d.Engine() == "oracle" {
		// Standard Oracle INSERT INTO ... VALUES (...) is one row per statement across all versions.
		extendedInsert = false
	}

	var written int64
	writeStr := func(s string) error {
		n, err := io.WriteString(w, s)
		written += int64(n)
		return err
	}

	modeLabel := "schema+data"
	if !opts.IncludeData {
		modeLabel = "schema-only"
	} else if !includeDDL {
		modeLabel = "data-only"
	}
	header := fmt.Sprintf("-- RelayDock Logical SQL Dump\n-- Engine: %s\n-- Database: %s\n-- Mode: %s\n-- Generated: %s\n\n",
		d.Engine(), database, modeLabel, time.Now().UTC().Format(time.RFC3339))
	if err := writeStr(header); err != nil {
		return 0, written, err
	}

	dumpObjectKind := func(kind, label string) error {
		objs, _, _, err := intro.ListObjects(ctx, database, schema, kind, "", 2000, 0)
		if err != nil {
			return nil
		}
		for _, o := range objs {
			if err := ctx.Err(); err != nil {
				return err
			}
			ddl, dErr := intro.GetDDL(ctx, database, schema, kind, o.Name)
			if dErr != nil || strings.TrimSpace(ddl) == "" {
				continue
			}
			stmt := strings.TrimSpace(ddl)
			if !strings.HasSuffix(stmt, ";") {
				stmt += ";"
			}
			if err := writeStr(fmt.Sprintf("-- %s: %s\n%s\n\n", label, o.Name, stmt)); err != nil {
				return err
			}
		}
		return nil
	}

	// Dump sequences BEFORE tables (tables may reference sequence defaults).
	if includeDDL && opts.IncludeSequences && conn.Capabilities().Sequences {
		if err := dumpObjectKind("sequence", "Sequence"); err != nil {
			return 0, written, err
		}
	}

	// Determine target tables
	var tables []string
	if len(objects) > 0 {
		tables = append(tables, objects...)
	} else {
		summaries, _, _, err := intro.ListObjects(ctx, database, schema, "table", "", 10000, 0)
		if err != nil {
			return 0, written, err
		}
		for _, s := range summaries {
			tables = append(tables, s.Name)
		}
	}

	var totalRows int64
	for _, tblName := range tables {
		if err := ctx.Err(); err != nil {
			return len(tables), totalRows, err
		}
		if includeDDL {
			ddl, err := intro.GetDDL(ctx, database, schema, "table", tblName)
			if err == nil && strings.TrimSpace(ddl) != "" {
				if err := writeStr(fmt.Sprintf("-- Table: %s\n", tblName)); err != nil {
					return 0, totalRows, err
				}
				stmt := strings.TrimSpace(ddl)
				if !strings.HasSuffix(stmt, ";") {
					stmt += ";"
				}
				if err := writeStr(stmt + "\n\n"); err != nil {
					return 0, totalRows, err
				}
			}
		}

		if !opts.IncludeData {
			if onProgress != nil {
				onProgress(tblName, totalRows, written)
			}
			continue
		}

		target := d.QuoteTable(database, schema, tblName)
		stream, err := conn.Query(ctx, "SELECT * FROM "+target)
		if err != nil {
			return 0, totalRows, err
		}
		cols := stream.Columns()
		colNames := make([]string, len(cols))
		for i, c := range cols {
			colNames[i] = c.Name
		}
		quotedCols := strings.Join(quoteSlice(d, colNames), ", ")

		batchSize := 100
		if !extendedInsert {
			batchSize = 1
		}
		batch := make([]string, 0, batchSize)
		var tableRows int64

		flushBatch := func() error {
			if len(batch) == 0 {
				return nil
			}
			var stmt string
			if !extendedInsert || len(batch) == 1 {
				stmt = fmt.Sprintf("INSERT INTO %s (%s) VALUES %s;\n", target, quotedCols, batch[0])
			} else {
				stmt = fmt.Sprintf("INSERT INTO %s (%s) VALUES\n  %s;\n", target, quotedCols, strings.Join(batch, ",\n  "))
			}
			batch = batch[:0]
			return writeStr(stmt)
		}

		for stream.Next() {
			if err := ctx.Err(); err != nil {
				_ = stream.Close()
				return 0, totalRows, err
			}
			row, err := ScanStreamRowRaw(stream)
			if err != nil {
				_ = stream.Close()
				return 0, totalRows, err
			}
			lits := make([]string, len(row))
			for i, val := range row {
				lits[i] = d.FormatLiteral(val)
			}
			batch = append(batch, "("+strings.Join(lits, ", ")+")")
			tableRows++
			totalRows++
			if len(batch) >= batchSize {
				if err := flushBatch(); err != nil {
					_ = stream.Close()
					return 0, totalRows, err
				}
				if onProgress != nil {
					onProgress(tblName, totalRows, written)
				}
			}
		}
		streamErr := stream.Err()
		_ = stream.Close()
		if streamErr != nil {
			return 0, totalRows, streamErr
		}
		if err := flushBatch(); err != nil {
			return 0, totalRows, err
		}
		if tableRows > 0 {
			if err := writeStr("\n"); err != nil {
				return 0, totalRows, err
			}
		}
		if onProgress != nil {
			onProgress(tblName, totalRows, written)
		}
	}

	// Dump views & materialized views
	shouldDumpViews := len(objects) == 0
	if opts.IncludeViews != nil {
		shouldDumpViews = *opts.IncludeViews
	}
	if includeDDL && shouldDumpViews && conn.Capabilities().Views {
		if err := dumpObjectKind("view", "View"); err != nil {
			return len(tables), totalRows, err
		}
		if conn.Capabilities().MaterializedViews {
			if err := dumpObjectKind("materialized_view", "Materialized View"); err != nil {
				return len(tables), totalRows, err
			}
		}
	}

	// Dump functions & procedures
	if includeDDL && opts.IncludeRoutines && conn.Capabilities().Routines {
		if err := dumpObjectKind("function", "Function"); err != nil {
			return len(tables), totalRows, err
		}
		if err := dumpObjectKind("procedure", "Procedure"); err != nil {
			return len(tables), totalRows, err
		}
	}

	// Dump triggers (after tables & data so restore does not fire triggers on bulk inserts)
	if includeDDL && opts.IncludeTriggers && conn.Capabilities().Triggers {
		if err := dumpObjectKind("trigger", "Trigger"); err != nil {
			return len(tables), totalRows, err
		}
	}

	// Dump scheduled events
	if includeDDL && opts.IncludeEvents && conn.Capabilities().Events {
		if err := dumpObjectKind("event", "Event"); err != nil {
			return len(tables), totalRows, err
		}
	}

	return len(tables), totalRows, nil
}

const (
	maxFilterGroupDepth = 8
	maxFilterConditions = 128
)

func decodeEditableHex(raw string) ([]byte, error) {
	s := strings.TrimSpace(raw)
	if strings.HasPrefix(s, "0x") || strings.HasPrefix(s, "0X") || strings.HasPrefix(s, `\x`) || strings.HasPrefix(s, `\X`) {
		s = s[2:]
	}
	var cleaned strings.Builder
	cleaned.Grow(len(s))
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			continue
		}
		cleaned.WriteByte(ch)
	}
	hexStr := cleaned.String()
	if len(hexStr) > maxBlobUploadBytes*2 {
		return nil, fmt.Errorf("十六进制数据超出最大限制")
	}
	if len(hexStr)%2 != 0 {
		return nil, fmt.Errorf("十六进制字符长度必须为偶数")
	}
	if len(hexStr) == 0 {
		return []byte{}, nil
	}
	return hex.DecodeString(hexStr)
}

func buildSingleFilterCond(d Dialect, colMeta map[string]ColumnDef, f DataFilter, args *[]any) (string, error) {
	if _, ok := colMeta[f.Column]; !ok {
		return "", rpc.Error("BAD_PARAMS", fmt.Sprintf("筛选列 %s 不存在", f.Column))
	}
	col := d.QuoteIdent(f.Column)
	switch f.Operator {
	case "eq":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s = %s", col, d.Placeholder(len(*args))), nil
	case "neq":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s <> %s", col, d.Placeholder(len(*args))), nil
	case "gt":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s > %s", col, d.Placeholder(len(*args))), nil
	case "gte":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s >= %s", col, d.Placeholder(len(*args))), nil
	case "lt":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s < %s", col, d.Placeholder(len(*args))), nil
	case "lte":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s <= %s", col, d.Placeholder(len(*args))), nil
	case "like":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s LIKE %s", col, d.Placeholder(len(*args))), nil
	case "not_like":
		*args = append(*args, f.Value)
		return fmt.Sprintf("%s NOT LIKE %s", col, d.Placeholder(len(*args))), nil
	case "is_null":
		return fmt.Sprintf("%s IS NULL", col), nil
	case "is_not_null":
		return fmt.Sprintf("%s IS NOT NULL", col), nil
	case "in", "not_in":
		if len(f.Values) == 0 {
			return "", rpc.Error("BAD_PARAMS", "IN / NOT IN 筛选需要至少提供一个值")
		}
		phs := make([]string, len(f.Values))
		for j, v := range f.Values {
			*args = append(*args, v)
			phs[j] = d.Placeholder(len(*args))
		}
		op := "IN"
		if f.Operator == "not_in" {
			op = "NOT IN"
		}
		return fmt.Sprintf("%s %s (%s)", col, op, strings.Join(phs, ", ")), nil
	case "between":
		if len(f.Values) != 2 {
			return "", rpc.Error("BAD_PARAMS", "BETWEEN 筛选需要提供起止两个值")
		}
		*args = append(*args, f.Values[0])
		p1 := d.Placeholder(len(*args))
		*args = append(*args, f.Values[1])
		p2 := d.Placeholder(len(*args))
		return fmt.Sprintf("%s BETWEEN %s AND %s", col, p1, p2), nil
	default:
		return "", rpc.Error("BAD_PARAMS", "不支持的筛选运算符")
	}
}

func buildFilterGroupExpr(d Dialect, colMeta map[string]ColumnDef, grp *DataFilterGroup, args *[]any, depth int, count *int) (string, error) {
	if grp == nil || len(grp.Conditions) == 0 {
		return "", nil
	}
	if depth > maxFilterGroupDepth {
		return "", rpc.Error("BAD_PARAMS", fmt.Sprintf("嵌套筛选条件组层级超过安全限制（最多 %d 层）", maxFilterGroupDepth))
	}
	logic := strings.ToUpper(strings.TrimSpace(grp.Logic))
	if logic == "" {
		logic = "AND"
	}
	if logic != "AND" && logic != "OR" {
		return "", rpc.Error("BAD_PARAMS", "筛选条件组逻辑运算符仅支持 AND 或 OR")
	}
	var sub []string
	for _, node := range grp.Conditions {
		*count++
		if *count > maxFilterConditions {
			return "", rpc.Error("BAD_PARAMS", "筛选条件数量超出安全限制")
		}
		if node.Group != nil {
			expr, err := buildFilterGroupExpr(d, colMeta, node.Group, args, depth+1, count)
			if err != nil {
				return "", err
			}
			if expr != "" {
				sub = append(sub, "("+expr+")")
			}
		} else if node.Filter != nil {
			cond, err := buildSingleFilterCond(d, colMeta, *node.Filter, args)
			if err != nil {
				return "", err
			}
			sub = append(sub, cond)
		}
	}
	if len(sub) == 0 {
		return "", nil
	}
	return strings.Join(sub, " "+logic+" "), nil
}

func buildWhereSQL(d Dialect, colMeta map[string]ColumnDef, filters []DataFilter, filterGroup *DataFilterGroup, rawWhere string) (string, []any, error) {
	var parts []string
	var args []any

	if len(filters) > 0 {
		var flatParts []string
		for i, f := range filters {
			cond, err := buildSingleFilterCond(d, colMeta, f, &args)
			if err != nil {
				return "", nil, err
			}
			if i > 0 {
				logic := "AND"
				if strings.EqualFold(f.Logic, "OR") {
					logic = "OR"
				}
				flatParts = append(flatParts, logic+" "+cond)
			} else {
				flatParts = append(flatParts, cond)
			}
		}
		if len(flatParts) > 0 {
			if filterGroup != nil && len(filterGroup.Conditions) > 0 {
				parts = append(parts, "("+strings.Join(flatParts, " ")+")")
			} else {
				parts = append(parts, strings.Join(flatParts, " "))
			}
		}
	}

	if filterGroup != nil && len(filterGroup.Conditions) > 0 {
		cnt := 0
		grpExpr, err := buildFilterGroupExpr(d, colMeta, filterGroup, &args, 1, &cnt)
		if err != nil {
			return "", nil, err
		}
		if grpExpr != "" {
			if len(parts) > 0 {
				parts = append(parts, "AND ("+grpExpr+")")
			} else {
				parts = append(parts, grpExpr)
			}
		}
	}

	if rw := strings.TrimSpace(rawWhere); rw != "" {
		if !sqlutil.ValidateWhereClause(d.Engine(), rw) {
			return "", nil, rpc.Error("BAD_PARAMS", "自定义 WHERE 条件包含非法分句或写操作关键字")
		}
		if len(parts) > 0 {
			parts = append(parts, "AND ("+rw+")")
		} else {
			parts = append(parts, "("+rw+")")
		}
	}
	if len(parts) == 0 {
		return "", nil, nil
	}
	return " WHERE " + strings.Join(parts, " "), args, nil
}

// isScalarBindable returns true only for primitive SQL-bindable scalar values,
// excluding DbLobRef placeholders (decoded as map[string]any or LobRef) and composite objects.
func isScalarBindable(v any) bool {
	if v == nil {
		return true
	}
	switch v.(type) {
	case bool, string, []byte,
		int, int8, int16, int32, int64,
		uint, uint8, uint16, uint32, uint64,
		float32, float64:
		return true
	default:
		return false
	}
}

// buildRowMatchMap builds a safe scalar WHERE match map for UPDATE/DELETE:
//   - When ch.Key contains valid scalar values (primary key), it prioritizes ch.Key so
//     unmodified LOB/float/timestamp columns in ch.Original cannot break or fail SQL binding.
//   - For UPDATE (modifiedValues != nil), any scalar original value for columns actually being
//     modified is also retained for optimistic concurrency conflict detection (DB_ROW_CONFLICT).
//   - When ch.Key is empty (keyless table), all scalar entries in ch.Original are used.
//   - Non-scalar values (including DbLobRef map[string]any placeholders) are always filtered out.
func buildRowMatchMap(key, original, modifiedValues map[string]any) map[string]any {
	out := make(map[string]any, len(key)+len(original))
	hasKey := false
	for k, v := range key {
		if isScalarBindable(v) {
			out[k] = v
			hasKey = true
		}
	}
	if hasKey {
		for k, v := range original {
			if _, already := out[k]; already {
				continue
			}
			if _, modified := modifiedValues[k]; modified && isScalarBindable(v) {
				out[k] = v
			}
		}
		return out
	}
	for k, v := range original {
		if isScalarBindable(v) {
			out[k] = v
		}
	}
	return out
}

func orderedKeys(cols []ColumnDef, m map[string]any) []string {
	out := make([]string, 0, len(m))
	seen := make(map[string]bool, len(m))
	for _, c := range cols {
		if _, ok := m[c.Name]; ok {
			out = append(out, c.Name)
			seen[c.Name] = true
		}
	}
	for k := range m {
		if !seen[k] {
			out = append(out, k)
		}
	}
	return out
}

func buildExactMatchWhere(d Dialect, cols []string, match map[string]any, argOffset int) ([]string, []string, []any) {
	whereParts := make([]string, 0, len(cols))
	prevParts := make([]string, 0, len(cols))
	var args []any
	for _, col := range cols {
		v := match[col]
		if !isScalarBindable(v) {
			continue
		}
		if v == nil {
			whereParts = append(whereParts, d.QuoteIdent(col)+" IS NULL")
			prevParts = append(prevParts, d.QuoteIdent(col)+" IS NULL")
			continue
		}
		args = append(args, v)
		whereParts = append(whereParts, fmt.Sprintf("%s = %s", d.QuoteIdent(col), d.Placeholder(argOffset+len(args))))
		prevParts = append(prevParts, fmt.Sprintf("%s = %s", d.QuoteIdent(col), d.FormatLiteral(v)))
	}
	return whereParts, prevParts, args
}

func toInt64(v any) (int64, bool) {
	switch n := v.(type) {
	case int64:
		return n, true
	case int:
		return int64(n), true
	case float64:
		return int64(n), true
	default:
		return 0, false
	}
}
