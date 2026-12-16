package modeler

import (
	"context"
	"fmt"
	"strings"
	"unicode"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

// Validate implements db.model.validate: performs comprehensive structural, referential,
// identifier, dialect-reserved-keyword, and conceptual N:M checks on a saved or inline ER model.
func (s *Service) Validate(ctx context.Context, params ValidateParams) (ValidateResult, error) {
	var draft ModelDraft
	switch {
	case params.Model != nil:
		draft = *params.Model
		draft.Schema = normalizeSchema(draft.Schema)
	case strings.TrimSpace(params.ModelID) != "":
		m, err := s.Get(ctx, params.ModelID)
		if err != nil {
			return ValidateResult{}, err
		}
		diag := m.Diagram
		draft = ModelDraft{
			ID:            m.ID,
			Name:          m.Name,
			ModelType:     m.ModelType,
			TargetEngine:  m.TargetEngine,
			TargetVersion: m.TargetVersion,
			Description:   m.Description,
			Schema:        m.Schema,
			Diagram:       &diag,
		}
	default:
		return ValidateResult{}, rpc.Error("BAD_PARAMS", "模型校验需要提供 modelId 或内联 model")
	}

	targetEngine := strings.ToLower(strings.TrimSpace(firstNonEmpty(params.TargetEngine, draft.TargetEngine)))
	return ValidateModel(draft, targetEngine), nil
}

// ValidateModel runs all ER validation rules against draft for targetEngine and returns structured diagnostics.
func ValidateModel(draft ModelDraft, targetEngine string) ValidateResult {
	schema := normalizeSchema(draft.Schema)
	modelType := strings.ToLower(strings.TrimSpace(draft.ModelType))
	if modelType == "" {
		modelType = "physical"
	}
	engine := strings.ToLower(strings.TrimSpace(firstNonEmpty(targetEngine, draft.TargetEngine)))

	issues := make([]ValidationIssue, 0)
	addIssue := func(severity, code, tableName, colName, relID, msg, suggestion string) {
		issues = append(issues, ValidationIssue{
			ID:         fmt.Sprintf("iss-%d", len(issues)+1),
			Severity:   severity,
			Code:       code,
			TableName:  tableName,
			ColumnName: colName,
			RelationID: relID,
			Message:    msg,
			Suggestion: suggestion,
		})
	}

	// 1. Empty model check.
	if len(schema.Tables) == 0 {
		addIssue("error", "MODEL_EMPTY", "", "", "",
			"数据模型不包含任何数据表或实体",
			"请在画布中添加至少一张表或通过逆向工程导入现有库表")
		return finalizeValidation(issues)
	}

	tableByLower := make(map[string]ErTable, len(schema.Tables))
	seenTables := make(map[string]int, len(schema.Tables))
	tableCols := make(map[string]map[string]ErColumn, len(schema.Tables))
	tablePKCols := make(map[string][]string, len(schema.Tables))
	tableUniqueSets := make(map[string][][]string, len(schema.Tables))
	tableIndexPrefixes := make(map[string][][]string, len(schema.Tables))

	for _, tbl := range schema.Tables {
		tName := strings.TrimSpace(tbl.Name)
		if tName == "" {
			addIssue("error", "MODEL_EMPTY_TABLE_NAME", tbl.ID, "", "",
				fmt.Sprintf("实体 %s 的表名不能为空", tbl.ID),
				"为该数据表指定合法的非空名称")
			continue
		}
		tKey := strings.ToLower(tName)
		seenTables[tKey]++
		if seenTables[tKey] == 2 {
			addIssue("error", "MODEL_DUPLICATE_TABLE", tName, "", "",
				fmt.Sprintf("存在重复的数据表名称 %q（忽略大小写）", tName),
				"重命名重复表或将其划分到不同 Schema")
		} else if seenTables[tKey] == 1 {
			tableByLower[tKey] = tbl
		}

		// Identifier & reserved keyword check for table name.
		if !isValidSQLIdentifier(tName, modelType == "physical") {
			addIssue("warning", "MODEL_INVALID_IDENTIFIER", tName, "", "",
				fmt.Sprintf("表名 %q 包含非法或不规范标识符字符", tName),
				"建议使用小写字母、数字和下划线（snake_case）且不以数字开头")
		} else if isDialectReservedWord(engine, tName) {
			sev := "warning"
			if modelType == "conceptual" {
				sev = "info"
			}
			addIssue(sev, "MODEL_RESERVED_KEYWORD", tName, "", "",
				fmt.Sprintf("表名 %q 是目标方言（%s）的保留关键字", tName, displayEngineName(engine)),
				"建议改名或在生成 DDL 时确保始终使用引号转义")
		}

		// Table with no columns.
		if len(tbl.Columns) == 0 {
			addIssue("error", "MODEL_TABLE_NO_COLUMNS", tName, "", "",
				fmt.Sprintf("数据表 %s 未定义任何列", tName),
				"请为该表添加至少一个字段（如自增主键 id）")
			tableCols[tKey] = map[string]ErColumn{}
			continue
		}

		colMap := make(map[string]ErColumn, len(tbl.Columns))
		seenCols := make(map[string]int, len(tbl.Columns))
		var pkCols []string
		var uniqueSets [][]string
		var indexPrefixes [][]string

		for _, col := range tbl.Columns {
			cName := strings.TrimSpace(col.Name)
			if cName == "" {
				addIssue("error", "MODEL_EMPTY_COLUMN_NAME", tName, "", "",
					fmt.Sprintf("数据表 %s 中存在列名为空的字段", tName),
					"为该列填写合法名称或移除无效列")
				continue
			}
			cKey := strings.ToLower(cName)
			seenCols[cKey]++
			if seenCols[cKey] == 2 {
				addIssue("error", "MODEL_DUPLICATE_COLUMN", tName, cName, "",
					fmt.Sprintf("数据表 %s 中存在重复列名 %q", tName, cName),
					"修改重复列名称以保证表内列名唯一")
			} else if seenCols[cKey] == 1 {
				colMap[cKey] = col
			}

			if !isValidSQLIdentifier(cName, modelType == "physical") {
				addIssue("warning", "MODEL_INVALID_IDENTIFIER", tName, cName, "",
					fmt.Sprintf("列 %s.%s 包含非法或不规范标识符字符", tName, cName),
					"建议使用字母、数字和下划线且不以数字开头")
			} else if isDialectReservedWord(engine, cName) {
				sev := "info"
				if modelType == "physical" {
					sev = "warning"
				}
				addIssue(sev, "MODEL_RESERVED_KEYWORD", tName, cName, "",
					fmt.Sprintf("列 %s.%s 是目标方言（%s）的保留关键字", tName, cName, displayEngineName(engine)),
					"建议添加语义前缀以避免 SQL 书写歧义")
			}

			// Empty column type.
			if strings.TrimSpace(col.Type) == "" && strings.TrimSpace(col.CanonicalType) == "" {
				sev := "error"
				if modelType == "conceptual" {
					sev = "warning"
				}
				addIssue(sev, "MODEL_EMPTY_COLUMN_TYPE", tName, cName, "",
					fmt.Sprintf("列 %s.%s 未指定数据类型", tName, cName),
					"请指定列类型（如 BIGINT、VARCHAR(255) 等）")
			}

			if col.PrimaryKey {
				pkCols = append(pkCols, cName)
				if col.Nullable {
					addIssue("warning", "MODEL_PK_NULLABLE", tName, cName, "",
						fmt.Sprintf("主键列 %s.%s 不应允许 NULL", tName, cName),
						"将主键列设置为 NOT NULL")
				}
			}
			if col.Unique {
				uniqueSets = append(uniqueSets, []string{cName})
				indexPrefixes = append(indexPrefixes, []string{cName})
			}
			if col.AutoIncrement {
				canon := resolveColumnCanonical(col)
				if canon != "int" && canon != "uint" && canon != "" {
					addIssue("warning", "MODEL_AUTOINC_NON_INT", tName, cName, "",
						fmt.Sprintf("自增列 %s.%s 的数据类型 %q 非整数类型", tName, cName, col.Type),
						"将自增列类型修改为 BIGINT / INT / INTEGER")
				}
			}
		}

		if len(pkCols) == 0 {
			addIssue("warning", "MODEL_MISSING_PK", tName, "", "",
				fmt.Sprintf("数据表 %s 缺少主键列", tName),
				"新增自增 BIGINT 主键或指定联合主键")
		} else {
			uniqueSets = append(uniqueSets, pkCols)
			indexPrefixes = append(indexPrefixes, pkCols)
		}

		// Validate explicit indexes.
		seenIdx := make(map[string]int, len(tbl.Indexes))
		for _, idx := range tbl.Indexes {
			idxName := strings.TrimSpace(idx.Name)
			if idxName != "" {
				iKey := strings.ToLower(idxName)
				seenIdx[iKey]++
				if seenIdx[iKey] == 2 {
					addIssue("warning", "MODEL_DUPLICATE_INDEX", tName, "", "",
						fmt.Sprintf("数据表 %s 存在重复索引名 %q", tName, idxName),
						"重命名重复索引以避免建表 DDL 冲突")
				}
			}
			if len(idx.Columns) > 0 {
				indexPrefixes = append(indexPrefixes, idx.Columns)
				if idx.Unique {
					uniqueSets = append(uniqueSets, idx.Columns)
				}
			}
			for _, ic := range idx.Columns {
				icName := strings.TrimSpace(ic)
				if icName == "" {
					continue
				}
				if _, ok := colMap[strings.ToLower(icName)]; !ok {
					addIssue("error", "MODEL_INDEX_MISSING_COLUMN", tName, icName, "",
						fmt.Sprintf("索引 %s.%s 引用了不存在的列 %q", tName, idxName, icName),
						"移除无效索引列或补齐表字段定义")
				}
			}
		}

		tableCols[tKey] = colMap
		tablePKCols[tKey] = pkCols
		tableUniqueSets[tKey] = uniqueSets
		tableIndexPrefixes[tKey] = indexPrefixes
	}

	// 2. Foreign key / Relation checks.
	for _, rel := range schema.Relations {
		srcTbl := strings.TrimSpace(rel.SourceTable)
		tgtTbl := strings.TrimSpace(rel.TargetTable)
		srcKey := strings.ToLower(srcTbl)
		tgtKey := strings.ToLower(tgtTbl)

		_, srcExists := tableByLower[srcKey]
		_, tgtExists := tableByLower[tgtKey]

		if srcTbl == "" || !srcExists {
			addIssue("error", "MODEL_FK_SOURCE_TABLE_MISSING", srcTbl, "", rel.ID,
				fmt.Sprintf("关系 %s 的源表 %q 不存在于模型中", rel.ID, srcTbl),
				"检查关系连线起点或删除孤立外键关系")
		}
		if tgtTbl == "" || !tgtExists {
			addIssue("error", "MODEL_FK_TARGET_TABLE_MISSING", tgtTbl, "", rel.ID,
				fmt.Sprintf("关系 %s 的目标表 %q 不存在于模型中", rel.ID, tgtTbl),
				"检查关系连线终点或补齐被引用的父表")
		}

		// Conceptual/Logical/Physical N:M unsplit diagnostic.
		if strings.EqualFold(rel.Cardinality, "N:M") {
			sev := "info"
			msg := fmt.Sprintf("关系 %s（%s ↔ %s）为多对多（N:M）关系，物理化前需拆分为中间关联表", rel.ID, srcTbl, tgtTbl)
			if modelType == "physical" {
				sev = "warning"
				msg = fmt.Sprintf("物理模型中关系 %s（%s ↔ %s）仍为未拆分的 N:M 多对多关系，无法直接生成外键 DDL", rel.ID, srcTbl, tgtTbl)
			}
			addIssue(sev, "MODEL_MANY_TO_MANY_UNSPLIT", srcTbl, "", rel.ID,
				msg,
				"使用「层级转换 (C→L→P)」并启用“自动拆分 N:M 关系”生成中间关联表")
			// In conceptual N:M relations, column mappings are often deferred until junction splitting.
			if len(rel.SourceColumns) == 0 && len(rel.TargetColumns) == 0 {
				continue
			}
		}

		if !srcExists || !tgtExists {
			continue
		}

		if len(rel.SourceColumns) == 0 || len(rel.TargetColumns) == 0 {
			addIssue("error", "MODEL_FK_COLUMNS_EMPTY", srcTbl, "", rel.ID,
				fmt.Sprintf("外键关系 %s（%s → %s）缺少源列或目标列映射", rel.ID, srcTbl, tgtTbl),
				"为该关系指定源表外键列与目标表引用列")
			continue
		}

		if len(rel.SourceColumns) != len(rel.TargetColumns) {
			addIssue("error", "MODEL_FK_COLUMN_COUNT_MISMATCH", srcTbl, "", rel.ID,
				fmt.Sprintf("外键关系 %s（%s → %s）源列数量（%d）与目标列数量（%d）不一致",
					rel.ID, srcTbl, tgtTbl, len(rel.SourceColumns), len(rel.TargetColumns)),
				"确保外键源列与目标引用列一一对应且数量一致")
			continue
		}

		srcColMap := tableCols[srcKey]
		tgtColMap := tableCols[tgtKey]
		allColsValid := true

		for i := range rel.SourceColumns {
			scName := strings.TrimSpace(rel.SourceColumns[i])
			tcName := strings.TrimSpace(rel.TargetColumns[i])

			sc, okSrc := srcColMap[strings.ToLower(scName)]
			if !okSrc {
				allColsValid = false
				addIssue("error", "MODEL_FK_SOURCE_COLUMN_MISSING", srcTbl, scName, rel.ID,
					fmt.Sprintf("外键关系 %s 引用的源列 %s.%s 不存在", rel.ID, srcTbl, scName),
					"在源表中添加该外键列或更正关系映射")
			}
			tc, okTgt := tgtColMap[strings.ToLower(tcName)]
			if !okTgt {
				allColsValid = false
				addIssue("error", "MODEL_FK_TARGET_COLUMN_MISSING", tgtTbl, tcName, rel.ID,
					fmt.Sprintf("外键关系 %s 引用的目标列 %s.%s 不存在", rel.ID, tgtTbl, tcName),
					"选择目标表中实际存在的主键或唯一列")
			}

			if okSrc && okTgt {
				compat, reason := checkFKColumnTypeCompatibility(sc, tc)
				if compat == fkTypeIncompatible {
					addIssue("error", "MODEL_FK_TYPE_INCOMPATIBLE", srcTbl, scName, rel.ID,
						fmt.Sprintf("外键列 %s.%s（%s）与目标列 %s.%s（%s）类型不兼容：%s",
							srcTbl, scName, firstNonEmpty(sc.Type, sc.CanonicalType),
							tgtTbl, tcName, firstNonEmpty(tc.Type, tc.CanonicalType), reason),
						"统一外键源列与目标列的数据类型与符号位设置")
				} else if compat == fkTypeWarning {
					addIssue("warning", "MODEL_FK_TYPE_MISMATCH_WARN", srcTbl, scName, rel.ID,
						fmt.Sprintf("外键列 %s.%s（%s）与目标列 %s.%s（%s）存在类型细节差异：%s",
							srcTbl, scName, firstNonEmpty(sc.Type, sc.CanonicalType),
							tgtTbl, tcName, firstNonEmpty(tc.Type, tc.CanonicalType), reason),
						"建议保持外键列与被引用列完全同构以避免部分引擎拒绝建外键")
				}
			}
		}

		if !allColsValid {
			continue
		}

		// Self-referencing isolated/orphan risk checks.
		if srcKey == tgtKey {
			if equalColSetsFold(rel.SourceColumns, rel.TargetColumns) {
				addIssue("warning", "MODEL_SELF_REF_ORPHAN", srcTbl, rel.SourceColumns[0], rel.ID,
					fmt.Sprintf("自引用关系 %s 中表 %s 的外键列直接引用了自身相同列", rel.ID, srcTbl),
					"自引用关系应由外键列（如 parent_id）指向主键列（如 id）")
			} else {
				allNotNull := true
				for _, scName := range rel.SourceColumns {
					if sc, ok := srcColMap[strings.ToLower(strings.TrimSpace(scName))]; ok && sc.Nullable {
						allNotNull = false
						break
					}
				}
				if allNotNull {
					addIssue("warning", "MODEL_SELF_REF_ORPHAN", srcTbl, rel.SourceColumns[0], rel.ID,
						fmt.Sprintf("自引用表 %s 的外键列（%s）为 NOT NULL，将导致根节点无法插入或形成循环依赖孤岛",
							srcTbl, strings.Join(rel.SourceColumns, ", ")),
						"将自引用外键列设置为允许 NULL 以支持层级树根节点")
				}
			}
		}

		// Check whether target columns form a PK or UNIQUE constraint.
		if !matchesAnyColSet(rel.TargetColumns, tableUniqueSets[tgtKey]) {
			addIssue("warning", "MODEL_FK_TARGET_NOT_UNIQUE", tgtTbl, rel.TargetColumns[0], rel.ID,
				fmt.Sprintf("外键关系 %s 引用的目标列 %s(%s) 不是主键或唯一索引",
					rel.ID, tgtTbl, strings.Join(rel.TargetColumns, ", ")),
				"为目标引用列添加主键或 UNIQUE 约束以确保外键在所有 SQL 引擎中有效")
		}

		// Check whether source FK columns have a leading index.
		if !hasLeadingIndex(rel.SourceColumns, tableIndexPrefixes[srcKey]) {
			addIssue("warning", "MODEL_FK_NO_INDEX", srcTbl, rel.SourceColumns[0], rel.ID,
				fmt.Sprintf("外键列 %s.%s 未建立索引", srcTbl, strings.Join(rel.SourceColumns, ", ")),
				fmt.Sprintf("为 %s 添加普通索引以提升关联查询与级联删除性能", strings.Join(rel.SourceColumns, ", ")))
		}
	}

	return finalizeValidation(issues)
}

func finalizeValidation(issues []ValidationIssue) ValidateResult {
	var errCount, warnCount, infoCount int
	for _, iss := range issues {
		switch iss.Severity {
		case "error":
			errCount++
		case "warning":
			warnCount++
		case "info":
			infoCount++
		}
	}
	return ValidateResult{
		Valid:        errCount == 0,
		ErrorCount:   errCount,
		WarningCount: warnCount,
		InfoCount:    infoCount,
		Issues:       issues,
	}
}

type fkTypeCompat int

const (
	fkTypeCompatible fkTypeCompat = iota
	fkTypeWarning
	fkTypeIncompatible
)

func resolveColumnCanonical(c ErColumn) string {
	canon := strings.ToLower(strings.TrimSpace(c.CanonicalType))
	if canon != "" && canon != "unknown" {
		return canon
	}
	if strings.TrimSpace(c.Type) != "" {
		return driver.MapCanonicalTypeCommon(c.Type)
	}
	return ""
}

func checkFKColumnTypeCompatibility(src, tgt ErColumn) (fkTypeCompat, string) {
	sc := resolveColumnCanonical(src)
	tc := resolveColumnCanonical(tgt)
	if sc == "" || tc == "" || sc == "unknown" || tc == "unknown" {
		return fkTypeCompatible, ""
	}
	if sc == tc {
		if src.Unsigned != tgt.Unsigned && (sc == "int" || sc == "uint") {
			return fkTypeWarning, "UNSIGNED 符号属性不一致"
		}
		return fkTypeCompatible, ""
	}
	// int <-> uint is compatible with warning; string <-> text/uuid compatible with warning.
	if (sc == "int" && tc == "uint") || (sc == "uint" && tc == "int") {
		return fkTypeWarning, "有符号整数与无符号整数混用"
	}
	if (sc == "string" && (tc == "uuid" || tc == "text")) || (tc == "string" && (sc == "uuid" || sc == "text")) {
		return fkTypeWarning, "字符串/文本/UUID 类别存在差异"
	}
	return fkTypeIncompatible, fmt.Sprintf("规范类型 %s 与 %s 不兼容", sc, tc)
}

func matchesAnyColSet(cols []string, sets [][]string) bool {
	for _, s := range sets {
		if equalColSetsFold(cols, s) {
			return true
		}
	}
	return false
}

func hasLeadingIndex(fkCols []string, indexLists [][]string) bool {
	if len(fkCols) == 0 {
		return true
	}
	for _, idx := range indexLists {
		if len(idx) < len(fkCols) {
			continue
		}
		match := true
		for i := range fkCols {
			if !strings.EqualFold(strings.TrimSpace(idx[i]), strings.TrimSpace(fkCols[i])) {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

func isValidSQLIdentifier(name string, strictPhysical bool) bool {
	if name == "" || len(name) > 128 {
		return false
	}
	for i, r := range name {
		if unicode.IsControl(r) || unicode.IsSpace(r) {
			return false
		}
		if i == 0 {
			if strictPhysical {
				if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || r == '_') {
					return false
				}
			} else {
				if !(unicode.IsLetter(r) || r == '_') {
					return false
				}
			}
			continue
		}
		if strictPhysical {
			if !((r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '_' || r == '$') {
				return false
			}
		} else {
			if !(unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' || r == '-') {
				return false
			}
		}
	}
	return true
}

func displayEngineName(engine string) string {
	if engine == "" {
		return "标准 SQL"
	}
	return strings.ToUpper(engine)
}

var commonSQLReservedWords = map[string]bool{
	"select": true, "from": true, "where": true, "group": true, "order": true,
	"by": true, "having": true, "insert": true, "update": true, "delete": true,
	"create": true, "drop": true, "alter": true, "table": true, "index": true,
	"view": true, "trigger": true, "primary": true, "foreign": true, "key": true,
	"references": true, "constraint": true, "check": true, "default": true,
	"unique": true, "null": true, "not": true, "and": true, "or": true,
	"in": true, "is": true, "as": true, "on": true, "join": true, "left": true,
	"right": true, "inner": true, "outer": true, "union": true, "all": true,
	"distinct": true, "values": true, "set": true, "into": true, "limit": true,
	"offset": true, "case": true, "when": true, "then": true, "else": true,
	"end": true, "exists": true, "between": true, "like": true, "grant": true,
	"revoke": true, "database": true, "schema": true, "user": true,
}

var dialectSpecificReservedWords = map[string]map[string]bool{
	"mysql":      {"change": true, "describe": true, "explain": true, "range": true, "read": true, "write": true, "rank": true, "condition": true, "div": true},
	"mariadb":    {"change": true, "describe": true, "explain": true, "range": true, "read": true, "write": true, "rank": true, "condition": true},
	"postgresql": {"analyze": true, "array": true, "cast": true, "window": true, "placing": true, "returning": true, "variadic": true, "do": true},
	"oracle":     {"level": true, "date": true, "number": true, "size": true, "comment": true, "session": true, "uid": true, "rownum": true, "rowid": true, "resource": true, "mode": true, "share": true},
	"dm":         {"level": true, "date": true, "number": true, "size": true, "comment": true, "session": true, "domain": true, "top": true},
	"mssql":      {"top": true, "percent": true, "identity": true, "clustered": true, "nonclustered": true, "plan": true, "rule": true, "proc": true},
	"sqlite":     {"abort": true, "autoincrement": true, "conflict": true, "glob": true, "pragma": true, "vacuum": true},
	"clickhouse": {"array": true, "tuple": true, "format": true, "prewhere": true, "final": true, "sample": true},
}

func isDialectReservedWord(engine, ident string) bool {
	low := strings.ToLower(strings.TrimSpace(ident))
	if low == "" {
		return false
	}
	if commonSQLReservedWords[low] {
		return true
	}
	if engine != "" {
		fam := driver.BaseSQLFamily(engine)
		if set, ok := dialectSpecificReservedWords[fam]; ok && set[low] {
			return true
		}
		if set, ok := dialectSpecificReservedWords[strings.ToLower(engine)]; ok && set[low] {
			return true
		}
	}
	return false
}
