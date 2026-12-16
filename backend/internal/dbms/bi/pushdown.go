package bi

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func isSafePushdownIdent(name string) bool {
	trimmed := strings.TrimSpace(name)
	if trimmed == "" || len(trimmed) > 128 {
		return false
	}
	if strings.ContainsAny(trimmed, "\r\n\x00;") {
		return false
	}
	return true
}

func validatePushdownAggOp(op string) (string, error) {
	norm := strings.ToLower(strings.TrimSpace(op))
	switch norm {
	case "count", "count_distinct", "sum", "avg", "min", "max":
		return norm, nil
	default:
		return "", rpc.Error("BAD_PARAMS", "不支持的 BI 聚合函数："+op)
	}
}

func canWrapBaseSQLForPushdown(dialect, stmtSQL string) bool {
	toks := sqlutil.SignificantTokens(dialect, stmtSQL)
	if len(toks) == 0 {
		return false
	}
	first := strings.ToUpper(toks[0].Text)
	return first == "SELECT" || first == "WITH"
}

type pushdownSelectPlan struct {
	selectExprs []string
	groupExprs  []string
	orderExprs  []string
	aggMetas    []pushdownAggMeta
}

type pushdownAggMeta struct {
	alias string
	op    string
}

func buildPushdownSelectPlan(d driver.Dialect, groupBy []string, aggs []Aggregation, resolveCol func(name string) (string, error)) (pushdownSelectPlan, error) {
	var plan pushdownSelectPlan

	for _, g := range groupBy {
		actual, err := resolveCol(g)
		if err != nil {
			return pushdownSelectPlan{}, err
		}
		q := d.QuoteIdent(actual)
		plan.selectExprs = append(plan.selectExprs, q)
		plan.groupExprs = append(plan.groupExprs, q)
		plan.orderExprs = append(plan.orderExprs, q+" ASC")
	}

	for _, a := range aggs {
		op, err := validatePushdownAggOp(a.Op)
		if err != nil {
			return pushdownSelectPlan{}, err
		}
		field := strings.TrimSpace(a.Field)
		alias := strings.TrimSpace(a.Alias)
		if alias == "" {
			if field == "*" && op == "count" {
				alias = "count"
			} else {
				alias = fmt.Sprintf("%s_%s", op, field)
			}
		}
		if !isSafePushdownIdent(alias) {
			return pushdownSelectPlan{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("无效的聚合别名：%q", alias))
		}
		qAlias := d.QuoteIdent(alias)

		var expr string
		if field == "*" && op == "count" {
			expr = fmt.Sprintf("COUNT(*) AS %s", qAlias)
		} else {
			actual, err := resolveCol(field)
			if err != nil {
				return pushdownSelectPlan{}, err
			}
			qCol := d.QuoteIdent(actual)
			switch op {
			case "count":
				expr = fmt.Sprintf("COUNT(%s) AS %s", qCol, qAlias)
			case "count_distinct":
				expr = fmt.Sprintf("COUNT(DISTINCT %s) AS %s", qCol, qAlias)
			case "sum":
				expr = fmt.Sprintf("SUM(%s) AS %s", qCol, qAlias)
			case "avg":
				expr = fmt.Sprintf("AVG(%s) AS %s", qCol, qAlias)
			case "min":
				expr = fmt.Sprintf("MIN(%s) AS %s", qCol, qAlias)
			case "max":
				expr = fmt.Sprintf("MAX(%s) AS %s", qCol, qAlias)
			}
		}
		plan.selectExprs = append(plan.selectExprs, expr)
		plan.aggMetas = append(plan.aggMetas, pushdownAggMeta{alias: alias, op: op})
	}

	if len(plan.aggMetas) == 0 && len(plan.groupExprs) > 0 {
		plan.selectExprs = append(plan.selectExprs, fmt.Sprintf("COUNT(*) AS %s", d.QuoteIdent("count")))
		plan.aggMetas = append(plan.aggMetas, pushdownAggMeta{alias: "count", op: "count"})
	}

	if len(plan.selectExprs) == 0 {
		return pushdownSelectPlan{}, rpc.Error("BAD_PARAMS", "下推聚合查询缺少分组或聚合表达式")
	}
	return plan, nil
}

func buildParameterizedWhereSQLGeneric(d driver.Dialect, filters []Filter, resolveCol func(name string) (string, error)) (string, []any, error) {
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
		colName, err := resolveCol(f.Field)
		if err != nil {
			return "", nil, err
		}
		qCol := d.QuoteIdent(colName)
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

func assemblePushdownSQL(engine string, plan pushdownSelectPlan, fromClause, whereSQL string, limit int) string {
	fam := driver.BaseSQLFamily(engine)
	selectPrefix := "SELECT "
	limitSuffix := fmt.Sprintf(" LIMIT %d", limit+1)

	switch fam {
	case "mssql":
		selectPrefix = fmt.Sprintf("SELECT TOP (%d) ", limit+1)
		limitSuffix = ""
	case "oracle", "dm":
		limitSuffix = fmt.Sprintf(" FETCH FIRST %d ROWS ONLY", limit+1)
	}

	var b strings.Builder
	b.WriteString(selectPrefix)
	b.WriteString(strings.Join(plan.selectExprs, ", "))
	b.WriteString(" FROM ")
	b.WriteString(fromClause)
	if whereSQL != "" {
		b.WriteString(whereSQL)
	}
	if len(plan.groupExprs) > 0 {
		b.WriteString(" GROUP BY ")
		b.WriteString(strings.Join(plan.groupExprs, ", "))
	}
	if len(plan.orderExprs) > 0 {
		b.WriteString(" ORDER BY ")
		b.WriteString(strings.Join(plan.orderExprs, ", "))
	}
	b.WriteString(limitSuffix)
	return b.String()
}

func enrichPushdownColumns(cols []driver.QueryColumn, groupCount int, aggMetas []pushdownAggMeta, colMeta map[string]driver.ColumnDef) {
	for i := range cols {
		if i < groupCount {
			if colMeta != nil {
				if cm, ok := colMeta[strings.ToLower(cols[i].Name)]; ok {
					if cm.Type != "" {
						cols[i].DBType = cm.Type
					}
					if cm.CanonicalType != "" {
						cols[i].CanonicalType = cm.CanonicalType
					}
					cols[i].Nullable = cm.Nullable
				}
			}
			continue
		}
		aggIdx := i - groupCount
		if aggIdx >= 0 && aggIdx < len(aggMetas) {
			meta := aggMetas[aggIdx]
			if meta.alias != "" {
				cols[i].Name = meta.alias
			}
			switch meta.op {
			case "count", "count_distinct":
				cols[i].CanonicalType = "int"
				cols[i].DBType = "BIGINT"
			case "sum", "avg":
				cols[i].CanonicalType = "float"
				cols[i].DBType = "DOUBLE"
			}
		}
	}
}

// tryPushdownGroupBy attempts to execute GROUP BY + aggregations directly inside the target SQL
// database engine via a safe parameterized query/subquery wrapper, breaking past the 50,000-row
// in-memory scan ceiling.
// Returns (cols, rows, truncated, ok, fatalErr):
//   - ok == true: pushdown succeeded cleanly.
//   - ok == false && fatalErr != nil: non-recoverable validation/security/timeout error (do NOT fallback).
//   - ok == false && fatalErr == nil: safe to gracefully fall back to in-memory aggregation.
func (s *Service) tryPushdownGroupBy(ctx context.Context, sourceType string, params DatasourceQueryParams, limit int) ([]driver.QueryColumn, [][]any, bool, bool, error) {
	connID := strings.TrimSpace(params.ConnectionID)
	if connID == "" {
		return nil, nil, false, false, rpc.Error("BAD_PARAMS", "数据库数据源必须指定 connectionId")
	}
	metaConn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, nil, false, false, err
	}
	if !isSupportedSQLEngine(metaConn.Engine) {
		return nil, nil, false, false, rpc.Error("DB_ENGINE_UNSUPPORTED", "BI SQL 查询仅支持关系型 SQL 数据库引擎")
	}

	var stmtSQL string
	if sourceType == state.DbBiSourceTypeQuery {
		// Enforce read-only lexical check BEFORE opening connection.
		stmtSQL, err = ValidateReadOnlySQL(metaConn.Engine, params.SQL)
		if err != nil {
			return nil, nil, false, false, err
		}
		if !canWrapBaseSQLForPushdown(metaConn.Engine, stmtSQL) {
			return nil, nil, false, false, nil
		}
		stmtSQL = strings.TrimRight(strings.TrimSpace(stmtSQL), ";")
	} else if sourceType == state.DbBiSourceTypeTable {
		if strings.TrimSpace(params.Table) == "" {
			return nil, nil, false, false, rpc.Error("BAD_PARAMS", "db_table 数据源必须指定 connectionId 与 table")
		}
	} else {
		return nil, nil, false, false, nil
	}

	conn, err := s.openReadOnlyPinned(ctx, connID, params.Database, params.Schema)
	if err != nil {
		return nil, nil, false, false, err
	}
	defer conn.Close()

	d := conn.Dialect()
	if d == nil {
		return nil, nil, false, false, nil
	}

	var (
		fromClause string
		colByLower map[string]driver.ColumnDef
		resolveCol func(name string) (string, error)
	)

	if sourceType == state.DbBiSourceTypeTable {
		intro := conn.Introspector()
		if intro == nil {
			return nil, nil, false, false, nil
		}
		dbName := firstNonEmpty(params.Database, conn.DatabaseName())
		schemaName := firstNonEmpty(params.Schema, conn.SchemaName())
		inspect, iErr := intro.InspectObject(ctx, dbName, schemaName, "table", strings.TrimSpace(params.Table))
		if iErr != nil {
			if vInspect, vErr := intro.InspectObject(ctx, dbName, schemaName, "view", strings.TrimSpace(params.Table)); vErr == nil {
				inspect = vInspect
			} else {
				return nil, nil, false, false, iErr
			}
		}
		colByLower = make(map[string]driver.ColumnDef, len(inspect.Columns))
		for _, c := range inspect.Columns {
			colByLower[strings.ToLower(c.Name)] = c
		}
		fromClause = d.QuoteTable(dbName, schemaName, inspect.Name)
		resolveCol = func(name string) (string, error) {
			cm, ok := colByLower[strings.ToLower(strings.TrimSpace(name))]
			if !ok {
				return "", rpc.Error("BAD_PARAMS", fmt.Sprintf("字段 %s 不存在于目标表中", name))
			}
			return cm.Name, nil
		}
	} else {
		fam := driver.BaseSQLFamily(metaConn.Engine)
		if fam == "oracle" || fam == "dm" {
			fromClause = fmt.Sprintf("(%s) _rd_bi_src", stmtSQL)
		} else {
			fromClause = fmt.Sprintf("(%s) AS _rd_bi_src", stmtSQL)
		}
		resolveCol = func(name string) (string, error) {
			trimmed := strings.TrimSpace(name)
			if !isSafePushdownIdent(trimmed) {
				return "", rpc.Error("BAD_PARAMS", fmt.Sprintf("无效的字段名称：%q", name))
			}
			return trimmed, nil
		}
	}

	plan, err := buildPushdownSelectPlan(d, params.GroupBy, params.Aggregations, resolveCol)
	if err != nil {
		return nil, nil, false, false, err
	}
	whereSQL, whereArgs, err := buildParameterizedWhereSQLGeneric(d, params.Filters, resolveCol)
	if err != nil {
		return nil, nil, false, false, err
	}

	pushdownSQL := assemblePushdownSQL(metaConn.Engine, plan, fromClause, whereSQL, limit)
	stream, qErr := conn.Query(ctx, pushdownSQL, whereArgs...)
	if qErr != nil {
		if errors.Is(qErr, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, nil, false, false, rpc.Error("DB_TIMEOUT", "BI 下推聚合查询超时")
		}
		// Gracefully fall back to in-memory aggregation on SQL wrapper incompatibility.
		return nil, nil, false, false, nil
	}
	defer stream.Close()

	cols, rows, truncated, rErr := readRowStreamBounded(ctx, stream, limit)
	if rErr != nil {
		var fault *rpc.Fault
		if errors.As(rErr, &fault) && fault.Code == "DB_TIMEOUT" {
			return nil, nil, false, false, rErr
		}
		return nil, nil, false, false, nil
	}

	enrichPushdownColumns(cols, len(params.GroupBy), plan.aggMetas, colByLower)
	return cols, rows, truncated, true, nil
}
