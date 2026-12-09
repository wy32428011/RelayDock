package imagebuild

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const imageTaskColumns = `id, kind, state, stage, percent, message, created_at, updated_at, seq,
	image_ref, target_arch, engine_mode, host_id, source_name, output_path, output_name,
	output_bytes, output_sha256, image_id, archive_format, spec_json`

func now() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func requestHash(key string) string {
	sum := sha256.Sum256([]byte(key))
	return hex.EncodeToString(sum[:])
}

func initStorage(db *sql.DB) error {
	tx, err := db.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	_, err = tx.Exec(`
		CREATE TABLE IF NOT EXISTS image_profiles (
			id TEXT PRIMARY KEY NOT NULL,
			name TEXT NOT NULL,
			name_key TEXT NOT NULL UNIQUE,
			description TEXT NOT NULL DEFAULT '',
			last_source_name TEXT NOT NULL DEFAULT '',
			spec_json TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS image_tasks (
			id TEXT PRIMARY KEY NOT NULL,
			request_hash TEXT NOT NULL UNIQUE,
			kind TEXT NOT NULL CHECK(kind IN ('build','deploy')),
			state TEXT NOT NULL,
			stage TEXT NOT NULL,
			percent REAL NOT NULL,
			message TEXT NOT NULL,
			created_at TEXT NOT NULL,
			updated_at TEXT NOT NULL,
			seq INTEGER NOT NULL,
			image_ref TEXT NOT NULL DEFAULT '',
			target_arch TEXT NOT NULL DEFAULT '',
			engine_mode TEXT NOT NULL DEFAULT 'local',
			host_id TEXT NOT NULL DEFAULT '',
			source_name TEXT NOT NULL DEFAULT '',
			output_path TEXT NOT NULL DEFAULT '',
			output_name TEXT NOT NULL DEFAULT '',
			output_bytes INTEGER NOT NULL DEFAULT 0,
			output_sha256 TEXT NOT NULL DEFAULT '',
			image_id TEXT NOT NULL DEFAULT '',
			archive_format TEXT NOT NULL DEFAULT '',
			spec_json TEXT NOT NULL DEFAULT '',
			log_floor INTEGER NOT NULL DEFAULT 0
		);
		CREATE INDEX IF NOT EXISTS image_tasks_kind_state ON image_tasks(kind, state);
		CREATE TABLE IF NOT EXISTS image_task_logs (
			task_id TEXT NOT NULL REFERENCES image_tasks(id) ON DELETE CASCADE,
			seq INTEGER NOT NULL,
			text TEXT NOT NULL,
			at TEXT NOT NULL,
			PRIMARY KEY (task_id, seq)
		);`)
	if err != nil {
		return err
	}
	_, err = tx.Exec(`UPDATE image_tasks SET state = 'interrupted', stage = 'interrupted',
		message = ?, updated_at = ?, seq = seq + 1
		WHERE state IN ('queued', 'preflight', 'running', 'verifying', 'cancelling')`,
		"核心已重启，镜像任务已中断，请核对本机输出文件或远端镜像状态", now())
	if err != nil {
		return err
	}
	return tx.Commit()
}

type storedTask struct {
	Task
	OutputPath string
}

func scanImageTask(row interface{ Scan(...any) error }) (storedTask, error) {
	var st storedTask
	var specJSON string
	err := row.Scan(
		&st.ID, &st.Kind, &st.State, &st.Stage, &st.Percent, &st.Message,
		&st.CreatedAt, &st.UpdatedAt, &st.Seq,
		&st.ImageRef, &st.TargetArch, &st.EngineMode, &st.HostID, &st.SourceName,
		&st.OutputPath, &st.OutputName, &st.OutputBytes, &st.OutputSha256,
		&st.ImageID, &st.ArchiveFormat, &specJSON,
	)
	if err == nil && specJSON != "" {
		var sp BuildSpec
		if json.Unmarshal([]byte(specJSON), &sp) == nil {
			st.Spec = &sp
		}
	}
	return st, err
}

func (s *Service) insertTask(ctx context.Context, reqKey string, t Task, outputPath string) error {
	var specJSON string
	if t.Spec != nil {
		sanitized := sanitizeSpecForStorage(*t.Spec)
		buf, err := json.Marshal(sanitized)
		if err != nil {
			return err
		}
		specJSON = string(buf)
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO image_tasks
		(id, request_hash, kind, state, stage, percent, message, created_at, updated_at, seq,
		 image_ref, target_arch, engine_mode, host_id, source_name, output_path, output_name,
		 output_bytes, output_sha256, image_id, archive_format, spec_json)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		t.ID, requestHash(reqKey), t.Kind, t.State, t.Stage, t.Percent, t.Message, t.CreatedAt, t.UpdatedAt, t.Seq,
		t.ImageRef, t.TargetArch, t.EngineMode, t.HostID, t.SourceName, outputPath, t.OutputName,
		t.OutputBytes, t.OutputSha256, t.ImageID, t.ArchiveFormat, specJSON)
	return err
}

func (s *Service) findByRequestKey(ctx context.Context, reqKey, expectedKind string) (string, bool, error) {
	var id, kind string
	err := s.db.QueryRowContext(ctx, `SELECT id, kind FROM image_tasks WHERE request_hash = ?`, requestHash(reqKey)).Scan(&id, &kind)
	if errors.Is(err, sql.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, err
	}
	if kind != expectedKind {
		return "", false, rpc.Error("REQUEST_CONFLICT", "请求标识已用于另一类镜像任务")
	}
	return id, true, nil
}

func (s *Service) taskByID(ctx context.Context, id string) (storedTask, error) {
	st, err := scanImageTask(s.db.QueryRowContext(ctx, `SELECT `+imageTaskColumns+` FROM image_tasks WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return storedTask{}, rpc.Error("IMAGE_TASK_NOT_FOUND", "没有找到该镜像任务")
	}
	return st, err
}

func (s *Service) updateTask(ctx context.Context, t Task, outputPath string) error {
	_, err := s.db.ExecContext(ctx, `UPDATE image_tasks SET
		state = ?, stage = ?, percent = ?, message = ?, updated_at = ?, seq = ?,
		image_ref = ?, target_arch = ?, output_path = ?, output_name = ?,
		output_bytes = ?, output_sha256 = ?, image_id = ?
		WHERE id = ?`,
		t.State, t.Stage, t.Percent, t.Message, t.UpdatedAt, t.Seq,
		t.ImageRef, t.TargetArch, outputPath, t.OutputName,
		t.OutputBytes, t.OutputSha256, t.ImageID, t.ID)
	return err
}

func (s *Service) appendTaskLog(ctx context.Context, taskID string, seq int64, text, at string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, `INSERT INTO image_task_logs (task_id, seq, text, at) VALUES (?, ?, ?, ?)`, taskID, seq, text, at); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE image_tasks SET seq = ?, updated_at = ? WHERE id = ?`, seq, at, taskID); err != nil {
		return err
	}
	var count int
	if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM image_task_logs WHERE task_id = ?`, taskID).Scan(&count); err != nil {
		return err
	}
	if count > maxLogRows {
		excess := count - maxLogRows
		var cutoff int64
		if err := tx.QueryRowContext(ctx, `SELECT seq FROM image_task_logs WHERE task_id = ? ORDER BY seq ASC LIMIT 1 OFFSET ?`, taskID, excess-1).Scan(&cutoff); err == nil {
			_, _ = tx.ExecContext(ctx, `DELETE FROM image_task_logs WHERE task_id = ? AND seq <= ?`, taskID, cutoff)
			_, _ = tx.ExecContext(ctx, `UPDATE image_tasks SET log_floor = MAX(log_floor, ?) WHERE id = ?`, cutoff, taskID)
		}
	}
	return tx.Commit()
}

func (s *Service) listTasks(ctx context.Context, p taskListParams) ([]Task, error) {
	if p.Limit == 0 {
		p.Limit = 50
	}
	if p.Limit < 0 || p.Limit > 200 || p.Offset < 0 ||
		(p.Kind != "" && !validTaskKind(p.Kind)) || (p.State != "" && !validState(p.State)) {
		return nil, rpc.Error("BAD_PARAMS", "镜像任务筛选或分页参数无效")
	}
	var q strings.Builder
	q.WriteString(`SELECT ` + imageTaskColumns + ` FROM image_tasks WHERE 1=1`)
	args := make([]any, 0, 4)
	if p.Kind != "" {
		q.WriteString(` AND kind = ?`)
		args = append(args, p.Kind)
	}
	if p.State != "" {
		q.WriteString(` AND state = ?`)
		args = append(args, p.State)
	}
	q.WriteString(` ORDER BY rowid DESC LIMIT ? OFFSET ?`)
	args = append(args, p.Limit, p.Offset)
	rows, err := s.db.QueryContext(ctx, q.String(), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]Task, 0)
	for rows.Next() {
		st, err := scanImageTask(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, st.Task)
	}
	return out, rows.Err()
}

type taskDetail struct {
	Task      Task      `json:"task"`
	Logs      []TaskLog `json:"logs"`
	Truncated bool      `json:"truncated,omitempty"`
}

func (s *Service) getTask(ctx context.Context, id string, afterSeq int64) (taskDetail, error) {
	if !validID(id) || afterSeq < 0 {
		return taskDetail{}, rpc.Error("BAD_PARAMS", "镜像任务标识或日志游标无效")
	}
	tx, err := s.db.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return taskDetail{}, err
	}
	defer tx.Rollback()
	st, err := scanImageTask(tx.QueryRowContext(ctx, `SELECT `+imageTaskColumns+` FROM image_tasks WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return taskDetail{}, rpc.Error("IMAGE_TASK_NOT_FOUND", "没有找到该镜像任务")
	}
	if err != nil {
		return taskDetail{}, err
	}
	var floor int64
	_ = tx.QueryRowContext(ctx, `SELECT log_floor FROM image_tasks WHERE id = ?`, id).Scan(&floor)
	rows, err := tx.QueryContext(ctx, `SELECT seq, text, at FROM image_task_logs WHERE task_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`, id, afterSeq, logPage+1)
	if err != nil {
		return taskDetail{}, err
	}
	defer rows.Close()
	logs := make([]TaskLog, 0)
	for rows.Next() {
		var l TaskLog
		if err := rows.Scan(&l.Seq, &l.Text, &l.At); err != nil {
			return taskDetail{}, err
		}
		logs = append(logs, l)
	}
	if err := rows.Err(); err != nil {
		return taskDetail{}, err
	}
	truncated := floor > afterSeq
	if len(logs) > logPage {
		logs = logs[:logPage]
		truncated = true
	}
	return taskDetail{Task: st.Task, Logs: logs, Truncated: truncated}, nil
}

func (s *Service) clearTaskLogs(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "镜像任务标识无效")
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var state string
	err = tx.QueryRowContext(ctx, `SELECT state FROM image_tasks WHERE id = ?`, id).Scan(&state)
	if errors.Is(err, sql.ErrNoRows) {
		return rpc.Error("IMAGE_TASK_NOT_FOUND", "没有找到该镜像任务")
	}
	if err != nil {
		return err
	}
	if isActiveState(state) {
		return rpc.Error("TASK_ACTIVE", "活动中的镜像任务不能清空日志")
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM image_task_logs WHERE task_id = ?`, id); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `UPDATE image_tasks SET log_floor = seq WHERE id = ?`, id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Service) listProfiles(ctx context.Context) ([]BuildProfile, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, description, last_source_name, spec_json, updated_at FROM image_profiles ORDER BY updated_at DESC, name_key ASC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]BuildProfile, 0)
	for rows.Next() {
		var p BuildProfile
		var specJSON string
		if err := rows.Scan(&p.ID, &p.Name, &p.Description, &p.LastSourceName, &specJSON, &p.UpdatedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(specJSON), &p.Spec); err != nil {
			continue
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

func (s *Service) saveProfile(ctx context.Context, p BuildProfile) (BuildProfile, error) {
	if p.ID == "" {
		p.ID = rpc.ID()
	}
	if !validID(p.ID) {
		return BuildProfile{}, rpc.Error("BAD_PARAMS", "构建方案 ID 无效")
	}
	p.Name = strings.TrimSpace(p.Name)
	if p.Name == "" || !singleLineSafe(p.Name, 256) {
		return BuildProfile{}, rpc.Error("BAD_PARAMS", "构建方案名称无效")
	}
	p.Description = strings.TrimSpace(p.Description)
	if len(p.Description) > 2048 || strings.ContainsRune(p.Description, 0) {
		return BuildProfile{}, rpc.Error("BAD_PARAMS", "构建方案说明格式无效")
	}
	p.LastSourceName = strings.TrimSpace(p.LastSourceName)
	if !singleLineSafe(p.LastSourceName, 512) {
		return BuildProfile{}, rpc.Error("BAD_PARAMS", "来源显示名无效")
	}
	if err := validateSpec(&p.Spec); err != nil {
		return BuildProfile{}, err
	}
	p.Spec = sanitizeSpecForStorage(p.Spec)
	specJSON, err := json.Marshal(p.Spec)
	if err != nil {
		return BuildProfile{}, err
	}
	key := strings.ToLower(p.Name)
	ts := now()
	p.UpdatedAt = ts

	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return BuildProfile{}, err
	}
	defer tx.Rollback()
	var conflict string
	err = tx.QueryRowContext(ctx, `SELECT id FROM image_profiles WHERE name_key = ? AND id <> ?`, key, p.ID).Scan(&conflict)
	if err == nil {
		return BuildProfile{}, rpc.Error("IMAGE_PROFILE_CONFLICT", "已存在同名的镜像构建方案")
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return BuildProfile{}, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO image_profiles
		(id, name, name_key, description, last_source_name, spec_json, created_at, updated_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET
			name = excluded.name, name_key = excluded.name_key, description = excluded.description,
			last_source_name = excluded.last_source_name, spec_json = excluded.spec_json,
			updated_at = excluded.updated_at`,
		p.ID, p.Name, key, p.Description, p.LastSourceName, string(specJSON), ts, ts)
	if err != nil {
		return BuildProfile{}, err
	}
	return p, tx.Commit()
}

func (s *Service) deleteProfile(ctx context.Context, id string) error {
	if !validID(id) {
		return rpc.Error("BAD_PARAMS", "构建方案 ID 无效")
	}
	res, err := s.db.ExecContext(ctx, `DELETE FROM image_profiles WHERE id = ?`, id)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return err
	}
	if n == 0 {
		return rpc.Error("IMAGE_PROFILE_NOT_FOUND", "没有找到该镜像构建方案")
	}
	return nil
}

func isActiveState(state string) bool {
	switch state {
	case queued, preflight, running, verifying, cancelling:
		return true
	default:
		return false
	}
}
