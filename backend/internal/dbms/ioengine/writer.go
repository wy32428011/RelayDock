package ioengine

import (
	"bufio"
	"encoding/csv"
	"encoding/hex"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"html"
	"io"
	"strings"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

// TableWriter streams exported query/table rows directly to an io.Writer with bounded memory.
type TableWriter interface {
	WriteHeader(cols []driver.QueryColumn) error
	WriteRow(row []any) error
	Finish() error
	Close() error
}

// WriterOptions configures a streaming TableWriter.
type WriterOptions struct {
	Format             string
	Encoding           string
	Delimiter          string
	Sheet              string
	IncludeHeader      bool
	PrettyJSON         bool
	ExtendedInsert     bool
	TableName          string
	TargetTableSQL     string
	Dialect            driver.Dialect
	NullRepresentation string
	DDLStatement       string
	FixedWidths        []int
	SQLWriteMode       string
	PrimaryKeys        []string
}

// NewTableWriter constructs a streaming TableWriter for all 14 DbDataFileFormat formats.
func NewTableWriter(out io.Writer, opts WriterOptions) (TableWriter, error) {
	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = "csv"
	}

	switch format {
	case "xlsx":
		return newXLSXTableWriter(out, opts)
	case "csv", "tsv", "txt":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		bw := bufio.NewWriterSize(encW, StreamBufSize)
		delim := ','
		if format == "tsv" || opts.Delimiter == `\t` || opts.Delimiter == "\t" || strings.EqualFold(opts.Delimiter, "tab") {
			delim = '\t'
		} else if opts.Delimiter != "" {
			if runes := []rune(opts.Delimiter); len(runes) > 0 {
				delim = runes[0]
			}
		} else if format == "txt" {
			delim = '\t'
		}
		cw := csv.NewWriter(bw)
		cw.Comma = delim
		return &csvTableWriter{
			bw:            bw,
			cw:            cw,
			includeHeader: opts.IncludeHeader,
			nullRepr:      opts.NullRepresentation,
		}, nil
	case "fixed_width":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &fixedWidthTableWriter{
			bw:            bufio.NewWriterSize(encW, StreamBufSize),
			widths:        opts.FixedWidths,
			includeHeader: opts.IncludeHeader,
			nullRepr:      opts.NullRepresentation,
		}, nil
	case "json":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &jsonTableWriter{
			bw:     bufio.NewWriterSize(encW, StreamBufSize),
			pretty: opts.PrettyJSON,
		}, nil
	case "ndjson":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &ndjsonTableWriter{
			bw: bufio.NewWriterSize(encW, StreamBufSize),
		}, nil
	case "xml":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &xmlTableWriter{
			bw:        bufio.NewWriterSize(encW, StreamBufSize),
			tableName: firstNonEmpty(opts.TableName, "table"),
		}, nil
	case "html":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &htmlTableWriter{
			bw:        bufio.NewWriterSize(encW, StreamBufSize),
			tableName: firstNonEmpty(opts.TableName, "Export"),
			nullRepr:  opts.NullRepresentation,
		}, nil
	case "markdown":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &markdownTableWriter{
			bw:       bufio.NewWriterSize(encW, StreamBufSize),
			nullRepr: opts.NullRepresentation,
		}, nil
	case "yaml":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &yamlTableWriter{
			bw: bufio.NewWriterSize(encW, StreamBufSize),
		}, nil
	case "bson":
		return &bsonTableWriter{
			bw: bufio.NewWriterSize(out, StreamBufSize),
		}, nil
	case "resp":
		return &respTableWriter{
			bw:        bufio.NewWriterSize(out, StreamBufSize),
			tableName: firstNonEmpty(opts.TableName, "row"),
			nullRepr:  opts.NullRepresentation,
		}, nil
	case "sql":
		encW, err := WrapEncodedWriter(out, opts.Encoding)
		if err != nil {
			return nil, err
		}
		return &sqlTableWriter{
			bw:             bufio.NewWriterSize(encW, StreamBufSize),
			dialect:        opts.Dialect,
			targetTableSQL: firstNonEmpty(opts.TargetTableSQL, opts.TableName),
			extendedInsert: opts.ExtendedInsert,
			ddlStatement:   opts.DDLStatement,
			sqlWriteMode:   strings.ToLower(strings.TrimSpace(opts.SQLWriteMode)),
			primaryKeys:    opts.PrimaryKeys,
		}, nil
	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的导出文件格式："+format)
	}
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return strings.TrimSpace(a)
	}
	return b
}

func formatCellString(v any, nullRepr string) string {
	if v == nil {
		return nullRepr
	}
	switch val := v.(type) {
	case string:
		return val
	case []byte:
		return "0x" + hex.EncodeToString(val)
	case driver.LobRef:
		return val.Preview
	default:
		return fmt.Sprint(val)
	}
}

// --- CSV / TSV / TXT Writer ---

type csvTableWriter struct {
	bw            *bufio.Writer
	cw            *csv.Writer
	includeHeader bool
	nullRepr      string
}

func (w *csvTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	if !w.includeHeader {
		return nil
	}
	rec := make([]string, len(cols))
	for i, c := range cols {
		rec[i] = c.Name
	}
	return w.cw.Write(rec)
}
func (w *csvTableWriter) WriteRow(row []any) error {
	rec := make([]string, len(row))
	for i, v := range row {
		rec[i] = formatCellString(v, w.nullRepr)
	}
	return w.cw.Write(rec)
}
func (w *csvTableWriter) Finish() error {
	w.cw.Flush()
	if err := w.cw.Error(); err != nil {
		return err
	}
	return w.bw.Flush()
}
func (w *csvTableWriter) Close() error { return nil }

// --- XLSX StreamWriter (Single & Multi-Sheet) ---

// ExcelMaxCellChars is Excel OOXML's hard maximum number of characters allowed in a single worksheet cell.
const ExcelMaxCellChars = 32767

// TruncationReporter is optionally implemented by TableWriter formats (such as XLSX)
// that enforce format-specific cell length ceilings so callers can emit explicit warnings.
type TruncationReporter interface {
	TruncatedCells() int64
}

type xlsxTableWriter struct {
	out            io.Writer
	file           *excelize.File
	sw             *excelize.StreamWriter
	sheetName      string
	includeHeader  bool
	nullRepr       string
	rowNum         int
	truncatedCells int64
	finished       bool
}

func newXLSXTableWriter(out io.Writer, opts WriterOptions) (*xlsxTableWriter, error) {
	f := excelize.NewFile()
	sheet := sanitizeSheetName(firstNonEmpty(opts.Sheet, opts.TableName))
	if sheet == "" {
		sheet = "Sheet1"
	}
	defaultSheet := f.GetSheetName(0)
	if defaultSheet != sheet {
		if err := f.SetSheetName(defaultSheet, sheet); err != nil {
			_ = f.Close()
			return nil, rpc.Error("DB_EXPORT_FAILED", "创建 Excel 工作表失败："+err.Error())
		}
	}
	sw, err := f.NewStreamWriter(sheet)
	if err != nil {
		_ = f.Close()
		return nil, rpc.Error("DB_EXPORT_FAILED", "初始化 Excel 流式写入器失败："+err.Error())
	}
	return &xlsxTableWriter{
		out:           out,
		file:          f,
		sw:            sw,
		sheetName:     sheet,
		includeHeader: opts.IncludeHeader,
		nullRepr:      opts.NullRepresentation,
	}, nil
}

func sanitizeSheetName(name string) string {
	r := strings.NewReplacer(":", "_", `\`, "_", "/", "_", "?", "_", "*", "_", "[", "_", "]", "_")
	s := strings.TrimSpace(r.Replace(name))
	s = strings.Trim(s, "'")
	if len([]rune(s)) > 31 {
		s = string([]rune(s)[:31])
	}
	return strings.TrimSpace(s)
}

func truncateExcelString(s string) (string, bool) {
	if len(s) <= ExcelMaxCellChars {
		return s, false
	}
	if utf8.RuneCountInString(s) <= ExcelMaxCellChars {
		return s, false
	}
	runes := []rune(s)
	return string(runes[:ExcelMaxCellChars]), true
}

func formatXLSXCell(v any, nullRepr string) (any, bool) {
	if v == nil {
		return nullRepr, false
	}
	switch val := v.(type) {
	case string:
		return truncateExcelString(val)
	case []byte:
		return truncateExcelString("0x" + hex.EncodeToString(val))
	case driver.LobRef:
		return truncateExcelString(val.Preview)
	default:
		return val, false
	}
}

func (w *xlsxTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	if !w.includeHeader {
		return nil
	}
	w.rowNum++
	vals := make([]any, len(cols))
	for i, c := range cols {
		vals[i] = c.Name
	}
	cell, err := excelize.CoordinatesToCellName(1, w.rowNum)
	if err != nil {
		return err
	}
	return w.sw.SetRow(cell, vals)
}

func (w *xlsxTableWriter) WriteRow(row []any) error {
	w.rowNum++
	vals := make([]any, len(row))
	for i, v := range row {
		cellVal, trunc := formatXLSXCell(v, w.nullRepr)
		if trunc {
			w.truncatedCells++
		}
		vals[i] = cellVal
	}
	cell, err := excelize.CoordinatesToCellName(1, w.rowNum)
	if err != nil {
		return err
	}
	return w.sw.SetRow(cell, vals)
}

// TruncatedCells returns the number of cells truncated to Excel's 32,767-character limit.
func (w *xlsxTableWriter) TruncatedCells() int64 {
	return w.truncatedCells
}

func (w *xlsxTableWriter) Finish() error {
	if w.finished {
		return nil
	}
	w.finished = true
	if err := w.sw.Flush(); err != nil {
		return err
	}
	_, err := w.file.WriteTo(w.out)
	return err
}

func (w *xlsxTableWriter) Close() error {
	return w.file.Close()
}

// XLSXWorkbookWriter streams multiple tables into distinct uniquely-named sheets of a single .xlsx workbook.
type XLSXWorkbookWriter struct {
	out            io.Writer
	file           *excelize.File
	sw             *excelize.StreamWriter
	usedNames      map[string]bool
	sheetCount     int
	includeHeader  bool
	nullRepr       string
	rowNum         int
	truncatedCells int64
	finished       bool
}

// NewXLSXWorkbookWriter constructs a multi-sheet streaming .xlsx writer.
func NewXLSXWorkbookWriter(out io.Writer, includeHeader bool, nullRepr string) *XLSXWorkbookWriter {
	return &XLSXWorkbookWriter{
		out:           out,
		file:          excelize.NewFile(),
		usedNames:     make(map[string]bool),
		includeHeader: includeHeader,
		nullRepr:      nullRepr,
	}
}

func (w *XLSXWorkbookWriter) uniqueSheetName(raw string) string {
	base := sanitizeSheetName(raw)
	if base == "" {
		base = fmt.Sprintf("Sheet%d", w.sheetCount+1)
	}
	if !w.usedNames[strings.ToLower(base)] {
		w.usedNames[strings.ToLower(base)] = true
		return base
	}
	for n := 2; n < 10000; n++ {
		suffix := fmt.Sprintf("_%d", n)
		runes := []rune(base)
		maxBase := 31 - len([]rune(suffix))
		if len(runes) > maxBase {
			runes = runes[:maxBase]
		}
		cand := string(runes) + suffix
		if !w.usedNames[strings.ToLower(cand)] {
			w.usedNames[strings.ToLower(cand)] = true
			return cand
		}
	}
	cand := fmt.Sprintf("Sheet_%d", w.sheetCount+1)
	w.usedNames[strings.ToLower(cand)] = true
	return cand
}

// StartSheet flushes any active sheet stream and begins writing a new worksheet for tableName.
func (w *XLSXWorkbookWriter) StartSheet(tableName string, cols []driver.QueryColumn) (string, error) {
	if w.sw != nil {
		if err := w.sw.Flush(); err != nil {
			return "", err
		}
		w.sw = nil
	}
	sheet := w.uniqueSheetName(tableName)
	if w.sheetCount == 0 {
		defaultSheet := w.file.GetSheetName(0)
		if defaultSheet != sheet {
			if err := w.file.SetSheetName(defaultSheet, sheet); err != nil {
				return "", rpc.Error("DB_EXPORT_FAILED", "创建 Excel 工作表失败："+err.Error())
			}
		}
	} else {
		if _, err := w.file.NewSheet(sheet); err != nil {
			return "", rpc.Error("DB_EXPORT_FAILED", "创建 Excel 工作表失败："+err.Error())
		}
	}
	sw, err := w.file.NewStreamWriter(sheet)
	if err != nil {
		return "", rpc.Error("DB_EXPORT_FAILED", "初始化 Excel 流式写入器失败："+err.Error())
	}
	w.sw = sw
	w.sheetCount++
	w.rowNum = 0

	if w.includeHeader {
		w.rowNum++
		vals := make([]any, len(cols))
		for i, c := range cols {
			vals[i] = c.Name
		}
		cell, err := excelize.CoordinatesToCellName(1, w.rowNum)
		if err != nil {
			return "", err
		}
		if err := w.sw.SetRow(cell, vals); err != nil {
			return "", err
		}
	}
	return sheet, nil
}

// WriteRow writes a row to the currently active worksheet.
func (w *XLSXWorkbookWriter) WriteRow(row []any) error {
	if w.sw == nil {
		return rpc.Error("DB_EXPORT_FAILED", "尚未初始化当前 Excel 工作表")
	}
	w.rowNum++
	vals := make([]any, len(row))
	for i, v := range row {
		cellVal, trunc := formatXLSXCell(v, w.nullRepr)
		if trunc {
			w.truncatedCells++
		}
		vals[i] = cellVal
	}
	cell, err := excelize.CoordinatesToCellName(1, w.rowNum)
	if err != nil {
		return err
	}
	return w.sw.SetRow(cell, vals)
}

// TruncatedCells returns the total number of cells truncated to Excel's 32,767-character limit across all sheets.
func (w *XLSXWorkbookWriter) TruncatedCells() int64 {
	return w.truncatedCells
}

// Finish flushes the final worksheet and serializes the entire workbook to out.
func (w *XLSXWorkbookWriter) Finish() error {
	if w.finished {
		return nil
	}
	w.finished = true
	if w.sw != nil {
		if err := w.sw.Flush(); err != nil {
			return err
		}
		w.sw = nil
	}
	_, err := w.file.WriteTo(w.out)
	return err
}

// Close releases underlying workbook resources.
func (w *XLSXWorkbookWriter) Close() error {
	if w.file != nil {
		return w.file.Close()
	}
	return nil
}

// --- JSON Streaming Writer ---

type jsonTableWriter struct {
	bw      *bufio.Writer
	pretty  bool
	cols    []driver.QueryColumn
	started bool
	count   int
}

func (w *jsonTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.cols = cols
	w.started = true
	if w.pretty {
		_, err := w.bw.WriteString("[\n")
		return err
	}
	return w.bw.WriteByte('[')
}

func (w *jsonTableWriter) WriteRow(row []any) error {
	if !w.started {
		if err := w.WriteHeader(nil); err != nil {
			return err
		}
	}
	if w.count > 0 {
		if w.pretty {
			if _, err := w.bw.WriteString(",\n"); err != nil {
				return err
			}
		} else {
			if err := w.bw.WriteByte(','); err != nil {
				return err
			}
		}
	}
	obj := rowToOrderedJSON(w.cols, row, w.pretty)
	if w.pretty {
		if _, err := w.bw.WriteString("  "); err != nil {
			return err
		}
	}
	if _, err := w.bw.Write(obj); err != nil {
		return err
	}
	w.count++
	return nil
}

func (w *jsonTableWriter) Finish() error {
	if !w.started {
		if _, err := w.bw.WriteString("[]\n"); err != nil {
			return err
		}
		return w.bw.Flush()
	}
	if w.pretty {
		if w.count > 0 {
			if err := w.bw.WriteByte('\n'); err != nil {
				return err
			}
		}
		if _, err := w.bw.WriteString("]\n"); err != nil {
			return err
		}
	} else {
		if _, err := w.bw.WriteString("]\n"); err != nil {
			return err
		}
	}
	return w.bw.Flush()
}
func (w *jsonTableWriter) Close() error { return nil }

// --- NDJSON Streaming Writer ---

type ndjsonTableWriter struct {
	bw   *bufio.Writer
	cols []driver.QueryColumn
}

func (w *ndjsonTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.cols = cols
	return nil
}
func (w *ndjsonTableWriter) WriteRow(row []any) error {
	b := rowToOrderedJSON(w.cols, row, false)
	if _, err := w.bw.Write(b); err != nil {
		return err
	}
	return w.bw.WriteByte('\n')
}
func (w *ndjsonTableWriter) Finish() error { return w.bw.Flush() }
func (w *ndjsonTableWriter) Close() error  { return nil }

func rowToOrderedJSON(cols []driver.QueryColumn, row []any, _ bool) []byte {
	var b strings.Builder
	b.WriteByte('{')
	for i := range row {
		if i > 0 {
			b.WriteByte(',')
		}
		key := fmt.Sprintf("col_%d", i+1)
		if i < len(cols) && cols[i].Name != "" {
			key = cols[i].Name
		}
		kb, _ := json.Marshal(key)
		b.Write(kb)
		b.WriteByte(':')
		val := row[i]
		if lob, ok := val.(driver.LobRef); ok {
			val = lob.Preview
		}
		vb, err := json.Marshal(val)
		if err != nil {
			vb, _ = json.Marshal(fmt.Sprint(val))
		}
		b.Write(vb)
	}
	b.WriteByte('}')
	return []byte(b.String())
}

// --- XML Streaming Writer ---

type xmlTableWriter struct {
	bw        *bufio.Writer
	tableName string
	cols      []driver.QueryColumn
	started   bool
}

func sanitizeXMLTag(name string) string {
	var b strings.Builder
	for i, r := range name {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_' || (i > 0 && ((r >= '0' && r <= '9') || r == '-' || r == '.')) {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	if b.Len() == 0 {
		return "col"
	}
	return b.String()
}

func (w *xmlTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.cols = cols
	w.started = true
	_, err := fmt.Fprintf(w.bw, "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<rows table=%q>\n", w.tableName)
	return err
}

func (w *xmlTableWriter) WriteRow(row []any) error {
	if !w.started {
		if err := w.WriteHeader(nil); err != nil {
			return err
		}
	}
	if _, err := w.bw.WriteString("  <row>"); err != nil {
		return err
	}
	for i, v := range row {
		tag := fmt.Sprintf("col_%d", i+1)
		if i < len(w.cols) && w.cols[i].Name != "" {
			tag = sanitizeXMLTag(w.cols[i].Name)
		}
		if v == nil {
			if _, err := fmt.Fprintf(w.bw, "<%s nil=\"true\"/>", tag); err != nil {
				return err
			}
			continue
		}
		if _, err := fmt.Fprintf(w.bw, "<%s>", tag); err != nil {
			return err
		}
		if err := xml.EscapeText(w.bw, []byte(formatCellString(v, ""))); err != nil {
			return err
		}
		if _, err := fmt.Fprintf(w.bw, "</%s>", tag); err != nil {
			return err
		}
	}
	_, err := w.bw.WriteString("</row>\n")
	return err
}

func (w *xmlTableWriter) Finish() error {
	if !w.started {
		if err := w.WriteHeader(nil); err != nil {
			return err
		}
	}
	if _, err := w.bw.WriteString("</rows>\n"); err != nil {
		return err
	}
	return w.bw.Flush()
}
func (w *xmlTableWriter) Close() error { return nil }

// --- Offline Self-Contained HTML Writer (Zero external CDN) ---

type htmlTableWriter struct {
	bw        *bufio.Writer
	tableName string
	nullRepr  string
	started   bool
}

func (w *htmlTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	w.started = true
	_, err := fmt.Fprintf(w.bw, `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<title>%s</title>
<style>
body{font-family:system-ui,-apple-system,sans-serif;margin:16px;color:#111827;background:#fff;}
table{border-collapse:collapse;width:100%%;font-size:13px;}
th,td{border:1px solid #d1d5db;padding:6px 10px;text-align:left;vertical-align:top;}
th{background:#f3f4f6;font-weight:600;}
tr:nth-child(even) td{background:#f9fafb;}
</style>
</head>
<body>
<h2>%s</h2>
<table>
<thead><tr>`, html.EscapeString(w.tableName), html.EscapeString(w.tableName))
	if err != nil {
		return err
	}
	for _, c := range cols {
		if _, err := fmt.Fprintf(w.bw, "<th>%s</th>", html.EscapeString(c.Name)); err != nil {
			return err
		}
	}
	_, err = w.bw.WriteString("</tr></thead>\n<tbody>\n")
	return err
}

func (w *htmlTableWriter) WriteRow(row []any) error {
	if !w.started {
		if err := w.WriteHeader(nil); err != nil {
			return err
		}
	}
	if _, err := w.bw.WriteString("<tr>"); err != nil {
		return err
	}
	for _, v := range row {
		if _, err := fmt.Fprintf(w.bw, "<td>%s</td>", html.EscapeString(formatCellString(v, w.nullRepr))); err != nil {
			return err
		}
	}
	_, err := w.bw.WriteString("</tr>\n")
	return err
}

func (w *htmlTableWriter) Finish() error {
	if !w.started {
		if err := w.WriteHeader(nil); err != nil {
			return err
		}
	}
	if _, err := w.bw.WriteString("</tbody>\n</table>\n</body>\n</html>\n"); err != nil {
		return err
	}
	return w.bw.Flush()
}
func (w *htmlTableWriter) Close() error { return nil }

// --- SQL Streaming Writer ---

type sqlTableWriter struct {
	bw             *bufio.Writer
	dialect        driver.Dialect
	targetTableSQL string
	extendedInsert bool
	ddlStatement   string
	sqlWriteMode   string
	primaryKeys    []string
	colNames       []string
	quotedCols     string
	batch          []string
}

func (w *sqlTableWriter) WriteHeader(cols []driver.QueryColumn) error {
	if strings.TrimSpace(w.ddlStatement) != "" {
		stmt := strings.TrimSpace(w.ddlStatement)
		if !strings.HasSuffix(stmt, ";") {
			stmt += ";"
		}
		if _, err := w.bw.WriteString(stmt + "\n\n"); err != nil {
			return err
		}
	}
	w.colNames = make([]string, len(cols))
	qCols := make([]string, len(cols))
	for i, c := range cols {
		w.colNames[i] = c.Name
		if w.dialect != nil {
			qCols[i] = w.dialect.QuoteIdent(c.Name)
		} else {
			qCols[i] = `"` + strings.ReplaceAll(c.Name, `"`, `""`) + `"`
		}
	}
	w.quotedCols = strings.Join(qCols, ", ")
	if w.dialect != nil && w.dialect.Engine() == "oracle" {
		w.extendedInsert = false
	}
	return nil
}

func (w *sqlTableWriter) WriteRow(row []any) error {
	lits := make([]string, len(row))
	for i, v := range row {
		if w.dialect != nil {
			lits[i] = w.dialect.FormatLiteral(v)
		} else if v == nil {
			lits[i] = "NULL"
		} else {
			lits[i] = "'" + strings.ReplaceAll(fmt.Sprint(v), "'", "''") + "'"
		}
	}
	w.batch = append(w.batch, "("+strings.Join(lits, ", ")+")")
	limit := 1
	if w.extendedInsert {
		limit = 100
	}
	if len(w.batch) >= limit {
		return w.flushBatch()
	}
	return nil
}

func (w *sqlTableWriter) statementPrefixSuffix() (string, string) {
	family := ""
	if w.dialect != nil {
		family = driver.BaseSQLFamily(w.dialect.Engine())
	}
	quoteIdent := func(name string) string {
		if w.dialect != nil {
			return w.dialect.QuoteIdent(name)
		}
		return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
	}
	switch w.sqlWriteMode {
	case "replace":
		switch family {
		case "sqlite":
			return "INSERT OR REPLACE INTO", ""
		case "postgresql":
			if len(w.primaryKeys) > 0 {
				pkSet := make(map[string]bool, len(w.primaryKeys))
				qPK := make([]string, len(w.primaryKeys))
				for i, pk := range w.primaryKeys {
					pkSet[strings.ToLower(pk)] = true
					qPK[i] = quoteIdent(pk)
				}
				var updates []string
				for _, c := range w.colNames {
					if !pkSet[strings.ToLower(c)] {
						q := quoteIdent(c)
						updates = append(updates, fmt.Sprintf("%s = EXCLUDED.%s", q, q))
					}
				}
				if len(updates) > 0 {
					return "INSERT INTO", fmt.Sprintf(" ON CONFLICT (%s) DO UPDATE SET %s", strings.Join(qPK, ", "), strings.Join(updates, ", "))
				}
				return "INSERT INTO", fmt.Sprintf(" ON CONFLICT (%s) DO NOTHING", strings.Join(qPK, ", "))
			}
			return "INSERT INTO", " ON CONFLICT DO NOTHING"
		default:
			return "REPLACE INTO", ""
		}
	case "insert_ignore":
		switch family {
		case "sqlite":
			return "INSERT OR IGNORE INTO", ""
		case "postgresql":
			return "INSERT INTO", " ON CONFLICT DO NOTHING"
		default:
			return "INSERT IGNORE INTO", ""
		}
	default:
		return "INSERT INTO", ""
	}
}

func (w *sqlTableWriter) flushBatch() error {
	if len(w.batch) == 0 {
		return nil
	}
	prefix, suffix := w.statementPrefixSuffix()
	var err error
	if !w.extendedInsert || len(w.batch) == 1 {
		_, err = fmt.Fprintf(w.bw, "%s %s (%s) VALUES %s%s;\n", prefix, w.targetTableSQL, w.quotedCols, w.batch[0], suffix)
	} else {
		_, err = fmt.Fprintf(w.bw, "%s %s (%s) VALUES\n  %s%s;\n", prefix, w.targetTableSQL, w.quotedCols, strings.Join(w.batch, ",\n  "), suffix)
	}
	w.batch = w.batch[:0]
	return err
}

func (w *sqlTableWriter) Finish() error {
	if err := w.flushBatch(); err != nil {
		return err
	}
	return w.bw.Flush()
}
func (w *sqlTableWriter) Close() error { return nil }
