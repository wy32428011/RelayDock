package modeler

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const maxSQLImportBytes = 32 * 1024 * 1024 // 32 MiB

// ReverseFromSQL parses CREATE TABLE / PRIMARY KEY / FOREIGN KEY / CREATE [UNIQUE] INDEX /
// ALTER TABLE / COMMENT ON DDL statements from sqlText or an authorized fileToken (<= 32 MiB
// via os.OpenRoot), builds an ER model with initial Kahn-ordered 2D grid coordinates, saves it,
// and returns ReverseResult.
func (s *Service) ReverseFromSQL(ctx context.Context, params ReverseFromSQLParams) (ReverseResult, error) {
	targetEngine := strings.ToLower(strings.TrimSpace(params.TargetEngine))
	if targetEngine == "" {
		targetEngine = "mysql"
	}
	if !isSupportedSQLEngine(targetEngine) {
		return ReverseResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQL 逆向解析仅支持关系型 SQL 方言（MySQL/MariaDB/PostgreSQL/SQLite/MSSQL/Oracle）")
	}
	modelName := strings.TrimSpace(params.Name)
	if modelName == "" {
		return ReverseResult{}, rpc.Error("BAD_PARAMS", "从 SQL 逆向建模需要提供模型名称 name")
	}

	sqlText := params.SQLText
	if strings.TrimSpace(params.FileToken) != "" {
		raw, err := readSQLFileRootBounded(params.FileToken, maxSQLImportBytes)
		if err != nil {
			return ReverseResult{}, err
		}
		sqlText = string(raw)
	}
	if strings.TrimSpace(sqlText) == "" {
		return ReverseResult{}, rpc.Error("BAD_PARAMS", "请提供需要解析的 SQL DDL 文本或 SQL 文件")
	}

	inspected, warnings := ParseDDLToTables(targetEngine, sqlText)
	if len(inspected) == 0 {
		return ReverseResult{}, rpc.Error("BAD_PARAMS", "未能从输入 SQL 中解析出有效的 CREATE TABLE 语句")
	}

	schema, topoWarns := inspectedTablesToErSchema("", "", inspected)
	warnings = append(warnings, topoWarns...)
	diagram := buildGridDiagram(schema)

	modelType := strings.ToLower(strings.TrimSpace(params.ModelType))
	if modelType == "" {
		modelType = state.DbModelTypePhysical
	}

	saved, err := s.Save(ctx, SaveParams{
		Model: ModelDraft{
			Name:         modelName,
			ModelType:    modelType,
			TargetEngine: targetEngine,
			Description:  fmt.Sprintf("由 %s SQL DDL 静态解析生成", strings.ToUpper(targetEngine)),
			Schema:       schema,
			Diagram:      &diagram,
		},
	})
	if err != nil {
		return ReverseResult{}, err
	}
	if warnings == nil {
		warnings = []string{}
	}
	return ReverseResult{
		Model:         saved,
		TableCount:    len(saved.Schema.Tables),
		RelationCount: len(saved.Schema.Relations),
		Warnings:      warnings,
	}, nil
}

func readSQLFileRootBounded(filePath string, limit int64) ([]byte, error) {
	clean := filepath.Clean(strings.TrimSpace(filePath))
	if clean == "" || !filepath.IsAbs(clean) {
		return nil, rpc.Error("BAD_PARAMS", "SQL 文件路径必须为有效绝对路径")
	}
	dir, leaf := filepath.Split(clean)
	if dir == "" || leaf == "" || leaf == "." || leaf == ".." {
		return nil, rpc.Error("BAD_PARAMS", "SQL 文件路径无效")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, rpc.Error("BAD_PARAMS", "无法打开 SQL 文件所在目录")
	}
	defer root.Close()

	info, err := root.Lstat(leaf)
	if err != nil || !info.Mode().IsRegular() {
		return nil, rpc.Error("BAD_PARAMS", "指定的 SQL 文件不存在或不是常规文件")
	}
	if info.Size() > limit {
		return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("SQL 文件大小超过上限（最大 %d MiB）", limit/(1024*1024)))
	}
	f, err := root.Open(leaf)
	if err != nil {
		return nil, rpc.Error("BAD_PARAMS", "无法读取指定的 SQL 文件")
	}
	defer f.Close()

	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, rpc.Error("INTERNAL", "读取 SQL 文件失败："+err.Error())
	}
	if int64(len(data)) > limit {
		return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("SQL 文件大小超过上限（最大 %d MiB）", limit/(1024*1024)))
	}
	// Strip UTF-8 BOM if present
	if len(data) >= 3 && data[0] == 0xEF && data[1] == 0xBB && data[2] == 0xBF {
		data = data[3:]
	}
	return data, nil
}

// ParseDDLToTables parses lightweight multi-dialect SQL DDL statements into []driver.TableInspect.
// Exported for direct unit testing.
func ParseDDLToTables(dialect, sqlText string) ([]driver.TableInspect, []string) {
	stmts := sqlutil.Split(dialect, sqlText)
	tables := make([]*driver.TableInspect, 0)
	byName := make(map[string]*driver.TableInspect)
	var warnings []string

	for _, st := range stmts {
		toks := sqlutil.SignificantTokens(dialect, st.Text)
		if len(toks) < 3 {
			continue
		}
		w0 := strings.ToUpper(toks[0].Text)
		switch w0 {
		case "CREATE":
			if tbl, ok, warn := parseCreateTable(toks); ok {
				k := strings.ToLower(tbl.Name)
				if _, exists := byName[k]; exists {
					warnings = append(warnings, fmt.Sprintf("检测到重复的 CREATE TABLE %s，已以后续定义为准", tbl.Name))
					for i := range tables {
						if strings.EqualFold(tables[i].Name, tbl.Name) {
							tables[i] = tbl
							break
						}
					}
				} else {
					tables = append(tables, tbl)
				}
				byName[k] = tbl
				if warn != "" {
					warnings = append(warnings, warn)
				}
			} else if tblName, idx, ok := parseCreateIndex(toks); ok {
				if tbl, exists := byName[strings.ToLower(tblName)]; exists {
					tbl.Indexes = append(tbl.Indexes, idx)
				} else {
					warnings = append(warnings, fmt.Sprintf("索引 %s 引用了未定义的表 %s，已忽略", idx.Name, tblName))
				}
			}
		case "ALTER":
			parseAlterTable(toks, byName, &warnings)
		case "COMMENT":
			parseCommentOn(toks, byName)
		}
	}

	out := make([]driver.TableInspect, 0, len(tables))
	for _, t := range tables {
		// Sync column PrimaryKey flags from table PrimaryKey list.
		if len(t.PrimaryKey) > 0 {
			pkMap := make(map[string]bool, len(t.PrimaryKey))
			for _, pk := range t.PrimaryKey {
				pkMap[strings.ToLower(pk)] = true
			}
			for i := range t.Columns {
				if pkMap[strings.ToLower(t.Columns[i].Name)] {
					t.Columns[i].PrimaryKey = true
					t.Columns[i].Nullable = false
				}
			}
		} else {
			for _, c := range t.Columns {
				if c.PrimaryKey {
					t.PrimaryKey = append(t.PrimaryKey, c.Name)
				}
			}
		}
		out = append(out, *t)
	}
	return out, warnings
}

func parseCreateTable(toks []sqlutil.Token) (*driver.TableInspect, bool, string) {
	i := 1
	// Skip optional modifiers: TEMP, TEMPORARY, GLOBAL, LOCAL, UNLOGGED, EXTERNAL, OR REPLACE
	for i < len(toks) {
		up := strings.ToUpper(toks[i].Text)
		if up == "TEMP" || up == "TEMPORARY" || up == "GLOBAL" || up == "LOCAL" || up == "UNLOGGED" || up == "OR" || up == "REPLACE" {
			i++
			continue
		}
		break
	}
	if i >= len(toks) || !strings.EqualFold(toks[i].Text, "TABLE") {
		return nil, false, ""
	}
	i++
	// Skip IF NOT EXISTS
	if i+2 < len(toks) && strings.EqualFold(toks[i].Text, "IF") && strings.EqualFold(toks[i+1].Text, "NOT") && strings.EqualFold(toks[i+2].Text, "EXISTS") {
		i += 3
	}
	schemaName, tableName, nextIdx := readQualifiedName(toks, i)
	if tableName == "" {
		return nil, false, ""
	}
	i = nextIdx
	// Expect '('
	if i >= len(toks) || toks[i].Text != "(" {
		return nil, false, ""
	}
	bodyEnd := findMatchingParen(toks, i)
	if bodyEnd < 0 {
		return nil, false, ""
	}
	bodyToks := toks[i+1 : bodyEnd]
	tailToks := toks[bodyEnd+1:]

	tbl := &driver.TableInspect{
		Schema: schemaName,
		Name:   tableName,
		Kind:   "table",
	}

	items := splitTopLevelComma(bodyToks)
	for _, item := range items {
		if len(item) == 0 {
			continue
		}
		parseTableBodyItem(tbl, item)
	}

	parseTableTailOptions(tbl, tailToks)
	return tbl, true, ""
}

func parseTableBodyItem(tbl *driver.TableInspect, toks []sqlutil.Token) {
	if len(toks) == 0 {
		return
	}
	first := strings.ToUpper(toks[0].Text)
	// Check table-level constraints first
	switch first {
	case "CONSTRAINT":
		parseTableConstraint(tbl, toks)
		return
	case "PRIMARY":
		if len(toks) >= 2 && strings.EqualFold(toks[1].Text, "KEY") {
			parseTableConstraint(tbl, toks)
			return
		}
	case "FOREIGN":
		if len(toks) >= 2 && strings.EqualFold(toks[1].Text, "KEY") {
			parseTableConstraint(tbl, toks)
			return
		}
	case "UNIQUE":
		parseTableConstraint(tbl, toks)
		return
	case "CHECK":
		parseTableConstraint(tbl, toks)
		return
	case "INDEX", "KEY", "FULLTEXT", "SPATIAL":
		// MySQL inline KEY / INDEX definition (not a column named "key" followed by a data type)
		if first == "INDEX" || first == "FULLTEXT" || first == "SPATIAL" || looksLikeMySQLKeyConstraint(toks) {
			parseTableConstraint(tbl, toks)
			return
		}
	}
	parseColumnDefinition(tbl, toks)
}

func looksLikeMySQLKeyConstraint(toks []sqlutil.Token) bool {
	// KEY (col) or KEY idx_name (col) or KEY idx_name USING BTREE (col)
	// vs column definition: key VARCHAR(64) NOT NULL
	if len(toks) < 2 {
		return false
	}
	if toks[1].Text == "(" {
		return true
	}
	if len(toks) >= 3 && toks[2].Text == "(" {
		// Distinguish "KEY idx_name (col)" from "key VARCHAR(64)"
		up1 := strings.ToUpper(toks[1].Text)
		if isCommonSQLTypeKeyword(up1) {
			return false
		}
		return true
	}
	if len(toks) >= 5 && strings.EqualFold(toks[2].Text, "USING") {
		return true
	}
	return false
}

func isCommonSQLTypeKeyword(up string) bool {
	switch up {
	case "INT", "INTEGER", "BIGINT", "SMALLINT", "TINYINT", "MEDIUMINT",
		"VARCHAR", "VARCHAR2", "NVARCHAR", "CHAR", "NCHAR", "TEXT", "LONGTEXT", "MEDIUMTEXT", "TINYTEXT", "CLOB", "NCLOB",
		"DECIMAL", "NUMERIC", "NUMBER", "FLOAT", "DOUBLE", "REAL", "BIT", "BOOL", "BOOLEAN",
		"DATE", "TIME", "DATETIME", "DATETIME2", "TIMESTAMP", "TIMESTAMPTZ", "YEAR",
		"BLOB", "LONGBLOB", "BYTEA", "BINARY", "VARBINARY", "JSON", "JSONB", "UUID", "UNIQUEIDENTIFIER", "ENUM", "SET", "SERIAL", "BIGSERIAL":
		return true
	default:
		return false
	}
}

func parseTableConstraint(tbl *driver.TableInspect, toks []sqlutil.Token) {
	i := 0
	constraintName := ""
	if i < len(toks) && strings.EqualFold(toks[i].Text, "CONSTRAINT") {
		i++
		if i < len(toks) {
			constraintName = unquoteSQLIdent(toks[i].Text)
			i++
		}
	}
	if i >= len(toks) {
		return
	}
	kw := strings.ToUpper(toks[i].Text)
	switch kw {
	case "PRIMARY":
		// PRIMARY KEY [CLUSTERED|NONCLUSTERED] (col1, col2)
		i++
		if i < len(toks) && strings.EqualFold(toks[i].Text, "KEY") {
			i++
		}
		for i < len(toks) && toks[i].Text != "(" {
			i++
		}
		if i < len(toks) && toks[i].Text == "(" {
			end := findMatchingParen(toks, i)
			if end > i {
				cols := parseColumnNameList(toks[i+1 : end])
				tbl.PrimaryKey = cols
			}
		}

	case "UNIQUE":
		i++
		if i < len(toks) && (strings.EqualFold(toks[i].Text, "KEY") || strings.EqualFold(toks[i].Text, "INDEX")) {
			i++
		}
		idxName := constraintName
		if i < len(toks) && toks[i].Text != "(" && !strings.EqualFold(toks[i].Text, "USING") {
			idxName = unquoteSQLIdent(toks[i].Text)
			i++
		}
		for i < len(toks) && toks[i].Text != "(" {
			i++
		}
		if i < len(toks) && toks[i].Text == "(" {
			end := findMatchingParen(toks, i)
			if end > i {
				cols := parseColumnNameList(toks[i+1 : end])
				if idxName == "" {
					idxName = fmt.Sprintf("uq_%s_%s", sanitizeIdent(tbl.Name), sanitizeIdent(strings.Join(cols, "_")))
				}
				tbl.Indexes = append(tbl.Indexes, driver.IndexDef{
					Name:    idxName,
					Columns: cols,
					Unique:  true,
				})
			}
		}

	case "INDEX", "KEY", "FULLTEXT", "SPATIAL":
		if kw == "FULLTEXT" || kw == "SPATIAL" {
			i++
		}
		if i < len(toks) && (strings.EqualFold(toks[i].Text, "INDEX") || strings.EqualFold(toks[i].Text, "KEY")) {
			i++
		}
		idxName := constraintName
		if i < len(toks) && toks[i].Text != "(" && !strings.EqualFold(toks[i].Text, "USING") {
			idxName = unquoteSQLIdent(toks[i].Text)
			i++
		}
		for i < len(toks) && toks[i].Text != "(" {
			i++
		}
		if i < len(toks) && toks[i].Text == "(" {
			end := findMatchingParen(toks, i)
			if end > i {
				cols := parseColumnNameList(toks[i+1 : end])
				if idxName == "" {
					idxName = fmt.Sprintf("idx_%s_%s", sanitizeIdent(tbl.Name), sanitizeIdent(strings.Join(cols, "_")))
				}
				tbl.Indexes = append(tbl.Indexes, driver.IndexDef{
					Name:    idxName,
					Columns: cols,
					Unique:  false,
				})
			}
		}

	case "FOREIGN":
		i++
		if i < len(toks) && strings.EqualFold(toks[i].Text, "KEY") {
			i++
		}
		if i < len(toks) && toks[i].Text != "(" {
			if constraintName == "" {
				constraintName = unquoteSQLIdent(toks[i].Text)
			}
			i++
		}
		if i >= len(toks) || toks[i].Text != "(" {
			return
		}
		end := findMatchingParen(toks, i)
		if end < 0 {
			return
		}
		srcCols := parseColumnNameList(toks[i+1 : end])
		i = end + 1
		if fk, ok := parseReferencesClause(constraintName, srcCols, toks[i:]); ok {
			tbl.ForeignKeys = append(tbl.ForeignKeys, fk)
		}

	case "CHECK":
		i++
		if i < len(toks) && toks[i].Text == "(" {
			end := findMatchingParen(toks, i)
			if end > i {
				expr := joinTokensCompact(toks[i+1 : end])
				tbl.Checks = append(tbl.Checks, driver.CheckConstraintDef{
					Name:       constraintName,
					Expression: expr,
				})
			}
		}
	}
}

func parseColumnDefinition(tbl *driver.TableInspect, toks []sqlutil.Token) {
	if len(toks) < 2 {
		return
	}
	colName := unquoteSQLIdent(toks[0].Text)
	if colName == "" {
		return
	}
	i := 1
	// Collect data type tokens until a column constraint keyword appears.
	typeStart := i
	var typeParts []string
	unsigned := false
	for i < len(toks) {
		t := toks[i]
		if t.Text == "(" {
			end := findMatchingParen(toks, i)
			if end < 0 {
				break
			}
			typeParts = append(typeParts, "("+joinTokensCompact(toks[i+1:end])+")")
			i = end + 1
			continue
		}
		if t.Text == "[" && i+1 < len(toks) && toks[i+1].Text == "]" {
			typeParts = append(typeParts, "[]")
			i += 2
			continue
		}
		up := strings.ToUpper(t.Text)
		if i > typeStart && isColumnConstraintStart(up) {
			break
		}
		if up == "UNSIGNED" {
			unsigned = true
			typeParts = append(typeParts, "UNSIGNED")
			i++
			continue
		}
		if up == "SIGNED" || up == "ZEROFILL" {
			i++
			continue
		}
		// Multi-word type continuations
		if i == typeStart || isTypeContinuation(up, toks, i) {
			typeParts = append(typeParts, t.Text)
			i++
			continue
		}
		break
	}
	rawType := strings.TrimSpace(strings.ReplaceAll(strings.Join(typeParts, " "), " (", "("))
	rawType = strings.ReplaceAll(rawType, " []", "[]")
	if rawType == "" {
		rawType = "TEXT"
	}

	col := driver.ColumnDef{
		Name:            colName,
		Type:            rawType,
		CanonicalType:   driver.MapCanonicalTypeCommon(rawType),
		Nullable:        true,
		Unsigned:        unsigned,
		OrdinalPosition: len(tbl.Columns) + 1,
	}
	if up := strings.ToUpper(rawType); strings.HasPrefix(up, "SERIAL") || strings.HasPrefix(up, "BIGSERIAL") || strings.HasPrefix(up, "SMALLSERIAL") {
		col.AutoIncrement = true
		col.Nullable = false
	}
	if d1, d2 := syncengine.ParseTypeDimensions(col); d1 > 0 {
		if col.CanonicalType == "decimal" || d2 > 0 {
			p, sc := d1, d2
			col.Precision = &p
			col.Scale = &sc
		} else {
			l := d1
			col.Length = &l
		}
	}

	// Parse remaining column constraints
	for i < len(toks) {
		up := strings.ToUpper(toks[i].Text)
		switch up {
		case "NOT":
			if i+1 < len(toks) && strings.EqualFold(toks[i+1].Text, "NULL") {
				col.Nullable = false
				i += 2
				continue
			}
		case "NULL":
			col.Nullable = true
			i++
			continue
		case "PRIMARY":
			if i+1 < len(toks) && strings.EqualFold(toks[i+1].Text, "KEY") {
				col.PrimaryKey = true
				col.Nullable = false
				i += 2
				continue
			}
		case "AUTO_INCREMENT", "AUTOINCREMENT":
			col.AutoIncrement = true
			i++
			continue
		case "IDENTITY":
			col.AutoIncrement = true
			i++
			if i < len(toks) && toks[i].Text == "(" {
				if end := findMatchingParen(toks, i); end >= 0 {
					i = end + 1
				}
			}
			continue
		case "GENERATED":
			// GENERATED ALWAYS|BY DEFAULT AS IDENTITY
			for j := i + 1; j < len(toks) && j <= i+6; j++ {
				if strings.EqualFold(toks[j].Text, "IDENTITY") {
					col.AutoIncrement = true
					i = j + 1
					goto nextTok
				}
			}
		case "UNIQUE":
			col.Unique = true
			i++
			if i < len(toks) && strings.EqualFold(toks[i].Text, "KEY") {
				i++
			}
			continue
		case "DEFAULT":
			i++
			val, isExpr, next := parseDefaultExpr(toks, i)
			if val != "" {
				v := val
				col.DefaultValue = &v
				col.DefaultIsExpr = isExpr
			}
			i = next
			continue
		case "COMMENT":
			if i+1 < len(toks) && toks[i+1].Kind == sqlutil.TokString {
				col.Comment = unquoteSQLString(toks[i+1].Text)
				i += 2
				continue
			}
		case "REFERENCES":
			if fk, ok := parseReferencesClause("", []string{colName}, toks[i:]); ok {
				tbl.ForeignKeys = append(tbl.ForeignKeys, fk)
			}
			// Advance past REFERENCES clause
			i++
			_, _, i = readQualifiedName(toks, i)
			if i < len(toks) && toks[i].Text == "(" {
				if end := findMatchingParen(toks, i); end >= 0 {
					i = end + 1
				}
			}
			continue
		case "CHECK":
			if i+1 < len(toks) && toks[i+1].Text == "(" {
				if end := findMatchingParen(toks, i+1); end >= 0 {
					tbl.Checks = append(tbl.Checks, driver.CheckConstraintDef{
						Expression: joinTokensCompact(toks[i+2 : end]),
					})
					i = end + 1
					continue
				}
			}
		case "CONSTRAINT":
			i += 2 // skip CONSTRAINT <name>
			continue
		}
		i++
	nextTok:
	}

	tbl.Columns = append(tbl.Columns, col)
}

func isColumnConstraintStart(up string) bool {
	switch up {
	case "NOT", "NULL", "PRIMARY", "UNIQUE", "DEFAULT", "AUTO_INCREMENT", "AUTOINCREMENT",
		"IDENTITY", "GENERATED", "CHECK", "REFERENCES", "CONSTRAINT", "COMMENT", "COLLATE",
		"CHARACTER", "CHARSET", "ON":
		return true
	default:
		return false
	}
}

func isTypeContinuation(up string, toks []sqlutil.Token, idx int) bool {
	switch up {
	case "PRECISION", "VARYING", "ZONE", "WITH", "WITHOUT", "TIME", "LOCAL":
		return true
	case "CHARACTER":
		// CHARACTER VARYING vs CHARACTER SET
		if idx+1 < len(toks) && strings.EqualFold(toks[idx+1].Text, "VARYING") {
			return true
		}
	}
	return false
}

func parseDefaultExpr(toks []sqlutil.Token, start int) (string, bool, int) {
	if start >= len(toks) {
		return "", false, start
	}
	t := toks[start]
	if t.Kind == sqlutil.TokString {
		return unquoteSQLString(t.Text), false, start + 1
	}
	if t.Kind == sqlutil.TokNumber {
		return t.Text, false, start + 1
	}
	if t.Text == "-" && start+1 < len(toks) && toks[start+1].Kind == sqlutil.TokNumber {
		return "-" + toks[start+1].Text, false, start + 2
	}
	if t.Text == "(" {
		end := findMatchingParen(toks, start)
		if end >= 0 {
			return joinTokensCompact(toks[start : end+1]), true, end + 1
		}
	}
	// Function call e.g. CURRENT_TIMESTAMP() / NOW() / uuid_generate_v4()
	if start+1 < len(toks) && toks[start+1].Text == "(" {
		end := findMatchingParen(toks, start+1)
		if end >= 0 {
			return t.Text + joinTokensCompact(toks[start+1:end+1]), true, end + 1
		}
	}
	up := strings.ToUpper(t.Text)
	if up == "TRUE" || up == "FALSE" || up == "NULL" {
		return up, false, start + 1
	}
	return t.Text, true, start + 1
}

func parseReferencesClause(name string, srcCols []string, toks []sqlutil.Token) (driver.ForeignKeyDef, bool) {
	if len(toks) == 0 || !strings.EqualFold(toks[0].Text, "REFERENCES") {
		return driver.ForeignKeyDef{}, false
	}
	refSchema, refTable, i := readQualifiedName(toks, 1)
	if refTable == "" {
		return driver.ForeignKeyDef{}, false
	}
	var refCols []string
	if i < len(toks) && toks[i].Text == "(" {
		end := findMatchingParen(toks, i)
		if end > i {
			refCols = parseColumnNameList(toks[i+1 : end])
			i = end + 1
		}
	}
	onDelete := ""
	onUpdate := ""
	for i+1 < len(toks) {
		if strings.EqualFold(toks[i].Text, "ON") {
			event := strings.ToUpper(toks[i+1].Text)
			action, next := readReferentialAction(toks, i+2)
			if event == "DELETE" {
				onDelete = action
			} else if event == "UPDATE" {
				onUpdate = action
			}
			i = next
			continue
		}
		i++
	}
	return driver.ForeignKeyDef{
		Name:       name,
		Columns:    srcCols,
		RefSchema:  refSchema,
		RefTable:   refTable,
		RefColumns: refCols,
		OnUpdate:   onUpdate,
		OnDelete:   onDelete,
	}, true
}

func readReferentialAction(toks []sqlutil.Token, i int) (string, int) {
	if i >= len(toks) {
		return "", i
	}
	up := strings.ToUpper(toks[i].Text)
	switch up {
	case "CASCADE", "RESTRICT":
		return up, i + 1
	case "SET":
		if i+1 < len(toks) {
			next := strings.ToUpper(toks[i+1].Text)
			if next == "NULL" || next == "DEFAULT" {
				return "SET " + next, i + 2
			}
		}
	case "NO":
		if i+1 < len(toks) && strings.EqualFold(toks[i+1].Text, "ACTION") {
			return "NO ACTION", i + 2
		}
	}
	return "", i
}

func parseTableTailOptions(tbl *driver.TableInspect, toks []sqlutil.Token) {
	for i := 0; i < len(toks); i++ {
		up := strings.ToUpper(toks[i].Text)
		switch up {
		case "ENGINE":
			if val, next := readOptValue(toks, i+1); val != "" {
				tbl.StorageEngine = val
				i = next - 1
			}
		case "CHARSET":
			if val, next := readOptValue(toks, i+1); val != "" {
				tbl.Charset = val
				i = next - 1
			}
		case "CHARACTER":
			if i+1 < len(toks) && strings.EqualFold(toks[i+1].Text, "SET") {
				if val, next := readOptValue(toks, i+2); val != "" {
					tbl.Charset = val
					i = next - 1
				}
			}
		case "COLLATE":
			if val, next := readOptValue(toks, i+1); val != "" {
				tbl.Collation = val
				i = next - 1
			}
		case "COMMENT":
			if val, next := readOptValue(toks, i+1); val != "" {
				tbl.Comment = val
				i = next - 1
			}
		}
	}
}

func readOptValue(toks []sqlutil.Token, i int) (string, int) {
	if i < len(toks) && toks[i].Text == "=" {
		i++
	}
	if i >= len(toks) {
		return "", i
	}
	if toks[i].Kind == sqlutil.TokString {
		return unquoteSQLString(toks[i].Text), i + 1
	}
	return unquoteSQLIdent(toks[i].Text), i + 1
}

func parseCreateIndex(toks []sqlutil.Token) (string, driver.IndexDef, bool) {
	i := 1
	unique := false
	for i < len(toks) {
		up := strings.ToUpper(toks[i].Text)
		if up == "UNIQUE" {
			unique = true
			i++
			continue
		}
		if up == "CLUSTERED" || up == "NONCLUSTERED" || up == "BITMAP" || up == "FULLTEXT" || up == "SPATIAL" {
			i++
			continue
		}
		break
	}
	if i >= len(toks) || !strings.EqualFold(toks[i].Text, "INDEX") {
		return "", driver.IndexDef{}, false
	}
	i++
	if i < len(toks) && strings.EqualFold(toks[i].Text, "CONCURRENTLY") {
		i++
	}
	if i+2 < len(toks) && strings.EqualFold(toks[i].Text, "IF") && strings.EqualFold(toks[i+1].Text, "NOT") && strings.EqualFold(toks[i+2].Text, "EXISTS") {
		i += 3
	}
	if i >= len(toks) {
		return "", driver.IndexDef{}, false
	}
	_, idxName, next := readQualifiedName(toks, i)
	i = next
	if i >= len(toks) || !strings.EqualFold(toks[i].Text, "ON") {
		return "", driver.IndexDef{}, false
	}
	i++
	if i < len(toks) && strings.EqualFold(toks[i].Text, "ONLY") {
		i++
	}
	_, tblName, next := readQualifiedName(toks, i)
	i = next
	method := ""
	if i+1 < len(toks) && strings.EqualFold(toks[i].Text, "USING") {
		method = strings.ToUpper(toks[i+1].Text)
		i += 2
	}
	if i >= len(toks) || toks[i].Text != "(" {
		return "", driver.IndexDef{}, false
	}
	end := findMatchingParen(toks, i)
	if end < 0 {
		return "", driver.IndexDef{}, false
	}
	cols := parseColumnNameList(toks[i+1 : end])
	whereClause := ""
	if end+1 < len(toks) && strings.EqualFold(toks[end+1].Text, "WHERE") {
		whereClause = joinTokensCompact(toks[end+2:])
	}
	if idxName == "" {
		idxName = fmt.Sprintf("idx_%s_%s", sanitizeIdent(tblName), sanitizeIdent(strings.Join(cols, "_")))
	}
	return tblName, driver.IndexDef{
		Name:        idxName,
		Columns:     cols,
		Unique:      unique,
		Method:      method,
		WhereClause: whereClause,
	}, true
}

func parseAlterTable(toks []sqlutil.Token, byName map[string]*driver.TableInspect, warnings *[]string) {
	if len(toks) < 5 || !strings.EqualFold(toks[1].Text, "TABLE") {
		return
	}
	i := 2
	if i < len(toks) && strings.EqualFold(toks[i].Text, "ONLY") {
		i++
	}
	_, tblName, next := readQualifiedName(toks, i)
	tbl, ok := byName[strings.ToLower(tblName)]
	if !ok {
		*warnings = append(*warnings, fmt.Sprintf("ALTER TABLE 引用了未定义的表 %s，已跳过", tblName))
		return
	}
	rest := toks[next:]
	clauses := splitTopLevelComma(rest)
	for _, cl := range clauses {
		if len(cl) < 2 || !strings.EqualFold(cl[0].Text, "ADD") {
			continue
		}
		sub := cl[1:]
		if len(sub) > 0 && strings.EqualFold(sub[0].Text, "COLUMN") {
			parseColumnDefinition(tbl, sub[1:])
			continue
		}
		parseTableConstraint(tbl, sub)
	}
}

func parseCommentOn(toks []sqlutil.Token, byName map[string]*driver.TableInspect) {
	// COMMENT ON TABLE [schema.]tbl IS '...'
	// COMMENT ON COLUMN [schema.]tbl.col IS '...'
	if len(toks) < 6 || !strings.EqualFold(toks[1].Text, "ON") {
		return
	}
	kind := strings.ToUpper(toks[2].Text)
	isIdx := -1
	for i := 3; i < len(toks); i++ {
		if strings.EqualFold(toks[i].Text, "IS") {
			isIdx = i
			break
		}
	}
	if isIdx < 0 || isIdx+1 >= len(toks) || toks[isIdx+1].Kind != sqlutil.TokString {
		return
	}
	comment := unquoteSQLString(toks[isIdx+1].Text)
	parts := extractDotParts(toks[3:isIdx])
	switch kind {
	case "TABLE":
		if len(parts) >= 1 {
			if tbl, ok := byName[strings.ToLower(parts[len(parts)-1])]; ok {
				tbl.Comment = comment
			}
		}
	case "COLUMN":
		if len(parts) >= 2 {
			tblName := parts[len(parts)-2]
			colName := parts[len(parts)-1]
			if tbl, ok := byName[strings.ToLower(tblName)]; ok {
				for i := range tbl.Columns {
					if strings.EqualFold(tbl.Columns[i].Name, colName) {
						tbl.Columns[i].Comment = comment
						break
					}
				}
			}
		}
	}
}

func extractDotParts(toks []sqlutil.Token) []string {
	var parts []string
	for _, t := range toks {
		if t.Text == "." {
			continue
		}
		parts = append(parts, unquoteSQLIdent(t.Text))
	}
	return parts
}

func readQualifiedName(toks []sqlutil.Token, i int) (schema, name string, next int) {
	var parts []string
	for i < len(toks) {
		t := toks[i]
		if t.Kind != sqlutil.TokWord && t.Kind != sqlutil.TokIdent {
			break
		}
		parts = append(parts, unquoteSQLIdent(t.Text))
		i++
		if i < len(toks) && toks[i].Text == "." {
			i++
			continue
		}
		break
	}
	switch len(parts) {
	case 0:
		return "", "", i
	case 1:
		return "", parts[0], i
	default:
		return parts[len(parts)-2], parts[len(parts)-1], i
	}
}

func findMatchingParen(toks []sqlutil.Token, openIdx int) int {
	if openIdx >= len(toks) || toks[openIdx].Text != "(" {
		return -1
	}
	depth := 0
	for i := openIdx; i < len(toks); i++ {
		if toks[i].Text == "(" {
			depth++
		} else if toks[i].Text == ")" {
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func splitTopLevelComma(toks []sqlutil.Token) [][]sqlutil.Token {
	var groups [][]sqlutil.Token
	depth := 0
	start := 0
	for i, t := range toks {
		switch t.Text {
		case "(":
			depth++
		case ")":
			if depth > 0 {
				depth--
			}
		case ",":
			if depth == 0 {
				groups = append(groups, toks[start:i])
				start = i + 1
			}
		}
	}
	if start < len(toks) {
		groups = append(groups, toks[start:])
	}
	return groups
}

func parseColumnNameList(toks []sqlutil.Token) []string {
	items := splitTopLevelComma(toks)
	cols := make([]string, 0, len(items))
	for _, item := range items {
		if len(item) == 0 {
			continue
		}
		// Skip optional ASC / DESC / prefix length e.g. col(20) DESC
		col := unquoteSQLIdent(item[0].Text)
		if col != "" {
			cols = append(cols, col)
		}
	}
	return cols
}

func unquoteSQLIdent(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 {
		switch {
		case s[0] == '`' && s[len(s)-1] == '`':
			return strings.ReplaceAll(s[1:len(s)-1], "``", "`")
		case s[0] == '"' && s[len(s)-1] == '"':
			return strings.ReplaceAll(s[1:len(s)-1], `""`, `"`)
		case s[0] == '[' && s[len(s)-1] == ']':
			return strings.ReplaceAll(s[1:len(s)-1], "]]", "]")
		}
	}
	return s
}

func unquoteSQLString(s string) string {
	s = strings.TrimSpace(s)
	if len(s) >= 2 {
		if s[0] == '\'' && s[len(s)-1] == '\'' {
			inner := s[1 : len(s)-1]
			inner = strings.ReplaceAll(inner, "''", "'")
			inner = strings.ReplaceAll(inner, `\'`, "'")
			return inner
		}
		if s[0] == '"' && s[len(s)-1] == '"' {
			if u, err := strconv.Unquote(s); err == nil {
				return u
			}
			return s[1 : len(s)-1]
		}
	}
	return s
}

func joinTokensCompact(toks []sqlutil.Token) string {
	var b strings.Builder
	for i, t := range toks {
		if i > 0 {
			prev := toks[i-1].Text
			if t.Text != "," && t.Text != ")" && t.Text != "." && prev != "(" && prev != "." {
				b.WriteByte(' ')
			}
		}
		b.WriteString(t.Text)
	}
	return strings.TrimSpace(b.String())
}
