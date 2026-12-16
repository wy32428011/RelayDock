package ioengine

import (
	"bytes"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/text/encoding/simplifiedchinese"
	"golang.org/x/text/encoding/unicode"
	"golang.org/x/text/transform"

	"remoteinstaller.local/core/internal/dbms/driver"
)

func TestEncodingDetectionAndRoundTrip(t *testing.T) {
	sample := "id,title,note\n1,示例商品,中文测试订单\n2,运维工作台,成功\n"

	// 1. UTF-8 BOM
	bomBytes := append([]byte{0xEF, 0xBB, 0xBF}, []byte(sample)...)
	r, enc, err := DetectAndDecodeReader(bytes.NewReader(bomBytes), "auto")
	if err != nil || enc != "utf-8-bom" {
		t.Fatalf("expected utf-8-bom, got enc=%q err=%v", enc, err)
	}
	out, _ := io.ReadAll(r)
	if string(out) != sample {
		t.Fatalf("UTF-8 BOM decoded mismatch: %q", string(out))
	}

	// 2. GB18030 / GBK auto detection
	gbBytes, _, err := transform.Bytes(simplifiedchinese.GB18030.NewEncoder(), []byte(sample))
	if err != nil {
		t.Fatal(err)
	}
	r, enc, err = DetectAndDecodeReader(bytes.NewReader(gbBytes), "auto")
	if err != nil || enc != "gb18030" {
		t.Fatalf("expected gb18030, got enc=%q err=%v", enc, err)
	}
	out, _ = io.ReadAll(r)
	if string(out) != sample {
		t.Fatalf("GB18030 decoded mismatch: %q", string(out))
	}

	// 3. UTF-16 LE BOM
	u16LE, _, err := transform.Bytes(unicode.UTF16(unicode.LittleEndian, unicode.UseBOM).NewEncoder(), []byte(sample))
	if err != nil {
		t.Fatal(err)
	}
	r, enc, err = DetectAndDecodeReader(bytes.NewReader(u16LE), "auto")
	if err != nil || enc != "utf-16le" {
		t.Fatalf("expected utf-16le, got enc=%q err=%v", enc, err)
	}
	out, _ = io.ReadAll(r)
	if string(out) != sample {
		t.Fatalf("UTF-16LE decoded mismatch: %q", string(out))
	}
}

func TestInspectAndStreamAllFormatsRoundTrip(t *testing.T) {
	dir := t.TempDir()
	cols := []driver.QueryColumn{
		{Name: "id", CanonicalType: "int"},
		{Name: "name", CanonicalType: "string"},
		{Name: "price", CanonicalType: "float"},
		{Name: "active", CanonicalType: "bool"},
		{Name: "created_date", CanonicalType: "date"},
	}
	rows := [][]any{
		{int64(101), "机械键盘", 299.5, true, "2026-12-01"},
		{int64(102), "无线鼠标", 149.0, false, "2026-12-02"},
	}

	formats := []string{"csv", "tsv", "txt", "xlsx", "json", "ndjson", "xml", "html", "sql"}
	for _, fm := range formats {
		outPath := filepath.Join(dir, "export."+fm)
		var buf bytes.Buffer
		tw, err := NewTableWriter(&buf, WriterOptions{
			Format:         fm,
			Encoding:       "utf-8",
			Sheet:          "Orders",
			IncludeHeader:  true,
			PrettyJSON:     true,
			ExtendedInsert: true,
			TableName:      "products",
			TargetTableSQL: `"products"`,
			DDLStatement:   `CREATE TABLE "products" (id INT, name TEXT)`,
		})
		if err != nil {
			t.Fatalf("NewTableWriter(%s) failed: %v", fm, err)
		}
		if err := tw.WriteHeader(cols); err != nil {
			t.Fatalf("WriteHeader(%s) failed: %v", fm, err)
		}
		for _, r := range rows {
			if err := tw.WriteRow(r); err != nil {
				t.Fatalf("WriteRow(%s) failed: %v", fm, err)
			}
		}
		if err := tw.Finish(); err != nil {
			t.Fatalf("Finish(%s) failed: %v", fm, err)
		}
		_ = tw.Close()

		if err := os.WriteFile(outPath, buf.Bytes(), 0600); err != nil {
			t.Fatal(err)
		}

		// Offline HTML check: zero external http/https CDN links
		if fm == "html" && (strings.Contains(buf.String(), "http://") || strings.Contains(buf.String(), "https://")) {
			t.Fatalf("HTML export must be strictly offline without CDN links")
		}

		// InspectFile must parse back every single format cleanly!
		insp, err := InspectFile(InspectFileParams{
			FileToken:      outPath,
			Format:         fm,
			MaxPreviewRows: 10,
		})
		if err != nil {
			t.Fatalf("InspectFile(%s) failed: %v", fm, err)
		}
		if insp.Format != fm || insp.TotalSampled == 0 || len(insp.Columns) == 0 {
			t.Fatalf("InspectFile(%s) unexpected result: %+v", fm, insp)
		}
		if fm == "xlsx" && (len(insp.Sheets) != 1 || insp.SelectedSheet != "Orders") {
			t.Fatalf("expected XLSX sheet 'Orders', got sheets=%v selected=%q", insp.Sheets, insp.SelectedSheet)
		}
		if fm != "sql" {
			if len(insp.SampleRows) != 2 {
				t.Fatalf("format %s expected 2 sample rows, got %d: %+v", fm, len(insp.SampleRows), insp.SampleRows)
			}
			if insp.Columns[0].InferredType != "int" {
				t.Fatalf("format %s col 0 expected inferredType=int, got %+v", fm, insp.Columns[0])
			}
		}
	}
}
