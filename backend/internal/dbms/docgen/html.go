package docgen

import (
	"fmt"
	"html"
	"strings"
)

// RenderHTML renders a self-contained, zero-CDN, zero-script HTML5 document with full @media print A4 support.
// Used for both format="html" (written to disk) and format="pdf" (returned to main process for printToPDF).
func RenderHTML(snap DocumentSnapshot, printMode bool) []byte {
	var b strings.Builder
	b.WriteString(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>` + html.EscapeString(snap.Title) + `</title>
<style>
:root{--bg:#f8fafc;--card:#ffffff;--ink:#0f172a;--muted:#64748b;--border:#e2e8f0;--accent:#2563eb;--soft:#eff6ff;--pk:#fef3c7;--pk-ink:#92400e;--code:#f1f5f9;}
*{box-sizing:border-box;}
body{margin:0;padding:28px 24px;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--ink);line-height:1.6;font-size:13px;}
.container{max-width:1120px;margin:0 auto;}
header{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:22px 26px;margin-bottom:20px;}
h1{margin:0 0 10px;font-size:24px;color:var(--ink);}
.meta{display:flex;flex-wrap:wrap;gap:14px;color:var(--muted);font-size:12.5px;}
.badge{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;font-weight:600;background:var(--soft);color:var(--accent);}
.badge-pk{background:var(--pk);color:var(--pk-ink);}
section{background:var(--card);border:1px solid var(--border);border-radius:10px;padding:18px 22px;margin-bottom:18px;}
h2{margin:0 0 12px;font-size:17px;border-bottom:1px solid var(--border);padding-bottom:7px;color:#1d4ed8;}
h3{margin:16px 0 8px;font-size:15px;color:var(--ink);}
h4{margin:12px 0 6px;font-size:13px;color:#334155;}
p.desc{margin:4px 0 10px;color:var(--muted);}
table{width:100%;border-collapse:collapse;font-size:12.5px;margin-top:6px;table-layout:auto;}
thead{display:table-header-group;}
tr{break-inside:avoid;page-break-inside:avoid;}
th,td{text-align:left;padding:7px 9px;border:1px solid var(--border);vertical-align:top;word-break:break-word;}
th{background:#f1f5f9;font-weight:600;color:#334155;}
tbody tr:nth-child(even) td{background:#fafcff;}
code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;background:var(--code);padding:1px 5px;border-radius:4px;}
pre{margin:8px 0 0;padding:12px 14px;background:var(--code);border:1px solid var(--border);border-radius:6px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;white-space:pre-wrap;word-break:break-word;overflow-x:auto;}
a{color:var(--accent);text-decoration:none;}
a:hover{text-decoration:underline;}
@page{size:A4;margin:14mm;}
@media print{
  body{background:#fff;padding:0;font-size:11.5px;}
  .container{max-width:none;}
  header,section{border-color:#cbd5e1;border-radius:0;box-shadow:none;padding:12px 14px;margin-bottom:12px;}
  .table-block{break-inside:avoid-page;}
}
</style>
</head>
<body>
<div class="container">
<header>
<h1>` + html.EscapeString(snap.Title) + `</h1>
<div class="meta">
<span>生成时间：` + html.EscapeString(snap.GeneratedAt) + `</span>
<span>引擎：<span class="badge">` + html.EscapeString(strings.ToUpper(snap.Engine)) + `</span></span>`)
	if snap.ServerVersion != "" {
		b.WriteString(`<span>版本：` + html.EscapeString(snap.ServerVersion) + `</span>`)
	}
	if snap.ConnectionName != "" {
		b.WriteString(`<span>连接：` + html.EscapeString(snap.ConnectionName) + `</span>`)
	}
	if snap.Database != "" {
		b.WriteString(`<span>数据库：<code>` + html.EscapeString(snap.Database) + `</code></span>`)
	}
	if snap.Schema != "" {
		b.WriteString(`<span>Schema：<code>` + html.EscapeString(snap.Schema) + `</code></span>`)
	}
	fmt.Fprintf(&b, `<span>表：%d</span><span>视图：%d</span><span>函数/过程：%d</span>`, len(snap.Tables), len(snap.Views), len(snap.Routines))
	b.WriteString(`</div></header>`)

	// Section 1: Table Directory
	b.WriteString(`<section><h2>1. 数据表目录</h2>`)
	if len(snap.Tables) == 0 {
		b.WriteString(`<p class="desc">当前范围未包含任何数据表。</p>`)
	} else {
		b.WriteString(`<table><thead><tr><th>#</th><th>表名</th><th>列数</th><th>主键</th><th>注释</th></tr></thead><tbody>`)
		for i, td := range snap.Tables {
			anchor := fmt.Sprintf("tbl-%d", i+1)
			nameCell := `<code>` + html.EscapeString(td.Inspect.Name) + `</code>`
			if !printMode {
				nameCell = fmt.Sprintf(`<a href="#%s">%s</a>`, anchor, nameCell)
			}
			fmt.Fprintf(&b, `<tr><td>%d</td><td>%s</td><td>%d</td><td>%s</td><td>%s</td></tr>`,
				i+1,
				nameCell,
				len(td.Inspect.Columns),
				html.EscapeString(strings.Join(td.Inspect.PrimaryKey, ", ")),
				html.EscapeString(td.Inspect.Comment),
			)
		}
		b.WriteString(`</tbody></table>`)
	}
	b.WriteString(`</section>`)

	// Section 2: Per-table details
	if len(snap.Tables) > 0 {
		b.WriteString(`<section><h2>2. 数据表结构明细</h2>`)
		for i, td := range snap.Tables {
			ti := td.Inspect
			fmt.Fprintf(&b, `<div class="table-block" id="tbl-%d"><h3>2.%d <code>%s</code></h3>`, i+1, i+1, html.EscapeString(ti.Name))
			if strings.TrimSpace(ti.Comment) != "" {
				b.WriteString(`<p class="desc">` + html.EscapeString(ti.Comment) + `</p>`)
			}
			b.WriteString(`<table><thead><tr><th>列名</th><th>数据类型</th><th>主键</th><th>可空</th><th>自增</th><th>默认值</th><th>注释</th></tr></thead><tbody>`)
			for _, c := range ti.Columns {
				pkCell := boolCN(false)
				if isColPK(ti, c) {
					pkCell = `<span class="badge badge-pk">PK</span>`
				}
				fmt.Fprintf(&b, `<tr><td><code>%s</code></td><td><code>%s</code></td><td>%s</td><td>%s</td><td>%s</td><td>%s</td><td>%s</td></tr>`,
					html.EscapeString(c.Name),
					html.EscapeString(c.Type),
					pkCell,
					boolCN(c.Nullable),
					boolCN(c.AutoIncrement),
					html.EscapeString(columnDefaultStr(c.DefaultValue)),
					html.EscapeString(c.Comment),
				)
			}
			b.WriteString(`</tbody></table>`)

			if snap.IncludeIndexes && len(ti.Indexes) > 0 {
				b.WriteString(`<h4>索引</h4><table><thead><tr><th>索引名</th><th>字段</th><th>唯一</th><th>类型</th><th>条件</th></tr></thead><tbody>`)
				for _, idx := range ti.Indexes {
					fmt.Fprintf(&b, `<tr><td><code>%s</code></td><td><code>%s</code></td><td>%s</td><td>%s</td><td>%s</td></tr>`,
						html.EscapeString(idx.Name),
						html.EscapeString(strings.Join(idx.Columns, ", ")),
						boolCN(idx.Unique),
						html.EscapeString(firstNonEmpty(idx.Method, "-")),
						html.EscapeString(idx.WhereClause),
					)
				}
				b.WriteString(`</tbody></table>`)
			}

			if snap.IncludeForeignKeys && len(ti.ForeignKeys) > 0 {
				b.WriteString(`<h4>外键约束</h4><table><thead><tr><th>约束名</th><th>本表列</th><th>参照表</th><th>参照列</th><th>ON DELETE</th><th>ON UPDATE</th></tr></thead><tbody>`)
				for _, fk := range ti.ForeignKeys {
					fmt.Fprintf(&b, `<tr><td><code>%s</code></td><td><code>%s</code></td><td><code>%s</code></td><td><code>%s</code></td><td>%s</td><td>%s</td></tr>`,
						html.EscapeString(fk.Name),
						html.EscapeString(strings.Join(fk.Columns, ", ")),
						html.EscapeString(fk.RefTable),
						html.EscapeString(strings.Join(fk.RefColumns, ", ")),
						html.EscapeString(firstNonEmpty(fk.OnDelete, "-")),
						html.EscapeString(firstNonEmpty(fk.OnUpdate, "-")),
					)
				}
				b.WriteString(`</tbody></table>`)
			}

			if snap.IncludeTriggers && len(ti.Triggers) > 0 {
				b.WriteString(`<h4>触发器</h4>`)
				for _, tr := range ti.Triggers {
					fmt.Fprintf(&b, `<p class="desc"><code>%s</code> (%s %s)</p><pre>%s</pre>`,
						html.EscapeString(tr.Name),
						html.EscapeString(tr.Timing),
						html.EscapeString(tr.Event),
						html.EscapeString(strings.TrimSpace(tr.Statement)),
					)
				}
			}

			if snap.IncludeSampleRows && len(td.SampleColumns) > 0 && len(td.SampleRows) > 0 {
				fmt.Fprintf(&b, `<h4>数据样例（前 %d 行）</h4><table><thead><tr>`, len(td.SampleRows))
				for _, col := range td.SampleColumns {
					b.WriteString(`<th>` + html.EscapeString(col) + `</th>`)
				}
				b.WriteString(`</tr></thead><tbody>`)
				for _, r := range td.SampleRows {
					b.WriteString(`<tr>`)
					for j := range td.SampleColumns {
						cell := ""
						if j < len(r) {
							cell = r[j]
						}
						b.WriteString(`<td>` + html.EscapeString(cell) + `</td>`)
					}
					b.WriteString(`</tr>`)
				}
				b.WriteString(`</tbody></table>`)
			}
			b.WriteString(`</div>`)
		}
		b.WriteString(`</section>`)
	}

	if len(snap.Views) > 0 {
		b.WriteString(`<section><h2>3. 视图定义</h2>`)
		for i, vw := range snap.Views {
			fmt.Fprintf(&b, `<h3>3.%d <code>%s</code> <span class="badge">%s</span></h3><pre>%s</pre>`,
				i+1, html.EscapeString(vw.Name), html.EscapeString(vw.Kind), html.EscapeString(vw.DDL))
		}
		b.WriteString(`</section>`)
	}

	if len(snap.Routines) > 0 {
		b.WriteString(`<section><h2>4. 函数与存储过程</h2>`)
		for i, rt := range snap.Routines {
			fmt.Fprintf(&b, `<h3>4.%d <code>%s</code> <span class="badge">%s</span></h3><pre>%s</pre>`,
				i+1, html.EscapeString(rt.Name), html.EscapeString(rt.Kind), html.EscapeString(rt.DDL))
		}
		b.WriteString(`</section>`)
	}

	b.WriteString(`</div></body></html>`)
	return []byte(b.String())
}
