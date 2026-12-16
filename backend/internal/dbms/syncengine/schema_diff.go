package syncengine

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

// StartSchemaPlan validates inputs and launches an asynchronous schema diff plan,
// immediately returning planId while progress and terminal results stream via SafeEmitter.
func (e *Engine) StartSchemaPlan(ctx context.Context, params SchemaDiffPlanParams) (string, error) {
	if strings.TrimSpace(params.SourceConnectionID) == "" || strings.TrimSpace(params.TargetConnectionID) == "" {
		return "", rpc.Error("BAD_PARAMS", "结构比对需要同时指定源连接与目标连接")
	}
	srcConn, err := e.store.GetDbConnection(ctx, params.SourceConnectionID)
	if err != nil {
		return "", err
	}
	tgtConn, err := e.store.GetDbConnection(ctx, params.TargetConnectionID)
	if err != nil {
		return "", err
	}
	if !isSQLSyncEngine(srcConn.Engine) || !isSQLSyncEngine(tgtConn.Engine) {
		return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "结构同步与比对仅支持关系型 SQL 数据库引擎")
	}

	planID := newPlanID("sdiff")
	planCtx, cancel := context.WithCancel(e.lifeCtx)
	e.plans.registerActive(planID, cancel)
	e.wg.Add(1)

	go func() {
		defer e.wg.Done()
		defer e.plans.clearActive(planID)
		defer cancel()
		e.runSchemaPlan(planCtx, planID, params)
	}()

	return planID, nil
}

func isSQLSyncEngine(engine string) bool {
	switch driver.BaseSQLFamily(engine) {
	case "mysql", "postgresql", "sqlite", "mssql", "oracle", "clickhouse":
		return true
	default:
		return false
	}
}

// NormalizeSyncDirection normalizes a sync direction string to source_to_target, target_to_source, or bidirectional.
func NormalizeSyncDirection(dir string) string {
	switch strings.ToLower(strings.TrimSpace(dir)) {
	case "target_to_source":
		return "target_to_source"
	case "bidirectional":
		return "bidirectional"
	default:
		return "source_to_target"
	}
}

type schemaTablePair struct {
	pairKey       string
	srcKey        string
	srcName       string
	tgtKey        string
	tgtName       string
	mappedSrcName string
	mappedTgtName string
	colMap        map[string]string // lower(srcCol) -> tgtCol
	invColMap     map[string]string // lower(tgtCol) -> srcCol
}

func (e *Engine) runSchemaPlan(ctx context.Context, planID string, params SchemaDiffPlanParams) {
	start := time.Now()
	var seq atomic.Int64
	emitProgress := func(stage string, pct float64, msg, currentObj string, done, total int) {
		e.emitter.EmitBounded(rpc.Event{
			Topic: "db.diff.progress",
			Seq:   seq.Add(1),
			Data: DiffProgressEventData{
				PlanID:           planID,
				Kind:             "schema",
				Stage:            stage,
				Percent:          pct,
				Message:          msg,
				CurrentObject:    currentObj,
				CompletedObjects: done,
				TotalObjects:     total,
			},
		})
	}
	emitError := func(err error) {
		status := "failed"
		code := "DB_QUERY_FAILED"
		msg := sqlutil.RedactSQL(err.Error())
		if errors.Is(err, context.Canceled) || ctx.Err() != nil {
			status = "cancelled"
			code = "DB_DIFF_CANCELLED"
			msg = "结构比对规划已取消"
		} else {
			var f *rpc.Fault
			if errors.As(err, &f) {
				code = f.Code
				msg = f.Message
			}
		}
		e.emitter.EmitBounded(rpc.Event{
			Topic: "db.diff.done",
			Seq:   seq.Add(1),
			Data: DiffDoneEventData{
				PlanID:       planID,
				Kind:         "schema",
				Status:       status,
				ElapsedMs:    time.Since(start).Milliseconds(),
				ErrorCode:    code,
				ErrorMessage: msg,
			},
		})
	}

	opts := SchemaDiffOptions{}
	if params.Options != nil {
		opts = *params.Options
	}
	direction := NormalizeSyncDirection(opts.Direction)

	emitProgress("connecting", 5, "正在连接源库与目标库并采集元数据...", "", 0, 0)

	srcConn, err := e.openReadOnlyPinned(ctx, params.SourceConnectionID, params.SourceDatabase, params.SourceSchema)
	if err != nil {
		emitError(err)
		return
	}
	defer srcConn.Close()

	tgtConn, err := e.openReadOnlyPinned(ctx, params.TargetConnectionID, params.TargetDatabase, params.TargetSchema)
	if err != nil {
		emitError(err)
		return
	}
	defer tgtConn.Close()

	if err := ctx.Err(); err != nil {
		emitError(err)
		return
	}

	srcDB := firstNonEmpty(params.SourceDatabase, srcConn.DatabaseName())
	srcSchema := firstNonEmpty(params.SourceSchema, srcConn.SchemaName())
	tgtDB := firstNonEmpty(params.TargetDatabase, tgtConn.DatabaseName())
	tgtSchema := firstNonEmpty(params.TargetSchema, tgtConn.SchemaName())

	srcIntro := srcConn.Introspector()
	tgtIntro := tgtConn.Introspector()
	srcDialect := srcConn.Dialect()
	tgtDialect := tgtConn.Dialect()
	if srcIntro == nil || tgtIntro == nil || srcDialect == nil || tgtDialect == nil {
		emitError(rpc.Error("DB_ENGINE_UNSUPPORTED", "所选引擎不支持结构内省或方言生成"))
		return
	}

	tableFilter := make(map[string]bool, len(params.Tables))
	for _, t := range params.Tables {
		if k := strings.ToLower(strings.TrimSpace(t)); k != "" {
			tableFilter[k] = true
		}
	}

	emitProgress("inspecting", 15, "正在列出源库与目标库表对象...", "", 0, 0)

	srcObjs, _, _, err := srcIntro.ListObjects(ctx, srcDB, srcSchema, "table", "", 5000, 0)
	if err != nil {
		emitError(err)
		return
	}
	tgtObjs, _, _, err := tgtIntro.ListObjects(ctx, tgtDB, tgtSchema, "table", "", 5000, 0)
	if err != nil {
		emitError(err)
		return
	}

	allSrcNames := make(map[string]string, len(srcObjs))
	for _, o := range srcObjs {
		allSrcNames[strings.ToLower(o.Name)] = o.Name
	}
	allTgtNames := make(map[string]string, len(tgtObjs))
	for _, o := range tgtObjs {
		allTgtNames[strings.ToLower(o.Name)] = o.Name
	}

	// Build explicit table pairs (honoring tableMappings first so renamed tables/columns are paired instead of dropped+created).
	mappedSrc := map[string]bool{}
	mappedTgt := map[string]bool{}
	tblRenameSrcToTgt := map[string]string{}
	tblRenameTgtToSrc := map[string]string{}
	pairByKey := map[string]*schemaTablePair{}
	var pairKeys []string

	addPair := func(p *schemaTablePair) {
		k := strings.ToLower(p.pairKey)
		if _, exists := pairByKey[k]; exists {
			return
		}
		pairByKey[k] = p
		pairKeys = append(pairKeys, p.pairKey)
	}

	for _, tm := range opts.TableMappings {
		sRaw := strings.TrimSpace(tm.SourceTable)
		tRaw := strings.TrimSpace(tm.TargetTable)
		if sRaw == "" || tRaw == "" {
			continue
		}
		sk := strings.ToLower(sRaw)
		tk := strings.ToLower(tRaw)
		if len(tableFilter) > 0 && !tableFilter[sk] && !tableFilter[tk] {
			continue
		}
		mappedSrc[sk] = true
		mappedTgt[tk] = true
		sActual := allSrcNames[sk]
		tActual := allTgtNames[tk]
		tblRenameSrcToTgt[sk] = firstNonEmpty(tActual, tRaw)
		tblRenameTgtToSrc[tk] = firstNonEmpty(sActual, sRaw)

		colMap := map[string]string{}
		invColMap := map[string]string{}
		for sc, tc := range tm.ColumnMappings {
			scT := strings.TrimSpace(sc)
			tcT := strings.TrimSpace(tc)
			if scT != "" && tcT != "" {
				colMap[strings.ToLower(scT)] = tcT
				invColMap[strings.ToLower(tcT)] = scT
			}
		}
		addPair(&schemaTablePair{
			pairKey:       firstNonEmpty(sActual, sRaw),
			srcKey:        sk,
			srcName:       sActual,
			tgtKey:        tk,
			tgtName:       tActual,
			mappedSrcName: firstNonEmpty(sActual, sRaw),
			mappedTgtName: firstNonEmpty(tActual, tRaw),
			colMap:        colMap,
			invColMap:     invColMap,
		})
	}

	for sk, sName := range allSrcNames {
		if mappedSrc[sk] {
			continue
		}
		if len(tableFilter) > 0 && !tableFilter[sk] {
			continue
		}
		tName := ""
		if !mappedTgt[sk] {
			tName = allTgtNames[sk]
		}
		addPair(&schemaTablePair{
			pairKey:       sName,
			srcKey:        sk,
			srcName:       sName,
			tgtKey:        sk,
			tgtName:       tName,
			mappedSrcName: sName,
			mappedTgtName: firstNonEmpty(tName, sName),
		})
	}
	for tk, tName := range allTgtNames {
		if mappedTgt[tk] {
			continue
		}
		if _, already := pairByKey[tk]; already {
			continue
		}
		if len(tableFilter) > 0 && !tableFilter[tk] {
			continue
		}
		addPair(&schemaTablePair{
			pairKey:       tName,
			srcKey:        tk,
			srcName:       "",
			tgtKey:        tk,
			tgtName:       tName,
			mappedSrcName: tName,
			mappedTgtName: tName,
		})
	}

	totalTables := len(pairKeys)
	srcTables := make(map[string]driver.TableInspect, len(pairKeys))
	tgtTables := make(map[string]driver.TableInspect, len(pairKeys))
	srcDDLs := make(map[string]string, len(pairKeys))
	tgtDDLs := make(map[string]string, len(pairKeys))
	fkDeps := make(map[string][]string)

	inspected := 0
	for _, pk := range pairKeys {
		if err := ctx.Err(); err != nil {
			emitError(err)
			return
		}
		pair := pairByKey[strings.ToLower(pk)]
		inspected++
		pct := 15.0 + 45.0*float64(inspected)/float64(max(totalTables, 1))
		emitProgress("inspecting", pct, fmt.Sprintf("正在采集表结构 %s", pair.pairKey), pair.pairKey, inspected, totalTables)

		if pair.srcName != "" {
			ti, iErr := srcIntro.InspectObject(ctx, srcDB, srcSchema, "table", pair.srcName)
			if iErr != nil {
				emitError(iErr)
				return
			}
			srcTables[pair.srcKey] = ti
			if ddl, dErr := srcIntro.GetDDL(ctx, srcDB, srcSchema, "table", pair.srcName); dErr == nil {
				srcDDLs[pair.srcKey] = ddl
			}
			for _, fk := range ti.ForeignKeys {
				if strings.TrimSpace(fk.RefTable) != "" {
					fkDeps[pair.pairKey] = append(fkDeps[pair.pairKey], fk.RefTable)
				}
			}
		}
		if pair.tgtName != "" {
			ti, iErr := tgtIntro.InspectObject(ctx, tgtDB, tgtSchema, "table", pair.tgtName)
			if iErr != nil {
				emitError(iErr)
				return
			}
			tgtTables[pair.tgtKey] = ti
			if ddl, dErr := tgtIntro.GetDDL(ctx, tgtDB, tgtSchema, "table", pair.tgtName); dErr == nil {
				tgtDDLs[pair.tgtKey] = ddl
			}
			if pair.srcName == "" {
				for _, fk := range ti.ForeignKeys {
					if strings.TrimSpace(fk.RefTable) != "" {
						ref := fk.RefTable
						if renamed, ok := tblRenameTgtToSrc[strings.ToLower(ref)]; ok {
							ref = renamed
						}
						fkDeps[pair.pairKey] = append(fkDeps[pair.pairKey], ref)
					}
				}
			}
		}
	}

	topoOrder, warnings := TopoSortTables(pairKeys, fkDeps)

	var items []SchemaDiffItem
	reverseItems := make(map[string]SchemaDiffItem)
	itemSeq := 0
	nextItemID := func() string {
		itemSeq++
		return fmt.Sprintf("diff-item-%d", itemSeq)
	}

	buildCreateTableItem := func(fromEngine, toEngine string, toDialect driver.Dialect, toDB, toSchema string, fromTbl driver.TableInspect, desiredName, fromDDL string, colMap, tblRename map[string]string, dir, applyTarget, objName, tgtObjName string, idFn func() string) (*SchemaDiffItem, string) {
		remapped := applyTableColumnMappings(fromTbl, desiredName, colMap, tblRename)
		mapped := MapTableForTarget(fromEngine, toEngine, remapped, toDB, toSchema, nil)
		mapped = applySchemaIgnoreOptions(mapped, opts)
		preview, pErr := driver.PreviewDDL(toDialect, driver.DDLChangeSpec{
			Action:      "create_table",
			Database:    toDB,
			Schema:      toSchema,
			ObjectName:  mapped.Name,
			Table:       &mapped,
			IfNotExists: true,
		})
		if pErr != nil {
			return nil, fmt.Sprintf("生成表 %s 建表 DDL 失败：%s", desiredName, pErr.Error())
		}
		item := SchemaDiffItem{
			ID:                idFn(),
			Kind:              "table",
			Database:          toDB,
			Schema:            toSchema,
			ObjectName:        objName,
			ChangeType:        "create",
			Direction:         dir,
			ApplyTarget:       applyTarget,
			Destructive:       false,
			SelectedByDefault: true,
			Summary:           fmt.Sprintf("新建表 %s（%d 列）", mapped.Name, len(mapped.Columns)),
			Statements:        preview.Statements,
			Warnings:          preview.Warnings,
		}
		if tgtObjName != "" && !strings.EqualFold(tgtObjName, objName) {
			item.TargetObjectName = tgtObjName
		}
		if applyTarget == "target" {
			item.SourceDDL = fromDDL
		} else {
			item.TargetDDL = fromDDL
		}
		return &item, ""
	}

	var targetOnlyPairs []*schemaTablePair
	var sourceOnlyPairs []*schemaTablePair

	for idx, pk := range topoOrder {
		if err := ctx.Err(); err != nil {
			emitError(err)
			return
		}
		pct := 60.0 + 25.0*float64(idx+1)/float64(max(len(topoOrder), 1))
		emitProgress("comparing", pct, fmt.Sprintf("正在比对表结构 %s", pk), pk, idx+1, len(topoOrder))

		pair := pairByKey[strings.ToLower(pk)]
		srcTbl, hasSrc := srcTables[pair.srcKey]
		tgtTbl, hasTgt := tgtTables[pair.tgtKey]

		switch direction {
		case "source_to_target":
			switch {
			case hasSrc && !hasTgt:
				desiredTgt := firstNonEmpty(pair.mappedTgtName, pair.srcName)
				it, warn := buildCreateTableItem(
					srcConn.Engine(), tgtConn.Engine(), tgtDialect, tgtDB, tgtSchema,
					srcTbl, desiredTgt, srcDDLs[pair.srcKey], pair.colMap, tblRenameSrcToTgt,
					"source_to_target", "target", pair.srcName, desiredTgt, nextItemID,
				)
				if warn != "" {
					warnings = append(warnings, warn)
					continue
				}
				items = append(items, *it)
				// Precompute reverse (drop in source) for itemDirections override if user flips direction
				reverseItems[it.ID] = SchemaDiffItem{
					ID:          it.ID,
					Kind:        "table",
					Database:    srcDB,
					Schema:      srcSchema,
					ObjectName:  pair.srcName,
					ChangeType:  "drop",
					Direction:   "target_to_source",
					ApplyTarget: "source",
					Destructive: true,
					Summary:     fmt.Sprintf("反向删除源库表 %s", pair.srcName),
					Statements:  []string{buildDropObjectSQL(srcDialect, srcDB, srcSchema, "table", pair.srcName)},
				}
			case hasSrc && hasTgt:
				remappedSrc := applyTableColumnMappings(srcTbl, tgtTbl.Name, pair.colMap, tblRenameSrcToTgt)
				diffItems, tblWarns := diffTablePair(srcConn.Engine(), tgtConn.Engine(), tgtDialect, tgtDB, tgtSchema, remappedSrc, tgtTbl, srcDDLs[pair.srcKey], tgtDDLs[pair.tgtKey], opts, nextItemID)
				warnings = append(warnings, tblWarns...)
				// Precompute reverse alter (target -> source) for itemDirections override
				remappedTgt := applyTableColumnMappings(tgtTbl, srcTbl.Name, pair.invColMap, tblRenameTgtToSrc)
				revItems, _ := diffTablePair(tgtConn.Engine(), srcConn.Engine(), srcDialect, srcDB, srcSchema, remappedTgt, srcTbl, tgtDDLs[pair.tgtKey], srcDDLs[pair.srcKey], opts, func() string { return "rev" })
				for i := range diffItems {
					diffItems[i].Direction = "source_to_target"
					diffItems[i].ApplyTarget = "target"
					diffItems[i].ObjectName = pair.srcName
					if !strings.EqualFold(pair.srcName, pair.tgtName) {
						diffItems[i].TargetObjectName = pair.tgtName
					}
					items = append(items, diffItems[i])
					if len(revItems) > 0 {
						rev := revItems[0]
						rev.ID = diffItems[i].ID
						rev.Direction = "target_to_source"
						rev.ApplyTarget = "source"
						rev.ObjectName = pair.srcName
						if !strings.EqualFold(pair.srcName, pair.tgtName) {
							rev.TargetObjectName = pair.tgtName
						}
						reverseItems[diffItems[i].ID] = rev
					}
				}
			case !hasSrc && hasTgt:
				targetOnlyPairs = append(targetOnlyPairs, pair)
			}

		case "target_to_source":
			switch {
			case !hasSrc && hasTgt:
				desiredSrc := firstNonEmpty(pair.mappedSrcName, pair.tgtName)
				it, warn := buildCreateTableItem(
					tgtConn.Engine(), srcConn.Engine(), srcDialect, srcDB, srcSchema,
					tgtTbl, desiredSrc, tgtDDLs[pair.tgtKey], pair.invColMap, tblRenameTgtToSrc,
					"target_to_source", "source", desiredSrc, pair.tgtName, nextItemID,
				)
				if warn != "" {
					warnings = append(warnings, warn)
					continue
				}
				items = append(items, *it)
				reverseItems[it.ID] = SchemaDiffItem{
					ID:          it.ID,
					Kind:        "table",
					Database:    tgtDB,
					Schema:      tgtSchema,
					ObjectName:  pair.tgtName,
					ChangeType:  "drop",
					Direction:   "source_to_target",
					ApplyTarget: "target",
					Destructive: true,
					Summary:     fmt.Sprintf("反向删除目标库表 %s", pair.tgtName),
					Statements:  []string{buildDropObjectSQL(tgtDialect, tgtDB, tgtSchema, "table", pair.tgtName)},
				}
			case hasSrc && hasTgt:
				remappedTgt := applyTableColumnMappings(tgtTbl, srcTbl.Name, pair.invColMap, tblRenameTgtToSrc)
				diffItems, tblWarns := diffTablePair(tgtConn.Engine(), srcConn.Engine(), srcDialect, srcDB, srcSchema, remappedTgt, srcTbl, tgtDDLs[pair.tgtKey], srcDDLs[pair.srcKey], opts, nextItemID)
				warnings = append(warnings, tblWarns...)
				remappedSrc := applyTableColumnMappings(srcTbl, tgtTbl.Name, pair.colMap, tblRenameSrcToTgt)
				revItems, _ := diffTablePair(srcConn.Engine(), tgtConn.Engine(), tgtDialect, tgtDB, tgtSchema, remappedSrc, tgtTbl, srcDDLs[pair.srcKey], tgtDDLs[pair.tgtKey], opts, func() string { return "rev" })
				for i := range diffItems {
					diffItems[i].Direction = "target_to_source"
					diffItems[i].ApplyTarget = "source"
					diffItems[i].SourceDDL = srcDDLs[pair.srcKey]
					diffItems[i].TargetDDL = tgtDDLs[pair.tgtKey]
					diffItems[i].ObjectName = pair.srcName
					if !strings.EqualFold(pair.srcName, pair.tgtName) {
						diffItems[i].TargetObjectName = pair.tgtName
					}
					items = append(items, diffItems[i])
					if len(revItems) > 0 {
						rev := revItems[0]
						rev.ID = diffItems[i].ID
						rev.Direction = "source_to_target"
						rev.ApplyTarget = "target"
						rev.ObjectName = pair.srcName
						if !strings.EqualFold(pair.srcName, pair.tgtName) {
							rev.TargetObjectName = pair.tgtName
						}
						reverseItems[diffItems[i].ID] = rev
					}
				}
			case hasSrc && !hasTgt:
				sourceOnlyPairs = append(sourceOnlyPairs, pair)
			}

		case "bidirectional":
			switch {
			case hasSrc && !hasTgt:
				desiredTgt := firstNonEmpty(pair.mappedTgtName, pair.srcName)
				it, warn := buildCreateTableItem(
					srcConn.Engine(), tgtConn.Engine(), tgtDialect, tgtDB, tgtSchema,
					srcTbl, desiredTgt, srcDDLs[pair.srcKey], pair.colMap, tblRenameSrcToTgt,
					"source_to_target", "target", pair.srcName, desiredTgt, nextItemID,
				)
				if warn != "" {
					warnings = append(warnings, warn)
					continue
				}
				items = append(items, *it)
				reverseItems[it.ID] = SchemaDiffItem{
					ID:          it.ID,
					Kind:        "table",
					Database:    srcDB,
					Schema:      srcSchema,
					ObjectName:  pair.srcName,
					ChangeType:  "drop",
					Direction:   "target_to_source",
					ApplyTarget: "source",
					Destructive: true,
					Summary:     fmt.Sprintf("反向删除源库表 %s", pair.srcName),
					Statements:  []string{buildDropObjectSQL(srcDialect, srcDB, srcSchema, "table", pair.srcName)},
				}
			case !hasSrc && hasTgt:
				desiredSrc := firstNonEmpty(pair.mappedSrcName, pair.tgtName)
				it, warn := buildCreateTableItem(
					tgtConn.Engine(), srcConn.Engine(), srcDialect, srcDB, srcSchema,
					tgtTbl, desiredSrc, tgtDDLs[pair.tgtKey], pair.invColMap, tblRenameTgtToSrc,
					"target_to_source", "source", desiredSrc, pair.tgtName, nextItemID,
				)
				if warn != "" {
					warnings = append(warnings, warn)
					continue
				}
				items = append(items, *it)
				reverseItems[it.ID] = SchemaDiffItem{
					ID:          it.ID,
					Kind:        "table",
					Database:    tgtDB,
					Schema:      tgtSchema,
					ObjectName:  pair.tgtName,
					ChangeType:  "drop",
					Direction:   "source_to_target",
					ApplyTarget: "target",
					Destructive: true,
					Summary:     fmt.Sprintf("反向删除目标库表 %s", pair.tgtName),
					Statements:  []string{buildDropObjectSQL(tgtDialect, tgtDB, tgtSchema, "table", pair.tgtName)},
				}
			case hasSrc && hasTgt:
				// In bidirectional mode, default additive merge avoids cross-dropping extra columns on each side unless includeDrops is set.
				biOpts := opts
				remappedSrc := applyTableColumnMappings(srcTbl, tgtTbl.Name, pair.colMap, tblRenameSrcToTgt)
				fwdItems, fwdWarns := diffTablePair(srcConn.Engine(), tgtConn.Engine(), tgtDialect, tgtDB, tgtSchema, remappedSrc, tgtTbl, srcDDLs[pair.srcKey], tgtDDLs[pair.tgtKey], biOpts, nextItemID)
				warnings = append(warnings, fwdWarns...)

				remappedTgt := applyTableColumnMappings(tgtTbl, srcTbl.Name, pair.invColMap, tblRenameTgtToSrc)
				revItems, revWarns := diffTablePair(tgtConn.Engine(), srcConn.Engine(), srcDialect, srcDB, srcSchema, remappedTgt, srcTbl, tgtDDLs[pair.tgtKey], srcDDLs[pair.srcKey], biOpts, nextItemID)
				warnings = append(warnings, revWarns...)

				hasConflict := hasSharedColumnConflict(remappedSrc, tgtTbl, biOpts)
				for i := range fwdItems {
					fwdItems[i].Direction = "source_to_target"
					fwdItems[i].ApplyTarget = "target"
					fwdItems[i].ObjectName = pair.srcName
					if !strings.EqualFold(pair.srcName, pair.tgtName) {
						fwdItems[i].TargetObjectName = pair.tgtName
					}
					items = append(items, fwdItems[i])
					if len(revItems) > 0 {
						revCopy := revItems[0]
						revCopy.ID = fwdItems[i].ID
						revCopy.Direction = "target_to_source"
						revCopy.ApplyTarget = "source"
						reverseItems[fwdItems[i].ID] = revCopy
					}
				}
				for i := range revItems {
					revItems[i].Direction = "target_to_source"
					revItems[i].ApplyTarget = "source"
					revItems[i].SourceDDL = srcDDLs[pair.srcKey]
					revItems[i].TargetDDL = tgtDDLs[pair.tgtKey]
					revItems[i].ObjectName = pair.srcName
					if !strings.EqualFold(pair.srcName, pair.tgtName) {
						revItems[i].TargetObjectName = pair.tgtName
					}
					if hasConflict {
						revItems[i].SelectedByDefault = false
						revItems[i].Warnings = append(revItems[i].Warnings, "双向比对检测到同名/映射列在源库与目标库定义冲突，默认保留源→目标方向，请人工确认方向")
					}
					items = append(items, revItems[i])
					if len(fwdItems) > 0 {
						fwdCopy := fwdItems[0]
						fwdCopy.ID = revItems[i].ID
						fwdCopy.Direction = "source_to_target"
						fwdCopy.ApplyTarget = "target"
						reverseItems[revItems[i].ID] = fwdCopy
					}
				}
			}
		}
	}

	// Pass 2: Drops in REVERSE FK topological order (children before parents).
	if len(targetOnlyPairs) > 0 {
		if opts.IncludeDrops {
			for i := len(targetOnlyPairs) - 1; i >= 0; i-- {
				pair := targetOnlyPairs[i]
				tblName := pair.tgtName
				dropStmt := buildDropObjectSQL(tgtDialect, tgtDB, tgtSchema, "table", tblName)
				id := nextItemID()
				items = append(items, SchemaDiffItem{
					ID:                id,
					Kind:              "table",
					Database:          tgtDB,
					Schema:            tgtSchema,
					ObjectName:        tblName,
					ChangeType:        "drop",
					Direction:         "source_to_target",
					ApplyTarget:       "target",
					Destructive:       true,
					SelectedByDefault: false,
					Summary:           fmt.Sprintf("删除目标库多余表 %s（破坏性变更，默认不勾选）", tblName),
					TargetDDL:         tgtDDLs[pair.tgtKey],
					Statements:        []string{dropStmt},
					Warnings:          []string{"删除表将永久清空该表结构与全部数据"},
				})
				if tgtTbl, ok := tgtTables[pair.tgtKey]; ok {
					if revIt, _ := buildCreateTableItem(tgtConn.Engine(), srcConn.Engine(), srcDialect, srcDB, srcSchema, tgtTbl, tblName, tgtDDLs[pair.tgtKey], nil, nil, "target_to_source", "source", tblName, tblName, func() string { return id }); revIt != nil {
						reverseItems[id] = *revIt
					}
				}
			}
		} else {
			names := make([]string, len(targetOnlyPairs))
			for i, p := range targetOnlyPairs {
				names[i] = p.tgtName
			}
			warnings = append(warnings, fmt.Sprintf("目标库存在 %d 张源库不存在的多余表（%s）；因未启用 includeDrops，已默认跳过 DROP TABLE", len(targetOnlyPairs), strings.Join(names, ", ")))
		}
	}

	if len(sourceOnlyPairs) > 0 {
		if opts.IncludeDrops {
			for i := len(sourceOnlyPairs) - 1; i >= 0; i-- {
				pair := sourceOnlyPairs[i]
				tblName := pair.srcName
				dropStmt := buildDropObjectSQL(srcDialect, srcDB, srcSchema, "table", tblName)
				id := nextItemID()
				items = append(items, SchemaDiffItem{
					ID:                id,
					Kind:              "table",
					Database:          srcDB,
					Schema:            srcSchema,
					ObjectName:        tblName,
					ChangeType:        "drop",
					Direction:         "target_to_source",
					ApplyTarget:       "source",
					Destructive:       true,
					SelectedByDefault: false,
					Summary:           fmt.Sprintf("删除源库多余表 %s（破坏性变更，默认不勾选）", tblName),
					SourceDDL:         srcDDLs[pair.srcKey],
					Statements:        []string{dropStmt},
					Warnings:          []string{"删除表将永久清空该表结构与全部数据"},
				})
			}
		} else {
			names := make([]string, len(sourceOnlyPairs))
			for i, p := range sourceOnlyPairs {
				names[i] = p.srcName
			}
			warnings = append(warnings, fmt.Sprintf("源库存在 %d 张目标库不存在的多余表（%s）；因未启用 includeDrops，已默认跳过 DROP TABLE", len(sourceOnlyPairs), strings.Join(names, ", ")))
		}
	}

	// Pass 3: Views (unless ignoreViews is enabled).
	if !opts.IgnoreViews && srcConn.Capabilities().Views && tgtConn.Capabilities().Views {
		emitProgress("views", 88, "正在比对视图定义...", "", len(topoOrder), len(topoOrder))
		var viewItems []SchemaDiffItem
		var viewWarns []string
		var vErr error
		switch direction {
		case "target_to_source":
			viewItems, viewWarns, vErr = diffViewsDirectional(ctx, tgtIntro, srcIntro, srcDialect, tgtDB, tgtSchema, srcDB, srcSchema, tableFilter, opts, "target_to_source", "source", nextItemID)
		case "bidirectional":
			biViewOpts := opts
			biViewOpts.IncludeDrops = false
			fwdV, fwdW, err1 := diffViewsDirectional(ctx, srcIntro, tgtIntro, tgtDialect, srcDB, srcSchema, tgtDB, tgtSchema, tableFilter, biViewOpts, "source_to_target", "target", nextItemID)
			revV, revW, err2 := diffViewsDirectional(ctx, tgtIntro, srcIntro, srcDialect, tgtDB, tgtSchema, srcDB, srcSchema, tableFilter, biViewOpts, "target_to_source", "source", nextItemID)
			if err1 != nil {
				vErr = err1
			} else if err2 != nil {
				vErr = err2
			} else {
				viewItems = append(viewItems, fwdV...)
				for i := range revV {
					if revV[i].ChangeType == "alter" {
						revV[i].SelectedByDefault = false
					}
					viewItems = append(viewItems, revV[i])
				}
				viewWarns = append(fwdW, revW...)
			}
		default:
			viewItems, viewWarns, vErr = diffViewsDirectional(ctx, srcIntro, tgtIntro, tgtDialect, srcDB, srcSchema, tgtDB, tgtSchema, tableFilter, opts, "source_to_target", "target", nextItemID)
		}
		if vErr != nil {
			if errors.Is(vErr, context.Canceled) || ctx.Err() != nil {
				emitError(vErr)
				return
			}
			warnings = append(warnings, "比对视图时遇到警告："+sqlutil.RedactSQL(vErr.Error()))
		} else {
			items = append(items, viewItems...)
			warnings = append(warnings, viewWarns...)
		}
	}

	if items == nil {
		items = []SchemaDiffItem{}
	}
	if topoOrder == nil {
		topoOrder = []string{}
	}
	if warnings == nil {
		warnings = []string{}
	}

	elapsed := time.Since(start).Milliseconds()
	fullResult := &SchemaDiffPlanResult{
		PlanID:    planID,
		Items:     items,
		TopoOrder: topoOrder,
		Warnings:  warnings,
		ElapsedMs: elapsed,
	}

	// Cache full plan for downstream schema_sync jobs.
	e.plans.Put(&CachedPlan{
		PlanID:             planID,
		Kind:               "schema",
		Direction:          direction,
		SourceConnectionID: params.SourceConnectionID,
		SourceDatabase:     srcDB,
		SourceSchema:       srcSchema,
		TargetConnectionID: params.TargetConnectionID,
		TargetDatabase:     tgtDB,
		TargetSchema:       tgtSchema,
		SchemaResult:       fullResult,
		ReverseSchemaItems: reverseItems,
	})

	// Build a frame-budgeted copy for IPC event emission (guaranteed <= 512 KiB).
	eventResult := trimSchemaPlanForEvent(*fullResult)
	emitProgress("done", 100, fmt.Sprintf("结构比对完成，共发现 %d 项差异", len(items)), "", totalTables, totalTables)
	e.emitter.EmitBounded(rpc.Event{
		Topic: "db.diff.done",
		Seq:   seq.Add(1),
		Data: DiffDoneEventData{
			PlanID:       planID,
			Kind:         "schema",
			Status:       "succeeded",
			ElapsedMs:    elapsed,
			SchemaResult: &eventResult,
		},
	})
}

func applyTableColumnMappings(src driver.TableInspect, targetTableName string, colMap, tblRename map[string]string) driver.TableInspect {
	out := src
	if strings.TrimSpace(targetTableName) != "" {
		out.Name = targetTableName
	}
	mapCol := func(name string) string {
		if len(colMap) == 0 {
			return name
		}
		if mapped, ok := colMap[strings.ToLower(strings.TrimSpace(name))]; ok && mapped != "" {
			return mapped
		}
		return name
	}
	if len(src.Columns) > 0 {
		cols := make([]driver.ColumnDef, len(src.Columns))
		for i, c := range src.Columns {
			c.Name = mapCol(c.Name)
			cols[i] = c
		}
		out.Columns = cols
	}
	if len(src.PrimaryKey) > 0 {
		pks := make([]string, len(src.PrimaryKey))
		for i, pk := range src.PrimaryKey {
			pks[i] = mapCol(pk)
		}
		out.PrimaryKey = pks
	}
	if len(src.Indexes) > 0 {
		idxs := make([]driver.IndexDef, len(src.Indexes))
		for i, idx := range src.Indexes {
			if len(idx.Columns) > 0 {
				mappedCols := make([]string, len(idx.Columns))
				for j, c := range idx.Columns {
					mappedCols[j] = mapCol(c)
				}
				idx.Columns = mappedCols
			}
			idxs[i] = idx
		}
		out.Indexes = idxs
	}
	if len(src.ForeignKeys) > 0 {
		fks := make([]driver.ForeignKeyDef, len(src.ForeignKeys))
		for i, fk := range src.ForeignKeys {
			if len(fk.Columns) > 0 {
				mappedCols := make([]string, len(fk.Columns))
				for j, c := range fk.Columns {
					mappedCols[j] = mapCol(c)
				}
				fk.Columns = mappedCols
			}
			if len(tblRename) > 0 && strings.TrimSpace(fk.RefTable) != "" {
				if mappedRef, ok := tblRename[strings.ToLower(strings.TrimSpace(fk.RefTable))]; ok && mappedRef != "" {
					fk.RefTable = mappedRef
				}
			}
			fks[i] = fk
		}
		out.ForeignKeys = fks
	}
	return out
}

func hasSharedColumnConflict(remappedSrc, tgtTbl driver.TableInspect, opts SchemaDiffOptions) bool {
	tgtByLower := make(map[string]driver.ColumnDef, len(tgtTbl.Columns))
	for _, c := range tgtTbl.Columns {
		tgtByLower[strings.ToLower(c.Name)] = c
	}
	for _, sc := range remappedSrc.Columns {
		if tc, ok := tgtByLower[strings.ToLower(sc.Name)]; ok {
			if columnsDifferCanonical(tc, sc, opts) {
				return true
			}
		}
	}
	return false
}

func (e *Engine) openReadOnlyPinned(ctx context.Context, connID, dbOverride, schemaOverride string) (driver.PinnedConn, error) {
	cfg, err := e.resolve(ctx, connID, dbOverride, schemaOverride, true)
	if err != nil {
		return nil, err
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, err
	}
	return conn, nil
}

func applySchemaIgnoreOptions(tbl driver.TableInspect, opts SchemaDiffOptions) driver.TableInspect {
	out := tbl
	if opts.IgnoreComments {
		out.Comment = ""
	}
	if opts.IgnoreAutoIncrement {
		out.AutoIncrement = nil
	}
	if opts.IgnoreCollation {
		out.Charset = ""
		out.Collation = ""
	}
	if opts.IgnoreForeignKeys {
		out.ForeignKeys = nil
	}
	if opts.IgnoreTriggers {
		out.Triggers = nil
	}
	cols := make([]driver.ColumnDef, len(tbl.Columns))
	for i, c := range tbl.Columns {
		if opts.IgnoreComments {
			c.Comment = ""
		}
		if opts.IgnoreAutoIncrement {
			c.AutoIncrement = false
		}
		if opts.IgnoreCollation {
			c.Charset = ""
			c.Collation = ""
		}
		cols[i] = c
	}
	out.Columns = cols
	return out
}

func diffTablePair(
	srcEngine, tgtEngine string,
	tgtDialect driver.Dialect,
	tgtDB, tgtSchema string,
	srcTbl, tgtTbl driver.TableInspect,
	srcDDL, tgtDDL string,
	opts SchemaDiffOptions,
	nextID func() string,
) ([]SchemaDiffItem, []string) {
	desired := MapTableForTarget(srcEngine, tgtEngine, srcTbl, tgtDB, tgtSchema, nil)
	desired = applySchemaIgnoreOptions(desired, opts)
	prev := applySchemaIgnoreOptions(tgtTbl, opts)
	prev.Database = tgtDB
	prev.Schema = tgtSchema

	// Normalize column lookup maps
	prevColMap := make(map[string]driver.ColumnDef, len(prev.Columns))
	for _, c := range prev.Columns {
		prevColMap[strings.ToLower(c.Name)] = c
	}
	desColMap := make(map[string]driver.ColumnDef, len(desired.Columns))
	for _, c := range desired.Columns {
		desColMap[strings.ToLower(c.Name)] = c
	}

	var changesSummary []string
	var itemWarnings []string
	destructive := false
	hasDiff := false

	// Align column names casing & check add/modify
	for i, c := range desired.Columns {
		k := strings.ToLower(c.Name)
		old, existed := prevColMap[k]
		if !existed {
			hasDiff = true
			changesSummary = append(changesSummary, fmt.Sprintf("新增列 %s", c.Name))
			continue
		}
		// Match target casing if identical case-insensitively
		desired.Columns[i].Name = old.Name
		if columnsDifferCanonical(old, c, opts) {
			hasDiff = true
			if IsTypeNarrowing(old, c) {
				destructive = true
				changesSummary = append(changesSummary, fmt.Sprintf("缩窄/收紧列 %s（%s → %s）", old.Name, old.Type, c.Type))
				itemWarnings = append(itemWarnings, fmt.Sprintf("列 %s 类型或非空约束收紧（%s → %s）可能导致数据截断或执行失败", old.Name, old.Type, c.Type))
			} else {
				changesSummary = append(changesSummary, fmt.Sprintf("修改列 %s（%s → %s）", old.Name, old.Type, c.Type))
			}
		} else {
			// Preserve exact target column attributes when logically equivalent to avoid spurious ALTERs.
			desired.Columns[i] = old
		}
	}

	// Handle target-only columns according to IncludeDrops
	for _, old := range prev.Columns {
		k := strings.ToLower(old.Name)
		if _, exists := desColMap[k]; !exists {
			if opts.IncludeDrops {
				hasDiff = true
				destructive = true
				changesSummary = append(changesSummary, fmt.Sprintf("删除列 %s", old.Name))
				itemWarnings = append(itemWarnings, fmt.Sprintf("删除列 %s 将永久丢失该列数据", old.Name))
			} else {
				// Retain extra target column when includeDrops is false.
				desired.Columns = append(desired.Columns, old)
			}
		}
	}

	// Primary key comparison
	if !equalStringSliceFold(prev.PrimaryKey, desired.PrimaryKey) {
		hasDiff = true
		destructive = true
		changesSummary = append(changesSummary, fmt.Sprintf("变更主键（%s → %s）", strings.Join(prev.PrimaryKey, ","), strings.Join(desired.PrimaryKey, ",")))
		itemWarnings = append(itemWarnings, "修改主键属于破坏性变更，可能重建表或影响外键引用")
	}

	// Secondary indexes comparison
	prevIdx := indexMapByKey(prev.Indexes)
	desIdx := indexMapByKey(desired.Indexes)
	var finalIndexes []driver.IndexDef
	for _, idx := range desired.Indexes {
		if idx.Primary {
			continue
		}
		k := strings.ToLower(idx.Name)
		old, existed := prevIdx[k]
		if !existed {
			hasDiff = true
			changesSummary = append(changesSummary, fmt.Sprintf("新增索引 %s", idx.Name))
			finalIndexes = append(finalIndexes, idx)
		} else if !indexDefEqual(old, idx) {
			hasDiff = true
			changesSummary = append(changesSummary, fmt.Sprintf("更新索引 %s", idx.Name))
			finalIndexes = append(finalIndexes, idx)
		} else {
			finalIndexes = append(finalIndexes, old)
		}
	}
	for _, old := range prev.Indexes {
		if old.Primary {
			continue
		}
		k := strings.ToLower(old.Name)
		if _, exists := desIdx[k]; !exists {
			if opts.IncludeDrops {
				hasDiff = true
				destructive = true
				changesSummary = append(changesSummary, fmt.Sprintf("删除索引 %s", old.Name))
			} else {
				finalIndexes = append(finalIndexes, old)
			}
		}
	}
	desired.Indexes = finalIndexes

	// Foreign keys comparison
	if !opts.IgnoreForeignKeys {
		prevFKs := fkMapBySig(prev.ForeignKeys)
		desFKs := fkMapBySig(desired.ForeignKeys)
		var finalFKs []driver.ForeignKeyDef
		for sig, fk := range desFKs {
			if old, ok := prevFKs[sig]; ok {
				finalFKs = append(finalFKs, old)
			} else {
				hasDiff = true
				changesSummary = append(changesSummary, fmt.Sprintf("新增外键 %s → %s", strings.Join(fk.Columns, ","), fk.RefTable))
				finalFKs = append(finalFKs, fk)
			}
		}
		for sig, old := range prevFKs {
			if _, ok := desFKs[sig]; !ok {
				if opts.IncludeDrops {
					hasDiff = true
					destructive = true
					changesSummary = append(changesSummary, fmt.Sprintf("删除外键 %s", old.Name))
				} else {
					finalFKs = append(finalFKs, old)
				}
			}
		}
		desired.ForeignKeys = finalFKs
	}

	// Checks comparison
	prevChks := checkMapBySig(prev.Checks)
	desChks := checkMapBySig(desired.Checks)
	var finalChks []driver.CheckConstraintDef
	for sig, ch := range desChks {
		if old, ok := prevChks[sig]; ok {
			finalChks = append(finalChks, old)
		} else {
			hasDiff = true
			changesSummary = append(changesSummary, fmt.Sprintf("新增 CHECK 约束 %s", firstNonEmpty(ch.Name, ch.Expression)))
			finalChks = append(finalChks, ch)
		}
	}
	for sig, old := range prevChks {
		if _, ok := desChks[sig]; !ok {
			if opts.IncludeDrops {
				hasDiff = true
				destructive = true
				changesSummary = append(changesSummary, fmt.Sprintf("删除 CHECK 约束 %s", firstNonEmpty(old.Name, old.Expression)))
			} else {
				finalChks = append(finalChks, old)
			}
		}
	}
	desired.Checks = finalChks

	// Triggers comparison
	if !opts.IgnoreTriggers {
		prevTrgs := triggerMapByName(prev.Triggers)
		desTrgs := triggerMapByName(desired.Triggers)
		var finalTrgs []driver.TriggerDef
		for k, trg := range desTrgs {
			old, ok := prevTrgs[k]
			if !ok {
				hasDiff = true
				changesSummary = append(changesSummary, fmt.Sprintf("新增触发器 %s", trg.Name))
				finalTrgs = append(finalTrgs, trg)
			} else if !triggerDefEqual(tgtEngine, old, trg) {
				hasDiff = true
				changesSummary = append(changesSummary, fmt.Sprintf("更新触发器 %s", trg.Name))
				finalTrgs = append(finalTrgs, trg)
			} else {
				finalTrgs = append(finalTrgs, old)
			}
		}
		for k, old := range prevTrgs {
			if _, ok := desTrgs[k]; !ok {
				if opts.IncludeDrops {
					hasDiff = true
					destructive = true
					changesSummary = append(changesSummary, fmt.Sprintf("删除触发器 %s", old.Name))
				} else {
					finalTrgs = append(finalTrgs, old)
				}
			}
		}
		desired.Triggers = finalTrgs
	}

	// Table comment
	if !opts.IgnoreComments && strings.TrimSpace(prev.Comment) != strings.TrimSpace(desired.Comment) {
		hasDiff = true
		changesSummary = append(changesSummary, "更新表注释")
	}

	if !hasDiff {
		return nil, nil
	}

	preview, err := driver.PreviewDDL(tgtDialect, driver.DDLChangeSpec{
		Action:        "alter_table",
		Database:      tgtDB,
		Schema:        tgtSchema,
		ObjectName:    prev.Name,
		PreviousTable: &prev,
		Table:         &desired,
	})
	if err != nil {
		return nil, []string{fmt.Sprintf("生成表 %s 增量 DDL 失败：%s", prev.Name, err.Error())}
	}
	if len(preview.Statements) == 0 {
		return nil, nil
	}

	if preview.Destructive || containsDestructiveStatement(tgtEngine, preview.Statements) {
		destructive = true
	}
	// SQLite safe temp-table rebuild drops the original table only after copying data;
	// do NOT mark a non-narrowing, non-column-dropping SQLite rebuild as destructive unless
	// our semantic diff or PreviewDDL marked it destructive.
	if tgtEngine == "sqlite" && !preview.Destructive {
		// Recompute destructive solely from semantic flags (dropped col, narrowing type, PK change, dropped constraints).
		destructive = destructive && true
	}

	allWarns := append(itemWarnings, preview.Warnings...)
	summary := strings.Join(changesSummary, "；")
	if summary == "" {
		summary = fmt.Sprintf("修改表 %s 结构", prev.Name)
	}

	return []SchemaDiffItem{{
		ID:                nextID(),
		Kind:              "table",
		Database:          tgtDB,
		Schema:            tgtSchema,
		ObjectName:        prev.Name,
		ChangeType:        "alter",
		Destructive:       destructive,
		SelectedByDefault: !destructive,
		Summary:           summary,
		SourceDDL:         srcDDL,
		TargetDDL:         tgtDDL,
		Statements:        preview.Statements,
		Warnings:          allWarns,
	}}, nil
}

func containsDestructiveStatement(engine string, stmts []string) bool {
	// Skip SQLite safe temp-table rebuild's internal DROP TABLE of the replaced table
	isSQLiteRebuild := engine == "sqlite" && len(stmts) >= 5 && strings.Contains(stmts[2], "__rd_tmp_")
	for _, s := range stmts {
		toks := sqlutil.SignificantTokens(engine, s)
		if len(toks) == 0 {
			continue
		}
		up0 := strings.ToUpper(toks[0].Text)
		if up0 == "TRUNCATE" {
			return true
		}
		if up0 == "DROP" && !isSQLiteRebuild {
			return true
		}
		if up0 == "ALTER" {
			for i := 1; i < len(toks)-1; i++ {
				if strings.EqualFold(toks[i].Text, "DROP") {
					return true
				}
			}
		}
	}
	return false
}

func columnsDifferCanonical(old, cur driver.ColumnDef, opts SchemaDiffOptions) bool {
	if CanonicalType(old) != CanonicalType(cur) {
		return true
	}
	if normalizeTypeForCompare(old.Type) != normalizeTypeForCompare(cur.Type) {
		return true
	}
	if old.Nullable != cur.Nullable {
		return true
	}
	if normalizeDefault(old.DefaultValue) != normalizeDefault(cur.DefaultValue) {
		return true
	}
	if !opts.IgnoreAutoIncrement && old.AutoIncrement != cur.AutoIncrement {
		return true
	}
	if !opts.IgnoreComments && strings.TrimSpace(old.Comment) != strings.TrimSpace(cur.Comment) {
		return true
	}
	if !opts.IgnoreCollation && strings.ToLower(strings.TrimSpace(old.Collation)) != strings.ToLower(strings.TrimSpace(cur.Collation)) {
		return true
	}
	return false
}

func normalizeTypeForCompare(t string) string {
	s := strings.ToLower(strings.TrimSpace(t))
	s = strings.Join(strings.Fields(s), " ")
	s = strings.ReplaceAll(s, " (", "(")
	s = strings.ReplaceAll(s, ", ", ",")
	// Normalize common SQLite / MySQL / PG aliases
	switch s {
	case "int":
		return "integer"
	case "bool":
		return "boolean"
	}
	return s
}

func normalizeDefault(v *string) string {
	if v == nil {
		return ""
	}
	s := strings.TrimSpace(*v)
	if strings.EqualFold(s, "NULL") {
		return ""
	}
	return s
}

func equalStringSliceFold(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if !strings.EqualFold(strings.TrimSpace(a[i]), strings.TrimSpace(b[i])) {
			return false
		}
	}
	return true
}

func indexMapByKey(list []driver.IndexDef) map[string]driver.IndexDef {
	m := make(map[string]driver.IndexDef, len(list))
	for _, idx := range list {
		if idx.Primary || strings.TrimSpace(idx.Name) == "" {
			continue
		}
		m[strings.ToLower(idx.Name)] = idx
	}
	return m
}

func indexDefEqual(a, b driver.IndexDef) bool {
	return a.Unique == b.Unique &&
		equalStringSliceFold(a.Columns, b.Columns) &&
		strings.EqualFold(strings.TrimSpace(a.WhereClause), strings.TrimSpace(b.WhereClause))
}

func fkMapBySig(list []driver.ForeignKeyDef) map[string]driver.ForeignKeyDef {
	m := make(map[string]driver.ForeignKeyDef, len(list))
	for _, fk := range list {
		sig := strings.ToLower(strings.Join(fk.Columns, ",") + "->" + fk.RefTable + ":" + strings.Join(fk.RefColumns, ",") + "|" + fk.OnDelete + "|" + fk.OnUpdate)
		m[sig] = fk
	}
	return m
}

func checkMapBySig(list []driver.CheckConstraintDef) map[string]driver.CheckConstraintDef {
	m := make(map[string]driver.CheckConstraintDef, len(list))
	for _, ch := range list {
		expr := strings.ToLower(strings.Join(strings.Fields(ch.Expression), " "))
		if expr == "" {
			continue
		}
		m[expr] = ch
	}
	return m
}

func triggerMapByName(list []driver.TriggerDef) map[string]driver.TriggerDef {
	m := make(map[string]driver.TriggerDef, len(list))
	for _, t := range list {
		if strings.TrimSpace(t.Name) == "" {
			continue
		}
		m[strings.ToLower(t.Name)] = t
	}
	return m
}

func triggerDefEqual(engine string, a, b driver.TriggerDef) bool {
	aBody, aWhen := driver.NormalizeTriggerBody(engine, a.Statement)
	bBody, bWhen := driver.NormalizeTriggerBody(engine, b.Statement)
	if a.WhenCondition != "" {
		aWhen = strings.TrimSpace(a.WhenCondition)
	}
	if b.WhenCondition != "" {
		bWhen = strings.TrimSpace(b.WhenCondition)
	}
	return strings.EqualFold(strings.TrimSpace(a.Timing), strings.TrimSpace(b.Timing)) &&
		strings.EqualFold(strings.TrimSpace(a.Event), strings.TrimSpace(b.Event)) &&
		strings.TrimSpace(aBody) == strings.TrimSpace(bBody) &&
		strings.TrimSpace(aWhen) == strings.TrimSpace(bWhen)
}

func diffViewsDirectional(
	ctx context.Context,
	srcIntro, tgtIntro driver.MetaIntrospector,
	tgtDialect driver.Dialect,
	srcDB, srcSchema, tgtDB, tgtSchema string,
	filter map[string]bool,
	opts SchemaDiffOptions,
	direction, applyTarget string,
	nextID func() string,
) ([]SchemaDiffItem, []string, error) {
	srcObjs, _, _, err := srcIntro.ListObjects(ctx, srcDB, srcSchema, "view", "", 2000, 0)
	if err != nil {
		return nil, nil, err
	}
	tgtObjs, _, _, err := tgtIntro.ListObjects(ctx, tgtDB, tgtSchema, "view", "", 2000, 0)
	if err != nil {
		return nil, nil, err
	}

	srcMap := make(map[string]string, len(srcObjs))
	for _, o := range srcObjs {
		k := strings.ToLower(o.Name)
		if len(filter) > 0 && !filter[k] {
			continue
		}
		srcMap[k] = o.Name
	}
	tgtMap := make(map[string]string, len(tgtObjs))
	for _, o := range tgtObjs {
		k := strings.ToLower(o.Name)
		if len(filter) > 0 && !filter[k] {
			continue
		}
		tgtMap[k] = o.Name
	}

	keys := make([]string, 0, len(srcMap)+len(tgtMap))
	seen := map[string]bool{}
	for k := range srcMap {
		if !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
	}
	for k := range tgtMap {
		if !seen[k] {
			seen[k] = true
			keys = append(keys, k)
		}
	}
	slices.Sort(keys)

	var items []SchemaDiffItem
	var warnings []string

	for _, k := range keys {
		if err := ctx.Err(); err != nil {
			return nil, nil, err
		}
		srcName, hasSrc := srcMap[k]
		tgtName, hasTgt := tgtMap[k]

		switch {
		case hasSrc && !hasTgt:
			srcDDL, dErr := srcIntro.GetDDL(ctx, srcDB, srcSchema, "view", srcName)
			if dErr != nil || strings.TrimSpace(srcDDL) == "" {
				warnings = append(warnings, fmt.Sprintf("无法读取源视图 %s 定义", srcName))
				continue
			}
			stmt := normalizeViewCreateSQL(tgtDialect, tgtDB, tgtSchema, srcName, srcDDL, false)
			it := SchemaDiffItem{
				ID:                nextID(),
				Kind:              "view",
				Database:          tgtDB,
				Schema:            tgtSchema,
				ObjectName:        srcName,
				ChangeType:        "create",
				Direction:         direction,
				ApplyTarget:       applyTarget,
				Destructive:       false,
				SelectedByDefault: true,
				Summary:           fmt.Sprintf("新建视图 %s", srcName),
				Statements:        []string{stmt},
			}
			if applyTarget == "target" {
				it.SourceDDL = srcDDL
			} else {
				it.TargetDDL = srcDDL
			}
			items = append(items, it)

		case hasSrc && hasTgt:
			srcDDL, err1 := srcIntro.GetDDL(ctx, srcDB, srcSchema, "view", srcName)
			tgtDDL, err2 := tgtIntro.GetDDL(ctx, tgtDB, tgtSchema, "view", tgtName)
			if err1 != nil || err2 != nil {
				continue
			}
			if normalizeSQLWhitespace(srcDDL) == normalizeSQLWhitespace(tgtDDL) {
				continue
			}
			var stmts []string
			if tgtDialect.Engine() == "sqlite" {
				stmts = []string{
					fmt.Sprintf("DROP VIEW IF EXISTS %s", tgtDialect.QuoteTable(tgtDB, tgtSchema, tgtName)),
					normalizeViewCreateSQL(tgtDialect, tgtDB, tgtSchema, tgtName, srcDDL, false),
				}
			} else {
				stmts = []string{normalizeViewCreateSQL(tgtDialect, tgtDB, tgtSchema, tgtName, srcDDL, true)}
			}
			it := SchemaDiffItem{
				ID:                nextID(),
				Kind:              "view",
				Database:          tgtDB,
				Schema:            tgtSchema,
				ObjectName:        tgtName,
				ChangeType:        "alter",
				Direction:         direction,
				ApplyTarget:       applyTarget,
				Destructive:       false,
				SelectedByDefault: true,
				Summary:           fmt.Sprintf("更新视图 %s 定义", tgtName),
				Statements:        stmts,
			}
			if applyTarget == "target" {
				it.SourceDDL = srcDDL
				it.TargetDDL = tgtDDL
			} else {
				it.SourceDDL = tgtDDL
				it.TargetDDL = srcDDL
			}
			items = append(items, it)

		case !hasSrc && hasTgt && opts.IncludeDrops:
			tgtDDL, _ := tgtIntro.GetDDL(ctx, tgtDB, tgtSchema, "view", tgtName)
			it := SchemaDiffItem{
				ID:                nextID(),
				Kind:              "view",
				Database:          tgtDB,
				Schema:            tgtSchema,
				ObjectName:        tgtName,
				ChangeType:        "drop",
				Direction:         direction,
				ApplyTarget:       applyTarget,
				Destructive:       true,
				SelectedByDefault: false,
				Summary:           fmt.Sprintf("删除多余视图 %s（破坏性变更，默认不勾选）", tgtName),
				Statements:        []string{buildDropObjectSQL(tgtDialect, tgtDB, tgtSchema, "view", tgtName)},
			}
			if applyTarget == "target" {
				it.TargetDDL = tgtDDL
			} else {
				it.SourceDDL = tgtDDL
			}
			items = append(items, it)
		}
	}
	return items, warnings, nil
}

func normalizeViewCreateSQL(d driver.Dialect, db, schema, name, rawDDL string, orReplace bool) string {
	trimmed := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(rawDDL), ";"))
	upper := strings.ToUpper(trimmed)
	if strings.HasPrefix(upper, "CREATE ") {
		if orReplace && d.Engine() != "sqlite" && !strings.Contains(upper, "OR REPLACE") {
			return "CREATE OR REPLACE " + strings.TrimSpace(trimmed[len("CREATE "):])
		}
		return trimmed
	}
	prefix := "CREATE VIEW "
	if orReplace && d.Engine() != "sqlite" {
		prefix = "CREATE OR REPLACE VIEW "
	}
	return fmt.Sprintf("%s%s AS %s", prefix, d.QuoteTable(db, schema, name), trimmed)
}

func normalizeSQLWhitespace(s string) string {
	return strings.ToLower(strings.Join(strings.Fields(strings.TrimSuffix(strings.TrimSpace(s), ";")), " "))
}

func buildDropObjectSQL(d driver.Dialect, db, schema, kind, name string) string {
	kw := "TABLE"
	if strings.EqualFold(kind, "view") {
		kw = "VIEW"
	}
	target := d.QuoteTable(db, schema, name)
	if d.Engine() == "oracle" {
		return fmt.Sprintf("DROP %s %s", kw, target)
	}
	return fmt.Sprintf("DROP %s IF EXISTS %s", kw, target)
}

func trimSchemaPlanForEvent(res SchemaDiffPlanResult) SchemaDiffPlanResult {
	out := res
	out.Items = make([]SchemaDiffItem, len(res.Items))
	for i, it := range res.Items {
		cp := it
		if len(cp.SourceDDL) > 4096 {
			cp.SourceDDL = trimUTF8Bytes(cp.SourceDDL, 4096) + "\n-- ...(已截断)"
		}
		if len(cp.TargetDDL) > 4096 {
			cp.TargetDDL = trimUTF8Bytes(cp.TargetDDL, 4096) + "\n-- ...(已截断)"
		}
		out.Items[i] = cp
	}
	return out
}

func trimUTF8Bytes(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && (s[end]&0xc0) == 0x80 {
		end--
	}
	return s[:end]
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

// DiffTableSnapshots compares two in-memory table snapshots (keyed by lowercase table name)
// using Kahn FK topological ordering (parents before children for create/alter, reverse for drop),
// cross-engine type mapping, type narrowing detection, and destructive default safeguards.
// Reused by ER modeler's bidirectional db.model.syncPlan.
func DiffTableSnapshots(
	srcEngine, tgtEngine string,
	tgtDialect driver.Dialect,
	tgtDB, tgtSchema string,
	srcTables, tgtTables map[string]driver.TableInspect,
	srcDDLs, tgtDDLs map[string]string,
	opts SchemaDiffOptions,
) (items []SchemaDiffItem, topoOrder []string, warnings []string) {
	allTableKeys := make(map[string]string, len(srcTables)+len(tgtTables))
	fkDeps := make(map[string][]string)

	for k, ti := range srcTables {
		name := ti.Name
		if name == "" {
			name = k
		}
		allTableKeys[k] = name
		for _, fk := range ti.ForeignKeys {
			if strings.TrimSpace(fk.RefTable) != "" {
				fkDeps[name] = append(fkDeps[name], fk.RefTable)
			}
		}
	}
	for k, ti := range tgtTables {
		name := ti.Name
		if name == "" {
			name = k
		}
		if _, exists := allTableKeys[k]; !exists {
			allTableKeys[k] = name
			for _, fk := range ti.ForeignKeys {
				if strings.TrimSpace(fk.RefTable) != "" {
					fkDeps[name] = append(fkDeps[name], fk.RefTable)
				}
			}
		}
	}

	allNames := make([]string, 0, len(allTableKeys))
	for _, v := range allTableKeys {
		allNames = append(allNames, v)
	}
	topoOrder, warnings = TopoSortTables(allNames, fkDeps)

	itemSeq := 0
	nextItemID := func() string {
		itemSeq++
		return fmt.Sprintf("diff-item-%d", itemSeq)
	}

	var targetOnlyOrder []string
	for _, tblName := range topoOrder {
		key := strings.ToLower(tblName)
		srcTbl, hasSrc := srcTables[key]
		tgtTbl, hasTgt := tgtTables[key]

		switch {
		case hasSrc && !hasTgt:
			mapped := MapTableForTarget(srcEngine, tgtEngine, srcTbl, tgtDB, tgtSchema, nil)
			mapped = applySchemaIgnoreOptions(mapped, opts)
			preview, pErr := driver.PreviewDDL(tgtDialect, driver.DDLChangeSpec{
				Action:      "create_table",
				Database:    tgtDB,
				Schema:      tgtSchema,
				ObjectName:  mapped.Name,
				Table:       &mapped,
				IfNotExists: true,
			})
			if pErr != nil {
				warnings = append(warnings, fmt.Sprintf("生成表 %s 建表 DDL 失败：%s", tblName, pErr.Error()))
				continue
			}
			items = append(items, SchemaDiffItem{
				ID:                nextItemID(),
				Kind:              "table",
				Database:          tgtDB,
				Schema:            tgtSchema,
				ObjectName:        mapped.Name,
				ChangeType:        "create",
				Destructive:       false,
				SelectedByDefault: true,
				Summary:           fmt.Sprintf("新建表 %s（%d 列）", mapped.Name, len(mapped.Columns)),
				SourceDDL:         srcDDLs[key],
				Statements:        preview.Statements,
				Warnings:          preview.Warnings,
			})

		case hasSrc && hasTgt:
			diffItems, tblWarns := diffTablePair(srcEngine, tgtEngine, tgtDialect, tgtDB, tgtSchema, srcTbl, tgtTbl, srcDDLs[key], tgtDDLs[key], opts, nextItemID)
			items = append(items, diffItems...)
			warnings = append(warnings, tblWarns...)

		case !hasSrc && hasTgt:
			targetOnlyOrder = append(targetOnlyOrder, tblName)
		}
	}

	if len(targetOnlyOrder) > 0 {
		if opts.IncludeDrops {
			for i := len(targetOnlyOrder) - 1; i >= 0; i-- {
				tblName := targetOnlyOrder[i]
				key := strings.ToLower(tblName)
				dropStmt := buildDropObjectSQL(tgtDialect, tgtDB, tgtSchema, "table", tblName)
				items = append(items, SchemaDiffItem{
					ID:                nextItemID(),
					Kind:              "table",
					Database:          tgtDB,
					Schema:            tgtSchema,
					ObjectName:        tblName,
					ChangeType:        "drop",
					Destructive:       true,
					SelectedByDefault: false,
					Summary:           fmt.Sprintf("删除目标多余表 %s（破坏性变更，默认不勾选）", tblName),
					TargetDDL:         tgtDDLs[key],
					Statements:        []string{dropStmt},
					Warnings:          []string{"删除表将永久清空该表结构与全部数据"},
				})
			}
		} else {
			warnings = append(warnings, fmt.Sprintf("目标存在 %d 张源端不存在的多余表（%s）；因未启用 includeDrops，已默认跳过 DROP TABLE", len(targetOnlyOrder), strings.Join(targetOnlyOrder, ", ")))
		}
	}

	if items == nil {
		items = []SchemaDiffItem{}
	}
	if topoOrder == nil {
		topoOrder = []string{}
	}
	if warnings == nil {
		warnings = []string{}
	}
	return items, topoOrder, warnings
}
