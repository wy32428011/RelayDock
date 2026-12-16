package sqlutil

import "testing"

func TestSQLLinterMultiDialect(t *testing.T) {
	hasCode := func(diags []Diagnostic, code string) bool {
		for _, d := range diags {
			if d.Code == code {
				if d.StartLine < 1 || d.StartCol < 1 || d.EndLine < d.StartLine || d.EndCol < 1 {
					t.Errorf("invalid span on diagnostic %+v", d)
				}
				return true
			}
		}
		return false
	}

	// 1. Clean query returns 0 diagnostics (and never nil)
	clean := Lint("postgresql", "SELECT id, name FROM users WHERE id = 1 ORDER BY id LIMIT 10;")
	if clean == nil || len(clean) != 0 {
		t.Fatalf("expected 0 diagnostics for clean query, got %+v", clean)
	}

	// 2. COUNT(*) must NOT trigger SQL_SELECT_STAR; UPDATE SET col = NULL WHERE id = 1 must NOT trigger SQL_NULL_COMPARISON
	cnt := Lint("mysql", "SELECT COUNT(*) FROM users; UPDATE users SET deleted_at = NULL WHERE id = 1;")
	if hasCode(cnt, "SQL_SELECT_STAR") || hasCode(cnt, "SQL_NULL_COMPARISON") {
		t.Fatalf("false positive on COUNT(*) or SET = NULL: %+v", cnt)
	}

	// 3. Multi-statement warnings & errors with accurate line numbers
	sqlBad := "SELECT * FROM users ORDER BY created_at;\nUPDATE users SET active = 0;\nDELETE FROM audit_logs;\nSELECT id FROM users WHERE name LIKE '%foo' AND status = NULL AND id NOT IN (SELECT uid FROM banned);"
	diags := Lint("postgresql", sqlBad)
	for _, want := range []string{
		"SQL_SELECT_STAR",
		"SQL_ORDER_WITHOUT_LIMIT",
		"SQL_UPDATE_NO_WHERE",
		"SQL_DELETE_NO_WHERE",
		"SQL_LEADING_WILDCARD_LIKE",
		"SQL_NULL_COMPARISON",
		"SQL_NOT_IN_NULL_TRAP",
	} {
		if !hasCode(diags, want) {
			t.Errorf("expected diagnostic %s in %+v", want, diags)
		}
	}

	// Verify UPDATE without WHERE is on line 2
	for _, d := range diags {
		if d.Code == "SQL_UPDATE_NO_WHERE" && d.StartLine != 2 {
			t.Errorf("expected SQL_UPDATE_NO_WHERE on line 2, got line %d", d.StartLine)
		}
	}

	// 4. Lexical errors: unclosed string, unclosed comment, unmatched/unclosed paren, duplicate/trailing comma, empty statement
	lex1 := Lint("mysql", "SELECT 'unterminated")
	if !hasCode(lex1, "SQL_UNCLOSED_STRING") {
		t.Fatalf("expected SQL_UNCLOSED_STRING, got %+v", lex1)
	}
	lex2 := Lint("postgresql", "/* unclosed comment")
	if !hasCode(lex2, "SQL_UNCLOSED_COMMENT") {
		t.Fatalf("expected SQL_UNCLOSED_COMMENT, got %+v", lex2)
	}
	lex3 := Lint("sqlite", "SELECT (1 + 2)) FROM t; SELECT (3 + 4")
	if !hasCode(lex3, "SQL_UNMATCHED_PAREN") || !hasCode(lex3, "SQL_UNCLOSED_PAREN") {
		t.Fatalf("expected paren diagnostics, got %+v", lex3)
	}
	lex4 := Lint("mysql", "SELECT a, , b, FROM t;; DROP TABLE t;")
	for _, want := range []string{"SQL_DUPLICATE_COMMA", "SQL_TRAILING_COMMA", "SQL_EMPTY_STATEMENT", "SQL_DESTRUCTIVE_DROP"} {
		if !hasCode(lex4, want) {
			t.Errorf("expected %s in %+v", want, lex4)
		}
	}
}
