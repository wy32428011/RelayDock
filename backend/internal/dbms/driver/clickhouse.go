package driver

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&clickHouseDriver{})
}

const (
	chMaxResponseBytes = 32 * 1024 * 1024 // 32 MiB bounded JSONCompact frame
	chMaxErrBodyBytes  = 4096
)

var clickHouseCapabilities = Capabilities{
	Transactions:      false,
	Savepoints:        false,
	Schemas:           false,
	Views:             true,
	MaterializedViews: true,
	Routines:          false,
	Triggers:          false,
	Events:            false,
	Sequences:         false,
	Explain:           true,
	KillQuery:         true,
	ServerMonitor:     true,
	UserAdmin:         false,
	InlineEdit:        false,
	DDLDesign:         true,
	NoSQLDocument:     false,
	NoSQLKeyValue:     false,
	SupportsReadOnly:  true,
}

type clickHouseDialect struct{}

func (clickHouseDialect) Engine() string { return "clickhouse" }
func (clickHouseDialect) QuoteIdent(name string) string {
	return "`" + strings.ReplaceAll(name, "`", "``") + "`"
}
func (d clickHouseDialect) QuoteTable(database, _, table string) string {
	if database != "" {
		return d.QuoteIdent(database) + "." + d.QuoteIdent(table)
	}
	return d.QuoteIdent(table)
}
func (clickHouseDialect) Placeholder(_ int) string { return "?" }
func (clickHouseDialect) MapCanonicalType(dbType string) string {
	t := strings.TrimSpace(dbType)
	// Strip Nullable(...) / LowCardinality(...) wrappers common in ClickHouse
	for {
		low := strings.ToLower(t)
		switch {
		case strings.HasPrefix(low, "nullable(") && strings.HasSuffix(t, ")"):
			t = strings.TrimSpace(t[len("nullable(") : len(t)-1])
		case strings.HasPrefix(low, "lowcardinality(") && strings.HasSuffix(t, ")"):
			t = strings.TrimSpace(t[len("lowcardinality(") : len(t)-1])
		default:
			goto done
		}
	}
done:
	low := strings.ToLower(t)
	switch {
	case strings.HasPrefix(low, "uint"):
		return "uint"
	case strings.HasPrefix(low, "int"):
		return "int"
	case strings.HasPrefix(low, "float"):
		return "float"
	case strings.HasPrefix(low, "decimal"):
		return "decimal"
	case low == "bool" || low == "boolean":
		return "bool"
	case low == "string" || strings.HasPrefix(low, "fixedstring"):
		return "string"
	case strings.HasPrefix(low, "datetime"):
		return "datetime"
	case strings.HasPrefix(low, "date"):
		return "date"
	case low == "uuid":
		return "uuid"
	case strings.HasPrefix(low, "array("):
		return "array"
	case strings.HasPrefix(low, "enum"):
		return "enum"
	case low == "json" || strings.HasPrefix(low, "object("):
		return "json"
	default:
		return MapCanonicalTypeCommon(t)
	}
}
func (clickHouseDialect) FormatLiteral(v any) string {
	switch val := v.(type) {
	case nil:
		return "NULL"
	case bool:
		if val {
			return "1"
		}
		return "0"
	case int, int64, uint64, float64, json.Number:
		return fmt.Sprintf("%v", val)
	case []byte:
		return "unhex('" + hex.EncodeToString(val) + "')"
	case LobRef:
		if val.Binary {
			return "unhex('" + val.Preview + "')"
		}
		return quoteCHString(val.Preview)
	default:
		return quoteCHString(fmt.Sprint(val))
	}
}

func quoteCHString(s string) string {
	r := strings.NewReplacer(`\`, `\\`, `'`, `\'`, "\x00", `\0`, "\n", `\n`, "\r", `\r`)
	return "'" + r.Replace(s) + "'"
}

func (clickHouseDialect) BuiltinFunctions() []string {
	return []string{
		"count", "sum", "avg", "min", "max", "uniq", "uniqExact", "quantile", "groupArray",
		"toString", "toInt64", "toUInt64", "toFloat64", "toDate", "toDateTime", "toStartOfHour", "toStartOfDay",
		"now", "today", "yesterday", "formatDateTime", "dateDiff", "concat", "substring", "lower", "upper",
		"JSONExtractString", "JSONExtractInt", "arrayJoin", "length", "if", "multiIf", "coalesce", "version", "currentDatabase",
	}
}

func (clickHouseDialect) BuiltinKeywords() []string {
	return []string{
		"SELECT", "FROM", "WHERE", "PREWHERE", "GROUP BY", "WITH TOTALS", "HAVING", "ORDER BY",
		"LIMIT", "OFFSET", "SETTINGS", "FORMAT", "JSONCompact", "INSERT INTO", "VALUES",
		"CREATE TABLE", "ENGINE = MergeTree()", "PARTITION BY", "PRIMARY KEY", "TTL",
		"SHOW DATABASES", "SHOW TABLES", "SHOW CREATE TABLE", "EXPLAIN", "OPTIMIZE TABLE", "KILL QUERY",
	}
}

type clickHouseDriver struct{}

func (d *clickHouseDriver) Engine() string             { return "clickhouse" }
func (d *clickHouseDriver) Capabilities() Capabilities { return clickHouseCapabilities }
func (d *clickHouseDriver) Dialect() Dialect           { return clickHouseDialect{} }

type chHTTPClient struct {
	cfg       ResolvedConfig
	baseURL   string
	transport *http.Transport
	client    *http.Client
	maxExec   int
}

func newCHHTTPClient(cfg ResolvedConfig) *chHTTPClient {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 8123
	}
	scheme := "http"
	if cfg.Options.ClickHouse != nil && strings.EqualFold(cfg.Options.ClickHouse.HTTPScheme, "https") {
		scheme = "https"
	} else if cfg.Options.ClickHouse != nil && strings.EqualFold(cfg.Options.ClickHouse.HTTPScheme, "http") {
		scheme = "http"
	} else if cfg.TLSMode != "" && !strings.EqualFold(cfg.TLSMode, "disabled") {
		scheme = "https"
	}

	timeout := 30 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	compress := false
	maxExec := 0
	if opts := cfg.Options.ClickHouse; opts != nil {
		if opts.ConnectTimeoutSeconds > 0 {
			timeout = time.Duration(opts.ConnectTimeoutSeconds) * time.Second
		}
		compress = opts.Compress
		if opts.MaxExecutionTimeSec > 0 {
			maxExec = opts.MaxExecutionTimeSec
		}
	}

	tr := &http.Transport{
		MaxIdleConns:       4,
		IdleConnTimeout:    60 * time.Second,
		DisableCompression: !compress,
	}
	if cfg.Dialer != nil {
		if cfg.Dialer.DialContext != nil {
			tr.DialContext = cfg.Dialer.DialContext
		}
		if cfg.Dialer.TLSConfig != nil {
			tr.TLSClientConfig = cfg.Dialer.TLSConfig.Clone()
		}
	}
	client := &http.Client{
		Transport: tr,
		Timeout:   timeout,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}

	return &chHTTPClient{
		cfg:       cfg,
		baseURL:   fmt.Sprintf("%s://%s/", scheme, net.JoinHostPort(host, strconv.Itoa(port))),
		transport: tr,
		client:    client,
		maxExec:   maxExec,
	}
}

func (c *chHTTPClient) close() {
	if c.transport != nil {
		c.transport.CloseIdleConnections()
	}
}

type chJSONCompactResp struct {
	Meta []struct {
		Name string `json:"name"`
		Type string `json:"type"`
	} `json:"meta"`
	Data       [][]any `json:"data"`
	Rows       int64   `json:"rows"`
	Statistics struct {
		Elapsed   float64 `json:"elapsed"`
		RowsRead  int64   `json:"rows_read"`
		BytesRead int64   `json:"bytes_read"`
	} `json:"statistics"`
}

func (c *chHTTPClient) buildQueryURL(database, queryID string, readOnly, jsonCompact bool) string {
	q := url.Values{}
	if strings.TrimSpace(database) != "" {
		q.Set("database", strings.TrimSpace(database))
	}
	if queryID != "" {
		q.Set("query_id", queryID)
	}
	if jsonCompact {
		q.Set("default_format", "JSONCompact")
	}
	if readOnly {
		q.Set("readonly", "1")
	}
	if c.maxExec > 0 {
		q.Set("max_execution_time", strconv.Itoa(c.maxExec))
	}
	if encoded := q.Encode(); encoded != "" {
		return c.baseURL + "?" + encoded
	}
	return c.baseURL
}

func (c *chHTTPClient) doSQL(ctx context.Context, database, sqlText string, readOnly, expectJSON bool, queryID string) ([]byte, int64, error) {
	trimmed := strings.TrimSpace(sqlText)
	if trimmed == "" {
		return nil, 0, rpc.Error("BAD_PARAMS", "ClickHouse SQL 语句不能为空")
	}
	if readOnly && sqlutil.IsWriteStatement("clickhouse", trimmed) {
		return nil, 0, rpc.Error("DB_READ_ONLY", "当前连接处于只读模式，已拦截 ClickHouse 写入或 DDL 语句")
	}

	reqURL := c.buildQueryURL(database, queryID, readOnly, expectJSON)
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, reqURL, strings.NewReader(trimmed))
	if err != nil {
		return nil, 0, rpc.Error("DB_CONNECT_FAILED", "构建 ClickHouse HTTP 请求失败")
	}
	req.Header.Set("Content-Type", "text/plain; charset=utf-8")
	if c.cfg.Username != "" {
		req.SetBasicAuth(c.cfg.Username, c.cfg.Password)
	}

	resp, err := c.client.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
			return nil, 0, rpc.Error("DB_QUERY_CANCELLED", "ClickHouse 查询已取消")
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return nil, 0, rpc.Error("TIMEOUT", "ClickHouse 请求超时")
		}
		if isTLSError(err) {
			return nil, 0, rpc.Error("DB_TLS_FAILED", "ClickHouse TLS 握手失败，请检查证书配置")
		}
		return nil, 0, rpc.Error("DB_CONNECT_FAILED", "无法连接到 ClickHouse HTTP 服务，请检查地址、端口及隧道状态")
	}
	defer resp.Body.Close()

	body, readErr := io.ReadAll(io.LimitReader(resp.Body, chMaxResponseBytes+1))
	if readErr != nil {
		return nil, 0, rpc.Error("DB_QUERY_FAILED", "读取 ClickHouse 响应失败")
	}
	if len(body) > chMaxResponseBytes {
		return nil, 0, rpc.Error("FRAME_LIMIT", "ClickHouse 单次查询结果超过 32 MiB 限制，请增加 LIMIT 条件")
	}

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return nil, 0, rpc.Error("DB_AUTH_FAILED", "ClickHouse 身份验证失败或权限不足")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg := strings.TrimSpace(string(body))
		if len(msg) > chMaxErrBodyBytes {
			msg = msg[:chMaxErrBodyBytes] + "..."
		}
		msg = sqlutil.RedactSQL(msg)
		low := strings.ToLower(msg)
		if strings.Contains(low, "authentication failed") || strings.Contains(low, "wrong password") {
			return nil, 0, rpc.Error("DB_AUTH_FAILED", "ClickHouse 用户名或密码错误")
		}
		if strings.Contains(low, "readonly") || strings.Contains(low, "read-only") {
			return nil, 0, rpc.Error("DB_READ_ONLY", "ClickHouse 服务端拒绝了只读模式下的写入语句")
		}
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
		return nil, 0, rpc.Error("DB_QUERY_FAILED", "ClickHouse 执行失败："+msg)
	}

	var writtenRows int64
	if summary := resp.Header.Get("X-ClickHouse-Summary"); summary != "" {
		var s struct {
			WrittenRows string `json:"written_rows"`
		}
		if json.Unmarshal([]byte(summary), &s) == nil && s.WrittenRows != "" {
			if n, err := strconv.ParseInt(s.WrittenRows, 10, 64); err == nil {
				writtenRows = n
			}
		}
	}
	return body, writtenRows, nil
}

func (c *chHTTPClient) queryCompact(ctx context.Context, database, sqlText string, readOnly bool, queryID string, args ...any) (*chJSONCompactResp, error) {
	boundSQL, err := bindClickHouseParams(sqlText, args...)
	if err != nil {
		return nil, err
	}
	body, _, err := c.doSQL(ctx, database, boundSQL, readOnly, true, queryID)
	if err != nil {
		return nil, err
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return &chJSONCompactResp{}, nil
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	dec.UseNumber()
	var parsed chJSONCompactResp
	if err := dec.Decode(&parsed); err != nil {
		// Fallback for plain-text responses (e.g., non-JSON server reply)
		text := strings.TrimSpace(string(body))
		return &chJSONCompactResp{
			Meta: []struct {
				Name string `json:"name"`
				Type string `json:"type"`
			}{{Name: "result", Type: "String"}},
			Data: [][]any{{text}},
			Rows: 1,
		}, nil
	}
	return &parsed, nil
}

// bindClickHouseParams safely substitutes positional '?' placeholders outside quotes/comments.
func bindClickHouseParams(sqlText string, args ...any) (string, error) {
	if len(args) == 0 {
		return sqlText, nil
	}
	d := clickHouseDialect{}
	var out strings.Builder
	out.Grow(len(sqlText) + len(args)*8)
	argIdx := 0
	n := len(sqlText)
	for i := 0; i < n; i++ {
		ch := sqlText[i]
		// Single-quoted string literal
		if ch == '\'' {
			out.WriteByte(ch)
			for i++; i < n; i++ {
				out.WriteByte(sqlText[i])
				if sqlText[i] == '\\' && i+1 < n {
					i++
					out.WriteByte(sqlText[i])
					continue
				}
				if sqlText[i] == '\'' {
					if i+1 < n && sqlText[i+1] == '\'' {
						i++
						out.WriteByte(sqlText[i])
						continue
					}
					break
				}
			}
			continue
		}
		// Backtick or double-quoted identifier
		if ch == '`' || ch == '"' {
			quote := ch
			out.WriteByte(ch)
			for i++; i < n; i++ {
				out.WriteByte(sqlText[i])
				if sqlText[i] == quote {
					if i+1 < n && sqlText[i+1] == quote {
						i++
						out.WriteByte(sqlText[i])
						continue
					}
					break
				}
			}
			continue
		}
		// Line comment --
		if ch == '-' && i+1 < n && sqlText[i+1] == '-' {
			for ; i < n && sqlText[i] != '\n'; i++ {
				out.WriteByte(sqlText[i])
			}
			if i < n {
				out.WriteByte(sqlText[i])
			}
			continue
		}
		// Block comment /* ... */
		if ch == '/' && i+1 < n && sqlText[i+1] == '*' {
			out.WriteString("/*")
			for i += 2; i < n; i++ {
				out.WriteByte(sqlText[i])
				if sqlText[i] == '*' && i+1 < n && sqlText[i+1] == '/' {
					i++
					out.WriteByte(sqlText[i])
					break
				}
			}
			continue
		}
		if ch == '?' && argIdx < len(args) {
			out.WriteString(d.FormatLiteral(args[argIdx]))
			argIdx++
			continue
		}
		out.WriteByte(ch)
	}
	return out.String(), nil
}

func (c *chHTTPClient) fetchVersion(ctx context.Context) (string, error) {
	resp, err := c.queryCompact(ctx, c.cfg.DatabaseName, "SELECT version()", true, "")
	if err != nil {
		return "", err
	}
	if len(resp.Data) > 0 && len(resp.Data[0]) > 0 {
		v := strings.TrimSpace(chCellString(resp.Data[0][0]))
		if v != "" {
			return "ClickHouse " + v, nil
		}
	}
	return "ClickHouse", nil
}

func (d *clickHouseDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	httpCli := newCHHTTPClient(cfg)
	ver, err := httpCli.fetchVersion(ctx)
	if err != nil {
		httpCli.close()
		return nil, err
	}
	dbName := strings.TrimSpace(cfg.DatabaseName)
	if dbName == "" {
		dbName = "default"
	}
	return &chPool{
		http:    httpCli,
		version: ver,
		cfg:     cfg,
		dialect: clickHouseDialect{},
		intro:   &chIntrospector{http: httpCli, defaultDB: dbName, dialect: clickHouseDialect{}},
	}, nil
}

func (d *clickHouseDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	httpCli := newCHHTTPClient(cfg)
	ver, err := httpCli.fetchVersion(ctx)
	if err != nil {
		httpCli.close()
		return nil, err
	}
	dbName := strings.TrimSpace(cfg.DatabaseName)
	if dbName == "" {
		dbName = "default"
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &chPinned{
		http:        httpCli,
		version:     ver,
		dbName:      dbName,
		ro:          cfg.ReadOnly,
		dialect:     clickHouseDialect{},
		intro:       &chIntrospector{http: httpCli, defaultDB: dbName, dialect: clickHouseDialect{}},
		closeDialer: closeDialer,
	}, nil
}

// --- chPool ---

type chPool struct {
	http    *chHTTPClient
	version string
	cfg     ResolvedConfig
	dialect clickHouseDialect
	intro   *chIntrospector
}

func (p *chPool) Engine() string                 { return "clickhouse" }
func (p *chPool) Capabilities() Capabilities     { return clickHouseCapabilities }
func (p *chPool) ServerVersion() string          { return p.version }
func (p *chPool) Dialect() Dialect               { return p.dialect }
func (p *chPool) Ping(ctx context.Context) error { _, err := p.http.fetchVersion(ctx); return err }
func (p *chPool) Introspector() MetaIntrospector { return p.intro }
func (p *chPool) KV() KVExecutor                 { return nil }
func (p *chPool) Document() DocumentExecutor     { return nil }
func (p *chPool) Close() error {
	p.http.close()
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return nil
}

// --- chPinned ---

type chPinned struct {
	mu           sync.Mutex
	http         *chHTTPClient
	version      string
	dbName       string
	ro           bool
	dialect      clickHouseDialect
	intro        *chIntrospector
	closeDialer  func()
	activeCancel context.CancelFunc
	activeQID    string
}

func (c *chPinned) Engine() string             { return "clickhouse" }
func (c *chPinned) Capabilities() Capabilities { return clickHouseCapabilities }
func (c *chPinned) ServerVersion() string      { return c.version }
func (c *chPinned) DatabaseName() string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.dbName
}
func (c *chPinned) SchemaName() string { return "" }
func (c *chPinned) ReadOnly() bool     { return c.ro }
func (c *chPinned) Dialect() Dialect   { return c.dialect }
func (c *chPinned) Ping(ctx context.Context) error {
	_, err := c.http.fetchVersion(ctx)
	return err
}
func (c *chPinned) UseDatabase(ctx context.Context, database, _ string) error {
	db := strings.TrimSpace(database)
	if db == "" {
		return rpc.Error("BAD_PARAMS", "数据库名称不能为空")
	}
	// Verify database exists or is accessible
	if _, err := c.http.queryCompact(ctx, db, "SELECT currentDatabase()", true, ""); err != nil {
		return err
	}
	c.mu.Lock()
	c.dbName = db
	c.intro.setDefaultDB(db)
	c.mu.Unlock()
	return nil
}
func (c *chPinned) TxBegin(context.Context, bool, string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "ClickHouse HTTP 接口不支持交互式事务")
}
func (c *chPinned) TxCommit(context.Context) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "ClickHouse HTTP 接口不支持交互式事务")
}
func (c *chPinned) TxRollback(context.Context, string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "ClickHouse HTTP 接口不支持交互式事务")
}
func (c *chPinned) TxSavepoint(context.Context, string, string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "ClickHouse 不支持保存点")
}
func (c *chPinned) InTransaction() bool  { return false }
func (c *chPinned) Savepoints() []string { return nil }

func (c *chPinned) Query(ctx context.Context, sqlText string, args ...any) (RowStream, error) {
	qid := "rdch-" + rpc.ID()[:16]
	qCtx, cancel := context.WithCancel(ctx)
	c.mu.Lock()
	dbName := c.dbName
	c.activeCancel = cancel
	c.activeQID = qid
	c.mu.Unlock()

	defer func() {
		cancel()
		c.mu.Lock()
		if c.activeQID == qid {
			c.activeCancel = nil
			c.activeQID = ""
		}
		c.mu.Unlock()
	}()

	resp, err := c.http.queryCompact(qCtx, dbName, sqlText, c.ro, qid, args...)
	if err != nil {
		return nil, err
	}
	cols := make([]QueryColumn, len(resp.Meta))
	for i, m := range resp.Meta {
		low := strings.ToLower(m.Type)
		cols[i] = QueryColumn{
			Name:          m.Name,
			DBType:        m.Type,
			CanonicalType: c.dialect.MapCanonicalType(m.Type),
			Nullable:      strings.HasPrefix(low, "nullable("),
		}
	}
	return &chRowStream{cols: cols, rows: resp.Data, idx: -1}, nil
}

func (c *chPinned) Exec(ctx context.Context, sqlText string, args ...any) (int64, string, error) {
	if c.ro {
		return 0, "", rpc.Error("DB_READ_ONLY", "当前连接处于只读模式，已拦截 ClickHouse 写入或 DDL 语句")
	}
	boundSQL, err := bindClickHouseParams(sqlText, args...)
	if err != nil {
		return 0, "", err
	}
	qid := "rdch-" + rpc.ID()[:16]
	qCtx, cancel := context.WithCancel(ctx)
	c.mu.Lock()
	dbName := c.dbName
	c.activeCancel = cancel
	c.activeQID = qid
	c.mu.Unlock()

	defer func() {
		cancel()
		c.mu.Lock()
		if c.activeQID == qid {
			c.activeCancel = nil
			c.activeQID = ""
		}
		c.mu.Unlock()
	}()

	_, written, err := c.http.doSQL(qCtx, dbName, boundSQL, false, false, qid)
	if err != nil {
		return 0, "", err
	}
	return written, "", nil
}

func (c *chPinned) CancelActive(ctx context.Context) error {
	c.mu.Lock()
	cancel := c.activeCancel
	qid := c.activeQID
	c.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	if qid != "" {
		killCtx, killCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer killCancel()
		_, _, _ = c.http.doSQL(killCtx, "system", fmt.Sprintf("KILL QUERY WHERE query_id = %s", quoteCHString(qid)), false, false, "")
	}
	return nil
}

func (c *chPinned) Explain(ctx context.Context, sqlText string, _ bool, format string) (ExplainResult, error) {
	trimmed := strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(sqlText), ";"))
	if trimmed == "" {
		return ExplainResult{}, rpc.Error("BAD_PARAMS", "请提供需要分析执行计划的 SQL 语句")
	}
	prefix := "EXPLAIN "
	switch strings.ToLower(strings.TrimSpace(format)) {
	case "ast":
		prefix = "EXPLAIN AST "
	case "syntax":
		prefix = "EXPLAIN SYNTAX "
	case "pipeline":
		prefix = "EXPLAIN PIPELINE "
	case "plan", "text", "tree", "json", "":
		prefix = "EXPLAIN "
	}
	resp, err := c.http.queryCompact(ctx, c.DatabaseName(), prefix+trimmed, true, "")
	if err != nil {
		return ExplainResult{}, err
	}
	var lines []string
	rows := make([][]any, 0, len(resp.Data))
	nodes := make([]ExplainNode, 0, len(resp.Data))
	for i, r := range resp.Data {
		rowCopy := make([]any, len(r))
		var parts []string
		for j, cell := range r {
			v := normalizeCHValue(cell)
			rowCopy[j] = v
			parts = append(parts, chCellString(cell))
		}
		rows = append(rows, rowCopy)
		line := strings.Join(parts, " ")
		lines = append(lines, line)
		if t := strings.TrimSpace(line); t != "" {
			nodes = append(nodes, ExplainNode{
				ID:        fmt.Sprintf("ch-node-%d", i+1),
				Operation: t,
			})
		}
	}
	cols := make([]QueryColumn, len(resp.Meta))
	for i, m := range resp.Meta {
		cols[i] = QueryColumn{
			Name:          m.Name,
			DBType:        m.Type,
			CanonicalType: c.dialect.MapCanonicalType(m.Type),
		}
	}
	return ExplainResult{
		Engine:    "clickhouse",
		Format:    "text",
		Raw:       strings.Join(lines, "\n"),
		Columns:   cols,
		Rows:      rows,
		PlanNodes: nodes,
	}, nil
}

func (c *chPinned) Introspector() MetaIntrospector { return c.intro }
func (c *chPinned) KV() KVExecutor                 { return nil }
func (c *chPinned) Document() DocumentExecutor     { return nil }
func (c *chPinned) Close() error {
	c.http.close()
	if c.closeDialer != nil {
		fn := c.closeDialer
		c.closeDialer = nil
		fn()
	}
	return nil
}

// --- chRowStream ---

type chRowStream struct {
	cols []QueryColumn
	rows [][]any
	idx  int
}

func (s *chRowStream) Columns() []QueryColumn { return s.cols }
func (s *chRowStream) Next() bool {
	s.idx++
	return s.idx < len(s.rows)
}
func (s *chRowStream) ScanRow(reg CellRegistrar) ([]any, error) {
	if s.idx < 0 || s.idx >= len(s.rows) {
		return nil, io.EOF
	}
	rawRow := s.rows[s.idx]
	out := make([]any, len(s.cols))
	for i := range s.cols {
		if i >= len(rawRow) || rawRow[i] == nil {
			out[i] = nil
			continue
		}
		val := normalizeCHValue(rawRow[i])
		if str, ok := val.(string); ok && len(str) > InlineTextLimit && reg != nil {
			out[i] = normalizeString(str, reg)
			continue
		}
		out[i] = val
	}
	return out, nil
}
func (s *chRowStream) ScanRowRaw() ([]any, error) {
	if s.idx < 0 || s.idx >= len(s.rows) {
		return nil, io.EOF
	}
	rawRow := s.rows[s.idx]
	out := make([]any, len(s.cols))
	for i := range s.cols {
		if i >= len(rawRow) || rawRow[i] == nil {
			out[i] = nil
			continue
		}
		out[i] = normalizeCHValue(rawRow[i])
	}
	return out, nil
}
func (s *chRowStream) Err() error   { return nil }
func (s *chRowStream) Close() error { return nil }

func normalizeCHValue(v any) any {
	switch x := v.(type) {
	case nil:
		return nil
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return i
		}
		if f, err := x.Float64(); err == nil {
			return f
		}
		return x.String()
	case string, bool, int64, float64:
		return x
	default:
		if b, err := json.Marshal(x); err == nil {
			return string(b)
		}
		return fmt.Sprint(x)
	}
}

func chCellString(v any) string {
	switch x := v.(type) {
	case nil:
		return ""
	case string:
		return x
	case json.Number:
		return x.String()
	default:
		return fmt.Sprint(x)
	}
}

func chCellInt64Ptr(v any) *int64 {
	if v == nil {
		return nil
	}
	switch x := v.(type) {
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return &n
		}
	case int64:
		n := x
		return &n
	case float64:
		n := int64(x)
		return &n
	case string:
		if n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64); err == nil {
			return &n
		}
	}
	return nil
}

// --- chIntrospector ---

type chIntrospector struct {
	mu        sync.RWMutex
	http      *chHTTPClient
	defaultDB string
	dialect   clickHouseDialect
}

func (in *chIntrospector) setDefaultDB(db string) {
	in.mu.Lock()
	in.defaultDB = db
	in.mu.Unlock()
}

func (in *chIntrospector) effectiveDB(database string) string {
	if strings.TrimSpace(database) != "" {
		return strings.TrimSpace(database)
	}
	in.mu.RLock()
	db := in.defaultDB
	in.mu.RUnlock()
	if db == "" {
		return "default"
	}
	return db
}

func (in *chIntrospector) ListObjects(ctx context.Context, database, _, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	k := strings.ToLower(strings.TrimSpace(kind))
	db := in.effectiveDB(database)
	if limit <= 0 {
		limit = 500
	}
	if offset < 0 {
		offset = 0
	}

	var items []ObjectSummary
	switch k {
	case "database":
		resp, err := in.http.queryCompact(ctx, "system",
			"SELECT name, engine, comment FROM system.databases ORDER BY name", true, "")
		if err != nil {
			return nil, 0, false, err
		}
		for _, r := range resp.Data {
			if len(r) < 1 {
				continue
			}
			item := ObjectSummary{Kind: "database", Name: chCellString(r[0])}
			if len(r) >= 2 {
				item.Engine = chCellString(r[1])
			}
			if len(r) >= 3 {
				item.Comment = chCellString(r[2])
			}
			items = append(items, item)
		}

	case "table", "view", "materialized_view":
		var cond string
		switch k {
		case "table":
			cond = "engine NOT IN ('View', 'MaterializedView', 'LiveView', 'WindowView')"
		case "view":
			cond = "engine IN ('View', 'LiveView', 'WindowView')"
		case "materialized_view":
			cond = "engine = 'MaterializedView'"
		}
		q := fmt.Sprintf(
			"SELECT name, database, engine, total_rows, total_bytes, comment FROM system.tables WHERE database = %s AND %s ORDER BY name",
			quoteCHString(db), cond,
		)
		resp, err := in.http.queryCompact(ctx, db, q, true, "")
		if err != nil {
			return nil, 0, false, err
		}
		for _, r := range resp.Data {
			if len(r) < 1 {
				continue
			}
			item := ObjectSummary{
				Kind:     k,
				Name:     chCellString(r[0]),
				Database: db,
			}
			if len(r) >= 2 && chCellString(r[1]) != "" {
				item.Database = chCellString(r[1])
			}
			if len(r) >= 3 {
				item.Engine = chCellString(r[2])
			}
			if len(r) >= 4 {
				item.RowCountEstimate = chCellInt64Ptr(r[3])
			}
			if len(r) >= 5 {
				item.DataBytes = chCellInt64Ptr(r[4])
			}
			if len(r) >= 6 {
				item.Comment = chCellString(r[5])
			}
			items = append(items, item)
		}

	default:
		return []ObjectSummary{}, 0, false, nil
	}

	if f := strings.ToLower(strings.TrimSpace(filter)); f != "" {
		filtered := make([]ObjectSummary, 0, len(items))
		for _, it := range items {
			if strings.Contains(strings.ToLower(it.Name), f) {
				filtered = append(filtered, it)
			}
		}
		items = filtered
	}
	total := len(items)
	if offset >= total {
		return []ObjectSummary{}, total, false, nil
	}
	end := min(offset+limit, total)
	return items[offset:end], total, end < total, nil
}

func (in *chIntrospector) InspectObject(ctx context.Context, database, _, kind, name string) (TableInspect, error) {
	db := in.effectiveDB(database)
	name = strings.TrimSpace(name)
	if name == "" {
		return TableInspect{}, rpc.Error("BAD_PARAMS", "对象名称不能为空")
	}
	k := strings.ToLower(strings.TrimSpace(kind))
	if k == "" {
		k = "table"
	}

	res := TableInspect{
		Database:    db,
		Name:        name,
		Kind:        k,
		Columns:     []ColumnDef{},
		PrimaryKey:  []string{},
		Indexes:     []IndexDef{},
		ForeignKeys: []ForeignKeyDef{},
		Checks:      []CheckConstraintDef{},
		Triggers:    []TriggerDef{},
	}

	colSQL := fmt.Sprintf(
		"SELECT name, type, default_kind, default_expression, comment, is_in_primary_key, position FROM system.columns WHERE database = %s AND table = %s ORDER BY position",
		quoteCHString(db), quoteCHString(name),
	)
	colResp, err := in.http.queryCompact(ctx, db, colSQL, true, "")
	if err != nil {
		return TableInspect{}, err
	}
	for i, r := range colResp.Data {
		if len(r) < 2 {
			continue
		}
		colName := chCellString(r[0])
		colType := chCellString(r[1])
		defKind := ""
		defExpr := ""
		comment := ""
		isPK := false
		pos := i + 1
		if len(r) >= 3 {
			defKind = chCellString(r[2])
		}
		if len(r) >= 4 {
			defExpr = chCellString(r[3])
		}
		if len(r) >= 5 {
			comment = chCellString(r[4])
		}
		if len(r) >= 6 {
			pkStr := strings.TrimSpace(chCellString(r[5]))
			isPK = pkStr == "1" || strings.EqualFold(pkStr, "true")
		}
		if len(r) >= 7 {
			if p := chCellInt64Ptr(r[6]); p != nil && *p > 0 {
				pos = int(*p)
			}
		}
		var defVal *string
		if defExpr != "" {
			v := defExpr
			defVal = &v
		}
		col := ColumnDef{
			Name:            colName,
			Type:            colType,
			CanonicalType:   in.dialect.MapCanonicalType(colType),
			Nullable:        strings.HasPrefix(strings.ToLower(strings.TrimSpace(colType)), "nullable("),
			DefaultValue:    defVal,
			DefaultIsExpr:   strings.EqualFold(defKind, "MATERIALIZED") || strings.EqualFold(defKind, "ALIAS"),
			PrimaryKey:      isPK,
			Comment:         comment,
			OrdinalPosition: pos,
		}
		res.Columns = append(res.Columns, col)
		if isPK {
			res.PrimaryKey = append(res.PrimaryKey, colName)
		}
	}

	tblSQL := fmt.Sprintf(
		"SELECT engine, total_rows, total_bytes, comment, create_table_query FROM system.tables WHERE database = %s AND name = %s LIMIT 1",
		quoteCHString(db), quoteCHString(name),
	)
	if tblResp, err := in.http.queryCompact(ctx, db, tblSQL, true, ""); err == nil && len(tblResp.Data) > 0 {
		r := tblResp.Data[0]
		if len(r) >= 1 {
			res.StorageEngine = chCellString(r[0])
		}
		if len(r) >= 2 {
			res.RowCountEstimate = chCellInt64Ptr(r[1])
		}
		if len(r) >= 3 {
			res.DataBytes = chCellInt64Ptr(r[2])
		}
		if len(r) >= 4 {
			res.Comment = chCellString(r[3])
		}
		if len(r) >= 5 {
			res.DDL = chCellString(r[4])
		}
	}

	if len(res.Columns) == 0 && res.StorageEngine == "" && res.DDL == "" {
		return TableInspect{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("ClickHouse 中未找到对象 %s.%s", db, name))
	}
	return res, nil
}

func (in *chIntrospector) GetDDL(ctx context.Context, database, _, kind, name string) (string, error) {
	db := in.effectiveDB(database)
	name = strings.TrimSpace(name)
	if name == "" {
		return "", rpc.Error("BAD_PARAMS", "对象名称不能为空")
	}
	k := strings.ToLower(strings.TrimSpace(kind))
	var sqlText string
	switch k {
	case "database":
		sqlText = "SHOW CREATE DATABASE " + in.dialect.QuoteIdent(name)
	default:
		sqlText = "SHOW CREATE TABLE " + in.dialect.QuoteTable(db, "", name)
	}
	resp, err := in.http.queryCompact(ctx, db, sqlText, true, "")
	if err != nil {
		return "", err
	}
	if len(resp.Data) > 0 && len(resp.Data[0]) > 0 {
		return chCellString(resp.Data[0][0]), nil
	}
	return "", rpc.Error("DB_NOT_FOUND", fmt.Sprintf("未获取到 ClickHouse 对象 %s 的 DDL", name))
}

func (in *chIntrospector) DropObject(ctx context.Context, database, _, kind, name string, _, ifExists bool) (string, error) {
	db := in.effectiveDB(database)
	name = strings.TrimSpace(name)
	if name == "" {
		return "", rpc.Error("BAD_PARAMS", "对象名称不能为空")
	}
	ifEx := ""
	if ifExists {
		ifEx = "IF EXISTS "
	}
	var stmt string
	switch strings.ToLower(strings.TrimSpace(kind)) {
	case "database":
		stmt = "DROP DATABASE " + ifEx + in.dialect.QuoteIdent(name)
	case "view", "materialized_view":
		stmt = "DROP VIEW " + ifEx + in.dialect.QuoteTable(db, "", name)
	default:
		stmt = "DROP TABLE " + ifEx + in.dialect.QuoteTable(db, "", name)
	}
	if _, _, err := in.http.doSQL(ctx, db, stmt, in.http.cfg.ReadOnly, false, ""); err != nil {
		return "", err
	}
	return stmt, nil
}

func (in *chIntrospector) RenameObject(ctx context.Context, database, _, _, name, newName string) (string, error) {
	db := in.effectiveDB(database)
	if strings.TrimSpace(name) == "" || strings.TrimSpace(newName) == "" {
		return "", rpc.Error("BAD_PARAMS", "原对象名与新对象名均不能为空")
	}
	stmt := fmt.Sprintf("RENAME TABLE %s TO %s", in.dialect.QuoteTable(db, "", name), in.dialect.QuoteTable(db, "", newName))
	if _, _, err := in.http.doSQL(ctx, db, stmt, in.http.cfg.ReadOnly, false, ""); err != nil {
		return "", err
	}
	return stmt, nil
}

func (in *chIntrospector) TruncateTable(ctx context.Context, database, _, name string, _, _ bool) (string, error) {
	db := in.effectiveDB(database)
	if strings.TrimSpace(name) == "" {
		return "", rpc.Error("BAD_PARAMS", "表名不能为空")
	}
	stmt := "TRUNCATE TABLE " + in.dialect.QuoteTable(db, "", name)
	if _, _, err := in.http.doSQL(ctx, db, stmt, in.http.cfg.ReadOnly, false, ""); err != nil {
		return "", err
	}
	return stmt, nil
}

func (in *chIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, _ string) (CompletionIndex, error) {
	db := in.effectiveDB(database)
	idx := CompletionIndex{
		ConnectionID: connID,
		Database:     db,
		GeneratedAt:  time.Now().UTC().Format(time.RFC3339),
		Schemas:      []string{},
		Tables:       []CompletionTable{},
		Functions:    in.dialect.BuiltinFunctions(),
		Keywords:     in.dialect.BuiltinKeywords(),
	}
	tbls, _, _, err := in.ListObjects(ctx, db, "", "table", "", 300, 0)
	if err != nil {
		return idx, err
	}
	colMap := map[string][]CompletionColumn{}
	colSQL := fmt.Sprintf(
		"SELECT table, name, type, is_in_primary_key FROM system.columns WHERE database = %s ORDER BY table, position LIMIT 5000",
		quoteCHString(db),
	)
	if resp, err := in.http.queryCompact(ctx, db, colSQL, true, ""); err == nil {
		for _, r := range resp.Data {
			if len(r) < 3 {
				continue
			}
			tblName := chCellString(r[0])
			isPK := len(r) >= 4 && (strings.TrimSpace(chCellString(r[3])) == "1")
			colMap[tblName] = append(colMap[tblName], CompletionColumn{
				Name:       chCellString(r[1]),
				Type:       chCellString(r[2]),
				PrimaryKey: isPK,
			})
		}
	}
	for _, t := range tbls {
		idx.Tables = append(idx.Tables, CompletionTable{
			Name:    t.Name,
			Kind:    t.Kind,
			Columns: colMap[t.Name],
		})
	}
	return idx, nil
}

func (in *chIntrospector) MaintainObject(ctx context.Context, database, _, _, objectName, action string) (MaintainObjectResult, error) {
	start := time.Now()
	db := in.effectiveDB(database)
	if strings.TrimSpace(objectName) == "" {
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "表名不能为空")
	}
	act := strings.ToLower(strings.TrimSpace(action))
	var stmt string
	switch act {
	case "optimize":
		stmt = "OPTIMIZE TABLE " + in.dialect.QuoteTable(db, "", objectName) + " FINAL"
	case "check":
		stmt = "CHECK TABLE " + in.dialect.QuoteTable(db, "", objectName)
	case "refresh_mview", "refresh_mview_concurrent":
		stmt = "SYSTEM REFRESH VIEW " + in.dialect.QuoteTable(db, "", objectName)
	case "enable_trigger", "disable_trigger":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "ClickHouse 不支持触发器对象")
	case "enable_event", "disable_event":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "ClickHouse 不支持数据库定时事件（EVENT）")
	default:
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "ClickHouse 维护操作仅支持 optimize / check / refresh_mview")
	}
	readOnly := act == "check"
	if in.http.cfg.ReadOnly && !readOnly {
		return MaintainObjectResult{}, rpc.Error("DB_READ_ONLY", "只读模式下禁止执行 OPTIMIZE TABLE")
	}
	if _, _, err := in.http.doSQL(ctx, db, stmt, readOnly, false, ""); err != nil {
		return MaintainObjectResult{}, err
	}
	return MaintainObjectResult{
		OK:        true,
		Action:    act,
		Summary:   fmt.Sprintf("已对 ClickHouse 表 %s.%s 执行 %s", db, objectName, act),
		ElapsedMs: time.Since(start).Milliseconds(),
	}, nil
}

func (in *chIntrospector) Dependencies(_ context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	return DependenciesResult{
		Object: ObjectRef{
			ConnectionID: connectionID,
			Database:     in.effectiveDB(database),
			Schema:       schema,
			Kind:         objectKind,
			Name:         objectName,
		},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}, nil
}
