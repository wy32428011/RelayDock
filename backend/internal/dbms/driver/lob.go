package driver

import (
	"bytes"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"
)

// NormalizeCell converts a raw driver value into a JSON-safe DbCellValue.
// Oversized strings (> 16 KiB) and binary values (> 8 KiB, or binary columns) are
// stored in the session CellStore via reg and returned as LobRef summaries.
func NormalizeCell(raw any, col QueryColumn, reg CellRegistrar) any {
	if raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case bool:
		return v
	case int:
		return int64(v)
	case int8:
		return int64(v)
	case int16:
		return int64(v)
	case int32:
		return int64(v)
	case int64:
		// JavaScript Number loses precision beyond +/- (2^53 - 1); preserve exact value as string.
		if v > 9007199254740991 || v < -9007199254740991 {
			return fmt.Sprintf("%d", v)
		}
		return v
	case uint:
		if uint64(v) > 9007199254740991 {
			return fmt.Sprintf("%d", v)
		}
		return int64(v)
	case uint8:
		return int64(v)
	case uint16:
		return int64(v)
	case uint32:
		return int64(v)
	case uint64:
		if v > 9007199254740991 {
			return fmt.Sprintf("%d", v)
		}
		return int64(v)
	case float32:
		f := float64(v)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return fmt.Sprintf("%v", f)
		}
		return f
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return fmt.Sprintf("%v", v)
		}
		return v
	case time.Time:
		if v.Nanosecond() == 0 {
			return v.Format(time.RFC3339)
		}
		return v.Format(time.RFC3339Nano)
	case sql.RawBytes:
		cp := make([]byte, len(v))
		copy(cp, v)
		return normalizeBytes(cp, col, reg)
	case []byte:
		cp := make([]byte, len(v))
		copy(cp, v)
		return normalizeBytes(cp, col, reg)
	case string:
		return normalizeString(v, reg)
	default:
		// Handle JSON/array/struct values from pgx or custom types cleanly.
		if b, err := json.Marshal(v); err == nil {
			return normalizeString(string(b), reg)
		}
		return normalizeString(fmt.Sprint(v), reg)
	}
}

func normalizeString(s string, reg CellRegistrar) any {
	if len(s) <= InlineTextLimit {
		if !utf8.ValidString(s) {
			return normalizeBytes([]byte(s), QueryColumn{Binary: true}, reg)
		}
		return s
	}
	data := []byte(s)
	cellID := ""
	if reg != nil {
		cellID = reg(data, false, "text/plain; charset=utf-8")
	}
	preview := truncateUTF8String(s, 512)
	return LobRef{
		IsLob:           true,
		CellID:          cellID,
		Binary:          false,
		TotalBytes:      int64(len(data)),
		Preview:         preview,
		PreviewEncoding: "utf8",
		Truncated:       true,
		MimeHint:        "text/plain",
	}
}

func normalizeBytes(b []byte, col QueryColumn, reg CellRegistrar) any {
	isBinary := col.Binary || col.CanonicalType == "binary" || !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0
	if !isBinary {
		return normalizeString(string(b), reg)
	}
	if len(b) == 0 {
		return ""
	}
	mime := sniffMIME(b)
	if len(b) > InlineBinaryLimit || col.Binary || col.CanonicalType == "binary" {
		cellID := ""
		if reg != nil {
			cellID = reg(b, true, mime)
		}
		previewBytes := b
		truncated := false
		if len(previewBytes) > 256 {
			previewBytes = previewBytes[:256]
			truncated = true
		}
		return LobRef{
			IsLob:           true,
			CellID:          cellID,
			Binary:          true,
			TotalBytes:      int64(len(b)),
			Preview:         hex.EncodeToString(previewBytes),
			PreviewEncoding: "hex",
			Truncated:       truncated || len(b) > InlineBinaryLimit,
			MimeHint:        mime,
		}
	}
	return "0x" + hex.EncodeToString(b)
}

func sniffMIME(b []byte) string {
	if len(b) == 0 {
		return "application/octet-stream"
	}
	// Check common magic headers cleanly before http.DetectContentType
	switch {
	case bytes.HasPrefix(b, []byte{0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A}):
		return "image/png"
	case bytes.HasPrefix(b, []byte{0xFF, 0xD8, 0xFF}):
		return "image/jpeg"
	case bytes.HasPrefix(b, []byte("GIF87a")), bytes.HasPrefix(b, []byte("GIF89a")):
		return "image/gif"
	case bytes.HasPrefix(b, []byte("%PDF-")):
		return "application/pdf"
	case bytes.HasPrefix(b, []byte{0x1F, 0x8B}):
		return "application/gzip"
	case bytes.HasPrefix(b, []byte("PK\x03\x04")):
		return "application/zip"
	}
	m := http.DetectContentType(b)
	if idx := strings.IndexByte(m, ';'); idx >= 0 {
		m = strings.TrimSpace(m[:idx])
	}
	return m
}

func truncateUTF8String(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.RuneStart(s[end]) {
		end--
	}
	return s[:end]
}

// EstimateRowJSONBytes returns a fast upper-bound estimate of JSON serialized bytes for a row.
func EstimateRowJSONBytes(row []any) int {
	total := 4
	for _, cell := range row {
		switch v := cell.(type) {
		case nil:
			total += 5
		case bool:
			total += 6
		case int64, float64, int:
			total += 24
		case string:
			total += len(v) + 8
		case LobRef:
			total += len(v.Preview) + len(v.CellID) + len(v.MimeHint) + 160
		default:
			total += 64
		}
	}
	return total
}

// ScanRowRaw scans the current row from *sql.Rows without truncating large text or binary BLOBs.
// Strings of arbitrary length and raw []byte binary payloads are preserved losslessly (with []byte
// copied away from driver-reused buffers) so exports, transfers, data sync, and SQL dumps never
// degrade values into 512B/256B LobRef previews.
func ScanRowRaw(rows *sql.Rows, colTypes []*sql.ColumnType) ([]any, error) {
	if rows == nil {
		return nil, fmt.Errorf("sql.Rows is nil")
	}
	var count int
	if len(colTypes) > 0 {
		count = len(colTypes)
	} else {
		names, err := rows.Columns()
		if err != nil {
			return nil, err
		}
		count = len(names)
		if ct, err := rows.ColumnTypes(); err == nil {
			colTypes = ct
		}
	}
	vals := make([]any, count)
	ptrs := make([]any, count)
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	if err := rows.Scan(ptrs...); err != nil {
		return nil, err
	}
	out := make([]any, count)
	for i, raw := range vals {
		var dbType string
		if i < len(colTypes) && colTypes[i] != nil {
			dbType = colTypes[i].DatabaseTypeName()
		}
		out[i] = normalizeRawCell(raw, MapCanonicalTypeCommon(dbType) == "binary")
	}
	return out, nil
}

// normalizeRawCell converts a raw driver value into a lossless Go value (preserving full
// strings and full copied []byte payloads without ever creating truncated LobRef previews).
func normalizeRawCell(raw any, binaryCol bool) any {
	if raw == nil {
		return nil
	}
	switch v := raw.(type) {
	case bool:
		return v
	case int:
		return int64(v)
	case int8:
		return int64(v)
	case int16:
		return int64(v)
	case int32:
		return int64(v)
	case int64:
		return v
	case uint:
		return uint64(v)
	case uint8:
		return uint64(v)
	case uint16:
		return uint64(v)
	case uint32:
		return uint64(v)
	case uint64:
		return v
	case float32:
		f := float64(v)
		if math.IsNaN(f) || math.IsInf(f, 0) {
			return fmt.Sprintf("%v", f)
		}
		return f
	case float64:
		if math.IsNaN(v) || math.IsInf(v, 0) {
			return fmt.Sprintf("%v", v)
		}
		return v
	case time.Time:
		if v.Nanosecond() == 0 {
			return v.Format(time.RFC3339)
		}
		return v.Format(time.RFC3339Nano)
	case sql.RawBytes:
		cp := make([]byte, len(v))
		copy(cp, v)
		if binaryCol || !utf8.Valid(cp) || bytes.IndexByte(cp, 0) >= 0 {
			return cp
		}
		return string(cp)
	case []byte:
		cp := make([]byte, len(v))
		copy(cp, v)
		if binaryCol || !utf8.Valid(cp) || bytes.IndexByte(cp, 0) >= 0 {
			return cp
		}
		return string(cp)
	case string:
		if binaryCol || !utf8.ValidString(v) {
			return []byte(v)
		}
		return v
	default:
		if b, err := json.Marshal(v); err == nil {
			return string(b)
		}
		return fmt.Sprint(v)
	}
}

// ScanStreamRowRaw scans a complete untruncated row from any RowStream, using RawRowScanner
// when supported so large strings and binary BLOBs are never truncated.
func ScanStreamRowRaw(stream RowStream) ([]any, error) {
	if rs, ok := stream.(RawRowScanner); ok {
		return rs.ScanRowRaw()
	}
	return stream.ScanRow(nil)
}

// SQLRowsStream adapts a standard *sql.Rows into a driver.RowStream.
type SQLRowsStream struct {
	rows     *sql.Rows
	dialect  Dialect
	colTypes []*sql.ColumnType
	cols     []QueryColumn
	vals     []any
	ptrs     []any
}

// NewSQLRowsStream builds a RowStream from *sql.Rows using the provided dialect for type mapping.
func NewSQLRowsStream(rows *sql.Rows, dialect Dialect) (*SQLRowsStream, error) {
	s := &SQLRowsStream{
		rows:    rows,
		dialect: dialect,
	}
	if err := s.initColumns(); err != nil {
		_ = rows.Close()
		return nil, err
	}
	return s, nil
}

func (s *SQLRowsStream) initColumns() error {
	colTypes, err := s.rows.ColumnTypes()
	if err != nil {
		return err
	}
	names, err := s.rows.Columns()
	if err != nil {
		return err
	}
	cols := make([]QueryColumn, len(names))
	for i, name := range names {
		dbType := ""
		nullable := true
		if i < len(colTypes) && colTypes[i] != nil {
			dbType = colTypes[i].DatabaseTypeName()
			if n, ok := colTypes[i].Nullable(); ok {
				nullable = n
			}
		}
		canon := MapCanonicalTypeCommon(dbType)
		if s.dialect != nil {
			canon = s.dialect.MapCanonicalType(dbType)
		}
		cols[i] = QueryColumn{
			Name:          name,
			OriginalName:  name,
			DBType:        dbType,
			CanonicalType: canon,
			Nullable:      nullable,
			Binary:        canon == "binary",
		}
	}
	vals := make([]any, len(names))
	ptrs := make([]any, len(names))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	s.colTypes = colTypes
	s.cols = cols
	s.vals = vals
	s.ptrs = ptrs
	return nil
}

// NextResultSet advances *sql.Rows to the next result set and refreshes column metadata.
func (s *SQLRowsStream) NextResultSet() bool {
	if s.rows == nil || !s.rows.NextResultSet() {
		return false
	}
	if err := s.initColumns(); err != nil {
		return false
	}
	return true
}

func (s *SQLRowsStream) Columns() []QueryColumn { return s.cols }
func (s *SQLRowsStream) Next() bool             { return s.rows.Next() }
func (s *SQLRowsStream) Err() error             { return s.rows.Err() }
func (s *SQLRowsStream) Close() error           { return s.rows.Close() }

func (s *SQLRowsStream) ScanRow(reg CellRegistrar) ([]any, error) {
	for i := range s.vals {
		s.vals[i] = nil
	}
	if err := s.rows.Scan(s.ptrs...); err != nil {
		return nil, err
	}
	out := make([]any, len(s.vals))
	for i, raw := range s.vals {
		out[i] = NormalizeCell(raw, s.cols[i], reg)
	}
	return out, nil
}

// ScanRowRaw scans a lossless raw row preserving full strings and []byte BLOBs.
func (s *SQLRowsStream) ScanRowRaw() ([]any, error) {
	return ScanRowRaw(s.rows, s.colTypes)
}
