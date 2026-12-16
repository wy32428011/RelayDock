package bi

import (
	"context"
	"encoding/json"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// Service implements all 12 Phase 4 db.bi.* RPC methods.
type Service struct {
	store   *state.Store
	resolve syncengine.ConnResolver
}

// New creates a BI Service backed by state.Store and connection resolver.
func New(store *state.Store, resolve syncengine.ConnResolver) *Service {
	return &Service{
		store:   store,
		resolve: resolve,
	}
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

// --- Workspaces ---

// ListWorkspaces lists all BI workspaces enriched with datasourceCount and dashboardCount.
func (s *Service) ListWorkspaces(ctx context.Context) ([]Workspace, error) {
	rows, err := s.store.ListDbBiWorkspaces(ctx)
	if err != nil {
		return nil, err
	}
	dsList, _ := s.store.ListDbBiDatasources(ctx, "")
	dbList, _ := s.store.ListDbBiDashboards(ctx, "")

	dsCount := make(map[string]int, len(rows))
	for _, ds := range dsList {
		dsCount[ds.WorkspaceID]++
	}
	dbCount := make(map[string]int, len(rows))
	for _, d := range dbList {
		dbCount[d.WorkspaceID]++
	}

	out := make([]Workspace, 0, len(rows))
	for _, w := range rows {
		out = append(out, Workspace{
			ID:              w.ID,
			Name:            w.Name,
			Description:     w.Description,
			DatasourceCount: dsCount[w.ID],
			DashboardCount:  dbCount[w.ID],
			CreatedAt:       w.CreatedAt,
			UpdatedAt:       w.UpdatedAt,
		})
	}
	return out, nil
}

// SaveWorkspace creates or updates a BI workspace.
func (s *Service) SaveWorkspace(ctx context.Context, draft WorkspaceDraft) (Workspace, error) {
	saved, err := s.store.SaveDbBiWorkspace(ctx, state.DbBiWorkspace{
		ID:          draft.ID,
		Name:        draft.Name,
		Description: draft.Description,
	})
	if err != nil {
		return Workspace{}, err
	}
	dsList, _ := s.store.ListDbBiDatasources(ctx, saved.ID)
	dbList, _ := s.store.ListDbBiDashboards(ctx, saved.ID)
	return Workspace{
		ID:              saved.ID,
		Name:            saved.Name,
		Description:     saved.Description,
		DatasourceCount: len(dsList),
		DashboardCount:  len(dbList),
		CreatedAt:       saved.CreatedAt,
		UpdatedAt:       saved.UpdatedAt,
	}, nil
}

// DeleteWorkspace removes a BI workspace (cascading datasources & dashboards).
func (s *Service) DeleteWorkspace(ctx context.Context, id string) (bool, error) {
	return s.store.DeleteDbBiWorkspace(ctx, id)
}

// --- Datasources ---

// ListDatasources lists BI datasources optionally filtered by workspaceId.
func (s *Service) ListDatasources(ctx context.Context, workspaceID string) ([]Datasource, error) {
	rows, err := s.store.ListDbBiDatasources(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]Datasource, 0, len(rows))
	for _, r := range rows {
		out = append(out, datasourceFromState(r))
	}
	return out, nil
}

// SaveDatasource creates or updates a BI datasource.
func (s *Service) SaveDatasource(ctx context.Context, draft DatasourceDraft) (Datasource, error) {
	spec := QuerySpec{}
	if draft.QuerySpec != nil {
		spec = *draft.QuerySpec
	}
	fields := draft.Fields
	if fields == nil {
		fields = []Field{}
	}
	specBytes, err := json.Marshal(spec)
	if err != nil {
		return Datasource{}, rpc.Error("BAD_PARAMS", "无法序列化 BI 数据源 querySpec")
	}
	fieldsBytes, err := json.Marshal(fields)
	if err != nil {
		return Datasource{}, rpc.Error("BAD_PARAMS", "无法序列化 BI 数据源 fields")
	}

	saved, err := s.store.SaveDbBiDatasource(ctx, state.DbBiDatasource{
		ID:            draft.ID,
		WorkspaceID:   draft.WorkspaceID,
		Name:          draft.Name,
		SourceType:    draft.SourceType,
		ConnectionID:  draft.ConnectionID,
		QuerySpecJSON: string(specBytes),
		FieldsJSON:    string(fieldsBytes),
	})
	if err != nil {
		return Datasource{}, err
	}
	return datasourceFromState(saved), nil
}

// DeleteDatasource removes a BI datasource by ID.
func (s *Service) DeleteDatasource(ctx context.Context, id string) (bool, error) {
	return s.store.DeleteDbBiDatasource(ctx, id)
}

// --- Dashboards ---

// ListDashboards lists BI dashboards optionally filtered by workspaceId.
func (s *Service) ListDashboards(ctx context.Context, workspaceID string) ([]Dashboard, error) {
	rows, err := s.store.ListDbBiDashboards(ctx, workspaceID)
	if err != nil {
		return nil, err
	}
	out := make([]Dashboard, 0, len(rows))
	for _, r := range rows {
		out = append(out, dashboardFromState(r))
	}
	return out, nil
}

// GetDashboard fetches a single BI dashboard by ID.
func (s *Service) GetDashboard(ctx context.Context, id string) (Dashboard, error) {
	row, err := s.store.GetDbBiDashboard(ctx, id)
	if err != nil {
		return Dashboard{}, err
	}
	return dashboardFromState(row), nil
}

// SaveDashboard creates or updates a BI dashboard (ensuring layout is a valid DbBiDashboardLayout object
// and preserving multi-page workbooks losslessly).
func (s *Service) SaveDashboard(ctx context.Context, draft DashboardDraft) (Dashboard, error) {
	pages := normalizeDashboardPages(draft.Pages)

	layout := DashboardLayout{Items: []LayoutItem{}}
	if draft.Layout != nil {
		layout = *draft.Layout
		if layout.Items == nil {
			layout.Items = []LayoutItem{}
		}
	} else if len(pages) > 0 {
		layout = pages[0].Layout
		if layout.Items == nil {
			layout.Items = []LayoutItem{}
		}
	}

	charts := draft.Charts
	if charts == nil {
		if len(pages) > 0 {
			charts = pages[0].Charts
		} else {
			charts = []ChartConfig{}
		}
	}
	filters := draft.Filters
	if filters == nil {
		if len(pages) > 0 && pages[0].Filters != nil {
			filters = pages[0].Filters
		} else {
			filters = []Filter{}
		}
	}

	storedLayout := storedDashboardLayout{
		Columns:   layout.Columns,
		RowHeight: layout.RowHeight,
		Items:     layout.Items,
		Pages:     pages,
	}

	layoutBytes, err := json.Marshal(storedLayout)
	if err != nil {
		return Dashboard{}, rpc.Error("BAD_PARAMS", "无法序列化 BI 仪表板 layout")
	}
	chartsBytes, err := json.Marshal(charts)
	if err != nil {
		return Dashboard{}, rpc.Error("BAD_PARAMS", "无法序列化 BI 仪表板 charts")
	}
	filtersBytes, err := json.Marshal(filters)
	if err != nil {
		return Dashboard{}, rpc.Error("BAD_PARAMS", "无法序列化 BI 仪表板 filters")
	}

	saved, err := s.store.SaveDbBiDashboard(ctx, state.DbBiDashboard{
		ID:          draft.ID,
		WorkspaceID: draft.WorkspaceID,
		Name:        draft.Name,
		LayoutJSON:  string(layoutBytes),
		ChartsJSON:  string(chartsBytes),
		FiltersJSON: string(filtersBytes),
	})
	if err != nil {
		return Dashboard{}, err
	}
	return dashboardFromState(saved), nil
}

// DeleteDashboard removes a BI dashboard by ID.
func (s *Service) DeleteDashboard(ctx context.Context, id string) (bool, error) {
	return s.store.DeleteDbBiDashboard(ctx, id)
}
