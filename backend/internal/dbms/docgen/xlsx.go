package docgen

import (
	"bytes"
	"fmt"
	"strings"

	"github.com/xuri/excelize/v2"
)

// RenderXLSX renders a multi-sheet Excel (.xlsx) workbook with an Overview sheet,
// per-table structure sheets, and optional Views / Routines sheets.
func RenderXLSX(snap DocumentSnapshot) ([]byte, error) {
	f := excelize.NewFile()
	defer f.Close()

	usedSheets := map[string]bool{}
	allocSheet := func(raw string) string {
		base := sanitizeXLSXSheetName(raw)
		if base == "" {
			base = "Sheet"
		}
		if !usedSheets[strings.ToLower(base)] {
			usedSheets[strings.ToLower(base)] = true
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
			if !usedSheets[strings.ToLower(cand)] {
				usedSheets[strings.ToLower(cand)] = true
				return cand
			}
		}
		return fmt.Sprintf("Sheet_%d", len(usedSheets)+1)
	}

	headerStyle, _ := f.NewStyle(&excelize.Style{
		Font: &excelize.Font{Bold: true, Color: "#0F172A"},
		Fill: excelize.Fill{Type: "pattern", Color: []string{"#E2E8F0"}, Pattern: 1},
	})
	titleStyle, _ := f.NewStyle(&excelize.Style{
		Font: &excelize.Font{Bold: true, Size: 14, Color: "#1D4ED8"},
	})

	// Sheet 1: Overview
	overview := allocSheet("总览")
	defaultSheet := f.GetSheetName(0)
	if defaultSheet != overview {
		_ = f.SetSheetName(defaultSheet, overview)
	}
	_ = f.SetCellValue(overview, "A1", snap.Title)
	_ = f.SetCellStyle(overview, "A1", "A1", titleStyle)

	meta := [][]any{
		{"生成时间", snap.GeneratedAt},
		{"数据库引擎", strings.ToUpper(snap.Engine)},
		{"服务版本", firstNonEmpty(snap.ServerVersion, "-")},
		{"连接名称", firstNonEmpty(snap.ConnectionName, "-")},
		{"数据库", firstNonEmpty(snap.Database, "-")},
		{"Schema", firstNonEmpty(snap.Schema, "-")},
		{"对象统计", fmt.Sprintf("表 %d 张，视图 %d 个，函数/存储过程 %d 个", len(snap.Tables), len(snap.Views), len(snap.Routines))},
	}
	row := 3
	for _, m := range meta {
		_ = f.SetSheetRow(overview, fmt.Sprintf("A%d", row), &m)
		row++
	}
	row++
	dirHdr := []any{"序号", "表名", "列数", "主键", "注释"}
	_ = f.SetSheetRow(overview, fmt.Sprintf("A%d", row), &dirHdr)
	_ = f.SetCellStyle(overview, fmt.Sprintf("A%d", row), fmt.Sprintf("E%d", row), headerStyle)
	row++
	for i, td := range snap.Tables {
		rec := []any{
			i + 1,
			td.Inspect.Name,
			len(td.Inspect.Columns),
			strings.Join(td.Inspect.PrimaryKey, ", "),
			td.Inspect.Comment,
		}
		_ = f.SetSheetRow(overview, fmt.Sprintf("A%d", row), &rec)
		row++
	}
	_ = f.SetColWidth(overview, "A", "A", 14)
	_ = f.SetColWidth(overview, "B", "B", 28)
	_ = f.SetColWidth(overview, "C", "C", 12)
	_ = f.SetColWidth(overview, "D", "D", 24)
	_ = f.SetColWidth(overview, "E", "E", 42)

	// Per-table sheets
	for _, td := range snap.Tables {
		ti := td.Inspect
		sh := allocSheet(ti.Name)
		if _, err := f.NewSheet(sh); err != nil {
			return nil, err
		}
		_ = f.SetCellValue(sh, "A1", ti.Name)
		_ = f.SetCellStyle(sh, "A1", "A1", titleStyle)
		if strings.TrimSpace(ti.Comment) != "" {
			_ = f.SetCellValue(sh, "B1", ti.Comment)
		}

		r := 3
		colHdr := []any{"列名", "数据类型", "主键", "可空", "自增", "默认值", "注释"}
		_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &colHdr)
		_ = f.SetCellStyle(sh, fmt.Sprintf("A%d", r), fmt.Sprintf("G%d", r), headerStyle)
		r++
		for _, c := range ti.Columns {
			rec := []any{
				c.Name,
				c.Type,
				boolCN(isColPK(ti, c)),
				boolCN(c.Nullable),
				boolCN(c.AutoIncrement),
				columnDefaultStr(c.DefaultValue),
				c.Comment,
			}
			_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &rec)
			r++
		}

		if snap.IncludeIndexes && len(ti.Indexes) > 0 {
			r++
			_ = f.SetCellValue(sh, fmt.Sprintf("A%d", r), "索引")
			r++
			ih := []any{"索引名", "字段", "唯一", "类型", "条件"}
			_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &ih)
			_ = f.SetCellStyle(sh, fmt.Sprintf("A%d", r), fmt.Sprintf("E%d", r), headerStyle)
			r++
			for _, idx := range ti.Indexes {
				rec := []any{idx.Name, strings.Join(idx.Columns, ", "), boolCN(idx.Unique), firstNonEmpty(idx.Method, "-"), idx.WhereClause}
				_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &rec)
				r++
			}
		}

		if snap.IncludeForeignKeys && len(ti.ForeignKeys) > 0 {
			r++
			_ = f.SetCellValue(sh, fmt.Sprintf("A%d", r), "外键约束")
			r++
			fh := []any{"约束名", "本表列", "参照表", "参照列", "ON DELETE", "ON UPDATE"}
			_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &fh)
			_ = f.SetCellStyle(sh, fmt.Sprintf("A%d", r), fmt.Sprintf("F%d", r), headerStyle)
			r++
			for _, fk := range ti.ForeignKeys {
				rec := []any{fk.Name, strings.Join(fk.Columns, ", "), fk.RefTable, strings.Join(fk.RefColumns, ", "), firstNonEmpty(fk.OnDelete, "-"), firstNonEmpty(fk.OnUpdate, "-")}
				_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &rec)
				r++
			}
		}

		if snap.IncludeTriggers && len(ti.Triggers) > 0 {
			r++
			_ = f.SetCellValue(sh, fmt.Sprintf("A%d", r), "触发器")
			r++
			th := []any{"触发器名", "时机", "事件", "定义"}
			_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &th)
			_ = f.SetCellStyle(sh, fmt.Sprintf("A%d", r), fmt.Sprintf("D%d", r), headerStyle)
			r++
			for _, tr := range ti.Triggers {
				rec := []any{tr.Name, tr.Timing, tr.Event, truncateXLSXText(tr.Statement)}
				_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &rec)
				r++
			}
		}

		if snap.IncludeSampleRows && len(td.SampleColumns) > 0 && len(td.SampleRows) > 0 {
			r++
			_ = f.SetCellValue(sh, fmt.Sprintf("A%d", r), fmt.Sprintf("数据样例（前 %d 行）", len(td.SampleRows)))
			r++
			shHdr := make([]any, len(td.SampleColumns))
			for i, c := range td.SampleColumns {
				shHdr[i] = c
			}
			_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &shHdr)
			if endCell, err := excelize.CoordinatesToCellName(len(td.SampleColumns), r); err == nil {
				_ = f.SetCellStyle(sh, fmt.Sprintf("A%d", r), endCell, headerStyle)
			}
			r++
			for _, sr := range td.SampleRows {
				vals := make([]any, len(td.SampleColumns))
				for i := range td.SampleColumns {
					if i < len(sr) {
						vals[i] = truncateXLSXText(sr[i])
					}
				}
				_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", r), &vals)
				r++
			}
		}

		_ = f.SetColWidth(sh, "A", "A", 22)
		_ = f.SetColWidth(sh, "B", "B", 22)
		_ = f.SetColWidth(sh, "C", "E", 12)
		_ = f.SetColWidth(sh, "F", "F", 20)
		_ = f.SetColWidth(sh, "G", "G", 36)
	}

	if len(snap.Views) > 0 {
		sh := allocSheet("视图")
		if _, err := f.NewSheet(sh); err == nil {
			hdr := []any{"视图名", "类型", "DDL 定义"}
			_ = f.SetSheetRow(sh, "A1", &hdr)
			_ = f.SetCellStyle(sh, "A1", "C1", headerStyle)
			for i, vw := range snap.Views {
				rec := []any{vw.Name, vw.Kind, truncateXLSXText(vw.DDL)}
				_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", i+2), &rec)
			}
			_ = f.SetColWidth(sh, "A", "A", 26)
			_ = f.SetColWidth(sh, "B", "B", 18)
			_ = f.SetColWidth(sh, "C", "C", 80)
		}
	}

	if len(snap.Routines) > 0 {
		sh := allocSheet("函数与过程")
		if _, err := f.NewSheet(sh); err == nil {
			hdr := []any{"名称", "类型", "DDL 定义"}
			_ = f.SetSheetRow(sh, "A1", &hdr)
			_ = f.SetCellStyle(sh, "A1", "C1", headerStyle)
			for i, rt := range snap.Routines {
				rec := []any{rt.Name, rt.Kind, truncateXLSXText(rt.DDL)}
				_ = f.SetSheetRow(sh, fmt.Sprintf("A%d", i+2), &rec)
			}
			_ = f.SetColWidth(sh, "A", "A", 26)
			_ = f.SetColWidth(sh, "B", "B", 16)
			_ = f.SetColWidth(sh, "C", "C", 80)
		}
	}

	var out bytes.Buffer
	if _, err := f.WriteTo(&out); err != nil {
		return nil, err
	}
	return out.Bytes(), nil
}

func sanitizeXLSXSheetName(name string) string {
	r := strings.NewReplacer(":", "_", `\`, "_", "/", "_", "?", "_", "*", "_", "[", "_", "]", "_")
	s := strings.TrimSpace(r.Replace(name))
	s = strings.Trim(s, "'")
	runes := []rune(s)
	if len(runes) > 31 {
		s = string(runes[:31])
	}
	return strings.TrimSpace(s)
}

func truncateXLSXText(s string) string {
	runes := []rune(s)
	if len(runes) > 32767 {
		return string(runes[:32767])
	}
	return s
}
