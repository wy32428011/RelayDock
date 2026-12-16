package bi

import (
	"strings"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

var forbiddenWriteKeywords = map[string]struct{}{
	"INSERT":   {},
	"UPDATE":   {},
	"DELETE":   {},
	"DROP":     {},
	"ALTER":    {},
	"CREATE":   {},
	"TRUNCATE": {},
	"GRANT":    {},
	"REVOKE":   {},
	"CALL":     {},
	"EXEC":     {},
	"EXECUTE":  {},
	"MERGE":    {},
	"REPLACE":  {},
	"VACUUM":   {},
	"ATTACH":   {},
	"DETACH":   {},
	"COPY":     {},
	"LOAD":     {},
	"DO":       {},
	"LOCK":     {},
	"UNLOCK":   {},
	"FLUSH":    {},
	"KILL":     {},
	"RENAME":   {},
	"SET":      {},
	"BEGIN":    {},
	"COMMIT":   {},
	"ROLLBACK": {},
}

// ValidateReadOnlySQL strictly enforces that BI db_query SQL is a SINGLE read-only statement
// (SELECT, WITH ... SELECT, EXPLAIN, SHOW, read-only PRAGMA, VALUES, DESCRIBE/DESC).
// Any multi-statement script, DML/DDL/DCL verb, writable CTE (WITH x AS (DELETE ...)),
// SELECT ... INTO, or locking clause is rejected with DB_BI_QUERY_FORBIDDEN.
func ValidateReadOnlySQL(dialect, rawSQL string) (string, error) {
	trimmed := strings.TrimSpace(rawSQL)
	if trimmed == "" {
		return "", rpc.Error("BAD_PARAMS", "BI 查询 SQL 不能为空")
	}

	stmts := sqlutil.Split(dialect, trimmed)
	if len(stmts) == 0 {
		return "", rpc.Error("BAD_PARAMS", "BI 查询 SQL 不能为空")
	}
	if len(stmts) > 1 {
		return "", rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源仅允许单条只读查询，已拦截多语句 SQL")
	}

	stmt := strings.TrimSpace(stmts[0].Text)
	toks := sqlutil.SignificantTokens(dialect, stmt)
	if len(toks) == 0 {
		return "", rpc.Error("BAD_PARAMS", "BI 查询 SQL 不能为空")
	}

	// Reject any embedded statement terminator outside quotes/comments.
	for _, t := range toks {
		if t.Kind == sqlutil.TokSymbol && t.Text == ";" {
			return "", rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源仅允许单条只读查询，已拦截分号多语句")
		}
	}

	// Base check via shared sqlutil read-only analyzer.
	if sqlutil.IsWriteStatement(dialect, stmt) {
		return "", rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源仅允许只读查询，已拦截写入或结构变更语句")
	}

	first := strings.ToUpper(toks[0].Text)
	switch first {
	case "SELECT":
		if hasForbiddenSelectModifiers(toks, 1) {
			return "", rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源禁止 SELECT ... INTO / FOR UPDATE 等带副作用的查询")
		}
		return stmt, nil

	case "WITH":
		if err := validateReadOnlyCTE(toks); err != nil {
			return "", err
		}
		return stmt, nil

	case "SHOW", "DESCRIBE", "DESC", "VALUES":
		return stmt, nil

	case "EXPLAIN":
		// Reject EXPLAIN ANALYZE or any EXPLAIN wrapping a write verb.
		for i := 1; i < len(toks); i++ {
			if toks[i].Kind == sqlutil.TokWord {
				up := strings.ToUpper(toks[i].Text)
				if up == "ANALYZE" {
					return "", rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源禁止执行可能触发副作用的 EXPLAIN ANALYZE")
				}
				if _, banned := forbiddenWriteKeywords[up]; banned {
					return "", rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源禁止对写入或结构变更语句运行 EXPLAIN")
				}
			}
		}
		return stmt, nil

	case "PRAGMA":
		// Already passed sqlutil.IsWriteStatement (which blocks '=' and mutating PRAGMAs).
		return stmt, nil

	default:
		return "", rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源仅允许 SELECT / WITH ... SELECT / EXPLAIN / SHOW / PRAGMA 只读查询，已拦截 "+first)
	}
}

func validateReadOnlyCTE(toks []sqlutil.Token) error {
	depth := 0
	foundMainSelect := false
	for i := 1; i < len(toks); i++ {
		t := toks[i]
		if t.Kind == sqlutil.TokSymbol {
			switch t.Text {
			case "(":
				depth++
			case ")":
				if depth > 0 {
					depth--
				}
			}
			continue
		}
		if t.Kind != sqlutil.TokWord {
			continue
		}
		up := strings.ToUpper(t.Text)
		// Block writable CTEs (e.g. PostgreSQL WITH d AS (DELETE FROM t RETURNING *) SELECT ...)
		// and any write keyword appearing as a statement verb inside or after CTEs.
		if _, banned := forbiddenWriteKeywords[up]; banned {
			// Ensure it is not a column/table identifier right after a dot (e.g. t.update) or AS alias.
			if !isIdentifierContext(toks, i) {
				return rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源禁止包含写入操作（"+up+"）的 CTE 查询")
			}
		}
		if depth == 0 && (up == "SELECT" || up == "VALUES") {
			foundMainSelect = true
			if hasForbiddenSelectModifiers(toks, i+1) {
				return rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源禁止 SELECT ... INTO / FOR UPDATE 等带副作用的查询")
			}
		}
	}
	if !foundMainSelect {
		return rpc.Error("DB_BI_QUERY_FORBIDDEN", "BI 数据源 WITH 查询的主语句必须为只读 SELECT")
	}
	return nil
}

func hasForbiddenSelectModifiers(toks []sqlutil.Token, start int) bool {
	depth := 0
	for i := start; i < len(toks); i++ {
		t := toks[i]
		if t.Kind == sqlutil.TokSymbol {
			if t.Text == "(" {
				depth++
			} else if t.Text == ")" && depth > 0 {
				depth--
			}
			continue
		}
		if depth != 0 || t.Kind != sqlutil.TokWord {
			continue
		}
		up := strings.ToUpper(t.Text)
		if up == "INTO" && !isIdentifierContext(toks, i) {
			return true
		}
		if up == "FOR" && i+1 < len(toks) && toks[i+1].Kind == sqlutil.TokWord {
			next := strings.ToUpper(toks[i+1].Text)
			if next == "UPDATE" || next == "SHARE" || next == "NO" {
				return true
			}
		}
		if up == "LOCK" && i+2 < len(toks) && strings.EqualFold(toks[i+1].Text, "IN") {
			return true
		}
	}
	return false
}

func isIdentifierContext(toks []sqlutil.Token, idx int) bool {
	if idx > 0 {
		prev := toks[idx-1]
		if prev.Kind == sqlutil.TokSymbol && prev.Text == "." {
			return true
		}
		if prev.Kind == sqlutil.TokWord && strings.EqualFold(prev.Text, "AS") {
			return true
		}
	}
	return false
}
