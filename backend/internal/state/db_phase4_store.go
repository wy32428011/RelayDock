package state

import (
	"context"
	"database/sql"
	"errors"
	"net/url"
	"regexp"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	// DbModelTypeConceptual represents a conceptual ER data model.
	DbModelTypeConceptual = "conceptual"
	// DbModelTypeLogical represents a logical ER data model.
	DbModelTypeLogical = "logical"
	// DbModelTypePhysical represents a physical ER data model targeting a specific engine.
	DbModelTypePhysical = "physical"

	// DbBiSourceTypeQuery represents a read-only SQL query BI datasource.
	DbBiSourceTypeQuery = "db_query"
	// DbBiSourceTypeTable represents a database table BI datasource.
	DbBiSourceTypeTable = "db_table"
	// DbBiSourceTypeLocalFile represents a local CSV/JSON/Excel file BI datasource.
	DbBiSourceTypeLocalFile = "local_file"

	// DbAutomationOnErrorStop stops executing remaining steps on the first step error.
	DbAutomationOnErrorStop = "stop"
	// DbAutomationOnErrorContinue continues executing subsequent steps when a step fails.
	DbAutomationOnErrorContinue = "continue"

	// DbAutomationTriggerManual indicates a batch run initiated manually by the user.
	DbAutomationTriggerManual = "manual"
	// DbAutomationTriggerSchedule indicates a batch run initiated by a schedule.
	DbAutomationTriggerSchedule = "schedule"

	DbAutomationRunStateQueued      = "queued"
	DbAutomationRunStateRunning     = "running"
	DbAutomationRunStateCancelling  = "cancelling"
	DbAutomationRunStateSucceeded   = "succeeded"
	DbAutomationRunStateWarning     = "succeeded_with_warning"
	DbAutomationRunStateFailed      = "failed"
	DbAutomationRunStateCancelled   = "cancelled"
	DbAutomationRunStateInterrupted = "interrupted"

	// MaxDbAutomationRuns is the rolling retention cap for db_automation_runs.
	MaxDbAutomationRuns = 200

	// SecretOwnerDbAutomationBatch and SecretSlotNotifySecret identify the secret_refs slot
	// used to store automation notification secrets (SMTP password / Webhook token/secret).
	SecretOwnerDbAutomationBatch = "db_automation_batch"
	SecretSlotNotifySecret       = "notify_secret"

	maxDbModelJSONBytes        = 4 * 1024 * 1024
	maxDbBiDashboardJSONBytes  = 2 * 1024 * 1024
	maxDbAutomationStepsBytes  = 1 * 1024 * 1024
	maxDbAutomationResultBytes = 1 * 1024 * 1024
)

// ValidDbModelType reports whether modelType is a supported ER model type.
func ValidDbModelType(modelType string) bool {
	switch modelType {
	case DbModelTypeConceptual, DbModelTypeLogical, DbModelTypePhysical:
		return true
	default:
		return false
	}
}

// ValidDbBiSourceType reports whether sourceType is an allowed db_bi_datasources source_type.
func ValidDbBiSourceType(sourceType string) bool {
	switch sourceType {
	case DbBiSourceTypeQuery, DbBiSourceTypeTable, DbBiSourceTypeLocalFile:
		return true
	default:
		return false
	}
}

// ValidDbAutomationOnError reports whether mode is an allowed db_automation_batches on_error policy.
func ValidDbAutomationOnError(mode string) bool {
	return mode == DbAutomationOnErrorStop || mode == DbAutomationOnErrorContinue
}

// ValidDbAutomationTriggerType reports whether triggerType is an allowed db_automation_runs trigger_type.
func ValidDbAutomationTriggerType(triggerType string) bool {
	return triggerType == DbAutomationTriggerManual || triggerType == DbAutomationTriggerSchedule
}

// IsDbAutomationRunActiveState reports whether state is a non-terminal automation run state.
func IsDbAutomationRunActiveState(runState string) bool {
	switch runState {
	case DbAutomationRunStateQueued, DbAutomationRunStateRunning, DbAutomationRunStateCancelling:
		return true
	default:
		return false
	}
}

// ValidDbAutomationRunState reports whether state is a recognized automation run lifecycle state.
func ValidDbAutomationRunState(runState string) bool {
	if IsDbAutomationRunActiveState(runState) {
		return true
	}
	switch runState {
	case DbAutomationRunStateSucceeded, DbAutomationRunStateWarning,
		DbAutomationRunStateFailed, DbAutomationRunStateCancelled, DbAutomationRunStateInterrupted:
		return true
	default:
		return false
	}
}

// --- db_models ---

// DbModel stores a persisted ER data model (conceptual, logical, or physical) with optimistic locking.
type DbModel struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	ModelType     string `json:"modelType"`
	TargetEngine  string `json:"targetEngine"`
	TargetVersion string `json:"targetVersion"`
	Description   string `json:"description"`
	SchemaJSON    string `json:"schemaJson"`
	DiagramJSON   string `json:"diagramJson"`
	VersionRev    int    `json:"versionRev"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

const dbModelColumns = `id, name, model_type, target_engine, target_version, description, schema_json, diagram_json, version_rev, created_at, updated_at`

func scanDbModel(row scanner) (DbModel, error) {
	var m DbModel
	err := row.Scan(
		&m.ID, &m.Name, &m.ModelType, &m.TargetEngine, &m.TargetVersion,
		&m.Description, &m.SchemaJSON, &m.DiagramJSON, &m.VersionRev,
		&m.CreatedAt, &m.UpdatedAt,
	)
	return m, err
}

// ListDbModels lists all saved ER models ordered by most recently updated first.
func (s *Store) ListDbModels(ctx context.Context) ([]DbModel, error) {
	rows, err := s.DB.QueryContext(ctx,
		`SELECT `+dbModelColumns+` FROM db_models ORDER BY updated_at DESC, name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbModel{}
	for rows.Next() {
		m, err := scanDbModel(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// GetDbModel returns a single ER model by ID.
func (s *Store) GetDbModel(ctx context.Context, id string) (DbModel, error) {
	if !validID(id) {
		return DbModel{}, rpc.Error("BAD_PARAMS", "数据模型 ID 无效")
	}
	m, err := scanDbModel(s.DB.QueryRowContext(ctx, `SELECT `+dbModelColumns+` FROM db_models WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbModel{}, rpc.Error("DB_NOT_FOUND", "数据模型不存在或已删除")
	}
	return m, err
}

// SaveDbModel creates or updates an ER model with optimistic concurrency control.
// When updating an existing model, expectedVersionRev (if non-nil) must match the current
// version_rev or SaveDbModel returns *rpc.Fault{Code: "DB_MODEL_CONFLICT"}.
// Each successful update atomically increments version_rev by 1.
func (s *Store) SaveDbModel(ctx context.Context, m DbModel, expectedVersionRev *int) (DbModel, error) {
	if m.ID == "" {
		m.ID = rpc.ID()
	}
	m.Name = strings.TrimSpace(m.Name)
	m.ModelType = strings.ToLower(strings.TrimSpace(m.ModelType))
	m.TargetEngine = strings.ToLower(strings.TrimSpace(m.TargetEngine))
	m.TargetVersion = strings.TrimSpace(m.TargetVersion)
	m.Description = strings.TrimSpace(m.Description)

	if !validID(m.ID) {
		return DbModel{}, rpc.Error("BAD_PARAMS", "数据模型 ID 无效")
	}
	if m.Name == "" || !validText(m.Name, 240, false) {
		return DbModel{}, rpc.Error("BAD_PARAMS", "数据模型名称无效")
	}
	if !ValidDbModelType(m.ModelType) {
		return DbModel{}, rpc.Error("BAD_PARAMS", "数据模型类型无效，仅支持 conceptual/logical/physical")
	}
	if m.TargetEngine != "" && !validDbEngine(m.TargetEngine) {
		return DbModel{}, rpc.Error("BAD_PARAMS", "目标数据库引擎标识无效")
	}
	if !validText(m.TargetVersion, 64, false) {
		return DbModel{}, rpc.Error("BAD_PARAMS", "目标数据库版本无效")
	}
	if !validText(m.Description, 4096, true) {
		return DbModel{}, rpc.Error("BAD_PARAMS", "数据模型描述无效")
	}
	if expectedVersionRev != nil && *expectedVersionRev < 0 {
		return DbModel{}, rpc.Error("BAD_PARAMS", "预期版本号无效")
	}
	schemaStr, err := validateJSONContainer(m.SchemaJSON, '{', "{}", maxDbModelJSONBytes, "数据模型 schemaJson")
	if err != nil {
		return DbModel{}, err
	}
	diagramStr, err := validateJSONContainer(m.DiagramJSON, '{', "{}", maxDbModelJSONBytes, "数据模型 diagramJson")
	if err != nil {
		return DbModel{}, err
	}
	m.SchemaJSON = schemaStr
	m.DiagramJSON = diagramStr

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbModel{}, err
	}
	defer tx.Rollback()

	ts := nowUTC()
	var existingCreated string
	var existingRev int
	err = tx.QueryRowContext(ctx, `SELECT created_at, version_rev FROM db_models WHERE id=?`, m.ID).Scan(&existingCreated, &existingRev)
	if errors.Is(err, sql.ErrNoRows) {
		if expectedVersionRev != nil && *expectedVersionRev != 0 {
			return DbModel{}, rpc.Error("DB_MODEL_CONFLICT", "目标数据模型不存在或已被删除，无法按预期版本保存")
		}
		m.VersionRev = 1
		m.CreatedAt = ts
		m.UpdatedAt = ts
		res, err := tx.ExecContext(ctx, `INSERT INTO db_models (`+dbModelColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
			m.ID, m.Name, m.ModelType, m.TargetEngine, m.TargetVersion,
			m.Description, m.SchemaJSON, m.DiagramJSON, m.VersionRev,
			m.CreatedAt, m.UpdatedAt)
		if err := requireOne(res, err); err != nil {
			return DbModel{}, err
		}
	} else if err != nil {
		return DbModel{}, err
	} else {
		if expectedVersionRev != nil && *expectedVersionRev != existingRev {
			return DbModel{}, rpc.Error("DB_MODEL_CONFLICT", "数据模型已被其他操作更新，请刷新后重试")
		}
		m.CreatedAt = existingCreated
		m.UpdatedAt = ts
		m.VersionRev = existingRev + 1
		res, err := tx.ExecContext(ctx, `UPDATE db_models
			SET name=?, model_type=?, target_engine=?, target_version=?, description=?,
				schema_json=?, diagram_json=?, version_rev=version_rev+1, updated_at=?
			WHERE id=? AND version_rev=?`,
			m.Name, m.ModelType, m.TargetEngine, m.TargetVersion, m.Description,
			m.SchemaJSON, m.DiagramJSON, m.UpdatedAt, m.ID, existingRev)
		if err != nil {
			return DbModel{}, err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return DbModel{}, err
		}
		if n == 0 {
			return DbModel{}, rpc.Error("DB_MODEL_CONFLICT", "数据模型版本已变更，请刷新后重试")
		}
		if n != 1 {
			return DbModel{}, rpc.Error("STATE_VERIFY", "数据库未按预期写入记录；已取消操作")
		}
	}

	if err := tx.Commit(); err != nil {
		return DbModel{}, err
	}
	return m, nil
}

// DeleteDbModel deletes an ER model by ID and reports whether a row was removed.
func (s *Store) DeleteDbModel(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "数据模型 ID 无效")
	}
	res, err := s.DB.ExecContext(ctx, `DELETE FROM db_models WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// --- db_bi_workspaces ---

// DbBiWorkspace groups BI datasources and dashboards.
type DbBiWorkspace struct {
	ID          string `json:"id"`
	Name        string `json:"name"`
	Description string `json:"description"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

const dbBiWorkspaceColumns = `id, name, description, created_at, updated_at`

func scanDbBiWorkspace(row scanner) (DbBiWorkspace, error) {
	var w DbBiWorkspace
	err := row.Scan(&w.ID, &w.Name, &w.Description, &w.CreatedAt, &w.UpdatedAt)
	return w, err
}

// ListDbBiWorkspaces lists all BI workspaces ordered by updated_at DESC.
func (s *Store) ListDbBiWorkspaces(ctx context.Context) ([]DbBiWorkspace, error) {
	rows, err := s.DB.QueryContext(ctx,
		`SELECT `+dbBiWorkspaceColumns+` FROM db_bi_workspaces ORDER BY updated_at DESC, name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbBiWorkspace{}
	for rows.Next() {
		w, err := scanDbBiWorkspace(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}

// GetDbBiWorkspace returns a single BI workspace by ID.
func (s *Store) GetDbBiWorkspace(ctx context.Context, id string) (DbBiWorkspace, error) {
	if !validID(id) {
		return DbBiWorkspace{}, rpc.Error("BAD_PARAMS", "BI 工作区 ID 无效")
	}
	w, err := scanDbBiWorkspace(s.DB.QueryRowContext(ctx, `SELECT `+dbBiWorkspaceColumns+` FROM db_bi_workspaces WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbBiWorkspace{}, rpc.Error("DB_NOT_FOUND", "BI 工作区不存在或已删除")
	}
	return w, err
}

// SaveDbBiWorkspace creates or updates a BI workspace.
func (s *Store) SaveDbBiWorkspace(ctx context.Context, w DbBiWorkspace) (DbBiWorkspace, error) {
	if w.ID == "" {
		w.ID = rpc.ID()
	}
	w.Name = strings.TrimSpace(w.Name)
	w.Description = strings.TrimSpace(w.Description)
	if !validID(w.ID) {
		return DbBiWorkspace{}, rpc.Error("BAD_PARAMS", "BI 工作区 ID 无效")
	}
	if w.Name == "" || !validText(w.Name, 240, false) {
		return DbBiWorkspace{}, rpc.Error("BAD_PARAMS", "BI 工作区名称无效")
	}
	if !validText(w.Description, 2048, true) {
		return DbBiWorkspace{}, rpc.Error("BAD_PARAMS", "BI 工作区描述无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbBiWorkspace{}, err
	}
	defer tx.Rollback()

	ts := nowUTC()
	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_bi_workspaces WHERE id=?`, w.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbBiWorkspace{}, err
	}
	if existingCreated != "" {
		w.CreatedAt = existingCreated
	} else {
		w.CreatedAt = ts
	}
	w.UpdatedAt = ts

	res, err := tx.ExecContext(ctx, `INSERT INTO db_bi_workspaces (`+dbBiWorkspaceColumns+`) VALUES (?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description, updated_at=excluded.updated_at`,
		w.ID, w.Name, w.Description, w.CreatedAt, w.UpdatedAt)
	if err := requireOne(res, err); err != nil {
		return DbBiWorkspace{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbBiWorkspace{}, err
	}
	return w, nil
}

// DeleteDbBiWorkspace deletes a BI workspace (and cascades deletion of its datasources and dashboards).
func (s *Store) DeleteDbBiWorkspace(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "BI 工作区 ID 无效")
	}
	res, err := s.DB.ExecContext(ctx, `DELETE FROM db_bi_workspaces WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// --- db_bi_datasources ---

// DbBiDatasource stores a BI datasource bound to a workspace.
// Plaintext secrets are strictly forbidden inside QuerySpecJSON and FieldsJSON.
type DbBiDatasource struct {
	ID            string `json:"id"`
	WorkspaceID   string `json:"workspaceId"`
	Name          string `json:"name"`
	SourceType    string `json:"sourceType"`
	ConnectionID  string `json:"connectionId,omitempty"`
	QuerySpecJSON string `json:"querySpecJson"`
	FieldsJSON    string `json:"fieldsJson"`
	CreatedAt     string `json:"createdAt"`
	UpdatedAt     string `json:"updatedAt"`
}

const dbBiDatasourceColumns = `id, workspace_id, name, source_type, connection_id, query_spec_json, fields_json, created_at, updated_at`

func scanDbBiDatasource(row scanner) (DbBiDatasource, error) {
	var ds DbBiDatasource
	var connID sql.NullString
	err := row.Scan(
		&ds.ID, &ds.WorkspaceID, &ds.Name, &ds.SourceType, &connID,
		&ds.QuerySpecJSON, &ds.FieldsJSON, &ds.CreatedAt, &ds.UpdatedAt,
	)
	if err != nil {
		return DbBiDatasource{}, err
	}
	if connID.Valid {
		ds.ConnectionID = connID.String
	}
	return ds, nil
}

// ListDbBiDatasources lists BI datasources, optionally filtered by workspaceID.
func (s *Store) ListDbBiDatasources(ctx context.Context, workspaceID string) ([]DbBiDatasource, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	var (
		rows *sql.Rows
		err  error
	)
	if workspaceID != "" {
		if !validID(workspaceID) {
			return nil, rpc.Error("BAD_PARAMS", "BI 工作区 ID 无效")
		}
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbBiDatasourceColumns+` FROM db_bi_datasources WHERE workspace_id=? ORDER BY updated_at DESC, name COLLATE NOCASE, id`,
			workspaceID)
	} else {
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbBiDatasourceColumns+` FROM db_bi_datasources ORDER BY updated_at DESC, name COLLATE NOCASE, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbBiDatasource{}
	for rows.Next() {
		ds, err := scanDbBiDatasource(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, ds)
	}
	return out, rows.Err()
}

// GetDbBiDatasource returns a single BI datasource by ID.
func (s *Store) GetDbBiDatasource(ctx context.Context, id string) (DbBiDatasource, error) {
	if !validID(id) {
		return DbBiDatasource{}, rpc.Error("BAD_PARAMS", "BI 数据源 ID 无效")
	}
	ds, err := scanDbBiDatasource(s.DB.QueryRowContext(ctx, `SELECT `+dbBiDatasourceColumns+` FROM db_bi_datasources WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbBiDatasource{}, rpc.Error("DB_NOT_FOUND", "BI 数据源不存在或已删除")
	}
	return ds, err
}

// SaveDbBiDatasource creates or updates a BI datasource while validating sourceType,
// workspace/connection references, and secret-free query_spec_json / fields_json.
func (s *Store) SaveDbBiDatasource(ctx context.Context, ds DbBiDatasource) (DbBiDatasource, error) {
	if ds.ID == "" {
		ds.ID = rpc.ID()
	}
	ds.WorkspaceID = strings.TrimSpace(ds.WorkspaceID)
	ds.Name = strings.TrimSpace(ds.Name)
	ds.SourceType = strings.ToLower(strings.TrimSpace(ds.SourceType))
	ds.ConnectionID = strings.TrimSpace(ds.ConnectionID)

	if !validID(ds.ID) {
		return DbBiDatasource{}, rpc.Error("BAD_PARAMS", "BI 数据源 ID 无效")
	}
	if !validID(ds.WorkspaceID) {
		return DbBiDatasource{}, rpc.Error("BAD_PARAMS", "BI 工作区 ID 无效")
	}
	if ds.Name == "" || !validText(ds.Name, 240, false) {
		return DbBiDatasource{}, rpc.Error("BAD_PARAMS", "BI 数据源名称无效")
	}
	if !ValidDbBiSourceType(ds.SourceType) {
		return DbBiDatasource{}, rpc.Error("BAD_PARAMS", "BI 数据源类型无效，仅支持 db_query/db_table/local_file")
	}
	if ds.ConnectionID != "" && !validID(ds.ConnectionID) {
		return DbBiDatasource{}, rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
	}

	querySpecStr, err := validateSpecJSONNoSecrets(ds.QuerySpecJSON, '{', "{}", maxDbProfileSpecBytes, "数据源 querySpecJson")
	if err != nil {
		return DbBiDatasource{}, err
	}
	fieldsStr, err := validateSpecJSONNoSecrets(ds.FieldsJSON, '[', "[]", maxDbProfileSpecBytes, "数据源 fieldsJson")
	if err != nil {
		return DbBiDatasource{}, err
	}
	ds.QuerySpecJSON = querySpecStr
	ds.FieldsJSON = fieldsStr

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbBiDatasource{}, err
	}
	defer tx.Rollback()

	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_bi_workspaces WHERE id=?`, ds.WorkspaceID).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
		return DbBiDatasource{}, rpc.Error("DB_NOT_FOUND", "指定的 BI 工作区不存在")
	} else if err != nil {
		return DbBiDatasource{}, err
	}
	if ds.ConnectionID != "" {
		if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_connections WHERE id=?`, ds.ConnectionID).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
			return DbBiDatasource{}, rpc.Error("DB_NOT_FOUND", "指定的数据库连接不存在")
		} else if err != nil {
			return DbBiDatasource{}, err
		}
	}

	ts := nowUTC()
	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_bi_datasources WHERE id=?`, ds.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbBiDatasource{}, err
	}
	if existingCreated != "" {
		ds.CreatedAt = existingCreated
	} else {
		ds.CreatedAt = ts
	}
	ds.UpdatedAt = ts

	res, err := tx.ExecContext(ctx, `INSERT INTO db_bi_datasources (`+dbBiDatasourceColumns+`) VALUES (?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id=excluded.workspace_id,
			name=excluded.name,
			source_type=excluded.source_type,
			connection_id=excluded.connection_id,
			query_spec_json=excluded.query_spec_json,
			fields_json=excluded.fields_json,
			updated_at=excluded.updated_at`,
		ds.ID, ds.WorkspaceID, ds.Name, ds.SourceType, nullableString(ds.ConnectionID),
		ds.QuerySpecJSON, ds.FieldsJSON, ds.CreatedAt, ds.UpdatedAt)
	if err := requireOne(res, err); err != nil {
		return DbBiDatasource{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbBiDatasource{}, err
	}
	return ds, nil
}

// DeleteDbBiDatasource deletes a BI datasource by ID and reports whether a row was removed.
func (s *Store) DeleteDbBiDatasource(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "BI 数据源 ID 无效")
	}
	res, err := s.DB.ExecContext(ctx, `DELETE FROM db_bi_datasources WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// --- db_bi_dashboards ---

// DbBiDashboard stores a BI dashboard definition (layout, charts, and global filters).
type DbBiDashboard struct {
	ID          string `json:"id"`
	WorkspaceID string `json:"workspaceId"`
	Name        string `json:"name"`
	LayoutJSON  string `json:"layoutJson"`
	ChartsJSON  string `json:"chartsJson"`
	FiltersJSON string `json:"filtersJson"`
	CreatedAt   string `json:"createdAt"`
	UpdatedAt   string `json:"updatedAt"`
}

const dbBiDashboardColumns = `id, workspace_id, name, layout_json, charts_json, filters_json, created_at, updated_at`

func scanDbBiDashboard(row scanner) (DbBiDashboard, error) {
	var d DbBiDashboard
	err := row.Scan(
		&d.ID, &d.WorkspaceID, &d.Name, &d.LayoutJSON,
		&d.ChartsJSON, &d.FiltersJSON, &d.CreatedAt, &d.UpdatedAt,
	)
	return d, err
}

// ListDbBiDashboards lists BI dashboards, optionally filtered by workspaceID.
func (s *Store) ListDbBiDashboards(ctx context.Context, workspaceID string) ([]DbBiDashboard, error) {
	workspaceID = strings.TrimSpace(workspaceID)
	var (
		rows *sql.Rows
		err  error
	)
	if workspaceID != "" {
		if !validID(workspaceID) {
			return nil, rpc.Error("BAD_PARAMS", "BI 工作区 ID 无效")
		}
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbBiDashboardColumns+` FROM db_bi_dashboards WHERE workspace_id=? ORDER BY updated_at DESC, name COLLATE NOCASE, id`,
			workspaceID)
	} else {
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbBiDashboardColumns+` FROM db_bi_dashboards ORDER BY updated_at DESC, name COLLATE NOCASE, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbBiDashboard{}
	for rows.Next() {
		d, err := scanDbBiDashboard(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// GetDbBiDashboard returns a single BI dashboard by ID.
func (s *Store) GetDbBiDashboard(ctx context.Context, id string) (DbBiDashboard, error) {
	if !validID(id) {
		return DbBiDashboard{}, rpc.Error("BAD_PARAMS", "BI 仪表板 ID 无效")
	}
	d, err := scanDbBiDashboard(s.DB.QueryRowContext(ctx, `SELECT `+dbBiDashboardColumns+` FROM db_bi_dashboards WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbBiDashboard{}, rpc.Error("DB_NOT_FOUND", "BI 仪表板不存在或已删除")
	}
	return d, err
}

// SaveDbBiDashboard creates or updates a BI dashboard inside an existing workspace.
func (s *Store) SaveDbBiDashboard(ctx context.Context, d DbBiDashboard) (DbBiDashboard, error) {
	if d.ID == "" {
		d.ID = rpc.ID()
	}
	d.WorkspaceID = strings.TrimSpace(d.WorkspaceID)
	d.Name = strings.TrimSpace(d.Name)

	if !validID(d.ID) {
		return DbBiDashboard{}, rpc.Error("BAD_PARAMS", "BI 仪表板 ID 无效")
	}
	if !validID(d.WorkspaceID) {
		return DbBiDashboard{}, rpc.Error("BAD_PARAMS", "BI 工作区 ID 无效")
	}
	if d.Name == "" || !validText(d.Name, 240, false) {
		return DbBiDashboard{}, rpc.Error("BAD_PARAMS", "BI 仪表板名称无效")
	}

	layoutStr, err := validateJSONContainer(d.LayoutJSON, 0, "{}", maxDbBiDashboardJSONBytes, "仪表板 layoutJson")
	if err != nil {
		return DbBiDashboard{}, err
	}
	chartsStr, err := validateJSONContainer(d.ChartsJSON, '[', "[]", maxDbBiDashboardJSONBytes, "仪表板 chartsJson")
	if err != nil {
		return DbBiDashboard{}, err
	}
	filtersStr, err := validateJSONContainer(d.FiltersJSON, '[', "[]", maxDbBiDashboardJSONBytes, "仪表板 filtersJson")
	if err != nil {
		return DbBiDashboard{}, err
	}
	d.LayoutJSON = layoutStr
	d.ChartsJSON = chartsStr
	d.FiltersJSON = filtersStr

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbBiDashboard{}, err
	}
	defer tx.Rollback()

	var exists int
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_bi_workspaces WHERE id=?`, d.WorkspaceID).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
		return DbBiDashboard{}, rpc.Error("DB_NOT_FOUND", "指定的 BI 工作区不存在")
	} else if err != nil {
		return DbBiDashboard{}, err
	}

	ts := nowUTC()
	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_bi_dashboards WHERE id=?`, d.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbBiDashboard{}, err
	}
	if existingCreated != "" {
		d.CreatedAt = existingCreated
	} else {
		d.CreatedAt = ts
	}
	d.UpdatedAt = ts

	res, err := tx.ExecContext(ctx, `INSERT INTO db_bi_dashboards (`+dbBiDashboardColumns+`) VALUES (?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
			workspace_id=excluded.workspace_id,
			name=excluded.name,
			layout_json=excluded.layout_json,
			charts_json=excluded.charts_json,
			filters_json=excluded.filters_json,
			updated_at=excluded.updated_at`,
		d.ID, d.WorkspaceID, d.Name, d.LayoutJSON, d.ChartsJSON, d.FiltersJSON, d.CreatedAt, d.UpdatedAt)
	if err := requireOne(res, err); err != nil {
		return DbBiDashboard{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbBiDashboard{}, err
	}
	return d, nil
}

// DeleteDbBiDashboard deletes a BI dashboard by ID and reports whether a row was removed.
func (s *Store) DeleteDbBiDashboard(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "BI 仪表板 ID 无效")
	}
	res, err := s.DB.ExecContext(ctx, `DELETE FROM db_bi_dashboards WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// --- db_automation_batches ---

var (
	reNotifyQuerySecret = regexp.MustCompile(`(?i)[?&#](?:access[_-]?token|auth[_-]?token|api[_-]?token|bot[_-]?token|webhook[_-]?token|private[_-]?token|session[_-]?token|token|key|api[_-]?key|apikey|access[_-]?key|secret|secret[_-]?key|sign|signature|sig|auth|authorization|password|passwd|pwd|pass|credential)=[^&#\s]+`)
	reNotifyFeishuHook  = regexp.MustCompile(`(?i)https?://[^/\s]+/open-apis/bot/v\d+/hook/[^/?#\s]+`)
	reNotifySlackHook   = regexp.MustCompile(`(?i)https?://hooks\.slack\.com/services/[^/?#\s]+/[^/?#\s]+/[^/?#\s]+`)
	reNotifyDiscordHook = regexp.MustCompile(`(?i)https?://(?:[\w.-]+\.)?discord(?:app)?\.com/api(?:/v\d+)?/webhooks/\d+/[^/?#\s]+`)
	reNotifyTelegramBot = regexp.MustCompile(`(?i)https?://api\.telegram\.org/bot\d+:[^/?#\s]+`)
	reNotifyDingSign    = regexp.MustCompile(`\bSEC[0-9a-fA-F]{32,}\b`)
)

var forbiddenNotifyKeyWords = map[string]struct{}{
	"sign":      {},
	"signature": {},
	"sig":       {},
}

var notifyKeyQualifiers = map[string]struct{}{
	"webhook":  {},
	"bot":      {},
	"wecom":    {},
	"dingtalk": {},
	"feishu":   {},
	"lark":     {},
	"slack":    {},
	"smtp":     {},
	"notify":   {},
	"sign":     {},
}

func isForbiddenNotifySecretKey(key string) bool {
	words, compact := splitIdentifierWords(key)
	if len(words) == 0 {
		return false
	}
	hasKeyWord := false
	hasNotifyQualifier := false
	for _, w := range words {
		if _, banned := forbiddenNotifyKeyWords[w]; banned {
			return true
		}
		if w == "key" || w == "keys" {
			hasKeyWord = true
		}
		if _, q := notifyKeyQualifiers[w]; q {
			hasNotifyQualifier = true
		}
	}
	if hasKeyWord && hasNotifyQualifier {
		return true
	}
	for _, sub := range []string{"webhookkey", "wecomkey", "botkey", "signkey", "webhooktoken", "bottoken", "webhooksign"} {
		if strings.Contains(compact, sub) {
			return true
		}
	}
	return false
}

func isForbiddenNotifyQueryParam(key string) bool {
	if isForbiddenProfileSecretKey(key) || isForbiddenNotifySecretKey(key) {
		return true
	}
	lower := strings.ToLower(strings.TrimSpace(key))
	return lower == "key" || lower == "sig" || lower == "sign" || lower == "signature"
}

func hasNonEmptyQueryValue(values []string) bool {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return true
		}
	}
	return false
}

func containsNotifyWebhookSecretPattern(val string) bool {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return false
	}
	if reNotifyQuerySecret.MatchString(trimmed) ||
		reNotifyFeishuHook.MatchString(trimmed) ||
		reNotifySlackHook.MatchString(trimmed) ||
		reNotifyDiscordHook.MatchString(trimmed) ||
		reNotifyTelegramBot.MatchString(trimmed) ||
		reNotifyDingSign.MatchString(trimmed) {
		return true
	}
	if strings.Contains(trimmed, "://") {
		if u, err := url.Parse(trimmed); err == nil && u != nil {
			if u.User != nil {
				return true
			}
			for k, vals := range u.Query() {
				if isForbiddenNotifyQueryParam(k) && hasNonEmptyQueryValue(vals) {
					return true
				}
			}
			if strings.Contains(u.Fragment, "=") {
				if frag, err := url.ParseQuery(u.Fragment); err == nil {
					for k, vals := range frag {
						if isForbiddenNotifyQueryParam(k) && hasNonEmptyQueryValue(vals) {
							return true
						}
					}
				}
			}
		}
	}
	return false
}

func isAllowedNotifyBoolOnlyKey(key string) bool {
	return key == "hasNotifySecret"
}

func validateAutomationNotifyJSON(raw string) (string, error) {
	return validateJSONNoSecretsWithChecks(
		raw,
		'{',
		"{}",
		maxDbProfileSpecBytes,
		"告警通知配置 notifyJson",
		isForbiddenNotifySecretKey,
		containsNotifyWebhookSecretPattern,
		isAllowedNotifyBoolOnlyKey,
	)
}

// DbAutomationBatch stores an ordered automation batch definition.
// NotifySecretRef stays strictly internal and is never serialized to JSON.
type DbAutomationBatch struct {
	ID              string `json:"id"`
	Name            string `json:"name"`
	Description     string `json:"description"`
	StepsJSON       string `json:"stepsJson"`
	OnError         string `json:"onError"`
	NotifyJSON      string `json:"notifyJson"`
	NotifySecretRef string `json:"-"`
	HasNotifySecret bool   `json:"hasNotifySecret"`
	CreatedAt       string `json:"createdAt"`
	UpdatedAt       string `json:"updatedAt"`
}

const dbAutomationBatchColumns = `id, name, description, steps_json, on_error, notify_json, notify_secret_ref, created_at, updated_at`

func scanDbAutomationBatch(row scanner) (DbAutomationBatch, error) {
	var b DbAutomationBatch
	err := row.Scan(
		&b.ID, &b.Name, &b.Description, &b.StepsJSON, &b.OnError,
		&b.NotifyJSON, &b.NotifySecretRef, &b.CreatedAt, &b.UpdatedAt,
	)
	return b, err
}

// ListDbAutomationBatches lists all automation batches with live HasNotifySecret flags.
func (s *Store) ListDbAutomationBatches(ctx context.Context) ([]DbAutomationBatch, error) {
	if err := acquire(ctx, s.secretGate); err != nil {
		return nil, err
	}
	defer func() { <-s.secretGate }()

	rows, err := s.DB.QueryContext(ctx,
		`SELECT `+dbAutomationBatchColumns+` FROM db_automation_batches ORDER BY updated_at DESC, name COLLATE NOCASE, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []DbAutomationBatch{}
	for rows.Next() {
		b, err := scanDbAutomationBatch(rows)
		if err != nil {
			return nil, err
		}
		items = append(items, b)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range items {
		items[i].HasNotifySecret = s.hasSecretLocked(items[i].NotifySecretRef)
	}
	return items, nil
}

// GetDbAutomationBatch returns a single automation batch by ID with HasNotifySecret populated.
func (s *Store) GetDbAutomationBatch(ctx context.Context, id string) (DbAutomationBatch, error) {
	if !validID(id) {
		return DbAutomationBatch{}, rpc.Error("BAD_PARAMS", "自动化批处理 ID 无效")
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return DbAutomationBatch{}, err
	}
	defer func() { <-s.secretGate }()

	b, err := scanDbAutomationBatch(s.DB.QueryRowContext(ctx,
		`SELECT `+dbAutomationBatchColumns+` FROM db_automation_batches WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbAutomationBatch{}, rpc.Error("DB_NOT_FOUND", "自动化批处理不存在或已删除")
	}
	if err != nil {
		return DbAutomationBatch{}, err
	}
	b.HasNotifySecret = s.hasSecretLocked(b.NotifySecretRef)
	return b, nil
}

// SaveDbAutomationBatch creates or updates an automation batch, atomically binding/unbinding
// notify_secret_ref via secret_refs and rejecting plaintext secrets or webhook tokens in notifyJson.
func (s *Store) SaveDbAutomationBatch(ctx context.Context, b DbAutomationBatch, notifySecret SecretPatch) (DbAutomationBatch, error) {
	if b.ID == "" {
		b.ID = rpc.ID()
	}
	b.Name = strings.TrimSpace(b.Name)
	b.Description = strings.TrimSpace(b.Description)
	b.OnError = strings.ToLower(strings.TrimSpace(b.OnError))
	if b.OnError == "" {
		b.OnError = DbAutomationOnErrorStop
	}

	if !validID(b.ID) {
		return DbAutomationBatch{}, rpc.Error("BAD_PARAMS", "自动化批处理 ID 无效")
	}
	if b.Name == "" || !validText(b.Name, 240, false) {
		return DbAutomationBatch{}, rpc.Error("BAD_PARAMS", "自动化批处理名称无效")
	}
	if !validText(b.Description, 2048, true) {
		return DbAutomationBatch{}, rpc.Error("BAD_PARAMS", "自动化批处理描述无效")
	}
	if !ValidDbAutomationOnError(b.OnError) {
		return DbAutomationBatch{}, rpc.Error("BAD_PARAMS", "批处理失败策略无效，仅支持 stop/continue")
	}

	stepsStr, err := validateSpecJSONNoSecrets(b.StepsJSON, '[', "[]", maxDbAutomationStepsBytes, "批处理步骤 stepsJson")
	if err != nil {
		return DbAutomationBatch{}, err
	}
	notifyStr, err := validateAutomationNotifyJSON(b.NotifyJSON)
	if err != nil {
		return DbAutomationBatch{}, err
	}
	b.StepsJSON = stepsStr
	b.NotifyJSON = notifyStr

	if err := acquire(ctx, s.secretGate); err != nil {
		return DbAutomationBatch{}, err
	}
	defer func() { <-s.secretGate }()
	defer s.collectSecrets(ctx)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbAutomationBatch{}, err
	}
	defer tx.Rollback()

	var existingCreated, oldSecretRef string
	err = tx.QueryRowContext(ctx,
		`SELECT created_at, notify_secret_ref FROM db_automation_batches WHERE id=?`, b.ID).Scan(&existingCreated, &oldSecretRef)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbAutomationBatch{}, err
	}

	newSecretRef, clearSess, err := s.applySecretPatchTx(
		tx, SecretOwnerDbAutomationBatch, b.ID, SecretSlotNotifySecret, oldSecretRef, notifySecret,
	)
	if err != nil {
		return DbAutomationBatch{}, err
	}
	b.NotifySecretRef = newSecretRef

	ts := nowUTC()
	if existingCreated != "" {
		b.CreatedAt = existingCreated
	} else {
		b.CreatedAt = ts
	}
	b.UpdatedAt = ts

	res, err := tx.ExecContext(ctx, `INSERT INTO db_automation_batches (`+dbAutomationBatchColumns+`) VALUES (?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
			name=excluded.name,
			description=excluded.description,
			steps_json=excluded.steps_json,
			on_error=excluded.on_error,
			notify_json=excluded.notify_json,
			notify_secret_ref=excluded.notify_secret_ref,
			updated_at=excluded.updated_at`,
		b.ID, b.Name, b.Description, b.StepsJSON, b.OnError, b.NotifyJSON, b.NotifySecretRef, b.CreatedAt, b.UpdatedAt)
	if err := requireOne(res, err); err != nil {
		return DbAutomationBatch{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbAutomationBatch{}, err
	}
	if clearSess {
		s.ClearSessionSecretSlot(SecretOwnerDbAutomationBatch, b.ID, SecretSlotNotifySecret)
	}
	b.HasNotifySecret = s.hasSecretLocked(b.NotifySecretRef)
	return b, nil
}

// DeleteDbAutomationBatch deletes an automation batch (cascading its schedules),
// unbinds any owned notify_secret_ref via UnbindOwnerSecretsTx, and triggers vault GC.
func (s *Store) DeleteDbAutomationBatch(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "自动化批处理 ID 无效")
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return false, err
	}
	defer func() { <-s.secretGate }()
	defer s.collectSecrets(ctx)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()

	res, err := tx.ExecContext(ctx, `DELETE FROM db_automation_batches WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	if _, err := s.UnbindOwnerSecretsTx(tx, SecretOwnerDbAutomationBatch, id); err != nil {
		return false, err
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	s.ClearSessionSecrets(SecretOwnerDbAutomationBatch, id)
	return n > 0, nil
}

// --- db_automation_schedules ---

// DbAutomationSchedule stores a recurring cron schedule targeting an automation batch.
type DbAutomationSchedule struct {
	ID         string `json:"id"`
	BatchID    string `json:"batchId"`
	Name       string `json:"name"`
	CronExpr   string `json:"cronExpr"`
	Timezone   string `json:"timezone,omitempty"`
	Enabled    bool   `json:"enabled"`
	LastRunAt  string `json:"lastRunAt,omitempty"`
	NextRunAt  string `json:"nextRunAt,omitempty"`
	LastStatus string `json:"lastStatus,omitempty"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
}

const dbAutomationScheduleColumns = `id, batch_id, name, cron_expr, timezone, enabled, last_run_at, next_run_at, last_status, created_at, updated_at`

func scanDbAutomationSchedule(row scanner) (DbAutomationSchedule, error) {
	var sched DbAutomationSchedule
	var enabled int
	err := row.Scan(
		&sched.ID, &sched.BatchID, &sched.Name, &sched.CronExpr, &sched.Timezone,
		&enabled, &sched.LastRunAt, &sched.NextRunAt, &sched.LastStatus,
		&sched.CreatedAt, &sched.UpdatedAt,
	)
	sched.Enabled = enabled != 0
	return sched, err
}

// ListDbAutomationSchedules lists automation schedules, optionally filtered by batchID.
func (s *Store) ListDbAutomationSchedules(ctx context.Context, batchID string) ([]DbAutomationSchedule, error) {
	batchID = strings.TrimSpace(batchID)
	var (
		rows *sql.Rows
		err  error
	)
	if batchID != "" {
		if !validID(batchID) {
			return nil, rpc.Error("BAD_PARAMS", "自动化批处理 ID 无效")
		}
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbAutomationScheduleColumns+` FROM db_automation_schedules WHERE batch_id=? ORDER BY updated_at DESC, name COLLATE NOCASE, id`,
			batchID)
	} else {
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbAutomationScheduleColumns+` FROM db_automation_schedules ORDER BY updated_at DESC, name COLLATE NOCASE, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbAutomationSchedule{}
	for rows.Next() {
		sched, err := scanDbAutomationSchedule(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, sched)
	}
	return out, rows.Err()
}

// GetDbAutomationSchedule returns a single automation schedule by ID.
func (s *Store) GetDbAutomationSchedule(ctx context.Context, id string) (DbAutomationSchedule, error) {
	if !validID(id) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "定时计划 ID 无效")
	}
	sched, err := scanDbAutomationSchedule(s.DB.QueryRowContext(ctx,
		`SELECT `+dbAutomationScheduleColumns+` FROM db_automation_schedules WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbAutomationSchedule{}, rpc.Error("DB_NOT_FOUND", "定时计划不存在或已删除")
	}
	return sched, err
}

// SaveDbAutomationSchedule creates or updates a cron schedule for an existing automation batch.
func (s *Store) SaveDbAutomationSchedule(ctx context.Context, sched DbAutomationSchedule) (DbAutomationSchedule, error) {
	if sched.ID == "" {
		sched.ID = rpc.ID()
	}
	sched.BatchID = strings.TrimSpace(sched.BatchID)
	sched.Name = strings.TrimSpace(sched.Name)
	sched.CronExpr = strings.TrimSpace(sched.CronExpr)
	sched.Timezone = strings.TrimSpace(sched.Timezone)
	sched.LastRunAt = strings.TrimSpace(sched.LastRunAt)
	sched.NextRunAt = strings.TrimSpace(sched.NextRunAt)
	sched.LastStatus = strings.TrimSpace(sched.LastStatus)

	if !validID(sched.ID) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "定时计划 ID 无效")
	}
	if !validID(sched.BatchID) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "自动化批处理 ID 无效")
	}
	if sched.Name == "" || !validText(sched.Name, 240, false) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "定时计划名称无效")
	}
	if sched.CronExpr == "" || !validText(sched.CronExpr, 128, false) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "Cron 表达式不能为空或包含非法字符")
	}
	if !validText(sched.Timezone, 128, false) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "时区标识无效")
	}
	if !validText(sched.LastRunAt, 64, false) || !validText(sched.NextRunAt, 64, false) || !validText(sched.LastStatus, 64, false) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "定时计划运行元信息无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbAutomationSchedule{}, err
	}
	defer tx.Rollback()

	var batchExists int
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_automation_batches WHERE id=?`, sched.BatchID).Scan(&batchExists); errors.Is(err, sql.ErrNoRows) {
		return DbAutomationSchedule{}, rpc.Error("DB_NOT_FOUND", "指定的自动化批处理不存在")
	} else if err != nil {
		return DbAutomationSchedule{}, err
	}

	ts := nowUTC()
	var existingCreated, existingLastRun, existingLastStatus string
	err = tx.QueryRowContext(ctx,
		`SELECT created_at, last_run_at, last_status FROM db_automation_schedules WHERE id=?`,
		sched.ID).Scan(&existingCreated, &existingLastRun, &existingLastStatus)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbAutomationSchedule{}, err
	}
	if existingCreated != "" {
		sched.CreatedAt = existingCreated
		if sched.LastRunAt == "" {
			sched.LastRunAt = existingLastRun
		}
		if sched.LastStatus == "" {
			sched.LastStatus = existingLastStatus
		}
	} else {
		sched.CreatedAt = ts
	}
	sched.UpdatedAt = ts

	res, err := tx.ExecContext(ctx, `INSERT INTO db_automation_schedules (`+dbAutomationScheduleColumns+`) VALUES (?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
			batch_id=excluded.batch_id,
			name=excluded.name,
			cron_expr=excluded.cron_expr,
			timezone=excluded.timezone,
			enabled=excluded.enabled,
			last_run_at=excluded.last_run_at,
			next_run_at=excluded.next_run_at,
			last_status=excluded.last_status,
			updated_at=excluded.updated_at`,
		sched.ID, sched.BatchID, sched.Name, sched.CronExpr, sched.Timezone,
		boolToInt(sched.Enabled), sched.LastRunAt, sched.NextRunAt, sched.LastStatus,
		sched.CreatedAt, sched.UpdatedAt)
	if err := requireOne(res, err); err != nil {
		return DbAutomationSchedule{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbAutomationSchedule{}, err
	}
	return sched, nil
}

// ToggleDbAutomationSchedule enables or disables a schedule and updates its nextRunAt timestamp.
func (s *Store) ToggleDbAutomationSchedule(ctx context.Context, id string, enabled bool, nextRunAt string) (DbAutomationSchedule, error) {
	if !validID(id) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "定时计划 ID 无效")
	}
	nextRunAt = strings.TrimSpace(nextRunAt)
	if !validText(nextRunAt, 64, false) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "下次执行时间格式无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbAutomationSchedule{}, err
	}
	defer tx.Rollback()

	ts := nowUTC()
	res, err := tx.ExecContext(ctx,
		`UPDATE db_automation_schedules SET enabled=?, next_run_at=?, updated_at=? WHERE id=?`,
		boolToInt(enabled), nextRunAt, ts, id)
	if err != nil {
		return DbAutomationSchedule{}, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return DbAutomationSchedule{}, err
	}
	if n == 0 {
		return DbAutomationSchedule{}, rpc.Error("DB_NOT_FOUND", "定时计划不存在或已删除")
	}

	sched, err := scanDbAutomationSchedule(tx.QueryRowContext(ctx,
		`SELECT `+dbAutomationScheduleColumns+` FROM db_automation_schedules WHERE id=?`, id))
	if err != nil {
		return DbAutomationSchedule{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbAutomationSchedule{}, err
	}
	return sched, nil
}

// UpdateDbAutomationScheduleRunMeta updates last_run_at, next_run_at, and last_status for a schedule.
// Empty lastRunAt or lastStatus preserves the previously stored value, while nextRunAt is written as supplied.
func (s *Store) UpdateDbAutomationScheduleRunMeta(ctx context.Context, id, lastRunAt, nextRunAt, lastStatus string) (DbAutomationSchedule, error) {
	if !validID(id) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "定时计划 ID 无效")
	}
	lastRunAt = strings.TrimSpace(lastRunAt)
	nextRunAt = strings.TrimSpace(nextRunAt)
	lastStatus = strings.TrimSpace(lastStatus)
	if !validText(lastRunAt, 64, false) || !validText(nextRunAt, 64, false) || !validText(lastStatus, 64, false) {
		return DbAutomationSchedule{}, rpc.Error("BAD_PARAMS", "定时计划运行元信息无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbAutomationSchedule{}, err
	}
	defer tx.Rollback()

	cur, err := scanDbAutomationSchedule(tx.QueryRowContext(ctx,
		`SELECT `+dbAutomationScheduleColumns+` FROM db_automation_schedules WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbAutomationSchedule{}, rpc.Error("DB_NOT_FOUND", "定时计划不存在或已删除")
	}
	if err != nil {
		return DbAutomationSchedule{}, err
	}

	if lastRunAt != "" {
		cur.LastRunAt = lastRunAt
	}
	cur.NextRunAt = nextRunAt
	if lastStatus != "" {
		cur.LastStatus = lastStatus
	}
	cur.UpdatedAt = nowUTC()

	res, err := tx.ExecContext(ctx,
		`UPDATE db_automation_schedules SET last_run_at=?, next_run_at=?, last_status=?, updated_at=? WHERE id=?`,
		cur.LastRunAt, cur.NextRunAt, cur.LastStatus, cur.UpdatedAt, id)
	if err := requireOne(res, err); err != nil {
		return DbAutomationSchedule{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbAutomationSchedule{}, err
	}
	return cur, nil
}

// DeleteDbAutomationSchedule deletes a schedule by ID and reports whether a row was removed.
func (s *Store) DeleteDbAutomationSchedule(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "定时计划 ID 无效")
	}
	res, err := s.DB.ExecContext(ctx, `DELETE FROM db_automation_schedules WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// --- db_automation_runs ---

// DbAutomationRun records a single execution of an automation batch (manual or scheduled).
type DbAutomationRun struct {
	ID              string `json:"id"`
	ScheduleID      string `json:"scheduleId,omitempty"`
	BatchID         string `json:"batchId"`
	TriggerType     string `json:"triggerType"`
	State           string `json:"state"`
	StepResultsJSON string `json:"stepResultsJson"`
	StartedAt       string `json:"startedAt"`
	EndedAt         string `json:"endedAt,omitempty"`
}

const dbAutomationRunColumns = `id, schedule_id, batch_id, trigger_type, state, step_results_json, started_at, ended_at`

func scanDbAutomationRun(row scanner) (DbAutomationRun, error) {
	var r DbAutomationRun
	var schedID sql.NullString
	err := row.Scan(
		&r.ID, &schedID, &r.BatchID, &r.TriggerType,
		&r.State, &r.StepResultsJSON, &r.StartedAt, &r.EndedAt,
	)
	if err != nil {
		return DbAutomationRun{}, err
	}
	if schedID.Valid {
		r.ScheduleID = schedID.String
	}
	return r, nil
}

// CreateDbAutomationRun inserts a new automation run record and trims older records
// within the same transaction so the table retains at most MaxDbAutomationRuns (200) rows.
func (s *Store) CreateDbAutomationRun(ctx context.Context, r DbAutomationRun) (DbAutomationRun, error) {
	if r.ID == "" {
		r.ID = rpc.ID()
	}
	r.ScheduleID = strings.TrimSpace(r.ScheduleID)
	r.BatchID = strings.TrimSpace(r.BatchID)
	r.TriggerType = strings.ToLower(strings.TrimSpace(r.TriggerType))
	r.State = strings.ToLower(strings.TrimSpace(r.State))
	if r.State == "" {
		r.State = DbAutomationRunStateRunning
	}
	r.StartedAt = strings.TrimSpace(r.StartedAt)
	if r.StartedAt == "" {
		r.StartedAt = nowUTC()
	}
	r.EndedAt = strings.TrimSpace(r.EndedAt)
	if !IsDbAutomationRunActiveState(r.State) && r.EndedAt == "" {
		r.EndedAt = r.StartedAt
	}

	if !validID(r.ID) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化运行记录 ID 无效")
	}
	if r.ScheduleID != "" && !validID(r.ScheduleID) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "定时计划 ID 无效")
	}
	if !validID(r.BatchID) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化批处理 ID 无效")
	}
	if !ValidDbAutomationTriggerType(r.TriggerType) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "触发类型无效，仅支持 manual/schedule")
	}
	if !ValidDbAutomationRunState(r.State) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化运行状态无效")
	}
	if !validText(r.StartedAt, 64, false) || !validText(r.EndedAt, 64, false) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化运行时间格式无效")
	}

	stepResultsStr, err := validateJSONContainer(r.StepResultsJSON, '[', "[]", maxDbAutomationResultBytes, "运行结果 stepResultsJson")
	if err != nil {
		return DbAutomationRun{}, err
	}
	r.StepResultsJSON = stepResultsStr

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbAutomationRun{}, err
	}
	defer tx.Rollback()

	if r.ScheduleID != "" {
		var schedExists int
		if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_automation_schedules WHERE id=?`, r.ScheduleID).Scan(&schedExists); errors.Is(err, sql.ErrNoRows) {
			return DbAutomationRun{}, rpc.Error("DB_NOT_FOUND", "指定的定时计划不存在")
		} else if err != nil {
			return DbAutomationRun{}, err
		}
	}

	res, err := tx.ExecContext(ctx, `INSERT INTO db_automation_runs (`+dbAutomationRunColumns+`) VALUES (?,?,?,?,?,?,?,?)`,
		r.ID, nullableString(r.ScheduleID), r.BatchID, r.TriggerType,
		r.State, r.StepResultsJSON, r.StartedAt, r.EndedAt)
	if err := requireOne(res, err); err != nil {
		return DbAutomationRun{}, err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM db_automation_runs WHERE id IN (
		SELECT id FROM db_automation_runs ORDER BY started_at DESC, rowid DESC LIMIT -1 OFFSET ?
	)`, MaxDbAutomationRuns); err != nil {
		return DbAutomationRun{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbAutomationRun{}, err
	}
	return r, nil
}

// GetDbAutomationRun returns a single automation run record by ID.
func (s *Store) GetDbAutomationRun(ctx context.Context, id string) (DbAutomationRun, error) {
	if !validID(id) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化运行记录 ID 无效")
	}
	r, err := scanDbAutomationRun(s.DB.QueryRowContext(ctx,
		`SELECT `+dbAutomationRunColumns+` FROM db_automation_runs WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbAutomationRun{}, rpc.Error("DB_NOT_FOUND", "自动化运行记录不存在或已删除")
	}
	return r, err
}

// UpdateDbAutomationRun updates state, stepResultsJson (preserved when empty), and endedAt
// for an existing automation run record.
func (s *Store) UpdateDbAutomationRun(ctx context.Context, id, runState, stepResultsJSON, endedAt string) (DbAutomationRun, error) {
	if !validID(id) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化运行记录 ID 无效")
	}
	runState = strings.ToLower(strings.TrimSpace(runState))
	if !ValidDbAutomationRunState(runState) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化运行状态无效")
	}
	endedAt = strings.TrimSpace(endedAt)
	if !validText(endedAt, 64, false) {
		return DbAutomationRun{}, rpc.Error("BAD_PARAMS", "自动化运行结束时间格式无效")
	}

	trimmedResults := strings.TrimSpace(stepResultsJSON)
	if trimmedResults != "" {
		var err error
		trimmedResults, err = validateJSONContainer(trimmedResults, '[', "[]", maxDbAutomationResultBytes, "运行结果 stepResultsJson")
		if err != nil {
			return DbAutomationRun{}, err
		}
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbAutomationRun{}, err
	}
	defer tx.Rollback()

	cur, err := scanDbAutomationRun(tx.QueryRowContext(ctx,
		`SELECT `+dbAutomationRunColumns+` FROM db_automation_runs WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbAutomationRun{}, rpc.Error("DB_NOT_FOUND", "自动化运行记录不存在或已删除")
	}
	if err != nil {
		return DbAutomationRun{}, err
	}

	cur.State = runState
	if trimmedResults != "" {
		cur.StepResultsJSON = trimmedResults
	}
	if endedAt != "" {
		cur.EndedAt = endedAt
	} else if !IsDbAutomationRunActiveState(runState) && cur.EndedAt == "" {
		cur.EndedAt = nowUTC()
	}

	res, err := tx.ExecContext(ctx,
		`UPDATE db_automation_runs SET state=?, step_results_json=?, ended_at=? WHERE id=?`,
		cur.State, cur.StepResultsJSON, cur.EndedAt, id)
	if err := requireOne(res, err); err != nil {
		return DbAutomationRun{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbAutomationRun{}, err
	}
	return cur, nil
}

// ListDbAutomationRuns lists recent automation runs optionally filtered by scheduleID and/or batchID.
func (s *Store) ListDbAutomationRuns(ctx context.Context, scheduleID, batchID string, limit int) ([]DbAutomationRun, error) {
	scheduleID = strings.TrimSpace(scheduleID)
	batchID = strings.TrimSpace(batchID)
	if scheduleID != "" && !validID(scheduleID) {
		return nil, rpc.Error("BAD_PARAMS", "定时计划 ID 无效")
	}
	if batchID != "" && !validID(batchID) {
		return nil, rpc.Error("BAD_PARAMS", "自动化批处理 ID 无效")
	}
	if limit == 0 {
		limit = 50
	}
	if limit < 0 || limit > MaxDbAutomationRuns {
		return nil, rpc.Error("BAD_PARAMS", "自动化运行记录分页参数无效")
	}

	var b strings.Builder
	b.WriteString(`SELECT ` + dbAutomationRunColumns + ` FROM db_automation_runs WHERE 1=1`)
	args := make([]any, 0, 3)
	if scheduleID != "" {
		b.WriteString(` AND schedule_id = ?`)
		args = append(args, scheduleID)
	}
	if batchID != "" {
		b.WriteString(` AND batch_id = ?`)
		args = append(args, batchID)
	}
	b.WriteString(` ORDER BY started_at DESC, rowid DESC LIMIT ?`)
	args = append(args, limit)

	rows, err := s.DB.QueryContext(ctx, b.String(), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbAutomationRun{}
	for rows.Next() {
		r, err := scanDbAutomationRun(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// InterruptRunningAutomationRuns transitions any active automation runs left over from
// before a core restart to interrupted with an end timestamp.
func (s *Store) InterruptRunningAutomationRuns(ctx context.Context) (int64, error) {
	ts := nowUTC()
	res, err := s.DB.ExecContext(ctx, `UPDATE db_automation_runs
		SET state = ?, ended_at = CASE WHEN ended_at = '' THEN ? ELSE ended_at END
		WHERE state IN (?,?,?)`,
		DbAutomationRunStateInterrupted, ts,
		DbAutomationRunStateQueued, DbAutomationRunStateRunning, DbAutomationRunStateCancelling)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}
