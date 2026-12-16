package ioengine

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

// InferredColumn mirrors DbImportInferredColumn in packages/protocol/index.ts.
type InferredColumn struct {
	Index            int      `json:"index"`
	Name             string   `json:"name"`
	InferredType     string   `json:"inferredType"`
	SuggestedSQLType string   `json:"suggestedSqlType,omitempty"`
	Nullable         bool     `json:"nullable"`
	MaxLength        *int     `json:"maxLength,omitempty"`
	SampleValues     []string `json:"sampleValues,omitempty"`
}

// InspectFileParams mirrors DbImportInspectFileParams in packages/protocol/index.ts.
type InspectFileParams struct {
	FileToken      string `json:"fileToken"`
	Format         string `json:"format,omitempty"`
	Encoding       string `json:"encoding,omitempty"`
	Delimiter      string `json:"delimiter,omitempty"`
	Sheet          string `json:"sheet,omitempty"`
	HasHeader      *bool  `json:"hasHeader,omitempty"`
	MaxPreviewRows int    `json:"maxPreviewRows,omitempty"`
	FixedWidths    []int  `json:"fixedWidths,omitempty"`
}

// InspectFileResult mirrors DbImportInspectFileResult in packages/protocol/index.ts.
type InspectFileResult struct {
	Format           string           `json:"format"`
	DetectedEncoding string           `json:"detectedEncoding"`
	Sheets           []string         `json:"sheets,omitempty"`
	SelectedSheet    string           `json:"selectedSheet,omitempty"`
	Columns          []InferredColumn `json:"columns"`
	SampleRows       [][]any          `json:"sampleRows"`
	SampleLines      []string         `json:"sampleLines,omitempty"`
	TotalSampled     int              `json:"totalSampled"`
}

type colStats struct {
	seenNonNull int
	nullable    bool
	allInt      bool
	allFloat    bool
	allBool     bool
	allDate     bool
	allDateTime bool
	allJSON     bool
	maxLen      int
	hasNewline  bool
	samples     []string
}

func newColStats() *colStats {
	return &colStats{
		allInt:      true,
		allFloat:    true,
		allBool:     true,
		allDate:     true,
		allDateTime: true,
		allJSON:     true,
	}
}

func (s *colStats) observe(v any) {
	if v == nil {
		s.nullable = true
		return
	}
	str := strings.TrimSpace(fmt.Sprint(v))
	if str == "" || strings.EqualFold(str, "null") || str == `\N` {
		s.nullable = true
		return
	}
	s.seenNonNull++
	if len(str) > s.maxLen {
		s.maxLen = len(str)
	}
	if strings.ContainsAny(str, "\r\n") {
		s.hasNewline = true
	}
	if len(s.samples) < 5 {
		preview := str
		if len(preview) > 120 {
			preview = preview[:120] + "..."
		}
		s.samples = append(s.samples, preview)
	}

	switch val := v.(type) {
	case bool:
		s.allInt = false
		s.allFloat = false
		s.allDate = false
		s.allDateTime = false
		s.allJSON = false
		return
	case int, int64:
		s.allBool = false
		s.allDate = false
		s.allDateTime = false
		s.allJSON = false
		return
	case float64:
		s.allInt = false
		s.allBool = false
		s.allDate = false
		s.allDateTime = false
		s.allJSON = false
		_ = val
		return
	}

	if s.allInt {
		if _, err := strconv.ParseInt(str, 10, 64); err != nil {
			s.allInt = false
		}
	}
	if s.allFloat {
		if _, err := strconv.ParseFloat(str, 64); err != nil {
			s.allFloat = false
		}
	}
	if s.allBool {
		low := strings.ToLower(str)
		if low != "true" && low != "false" {
			s.allBool = false
		}
	}
	if s.allDate {
		if !matchesDateOnly(str) {
			s.allDate = false
		}
	}
	if s.allDateTime {
		if !matchesDateTime(str) {
			s.allDateTime = false
		}
	}
	if s.allJSON {
		if !((strings.HasPrefix(str, "{") && strings.HasSuffix(str, "}")) || (strings.HasPrefix(str, "[") && strings.HasSuffix(str, "]"))) || !json.Valid([]byte(str)) {
			s.allJSON = false
		}
	}
}

func (s *colStats) finalize(index int, name string) InferredColumn {
	col := InferredColumn{
		Index:        index,
		Name:         name,
		InferredType: "string",
		Nullable:     s.nullable || s.seenNonNull == 0,
		SampleValues: s.samples,
	}
	if s.maxLen > 0 {
		ml := s.maxLen
		col.MaxLength = &ml
	}
	if s.seenNonNull == 0 {
		col.InferredType = "string"
		col.SuggestedSQLType = "VARCHAR(255)"
		return col
	}
	switch {
	case s.allBool:
		col.InferredType = "bool"
		col.SuggestedSQLType = "BOOLEAN"
	case s.allInt:
		col.InferredType = "int"
		col.SuggestedSQLType = "BIGINT"
	case s.allFloat:
		col.InferredType = "float"
		col.SuggestedSQLType = "DOUBLE"
	case s.allDate:
		col.InferredType = "date"
		col.SuggestedSQLType = "DATE"
	case s.allDateTime:
		col.InferredType = "datetime"
		col.SuggestedSQLType = "DATETIME"
	case s.allJSON:
		col.InferredType = "json"
		col.SuggestedSQLType = "JSON"
	case s.hasNewline || s.maxLen > 255:
		col.InferredType = "text"
		col.SuggestedSQLType = "TEXT"
	default:
		col.InferredType = "string"
		col.SuggestedSQLType = "VARCHAR(255)"
	}
	return col
}

func matchesDateOnly(s string) bool {
	if len(s) != 10 {
		return false
	}
	_, err := time.Parse("2006-01-02", s)
	return err == nil
}

func matchesDateTime(s string) bool {
	if len(s) < 16 || len(s) > 40 {
		return false
	}
	for _, layout := range []string{
		time.RFC3339,
		time.RFC3339Nano,
		"2006-01-02 15:04:05",
		"2006-01-02T15:04:05",
		"2006/01/02 15:04:05",
		"2006-01-02 15:04",
	} {
		if _, err := time.Parse(layout, s); err == nil {
			return true
		}
	}
	return false
}

// CoercePreviewCell converts string values matching inferred numeric/bool types into native JSON numbers/booleans for preview.
func coercePreviewCell(v any, inferredType string) any {
	if v == nil {
		return nil
	}
	s, ok := v.(string)
	if !ok {
		return v
	}
	trimmed := strings.TrimSpace(s)
	if trimmed == "" {
		return nil
	}
	switch inferredType {
	case "int":
		if n, err := strconv.ParseInt(trimmed, 10, 64); err == nil && n <= 9007199254740991 && n >= -9007199254740991 {
			return n
		}
	case "float":
		if f, err := strconv.ParseFloat(trimmed, 64); err == nil {
			return f
		}
	case "bool":
		if strings.EqualFold(trimmed, "true") {
			return true
		}
		if strings.EqualFold(trimmed, "false") {
			return false
		}
	}
	return s
}

// InspectFile performs read-only inspection of a local file (after FileGrants translation),
// returning detected encoding, Excel sheets, inferred column schema, and sample preview rows.
func InspectFile(params InspectFileParams) (InspectFileResult, error) {
	if strings.TrimSpace(params.FileToken) == "" {
		return InspectFileResult{}, rpc.Error("BAD_PARAMS", "导入文件预检需要提供本地文件授权路径")
	}
	maxPreview := params.MaxPreviewRows
	if maxPreview <= 0 {
		maxPreview = 20
	}
	if maxPreview > 200 {
		maxPreview = 200
	}

	reader, format, enc, sheets, selectedSheet, err := OpenTableReader(params.FileToken, ReaderOptions{
		Format:      params.Format,
		Encoding:    params.Encoding,
		Delimiter:   params.Delimiter,
		Sheet:       params.Sheet,
		HasHeader:   params.HasHeader,
		FixedWidths: params.FixedWidths,
	})
	if err != nil {
		return InspectFileResult{}, err
	}
	defer reader.Close()

	var sampleLines []string
	if format == "fixed_width" || (format == "txt" && len(params.FixedWidths) > 0) {
		if lines, lErr := readRawSampleLines(params.FileToken, params.Encoding, maxPreview); lErr == nil {
			sampleLines = lines
		}
	}

	colNames := reader.Columns()
	stats := make([]*colStats, len(colNames))
	for i := range colNames {
		stats[i] = newColStats()
	}

	sampleLimit := max(maxPreview, 100)
	previewRows := make([][]any, 0, maxPreview)
	totalSampled := 0

	for totalSampled < sampleLimit {
		row, rErr := reader.Next()
		if errors.Is(rErr, io.EOF) {
			break
		}
		if rErr != nil {
			return InspectFileResult{}, rpc.Error("DB_IMPORT_FAILED", "读取数据样例失败："+rErr.Error())
		}
		for len(colNames) < len(row) {
			colNames = append(colNames, fmt.Sprintf("col_%d", len(colNames)+1))
			stats = append(stats, newColStats())
		}
		for i := range colNames {
			var v any
			if i < len(row) {
				v = row[i]
			}
			stats[i].observe(v)
		}
		if len(previewRows) < maxPreview {
			previewRows = append(previewRows, row)
		}
		totalSampled++
	}

	inferred := make([]InferredColumn, len(colNames))
	for i, name := range colNames {
		inferred[i] = stats[i].finalize(i, name)
	}

	// Normalize preview row widths and coerce typed scalar cells
	for rIdx, row := range previewRows {
		norm := make([]any, len(inferred))
		for cIdx, col := range inferred {
			if cIdx < len(row) {
				norm[cIdx] = coercePreviewCell(row[cIdx], col.InferredType)
			}
		}
		previewRows[rIdx] = norm
	}

	return InspectFileResult{
		Format:           format,
		DetectedEncoding: enc,
		Sheets:           sheets,
		SelectedSheet:    selectedSheet,
		Columns:          inferred,
		SampleRows:       previewRows,
		SampleLines:      sampleLines,
		TotalSampled:     totalSampled,
	}, nil
}
