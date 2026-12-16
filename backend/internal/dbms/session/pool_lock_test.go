package session

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/netx"
)

type mockPoolObj struct {
	dbName string
	closed atomic.Bool
}

func (p *mockPoolObj) Engine() string                        { return "mock_pool_mgr" }
func (p *mockPoolObj) Capabilities() driver.Capabilities     { return driver.Capabilities{} }
func (p *mockPoolObj) ServerVersion() string                 { return "mock-1.0" }
func (p *mockPoolObj) Dialect() driver.Dialect               { return nil }
func (p *mockPoolObj) Ping(context.Context) error            { return nil }
func (p *mockPoolObj) Introspector() driver.MetaIntrospector { return nil }
func (p *mockPoolObj) KV() driver.KVExecutor                 { return nil }
func (p *mockPoolObj) Document() driver.DocumentExecutor     { return nil }
func (p *mockPoolObj) Close() error {
	p.closed.Store(true)
	return nil
}

type mockPoolDriver struct {
	openCount atomic.Int32
}

func (d *mockPoolDriver) Engine() string                    { return "mock_pool_mgr" }
func (d *mockPoolDriver) Capabilities() driver.Capabilities { return driver.Capabilities{} }
func (d *mockPoolDriver) Dialect() driver.Dialect           { return nil }
func (d *mockPoolDriver) OpenPool(_ context.Context, cfg driver.ResolvedConfig) (driver.Pool, error) {
	d.openCount.Add(1)
	return &mockPoolObj{dbName: cfg.DatabaseName}, nil
}
func (d *mockPoolDriver) OpenPinned(context.Context, driver.ResolvedConfig) (driver.PinnedConn, error) {
	return nil, errors.New("not implemented")
}

func TestPoolManagerMultiDBIsolationEvictAndCap(t *testing.T) {
	drv := &mockPoolDriver{}
	driver.Register(drv)

	pm := NewPoolManager()
	defer pm.CloseAll()

	ctx := context.Background()

	// 1. Different databases on the same connectionID get isolated pools.
	p1Raw, err := pm.Get(ctx, driver.ResolvedConfig{
		ConnectionID: "conn-a",
		Engine:       "mock_pool_mgr",
		DatabaseName: "db1",
	}, "v1")
	if err != nil {
		t.Fatal(err)
	}
	p2Raw, err := pm.Get(ctx, driver.ResolvedConfig{
		ConnectionID: "conn-a",
		Engine:       "mock_pool_mgr",
		DatabaseName: "db2",
	}, "v1")
	if err != nil {
		t.Fatal(err)
	}
	p1 := p1Raw.(*mockPoolObj)
	p2 := p2Raw.(*mockPoolObj)
	if p1 == p2 || p1.dbName != "db1" || p2.dbName != "db2" {
		t.Fatalf("expected isolated pools for db1 and db2, got %+v vs %+v", p1, p2)
	}

	if got, ok := pm.PeekForDB("conn-a", "db1", "v1"); !ok || got != p1 {
		t.Fatalf("PeekForDB(conn-a, db1) failed: ok=%v got=%v", ok, got)
	}
	if got, ok := pm.PeekForDB("conn-a", "db2", "v1"); !ok || got != p2 {
		t.Fatalf("PeekForDB(conn-a, db2) failed: ok=%v got=%v", ok, got)
	}
	if _, ok := pm.PeekForDB("conn-a", "db3", "v1"); ok {
		t.Fatal("expected cache miss for unopened db3")
	}
	// Legacy Peek delegates to database == ""
	if _, ok := pm.Peek("conn-a", "v1"); ok {
		t.Fatal("expected Peek(conn-a) to miss when only db1/db2 are cached")
	}
	pEmptyRaw, err := pm.Get(ctx, driver.ResolvedConfig{
		ConnectionID: "conn-a",
		Engine:       "mock_pool_mgr",
		DatabaseName: "",
	}, "v1")
	if err != nil {
		t.Fatal(err)
	}
	if got, ok := pm.Peek("conn-a", "v1"); !ok || got != pEmptyRaw {
		t.Fatalf("expected Peek(conn-a) to return empty-DB pool, ok=%v", ok)
	}

	// Cache hit must close cfg.Dialer without opening a new pool.
	dialerClosed := false
	beforeOpens := drv.openCount.Load()
	p1Hit, err := pm.Get(ctx, driver.ResolvedConfig{
		ConnectionID: "conn-a",
		Engine:       "mock_pool_mgr",
		DatabaseName: "db1",
		Dialer:       &netx.DialerHandle{Close: func() { dialerClosed = true }},
	}, "v1")
	if err != nil || p1Hit != p1 || !dialerClosed || drv.openCount.Load() != beforeOpens {
		t.Fatalf("expected cache hit closing dialer: hit=%v dialerClosed=%v opens=%d->%d err=%v",
			p1Hit == p1, dialerClosed, beforeOpens, drv.openCount.Load(), err)
	}

	// Pool on another connection must not be affected by conn-a eviction.
	pOtherRaw, err := pm.Get(ctx, driver.ResolvedConfig{
		ConnectionID: "conn-b",
		Engine:       "mock_pool_mgr",
		DatabaseName: "db1",
	}, "v1")
	if err != nil {
		t.Fatal(err)
	}
	pOther := pOtherRaw.(*mockPoolObj)

	// 2. Per-connection cap (MaxPoolsPerConnection = 8) evicts oldest lastUsed.
	pm.Evict("conn-a")
	if !p1.closed.Load() || !p2.closed.Load() || !pEmptyRaw.(*mockPoolObj).closed.Load() {
		t.Fatal("expected Evict(conn-a) to close all database pools for conn-a")
	}
	if pOther.closed.Load() {
		t.Fatal("Evict(conn-a) must not close pools for conn-b")
	}

	opened := make([]*mockPoolObj, 0, MaxPoolsPerConnection+1)
	for i := 1; i <= MaxPoolsPerConnection+1; i++ {
		time.Sleep(2 * time.Millisecond)
		raw, err := pm.Get(ctx, driver.ResolvedConfig{
			ConnectionID: "conn-a",
			Engine:       "mock_pool_mgr",
			DatabaseName: fmt.Sprintf("cap_db_%d", i),
		}, "v1")
		if err != nil {
			t.Fatal(err)
		}
		opened = append(opened, raw.(*mockPoolObj))
	}
	if !opened[0].closed.Load() {
		t.Fatal("expected oldest pool (cap_db_1) to be evicted and closed when exceeding MaxPoolsPerConnection")
	}
	if _, ok := pm.PeekForDB("conn-a", "cap_db_1", "v1"); ok {
		t.Fatal("expected cap_db_1 to be removed from cache after eviction")
	}
	for i := 1; i < len(opened); i++ {
		if opened[i].closed.Load() {
			t.Fatalf("expected cap_db_%d to stay open", i+1)
		}
	}

	// 3. Evict closes ALL remaining pools belonging to conn-a.
	pm.Evict("conn-a")
	for i, p := range opened {
		if !p.closed.Load() {
			t.Fatalf("expected cap_db_%d closed after Evict", i+1)
		}
	}
	if pOther.closed.Load() {
		t.Fatal("conn-b pool should still remain open")
	}

	// 4. Changing connUpdatedAt evicts stale pool for conn-b.
	pOtherV2, err := pm.Get(ctx, driver.ResolvedConfig{
		ConnectionID: "conn-b",
		Engine:       "mock_pool_mgr",
		DatabaseName: "db2",
	}, "v2")
	if err != nil {
		t.Fatal(err)
	}
	if !pOther.closed.Load() {
		t.Fatal("expected stale v1 pool for conn-b to be closed when v2 arrives")
	}
	if pOtherV2.(*mockPoolObj).closed.Load() {
		t.Fatal("expected new v2 pool to be open")
	}
}

func TestPinnedSessionLockOpAndBusy(t *testing.T) {
	// Struct literal without constructor must work safely via lazy sync.Once.
	sess := &PinnedSession{ID: "bare-session"}

	var inFlight atomic.Int32
	var overlaps atomic.Int32
	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := sess.LockOp(context.Background()); err != nil {
				t.Errorf("LockOp failed: %v", err)
				return
			}
			defer sess.UnlockOp()
			if cur := inFlight.Add(1); cur != 1 {
				overlaps.Add(1)
			}
			time.Sleep(1 * time.Millisecond)
			inFlight.Add(-1)
		}()
	}
	wg.Wait()
	if overlaps.Load() != 0 {
		t.Fatalf("detected %d concurrent LockOp overlaps", overlaps.Load())
	}

	// LockOp must honor context timeout while lock is held.
	if err := sess.LockOp(context.Background()); err != nil {
		t.Fatal(err)
	}
	waitCtx, cancel := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel()
	if err := sess.LockOp(waitCtx); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected context.DeadlineExceeded while locked, got %v", err)
	}
	sess.UnlockOp()

	// IsBusy tracks BeginExecution / EndExecution.
	if sess.IsBusy() {
		t.Fatal("expected IsBusy=false initially")
	}
	if err := sess.BeginExecution("exec-1", func() {}); err != nil {
		t.Fatal(err)
	}
	if !sess.IsBusy() {
		t.Fatal("expected IsBusy=true during active execution")
	}
	sess.EndExecution("exec-1")
	if sess.IsBusy() {
		t.Fatal("expected IsBusy=false after EndExecution")
	}
}
