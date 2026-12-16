package workspace

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// Service provides .rdws encrypted export/import, Navicat .ncx import, and Git/WebDAV/S3 sync.
type Service struct {
	store   *state.Store
	dataDir string
}

// New constructs a new workspace collaboration service bound to store and RelayDock's internal dataDir.
func New(store *state.Store, dataDir string) *Service {
	if strings.TrimSpace(dataDir) == "" && store != nil {
		dataDir = store.Dir
	}
	return &Service{store: store, dataDir: strings.TrimSpace(dataDir)}
}

type resolvedScope struct {
	groups       bool
	connections  bool
	savedQueries bool
	snippets     bool
	favorites    bool
	profiles     bool
	models       bool
	bi           bool
	automation   bool
}

func resolveExportScope(in *ExportScope) resolvedScope {
	allTrue := resolvedScope{
		groups:       true,
		connections:  true,
		savedQueries: true,
		snippets:     true,
		favorites:    true,
		profiles:     true,
		models:       true,
		bi:           true,
		automation:   true,
	}
	if in == nil {
		return allTrue
	}
	if in.Groups == nil && in.Connections == nil && in.SavedQueries == nil &&
		in.Snippets == nil && in.Favorites == nil && in.Profiles == nil &&
		in.Models == nil && in.BI == nil && in.Automation == nil {
		return allTrue
	}
	b := func(p *bool) bool { return p != nil && *p }
	return resolvedScope{
		groups:       b(in.Groups),
		connections:  b(in.Connections),
		savedQueries: b(in.SavedQueries),
		snippets:     b(in.Snippets),
		favorites:    b(in.Favorites),
		profiles:     b(in.Profiles),
		models:       b(in.Models),
		bi:           b(in.BI),
		automation:   b(in.Automation),
	}
}

func validConflictPolicy(policy string) bool {
	switch policy {
	case "skip", "overwrite", "rename":
		return true
	default:
		return false
	}
}

func (s *Service) stageSecretWithFallback(ownerKind, ownerID, slot, value string) (patch state.SecretPatch, stagedRef string, usedSession bool, err error) {
	if value == "" {
		return state.SecretPatch{Mode: state.SecretKeep}, "", false, nil
	}
	ref, stErr := s.store.StageSecret(value)
	if stErr == nil {
		return state.SecretPatch{Mode: state.SecretReplace, Ref: ref}, ref, false, nil
	}
	var fault *rpc.Fault
	if errors.As(stErr, &fault) && fault.Code == "CREDENTIAL_STORE_UNAVAILABLE" {
		sessRef := s.store.StoreSessionSecret(ownerKind, ownerID, slot, value)
		return state.SecretPatch{Mode: state.SecretReplace, Ref: sessRef}, "", true, nil
	}
	return state.SecretPatch{}, "", false, stErr
}

func sanitizeExportTLSConfig(raw json.RawMessage) json.RawMessage {
	if len(raw) == 0 {
		return nil
	}
	var m map[string]any
	if json.Unmarshal(raw, &m) != nil || len(m) == 0 {
		return nil
	}
	// Strip machine-local managed certificate file paths
	delete(m, "caPath")
	delete(m, "certPath")
	delete(m, "keyPath")
	out, err := json.Marshal(m)
	if err != nil {
		return nil
	}
	return out
}

// stripSSHKeyPathFromCredential removes machine-local keyPath/keyToken fields from SSH tunnel
// credential JSON, preserving only the secret (password or key passphrase).
func stripSSHKeyPathFromCredential(raw string) (sanitized string, strippedKeyPath bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "", false
	}
	var m map[string]any
	if json.Unmarshal([]byte(trimmed), &m) != nil || m == nil {
		// Plaintext password string without JSON envelope
		return raw, false
	}
	for _, k := range []string{"keyPath", "key_path", "keyToken", "key_token"} {
		if v, exists := m[k]; exists {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				strippedKeyPath = true
			}
			delete(m, k)
		}
	}
	secretStr, _ := m["secret"].(string)
	if secretStr == "" {
		return "", strippedKeyPath
	}
	out, err := json.Marshal(map[string]string{"secret": secretStr})
	if err != nil {
		return "", strippedKeyPath
	}
	return string(out), strippedKeyPath
}

func (s *Service) buildSnapshot(ctx context.Context, scope resolvedScope, includeSecrets bool) (*rdwsPayload, error) {
	payload := &rdwsPayload{
		FormatVersion: RDWSFormatVersion,
	}
	var secrets *workspaceSecrets
	if includeSecrets {
		secrets = &workspaceSecrets{
			ConnectionPasswords:  map[string]string{},
			ConnectionTlsKeyPass: map[string]string{},
			ConnectionHttpAuth:   map[string]string{},
			SshTunnelCredentials: map[string]string{},
			BatchNotifySecrets:   map[string]string{},
		}
	}

	if scope.groups {
		groups, err := s.store.ListDbGroups(ctx)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(groups, func(a, b state.DbGroup) int { return strings.Compare(a.ID, b.ID) })
		payload.Groups = groups
	}

	if scope.connections {
		conns, err := s.store.ListDbConnections(ctx)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(conns, func(a, b state.DbConnection) int { return strings.Compare(a.ID, b.ID) })

		referencedTunnels := map[string]bool{}
		cleanConns := make([]state.DbConnection, 0, len(conns))
		for _, c := range conns {
			if c.SshTunnelID != "" {
				referencedTunnels[c.SshTunnelID] = true
			}
			if includeSecrets {
				if c.PasswordRef != "" {
					if val, err := s.store.ReadSecret(c.PasswordRef); err == nil && val != "" {
						secrets.ConnectionPasswords[c.ID] = val
					}
				}
				if c.TlsKeyPassRef != "" {
					if val, err := s.store.ReadSecret(c.TlsKeyPassRef); err == nil && val != "" {
						secrets.ConnectionTlsKeyPass[c.ID] = val
					}
				}
				if c.HttpTunnelAuthRef != "" {
					if val, err := s.store.ReadSecret(c.HttpTunnelAuthRef); err == nil && val != "" {
						secrets.ConnectionHttpAuth[c.ID] = val
					}
				}
			}
			c.PasswordRef = ""
			c.TlsKeyPassRef = ""
			c.HttpTunnelAuthRef = ""
			c.PasswordSet = includeSecrets && secrets.ConnectionPasswords[c.ID] != ""
			c.TlsKeyPassSet = includeSecrets && secrets.ConnectionTlsKeyPass[c.ID] != ""
			c.HttpTunnelAuthSet = includeSecrets && secrets.ConnectionHttpAuth[c.ID] != ""
			// Never export machine-local SQLite file paths into portable workspace bundles.
			c.FilePath = ""
			c.TlsConfigJSON = sanitizeExportTLSConfig(c.TlsConfigJSON)
			cleanConns = append(cleanConns, c)
		}
		payload.Connections = cleanConns

		if len(referencedTunnels) > 0 {
			tunnels, err := s.store.ListDbSshTunnels(ctx)
			if err != nil {
				return nil, err
			}
			slices.SortFunc(tunnels, func(a, b state.DbSshTunnel) int { return strings.Compare(a.ID, b.ID) })
			for _, tun := range tunnels {
				if !referencedTunnels[tun.ID] {
					continue
				}
				if includeSecrets && tun.CredentialRef != "" {
					if val, err := s.store.ReadSecret(tun.CredentialRef); err == nil && val != "" {
						if sanitized, _ := stripSSHKeyPathFromCredential(val); sanitized != "" {
							secrets.SshTunnelCredentials[tun.ID] = sanitized
						}
					}
				}
				tun.CredentialRef = ""
				tun.CredentialReady = includeSecrets && secrets.SshTunnelCredentials[tun.ID] != ""
				payload.SSHTunnels = append(payload.SSHTunnels, tun)
			}
		}
	}

	if scope.savedQueries {
		items, err := s.store.ListDbSavedQueries(ctx, "")
		if err != nil {
			return nil, err
		}
		slices.SortFunc(items, func(a, b state.DbSavedQuery) int { return strings.Compare(a.ID, b.ID) })
		payload.SavedQueries = items
	}

	if scope.snippets {
		items, err := s.store.ListDbQuerySnippets(ctx, "")
		if err != nil {
			return nil, err
		}
		custom := make([]state.DbQuerySnippet, 0, len(items))
		for _, sn := range items {
			if sn.IsBuiltin {
				continue
			}
			custom = append(custom, sn)
		}
		slices.SortFunc(custom, func(a, b state.DbQuerySnippet) int { return strings.Compare(a.ID, b.ID) })
		payload.Snippets = custom
	}

	if scope.favorites {
		items, err := s.store.ListDbFavorites(ctx, "")
		if err != nil {
			return nil, err
		}
		slices.SortFunc(items, func(a, b state.DbFavorite) int { return strings.Compare(a.ID, b.ID) })
		payload.Favorites = items
	}

	if scope.profiles {
		items, err := s.store.ListDbProfiles(ctx, "")
		if err != nil {
			return nil, err
		}
		slices.SortFunc(items, func(a, b state.DbProfile) int { return strings.Compare(a.ID, b.ID) })
		payload.Profiles = items
	}

	if scope.models {
		items, err := s.store.ListDbModels(ctx)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(items, func(a, b state.DbModel) int { return strings.Compare(a.ID, b.ID) })
		payload.Models = items
	}

	if scope.bi {
		wsList, err := s.store.ListDbBiWorkspaces(ctx)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(wsList, func(a, b state.DbBiWorkspace) int { return strings.Compare(a.ID, b.ID) })
		payload.BIWorkspaces = wsList

		dsList, err := s.store.ListDbBiDatasources(ctx, "")
		if err != nil {
			return nil, err
		}
		slices.SortFunc(dsList, func(a, b state.DbBiDatasource) int { return strings.Compare(a.ID, b.ID) })
		payload.BIDatasources = dsList

		dashList, err := s.store.ListDbBiDashboards(ctx, "")
		if err != nil {
			return nil, err
		}
		slices.SortFunc(dashList, func(a, b state.DbBiDashboard) int { return strings.Compare(a.ID, b.ID) })
		payload.BIDashboards = dashList
	}

	if scope.automation {
		batches, err := s.store.ListDbAutomationBatches(ctx)
		if err != nil {
			return nil, err
		}
		slices.SortFunc(batches, func(a, b state.DbAutomationBatch) int { return strings.Compare(a.ID, b.ID) })
		cleanBatches := make([]state.DbAutomationBatch, 0, len(batches))
		for _, b := range batches {
			if includeSecrets && b.NotifySecretRef != "" {
				if val, err := s.store.ReadSecret(b.NotifySecretRef); err == nil && val != "" {
					secrets.BatchNotifySecrets[b.ID] = val
				}
			}
			b.NotifySecretRef = ""
			b.HasNotifySecret = includeSecrets && secrets.BatchNotifySecrets[b.ID] != ""
			cleanBatches = append(cleanBatches, b)
		}
		payload.AutomationBatches = cleanBatches

		scheds, err := s.store.ListDbAutomationSchedules(ctx, "")
		if err != nil {
			return nil, err
		}
		slices.SortFunc(scheds, func(a, b state.DbAutomationSchedule) int { return strings.Compare(a.ID, b.ID) })
		payload.AutomationSchedules = scheds
	}

	if includeSecrets && secrets.totalCount() > 0 {
		payload.Secrets = secrets
	}
	return payload, nil
}

// ExportEncrypted implements db.workspace.exportEncrypted.
func (s *Service) ExportEncrypted(ctx context.Context, params ExportEncryptedParams) (ExportEncryptedResult, error) {
	if strings.TrimSpace(params.OutputToken) == "" {
		return ExportEncryptedResult{}, rpc.Error("BAD_PARAMS", "导出工作区需要指定输出路径 outputToken")
	}
	encrypt := params.IncludeSecrets || strings.TrimSpace(params.Passphrase) != ""
	if params.IncludeSecrets && (len([]rune(params.Passphrase)) < MinPassphraseLen || strings.TrimSpace(params.Passphrase) == "") {
		return ExportEncryptedResult{}, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "导出包含凭据的工作区必须提供至少 8 位加密口令")
	}
	if encrypt && len([]rune(params.Passphrase)) < MinPassphraseLen {
		return ExportEncryptedResult{}, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "工作区加密口令长度至少为 8 位")
	}

	scope := resolveExportScope(params.Include)
	payload, err := s.buildSnapshot(ctx, scope, params.IncludeSecrets)
	if err != nil {
		return ExportEncryptedResult{}, err
	}
	defer func() {
		if payload.Secrets != nil {
			payload.Secrets.clearAll()
		}
	}()

	raw, encrypted, err := sealRDWS(payload, params.Passphrase, encrypt)
	if err != nil {
		return ExportEncryptedResult{}, err
	}
	n, err := writeLocalFileAtomic(params.OutputToken, raw)
	if err != nil {
		return ExportEncryptedResult{}, err
	}
	return ExportEncryptedResult{
		BytesWritten:    n,
		Encrypted:       encrypted,
		IncludedSecrets: params.IncludeSecrets && payload.Secrets != nil && payload.Secrets.totalCount() > 0,
		Counts:          payload.counts(),
	}, nil
}

func (s *Service) computeConflicts(ctx context.Context, payload *rdwsPayload) ([]ImportConflict, error) {
	conflicts := []ImportConflict{}

	// Groups
	if len(payload.Groups) > 0 {
		existing, err := s.store.ListDbGroups(ctx)
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbGroup{}
		byName := map[string]state.DbGroup{}
		for _, g := range existing {
			byID[g.ID] = g
			byName[strings.ToLower(g.Name)] = g
		}
		for _, g := range payload.Groups {
			if ex, ok := byID[g.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "group", ID: g.ID, Name: g.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: g.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byName[strings.ToLower(g.Name)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "group", ID: g.ID, Name: g.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: g.UpdatedAt, Reason: "same_name"})
			}
		}
	}

	// Connections
	if len(payload.Connections) > 0 {
		existing, err := s.store.ListDbConnections(ctx)
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbConnection{}
		byName := map[string]state.DbConnection{}
		for _, c := range existing {
			byID[c.ID] = c
			byName[strings.ToLower(c.Name)] = c
		}
		for _, c := range payload.Connections {
			if ex, ok := byID[c.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "connection", ID: c.ID, Name: c.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: c.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byName[strings.ToLower(c.Name)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "connection", ID: c.ID, Name: c.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: c.UpdatedAt, Reason: "same_name"})
			}
		}
	}

	// Saved queries
	if len(payload.SavedQueries) > 0 {
		existing, err := s.store.ListDbSavedQueries(ctx, "")
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbSavedQuery{}
		byTitle := map[string]state.DbSavedQuery{}
		for _, q := range existing {
			byID[q.ID] = q
			byTitle[strings.ToLower(q.Title)] = q
		}
		for _, q := range payload.SavedQueries {
			if ex, ok := byID[q.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "saved_query", ID: q.ID, Name: q.Title, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: q.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byTitle[strings.ToLower(q.Title)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "saved_query", ID: q.ID, Name: q.Title, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: q.UpdatedAt, Reason: "same_name"})
			}
		}
	}

	// Snippets
	if len(payload.Snippets) > 0 {
		existing, err := s.store.ListDbQuerySnippets(ctx, "")
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbQuerySnippet{}
		byTitle := map[string]state.DbQuerySnippet{}
		for _, sn := range existing {
			byID[sn.ID] = sn
			byTitle[strings.ToLower(sn.Title)] = sn
		}
		for _, sn := range payload.Snippets {
			if sn.IsBuiltin {
				continue
			}
			if ex, ok := byID[sn.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "snippet", ID: sn.ID, Name: sn.Title, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: sn.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byTitle[strings.ToLower(sn.Title)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "snippet", ID: sn.ID, Name: sn.Title, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: sn.UpdatedAt, Reason: "same_name"})
			}
		}
	}

	// Favorites
	if len(payload.Favorites) > 0 {
		existing, err := s.store.ListDbFavorites(ctx, "")
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbFavorite{}
		for _, f := range existing {
			byID[f.ID] = f
		}
		for _, f := range payload.Favorites {
			if ex, ok := byID[f.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "favorite", ID: f.ID, Name: f.ObjectName, ExistingID: ex.ID, Reason: "same_id"})
			}
		}
	}

	// Profiles
	if len(payload.Profiles) > 0 {
		existing, err := s.store.ListDbProfiles(ctx, "")
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbProfile{}
		byKindName := map[string]state.DbProfile{}
		for _, p := range existing {
			byID[p.ID] = p
			byKindName[strings.ToLower(p.Kind)+"\x00"+strings.ToLower(p.Name)] = p
		}
		for _, p := range payload.Profiles {
			if ex, ok := byID[p.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "profile", ID: p.ID, Name: p.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: p.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byKindName[strings.ToLower(p.Kind)+"\x00"+strings.ToLower(p.Name)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "profile", ID: p.ID, Name: p.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: p.UpdatedAt, Reason: "same_name"})
			}
		}
	}

	// Models
	if len(payload.Models) > 0 {
		existing, err := s.store.ListDbModels(ctx)
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbModel{}
		byName := map[string]state.DbModel{}
		for _, m := range existing {
			byID[m.ID] = m
			byName[strings.ToLower(m.Name)] = m
		}
		for _, m := range payload.Models {
			if ex, ok := byID[m.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "model", ID: m.ID, Name: m.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: m.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byName[strings.ToLower(m.Name)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "model", ID: m.ID, Name: m.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: m.UpdatedAt, Reason: "same_name"})
			}
		}
	}

	// BI Workspaces / Datasources / Dashboards
	if len(payload.BIWorkspaces) > 0 {
		existing, err := s.store.ListDbBiWorkspaces(ctx)
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbBiWorkspace{}
		byName := map[string]state.DbBiWorkspace{}
		for _, w := range existing {
			byID[w.ID] = w
			byName[strings.ToLower(w.Name)] = w
		}
		for _, w := range payload.BIWorkspaces {
			if ex, ok := byID[w.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "bi_workspace", ID: w.ID, Name: w.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: w.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byName[strings.ToLower(w.Name)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "bi_workspace", ID: w.ID, Name: w.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: w.UpdatedAt, Reason: "same_name"})
			}
		}
	}
	if len(payload.BIDatasources) > 0 {
		existing, err := s.store.ListDbBiDatasources(ctx, "")
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbBiDatasource{}
		for _, d := range existing {
			byID[d.ID] = d
		}
		for _, d := range payload.BIDatasources {
			if ex, ok := byID[d.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "bi_datasource", ID: d.ID, Name: d.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: d.UpdatedAt, Reason: "same_id"})
			}
		}
	}
	if len(payload.BIDashboards) > 0 {
		existing, err := s.store.ListDbBiDashboards(ctx, "")
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbBiDashboard{}
		for _, d := range existing {
			byID[d.ID] = d
		}
		for _, d := range payload.BIDashboards {
			if ex, ok := byID[d.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "bi_dashboard", ID: d.ID, Name: d.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: d.UpdatedAt, Reason: "same_id"})
			}
		}
	}

	// Automation Batches / Schedules
	if len(payload.AutomationBatches) > 0 {
		existing, err := s.store.ListDbAutomationBatches(ctx)
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbAutomationBatch{}
		byName := map[string]state.DbAutomationBatch{}
		for _, b := range existing {
			byID[b.ID] = b
			byName[strings.ToLower(b.Name)] = b
		}
		for _, b := range payload.AutomationBatches {
			if ex, ok := byID[b.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "automation_batch", ID: b.ID, Name: b.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: b.UpdatedAt, Reason: "same_id"})
			} else if ex, ok := byName[strings.ToLower(b.Name)]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "automation_batch", ID: b.ID, Name: b.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: b.UpdatedAt, Reason: "same_name"})
			}
		}
	}
	if len(payload.AutomationSchedules) > 0 {
		existing, err := s.store.ListDbAutomationSchedules(ctx, "")
		if err != nil {
			return nil, err
		}
		byID := map[string]state.DbAutomationSchedule{}
		for _, sc := range existing {
			byID[sc.ID] = sc
		}
		for _, sc := range payload.AutomationSchedules {
			if ex, ok := byID[sc.ID]; ok {
				conflicts = append(conflicts, ImportConflict{Kind: "automation_schedule", ID: sc.ID, Name: sc.Name, ExistingID: ex.ID, ExistingUpdatedAt: ex.UpdatedAt, IncomingUpdatedAt: sc.UpdatedAt, Reason: "same_id"})
			}
		}
	}

	return conflicts, nil
}

// ImportPreview implements db.workspace.importPreview.
// It inspects counts and conflicts against current state.db and NEVER exposes any plaintext credentials.
func (s *Service) ImportPreview(ctx context.Context, params ImportPreviewParams) (ImportPreviewResult, error) {
	if strings.TrimSpace(params.FileToken) == "" {
		return ImportPreviewResult{}, rpc.Error("BAD_PARAMS", "预览导入工作区需要指定文件路径 fileToken")
	}
	raw, err := readLocalFileBounded(params.FileToken, MaxWorkspaceFileBytes)
	if err != nil {
		return ImportPreviewResult{}, err
	}
	env, payload, err := openRDWS(raw, params.Passphrase)
	if err != nil {
		return ImportPreviewResult{}, err
	}
	hasSecrets := env.HasSecrets || (payload.Secrets != nil && payload.Secrets.totalCount() > 0)
	// Wipe any decrypted secrets immediately during preview — preview must never hold or return them.
	if payload.Secrets != nil {
		payload.Secrets.clearAll()
		payload.Secrets = nil
	}

	conflicts, err := s.computeConflicts(ctx, payload)
	if err != nil {
		return ImportPreviewResult{}, err
	}
	warnings := []string{}
	if hasSecrets {
		warnings = append(warnings, "该工作区包含加密凭据，应用导入时需勾选「导入凭据」并输入正确口令后才会写入系统凭据库")
	}
	return ImportPreviewResult{
		FormatVersion: env.FormatVersion,
		Encrypted:     env.Encrypted,
		HasSecrets:    hasSecrets,
		Counts:        payload.counts(),
		Conflicts:     conflicts,
		Warnings:      warnings,
	}, nil
}

// ImportApply implements db.workspace.importApply.
func (s *Service) ImportApply(ctx context.Context, params ImportApplyParams) (ImportApplyResult, error) {
	if strings.TrimSpace(params.FileToken) == "" {
		return ImportApplyResult{}, rpc.Error("BAD_PARAMS", "导入工作区需要指定文件路径 fileToken")
	}
	policy := strings.ToLower(strings.TrimSpace(params.ConflictPolicy))
	if !validConflictPolicy(policy) {
		return ImportApplyResult{}, rpc.Error("BAD_PARAMS", "冲突策略无效，仅支持 skip/overwrite/rename")
	}
	raw, err := readLocalFileBounded(params.FileToken, MaxWorkspaceFileBytes)
	if err != nil {
		return ImportApplyResult{}, err
	}
	_, payload, err := openRDWS(raw, params.Passphrase)
	if err != nil {
		return ImportApplyResult{}, err
	}
	defer func() {
		if payload.Secrets != nil {
			payload.Secrets.clearAll()
			payload.Secrets = nil
		}
	}()

	return s.applyPayload(ctx, payload, policy, params.IncludeSecrets)
}

func makeUniqueName(base string, used map[string]bool) string {
	cand := base + " (导入)"
	if !used[strings.ToLower(cand)] {
		used[strings.ToLower(cand)] = true
		return cand
	}
	for i := 2; i < 1000; i++ {
		c := fmt.Sprintf("%s (导入 %d)", base, i)
		if !used[strings.ToLower(c)] {
			used[strings.ToLower(c)] = true
			return c
		}
	}
	return fmt.Sprintf("%s (%s)", base, rpc.ID()[:6])
}

func (s *Service) applyPayload(ctx context.Context, payload *rdwsPayload, policy string, includeSecrets bool) (ImportApplyResult, error) {
	res := ImportApplyResult{
		Warnings: []string{},
	}
	sessionFallbackWarned := false
	warnSessionFallback := func() {
		if !sessionFallbackWarned {
			sessionFallbackWarned = true
			res.Warnings = append(res.Warnings, "当前环境系统凭据库不可用，解密后的凭据已降级保存至本次会话内存（未落明文到磁盘）")
		}
	}

	groupIDMap := map[string]string{}
	tunnelIDMap := map[string]string{}
	connIDMap := map[string]string{}
	biWsIDMap := map[string]string{}
	batchIDMap := map[string]string{}

	// 1. Groups
	if len(payload.Groups) > 0 {
		existing, err := s.store.ListDbGroups(ctx)
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbGroup{}
		byName := map[string]state.DbGroup{}
		usedNames := map[string]bool{}
		for _, g := range existing {
			byID[g.ID] = g
			byName[strings.ToLower(g.Name)] = g
			usedNames[strings.ToLower(g.Name)] = true
		}
		// Sort parents before children when possible
		ordered := append([]state.DbGroup(nil), payload.Groups...)
		slices.SortFunc(ordered, func(a, b state.DbGroup) int {
			if (a.ParentID == "") != (b.ParentID == "") {
				if a.ParentID == "" {
					return -1
				}
				return 1
			}
			return strings.Compare(a.ID, b.ID)
		})
		for _, g := range ordered {
			origID := g.ID
			ex, conflict := byID[g.ID]
			if !conflict {
				ex, conflict = byName[strings.ToLower(g.Name)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.Groups++
					groupIDMap[origID] = ex.ID
					continue
				case "overwrite":
					g.ID = ex.ID
				case "rename":
					g.ID = rpc.ID()
					g.Name = makeUniqueName(g.Name, usedNames)
				}
			}
			if g.ParentID != "" {
				if mapped, ok := groupIDMap[g.ParentID]; ok {
					g.ParentID = mapped
				} else if _, ok := byID[g.ParentID]; !ok {
					g.ParentID = ""
				}
			}
			saved, err := s.store.SaveDbGroup(ctx, g)
			if err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("分组 %q 导入失败：%s", g.Name, err.Error()))
				res.Skipped.Groups++
				continue
			}
			groupIDMap[origID] = saved.ID
			byID[saved.ID] = saved
			usedNames[strings.ToLower(saved.Name)] = true
			res.Imported.Groups++
		}
	}

	// 2. Standalone SSH Tunnels
	if len(payload.SSHTunnels) > 0 {
		existing, err := s.store.ListDbSshTunnels(ctx)
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbSshTunnel{}
		for _, t := range existing {
			byID[t.ID] = t
		}
		for _, tun := range payload.SSHTunnels {
			origID := tun.ID
			ex, conflict := byID[tun.ID]
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.SSHTunnels++
					tunnelIDMap[origID] = ex.ID
					continue
				case "overwrite":
					tun.ID = ex.ID
				case "rename":
					tun.ID = rpc.ID()
					tun.Name = tun.Name + " (导入)"
				}
			}
			if tun.ID == "" {
				tun.ID = rpc.ID()
			}
			// Always clear external SSH fingerprints on import to enforce first-connect TOFU verification.
			tun.Fingerprint = ""
			tun.LastSeen = ""

			var credPatch state.SecretPatch
			var stagedRef string
			importedSecret := false
			strippedKeyPath := false
			if includeSecrets && payload.Secrets != nil {
				if rawCred := payload.Secrets.SshTunnelCredentials[origID]; rawCred != "" {
					sanitizedCred, stripped := stripSSHKeyPathFromCredential(rawCred)
					strippedKeyPath = stripped
					if sanitizedCred != "" {
						p, sr, sess, sErr := s.stageSecretWithFallback("db_ssh_tunnel", tun.ID, "credential", sanitizedCred)
						if sErr == nil {
							credPatch = p
							stagedRef = sr
							importedSecret = true
							if sess {
								warnSessionFallback()
							}
						}
					}
				}
			}
			saved, err := s.store.SaveDbSshTunnel(ctx, tun, credPatch)
			if err != nil {
				if stagedRef != "" {
					s.store.DiscardStagedSecret(stagedRef)
				}
				res.Warnings = append(res.Warnings, fmt.Sprintf("SSH 隧道 %q 导入失败：%s", tun.Name, err.Error()))
				res.Skipped.SSHTunnels++
				continue
			}
			tunnelIDMap[origID] = saved.ID
			res.Imported.SSHTunnels++
			if importedSecret {
				res.SecretsImported++
			}
			res.Warnings = append(res.Warnings, fmt.Sprintf("SSH 跳板机 %q（%s:%d）导入后已清除外部指纹，首次连接前请重新核对主机指纹", saved.Name, saved.Address, saved.Port))
			if strippedKeyPath || strings.EqualFold(saved.Auth, "key") {
				res.Warnings = append(res.Warnings, fmt.Sprintf("SSH 跳板机 %q 出于本地路径安全隔离未导入私钥路径，如需私钥认证请重新通过文件对话框选择", saved.Name))
			}
		}
	}

	// 3. Connections
	if len(payload.Connections) > 0 {
		existing, err := s.store.ListDbConnections(ctx)
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbConnection{}
		byName := map[string]state.DbConnection{}
		usedNames := map[string]bool{}
		for _, c := range existing {
			byID[c.ID] = c
			byName[strings.ToLower(c.Name)] = c
			usedNames[strings.ToLower(c.Name)] = true
		}
		for _, c := range payload.Connections {
			origID := c.ID
			ex, conflict := byID[c.ID]
			if !conflict {
				ex, conflict = byName[strings.ToLower(c.Name)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.Connections++
					connIDMap[origID] = ex.ID
					continue
				case "overwrite":
					c.ID = ex.ID
				case "rename":
					c.ID = rpc.ID()
					c.Name = makeUniqueName(c.Name, usedNames)
				}
			}
			if c.ID == "" {
				c.ID = rpc.ID()
			}
			// Never adopt untrusted machine-local SQLite file paths from imported workspace packages.
			if c.FilePath != "" || (strings.EqualFold(c.Engine, "sqlite") && strings.TrimSpace(c.RemoteFilePath) == "") {
				hadLocalPath := c.FilePath != ""
				c.FilePath = ""
				if hadLocalPath || strings.EqualFold(c.Engine, "sqlite") {
					res.Warnings = append(res.Warnings, fmt.Sprintf("出于本地路径安全隔离，SQLite 连接 %q 导入后已清除原本地文件路径，请在界面重新通过文件对话框选择数据库文件", c.Name))
				}
			}
			if c.GroupID != "" {
				if mapped, ok := groupIDMap[c.GroupID]; ok {
					c.GroupID = mapped
				} else if _, gErr := s.store.GetDbGroup(ctx, c.GroupID); gErr != nil {
					c.GroupID = ""
				}
			}
			if c.SshTunnelID != "" {
				if mapped, ok := tunnelIDMap[c.SshTunnelID]; ok {
					c.SshTunnelID = mapped
				} else if _, tErr := s.store.GetDbSshTunnel(ctx, c.SshTunnelID); tErr != nil {
					c.SshTunnelID = ""
					if c.TransportMode == "standalone_ssh" {
						c.TransportMode = "direct"
						res.Warnings = append(res.Warnings, fmt.Sprintf("连接 %q 引用的独立 SSH 隧道不存在，已降级为直连模式", c.Name))
					}
				}
			}
			if c.TransportMode == "relaydock_host" && c.SshHostID != "" {
				if _, hErr := s.store.Host(ctx, c.SshHostID); hErr != nil {
					c.TransportMode = "direct"
					c.SshHostID = ""
					c.SourceHostID = ""
					res.Warnings = append(res.Warnings, fmt.Sprintf("连接 %q 引用的主机在本机不存在，已切换为直连模式，请按需重新绑定 SSH 隧道主机", c.Name))
				}
			}
			c.TlsConfigJSON = sanitizeExportTLSConfig(c.TlsConfigJSON)

			var secrets state.DbConnectionSecrets
			var stagedRefs []string
			secretCountForConn := 0
			if includeSecrets && payload.Secrets != nil {
				if pw := payload.Secrets.ConnectionPasswords[origID]; pw != "" {
					if p, sr, sess, sErr := s.stageSecretWithFallback("db_connection", c.ID, "password", pw); sErr == nil {
						secrets.Password = p
						if sr != "" {
							stagedRefs = append(stagedRefs, sr)
						}
						if sess {
							warnSessionFallback()
						}
						secretCountForConn++
					}
				}
				if tk := payload.Secrets.ConnectionTlsKeyPass[origID]; tk != "" {
					if p, sr, sess, sErr := s.stageSecretWithFallback("db_connection", c.ID, "tls_key_pass", tk); sErr == nil {
						secrets.TlsKeyPass = p
						if sr != "" {
							stagedRefs = append(stagedRefs, sr)
						}
						if sess {
							warnSessionFallback()
						}
						secretCountForConn++
					}
				}
				if ha := payload.Secrets.ConnectionHttpAuth[origID]; ha != "" {
					if p, sr, sess, sErr := s.stageSecretWithFallback("db_connection", c.ID, "http_tunnel_auth", ha); sErr == nil {
						secrets.HttpTunnelAuth = p
						if sr != "" {
							stagedRefs = append(stagedRefs, sr)
						}
						if sess {
							warnSessionFallback()
						}
						secretCountForConn++
					}
				}
			}
			saved, err := s.store.SaveDbConnection(ctx, c, secrets)
			if err != nil {
				for _, sr := range stagedRefs {
					s.store.DiscardStagedSecret(sr)
				}
				res.Warnings = append(res.Warnings, fmt.Sprintf("连接 %q 导入失败：%s", c.Name, err.Error()))
				res.Skipped.Connections++
				continue
			}
			connIDMap[origID] = saved.ID
			byID[saved.ID] = saved
			usedNames[strings.ToLower(saved.Name)] = true
			res.Imported.Connections++
			res.SecretsImported += secretCountForConn
		}
	}

	// 4. Saved Queries
	if len(payload.SavedQueries) > 0 {
		existing, err := s.store.ListDbSavedQueries(ctx, "")
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbSavedQuery{}
		byTitle := map[string]state.DbSavedQuery{}
		usedNames := map[string]bool{}
		for _, q := range existing {
			byID[q.ID] = q
			byTitle[strings.ToLower(q.Title)] = q
			usedNames[strings.ToLower(q.Title)] = true
		}
		for _, q := range payload.SavedQueries {
			ex, conflict := byID[q.ID]
			if !conflict {
				ex, conflict = byTitle[strings.ToLower(q.Title)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.SavedQueries++
					continue
				case "overwrite":
					q.ID = ex.ID
				case "rename":
					q.ID = rpc.ID()
					q.Title = makeUniqueName(q.Title, usedNames)
				}
			}
			if q.ConnectionID != "" {
				if mapped, ok := connIDMap[q.ConnectionID]; ok {
					q.ConnectionID = mapped
				} else if _, cErr := s.store.GetDbConnection(ctx, q.ConnectionID); cErr != nil {
					q.ConnectionID = ""
				}
			}
			if _, err := s.store.SaveDbSavedQuery(ctx, q); err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("已存查询 %q 导入失败：%s", q.Title, err.Error()))
				res.Skipped.SavedQueries++
				continue
			}
			res.Imported.SavedQueries++
		}
	}

	// 5. Snippets
	if len(payload.Snippets) > 0 {
		existing, err := s.store.ListDbQuerySnippets(ctx, "")
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbQuerySnippet{}
		byTitle := map[string]state.DbQuerySnippet{}
		usedNames := map[string]bool{}
		for _, sn := range existing {
			byID[sn.ID] = sn
			byTitle[strings.ToLower(sn.Title)] = sn
			usedNames[strings.ToLower(sn.Title)] = true
		}
		for _, sn := range payload.Snippets {
			if sn.IsBuiltin {
				continue
			}
			ex, conflict := byID[sn.ID]
			if !conflict {
				ex, conflict = byTitle[strings.ToLower(sn.Title)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.Snippets++
					continue
				case "overwrite":
					if ex.IsBuiltin {
						res.Skipped.Snippets++
						continue
					}
					sn.ID = ex.ID
				case "rename":
					sn.ID = rpc.ID()
					sn.Title = makeUniqueName(sn.Title, usedNames)
				}
			}
			sn.IsBuiltin = false
			if _, err := s.store.SaveDbQuerySnippet(ctx, sn); err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("代码片段 %q 导入失败：%s", sn.Title, err.Error()))
				res.Skipped.Snippets++
				continue
			}
			res.Imported.Snippets++
		}
	}

	// 6. Favorites
	if len(payload.Favorites) > 0 {
		existing, err := s.store.ListDbFavorites(ctx, "")
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbFavorite{}
		for _, f := range existing {
			byID[f.ID] = f
		}
		for _, f := range payload.Favorites {
			ex, conflict := byID[f.ID]
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.Favorites++
					continue
				case "overwrite":
					f.ID = ex.ID
				case "rename":
					f.ID = rpc.ID()
				}
			}
			if mapped, ok := connIDMap[f.ConnectionID]; ok {
				f.ConnectionID = mapped
			}
			if _, cErr := s.store.GetDbConnection(ctx, f.ConnectionID); cErr != nil {
				res.Skipped.Favorites++
				continue
			}
			if _, err := s.store.SaveDbFavorite(ctx, f); err != nil {
				res.Skipped.Favorites++
				continue
			}
			res.Imported.Favorites++
		}
	}

	// 7. Profiles
	if len(payload.Profiles) > 0 {
		existing, err := s.store.ListDbProfiles(ctx, "")
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbProfile{}
		byKindName := map[string]state.DbProfile{}
		usedNames := map[string]bool{}
		for _, p := range existing {
			byID[p.ID] = p
			byKindName[strings.ToLower(p.Kind)+"\x00"+strings.ToLower(p.Name)] = p
			usedNames[strings.ToLower(p.Name)] = true
		}
		for _, p := range payload.Profiles {
			ex, conflict := byID[p.ID]
			if !conflict {
				ex, conflict = byKindName[strings.ToLower(p.Kind)+"\x00"+strings.ToLower(p.Name)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.Profiles++
					continue
				case "overwrite":
					p.ID = ex.ID
				case "rename":
					p.ID = rpc.ID()
					p.Name = makeUniqueName(p.Name, usedNames)
				}
			}
			if p.SourceConnID != "" {
				if mapped, ok := connIDMap[p.SourceConnID]; ok {
					p.SourceConnID = mapped
				} else if _, cErr := s.store.GetDbConnection(ctx, p.SourceConnID); cErr != nil {
					p.SourceConnID = ""
				}
			}
			if p.TargetConnID != "" {
				if mapped, ok := connIDMap[p.TargetConnID]; ok {
					p.TargetConnID = mapped
				} else if _, cErr := s.store.GetDbConnection(ctx, p.TargetConnID); cErr != nil {
					p.TargetConnID = ""
				}
			}
			if _, err := s.store.SaveDbProfile(ctx, p); err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("配置方案 %q 导入失败：%s", p.Name, err.Error()))
				res.Skipped.Profiles++
				continue
			}
			res.Imported.Profiles++
		}
	}

	// 8. Models
	if len(payload.Models) > 0 {
		existing, err := s.store.ListDbModels(ctx)
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbModel{}
		byName := map[string]state.DbModel{}
		usedNames := map[string]bool{}
		for _, m := range existing {
			byID[m.ID] = m
			byName[strings.ToLower(m.Name)] = m
			usedNames[strings.ToLower(m.Name)] = true
		}
		for _, m := range payload.Models {
			ex, conflict := byID[m.ID]
			if !conflict {
				ex, conflict = byName[strings.ToLower(m.Name)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.Models++
					continue
				case "overwrite":
					m.ID = ex.ID
				case "rename":
					m.ID = rpc.ID()
					m.Name = makeUniqueName(m.Name, usedNames)
				}
			}
			if _, err := s.store.SaveDbModel(ctx, m, nil); err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("ER 模型 %q 导入失败：%s", m.Name, err.Error()))
				res.Skipped.Models++
				continue
			}
			res.Imported.Models++
		}
	}

	// 9. BI Workspaces
	if len(payload.BIWorkspaces) > 0 {
		existing, err := s.store.ListDbBiWorkspaces(ctx)
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbBiWorkspace{}
		byName := map[string]state.DbBiWorkspace{}
		usedNames := map[string]bool{}
		for _, w := range existing {
			byID[w.ID] = w
			byName[strings.ToLower(w.Name)] = w
			usedNames[strings.ToLower(w.Name)] = true
		}
		for _, w := range payload.BIWorkspaces {
			origID := w.ID
			ex, conflict := byID[w.ID]
			if !conflict {
				ex, conflict = byName[strings.ToLower(w.Name)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.BIWorkspaces++
					biWsIDMap[origID] = ex.ID
					continue
				case "overwrite":
					w.ID = ex.ID
				case "rename":
					w.ID = rpc.ID()
					w.Name = makeUniqueName(w.Name, usedNames)
				}
			}
			saved, err := s.store.SaveDbBiWorkspace(ctx, w)
			if err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("BI 工作区 %q 导入失败：%s", w.Name, err.Error()))
				res.Skipped.BIWorkspaces++
				continue
			}
			biWsIDMap[origID] = saved.ID
			res.Imported.BIWorkspaces++
		}
	}

	// 10. BI Datasources
	if len(payload.BIDatasources) > 0 {
		existing, err := s.store.ListDbBiDatasources(ctx, "")
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbBiDatasource{}
		usedNames := map[string]bool{}
		for _, d := range existing {
			byID[d.ID] = d
			usedNames[strings.ToLower(d.Name)] = true
		}
		for _, d := range payload.BIDatasources {
			ex, conflict := byID[d.ID]
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.BIDatasources++
					continue
				case "overwrite":
					d.ID = ex.ID
				case "rename":
					d.ID = rpc.ID()
					d.Name = makeUniqueName(d.Name, usedNames)
				}
			}
			if mapped, ok := biWsIDMap[d.WorkspaceID]; ok {
				d.WorkspaceID = mapped
			}
			if d.ConnectionID != "" {
				if mapped, ok := connIDMap[d.ConnectionID]; ok {
					d.ConnectionID = mapped
				} else if _, cErr := s.store.GetDbConnection(ctx, d.ConnectionID); cErr != nil {
					d.ConnectionID = ""
				}
			}
			if _, err := s.store.SaveDbBiDatasource(ctx, d); err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("BI 数据源 %q 导入失败：%s", d.Name, err.Error()))
				res.Skipped.BIDatasources++
				continue
			}
			res.Imported.BIDatasources++
		}
	}

	// 11. BI Dashboards
	if len(payload.BIDashboards) > 0 {
		existing, err := s.store.ListDbBiDashboards(ctx, "")
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbBiDashboard{}
		usedNames := map[string]bool{}
		for _, d := range existing {
			byID[d.ID] = d
			usedNames[strings.ToLower(d.Name)] = true
		}
		for _, d := range payload.BIDashboards {
			ex, conflict := byID[d.ID]
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.BIDashboards++
					continue
				case "overwrite":
					d.ID = ex.ID
				case "rename":
					d.ID = rpc.ID()
					d.Name = makeUniqueName(d.Name, usedNames)
				}
			}
			if mapped, ok := biWsIDMap[d.WorkspaceID]; ok {
				d.WorkspaceID = mapped
			}
			if _, err := s.store.SaveDbBiDashboard(ctx, d); err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("BI 仪表板 %q 导入失败：%s", d.Name, err.Error()))
				res.Skipped.BIDashboards++
				continue
			}
			res.Imported.BIDashboards++
		}
	}

	// 12. Automation Batches
	if len(payload.AutomationBatches) > 0 {
		existing, err := s.store.ListDbAutomationBatches(ctx)
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbAutomationBatch{}
		byName := map[string]state.DbAutomationBatch{}
		usedNames := map[string]bool{}
		for _, b := range existing {
			byID[b.ID] = b
			byName[strings.ToLower(b.Name)] = b
			usedNames[strings.ToLower(b.Name)] = true
		}
		for _, b := range payload.AutomationBatches {
			origID := b.ID
			ex, conflict := byID[b.ID]
			if !conflict {
				ex, conflict = byName[strings.ToLower(b.Name)]
			}
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.AutomationBatches++
					batchIDMap[origID] = ex.ID
					continue
				case "overwrite":
					b.ID = ex.ID
				case "rename":
					b.ID = rpc.ID()
					b.Name = makeUniqueName(b.Name, usedNames)
				}
			}
			if b.ID == "" {
				b.ID = rpc.ID()
			}
			var notifyPatch state.SecretPatch
			var stagedRef string
			importedSecret := false
			if includeSecrets && payload.Secrets != nil {
				if sec := payload.Secrets.BatchNotifySecrets[origID]; sec != "" {
					if p, sr, sess, sErr := s.stageSecretWithFallback("db_automation_batch", b.ID, "notify_secret", sec); sErr == nil {
						notifyPatch = p
						stagedRef = sr
						importedSecret = true
						if sess {
							warnSessionFallback()
						}
					}
				}
			}
			saved, err := s.store.SaveDbAutomationBatch(ctx, b, notifyPatch)
			if err != nil {
				if stagedRef != "" {
					s.store.DiscardStagedSecret(stagedRef)
				}
				res.Warnings = append(res.Warnings, fmt.Sprintf("自动化批处理 %q 导入失败：%s", b.Name, err.Error()))
				res.Skipped.AutomationBatches++
				continue
			}
			batchIDMap[origID] = saved.ID
			res.Imported.AutomationBatches++
			if importedSecret {
				res.SecretsImported++
			}
		}
	}

	// 13. Automation Schedules
	if len(payload.AutomationSchedules) > 0 {
		existing, err := s.store.ListDbAutomationSchedules(ctx, "")
		if err != nil {
			return res, err
		}
		byID := map[string]state.DbAutomationSchedule{}
		usedNames := map[string]bool{}
		for _, sc := range existing {
			byID[sc.ID] = sc
			usedNames[strings.ToLower(sc.Name)] = true
		}
		for _, sc := range payload.AutomationSchedules {
			ex, conflict := byID[sc.ID]
			if conflict {
				switch policy {
				case "skip":
					res.Skipped.AutomationSchedules++
					continue
				case "overwrite":
					sc.ID = ex.ID
				case "rename":
					sc.ID = rpc.ID()
					sc.Name = makeUniqueName(sc.Name, usedNames)
				}
			}
			if mapped, ok := batchIDMap[sc.BatchID]; ok {
				sc.BatchID = mapped
			}
			if _, err := s.store.SaveDbAutomationSchedule(ctx, sc); err != nil {
				res.Warnings = append(res.Warnings, fmt.Sprintf("自动化调度 %q 导入失败：%s", sc.Name, err.Error()))
				res.Skipped.AutomationSchedules++
				continue
			}
			res.Imported.AutomationSchedules++
		}
	}

	return res, nil
}
