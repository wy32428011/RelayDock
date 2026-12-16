// Package bi implements Phase 4 BI workspaces, datasources, dashboards,
// strictly read-only SQL/table/local-file querying with filters & aggregations,
// and zero-CDN offline HTML report export.
package bi

import (
	"encoding/json"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/state"
)

// Filter mirrors DbBiFilter in packages/protocol/index.ts.
type Filter struct {
	ID       string `json:"id,omitempty"`
	Field    string `json:"field"`
	Operator string `json:"operator"`
	Value    any    `json:"value,omitempty"`
	Values   []any  `json:"values,omitempty"`
	Label    string `json:"label,omitempty"`
}

// Aggregation mirrors DbBiAggregation in packages/protocol/index.ts.
type Aggregation struct {
	Field string `json:"field"`
	Op    string `json:"op"`
	Alias string `json:"alias,omitempty"`
}

// Field mirrors DbBiField in packages/protocol/index.ts.
type Field struct {
	Name       string `json:"name"`
	Label      string `json:"label,omitempty"`
	DataType   string `json:"dataType"`
	Role       string `json:"role,omitempty"`
	Expression string `json:"expression,omitempty"`
}

// QuerySpec mirrors DbBiQuerySpec in packages/protocol/index.ts.
type QuerySpec struct {
	Database     string        `json:"database,omitempty"`
	Schema       string        `json:"schema,omitempty"`
	SQL          string        `json:"sql,omitempty"`
	Table        string        `json:"table,omitempty"`
	FileFormat   string        `json:"fileFormat,omitempty"`
	Sheet        string        `json:"sheet,omitempty"`
	Delimiter    string        `json:"delimiter,omitempty"`
	HasHeader    *bool         `json:"hasHeader,omitempty"`
	Filters      []Filter      `json:"filters,omitempty"`
	Aggregations []Aggregation `json:"aggregations,omitempty"`
	GroupBy      []string      `json:"groupBy,omitempty"`
	Limit        int           `json:"limit,omitempty"`
}

// Workspace mirrors DbBiWorkspace in packages/protocol/index.ts.
type Workspace struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Description     string `json:"description,omitempty"`
	DatasourceCount int    `json:"datasourceCount"`
	DashboardCount  int    `json:"dashboardCount"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
}

// WorkspaceDraft mirrors DbBiWorkspaceDraft.
type WorkspaceDraft struct {
	ID          string `json:"id,omitempty"`
	Name        string `json:"name"`
	Description string `json:"description,omitempty"`
}

// Datasource mirrors DbBiDatasource in packages/protocol/index.ts.
type Datasource struct {
	ID           string    `json:"id"`
	WorkspaceID  string    `json:"workspaceId"`
	Name         string    `json:"name"`
	SourceType   string    `json:"sourceType"`
	ConnectionID string    `json:"connectionId,omitempty"`
	QuerySpec    QuerySpec `json:"querySpec"`
	Fields       []Field   `json:"fields"`
	CreatedAt    string    `json:"createdAt"`
	UpdatedAt    string    `json:"updatedAt"`
}

// DatasourceDraft mirrors DbBiDatasourceDraft.
type DatasourceDraft struct {
	ID           string     `json:"id,omitempty"`
	WorkspaceID  string     `json:"workspaceId"`
	Name         string     `json:"name"`
	SourceType   string     `json:"sourceType"`
	ConnectionID string     `json:"connectionId,omitempty"`
	QuerySpec    *QuerySpec `json:"querySpec,omitempty"`
	Fields       []Field    `json:"fields,omitempty"`
}

// DatasourceQueryParams mirrors DbBiDatasourceQueryParams.
type DatasourceQueryParams struct {
	DatasourceID     string        `json:"datasourceId,omitempty"`
	ConnectionID     string        `json:"connectionId,omitempty"`
	Database         string        `json:"database,omitempty"`
	Schema           string        `json:"schema,omitempty"`
	SourceType       string        `json:"sourceType"`
	SQL              string        `json:"sql,omitempty"`
	Table            string        `json:"table,omitempty"`
	FileToken        string        `json:"fileToken,omitempty"`
	Filters          []Filter      `json:"filters,omitempty"`
	Aggregations     []Aggregation `json:"aggregations,omitempty"`
	GroupBy          []string      `json:"groupBy,omitempty"`
	CalculatedFields []Field       `json:"calculatedFields,omitempty"`
	PushdownGroupBy  *bool         `json:"pushdownGroupBy,omitempty"`
	Limit            int           `json:"limit,omitempty"`
	TimeoutMs        int           `json:"timeoutMs,omitempty"`
}

// DatasourceQueryResult mirrors DbBiDatasourceQueryResult.
type DatasourceQueryResult struct {
	Columns          []driver.QueryColumn `json:"columns"`
	Rows             [][]any              `json:"rows"`
	Truncated        bool                 `json:"truncated"`
	ElapsedMs        int64                `json:"elapsedMs"`
	PushedDown       bool                 `json:"pushedDown"`
	TotalRowsScanned *int64               `json:"totalRowsScanned,omitempty"`
}

// ChartSort mirrors DbBiChartConfig.sortBy.
type ChartSort struct {
	Field     string `json:"field"`
	Direction string `json:"direction"`
}

// ChartConfig mirrors DbBiChartConfig in packages/protocol/index.ts.
type ChartConfig struct {
	ID                 string         `json:"id"`
	Title              string         `json:"title"`
	Subtitle           string         `json:"subtitle,omitempty"`
	ChartType          string         `json:"chartType"`
	DatasourceID       string         `json:"datasourceId"`
	XField             string         `json:"xField,omitempty"`
	YFields            []string       `json:"yFields,omitempty"`
	Y2Fields           []string       `json:"y2Fields,omitempty"`
	SizeField          string         `json:"sizeField,omitempty"`
	SeriesField        string         `json:"seriesField,omitempty"`
	ValueField         string         `json:"valueField,omitempty"`
	CategoryField      string         `json:"categoryField,omitempty"`
	PivotRows          []string       `json:"pivotRows,omitempty"`
	PivotCols          []string       `json:"pivotCols,omitempty"`
	PivotShowSubtotals *bool          `json:"pivotShowSubtotals,omitempty"`
	PivotColorScale    *bool          `json:"pivotColorScale,omitempty"`
	GaugeMin           *float64       `json:"gaugeMin,omitempty"`
	GaugeMax           *float64       `json:"gaugeMax,omitempty"`
	Aggregations       []Aggregation  `json:"aggregations,omitempty"`
	Filters            []Filter       `json:"filters,omitempty"`
	GroupBy            []string       `json:"groupBy,omitempty"`
	SortBy             *ChartSort     `json:"sortBy,omitempty"`
	Limit              int            `json:"limit,omitempty"`
	ColorPalette       []string       `json:"colorPalette,omitempty"`
	ShowLegend         *bool          `json:"showLegend,omitempty"`
	ShowLabels         *bool          `json:"showLabels,omitempty"`
	Unit               string         `json:"unit,omitempty"`
	KpiCompareField    string         `json:"kpiCompareField,omitempty"`
	Options            map[string]any `json:"options,omitempty"`
}

// LayoutItem mirrors DbBiLayoutItem in packages/protocol/index.ts.
type LayoutItem struct {
	ChartID string `json:"chartId"`
	X       int    `json:"x"`
	Y       int    `json:"y"`
	W       int    `json:"w"`
	H       int    `json:"h"`
	MinW    int    `json:"minW,omitempty"`
	MinH    int    `json:"minH,omitempty"`
}

// DashboardLayout mirrors DbBiDashboardLayout in packages/protocol/index.ts.
type DashboardLayout struct {
	Columns   int          `json:"columns,omitempty"`
	RowHeight int          `json:"rowHeight,omitempty"`
	Items     []LayoutItem `json:"items"`
}

// DashboardPage mirrors DbBiDashboardPage in packages/protocol/index.ts.
type DashboardPage struct {
	ID      string          `json:"id"`
	Title   string          `json:"title"`
	Layout  DashboardLayout `json:"layout"`
	Charts  []ChartConfig   `json:"charts"`
	Filters []Filter        `json:"filters,omitempty"`
}

// storedDashboardLayout extends DashboardLayout solely inside SQLite layout_json so multi-page
// workbooks persist losslessly without changing state.db v2 schema.
type storedDashboardLayout struct {
	Columns   int             `json:"columns,omitempty"`
	RowHeight int             `json:"rowHeight,omitempty"`
	Items     []LayoutItem    `json:"items"`
	Pages     []DashboardPage `json:"pages,omitempty"`
}

// Dashboard mirrors DbBiDashboard in packages/protocol/index.ts.
type Dashboard struct {
	ID          string          `json:"id"`
	WorkspaceID string          `json:"workspaceId"`
	Name        string          `json:"name"`
	Layout      DashboardLayout `json:"layout"`
	Charts      []ChartConfig   `json:"charts"`
	Filters     []Filter        `json:"filters"`
	Pages       []DashboardPage `json:"pages,omitempty"`
	CreatedAt   string          `json:"createdAt"`
	UpdatedAt   string          `json:"updatedAt"`
}

// DashboardDraft mirrors DbBiDashboardDraft.
type DashboardDraft struct {
	ID          string           `json:"id,omitempty"`
	WorkspaceID string           `json:"workspaceId"`
	Name        string           `json:"name"`
	Layout      *DashboardLayout `json:"layout,omitempty"`
	Charts      []ChartConfig    `json:"charts,omitempty"`
	Filters     []Filter         `json:"filters,omitempty"`
	Pages       []DashboardPage  `json:"pages,omitempty"`
}

// ReportSection mirrors DbBiReportSection in packages/protocol/index.ts.
type ReportSection struct {
	Title        string   `json:"title"`
	Subtitle     string   `json:"subtitle,omitempty"`
	Description  string   `json:"description,omitempty"`
	ChartType    string   `json:"chartType,omitempty"`
	ImageDataURL string   `json:"imageDataUrl,omitempty"`
	SvgMarkup    string   `json:"svgMarkup,omitempty"`
	KpiValue     string   `json:"kpiValue,omitempty"`
	KpiDelta     string   `json:"kpiDelta,omitempty"`
	Columns      []string `json:"columns,omitempty"`
	Rows         [][]any  `json:"rows,omitempty"`
}

// ExportReportParams mirrors DbBiExportReportParams.
type ExportReportParams struct {
	DashboardID string          `json:"dashboardId,omitempty"`
	Title       string          `json:"title"`
	Format      string          `json:"format"`
	Sections    []ReportSection `json:"sections"`
	OutputToken string          `json:"outputToken"`
}

func datasourceFromState(s state.DbBiDatasource) Datasource {
	var spec QuerySpec
	if strings.TrimSpace(s.QuerySpecJSON) != "" && s.QuerySpecJSON != "{}" {
		_ = json.Unmarshal([]byte(s.QuerySpecJSON), &spec)
	}
	fields := []Field{}
	if strings.TrimSpace(s.FieldsJSON) != "" && s.FieldsJSON != "[]" {
		_ = json.Unmarshal([]byte(s.FieldsJSON), &fields)
	}
	if fields == nil {
		fields = []Field{}
	}
	return Datasource{
		ID:           s.ID,
		WorkspaceID:  s.WorkspaceID,
		Name:         s.Name,
		SourceType:   s.SourceType,
		ConnectionID: s.ConnectionID,
		QuerySpec:    spec,
		Fields:       fields,
		CreatedAt:    s.CreatedAt,
		UpdatedAt:    s.UpdatedAt,
	}
}

func normalizeDashboardPages(pages []DashboardPage) []DashboardPage {
	if len(pages) == 0 {
		return nil
	}
	out := make([]DashboardPage, len(pages))
	for i, p := range pages {
		cp := p
		if cp.Layout.Items == nil {
			cp.Layout.Items = []LayoutItem{}
		}
		if cp.Charts == nil {
			cp.Charts = []ChartConfig{}
		}
		out[i] = cp
	}
	return out
}

func dashboardFromState(s state.DbBiDashboard) Dashboard {
	var stored storedDashboardLayout
	if strings.TrimSpace(s.LayoutJSON) != "" && s.LayoutJSON != "{}" {
		_ = json.Unmarshal([]byte(s.LayoutJSON), &stored)
	}
	layout := DashboardLayout{
		Columns:   stored.Columns,
		RowHeight: stored.RowHeight,
		Items:     stored.Items,
	}
	if layout.Items == nil {
		layout.Items = []LayoutItem{}
	}
	charts := []ChartConfig{}
	if strings.TrimSpace(s.ChartsJSON) != "" && s.ChartsJSON != "[]" {
		_ = json.Unmarshal([]byte(s.ChartsJSON), &charts)
	}
	if charts == nil {
		charts = []ChartConfig{}
	}
	filters := []Filter{}
	if strings.TrimSpace(s.FiltersJSON) != "" && s.FiltersJSON != "[]" {
		_ = json.Unmarshal([]byte(s.FiltersJSON), &filters)
	}
	if filters == nil {
		filters = []Filter{}
	}
	pages := normalizeDashboardPages(stored.Pages)
	return Dashboard{
		ID:          s.ID,
		WorkspaceID: s.WorkspaceID,
		Name:        s.Name,
		Layout:      layout,
		Charts:      charts,
		Filters:     filters,
		Pages:       pages,
		CreatedAt:   s.CreatedAt,
		UpdatedAt:   s.UpdatedAt,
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
