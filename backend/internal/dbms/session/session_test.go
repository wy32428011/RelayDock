package session

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

func TestSafeEmitterFrameLimitsAndSeq(t *testing.T) {
	var mu sync.Mutex
	var events []rpc.Event
	em := NewSafeEmitter(func(ev rpc.Event) {
		mu.Lock()
		events = append(events, ev)
		mu.Unlock()
	})

	// Oversized control frame (> 16 KiB) must be trimmed below 16 KiB and never dropped
	em.EmitControl(rpc.Event{
		Topic:     "db.query.done",
		SessionID: "dbsess-1",
		Seq:       1,
		Data: QueryDoneEventData{
			ExecutionID:  "exec-1",
			Status:       "failed",
			ErrorCode:    "DB_QUERY_FAILED",
			ErrorMessage: strings.Repeat("E", 32*1024),
		},
	})
	if len(events) != 1 {
		t.Fatalf("expected 1 control event, got %d", len(events))
	}
	b, _ := json.Marshal(events[0])
	if len(b) > MaxControlFrameBytes {
		t.Fatalf("control frame exceeded 16 KiB: %d bytes", len(b))
	}
	if events[0].Seq < 1 {
		t.Fatalf("expected seq >= 1, got %d", events[0].Seq)
	}

	// Oversized chunk (> 512 KiB) must split into multiple chunks, each <= 512 KiB with monotonic seq >= 1
	events = nil
	rows := make([][]any, 100)
	for i := range rows {
		rows[i] = []any{i, strings.Repeat("A", 12*1024)}
	}
	var seq int64 = 1
	em.EmitChunk("dbsess-1", func() int64 { seq++; return seq }, QueryRowChunk{
		ExecutionID: "exec-1",
		ResultIndex: 0,
		Offset:      0,
		Rows:        rows,
		HasMore:     false,
	})
	if len(events) < 2 {
		t.Fatalf("expected chunk split into >=2 frames, got %d", len(events))
	}
	var prevSeq int64
	totalRows := 0
	for _, ev := range events {
		raw, _ := json.Marshal(ev)
		if len(raw) > MaxChunkFrameBytes {
			t.Fatalf("chunk frame exceeded 512 KiB: %d bytes", len(raw))
		}
		if ev.Seq <= prevSeq || ev.Seq < 1 {
			t.Fatalf("seq not strictly monotonic >= 1: prev=%d cur=%d", prevSeq, ev.Seq)
		}
		prevSeq = ev.Seq
		ch := ev.Data.(QueryRowChunk)
		totalRows += len(ch.Rows)
	}
	if totalRows != 100 {
		t.Fatalf("expected all 100 rows preserved across split chunks, got %d", totalRows)
	}
}

func TestSessionLimitsAutoRollbackAndCellStore(t *testing.T) {
	dataDir := t.TempDir()
	dbDir := t.TempDir()
	dbPath := filepath.Join(dbDir, "work.sqlite")

	em := NewSafeEmitter(nil)
	mgr := NewManager(em)
	defer mgr.CloseAll()
	mgr.SetLimits(2, 3, time.Hour)

	cfg := driver.ResolvedConfig{
		ConnectionID:   "conn-1",
		ConnectionName: "Local SQLite",
		Engine:         "sqlite",
		FilePath:       dbPath,
		DataDir:        dataDir,
	}

	s1, err := mgr.Open(context.Background(), cfg, "query")
	if err != nil {
		t.Fatal(err)
	}
	s2, err := mgr.Open(context.Background(), cfg, "query")
	if err != nil {
		t.Fatal(err)
	}
	// 3rd session on same connection must hit DB_SESSION_LIMIT
	if _, err := mgr.Open(context.Background(), cfg, "query"); err == nil {
		t.Fatal("expected DB_SESSION_LIMIT on 3rd session")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_SESSION_LIMIT" {
			t.Fatalf("expected DB_SESSION_LIMIT, got %v", err)
		}
	}

	// Create table, start tx on s1, insert row, then close s1 without committing -> must auto-ROLLBACK!
	if _, _, err := s1.Conn.Exec(context.Background(), `CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT)`); err != nil {
		t.Fatal(err)
	}
	if err := s1.Conn.TxBegin(context.Background(), false, ""); err != nil {
		t.Fatal(err)
	}
	if _, _, err := s1.Conn.Exec(context.Background(), `INSERT INTO items(id, name) VALUES (1, 'uncommitted')`); err != nil {
		t.Fatal(err)
	}
	rolledBack, err := mgr.CloseSession(s1.ID, false, "")
	if err != nil || !rolledBack {
		t.Fatalf("expected rolledBack=true on close, got %v, err=%v", rolledBack, err)
	}

	// Verify row was rolled back via s2
	stream, err := s2.Conn.Query(context.Background(), `SELECT COUNT(*) FROM items`)
	if err != nil {
		t.Fatal(err)
	}
	defer stream.Close()
	if !stream.Next() {
		t.Fatal("expected count row")
	}
	row, err := stream.ScanRow(nil)
	if err != nil || row[0] != int64(0) {
		t.Fatalf("expected 0 rows after auto-rollback, got %v (err=%v)", row, err)
	}

	// CellStore slice read and file export
	payload := []byte(strings.Repeat("0123456789abcdef", 2048)) // 32 KiB
	cellID := mgr.Cells.Register(s2.ID, payload, false, "text/plain")
	part1, err := mgr.Cells.ReadSlice(cellID, 0, 1024, "utf8")
	if err != nil || !part1.HasMore || part1.Length != 1024 || len(part1.Data) != 1024 {
		t.Fatalf("unexpected slice 1: %+v, err=%v", part1, err)
	}
	outPath := filepath.Join(dbDir, "lob-export.txt")
	expRes, err := mgr.Cells.ExportToFile(cellID, outPath)
	if err != nil || !expRes.Exported {
		t.Fatalf("export failed: %+v, err=%v", expRes, err)
	}
	got, err := os.ReadFile(outPath)
	if err != nil || string(got) != string(payload) {
		t.Fatalf("exported file mismatch: len=%d, err=%v", len(got), err)
	}
}
