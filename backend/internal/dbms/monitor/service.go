package monitor

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	minIntervalMs     = 1000
	maxIntervalMs     = 60000
	defaultIntervalMs = 3000
	maxSubscriptions  = 32
)

type sampleState struct {
	lastAt      time.Time
	lastQueries int64
	lastCommits int64
	lastOps     int64
	initialized bool
}

type subscription struct {
	id           string
	sessionID    string
	connectionID string
	engine       string
	interval     time.Duration
	cancel       context.CancelFunc
	done         chan struct{}
	seq          atomic.Int64
	prev         sampleState
}

// Service manages real-time server monitoring subscriptions and on-demand inspection RPCs.
type Service struct {
	store   *state.Store
	resolve ConnResolver
	emitter *session.SafeEmitter

	lifeCtx context.Context
	lifeEnd context.CancelFunc

	mu   sync.Mutex
	subs map[string]*subscription
	wg   sync.WaitGroup

	alertMu        sync.Mutex
	alertLastFired map[string]time.Time
	webhookSem     chan struct{}
	webhookClient  *http.Client
	nowFn          func() time.Time
}

// New creates a monitor.Service.
func New(store *state.Store, resolve ConnResolver, emitter *session.SafeEmitter) *Service {
	if emitter == nil {
		emitter = session.NewSafeEmitter(nil)
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Service{
		store:          store,
		resolve:        resolve,
		emitter:        emitter,
		lifeCtx:        ctx,
		lifeEnd:        cancel,
		subs:           make(map[string]*subscription),
		alertLastFired: make(map[string]time.Time),
		webhookSem:     make(chan struct{}, 8),
		webhookClient: &http.Client{
			Timeout: 5 * time.Second,
		},
	}
}

func newID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

// CapabilitiesForEngine returns the declared monitor capabilities for a database engine.
func CapabilitiesForEngine(engine string) Capabilities {
	switch driver.BaseSQLFamily(engine) {
	case "mysql", "mariadb":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     true,
			KillQuery:       true,
			KillConnection:  true,
			Variables:       true,
			Locks:           true,
			Replication:     true,
			SlowQueries:     true,
		}
	case "postgresql":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     true,
			KillQuery:       true,
			KillConnection:  true,
			Variables:       true,
			Locks:           true,
			Replication:     true,
			SlowQueries:     false,
		}
	case "sqlite":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     false,
			KillQuery:       false,
			KillConnection:  false,
			Variables:       true,
			Locks:           false,
			Replication:     false,
			SlowQueries:     false,
		}
	case "mssql":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     true,
			KillQuery:       false,
			KillConnection:  true,
			Variables:       true,
			Locks:           true,
			Replication:     false,
			SlowQueries:     false,
		}
	case "oracle":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     true,
			KillQuery:       false,
			KillConnection:  true,
			Variables:       true,
			Locks:           true,
			Replication:     false,
			SlowQueries:     false,
		}
	case "clickhouse":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     true,
			KillQuery:       true,
			KillConnection:  false,
			Variables:       true,
			Locks:           false,
			Replication:     false,
			SlowQueries:     false,
		}
	case "mongodb":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     true,
			KillQuery:       true,
			KillConnection:  false,
			Variables:       true,
			Locks:           false,
			Replication:     true,
			SlowQueries:     false,
		}
	case "redis":
		return Capabilities{
			RealtimeMetrics: true,
			ProcessList:     true,
			KillQuery:       false,
			KillConnection:  true,
			Variables:       true,
			Locks:           false,
			Replication:     true,
			SlowQueries:     true,
		}
	default:
		return Capabilities{}
	}
}

// Subscribe starts a periodic metrics polling loop for connectionId.
func (s *Service) Subscribe(ctx context.Context, params SubscribeParams) (SubscribeResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" {
		return SubscribeResult{}, rpc.Error("BAD_PARAMS", "监控订阅需要指定数据库连接 ID")
	}
	intervalMs := params.IntervalMs
	if intervalMs == 0 {
		intervalMs = defaultIntervalMs
	}
	if intervalMs < minIntervalMs || intervalMs > maxIntervalMs {
		return SubscribeResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("监控采集周期 intervalMs 必须在 %d..%d 毫秒之间", minIntervalMs, maxIntervalMs))
	}

	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return SubscribeResult{}, err
	}
	caps := CapabilitiesForEngine(connModel.Engine)
	if !caps.RealtimeMetrics {
		return SubscribeResult{}, rpc.Error("DB_MONITOR_UNSUPPORTED", fmt.Sprintf("当前引擎 %s 暂不支持服务器实时监控", connModel.Engine))
	}

	// Open a dedicated read-only connection up front to verify connectivity immediately.
	pinned, err := s.openPinned(ctx, params.ConnectionID, true)
	if err != nil {
		return SubscribeResult{}, err
	}

	s.mu.Lock()
	if len(s.subs) >= maxSubscriptions {
		s.mu.Unlock()
		_ = pinned.Close()
		return SubscribeResult{}, rpc.Error("DB_SESSION_LIMIT", "同时打开的服务器监控订阅已达上限，请先关闭部分监控面板")
	}
	subCtx, cancel := context.WithCancel(s.lifeCtx)
	sub := &subscription{
		id:           newID("mon-sub"),
		sessionID:    newID("mon-sess"),
		connectionID: connModel.ID,
		engine:       connModel.Engine,
		interval:     time.Duration(intervalMs) * time.Millisecond,
		cancel:       cancel,
		done:         make(chan struct{}),
	}
	s.subs[sub.id] = sub
	s.wg.Add(1)
	s.mu.Unlock()

	go s.runLoop(subCtx, sub, pinned)

	return SubscribeResult{
		SubscriptionID: sub.id,
		SessionID:      sub.sessionID,
		IntervalMs:     intervalMs,
		Capabilities:   caps,
	}, nil
}

func (s *Service) runLoop(ctx context.Context, sub *subscription, conn driver.PinnedConn) {
	defer s.wg.Done()
	defer close(sub.done)
	defer conn.Close()

	collectAndEmit := func() {
		reqCtx, cancel := context.WithTimeout(ctx, min(sub.interval, 10*time.Second))
		defer cancel()
		metrics, err := collectMetrics(reqCtx, conn, sub.id, sub.connectionID, &sub.prev)
		if err != nil || ctx.Err() != nil {
			return
		}
		s.emitter.EmitBounded(rpc.Event{
			Topic:     "db.monitor.metrics",
			SessionID: sub.sessionID,
			Seq:       sub.seq.Add(1),
			Data:      metrics,
		})
		s.evaluateAlerts(reqCtx, sub, metrics)
	}

	// Push an immediate baseline snapshot so UI populates right away.
	collectAndEmit()

	ticker := time.NewTicker(sub.interval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			collectAndEmit()
		}
	}
}

// Unsubscribe stops a monitoring subscription by subscriptionId or sessionId (or all if both empty).
func (s *Service) Unsubscribe(params UnsubscribeParams) bool {
	subID := strings.TrimSpace(params.SubscriptionID)
	sessID := strings.TrimSpace(params.SessionID)

	var targets []*subscription
	s.mu.Lock()
	for id, sub := range s.subs {
		if (subID != "" && sub.id == subID) || (sessID != "" && sub.sessionID == sessID) || (subID == "" && sessID == "") {
			targets = append(targets, sub)
			delete(s.subs, id)
		}
	}
	s.mu.Unlock()

	if len(targets) == 0 {
		return false
	}
	for _, sub := range targets {
		sub.cancel()
		<-sub.done
	}
	return true
}

// Close cancels all active monitor polling goroutines and waits for clean shutdown (zero leaks).
func (s *Service) Close() {
	s.lifeEnd()
	s.mu.Lock()
	all := make([]*subscription, 0, len(s.subs))
	for id, sub := range s.subs {
		all = append(all, sub)
		delete(s.subs, id)
	}
	s.mu.Unlock()
	for _, sub := range all {
		sub.cancel()
	}
	s.wg.Wait()
}

// ProcessList returns active sessions/processes on the target server.
func (s *Service) ProcessList(ctx context.Context, params ProcessListParams) (ProcessListResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" {
		return ProcessListResult{}, rpc.Error("BAD_PARAMS", "缺少数据库连接 ID")
	}
	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return ProcessListResult{}, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if connModel.Engine == "sqlite" {
		return ProcessListResult{Processes: []ProcessInfo{}, CollectedAt: now}, nil
	}
	conn, err := s.openPinned(ctx, params.ConnectionID, true)
	if err != nil {
		return ProcessListResult{}, err
	}
	defer conn.Close()

	procs, err := collectProcesses(ctx, conn, params.IncludeIdle)
	if err != nil {
		return ProcessListResult{}, err
	}
	if procs == nil {
		procs = []ProcessInfo{}
	}
	return ProcessListResult{Processes: procs, CollectedAt: now}, nil
}

var (
	reNumericPID   = regexp.MustCompile(`^[0-9]{1,20}$`)
	reOracleSIDSer = regexp.MustCompile(`^[0-9]{1,10},[0-9]{1,10}$`)
	reRedisAddr    = regexp.MustCompile(`^[a-zA-Z0-9.\[\]:_-]{1,128}$`)
)

// KillProcess terminates a query or backend session with mandatory confirmation and readOnly guards.
func (s *Service) KillProcess(ctx context.Context, params KillProcessParams) (KillProcessResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" || strings.TrimSpace(params.ProcessID) == "" {
		return KillProcessResult{}, rpc.Error("BAD_PARAMS", "终止进程需要指定数据库连接 ID 与进程标识 processId")
	}
	if !params.Confirmed {
		return KillProcessResult{}, rpc.Error("DB_CONFIRMATION_REQUIRED", "终止数据库进程或查询属于高危运维操作，请显式确认（confirmed: true）")
	}
	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return KillProcessResult{}, err
	}
	if connModel.ReadOnly {
		return KillProcessResult{}, rpc.Error("DB_READ_ONLY", "当前数据库连接处于只读模式，已拦截终止进程操作")
	}
	if connModel.Engine == "sqlite" {
		return KillProcessResult{}, rpc.Error("DB_MONITOR_UNSUPPORTED", "SQLite 为单文件嵌入式数据库，不支持终止服务端进程")
	}

	mode := strings.ToLower(strings.TrimSpace(params.Mode))
	if mode == "" {
		mode = "query"
	}
	if mode != "query" && mode != "connection" {
		return KillProcessResult{}, rpc.Error("BAD_PARAMS", "mode 仅支持 query 或 connection")
	}

	conn, err := s.openPinned(ctx, params.ConnectionID, false)
	if err != nil {
		return KillProcessResult{}, err
	}
	defer conn.Close()

	summary, err := execKillProcess(ctx, conn, strings.TrimSpace(params.ProcessID), mode)
	if err != nil {
		return KillProcessResult{}, err
	}
	return KillProcessResult{Killed: true, Summary: summary}, nil
}

// Variables collects engine configuration parameters and enriches configPathHint from host detected apps.
func (s *Service) Variables(ctx context.Context, params VariablesParams) (VariablesResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" {
		return VariablesResult{}, rpc.Error("BAD_PARAMS", "缺少数据库连接 ID")
	}
	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return VariablesResult{}, err
	}
	conn, err := s.openPinned(ctx, params.ConnectionID, true)
	if err != nil {
		return VariablesResult{}, err
	}
	defer conn.Close()

	vars, err := collectVariables(ctx, conn, strings.TrimSpace(params.Filter))
	if err != nil {
		return VariablesResult{}, err
	}
	if vars == nil {
		vars = []ServerVariable{}
	}

	hint := s.lookupConfigPathHint(ctx, connModel)
	return VariablesResult{
		Variables:      vars,
		ConfigPathHint: hint,
	}, nil
}

// Locks returns currently active lock/wait information on the server.
func (s *Service) Locks(ctx context.Context, params LocksParams) (LocksResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" {
		return LocksResult{}, rpc.Error("BAD_PARAMS", "缺少数据库连接 ID")
	}
	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return LocksResult{}, err
	}
	now := time.Now().UTC().Format(time.RFC3339)
	if connModel.Engine == "sqlite" || connModel.Engine == "redis" || connModel.Engine == "mongodb" {
		return LocksResult{Locks: []LockInfo{}, CollectedAt: now}, nil
	}
	conn, err := s.openPinned(ctx, params.ConnectionID, true)
	if err != nil {
		return LocksResult{}, err
	}
	defer conn.Close()

	locks, err := collectLocks(ctx, conn)
	if err != nil {
		return LocksResult{}, err
	}
	if locks == nil {
		locks = []LockInfo{}
	}
	return LocksResult{Locks: locks, CollectedAt: now}, nil
}

func (s *Service) openPinned(ctx context.Context, connID string, readOnly bool) (driver.PinnedConn, error) {
	cfg, err := s.resolve(ctx, connID, "", "", readOnly)
	if err != nil {
		return nil, err
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, err
	}
	return conn, nil
}

// lookupConfigPathHint combines state.Store.ListHostDetectedApps when the connection is
// bound to a RelayDock host (sshHostId or sourceHostId) so UI can jump directly to SFTP editing.
func (s *Service) lookupConfigPathHint(ctx context.Context, conn state.DbConnection) string {
	hostID := strings.TrimSpace(conn.SourceHostID)
	if hostID == "" {
		hostID = strings.TrimSpace(conn.SshHostID)
	}
	if hostID == "" {
		return ""
	}
	apps, err := s.store.ListHostDetectedApps(ctx, hostID)
	if err != nil || len(apps) == 0 {
		return ""
	}
	wantApp := strings.ToLower(strings.TrimSpace(conn.SourceAppID))
	eng := strings.ToLower(strings.TrimSpace(conn.Engine))

	var fallback string
	for _, a := range apps {
		cfgPath := strings.TrimSpace(a.ConfigPath)
		if cfgPath == "" {
			continue
		}
		aid := strings.ToLower(strings.TrimSpace(a.AppID))
		if wantApp != "" && aid == wantApp {
			return cfgPath
		}
		if appMatchesEngine(aid, eng) {
			if conn.Port > 0 && a.Port == conn.Port {
				return cfgPath
			}
			if fallback == "" {
				fallback = cfgPath
			}
		}
	}
	return fallback
}

func appMatchesEngine(appID, engine string) bool {
	switch engine {
	case "mysql":
		return appID == "mysql" || appID == "mariadb"
	case "mariadb":
		return appID == "mariadb" || appID == "mysql"
	case "postgresql":
		return appID == "postgresql" || appID == "postgres"
	case "redis":
		return appID == "redis"
	case "mongodb":
		return appID == "mongodb" || appID == "mongo"
	default:
		return appID == engine
	}
}
