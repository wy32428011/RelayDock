package modeler

import (
	"context"
	"fmt"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
)

// Convert implements db.model.convert: converts an ER model between conceptual, logical, and physical
// tiers, optionally splitting N:M relations into junction tables, mapping types to targetEngine,
// filling physical defaults, and optionally saving as a new persisted model.
func (s *Service) Convert(ctx context.Context, params ConvertParams) (ConvertResult, error) {
	targetType := strings.ToLower(strings.TrimSpace(params.TargetModelType))
	switch targetType {
	case "conceptual", "logical", "physical":
	default:
		return ConvertResult{}, rpc.Error("BAD_PARAMS", "目标模型层级 targetModelType 仅支持 conceptual / logical / physical")
	}

	var src ModelDraft
	switch {
	case params.Model != nil:
		src = cloneModelDraft(*params.Model)
	case strings.TrimSpace(params.ModelID) != "":
		m, err := s.Get(ctx, params.ModelID)
		if err != nil {
			return ConvertResult{}, err
		}
		diag := m.Diagram
		src = cloneModelDraft(ModelDraft{
			ID:            m.ID,
			Name:          m.Name,
			ModelType:     m.ModelType,
			TargetEngine:  m.TargetEngine,
			TargetVersion: m.TargetVersion,
			Description:   m.Description,
			Schema:        m.Schema,
			Diagram:       &diag,
		})
	default:
		return ConvertResult{}, rpc.Error("BAD_PARAMS", "模型层级转换需要提供 modelId 或内联 model")
	}

	splitM2M := true
	if params.SplitManyToMany != nil {
		splitM2M = *params.SplitManyToMany
	}

	targetEngine := strings.ToLower(strings.TrimSpace(firstNonEmpty(params.TargetEngine, src.TargetEngine)))
	if targetType == "physical" {
		if targetEngine == "" {
			targetEngine = "mysql"
		}
		if !isSupportedSQLEngine(targetEngine) {
			return ConvertResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "物理模型目标数据库引擎不受支持："+targetEngine)
		}
	} else if targetEngine != "" && !isSupportedSQLEngine(targetEngine) {
		return ConvertResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "目标数据库引擎不受支持："+targetEngine)
	}

	res, err := ConvertModel(src, targetType, targetEngine, splitM2M)
	if err != nil {
		return ConvertResult{}, err
	}

	if newName := strings.TrimSpace(params.NewName); newName != "" {
		res.Model.Name = newName
	} else if params.SaveAsNew {
		res.Model.Name = defaultConvertedModelName(src.Name, targetType, targetEngine)
	}

	if params.SaveAsNew {
		draftToSave := cloneModelDraft(res.Model)
		draftToSave.ID = ""
		draftToSave.ExpectedVersionRev = nil
		saved, sErr := s.Save(ctx, SaveParams{Model: draftToSave})
		if sErr != nil {
			return ConvertResult{}, sErr
		}
		res.SavedModel = &saved
		res.Model.ID = saved.ID
	}

	return res, nil
}

// ConvertModel performs pure-Go C→L→P ER model conversion without side effects.
func ConvertModel(src ModelDraft, targetModelType, targetEngine string, splitManyToMany bool) (ConvertResult, error) {
	targetType := strings.ToLower(strings.TrimSpace(targetModelType))
	switch targetType {
	case "conceptual", "logical", "physical":
	default:
		return ConvertResult{}, rpc.Error("BAD_PARAMS", "目标模型层级仅支持 conceptual / logical / physical")
	}

	sourceType := strings.ToLower(strings.TrimSpace(src.ModelType))
	if sourceType == "" {
		sourceType = "physical"
	}
	sourceEngine := strings.ToLower(strings.TrimSpace(src.TargetEngine))

	out := cloneModelDraft(src)
	out.Schema = normalizeSchema(out.Schema)
	diag := normalizeDiagram(out.Diagram, out.Schema)
	out.Diagram = &diag

	warnings := make([]string, 0)
	createdJunctions := make([]string, 0)
	typeMappings := 0

	// 1. Split N:M relations into junction tables when moving to logical or physical.
	if splitManyToMany && (targetType == "logical" || targetType == "physical") {
		var splitWarns []string
		createdJunctions, splitWarns = splitManyToManyRelations(&out.Schema, out.Diagram)
		warnings = append(warnings, splitWarns...)
	}

	// 2. Apply tier-specific transformations.
	switch targetType {
	case "logical":
		out.ModelType = "logical"
		if targetEngine != "" {
			out.TargetEngine = targetEngine
		}
		for i := range out.Schema.Tables {
			tbl := &out.Schema.Tables[i]
			if strings.TrimSpace(tbl.LogicalName) == "" {
				tbl.LogicalName = tbl.Name
			}
			for j := range tbl.Columns {
				col := &tbl.Columns[j]
				if strings.TrimSpace(col.LogicalName) == "" {
					col.LogicalName = col.Name
				}
				canon := resolveColumnCanonical(*col)
				if canon == "" {
					canon = "string"
				}
				col.CanonicalType = canon
				if strings.TrimSpace(col.Type) == "" {
					col.Type = logicalTypeForCanonical(canon, col.Length, col.Precision, col.Scale)
					typeMappings++
				}
			}
		}

	case "physical":
		if targetEngine == "" {
			targetEngine = firstNonEmpty(sourceEngine, "mysql")
		}
		if !isSupportedSQLEngine(targetEngine) {
			return ConvertResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "物理模型目标数据库引擎不受支持："+targetEngine)
		}
		out.ModelType = "physical"
		out.TargetEngine = targetEngine

		// If source was conceptual or logical, pass empty sourceEngine so canonical/logical types
		// always materialize into concrete target dialect physical types.
		mapSrcEngine := ""
		if sourceType == "physical" && sourceEngine != "" {
			mapSrcEngine = sourceEngine
		}

		for i := range out.Schema.Tables {
			tbl := &out.Schema.Tables[i]
			if strings.EqualFold(tbl.Shape, "entity") {
				tbl.Shape = "table"
			}
			applyPhysicalTableDefaults(tbl, targetEngine, sourceEngine)

			for j := range tbl.Columns {
				col := &tbl.Columns[j]
				canon := resolveColumnCanonical(*col)
				if canon == "" {
					canon = "string"
					warnings = append(warnings, fmt.Sprintf("列 %s.%s 未指定类型，已默认映射为字符串类型", tbl.Name, col.Name))
				}
				col.CanonicalType = canon

				colDef := driver.ColumnDef{
					Name:          col.Name,
					Type:          col.Type,
					CanonicalType: canon,
					Nullable:      col.Nullable,
					PrimaryKey:    col.PrimaryKey,
					AutoIncrement: col.AutoIncrement,
					Unique:        col.Unique,
					Unsigned:      col.Unsigned,
					Length:        col.Length,
					Precision:     col.Precision,
					Scale:         col.Scale,
				}
				mappedType := syncengine.MapColumnTypeForTarget(mapSrcEngine, targetEngine, colDef, nil)
				if mappedType != "" && !strings.EqualFold(strings.TrimSpace(col.Type), strings.TrimSpace(mappedType)) {
					col.Type = mappedType
					typeMappings++
				} else if strings.TrimSpace(col.Type) == "" && mappedType != "" {
					col.Type = mappedType
					typeMappings++
				}
			}
		}

	case "conceptual":
		out.ModelType = "conceptual"
		for i := range out.Schema.Tables {
			tbl := &out.Schema.Tables[i]
			if tbl.Shape == "" || strings.EqualFold(tbl.Shape, "table") {
				tbl.Shape = "entity"
			}
			tbl.Engine = ""
			tbl.Charset = ""
			tbl.Collation = ""
			for j := range tbl.Columns {
				col := &tbl.Columns[j]
				canon := resolveColumnCanonical(*col)
				if canon != "" {
					col.CanonicalType = canon
				}
			}
		}
	}

	out.Schema = normalizeSchema(out.Schema)
	finalDiag := normalizeDiagram(out.Diagram, out.Schema)
	out.Diagram = &finalDiag

	if createdJunctions == nil {
		createdJunctions = []string{}
	}
	if warnings == nil {
		warnings = []string{}
	}

	return ConvertResult{
		Model:                 out,
		CreatedJunctionTables: createdJunctions,
		TypeMappings:          typeMappings,
		Warnings:              warnings,
	}, nil
}

func splitManyToManyRelations(schema *ErSchema, diag *ErDiagram) ([]string, []string) {
	created := make([]string, 0)
	warnings := make([]string, 0)

	existingNames := make(map[string]bool, len(schema.Tables))
	existingIDs := make(map[string]bool, len(schema.Tables))
	tableIdxByLower := make(map[string]int, len(schema.Tables))
	for i, t := range schema.Tables {
		existingNames[strings.ToLower(t.Name)] = true
		existingIDs[t.ID] = true
		tableIdxByLower[strings.ToLower(t.Name)] = i
	}

	nodePosByTableID := make(map[string]ErNodeLayout, len(diag.Nodes))
	for _, n := range diag.Nodes {
		nodePosByTableID[n.TableID] = n
	}

	nextRelations := make([]ErRelation, 0, len(schema.Relations))
	for relIdx, rel := range schema.Relations {
		if !strings.EqualFold(strings.TrimSpace(rel.Cardinality), "N:M") {
			nextRelations = append(nextRelations, rel)
			continue
		}

		idxA, okA := tableIdxByLower[strings.ToLower(strings.TrimSpace(rel.SourceTable))]
		idxB, okB := tableIdxByLower[strings.ToLower(strings.TrimSpace(rel.TargetTable))]
		if !okA || !okB {
			warnings = append(warnings, fmt.Sprintf("跳过 N:M 关系 %s：源表 %q 或目标表 %q 不存在", rel.ID, rel.SourceTable, rel.TargetTable))
			nextRelations = append(nextRelations, rel)
			continue
		}

		tblA := &schema.Tables[idxA]
		tblB := &schema.Tables[idxB]

		pkA := selectJoinKeyColumns(tblA, rel.SourceColumns)
		if len(pkA) == 0 {
			synth := ErColumn{
				Name:          "id",
				Type:          "BIGINT",
				CanonicalType: "int",
				Nullable:      false,
				PrimaryKey:    true,
				AutoIncrement: true,
			}
			tblA.Columns = append([]ErColumn{synth}, tblA.Columns...)
			pkA = []ErColumn{synth}
			warnings = append(warnings, fmt.Sprintf("表 %s 缺少主键，拆分 N:M 关系时已自动补全主键列 id", tblA.Name))
		}

		pkB := selectJoinKeyColumns(tblB, rel.TargetColumns)
		if len(pkB) == 0 {
			synth := ErColumn{
				Name:          "id",
				Type:          "BIGINT",
				CanonicalType: "int",
				Nullable:      false,
				PrimaryKey:    true,
				AutoIncrement: true,
			}
			tblB.Columns = append([]ErColumn{synth}, tblB.Columns...)
			pkB = []ErColumn{synth}
			warnings = append(warnings, fmt.Sprintf("表 %s 缺少主键，拆分 N:M 关系时已自动补全主键列 id", tblB.Name))
		}

		junctionName := uniqueJunctionTableName(tblA.Name, tblB.Name, existingNames)
		existingNames[strings.ToLower(junctionName)] = true

		junctionID := "tbl-" + sanitizeIdent(junctionName)
		if existingIDs[junctionID] {
			junctionID = fmt.Sprintf("%s-%d", junctionID, relIdx+1)
		}
		existingIDs[junctionID] = true

		sameSelf := strings.EqualFold(tblA.Name, tblB.Name)
		usedColNames := make(map[string]bool)
		junctionCols := make([]ErColumn, 0, len(pkA)+len(pkB))
		fkColsA := make([]string, 0, len(pkA))
		refColsA := make([]string, 0, len(pkA))
		fkColsB := make([]string, 0, len(pkB))
		refColsB := make([]string, 0, len(pkB))

		prefixA := singularPrefix(tblA.Name)
		prefixB := singularPrefix(tblB.Name)
		if sameSelf {
			prefixA = "source_" + prefixA
			prefixB = "target_" + prefixB
		}

		for _, c := range pkA {
			colName := uniqueColName(prefixA+"_"+c.Name, usedColNames)
			usedColNames[strings.ToLower(colName)] = true
			junctionCols = append(junctionCols, ErColumn{
				Name:          colName,
				Type:          firstNonEmpty(c.Type, logicalTypeForCanonical(resolveColumnCanonical(c), c.Length, c.Precision, c.Scale)),
				CanonicalType: resolveColumnCanonical(c),
				Nullable:      false,
				PrimaryKey:    true,
				Unsigned:      c.Unsigned,
				Length:        cloneIntPtr(c.Length),
				Precision:     cloneIntPtr(c.Precision),
				Scale:         cloneIntPtr(c.Scale),
				Comment:       fmt.Sprintf("关联 %s.%s", tblA.Name, c.Name),
			})
			fkColsA = append(fkColsA, colName)
			refColsA = append(refColsA, c.Name)
		}

		for _, c := range pkB {
			colName := uniqueColName(prefixB+"_"+c.Name, usedColNames)
			usedColNames[strings.ToLower(colName)] = true
			junctionCols = append(junctionCols, ErColumn{
				Name:          colName,
				Type:          firstNonEmpty(c.Type, logicalTypeForCanonical(resolveColumnCanonical(c), c.Length, c.Precision, c.Scale)),
				CanonicalType: resolveColumnCanonical(c),
				Nullable:      false,
				PrimaryKey:    true,
				Unsigned:      c.Unsigned,
				Length:        cloneIntPtr(c.Length),
				Precision:     cloneIntPtr(c.Precision),
				Scale:         cloneIntPtr(c.Scale),
				Comment:       fmt.Sprintf("关联 %s.%s", tblB.Name, c.Name),
			})
			fkColsB = append(fkColsB, colName)
			refColsB = append(refColsB, c.Name)
		}

		junctionTable := ErTable{
			ID:          junctionID,
			Name:        junctionName,
			LogicalName: fmt.Sprintf("%s_%s 关联表", firstNonEmpty(tblA.LogicalName, tblA.Name), firstNonEmpty(tblB.LogicalName, tblB.Name)),
			Schema:      firstNonEmpty(tblA.Schema, tblB.Schema, schema.Schema),
			Comment:     fmt.Sprintf("由 N:M 关系（%s ↔ %s）自动拆分的中间关联表", tblA.Name, tblB.Name),
			Columns:     junctionCols,
			Indexes: []driver.IndexDef{
				{
					Name:    fmt.Sprintf("idx_%s_%s", sanitizeIdent(junctionName), sanitizeIdent(strings.Join(fkColsB, "_"))),
					Columns: append([]string(nil), fkColsB...),
				},
			},
			Shape: "table",
		}
		schema.Tables = append(schema.Tables, junctionTable)
		tableIdxByLower[strings.ToLower(junctionName)] = len(schema.Tables) - 1
		created = append(created, junctionName)

		// Place the junction node cleanly between tblA and tblB (slightly offset vertically).
		posA, hasPosA := nodePosByTableID[tblA.ID]
		posB, hasPosB := nodePosByTableID[tblB.ID]
		var jx, jy float64
		if hasPosA && hasPosB {
			jx = (posA.X + posB.X) / 2
			jy = (posA.Y+posB.Y)/2 + 120
		} else {
			jx = 40 + float64(len(schema.Tables)%4)*320
			jy = 60 + float64(len(schema.Tables)/4)*280
		}
		jNode := ErNodeLayout{
			TableID: junctionID,
			X:       jx,
			Y:       jy,
			Width:   260,
			Height:  float64(56 + len(junctionCols)*26),
		}
		diag.Nodes = append(diag.Nodes, jNode)
		nodePosByTableID[junctionID] = jNode

		// Replace N:M relation with two 1:N identifying FK relations owned by the junction table.
		nextRelations = append(nextRelations,
			ErRelation{
				ID:            fmt.Sprintf("rel-%s-%s-%d", sanitizeIdent(junctionName), sanitizeIdent(tblA.Name), len(nextRelations)+1),
				Name:          fmt.Sprintf("fk_%s_%s", sanitizeIdent(junctionName), sanitizeIdent(tblA.Name)),
				SourceTable:   junctionName,
				SourceColumns: fkColsA,
				TargetTable:   tblA.Name,
				TargetColumns: refColsA,
				Cardinality:   "1:N",
				Identifying:   true,
				OnDelete:      firstNonEmpty(rel.OnDelete, "CASCADE"),
				OnUpdate:      rel.OnUpdate,
			},
			ErRelation{
				ID:            fmt.Sprintf("rel-%s-%s-%d", sanitizeIdent(junctionName), sanitizeIdent(tblB.Name), len(nextRelations)+2),
				Name:          fmt.Sprintf("fk_%s_%s", sanitizeIdent(junctionName), sanitizeIdent(tblB.Name)),
				SourceTable:   junctionName,
				SourceColumns: fkColsB,
				TargetTable:   tblB.Name,
				TargetColumns: refColsB,
				Cardinality:   "1:N",
				Identifying:   true,
				OnDelete:      firstNonEmpty(rel.OnDelete, "CASCADE"),
				OnUpdate:      rel.OnUpdate,
			},
		)
	}

	schema.Relations = nextRelations
	return created, warnings
}

func selectJoinKeyColumns(tbl *ErTable, explicitCols []string) []ErColumn {
	if len(explicitCols) > 0 {
		byLower := make(map[string]ErColumn, len(tbl.Columns))
		for _, c := range tbl.Columns {
			byLower[strings.ToLower(strings.TrimSpace(c.Name))] = c
		}
		matched := make([]ErColumn, 0, len(explicitCols))
		for _, name := range explicitCols {
			if c, ok := byLower[strings.ToLower(strings.TrimSpace(name))]; ok {
				matched = append(matched, c)
			}
		}
		if len(matched) == len(explicitCols) {
			return matched
		}
	}
	pks := make([]ErColumn, 0, 2)
	for _, c := range tbl.Columns {
		if c.PrimaryKey {
			pks = append(pks, c)
		}
	}
	return pks
}

func uniqueJunctionTableName(tblA, tblB string, existing map[string]bool) string {
	base := fmt.Sprintf("%s_%s", strings.TrimSpace(tblA), strings.TrimSpace(tblB))
	if !existing[strings.ToLower(base)] {
		return base
	}
	for n := 2; n < 1000; n++ {
		cand := fmt.Sprintf("%s_%d", base, n)
		if !existing[strings.ToLower(cand)] {
			return cand
		}
	}
	return base + "_rel"
}

func uniqueColName(base string, used map[string]bool) string {
	if !used[strings.ToLower(base)] {
		return base
	}
	for n := 2; n < 1000; n++ {
		cand := fmt.Sprintf("%s_%d", base, n)
		if !used[strings.ToLower(cand)] {
			return cand
		}
	}
	return base + "_col"
}

func singularPrefix(tableName string) string {
	s := strings.TrimSpace(tableName)
	low := strings.ToLower(s)
	if len(s) > 4 && strings.HasSuffix(low, "ies") {
		return s[:len(s)-3] + "y"
	}
	if len(s) > 3 && strings.HasSuffix(low, "s") && !strings.HasSuffix(low, "ss") && !strings.HasSuffix(low, "us") {
		return s[:len(s)-1]
	}
	return s
}

func logicalTypeForCanonical(canon string, length, precision, scale *int) string {
	switch strings.ToLower(strings.TrimSpace(canon)) {
	case "int":
		return "BIGINT"
	case "uint":
		return "BIGINT UNSIGNED"
	case "bool":
		return "BOOLEAN"
	case "float":
		return "DOUBLE"
	case "decimal":
		p, s := 18, 4
		if precision != nil && *precision > 0 {
			p = *precision
			if scale != nil && *scale >= 0 {
				s = *scale
			} else {
				s = 0
			}
		}
		return fmt.Sprintf("DECIMAL(%d,%d)", p, s)
	case "string":
		l := 255
		if length != nil && *length > 0 {
			l = *length
		}
		return fmt.Sprintf("VARCHAR(%d)", l)
	case "text":
		return "TEXT"
	case "binary":
		return "BLOB"
	case "date":
		return "DATE"
	case "time":
		return "TIME"
	case "datetime":
		return "DATETIME"
	case "timestamp":
		return "TIMESTAMP"
	case "json", "document", "array":
		return "JSON"
	case "uuid":
		return "UUID"
	default:
		return "VARCHAR(255)"
	}
}

func applyPhysicalTableDefaults(tbl *ErTable, targetEngine, sourceEngine string) {
	targetFamily := driver.BaseSQLFamily(targetEngine)
	sameFamily := sourceEngine != "" && driver.BaseSQLFamily(sourceEngine) == targetFamily
	if !sameFamily {
		tbl.Engine = ""
		tbl.Charset = ""
		tbl.Collation = ""
	}
	switch targetFamily {
	case "mysql", "mariadb":
		if strings.TrimSpace(tbl.Engine) == "" {
			tbl.Engine = "InnoDB"
		}
		if strings.TrimSpace(tbl.Charset) == "" {
			tbl.Charset = "utf8mb4"
		}
		if strings.TrimSpace(tbl.Collation) == "" {
			tbl.Collation = "utf8mb4_unicode_ci"
		}
	case "postgresql":
		if strings.TrimSpace(tbl.Schema) == "" {
			tbl.Schema = "public"
		}
	case "mssql":
		if strings.TrimSpace(tbl.Schema) == "" {
			tbl.Schema = "dbo"
		}
	case "clickhouse":
		if strings.TrimSpace(tbl.Engine) == "" {
			tbl.Engine = "MergeTree()"
		}
	}
}

func defaultConvertedModelName(srcName, targetModelType, targetEngine string) string {
	base := strings.TrimSpace(srcName)
	if base == "" {
		base = "数据模型"
	}
	switch targetModelType {
	case "conceptual":
		return base + "（概念）"
	case "logical":
		return base + "（逻辑）"
	case "physical":
		if targetEngine != "" {
			return fmt.Sprintf("%s（物理·%s）", base, strings.ToUpper(targetEngine))
		}
		return base + "（物理）"
	default:
		return base
	}
}

func cloneModelDraft(src ModelDraft) ModelDraft {
	out := src
	if src.ExpectedVersionRev != nil {
		v := *src.ExpectedVersionRev
		out.ExpectedVersionRev = &v
	}
	out.Schema = ErSchema{
		Database:  src.Schema.Database,
		Schema:    src.Schema.Schema,
		Tables:    make([]ErTable, len(src.Schema.Tables)),
		Relations: make([]ErRelation, len(src.Schema.Relations)),
	}
	for i, t := range src.Schema.Tables {
		tc := t
		tc.Columns = make([]ErColumn, len(t.Columns))
		for j, c := range t.Columns {
			cc := c
			cc.Length = cloneIntPtr(c.Length)
			cc.Precision = cloneIntPtr(c.Precision)
			cc.Scale = cloneIntPtr(c.Scale)
			if c.DefaultValue != nil {
				dv := *c.DefaultValue
				cc.DefaultValue = &dv
			}
			tc.Columns[j] = cc
		}
		if len(t.Indexes) > 0 {
			tc.Indexes = make([]driver.IndexDef, len(t.Indexes))
			for j, idx := range t.Indexes {
				ic := idx
				ic.Columns = append([]string(nil), idx.Columns...)
				tc.Indexes[j] = ic
			}
		}
		if len(t.Checks) > 0 {
			tc.Checks = append([]driver.CheckConstraintDef(nil), t.Checks...)
		}
		out.Schema.Tables[i] = tc
	}
	for i, r := range src.Schema.Relations {
		rc := r
		rc.SourceColumns = append([]string(nil), r.SourceColumns...)
		rc.TargetColumns = append([]string(nil), r.TargetColumns...)
		out.Schema.Relations[i] = rc
	}
	if src.Diagram != nil {
		dc := *src.Diagram
		dc.Nodes = append([]ErNodeLayout(nil), src.Diagram.Nodes...)
		if len(src.Diagram.Notes) > 0 {
			dc.Notes = append([]ErNote(nil), src.Diagram.Notes...)
		}
		if src.Diagram.Viewport != nil {
			vp := *src.Diagram.Viewport
			dc.Viewport = &vp
		}
		if src.Diagram.ShowTypes != nil {
			v := *src.Diagram.ShowTypes
			dc.ShowTypes = &v
		}
		if src.Diagram.ShowComments != nil {
			v := *src.Diagram.ShowComments
			dc.ShowComments = &v
		}
		if src.Diagram.ShowCardinality != nil {
			v := *src.Diagram.ShowCardinality
			dc.ShowCardinality = &v
		}
		out.Diagram = &dc
	}
	return out
}

func cloneIntPtr(p *int) *int {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}
