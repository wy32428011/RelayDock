package bi

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	DefaultQueryLimit   = 5000
	MaxQueryLimit       = 20000
	DefaultTimeoutMs    = 15000
	MaxTimeoutMs        = 30000
	MaxResultFrameBytes = 1480 * 1024 // strictly < 1.5 MiB (1536 KiB) including RPC envelope overhead
	MaxPreAggScanRows   = 50000
)

// QueryDatasource executes a bounded, strictly read-only BI query across db_query, db_table, or local_file,
// applying SQL GROUP BY pushdown when eligible (with graceful in-memory fallback), safe calculated field
// expressions, filters, groupBy + aggregations, hard row limit (<= 20,000), timeout (<= 30,000ms),
// and < 1.5 MiB single-frame byte budgeting.
func (s *Service) QueryDatasource(ctx context.Context, params DatasourceQueryParams) (DatasourceQueryResult, error) {
	start := time.Now()

	// Merge optional saved datasource defaults.
	var savedSpec QuerySpec
	var savedFields []Field
	if strings.TrimSpace(params.DatasourceID) != "" {
		ds, err := s.store.GetDbBiDatasource(ctx, params.DatasourceID)
		if err != nil {
			return DatasourceQueryResult{}, err
		}
		decoded := datasourceFromState(ds)
		savedSpec = decoded.QuerySpec
		savedFields = decoded.Fields
		if strings.TrimSpace(params.SourceType) == "" {
			params.SourceType = decoded.SourceType
		}
		if strings.TrimSpace(params.ConnectionID) == "" {
			params.ConnectionID = decoded.ConnectionID
		}
		if strings.TrimSpace(params.Database) == "" {
			params.Database = savedSpec.Database
		}
		if strings.TrimSpace(params.Schema) == "" {
			params.Schema = savedSpec.Schema
		}
		if strings.TrimSpace(params.SQL) == "" {
			params.SQL = savedSpec.SQL
		}
		if strings.TrimSpace(params.Table) == "" {
			params.Table = savedSpec.Table
		}
		if len(params.Filters) == 0 && len(savedSpec.Filters) > 0 {
			params.Filters = savedSpec.Filters
		}
		if len(params.Aggregations) == 0 && len(savedSpec.Aggregations) > 0 {
			params.Aggregations = savedSpec.Aggregations
		}
		if len(params.GroupBy) == 0 && len(savedSpec.GroupBy) > 0 {
			params.GroupBy = savedSpec.GroupBy
		}
		if params.Limit <= 0 && savedSpec.Limit > 0 {
			params.Limit = savedSpec.Limit
		}
	}

	sourceType := strings.ToLower(strings.TrimSpace(params.SourceType))
	if !state.ValidDbBiSourceType(sourceType) {
		return DatasourceQueryResult{}, rpc.Error("BAD_PARAMS", "无效的 BI 数据源类型，仅支持 db_query/db_table/local_file")
	}

	mergedCalcFields := mergeCalculatedFields(savedFields, params.CalculatedFields)
	compiledCalc, err := compileCalculatedFields(mergedCalcFields)
	if err != nil {
		return DatasourceQueryResult{}, err
	}
	calcNameSet := make(map[string]bool, len(compiledCalc))
	for _, cf := range compiledCalc {
		calcNameSet[strings.ToLower(cf.field.Name)] = true
	}

	limit := params.Limit
	if limit <= 0 {
		limit = DefaultQueryLimit
	}
	if limit > MaxQueryLimit {
		limit = MaxQueryLimit
	}

	timeoutMs := params.TimeoutMs
	if timeoutMs <= 0 {
		timeoutMs = DefaultTimeoutMs
	}
	if timeoutMs > MaxTimeoutMs {
		timeoutMs = MaxTimeoutMs
	}

	qCtx, cancel := context.WithTimeout(ctx, time.Duration(timeoutMs)*time.Millisecond)
	defer cancel()

	hasPostAgg := len(params.GroupBy) > 0 || len(params.Aggregations) > 0
	hasPostFilter := len(params.Filters) > 0

	// Determine whether filters, groupBy, or aggregations depend on any calculated field.
	var rawFilters, calcFilters []Filter
	for _, f := range params.Filters {
		if calcNameSet[strings.ToLower(strings.TrimSpace(f.Field))] {
			calcFilters = append(calcFilters, f)
		} else {
			rawFilters = append(rawFilters, f)
		}
	}
	aggUsesCalc := false
	for _, g := range params.GroupBy {
		if calcNameSet[strings.ToLower(strings.TrimSpace(g))] {
			aggUsesCalc = true
			break
		}
	}
	if !aggUsesCalc {
		for _, a := range params.Aggregations {
			if calcNameSet[strings.ToLower(strings.TrimSpace(a.Field))] {
				aggUsesCalc = true
				break
			}
		}
	}
	dependsOnCalc := aggUsesCalc || len(calcFilters) > 0

	pushdownEnabled := params.PushdownGroupBy == nil || *params.PushdownGroupBy
	canPushdown := pushdownEnabled && hasPostAgg && !dependsOnCalc &&
		(sourceType == state.DbBiSourceTypeQuery || sourceType == state.DbBiSourceTypeTable)

	var (
		cols             []driver.QueryColumn
		rows             [][]any
		truncated        bool
		pushedDown       bool
		totalRowsScanned *int64
	)

	if canPushdown {
		pCols, pRows, pTrunc, ok, fatalErr := s.tryPushdownGroupBy(qCtx, sourceType, params, limit)
		if fatalErr != nil {
			return DatasourceQueryResult{}, fatalErr
		}
		if ok {
			cols = pCols
			rows = pRows
			truncated = pTrunc
			pushedDown = true
			if len(compiledCalc) > 0 {
				cols, rows = applyCalculatedFields(cols, rows, compiledCalc, true)
			}
		}
	}

	if !pushedDown {
		switch sourceType {
		case state.DbBiSourceTypeQuery:
			cols, rows, truncated, err = s.queryDBSQL(qCtx, params, limit, hasPostFilter || hasPostAgg)
		case state.DbBiSourceTypeTable:
			tableParams := params
			tableParams.Filters = rawFilters
			cols, rows, truncated, err = s.queryDBTable(qCtx, tableParams, limit, hasPostAgg || len(calcFilters) > 0)
		case state.DbBiSourceTypeLocalFile:
			cols, rows, truncated, err = queryLocalFile(qCtx, params, savedSpec, limit, hasPostFilter || hasPostAgg)
		}
		if err != nil {
			return DatasourceQueryResult{}, err
		}

		scanned := int64(len(rows))
		totalRowsScanned = &scanned

		// Apply in-memory raw-column filters (for db_query, local_file, or any residual filters).
		if len(rawFilters) > 0 && sourceType != state.DbBiSourceTypeTable {
			rows, err = applyFiltersInMemory(cols, rows, rawFilters)
			if err != nil {
				return DatasourceQueryResult{}, err
			}
		}

		// Compute calculated fields before aggregation when no aggregation is requested OR when
		// aggregation/filters reference calculated fields.
		calcAppliedBeforeAgg := false
		if len(compiledCalc) > 0 && (!hasPostAgg || dependsOnCalc) {
			cols, rows = applyCalculatedFields(cols, rows, compiledCalc, false)
			calcAppliedBeforeAgg = true
		}

		if len(calcFilters) > 0 {
			rows, err = applyFiltersInMemory(cols, rows, calcFilters)
			if err != nil {
				return DatasourceQueryResult{}, err
			}
		}

		// Apply groupBy + aggregations in memory.
		if hasPostAgg {
			cols, rows, err = applyGroupAndAggregations(sourceType, cols, rows, params.GroupBy, params.Aggregations)
			if err != nil {
				return DatasourceQueryResult{}, err
			}
		}

		// Evaluate any post-aggregation calculated fields referencing aggregated columns.
		if len(compiledCalc) > 0 && !calcAppliedBeforeAgg {
			cols, rows = applyCalculatedFields(cols, rows, compiledCalc, true)
		}
	}

	// Enforce hard row limit.
	if len(rows) > limit {
		rows = rows[:limit]
		truncated = true
	}

	// Enforce strict < 1.5 MiB single-frame byte budget.
	rows, byteTrunc := enforceFrameBudget(cols, rows, MaxResultFrameBytes)
	if byteTrunc {
		truncated = true
	}

	if cols == nil {
		cols = []driver.QueryColumn{}
	}
	if rows == nil {
		rows = [][]any{}
	}

	return DatasourceQueryResult{
		Columns:          cols,
		Rows:             rows,
		Truncated:        truncated,
		ElapsedMs:        time.Since(start).Milliseconds(),
		PushedDown:       pushedDown,
		TotalRowsScanned: totalRowsScanned,
	}, nil
}

func (s *Service) queryDBSQL(ctx context.Context, params DatasourceQueryParams, limit int, needPostProc bool) ([]driver.QueryColumn, [][]any, bool, error) {
	connID := strings.TrimSpace(params.ConnectionID)
	if connID == "" {
		return nil, nil, false, rpc.Error("BAD_PARAMS", "db_query 数据源必须指定 connectionId")
	}
	metaConn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, nil, false, err
	}
	if !isSupportedSQLEngine(metaConn.Engine) {
		return nil, nil, false, rpc.Error("DB_ENGINE_UNSUPPORTED", "BI SQL 查询仅支持关系型 SQL 数据库引擎")
	}

	// STRICT read-only lexical check BEFORE opening connection or executing anything.
	stmtSQL, err := ValidateReadOnlySQL(metaConn.Engine, params.SQL)
	if err != nil {
		return nil, nil, false, err
	}

	conn, err := s.openReadOnlyPinned(ctx, connID, params.Database, params.Schema)
	if err != nil {
		return nil, nil, false, err
	}
	defer conn.Close()

	stream, err := conn.Query(ctx, stmtSQL)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, nil, false, rpc.Error("DB_TIMEOUT", "BI 只读查询执行超时")
		}
		return nil, nil, false, err
	}
	defer stream.Close()

	scanLimit := limit
	if needPostProc && scanLimit < MaxPreAggScanRows {
		scanLimit = MaxPreAggScanRows
	}
	return readRowStreamBounded(ctx, stream, scanLimit)
}

func (s *Service) queryDBTable(ctx context.Context, params DatasourceQueryParams, limit int, hasPostAgg bool) ([]driver.QueryColumn, [][]any, bool, error) {
	connID := strings.TrimSpace(params.ConnectionID)
	tableName := strings.TrimSpace(params.Table)
	if connID == "" || tableName == "" {
		return nil, nil, false, rpc.Error("BAD_PARAMS", "db_table 数据源必须指定 connectionId 与 table")
	}
	metaConn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, nil, false, err
	}
	if !isSupportedSQLEngine(metaConn.Engine) {
		return nil, nil, false, rpc.Error("DB_ENGINE_UNSUPPORTED", "BI 数据表查询仅支持关系型 SQL 数据库引擎")
	}

	conn, err := s.openReadOnlyPinned(ctx, connID, params.Database, params.Schema)
	if err != nil {
		return nil, nil, false, err
	}
	defer conn.Close()

	d := conn.Dialect()
	intro := conn.Introspector()
	if d == nil || intro == nil {
		return nil, nil, false, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库驱动不支持元数据内省")
	}
	dbName := firstNonEmpty(params.Database, conn.DatabaseName())
	schemaName := firstNonEmpty(params.Schema, conn.SchemaName())

	inspect, err := intro.InspectObject(ctx, dbName, schemaName, "table", tableName)
	if err != nil {
		if vInspect, vErr := intro.InspectObject(ctx, dbName, schemaName, "view", tableName); vErr == nil {
			inspect = vInspect
		} else {
			return nil, nil, false, err
		}
	}

	colByLower := make(map[string]driver.ColumnDef, len(inspect.Columns))
	quotedCols := make([]string, 0, len(inspect.Columns))
	for _, c := range inspect.Columns {
		colByLower[strings.ToLower(c.Name)] = c
		quotedCols = append(quotedCols, d.QuoteIdent(c.Name))
	}
	selectList := "*"
	if len(quotedCols) > 0 {
		selectList = strings.Join(quotedCols, ", ")
	}

	whereSQL, args, err := buildParameterizedWhereSQL(d, colByLower, params.Filters)
	if err != nil {
		return nil, nil, false, err
	}

	scanLimit := limit
	if hasPostAgg && scanLimit < MaxPreAggScanRows {
		scanLimit = MaxPreAggScanRows
	}

	target := d.QuoteTable(dbName, schemaName, inspect.Name)
	fallbackOrder := ""
	if len(inspect.PrimaryKey) > 0 {
		fallbackOrder = d.QuoteIdent(inspect.PrimaryKey[0]) + " ASC"
	} else if len(inspect.Columns) > 0 {
		fallbackOrder = d.QuoteIdent(inspect.Columns[0].Name) + " ASC"
	}

	querySQL, queryArgs := driver.BuildPaginatedSelectSQL(d, selectList, target, whereSQL, "", fallbackOrder, args, scanLimit+1, 0)
	stream, err := conn.Query(ctx, querySQL, queryArgs...)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, nil, false, rpc.Error("DB_TIMEOUT", "BI 表数据查询超时")
		}
		return nil, nil, false, err
	}
	defer stream.Close()

	cols, rows, truncated, err := readRowStreamBounded(ctx, stream, scanLimit)
	if err != nil {
		return nil, nil, false, err
	}
	// Enrich columns with inspected canonical metadata.
	for i := range cols {
		if cm, ok := colByLower[strings.ToLower(cols[i].Name)]; ok {
			if cm.Type != "" {
				cols[i].DBType = cm.Type
			}
			if cm.CanonicalType != "" {
				cols[i].CanonicalType = cm.CanonicalType
			}
			cols[i].Nullable = cm.Nullable
		}
	}
	return cols, rows, truncated, nil
}

func queryLocalFile(ctx context.Context, params DatasourceQueryParams, spec QuerySpec, limit int, needPostProc bool) ([]driver.QueryColumn, [][]any, bool, error) {
	filePath := strings.TrimSpace(params.FileToken)
	if filePath == "" {
		return nil, nil, false, rpc.Error("BAD_PARAMS", "local_file 数据源必须提供已授权的本地文件 fileToken")
	}

	reader, _, _, _, _, err := ioengine.OpenTableReader(filePath, ioengine.ReaderOptions{
		Format:    spec.FileFormat,
		Delimiter: spec.Delimiter,
		Sheet:     spec.Sheet,
		HasHeader: spec.HasHeader,
	})
	if err != nil {
		return nil, nil, false, err
	}
	defer reader.Close()

	colNames := reader.Columns()
	scanLimit := limit
	if needPostProc && scanLimit < MaxPreAggScanRows {
		scanLimit = MaxPreAggScanRows
	}

	rows := make([][]any, 0, min(scanLimit, 256))
	truncated := false
	for {
		if err := ctx.Err(); err != nil {
			return nil, nil, false, rpc.Error("DB_TIMEOUT", "读取本地数据文件超时或已取消")
		}
		row, rErr := reader.Next()
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			return nil, nil, false, rErr
		}
		if len(rows) >= scanLimit {
			truncated = true
			break
		}
		// Coerce numeric strings in CSV/TSV/XLSX where appropriate while keeping raw values intact.
		rows = append(rows, row)
	}

	cols := inferFileColumns(colNames, rows)
	// Convert numeric columns to float64/int64 for clean JSON chart plotting.
	for colIdx, c := range cols {
		if c.CanonicalType != "int" && c.CanonicalType != "float" && c.CanonicalType != "bool" {
			continue
		}
		for rIdx := range rows {
			if colIdx >= len(rows[rIdx]) || rows[rIdx][colIdx] == nil {
				continue
			}
			s, ok := rows[rIdx][colIdx].(string)
			if !ok {
				continue
			}
			trimmed := strings.TrimSpace(s)
			if trimmed == "" {
				rows[rIdx][colIdx] = nil
				continue
			}
			switch c.CanonicalType {
			case "int":
				if iv, pErr := strconv.ParseInt(trimmed, 10, 64); pErr == nil {
					rows[rIdx][colIdx] = iv
				}
			case "float":
				if fv, pErr := strconv.ParseFloat(trimmed, 64); pErr == nil && !math.IsNaN(fv) && !math.IsInf(fv, 0) {
					rows[rIdx][colIdx] = fv
				}
			case "bool":
				if bv, pErr := strconv.ParseBool(strings.ToLower(trimmed)); pErr == nil {
					rows[rIdx][colIdx] = bv
				}
			}
		}
	}

	return cols, rows, truncated, nil
}

func inferFileColumns(names []string, rows [][]any) []driver.QueryColumn {
	cols := make([]driver.QueryColumn, len(names))
	sampleMax := min(len(rows), 200)
	for i, name := range names {
		allInt := true
		allFloat := true
		allBool := true
		seenNonEmpty := false
		for r := 0; r < sampleMax; r++ {
			if i >= len(rows[r]) || rows[r][i] == nil {
				continue
			}
			switch v := rows[r][i].(type) {
			case int, int64:
				seenNonEmpty = true
				allBool = false
			case float64:
				seenNonEmpty = true
				allBool = false
				if math.Trunc(v) != v {
					allInt = false
				}
			case bool:
				seenNonEmpty = true
				allInt = false
				allFloat = false
			case string:
				t := strings.TrimSpace(v)
				if t == "" {
					continue
				}
				seenNonEmpty = true
				if _, err := strconv.ParseInt(t, 10, 64); err != nil {
					allInt = false
				}
				if _, err := strconv.ParseFloat(t, 64); err != nil {
					allFloat = false
				}
				low := strings.ToLower(t)
				if low != "true" && low != "false" {
					allBool = false
				}
			default:
				seenNonEmpty = true
				allInt = false
				allFloat = false
				allBool = false
			}
		}
		canon := "string"
		dbType := "TEXT"
		if seenNonEmpty {
			switch {
			case allInt:
				canon = "int"
				dbType = "BIGINT"
			case allFloat:
				canon = "float"
				dbType = "DOUBLE"
			case allBool:
				canon = "bool"
				dbType = "BOOLEAN"
			}
		}
		cols[i] = driver.QueryColumn{
			Name:          name,
			DBType:        dbType,
			CanonicalType: canon,
			Nullable:      true,
		}
	}
	return cols
}

func readRowStreamBounded(ctx context.Context, stream driver.RowStream, limit int) ([]driver.QueryColumn, [][]any, bool, error) {
	cols := stream.Columns()
	for i := range cols {
		if strings.TrimSpace(cols[i].CanonicalType) == "" {
			cols[i].CanonicalType = driver.MapCanonicalTypeCommon(cols[i].DBType)
		}
	}
	rows := make([][]any, 0, min(limit, 256))
	truncated := false
	for stream.Next() {
		if err := ctx.Err(); err != nil {
			return nil, nil, false, rpc.Error("DB_TIMEOUT", "BI 只读查询执行超时或已取消")
		}
		if len(rows) >= limit {
			truncated = true
			break
		}
		row, err := stream.ScanRow(nil)
		if err != nil {
			return nil, nil, false, err
		}
		rows = append(rows, row)
	}
	if err := stream.Err(); err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, nil, false, rpc.Error("DB_TIMEOUT", "BI 只读查询执行超时")
		}
		return nil, nil, false, err
	}
	return cols, rows, truncated, nil
}

// buildParameterizedWhereSQL builds safe parameterized SQL WHERE predicates for db_table queries.
func buildParameterizedWhereSQL(d driver.Dialect, colByLower map[string]driver.ColumnDef, filters []Filter) (string, []any, error) {
	if len(filters) == 0 {
		return "", nil, nil
	}
	var clauses []string
	var args []any
	argIdx := 1
	nextPlaceholder := func() string {
		p := d.Placeholder(argIdx)
		argIdx++
		return p
	}

	for _, f := range filters {
		colDef, ok := colByLower[strings.ToLower(strings.TrimSpace(f.Field))]
		if !ok {
			return "", nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("筛选字段 %s 不存在于目标表中", f.Field))
		}
		qCol := d.QuoteIdent(colDef.Name)
		op := normalizeFilterOp(f.Operator)
		switch op {
		case "eq":
			clauses = append(clauses, fmt.Sprintf("%s = %s", qCol, nextPlaceholder()))
			args = append(args, f.Value)
		case "neq":
			clauses = append(clauses, fmt.Sprintf("%s <> %s", qCol, nextPlaceholder()))
			args = append(args, f.Value)
		case "gt":
			clauses = append(clauses, fmt.Sprintf("%s > %s", qCol, nextPlaceholder()))
			args = append(args, f.Value)
		case "gte":
			clauses = append(clauses, fmt.Sprintf("%s >= %s", qCol, nextPlaceholder()))
			args = append(args, f.Value)
		case "lt":
			clauses = append(clauses, fmt.Sprintf("%s < %s", qCol, nextPlaceholder()))
			args = append(args, f.Value)
		case "lte":
			clauses = append(clauses, fmt.Sprintf("%s <= %s", qCol, nextPlaceholder()))
			args = append(args, f.Value)
		case "contains":
			clauses = append(clauses, fmt.Sprintf("%s LIKE %s", qCol, nextPlaceholder()))
			args = append(args, "%"+fmt.Sprint(f.Value)+"%")
		case "in", "not_in":
			vals := f.Values
			if len(vals) == 0 && f.Value != nil {
				vals = []any{f.Value}
			}
			if len(vals) == 0 {
				if op == "in" {
					clauses = append(clauses, "1 = 0")
				}
				continue
			}
			phs := make([]string, len(vals))
			for i, v := range vals {
				phs[i] = nextPlaceholder()
				args = append(args, v)
			}
			kw := "IN"
			if op == "not_in" {
				kw = "NOT IN"
			}
			clauses = append(clauses, fmt.Sprintf("%s %s (%s)", qCol, kw, strings.Join(phs, ", ")))
		case "between":
			if len(f.Values) < 2 {
				return "", nil, rpc.Error("BAD_PARAMS", "between 筛选条件需要提供两个边界值")
			}
			p1 := nextPlaceholder()
			p2 := nextPlaceholder()
			clauses = append(clauses, fmt.Sprintf("%s BETWEEN %s AND %s", qCol, p1, p2))
			args = append(args, f.Values[0], f.Values[1])
		case "is_null":
			clauses = append(clauses, fmt.Sprintf("%s IS NULL", qCol))
		case "is_not_null":
			clauses = append(clauses, fmt.Sprintf("%s IS NOT NULL", qCol))
		default:
			return "", nil, rpc.Error("BAD_PARAMS", "不支持的 BI 筛选运算符："+f.Operator)
		}
	}
	if len(clauses) == 0 {
		return "", nil, nil
	}
	return " WHERE " + strings.Join(clauses, " AND "), args, nil
}

func normalizeFilterOp(op string) string {
	switch strings.ToLower(strings.TrimSpace(op)) {
	case "eq", "=":
		return "eq"
	case "neq", "!=", "<>":
		return "neq"
	case "gt", ">":
		return "gt"
	case "gte", ">=":
		return "gte"
	case "lt", "<":
		return "lt"
	case "lte", "<=":
		return "lte"
	case "contains":
		return "contains"
	case "in":
		return "in"
	case "not_in":
		return "not_in"
	case "between":
		return "between"
	case "is_null":
		return "is_null"
	case "is_not_null":
		return "is_not_null"
	default:
		return strings.ToLower(strings.TrimSpace(op))
	}
}

func applyFiltersInMemory(cols []driver.QueryColumn, rows [][]any, filters []Filter) ([][]any, error) {
	colIdx := make(map[string]int, len(cols))
	for i, c := range cols {
		colIdx[strings.ToLower(c.Name)] = i
	}
	type compiledFilter struct {
		idx    int
		op     string
		value  any
		values []any
	}
	compiled := make([]compiledFilter, 0, len(filters))
	for _, f := range filters {
		idx, ok := colIdx[strings.ToLower(strings.TrimSpace(f.Field))]
		if !ok {
			return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("筛选字段 %s 不存在于查询结果列中", f.Field))
		}
		op := normalizeFilterOp(f.Operator)
		switch op {
		case "eq", "neq", "gt", "gte", "lt", "lte", "contains", "in", "not_in", "between", "is_null", "is_not_null":
		default:
			return nil, rpc.Error("BAD_PARAMS", "不支持的 BI 筛选运算符："+f.Operator)
		}
		compiled = append(compiled, compiledFilter{idx: idx, op: op, value: f.Value, values: f.Values})
	}

	out := make([][]any, 0, len(rows))
	for _, row := range rows {
		matched := true
		for _, cf := range compiled {
			var cell any
			if cf.idx < len(row) {
				cell = row[cf.idx]
			}
			if !evalFilter(cell, cf.op, cf.value, cf.values) {
				matched = false
				break
			}
		}
		if matched {
			out = append(out, row)
		}
	}
	return out, nil
}

func evalFilter(cell any, op string, val any, vals []any) bool {
	isNull := cell == nil
	switch op {
	case "is_null":
		return isNull
	case "is_not_null":
		return !isNull
	}
	if isNull {
		return false
	}
	switch op {
	case "eq":
		return compareScalar(cell, val) == 0
	case "neq":
		return compareScalar(cell, val) != 0
	case "gt":
		return compareScalar(cell, val) > 0
	case "gte":
		return compareScalar(cell, val) >= 0
	case "lt":
		return compareScalar(cell, val) < 0
	case "lte":
		return compareScalar(cell, val) <= 0
	case "contains":
		return strings.Contains(strings.ToLower(scalarToString(cell)), strings.ToLower(scalarToString(val)))
	case "in":
		list := vals
		if len(list) == 0 && val != nil {
			list = []any{val}
		}
		for _, item := range list {
			if compareScalar(cell, item) == 0 {
				return true
			}
		}
		return false
	case "not_in":
		list := vals
		if len(list) == 0 && val != nil {
			list = []any{val}
		}
		for _, item := range list {
			if compareScalar(cell, item) == 0 {
				return false
			}
		}
		return true
	case "between":
		if len(vals) < 2 {
			return false
		}
		return compareScalar(cell, vals[0]) >= 0 && compareScalar(cell, vals[1]) <= 0
	default:
		return false
	}
}

func compareScalar(a, b any) int {
	if fa, okA := toFloat64(a); okA {
		if fb, okB := toFloat64(b); okB {
			switch {
			case fa < fb:
				return -1
			case fa > fb:
				return 1
			default:
				return 0
			}
		}
	}
	sa := scalarToString(a)
	sb := scalarToString(b)
	return strings.Compare(sa, sb)
}

func toFloat64(v any) (float64, bool) {
	switch x := v.(type) {
	case int:
		return float64(x), true
	case int8:
		return float64(x), true
	case int16:
		return float64(x), true
	case int32:
		return float64(x), true
	case int64:
		return float64(x), true
	case uint:
		return float64(x), true
	case uint64:
		return float64(x), true
	case float32:
		return float64(x), !math.IsNaN(float64(x)) && !math.IsInf(float64(x), 0)
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	case json.Number:
		f, err := x.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	default:
		return 0, false
	}
}

func scalarToString(v any) string {
	if v == nil {
		return ""
	}
	switch x := v.(type) {
	case string:
		return x
	default:
		return fmt.Sprint(x)
	}
}

func applyGroupAndAggregations(sourceType string, cols []driver.QueryColumn, rows [][]any, groupBy []string, aggs []Aggregation) ([]driver.QueryColumn, [][]any, error) {
	colIdx := make(map[string]int, len(cols))
	for i, c := range cols {
		colIdx[strings.ToLower(c.Name)] = i
	}

	groupIdxs := make([]int, 0, len(groupBy))
	for _, g := range groupBy {
		idx, ok := colIdx[strings.ToLower(strings.TrimSpace(g))]
		if !ok {
			return nil, nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("分组字段 %s 不存在于查询结果列中", g))
		}
		groupIdxs = append(groupIdxs, idx)
	}

	type resolvedAgg struct {
		op          string
		colIdx      int // -1 for count(*)
		alias       string
		passThrough bool // true if db_query already aggregated into alias column
	}
	resolved := make([]resolvedAgg, 0, len(aggs))
	for _, a := range aggs {
		op := strings.ToLower(strings.TrimSpace(a.Op))
		switch op {
		case "count", "count_distinct", "sum", "avg", "min", "max":
		default:
			return nil, nil, rpc.Error("BAD_PARAMS", "不支持的 BI 聚合函数："+a.Op)
		}
		alias := strings.TrimSpace(a.Alias)
		if alias == "" {
			alias = fmt.Sprintf("%s_%s", op, strings.TrimSpace(a.Field))
		}
		field := strings.TrimSpace(a.Field)
		if field == "*" && op == "count" {
			resolved = append(resolved, resolvedAgg{op: op, colIdx: -1, alias: alias})
			continue
		}
		idx, ok := colIdx[strings.ToLower(field)]
		if !ok {
			// If db_query SQL already aggregated into `alias`, preserve that column smoothly.
			if sourceType == state.DbBiSourceTypeQuery {
				if aliasIdx, hasAlias := colIdx[strings.ToLower(alias)]; hasAlias {
					resolved = append(resolved, resolvedAgg{op: op, colIdx: aliasIdx, alias: alias, passThrough: true})
					continue
				}
			}
			return nil, nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("聚合字段 %s 不存在于查询结果列中", a.Field))
		}
		resolved = append(resolved, resolvedAgg{op: op, colIdx: idx, alias: alias})
	}

	// If no aggregations were specified alongside groupBy, default to COUNT(*).
	if len(resolved) == 0 && len(groupIdxs) > 0 {
		resolved = append(resolved, resolvedAgg{op: "count", colIdx: -1, alias: "count"})
	}

	// Build output columns.
	outCols := make([]driver.QueryColumn, 0, len(groupIdxs)+len(resolved))
	for _, gi := range groupIdxs {
		outCols = append(outCols, cols[gi])
	}
	for _, ra := range resolved {
		canon := "float"
		dbType := "DOUBLE"
		if ra.op == "count" || ra.op == "count_distinct" {
			canon = "int"
			dbType = "BIGINT"
		} else if (ra.op == "min" || ra.op == "max" || ra.passThrough) && ra.colIdx >= 0 && ra.colIdx < len(cols) {
			canon = cols[ra.colIdx].CanonicalType
			dbType = cols[ra.colIdx].DBType
		}
		outCols = append(outCols, driver.QueryColumn{
			Name:          ra.alias,
			DBType:        dbType,
			CanonicalType: canon,
			Nullable:      true,
		})
	}

	type aggAcc struct {
		count    int64
		distinct map[string]struct{}
		sum      float64
		numCount int64
		hasMin   bool
		minVal   any
		hasMax   bool
		maxVal   any
		firstVal any
		hasFirst bool
	}
	type groupBucket struct {
		keyVals []any
		accs    []aggAcc
	}

	buckets := make(map[string]*groupBucket)
	order := make([]string, 0)

	ensureBucket := func(key string, keyVals []any) *groupBucket {
		if b, ok := buckets[key]; ok {
			return b
		}
		accs := make([]aggAcc, len(resolved))
		for i, ra := range resolved {
			if ra.op == "count_distinct" {
				accs[i].distinct = make(map[string]struct{})
			}
		}
		b := &groupBucket{keyVals: keyVals, accs: accs}
		buckets[key] = b
		order = append(order, key)
		return b
	}

	// Handle zero rows cleanly: global aggregation (no groupBy) returns 1 summary row; grouped returns 0 rows.
	if len(rows) == 0 && len(groupIdxs) == 0 {
		ensureBucket("__all__", nil)
	}

	for _, row := range rows {
		var keyParts []string
		keyVals := make([]any, len(groupIdxs))
		for i, gi := range groupIdxs {
			var v any
			if gi < len(row) {
				v = row[gi]
			}
			keyVals[i] = v
			if v == nil {
				keyParts = append(keyParts, "\x00NULL")
			} else {
				keyParts = append(keyParts, "V:"+scalarToString(v))
			}
		}
		gKey := "__all__"
		if len(groupIdxs) > 0 {
			gKey = strings.Join(keyParts, "\x1f")
		}
		b := ensureBucket(gKey, keyVals)

		for i, ra := range resolved {
			acc := &b.accs[i]
			if ra.colIdx < 0 {
				acc.count++
				continue
			}
			var val any
			if ra.colIdx < len(row) {
				val = row[ra.colIdx]
			}
			if val == nil {
				continue
			}
			if !acc.hasFirst {
				acc.firstVal = val
				acc.hasFirst = true
			}
			switch ra.op {
			case "count":
				acc.count++
			case "count_distinct":
				acc.distinct[scalarToString(val)] = struct{}{}
			case "sum", "avg":
				if f, ok := toFloat64(val); ok {
					acc.sum += f
					acc.numCount++
				}
			case "min":
				if !acc.hasMin || compareScalar(val, acc.minVal) < 0 {
					acc.minVal = val
					acc.hasMin = true
				}
			case "max":
				if !acc.hasMax || compareScalar(val, acc.maxVal) > 0 {
					acc.maxVal = val
					acc.hasMax = true
				}
			}
		}
	}

	if len(groupIdxs) > 0 {
		slices.Sort(order)
	}

	outRows := make([][]any, 0, len(order))
	for _, k := range order {
		b := buckets[k]
		outRow := make([]any, 0, len(groupIdxs)+len(resolved))
		outRow = append(outRow, b.keyVals...)
		for i, ra := range resolved {
			acc := &b.accs[i]
			if ra.passThrough {
				if acc.hasFirst {
					outRow = append(outRow, acc.firstVal)
				} else {
					outRow = append(outRow, nil)
				}
				continue
			}
			switch ra.op {
			case "count":
				outRow = append(outRow, acc.count)
			case "count_distinct":
				outRow = append(outRow, int64(len(acc.distinct)))
			case "sum":
				if acc.numCount == 0 {
					outRow = append(outRow, nil)
				} else {
					outRow = append(outRow, acc.sum)
				}
			case "avg":
				if acc.numCount == 0 {
					outRow = append(outRow, nil)
				} else {
					outRow = append(outRow, acc.sum/float64(acc.numCount))
				}
			case "min":
				if !acc.hasMin {
					outRow = append(outRow, nil)
				} else {
					outRow = append(outRow, acc.minVal)
				}
			case "max":
				if !acc.hasMax {
					outRow = append(outRow, nil)
				} else {
					outRow = append(outRow, acc.maxVal)
				}
			}
		}
		outRows = append(outRows, outRow)
	}

	return outCols, outRows, nil
}

func enforceFrameBudget(cols []driver.QueryColumn, rows [][]any, maxBytes int) ([][]any, bool) {
	colBytes, _ := json.Marshal(cols)
	budget := 1024 + len(colBytes)
	if budget >= maxBytes {
		return [][]any{}, len(rows) > 0
	}
	kept := make([][]any, 0, len(rows))
	for _, row := range rows {
		est := driver.EstimateRowJSONBytes(row) + 4
		if budget+est > maxBytes {
			// Verify exact JSON marshaled size before truncating
			b, err := json.Marshal(row)
			if err != nil || budget+len(b)+2 > maxBytes {
				return kept, true
			}
			budget += len(b) + 2
		} else {
			budget += est
		}
		kept = append(kept, row)
	}
	return kept, false
}

func isSupportedSQLEngine(engine string) bool {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "mysql", "mariadb", "postgresql", "sqlite", "mssql", "oracle",
		"tidb", "oceanbase_mysql", "oceanbase_oracle", "kingbase", "opengauss", "clickhouse":
		return true
	default:
		return false
	}
}
