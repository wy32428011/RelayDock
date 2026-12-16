package dbms

import (
	"context"
	"encoding/json"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/es"
	"remoteinstaller.local/core/internal/dbms/workspace"
	"remoteinstaller.local/core/internal/rpc"
)

// --- db.workspace.* (8 methods) ---

func (s *Service) handleWorkspace(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.workspace.exportEncrypted":
		var p workspace.ExportEncryptedParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.workspace.ExportEncrypted(ctx, p)

	case "db.workspace.importPreview":
		var p workspace.ImportPreviewParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.workspace.ImportPreview(ctx, p)

	case "db.workspace.importApply":
		var p workspace.ImportApplyParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.workspace.ImportApply(ctx, p)

	case "db.workspace.importNcxPreview":
		var p workspace.ImportNcxPreviewParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.workspace.ImportNcxPreview(ctx, p)

	case "db.workspace.importNcxApply":
		var p workspace.ImportNcxApplyParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.workspace.ImportNcxApply(ctx, p)

	case "db.workspace.exportNcx":
		var p workspace.ExportNcxParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.workspace.ExportNcx(ctx, p)

	case "db.workspace.syncConfig.get":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		cfg, err := s.workspace.SyncConfigGet(ctx)
		if err != nil {
			return nil, err
		}
		return map[string]any{"config": cfg}, nil

	case "db.workspace.syncConfig.save":
		var p workspace.SyncConfigSaveParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		cfg, err := s.workspace.SyncConfigSave(ctx, p)
		if err != nil {
			return nil, err
		}
		return map[string]any{"config": cfg}, nil

	case "db.workspace.syncRun":
		var p workspace.SyncRunParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.workspace.SyncRun(ctx, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的工作区协同操作")
	}
}

// --- db.es.* (5 methods) ---

func (s *Service) handleES(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.es.clusterHealth":
		var p es.ClusterHealthParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.es.ClusterHealth(ctx, p)

	case "db.es.listIndices":
		var p es.ListIndicesParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.es.ListIndices(ctx, p)

	case "db.es.getMapping":
		var p es.GetMappingParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.es.GetMapping(ctx, p)

	case "db.es.search":
		var p es.SearchParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.es.Search(ctx, p)

	case "db.es.request":
		var p es.RequestParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.es.Request(ctx, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的 Elasticsearch 控制台操作")
	}
}

// --- db.driver.catalog (1 method) ---

func (s *Service) handleDriverCatalog(raw json.RawMessage) (any, error) {
	var empty struct{}
	if err := rpc.Decode(raw, &empty); err != nil {
		return nil, err
	}
	return map[string]any{
		"drivers": driver.Catalog(),
	}, nil
}
