// Package modeler implements Phase 4 ER data modeling: CRUD with optimistic locking,
// database reverse engineering, static SQL DDL reverse parsing, Kahn-ordered cross-dialect
// forward DDL generation, bidirectional model<->DB sync planning, and data dictionary export
// (Markdown, zero-CDN offline HTML, and XLSX).
package modeler

import (
	"encoding/json"
	"fmt"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/state"
)

// ErColumn mirrors DbErColumn in packages/protocol/index.ts.
type ErColumn struct {
	ID            string  `json:"id,omitempty"`
	Name          string  `json:"name"`
	LogicalName   string  `json:"logicalName,omitempty"`
	Type          string  `json:"type"`
	CanonicalType string  `json:"canonicalType,omitempty"`
	Nullable      bool    `json:"nullable"`
	PrimaryKey    bool    `json:"primaryKey,omitempty"`
	AutoIncrement bool    `json:"autoIncrement,omitempty"`
	Unique        bool    `json:"unique,omitempty"`
	Unsigned      bool    `json:"unsigned,omitempty"`
	Length        *int    `json:"length,omitempty"`
	Precision     *int    `json:"precision,omitempty"`
	Scale         *int    `json:"scale,omitempty"`
	DefaultValue  *string `json:"defaultValue,omitempty"`
	DefaultIsExpr bool    `json:"defaultIsExpr,omitempty"`
	Comment       string  `json:"comment,omitempty"`
}

// ErTable mirrors DbErTable in packages/protocol/index.ts.
type ErTable struct {
	ID          string                      `json:"id"`
	Name        string                      `json:"name"`
	LogicalName string                      `json:"logicalName,omitempty"`
	Schema      string                      `json:"schema,omitempty"`
	Engine      string                      `json:"engine,omitempty"`
	Charset     string                      `json:"charset,omitempty"`
	Collation   string                      `json:"collation,omitempty"`
	Comment     string                      `json:"comment,omitempty"`
	Columns     []ErColumn                  `json:"columns"`
	Indexes     []driver.IndexDef           `json:"indexes,omitempty"`
	Checks      []driver.CheckConstraintDef `json:"checks,omitempty"`
	Color       string                      `json:"color,omitempty"`
	Group       string                      `json:"group,omitempty"`
	Shape       string                      `json:"shape,omitempty"`
}

// ErRelation mirrors DbErRelation in packages/protocol/index.ts.
type ErRelation struct {
	ID            string   `json:"id"`
	Name          string   `json:"name,omitempty"`
	SourceTable   string   `json:"sourceTable"`
	SourceColumns []string `json:"sourceColumns"`
	TargetTable   string   `json:"targetTable"`
	TargetColumns []string `json:"targetColumns"`
	Cardinality   string   `json:"cardinality"` // "1:1" | "1:N" | "N:1" | "N:M"
	Identifying   bool     `json:"identifying,omitempty"`
	OnUpdate      string   `json:"onUpdate,omitempty"`
	OnDelete      string   `json:"onDelete,omitempty"`
	Comment       string   `json:"comment,omitempty"`
}

// ErSchema mirrors DbErSchema in packages/protocol/index.ts.
type ErSchema struct {
	Database  string       `json:"database,omitempty"`
	Schema    string       `json:"schema,omitempty"`
	Tables    []ErTable    `json:"tables"`
	Relations []ErRelation `json:"relations"`
}

// ErNodeLayout mirrors DbErNodeLayout in packages/protocol/index.ts.
type ErNodeLayout struct {
	TableID   string  `json:"tableId"`
	X         float64 `json:"x"`
	Y         float64 `json:"y"`
	Width     float64 `json:"width,omitempty"`
	Height    float64 `json:"height,omitempty"`
	Collapsed bool    `json:"collapsed,omitempty"`
	Color     string  `json:"color,omitempty"`
	Layer     string  `json:"layer,omitempty"`
}

// ErNote mirrors DbErNote in packages/protocol/index.ts.
type ErNote struct {
	ID          string  `json:"id"`
	Text        string  `json:"text"`
	X           float64 `json:"x"`
	Y           float64 `json:"y"`
	Width       float64 `json:"width,omitempty"`
	Height      float64 `json:"height,omitempty"`
	Color       string  `json:"color,omitempty"`
	BorderColor string  `json:"borderColor,omitempty"`
	Collapsed   bool    `json:"collapsed,omitempty"`
	Kind        string  `json:"kind,omitempty"`
}

// ErViewport mirrors DbErDiagram.viewport.
type ErViewport struct {
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
	Zoom float64 `json:"zoom"`
}

// ErDiagram mirrors DbErDiagram in packages/protocol/index.ts.
type ErDiagram struct {
	Notation        string         `json:"notation"`
	Nodes           []ErNodeLayout `json:"nodes"`
	Notes           []ErNote       `json:"notes,omitempty"`
	Viewport        *ErViewport    `json:"viewport,omitempty"`
	ShowTypes       *bool          `json:"showTypes,omitempty"`
	ShowComments    *bool          `json:"showComments,omitempty"`
	ShowCardinality *bool          `json:"showCardinality,omitempty"`
}

// ModelSummary mirrors DbModelSummary in packages/protocol/index.ts.
type ModelSummary struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ModelType     string `json:"modelType"`
	TargetEngine  string `json:"targetEngine,omitempty"`
	TargetVersion string `json:"targetVersion,omitempty"`
	Description   string `json:"description,omitempty"`
	TableCount    int    `json:"tableCount"`
	RelationCount int    `json:"relationCount"`
	VersionRev    int    `json:"versionRev"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

// Model mirrors DbModel in packages/protocol/index.ts.
type Model struct {
	ID            string    `json:"id"`
	Name          string    `json:"name"`
	ModelType     string    `json:"modelType"`
	TargetEngine  string    `json:"targetEngine,omitempty"`
	TargetVersion string    `json:"targetVersion,omitempty"`
	Description   string    `json:"description,omitempty"`
	Schema        ErSchema  `json:"schema"`
	Diagram       ErDiagram `json:"diagram"`
	VersionRev    int       `json:"versionRev"`
	CreatedAt     string    `json:"createdAt"`
	UpdatedAt     string    `json:"updatedAt"`
}

// ModelDraft mirrors DbModelDraft in packages/protocol/index.ts.
type ModelDraft struct {
	ID                 string     `json:"id,omitempty"`
	Name               string     `json:"name"`
	ModelType          string     `json:"modelType"`
	TargetEngine       string     `json:"targetEngine,omitempty"`
	TargetVersion      string     `json:"targetVersion,omitempty"`
	Description        string     `json:"description,omitempty"`
	Schema             ErSchema   `json:"schema"`
	Diagram            *ErDiagram `json:"diagram,omitempty"`
	ExpectedVersionRev *int       `json:"expectedVersionRev,omitempty"`
}

// SaveParams mirrors DbModelSaveParams.
type SaveParams struct {
	Model              ModelDraft `json:"model"`
	ExpectedVersionRev *int       `json:"expectedVersionRev,omitempty"`
}

// ReverseEngineerParams mirrors DbModelReverseEngineerParams.
type ReverseEngineerParams struct {
	ConnectionID string   `json:"connectionId"`
	Database     string   `json:"database,omitempty"`
	Schema       string   `json:"schema,omitempty"`
	Tables       []string `json:"tables,omitempty"`
	Name         string   `json:"name,omitempty"`
	ModelType    string   `json:"modelType,omitempty"`
}

// ReverseFromSQLParams mirrors DbModelReverseFromSqlParams.
type ReverseFromSQLParams struct {
	Name         string `json:"name"`
	TargetEngine string `json:"targetEngine"`
	SQLText      string `json:"sqlText,omitempty"`
	FileToken    string `json:"fileToken,omitempty"`
	ModelType    string `json:"modelType,omitempty"`
}

// ReverseResult mirrors DbModelReverseResult.
type ReverseResult struct {
	Model         Model    `json:"model"`
	TableCount    int      `json:"tableCount"`
	RelationCount int      `json:"relationCount"`
	Warnings      []string `json:"warnings"`
}

// ForwardDDLParams mirrors DbModelForwardDdlParams.
type ForwardDDLParams struct {
	ModelID            string    `json:"modelId,omitempty"`
	Schema             *ErSchema `json:"schema,omitempty"`
	TargetEngine       string    `json:"targetEngine,omitempty"`
	IncludeDrop        bool      `json:"includeDrop,omitempty"`
	IncludeIndexes     *bool     `json:"includeIndexes,omitempty"`
	IncludeForeignKeys *bool     `json:"includeForeignKeys,omitempty"`
	OutputToken        string    `json:"outputToken,omitempty"`
}

// ForwardDDLResult mirrors DbModelForwardDdlResult.
type ForwardDDLResult struct {
	Statements   []string `json:"statements"`
	SQL          string   `json:"sql"`
	Warnings     []string `json:"warnings"`
	BytesWritten *int64   `json:"bytesWritten,omitempty"`
}

// SyncPlanParams mirrors DbModelSyncPlanParams.
type SyncPlanParams struct {
	ModelID      string                        `json:"modelId"`
	ConnectionID string                        `json:"connectionId"`
	Database     string                        `json:"database,omitempty"`
	Schema       string                        `json:"schema,omitempty"`
	Direction    string                        `json:"direction"` // "model_to_db" | "db_to_model"
	Options      *syncengine.SchemaDiffOptions `json:"options,omitempty"`
}

// SyncPlanResult mirrors DbModelSyncPlanResult.
type SyncPlanResult struct {
	PlanID        string                      `json:"planId"`
	Direction     string                      `json:"direction"`
	Items         []syncengine.SchemaDiffItem `json:"items"`
	TopoOrder     []string                    `json:"topoOrder"`
	Warnings      []string                    `json:"warnings"`
	UpdatedSchema *ErSchema                   `json:"updatedSchema,omitempty"`
}

// ExportDictionaryParams mirrors DbModelExportDictionaryParams.
type ExportDictionaryParams struct {
	ModelID     string    `json:"modelId,omitempty"`
	Schema      *ErSchema `json:"schema,omitempty"`
	Title       string    `json:"title,omitempty"`
	Format      string    `json:"format"` // "markdown" | "html" | "xlsx"
	OutputToken string    `json:"outputToken"`
}

// ExportDictionaryResult mirrors DbModelExportDictionaryResult.
type ExportDictionaryResult struct {
	BytesWritten int64 `json:"bytesWritten"`
	TableCount   int   `json:"tableCount"`
}

// ValidationIssue mirrors DbModelValidationIssue in packages/protocol/index.ts.
type ValidationIssue struct {
	ID         string `json:"id"`
	Severity   string `json:"severity"` // "error" | "warning" | "info"
	Code       string `json:"code"`
	TableName  string `json:"tableName,omitempty"`
	ColumnName string `json:"columnName,omitempty"`
	RelationID string `json:"relationId,omitempty"`
	Message    string `json:"message"`
	Suggestion string `json:"suggestion,omitempty"`
}

// ValidateParams mirrors DbModelValidateParams.
type ValidateParams struct {
	ModelID      string      `json:"modelId,omitempty"`
	Model        *ModelDraft `json:"model,omitempty"`
	TargetEngine string      `json:"targetEngine,omitempty"`
}

// ValidateResult mirrors DbModelValidateResult.
type ValidateResult struct {
	Valid        bool              `json:"valid"`
	ErrorCount   int               `json:"errorCount"`
	WarningCount int               `json:"warningCount"`
	InfoCount    int               `json:"infoCount"`
	Issues       []ValidationIssue `json:"issues"`
}

// ConvertParams mirrors DbModelConvertParams.
type ConvertParams struct {
	ModelID         string      `json:"modelId,omitempty"`
	Model           *ModelDraft `json:"model,omitempty"`
	TargetModelType string      `json:"targetModelType"` // "conceptual" | "logical" | "physical"
	TargetEngine    string      `json:"targetEngine,omitempty"`
	SplitManyToMany *bool       `json:"splitManyToMany,omitempty"`
	SaveAsNew       bool        `json:"saveAsNew,omitempty"`
	NewName         string      `json:"newName,omitempty"`
}

// ConvertResult mirrors DbModelConvertResult.
type ConvertResult struct {
	Model                 ModelDraft `json:"model"`
	SavedModel            *Model     `json:"savedModel,omitempty"`
	CreatedJunctionTables []string   `json:"createdJunctionTables"`
	TypeMappings          int        `json:"typeMappings"`
	Warnings              []string   `json:"warnings"`
}

func normalizeTableShape(shape string) string {
	switch strings.ToLower(strings.TrimSpace(shape)) {
	case "table", "entity", "rounded", "diamond", "stadium":
		return strings.ToLower(strings.TrimSpace(shape))
	default:
		return ""
	}
}

func normalizeNoteKind(kind string) string {
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "note", "group", "label", "layer":
		return strings.ToLower(strings.TrimSpace(kind))
	default:
		return ""
	}
}

func normalizeSchema(s ErSchema) ErSchema {
	if s.Tables == nil {
		s.Tables = []ErTable{}
	}
	seenIDs := make(map[string]int, len(s.Tables))
	for i := range s.Tables {
		t := &s.Tables[i]
		t.Name = strings.TrimSpace(t.Name)
		if t.Shape != "" {
			t.Shape = normalizeTableShape(t.Shape)
		}
		if strings.TrimSpace(t.ID) == "" {
			base := "tbl-" + sanitizeIdent(t.Name)
			if cnt := seenIDs[base]; cnt > 0 {
				t.ID = fmt.Sprintf("%s-%d", base, cnt+1)
			} else {
				t.ID = base
			}
			seenIDs[base]++
		}
		if t.Columns == nil {
			t.Columns = []ErColumn{}
		}
		for j := range t.Columns {
			c := &t.Columns[j]
			if strings.TrimSpace(c.CanonicalType) == "" && strings.TrimSpace(c.Type) != "" {
				c.CanonicalType = driver.MapCanonicalTypeCommon(c.Type)
			}
		}
	}
	if s.Relations == nil {
		s.Relations = []ErRelation{}
	}
	for i := range s.Relations {
		r := &s.Relations[i]
		if strings.TrimSpace(r.ID) == "" {
			r.ID = fmt.Sprintf("rel-%s-%s-%d", sanitizeIdent(r.SourceTable), sanitizeIdent(r.TargetTable), i+1)
		}
		if r.SourceColumns == nil {
			r.SourceColumns = []string{}
		}
		if r.TargetColumns == nil {
			r.TargetColumns = []string{}
		}
		switch r.Cardinality {
		case "1:1", "1:N", "N:1", "N:M":
		default:
			r.Cardinality = "N:1"
		}
	}
	return s
}

func normalizeDiagram(d *ErDiagram, schema ErSchema) ErDiagram {
	out := ErDiagram{
		Notation: "crows_foot",
		Nodes:    []ErNodeLayout{},
	}
	if d != nil {
		out = *d
		switch out.Notation {
		case "crows_foot", "idef1x", "uml":
		default:
			out.Notation = "crows_foot"
		}
		if out.Nodes == nil {
			out.Nodes = []ErNodeLayout{}
		}
		if len(out.Notes) > 0 {
			notesCopy := make([]ErNote, len(out.Notes))
			copy(notesCopy, out.Notes)
			for i := range notesCopy {
				if notesCopy[i].Kind != "" {
					notesCopy[i].Kind = normalizeNoteKind(notesCopy[i].Kind)
				}
			}
			out.Notes = notesCopy
		}
	}
	// Ensure every table in schema has a node coordinate in diagram.
	existing := make(map[string]bool, len(out.Nodes))
	for _, n := range out.Nodes {
		existing[n.TableID] = true
	}
	if len(existing) < len(schema.Tables) {
		auto := buildGridDiagram(schema)
		for _, n := range auto.Nodes {
			if !existing[n.TableID] {
				out.Nodes = append(out.Nodes, n)
				existing[n.TableID] = true
			}
		}
	}
	return out
}

func buildGridDiagram(schema ErSchema) ErDiagram {
	const (
		startX     = 40.0
		startY     = 60.0
		colGap     = 320.0
		rowGap     = 280.0
		colsPerRow = 4
		nodeWidth  = 260.0
	)
	nodes := make([]ErNodeLayout, 0, len(schema.Tables))
	for i, tbl := range schema.Tables {
		col := i % colsPerRow
		row := i / colsPerRow
		height := float64(56 + len(tbl.Columns)*26)
		if height < 120 {
			height = 120
		}
		if height > 440 {
			height = 440
		}
		nodes = append(nodes, ErNodeLayout{
			TableID: tbl.ID,
			X:       startX + float64(col)*colGap,
			Y:       startY + float64(row)*rowGap,
			Width:   nodeWidth,
			Height:  height,
		})
	}
	showTrue := true
	return ErDiagram{
		Notation:        "crows_foot",
		Nodes:           nodes,
		ShowTypes:       &showTrue,
		ShowComments:    &showTrue,
		ShowCardinality: &showTrue,
	}
}

func modelFromState(sm state.DbModel) (Model, error) {
	var schema ErSchema
	if strings.TrimSpace(sm.SchemaJSON) != "" && sm.SchemaJSON != "{}" {
		if err := json.Unmarshal([]byte(sm.SchemaJSON), &schema); err != nil {
			return Model{}, err
		}
	}
	schema = normalizeSchema(schema)

	var diag ErDiagram
	hasDiag := false
	if strings.TrimSpace(sm.DiagramJSON) != "" && sm.DiagramJSON != "{}" {
		if err := json.Unmarshal([]byte(sm.DiagramJSON), &diag); err == nil {
			hasDiag = true
		}
	}
	var diagPtr *ErDiagram
	if hasDiag {
		diagPtr = &diag
	}

	return Model{
		ID:            sm.ID,
		Name:          sm.Name,
		ModelType:     sm.ModelType,
		TargetEngine:  sm.TargetEngine,
		TargetVersion: sm.TargetVersion,
		Description:   sm.Description,
		Schema:        schema,
		Diagram:       normalizeDiagram(diagPtr, schema),
		VersionRev:    sm.VersionRev,
		CreatedAt:     sm.CreatedAt,
		UpdatedAt:     sm.UpdatedAt,
	}, nil
}

func modelSummaryFromState(sm state.DbModel) ModelSummary {
	var counts struct {
		Tables    []json.RawMessage `json:"tables"`
		Relations []json.RawMessage `json:"relations"`
	}
	if strings.TrimSpace(sm.SchemaJSON) != "" {
		_ = json.Unmarshal([]byte(sm.SchemaJSON), &counts)
	}
	return ModelSummary{
		ID:            sm.ID,
		Name:          sm.Name,
		ModelType:     sm.ModelType,
		TargetEngine:  sm.TargetEngine,
		TargetVersion: sm.TargetVersion,
		Description:   sm.Description,
		TableCount:    len(counts.Tables),
		RelationCount: len(counts.Relations),
		VersionRev:    sm.VersionRev,
		CreatedAt:     sm.CreatedAt,
		UpdatedAt:     sm.UpdatedAt,
	}
}

func sanitizeIdent(s string) string {
	var b strings.Builder
	for _, r := range strings.ToLower(strings.TrimSpace(s)) {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' || r == '-' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	res := strings.Trim(b.String(), "_")
	if res == "" {
		return "item"
	}
	return res
}

func isSupportedSQLEngine(engine string) bool {
	switch strings.ToLower(strings.TrimSpace(engine)) {
	case "mysql", "mariadb", "postgresql", "sqlite", "mssql", "oracle",
		"tidb", "oceanbase_mysql", "oceanbase_oracle", "kingbase", "opengauss", "clickhouse", "dm":
		return true
	default:
		return false
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
