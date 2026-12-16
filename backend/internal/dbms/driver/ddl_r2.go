package driver

import (
	"fmt"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

// mergeTableSpecOptions merges optional top-level table/partition spec overrides onto a copy of TableInspect.
func mergeTableSpecOptions(tbl TableInspect, spec DDLChangeSpec) TableInspect {
	out := tbl
	if out.StorageEngine == "" && spec.StorageEngine != "" {
		out.StorageEngine = spec.StorageEngine
	}
	if out.Charset == "" && spec.Charset != "" {
		out.Charset = spec.Charset
	}
	if out.Collation == "" && spec.Collation != "" {
		out.Collation = spec.Collation
	}
	if out.Comment == "" && spec.Comment != "" {
		out.Comment = spec.Comment
	}
	if out.AutoIncrement == nil && spec.AutoIncrement != nil {
		out.AutoIncrement = spec.AutoIncrement
	}
	if out.RowFormat == "" && spec.RowFormat != "" {
		out.RowFormat = spec.RowFormat
	}
	if out.Tablespace == "" && spec.Tablespace != "" {
		out.Tablespace = spec.Tablespace
	}
	if out.Compression == "" && spec.Compression != "" {
		out.Compression = spec.Compression
	}
	if out.Fillfactor == nil && spec.Fillfactor != nil {
		out.Fillfactor = spec.Fillfactor
	}
	if !out.Unlogged && spec.Unlogged != nil && *spec.Unlogged {
		out.Unlogged = true
	}
	if !out.WithoutRowID && spec.WithoutRowID != nil && *spec.WithoutRowID {
		out.WithoutRowID = true
	}
	if !out.Strict && spec.Strict != nil && *spec.Strict {
		out.Strict = true
	}
	if out.PartitionStrategy == "" && spec.PartitionStrategy != "" {
		out.PartitionStrategy = spec.PartitionStrategy
	}
	if out.PartitionExpression == "" && spec.PartitionExpression != "" {
		out.PartitionExpression = spec.PartitionExpression
	}
	if out.SubpartitionStrategy == "" && spec.SubpartitionStrategy != "" {
		out.SubpartitionStrategy = spec.SubpartitionStrategy
	}
	if out.SubpartitionExpression == "" && spec.SubpartitionExpression != "" {
		out.SubpartitionExpression = spec.SubpartitionExpression
	}
	if len(out.Partitions) == 0 && len(spec.Partitions) > 0 {
		out.Partitions = spec.Partitions
	}
	return out
}

// formatMySQLPartitionClause renders MySQL/MariaDB PARTITION BY ... [SUBPARTITION BY ...] (...) clause.
func formatMySQLPartitionClause(d Dialect, strategy, expr, subStrategy, subExpr string, parts []PartitionDef) string {
	strat := strings.ToUpper(strings.TrimSpace(strategy))
	if strat == "" {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "\nPARTITION BY %s(%s)", strat, strings.TrimSpace(expr))
	subStrat := strings.ToUpper(strings.TrimSpace(subStrategy))
	if subStrat != "" {
		fmt.Fprintf(&b, "\nSUBPARTITION BY %s(%s)", subStrat, strings.TrimSpace(subExpr))
	}
	if len(parts) > 0 {
		if (strat == "HASH" || strat == "LINEAR HASH" || strat == "KEY" || strat == "LINEAR KEY") &&
			len(parts) == 1 && strings.TrimSpace(parts[0].Name) == "" && strings.TrimSpace(parts[0].Values) != "" {
			b.WriteString("\nPARTITIONS " + strings.TrimSpace(parts[0].Values))
			return b.String()
		}
		var pLines []string
		for _, p := range parts {
			if strings.TrimSpace(p.Name) == "" {
				continue
			}
			pLines = append(pLines, "  "+formatMySQLPartitionDef(d, strat, p))
		}
		if len(pLines) > 0 {
			b.WriteString(" (\n" + strings.Join(pLines, ",\n") + "\n)")
		}
	}
	return b.String()
}

func hasBalancedOuterParens(s string) bool {
	if len(s) < 2 || s[0] != '(' || s[len(s)-1] != ')' {
		return false
	}
	depth := 0
	inSingle := false
	inDouble := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inSingle {
			if ch == '\'' {
				if i+1 < len(s) && s[i+1] == '\'' {
					i++
					continue
				}
				inSingle = false
			}
			continue
		}
		if inDouble {
			if ch == '"' {
				if i+1 < len(s) && s[i+1] == '"' {
					i++
					continue
				}
				inDouble = false
			}
			continue
		}
		switch ch {
		case '\'':
			inSingle = true
		case '"':
			inDouble = true
		case '(':
			depth++
		case ')':
			depth--
			if depth == 0 && i < len(s)-1 {
				return false
			}
			if depth < 0 {
				return false
			}
		}
	}
	return depth == 0
}

// stripLeadingSQLKeywords strips a sequence of space-separated SQL keywords (case-insensitive)
// from the start of s, requiring a clean delimiter (whitespace, '(', or end of string) after the last keyword.
func stripLeadingSQLKeywords(s string, keywords ...string) (string, bool) {
	rest := strings.TrimSpace(s)
	for idx, kw := range keywords {
		if len(rest) < len(kw) || !strings.EqualFold(rest[:len(kw)], kw) {
			return s, false
		}
		after := rest[len(kw):]
		if len(after) > 0 {
			ch := after[0]
			isLast := idx == len(keywords)-1
			if ch != ' ' && ch != '\t' && ch != '\r' && ch != '\n' && (!isLast || ch != '(') {
				return s, false
			}
		}
		rest = strings.TrimSpace(after)
	}
	return rest, true
}

func wrapParenthesizedList(val string) string {
	val = strings.TrimSpace(val)
	if hasBalancedOuterParens(val) {
		return val
	}
	return "(" + val + ")"
}

func formatMySQLPartitionDef(d Dialect, strategy string, p PartitionDef) string {
	var b strings.Builder
	b.WriteString("PARTITION " + d.QuoteIdent(strings.TrimSpace(p.Name)))
	vals := strings.TrimSpace(p.Values)
	strat := strings.ToUpper(strings.TrimSpace(strategy))
	if vals != "" {
		switch {
		case strings.HasPrefix(strat, "RANGE"):
			expr := vals
			if stripped, ok := stripLeadingSQLKeywords(expr, "VALUES"); ok {
				expr = stripped
			}
			if stripped, ok := stripLeadingSQLKeywords(expr, "LESS", "THAN"); ok {
				expr = stripped
			}
			if strings.EqualFold(expr, "MAXVALUE") {
				if strings.Contains(strat, "COLUMNS") {
					b.WriteString(" VALUES LESS THAN (MAXVALUE)")
				} else {
					b.WriteString(" VALUES LESS THAN MAXVALUE")
				}
			} else {
				b.WriteString(" VALUES LESS THAN " + wrapParenthesizedList(expr))
			}
		case strings.HasPrefix(strat, "LIST"):
			expr := vals
			if stripped, ok := stripLeadingSQLKeywords(expr, "VALUES"); ok {
				expr = stripped
			}
			if stripped, ok := stripLeadingSQLKeywords(expr, "IN"); ok {
				expr = stripped
			}
			b.WriteString(" VALUES IN " + wrapParenthesizedList(expr))
		default:
			b.WriteString(" " + vals)
		}
	}
	if ts := strings.TrimSpace(p.Tablespace); ts != "" {
		b.WriteString(" TABLESPACE = " + d.QuoteIdent(ts))
	}
	if cmt := strings.TrimSpace(p.Comment); cmt != "" {
		b.WriteString(" COMMENT = " + d.FormatLiteral(cmt))
	}
	if len(p.Subpartitions) > 0 {
		subParts := make([]string, 0, len(p.Subpartitions))
		for _, sp := range p.Subpartitions {
			if strings.TrimSpace(sp.Name) == "" {
				continue
			}
			var sb strings.Builder
			sb.WriteString("SUBPARTITION " + d.QuoteIdent(strings.TrimSpace(sp.Name)))
			if ts := strings.TrimSpace(sp.Tablespace); ts != "" {
				sb.WriteString(" TABLESPACE = " + d.QuoteIdent(ts))
			}
			if cmt := strings.TrimSpace(sp.Comment); cmt != "" {
				sb.WriteString(" COMMENT = " + d.FormatLiteral(cmt))
			}
			subParts = append(subParts, sb.String())
		}
		if len(subParts) > 0 {
			b.WriteString(" (" + strings.Join(subParts, ", ") + ")")
		}
	}
	return b.String()
}

// formatPGPartitionChildSQL builds `CREATE TABLE <child> PARTITION OF <parent> <bound> [TABLESPACE ...]`.
func formatPGPartitionChildSQL(d Dialect, schema, parentTarget, strategy string, p PartitionDef) string {
	childTarget := d.QuoteTable("", schema, strings.TrimSpace(p.Name))
	raw := strings.TrimSpace(p.Values)
	strat := strings.ToUpper(strings.TrimSpace(strategy))
	var bound string

	if raw == "" || strings.EqualFold(raw, "DEFAULT") {
		bound = "DEFAULT"
	} else {
		expr := raw
		if stripped, ok := stripLeadingSQLKeywords(expr, "FOR", "VALUES"); ok {
			expr = stripped
		} else if stripped, ok := stripLeadingSQLKeywords(expr, "VALUES"); ok {
			expr = stripped
		}
		switch strat {
		case "LIST":
			if stripped, ok := stripLeadingSQLKeywords(expr, "IN"); ok {
				expr = stripped
			}
			bound = "FOR VALUES IN " + wrapParenthesizedList(expr)
		case "RANGE":
			if _, ok := stripLeadingSQLKeywords(expr, "FROM"); ok {
				bound = "FOR VALUES " + expr
			} else if stripped, ok := stripLeadingSQLKeywords(expr, "LESS", "THAN"); ok {
				bound = "FOR VALUES FROM (MINVALUE) TO " + wrapParenthesizedList(stripped)
			} else {
				bound = "FOR VALUES " + expr
			}
		case "HASH":
			if stripped, ok := stripLeadingSQLKeywords(expr, "WITH"); ok {
				expr = stripped
			}
			bound = "FOR VALUES WITH " + wrapParenthesizedList(expr)
		default:
			bound = "FOR VALUES " + expr
		}
	}
	stmt := fmt.Sprintf("CREATE TABLE %s PARTITION OF %s %s", childTarget, parentTarget, bound)
	if ts := strings.TrimSpace(p.Tablespace); ts != "" {
		stmt += " TABLESPACE " + d.QuoteIdent(ts)
	}
	return stmt
}

// formatOraclePartitionClause renders Oracle/DM8 PARTITION BY clause.
func formatOraclePartitionClause(d Dialect, strategy, expr string, parts []PartitionDef) string {
	strat := strings.ToUpper(strings.TrimSpace(strategy))
	if strat == "" {
		return ""
	}
	var b strings.Builder
	fmt.Fprintf(&b, "\nPARTITION BY %s (%s)", strat, strings.TrimSpace(expr))
	if len(parts) > 0 {
		var pLines []string
		for _, p := range parts {
			if strings.TrimSpace(p.Name) == "" {
				continue
			}
			var pb strings.Builder
			pb.WriteString("  PARTITION " + d.QuoteIdent(strings.TrimSpace(p.Name)))
			vals := strings.TrimSpace(p.Values)
			if vals != "" {
				switch {
				case strings.HasPrefix(strat, "RANGE"):
					valExpr := vals
					if stripped, ok := stripLeadingSQLKeywords(valExpr, "VALUES"); ok {
						valExpr = stripped
					}
					if stripped, ok := stripLeadingSQLKeywords(valExpr, "LESS", "THAN"); ok {
						valExpr = stripped
					}
					pb.WriteString(" VALUES LESS THAN " + wrapParenthesizedList(valExpr))
				case strings.HasPrefix(strat, "LIST"):
					valExpr := vals
					if stripped, ok := stripLeadingSQLKeywords(valExpr, "VALUES"); ok {
						valExpr = stripped
					}
					if stripped, ok := stripLeadingSQLKeywords(valExpr, "IN"); ok {
						valExpr = stripped
					}
					pb.WriteString(" VALUES " + wrapParenthesizedList(valExpr))
				default:
					pb.WriteString(" " + vals)
				}
			}
			if ts := strings.TrimSpace(p.Tablespace); ts != "" {
				pb.WriteString(" TABLESPACE " + d.QuoteIdent(ts))
			}
			pLines = append(pLines, pb.String())
		}
		if len(pLines) > 0 {
			b.WriteString(" (\n" + strings.Join(pLines, ",\n") + "\n)")
		}
	}
	return b.String()
}

// appendTableOptionAndPartitionAlterStmts appends ALTER TABLE statements for Wave R2 table options and partitions.
func appendTableOptionAndPartitionAlterStmts(
	d Dialect,
	engine, database, schema, target string,
	prev, cur TableInspect,
	spec DDLChangeSpec,
	stmts *[]string,
	warnings *[]string,
	destructive *bool,
) {
	// Effective option values (cur takes precedence, falling back to top-level spec)
	newRowFmt := strings.TrimSpace(cur.RowFormat)
	if newRowFmt == "" {
		newRowFmt = strings.TrimSpace(spec.RowFormat)
	}
	newTS := strings.TrimSpace(cur.Tablespace)
	if newTS == "" {
		newTS = strings.TrimSpace(spec.Tablespace)
	}
	newComp := strings.TrimSpace(cur.Compression)
	if newComp == "" {
		newComp = strings.TrimSpace(spec.Compression)
	}
	newFill := cur.Fillfactor
	if newFill == nil {
		newFill = spec.Fillfactor
	}
	newUnlogged := cur.Unlogged
	if spec.Unlogged != nil {
		newUnlogged = *spec.Unlogged
	}

	switch engine {
	case "mysql", "mariadb":
		if newRowFmt != "" && !strings.EqualFold(strings.TrimSpace(prev.RowFormat), newRowFmt) {
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s ROW_FORMAT = %s", target, strings.ToUpper(newRowFmt)))
		}
		if newComp != "" && !strings.EqualFold(strings.TrimSpace(prev.Compression), newComp) {
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s COMPRESSION = %s", target, d.FormatLiteral(newComp)))
		}
		if newTS != "" && !strings.EqualFold(strings.TrimSpace(prev.Tablespace), newTS) {
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s TABLESPACE %s", target, d.QuoteIdent(newTS)))
		}

		// Partition diff for MySQL/MariaDB
		newStrat := strings.ToUpper(strings.TrimSpace(firstNonEmpty(cur.PartitionStrategy, spec.PartitionStrategy)))
		newExpr := strings.TrimSpace(firstNonEmpty(cur.PartitionExpression, spec.PartitionExpression))
		newSubStrat := strings.ToUpper(strings.TrimSpace(firstNonEmpty(cur.SubpartitionStrategy, spec.SubpartitionStrategy)))
		newSubExpr := strings.TrimSpace(firstNonEmpty(cur.SubpartitionExpression, spec.SubpartitionExpression))
		curParts := cur.Partitions
		if len(curParts) == 0 && len(spec.Partitions) > 0 {
			curParts = spec.Partitions
		}
		prevStrat := strings.ToUpper(strings.TrimSpace(prev.PartitionStrategy))
		if prevStrat != "" && newStrat == "" && len(curParts) == 0 {
			*destructive = true
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s REMOVE PARTITIONING", target))
			*warnings = append(*warnings, "将移除表的分区定义并重组数据")
		} else if prevStrat == "" && newStrat != "" {
			clause := formatMySQLPartitionClause(d, newStrat, newExpr, newSubStrat, newSubExpr, curParts)
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s%s", target, clause))
		} else if newStrat != "" {
			prevPartMap := map[string]PartitionDef{}
			for _, p := range prev.Partitions {
				prevPartMap[p.Name] = p
			}
			curPartMap := map[string]PartitionDef{}
			for _, p := range curParts {
				curPartMap[p.Name] = p
			}
			for _, oldP := range prev.Partitions {
				if _, ok := curPartMap[oldP.Name]; !ok && strings.TrimSpace(oldP.Name) != "" {
					*destructive = true
					*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s DROP PARTITION %s", target, d.QuoteIdent(oldP.Name)))
					*warnings = append(*warnings, fmt.Sprintf("将永久删除分区 %s 及其全部数据", oldP.Name))
				}
			}
			var added []string
			for _, newP := range curParts {
				if _, ok := prevPartMap[newP.Name]; !ok && strings.TrimSpace(newP.Name) != "" {
					added = append(added, formatMySQLPartitionDef(d, newStrat, newP))
				}
			}
			if len(added) > 0 {
				*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s ADD PARTITION (%s)", target, strings.Join(added, ", ")))
			}
		}

	case "postgresql":
		if prev.Unlogged != newUnlogged {
			if newUnlogged {
				*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s SET UNLOGGED", target))
			} else {
				*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s SET LOGGED", target))
			}
		}
		if newTS != "" && !strings.EqualFold(strings.TrimSpace(prev.Tablespace), newTS) {
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s SET TABLESPACE %s", target, d.QuoteIdent(newTS)))
		}
		if newFill != nil && *newFill > 0 && (prev.Fillfactor == nil || *prev.Fillfactor != *newFill) {
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s SET (fillfactor = %d)", target, *newFill))
		}

		// Partition diff for PostgreSQL
		strat := strings.ToUpper(strings.TrimSpace(firstNonEmpty(cur.PartitionStrategy, spec.PartitionStrategy, prev.PartitionStrategy)))
		curParts := cur.Partitions
		if len(curParts) == 0 && len(spec.Partitions) > 0 {
			curParts = spec.Partitions
		}
		if strat != "" {
			prevPartMap := map[string]PartitionDef{}
			for _, p := range prev.Partitions {
				prevPartMap[p.Name] = p
			}
			curPartMap := map[string]PartitionDef{}
			for _, p := range curParts {
				curPartMap[p.Name] = p
			}
			for _, oldP := range prev.Partitions {
				if _, ok := curPartMap[oldP.Name]; !ok && strings.TrimSpace(oldP.Name) != "" {
					*destructive = true
					childTarget := d.QuoteTable("", schema, oldP.Name)
					*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s DETACH PARTITION %s", target, childTarget))
					*warnings = append(*warnings, fmt.Sprintf("将从父表分离分区 %s", oldP.Name))
				}
			}
			for _, newP := range curParts {
				if _, ok := prevPartMap[newP.Name]; !ok && strings.TrimSpace(newP.Name) != "" {
					*stmts = append(*stmts, formatPGPartitionChildSQL(d, schema, target, strat, newP))
				}
			}
		}

	case "oracle", "dm":
		if newTS != "" && !strings.EqualFold(strings.TrimSpace(prev.Tablespace), newTS) {
			*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s MOVE TABLESPACE %s", target, d.QuoteIdent(newTS)))
		}
		if newComp != "" && !strings.EqualFold(strings.TrimSpace(prev.Compression), newComp) {
			if strings.EqualFold(newComp, "NONE") || strings.EqualFold(newComp, "NOCOMPRESS") {
				*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s NOCOMPRESS", target))
			} else if strings.EqualFold(newComp, "BASIC") || strings.EqualFold(newComp, "COMPRESS") {
				*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s COMPRESS", target))
			} else {
				*stmts = append(*stmts, fmt.Sprintf("ALTER TABLE %s COMPRESS FOR %s", target, strings.ToUpper(newComp)))
			}
		}
	}
	_ = database
}

// buildRefreshMaterializedViewDDL generates REFRESH MATERIALIZED VIEW / DBMS_MVIEW.REFRESH / SYSTEM REFRESH VIEW DDL.
func buildRefreshMaterializedViewDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	name := firstNonEmpty(spec.ObjectName)
	if name == "" && spec.View != nil {
		name = strings.TrimSpace(spec.View.Name)
	}
	if name == "" && spec.Table != nil {
		name = strings.TrimSpace(spec.Table.Name)
	}
	if name == "" {
		return nil, rpc.Error("BAD_PARAMS", "刷新物化视图需要指定视图名称")
	}
	target := d.QuoteTable(spec.Database, spec.Schema, name)

	switch engine {
	case "postgresql":
		var b strings.Builder
		b.WriteString("REFRESH MATERIALIZED VIEW ")
		if spec.Concurrently {
			b.WriteString("CONCURRENTLY ")
		}
		b.WriteString(target)
		if spec.WithData != nil {
			if *spec.WithData {
				b.WriteString(" WITH DATA")
			} else {
				b.WriteString(" WITH NO DATA")
			}
		}
		return []string{b.String()}, nil
	case "oracle", "dm":
		mvRef := name
		if strings.TrimSpace(spec.Schema) != "" {
			mvRef = strings.TrimSpace(spec.Schema) + "." + name
		}
		method := "C"
		if spec.Concurrently {
			method = "?"
		}
		return []string{fmt.Sprintf("BEGIN DBMS_MVIEW.REFRESH(%s, %s); END;", d.FormatLiteral(mvRef), d.FormatLiteral(method))}, nil
	case "clickhouse":
		return []string{"SYSTEM REFRESH VIEW " + target}, nil
	default:
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持刷新物化视图")
	}
}

// buildToggleTriggerDDL generates ENABLE/DISABLE TRIGGER DDL for PG/MSSQL/Oracle and clear dialect errors for MySQL/SQLite.
func buildToggleTriggerDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	trigName := strings.TrimSpace(spec.ObjectName)
	tblName := ""
	enabled := true
	if spec.Trigger != nil {
		if trigName == "" {
			trigName = strings.TrimSpace(spec.Trigger.Name)
		}
		tblName = strings.TrimSpace(spec.Trigger.TableName)
		if spec.Trigger.Enabled != nil {
			enabled = *spec.Trigger.Enabled
		}
	}
	if spec.Table != nil && tblName == "" {
		tblName = strings.TrimSpace(spec.Table.Name)
	}
	if spec.Enabled != nil {
		enabled = *spec.Enabled
	}
	if trigName == "" {
		return nil, rpc.Error("BAD_PARAMS", "启停触发器需要指定触发器名称")
	}

	verb := "ENABLE"
	if !enabled {
		verb = "DISABLE"
	}

	switch engine {
	case "postgresql":
		if tblName == "" {
			return nil, rpc.Error("BAD_PARAMS", "PostgreSQL 启用或禁用触发器需要指定所属表名")
		}
		return []string{fmt.Sprintf("ALTER TABLE %s %s TRIGGER %s",
			d.QuoteTable(spec.Database, spec.Schema, tblName), verb, d.QuoteIdent(trigName))}, nil
	case "mssql":
		if tblName == "" {
			return nil, rpc.Error("BAD_PARAMS", "SQL Server 启用或禁用触发器需要指定所属表名")
		}
		return []string{fmt.Sprintf("ALTER TABLE %s %s TRIGGER %s",
			d.QuoteTable(spec.Database, spec.Schema, tblName), verb, d.QuoteIdent(trigName))}, nil
	case "oracle", "dm":
		return []string{fmt.Sprintf("ALTER TRIGGER %s %s",
			d.QuoteTable("", spec.Schema, trigName), verb)}, nil
	case "mysql", "mariadb":
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "MySQL/MariaDB 原生不支持单独启用或禁用触发器，请通过删除/重建触发器或调整触发条件实现")
	case "sqlite":
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 原生不支持单独启用或禁用触发器，请通过删除或重建触发器实现")
	default:
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持启用或禁用触发器")
	}
}

// buildToggleEventDDL generates ALTER EVENT ... ENABLE/DISABLE DDL for MySQL/MariaDB.
func buildToggleEventDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	if engine != "mysql" && engine != "mariadb" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "仅 MySQL/MariaDB 支持启用或禁用定时事件（EVENT）")
	}
	evName := strings.TrimSpace(spec.ObjectName)
	enabled := true
	if spec.Event != nil {
		if evName == "" {
			evName = strings.TrimSpace(spec.Event.Name)
		}
		if strings.EqualFold(strings.TrimSpace(spec.Event.Status), "DISABLED") {
			enabled = false
		}
	}
	if spec.Enabled != nil {
		enabled = *spec.Enabled
	}
	if evName == "" {
		return nil, rpc.Error("BAD_PARAMS", "启停定时事件需要指定事件名称")
	}
	verb := "ENABLE"
	if !enabled {
		verb = "DISABLE"
	}
	return []string{fmt.Sprintf("ALTER EVENT %s %s", d.QuoteTable(spec.Database, "", evName), verb)}, nil
}

// buildSetSequenceValueDDL generates setval() for PG or ALTER SEQUENCE ... RESTART WITH for MariaDB/MySQL/MSSQL/Oracle.
func buildSetSequenceValueDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	seqName := strings.TrimSpace(spec.ObjectName)
	var valPtr *int64
	isCalled := true
	if spec.Sequence != nil {
		if seqName == "" {
			seqName = strings.TrimSpace(spec.Sequence.Name)
		}
		if spec.Sequence.CurrentValue != nil {
			valPtr = spec.Sequence.CurrentValue
		} else if spec.Sequence.RestartWith != nil {
			valPtr = spec.Sequence.RestartWith
		}
		if spec.Sequence.IsCalled != nil {
			isCalled = *spec.Sequence.IsCalled
		}
	}
	if spec.SequenceValue != nil {
		valPtr = spec.SequenceValue
	}
	if spec.SequenceIsCalled != nil {
		isCalled = *spec.SequenceIsCalled
	}
	if seqName == "" || valPtr == nil {
		return nil, rpc.Error("BAD_PARAMS", "设置序列当前值需要指定序列名称与目标数值（sequenceValue）")
	}

	switch engine {
	case "postgresql":
		target := d.QuoteTable("", spec.Schema, seqName)
		calledLiteral := "true"
		if !isCalled {
			calledLiteral = "false"
		}
		return []string{fmt.Sprintf("SELECT setval(%s, %d, %s)", d.FormatLiteral(target), *valPtr, calledLiteral)}, nil
	case "mysql", "mariadb", "mssql", "oracle", "dm":
		target := d.QuoteTable(spec.Database, spec.Schema, seqName)
		return []string{fmt.Sprintf("ALTER SEQUENCE %s RESTART WITH %d", target, *valPtr)}, nil
	default:
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持设置序列（SEQUENCE）当前值")
	}
}

// buildPackageDDL generates Oracle/OceanBase-Oracle CREATE [OR REPLACE] PACKAGE / PACKAGE BODY DDL.
func buildPackageDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	if engine != "oracle" && engine != "dm" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "仅 Oracle / OceanBase-Oracle / 达梦 DM8 支持程序包（PACKAGE）对象")
	}
	name := strings.TrimSpace(spec.ObjectName)
	pkgSpec := strings.TrimSpace(spec.PackageSpec)
	if pkgSpec == "" {
		pkgSpec = strings.TrimSpace(spec.Definition)
	}
	pkgBody := strings.TrimSpace(spec.PackageBody)
	if name == "" && pkgSpec == "" && pkgBody == "" {
		return nil, rpc.Error("BAD_PARAMS", "程序包操作需要提供名称或程序包规范/主体定义")
	}
	if pkgSpec == "" && pkgBody == "" {
		return nil, rpc.Error("BAD_PARAMS", "程序包操作需要提供规范（packageSpec）或主体（packageBody）定义")
	}

	verb := "CREATE"
	if spec.Action == "alter_package" || spec.OrReplace {
		verb = "CREATE OR REPLACE"
	}
	target := d.QuoteTable("", spec.Schema, name)
	var stmts []string

	if pkgSpec != "" {
		if strings.HasPrefix(strings.ToUpper(pkgSpec), "CREATE ") {
			stmts = append(stmts, strings.TrimRight(pkgSpec, "; \t\r\n"))
		} else {
			if name == "" {
				return nil, rpc.Error("BAD_PARAMS", "创建程序包规范需要指定程序包名称")
			}
			stmts = append(stmts, fmt.Sprintf("%s PACKAGE %s AS\n%s\nEND %s", verb, target, strings.TrimRight(pkgSpec, "; \t\r\n"), d.QuoteIdent(name)))
		}
	}
	if pkgBody != "" {
		if strings.HasPrefix(strings.ToUpper(pkgBody), "CREATE ") {
			stmts = append(stmts, strings.TrimRight(pkgBody, "; \t\r\n"))
		} else {
			if name == "" {
				return nil, rpc.Error("BAD_PARAMS", "创建程序包主体需要指定程序包名称")
			}
			stmts = append(stmts, fmt.Sprintf("%s PACKAGE BODY %s AS\n%s\nEND %s", verb, target, strings.TrimRight(pkgBody, "; \t\r\n"), d.QuoteIdent(name)))
		}
	}
	return stmts, nil
}

// buildSynonymDDL generates Oracle/OceanBase-Oracle/MSSQL/DM8 CREATE [OR REPLACE] [PUBLIC] SYNONYM DDL.
func buildSynonymDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	if engine != "oracle" && engine != "mssql" && engine != "dm" {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持同义词（SYNONYM）对象")
	}
	name := strings.TrimSpace(spec.ObjectName)
	synTarget := strings.TrimSpace(spec.SynonymTarget)
	if synTarget == "" {
		synTarget = strings.TrimSpace(spec.Definition)
	}
	if name == "" || synTarget == "" {
		return nil, rpc.Error("BAD_PARAMS", "创建同义词需要指定同义词名称与目标对象（synonymTarget）")
	}
	switch engine {
	case "oracle", "dm":
		verb := "CREATE"
		if spec.OrReplace {
			verb = "CREATE OR REPLACE"
		}
		pub := ""
		synName := d.QuoteTable("", spec.Schema, name)
		if spec.IsPublic {
			pub = " PUBLIC"
			synName = d.QuoteIdent(name)
		}
		return []string{fmt.Sprintf("%s%s SYNONYM %s FOR %s", verb, pub, synName, synTarget)}, nil
	case "mssql":
		synName := d.QuoteTable(spec.Database, spec.Schema, name)
		return []string{fmt.Sprintf("CREATE SYNONYM %s FOR %s", synName, synTarget)}, nil
	default:
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持同义词（SYNONYM）对象")
	}
}

// buildTablespaceDDL generates Oracle/PG/MySQL/DM8 CREATE TABLESPACE DDL.
func buildTablespaceDDL(d Dialect, spec DDLChangeSpec) ([]string, error) {
	engine := BaseSQLFamily(d.Engine())
	name := firstNonEmpty(spec.ObjectName, spec.Tablespace)
	if name == "" {
		return nil, rpc.Error("BAD_PARAMS", "创建表空间需要指定表空间名称")
	}
	def := strings.TrimSpace(spec.Definition)
	switch engine {
	case "oracle", "dm":
		if def == "" {
			def = fmt.Sprintf("DATAFILE %s SIZE 100M AUTOEXTEND ON NEXT 16M", d.FormatLiteral(strings.ToLower(name)+".dbf"))
		}
		return []string{fmt.Sprintf("CREATE TABLESPACE %s %s", d.QuoteIdent(name), def)}, nil
	case "postgresql":
		if def == "" {
			return nil, rpc.Error("BAD_PARAMS", "PostgreSQL 创建表空间需要在 definition 中指定目录路径（如 LOCATION '/var/lib/postgresql/ts'）")
		}
		if !strings.HasPrefix(strings.ToUpper(def), "LOCATION") && !strings.HasPrefix(strings.ToUpper(def), "OWNER") {
			def = "LOCATION " + d.FormatLiteral(def)
		}
		return []string{fmt.Sprintf("CREATE TABLESPACE %s %s", d.QuoteIdent(name), def)}, nil
	case "mysql", "mariadb":
		if def == "" {
			def = fmt.Sprintf("ADD DATAFILE %s ENGINE=InnoDB", d.FormatLiteral(strings.ToLower(name)+".ibd"))
		}
		return []string{fmt.Sprintf("CREATE TABLESPACE %s %s", d.QuoteIdent(name), def)}, nil
	default:
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持创建表空间（TABLESPACE）")
	}
}
