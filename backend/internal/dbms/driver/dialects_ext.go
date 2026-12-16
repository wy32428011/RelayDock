package driver

import (
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&dialectAliasDriver{
		engine: "tidb",
		caps:   tidbCapabilities,
		base:   &mysqlDriver{engine: "mysql"},
		adapt:  adaptTiDBConfig,
	})
	Register(&dialectAliasDriver{
		engine: "oceanbase_mysql",
		caps:   oceanBaseMySQLCapabilities,
		base:   &mysqlDriver{engine: "mysql"},
		adapt:  adaptOceanBaseMySQLConfig,
	})
	Register(&dialectAliasDriver{
		engine: "oceanbase_oracle",
		caps:   oceanBaseOracleCapabilities,
		base:   &oracleDriver{},
		adapt:  adaptOceanBaseOracleConfig,
	})
	Register(&dialectAliasDriver{
		engine: "kingbase",
		caps:   kingbaseCapabilities,
		base:   &postgresDriver{},
		adapt:  adaptKingbaseConfig,
	})
	Register(&dialectAliasDriver{
		engine: "opengauss",
		caps:   openGaussCapabilities,
		base:   &postgresDriver{},
		adapt:  adaptOpenGaussConfig,
	})
	Register(&dmDriver{})
	Register(&elasticsearchDriver{})
}

var tidbCapabilities = Capabilities{
	Transactions:      true,
	Savepoints:        true,
	Schemas:           false,
	Views:             true,
	MaterializedViews: false,
	Routines:          false,
	Triggers:          false,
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

var oceanBaseMySQLCapabilities = Capabilities{
	Transactions:      true,
	Savepoints:        true,
	Schemas:           false,
	Views:             true,
	MaterializedViews: false,
	Routines:          true,
	Triggers:          true,
	Events:            false,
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

var oceanBaseOracleCapabilities = Capabilities{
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

var kingbaseCapabilities = Capabilities{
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

var openGaussCapabilities = Capabilities{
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

var dmCapabilities = Capabilities{
	Transactions:      false,
	Savepoints:        false,
	Schemas:           true,
	Views:             true,
	MaterializedViews: false,
	Routines:          false,
	Triggers:          false,
	Events:            false,
	Sequences:         true,
	Explain:           false,
	KillQuery:         false,
	ServerMonitor:     false,
	UserAdmin:         false,
	InlineEdit:        false,
	DDLDesign:         true,
	NoSQLDocument:     false,
	NoSQLKeyValue:     false,
	SupportsReadOnly:  true,
}

var elasticsearchCapabilities = Capabilities{
	Transactions:      false,
	Savepoints:        false,
	Schemas:           false,
	Views:             false,
	MaterializedViews: false,
	Routines:          false,
	Triggers:          false,
	Events:            false,
	Sequences:         false,
	Explain:           false,
	KillQuery:         false,
	ServerMonitor:     true,
	UserAdmin:         false,
	InlineEdit:        false,
	DDLDesign:         false,
	NoSQLDocument:     true,
	NoSQLKeyValue:     false,
	SupportsReadOnly:  true,
}

// FormatOceanBaseUsername constructs the OceanBase wire username ("user@tenant#cluster" or "user@tenant").
// If username already includes an "@" tenant qualifier, it is returned unchanged to avoid double qualification.
func FormatOceanBaseUsername(username, tenant, cluster string) string {
	u := strings.TrimSpace(username)
	t := strings.TrimSpace(tenant)
	c := strings.TrimSpace(cluster)
	if u == "" || strings.Contains(u, "@") || t == "" {
		return u
	}
	if c != "" {
		return u + "@" + t + "#" + c
	}
	return u + "@" + t
}

func adaptTiDBConfig(cfg ResolvedConfig) ResolvedConfig {
	out := cfg
	if out.Port <= 0 {
		out.Port = 4000
	}
	if opts := cfg.Options.TiDB; opts != nil {
		mopts := &MySQLOptions{}
		if cfg.Options.MySQL != nil {
			cp := *cfg.Options.MySQL
			mopts = &cp
		}
		if opts.Charset != "" {
			mopts.Charset = opts.Charset
		}
		if opts.Collation != "" {
			mopts.Collation = opts.Collation
		}
		if opts.Timezone != "" {
			mopts.Timezone = opts.Timezone
		}
		if opts.ConnectTimeoutSeconds > 0 {
			mopts.ConnectTimeoutSeconds = opts.ConnectTimeoutSeconds
		}
		out.Options.MySQL = mopts
	}
	out.Engine = "mysql"
	return out
}

func adaptOceanBaseMySQLConfig(cfg ResolvedConfig) ResolvedConfig {
	out := cfg
	if out.Port <= 0 {
		out.Port = 2881
	}
	if opts := cfg.Options.OceanBaseMySQL; opts != nil {
		out.Username = FormatOceanBaseUsername(out.Username, opts.Tenant, opts.Cluster)
		mopts := &MySQLOptions{}
		if cfg.Options.MySQL != nil {
			cp := *cfg.Options.MySQL
			mopts = &cp
		}
		if opts.Charset != "" {
			mopts.Charset = opts.Charset
		}
		if opts.Timezone != "" {
			mopts.Timezone = opts.Timezone
		}
		if opts.ConnectTimeoutSeconds > 0 {
			mopts.ConnectTimeoutSeconds = opts.ConnectTimeoutSeconds
		}
		out.Options.MySQL = mopts
	}
	out.Engine = "mysql"
	return out
}

func adaptOceanBaseOracleConfig(cfg ResolvedConfig) ResolvedConfig {
	out := cfg
	if out.Port <= 0 {
		out.Port = 2881
	}
	if opts := cfg.Options.OceanBaseOracle; opts != nil {
		out.Username = FormatOceanBaseUsername(out.Username, opts.Tenant, opts.Cluster)
		oopts := &OracleOptions{}
		if cfg.Options.Oracle != nil {
			cp := *cfg.Options.Oracle
			oopts = &cp
		}
		if opts.ServiceName != "" {
			oopts.ServiceName = opts.ServiceName
		}
		if opts.Schema != "" {
			oopts.Schema = opts.Schema
			if out.SchemaName == "" {
				out.SchemaName = opts.Schema
			}
		}
		if opts.ConnectTimeoutSeconds > 0 {
			oopts.ConnectTimeoutSeconds = opts.ConnectTimeoutSeconds
		}
		out.Options.Oracle = oopts
	}
	out.Engine = "oracle"
	return out
}

func adaptKingbaseConfig(cfg ResolvedConfig) ResolvedConfig {
	out := cfg
	if out.Port <= 0 {
		out.Port = 54321
	}
	if strings.TrimSpace(out.DatabaseName) == "" {
		out.DatabaseName = "test"
	}
	if opts := cfg.Options.Kingbase; opts != nil {
		pgopts := &PostgresOptions{}
		if cfg.Options.PostgreSQL != nil {
			cp := *cfg.Options.PostgreSQL
			pgopts = &cp
		}
		if opts.Schema != "" {
			pgopts.Schema = opts.Schema
			if out.SchemaName == "" {
				out.SchemaName = opts.Schema
			}
		}
		if opts.SearchPath != "" {
			pgopts.SearchPath = opts.SearchPath
		}
		if opts.ApplicationName != "" {
			pgopts.ApplicationName = opts.ApplicationName
		}
		if opts.ConnectTimeoutSeconds > 0 {
			pgopts.ConnectTimeoutSeconds = opts.ConnectTimeoutSeconds
		}
		out.Options.PostgreSQL = pgopts
	}
	out.Engine = "postgresql"
	return out
}

func adaptOpenGaussConfig(cfg ResolvedConfig) ResolvedConfig {
	out := cfg
	if out.Port <= 0 {
		out.Port = 5432
	}
	if strings.TrimSpace(out.DatabaseName) == "" {
		out.DatabaseName = "postgres"
	}
	if opts := cfg.Options.OpenGauss; opts != nil {
		pgopts := &PostgresOptions{}
		if cfg.Options.PostgreSQL != nil {
			cp := *cfg.Options.PostgreSQL
			pgopts = &cp
		}
		if opts.Schema != "" {
			pgopts.Schema = opts.Schema
			if out.SchemaName == "" {
				out.SchemaName = opts.Schema
			}
		}
		if opts.SearchPath != "" {
			pgopts.SearchPath = opts.SearchPath
		}
		if opts.ApplicationName != "" {
			pgopts.ApplicationName = opts.ApplicationName
		}
		if opts.ConnectTimeoutSeconds > 0 {
			pgopts.ConnectTimeoutSeconds = opts.ConnectTimeoutSeconds
		}
		out.Options.PostgreSQL = pgopts
	}
	out.Engine = "postgresql"
	return out
}

type aliasDialect struct {
	Dialect
	engine string
}

func (d aliasDialect) Engine() string { return d.engine }

type aliasPool struct {
	Pool
	engine  string
	caps    Capabilities
	dialect Dialect
}

func (p *aliasPool) Engine() string             { return p.engine }
func (p *aliasPool) Capabilities() Capabilities { return p.caps }
func (p *aliasPool) Dialect() Dialect           { return p.dialect }

type aliasPinned struct {
	PinnedConn
	engine  string
	caps    Capabilities
	dialect Dialect
}

func (c *aliasPinned) Engine() string             { return c.engine }
func (c *aliasPinned) Capabilities() Capabilities { return c.caps }
func (c *aliasPinned) Dialect() Dialect           { return c.dialect }
func (c *aliasPinned) UnwrapPinned() PinnedConn   { return c.PinnedConn }

type dialectAliasDriver struct {
	engine string
	caps   Capabilities
	base   Driver
	adapt  func(ResolvedConfig) ResolvedConfig
}

func (d *dialectAliasDriver) Engine() string             { return d.engine }
func (d *dialectAliasDriver) Capabilities() Capabilities { return d.caps }
func (d *dialectAliasDriver) Dialect() Dialect {
	return aliasDialect{Dialect: d.base.Dialect(), engine: d.engine}
}

func (d *dialectAliasDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	adapted := d.adapt(cfg)
	p, err := d.base.OpenPool(ctx, adapted)
	if err != nil {
		return nil, err
	}
	return &aliasPool{
		Pool:    p,
		engine:  d.engine,
		caps:    d.caps,
		dialect: aliasDialect{Dialect: p.Dialect(), engine: d.engine},
	}, nil
}

func (d *dialectAliasDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	adapted := d.adapt(cfg)
	p, err := d.base.OpenPinned(ctx, adapted)
	if err != nil {
		return nil, err
	}
	return &aliasPinned{
		PinnedConn: p,
		engine:     d.engine,
		caps:       d.caps,
		dialect:    aliasDialect{Dialect: p.Dialect(), engine: d.engine},
	}, nil
}

// --- DM8 (达梦 DM8) modeling_only driver ---

type dmDialect struct{}

func (dmDialect) Engine() string { return "dm" }
func (dmDialect) QuoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}
func (d dmDialect) QuoteTable(_, schema, table string) string {
	if schema != "" {
		return d.QuoteIdent(schema) + "." + d.QuoteIdent(table)
	}
	return d.QuoteIdent(table)
}
func (dmDialect) Placeholder(index int) string          { return fmt.Sprintf(":%d", index) }
func (dmDialect) MapCanonicalType(dbType string) string { return MapCanonicalTypeCommon(dbType) }
func (dmDialect) FormatLiteral(v any) string {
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
		return "0x" + strings.ToUpper(hex.EncodeToString(val))
	case LobRef:
		if val.Binary {
			return "0x" + strings.ToUpper(val.Preview)
		}
		return "'" + strings.ReplaceAll(val.Preview, "'", "''") + "'"
	default:
		return "'" + strings.ReplaceAll(fmt.Sprint(val), "'", "''") + "'"
	}
}
func (dmDialect) BuiltinFunctions() []string {
	return []string{
		"COUNT", "SUM", "AVG", "MIN", "MAX", "LISTAGG",
		"NVL", "NVL2", "COALESCE", "NULLIF", "DECODE", "CASE", "CAST",
		"TO_CHAR", "TO_NUMBER", "TO_DATE", "TO_TIMESTAMP",
		"LENGTH", "LOWER", "UPPER", "TRIM", "SUBSTR", "INSTR", "REPLACE", "CONCAT",
		"SYSDATE", "SYSTIMESTAMP", "CURRENT_TIMESTAMP", "SF_GET_PARA_VALUE",
	}
}
func (dmDialect) BuiltinKeywords() []string {
	return []string{
		"SELECT", "FROM", "WHERE", "JOIN", "LEFT JOIN", "INNER JOIN", "GROUP BY",
		"HAVING", "ORDER BY", "LIMIT", "OFFSET", "TOP", "IDENTITY",
		"INSERT INTO", "VALUES", "UPDATE", "SET", "DELETE FROM", "MERGE INTO",
		"CREATE TABLE", "ALTER TABLE", "COMMENT ON TABLE", "COMMENT ON COLUMN",
		"COMMIT", "ROLLBACK", "SAVEPOINT", "DUAL",
	}
}

type dmDriver struct{}

func (d *dmDriver) Engine() string             { return "dm" }
func (d *dmDriver) Capabilities() Capabilities { return dmCapabilities }
func (d *dmDriver) Dialect() Dialect           { return dmDialect{} }

func (d *dmDriver) OpenPool(_ context.Context, _ ResolvedConfig) (Pool, error) {
	return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "达梦 DM8 当前仅支持 ER 数据建模、DDL 正向生成、SQL 格式化与连接配置保存（modeling_only），暂不支持实时连库")
}

func (d *dmDriver) OpenPinned(_ context.Context, _ ResolvedConfig) (PinnedConn, error) {
	return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "达梦 DM8 当前仅支持 ER 数据建模、DDL 正向生成、SQL 格式化与连接配置保存（modeling_only），暂不支持实时连库")
}

// --- Elasticsearch pure-Go HTTP connectivity driver (for db.connection.probe & catalog) ---

type elasticsearchDriver struct{}

func (d *elasticsearchDriver) Engine() string             { return "elasticsearch" }
func (d *elasticsearchDriver) Capabilities() Capabilities { return elasticsearchCapabilities }
func (d *elasticsearchDriver) Dialect() Dialect           { return nil }

func probeElasticsearchHTTP(ctx context.Context, cfg ResolvedConfig) (string, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 9200
	}
	scheme := "http"
	if cfg.Options.Elasticsearch != nil && strings.EqualFold(cfg.Options.Elasticsearch.Scheme, "https") {
		scheme = "https"
	} else if cfg.Options.Elasticsearch != nil && strings.EqualFold(cfg.Options.Elasticsearch.Scheme, "http") {
		scheme = "http"
	} else if cfg.TLSMode != "" && !strings.EqualFold(cfg.TLSMode, "disabled") {
		scheme = "https"
	}

	timeout := 30 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	if cfg.Options.Elasticsearch != nil && cfg.Options.Elasticsearch.ConnectTimeoutSeconds > 0 {
		timeout = time.Duration(cfg.Options.Elasticsearch.ConnectTimeoutSeconds) * time.Second
	}

	tr := &http.Transport{
		DisableKeepAlives: true,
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
	defer tr.CloseIdleConnections()

	targetURL := fmt.Sprintf("%s://%s/", scheme, net.JoinHostPort(host, strconv.Itoa(port)))
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, targetURL, nil)
	if err != nil {
		return "", rpc.Error("DB_CONNECT_FAILED", "构建 Elasticsearch 连接请求失败")
	}
	req.Header.Set("Accept", "application/json")
	applyElasticsearchAuth(req, cfg)

	resp, err := client.Do(req)
	if err != nil {
		if isTLSError(err) {
			return "", rpc.Error("DB_TLS_FAILED", "Elasticsearch TLS 握手失败，请检查证书或协议模式")
		}
		return "", rpc.Error("DB_CONNECT_FAILED", "无法连接到 Elasticsearch 服务，请检查地址、端口及网络连通性")
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 256*1024))
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return "", rpc.Error("DB_AUTH_FAILED", "Elasticsearch 身份验证失败，请检查用户名/密码或 API Key")
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", rpc.Error("DB_CONNECT_FAILED", fmt.Sprintf("Elasticsearch 节点返回异常状态码 HTTP %d", resp.StatusCode))
	}

	var rootInfo struct {
		ClusterName string `json:"cluster_name"`
		Version     struct {
			Number string `json:"number"`
		} `json:"version"`
	}
	if json.Unmarshal(body, &rootInfo) == nil && rootInfo.Version.Number != "" {
		if rootInfo.ClusterName != "" {
			return fmt.Sprintf("Elasticsearch %s (%s)", rootInfo.Version.Number, rootInfo.ClusterName), nil
		}
		return "Elasticsearch " + rootInfo.Version.Number, nil
	}
	return "Elasticsearch", nil
}

func applyElasticsearchAuth(req *http.Request, cfg ResolvedConfig) {
	apiKeyMode := (cfg.Options.Elasticsearch != nil && cfg.Options.Elasticsearch.APIKeyMode) ||
		strings.EqualFold(cfg.AuthMode, "api_key") || strings.EqualFold(cfg.AuthMode, "token")
	if apiKeyMode {
		if cfg.Password != "" {
			if cfg.Username != "" {
				encoded := base64.StdEncoding.EncodeToString([]byte(cfg.Username + ":" + cfg.Password))
				req.Header.Set("Authorization", "ApiKey "+encoded)
			} else {
				req.Header.Set("Authorization", "ApiKey "+cfg.Password)
			}
		}
		return
	}
	if cfg.Username != "" || cfg.Password != "" {
		req.SetBasicAuth(cfg.Username, cfg.Password)
	}
}

func (d *elasticsearchDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	ver, err := probeElasticsearchHTTP(ctx, cfg)
	if err != nil {
		return nil, err
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &esStubConn{version: ver, cfg: cfg, closeDialer: closeDialer}, nil
}

func (d *elasticsearchDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	ver, err := probeElasticsearchHTTP(ctx, cfg)
	if err != nil {
		return nil, err
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &esStubConn{version: ver, cfg: cfg, closeDialer: closeDialer}, nil
}

type esStubConn struct {
	version     string
	cfg         ResolvedConfig
	closeDialer func()
}

func (c *esStubConn) Engine() string             { return "elasticsearch" }
func (c *esStubConn) Capabilities() Capabilities { return elasticsearchCapabilities }
func (c *esStubConn) ServerVersion() string      { return c.version }
func (c *esStubConn) DatabaseName() string       { return "" }
func (c *esStubConn) SchemaName() string         { return "" }
func (c *esStubConn) ReadOnly() bool             { return c.cfg.ReadOnly }
func (c *esStubConn) Dialect() Dialect           { return nil }
func (c *esStubConn) Ping(ctx context.Context) error {
	_, err := probeElasticsearchHTTP(ctx, c.cfg)
	return err
}
func (c *esStubConn) UseDatabase(context.Context, string, string) error { return nil }
func (c *esStubConn) TxBegin(context.Context, bool, string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Elasticsearch 不支持 SQL 事务")
}
func (c *esStubConn) TxCommit(context.Context) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Elasticsearch 不支持 SQL 事务")
}
func (c *esStubConn) TxRollback(context.Context, string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Elasticsearch 不支持 SQL 事务")
}
func (c *esStubConn) TxSavepoint(context.Context, string, string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Elasticsearch 不支持保存点")
}
func (c *esStubConn) InTransaction() bool  { return false }
func (c *esStubConn) Savepoints() []string { return nil }
func (c *esStubConn) Query(context.Context, string, ...any) (RowStream, error) {
	return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "Elasticsearch 请使用专属检索与 REST 控制台（db.es.*）")
}
func (c *esStubConn) Exec(context.Context, string, ...any) (int64, string, error) {
	return 0, "", rpc.Error("DB_ENGINE_UNSUPPORTED", "Elasticsearch 请使用专属检索与 REST 控制台（db.es.*）")
}
func (c *esStubConn) CancelActive(context.Context) error { return nil }
func (c *esStubConn) Explain(context.Context, string, bool, string) (ExplainResult, error) {
	return ExplainResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "Elasticsearch 请使用 db.es.* 控制台")
}
func (c *esStubConn) Introspector() MetaIntrospector { return nil }
func (c *esStubConn) KV() KVExecutor                 { return nil }
func (c *esStubConn) Document() DocumentExecutor     { return nil }
func (c *esStubConn) Close() error {
	if c.closeDialer != nil {
		fn := c.closeDialer
		c.closeDialer = nil
		fn()
	}
	return nil
}
