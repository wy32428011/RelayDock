package driver

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	go_ora "github.com/sijms/go-ora/v2"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&oracleDriver{})
}

var oracleCapabilities = Capabilities{
	Transactions:      true,
	Savepoints:        true,
	Schemas:           true,
	Views:             true,
	MaterializedViews: true,
	Routines:          true,
	Triggers:          true,
	Events:            false,
	Sequences:         true,
	Explain:           true,
	KillQuery:         true,
	ServerMonitor:     true,
	UserAdmin:         true,
	InlineEdit:        true,
	DDLDesign:         true,
	NoSQLDocument:     false,
	NoSQLKeyValue:     false,
	SupportsReadOnly:  true,
}

type oracleDialect struct{}

func (oracleDialect) Engine() string { return "oracle" }
func (oracleDialect) QuoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
func (d oracleDialect) QuoteTable(_, schema, table string) string {
	if schema != "" {
		return d.QuoteIdent(schema) + "." + d.QuoteIdent(table)
	}
	return d.QuoteIdent(table)
}
func (oracleDialect) Placeholder(index int) string          { return fmt.Sprintf(":%d", index) }
func (oracleDialect) MapCanonicalType(dbType string) string { return MapCanonicalTypeCommon(dbType) }
func (oracleDialect) FormatLiteral(v any) string {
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
		return "HEXTORAW('" + strings.ToUpper(hex.EncodeToString(val)) + "')"
	case LobRef:
		if val.Binary {
			return "HEXTORAW('" + strings.ToUpper(val.Preview) + "')"
		}
		return "'" + strings.ReplaceAll(val.Preview, "'", "''") + "'"
	default:
		return "'" + strings.ReplaceAll(fmt.Sprint(val), "'", "''") + "'"
	}
}
func (oracleDialect) BuiltinFunctions() []string {
	return []string{
		"COUNT", "SUM", "AVG", "MIN", "MAX", "LISTAGG",
		"NVL", "NVL2", "COALESCE", "NULLIF", "DECODE", "CASE", "CAST", "TO_CHAR", "TO_NUMBER", "TO_DATE", "TO_TIMESTAMP",
		"LENGTH", "LOWER", "UPPER", "TRIM", "LTRIM", "RTRIM", "SUBSTR", "INSTR", "REPLACE", "REGEXP_REPLACE", "CONCAT",
		"SYSDATE", "SYSTIMESTAMP", "CURRENT_TIMESTAMP", "ADD_MONTHS", "MONTHS_BETWEEN", "TRUNC", "ROUND",
		"JSON_VALUE", "JSON_QUERY", "JSON_OBJECT", "DBMS_METADATA.GET_DDL", "USER", "SYS_CONTEXT",
	}
}
func (oracleDialect) BuiltinKeywords() []string {
	return []string{
		"SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "GROUP BY",
		"HAVING", "ORDER BY", "OFFSET", "ROWS FETCH NEXT", "FETCH FIRST", "ROWS ONLY", "ROWNUM",
		"INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM", "MERGE INTO",
		"EXPLAIN PLAN FOR", "COMMIT", "ROLLBACK", "SAVEPOINT", "ALTER SESSION SET CURRENT_SCHEMA", "DUAL",
	}
}

type oraDialerAdapter struct {
	dial func(ctx context.Context, network, address string) (net.Conn, error)
}

func (a oraDialerAdapter) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return a.dial(ctx, network, address)
}

// BuildOracleDSN builds a go-ora/v2 connection URL from ResolvedConfig (exported for unit tests).
func BuildOracleDSN(cfg ResolvedConfig, disableTLS bool) (string, map[string]string, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 1521
	}

	service := strings.TrimSpace(cfg.DatabaseName)
	sid := ""
	role := ""
	prefetch := 0
	timeoutSec := cfg.TimeoutSeconds
	if timeoutSec <= 0 {
		timeoutSec = 30
	}

	if opts := cfg.Options.Oracle; opts != nil {
		if strings.TrimSpace(opts.ServiceName) != "" {
			service = strings.TrimSpace(opts.ServiceName)
		}
		if strings.TrimSpace(opts.SID) != "" {
			sid = strings.TrimSpace(opts.SID)
		}
		role = strings.ToLower(strings.TrimSpace(opts.Role))
		if opts.PrefetchRows > 0 {
			prefetch = opts.PrefetchRows
		}
		if opts.ConnectTimeoutSeconds > 0 {
			timeoutSec = opts.ConnectTimeoutSeconds
		}
	}

	urlOpts := map[string]string{
		"CONNECTION TIMEOUT": strconv.Itoa(timeoutSec),
	}
	if sid != "" {
		urlOpts["SID"] = sid
		if service == "" {
			service = sid
		}
	}
	if service == "" {
		service = "ORCL"
	}
	if prefetch > 0 {
		urlOpts["PREFETCH_ROWS"] = strconv.Itoa(prefetch)
	}
	switch role {
	case "sysdba":
		urlOpts["DBA PRIVILEGE"] = "SYSDBA"
	case "sysoper":
		urlOpts["DBA PRIVILEGE"] = "SYSOPER"
	}

	tlsMode := strings.ToLower(strings.TrimSpace(cfg.TLSMode))
	if !disableTLS && tlsMode != "" && tlsMode != "disabled" {
		urlOpts["SSL"] = "true"
		if tlsMode == "verify-ca" || tlsMode == "verify-full" {
			urlOpts["SSL VERIFY"] = "true"
		} else {
			urlOpts["SSL VERIFY"] = "false"
		}
	}

	dsn := go_ora.BuildUrl(host, port, service, cfg.Username, cfg.Password, urlOpts)
	return dsn, urlOpts, nil
}

type oracleDriver struct{}

func (d *oracleDriver) Engine() string             { return "oracle" }
func (d *oracleDriver) Capabilities() Capabilities { return oracleCapabilities }
func (d *oracleDriver) Dialect() Dialect           { return oracleDialect{} }

func openOracleDB(ctx context.Context, cfg ResolvedConfig, maxOpen int) (*sql.DB, string, error) {
	tryOpen := func(disableTLS bool) (*sql.DB, string, error) {
		dsn, _, err := BuildOracleDSN(cfg, disableTLS)
		if err != nil {
			return nil, "", err
		}
		conn := go_ora.NewConnector(dsn)
		if oc, ok := conn.(*go_ora.OracleConnector); ok {
			if cfg.Dialer != nil && cfg.Dialer.DialContext != nil {
				oc.Dialer(oraDialerAdapter{dial: cfg.Dialer.DialContext})
			}
			if !disableTLS && cfg.Dialer != nil && cfg.Dialer.TLSConfig != nil {
				oc.WithTLSConfig(cfg.Dialer.TLSConfig.Clone())
			}
		}
		db := sql.OpenDB(conn)
		db.SetMaxOpenConns(maxOpen)
		db.SetMaxIdleConns(min(maxOpen, 2))
		db.SetConnMaxIdleTime(5 * time.Minute)

		var version string
		if err := db.QueryRowContext(ctx, `SELECT BANNER FROM V$VERSION WHERE ROWNUM = 1`).Scan(&version); err != nil {
			if err2 := db.QueryRowContext(ctx, `SELECT VERSION FROM PRODUCT_COMPONENT_VERSION WHERE ROWNUM = 1`).Scan(&version); err2 != nil {
				if err3 := db.PingContext(ctx); err3 != nil {
					_ = db.Close()
					return nil, "", err3
				}
				version = "Oracle"
			}
		}
		return db, strings.TrimSpace(version), nil
	}

	db, ver, err := tryOpen(false)
	if err != nil && strings.EqualFold(cfg.TLSMode, "preferred") && isTLSError(err) {
		db, ver, err = tryOpen(true)
	}
	if err != nil {
		return nil, "", classifyOracleErr(err)
	}
	return db, ver, nil
}

func resolveOracleDefaultSchema(cfg ResolvedConfig) string {
	if strings.TrimSpace(cfg.SchemaName) != "" {
		return strings.ToUpper(strings.TrimSpace(cfg.SchemaName))
	}
	if cfg.Options.Oracle != nil && strings.TrimSpace(cfg.Options.Oracle.Schema) != "" {
		return strings.ToUpper(strings.TrimSpace(cfg.Options.Oracle.Schema))
	}
	if strings.TrimSpace(cfg.Username) != "" {
		return strings.ToUpper(strings.TrimSpace(cfg.Username))
	}
	return ""
}

func (d *oracleDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	db, version, err := openOracleDB(ctx, cfg, 4)
	if err != nil {
		return nil, err
	}
	sc := resolveOracleDefaultSchema(cfg)
	return &oraclePool{
		db:      db,
		version: version,
		cfg:     cfg,
		dialect: oracleDialect{},
		intro:   &oracleIntrospector{q: db, dialect: oracleDialect{}, defaultSchema: sc},
	}, nil
}

func (d *oracleDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	db, version, err := openOracleDB(ctx, cfg, 1)
	if err != nil {
		return nil, err
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		_ = db.Close()
		return nil, classifyOracleErr(err)
	}
	sc := resolveOracleDefaultSchema(cfg)
	if sc == "" {
		_ = conn.QueryRowContext(ctx, `SELECT SYS_CONTEXT('USERENV', 'CURRENT_SCHEMA') FROM DUAL`).Scan(&sc)
	} else if !strings.EqualFold(sc, cfg.Username) {
		_, _ = conn.ExecContext(ctx, "ALTER SESSION SET CURRENT_SCHEMA = "+oracleDialect{}.QuoteIdent(sc))
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &oraclePinned{
		db:          db,
		conn:        conn,
		version:     version,
		dbName:      cfg.DatabaseName,
		schema:      sc,
		ro:          cfg.ReadOnly,
		dialect:     oracleDialect{},
		intro:       &oracleIntrospector{q: conn, dialect: oracleDialect{}, defaultSchema: sc},
		closeDialer: closeDialer,
	}, nil
}

type oraclePool struct {
	db      *sql.DB
	version string
	cfg     ResolvedConfig
	dialect oracleDialect
	intro   *oracleIntrospector
}

func (p *oraclePool) Engine() string                 { return "oracle" }
func (p *oraclePool) Capabilities() Capabilities     { return oracleCapabilities }
func (p *oraclePool) ServerVersion() string          { return p.version }
func (p *oraclePool) Dialect() Dialect               { return p.dialect }
func (p *oraclePool) Ping(ctx context.Context) error { return p.db.PingContext(ctx) }
func (p *oraclePool) Introspector() MetaIntrospector { return p.intro }
func (p *oraclePool) KV() KVExecutor                 { return nil }
func (p *oraclePool) Document() DocumentExecutor     { return nil }
func (p *oraclePool) Close() error {
	err := p.db.Close()
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return err
}

type oraclePinned struct {
	db          *sql.DB
	conn        *sql.Conn
	version     string
	dbName      string
	schema      string
	ro          bool
	dialect     oracleDialect
	intro       *oracleIntrospector
	closeDialer func()

	mu         sync.Mutex
	inTx       bool
	savepoints []string
}

func (c *oraclePinned) Engine() string                 { return "oracle" }
func (c *oraclePinned) Capabilities() Capabilities     { return oracleCapabilities }
func (c *oraclePinned) ServerVersion() string          { return c.version }
func (c *oraclePinned) DatabaseName() string           { c.mu.Lock(); defer c.mu.Unlock(); return c.dbName }
func (c *oraclePinned) SchemaName() string             { c.mu.Lock(); defer c.mu.Unlock(); return c.schema }
func (c *oraclePinned) ReadOnly() bool                 { return c.ro }
func (c *oraclePinned) Dialect() Dialect               { return c.dialect }
func (c *oraclePinned) Ping(ctx context.Context) error { return c.conn.PingContext(ctx) }
func (c *oraclePinned) Introspector() MetaIntrospector { return c.intro }
func (c *oraclePinned) KV() KVExecutor                 { return nil }
func (c *oraclePinned) Document() DocumentExecutor     { return nil }

func (c *oraclePinned) UseDatabase(ctx context.Context, database, schema string) error {
	targetSchema := strings.TrimSpace(schema)
	if targetSchema == "" {
		targetSchema = strings.TrimSpace(database)
	}
	if targetSchema == "" {
		return rpc.Error("BAD_PARAMS", "请指定要切换的 Oracle Schema 名称")
	}
	if _, err := c.conn.ExecContext(ctx, "ALTER SESSION SET CURRENT_SCHEMA = "+c.dialect.QuoteIdent(targetSchema)); err != nil {
		return classifyOracleErr(err)
	}
	c.mu.Lock()
	c.schema = targetSchema
	c.intro.defaultSchema = targetSchema
	c.mu.Unlock()
	return nil
}

func (c *oraclePinned) InTransaction() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inTx
}

func (c *oraclePinned) Savepoints() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.savepoints...)
}

func (c *oraclePinned) TxBegin(ctx context.Context, readOnly bool, isolationLevel string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inTx {
		return rpc.Error("DB_TX_ACTIVE", "当前会话已存在活动事务")
	}
	stmt := "SET TRANSACTION READ WRITE"
	if readOnly || c.ro {
		stmt = "SET TRANSACTION READ ONLY"
	} else if strings.EqualFold(strings.TrimSpace(isolationLevel), "SERIALIZABLE") {
		stmt = "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"
	} else if strings.EqualFold(strings.TrimSpace(isolationLevel), "READ COMMITTED") || strings.EqualFold(strings.TrimSpace(isolationLevel), "READ_COMMITTED") {
		stmt = "SET TRANSACTION ISOLATION LEVEL READ COMMITTED"
	}
	if _, err := c.conn.ExecContext(ctx, stmt); err != nil {
		return classifyOracleErr(err)
	}
	c.inTx = true
	c.savepoints = nil
	return nil
}

func (c *oraclePinned) TxCommit(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动的数据库事务")
	}
	if _, err := c.conn.ExecContext(ctx, "COMMIT"); err != nil {
		return classifyOracleErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *oraclePinned) TxRollback(ctx context.Context, savepoint string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动的数据库事务")
	}
	if strings.TrimSpace(savepoint) != "" {
		return c.rollbackToSavepointLocked(ctx, savepoint)
	}
	if _, err := c.conn.ExecContext(ctx, "ROLLBACK"); err != nil {
		return classifyOracleErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *oraclePinned) TxSavepoint(ctx context.Context, action, name string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "保存点操作必须在活动事务中执行")
	}
	name = strings.TrimSpace(name)
	if !isSafeSavepointName(name) {
		return rpc.Error("BAD_PARAMS", "保存点名称只能包含字母、数字和下划线且以字母或下划线开头")
	}
	switch action {
	case "create":
		if _, err := c.conn.ExecContext(ctx, "SAVEPOINT "+c.dialect.QuoteIdent(name)); err != nil {
			return classifyOracleErr(err)
		}
		if !slices.Contains(c.savepoints, name) {
			c.savepoints = append(c.savepoints, name)
		}
		return nil
	case "release":
		if idx := slices.Index(c.savepoints, name); idx >= 0 {
			c.savepoints = c.savepoints[:idx]
		}
		return nil
	case "rollback":
		return c.rollbackToSavepointLocked(ctx, name)
	default:
		return rpc.Error("BAD_PARAMS", "不支持的保存点操作")
	}
}

func (c *oraclePinned) rollbackToSavepointLocked(ctx context.Context, name string) error {
	name = strings.TrimSpace(name)
	if !isSafeSavepointName(name) {
		return rpc.Error("BAD_PARAMS", "保存点名称无效")
	}
	if _, err := c.conn.ExecContext(ctx, "ROLLBACK TO SAVEPOINT "+c.dialect.QuoteIdent(name)); err != nil {
		return classifyOracleErr(err)
	}
	if idx := slices.Index(c.savepoints, name); idx >= 0 {
		c.savepoints = c.savepoints[:idx+1]
	}
	return nil
}

func (c *oraclePinned) Query(ctx context.Context, sqlText string, args ...any) (RowStream, error) {
	rows, err := c.conn.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, classifyOracleErr(err)
	}
	return NewSQLRowsStream(rows, c.dialect)
}

func (c *oraclePinned) Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error) {
	res, err := c.conn.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, "", classifyOracleErr(err)
	}
	aff, _ := res.RowsAffected()
	return aff, "", nil
}

func (c *oraclePinned) CancelActive(_ context.Context) error {
	// go-ora/v2 sends TNS Break/Reset automatically on context cancellation.
	return nil
}

func (c *oraclePinned) Explain(ctx context.Context, sqlText string, _ bool, _ string) (ExplainResult, error) {
	stmtID := "RD_" + rpc.ID()[:12]
	explainSQL := fmt.Sprintf("EXPLAIN PLAN SET STATEMENT_ID = '%s' FOR %s", stmtID, sqlText)
	if _, err := c.conn.ExecContext(ctx, explainSQL); err != nil {
		return ExplainResult{}, classifyOracleErr(err)
	}
	defer func() {
		_, _ = c.conn.ExecContext(context.Background(), `DELETE FROM PLAN_TABLE WHERE STATEMENT_ID = :1`, stmtID)
	}()

	rows, err := c.conn.QueryContext(ctx, `SELECT PLAN_TABLE_OUTPUT FROM TABLE(DBMS_XPLAN.DISPLAY('PLAN_TABLE', :1, 'TYPICAL'))`, stmtID)
	if err != nil {
		// Fallback to direct PLAN_TABLE query when DBMS_XPLAN privilege is unavailable
		rows, err = c.conn.QueryContext(ctx, `SELECT ID, OPERATION, COALESCE(OPTIONS, ''), COALESCE(OBJECT_NAME, ''), COALESCE(COST, 0), COALESCE(CARDINALITY, 0) FROM PLAN_TABLE WHERE STATEMENT_ID = :1 ORDER BY ID`, stmtID)
		if err != nil {
			return ExplainResult{}, classifyOracleErr(err)
		}
	}
	defer rows.Close()

	stream, err := NewSQLRowsStream(rows, c.dialect)
	if err != nil {
		return ExplainResult{}, classifyOracleErr(err)
	}
	var lines []string
	var nodes []ExplainNode
	var outRows [][]any
	for stream.Next() {
		r, rErr := stream.ScanRow(nil)
		if rErr != nil {
			return ExplainResult{}, classifyOracleErr(rErr)
		}
		outRows = append(outRows, r)
		parts := make([]string, 0, len(r))
		for _, v := range r {
			if v != nil {
				parts = append(parts, fmt.Sprint(v))
			}
		}
		ln := strings.Join(parts, " | ")
		lines = append(lines, ln)
		up := strings.ToUpper(ln)
		if strings.TrimSpace(ln) != "" && !strings.HasPrefix(strings.TrimSpace(ln), "---") {
			nodes = append(nodes, ExplainNode{
				ID:            fmt.Sprintf("step-%d", len(nodes)+1),
				Operation:     strings.TrimSpace(ln),
				FullTableScan: strings.Contains(up, "TABLE ACCESS FULL"),
			})
		}
	}
	return ExplainResult{
		Engine:    "oracle",
		Format:    "text",
		Raw:       strings.Join(lines, "\n"),
		Columns:   stream.Columns(),
		Rows:      outRows,
		PlanNodes: nodes,
	}, nil
}

func (c *oraclePinned) Close() error {
	c.mu.Lock()
	inTx := c.inTx
	c.inTx = false
	c.savepoints = nil
	c.mu.Unlock()
	if inTx {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, _ = c.conn.ExecContext(ctx, "ROLLBACK")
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

// --- Oracle MetaIntrospector ---

type oracleIntrospector struct {
	q             sqlQueryable
	dialect       oracleDialect
	defaultSchema string
}

func (i *oracleIntrospector) resolveSchema(schema string) string {
	if strings.TrimSpace(schema) != "" {
		return strings.TrimSpace(schema)
	}
	return i.defaultSchema
}

func (i *oracleIntrospector) ListObjects(ctx context.Context, database, schema, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	sc := i.resolveSchema(schema)
	var items []ObjectSummary

	switch kind {
	case "database", "schema":
		rows, err := i.q.QueryContext(ctx, `SELECT USERNAME FROM ALL_USERS ORDER BY USERNAME`)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: kind, Name: name})
			}
		}
	case "table":
		rows, err := i.q.QueryContext(ctx, `SELECT TABLE_NAME, COALESCE(NUM_ROWS, 0) FROM ALL_TABLES WHERE OWNER = :1 ORDER BY TABLE_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			var cnt int64
			if err := rows.Scan(&name, &cnt); err == nil {
				rc := cnt
				items = append(items, ObjectSummary{Kind: "table", Database: database, Schema: sc, Name: name, RowCountEstimate: &rc})
			}
		}
	case "view":
		rows, err := i.q.QueryContext(ctx, `SELECT VIEW_NAME FROM ALL_VIEWS WHERE OWNER = :1 ORDER BY VIEW_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: "view", Database: database, Schema: sc, Name: name})
			}
		}
	case "materialized_view":
		rows, err := i.q.QueryContext(ctx, `SELECT MVIEW_NAME FROM ALL_MVIEWS WHERE OWNER = :1 ORDER BY MVIEW_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: "materialized_view", Database: database, Schema: sc, Name: name})
			}
		}
	case "function", "procedure":
		oType := "FUNCTION"
		if kind == "procedure" {
			oType = "PROCEDURE"
		}
		rows, err := i.q.QueryContext(ctx, `SELECT OBJECT_NAME FROM ALL_OBJECTS WHERE OWNER = :1 AND OBJECT_TYPE = :2 ORDER BY OBJECT_NAME`, sc, oType)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: kind, Database: database, Schema: sc, Name: name})
			}
		}
	case "trigger":
		rows, err := i.q.QueryContext(ctx, `SELECT TRIGGER_NAME, TABLE_NAME FROM ALL_TRIGGERS WHERE OWNER = :1 ORDER BY TRIGGER_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tbl string
			if err := rows.Scan(&name, &tbl); err == nil {
				items = append(items, ObjectSummary{Kind: "trigger", Database: database, Schema: sc, Name: name, Extra: map[string]any{"table": tbl}})
			}
		}
	case "sequence":
		rows, err := i.q.QueryContext(ctx, `SELECT SEQUENCE_NAME FROM ALL_SEQUENCES WHERE SEQUENCE_OWNER = :1 ORDER BY SEQUENCE_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: "sequence", Database: database, Schema: sc, Name: name})
			}
		}
	case "index":
		rows, err := i.q.QueryContext(ctx, `SELECT INDEX_NAME, TABLE_NAME FROM ALL_INDEXES WHERE OWNER = :1 ORDER BY INDEX_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tbl string
			if err := rows.Scan(&name, &tbl); err == nil {
				items = append(items, ObjectSummary{Kind: "index", Database: database, Schema: sc, Name: name, Extra: map[string]any{"table": tbl}})
			}
		}
	case "package":
		rows, err := i.q.QueryContext(ctx, `SELECT OBJECT_NAME, COALESCE(STATUS, '') FROM ALL_OBJECTS WHERE OWNER = :1 AND OBJECT_TYPE = 'PACKAGE' ORDER BY OBJECT_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, status string
			if err := rows.Scan(&name, &status); err == nil {
				items = append(items, ObjectSummary{Kind: "package", Database: database, Schema: sc, Name: name, Extra: map[string]any{"status": status}})
			}
		}
	case "synonym":
		rows, err := i.q.QueryContext(ctx, `SELECT SYNONYM_NAME, COALESCE(TABLE_OWNER, ''), COALESCE(TABLE_NAME, '') FROM ALL_SYNONYMS WHERE OWNER = :1 ORDER BY SYNONYM_NAME`, sc)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tOwner, tName string
			if err := rows.Scan(&name, &tOwner, &tName); err == nil {
				target := tName
				if tOwner != "" {
					target = tOwner + "." + tName
				}
				items = append(items, ObjectSummary{Kind: "synonym", Database: database, Schema: sc, Name: name, Extra: map[string]any{"target": target}})
			}
		}
	case "tablespace":
		rows, err := i.q.QueryContext(ctx, `SELECT TABLESPACE_NAME, COALESCE(STATUS, ''), COALESCE(CONTENTS, '') FROM USER_TABLESPACES ORDER BY TABLESPACE_NAME`)
		if err != nil {
			return nil, 0, false, classifyOracleErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, status, contents string
			if err := rows.Scan(&name, &status, &contents); err == nil {
				items = append(items, ObjectSummary{Kind: "tablespace", Database: database, Name: name, Extra: map[string]any{"status": status, "contents": contents}})
			}
		}
	default:
		return []ObjectSummary{}, 0, false, nil
	}

	paged := filterAndPageObjects(items, filter, limit, offset)
	return paged, len(items), offset+limit < len(items) && limit > 0, nil
}

func (i *oracleIntrospector) InspectObject(ctx context.Context, database, schema, kind, name string) (TableInspect, error) {
	sc := i.resolveSchema(schema)
	res := TableInspect{
		Database:    database,
		Schema:      sc,
		Name:        name,
		Kind:        kind,
		Columns:     []ColumnDef{},
		PrimaryKey:  []string{},
		Indexes:     []IndexDef{},
		ForeignKeys: []ForeignKeyDef{},
		Checks:      []CheckConstraintDef{},
		Triggers:    []TriggerDef{},
	}

	switch kind {
	case "package":
		specDDL, _ := i.fetchDBMSMetadataDDL(ctx, sc, "package_spec", name)
		bodyDDL, _ := i.fetchDBMSMetadataDDL(ctx, sc, "package_body", name)
		if specDDL == "" && bodyDDL == "" {
			if rows, err := i.q.QueryContext(ctx, `SELECT TYPE, TEXT FROM ALL_SOURCE WHERE OWNER = :1 AND NAME = :2 AND TYPE IN ('PACKAGE', 'PACKAGE BODY') ORDER BY TYPE, LINE`, sc, name); err == nil {
				var specBuf, bodyBuf strings.Builder
				for rows.Next() {
					var typ, txt string
					if rows.Scan(&typ, &txt) == nil {
						if strings.EqualFold(typ, "PACKAGE") {
							specBuf.WriteString(txt)
						} else {
							bodyBuf.WriteString(txt)
						}
					}
				}
				_ = rows.Close()
				if specBuf.Len() > 0 {
					specDDL = "CREATE OR REPLACE " + strings.TrimSpace(specBuf.String())
				}
				if bodyBuf.Len() > 0 {
					bodyDDL = "CREATE OR REPLACE " + strings.TrimSpace(bodyBuf.String())
				}
			}
		}
		var parts []string
		if specDDL != "" {
			parts = append(parts, specDDL)
		}
		if bodyDDL != "" {
			parts = append(parts, bodyDDL)
		}
		if len(parts) == 0 {
			return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到 Oracle 程序包 %s.%s", sc, name))
		}
		combined := strings.Join(parts, "\n/\n")
		res.DDL = combined
		res.Definition = combined
		return res, nil

	case "synonym":
		if ddl, err := i.fetchDBMSMetadataDDL(ctx, sc, "synonym", name); err == nil && ddl != "" {
			res.DDL = ddl
			res.Definition = ddl
			return res, nil
		}
		var tOwner, tName, dbLink sql.NullString
		err := i.q.QueryRowContext(ctx, `SELECT TABLE_OWNER, TABLE_NAME, DB_LINK FROM ALL_SYNONYMS WHERE OWNER = :1 AND SYNONYM_NAME = :2`, sc, name).
			Scan(&tOwner, &tName, &dbLink)
		if errors.Is(err, sql.ErrNoRows) {
			return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到 Oracle 同义词 %s.%s", sc, name))
		}
		if err != nil {
			return res, classifyOracleErr(err)
		}
		ref := i.dialect.QuoteTable("", tOwner.String, tName.String)
		if dbLink.String != "" {
			ref += "@" + dbLink.String
		}
		ddl := fmt.Sprintf("CREATE OR REPLACE SYNONYM %s FOR %s", i.dialect.QuoteTable("", sc, name), ref)
		res.DDL = ddl
		res.Definition = ddl
		return res, nil

	case "tablespace":
		if ddl, err := i.fetchDBMSMetadataDDL(ctx, "", "tablespace", name); err == nil && ddl != "" {
			res.Tablespace = name
			res.DDL = ddl
			res.Definition = ddl
			return res, nil
		}
		var status, contents string
		var blockSize sql.NullInt64
		err := i.q.QueryRowContext(ctx, `SELECT COALESCE(STATUS, ''), COALESCE(CONTENTS, ''), BLOCK_SIZE FROM USER_TABLESPACES WHERE TABLESPACE_NAME = :1`, name).
			Scan(&status, &contents, &blockSize)
		if errors.Is(err, sql.ErrNoRows) {
			return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到 Oracle 表空间 %s", name))
		}
		if err != nil {
			return res, classifyOracleErr(err)
		}
		res.Tablespace = name
		res.Comment = fmt.Sprintf("STATUS=%s, CONTENTS=%s, BLOCK_SIZE=%d", status, contents, blockSize.Int64)
		res.DDL = fmt.Sprintf("-- Tablespace %s (%s)", i.dialect.QuoteIdent(name), res.Comment)
		res.Definition = res.DDL
		return res, nil

	case "sequence":
		var minV, maxV, incV, cacheV, lastV sql.NullInt64
		var cycleFlag string
		err := i.q.QueryRowContext(ctx, `SELECT MIN_VALUE, MAX_VALUE, INCREMENT_BY, CACHE_SIZE, LAST_NUMBER, CYCLE_FLAG
			FROM ALL_SEQUENCES WHERE SEQUENCE_OWNER = :1 AND SEQUENCE_NAME = :2`, sc, name).
			Scan(&minV, &maxV, &incV, &cacheV, &lastV, &cycleFlag)
		if errors.Is(err, sql.ErrNoRows) {
			return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到 Oracle 序列 %s.%s", sc, name))
		}
		if err != nil {
			return res, classifyOracleErr(err)
		}
		seqDef := &SequenceDef{Name: name, Cycle: strings.EqualFold(cycleFlag, "Y")}
		if minV.Valid {
			v := minV.Int64
			seqDef.MinValue = &v
		}
		if maxV.Valid {
			v := maxV.Int64
			seqDef.MaxValue = &v
		}
		if incV.Valid {
			v := incV.Int64
			seqDef.IncrementBy = &v
		}
		if cacheV.Valid {
			v := cacheV.Int64
			seqDef.CacheSize = &v
		}
		if lastV.Valid {
			v := lastV.Int64
			seqDef.CurrentValue = &v
		}
		res.Sequence = seqDef
		if ddl, err := i.fetchDBMSMetadataDDL(ctx, sc, "sequence", name); err == nil && ddl != "" {
			res.DDL = ddl
			res.Definition = ddl
		} else if stmts, sErr := buildSequenceDDL(i.dialect, DDLChangeSpec{Action: "create_sequence", Schema: sc, Sequence: seqDef}); sErr == nil && len(stmts) > 0 {
			res.DDL = stmts[0] + ";"
			res.Definition = res.DDL
		}
		return res, nil

	case "trigger":
		var tblName, trigType, trigEv, status, whenClause, body sql.NullString
		err := i.q.QueryRowContext(ctx, `SELECT TABLE_NAME, TRIGGER_TYPE, TRIGGERING_EVENT, STATUS, WHEN_CLAUSE, TRIGGER_BODY
			FROM ALL_TRIGGERS WHERE OWNER = :1 AND TRIGGER_NAME = :2`, sc, name).
			Scan(&tblName, &trigType, &trigEv, &status, &whenClause, &body)
		if errors.Is(err, sql.ErrNoRows) {
			return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到 Oracle 触发器 %s.%s", sc, name))
		}
		if err != nil {
			return res, classifyOracleErr(err)
		}
		en := strings.EqualFold(status.String, "ENABLED")
		forEach := strings.Contains(strings.ToUpper(trigType.String), "EACH ROW")
		timing := "AFTER"
		if strings.Contains(strings.ToUpper(trigType.String), "BEFORE") {
			timing = "BEFORE"
		} else if strings.Contains(strings.ToUpper(trigType.String), "INSTEAD") {
			timing = "INSTEAD OF"
		}
		res.Triggers = []TriggerDef{{
			Name:          name,
			TableName:     tblName.String,
			Timing:        timing,
			Event:         trigEv.String,
			Statement:     strings.TrimSpace(body.String),
			ForEachRow:    &forEach,
			WhenCondition: strings.TrimSpace(whenClause.String),
			Enabled:       &en,
		}}
		if ddl, err := i.fetchDBMSMetadataDDL(ctx, sc, "trigger", name); err == nil && ddl != "" {
			res.DDL = ddl
			res.Definition = ddl
		}
		return res, nil

	case "function", "procedure":
		rt := &RoutineDef{Kind: kind, Name: name, Language: "PL/SQL"}
		if argRows, err := i.q.QueryContext(ctx, `SELECT ARGUMENT_NAME, IN_OUT, DATA_TYPE, POSITION
			FROM ALL_ARGUMENTS WHERE OWNER = :1 AND OBJECT_NAME = :2 AND PACKAGE_NAME IS NULL ORDER BY POSITION`, sc, name); err == nil {
			for argRows.Next() {
				var aName, inOut, dType sql.NullString
				var pos int
				if argRows.Scan(&aName, &inOut, &dType, &pos) == nil {
					if pos == 0 {
						rt.ReturnType = dType.String
						continue
					}
					if aName.String == "" {
						continue
					}
					mode := strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(inOut.String), "/", ""))
					if mode == "INOUT" {
						mode = "INOUT"
					} else if mode != "OUT" {
						mode = "IN"
					}
					rt.Params = append(rt.Params, RoutineParam{Name: aName.String, Mode: mode, Type: dType.String})
				}
			}
			_ = argRows.Close()
		}
		if ddl, err := i.fetchDBMSMetadataDDL(ctx, sc, kind, name); err == nil && ddl != "" {
			res.DDL = ddl
			res.Definition = ddl
			rt.Body = ddl
		}
		res.Routine = rt
		return res, nil
	}

	if ddl, err := i.fetchDBMSMetadataDDL(ctx, sc, kind, name); err == nil && ddl != "" {
		res.DDL = ddl
		if kind != "table" {
			res.Definition = ddl
		}
		if kind == "view" || kind == "materialized_view" {
			res.View = &ViewDef{
				Name:         name,
				QuerySQL:     StripCreateViewPrefix(ddl),
				Materialized: kind == "materialized_view",
			}
		}
	}
	if kind != "table" && kind != "view" && kind != "materialized_view" {
		return res, nil
	}

	if kind == "table" {
		var tsName, comp, compFor sql.NullString
		if i.q.QueryRowContext(ctx, `SELECT TABLESPACE_NAME, COMPRESSION, COMPRESS_FOR FROM ALL_TABLES WHERE OWNER = :1 AND TABLE_NAME = :2`, sc, name).
			Scan(&tsName, &comp, &compFor) == nil {
			res.Tablespace = strings.TrimSpace(tsName.String)
			if strings.EqualFold(comp.String, "ENABLED") {
				if strings.TrimSpace(compFor.String) != "" {
					res.Compression = strings.TrimSpace(compFor.String)
				} else {
					res.Compression = "BASIC"
				}
			}
		}
		var partStrat sql.NullString
		if i.q.QueryRowContext(ctx, `SELECT COALESCE(PARTITIONING_TYPE, '') FROM ALL_PART_TABLES WHERE OWNER = :1 AND TABLE_NAME = :2`, sc, name).Scan(&partStrat) == nil && strings.TrimSpace(partStrat.String) != "" {
			res.PartitionStrategy = strings.ToUpper(strings.TrimSpace(partStrat.String))
			if pRows, pErr := i.q.QueryContext(ctx, `SELECT COALESCE(PARTITION_NAME, ''), COALESCE(TABLESPACE_NAME, ''), COALESCE(NUM_ROWS, 0)
				FROM ALL_TAB_PARTITIONS WHERE TABLE_OWNER = :1 AND TABLE_NAME = :2 ORDER BY PARTITION_POSITION`, sc, name); pErr == nil {
				for pRows.Next() {
					var pName, pTS string
					var pRowsEst int64
					if pRows.Scan(&pName, &pTS, &pRowsEst) == nil {
						rc := pRowsEst
						res.Partitions = append(res.Partitions, PartitionDef{
							Name:             pName,
							Method:           res.PartitionStrategy,
							Tablespace:       pTS,
							RowCountEstimate: &rc,
						})
					}
				}
				_ = pRows.Close()
			}
		}
	}

	// Columns
	colRows, err := i.q.QueryContext(ctx, `SELECT COALESCE(c.COLUMN_NAME, ''), COALESCE(c.DATA_TYPE, ''), COALESCE(c.DATA_LENGTH, 0), c.DATA_PRECISION, c.DATA_SCALE,
			COALESCE(c.NULLABLE, 'Y'), COALESCE(cm.COMMENTS, ''), COALESCE(c.COLUMN_ID, 0)
		FROM ALL_TAB_COLUMNS c
		LEFT JOIN ALL_COL_COMMENTS cm ON cm.OWNER = c.OWNER AND cm.TABLE_NAME = c.TABLE_NAME AND cm.COLUMN_NAME = c.COLUMN_NAME
		WHERE c.OWNER = :1 AND c.TABLE_NAME = :2
		ORDER BY c.COLUMN_ID`, sc, name)
	if err != nil {
		return res, classifyOracleErr(err)
	}
	for colRows.Next() {
		var cName, dType, nullableStr, comment string
		var dataLen, colID int
		var prec, scale sql.NullInt64
		if err := colRows.Scan(&cName, &dType, &dataLen, &prec, &scale, &nullableStr, &comment, &colID); err != nil {
			_ = colRows.Close()
			return res, classifyOracleErr(err)
		}
		fullType := formatOracleType(dType, dataLen, prec, scale)
		res.Columns = append(res.Columns, ColumnDef{
			Name:            cName,
			Type:            fullType,
			CanonicalType:   i.dialect.MapCanonicalType(dType),
			Nullable:        strings.EqualFold(nullableStr, "Y"),
			Comment:         comment,
			OrdinalPosition: colID,
		})
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return res, classifyOracleErr(colErr)
	}
	if len(res.Columns) == 0 {
		return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到 Oracle 对象 %s.%s", sc, name))
	}

	// Primary key
	pkRows, err := i.q.QueryContext(ctx, `SELECT COALESCE(cols.COLUMN_NAME, '')
		FROM ALL_CONSTRAINTS cons
		JOIN ALL_CONS_COLUMNS cols ON cols.OWNER = cons.OWNER AND cols.CONSTRAINT_NAME = cons.CONSTRAINT_NAME
		WHERE cons.OWNER = :1 AND cons.TABLE_NAME = :2 AND cons.CONSTRAINT_TYPE = 'P'
		ORDER BY cols.POSITION`, sc, name)
	if err == nil {
		pkSet := map[string]bool{}
		for pkRows.Next() {
			var col string
			if err := pkRows.Scan(&col); err == nil && col != "" {
				res.PrimaryKey = append(res.PrimaryKey, col)
				pkSet[col] = true
			}
		}
		_ = pkRows.Close()
		for idx := range res.Columns {
			if pkSet[res.Columns[idx].Name] {
				res.Columns[idx].PrimaryKey = true
			}
		}
	}

	// Indexes
	idxRows, err := i.q.QueryContext(ctx, `SELECT COALESCE(i.INDEX_NAME, ''), COALESCE(i.UNIQUENESS, ''), COALESCE(ic.COLUMN_NAME, ''), COALESCE(ic.DESCEND, 'ASC')
		FROM ALL_INDEXES i
		JOIN ALL_IND_COLUMNS ic ON ic.INDEX_OWNER = i.OWNER AND ic.INDEX_NAME = i.INDEX_NAME
		WHERE i.TABLE_OWNER = :1 AND i.TABLE_NAME = :2
		ORDER BY i.INDEX_NAME, ic.COLUMN_POSITION`, sc, name)
	if err == nil {
		idxMap := map[string]*IndexDef{}
		var idxOrder []string
		for idxRows.Next() {
			var iName, uniq, col, desc string
			if err := idxRows.Scan(&iName, &uniq, &col, &desc); err == nil && iName != "" {
				entry, ok := idxMap[iName]
				if !ok {
					entry = &IndexDef{Name: iName, Unique: strings.EqualFold(uniq, "UNIQUE")}
					idxMap[iName] = entry
					idxOrder = append(idxOrder, iName)
				}
				entry.Columns = append(entry.Columns, col)
				if strings.EqualFold(desc, "DESC") {
					entry.DescendingColumns = append(entry.DescendingColumns, col)
				}
			}
		}
		_ = idxRows.Close()
		for _, k := range idxOrder {
			res.Indexes = append(res.Indexes, *idxMap[k])
		}
	}

	// Foreign Keys
	fkRows, err := i.q.QueryContext(ctx, `SELECT COALESCE(c.CONSTRAINT_NAME, ''), COALESCE(a.COLUMN_NAME, ''), COALESCE(r.OWNER, ''), COALESCE(r.TABLE_NAME, ''), COALESCE(ra.COLUMN_NAME, ''), COALESCE(c.DELETE_RULE, '')
		FROM ALL_CONSTRAINTS c
		JOIN ALL_CONS_COLUMNS a ON a.OWNER = c.OWNER AND a.CONSTRAINT_NAME = c.CONSTRAINT_NAME
		JOIN ALL_CONSTRAINTS r ON r.OWNER = c.R_OWNER AND r.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME
		JOIN ALL_CONS_COLUMNS ra ON ra.OWNER = r.OWNER AND ra.CONSTRAINT_NAME = r.CONSTRAINT_NAME AND ra.POSITION = a.POSITION
		WHERE c.OWNER = :1 AND c.TABLE_NAME = :2 AND c.CONSTRAINT_TYPE = 'R'
		ORDER BY c.CONSTRAINT_NAME, a.POSITION`, sc, name)
	if err == nil {
		fkMap := map[string]*ForeignKeyDef{}
		var fkOrder []string
		for fkRows.Next() {
			var fkName, col, rOwner, rTbl, rCol, delRule string
			if err := fkRows.Scan(&fkName, &col, &rOwner, &rTbl, &rCol, &delRule); err == nil && fkName != "" {
				entry, ok := fkMap[fkName]
				if !ok {
					entry = &ForeignKeyDef{Name: fkName, RefSchema: rOwner, RefTable: rTbl, OnDelete: delRule}
					fkMap[fkName] = entry
					fkOrder = append(fkOrder, fkName)
				}
				entry.Columns = append(entry.Columns, col)
				entry.RefColumns = append(entry.RefColumns, rCol)
			}
		}
		_ = fkRows.Close()
		for _, k := range fkOrder {
			res.ForeignKeys = append(res.ForeignKeys, *fkMap[k])
		}
	}

	if res.DDL == "" && kind == "table" {
		if ddl, _, err := buildCreateTableSQL(i.dialect, database, sc, res, false); err == nil {
			res.DDL = ddl
		}
	}
	return res, nil
}

func (i *oracleIntrospector) fetchDBMSMetadataDDL(ctx context.Context, schema, kind, name string) (string, error) {
	oraType := "TABLE"
	noSchema := false
	switch kind {
	case "table":
		oraType = "TABLE"
	case "view":
		oraType = "VIEW"
	case "materialized_view":
		oraType = "MATERIALIZED_VIEW"
	case "function":
		oraType = "FUNCTION"
	case "procedure":
		oraType = "PROCEDURE"
	case "trigger":
		oraType = "TRIGGER"
	case "sequence":
		oraType = "SEQUENCE"
	case "index":
		oraType = "INDEX"
	case "package":
		oraType = "PACKAGE"
	case "package_spec":
		oraType = "PACKAGE_SPEC"
	case "package_body":
		oraType = "PACKAGE_BODY"
	case "synonym":
		oraType = "SYNONYM"
	case "tablespace":
		oraType = "TABLESPACE"
		noSchema = true
	default:
		return "", nil
	}
	var ddl sql.NullString
	var err error
	if noSchema || schema == "" {
		err = i.q.QueryRowContext(ctx, `SELECT DBMS_METADATA.GET_DDL(:1, :2) FROM DUAL`, oraType, name).Scan(&ddl)
	} else {
		err = i.q.QueryRowContext(ctx, `SELECT DBMS_METADATA.GET_DDL(:1, :2, :3) FROM DUAL`, oraType, name, schema).Scan(&ddl)
	}
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(ddl.String), nil
}

func (i *oracleIntrospector) GetDDL(ctx context.Context, database, schema, kind, name string) (string, error) {
	sc := i.resolveSchema(schema)
	if kind != "package" {
		if ddl, err := i.fetchDBMSMetadataDDL(ctx, sc, kind, name); err == nil && ddl != "" {
			return ddl, nil
		}
	}
	insp, err := i.InspectObject(ctx, database, sc, kind, name)
	if err != nil {
		return "", err
	}
	return insp.DDL, nil
}

func (i *oracleIntrospector) DropObject(ctx context.Context, _, schema, kind, name string, cascade, _ bool) (string, error) {
	sc := i.resolveSchema(schema)
	target := i.dialect.QuoteTable("", sc, name)
	var ddl string
	switch kind {
	case "table":
		ddl = "DROP TABLE " + target
		if cascade {
			ddl += " CASCADE CONSTRAINTS"
		}
	case "view":
		ddl = "DROP VIEW " + target
	case "materialized_view":
		ddl = "DROP MATERIALIZED VIEW " + target
	case "function":
		ddl = "DROP FUNCTION " + target
	case "procedure":
		ddl = "DROP PROCEDURE " + target
	case "trigger":
		ddl = "DROP TRIGGER " + target
	case "sequence":
		ddl = "DROP SEQUENCE " + target
	case "index":
		ddl = "DROP INDEX " + target
	case "package":
		ddl = "DROP PACKAGE " + target
	case "synonym":
		ddl = "DROP SYNONYM " + target
	case "tablespace":
		ddl = "DROP TABLESPACE " + i.dialect.QuoteIdent(name)
		if cascade {
			ddl += " INCLUDING CONTENTS AND DATAFILES"
		}
	default:
		return "", rpc.Error("BAD_PARAMS", "不支持删除该 Oracle 对象类型："+kind)
	}
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyOracleErr(err)
	}
	return ddl, nil
}

func (i *oracleIntrospector) RenameObject(ctx context.Context, _, schema, kind, name, newName string) (string, error) {
	sc := i.resolveSchema(schema)
	if kind != "table" {
		return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "Oracle 仅支持直接重命名数据表")
	}
	ddl := fmt.Sprintf("ALTER TABLE %s RENAME TO %s", i.dialect.QuoteTable("", sc, name), i.dialect.QuoteIdent(newName))
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyOracleErr(err)
	}
	return ddl, nil
}

func (i *oracleIntrospector) TruncateTable(ctx context.Context, _, schema, name string, cascade, _ bool) (string, error) {
	sc := i.resolveSchema(schema)
	ddl := "TRUNCATE TABLE " + i.dialect.QuoteTable("", sc, name)
	if cascade {
		ddl += " CASCADE"
	}
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyOracleErr(err)
	}
	return ddl, nil
}

func (i *oracleIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, schema string) (CompletionIndex, error) {
	sc := i.resolveSchema(schema)
	idx := CompletionIndex{
		ConnectionID: connID,
		Database:     database,
		Schema:       sc,
		GeneratedAt:  time.Now().UTC().Format(time.RFC3339),
		Schemas:      []string{},
		Tables:       []CompletionTable{},
		Functions:    i.dialect.BuiltinFunctions(),
		Keywords:     i.dialect.BuiltinKeywords(),
	}
	if schemas, _, _, err := i.ListObjects(ctx, database, "", "schema", "", 200, 0); err == nil {
		for _, s := range schemas {
			idx.Schemas = append(idx.Schemas, s.Name)
		}
	}
	rows, err := i.q.QueryContext(ctx, `SELECT TABLE_NAME, COLUMN_NAME, DATA_TYPE
		FROM ALL_TAB_COLUMNS WHERE OWNER = :1
		ORDER BY TABLE_NAME, COLUMN_ID`, sc)
	if err != nil {
		return idx, classifyOracleErr(err)
	}
	defer rows.Close()
	tblMap := map[string]*CompletionTable{}
	var order []string
	for rows.Next() {
		var tName, cName, cType string
		if err := rows.Scan(&tName, &cName, &cType); err == nil {
			ct, ok := tblMap[tName]
			if !ok {
				ct = &CompletionTable{Schema: sc, Name: tName, Kind: "table"}
				tblMap[tName] = ct
				order = append(order, tName)
			}
			ct.Columns = append(ct.Columns, CompletionColumn{Name: cName, Type: cType})
		}
	}
	for _, n := range order {
		idx.Tables = append(idx.Tables, *tblMap[n])
	}
	return idx, rows.Err()
}

func (i *oracleIntrospector) MaintainObject(ctx context.Context, _, schema, objectKind, objectName, action string) (MaintainObjectResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(action))
	sc := i.resolveSchema(schema)
	target := i.dialect.QuoteTable("", sc, objectName)

	var stmt string
	switch act {
	case "analyze":
		stmt = "ANALYZE TABLE " + target + " COMPUTE STATISTICS"
	case "optimize":
		stmt = "ALTER TABLE " + target + " SHRINK SPACE COMPACT"
	case "reindex":
		if objectKind == "index" {
			stmt = "ALTER INDEX " + target + " REBUILD"
		} else {
			// Rebuild all indexes belonging to the table
			idxRows, err := i.q.QueryContext(ctx, `SELECT INDEX_NAME FROM ALL_INDEXES WHERE TABLE_OWNER = :1 AND TABLE_NAME = :2`, sc, objectName)
			if err != nil {
				return MaintainObjectResult{}, classifyOracleErr(err)
			}
			var idxNames []string
			for idxRows.Next() {
				var n string
				if idxRows.Scan(&n) == nil {
					idxNames = append(idxNames, n)
				}
			}
			_ = idxRows.Close()
			for _, in := range idxNames {
				if _, err := i.q.ExecContext(ctx, "ALTER INDEX "+i.dialect.QuoteTable("", sc, in)+" REBUILD"); err != nil {
					return MaintainObjectResult{}, classifyOracleErr(err)
				}
			}
			return MaintainObjectResult{
				OK:        true,
				Action:    act,
				Summary:   fmt.Sprintf("已重建表 %s 的 %d 个索引", objectName, len(idxNames)),
				ElapsedMs: time.Since(start).Milliseconds(),
			}, nil
		}
	case "check":
		stmt = "ANALYZE TABLE " + target + " VALIDATE STRUCTURE"
	case "refresh_mview", "refresh_mview_concurrent":
		mvRef := objectName
		if sc != "" {
			mvRef = sc + "." + objectName
		}
		method := "C"
		if act == "refresh_mview_concurrent" {
			method = "?"
		}
		stmt = fmt.Sprintf("BEGIN DBMS_MVIEW.REFRESH(%s, %s); END;", i.dialect.FormatLiteral(mvRef), i.dialect.FormatLiteral(method))
	case "enable_trigger":
		stmt = "ALTER TRIGGER " + target + " ENABLE"
	case "disable_trigger":
		stmt = "ALTER TRIGGER " + target + " DISABLE"
	case "enable_event", "disable_event":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "Oracle 不支持 MySQL 风格的定时事件（EVENT），请使用 DBMS_SCHEDULER")
	case "vacuum", "repair":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "Oracle 请使用 ANALYZE / SHRINK SPACE / ALTER INDEX REBUILD 进行表维护")
	default:
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "不支持的对象维护操作类型："+act)
	}

	if _, err := i.q.ExecContext(ctx, stmt); err != nil {
		return MaintainObjectResult{}, classifyOracleErr(err)
	}
	return MaintainObjectResult{
		OK:        true,
		Action:    act,
		Summary:   fmt.Sprintf("%s 执行完成", stmt),
		ElapsedMs: time.Since(start).Milliseconds(),
	}, nil
}

func (i *oracleIntrospector) Dependencies(ctx context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	sc := i.resolveSchema(schema)
	res := DependenciesResult{
		Object: ObjectRef{
			ConnectionID: connectionID,
			Database:     database,
			Schema:       sc,
			Kind:         objectKind,
			Name:         objectName,
		},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}
	if strings.TrimSpace(objectName) == "" {
		return res, rpc.Error("BAD_PARAMS", "查询对象依赖关系需要指定对象名称")
	}

	// Outgoing foreign keys
	if rows, err := i.q.QueryContext(ctx, `SELECT c.CONSTRAINT_NAME, r.OWNER, r.TABLE_NAME
		FROM ALL_CONSTRAINTS c
		JOIN ALL_CONSTRAINTS r ON r.OWNER = c.R_OWNER AND r.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME
		WHERE c.OWNER = :1 AND c.TABLE_NAME = :2 AND c.CONSTRAINT_TYPE = 'R'`, sc, objectName); err == nil {
		for rows.Next() {
			var fkName, rOwner, rTbl string
			if err := rows.Scan(&fkName, &rOwner, &rTbl); err == nil {
				res.References = append(res.References, DependencyEdge{Kind: "table", Database: database, Schema: rOwner, Name: rTbl, Relation: "foreign_key", Detail: fkName})
			}
		}
		_ = rows.Close()
	}

	// Incoming foreign keys
	if rows, err := i.q.QueryContext(ctx, `SELECT c.CONSTRAINT_NAME, c.OWNER, c.TABLE_NAME
		FROM ALL_CONSTRAINTS c
		JOIN ALL_CONSTRAINTS r ON r.OWNER = c.R_OWNER AND r.CONSTRAINT_NAME = c.R_CONSTRAINT_NAME
		WHERE r.OWNER = :1 AND r.TABLE_NAME = :2 AND c.CONSTRAINT_TYPE = 'R'`, sc, objectName); err == nil {
		for rows.Next() {
			var fkName, cOwner, cTbl string
			if err := rows.Scan(&fkName, &cOwner, &cTbl); err == nil {
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{Kind: "table", Database: database, Schema: cOwner, Name: cTbl, Relation: "foreign_key", Detail: fkName})
			}
		}
		_ = rows.Close()
	}

	// ALL_DEPENDENCIES incoming (who depends on objectName)
	if rows, err := i.q.QueryContext(ctx, `SELECT OWNER, NAME, TYPE FROM ALL_DEPENDENCIES WHERE REFERENCED_OWNER = :1 AND REFERENCED_NAME = :2`, sc, objectName); err == nil {
		for rows.Next() {
			var oOwner, oName, oType string
			if err := rows.Scan(&oOwner, &oName, &oType); err == nil {
				k, rel := mapOracleDepType(oType)
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{Kind: k, Database: database, Schema: oOwner, Name: oName, Relation: rel, Detail: "ALL_DEPENDENCIES"})
			}
		}
		_ = rows.Close()
	}

	// ALL_DEPENDENCIES outgoing (what objectName depends on)
	if rows, err := i.q.QueryContext(ctx, `SELECT REFERENCED_OWNER, REFERENCED_NAME, REFERENCED_TYPE FROM ALL_DEPENDENCIES WHERE OWNER = :1 AND NAME = :2`, sc, objectName); err == nil {
		for rows.Next() {
			var rOwner, rName, rType string
			if err := rows.Scan(&rOwner, &rName, &rType); err == nil {
				k, rel := mapOracleDepType(rType)
				res.References = append(res.References, DependencyEdge{Kind: k, Database: database, Schema: rOwner, Name: rName, Relation: rel, Detail: "ALL_DEPENDENCIES"})
			}
		}
		_ = rows.Close()
	}

	return res, nil
}

func mapOracleDepType(oType string) (kind, rel string) {
	switch strings.ToUpper(strings.TrimSpace(oType)) {
	case "VIEW":
		return "view", "view"
	case "MATERIALIZED VIEW":
		return "materialized_view", "view"
	case "TRIGGER":
		return "trigger", "trigger"
	case "FUNCTION":
		return "function", "routine"
	case "PROCEDURE", "PACKAGE", "PACKAGE BODY":
		return "procedure", "routine"
	case "SEQUENCE":
		return "sequence", "other"
	default:
		return "table", "other"
	}
}

func formatOracleType(dType string, dataLen int, prec, scale sql.NullInt64) string {
	up := strings.ToUpper(dType)
	switch up {
	case "VARCHAR2", "NVARCHAR2", "CHAR", "NCHAR", "RAW":
		if dataLen > 0 {
			return fmt.Sprintf("%s(%d)", dType, dataLen)
		}
	case "NUMBER":
		if prec.Valid {
			if scale.Valid && scale.Int64 > 0 {
				return fmt.Sprintf("NUMBER(%d,%d)", prec.Int64, scale.Int64)
			}
			return fmt.Sprintf("NUMBER(%d)", prec.Int64)
		}
	}
	return dType
}

func classifyOracleErr(err error) error {
	if err == nil {
		return nil
	}
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		return err
	}
	if errors.Is(err, context.Canceled) {
		return rpc.Error("DB_QUERY_CANCELLED", "Oracle 查询已取消")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	msg := err.Error()
	low := strings.ToLower(msg)
	if strings.Contains(msg, "ORA-01017") || strings.Contains(msg, "ORA-28000") || strings.Contains(msg, "ORA-01045") {
		return rpc.Error("DB_AUTH_FAILED", "Oracle 身份验证失败或账户无登录权限，请检查用户名、密码与角色（normal/sysdba/sysoper）")
	}
	if strings.Contains(msg, "ORA-01456") || strings.Contains(msg, "ORA-16000") {
		return rpc.Error("DB_READ_ONLY", "Oracle 数据库或事务处于只读模式，已拦截写入操作")
	}
	if strings.Contains(msg, "ORA-01013") {
		return rpc.Error("DB_QUERY_CANCELLED", "Oracle 查询已被用户中止")
	}
	if isTLSError(err) {
		return rpc.Error("DB_TLS_FAILED", "Oracle TCPS/TLS 握手或证书校验失败")
	}
	if strings.Contains(low, "connection refused") || strings.Contains(low, "no such host") || strings.Contains(low, "i/o timeout") || strings.Contains(msg, "ORA-12541") || strings.Contains(msg, "ORA-12514") {
		return rpc.Retry("DB_CONNECT_FAILED", "无法连接到 Oracle 数据库服务，请检查地址、端口及 SID/ServiceName")
	}
	safe := sqlutil.RedactSQL(msg)
	if !strings.HasPrefix(safe, "ORA-") && !strings.HasPrefix(safe, "Oracle") {
		safe = "Oracle 查询失败：" + safe
	}
	return rpc.Error("DB_QUERY_FAILED", safe)
}
