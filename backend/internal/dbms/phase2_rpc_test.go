package dbms

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func callRPC(t *testing.T, svc *Service, method string, params any) (any, error) {
	t.Helper()
	raw, err := json.Marshal(params)
	if err != nil {
		t.Fatal(err)
	}
	return svc.Handle(context.Background(), method, raw)
}

func TestPhase2ProfileBackupInspectMaintainAndDependenciesRPCs(t *testing.T) {
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	svc, err := New(st, nil, dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	// Create a local SQLite connection via db.connection.save
	dbFile := filepath.Join(workDir, "rpc_test.sqlite")
	savedAny, err := callRPC(t, svc, "db.connection.save", map[string]any{
		"connection": map[string]any{
			"name":          "Local SQLite",
			"engine":        "sqlite",
			"fileToken":     dbFile,
			"transportMode": "direct",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	connView := savedAny.(ConnectionView)

	// Open session & create parent/child tables + view
	sessAny, err := callRPC(t, svc, "db.session.open", map[string]any{
		"connectionId": connView.ID,
	})
	if err != nil {
		t.Fatal(err)
	}
	sessBytes, _ := json.Marshal(sessAny)
	var sessMap map[string]any
	_ = json.Unmarshal(sessBytes, &sessMap)
	sessID := sessMap["sessionId"].(string)

	for _, ddl := range []string{
		`CREATE TABLE customers (id INTEGER PRIMARY KEY, name TEXT)`,
		`CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id))`,
		`CREATE VIEW v_orders AS SELECT o.id, c.name FROM orders o JOIN customers c ON c.id = o.customer_id`,
	} {
		if _, err := callRPC(t, svc, "db.meta.applyDDL", map[string]any{
			"connectionId": connView.ID,
			"sessionId":    sessID,
			"confirmed":    true,
			"spec":         map[string]any{"action": "raw_ddl", "sql": ddl},
		}); err != nil {
			t.Fatal(err)
		}
	}

	// 1. db.meta.maintainObject & db.meta.dependencies
	maintRes, err := callRPC(t, svc, "db.meta.maintainObject", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    sessID,
		"objectKind":   "table",
		"objectName":   "orders",
		"action":       "analyze",
	})
	if err != nil {
		t.Fatalf("db.meta.maintainObject failed: %v", err)
	}
	if !strings.Contains(toJSONStr(maintRes), `"ok":true`) {
		t.Fatalf("unexpected maintainObject response: %+v", maintRes)
	}

	// Read-only session blocks mutating maintainObject (vacuum) but permits check
	roSessAny, err := callRPC(t, svc, "db.session.open", map[string]any{
		"connectionId": connView.ID,
		"readOnly":     true,
	})
	if err != nil {
		t.Fatal(err)
	}
	var roMap map[string]any
	_ = json.Unmarshal([]byte(toJSONStr(roSessAny)), &roMap)
	roSessID := roMap["sessionId"].(string)

	_, err = callRPC(t, svc, "db.meta.maintainObject", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    roSessID,
		"objectKind":   "table",
		"objectName":   "orders",
		"action":       "vacuum",
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY on readOnly vacuum, got %v", err)
	}
	if _, err := callRPC(t, svc, "db.meta.maintainObject", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    roSessID,
		"objectKind":   "table",
		"objectName":   "orders",
		"action":       "check",
	}); err != nil {
		t.Fatalf("expected check allowed in readOnly mode, got %v", err)
	}

	depsRes, err := callRPC(t, svc, "db.meta.dependencies", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    sessID,
		"objectKind":   "table",
		"objectName":   "orders",
	})
	if err != nil {
		t.Fatal(err)
	}
	depsJSON := toJSONStr(depsRes)
	if !strings.Contains(depsJSON, `"customers"`) || !strings.Contains(depsJSON, `"v_orders"`) {
		t.Fatalf("unexpected dependencies response: %s", depsJSON)
	}

	// 2. db.import.inspectFile
	csvPath := filepath.Join(workDir, "sample.csv")
	if err := os.WriteFile(csvPath, []byte("id,title\n1001,示例商品\n1002,测试订单\n"), 0600); err != nil {
		t.Fatal(err)
	}
	inspRes, err := callRPC(t, svc, "db.import.inspectFile", map[string]any{
		"fileToken": csvPath,
		"format":    "csv",
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(toJSONStr(inspRes), `"inferredType":"int"`) || !strings.Contains(toJSONStr(inspRes), `"totalSampled":2`) {
		t.Fatalf("unexpected inspectFile response: %s", toJSONStr(inspRes))
	}

	// 3. db.profile.{save,list,delete} + DB_PROFILE_CONFLICT
	pSaveAny, err := callRPC(t, svc, "db.profile.save", map[string]any{
		"profile": map[string]any{
			"kind":         "import",
			"name":         "订单每日导入",
			"sourceConnId": connView.ID,
			"specJson":     `{"format":"csv","writeMode":"upsert"}`,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	var pSaveMap struct {
		Profile state.DbProfile `json:"profile"`
	}
	_ = json.Unmarshal([]byte(toJSONStr(pSaveAny)), &pSaveMap)
	if pSaveMap.Profile.ID == "" {
		t.Fatalf("expected profile id, got %+v", pSaveMap)
	}

	// Duplicate name in same kind -> DB_PROFILE_CONFLICT
	_, err = callRPC(t, svc, "db.profile.save", map[string]any{
		"profile": map[string]any{
			"kind":     "import",
			"name":     "订单每日导入",
			"specJson": `{}`,
		},
	})
	if !errors.As(err, &fault) || fault.Code != "DB_PROFILE_CONFLICT" {
		t.Fatalf("expected DB_PROFILE_CONFLICT, got %v", err)
	}

	pListAny, err := callRPC(t, svc, "db.profile.list", map[string]any{"kind": "import"})
	if err != nil || !strings.Contains(toJSONStr(pListAny), pSaveMap.Profile.ID) {
		t.Fatalf("unexpected profile.list: %v err=%v", pListAny, err)
	}
	pDelAny, err := callRPC(t, svc, "db.profile.delete", map[string]any{"id": pSaveMap.Profile.ID})
	if err != nil || !strings.Contains(toJSONStr(pDelAny), `"deleted":true`) {
		t.Fatalf("unexpected profile.delete: %v err=%v", pDelAny, err)
	}

	// 4. db.backup.{list,delete} + strict managed-dir EvalSymlinks boundary check!
	managedDir := filepath.Join(dataDir, "db-backups", connView.ID)
	if err := os.MkdirAll(managedDir, 0700); err != nil {
		t.Fatal(err)
	}
	managedFile := filepath.Join(managedDir, "snap1.sql")
	if err := os.WriteFile(managedFile, []byte("-- backup"), 0600); err != nil {
		t.Fatal(err)
	}
	outsideFile := filepath.Join(workDir, "do_not_delete.sql")
	if err := os.WriteFile(outsideFile, []byte("-- precious"), 0600); err != nil {
		t.Fatal(err)
	}
	symlinkInManaged := filepath.Join(managedDir, "sneaky_link.sql")
	_ = os.Symlink(outsideFile, symlinkInManaged)

	recManaged, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: connView.ID, Format: "sql", StoragePath: managedFile, SizeBytes: 9,
	})
	if err != nil {
		t.Fatal(err)
	}
	recOutside, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: connView.ID, Format: "sql", StoragePath: outsideFile, SizeBytes: 11,
	})
	if err != nil {
		t.Fatal(err)
	}
	recSymlink, err := st.SaveDbBackup(context.Background(), state.DbBackupRecord{
		ConnectionID: connView.ID, Format: "sql", StoragePath: symlinkInManaged, SizeBytes: 11,
	})
	if err != nil {
		t.Fatal(err)
	}

	bkListAny, err := callRPC(t, svc, "db.backup.list", map[string]any{"connectionId": connView.ID})
	if err != nil || !strings.Contains(toJSONStr(bkListAny), recManaged.ID) {
		t.Fatalf("unexpected backup.list: %v err=%v", bkListAny, err)
	}

	// Deleting outsideFile or symlink escape with deleteFile:true MUST be refused and outsideFile MUST survive!
	for _, blockedID := range []string{recOutside.ID, recSymlink.ID} {
		_, err = callRPC(t, svc, "db.backup.delete", map[string]any{"id": blockedID, "deleteFile": true})
		if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
			t.Fatalf("expected BAD_PARAMS blocking external/symlink deleteFile for %s, got %v", blockedID, err)
		}
	}
	if _, err := os.Stat(outsideFile); err != nil {
		t.Fatalf("outsideFile was improperly deleted: %v", err)
	}

	// Deleting managedFile with deleteFile:true MUST succeed and remove managedFile!
	bkDelAny, err := callRPC(t, svc, "db.backup.delete", map[string]any{"id": recManaged.ID, "deleteFile": true})
	if err != nil || !strings.Contains(toJSONStr(bkDelAny), `"deleted":true`) {
		t.Fatalf("expected managed backup delete ok, got %v err=%v", bkDelAny, err)
	}
	if _, err := os.Stat(managedFile); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("expected managedFile removed, stat err=%v", err)
	}

	// 5. Non-Mongo session rejects db.mongo.find cleanly
	_, err = callRPC(t, svc, "db.mongo.find", map[string]any{
		"sessionId":  sessID,
		"database":   "db1",
		"collection": "col1",
	})
	if !errors.As(err, &fault) || fault.Code != "DB_ENGINE_UNSUPPORTED" {
		t.Fatalf("expected DB_ENGINE_UNSUPPORTED on sqlite calling db.mongo.find, got %v", err)
	}

	// 6. applyDDL failure mid-sequence (explicit PRAGMA foreign_keys=OFF + BEGIN TRANSACTION) must ROLLBACK & restore foreign_keys=ON
	_, err = callRPC(t, svc, "db.meta.applyDDL", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    sessID,
		"confirmed":    true,
		"spec": map[string]any{
			"action": "raw_ddl",
			"sql":    "PRAGMA foreign_keys = OFF; BEGIN TRANSACTION; DROP TABLE orders; CREATE TABLE broken SYNTAX_ERROR_HERE;",
		},
	})
	if err == nil {
		t.Fatal("expected broken multi-statement DDL to fail")
	}

	// Session must NOT be stuck inTransaction=true!
	listSessAny, err := callRPC(t, svc, "db.session.list", map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(toJSONStr(listSessAny), `"inTransaction":true`) {
		t.Fatalf("expected applyDDL failure to rollback transaction cleanly, got sessions: %s", toJSONStr(listSessAny))
	}
	// orders table must still exist (DROP TABLE rolled back!)
	if _, err := callRPC(t, svc, "db.meta.inspectObject", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    sessID,
		"kind":         "table",
		"name":         "orders",
	}); err != nil {
		t.Fatalf("expected orders table preserved after rolled-back DDL: %v", err)
	}
	// PRAGMA foreign_keys must be restored to 1 (ON)!
	sessObj, err := svc.sessions.Get(sessID)
	if err != nil {
		t.Fatal(err)
	}
	fkStream, err := sessObj.Conn.Query(context.Background(), "PRAGMA foreign_keys")
	if err != nil {
		t.Fatal(err)
	}
	if !fkStream.Next() {
		_ = fkStream.Close()
		t.Fatal("expected PRAGMA foreign_keys row")
	}
	fkRow, _ := fkStream.ScanRow(nil)
	_ = fkStream.Close()
	if len(fkRow) == 0 || fkRow[0] != int64(1) {
		t.Fatalf("expected PRAGMA foreign_keys restored to 1 after applyDDL failure, got %+v", fkRow)
	}

	// 7. Auto-wrapped multi-statement DDL (alter_view: DROP VIEW + broken CREATE VIEW) must roll back DROP VIEW so v_orders survives!
	_, err = callRPC(t, svc, "db.meta.applyDDL", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    sessID,
		"confirmed":    true,
		"spec": map[string]any{
			"action":     "alter_view",
			"objectName": "v_orders",
			"view": map[string]any{
				"name":     "v_orders",
				"querySql": "SELECT INVALID FROM (SYNTAX ERROR",
			},
		},
	})
	if err == nil {
		t.Fatal("expected broken alter_view to fail")
	}
	vInsp, err := callRPC(t, svc, "db.meta.inspectObject", map[string]any{
		"connectionId": connView.ID,
		"sessionId":    sessID,
		"kind":         "view",
		"name":         "v_orders",
	})
	if err != nil || !strings.Contains(toJSONStr(vInsp), `"querySql"`) {
		t.Fatalf("expected original v_orders preserved after failed alter_view and populated View.QuerySQL, got %v err=%v", vInsp, err)
	}
}

// --- Mock SFTP filesystem for db.sqlite.remoteSync E2E tests ---

type mockSFTPFS struct {
	rootDir string
}

func (m *mockSFTPFS) mapPath(p string) string {
	clean := strings.TrimPrefix(filepath.Clean(p), "/")
	return filepath.Join(m.rootDir, clean)
}

func (m *mockSFTPFS) Stat(p string) (os.FileInfo, error) { return os.Stat(m.mapPath(p)) }
func (m *mockSFTPFS) Open(p string) (io.ReadCloser, error) {
	return os.Open(m.mapPath(p))
}
func (m *mockSFTPFS) Create(p string) (io.WriteCloser, error) {
	full := m.mapPath(p)
	if err := os.MkdirAll(filepath.Dir(full), 0700); err != nil {
		return nil, err
	}
	return os.Create(full)
}
func (m *mockSFTPFS) Rename(oldPath, newPath string) error {
	return os.Rename(m.mapPath(oldPath), m.mapPath(newPath))
}
func (m *mockSFTPFS) Remove(p string) error { return os.Remove(m.mapPath(p)) }
func (m *mockSFTPFS) Close() error          { return nil }

func TestRemoteSQLiteSyncPullPushConflictAndReadOnly(t *testing.T) {
	dataDir := t.TempDir()
	remoteRoot := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	svc, err := New(st, nil, dataDir, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	mockFS := &mockSFTPFS{rootDir: remoteRoot}
	svc.sftpOpener = func(_ context.Context, _ state.Host) (remoteSFTPFS, error) {
		return mockFS, nil
	}

	// Seed a real SQLite file on mock remote host at /var/lib/demo/app.db
	remoteRel := "/var/lib/demo/app.db"
	remoteReal := mockFS.mapPath(remoteRel)
	if err := os.MkdirAll(filepath.Dir(remoteReal), 0700); err != nil {
		t.Fatal(err)
	}
	// Seed SQLite content via local helper DB then close cleanly
	seedConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name: "seed", Engine: "sqlite", FilePath: remoteReal, TransportMode: "direct", TlsMode: "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	seedSessAny, err := callRPC(t, svc, "db.session.open", map[string]any{"connectionId": seedConn.ID})
	if err != nil {
		t.Fatal(err)
	}
	var seedSessMap map[string]any
	_ = json.Unmarshal([]byte(toJSONStr(seedSessAny)), &seedSessMap)
	seedSessID := seedSessMap["sessionId"].(string)
	_, err = callRPC(t, svc, "db.meta.applyDDL", map[string]any{
		"connectionId": seedConn.ID,
		"sessionId":    seedSessID,
		"confirmed":    true,
		"spec":         map[string]any{"action": "raw_ddl", "sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT); INSERT INTO notes VALUES (1, 'from-remote');"},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = callRPC(t, svc, "db.session.close", map[string]any{"sessionId": seedSessID})
	_, _ = callRPC(t, svc, "db.connection.delete", map[string]any{"id": seedConn.ID})

	// Add simulated remote -wal sidecar to verify WAL detection
	if err := os.WriteFile(remoteReal+"-wal", []byte("active-wal-bytes"), 0600); err != nil {
		t.Fatal(err)
	}

	host, err := st.SaveHost(context.Background(), state.Host{
		Name: "remote-sqlite-host", Address: "10.1.1.5", Port: 22, Username: "ops", Auth: "password", Fingerprint: "SHA256:abc",
	}, state.Credential{Secret: "pw"}, false)
	if err != nil {
		t.Fatal(err)
	}

	remConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:           "Remote SQLite",
		Engine:         "sqlite",
		TransportMode:  "relaydock_host",
		SshHostID:      host.ID,
		RemoteFilePath: remoteRel,
		TlsMode:        "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// 1. status detects active WAL & recommends readOnly
	stAny, err := callRPC(t, svc, "db.sqlite.remoteSync", map[string]any{
		"connectionId": remConn.ID,
		"action":       "status",
	})
	if err != nil {
		t.Fatal(err)
	}
	stRes := stAny.(RemoteSQLiteSyncResult)
	if !stRes.HasWal || !stRes.ReadOnlyRecommended || stRes.LocalPathReady {
		t.Fatalf("expected hasWal=true, readOnlyRecommended=true, localPathReady=false; got %+v", stRes)
	}

	// Clear fake WAL sidecar so SQLite opens cleanly in normal mode for pull/edit/push test
	_ = os.Remove(remoteReal + "-wal")

	// 2. pull downloads snapshot into <userData>/tmp/db-remote-sqlite/<connId>/
	pullAny, err := callRPC(t, svc, "db.sqlite.remoteSync", map[string]any{
		"connectionId": remConn.ID,
		"action":       "pull",
	})
	if err != nil {
		t.Fatal(err)
	}
	pullRes := pullAny.(RemoteSQLiteSyncResult)
	if !pullRes.LocalPathReady || pullRes.Dirty || pullRes.LocalSHA256 != pullRes.RemoteSHA256 || len(pullRes.LocalSHA256) != 64 {
		t.Fatalf("unexpected pull result: %+v", pullRes)
	}

	// 3. Open session directly against the pulled remote SQLite snapshot & insert a row locally!
	sessAny, err := callRPC(t, svc, "db.session.open", map[string]any{"connectionId": remConn.ID})
	if err != nil {
		t.Fatalf("expected session open on remote SQLite snapshot to succeed: %v", err)
	}
	var sMap map[string]any
	_ = json.Unmarshal([]byte(toJSONStr(sessAny)), &sMap)
	sessID := sMap["sessionId"].(string)

	_, err = callRPC(t, svc, "db.data.applyChanges", map[string]any{
		"sessionId": sessID,
		"table":     "notes",
		"confirmed": true,
		"changes":   []any{map[string]any{"op": "insert", "values": map[string]any{"id": 2, "body": "local-edit"}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, _ = callRPC(t, svc, "db.session.close", map[string]any{"sessionId": sessID})

	// status should now show dirty=true
	st2Any, err := callRPC(t, svc, "db.sqlite.remoteSync", map[string]any{
		"connectionId": remConn.ID,
		"action":       "status",
	})
	if err != nil {
		t.Fatal(err)
	}
	st2 := st2Any.(RemoteSQLiteSyncResult)
	if !st2.Dirty {
		t.Fatalf("expected dirty=true after local modification, got %+v", st2)
	}

	// 4. Simulate external remote change -> push without forceOverwrite MUST return DB_REMOTE_FILE_CONFLICT
	if err := os.WriteFile(remoteReal, append([]byte("externally-modified"), make([]byte, 64)...), 0600); err != nil {
		t.Fatal(err)
	}
	_, err = callRPC(t, svc, "db.sqlite.remoteSync", map[string]any{
		"connectionId":   remConn.ID,
		"action":         "push",
		"forceOverwrite": false,
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_REMOTE_FILE_CONFLICT" {
		t.Fatalf("expected DB_REMOTE_FILE_CONFLICT on divergent remote hash, got %v", err)
	}

	// 5. push with forceOverwrite=true overwrites remote cleanly
	pushAny, err := callRPC(t, svc, "db.sqlite.remoteSync", map[string]any{
		"connectionId":   remConn.ID,
		"action":         "push",
		"forceOverwrite": true,
	})
	if err != nil {
		t.Fatalf("expected forceOverwrite push to succeed, got %v", err)
	}
	pushRes := pushAny.(RemoteSQLiteSyncResult)
	if pushRes.Dirty || pushRes.RemoteSHA256 != pushRes.LocalSHA256 {
		t.Fatalf("unexpected push result: %+v", pushRes)
	}

	// 6. readOnly connection blocks push with DB_READ_ONLY
	roConn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:           "ReadOnly Remote SQLite",
		Engine:         "sqlite",
		ReadOnly:       true,
		TransportMode:  "relaydock_host",
		SshHostID:      host.ID,
		RemoteFilePath: remoteRel,
		TlsMode:        "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	_, err = callRPC(t, svc, "db.sqlite.remoteSync", map[string]any{
		"connectionId": roConn.ID,
		"action":       "push",
	})
	if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY for push on readOnly remote SQLite, got %v", err)
	}
}

// --- Lightweight loopback RESP2 server supporting PING, INFO, SUBSCRIBE, PSUBSCRIBE, PUBLISH ---

type miniRedisServer struct {
	ln     net.Listener
	mu     sync.Mutex
	subs   map[string]map[net.Conn]struct{}
	closed bool
}

func startMiniRedisPubSub(t *testing.T) (string, int, func()) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	srv := &miniRedisServer{
		ln:   ln,
		subs: map[string]map[net.Conn]struct{}{},
	}
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go srv.handleConn(c)
		}
	}()
	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	return host, port, func() {
		srv.mu.Lock()
		srv.closed = true
		srv.mu.Unlock()
		_ = ln.Close()
	}
}

func (s *miniRedisServer) handleConn(c net.Conn) {
	defer func() {
		s.mu.Lock()
		for ch, conns := range s.subs {
			delete(conns, c)
			if len(conns) == 0 {
				delete(s.subs, ch)
			}
		}
		s.mu.Unlock()
		_ = c.Close()
	}()
	br := bufio.NewReader(c)
	for {
		args, err := readPubSubRESPArray(br)
		if err != nil || len(args) == 0 {
			return
		}
		cmd := strings.ToUpper(args[0])
		switch cmd {
		case "HELLO":
			_, _ = c.Write([]byte("-ERR unknown command 'HELLO'\r\n"))
		case "PING":
			_, _ = c.Write([]byte("+PONG\r\n"))
		case "INFO":
			info := "# Server\r\nredis_version:7.2.0-mini\r\n"
			_, _ = fmt.Fprintf(c, "$%d\r\n%s\r\n", len(info), info)
		case "SELECT":
			_, _ = c.Write([]byte("+OK\r\n"))
		case "SUBSCRIBE":
			s.mu.Lock()
			for i, ch := range args[1:] {
				if s.subs[ch] == nil {
					s.subs[ch] = map[net.Conn]struct{}{}
				}
				s.subs[ch][c] = struct{}{}
				_, _ = fmt.Fprintf(c, "*3\r\n$9\r\nsubscribe\r\n$%d\r\n%s\r\n:%d\r\n", len(ch), ch, i+1)
			}
			s.mu.Unlock()
		case "PSUBSCRIBE":
			s.mu.Lock()
			for i, pat := range args[1:] {
				key := "pat:" + pat
				if s.subs[key] == nil {
					s.subs[key] = map[net.Conn]struct{}{}
				}
				s.subs[key][c] = struct{}{}
				_, _ = fmt.Fprintf(c, "*3\r\n$10\r\npsubscribe\r\n$%d\r\n%s\r\n:%d\r\n", len(pat), pat, i+1)
			}
			s.mu.Unlock()
		case "PUBLISH":
			if len(args) < 3 {
				_, _ = c.Write([]byte(":0\r\n"))
				continue
			}
			ch, payload := args[1], args[2]
			var delivered int
			s.mu.Lock()
			for subConn := range s.subs[ch] {
				_, _ = fmt.Fprintf(subConn, "*3\r\n$7\r\nmessage\r\n$%d\r\n%s\r\n$%d\r\n%s\r\n", len(ch), ch, len(payload), payload)
				delivered++
			}
			s.mu.Unlock()
			_, _ = fmt.Fprintf(c, ":%d\r\n", delivered)
		default:
			_, _ = c.Write([]byte("+OK\r\n"))
		}
	}
}

func readPubSubRESPArray(br *bufio.Reader) ([]string, error) {
	line, err := br.ReadString('\n')
	if err != nil {
		return nil, err
	}
	line = strings.TrimRight(line, "\r\n")
	if !strings.HasPrefix(line, "*") {
		return strings.Fields(line), nil
	}
	n, err := strconv.Atoi(line[1:])
	if err != nil || n < 0 {
		return nil, io.EOF
	}
	args := make([]string, 0, n)
	for i := 0; i < n; i++ {
		lenLine, err := br.ReadString('\n')
		if err != nil {
			return nil, err
		}
		lenLine = strings.TrimRight(lenLine, "\r\n")
		sz, err := strconv.Atoi(strings.TrimPrefix(lenLine, "$"))
		if err != nil || sz < 0 {
			args = append(args, "")
			continue
		}
		buf := make([]byte, sz+2)
		if _, err := io.ReadFull(br, buf); err != nil {
			return nil, err
		}
		args = append(args, string(buf[:sz]))
	}
	return args, nil
}

func TestRedisPubSubSubscribePublishEventsAndCleanup(t *testing.T) {
	host, port, stopRedis := startMiniRedisPubSub(t)
	defer stopRedis()

	dataDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()

	msgCh := make(chan rpc.Event, 8)
	svc, err := New(st, nil, dataDir, func(ev rpc.Event) {
		if ev.Topic == "db.redis.pubsub.message" {
			msgCh <- ev
		}
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()

	conn, err := st.SaveDbConnection(context.Background(), state.DbConnection{
		Name:          "Mini Redis",
		Engine:        "redis",
		Host:          host,
		Port:          port,
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	sessAny, err := callRPC(t, svc, "db.session.open", map[string]any{"connectionId": conn.ID})
	if err != nil {
		t.Fatal(err)
	}
	var sMap map[string]any
	_ = json.Unmarshal([]byte(toJSONStr(sessAny)), &sMap)
	sessID := sMap["sessionId"].(string)

	// Subscribe to channel "orders.events"
	subAny, err := callRPC(t, svc, "db.redis.pubsub.subscribe", map[string]any{
		"sessionId": sessID,
		"channels":  []string{"orders.events"},
	})
	if err != nil {
		t.Fatal(err)
	}
	var subRes struct {
		SubscriptionID string   `json:"subscriptionId"`
		Channels       []string `json:"channels"`
	}
	_ = json.Unmarshal([]byte(toJSONStr(subAny)), &subRes)
	if subRes.SubscriptionID == "" || len(subRes.Channels) != 1 {
		t.Fatalf("unexpected subscribe response: %+v", subRes)
	}

	// Publish a message
	pubAny, err := callRPC(t, svc, "db.redis.pubsub.publish", map[string]any{
		"sessionId": sessID,
		"channel":   "orders.events",
		"message":   `{"orderId":1001}`,
	})
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(toJSONStr(pubAny), `"receivers":1`) {
		t.Fatalf("expected 1 receiver, got %s", toJSONStr(pubAny))
	}

	// Receive pushed db.redis.pubsub.message event with SessionID and Seq >= 1
	select {
	case ev := <-msgCh:
		if ev.SessionID != sessID || ev.Seq < 1 {
			t.Fatalf("expected SessionID=%s and Seq>=1, got %+v", sessID, ev)
		}
		if !strings.Contains(toJSONStr(ev.Data), `1001`) || !strings.Contains(toJSONStr(ev.Data), subRes.SubscriptionID) {
			t.Fatalf("unexpected pubsub message payload: %s", toJSONStr(ev.Data))
		}
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for db.redis.pubsub.message event")
	}

	// ReadOnly session blocks publish with DB_READ_ONLY
	roAny, err := callRPC(t, svc, "db.session.open", map[string]any{"connectionId": conn.ID, "readOnly": true})
	if err != nil {
		t.Fatal(err)
	}
	var roMap map[string]any
	_ = json.Unmarshal([]byte(toJSONStr(roAny)), &roMap)
	_, err = callRPC(t, svc, "db.redis.pubsub.publish", map[string]any{
		"sessionId": roMap["sessionId"],
		"channel":   "orders.events",
		"message":   "blocked",
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
		t.Fatalf("expected DB_READ_ONLY on readOnly Redis publish, got %v", err)
	}

	// Unsubscribe cleans up subscription goroutine cleanly
	unsubAny, err := callRPC(t, svc, "db.redis.pubsub.unsubscribe", map[string]any{
		"sessionId":      sessID,
		"subscriptionId": subRes.SubscriptionID,
	})
	if err != nil || !strings.Contains(toJSONStr(unsubAny), `"unsubscribed":true`) {
		t.Fatalf("unexpected unsubscribe result: %v err=%v", unsubAny, err)
	}
}

func toJSONStr(v any) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimSpace(buf.String())
}
