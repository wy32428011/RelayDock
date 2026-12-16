package workspace

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type gitDirManifest struct {
	Magic         string            `json:"magic"`
	FormatVersion int               `json:"formatVersion"`
	Mode          string            `json:"mode"`
	ZeroSecrets   bool              `json:"zeroSecrets"`
	SyncedAt      string            `json:"syncedAt"`
	Counts        AssetCounts       `json:"counts"`
	Files         map[string]string `json:"files"` // relpath -> sha256
}

var gitDirSubdirs = []string{
	"queries",
	"snippets",
	"profiles",
	"models",
	"bi",
	"automation",
}

func safeObjectFilename(prefix, id string) string {
	var b strings.Builder
	b.WriteString(prefix)
	for _, r := range id {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') || r == '-' || r == '_' {
			b.WriteRune(r)
		} else {
			b.WriteByte('_')
		}
	}
	b.WriteString(".json")
	return b.String()
}

func marshalDeterministic(v any) ([]byte, error) {
	b, err := json.MarshalIndent(v, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

// renderGitDirFiles builds a deterministic, zero-secret file map for Git directory sync:
// manifest.json, groups.json, connections.json (zero secrets), ssh_tunnels.json, favorites.json,
// queries/<id>.json, snippets/<id>.json, profiles/<id>.json, models/<id>.json,
// bi/{workspace,datasource,dashboard}-<id>.json, automation/{batch,schedule}-<id>.json.
func renderGitDirFiles(payload *rdwsPayload) (map[string][]byte, error) {
	files := map[string][]byte{}

	groups := payload.Groups
	if groups == nil {
		groups = []state.DbGroup{}
	}
	if b, err := marshalDeterministic(groups); err != nil {
		return nil, err
	} else {
		files["groups.json"] = b
	}

	conns := make([]state.DbConnection, 0, len(payload.Connections))
	for _, c := range payload.Connections {
		// Strictly zero secrets and machine-local file paths in Git directory sync!
		c.PasswordRef = ""
		c.PasswordSet = false
		c.TlsKeyPassRef = ""
		c.TlsKeyPassSet = false
		c.HttpTunnelAuthRef = ""
		c.HttpTunnelAuthSet = false
		c.FilePath = ""
		c.TlsConfigJSON = sanitizeExportTLSConfig(c.TlsConfigJSON)
		conns = append(conns, c)
	}
	if b, err := marshalDeterministic(conns); err != nil {
		return nil, err
	} else {
		files["connections.json"] = b
	}

	tunnels := make([]state.DbSshTunnel, 0, len(payload.SSHTunnels))
	for _, t := range payload.SSHTunnels {
		t.CredentialRef = ""
		t.CredentialReady = false
		tunnels = append(tunnels, t)
	}
	if len(tunnels) > 0 {
		if b, err := marshalDeterministic(tunnels); err != nil {
			return nil, err
		} else {
			files["ssh_tunnels.json"] = b
		}
	}

	favs := payload.Favorites
	if favs == nil {
		favs = []state.DbFavorite{}
	}
	if len(favs) > 0 {
		if b, err := marshalDeterministic(favs); err != nil {
			return nil, err
		} else {
			files["favorites.json"] = b
		}
	}

	for _, q := range payload.SavedQueries {
		b, err := marshalDeterministic(q)
		if err != nil {
			return nil, err
		}
		files["queries/"+safeObjectFilename("", q.ID)] = b
	}
	for _, sn := range payload.Snippets {
		if sn.IsBuiltin {
			continue
		}
		b, err := marshalDeterministic(sn)
		if err != nil {
			return nil, err
		}
		files["snippets/"+safeObjectFilename("", sn.ID)] = b
	}
	for _, p := range payload.Profiles {
		b, err := marshalDeterministic(p)
		if err != nil {
			return nil, err
		}
		files["profiles/"+safeObjectFilename("", p.ID)] = b
	}
	for _, m := range payload.Models {
		b, err := marshalDeterministic(m)
		if err != nil {
			return nil, err
		}
		files["models/"+safeObjectFilename("", m.ID)] = b
	}
	for _, w := range payload.BIWorkspaces {
		b, err := marshalDeterministic(w)
		if err != nil {
			return nil, err
		}
		files["bi/"+safeObjectFilename("workspace-", w.ID)] = b
	}
	for _, d := range payload.BIDatasources {
		b, err := marshalDeterministic(d)
		if err != nil {
			return nil, err
		}
		files["bi/"+safeObjectFilename("datasource-", d.ID)] = b
	}
	for _, d := range payload.BIDashboards {
		b, err := marshalDeterministic(d)
		if err != nil {
			return nil, err
		}
		files["bi/"+safeObjectFilename("dashboard-", d.ID)] = b
	}
	for _, bt := range payload.AutomationBatches {
		bt.NotifySecretRef = ""
		bt.HasNotifySecret = false
		b, err := marshalDeterministic(bt)
		if err != nil {
			return nil, err
		}
		files["automation/"+safeObjectFilename("batch-", bt.ID)] = b
	}
	for _, sc := range payload.AutomationSchedules {
		b, err := marshalDeterministic(sc)
		if err != nil {
			return nil, err
		}
		files["automation/"+safeObjectFilename("schedule-", sc.ID)] = b
	}

	return files, nil
}

func readRootFileBounded(root *os.Root, rel string) ([]byte, error) {
	info, err := root.Lstat(rel)
	if err != nil {
		return nil, err
	}
	if !info.Mode().IsRegular() {
		return nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步目录文件 %s 不是常规文件或为符号链接", rel))
	}
	if info.Size() > MaxWorkspaceFileBytes {
		return nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步目录文件 %s 体积超限", rel))
	}
	f, err := root.Open(rel)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	return io.ReadAll(io.LimitReader(f, MaxWorkspaceFileBytes+1))
}

func writeRootFileAtomic(root *os.Root, rel string, data []byte) error {
	if dir := filepath.Dir(rel); dir != "." && dir != "" {
		if err := root.MkdirAll(dir, 0750); err != nil {
			return err
		}
	}
	if info, err := root.Lstat(rel); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return rpc.Error("BAD_PARAMS", fmt.Sprintf("拒绝覆盖同步目录中的符号链接或非普通文件：%s", rel))
		}
	}
	tmp := rel + ".tmp-" + rpc.ID()[:8]
	f, err := root.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	_, wErr := f.Write(data)
	cErr := f.Close()
	if wErr != nil || cErr != nil {
		_ = root.Remove(tmp)
		if wErr != nil {
			return wErr
		}
		return cErr
	}
	if err := root.Rename(tmp, rel); err != nil {
		_ = root.Remove(tmp)
		return err
	}
	return nil
}

func listRootSubdirJSON(root *os.Root, subdir string) ([]string, error) {
	f, err := root.Open(subdir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	defer f.Close()
	entries, err := f.ReadDir(-1)
	if err != nil {
		return nil, err
	}
	var out []string
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		name := e.Name()
		if strings.HasSuffix(name, ".json") && !strings.HasPrefix(name, ".") {
			out = append(out, subdir+"/"+name)
		}
	}
	slices.Sort(out)
	return out, nil
}

func readGitDirPayload(root *os.Root) (*rdwsPayload, []string, error) {
	payload := &rdwsPayload{FormatVersion: RDWSFormatVersion}
	var loaded []string

	if raw, err := readRootFileBounded(root, "groups.json"); err == nil {
		if err := json.Unmarshal(raw, &payload.Groups); err != nil {
			return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "同步目录中的 groups.json 格式无效")
		}
		loaded = append(loaded, "groups.json")
	}
	if raw, err := readRootFileBounded(root, "connections.json"); err == nil {
		if err := json.Unmarshal(raw, &payload.Connections); err != nil {
			return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "同步目录中的 connections.json 格式无效")
		}
		loaded = append(loaded, "connections.json")
	}
	if raw, err := readRootFileBounded(root, "ssh_tunnels.json"); err == nil {
		if err := json.Unmarshal(raw, &payload.SSHTunnels); err != nil {
			return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "同步目录中的 ssh_tunnels.json 格式无效")
		}
		loaded = append(loaded, "ssh_tunnels.json")
	}
	if raw, err := readRootFileBounded(root, "favorites.json"); err == nil {
		if err := json.Unmarshal(raw, &payload.Favorites); err != nil {
			return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "同步目录中的 favorites.json 格式无效")
		}
		loaded = append(loaded, "favorites.json")
	}

	if qFiles, err := listRootSubdirJSON(root, "queries"); err == nil {
		for _, rel := range qFiles {
			raw, rErr := readRootFileBounded(root, rel)
			if rErr != nil {
				return nil, nil, rErr
			}
			var item state.DbSavedQuery
			if err := json.Unmarshal(raw, &item); err != nil {
				return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
			}
			payload.SavedQueries = append(payload.SavedQueries, item)
			loaded = append(loaded, rel)
		}
	}
	if sFiles, err := listRootSubdirJSON(root, "snippets"); err == nil {
		for _, rel := range sFiles {
			raw, rErr := readRootFileBounded(root, rel)
			if rErr != nil {
				return nil, nil, rErr
			}
			var item state.DbQuerySnippet
			if err := json.Unmarshal(raw, &item); err != nil {
				return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
			}
			payload.Snippets = append(payload.Snippets, item)
			loaded = append(loaded, rel)
		}
	}
	if pFiles, err := listRootSubdirJSON(root, "profiles"); err == nil {
		for _, rel := range pFiles {
			raw, rErr := readRootFileBounded(root, rel)
			if rErr != nil {
				return nil, nil, rErr
			}
			var item state.DbProfile
			if err := json.Unmarshal(raw, &item); err != nil {
				return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
			}
			payload.Profiles = append(payload.Profiles, item)
			loaded = append(loaded, rel)
		}
	}
	if mFiles, err := listRootSubdirJSON(root, "models"); err == nil {
		for _, rel := range mFiles {
			raw, rErr := readRootFileBounded(root, rel)
			if rErr != nil {
				return nil, nil, rErr
			}
			var item state.DbModel
			if err := json.Unmarshal(raw, &item); err != nil {
				return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
			}
			payload.Models = append(payload.Models, item)
			loaded = append(loaded, rel)
		}
	}
	if biFiles, err := listRootSubdirJSON(root, "bi"); err == nil {
		for _, rel := range biFiles {
			raw, rErr := readRootFileBounded(root, rel)
			if rErr != nil {
				return nil, nil, rErr
			}
			base := filepath.Base(rel)
			switch {
			case strings.HasPrefix(base, "workspace-"):
				var item state.DbBiWorkspace
				if err := json.Unmarshal(raw, &item); err != nil {
					return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
				}
				payload.BIWorkspaces = append(payload.BIWorkspaces, item)
			case strings.HasPrefix(base, "datasource-"):
				var item state.DbBiDatasource
				if err := json.Unmarshal(raw, &item); err != nil {
					return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
				}
				payload.BIDatasources = append(payload.BIDatasources, item)
			case strings.HasPrefix(base, "dashboard-"):
				var item state.DbBiDashboard
				if err := json.Unmarshal(raw, &item); err != nil {
					return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
				}
				payload.BIDashboards = append(payload.BIDashboards, item)
			}
			loaded = append(loaded, rel)
		}
	}
	if autoFiles, err := listRootSubdirJSON(root, "automation"); err == nil {
		for _, rel := range autoFiles {
			raw, rErr := readRootFileBounded(root, rel)
			if rErr != nil {
				return nil, nil, rErr
			}
			base := filepath.Base(rel)
			switch {
			case strings.HasPrefix(base, "batch-"):
				var item state.DbAutomationBatch
				if err := json.Unmarshal(raw, &item); err != nil {
					return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
				}
				payload.AutomationBatches = append(payload.AutomationBatches, item)
			case strings.HasPrefix(base, "schedule-"):
				var item state.DbAutomationSchedule
				if err := json.Unmarshal(raw, &item); err != nil {
					return nil, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("同步文件 %s 格式无效", rel))
				}
				payload.AutomationSchedules = append(payload.AutomationSchedules, item)
			}
			loaded = append(loaded, rel)
		}
	}

	slices.Sort(loaded)
	return payload, loaded, nil
}

func pathWithinDir(target, base string) bool {
	rel, err := filepath.Rel(base, target)
	if err != nil {
		return false
	}
	if rel == "." {
		return true
	}
	return rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator))
}

// validateGitSyncDir verifies that rawDir is an existing, non-symlink absolute directory
// strictly outside RelayDock's internal dataDir (and not a parent containing dataDir).
func (s *Service) validateGitSyncDir(rawDir string) (string, error) {
	trimmed := strings.TrimSpace(rawDir)
	if trimmed == "" || !filepath.IsAbs(trimmed) || strings.ContainsAny(trimmed, "\r\n\x00") {
		return "", rpc.Error("BAD_PARAMS", "Git 同步目录必须为有效的绝对路径，请通过系统目录选择器重新授权")
	}
	clean := filepath.Clean(trimmed)
	info, err := os.Lstat(clean)
	if err != nil {
		return "", rpc.Error("BAD_PARAMS", "所选 Git 同步目录不存在或无法访问，请先创建目录并通过目录选择器重新授权")
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return "", rpc.Error("BAD_PARAMS", "Git 同步目录必须是真实存在的常规目录，不允许使用符号链接或文件")
	}
	resolvedDir, err := filepath.EvalSymlinks(clean)
	if err != nil {
		return "", rpc.Error("DB_UNSAFE_PATH", "无法校验 Git 同步目录的真实路径边界")
	}
	resolvedDir = filepath.Clean(resolvedDir)

	dataDir := strings.TrimSpace(s.dataDir)
	if dataDir == "" && s.store != nil {
		dataDir = strings.TrimSpace(s.store.Dir)
	}
	if dataDir != "" {
		absData, aErr := filepath.Abs(dataDir)
		if aErr != nil {
			return "", rpc.Error("DB_UNSAFE_PATH", "无法校验应用数据目录隔离边界")
		}
		resolvedData, eErr := filepath.EvalSymlinks(absData)
		if eErr != nil {
			resolvedData = filepath.Clean(absData)
		} else {
			resolvedData = filepath.Clean(resolvedData)
		}
		if pathWithinDir(resolvedDir, resolvedData) || pathWithinDir(resolvedData, resolvedDir) {
			return "", rpc.Error("DB_UNSAFE_PATH", "不允许将 RelayDock 内部数据目录或其父目录作为工作区 Git 同步目录")
		}
	}
	return resolvedDir, nil
}

func (s *Service) runGitDirSync(ctx context.Context, cfg state.DbWorkspaceSyncConfig, params SyncRunParams, policy string) (SyncRunResult, error) {
	rawDir := strings.TrimSpace(params.DirToken)
	if rawDir == "" {
		rawDir = strings.TrimSpace(cfg.GitDir)
	}
	dir, err := s.validateGitSyncDir(rawDir)
	if err != nil {
		return SyncRunResult{}, err
	}

	warnings := []string{}
	if cfg.IncludeSecrets {
		warnings = append(warnings, "Git 目录同步模式始终采用零凭据导出策略，已自动剥离全部数据库密码与令牌以防提交泄露")
	}

	// Never call os.MkdirAll on root sync directory: require an existing user-authorized directory.
	root, err := os.OpenRoot(dir)
	if err != nil {
		return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "无法打开 Git 同步目录，请检查目录是否存在及读写权限")
	}
	defer root.Close()

	now := time.Now().UTC().Format(time.RFC3339)

	switch params.Direction {
	case "push":
		payload, err := s.buildSnapshot(ctx, resolveExportScope(nil), false)
		if err != nil {
			return SyncRunResult{}, err
		}
		desired, err := renderGitDirFiles(payload)
		if err != nil {
			return SyncRunResult{}, err
		}

		changed := []string{}
		// Write new or changed files
		relPaths := make([]string, 0, len(desired))
		for k := range desired {
			relPaths = append(relPaths, k)
		}
		slices.Sort(relPaths)
		fileHashes := make(map[string]string, len(desired))

		for _, rel := range relPaths {
			content := desired[rel]
			fileHashes[rel] = sha256Hex(content)
			existing, rErr := readRootFileBounded(root, rel)
			if rErr != nil || !bytes.Equal(existing, content) {
				if err := writeRootFileAtomic(root, rel, content); err != nil {
					return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", fmt.Sprintf("写入同步文件 %s 失败", rel))
				}
				changed = append(changed, rel)
			}
		}

		// Clean stale object files inside managed subdirectories
		for _, sub := range gitDirSubdirs {
			existingFiles, _ := listRootSubdirJSON(root, sub)
			for _, rel := range existingFiles {
				if _, ok := desired[rel]; !ok {
					if err := root.Remove(rel); err == nil {
						changed = append(changed, rel)
					}
				}
			}
		}
		for _, optTop := range []string{"ssh_tunnels.json", "favorites.json"} {
			if _, ok := desired[optTop]; !ok {
				if _, stErr := root.Lstat(optTop); stErr == nil {
					if err := root.Remove(optTop); err == nil {
						changed = append(changed, optTop)
					}
				}
			}
		}

		// Update manifest.json whenever files changed or manifest is absent
		_, manErr := root.Lstat("manifest.json")
		if len(changed) > 0 || manErr != nil {
			manifest := gitDirManifest{
				Magic:         RDWSFormatMagic,
				FormatVersion: RDWSFormatVersion,
				Mode:          state.DbWorkspaceSyncModeGitDir,
				ZeroSecrets:   true,
				SyncedAt:      now,
				Counts:        payload.counts(),
				Files:         fileHashes,
			}
			mb, mErr := marshalDeterministic(manifest)
			if mErr != nil {
				return SyncRunResult{}, mErr
			}
			if err := writeRootFileAtomic(root, "manifest.json", mb); err != nil {
				return SyncRunResult{}, rpc.Error("DB_SYNC_REMOTE_FAILED", "写入同步清单 manifest.json 失败")
			}
			changed = append(changed, "manifest.json")
		}
		slices.Sort(changed)

		summary := fmt.Sprintf("已将工作区推送至 Git 目录（变更 %d 个文件）", len(changed))
		if len(changed) == 0 {
			summary = "Git 目录已与本地工作区保持一致，无文件变更"
		}
		_, _ = s.store.UpdateDbWorkspaceSyncStatus(ctx, now, summary)
		return SyncRunResult{
			Direction:    "push",
			Mode:         state.DbWorkspaceSyncModeGitDir,
			Summary:      summary,
			FilesChanged: changed,
			Conflicts:    []ImportConflict{},
			SyncedAt:     now,
			Warnings:     warnings,
		}, nil

	case "status":
		localPayload, err := s.buildSnapshot(ctx, resolveExportScope(nil), false)
		if err != nil {
			return SyncRunResult{}, err
		}
		desired, err := renderGitDirFiles(localPayload)
		if err != nil {
			return SyncRunResult{}, err
		}
		dirPayload, _, err := readGitDirPayload(root)
		if err != nil {
			return SyncRunResult{}, err
		}
		conflicts, err := s.computeConflicts(ctx, dirPayload)
		if err != nil {
			return SyncRunResult{}, err
		}

		diffFiles := []string{}
		for rel, content := range desired {
			existing, rErr := readRootFileBounded(root, rel)
			if rErr != nil || !bytes.Equal(existing, content) {
				diffFiles = append(diffFiles, rel)
			}
		}
		for _, sub := range gitDirSubdirs {
			existingFiles, _ := listRootSubdirJSON(root, sub)
			for _, rel := range existingFiles {
				if _, ok := desired[rel]; !ok {
					diffFiles = append(diffFiles, rel)
				}
			}
		}
		slices.Sort(diffFiles)
		summary := fmt.Sprintf("Git 目录状态检查完成：存在 %d 个差异文件、%d 项同名/同 ID 资产", len(diffFiles), len(conflicts))
		return SyncRunResult{
			Direction:    "status",
			Mode:         state.DbWorkspaceSyncModeGitDir,
			Summary:      summary,
			FilesChanged: diffFiles,
			Conflicts:    conflicts,
			SyncedAt:     now,
			Warnings:     warnings,
		}, nil

	case "pull":
		dirPayload, loaded, err := readGitDirPayload(root)
		if err != nil {
			return SyncRunResult{}, err
		}
		conflicts, err := s.computeConflicts(ctx, dirPayload)
		if err != nil {
			return SyncRunResult{}, err
		}
		applied, err := s.applyPayload(ctx, dirPayload, policy, false)
		if err != nil {
			return SyncRunResult{}, err
		}
		warnings = append(warnings, applied.Warnings...)
		summary := fmt.Sprintf("已从 Git 目录拉取并合并工作区（读取 %d 个文件，导入连接 %d 个、查询 %d 个、模型 %d 个）",
			len(loaded), applied.Imported.Connections, applied.Imported.SavedQueries, applied.Imported.Models)
		_, _ = s.store.UpdateDbWorkspaceSyncStatus(ctx, now, summary)
		return SyncRunResult{
			Direction:    "pull",
			Mode:         state.DbWorkspaceSyncModeGitDir,
			Summary:      summary,
			FilesChanged: loaded,
			Conflicts:    conflicts,
			SyncedAt:     now,
			Warnings:     warnings,
		}, nil

	default:
		return SyncRunResult{}, rpc.Error("BAD_PARAMS", "同步方向无效，仅支持 push/pull/status")
	}
}
