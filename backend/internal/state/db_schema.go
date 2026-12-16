package state

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const schemaV2 = `
CREATE TABLE secret_refs (
    ref TEXT PRIMARY KEY NOT NULL,
    owner_kind TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    slot TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE(owner_kind, owner_id, slot)
);
CREATE INDEX secret_refs_owner ON secret_refs(owner_kind, owner_id);

CREATE TABLE db_groups (
    id TEXT PRIMARY KEY NOT NULL,
    parent_id TEXT REFERENCES db_groups(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    color TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE db_ssh_tunnels (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    address TEXT NOT NULL,
    port INTEGER NOT NULL CHECK(port BETWEEN 1 AND 65535),
    username TEXT NOT NULL,
    auth TEXT NOT NULL CHECK(auth IN ('password','key')),
    fingerprint TEXT NOT NULL DEFAULT '',
    credential_ref TEXT NOT NULL DEFAULT '',
    last_seen TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE db_connections (
    id TEXT PRIMARY KEY NOT NULL,
    group_id TEXT REFERENCES db_groups(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    engine TEXT NOT NULL,
    dialect_variant TEXT NOT NULL DEFAULT '',
    color TEXT NOT NULL DEFAULT '',
    env_tag TEXT NOT NULL DEFAULT '' CHECK(env_tag IN ('','dev','test','staging','prod')),
    read_only INTEGER NOT NULL DEFAULT 0 CHECK(read_only IN (0,1)),
    safe_mode INTEGER NOT NULL DEFAULT 1 CHECK(safe_mode IN (0,1)),
    host TEXT NOT NULL DEFAULT '',
    port INTEGER NOT NULL DEFAULT 0 CHECK(port BETWEEN 0 AND 65535),
    database_name TEXT NOT NULL DEFAULT '',
    file_path TEXT NOT NULL DEFAULT '',
    remote_file_path TEXT NOT NULL DEFAULT '',
    username TEXT NOT NULL DEFAULT '',
    auth_mode TEXT NOT NULL DEFAULT '',
    password_ref TEXT NOT NULL DEFAULT '',
    transport_mode TEXT NOT NULL DEFAULT 'direct' CHECK(transport_mode IN ('direct','relaydock_host','standalone_ssh','http_tunnel')),
    ssh_host_id TEXT REFERENCES hosts(id) ON DELETE RESTRICT,
    ssh_tunnel_id TEXT REFERENCES db_ssh_tunnels(id) ON DELETE RESTRICT,
    tls_mode TEXT NOT NULL DEFAULT 'preferred' CHECK(tls_mode IN ('disabled','preferred','required','verify-ca','verify-full')),
    tls_config_json TEXT NOT NULL DEFAULT '',
    tls_key_pass_ref TEXT NOT NULL DEFAULT '',
    http_tunnel_url TEXT NOT NULL DEFAULT '',
    http_tunnel_config_json TEXT NOT NULL DEFAULT '',
    http_tunnel_auth_ref TEXT NOT NULL DEFAULT '',
    options_json TEXT NOT NULL DEFAULT '',
    source_host_id TEXT NOT NULL DEFAULT '',
    source_app_id TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    last_connected_at TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX db_connections_group ON db_connections(group_id);
CREATE INDEX db_connections_ssh_host ON db_connections(ssh_host_id);
CREATE INDEX db_connections_ssh_tunnel ON db_connections(ssh_tunnel_id);

CREATE TABLE db_saved_queries (
    id TEXT PRIMARY KEY NOT NULL,
    connection_id TEXT REFERENCES db_connections(id) ON DELETE SET NULL,
    database_name TEXT NOT NULL DEFAULT '',
    folder TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    engine TEXT NOT NULL DEFAULT '',
    sql_text TEXT NOT NULL,
    params_schema_json TEXT NOT NULL DEFAULT '',
    is_favorite INTEGER NOT NULL DEFAULT 0 CHECK(is_favorite IN (0,1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX db_saved_queries_conn ON db_saved_queries(connection_id, updated_at DESC);

CREATE TABLE db_query_snippets (
    id TEXT PRIMARY KEY NOT NULL,
    category TEXT NOT NULL DEFAULT '',
    title TEXT NOT NULL,
    engine TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    body TEXT NOT NULL,
    is_builtin INTEGER NOT NULL DEFAULT 0 CHECK(is_builtin IN (0,1)),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX db_query_snippets_engine ON db_query_snippets(engine, sort_order);

CREATE TABLE db_query_history (
    id TEXT PRIMARY KEY NOT NULL,
    connection_id TEXT NOT NULL DEFAULT '',
    connection_name TEXT NOT NULL DEFAULT '',
    engine TEXT NOT NULL DEFAULT '',
    database_name TEXT NOT NULL DEFAULT '',
    sql_preview TEXT NOT NULL,
    sql_hash TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL CHECK(status IN ('succeeded','failed','cancelled')),
    elapsed_ms INTEGER NOT NULL DEFAULT 0,
    affected_rows INTEGER NOT NULL DEFAULT 0,
    error_code TEXT NOT NULL DEFAULT '',
    error_summary TEXT NOT NULL DEFAULT '',
    executed_at TEXT NOT NULL
);
CREATE INDEX db_query_history_executed ON db_query_history(executed_at DESC);
CREATE INDEX db_query_history_conn_executed ON db_query_history(connection_id, executed_at DESC);

CREATE TABLE db_favorites (
    id TEXT PRIMARY KEY NOT NULL,
    connection_id TEXT NOT NULL REFERENCES db_connections(id) ON DELETE CASCADE,
    object_type TEXT NOT NULL,
    database_name TEXT NOT NULL DEFAULT '',
    schema_name TEXT NOT NULL DEFAULT '',
    object_name TEXT NOT NULL,
    alias TEXT NOT NULL DEFAULT '',
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX db_favorites_conn ON db_favorites(connection_id, sort_order);

CREATE TABLE db_profiles (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('import','export','transfer','schema_sync','data_sync','backup','data_gen','dump_sql')),
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    source_conn_id TEXT REFERENCES db_connections(id) ON DELETE SET NULL,
    target_conn_id TEXT REFERENCES db_connections(id) ON DELETE SET NULL,
    spec_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(kind, name_key)
);

CREATE TABLE db_jobs (
    id TEXT PRIMARY KEY NOT NULL,
    request_hash TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    profile_id TEXT NOT NULL DEFAULT '',
    schedule_id TEXT NOT NULL DEFAULT '',
    source_conn_id TEXT NOT NULL DEFAULT '',
    target_conn_id TEXT NOT NULL DEFAULT '',
    state TEXT NOT NULL,
    stage TEXT NOT NULL DEFAULT '',
    percent REAL NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT '',
    summary_json TEXT NOT NULL DEFAULT '',
    spec_json TEXT NOT NULL DEFAULT '',
    log_floor INTEGER NOT NULL DEFAULT 0,
    seq INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    ended_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX db_jobs_kind_state ON db_jobs(kind, state);
CREATE INDEX db_jobs_created ON db_jobs(created_at DESC);

CREATE TABLE db_job_logs (
    job_id TEXT NOT NULL REFERENCES db_jobs(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL,
    level TEXT NOT NULL DEFAULT 'info',
    text TEXT NOT NULL,
    at TEXT NOT NULL,
    PRIMARY KEY(job_id, seq)
);

CREATE TABLE db_backups (
    id TEXT PRIMARY KEY NOT NULL,
    connection_id TEXT NOT NULL REFERENCES db_connections(id) ON DELETE CASCADE,
    database_name TEXT NOT NULL DEFAULT '',
    job_id TEXT NOT NULL DEFAULT '',
    format TEXT NOT NULL DEFAULT '',
    storage_path TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    sha256 TEXT NOT NULL DEFAULT '',
    comment TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX db_backups_conn ON db_backups(connection_id, created_at DESC);

CREATE TABLE db_models (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    model_type TEXT NOT NULL CHECK(model_type IN ('conceptual','logical','physical')),
    target_engine TEXT NOT NULL DEFAULT '',
    target_version TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    schema_json TEXT NOT NULL DEFAULT '{}',
    diagram_json TEXT NOT NULL DEFAULT '{}',
    version_rev INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE db_bi_workspaces (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE db_bi_datasources (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES db_bi_workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    source_type TEXT NOT NULL CHECK(source_type IN ('db_query','db_table','local_file')),
    connection_id TEXT REFERENCES db_connections(id) ON DELETE SET NULL,
    query_spec_json TEXT NOT NULL DEFAULT '{}',
    fields_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX db_bi_datasources_ws ON db_bi_datasources(workspace_id);

CREATE TABLE db_bi_dashboards (
    id TEXT PRIMARY KEY NOT NULL,
    workspace_id TEXT NOT NULL REFERENCES db_bi_workspaces(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    layout_json TEXT NOT NULL DEFAULT '{}',
    charts_json TEXT NOT NULL DEFAULT '[]',
    filters_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX db_bi_dashboards_ws ON db_bi_dashboards(workspace_id);

CREATE TABLE db_automation_batches (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    steps_json TEXT NOT NULL DEFAULT '[]',
    on_error TEXT NOT NULL DEFAULT 'stop' CHECK(on_error IN ('stop','continue')),
    notify_json TEXT NOT NULL DEFAULT '{}',
    notify_secret_ref TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);

CREATE TABLE db_automation_schedules (
    id TEXT PRIMARY KEY NOT NULL,
    batch_id TEXT NOT NULL REFERENCES db_automation_batches(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    cron_expr TEXT NOT NULL,
    timezone TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
    last_run_at TEXT NOT NULL DEFAULT '',
    next_run_at TEXT NOT NULL DEFAULT '',
    last_status TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX db_automation_schedules_batch ON db_automation_schedules(batch_id);

CREATE TABLE db_automation_runs (
    id TEXT PRIMARY KEY NOT NULL,
    schedule_id TEXT REFERENCES db_automation_schedules(id) ON DELETE SET NULL,
    batch_id TEXT NOT NULL,
    trigger_type TEXT NOT NULL CHECK(trigger_type IN ('manual','schedule')),
    state TEXT NOT NULL,
    step_results_json TEXT NOT NULL DEFAULT '[]',
    started_at TEXT NOT NULL,
    ended_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX db_automation_runs_schedule ON db_automation_runs(schedule_id, started_at DESC);
CREATE INDEX db_automation_runs_batch ON db_automation_runs(batch_id, started_at DESC);
`

func backupV1Database(ctx context.Context, db *sql.DB, dir string) (string, error) {
	backupDir := filepath.Join(dir, "backups")
	if err := os.MkdirAll(backupDir, 0700); err != nil {
		return "", rpc.Error("STATE_MIGRATION_FAILED", fmt.Sprintf("创建数据库备份目录失败：%v", err))
	}
	stamp := time.Now().UTC().Format("20060102T150405.000000000Z")
	backupPath := filepath.Join(backupDir, fmt.Sprintf("state.db.v1.%s.bak", stamp))
	if _, err := os.Lstat(backupPath); err == nil {
		backupPath = filepath.Join(backupDir, fmt.Sprintf("state.db.v1.%s.%s.bak", stamp, rpc.ID()[:8]))
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", rpc.Error("STATE_MIGRATION_FAILED", fmt.Sprintf("检查备份路径失败：%v", err))
	}
	// VACUUM INTO writes a consistent single-file snapshot including committed WAL frames.
	if _, err := db.ExecContext(ctx, `VACUUM INTO ?`, backupPath); err != nil {
		_ = os.Remove(backupPath)
		return "", rpc.Error("STATE_MIGRATION_FAILED", "数据库升级前生成一致性快照失败；原数据库未改动")
	}
	_ = os.Chmod(backupPath, 0600)
	if err := verifyBackupDatabase(ctx, backupPath, 1); err != nil {
		return "", rpc.Error("STATE_MIGRATION_FAILED", "数据库升级前快照完整性校验未通过；原数据库未改动")
	}
	return backupPath, nil
}

func verifyBackupDatabase(ctx context.Context, path string, expectedVersion int) error {
	fi, err := os.Lstat(path)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() == 0 {
		return errors.New("backup snapshot is missing or empty")
	}
	bakDB, err := sql.Open("sqlite", sqliteURI(path, "ro", "trusted_schema(0)"))
	if err != nil {
		return err
	}
	defer bakDB.Close()

	rows, err := bakDB.QueryContext(ctx, `PRAGMA integrity_check`)
	if err != nil {
		return err
	}
	var results []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			_ = rows.Close()
			return err
		}
		results = append(results, line)
	}
	if err := rows.Close(); err != nil {
		return err
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(results) != 1 || !strings.EqualFold(strings.TrimSpace(results[0]), "ok") {
		return errors.New("backup integrity_check failed")
	}
	var appID, version int
	if err := bakDB.QueryRowContext(ctx, `PRAGMA application_id`).Scan(&appID); err != nil {
		return err
	}
	if err := bakDB.QueryRowContext(ctx, `PRAGMA user_version`).Scan(&version); err != nil {
		return err
	}
	if appID != applicationID || version != expectedVersion {
		return errors.New("backup metadata mismatch")
	}
	return nil
}

func checkForeignKeys(ctx context.Context, tx *sql.Tx) error {
	rows, err := tx.QueryContext(ctx, `PRAGMA foreign_key_check`)
	if err != nil {
		return err
	}
	defer rows.Close()
	if rows.Next() {
		return rpc.Error("STATE_MIGRATION_FAILED", "数据库外键一致性检查未通过；已取消升级")
	}
	return rows.Err()
}

func defaultDbQuerySnippets(ts string) []DbQuerySnippet {
	return []DbQuerySnippet{
		// MySQL / MariaDB
		{
			ID:          "builtin-mysql-top-tables",
			Category:    "运维诊断 / Diagnostics",
			Title:       "MySQL 表空间占用排行 / Top Tables by Size",
			Engine:      "mysql",
			Description: "查看当前库中占用空间最大的前 20 张表（数据与索引体积）",
			Body: "SELECT table_schema, table_name, table_rows,\n" +
				"       ROUND(data_length / 1024 / 1024, 2) AS data_mb,\n" +
				"       ROUND(index_length / 1024 / 1024, 2) AS index_mb,\n" +
				"       ROUND((data_length + index_length) / 1024 / 1024, 2) AS total_mb\n" +
				"FROM information_schema.tables\n" +
				"WHERE table_schema = DATABASE()\n" +
				"ORDER BY (data_length + index_length) DESC\n" +
				"LIMIT 20;",
			IsBuiltin: true, SortOrder: 10, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-mysql-processlist",
			Category:    "运维诊断 / Diagnostics",
			Title:       "MySQL 活跃会话排查 / Active Processlist",
			Engine:      "mysql",
			Description: "列出当前非 Sleep 状态的会话及耗时（秒）",
			Body: "SELECT id, user, host, db, command, time, state, LEFT(info, 200) AS sql_preview\n" +
				"FROM information_schema.processlist\n" +
				"WHERE command <> 'Sleep'\n" +
				"ORDER BY time DESC;",
			IsBuiltin: true, SortOrder: 20, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-mysql-indexes",
			Category:    "结构检查 / Schema",
			Title:       "MySQL 查看表索引 / Show Table Indexes",
			Engine:      "mysql",
			Description: "查看指定表的全部索引与基数信息",
			Body:        "SHOW INDEX FROM `table_name`;",
			IsBuiltin:   true, SortOrder: 30, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-mysql-paged-select",
			Category:    "常用查询 / Query",
			Title:       "MySQL 分页查询 / Paginated Select",
			Engine:      "mysql",
			Description: "按主键倒序分页查询模板",
			Body: "SELECT *\n" +
				"FROM `table_name`\n" +
				"WHERE 1 = 1\n" +
				"ORDER BY id DESC\n" +
				"LIMIT 50 OFFSET 0;",
			IsBuiltin: true, SortOrder: 40, CreatedAt: ts, UpdatedAt: ts,
		},
		// PostgreSQL
		{
			ID:          "builtin-pg-active-queries",
			Category:    "运维诊断 / Diagnostics",
			Title:       "PostgreSQL 活跃查询与等待 / Active Queries",
			Engine:      "postgresql",
			Description: "查看当前运行中的查询、等待事件与持续时长",
			Body: "SELECT pid, usename, datname, state, wait_event_type, wait_event,\n" +
				"       now() - query_start AS duration,\n" +
				"       LEFT(query, 200) AS sql_preview\n" +
				"FROM pg_stat_activity\n" +
				"WHERE state <> 'idle'\n" +
				"ORDER BY duration DESC;",
			IsBuiltin: true, SortOrder: 110, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-pg-table-sizes",
			Category:    "运维诊断 / Diagnostics",
			Title:       "PostgreSQL 表与索引体积 / Table & Index Sizes",
			Engine:      "postgresql",
			Description: "按总磁盘占用排序列出用户表体积",
			Body: "SELECT schemaname, relname AS table_name,\n" +
				"       pg_size_pretty(pg_total_relation_size(relid)) AS total_size,\n" +
				"       pg_size_pretty(pg_relation_size(relid)) AS table_size,\n" +
				"       pg_size_pretty(pg_indexes_size(relid)) AS index_size\n" +
				"FROM pg_catalog.pg_statio_user_tables\n" +
				"ORDER BY pg_total_relation_size(relid) DESC\n" +
				"LIMIT 20;",
			IsBuiltin: true, SortOrder: 120, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-pg-columns",
			Category:    "结构检查 / Schema",
			Title:       "PostgreSQL 表字段清单 / Inspect Columns",
			Engine:      "postgresql",
			Description: "查询指定表的列类型、可空性与默认值",
			Body: "SELECT column_name, data_type, is_nullable, column_default\n" +
				"FROM information_schema.columns\n" +
				"WHERE table_schema = 'public' AND table_name = 'table_name'\n" +
				"ORDER BY ordinal_position;",
			IsBuiltin: true, SortOrder: 130, CreatedAt: ts, UpdatedAt: ts,
		},
		// SQLite
		{
			ID:          "builtin-sqlite-objects",
			Category:    "结构检查 / Schema",
			Title:       "SQLite 查看表与索引 / List Tables & Indexes",
			Engine:      "sqlite",
			Description: "列出当前 SQLite 数据库中的全部表、视图与索引定义",
			Body: "SELECT type, name, tbl_name, sql\n" +
				"FROM sqlite_master\n" +
				"WHERE name NOT LIKE 'sqlite_%'\n" +
				"ORDER BY type, name;",
			IsBuiltin: true, SortOrder: 210, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-sqlite-table-info",
			Category:    "结构检查 / Schema",
			Title:       "SQLite 表结构信息 / PRAGMA table_info",
			Engine:      "sqlite",
			Description: "查看指定表的列定义、类型与主键",
			Body:        "PRAGMA table_info('table_name');",
			IsBuiltin:   true, SortOrder: 220, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-sqlite-integrity",
			Category:    "运维诊断 / Diagnostics",
			Title:       "SQLite 完整性与外键检查 / Integrity & FK Check",
			Engine:      "sqlite",
			Description: "快速验证 SQLite 数据库文件完整性与外键约束",
			Body:        "PRAGMA integrity_check;\nPRAGMA foreign_key_check;",
			IsBuiltin:   true, SortOrder: 230, CreatedAt: ts, UpdatedAt: ts,
		},
		// Redis
		{
			ID:          "builtin-redis-scan",
			Category:    "键空间浏览 / Keyspace",
			Title:       "Redis 游标前缀扫描 / SCAN Keys by Prefix",
			Engine:      "redis",
			Description: "使用非阻塞 SCAN 命令按前缀分页检索键（避免 KEYS *）",
			Body:        "SCAN 0 MATCH app:* COUNT 100",
			IsBuiltin:   true, SortOrder: 310, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-redis-info",
			Category:    "运维诊断 / Diagnostics",
			Title:       "Redis 内存与连接概览 / INFO Memory & Clients",
			Engine:      "redis",
			Description: "查看 Redis 内存占用与客户端连接状态",
			Body:        "INFO memory\nINFO clients",
			IsBuiltin:   true, SortOrder: 320, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-redis-slowlog",
			Category:    "运维诊断 / Diagnostics",
			Title:       "Redis 慢查询日志 / SLOWLOG GET",
			Engine:      "redis",
			Description: "查看最近 20 条慢命令记录",
			Body:        "SLOWLOG GET 20",
			IsBuiltin:   true, SortOrder: 330, CreatedAt: ts, UpdatedAt: ts,
		},
		// Generic SQL
		{
			ID:          "builtin-sql-group-count",
			Category:    "常用查询 / Query",
			Title:       "通用分组统计 / Group By Count",
			Engine:      "any",
			Description: "按指定维度分组计数并按频次降序排列",
			Body: "SELECT category_col, COUNT(*) AS cnt\n" +
				"FROM table_name\n" +
				"GROUP BY category_col\n" +
				"ORDER BY cnt DESC\n" +
				"LIMIT 50;",
			IsBuiltin: true, SortOrder: 410, CreatedAt: ts, UpdatedAt: ts,
		},
		{
			ID:          "builtin-sql-safe-update",
			Category:    "事务安全 / Transaction",
			Title:       "事务安全更新模板 / Transactional Update",
			Engine:      "any",
			Description: "先在事务中更新并复核影响行，确认无误后再提交",
			Body: "BEGIN;\n" +
				"UPDATE table_name\n" +
				"SET column_name = 'new_value'\n" +
				"WHERE id = 1;\n" +
				"-- 核对结果后执行 COMMIT; 或回滚 ROLLBACK;\n" +
				"SELECT * FROM table_name WHERE id = 1;",
			IsBuiltin: true, SortOrder: 420, CreatedAt: ts, UpdatedAt: ts,
		},
	}
}

func seedDefaultDbQuerySnippets(ctx context.Context, tx *sql.Tx) error {
	ts := nowUTC()
	for _, sn := range defaultDbQuerySnippets(ts) {
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO db_query_snippets
			(id, category, title, engine, description, body, is_builtin, sort_order, created_at, updated_at)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			sn.ID, sn.Category, sn.Title, sn.Engine, sn.Description, sn.Body, boolToInt(sn.IsBuiltin), sn.SortOrder, sn.CreatedAt, sn.UpdatedAt); err != nil {
			return err
		}
	}
	return nil
}
