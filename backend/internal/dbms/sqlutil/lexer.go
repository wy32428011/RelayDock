// Package sqlutil provides lightweight, zero-CGO multi-dialect SQL lexing,
// statement splitting (including streaming for large files), formatting,
// dangerous-statement detection, read-only guards, and credential redaction.
package sqlutil

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"strings"
	"unicode"
)

const (
	// DefaultMaxStatementBytes bounds a single streamed SQL statement to prevent OOM.
	DefaultMaxStatementBytes = 32 * 1024 * 1024
)

// ErrStatementTooLarge is returned by StreamScanner when a single statement exceeds MaxBytes.
var ErrStatementTooLarge = errors.New("单条 SQL 语句体积超出流式执行限制")

// Statement represents a single extracted SQL statement with 1-based source positions.
type Statement struct {
	Text      string
	StartLine int
	StartCol  int
	EndLine   int
}

// TokenKind identifies the lexical category of a SQL token.
type TokenKind int

const (
	TokWord TokenKind = iota
	TokIdent
	TokString
	TokNumber
	TokSymbol
	TokComment
	TokWhitespace
)

// Token is a lexical unit produced by Tokenize.
type Token struct {
	Kind TokenKind
	Text string
	Line int
	Col  int
}

func isMySQLDialect(dialect string) bool {
	d := strings.ToLower(strings.TrimSpace(dialect))
	return d == "mysql" || d == "mariadb" || d == "tidb" || d == "oceanbase_mysql"
}

func isPostgresDialect(dialect string) bool {
	d := strings.ToLower(strings.TrimSpace(dialect))
	return d == "postgresql" || d == "postgres" || d == "pg" || d == "kingbase" || d == "opengauss"
}

func isSQLiteDialect(dialect string) bool {
	d := strings.ToLower(strings.TrimSpace(dialect))
	return d == "sqlite" || d == "sqlite3"
}

func isMSSQLDialect(dialect string) bool {
	d := strings.ToLower(strings.TrimSpace(dialect))
	return d == "mssql" || d == "sqlserver" || d == "sql server"
}

func shouldTrackTriggerBlocks(dialect string) bool {
	return isSQLiteDialect(dialect) || strings.TrimSpace(dialect) == ""
}

type triggerScanPhase uint8

const (
	triggerPhaseInit triggerScanPhase = iota
	triggerPhaseSawCreate
	triggerPhaseSawCreateTemp
	triggerPhaseHeader
	triggerPhaseBody
	triggerPhaseDone
	triggerPhaseOther
)

// triggerBlockTracker tracks SQLite CREATE [TEMP|TEMPORARY] TRIGGER ... BEGIN ... END
// statement blocks so semicolons inside trigger bodies do not split statements, while
// correctly nesting CASE ... END expressions and leaving normal BEGIN TRANSACTION scripts intact.
type triggerBlockTracker struct {
	enabled    bool
	phase      triggerScanPhase
	blockDepth int
	prevWasDot bool
}

func (t *triggerBlockTracker) reset() {
	t.phase = triggerPhaseInit
	t.blockDepth = 0
	t.prevWasDot = false
}

func (t *triggerBlockTracker) inBlock() bool {
	return t.enabled && t.blockDepth > 0
}

func (t *triggerBlockTracker) onNonKeyword() {
	if !t.enabled {
		return
	}
	t.prevWasDot = false
	if t.phase == triggerPhaseInit || t.phase == triggerPhaseSawCreate || t.phase == triggerPhaseSawCreateTemp {
		t.phase = triggerPhaseOther
	}
}

func (t *triggerBlockTracker) onSymbol(ch byte) {
	if !t.enabled {
		return
	}
	t.prevWasDot = ch == '.'
	if t.phase == triggerPhaseInit || t.phase == triggerPhaseSawCreate || t.phase == triggerPhaseSawCreateTemp {
		t.phase = triggerPhaseOther
	}
}

func (t *triggerBlockTracker) onWord(word string) {
	if !t.enabled {
		return
	}
	wasDot := t.prevWasDot
	t.prevWasDot = false
	if wasDot {
		if t.phase == triggerPhaseInit || t.phase == triggerPhaseSawCreate || t.phase == triggerPhaseSawCreateTemp {
			t.phase = triggerPhaseOther
		}
		return
	}
	switch t.phase {
	case triggerPhaseInit:
		if strings.EqualFold(word, "CREATE") {
			t.phase = triggerPhaseSawCreate
		} else {
			t.phase = triggerPhaseOther
		}
	case triggerPhaseSawCreate:
		if strings.EqualFold(word, "TEMP") || strings.EqualFold(word, "TEMPORARY") {
			t.phase = triggerPhaseSawCreateTemp
		} else if strings.EqualFold(word, "TRIGGER") {
			t.phase = triggerPhaseHeader
		} else {
			t.phase = triggerPhaseOther
		}
	case triggerPhaseSawCreateTemp:
		if strings.EqualFold(word, "TRIGGER") {
			t.phase = triggerPhaseHeader
		} else {
			t.phase = triggerPhaseOther
		}
	case triggerPhaseHeader:
		if strings.EqualFold(word, "BEGIN") {
			t.phase = triggerPhaseBody
			t.blockDepth = 1
		}
	case triggerPhaseBody:
		if strings.EqualFold(word, "BEGIN") || strings.EqualFold(word, "CASE") {
			t.blockDepth++
		} else if strings.EqualFold(word, "END") {
			t.blockDepth--
			if t.blockDepth <= 0 {
				t.blockDepth = 0
				t.phase = triggerPhaseDone
			}
		}
	}
}

func isIdentStart(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_' || b >= 0x80
}

func isIdentChar(b byte) bool {
	return isIdentStart(b) || (b >= '0' && b <= '9') || b == '$'
}

// parseDollarTag checks whether s[i:] starts a PostgreSQL dollar-quote tag like $$ or $tag$.
// Returns the full tag (including both '$' delimiters) if valid.
func parseDollarTag(s string, i int) (string, bool) {
	if i >= len(s) || s[i] != '$' {
		return "", false
	}
	j := i + 1
	if j < len(s) && s[j] == '$' {
		return "$$", true
	}
	if j >= len(s) || !isIdentStart(s[j]) {
		return "", false
	}
	j++
	for j < len(s) && ((s[j] >= 'a' && s[j] <= 'z') || (s[j] >= 'A' && s[j] <= 'Z') || (s[j] >= '0' && s[j] <= '9') || s[j] == '_') {
		j++
	}
	if j < len(s) && s[j] == '$' {
		return s[i : j+1], true
	}
	return "", false
}

// Split splits a multi-statement SQL script into individual statements for the given dialect.
// It accurately handles single/double/backtick/bracket quotes, backslash escapes,
// line/block comments (including nested PG block comments), MySQL DELIMITER directives,
// and PostgreSQL $tag$...$tag$ dollar-quoted blocks.
func Split(dialect, sqlText string) []Statement {
	var out []Statement
	mysqlMode := isMySQLDialect(dialect)
	pgMode := isPostgresDialect(dialect)
	sqliteMode := isSQLiteDialect(dialect)
	mssqlMode := isMSSQLDialect(dialect)
	trig := triggerBlockTracker{enabled: shouldTrackTriggerBlocks(dialect)}

	delimiter := ";"
	line := 1
	col := 1
	n := len(sqlText)

	var buf strings.Builder
	hasCode := false
	stmtStartLine := 1
	stmtStartCol := 1

	advance := func(ch byte) {
		if ch == '\n' {
			line++
			col = 1
		} else {
			col++
		}
	}

	flush := func(endLine int) {
		if !hasCode {
			buf.Reset()
			trig.reset()
			return
		}
		text := strings.TrimSpace(buf.String())
		if text != "" {
			out = append(out, Statement{
				Text:      text,
				StartLine: stmtStartLine,
				StartCol:  stmtStartCol,
				EndLine:   endLine,
			})
		}
		buf.Reset()
		hasCode = false
		trig.reset()
	}

	// Track whether we are at the beginning of a line (only whitespace seen on current line)
	// and outside any ongoing statement, to recognize MySQL DELIMITER directives.
	atLineStart := true
	i := 0
	for i < n {
		// Check MySQL DELIMITER directive at line start when no active statement code is buffered.
		if mysqlMode && atLineStart && !hasCode {
			rest := sqlText[i:]
			if len(rest) >= 9 && strings.EqualFold(rest[:9], "DELIMITER") && (len(rest) == 9 || rest[9] == ' ' || rest[9] == '\t') {
				lineEnd := strings.IndexByte(rest, '\n')
				var dirLine string
				if lineEnd == -1 {
					dirLine = rest
					i = n
				} else {
					dirLine = rest[:lineEnd]
					i += lineEnd + 1
					line++
					col = 1
				}
				fields := strings.Fields(dirLine)
				if len(fields) >= 2 && fields[1] != "" {
					delimiter = fields[1]
				}
				atLineStart = true
				continue
			}
		}

		// Check current statement delimiter (suppressed inside SQLite CREATE TRIGGER BEGIN...END blocks).
		if delimiter != "" && !trig.inBlock() && strings.HasPrefix(sqlText[i:], delimiter) {
			endLine := line
			for k := 0; k < len(delimiter); k++ {
				advance(sqlText[i+k])
			}
			i += len(delimiter)
			flush(endLine)
			atLineStart = false
			continue
		}

		ch := sqlText[i]

		// Whitespace
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			if hasCode {
				buf.WriteByte(ch)
			}
			advance(ch)
			if ch == '\n' {
				atLineStart = true
			}
			i++
			continue
		}

		// Line comment: -- (standard SQL; in MySQL requires whitespace/control/EOF after --,
		// but treating -- followed by non-dash or space/tab/newline/EOF is standard)
		if ch == '-' && i+1 < n && sqlText[i+1] == '-' {
			isLineComment := !mysqlMode
			if mysqlMode {
				if i+2 == n || sqlText[i+2] == ' ' || sqlText[i+2] == '\t' || sqlText[i+2] == '\r' || sqlText[i+2] == '\n' {
					isLineComment = true
				}
			}
			if isLineComment {
				if hasCode {
					buf.WriteString("--")
				}
				advance('-')
				advance('-')
				i += 2
				for i < n && sqlText[i] != '\n' {
					if hasCode {
						buf.WriteByte(sqlText[i])
					}
					advance(sqlText[i])
					i++
				}
				continue
			}
		}

		// MySQL # line comment
		if mysqlMode && ch == '#' {
			if hasCode {
				buf.WriteByte(ch)
			}
			advance(ch)
			i++
			for i < n && sqlText[i] != '\n' {
				if hasCode {
					buf.WriteByte(sqlText[i])
				}
				advance(sqlText[i])
				i++
			}
			continue
		}

		// Block comment /* ... */ (supports nesting in PostgreSQL; preserves MySQL /*! ... */ hints as code)
		if ch == '/' && i+1 < n && sqlText[i+1] == '*' {
			isMySQLHint := mysqlMode && i+2 < n && sqlText[i+2] == '!'
			if isMySQLHint && !hasCode {
				hasCode = true
				stmtStartLine = line
				stmtStartCol = col
			}
			depth := 1
			if hasCode {
				buf.WriteString("/*")
			}
			advance('/')
			advance('*')
			i += 2
			for i < n && depth > 0 {
				if pgMode && sqlText[i] == '/' && i+1 < n && sqlText[i+1] == '*' {
					depth++
					if hasCode {
						buf.WriteString("/*")
					}
					advance('/')
					advance('*')
					i += 2
					continue
				}
				if sqlText[i] == '*' && i+1 < n && sqlText[i+1] == '/' {
					depth--
					if hasCode {
						buf.WriteString("*/")
					}
					advance('*')
					advance('/')
					i += 2
					continue
				}
				if hasCode {
					buf.WriteByte(sqlText[i])
				}
				advance(sqlText[i])
				i++
			}
			atLineStart = false
			continue
		}

		// From here on, we have actual statement code.
		if !hasCode {
			hasCode = true
			stmtStartLine = line
			stmtStartCol = col
		}
		atLineStart = false

		// PostgreSQL E'...' escape string literal
		if pgMode && (ch == 'E' || ch == 'e') && i+1 < n && sqlText[i+1] == '\'' {
			trig.onNonKeyword()
			buf.WriteByte(ch)
			buf.WriteByte('\'')
			advance(ch)
			advance('\'')
			i += 2
			for i < n {
				c := sqlText[i]
				buf.WriteByte(c)
				advance(c)
				i++
				if c == '\\' && i < n {
					buf.WriteByte(sqlText[i])
					advance(sqlText[i])
					i++
					continue
				}
				if c == '\'' {
					if i < n && sqlText[i] == '\'' {
						buf.WriteByte('\'')
						advance('\'')
						i++
						continue
					}
					break
				}
			}
			continue
		}

		// PostgreSQL $tag$...$tag$ dollar-quoted string
		if pgMode && ch == '$' {
			if tag, ok := parseDollarTag(sqlText, i); ok {
				trig.onNonKeyword()
				buf.WriteString(tag)
				for k := 0; k < len(tag); k++ {
					advance(tag[k])
				}
				i += len(tag)
				for i < n {
					if strings.HasPrefix(sqlText[i:], tag) {
						buf.WriteString(tag)
						for k := 0; k < len(tag); k++ {
							advance(tag[k])
						}
						i += len(tag)
						break
					}
					buf.WriteByte(sqlText[i])
					advance(sqlText[i])
					i++
				}
				continue
			}
		}

		// Single-quoted string literal
		if ch == '\'' {
			trig.onNonKeyword()
			buf.WriteByte(ch)
			advance(ch)
			i++
			for i < n {
				c := sqlText[i]
				buf.WriteByte(c)
				advance(c)
				i++
				if mysqlMode && c == '\\' && i < n {
					buf.WriteByte(sqlText[i])
					advance(sqlText[i])
					i++
					continue
				}
				if c == '\'' {
					if i < n && sqlText[i] == '\'' {
						buf.WriteByte('\'')
						advance('\'')
						i++
						continue
					}
					break
				}
			}
			continue
		}

		// Double-quoted identifier / string
		if ch == '"' {
			trig.onNonKeyword()
			buf.WriteByte(ch)
			advance(ch)
			i++
			for i < n {
				c := sqlText[i]
				buf.WriteByte(c)
				advance(c)
				i++
				if mysqlMode && c == '\\' && i < n {
					buf.WriteByte(sqlText[i])
					advance(sqlText[i])
					i++
					continue
				}
				if c == '"' {
					if i < n && sqlText[i] == '"' {
						buf.WriteByte('"')
						advance('"')
						i++
						continue
					}
					break
				}
			}
			continue
		}

		// Backtick identifier
		if ch == '`' {
			trig.onNonKeyword()
			buf.WriteByte(ch)
			advance(ch)
			i++
			for i < n {
				c := sqlText[i]
				buf.WriteByte(c)
				advance(c)
				i++
				if c == '`' {
					if i < n && sqlText[i] == '`' {
						buf.WriteByte('`')
						advance('`')
						i++
						continue
					}
					break
				}
			}
			continue
		}

		// Bracket identifier (SQLite / MSSQL)
		if (sqliteMode || mssqlMode) && ch == '[' {
			trig.onNonKeyword()
			buf.WriteByte(ch)
			advance(ch)
			i++
			for i < n {
				c := sqlText[i]
				buf.WriteByte(c)
				advance(c)
				i++
				if c == ']' {
					if mssqlMode && i < n && sqlText[i] == ']' {
						buf.WriteByte(']')
						advance(']')
						i++
						continue
					}
					break
				}
			}
			continue
		}

		// Numeric literal (prevent digit-prefixed sequences from being misread as keywords)
		if trig.enabled && ch >= '0' && ch <= '9' {
			for i < n && isIdentChar(sqlText[i]) {
				buf.WriteByte(sqlText[i])
				advance(sqlText[i])
				i++
			}
			trig.onNonKeyword()
			continue
		}

		// Unquoted identifier / keyword for trigger BEGIN...END block tracking
		if trig.enabled && isIdentStart(ch) {
			start := i
			for i < n && isIdentChar(sqlText[i]) {
				buf.WriteByte(sqlText[i])
				advance(sqlText[i])
				i++
			}
			trig.onWord(sqlText[start:i])
			continue
		}

		// Normal character
		buf.WriteByte(ch)
		trig.onSymbol(ch)
		advance(ch)
		i++
	}

	flush(line)
	return out
}

// StreamScanner reads SQL statements one by one from an io.Reader using O(single statement) memory.
type StreamScanner struct {
	reader     *bufio.Reader
	dialect    string
	mysqlMode  bool
	pgMode     bool
	sqliteMode bool
	mssqlMode  bool
	maxBytes   int

	delimiter     string
	inSingle      bool
	inSingleEsc   bool
	inDouble      bool
	inBacktick    bool
	inBracket     bool
	inBlockDepth  int
	dollarTag     string
	trig          triggerBlockTracker
	buf           bytes.Buffer
	hasCode       bool
	stmtStartLine int
	lineNum       int
	eof           bool
	err           error
	pending       []Statement
}

// NewStreamScanner creates a streaming multi-dialect SQL statement scanner.
func NewStreamScanner(r io.Reader, dialect string) *StreamScanner {
	return &StreamScanner{
		reader:     bufio.NewReaderSize(r, 64*1024),
		dialect:    dialect,
		mysqlMode:  isMySQLDialect(dialect),
		pgMode:     isPostgresDialect(dialect),
		sqliteMode: isSQLiteDialect(dialect),
		mssqlMode:  isMSSQLDialect(dialect),
		maxBytes:   DefaultMaxStatementBytes,
		delimiter:  ";",
		trig:       triggerBlockTracker{enabled: shouldTrackTriggerBlocks(dialect)},
	}
}

// SetMaxStatementBytes overrides the per-statement memory cap.
func (s *StreamScanner) SetMaxStatementBytes(limit int) {
	if limit > 0 {
		s.maxBytes = limit
	}
}

// Next returns the next SQL statement from the stream. Returns (Statement{}, io.EOF) at end.
func (s *StreamScanner) Next() (Statement, error) {
	for {
		if len(s.pending) > 0 {
			stmt := s.pending[0]
			s.pending = s.pending[1:]
			return stmt, nil
		}
		if s.err != nil {
			return Statement{}, s.err
		}
		if s.eof {
			return Statement{}, io.EOF
		}

		rawLine, readErr := s.reader.ReadString('\n')
		if readErr != nil && !errors.Is(readErr, io.EOF) {
			s.err = readErr
			return Statement{}, readErr
		}
		if errors.Is(readErr, io.EOF) {
			s.eof = true
		}
		if rawLine != "" {
			s.lineNum++
			if s.lineNum == 1 {
				// Strip UTF-8 BOM if present at start of SQL file.
				rawLine = strings.TrimPrefix(rawLine, "\xef\xbb\xbf")
			}
			if err := s.feedLine(rawLine); err != nil {
				s.err = err
				return Statement{}, err
			}
		}
		if s.eof {
			s.flushPending(s.lineNum)
		}
	}
}

func (s *StreamScanner) inQuoteOrComment() bool {
	return s.inSingle || s.inDouble || s.inBacktick || s.inBracket || s.inBlockDepth > 0 || s.dollarTag != ""
}

func (s *StreamScanner) writeByteChecked(b byte) error {
	if s.buf.Len()+1 > s.maxBytes {
		return ErrStatementTooLarge
	}
	return s.buf.WriteByte(b)
}

func (s *StreamScanner) writeStringChecked(str string) error {
	if s.buf.Len()+len(str) > s.maxBytes {
		return ErrStatementTooLarge
	}
	_, err := s.buf.WriteString(str)
	return err
}

func (s *StreamScanner) flushPending(endLine int) {
	if !s.hasCode {
		s.buf.Reset()
		s.trig.reset()
		return
	}
	text := strings.TrimSpace(s.buf.String())
	if text != "" {
		startLine := s.stmtStartLine
		if startLine <= 0 {
			startLine = endLine
		}
		s.pending = append(s.pending, Statement{
			Text:      text,
			StartLine: startLine,
			StartCol:  1,
			EndLine:   endLine,
		})
	}
	s.buf.Reset()
	s.hasCode = false
	s.stmtStartLine = 0
	s.trig.reset()
}

func (s *StreamScanner) feedLine(line string) error {
	// Handle MySQL DELIMITER directive when outside quotes/comments and no statement code buffered.
	if s.mysqlMode && !s.inQuoteOrComment() && !s.hasCode {
		trimmed := strings.TrimLeft(line, " \t")
		if len(trimmed) >= 9 && strings.EqualFold(trimmed[:9], "DELIMITER") && (len(trimmed) == 9 || trimmed[9] == ' ' || trimmed[9] == '\t') {
			fields := strings.Fields(trimmed)
			if len(fields) >= 2 && fields[1] != "" {
				s.delimiter = fields[1]
			}
			return nil
		}
	}

	i := 0
	n := len(line)
	for i < n {
		// Continue inside block comment
		if s.inBlockDepth > 0 {
			if s.pgMode && line[i] == '/' && i+1 < n && line[i+1] == '*' {
				s.inBlockDepth++
				if s.hasCode {
					if err := s.writeStringChecked("/*"); err != nil {
						return err
					}
				}
				i += 2
				continue
			}
			if line[i] == '*' && i+1 < n && line[i+1] == '/' {
				s.inBlockDepth--
				if s.hasCode {
					if err := s.writeStringChecked("*/"); err != nil {
						return err
					}
				}
				i += 2
				continue
			}
			if s.hasCode {
				if err := s.writeByteChecked(line[i]); err != nil {
					return err
				}
			}
			i++
			continue
		}

		// Continue inside dollar-quote
		if s.dollarTag != "" {
			if strings.HasPrefix(line[i:], s.dollarTag) {
				if err := s.writeStringChecked(s.dollarTag); err != nil {
					return err
				}
				i += len(s.dollarTag)
				s.dollarTag = ""
				continue
			}
			if err := s.writeByteChecked(line[i]); err != nil {
				return err
			}
			i++
			continue
		}

		// Continue inside single-quoted string
		if s.inSingle {
			ch := line[i]
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			i++
			if (s.mysqlMode || s.inSingleEsc) && ch == '\\' && i < n {
				if err := s.writeByteChecked(line[i]); err != nil {
					return err
				}
				i++
				continue
			}
			if ch == '\'' {
				if i < n && line[i] == '\'' {
					if err := s.writeByteChecked('\''); err != nil {
						return err
					}
					i++
					continue
				}
				s.inSingle = false
				s.inSingleEsc = false
			}
			continue
		}

		// Continue inside double-quoted identifier/string
		if s.inDouble {
			ch := line[i]
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			i++
			if s.mysqlMode && ch == '\\' && i < n {
				if err := s.writeByteChecked(line[i]); err != nil {
					return err
				}
				i++
				continue
			}
			if ch == '"' {
				if i < n && line[i] == '"' {
					if err := s.writeByteChecked('"'); err != nil {
						return err
					}
					i++
					continue
				}
				s.inDouble = false
			}
			continue
		}

		// Continue inside backtick identifier
		if s.inBacktick {
			ch := line[i]
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			i++
			if ch == '`' {
				if i < n && line[i] == '`' {
					if err := s.writeByteChecked('`'); err != nil {
						return err
					}
					i++
					continue
				}
				s.inBacktick = false
			}
			continue
		}

		// Continue inside bracket identifier
		if s.inBracket {
			ch := line[i]
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			i++
			if ch == ']' {
				if s.mssqlMode && i < n && line[i] == ']' {
					if err := s.writeByteChecked(']'); err != nil {
						return err
					}
					i++
					continue
				}
				s.inBracket = false
			}
			continue
		}

		// Outside quotes and comments: check delimiter (suppressed inside SQLite CREATE TRIGGER BEGIN...END blocks)
		if s.delimiter != "" && !s.trig.inBlock() && strings.HasPrefix(line[i:], s.delimiter) {
			i += len(s.delimiter)
			s.flushPending(s.lineNum)
			continue
		}

		ch := line[i]

		// Whitespace
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			if s.hasCode {
				if err := s.writeByteChecked(ch); err != nil {
					return err
				}
			}
			i++
			continue
		}

		// Line comment --
		if ch == '-' && i+1 < n && line[i+1] == '-' {
			isLineComment := !s.mysqlMode || i+2 == n || line[i+2] == ' ' || line[i+2] == '\t' || line[i+2] == '\r' || line[i+2] == '\n'
			if isLineComment {
				if s.hasCode {
					rest := line[i:]
					if err := s.writeStringChecked(rest); err != nil {
						return err
					}
				}
				return nil
			}
		}

		// MySQL # comment
		if s.mysqlMode && ch == '#' {
			if s.hasCode {
				if err := s.writeStringChecked(line[i:]); err != nil {
					return err
				}
			}
			return nil
		}

		// Block comment /*
		if ch == '/' && i+1 < n && line[i+1] == '*' {
			isMySQLHint := s.mysqlMode && i+2 < n && line[i+2] == '!'
			if isMySQLHint && !s.hasCode {
				s.hasCode = true
				s.stmtStartLine = s.lineNum
			}
			s.inBlockDepth = 1
			if s.hasCode {
				if err := s.writeStringChecked("/*"); err != nil {
					return err
				}
			}
			i += 2
			continue
		}

		// Code starts here
		if !s.hasCode {
			s.hasCode = true
			s.stmtStartLine = s.lineNum
		}

		// PG E'...'
		if s.pgMode && (ch == 'E' || ch == 'e') && i+1 < n && line[i+1] == '\'' {
			s.trig.onNonKeyword()
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			if err := s.writeByteChecked('\''); err != nil {
				return err
			}
			s.inSingle = true
			s.inSingleEsc = true
			i += 2
			continue
		}

		// PG dollar quote
		if s.pgMode && ch == '$' {
			if tag, ok := parseDollarTag(line, i); ok {
				s.trig.onNonKeyword()
				if err := s.writeStringChecked(tag); err != nil {
					return err
				}
				s.dollarTag = tag
				i += len(tag)
				continue
			}
		}

		switch ch {
		case '\'':
			s.inSingle = true
			s.inSingleEsc = false
			s.trig.onNonKeyword()
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			i++
			continue
		case '"':
			s.inDouble = true
			s.trig.onNonKeyword()
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			i++
			continue
		case '`':
			s.inBacktick = true
			s.trig.onNonKeyword()
			if err := s.writeByteChecked(ch); err != nil {
				return err
			}
			i++
			continue
		case '[':
			if s.sqliteMode || s.mssqlMode {
				s.inBracket = true
				s.trig.onNonKeyword()
				if err := s.writeByteChecked(ch); err != nil {
					return err
				}
				i++
				continue
			}
		}

		// Numeric literal (prevent digit-prefixed sequences from being misread as keywords)
		if s.trig.enabled && ch >= '0' && ch <= '9' {
			j := i + 1
			for j < n && isIdentChar(line[j]) {
				j++
			}
			if err := s.writeStringChecked(line[i:j]); err != nil {
				return err
			}
			s.trig.onNonKeyword()
			i = j
			continue
		}

		// Unquoted identifier / keyword for trigger BEGIN...END block tracking
		if s.trig.enabled && isIdentStart(ch) {
			j := i + 1
			for j < n && isIdentChar(line[j]) {
				j++
			}
			word := line[i:j]
			if err := s.writeStringChecked(word); err != nil {
				return err
			}
			s.trig.onWord(word)
			i = j
			continue
		}

		if err := s.writeByteChecked(ch); err != nil {
			return err
		}
		s.trig.onSymbol(ch)
		i++
	}
	return nil
}

// Tokenize breaks a single SQL string into lexical tokens (including whitespace and comments).
func Tokenize(dialect, sqlText string) []Token {
	mysqlMode := isMySQLDialect(dialect)
	pgMode := isPostgresDialect(dialect)
	sqliteMode := isSQLiteDialect(dialect)
	mssqlMode := isMSSQLDialect(dialect)

	var tokens []Token
	n := len(sqlText)
	line, col := 1, 1
	advance := func(ch byte) {
		if ch == '\n' {
			line++
			col = 1
		} else {
			col++
		}
	}

	i := 0
	for i < n {
		startLine, startCol := line, col
		ch := sqlText[i]

		// Whitespace
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			start := i
			for i < n && (sqlText[i] == ' ' || sqlText[i] == '\t' || sqlText[i] == '\r' || sqlText[i] == '\n') {
				advance(sqlText[i])
				i++
			}
			tokens = append(tokens, Token{Kind: TokWhitespace, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// Line comment --
		if ch == '-' && i+1 < n && sqlText[i+1] == '-' {
			isLineComment := !mysqlMode || i+2 == n || sqlText[i+2] == ' ' || sqlText[i+2] == '\t' || sqlText[i+2] == '\r' || sqlText[i+2] == '\n'
			if isLineComment {
				start := i
				for i < n && sqlText[i] != '\n' {
					advance(sqlText[i])
					i++
				}
				tokens = append(tokens, Token{Kind: TokComment, Text: sqlText[start:i], Line: startLine, Col: startCol})
				continue
			}
		}

		// MySQL # line comment
		if mysqlMode && ch == '#' {
			start := i
			for i < n && sqlText[i] != '\n' {
				advance(sqlText[i])
				i++
			}
			tokens = append(tokens, Token{Kind: TokComment, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// Block comment /* ... */
		if ch == '/' && i+1 < n && sqlText[i+1] == '*' {
			start := i
			depth := 1
			advance('/')
			advance('*')
			i += 2
			for i < n && depth > 0 {
				if pgMode && sqlText[i] == '/' && i+1 < n && sqlText[i+1] == '*' {
					depth++
					advance('/')
					advance('*')
					i += 2
					continue
				}
				if sqlText[i] == '*' && i+1 < n && sqlText[i+1] == '/' {
					depth--
					advance('*')
					advance('/')
					i += 2
					continue
				}
				advance(sqlText[i])
				i++
			}
			tokens = append(tokens, Token{Kind: TokComment, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// PG E'...' string
		if pgMode && (ch == 'E' || ch == 'e') && i+1 < n && sqlText[i+1] == '\'' {
			start := i
			advance(ch)
			advance('\'')
			i += 2
			for i < n {
				c := sqlText[i]
				advance(c)
				i++
				if c == '\\' && i < n {
					advance(sqlText[i])
					i++
					continue
				}
				if c == '\'' {
					if i < n && sqlText[i] == '\'' {
						advance('\'')
						i++
						continue
					}
					break
				}
			}
			tokens = append(tokens, Token{Kind: TokString, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// PG dollar quote
		if pgMode && ch == '$' {
			if tag, ok := parseDollarTag(sqlText, i); ok {
				start := i
				for k := 0; k < len(tag); k++ {
					advance(tag[k])
				}
				i += len(tag)
				for i < n {
					if strings.HasPrefix(sqlText[i:], tag) {
						for k := 0; k < len(tag); k++ {
							advance(tag[k])
						}
						i += len(tag)
						break
					}
					advance(sqlText[i])
					i++
				}
				tokens = append(tokens, Token{Kind: TokString, Text: sqlText[start:i], Line: startLine, Col: startCol})
				continue
			}
		}

		// Single-quoted string
		if ch == '\'' {
			start := i
			advance(ch)
			i++
			for i < n {
				c := sqlText[i]
				advance(c)
				i++
				if mysqlMode && c == '\\' && i < n {
					advance(sqlText[i])
					i++
					continue
				}
				if c == '\'' {
					if i < n && sqlText[i] == '\'' {
						advance('\'')
						i++
						continue
					}
					break
				}
			}
			tokens = append(tokens, Token{Kind: TokString, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// Quoted identifiers
		if ch == '"' || ch == '`' || ((sqliteMode || mssqlMode) && ch == '[') {
			start := i
			closeCh := ch
			if ch == '[' {
				closeCh = ']'
			}
			advance(ch)
			i++
			for i < n {
				c := sqlText[i]
				advance(c)
				i++
				if mysqlMode && ch == '"' && c == '\\' && i < n {
					advance(sqlText[i])
					i++
					continue
				}
				if c == closeCh {
					if (closeCh != ']' || mssqlMode) && i < n && sqlText[i] == closeCh {
						advance(closeCh)
						i++
						continue
					}
					break
				}
			}
			tokens = append(tokens, Token{Kind: TokIdent, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// Number
		if ch >= '0' && ch <= '9' {
			start := i
			for i < n && ((sqlText[i] >= '0' && sqlText[i] <= '9') || sqlText[i] == '.' || sqlText[i] == 'e' || sqlText[i] == 'E' || sqlText[i] == 'x' || sqlText[i] == 'X' || (sqlText[i] >= 'a' && sqlText[i] <= 'f') || (sqlText[i] >= 'A' && sqlText[i] <= 'F')) {
				advance(sqlText[i])
				i++
			}
			tokens = append(tokens, Token{Kind: TokNumber, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// Identifier / keyword
		if isIdentStart(ch) {
			start := i
			for i < n && isIdentChar(sqlText[i]) {
				advance(sqlText[i])
				i++
			}
			tokens = append(tokens, Token{Kind: TokWord, Text: sqlText[start:i], Line: startLine, Col: startCol})
			continue
		}

		// Two-char operators
		if i+1 < n {
			two := sqlText[i : i+2]
			switch two {
			case "<>", "!=", "<=", ">=", "||", "::", "->", "->>", ":=":
				advance(sqlText[i])
				advance(sqlText[i+1])
				i += 2
				tokens = append(tokens, Token{Kind: TokSymbol, Text: two, Line: startLine, Col: startCol})
				continue
			}
		}

		// Single symbol
		advance(ch)
		i++
		tokens = append(tokens, Token{Kind: TokSymbol, Text: string(ch), Line: startLine, Col: startCol})
	}
	return tokens
}

// SignificantTokens returns non-whitespace, non-comment tokens.
func SignificantTokens(dialect, sqlText string) []Token {
	all := Tokenize(dialect, sqlText)
	out := make([]Token, 0, len(all))
	for _, t := range all {
		if t.Kind == TokWhitespace || t.Kind == TokComment {
			continue
		}
		out = append(out, t)
	}
	return out
}

// SplitCommandArgs splits a Redis-style command line into argv tokens respecting quotes.
func SplitCommandArgs(line string) []string {
	var args []string
	var cur strings.Builder
	inSingle := false
	inDouble := false
	hasToken := false
	for i := 0; i < len(line); i++ {
		ch := line[i]
		if inSingle {
			if ch == '\'' {
				inSingle = false
			} else if ch == '\\' && i+1 < len(line) {
				i++
				cur.WriteByte(line[i])
			} else {
				cur.WriteByte(ch)
			}
			continue
		}
		if inDouble {
			if ch == '"' {
				inDouble = false
			} else if ch == '\\' && i+1 < len(line) {
				i++
				switch line[i] {
				case 'n':
					cur.WriteByte('\n')
				case 'r':
					cur.WriteByte('\r')
				case 't':
					cur.WriteByte('\t')
				default:
					cur.WriteByte(line[i])
				}
			} else {
				cur.WriteByte(ch)
			}
			continue
		}
		if unicode.IsSpace(rune(ch)) {
			if hasToken {
				args = append(args, cur.String())
				cur.Reset()
				hasToken = false
			}
			continue
		}
		if ch == '\'' {
			inSingle = true
			hasToken = true
			continue
		}
		if ch == '"' {
			inDouble = true
			hasToken = true
			continue
		}
		cur.WriteByte(ch)
		hasToken = true
	}
	if hasToken {
		args = append(args, cur.String())
	}
	return args
}
