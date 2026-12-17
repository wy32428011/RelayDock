package dbms

import (
	"context"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"remoteinstaller.local/core/internal/dbms/admin"
	"remoteinstaller.local/core/internal/dbms/automation"
	"remoteinstaller.local/core/internal/dbms/bi"
	"remoteinstaller.local/core/internal/dbms/docgen"
	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/es"
	"remoteinstaller.local/core/internal/dbms/jobs"
	"remoteinstaller.local/core/internal/dbms/modeler"
	"remoteinstaller.local/core/internal/dbms/monitor"
	"remoteinstaller.local/core/internal/dbms/netx"
	"remoteinstaller.local/core/internal/dbms/search"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/dbms/workspace"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const completionCacheTTL = 60 * time.Second

type completionCacheKey struct {
	connID string
	db     string
	schema string
}

type completionCacheEntry struct {
	index   driver.CompletionIndex
	expires time.Time
}

// Service is the main database workbench domain mounted in installer-core.
type Service struct {
	store         *state.Store
	rem           *remote.Service
	dataDir       string
	emitter       *session.SafeEmitter
	tunnels       *netx.TunnelManager
	dialerFactory *netx.DialerFactory
	sessions      *session.Manager
	jobs          *jobs.Manager
	syncEngine    *syncengine.Engine
	monitor       *monitor.Service
	admin         *admin.Service
	search        *search.Service
	modeler       *modeler.Service
	bi            *bi.Service
	automation    *automation.Service
	es            *es.Service
	workspace     *workspace.Service
	docgen        *docgen.Service

	lifeCtx context.Context
	lifeEnd context.CancelFunc
	wg      sync.WaitGroup

	probeMu       sync.Mutex
	probes        map[string]testedProbe
	sshChallenges map[sshChallengeKey]pendingSSHChallenge

	compMu    sync.Mutex
	compCache map[completionCacheKey]completionCacheEntry

	consoleMu     sync.Mutex
	consoleTiming map[string]bool

	sftpOpener func(ctx context.Context, host state.Host) (remoteSFTPFS, error)
}

// New initializes the multi-engine DBMS service, SSH tunnel manager, session manager,
// persistent job runner, Phase 3 sync/monitor/admin/search engines, Phase 4
// modeler/bi/automation services, and Phase 5 workspace/es services.
func New(store *state.Store, rem *remote.Service, dataDir string, emit rpc.Emit) (*Service, error) {
	if store == nil {
		return nil, rpc.Error("INTERNAL", "缺少状态存储实例")
	}
	lifeCtx, lifeEnd := context.WithCancel(context.Background())
	emitter := session.NewSafeEmitter(emit)
	var sshDialer netx.SSHDialer
	if rem != nil {
		sshDialer = rem
	}
	tunnels := netx.NewTunnelManager(sshDialer)
	dialerFactory := netx.NewDialerFactory(store, tunnels)
	sessMgr := session.NewManager(emitter)

	s := &Service{
		store:         store,
		rem:           rem,
		dataDir:       dataDir,
		emitter:       emitter,
		tunnels:       tunnels,
		dialerFactory: dialerFactory,
		sessions:      sessMgr,
		lifeCtx:       lifeCtx,
		lifeEnd:       lifeEnd,
		probes:        make(map[string]testedProbe),
		sshChallenges: make(map[sshChallengeKey]pendingSSHChallenge),
		compCache:     make(map[completionCacheKey]completionCacheEntry),
		consoleTiming: make(map[string]bool),
	}
	s.syncEngine = syncengine.New(store, s.resolveSavedConfig, emitter)
	s.monitor = monitor.New(store, s.resolveSavedConfig, emitter)
	s.admin = admin.New(store, s.resolveSavedConfig)
	s.search = search.New(store, s.resolveSavedConfig, emitter)
	s.jobs = jobs.NewManager(store, s.resolveSavedConfig, emitter)
	s.jobs.SetDataDir(dataDir)
	s.jobs.SetPlanRegistry(s.syncEngine.Plans())
	s.jobs.SetConnectionCloser(func(connID string) {
		s.sessions.CloseByConnection(connID)
		s.invalidateCompletion(connID)
	})
	if rem != nil {
		s.jobs.SetSSHDialer(rem)
	}
	s.modeler = modeler.New(store, s.resolveSavedConfig, s.syncEngine.Plans())
	s.bi = bi.New(store, s.resolveSavedConfig)
	s.automation = automation.New(store, s.resolveSavedConfig, s.jobs, emitter, sshDialer)
	s.es = es.New(s.resolveSavedConfig)
	s.workspace = workspace.New(store, dataDir)
	s.docgen = docgen.New(s.resolveSavedConfig)
	return s, nil
}

// Automation returns the Phase 4 automation service (useful for injecting test mocks).
func (s *Service) Automation() *automation.Service {
	return s.automation
}

// Monitor returns the Phase 3/Wave R4 monitor service (useful for testing alert evaluation).
func (s *Service) Monitor() *monitor.Service {
	return s.monitor
}

// Close gracefully terminates cron scheduler & automation runs, running queries,
// monitor subscriptions, diff plans, global searches, persistent jobs,
// pinned sessions (auto-rolling back), MetaPools, and shared SSH tunnels.
func (s *Service) Close() {
	s.lifeEnd()
	if s.automation != nil {
		s.automation.Close()
	}
	if s.monitor != nil {
		s.monitor.Close()
	}
	if s.syncEngine != nil {
		s.syncEngine.Close()
	}
	if s.search != nil {
		s.search.Close()
	}
	s.wg.Wait()
	if s.jobs != nil {
		s.jobs.Close()
	}
	if s.sessions != nil {
		s.sessions.CloseAll()
	}
	if s.tunnels != nil {
		s.tunnels.Close()
	}
	s.probeMu.Lock()
	clear(s.probes)
	clear(s.sshChallenges)
	s.probeMu.Unlock()
	s.consoleMu.Lock()
	clear(s.consoleTiming)
	s.consoleMu.Unlock()
}

// Handle dispatches all 168 db.* RPC methods defined in packages/protocol/index.ts.
func (s *Service) Handle(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	if s.store != nil && s.store.IsAppLocked() {
		return nil, ErrAppLocked()
	}
	switch {
	// --- db.group.* ---
	case method == "db.group.list":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		return s.store.ListDbGroups(ctx)

	case method == "db.group.save":
		var p struct {
			ID        string `json:"id"`
			ParentID  string `json:"parentId"`
			Name      string `json:"name"`
			Color     string `json:"color"`
			SortOrder int    `json:"sortOrder"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.store.SaveDbGroup(ctx, state.DbGroup{
			ID:        p.ID,
			ParentID:  p.ParentID,
			Name:      p.Name,
			Color:     p.Color,
			SortOrder: p.SortOrder,
		})

	case method == "db.group.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if err := s.store.DeleteDbGroup(ctx, p.ID); err != nil {
			return nil, err
		}
		return okResult{OK: true}, nil

	// --- db.connection.* ---
	case method == "db.connection.list":
		var p struct {
			GroupID   string `json:"groupId"`
			Engine    string `json:"engine"`
			SshHostID string `json:"sshHostId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		all, err := s.store.ListDbConnections(ctx)
		if err != nil {
			return nil, err
		}
		out := make([]ConnectionView, 0, len(all))
		for _, c := range all {
			if p.GroupID != "" && c.GroupID != p.GroupID {
				continue
			}
			if p.Engine != "" && !strings.EqualFold(c.Engine, p.Engine) {
				continue
			}
			if p.SshHostID != "" && c.SshHostID != p.SshHostID {
				continue
			}
			out = append(out, s.projectConnection(ctx, c))
		}
		return out, nil

	case method == "db.connection.probe":
		return s.probeConnection(ctx, raw)

	case method == "db.connection.save":
		return s.saveConnection(ctx, raw)

	case method == "db.connection.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if err := s.deleteConnection(ctx, p.ID); err != nil {
			return nil, err
		}
		return okResult{OK: true}, nil

	case method == "db.connection.parseUri":
		var p struct {
			URI        string `json:"uri"`
			EngineHint string `json:"engineHint"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return ParseConnectionURI(p.URI, p.EngineHint)

	case method == "db.connection.fromHostApp":
		var p struct {
			HostID string `json:"hostId"`
			AppID  string `json:"appId"`
			Port   int    `json:"port"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.fromHostApp(ctx, p.HostID, p.AppID, p.Port)

	case method == "db.connection.discoverHost":
		var p struct {
			HostID        string `json:"hostId"`
			IncludeDocker bool   `json:"includeDocker"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.discoverHost(ctx, p.HostID, p.IncludeDocker)

	case method == "db.connection.presets":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		return ConnectionPresetsResult{Presets: BuiltinCloudPresets()}, nil

	// --- db.console.* & db.routine.* ---
	case method == "db.console.exec":
		return s.execConsole(ctx, raw)

	case method == "db.routine.execute":
		return s.executeRoutine(ctx, raw)

	// --- db.session.* ---
	case strings.HasPrefix(method, "db.session."):
		return s.handleSession(ctx, method, raw)

	// --- db.meta.* ---
	case strings.HasPrefix(method, "db.meta."):
		return s.handleMeta(ctx, method, raw)

	// --- db.query.* ---
	case strings.HasPrefix(method, "db.query."):
		return s.handleQuery(ctx, method, raw)

	// --- db.favorites.* ---
	case strings.HasPrefix(method, "db.favorites."):
		return s.handleFavorites(ctx, method, raw)

	// --- db.data.* ---
	case strings.HasPrefix(method, "db.data."):
		return s.handleData(ctx, method, raw)

	// --- db.import.* ---
	case strings.HasPrefix(method, "db.import."):
		return s.handleImport(ctx, method, raw)

	// --- db.profile.* ---
	case strings.HasPrefix(method, "db.profile."):
		return s.handleProfile(ctx, method, raw)

	// --- db.backup.* ---
	case strings.HasPrefix(method, "db.backup."):
		return s.handleBackup(ctx, method, raw)

	// --- db.mongo.* ---
	case strings.HasPrefix(method, "db.mongo."):
		return s.handleMongo(ctx, method, raw)

	// --- db.redis.* ---
	case strings.HasPrefix(method, "db.redis."):
		return s.handleRedis(ctx, method, raw)

	// --- db.sqlite.* ---
	case strings.HasPrefix(method, "db.sqlite."):
		return s.handleSQLite(ctx, method, raw)

	// --- db.job.* ---
	case strings.HasPrefix(method, "db.job."):
		return s.handleJob(ctx, method, raw)

	// --- db.diff.* ---
	case strings.HasPrefix(method, "db.diff."):
		return s.handleDiff(ctx, method, raw)

	// --- db.datagen.* ---
	case strings.HasPrefix(method, "db.datagen."):
		return s.handleDataGen(ctx, method, raw)

	// --- db.monitor.* ---
	case strings.HasPrefix(method, "db.monitor."):
		return s.handleMonitor(ctx, method, raw)

	// --- db.admin.* ---
	case strings.HasPrefix(method, "db.admin."):
		return s.handleAdmin(ctx, method, raw)

	// --- db.search.* ---
	case strings.HasPrefix(method, "db.search."):
		return s.handleSearch(ctx, method, raw)

	// --- db.model.* ---
	case strings.HasPrefix(method, "db.model."):
		return s.handleModel(ctx, method, raw)

	// --- db.bi.* ---
	case strings.HasPrefix(method, "db.bi."):
		return s.handleBI(ctx, method, raw)

	// --- db.automation.* ---
	case strings.HasPrefix(method, "db.automation."):
		return s.handleAutomation(ctx, method, raw)

	// --- db.workspace.* ---
	case strings.HasPrefix(method, "db.workspace."):
		return s.handleWorkspace(ctx, method, raw)

	// --- db.es.* ---
	case strings.HasPrefix(method, "db.es."):
		return s.handleES(ctx, method, raw)

	// --- db.driver.catalog ---
	case method == "db.driver.catalog":
		return s.handleDriverCatalog(raw)

	// --- db.doc.generate ---
	case method == "db.doc.generate":
		var p docgen.GenerateParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.docgen.Generate(ctx, p)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库操作")
	}
}

func (s *Service) handleSession(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.session.open":
		var p struct {
			ConnectionID string `json:"connectionId"`
			DatabaseName string `json:"databaseName"`
			SchemaName   string `json:"schemaName"`
			ReadOnly     bool   `json:"readOnly"`
			Purpose      string `json:"purpose"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		cfg, err := s.resolveSavedConfig(ctx, p.ConnectionID, p.DatabaseName, p.SchemaName, p.ReadOnly)
		if err != nil {
			return nil, err
		}
		sess, err := s.sessions.Open(ctx, cfg, p.Purpose)
		if err != nil {
			if cfg.Dialer != nil && cfg.Dialer.Close != nil {
				cfg.Dialer.Close()
			}
			return nil, err
		}
		_ = s.store.TouchDbConnectionLastConnected(ctx, p.ConnectionID)
		return sess.Summary(), nil

	case "db.session.close":
		var p struct {
			SessionID     string `json:"sessionId"`
			ForceRollback bool   `json:"forceRollback"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		s.setConsoleTiming(p.SessionID, false)
		rolledBack, err := s.sessions.CloseSession(p.SessionID, p.ForceRollback, "")
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "rolledBack": rolledBack}, nil

	case "db.session.list":
		var p struct {
			ConnectionID      string `json:"connectionId"`
			InTransactionOnly bool   `json:"inTransactionOnly"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.sessions.List(p.ConnectionID, p.InTransactionOnly), nil

	case "db.session.useDatabase":
		var p struct {
			SessionID    string `json:"sessionId"`
			DatabaseName string `json:"databaseName"`
			SchemaName   string `json:"schemaName"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		if err := sess.Conn.UseDatabase(ctx, p.DatabaseName, p.SchemaName); err != nil {
			return nil, err
		}
		s.sessions.EmitState(sess, "")
		return sess.Summary(), nil

	case "db.session.txBegin":
		var p struct {
			SessionID      string `json:"sessionId"`
			ReadOnly       bool   `json:"readOnly"`
			IsolationLevel string `json:"isolationLevel"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		if err := sess.Conn.TxBegin(ctx, p.ReadOnly, p.IsolationLevel); err != nil {
			return nil, err
		}
		s.sessions.EmitState(sess, "")
		return sess.Summary(), nil

	case "db.session.txCommit":
		var p struct {
			SessionID string `json:"sessionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		if err := sess.Conn.TxCommit(ctx); err != nil {
			return nil, err
		}
		s.sessions.EmitState(sess, "")
		return sess.Summary(), nil

	case "db.session.txRollback":
		var p struct {
			SessionID string `json:"sessionId"`
			Savepoint string `json:"savepoint"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		if err := sess.Conn.TxRollback(ctx, p.Savepoint); err != nil {
			return nil, err
		}
		s.sessions.EmitState(sess, "")
		return sess.Summary(), nil

	case "db.session.txSavepoint":
		var p struct {
			SessionID string `json:"sessionId"`
			Action    string `json:"action"`
			Name      string `json:"name"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		if err := sess.Conn.TxSavepoint(ctx, p.Action, p.Name); err != nil {
			return nil, err
		}
		s.sessions.EmitState(sess, "")
		return sess.Summary(), nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库会话操作")
	}
}

func (s *Service) acquireSessionOp(ctx context.Context, sess *session.PinnedSession, closeCursors bool) (func(), error) {
	if sess.IsBusy() {
		return nil, rpc.Retry("DB_SESSION_BUSY", "当前数据库会话正在执行查询，请等待完成或先取消当前查询")
	}
	if err := sess.LockOp(ctx); err != nil {
		return nil, err
	}
	if sess.IsBusy() {
		sess.UnlockOp()
		return nil, rpc.Retry("DB_SESSION_BUSY", "当前数据库会话正在执行查询，请等待完成或先取消当前查询")
	}
	if closeCursors {
		s.sessions.Cursors.CloseSession(sess.ID)
	}
	return sess.UnlockOp, nil
}

func (s *Service) handleQuery(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.query.execute":
		return s.executeQuery(ctx, raw)

	case "db.query.fetchMore":
		var p struct {
			CursorID string `json:"cursorId"`
			MaxRows  int    `json:"maxRows"`
			MaxBytes int    `json:"maxBytes"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.sessions.Cursors.FetchMore(p.CursorID, p.MaxRows, p.MaxBytes)

	case "db.query.closeCursor":
		var p struct {
			CursorID string `json:"cursorId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		s.sessions.Cursors.Close(p.CursorID)
		return okResult{OK: true}, nil

	case "db.query.readCell":
		var p struct {
			CellID      string `json:"cellId"`
			Offset      int    `json:"offset"`
			Length      int    `json:"length"`
			Encoding    string `json:"encoding"`
			ExportToken string `json:"exportToken"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if p.ExportToken != "" {
			return s.sessions.Cells.ExportToFile(p.CellID, p.ExportToken)
		}
		return s.sessions.Cells.ReadSlice(p.CellID, p.Offset, p.Length, p.Encoding)

	case "db.query.cancel":
		var p struct {
			ExecutionID string `json:"executionId"`
			SessionID   string `json:"sessionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		cancelled := s.sessions.CancelExecution(ctx, p.ExecutionID, p.SessionID)
		return map[string]bool{"ok": true, "cancelled": cancelled}, nil

	case "db.query.format":
		var p struct {
			Engine            string `json:"engine"`
			SQL               string `json:"sql"`
			IndentSpaces      int    `json:"indentSpaces"`
			UppercaseKeywords *bool  `json:"uppercaseKeywords"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		upper := true
		if p.UppercaseKeywords != nil {
			upper = *p.UppercaseKeywords
		}
		return map[string]string{"sql": sqlutil.Format(p.Engine, p.SQL, p.IndentSpaces, upper)}, nil

	case "db.query.explain":
		var p struct {
			SessionID string `json:"sessionId"`
			SQL       string `json:"sql"`
			Analyze   bool   `json:"analyze"`
			Format    string `json:"format"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		stmts := sqlutil.Split(sess.Engine, p.SQL)
		if len(stmts) == 0 {
			return nil, rpc.Error("BAD_PARAMS", "请提供需要分析执行计划的 SQL 语句")
		}
		if p.Analyze && sess.Conn.ReadOnly() && sqlutil.IsWriteStatement(sess.Engine, stmts[0].Text) {
			return nil, rpc.Error("DB_READ_ONLY", "只读模式下禁止对写入语句运行 EXPLAIN ANALYZE")
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		return sess.Conn.Explain(ctx, stmts[0].Text, p.Analyze, p.Format)

	case "db.query.profile":
		return s.profileQuery(ctx, raw)

	case "db.query.lint":
		var p struct {
			Engine       string `json:"engine"`
			SQL          string `json:"sql"`
			Database     string `json:"database"`
			ConnectionID string `json:"connectionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		engine := strings.TrimSpace(p.Engine)
		if engine == "" && p.ConnectionID != "" {
			if c, err := s.store.GetDbConnection(ctx, p.ConnectionID); err == nil {
				engine = c.Engine
			}
		}
		return map[string]any{
			"diagnostics": sqlutil.Lint(engine, p.SQL),
		}, nil

	case "db.query.history.list":
		var p struct {
			ConnectionID string `json:"connectionId"`
			Engine       string `json:"engine"`
			Search       string `json:"search"`
			Status       string `json:"status"`
			Limit        int    `json:"limit"`
			Offset       int    `json:"offset"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		items, err := s.store.ListDbQueryHistory(ctx, state.DbQueryHistoryFilter{
			ConnectionID: p.ConnectionID,
			Status:       p.Status,
			Search:       p.Search,
			Limit:        p.Limit,
			Offset:       p.Offset,
		})
		if err != nil {
			return nil, err
		}
		if p.Engine != "" {
			filtered := make([]state.DbQueryHistoryItem, 0, len(items))
			for _, it := range items {
				if strings.EqualFold(it.Engine, p.Engine) {
					filtered = append(filtered, it)
				}
			}
			return filtered, nil
		}
		return items, nil

	case "db.query.history.delete":
		var p struct {
			ID           string `json:"id"`
			ConnectionID string `json:"connectionId"`
			ClearAll     bool   `json:"clearAll"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if p.ID != "" {
			if err := s.store.DeleteDbQueryHistory(ctx, p.ID); err != nil {
				return nil, err
			}
			return map[string]any{"ok": true, "deleted": 1}, nil
		}
		if p.ConnectionID != "" {
			before, _ := s.store.ListDbQueryHistory(ctx, state.DbQueryHistoryFilter{ConnectionID: p.ConnectionID, Limit: state.MaxDbQueryHistory})
			if err := s.store.ClearDbQueryHistory(ctx, p.ConnectionID); err != nil {
				return nil, err
			}
			return map[string]any{"ok": true, "deleted": len(before)}, nil
		}
		if p.ClearAll {
			before, _ := s.store.ListDbQueryHistory(ctx, state.DbQueryHistoryFilter{Limit: state.MaxDbQueryHistory})
			if err := s.store.ClearDbQueryHistory(ctx, ""); err != nil {
				return nil, err
			}
			return map[string]any{"ok": true, "deleted": len(before)}, nil
		}
		return nil, rpc.Error("BAD_PARAMS", "请指定要删除的查询历史 ID、连接 ID 或 clearAll")

	case "db.query.saved.list":
		var p struct {
			ConnectionID  string `json:"connectionId"`
			Engine        string `json:"engine"`
			Folder        string `json:"folder"`
			FavoritesOnly bool   `json:"favoritesOnly"`
			Search        string `json:"search"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		items, err := s.store.ListDbSavedQueries(ctx, p.ConnectionID)
		if err != nil {
			return nil, err
		}
		search := strings.ToLower(strings.TrimSpace(p.Search))
		out := make([]state.DbSavedQuery, 0, len(items))
		for _, it := range items {
			if p.Engine != "" && !strings.EqualFold(it.Engine, p.Engine) {
				continue
			}
			if p.Folder != "" && it.Folder != p.Folder {
				continue
			}
			if p.FavoritesOnly && !it.IsFavorite {
				continue
			}
			if search != "" && !strings.Contains(strings.ToLower(it.Title), search) && !strings.Contains(strings.ToLower(it.SQLText), search) {
				continue
			}
			out = append(out, it)
		}
		return out, nil

	case "db.query.saved.save":
		var p struct {
			ID           string          `json:"id"`
			ConnectionID string          `json:"connectionId"`
			DatabaseName string          `json:"databaseName"`
			Folder       string          `json:"folder"`
			Title        string          `json:"title"`
			Engine       string          `json:"engine"`
			SQLText      string          `json:"sqlText"`
			ParamsSchema json.RawMessage `json:"paramsSchema"`
			IsFavorite   bool            `json:"isFavorite"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.store.SaveDbSavedQuery(ctx, state.DbSavedQuery{
			ID:               p.ID,
			ConnectionID:     p.ConnectionID,
			DatabaseName:     p.DatabaseName,
			Folder:           p.Folder,
			Title:            p.Title,
			Engine:           p.Engine,
			SQLText:          p.SQLText,
			ParamsSchemaJSON: p.ParamsSchema,
			IsFavorite:       p.IsFavorite,
		})

	case "db.query.saved.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if err := s.store.DeleteDbSavedQuery(ctx, p.ID); err != nil {
			return nil, err
		}
		return okResult{OK: true}, nil

	case "db.query.snippet.list":
		var p struct {
			Engine   string `json:"engine"`
			Category string `json:"category"`
			Search   string `json:"search"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		items, err := s.store.ListDbQuerySnippets(ctx, p.Engine)
		if err != nil {
			return nil, err
		}
		search := strings.ToLower(strings.TrimSpace(p.Search))
		out := make([]state.DbQuerySnippet, 0, len(items))
		for _, it := range items {
			if p.Category != "" && it.Category != p.Category {
				continue
			}
			if search != "" && !strings.Contains(strings.ToLower(it.Title), search) && !strings.Contains(strings.ToLower(it.Description), search) && !strings.Contains(strings.ToLower(it.Body), search) {
				continue
			}
			out = append(out, it)
		}
		return out, nil

	case "db.query.snippet.save":
		var p struct {
			ID          string `json:"id"`
			Category    string `json:"category"`
			Title       string `json:"title"`
			Engine      string `json:"engine"`
			Description string `json:"description"`
			Body        string `json:"body"`
			SortOrder   int    `json:"sortOrder"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.store.SaveDbQuerySnippet(ctx, state.DbQuerySnippet{
			ID:          p.ID,
			Category:    p.Category,
			Title:       p.Title,
			Engine:      p.Engine,
			Description: p.Description,
			Body:        p.Body,
			SortOrder:   p.SortOrder,
		})

	case "db.query.snippet.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if err := s.store.DeleteDbQuerySnippet(ctx, p.ID); err != nil {
			return nil, err
		}
		return okResult{OK: true}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库查询操作")
	}
}

func (s *Service) handleFavorites(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.favorites.list":
		var p struct {
			ConnectionID string `json:"connectionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.store.ListDbFavorites(ctx, p.ConnectionID)

	case "db.favorites.save":
		var p struct {
			ID           string `json:"id"`
			ConnectionID string `json:"connectionId"`
			ObjectType   string `json:"objectType"`
			DatabaseName string `json:"databaseName"`
			SchemaName   string `json:"schemaName"`
			ObjectName   string `json:"objectName"`
			Alias        string `json:"alias"`
			SortOrder    int    `json:"sortOrder"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.store.SaveDbFavorite(ctx, state.DbFavorite{
			ID:           p.ID,
			ConnectionID: p.ConnectionID,
			ObjectType:   p.ObjectType,
			DatabaseName: p.DatabaseName,
			SchemaName:   p.SchemaName,
			ObjectName:   p.ObjectName,
			Alias:        p.Alias,
			SortOrder:    p.SortOrder,
		})

	case "db.favorites.delete":
		var p idParams
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if err := s.store.DeleteDbFavorite(ctx, p.ID); err != nil {
			return nil, err
		}
		return okResult{OK: true}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库收藏操作")
	}
}

func (s *Service) getCompletionCache(key completionCacheKey) (driver.CompletionIndex, bool) {
	s.compMu.Lock()
	defer s.compMu.Unlock()
	e, ok := s.compCache[key]
	if !ok || time.Now().After(e.expires) {
		delete(s.compCache, key)
		return driver.CompletionIndex{}, false
	}
	return e.index, true
}

func (s *Service) putCompletionCache(key completionCacheKey, idx driver.CompletionIndex) {
	s.compMu.Lock()
	s.compCache[key] = completionCacheEntry{
		index:   idx,
		expires: time.Now().Add(completionCacheTTL),
	}
	s.compMu.Unlock()
}

func (s *Service) invalidateCompletion(connID string) {
	s.compMu.Lock()
	for k := range s.compCache {
		if k.connID == connID {
			delete(s.compCache, k)
		}
	}
	s.compMu.Unlock()
}
