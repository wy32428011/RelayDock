package modeler

import (
	"context"
	"fmt"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
)

// SyncPlan computes a bidirectional diff between a saved ER model and a live relational database.
//   - direction == "model_to_db": compares model (source) -> live DB (target) using syncengine,
//     registers the resulting plan in PlanRegistry so downstream schema_sync jobs can execute it.
//   - direction == "db_to_model": compares live DB (source) -> model (target) and produces
//     updatedSchema so the frontend can update the ER diagram in one click.
func (s *Service) SyncPlan(ctx context.Context, params SyncPlanParams) (SyncPlanResult, error) {
	direction := strings.ToLower(strings.TrimSpace(params.Direction))
	if direction != "model_to_db" && direction != "db_to_model" {
		return SyncPlanResult{}, rpc.Error("BAD_PARAMS", "模型同步方向无效，仅支持 model_to_db 或 db_to_model")
	}
	if strings.TrimSpace(params.ModelID) == "" || strings.TrimSpace(params.ConnectionID) == "" {
		return SyncPlanResult{}, rpc.Error("BAD_PARAMS", "模型同步对比需要同时指定 modelId 与 connectionId")
	}

	model, err := s.Get(ctx, params.ModelID)
	if err != nil {
		return SyncPlanResult{}, err
	}

	metaConn, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return SyncPlanResult{}, err
	}
	if !isSupportedSQLEngine(metaConn.Engine) {
		return SyncPlanResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "模型同步对比仅支持关系型 SQL 数据库引擎")
	}

	liveConn, err := s.openReadOnlyPinned(ctx, params.ConnectionID, params.Database, params.Schema)
	if err != nil {
		return SyncPlanResult{}, err
	}
	defer liveConn.Close()

	intro := liveConn.Introspector()
	liveDialect := liveConn.Dialect()
	if intro == nil || liveDialect == nil {
		return SyncPlanResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "目标数据库连接不支持元数据内省或方言生成")
	}

	liveDB := firstNonEmpty(params.Database, liveConn.DatabaseName())
	liveSchema := firstNonEmpty(params.Schema, liveConn.SchemaName())

	opts := syncengine.SchemaDiffOptions{}
	if params.Options != nil {
		opts = *params.Options
	}

	// Introspect live DB tables.
	objs, _, _, err := intro.ListObjects(ctx, liveDB, liveSchema, "table", "", 5000, 0)
	if err != nil {
		return SyncPlanResult{}, err
	}

	dbTables := make(map[string]driver.TableInspect, len(objs))
	dbDDLs := make(map[string]string, len(objs))
	liveInspected := make([]driver.TableInspect, 0, len(objs))
	var warnings []string

	for _, o := range objs {
		if err := ctx.Err(); err != nil {
			return SyncPlanResult{}, err
		}
		ti, iErr := intro.InspectObject(ctx, liveDB, liveSchema, "table", o.Name)
		if iErr != nil {
			warnings = append(warnings, fmt.Sprintf("读取实库表 %s 结构失败：%s", o.Name, iErr.Error()))
			continue
		}
		k := strings.ToLower(o.Name)
		dbTables[k] = ti
		liveInspected = append(liveInspected, ti)
		if ddl, dErr := intro.GetDDL(ctx, liveDB, liveSchema, "table", o.Name); dErr == nil {
			dbDDLs[k] = ddl
		}
	}

	// Build model table snapshots.
	modelEngine := strings.ToLower(strings.TrimSpace(firstNonEmpty(model.TargetEngine, liveConn.Engine())))
	if !isSupportedSQLEngine(modelEngine) {
		modelEngine = liveConn.Engine()
	}
	modelDrv, mErr := driver.Get(modelEngine)
	modelDialect := liveDialect
	if mErr == nil && modelDrv.Dialect() != nil {
		modelDialect = modelDrv.Dialect()
	}

	modelTables := make(map[string]driver.TableInspect, len(model.Schema.Tables))
	modelDDLs := make(map[string]string, len(model.Schema.Tables))
	for _, tbl := range model.Schema.Tables {
		if strings.TrimSpace(tbl.Name) == "" {
			continue
		}
		ti := erTableToInspect(tbl, model.Schema.Relations, model.Schema.Database, model.Schema.Schema)
		k := strings.ToLower(tbl.Name)
		modelTables[k] = ti
		if prev, pErr := driver.PreviewDDL(modelDialect, driver.DDLChangeSpec{
			Action:      "create_table",
			Database:    model.Schema.Database,
			Schema:      firstNonEmpty(tbl.Schema, model.Schema.Schema),
			ObjectName:  ti.Name,
			Table:       &ti,
			IfNotExists: true,
		}); pErr == nil {
			modelDDLs[k] = prev.SQL
		}
	}

	planID := syncengine.NewPlanID("msync")

	if direction == "model_to_db" {
		items, topoOrder, diffWarns := syncengine.DiffTableSnapshots(
			modelEngine,
			liveConn.Engine(),
			liveDialect,
			liveDB,
			liveSchema,
			modelTables,
			dbTables,
			modelDDLs,
			dbDDLs,
			opts,
		)
		warnings = append(warnings, diffWarns...)
		if warnings == nil {
			warnings = []string{}
		}

		if s.plans != nil {
			s.plans.Put(&syncengine.CachedPlan{
				PlanID:             planID,
				Kind:               "schema",
				TargetConnectionID: params.ConnectionID,
				TargetDatabase:     liveDB,
				TargetSchema:       liveSchema,
				SchemaResult: &syncengine.SchemaDiffPlanResult{
					PlanID:    planID,
					Items:     items,
					TopoOrder: topoOrder,
					Warnings:  warnings,
				},
			})
		}

		return SyncPlanResult{
			PlanID:    planID,
			Direction: "model_to_db",
			Items:     items,
			TopoOrder: topoOrder,
			Warnings:  warnings,
		}, nil
	}

	// direction == "db_to_model"
	items, topoOrder, diffWarns := syncengine.DiffTableSnapshots(
		liveConn.Engine(),
		modelEngine,
		modelDialect,
		firstNonEmpty(model.Schema.Database, liveDB),
		firstNonEmpty(model.Schema.Schema, liveSchema),
		dbTables,
		modelTables,
		dbDDLs,
		modelDDLs,
		opts,
	)
	warnings = append(warnings, diffWarns...)

	updatedSchema, mergeWarns := mergeLiveDBIntoModelSchema(model.Schema, liveDB, liveSchema, liveInspected, opts)
	warnings = append(warnings, mergeWarns...)
	if warnings == nil {
		warnings = []string{}
	}

	return SyncPlanResult{
		PlanID:        planID,
		Direction:     "db_to_model",
		Items:         items,
		TopoOrder:     topoOrder,
		Warnings:      warnings,
		UpdatedSchema: &updatedSchema,
	}, nil
}

// mergeLiveDBIntoModelSchema produces an updated ErSchema reflecting live DB tables while preserving
// existing model IDs, logical names, colors, groups, and (when includeDrops is false) model-only tables/columns.
func mergeLiveDBIntoModelSchema(existing ErSchema, liveDB, liveSchema string, liveInspected []driver.TableInspect, opts syncengine.SchemaDiffOptions) (ErSchema, []string) {
	liveEr, topoWarns := inspectedTablesToErSchema(
		firstNonEmpty(liveDB, existing.Database),
		firstNonEmpty(liveSchema, existing.Schema),
		liveInspected,
	)

	existingByKey := make(map[string]ErTable, len(existing.Tables))
	for _, t := range existing.Tables {
		existingByKey[strings.ToLower(t.Name)] = t
	}

	liveByKey := make(map[string]bool, len(liveEr.Tables))
	mergedTables := make([]ErTable, 0, len(liveEr.Tables)+len(existing.Tables))

	for _, lt := range liveEr.Tables {
		k := strings.ToLower(lt.Name)
		liveByKey[k] = true
		if old, existed := existingByKey[k]; existed {
			lt.ID = old.ID
			if lt.LogicalName == "" {
				lt.LogicalName = old.LogicalName
			}
			if lt.Color == "" {
				lt.Color = old.Color
			}
			if lt.Group == "" {
				lt.Group = old.Group
			}
			if lt.Comment == "" && opts.IgnoreComments {
				lt.Comment = old.Comment
			}
			// Preserve column logical names / IDs and (when !includeDrops) model-only columns.
			oldColByKey := make(map[string]ErColumn, len(old.Columns))
			for _, oc := range old.Columns {
				oldColByKey[strings.ToLower(oc.Name)] = oc
			}
			liveColSet := make(map[string]bool, len(lt.Columns))
			for i := range lt.Columns {
				ck := strings.ToLower(lt.Columns[i].Name)
				liveColSet[ck] = true
				if oc, ok := oldColByKey[ck]; ok {
					if lt.Columns[i].ID == "" {
						lt.Columns[i].ID = oc.ID
					}
					if lt.Columns[i].LogicalName == "" {
						lt.Columns[i].LogicalName = oc.LogicalName
					}
				}
			}
			if !opts.IncludeDrops {
				for _, oc := range old.Columns {
					if !liveColSet[strings.ToLower(oc.Name)] {
						lt.Columns = append(lt.Columns, oc)
					}
				}
			}
		}
		mergedTables = append(mergedTables, lt)
	}

	if !opts.IncludeDrops {
		for _, old := range existing.Tables {
			if !liveByKey[strings.ToLower(old.Name)] {
				mergedTables = append(mergedTables, old)
			}
		}
	}

	// Preserve relations from live DB, plus model-only relations when !includeDrops.
	mergedRels := append([]ErRelation(nil), liveEr.Relations...)
	if !opts.IncludeDrops {
		liveRelSigs := make(map[string]bool, len(liveEr.Relations))
		for _, r := range liveEr.Relations {
			liveRelSigs[relSignature(r)] = true
		}
		for _, r := range existing.Relations {
			if !liveRelSigs[relSignature(r)] {
				mergedRels = append(mergedRels, r)
			}
		}
	}

	return normalizeSchema(ErSchema{
		Database:  firstNonEmpty(liveDB, existing.Database),
		Schema:    firstNonEmpty(liveSchema, existing.Schema),
		Tables:    mergedTables,
		Relations: mergedRels,
	}), topoWarns
}

func relSignature(r ErRelation) string {
	return strings.ToLower(r.SourceTable + ":" + strings.Join(r.SourceColumns, ",") + "->" + r.TargetTable + ":" + strings.Join(r.TargetColumns, ","))
}
