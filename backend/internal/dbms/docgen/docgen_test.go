package docgen

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/xuri/excelize/v2"

	"remoteinstaller.local/core/internal/dbms/driver"
)

func TestRenderersSpecialCharsAndEmptySchema(t *testing.T) {
	defVal := "'active'"
	snap := DocumentSnapshot{
		Title:              "测试库 <A&B> \"Doc\"",
		ConnectionName:     "Dev DB",
		Engine:             "postgresql",
		ServerVersion:      "16.2",
		Database:           "app_db",
		Schema:             "public",
		GeneratedAt:        "2026-06-01 00:00:00 UTC",
		IncludeIndexes:     true,
		IncludeForeignKeys: true,
		IncludeTriggers:    true,
		IncludeSampleRows:  true,
		Tables: []TableDoc{
			{
				Inspect: driver.TableInspect{
					Name:       "users",
					Comment:    "用户表\x00含非法控制字符\x07 & <tag>",
					PrimaryKey: []string{"id"},
					Columns: []driver.ColumnDef{
						{Name: "id", Type: "BIGINT", PrimaryKey: true, AutoIncrement: true, Nullable: false},
						{Name: "status", Type: "VARCHAR(32)", Nullable: false, DefaultValue: &defVal, Comment: "a|b\nc"},
					},
					Indexes: []driver.IndexDef{
						{Name: "idx_status", Columns: []string{"status"}, Method: "BTREE"},
					},
					ForeignKeys: []driver.ForeignKeyDef{
						{Name: "fk_org", Columns: []string{"id"}, RefTable: "orgs", RefColumns: []string{"id"}, OnDelete: "CASCADE"},
					},
					Triggers: []driver.TriggerDef{
						{Name: "trg_audit", Timing: "AFTER", Event: "INSERT", Statement: "CREATE TRIGGER trg_audit ..."},
					},
				},
				SampleColumns: []string{"id", "status"},
				SampleRows:    [][]string{{"1", "<script>x</script>"}},
			},
		},
		Views:    []ViewDoc{{Name: "v_users", Kind: "VIEW", DDL: "CREATE VIEW v_users AS SELECT * FROM users;"}},
		Routines: []RoutineDoc{{Name: "fn_count", Kind: "FUNCTION", DDL: "CREATE FUNCTION fn_count() RETURNS INT AS $$ SELECT 1 $$ LANGUAGE SQL;"}},
	}

	// DOCX zip + XML validation
	docxBytes, err := RenderDOCX(snap)
	if err != nil {
		t.Fatalf("RenderDOCX failed: %v", err)
	}
	zr, err := zip.NewReader(bytes.NewReader(docxBytes), int64(len(docxBytes)))
	if err != nil {
		t.Fatalf("invalid docx zip: %v", err)
	}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(rc)
		_ = rc.Close()
		dec := xml.NewDecoder(bytes.NewReader(raw))
		for {
			if _, err := dec.Token(); err != nil {
				if errors.Is(err, io.EOF) {
					break
				}
				t.Fatalf("invalid XML in %s: %v", f.Name, err)
			}
		}
	}

	// Markdown
	md := string(RenderMarkdown(snap))
	if !strings.Contains(md, `a\|b<br>c`) || !strings.Contains(md, "fn_count") {
		t.Fatalf("markdown renderer output unexpected:\n%s", md)
	}

	// HTML (print mode & standard mode)
	for _, pm := range []bool{false, true} {
		h := string(RenderHTML(snap, pm))
		if strings.Contains(h, "<script>x") {
			t.Fatalf("HTML did not escape script tag")
		}
		if !strings.Contains(h, "@media print") || !strings.Contains(h, "fn_count") {
			t.Fatalf("HTML missing print CSS or routine section")
		}
	}

	// XLSX
	xlsxBytes, err := RenderXLSX(snap)
	if err != nil {
		t.Fatalf("RenderXLSX failed: %v", err)
	}
	xf, err := excelize.OpenReader(bytes.NewReader(xlsxBytes))
	if err != nil {
		t.Fatalf("excelize open failed: %v", err)
	}
	defer xf.Close()
	if len(xf.GetSheetList()) != 4 { // 总览 + users + 视图 + 函数与过程
		t.Fatalf("expected 4 sheets, got %v", xf.GetSheetList())
	}
}
