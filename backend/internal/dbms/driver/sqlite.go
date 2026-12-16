package driver

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&sqliteDriver{})
}

var sqliteCapabilities = Capabilities{
	Transactions:      true,
	Savepoints:        true,
	Schemas:           false,
	Views:             true,
	MaterializedViews: false,
	Routines:          false,
	Triggers:          true,
	Events:            false,
	Sequences:         false,
	Explain:           true,
	KillQuery:         false,
	ServerMonitor:     true,
	UserAdmin:         false,
	InlineEdit:        true,
	DDLDesign:         true,
	NoSQLDocument:     false,
	NoSQLKeyValue:     false,
	SupportsReadOnly:  true,
}

// ValidateSQLitePath strictly prevents opening RelayDock's internal <userData> directory,
// state.db, WAL/SHM sidecars, or backup snapshots via symlink-resolved path checks.
func ValidateSQLitePath(filePath, dataDir string) (string, error) {
	filePath = strings.TrimSpace(filePath)
	if filePath == "" {
		return "", rpc.Error("BAD_PARAMS", "SQLite 连接必须指定本地数据库文件路径")
	}
	if strings.EqualFold(filePath, ":memory:") || strings.HasPrefix(strings.ToLower(filePath), "file:") {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "不支持以内存或原始 URI 方式打开 SQLite，请通过系统文件对话框选择数据库文件")
	}
	absTarget, err := filepath.Abs(filePath)
	if err != nil {
		return "", rpc.Error("BAD_PARAMS", "SQLite 数据库路径无效")
	}
	resolvedTarget, err := resolvePathAllowMissingLeaf(absTarget)
	if err != nil {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "无法验证 SQLite 数据库文件路径安全性")
	}

	if strings.TrimSpace(dataDir) != "" {
		absData, err := filepath.Abs(dataDir)
		if err != nil {
			return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "无法校验应用数据目录隔离边界")
		}
		resolvedData, err := resolvePathAllowMissingLeaf(absData)
		if err != nil {
			resolvedData = filepath.Clean(absData)
		}
		if pathWithinDir(resolvedTarget, resolvedData) {
			return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "不允许将 RelayDock 内部数据目录或应用状态库（state.db）作为用户 SQLite 连接打开")
		}
	}

	base := strings.ToLower(filepath.Base(resolvedTarget))
	if base == "state.db" || base == "state.db-wal" || base == "state.db-shm" || base == "state.db-journal" {
		// Also block if sibling directory looks like RelayDock data dir or backup dir.
		parentBase := strings.ToLower(filepath.Base(filepath.Dir(resolvedTarget)))
		if parentBase == "relaydock" || parentBase == "backups" {
			return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "不允许打开 RelayDock 应用状态库或备份快照")
		}
	}
	return resolvedTarget, nil
}

func resolvePathAllowMissingLeaf(absPath string) (string, error) {
	resolved, err := filepath.EvalSymlinks(absPath)
	if err == nil {
		return filepath.Clean(resolved), nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return "", err
	}
	// File may not exist yet (e.g. dbSqliteCreate): resolve parent directory symlinks.
	parent := filepath.Dir(absPath)
	leaf := filepath.Base(absPath)
	resolvedParent, pErr := filepath.EvalSymlinks(parent)
	if pErr != nil {
		if errors.Is(pErr, os.ErrNotExist) {
			return filepath.Clean(absPath), nil
		}
		return "", pErr
	}
	return filepath.Clean(filepath.Join(resolvedParent, leaf)), nil
}

func pathWithinDir(target, dir string) bool {
	t := filepath.Clean(target)
	d := filepath.Clean(dir)
	if runtime.GOOS == "windows" {
		t = strings.ToLower(t)
		d = strings.ToLower(d)
	}
	if t == d {
		return true
	}
	rel, err := filepath.Rel(d, t)
	if err != nil {
		return false
	}
	return rel == "." || (rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)))
}

func sqliteDSN(path string, readOnly bool, opts *SQLiteOptions) string {
	slash := filepath.ToSlash(path)
	if !strings.HasPrefix(slash, "/") {
		slash = "/" + slash
	}
	mode := "rwc"
	if readOnly {
		mode = "ro"
	}
	busy := 5000
	fk := true
	if opts != nil {
		if opts.BusyTimeoutMs > 0 {
			busy = opts.BusyTimeoutMs
		}
		if opts.ForeignKeys != nil {
			fk = *opts.ForeignKeys
		}
	}
	pragmas := []string{
		fmt.Sprintf("busy_timeout(%d)", busy),
		"trusted_schema(0)",
	}
	if fk {
		pragmas = append(pragmas, "foreign_keys(1)")
	}
	if readOnly {
		pragmas = append(pragmas, "query_only(1)")
	}
	q := url.Values{
		"mode":    {mode},
		"_pragma": pragmas,
	}
	return (&url.URL{Scheme: "file", Path: slash, RawQuery: q.Encode()}).String()
}

type sqliteDialect struct{}

func (sqliteDialect) Engine() string { return "sqlite" }
func (sqliteDialect) QuoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
func (d sqliteDialect) QuoteTable(database, schema, table string) string {
	if database != "" && !strings.EqualFold(database, "main") {
		return d.QuoteIdent(database) + "." + d.QuoteIdent(table)
	}
	return d.QuoteIdent(table)
}
func (sqliteDialect) Placeholder(_ int) string              { return "?" }
func (sqliteDialect) MapCanonicalType(dbType string) string { return MapCanonicalTypeCommon(dbType) }
func (sqliteDialect) FormatLiteral(v any) string {
	switch val := v.(type) {
	case nil:
		return "NULL"
	case bool:
		if val {
			return "1"
		}
		return "0"
	case int, int64, uint64, float64:
		return fmt.Sprintf("%v", val)
	case []byte:
		return "X'" + hex.EncodeToString(val) + "'"
	case LobRef:
		if val.Binary {
			return "X'" + val.Preview + "'"
		}
		return "'" + strings.ReplaceAll(val.Preview, "'", "''") + "'"
	default:
		return "'" + strings.ReplaceAll(fmt.Sprint(val), "'", "''") + "'"
	}
}
func (sqliteDialect) BuiltinFunctions() []string {
	return []string{
		"COUNT", "SUM", "AVG", "MIN", "MAX", "TOTAL", "GROUP_CONCAT",
		"ABS", "COALESCE", "IFNULL", "NULLIF", "LENGTH", "LOWER", "UPPER",
		"SUBSTR", "TRIM", "LTRIM", "RTRIM", "REPLACE", "INSTR", "PRINTF", "ROUND",
		"DATE", "TIME", "DATETIME", "JULIANDAY", "STRFTIME", "UNIXEPOCH",
		"JSON", "JSON_EXTRACT", "JSON_ARRAY", "JSON_OBJECT", "TYPEOF", "HEX", "RANDOM",
	}
}
func (sqliteDialect) BuiltinKeywords() []string {
	return []string{
		"SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "GROUP BY",
		"HAVING", "ORDER BY", "LIMIT", "OFFSET", "INSERT INTO", "VALUES", "UPDATE",
		"SET", "DELETE FROM", "CREATE TABLE", "ALTER TABLE", "DROP TABLE", "CREATE INDEX",
		"PRAGMA", "EXPLAIN QUERY PLAN", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "WITH",
	}
}

type sqliteDriver struct{}

func (d *sqliteDriver) Engine() string             { return "sqlite" }
func (d *sqliteDriver) Capabilities() Capabilities { return sqliteCapabilities }
func (d *sqliteDriver) Dialect() Dialect           { return sqliteDialect{} }

func ValidateManagedRemoteSQLitePath(filePath, dataDir, connID string) (string, error) {
	filePath = strings.TrimSpace(filePath)
	dataDir = strings.TrimSpace(dataDir)
	connID = strings.TrimSpace(connID)
	if filePath == "" || dataDir == "" || connID == "" {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "远端 SQLite 同步快照路径无效")
	}
	absTarget, err := filepath.Abs(filePath)
	if err != nil {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "远端 SQLite 同步快照路径无效")
	}
	resolvedTarget, err := resolvePathAllowMissingLeaf(absTarget)
	if err != nil {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "无法校验远端 SQLite 同步快照路径")
	}
	managedDir := filepath.Join(dataDir, "tmp", "db-remote-sqlite", connID)
	absManaged, err := filepath.Abs(managedDir)
	if err != nil {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "无法校验远端 SQLite 托管目录")
	}
	resolvedManaged, err := resolvePathAllowMissingLeaf(absManaged)
	if err != nil {
		resolvedManaged = filepath.Clean(absManaged)
	}
	if !pathWithinDir(resolvedTarget, resolvedManaged) || resolvedTarget == resolvedManaged {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "远端 SQLite 同步快照超出托管隔离目录范围")
	}
	base := strings.ToLower(filepath.Base(resolvedTarget))
	if base == "state.db" || base == "state.db-wal" || base == "state.db-shm" || base == "state.db-journal" {
		return "", rpc.Error("DB_SQLITE_FORBIDDEN_PATH", "不允许打开 RelayDock 应用状态库")
	}
	return resolvedTarget, nil
}

func openSQLiteDB(ctx context.Context, cfg ResolvedConfig, maxOpen int) (*sql.DB, string, error) {
	var safePath string
	var err error
	if cfg.ManagedRemoteSnapshot {
		safePath, err = ValidateManagedRemoteSQLitePath(cfg.FilePath, cfg.DataDir, cfg.ConnectionID)
	} else {
		safePath, err = ValidateSQLitePath(cfg.FilePath, cfg.DataDir)
	}
	if err != nil {
		return nil, "", err
	}
	if cfg.ReadOnly {
		fi, statErr := os.Stat(safePath)
		if statErr != nil || !fi.Mode().IsRegular() {
			return nil, "", rpc.Error("DB_CONNECT_FAILED", "找不到指定的 SQLite 数据库文件")
		}
	}
	dsn := sqliteDSN(safePath, cfg.ReadOnly, cfg.Options.SQLite)
	db, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, "", rpc.Error("DB_CONNECT_FAILED", "无法打开 SQLite 数据库文件")
	}
	db.SetMaxOpenConns(maxOpen)
	db.SetMaxIdleConns(min(maxOpen, 2))
	db.SetConnMaxIdleTime(5 * time.Minute)

	var version string
	if err := db.QueryRowContext(ctx, `SELECT sqlite_version()`).Scan(&version); err != nil {
		_ = db.Close()
		return nil, "", rpc.Error("DB_CONNECT_FAILED", "无法读取 SQLite 数据库，请检查文件格式与访问权限")
	}
	return db, version, nil
}

func (d *sqliteDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	if cfg.Dialer != nil && cfg.Dialer.HTTPTunnel != nil {
		return openHTTPTunnelPool(ctx, cfg, "sqlite", sqliteDialect{}, sqliteCapabilities)
	}
	db, version, err := openSQLiteDB(ctx, cfg, 4)
	if err != nil {
		return nil, err
	}
	return &sqlitePool{
		db:      db,
		version: version,
		cfg:     cfg,
		dialect: sqliteDialect{},
		intro:   &sqliteIntrospector{q: db, dialect: sqliteDialect{}},
	}, nil
}

func (d *sqliteDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	if cfg.Dialer != nil && cfg.Dialer.HTTPTunnel != nil {
		return openHTTPTunnelPinned(ctx, cfg, "sqlite", sqliteDialect{}, sqliteCapabilities)
	}
	db, version, err := openSQLiteDB(ctx, cfg, 1)
	if err != nil {
		return nil, err
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		_ = db.Close()
		return nil, rpc.Error("DB_CONNECT_FAILED", "无法建立 SQLite 独立会话连接")
	}
	// Reinforce trusted_schema=OFF on the pinned connection
	_, _ = conn.ExecContext(ctx, `PRAGMA trusted_schema = OFF`)
	if cfg.ReadOnly {
		_, _ = conn.ExecContext(ctx, `PRAGMA query_only = ON`)
	}
	dbName := cfg.DatabaseName
	if dbName == "" {
		dbName = "main"
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &sqlitePinned{
		db:          db,
		conn:        conn,
		version:     version,
		dbName:      dbName,
		ro:          cfg.ReadOnly,
		dialect:     sqliteDialect{},
		intro:       &sqliteIntrospector{q: conn, dialect: sqliteDialect{}},
		closeDialer: closeDialer,
	}, nil
}

type sqlitePool struct {
	db      *sql.DB
	version string
	cfg     ResolvedConfig
	dialect sqliteDialect
	intro   *sqliteIntrospector
}

func (p *sqlitePool) Engine() string                 { return "sqlite" }
func (p *sqlitePool) Capabilities() Capabilities     { return sqliteCapabilities }
func (p *sqlitePool) ServerVersion() string          { return p.version }
func (p *sqlitePool) Dialect() Dialect               { return p.dialect }
func (p *sqlitePool) Ping(ctx context.Context) error { return p.db.PingContext(ctx) }
func (p *sqlitePool) Introspector() MetaIntrospector { return p.intro }
func (p *sqlitePool) KV() KVExecutor                 { return nil }
func (p *sqlitePool) Document() DocumentExecutor     { return nil }
func (p *sqlitePool) Close() error {
	err := p.db.Close()
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return err
}

type sqlitePinned struct {
	db          *sql.DB
	conn        *sql.Conn
	version     string
	dbName      string
	ro          bool
	dialect     sqliteDialect
	intro       *sqliteIntrospector
	closeDialer func()

	mu         sync.Mutex
	inTx       bool
	savepoints []string
}

func (c *sqlitePinned) Engine() string                 { return "sqlite" }
func (c *sqlitePinned) Capabilities() Capabilities     { return sqliteCapabilities }
func (c *sqlitePinned) ServerVersion() string          { return c.version }
func (c *sqlitePinned) DatabaseName() string           { return c.dbName }
func (c *sqlitePinned) SchemaName() string             { return "" }
func (c *sqlitePinned) ReadOnly() bool                 { return c.ro }
func (c *sqlitePinned) Dialect() Dialect               { return c.dialect }
func (c *sqlitePinned) Ping(ctx context.Context) error { return c.conn.PingContext(ctx) }
func (c *sqlitePinned) Introspector() MetaIntrospector { return c.intro }
func (c *sqlitePinned) KV() KVExecutor                 { return nil }
func (c *sqlitePinned) Document() DocumentExecutor     { return nil }

func (c *sqlitePinned) UseDatabase(ctx context.Context, database, _ string) error {
	if strings.TrimSpace(database) == "" {
		database = "main"
	}
	c.mu.Lock()
	c.dbName = database
	c.mu.Unlock()
	return nil
}

func (c *sqlitePinned) InTransaction() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inTx
}

func (c *sqlitePinned) Savepoints() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.savepoints...)
}

func (c *sqlitePinned) TxBegin(ctx context.Context, readOnly bool, _ string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inTx {
		return rpc.Error("DB_TX_ACTIVE", "当前会话已在事务中，请先提交或回滚")
	}
	stmt := "BEGIN IMMEDIATE"
	if readOnly || c.ro {
		stmt = "BEGIN DEFERRED"
	}
	if _, err := c.conn.ExecContext(ctx, stmt); err != nil {
		return classifySQLiteErr(err)
	}
	c.inTx = true
	c.savepoints = nil
	return nil
}

func (c *sqlitePinned) TxCommit(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动中的事务")
	}
	if _, err := c.conn.ExecContext(ctx, "COMMIT"); err != nil {
		return classifySQLiteErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *sqlitePinned) TxRollback(ctx context.Context, savepoint string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动中的事务")
	}
	if strings.TrimSpace(savepoint) != "" {
		if _, err := c.conn.ExecContext(ctx, "ROLLBACK TO SAVEPOINT "+c.dialect.QuoteIdent(savepoint)); err != nil {
			return classifySQLiteErr(err)
		}
		// Keep savepoint itself and drop any nested ones created after it.
		if idx := slices.Index(c.savepoints, savepoint); idx >= 0 {
			c.savepoints = c.savepoints[:idx+1]
		}
		return nil
	}
	if _, err := c.conn.ExecContext(ctx, "ROLLBACK"); err != nil {
		return classifySQLiteErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *sqlitePinned) TxSavepoint(ctx context.Context, action, name string) error {
	name = strings.TrimSpace(name)
	if name == "" {
		return rpc.Error("BAD_PARAMS", "保存点名称不能为空")
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "请先开启事务再操作保存点")
	}
	qName := c.dialect.QuoteIdent(name)
	switch action {
	case "create":
		if _, err := c.conn.ExecContext(ctx, "SAVEPOINT "+qName); err != nil {
			return classifySQLiteErr(err)
		}
		c.savepoints = append(c.savepoints, name)
	case "release":
		if _, err := c.conn.ExecContext(ctx, "RELEASE SAVEPOINT "+qName); err != nil {
			return classifySQLiteErr(err)
		}
		if idx := slices.Index(c.savepoints, name); idx >= 0 {
			c.savepoints = c.savepoints[:idx]
		}
	case "rollback":
		if _, err := c.conn.ExecContext(ctx, "ROLLBACK TO SAVEPOINT "+qName); err != nil {
			return classifySQLiteErr(err)
		}
		if idx := slices.Index(c.savepoints, name); idx >= 0 {
			c.savepoints = c.savepoints[:idx+1]
		}
	default:
		return rpc.Error("BAD_PARAMS", "不支持的保存点操作")
	}
	return nil
}

func (c *sqlitePinned) Query(ctx context.Context, sqlText string, args ...any) (RowStream, error) {
	rows, err := c.conn.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, classifySQLiteErr(err)
	}
	return NewSQLRowsStream(rows, c.dialect)
}

func (c *sqlitePinned) Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error) {
	res, err := c.conn.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, "", classifySQLiteErr(err)
	}
	// Update tx tracking if user manually ran BEGIN/COMMIT/ROLLBACK via SQL editor
	c.syncManualTxState(sqlText)
	affected, _ := res.RowsAffected()
	lastID, idErr := res.LastInsertId()
	idStr := ""
	if idErr == nil && lastID > 0 {
		idStr = fmt.Sprintf("%d", lastID)
	}
	return affected, idStr, nil
}

func (c *sqlitePinned) syncManualTxState(sqlText string) {
	toks := sqlutil.SignificantTokens("sqlite", sqlText)
	if len(toks) == 0 {
		return
	}
	up := strings.ToUpper(toks[0].Text)
	c.mu.Lock()
	defer c.mu.Unlock()
	switch up {
	case "BEGIN":
		c.inTx = true
	case "COMMIT", "END":
		c.inTx = false
		c.savepoints = nil
	case "ROLLBACK":
		if len(toks) == 1 || !strings.EqualFold(toks[1].Text, "TO") {
			c.inTx = false
			c.savepoints = nil
		}
	}
}

func (c *sqlitePinned) CancelActive(_ context.Context) error { return nil }

func (c *sqlitePinned) Explain(ctx context.Context, sqlText string, _ bool, _ string) (ExplainResult, error) {
	stream, err := c.Query(ctx, "EXPLAIN QUERY PLAN "+strings.TrimSpace(sqlText))
	if err != nil {
		return ExplainResult{}, err
	}
	defer stream.Close()

	cols := stream.Columns()
	var rows [][]any
	var rawLines []string
	var nodes []ExplainNode
	nodeByID := map[string]*ExplainNode{}

	for stream.Next() {
		row, err := stream.ScanRow(nil)
		if err != nil {
			return ExplainResult{}, err
		}
		rows = append(rows, row)
		idStr := fmt.Sprint(row[0])
		detail := ""
		if len(row) >= 4 {
			detail = fmt.Sprint(row[3])
		} else if len(row) > 0 {
			detail = fmt.Sprint(row[len(row)-1])
		}
		rawLines = append(rawLines, fmt.Sprintf("%s | %s", idStr, detail))

		node := parseSQLiteExplainLine(idStr, detail)
		nodes = append(nodes, node)
		nodeByID[idStr] = &nodes[len(nodes)-1]
	}
	if err := stream.Err(); err != nil {
		return ExplainResult{}, err
	}
	return ExplainResult{
		Engine:    "sqlite",
		Format:    "tree",
		Raw:       strings.Join(rawLines, "\n"),
		Columns:   cols,
		Rows:      rows,
		PlanNodes: nodes,
	}, nil
}

var reSQLiteIndex = regexp.MustCompile(`(?i)USING (?:COVERING )?INDEX\s+(\S+)`)
var reSQLiteScan = regexp.MustCompile(`(?i)\b(SCAN|SEARCH)\s+(?:TABLE\s+)?(\S+)`)

func parseSQLiteExplainLine(id, detail string) ExplainNode {
	n := ExplainNode{
		ID:        id,
		Operation: detail,
		Extra:     detail,
	}
	if m := reSQLiteScan.FindStringSubmatch(detail); len(m) == 3 {
		n.AccessType = strings.ToUpper(m[1])
		n.Relation = strings.Trim(m[2], `"'`+"`")
		if n.AccessType == "SCAN" && !strings.Contains(strings.ToUpper(detail), "USING COVERING INDEX") {
			n.FullTableScan = true
		}
	}
	if m := reSQLiteIndex.FindStringSubmatch(detail); len(m) == 2 {
		n.IndexName = strings.Trim(m[1], `"'`+"`")
		n.FullTableScan = false
	}
	return n
}

func (c *sqlitePinned) Close() error {
	c.mu.Lock()
	needRollback := c.inTx
	c.inTx = false
	c.savepoints = nil
	c.mu.Unlock()
	if needRollback {
		rbCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, _ = c.conn.ExecContext(rbCtx, "ROLLBACK")
		cancel()
	}
	err1 := c.conn.Close()
	err2 := c.db.Close()
	if c.closeDialer != nil {
		c.closeDialer()
	}
	if err1 != nil {
		return err1
	}
	return err2
}

// sqliteQueryer abstracts *sql.DB and *sql.Conn.
type sqliteQueryer interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
	QueryRowContext(context.Context, string, ...any) *sql.Row
	ExecContext(context.Context, string, ...any) (sql.Result, error)
}

type sqliteIntrospector struct {
	q       sqliteQueryer
	dialect sqliteDialect
}

func (i *sqliteIntrospector) masterTable(database string) string {
	if database != "" && !strings.EqualFold(database, "main") {
		return i.dialect.QuoteIdent(database) + ".sqlite_master"
	}
	return "sqlite_master"
}

func (i *sqliteIntrospector) ListObjects(ctx context.Context, database, _, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	if limit <= 0 {
		limit = 500
	}
	if offset < 0 {
		offset = 0
	}
	filterLower := strings.ToLower(strings.TrimSpace(filter))
	var all []ObjectSummary

	switch kind {
	case "database":
		rows, err := i.q.QueryContext(ctx, `PRAGMA database_list`)
		if err != nil {
			return nil, 0, false, classifySQLiteErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var seq int
			var name, file string
			if err := rows.Scan(&seq, &name, &file); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			all = append(all, ObjectSummary{Kind: "database", Name: name, Database: name})
		}
		if err := rows.Err(); err != nil {
			return nil, 0, false, err
		}

	case "table", "view", "index", "trigger":
		dbName := database
		if dbName == "" {
			dbName = "main"
		}
		q := fmt.Sprintf(`SELECT name, tbl_name, COALESCE(sql, '') FROM %s WHERE type = ? AND name NOT LIKE 'sqlite_%%' ORDER BY name COLLATE NOCASE`, i.masterTable(dbName))
		rows, err := i.q.QueryContext(ctx, q, kind)
		if err != nil {
			return nil, 0, false, classifySQLiteErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tblName, ddl string
			if err := rows.Scan(&name, &tblName, &ddl); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			item := ObjectSummary{
				Kind:     kind,
				Name:     name,
				Database: dbName,
				Engine:   "sqlite",
			}
			if kind == "index" || kind == "trigger" {
				item.Extra = map[string]any{"table": tblName}
			}
			all = append(all, item)
		}
		if err := rows.Err(); err != nil {
			return nil, 0, false, err
		}

	default:
		return []ObjectSummary{}, 0, false, nil
	}

	total := len(all)
	if offset >= total {
		return []ObjectSummary{}, total, false, nil
	}
	end := min(offset+limit, total)
	return all[offset:end], total, end < total, nil
}

func (i *sqliteIntrospector) InspectObject(ctx context.Context, database, _, kind, name string) (TableInspect, error) {
	if strings.TrimSpace(name) == "" {
		return TableInspect{}, rpc.Error("BAD_PARAMS", "对象名称不能为空")
	}
	dbName := database
	if dbName == "" {
		dbName = "main"
	}
	if strings.EqualFold(strings.TrimSpace(kind), "trigger") {
		var tblName, tSQL string
		err := i.q.QueryRowContext(ctx, fmt.Sprintf(`SELECT tbl_name, COALESCE(sql, '') FROM %s WHERE name = ? AND type = 'trigger'`, i.masterTable(dbName)), name).Scan(&tblName, &tSQL)
		if errors.Is(err, sql.ErrNoRows) {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("SQLite 中不存在触发器 %s", name))
		}
		if err != nil {
			return TableInspect{}, classifySQLiteErr(err)
		}
		timing, event := parseTriggerTimingEvent(tSQL)
		body, whenCond := NormalizeTriggerBody("sqlite", tSQL)
		en := true
		return TableInspect{
			Database:      dbName,
			Name:          name,
			Kind:          "trigger",
			StorageEngine: "SQLite",
			Columns:       []ColumnDef{},
			PrimaryKey:    []string{},
			Indexes:       []IndexDef{},
			ForeignKeys:   []ForeignKeyDef{},
			Checks:        []CheckConstraintDef{},
			Triggers: []TriggerDef{{
				Name:          name,
				TableName:     tblName,
				Timing:        timing,
				Event:         event,
				Statement:     body,
				WhenCondition: whenCond,
				Enabled:       &en,
			}},
			DDL:        tSQL,
			Definition: tSQL,
		}, nil
	}

	var objType, ddl string
	err := i.q.QueryRowContext(ctx, fmt.Sprintf(`SELECT type, COALESCE(sql, '') FROM %s WHERE name = ? AND type IN ('table','view')`, i.masterTable(dbName)), name).Scan(&objType, &ddl)
	if errors.Is(err, sql.ErrNoRows) {
		return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("SQLite 中不存在对象 %s", name))
	}
	if err != nil {
		return TableInspect{}, classifySQLiteErr(err)
	}

	withoutRowID, strict := false, false
	if objType == "table" {
		withoutRowID, strict = ParseSQLiteTableOptions(ddl)
	}

	inspect := TableInspect{
		Database:      dbName,
		Name:          name,
		Kind:          objType,
		StorageEngine: "SQLite",
		WithoutRowID:  withoutRowID,
		Strict:        strict,
		Columns:       []ColumnDef{},
		PrimaryKey:    []string{},
		Indexes:       []IndexDef{},
		ForeignKeys:   []ForeignKeyDef{},
		Checks:        []CheckConstraintDef{},
		Triggers:      []TriggerDef{},
		DDL:           ddl,
	}
	if objType == "view" {
		inspect.Definition = ddl
		inspect.View = &ViewDef{
			Name:     name,
			QuerySQL: StripCreateViewPrefix(ddl),
		}
	}

	// Columns via PRAGMA table_info
	pragmaPrefix := ""
	if dbName != "main" {
		pragmaPrefix = i.dialect.QuoteIdent(dbName) + "."
	}
	colRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`PRAGMA %stable_info(%s)`, pragmaPrefix, i.dialect.QuoteIdent(name)))
	if err != nil {
		return TableInspect{}, classifySQLiteErr(err)
	}
	type pkEntry struct {
		pos  int
		name string
	}
	var pkList []pkEntry
	ddlUpper := strings.ToUpper(ddl)
	for colRows.Next() {
		var cid, notNull, pk int
		var colName, colType string
		var dflt sql.NullString
		if err := colRows.Scan(&cid, &colName, &colType, &notNull, &dflt, &pk); err != nil {
			_ = colRows.Close()
			return TableInspect{}, classifySQLiteErr(err)
		}
		col := ColumnDef{
			Name:            colName,
			Type:            colType,
			CanonicalType:   i.dialect.MapCanonicalType(colType),
			Nullable:        notNull == 0,
			PrimaryKey:      pk > 0,
			OrdinalPosition: cid + 1,
		}
		if dflt.Valid {
			v := dflt.String
			col.DefaultValue = &v
		}
		if pk > 0 {
			pkList = append(pkList, pkEntry{pos: pk, name: colName})
			if strings.EqualFold(colType, "INTEGER") && strings.Contains(ddlUpper, "AUTOINCREMENT") {
				col.AutoIncrement = true
			}
		}
		inspect.Columns = append(inspect.Columns, col)
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return TableInspect{}, classifySQLiteErr(colErr)
	}
	slices.SortFunc(pkList, func(a, b pkEntry) int { return a.pos - b.pos })
	for _, p := range pkList {
		inspect.PrimaryKey = append(inspect.PrimaryKey, p.name)
	}

	if objType == "table" {
		// Indexes
		idxRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`PRAGMA %sindex_list(%s)`, pragmaPrefix, i.dialect.QuoteIdent(name)))
		if err == nil {
			type rawIdx struct {
				name   string
				unique bool
				origin string
			}
			var rawIdxs []rawIdx
			for idxRows.Next() {
				var seq, unique, partial int
				var idxName, origin string
				if err := idxRows.Scan(&seq, &idxName, &unique, &origin, &partial); err == nil {
					rawIdxs = append(rawIdxs, rawIdx{name: idxName, unique: unique != 0, origin: origin})
				}
			}
			_ = idxRows.Close()
			for _, ri := range rawIdxs {
				infoRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`PRAGMA %sindex_info(%s)`, pragmaPrefix, i.dialect.QuoteIdent(ri.name)))
				if err != nil {
					continue
				}
				var cols []string
				for infoRows.Next() {
					var seqno, cid int
					var cname sql.NullString
					if err := infoRows.Scan(&seqno, &cid, &cname); err == nil && cname.Valid {
						cols = append(cols, cname.String)
					}
				}
				_ = infoRows.Close()
				inspect.Indexes = append(inspect.Indexes, IndexDef{
					Name:    ri.name,
					Columns: cols,
					Unique:  ri.unique,
					Primary: ri.origin == "pk",
				})
			}
		}

		// Foreign keys
		fkRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`PRAGMA %sforeign_key_list(%s)`, pragmaPrefix, i.dialect.QuoteIdent(name)))
		if err == nil {
			type fkAccum struct {
				id       int
				refTable string
				cols     []string
				refCols  []string
				onUpdate string
				onDelete string
			}
			fkMap := map[int]*fkAccum{}
			var fkOrder []int
			for fkRows.Next() {
				var id, seq int
				var refTbl, fromCol, toCol, onUpd, onDel, match string
				if err := fkRows.Scan(&id, &seq, &refTbl, &fromCol, &toCol, &onUpd, &onDel, &match); err == nil {
					acc, ok := fkMap[id]
					if !ok {
						acc = &fkAccum{id: id, refTable: refTbl, onUpdate: onUpd, onDelete: onDel}
						fkMap[id] = acc
						fkOrder = append(fkOrder, id)
					}
					acc.cols = append(acc.cols, fromCol)
					acc.refCols = append(acc.refCols, toCol)
				}
			}
			_ = fkRows.Close()
			for _, id := range fkOrder {
				acc := fkMap[id]
				inspect.ForeignKeys = append(inspect.ForeignKeys, ForeignKeyDef{
					Name:       fmt.Sprintf("fk_%s_%d", name, acc.id),
					Columns:    acc.cols,
					RefTable:   acc.refTable,
					RefColumns: acc.refCols,
					OnUpdate:   acc.onUpdate,
					OnDelete:   acc.onDelete,
				})
			}
		}

		// Triggers
		trigRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT name, COALESCE(sql, '') FROM %s WHERE type='trigger' AND tbl_name=? ORDER BY name`, i.masterTable(dbName)), name)
		if err == nil {
			for trigRows.Next() {
				var tName, tSQL string
				if err := trigRows.Scan(&tName, &tSQL); err == nil {
					timing, event := parseTriggerTimingEvent(tSQL)
					body, whenCond := NormalizeTriggerBody("sqlite", tSQL)
					en := true
					inspect.Triggers = append(inspect.Triggers, TriggerDef{
						Name:          tName,
						TableName:     name,
						Timing:        timing,
						Event:         event,
						Statement:     body,
						WhenCondition: whenCond,
						Enabled:       &en,
					})
				}
			}
			_ = trigRows.Close()
		}

		// Row count estimate (quick COUNT(*))
		var cnt int64
		if err := i.q.QueryRowContext(ctx, "SELECT COUNT(*) FROM "+i.dialect.QuoteTable(dbName, "", name)).Scan(&cnt); err == nil {
			inspect.RowCountEstimate = &cnt
		}
	}

	return inspect, nil
}

func (i *sqliteIntrospector) GetDDL(ctx context.Context, database, _, kind, name string) (string, error) {
	dbName := database
	if dbName == "" {
		dbName = "main"
	}
	var ddl string
	err := i.q.QueryRowContext(ctx, fmt.Sprintf(`SELECT COALESCE(sql, '') FROM %s WHERE type = ? AND name = ?`, i.masterTable(dbName)), kind, name).Scan(&ddl)
	if errors.Is(err, sql.ErrNoRows) {
		return "", rpc.Error("DB_NOT_FOUND", fmt.Sprintf("SQLite 中不存在 %s %s", kind, name))
	}
	if err != nil {
		return "", classifySQLiteErr(err)
	}
	if kind == "table" {
		// Append index DDLs for completeness
		idxRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT sql FROM %s WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name`, i.masterTable(dbName)), name)
		if err == nil {
			var parts []string
			if strings.TrimSpace(ddl) != "" {
				parts = append(parts, strings.TrimSpace(ddl)+";")
			}
			for idxRows.Next() {
				var s string
				if err := idxRows.Scan(&s); err == nil && strings.TrimSpace(s) != "" {
					parts = append(parts, strings.TrimSpace(s)+";")
				}
			}
			_ = idxRows.Close()
			if len(parts) > 0 {
				return strings.Join(parts, "\n"), nil
			}
		}
	}
	return ddl, nil
}

func (i *sqliteIntrospector) DropObject(ctx context.Context, database, _, kind, name string, _, ifExists bool) (string, error) {
	kw := strings.ToUpper(kind)
	switch kw {
	case "TABLE", "VIEW", "INDEX", "TRIGGER":
	default:
		return "", rpc.Error("BAD_PARAMS", "SQLite 不支持删除该对象类型")
	}
	ie := ""
	if ifExists {
		ie = "IF EXISTS "
	}
	ddl := fmt.Sprintf("DROP %s %s%s", kw, ie, i.dialect.QuoteTable(database, "", name))
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifySQLiteErr(err)
	}
	return ddl, nil
}

func (i *sqliteIntrospector) RenameObject(ctx context.Context, database, _, kind, name, newName string) (string, error) {
	if kind != "table" {
		return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 仅支持直接重命名数据表")
	}
	ddl := fmt.Sprintf("ALTER TABLE %s RENAME TO %s", i.dialect.QuoteTable(database, "", name), i.dialect.QuoteIdent(newName))
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifySQLiteErr(err)
	}
	return ddl, nil
}

func (i *sqliteIntrospector) TruncateTable(ctx context.Context, database, _, name string, _, restartIdentity bool) (string, error) {
	target := i.dialect.QuoteTable(database, "", name)
	ddl := "DELETE FROM " + target
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifySQLiteErr(err)
	}
	if restartIdentity {
		_, _ = i.q.ExecContext(ctx, `DELETE FROM sqlite_sequence WHERE name = ?`, name)
		ddl += "; DELETE FROM sqlite_sequence WHERE name = " + i.dialect.FormatLiteral(name)
	}
	return ddl, nil
}

func (i *sqliteIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, _ string) (CompletionIndex, error) {
	if database == "" {
		database = "main"
	}
	idx := CompletionIndex{
		ConnectionID: connID,
		Database:     database,
		GeneratedAt:  time.Now().UTC().Format(time.RFC3339),
		Schemas:      []string{},
		Tables:       []CompletionTable{},
		Functions:    i.dialect.BuiltinFunctions(),
		Keywords:     i.dialect.BuiltinKeywords(),
	}
	for _, kind := range []string{"table", "view"} {
		objs, _, _, err := i.ListObjects(ctx, database, "", kind, "", 500, 0)
		if err != nil {
			return idx, err
		}
		for _, o := range objs {
			insp, err := i.InspectObject(ctx, database, "", kind, o.Name)
			if err != nil {
				continue
			}
			ct := CompletionTable{Name: o.Name, Kind: kind, Columns: make([]CompletionColumn, 0, len(insp.Columns))}
			for _, c := range insp.Columns {
				ct.Columns = append(ct.Columns, CompletionColumn{Name: c.Name, Type: c.Type, PrimaryKey: c.PrimaryKey})
			}
			idx.Tables = append(idx.Tables, ct)
		}
	}
	return idx, nil
}

func parseTriggerTimingEvent(ddl string) (string, string) {
	up := strings.ToUpper(ddl)
	timing := "AFTER"
	switch {
	case strings.Contains(up, "BEFORE "):
		timing = "BEFORE"
	case strings.Contains(up, "INSTEAD OF "):
		timing = "INSTEAD OF"
	}
	event := "INSERT"
	switch {
	case strings.Contains(up, " UPDATE"):
		event = "UPDATE"
	case strings.Contains(up, " DELETE"):
		event = "DELETE"
	}
	return timing, event
}

func classifySQLiteErr(err error) error {
	if err == nil {
		return nil
	}
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		return err
	}
	if errors.Is(err, context.Canceled) {
		return rpc.Error("DB_QUERY_CANCELLED", "查询执行已取消")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "readonly") || strings.Contains(msg, "read-only") {
		return rpc.Error("DB_READ_ONLY", "当前 SQLite 数据库处于只读模式，已拦截写入操作")
	}
	safe := sqlutil.RedactSQL(err.Error())
	if !strings.HasPrefix(safe, "SQLite") {
		safe = "SQLite 错误：" + safe
	}
	return rpc.Error("DB_QUERY_FAILED", safe)
}
