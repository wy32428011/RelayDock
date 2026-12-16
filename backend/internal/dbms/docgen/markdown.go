package docgen

import (
	"fmt"
	"strings"
)

// RenderMarkdown renders a clean GFM Markdown database documentation file.
func RenderMarkdown(snap DocumentSnapshot) []byte {
	var b strings.Builder

	fmt.Fprintf(&b, "# %s\n\n", snap.Title)
	fmt.Fprintf(&b, "- 生成时间：%s\n", snap.GeneratedAt)
	fmt.Fprintf(&b, "- 数据库引擎：%s\n", strings.ToUpper(snap.Engine))
	if snap.ServerVersion != "" {
		fmt.Fprintf(&b, "- 服务版本：%s\n", snap.ServerVersion)
	}
	if snap.ConnectionName != "" {
		fmt.Fprintf(&b, "- 连接名称：%s\n", snap.ConnectionName)
	}
	if snap.Database != "" {
		fmt.Fprintf(&b, "- 数据库：`%s`\n", snap.Database)
	}
	if snap.Schema != "" {
		fmt.Fprintf(&b, "- Schema：`%s`\n", snap.Schema)
	}
	fmt.Fprintf(&b, "- 对象统计：表 %d 张，视图 %d 个，函数/存储过程 %d 个\n", len(snap.Tables), len(snap.Views), len(snap.Routines))

	b.WriteString("\n## 1. 数据表目录\n\n")
	if len(snap.Tables) == 0 {
		b.WriteString("_当前范围未包含任何数据表。_\n")
	} else {
		b.WriteString("| 序号 | 表名 | 列数 | 主键 | 注释 |\n")
		b.WriteString("| ---: | --- | ---: | --- | --- |\n")
		for i, td := range snap.Tables {
			fmt.Fprintf(&b, "| %d | `%s` | %d | %s | %s |\n",
				i+1,
				mdEsc(td.Inspect.Name),
				len(td.Inspect.Columns),
				mdEsc(strings.Join(td.Inspect.PrimaryKey, ", ")),
				mdEsc(td.Inspect.Comment),
			)
		}
	}

	b.WriteString("\n## 2. 数据表结构明细\n")
	for i, td := range snap.Tables {
		ti := td.Inspect
		fmt.Fprintf(&b, "\n### 2.%d %s\n\n", i+1, ti.Name)
		if strings.TrimSpace(ti.Comment) != "" {
			fmt.Fprintf(&b, "> %s\n\n", strings.ReplaceAll(ti.Comment, "\n", "\n> "))
		}
		b.WriteString("| 列名 | 数据类型 | 主键 | 可空 | 自增 | 默认值 | 注释 |\n")
		b.WriteString("| --- | --- | :---: | :---: | :---: | --- | --- |\n")
		for _, c := range ti.Columns {
			fmt.Fprintf(&b, "| `%s` | `%s` | %s | %s | %s | %s | %s |\n",
				mdEsc(c.Name),
				mdEsc(c.Type),
				boolCN(isColPK(ti, c)),
				boolCN(c.Nullable),
				boolCN(c.AutoIncrement),
				mdEsc(columnDefaultStr(c.DefaultValue)),
				mdEsc(c.Comment),
			)
		}

		if snap.IncludeIndexes && len(ti.Indexes) > 0 {
			b.WriteString("\n**索引**\n\n")
			b.WriteString("| 索引名 | 字段 | 唯一 | 类型 | 条件 |\n")
			b.WriteString("| --- | --- | :---: | --- | --- |\n")
			for _, idx := range ti.Indexes {
				fmt.Fprintf(&b, "| `%s` | `%s` | %s | %s | %s |\n",
					mdEsc(idx.Name),
					mdEsc(strings.Join(idx.Columns, ", ")),
					boolCN(idx.Unique),
					mdEsc(firstNonEmpty(idx.Method, "-")),
					mdEsc(idx.WhereClause),
				)
			}
		}

		if snap.IncludeForeignKeys && len(ti.ForeignKeys) > 0 {
			b.WriteString("\n**外键约束**\n\n")
			b.WriteString("| 约束名 | 本表列 | 参照表 | 参照列 | ON DELETE | ON UPDATE |\n")
			b.WriteString("| --- | --- | --- | --- | --- | --- |\n")
			for _, fk := range ti.ForeignKeys {
				fmt.Fprintf(&b, "| `%s` | `%s` | `%s` | `%s` | %s | %s |\n",
					mdEsc(fk.Name),
					mdEsc(strings.Join(fk.Columns, ", ")),
					mdEsc(fk.RefTable),
					mdEsc(strings.Join(fk.RefColumns, ", ")),
					mdEsc(firstNonEmpty(fk.OnDelete, "-")),
					mdEsc(firstNonEmpty(fk.OnUpdate, "-")),
				)
			}
		}

		if snap.IncludeTriggers && len(ti.Triggers) > 0 {
			b.WriteString("\n**触发器**\n\n")
			for _, tr := range ti.Triggers {
				fmt.Fprintf(&b, "- `%s` (%s %s)\n\n```sql\n%s\n```\n",
					mdEsc(tr.Name),
					firstNonEmpty(tr.Timing, "TRIGGER"),
					tr.Event,
					strings.TrimSpace(tr.Statement),
				)
			}
		}

		if snap.IncludeSampleRows && len(td.SampleColumns) > 0 && len(td.SampleRows) > 0 {
			fmt.Fprintf(&b, "\n**数据样例（前 %d 行）**\n\n", len(td.SampleRows))
			hdrs := make([]string, len(td.SampleColumns))
			seps := make([]string, len(td.SampleColumns))
			for j, col := range td.SampleColumns {
				hdrs[j] = mdEsc(col)
				seps[j] = "---"
			}
			fmt.Fprintf(&b, "| %s |\n| %s |\n", strings.Join(hdrs, " | "), strings.Join(seps, " | "))
			for _, r := range td.SampleRows {
				cells := make([]string, len(td.SampleColumns))
				for j := range td.SampleColumns {
					if j < len(r) {
						cells[j] = mdEsc(r[j])
					}
				}
				fmt.Fprintf(&b, "| %s |\n", strings.Join(cells, " | "))
			}
		}
	}

	if len(snap.Views) > 0 {
		b.WriteString("\n## 3. 视图定义\n")
		for i, vw := range snap.Views {
			fmt.Fprintf(&b, "\n### 3.%d %s (%s)\n\n```sql\n%s\n```\n", i+1, vw.Name, vw.Kind, vw.DDL)
		}
	}

	if len(snap.Routines) > 0 {
		b.WriteString("\n## 4. 函数与存储过程\n")
		for i, rt := range snap.Routines {
			fmt.Fprintf(&b, "\n### 4.%d %s (%s)\n\n```sql\n%s\n```\n", i+1, rt.Name, rt.Kind, rt.DDL)
		}
	}

	return []byte(b.String())
}

func mdEsc(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "|", `\|`)
	s = strings.ReplaceAll(s, "\r\n", "<br>")
	s = strings.ReplaceAll(s, "\n", "<br>")
	s = strings.ReplaceAll(s, "\r", "<br>")
	return s
}
