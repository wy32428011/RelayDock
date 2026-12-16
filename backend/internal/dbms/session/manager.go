package session

import (
	"context"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	MaxSessionsPerConnection = 16
	MaxSessionsGlobal        = 64
	MaxPoolsPerConnection    = 8
	DefaultIdleTimeout       = 30 * time.Minute
)

type poolKey struct {
	connectionID string
	database     string
}

type poolEntry struct {
	pool      driver.Pool
	updatedAt string
	lastUsed  time.Time
}

// PoolManager maintains cached MetaPools (MaxOpen=4) keyed by (connectionId, database).
type PoolManager struct {
	mu    sync.Mutex
	pools map[poolKey]*poolEntry
}

// NewPoolManager creates a PoolManager.
func NewPoolManager() *PoolManager {
	return &PoolManager{
		pools: make(map[poolKey]*poolEntry),
	}
}

// PeekForDB returns a cached MetaPool for (connectionID, database, connUpdatedAt) if already open.
func (m *PoolManager) PeekForDB(connectionID, database, connUpdatedAt string) (driver.Pool, bool) {
	key := poolKey{connectionID: connectionID, database: strings.TrimSpace(database)}
	m.mu.Lock()
	defer m.mu.Unlock()
	e, ok := m.pools[key]
	if !ok || e.updatedAt != connUpdatedAt {
		return nil, false
	}
	e.lastUsed = time.Now()
	return e.pool, true
}

// Peek returns a cached MetaPool for (connectionID, "", connUpdatedAt) if already open.
func (m *PoolManager) Peek(connectionID, connUpdatedAt string) (driver.Pool, bool) {
	return m.PeekForDB(connectionID, "", connUpdatedAt)
}

// Get returns a cached MetaPool or opens a new one for the resolved config keyed by (connectionID, database).
// On error, caller retains responsibility for closing cfg.Dialer; on cache hit, cfg.Dialer is closed.
func (m *PoolManager) Get(ctx context.Context, cfg driver.ResolvedConfig, connUpdatedAt string) (driver.Pool, error) {
	key := poolKey{
		connectionID: cfg.ConnectionID,
		database:     strings.TrimSpace(cfg.DatabaseName),
	}
	var stalePools []driver.Pool

	m.mu.Lock()
	if e, ok := m.pools[key]; ok && e.updatedAt == connUpdatedAt {
		e.lastUsed = time.Now()
		pool := e.pool
		m.mu.Unlock()
		if cfg.Dialer != nil && cfg.Dialer.Close != nil {
			cfg.Dialer.Close()
		}
		return pool, nil
	}
	// Evict any stale pools for this connectionID whose connUpdatedAt has changed.
	for k, e := range m.pools {
		if k.connectionID == cfg.ConnectionID && e.updatedAt != connUpdatedAt {
			stalePools = append(stalePools, e.pool)
			delete(m.pools, k)
		}
	}
	m.mu.Unlock()
	for _, p := range stalePools {
		_ = p.Close()
	}

	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		return nil, err
	}
	pool, err := drv.OpenPool(ctx, cfg)
	if err != nil {
		return nil, err
	}

	var evictedPools []driver.Pool
	m.mu.Lock()
	if existing, ok := m.pools[key]; ok && existing.updatedAt == connUpdatedAt {
		existing.lastUsed = time.Now()
		p := existing.pool
		m.mu.Unlock()
		_ = pool.Close()
		return p, nil
	}
	if old, ok := m.pools[key]; ok {
		evictedPools = append(evictedPools, old.pool)
	}
	m.pools[key] = &poolEntry{
		pool:      pool,
		updatedAt: connUpdatedAt,
		lastUsed:  time.Now(),
	}
	// Enforce per-connection pool cap by evicting the oldest lastUsed entry for this connectionID.
	for {
		connCount := 0
		var oldestKey poolKey
		var oldestTime time.Time
		hasOldest := false
		for k, e := range m.pools {
			if k.connectionID != cfg.ConnectionID {
				continue
			}
			connCount++
			if k == key {
				continue
			}
			if !hasOldest || e.lastUsed.Before(oldestTime) {
				oldestKey = k
				oldestTime = e.lastUsed
				hasOldest = true
			}
		}
		if connCount <= MaxPoolsPerConnection || !hasOldest {
			break
		}
		evictedPools = append(evictedPools, m.pools[oldestKey].pool)
		delete(m.pools, oldestKey)
	}
	m.mu.Unlock()

	for _, p := range evictedPools {
		_ = p.Close()
	}
	return pool, nil
}

// Evict closes and removes all cached MetaPools for connectionID across all databases.
func (m *PoolManager) Evict(connectionID string) {
	m.mu.Lock()
	var toClose []driver.Pool
	for k, e := range m.pools {
		if k.connectionID == connectionID {
			toClose = append(toClose, e.pool)
			delete(m.pools, k)
		}
	}
	m.mu.Unlock()
	for _, p := range toClose {
		_ = p.Close()
	}
}

// CloseAll closes every cached MetaPool.
func (m *PoolManager) CloseAll() {
	m.mu.Lock()
	all := make([]driver.Pool, 0, len(m.pools))
	for id, e := range m.pools {
		all = append(all, e.pool)
		delete(m.pools, id)
	}
	m.mu.Unlock()
	for _, p := range all {
		_ = p.Close()
	}
}

// PinnedSession binds a single dbSessionId to one dedicated driver.PinnedConn.
type PinnedSession struct {
	ID             string
	ConnectionID   string
	ConnectionName string
	Engine         string
	EnvTag         string
	SafeMode       bool
	Purpose        string
	Conn           driver.PinnedConn
	CreatedAt      time.Time

	seq atomic.Int64

	opOnce sync.Once
	opSem  chan struct{}

	mu           sync.Mutex
	state        string
	lastActivity time.Time
	activeExecID string
	activeCancel context.CancelFunc
	closed       bool
}

func (s *PinnedSession) ensureOpSem() chan struct{} {
	s.opOnce.Do(func() {
		s.opSem = make(chan struct{}, 1)
	})
	return s.opSem
}

// LockOp acquires exclusive wire access on this session's PinnedConn, honoring ctx cancellation.
func (s *PinnedSession) LockOp(ctx context.Context) error {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	sem := s.ensureOpSem()
	select {
	case sem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// UnlockOp releases exclusive wire access previously acquired via LockOp.
func (s *PinnedSession) UnlockOp() {
	sem := s.ensureOpSem()
	select {
	case <-sem:
	default:
	}
}

// IsBusy reports whether an active query or routine execution holds this session.
func (s *PinnedSession) IsBusy() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.activeExecID != ""
}

// NextSeq returns the next strictly monotonic sequence number (>= 1) for this session's events.
func (s *PinnedSession) NextSeq() int64 {
	return s.seq.Add(1)
}

// Touch updates lastActivity.
func (s *PinnedSession) Touch() {
	s.mu.Lock()
	s.lastActivity = time.Now().UTC()
	s.mu.Unlock()
}

// BeginExecution marks the session busy for an exclusive query execution.
func (s *PinnedSession) BeginExecution(execID string, cancel context.CancelFunc) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return rpc.Error("DB_SESSION_NOT_FOUND", "数据库会话已关闭")
	}
	if s.activeExecID != "" {
		return rpc.Retry("DB_SESSION_BUSY", "当前数据库会话正在执行查询，请等待完成或先取消当前查询")
	}
	s.activeExecID = execID
	s.activeCancel = cancel
	s.state = "busy"
	s.lastActivity = time.Now().UTC()
	return nil
}

// EndExecution clears the busy state after a query finishes.
func (s *PinnedSession) EndExecution(execID string) {
	s.mu.Lock()
	if s.activeExecID == execID {
		s.activeExecID = ""
		s.activeCancel = nil
		if !s.closed {
			s.state = "connected"
		}
		s.lastActivity = time.Now().UTC()
	}
	s.mu.Unlock()
}

// CancelExecution cancels an in-flight execution if it matches execID (or any if execID == "").
func (s *PinnedSession) CancelExecution(ctx context.Context, execID string) bool {
	s.mu.Lock()
	if s.activeExecID == "" || (execID != "" && s.activeExecID != execID) {
		s.mu.Unlock()
		return false
	}
	cancel := s.activeCancel
	s.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	// Dual-layer backend cancellation (MySQL KILL QUERY / PostgreSQL CancelRequest)
	_ = s.Conn.CancelActive(ctx)
	return true
}

// Summary projects PinnedSession to DbSessionSummary.
func (s *PinnedSession) Summary() SessionSummary {
	s.mu.Lock()
	state := s.state
	active := s.activeExecID
	lastAct := s.lastActivity
	s.mu.Unlock()
	return SessionSummary{
		SessionID:         s.ID,
		ConnectionID:      s.ConnectionID,
		ConnectionName:    s.ConnectionName,
		Engine:            s.Engine,
		DatabaseName:      s.Conn.DatabaseName(),
		SchemaName:        s.Conn.SchemaName(),
		State:             state,
		ReadOnly:          s.Conn.ReadOnly(),
		InTransaction:     s.Conn.InTransaction(),
		Savepoints:        s.Conn.Savepoints(),
		ActiveExecutionID: active,
		ServerVersion:     s.Conn.ServerVersion(),
		Capabilities:      s.Conn.Capabilities(),
		CreatedAt:         s.CreatedAt.UTC().Format(time.RFC3339),
		LastActivityAt:    lastAct.UTC().Format(time.RFC3339),
	}
}

// StateEvent builds DbSessionStateEventData.
func (s *PinnedSession) StateEvent(reason string) SessionStateEventData {
	s.mu.Lock()
	state := s.state
	active := s.activeExecID
	s.mu.Unlock()
	return SessionStateEventData{
		SessionID:         s.ID,
		ConnectionID:      s.ConnectionID,
		State:             state,
		DatabaseName:      s.Conn.DatabaseName(),
		SchemaName:        s.Conn.SchemaName(),
		ReadOnly:          s.Conn.ReadOnly(),
		InTransaction:     s.Conn.InTransaction(),
		Savepoints:        s.Conn.Savepoints(),
		ActiveExecutionID: active,
		Reason:            reason,
	}
}

// Manager manages all active PinnedSessions, MetaPools, cursors, cells, and idle reaping.
type Manager struct {
	Pools   *PoolManager
	Cells   *CellStore
	Cursors *CursorRegistry
	Emitter *SafeEmitter

	maxPerConn  int
	maxGlobal   int
	idleTimeout time.Duration

	mu       sync.Mutex
	sessions map[string]*PinnedSession
	closed   bool
	stopCh   chan struct{}
	wg       sync.WaitGroup
}

// NewManager constructs a Manager with standard limits (16/conn, 64 global) and starts idle reaping.
func NewManager(emitter *SafeEmitter) *Manager {
	if emitter == nil {
		emitter = NewSafeEmitter(nil)
	}
	cells := NewCellStore()
	m := &Manager{
		Pools:       NewPoolManager(),
		Cells:       cells,
		Cursors:     NewCursorRegistry(cells),
		Emitter:     emitter,
		maxPerConn:  MaxSessionsPerConnection,
		maxGlobal:   MaxSessionsGlobal,
		idleTimeout: DefaultIdleTimeout,
		sessions:    make(map[string]*PinnedSession),
		stopCh:      make(chan struct{}),
	}
	m.wg.Add(1)
	go m.reapLoop()
	return m
}

// SetLimits overrides session limits (intended for tests).
func (m *Manager) SetLimits(perConn, global int, idleTimeout time.Duration) {
	m.mu.Lock()
	if perConn > 0 {
		m.maxPerConn = perConn
	}
	if global > 0 {
		m.maxGlobal = global
	}
	if idleTimeout > 0 {
		m.idleTimeout = idleTimeout
	}
	m.mu.Unlock()
}

func (m *Manager) reapLoop() {
	defer m.wg.Done()
	ticker := time.NewTicker(1 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-m.stopCh:
			return
		case now := <-ticker.C:
			m.reapIdle(now)
		}
	}
}

func (m *Manager) reapIdle(now time.Time) {
	var expired []string
	m.mu.Lock()
	timeout := m.idleTimeout
	for id, s := range m.sessions {
		s.mu.Lock()
		idle := s.activeExecID == "" && now.Sub(s.lastActivity) > timeout
		s.mu.Unlock()
		if idle {
			expired = append(expired, id)
		}
	}
	m.mu.Unlock()
	for _, id := range expired {
		_, _ = m.CloseSession(id, true, "会话空闲超时，已自动回滚未提交事务并回收")
	}
}

// Open creates and registers a new PinnedSession subject to per-connection and global limits.
func (m *Manager) Open(ctx context.Context, cfg driver.ResolvedConfig, purpose string) (*PinnedSession, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, rpc.Error("DB_SESSION_NOT_FOUND", "数据库服务正在关闭")
	}
	if len(m.sessions) >= m.maxGlobal {
		m.mu.Unlock()
		return nil, rpc.Retry("DB_SESSION_LIMIT", "已达到全局同时打开的数据库会话上限（64），请关闭部分会话后重试")
	}
	connCount := 0
	for _, s := range m.sessions {
		if s.ConnectionID == cfg.ConnectionID {
			connCount++
		}
	}
	if connCount >= m.maxPerConn {
		m.mu.Unlock()
		return nil, rpc.Retry("DB_SESSION_LIMIT", "该连接已达到同时打开的会话上限（16），请关闭部分标签页后重试")
	}
	m.mu.Unlock()

	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		return nil, err
	}
	pinned, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		return nil, err
	}

	now := time.Now().UTC()
	sess := &PinnedSession{
		ID:             "dbsess-" + rpc.ID()[:16],
		ConnectionID:   cfg.ConnectionID,
		ConnectionName: cfg.ConnectionName,
		Engine:         strings.ToLower(cfg.Engine),
		EnvTag:         cfg.EnvTag,
		SafeMode:       cfg.SafeMode,
		Purpose:        purpose,
		Conn:           pinned,
		CreatedAt:      now,
		state:          "connected",
		lastActivity:   now,
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		_ = pinned.Close()
		return nil, rpc.Error("DB_SESSION_NOT_FOUND", "数据库服务正在关闭")
	}
	if len(m.sessions) >= m.maxGlobal {
		m.mu.Unlock()
		_ = pinned.Close()
		return nil, rpc.Retry("DB_SESSION_LIMIT", "已达到全局数据库会话上限，请关闭部分会话后重试")
	}
	m.sessions[sess.ID] = sess
	m.mu.Unlock()

	m.EmitState(sess, "")
	return sess, nil
}

// Get retrieves an open session by sessionId.
func (m *Manager) Get(sessionID string) (*PinnedSession, error) {
	m.mu.Lock()
	s, ok := m.sessions[sessionID]
	m.mu.Unlock()
	if !ok {
		return nil, rpc.Error("DB_SESSION_NOT_FOUND", "数据库会话不存在或已关闭，请重新连接")
	}
	s.Touch()
	return s, nil
}

// List returns summaries of active sessions, optionally filtered by connectionId and/or inTransactionOnly.
func (m *Manager) List(connectionID string, inTxOnly bool) []SessionSummary {
	m.mu.Lock()
	list := make([]*PinnedSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		if connectionID != "" && s.ConnectionID != connectionID {
			continue
		}
		list = append(list, s)
	}
	m.mu.Unlock()

	out := make([]SessionSummary, 0, len(list))
	for _, s := range list {
		sum := s.Summary()
		if inTxOnly && !sum.InTransaction {
			continue
		}
		out = append(out, sum)
	}
	slices.SortFunc(out, func(a, b SessionSummary) int {
		return strings.Compare(a.CreatedAt, b.CreatedAt)
	})
	return out
}

// EmitState emits a db.session.state control event with monotonic seq >= 1.
func (m *Manager) EmitState(sess *PinnedSession, reason string) {
	m.Emitter.EmitControl(rpc.Event{
		Topic:     "db.session.state",
		SessionID: sess.ID,
		Seq:       sess.NextSeq(),
		Data:      sess.StateEvent(reason),
	})
}

// CloseSession closes a session, cancelling active queries, auto-rolling back uncommitted transactions,
// releasing cursors/cells, and emitting a terminal db.session.state event.
func (m *Manager) CloseSession(sessionID string, forceRollback bool, reason string) (bool, error) {
	m.mu.Lock()
	sess, ok := m.sessions[sessionID]
	if ok {
		delete(m.sessions, sessionID)
	}
	m.mu.Unlock()
	if !ok {
		return false, nil
	}

	sess.mu.Lock()
	sess.closed = true
	sess.state = "closed"
	cancel := sess.activeCancel
	sess.mu.Unlock()

	if cancel != nil {
		cancel()
	}
	m.Cursors.CloseSession(sessionID)
	m.Cells.DropSession(sessionID)

	rolledBack := sess.Conn.InTransaction()
	if rolledBack || forceRollback {
		// PinnedConn.Close() guarantees ROLLBACK if inTransaction is true.
		_ = sess.Conn.Close()
	} else {
		_ = sess.Conn.Close()
	}

	if reason == "" {
		if rolledBack {
			reason = "会话已关闭并自动回滚未提交事务"
		} else {
			reason = "会话已关闭"
		}
	}
	m.EmitState(sess, reason)
	return rolledBack, nil
}

// CloseByConnection closes all sessions and evicts MetaPool for a deleted/updated connection.
func (m *Manager) CloseByConnection(connectionID string) {
	m.mu.Lock()
	var ids []string
	for id, s := range m.sessions {
		if s.ConnectionID == connectionID {
			ids = append(ids, id)
		}
	}
	m.mu.Unlock()
	for _, id := range ids {
		_, _ = m.CloseSession(id, true, "连接已删除或重置，会话已自动关闭")
	}
	m.Pools.Evict(connectionID)
}

// CancelExecution cancels a running query by executionId (and optional sessionId).
func (m *Manager) CancelExecution(ctx context.Context, executionID, sessionID string) bool {
	if sessionID != "" {
		if sess, err := m.Get(sessionID); err == nil {
			return sess.CancelExecution(ctx, executionID)
		}
		return false
	}
	m.mu.Lock()
	list := make([]*PinnedSession, 0, len(m.sessions))
	for _, s := range m.sessions {
		list = append(list, s)
	}
	m.mu.Unlock()
	for _, s := range list {
		if s.CancelExecution(ctx, executionID) {
			return true
		}
	}
	return false
}

// RevokeAllSessions closes every currently open database session, cursor, cached cell, and MetaPool
// while keeping the Manager operational so new sessions can be opened after unlock.
func (m *Manager) RevokeAllSessions(reason string) int {
	if reason == "" {
		reason = "应用已锁定，活动数据库会话已自动关闭"
	}
	m.mu.Lock()
	ids := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		ids = append(ids, id)
	}
	m.mu.Unlock()

	for _, id := range ids {
		_, _ = m.CloseSession(id, true, reason)
	}
	m.Cursors.CloseAll()
	m.Cells.Clear()
	m.Pools.CloseAll()
	return len(ids)
}

// CloseAll shuts down all active sessions, cursors, cells, and MetaPools.
func (m *Manager) CloseAll() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	ids := make([]string, 0, len(m.sessions))
	for id := range m.sessions {
		ids = append(ids, id)
	}
	m.mu.Unlock()

	close(m.stopCh)
	for _, id := range ids {
		_, _ = m.CloseSession(id, true, "本地核心已关闭")
	}
	m.Cursors.CloseAll()
	m.Cells.Clear()
	m.Pools.CloseAll()
	m.wg.Wait()
}
