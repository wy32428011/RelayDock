package ioengine

import (
	"bufio"
	"encoding/csv"
	"encoding/json"
	"encoding/xml"
	"fmt"
	"html"
	"io"
	"strings"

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
}

// NewTableWriter constructs a streaming TableWriter for CSV/TSV/TXT/XLSX/JSON/NDJSON/XML/HTML/SQL.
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

// --- XLSX StreamWriter ---

type xlsxTableWriter struct {
	out           io.Writer
	file          *excelize.File
	sw            *excelize.StreamWriter
	sheetName     string
	includeHeader bool
	nullRepr      string
	rowNum        int
	finished      bool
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
	if len([]rune(s)) > 31 {
		s = string([]rune(s)[:31])
	}
	return s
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
		if v == nil {
			vals[i] = w.nullRepr
		} else if lob, ok := v.(driver.LobRef); ok {
			vals[i] = lob.Preview
		} else {
			vals[i] = v
		}
	}
	cell, err := excelize.CoordinatesToCellName(1, w.rowNum)
	if err != nil {
		return err
	}
	return w.sw.SetRow(cell, vals)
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
	qCols := make([]string, len(cols))
	for i, c := range cols {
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

func (w *sqlTableWriter) flushBatch() error {
	if len(w.batch) == 0 {
		return nil
	}
	var err error
	if !w.extendedInsert || len(w.batch) == 1 {
		_, err = fmt.Fprintf(w.bw, "INSERT INTO %s (%s) VALUES %s;\n", w.targetTableSQL, w.quotedCols, w.batch[0])
	} else {
		_, err = fmt.Fprintf(w.bw, "INSERT INTO %s (%s) VALUES\n  %s;\n", w.targetTableSQL, w.quotedCols, strings.Join(w.batch, ",\n  "))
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
