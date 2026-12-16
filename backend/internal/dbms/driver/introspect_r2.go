package driver

import (
	"regexp"
	"strconv"
	"strings"
)

// ParseSQLiteTableOptions extracts WITHOUT ROWID and STRICT trailing options from a SQLite CREATE TABLE DDL.
// It inspects only the tail after the outermost column/constraint closing parenthesis so column names
// like "strict" or comments/string literals inside the table body never trigger false positives.
func ParseSQLiteTableOptions(ddl string) (withoutRowID, strict bool) {
	s := strings.TrimSpace(ddl)
	if s == "" {
		return false, false
	}
	// Find matching closing parenthesis of the main CREATE TABLE (...) block.
	depth := 0
	seenOpen := false
	tailStart := -1
	n := len(s)
	for i := 0; i < n; {
		ch := s[i]
		// Line comment
		if ch == '-' && i+1 < n && s[i+1] == '-' {
			i += 2
			for i < n && s[i] != '\n' {
				i++
			}
			continue
		}
		// Block comment
		if ch == '/' && i+1 < n && s[i+1] == '*' {
			i += 2
			for i+1 < n && !(s[i] == '*' && s[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			}
			continue
		}
		// Quoted string / identifier
		if ch == '\'' || ch == '"' || ch == '`' || ch == '[' {
			endCh := ch
			if ch == '[' {
				endCh = ']'
			}
			i++
			for i < n {
				if s[i] == endCh {
					if i+1 < n && s[i+1] == endCh {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			continue
		}
		if ch == '(' {
			depth++
			seenOpen = true
			i++
			continue
		}
		if ch == ')' {
			if depth > 0 {
				depth--
				if seenOpen && depth == 0 {
					tailStart = i + 1
				}
			}
			i++
			continue
		}
		i++
	}
	if tailStart < 0 || tailStart >= n {
		return false, false
	}
	tail := strings.ToUpper(strings.TrimRight(s[tailStart:], "; \t\r\n"))
	// Strip comments from tail before checking keywords
	tail = stripSQLCommentsSimple(tail)
	// Split on commas or whitespace sequences
	fields := strings.FieldsFunc(tail, func(r rune) bool {
		return r == ',' || r == ' ' || r == '\t' || r == '\r' || r == '\n'
	})
	for idx := 0; idx < len(fields); idx++ {
		if fields[idx] == "STRICT" {
			strict = true
		}
		if fields[idx] == "WITHOUT" && idx+1 < len(fields) && fields[idx+1] == "ROWID" {
			withoutRowID = true
		}
	}
	return withoutRowID, strict
}

func stripSQLCommentsSimple(s string) string {
	var b strings.Builder
	n := len(s)
	for i := 0; i < n; {
		if s[i] == '-' && i+1 < n && s[i+1] == '-' {
			i += 2
			for i < n && s[i] != '\n' {
				i++
			}
			continue
		}
		if s[i] == '/' && i+1 < n && s[i+1] == '*' {
			i += 2
			for i+1 < n && !(s[i] == '*' && s[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			}
			continue
		}
		b.WriteByte(s[i])
		i++
	}
	return b.String()
}

var (
	reMySQLCompression = regexp.MustCompile(`(?i)\bCOMPRESSION\s*=\s*['"]?([A-Za-z0-9_-]+)['"]?`)
	reMySQLTablespace  = regexp.MustCompile(`(?i)\bTABLESPACE\s*=?\s*` + "`?" + `([A-Za-z0-9_$-]+)` + "`?")
)

// ParseMySQLCreateOptions extracts COMPRESSION and TABLESPACE from information_schema.TABLES.CREATE_OPTIONS.
func ParseMySQLCreateOptions(opts string) (compression, tablespace string) {
	if m := reMySQLCompression.FindStringSubmatch(opts); len(m) == 2 {
		compression = strings.TrimSpace(m[1])
	}
	if m := reMySQLTablespace.FindStringSubmatch(opts); len(m) == 2 {
		tablespace = strings.TrimSpace(m[1])
	}
	return compression, tablespace
}

// ParsePGRelOptions parses PostgreSQL pg_class.reloptions comma-joined string (e.g. "fillfactor=80,toast_tuple_target=128").
func ParsePGRelOptions(raw string) (fillfactor *int, compression string) {
	for _, part := range strings.Split(raw, ",") {
		k, v, ok := strings.Cut(strings.TrimSpace(part), "=")
		if !ok {
			continue
		}
		k = strings.ToLower(strings.TrimSpace(k))
		v = strings.TrimSpace(v)
		switch k {
		case "fillfactor":
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				fillfactor = &n
			}
		case "compression":
			compression = v
		}
	}
	return fillfactor, compression
}

// ParsePGRoutineArgs parses the output of PostgreSQL's pg_get_function_arguments(oid) into RoutineParam slices.
// Example input: `IN p_user_id bigint, OUT p_total numeric, INOUT p_tag text DEFAULT 'none'::text`
func ParsePGRoutineArgs(raw string) []RoutineParam {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil
	}
	parts := splitTopLevelCommas(raw)
	out := make([]RoutineParam, 0, len(parts))
	for idx, p := range parts {
		p = strings.TrimSpace(p)
		if p == "" {
			continue
		}
		var defVal string
		// Split DEFAULT clause if present (outside quotes/parens)
		if defIdx := findTopLevelWordIndex(p, "DEFAULT"); defIdx >= 0 {
			defVal = strings.TrimSpace(p[defIdx+len("DEFAULT"):])
			p = strings.TrimSpace(p[:defIdx])
		} else if eqIdx := strings.Index(p, " = "); eqIdx >= 0 {
			defVal = strings.TrimSpace(p[eqIdx+3:])
			p = strings.TrimSpace(p[:eqIdx])
		}

		mode := "IN"
		rest := p
		upper := strings.ToUpper(rest)
		switch {
		case strings.HasPrefix(upper, "INOUT "):
			mode = "INOUT"
			rest = strings.TrimSpace(rest[6:])
		case strings.HasPrefix(upper, "OUT "):
			mode = "OUT"
			rest = strings.TrimSpace(rest[4:])
		case strings.HasPrefix(upper, "IN "):
			mode = "IN"
			rest = strings.TrimSpace(rest[3:])
		case strings.HasPrefix(upper, "VARIADIC "):
			mode = "IN"
			rest = strings.TrimSpace(rest[9:])
		}

		// Split leading parameter name (may be double-quoted) vs SQL type.
		// PostgreSQL unnamed arguments (e.g. `integer`, `character varying`, `double precision`) have no param name.
		name, typ := splitPGParamNameAndType(rest, idx+1)
		out = append(out, RoutineParam{
			Name:         name,
			Mode:         mode,
			Type:         typ,
			DefaultValue: defVal,
		})
	}
	return out
}

func splitTopLevelCommas(s string) []string {
	var parts []string
	depth := 0
	inSingle := false
	inDouble := false
	start := 0
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inSingle {
			if ch == '\'' {
				if i+1 < len(s) && s[i+1] == '\'' {
					i++
					continue
				}
				inSingle = false
			}
			continue
		}
		if inDouble {
			if ch == '"' {
				if i+1 < len(s) && s[i+1] == '"' {
					i++
					continue
				}
				inDouble = false
			}
			continue
		}
		switch ch {
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '(':
			depth++
		case ')':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				parts = append(parts, s[start:i])
				start = i + 1
			}
		}
	}
	parts = append(parts, s[start:])
	return parts
}

func findTopLevelWordIndex(s, word string) int {
	depth := 0
	inSingle := false
	inDouble := false
	wLen := len(word)
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inSingle {
			if ch == '\'' {
				if i+1 < len(s) && s[i+1] == '\'' {
					i++
					continue
				}
				inSingle = false
			}
			continue
		}
		if inDouble {
			if ch == '"' {
				if i+1 < len(s) && s[i+1] == '"' {
					i++
					continue
				}
				inDouble = false
			}
			continue
		}
		if ch == '\'' {
			inSingle = true
			continue
		}
		if ch == '"' {
			inDouble = true
			continue
		}
		if ch == '(' {
			depth++
			continue
		}
		if ch == ')' && depth > 0 {
			depth--
			continue
		}
		if depth == 0 && i+wLen <= len(s) && strings.EqualFold(s[i:i+wLen], word) {
			beforeOK := i == 0 || s[i-1] == ' ' || s[i-1] == '\t'
			afterOK := i+wLen == len(s) || s[i+wLen] == ' ' || s[i+wLen] == '\t'
			if beforeOK && afterOK {
				return i
			}
		}
	}
	return -1
}

var pgMultiWordTypePrefixes = []string{
	"character varying", "character", "double precision",
	"timestamp without time zone", "timestamp with time zone",
	"time without time zone", "time with time zone",
	"bit varying", "integer", "bigint", "smallint", "numeric",
	"boolean", "text", "varchar", "json", "jsonb", "uuid", "bytea", "date",
	"real", "interval", "inet", "cidr", "macaddr", "xml", "oid", "anyelement",
}

func splitPGParamNameAndType(rest string, ordinal int) (string, string) {
	rest = strings.TrimSpace(rest)
	if rest == "" {
		return "arg" + strconv.Itoa(ordinal), ""
	}
	// Quoted identifier name: `"my param" integer`
	if strings.HasPrefix(rest, `"`) {
		for i := 1; i < len(rest); i++ {
			if rest[i] == '"' {
				if i+1 < len(rest) && rest[i+1] == '"' {
					i++
					continue
				}
				name := strings.ReplaceAll(rest[1:i], `""`, `"`)
				typ := strings.TrimSpace(rest[i+1:])
				if typ != "" {
					return name, typ
				}
				break
			}
		}
	}
	// Check if entire string is an unnamed multi-word or single-word PG type
	low := strings.ToLower(rest)
	for _, pfx := range pgMultiWordTypePrefixes {
		if low == pfx || low == pfx+"[]" || strings.HasPrefix(low, pfx+"(") {
			return "$" + strconv.Itoa(ordinal), rest
		}
	}
	sp := strings.IndexAny(rest, " \t")
	if sp < 0 {
		return "$" + strconv.Itoa(ordinal), rest
	}
	return strings.TrimSpace(rest[:sp]), strings.TrimSpace(rest[sp+1:])
}
