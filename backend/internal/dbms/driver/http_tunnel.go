package driver

import (
	"context"
	"fmt"
	"io"
	"strings"
	"sync"
	"time"

	"remoteinstaller.local/core/internal/dbms/netx"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

// openHTTPTunnelPool opens a database Pool routed over a Navicat-compatible HTTP tunnel.
func openHTTPTunnelPool(ctx context.Context, cfg ResolvedConfig, engine string, dialect Dialect, caps Capabilities) (Pool, error) {
	pinned, err := openHTTPTunnelPinned(ctx, cfg, engine, dialect, caps)
	if err != nil {
		return nil, err
	}
	return &httpTunnelPool{pinned: pinned}, nil
}

// openHTTPTunnelPinned opens a PinnedConn routed over a Navicat-compatible HTTP tunnel (actn=C/Q/T/P).
func openHTTPTunnelPinned(ctx context.Context, cfg ResolvedConfig, engine string, dialect Dialect, caps Capabilities) (*httpTunnelPinned, error) {
	if cfg.Dialer == nil || cfg.Dialer.HTTPTunnel == nil {
		return nil, rpc.Error("DB_CONNECT_FAILED", "缺少已初始化的 HTTP 隧道客户端")
	}
	dbName := cfg.DatabaseName
	if BaseSQLFamily(engine) == "sqlite" && strings.TrimSpace(dbName) == "" {
		if strings.TrimSpace(cfg.RemoteFilePath) != "" {
			dbName = strings.TrimSpace(cfg.RemoteFilePath)
		} else {
			dbName = strings.TrimSpace(cfg.FilePath)
		}
	}
	target := netx.HTTPTunnelTarget{
		Engine:   engine,
		Host:     cfg.Host,
		Port:     cfg.Port,
		Username: cfg.Username,
		Password: cfg.Password,
		Database: dbName,
	}
	res, err := cfg.Dialer.HTTPTunnel.Connect(ctx, target)
	if err != nil {
		return nil, err
	}
	ver := strings.TrimSpace(res.ServerVersion)
	if ver == "" {
		ver = engine + " (HTTP Tunnel)"
	}
	// Stateless HTTP tunnel does not hold multi-request interactive transactions.
	tunCaps := caps
	tunCaps.Transactions = false
	tunCaps.Savepoints = false

	p := &httpTunnelPinned{
		engine:      engine,
		cfg:         cfg,
		client:      cfg.Dialer.HTTPTunnel,
		dialect:     dialect,
		caps:        tunCaps,
		version:     ver,
		dbName:      dbName,
		schema:      cfg.SchemaName,
		ro:          cfg.ReadOnly,
		closeDialer: cfg.Dialer.Close,
	}
	p.intro = &httpTunnelIntrospector{pinned: p}
	return p, nil
}

type httpTunnelPool struct {
	pinned *httpTunnelPinned
}

func (p *httpTunnelPool) Engine() string                 { return p.pinned.Engine() }
func (p *httpTunnelPool) Capabilities() Capabilities     { return p.pinned.Capabilities() }
func (p *httpTunnelPool) ServerVersion() string          { return p.pinned.ServerVersion() }
func (p *httpTunnelPool) Dialect() Dialect               { return p.pinned.Dialect() }
func (p *httpTunnelPool) Ping(ctx context.Context) error { return p.pinned.Ping(ctx) }
func (p *httpTunnelPool) Introspector() MetaIntrospector { return p.pinned.Introspector() }
func (p *httpTunnelPool) KV() KVExecutor                 { return nil }
func (p *httpTunnelPool) Document() DocumentExecutor     { return nil }
func (p *httpTunnelPool) Close() error                   { return p.pinned.Close() }

type httpTunnelPinned struct {
	mu          sync.Mutex
	engine      string
	cfg         ResolvedConfig
	client      *netx.HTTPTunnelClient
	dialect     Dialect
	caps        Capabilities
	version     string
	dbName      string
	schema      string
	ro          bool
	intro       *httpTunnelIntrospector
	closeDialer func()
}

func (c *httpTunnelPinned) targetLocked() netx.HTTPTunnelTarget {
	return netx.HTTPTunnelTarget{
		Engine:   c.engine,
		Host:     c.cfg.Host,
		Port:     c.cfg.Port,
		Username: c.cfg.Username,
		Password: c.cfg.Password,
		Database: c.dbName,
	}
}

func (c *httpTunnelPinned) target() netx.HTTPTunnelTarget {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.targetLocked()
}

func (c *httpTunnelPinned) Engine() string             { return c.engine }
func (c *httpTunnelPinned) Capabilities() Capabilities { return c.caps }
func (c *httpTunnelPinned) ServerVersion() string      { return c.version }
func (c *httpTunnelPinned) DatabaseName() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.dbName
}
func (c *httpTunnelPinned) SchemaName() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.schema
}
func (c *httpTunnelPinned) ReadOnly() bool                 { return c.ro }
func (c *httpTunnelPinned) Dialect() Dialect               { return c.dialect }
func (c *httpTunnelPinned) Introspector() MetaIntrospector { return c.intro }
func (c *httpTunnelPinned) KV() KVExecutor                 { return nil }
func (c *httpTunnelPinned) Document() DocumentExecutor     { return nil }
func (c *httpTunnelPinned) InTransaction() bool            { return false }
func (c *httpTunnelPinned) Savepoints() []string           { return nil }
func (c *httpTunnelPinned) CancelActive(_ context.Context) error {
	return nil
}

func (c *httpTunnelPinned) Ping(ctx context.Context) error {
	_, err := c.client.Ping(ctx, c.target())
	return err
}

func (c *httpTunnelPinned) UseDatabase(ctx context.Context, database, schema string) error {
	c.mu.Lock()
	oldDB, oldSchema := c.dbName, c.schema
	if strings.TrimSpace(database) != "" {
		c.dbName = strings.TrimSpace(database)
	}
	if strings.TrimSpace(schema) != "" {
		c.schema = strings.TrimSpace(schema)
	}
	tgt := c.targetLocked()
	c.mu.Unlock()

	if _, err := c.client.Ping(ctx, tgt); err != nil {
		c.mu.Lock()
		c.dbName, c.schema = oldDB, oldSchema
		c.mu.Unlock()
		return err
	}
	return nil
}

func (c *httpTunnelPinned) TxBegin(_ context.Context, _ bool, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "无状态 HTTP 隧道不支持跨请求交互式事务")
}
func (c *httpTunnelPinned) TxCommit(_ context.Context) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "无状态 HTTP 隧道不支持跨请求事务提交")
}
func (c *httpTunnelPinned) TxRollback(_ context.Context, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "无状态 HTTP 隧道不支持跨请求事务回滚")
}
func (c *httpTunnelPinned) TxSavepoint(_ context.Context, _, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "无状态 HTTP 隧道不支持保存点")
}

func (c *httpTunnelPinned) Query(ctx context.Context, sqlText string, args ...any) (RowStream, error) {
	finalSQL := interpolateTunnelSQL(c.dialect, sqlText, args)
	res, err := c.client.Query(ctx, c.target(), finalSQL)
	if err != nil {
		return nil, err
	}
	cols := make([]QueryColumn, len(res.Columns))
	for i, col := range res.Columns {
		canon := c.dialect.MapCanonicalType(col.DBType)
		cols[i] = QueryColumn{
			Name:          col.Name,
			OriginalName:  col.Name,
			Table:         col.Table,
			DBType:        col.DBType,
			CanonicalType: canon,
			Nullable:      true,
			Binary:        canon == "binary" || (col.Flag&128) != 0,
		}
	}
	return &httpTunnelRowStream{
		cols: cols,
		rows: res.Rows,
		idx:  -1,
	}, nil
}

func (c *httpTunnelPinned) Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error) {
	if c.ro && sqlutil.IsWriteStatement(c.engine, sqlText) {
		return 0, "", rpc.Error("DB_READ_ONLY", "当前 HTTP 隧道会话处于只读模式，已拦截写入操作")
	}
	finalSQL := interpolateTunnelSQL(c.dialect, sqlText, args)
	res, err := c.client.Query(ctx, c.target(), finalSQL)
	if err != nil {
		return 0, "", err
	}
	return res.AffectedRows, res.LastInsertID, nil
}

func (c *httpTunnelPinned) Explain(ctx context.Context, sqlText string, _ bool, _ string) (ExplainResult, error) {
	prefix := "EXPLAIN "
	if BaseSQLFamily(c.engine) == "sqlite" {
		prefix = "EXPLAIN QUERY PLAN "
	}
	stream, err := c.Query(ctx, prefix+strings.TrimSpace(sqlText))
	if err != nil {
		return ExplainResult{}, err
	}
	defer stream.Close()
	cols := stream.Columns()
	var rows [][]any
	var rawLines []string
	for stream.Next() {
		r, rErr := stream.ScanRow(nil)
		if rErr != nil {
			return ExplainResult{}, rErr
		}
		rows = append(rows, r)
		parts := make([]string, len(r))
		for i, v := range r {
			parts[i] = fmt.Sprint(v)
		}
		rawLines = append(rawLines, strings.Join(parts, " | "))
	}
	return ExplainResult{
		Engine:  c.engine,
		Format:  "text",
		Raw:     strings.Join(rawLines, "\n"),
		Columns: cols,
		Rows:    rows,
	}, stream.Err()
}

func (c *httpTunnelPinned) Close() error {
	if c.closeDialer != nil {
		fn := c.closeDialer
		c.closeDialer = nil
		fn()
	}
	return nil
}

func interpolateTunnelSQL(d Dialect, sqlText string, args []any) string {
	if len(args) == 0 || d == nil {
		return sqlText
	}
	tokens := sqlutil.Tokenize(d.Engine(), sqlText)
	var b strings.Builder
	argIdx := 0
	for i := 0; i < len(tokens); i++ {
		tok := tokens[i]
		if tok.Kind == sqlutil.TokSymbol && tok.Text == "?" && argIdx < len(args) {
			b.WriteString(d.FormatLiteral(args[argIdx]))
			argIdx++
			continue
		}
		if tok.Kind == sqlutil.TokSymbol && tok.Text == "$" && i+1 < len(tokens) && tokens[i+1].Kind == sqlutil.TokNumber {
			var pos int
			if _, err := fmt.Sscanf(tokens[i+1].Text, "%d", &pos); err == nil && pos >= 1 && pos <= len(args) {
				b.WriteString(d.FormatLiteral(args[pos-1]))
				i++
				continue
			}
		}
		b.WriteString(tok.Text)
	}
	return b.String()
}

type httpTunnelRowStream struct {
	cols []QueryColumn
	rows [][]any
	idx  int
}

func (s *httpTunnelRowStream) Columns() []QueryColumn { return s.cols }
func (s *httpTunnelRowStream) Next() bool {
	s.idx++
	return s.idx < len(s.rows)
}
func (s *httpTunnelRowStream) ScanRow(reg CellRegistrar) ([]any, error) {
	if s.idx < 0 || s.idx >= len(s.rows) {
		return nil, io.EOF
	}
	raw := s.rows[s.idx]
	out := make([]any, len(s.cols))
	for i := range s.cols {
		if i < len(raw) {
			out[i] = NormalizeCell(raw[i], s.cols[i], reg)
		}
	}
	return out, nil
}
func (s *httpTunnelRowStream) ScanRowRaw() ([]any, error) {
	if s.idx < 0 || s.idx >= len(s.rows) {
		return nil, io.EOF
	}
	raw := s.rows[s.idx]
	out := make([]any, len(s.cols))
	for i := range s.cols {
		if i < len(raw) {
			out[i] = normalizeRawCell(raw[i], s.cols[i].Binary)
		}
	}
	return out, nil
}
func (s *httpTunnelRowStream) Err() error   { return nil }
func (s *httpTunnelRowStream) Close() error { return nil }

type httpTunnelIntrospector struct {
	pinned *httpTunnelPinned
}

func (i *httpTunnelIntrospector) ListObjects(ctx context.Context, database, schema, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	var q string
	fam := BaseSQLFamily(i.pinned.engine)
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "database":
		switch fam {
		case "postgresql":
			q = "SELECT datname FROM pg_database WHERE NOT datistemplate ORDER BY datname"
		case "sqlite":
			return []ObjectSummary{{Kind: "database", Name: "main"}}, 1, false, nil
		default:
			q = "SHOW DATABASES"
		}
	case "table":
		switch fam {
		case "postgresql":
			sch := schema
			if sch == "" {
				sch = "public"
			}
			q = fmt.Sprintf("SELECT table_name FROM information_schema.tables WHERE table_schema = %s AND table_type = 'BASE TABLE' ORDER BY table_name", i.pinned.dialect.FormatLiteral(sch))
		case "sqlite":
			q = "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
		default:
			if database != "" {
				q = "SHOW TABLES FROM " + i.pinned.dialect.QuoteIdent(database)
			} else {
				q = "SHOW TABLES"
			}
		}
	default:
		return []ObjectSummary{}, 0, false, nil
	}

	st, err := i.pinned.Query(ctx, q)
	if err != nil {
		return nil, 0, false, err
	}
	defer st.Close()
	lowFilter := strings.ToLower(strings.TrimSpace(filter))
	var all []ObjectSummary
	for st.Next() {
		row, rErr := st.ScanRow(nil)
		if rErr != nil {
			return nil, 0, false, rErr
		}
		if len(row) == 0 || row[0] == nil {
			continue
		}
		name := fmt.Sprint(row[0])
		if lowFilter != "" && !strings.Contains(strings.ToLower(name), lowFilter) {
			continue
		}
		all = append(all, ObjectSummary{Kind: kind, Name: name, Database: database, Schema: schema})
	}
	if err := st.Err(); err != nil {
		return nil, 0, false, err
	}
	total := len(all)
	if offset > total {
		offset = total
	}
	end := total
	if limit > 0 && offset+limit < end {
		end = offset + limit
	}
	return all[offset:end], total, end < total, nil
}

func (i *httpTunnelIntrospector) InspectObject(ctx context.Context, database, schema, kind, name string) (TableInspect, error) {
	return TableInspect{Database: database, Schema: schema, Name: name, Kind: kind, Columns: []ColumnDef{}, PrimaryKey: []string{}}, nil
}

func (i *httpTunnelIntrospector) GetDDL(ctx context.Context, database, schema, kind, name string) (string, error) {
	if BaseSQLFamily(i.pinned.engine) == "mysql" && strings.EqualFold(kind, "table") {
		st, err := i.pinned.Query(ctx, "SHOW CREATE TABLE "+i.pinned.dialect.QuoteTable(database, schema, name))
		if err != nil {
			return "", err
		}
		defer st.Close()
		if st.Next() {
			r, err := st.ScanRow(nil)
			if err == nil && len(r) >= 2 {
				return fmt.Sprint(r[1]), nil
			}
		}
	}
	return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "HTTP 隧道暂不支持该对象的 DDL 提取")
}

func (i *httpTunnelIntrospector) DropObject(ctx context.Context, database, schema, kind, name string, cascade, ifExists bool) (string, error) {
	ife := ""
	if ifExists {
		ife = "IF EXISTS "
	}
	ddl := fmt.Sprintf("DROP %s %s%s", strings.ToUpper(kind), ife, i.pinned.dialect.QuoteTable(database, schema, name))
	if cascade {
		ddl += " CASCADE"
	}
	if _, _, err := i.pinned.Exec(ctx, ddl); err != nil {
		return "", err
	}
	return ddl, nil
}

func (i *httpTunnelIntrospector) RenameObject(ctx context.Context, database, schema, kind, name, newName string) (string, error) {
	ddl := fmt.Sprintf("ALTER TABLE %s RENAME TO %s", i.pinned.dialect.QuoteTable(database, schema, name), i.pinned.dialect.QuoteIdent(newName))
	if _, _, err := i.pinned.Exec(ctx, ddl); err != nil {
		return "", err
	}
	return ddl, nil
}

func (i *httpTunnelIntrospector) TruncateTable(ctx context.Context, database, schema, name string, cascade, _ bool) (string, error) {
	ddl := "TRUNCATE TABLE " + i.pinned.dialect.QuoteTable(database, schema, name)
	if BaseSQLFamily(i.pinned.engine) == "sqlite" {
		ddl = "DELETE FROM " + i.pinned.dialect.QuoteTable(database, schema, name)
	} else if cascade {
		ddl += " CASCADE"
	}
	if _, _, err := i.pinned.Exec(ctx, ddl); err != nil {
		return "", err
	}
	return ddl, nil
}

func (i *httpTunnelIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, schema string) (CompletionIndex, error) {
	objs, _, _, _ := i.ListObjects(ctx, database, schema, "table", "", 500, 0)
	tables := make([]CompletionTable, 0, len(objs))
	for _, o := range objs {
		tables = append(tables, CompletionTable{Schema: schema, Name: o.Name, Kind: "table"})
	}
	return CompletionIndex{
		ConnectionID: connID,
		Database:     database,
		Schema:       schema,
		GeneratedAt:  time.Now().UTC().Format(time.RFC3339),
		Tables:       tables,
		Functions:    i.pinned.dialect.BuiltinFunctions(),
		Keywords:     i.pinned.dialect.BuiltinKeywords(),
	}, nil
}

func (i *httpTunnelIntrospector) MaintainObject(_ context.Context, _, _, _, _, action string) (MaintainObjectResult, error) {
	return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "HTTP 隧道暂不支持维护命令："+action)
}

func (i *httpTunnelIntrospector) Dependencies(_ context.Context, connID, database, schema, kind, name string) (DependenciesResult, error) {
	return DependenciesResult{
		Object:       ObjectRef{ConnectionID: connID, Database: database, Schema: schema, Kind: kind, Name: name},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}, nil
}
