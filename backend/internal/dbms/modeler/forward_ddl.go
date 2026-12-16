package modeler

import (
	"context"
	"fmt"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
)

// ForwardDDL generates Kahn-ordered target-dialect CREATE TABLE / CREATE INDEX / FOREIGN KEY
// (and optional reverse-ordered DROP TABLE IF EXISTS) statements from a persisted model or inline schema.
// If outputToken is specified, the generated SQL is atomically written to disk.
func (s *Service) ForwardDDL(ctx context.Context, params ForwardDDLParams) (ForwardDDLResult, error) {
	var schema ErSchema
	var sourceEngine string

	switch {
	case strings.TrimSpace(params.ModelID) != "":
		m, err := s.Get(ctx, params.ModelID)
		if err != nil {
			return ForwardDDLResult{}, err
		}
		schema = m.Schema
		sourceEngine = m.TargetEngine
	case params.Schema != nil:
		schema = normalizeSchema(*params.Schema)
	default:
		return ForwardDDLResult{}, rpc.Error("BAD_PARAMS", "正向生成 DDL 需要指定 modelId 或内联 schema")
	}

	targetEngine := strings.ToLower(strings.TrimSpace(firstNonEmpty(params.TargetEngine, sourceEngine, "postgresql")))
	if !isSupportedSQLEngine(targetEngine) {
		return ForwardDDLResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "正向生成 DDL 仅支持关系型 SQL 数据库方言")
	}
	if sourceEngine == "" {
		sourceEngine = targetEngine
	}

	drv, err := driver.Get(targetEngine)
	if err != nil {
		return ForwardDDLResult{}, err
	}
	dialect := drv.Dialect()
	if dialect == nil {
		return ForwardDDLResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "目标方言不支持 DDL 生成")
	}

	includeIndexes := true
	if params.IncludeIndexes != nil {
		includeIndexes = *params.IncludeIndexes
	}
	includeFKs := true
	if params.IncludeForeignKeys != nil {
		includeFKs = *params.IncludeForeignKeys
	}

	byKey := make(map[string]ErTable, len(schema.Tables))
	names := make([]string, 0, len(schema.Tables))
	for _, t := range schema.Tables {
		if strings.TrimSpace(t.Name) == "" {
			continue
		}
		k := strings.ToLower(t.Name)
		byKey[k] = t
		names = append(names, t.Name)
	}

	fkDeps := make(map[string][]string)
	for _, r := range schema.Relations {
		if strings.TrimSpace(r.SourceTable) != "" && strings.TrimSpace(r.TargetTable) != "" {
			fkDeps[r.SourceTable] = append(fkDeps[r.SourceTable], r.TargetTable)
		}
	}

	topoOrder, warnings := syncengine.TopoSortTables(names, fkDeps)

	statements := make([]string, 0, len(topoOrder)*2)

	// Optional DROP TABLE statements in REVERSE topological order (children before parents).
	if params.IncludeDrop {
		for i := len(topoOrder) - 1; i >= 0; i-- {
			tbl := byKey[strings.ToLower(topoOrder[i])]
			target := dialect.QuoteTable(schema.Database, firstNonEmpty(tbl.Schema, schema.Schema), tbl.Name)
			if targetEngine == "oracle" {
				statements = append(statements, fmt.Sprintf("DROP TABLE %s;", target))
			} else {
				statements = append(statements, fmt.Sprintf("DROP TABLE IF EXISTS %s;", target))
			}
		}
	}

	var relsForDDL []ErRelation
	if includeFKs {
		relsForDDL = schema.Relations
	}

	for _, name := range topoOrder {
		tbl, ok := byKey[strings.ToLower(name)]
		if !ok {
			continue
		}
		if len(tbl.Columns) == 0 {
			warnings = append(warnings, fmt.Sprintf("表 %s 未定义任何列，已跳过 DDL 生成", tbl.Name))
			continue
		}
		inspected := erTableToInspect(tbl, relsForDDL, schema.Database, schema.Schema)
		if !includeIndexes {
			inspected.Indexes = nil
		}
		if !includeFKs {
			inspected.ForeignKeys = nil
		}

		mapped := syncengine.MapTableForTarget(sourceEngine, targetEngine, inspected, schema.Database, firstNonEmpty(tbl.Schema, schema.Schema), nil)
		preview, pErr := driver.PreviewDDL(dialect, driver.DDLChangeSpec{
			Action:      "create_table",
			Database:    schema.Database,
			Schema:      firstNonEmpty(tbl.Schema, schema.Schema),
			ObjectName:  mapped.Name,
			Table:       &mapped,
			IfNotExists: !params.IncludeDrop,
		})
		if pErr != nil {
			warnings = append(warnings, fmt.Sprintf("生成表 %s 的 %s DDL 失败：%s", tbl.Name, targetEngine, pErr.Error()))
			continue
		}
		for _, st := range preview.Statements {
			s := strings.TrimSpace(st)
			if s == "" {
				continue
			}
			if !strings.HasSuffix(s, ";") {
				s += ";"
			}
			statements = append(statements, s)
		}
		warnings = append(warnings, preview.Warnings...)
	}

	sqlOut := strings.Join(statements, "\n\n")
	if sqlOut != "" {
		sqlOut += "\n"
	}
	if warnings == nil {
		warnings = []string{}
	}

	res := ForwardDDLResult{
		Statements: statements,
		SQL:        sqlOut,
		Warnings:   warnings,
	}

	if strings.TrimSpace(params.OutputToken) != "" {
		header := fmt.Sprintf("-- RelayDock ER Forward DDL (%s)\n\n", strings.ToUpper(targetEngine))
		n, wErr := writeFileAtomic(params.OutputToken, []byte(header+sqlOut))
		if wErr != nil {
			return ForwardDDLResult{}, wErr
		}
		res.BytesWritten = &n
	}
	return res, nil
}
