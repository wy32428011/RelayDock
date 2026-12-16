package sqlutil

import (
	"fmt"
	"strings"
	"unicode/utf8"
)

// Diagnostic mirrors DbSqlDiagnostic in packages/protocol/index.ts.
type Diagnostic struct {
	Severity   string `json:"severity"` // "error" | "warning" | "info"
	Code       string `json:"code"`
	Message    string `json:"message"`
	Suggestion string `json:"suggestion,omitempty"`
	StartLine  int    `json:"startLine"`
	StartCol   int    `json:"startCol"`
	EndLine    int    `json:"endLine"`
	EndCol     int    `json:"endCol"`
}

// Lint runs offline, multi-dialect static SQL analysis and returns diagnostics
// with accurate 1-based start/end line and column positions.
func Lint(dialect, sqlText string) []Diagnostic {
	out := make([]Diagnostic, 0)
	if strings.TrimSpace(sqlText) == "" {
		out = append(out, Diagnostic{
			Severity:   "info",
			Code:       "SQL_EMPTY_STATEMENT",
			Message:    "SQL 脚本文本为空",
			Suggestion: "请输入至少一条有效的 SQL 查询或维护语句",
			StartLine:  1,
			StartCol:   1,
			EndLine:    1,
			EndCol:     1,
		})
		return out
	}

	// 1. Lexical pass: detect unclosed strings, identifiers, block comments, dollar-quotes,
	//    unmatched/unclosed parentheses, and empty semicolon statements.
	lexDiags := lintLexicalStructure(dialect, sqlText)
	out = append(out, lexDiags...)

	// 2. Statement-level static analysis (safety, syntax traps, performance hints).
	stmts := Split(dialect, sqlText)
	for _, st := range stmts {
		stmtDiags := lintStatement(dialect, st)
		out = append(out, stmtDiags...)
	}

	return out
}

type parenFrame struct {
	ch   byte
	line int
	col  int
}

func lintLexicalStructure(dialect, s string) []Diagnostic {
	var diags []Diagnostic
	mysqlMode := isMySQLDialect(dialect)
	pgMode := isPostgresDialect(dialect)
	mssqlMode := isMSSQLDialect(dialect)
	sqliteMode := isSQLiteDialect(dialect)

	n := len(s)
	line, col := 1, 1
	advance := func(ch byte) {
		if ch == '\n' {
			line++
			col = 1
		} else {
			col++
		}
	}

	var parens []parenFrame
	hasCodeSinceSemi := false
	seenAnySemi := false
	semiLine, semiCol := 1, 1

	i := 0
	for i < n {
		ch := s[i]

		// Whitespace
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			advance(ch)
			i++
			continue
		}

		// Line comment --
		if ch == '-' && i+1 < n && s[i+1] == '-' {
			isLineComment := !mysqlMode || i+2 == n || s[i+2] == ' ' || s[i+2] == '\t' || s[i+2] == '\r' || s[i+2] == '\n'
			if isLineComment {
				advance('-')
				advance('-')
				i += 2
				for i < n && s[i] != '\n' {
					advance(s[i])
					i++
				}
				continue
			}
		}

		// MySQL # line comment
		if mysqlMode && ch == '#' {
			advance(ch)
			i++
			for i < n && s[i] != '\n' {
				advance(s[i])
				i++
			}
			continue
		}

		// Block comment /* ... */
		if ch == '/' && i+1 < n && s[i+1] == '*' {
			sl, sc := line, col
			advance('/')
			advance('*')
			i += 2
			depth := 1
			for i < n && depth > 0 {
				if pgMode && s[i] == '/' && i+1 < n && s[i+1] == '*' {
					depth++
					advance('/')
					advance('*')
					i += 2
					continue
				}
				if s[i] == '*' && i+1 < n && s[i+1] == '/' {
					depth--
					advance('*')
					advance('/')
					i += 2
					continue
				}
				advance(s[i])
				i++
			}
			if depth > 0 {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_UNCLOSED_COMMENT",
					Message:    "块注释 /* 未闭合",
					Suggestion: "请在注释末尾补充闭合标记 */",
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    line,
					EndCol:     max(col, 1),
				})
			}
			continue
		}

		// Single-quoted string literal
		if ch == '\'' {
			hasCodeSinceSemi = true
			sl, sc := line, col
			advance(ch)
			i++
			closed := false
			for i < n {
				c := s[i]
				if mysqlMode && c == '\\' && i+1 < n {
					advance(c)
					advance(s[i+1])
					i += 2
					continue
				}
				if c == '\'' {
					advance(c)
					i++
					if i < n && s[i] == '\'' {
						advance(s[i])
						i++
						continue
					}
					closed = true
					break
				}
				advance(c)
				i++
			}
			if !closed {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_UNCLOSED_STRING",
					Message:    "单引号字符串字面量未闭合",
					Suggestion: "请检查字符串末尾是否遗漏闭合单引号 ' 或需要转义 ''",
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    line,
					EndCol:     max(col, 1),
				})
			}
			continue
		}

		// PostgreSQL dollar-quoted string
		if pgMode && ch == '$' {
			if tag, ok := parseDollarTag(s, i); ok {
				hasCodeSinceSemi = true
				sl, sc := line, col
				for k := 0; k < len(tag); k++ {
					advance(s[i+k])
				}
				i += len(tag)
				closed := false
				for i < n {
					if strings.HasPrefix(s[i:], tag) {
						for k := 0; k < len(tag); k++ {
							advance(s[i+k])
						}
						i += len(tag)
						closed = true
						break
					}
					advance(s[i])
					i++
				}
				if !closed {
					diags = append(diags, Diagnostic{
						Severity:   "error",
						Code:       "SQL_UNCLOSED_STRING",
						Message:    fmt.Sprintf("PostgreSQL 美元引号字面量 %s 未闭合", tag),
						Suggestion: fmt.Sprintf("请在末尾补充闭合标签 %s", tag),
						StartLine:  sl,
						StartCol:   sc,
						EndLine:    line,
						EndCol:     max(col, 1),
					})
				}
				continue
			}
		}

		// Double-quoted identifier / string
		if ch == '"' {
			hasCodeSinceSemi = true
			sl, sc := line, col
			advance(ch)
			i++
			closed := false
			for i < n {
				c := s[i]
				if mysqlMode && c == '\\' && i+1 < n {
					advance(c)
					advance(s[i+1])
					i += 2
					continue
				}
				if c == '"' {
					advance(c)
					i++
					if i < n && s[i] == '"' {
						advance(s[i])
						i++
						continue
					}
					closed = true
					break
				}
				advance(c)
				i++
			}
			if !closed {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_UNCLOSED_IDENT",
					Message:    "双引号标识符未闭合",
					Suggestion: `请在标识符末尾补充闭合双引号 "`,
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    line,
					EndCol:     max(col, 1),
				})
			}
			continue
		}

		// Backtick identifier (MySQL / SQLite)
		if ch == '`' && (mysqlMode || sqliteMode || strings.TrimSpace(dialect) == "") {
			hasCodeSinceSemi = true
			sl, sc := line, col
			advance(ch)
			i++
			closed := false
			for i < n {
				c := s[i]
				if c == '`' {
					advance(c)
					i++
					if i < n && s[i] == '`' {
						advance(s[i])
						i++
						continue
					}
					closed = true
					break
				}
				advance(c)
				i++
			}
			if !closed {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_UNCLOSED_IDENT",
					Message:    "反引号标识符未闭合",
					Suggestion: "请在标识符末尾补充闭合反引号 `",
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    line,
					EndCol:     max(col, 1),
				})
			}
			continue
		}

		// Bracket identifier (MSSQL / SQLite)
		if ch == '[' && (mssqlMode || sqliteMode) {
			hasCodeSinceSemi = true
			sl, sc := line, col
			advance(ch)
			i++
			closed := false
			for i < n {
				c := s[i]
				if c == ']' {
					advance(c)
					i++
					if i < n && s[i] == ']' {
						advance(s[i])
						i++
						continue
					}
					closed = true
					break
				}
				advance(c)
				i++
			}
			if !closed {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_UNCLOSED_IDENT",
					Message:    "方括号标识符未闭合",
					Suggestion: "请在标识符末尾补充闭合方括号 ]",
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    line,
					EndCol:     max(col, 1),
				})
			}
			continue
		}

		// Parentheses balance tracking
		if ch == '(' {
			hasCodeSinceSemi = true
			parens = append(parens, parenFrame{ch: '(', line: line, col: col})
			advance(ch)
			i++
			continue
		}
		if ch == ')' {
			hasCodeSinceSemi = true
			if len(parens) == 0 {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_UNMATCHED_PAREN",
					Message:    "存在多余的右括号 )",
					Suggestion: "请检查括号配对并删除多余的 )",
					StartLine:  line,
					StartCol:   col,
					EndLine:    line,
					EndCol:     col + 1,
				})
			} else {
				parens = parens[:len(parens)-1]
			}
			advance(ch)
			i++
			continue
		}

		// Empty statements (;;)
		if ch == ';' {
			if !hasCodeSinceSemi && seenAnySemi {
				diags = append(diags, Diagnostic{
					Severity:   "info",
					Code:       "SQL_EMPTY_STATEMENT",
					Message:    "存在连续分号导致的空语句",
					Suggestion: "可移除多余的分号 ; 以保持脚本整洁",
					StartLine:  semiLine,
					StartCol:   semiCol,
					EndLine:    line,
					EndCol:     col + 1,
				})
			}
			seenAnySemi = true
			semiLine, semiCol = line, col
			hasCodeSinceSemi = false
			advance(ch)
			i++
			continue
		}

		hasCodeSinceSemi = true
		advance(ch)
		i++
	}

	for _, p := range parens {
		diags = append(diags, Diagnostic{
			Severity:   "error",
			Code:       "SQL_UNCLOSED_PAREN",
			Message:    "左括号 ( 未闭合",
			Suggestion: "请补充对应的右括号 )",
			StartLine:  p.line,
			StartCol:   p.col,
			EndLine:    line,
			EndCol:     max(col, 1),
		})
	}

	return diags
}

func stmtSpan(st Statement) (startLine, startCol, endLine, endCol int) {
	startLine = max(st.StartLine, 1)
	startCol = max(st.StartCol, 1)
	lines := strings.Split(st.Text, "\n")
	endLine = startLine + len(lines) - 1
	lastLine := lines[len(lines)-1]
	lastCols := utf8.RuneCountInString(lastLine)
	if len(lines) == 1 {
		endCol = startCol + max(lastCols-1, 0)
	} else {
		endCol = max(lastCols, 1)
	}
	return
}

func tokenSpanInStmt(st Statement, tok Token) (startLine, startCol, endLine, endCol int) {
	// Tokenize returns 1-based line/col relative to st.Text
	baseLine := max(st.StartLine, 1)
	baseCol := max(st.StartCol, 1)
	startLine = baseLine + tok.Line - 1
	if tok.Line == 1 {
		startCol = baseCol + tok.Col - 1
	} else {
		startCol = max(tok.Col, 1)
	}
	parts := strings.Split(tok.Text, "\n")
	endLine = startLine + len(parts) - 1
	lastCols := utf8.RuneCountInString(parts[len(parts)-1])
	if len(parts) == 1 {
		endCol = startCol + max(lastCols, 1)
	} else {
		endCol = max(lastCols, 1)
	}
	return
}

func lintStatement(dialect string, st Statement) []Diagnostic {
	var diags []Diagnostic
	toks := SignificantTokens(dialect, st.Text)
	if len(toks) == 0 {
		return nil
	}

	sl, sc, el, ec := stmtSpan(st)
	firstUp := strings.ToUpper(toks[0].Text)

	// 1. Duplicate commas (, ,) and trailing commas before clause keywords or ')'
	for i := 0; i < len(toks); i++ {
		if toks[i].Kind != TokSymbol || toks[i].Text != "," {
			continue
		}
		if i+1 >= len(toks) {
			tl, tc, tel, tec := tokenSpanInStmt(st, toks[i])
			diags = append(diags, Diagnostic{
				Severity:   "error",
				Code:       "SQL_TRAILING_COMMA",
				Message:    "语句末尾存在多余的尾随逗号 ,",
				Suggestion: "请删除多余的逗号",
				StartLine:  tl,
				StartCol:   tc,
				EndLine:    tel,
				EndCol:     tec,
			})
			continue
		}
		next := toks[i+1]
		if next.Kind == TokSymbol && next.Text == "," {
			tl, tc, _, _ := tokenSpanInStmt(st, toks[i])
			_, _, tel, tec := tokenSpanInStmt(st, next)
			diags = append(diags, Diagnostic{
				Severity:   "error",
				Code:       "SQL_DUPLICATE_COMMA",
				Message:    "存在重复连续逗号 , ,",
				Suggestion: "请移除多余的逗号并检查列表项是否遗漏",
				StartLine:  tl,
				StartCol:   tc,
				EndLine:    tel,
				EndCol:     tec,
			})
			continue
		}
		if next.Kind == TokSymbol && next.Text == ")" {
			tl, tc, tel, tec := tokenSpanInStmt(st, toks[i])
			diags = append(diags, Diagnostic{
				Severity:   "error",
				Code:       "SQL_TRAILING_COMMA",
				Message:    "右括号 ) 前存在多余的尾随逗号 ,",
				Suggestion: "请删除 ) 前多余的逗号",
				StartLine:  tl,
				StartCol:   tc,
				EndLine:    tel,
				EndCol:     tec,
			})
			continue
		}
		if next.Kind == TokWord {
			nu := strings.ToUpper(next.Text)
			switch nu {
			case "FROM", "WHERE", "GROUP", "ORDER", "HAVING", "LIMIT", "OFFSET", "SET", "VALUES", "UNION", "INTO", "RETURNING":
				tl, tc, tel, tec := tokenSpanInStmt(st, toks[i])
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_TRAILING_COMMA",
					Message:    fmt.Sprintf("关键字 %s 前存在多余的尾随逗号 ,", nu),
					Suggestion: fmt.Sprintf("请删除 %s 前的尾随逗号", nu),
					StartLine:  tl,
					StartCol:   tc,
					EndLine:    tel,
					EndCol:     tec,
				})
			}
		}
	}

	// 2. Dangerous UPDATE / DELETE without WHERE (top-level)
	if firstUp == "UPDATE" || firstUp == "DELETE" {
		hasWhere := false
		depth := 0
		for _, tok := range toks {
			if tok.Kind == TokSymbol {
				if tok.Text == "(" {
					depth++
				} else if tok.Text == ")" && depth > 0 {
					depth--
				}
				continue
			}
			if depth == 0 && tok.Kind == TokWord && strings.EqualFold(tok.Text, "WHERE") {
				hasWhere = true
				break
			}
		}
		if !hasWhere {
			if firstUp == "UPDATE" {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_UPDATE_NO_WHERE",
					Message:    "UPDATE 语句缺少 WHERE 条件，将影响整张表",
					Suggestion: "补充主键或索引列 WHERE 过滤条件后再执行",
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    el,
					EndCol:     ec,
				})
			} else {
				diags = append(diags, Diagnostic{
					Severity:   "error",
					Code:       "SQL_DELETE_NO_WHERE",
					Message:    "DELETE 语句缺少 WHERE 条件，将清空整张表数据",
					Suggestion: "补充明确的 WHERE 过滤条件后再执行",
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    el,
					EndCol:     ec,
				})
			}
		}
	}

	// 3. Destructive DROP / TRUNCATE / ALTER DROP warnings
	switch firstUp {
	case "DROP":
		diags = append(diags, Diagnostic{
			Severity:   "warning",
			Code:       "SQL_DESTRUCTIVE_DROP",
			Message:    "DROP 语句属于破坏性操作，将永久删除目标数据库对象",
			Suggestion: "执行前请确认目标库与环境标签，并确保已做好备份",
			StartLine:  sl,
			StartCol:   sc,
			EndLine:    el,
			EndCol:     ec,
		})
	case "TRUNCATE":
		diags = append(diags, Diagnostic{
			Severity:   "warning",
			Code:       "SQL_DESTRUCTIVE_TRUNCATE",
			Message:    "TRUNCATE 语句将快速清空整张表数据且通常无法回滚",
			Suggestion: "请确认是否需要提前备份或改用带 WHERE 的 DELETE",
			StartLine:  sl,
			StartCol:   sc,
			EndLine:    el,
			EndCol:     ec,
		})
	case "ALTER":
		for i := 1; i+1 < len(toks); i++ {
			if toks[i].Kind == TokWord && strings.EqualFold(toks[i].Text, "DROP") {
				nu := strings.ToUpper(toks[i+1].Text)
				if nu == "COLUMN" || nu == "TABLE" || nu == "PARTITION" || nu == "PRIMARY" {
					diags = append(diags, Diagnostic{
						Severity:   "warning",
						Code:       "SQL_DESTRUCTIVE_ALTER_DROP",
						Message:    fmt.Sprintf("ALTER ... DROP %s 可能导致数据丢失或约束破坏", nu),
						Suggestion: "建议先在测试库验证并备份相关表数据",
						StartLine:  sl,
						StartCol:   sc,
						EndLine:    el,
						EndCol:     ec,
					})
					break
				}
			}
		}
	}

	// 4. SELECT * performance advice (exclude COUNT(*) and EXISTS(SELECT * ...))
	if firstUp == "SELECT" || firstUp == "WITH" {
		depth := 0
		inSelectList := false
		for i := 0; i < len(toks); i++ {
			tok := toks[i]
			if tok.Kind == TokSymbol {
				if tok.Text == "(" {
					depth++
				} else if tok.Text == ")" && depth > 0 {
					depth--
				}
			}
			if depth == 0 && tok.Kind == TokWord {
				up := strings.ToUpper(tok.Text)
				if up == "SELECT" {
					inSelectList = true
					continue
				}
				if up == "FROM" || up == "INTO" || up == "WHERE" {
					inSelectList = false
					continue
				}
			}
			if depth == 0 && inSelectList && tok.Kind == TokSymbol && tok.Text == "*" {
				// Exclude COUNT(*) (already depth > 0, double check prev token != "(")
				if i > 0 && toks[i-1].Kind == TokSymbol && toks[i-1].Text == "(" {
					continue
				}
				diags = append(diags, Diagnostic{
					Severity:   "warning",
					Code:       "SQL_SELECT_STAR",
					Message:    "建议显式列出所需列名而非使用 SELECT *",
					Suggestion: "将 SELECT * 替换为具体字段列表以减少网络传输与回表开销",
					StartLine:  sl,
					StartCol:   sc,
					EndLine:    el,
					EndCol:     ec,
				})
				break
			}
		}
	}

	// 5. ORDER BY without LIMIT / FETCH / TOP in top-level SELECT
	if firstUp == "SELECT" || firstUp == "WITH" {
		depth := 0
		hasOrderBy := false
		hasLimit := false
		var orderTok Token
		for i := 0; i < len(toks); i++ {
			tok := toks[i]
			if tok.Kind == TokSymbol {
				if tok.Text == "(" {
					depth++
				} else if tok.Text == ")" && depth > 0 {
					depth--
				}
				continue
			}
			if depth != 0 || tok.Kind != TokWord {
				continue
			}
			up := strings.ToUpper(tok.Text)
			if up == "ORDER" && i+1 < len(toks) && toks[i+1].Kind == TokWord && strings.EqualFold(toks[i+1].Text, "BY") {
				hasOrderBy = true
				orderTok = tok
			}
			if up == "LIMIT" || up == "FETCH" || up == "TOP" || up == "ROWNUM" {
				hasLimit = true
			}
		}
		if hasOrderBy && !hasLimit {
			tl, tc, tel, tec := tokenSpanInStmt(st, orderTok)
			diags = append(diags, Diagnostic{
				Severity:   "info",
				Code:       "SQL_ORDER_WITHOUT_LIMIT",
				Message:    "ORDER BY 查询未指定 LIMIT/FETCH 上限，结果集较大时可能引发全量排序开销",
				Suggestion: "如仅需展示前 N 条结果，请补充 LIMIT 或 FETCH FIRST 子句",
				StartLine:  tl,
				StartCol:   tc,
				EndLine:    tel,
				EndCol:     tec,
			})
		}
	}

	// 6. NOT IN potential NULL trap: NOT IN (SELECT ...) or NOT IN (..., NULL, ...)
	for i := 0; i+2 < len(toks); i++ {
		if toks[i].Kind == TokWord && strings.EqualFold(toks[i].Text, "NOT") &&
			toks[i+1].Kind == TokWord && strings.EqualFold(toks[i+1].Text, "IN") &&
			toks[i+2].Kind == TokSymbol && toks[i+2].Text == "(" {
			hasSubqueryOrNull := false
			innerDepth := 1
			endIdx := i + 2
			for j := i + 3; j < len(toks) && innerDepth > 0; j++ {
				endIdx = j
				if toks[j].Kind == TokSymbol {
					if toks[j].Text == "(" {
						innerDepth++
					} else if toks[j].Text == ")" {
						innerDepth--
					}
					continue
				}
				if innerDepth == 1 && toks[j].Kind == TokWord {
					ju := strings.ToUpper(toks[j].Text)
					if ju == "SELECT" || ju == "NULL" {
						hasSubqueryOrNull = true
					}
				}
			}
			if hasSubqueryOrNull {
				tl, tc, _, _ := tokenSpanInStmt(st, toks[i])
				_, _, tel, tec := tokenSpanInStmt(st, toks[endIdx])
				diags = append(diags, Diagnostic{
					Severity:   "warning",
					Code:       "SQL_NOT_IN_NULL_TRAP",
					Message:    "NOT IN 包含子查询或 NULL 值时，若集合中出现 NULL 将导致整条筛选条件返回空集",
					Suggestion: "建议改用 NOT EXISTS 或在子查询中补充 IS NOT NULL 条件",
					StartLine:  tl,
					StartCol:   tc,
					EndLine:    tel,
					EndCol:     tec,
				})
			}
		}
	}

	// 7. Comparison against NULL using = / != / <>
	for i := 0; i+1 < len(toks); i++ {
		if toks[i].Kind == TokSymbol && (toks[i].Text == "=" || toks[i].Text == "!=" || toks[i].Text == "<>") &&
			toks[i+1].Kind == TokWord && strings.EqualFold(toks[i+1].Text, "NULL") {
			// Skip SET col = NULL in UPDATE statements
			isSetAssign := false
			if firstUp == "UPDATE" && toks[i].Text == "=" {
				seenWhere := false
				for k := 0; k < i; k++ {
					if toks[k].Kind == TokWord && strings.EqualFold(toks[k].Text, "WHERE") {
						seenWhere = true
						break
					}
				}
				if !seenWhere {
					isSetAssign = true
				}
			}
			if !isSetAssign {
				tl, tc, _, _ := tokenSpanInStmt(st, toks[i])
				_, _, tel, tec := tokenSpanInStmt(st, toks[i+1])
				diags = append(diags, Diagnostic{
					Severity:   "warning",
					Code:       "SQL_NULL_COMPARISON",
					Message:    fmt.Sprintf("使用 %s NULL 比较在三值逻辑中恒为 UNKNOWN，无法匹配 NULL 行", toks[i].Text),
					Suggestion: "请改用 IS NULL 或 IS NOT NULL",
					StartLine:  tl,
					StartCol:   tc,
					EndLine:    tel,
					EndCol:     tec,
				})
			}
		}
	}

	// 8. Leading wildcard LIKE '%...'
	for i := 0; i+1 < len(toks); i++ {
		if toks[i].Kind == TokWord && (strings.EqualFold(toks[i].Text, "LIKE") || strings.EqualFold(toks[i].Text, "ILIKE")) &&
			toks[i+1].Kind == TokString && len(toks[i+1].Text) >= 3 && toks[i+1].Text[0] == '\'' && toks[i+1].Text[1] == '%' {
			tl, tc, _, _ := tokenSpanInStmt(st, toks[i])
			_, _, tel, tec := tokenSpanInStmt(st, toks[i+1])
			diags = append(diags, Diagnostic{
				Severity:   "info",
				Code:       "SQL_LEADING_WILDCARD_LIKE",
				Message:    "前导通配符 LIKE '%...' 通常无法利用普通 B-Tree 索引，可能触发全表扫描",
				Suggestion: "如查询频繁，可考虑前缀匹配、全文索引或三元组（trigram）索引",
				StartLine:  tl,
				StartCol:   tc,
				EndLine:    tel,
				EndCol:     tec,
			})
		}
	}

	return diags
}
