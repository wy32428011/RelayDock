package driver

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/go-sql-driver/mysql"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&mysqlDriver{engine: "mysql"})
	Register(&mysqlDriver{engine: "mariadb"})
}

var mysqlCapabilities = Capabilities{
	Transactions:      true,
	Savepoints:        true,
	Schemas:           false,
	Views:             true,
	MaterializedViews: false,
	Routines:          true,
	Triggers:          true,
	Events:            true,
	Sequences:         false,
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

type mysqlDialect struct {
	engine string
}

func (d mysqlDialect) Engine() string {
	if d.engine == "mariadb" {
		return "mariadb"
	}
	return "mysql"
}
func (mysqlDialect) QuoteIdent(name string) string {
	return "`" + strings.ReplaceAll(name, "`", "``") + "`"
}
func (d mysqlDialect) QuoteTable(database, _, table string) string {
	if database != "" {
		return d.QuoteIdent(database) + "." + d.QuoteIdent(table)
	}
	return d.QuoteIdent(table)
}
func (mysqlDialect) Placeholder(_ int) string              { return "?" }
func (mysqlDialect) MapCanonicalType(dbType string) string { return MapCanonicalTypeCommon(dbType) }
func (mysqlDialect) FormatLiteral(v any) string {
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
		return quoteMySQLString(val.Preview)
	default:
		return quoteMySQLString(fmt.Sprint(val))
	}
}

func quoteMySQLString(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `'`, `\'`, "\x00", `\0`, "\n", `\n`, "\r", `\r`)
	return "'" + r.Replace(s) + "'"
}

func (mysqlDialect) BuiltinFunctions() []string {
	return []string{
		"COUNT", "SUM", "AVG", "MIN", "MAX", "GROUP_CONCAT",
		"CONCAT", "CONCAT_WS", "SUBSTRING", "LEFT", "RIGHT", "LENGTH", "CHAR_LENGTH",
		"LOWER", "UPPER", "TRIM", "REPLACE", "IF", "IFNULL", "COALESCE", "NULLIF",
		"NOW", "CURDATE", "CURTIME", "DATE_FORMAT", "DATE_ADD", "DATE_SUB", "DATEDIFF", "UNIX_TIMESTAMP", "FROM_UNIXTIME",
		"JSON_EXTRACT", "JSON_UNQUOTE", "JSON_OBJECT", "JSON_ARRAY", "CAST", "CONVERT",
		"DATABASE", "VERSION", "USER", "CONNECTION_ID", "LAST_INSERT_ID", "ROW_COUNT",
	}
}
func (mysqlDialect) BuiltinKeywords() []string {
	return []string{
		"SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "GROUP BY",
		"HAVING", "ORDER BY", "LIMIT", "OFFSET", "INSERT INTO", "ON DUPLICATE KEY UPDATE",
		"UPDATE", "SET", "DELETE FROM", "SHOW DATABASES", "SHOW TABLES", "SHOW CREATE TABLE",
		"SHOW INDEX FROM", "SHOW PROCESSLIST", "DESCRIBE", "EXPLAIN", "START TRANSACTION", "COMMIT", "ROLLBACK",
	}
}

type mysqlDriver struct {
	engine string
}

func (d *mysqlDriver) Engine() string             { return d.engine }
func (d *mysqlDriver) Capabilities() Capabilities { return mysqlCapabilities }
func (d *mysqlDriver) Dialect() Dialect           { return mysqlDialect{engine: d.engine} }

type mysqlReg struct {
	netName string
	tlsName string
}

func (r mysqlReg) cleanup() {
	if r.netName != "" {
		mysql.DeregisterDialContext(r.netName)
	}
	if r.tlsName != "" {
		mysql.DeregisterTLSConfig(r.tlsName)
	}
}

// ResolveMySQLLocation parses a MySQL/MariaDB/TiDB timezone option (IANA zone name, "UTC", "Local",
// or fixed offset like "+08:00" / "-05:00" / "UTC+8"). Invalid values gracefully fall back to UTC
// and return a human-readable warning message.
func ResolveMySQLLocation(tz string) (*time.Location, string) {
	raw := strings.TrimSpace(tz)
	if raw == "" || strings.EqualFold(raw, "UTC") || strings.EqualFold(raw, "Z") {
		return time.UTC, ""
	}
	if strings.EqualFold(raw, "Local") || strings.EqualFold(raw, "SYSTEM") {
		return time.Local, ""
	}
	if loc, err := time.LoadLocation(raw); err == nil && loc != nil {
		return loc, ""
	}
	// Support fixed numeric UTC offsets like "+08:00", "-05:30", "UTC+8", "GMT+08:00"
	clean := raw
	for _, pfx := range []string{"UTC", "utc", "GMT", "gmt"} {
		if strings.HasPrefix(clean, pfx) {
			clean = strings.TrimSpace(strings.TrimPrefix(clean, pfx))
			break
		}
	}
	if len(clean) >= 2 && (clean[0] == '+' || clean[0] == '-') {
		sign := 1
		if clean[0] == '-' {
			sign = -1
		}
		rest := clean[1:]
		var hrs, mins int
		var parseErr error
		if hStr, mStr, ok := strings.Cut(rest, ":"); ok {
			hrs, parseErr = strconv.Atoi(hStr)
			if parseErr == nil {
				mins, parseErr = strconv.Atoi(mStr)
			}
		} else {
			hrs, parseErr = strconv.Atoi(rest)
		}
		if parseErr == nil && hrs >= 0 && hrs <= 14 && mins >= 0 && mins < 60 {
			return time.FixedZone(raw, sign*(hrs*3600+mins*60)), ""
		}
	}
	return time.UTC, fmt.Sprintf("无效的 MySQL 时区配置 %q，已自动回退为 UTC", raw)
}

func resolveMySQLTimezoneOption(cfg ResolvedConfig, mopts *MySQLOptions) string {
	if mopts != nil && strings.TrimSpace(mopts.Timezone) != "" {
		return strings.TrimSpace(mopts.Timezone)
	}
	if cfg.Options.TiDB != nil && strings.TrimSpace(cfg.Options.TiDB.Timezone) != "" {
		return strings.TrimSpace(cfg.Options.TiDB.Timezone)
	}
	if cfg.Options.OceanBaseMySQL != nil && strings.TrimSpace(cfg.Options.OceanBaseMySQL.Timezone) != "" {
		return strings.TrimSpace(cfg.Options.OceanBaseMySQL.Timezone)
	}
	if cfg.Options.MariaDB != nil && strings.TrimSpace(cfg.Options.MariaDB.Timezone) != "" {
		return strings.TrimSpace(cfg.Options.MariaDB.Timezone)
	}
	if cfg.Options.MySQL != nil && strings.TrimSpace(cfg.Options.MySQL.Timezone) != "" {
		return strings.TrimSpace(cfg.Options.MySQL.Timezone)
	}
	return ""
}

func buildMySQLConfig(cfg ResolvedConfig) (*mysql.Config, mysqlReg, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 3306
	}
	timeout := 30 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	mopts := cfg.Options.MySQL
	if cfg.Engine == "mariadb" && cfg.Options.MariaDB != nil {
		mopts = cfg.Options.MariaDB
	}
	if mopts != nil && mopts.ConnectTimeoutSeconds > 0 {
		timeout = time.Duration(mopts.ConnectTimeoutSeconds) * time.Second
	}

	mc := mysql.NewConfig()
	mc.User = cfg.Username
	mc.Passwd = cfg.Password
	mc.Addr = net.JoinHostPort(host, strconv.Itoa(port))
	mc.DBName = cfg.DatabaseName
	mc.Timeout = timeout
	mc.ParseTime = true
	mc.Loc = time.UTC
	if tzOpt := resolveMySQLTimezoneOption(cfg, mopts); tzOpt != "" {
		loc, warn := ResolveMySQLLocation(tzOpt)
		mc.Loc = loc
		if warn != "" {
			log.Printf("[dbms/mysql] %s", warn)
		}
	}
	mc.AllowNativePasswords = true
	if mopts != nil {
		if mopts.AllowNativePasswords != nil {
			mc.AllowNativePasswords = *mopts.AllowNativePasswords
		}
		if mopts.AllowCleartextPasswords != nil {
			mc.AllowCleartextPasswords = *mopts.AllowCleartextPasswords
		}
		if mopts.Charset != "" {
			if mc.Params == nil {
				mc.Params = map[string]string{}
			}
			mc.Params["charset"] = mopts.Charset
		}
		if mopts.Collation != "" {
			mc.Collation = mopts.Collation
		}
	}

	var reg mysqlReg
	if cfg.Dialer != nil && cfg.Dialer.DialContext != nil {
		reg.netName = "rd-" + rpc.ID()
		dialFn := cfg.Dialer.DialContext
		mysql.RegisterDialContext(reg.netName, func(ctx context.Context, addr string) (net.Conn, error) {
			return dialFn(ctx, "tcp", addr)
		})
		mc.Net = reg.netName
	} else {
		mc.Net = "tcp"
	}

	tlsMode := strings.ToLower(strings.TrimSpace(cfg.TLSMode))
	switch tlsMode {
	case "", "disabled":
		mc.TLSConfig = "false"
	case "preferred":
		if cfg.Dialer != nil && cfg.Dialer.TLSConfig != nil {
			reg.tlsName = "rdtls-" + rpc.ID()
			if err := mysql.RegisterTLSConfig(reg.tlsName, cfg.Dialer.TLSConfig.Clone()); err != nil {
				reg.cleanup()
				return nil, mysqlReg{}, rpc.Error("DB_TLS_FAILED", "注册 MySQL TLS 配置失败")
			}
			mc.TLSConfig = reg.tlsName
		} else {
			mc.TLSConfig = "preferred"
		}
	default:
		if cfg.Dialer != nil && cfg.Dialer.TLSConfig != nil {
			reg.tlsName = "rdtls-" + rpc.ID()
			if err := mysql.RegisterTLSConfig(reg.tlsName, cfg.Dialer.TLSConfig.Clone()); err != nil {
				reg.cleanup()
				return nil, mysqlReg{}, rpc.Error("DB_TLS_FAILED", "注册 MySQL TLS 配置失败")
			}
			mc.TLSConfig = reg.tlsName
		} else {
			mc.TLSConfig = "skip-verify"
		}
	}

	return mc, reg, nil
}

func openMySQLDB(ctx context.Context, cfg ResolvedConfig, maxOpen int) (*sql.DB, *mysql.Config, mysqlReg, string, error) {
	mc, reg, err := buildMySQLConfig(cfg)
	if err != nil {
		return nil, nil, mysqlReg{}, "", err
	}
	connector, err := mysql.NewConnector(mc)
	if err != nil {
		reg.cleanup()
		return nil, nil, mysqlReg{}, "", classifyMySQLErr(err)
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(maxOpen)
	db.SetMaxIdleConns(min(maxOpen, 2))
	db.SetConnMaxIdleTime(5 * time.Minute)

	var version string
	if err := db.QueryRowContext(ctx, `SELECT VERSION()`).Scan(&version); err != nil {
		// If preferred TLS failed because server does not support TLS, retry with TLS disabled.
		if strings.EqualFold(cfg.TLSMode, "preferred") && strings.Contains(strings.ToLower(err.Error()), "tls") {
			_ = db.Close()
			mc.TLSConfig = "false"
			connector2, err2 := mysql.NewConnector(mc)
			if err2 == nil {
				db2 := sql.OpenDB(connector2)
				db2.SetMaxOpenConns(maxOpen)
				db2.SetMaxIdleConns(min(maxOpen, 2))
				if err3 := db2.QueryRowContext(ctx, `SELECT VERSION()`).Scan(&version); err3 == nil {
					return db2, mc, reg, version, nil
				}
				_ = db2.Close()
			}
		} else {
			_ = db.Close()
		}
		reg.cleanup()
		return nil, nil, mysqlReg{}, "", classifyMySQLErr(err)
	}
	return db, mc, reg, version, nil
}

func (d *mysqlDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	if cfg.Dialer != nil && cfg.Dialer.HTTPTunnel != nil {
		return openHTTPTunnelPool(ctx, cfg, d.engine, mysqlDialect{engine: d.engine}, mysqlCapabilities)
	}
	db, _, reg, version, err := openMySQLDB(ctx, cfg, 4)
	if err != nil {
		return nil, err
	}
	dialect := mysqlDialect{engine: d.engine}
	return &mysqlPool{
		engine:  d.engine,
		db:      db,
		reg:     reg,
		version: version,
		cfg:     cfg,
		dialect: dialect,
		intro:   &mysqlIntrospector{q: db, dialect: dialect, defaultDB: cfg.DatabaseName},
	}, nil
}

func (d *mysqlDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	if cfg.Dialer != nil && cfg.Dialer.HTTPTunnel != nil {
		return openHTTPTunnelPinned(ctx, cfg, d.engine, mysqlDialect{engine: d.engine}, mysqlCapabilities)
	}
	db, mc, reg, version, err := openMySQLDB(ctx, cfg, 2)
	if err != nil {
		return nil, err
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		_ = db.Close()
		reg.cleanup()
		return nil, classifyMySQLErr(err)
	}
	var connID int64
	_ = conn.QueryRowContext(ctx, `SELECT CONNECTION_ID()`).Scan(&connID)
	if cfg.ReadOnly {
		_, _ = conn.ExecContext(ctx, `SET SESSION transaction_read_only = 1`)
	}
	dialect := mysqlDialect{engine: d.engine}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &mysqlPinned{
		engine:      d.engine,
		db:          db,
		conn:        conn,
		mc:          mc,
		reg:         reg,
		connID:      connID,
		version:     version,
		dbName:      cfg.DatabaseName,
		ro:          cfg.ReadOnly,
		dialect:     dialect,
		intro:       &mysqlIntrospector{q: conn, dialect: dialect, defaultDB: cfg.DatabaseName},
		closeDialer: closeDialer,
	}, nil
}

type mysqlPool struct {
	engine  string
	db      *sql.DB
	reg     mysqlReg
	version string
	cfg     ResolvedConfig
	dialect mysqlDialect
	intro   *mysqlIntrospector
}

func (p *mysqlPool) Engine() string                 { return p.engine }
func (p *mysqlPool) Capabilities() Capabilities     { return mysqlCapabilities }
func (p *mysqlPool) ServerVersion() string          { return p.version }
func (p *mysqlPool) Dialect() Dialect               { return p.dialect }
func (p *mysqlPool) Ping(ctx context.Context) error { return p.db.PingContext(ctx) }
func (p *mysqlPool) Introspector() MetaIntrospector { return p.intro }
func (p *mysqlPool) KV() KVExecutor                 { return nil }
func (p *mysqlPool) Document() DocumentExecutor     { return nil }
func (p *mysqlPool) Close() error {
	err := p.db.Close()
	p.reg.cleanup()
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return err
}

type mysqlPinned struct {
	engine      string
	db          *sql.DB
	conn        *sql.Conn
	mc          *mysql.Config
	reg         mysqlReg
	connID      int64
	version     string
	dbName      string
	ro          bool
	dialect     mysqlDialect
	intro       *mysqlIntrospector
	closeDialer func()

	mu         sync.Mutex
	inTx       bool
	savepoints []string
}

func (c *mysqlPinned) Engine() string                 { return c.engine }
func (c *mysqlPinned) Capabilities() Capabilities     { return mysqlCapabilities }
func (c *mysqlPinned) ServerVersion() string          { return c.version }
func (c *mysqlPinned) DatabaseName() string           { c.mu.Lock(); defer c.mu.Unlock(); return c.dbName }
func (c *mysqlPinned) SchemaName() string             { return "" }
func (c *mysqlPinned) ReadOnly() bool                 { return c.ro }
func (c *mysqlPinned) Dialect() Dialect               { return c.dialect }
func (c *mysqlPinned) Ping(ctx context.Context) error { return c.conn.PingContext(ctx) }
func (c *mysqlPinned) Introspector() MetaIntrospector { return c.intro }
func (c *mysqlPinned) KV() KVExecutor                 { return nil }
func (c *mysqlPinned) Document() DocumentExecutor     { return nil }

func (c *mysqlPinned) UseDatabase(ctx context.Context, database, _ string) error {
	database = strings.TrimSpace(database)
	if database == "" {
		return rpc.Error("BAD_PARAMS", "数据库名称不能为空")
	}
	if _, err := c.conn.ExecContext(ctx, "USE "+c.dialect.QuoteIdent(database)); err != nil {
		return classifyMySQLErr(err)
	}
	c.mu.Lock()
	c.dbName = database
	c.intro.defaultDB = database
	c.mu.Unlock()
	return nil
}

func (c *mysqlPinned) InTransaction() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inTx
}

func (c *mysqlPinned) Savepoints() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.savepoints...)
}

func (c *mysqlPinned) TxBegin(ctx context.Context, readOnly bool, isolationLevel string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inTx {
		return rpc.Error("DB_TX_ACTIVE", "当前会话已在事务中，请先提交或回滚")
	}
	if iso := sanitizeIsolationLevel(isolationLevel); iso != "" {
		if _, err := c.conn.ExecContext(ctx, "SET TRANSACTION ISOLATION LEVEL "+iso); err != nil {
			return classifyMySQLErr(err)
		}
	}
	stmt := "START TRANSACTION"
	if readOnly || c.ro {
		stmt = "START TRANSACTION READ ONLY"
	}
	if _, err := c.conn.ExecContext(ctx, stmt); err != nil {
		return classifyMySQLErr(err)
	}
	c.inTx = true
	c.savepoints = nil
	return nil
}

func (c *mysqlPinned) TxCommit(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动中的事务")
	}
	if _, err := c.conn.ExecContext(ctx, "COMMIT"); err != nil {
		return classifyMySQLErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *mysqlPinned) TxRollback(ctx context.Context, savepoint string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动中的事务")
	}
	if sp := strings.TrimSpace(savepoint); sp != "" {
		if _, err := c.conn.ExecContext(ctx, "ROLLBACK TO SAVEPOINT "+c.dialect.QuoteIdent(sp)); err != nil {
			return classifyMySQLErr(err)
		}
		if idx := slices.Index(c.savepoints, sp); idx >= 0 {
			c.savepoints = c.savepoints[:idx+1]
		}
		return nil
	}
	if _, err := c.conn.ExecContext(ctx, "ROLLBACK"); err != nil {
		return classifyMySQLErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *mysqlPinned) TxSavepoint(ctx context.Context, action, name string) error {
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
			return classifyMySQLErr(err)
		}
		c.savepoints = append(c.savepoints, name)
	case "release":
		if _, err := c.conn.ExecContext(ctx, "RELEASE SAVEPOINT "+qName); err != nil {
			return classifyMySQLErr(err)
		}
		if idx := slices.Index(c.savepoints, name); idx >= 0 {
			c.savepoints = c.savepoints[:idx]
		}
	case "rollback":
		if _, err := c.conn.ExecContext(ctx, "ROLLBACK TO SAVEPOINT "+qName); err != nil {
			return classifyMySQLErr(err)
		}
		if idx := slices.Index(c.savepoints, name); idx >= 0 {
			c.savepoints = c.savepoints[:idx+1]
		}
	default:
		return rpc.Error("BAD_PARAMS", "不支持的保存点操作")
	}
	return nil
}

func (c *mysqlPinned) Query(ctx context.Context, sqlText string, args ...any) (RowStream, error) {
	rows, err := c.conn.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, classifyMySQLErr(err)
	}
	return NewSQLRowsStream(rows, c.dialect)
}

func (c *mysqlPinned) Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error) {
	res, err := c.conn.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, "", classifyMySQLErr(err)
	}
	toks := sqlutil.SignificantTokens("mysql", sqlText)
	if len(toks) > 0 {
		up := strings.ToUpper(toks[0].Text)
		c.mu.Lock()
		switch up {
		case "BEGIN", "START":
			c.inTx = true
		case "COMMIT":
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
	affected, _ := res.RowsAffected()
	lastID, idErr := res.LastInsertId()
	idStr := ""
	if idErr == nil && lastID > 0 {
		idStr = fmt.Sprintf("%d", lastID)
	}
	return affected, idStr, nil
}

// CancelActive sends a server-side KILL QUERY <conn_id> on a separate control connection.
func (c *mysqlPinned) CancelActive(ctx context.Context) error {
	if c.connID <= 0 || c.db == nil {
		return nil
	}
	killCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	_, err := c.db.ExecContext(killCtx, fmt.Sprintf("KILL QUERY %d", c.connID))
	return err
}

func (c *mysqlPinned) Explain(ctx context.Context, sqlText string, analyze bool, format string) (ExplainResult, error) {
	stmt := "EXPLAIN "
	outFormat := "text"
	if analyze {
		stmt = "EXPLAIN ANALYZE "
		outFormat = "tree"
	} else if format == "json" {
		stmt = "EXPLAIN FORMAT=JSON "
		outFormat = "json"
	}
	stream, err := c.Query(ctx, stmt+strings.TrimSpace(sqlText))
	if err != nil {
		return ExplainResult{}, err
	}
	defer stream.Close()

	cols := stream.Columns()
	var rows [][]any
	var rawParts []string
	var nodes []ExplainNode
	for stream.Next() {
		r, err := stream.ScanRow(nil)
		if err != nil {
			return ExplainResult{}, err
		}
		rows = append(rows, r)
		if outFormat == "json" && len(r) == 1 {
			rawParts = append(rawParts, fmt.Sprint(r[0]))
		} else {
			cells := make([]string, len(r))
			for idx, v := range r {
				cells[idx] = fmt.Sprint(v)
			}
			rawParts = append(rawParts, strings.Join(cells, " | "))
			// Map standard tabular EXPLAIN row into ExplainNode
			node := parseMySQLExplainRow(cols, r, len(nodes))
			nodes = append(nodes, node)
		}
	}
	if err := stream.Err(); err != nil {
		return ExplainResult{}, err
	}
	raw := strings.Join(rawParts, "\n")
	if outFormat == "json" && json.Valid([]byte(raw)) {
		nodes = parseMySQLJSONExplain(raw)
	}
	return ExplainResult{
		Engine:    c.engine,
		Format:    outFormat,
		Raw:       raw,
		Columns:   cols,
		Rows:      rows,
		PlanNodes: nodes,
	}, nil
}

func parseMySQLExplainRow(cols []QueryColumn, row []any, idx int) ExplainNode {
	colMap := map[string]string{}
	for i, c := range cols {
		if i < len(row) && row[i] != nil {
			colMap[strings.ToLower(c.Name)] = fmt.Sprint(row[i])
		}
	}
	access := colMap["type"]
	node := ExplainNode{
		ID:            fmt.Sprintf("%d", idx+1),
		Operation:     strings.TrimSpace(colMap["select_type"] + " " + access),
		Relation:      colMap["table"],
		AccessType:    access,
		IndexName:     colMap["key"],
		FullTableScan: strings.EqualFold(access, "ALL"),
		Extra:         colMap["extra"],
	}
	if rStr := colMap["rows"]; rStr != "" {
		if f, err := strconv.ParseFloat(rStr, 64); err == nil {
			node.EstimatedRows = &f
		}
	}
	return node
}

func parseMySQLJSONExplain(raw string) []ExplainNode {
	var doc map[string]any
	if json.Unmarshal([]byte(raw), &doc) != nil {
		return nil
	}
	var out []ExplainNode
	var walk func(v any, prefix string)
	walk = func(v any, prefix string) {
		m, ok := v.(map[string]any)
		if !ok {
			return
		}
		if tbl, ok := m["table"].(map[string]any); ok {
			access, _ := tbl["access_type"].(string)
			name, _ := tbl["table_name"].(string)
			key, _ := tbl["key"].(string)
			node := ExplainNode{
				ID:            prefix + name,
				Operation:     access,
				Relation:      name,
				AccessType:    access,
				IndexName:     key,
				FullTableScan: strings.EqualFold(access, "ALL"),
			}
			if rows, ok := tbl["rows_examined_per_scan"].(float64); ok {
				node.EstimatedRows = &rows
			}
			out = append(out, node)
		}
		for k, child := range m {
			switch c := child.(type) {
			case map[string]any:
				walk(c, prefix+k+".")
			case []any:
				for i, item := range c {
					walk(item, fmt.Sprintf("%s%s[%d].", prefix, k, i))
				}
			}
		}
	}
	walk(doc, "")
	return out
}

func (c *mysqlPinned) Close() error {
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
	c.reg.cleanup()
	if c.closeDialer != nil {
		c.closeDialer()
	}
	if err1 != nil {
		return err1
	}
	return err2
}

type mysqlIntrospector struct {
	q         sqliteQueryer
	dialect   mysqlDialect
	defaultDB string
}

func (i *mysqlIntrospector) resolveDB(database string) string {
	if strings.TrimSpace(database) != "" {
		return strings.TrimSpace(database)
	}
	return i.defaultDB
}

func (i *mysqlIntrospector) resolveDBCtx(ctx context.Context, database string) string {
	if db := i.resolveDB(database); db != "" {
		return db
	}
	var curDB string
	if err := i.q.QueryRowContext(ctx, `SELECT COALESCE(DATABASE(), '')`).Scan(&curDB); err == nil {
		return strings.TrimSpace(curDB)
	}
	return ""
}

func (i *mysqlIntrospector) ListObjects(ctx context.Context, database, _, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	if limit <= 0 {
		limit = 500
	}
	if offset < 0 {
		offset = 0
	}
	filterLower := strings.ToLower(strings.TrimSpace(filter))
	var dbName string
	if kind != "database" {
		dbName = i.resolveDBCtx(ctx, database)
	}
	var all []ObjectSummary

	switch kind {
	case "database":
		rows, err := i.q.QueryContext(ctx, `SELECT SCHEMA_NAME, DEFAULT_COLLATION_NAME FROM information_schema.SCHEMATA ORDER BY SCHEMA_NAME`)
		if err != nil {
			return nil, 0, false, classifyMySQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, col sql.NullString
			if err := rows.Scan(&name, &col); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name.String), filterLower) {
				continue
			}
			all = append(all, ObjectSummary{Kind: "database", Name: name.String, Database: name.String, Collation: col.String})
		}
		if err := rows.Err(); err != nil {
			return nil, 0, false, err
		}

	case "table", "view":
		tType := "BASE TABLE"
		if kind == "view" {
			tType = "VIEW"
		}
		rows, err := i.q.QueryContext(ctx, `SELECT TABLE_NAME, COALESCE(ENGINE,''), COALESCE(TABLE_ROWS,0), COALESCE(DATA_LENGTH,0), COALESCE(INDEX_LENGTH,0), COALESCE(TABLE_COLLATION,''), COALESCE(TABLE_COMMENT,'')
			FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = ? ORDER BY TABLE_NAME`, dbName, tType)
		if err != nil {
			return nil, 0, false, classifyMySQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, eng, col, cmt string
			var rowEst, dataLen, idxLen int64
			if err := rows.Scan(&name, &eng, &rowEst, &dataLen, &idxLen, &col, &cmt); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			re, dl, il := rowEst, dataLen, idxLen
			all = append(all, ObjectSummary{
				Kind: kind, Name: name, Database: dbName, Engine: eng,
				RowCountEstimate: &re, DataBytes: &dl, IndexBytes: &il,
				Collation: col, Comment: cmt,
			})
		}
		if err := rows.Err(); err != nil {
			return nil, 0, false, err
		}

	case "function", "procedure":
		rType := strings.ToUpper(kind)
		rows, err := i.q.QueryContext(ctx, `SELECT ROUTINE_NAME, COALESCE(ROUTINE_COMMENT,'') FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = ? ORDER BY ROUTINE_NAME`, dbName, rType)
		if err != nil {
			return nil, 0, false, classifyMySQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, cmt string
			if err := rows.Scan(&name, &cmt); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			all = append(all, ObjectSummary{Kind: kind, Name: name, Database: dbName, Comment: cmt})
		}

	case "trigger":
		rows, err := i.q.QueryContext(ctx, `SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? ORDER BY TRIGGER_NAME`, dbName)
		if err != nil {
			return nil, 0, false, classifyMySQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tbl string
			if err := rows.Scan(&name, &tbl); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			all = append(all, ObjectSummary{Kind: kind, Name: name, Database: dbName, Extra: map[string]any{"table": tbl}})
		}

	case "event":
		rows, err := i.q.QueryContext(ctx, `SELECT EVENT_NAME, COALESCE(EVENT_COMMENT,'') FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? ORDER BY EVENT_NAME`, dbName)
		if err != nil {
			return nil, 0, false, classifyMySQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, cmt string
			if err := rows.Scan(&name, &cmt); err != nil {
				return nil, 0, false, err
			}
			if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
				continue
			}
			all = append(all, ObjectSummary{Kind: kind, Name: name, Database: dbName, Comment: cmt})
		}

	case "sequence":
		rows, err := i.q.QueryContext(ctx, `SELECT TABLE_NAME, COALESCE(TABLE_COMMENT,'') FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'SEQUENCE' ORDER BY TABLE_NAME`, dbName)
		if err == nil {
			defer rows.Close()
			for rows.Next() {
				var name, cmt string
				if err := rows.Scan(&name, &cmt); err == nil {
					if filterLower != "" && !strings.Contains(strings.ToLower(name), filterLower) {
						continue
					}
					all = append(all, ObjectSummary{Kind: "sequence", Name: name, Database: dbName, Comment: cmt})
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

func (i *mysqlIntrospector) InspectObject(ctx context.Context, database, _, kind, name string) (TableInspect, error) {
	dbName := i.resolveDBCtx(ctx, database)
	inspect := TableInspect{
		Database:    dbName,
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
		rType := strings.ToUpper(kind)
		var body, dtd, det, sec, cmt, lang string
		err := i.q.QueryRowContext(ctx, `SELECT COALESCE(ROUTINE_DEFINITION,''), COALESCE(DTD_IDENTIFIER,''),
				COALESCE(IS_DETERMINISTIC,'NO'), COALESCE(SECURITY_TYPE,'DEFINER'), COALESCE(ROUTINE_COMMENT,''), COALESCE(ROUTINE_BODY,'SQL')
			FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ? AND ROUTINE_TYPE = ? AND ROUTINE_NAME = ?`, dbName, rType, name).
			Scan(&body, &dtd, &det, &sec, &cmt, &lang)
		if errors.Is(err, sql.ErrNoRows) {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("MySQL 中不存在 %s %s.%s", kind, dbName, name))
		}
		if err != nil {
			return TableInspect{}, classifyMySQLErr(err)
		}
		rt := &RoutineDef{
			Kind:          strings.ToLower(rType),
			Name:          name,
			ReturnType:    dtd,
			Language:      lang,
			Body:          body,
			Deterministic: strings.EqualFold(det, "YES"),
			Security:      sec,
			Comment:       cmt,
		}
		if pRows, pErr := i.q.QueryContext(ctx, `SELECT COALESCE(PARAMETER_NAME,''), COALESCE(PARAMETER_MODE,'IN'), COALESCE(DTD_IDENTIFIER,''), ORDINAL_POSITION
			FROM information_schema.PARAMETERS
			WHERE SPECIFIC_SCHEMA = ? AND SPECIFIC_NAME = ? AND ROUTINE_TYPE = ?
			ORDER BY ORDINAL_POSITION`, dbName, name, rType); pErr == nil {
			for pRows.Next() {
				var pName, pMode, pType string
				var ord int
				if pRows.Scan(&pName, &pMode, &pType, &ord) == nil {
					if ord == 0 {
						if rt.ReturnType == "" {
							rt.ReturnType = pType
						}
						continue
					}
					mode := strings.ToUpper(strings.TrimSpace(pMode))
					if mode == "" {
						mode = "IN"
					}
					rt.Params = append(rt.Params, RoutineParam{Name: pName, Mode: mode, Type: pType})
				}
			}
			_ = pRows.Close()
		}
		inspect.Kind = rt.Kind
		inspect.Comment = cmt
		inspect.Routine = rt
		if ddl, dErr := i.GetDDL(ctx, dbName, "", rt.Kind, name); dErr == nil && ddl != "" {
			inspect.DDL = ddl
			inspect.Definition = ddl
		} else if prev, pErr := PreviewDDL(i.dialect, DDLChangeSpec{Action: "create_" + rt.Kind, Database: dbName, Routine: rt}); pErr == nil {
			inspect.DDL = prev.SQL
			inspect.Definition = prev.SQL
		}
		return inspect, nil

	case "trigger":
		var tblName, timing, ev, stmt, orient string
		err := i.q.QueryRowContext(ctx, `SELECT EVENT_OBJECT_TABLE, ACTION_TIMING, EVENT_MANIPULATION, COALESCE(ACTION_STATEMENT,''), COALESCE(ACTION_ORIENTATION,'ROW')
			FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ? AND TRIGGER_NAME = ?`, dbName, name).
			Scan(&tblName, &timing, &ev, &stmt, &orient)
		if errors.Is(err, sql.ErrNoRows) {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("MySQL 中不存在触发器 %s.%s", dbName, name))
		}
		if err != nil {
			return TableInspect{}, classifyMySQLErr(err)
		}
		en := true
		fer := strings.EqualFold(orient, "ROW")
		inspect.Kind = "trigger"
		inspect.Triggers = []TriggerDef{{
			Name:       name,
			TableName:  tblName,
			Timing:     timing,
			Event:      ev,
			Statement:  stmt,
			ForEachRow: &fer,
			Enabled:    &en,
		}}
		if ddl, dErr := i.GetDDL(ctx, dbName, "", "trigger", name); dErr == nil && ddl != "" {
			inspect.DDL = ddl
			inspect.Definition = ddl
		}
		return inspect, nil

	case "event":
		var body, evType, intVal, intField, execAt, starts, ends, onComp, status, cmt string
		err := i.q.QueryRowContext(ctx, `SELECT COALESCE(EVENT_DEFINITION,''), COALESCE(EVENT_TYPE,''),
				COALESCE(CAST(INTERVAL_VALUE AS CHAR),''), COALESCE(INTERVAL_FIELD,''),
				COALESCE(CAST(EXECUTE_AT AS CHAR),''), COALESCE(CAST(STARTS AS CHAR),''), COALESCE(CAST(ENDS AS CHAR),''),
				COALESCE(ON_COMPLETION,''), COALESCE(STATUS,'ENABLED'), COALESCE(EVENT_COMMENT,'')
			FROM information_schema.EVENTS WHERE EVENT_SCHEMA = ? AND EVENT_NAME = ?`, dbName, name).
			Scan(&body, &evType, &intVal, &intField, &execAt, &starts, &ends, &onComp, &status, &cmt)
		if errors.Is(err, sql.ErrNoRows) {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("MySQL 中不存在定时事件 %s.%s", dbName, name))
		}
		if err != nil {
			return TableInspect{}, classifyMySQLErr(err)
		}
		sched := ""
		if strings.EqualFold(evType, "RECURRING") && intVal != "" && intField != "" {
			sched = fmt.Sprintf("EVERY %s %s", intVal, intField)
		} else if execAt != "" {
			sched = fmt.Sprintf("AT '%s'", execAt)
		}
		inspect.Kind = "event"
		inspect.Comment = cmt
		inspect.Event = &EventDef{
			Name:         name,
			Schedule:     sched,
			Body:         body,
			Status:       status,
			OnCompletion: onComp,
			Starts:       starts,
			Ends:         ends,
			Comment:      cmt,
		}
		if ddl, dErr := i.GetDDL(ctx, dbName, "", "event", name); dErr == nil && ddl != "" {
			inspect.DDL = ddl
			inspect.Definition = ddl
		}
		return inspect, nil

	case "sequence":
		seqDef := &SequenceDef{Name: name}
		target := i.dialect.QuoteTable(dbName, "", name)
		var nextNotCached, minV, maxV, startV, incV, cacheV sql.NullInt64
		var cycleOpt sql.NullInt64
		if err := i.q.QueryRowContext(ctx, `SELECT next_not_cached_value, minimum_value, maximum_value, start_value, increment, cache_size, cycle_option FROM `+target).
			Scan(&nextNotCached, &minV, &maxV, &startV, &incV, &cacheV, &cycleOpt); err == nil {
			if nextNotCached.Valid {
				v := nextNotCached.Int64
				seqDef.CurrentValue = &v
			}
			if minV.Valid {
				v := minV.Int64
				seqDef.MinValue = &v
			}
			if maxV.Valid {
				v := maxV.Int64
				seqDef.MaxValue = &v
			}
			if startV.Valid {
				v := startV.Int64
				seqDef.StartWith = &v
			}
			if incV.Valid {
				v := incV.Int64
				seqDef.IncrementBy = &v
			}
			if cacheV.Valid {
				v := cacheV.Int64
				seqDef.CacheSize = &v
			}
			seqDef.Cycle = cycleOpt.Valid && cycleOpt.Int64 != 0
		}
		ddl, dErr := i.GetDDL(ctx, dbName, "", "sequence", name)
		if dErr != nil && seqDef.StartWith == nil && seqDef.CurrentValue == nil {
			return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("MySQL/MariaDB 中不存在序列 %s.%s", dbName, name))
		}
		inspect.Kind = "sequence"
		inspect.Sequence = seqDef
		inspect.DDL = ddl
		inspect.Definition = ddl
		return inspect, nil
	}

	var tType, eng, col, cmt, rowFmt, createOpts string
	var rowEst, dataLen, idxLen sql.NullInt64
	var autoInc sql.NullInt64
	err := i.q.QueryRowContext(ctx, `SELECT COALESCE(TABLE_TYPE, 'BASE TABLE'), COALESCE(ENGINE,''), COALESCE(TABLE_COLLATION,''), COALESCE(TABLE_COMMENT,''),
			TABLE_ROWS, DATA_LENGTH, INDEX_LENGTH, AUTO_INCREMENT, COALESCE(ROW_FORMAT,''), COALESCE(CREATE_OPTIONS,'')
		FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, dbName, name).
		Scan(&tType, &eng, &col, &cmt, &rowEst, &dataLen, &idxLen, &autoInc, &rowFmt, &createOpts)
	if errors.Is(err, sql.ErrNoRows) {
		return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("MySQL 中不存在对象 %s.%s", dbName, name))
	}
	if err != nil {
		return TableInspect{}, classifyMySQLErr(err)
	}
	if tType == "VIEW" {
		inspect.Kind = "view"
	} else {
		inspect.Kind = "table"
	}
	inspect.StorageEngine = eng
	inspect.Collation = col
	if idx := strings.IndexByte(col, '_'); idx > 0 {
		inspect.Charset = col[:idx]
	}
	inspect.Comment = cmt
	inspect.RowFormat = rowFmt
	if comp, ts := ParseMySQLCreateOptions(createOpts); comp != "" || ts != "" {
		inspect.Compression = comp
		inspect.Tablespace = ts
	}
	if rowEst.Valid {
		v := rowEst.Int64
		inspect.RowCountEstimate = &v
	}
	if dataLen.Valid {
		v := dataLen.Int64
		inspect.DataBytes = &v
	}
	if idxLen.Valid {
		v := idxLen.Int64
		inspect.IndexBytes = &v
	}
	if autoInc.Valid {
		v := autoInc.Int64
		inspect.AutoIncrement = &v
	}

	// Columns
	colRows, err := i.q.QueryContext(ctx, `SELECT COALESCE(COLUMN_NAME,''), COALESCE(COLUMN_TYPE,''), COALESCE(IS_NULLABLE,''), COLUMN_DEFAULT,
			COALESCE(COLUMN_KEY,''), COALESCE(EXTRA,''), COALESCE(CHARACTER_SET_NAME,''), COALESCE(COLLATION_NAME,''),
			COALESCE(COLUMN_COMMENT,''), COALESCE(ORDINAL_POSITION, 0)
		FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, dbName, name)
	if err != nil {
		return TableInspect{}, classifyMySQLErr(err)
	}
	for colRows.Next() {
		var cname, ctype, isNull, ckey, extra, cs, coll, ccmt string
		var dflt sql.NullString
		var ord int
		if err := colRows.Scan(&cname, &ctype, &isNull, &dflt, &ckey, &extra, &cs, &coll, &ccmt, &ord); err != nil {
			_ = colRows.Close()
			return TableInspect{}, classifyMySQLErr(err)
		}
		c := ColumnDef{
			Name:            cname,
			Type:            ctype,
			CanonicalType:   i.dialect.MapCanonicalType(ctype),
			Nullable:        strings.EqualFold(isNull, "YES"),
			PrimaryKey:      ckey == "PRI",
			AutoIncrement:   strings.Contains(strings.ToLower(extra), "auto_increment"),
			Unsigned:        strings.Contains(strings.ToLower(ctype), "unsigned"),
			Charset:         cs,
			Collation:       coll,
			Comment:         ccmt,
			OrdinalPosition: ord,
		}
		if dflt.Valid {
			v := dflt.String
			c.DefaultValue = &v
		}
		if c.PrimaryKey {
			inspect.PrimaryKey = append(inspect.PrimaryKey, cname)
		}
		inspect.Columns = append(inspect.Columns, c)
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return TableInspect{}, classifyMySQLErr(colErr)
	}

	// Indexes
	idxRows, err := i.q.QueryContext(ctx, `SELECT INDEX_NAME, NON_UNIQUE, COLUMN_NAME, COALESCE(INDEX_TYPE,''), COALESCE(INDEX_COMMENT,'')
		FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`, dbName, name)
	if err == nil {
		idxMap := map[string]*IndexDef{}
		var order []string
		for idxRows.Next() {
			var iname, cname, itype, icmt string
			var nonUnique int
			if err := idxRows.Scan(&iname, &nonUnique, &cname, &itype, &icmt); err == nil {
				idx, ok := idxMap[iname]
				if !ok {
					idx = &IndexDef{
						Name:    iname,
						Unique:  nonUnique == 0,
						Primary: iname == "PRIMARY",
						Method:  itype,
						Comment: icmt,
					}
					idxMap[iname] = idx
					order = append(order, iname)
				}
				idx.Columns = append(idx.Columns, cname)
			}
		}
		_ = idxRows.Close()
		for _, k := range order {
			inspect.Indexes = append(inspect.Indexes, *idxMap[k])
		}
	}

	// Foreign keys
	fkRows, err := i.q.QueryContext(ctx, `SELECT k.CONSTRAINT_NAME, k.COLUMN_NAME, k.REFERENCED_TABLE_SCHEMA, k.REFERENCED_TABLE_NAME, k.REFERENCED_COLUMN_NAME,
		COALESCE(r.UPDATE_RULE,''), COALESCE(r.DELETE_RULE,'')
		FROM information_schema.KEY_COLUMN_USAGE k
		LEFT JOIN information_schema.REFERENTIAL_CONSTRAINTS r
		  ON r.CONSTRAINT_SCHEMA = k.TABLE_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
		WHERE k.TABLE_SCHEMA = ? AND k.TABLE_NAME = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
		ORDER BY k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, dbName, name)
	if err == nil {
		fkMap := map[string]*ForeignKeyDef{}
		var order []string
		for fkRows.Next() {
			var cname, colName, refDB, refTbl, refCol, onUpd, onDel string
			if err := fkRows.Scan(&cname, &colName, &refDB, &refTbl, &refCol, &onUpd, &onDel); err == nil {
				fk, ok := fkMap[cname]
				if !ok {
					fk = &ForeignKeyDef{
						Name: cname, RefDatabase: refDB, RefTable: refTbl, OnUpdate: onUpd, OnDelete: onDel,
					}
					fkMap[cname] = fk
					order = append(order, cname)
				}
				fk.Columns = append(fk.Columns, colName)
				fk.RefColumns = append(fk.RefColumns, refCol)
			}
		}
		_ = fkRows.Close()
		for _, k := range order {
			inspect.ForeignKeys = append(inspect.ForeignKeys, *fkMap[k])
		}
	}

	// Triggers
	trigRows, err := i.q.QueryContext(ctx, `SELECT TRIGGER_NAME, ACTION_TIMING, EVENT_MANIPULATION, ACTION_STATEMENT
		FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ? ORDER BY TRIGGER_NAME`, dbName, name)
	if err == nil {
		for trigRows.Next() {
			var tn, timing, ev, stmt string
			if err := trigRows.Scan(&tn, &timing, &ev, &stmt); err == nil {
				en := true
				inspect.Triggers = append(inspect.Triggers, TriggerDef{
					Name: tn, TableName: name, Timing: timing, Event: ev, Statement: stmt, Enabled: &en,
				})
			}
		}
		_ = trigRows.Close()
	}

	// Partitions (MySQL/MariaDB/TiDB information_schema.PARTITIONS)
	if inspect.Kind == "table" {
		partRows, pErr := i.q.QueryContext(ctx, `SELECT PARTITION_NAME, COALESCE(SUBPARTITION_NAME,''),
				COALESCE(PARTITION_METHOD,''), COALESCE(SUBPARTITION_METHOD,''),
				COALESCE(PARTITION_EXPRESSION,''), COALESCE(SUBPARTITION_EXPRESSION,''),
				COALESCE(PARTITION_DESCRIPTION,''), COALESCE(TABLE_ROWS,0), COALESCE(DATA_LENGTH,0),
				COALESCE(PARTITION_COMMENT,'')
			FROM information_schema.PARTITIONS
			WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND PARTITION_NAME IS NOT NULL
			ORDER BY PARTITION_ORDINAL_POSITION, SUBPARTITION_ORDINAL_POSITION`, dbName, name)
		if pErr == nil {
			partMap := map[string]*PartitionDef{}
			var partOrder []string
			for partRows.Next() {
				var pName, spName, pMeth, spMeth, pExpr, spExpr, pDesc, pCmt string
				var pRowsEst, pDataLen int64
				if partRows.Scan(&pName, &spName, &pMeth, &spMeth, &pExpr, &spExpr, &pDesc, &pRowsEst, &pDataLen, &pCmt) == nil {
					if inspect.PartitionStrategy == "" && pMeth != "" {
						inspect.PartitionStrategy = strings.ToUpper(strings.TrimSpace(pMeth))
					}
					if inspect.PartitionExpression == "" && pExpr != "" {
						inspect.PartitionExpression = strings.TrimSpace(pExpr)
					}
					if inspect.SubpartitionStrategy == "" && spMeth != "" {
						inspect.SubpartitionStrategy = strings.ToUpper(strings.TrimSpace(spMeth))
					}
					if inspect.SubpartitionExpression == "" && spExpr != "" {
						inspect.SubpartitionExpression = strings.TrimSpace(spExpr)
					}
					pEntry, ok := partMap[pName]
					if !ok {
						rc, db := pRowsEst, pDataLen
						pEntry = &PartitionDef{
							Name:             pName,
							Method:           strings.ToUpper(strings.TrimSpace(pMeth)),
							Expression:       strings.TrimSpace(pExpr),
							Values:           strings.TrimSpace(pDesc),
							Comment:          pCmt,
							RowCountEstimate: &rc,
							DataBytes:        &db,
						}
						partMap[pName] = pEntry
						partOrder = append(partOrder, pName)
					} else if spName != "" {
						if pEntry.RowCountEstimate != nil {
							*pEntry.RowCountEstimate += pRowsEst
						}
						if pEntry.DataBytes != nil {
							*pEntry.DataBytes += pDataLen
						}
					}
					if spName != "" {
						rc, db := pRowsEst, pDataLen
						pEntry.Subpartitions = append(pEntry.Subpartitions, PartitionDef{
							Name:             spName,
							Method:           strings.ToUpper(strings.TrimSpace(spMeth)),
							Expression:       strings.TrimSpace(spExpr),
							Comment:          pCmt,
							RowCountEstimate: &rc,
							DataBytes:        &db,
						})
					}
				}
			}
			_ = partRows.Close()
			for _, pn := range partOrder {
				inspect.Partitions = append(inspect.Partitions, *partMap[pn])
			}
		}
	}

	if ddl, err := i.GetDDL(ctx, dbName, "", inspect.Kind, name); err == nil {
		inspect.DDL = ddl
		if inspect.Kind == "view" {
			inspect.Definition = ddl
			inspect.View = &ViewDef{
				Name:     name,
				QuerySQL: StripCreateViewPrefix(ddl),
			}
		}
	}
	return inspect, nil
}

func (i *mysqlIntrospector) GetDDL(ctx context.Context, database, _, kind, name string) (string, error) {
	dbName := i.resolveDBCtx(ctx, database)
	target := i.dialect.QuoteTable(dbName, "", name)
	var query string
	var ddlCol int
	switch kind {
	case "database":
		query = "SHOW CREATE DATABASE " + i.dialect.QuoteIdent(name)
		ddlCol = 1
	case "table":
		query = "SHOW CREATE TABLE " + target
		ddlCol = 1
	case "view":
		query = "SHOW CREATE VIEW " + target
		ddlCol = 1
	case "trigger":
		query = "SHOW CREATE TRIGGER " + target
		ddlCol = 2
	case "function":
		query = "SHOW CREATE FUNCTION " + target
		ddlCol = 2
	case "procedure":
		query = "SHOW CREATE PROCEDURE " + target
		ddlCol = 2
	case "event":
		query = "SHOW CREATE EVENT " + target
		ddlCol = 3
	case "sequence":
		query = "SHOW CREATE SEQUENCE " + target
		ddlCol = 1
	default:
		return "", rpc.Error("BAD_PARAMS", "MySQL 不支持查看该对象的 DDL")
	}
	rows, err := i.q.QueryContext(ctx, query)
	if err != nil {
		return "", classifyMySQLErr(err)
	}
	defer rows.Close()
	cols, err := rows.Columns()
	if err != nil || !rows.Next() {
		return "", rpc.Error("DB_NOT_FOUND", "未获取到对象 DDL")
	}
	vals := make([]sql.NullString, len(cols))
	ptrs := make([]any, len(cols))
	for idx := range vals {
		ptrs[idx] = &vals[idx]
	}
	if err := rows.Scan(ptrs...); err != nil {
		return "", classifyMySQLErr(err)
	}
	for idx, cName := range cols {
		lc := strings.ToLower(strings.TrimSpace(cName))
		if strings.HasPrefix(lc, "create ") || lc == "sql original statement" {
			if vals[idx].Valid && vals[idx].String != "" {
				return vals[idx].String, nil
			}
		}
	}
	if ddlCol < len(vals) {
		return vals[ddlCol].String, nil
	}
	return "", nil
}

func (i *mysqlIntrospector) DropObject(ctx context.Context, database, _, kind, name string, _, ifExists bool) (string, error) {
	dbName := i.resolveDBCtx(ctx, database)
	kw := strings.ToUpper(kind)
	switch kw {
	case "DATABASE", "TABLE", "VIEW", "FUNCTION", "PROCEDURE", "TRIGGER", "EVENT":
	default:
		return "", rpc.Error("BAD_PARAMS", "MySQL 不支持删除该对象类型")
	}
	ie := ""
	if ifExists {
		ie = "IF EXISTS "
	}
	target := i.dialect.QuoteTable(dbName, "", name)
	if kw == "DATABASE" {
		target = i.dialect.QuoteIdent(name)
	}
	ddl := fmt.Sprintf("DROP %s %s%s", kw, ie, target)
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyMySQLErr(err)
	}
	return ddl, nil
}

func (i *mysqlIntrospector) RenameObject(ctx context.Context, database, _, kind, name, newName string) (string, error) {
	if kind != "table" && kind != "view" {
		return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "MySQL 仅支持重命名表或视图")
	}
	dbName := i.resolveDBCtx(ctx, database)
	ddl := fmt.Sprintf("RENAME TABLE %s TO %s", i.dialect.QuoteTable(dbName, "", name), i.dialect.QuoteTable(dbName, "", newName))
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyMySQLErr(err)
	}
	return ddl, nil
}

func (i *mysqlIntrospector) TruncateTable(ctx context.Context, database, _, name string, _, _ bool) (string, error) {
	dbName := i.resolveDBCtx(ctx, database)
	ddl := "TRUNCATE TABLE " + i.dialect.QuoteTable(dbName, "", name)
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyMySQLErr(err)
	}
	return ddl, nil
}

func (i *mysqlIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, _ string) (CompletionIndex, error) {
	dbName := i.resolveDBCtx(ctx, database)
	idx := CompletionIndex{
		ConnectionID: connID,
		Database:     dbName,
		GeneratedAt:  time.Now().UTC().Format(time.RFC3339),
		Schemas:      []string{},
		Tables:       []CompletionTable{},
		Functions:    i.dialect.BuiltinFunctions(),
		Keywords:     i.dialect.BuiltinKeywords(),
	}
	if dbName == "" {
		return idx, nil
	}
	rows, err := i.q.QueryContext(ctx, `SELECT t.TABLE_NAME, t.TABLE_TYPE, c.COLUMN_NAME, c.COLUMN_TYPE, c.COLUMN_KEY
		FROM information_schema.TABLES t
		JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
		WHERE t.TABLE_SCHEMA = ?
		ORDER BY t.TABLE_NAME, c.ORDINAL_POSITION`, dbName)
	if err != nil {
		return idx, classifyMySQLErr(err)
	}
	defer rows.Close()
	tblMap := map[string]*CompletionTable{}
	var order []string
	for rows.Next() {
		var tName, tType, cName, cType, cKey string
		if err := rows.Scan(&tName, &tType, &cName, &cType, &cKey); err != nil {
			return idx, err
		}
		ct, ok := tblMap[tName]
		if !ok {
			k := "table"
			if tType == "VIEW" {
				k = "view"
			}
			ct = &CompletionTable{Name: tName, Kind: k}
			tblMap[tName] = ct
			order = append(order, tName)
		}
		ct.Columns = append(ct.Columns, CompletionColumn{Name: cName, Type: cType, PrimaryKey: cKey == "PRI"})
	}
	for _, name := range order {
		idx.Tables = append(idx.Tables, *tblMap[name])
	}
	return idx, rows.Err()
}

func sanitizeIsolationLevel(level string) string {
	switch strings.ToUpper(strings.TrimSpace(level)) {
	case "READ UNCOMMITTED", "READ_UNCOMMITTED":
		return "READ UNCOMMITTED"
	case "READ COMMITTED", "READ_COMMITTED":
		return "READ COMMITTED"
	case "REPEATABLE READ", "REPEATABLE_READ":
		return "REPEATABLE READ"
	case "SERIALIZABLE":
		return "SERIALIZABLE"
	default:
		return ""
	}
}

func classifyMySQLErr(err error) error {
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
	var mErr *mysql.MySQLError
	if errors.As(err, &mErr) {
		switch mErr.Number {
		case 1044, 1045, 1698:
			return rpc.Error("DB_AUTH_FAILED", "MySQL/MariaDB 身份验证失败，请检查用户名与密码")
		case 1290, 1792:
			return rpc.Error("DB_READ_ONLY", "MySQL/MariaDB 实例或会话处于只读模式，已拦截写入操作")
		case 1317:
			return rpc.Error("DB_QUERY_CANCELLED", "MySQL/MariaDB 查询已被服务端中止")
		default:
			return rpc.Error("DB_QUERY_FAILED", sqlutil.RedactSQL(fmt.Sprintf("MySQL 错误 %d: %s", mErr.Number, mErr.Message)))
		}
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "tls") || strings.Contains(msg, "x509") || strings.Contains(msg, "certificate") {
		return rpc.Error("DB_TLS_FAILED", "MySQL/MariaDB TLS 握手或证书校验失败")
	}
	if strings.Contains(msg, "connection refused") || strings.Contains(msg, "no such host") || strings.Contains(msg, "i/o timeout") {
		return rpc.Retry("DB_CONNECT_FAILED", "无法连接到 MySQL/MariaDB 服务器")
	}
	safe := sqlutil.RedactSQL(err.Error())
	if !strings.HasPrefix(safe, "MySQL") {
		safe = "MySQL 查询失败：" + safe
	}
	return rpc.Error("DB_QUERY_FAILED", safe)
}
