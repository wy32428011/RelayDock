package driver

import (
	"fmt"
	"regexp"
	"slices"
	"strings"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

// PreviewDDL generates dialect-accurate DDL statements for a DbDdlChangeSpec without executing them.
func PreviewDDL(d Dialect, spec DDLChangeSpec) (DDLPreview, error) {
	if d == nil {
		return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持 DDL 生成")
	}
	engine := BaseSQLFamily(d.Engine())
	preview := DDLPreview{
		Statements: []string{},
		Warnings:   []string{},
	}

	switch spec.Action {
	case "raw_ddl":
		raw := strings.TrimSpace(spec.SQL)
		if raw == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "raw_ddl 需要提供非空 SQL 语句")
		}
		stmts := sqlutil.Split(engine, raw)
		for _, st := range stmts {
			preview.Statements = append(preview.Statements, st.Text)
		}
		if findings := sqlutil.DetectDangerous(engine, stmts); len(findings) > 0 {
			preview.Destructive = true
			for _, f := range findings {
				preview.Warnings = append(preview.Warnings, f.Reason)
			}
		}

	case "create_database":
		name := firstNonEmpty(spec.Database, spec.ObjectName)
		if name == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "新建数据库需要指定名称")
		}
		if engine == "sqlite" {
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 为单文件数据库，请通过新建连接创建 SQLite 文件")
		}
		if engine == "oracle" || engine == "dm" {
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎请使用新建 Schema/用户（create_schema）或 DBA 工具创建数据库")
		}
		cs := strings.TrimSpace(spec.Charset)
		col := strings.TrimSpace(spec.Collation)
		if err := validateCharsetOrCollation(cs); err != nil {
			return DDLPreview{}, err
		}
		if err := validateCharsetOrCollation(col); err != nil {
			return DDLPreview{}, err
		}
		var b strings.Builder
		b.WriteString("CREATE DATABASE ")
		if spec.IfNotExists && (engine == "mysql" || engine == "mariadb" || engine == "clickhouse") {
			b.WriteString("IF NOT EXISTS ")
		}
		b.WriteString(d.QuoteIdent(name))
		switch engine {
		case "mysql", "mariadb":
			if cs != "" {
				b.WriteString(" CHARACTER SET " + cs)
			}
			if col != "" {
				b.WriteString(" COLLATE " + col)
			}
		case "postgresql":
			if cs != "" {
				b.WriteString(" ENCODING " + d.FormatLiteral(cs))
			}
			if col != "" {
				b.WriteString(" LC_COLLATE " + d.FormatLiteral(col))
			}
		case "mssql":
			if col != "" {
				b.WriteString(" COLLATE " + col)
			}
		}
		preview.Statements = append(preview.Statements, b.String())

	case "alter_database":
		name := firstNonEmpty(spec.Database, spec.ObjectName)
		if name == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "修改数据库需要指定数据库名称")
		}
		if engine == "sqlite" {
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 不支持 ALTER DATABASE")
		}
		cs := strings.TrimSpace(spec.Charset)
		col := strings.TrimSpace(spec.Collation)
		if err := validateCharsetOrCollation(cs); err != nil {
			return DDLPreview{}, err
		}
		if err := validateCharsetOrCollation(col); err != nil {
			return DDLPreview{}, err
		}
		switch engine {
		case "mysql", "mariadb":
			var b strings.Builder
			b.WriteString("ALTER DATABASE " + d.QuoteIdent(name))
			if cs != "" {
				b.WriteString(" CHARACTER SET " + cs)
			}
			if col != "" {
				b.WriteString(" COLLATE " + col)
			}
			preview.Statements = append(preview.Statements, b.String())
		case "postgresql":
			if strings.TrimSpace(spec.NewName) != "" {
				preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER DATABASE %s RENAME TO %s", d.QuoteIdent(name), d.QuoteIdent(spec.NewName)))
			}
			if strings.TrimSpace(spec.Comment) != "" {
				preview.Statements = append(preview.Statements, fmt.Sprintf("COMMENT ON DATABASE %s IS %s", d.QuoteIdent(name), d.FormatLiteral(spec.Comment)))
			}
		case "mssql":
			if strings.TrimSpace(spec.NewName) != "" {
				preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER DATABASE %s MODIFY NAME = %s", d.QuoteIdent(name), d.QuoteIdent(spec.NewName)))
			}
			if col != "" {
				preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER DATABASE %s COLLATE %s", d.QuoteIdent(name), col))
			}
		default:
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持通过设计器修改数据库属性")
		}

	case "create_schema":
		name := firstNonEmpty(spec.Schema, spec.ObjectName)
		if name == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "新建 Schema 需要指定名称")
		}
		switch engine {
		case "postgresql":
			ifne := ""
			if spec.IfNotExists {
				ifne = "IF NOT EXISTS "
			}
			preview.Statements = append(preview.Statements, "CREATE SCHEMA "+ifne+d.QuoteIdent(name))
		case "mssql":
			preview.Statements = append(preview.Statements, "CREATE SCHEMA "+d.QuoteIdent(name))
		case "mysql", "mariadb":
			ifne := ""
			if spec.IfNotExists {
				ifne = "IF NOT EXISTS "
			}
			preview.Statements = append(preview.Statements, "CREATE SCHEMA "+ifne+d.QuoteIdent(name))
		default:
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持 CREATE SCHEMA")
		}

	case "create_table":
		if spec.Table == nil || strings.TrimSpace(spec.Table.Name) == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "建表需要提供有效的表结构定义")
		}
		mergedTbl := mergeTableSpecOptions(*spec.Table, spec)
		stmt, extras, err := buildCreateTableSQL(d, spec.Database, spec.Schema, mergedTbl, spec.IfNotExists)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = append(preview.Statements, stmt)
		preview.Statements = append(preview.Statements, extras...)

	case "alter_table":
		stmts, destructive, warnings, err := buildAlterTableSQL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts
		preview.Destructive = destructive
		preview.Warnings = append(preview.Warnings, warnings...)

	case "create_view", "alter_view", "create_materialized_view", "alter_materialized_view":
		stmts, destructive, err := buildViewDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts
		preview.Destructive = destructive

	case "refresh_materialized_view":
		stmts, err := buildRefreshMaterializedViewDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "create_index":
		if spec.Index == nil || strings.TrimSpace(spec.Index.Name) == "" || len(spec.Index.Columns) == 0 {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "创建索引需要提供索引名称与字段列表")
		}
		tableName := resolveTargetTableName(spec)
		if tableName == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "创建索引需要指定目标表名")
		}
		preview.Statements = append(preview.Statements, buildCreateIndexSQL(d, spec.Database, spec.Schema, tableName, *spec.Index))

	case "drop_index":
		idxName := ""
		if spec.Index != nil {
			idxName = strings.TrimSpace(spec.Index.Name)
		}
		if idxName == "" {
			idxName = strings.TrimSpace(spec.ObjectName)
		}
		if idxName == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "删除索引需要指定索引名称")
		}
		preview.Destructive = true
		tableName := ""
		if spec.Table != nil {
			tableName = strings.TrimSpace(spec.Table.Name)
		}
		if tableName == "" && spec.Index != nil {
			tableName = strings.TrimSpace(spec.ObjectName)
		}
		stmt, err := buildDropIndexSQL(d, spec.Database, spec.Schema, tableName, idxName)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = append(preview.Statements, stmt)

	case "create_foreign_key":
		if spec.ForeignKey == nil || len(spec.ForeignKey.Columns) == 0 || spec.ForeignKey.RefTable == "" || len(spec.ForeignKey.RefColumns) == 0 {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "创建外键需要指定本表列、参照表及参照列")
		}
		tableName := resolveTargetTableName(spec)
		if tableName == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "创建外键需要指定目标表名")
		}
		if engine == "sqlite" {
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 需通过表设计器（alter_table 临时表重建）添加外键约束")
		}
		target := d.QuoteTable(spec.Database, spec.Schema, tableName)
		preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER TABLE %s ADD %s", target, formatForeignKeyClause(d, *spec.ForeignKey)))

	case "drop_foreign_key":
		fkName := ""
		if spec.ForeignKey != nil {
			fkName = strings.TrimSpace(spec.ForeignKey.Name)
		}
		if fkName == "" {
			fkName = strings.TrimSpace(spec.ObjectName)
		}
		tableName := resolveTargetTableName(spec)
		if fkName == "" || tableName == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "删除外键需要指定表名和外键约束名称")
		}
		if engine == "sqlite" {
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 需通过表设计器（alter_table 临时表重建）删除外键约束")
		}
		preview.Destructive = true
		target := d.QuoteTable(spec.Database, spec.Schema, tableName)
		if engine == "mysql" || engine == "mariadb" {
			preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER TABLE %s DROP FOREIGN KEY %s", target, d.QuoteIdent(fkName)))
		} else {
			preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s", target, d.QuoteIdent(fkName)))
		}

	case "create_check":
		if spec.CheckConstraint == nil || strings.TrimSpace(spec.CheckConstraint.Expression) == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "创建 CHECK 约束需要提供校验表达式")
		}
		tableName := resolveTargetTableName(spec)
		if tableName == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "创建 CHECK 约束需要指定目标表名")
		}
		if engine == "sqlite" {
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 需通过表设计器（alter_table 临时表重建）添加 CHECK 约束")
		}
		target := d.QuoteTable(spec.Database, spec.Schema, tableName)
		preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER TABLE %s ADD %s", target, formatCheckClause(d, *spec.CheckConstraint)))

	case "drop_check":
		chkName := ""
		if spec.CheckConstraint != nil {
			chkName = strings.TrimSpace(spec.CheckConstraint.Name)
		}
		if chkName == "" {
			chkName = strings.TrimSpace(spec.ObjectName)
		}
		tableName := resolveTargetTableName(spec)
		if chkName == "" || tableName == "" {
			return DDLPreview{}, rpc.Error("BAD_PARAMS", "删除 CHECK 约束需要指定表名和约束名称")
		}
		if engine == "sqlite" {
			return DDLPreview{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 需通过表设计器（alter_table 临时表重建）删除 CHECK 约束")
		}
		preview.Destructive = true
		target := d.QuoteTable(spec.Database, spec.Schema, tableName)
		if engine == "mysql" || engine == "mariadb" {
			preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER TABLE %s DROP CHECK %s", target, d.QuoteIdent(chkName)))
		} else {
			preview.Statements = append(preview.Statements, fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s", target, d.QuoteIdent(chkName)))
		}

	case "create_trigger", "alter_trigger", "drop_trigger":
		stmts, destructive, err := buildTriggerDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts
		preview.Destructive = destructive

	case "toggle_trigger":
		stmts, err := buildToggleTriggerDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "create_function", "alter_function", "create_procedure", "alter_procedure":
		stmts, destructive, err := buildRoutineDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts
		preview.Destructive = destructive

	case "create_event", "alter_event":
		stmts, err := buildEventDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "toggle_event":
		stmts, err := buildToggleEventDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "create_sequence", "alter_sequence":
		stmts, err := buildSequenceDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "set_sequence_value":
		stmts, err := buildSetSequenceValueDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "create_package", "alter_package":
		stmts, err := buildPackageDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "create_synonym":
		stmts, err := buildSynonymDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	case "create_tablespace":
		stmts, err := buildTablespaceDDL(d, spec)
		if err != nil {
			return DDLPreview{}, err
		}
		preview.Statements = stmts

	default:
		return DDLPreview{}, rpc.Error("BAD_PARAMS", "不支持的 DDL 变更操作类型："+spec.Action)
	}

	if len(preview.Statements) > 0 {
		preview.SQL = strings.Join(preview.Statements, ";\n") + ";"
	}
	return preview, nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func resolveTargetTableName(spec DDLChangeSpec) string {
	if spec.Table != nil && strings.TrimSpace(spec.Table.Name) != "" {
		return strings.TrimSpace(spec.Table.Name)
	}
	return strings.TrimSpace(spec.ObjectName)
}

func buildCreateTableSQL(d Dialect, database, schema string, tbl TableInspect, ifNotExists bool) (string, []string, error) {
	if len(tbl.Columns) == 0 {
		return "", nil, rpc.Error("BAD_PARAMS", "表至少需要包含一列")
	}
	if tbl.Database != "" && database == "" {
		database = tbl.Database
	}
	if tbl.Schema != "" && schema == "" {
		schema = tbl.Schema
	}
	engine := BaseSQLFamily(d.Engine())
	var lines []string

	// Determine primary key columns
	pkCols := append([]string(nil), tbl.PrimaryKey...)
	if len(pkCols) == 0 {
		for _, c := range tbl.Columns {
			if c.PrimaryKey {
				pkCols = append(pkCols, c.Name)
			}
		}
	}

	inlineSinglePK := engine == "sqlite" && len(pkCols) == 1
	for _, c := range tbl.Columns {
		isSingleAutoPK := inlineSinglePK && c.Name == pkCols[0] && c.AutoIncrement
		lines = append(lines, "  "+formatColumnDef(d, c, isSingleAutoPK))
	}

	if engine != "clickhouse" && len(pkCols) > 0 && !(inlineSinglePK && hasAutoIncrement(tbl.Columns, pkCols[0])) {
		quoted := quoteSlice(d, pkCols)
		lines = append(lines, fmt.Sprintf("  PRIMARY KEY (%s)", strings.Join(quoted, ", ")))
	}

	if engine != "clickhouse" {
		for _, fk := range tbl.ForeignKeys {
			if len(fk.Columns) == 0 || fk.RefTable == "" || len(fk.RefColumns) == 0 {
				continue
			}
			lines = append(lines, "  "+formatForeignKeyClause(d, fk))
		}
	}

	for _, chk := range tbl.Checks {
		if strings.TrimSpace(chk.Expression) == "" {
			continue
		}
		lines = append(lines, "  "+formatCheckClause(d, chk))
	}

	ifne := ""
	if ifNotExists && (engine == "sqlite" || engine == "mysql" || engine == "mariadb" || engine == "postgresql" || engine == "clickhouse" || engine == "dm") {
		ifne = "IF NOT EXISTS "
	}

	var b strings.Builder
	var extras []string
	target := d.QuoteTable(database, schema, tbl.Name)
	createPrefix := "CREATE "
	if engine == "postgresql" && tbl.Unlogged {
		createPrefix = "CREATE UNLOGGED "
	}
	fmt.Fprintf(&b, "%sTABLE %s%s (\n%s\n)", createPrefix, ifne, target, strings.Join(lines, ",\n"))
	switch engine {
	case "mysql", "mariadb":
		if tbl.StorageEngine != "" {
			b.WriteString(" ENGINE=" + tbl.StorageEngine)
		}
		if tbl.AutoIncrement != nil && *tbl.AutoIncrement > 0 {
			fmt.Fprintf(&b, " AUTO_INCREMENT=%d", *tbl.AutoIncrement)
		}
		if tbl.Charset != "" {
			b.WriteString(" DEFAULT CHARSET=" + tbl.Charset)
		}
		if tbl.Collation != "" {
			b.WriteString(" COLLATE=" + tbl.Collation)
		}
		if rf := strings.TrimSpace(tbl.RowFormat); rf != "" {
			b.WriteString(" ROW_FORMAT=" + strings.ToUpper(rf))
		}
		if comp := strings.TrimSpace(tbl.Compression); comp != "" {
			b.WriteString(" COMPRESSION=" + d.FormatLiteral(comp))
		}
		if ts := strings.TrimSpace(tbl.Tablespace); ts != "" {
			b.WriteString(" TABLESPACE " + d.QuoteIdent(ts))
		}
		if tbl.Comment != "" {
			b.WriteString(" COMMENT=" + d.FormatLiteral(tbl.Comment))
		}
		if clause := formatMySQLPartitionClause(d, tbl.PartitionStrategy, tbl.PartitionExpression, tbl.SubpartitionStrategy, tbl.SubpartitionExpression, tbl.Partitions); clause != "" {
			b.WriteString(clause)
		}
	case "postgresql":
		if strat := strings.ToUpper(strings.TrimSpace(tbl.PartitionStrategy)); strat != "" {
			fmt.Fprintf(&b, " PARTITION BY %s (%s)", strat, strings.TrimSpace(tbl.PartitionExpression))
		}
		if tbl.Fillfactor != nil && *tbl.Fillfactor > 0 {
			fmt.Fprintf(&b, " WITH (fillfactor = %d)", *tbl.Fillfactor)
		}
		if ts := strings.TrimSpace(tbl.Tablespace); ts != "" {
			b.WriteString(" TABLESPACE " + d.QuoteIdent(ts))
		}
		if strat := strings.ToUpper(strings.TrimSpace(tbl.PartitionStrategy)); strat != "" {
			for _, p := range tbl.Partitions {
				if strings.TrimSpace(p.Name) == "" {
					continue
				}
				extras = append(extras, formatPGPartitionChildSQL(d, schema, target, strat, p))
			}
		}
	case "sqlite":
		var sqOpts []string
		if tbl.WithoutRowID {
			sqOpts = append(sqOpts, "WITHOUT ROWID")
		}
		if tbl.Strict {
			sqOpts = append(sqOpts, "STRICT")
		}
		if len(sqOpts) > 0 {
			b.WriteString(" " + strings.Join(sqOpts, ", "))
		}
	case "oracle", "dm":
		if ts := strings.TrimSpace(tbl.Tablespace); ts != "" {
			b.WriteString(" TABLESPACE " + d.QuoteIdent(ts))
		}
		if comp := strings.TrimSpace(tbl.Compression); comp != "" {
			if strings.EqualFold(comp, "BASIC") || strings.EqualFold(comp, "COMPRESS") {
				b.WriteString(" COMPRESS")
			} else if !strings.EqualFold(comp, "NONE") && !strings.EqualFold(comp, "NOCOMPRESS") {
				b.WriteString(" COMPRESS FOR " + strings.ToUpper(comp))
			}
		}
		if clause := formatOraclePartitionClause(d, tbl.PartitionStrategy, tbl.PartitionExpression, tbl.Partitions); clause != "" {
			b.WriteString(clause)
		}
	case "clickhouse":
		chEngine := strings.TrimSpace(tbl.StorageEngine)
		if chEngine == "" {
			chEngine = "MergeTree()"
		}
		b.WriteString(" ENGINE = " + chEngine)
		if pe := strings.TrimSpace(tbl.PartitionExpression); pe != "" {
			b.WriteString(" PARTITION BY " + pe)
		}
		if len(pkCols) > 0 {
			b.WriteString(" ORDER BY (" + strings.Join(quoteSlice(d, pkCols), ", ") + ")")
		} else {
			b.WriteString(" ORDER BY tuple()")
		}
		if tbl.Comment != "" {
			b.WriteString(" COMMENT " + d.FormatLiteral(tbl.Comment))
		}
	}

	// Table & column comments for PostgreSQL, Oracle, and DM8
	if engine == "postgresql" || engine == "oracle" || engine == "dm" {
		if strings.TrimSpace(tbl.Comment) != "" {
			extras = append(extras, fmt.Sprintf("COMMENT ON TABLE %s IS %s", target, d.FormatLiteral(tbl.Comment)))
		}
		for _, c := range tbl.Columns {
			if strings.TrimSpace(c.Comment) != "" {
				extras = append(extras, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS %s", target, d.QuoteIdent(c.Name), d.FormatLiteral(c.Comment)))
			}
		}
	}
	if engine != "clickhouse" {
		for _, idx := range tbl.Indexes {
			if idx.Primary || len(idx.Columns) == 0 || strings.TrimSpace(idx.Name) == "" {
				continue
			}
			extras = append(extras, buildCreateIndexSQL(d, database, schema, tbl.Name, idx))
		}
	}
	for _, trg := range tbl.Triggers {
		if strings.TrimSpace(trg.Name) == "" || strings.TrimSpace(trg.Statement) == "" {
			continue
		}
		trgCopy := trg
		trgCopy.TableName = tbl.Name
		if tStmts, _, tErr := buildTriggerDDL(d, DDLChangeSpec{
			Action:     "create_trigger",
			Database:   database,
			Schema:     schema,
			ObjectName: tbl.Name,
			Trigger:    &trgCopy,
		}); tErr == nil {
			extras = append(extras, tStmts...)
		}
	}
	return b.String(), extras, nil
}

func formatForeignKeyClause(d Dialect, fk ForeignKeyDef) string {
	cols := quoteSlice(d, fk.Columns)
	refCols := quoteSlice(d, fk.RefColumns)
	refTarget := d.QuoteTable(fk.RefDatabase, fk.RefSchema, fk.RefTable)
	var b strings.Builder
	if strings.TrimSpace(fk.Name) != "" {
		fmt.Fprintf(&b, "CONSTRAINT %s ", d.QuoteIdent(fk.Name))
	}
	fmt.Fprintf(&b, "FOREIGN KEY (%s) REFERENCES %s (%s)", strings.Join(cols, ", "), refTarget, strings.Join(refCols, ", "))
	eng := BaseSQLFamily(d.Engine())
	if strings.TrimSpace(fk.MatchType) != "" && (eng == "postgresql" || eng == "sqlite") {
		b.WriteString(" MATCH " + strings.ToUpper(strings.TrimSpace(fk.MatchType)))
	}
	if strings.TrimSpace(fk.OnUpdate) != "" && eng != "oracle" {
		b.WriteString(" ON UPDATE " + strings.TrimSpace(fk.OnUpdate))
	}
	if strings.TrimSpace(fk.OnDelete) != "" {
		b.WriteString(" ON DELETE " + strings.TrimSpace(fk.OnDelete))
	}
	if fk.Deferrable && (eng == "postgresql" || eng == "oracle" || eng == "sqlite") {
		b.WriteString(" DEFERRABLE")
		if fk.InitiallyDeferred {
			b.WriteString(" INITIALLY DEFERRED")
		}
	}
	return b.String()
}

func formatCheckClause(d Dialect, chk CheckConstraintDef) string {
	var b strings.Builder
	if strings.TrimSpace(chk.Name) != "" {
		fmt.Fprintf(&b, "CONSTRAINT %s ", d.QuoteIdent(chk.Name))
	}
	fmt.Fprintf(&b, "CHECK (%s)", strings.TrimSpace(chk.Expression))
	if chk.Enforced != nil && !*chk.Enforced && BaseSQLFamily(d.Engine()) == "mysql" {
		b.WriteString(" NOT ENFORCED")
	}
	return b.String()
}

func buildAlterTableSQL(d Dialect, spec DDLChangeSpec) ([]string, bool, []string, error) {
	engine := BaseSQLFamily(d.Engine())
	cur := spec.Table
	prev := spec.PreviousTable

	// Allow explicit ColumnChanges without full TableInspect on non-SQLite or reconstruct for SQLite.
	if cur == nil && len(spec.ColumnChanges) > 0 {
		if prev != nil {
			synthesized := applyColumnChangesToTable(*prev, spec.ColumnChanges, spec.NewName)
			cur = &synthesized
		} else {
			tblName := firstNonEmpty(spec.ObjectName)
			if tblName == "" {
				return nil, false, nil, rpc.Error("BAD_PARAMS", "修改表结构需要提供目标表名或表定义")
			}
			return buildExplicitColumnChangesSQL(d, spec.Database, spec.Schema, tblName, spec.ColumnChanges)
		}
	}

	if cur == nil || strings.TrimSpace(cur.Name) == "" {
		return nil, false, nil, rpc.Error("BAD_PARAMS", "修改表结构需要提供目标表定义")
	}
	database := firstNonEmpty(spec.Database, cur.Database)
	schema := firstNonEmpty(spec.Schema, cur.Schema)
	if prev == nil {
		if len(spec.ColumnChanges) > 0 {
			return buildExplicitColumnChangesSQL(d, database, schema, cur.Name, spec.ColumnChanges)
		}
		return nil, false, nil, rpc.Error("BAD_PARAMS", "修改表结构需要提供变更前的表定义（previousTable）或 columnChanges")
	}

	// If caller supplied both previousTable and columnChanges (without updating cur.Columns), reconcile.
	if len(spec.ColumnChanges) > 0 && tablesColumnsEqual(prev.Columns, cur.Columns) {
		synthesized := applyColumnChangesToTable(*cur, spec.ColumnChanges, spec.NewName)
		cur = &synthesized
	}
	if strings.TrimSpace(spec.NewName) != "" && cur.Name == prev.Name {
		cp := *cur
		cp.Name = strings.TrimSpace(spec.NewName)
		cur = &cp
	}

	if spec.WithoutRowID != nil || spec.Strict != nil {
		cp := *cur
		if spec.WithoutRowID != nil {
			cp.WithoutRowID = *spec.WithoutRowID
		}
		if spec.Strict != nil {
			cp.Strict = *spec.Strict
		}
		cur = &cp
	}

	// SQLite safe temp-table rebuild when modifying/dropping columns or changing PK/FK/Check/WITHOUT ROWID/STRICT constraints.
	if engine == "sqlite" && sqliteNeedsTableRebuild(*prev, *cur) {
		return buildSQLiteRebuildTableSQL(d, database, *prev, *cur)
	}

	target := d.QuoteTable(database, schema, cur.Name)
	var stmts []string
	var warnings []string
	destructive := false

	// Rename table if name changed
	if prev.Name != "" && prev.Name != cur.Name {
		oldTarget := d.QuoteTable(database, schema, prev.Name)
		switch engine {
		case "mssql":
			stmts = append(stmts, fmt.Sprintf("EXEC sp_rename %s, %s", d.FormatLiteral(oldTarget), d.FormatLiteral(cur.Name)))
		default:
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s RENAME TO %s", oldTarget, d.QuoteIdent(cur.Name)))
		}
	}

	prevCols := map[string]ColumnDef{}
	for _, c := range prev.Columns {
		prevCols[c.Name] = c
	}
	renamedOld := map[string]bool{}
	curCols := map[string]ColumnDef{}
	for _, c := range cur.Columns {
		curCols[c.Name] = c
		if c.PreviousName != "" && c.PreviousName != c.Name {
			renamedOld[c.PreviousName] = true
		}
	}

	// Add / Rename / Modify columns
	for _, c := range cur.Columns {
		if c.PreviousName != "" && c.PreviousName != c.Name {
			old, existed := prevCols[c.PreviousName]
			if existed {
				switch engine {
				case "mysql", "mariadb":
					stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s CHANGE COLUMN %s %s%s", target, d.QuoteIdent(old.Name), formatColumnDef(d, c, false), mysqlColumnPosition(d, c.AfterColumn, false)))
				case "postgresql", "sqlite", "oracle":
					stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s RENAME COLUMN %s TO %s", target, d.QuoteIdent(old.Name), d.QuoteIdent(c.Name)))
					if columnChanged(old, c) {
						stmts = append(stmts, buildModifyColumnSQL(d, target, old, c)...)
					}
				case "mssql":
					stmts = append(stmts, fmt.Sprintf("EXEC sp_rename %s, %s, 'COLUMN'", d.FormatLiteral(target+"."+d.QuoteIdent(old.Name)), d.FormatLiteral(c.Name)))
					if columnChanged(old, c) {
						stmts = append(stmts, buildModifyColumnSQL(d, target, old, c)...)
					}
				}
				continue
			}
		}

		old, existed := prevCols[c.Name]
		if !existed {
			stmts = append(stmts, buildAddColumnSQL(d, target, c, false))
			continue
		}
		if columnChanged(old, c) {
			stmts = append(stmts, buildModifyColumnSQL(d, target, old, c)...)
		}
	}

	// Drop removed columns
	for _, old := range prev.Columns {
		if renamedOld[old.Name] {
			continue
		}
		if _, exists := curCols[old.Name]; !exists {
			destructive = true
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP COLUMN %s", target, d.QuoteIdent(old.Name)))
			warnings = append(warnings, fmt.Sprintf("将永久删除列 %s 及其所有数据", old.Name))
		}
	}

	// Compare Foreign Keys
	prevFK := map[string]ForeignKeyDef{}
	for _, fk := range prev.ForeignKeys {
		prevFK[fk.Name] = fk
	}
	curFK := map[string]ForeignKeyDef{}
	for _, fk := range cur.ForeignKeys {
		curFK[fk.Name] = fk
	}
	for name := range prevFK {
		if _, ok := curFK[name]; !ok && name != "" {
			destructive = true
			if engine == "mysql" || engine == "mariadb" {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP FOREIGN KEY %s", target, d.QuoteIdent(name)))
			} else {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s", target, d.QuoteIdent(name)))
			}
		}
	}
	for name, fk := range curFK {
		if _, ok := prevFK[name]; !ok {
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ADD %s", target, formatForeignKeyClause(d, fk)))
		}
	}

	// Compare Check Constraints
	prevChk := map[string]CheckConstraintDef{}
	for _, ch := range prev.Checks {
		prevChk[ch.Name] = ch
	}
	curChk := map[string]CheckConstraintDef{}
	for _, ch := range cur.Checks {
		curChk[ch.Name] = ch
	}
	for name := range prevChk {
		if _, ok := curChk[name]; !ok && name != "" {
			destructive = true
			if engine == "mysql" || engine == "mariadb" {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP CHECK %s", target, d.QuoteIdent(name)))
			} else {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s", target, d.QuoteIdent(name)))
			}
		}
	}
	for name, ch := range curChk {
		if _, ok := prevChk[name]; !ok {
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ADD %s", target, formatCheckClause(d, ch)))
		}
	}

	// Compare indexes
	prevIdx := map[string]IndexDef{}
	for _, idx := range prev.Indexes {
		if !idx.Primary {
			prevIdx[idx.Name] = idx
		}
	}
	curIdx := map[string]IndexDef{}
	for _, idx := range cur.Indexes {
		if !idx.Primary {
			curIdx[idx.Name] = idx
		}
	}
	for name := range prevIdx {
		if _, ok := curIdx[name]; !ok {
			destructive = true
			if dropStmt, err := buildDropIndexSQL(d, database, schema, cur.Name, name); err == nil {
				stmts = append(stmts, dropStmt)
			}
		}
	}
	for name, idx := range curIdx {
		if _, ok := prevIdx[name]; !ok {
			stmts = append(stmts, buildCreateIndexSQL(d, database, schema, cur.Name, idx))
		}
	}

	// Compare triggers
	prevTrg := map[string]TriggerDef{}
	for _, trg := range prev.Triggers {
		if strings.TrimSpace(trg.Name) != "" {
			prevTrg[trg.Name] = trg
		}
	}
	curTrg := map[string]TriggerDef{}
	for _, trg := range cur.Triggers {
		if strings.TrimSpace(trg.Name) != "" {
			curTrg[trg.Name] = trg
		}
	}
	for name, oldTrg := range prevTrg {
		if _, ok := curTrg[name]; !ok {
			destructive = true
			tCopy := oldTrg
			tCopy.TableName = cur.Name
			if tStmts, _, tErr := buildTriggerDDL(d, DDLChangeSpec{
				Action:     "drop_trigger",
				Database:   database,
				Schema:     schema,
				ObjectName: name,
				Table:      cur,
				Trigger:    &tCopy,
			}); tErr == nil {
				stmts = append(stmts, tStmts...)
			}
		}
	}
	for name, newTrg := range curTrg {
		if strings.TrimSpace(newTrg.Statement) == "" {
			continue
		}
		tCopy := newTrg
		tCopy.TableName = cur.Name
		oldTrg, existed := prevTrg[name]
		if !existed {
			if tStmts, _, tErr := buildTriggerDDL(d, DDLChangeSpec{
				Action:     "create_trigger",
				Database:   database,
				Schema:     schema,
				ObjectName: cur.Name,
				Table:      cur,
				Trigger:    &tCopy,
			}); tErr == nil {
				stmts = append(stmts, tStmts...)
			}
		} else if triggerChanged(engine, oldTrg, newTrg) {
			if tStmts, tDest, tErr := buildTriggerDDL(d, DDLChangeSpec{
				Action:     "alter_trigger",
				Database:   database,
				Schema:     schema,
				ObjectName: cur.Name,
				Table:      cur,
				Trigger:    &tCopy,
			}); tErr == nil {
				stmts = append(stmts, tStmts...)
				if tDest {
					destructive = true
				}
			}
		}
	}

	// Primary key changes for non-SQLite engines (SQLite already uses rebuild path above)
	if engine != "sqlite" && !slices.Equal(prev.PrimaryKey, cur.PrimaryKey) {
		if len(prev.PrimaryKey) > 0 {
			destructive = true
			switch engine {
			case "mysql", "mariadb", "oracle":
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP PRIMARY KEY", target))
			case "postgresql":
				pkName := prev.Name + "_pkey"
				for _, idx := range prev.Indexes {
					if idx.Primary && strings.TrimSpace(idx.Name) != "" {
						pkName = strings.TrimSpace(idx.Name)
						break
					}
				}
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s", target, d.QuoteIdent(pkName)))
			case "mssql":
				pkName := "PK_" + prev.Name
				for _, idx := range prev.Indexes {
					if idx.Primary && strings.TrimSpace(idx.Name) != "" {
						pkName = strings.TrimSpace(idx.Name)
						break
					}
				}
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP CONSTRAINT %s", target, d.QuoteIdent(pkName)))
			}
		}
		if len(cur.PrimaryKey) > 0 {
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ADD PRIMARY KEY (%s)", target, strings.Join(quoteSlice(d, cur.PrimaryKey), ", ")))
		}
	}

	// Table options / comment / charset / collation / auto_increment changes
	newComment := cur.Comment
	if newComment == "" && spec.Comment != "" {
		newComment = spec.Comment
	}
	if prev.Comment != newComment {
		switch engine {
		case "mysql", "mariadb":
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s COMMENT = %s", target, d.FormatLiteral(newComment)))
		case "postgresql", "oracle", "dm":
			stmts = append(stmts, fmt.Sprintf("COMMENT ON TABLE %s IS %s", target, d.FormatLiteral(newComment)))
		}
	}
	newEngine := cur.StorageEngine
	if newEngine == "" && spec.StorageEngine != "" {
		newEngine = spec.StorageEngine
	}
	if (engine == "mysql" || engine == "mariadb") && newEngine != "" && !strings.EqualFold(prev.StorageEngine, newEngine) {
		stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ENGINE = %s", target, newEngine))
	}
	newCharset := strings.TrimSpace(cur.Charset)
	if newCharset == "" {
		newCharset = strings.TrimSpace(spec.Charset)
	}
	newCollation := strings.TrimSpace(cur.Collation)
	if newCollation == "" {
		newCollation = strings.TrimSpace(spec.Collation)
	}
	if engine == "mysql" || engine == "mariadb" {
		charsetChanged := newCharset != "" && !strings.EqualFold(strings.TrimSpace(prev.Charset), newCharset)
		collChanged := newCollation != "" && !strings.EqualFold(strings.TrimSpace(prev.Collation), newCollation)
		if charsetChanged || collChanged {
			var optParts []string
			if newCharset != "" {
				optParts = append(optParts, "DEFAULT CHARACTER SET "+newCharset)
			}
			if newCollation != "" {
				optParts = append(optParts, "COLLATE "+newCollation)
			}
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s %s", target, strings.Join(optParts, " ")))
		}
	}
	newAutoInc := cur.AutoIncrement
	if newAutoInc == nil && spec.AutoIncrement != nil {
		newAutoInc = spec.AutoIncrement
	}
	if (engine == "mysql" || engine == "mariadb") && newAutoInc != nil && (prev.AutoIncrement == nil || *prev.AutoIncrement != *newAutoInc) {
		stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s AUTO_INCREMENT = %d", target, *newAutoInc))
	}

	appendTableOptionAndPartitionAlterStmts(d, engine, database, schema, target, *prev, *cur, spec, &stmts, &warnings, &destructive)

	if len(stmts) == 0 && len(warnings) == 0 {
		warnings = append(warnings, "未检测到需要执行的表结构变更")
	}
	return stmts, destructive, warnings, nil
}

func triggerChanged(engine string, a, b TriggerDef) bool {
	aBody, aWhen := NormalizeTriggerBody(engine, a.Statement)
	bBody, bWhen := NormalizeTriggerBody(engine, b.Statement)
	if a.WhenCondition != "" {
		aWhen = strings.TrimSpace(a.WhenCondition)
	}
	if b.WhenCondition != "" {
		bWhen = strings.TrimSpace(b.WhenCondition)
	}
	return !strings.EqualFold(strings.TrimSpace(a.Timing), strings.TrimSpace(b.Timing)) ||
		!strings.EqualFold(strings.TrimSpace(a.Event), strings.TrimSpace(b.Event)) ||
		strings.TrimSpace(aBody) != strings.TrimSpace(bBody) ||
		strings.TrimSpace(aWhen) != strings.TrimSpace(bWhen)
}

func sqliteNeedsTableRebuild(prev, cur TableInspect) bool {
	if prev.WithoutRowID != cur.WithoutRowID || prev.Strict != cur.Strict {
		return true
	}
	if !slices.Equal(prev.PrimaryKey, cur.PrimaryKey) {
		return true
	}
	if len(prev.ForeignKeys) != len(cur.ForeignKeys) || len(prev.Checks) != len(cur.Checks) {
		return true
	}
	for i := range prev.ForeignKeys {
		if prev.ForeignKeys[i].Name != cur.ForeignKeys[i].Name ||
			prev.ForeignKeys[i].RefTable != cur.ForeignKeys[i].RefTable ||
			!slices.Equal(prev.ForeignKeys[i].Columns, cur.ForeignKeys[i].Columns) ||
			!slices.Equal(prev.ForeignKeys[i].RefColumns, cur.ForeignKeys[i].RefColumns) ||
			prev.ForeignKeys[i].OnDelete != cur.ForeignKeys[i].OnDelete ||
			prev.ForeignKeys[i].OnUpdate != cur.ForeignKeys[i].OnUpdate {
			return true
		}
	}
	for i := range prev.Checks {
		if prev.Checks[i].Name != cur.Checks[i].Name || prev.Checks[i].Expression != cur.Checks[i].Expression {
			return true
		}
	}

	prevCols := map[string]ColumnDef{}
	for _, c := range prev.Columns {
		prevCols[c.Name] = c
	}
	curCols := map[string]ColumnDef{}
	renamedOld := map[string]bool{}
	for _, c := range cur.Columns {
		curCols[c.Name] = c
		if c.PreviousName != "" && c.PreviousName != c.Name {
			renamedOld[c.PreviousName] = true
		}
	}

	// Any modified column or dropped column uses safe temp-table rebuild in SQLite
	for _, c := range cur.Columns {
		lookup := c.Name
		if c.PreviousName != "" {
			lookup = c.PreviousName
		}
		if old, existed := prevCols[lookup]; existed {
			if columnChanged(old, c) {
				return true
			}
		} else if !c.Nullable && (c.DefaultValue == nil || strings.TrimSpace(*c.DefaultValue) == "") && c.GeneratedExpr == "" {
			return true
		}
	}
	for _, old := range prev.Columns {
		if !renamedOld[old.Name] {
			if _, ok := curCols[old.Name]; !ok {
				return true
			}
		}
	}
	return false
}

func buildSQLiteRebuildTableSQL(d Dialect, database string, prev, cur TableInspect) ([]string, bool, []string, error) {
	if len(cur.Columns) == 0 {
		return nil, false, nil, rpc.Error("BAD_PARAMS", "表至少需要保留一列")
	}
	tmpName := "__rd_tmp_" + cur.Name
	tmpTbl := cur
	tmpTbl.Name = tmpName
	tmpTbl.Indexes = nil  // Recreate indexes after rename
	tmpTbl.Triggers = nil // Recreate triggers after rename

	createTmpSQL, _, err := buildCreateTableSQL(d, database, "", tmpTbl, false)
	if err != nil {
		return nil, false, nil, err
	}

	prevSet := map[string]bool{}
	for _, c := range prev.Columns {
		prevSet[c.Name] = true
	}

	var dstCols, srcCols []string
	curMappedOld := map[string]bool{}
	for _, c := range cur.Columns {
		if strings.TrimSpace(c.GeneratedExpr) != "" {
			continue
		}
		srcName := c.Name
		if c.PreviousName != "" && prevSet[c.PreviousName] {
			srcName = c.PreviousName
		}
		if prevSet[srcName] {
			dstCols = append(dstCols, d.QuoteIdent(c.Name))
			srcCols = append(srcCols, d.QuoteIdent(srcName))
			curMappedOld[srcName] = true
		}
	}

	destructive := false
	var warnings []string
	warnings = append(warnings, fmt.Sprintf("SQLite 将使用安全临时表（%s）事务重建表 %s 以完整保留数据与约束", tmpName, cur.Name))
	for _, old := range prev.Columns {
		if !curMappedOld[old.Name] {
			destructive = true
			warnings = append(warnings, fmt.Sprintf("重建表时将永久删除列 %s 及其所有数据", old.Name))
		}
	}

	oldTarget := d.QuoteTable(database, "", prev.Name)
	tmpTarget := d.QuoteTable(database, "", tmpName)

	stmts := []string{
		"PRAGMA foreign_keys = OFF",
		"BEGIN TRANSACTION",
		createTmpSQL,
	}
	if len(dstCols) > 0 {
		stmts = append(stmts, fmt.Sprintf("INSERT INTO %s (%s) SELECT %s FROM %s",
			tmpTarget, strings.Join(dstCols, ", "), strings.Join(srcCols, ", "), oldTarget))
	}
	stmts = append(stmts,
		"DROP TABLE "+oldTarget,
		fmt.Sprintf("ALTER TABLE %s RENAME TO %s", tmpTarget, d.QuoteIdent(cur.Name)),
	)
	for _, idx := range cur.Indexes {
		if idx.Primary || len(idx.Columns) == 0 || strings.TrimSpace(idx.Name) == "" {
			continue
		}
		stmts = append(stmts, buildCreateIndexSQL(d, database, "", cur.Name, idx))
	}
	for _, trg := range cur.Triggers {
		if strings.TrimSpace(trg.Name) == "" || strings.TrimSpace(trg.Statement) == "" {
			continue
		}
		trgCopy := trg
		trgCopy.TableName = cur.Name
		if tStmts, _, tErr := buildTriggerDDL(d, DDLChangeSpec{Action: "create_trigger", Database: database, ObjectName: cur.Name, Trigger: &trgCopy}); tErr == nil {
			stmts = append(stmts, tStmts...)
		}
	}
	stmts = append(stmts, "COMMIT", "PRAGMA foreign_keys = ON")
	return stmts, destructive, warnings, nil
}

func applyColumnChangesToTable(base TableInspect, changes []DDLColumnChange, newTableName string) TableInspect {
	out := base
	out.Columns = append([]ColumnDef(nil), base.Columns...)
	if strings.TrimSpace(newTableName) != "" {
		out.Name = strings.TrimSpace(newTableName)
	}
	for _, ch := range changes {
		switch ch.Op {
		case "add":
			if ch.Column == nil {
				continue
			}
			col := *ch.Column
			if col.Name == "" {
				col.Name = ch.ColumnName
			}
			if ch.AfterColumn != "" {
				col.AfterColumn = ch.AfterColumn
			}
			if ch.First {
				out.Columns = append([]ColumnDef{col}, out.Columns...)
			} else if ch.AfterColumn != "" {
				inserted := false
				for i, existing := range out.Columns {
					if existing.Name == ch.AfterColumn {
						out.Columns = slices.Insert(out.Columns, i+1, col)
						inserted = true
						break
					}
				}
				if !inserted {
					out.Columns = append(out.Columns, col)
				}
			} else {
				out.Columns = append(out.Columns, col)
			}
		case "modify":
			if ch.Column == nil {
				continue
			}
			for i, existing := range out.Columns {
				if existing.Name == ch.ColumnName {
					col := *ch.Column
					if col.Name == "" {
						col.Name = ch.ColumnName
					}
					if col.Name != existing.Name && col.PreviousName == "" {
						col.PreviousName = existing.Name
					}
					out.Columns[i] = col
					break
				}
			}
		case "rename":
			if ch.NewName == "" {
				continue
			}
			for i, existing := range out.Columns {
				if existing.Name == ch.ColumnName {
					out.Columns[i].PreviousName = existing.Name
					out.Columns[i].Name = ch.NewName
					break
				}
			}
			for i, pk := range out.PrimaryKey {
				if pk == ch.ColumnName {
					out.PrimaryKey[i] = ch.NewName
				}
			}
		case "drop":
			out.Columns = slices.DeleteFunc(out.Columns, func(c ColumnDef) bool {
				return c.Name == ch.ColumnName
			})
			out.PrimaryKey = slices.DeleteFunc(out.PrimaryKey, func(pk string) bool {
				return pk == ch.ColumnName
			})
		}
	}
	return out
}

func tablesColumnsEqual(a, b []ColumnDef) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Name != b[i].Name || columnChanged(a[i], b[i]) {
			return false
		}
	}
	return true
}

func buildExplicitColumnChangesSQL(d Dialect, database, schema, tableName string, changes []DDLColumnChange) ([]string, bool, []string, error) {
	target := d.QuoteTable(database, schema, tableName)
	engine := BaseSQLFamily(d.Engine())
	var stmts []string
	var warnings []string
	destructive := false

	for _, ch := range changes {
		switch ch.Op {
		case "add":
			if ch.Column == nil {
				return nil, false, nil, rpc.Error("BAD_PARAMS", "新增列变更缺少列定义")
			}
			col := *ch.Column
			if col.Name == "" {
				col.Name = ch.ColumnName
			}
			if ch.AfterColumn != "" {
				col.AfterColumn = ch.AfterColumn
			}
			stmts = append(stmts, buildAddColumnSQL(d, target, col, ch.First))
		case "modify":
			if ch.Column == nil {
				return nil, false, nil, rpc.Error("BAD_PARAMS", "修改列变更缺少列定义")
			}
			if engine == "sqlite" {
				return nil, false, nil, rpc.Error("BAD_PARAMS", "SQLite 修改列需要同时提供 previousTable 以生成安全临时表重建 DDL")
			}
			col := *ch.Column
			if col.Name == "" {
				col.Name = ch.ColumnName
			}
			stmts = append(stmts, buildModifyColumnSQL(d, target, ColumnDef{Name: ch.ColumnName}, col)...)
		case "rename":
			if ch.ColumnName == "" || ch.NewName == "" {
				return nil, false, nil, rpc.Error("BAD_PARAMS", "重命名列需要提供原列名和新列名")
			}
			if engine == "mssql" {
				stmts = append(stmts, fmt.Sprintf("EXEC sp_rename %s, %s, 'COLUMN'", d.FormatLiteral(target+"."+d.QuoteIdent(ch.ColumnName)), d.FormatLiteral(ch.NewName)))
			} else {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s RENAME COLUMN %s TO %s", target, d.QuoteIdent(ch.ColumnName), d.QuoteIdent(ch.NewName)))
			}
		case "drop":
			if ch.ColumnName == "" {
				return nil, false, nil, rpc.Error("BAD_PARAMS", "删除列需要提供列名")
			}
			destructive = true
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s DROP COLUMN %s", target, d.QuoteIdent(ch.ColumnName)))
			warnings = append(warnings, fmt.Sprintf("将永久删除列 %s 及其所有数据", ch.ColumnName))
		default:
			return nil, false, nil, rpc.Error("BAD_PARAMS", "不支持的列变更操作："+ch.Op)
		}
	}
	return stmts, destructive, warnings, nil
}

func buildAddColumnSQL(d Dialect, target string, c ColumnDef, first bool) string {
	switch BaseSQLFamily(d.Engine()) {
	case "mssql":
		return fmt.Sprintf("ALTER TABLE %s ADD %s", target, formatColumnDef(d, c, false))
	case "oracle", "dm":
		return fmt.Sprintf("ALTER TABLE %s ADD (%s)", target, formatColumnDef(d, c, false))
	case "mysql", "mariadb":
		return fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s%s", target, formatColumnDef(d, c, false), mysqlColumnPosition(d, c.AfterColumn, first))
	default:
		return fmt.Sprintf("ALTER TABLE %s ADD COLUMN %s", target, formatColumnDef(d, c, false))
	}
}

func mysqlColumnPosition(d Dialect, afterCol string, first bool) string {
	if first {
		return " FIRST"
	}
	if strings.TrimSpace(afterCol) != "" {
		return " AFTER " + d.QuoteIdent(strings.TrimSpace(afterCol))
	}
	return ""
}

func buildModifyColumnSQL(d Dialect, target string, old, cur ColumnDef) []string {
	var stmts []string
	switch BaseSQLFamily(d.Engine()) {
	case "mysql", "mariadb":
		stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s MODIFY COLUMN %s%s", target, formatColumnDef(d, cur, false), mysqlColumnPosition(d, cur.AfterColumn, false)))
	case "postgresql":
		if !strings.EqualFold(old.Type, cur.Type) && cur.Type != "" {
			stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s TYPE %s", target, d.QuoteIdent(cur.Name), cur.Type))
		}
		if old.Nullable != cur.Nullable {
			if cur.Nullable {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s DROP NOT NULL", target, d.QuoteIdent(cur.Name)))
			} else {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s SET NOT NULL", target, d.QuoteIdent(cur.Name)))
			}
		}
		if ptrStr(old.DefaultValue) != ptrStr(cur.DefaultValue) {
			if cur.DefaultValue == nil || strings.TrimSpace(*cur.DefaultValue) == "" {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s DROP DEFAULT", target, d.QuoteIdent(cur.Name)))
			} else {
				stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s SET DEFAULT %s", target, d.QuoteIdent(cur.Name), formatDefaultValue(d, cur)))
			}
		}
		if old.Comment != cur.Comment {
			stmts = append(stmts, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS %s", target, d.QuoteIdent(cur.Name), d.FormatLiteral(cur.Comment)))
		}
	case "mssql":
		nullStr := "NULL"
		if !cur.Nullable {
			nullStr = "NOT NULL"
		}
		stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s ALTER COLUMN %s %s %s", target, d.QuoteIdent(cur.Name), cur.Type, nullStr))
	case "oracle", "dm":
		stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s MODIFY (%s)", target, formatColumnDef(d, cur, false)))
		if old.Comment != cur.Comment {
			stmts = append(stmts, fmt.Sprintf("COMMENT ON COLUMN %s.%s IS %s", target, d.QuoteIdent(cur.Name), d.FormatLiteral(cur.Comment)))
		}
	case "clickhouse":
		stmts = append(stmts, fmt.Sprintf("ALTER TABLE %s MODIFY COLUMN %s", target, formatColumnDef(d, cur, false)))
	}
	return stmts
}

func buildCreateIndexSQL(d Dialect, database, schema, tableName string, idx IndexDef) string {
	family := BaseSQLFamily(d.Engine())
	unique := ""
	if idx.Unique {
		unique = "UNIQUE "
	}
	target := d.QuoteTable(database, schema, tableName)
	descSet := map[string]bool{}
	for _, dc := range idx.DescendingColumns {
		descSet[dc] = true
	}
	cols := make([]string, len(idx.Columns))
	for i, c := range idx.Columns {
		q := d.QuoteIdent(c)
		if descSet[c] {
			q += " DESC"
		}
		cols[i] = q
	}
	method := ""
	if idx.Method != "" && family == "postgresql" {
		method = " USING " + idx.Method
	}
	idxIdent := d.QuoteIdent(idx.Name)
	if (family == "oracle" || family == "dm") && schema != "" {
		idxIdent = d.QuoteTable("", schema, idx.Name)
	}
	sqlText := fmt.Sprintf("CREATE %sINDEX %s ON %s%s (%s)", unique, idxIdent, target, method, strings.Join(cols, ", "))
	if len(idx.IncludeColumns) > 0 && (family == "postgresql" || family == "mssql") {
		sqlText += fmt.Sprintf(" INCLUDE (%s)", strings.Join(quoteSlice(d, idx.IncludeColumns), ", "))
	}
	if idx.WhereClause != "" && (family == "postgresql" || family == "sqlite" || family == "mssql") {
		sqlText += " WHERE " + idx.WhereClause
	}
	if idx.Tablespace != "" && (family == "postgresql" || family == "oracle" || family == "dm") {
		sqlText += " TABLESPACE " + d.QuoteIdent(idx.Tablespace)
	}
	if idx.Comment != "" && family == "mysql" {
		sqlText += " COMMENT " + d.FormatLiteral(idx.Comment)
	}
	return sqlText
}

func buildDropIndexSQL(d Dialect, database, schema, tableName, idxName string) (string, error) {
	switch BaseSQLFamily(d.Engine()) {
	case "mysql", "mariadb":
		if tableName == "" {
			return "", rpc.Error("BAD_PARAMS", "MySQL/MariaDB 删除索引需要指定所属表名")
		}
		return fmt.Sprintf("DROP INDEX %s ON %s", d.QuoteIdent(idxName), d.QuoteTable(database, schema, tableName)), nil
	case "mssql":
		if tableName == "" {
			return "", rpc.Error("BAD_PARAMS", "SQL Server 删除索引需要指定所属表名")
		}
		return fmt.Sprintf("DROP INDEX %s ON %s", d.QuoteIdent(idxName), d.QuoteTable(database, schema, tableName)), nil
	case "oracle", "dm":
		return "DROP INDEX " + d.QuoteTable("", schema, idxName), nil
	default:
		return "DROP INDEX IF EXISTS " + d.QuoteTable(database, schema, idxName), nil
	}
}

func buildViewDDL(d Dialect, spec DDLChangeSpec) ([]string, bool, error) {
	engine := BaseSQLFamily(d.Engine())
	isMat := spec.Action == "create_materialized_view" || spec.Action == "alter_materialized_view"
	if spec.View != nil && spec.View.Materialized {
		isMat = true
	}
	isAlter := spec.Action == "alter_view" || spec.Action == "alter_materialized_view"
	name := ""
	querySQL := ""
	var cols []string
	var algo, security, checkOpt string
	orReplace := spec.OrReplace || isAlter
	if spec.View != nil {
		name = strings.TrimSpace(spec.View.Name)
		querySQL = strings.TrimSpace(spec.View.QuerySQL)
		cols = spec.View.Columns
		algo = strings.TrimSpace(spec.View.Algorithm)
		security = strings.TrimSpace(spec.View.Security)
		checkOpt = strings.TrimSpace(spec.View.CheckOption)
		if spec.View.OrReplace {
			orReplace = true
		}
	}
	if name == "" {
		name = resolveTargetTableName(spec)
	}
	if querySQL == "" {
		querySQL = firstNonEmpty(spec.Definition)
		if querySQL == "" && spec.Table != nil {
			querySQL = strings.TrimSpace(spec.Table.Definition)
		}
	}
	querySQL = StripCreateViewPrefix(querySQL)
	if name == "" || querySQL == "" {
		return nil, false, rpc.Error("BAD_PARAMS", "视图操作需要提供视图名称与 SELECT 查询定义")
	}

	target := d.QuoteTable(spec.Database, spec.Schema, name)
	colList := ""
	if len(cols) > 0 {
		colList = " (" + strings.Join(quoteSlice(d, cols), ", ") + ")"
	}

	if isMat {
		if engine != "postgresql" && engine != "oracle" && engine != "clickhouse" && engine != "dm" {
			return nil, false, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持物化视图")
		}
		var stmts []string
		destructive := false
		if isAlter {
			if engine == "postgresql" || engine == "clickhouse" {
				stmts = append(stmts, "DROP MATERIALIZED VIEW IF EXISTS "+target)
			} else {
				stmts = append(stmts, "DROP MATERIALIZED VIEW "+target)
			}
			destructive = true
		}
		stmts = append(stmts, fmt.Sprintf("CREATE MATERIALIZED VIEW %s%s AS %s", target, colList, querySQL))
		return stmts, destructive, nil
	}

	var stmts []string
	destructive := false
	switch engine {
	case "sqlite":
		if isAlter || orReplace {
			stmts = append(stmts, "DROP VIEW IF EXISTS "+target)
			destructive = true
		}
		stmts = append(stmts, fmt.Sprintf("CREATE VIEW %s%s AS %s", target, colList, querySQL))
	case "mssql":
		verb := "CREATE"
		if isAlter || orReplace {
			verb = "CREATE OR ALTER"
		}
		stmt := fmt.Sprintf("%s VIEW %s%s AS %s", verb, target, colList, querySQL)
		if checkOpt != "" {
			stmt += " WITH CHECK OPTION"
		}
		stmts = append(stmts, stmt)
	case "mysql", "mariadb":
		verb := "CREATE"
		if orReplace {
			verb = "CREATE OR REPLACE"
		}
		var b strings.Builder
		b.WriteString(verb)
		if algo != "" {
			b.WriteString(" ALGORITHM=" + algo)
		}
		if security != "" {
			b.WriteString(" SQL SECURITY " + security)
		}
		fmt.Fprintf(&b, " VIEW %s%s AS %s", target, colList, querySQL)
		if checkOpt != "" {
			b.WriteString(" WITH " + checkOpt + " CHECK OPTION")
		}
		stmts = append(stmts, b.String())
	default:
		verb := "CREATE"
		if orReplace {
			verb = "CREATE OR REPLACE"
		}
		stmt := fmt.Sprintf("%s VIEW %s%s AS %s", verb, target, colList, querySQL)
		if checkOpt != "" {
			stmt += " WITH " + checkOpt + " CHECK OPTION"
		}
		stmts = append(stmts, stmt)
	}
	return stmts, destructive, nil
}

func buildTriggerDDL(d Dialect, spec DDLChangeSpec) ([]string, bool, error) {
	engine := BaseSQLFamily(d.Engine())
	trg := spec.Trigger
	if spec.Action == "drop_trigger" {
		name := spec.ObjectName
		if trg != nil && strings.TrimSpace(trg.Name) != "" {
			name = trg.Name
		}
		if strings.TrimSpace(name) == "" {
			return nil, false, rpc.Error("BAD_PARAMS", "删除触发器需要指定触发器名称")
		}
		switch engine {
		case "postgresql":
			tblName := ""
			if trg != nil {
				tblName = trg.TableName
			}
			if tblName == "" && spec.Table != nil {
				tblName = spec.Table.Name
			}
			if tblName == "" {
				return nil, false, rpc.Error("BAD_PARAMS", "PostgreSQL 删除触发器需要指定所属表名")
			}
			return []string{fmt.Sprintf("DROP TRIGGER IF EXISTS %s ON %s", d.QuoteIdent(name), d.QuoteTable(spec.Database, spec.Schema, tblName))}, true, nil
		case "oracle":
			return []string{"DROP TRIGGER " + d.QuoteTable("", spec.Schema, name)}, true, nil
		default:
			return []string{"DROP TRIGGER IF EXISTS " + d.QuoteTable(spec.Database, spec.Schema, name)}, true, nil
		}
	}

	if trg == nil || strings.TrimSpace(trg.Name) == "" || strings.TrimSpace(trg.Statement) == "" {
		return nil, false, rpc.Error("BAD_PARAMS", "创建或修改触发器需要提供名称和触发器语句体")
	}
	tblName := firstNonEmpty(trg.TableName, resolveTargetTableName(spec))
	if tblName == "" {
		return nil, false, rpc.Error("BAD_PARAMS", "触发器需要指定目标表名")
	}
	timing := strings.ToUpper(strings.TrimSpace(trg.Timing))
	if timing == "" {
		timing = "AFTER"
	}
	event := strings.ToUpper(strings.TrimSpace(trg.Event))
	if event == "" {
		event = "INSERT"
	}
	forEachRow := true
	if trg.ForEachRow != nil {
		forEachRow = *trg.ForEachRow
	}
	targetTbl := d.QuoteTable(spec.Database, spec.Schema, tblName)

	var stmts []string
	destructive := false
	if spec.Action == "alter_trigger" {
		if engine == "postgresql" {
			stmts = append(stmts, fmt.Sprintf("DROP TRIGGER IF EXISTS %s ON %s", d.QuoteIdent(trg.Name), targetTbl))
			destructive = true
		} else if engine == "sqlite" || engine == "mysql" || engine == "mariadb" {
			stmts = append(stmts, "DROP TRIGGER IF EXISTS "+d.QuoteTable(spec.Database, spec.Schema, trg.Name))
			destructive = true
		}
	}

	body, extractedWhen := NormalizeTriggerBody(engine, trg.Statement)
	if body == "" {
		return nil, false, rpc.Error("BAD_PARAMS", "触发器语句体不能为空")
	}
	whenCond := strings.TrimSpace(trg.WhenCondition)
	if whenCond == "" {
		whenCond = extractedWhen
	}

	var b strings.Builder
	switch engine {
	case "mssql":
		verb := "CREATE"
		if spec.Action == "alter_trigger" || spec.OrReplace {
			verb = "CREATE OR ALTER"
		}
		fmt.Fprintf(&b, "%s TRIGGER %s ON %s %s %s AS %s", verb, d.QuoteTable(spec.Database, spec.Schema, trg.Name), targetTbl, timing, event, body)
	case "oracle":
		verb := "CREATE"
		if spec.Action == "alter_trigger" || spec.OrReplace {
			verb = "CREATE OR REPLACE"
		}
		fmt.Fprintf(&b, "%s TRIGGER %s %s %s ON %s", verb, d.QuoteTable("", spec.Schema, trg.Name), timing, event, targetTbl)
		if forEachRow {
			b.WriteString(" FOR EACH ROW")
		}
		if whenCond != "" {
			b.WriteString(" WHEN (" + whenCond + ")")
		}
		b.WriteString(" " + body)
	case "postgresql":
		fmt.Fprintf(&b, "CREATE TRIGGER %s %s %s ON %s", d.QuoteIdent(trg.Name), timing, event, targetTbl)
		if forEachRow {
			b.WriteString(" FOR EACH ROW")
		} else {
			b.WriteString(" FOR EACH STATEMENT")
		}
		if whenCond != "" {
			b.WriteString(" WHEN (" + whenCond + ")")
		}
		b.WriteString(" " + body)
	default:
		fmt.Fprintf(&b, "CREATE TRIGGER %s %s %s ON %s", d.QuoteTable(spec.Database, spec.Schema, trg.Name), timing, event, targetTbl)
		if forEachRow {
			b.WriteString(" FOR EACH ROW")
		}
		if whenCond != "" && engine == "sqlite" {
			b.WriteString(" WHEN " + whenCond)
		}
		b.WriteString(" " + body)
	}
	stmts = append(stmts, b.String())
	return stmts, destructive, nil
}

func buildRoutineDDL(d Dialect, spec DDLChangeSpec) ([]string, bool, error) {
	engine := BaseSQLFamily(d.Engine())
	if engine == "sqlite" {
		return nil, false, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 不支持存储过程或自定义 SQL 函数")
	}
	isProc := spec.Action == "create_procedure" || spec.Action == "alter_procedure"
	isAlter := spec.Action == "alter_function" || spec.Action == "alter_procedure"
	rt := spec.Routine
	if rt == nil {
		// Allow raw definition fallback
		if strings.TrimSpace(spec.Definition) != "" {
			return []string{strings.TrimSpace(spec.Definition)}, false, nil
		}
		return nil, false, rpc.Error("BAD_PARAMS", "函数或存储过程变更需要提供 routine 定义")
	}
	if strings.EqualFold(rt.Kind, "procedure") {
		isProc = true
	}
	name := firstNonEmpty(rt.Name, spec.ObjectName)
	if name == "" || strings.TrimSpace(rt.Body) == "" {
		return nil, false, rpc.Error("BAD_PARAMS", "函数或存储过程需要提供名称与函数体")
	}

	keyword := "FUNCTION"
	if isProc {
		keyword = "PROCEDURE"
	}
	target := d.QuoteTable(spec.Database, spec.Schema, name)
	params := make([]string, len(rt.Params))
	for i, p := range rt.Params {
		var pb strings.Builder
		if engine == "mysql" || engine == "mariadb" || engine == "postgresql" {
			if p.Mode != "" {
				pb.WriteString(strings.ToUpper(p.Mode) + " ")
			}
			pb.WriteString(d.QuoteIdent(p.Name) + " " + p.Type)
		} else if engine == "mssql" {
			pName := p.Name
			if !strings.HasPrefix(pName, "@") {
				pName = "@" + pName
			}
			pb.WriteString(pName + " " + p.Type)
			if strings.EqualFold(p.Mode, "OUT") || strings.EqualFold(p.Mode, "INOUT") {
				pb.WriteString(" OUTPUT")
			}
		} else {
			pb.WriteString(d.QuoteIdent(p.Name))
			if p.Mode != "" {
				pb.WriteString(" " + strings.ToUpper(p.Mode))
			}
			pb.WriteString(" " + p.Type)
		}
		if p.DefaultValue != "" {
			pb.WriteString(" = " + p.DefaultValue)
		}
		params[i] = pb.String()
	}

	var stmts []string
	destructive := false
	var b strings.Builder

	switch engine {
	case "mysql", "mariadb":
		if isAlter || rt.OrReplace || spec.OrReplace {
			stmts = append(stmts, fmt.Sprintf("DROP %s IF EXISTS %s", keyword, target))
			destructive = true
		}
		fmt.Fprintf(&b, "CREATE %s %s(%s)", keyword, target, strings.Join(params, ", "))
		if !isProc && rt.ReturnType != "" {
			b.WriteString(" RETURNS " + rt.ReturnType)
		}
		if rt.Deterministic {
			b.WriteString(" DETERMINISTIC")
		}
		if rt.Security != "" {
			b.WriteString(" SQL SECURITY " + rt.Security)
		}
		if rt.Comment != "" {
			b.WriteString(" COMMENT " + d.FormatLiteral(rt.Comment))
		}
		b.WriteString("\n" + strings.TrimSpace(rt.Body))
	case "postgresql":
		verb := "CREATE"
		if isAlter || rt.OrReplace || spec.OrReplace {
			verb = "CREATE OR REPLACE"
		}
		fmt.Fprintf(&b, "%s %s %s(%s)", verb, keyword, target, strings.Join(params, ", "))
		if !isProc && rt.ReturnType != "" {
			b.WriteString(" RETURNS " + rt.ReturnType)
		}
		lang := firstNonEmpty(rt.Language, "plpgsql")
		b.WriteString(" LANGUAGE " + lang)
		b.WriteString(" AS $$\n" + strings.TrimSpace(rt.Body) + "\n$$")
	case "mssql":
		verb := "CREATE"
		if isAlter || rt.OrReplace || spec.OrReplace {
			verb = "CREATE OR ALTER"
		}
		fmt.Fprintf(&b, "%s %s %s(%s)", verb, keyword, target, strings.Join(params, ", "))
		if !isProc && rt.ReturnType != "" {
			b.WriteString(" RETURNS " + rt.ReturnType)
		}
		b.WriteString("\nAS\n" + strings.TrimSpace(rt.Body))
	case "oracle":
		verb := "CREATE"
		if isAlter || rt.OrReplace || spec.OrReplace {
			verb = "CREATE OR REPLACE"
		}
		fmt.Fprintf(&b, "%s %s %s(%s)", verb, keyword, target, strings.Join(params, ", "))
		if !isProc && rt.ReturnType != "" {
			b.WriteString(" RETURN " + rt.ReturnType)
		}
		b.WriteString("\nAS\n" + strings.TrimSpace(rt.Body))
	}
	stmts = append(stmts, b.String())
	return stmts, destructive, nil
}

func buildEventDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	if engine != "mysql" && engine != "mariadb" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "仅 MySQL/MariaDB 支持数据库定时事件（EVENT）")
	}
	ev := spec.Event
	if ev == nil || strings.TrimSpace(ev.Name) == "" || strings.TrimSpace(ev.Schedule) == "" || strings.TrimSpace(ev.Body) == "" {
		return nil, rpc.Error("BAD_PARAMS", "事件操作需要提供名称、调度表达式与执行体")
	}
	body := StripEventDoPrefix(ev.Body)
	if body == "" {
		return nil, rpc.Error("BAD_PARAMS", "事件执行体不能为空")
	}
	verb := "CREATE"
	if spec.Action == "alter_event" {
		verb = "ALTER"
	}
	var b strings.Builder
	fmt.Fprintf(&b, "%s EVENT ", verb)
	if verb == "CREATE" && spec.IfNotExists {
		b.WriteString("IF NOT EXISTS ")
	}
	b.WriteString(d.QuoteTable(spec.Database, "", ev.Name))
	b.WriteString(" ON SCHEDULE " + strings.TrimSpace(ev.Schedule))
	if strings.TrimSpace(ev.Starts) != "" {
		b.WriteString(" STARTS " + d.FormatLiteral(ev.Starts))
	}
	if strings.TrimSpace(ev.Ends) != "" {
		b.WriteString(" ENDS " + d.FormatLiteral(ev.Ends))
	}
	if strings.TrimSpace(ev.OnCompletion) != "" {
		b.WriteString(" ON COMPLETION " + strings.TrimSpace(ev.OnCompletion))
	}
	if strings.TrimSpace(ev.Status) != "" {
		switch strings.ToUpper(strings.TrimSpace(ev.Status)) {
		case "ENABLED":
			b.WriteString(" ENABLE")
		case "DISABLED":
			b.WriteString(" DISABLE")
		case "SLAVESIDE_DISABLED":
			b.WriteString(" DISABLE ON SLAVE")
		}
	}
	if strings.TrimSpace(ev.Comment) != "" {
		b.WriteString(" COMMENT " + d.FormatLiteral(ev.Comment))
	}
	b.WriteString(" DO " + body)
	return []string{b.String()}, nil
}

var (
	reCreateTriggerPrefix = regexp.MustCompile(`(?is)^\s*CREATE\s+(?:OR\s+(?:REPLACE|ALTER)\s+)?(?:TEMP(?:ORARY)?\s+)?(?:CONSTRAINT\s+)?TRIGGER\b`)
	rePGTriggerExec       = regexp.MustCompile(`(?is)\bEXECUTE\s+(?:FUNCTION|PROCEDURE)\b`)
	reTriggerBeginBody    = regexp.MustCompile(`(?is)\b(?:BEGIN|DECLARE|CALL)\b`)
	reTriggerWhenClause   = regexp.MustCompile(`(?is)\bWHEN\s+(.+?)\s*$`)
	reEventDoPrefix       = regexp.MustCompile(`(?is)^\s*DO\s+`)
	reCharsetOrCollation  = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,128}$`)
)

func validateCharsetOrCollation(val string) error {
	if val == "" {
		return nil
	}
	if !reCharsetOrCollation.MatchString(val) {
		return rpc.Error("BAD_PARAMS", "字符集或排序规则名称包含非法字符")
	}
	return nil
}

// StripEventDoPrefix strips a redundant leading "DO " keyword from MySQL/MariaDB event bodies.
func StripEventDoPrefix(raw string) string {
	s := strings.TrimSpace(raw)
	for reEventDoPrefix.MatchString(s) {
		s = strings.TrimSpace(reEventDoPrefix.ReplaceAllString(s, ""))
	}
	return s
}

// StripCreateViewPrefix removes any leading "CREATE [OR REPLACE|OR ALTER] ... [MATERIALIZED] VIEW ... AS"
// header from a full view DDL so only the underlying SELECT/WITH query remains.
func StripCreateViewPrefix(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimRight(s, "; \t\r\n")
	if s == "" {
		return ""
	}
	depth := 0
	seenCreate := false
	seenView := false
	i := 0
	n := len(s)

	for i < n {
		ch := s[i]
		// Whitespace
		if ch == ' ' || ch == '\t' || ch == '\r' || ch == '\n' {
			i++
			continue
		}
		// Line comment --
		if ch == '-' && i+1 < n && s[i+1] == '-' {
			i += 2
			for i < n && s[i] != '\n' {
				i++
			}
			continue
		}
		// Block comment /* ... */
		if ch == '/' && i+1 < n && s[i+1] == '*' {
			i += 2
			for i+1 < n && !(s[i] == '*' && s[i+1] == '/') {
				i++
			}
			if i+1 < n {
				i += 2
			}
			continue
		}
		// Quoted string or identifier ('...', "...", `...`, [...])
		if ch == '\'' || ch == '"' || ch == '`' || ch == '[' {
			endCh := ch
			if ch == '[' {
				endCh = ']'
			}
			i++
			for i < n {
				if s[i] == endCh {
					if i+1 < n && s[i+1] == endCh {
						i += 2
						continue
					}
					i++
					break
				}
				if ch == '\'' && s[i] == '\\' && i+1 < n {
					i += 2
					continue
				}
				i++
			}
			continue
		}
		if ch == '(' {
			depth++
			i++
			continue
		}
		if ch == ')' {
			if depth > 0 {
				depth--
			}
			i++
			continue
		}
		// Identifier / keyword word
		if isASCIILetterOrUnderscore(ch) {
			start := i
			i++
			for i < n && (isASCIILetterOrUnderscore(s[i]) || (s[i] >= '0' && s[i] <= '9') || s[i] == '$') {
				i++
			}
			word := strings.ToUpper(s[start:i])
			if !seenCreate {
				if word != "CREATE" {
					return s
				}
				seenCreate = true
				continue
			}
			if depth == 0 {
				if !seenView && word == "VIEW" {
					seenView = true
					continue
				}
				if seenView && word == "AS" {
					return strings.TrimSpace(s[i:])
				}
			}
			continue
		}
		i++
	}
	return s
}

func isASCIILetterOrUnderscore(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || b == '_'
}

// NormalizeTriggerBody extracts the pure trigger body (and optional WHEN condition)
// when raw is a full "CREATE TRIGGER ..." DDL, preventing double-wrapping during table rebuild or alter.
func NormalizeTriggerBody(engine, raw string) (body string, whenCond string) {
	s := strings.TrimSpace(raw)
	s = strings.TrimRight(s, "; \t\r\n")
	if s == "" || !reCreateTriggerPrefix.MatchString(s) {
		return strings.TrimSpace(raw), ""
	}

	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "postgresql":
		if loc := rePGTriggerExec.FindStringIndex(s); loc != nil {
			prefix := strings.TrimSpace(s[:loc[0]])
			body = strings.TrimSpace(s[loc[0]:])
			if wm := reTriggerWhenClause.FindStringSubmatch(prefix); len(wm) == 2 {
				whenCond = trimOuterParens(strings.TrimSpace(wm[1]))
			}
			return body, whenCond
		}
	case "mssql":
		// Locate top-level AS keyword after CREATE TRIGGER ... ON tbl ...
		idx := findTopLevelKeywordEnd(s, "AS")
		if idx > 0 && idx < len(s) {
			return strings.TrimSpace(s[idx:]), ""
		}
	default:
		// SQLite, MySQL, MariaDB, Oracle: locate BEGIN / DECLARE / CALL body after header
		if loc := reTriggerBeginBody.FindStringIndex(s); loc != nil {
			prefix := strings.TrimSpace(s[:loc[0]])
			body = strings.TrimSpace(s[loc[0]:])
			if wm := reTriggerWhenClause.FindStringSubmatch(prefix); len(wm) == 2 {
				whenCond = trimOuterParens(strings.TrimSpace(wm[1]))
			}
			return body, whenCond
		}
	}
	return s, ""
}

func findTopLevelKeywordEnd(s, kw string) int {
	depth := 0
	n := len(s)
	for i := 0; i < n; {
		ch := s[i]
		if ch == '\'' || ch == '"' || ch == '`' || ch == '[' {
			endCh := ch
			if ch == '[' {
				endCh = ']'
			}
			i++
			for i < n {
				if s[i] == endCh {
					if i+1 < n && s[i+1] == endCh {
						i += 2
						continue
					}
					i++
					break
				}
				i++
			}
			continue
		}
		if ch == '(' {
			depth++
			i++
			continue
		}
		if ch == ')' {
			if depth > 0 {
				depth--
			}
			i++
			continue
		}
		if isASCIILetterOrUnderscore(ch) {
			start := i
			i++
			for i < n && (isASCIILetterOrUnderscore(s[i]) || (s[i] >= '0' && s[i] <= '9')) {
				i++
			}
			if depth == 0 && strings.EqualFold(s[start:i], kw) {
				return i
			}
			continue
		}
		i++
	}
	return -1
}

func trimOuterParens(s string) string {
	for strings.HasPrefix(s, "(") && strings.HasSuffix(s, ")") {
		depth := 0
		wrapsAll := true
		for i := 0; i < len(s); i++ {
			if s[i] == '(' {
				depth++
			} else if s[i] == ')' {
				depth--
				if depth == 0 && i < len(s)-1 {
					wrapsAll = false
					break
				}
			}
		}
		if !wrapsAll {
			break
		}
		s = strings.TrimSpace(s[1 : len(s)-1])
	}
	return s
}

func buildSequenceDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	rawEngine := strings.ToLower(strings.TrimSpace(d.Engine()))
	family := BaseSQLFamily(rawEngine)
	if family != "postgresql" && family != "mssql" && family != "oracle" && family != "dm" && rawEngine != "mariadb" && rawEngine != "tidb" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持序列（SEQUENCE）对象")
	}
	seq := spec.Sequence
	if seq == nil || strings.TrimSpace(seq.Name) == "" {
		return nil, rpc.Error("BAD_PARAMS", "序列操作需要提供序列名称")
	}
	isAlter := spec.Action == "alter_sequence"
	verb := "CREATE SEQUENCE "
	if isAlter {
		verb = "ALTER SEQUENCE "
	}
	var b strings.Builder
	b.WriteString(verb)
	if !isAlter && spec.IfNotExists && (family == "postgresql" || rawEngine == "mariadb" || rawEngine == "tidb") {
		b.WriteString("IF NOT EXISTS ")
	}
	b.WriteString(d.QuoteTable(spec.Database, spec.Schema, seq.Name))
	if !isAlter && seq.DataType != "" && (family == "postgresql" || family == "mssql") {
		b.WriteString(" AS " + seq.DataType)
	}
	if seq.IncrementBy != nil {
		fmt.Fprintf(&b, " INCREMENT BY %d", *seq.IncrementBy)
	}
	if !isAlter && seq.StartWith != nil {
		fmt.Fprintf(&b, " START WITH %d", *seq.StartWith)
	}
	if isAlter && seq.RestartWith != nil {
		fmt.Fprintf(&b, " RESTART WITH %d", *seq.RestartWith)
	}
	if seq.MinValue != nil {
		fmt.Fprintf(&b, " MINVALUE %d", *seq.MinValue)
	}
	if seq.MaxValue != nil {
		fmt.Fprintf(&b, " MAXVALUE %d", *seq.MaxValue)
	}
	if seq.CacheSize != nil && *seq.CacheSize > 0 {
		fmt.Fprintf(&b, " CACHE %d", *seq.CacheSize)
	}
	if seq.Cycle {
		b.WriteString(" CYCLE")
	} else if !isAlter {
		b.WriteString(" NO CYCLE")
	}
	if seq.OwnedBy != "" && family == "postgresql" {
		b.WriteString(" OWNED BY " + seq.OwnedBy)
	}
	return []string{b.String()}, nil
}

func formatDefaultValue(d Dialect, c ColumnDef) string {
	if c.DefaultValue == nil {
		return ""
	}
	v := strings.TrimSpace(*c.DefaultValue)
	if v == "" {
		return ""
	}
	if c.DefaultIsExpr {
		return v
	}
	// Preserve already-quoted literals or common SQL keywords/expressions
	up := strings.ToUpper(v)
	if strings.HasPrefix(v, "'") || strings.HasPrefix(v, "(") ||
		up == "NULL" || up == "TRUE" || up == "FALSE" ||
		up == "CURRENT_TIMESTAMP" || up == "CURRENT_DATE" || up == "CURRENT_TIME" ||
		up == "NOW()" || up == "GETDATE()" || up == "SYSDATE" || up == "SYSTIMESTAMP" {
		return v
	}
	// Numeric literal check
	isNum := true
	for idx, ch := range v {
		if (ch >= '0' && ch <= '9') || ch == '.' || (idx == 0 && (ch == '-' || ch == '+')) {
			continue
		}
		isNum = false
		break
	}
	if isNum {
		return v
	}
	return d.FormatLiteral(v)
}

func formatColumnDef(d Dialect, c ColumnDef, sqliteAutoPK bool) string {
	engine := BaseSQLFamily(d.Engine())
	colType := strings.TrimSpace(c.Type)
	if colType == "" {
		if engine == "clickhouse" {
			colType = "String"
		} else {
			colType = "TEXT"
		}
	}
	var b strings.Builder
	b.WriteString(d.QuoteIdent(c.Name))
	b.WriteByte(' ')
	if sqliteAutoPK {
		b.WriteString("INTEGER PRIMARY KEY AUTOINCREMENT")
		return b.String()
	}
	if engine == "clickhouse" {
		if c.Nullable && !strings.HasPrefix(strings.ToLower(colType), "nullable(") && !strings.HasPrefix(strings.ToLower(colType), "array(") {
			b.WriteString("Nullable(" + colType + ")")
		} else {
			b.WriteString(colType)
		}
		if c.DefaultValue != nil && strings.TrimSpace(*c.DefaultValue) != "" {
			b.WriteString(" DEFAULT " + formatDefaultValue(d, c))
		}
		if c.Comment != "" {
			b.WriteString(" COMMENT " + d.FormatLiteral(c.Comment))
		}
		return b.String()
	}

	// Generated / Computed column handling
	if strings.TrimSpace(c.GeneratedExpr) != "" {
		switch engine {
		case "mssql":
			fmt.Fprintf(&b, "AS (%s)", strings.TrimSpace(c.GeneratedExpr))
			if c.GeneratedStored {
				b.WriteString(" PERSISTED")
			}
			if !c.Nullable && c.GeneratedStored {
				b.WriteString(" NOT NULL")
			}
			return b.String()
		default:
			b.WriteString(colType)
			fmt.Fprintf(&b, " GENERATED ALWAYS AS (%s)", strings.TrimSpace(c.GeneratedExpr))
			if c.GeneratedStored {
				b.WriteString(" STORED")
			} else if engine != "postgresql" {
				b.WriteString(" VIRTUAL")
			} else {
				b.WriteString(" STORED")
			}
			if !c.Nullable && engine != "sqlite" {
				b.WriteString(" NOT NULL")
			}
			return b.String()
		}
	}

	if engine == "postgresql" && c.AutoIncrement {
		lt := strings.ToLower(colType)
		switch {
		case strings.Contains(lt, "bigint") || lt == "int8":
			b.WriteString("BIGSERIAL")
		case strings.Contains(lt, "smallint") || lt == "int2":
			b.WriteString("SMALLSERIAL")
		default:
			b.WriteString("SERIAL")
		}
	} else {
		b.WriteString(colType)
		if (engine == "mysql" || engine == "mariadb") && c.Unsigned && !strings.Contains(strings.ToLower(colType), "unsigned") {
			b.WriteString(" UNSIGNED")
		}
		if (engine == "mysql" || engine == "mariadb") && c.Zerofill && !strings.Contains(strings.ToLower(colType), "zerofill") {
			b.WriteString(" ZEROFILL")
		}
	}

	if (engine == "mysql" || engine == "mariadb") && c.Charset != "" {
		b.WriteString(" CHARACTER SET " + c.Charset)
	}
	if c.Collation != "" && (engine == "mysql" || engine == "mariadb" || engine == "postgresql" || engine == "mssql") {
		b.WriteString(" COLLATE " + c.Collation)
	}

	if (engine == "mssql" || engine == "dm") && c.AutoIncrement {
		b.WriteString(" IDENTITY(1,1)")
	}
	if engine == "oracle" && c.AutoIncrement {
		b.WriteString(" GENERATED BY DEFAULT AS IDENTITY")
	}

	if c.DefaultValue != nil && strings.TrimSpace(*c.DefaultValue) != "" {
		if engine == "oracle" || engine == "dm" {
			b.WriteString(" DEFAULT " + formatDefaultValue(d, c))
		}
	}

	if !c.Nullable {
		b.WriteString(" NOT NULL")
	}
	if c.Unique && !c.PrimaryKey {
		b.WriteString(" UNIQUE")
	}
	if (engine == "mysql" || engine == "mariadb") && c.AutoIncrement {
		b.WriteString(" AUTO_INCREMENT")
	}
	if engine != "oracle" && engine != "dm" && c.DefaultValue != nil && strings.TrimSpace(*c.DefaultValue) != "" {
		b.WriteString(" DEFAULT " + formatDefaultValue(d, c))
	}
	if (engine == "mysql" || engine == "mariadb") && strings.TrimSpace(c.OnUpdate) != "" {
		b.WriteString(" ON UPDATE " + strings.TrimSpace(c.OnUpdate))
	}
	if (engine == "mysql" || engine == "mariadb") && c.Comment != "" {
		b.WriteString(" COMMENT " + d.FormatLiteral(c.Comment))
	}
	return b.String()
}

func hasAutoIncrement(cols []ColumnDef, name string) bool {
	for _, c := range cols {
		if c.Name == name && c.AutoIncrement {
			return true
		}
	}
	return false
}

func columnChanged(a, b ColumnDef) bool {
	return !strings.EqualFold(strings.TrimSpace(a.Type), strings.TrimSpace(b.Type)) ||
		a.Nullable != b.Nullable ||
		a.AutoIncrement != b.AutoIncrement ||
		a.Unique != b.Unique ||
		a.Unsigned != b.Unsigned ||
		a.Zerofill != b.Zerofill ||
		ptrStr(a.DefaultValue) != ptrStr(b.DefaultValue) ||
		a.DefaultIsExpr != b.DefaultIsExpr ||
		a.OnUpdate != b.OnUpdate ||
		a.GeneratedExpr != b.GeneratedExpr ||
		a.GeneratedStored != b.GeneratedStored ||
		a.Charset != b.Charset ||
		a.Collation != b.Collation ||
		a.Comment != b.Comment
}

func ptrStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func quoteSlice(d Dialect, items []string) []string {
	out := make([]string, len(items))
	for i, s := range items {
		out[i] = d.QuoteIdent(s)
	}
	return out
}
