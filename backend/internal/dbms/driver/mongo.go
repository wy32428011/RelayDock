package driver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"
	"go.mongodb.org/mongo-driver/v2/mongo/readpref"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&mongoDriver{}, "mongo")
}

var mongoCapabilities = Capabilities{
	Transactions:      false,
	Savepoints:        false,
	Schemas:           false,
	Views:             true,
	MaterializedViews: false,
	Routines:          false,
	Triggers:          false,
	Events:            false,
	Sequences:         false,
	Explain:           true,
	KillQuery:         false,
	ServerMonitor:     true,
	UserAdmin:         true,
	InlineEdit:        true,
	DDLDesign:         false,
	NoSQLDocument:     true,
	NoSQLKeyValue:     false,
	SupportsReadOnly:  true,
}

type mongoDialect struct{}

func (mongoDialect) Engine() string                   { return "mongodb" }
func (mongoDialect) QuoteIdent(name string) string    { return name }
func (mongoDialect) QuoteTable(_, _, t string) string { return t }
func (mongoDialect) Placeholder(_ int) string         { return "?" }
func (mongoDialect) MapCanonicalType(t string) string { return MapCanonicalTypeCommon(t) }
func (mongoDialect) FormatLiteral(v any) string       { return fmt.Sprint(v) }
func (mongoDialect) BuiltinFunctions() []string       { return []string{} }
func (mongoDialect) BuiltinKeywords() []string {
	return []string{
		"$match", "$group", "$project", "$sort", "$limit", "$skip", "$lookup", "$unwind",
		"$addFields", "$set", "$unset", "$count", "$facet", "$eq", "$ne", "$gt", "$gte", "$lt", "$lte",
		"$in", "$nin", "$and", "$or", "$not", "$exists", "$regex", "$inc", "$push", "$pull",
	}
}

type mongoContextDialer struct {
	dial func(ctx context.Context, network, addr string) (net.Conn, error)
}

func (d mongoContextDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return d.dial(ctx, network, address)
}

// BuildMongoClientOptions constructs *options.ClientOptions from ResolvedConfig (exported for unit tests).
func BuildMongoClientOptions(cfg ResolvedConfig) (*options.ClientOptions, error) {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 27017
	}
	timeout := 20 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}

	mopts := cfg.Options.MongoDB
	if mopts != nil && mopts.ConnectTimeoutSeconds > 0 {
		timeout = time.Duration(mopts.ConnectTimeoutSeconds) * time.Second
	}

	clientOpts := options.Client().
		SetAppName("RelayDock").
		SetConnectTimeout(timeout).
		SetServerSelectionTimeout(timeout)

	if mopts != nil && mopts.SRV {
		// Use mongodb+srv:// without embedding credentials in the URI string.
		clientOpts.ApplyURI("mongodb+srv://" + host + "/")
	} else {
		clientOpts.SetHosts([]string{net.JoinHostPort(host, fmt.Sprintf("%d", port))})
	}

	if strings.TrimSpace(cfg.Username) != "" {
		authSource := "admin"
		if strings.TrimSpace(cfg.DatabaseName) != "" {
			authSource = strings.TrimSpace(cfg.DatabaseName)
		}
		authMech := ""
		if mopts != nil {
			if strings.TrimSpace(mopts.AuthSource) != "" {
				authSource = strings.TrimSpace(mopts.AuthSource)
			}
			authMech = strings.TrimSpace(mopts.AuthMechanism)
		}
		cred := options.Credential{
			Username:      cfg.Username,
			Password:      cfg.Password,
			AuthSource:    authSource,
			AuthMechanism: authMech,
		}
		clientOpts.SetAuth(cred)
	}

	if mopts != nil {
		if strings.TrimSpace(mopts.ReplicaSet) != "" {
			clientOpts.SetReplicaSet(strings.TrimSpace(mopts.ReplicaSet))
		}
		if mopts.DirectConnection != nil {
			clientOpts.SetDirect(*mopts.DirectConnection)
		}
		if mopts.MaxPoolSize > 0 {
			clientOpts.SetMaxPoolSize(uint64(mopts.MaxPoolSize))
		}
		if mopts.RetryWrites != nil {
			clientOpts.SetRetryWrites(*mopts.RetryWrites)
		}
		if rp := parseMongoReadPref(mopts.ReadPreference); rp != nil {
			clientOpts.SetReadPreference(rp)
		}
	}

	if cfg.Dialer != nil && cfg.Dialer.DialContext != nil {
		clientOpts.SetDialer(mongoContextDialer{dial: cfg.Dialer.DialContext})
	}
	if cfg.Dialer != nil && cfg.Dialer.TLSConfig != nil && !strings.EqualFold(cfg.TLSMode, "disabled") && cfg.TLSMode != "" {
		clientOpts.SetTLSConfig(cfg.Dialer.TLSConfig.Clone())
	}

	return clientOpts, nil
}

func parseMongoReadPref(pref string) *readpref.ReadPref {
	switch strings.ToLower(strings.TrimSpace(pref)) {
	case "primary":
		return readpref.Primary()
	case "primarypreferred":
		return readpref.PrimaryPreferred()
	case "secondary":
		return readpref.Secondary()
	case "secondarypreferred":
		return readpref.SecondaryPreferred()
	case "nearest":
		return readpref.Nearest()
	default:
		return nil
	}
}

type mongoDriver struct{}

func (d *mongoDriver) Engine() string             { return "mongodb" }
func (d *mongoDriver) Capabilities() Capabilities { return mongoCapabilities }
func (d *mongoDriver) Dialect() Dialect           { return mongoDialect{} }

func connectMongoClient(ctx context.Context, cfg ResolvedConfig, maxPool uint64) (*mongo.Client, string, error) {
	tryConnect := func(disableTLS bool) (*mongo.Client, string, error) {
		c := cfg
		if disableTLS {
			c.TLSMode = "disabled"
		}
		opts, err := BuildMongoClientOptions(c)
		if err != nil {
			return nil, "", err
		}
		if c.Options.MongoDB == nil || c.Options.MongoDB.MaxPoolSize <= 0 {
			opts.SetMaxPoolSize(maxPool)
		}
		cli, err := mongo.Connect(opts)
		if err != nil {
			return nil, "", err
		}
		if err := cli.Ping(ctx, readpref.PrimaryPreferred()); err != nil {
			_ = cli.Disconnect(context.Background())
			return nil, "", err
		}
		ver := "MongoDB"
		var buildInfo bson.M
		if err := cli.Database("admin").RunCommand(ctx, bson.D{{Key: "buildInfo", Value: 1}}).Decode(&buildInfo); err == nil {
			if v, ok := buildInfo["version"].(string); ok && v != "" {
				ver = v
			}
		}
		return cli, ver, nil
	}

	cli, ver, err := tryConnect(false)
	if err != nil && strings.EqualFold(cfg.TLSMode, "preferred") && isTLSError(err) {
		cli, ver, err = tryConnect(true)
	}
	if err != nil {
		return nil, "", classifyMongoErr(err)
	}
	return cli, ver, nil
}

func (d *mongoDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	cli, ver, err := connectMongoClient(ctx, cfg, 4)
	if err != nil {
		return nil, err
	}
	docExec := &mongoDocExec{client: cli, defaultDB: cfg.DatabaseName}
	intro := &mongoIntrospector{client: cli, defaultDB: cfg.DatabaseName, readOnly: cfg.ReadOnly}
	return &mongoPool{
		client:  cli,
		version: ver,
		cfg:     cfg,
		intro:   intro,
		doc:     docExec,
	}, nil
}

func (d *mongoDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	cli, ver, err := connectMongoClient(ctx, cfg, 2)
	if err != nil {
		return nil, err
	}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	dbName := strings.TrimSpace(cfg.DatabaseName)
	if dbName == "" {
		dbName = "test"
	}
	docExec := &mongoDocExec{client: cli, defaultDB: dbName}
	intro := &mongoIntrospector{client: cli, defaultDB: dbName, readOnly: cfg.ReadOnly}
	return &mongoPinned{
		client:      cli,
		version:     ver,
		dbName:      dbName,
		ro:          cfg.ReadOnly,
		intro:       intro,
		doc:         docExec,
		closeDialer: closeDialer,
	}, nil
}

type mongoPool struct {
	client  *mongo.Client
	version string
	cfg     ResolvedConfig
	intro   *mongoIntrospector
	doc     *mongoDocExec
}

func (p *mongoPool) Engine() string             { return "mongodb" }
func (p *mongoPool) Capabilities() Capabilities { return mongoCapabilities }
func (p *mongoPool) ServerVersion() string      { return p.version }
func (p *mongoPool) Dialect() Dialect           { return mongoDialect{} }
func (p *mongoPool) Ping(ctx context.Context) error {
	return p.client.Ping(ctx, readpref.PrimaryPreferred())
}
func (p *mongoPool) Introspector() MetaIntrospector { return p.intro }
func (p *mongoPool) KV() KVExecutor                 { return nil }
func (p *mongoPool) Document() DocumentExecutor     { return p.doc }
func (p *mongoPool) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := p.client.Disconnect(ctx)
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return err
}

type mongoPinned struct {
	client      *mongo.Client
	version     string
	mu          sync.Mutex
	dbName      string
	ro          bool
	intro       *mongoIntrospector
	doc         *mongoDocExec
	closeDialer func()
}

func (c *mongoPinned) Engine() string             { return "mongodb" }
func (c *mongoPinned) Capabilities() Capabilities { return mongoCapabilities }
func (c *mongoPinned) ServerVersion() string      { return c.version }
func (c *mongoPinned) DatabaseName() string       { c.mu.Lock(); defer c.mu.Unlock(); return c.dbName }
func (c *mongoPinned) SchemaName() string         { return "" }
func (c *mongoPinned) ReadOnly() bool             { return c.ro }
func (c *mongoPinned) Dialect() Dialect           { return mongoDialect{} }
func (c *mongoPinned) Ping(ctx context.Context) error {
	return c.client.Ping(ctx, readpref.PrimaryPreferred())
}
func (c *mongoPinned) Introspector() MetaIntrospector       { return c.intro }
func (c *mongoPinned) KV() KVExecutor                       { return nil }
func (c *mongoPinned) Document() DocumentExecutor           { return c.doc }
func (c *mongoPinned) InTransaction() bool                  { return false }
func (c *mongoPinned) Savepoints() []string                 { return nil }
func (c *mongoPinned) CancelActive(_ context.Context) error { return nil }

func (c *mongoPinned) UseDatabase(_ context.Context, database, _ string) error {
	database = strings.TrimSpace(database)
	if database == "" {
		return rpc.Error("BAD_PARAMS", "MongoDB 数据库名称不能为空")
	}
	c.mu.Lock()
	c.dbName = database
	c.intro.defaultDB = database
	c.doc.defaultDB = database
	c.mu.Unlock()
	return nil
}

func (c *mongoPinned) TxBegin(_ context.Context, _ bool, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 请在集合浏览器或聚合管道中执行操作，暂不支持交互式 SQL 事务控制")
}
func (c *mongoPinned) TxCommit(_ context.Context) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 不支持 SQL 事务提交")
}
func (c *mongoPinned) TxRollback(_ context.Context, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 不支持 SQL 事务回滚")
}
func (c *mongoPinned) TxSavepoint(_ context.Context, _, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 不支持保存点")
}
func (c *mongoPinned) Query(_ context.Context, _ string, _ ...any) (RowStream, error) {
	return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 请使用文档查询（db.mongo.find）或聚合管道（db.mongo.aggregate）")
}
func (c *mongoPinned) Exec(_ context.Context, _ string, _ ...any) (int64, string, error) {
	return 0, "", rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 请使用文档变更接口（db.mongo.mutate）")
}
func (c *mongoPinned) Explain(_ context.Context, _ string, _ bool, _ string) (ExplainResult, error) {
	return ExplainResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 请在 db.mongo.find / db.mongo.aggregate 中设置 explain: true 查看执行计划")
}
func (c *mongoPinned) Close() error {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	err := c.client.Disconnect(ctx)
	if c.closeDialer != nil {
		c.closeDialer()
	}
	return err
}

// --- BSON Extended JSON Parsing & Guardrail Helpers ---

// ParseMongoDoc parses an optional Extended JSON object string into bson.D.
func ParseMongoDoc(raw string, allowEmpty bool) (bson.D, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		if allowEmpty {
			return bson.D{}, nil
		}
		return nil, rpc.Error("DB_MONGO_INVALID_QUERY", "MongoDB JSON 文档不能为空")
	}
	var doc bson.D
	if err := bson.UnmarshalExtJSON([]byte(trimmed), false, &doc); err != nil {
		return nil, rpc.Error("DB_MONGO_INVALID_QUERY", "MongoDB JSON 查询语法无效："+sqlutil.RedactSQL(err.Error()))
	}
	return doc, nil
}

// ParseMongoPipeline parses a JSON array of aggregation pipeline stages and enforces readOnly against $out/$merge.
func ParseMongoPipeline(pipelineJSON string, readOnly bool) ([]bson.D, error) {
	trimmed := strings.TrimSpace(pipelineJSON)
	if trimmed == "" {
		return nil, rpc.Error("DB_MONGO_INVALID_QUERY", "聚合管道 pipelineJson 不能为空")
	}
	var rawStages []json.RawMessage
	if err := json.Unmarshal([]byte(trimmed), &rawStages); err != nil {
		return nil, rpc.Error("DB_MONGO_INVALID_QUERY", "聚合管道必须为合法的 JSON 数组")
	}
	stages := make([]bson.D, 0, len(rawStages))
	for idx, rs := range rawStages {
		var stage bson.D
		if err := bson.UnmarshalExtJSON(rs, false, &stage); err != nil {
			return nil, rpc.Error("DB_MONGO_INVALID_QUERY", fmt.Sprintf("聚合管道第 %d 阶段语法无效", idx+1))
		}
		if readOnly {
			for _, elem := range stage {
				if elem.Key == "$out" || elem.Key == "$merge" {
					return nil, rpc.Error("DB_READ_ONLY", "只读模式下禁止在 MongoDB 聚合管道中使用 $out 或 $merge 写入阶段")
				}
			}
		}
		stages = append(stages, stage)
	}
	return stages, nil
}

// ValidateMongoMutateGuard validates readOnly, empty-filter protection for updateMany/deleteMany, and JSON payloads.
func ValidateMongoMutateGuard(spec MongoMutateSpec, readOnly bool) (filter bson.D, singleDoc bson.D, manyDocs []any, update any, err error) {
	if readOnly {
		return nil, nil, nil, nil, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截文档写入或删除操作")
	}
	if strings.TrimSpace(spec.Database) == "" || strings.TrimSpace(spec.Collection) == "" {
		return nil, nil, nil, nil, rpc.Error("BAD_PARAMS", "MongoDB 文档操作需要指定数据库与集合名称")
	}

	switch spec.Op {
	case "insertOne":
		doc, dErr := ParseMongoDoc(spec.DocumentJSON, false)
		if dErr != nil {
			return nil, nil, nil, nil, dErr
		}
		return nil, doc, nil, nil, nil

	case "insertMany":
		trimmed := strings.TrimSpace(spec.DocumentJSON)
		if trimmed == "" {
			return nil, nil, nil, nil, rpc.Error("DB_MONGO_INVALID_QUERY", "insertMany 需要提供文档 JSON 数组")
		}
		var rawList []json.RawMessage
		if uErr := json.Unmarshal([]byte(trimmed), &rawList); uErr != nil || len(rawList) == 0 {
			return nil, nil, nil, nil, rpc.Error("DB_MONGO_INVALID_QUERY", "insertMany 的 documentJson 必须为非空 JSON 对象数组")
		}
		docs := make([]any, 0, len(rawList))
		for idx, rawItem := range rawList {
			var d bson.D
			if uErr := bson.UnmarshalExtJSON(rawItem, false, &d); uErr != nil {
				return nil, nil, nil, nil, rpc.Error("DB_MONGO_INVALID_QUERY", fmt.Sprintf("insertMany 第 %d 条文档语法无效", idx+1))
			}
			docs = append(docs, d)
		}
		return nil, nil, docs, nil, nil

	case "updateOne", "updateMany":
		flt, fErr := ParseMongoDoc(spec.FilterJSON, true)
		if fErr != nil {
			return nil, nil, nil, nil, fErr
		}
		if spec.Op == "updateMany" && len(flt) == 0 && !spec.Confirmed {
			return nil, nil, nil, nil, rpc.Error("DB_CONFIRM_REQUIRED", "空过滤条件的 updateMany 将修改集合中全部文档，请显式确认（confirmed: true）")
		}
		// Update can be an update operator document or aggregation pipeline array
		updTrim := strings.TrimSpace(spec.UpdateJSON)
		if updTrim == "" {
			return nil, nil, nil, nil, rpc.Error("DB_MONGO_INVALID_QUERY", "更新操作需要提供 updateJson")
		}
		if strings.HasPrefix(updTrim, "[") {
			pipe, pErr := ParseMongoPipeline(updTrim, false)
			if pErr != nil {
				return nil, nil, nil, nil, pErr
			}
			return flt, nil, nil, pipe, nil
		}
		updDoc, uErr := ParseMongoDoc(updTrim, false)
		if uErr != nil {
			return nil, nil, nil, nil, uErr
		}
		return flt, nil, nil, updDoc, nil

	case "replaceOne":
		flt, fErr := ParseMongoDoc(spec.FilterJSON, false)
		if fErr != nil {
			return nil, nil, nil, nil, fErr
		}
		doc, dErr := ParseMongoDoc(spec.DocumentJSON, false)
		if dErr != nil {
			return nil, nil, nil, nil, dErr
		}
		return flt, doc, nil, nil, nil

	case "deleteOne", "deleteMany":
		flt, fErr := ParseMongoDoc(spec.FilterJSON, true)
		if fErr != nil {
			return nil, nil, nil, nil, fErr
		}
		if spec.Op == "deleteMany" && len(flt) == 0 && !spec.Confirmed {
			return nil, nil, nil, nil, rpc.Error("DB_CONFIRM_REQUIRED", "空过滤条件的 deleteMany 将清空集合中全部文档，请显式确认（confirmed: true）")
		}
		return flt, nil, nil, nil, nil

	default:
		return nil, nil, nil, nil, rpc.Error("BAD_PARAMS", "不支持的 MongoDB 文档操作类型："+spec.Op)
	}
}

func bsonDocToJSONAny(val any) any {
	raw, err := bson.MarshalExtJSON(val, false, false)
	if err != nil {
		return fmt.Sprint(val)
	}
	var out any
	if err := json.Unmarshal(raw, &out); err != nil {
		return string(raw)
	}
	return out
}

func formatMongoInsertedID(id any) string {
	switch v := id.(type) {
	case bson.ObjectID:
		return v.Hex()
	default:
		return fmt.Sprint(v)
	}
}

func parseMongoFileID(raw string) any {
	raw = strings.TrimSpace(raw)
	if oid, err := bson.ObjectIDFromHex(raw); err == nil {
		return oid
	}
	return raw
}

// --- MongoDB DocumentExecutor ---

type mongoDocExec struct {
	client    *mongo.Client
	defaultDB string
}

func (m *mongoDocExec) resolveDB(db string) string {
	if strings.TrimSpace(db) != "" {
		return strings.TrimSpace(db)
	}
	return m.defaultDB
}

func (m *mongoDocExec) DefaultDatabase() string {
	if strings.TrimSpace(m.defaultDB) != "" {
		return strings.TrimSpace(m.defaultDB)
	}
	return "admin"
}

func (m *mongoDocExec) RunCommand(ctx context.Context, database string, cmd any) (map[string]any, error) {
	dbName := strings.TrimSpace(database)
	if dbName == "" {
		dbName = m.DefaultDatabase()
	}
	res := m.client.Database(dbName).RunCommand(ctx, cmd)
	if err := res.Err(); err != nil {
		return nil, classifyMongoErr(err)
	}
	var raw bson.Raw
	if err := res.Decode(&raw); err != nil {
		return nil, classifyMongoErr(err)
	}
	ext, err := bson.MarshalExtJSON(raw, false, false)
	if err != nil {
		return nil, err
	}
	var out map[string]any
	if err := json.Unmarshal(ext, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (m *mongoDocExec) Find(ctx context.Context, spec MongoFindSpec) (MongoFindResult, error) {
	start := time.Now()
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.Collection) == "" {
		return MongoFindResult{}, rpc.Error("BAD_PARAMS", "MongoDB 查询需要指定数据库与集合名称")
	}
	filter, err := ParseMongoDoc(spec.FilterJSON, true)
	if err != nil {
		return MongoFindResult{}, err
	}
	proj, err := ParseMongoDoc(spec.ProjectionJSON, true)
	if err != nil {
		return MongoFindResult{}, err
	}
	sortDoc, err := ParseMongoDoc(spec.SortJSON, true)
	if err != nil {
		return MongoFindResult{}, err
	}

	limit := spec.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 5000 {
		limit = 5000
	}
	skip := max(spec.Skip, int64(0))

	db := m.client.Database(dbName)
	coll := db.Collection(spec.Collection)

	findOpts := options.Find().SetSkip(skip).SetLimit(limit + 1)
	if len(proj) > 0 {
		findOpts.SetProjection(proj)
	}
	if len(sortDoc) > 0 {
		findOpts.SetSort(sortDoc)
	}

	cur, err := coll.Find(ctx, filter, findOpts)
	if err != nil {
		return MongoFindResult{}, classifyMongoErr(err)
	}
	defer cur.Close(ctx)

	docs := make([]any, 0, min(limit, 100))
	hasMore := false
	for cur.Next(ctx) {
		if int64(len(docs)) >= limit {
			hasMore = true
			break
		}
		var d bson.D
		if err := cur.Decode(&d); err != nil {
			return MongoFindResult{}, classifyMongoErr(err)
		}
		docs = append(docs, bsonDocToJSONAny(d))
	}
	if err := cur.Err(); err != nil {
		return MongoFindResult{}, classifyMongoErr(err)
	}

	var totalEst *int64
	if len(filter) == 0 {
		if cnt, err := coll.EstimatedDocumentCount(ctx); err == nil {
			totalEst = &cnt
		}
	} else {
		if cnt, err := coll.CountDocuments(ctx, filter); err == nil {
			totalEst = &cnt
		}
	}

	var explainOut any
	if spec.Explain {
		cmd := bson.D{
			{Key: "explain", Value: bson.D{
				{Key: "find", Value: spec.Collection},
				{Key: "filter", Value: filter},
				{Key: "sort", Value: sortDoc},
				{Key: "skip", Value: skip},
				{Key: "limit", Value: limit},
			}},
			{Key: "verbosity", Value: "queryPlanner"},
		}
		var expDoc bson.D
		if err := db.RunCommand(ctx, cmd).Decode(&expDoc); err == nil {
			explainOut = bsonDocToJSONAny(expDoc)
		}
	}

	return MongoFindResult{
		Documents:     docs,
		TotalEstimate: totalEst,
		HasMore:       hasMore,
		ElapsedMs:     time.Since(start).Milliseconds(),
		Explain:       explainOut,
	}, nil
}

func (m *mongoDocExec) Aggregate(ctx context.Context, spec MongoAggregateSpec, readOnly bool) (MongoAggregateResult, error) {
	start := time.Now()
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.Collection) == "" {
		return MongoAggregateResult{}, rpc.Error("BAD_PARAMS", "MongoDB 聚合查询需要指定数据库与集合名称")
	}
	stages, err := ParseMongoPipeline(spec.PipelineJSON, readOnly)
	if err != nil {
		return MongoAggregateResult{}, err
	}

	maxDocs := spec.MaxDocs
	if maxDocs <= 0 {
		maxDocs = 500
	}
	if maxDocs > 10000 {
		maxDocs = 10000
	}

	db := m.client.Database(dbName)
	coll := db.Collection(spec.Collection)

	var explainOut any
	if spec.Explain {
		cmd := bson.D{
			{Key: "explain", Value: bson.D{
				{Key: "aggregate", Value: spec.Collection},
				{Key: "pipeline", Value: stages},
				{Key: "cursor", Value: bson.D{}},
			}},
			{Key: "verbosity", Value: "queryPlanner"},
		}
		var expDoc bson.D
		if err := db.RunCommand(ctx, cmd).Decode(&expDoc); err == nil {
			explainOut = bsonDocToJSONAny(expDoc)
		}
	}

	cur, err := coll.Aggregate(ctx, stages)
	if err != nil {
		return MongoAggregateResult{}, classifyMongoErr(err)
	}
	defer cur.Close(ctx)

	docs := make([]any, 0, min(maxDocs, 100))
	for cur.Next(ctx) {
		if int64(len(docs)) >= maxDocs {
			break
		}
		var d bson.D
		if err := cur.Decode(&d); err != nil {
			return MongoAggregateResult{}, classifyMongoErr(err)
		}
		docs = append(docs, bsonDocToJSONAny(d))
	}
	if err := cur.Err(); err != nil {
		return MongoAggregateResult{}, classifyMongoErr(err)
	}

	return MongoAggregateResult{
		Documents:  docs,
		StageCount: len(stages),
		ElapsedMs:  time.Since(start).Milliseconds(),
		Explain:    explainOut,
	}, nil
}

func (m *mongoDocExec) Mutate(ctx context.Context, spec MongoMutateSpec, readOnly bool) (MongoMutateResult, error) {
	start := time.Now()
	spec.Database = m.resolveDB(spec.Database)
	filter, singleDoc, manyDocs, update, err := ValidateMongoMutateGuard(spec, readOnly)
	if err != nil {
		return MongoMutateResult{}, err
	}

	coll := m.client.Database(spec.Database).Collection(spec.Collection)
	var out MongoMutateResult

	switch spec.Op {
	case "insertOne":
		r, err := coll.InsertOne(ctx, singleDoc)
		if err != nil {
			return MongoMutateResult{}, classifyMongoErr(err)
		}
		out.InsertedIDs = []string{formatMongoInsertedID(r.InsertedID)}
	case "insertMany":
		r, err := coll.InsertMany(ctx, manyDocs)
		if err != nil {
			return MongoMutateResult{}, classifyMongoErr(err)
		}
		out.InsertedIDs = make([]string, len(r.InsertedIDs))
		for i, id := range r.InsertedIDs {
			out.InsertedIDs[i] = formatMongoInsertedID(id)
		}
	case "updateOne":
		r, err := coll.UpdateOne(ctx, filter, update, options.UpdateOne().SetUpsert(spec.Upsert))
		if err != nil {
			return MongoMutateResult{}, classifyMongoErr(err)
		}
		out.MatchedCount = r.MatchedCount
		out.ModifiedCount = r.ModifiedCount
		if r.UpsertedID != nil {
			out.InsertedIDs = []string{formatMongoInsertedID(r.UpsertedID)}
		}
	case "updateMany":
		r, err := coll.UpdateMany(ctx, filter, update, options.UpdateMany().SetUpsert(spec.Upsert))
		if err != nil {
			return MongoMutateResult{}, classifyMongoErr(err)
		}
		out.MatchedCount = r.MatchedCount
		out.ModifiedCount = r.ModifiedCount
		if r.UpsertedID != nil {
			out.InsertedIDs = []string{formatMongoInsertedID(r.UpsertedID)}
		}
	case "replaceOne":
		r, err := coll.ReplaceOne(ctx, filter, singleDoc, options.Replace().SetUpsert(spec.Upsert))
		if err != nil {
			return MongoMutateResult{}, classifyMongoErr(err)
		}
		out.MatchedCount = r.MatchedCount
		out.ModifiedCount = r.ModifiedCount
		if r.UpsertedID != nil {
			out.InsertedIDs = []string{formatMongoInsertedID(r.UpsertedID)}
		}
	case "deleteOne":
		r, err := coll.DeleteOne(ctx, filter)
		if err != nil {
			return MongoMutateResult{}, classifyMongoErr(err)
		}
		out.DeletedCount = r.DeletedCount
	case "deleteMany":
		r, err := coll.DeleteMany(ctx, filter)
		if err != nil {
			return MongoMutateResult{}, classifyMongoErr(err)
		}
		out.DeletedCount = r.DeletedCount
	}

	out.ElapsedMs = time.Since(start).Milliseconds()
	return out, nil
}

func (m *mongoDocExec) Indexes(ctx context.Context, spec MongoIndexesSpec, readOnly bool) ([]MongoIndexInfo, error) {
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.Collection) == "" {
		return nil, rpc.Error("BAD_PARAMS", "MongoDB 索引操作需要指定数据库与集合名称")
	}
	coll := m.client.Database(dbName).Collection(spec.Collection)

	switch spec.Action {
	case "create":
		if readOnly {
			return nil, rpc.Error("DB_READ_ONLY", "只读模式下禁止创建 MongoDB 索引")
		}
		keys, err := ParseMongoDoc(spec.KeysJSON, false)
		if err != nil {
			return nil, err
		}
		idxOpts := options.Index()
		if strings.TrimSpace(spec.Name) != "" {
			idxOpts.SetName(strings.TrimSpace(spec.Name))
		}
		if spec.Unique {
			idxOpts.SetUnique(true)
		}
		if spec.Sparse {
			idxOpts.SetSparse(true)
		}
		if spec.TTLSeconds != nil {
			idxOpts.SetExpireAfterSeconds(*spec.TTLSeconds)
		}
		if _, err := coll.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: keys, Options: idxOpts}); err != nil {
			return nil, classifyMongoErr(err)
		}
	case "drop":
		if readOnly {
			return nil, rpc.Error("DB_READ_ONLY", "只读模式下禁止删除 MongoDB 索引")
		}
		if strings.TrimSpace(spec.Name) == "" {
			return nil, rpc.Error("BAD_PARAMS", "删除索引需要指定索引名称")
		}
		if err := coll.Indexes().DropOne(ctx, strings.TrimSpace(spec.Name)); err != nil {
			return nil, classifyMongoErr(err)
		}
	case "list", "":
		// Fall through to list
	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的 MongoDB 索引操作："+spec.Action)
	}

	specs, err := coll.Indexes().ListSpecifications(ctx)
	if err != nil {
		return nil, classifyMongoErr(err)
	}
	out := make([]MongoIndexInfo, 0, len(specs))
	for _, s := range specs {
		keysRaw, _ := bson.MarshalExtJSON(s.KeysDocument, false, false)
		var keysMap map[string]any
		_ = json.Unmarshal(keysRaw, &keysMap)
		ver := s.Version
		info := MongoIndexInfo{
			Name:       s.Name,
			KeysJSON:   string(keysRaw),
			Keys:       keysMap,
			TTLSeconds: s.ExpireAfterSeconds,
			Version:    &ver,
		}
		if s.Unique != nil {
			info.Unique = *s.Unique
		}
		if s.Sparse != nil {
			info.Sparse = *s.Sparse
		}
		out = append(out, info)
	}
	return out, nil
}

func (m *mongoDocExec) Validation(ctx context.Context, spec MongoValidationSpec, readOnly bool) (MongoValidationResult, error) {
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.Collection) == "" {
		return MongoValidationResult{}, rpc.Error("BAD_PARAMS", "MongoDB 校验规则操作需要指定数据库与集合名称")
	}
	db := m.client.Database(dbName)

	if spec.Action == "set" {
		if readOnly {
			return MongoValidationResult{}, rpc.Error("DB_READ_ONLY", "只读模式下禁止修改集合 Schema 校验规则")
		}
		validatorDoc, err := ParseMongoDoc(spec.ValidatorJSON, true)
		if err != nil {
			return MongoValidationResult{}, err
		}
		cmd := bson.D{
			{Key: "collMod", Value: spec.Collection},
			{Key: "validator", Value: validatorDoc},
		}
		if strings.TrimSpace(spec.ValidationLevel) != "" {
			cmd = append(cmd, bson.E{Key: "validationLevel", Value: spec.ValidationLevel})
		}
		if strings.TrimSpace(spec.ValidationAction) != "" {
			cmd = append(cmd, bson.E{Key: "validationAction", Value: spec.ValidationAction})
		}
		if err := db.RunCommand(ctx, cmd).Err(); err != nil {
			return MongoValidationResult{}, classifyMongoErr(err)
		}
	}

	specs, err := db.ListCollectionSpecifications(ctx, bson.D{{Key: "name", Value: spec.Collection}})
	if err != nil {
		return MongoValidationResult{}, classifyMongoErr(err)
	}
	res := MongoValidationResult{
		ValidatorJSON:    "{}",
		ValidationLevel:  "off",
		ValidationAction: "error",
	}
	if len(specs) > 0 && len(specs[0].Options) > 0 {
		var optDoc bson.M
		if bson.Unmarshal(specs[0].Options, &optDoc) == nil {
			if val, ok := optDoc["validator"]; ok && val != nil {
				if raw, err := bson.MarshalExtJSON(val, false, false); err == nil {
					res.ValidatorJSON = string(raw)
				}
			}
			if lvl, ok := optDoc["validationLevel"].(string); ok && lvl != "" {
				res.ValidationLevel = lvl
			}
			if act, ok := optDoc["validationAction"].(string); ok && act != "" {
				res.ValidationAction = act
			}
		}
	}
	return res, nil
}

func (m *mongoDocExec) gridFSBucket(dbName, bucketName string) *mongo.GridFSBucket {
	db := m.client.Database(dbName)
	if strings.TrimSpace(bucketName) == "" {
		return db.GridFSBucket()
	}
	return db.GridFSBucket(options.GridFSBucket().SetName(strings.TrimSpace(bucketName)))
}

func (m *mongoDocExec) GridFSList(ctx context.Context, spec MongoGridFSListSpec) ([]MongoGridFSFile, bool, error) {
	dbName := m.resolveDB(spec.Database)
	if dbName == "" {
		return nil, false, rpc.Error("BAD_PARAMS", "列举 GridFS 文件需要指定数据库名称")
	}
	bucket := m.gridFSBucket(dbName, spec.Bucket)
	filter := bson.D{}
	if fn := strings.TrimSpace(spec.FilterName); fn != "" {
		filter = bson.D{{Key: "filename", Value: bson.D{{Key: "$regex", Value: fn}, {Key: "$options", Value: "i"}}}}
	}
	limit := spec.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 1000 {
		limit = 1000
	}
	skip := max(spec.Skip, int64(0))

	cur, err := bucket.Find(ctx, filter, options.GridFSFind().SetSkip(int32(skip)).SetLimit(int32(limit+1)))
	if err != nil {
		return nil, false, classifyMongoErr(err)
	}
	defer cur.Close(ctx)

	files := make([]MongoGridFSFile, 0, min(limit, 50))
	hasMore := false
	for cur.Next(ctx) {
		if int64(len(files)) >= limit {
			hasMore = true
			break
		}
		var doc struct {
			ID         any       `bson:"_id"`
			Filename   string    `bson:"filename"`
			Length     int64     `bson:"length"`
			ChunkSize  int32     `bson:"chunkSize"`
			UploadDate time.Time `bson:"uploadDate"`
			MD5        string    `bson:"md5"`
			Metadata   bson.Raw  `bson:"metadata"`
		}
		if err := cur.Decode(&doc); err != nil {
			return nil, false, classifyMongoErr(err)
		}
		f := MongoGridFSFile{
			ID:        formatMongoInsertedID(doc.ID),
			Filename:  doc.Filename,
			Length:    doc.Length,
			ChunkSize: doc.ChunkSize,
			MD5:       doc.MD5,
		}
		if !doc.UploadDate.IsZero() {
			f.UploadDate = doc.UploadDate.UTC().Format(time.RFC3339)
		}
		if len(doc.Metadata) > 0 {
			if raw, err := bson.MarshalExtJSON(doc.Metadata, false, false); err == nil {
				f.MetadataJSON = string(raw)
			}
			var md bson.M
			if bson.Unmarshal(doc.Metadata, &md) == nil {
				if ct, ok := md["contentType"].(string); ok {
					f.ContentType = ct
				}
			}
		}
		files = append(files, f)
	}
	return files, hasMore, cur.Err()
}

func (m *mongoDocExec) GridFSUpload(ctx context.Context, spec MongoGridFSUploadSpec, readOnly bool) (MongoGridFSFile, error) {
	if readOnly {
		return MongoGridFSFile{}, rpc.Error("DB_READ_ONLY", "只读模式下禁止上传 GridFS 文件")
	}
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.FileToken) == "" {
		return MongoGridFSFile{}, rpc.Error("BAD_PARAMS", "上传 GridFS 文件需要指定数据库与本地授权文件")
	}
	srcPath := filepath.Clean(strings.TrimSpace(spec.FileToken))
	if !filepath.IsAbs(srcPath) {
		return MongoGridFSFile{}, rpc.Error("BAD_PARAMS", "上传文件路径无效")
	}
	dir, leaf := filepath.Split(srcPath)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return MongoGridFSFile{}, rpc.Error("BAD_PARAMS", "无法打开本地文件所在目录")
	}
	defer root.Close()
	info, err := root.Lstat(leaf)
	if err != nil || !info.Mode().IsRegular() {
		return MongoGridFSFile{}, rpc.Error("BAD_PARAMS", "选定的本地文件不存在或不是常规文件")
	}
	f, err := root.Open(leaf)
	if err != nil {
		return MongoGridFSFile{}, rpc.Error("BAD_PARAMS", "无法读取选定的本地文件")
	}
	defer f.Close()

	filename := strings.TrimSpace(spec.Filename)
	if filename == "" {
		filename = leaf
	}
	bucket := m.gridFSBucket(dbName, spec.Bucket)
	upOpts := options.GridFSUpload()
	if strings.TrimSpace(spec.ContentType) != "" {
		upOpts.SetMetadata(bson.D{{Key: "contentType", Value: strings.TrimSpace(spec.ContentType)}})
	}

	uploadStream, err := bucket.OpenUploadStream(ctx, filename, upOpts)
	if err != nil {
		return MongoGridFSFile{}, classifyMongoErr(err)
	}
	buf := make([]byte, 64*1024)
	n, copyErr := io.CopyBuffer(uploadStream, f, buf)
	closeErr := uploadStream.Close()
	if copyErr != nil {
		return MongoGridFSFile{}, classifyMongoErr(copyErr)
	}
	if closeErr != nil {
		return MongoGridFSFile{}, classifyMongoErr(closeErr)
	}

	return MongoGridFSFile{
		ID:          formatMongoInsertedID(uploadStream.FileID),
		Filename:    filename,
		Length:      n,
		UploadDate:  time.Now().UTC().Format(time.RFC3339),
		ContentType: spec.ContentType,
	}, nil
}

func (m *mongoDocExec) GridFSDownload(ctx context.Context, spec MongoGridFSDownloadSpec) (int64, string, error) {
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.FileID) == "" || strings.TrimSpace(spec.OutputToken) == "" {
		return 0, "", rpc.Error("BAD_PARAMS", "下载 GridFS 文件需要指定数据库、文件 ID 和本地输出路径")
	}
	dstPath := filepath.Clean(strings.TrimSpace(spec.OutputToken))
	if !filepath.IsAbs(dstPath) {
		return 0, "", rpc.Error("BAD_PARAMS", "下载输出路径无效")
	}
	dir, _ := filepath.Split(dstPath)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return 0, "", rpc.Error("BAD_PARAMS", "无法访问下载输出目录")
	}
	defer root.Close()

	bucket := m.gridFSBucket(dbName, spec.Bucket)
	fileID := parseMongoFileID(spec.FileID)
	dlStream, err := bucket.OpenDownloadStream(ctx, fileID)
	if err != nil {
		return 0, "", classifyMongoErr(err)
	}
	defer dlStream.Close()

	filename := ""
	if gf := dlStream.GetFile(); gf != nil {
		filename = gf.Name
	}

	tmpLeaf := fmt.Sprintf(".rd-gridfs-%s.tmp", rpc.ID()[:12])
	outFile, err := root.OpenFile(tmpLeaf, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return 0, "", rpc.Error("INTERNAL", "无法创建 GridFS 下载临时文件")
	}
	keep := false
	defer func() {
		if !keep {
			_ = root.Remove(tmpLeaf)
		}
	}()

	buf := make([]byte, 64*1024)
	written, copyErr := io.CopyBuffer(outFile, dlStream, buf)
	closeErr := outFile.Close()
	if copyErr != nil {
		return 0, "", classifyMongoErr(copyErr)
	}
	if closeErr != nil {
		return 0, "", rpc.Error("INTERNAL", "关闭下载目标文件失败")
	}
	if err := os.Rename(filepath.Join(dir, tmpLeaf), dstPath); err != nil {
		return 0, "", rpc.Error("INTERNAL", "保存 GridFS 下载文件失败")
	}
	keep = true
	return written, filename, nil
}

func (m *mongoDocExec) GridFSDelete(ctx context.Context, spec MongoGridFSDeleteSpec, readOnly bool) (bool, error) {
	if readOnly {
		return false, rpc.Error("DB_READ_ONLY", "只读模式下禁止删除 GridFS 文件")
	}
	if !spec.Confirmed {
		return false, rpc.Error("DB_CONFIRM_REQUIRED", "删除 GridFS 文件需要显式确认（confirmed: true）")
	}
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.FileID) == "" {
		return false, rpc.Error("BAD_PARAMS", "删除 GridFS 文件需要指定数据库与文件 ID")
	}
	bucket := m.gridFSBucket(dbName, spec.Bucket)
	if err := bucket.Delete(ctx, parseMongoFileID(spec.FileID)); err != nil {
		return false, classifyMongoErr(err)
	}
	return true, nil
}

// --- MongoDB MetaIntrospector ---

type mongoIntrospector struct {
	client    *mongo.Client
	defaultDB string
	readOnly  bool
}

func (i *mongoIntrospector) resolveDB(db string) string {
	if strings.TrimSpace(db) != "" {
		return strings.TrimSpace(db)
	}
	return i.defaultDB
}

func (i *mongoIntrospector) ListObjects(ctx context.Context, database, _, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	var items []ObjectSummary
	switch kind {
	case "database":
		names, err := i.client.ListDatabaseNames(ctx, bson.D{})
		if err != nil {
			return nil, 0, false, classifyMongoErr(err)
		}
		for _, n := range names {
			items = append(items, ObjectSummary{Kind: "database", Name: n})
		}
	case "collection", "table", "view":
		dbName := i.resolveDB(database)
		if dbName == "" {
			return []ObjectSummary{}, 0, false, nil
		}
		specs, err := i.client.Database(dbName).ListCollectionSpecifications(ctx, bson.D{})
		if err != nil {
			return nil, 0, false, classifyMongoErr(err)
		}
		for _, sp := range specs {
			if kind == "view" && sp.Type != "view" {
				continue
			}
			if (kind == "collection" || kind == "table") && sp.Type == "view" {
				continue
			}
			outKind := "collection"
			if sp.Type == "view" {
				outKind = "view"
			}
			items = append(items, ObjectSummary{Kind: outKind, Database: dbName, Name: sp.Name})
		}
	default:
		return []ObjectSummary{}, 0, false, nil
	}
	paged := filterAndPageObjects(items, filter, limit, offset)
	return paged, len(items), offset+limit < len(items) && limit > 0, nil
}

func (i *mongoIntrospector) InspectObject(ctx context.Context, database, _, kind, name string) (TableInspect, error) {
	dbName := i.resolveDB(database)
	res := TableInspect{
		Database:    dbName,
		Name:        name,
		Kind:        kind,
		Columns:     []ColumnDef{},
		PrimaryKey:  []string{"_id"},
		Indexes:     []IndexDef{},
		ForeignKeys: []ForeignKeyDef{},
		Checks:      []CheckConstraintDef{},
		Triggers:    []TriggerDef{},
	}
	if dbName == "" || strings.TrimSpace(name) == "" {
		return res, rpc.Error("BAD_PARAMS", "检查集合需要指定数据库与集合名称")
	}

	db := i.client.Database(dbName)
	coll := db.Collection(name)

	// Sample up to 30 documents to infer field schema
	fieldTypes := map[string]string{}
	var fieldOrder []string
	if cur, err := coll.Find(ctx, bson.D{}, options.Find().SetLimit(30)); err == nil {
		defer cur.Close(ctx)
		for cur.Next(ctx) {
			var doc bson.D
			if cur.Decode(&doc) == nil {
				for _, elem := range doc {
					if _, seen := fieldTypes[elem.Key]; !seen {
						fieldOrder = append(fieldOrder, elem.Key)
						fieldTypes[elem.Key] = inferMongoValueType(elem.Value)
					}
				}
			}
		}
	}
	for idx, k := range fieldOrder {
		t := fieldTypes[k]
		res.Columns = append(res.Columns, ColumnDef{
			Name:            k,
			Type:            t,
			CanonicalType:   mongoTypeToCanonical(t),
			Nullable:        k != "_id",
			PrimaryKey:      k == "_id",
			OrdinalPosition: idx + 1,
		})
	}

	// List indexes
	if specs, err := coll.Indexes().ListSpecifications(ctx); err == nil {
		for _, sp := range specs {
			var keys bson.D
			_ = bson.Unmarshal(sp.KeysDocument, &keys)
			cols := make([]string, 0, len(keys))
			for _, e := range keys {
				cols = append(cols, e.Key)
			}
			uniq := sp.Unique != nil && *sp.Unique
			res.Indexes = append(res.Indexes, IndexDef{
				Name:    sp.Name,
				Columns: cols,
				Unique:  uniq || sp.Name == "_id_",
				Primary: sp.Name == "_id_",
			})
		}
	}

	// Collection options / validator
	if specs, err := db.ListCollectionSpecifications(ctx, bson.D{{Key: "name", Value: name}}); err == nil && len(specs) > 0 && len(specs[0].Options) > 0 {
		if raw, err := bson.MarshalExtJSON(specs[0].Options, false, false); err == nil {
			res.Definition = string(raw)
			res.DDL = string(raw)
		}
	}
	return res, nil
}

func (i *mongoIntrospector) GetDDL(ctx context.Context, database, schema, kind, name string) (string, error) {
	insp, err := i.InspectObject(ctx, database, schema, kind, name)
	if err != nil {
		return "", err
	}
	if insp.DDL != "" {
		return insp.DDL, nil
	}
	b, _ := json.MarshalIndent(map[string]any{
		"database":   insp.Database,
		"collection": insp.Name,
		"indexes":    insp.Indexes,
	}, "", "  ")
	return string(b), nil
}

func (i *mongoIntrospector) DropObject(ctx context.Context, database, _, kind, name string, _, _ bool) (string, error) {
	if i.readOnly {
		return "", rpc.Error("DB_READ_ONLY", "只读模式下禁止删除 MongoDB 对象")
	}
	dbName := i.resolveDB(database)
	switch kind {
	case "database":
		if err := i.client.Database(name).Drop(ctx); err != nil {
			return "", classifyMongoErr(err)
		}
		return fmt.Sprintf("db.getSiblingDB(%q).dropDatabase()", name), nil
	case "collection", "table", "view":
		if err := i.client.Database(dbName).Collection(name).Drop(ctx); err != nil {
			return "", classifyMongoErr(err)
		}
		return fmt.Sprintf("db.getCollection(%q).drop()", name), nil
	default:
		return "", rpc.Error("BAD_PARAMS", "不支持删除该 MongoDB 对象类型："+kind)
	}
}

func (i *mongoIntrospector) RenameObject(ctx context.Context, database, _, _, name, newName string) (string, error) {
	if i.readOnly {
		return "", rpc.Error("DB_READ_ONLY", "只读模式下禁止重命名 MongoDB 集合")
	}
	dbName := i.resolveDB(database)
	cmd := bson.D{
		{Key: "renameCollection", Value: dbName + "." + name},
		{Key: "to", Value: dbName + "." + newName},
	}
	if err := i.client.Database("admin").RunCommand(ctx, cmd).Err(); err != nil {
		return "", classifyMongoErr(err)
	}
	return fmt.Sprintf("db.getCollection(%q).renameCollection(%q)", name, newName), nil
}

func (i *mongoIntrospector) TruncateTable(ctx context.Context, database, _, name string, _, _ bool) (string, error) {
	if i.readOnly {
		return "", rpc.Error("DB_READ_ONLY", "只读模式下禁止清空 MongoDB 集合")
	}
	dbName := i.resolveDB(database)
	if _, err := i.client.Database(dbName).Collection(name).DeleteMany(ctx, bson.D{}); err != nil {
		return "", classifyMongoErr(err)
	}
	return fmt.Sprintf("db.getCollection(%q).deleteMany({})", name), nil
}

func (i *mongoIntrospector) BuildCompletionIndex(ctx context.Context, connID, database, _ string) (CompletionIndex, error) {
	dbName := i.resolveDB(database)
	idx := CompletionIndex{
		ConnectionID: connID,
		Database:     dbName,
		GeneratedAt:  time.Now().UTC().Format(time.RFC3339),
		Schemas:      []string{},
		Tables:       []CompletionTable{},
		Functions:    []string{},
		Keywords:     mongoDialect{}.BuiltinKeywords(),
	}
	if colls, _, _, err := i.ListObjects(ctx, dbName, "", "collection", "", 200, 0); err == nil {
		for _, c := range colls {
			idx.Tables = append(idx.Tables, CompletionTable{Name: c.Name, Kind: "table", Columns: []CompletionColumn{}})
		}
	}
	return idx, nil
}

func (i *mongoIntrospector) MaintainObject(ctx context.Context, database, _, _, objectName, action string) (MaintainObjectResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(action))
	dbName := i.resolveDB(database)
	if dbName == "" || strings.TrimSpace(objectName) == "" {
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "MongoDB 集合维护需要指定数据库和集合名称")
	}
	db := i.client.Database(dbName)
	var cmd bson.D
	switch act {
	case "analyze", "check":
		cmd = bson.D{{Key: "validate", Value: objectName}}
	case "optimize", "vacuum":
		cmd = bson.D{{Key: "compact", Value: objectName}}
	case "reindex":
		cmd = bson.D{{Key: "reIndex", Value: objectName}}
	default:
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "MongoDB 不支持该维护操作："+act)
	}
	var out bson.M
	if err := db.RunCommand(ctx, cmd).Decode(&out); err != nil {
		return MaintainObjectResult{}, classifyMongoErr(err)
	}
	row := map[string]any{}
	for k, v := range out {
		row[k] = bsonDocToJSONAny(v)
	}
	return MaintainObjectResult{
		OK:        true,
		Action:    act,
		Summary:   fmt.Sprintf("MongoDB %s.%s %s 完成", dbName, objectName, act),
		ElapsedMs: time.Since(start).Milliseconds(),
		Rows:      []map[string]any{row},
	}, nil
}

func (i *mongoIntrospector) Dependencies(ctx context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	dbName := i.resolveDB(database)
	res := DependenciesResult{
		Object: ObjectRef{
			ConnectionID: connectionID,
			Database:     dbName,
			Schema:       schema,
			Kind:         objectKind,
			Name:         objectName,
		},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}
	if dbName == "" || strings.TrimSpace(objectName) == "" {
		return res, nil
	}
	specs, err := i.client.Database(dbName).ListCollectionSpecifications(ctx, bson.D{})
	if err != nil {
		return res, classifyMongoErr(err)
	}
	for _, sp := range specs {
		if sp.Type != "view" || len(sp.Options) == 0 {
			continue
		}
		var opt bson.M
		if bson.Unmarshal(sp.Options, &opt) != nil {
			continue
		}
		viewOn, _ := opt["viewOn"].(string)
		if viewOn == "" {
			continue
		}
		if strings.EqualFold(sp.Name, objectName) {
			res.References = append(res.References, DependencyEdge{Kind: "collection", Database: dbName, Name: viewOn, Relation: "view", Detail: "viewOn"})
		} else if strings.EqualFold(viewOn, objectName) {
			res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{Kind: "view", Database: dbName, Name: sp.Name, Relation: "view", Detail: "viewOn " + objectName})
		}
	}
	return res, nil
}

func inferMongoValueType(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bson.ObjectID:
		return "objectId"
	case string:
		return "string"
	case bool:
		return "bool"
	case int32, int64, int:
		return "int"
	case float64, float32:
		return "double"
	case bson.Decimal128:
		return "decimal"
	case bson.DateTime, time.Time:
		return "date"
	case bson.Binary:
		return "binary"
	case bson.A:
		return "array"
	case bson.D, bson.M:
		return "document"
	default:
		return "unknown"
	}
}

func mongoTypeToCanonical(t string) string {
	switch t {
	case "int":
		return "int"
	case "double":
		return "float"
	case "decimal":
		return "decimal"
	case "bool":
		return "bool"
	case "date":
		return "datetime"
	case "binary":
		return "binary"
	case "array":
		return "array"
	case "document":
		return "document"
	case "string", "objectId":
		return "string"
	default:
		return "unknown"
	}
}

func classifyMongoErr(err error) error {
	if err == nil {
		return nil
	}
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		return err
	}
	if errors.Is(err, context.Canceled) {
		return rpc.Error("DB_QUERY_CANCELLED", "MongoDB 操作已取消")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "authentication failed") || strings.Contains(msg, "unauthorized") || strings.Contains(msg, "auth error") {
		return rpc.Error("DB_AUTH_FAILED", "MongoDB 身份验证失败，请检查用户名、密码与 authSource")
	}
	if isTLSError(err) {
		return rpc.Error("DB_TLS_FAILED", "MongoDB TLS 握手或证书校验失败")
	}
	if strings.Contains(msg, "server selection error") || strings.Contains(msg, "connection refused") || strings.Contains(msg, "no such host") {
		return rpc.Retry("DB_CONNECT_FAILED", "无法连接到 MongoDB 服务器")
	}
	return rpc.Error("DB_QUERY_FAILED", sqlutil.RedactSQL(err.Error()))
}
