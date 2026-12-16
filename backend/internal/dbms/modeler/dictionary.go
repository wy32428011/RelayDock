package modeler

import (
	"bytes"
	"context"
	"fmt"
	"html"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/xuri/excelize/v2"

	"remoteinstaller.local/core/internal/rpc"
)

// ExportDictionary exports a comprehensive Chinese data dictionary (table catalog, columns,
// indexes, checks, and foreign key relations) in Markdown (.md), zero-CDN offline HTML (.html),
// or multi-sheet XLSX (.xlsx) format, written atomically to outputToken.
func (s *Service) ExportDictionary(ctx context.Context, params ExportDictionaryParams) (ExportDictionaryResult, error) {
	format := strings.ToLower(strings.TrimSpace(params.Format))
	if format != "markdown" && format != "html" && format != "xlsx" {
		return ExportDictionaryResult{}, rpc.Error("BAD_PARAMS", "数据字典导出格式无效，仅支持 markdown、html 或 xlsx")
	}
	if strings.TrimSpace(params.OutputToken) == "" {
		return ExportDictionaryResult{}, rpc.Error("BAD_PARAMS", "导出数据字典需要指定输出文件路径 outputToken")
	}

	var schema ErSchema
	var title string
	var engine string
	var desc string

	switch {
	case strings.TrimSpace(params.ModelID) != "":
		m, err := s.Get(ctx, params.ModelID)
		if err != nil {
			return ExportDictionaryResult{}, err
		}
		schema = m.Schema
		title = firstNonEmpty(params.Title, m.Name, "数据库数据字典")
		engine = m.TargetEngine
		desc = m.Description
	case params.Schema != nil:
		schema = normalizeSchema(*params.Schema)
		title = firstNonEmpty(params.Title, schema.Database, "数据库数据字典")
	default:
		return ExportDictionaryResult{}, rpc.Error("BAD_PARAMS", "导出数据字典需要指定 modelId 或内联 schema")
	}

	generatedAt := time.Now().UTC().Format("2006-01-02 15:04:05 UTC")

	var payload []byte
	var err error
	switch format {
	case "markdown":
		payload = renderDictionaryMarkdown(title, engine, desc, generatedAt, schema)
	case "html":
		payload = renderDictionaryHTML(title, engine, desc, generatedAt, schema)
	case "xlsx":
		payload, err = renderDictionaryXLSX(title, engine, generatedAt, schema)
		if err != nil {
			return ExportDictionaryResult{}, rpc.Error("INTERNAL", "生成 XLSX 数据字典失败："+err.Error())
		}
	}

	written, err := writeFileAtomic(params.OutputToken, payload)
	if err != nil {
		return ExportDictionaryResult{}, err
	}
	return ExportDictionaryResult{
		BytesWritten: written,
		TableCount:   len(schema.Tables),
	}, nil
}

func renderDictionaryMarkdown(title, engine, desc, generatedAt string, schema ErSchema) []byte {
	var b strings.Builder
	fmt.Fprintf(&b, "# %s\n\n", title)
	fmt.Fprintf(&b, "- 生成时间：%s\n", generatedAt)
	if engine != "" {
		fmt.Fprintf(&b, "- 目标方言：%s\n", strings.ToUpper(engine))
	}
	if schema.Database != "" {
		fmt.Fprintf(&b, "- 数据库：%s\n", schema.Database)
	}
	if schema.Schema != "" {
		fmt.Fprintf(&b, "- Schema：%s\n", schema.Schema)
	}
	fmt.Fprintf(&b, "- 表数量：%d，关系数量：%d\n", len(schema.Tables), len(schema.Relations))
	if desc != "" {
		fmt.Fprintf(&b, "- 模型说明：%s\n", desc)
	}
	b.WriteString("\n## 表目录\n\n")
	b.WriteString("| 序号 | 表名 | 逻辑名 | 列数 | 主键 | 注释 |\n")
	b.WriteString("| --- | --- | --- | ---: | --- | --- |\n")
	for i, tbl := range schema.Tables {
		pks := tablePKNames(tbl)
		fmt.Fprintf(&b, "| %d | `%s` | %s | %d | %s | %s |\n",
			i+1,
			mdEsc(tbl.Name),
			mdEsc(tbl.LogicalName),
			len(tbl.Columns),
			mdEsc(strings.Join(pks, ", ")),
			mdEsc(tbl.Comment),
		)
	}

	if len(schema.Relations) > 0 {
		b.WriteString("\n## 外键关系\n\n")
		b.WriteString("| 关系名 | 源表 | 源列 | 基数 | 目标表 | 目标列 | ON DELETE | ON UPDATE |\n")
		b.WriteString("| --- | --- | --- | --- | --- | --- | --- | --- |\n")
		for _, r := range schema.Relations {
			fmt.Fprintf(&b, "| `%s` | `%s` | `%s` | %s | `%s` | `%s` | %s | %s |\n",
				mdEsc(firstNonEmpty(r.Name, r.ID)),
				mdEsc(r.SourceTable),
				mdEsc(strings.Join(r.SourceColumns, ", ")),
				mdEsc(r.Cardinality),
				mdEsc(r.TargetTable),
				mdEsc(strings.Join(r.TargetColumns, ", ")),
				mdEsc(r.OnDelete),
				mdEsc(r.OnUpdate),
			)
		}
	}

	b.WriteString("\n## 表结构明细\n")
	for i, tbl := range schema.Tables {
		fmt.Fprintf(&b, "\n### %d. %s", i+1, tbl.Name)
		if tbl.LogicalName != "" {
			fmt.Fprintf(&b, "（%s）", tbl.LogicalName)
		}
		b.WriteString("\n\n")
		if tbl.Comment != "" {
			fmt.Fprintf(&b, "> %s\n\n", tbl.Comment)
		}
		b.WriteString("| 列名 | 逻辑名 | 数据类型 | 规范类型 | 主键 | 自增 | 可空 | 唯一 | 默认值 | 注释 |\n")
		b.WriteString("| --- | --- | --- | --- | :---: | :---: | :---: | :---: | --- | --- |\n")
		for _, c := range tbl.Columns {
			defVal := ""
			if c.DefaultValue != nil {
				defVal = *c.DefaultValue
			}
			fmt.Fprintf(&b, "| `%s` | %s | `%s` | %s | %s | %s | %s | %s | %s | %s |\n",
				mdEsc(c.Name),
				mdEsc(c.LogicalName),
				mdEsc(c.Type),
				mdEsc(c.CanonicalType),
				boolCN(c.PrimaryKey),
				boolCN(c.AutoIncrement),
				boolCN(c.Nullable),
				boolCN(c.Unique),
				mdEsc(defVal),
				mdEsc(c.Comment),
			)
		}
		if len(tbl.Indexes) > 0 {
			b.WriteString("\n**索引**\n\n")
			b.WriteString("| 索引名 | 字段 | 唯一 | 方法 | 条件 |\n")
			b.WriteString("| --- | --- | :---: | --- | --- |\n")
			for _, idx := range tbl.Indexes {
				fmt.Fprintf(&b, "| `%s` | `%s` | %s | %s | %s |\n",
					mdEsc(idx.Name),
					mdEsc(strings.Join(idx.Columns, ", ")),
					boolCN(idx.Unique),
					mdEsc(idx.Method),
					mdEsc(idx.WhereClause),
				)
			}
		}
		if len(tbl.Checks) > 0 {
			b.WriteString("\n**检查约束 (CHECK)**\n\n")
			for _, ck := range tbl.Checks {
				fmt.Fprintf(&b, "- `%s`: `%s`\n", mdEsc(firstNonEmpty(ck.Name, "CHECK")), mdEsc(ck.Expression))
			}
		}
	}

	return []byte(b.String())
}

func renderDictionaryHTML(title, engine, desc, generatedAt string, schema ErSchema) []byte {
	var b strings.Builder
	b.WriteString(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>` + html.EscapeString(title) + ` - 数据字典</title>
<style>
:root{--bg:#f8fafc;--card:#ffffff;--ink:#0f172a;--muted:#64748b;--border:#e2e8f0;--accent:#2563eb;--soft:#eff6ff;--pk:#fef3c7;--pk-ink:#92400e;}
*{box-sizing:border-box;}
body{margin:0;padding:32px 24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--ink);line-height:1.6;}
.container{max-width:1180px;margin:0 auto;}
header{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:24px 28px;margin-bottom:24px;}
h1{margin:0 0 8px;font-size:26px;}
.meta{display:flex;flex-wrap:wrap;gap:16px;color:var(--muted);font-size:13px;}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:var(--soft);color:var(--accent);}
.badge-pk{background:var(--pk);color:var(--pk-ink);}
section{background:var(--card);border:1px solid var(--border);border-radius:12px;padding:20px 24px;margin-bottom:20px;page-break-inside:avoid;}
h2{margin:0 0 14px;font-size:18px;border-bottom:1px solid var(--border);padding-bottom:8px;}
h3{margin:0 0 8px;font-size:16px;display:flex;align-items:center;gap:10px;}
p.desc{margin:0 0 12px;color:var(--muted);font-size:13px;}
table{width:100%;border-collapse:collapse;font-size:13px;margin-top:8px;}
th,td{text-align:left;padding:8px 10px;border-bottom:1px solid var(--border);vertical-align:top;}
th{background:#f1f5f9;font-weight:600;color:#334155;}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;background:#f1f5f9;padding:1px 5px;border-radius:4px;}
a{color:var(--accent);text-decoration:none;}
a:hover{text-decoration:underline;}
.subhead{margin:16px 0 6px;font-size:13px;font-weight:600;color:#334155;}
@media print{body{background:#fff;padding:0;}section,header{border-color:#cbd5e1;box-shadow:none;}}
</style>
</head>
<body>
<div class="container">
<header>
<h1>` + html.EscapeString(title) + `</h1>
<div class="meta">
<span>生成时间：` + html.EscapeString(generatedAt) + `</span>`)
	if engine != "" {
		b.WriteString(`<span>目标方言：<span class="badge">` + html.EscapeString(strings.ToUpper(engine)) + `</span></span>`)
	}
	if schema.Database != "" {
		b.WriteString(`<span>数据库：<code>` + html.EscapeString(schema.Database) + `</code></span>`)
	}
	fmt.Fprintf(&b, `<span>表数量：%d</span><span>外键关系：%d</span>`, len(schema.Tables), len(schema.Relations))
	b.WriteString(`</div>`)
	if desc != "" {
		b.WriteString(`<p class="desc" style="margin-top:10px">` + html.EscapeString(desc) + `</p>`)
	}
	b.WriteString(`</header>`)

	// Table directory
	b.WriteString(`<section><h2>表目录</h2><table><thead><tr><th>#</th><th>表名</th><th>逻辑名</th><th>列数</th><th>主键</th><th>注释</th></tr></thead><tbody>`)
	for i, tbl := range schema.Tables {
		anchor := "tbl-" + sanitizeIdent(tbl.Name)
		fmt.Fprintf(&b, `<tr><td>%d</td><td><a href="#%s"><code>%s</code></a></td><td>%s</td><td>%d</td><td>%s</td><td>%s</td></tr>`,
			i+1,
			html.EscapeString(anchor),
			html.EscapeString(tbl.Name),
			html.EscapeString(tbl.LogicalName),
			len(tbl.Columns),
			html.EscapeString(strings.Join(tablePKNames(tbl), ", ")),
			html.EscapeString(tbl.Comment),
		)
	}
	b.WriteString(`</tbody></table></section>`)

	// Relations
	if len(schema.Relations) > 0 {
		b.WriteString(`<section><h2>外键关系</h2><table><thead><tr><th>关系名</th><th>源表</th><th>源列</th><th>基数</th><th>目标表</th><th>目标列</th><th>ON DELETE</th><th>ON UPDATE</th></tr></thead><tbody>`)
		for _, r := range schema.Relations {
			fmt.Fprintf(&b, `<tr><td><code>%s</code></td><td><code>%s</code></td><td><code>%s</code></td><td><span class="badge">%s</span></td><td><code>%s</code></td><td><code>%s</code></td><td>%s</td><td>%s</td></tr>`,
				html.EscapeString(firstNonEmpty(r.Name, r.ID)),
				html.EscapeString(r.SourceTable),
				html.EscapeString(strings.Join(r.SourceColumns, ", ")),
				html.EscapeString(r.Cardinality),
				html.EscapeString(r.TargetTable),
				html.EscapeString(strings.Join(r.TargetColumns, ", ")),
				html.EscapeString(r.OnDelete),
				html.EscapeString(r.OnUpdate),
			)
		}
		b.WriteString(`</tbody></table></section>`)
	}

	// Table details
	for i, tbl := range schema.Tables {
		anchor := "tbl-" + sanitizeIdent(tbl.Name)
		fmt.Fprintf(&b, `<section id="%s"><h3>%d. <code>%s</code>`, html.EscapeString(anchor), i+1, html.EscapeString(tbl.Name))
		if tbl.LogicalName != "" {
			b.WriteString(`<span class="badge">` + html.EscapeString(tbl.LogicalName) + `</span>`)
		}
		b.WriteString(`</h3>`)
		if tbl.Comment != "" {
			b.WriteString(`<p class="desc">` + html.EscapeString(tbl.Comment) + `</p>`)
		}
		b.WriteString(`<table><thead><tr><th>列名</th><th>逻辑名</th><th>数据类型</th><th>规范类型</th><th>约束</th><th>默认值</th><th>注释</th></tr></thead><tbody>`)
		for _, c := range tbl.Columns {
			var tags []string
			if c.PrimaryKey {
				tags = append(tags, `<span class="badge badge-pk">PK</span>`)
			}
			if c.AutoIncrement {
				tags = append(tags, `<span class="badge">AI</span>`)
			}
			if !c.Nullable {
				tags = append(tags, `<span class="badge">NOT NULL</span>`)
			}
			if c.Unique {
				tags = append(tags, `<span class="badge">UNIQUE</span>`)
			}
			defVal := ""
			if c.DefaultValue != nil {
				defVal = *c.DefaultValue
			}
			fmt.Fprintf(&b, `<tr><td><code>%s</code></td><td>%s</td><td><code>%s</code></td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>`,
				html.EscapeString(c.Name),
				html.EscapeString(c.LogicalName),
				html.EscapeString(c.Type),
				html.EscapeString(c.CanonicalType),
				strings.Join(tags, " "),
				html.EscapeString(defVal),
				html.EscapeString(c.Comment),
			)
		}
		b.WriteString(`</tbody></table>`)

		if len(tbl.Indexes) > 0 {
			b.WriteString(`<div class="subhead">索引</div><table><thead><tr><th>索引名</th><th>字段</th><th>唯一</th><th>方法</th><th>条件</th></tr></thead><tbody>`)
			for _, idx := range tbl.Indexes {
				fmt.Fprintf(&b, `<tr><td><code>%s</code></td><td><code>%s</code></td><td>%s</td><td>%s</td><td>%s</td></tr>`,
					html.EscapeString(idx.Name),
					html.EscapeString(strings.Join(idx.Columns, ", ")),
					boolCN(idx.Unique),
					html.EscapeString(idx.Method),
					html.EscapeString(idx.WhereClause),
				)
			}
			b.WriteString(`</tbody></table>`)
		}
		b.WriteString(`</section>`)
	}

	b.WriteString(`</div></body></html>`)
	return []byte(b.String())
}

func renderDictionaryXLSX(title, engine, generatedAt string, schema ErSchema) ([]byte, error) {
	f := excelize.NewFile()
	defer f.Close()

	overviewSheet := "表目录"
	if err := f.SetSheetName("Sheet1", overviewSheet); err != nil {
		return nil, err
	}

	headerStyle, _ := f.NewStyle(&excelize.Style{
		Font: &excelize.Font{Bold: true, Color: "#0F172A"},
		Fill: excelize.Fill{Type: "pattern", Color: []string{"#E2E8F0"}, Pattern: 1},
	})

	_ = f.SetSheetRow(overviewSheet, "A1", &[]any{"模型标题", title, "目标方言", strings.ToUpper(engine), "生成时间", generatedAt})
	_ = f.SetSheetRow(overviewSheet, "A3", &[]any{"序号", "表名", "逻辑名", "列数", "主键", "存储引擎", "注释"})
	_ = f.SetCellStyle(overviewSheet, "A3", "G3", headerStyle)

	for i, tbl := range schema.Tables {
		row := fmt.Sprintf("A%d", i+4)
		_ = f.SetSheetRow(overviewSheet, row, &[]any{
			i + 1,
			tbl.Name,
			tbl.LogicalName,
			len(tbl.Columns),
			strings.Join(tablePKNames(tbl), ", "),
			tbl.Engine,
			tbl.Comment,
		})
	}
	_ = f.SetColWidth(overviewSheet, "B", "G", 22)

	// Relations sheet
	relSheet := "外键关系"
	if _, err := f.NewSheet(relSheet); err != nil {
		return nil, err
	}
	_ = f.SetSheetRow(relSheet, "A1", &[]any{"关系名", "源表", "源列", "基数", "目标表", "目标列", "ON DELETE", "ON UPDATE"})
	_ = f.SetCellStyle(relSheet, "A1", "H1", headerStyle)
	for i, r := range schema.Relations {
		_ = f.SetSheetRow(relSheet, fmt.Sprintf("A%d", i+2), &[]any{
			firstNonEmpty(r.Name, r.ID),
			r.SourceTable,
			strings.Join(r.SourceColumns, ", "),
			r.Cardinality,
			r.TargetTable,
			strings.Join(r.TargetColumns, ", "),
			r.OnDelete,
			r.OnUpdate,
		})
	}
	_ = f.SetColWidth(relSheet, "A", "H", 20)

	// Per-table detail sheets
	usedSheets := map[string]bool{
		strings.ToLower(overviewSheet): true,
		strings.ToLower(relSheet):      true,
	}
	for i, tbl := range schema.Tables {
		sheetName := uniqueExcelSheetName(tbl.Name, i+1, usedSheets)
		if _, err := f.NewSheet(sheetName); err != nil {
			return nil, err
		}
		_ = f.SetSheetRow(sheetName, "A1", &[]any{"表名", tbl.Name, "逻辑名", tbl.LogicalName, "注释", tbl.Comment})
		_ = f.SetSheetRow(sheetName, "A3", &[]any{"列名", "逻辑名", "数据类型", "规范类型", "主键", "自增", "可空", "唯一", "默认值", "注释"})
		_ = f.SetCellStyle(sheetName, "A3", "J3", headerStyle)

		rowIdx := 4
		for _, c := range tbl.Columns {
			defVal := ""
			if c.DefaultValue != nil {
				defVal = *c.DefaultValue
			}
			_ = f.SetSheetRow(sheetName, fmt.Sprintf("A%d", rowIdx), &[]any{
				c.Name,
				c.LogicalName,
				c.Type,
				c.CanonicalType,
				boolCN(c.PrimaryKey),
				boolCN(c.AutoIncrement),
				boolCN(c.Nullable),
				boolCN(c.Unique),
				defVal,
				c.Comment,
			})
			rowIdx++
		}

		if len(tbl.Indexes) > 0 {
			rowIdx++
			_ = f.SetSheetRow(sheetName, fmt.Sprintf("A%d", rowIdx), &[]any{"索引名", "字段", "唯一", "方法", "条件"})
			_ = f.SetCellStyle(sheetName, fmt.Sprintf("A%d", rowIdx), fmt.Sprintf("E%d", rowIdx), headerStyle)
			rowIdx++
			for _, idx := range tbl.Indexes {
				_ = f.SetSheetRow(sheetName, fmt.Sprintf("A%d", rowIdx), &[]any{
					idx.Name,
					strings.Join(idx.Columns, ", "),
					boolCN(idx.Unique),
					idx.Method,
					idx.WhereClause,
				})
				rowIdx++
			}
		}
		_ = f.SetColWidth(sheetName, "A", "J", 18)
	}

	var buf bytes.Buffer
	if err := f.Write(&buf); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func uniqueExcelSheetName(raw string, seq int, used map[string]bool) string {
	replacer := strings.NewReplacer(":", "_", "\\", "_", "/", "_", "?", "_", "*", "_", "[", "_", "]", "_", "'", "_")
	clean := strings.TrimSpace(replacer.Replace(raw))
	if clean == "" {
		clean = fmt.Sprintf("Table_%d", seq)
	}
	clean = trimRunes(clean, 31)
	cand := clean
	for suffix := 2; used[strings.ToLower(cand)]; suffix++ {
		tag := fmt.Sprintf("_%d", suffix)
		cand = trimRunes(clean, 31-utf8.RuneCountInString(tag)) + tag
	}
	used[strings.ToLower(cand)] = true
	return cand
}

func trimRunes(s string, maxRunes int) string {
	if utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	var b strings.Builder
	count := 0
	for _, r := range s {
		if count >= maxRunes {
			break
		}
		b.WriteRune(r)
		count++
	}
	return b.String()
}

func tablePKNames(tbl ErTable) []string {
	var pks []string
	for _, c := range tbl.Columns {
		if c.PrimaryKey {
			pks = append(pks, c.Name)
		}
	}
	return pks
}

func boolCN(v bool) string {
	if v {
		return "是"
	}
	return "否"
}

func mdEsc(s string) string {
	s = strings.ReplaceAll(s, "\r\n", " ")
	s = strings.ReplaceAll(s, "\n", " ")
	s = strings.ReplaceAll(s, "|", `\|`)
	return s
}
