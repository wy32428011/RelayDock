package sqlutil

import (
	"strings"
)

var sqlKeywords = map[string]bool{
	"SELECT": true, "FROM": true, "WHERE": true, "AND": true, "OR": true, "NOT": true,
	"IN": true, "IS": true, "NULL": true, "TRUE": true, "FALSE": true, "AS": true,
	"ON": true, "USING": true, "JOIN": true, "INNER": true, "LEFT": true, "RIGHT": true,
	"FULL": true, "OUTER": true, "CROSS": true, "NATURAL": true, "GROUP": true, "BY": true,
	"HAVING": true, "ORDER": true, "ASC": true, "DESC": true, "LIMIT": true, "OFFSET": true,
	"UNION": true, "ALL": true, "INTERSECT": true, "EXCEPT": true, "DISTINCT": true,
	"INSERT": true, "INTO": true, "VALUES": true, "UPDATE": true, "SET": true, "DELETE": true,
	"CREATE": true, "ALTER": true, "DROP": true, "TRUNCATE": true, "TABLE": true, "VIEW": true,
	"INDEX": true, "DATABASE": true, "SCHEMA": true, "TRIGGER": true, "FUNCTION": true,
	"PROCEDURE": true, "IF": true, "EXISTS": true, "PRIMARY": true, "KEY": true, "FOREIGN": true,
	"REFERENCES": true, "UNIQUE": true, "CHECK": true, "DEFAULT": true, "CONSTRAINT": true,
	"CASCADE": true, "RESTRICT": true, "BEGIN": true, "COMMIT": true, "ROLLBACK": true,
	"SAVEPOINT": true, "TRANSACTION": true, "WITH": true, "RECURSIVE": true, "CASE": true,
	"WHEN": true, "THEN": true, "ELSE": true, "END": true, "BETWEEN": true, "LIKE": true,
	"ILIKE": true, "ESCAPE": true, "CAST": true, "RETURNING": true, "ON CONFLICT": true,
	"DO": true, "NOTHING": true, "EXPLAIN": true, "ANALYZE": true, "PRAGMA": true, "SHOW": true,
	"USE": true, "REPLACE": true, "RENAME": true, "TO": true, "ADD": true, "COLUMN": true,
}

var newlineBeforeSingle = map[string]bool{
	"SELECT": true, "FROM": true, "WHERE": true, "HAVING": true, "LIMIT": true,
	"OFFSET": true, "UNION": true, "INTERSECT": true, "EXCEPT": true, "VALUES": true,
	"SET": true, "RETURNING": true, "JOIN": true,
}

var newlineIndentedSingle = map[string]bool{
	"AND": true, "OR": true,
}

// Format formats a SQL script cleanly across dialects while preserving literals,
// quoted identifiers, dollar-quoted strings, and comments verbatim.
func Format(dialect, sqlText string, indentSpaces int, uppercaseKeywords bool) string {
	if indentSpaces <= 0 {
		indentSpaces = 2
	}
	if indentSpaces > 16 {
		indentSpaces = 16
	}
	if strings.EqualFold(strings.TrimSpace(dialect), "redis") {
		lines := strings.Split(strings.ReplaceAll(sqlText, "\r\n", "\n"), "\n")
		out := make([]string, 0, len(lines))
		for _, ln := range lines {
			args := SplitCommandArgs(ln)
			if len(args) == 0 {
				continue
			}
			if uppercaseKeywords {
				args[0] = strings.ToUpper(args[0])
			}
			out = append(out, strings.Join(args, " "))
		}
		return strings.Join(out, "\n")
	}

	stmts := Split(dialect, sqlText)
	if len(stmts) == 0 {
		return strings.TrimSpace(sqlText)
	}
	formatted := make([]string, 0, len(stmts))
	for _, st := range stmts {
		formatted = append(formatted, formatOne(dialect, st.Text, indentSpaces, uppercaseKeywords))
	}
	if len(formatted) == 1 {
		// Preserve trailing semicolon if original had one.
		res := formatted[0]
		if strings.HasSuffix(strings.TrimSpace(sqlText), ";") && !strings.HasSuffix(res, ";") {
			res += ";"
		}
		return res
	}
	return strings.Join(formatted, ";\n\n") + ";"
}

func formatOne(dialect, stmt string, indentSpaces int, uppercaseKeywords bool) string {
	tokens := Tokenize(dialect, stmt)
	indentUnit := strings.Repeat(" ", indentSpaces)
	var b strings.Builder

	// Strip whitespace tokens and keep comments & code tokens.
	clean := make([]Token, 0, len(tokens))
	for _, t := range tokens {
		if t.Kind == TokWhitespace {
			continue
		}
		clean = append(clean, t)
	}
	if len(clean) == 0 {
		return ""
	}

	depth := 0
	needSpace := false
	atLineStart := true
	writeIndent := func(extra int) {
		level := depth + extra
		if level < 0 {
			level = 0
		}
		b.WriteString(strings.Repeat(indentUnit, level))
	}
	writeNewline := func(extra int) {
		if !atLineStart {
			b.WriteByte('\n')
			atLineStart = true
		}
		writeIndent(extra)
		needSpace = false
	}

	for i := 0; i < len(clean); i++ {
		tok := clean[i]
		if tok.Kind == TokComment {
			if !atLineStart {
				b.WriteByte(' ')
			}
			b.WriteString(tok.Text)
			b.WriteByte('\n')
			atLineStart = true
			writeIndent(0)
			needSpace = false
			continue
		}

		text := tok.Text
		up := ""
		if tok.Kind == TokWord {
			up = strings.ToUpper(text)
			if uppercaseKeywords && sqlKeywords[up] {
				text = up
			}
		}

		// Two-word clause headers at depth 0: GROUP BY, ORDER BY, LEFT/RIGHT/INNER/FULL/CROSS JOIN
		if depth == 0 && tok.Kind == TokWord && i+1 < len(clean) && clean[i+1].Kind == TokWord {
			nextUp := strings.ToUpper(clean[i+1].Text)
			if (up == "GROUP" || up == "ORDER") && nextUp == "BY" {
				if !atLineStart {
					writeNewline(0)
				}
				b.WriteString(text)
				b.WriteByte(' ')
				if uppercaseKeywords {
					b.WriteString("BY")
				} else {
					b.WriteString(clean[i+1].Text)
				}
				i++
				atLineStart = false
				needSpace = true
				continue
			}
			if (up == "LEFT" || up == "RIGHT" || up == "INNER" || up == "FULL" || up == "CROSS" || up == "NATURAL") && (nextUp == "JOIN" || nextUp == "OUTER") {
				if !atLineStart {
					writeNewline(0)
				}
				b.WriteString(text)
				atLineStart = false
				needSpace = true
				continue
			}
		}

		if depth == 0 && tok.Kind == TokWord {
			if newlineBeforeSingle[up] && !(up == "JOIN" && i > 0 && isJoinPrefix(clean[i-1])) {
				if !atLineStart {
					writeNewline(0)
				}
				b.WriteString(text)
				atLineStart = false
				needSpace = true
				continue
			}
			if newlineIndentedSingle[up] {
				writeNewline(1)
				b.WriteString(text)
				atLineStart = false
				needSpace = true
				continue
			}
		}

		if tok.Kind == TokSymbol {
			switch tok.Text {
			case "(":
				if needSpace && !atLineStart && (i == 0 || clean[i-1].Kind != TokWord || sqlKeywords[strings.ToUpper(clean[i-1].Text)]) {
					b.WriteByte(' ')
				}
				b.WriteByte('(')
				depth++
				atLineStart = false
				needSpace = false
				continue
			case ")":
				if depth > 0 {
					depth--
				}
				b.WriteByte(')')
				atLineStart = false
				needSpace = true
				continue
			case ",":
				b.WriteString(", ")
				atLineStart = false
				needSpace = false
				continue
			case ".", "::":
				b.WriteString(tok.Text)
				atLineStart = false
				needSpace = false
				continue
			case ";":
				b.WriteByte(';')
				atLineStart = false
				needSpace = false
				continue
			}
		}

		if needSpace && !atLineStart {
			b.WriteByte(' ')
		}
		b.WriteString(text)
		atLineStart = false
		needSpace = true
	}

	return strings.TrimSpace(b.String())
}

func isJoinPrefix(tok Token) bool {
	if tok.Kind != TokWord {
		return false
	}
	switch strings.ToUpper(tok.Text) {
	case "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "NATURAL":
		return true
	}
	return false
}
