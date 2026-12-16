package docgen

import (
	"archive/zip"
	"bytes"
	"encoding/xml"
	"fmt"
	"strconv"
	"strings"
)

// RenderDOCX generates a standards-compliant OOXML Word (.docx) document using pure Go stdlib archive/zip + encoding/xml.
func RenderDOCX(snap DocumentSnapshot) ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)

	writePart := func(name string, content []byte) error {
		w, err := zw.Create(name)
		if err != nil {
			return err
		}
		_, err = w.Write(content)
		return err
	}

	if err := writePart("[Content_Types].xml", []byte(docxContentTypesXML)); err != nil {
		return nil, err
	}
	if err := writePart("_rels/.rels", []byte(docxRootRelsXML)); err != nil {
		return nil, err
	}
	if err := writePart("word/_rels/document.xml.rels", []byte(docxDocRelsXML)); err != nil {
		return nil, err
	}
	if err := writePart("word/styles.xml", []byte(docxStylesXML)); err != nil {
		return nil, err
	}
	if err := writePart("word/document.xml", buildDocxDocumentXML(snap)); err != nil {
		return nil, err
	}

	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

const docxContentTypesXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
  <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
</Types>`

const docxRootRelsXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`

const docxDocRelsXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`

const docxStylesXML = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:docDefaults>
    <w:rPrDefault>
      <w:rPr>
        <w:rFonts w:ascii="Segoe UI" w:hAnsi="Segoe UI" w:eastAsia="Microsoft YaHei" w:cs="Segoe UI"/>
        <w:sz w:val="20"/>
        <w:szCs w:val="20"/>
        <w:color w:val="1E293B"/>
      </w:rPr>
    </w:rPrDefault>
    <w:pPrDefault>
      <w:pPr>
        <w:spacing w:after="100" w:line="276" w:lineRule="auto"/>
      </w:pPr>
    </w:pPrDefault>
  </w:docDefaults>
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal">
    <w:name w:val="Normal"/>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Title">
    <w:name w:val="Title"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:spacing w:before="120" w:after="180"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="40"/><w:szCs w:val="40"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading1">
    <w:name w:val="heading 1"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="280" w:after="120"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="30"/><w:szCs w:val="30"/><w:color w:val="1D4ED8"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading2">
    <w:name w:val="heading 2"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="220" w:after="80"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="25"/><w:szCs w:val="25"/><w:color w:val="0F172A"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="Heading3">
    <w:name w:val="heading 3"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr><w:keepNext/><w:spacing w:before="160" w:after="60"/></w:pPr>
    <w:rPr><w:b/><w:sz w:val="21"/><w:szCs w:val="21"/><w:color w:val="334155"/></w:rPr>
  </w:style>
  <w:style w:type="paragraph" w:styleId="CodeBlock">
    <w:name w:val="Code Block"/>
    <w:basedOn w:val="Normal"/>
    <w:pPr>
      <w:shd w:val="clear" w:color="auto" w:fill="F1F5F9"/>
      <w:spacing w:before="60" w:after="100" w:line="240" w:lineRule="auto"/>
      <w:ind w:left="140" w:right="140"/>
    </w:pPr>
    <w:rPr>
      <w:rFonts w:ascii="Consolas" w:hAnsi="Consolas" w:eastAsia="Microsoft YaHei" w:cs="Consolas"/>
      <w:sz w:val="18"/>
      <w:szCs w:val="18"/>
      <w:color w:val="0F172A"/>
    </w:rPr>
  </w:style>
  <w:style w:type="table" w:styleId="TableGrid">
    <w:name w:val="Table Grid"/>
    <w:tblPr>
      <w:tblBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="CBD5E1"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
        <w:insideV w:val="single" w:sz="4" w:space="0" w:color="E2E8F0"/>
      </w:tblBorders>
      <w:tblCellMar>
        <w:top w:w="70" w:type="dxa"/>
        <w:left w:w="100" w:type="dxa"/>
        <w:bottom w:w="70" w:type="dxa"/>
        <w:right w:w="100" w:type="dxa"/>
      </w:tblCellMar>
    </w:tblPr>
  </w:style>
</w:styles>`

func xmlEsc(s string) string {
	cleaned := stripInvalidXML10Chars(s)
	var b bytes.Buffer
	_ = xml.EscapeText(&b, []byte(cleaned))
	return b.String()
}

func stripInvalidXML10Chars(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if r == 0x09 || r == 0x0A || r == 0x0D ||
			(r >= 0x20 && r <= 0xD7FF) ||
			(r >= 0xE000 && r <= 0xFFFD) ||
			(r >= 0x10000 && r <= 0x10FFFF) {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func docxParagraph(styleID, text string) string {
	var b strings.Builder
	b.WriteString("<w:p>")
	if styleID != "" {
		fmt.Fprintf(&b, `<w:pPr><w:pStyle w:val="%s"/></w:pPr>`, styleID)
	}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	for i, line := range lines {
		if i > 0 {
			b.WriteString("<w:r><w:br/></w:r>")
		}
		fmt.Fprintf(&b, `<w:r><w:t xml:space="preserve">%s</w:t></w:r>`, xmlEsc(line))
	}
	b.WriteString("</w:p>\n")
	return b.String()
}

func docxTable(headers []string, rows [][]string) string {
	var b strings.Builder
	b.WriteString(`<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="9600" w:type="dxa"/></w:tblPr>`)
	// Header row
	if len(headers) > 0 {
		b.WriteString("<w:tr><w:trPr><w:tblHeader/></w:trPr>")
		for _, h := range headers {
			fmt.Fprintf(&b, `<w:tc><w:tcPr><w:shd w:val="clear" w:color="auto" w:fill="E2E8F0"/></w:tcPr><w:p><w:pPr><w:spacing w:after="40"/></w:pPr><w:r><w:rPr><w:b/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve">%s</w:t></w:r></w:p></w:tc>`, xmlEsc(h))
		}
		b.WriteString("</w:tr>")
	}
	// Body rows
	for _, r := range rows {
		b.WriteString("<w:tr>")
		for i := range headers {
			val := ""
			if i < len(r) {
				val = r[i]
			}
			fmt.Fprintf(&b, `<w:tc><w:p><w:pPr><w:spacing w:after="40"/></w:pPr><w:r><w:rPr><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve">%s</w:t></w:r></w:p></w:tc>`, xmlEsc(val))
		}
		b.WriteString("</w:tr>")
	}
	b.WriteString("</w:tbl>\n")
	return b.String()
}

func buildDocxDocumentXML(snap DocumentSnapshot) []byte {
	var b strings.Builder
	b.WriteString(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` + "\n")
	b.WriteString(`<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` + "\n")

	// Title & Metadata
	b.WriteString(docxParagraph("Title", snap.Title))
	metaRows := [][]string{
		{"生成时间", snap.GeneratedAt},
		{"数据库引擎", strings.ToUpper(snap.Engine)},
		{"服务版本", firstNonEmpty(snap.ServerVersion, "-")},
		{"连接名称", firstNonEmpty(snap.ConnectionName, "-")},
		{"数据库 / Schema", strings.Trim(snap.Database+" / "+snap.Schema, " /")},
		{"对象统计", fmt.Sprintf("表 %d 张，视图 %d 个，函数/存储过程 %d 个", len(snap.Tables), len(snap.Views), len(snap.Routines))},
	}
	b.WriteString(docxTable([]string{"属性", "值"}, metaRows))

	// Section 1: Table Directory
	b.WriteString(docxParagraph("Heading1", "1. 数据表目录"))
	dirRows := make([][]string, 0, len(snap.Tables))
	for i, td := range snap.Tables {
		dirRows = append(dirRows, []string{
			strconv.Itoa(i + 1),
			td.Inspect.Name,
			strconv.Itoa(len(td.Inspect.Columns)),
			strings.Join(td.Inspect.PrimaryKey, ", "),
			td.Inspect.Comment,
		})
	}
	if len(dirRows) == 0 {
		b.WriteString(docxParagraph("Normal", "当前范围未包含任何数据表。"))
	} else {
		b.WriteString(docxTable([]string{"序号", "表名", "列数", "主键", "注释"}, dirRows))
	}

	// Section 2: Per-table Structure Details
	b.WriteString(docxParagraph("Heading1", "2. 数据表结构明细"))
	for i, td := range snap.Tables {
		ti := td.Inspect
		b.WriteString(docxParagraph("Heading2", fmt.Sprintf("2.%d %s", i+1, ti.Name)))
		if strings.TrimSpace(ti.Comment) != "" {
			b.WriteString(docxParagraph("Normal", "说明："+ti.Comment))
		}
		colRows := make([][]string, 0, len(ti.Columns))
		for _, c := range ti.Columns {
			colRows = append(colRows, []string{
				c.Name,
				c.Type,
				boolCN(isColPK(ti, c)),
				boolCN(c.Nullable),
				boolCN(c.AutoIncrement),
				columnDefaultStr(c.DefaultValue),
				c.Comment,
			})
		}
		b.WriteString(docxTable([]string{"列名", "数据类型", "主键", "可空", "自增", "默认值", "注释"}, colRows))

		if snap.IncludeIndexes && len(ti.Indexes) > 0 {
			b.WriteString(docxParagraph("Heading3", "索引"))
			idxRows := make([][]string, 0, len(ti.Indexes))
			for _, idx := range ti.Indexes {
				idxRows = append(idxRows, []string{
					idx.Name,
					strings.Join(idx.Columns, ", "),
					boolCN(idx.Unique),
					firstNonEmpty(idx.Method, "-"),
				})
			}
			b.WriteString(docxTable([]string{"索引名", "字段", "唯一", "类型"}, idxRows))
		}

		if snap.IncludeForeignKeys && len(ti.ForeignKeys) > 0 {
			b.WriteString(docxParagraph("Heading3", "外键约束"))
			fkRows := make([][]string, 0, len(ti.ForeignKeys))
			for _, fk := range ti.ForeignKeys {
				fkRows = append(fkRows, []string{
					fk.Name,
					strings.Join(fk.Columns, ", "),
					fk.RefTable,
					strings.Join(fk.RefColumns, ", "),
					firstNonEmpty(fk.OnDelete, "-"),
					firstNonEmpty(fk.OnUpdate, "-"),
				})
			}
			b.WriteString(docxTable([]string{"约束名", "本表列", "参照表", "参照列", "ON DELETE", "ON UPDATE"}, fkRows))
		}

		if snap.IncludeTriggers && len(ti.Triggers) > 0 {
			b.WriteString(docxParagraph("Heading3", "触发器"))
			trRows := make([][]string, 0, len(ti.Triggers))
			for _, tr := range ti.Triggers {
				trRows = append(trRows, []string{
					tr.Name,
					firstNonEmpty(tr.Timing, "-"),
					firstNonEmpty(tr.Event, "-"),
					tr.Statement,
				})
			}
			b.WriteString(docxTable([]string{"触发器名", "时机", "事件", "定义"}, trRows))
		}

		if snap.IncludeSampleRows && len(td.SampleColumns) > 0 && len(td.SampleRows) > 0 {
			b.WriteString(docxParagraph("Heading3", fmt.Sprintf("数据样例（前 %d 行）", len(td.SampleRows))))
			b.WriteString(docxTable(td.SampleColumns, td.SampleRows))
		}
	}

	// Section 3: Views
	if len(snap.Views) > 0 {
		b.WriteString(docxParagraph("Heading1", "3. 视图定义"))
		for i, vw := range snap.Views {
			b.WriteString(docxParagraph("Heading2", fmt.Sprintf("3.%d %s (%s)", i+1, vw.Name, vw.Kind)))
			if vw.DDL != "" {
				b.WriteString(docxParagraph("CodeBlock", vw.DDL))
			}
		}
	}

	// Section 4: Routines
	if len(snap.Routines) > 0 {
		b.WriteString(docxParagraph("Heading1", "4. 函数与存储过程"))
		for i, rt := range snap.Routines {
			b.WriteString(docxParagraph("Heading2", fmt.Sprintf("4.%d %s (%s)", i+1, rt.Name, rt.Kind)))
			if rt.DDL != "" {
				b.WriteString(docxParagraph("CodeBlock", rt.DDL))
			}
		}
	}

	// A4 page setup
	b.WriteString(`<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr>`)
	b.WriteString("</w:body></w:document>\n")
	return []byte(b.String())
}
