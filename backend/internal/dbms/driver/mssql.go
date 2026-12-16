package driver

import (
	"context"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"
	"time"

	mssql "github.com/microsoft/go-mssqldb"
	"github.com/microsoft/go-mssqldb/msdsn"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&mssqlDriver{}, "sqlserver")
}

var mssqlCapabilities = Capabilities{
	Transactions:      true,
	Savepoints:        true,
	Schemas:           true,
	Views:             true,
	MaterializedViews: false,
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

type mssqlDialect struct{}

func (mssqlDialect) Engine() string { return "mssql" }
func (mssqlDialect) QuoteIdent(name string) string {
	return "[" + strings.ReplaceAll(name, "]", "]]") + "]"
}
func (d mssqlDialect) QuoteTable(database, schema, table string) string {
	if database != "" && schema != "" {
		return d.QuoteIdent(database) + "." + d.QuoteIdent(schema) + "." + d.QuoteIdent(table)
	}
	if schema != "" {
		return d.QuoteIdent(schema) + "." + d.QuoteIdent(table)
	}
	if database != "" {
		return d.QuoteIdent(database) + ".[dbo]." + d.QuoteIdent(table)
	}
	return d.QuoteIdent(table)
}
func (mssqlDialect) Placeholder(index int) string          { return fmt.Sprintf("@p%d", index) }
func (mssqlDialect) MapCanonicalType(dbType string) string { return MapCanonicalTypeCommon(dbType) }
func (mssqlDialect) FormatLiteral(v any) string {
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
		return "0x" + hex.EncodeToString(val)
	case LobRef:
		if val.Binary {
			return "0x" + val.Preview
		}
		return "N'" + strings.ReplaceAll(val.Preview, "'", "''") + "'"
	default:
		return "N'" + strings.ReplaceAll(fmt.Sprint(val), "'", "''") + "'"
	}
}
func (mssqlDialect) BuiltinFunctions() []string {
	return []string{
		"COUNT", "SUM", "AVG", "MIN", "MAX", "STRING_AGG",
		"COALESCE", "ISNULL", "NULLIF", "IIF", "CASE", "CAST", "CONVERT", "TRY_CAST", "TRY_CONVERT",
		"LEN", "DATALENGTH", "LOWER", "UPPER", "LTRIM", "RTRIM", "TRIM", "SUBSTRING", "LEFT", "RIGHT", "REPLACE", "CHARINDEX", "CONCAT",
		"GETDATE", "GETUTCDATE", "SYSDATETIME", "DATEADD", "DATEDIFF", "DATEPART", "FORMAT", "EOMONTH",
		"JSON_VALUE", "JSON_QUERY", "OPENJSON", "NEWID", "SCOPE_IDENTITY", "DB_NAME", "SCHEMA_NAME", "OBJECT_ID",
	}
}
func (mssqlDialect) BuiltinKeywords() []string {
	return []string{
		"SELECT", "TOP", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "GROUP BY",
		"HAVING", "ORDER BY", "OFFSET", "ROWS FETCH NEXT", "ROWS ONLY",
		"INSERT INTO", "VALUES", "OUTPUT", "UPDATE", "SET", "DELETE FROM", "MERGE",
		"BEGIN TRANSACTION", "COMMIT TRANSACTION", "ROLLBACK TRANSACTION", "SAVE TRANSACTION",
		"SET SHOWPLAN_TEXT ON", "EXEC", "WITH", "NOLOCK",
	}
}

type mssqlHostDialer struct {
	host string
	dial func(ctx context.Context, network, addr string) (net.Conn, error)
}

func (d mssqlHostDialer) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	return d.dial(ctx, network, addr)
}
func (d mssqlHostDialer) HostName() string { return d.host }

// BuildMSSQLConfig constructs a go-mssqldb msdsn.Config from ResolvedConfig (exported for unit tests).
func BuildMSSQLConfig(cfg ResolvedConfig) (msdsn.Config, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 1433
	}
	timeout := 30 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}

	m := msdsn.Config{
		Host:        host,
		Port:        uint64(port),
		Database:    strings.TrimSpace(cfg.DatabaseName),
		User:        cfg.Username,
		Password:    cfg.Password,
		AppName:     "RelayDock",
		DialTimeout: timeout,
		KeepAlive:   30 * time.Second,
		Encryption:  msdsn.EncryptionOff,
	}

	// Map unified TLSMode first
	switch strings.ToLower(strings.TrimSpace(cfg.TLSMode)) {
	case "disabled":
		m.Encryption = msdsn.EncryptionDisabled
	case "", "preferred":
		m.Encryption = msdsn.EncryptionOff
		m.TrustServerCertificate = true
	case "required":
		m.Encryption = msdsn.EncryptionRequired
		m.TrustServerCertificate = true
	case "verify-ca", "verify-full":
		m.Encryption = msdsn.EncryptionRequired
		m.TrustServerCertificate = false
	}

	// Apply engine-specific MSSQLOptions overrides
	if opts := cfg.Options.MSSQL; opts != nil {
		if opts.Instance != "" {
			m.Instance = strings.TrimSpace(opts.Instance)
		}
		if opts.ConnectTimeoutSeconds > 0 {
			m.DialTimeout = time.Duration(opts.ConnectTimeoutSeconds) * time.Second
		}
		if opts.PacketSize >= 512 && opts.PacketSize <= 32767 {
			m.PacketSize = uint16(opts.PacketSize)
		}
		if opts.MultiSubnetFailover {
			m.MultiSubnetFailover = true
		}
		if strings.EqualFold(opts.ApplicationIntent, "ReadOnly") || cfg.ReadOnly {
			m.ReadOnlyIntent = true
		}
		switch strings.ToLower(strings.TrimSpace(opts.Encrypt)) {
		case "disable":
			m.Encryption = msdsn.EncryptionDisabled
		case "false":
			m.Encryption = msdsn.EncryptionOff
		case "true":
			m.Encryption = msdsn.EncryptionRequired
		case "strict":
			m.Encryption = msdsn.EncryptionStrict
		}
		if opts.TrustServerCertificate != nil {
			m.TrustServerCertificate = *opts.TrustServerCertificate
		}
	} else if cfg.ReadOnly {
		m.ReadOnlyIntent = true
	}

	if cfg.Dialer != nil && cfg.Dialer.TLSConfig != nil && m.Encryption != msdsn.EncryptionDisabled {
		tc := cfg.Dialer.TLSConfig.Clone()
		if m.TrustServerCertificate {
			tc.InsecureSkipVerify = true
		}
		m.TLSConfig = tc
		if tc.ServerName != "" {
			m.HostInCertificateProvided = true
		}
	}

	return m, nil
}

type mssqlDriver struct{}

func (d *mssqlDriver) Engine() string             { return "mssql" }
func (d *mssqlDriver) Capabilities() Capabilities { return mssqlCapabilities }
func (d *mssqlDriver) Dialect() Dialect           { return mssqlDialect{} }

func openMSSQLDB(ctx context.Context, cfg ResolvedConfig, maxOpen int) (*sql.DB, string, error) {
	mcfg, err := BuildMSSQLConfig(cfg)
	if err != nil {
		return nil, "", err
	}
	connector := mssql.NewConnectorConfig(mcfg)
	if cfg.Dialer != nil && cfg.Dialer.DialContext != nil {
		connector.Dialer = mssqlHostDialer{host: mcfg.Host, dial: cfg.Dialer.DialContext}
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(maxOpen)
	db.SetMaxIdleConns(min(maxOpen, 2))
	db.SetConnMaxIdleTime(5 * time.Minute)

	var version string
	if err := db.QueryRowContext(ctx, `SELECT @@VERSION`).Scan(&version); err != nil {
		_ = db.Close()
		return nil, "", classifyMSSQLErr(err)
	}
	if idx := strings.IndexByte(version, '\n'); idx > 0 {
		version = strings.TrimSpace(version[:idx])
	}
	return db, version, nil
}

func (d *mssqlDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	db, version, err := openMSSQLDB(ctx, cfg, 4)
	if err != nil {
		return nil, err
	}
	schema := cfg.SchemaName
	if schema == "" && cfg.Options.MSSQL != nil && cfg.Options.MSSQL.Schema != "" {
		schema = cfg.Options.MSSQL.Schema
	}
	if schema == "" {
		schema = "dbo"
	}
	return &mssqlPool{
		db:      db,
		version: version,
		cfg:     cfg,
		dialect: mssqlDialect{},
		intro:   &mssqlIntrospector{q: db, dialect: mssqlDialect{}, defaultDB: cfg.DatabaseName, defaultSchema: schema},
	}, nil
}

func (d *mssqlDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	db, version, err := openMSSQLDB(ctx, cfg, 2)
	if err != nil {
		return nil, err
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		_ = db.Close()
		return nil, classifyMSSQLErr(err)
	}
	var spid int64
	_ = conn.QueryRowContext(ctx, `SELECT @@SPID`).Scan(&spid)
	curDB := cfg.DatabaseName
	if curDB == "" {
		_ = conn.QueryRowContext(ctx, `SELECT DB_NAME()`).Scan(&curDB)
	}
	schema := cfg.SchemaName
	if schema == "" && cfg.Options.MSSQL != nil && cfg.Options.MSSQL.Schema != "" {
		schema = cfg.Options.MSSQL.Schema
	}
	if schema == "" {
		schema = "dbo"
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &mssqlPinned{
		db:          db,
		conn:        conn,
		spid:        spid,
		version:     version,
		dbName:      curDB,
		schema:      schema,
		ro:          cfg.ReadOnly,
		dialect:     mssqlDialect{},
		intro:       &mssqlIntrospector{q: conn, dialect: mssqlDialect{}, defaultDB: curDB, defaultSchema: schema},
		closeDialer: closeDialer,
	}, nil
}

type mssqlPool struct {
	db      *sql.DB
	version string
	cfg     ResolvedConfig
	dialect mssqlDialect
	intro   *mssqlIntrospector
}

func (p *mssqlPool) Engine() string                 { return "mssql" }
func (p *mssqlPool) Capabilities() Capabilities     { return mssqlCapabilities }
func (p *mssqlPool) ServerVersion() string          { return p.version }
func (p *mssqlPool) Dialect() Dialect               { return p.dialect }
func (p *mssqlPool) Ping(ctx context.Context) error { return p.db.PingContext(ctx) }
func (p *mssqlPool) Introspector() MetaIntrospector { return p.intro }
func (p *mssqlPool) KV() KVExecutor                 { return nil }
func (p *mssqlPool) Document() DocumentExecutor     { return nil }
func (p *mssqlPool) Close() error {
	err := p.db.Close()
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return err
}

type mssqlPinned struct {
	db          *sql.DB
	conn        *sql.Conn
	spid        int64
	version     string
	dbName      string
	schema      string
	ro          bool
	dialect     mssqlDialect
	intro       *mssqlIntrospector
	closeDialer func()

	mu         sync.Mutex
	inTx       bool
	savepoints []string
}

func (c *mssqlPinned) Engine() string                 { return "mssql" }
func (c *mssqlPinned) Capabilities() Capabilities     { return mssqlCapabilities }
func (c *mssqlPinned) ServerVersion() string          { return c.version }
func (c *mssqlPinned) DatabaseName() string           { c.mu.Lock(); defer c.mu.Unlock(); return c.dbName }
func (c *mssqlPinned) SchemaName() string             { c.mu.Lock(); defer c.mu.Unlock(); return c.schema }
func (c *mssqlPinned) ReadOnly() bool                 { return c.ro }
func (c *mssqlPinned) Dialect() Dialect               { return c.dialect }
func (c *mssqlPinned) Ping(ctx context.Context) error { return c.conn.PingContext(ctx) }
func (c *mssqlPinned) Introspector() MetaIntrospector { return c.intro }
func (c *mssqlPinned) KV() KVExecutor                 { return nil }
func (c *mssqlPinned) Document() DocumentExecutor     { return nil }

func (c *mssqlPinned) UseDatabase(ctx context.Context, database, schema string) error {
	database = strings.TrimSpace(database)
	schema = strings.TrimSpace(schema)
	if database != "" {
		if _, err := c.conn.ExecContext(ctx, "USE "+c.dialect.QuoteIdent(database)); err != nil {
			return classifyMSSQLErr(err)
		}
	}
	c.mu.Lock()
	if database != "" {
		c.dbName = database
		c.intro.defaultDB = database
	}
	if schema != "" {
		c.schema = schema
		c.intro.defaultSchema = schema
	}
	c.mu.Unlock()
	return nil
}

func (c *mssqlPinned) InTransaction() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.inTx
}

func (c *mssqlPinned) Savepoints() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]string(nil), c.savepoints...)
}

func (c *mssqlPinned) TxBegin(ctx context.Context, _ bool, isolationLevel string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.inTx {
		return rpc.Error("DB_TX_ACTIVE", "当前会话已存在活动事务")
	}
	if iso := sanitizeIsolationLevel(isolationLevel); iso != "" {
		if _, err := c.conn.ExecContext(ctx, "SET TRANSACTION ISOLATION LEVEL "+iso); err != nil {
			return classifyMSSQLErr(err)
		}
	}
	if _, err := c.conn.ExecContext(ctx, "BEGIN TRANSACTION"); err != nil {
		return classifyMSSQLErr(err)
	}
	c.inTx = true
	c.savepoints = nil
	return nil
}

func (c *mssqlPinned) TxCommit(ctx context.Context) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动的数据库事务")
	}
	if _, err := c.conn.ExecContext(ctx, "COMMIT TRANSACTION"); err != nil {
		return classifyMSSQLErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *mssqlPinned) TxRollback(ctx context.Context, savepoint string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.inTx {
		return rpc.Error("DB_TX_REQUIRED", "当前没有活动的数据库事务")
	}
	if strings.TrimSpace(savepoint) != "" {
		return c.rollbackToSavepointLocked(ctx, savepoint)
	}
	if _, err := c.conn.ExecContext(ctx, "ROLLBACK TRANSACTION"); err != nil {
		return classifyMSSQLErr(err)
	}
	c.inTx = false
	c.savepoints = nil
	return nil
}

func (c *mssqlPinned) TxSavepoint(ctx context.Context, action, name string) error {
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
		if _, err := c.conn.ExecContext(ctx, "SAVE TRANSACTION "+c.dialect.QuoteIdent(name)); err != nil {
			return classifyMSSQLErr(err)
		}
		if !slices.Contains(c.savepoints, name) {
			c.savepoints = append(c.savepoints, name)
		}
		return nil
	case "release":
		// SQL Server does not require explicit RELEASE SAVEPOINT; remove from local tracking stack.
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

func (c *mssqlPinned) rollbackToSavepointLocked(ctx context.Context, name string) error {
	name = strings.TrimSpace(name)
	if !isSafeSavepointName(name) {
		return rpc.Error("BAD_PARAMS", "保存点名称无效")
	}
	if _, err := c.conn.ExecContext(ctx, "ROLLBACK TRANSACTION "+c.dialect.QuoteIdent(name)); err != nil {
		return classifyMSSQLErr(err)
	}
	if idx := slices.Index(c.savepoints, name); idx >= 0 {
		c.savepoints = c.savepoints[:idx+1]
	}
	return nil
}

func (c *mssqlPinned) Query(ctx context.Context, sqlText string, args ...any) (RowStream, error) {
	rows, err := c.conn.QueryContext(ctx, sqlText, args...)
	if err != nil {
		return nil, classifyMSSQLErr(err)
	}
	return NewSQLRowsStream(rows, c.dialect)
}

func (c *mssqlPinned) Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error) {
	res, err := c.conn.ExecContext(ctx, sqlText, args...)
	if err != nil {
		return 0, "", classifyMSSQLErr(err)
	}
	aff, _ := res.RowsAffected()
	return aff, "", nil
}

// BulkInsert loads rows directly via SQL Server TDS Bulk Copy (mssql.CopyIn).
func (c *mssqlPinned) BulkInsert(ctx context.Context, database, schema, table string, columns []string, rows [][]any) (int64, error) {
	if c.ro {
		return 0, rpc.Error("DB_READ_ONLY", "当前 SQL Server 连接处于只读模式，禁止执行 Bulk Copy 批量导入")
	}
	if len(rows) == 0 || len(columns) == 0 {
		return 0, nil
	}
	targetDB := strings.TrimSpace(database)
	targetSchema := strings.TrimSpace(schema)
	if targetSchema == "" {
		targetSchema = strings.TrimSpace(c.SchemaName())
	}
	targetTable := c.dialect.QuoteTable(targetDB, targetSchema, table)
	copySQL := mssql.CopyIn(targetTable, mssql.BulkOptions{KeepNulls: true}, columns...)

	stmt, err := c.conn.PrepareContext(ctx, copySQL)
	if err != nil {
		return 0, classifyMSSQLErr(err)
	}
	defer stmt.Close()

	for _, row := range rows {
		if err := ctx.Err(); err != nil {
			return 0, err
		}
		args := make([]any, len(columns))
		for i := range columns {
			if i < len(row) {
				args[i] = row[i]
			}
		}
		if _, err := stmt.ExecContext(ctx, args...); err != nil {
			return 0, classifyMSSQLErr(err)
		}
	}
	res, err := stmt.ExecContext(ctx)
	if err != nil {
		return 0, classifyMSSQLErr(err)
	}
	aff, err := res.RowsAffected()
	if err != nil || aff <= 0 {
		return int64(len(rows)), nil
	}
	return aff, nil
}

// CancelActive relies on TDS attention (context cancellation) plus server-side KILL SPID fallback if needed.
func (c *mssqlPinned) CancelActive(ctx context.Context) error {
	if c.spid <= 0 || c.db == nil {
		return nil
	}
	killCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	// Best effort: TDS attention packet is sent automatically by go-mssqldb on context cancel;
	// KILL is only attempted if caller explicitly cancels a wedged backend query.
	_, _ = c.db.ExecContext(killCtx, fmt.Sprintf("KILL %d", c.spid))
	return nil
}

func (c *mssqlPinned) Explain(ctx context.Context, sqlText string, analyze bool, _ string) (ExplainResult, error) {
	if analyze {
		if _, err := c.conn.ExecContext(ctx, "SET STATISTICS PROFILE ON"); err != nil {
			return ExplainResult{}, classifyMSSQLErr(err)
		}
		defer func() { _, _ = c.conn.ExecContext(context.Background(), "SET STATISTICS PROFILE OFF") }()
	} else {
		if _, err := c.conn.ExecContext(ctx, "SET SHOWPLAN_TEXT ON"); err != nil {
			return ExplainResult{}, classifyMSSQLErr(err)
		}
		defer func() { _, _ = c.conn.ExecContext(context.Background(), "SET SHOWPLAN_TEXT OFF") }()
	}

	rows, err := c.conn.QueryContext(ctx, sqlText)
	if err != nil {
		return ExplainResult{}, classifyMSSQLErr(err)
	}
	defer rows.Close()

	var allLines []string
	var nodes []ExplainNode
	var cols []QueryColumn
	var outRows [][]any

	collectSet := func() error {
		stream, sErr := NewSQLRowsStream(rows, c.dialect)
		if sErr != nil {
			return sErr
		}
		cCols := stream.Columns()
		if len(cols) == 0 {
			cols = cCols
		}
		for rows.Next() {
			r, rErr := stream.ScanRow(nil)
			if rErr != nil {
				return rErr
			}
			outRows = append(outRows, r)
			parts := make([]string, 0, len(r))
			for _, v := range r {
				if v != nil {
					parts = append(parts, fmt.Sprint(v))
				}
			}
			line := strings.Join(parts, " | ")
			allLines = append(allLines, line)
			trimmed := strings.TrimSpace(line)
			if trimmed != "" {
				nodes = append(nodes, ExplainNode{
					ID:            fmt.Sprintf("step-%d", len(nodes)+1),
					Operation:     trimmed,
					FullTableScan: strings.Contains(strings.ToUpper(trimmed), "TABLE SCAN") || strings.Contains(strings.ToUpper(trimmed), "CLUSTERED INDEX SCAN"),
				})
			}
		}
		return rows.Err()
	}

	if err := collectSet(); err != nil {
		return ExplainResult{}, classifyMSSQLErr(err)
	}
	for rows.NextResultSet() {
		if err := collectSet(); err != nil {
			return ExplainResult{}, classifyMSSQLErr(err)
		}
	}

	return ExplainResult{
		Engine:    "mssql",
		Format:    "text",
		Raw:       strings.Join(allLines, "\n"),
		Columns:   cols,
		Rows:      outRows,
		PlanNodes: nodes,
	}, nil
}

func (c *mssqlPinned) Close() error {
	c.mu.Lock()
	inTx := c.inTx
	c.inTx = false
	c.savepoints = nil
	c.mu.Unlock()
	if inTx {
		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, _ = c.conn.ExecContext(ctx, "ROLLBACK TRANSACTION")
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

// --- MSSQL MetaIntrospector ---

type mssqlIntrospector struct {
	q             sqlQueryable
	dialect       mssqlDialect
	defaultDB     string
	defaultSchema string
}

func (i *mssqlIntrospector) resolveSchema(schema string) string {
	if strings.TrimSpace(schema) != "" {
		return strings.TrimSpace(schema)
	}
	if i.defaultSchema != "" {
		return i.defaultSchema
	}
	return "dbo"
}

func (i *mssqlIntrospector) sysPrefix(database string) string {
	db := strings.TrimSpace(database)
	if db != "" && !strings.EqualFold(db, i.defaultDB) {
		return i.dialect.QuoteIdent(db) + ".sys."
	}
	return "sys."
}

func (i *mssqlIntrospector) infoSchemaPrefix(database string) string {
	db := strings.TrimSpace(database)
	if db != "" && !strings.EqualFold(db, i.defaultDB) {
		return i.dialect.QuoteIdent(db) + ".INFORMATION_SCHEMA."
	}
	return "INFORMATION_SCHEMA."
}

func (i *mssqlIntrospector) ListObjects(ctx context.Context, database, schema, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	sc := i.resolveSchema(schema)
	sys := i.sysPrefix(database)
	infoSchema := i.infoSchemaPrefix(database)
	var items []ObjectSummary

	switch kind {
	case "database":
		rows, err := i.q.QueryContext(ctx, `SELECT name, COALESCE(collation_name, '') FROM sys.databases ORDER BY name`)
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, col string
			if err := rows.Scan(&name, &col); err == nil {
				items = append(items, ObjectSummary{Kind: "database", Name: name, Collation: col})
			}
		}
	case "schema":
		rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT name FROM %sschemas WHERE name NOT IN ('INFORMATION_SCHEMA','sys','guest','db_owner','db_accessadmin','db_securityadmin','db_ddladmin','db_backupoperator','db_datareader','db_datawriter','db_denydatareader','db_denydatawriter') ORDER BY name`, sys))
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: "schema", Database: database, Name: name})
			}
		}
	case "table":
		rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT t.name, COALESCE(SUM(p.rows), 0)
			FROM %stables t
			JOIN %sschemas s ON s.schema_id = t.schema_id
			LEFT JOIN %spartitions p ON p.object_id = t.object_id AND p.index_id IN (0, 1)
			WHERE s.name = @p1
			GROUP BY t.name
			ORDER BY t.name`, sys, sys, sys), sc)
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			var rowCnt int64
			if err := rows.Scan(&name, &rowCnt); err == nil {
				rc := rowCnt
				items = append(items, ObjectSummary{Kind: "table", Database: database, Schema: sc, Name: name, RowCountEstimate: &rc})
			}
		}
	case "view":
		rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT v.name FROM %sviews v JOIN %sschemas s ON s.schema_id = v.schema_id WHERE s.name = @p1 ORDER BY v.name`, sys, sys), sc)
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: "view", Database: database, Schema: sc, Name: name})
			}
		}
	case "function", "procedure":
		rType := "FUNCTION"
		if kind == "procedure" {
			rType = "PROCEDURE"
		}
		rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT ROUTINE_NAME FROM %sROUTINES WHERE ROUTINE_SCHEMA = @p1 AND ROUTINE_TYPE = @p2 ORDER BY ROUTINE_NAME`, infoSchema), sc, rType)
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: kind, Database: database, Schema: sc, Name: name})
			}
		}
	case "trigger":
		rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT tr.name, o.name
			FROM %striggers tr
			JOIN %sobjects o ON o.object_id = tr.parent_id
			JOIN %sschemas s ON s.schema_id = o.schema_id
			WHERE s.name = @p1 ORDER BY tr.name`, sys, sys, sys), sc)
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tbl string
			if err := rows.Scan(&name, &tbl); err == nil {
				items = append(items, ObjectSummary{Kind: "trigger", Database: database, Schema: sc, Name: name, Extra: map[string]any{"table": tbl}})
			}
		}
	case "sequence":
		rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT seq.name FROM %ssequences seq JOIN %sschemas s ON s.schema_id = seq.schema_id WHERE s.name = @p1 ORDER BY seq.name`, sys, sys), sc)
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name string
			if err := rows.Scan(&name); err == nil {
				items = append(items, ObjectSummary{Kind: "sequence", Database: database, Schema: sc, Name: name})
			}
		}
	case "index":
		rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT ix.name, t.name
			FROM %sindexes ix
			JOIN %stables t ON t.object_id = ix.object_id
			JOIN %sschemas s ON s.schema_id = t.schema_id
			WHERE s.name = @p1 AND ix.name IS NOT NULL AND ix.is_primary_key = 0
			ORDER BY ix.name`, sys, sys, sys), sc)
		if err != nil {
			return nil, 0, false, classifyMSSQLErr(err)
		}
		defer rows.Close()
		for rows.Next() {
			var name, tbl string
			if err := rows.Scan(&name, &tbl); err == nil {
				items = append(items, ObjectSummary{Kind: "index", Database: database, Schema: sc, Name: name, Extra: map[string]any{"table": tbl}})
			}
		}
	default:
		return []ObjectSummary{}, 0, false, nil
	}

	return filterAndPageObjects(items, filter, limit, offset), len(items), offset+limit < len(items) && limit > 0, nil
}

func (i *mssqlIntrospector) InspectObject(ctx context.Context, database, schema, kind, name string) (TableInspect, error) {
	sc := i.resolveSchema(schema)
	sys := i.sysPrefix(database)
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

	if kind == "sequence" {
		var startVal, incVal, minVal, maxVal, curVal sql.NullInt64
		var cacheVal sql.NullInt64
		var isCycling bool
		err := i.q.QueryRowContext(ctx, fmt.Sprintf(`SELECT CAST(start_value AS BIGINT), CAST(increment AS BIGINT), CAST(minimum_value AS BIGINT),
				CAST(maximum_value AS BIGINT), CAST(current_value AS BIGINT), CAST(cache_size AS BIGINT), is_cycling
			FROM %ssequences seq
			JOIN %sschemas s ON s.schema_id = seq.schema_id
			WHERE s.name = @p1 AND seq.name = @p2`, sys, sys), sc, name).
			Scan(&startVal, &incVal, &minVal, &maxVal, &curVal, &cacheVal, &isCycling)
		if errors.Is(err, sql.ErrNoRows) {
			return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到 SQL Server 序列 %s.%s", sc, name))
		}
		if err != nil {
			return res, classifyMSSQLErr(err)
		}
		seqDef := &SequenceDef{Name: name, Cycle: isCycling}
		if startVal.Valid {
			v := startVal.Int64
			seqDef.StartWith = &v
		}
		if incVal.Valid {
			v := incVal.Int64
			seqDef.IncrementBy = &v
		}
		if minVal.Valid {
			v := minVal.Int64
			seqDef.MinValue = &v
		}
		if maxVal.Valid {
			v := maxVal.Int64
			seqDef.MaxValue = &v
		}
		if curVal.Valid {
			v := curVal.Int64
			seqDef.CurrentValue = &v
		}
		if cacheVal.Valid {
			v := cacheVal.Int64
			seqDef.CacheSize = &v
		}
		res.Sequence = seqDef
		if stmts, sErr := buildSequenceDDL(i.dialect, DDLChangeSpec{Action: "create_sequence", Database: database, Schema: sc, Sequence: seqDef}); sErr == nil && len(stmts) > 0 {
			res.DDL = stmts[0] + ";"
			res.Definition = res.DDL
		}
		return res, nil
	}

	if kind == "view" || kind == "function" || kind == "procedure" || kind == "trigger" {
		var def sql.NullString
		if sys != "sys." {
			_ = i.q.QueryRowContext(ctx, fmt.Sprintf(`SELECT m.definition
				FROM %ssql_modules m
				JOIN %sobjects o ON o.object_id = m.object_id
				JOIN %sschemas s ON s.schema_id = o.schema_id
				WHERE s.name = @p1 AND o.name = @p2`, sys, sys, sys), sc, name).Scan(&def)
		} else {
			_ = i.q.QueryRowContext(ctx, `SELECT OBJECT_DEFINITION(OBJECT_ID(@p1))`, i.dialect.QuoteTable("", sc, name)).Scan(&def)
		}
		if def.Valid {
			res.Definition = def.String
			res.DDL = def.String
			if kind == "view" {
				res.View = &ViewDef{
					Name:     name,
					QuerySQL: StripCreateViewPrefix(def.String),
				}
			} else if kind == "function" || kind == "procedure" {
				res.Routine = &RoutineDef{
					Kind: kind,
					Name: name,
					Body: def.String,
				}
			} else if kind == "trigger" {
				var tblName string
				var isDisabled bool
				_ = i.q.QueryRowContext(ctx, fmt.Sprintf(`SELECT o.name, tr.is_disabled
					FROM %striggers tr
					JOIN %sobjects o ON o.object_id = tr.parent_id
					JOIN %sschemas s ON s.schema_id = o.schema_id
					WHERE s.name = @p1 AND tr.name = @p2`, sys, sys, sys), sc, name).Scan(&tblName, &isDisabled)
				timing, ev := parseTriggerTimingEvent(def.String)
				body, _ := NormalizeTriggerBody("mssql", def.String)
				en := !isDisabled
				res.Triggers = []TriggerDef{{
					Name:      name,
					TableName: tblName,
					Timing:    timing,
					Event:     ev,
					Statement: body,
					Enabled:   &en,
				}}
			}
		}
		if kind != "view" {
			return res, nil
		}
	}

	// Columns
	colRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT c.name, ty.name, c.max_length, c.precision, c.scale, c.is_nullable, c.is_identity,
			COALESCE(dc.definition, ''), COALESCE(cc.definition, ''), COALESCE(cc.is_persisted, 0),
			COALESCE(CAST(ep.value AS NVARCHAR(MAX)), ''), c.column_id
		FROM %scolumns c
		JOIN %sobjects o ON o.object_id = c.object_id
		JOIN %sschemas s ON s.schema_id = o.schema_id
		JOIN %stypes ty ON ty.user_type_id = c.user_type_id
		LEFT JOIN %sdefault_constraints dc ON dc.object_id = c.default_object_id
		LEFT JOIN %scomputed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
		LEFT JOIN %sextended_properties ep ON ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.name = 'MS_Description'
		WHERE s.name = @p1 AND o.name = @p2
		ORDER BY c.column_id`, sys, sys, sys, sys, sys, sys, sys), sc, name)
	if err != nil {
		return res, classifyMSSQLErr(err)
	}
	for colRows.Next() {
		var cName, tName, defVal, compDef, comment string
		var maxLen, prec, scale, colID int
		var nullable, isIdent, isPersisted bool
		if err := colRows.Scan(&cName, &tName, &maxLen, &prec, &scale, &nullable, &isIdent, &defVal, &compDef, &isPersisted, &comment, &colID); err != nil {
			_ = colRows.Close()
			return res, classifyMSSQLErr(err)
		}
		fullType := formatMSSQLType(tName, maxLen, prec, scale)
		var defPtr *string
		if defVal != "" {
			v := defVal
			defPtr = &v
		}
		res.Columns = append(res.Columns, ColumnDef{
			Name:            cName,
			Type:            fullType,
			CanonicalType:   i.dialect.MapCanonicalType(tName),
			Nullable:        nullable,
			DefaultValue:    defPtr,
			AutoIncrement:   isIdent,
			GeneratedExpr:   compDef,
			GeneratedStored: isPersisted,
			Comment:         comment,
			OrdinalPosition: colID,
		})
	}
	colErr := colRows.Err()
	_ = colRows.Close()
	if colErr != nil {
		return res, classifyMSSQLErr(colErr)
	}
	if len(res.Columns) == 0 {
		return res, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("找不到对象 %s.%s", sc, name))
	}

	// Primary key & Indexes
	idxRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT ix.name, ix.is_unique, ix.is_primary_key, c.name, ic.is_descending_key, ic.is_included_column, COALESCE(ix.filter_definition, '')
		FROM %sindexes ix
		JOIN %sindex_columns ic ON ic.object_id = ix.object_id AND ic.index_id = ix.index_id
		JOIN %scolumns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
		JOIN %sobjects o ON o.object_id = ix.object_id
		JOIN %sschemas s ON s.schema_id = o.schema_id
		WHERE s.name = @p1 AND o.name = @p2 AND ix.name IS NOT NULL
		ORDER BY ix.index_id, ic.key_ordinal, ic.index_column_id`, sys, sys, sys, sys, sys), sc, name)
	if err == nil {
		idxMap := map[string]*IndexDef{}
		var idxOrder []string
		pkSet := map[string]bool{}
		for idxRows.Next() {
			var idxName, colName, filterDef string
			var isUniq, isPK, isDesc, isIncl bool
			if err := idxRows.Scan(&idxName, &isUniq, &isPK, &colName, &isDesc, &isIncl, &filterDef); err == nil {
				if isPK {
					res.PrimaryKey = append(res.PrimaryKey, colName)
					pkSet[colName] = true
				}
				entry, ok := idxMap[idxName]
				if !ok {
					entry = &IndexDef{Name: idxName, Unique: isUniq, Primary: isPK, WhereClause: filterDef}
					idxMap[idxName] = entry
					idxOrder = append(idxOrder, idxName)
				}
				if isIncl {
					entry.IncludeColumns = append(entry.IncludeColumns, colName)
				} else {
					entry.Columns = append(entry.Columns, colName)
					if isDesc {
						entry.DescendingColumns = append(entry.DescendingColumns, colName)
					}
				}
			}
		}
		_ = idxRows.Close()
		for _, k := range idxOrder {
			res.Indexes = append(res.Indexes, *idxMap[k])
		}
		for idx := range res.Columns {
			if pkSet[res.Columns[idx].Name] {
				res.Columns[idx].PrimaryKey = true
			}
		}
	}

	// Foreign Keys
	fkRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT fk.name, pc.name, rs.name, rt.name, rc.name, fk.delete_referential_action_desc, fk.update_referential_action_desc
		FROM %sforeign_keys fk
		JOIN %sforeign_key_columns fkc ON fkc.constraint_object_id = fk.object_id
		JOIN %stables pt ON pt.object_id = fk.parent_object_id
		JOIN %sschemas ps ON ps.schema_id = pt.schema_id
		JOIN %scolumns pc ON pc.object_id = pt.object_id AND pc.column_id = fkc.parent_column_id
		JOIN %stables rt ON rt.object_id = fk.referenced_object_id
		JOIN %sschemas rs ON rs.schema_id = rt.schema_id
		JOIN %scolumns rc ON rc.object_id = rt.object_id AND rc.column_id = fkc.referenced_column_id
		WHERE ps.name = @p1 AND pt.name = @p2
		ORDER BY fk.name, fkc.constraint_column_id`, sys, sys, sys, sys, sys, sys, sys, sys), sc, name)
	if err == nil {
		fkMap := map[string]*ForeignKeyDef{}
		var fkOrder []string
		for fkRows.Next() {
			var fkName, col, refSc, refTbl, refCol, delAct, updAct string
			if err := fkRows.Scan(&fkName, &col, &refSc, &refTbl, &refCol, &delAct, &updAct); err == nil {
				entry, ok := fkMap[fkName]
				if !ok {
					entry = &ForeignKeyDef{
						Name:      fkName,
						RefSchema: refSc,
						RefTable:  refTbl,
						OnDelete:  strings.ReplaceAll(delAct, "_", " "),
						OnUpdate:  strings.ReplaceAll(updAct, "_", " "),
					}
					fkMap[fkName] = entry
					fkOrder = append(fkOrder, fkName)
				}
				entry.Columns = append(entry.Columns, col)
				entry.RefColumns = append(entry.RefColumns, refCol)
			}
		}
		_ = fkRows.Close()
		for _, k := range fkOrder {
			res.ForeignKeys = append(res.ForeignKeys, *fkMap[k])
		}
	}

	// Checks
	chkRows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT cc.name, cc.definition
		FROM %scheck_constraints cc
		JOIN %stables t ON t.object_id = cc.parent_object_id
		JOIN %sschemas s ON s.schema_id = t.schema_id
		WHERE s.name = @p1 AND t.name = @p2`, sys, sys, sys), sc, name)
	if err == nil {
		for chkRows.Next() {
			var cName, expr string
			if err := chkRows.Scan(&cName, &expr); err == nil {
				res.Checks = append(res.Checks, CheckConstraintDef{Name: cName, Expression: expr})
			}
		}
		_ = chkRows.Close()
	}

	if res.DDL == "" && kind == "table" {
		if ddl, _, err := buildCreateTableSQL(i.dialect, database, sc, res, false); err == nil {
			res.DDL = ddl
		}
	}
	return res, nil
}

func (i *mssqlIntrospector) GetDDL(ctx context.Context, database, schema, kind, name string) (string, error) {
	insp, err := i.InspectObject(ctx, database, schema, kind, name)
	if err != nil {
		return "", err
	}
	return insp.DDL, nil
}

func (i *mssqlIntrospector) DropObject(ctx context.Context, database, schema, kind, name string, _, ifExists bool) (string, error) {
	sc := i.resolveSchema(schema)
	ie := ""
	if ifExists {
		ie = "IF EXISTS "
	}
	target := i.dialect.QuoteTable(database, sc, name)
	var ddl string
	switch kind {
	case "database":
		ddl = "DROP DATABASE " + ie + i.dialect.QuoteIdent(name)
	case "schema":
		ddl = "DROP SCHEMA " + ie + i.dialect.QuoteIdent(name)
	case "table":
		ddl = "DROP TABLE " + ie + target
	case "view":
		ddl = "DROP VIEW " + ie + target
	case "function":
		ddl = "DROP FUNCTION " + ie + target
	case "procedure":
		ddl = "DROP PROCEDURE " + ie + target
	case "trigger":
		ddl = "DROP TRIGGER " + ie + target
	case "sequence":
		ddl = "DROP SEQUENCE " + ie + target
	default:
		return "", rpc.Error("BAD_PARAMS", "不支持删除该 SQL Server 对象类型："+kind)
	}
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyMSSQLErr(err)
	}
	return ddl, nil
}

func (i *mssqlIntrospector) RenameObject(ctx context.Context, database, schema, kind, name, newName string) (string, error) {
	sc := i.resolveSchema(schema)
	oldRef := i.dialect.QuoteTable("", sc, name)
	var ddl string
	if kind == "database" {
		ddl = fmt.Sprintf("ALTER DATABASE %s MODIFY NAME = %s", i.dialect.QuoteIdent(name), i.dialect.QuoteIdent(newName))
	} else {
		ddl = fmt.Sprintf("EXEC sp_rename %s, %s", i.dialect.FormatLiteral(oldRef), i.dialect.FormatLiteral(newName))
	}
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyMSSQLErr(err)
	}
	return ddl, nil
}

func (i *mssqlIntrospector) TruncateTable(ctx context.Context, database, schema, name string, _, _ bool) (string, error) {
	sc := i.resolveSchema(schema)
	ddl := "TRUNCATE TABLE " + i.dialect.QuoteTable(database, sc, name)
	if _, err := i.q.ExecContext(ctx, ddl); err != nil {
		return "", classifyMSSQLErr(err)
	}
	return ddl, nil
}

func (i *mssqlIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, schema string) (CompletionIndex, error) {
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
	rows, err := i.q.QueryContext(ctx, `SELECT t.TABLE_NAME, t.TABLE_TYPE, c.COLUMN_NAME, c.DATA_TYPE
		FROM INFORMATION_SCHEMA.TABLES t
		JOIN INFORMATION_SCHEMA.COLUMNS c ON c.TABLE_SCHEMA = t.TABLE_SCHEMA AND c.TABLE_NAME = t.TABLE_NAME
		WHERE t.TABLE_SCHEMA = @p1
		ORDER BY t.TABLE_NAME, c.ORDINAL_POSITION`, sc)
	if err != nil {
		return idx, classifyMSSQLErr(err)
	}
	defer rows.Close()
	tblMap := map[string]*CompletionTable{}
	var order []string
	for rows.Next() {
		var tName, tType, cName, cType string
		if err := rows.Scan(&tName, &tType, &cName, &cType); err == nil {
			ct, ok := tblMap[tName]
			if !ok {
				k := "table"
				if strings.Contains(strings.ToUpper(tType), "VIEW") {
					k = "view"
				}
				ct = &CompletionTable{Schema: sc, Name: tName, Kind: k}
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

func (i *mssqlIntrospector) MaintainObject(ctx context.Context, database, schema, objectKind, objectName, action string) (MaintainObjectResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(action))
	sc := i.resolveSchema(schema)
	target := i.dialect.QuoteTable(database, sc, objectName)

	var stmt string
	switch act {
	case "analyze":
		stmt = "UPDATE STATISTICS " + target
	case "optimize":
		stmt = "ALTER INDEX ALL ON " + target + " REORGANIZE"
	case "reindex":
		stmt = "ALTER INDEX ALL ON " + target + " REBUILD"
	case "check":
		stmt = fmt.Sprintf("DBCC CHECKTABLE (%s) WITH NO_INFOMSGS", i.dialect.FormatLiteral(target))
	case "vacuum":
		stmt = "DBCC SHRINKDATABASE (DB_NAME())"
	case "repair":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQL Server DBCC REPAIR 需在单用户模式下由 DBA 执行，已出于安全拦截")
	case "enable_trigger", "disable_trigger":
		trigName := strings.TrimSpace(objectName)
		if trigName == "" {
			return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "启停触发器需要指定触发器名称")
		}
		var tblName string
		if tbl, trg, ok := strings.Cut(trigName, "."); ok && tbl != "" && trg != "" {
			tblName = tbl
			trigName = trg
		} else {
			if qErr := i.q.QueryRowContext(ctx, `SELECT OBJECT_NAME(tr.parent_id)
				FROM sys.triggers tr
				JOIN sys.objects o ON o.object_id = tr.parent_id
				JOIN sys.schemas s ON s.schema_id = o.schema_id
				WHERE s.name = @p1 AND tr.name = @p2`, sc, trigName).Scan(&tblName); qErr != nil || tblName == "" {
				return MaintainObjectResult{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("未在 SQL Server Schema %s 中找到触发器 %s", sc, trigName))
			}
		}
		verb := "ENABLE"
		if act == "disable_trigger" {
			verb = "DISABLE"
		}
		stmt = fmt.Sprintf("ALTER TABLE %s %s TRIGGER %s", i.dialect.QuoteTable(database, sc, tblName), verb, i.dialect.QuoteIdent(trigName))
	case "refresh_mview", "refresh_mview_concurrent":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQL Server 请通过索引视图（Indexed View）自动维护物化结果，不支持 REFRESH MATERIALIZED VIEW")
	case "enable_event", "disable_event":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQL Server 不支持 MySQL 风格的定时事件（EVENT），请使用 SQL Server Agent 作业")
	default:
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "不支持的对象维护操作类型："+act)
	}

	if _, err := i.q.ExecContext(ctx, stmt); err != nil {
		return MaintainObjectResult{}, classifyMSSQLErr(err)
	}
	return MaintainObjectResult{
		OK:        true,
		Action:    act,
		Summary:   fmt.Sprintf("%s 执行完成", stmt),
		ElapsedMs: time.Since(start).Milliseconds(),
	}, nil
}

func (i *mssqlIntrospector) Dependencies(ctx context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	sc := i.resolveSchema(schema)
	sys := i.sysPrefix(database)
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
	if rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT fk.name, rs.name, rt.name
		FROM %sforeign_keys fk
		JOIN %stables pt ON pt.object_id = fk.parent_object_id
		JOIN %sschemas ps ON ps.schema_id = pt.schema_id
		JOIN %stables rt ON rt.object_id = fk.referenced_object_id
		JOIN %sschemas rs ON rs.schema_id = rt.schema_id
		WHERE ps.name = @p1 AND pt.name = @p2`, sys, sys, sys, sys, sys), sc, objectName); err == nil {
		for rows.Next() {
			var fkName, refSc, refTbl string
			if err := rows.Scan(&fkName, &refSc, &refTbl); err == nil {
				res.References = append(res.References, DependencyEdge{Kind: "table", Database: database, Schema: refSc, Name: refTbl, Relation: "foreign_key", Detail: fkName})
			}
		}
		_ = rows.Close()
	}

	// Incoming foreign keys
	if rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT fk.name, ps.name, pt.name
		FROM %sforeign_keys fk
		JOIN %stables pt ON pt.object_id = fk.parent_object_id
		JOIN %sschemas ps ON ps.schema_id = pt.schema_id
		JOIN %stables rt ON rt.object_id = fk.referenced_object_id
		JOIN %sschemas rs ON rs.schema_id = rt.schema_id
		WHERE rs.name = @p1 AND rt.name = @p2`, sys, sys, sys, sys, sys), sc, objectName); err == nil {
		for rows.Next() {
			var fkName, srcSc, srcTbl string
			if err := rows.Scan(&fkName, &srcSc, &srcTbl); err == nil {
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{Kind: "table", Database: database, Schema: srcSc, Name: srcTbl, Relation: "foreign_key", Detail: fkName})
			}
		}
		_ = rows.Close()
	}

	// SQL expression dependencies (incoming: views/triggers/routines referencing objectName)
	if rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT DISTINCT s.name, o.name, o.type
		FROM %ssql_expression_dependencies d
		JOIN %sobjects o ON o.object_id = d.referencing_id
		JOIN %sschemas s ON s.schema_id = o.schema_id
		WHERE COALESCE(d.referenced_schema_name, 'dbo') = @p1 AND d.referenced_entity_name = @p2`, sys, sys, sys), sc, objectName); err == nil {
		for rows.Next() {
			var refSc, refName, oType string
			if err := rows.Scan(&refSc, &refName, &oType); err == nil {
				k, rel := mapMSSQLObjectType(oType)
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{Kind: k, Database: database, Schema: refSc, Name: refName, Relation: rel, Detail: "sys.sql_expression_dependencies"})
			}
		}
		_ = rows.Close()
	}

	// SQL expression dependencies (outgoing)
	if rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT DISTINCT COALESCE(d.referenced_schema_name, 'dbo'), d.referenced_entity_name
		FROM %ssql_expression_dependencies d
		JOIN %sobjects o ON o.object_id = d.referencing_id
		JOIN %sschemas s ON s.schema_id = o.schema_id
		WHERE s.name = @p1 AND o.name = @p2`, sys, sys, sys), sc, objectName); err == nil {
		for rows.Next() {
			var refSc, refName string
			if err := rows.Scan(&refSc, &refName); err == nil {
				res.References = append(res.References, DependencyEdge{Kind: "table", Database: database, Schema: refSc, Name: refName, Relation: "view", Detail: "sys.sql_expression_dependencies"})
			}
		}
		_ = rows.Close()
	}

	return res, nil
}

func mapMSSQLObjectType(oType string) (kind, rel string) {
	switch strings.TrimSpace(strings.ToUpper(oType)) {
	case "V":
		return "view", "view"
	case "TR":
		return "trigger", "trigger"
	case "P":
		return "procedure", "routine"
	case "FN", "IF", "TF":
		return "function", "routine"
	default:
		return "table", "other"
	}
}

func formatMSSQLType(tName string, maxLen, prec, scale int) string {
	lt := strings.ToLower(tName)
	switch lt {
	case "nvarchar", "nchar":
		if maxLen < 0 {
			return fmt.Sprintf("%s(MAX)", tName)
		}
		return fmt.Sprintf("%s(%d)", tName, maxLen/2)
	case "varchar", "char", "varbinary", "binary":
		if maxLen < 0 {
			return fmt.Sprintf("%s(MAX)", tName)
		}
		return fmt.Sprintf("%s(%d)", tName, maxLen)
	case "decimal", "numeric":
		return fmt.Sprintf("%s(%d,%d)", tName, prec, scale)
	default:
		return tName
	}
}

func filterAndPageObjects(items []ObjectSummary, filter string, limit, offset int) []ObjectSummary {
	if filter != "" {
		f := strings.ToLower(strings.TrimSpace(filter))
		filtered := make([]ObjectSummary, 0, len(items))
		for _, it := range items {
			if strings.Contains(strings.ToLower(it.Name), f) {
				filtered = append(filtered, it)
			}
		}
		items = filtered
	}
	if offset < 0 {
		offset = 0
	}
	if offset >= len(items) {
		return []ObjectSummary{}
	}
	end := len(items)
	if limit > 0 && offset+limit < end {
		end = offset + limit
	}
	return items[offset:end]
}

func classifyMSSQLErr(err error) error {
	if err == nil {
		return nil
	}
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		return err
	}
	if errors.Is(err, context.Canceled) {
		return rpc.Error("DB_QUERY_CANCELLED", "SQL Server 查询已取消")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	var mErr mssql.Error
	if errors.As(err, &mErr) {
		switch mErr.Number {
		case 18456, 18452:
			return rpc.Error("DB_AUTH_FAILED", "SQL Server 身份验证失败，请检查用户名与密码")
		case 3906:
			return rpc.Error("DB_READ_ONLY", "SQL Server 数据库处于只读模式，已拦截写入操作")
		default:
			return rpc.Error("DB_QUERY_FAILED", sqlutil.RedactSQL(fmt.Sprintf("SQL Server 错误 %d: %s", mErr.Number, mErr.Message)))
		}
	}
	if isTLSError(err) {
		return rpc.Error("DB_TLS_FAILED", "SQL Server TLS 握手或证书校验失败")
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "connection refused") || strings.Contains(msg, "no such host") || strings.Contains(msg, "i/o timeout") {
		return rpc.Retry("DB_CONNECT_FAILED", "无法连接到 SQL Server 服务器")
	}
	safe := sqlutil.RedactSQL(err.Error())
	if !strings.HasPrefix(safe, "SQL Server") {
		safe = "SQL Server 查询失败：" + safe
	}
	return rpc.Error("DB_QUERY_FAILED", safe)
}
