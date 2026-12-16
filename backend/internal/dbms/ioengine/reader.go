package ioengine

import (
	"bufio"
	"encoding/csv"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"html"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/xuri/excelize/v2"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

// TableReader streams tabular records from CSV/TSV/TXT/XLSX/JSON/NDJSON/XML/HTML/SQL.
type TableReader interface {
	Columns() []string
	Next() ([]any, error)
	Close() error
}

// ReaderOptions configures opening a local data file for streaming import or inspection.
type ReaderOptions struct {
	Format      string
	Encoding    string
	Delimiter   string
	QuoteChar   string
	Sheet       string
	HasHeader   *bool
	StartRow    int
	FixedWidths []int
}

// OpenLocalFileRoot opens a regular local file safely using os.OpenRoot.
func OpenLocalFileRoot(filePath string) (*os.File, *os.Root, string, error) {
	clean := filepath.Clean(strings.TrimSpace(filePath))
	if clean == "" || !filepath.IsAbs(clean) {
		return nil, nil, "", rpc.Error("BAD_PARAMS", "本地文件路径必须为有效绝对路径")
	}
	dir, leaf := filepath.Split(clean)
	if dir == "" || leaf == "" || leaf == "." || leaf == ".." {
		return nil, nil, "", rpc.Error("BAD_PARAMS", "本地文件路径无效")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, nil, "", rpc.Error("BAD_PARAMS", "无法打开本地文件所在目录")
	}
	info, err := root.Lstat(leaf)
	if err != nil || !info.Mode().IsRegular() {
		_ = root.Close()
		return nil, nil, "", rpc.Error("BAD_PARAMS", "所选文件不存在或不是常规文件")
	}
	f, err := root.Open(leaf)
	if err != nil {
		_ = root.Close()
		return nil, nil, "", rpc.Error("BAD_PARAMS", "无法读取选定的本地文件")
	}
	return f, root, leaf, nil
}

// DetectFormatFromPath infers DbDataFileFormat from a file extension.
func DetectFormatFromPath(filePath string) string {
	switch strings.ToLower(filepath.Ext(strings.TrimSpace(filePath))) {
	case ".csv":
		return "csv"
	case ".tsv":
		return "tsv"
	case ".txt":
		return "txt"
	case ".fwf":
		return "fixed_width"
	case ".xlsx", ".xlsm":
		return "xlsx"
	case ".json":
		return "json"
	case ".ndjson", ".jsonl":
		return "ndjson"
	case ".xml":
		return "xml"
	case ".html", ".htm":
		return "html"
	case ".sql":
		return "sql"
	case ".md", ".markdown":
		return "markdown"
	case ".yaml", ".yml":
		return "yaml"
	case ".bson":
		return "bson"
	case ".resp":
		return "resp"
	default:
		return "csv"
	}
}

type closeBundle struct {
	closers []io.Closer
}

func (cb *closeBundle) closeAll() error {
	var firstErr error
	for i := len(cb.closers) - 1; i >= 0; i-- {
		if cb.closers[i] != nil {
			if err := cb.closers[i].Close(); err != nil && firstErr == nil {
				firstErr = err
			}
		}
	}
	return firstErr
}

// OpenTableReader opens a streaming TableReader for any supported Phase 2 file format.
// Returns (reader, resolvedFormat, detectedEncoding, sheets, selectedSheet, err).
func OpenTableReader(filePath string, opts ReaderOptions) (TableReader, string, string, []string, string, error) {
	format := strings.ToLower(strings.TrimSpace(opts.Format))
	if format == "" {
		format = DetectFormatFromPath(filePath)
	}
	hasHeader := true
	if opts.HasHeader != nil {
		hasHeader = *opts.HasHeader
	}

	f, root, _, err := OpenLocalFileRoot(filePath)
	if err != nil {
		return nil, "", "", nil, "", err
	}
	bundle := &closeBundle{closers: []io.Closer{root, f}}
	closeOnErr := func() { _ = bundle.closeAll() }

	switch format {
	case "xlsx":
		xf, err := excelize.OpenReader(f)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", rpc.Error("DB_IMPORT_FAILED", "无法解析 Excel (.xlsx) 文件："+err.Error())
		}
		bundle.closers = append(bundle.closers, xf)
		sheets := xf.GetSheetList()
		if len(sheets) == 0 {
			closeOnErr()
			return nil, "", "", nil, "", rpc.Error("DB_IMPORT_FAILED", "Excel 文件不包含任何工作表")
		}
		selected := strings.TrimSpace(opts.Sheet)
		if selected == "" || !slices.Contains(sheets, selected) {
			selected = sheets[0]
		}
		rowsIter, err := xf.Rows(selected)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", rpc.Error("DB_IMPORT_FAILED", "无法流式读取 Excel 工作表："+err.Error())
		}
		bundle.closers = append(bundle.closers, rowsIter)
		r, err := newXLSXTableReader(rowsIter, hasHeader, opts.StartRow, bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "xlsx", "utf-8", sheets, selected, nil

	case "csv", "tsv", "txt":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		br := bufio.NewReaderSize(decR, StreamBufSize)
		delim := resolveDelimiter(format, opts.Delimiter, br)
		r, err := newCSVTableReader(br, delim, hasHeader, opts.StartRow, bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, format, enc, nil, "", nil

	case "json":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r, err := newJSONTableReader(bufio.NewReaderSize(decR, StreamBufSize), bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "json", enc, nil, "", nil

	case "ndjson":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r, err := newNDJSONTableReader(bufio.NewReaderSize(decR, StreamBufSize), bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "ndjson", enc, nil, "", nil

	case "xml":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r, err := newXMLTableReader(bufio.NewReaderSize(decR, StreamBufSize), bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "xml", enc, nil, "", nil

	case "html":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r, err := newHTMLTableReader(bufio.NewReaderSize(decR, StreamBufSize), hasHeader, bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "html", enc, nil, "", nil

	case "fixed_width":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r, err := newFixedWidthTableReader(decR, opts.FixedWidths, hasHeader, opts.StartRow, bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "fixed_width", enc, nil, "", nil

	case "markdown":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r, err := newMarkdownTableReader(bufio.NewReaderSize(decR, StreamBufSize), hasHeader, bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "markdown", enc, nil, "", nil

	case "yaml":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r, err := newYAMLTableReader(bufio.NewReaderSize(decR, StreamBufSize), bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "yaml", enc, nil, "", nil

	case "bson":
		r, err := newBSONTableReader(f, bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "bson", "binary", nil, "", nil

	case "resp":
		r, err := newRESPTableReader(f, bundle)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		return r, "resp", "utf-8", nil, "", nil

	case "sql":
		decR, enc, err := DetectAndDecodeReader(f, opts.Encoding)
		if err != nil {
			closeOnErr()
			return nil, "", "", nil, "", err
		}
		r := newSQLInspectReader(bufio.NewReaderSize(decR, StreamBufSize), bundle)
		return r, "sql", enc, nil, "", nil

	default:
		closeOnErr()
		return nil, "", "", nil, "", rpc.Error("BAD_PARAMS", "不支持的数据文件格式："+format)
	}
}

func resolveDelimiter(format, explicit string, br *bufio.Reader) rune {
	switch explicit {
	case `\t`, "tab", "TAB", "\t":
		return '\t'
	case "":
		if format == "tsv" {
			return '\t'
		}
		if format == "txt" {
			if peek, err := br.Peek(2048); err == nil || len(peek) > 0 {
				line := string(peek)
				if idx := strings.IndexByte(line, '\n'); idx >= 0 {
					line = line[:idx]
				}
				best := '\t'
				bestCnt := strings.Count(line, "\t")
				for _, cand := range []rune{',', ';', '|'} {
					if cnt := strings.Count(line, string(cand)); cnt > bestCnt {
						bestCnt = cnt
						best = cand
					}
				}
				if bestCnt > 0 {
					return best
				}
			}
			return '\t'
		}
		return ','
	default:
		runes := []rune(explicit)
		if len(runes) > 0 {
			return runes[0]
		}
		return ','
	}
}

// --- CSV / TSV / TXT Reader ---

type csvTableReader struct {
	cr       *csv.Reader
	cols     []string
	buffered []string
	hasBuf   bool
	bundle   *closeBundle
}

func newCSVTableReader(r io.Reader, delim rune, hasHeader bool, startRow int, bundle *closeBundle) (*csvTableReader, error) {
	cr := csv.NewReader(r)
	cr.Comma = delim
	cr.FieldsPerRecord = -1
	cr.LazyQuotes = true
	cr.ReuseRecord = false

	// Skip rows before startRow (1-based)
	for skip := 1; skip < startRow; skip++ {
		if _, err := cr.Read(); err != nil {
			if errors.Is(err, io.EOF) {
				return &csvTableReader{cr: cr, cols: []string{}, bundle: bundle}, nil
			}
			return nil, rpc.Error("DB_IMPORT_FAILED", "解析分隔文本文件失败："+err.Error())
		}
	}

	first, err := cr.Read()
	if errors.Is(err, io.EOF) {
		return &csvTableReader{cr: cr, cols: []string{}, bundle: bundle}, nil
	}
	if err != nil {
		return nil, rpc.Error("DB_IMPORT_FAILED", "解析分隔文本表头失败："+err.Error())
	}

	if hasHeader {
		cols := normalizeHeaderNames(first)
		return &csvTableReader{cr: cr, cols: cols, bundle: bundle}, nil
	}
	cols := make([]string, len(first))
	for i := range first {
		cols[i] = fmt.Sprintf("col_%d", i+1)
	}
	return &csvTableReader{cr: cr, cols: cols, buffered: first, hasBuf: true, bundle: bundle}, nil
}

func (r *csvTableReader) Columns() []string { return r.cols }
func (r *csvTableReader) Next() ([]any, error) {
	var rec []string
	if r.hasBuf {
		rec = r.buffered
		r.buffered = nil
		r.hasBuf = false
	} else {
		var err error
		rec, err = r.cr.Read()
		if err != nil {
			return nil, err
		}
	}
	return padStringSliceToAny(rec, len(r.cols)), nil
}
func (r *csvTableReader) Close() error { return r.bundle.closeAll() }

// --- XLSX Streaming Reader ---

type xlsxTableReader struct {
	rows     *excelize.Rows
	cols     []string
	buffered []string
	hasBuf   bool
	bundle   *closeBundle
}

func newXLSXTableReader(rows *excelize.Rows, hasHeader bool, startRow int, bundle *closeBundle) (*xlsxTableReader, error) {
	for skip := 1; skip < startRow; skip++ {
		if !rows.Next() {
			return &xlsxTableReader{rows: rows, cols: []string{}, bundle: bundle}, nil
		}
	}
	if !rows.Next() {
		return &xlsxTableReader{rows: rows, cols: []string{}, bundle: bundle}, nil
	}
	first, err := rows.Columns()
	if err != nil {
		return nil, rpc.Error("DB_IMPORT_FAILED", "读取 Excel 首行失败："+err.Error())
	}
	if hasHeader {
		return &xlsxTableReader{rows: rows, cols: normalizeHeaderNames(first), bundle: bundle}, nil
	}
	cols := make([]string, len(first))
	for i := range first {
		cols[i] = fmt.Sprintf("col_%d", i+1)
	}
	return &xlsxTableReader{rows: rows, cols: cols, buffered: first, hasBuf: true, bundle: bundle}, nil
}

func (r *xlsxTableReader) Columns() []string { return r.cols }
func (r *xlsxTableReader) Next() ([]any, error) {
	var rec []string
	if r.hasBuf {
		rec = r.buffered
		r.buffered = nil
		r.hasBuf = false
	} else {
		if !r.rows.Next() {
			if err := r.rows.Error(); err != nil {
				return nil, err
			}
			return nil, io.EOF
		}
		var err error
		rec, err = r.rows.Columns()
		if err != nil {
			return nil, err
		}
	}
	return padStringSliceToAny(rec, len(r.cols)), nil
}
func (r *xlsxTableReader) Close() error { return r.bundle.closeAll() }

// --- JSON Streaming Reader (array of objects or single object or {"rows":[...]}) ---

type jsonTableReader struct {
	dec      *json.Decoder
	inArray  bool
	done     bool
	cols     []string
	colIndex map[string]int
	pending  []map[string]any
	bundle   *closeBundle
}

func newJSONTableReader(r io.Reader, bundle *closeBundle) (*jsonTableReader, error) {
	dec := json.NewDecoder(r)
	dec.UseNumber()

	tok, err := dec.Token()
	if errors.Is(err, io.EOF) {
		return &jsonTableReader{dec: dec, done: true, cols: []string{}, colIndex: map[string]int{}, bundle: bundle}, nil
	}
	if err != nil {
		return nil, rpc.Error("DB_IMPORT_FAILED", "JSON 文件语法无效："+err.Error())
	}

	jr := &jsonTableReader{
		dec:      dec,
		colIndex: map[string]int{},
		bundle:   bundle,
	}

	delim, isDelim := tok.(json.Delim)
	if !isDelim {
		return nil, rpc.Error("DB_IMPORT_FAILED", "JSON 导入文件必须为对象数组或对象")
	}

	if delim == '[' {
		jr.inArray = true
		// Peek up to 20 objects to build a stable union column list while keeping memory tiny
		for len(jr.pending) < 20 && dec.More() {
			obj, oErr := decodeOrderedJSONObject(dec)
			if oErr != nil {
				return nil, rpc.Error("DB_IMPORT_FAILED", "JSON 数组元素必须为对象："+oErr.Error())
			}
			jr.registerObjKeys(obj)
			jr.pending = append(jr.pending, obj.values)
		}
		return jr, nil
	}

	if delim == '{' {
		// Decode top-level object; if it contains a "rows" or "data" array of objects, unwrap it.
		top := map[string]any{}
		var topKeys []string
		for dec.More() {
			kTok, kErr := dec.Token()
			if kErr != nil {
				return nil, rpc.Error("DB_IMPORT_FAILED", "JSON 对象解析失败")
			}
			key, _ := kTok.(string)
			var val any
			if vErr := dec.Decode(&val); vErr != nil {
				return nil, rpc.Error("DB_IMPORT_FAILED", "JSON 字段值解析失败")
			}
			topKeys = append(topKeys, key)
			top[key] = val
		}
		_, _ = dec.Token() // consume '}'
		jr.done = true

		for _, wrapperKey := range []string{"rows", "data", "items", "records"} {
			if rawArr, ok := top[wrapperKey].([]any); ok {
				for _, elem := range rawArr {
					if m, ok := elem.(map[string]any); ok {
						for k := range m {
							if _, exists := jr.colIndex[k]; !exists {
								jr.colIndex[k] = len(jr.cols)
								jr.cols = append(jr.cols, k)
							}
						}
						jr.pending = append(jr.pending, m)
					}
				}
				slices.Sort(jr.cols)
				for i, c := range jr.cols {
					jr.colIndex[c] = i
				}
				return jr, nil
			}
		}

		// Single object row
		for _, k := range topKeys {
			jr.colIndex[k] = len(jr.cols)
			jr.cols = append(jr.cols, k)
		}
		jr.pending = append(jr.pending, top)
		return jr, nil
	}

	return nil, rpc.Error("DB_IMPORT_FAILED", "JSON 导入文件格式无效")
}

type orderedJSONObj struct {
	keys   []string
	values map[string]any
}

func decodeOrderedJSONObject(dec *json.Decoder) (orderedJSONObj, error) {
	tok, err := dec.Token()
	if err != nil {
		return orderedJSONObj{}, err
	}
	if d, ok := tok.(json.Delim); !ok || d != '{' {
		return orderedJSONObj{}, errors.New("expected JSON object")
	}
	res := orderedJSONObj{values: map[string]any{}}
	for dec.More() {
		kTok, err := dec.Token()
		if err != nil {
			return orderedJSONObj{}, err
		}
		key, ok := kTok.(string)
		if !ok {
			return orderedJSONObj{}, errors.New("expected string key")
		}
		var val any
		if err := dec.Decode(&val); err != nil {
			return orderedJSONObj{}, err
		}
		res.keys = append(res.keys, key)
		res.values[key] = normalizeJSONScalar(val)
	}
	_, err = dec.Token() // consume '}'
	return res, err
}

func (r *jsonTableReader) registerObjKeys(obj orderedJSONObj) {
	for _, k := range obj.keys {
		if _, ok := r.colIndex[k]; !ok {
			r.colIndex[k] = len(r.cols)
			r.cols = append(r.cols, k)
		}
	}
}

func (r *jsonTableReader) Columns() []string { return r.cols }
func (r *jsonTableReader) Next() ([]any, error) {
	var m map[string]any
	if len(r.pending) > 0 {
		m = r.pending[0]
		r.pending = r.pending[1:]
	} else if r.inArray && !r.done {
		if !r.dec.More() {
			r.done = true
			return nil, io.EOF
		}
		obj, err := decodeOrderedJSONObject(r.dec)
		if err != nil {
			return nil, err
		}
		m = obj.values
	} else {
		return nil, io.EOF
	}
	row := make([]any, len(r.cols))
	for i, c := range r.cols {
		row[i] = normalizeJSONScalar(m[c])
	}
	return row, nil
}
func (r *jsonTableReader) Close() error { return r.bundle.closeAll() }

// --- NDJSON Streaming Reader ---

type ndjsonTableReader struct {
	br       *bufio.Reader
	cols     []string
	colIndex map[string]int
	pending  []map[string]any
	eof      bool
	bundle   *closeBundle
}

func newNDJSONTableReader(br *bufio.Reader, bundle *closeBundle) (*ndjsonTableReader, error) {
	nr := &ndjsonTableReader{
		br:       br,
		colIndex: map[string]int{},
		bundle:   bundle,
	}
	for len(nr.pending) < 20 {
		obj, err := nr.readNextObj()
		if errors.Is(err, io.EOF) {
			nr.eof = true
			break
		}
		if err != nil {
			return nil, rpc.Error("DB_IMPORT_FAILED", "NDJSON 行解析失败："+err.Error())
		}
		for _, k := range obj.keys {
			if _, ok := nr.colIndex[k]; !ok {
				nr.colIndex[k] = len(nr.cols)
				nr.cols = append(nr.cols, k)
			}
		}
		nr.pending = append(nr.pending, obj.values)
	}
	return nr, nil
}

func (r *ndjsonTableReader) readNextObj() (orderedJSONObj, error) {
	for {
		line, err := r.br.ReadString('\n')
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			dec := json.NewDecoder(strings.NewReader(trimmed))
			dec.UseNumber()
			return decodeOrderedJSONObject(dec)
		}
		if err != nil {
			return orderedJSONObj{}, err
		}
	}
}

func (r *ndjsonTableReader) Columns() []string { return r.cols }
func (r *ndjsonTableReader) Next() ([]any, error) {
	var m map[string]any
	if len(r.pending) > 0 {
		m = r.pending[0]
		r.pending = r.pending[1:]
	} else if !r.eof {
		obj, err := r.readNextObj()
		if err != nil {
			if errors.Is(err, io.EOF) {
				r.eof = true
			}
			return nil, err
		}
		m = obj.values
	} else {
		return nil, io.EOF
	}
	row := make([]any, len(r.cols))
	for i, c := range r.cols {
		row[i] = normalizeJSONScalar(m[c])
	}
	return row, nil
}
func (r *ndjsonTableReader) Close() error { return r.bundle.closeAll() }

// --- XML Streaming Reader ---

type xmlTableReader struct {
	dec      *xml.Decoder
	rowTag   string
	cols     []string
	colIndex map[string]int
	pending  []map[string]any
	eof      bool
	bundle   *closeBundle
}

func newXMLTableReader(r io.Reader, bundle *closeBundle) (*xmlTableReader, error) {
	dec := xml.NewDecoder(r)
	xr := &xmlTableReader{
		dec:      dec,
		colIndex: map[string]int{},
		bundle:   bundle,
	}
	// Advance past root StartElement
	for {
		tok, err := dec.Token()
		if errors.Is(err, io.EOF) {
			xr.eof = true
			return xr, nil
		}
		if err != nil {
			return nil, rpc.Error("DB_IMPORT_FAILED", "XML 文件解析失败："+err.Error())
		}
		if _, ok := tok.(xml.StartElement); ok {
			break
		}
	}
	// Peek up to 20 row elements to build columns
	for len(xr.pending) < 20 {
		keys, vals, err := xr.readNextRowElement()
		if errors.Is(err, io.EOF) {
			xr.eof = true
			break
		}
		if err != nil {
			return nil, rpc.Error("DB_IMPORT_FAILED", "XML 行节点解析失败："+err.Error())
		}
		for _, k := range keys {
			if _, ok := xr.colIndex[k]; !ok {
				xr.colIndex[k] = len(xr.cols)
				xr.cols = append(xr.cols, k)
			}
		}
		xr.pending = append(xr.pending, vals)
	}
	return xr, nil
}

func (r *xmlTableReader) readNextRowElement() ([]string, map[string]any, error) {
	for {
		tok, err := r.dec.Token()
		if err != nil {
			return nil, nil, err
		}
		switch t := tok.(type) {
		case xml.EndElement:
			// Root element ended
			return nil, nil, io.EOF
		case xml.StartElement:
			if r.rowTag == "" {
				r.rowTag = t.Name.Local
			}
			var keys []string
			vals := map[string]any{}
			for _, attr := range t.Attr {
				keys = append(keys, attr.Name.Local)
				vals[attr.Name.Local] = attr.Value
			}
			// Read child elements of this row
			for {
				inner, err := r.dec.Token()
				if err != nil {
					return keys, vals, err
				}
				switch it := inner.(type) {
				case xml.EndElement:
					if it.Name.Local == t.Name.Local {
						return keys, vals, nil
					}
				case xml.StartElement:
					var textBuf strings.Builder
					depth := 1
					for depth > 0 {
						sub, err := r.dec.Token()
						if err != nil {
							return keys, vals, err
						}
						switch st := sub.(type) {
						case xml.StartElement:
							depth++
						case xml.EndElement:
							depth--
						case xml.CharData:
							textBuf.Write(st)
						}
					}
					colName := it.Name.Local
					if _, exists := vals[colName]; !exists {
						keys = append(keys, colName)
					}
					vals[colName] = strings.TrimSpace(textBuf.String())
				}
			}
		}
	}
}

func (r *xmlTableReader) Columns() []string { return r.cols }
func (r *xmlTableReader) Next() ([]any, error) {
	var m map[string]any
	if len(r.pending) > 0 {
		m = r.pending[0]
		r.pending = r.pending[1:]
	} else if !r.eof {
		_, vals, err := r.readNextRowElement()
		if err != nil {
			if errors.Is(err, io.EOF) {
				r.eof = true
			}
			return nil, err
		}
		m = vals
	} else {
		return nil, io.EOF
	}
	row := make([]any, len(r.cols))
	for i, c := range r.cols {
		row[i] = m[c]
	}
	return row, nil
}
func (r *xmlTableReader) Close() error { return r.bundle.closeAll() }

// --- HTML Table Reader ---

var (
	reHTMLRow  = regexp.MustCompile(`(?is)<tr\b[^>]*>(.*?)</tr>`)
	reHTMLCell = regexp.MustCompile(`(?is)<t([hd])\b[^>]*>(.*?)</t[hd]>`)
	reHTMLTags = regexp.MustCompile(`(?s)<[^>]+>`)
)

type htmlTableReader struct {
	cols   []string
	rows   [][]string
	pos    int
	bundle *closeBundle
}

func newHTMLTableReader(r io.Reader, hasHeader bool, bundle *closeBundle) (*htmlTableReader, error) {
	// Stream row-by-row chunks bounded safely (read up to 32 MiB for HTML tables; stream by </tr>)
	br := bufio.NewReaderSize(r, StreamBufSize)
	var cols []string
	var rows [][]string
	var buf strings.Builder
	firstRow := true

	processChunk := func(chunk string) {
		matches := reHTMLRow.FindAllStringSubmatch(chunk, -1)
		for _, m := range matches {
			cellMatches := reHTMLCell.FindAllStringSubmatch(m[1], -1)
			if len(cellMatches) == 0 {
				continue
			}
			cells := make([]string, len(cellMatches))
			allTH := true
			for i, cm := range cellMatches {
				if strings.ToLower(cm[1]) != "h" {
					allTH = false
				}
				plain := reHTMLTags.ReplaceAllString(cm[2], "")
				cells[i] = strings.TrimSpace(html.UnescapeString(plain))
			}
			if firstRow {
				firstRow = false
				if hasHeader || allTH {
					cols = normalizeHeaderNames(cells)
					continue
				}
				cols = make([]string, len(cells))
				for i := range cells {
					cols[i] = fmt.Sprintf("col_%d", i+1)
				}
			}
			rows = append(rows, cells)
		}
	}

	tmp := make([]byte, StreamBufSize)
	for {
		n, err := br.Read(tmp)
		if n > 0 {
			buf.Write(tmp[:n])
			s := buf.String()
			lastEnd := strings.LastIndex(strings.ToLower(s), "</tr>")
			if lastEnd >= 0 {
				cut := lastEnd + 5
				processChunk(s[:cut])
				buf.Reset()
				buf.WriteString(s[cut:])
			}
		}
		if errors.Is(err, io.EOF) {
			if buf.Len() > 0 {
				processChunk(buf.String())
			}
			break
		}
		if err != nil {
			return nil, rpc.Error("DB_IMPORT_FAILED", "读取 HTML 文件失败："+err.Error())
		}
	}

	return &htmlTableReader{cols: cols, rows: rows, bundle: bundle}, nil
}

func (r *htmlTableReader) Columns() []string { return r.cols }
func (r *htmlTableReader) Next() ([]any, error) {
	if r.pos >= len(r.rows) {
		return nil, io.EOF
	}
	rec := r.rows[r.pos]
	r.pos++
	return padStringSliceToAny(rec, len(r.cols)), nil
}
func (r *htmlTableReader) Close() error { return r.bundle.closeAll() }

// --- SQL Statement Preview Reader (for inspectFile on .sql) ---

type sqlInspectReader struct {
	scanner *sqlutil.StreamScanner
	idx     int
	bundle  *closeBundle
}

func newSQLInspectReader(r io.Reader, bundle *closeBundle) *sqlInspectReader {
	return &sqlInspectReader{
		scanner: sqlutil.NewStreamScanner(r, ""),
		bundle:  bundle,
	}
}

func (r *sqlInspectReader) Columns() []string {
	return []string{"statement_index", "line", "sql"}
}
func (r *sqlInspectReader) Next() ([]any, error) {
	stmt, err := r.scanner.Next()
	if err != nil {
		return nil, err
	}
	r.idx++
	text := stmt.Text
	if len(text) > 512 {
		text = text[:512] + "..."
	}
	return []any{r.idx, stmt.StartLine, text}, nil
}
func (r *sqlInspectReader) Close() error { return r.bundle.closeAll() }

// --- Shared helpers ---

func normalizeHeaderNames(raw []string) []string {
	out := make([]string, len(raw))
	seen := map[string]int{}
	for i, s := range raw {
		name := strings.TrimSpace(s)
		if name == "" {
			name = fmt.Sprintf("col_%d", i+1)
		}
		if cnt := seen[name]; cnt > 0 {
			seen[name] = cnt + 1
			name = fmt.Sprintf("%s_%d", name, cnt+1)
		} else {
			seen[name] = 1
		}
		out[i] = name
	}
	return out
}

func padStringSliceToAny(rec []string, width int) []any {
	if width < len(rec) {
		width = len(rec)
	}
	row := make([]any, width)
	for i := 0; i < len(rec); i++ {
		row[i] = rec[i]
	}
	return row
}

func normalizeJSONScalar(v any) any {
	switch val := v.(type) {
	case nil, bool, string:
		return val
	case json.Number:
		if i, err := val.Int64(); err == nil {
			return i
		}
		if f, err := val.Float64(); err == nil {
			return f
		}
		return val.String()
	case float64, int64, int:
		return val
	default:
		b, err := json.Marshal(val)
		if err == nil {
			return string(b)
		}
		return fmt.Sprint(val)
	}
}
