package dbms

import (
	"context"
	"encoding/json"

	"remoteinstaller.local/core/internal/dbms/admin"
	"remoteinstaller.local/core/internal/dbms/datagen"
	"remoteinstaller.local/core/internal/dbms/monitor"
	"remoteinstaller.local/core/internal/dbms/search"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// --- db.diff.* ---

func (s *Service) handleDiff(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.diff.schemaPlan":
		var p syncengine.SchemaDiffPlanParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		planID, err := s.syncEngine.StartSchemaPlan(ctx, p)
		if err != nil {
			return nil, err
		}
		return map[string]string{"planId": planID}, nil

	case "db.diff.dataPlan":
		var p syncengine.DataDiffPlanParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		planID, err := s.syncEngine.StartDataPlan(ctx, p)
		if err != nil {
			return nil, err
		}
		return map[string]string{"planId": planID}, nil

	case "db.diff.dataRows":
		var p syncengine.DataDiffRowsParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.syncEngine.QueryDataRows(p)

	case "db.diff.cancel":
		var p struct {
			PlanID string `json:"planId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"cancelled": s.syncEngine.Cancel(p.PlanID)}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库比对规划操作")
	}
}

// --- db.datagen.* ---

func (s *Service) handleDataGen(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.datagen.preview":
		var p datagen.PreviewParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return datagen.Preview(ctx, s.resolveSavedConfig, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据生成操作")
	}
}

// --- db.monitor.* ---

func (s *Service) handleMonitor(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.monitor.subscribe":
		var p monitor.SubscribeParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.Subscribe(ctx, p)

	case "db.monitor.unsubscribe":
		var p monitor.UnsubscribeParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"unsubscribed": s.monitor.Unsubscribe(p)}, nil

	case "db.monitor.processList":
		var p monitor.ProcessListParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.ProcessList(ctx, p)

	case "db.monitor.killProcess":
		var p monitor.KillProcessParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.KillProcess(ctx, p)

	case "db.monitor.variables":
		var p monitor.VariablesParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.Variables(ctx, p)

	case "db.monitor.setVariable":
		var p monitor.SetVariableParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.SetVariable(ctx, p)

	case "db.monitor.locks":
		var p monitor.LocksParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.Locks(ctx, p)

	case "db.monitor.slowQueries":
		var p monitor.SlowQueriesParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.SlowQueries(ctx, p)

	case "db.monitor.alertRule.list":
		var p struct {
			ConnectionID string `json:"connectionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.ListAlertRules(ctx, p.ConnectionID)

	case "db.monitor.alertRule.save":
		var p state.DbMonitorAlertRuleDraft
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.monitor.SaveAlertRule(ctx, p)

	case "db.monitor.alertRule.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		deleted, err := s.monitor.DeleteAlertRule(ctx, p.ID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"ok": deleted}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库监控操作")
	}
}

// --- db.admin.* ---

func (s *Service) handleAdmin(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.admin.listUsers":
		var p struct {
			ConnectionID string `json:"connectionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.admin.ListUsers(ctx, p.ConnectionID)

	case "db.admin.listRoles":
		var p struct {
			ConnectionID string `json:"connectionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.admin.ListRoles(ctx, p.ConnectionID)

	case "db.admin.inspectGrants":
		var p admin.InspectGrantsParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.admin.InspectGrants(ctx, p)

	case "db.admin.previewGrantDDL":
		var p admin.PreviewGrantDDLParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.admin.PreviewGrantDDL(ctx, p)

	case "db.admin.applyGrantDDL":
		var p admin.ApplyGrantDDLParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.admin.ApplyGrantDDL(ctx, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的用户与权限管理操作")
	}
}

// --- db.search.* ---

func (s *Service) handleSearch(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.search.start":
		var p search.StartParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		searchID, err := s.search.Start(ctx, p)
		if err != nil {
			return nil, err
		}
		return map[string]string{"searchId": searchID}, nil

	case "db.search.cancel":
		var p struct {
			SearchID string `json:"searchId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return map[string]bool{"cancelled": s.search.Cancel(p.SearchID)}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库全局搜索操作")
	}
}
