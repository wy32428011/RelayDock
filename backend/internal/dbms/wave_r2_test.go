package dbms

import (
	"bufio"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func TestAll157DbMethodsDispatched(t *testing.T) {
	svc, _, _, _ := setupP3Service(t)
	all157 := []string{
		// Phase 1 (59)
		"db.group.list", "db.group.save", "db.group.delete",
		"db.connection.list", "db.connection.probe", "db.connection.save", "db.connection.delete",
		"db.connection.parseUri", "db.connection.fromHostApp", "db.connection.discoverHost",
		"db.session.open", "db.session.close", "db.session.list", "db.session.useDatabase",
		"db.session.txBegin", "db.session.txCommit", "db.session.txRollback", "db.session.txSavepoint",
		"db.meta.listObjects", "db.meta.inspectObject", "db.meta.getDDL", "db.meta.previewDDL",
		"db.meta.applyDDL", "db.meta.dropObject", "db.meta.renameObject", "db.meta.truncateTable",
		"db.meta.completionIndex",
		"db.query.execute", "db.query.fetchMore", "db.query.closeCursor", "db.query.readCell",
		"db.query.cancel", "db.query.format", "db.query.explain",
		"db.query.history.list", "db.query.history.delete",
		"db.query.saved.list", "db.query.saved.save", "db.query.saved.delete",
		"db.query.snippet.list", "db.query.snippet.save", "db.query.snippet.delete",
		"db.favorites.list", "db.favorites.save", "db.favorites.delete",
		"db.data.browse", "db.data.lookupFk", "db.data.applyChanges",
		"db.redis.scanKeys", "db.redis.getKey", "db.redis.mutateKey", "db.redis.execCommand", "db.redis.info",
		"db.job.validate", "db.job.start", "db.job.list", "db.job.get", "db.job.cancel", "db.job.clearLogs",
		// Phase 2 (21)
		"db.meta.maintainObject", "db.meta.dependencies",
		"db.import.inspectFile",
		"db.profile.list", "db.profile.save", "db.profile.delete",
		"db.backup.list", "db.backup.delete",
		"db.mongo.find", "db.mongo.aggregate", "db.mongo.mutate", "db.mongo.indexes", "db.mongo.validation",
		"db.mongo.gridfs.list", "db.mongo.gridfs.upload", "db.mongo.gridfs.download", "db.mongo.gridfs.delete",
		"db.redis.pubsub.subscribe", "db.redis.pubsub.unsubscribe", "db.redis.pubsub.publish",
		"db.sqlite.remoteSync",
		// Phase 3 (17)
		"db.diff.schemaPlan", "db.diff.dataPlan", "db.diff.cancel",
		"db.datagen.preview",
		"db.monitor.subscribe", "db.monitor.unsubscribe", "db.monitor.processList",
		"db.monitor.killProcess", "db.monitor.variables", "db.monitor.locks",
		"db.admin.listUsers", "db.admin.listRoles", "db.admin.inspectGrants",
		"db.admin.previewGrantDDL", "db.admin.applyGrantDDL",
		"db.search.start", "db.search.cancel",
		// Phase 4 (32)
		"db.model.list", "db.model.get", "db.model.save", "db.model.delete",
		"db.model.reverseEngineer", "db.model.reverseFromSql", "db.model.forwardDDL",
		"db.model.syncPlan", "db.model.exportDictionary",
		"db.bi.workspace.list", "db.bi.workspace.save", "db.bi.workspace.delete",
		"db.bi.datasource.list", "db.bi.datasource.save", "db.bi.datasource.delete", "db.bi.datasource.query",
		"db.bi.dashboard.list", "db.bi.dashboard.get", "db.bi.dashboard.save", "db.bi.dashboard.delete",
		"db.bi.exportReport",
		"db.automation.batch.list", "db.automation.batch.save", "db.automation.batch.delete", "db.automation.batch.runNow",
		"db.automation.schedule.list", "db.automation.schedule.save", "db.automation.schedule.delete",
		"db.automation.schedule.toggle", "db.automation.schedule.runs",
		"db.automation.remoteDeployPreview", "db.automation.remoteDeployApply",
		// Phase 5 (14)
		"db.workspace.exportEncrypted", "db.workspace.importPreview", "db.workspace.importApply",
		"db.workspace.importNcxPreview", "db.workspace.importNcxApply",
		"db.workspace.syncConfig.get", "db.workspace.syncConfig.save", "db.workspace.syncRun",
		"db.es.clusterHealth", "db.es.listIndices", "db.es.getMapping", "db.es.search", "db.es.request",
		"db.driver.catalog",
		// Wave R1 (5)
		"db.query.lint", "db.query.profile", "db.console.exec",
		"db.monitor.slowQueries", "db.connection.presets",
		// Wave R2 (9)
		"db.routine.execute",
		"db.mongo.createCollection", "db.mongo.diff", "db.mongo.transfer", "db.mongo.backup", "db.mongo.restore",
		"db.redis.memoryAnalyze", "db.redis.snapshot", "db.redis.keySync",
	}
	if len(all157) != 157 {
		t.Fatalf("expected 157 db.* methods, got %d", len(all157))
	}
	seen := make(map[string]bool, len(all157))
	for _, m := range all157 {
		if seen[m] {
			t.Fatalf("duplicate method %q in test list", m)
		}
		seen[m] = true
		_, err := svc.Handle(context.Background(), m, json.RawMessage(`{}`))
		var fault *rpc.Fault
		if errors.As(err, &fault) && fault.Code == "UNKNOWN_METHOD" {
			t.Errorf("method %q returned UNKNOWN_METHOD", m)
		}
	}
}

func TestWaveR2RoutineExecuteSQLiteGuardrailsAndRowReturning(t *testing.T) {
	ctx := context.Background()
	svc, st, _, workDir := setupP3Service(t)

	// 1. Verify isRowReturningSQL recognizes CALL / EXEC / EXECUTE while IsWriteStatement still guards them
	for _, q := range []string{"CALL sp_stats(1)", "EXEC dbo.sp_report @id=1", "EXECUTE sp_demo"} {
		if !isRowReturningSQL("mysql", q) {
			t.Errorf("expected isRowReturningSQL=true for %q", q)
		}
		if !sqlutil.IsWriteStatement("mysql", q) {
			t.Errorf("expected IsWriteStatement=true for %q", q)
		}
	}

	// 2. Setup real SQLite DB with WITHOUT ROWID, STRICT table & trigger
	dbPath := filepath.Join(workDir, "r2_studio.sqlite")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	_, err = db.Exec(`
		CREATE TABLE strict_kv (k TEXT PRIMARY KEY, v INT NOT NULL) WITHOUT ROWID, STRICT;
		CREATE TABLE audit_log (id INTEGER PRIMARY KEY, msg TEXT);
		CREATE TRIGGER trg_kv_ins AFTER INSERT ON strict_kv BEGIN INSERT INTO audit_log(msg) VALUES (NEW.k); END;
	`)
	if err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	devConn := createSQLiteConn(t, st, "R2 SQLite Dev", dbPath, "dev", false)
	roConn := createSQLiteConn(t, st, "R2 SQLite RO", dbPath, "prod", true)
	prodSafeConn := createSQLiteConn(t, st, "R2 SQLite Prod Safe", dbPath, "prod", false)

	// Inspect WITHOUT ROWID + STRICT table & trigger
	inspRaw, err := svc.Handle(ctx, "db.meta.inspectObject", mustJSON(t, map[string]any{
		"connectionId": devConn.ID,
		"kind":         "table",
		"name":         "strict_kv",
	}))
	if err != nil {
		t.Fatalf("inspectObject strict_kv failed: %v", err)
	}
	insp := decodeAs[driver.TableInspect](t, inspRaw)
	if !insp.WithoutRowID || !insp.Strict {
		t.Fatalf("expected withoutRowId=true & strict=true on SQLite inspect, got %+v", insp)
	}

	trigRaw, err := svc.Handle(ctx, "db.meta.inspectObject", mustJSON(t, map[string]any{
		"connectionId": devConn.ID,
		"kind":         "trigger",
		"name":         "trg_kv_ins",
	}))
	if err != nil {
		t.Fatalf("inspectObject trigger failed: %v", err)
	}
	trigInsp := decodeAs[driver.TableInspect](t, trigRaw)
	if trigInsp.Kind != "trigger" || len(trigInsp.Triggers) != 1 || trigInsp.Triggers[0].TableName != "strict_kv" {
		t.Fatalf("unexpected SQLite trigger inspect: %+v", trigInsp)
	}

	// Open sessions
	openSession := func(connID string) string {
		raw, oErr := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{"connectionId": connID}))
		if oErr != nil {
			t.Fatal(oErr)
		}
		return decodeAs[session.SessionSummary](t, raw).SessionID
	}
	devSess := openSession(devConn.ID)
	roSess := openSession(roConn.ID)
	prodSess := openSession(prodSafeConn.ID)

	// 3. db.routine.execute scalar functions on SQLite (upper, coalesce with isNull, json_extract)
	upRaw, err := svc.Handle(ctx, "db.routine.execute", mustJSON(t, map[string]any{
		"sessionId": devSess,
		"kind":      "function",
		"name":      "upper",
		"args":      []map[string]any{{"name": "s", "mode": "IN", "value": "relaydock"}},
	}))
	if err != nil {
		t.Fatalf("routine upper failed: %v", err)
	}
	upRes := decodeAs[RoutineExecuteResult](t, upRaw)
	if upRes.ReturnValue != "RELAYDOCK" || len(upRes.ResultSets) != 1 || upRes.Kind != "function" {
		t.Fatalf("unexpected upper result: %+v", upRes)
	}

	coalRaw, err := svc.Handle(ctx, "db.routine.execute", mustJSON(t, map[string]any{
		"sessionId": devSess,
		"kind":      "function",
		"name":      "coalesce",
		"args": []map[string]any{
			{"name": "a", "mode": "IN", "isNull": true},
			{"name": "b", "mode": "IN", "value": "fallback-ok"},
		},
	}))
	if err != nil {
		t.Fatalf("routine coalesce failed: %v", err)
	}
	coalRes := decodeAs[RoutineExecuteResult](t, coalRaw)
	if coalRes.ReturnValue != "fallback-ok" {
		t.Fatalf("unexpected coalesce result: %+v", coalRes)
	}

	// 4. Guardrails:
	// - ReadOnly allows scalar function
	roFnRaw, err := svc.Handle(ctx, "db.routine.execute", mustJSON(t, map[string]any{
		"sessionId": roSess,
		"kind":      "function",
		"name":      "upper",
		"args":      []map[string]any{{"name": "s", "mode": "IN", "value": "safe"}},
	}))
	if err != nil || decodeAs[RoutineExecuteResult](t, roFnRaw).ReturnValue != "SAFE" {
		t.Fatalf("expected read-only function call to succeed, got err=%v", err)
	}
	// - ReadOnly blocks procedure with DB_READ_ONLY
	_, err = svc.Handle(ctx, "db.routine.execute", mustJSON(t, map[string]any{
		"sessionId": roSess,
		"kind":      "procedure",
		"name":      "sp_test",
	}))
	assertFaultCode(t, err, "DB_READ_ONLY")

	// - Non-readOnly prod+safeMode requires confirmation for procedure
	_, err = svc.Handle(ctx, "db.routine.execute", mustJSON(t, map[string]any{
		"sessionId": prodSess,
		"kind":      "procedure",
		"name":      "sp_test",
	}))
	assertFaultCode(t, err, "DB_CONFIRM_REQUIRED")

	// - SQLite procedure returns DB_ENGINE_UNSUPPORTED when confirmed
	_, err = svc.Handle(ctx, "db.routine.execute", mustJSON(t, map[string]any{
		"sessionId": devSess,
		"kind":      "procedure",
		"name":      "sp_test",
		"confirmed": true,
	}))
	assertFaultCode(t, err, "DB_ENGINE_UNSUPPORTED")

	// 5. MaintainObject new actions guardrails
	_, err = svc.Handle(ctx, "db.meta.maintainObject", mustJSON(t, map[string]any{
		"connectionId": roConn.ID,
		"objectKind":   "trigger",
		"objectName":   "trg_kv_ins",
		"action":       "disable_trigger",
	}))
	assertFaultCode(t, err, "DB_READ_ONLY")

	_, err = svc.Handle(ctx, "db.meta.maintainObject", mustJSON(t, map[string]any{
		"connectionId": devConn.ID,
		"objectKind":   "trigger",
		"objectName":   "trg_kv_ins",
		"action":       "disable_trigger",
	}))
	assertFaultCode(t, err, "DB_ENGINE_UNSUPPORTED")
}

// --- In-process Wave R2 Redis RESP2 Loopback Simulator ---

type waveR2RedisGeoPoint struct {
	lon   float64
	lat   float64
	score float64
}

type waveR2RedisStore struct {
	mu          sync.Mutex
	rejsonOn    bool
	strings     map[string][]byte
	hashes      map[string]map[string]string
	lists       map[string][]string
	hlls        map[string]map[string]bool
	geos        map[string]map[string]waveR2RedisGeoPoint
	jsons       map[string]string
	ttlsSec     map[string]int64
	bgsaveCalls int
	aofCalls    int
}

func newWaveR2RedisStore(rejsonOn bool) *waveR2RedisStore {
	return &waveR2RedisStore{
		rejsonOn: rejsonOn,
		strings:  map[string][]byte{},
		hashes:   map[string]map[string]string{},
		lists:    map[string][]string{},
		hlls:     map[string]map[string]bool{},
		geos:     map[string]map[string]waveR2RedisGeoPoint{},
		jsons:    map[string]string{},
		ttlsSec:  map[string]int64{},
	}
}

func (s *waveR2RedisStore) allKeysLocked() []string {
	seen := map[string]bool{}
	for k := range s.strings {
		seen[k] = true
	}
	for k := range s.hashes {
		seen[k] = true
	}
	for k := range s.lists {
		seen[k] = true
	}
	for k := range s.hlls {
		seen[k] = true
	}
	for k := range s.geos {
		seen[k] = true
	}
	for k := range s.jsons {
		seen[k] = true
	}
	out := make([]string, 0, len(seen))
	for k := range seen {
		out = append(out, k)
	}
	slices.Sort(out)
	return out
}

func (s *waveR2RedisStore) keyTypeLocked(k string) string {
	if _, ok := s.strings[k]; ok {
		return "string"
	}
	if _, ok := s.hlls[k]; ok {
		return "string"
	}
	if _, ok := s.hashes[k]; ok {
		return "hash"
	}
	if _, ok := s.lists[k]; ok {
		return "list"
	}
	if _, ok := s.geos[k]; ok {
		return "zset"
	}
	if _, ok := s.jsons[k]; ok {
		return "ReJSON-RL"
	}
	return "none"
}

func (s *waveR2RedisStore) delKeyLocked(k string) int {
	existed := s.keyTypeLocked(k) != "none"
	delete(s.strings, k)
	delete(s.hashes, k)
	delete(s.lists, k)
	delete(s.hlls, k)
	delete(s.geos, k)
	delete(s.jsons, k)
	delete(s.ttlsSec, k)
	if existed {
		return 1
	}
	return 0
}

func startWaveR2RedisServer(t *testing.T, store *waveR2RedisStore) (int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go handleWaveR2RedisConn(conn, store)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port, func() { _ = ln.Close() }
}

func writeRESPBulk(w *bufio.Writer, s string) {
	fmt.Fprintf(w, "$%d\r\n%s\r\n", len(s), s)
}

func readRESPCommand(br *bufio.Reader) ([]string, error) {
	line, err := br.ReadString('\n')
	if err != nil {
		return nil, err
	}
	line = strings.TrimRight(line, "\r\n")
	if !strings.HasPrefix(line, "*") {
		return strings.Fields(line), nil
	}
	n, err := strconv.Atoi(line[1:])
	if err != nil {
		return nil, err
	}
	args := make([]string, 0, n)
	for i := 0; i < n; i++ {
		lenLine, err := br.ReadString('\n')
		if err != nil {
			return nil, err
		}
		lenLine = strings.TrimRight(lenLine, "\r\n")
		sz, err := strconv.Atoi(strings.TrimPrefix(lenLine, "$"))
		if err != nil {
			return nil, err
		}
		buf := make([]byte, sz)
		if _, err := io.ReadFull(br, buf); err != nil {
			return nil, err
		}
		_, _ = br.ReadString('\n')
		args = append(args, string(buf))
	}
	return args, nil
}

func handleWaveR2RedisConn(conn net.Conn, store *waveR2RedisStore) {
	defer conn.Close()
	br := bufio.NewReader(conn)
	bw := bufio.NewWriter(conn)
	for {
		args, err := readRESPCommand(br)
		if err != nil || len(args) == 0 {
			return
		}
		cmd := strings.ToUpper(args[0])
		store.mu.Lock()
		switch cmd {
		case "PING":
			bw.WriteString("+PONG\r\n")
		case "SELECT":
			bw.WriteString("+OK\r\n")
		case "INFO":
			info := fmt.Sprintf("# Server\r\nredis_version:7.2.5\r\n# Keyspace\r\ndb0:keys=%d,expires=0,avg_ttl=0\r\n", len(store.allKeysLocked()))
			writeRESPBulk(bw, info)
		case "CONFIG":
			if len(args) >= 3 && strings.EqualFold(args[1], "GET") && args[2] == "databases" {
				bw.WriteString("*2\r\n")
				writeRESPBulk(bw, "databases")
				writeRESPBulk(bw, "16")
			} else {
				bw.WriteString("*0\r\n")
			}
		case "DBSIZE":
			fmt.Fprintf(bw, ":%d\r\n", len(store.allKeysLocked()))
		case "SCAN":
			pat := "*"
			filterType := ""
			for i := 2; i+1 < len(args); i++ {
				if strings.EqualFold(args[i], "MATCH") {
					pat = args[i+1]
				} else if strings.EqualFold(args[i], "TYPE") {
					filterType = args[i+1]
				}
			}
			var matched []string
			for _, k := range store.allKeysLocked() {
				if pat != "*" && !(strings.HasSuffix(pat, "*") && strings.HasPrefix(k, strings.TrimSuffix(pat, "*"))) && k != pat {
					continue
				}
				if filterType != "" && !strings.EqualFold(store.keyTypeLocked(k), filterType) {
					continue
				}
				matched = append(matched, k)
			}
			bw.WriteString("*2\r\n")
			writeRESPBulk(bw, "0")
			fmt.Fprintf(bw, "*%d\r\n", len(matched))
			for _, k := range matched {
				writeRESPBulk(bw, k)
			}
		case "TYPE":
			kt := store.keyTypeLocked(args[1])
			fmt.Fprintf(bw, "+%s\r\n", kt)
		case "TTL":
			if store.keyTypeLocked(args[1]) == "none" {
				bw.WriteString(":-2\r\n")
			} else if ttl, ok := store.ttlsSec[args[1]]; ok && ttl > 0 {
				fmt.Fprintf(bw, ":%d\r\n", ttl)
			} else {
				bw.WriteString(":-1\r\n")
			}
		case "PTTL":
			if store.keyTypeLocked(args[1]) == "none" {
				bw.WriteString(":-2\r\n")
			} else if ttl, ok := store.ttlsSec[args[1]]; ok && ttl > 0 {
				fmt.Fprintf(bw, ":%d\r\n", ttl*1000)
			} else {
				bw.WriteString(":-1\r\n")
			}
		case "PEXPIRE":
			if len(args) >= 3 {
				if ms, pErr := strconv.ParseInt(args[2], 10, 64); pErr == nil && ms > 0 {
					store.ttlsSec[args[1]] = max(ms/1000, int64(1))
				}
			}
			bw.WriteString(":1\r\n")
		case "EXPIRE":
			if len(args) >= 3 {
				if sec, pErr := strconv.ParseInt(args[2], 10, 64); pErr == nil && sec > 0 {
					store.ttlsSec[args[1]] = sec
				}
			}
			bw.WriteString(":1\r\n")
		case "EXISTS":
			if store.keyTypeLocked(args[1]) != "none" {
				bw.WriteString(":1\r\n")
			} else {
				bw.WriteString(":0\r\n")
			}
		case "DEL":
			cnt := 0
			for _, k := range args[1:] {
				cnt += store.delKeyLocked(k)
			}
			fmt.Fprintf(bw, ":%d\r\n", cnt)
		case "OBJECT":
			writeRESPBulk(bw, "raw")
		case "MEMORY":
			k := args[2]
			sz := int64(64 + len(k))
			if v, ok := store.strings[k]; ok {
				sz += int64(len(v))
			} else if h, ok := store.hashes[k]; ok {
				sz += int64(len(h) * 128)
			} else if j, ok := store.jsons[k]; ok {
				sz += int64(len(j) * 2)
			} else if _, ok := store.hlls[k]; ok {
				sz = 12304
			} else if g, ok := store.geos[k]; ok {
				sz += int64(len(g) * 96)
			}
			fmt.Fprintf(bw, ":%d\r\n", sz)
		case "GET":
			if v, ok := store.strings[args[1]]; ok {
				writeRESPBulk(bw, string(v))
			} else if _, ok := store.hlls[args[1]]; ok {
				// 16-byte HYLL header so GetKey detects HyperLogLog natively!
				hdr := append([]byte("HYLL"), make([]byte, 12)...)
				writeRESPBulk(bw, string(hdr))
			} else {
				bw.WriteString("$-1\r\n")
			}
		case "SET":
			store.delKeyLocked(args[1])
			store.strings[args[1]] = []byte(args[2])
			bw.WriteString("+OK\r\n")
		case "SETBIT":
			off, _ := strconv.Atoi(args[2])
			bitVal, _ := strconv.Atoi(args[3])
			byteIdx := off / 8
			bitPos := uint(7 - (off % 8))
			cur := store.strings[args[1]]
			if len(cur) <= byteIdx {
				grown := make([]byte, byteIdx+1)
				copy(grown, cur)
				cur = grown
			}
			if bitVal == 1 {
				cur[byteIdx] |= 1 << bitPos
			} else {
				cur[byteIdx] &^= 1 << bitPos
			}
			store.strings[args[1]] = cur
			bw.WriteString(":0\r\n")
		case "BITCOUNT":
			var cnt int64
			for _, b := range store.strings[args[1]] {
				for i := 0; i < 8; i++ {
					if b&(1<<uint(i)) != 0 {
						cnt++
					}
				}
			}
			fmt.Fprintf(bw, ":%d\r\n", cnt)
		case "PFADD":
			if store.hlls[args[1]] == nil {
				store.hlls[args[1]] = map[string]bool{}
			}
			for _, m := range args[2:] {
				store.hlls[args[1]][m] = true
			}
			bw.WriteString(":1\r\n")
		case "PFCOUNT":
			fmt.Fprintf(bw, ":%d\r\n", len(store.hlls[args[1]]))
		case "GEOADD":
			if store.geos[args[1]] == nil {
				store.geos[args[1]] = map[string]waveR2RedisGeoPoint{}
			}
			lon, _ := strconv.ParseFloat(args[2], 64)
			lat, _ := strconv.ParseFloat(args[3], 64)
			member := args[4]
			// Authentic 52-bit Redis geohash integer range (~4.06e15)
			store.geos[args[1]][member] = waveR2RedisGeoPoint{lon: lon, lat: lat, score: 4069885555089566}
			bw.WriteString(":1\r\n")
		case "ZCARD":
			fmt.Fprintf(bw, ":%d\r\n", len(store.geos[args[1]]))
		case "ZSCAN":
			g := store.geos[args[1]]
			var names []string
			for m := range g {
				names = append(names, m)
			}
			slices.Sort(names)
			bw.WriteString("*2\r\n")
			writeRESPBulk(bw, "0")
			fmt.Fprintf(bw, "*%d\r\n", len(names)*2)
			for _, m := range names {
				writeRESPBulk(bw, m)
				writeRESPBulk(bw, strconv.FormatFloat(g[m].score, 'f', 0, 64))
			}
		case "ZRANGE":
			g := store.geos[args[1]]
			var names []string
			for m := range g {
				names = append(names, m)
			}
			slices.Sort(names)
			withScores := len(args) >= 5 && strings.EqualFold(args[4], "WITHSCORES")
			if withScores {
				fmt.Fprintf(bw, "*%d\r\n", len(names)*2)
				for _, m := range names {
					writeRESPBulk(bw, m)
					writeRESPBulk(bw, strconv.FormatFloat(g[m].score, 'f', 0, 64))
				}
			} else {
				fmt.Fprintf(bw, "*%d\r\n", len(names))
				for _, m := range names {
					writeRESPBulk(bw, m)
				}
			}
		case "ZREM":
			removed := 0
			if g, ok := store.geos[args[1]]; ok {
				for _, m := range args[2:] {
					if _, ex := g[m]; ex {
						delete(g, m)
						removed++
					}
				}
				if len(g) == 0 {
					delete(store.geos, args[1])
				}
			}
			fmt.Fprintf(bw, ":%d\r\n", removed)
		case "GEOPOS":
			g := store.geos[args[1]]
			fmt.Fprintf(bw, "*%d\r\n", len(args)-2)
			for _, m := range args[2:] {
				if pt, ok := g[m]; ok {
					bw.WriteString("*2\r\n")
					writeRESPBulk(bw, strconv.FormatFloat(pt.lon, 'f', 6, 64))
					writeRESPBulk(bw, strconv.FormatFloat(pt.lat, 'f', 6, 64))
				} else {
					bw.WriteString("*-1\r\n")
				}
			}
		case "GEOHASH":
			g := store.geos[args[1]]
			fmt.Fprintf(bw, "*%d\r\n", len(args)-2)
			for _, m := range args[2:] {
				if _, ok := g[m]; ok {
					writeRESPBulk(bw, "wx4g0b7xrt0")
				} else {
					bw.WriteString("$-1\r\n")
				}
			}
		case "HSET":
			if store.hashes[args[1]] == nil {
				store.hashes[args[1]] = map[string]string{}
			}
			for i := 2; i+1 < len(args); i += 2 {
				store.hashes[args[1]][args[i]] = args[i+1]
			}
			bw.WriteString(":1\r\n")
		case "HGETALL":
			h := store.hashes[args[1]]
			var fs []string
			for f := range h {
				fs = append(fs, f)
			}
			slices.Sort(fs)
			fmt.Fprintf(bw, "*%d\r\n", len(fs)*2)
			for _, f := range fs {
				writeRESPBulk(bw, f)
				writeRESPBulk(bw, h[f])
			}
		case "RPUSH":
			store.lists[args[1]] = append(store.lists[args[1]], args[2:]...)
			fmt.Fprintf(bw, ":%d\r\n", len(store.lists[args[1]]))
		case "LRANGE":
			items := store.lists[args[1]]
			fmt.Fprintf(bw, "*%d\r\n", len(items))
			for _, it := range items {
				writeRESPBulk(bw, it)
			}
		case "JSON.SET":
			if !store.rejsonOn {
				bw.WriteString("-ERR unknown command 'JSON.SET'\r\n")
			} else {
				store.jsons[args[1]] = args[3]
				bw.WriteString("+OK\r\n")
			}
		case "JSON.GET":
			if !store.rejsonOn {
				bw.WriteString("-ERR unknown command 'JSON.GET'\r\n")
			} else if v, ok := store.jsons[args[1]]; ok {
				writeRESPBulk(bw, v)
			} else {
				bw.WriteString("$-1\r\n")
			}
		case "JSON.DEL":
			if !store.rejsonOn {
				bw.WriteString("-ERR unknown command 'JSON.DEL'\r\n")
			} else {
				delete(store.jsons, args[1])
				bw.WriteString(":1\r\n")
			}
		case "BGSAVE":
			store.bgsaveCalls++
			bw.WriteString("+Background saving started\r\n")
		case "BGREWRITEAOF":
			store.aofCalls++
			bw.WriteString("+Background append only file rewriting started\r\n")
		case "DUMP":
			// Force typed fallback path in KeySync tests
			bw.WriteString("-ERR unknown command 'DUMP'\r\n")
		default:
			fmt.Fprintf(bw, "-ERR unknown command '%s'\r\n", cmd)
		}
		store.mu.Unlock()
		if err := bw.Flush(); err != nil {
			return
		}
	}
}

func TestWaveR2RedisAdvancedTypesMemorySnapshotAndKeySync(t *testing.T) {
	ctx := context.Background()
	svc, _, _, workDir := setupP3Service(t)

	storeA := newWaveR2RedisStore(true)
	storeA.strings["session:u1"] = []byte("alice")
	storeA.ttlsSec["session:u1"] = 600
	storeA.strings["shared:same"] = []byte("v1")
	storeA.strings["shared:diff"] = []byte("from-A")
	storeA.hashes["user:profile"] = map[string]string{"name": "Alice", "role": "admin"}
	portA, stopA := startWaveR2RedisServer(t, storeA)
	defer stopA()

	storeB := newWaveR2RedisStore(false) // ReJSON intentionally disabled on B
	storeB.strings["shared:same"] = []byte("v1")
	storeB.strings["shared:diff"] = []byte("from-B")
	storeB.strings["only:target"] = []byte("stay")
	portB, stopB := startWaveR2RedisServer(t, storeB)
	defer stopB()

	saveRedisConn := func(name string, port int, readOnly bool) ConnectionView {
		raw, err := svc.Handle(ctx, "db.connection.save", mustJSON(t, map[string]any{
			"connection": map[string]any{
				"name":          name,
				"engine":        "redis",
				"host":          "127.0.0.1",
				"port":          port,
				"readOnly":      readOnly,
				"transportMode": "direct",
				"tlsMode":       "disabled",
				"authMode":      "none",
			},
		}))
		if err != nil {
			t.Fatal(err)
		}
		return decodeAs[ConnectionView](t, raw)
	}
	connA := saveRedisConn("Redis A", portA, false)
	connARO := saveRedisConn("Redis A RO", portA, true)
	connB := saveRedisConn("Redis B", portB, false)
	connBRO := saveRedisConn("Redis B RO", portB, true)

	openSess := func(connID string) string {
		raw, err := svc.Handle(ctx, "db.session.open", mustJSON(t, map[string]any{"connectionId": connID}))
		if err != nil {
			t.Fatal(err)
		}
		return decodeAs[session.SessionSummary](t, raw).SessionID
	}
	sessA := openSess(connA.ID)
	sessARO := openSess(connARO.ID)
	sessB := openSess(connB.ID)

	// 1. Advanced types: bitmap (bit_set), hll (hll_add), geo (geo_add/geo_rem), json (json_set/json_del)
	bitRaw, err := svc.Handle(ctx, "db.redis.mutateKey", mustJSON(t, map[string]any{
		"sessionId": sessA, "key": "active:20261216", "action": "bit_set", "bitOffset": 7, "bitValue": 1,
	}))
	if err != nil {
		t.Fatalf("bit_set failed: %v", err)
	}
	bitRes := decodeAs[struct {
		OK  bool                  `json:"ok"`
		Key *driver.RedisKeyValue `json:"key"`
	}](t, bitRaw)
	if !bitRes.OK || bitRes.Key == nil || bitRes.Key.Type != "bitmap" || bitRes.Key.BitCount == nil || *bitRes.Key.BitCount != 1 || len(bitRes.Key.BitSamples) != 1 || bitRes.Key.BitSamples[0].Offset != 7 {
		t.Fatalf("unexpected bitmap mutate result: %+v", bitRes.Key)
	}

	hllRaw, err := svc.Handle(ctx, "db.redis.mutateKey", mustJSON(t, map[string]any{
		"sessionId": sessA, "key": "uv:daily", "action": "hll_add", "members": []string{"u1", "u2", "u3"},
	}))
	if err != nil {
		t.Fatalf("hll_add failed: %v", err)
	}
	hllKey := decodeAs[struct {
		Key *driver.RedisKeyValue `json:"key"`
	}](t, hllRaw).Key
	if hllKey == nil || hllKey.Type != "hll" || hllKey.HLLCount == nil || *hllKey.HLLCount != 3 {
		t.Fatalf("unexpected hll mutate result: %+v", hllKey)
	}

	geoRaw, err := svc.Handle(ctx, "db.redis.mutateKey", mustJSON(t, map[string]any{
		"sessionId": sessA, "key": "cities:cn", "action": "geo_add", "value": "beijing", "longitude": 116.4074, "latitude": 39.9042,
	}))
	if err != nil {
		t.Fatalf("geo_add failed: %v", err)
	}
	geoKey := decodeAs[struct {
		Key *driver.RedisKeyValue `json:"key"`
	}](t, geoRaw).Key
	if geoKey == nil || geoKey.Type != "geo" || len(geoKey.GeoMembers) != 1 || geoKey.GeoMembers[0].Member != "beijing" {
		t.Fatalf("unexpected geo mutate result: %+v", geoKey)
	}

	jsonRaw, err := svc.Handle(ctx, "db.redis.mutateKey", mustJSON(t, map[string]any{
		"sessionId": sessA, "key": "doc:1", "action": "json_set", "jsonPath": "$", "value": `{"hello":"world"}`,
	}))
	if err != nil {
		t.Fatalf("json_set failed: %v", err)
	}
	jsonKey := decodeAs[struct {
		Key *driver.RedisKeyValue `json:"key"`
	}](t, jsonRaw).Key
	if jsonKey == nil || jsonKey.Type != "json" || jsonKey.JSONValue != `{"hello":"world"}` {
		t.Fatalf("unexpected json mutate result: %+v", jsonKey)
	}

	// Verify scanKeys maps logical types bitmap/hll/geo/json to native Redis SCAN TYPE filters
	for _, tc := range []struct {
		filterType string
		wantKey    string
	}{
		{"bitmap", "active:20261216"},
		{"hll", "uv:daily"},
		{"geo", "cities:cn"},
		{"json", "doc:1"},
	} {
		scanRaw, sErr := svc.Handle(ctx, "db.redis.scanKeys", mustJSON(t, map[string]any{
			"sessionId": sessA, "pattern": "*", "keyType": tc.filterType, "count": 50, "includeMeta": true,
		}))
		if sErr != nil {
			t.Fatalf("scanKeys(type=%s) failed: %v", tc.filterType, sErr)
		}
		scanRes := decodeAs[driver.RedisScanResult](t, scanRaw)
		found := false
		for _, k := range scanRes.Keys {
			if k.Key == tc.wantKey {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("scanKeys(type=%s) did not return expected key %q; got %+v", tc.filterType, tc.wantKey, scanRes.Keys)
		}
	}

	if _, err := svc.Handle(ctx, "db.redis.mutateKey", mustJSON(t, map[string]any{
		"sessionId": sessA, "key": "cities:cn", "action": "geo_rem", "members": []string{"beijing"},
	})); err != nil {
		t.Fatalf("geo_rem failed: %v", err)
	}

	// ReJSON-disabled server returns DB_ENGINE_UNSUPPORTED
	_, err = svc.Handle(ctx, "db.redis.mutateKey", mustJSON(t, map[string]any{
		"sessionId": sessB, "key": "doc:1", "action": "json_set", "value": `{"x":1}`,
	}))
	assertFaultCode(t, err, "DB_ENGINE_UNSUPPORTED")

	// 2. db.redis.memoryAnalyze
	memRaw, err := svc.Handle(ctx, "db.redis.memoryAnalyze", mustJSON(t, map[string]any{
		"sessionId": sessA, "pattern": "*", "maxKeys": 100, "topN": 5,
	}))
	if err != nil {
		t.Fatalf("memoryAnalyze failed: %v", err)
	}
	memRes := decodeAs[driver.RedisMemoryAnalyzeResult](t, memRaw)
	if memRes.ScannedKeys < 6 || memRes.TotalBytes <= 0 || len(memRes.ByPrefix) == 0 || len(memRes.TopKeys) == 0 {
		t.Fatalf("unexpected memoryAnalyze result: %+v", memRes)
	}

	// 3. db.redis.snapshot: bgsave / bgrewriteaof guardrails + export_resp + import_resp
	_, err = svc.Handle(ctx, "db.redis.snapshot", mustJSON(t, map[string]any{
		"sessionId": sessA, "action": "bgsave",
	}))
	assertFaultCode(t, err, "DB_CONFIRM_REQUIRED")

	_, err = svc.Handle(ctx, "db.redis.snapshot", mustJSON(t, map[string]any{
		"sessionId": sessARO, "action": "bgsave", "confirmed": true,
	}))
	assertFaultCode(t, err, "DB_READ_ONLY")

	bgRaw, err := svc.Handle(ctx, "db.redis.snapshot", mustJSON(t, map[string]any{
		"sessionId": sessA, "action": "bgsave", "confirmed": true,
	}))
	if err != nil || decodeAs[driver.RedisSnapshotResult](t, bgRaw).Action != "bgsave" {
		t.Fatalf("bgsave failed: %v", err)
	}

	aofRaw, err := svc.Handle(ctx, "db.redis.snapshot", mustJSON(t, map[string]any{
		"sessionId": sessA, "action": "bgrewriteaof", "confirmed": true,
	}))
	if err != nil || decodeAs[driver.RedisSnapshotResult](t, aofRaw).Action != "bgrewriteaof" {
		t.Fatalf("bgrewriteaof failed: %v", err)
	}

	// Export session:* & user:* from A, then import into B
	snapFile := filepath.Join(workDir, "redis_a.resp")
	expRaw, err := svc.Handle(ctx, "db.redis.snapshot", mustJSON(t, map[string]any{
		"sessionId":   sessA,
		"action":      "export_resp",
		"pattern":     "session:*",
		"outputToken": snapFile,
	}))
	if err != nil {
		t.Fatalf("export_resp failed: %v", err)
	}
	expRes := decodeAs[driver.RedisSnapshotResult](t, expRaw)
	if expRes.KeyCount == nil || *expRes.KeyCount != 1 || expRes.BytesProcessed == nil || *expRes.BytesProcessed == 0 {
		t.Fatalf("unexpected export_resp result: %+v", expRes)
	}

	impRaw, err := svc.Handle(ctx, "db.redis.snapshot", mustJSON(t, map[string]any{
		"sessionId":       sessB,
		"action":          "import_resp",
		"fileToken":       snapFile,
		"replaceExisting": true,
		"confirmed":       true,
	}))
	if err != nil {
		t.Fatalf("import_resp failed: %v", err)
	}
	impRes := decodeAs[driver.RedisSnapshotResult](t, impRaw)
	if impRes.KeyCount == nil || *impRes.KeyCount != 1 {
		t.Fatalf("unexpected import_resp result: %+v", impRes)
	}
	storeB.mu.Lock()
	importedVal := string(storeB.strings["session:u1"])
	importedTTL := storeB.ttlsSec["session:u1"]
	storeB.mu.Unlock()
	if importedVal != "alice" || importedTTL <= 0 {
		t.Fatalf("expected imported session:u1='alice' with TTL>0 in storeB, got val=%q ttl=%d", importedVal, importedTTL)
	}

	// Malicious RESP file containing FLUSHALL must be blocked
	badResp := filepath.Join(workDir, "malicious.resp")
	if err := os.WriteFile(badResp, driver.EncodeRESPCommand("FLUSHALL"), 0600); err != nil {
		t.Fatal(err)
	}
	_, err = svc.Handle(ctx, "db.redis.snapshot", mustJSON(t, map[string]any{
		"sessionId": sessB, "action": "import_resp", "fileToken": badResp, "confirmed": true,
	}))
	assertFaultCode(t, err, "DB_REDIS_COMMAND_BLOCKED")

	// 4. db.redis.keySync: diff + transfer + guardrails
	diffRaw, err := svc.Handle(ctx, "db.redis.keySync", mustJSON(t, map[string]any{
		"sourceConnectionId": connA.ID,
		"targetConnectionId": connB.ID,
		"action":             "diff",
		"pattern":            "shared:*",
	}))
	if err != nil {
		t.Fatalf("keySync diff failed: %v", err)
	}
	diffRes := decodeAs[driver.RedisKeySyncResult](t, diffRaw)
	if diffRes.Stats.Same != 1 || diffRes.Stats.Different != 1 {
		t.Fatalf("unexpected keySync diff stats: %+v items=%+v", diffRes.Stats, diffRes.Items)
	}

	// Transfer guardrails: unconfirmed -> DB_CONFIRM_REQUIRED, readOnly target -> DB_READ_ONLY
	_, err = svc.Handle(ctx, "db.redis.keySync", mustJSON(t, map[string]any{
		"sourceConnectionId": connA.ID, "targetConnectionId": connB.ID, "action": "transfer", "pattern": "shared:*",
	}))
	assertFaultCode(t, err, "DB_CONFIRM_REQUIRED")

	_, err = svc.Handle(ctx, "db.redis.keySync", mustJSON(t, map[string]any{
		"sourceConnectionId": connA.ID, "targetConnectionId": connBRO.ID, "action": "transfer", "pattern": "shared:*", "confirmed": true,
	}))
	assertFaultCode(t, err, "DB_READ_ONLY")

	// Transfer with replaceExisting=true overwrites shared:diff and skips shared:same
	trRaw, err := svc.Handle(ctx, "db.redis.keySync", mustJSON(t, map[string]any{
		"sourceConnectionId": connA.ID,
		"targetConnectionId": connB.ID,
		"action":             "transfer",
		"keys":               []string{"shared:same", "shared:diff", "user:profile"},
		"replaceExisting":    true,
		"preserveTtl":        true,
		"confirmed":          true,
	}))
	if err != nil {
		t.Fatalf("keySync transfer failed: %v", err)
	}
	trRes := decodeAs[driver.RedisKeySyncResult](t, trRaw)
	if trRes.Transferred == nil || *trRes.Transferred != 2 || trRes.Skipped == nil || *trRes.Skipped != 1 {
		t.Fatalf("unexpected keySync transfer counts: %+v", trRes)
	}
	storeB.mu.Lock()
	gotDiff := string(storeB.strings["shared:diff"])
	gotHashRole := storeB.hashes["user:profile"]["role"]
	storeB.mu.Unlock()
	if gotDiff != "from-A" || gotHashRole != "admin" {
		t.Fatalf("expected synced values in storeB, got diff=%q hashRole=%q", gotDiff, gotHashRole)
	}
}
