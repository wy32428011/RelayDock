package driver

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&postgresDriver{}, "postgres", "pg")
}

var postgresCapabilities = Capabilities{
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

type postgresDialect struct{}

func (postgresDialect) Engine() string { return "postgresql" }
func (postgresDialect) QuoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
func (d postgresDialect) QuoteTable(_, schema, table string) string {
	if schema != "" {
		return d.QuoteIdent(schema) + "." + d.QuoteIdent(table)
	}
	return d.QuoteIdent(table)
}
func (postgresDialect) Placeholder(index int) string          { return fmt.Sprintf("$%d", index) }
func (postgresDialect) MapCanonicalType(dbType string) string { return MapCanonicalTypeCommon(dbType) }
func (postgresDialect) FormatLiteral(v any) string {
	switch val := v.(type) {
	case nil:
		return "NULL"
	case bool:
		if val {
			return "TRUE"
		}
		return "FALSE"
	case int, int64, uint64, float64:
		return fmt.Sprintf("%v", val)
	case []byte:
		return `'\x` + hex.EncodeToString(val) + `'::bytea`
	case LobRef:
		if val.Binary {
			return `'\x` + val.Preview + `'::bytea`
		}
		return "'" + strings.ReplaceAll(val.Preview, "'", "''") + "'"
	default:
		return "'" + strings.ReplaceAll(fmt.Sprint(val), "'", "''") + "'"
	}
}
func (postgresDialect) BuiltinFunctions() []string {
	return []string{
		"COUNT", "SUM", "AVG", "MIN", "MAX", "STRING_AGG", "ARRAY_AGG", "JSONB_AGG",
		"COALESCE", "NULLIF", "GREATEST", "LEAST", "LENGTH", "LOWER", "UPPER", "TRIM",
		"SUBSTRING", "REPLACE", "REGEXP_REPLACE", "SPLIT_PART", "CONCAT", "FORMAT",
		"NOW", "CURRENT_TIMESTAMP", "CURRENT_DATE", "DATE_TRUNC", "EXTRACT", "AGE", "TO_CHAR", "TO_TIMESTAMP",
		"JSONB_BUILD_OBJECT", "JSONB_EXTRACT_PATH_TEXT", "PG_SIZE_PRETTY", "PG_TOTAL_RELATION_SIZE",
		"CURRENT_DATABASE", "CURRENT_SCHEMA", "VERSION", "GEN_RANDOM_UUID",
	}
}
func (postgresDialect) BuiltinKeywords() []string {
	return []string{
		"SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "GROUP BY",
		"HAVING", "ORDER BY", "LIMIT", "OFFSET", "INSERT INTO", "ON CONFLICT", "DO UPDATE SET",
		"RETURNING", "UPDATE", "SET", "DELETE FROM", "CREATE TABLE", "ALTER TABLE",
		"EXPLAIN (ANALYZE, BUFFERS)", "BEGIN", "COMMIT", "ROLLBACK", "SAVEPOINT", "WITH", "ILIKE",
	}
}

type postgresDriver struct{}

func (d *postgresDriver) Engine() string             { return "postgresql" }
func (d *postgresDriver) Capabilities() Capabilities { return postgresCapabilities }
func (d *postgresDriver) Dialect() Dialect           { return postgresDialect{} }

func buildPGConnConfig(cfg ResolvedConfig, disableTLS bool) (*pgx.ConnConfig, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 5432
	}
	dbName := strings.TrimSpace(cfg.DatabaseName)
	if dbName == "" {
		dbName = "postgres"
	}
	timeout := 30 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	if cfg.Options.PostgreSQL != nil && cfg.Options.PostgreSQL.ConnectTimeoutSeconds > 0 {
		timeout = time.Duration(cfg.Options.PostgreSQL.ConnectTimeoutSeconds) * time.Second
	}

	cc, err := pgx.ParseConfig("")
	if err != nil {
		return nil, err
	}
	cc.Host = host
	cc.Port = uint16(port)
	cc.User = cfg.Username
	cc.Password = cfg.Password
	cc.Database = dbName
	cc.ConnectTimeout = timeout
	cc.RuntimeParams["application_name"] = "RelayDock"
	if cfg.Options.PostgreSQL != nil {
		if cfg.Options.PostgreSQL.ApplicationName != "" {
			cc.RuntimeParams["application_name"] = cfg.Options.PostgreSQL.ApplicationName
		}
		if cfg.Options.PostgreSQL.SearchPath != "" {
			cc.RuntimeParams["search_path"] = cfg.Options.PostgreSQL.SearchPath
		}
		if cfg.Options.PostgreSQL.StatementTimeoutMs > 0 {
			cc.RuntimeParams["statement_timeout"] = strconv.Itoa(cfg.Options.PostgreSQL.StatementTimeoutMs)
		}
		if cfg.Options.PostgreSQL.PreferSimpleProtocol {
			cc.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
		}
	}
	if cfg.Dialer != nil && cfg.Dialer.DialContext != nil {
		cc.DialFunc = cfg.Dialer.DialContext
	}
	if !disableTLS && cfg.Dialer != nil && cfg.Dialer.TLSConfig != nil {
		cc.TLSConfig = cfg.Dialer.TLSConfig.Clone()
	} else {
		cc.TLSConfig = nil
	}
	return cc, nil
}

func (d *postgresDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	if cfg.Dialer != nil && cfg.Dialer.HTTPTunnel != nil {
		return openHTTPTunnelPool(ctx, cfg, "postgresql", postgresDialect{}, postgresCapabilities)
	}
	pool, version, err := openPGPoolWithFallback(ctx, cfg)
	if err != nil {
		return nil, err
	}
	schema := cfg.SchemaName
	if schema == "" && cfg.Options.PostgreSQL != nil && cfg.Options.PostgreSQL.Schema != "" {
		schema = cfg.Options.PostgreSQL.Schema
	}
	if schema == "" {
		schema = "public"
	}
	return &pgPool{
		pool:    pool,
		version: version,
		cfg:     cfg,
		dialect: postgresDialect{},
		intro:   &pgIntrospector{q: pool, dialect: postgresDialect{}, defaultSchema: schema},
	}, nil
}

func openPGPoolWithFallback(ctx context.Context, cfg ResolvedConfig) (*pgxpool.Pool, string, error) {
	tryOpen := func(disableTLS bool) (*pgxpool.Pool, string, error) {
		cc, err := buildPGConnConfig(cfg, disableTLS)
		if err != nil {
			return nil, "", err
		}
		pcfg, err := pgxpool.ParseConfig("")
		if err != nil {
			return nil, "", err
		}
		pcfg.ConnConfig = cc
		pcfg.MaxConns = 4
		pcfg.MinConns = 0
		pcfg.MaxConnIdleTime = 5 * time.Minute
		pool, err := pgxpool.NewWithConfig(ctx, pcfg)
		if err != nil {
			return nil, "", err
		}
		var ver string
		if err := pool.QueryRow(ctx, `SHOW server_version`).Scan(&ver); err != nil {
			pool.Close()
			return nil, "", err
		}
		return pool, ver, nil
	}
	pool, ver, err := tryOpen(false)
	if err != nil && strings.EqualFold(cfg.TLSMode, "preferred") && isTLSError(err) {
		pool, ver, err = tryOpen(true)
	}
	if err != nil {
		return nil, "", classifyPGErr(err)
	}
	return pool, ver, nil
}

func openPGPinnedWithFallback(ctx context.Context, cfg ResolvedConfig) (*pgx.Conn, string, error) {
	tryOpen := func(disableTLS bool) (*pgx.Conn, string, error) {
		cc, err := buildPGConnConfig(cfg, disableTLS)
		if err != nil {
			return nil, "", err
		}
		conn, err := pgx.ConnectConfig(ctx, cc)
		if err != nil {
			return nil, "", err
		}
		var ver string
		if err := conn.QueryRow(ctx, `SHOW server_version`).Scan(&ver); err != nil {
			_ = conn.Close(ctx)
			return nil, "", err
		}
		return conn, ver, nil
	}
	conn, ver, err := tryOpen(false)
	if err != nil && strings.EqualFold(cfg.TLSMode, "preferred") && isTLSError(err) {
		conn, ver, err = tryOpen(true)
	}
	if err != nil {
		return nil, "", classifyPGErr(err)
	}
	return conn, ver, nil
}

func (d *postgresDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	if cfg.Dialer != nil && cfg.Dialer.HTTPTunnel != nil {
		return openHTTPTunnelPinned(ctx, cfg, "postgresql", postgresDialect{}, postgresCapabilities)
	}
	conn, version, err := openPGPinnedWithFallback(ctx, cfg)
	if err != nil {
		return nil, err
	}
	schema := cfg.SchemaName
	if schema == "" && cfg.Options.PostgreSQL != nil && cfg.Options.PostgreSQL.Schema != "" {
		schema = cfg.Options.PostgreSQL.Schema
	}
	if schema == "" {
		schema = "public"
	}
	if cfg.ReadOnly {
		_, _ = conn.Exec(ctx, `SET default_transaction_read_only = on`)
	}
	if schema != "" && schema != "public" {
		_, _ = conn.Exec(ctx, fmt.Sprintf("SET search_path TO %s, public", postgresDialect{}.QuoteIdent(schema)))
	}
	dbName := cfg.DatabaseName
	if dbName == "" {
		dbName = "postgres"
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	p := &pgPinned{
		conn:        conn,
		cfg:         cfg,
		version:     version,
		dbName:      dbName,
		schema:      schema,
		ro:          cfg.ReadOnly,
		dialect:     postgresDialect{},
		closeDialer: closeDialer,
	}
	p.intro = &pgIntrospector{q: &pgConnAdapter{pinned: p}, dialect: postgresDialect{}, defaultSchema: schema}
	return p, nil
}

type pgPool struct {
	pool    *pgxpool.Pool
	version string
	cfg     ResolvedConfig
	dialect postgresDialect
	intro   *pgIntrospector
}

func (p *pgPool) Engine() string                 { return "postgresql" }
func (p *pgPool) Capabilities() Capabilities     { return postgresCapabilities }
func (p *pgPool) ServerVersion() string          { return p.version }
func (p *pgPool) Dialect() Dialect               { return p.dialect }
func (p *pgPool) Ping(ctx context.Context) error { return p.pool.Ping(ctx) }
func (p *pgPool) Introspector() MetaIntrospector { return p.intro }
func (p *pgPool) KV() KVExecutor                 { return nil }
func (p *pgPool) Document() DocumentExecutor     { return nil }
func (p *pgPool) Close() error {
	p.pool.Close()
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return nil
}

type pgPinned struct {
	mu          sync.Mutex
	conn        *pgx.Conn
	cfg         ResolvedConfig
	version     string
	dbName      string
	schema      string
	ro          bool
	dialect     postgresDialect
	intro       *pgIntrospector
	closeDialer func()
	inTx        bool
	savepoints  []string
}

func (c *pgPinned) Engine() string                 { return "postgresql" }
func (c *pgPinned) Capabilities() Capabilities     { return postgresCapabilities }
func (c *pgPinned) ServerVersion() string          { return c.version }
func (c *pgPinned) DatabaseName() string           { c.mu.Lock(); defer c.mu.Unlock(); return c.dbName }
func (c *pgPinned) SchemaName() string             { c.mu.Lock(); defer c.mu.Unlock(); return c.schema }
func (c *pgPinned) ReadOnly() bool                 { return c.ro }
func (c *pgPinned) Dialect() Dialect               { return c.dialect }
func (c *pgPinned) Introspector() MetaIntrospector { return c.intro }
func (c *pgPinned) KV() KVExecutor                 { return nil }
func (c *pgPinned) Document() DocumentExecutor     { return nil }

func (c *pgPinned) currentConn() *pgx.Conn {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.conn
}

func (c *pgPinned) Ping(ctx context.Context) error {
	return c.currentConn().Ping(ctx)
}

func (c *pgPinned) UseDatabase(ctx context.Context, database, schema string) error {
	database = strings.TrimSpace(database)
	schema = strings.TrimSpace(schema)
	c.mu.Lock()
	curDB := c.dbName
	inTx := c.inTx
	c.mu.Unlock()

	if database != "" && database != curDB {
		if inTx {
			return rpc.Error("DB_TX_ACTIVE", "请先提交或回滚当前事务后再切换 PostgreSQL 数据库")
		}
		nextCfg := c.cfg
		nextCfg.DatabaseName = database
		newConn, ver, err := openPGPinnedWithFallback(ctx, nextCfg)
		if err != nil {
			return err
		}
		if c.ro {
			_, _ = newConn.Exec(ctx, `SET default_transaction_read_only = on`)
		}
		c.mu.Lock()
		oldConn := c.conn
		c.conn = newConn
		c.cfg = nextCfg
		c.dbName = database
		c.version = ver
		if schema != "" {
			c.schema = schema
			c.intro.defaultSchema = schema
		}
		c.mu.Unlock()
		_ = oldConn.Close(context.Background())
	}

	if schema != "" {
		if _, err := c.currentConn().Exec(ctx, fmt.Sprintf("SET search_path TO %s, public", c.dialect.QuoteIdent(schema))); err != nil {
			return classifyPGErr(err)
		}
		c.mu.Lock()
		c.schema = schema
		c.intro.defaultSchema = schema
		c.mu.Unlock()
	}
	return nil
}

func (c *pgPinned) InTransaction() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inTx
}

func (c *pgPinned) Savepoints() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.savepoints...)
}

func (c *pgPinned) TxBegin(ctx context.Context, readOnly bool, isolationLevel string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inTx {
		return rpc.Error("DB_TX_ACTIVE", "当前会话已在事务中，请先提交或回滚")
	}
	var opts []string
	if iso := sanitizeIsolationLevel(isolationLevel); iso != "" {
		opts = append(opts, "ISOLATION LEVEL "+iso)
	}
	if readOnly || c.ro {
		opts = append(opts, "READ ONLY")
	}
	stmt := "BEGIN"
	if len(opts) > 0 {
		stmt += " " + strings.Join(opts, ", ")
	}
	if _, err := c.conn.Exec(ctx, stmt); err != nil {
		return classifyPGErr(err)
	}
	c.inTx = true
	c.savepoints = nil
	return nil
}

func (c *pgPinned) TxCommit(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动中的事务")
	}
	if _, err := c.conn.Exec(ctx, "COMMIT"); err != nil {
		return classifyPGErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *pgPinned) TxRollback(ctx context.Context, savepoint string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动中的事务")
	}
	if sp := strings.TrimSpace(savepoint); sp != "" {
		if _, err := c.conn.Exec(ctx, "ROLLBACK TO SAVEPOINT "+c.dialect.QuoteIdent(sp)); err != nil {
			return classifyPGErr(err)
		}
		if idx := slices.Index(c.savepoints, sp); idx >= 0 {
			c.savepoints = c.savepoints[:idx+1]
		}
		return nil
	}
	if _, err := c.conn.Exec(ctx, "ROLLBACK"); err != nil {
		return classifyPGErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *pgPinned) TxSavepoint(ctx context.Context, action, name string) error {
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
		if _, err := c.conn.Exec(ctx, "SAVEPOINT "+qName); err != nil {
			return classifyPGErr(err)
		}
		c.savepoints = append(c.savepoints, name)
	case "release":
		if _, err := c.conn.Exec(ctx, "RELEASE SAVEPOINT "+qName); err != nil {
			return classifyPGErr(err)
		}
		if idx := slices.Index(c.savepoints, name); idx >= 0 {
			c.savepoints = c.savepoints[:idx]
		}
	case "rollback":
		if _, err := c.conn.Exec(ctx, "ROLLBACK TO SAVEPOINT "+qName); err != nil {
			return classifyPGErr(err)
		}
		if idx := slices.Index(c.savepoints, name); idx >= 0 {
			c.savepoints = c.savepoints[:idx+1]
		}
	default:
		return rpc.Error("BAD_PARAMS", "不支持的保存点操作")
	}
	return nil
}

func (c *pgPinned) Query(ctx context.Context, sqlText string, args ...any) (RowStream, error) {
	conn := c.currentConn()
	rows, err := conn.Query(ctx, sqlText, args...)
	if err != nil {
		return nil, classifyPGErr(err)
	}
	return newPGXRowsStream(rows, conn.TypeMap(), c.dialect), nil
}

func (c *pgPinned) Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error) {
	tag, err := c.currentConn().Exec(ctx, sqlText, args...)
	if err != nil {
		return 0, "", classifyPGErr(err)
	}
	toks := sqlutil.SignificantTokens("postgresql", sqlText)
	if len(toks) > 0 {
		up := strings.ToUpper(toks[0].Text)
		c.mu.Lock()
		switch up {
		case "BEGIN", "START":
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
		c.mu.Unlock()
	}
	return tag.RowsAffected(), "", nil
}

// BulkInsert loads rows directly over the PostgreSQL COPY protocol via pgx.CopyFrom.
func (c *pgPinned) BulkInsert(ctx context.Context, _, schema, table string, columns []string, rows [][]any) (int64, error) {
	if c.ro {
		return 0, rpc.Error("DB_READ_ONLY", "当前 PostgreSQL 连接处于只读模式，禁止执行 COPY 批量导入")
	}
	if len(rows) == 0 || len(columns) == 0 {
		return 0, nil
	}
	conn := c.currentConn()
	if conn == nil {
		return 0, rpc.Error("INTERNAL", "PostgreSQL 连接未就绪")
	}
	targetSchema := strings.TrimSpace(schema)
	if targetSchema == "" {
		targetSchema = strings.TrimSpace(c.SchemaName())
	}
	var ident pgx.Identifier
	if targetSchema != "" {
		ident = pgx.Identifier{targetSchema, table}
	} else {
		ident = pgx.Identifier{table}
	}
	copied, err := conn.CopyFrom(ctx, ident, columns, pgx.CopyFromRows(rows))
	if err != nil {
		return copied, classifyPGErr(err)
	}
	return copied, nil
}

// CancelActive sends a native PostgreSQL protocol CancelRequest over the same netx dialer.
func (c *pgPinned) CancelActive(ctx context.Context) error {
	conn := c.currentConn()
	if conn == nil {
		return nil
	}
	cancelCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return conn.PgConn().CancelRequest(cancelCtx)
}

func (c *pgPinned) Explain(ctx context.Context, sqlText string, analyze bool, format string) (ExplainResult, error) {
	outFormat := format
	if outFormat == "" {
		outFormat = "json"
	}
	var opts []string
	if analyze {
		opts = append(opts, "ANALYZE", "BUFFERS")
	}
	switch outFormat {
	case "json":
		opts = append(opts, "FORMAT JSON")
	default:
		outFormat = "text"
		opts = append(opts, "FORMAT TEXT")
	}
	stmt := fmt.Sprintf("EXPLAIN (%s) %s", strings.Join(opts, ", "), strings.TrimSpace(sqlText))
	stream, err := c.Query(ctx, stmt)
	if err != nil {
		return ExplainResult{}, err
	}
	defer stream.Close()

	cols := stream.Columns()
	var rows [][]any
	var rawLines []string
	for stream.Next() {
		r, err := stream.ScanRow(nil)
		if err != nil {
			return ExplainResult{}, err
		}
		rows = append(rows, r)
		if len(r) > 0 {
			rawLines = append(rawLines, fmt.Sprint(r[0]))
		}
	}
	if err := stream.Err(); err != nil {
		return ExplainResult{}, err
	}
	raw := strings.Join(rawLines, "\n")
	var nodes []ExplainNode
	if outFormat == "json" {
		nodes = parsePGJSONExplain(raw)
	}
	return ExplainResult{
		Engine:    "postgresql",
		Format:    outFormat,
		Raw:       raw,
		Columns:   cols,
		Rows:      rows,
		PlanNodes: nodes,
	}, nil
}

func parsePGJSONExplain(raw string) []ExplainNode {
	nodes, _, _ := ParsePGJSONExplainProfile(raw)
	return nodes
}

// ParsePGJSONExplainProfile parses PostgreSQL EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) output,
// preserving full buffer/IO, timing, loops, filter, rows-removed, and planning/execution timing metrics.
func ParsePGJSONExplainProfile(raw string) (nodes []ExplainNode, planningTimeMs *float64, executionTimeMs *float64) {
	var top []struct {
		Plan          map[string]any `json:"Plan"`
		PlanningTime  *float64       `json:"Planning Time"`
		ExecutionTime *float64       `json:"Execution Time"`
	}
	if json.Unmarshal([]byte(raw), &top) != nil || len(top) == 0 || top[0].Plan == nil {
		return nil, nil, nil
	}
	planningTimeMs = top[0].PlanningTime
	executionTimeMs = top[0].ExecutionTime

	seq := 0
	var build func(m map[string]any) ExplainNode
	build = func(m map[string]any) ExplainNode {
		seq++
		op, _ := m["Node Type"].(string)
		rel, _ := m["Relation Name"].(string)
		idxName, _ := m["Index Name"].(string)
		filterStr, _ := m["Filter"].(string)
		extraParts := []string{}
		if ic, ok := m["Index Cond"].(string); ok && ic != "" {
			extraParts = append(extraParts, "Index Cond: "+ic)
		}
		if jf, ok := m["Join Filter"].(string); ok && jf != "" {
			extraParts = append(extraParts, "Join Filter: "+jf)
		}
		if hc, ok := m["Hash Cond"].(string); ok && hc != "" {
			extraParts = append(extraParts, "Hash Cond: "+hc)
		}
		if sm, ok := m["Sort Method"].(string); ok && sm != "" {
			extraParts = append(extraParts, "Sort Method: "+sm)
		}
		node := ExplainNode{
			ID:            fmt.Sprintf("n%d", seq),
			Operation:     op,
			Relation:      rel,
			AccessType:    op,
			IndexName:     idxName,
			Filter:        filterStr,
			FullTableScan: strings.EqualFold(op, "Seq Scan"),
			Extra:         strings.Join(extraParts, "; "),
		}
		if v, ok := m["Plan Rows"].(float64); ok {
			node.EstimatedRows = &v
		}
		if v, ok := m["Actual Rows"].(float64); ok {
			node.ActualRows = &v
		}
		if v, ok := m["Total Cost"].(float64); ok {
			node.Cost = &v
		}
		if v, ok := m["Actual Total Time"].(float64); ok {
			node.ActualTimeMs = &v
		}
		if v, ok := m["Actual Loops"].(float64); ok {
			node.Loops = &v
		}
		if v, ok := m["Shared Hit Blocks"].(float64); ok {
			iv := int64(v)
			node.SharedHitBlocks = &iv
		}
		if v, ok := m["Shared Read Blocks"].(float64); ok {
			iv := int64(v)
			node.SharedReadBlocks = &iv
		}
		if v, ok := m["Shared Dirtied Blocks"].(float64); ok {
			iv := int64(v)
			node.SharedDirtiedBlocks = &iv
		}
		if v, ok := m["Shared Written Blocks"].(float64); ok {
			iv := int64(v)
			node.SharedWrittenBlocks = &iv
		}
		if v, ok := m["Temp Read Blocks"].(float64); ok {
			iv := int64(v)
			node.TempReadBlocks = &iv
		}
		if v, ok := m["Temp Written Blocks"].(float64); ok {
			iv := int64(v)
			node.TempWrittenBlocks = &iv
		}
		if v, ok := m["Rows Removed by Filter"].(float64); ok {
			node.RowsRemovedByFilter = &v
		}
		if plans, ok := m["Plans"].([]any); ok {
			for _, p := range plans {
				if pm, ok := p.(map[string]any); ok {
					node.Children = append(node.Children, build(pm))
				}
			}
		}
		return node
	}
	return []ExplainNode{build(top[0].Plan)}, planningTimeMs, executionTimeMs
}

func (c *pgPinned) Close() error {
	c.mu.Lock()
	needRollback := c.inTx
	conn := c.conn
	c.inTx = false
	c.savepoints = nil
	c.mu.Unlock()
	if conn != nil {
		if needRollback {
			rbCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
			_, _ = conn.Exec(rbCtx, "ROLLBACK")
			cancel()
		}
		_ = conn.Close(context.Background())
	}
	if c.closeDialer != nil {
		c.closeDialer()
	}
	return nil
}

// pgxRowsStream adapts pgx.Rows into driver.RowStream.
type pgxRowsStream struct {
	rows pgx.Rows
	cols []QueryColumn
}

func newPGXRowsStream(rows pgx.Rows, typeMap *pgtype.Map, d Dialect) *pgxRowsStream {
	fds := rows.FieldDescriptions()
	cols := make([]QueryColumn, len(fds))
	for i, fd := range fds {
		typeName := fmt.Sprintf("oid:%d", fd.DataTypeOID)
		if typeMap != nil {
			if dt, ok := typeMap.TypeForOID(fd.DataTypeOID); ok {
				typeName = dt.Name
			}
		}
		canon := d.MapCanonicalType(typeName)
		cols[i] = QueryColumn{
			Name:          fd.Name,
			OriginalName:  fd.Name,
			DBType:        typeName,
			CanonicalType: canon,
			Nullable:      true,
			Binary:        canon == "binary" || fd.DataTypeOID == pgtype.ByteaOID,
		}
	}
	return &pgxRowsStream{rows: rows, cols: cols}
}

func (s *pgxRowsStream) Columns() []QueryColumn { return s.cols }
func (s *pgxRowsStream) Next() bool             { return s.rows.Next() }
func (s *pgxRowsStream) Err() error             { return classifyPGErr(s.rows.Err()) }
func (s *pgxRowsStream) Close() error           { s.rows.Close(); return nil }

func (s *pgxRowsStream) ScanRow(reg CellRegistrar) ([]any, error) {
	vals, err := s.rows.Values()
	if err != nil {
		return nil, classifyPGErr(err)
	}
	out := make([]any, len(vals))
	for i, v := range vals {
		if num, ok := v.(pgtype.Numeric); ok {
			if f, err := num.Float64Value(); err == nil && f.Valid {
				out[i] = f.Float64
				continue
			}
		}
		out[i] = NormalizeCell(v, s.cols[i], reg)
	}
	return out, nil
}

// ScanRowRaw scans a lossless raw row from pgx.Rows preserving full text and bytea payloads.
func (s *pgxRowsStream) ScanRowRaw() ([]any, error) {
	vals, err := s.rows.Values()
	if err != nil {
		return nil, classifyPGErr(err)
	}
	out := make([]any, len(vals))
	for i, v := range vals {
		if num, ok := v.(pgtype.Numeric); ok {
			if f, err := num.Float64Value(); err == nil && f.Valid {
				out[i] = f.Float64
				continue
			}
		}
		isBin := i < len(s.cols) && s.cols[i].Binary
		out[i] = normalizeRawCell(v, isBin)
	}
	return out, nil
}

type pgQueryer interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
	Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error)
}

type pgConnAdapter struct {
	pinned *pgPinned
}

func (a *pgConnAdapter) Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error) {
	return a.pinned.currentConn().Query(ctx, sql, args...)
}
func (a *pgConnAdapter) QueryRow(ctx context.Context, sql string, args ...any) pgx.Row {
	return a.pinned.currentConn().QueryRow(ctx, sql, args...)
}
func (a *pgConnAdapter) Exec(ctx context.Context, sql string, args ...any) (pgconn.CommandTag, error) {
	return a.pinned.currentConn().Exec(ctx, sql, args...)
}

type pgIntrospector struct {
	q             pgQueryer
	dialect       postgresDialect
	defaultSchema string
}

func (i *pgIntrospector) resolveSchema(schema string) string {
	if strings.TrimSpace(schema) != "" {
		return strings.TrimSpace(schema)
	}
	if i.defaultSchema != "" {
		return i.defaultSchema
	}
	return "public"
}

func (i *pgIntrospector) ListObjects(ctx context.Context, database, schema, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	if limit <= 0 {
		limit = 500
	}
	if offset < 0 {
		offset = 0
	}
	filterLower := strings.ToLower(strings.TrimSpace(filter))
	sc := i.resolveSchema(schema)
	var all []ObjectSummary

	switch kind {
	case "database":
		rows, err := i.q.Query(ctx, `SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname`)
		if err != nil {
			return nil, 0, false, classifyPGErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			all = append(all, ObjectSummary{Kind: "database", Name: name, Database: name})
		}

	case "schema":
		rows, err := i.q.Query(ctx, `SELECT schema_name FROM information_schema.schemata WHERE schema_name NOT LIKE 'pg_toast%' AND schema_name NOT LIKE 'pg_temp%' ORDER BY schema_name`)
		if err != nil {
			return nil, 0, false, classifyPGErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			all = append(all, ObjectSummary{Kind: "schema", Name: name, Database: database, Schema: name})
		}

	case "table", "view", "materialized_view":
		var rows pgx.Rows
		var err error
		if kind == "table" {
			rows, err = i.q.Query(ctx, `SELECT c.relname, COALESCE(c.reltuples::bigint, 0),
				COALESCE(pg_relation_size(c.oid), 0), COALESCE(pg_indexes_size(c.oid), 0), COALESCE(obj_description(c.oid, 'pg_class'), '')
				FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = $1 AND c.relkind IN ('r', 'p') ORDER BY c.relname`, sc)
		} else {
			relKind := "v"
			if kind == "materialized_view" {
				relKind = "m"
			}
			rows, err = i.q.Query(ctx, `SELECT c.relname, COALESCE(c.reltuples::bigint, 0),
				COALESCE(pg_relation_size(c.oid), 0), COALESCE(pg_indexes_size(c.oid), 0), COALESCE(obj_description(c.oid, 'pg_class'), '')
				FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE n.nspname = $1 AND c.relkind = $2 ORDER BY c.relname`, sc, relKind)
		}
		if err != nil {
			return nil, 0, false, classifyPGErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, cmt string
			var est, dataB, idxB int64
			if err := rows.Scan(&name, &est, &dataB, &idxB, &cmt); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			if est < 0 {
				est = 0
			}
			e, d, ix := est, dataB, idxB
			all = append(all, ObjectSummary{
				Kind: kind, Name: name, Database: database, Schema: sc,
				RowCountEstimate: &e, DataBytes: &d, IndexBytes: &ix, Comment: cmt,
			})
		}

	case "sequence":
		rows, err := i.q.Query(ctx, `SELECT sequence_name FROM information_schema.sequences WHERE sequence_schema = $1 ORDER BY sequence_name`, sc)
		if err != nil {
			return nil, 0, false, classifyPGErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				if filterLower == "" || strings.Contains(strings.ToLower(name), filterLower) {
					all = append(all, ObjectSummary{Kind: kind, Name: name, Database: database, Schema: sc})
				}
			}
		}

	case "function", "procedure":
		proKind := "f"
		if kind == "procedure" {
			proKind = "p"
		}
		rows, err := i.q.Query(ctx, `SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.prokind = $2 ORDER BY p.proname`, sc, proKind)
		if err != nil {
			return nil, 0, false, classifyPGErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				if filterLower == "" || strings.Contains(strings.ToLower(name), filterLower) {
					all = append(all, ObjectSummary{Kind: kind, Name: name, Database: database, Schema: sc})
				}
			}
		}

	case "trigger":
		rows, err := i.q.Query(ctx, `SELECT t.tgname, c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND n.nspname = $1 ORDER BY t.tgname`, sc)
		if err != nil {
			return nil, 0, false, classifyPGErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tbl string
			if err := rows.Scan(&name, &tbl); err == nil {
				if filterLower == "" || strings.Contains(strings.ToLower(name), filterLower) {
					all = append(all, ObjectSummary{Kind: kind, Name: name, Database: database, Schema: sc, Extra: map[string]any{"table": tbl}})
				}
			}
		}

	case "index":
		rows, err := i.q.Query(ctx, `SELECT indexname, tablename FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname`, sc)
		if err != nil {
			return nil, 0, false, classifyPGErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tbl string
			if err := rows.Scan(&name, &tbl); err == nil {
				if filterLower == "" || strings.Contains(strings.ToLower(name), filterLower) {
					all = append(all, ObjectSummary{Kind: kind, Name: name, Database: database, Schema: sc, Extra: map[string]any{"table": tbl}})
				}
			}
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

func (i *pgIntrospector) InspectObject(ctx context.Context, database, schema, kind, name string) (TableInspect, error) {
	sc := i.resolveSchema(schema)
	inspect := TableInspect{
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

	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "function", "procedure":
		proKind := "f"
		if strings.EqualFold(kind, "procedure") {
			proKind = "p"
		}
		var argsText, retType, lang, src, volatile, cmt, funcDef string
		var secDef bool
		err := i.q.QueryRow(ctx, `SELECT COALESCE(pg_get_function_arguments(p.oid), ''),
				COALESCE(pg_get_function_result(p.oid), ''),
				COALESCE(l.lanname, 'plpgsql'),
				COALESCE(p.prosrc, ''),
				COALESCE(p.provolatile::text, 'v'),
				p.prosecdef,
				COALESCE(obj_description(p.oid, 'pg_proc'), ''),
				COALESCE(pg_get_functiondef(p.oid), '')
			FROM pg_proc p
			JOIN pg_namespace n ON n.oid = p.pronamespace
			JOIN pg_language l ON l.oid = p.prolang
			WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind = $3
			ORDER BY p.oid LIMIT 1`, sc, name, proKind).
			Scan(&argsText, &retType, &lang, &src, &volatile, &secDef, &cmt, &funcDef)
		if errors.Is(err, pgx.ErrNoRows) {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("PostgreSQL 中不存在 %s %s.%s", kind, sc, name))
		}
		if err != nil {
			return TableInspect{}, classifyPGErr(err)
		}
		sec := "INVOKER"
		if secDef {
			sec = "DEFINER"
		}
		inspect.Kind = strings.ToLower(kind)
		inspect.Comment = cmt
		inspect.Routine = &RoutineDef{
			Kind:          inspect.Kind,
			Name:          name,
			Params:        ParsePGRoutineArgs(argsText),
			ReturnType:    retType,
			Language:      lang,
			Body:          strings.TrimSpace(src),
			Deterministic: volatile == "i",
			Security:      sec,
			Comment:       cmt,
		}
		inspect.DDL = strings.TrimSpace(funcDef)
		inspect.Definition = inspect.DDL
		return inspect, nil

	case "trigger":
		var tblName, def, enabledChar, cmt string
		err := i.q.QueryRow(ctx, `SELECT c.relname, pg_get_triggerdef(t.oid), t.tgenabled::text, COALESCE(obj_description(t.oid, 'pg_trigger'), '')
			FROM pg_trigger t
			JOIN pg_class c ON c.oid = t.tgrelid
			JOIN pg_namespace n ON n.oid = c.relnamespace
			WHERE NOT t.tgisinternal AND n.nspname = $1 AND t.tgname = $2
			ORDER BY t.oid LIMIT 1`, sc, name).
			Scan(&tblName, &def, &enabledChar, &cmt)
		if errors.Is(err, pgx.ErrNoRows) {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("PostgreSQL 中不存在触发器 %s.%s", sc, name))
		}
		if err != nil {
			return TableInspect{}, classifyPGErr(err)
		}
		timing, ev := parseTriggerTimingEvent(def)
		body, whenCond := NormalizeTriggerBody("postgresql", def)
		en := enabledChar != "D"
		fer := strings.Contains(strings.ToUpper(def), "FOR EACH ROW")
		inspect.Kind = "trigger"
		inspect.Comment = cmt
		inspect.Triggers = []TriggerDef{{
			Name:          name,
			TableName:     tblName,
			Timing:        timing,
			Event:         ev,
			Statement:     body,
			ForEachRow:    &fer,
			WhenCondition: whenCond,
			Enabled:       &en,
			Comment:       cmt,
		}}
		inspect.DDL = strings.TrimSpace(def)
		inspect.Definition = inspect.DDL
		return inspect, nil

	case "sequence":
		var dataType string
		var startVal, incVal, minVal, maxVal, cacheVal int64
		var lastVal *int64
		var cycle bool
		err := i.q.QueryRow(ctx, `SELECT COALESCE(data_type::text, 'bigint'), start_value, increment_by, min_value, max_value, cache_size, cycle, last_value
			FROM pg_sequences WHERE schemaname = $1 AND sequencename = $2`, sc, name).
			Scan(&dataType, &startVal, &incVal, &minVal, &maxVal, &cacheVal, &cycle, &lastVal)
		if errors.Is(err, pgx.ErrNoRows) {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("PostgreSQL 中不存在序列 %s.%s", sc, name))
		}
		if err != nil {
			return TableInspect{}, classifyPGErr(err)
		}
		seqDef := &SequenceDef{
			Name:         name,
			DataType:     dataType,
			StartWith:    &startVal,
			IncrementBy:  &incVal,
			MinValue:     &minVal,
			MaxValue:     &maxVal,
			CacheSize:    &cacheVal,
			Cycle:        cycle,
			CurrentValue: lastVal,
		}
		// Read exact last_value & is_called from the sequence relation if accessible
		var curVal int64
		var isCalled bool
		if sErr := i.q.QueryRow(ctx, "SELECT last_value, is_called FROM "+i.dialect.QuoteTable("", sc, name)).Scan(&curVal, &isCalled); sErr == nil {
			seqDef.CurrentValue = &curVal
			seqDef.IsCalled = &isCalled
		}
		var ownedTbl, ownedCol string
		if oErr := i.q.QueryRow(ctx, `SELECT tc.relname, a.attname
			FROM pg_depend d
			JOIN pg_class sc_rel ON sc_rel.oid = d.objid
			JOIN pg_namespace n ON n.oid = sc_rel.relnamespace
			JOIN pg_class tc ON tc.oid = d.refobjid
			JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = d.refobjsubid
			WHERE n.nspname = $1 AND sc_rel.relname = $2 AND d.deptype = 'a' LIMIT 1`, sc, name).Scan(&ownedTbl, &ownedCol); oErr == nil && ownedTbl != "" {
			seqDef.OwnedBy = fmt.Sprintf("%s.%s", i.dialect.QuoteTable("", sc, ownedTbl), i.dialect.QuoteIdent(ownedCol))
		}
		inspect.Kind = "sequence"
		inspect.Sequence = seqDef
		if stmts, sErr := buildSequenceDDL(i.dialect, DDLChangeSpec{Action: "create_sequence", Database: database, Schema: sc, Sequence: seqDef}); sErr == nil && len(stmts) > 0 {
			inspect.DDL = stmts[0] + ";"
			inspect.Definition = inspect.DDL
		}
		return inspect, nil
	}

	var relOID uint32
	var relKind, relPersist, tsName, relOptsStr, cmt string
	var est int64
	err := i.q.QueryRow(ctx, `SELECT c.oid, c.relkind::text, COALESCE(c.relpersistence::text, 'p'),
		COALESCE(ts.spcname, ''), COALESCE(array_to_string(c.reloptions, ','), ''),
		COALESCE(c.reltuples::bigint, 0), COALESCE(obj_description(c.oid, 'pg_class'), '')
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		LEFT JOIN pg_tablespace ts ON ts.oid = c.reltablespace
		WHERE n.nspname = $1 AND c.relname = $2`, sc, name).
		Scan(&relOID, &relKind, &relPersist, &tsName, &relOptsStr, &est, &cmt)
	if errors.Is(err, pgx.ErrNoRows) {
		return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("PostgreSQL 中不存在对象 %s.%s", sc, name))
	}
	if err != nil {
		return TableInspect{}, classifyPGErr(err)
	}
	var dataB, idxB int64
	if relKind == "r" || relKind == "m" || relKind == "t" {
		_ = i.q.QueryRow(ctx, `SELECT COALESCE(pg_relation_size(c.oid), 0), COALESCE(pg_indexes_size(c.oid), 0) FROM pg_class c WHERE c.oid = $1`, relOID).
			Scan(&dataB, &idxB)
	}
	switch relKind {
	case "v":
		inspect.Kind = "view"
	case "m":
		inspect.Kind = "materialized_view"
	default:
		inspect.Kind = "table"
	}
	if est < 0 {
		est = 0
	}
	inspect.RowCountEstimate = &est
	inspect.DataBytes = &dataB
	inspect.IndexBytes = &idxB
	inspect.Comment = cmt
	inspect.Unlogged = relPersist == "u"
	inspect.Tablespace = tsName
	if fill, comp := ParsePGRelOptions(relOptsStr); fill != nil || comp != "" {
		inspect.Fillfactor = fill
		inspect.Compression = comp
	}

	// Partitioned table metadata (PG 10+ pg_partitioned_table + pg_inherits)
	if relKind == "p" {
		var partStrat, partKeyDef string
		if pErr := i.q.QueryRow(ctx, `SELECT pt.partstrat::text, COALESCE(pg_get_partkeydef(pt.partrelid), '')
			FROM pg_partitioned_table pt WHERE pt.partrelid = $1`, relOID).Scan(&partStrat, &partKeyDef); pErr == nil {
			switch partStrat {
			case "r":
				inspect.PartitionStrategy = "RANGE"
			case "l":
				inspect.PartitionStrategy = "LIST"
			case "h":
				inspect.PartitionStrategy = "HASH"
			default:
				inspect.PartitionStrategy = strings.ToUpper(partStrat)
			}
			if openIdx := strings.IndexByte(partKeyDef, '('); openIdx >= 0 && strings.HasSuffix(partKeyDef, ")") {
				inspect.PartitionExpression = strings.TrimSpace(partKeyDef[openIdx+1 : len(partKeyDef)-1])
			} else {
				inspect.PartitionExpression = strings.TrimSpace(partKeyDef)
			}
		}
		if pRows, pErr := i.q.Query(ctx, `SELECT child.relname, COALESCE(pg_get_expr(child.relpartbound, child.oid), ''),
				COALESCE(child.reltuples::bigint, 0), COALESCE(pg_relation_size(child.oid), 0),
				COALESCE(ts.spcname, ''), COALESCE(obj_description(child.oid, 'pg_class'), '')
			FROM pg_inherits inh
			JOIN pg_class child ON child.oid = inh.inhrelid
			LEFT JOIN pg_tablespace ts ON ts.oid = child.reltablespace
			WHERE inh.inhparent = $1
			ORDER BY child.relname`, relOID); pErr == nil {
			for pRows.Next() {
				var pName, pBound, pTS, pCmt string
				var pEst, pBytes int64
				if pRows.Scan(&pName, &pBound, &pEst, &pBytes, &pTS, &pCmt) == nil {
					if pEst < 0 {
						pEst = 0
					}
					rc, db := pEst, pBytes
					inspect.Partitions = append(inspect.Partitions, PartitionDef{
						Name:             pName,
						Method:           inspect.PartitionStrategy,
						Values:           strings.TrimSpace(pBound),
						Tablespace:       pTS,
						Comment:          pCmt,
						RowCountEstimate: &rc,
						DataBytes:        &db,
					})
				}
			}
			pRows.Close()
		}
	}

	// Primary key columns
	pkSet := map[string]bool{}
	pkRows, err := i.q.Query(ctx, `SELECT a.attname FROM pg_index ix
		JOIN pg_class c ON c.oid = ix.indrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_attribute a ON a.attrelid = c.oid
		JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON k.attnum = a.attnum
		WHERE ix.indisprimary AND n.nspname = $1 AND c.relname = $2
		ORDER BY k.ord`, sc, name)
	if err == nil {
		for pkRows.Next() {
			var pkCol string
			if err := pkRows.Scan(&pkCol); err == nil {
				pkSet[pkCol] = true
				inspect.PrimaryKey = append(inspect.PrimaryKey, pkCol)
			}
		}
		pkRows.Close()
	}

	// Columns
	colRows, err := i.q.Query(ctx, `SELECT a.attname, format_type(a.atttypid, a.atttypmod), NOT a.attnotnull,
		pg_get_expr(ad.adbin, ad.adrelid), COALESCE(col_description(c.oid, a.attnum), ''), a.attnum
		FROM pg_attribute a
		JOIN pg_class c ON c.oid = a.attrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		LEFT JOIN pg_attrdef ad ON ad.adrelid = a.attrelid AND ad.adnum = a.attnum
		WHERE n.nspname = $1 AND c.relname = $2 AND a.attnum > 0 AND NOT a.attisdropped
		ORDER BY a.attnum`, sc, name)
	if err != nil {
		return TableInspect{}, classifyPGErr(err)
	}
	for colRows.Next() {
		var cname, ctype, ccmt string
		var nullable bool
		var dflt *string
		var attnum int
		if err := colRows.Scan(&cname, &ctype, &nullable, &dflt, &ccmt, &attnum); err != nil {
			colRows.Close()
			return TableInspect{}, classifyPGErr(err)
		}
		autoInc := dflt != nil && strings.Contains(strings.ToLower(*dflt), "nextval(")
		inspect.Columns = append(inspect.Columns, ColumnDef{
			Name:            cname,
			Type:            ctype,
			CanonicalType:   i.dialect.MapCanonicalType(ctype),
			Nullable:        nullable,
			DefaultValue:    dflt,
			PrimaryKey:      pkSet[cname],
			AutoIncrement:   autoInc,
			Comment:         ccmt,
			OrdinalPosition: attnum,
		})
	}
	colErr := colRows.Err()
	colRows.Close()
	if colErr != nil {
		return TableInspect{}, classifyPGErr(colErr)
	}

	// Indexes
	idxRows, err := i.q.Query(ctx, `SELECT ci.relname, ix.indisunique, ix.indisprimary, am.amname,
		ARRAY(SELECT a.attname FROM unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord)
		      JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = k.attnum ORDER BY k.ord)
		FROM pg_index ix
		JOIN pg_class c ON c.oid = ix.indrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_class ci ON ci.oid = ix.indexrelid
		JOIN pg_am am ON am.oid = ci.relam
		WHERE n.nspname = $1 AND c.relname = $2 ORDER BY ci.relname`, sc, name)
	if err == nil {
		for idxRows.Next() {
			var iname, method string
			var uniq, prim bool
			var cols []string
			if err := idxRows.Scan(&iname, &uniq, &prim, &method, &cols); err == nil {
				inspect.Indexes = append(inspect.Indexes, IndexDef{
					Name: iname, Columns: cols, Unique: uniq, Primary: prim, Method: method,
				})
			}
		}
		idxRows.Close()
	}

	// Foreign keys
	fkRows, err := i.q.Query(ctx, `SELECT con.conname, rn.nspname, rc.relname,
		ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord),
		ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY AS k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord)
		FROM pg_constraint con
		JOIN pg_class c ON c.oid = con.conrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_class rc ON rc.oid = con.confrelid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE con.contype = 'f' AND n.nspname = $1 AND c.relname = $2 ORDER BY con.conname`, sc, name)
	if err == nil {
		for fkRows.Next() {
			var fname, rsc, rtbl string
			var cols, rcols []string
			if err := fkRows.Scan(&fname, &rsc, &rtbl, &cols, &rcols); err == nil {
				inspect.ForeignKeys = append(inspect.ForeignKeys, ForeignKeyDef{
					Name: fname, Columns: cols, RefSchema: rsc, RefTable: rtbl, RefColumns: rcols,
				})
			}
		}
		fkRows.Close()
	}

	// Check constraints
	chkRows, err := i.q.Query(ctx, `SELECT con.conname, pg_get_constraintdef(con.oid)
		FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE con.contype = 'c' AND n.nspname = $1 AND c.relname = $2 ORDER BY con.conname`, sc, name)
	if err == nil {
		for chkRows.Next() {
			var cname, expr string
			if err := chkRows.Scan(&cname, &expr); err == nil {
				inspect.Checks = append(inspect.Checks, CheckConstraintDef{Name: cname, Expression: expr})
			}
		}
		chkRows.Close()
	}

	// Triggers
	trigRows, err := i.q.Query(ctx, `SELECT t.tgname, pg_get_triggerdef(t.oid), t.tgenabled <> 'D'
		FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
		WHERE NOT t.tgisinternal AND n.nspname = $1 AND c.relname = $2 ORDER BY t.tgname`, sc, name)
	if err == nil {
		for trigRows.Next() {
			var tname, def string
			var en bool
			if err := trigRows.Scan(&tname, &def, &en); err == nil {
				timing, ev := parseTriggerTimingEvent(def)
				body, whenCond := NormalizeTriggerBody("postgresql", def)
				e := en
				inspect.Triggers = append(inspect.Triggers, TriggerDef{
					Name:          tname,
					TableName:     name,
					Timing:        timing,
					Event:         ev,
					Statement:     body,
					WhenCondition: whenCond,
					Enabled:       &e,
				})
			}
		}
		trigRows.Close()
	}

	if inspect.Kind == "table" {
		if stmt, extraIdx, err := buildCreateTableSQL(i.dialect, database, sc, inspect, false); err == nil {
			parts := make([]string, 0, 1+len(extraIdx))
			parts = append(parts, stmt+";")
			for _, ex := range extraIdx {
				parts = append(parts, ex+";")
			}
			inspect.DDL = strings.Join(parts, "\n")
		}
	} else if ddl, err := i.GetDDL(ctx, database, sc, inspect.Kind, name); err == nil {
		inspect.DDL = ddl
		if inspect.Kind == "view" || inspect.Kind == "materialized_view" {
			inspect.Definition = ddl
			inspect.View = &ViewDef{
				Name:         name,
				QuerySQL:     StripCreateViewPrefix(ddl),
				Materialized: inspect.Kind == "materialized_view",
			}
		}
	}
	return inspect, nil
}

func (i *pgIntrospector) GetDDL(ctx context.Context, database, schema, kind, name string) (string, error) {
	sc := i.resolveSchema(schema)
	switch kind {
	case "view":
		var def string
		err := i.q.QueryRow(ctx, `SELECT pg_get_viewdef(c.oid, true) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, sc, name).Scan(&def)
		if err != nil {
			return "", classifyPGErr(err)
		}
		return fmt.Sprintf("CREATE OR REPLACE VIEW %s AS\n%s", i.dialect.QuoteTable("", sc, name), def), nil
	case "materialized_view":
		var def string
		err := i.q.QueryRow(ctx, `SELECT pg_get_viewdef(c.oid, true) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`, sc, name).Scan(&def)
		if err != nil {
			return "", classifyPGErr(err)
		}
		return fmt.Sprintf("CREATE MATERIALIZED VIEW %s AS\n%s", i.dialect.QuoteTable("", sc, name), def), nil
	case "index":
		var def string
		err := i.q.QueryRow(ctx, `SELECT indexdef FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`, sc, name).Scan(&def)
		if err != nil {
			return "", classifyPGErr(err)
		}
		return def, nil
	case "function", "procedure":
		proKind := "f"
		if kind == "procedure" {
			proKind = "p"
		}
		var def string
		err := i.q.QueryRow(ctx, `SELECT pg_get_functiondef(p.oid) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1 AND p.proname = $2 AND p.prokind = $3 ORDER BY p.oid LIMIT 1`, sc, name, proKind).Scan(&def)
		if err != nil {
			return "", classifyPGErr(err)
		}
		return strings.TrimSpace(def), nil
	case "trigger":
		var def string
		err := i.q.QueryRow(ctx, `SELECT pg_get_triggerdef(t.oid) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE NOT t.tgisinternal AND n.nspname = $1 AND t.tgname = $2 ORDER BY t.oid LIMIT 1`, sc, name).Scan(&def)
		if err != nil {
			return "", classifyPGErr(err)
		}
		return strings.TrimSpace(def), nil
	case "sequence":
		insp, err := i.InspectObject(ctx, database, sc, "sequence", name)
		if err != nil {
			return "", err
		}
		return insp.DDL, nil
	case "table":
		insp, err := i.InspectObject(ctx, database, sc, "table", name)
		if err != nil {
			return "", err
		}
		return insp.DDL, nil
	default:
		return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "暂不支持查看该 PostgreSQL 对象的完整 DDL")
	}
}

func (i *pgIntrospector) DropObject(ctx context.Context, _, schema, kind, name string, cascade, ifExists bool) (string, error) {
	sc := i.resolveSchema(schema)
	kw := strings.ToUpper(strings.ReplaceAll(kind, "_", " "))
	switch kw {
	case "DATABASE", "SCHEMA", "TABLE", "VIEW", "MATERIALIZED VIEW", "SEQUENCE", "INDEX", "FUNCTION", "PROCEDURE":
	default:
		return "", rpc.Error("BAD_PARAMS", "PostgreSQL 不支持删除该对象类型")
	}
	ie := ""
	if ifExists {
		ie = "IF EXISTS "
	}
	target := i.dialect.QuoteTable("", sc, name)
	if kw == "DATABASE" || kw == "SCHEMA" {
		target = i.dialect.QuoteIdent(name)
	}
	ddl := fmt.Sprintf("DROP %s %s%s", kw, ie, target)
	if cascade && kw != "DATABASE" {
		ddl += " CASCADE"
	}
	if _, err := i.q.Exec(ctx, ddl); err != nil {
		return "", classifyPGErr(err)
	}
	return ddl, nil
}

func (i *pgIntrospector) RenameObject(ctx context.Context, _, schema, kind, name, newName string) (string, error) {
	sc := i.resolveSchema(schema)
	kw := strings.ToUpper(strings.ReplaceAll(kind, "_", " "))
	switch kw {
	case "TABLE", "VIEW", "MATERIALIZED VIEW", "SEQUENCE", "INDEX":
	default:
		return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "PostgreSQL 不支持直接重命名该对象类型")
	}
	ddl := fmt.Sprintf("ALTER %s %s RENAME TO %s", kw, i.dialect.QuoteTable("", sc, name), i.dialect.QuoteIdent(newName))
	if _, err := i.q.Exec(ctx, ddl); err != nil {
		return "", classifyPGErr(err)
	}
	return ddl, nil
}

func (i *pgIntrospector) TruncateTable(ctx context.Context, _, schema, name string, cascade, restartIdentity bool) (string, error) {
	sc := i.resolveSchema(schema)
	ddl := "TRUNCATE TABLE " + i.dialect.QuoteTable("", sc, name)
	if restartIdentity {
		ddl += " RESTART IDENTITY"
	}
	if cascade {
		ddl += " CASCADE"
	}
	if _, err := i.q.Exec(ctx, ddl); err != nil {
		return "", classifyPGErr(err)
	}
	return ddl, nil
}

func (i *pgIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, schema string) (CompletionIndex, error) {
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
	rows, err := i.q.Query(ctx, `SELECT c.relname, c.relkind::text, a.attname, format_type(a.atttypid, a.atttypmod)
		FROM pg_class c
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
		WHERE n.nspname = $1 AND c.relkind IN ('r','p','v','m')
		ORDER BY c.relname, a.attnum`, sc)
	if err != nil {
		return idx, classifyPGErr(err)
	}
	defer rows.Close()
	tblMap := map[string]*CompletionTable{}
	var order []string
	for rows.Next() {
		var tName, rKind, cName, cType string
		if err := rows.Scan(&tName, &rKind, &cName, &cType); err != nil {
			return idx, err
		}
		ct, ok := tblMap[tName]
		if !ok {
			k := "table"
			if rKind == "v" {
				k = "view"
			} else if rKind == "m" {
				k = "materialized_view"
			}
			ct = &CompletionTable{Schema: sc, Name: tName, Kind: k}
			tblMap[tName] = ct
			order = append(order, tName)
		}
		ct.Columns = append(ct.Columns, CompletionColumn{Name: cName, Type: cType})
	}
	for _, n := range order {
		idx.Tables = append(idx.Tables, *tblMap[n])
	}
	return idx, rows.Err()
}

func isTLSError(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "tls") || strings.Contains(msg, "ssl") || strings.Contains(msg, "server refused tls")
}

func classifyPGErr(err error) error {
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
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "28P01", "28000":
			return rpc.Error("DB_AUTH_FAILED", "PostgreSQL 身份验证失败，请检查用户名与密码")
		case "25006":
			return rpc.Error("DB_READ_ONLY", "PostgreSQL 会话或事务处于只读模式，已拦截写入操作")
		case "57014":
			return rpc.Error("DB_QUERY_CANCELLED", "PostgreSQL 查询已被服务端取消")
		default:
			return rpc.Error("DB_QUERY_FAILED", sqlutil.RedactSQL(fmt.Sprintf("PostgreSQL [%s]: %s", pgErr.Code, pgErr.Message)))
		}
	}
	if isTLSError(err) {
		return rpc.Error("DB_TLS_FAILED", "PostgreSQL TLS 握手或证书校验失败")
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "connection refused") || strings.Contains(msg, "no such host") || strings.Contains(msg, "i/o timeout") {
		return rpc.Retry("DB_CONNECT_FAILED", "无法连接到 PostgreSQL 服务器")
	}
	safe := sqlutil.RedactSQL(err.Error())
	if !strings.HasPrefix(safe, "PostgreSQL") {
		safe = "PostgreSQL 查询失败：" + safe
	}
	return rpc.Error("DB_QUERY_FAILED", safe)
}
