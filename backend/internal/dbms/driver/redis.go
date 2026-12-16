package driver

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/redis/go-redis/v9"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func init() {
	Register(&redisDriver{})
}

var redisCapabilities = Capabilities{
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
	UserAdmin:         true,
	InlineEdit:        true,
	DDLDesign:         false,
	NoSQLDocument:     false,
	NoSQLKeyValue:     true,
	SupportsReadOnly:  true,
}

type redisDialect struct{}

func (redisDialect) Engine() string                   { return "redis" }
func (redisDialect) QuoteIdent(name string) string    { return name }
func (redisDialect) QuoteTable(_, _, t string) string { return t }
func (redisDialect) Placeholder(_ int) string         { return "?" }
func (redisDialect) MapCanonicalType(t string) string { return t }
func (redisDialect) FormatLiteral(v any) string       { return fmt.Sprint(v) }
func (redisDialect) BuiltinFunctions() []string       { return []string{} }
func (redisDialect) BuiltinKeywords() []string {
	return []string{
		"SCAN", "HSCAN", "SSCAN", "ZSCAN", "GET", "SET", "DEL", "TTL", "PTTL", "EXPIRE", "PERSIST",
		"TYPE", "HGETALL", "HSET", "HDEL", "LRANGE", "LPUSH", "RPUSH", "SMEMBERS", "SADD", "SREM",
		"ZRANGE", "ZADD", "ZREM", "XRANGE", "XADD", "XDEL", "INFO", "DBSIZE", "SELECT", "PING", "SLOWLOG",
	}
}

type redisDriver struct{}

func (d *redisDriver) Engine() string             { return "redis" }
func (d *redisDriver) Capabilities() Capabilities { return redisCapabilities }
func (d *redisDriver) Dialect() Dialect           { return redisDialect{} }

func redisMode(cfg ResolvedConfig) string {
	if cfg.Options.Redis == nil {
		return "standalone"
	}
	switch strings.ToLower(strings.TrimSpace(cfg.Options.Redis.Mode)) {
	case "sentinel":
		return "sentinel"
	case "cluster":
		return "cluster"
	default:
		return "standalone"
	}
}

func cleanRedisAddrs(addrs []string, fallback string) []string {
	out := make([]string, 0, len(addrs))
	for _, a := range addrs {
		a = strings.TrimSpace(a)
		if a != "" {
			out = append(out, a)
		}
	}
	if len(out) == 0 && fallback != "" {
		out = append(out, fallback)
	}
	return out
}

func buildRedisClient(cfg ResolvedConfig, dbNum int, poolSize int) redis.UniversalClient {
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 6379
	}
	defaultAddr := net.JoinHostPort(host, strconv.Itoa(port))
	timeout := 15 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	if cfg.Options.Redis != nil && cfg.Options.Redis.ConnectTimeoutSeconds > 0 {
		timeout = time.Duration(cfg.Options.Redis.ConnectTimeoutSeconds) * time.Second
	}
	proto := 2
	if cfg.Options.Redis != nil && (cfg.Options.Redis.ProtocolVersion == 2 || cfg.Options.Redis.ProtocolVersion == 3) {
		proto = cfg.Options.Redis.ProtocolVersion
	}
	var dialFn func(ctx context.Context, network, addr string) (net.Conn, error)
	if cfg.Dialer != nil && cfg.Dialer.DialContext != nil {
		d := cfg.Dialer.DialContext
		dialFn = func(ctx context.Context, network, addr string) (net.Conn, error) {
			return d(ctx, network, addr)
		}
	}
	var tlsCfg *tls.Config
	if cfg.Dialer != nil && cfg.Dialer.TLSConfig != nil && !strings.EqualFold(cfg.TLSMode, "disabled") && cfg.TLSMode != "" {
		tlsCfg = cfg.Dialer.TLSConfig.Clone()
	}

	switch redisMode(cfg) {
	case "sentinel":
		masterName := "mymaster"
		var sentinelAddrs []string
		if cfg.Options.Redis != nil {
			if m := strings.TrimSpace(cfg.Options.Redis.SentinelMaster); m != "" {
				masterName = m
			}
			sentinelAddrs = cfg.Options.Redis.SentinelAddresses
		}
		fopts := &redis.FailoverOptions{
			MasterName:      masterName,
			SentinelAddrs:   cleanRedisAddrs(sentinelAddrs, defaultAddr),
			Username:        cfg.Username,
			Password:        cfg.Password,
			DB:              dbNum,
			PoolSize:        poolSize,
			DialTimeout:     timeout,
			ReadTimeout:     timeout,
			WriteTimeout:    timeout,
			MaxRetries:      1,
			Protocol:        proto,
			DisableIdentity: true,
			Dialer:          dialFn,
			TLSConfig:       tlsCfg,
		}
		return redis.NewFailoverClient(fopts)

	case "cluster":
		var clusterAddrs []string
		if cfg.Options.Redis != nil {
			clusterAddrs = cfg.Options.Redis.ClusterAddresses
		}
		copts := &redis.ClusterOptions{
			Addrs:           cleanRedisAddrs(clusterAddrs, defaultAddr),
			Username:        cfg.Username,
			Password:        cfg.Password,
			PoolSize:        poolSize,
			DialTimeout:     timeout,
			ReadTimeout:     timeout,
			WriteTimeout:    timeout,
			MaxRetries:      1,
			Protocol:        proto,
			DisableIdentity: true,
			Dialer:          dialFn,
			TLSConfig:       tlsCfg,
		}
		return redis.NewClusterClient(copts)

	default:
		opts := &redis.Options{
			Addr:            defaultAddr,
			Username:        cfg.Username,
			Password:        cfg.Password,
			DB:              dbNum,
			PoolSize:        poolSize,
			DialTimeout:     timeout,
			ReadTimeout:     timeout,
			WriteTimeout:    timeout,
			MaxRetries:      1,
			Protocol:        proto,
			DisableIdentity: true,
			Dialer:          dialFn,
			TLSConfig:       tlsCfg,
		}
		return redis.NewClient(opts)
	}
}

func resolveRedisDB(cfg ResolvedConfig) int {
	if redisMode(cfg) == "cluster" {
		return 0
	}
	if cfg.DatabaseName != "" {
		s := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(cfg.DatabaseName)), "db")
		if n, err := strconv.Atoi(s); err == nil && n >= 0 {
			return n
		}
	}
	if cfg.Options.Redis != nil && cfg.Options.Redis.DB >= 0 {
		return cfg.Options.Redis.DB
	}
	return 0
}

func probeRedisClient(ctx context.Context, cfg ResolvedConfig, dbNum int, poolSize int) (redis.UniversalClient, string, error) {
	cli := buildRedisClient(cfg, dbNum, poolSize)
	if err := cli.Ping(ctx).Err(); err != nil {
		// Preferred TLS fallback if server speaks plain RESP
		if strings.EqualFold(cfg.TLSMode, "preferred") && isTLSError(err) {
			_ = cli.Close()
			cfgNoTLS := cfg
			cfgNoTLS.TLSMode = "disabled"
			cli = buildRedisClient(cfgNoTLS, dbNum, poolSize)
			if err2 := cli.Ping(ctx).Err(); err2 != nil {
				_ = cli.Close()
				return nil, "", classifyRedisErr(err2)
			}
		} else {
			_ = cli.Close()
			return nil, "", classifyRedisErr(err)
		}
	}
	version := "redis"
	if info, err := cli.Info(ctx, "server").Result(); err == nil {
		for _, ln := range strings.Split(info, "\n") {
			ln = strings.TrimSpace(ln)
			if strings.HasPrefix(ln, "redis_version:") {
				version = strings.TrimPrefix(ln, "redis_version:")
				break
			}
		}
	}
	return cli, version, nil
}

func (d *redisDriver) OpenPool(ctx context.Context, cfg ResolvedConfig) (Pool, error) {
	dbNum := resolveRedisDB(cfg)
	cli, version, err := probeRedisClient(ctx, cfg, dbNum, 4)
	if err != nil {
		return nil, err
	}
	exec := &redisKV{cfg: cfg, clients: map[int]redis.UniversalClient{dbNum: cli}, curDB: dbNum}
	return &redisPool{
		cfg:     cfg,
		version: version,
		kv:      exec,
		intro:   &redisIntrospector{kv: exec},
	}, nil
}

func (d *redisDriver) OpenPinned(ctx context.Context, cfg ResolvedConfig) (PinnedConn, error) {
	dbNum := resolveRedisDB(cfg)
	cli, version, err := probeRedisClient(ctx, cfg, dbNum, 2)
	if err != nil {
		return nil, err
	}
	exec := &redisKV{cfg: cfg, clients: map[int]redis.UniversalClient{dbNum: cli}, curDB: dbNum}
	var closeDialer func()
	if cfg.Dialer != nil {
		closeDialer = cfg.Dialer.Close
	}
	return &redisPinned{
		cfg:         cfg,
		version:     version,
		ro:          cfg.ReadOnly,
		kv:          exec,
		intro:       &redisIntrospector{kv: exec},
		closeDialer: closeDialer,
	}, nil
}

type redisPool struct {
	cfg     ResolvedConfig
	version string
	kv      *redisKV
	intro   *redisIntrospector
}

func (p *redisPool) Engine() string             { return "redis" }
func (p *redisPool) Capabilities() Capabilities { return redisCapabilities }
func (p *redisPool) ServerVersion() string      { return p.version }
func (p *redisPool) Dialect() Dialect           { return redisDialect{} }
func (p *redisPool) Ping(ctx context.Context) error {
	return p.kv.clientFor(p.kv.currentDB()).Ping(ctx).Err()
}
func (p *redisPool) Introspector() MetaIntrospector { return p.intro }
func (p *redisPool) KV() KVExecutor                 { return p.kv }
func (p *redisPool) Document() DocumentExecutor     { return nil }
func (p *redisPool) Close() error {
	p.kv.closeAll()
	if p.cfg.Dialer != nil && p.cfg.Dialer.Close != nil {
		p.cfg.Dialer.Close()
	}
	return nil
}

type redisPinned struct {
	cfg         ResolvedConfig
	version     string
	ro          bool
	kv          *redisKV
	intro       *redisIntrospector
	closeDialer func()
}

func (c *redisPinned) Engine() string             { return "redis" }
func (c *redisPinned) Capabilities() Capabilities { return redisCapabilities }
func (c *redisPinned) ServerVersion() string      { return c.version }
func (c *redisPinned) DatabaseName() string       { return fmt.Sprintf("db%d", c.kv.currentDB()) }
func (c *redisPinned) SchemaName() string         { return "" }
func (c *redisPinned) ReadOnly() bool             { return c.ro }
func (c *redisPinned) Dialect() Dialect           { return redisDialect{} }
func (c *redisPinned) Ping(ctx context.Context) error {
	return c.kv.clientFor(c.kv.currentDB()).Ping(ctx).Err()
}
func (c *redisPinned) Introspector() MetaIntrospector       { return c.intro }
func (c *redisPinned) KV() KVExecutor                       { return c.kv }
func (c *redisPinned) Document() DocumentExecutor           { return nil }
func (c *redisPinned) InTransaction() bool                  { return false }
func (c *redisPinned) Savepoints() []string                 { return nil }
func (c *redisPinned) CancelActive(_ context.Context) error { return nil }

func (c *redisPinned) UseDatabase(ctx context.Context, database, _ string) error {
	s := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(database)), "db")
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 || n > 1024 {
		return rpc.Error("BAD_PARAMS", "Redis 逻辑库编号无效（应为 0–1024 或 db0..db15）")
	}
	if redisMode(c.cfg) == "cluster" && n != 0 {
		return rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis Cluster 模式仅支持逻辑库 db0")
	}
	cli := c.kv.clientFor(n)
	if err := cli.Ping(ctx).Err(); err != nil {
		return classifyRedisErr(err)
	}
	c.kv.setCurrentDB(n)
	return nil
}

func (c *redisPinned) TxBegin(_ context.Context, _ bool, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不支持关系型交互事务，请使用 Redis 控制台或管道命令")
}
func (c *redisPinned) TxCommit(_ context.Context) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不支持关系型事务提交")
}
func (c *redisPinned) TxRollback(_ context.Context, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不支持关系型事务回滚")
}
func (c *redisPinned) TxSavepoint(_ context.Context, _, _ string) error {
	return rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不支持保存点")
}
func (c *redisPinned) Query(_ context.Context, _ string, _ ...any) (RowStream, error) {
	return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "请使用 Redis 命令控制台（db.redis.execCommand）或键浏览器")
}
func (c *redisPinned) Exec(_ context.Context, _ string, _ ...any) (int64, string, error) {
	return 0, "", rpc.Error("DB_ENGINE_UNSUPPORTED", "请使用 Redis 命令控制台（db.redis.execCommand）或键浏览器")
}
func (c *redisPinned) Explain(_ context.Context, _ string, _ bool, _ string) (ExplainResult, error) {
	return ExplainResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不支持 SQL EXPLAIN")
}
func (c *redisPinned) Close() error {
	c.kv.closeAll()
	if c.closeDialer != nil {
		c.closeDialer()
	}
	return nil
}

type redisPubSubEntry struct {
	id     string
	ps     *redis.PubSub
	cancel context.CancelFunc
	done   chan struct{}
}

type redisKV struct {
	cfg     ResolvedConfig
	mu      sync.Mutex
	curDB   int
	clients map[int]redis.UniversalClient
	subs    map[string]*redisPubSubEntry
}

func (r *redisKV) currentDB() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.curDB
}

func (r *redisKV) setCurrentDB(db int) {
	r.mu.Lock()
	r.curDB = db
	r.mu.Unlock()
}

func (r *redisKV) clientFor(db int) redis.UniversalClient {
	if redisMode(r.cfg) == "cluster" {
		db = 0
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if cli, ok := r.clients[db]; ok {
		return cli
	}
	cli := buildRedisClient(r.cfg, db, 2)
	r.clients[db] = cli
	return cli
}

func (r *redisKV) resolveClient(db *int) (redis.UniversalClient, int) {
	if redisMode(r.cfg) == "cluster" {
		return r.clientFor(0), 0
	}
	d := r.currentDB()
	if db != nil && *db >= 0 {
		d = *db
	}
	return r.clientFor(d), d
}

func (r *redisKV) closeAll() {
	r.mu.Lock()
	subs := make([]*redisPubSubEntry, 0, len(r.subs))
	for k, e := range r.subs {
		subs = append(subs, e)
		delete(r.subs, k)
	}
	r.mu.Unlock()

	for _, e := range subs {
		e.cancel()
		_ = e.ps.Close()
		<-e.done
	}

	r.mu.Lock()
	defer r.mu.Unlock()
	for k, cli := range r.clients {
		_ = cli.Close()
		delete(r.clients, k)
	}
}

func (r *redisKV) Subscribe(ctx context.Context, channels, patterns []string, onMessage func(RedisPubSubMessage)) (RedisPubSubSubscribeResult, error) {
	cleanCh := make([]string, 0, len(channels))
	for _, c := range channels {
		c = strings.TrimSpace(c)
		if c != "" {
			cleanCh = append(cleanCh, c)
		}
	}
	cleanPat := make([]string, 0, len(patterns))
	for _, p := range patterns {
		p = strings.TrimSpace(p)
		if p != "" {
			cleanPat = append(cleanPat, p)
		}
	}
	if len(cleanCh) == 0 && len(cleanPat) == 0 {
		return RedisPubSubSubscribeResult{}, rpc.Error("BAD_PARAMS", "请至少指定一个 Redis 频道（channels）或模式（patterns）")
	}

	cli := r.clientFor(r.currentDB())
	var ps *redis.PubSub
	if len(cleanCh) > 0 {
		ps = cli.Subscribe(ctx, cleanCh...)
		if _, err := ps.Receive(ctx); err != nil {
			_ = ps.Close()
			return RedisPubSubSubscribeResult{}, classifyRedisErr(err)
		}
		if len(cleanPat) > 0 {
			if err := ps.PSubscribe(ctx, cleanPat...); err != nil {
				_ = ps.Close()
				return RedisPubSubSubscribeResult{}, classifyRedisErr(err)
			}
		}
	} else {
		ps = cli.PSubscribe(ctx, cleanPat...)
		if _, err := ps.Receive(ctx); err != nil {
			_ = ps.Close()
			return RedisPubSubSubscribeResult{}, classifyRedisErr(err)
		}
	}

	subID := "pubsub-" + rpc.ID()[:16]
	subCtx, cancel := context.WithCancel(context.Background())
	entry := &redisPubSubEntry{
		id:     subID,
		ps:     ps,
		cancel: cancel,
		done:   make(chan struct{}),
	}

	r.mu.Lock()
	if r.subs == nil {
		r.subs = make(map[string]*redisPubSubEntry)
	}
	r.subs[subID] = entry
	r.mu.Unlock()

	ch := ps.Channel()
	go func() {
		defer close(entry.done)
		defer func() {
			_ = ps.Close()
			r.mu.Lock()
			delete(r.subs, subID)
			r.mu.Unlock()
		}()
		for {
			select {
			case <-subCtx.Done():
				return
			case msg, ok := <-ch:
				if !ok || msg == nil {
					return
				}
				payload := msg.Payload
				if len(payload) > InlineTextLimit {
					payload = truncateUTF8String(payload, InlineTextLimit) + "\n...(已截断)"
				}
				if onMessage != nil {
					onMessage(RedisPubSubMessage{
						SubscriptionID: subID,
						Channel:        msg.Channel,
						Pattern:        msg.Pattern,
						Payload:        payload,
						ReceivedAt:     time.Now().UTC().Format(time.RFC3339Nano),
					})
				}
			}
		}
	}()

	return RedisPubSubSubscribeResult{
		SubscriptionID: subID,
		Channels:       cleanCh,
		Patterns:       cleanPat,
	}, nil
}

func (r *redisKV) Unsubscribe(_ context.Context, subscriptionID string) (bool, error) {
	subscriptionID = strings.TrimSpace(subscriptionID)
	var targets []*redisPubSubEntry

	r.mu.Lock()
	if subscriptionID == "" {
		for id, e := range r.subs {
			targets = append(targets, e)
			delete(r.subs, id)
		}
	} else if e, ok := r.subs[subscriptionID]; ok {
		targets = append(targets, e)
		delete(r.subs, subscriptionID)
	}
	r.mu.Unlock()

	if len(targets) == 0 {
		return false, nil
	}
	for _, e := range targets {
		e.cancel()
		_ = e.ps.Close()
		<-e.done
	}
	return true, nil
}

func (r *redisKV) Publish(ctx context.Context, channel, message string, readOnly bool) (int64, error) {
	if readOnly {
		return 0, rpc.Error("DB_READ_ONLY", "当前 Redis 会话处于只读模式，已拦截 PUBLISH 消息发布")
	}
	channel = strings.TrimSpace(channel)
	if channel == "" {
		return 0, rpc.Error("BAD_PARAMS", "发布消息需要指定 Redis 频道名称")
	}
	cli := r.clientFor(r.currentDB())
	n, err := cli.Publish(ctx, channel, message).Result()
	if err != nil {
		return 0, classifyRedisErr(err)
	}
	return n, nil
}

// ScanKeys uses non-blocking cursor SCAN (never KEYS *).
func (r *redisKV) ScanKeys(ctx context.Context, db *int, pattern, keyType, cursor string, count int, includeMeta bool) (RedisScanResult, error) {
	cli, dbNum := r.resolveClient(db)
	if strings.TrimSpace(pattern) == "" {
		pattern = "*"
	}
	if count <= 0 {
		count = 100
	}
	if count > 2000 {
		count = 2000
	}
	var cur uint64
	if strings.TrimSpace(cursor) != "" {
		parsed, err := strconv.ParseUint(strings.TrimSpace(cursor), 10, 64)
		if err != nil {
			return RedisScanResult{}, rpc.Error("BAD_PARAMS", "Redis SCAN 游标必须为非负整数")
		}
		cur = parsed
	}

	var keys []string
	var nextCur uint64
	var err error
	if nativeType := MapRedisScanType(keyType); nativeType != "" {
		keys, nextCur, err = cli.ScanType(ctx, cur, pattern, int64(count), nativeType).Result()
	} else {
		keys, nextCur, err = cli.Scan(ctx, cur, pattern, int64(count)).Result()
	}
	if err != nil {
		return RedisScanResult{}, classifyRedisErr(err)
	}

	var dbSizePtr *int64
	if sz, szErr := cli.DBSize(ctx).Result(); szErr == nil {
		dbSizePtr = &sz
	}

	items := make([]RedisKeySummary, len(keys))
	if includeMeta && len(keys) > 0 {
		pipe := cli.Pipeline()
		typeCmds := make([]*redis.StatusCmd, len(keys))
		ttlCmds := make([]*redis.DurationCmd, len(keys))
		for i, k := range keys {
			typeCmds[i] = pipe.Type(ctx, k)
			ttlCmds[i] = pipe.TTL(ctx, k)
		}
		_, _ = pipe.Exec(ctx)
		for i, k := range keys {
			kt := normalizeRedisType(typeCmds[i].Val())
			ttl := normalizeRedisTTL(ttlCmds[i].Val())
			items[i] = RedisKeySummary{
				Key:        k,
				Type:       kt,
				TTLSeconds: ttl,
			}
		}
	} else {
		for i, k := range keys {
			items[i] = RedisKeySummary{
				Key:        k,
				Type:       "unknown",
				TTLSeconds: -1,
			}
		}
	}

	return RedisScanResult{
		DB:      dbNum,
		Cursor:  strconv.FormatUint(nextCur, 10),
		HasMore: nextCur != 0,
		DBSize:  dbSizePtr,
		Keys:    items,
	}, nil
}

func (r *redisKV) GetKey(ctx context.Context, db *int, key, cursor, match string, count int, start, stop *int64) (RedisKeyValue, error) {
	cli, dbNum := r.resolveClient(db)
	if count <= 0 {
		count = 100
	}
	if count > 2000 {
		count = 2000
	}
	if match == "" {
		match = "*"
	}
	var cur uint64
	if strings.TrimSpace(cursor) != "" {
		if parsed, err := strconv.ParseUint(strings.TrimSpace(cursor), 10, 64); err == nil {
			cur = parsed
		}
	}

	ktRaw, err := cli.Type(ctx, key).Result()
	if err != nil {
		return RedisKeyValue{}, classifyRedisErr(err)
	}
	kt := normalizeRedisType(ktRaw)
	if kt == "none" {
		return RedisKeyValue{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("Redis 键 %s 不存在或已过期", key))
	}
	ttlDur, _ := cli.TTL(ctx, key).Result()
	val := RedisKeyValue{
		Key:        key,
		DB:         dbNum,
		Type:       kt,
		TTLSeconds: normalizeRedisTTL(ttlDur),
	}
	if enc, err := cli.ObjectEncoding(ctx, key).Result(); err == nil {
		val.Encoding = enc
	}
	if mem, err := cli.MemoryUsage(ctx, key).Result(); err == nil && mem >= 0 {
		val.MemoryBytes = &mem
	}

	switch kt {
	case "string":
		raw, err := cli.Get(ctx, key).Bytes()
		if err != nil {
			return RedisKeyValue{}, classifyRedisErr(err)
		}
		ln := int64(len(raw))
		val.Length = &ln
		// Detect HyperLogLog ("HYLL" magic header, >= 16 bytes)
		if len(raw) >= 16 && string(raw[:4]) == "HYLL" {
			if hllCnt, pErr := cli.PFCount(ctx, key).Result(); pErr == nil {
				val.Type = "hll"
				val.HLLCount = &hllCnt
				val.Length = &hllCnt
			}
		}
		// Compute bitmap stats (server BITCOUNT preferred when available, fallback to local popcount)
		if val.Type != "hll" {
			bitLen := int64(len(raw)) * 8
			bitCnt := countBitsInBytes(raw)
			if srvBC, bErr := cli.BitCount(ctx, key, nil).Result(); bErr == nil {
				bitCnt = srvBC
			}
			val.BitCount = &bitCnt
			val.BitLength = &bitLen
			if samples := sampleBitsFromBytes(raw, 256); len(samples) > 0 {
				val.BitSamples = samples
			}
		}
		isBin := !utf8.Valid(raw) || slices.Contains(raw, 0)
		val.StringBinary = isBin
		if isBin {
			slice := raw
			if len(slice) > InlineBinaryLimit {
				slice = slice[:InlineBinaryLimit]
				val.StringTruncated = true
			}
			s := base64.StdEncoding.EncodeToString(slice)
			val.StringValue = &s
		} else {
			s := string(raw)
			if len(s) > InlineTextLimit {
				s = truncateUTF8String(s, InlineTextLimit)
				val.StringTruncated = true
			}
			val.StringValue = &s
		}

	case "hash":
		if ln, err := cli.HLen(ctx, key).Result(); err == nil {
			val.Length = &ln
		}
		pairs, nextCur, err := cli.HScan(ctx, key, cur, match, int64(count)).Result()
		if err != nil {
			return RedisKeyValue{}, classifyRedisErr(err)
		}
		entries := make([]RedisHashEntry, 0, len(pairs)/2)
		for i := 0; i+1 < len(pairs); i += 2 {
			entries = append(entries, RedisHashEntry{Field: pairs[i], Value: pairs[i+1]})
		}
		val.HashEntries = entries
		val.Cursor = strconv.FormatUint(nextCur, 10)
		val.HasMore = nextCur != 0

	case "list":
		ln, _ := cli.LLen(ctx, key).Result()
		val.Length = &ln
		sIdx := int64(0)
		eIdx := int64(count - 1)
		if start != nil {
			sIdx = *start
		}
		if stop != nil {
			eIdx = *stop
		}
		items, err := cli.LRange(ctx, key, sIdx, eIdx).Result()
		if err != nil {
			return RedisKeyValue{}, classifyRedisErr(err)
		}
		val.ListItems = items
		val.HasMore = eIdx >= 0 && ln > eIdx+1

	case "set":
		if ln, err := cli.SCard(ctx, key).Result(); err == nil {
			val.Length = &ln
		}
		members, nextCur, err := cli.SScan(ctx, key, cur, match, int64(count)).Result()
		if err != nil {
			return RedisKeyValue{}, classifyRedisErr(err)
		}
		val.SetMembers = members
		val.Cursor = strconv.FormatUint(nextCur, 10)
		val.HasMore = nextCur != 0

	case "zset", "geo":
		if ln, err := cli.ZCard(ctx, key).Result(); err == nil {
			val.Length = &ln
		}
		pairs, nextCur, err := cli.ZScan(ctx, key, cur, match, int64(count)).Result()
		if err != nil {
			return RedisKeyValue{}, classifyRedisErr(err)
		}
		members := make([]RedisZSetMember, 0, len(pairs)/2)
		memberNames := make([]string, 0, len(pairs)/2)
		for i := 0; i+1 < len(pairs); i += 2 {
			sc, _ := strconv.ParseFloat(pairs[i+1], 64)
			members = append(members, RedisZSetMember{Member: pairs[i], Score: sc})
			memberNames = append(memberNames, pairs[i])
		}
		val.ZSetMembers = members
		val.Cursor = strconv.FormatUint(nextCur, 10)
		val.HasMore = nextCur != 0
		if len(memberNames) > 0 && (kt == "geo" || looksLikeRedisGeoZSet(members)) {
			if geoMembers := fetchRedisGeoMembers(ctx, cli, key, memberNames); len(geoMembers) > 0 {
				val.Type = "geo"
				val.GeoMembers = geoMembers
			}
		}

	case "stream":
		if ln, err := cli.XLen(ctx, key).Result(); err == nil {
			val.Length = &ln
		}
		startID := "-"
		if cursor != "" && cursor != "0" {
			startID = "(" + cursor
		}
		msgs, err := cli.XRangeN(ctx, key, startID, "+", int64(count)).Result()
		if err != nil {
			return RedisKeyValue{}, classifyRedisErr(err)
		}
		entries := make([]RedisStreamEntry, 0, len(msgs))
		for _, m := range msgs {
			f := make(map[string]string, len(m.Values))
			for k, v := range m.Values {
				f[k] = fmt.Sprint(v)
			}
			entries = append(entries, RedisStreamEntry{ID: m.ID, Fields: f})
		}
		val.StreamEntries = entries
		if len(entries) == count {
			val.Cursor = entries[len(entries)-1].ID
			val.HasMore = true
		}

	case "json":
		rawRes, jErr := cli.Do(ctx, "JSON.GET", key, "$").Result()
		if jErr != nil {
			rawRes, jErr = cli.Do(ctx, "JSON.GET", key).Result()
		}
		if jErr != nil {
			if isRedisJSONUnsupportedErr(jErr) {
				return RedisKeyValue{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前 Redis 服务器未加载 RedisJSON (ReJSON) 模块，无法读取 JSON 类型键")
			}
			return RedisKeyValue{}, classifyRedisErr(jErr)
		}
		jsonStr := fmt.Sprint(rawRes)
		if b, ok := rawRes.([]byte); ok {
			jsonStr = string(b)
		} else if s, ok := rawRes.(string); ok {
			jsonStr = s
		}
		val.JSONValue = jsonStr
		ln := int64(len(jsonStr))
		val.Length = &ln
	}

	return val, nil
}

func (r *redisKV) MutateKey(ctx context.Context, spec RedisMutateSpec, readOnly bool) (*RedisKeyValue, error) {
	if readOnly {
		return nil, rpc.Error("DB_READ_ONLY", "当前 Redis 会话处于只读模式，已拦截键修改操作")
	}
	cli, _ := r.resolveClient(spec.DB)

	switch spec.Action {
	case "set_string":
		var exp time.Duration
		if spec.TTLSeconds != nil && *spec.TTLSeconds > 0 {
			exp = time.Duration(*spec.TTLSeconds) * time.Second
		}
		if err := cli.Set(ctx, spec.Key, spec.Value, exp).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "rename":
		if strings.TrimSpace(spec.NewKey) == "" {
			return nil, rpc.Error("BAD_PARAMS", "重命名键需要提供新键名")
		}
		if err := cli.Rename(ctx, spec.Key, spec.NewKey).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
		spec.Key = spec.NewKey
	case "delete":
		if !spec.Confirmed {
			return nil, rpc.Error("DB_CONFIRM_REQUIRED", "删除 Redis 键前请先确认")
		}
		if err := cli.Del(ctx, spec.Key).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
		return nil, nil
	case "expire":
		if spec.TTLSeconds == nil || *spec.TTLSeconds < 0 {
			return nil, rpc.Error("BAD_PARAMS", "请提供有效的 TTL 秒数")
		}
		if err := cli.Expire(ctx, spec.Key, time.Duration(*spec.TTLSeconds)*time.Second).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "persist":
		if err := cli.Persist(ctx, spec.Key).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "hash_set":
		if spec.Field == "" {
			return nil, rpc.Error("BAD_PARAMS", "Hash 字段名不能为空")
		}
		if err := cli.HSet(ctx, spec.Key, spec.Field, spec.Value).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "hash_del":
		if spec.Field == "" {
			return nil, rpc.Error("BAD_PARAMS", "Hash 字段名不能为空")
		}
		if err := cli.HDel(ctx, spec.Key, spec.Field).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "list_push":
		var err error
		if spec.Direction == "left" {
			err = cli.LPush(ctx, spec.Key, spec.Value).Err()
		} else {
			err = cli.RPush(ctx, spec.Key, spec.Value).Err()
		}
		if err != nil {
			return nil, classifyRedisErr(err)
		}
	case "list_set":
		if spec.Index == nil {
			return nil, rpc.Error("BAD_PARAMS", "修改 List 元素需要指定索引")
		}
		if err := cli.LSet(ctx, spec.Key, *spec.Index, spec.Value).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "list_rem":
		cnt := int64(1)
		if spec.Index != nil {
			cnt = *spec.Index
		}
		if err := cli.LRem(ctx, spec.Key, cnt, spec.Value).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "set_add":
		if err := cli.SAdd(ctx, spec.Key, spec.Value).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "set_rem":
		if err := cli.SRem(ctx, spec.Key, spec.Value).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "zset_add":
		score := float64(0)
		if spec.Score != nil {
			score = *spec.Score
		}
		if err := cli.ZAdd(ctx, spec.Key, redis.Z{Score: score, Member: spec.Value}).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "zset_rem":
		if err := cli.ZRem(ctx, spec.Key, spec.Value).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "stream_add":
		if len(spec.Fields) == 0 {
			return nil, rpc.Error("BAD_PARAMS", "Stream 条目至少需要提供一个字段")
		}
		sid := spec.StreamID
		if sid == "" {
			sid = "*"
		}
		vals := make(map[string]any, len(spec.Fields))
		for k, v := range spec.Fields {
			vals[k] = v
		}
		if err := cli.XAdd(ctx, &redis.XAddArgs{Stream: spec.Key, ID: sid, Values: vals}).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "stream_del":
		if spec.StreamID == "" {
			return nil, rpc.Error("BAD_PARAMS", "删除 Stream 条目需要提供条目 ID")
		}
		if err := cli.XDel(ctx, spec.Key, spec.StreamID).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "bit_set":
		if spec.BitOffset == nil || *spec.BitOffset < 0 {
			return nil, rpc.Error("BAD_PARAMS", "Bitmap 设置位需要提供非负位偏移量（bitOffset）")
		}
		if spec.BitValue == nil || (*spec.BitValue != 0 && *spec.BitValue != 1) {
			return nil, rpc.Error("BAD_PARAMS", "Bitmap 位值（bitValue）只能为 0 或 1")
		}
		if err := cli.SetBit(ctx, spec.Key, *spec.BitOffset, *spec.BitValue).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "hll_add":
		members := make([]any, 0, max(len(spec.Members), 1))
		for _, m := range spec.Members {
			members = append(members, m)
		}
		if len(members) == 0 && spec.Value != "" {
			members = append(members, spec.Value)
		}
		if len(members) == 0 {
			return nil, rpc.Error("BAD_PARAMS", "HyperLogLog PFADD 需要提供至少一个元素（members 或 value）")
		}
		if err := cli.PFAdd(ctx, spec.Key, members...).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "geo_add":
		if spec.Longitude == nil || *spec.Longitude < -180 || *spec.Longitude > 180 {
			return nil, rpc.Error("BAD_PARAMS", "Geo 经度（longitude）必须在 -180 到 180 之间")
		}
		if spec.Latitude == nil || *spec.Latitude < -90 || *spec.Latitude > 90 {
			return nil, rpc.Error("BAD_PARAMS", "Geo 纬度（latitude）必须在 -90 到 90 之间")
		}
		member := firstNonEmpty(spec.Value, spec.Field)
		if member == "" && len(spec.Members) > 0 {
			member = strings.TrimSpace(spec.Members[0])
		}
		if member == "" {
			return nil, rpc.Error("BAD_PARAMS", "Geo 添加位置需要提供成员名称")
		}
		if err := cli.GeoAdd(ctx, spec.Key, &redis.GeoLocation{
			Name:      member,
			Longitude: *spec.Longitude,
			Latitude:  *spec.Latitude,
		}).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "geo_rem":
		members := make([]any, 0, max(len(spec.Members), 1))
		for _, m := range spec.Members {
			if strings.TrimSpace(m) != "" {
				members = append(members, m)
			}
		}
		if len(members) == 0 {
			if m := firstNonEmpty(spec.Value, spec.Field); m != "" {
				members = append(members, m)
			}
		}
		if len(members) == 0 {
			return nil, rpc.Error("BAD_PARAMS", "Geo 移除成员需要提供成员名称")
		}
		if err := cli.ZRem(ctx, spec.Key, members...).Err(); err != nil {
			return nil, classifyRedisErr(err)
		}
	case "json_set":
		jPath := strings.TrimSpace(spec.JSONPath)
		if jPath == "" {
			jPath = "$"
		}
		jVal := strings.TrimSpace(spec.Value)
		if jVal == "" || !json.Valid([]byte(jVal)) {
			return nil, rpc.Error("BAD_PARAMS", "JSON.SET 需要提供合法的 JSON 值")
		}
		if err := cli.Do(ctx, "JSON.SET", spec.Key, jPath, jVal).Err(); err != nil {
			if isRedisJSONUnsupportedErr(err) {
				return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前 Redis 服务器未加载 RedisJSON (ReJSON) 模块，不支持 JSON.SET")
			}
			return nil, classifyRedisErr(err)
		}
	case "json_del":
		jPath := strings.TrimSpace(spec.JSONPath)
		if jPath == "" {
			jPath = "$"
		}
		if err := cli.Do(ctx, "JSON.DEL", spec.Key, jPath).Err(); err != nil {
			if isRedisJSONUnsupportedErr(err) {
				return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前 Redis 服务器未加载 RedisJSON (ReJSON) 模块，不支持 JSON.DEL")
			}
			return nil, classifyRedisErr(err)
		}
	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的 Redis 键操作")
	}

	updated, err := r.GetKey(ctx, spec.DB, spec.Key, "0", "*", 100, nil, nil)
	if err != nil {
		return nil, nil
	}
	switch spec.Action {
	case "bit_set":
		updated.Type = "bitmap"
	case "hll_add":
		updated.Type = "hll"
		if updated.HLLCount == nil {
			if cnt, pErr := cli.PFCount(ctx, spec.Key).Result(); pErr == nil {
				updated.HLLCount = &cnt
			}
		}
	case "geo_add", "geo_rem":
		if len(updated.ZSetMembers) > 0 {
			updated.Type = "geo"
			if len(updated.GeoMembers) == 0 {
				names := make([]string, len(updated.ZSetMembers))
				for i, zm := range updated.ZSetMembers {
					names[i] = zm.Member
				}
				updated.GeoMembers = fetchRedisGeoMembers(ctx, cli, spec.Key, names)
			}
		}
	}
	return &updated, nil
}

func (r *redisKV) ExecCommand(ctx context.Context, db *int, command string, args []string, readOnly, confirmedDangerous, _ bool) (RedisExecResult, error) {
	start := time.Now()
	cmd := strings.TrimSpace(command)
	finalArgs := append([]string(nil), args...)
	if len(finalArgs) == 0 && strings.ContainsAny(cmd, " \t") {
		parts := sqlutil.SplitCommandArgs(cmd)
		if len(parts) > 0 {
			cmd = parts[0]
			finalArgs = parts[1:]
		}
	}
	if cmd == "" {
		return RedisExecResult{}, rpc.Error("BAD_PARAMS", "Redis 命令不能为空")
	}

	if readOnly && sqlutil.IsRedisWriteCommand(cmd, finalArgs) {
		return RedisExecResult{}, rpc.Error("DB_READ_ONLY", "当前 Redis 会话处于只读模式，已拦截写入或管理命令")
	}

	if reason, dangerous, hardBlocked := sqlutil.ClassifyRedisDanger(cmd, finalArgs); dangerous {
		if hardBlocked {
			return RedisExecResult{}, rpc.Error("DB_REDIS_COMMAND_BLOCKED", reason)
		}
		if !confirmedDangerous {
			return RedisExecResult{
				OK:                   false,
				ReplyType:            "error",
				Text:                 reason,
				ElapsedMs:            time.Since(start).Milliseconds(),
				RequiresConfirmation: true,
				DangerousReason:      reason,
			}, nil
		}
	}

	// Intercept SELECT to switch our logical DB tracking cleanly
	if strings.EqualFold(cmd, "SELECT") && len(finalArgs) == 1 {
		n, err := strconv.Atoi(finalArgs[0])
		if err != nil || n < 0 || n > 1024 {
			return RedisExecResult{}, rpc.Error("BAD_PARAMS", "Redis SELECT 数据库编号无效")
		}
		if err := r.clientFor(n).Ping(ctx).Err(); err != nil {
			return RedisExecResult{}, classifyRedisErr(err)
		}
		r.setCurrentDB(n)
		return RedisExecResult{
			OK:        true,
			ReplyType: "status",
			Text:      "OK",
			Value:     "OK",
			ElapsedMs: time.Since(start).Milliseconds(),
		}, nil
	}

	cli, _ := r.resolveClient(db)
	cmdArgs := make([]any, 0, 1+len(finalArgs))
	cmdArgs = append(cmdArgs, cmd)
	for _, a := range finalArgs {
		cmdArgs = append(cmdArgs, a)
	}
	res, err := cli.Do(ctx, cmdArgs...).Result()
	elapsed := time.Since(start).Milliseconds()
	if errors.Is(err, redis.Nil) {
		return RedisExecResult{OK: true, ReplyType: "null", Text: "(nil)", Value: nil, ElapsedMs: elapsed}, nil
	}
	if err != nil {
		return RedisExecResult{OK: false, ReplyType: "error", Text: sqlutil.RedactSQL(err.Error()), ElapsedMs: elapsed}, nil
	}

	replyType, text := formatRedisReply(res)
	if len(text) > InlineTextLimit {
		text = truncateUTF8String(text, InlineTextLimit) + "\n...(已截断)"
	}
	return RedisExecResult{
		OK:        true,
		ReplyType: replyType,
		Text:      text,
		Value:     res,
		ElapsedMs: elapsed,
	}, nil
}

func (r *redisKV) Info(ctx context.Context, section string) (RedisInfoResult, error) {
	cli := r.clientFor(r.currentDB())
	var raw string
	var err error
	if strings.TrimSpace(section) != "" {
		raw, err = cli.Info(ctx, strings.TrimSpace(section)).Result()
	} else {
		raw, err = cli.Info(ctx).Result()
	}
	if err != nil {
		return RedisInfoResult{}, classifyRedisErr(err)
	}

	dbCount := 16
	if cfgMap, cfgErr := cli.ConfigGet(ctx, "databases").Result(); cfgErr == nil {
		if v, ok := cfgMap["databases"]; ok {
			if n, err := strconv.Atoi(v); err == nil && n > 0 {
				dbCount = n
			}
		}
	}

	sections, dbs := ParseRedisInfo(raw)
	if len(raw) > 64*1024 {
		raw = truncateUTF8String(raw, 64*1024)
	}
	return RedisInfoResult{
		DBCount:   dbCount,
		Databases: dbs,
		Sections:  sections,
		Raw:       raw,
	}, nil
}

func (r *redisKV) RawDo(ctx context.Context, args ...any) (any, error) {
	cli := r.clientFor(r.currentDB())
	res, err := cli.Do(ctx, args...).Result()
	if err != nil {
		return nil, classifyRedisErr(err)
	}
	return res, nil
}

func (r *redisKV) RawConfigGet(ctx context.Context, pattern string) (map[string]string, error) {
	if strings.TrimSpace(pattern) == "" {
		pattern = "*"
	}
	cli := r.clientFor(r.currentDB())
	m, err := cli.ConfigGet(ctx, pattern).Result()
	if err != nil {
		return nil, classifyRedisErr(err)
	}
	return m, nil
}

// ParseRedisInfo parses Redis INFO output into grouped sections and keyspace database summaries.
func ParseRedisInfo(raw string) ([]RedisInfoSection, []RedisDatabaseInfo) {
	var sections []RedisInfoSection
	var dbs []RedisDatabaseInfo
	var cur *RedisInfoSection

	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		if strings.HasPrefix(line, "#") {
			name := strings.TrimSpace(strings.TrimPrefix(line, "#"))
			sections = append(sections, RedisInfoSection{Name: name, Entries: map[string]string{}})
			cur = &sections[len(sections)-1]
			continue
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok {
			continue
		}
		if cur == nil {
			sections = append(sections, RedisInfoSection{Name: "General", Entries: map[string]string{}})
			cur = &sections[len(sections)-1]
		}
		cur.Entries[k] = v

		if strings.HasPrefix(k, "db") && len(k) > 2 {
			if dbNum, err := strconv.Atoi(k[2:]); err == nil && dbNum >= 0 {
				info := RedisDatabaseInfo{DB: dbNum}
				for _, part := range strings.Split(v, ",") {
					pk, pv, ok := strings.Cut(part, "=")
					if !ok {
						continue
					}
					n, err := strconv.ParseInt(pv, 10, 64)
					if err != nil {
						continue
					}
					switch pk {
					case "keys":
						info.Keys = n
					case "expires":
						info.Expires = n
					case "avg_ttl":
						t := n
						info.AvgTTLMs = &t
					}
				}
				dbs = append(dbs, info)
			}
		}
	}
	slices.SortFunc(dbs, func(a, b RedisDatabaseInfo) int { return a.DB - b.DB })
	if sections == nil {
		sections = []RedisInfoSection{}
	}
	if dbs == nil {
		dbs = []RedisDatabaseInfo{}
	}
	return sections, dbs
}

type redisIntrospector struct {
	kv *redisKV
}

func (i *redisIntrospector) ListObjects(ctx context.Context, database, _, kind, filter string, limit, offset int) ([]ObjectSummary, int, bool, error) {
	switch kind {
	case "database", "redis_db":
		info, err := i.kv.Info(ctx, "keyspace")
		if err != nil {
			return nil, 0, false, err
		}
		keyMap := map[int]int64{}
		for _, d := range info.Databases {
			keyMap[d.DB] = d.Keys
		}
		var all []ObjectSummary
		for dbIdx := 0; dbIdx < info.DBCount; dbIdx++ {
			name := fmt.Sprintf("db%d", dbIdx)
			if filter != "" && !strings.Contains(name, strings.ToLower(filter)) {
				continue
			}
			cnt := keyMap[dbIdx]
			all = append(all, ObjectSummary{
				Kind:             "redis_db",
				Name:             name,
				Database:         name,
				RowCountEstimate: &cnt,
			})
		}
		return all, len(all), false, nil

	case "redis_key":
		var dbPtr *int
		if database != "" {
			s := strings.TrimPrefix(strings.ToLower(database), "db")
			if n, err := strconv.Atoi(s); err == nil && n >= 0 {
				dbPtr = &n
			}
		}
		pattern := "*"
		if strings.TrimSpace(filter) != "" {
			pattern = filter
			if !strings.ContainsAny(pattern, "*?[]") {
				pattern = "*" + pattern + "*"
			}
		}
		res, err := i.kv.ScanKeys(ctx, dbPtr, pattern, "", "0", limit, true)
		if err != nil {
			return nil, 0, false, err
		}
		items := make([]ObjectSummary, len(res.Keys))
		for idx, k := range res.Keys {
			items[idx] = ObjectSummary{
				Kind:     "redis_key",
				Name:     k.Key,
				Database: fmt.Sprintf("db%d", res.DB),
				Extra:    map[string]any{"type": k.Type, "ttlSeconds": k.TTLSeconds},
			}
		}
		return items, len(items), res.HasMore, nil

	default:
		return []ObjectSummary{}, 0, false, nil
	}
}

func (i *redisIntrospector) InspectObject(_ context.Context, _, _, _, _ string) (TableInspect, error) {
	return TableInspect{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "请使用 db.redis.getKey 查看 Redis 键详情")
}
func (i *redisIntrospector) GetDDL(_ context.Context, _, _, _, _ string) (string, error) {
	return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不包含 SQL DDL 定义")
}
func (i *redisIntrospector) DropObject(_ context.Context, _, _, _, _ string, _, _ bool) (string, error) {
	return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "请使用 db.redis.mutateKey 删除 Redis 键")
}
func (i *redisIntrospector) RenameObject(_ context.Context, _, _, _, _, _ string) (string, error) {
	return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "请使用 db.redis.mutateKey 重命名 Redis 键")
}
func (i *redisIntrospector) TruncateTable(_ context.Context, _, _, _ string, _, _ bool) (string, error) {
	return "", rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不支持 TRUNCATE TABLE")
}
func (i *redisIntrospector) BuildCompletionIndex(_ context.Context, connID, database, _ string) (CompletionIndex, error) {
	return CompletionIndex{
		ConnectionID: connID,
		Database:     database,
		GeneratedAt:  time.Now().UTC().Format(time.RFC3339),
		Schemas:      []string{},
		Tables:       []CompletionTable{},
		Functions:    []string{},
		Keywords:     redisDialect{}.BuiltinKeywords(),
	}, nil
}

func normalizeRedisType(t string) string {
	switch strings.ToLower(strings.TrimSpace(t)) {
	case "string", "hash", "list", "set", "zset", "stream", "bitmap", "hll", "geo", "none":
		return strings.ToLower(strings.TrimSpace(t))
	case "rejson-rl", "json":
		return "json"
	default:
		return "unknown"
	}
}

// MapRedisScanType maps RelayDock logical key types (including bitmap/hll/geo/json)
// to native Redis wire TYPE names accepted by `SCAN ... TYPE <type>`.
func MapRedisScanType(keyType string) string {
	switch strings.ToLower(strings.TrimSpace(keyType)) {
	case "", "none", "unknown":
		return ""
	case "bitmap", "hll":
		return "string"
	case "geo":
		return "zset"
	case "json", "rejson-rl":
		return "ReJSON-RL"
	default:
		return strings.ToLower(strings.TrimSpace(keyType))
	}
}

func normalizeRedisTTL(d time.Duration) int64 {
	if d == -1*time.Nanosecond || d == -1*time.Second || d < -time.Second {
		if d == -2*time.Nanosecond || d == -2*time.Second {
			return -2
		}
		return -1
	}
	if d < 0 {
		return -1
	}
	return int64(d.Seconds())
}

func formatRedisReply(res any) (string, string) {
	switch v := res.(type) {
	case nil:
		return "null", "(nil)"
	case int64:
		return "integer", fmt.Sprintf("%d", v)
	case string:
		if v == "OK" || v == "PONG" {
			return "status", v
		}
		return "string", v
	case []any:
		b, err := json.MarshalIndent(v, "", "  ")
		if err != nil {
			return "array", fmt.Sprint(v)
		}
		return "array", string(b)
	default:
		b, err := json.Marshal(v)
		if err != nil {
			return "string", fmt.Sprint(v)
		}
		return "string", string(b)
	}
}

func classifyRedisErr(err error) error {
	if err == nil {
		return nil
	}
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		return err
	}
	if errors.Is(err, context.Canceled) {
		return rpc.Error("DB_QUERY_CANCELLED", "Redis 命令已取消")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return context.DeadlineExceeded
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, "noauth") || strings.Contains(msg, "wrongpass") || strings.Contains(msg, "invalid password") {
		return rpc.Error("DB_AUTH_FAILED", "Redis 认证失败，请检查密码或 ACL 用户名")
	}
	if strings.Contains(msg, "readonly") {
		return rpc.Error("DB_READ_ONLY", "Redis 副本实例处于只读模式")
	}
	if isTLSError(err) {
		return rpc.Error("DB_TLS_FAILED", "Redis TLS 握手或证书校验失败")
	}
	if strings.Contains(msg, "connection refused") || strings.Contains(msg, "no such host") || strings.Contains(msg, "i/o timeout") {
		return rpc.Retry("DB_CONNECT_FAILED", "无法连接到 Redis 服务器")
	}
	return rpc.Error("DB_QUERY_FAILED", sqlutil.RedactSQL(err.Error()))
}
