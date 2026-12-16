package dbms

import (
	"context"
	"database/sql"
	"fmt"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// --- Strict Single-Flight Mock Driver for Concurrent Table Open Tests ---

type sfStream struct {
	cols    []driver.QueryColumn
	rows    [][]any
	idx     int
	onClose func()
	once    sync.Once
}

func (s *sfStream) Columns() []driver.QueryColumn { return s.cols }
func (s *sfStream) Next() bool {
	if s.idx >= len(s.rows) {
		return false
	}
	s.idx++
	return true
}
func (s *sfStream) ScanRow(driver.CellRegistrar) ([]any, error) { return s.rows[s.idx-1], nil }
func (s *sfStream) Err() error                                  { return nil }
func (s *sfStream) Close() error {
	s.once.Do(func() {
		if s.onClose != nil {
			s.onClose()
		}
	})
	return nil
}

type sfDriver struct {
	origDialect      driver.Dialect
	poolInspectCalls atomic.Int32
	poolDDLCalls     atomic.Int32
	pinnedDDLCalls   atomic.Int32
	mu               sync.Mutex
	poolDBsOpened    []string
	lastPoolMetaDB   string
	lastPinned       *sfPinnedConn
}

func (d *sfDriver) Engine() string { return "mysql" }
func (d *sfDriver) Capabilities() driver.Capabilities {
	return driver.Capabilities{Transactions: true, Savepoints: true, Views: true, InlineEdit: true, Explain: true}
}
func (d *sfDriver) Dialect() driver.Dialect { return d.origDialect }
func (d *sfDriver) OpenPool(_ context.Context, cfg driver.ResolvedConfig) (driver.Pool, error) {
	if cfg.Dialer != nil && cfg.Dialer.Close != nil {
		cfg.Dialer.Close()
	}
	d.mu.Lock()
	d.poolDBsOpened = append(d.poolDBsOpened, cfg.DatabaseName)
	d.mu.Unlock()
	return &sfPool{drv: d, dbName: cfg.DatabaseName}, nil
}
func (d *sfDriver) OpenPinned(_ context.Context, cfg driver.ResolvedConfig) (driver.PinnedConn, error) {
	if cfg.Dialer != nil && cfg.Dialer.Close != nil {
		cfg.Dialer.Close()
	}
	p := &sfPinnedConn{drv: d, dbName: cfg.DatabaseName, readOnly: cfg.ReadOnly}
	d.mu.Lock()
	d.lastPinned = p
	d.mu.Unlock()
	return p, nil
}

type sfPool struct {
	drv    *sfDriver
	dbName string
}

func (p *sfPool) Engine() string                     { return "mysql" }
func (p *sfPool) Capabilities() driver.Capabilities  { return p.drv.Capabilities() }
func (p *sfPool) ServerVersion() string              { return "8.0.36-mock" }
func (p *sfPool) Dialect() driver.Dialect            { return p.drv.origDialect }
func (p *sfPool) Ping(context.Context) error         { return nil }
func (p *sfPool) Introspector() driver.MetaIntrospector { return &sfPoolIntro{drv: p.drv, poolDB: p.dbName} }
func (p *sfPool) KV() driver.KVExecutor              { return nil }
func (p *sfPool) Document() driver.DocumentExecutor  { return nil }
func (p *sfPool) Close() error                       { return nil }

type sfPoolIntro struct {
	drv    *sfDriver
	poolDB string
}

func (i *sfPoolIntro) ListObjects(context.Context, string, string, string, string, int, int) ([]driver.ObjectSummary, int, bool, error) {
	return []driver.ObjectSummary{{Kind: "table", Database: i.poolDB, Name: "orders"}}, 1, false, nil
}
func (i *sfPoolIntro) InspectObject(_ context.Context, database, _, kind, name string) (driver.TableInspect, error) {
	time.Sleep(2 * time.Millisecond)
	i.drv.poolInspectCalls.Add(1)
	i.drv.mu.Lock()
	i.drv.lastPoolMetaDB = database
	i.drv.mu.Unlock()
	return driver.TableInspect{
		Database:   database,
		Name:       name,
		Kind:       "table",
		PrimaryKey: []string{"id"},
		Columns: []driver.ColumnDef{
			{Name: "id", Type: "bigint", CanonicalType: "int", PrimaryKey: true},
			{Name: "customer", Type: "varchar(64)", CanonicalType: "string"},
		},
	}, nil
}
func (i *sfPoolIntro) GetDDL(_ context.Context, database, _, _, name string) (string, error) {
	time.Sleep(2 * time.Millisecond)
	i.drv.poolDDLCalls.Add(1)
	return fmt.Sprintf("CREATE TABLE `%s`.`%s` (`id` BIGINT PRIMARY KEY, `customer` VARCHAR(64));", database, name), nil
}
func (i *sfPoolIntro) DropObject(context.Context, string, string, string, string, bool, bool) (string, error) {
	return "", nil
}
func (i *sfPoolIntro) RenameObject(context.Context, string, string, string, string, string) (string, error) {
	return "", nil
}
func (i *sfPoolIntro) TruncateTable(context.Context, string, string, string, bool, bool) (string, error) {
	return "", nil
}
func (i *sfPoolIntro) BuildCompletionIndex(context.Context, string, string, string) (driver.CompletionIndex, error) {
	return driver.CompletionIndex{}, nil
}
func (i *sfPoolIntro) MaintainObject(context.Context, string, string, string, string, string) (driver.MaintainObjectResult, error) {
	return driver.MaintainObjectResult{}, nil
}
func (i *sfPoolIntro) Dependencies(context.Context, string, string, string, string, string) (driver.DependenciesResult, error) {
	return driver.DependenciesResult{}, nil
}

type sfPinnedConn struct {
	drv            *sfDriver
	mu             sync.Mutex
	dbName         string
	schemaName     string
	readOnly       bool
	inTx           bool
	wireInUse      atomic.Bool
	openStreams    atomic.Int32
	wireCollisions atomic.Int32
}

func (c *sfPinnedConn) enterWire(op string) (func(), error) {
	if c.openStreams.Load() > 0 {
		c.wireCollisions.Add(1)
		return nil, rpc.Error("DB_QUERY_FAILED", "wire collision on "+op+": unclosed stream still open")
	}
	if !c.wireInUse.CompareAndSwap(false, true) {
		c.wireCollisions.Add(1)
		return nil, rpc.Error("DB_QUERY_FAILED", "wire collision on "+op+": concurrent access to PinnedConn")
	}
	return func() {
		c.wireInUse.Store(false)
	}, nil
}

func (c *sfPinnedConn) Engine() string                    { return "mysql" }
func (c *sfPinnedConn) Capabilities() driver.Capabilities { return c.drv.Capabilities() }
func (c *sfPinnedConn) ServerVersion() string             { return "8.0.36-mock" }
func (c *sfPinnedConn) DatabaseName() string              { c.mu.Lock(); defer c.mu.Unlock(); return c.dbName }
func (c *sfPinnedConn) SchemaName() string                { c.mu.Lock(); defer c.mu.Unlock(); return c.schemaName }
func (c *sfPinnedConn) ReadOnly() bool                    { return c.readOnly }
func (c *sfPinnedConn) Dialect() driver.Dialect           { return c.drv.origDialect }
func (c *sfPinnedConn) Ping(context.Context) error        { return nil }
func (c *sfPinnedConn) UseDatabase(_ context.Context, database, schema string) error {
	done, err := c.enterWire("UseDatabase")
	if err != nil {
		return err
	}
	defer done()
	c.mu.Lock()
	if database != "" {
		c.dbName = database
	}
	if schema != "" {
		c.schemaName = schema
	}
	c.mu.Unlock()
	return nil
}
func (c *sfPinnedConn) TxBegin(context.Context, bool, string) error {
	done, err := c.enterWire("TxBegin")
	if err != nil {
		return err
	}
	defer done()
	c.mu.Lock()
	c.inTx = true
	c.mu.Unlock()
	return nil
}
func (c *sfPinnedConn) TxCommit(context.Context) error {
	done, err := c.enterWire("TxCommit")
	if err != nil {
		return err
	}
	defer done()
	c.mu.Lock()
	c.inTx = false
	c.mu.Unlock()
	return nil
}
func (c *sfPinnedConn) TxRollback(context.Context, string) error {
	done, err := c.enterWire("TxRollback")
	if err != nil {
		return err
	}
	defer done()
	c.mu.Lock()
	c.inTx = false
	c.mu.Unlock()
	return nil
}
func (c *sfPinnedConn) TxSavepoint(context.Context, string, string) error {
	done, err := c.enterWire("TxSavepoint")
	if err != nil {
		return err
	}
	defer done()
	return nil
}
func (c *sfPinnedConn) InTransaction() bool  { c.mu.Lock(); defer c.mu.Unlock(); return c.inTx }
func (c *sfPinnedConn) Savepoints() []string { return nil }
func (c *sfPinnedConn) Query(_ context.Context, sqlText string, _ ...any) (driver.RowStream, error) {
	done, err := c.enterWire("Query")
	if err != nil {
		return nil, err
	}
	defer done()
	time.Sleep(2 * time.Millisecond)
	c.openStreams.Add(1)
	onClose := func() { c.openStreams.Add(-1) }
	if strings.HasPrefix(sqlText, "SELECT COUNT(*)") {
		return &sfStream{
			cols:    []driver.QueryColumn{{Name: "COUNT(*)"}},
			rows:    [][]any{{int64(42)}},
			onClose: onClose,
		}, nil
	}
	return &sfStream{
		cols:    []driver.QueryColumn{{Name: "id"}, {Name: "customer"}},
		rows:    [][]any{{int64(1), "Alice"}, {int64(2), "Bob"}, {int64(3), "Carol"}},
		onClose: onClose,
	}, nil
}
func (c *sfPinnedConn) Exec(context.Context, string, ...any) (int64, string, error) {
	done, err := c.enterWire("Exec")
	if err != nil {
		return 0, "", err
	}
	defer done()
	return 1, "", nil
}
func (c *sfPinnedConn) CancelActive(context.Context) error { return nil }
func (c *sfPinnedConn) Explain(context.Context, string, bool, string) (driver.ExplainResult, error) {
	done, err := c.enterWire("Explain")
	if err != nil {
		return driver.ExplainResult{}, err
	}
	defer done()
	return driver.ExplainResult{Engine: "mysql", Format: "text", Raw: "EXPLAIN OK"}, nil
}
func (c *sfPinnedConn) Introspector() driver.MetaIntrospector { return &sfPinnedIntro{conn: c} }
func (c *sfPinnedConn) KV() driver.KVExecutor                 { return nil }
func (c *sfPinnedConn) Document() driver.DocumentExecutor     { return nil }
func (c *sfPinnedConn) Close() error                          { return nil }

type sfPinnedIntro struct {
	conn *sfPinnedConn
}

func (i *sfPinnedIntro) ListObjects(context.Context, string, string, string, string, int, int) ([]driver.ObjectSummary, int, bool, error) {
	done, err := i.conn.enterWire("PinnedIntro.ListObjects")
	if err != nil {
		return nil, 0, false, err
	}
	defer done()
	return nil, 0, false, nil
}
func (i *sfPinnedIntro) InspectObject(_ context.Context, database, _, _, name string) (driver.TableInspect, error) {
	done, err := i.conn.enterWire("PinnedIntro.InspectObject")
	if err != nil {
		return driver.TableInspect{}, err
	}
	defer done()
	time.Sleep(1 * time.Millisecond)
	return driver.TableInspect{
		Database:   database,
		Name:       name,
		Kind:       "table",
		PrimaryKey: []string{"id"},
		Columns: []driver.ColumnDef{
			{Name: "id", Type: "bigint", CanonicalType: "int", PrimaryKey: true},
			{Name: "customer", Type: "varchar(64)", CanonicalType: "string"},
		},
	}, nil
}
func (i *sfPinnedIntro) GetDDL(context.Context, string, string, string, string) (string, error) {
	i.conn.drv.pinnedDDLCalls.Add(1)
	done, err := i.conn.enterWire("PinnedIntro.GetDDL")
	if err != nil {
		return "", err
	}
	defer done()
	return "SHOULD_NOT_RUN_ON_PINNED", nil
}
func (i *sfPinnedIntro) DropObject(context.Context, string, string, string, string, bool, bool) (string, error) {
	return "", nil
}
func (i *sfPinnedIntro) RenameObject(context.Context, string, string, string, string, string) (string, error) {
	return "", nil
}
func (i *sfPinnedIntro) TruncateTable(context.Context, string, string, string, bool, bool) (string, error) {
	return "", nil
}
func (i *sfPinnedIntro) BuildCompletionIndex(context.Context, string, string, string) (driver.CompletionIndex, error) {
	return driver.CompletionIndex{}, nil
}
func (i *sfPinnedIntro) MaintainObject(context.Context, string, string, string, string, string) (driver.MaintainObjectResult, error) {
	return driver.MaintainObjectResult{}, nil
}
func (i *sfPinnedIntro) Dependencies(context.Context, string, string, string, string, string) (driver.DependenciesResult, error) {
	return driver.DependenciesResult{}, nil
}

func TestConcurrentTableOpenStrictSingleFlightMockAndSQLite(t *testing.T) {
	t.Run("strict_single_flight_mock_pinned_conn", func(t *testing.T) {
		origMySQL, err := driver.Get("mysql")
		if err != nil {
			t.Fatal(err)
		}
		mockDrv := &sfDriver{origDialect: origMySQL.Dialect()}
		driver.Register(mockDrv)
		t.Cleanup(func() { driver.Register(origMySQL) })

		dataDir := t.TempDir()
		st, err := state.Open(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		rem := remote.New(st, nil)
		defer rem.Close()
		svc, err := New(st, rem, dataDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()

		ctx := context.Background()
		savedConn, err := st.SaveDbConnection(ctx, state.DbConnection{
			Name:          "Strict Single-Flight MySQL",
			Engine:        "mysql",
			Host:          "127.0.0.1",
			Port:          3306,
			DatabaseName:  "shop_db",
			AuthMode:      "none",
			TransportMode: "direct",
			TlsMode:       "disabled",
		}, state.DbConnectionSecrets{})
		if err != nil {
			t.Fatal(err)
		}

		openRaw, err := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{
			"connectionId": savedConn.ID,
			"purpose":      "table",
		}))
		if err != nil {
			t.Fatal(err)
		}
		sessSum := decodeAs[session.SessionSummary](t, openRaw)

		// Simulate a lingering open streaming cursor on sess.Conn from an earlier db.query.execute.
		pinned := mockDrv.lastPinned
		pinned.openStreams.Add(1)
		var lingeringClosed atomic.Bool
		svc.sessions.Cursors.Register(sessSum.SessionID, "prior-exec", 0, &sfStream{
			onClose: func() {
				lingeringClosed.Store(true)
				pinned.openStreams.Add(-1)
			},
		}, 10, nil)

		// Fire 8 concurrent db.data.browse + 8 db.meta.inspectObject + 8 db.meta.getDDL on the SAME sessionId!
		const workers = 8
		startCh := make(chan struct{})
		errCh := make(chan error, workers*3)
		var wg sync.WaitGroup

		for i := 0; i < workers; i++ {
			wg.Add(3)
			go func() {
				defer wg.Done()
				<-startCh
				raw, callErr := svc.Handle(ctx, "db.data.browse", mustJSON(t, map[string]any{
					"sessionId":  sessSum.SessionID,
					"table":      "orders",
					"limit":      2,
					"countTotal": true,
				}))
				if callErr != nil {
					errCh <- fmt.Errorf("browse: %w", callErr)
					return
				}
				res := decodeAs[driver.DataBrowseResult](t, raw)
				if len(res.Rows) != 2 || !res.HasMore || res.TotalRows == nil || *res.TotalRows != 42 {
					errCh <- fmt.Errorf("unexpected browse result: len=%d hasMore=%v total=%v", len(res.Rows), res.HasMore, res.TotalRows)
				}
			}()
			go func() {
				defer wg.Done()
				<-startCh
				raw, callErr := svc.Handle(ctx, "db.meta.inspectObject", mustJSON(t, map[string]any{
					"sessionId": sessSum.SessionID,
					"kind":      "table",
					"name":      "orders",
				}))
				if callErr != nil {
					errCh <- fmt.Errorf("inspectObject: %w", callErr)
					return
				}
				insp := decodeAs[driver.TableInspect](t, raw)
				if insp.Database != "shop_db" || len(insp.Columns) != 2 {
					errCh <- fmt.Errorf("unexpected inspectObject result: %+v", insp)
				}
			}()
			go func() {
				defer wg.Done()
				<-startCh
				raw, callErr := svc.Handle(ctx, "db.meta.getDDL", mustJSON(t, map[string]any{
					"sessionId": sessSum.SessionID,
					"kind":      "table",
					"name":      "orders",
				}))
				if callErr != nil {
					errCh <- fmt.Errorf("getDDL: %w", callErr)
					return
				}
				ddlMap := decodeAs[map[string]string](t, raw)
				if !strings.Contains(ddlMap["ddl"], "CREATE TABLE `shop_db`.`orders`") {
					errCh <- fmt.Errorf("unexpected getDDL result: %+v", ddlMap)
				}
			}()
		}

		close(startCh)
		wg.Wait()
		close(errCh)

		for e := range errCh {
			t.Errorf("concurrent RPC failed: %v", e)
		}
		if pinned.wireCollisions.Load() != 0 {
			t.Fatalf("expected 0 PinnedConn wire collisions, got %d", pinned.wireCollisions.Load())
		}
		if !lingeringClosed.Load() {
			t.Fatal("expected lingering streaming cursor to be closed before db.data.browse")
		}
		if mockDrv.pinnedDDLCalls.Load() != 0 {
			t.Fatalf("db.meta.getDDL must NEVER hit sess.Conn.Introspector(), got %d calls", mockDrv.pinnedDDLCalls.Load())
		}
		if mockDrv.poolInspectCalls.Load() != workers || mockDrv.poolDDLCalls.Load() != workers {
			t.Fatalf("expected %d pool inspect + %d pool DDL calls, got inspect=%d ddl=%d",
				workers, workers, mockDrv.poolInspectCalls.Load(), mockDrv.poolDDLCalls.Load())
		}

		// Session database switch must be respected by meta RPCs while still using MetaPool for the new DB.
		if _, err := svc.Handle(ctx, "db.session.useDatabase", mustJSON(t, map[string]any{
			"sessionId":    sessSum.SessionID,
			"databaseName": "analytics_db",
		})); err != nil {
			t.Fatalf("useDatabase failed: %v", err)
		}
		inspRaw, err := svc.Handle(ctx, "db.meta.inspectObject", mustJSON(t, map[string]any{
			"sessionId": sessSum.SessionID,
			"kind":      "table",
			"name":      "events",
		}))
		if err != nil {
			t.Fatalf("inspectObject after useDatabase failed: %v", err)
		}
		insp2 := decodeAs[driver.TableInspect](t, inspRaw)
		if insp2.Database != "analytics_db" {
			t.Fatalf("expected inspectObject to default to session database analytics_db, got %q", insp2.Database)
		}

		// When an async execution marks the session busy, sync ops on sess.Conn return DB_SESSION_BUSY
		// while meta RPCs on the same sessionId still succeed via MetaPool!
		sessObj, err := svc.sessions.Get(sessSum.SessionID)
		if err != nil {
			t.Fatal(err)
		}
		if err := sessObj.BeginExecution("exec-busy-1", func() {}); err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			method  string
			payload map[string]any
		}{
			{"db.data.browse", map[string]any{"sessionId": sessSum.SessionID, "table": "orders"}},
			{"db.data.lookupFk", map[string]any{"sessionId": sessSum.SessionID, "refTable": "orders", "refColumn": "id"}},
			{"db.console.exec", map[string]any{"sessionId": sessSum.SessionID, "input": "SELECT 1"}},
			{"db.query.explain", map[string]any{"sessionId": sessSum.SessionID, "sql": "SELECT 1"}},
			{"db.query.profile", map[string]any{"sessionId": sessSum.SessionID, "sql": "SELECT 1"}},
			{"db.session.useDatabase", map[string]any{"sessionId": sessSum.SessionID, "databaseName": "shop_db"}},
			{"db.session.txBegin", map[string]any{"sessionId": sessSum.SessionID}},
		} {
			_, busyErr := svc.Handle(ctx, tc.method, mustJSON(t, tc.payload))
			assertFaultCode(t, busyErr, "DB_SESSION_BUSY")
		}
		if _, err := svc.Handle(ctx, "db.meta.inspectObject", mustJSON(t, map[string]any{
			"sessionId": sessSum.SessionID,
			"kind":      "table",
			"name":      "orders",
		})); err != nil {
			t.Fatalf("db.meta.inspectObject must remain concurrent via MetaPool even while session is busy: %v", err)
		}
		sessObj.EndExecution("exec-busy-1")
	})

	t.Run("real_sqlite_concurrent_table_open", func(t *testing.T) {
		dataDir := t.TempDir()
		workDir := t.TempDir()
		dbPath := filepath.Join(workDir, "concurrent_open.sqlite")

		rawDB, err := sql.Open("sqlite", dbPath)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := rawDB.Exec(`CREATE TABLE orders (id INTEGER PRIMARY KEY, customer TEXT NOT NULL, amount REAL NOT NULL)`); err != nil {
			t.Fatal(err)
		}
		for i := 1; i <= 50; i++ {
			if _, err := rawDB.Exec(`INSERT INTO orders(id, customer, amount) VALUES (?, ?, ?)`, i, fmt.Sprintf("cust-%d", i), float64(i)*10.5); err != nil {
				t.Fatal(err)
			}
		}
		_ = rawDB.Close()

		st, err := state.Open(dataDir)
		if err != nil {
			t.Fatal(err)
		}
		defer st.Close()
		rem := remote.New(st, nil)
		defer rem.Close()
		svc, err := New(st, rem, dataDir, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()

		ctx := context.Background()
		conn, err := st.SaveDbConnection(ctx, state.DbConnection{
			Name:          "Concurrent SQLite",
			Engine:        "sqlite",
			FilePath:      dbPath,
			TransportMode: "direct",
			TlsMode:       "disabled",
			AuthMode:      "none",
		}, state.DbConnectionSecrets{})
		if err != nil {
			t.Fatal(err)
		}

		openRaw, err := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{
			"connectionId": conn.ID,
			"purpose":      "table",
		}))
		if err != nil {
			t.Fatal(err)
		}
		sessSum := decodeAs[session.SessionSummary](t, openRaw)

		const workers = 8
		startCh := make(chan struct{})
		errCh := make(chan error, workers*3)
		var wg sync.WaitGroup

		for i := 0; i < workers; i++ {
			wg.Add(3)
			go func() {
				defer wg.Done()
				<-startCh
				raw, callErr := svc.Handle(ctx, "db.data.browse", mustJSON(t, map[string]any{
					"sessionId":  sessSum.SessionID,
					"table":      "orders",
					"limit":      10,
					"countTotal": true,
				}))
				if callErr != nil {
					errCh <- fmt.Errorf("sqlite browse: %w", callErr)
					return
				}
				res := decodeAs[driver.DataBrowseResult](t, raw)
				if len(res.Rows) != 10 || !res.HasMore || res.TotalRows == nil || *res.TotalRows != 50 || !res.Editable {
					errCh <- fmt.Errorf("unexpected sqlite browse result: len=%d hasMore=%v total=%v editable=%v",
						len(res.Rows), res.HasMore, res.TotalRows, res.Editable)
				}
			}()
			go func() {
				defer wg.Done()
				<-startCh
				raw, callErr := svc.Handle(ctx, "db.meta.inspectObject", mustJSON(t, map[string]any{
					"sessionId": sessSum.SessionID,
					"kind":      "table",
					"name":      "orders",
				}))
				if callErr != nil {
					errCh <- fmt.Errorf("sqlite inspectObject: %w", callErr)
					return
				}
				insp := decodeAs[driver.TableInspect](t, raw)
				if len(insp.Columns) != 3 || len(insp.PrimaryKey) != 1 || insp.PrimaryKey[0] != "id" {
					errCh <- fmt.Errorf("unexpected sqlite inspectObject: %+v", insp)
				}
			}()
			go func() {
				defer wg.Done()
				<-startCh
				raw, callErr := svc.Handle(ctx, "db.meta.getDDL", mustJSON(t, map[string]any{
					"sessionId": sessSum.SessionID,
					"kind":      "table",
					"name":      "orders",
				}))
				if callErr != nil {
					errCh <- fmt.Errorf("sqlite getDDL: %w", callErr)
					return
				}
				ddlMap := decodeAs[map[string]string](t, raw)
				if !strings.Contains(ddlMap["ddl"], "CREATE TABLE orders") {
					errCh <- fmt.Errorf("unexpected sqlite getDDL: %+v", ddlMap)
				}
			}()
		}

		close(startCh)
		wg.Wait()
		close(errCh)

		for e := range errCh {
			t.Errorf("concurrent SQLite RPC failed: %v", e)
		}
	})
}
