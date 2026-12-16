package ioengine

import (
	"bufio"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"
	"unicode"

	"go.mongodb.org/mongo-driver/v2/bson"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

const maxBSONDocBytes = 16 * 1024 * 1024

// --- Fixed-Width Text Reader & Writer ---

type fixedWidthTableReader struct {
	br       *bufio.Reader
	widths   []int
	cols     []string
	buffered []string
	hasBuf   bool
	eof      bool
	bundle   *closeBundle
}

func readDecodedLine(br *bufio.Reader) (string, error) {
	line, err := br.ReadString('\n')
	if err != nil && (!errors.Is(err, io.EOF) || len(line) == 0) {
		return "", err
	}
	line = strings.TrimSuffix(line, "\n")
	line = strings.TrimSuffix(line, "\r")
	return line, nil
}

func sliceFixedWidthLine(line string, widths []int) []string {
	runes := []rune(line)
	if len(widths) == 0 {
		// Heuristic fallback when widths not yet configured: split on 2+ spaces or keep single column.
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			return []string{""}
		}
		var parts []string
		start := 0
		spaces := 0
		for i, r := range runes {
			if r == ' ' || r == '\t' {
				spaces++
				if spaces == 2 {
					seg := strings.TrimSpace(string(runes[start : i-1]))
					if seg != "" || len(parts) > 0 {
						parts = append(parts, seg)
					}
					start = i + 1
				}
			} else {
				if spaces >= 2 {
					start = i
				}
				spaces = 0
			}
		}
		if start < len(runes) {
			if tail := strings.TrimSpace(string(runes[start:])); tail != "" || len(parts) == 0 {
				parts = append(parts, tail)
			}
		}
		if len(parts) == 0 {
			return []string{trimmed}
		}
		return parts
	}

	out := make([]string, len(widths))
	pos := 0
	for i, w := range widths {
		if w <= 0 {
			out[i] = ""
			continue
		}
		if pos >= len(runes) {
			out[i] = ""
			continue
		}
		end := min(pos+w, len(runes))
		out[i] = strings.TrimSpace(string(runes[pos:end]))
		pos = end
	}
	return out
}

func newFixedWidthTableReader(r io.Reader, widths []int, hasHeader bool, startRow int, bundle *closeBundle) (*fixedWidthTableReader, error) {
	br := bufio.NewReaderSize(r, StreamBufSize)
	for skip := 1; skip < startRow; skip++ {
		if _, err := readDecodedLine(br); err != nil {
			if errors.Is(err, io.EOF) {
				return &fixedWidthTableReader{br: br, widths: widths, cols: []string{}, eof: true, bundle: bundle}, nil
			}
			return nil, rpc.Error("DB_IMPORT_FAILED", "读取固定宽度文本文件失败："+err.Error())
		}
	}

	var firstLine string
	for {
		line, err := readDecodedLine(br)
		if errors.Is(err, io.EOF) {
			return &fixedWidthTableReader{br: br, widths: widths, cols: []string{}, eof: true, bundle: bundle}, nil
		}
		if err != nil {
			return nil, rpc.Error("DB_IMPORT_FAILED", "读取固定宽度文本首行失败："+err.Error())
		}
		if strings.TrimSpace(line) == "" {
			continue
		}
		firstLine = line
		break
	}

	first := sliceFixedWidthLine(firstLine, widths)
	if hasHeader {
		return &fixedWidthTableReader{
			br:     br,
			widths: widths,
			cols:   normalizeHeaderNames(first),
			bundle: bundle,
		}, nil
	}
	cols := make([]string, len(first))
	for i := range first {
		cols[i] = fmt.Sprintf("col_%d", i+1)
	}
	return &fixedWidthTableReader{
		br:       br,
		widths:   widths,
		cols:     cols,
		buffered: first,
		hasBuf:   true,
		bundle:   bundle,
	}, nil
}

func (r *fixedWidthTableReader) Columns() []string { return r.cols }
func (r *fixedWidthTableReader) Next() ([]any, error) {
	var rec []string
	if r.hasBuf {
		rec = r.buffered
		r.buffered = nil
		r.hasBuf = false
	} else {
		if r.eof {
			return nil, io.EOF
		}
		for {
			line, err := readDecodedLine(r.br)
			if errors.Is(err, io.EOF) {
				r.eof = true
				return nil, io.EOF
			}
			if err != nil {
				return nil, err
			}
			if strings.TrimSpace(line) == "" {
				continue
			}
			rec = sliceFixedWidthLine(line, r.widths)
			break
		}
	}
	return padStringSliceToAny(rec, len(r.cols)), nil
}
func (r *fixedWidthTableReader) Close() error { return r.bundle.closeAll() }

// readRawSampleLines reads the first maxLines raw text lines (decoded to UTF-8) for fixed_width inspection UI.
func readRawSampleLines(filePath, explicitEncoding string, maxLines int) ([]string, error) {
	if maxLines <= 0 {
		maxLines = 20
	}
	if maxLines > 50 {
		maxLines = 50
	}
	f, root, _, err := OpenLocalFileRoot(filePath)
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = f.Close()
		_ = root.Close()
	}()
	decR, _, err := DetectAndDecodeReader(f, explicitEncoding)
	if err != nil {
		return nil, err
	}
	br := bufio.NewReaderSize(decR, StreamBufSize)
	lines := make([]string, 0, maxLines)
	for len(lines) < maxLines {
		line, rErr := readDecodedLine(br)
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			break
		}
		if len(line) > 4096 {
			line = string([]rune(line)[:min(len([]rune(line)), 1024)])
		}
		lines = append(lines, line)
	}
	return lines, nil
}

type fixedWidthTableWriter struct {
	bw            *bufio.Writer
	widths        []int
	resolved      []int
	includeHeader bool
	nullRepr      string
}

func padFixedCell(s string, width int) string {
	s = strings.NewReplacer("\r\n", " ", "\n", " ", "\r", " ").Replace(s)
	runes := []rune(s)
	if len(runes) >= width {
		return string(runes[:width])
	}
	return s + strings.Repeat(" ", width-len(runes))
}

func (w *fixedWidthTableWriter) ensureWidths(cols []driver.QueryColumn, rowLen int) {
	n := max(len(cols), rowLen)
	if len(w.resolved) >= n {
		return
	}
	res := make([]int, n)
	for i := 0; i < n; i++ {
		if i < len(w.widths) && w.widths[i] > 0 {
			res[i] = w.widths[i]
		} else {
			base := 20
			if i < len(cols) {
				if l := len([]rune(cols[i].Name)) + 2; l > base {
					base = l
				}
			}
			res[i] = base
		}
	}
	w.resolved = res
}

func (w *fixedWidthTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.ensureWidths(cols, len(cols))
	if !w.includeHeader {
		return nil
	}
	var b strings.Builder
	for i, c := range cols {
		b.WriteString(padFixedCell(c.Name, w.resolved[i]))
	}
	b.WriteByte('\n')
	_, err := w.bw.WriteString(b.String())
	return err
}

func (w *fixedWidthTableWriter) WriteRow(row []any) error {
	w.ensureWidths(nil, len(row))
	var b strings.Builder
	for i, v := range row {
		b.WriteString(padFixedCell(formatCellString(v, w.nullRepr), w.resolved[i]))
	}
	b.WriteByte('\n')
	_, err := w.bw.WriteString(b.String())
	return err
}
func (w *fixedWidthTableWriter) Finish() error { return w.bw.Flush() }
func (w *fixedWidthTableWriter) Close() error  { return nil }

// --- Markdown (GFM Table) Reader & Writer ---

type markdownTableReader struct {
	cols   []string
	rows   [][]string
	pos    int
	bundle *closeBundle
}

func splitMarkdownRow(line string) ([]string, bool) {
	s := strings.TrimSpace(line)
	if !strings.Contains(s, "|") {
		return nil, false
	}
	if strings.HasPrefix(s, "|") {
		s = s[1:]
	}
	if strings.HasSuffix(s, "|") && !strings.HasSuffix(s, `\|`) {
		s = s[:len(s)-1]
	}
	var cells []string
	var cur strings.Builder
	escaped := false
	for _, r := range s {
		if escaped {
			if r == '|' || r == '\\' {
				cur.WriteRune(r)
			} else {
				cur.WriteByte('\\')
				cur.WriteRune(r)
			}
			escaped = false
			continue
		}
		if r == '\\' {
			escaped = true
			continue
		}
		if r == '|' {
			cells = append(cells, unescapeMDCell(cur.String()))
			cur.Reset()
			continue
		}
		cur.WriteRune(r)
	}
	if escaped {
		cur.WriteByte('\\')
	}
	cells = append(cells, unescapeMDCell(cur.String()))
	return cells, len(cells) > 0
}

func unescapeMDCell(s string) string {
	s = strings.TrimSpace(s)
	s = strings.ReplaceAll(s, "<br/>", "\n")
	s = strings.ReplaceAll(s, "<br />", "\n")
	s = strings.ReplaceAll(s, "<br>", "\n")
	return s
}

func isMarkdownSeparatorRow(cells []string) bool {
	if len(cells) == 0 {
		return false
	}
	for _, c := range cells {
		t := strings.TrimSpace(c)
		t = strings.TrimPrefix(t, ":")
		t = strings.TrimSuffix(t, ":")
		if len(t) < 3 {
			return false
		}
		for _, r := range t {
			if r != '-' {
				return false
			}
		}
	}
	return true
}

func newMarkdownTableReader(r io.Reader, hasHeader bool, bundle *closeBundle) (*markdownTableReader, error) {
	br := bufio.NewReaderSize(r, StreamBufSize)
	var pipeRows [][]string
	inTable := false
	for {
		line, err := readDecodedLine(br)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, rpc.Error("DB_IMPORT_FAILED", "读取 Markdown 表格文件失败："+err.Error())
		}
		cells, ok := splitMarkdownRow(line)
		if !ok {
			if inTable && len(pipeRows) > 0 {
				break
			}
			continue
		}
		inTable = true
		pipeRows = append(pipeRows, cells)
	}
	if len(pipeRows) == 0 {
		return &markdownTableReader{cols: []string{}, bundle: bundle}, nil
	}
	var cols []string
	var dataRows [][]string
	if len(pipeRows) >= 2 && isMarkdownSeparatorRow(pipeRows[1]) {
		cols = normalizeHeaderNames(pipeRows[0])
		dataRows = pipeRows[2:]
	} else if hasHeader {
		cols = normalizeHeaderNames(pipeRows[0])
		dataRows = pipeRows[1:]
	} else {
		cols = make([]string, len(pipeRows[0]))
		for i := range pipeRows[0] {
			cols[i] = fmt.Sprintf("col_%d", i+1)
		}
		dataRows = pipeRows
	}
	return &markdownTableReader{cols: cols, rows: dataRows, bundle: bundle}, nil
}

func (r *markdownTableReader) Columns() []string { return r.cols }
func (r *markdownTableReader) Next() ([]any, error) {
	if r.pos >= len(r.rows) {
		return nil, io.EOF
	}
	rec := r.rows[r.pos]
	r.pos++
	return padStringSliceToAny(rec, len(r.cols)), nil
}
func (r *markdownTableReader) Close() error { return r.bundle.closeAll() }

type markdownTableWriter struct {
	bw       *bufio.Writer
	nullRepr string
	cols     []driver.QueryColumn
	started  bool
}

func escapeMDCell(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "|", `\|`)
	s = strings.ReplaceAll(s, "\r\n", "<br>")
	s = strings.ReplaceAll(s, "\n", "<br>")
	s = strings.ReplaceAll(s, "\r", "<br>")
	return s
}

func (w *markdownTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.cols = cols
	w.started = true
	if len(cols) == 0 {
		return nil
	}
	headers := make([]string, len(cols))
	seps := make([]string, len(cols))
	for i, c := range cols {
		headers[i] = escapeMDCell(c.Name)
		seps[i] = "---"
	}
	if _, err := fmt.Fprintf(w.bw, "| %s |\n| %s |\n", strings.Join(headers, " | "), strings.Join(seps, " | ")); err != nil {
		return err
	}
	return nil
}

func (w *markdownTableWriter) WriteRow(row []any) error {
	if !w.started {
		fakeCols := make([]driver.QueryColumn, len(row))
		for i := range row {
			fakeCols[i] = driver.QueryColumn{Name: fmt.Sprintf("col_%d", i+1)}
		}
		if err := w.WriteHeader(fakeCols); err != nil {
			return err
		}
	}
	cells := make([]string, len(row))
	for i, v := range row {
		cells[i] = escapeMDCell(formatCellString(v, w.nullRepr))
	}
	_, err := fmt.Fprintf(w.bw, "| %s |\n", strings.Join(cells, " | "))
	return err
}
func (w *markdownTableWriter) Finish() error { return w.bw.Flush() }
func (w *markdownTableWriter) Close() error  { return nil }

// --- Pure Go YAML Sequence-of-Mappings Reader & Writer (Zero external deps) ---

type yamlTableReader struct {
	cols   []string
	rows   []map[string]any
	pos    int
	bundle *closeBundle
}

func newYAMLTableReader(r io.Reader, bundle *closeBundle) (*yamlTableReader, error) {
	br := bufio.NewReaderSize(r, StreamBufSize)
	var lines []string
	for {
		line, err := readDecodedLine(br)
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, rpc.Error("DB_IMPORT_FAILED", "读取 YAML 文件失败："+err.Error())
		}
		lines = append(lines, line)
	}

	colIndex := map[string]int{}
	var cols []string
	var rows []map[string]any
	var cur map[string]any
	addKey := func(k string) {
		if _, ok := colIndex[k]; !ok {
			colIndex[k] = len(cols)
			cols = append(cols, k)
		}
	}

	for i := 0; i < len(lines); i++ {
		raw := lines[i]
		trimmed := strings.TrimSpace(raw)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") || trimmed == "---" || trimmed == "..." || trimmed == "[]" {
			continue
		}

		// Check if line starts a new sequence item ("- ..." or "-")
		indent := countLeadingSpaces(raw)
		rest := raw[indent:]
		if rest == "-" || strings.HasPrefix(rest, "- ") || strings.HasPrefix(rest, "-\t") {
			if cur != nil {
				rows = append(rows, cur)
			}
			cur = map[string]any{}
			afterDash := strings.TrimSpace(rest[1:])
			if afterDash == "" || strings.HasPrefix(afterDash, "#") {
				continue
			}
			// Flow mapping: - {a: 1, b: "x"}
			if strings.HasPrefix(afterDash, "{") && strings.HasSuffix(afterDash, "}") {
				kList, m := parseYAMLFlowMap(afterDash)
				for _, k := range kList {
					addKey(k)
					cur[k] = m[k]
				}
				continue
			}
			if k, v, isBlock, ok := parseYAMLKeyValue(afterDash); ok {
				addKey(k)
				if isBlock {
					blockVal, nextIdx := readYAMLBlockScalar(lines, i+1, indent+2, v)
					cur[k] = blockVal
					i = nextIdx - 1
				} else {
					cur[k] = parseYAMLScalar(v)
				}
			}
			continue
		}

		// Continuation key: value inside current item (or single top-level mapping)
		if cur == nil {
			cur = map[string]any{}
		}
		if k, v, isBlock, ok := parseYAMLKeyValue(rest); ok {
			addKey(k)
			if isBlock {
				blockVal, nextIdx := readYAMLBlockScalar(lines, i+1, indent+1, v)
				cur[k] = blockVal
				i = nextIdx - 1
			} else {
				cur[k] = parseYAMLScalar(v)
			}
		}
	}
	if cur != nil && len(cur) > 0 {
		rows = append(rows, cur)
	}
	return &yamlTableReader{cols: cols, rows: rows, bundle: bundle}, nil
}

func countLeadingSpaces(s string) int {
	n := 0
	for n < len(s) && s[n] == ' ' {
		n++
	}
	return n
}

func parseYAMLKeyValue(s string) (key string, rawVal string, isBlock bool, ok bool) {
	// Support quoted or unquoted key followed by ":" (and space or end-of-line)
	s = strings.TrimSpace(s)
	if s == "" || strings.HasPrefix(s, "#") {
		return "", "", false, false
	}
	var colonIdx = -1
	inSingle, inDouble, escaped := false, false, false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if escaped {
			escaped = false
			continue
		}
		if inDouble {
			if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if ch == '\'' {
				inSingle = false
			}
			continue
		}
		if ch == '"' {
			inDouble = true
			continue
		}
		if ch == '\'' {
			inSingle = true
			continue
		}
		if ch == ':' && (i+1 == len(s) || s[i+1] == ' ' || s[i+1] == '\t') {
			colonIdx = i
			break
		}
	}
	if colonIdx <= 0 {
		return "", "", false, false
	}
	rawKey := strings.TrimSpace(s[:colonIdx])
	key = fmt.Sprint(parseYAMLScalar(rawKey))
	valPart := strings.TrimSpace(s[colonIdx+1:])
	if valPart == "|" || valPart == "|-" || valPart == "|+" || valPart == ">" || valPart == ">-" || valPart == ">+" {
		return key, valPart, true, true
	}
	return key, valPart, false, true
}

func readYAMLBlockScalar(lines []string, startIdx, minIndent int, indicator string) (string, int) {
	var collected []string
	blockIndent := -1
	idx := startIdx
	for idx < len(lines) {
		line := lines[idx]
		if strings.TrimSpace(line) == "" {
			collected = append(collected, "")
			idx++
			continue
		}
		ind := countLeadingSpaces(line)
		if ind < minIndent {
			break
		}
		if blockIndent < 0 {
			blockIndent = ind
		}
		if ind < blockIndent {
			break
		}
		collected = append(collected, line[blockIndent:])
		idx++
	}
	// Strip trailing empty lines for clip/strip indicators
	for len(collected) > 0 && collected[len(collected)-1] == "" {
		collected = collected[:len(collected)-1]
	}
	if strings.HasPrefix(indicator, ">") {
		return strings.Join(collected, " "), idx
	}
	return strings.Join(collected, "\n"), idx
}

func parseYAMLFlowMap(s string) ([]string, map[string]any) {
	inner := strings.TrimSpace(strings.TrimSuffix(strings.TrimPrefix(strings.TrimSpace(s), "{"), "}"))
	var keys []string
	out := map[string]any{}
	if inner == "" {
		return keys, out
	}
	var parts []string
	var cur strings.Builder
	inS, inD, esc := false, false, false
	depth := 0
	for i := 0; i < len(inner); i++ {
		ch := inner[i]
		if esc {
			cur.WriteByte(ch)
			esc = false
			continue
		}
		if inD {
			cur.WriteByte(ch)
			if ch == '\\' {
				esc = true
			} else if ch == '"' {
				inD = false
			}
			continue
		}
		if inS {
			cur.WriteByte(ch)
			if ch == '\'' {
				inS = false
			}
			continue
		}
		switch ch {
		case '"':
			inD = true
			cur.WriteByte(ch)
		case '\'':
			inS = true
			cur.WriteByte(ch)
		case '{', '[':
			depth++
			cur.WriteByte(ch)
		case '}', ']':
			if depth > 0 {
				depth--
			}
			cur.WriteByte(ch)
		case ',':
			if depth == 0 {
				parts = append(parts, cur.String())
				cur.Reset()
			} else {
				cur.WriteByte(ch)
			}
		default:
			cur.WriteByte(ch)
		}
	}
	if cur.Len() > 0 {
		parts = append(parts, cur.String())
	}
	for _, p := range parts {
		if k, v, _, ok := parseYAMLKeyValue(p); ok {
			keys = append(keys, k)
			out[k] = parseYAMLScalar(v)
		}
	}
	return keys, out
}

func stripYAMLInlineComment(s string) string {
	inS, inD, esc := false, false, false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if esc {
			esc = false
			continue
		}
		if inD {
			if ch == '\\' {
				esc = true
			} else if ch == '"' {
				inD = false
			}
			continue
		}
		if inS {
			if ch == '\'' {
				inS = false
			}
			continue
		}
		if ch == '"' {
			inD = true
		} else if ch == '\'' {
			inS = true
		} else if ch == '#' && i > 0 && (s[i-1] == ' ' || s[i-1] == '\t') {
			return strings.TrimSpace(s[:i])
		}
	}
	return strings.TrimSpace(s)
}

func parseYAMLScalar(raw string) any {
	s := stripYAMLInlineComment(raw)
	if s == "" || s == "null" || s == "Null" || s == "NULL" || s == "~" {
		return nil
	}
	if len(s) >= 2 && s[0] == '"' && s[len(s)-1] == '"' {
		var unq string
		if err := json.Unmarshal([]byte(s), &unq); err == nil {
			return unq
		}
		return s[1 : len(s)-1]
	}
	if len(s) >= 2 && s[0] == '\'' && s[len(s)-1] == '\'' {
		return strings.ReplaceAll(s[1:len(s)-1], "''", "'")
	}
	switch strings.ToLower(s) {
	case "true":
		return true
	case "false":
		return false
	}
	if n, err := strconv.ParseInt(s, 10, 64); err == nil {
		return n
	}
	if f, err := strconv.ParseFloat(s, 64); err == nil {
		return f
	}
	return s
}

func (r *yamlTableReader) Columns() []string { return r.cols }
func (r *yamlTableReader) Next() ([]any, error) {
	if r.pos >= len(r.rows) {
		return nil, io.EOF
	}
	m := r.rows[r.pos]
	r.pos++
	row := make([]any, len(r.cols))
	for i, c := range r.cols {
		row[i] = m[c]
	}
	return row, nil
}
func (r *yamlTableReader) Close() error { return r.bundle.closeAll() }

type yamlTableWriter struct {
	bw    *bufio.Writer
	cols  []driver.QueryColumn
	count int
}

func formatYAMLKey(key string) string {
	if needsYAMLQuote(key) {
		b, _ := json.Marshal(key)
		return string(b)
	}
	return key
}

func needsYAMLQuote(s string) bool {
	if s == "" {
		return true
	}
	low := strings.ToLower(s)
	switch low {
	case "null", "~", "true", "false", "yes", "no", "on", "off":
		return true
	}
	if _, err := strconv.ParseFloat(s, 64); err == nil {
		return true
	}
	if strings.TrimSpace(s) != s {
		return true
	}
	for i, r := range s {
		if r == '\n' || r == '\r' || r == '\t' || r == ':' || r == '#' || r == '"' || r == '\'' ||
			r == '{' || r == '}' || r == '[' || r == ']' || r == ',' || r == '&' || r == '*' ||
			r == '!' || r == '|' || r == '>' || r == '%' || r == '@' || r == '`' || r == '\\' ||
			(i == 0 && (r == '-' || r == '?')) || unicode.IsControl(r) {
			return true
		}
	}
	return false
}

func formatYAMLScalar(v any) string {
	if v == nil {
		return "null"
	}
	switch val := v.(type) {
	case bool:
		if val {
			return "true"
		}
		return "false"
	case int, int32, int64, uint, uint32, uint64:
		return fmt.Sprintf("%d", val)
	case float32, float64:
		return fmt.Sprintf("%v", val)
	case []byte:
		b, _ := json.Marshal("0x" + hex.EncodeToString(val))
		return string(b)
	case driver.LobRef:
		s := val.Preview
		if needsYAMLQuote(s) {
			b, _ := json.Marshal(s)
			return string(b)
		}
		return s
	case string:
		if needsYAMLQuote(val) {
			b, _ := json.Marshal(val)
			return string(b)
		}
		return val
	default:
		s := fmt.Sprint(val)
		if needsYAMLQuote(s) {
			b, _ := json.Marshal(s)
			return string(b)
		}
		return s
	}
}

func (w *yamlTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.cols = cols
	return nil
}

func (w *yamlTableWriter) WriteRow(row []any) error {
	for i, v := range row {
		key := fmt.Sprintf("col_%d", i+1)
		if i < len(w.cols) && w.cols[i].Name != "" {
			key = w.cols[i].Name
		}
		prefix := "  "
		if i == 0 {
			prefix = "- "
		}
		if _, err := fmt.Fprintf(w.bw, "%s%s: %s\n", prefix, formatYAMLKey(key), formatYAMLScalar(v)); err != nil {
			return err
		}
	}
	if len(row) == 0 {
		if _, err := w.bw.WriteString("- {}\n"); err != nil {
			return err
		}
	}
	w.count++
	return nil
}

func (w *yamlTableWriter) Finish() error {
	if w.count == 0 {
		if _, err := w.bw.WriteString("[]\n"); err != nil {
			return err
		}
	}
	return w.bw.Flush()
}
func (w *yamlTableWriter) Close() error { return nil }

// --- Concatenated BSON Document Stream Reader & Writer ---

type bsonTableReader struct {
	br       *bufio.Reader
	cols     []string
	colIndex map[string]int
	pending  []bson.D
	eof      bool
	bundle   *closeBundle
}

// ReadNextBSONDocument reads one raw BSON document from br (standard mongodump concatenated BSON stream).
func ReadNextBSONDocument(br *bufio.Reader) (bson.D, error) {
	var lenBuf [4]byte
	if _, err := io.ReadFull(br, lenBuf[:]); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, io.EOF
		}
		return nil, rpc.Error("DB_IMPORT_FAILED", "BSON 文档头不完整："+err.Error())
	}
	docLen := int(int32(binary.LittleEndian.Uint32(lenBuf[:])))
	if docLen < 5 || docLen > maxBSONDocBytes {
		return nil, rpc.Error("DB_IMPORT_FAILED", fmt.Sprintf("BSON 文档长度无效：%d", docLen))
	}
	raw := make([]byte, docLen)
	copy(raw[:4], lenBuf[:])
	if _, err := io.ReadFull(br, raw[4:]); err != nil {
		return nil, rpc.Error("DB_IMPORT_FAILED", "BSON 文档内容被截断："+err.Error())
	}
	var doc bson.D
	if err := bson.Unmarshal(raw, &doc); err != nil {
		return nil, rpc.Error("DB_IMPORT_FAILED", "BSON 反序列化失败："+err.Error())
	}
	return doc, nil
}

func newBSONTableReader(r io.Reader, bundle *closeBundle) (*bsonTableReader, error) {
	br := bufio.NewReaderSize(r, StreamBufSize)
	tr := &bsonTableReader{
		br:       br,
		colIndex: map[string]int{},
		bundle:   bundle,
	}
	for len(tr.pending) < 20 {
		doc, err := ReadNextBSONDocument(br)
		if errors.Is(err, io.EOF) {
			tr.eof = true
			break
		}
		if err != nil {
			return nil, err
		}
		for _, elem := range doc {
			if _, ok := tr.colIndex[elem.Key]; !ok {
				tr.colIndex[elem.Key] = len(tr.cols)
				tr.cols = append(tr.cols, elem.Key)
			}
		}
		tr.pending = append(tr.pending, doc)
	}
	return tr, nil
}

func normalizeBSONValue(v any) any {
	switch val := v.(type) {
	case nil, bool, string:
		return val
	case int32:
		return int64(val)
	case int64, float64:
		return val
	case bson.ObjectID:
		return val.Hex()
	case bson.DateTime:
		return val.Time().UTC().Format(time.RFC3339Nano)
	case bson.Binary:
		return val.Data
	case bson.Decimal128:
		return val.String()
	case bson.D:
		if raw, err := bson.MarshalExtJSON(val, false, false); err == nil {
			return string(raw)
		}
		return fmt.Sprint(val)
	case bson.A:
		out := make([]any, len(val))
		for i, e := range val {
			out[i] = normalizeBSONValue(e)
		}
		if b, err := json.Marshal(out); err == nil {
			return string(b)
		}
		return fmt.Sprint(val)
	default:
		return fmt.Sprint(val)
	}
}

func (r *bsonTableReader) Columns() []string { return r.cols }
func (r *bsonTableReader) Next() ([]any, error) {
	var doc bson.D
	if len(r.pending) > 0 {
		doc = r.pending[0]
		r.pending = r.pending[1:]
	} else if !r.eof {
		var err error
		doc, err = ReadNextBSONDocument(r.br)
		if err != nil {
			if errors.Is(err, io.EOF) {
				r.eof = true
			}
			return nil, err
		}
	} else {
		return nil, io.EOF
	}
	m := make(map[string]any, len(doc))
	for _, elem := range doc {
		m[elem.Key] = normalizeBSONValue(elem.Value)
	}
	row := make([]any, len(r.cols))
	for i, c := range r.cols {
		row[i] = m[c]
	}
	return row, nil
}
func (r *bsonTableReader) Close() error { return r.bundle.closeAll() }

type bsonTableWriter struct {
	bw   *bufio.Writer
	cols []driver.QueryColumn
}

func (w *bsonTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.cols = cols
	return nil
}

func (w *bsonTableWriter) WriteRow(row []any) error {
	doc := make(bson.D, 0, len(row))
	for i, v := range row {
		key := fmt.Sprintf("col_%d", i+1)
		if i < len(w.cols) && w.cols[i].Name != "" {
			key = w.cols[i].Name
		}
		if lob, ok := v.(driver.LobRef); ok {
			v = lob.Preview
		}
		doc = append(doc, bson.E{Key: key, Value: v})
	}
	raw, err := bson.Marshal(doc)
	if err != nil {
		return err
	}
	_, err = w.bw.Write(raw)
	return err
}
func (w *bsonTableWriter) Finish() error { return w.bw.Flush() }
func (w *bsonTableWriter) Close() error  { return nil }

// --- Redis RESP2 Command Stream Reader & Writer ---

type respTableReader struct {
	rows   [][]any
	pos    int
	bundle *closeBundle
}

func newRESPTableReader(r io.Reader, bundle *closeBundle) (*respTableReader, error) {
	var rows [][]any
	_, err := driver.StreamRESPCommands(r, func(cmd []string) error {
		if len(cmd) == 0 {
			return nil
		}
		verb := strings.ToUpper(strings.TrimSpace(cmd[0]))
		key := ""
		if len(cmd) >= 2 {
			key = cmd[1]
		}
		var rest []string
		if len(cmd) > 2 {
			rest = cmd[2:]
		} else {
			rest = []string{}
		}
		argsJSON, _ := json.Marshal(rest)
		rows = append(rows, []any{verb, key, string(argsJSON)})
		return nil
	})
	if err != nil {
		return nil, rpc.Error("DB_IMPORT_FAILED", "解析 Redis RESP2 文件失败："+err.Error())
	}
	return &respTableReader{rows: rows, bundle: bundle}, nil
}

func (r *respTableReader) Columns() []string { return []string{"command", "key", "args"} }
func (r *respTableReader) Next() ([]any, error) {
	if r.pos >= len(r.rows) {
		return nil, io.EOF
	}
	row := r.rows[r.pos]
	r.pos++
	return row, nil
}
func (r *respTableReader) Close() error { return r.bundle.closeAll() }

type respTableWriter struct {
	bw        *bufio.Writer
	tableName string
	nullRepr  string
	cols      []driver.QueryColumn
	rowIdx    int64
}

func (w *respTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.cols = cols
	return nil
}

func (w *respTableWriter) WriteRow(row []any) error {
	w.rowIdx++
	// Case 1: Structured RESP command rows: [command, key, args(json array or value)]
	if len(w.cols) >= 2 && strings.EqualFold(w.cols[0].Name, "command") && strings.EqualFold(w.cols[1].Name, "key") {
		verb := strings.ToUpper(strings.TrimSpace(formatCellString(row[0], "")))
		if verb == "" {
			return nil
		}
		args := []string{verb}
		if len(row) >= 2 {
			k := formatCellString(row[1], "")
			if k != "" || len(row) >= 3 {
				args = append(args, k)
			}
		}
		if len(row) >= 3 && row[2] != nil {
			rawArgs := strings.TrimSpace(formatCellString(row[2], ""))
			var parsed []string
			if strings.HasPrefix(rawArgs, "[") && json.Unmarshal([]byte(rawArgs), &parsed) == nil {
				args = append(args, parsed...)
			} else if rawArgs != "" {
				args = append(args, rawArgs)
			}
		}
		_, err := w.bw.Write(driver.EncodeRESPCommand(args...))
		return err
	}

	// Case 2: 2-column key/value -> SET key value
	if len(w.cols) == 2 && strings.EqualFold(w.cols[0].Name, "key") && strings.EqualFold(w.cols[1].Name, "value") && len(row) >= 2 {
		_, err := w.bw.Write(driver.EncodeRESPCommand("SET", formatCellString(row[0], ""), formatCellString(row[1], w.nullRepr)))
		return err
	}

	// Case 3: Relational row -> HSET <tableName>:<firstColOrIdx> col1 val1 col2 val2 ...
	prefix := firstNonEmpty(w.tableName, "row")
	keySuffix := strconv.FormatInt(w.rowIdx, 10)
	if len(row) > 0 && row[0] != nil {
		if s := strings.TrimSpace(formatCellString(row[0], "")); s != "" && len(s) <= 128 {
			keySuffix = s
		}
	}
	cmdArgs := make([]string, 0, 2+len(row)*2)
	cmdArgs = append(cmdArgs, "HSET", prefix+":"+keySuffix)
	for i, v := range row {
		col := fmt.Sprintf("col_%d", i+1)
		if i < len(w.cols) && w.cols[i].Name != "" {
			col = w.cols[i].Name
		}
		cmdArgs = append(cmdArgs, col, formatCellString(v, w.nullRepr))
	}
	_, err := w.bw.Write(driver.EncodeRESPCommand(cmdArgs...))
	return err
}

func (w *respTableWriter) Finish() error { return w.bw.Flush() }
func (w *respTableWriter) Close() error  { return nil }
