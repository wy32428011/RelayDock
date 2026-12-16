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

			resIdx := resultSetCount
			resultSetCount++

			cols := stream.Columns()
			editable, editTable := s.detectEditableSelect(ctx, sess, st.Text, cols)
			s.emitter.EmitMeta(sess.ID, sess.NextSeq(), session.QueryResultMeta{
				ExecutionID:    execID,
				ResultIndex:    resIdx,
				StatementIndex: stmtIdx,
				StatementSQL:   redactedStmt,
				Columns:        cols,
				Editable:       editable,
				EditableTable:  editTable,
				HasRows:        true,
			})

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

			cursorID := ""
			if hasMore && ctx.Err() == nil && streamErr == nil && len(stmts)-1 == stmtIdx {
				// Transfer cancel ownership to the open cursor so database/sql rows stay alive across fetchMore calls.
				onClose := cancel
				cancel = nil
				cursorID = s.sessions.Cursors.Register(sess.ID, execID, resIdx, stream, len(rows), onClose)
			} else {
				_ = stream.Close()
				if hasMore && len(stmts)-1 > stmtIdx {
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
			}

			s.emitter.EmitChunk(sess.ID, sess.NextSeq, session.QueryRowChunk{
				ExecutionID: execID,
				ResultIndex: resIdx,
				CursorID:    cursorID,
				Offset:      0,
				Rows:        rows,
				HasMore:     hasMore,
			})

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
