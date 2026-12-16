package dbms

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	maxRoutineResultBytes = 1024 * 1024 // 1 MiB budget to stay safely below 2 MiB RPC frame limit
	maxRoutineRowsPerSet  = 2000
	maxRoutineResultSets  = 16
)

// RoutineExecuteArg mirrors DbRoutineExecuteArg in packages/protocol/index.ts.
type RoutineExecuteArg struct {
	Name   string `json:"name"`
	Mode   string `json:"mode,omitempty"`
	Type   string `json:"type,omitempty"`
	Value  any    `json:"value,omitempty"`
	IsNull bool   `json:"isNull,omitempty"`
}

// RoutineExecuteParams mirrors DbRoutineExecuteParams in packages/protocol/index.ts.
type RoutineExecuteParams struct {
	SessionID string              `json:"sessionId"`
	Database  string              `json:"database,omitempty"`
	Schema    string              `json:"schema,omitempty"`
	Kind      string              `json:"kind"`
	Name      string              `json:"name"`
	Args      []RoutineExecuteArg `json:"args,omitempty"`
	Confirmed bool                `json:"confirmed,omitempty"`
}

// RoutineResultSet mirrors DbRoutineResultSet in packages/protocol/index.ts.
type RoutineResultSet struct {
	Columns   []driver.QueryColumn `json:"columns"`
	Rows      [][]any              `json:"rows"`
	Truncated bool                 `json:"truncated"`
}

// RoutineExecuteResult mirrors DbRoutineExecuteResult in packages/protocol/index.ts.
type RoutineExecuteResult struct {
	Kind         string             `json:"kind"`
	Name         string             `json:"name"`
	ReturnValue  any                `json:"returnValue"`
	OutParams    map[string]any     `json:"outParams"`
	ResultSets   []RoutineResultSet `json:"resultSets"`
	AffectedRows int64              `json:"affectedRows"`
	ElapsedMs    int64              `json:"elapsedMs"`
	ExecutedSQL  string             `json:"executedSql"`
	Warnings     []string           `json:"warnings"`
}

var reSimpleRoutineIdent = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)

var readOnlyBlockedFunctions = map[string]bool{
	"setval":               true,
	"nextval":              true,
	"pg_terminate_backend": true,
	"pg_cancel_backend":    true,
	"pg_reload_conf":       true,
	"pg_rotate_logfile":    true,
	"pg_switch_wal":        true,
	"lo_create":            true,
	"lo_unlink":            true,
	"lo_import":            true,
	"lo_export":            true,
	"load_file":            true,
}

func normalizeRoutineArgMode(mode string) string {
	switch strings.ToUpper(strings.TrimSpace(mode)) {
	case "OUT":
		return "OUT"
	case "INOUT":
		return "INOUT"
	default:
		return "IN"
	}
}

func routineArgValue(arg RoutineExecuteArg) any {
	if arg.IsNull {
		return nil
	}
	return arg.Value
}

func (s *Service) executeRoutine(ctx context.Context, raw json.RawMessage) (any, error) {
	var p RoutineExecuteParams
	if err := rpc.Decode(raw, &p); err != nil {
		return nil, err
	}
	kind := strings.ToLower(strings.TrimSpace(p.Kind))
	if kind != "function" && kind != "procedure" {
		return nil, rpc.Error("BAD_PARAMS", "例程类型（kind）必须为 function 或 procedure")
	}
	name := strings.TrimSpace(p.Name)
	if name == "" {
		return nil, rpc.Error("BAD_PARAMS", "例程名称不能为空")
	}

	sess, err := s.sessions.Get(p.SessionID)
	if err != nil {
		return nil, err
	}
	family := driver.BaseSQLFamily(sess.Engine)
	switch family {
	case "mysql", "mariadb", "postgresql", "mssql", "oracle", "sqlite", "clickhouse":
	default:
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持执行存储过程或函数")
	}

	// Safety guardrails
	if sess.Conn.ReadOnly() {
		if kind == "procedure" {
			return nil, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，禁止执行存储过程")
		}
		if readOnlyBlockedFunctions[strings.ToLower(name)] {
			return nil, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截具有写入或状态变更副作用的函数调用")
		}
	}
	if !sess.Conn.ReadOnly() && kind == "procedure" && sess.EnvTag == "prod" && sess.SafeMode && !p.Confirmed {
		return nil, rpc.Error("DB_CONFIRM_REQUIRED", "生产环境安全模式下执行存储过程前必须显式确认（confirmed: true）")
	}

	if family == "sqlite" && kind == "procedure" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 不支持存储过程（PROCEDURE），仅支持调用内置或自定义标量函数（FUNCTION）")
	}
	if family == "clickhouse" && kind == "procedure" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "ClickHouse 不支持存储过程（PROCEDURE），仅支持调用标量函数（FUNCTION）")
	}

	// Acquire session execution exclusivity cleanly
	execID := "routine-" + rpc.ID()[:16]
	execCtx, cancel := context.WithCancel(ctx)
	if err := sess.BeginExecution(execID, cancel); err != nil {
		cancel()
		return nil, err
	}
	defer func() {
		cancel()
		sess.EndExecution(execID)
		s.sessions.EmitState(sess, "")
	}()
	if err := sess.LockOp(execCtx); err != nil {
		return nil, err
	}
	defer sess.UnlockOp()
	s.sessions.EmitState(sess, "")
	s.sessions.Cursors.CloseSession(sess.ID)

	start := time.Now()
	regCell := func(data []byte, binary bool, mime string) string {
		return s.sessions.Cells.Register(sess.ID, data, binary, mime)
	}

	var res RoutineExecuteResult
	switch family {
	case "sqlite":
		res, err = runSQLiteRoutine(execCtx, sess, name, p.Args, regCell)
	case "mysql", "mariadb":
		res, err = runMySQLRoutine(execCtx, sess, p.Database, kind, name, p.Args, regCell)
	case "postgresql":
		res, err = runPostgresRoutine(execCtx, sess, p.Schema, kind, name, p.Args, regCell)
	case "mssql":
		res, err = runMSSQLRoutine(execCtx, sess, p.Database, p.Schema, kind, name, p.Args, regCell)
	case "oracle":
		res, err = runOracleRoutine(execCtx, sess, p.Schema, kind, name, p.Args, regCell)
	case "clickhouse":
		res, err = runClickHouseRoutine(execCtx, sess, name, p.Args, regCell)
	}

	elapsed := time.Since(start).Milliseconds()
	if err != nil {
		_, _ = s.store.AppendDbQueryHistory(context.Background(), state.DbQueryHistoryItem{
			ConnectionID:   sess.ConnectionID,
			ConnectionName: sess.ConnectionName,
			Engine:         sess.Engine,
			DatabaseName:   firstNonEmptyStr(p.Database, sess.Conn.DatabaseName()),
			SQLPreview:     sqlutil.RedactSQL(fmt.Sprintf("%s %s", strings.ToUpper(kind), name)),
			Status:         "failed",
			ElapsedMs:      elapsed,
			ErrorCode:      classifyErrCode(err),
			ErrorSummary:   sqlutil.RedactSQL(err.Error()),
		})
		return nil, err
	}

	res.Kind = kind
	res.Name = name
	res.ElapsedMs = elapsed
	if res.OutParams == nil {
		res.OutParams = map[string]any{}
	}
	if res.ResultSets == nil {
		res.ResultSets = []RoutineResultSet{}
	}
	if res.Warnings == nil {
		res.Warnings = []string{}
	}
	res.ExecutedSQL = sqlutil.RedactSQL(res.ExecutedSQL)

	_, _ = s.store.AppendDbQueryHistory(context.Background(), state.DbQueryHistoryItem{
		ConnectionID:   sess.ConnectionID,
		ConnectionName: sess.ConnectionName,
		Engine:         sess.Engine,
		DatabaseName:   firstNonEmptyStr(p.Database, sess.Conn.DatabaseName()),
		SQLPreview:     res.ExecutedSQL,
		Status:         "succeeded",
		ElapsedMs:      elapsed,
		AffectedRows:   res.AffectedRows,
	})
	return res, nil
}

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func collectRoutineResultSets(ctx context.Context, stream driver.RowStream, reg driver.CellRegistrar) ([]RoutineResultSet, []string, error) {
	sets := []RoutineResultSet{}
	var warnings []string
	totalBytes := 0

	for rsIdx := 0; rsIdx < maxRoutineResultSets; rsIdx++ {
		cols := stream.Columns()
		if cols == nil {
			cols = []driver.QueryColumn{}
		}
		rows := [][]any{}
		truncated := false

		for stream.Next() {
			if ctx.Err() != nil {
				return sets, warnings, rpc.Error("DB_QUERY_CANCELLED", "例程执行已取消")
			}
			if len(rows) >= maxRoutineRowsPerSet || totalBytes >= maxRoutineResultBytes {
				truncated = true
				break
			}
			row, err := stream.ScanRow(reg)
			if err != nil {
				return sets, warnings, err
			}
			rowBytes := driver.EstimateRowJSONBytes(row)
			if totalBytes+rowBytes > maxRoutineResultBytes && len(rows) > 0 {
				truncated = true
				break
			}
			rows = append(rows, row)
			totalBytes += rowBytes
		}
		if err := stream.Err(); err != nil {
			return sets, warnings, err
		}
		if truncated {
			warnings = append(warnings, fmt.Sprintf("结果集 #%d 数据量较大，已按 1 MiB / %d 行安全上限截断", len(sets)+1, maxRoutineRowsPerSet))
		}
		if len(cols) > 0 || len(rows) > 0 {
			sets = append(sets, RoutineResultSet{
				Columns:   cols,
				Rows:      rows,
				Truncated: truncated,
			})
		}

		mrs, ok := stream.(driver.MultiResultStream)
		if !ok || !mrs.NextResultSet() {
			break
		}
	}
	return sets, warnings, nil
}

func formatDisplaySQLArgs(d driver.Dialect, args []RoutineExecuteArg, outVarPrefix string) string {
	parts := make([]string, len(args))
	for i, a := range args {
		mode := normalizeRoutineArgMode(a.Mode)
		if mode == "OUT" {
			if outVarPrefix != "" {
				parts[i] = outVarPrefix + firstNonEmptyStr(a.Name, fmt.Sprintf("out_%d", i))
			} else {
				parts[i] = "NULL"
			}
			continue
		}
		if a.IsNull || a.Value == nil {
			parts[i] = "NULL"
		} else {
			parts[i] = d.FormatLiteral(a.Value)
		}
	}
	return strings.Join(parts, ", ")
}

func runSQLiteRoutine(ctx context.Context, sess *session.PinnedSession, name string, args []RoutineExecuteArg, reg driver.CellRegistrar) (RoutineExecuteResult, error) {
	d := sess.Conn.Dialect()
	placeholders := make([]string, 0, len(args))
	callArgs := make([]any, 0, len(args))
	for _, a := range args {
		mode := normalizeRoutineArgMode(a.Mode)
		if mode != "IN" {
			return RoutineExecuteResult{}, rpc.Error("BAD_PARAMS", "SQLite 标量函数仅支持 IN 输入参数")
		}
		placeholders = append(placeholders, d.Placeholder(len(callArgs)+1))
		callArgs = append(callArgs, routineArgValue(a))
	}
	fnIdent := name
	if !reSimpleRoutineIdent.MatchString(name) {
		fnIdent = d.QuoteIdent(name)
	}
	querySQL := fmt.Sprintf("SELECT %s(%s) AS result", fnIdent, strings.Join(placeholders, ", "))
	displaySQL := fmt.Sprintf("SELECT %s(%s) AS result", fnIdent, formatDisplaySQLArgs(d, args, ""))
	if sess.Conn.ReadOnly() && sqlutil.IsWriteStatement(sess.Engine, querySQL) {
		return RoutineExecuteResult{}, rpc.Error("DB_READ_ONLY", "只读模式下已拦截写入操作")
	}

	stream, err := sess.Conn.Query(ctx, querySQL, callArgs...)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	defer stream.Close()

	sets, warnings, err := collectRoutineResultSets(ctx, stream, reg)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	var retVal any
	if len(sets) > 0 && len(sets[0].Rows) > 0 && len(sets[0].Rows[0]) > 0 {
		retVal = sets[0].Rows[0][0]
	}
	return RoutineExecuteResult{
		ReturnValue: retVal,
		OutParams:   map[string]any{},
		ResultSets:  sets,
		ExecutedSQL: displaySQL,
		Warnings:    warnings,
	}, nil
}

func runMySQLRoutine(ctx context.Context, sess *session.PinnedSession, database, kind, name string, args []RoutineExecuteArg, reg driver.CellRegistrar) (RoutineExecuteResult, error) {
	d := sess.Conn.Dialect()
	dbName := firstNonEmptyStr(database, sess.Conn.DatabaseName())
	target := d.QuoteTable(dbName, "", name)

	if kind == "function" {
		placeholders := make([]string, 0, len(args))
		callArgs := make([]any, 0, len(args))
		for _, a := range args {
			if normalizeRoutineArgMode(a.Mode) != "IN" {
				return RoutineExecuteResult{}, rpc.Error("BAD_PARAMS", "MySQL 函数（FUNCTION）仅支持 IN 输入参数")
			}
			placeholders = append(placeholders, "?")
			callArgs = append(callArgs, routineArgValue(a))
		}
		querySQL := fmt.Sprintf("SELECT %s(%s) AS result", target, strings.Join(placeholders, ", "))
		displaySQL := fmt.Sprintf("SELECT %s(%s)", target, formatDisplaySQLArgs(d, args, ""))
		if sess.Conn.ReadOnly() && sqlutil.IsWriteStatement(sess.Engine, querySQL) {
			return RoutineExecuteResult{}, rpc.Error("DB_READ_ONLY", "只读模式下已拦截写入操作")
		}
		stream, err := sess.Conn.Query(ctx, querySQL, callArgs...)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		defer stream.Close()
		sets, warnings, err := collectRoutineResultSets(ctx, stream, reg)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		var retVal any
		if len(sets) > 0 && len(sets[0].Rows) > 0 && len(sets[0].Rows[0]) > 0 {
			retVal = sets[0].Rows[0][0]
		}
		return RoutineExecuteResult{
			ReturnValue: retVal,
			OutParams:   map[string]any{},
			ResultSets:  sets,
			ExecutedSQL: displaySQL,
			Warnings:    warnings,
		}, nil
	}

	// Procedure: SET @_rd_out_i for INOUT -> CALL target(...) -> SELECT @_rd_out_i ...
	type outBinding struct {
		varName   string
		paramName string
	}
	var outBindings []outBinding
	var argTokens []string
	var callArgs []any

	for i, a := range args {
		mode := normalizeRoutineArgMode(a.Mode)
		paramName := firstNonEmptyStr(a.Name, fmt.Sprintf("param_%d", i+1))
		switch mode {
		case "INOUT":
			vName := fmt.Sprintf("@_rd_out_%d", i)
			if _, _, err := sess.Conn.Exec(ctx, "SET "+vName+" = ?", routineArgValue(a)); err != nil {
				return RoutineExecuteResult{}, err
			}
			argTokens = append(argTokens, vName)
			outBindings = append(outBindings, outBinding{varName: vName, paramName: paramName})
		case "OUT":
			vName := fmt.Sprintf("@_rd_out_%d", i)
			argTokens = append(argTokens, vName)
			outBindings = append(outBindings, outBinding{varName: vName, paramName: paramName})
		default:
			argTokens = append(argTokens, "?")
			callArgs = append(callArgs, routineArgValue(a))
		}
	}

	callSQL := fmt.Sprintf("CALL %s(%s)", target, strings.Join(argTokens, ", "))
	displaySQL := fmt.Sprintf("CALL %s(%s)", target, formatDisplaySQLArgs(d, args, "@"))

	stream, err := sess.Conn.Query(ctx, callSQL, callArgs...)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	sets, warnings, scanErr := collectRoutineResultSets(ctx, stream, reg)
	_ = stream.Close()
	if scanErr != nil {
		return RoutineExecuteResult{}, scanErr
	}

	outParams := map[string]any{}
	if len(outBindings) > 0 {
		selCols := make([]string, len(outBindings))
		for i, ob := range outBindings {
			selCols[i] = fmt.Sprintf("%s AS %s", ob.varName, d.QuoteIdent(ob.paramName))
		}
		outStream, oErr := sess.Conn.Query(ctx, "SELECT "+strings.Join(selCols, ", "))
		if oErr != nil {
			return RoutineExecuteResult{}, oErr
		}
		defer outStream.Close()
		if outStream.Next() {
			row, rErr := outStream.ScanRow(reg)
			if rErr != nil {
				return RoutineExecuteResult{}, rErr
			}
			for i, ob := range outBindings {
				if i < len(row) {
					outParams[ob.paramName] = row[i]
				}
			}
		}
	}

	return RoutineExecuteResult{
		OutParams:   outParams,
		ResultSets:  sets,
		ExecutedSQL: displaySQL,
		Warnings:    warnings,
	}, nil
}

func runPostgresRoutine(ctx context.Context, sess *session.PinnedSession, schema, kind, name string, args []RoutineExecuteArg, reg driver.CellRegistrar) (RoutineExecuteResult, error) {
	d := sess.Conn.Dialect()
	sc := firstNonEmptyStr(schema, sess.Conn.SchemaName(), "public")
	target := d.QuoteTable("", sc, name)

	if kind == "function" {
		// In PostgreSQL, OUT parameters are returned as result columns, not passed as call arguments.
		var placeholders []string
		var callArgs []any
		var outNames []string
		for i, a := range args {
			mode := normalizeRoutineArgMode(a.Mode)
			pName := firstNonEmptyStr(a.Name, fmt.Sprintf("param_%d", i+1))
			if mode == "OUT" {
				outNames = append(outNames, pName)
				continue
			}
			if mode == "INOUT" {
				outNames = append(outNames, pName)
			}
			callArgs = append(callArgs, routineArgValue(a))
			placeholders = append(placeholders, d.Placeholder(len(callArgs)))
		}
		querySQL := fmt.Sprintf("SELECT * FROM %s(%s)", target, strings.Join(placeholders, ", "))
		displaySQL := fmt.Sprintf("SELECT * FROM %s(%s)", target, formatDisplaySQLArgs(d, args, ""))
		if sess.Conn.ReadOnly() && sqlutil.IsWriteStatement(sess.Engine, querySQL) {
			return RoutineExecuteResult{}, rpc.Error("DB_READ_ONLY", "只读模式下已拦截写入操作")
		}
		stream, err := sess.Conn.Query(ctx, querySQL, callArgs...)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		defer stream.Close()
		sets, warnings, err := collectRoutineResultSets(ctx, stream, reg)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		outParams := map[string]any{}
		var retVal any
		if len(sets) > 0 && len(sets[0].Rows) > 0 {
			firstRow := sets[0].Rows[0]
			if len(outNames) > 0 {
				for idx, col := range sets[0].Columns {
					if idx < len(firstRow) {
						outParams[col.Name] = firstRow[idx]
					}
				}
			}
			if len(sets[0].Rows) == 1 && len(firstRow) == 1 && len(outNames) == 0 {
				retVal = firstRow[0]
			}
		}
		return RoutineExecuteResult{
			ReturnValue: retVal,
			OutParams:   outParams,
			ResultSets:  sets,
			ExecutedSQL: displaySQL,
			Warnings:    warnings,
		}, nil
	}

	// Procedure: CALL schema.proc($1, NULL, ...)
	var argExprs []string
	var callArgs []any
	var outNames []string
	for i, a := range args {
		mode := normalizeRoutineArgMode(a.Mode)
		pName := firstNonEmptyStr(a.Name, fmt.Sprintf("param_%d", i+1))
		switch mode {
		case "OUT":
			argExprs = append(argExprs, "NULL")
			outNames = append(outNames, pName)
		case "INOUT":
			callArgs = append(callArgs, routineArgValue(a))
			argExprs = append(argExprs, d.Placeholder(len(callArgs)))
			outNames = append(outNames, pName)
		default:
			callArgs = append(callArgs, routineArgValue(a))
			argExprs = append(argExprs, d.Placeholder(len(callArgs)))
		}
	}
	callSQL := fmt.Sprintf("CALL %s(%s)", target, strings.Join(argExprs, ", "))
	displaySQL := fmt.Sprintf("CALL %s(%s)", target, formatDisplaySQLArgs(d, args, ""))
	stream, err := sess.Conn.Query(ctx, callSQL, callArgs...)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	defer stream.Close()
	sets, warnings, err := collectRoutineResultSets(ctx, stream, reg)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	outParams := map[string]any{}
	if len(sets) > 0 && len(sets[0].Rows) > 0 {
		firstRow := sets[0].Rows[0]
		for idx, col := range sets[0].Columns {
			if idx >= len(firstRow) {
				break
			}
			key := col.Name
			if key == "" && idx < len(outNames) {
				key = outNames[idx]
			}
			if key != "" {
				outParams[key] = firstRow[idx]
			}
		}
	}
	return RoutineExecuteResult{
		OutParams:   outParams,
		ResultSets:  sets,
		ExecutedSQL: displaySQL,
		Warnings:    warnings,
	}, nil
}

func runMSSQLRoutine(ctx context.Context, sess *session.PinnedSession, database, schema, kind, name string, args []RoutineExecuteArg, reg driver.CellRegistrar) (RoutineExecuteResult, error) {
	d := sess.Conn.Dialect()
	sc := firstNonEmptyStr(schema, sess.Conn.SchemaName(), "dbo")
	target := d.QuoteTable(database, sc, name)

	if kind == "function" {
		placeholders := make([]string, 0, len(args))
		callArgs := make([]any, 0, len(args))
		for _, a := range args {
			if normalizeRoutineArgMode(a.Mode) != "IN" {
				return RoutineExecuteResult{}, rpc.Error("BAD_PARAMS", "SQL Server 标量函数仅支持 IN 输入参数")
			}
			callArgs = append(callArgs, routineArgValue(a))
			placeholders = append(placeholders, d.Placeholder(len(callArgs)))
		}
		querySQL := fmt.Sprintf("SELECT %s(%s) AS result", target, strings.Join(placeholders, ", "))
		displaySQL := fmt.Sprintf("SELECT %s(%s)", target, formatDisplaySQLArgs(d, args, ""))
		if sess.Conn.ReadOnly() && sqlutil.IsWriteStatement(sess.Engine, querySQL) {
			return RoutineExecuteResult{}, rpc.Error("DB_READ_ONLY", "只读模式下已拦截写入操作")
		}
		stream, err := sess.Conn.Query(ctx, querySQL, callArgs...)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		defer stream.Close()
		sets, warnings, err := collectRoutineResultSets(ctx, stream, reg)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		var retVal any
		if len(sets) > 0 && len(sets[0].Rows) > 0 && len(sets[0].Rows[0]) > 0 {
			retVal = sets[0].Rows[0][0]
		}
		return RoutineExecuteResult{
			ReturnValue: retVal,
			OutParams:   map[string]any{},
			ResultSets:  sets,
			ExecutedSQL: displaySQL,
			Warnings:    warnings,
		}, nil
	}

	// Procedure: EXEC [schema].[proc] @p1, @p2 OUTPUT using sql.Out
	type outDest struct {
		name string
		val  any
	}
	var argParts []string
	var callArgs []any
	var outs []*outDest

	for i, a := range args {
		mode := normalizeRoutineArgMode(a.Mode)
		pName := strings.TrimPrefix(firstNonEmptyStr(a.Name, fmt.Sprintf("p%d", i+1)), "@")
		ph := d.Placeholder(i + 1)
		switch mode {
		case "OUT", "INOUT":
			od := &outDest{name: pName}
			if mode == "INOUT" {
				od.val = routineArgValue(a)
			}
			outs = append(outs, od)
			callArgs = append(callArgs, sql.Out{Dest: &od.val, In: mode == "INOUT"})
			if strings.TrimSpace(a.Name) != "" {
				argParts = append(argParts, fmt.Sprintf("@%s = %s OUTPUT", pName, ph))
			} else {
				argParts = append(argParts, ph+" OUTPUT")
			}
		default:
			callArgs = append(callArgs, routineArgValue(a))
			if strings.TrimSpace(a.Name) != "" {
				argParts = append(argParts, fmt.Sprintf("@%s = %s", pName, ph))
			} else {
				argParts = append(argParts, ph)
			}
		}
	}

	execSQL := "EXEC " + target
	displaySQL := "EXEC " + target
	if len(argParts) > 0 {
		execSQL += " " + strings.Join(argParts, ", ")
		displaySQL += " " + formatDisplaySQLArgs(d, args, "@")
	}

	stream, err := sess.Conn.Query(ctx, execSQL, callArgs...)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	sets, warnings, scanErr := collectRoutineResultSets(ctx, stream, reg)
	// Close stream before inspecting sql.Out destinations per database/sql contract.
	_ = stream.Close()
	if scanErr != nil {
		return RoutineExecuteResult{}, scanErr
	}

	outParams := map[string]any{}
	for _, od := range outs {
		outParams[od.name] = driver.NormalizeCell(od.val, driver.QueryColumn{Name: od.name}, reg)
	}
	return RoutineExecuteResult{
		OutParams:   outParams,
		ResultSets:  sets,
		ExecutedSQL: displaySQL,
		Warnings:    warnings,
	}, nil
}

func runOracleRoutine(ctx context.Context, sess *session.PinnedSession, schema, kind, name string, args []RoutineExecuteArg, reg driver.CellRegistrar) (RoutineExecuteResult, error) {
	d := sess.Conn.Dialect()
	sc := firstNonEmptyStr(schema, sess.Conn.SchemaName())
	target := d.QuoteTable("", sc, name)

	if kind == "function" {
		placeholders := make([]string, 0, len(args))
		callArgs := make([]any, 0, len(args))
		for _, a := range args {
			if normalizeRoutineArgMode(a.Mode) != "IN" {
				return RoutineExecuteResult{}, rpc.Error("BAD_PARAMS", "Oracle 标量函数在 SELECT ... FROM DUAL 中仅支持 IN 输入参数")
			}
			callArgs = append(callArgs, routineArgValue(a))
			placeholders = append(placeholders, d.Placeholder(len(callArgs)))
		}
		querySQL := fmt.Sprintf("SELECT %s(%s) AS RESULT FROM DUAL", target, strings.Join(placeholders, ", "))
		displaySQL := fmt.Sprintf("SELECT %s(%s) FROM DUAL", target, formatDisplaySQLArgs(d, args, ""))
		if sess.Conn.ReadOnly() && sqlutil.IsWriteStatement(sess.Engine, querySQL) {
			return RoutineExecuteResult{}, rpc.Error("DB_READ_ONLY", "只读模式下已拦截写入操作")
		}
		stream, err := sess.Conn.Query(ctx, querySQL, callArgs...)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		defer stream.Close()
		sets, warnings, err := collectRoutineResultSets(ctx, stream, reg)
		if err != nil {
			return RoutineExecuteResult{}, err
		}
		var retVal any
		if len(sets) > 0 && len(sets[0].Rows) > 0 && len(sets[0].Rows[0]) > 0 {
			retVal = sets[0].Rows[0][0]
		}
		return RoutineExecuteResult{
			ReturnValue: retVal,
			OutParams:   map[string]any{},
			ResultSets:  sets,
			ExecutedSQL: displaySQL,
			Warnings:    warnings,
		}, nil
	}

	// Procedure: BEGIN "SCHEMA"."PROC"(:1, :2); END;
	type outDest struct {
		name string
		val  string
	}
	var placeholders []string
	var callArgs []any
	var outs []*outDest

	for i, a := range args {
		mode := normalizeRoutineArgMode(a.Mode)
		pName := firstNonEmptyStr(a.Name, fmt.Sprintf("param_%d", i+1))
		placeholders = append(placeholders, d.Placeholder(i+1))
		switch mode {
		case "OUT", "INOUT":
			od := &outDest{name: pName}
			if mode == "INOUT" && !a.IsNull && a.Value != nil {
				od.val = fmt.Sprint(a.Value)
			}
			outs = append(outs, od)
			callArgs = append(callArgs, sql.Out{Dest: &od.val, In: mode == "INOUT"})
		default:
			callArgs = append(callArgs, routineArgValue(a))
		}
	}

	plsql := fmt.Sprintf("BEGIN %s(%s); END;", target, strings.Join(placeholders, ", "))
	displaySQL := fmt.Sprintf("BEGIN %s(%s); END;", target, formatDisplaySQLArgs(d, args, ":"))

	affected, _, err := sess.Conn.Exec(ctx, plsql, callArgs...)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	outParams := map[string]any{}
	for _, od := range outs {
		outParams[od.name] = od.val
	}
	return RoutineExecuteResult{
		OutParams:    outParams,
		ResultSets:   []RoutineResultSet{},
		AffectedRows: affected,
		ExecutedSQL:  displaySQL,
		Warnings:     []string{},
	}, nil
}

func runClickHouseRoutine(ctx context.Context, sess *session.PinnedSession, name string, args []RoutineExecuteArg, reg driver.CellRegistrar) (RoutineExecuteResult, error) {
	d := sess.Conn.Dialect()
	literals := make([]string, 0, len(args))
	for _, a := range args {
		if normalizeRoutineArgMode(a.Mode) != "IN" {
			return RoutineExecuteResult{}, rpc.Error("BAD_PARAMS", "ClickHouse 函数仅支持 IN 输入参数")
		}
		literals = append(literals, d.FormatLiteral(routineArgValue(a)))
	}
	fnIdent := name
	if !reSimpleRoutineIdent.MatchString(name) {
		fnIdent = d.QuoteIdent(name)
	}
	querySQL := fmt.Sprintf("SELECT %s(%s) AS result", fnIdent, strings.Join(literals, ", "))
	stream, err := sess.Conn.Query(ctx, querySQL)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	defer stream.Close()
	sets, warnings, err := collectRoutineResultSets(ctx, stream, reg)
	if err != nil {
		return RoutineExecuteResult{}, err
	}
	var retVal any
	if len(sets) > 0 && len(sets[0].Rows) > 0 && len(sets[0].Rows[0]) > 0 {
		retVal = sets[0].Rows[0][0]
	}
	return RoutineExecuteResult{
		ReturnValue: retVal,
		OutParams:   map[string]any{},
		ResultSets:  sets,
		ExecutedSQL: querySQL,
		Warnings:    warnings,
	}, nil
}
