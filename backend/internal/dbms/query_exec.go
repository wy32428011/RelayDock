package dbms

import (
	"context"
	"encoding/json"
	"errors"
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

func (s *Service) executeQuery(ctx context.Context, raw json.RawMessage) (any, error) {
	var p queryExecuteParams
	if err := rpc.Decode(raw, &p); err != nil {
		return nil, err
	}
	sess, err := s.sessions.Get(p.SessionID)
	if err != nil {
		return nil, err
	}
	if sess.Engine == "redis" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 请使用命令控制台（db.redis.execCommand）或键浏览器")
	}
	if sess.Engine == "mongodb" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 请使用文档查询（db.mongo.find）或聚合管道（db.mongo.aggregate）")
	}

	stmts := sqlutil.Split(sess.Engine, p.SQL)
	if len(stmts) == 0 {
		return nil, rpc.Error("BAD_PARAMS", "SQL 语句为空，请输入有效查询")
	}

	// Enforce readOnly=true in the Go core before executing anything.
	if sess.Conn.ReadOnly() {
		for _, st := range stmts {
			if sqlutil.IsWriteStatement(sess.Engine, st.Text) {
				return nil, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截写入操作")
			}
		}
	}

	// Dangerous SQL guardrail: require explicit confirmation when unconfirmed.
	if !p.ConfirmedDangerous {
		findings := sqlutil.DetectDangerous(sess.Engine, stmts)
		if len(findings) > 0 {
			reasons := make([]string, len(findings))
			previews := make([]string, len(findings))
			for i, f := range findings {
				reasons[i] = f.Reason
				previews[i] = f.Preview
			}
			return queryExecuteResult{
				ExecutionID:          "",
				StatementCount:       len(stmts),
				RequiresConfirmation: true,
				DangerousReasons:     reasons,
				DangerousStatements:  previews,
			}, nil
		}
	}

	// Optional positional/named parameters
	posArgs, namedArgs, err := parseQueryParameters(p.Parameters)
	if err != nil {
		return nil, err
	}

	execID := "exec-" + rpc.ID()[:16]
	execCtx, cancel := context.WithCancel(s.lifeCtx)
	if err := sess.BeginExecution(execID, cancel); err != nil {
		cancel()
		return nil, err
	}
	s.sessions.EmitState(sess, "")

	maxRows := p.MaxRows
	if maxRows <= 0 {
		maxRows = 200
	}
	if maxRows > 100000 {
		maxRows = 100000
	}

	s.wg.Add(1)
	go s.runQueryAsync(execCtx, cancel, sess, execID, p, stmts, posArgs, namedArgs, maxRows)

	return queryExecuteResult{
		ExecutionID:    execID,
		StatementCount: len(stmts),
	}, nil
}

func (s *Service) runQueryAsync(
	ctx context.Context,
	cancel context.CancelFunc,
	sess *session.PinnedSession,
	execID string,
	params queryExecuteParams,
	stmts []sqlutil.Statement,
	posArgs []any,
	namedArgs map[string]any,
	maxRows int,
) {
	defer s.wg.Done()
	defer func() {
		if cancel != nil {
			cancel()
		}
	}()
	defer func() {
		sess.EndExecution(execID)
		s.sessions.EmitState(sess, "")
	}()

	start := time.Now()
	if err := sess.LockOp(ctx); err != nil {
		s.finishQuery(sess, execID, params.SQL, start, len(stmts), 0, 0, "cancelled", "DB_QUERY_CANCELLED", "查询执行已取消", nil, nil, nil)
		return
	}
	defer sess.UnlockOp()
	// Close any prior unclosed cursor on this pinned connection before reusing it.
	s.sessions.Cursors.CloseSession(sess.ID)
	var (
		resultSetCount int
		totalAffected  int64
		status         = "succeeded"
		errCode        string
		errMessage     string
		errStmtIdx     *int
		errLine        *int
		errCol         *int
		txBefore       = sess.Conn.InTransaction()
	)

	// Optional database/schema override before running statements
	if (params.DatabaseName != "" && params.DatabaseName != sess.Conn.DatabaseName()) ||
		(params.SchemaName != "" && params.SchemaName != sess.Conn.SchemaName()) {
		if err := sess.Conn.UseDatabase(ctx, params.DatabaseName, params.SchemaName); err != nil {
			status = "failed"
			errCode = classifyErrCode(err)
			errMessage = sqlutil.RedactSQL(err.Error())
			s.finishQuery(sess, execID, params.SQL, start, len(stmts), 0, 0, status, errCode, errMessage, nil, nil, nil)
			return
		}
	}

	regCell := func(data []byte, binary bool, mime string) string {
		return s.sessions.Cells.Register(sess.ID, data, binary, mime)
	}

	for stmtIdx, st := range stmts {
		if ctx.Err() != nil {
			status = "cancelled"
			errCode = "DB_QUERY_CANCELLED"
			errMessage = "查询执行已取消"
			idx := stmtIdx
			errStmtIdx = &idx
			break
		}

		sqlToRun, callArgs := bindStatementArgs(sess.Conn.Dialect(), st.Text, posArgs, namedArgs, len(stmts) == 1)
		redactedStmt := sqlutil.RedactSQL(st.Text)

		if isRowReturningSQL(sess.Engine, st.Text) {
			stream, err := sess.Conn.Query(ctx, sqlToRun, callArgs...)
			if err != nil {
				status, errCode, errMessage = classifyExecStatus(ctx, err)
				idx, ln, cl := stmtIdx, st.StartLine, st.StartCol
				errStmtIdx, errLine, errCol = &idx, &ln, &cl
				if !params.ContinueOnError {
					break
				}
				s.emitter.EmitControl(rpc.Event{
					Topic:     "db.query.notice",
					SessionID: sess.ID,
					Seq:       sess.NextSeq(),
					Data: session.QueryNoticeEventData{
						ExecutionID:    execID,
						StatementIndex: &idx,
						Severity:       "warning",
						Message:        errMessage,
						Code:           errCode,
					},
				})
				continue
			}

			keptCursor := false
			for rsLoop := 0; rsLoop < 16; rsLoop++ {
				cols := stream.Columns()
				if cols == nil {
					cols = []driver.QueryColumn{}
				}

				rows := make([][]any, 0, min(maxRows, 256))
				usedBytes := 1024
				hasMore := false
				const firstPageByteBudget = session.MaxChunkFrameBytes - 16*1024

				for len(rows) < maxRows {
					if ctx.Err() != nil {
						break
					}
					if !stream.Next() {
						break
					}
					row, scanErr := stream.ScanRow(regCell)
					if scanErr != nil {
						status, errCode, errMessage = classifyExecStatus(ctx, scanErr)
						idx, ln, cl := stmtIdx, st.StartLine, st.StartCol
						errStmtIdx, errLine, errCol = &idx, &ln, &cl
						break
					}
					rows = append(rows, row)
					usedBytes += driver.EstimateRowJSONBytes(row)
					if usedBytes >= firstPageByteBudget {
						hasMore = true
						break
					}
				}
				if !hasMore && len(rows) == maxRows {
					hasMore = true
				}

				streamErr := stream.Err()
				if streamErr != nil && status == "succeeded" {
					status, errCode, errMessage = classifyExecStatus(ctx, streamErr)
					idx, ln, cl := stmtIdx, st.StartLine, st.StartCol
					errStmtIdx, errLine, errCol = &idx, &ln, &cl
				}

				if rsLoop > 0 && len(cols) == 0 && len(rows) == 0 {
					mrs, ok := stream.(driver.MultiResultStream)
					if ok && ctx.Err() == nil && streamErr == nil && mrs.NextResultSet() {
						continue
					}
					break
				}

				resIdx := resultSetCount
				resultSetCount++

				editable := false
				var editTable *driver.EditableTable
				if rsLoop == 0 {
					editable, editTable = s.detectEditableSelect(ctx, sess, st.Text, cols)
				}
				s.emitter.EmitMeta(sess.ID, sess.NextSeq(), session.QueryResultMeta{
					ExecutionID:    execID,
					ResultIndex:    resIdx,
					StatementIndex: stmtIdx,
					StatementSQL:   redactedStmt,
					Columns:        cols,
					Editable:       editable,
					EditableTable:  editTable,
					HasRows:        len(cols) > 0,
				})

				cursorID := ""
				if hasMore && ctx.Err() == nil && streamErr == nil && len(stmts)-1 == stmtIdx {
					// Transfer cancel ownership to the open cursor so database/sql rows stay alive across fetchMore calls.
					onClose := cancel
					cancel = nil
					cursorID = s.sessions.Cursors.Register(sess.ID, execID, resIdx, stream, len(rows), onClose)
					keptCursor = true
				} else if hasMore && len(stmts)-1 > stmtIdx {
					hasMore = false
					idx := stmtIdx
					s.emitter.EmitControl(rpc.Event{
						Topic:     "db.query.notice",
						SessionID: sess.ID,
						Seq:       sess.NextSeq(),
						Data: session.QueryNoticeEventData{
							ExecutionID:    execID,
							StatementIndex: &idx,
							Severity:       "warning",
							Message:        fmt.Sprintf("多语句结果集 #%d 已按首屏上限 %d 行截断", resIdx+1, maxRows),
						},
					})
				}

				if len(cols) > 0 {
					s.emitter.EmitChunk(sess.ID, sess.NextSeq, session.QueryRowChunk{
						ExecutionID: execID,
						ResultIndex: resIdx,
						CursorID:    cursorID,
						Offset:      0,
						Rows:        rows,
						HasMore:     hasMore,
					})
				}

				if cursorID != "" {
					idx := stmtIdx
					s.emitter.EmitControl(rpc.Event{
						Topic:     "db.query.notice",
						SessionID: sess.ID,
						Seq:       sess.NextSeq(),
						Data: session.QueryNoticeEventData{
							ExecutionID:    execID,
							StatementIndex: &idx,
							Severity:       "info",
							Message:        fmt.Sprintf("已加载前 %d 行，可继续按需分页拉取更多记录", len(rows)),
						},
					})
					break
				}
				if ctx.Err() != nil || streamErr != nil {
					break
				}
				mrs, ok := stream.(driver.MultiResultStream)
				if !ok || !mrs.NextResultSet() {
					break
				}
			}
			if !keptCursor {
				_ = stream.Close()
			}

			if ctx.Err() != nil {
				status = "cancelled"
				errCode = "DB_QUERY_CANCELLED"
				errMessage = "查询执行已取消"
				break
			}
			if status == "failed" && !params.ContinueOnError {
				break
			}
		} else {
			affected, lastID, err := sess.Conn.Exec(ctx, sqlToRun, callArgs...)
			if err != nil {
				status, errCode, errMessage = classifyExecStatus(ctx, err)
				idx, ln, cl := stmtIdx, st.StartLine, st.StartCol
				errStmtIdx, errLine, errCol = &idx, &ln, &cl
				if !params.ContinueOnError {
					break
				}
				s.emitter.EmitControl(rpc.Event{
					Topic:     "db.query.notice",
					SessionID: sess.ID,
					Seq:       sess.NextSeq(),
					Data: session.QueryNoticeEventData{
						ExecutionID:    execID,
						StatementIndex: &idx,
						Severity:       "warning",
						Message:        errMessage,
						Code:           errCode,
					},
				})
				continue
			}

			totalAffected += affected
			resIdx := resultSetCount
			resultSetCount++
			aff := affected
			s.emitter.EmitMeta(sess.ID, sess.NextSeq(), session.QueryResultMeta{
				ExecutionID:    execID,
				ResultIndex:    resIdx,
				StatementIndex: stmtIdx,
				StatementSQL:   redactedStmt,
				Columns:        []driver.QueryColumn{},
				Editable:       false,
				HasRows:        false,
				AffectedRows:   &aff,
				LastInsertID:   lastID,
			})

			if isDDLStatement(st.Text) {
				s.invalidateCompletion(sess.ConnectionID)
			}
		}
	}

	if txBefore != sess.Conn.InTransaction() {
		s.sessions.EmitState(sess, "")
	}

	s.finishQuery(sess, execID, params.SQL, start, len(stmts), resultSetCount, totalAffected, status, errCode, errMessage, errStmtIdx, errLine, errCol)
}

func (s *Service) finishQuery(
	sess *session.PinnedSession,
	execID, rawSQL string,
	start time.Time,
	stmtCount, resultSetCount int,
	affectedRows int64,
	status, errCode, errMessage string,
	errStmtIdx, errLine, errCol *int,
) {
	elapsed := time.Since(start).Milliseconds()

	// Always redact SQL and error summary before storing in db_query_history!
	safeSQL := sqlutil.RedactSQL(rawSQL)
	safeErr := sqlutil.RedactSQL(errMessage)

	histCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
	defer stop()
	_, _ = s.store.AppendDbQueryHistory(histCtx, state.DbQueryHistoryItem{
		ConnectionID:   sess.ConnectionID,
		ConnectionName: sess.ConnectionName,
		Engine:         sess.Engine,
		DatabaseName:   sess.Conn.DatabaseName(),
		SQLPreview:     safeSQL,
		Status:         status,
		ElapsedMs:      elapsed,
		AffectedRows:   affectedRows,
		ErrorCode:      errCode,
		ErrorSummary:   safeErr,
	})

	var affPtr *int64
	if affectedRows > 0 {
		aff := affectedRows
		affPtr = &aff
	}
	s.emitter.EmitControl(rpc.Event{
		Topic:     "db.query.done",
		SessionID: sess.ID,
		Seq:       sess.NextSeq(),
		Data: session.QueryDoneEventData{
			ExecutionID:         execID,
			Status:              status,
			ElapsedMs:           elapsed,
			StatementCount:      stmtCount,
			ResultSetCount:      resultSetCount,
			AffectedRows:        affPtr,
			ErrorCode:           errCode,
			ErrorMessage:        safeErr,
			ErrorStatementIndex: errStmtIdx,
			ErrorLine:           errLine,
			ErrorColumn:         errCol,
		},
	})
}

func classifyExecStatus(ctx context.Context, err error) (status, code, msg string) {
	if errors.Is(err, context.Canceled) || ctx.Err() != nil {
		return "cancelled", "DB_QUERY_CANCELLED", "查询执行已取消"
	}
	code = classifyErrCode(err)
	if code == "DB_QUERY_CANCELLED" {
		return "cancelled", code, "查询执行已取消"
	}
	return "failed", code, sqlutil.RedactSQL(err.Error())
}

func parseQueryParameters(raw json.RawMessage) ([]any, map[string]any, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil, nil, nil
	}
	if strings.HasPrefix(trimmed, "[") {
		var arr []any
		if err := json.Unmarshal(raw, &arr); err != nil {
			return nil, nil, rpc.Error("BAD_PARAMS", "位置参数数组格式无效")
		}
		return arr, nil, nil
	}
	if strings.HasPrefix(trimmed, "{") {
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err != nil {
			return nil, nil, rpc.Error("BAD_PARAMS", "命名参数对象格式无效")
		}
		return nil, obj, nil
	}
	return nil, nil, rpc.Error("BAD_PARAMS", "查询参数必须为数组或对象")
}

var reNamedParam = regexp.MustCompile(`(^|[^:a-zA-Z0-9_])[:@]([a-zA-Z_][a-zA-Z0-9_]*)`)

func bindStatementArgs(d driver.Dialect, sqlText string, posArgs []any, namedArgs map[string]any, singleStmt bool) (string, []any) {
	if len(posArgs) > 0 && singleStmt {
		return sqlText, posArgs
	}
	if len(namedArgs) == 0 || d == nil {
		return sqlText, nil
	}
	// Replace :param / @param tokens outside quoted literals safely using tokenizer
	tokens := sqlutil.Tokenize(d.Engine(), sqlText)
	var b strings.Builder
	var args []any
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.Kind == sqlutil.TokSymbol && (tok.Text == ":" || tok.Text == "@") && i+1 < len(tokens) && tokens[i+1].Kind == sqlutil.TokWord {
			// Avoid PostgreSQL type cast '::' (already tokenized as TokSymbol "::")
			name := tokens[i+1].Text
			if val, ok := namedArgs[name]; ok {
				args = append(args, val)
				b.WriteString(d.Placeholder(len(args)))
				i++
				continue
			}
		}
		b.WriteString(tok.Text)
	}
	return b.String(), args
}

var reSimpleSelect = regexp.MustCompile(`(?is)^\s*SELECT\b.+?\bFROM\s+([` + "`" + `"\[]?[a-zA-Z0-9_]+[` + "`" + `"\]]?(?:\.[` + "`" + `"\[]?[a-zA-Z0-9_]+[` + "`" + `"\]]?)?)(?:\s+(?:AS\s+)?[a-zA-Z0-9_]+)?(?:\s+WHERE\b|\s+ORDER\b|\s+LIMIT\b|\s+OFFSET\b|\s*$)`)

func (s *Service) detectEditableSelect(ctx context.Context, sess *session.PinnedSession, sqlText string, cols []driver.QueryColumn) (bool, *driver.EditableTable) {
	if sess.Conn.ReadOnly() || sess.ConnectionID == "" || len(cols) == 0 {
		return false, nil
	}
	up := strings.ToUpper(sqlText)
	if strings.Contains(up, " JOIN ") || strings.Contains(up, " GROUP BY ") || strings.Contains(up, " UNION ") || strings.Contains(up, " DISTINCT ") {
		return false, nil
	}
	m := reSimpleSelect.FindStringSubmatch(sqlText)
	if len(m) < 2 {
		return false, nil
	}
	rawRef := strings.TrimSpace(m[1])
	var schemaOrDB, tableName string
	if parts := strings.Split(rawRef, "."); len(parts) == 2 {
		schemaOrDB = trimIdentQuotes(parts[0])
		tableName = trimIdentQuotes(parts[1])
	} else {
		tableName = trimIdentQuotes(rawRef)
	}
	if tableName == "" {
		return false, nil
	}

	dbName := sess.Conn.DatabaseName()
	schemaName := sess.Conn.SchemaName()
	if schemaOrDB != "" {
		if sess.Engine == "postgresql" {
			schemaName = schemaOrDB
		} else {
			dbName = schemaOrDB
		}
	}

	// Strictly query metadata via independent MetaPool (sessionID = ""), NEVER reusing
	// sess.Conn while its streaming RowStream cursor is still open (avoids MySQL commands out of sync / PG conn busy).
	inspectCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	intro, _, _, _, err := s.resolveMetaTarget(inspectCtx, sess.ConnectionID, "", dbName, schemaName)
	if err != nil || intro == nil {
		return false, nil
	}
	insp, err := intro.InspectObject(inspectCtx, dbName, schemaName, "table", tableName)
	if err != nil || insp.Kind != "table" || len(insp.PrimaryKey) == 0 {
		return false, nil
	}

	// Ensure every primary key column is present in result columns
	colSet := make(map[string]bool, len(cols))
	for _, c := range cols {
		colSet[c.Name] = true
	}
	for _, pk := range insp.PrimaryKey {
		if !colSet[pk] {
			return false, nil
		}
	}
	return true, &driver.EditableTable{
		Database:   dbName,
		Schema:     schemaName,
		Table:      tableName,
		PrimaryKey: insp.PrimaryKey,
	}
}

func trimIdentQuotes(s string) string {
	s = strings.TrimSpace(s)
	return strings.Trim(s, "`\"[]")
}

func isDDLStatement(stmt string) bool {
	toks := sqlutil.SignificantTokens("", stmt)
	if len(toks) == 0 {
		return false
	}
	switch strings.ToUpper(toks[0].Text) {
	case "CREATE", "ALTER", "DROP", "RENAME", "TRUNCATE":
		return true
	}
	return false
}

// --- db.query.profile ---

func (s *Service) profileQuery(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		SessionID string `json:"sessionId"`
		SQL       string `json:"sql"`
		Analyze   *bool  `json:"analyze"`
	}
	if err := rpc.Decode(raw, &p); err != nil {
		return nil, err
	}
	sess, err := s.sessions.Get(p.SessionID)
	if err != nil {
		return nil, err
	}
	if sess.Engine == "redis" || sess.Engine == "mongodb" || sess.Engine == "elasticsearch" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持 SQL 查询性能剖析（Profile）")
	}

	stmts := sqlutil.Split(sess.Engine, p.SQL)
	if len(stmts) == 0 {
		return nil, rpc.Error("BAD_PARAMS", "请提供需要性能剖析的 SQL 语句")
	}
	stmtText := stmts[0].Text
	analyze := true
	if p.Analyze != nil {
		analyze = *p.Analyze
	}

	// Safety guardrail: query profiling MUST NEVER execute write or DDL statements against the database.
	if isDDLStatement(stmtText) || sqlutil.IsWriteStatement(sess.Engine, stmtText) || len(sqlutil.DetectDangerous(sess.Engine, stmts)) > 0 {
		return nil, rpc.Error("DB_PROFILE_WRITE_FORBIDDEN", "性能剖析禁止直接执行写或 DDL 语句，请仅对查询语句进行剖析")
	}

	release, err := s.acquireSessionOp(ctx, sess, true)
	if err != nil {
		return nil, err
	}
	defer release()

	switch driver.BaseSQLFamily(sess.Engine) {
	case "mysql", "mariadb":
		return s.profileMySQL(ctx, sess, stmtText, analyze)
	case "postgresql":
		return s.profilePostgres(ctx, sess, stmtText, analyze)
	case "sqlite":
		return s.profileSQLite(ctx, sess, stmtText)
	default:
		return s.profileGenericSQL(ctx, sess, stmtText, analyze)
	}
}

func (s *Service) profileMySQL(ctx context.Context, sess *session.PinnedSession, stmtText string, analyze bool) (driver.QueryProfileResult, error) {
	start := time.Now()
	statusBefore := querySessionStatusMap(ctx, sess.Conn)

	profilingEnabled := false
	if _, _, err := sess.Conn.Exec(ctx, "SET profiling = 1"); err == nil {
		profilingEnabled = true
		defer func() {
			_, _, _ = sess.Conn.Exec(context.Background(), "SET profiling = 0")
		}()
	}

	execStart := time.Now()
	var rowsScanned int64
	if isRowReturningSQL(sess.Engine, stmtText) {
		st, err := sess.Conn.Query(ctx, stmtText)
		if err != nil {
			return driver.QueryProfileResult{}, err
		}
		for st.Next() {
			if _, rErr := st.ScanRow(nil); rErr != nil {
				_ = st.Close()
				return driver.QueryProfileResult{}, rErr
			}
			rowsScanned++
			if rowsScanned >= 100000 {
				break
			}
		}
		sErr := st.Err()
		_ = st.Close()
		if sErr != nil {
			return driver.QueryProfileResult{}, sErr
		}
	} else {
		aff, _, err := sess.Conn.Exec(ctx, stmtText)
		if err != nil {
			return driver.QueryProfileResult{}, err
		}
		rowsScanned = aff
	}
	execMs := float64(time.Since(execStart).Microseconds()) / 1000.0

	statusAfter := querySessionStatusMap(ctx, sess.Conn)
	delta := computeMySQLStatusDelta(statusBefore, statusAfter)
	if rowsScanned > 0 {
		delta["Rows_returned_or_affected"] = float64(rowsScanned)
	}

	stages := []driver.QueryProfileStage{}
	if profilingEnabled {
		if qid, ok := latestMySQLProfileQueryID(ctx, sess.Conn); ok {
			if profStream, err := sess.Conn.Query(ctx, fmt.Sprintf("SHOW PROFILE ALL FOR QUERY %d", qid)); err == nil {
				cols := profStream.Columns()
				var rows [][]any
				for profStream.Next() {
					if r, rErr := profStream.ScanRow(nil); rErr == nil {
						rows = append(rows, r)
					}
				}
				_ = profStream.Close()
				stages = ParseMySQLProfileRows(cols, rows)
			}
		}
	}
	if len(stages) == 0 {
		stages = append(stages, driver.QueryProfileStage{
			Status:      "Executing",
			DurationSec: execMs / 1000.0,
		})
	}

	var explainNodes []driver.ExplainNode
	var rawText string
	if expRes, expErr := sess.Conn.Explain(ctx, stmtText, false, "json"); expErr == nil {
		explainNodes = expRes.PlanNodes
		rawText = expRes.Raw
	}
	_ = analyze

	elapsedMs := float64(time.Since(start).Microseconds()) / 1000.0
	return driver.QueryProfileResult{
		Engine:          sess.Engine,
		ElapsedMs:       roundProfileMs(elapsedMs),
		ExecutionTimeMs: ptrFloat64(roundProfileMs(execMs)),
		Stages:          stages,
		StatusDelta:     delta,
		ExplainNodes:    explainNodes,
		RawText:         rawText,
	}, nil
}

func (s *Service) profilePostgres(ctx context.Context, sess *session.PinnedSession, stmtText string, analyze bool) (driver.QueryProfileResult, error) {
	start := time.Now()
	expRes, err := sess.Conn.Explain(ctx, stmtText, analyze, "json")
	if err != nil {
		return driver.QueryProfileResult{}, err
	}
	elapsedMs := float64(time.Since(start).Microseconds()) / 1000.0

	nodes, planMs, execMs := driver.ParsePGJSONExplainProfile(expRes.Raw)
	if len(nodes) == 0 {
		nodes = expRes.PlanNodes
	}

	stages := make([]driver.QueryProfileStage, 0, 4)
	if planMs != nil {
		stages = append(stages, driver.QueryProfileStage{
			Status:         "Planning",
			DurationSec:    *planMs / 1000.0,
			SourceFunction: "planner",
		})
	}
	if execMs != nil {
		stages = append(stages, driver.QueryProfileStage{
			Status:         "Executing",
			DurationSec:    *execMs / 1000.0,
			SourceFunction: "ExecutorRun",
		})
	}
	if len(stages) == 0 {
		stages = append(stages, driver.QueryProfileStage{
			Status:      "Explain",
			DurationSec: elapsedMs / 1000.0,
		})
	}

	delta := map[string]float64{}
	var aggBuffers func(ns []driver.ExplainNode)
	aggBuffers = func(ns []driver.ExplainNode) {
		for _, n := range ns {
			if n.SharedHitBlocks != nil {
				delta["Shared_hit_blocks"] += float64(*n.SharedHitBlocks)
			}
			if n.SharedReadBlocks != nil {
				delta["Shared_read_blocks"] += float64(*n.SharedReadBlocks)
			}
			if n.SharedDirtiedBlocks != nil {
				delta["Shared_dirtied_blocks"] += float64(*n.SharedDirtiedBlocks)
			}
			if n.SharedWrittenBlocks != nil {
				delta["Shared_written_blocks"] += float64(*n.SharedWrittenBlocks)
			}
			if n.TempReadBlocks != nil {
				delta["Temp_read_blocks"] += float64(*n.TempReadBlocks)
			}
			if n.TempWrittenBlocks != nil {
				delta["Temp_written_blocks"] += float64(*n.TempWrittenBlocks)
			}
			if len(n.Children) > 0 {
				aggBuffers(n.Children)
			}
		}
	}
	aggBuffers(nodes)

	return driver.QueryProfileResult{
		Engine:          sess.Engine,
		ElapsedMs:       roundProfileMs(elapsedMs),
		PlanningTimeMs:  planMs,
		ExecutionTimeMs: execMs,
		Stages:          stages,
		StatusDelta:     delta,
		ExplainNodes:    nodes,
		RawText:         expRes.Raw,
	}, nil
}

func (s *Service) profileSQLite(ctx context.Context, sess *session.PinnedSession, stmtText string) (driver.QueryProfileResult, error) {
	totalStart := time.Now()
	changesBefore := querySingleInt64Local(ctx, sess.Conn, "SELECT total_changes()")
	pageCountBefore := querySingleInt64Local(ctx, sess.Conn, "PRAGMA page_count")
	cacheSize := querySingleInt64Local(ctx, sess.Conn, "PRAGMA cache_size")

	planStart := time.Now()
	expRes, expErr := sess.Conn.Explain(ctx, stmtText, false, "tree")
	planMs := float64(time.Since(planStart).Microseconds()) / 1000.0

	execStart := time.Now()
	var rowsCount int64
	if isRowReturningSQL(sess.Engine, stmtText) {
		st, err := sess.Conn.Query(ctx, stmtText)
		if err != nil {
			return driver.QueryProfileResult{}, err
		}
		for st.Next() {
			if _, rErr := st.ScanRow(nil); rErr != nil {
				_ = st.Close()
				return driver.QueryProfileResult{}, rErr
			}
			rowsCount++
			if rowsCount >= 100000 {
				break
			}
		}
		sErr := st.Err()
		_ = st.Close()
		if sErr != nil {
			return driver.QueryProfileResult{}, sErr
		}
	} else {
		aff, _, err := sess.Conn.Exec(ctx, stmtText)
		if err != nil {
			return driver.QueryProfileResult{}, err
		}
		rowsCount = aff
	}
	execMs := float64(time.Since(execStart).Microseconds()) / 1000.0

	changesAfter := querySingleInt64Local(ctx, sess.Conn, "SELECT total_changes()")
	pageCountAfter := querySingleInt64Local(ctx, sess.Conn, "PRAGMA page_count")

	stages := []driver.QueryProfileStage{
		{Status: "Query Plan", DurationSec: planMs / 1000.0, SourceFunction: "sqlite3_prepare_v2"},
		{Status: "Executing", DurationSec: execMs / 1000.0, SourceFunction: "sqlite3_step"},
	}
	delta := map[string]float64{
		"Rows_processed": float64(rowsCount),
		"Page_count":     float64(pageCountAfter),
		"Cache_size":     float64(cacheSize),
	}
	if changesAfter > changesBefore {
		delta["Total_changes_delta"] = float64(changesAfter - changesBefore)
	}
	if pageCountAfter != pageCountBefore {
		delta["Page_count_delta"] = float64(pageCountAfter - pageCountBefore)
	}

	var nodes []driver.ExplainNode
	rawText := ""
	if expErr == nil {
		nodes = expRes.PlanNodes
		rawText = expRes.Raw
	}
	elapsedMs := float64(time.Since(totalStart).Microseconds()) / 1000.0
	return driver.QueryProfileResult{
		Engine:          sess.Engine,
		ElapsedMs:       roundProfileMs(elapsedMs),
		PlanningTimeMs:  ptrFloat64(roundProfileMs(planMs)),
		ExecutionTimeMs: ptrFloat64(roundProfileMs(execMs)),
		Stages:          stages,
		StatusDelta:     delta,
		ExplainNodes:    nodes,
		RawText:         rawText,
	}, nil
}

func (s *Service) profileGenericSQL(ctx context.Context, sess *session.PinnedSession, stmtText string, analyze bool) (driver.QueryProfileResult, error) {
	totalStart := time.Now()
	planStart := time.Now()
	expRes, expErr := sess.Conn.Explain(ctx, stmtText, analyze, "text")
	planMs := float64(time.Since(planStart).Microseconds()) / 1000.0

	execStart := time.Now()
	var rowsCount int64
	if isRowReturningSQL(sess.Engine, stmtText) {
		st, err := sess.Conn.Query(ctx, stmtText)
		if err != nil {
			return driver.QueryProfileResult{}, err
		}
		for st.Next() {
			if _, rErr := st.ScanRow(nil); rErr != nil {
				_ = st.Close()
				return driver.QueryProfileResult{}, rErr
			}
			rowsCount++
			if rowsCount >= 100000 {
				break
			}
		}
		sErr := st.Err()
		_ = st.Close()
		if sErr != nil {
			return driver.QueryProfileResult{}, sErr
		}
	} else {
		aff, _, err := sess.Conn.Exec(ctx, stmtText)
		if err != nil {
			return driver.QueryProfileResult{}, err
		}
		rowsCount = aff
	}
	execMs := float64(time.Since(execStart).Microseconds()) / 1000.0

	var nodes []driver.ExplainNode
	rawText := ""
	if expErr == nil {
		nodes = expRes.PlanNodes
		rawText = expRes.Raw
	}
	elapsedMs := float64(time.Since(totalStart).Microseconds()) / 1000.0
	return driver.QueryProfileResult{
		Engine:          sess.Engine,
		ElapsedMs:       roundProfileMs(elapsedMs),
		PlanningTimeMs:  ptrFloat64(roundProfileMs(planMs)),
		ExecutionTimeMs: ptrFloat64(roundProfileMs(execMs)),
		Stages: []driver.QueryProfileStage{
			{Status: "Explain", DurationSec: planMs / 1000.0},
			{Status: "Executing", DurationSec: execMs / 1000.0},
		},
		StatusDelta:  map[string]float64{"Rows_processed": float64(rowsCount)},
		ExplainNodes: nodes,
		RawText:      rawText,
	}, nil
}

// ParseMySQLProfileRows parses tabular rows from `SHOW PROFILE ALL FOR QUERY <N>` into QueryProfileStage slices.
func ParseMySQLProfileRows(cols []driver.QueryColumn, rows [][]any) []driver.QueryProfileStage {
	idxByName := make(map[string]int, len(cols))
	for i, c := range cols {
		idxByName[strings.ToLower(strings.TrimSpace(c.Name))] = i
	}
	getFloat := func(row []any, key string) *float64 {
		i, ok := idxByName[key]
		if !ok || i >= len(row) || row[i] == nil {
			return nil
		}
		var f float64
		if _, err := fmt.Sscanf(strings.TrimSpace(fmt.Sprint(row[i])), "%f", &f); err == nil {
			return &f
		}
		return nil
	}
	getInt64 := func(row []any, key string) *int64 {
		i, ok := idxByName[key]
		if !ok || i >= len(row) || row[i] == nil {
			return nil
		}
		var n int64
		if _, err := fmt.Sscanf(strings.TrimSpace(fmt.Sprint(row[i])), "%d", &n); err == nil {
			return &n
		}
		return nil
	}
	getStr := func(row []any, key string) string {
		i, ok := idxByName[key]
		if !ok || i >= len(row) || row[i] == nil {
			return ""
		}
		return strings.TrimSpace(fmt.Sprint(row[i]))
	}

	out := make([]driver.QueryProfileStage, 0, len(rows))
	for _, r := range rows {
		status := getStr(r, "status")
		if status == "" {
			continue
		}
		dur := 0.0
		if d := getFloat(r, "duration"); d != nil {
			dur = *d
		}
		out = append(out, driver.QueryProfileStage{
			Status:             status,
			DurationSec:        dur,
			CPUUserSec:         getFloat(r, "cpu_user"),
			CPUSystemSec:       getFloat(r, "cpu_system"),
			ContextVoluntary:   getInt64(r, "context_voluntary"),
			ContextInvoluntary: getInt64(r, "context_involuntary"),
			BlockOpsIn:         getInt64(r, "block_ops_in"),
			BlockOpsOut:        getInt64(r, "block_ops_out"),
			SourceFunction:     getStr(r, "source_function"),
		})
	}
	return out
}

func querySessionStatusMap(ctx context.Context, conn driver.PinnedConn) map[string]float64 {
	out := map[string]float64{}
	st, err := conn.Query(ctx, "SHOW SESSION STATUS")
	if err != nil {
		return out
	}
	defer st.Close()
	for st.Next() {
		r, rErr := st.ScanRow(nil)
		if rErr != nil || len(r) < 2 || r[0] == nil || r[1] == nil {
			continue
		}
		k := strings.TrimSpace(fmt.Sprint(r[0]))
		var v float64
		if _, err := fmt.Sscanf(strings.TrimSpace(fmt.Sprint(r[1])), "%f", &v); err == nil {
			out[k] = v
		}
	}
	return out
}

func computeMySQLStatusDelta(before, after map[string]float64) map[string]float64 {
	delta := map[string]float64{}
	for k, av := range after {
		bv := before[k]
		diff := av - bv
		if diff <= 0 {
			continue
		}
		if strings.HasPrefix(k, "Handler_") || strings.HasPrefix(k, "Created_tmp_") ||
			strings.HasPrefix(k, "Sort_") || strings.HasPrefix(k, "Select_") ||
			strings.HasPrefix(k, "Innodb_rows_") || k == "Questions" || k == "Queries" {
			delta[k] = diff
		}
	}
	return delta
}

func latestMySQLProfileQueryID(ctx context.Context, conn driver.PinnedConn) (int64, bool) {
	st, err := conn.Query(ctx, "SHOW PROFILES")
	if err != nil {
		return 0, false
	}
	defer st.Close()
	var lastID int64
	found := false
	for st.Next() {
		r, rErr := st.ScanRow(nil)
		if rErr == nil && len(r) > 0 && r[0] != nil {
			var id int64
			if _, sErr := fmt.Sscanf(strings.TrimSpace(fmt.Sprint(r[0])), "%d", &id); sErr == nil {
				lastID = id
				found = true
			}
		}
	}
	return lastID, found
}

func querySingleInt64Local(ctx context.Context, conn driver.PinnedConn, q string) int64 {
	st, err := conn.Query(ctx, q)
	if err != nil {
		return 0
	}
	defer st.Close()
	if st.Next() {
		if r, rErr := st.ScanRow(nil); rErr == nil && len(r) > 0 && r[0] != nil {
			switch x := r[0].(type) {
			case int64:
				return x
			case int:
				return int64(x)
			case float64:
				return int64(x)
			default:
				var n int64
				_, _ = fmt.Sscanf(strings.TrimSpace(fmt.Sprint(x)), "%d", &n)
				return n
			}
		}
	}
	return 0
}

func ptrFloat64(v float64) *float64 { return &v }

func roundProfileMs(v float64) float64 {
	return float64(int64(v*1000+0.5)) / 1000.0
}
