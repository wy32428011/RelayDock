package dbms

import (
	"context"
	"encoding/json"

	"remoteinstaller.local/core/internal/dbms/automation"
	"remoteinstaller.local/core/internal/dbms/bi"
	"remoteinstaller.local/core/internal/dbms/modeler"
	"remoteinstaller.local/core/internal/rpc"
)

// --- db.model.* (9 methods) ---

func (s *Service) handleModel(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.model.list":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		models, err := s.modeler.List(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"models": models}, nil

	case "db.model.get":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		m, err := s.modeler.Get(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"model": m}, nil

	case "db.model.save":
		var p modeler.SaveParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		saved, err := s.modeler.Save(ctx, p)
		if err != nil {
			return nil, err
		}
		return map[string]any{"model": saved}, nil

	case "db.model.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.modeler.Delete(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	case "db.model.reverseEngineer":
		var p modeler.ReverseEngineerParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.modeler.ReverseEngineer(ctx, p)

	case "db.model.reverseFromSql":
		var p modeler.ReverseFromSQLParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.modeler.ReverseFromSQL(ctx, p)

	case "db.model.forwardDDL":
		var p modeler.ForwardDDLParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.modeler.ForwardDDL(ctx, p)

	case "db.model.syncPlan":
		var p modeler.SyncPlanParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.modeler.SyncPlan(ctx, p)

	case "db.model.exportDictionary":
		var p modeler.ExportDictionaryParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.modeler.ExportDictionary(ctx, p)

	case "db.model.validate":
		var p modeler.ValidateParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.modeler.Validate(ctx, p)

	case "db.model.convert":
		var p modeler.ConvertParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.modeler.Convert(ctx, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的 ER 数据建模操作")
	}
}

// --- db.bi.* (12 methods) ---

func (s *Service) handleBI(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.bi.workspace.list":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		items, err := s.bi.ListWorkspaces(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"workspaces": items}, nil

	case "db.bi.workspace.save":
		var p struct {
			Workspace bi.WorkspaceDraft `json:"workspace"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		saved, err := s.bi.SaveWorkspace(ctx, p.Workspace)
		if err != nil {
			return nil, err
		}
		return map[string]any{"workspace": saved}, nil

	case "db.bi.workspace.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.bi.DeleteWorkspace(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	case "db.bi.datasource.list":
		var p struct {
			WorkspaceID string `json:"workspaceId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		items, err := s.bi.ListDatasources(ctx, p.WorkspaceID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"datasources": items}, nil

	case "db.bi.datasource.save":
		var p struct {
			Datasource bi.DatasourceDraft `json:"datasource"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		saved, err := s.bi.SaveDatasource(ctx, p.Datasource)
		if err != nil {
			return nil, err
		}
		return map[string]any{"datasource": saved}, nil

	case "db.bi.datasource.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.bi.DeleteDatasource(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	case "db.bi.datasource.query":
		var p bi.DatasourceQueryParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.bi.QueryDatasource(ctx, p)

	case "db.bi.dashboard.list":
		var p struct {
			WorkspaceID string `json:"workspaceId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		items, err := s.bi.ListDashboards(ctx, p.WorkspaceID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"dashboards": items}, nil

	case "db.bi.dashboard.get":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		d, err := s.bi.GetDashboard(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"dashboard": d}, nil

	case "db.bi.dashboard.save":
		var p struct {
			Dashboard bi.DashboardDraft `json:"dashboard"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		saved, err := s.bi.SaveDashboard(ctx, p.Dashboard)
		if err != nil {
			return nil, err
		}
		return map[string]any{"dashboard": saved}, nil

	case "db.bi.dashboard.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.bi.DeleteDashboard(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	case "db.bi.exportReport":
		var p bi.ExportReportParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		bytesWritten, err := s.bi.ExportReport(ctx, p)
		if err != nil {
			return nil, err
		}
		return map[string]int64{"bytesWritten": bytesWritten}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的 BI 数据分析操作")
	}
}

// --- db.automation.* (11 methods) ---

func (s *Service) handleAutomation(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.automation.batch.list":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		items, err := s.automation.ListBatches(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"batches": items}, nil

	case "db.automation.batch.save":
		var p automation.BatchSaveParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		saved, err := s.automation.SaveBatch(ctx, p)
		if err != nil {
			return nil, err
		}
		return map[string]any{"batch": saved}, nil

	case "db.automation.batch.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.automation.DeleteBatch(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	case "db.automation.batch.runNow":
		var p struct {
			BatchID   string `json:"batchId"`
			Confirmed bool   `json:"confirmed"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		runID, batchID, err := s.automation.RunNow(ctx, p.BatchID, p.Confirmed)
		if err != nil {
			return nil, err
		}
		return map[string]string{"runId": runID, "batchId": batchID}, nil

	case "db.automation.schedule.list":
		var p struct {
			BatchID string `json:"batchId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		items, err := s.automation.ListSchedules(ctx, p.BatchID)
		if err != nil {
			return nil, err
		}
		return map[string]any{"schedules": items}, nil

	case "db.automation.schedule.save":
		var p struct {
			Schedule automation.ScheduleDraft `json:"schedule"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		saved, err := s.automation.SaveSchedule(ctx, p.Schedule)
		if err != nil {
			return nil, err
		}
		return map[string]any{"schedule": saved}, nil

	case "db.automation.schedule.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.automation.DeleteSchedule(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"deleted": deleted}, nil

	case "db.automation.schedule.toggle":
		var p struct {
			ID      string `json:"id"`
			Enabled bool   `json:"enabled"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		updated, err := s.automation.ToggleSchedule(ctx, p.ID, p.Enabled)
		if err != nil {
			return nil, err
		}
		return map[string]any{"schedule": updated}, nil

	case "db.automation.schedule.runs":
		var p struct {
			ScheduleID string `json:"scheduleId"`
			BatchID    string `json:"batchId"`
			Limit      int    `json:"limit"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		items, err := s.automation.ListRuns(ctx, p.ScheduleID, p.BatchID, p.Limit)
		if err != nil {
			return nil, err
		}
		return map[string]any{"runs": items}, nil

	case "db.automation.remoteDeployPreview":
		var p automation.RemoteDeployPreviewParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.automation.RemoteDeployPreview(ctx, p)

	case "db.automation.remoteDeployApply":
		var p automation.RemoteDeployApplyParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.automation.RemoteDeployApply(ctx, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库自动化操作")
	}
}
