package modeler

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// Service implements all 9 Phase 4 db.model.* RPC methods.
type Service struct {
	store   *state.Store
	resolve syncengine.ConnResolver
	plans   *syncengine.PlanRegistry
}

// New creates a modeler Service backed by state.Store, connection resolver, and PlanRegistry.
func New(store *state.Store, resolve syncengine.ConnResolver, plans *syncengine.PlanRegistry) *Service {
	return &Service{
		store:   store,
		resolve: resolve,
		plans:   plans,
	}
}

// List returns summaries for all saved ER models.
func (s *Service) List(ctx context.Context) ([]ModelSummary, error) {
	rows, err := s.store.ListDbModels(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]ModelSummary, 0, len(rows))
	for _, r := range rows {
		out = append(out, modelSummaryFromState(r))
	}
	return out, nil
}

// Get loads a single ER model by ID.
func (s *Service) Get(ctx context.Context, id string) (Model, error) {
	sm, err := s.store.GetDbModel(ctx, id)
	if err != nil {
		return Model{}, err
	}
	return modelFromState(sm)
}

// Save creates or updates an ER model with optional optimistic concurrency checking (DB_MODEL_CONFLICT).
func (s *Service) Save(ctx context.Context, params SaveParams) (Model, error) {
	draft := params.Model
	expectedRev := params.ExpectedVersionRev
	if expectedRev == nil {
		expectedRev = draft.ExpectedVersionRev
	} else if draft.ExpectedVersionRev != nil && *expectedRev != *draft.ExpectedVersionRev {
		return Model{}, rpc.Error("BAD_PARAMS", "模型保存参数中的 expectedVersionRev 不一致")
	}

	modelType := strings.ToLower(strings.TrimSpace(draft.ModelType))
	if modelType == "" {
		modelType = state.DbModelTypePhysical
	}
	schema := normalizeSchema(draft.Schema)
	diagram := normalizeDiagram(draft.Diagram, schema)

	schemaBytes, err := json.Marshal(schema)
	if err != nil {
		return Model{}, rpc.Error("BAD_PARAMS", "无法序列化数据模型 schema")
	}
	diagramBytes, err := json.Marshal(diagram)
	if err != nil {
		return Model{}, rpc.Error("BAD_PARAMS", "无法序列化数据模型画布布局")
	}

	saved, err := s.store.SaveDbModel(ctx, state.DbModel{
		ID:            draft.ID,
		Name:          draft.Name,
		ModelType:     modelType,
		TargetEngine:  draft.TargetEngine,
		TargetVersion: draft.TargetVersion,
		Description:   draft.Description,
		SchemaJSON:    string(schemaBytes),
		DiagramJSON:   string(diagramBytes),
	}, expectedRev)
	if err != nil {
		return Model{}, err
	}
	return modelFromState(saved)
}

// Delete removes an ER model by ID.
func (s *Service) Delete(ctx context.Context, id string) (bool, error) {
	return s.store.DeleteDbModel(ctx, id)
}

// ReverseEngineer introspects a live relational database connection using MetaIntrospector,
// constructs tables, columns, indexes, inferred FK cardinalities (1:1 / N:1), and an initial
// Kahn-ordered 2D grid diagram, persists the resulting DbModel, and returns ReverseResult.
func (s *Service) ReverseEngineer(ctx context.Context, params ReverseEngineerParams) (ReverseResult, error) {
	connID := strings.TrimSpace(params.ConnectionID)
	if connID == "" {
		return ReverseResult{}, rpc.Error("BAD_PARAMS", "逆向工程需要指定数据库连接 connectionId")
	}
	metaConn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return ReverseResult{}, err
	}
	if !isSupportedSQLEngine(metaConn.Engine) {
		return ReverseResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "ER 逆向建模仅支持关系型 SQL 数据库引擎")
	}

	conn, err := s.openReadOnlyPinned(ctx, connID, params.Database, params.Schema)
	if err != nil {
		return ReverseResult{}, err
	}
	defer conn.Close()

	intro := conn.Introspector()
	if intro == nil {
		return ReverseResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库驱动不支持元数据内省")
	}

	dbName := firstNonEmpty(params.Database, conn.DatabaseName())
	schemaName := firstNonEmpty(params.Schema, conn.SchemaName())

	objs, _, _, err := intro.ListObjects(ctx, dbName, schemaName, "table", "", 5000, 0)
	if err != nil {
		return ReverseResult{}, err
	}

	available := make(map[string]string, len(objs))
	orderedNames := make([]string, 0, len(objs))
	for _, o := range objs {
		k := strings.ToLower(o.Name)
		available[k] = o.Name
		orderedNames = append(orderedNames, o.Name)
	}

	var warnings []string
	var targetNames []string
	if len(params.Tables) > 0 {
		seen := make(map[string]bool, len(params.Tables))
		for _, raw := range params.Tables {
			t := strings.TrimSpace(raw)
			if t == "" {
				continue
			}
			k := strings.ToLower(t)
			if seen[k] {
				continue
			}
			seen[k] = true
			if actual, ok := available[k]; ok {
				targetNames = append(targetNames, actual)
			} else {
				warnings = append(warnings, fmt.Sprintf("未在目标库中找到表 %s，已跳过", t))
			}
		}
	} else {
		targetNames = orderedNames
	}

	inspected := make([]driver.TableInspect, 0, len(targetNames))
	for _, name := range targetNames {
		if err := ctx.Err(); err != nil {
			return ReverseResult{}, err
		}
		ti, iErr := intro.InspectObject(ctx, dbName, schemaName, "table", name)
		if iErr != nil {
			warnings = append(warnings, fmt.Sprintf("采集表 %s 元数据失败：%s", name, iErr.Error()))
			continue
		}
		inspected = append(inspected, ti)
	}

	schema, topoWarns := inspectedTablesToErSchema(dbName, schemaName, inspected)
	warnings = append(warnings, topoWarns...)
	diagram := buildGridDiagram(schema)

	modelName := strings.TrimSpace(params.Name)
	if modelName == "" {
		scope := firstNonEmpty(dbName, schemaName, metaConn.Engine)
		modelName = fmt.Sprintf("%s · %s", metaConn.Name, scope)
	}
	modelType := strings.ToLower(strings.TrimSpace(params.ModelType))
	if modelType == "" {
		modelType = state.DbModelTypePhysical
	}

	saved, err := s.Save(ctx, SaveParams{
		Model: ModelDraft{
			Name:          modelName,
			ModelType:     modelType,
			TargetEngine:  metaConn.Engine,
			TargetVersion: conn.ServerVersion(),
			Description:   fmt.Sprintf("由连接「%s」逆向工程生成", metaConn.Name),
			Schema:        schema,
			Diagram:       &diagram,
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

func (s *Service) openReadOnlyPinned(ctx context.Context, connID, dbOverride, schemaOverride string) (driver.PinnedConn, error) {
	cfg, err := s.resolve(ctx, connID, dbOverride, schemaOverride, true)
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

func inspectedTablesToErSchema(dbName, schemaName string, inspected []driver.TableInspect) (ErSchema, []string) {
	byKey := make(map[string]driver.TableInspect, len(inspected))
	names := make([]string, 0, len(inspected))
	fkDeps := make(map[string][]string)

	for _, ti := range inspected {
		k := strings.ToLower(ti.Name)
		byKey[k] = ti
		names = append(names, ti.Name)
		for _, fk := range ti.ForeignKeys {
			if strings.TrimSpace(fk.RefTable) != "" {
				fkDeps[ti.Name] = append(fkDeps[ti.Name], fk.RefTable)
			}
		}
	}

	topoOrder, topoWarns := syncengine.TopoSortTables(names, fkDeps)

	tables := make([]ErTable, 0, len(topoOrder))
	relations := make([]ErRelation, 0)
	relIdx := 0

	for _, name := range topoOrder {
		ti, ok := byKey[strings.ToLower(name)]
		if !ok {
			continue
		}
		pkSet := make(map[string]bool, len(ti.PrimaryKey))
		for _, pk := range ti.PrimaryKey {
			pkSet[strings.ToLower(pk)] = true
		}

		// Identify single-column unique indexes to flag column.Unique.
		uniqueSingle := make(map[string]bool)
		uniqueSets := make([][]string, 0)
		if len(ti.PrimaryKey) > 0 {
			uniqueSets = append(uniqueSets, ti.PrimaryKey)
		}
		for _, idx := range ti.Indexes {
			if idx.Unique && len(idx.Columns) > 0 {
				uniqueSets = append(uniqueSets, idx.Columns)
				if len(idx.Columns) == 1 {
					uniqueSingle[strings.ToLower(idx.Columns[0])] = true
				}
			}
		}

		cols := make([]ErColumn, 0, len(ti.Columns))
		for _, c := range ti.Columns {
			isPK := c.PrimaryKey || pkSet[strings.ToLower(c.Name)]
			isUnique := c.Unique || uniqueSingle[strings.ToLower(c.Name)]
			if isUnique {
				uniqueSets = append(uniqueSets, []string{c.Name})
			}
			var defVal *string
			if c.DefaultValue != nil {
				v := *c.DefaultValue
				defVal = &v
			}
			cols = append(cols, ErColumn{
				Name:          c.Name,
				Type:          c.Type,
				CanonicalType: syncengine.CanonicalType(c),
				Nullable:      c.Nullable,
				PrimaryKey:    isPK,
				AutoIncrement: c.AutoIncrement,
				Unique:        isUnique,
				Unsigned:      c.Unsigned,
				Length:        c.Length,
				Precision:     c.Precision,
				Scale:         c.Scale,
				DefaultValue:  defVal,
				DefaultIsExpr: c.DefaultIsExpr,
				Comment:       c.Comment,
			})
		}

		var nonPKIndexes []driver.IndexDef
		for _, idx := range ti.Indexes {
			if idx.Primary {
				continue
			}
			nonPKIndexes = append(nonPKIndexes, idx)
		}

		tables = append(tables, ErTable{
			ID:        "tbl-" + sanitizeIdent(ti.Name),
			Name:      ti.Name,
			Schema:    ti.Schema,
			Engine:    ti.StorageEngine,
			Charset:   ti.Charset,
			Collation: ti.Collation,
			Comment:   ti.Comment,
			Columns:   cols,
			Indexes:   nonPKIndexes,
			Checks:    ti.Checks,
		})

		for _, fk := range ti.ForeignKeys {
			if len(fk.Columns) == 0 || strings.TrimSpace(fk.RefTable) == "" {
				continue
			}
			relIdx++
			refCols := fk.RefColumns
			if len(refCols) == 0 {
				if refTi, ok := byKey[strings.ToLower(fk.RefTable)]; ok && len(refTi.PrimaryKey) == len(fk.Columns) {
					refCols = refTi.PrimaryKey
				}
			}
			cardinality := inferFKCardinality(fk.Columns, uniqueSets)
			identifying := len(pkSet) > 0 && allColsInSet(fk.Columns, pkSet)
			relName := strings.TrimSpace(fk.Name)
			if relName == "" {
				relName = fmt.Sprintf("fk_%s_%s", sanitizeIdent(ti.Name), sanitizeIdent(strings.Join(fk.Columns, "_")))
			}
			relations = append(relations, ErRelation{
				ID:            fmt.Sprintf("rel-%s-%s-%d", sanitizeIdent(ti.Name), sanitizeIdent(fk.RefTable), relIdx),
				Name:          relName,
				SourceTable:   ti.Name,
				SourceColumns: append([]string(nil), fk.Columns...),
				TargetTable:   fk.RefTable,
				TargetColumns: append([]string(nil), refCols...),
				Cardinality:   cardinality,
				Identifying:   identifying,
				OnUpdate:      fk.OnUpdate,
				OnDelete:      fk.OnDelete,
			})
		}
	}

	return normalizeSchema(ErSchema{
		Database:  dbName,
		Schema:    schemaName,
		Tables:    tables,
		Relations: relations,
	}), topoWarns
}

func inferFKCardinality(fkCols []string, uniqueSets [][]string) string {
	for _, set := range uniqueSets {
		if equalColSetsFold(fkCols, set) {
			return "1:1"
		}
	}
	return "N:1"
}

func equalColSetsFold(a, b []string) bool {
	if len(a) == 0 || len(a) != len(b) {
		return false
	}
	m := make(map[string]int, len(a))
	for _, x := range a {
		m[strings.ToLower(strings.TrimSpace(x))]++
	}
	for _, y := range b {
		k := strings.ToLower(strings.TrimSpace(y))
		if m[k] == 0 {
			return false
		}
		m[k]--
	}
	return true
}

func allColsInSet(cols []string, set map[string]bool) bool {
	if len(cols) == 0 {
		return false
	}
	for _, c := range cols {
		if !set[strings.ToLower(strings.TrimSpace(c))] {
			return false
		}
	}
	return true
}

// erTableToInspect converts an ErTable and its outgoing ErRelations into a driver.TableInspect
// suitable for driver.PreviewDDL and syncengine.DiffTableSnapshots.
func erTableToInspect(tbl ErTable, allRelations []ErRelation, dbName, schemaName string) driver.TableInspect {
	effSchema := firstNonEmpty(tbl.Schema, schemaName)
	cols := make([]driver.ColumnDef, 0, len(tbl.Columns))
	var pkCols []string
	for i, c := range tbl.Columns {
		var defVal *string
		if c.DefaultValue != nil {
			v := *c.DefaultValue
			defVal = &v
		}
		canon := strings.TrimSpace(c.CanonicalType)
		if canon == "" {
			canon = driver.MapCanonicalTypeCommon(c.Type)
		}
		if c.PrimaryKey {
			pkCols = append(pkCols, c.Name)
		}
		cols = append(cols, driver.ColumnDef{
			Name:            c.Name,
			Type:            c.Type,
			CanonicalType:   canon,
			Nullable:        c.Nullable && !c.PrimaryKey,
			DefaultValue:    defVal,
			DefaultIsExpr:   c.DefaultIsExpr,
			PrimaryKey:      c.PrimaryKey,
			AutoIncrement:   c.AutoIncrement,
			Unique:          c.Unique && !c.PrimaryKey,
			Unsigned:        c.Unsigned,
			Length:          c.Length,
			Precision:       c.Precision,
			Scale:           c.Scale,
			Comment:         c.Comment,
			OrdinalPosition: i + 1,
		})
	}

	fks := make([]driver.ForeignKeyDef, 0)
	for _, r := range allRelations {
		if !strings.EqualFold(strings.TrimSpace(r.SourceTable), strings.TrimSpace(tbl.Name)) {
			continue
		}
		if len(r.SourceColumns) == 0 || strings.TrimSpace(r.TargetTable) == "" || len(r.TargetColumns) == 0 {
			continue
		}
		fks = append(fks, driver.ForeignKeyDef{
			Name:        r.Name,
			Columns:     append([]string(nil), r.SourceColumns...),
			RefDatabase: dbName,
			RefSchema:   effSchema,
			RefTable:    r.TargetTable,
			RefColumns:  append([]string(nil), r.TargetColumns...),
			OnUpdate:    r.OnUpdate,
			OnDelete:    r.OnDelete,
		})
	}

	indexes := make([]driver.IndexDef, 0, len(tbl.Indexes))
	for _, idx := range tbl.Indexes {
		if idx.Primary {
			continue
		}
		indexes = append(indexes, idx)
	}

	return driver.TableInspect{
		Database:      dbName,
		Schema:        effSchema,
		Name:          tbl.Name,
		Kind:          "table",
		StorageEngine: tbl.Engine,
		Charset:       tbl.Charset,
		Collation:     tbl.Collation,
		Comment:       tbl.Comment,
		Columns:       cols,
		PrimaryKey:    pkCols,
		Indexes:       indexes,
		ForeignKeys:   fks,
		Checks:        append([]driver.CheckConstraintDef(nil), tbl.Checks...),
	}
}

// writeFileAtomic atomically writes content to an authorized absolute local output path.
func writeFileAtomic(destPath string, content []byte) (int64, error) {
	clean := filepath.Clean(strings.TrimSpace(destPath))
	if clean == "" || !filepath.IsAbs(clean) {
		return 0, rpc.Error("BAD_PARAMS", "输出文件路径必须为有效绝对路径")
	}
	dir := filepath.Dir(clean)
	leaf := filepath.Base(clean)
	if dir == "" || leaf == "" || leaf == "." || leaf == ".." {
		return 0, rpc.Error("BAD_PARAMS", "输出文件路径无效")
	}
	if info, err := os.Lstat(clean); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return 0, rpc.Error("BAD_PARAMS", "不允许写入符号链接或非普通文件目标")
		}
	}
	tmp, err := os.CreateTemp(dir, ".relaydock-model-*.tmp")
	if err != nil {
		return 0, rpc.Error("INTERNAL", "无法在目标目录创建临时输出文件："+err.Error())
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()

	n, writeErr := tmp.Write(content)
	closeErr := tmp.Close()
	if writeErr != nil {
		return 0, rpc.Error("INTERNAL", "写入输出文件失败："+writeErr.Error())
	}
	if closeErr != nil {
		return 0, rpc.Error("INTERNAL", "关闭临时输出文件失败："+closeErr.Error())
	}
	if err := os.Rename(tmpPath, clean); err != nil {
		return 0, rpc.Error("INTERNAL", "保存目标文件失败："+err.Error())
	}
	cleanup = false
	return int64(n), nil
}
