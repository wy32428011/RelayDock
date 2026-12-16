package driver

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"remoteinstaller.local/core/internal/dbms/netx"
	"remoteinstaller.local/core/internal/rpc"
)

func TestScanRowRawLosslessLargeTextAndBlobAndDumpSQL(t *testing.T) {
	ctx := context.Background()
	tmp := t.TempDir()
	dbPath := filepath.Join(tmp, "lob.sqlite")

	drv, err := Get("sqlite")
	if err != nil {
		t.Fatal(err)
	}
	conn, err := drv.OpenPinned(ctx, ResolvedConfig{
		Engine:   "sqlite",
		FilePath: dbPath,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	if _, _, err := conn.Exec(ctx, `CREATE TABLE artifacts (id INTEGER PRIMARY KEY, body TEXT, payload BLOB)`); err != nil {
		t.Fatal(err)
	}

	largeText := strings.Repeat("RelayDock-LOB-中文测试-0123456789-", 1200) // ~42 KiB (> 16 KiB InlineTextLimit)
	largeBlob := make([]byte, 20*1024)                                     // 20 KiB (> 8 KiB InlineBinaryLimit)
	for i := range largeBlob {
		largeBlob[i] = byte(i % 256)
	}
	largeBlob[0], largeBlob[1], largeBlob[2], largeBlob[3] = 0x89, 0x50, 0x4E, 0x47
	largeBlob[4] = 0x00

	if _, _, err := conn.Exec(ctx, `INSERT INTO artifacts (id, body, payload) VALUES (?, ?, ?)`, 1, largeText, largeBlob); err != nil {
		t.Fatal(err)
	}

	// 1. ScanRow(nil) degrades large text/blob into LobRef previews (UI protection behavior)
	stUI, err := conn.Query(ctx, `SELECT id, body, payload FROM artifacts WHERE id = 1`)
	if err != nil {
		t.Fatal(err)
	}
	if !stUI.Next() {
		t.Fatal("expected row")
	}
	uiRow, err := stUI.ScanRow(nil)
	_ = stUI.Close()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := uiRow[1].(LobRef); !ok {
		t.Fatalf("expected LobRef from UI ScanRow for >16KiB text, got %T", uiRow[1])
	}
	if _, ok := uiRow[2].(LobRef); !ok {
		t.Fatalf("expected LobRef from UI ScanRow for >8KiB blob, got %T", uiRow[2])
	}

	// 2. ScanStreamRowRaw preserves 100% of bytes bit-for-bit
	stRaw, err := conn.Query(ctx, `SELECT id, body, payload FROM artifacts WHERE id = 1`)
	if err != nil {
		t.Fatal(err)
	}
	if !stRaw.Next() {
		t.Fatal("expected row")
	}
	rawRow, err := ScanStreamRowRaw(stRaw)
	_ = stRaw.Close()
	if err != nil {
		t.Fatal(err)
	}
	gotText, ok := rawRow[1].(string)
	if !ok || gotText != largeText {
		t.Fatalf("ScanStreamRowRaw text mismatch: ok=%v len=%d want=%d", ok, len(gotText), len(largeText))
	}
	gotBlob, ok := rawRow[2].([]byte)
	if !ok || !bytes.Equal(gotBlob, largeBlob) {
		t.Fatalf("ScanStreamRowRaw blob mismatch: ok=%v len=%d want=%d", ok, len(gotBlob), len(largeBlob))
	}

	// 3. DumpSQLWithOptions uses ScanStreamRowRaw and preserves full text + X'<hex>' literal
	var dumpBuf bytes.Buffer
	_, rowsDumped, err := DumpSQLWithOptions(ctx, conn, "main", "", []string{"artifacts"}, DumpOptions{IncludeData: true}, &dumpBuf, nil)
	if err != nil || rowsDumped != 1 {
		t.Fatalf("DumpSQLWithOptions failed: rows=%d err=%v", rowsDumped, err)
	}
	dumpSQL := dumpBuf.String()
	wantHex := "X'" + hex.EncodeToString(largeBlob) + "'"
	if !strings.Contains(dumpSQL, wantHex) {
		t.Fatalf("DumpSQL did not contain full 20KiB hex literal (dump len=%d)", len(dumpSQL))
	}
	if !strings.Contains(dumpSQL, largeText) {
		t.Fatalf("DumpSQL did not contain full 42KiB text literal")
	}

	// 4. Re-execute dump into a fresh DB and verify SHA-256 bit-for-bit equality
	restoredPath := filepath.Join(tmp, "restored.sqlite")
	conn2, err := drv.OpenPinned(ctx, ResolvedConfig{Engine: "sqlite", FilePath: restoredPath})
	if err != nil {
		t.Fatal(err)
	}
	defer conn2.Close()
	if _, _, err := conn2.Exec(ctx, dumpSQL); err != nil {
		t.Fatalf("replaying dumped SQL failed: %v", err)
	}
	st2, err := conn2.Query(ctx, `SELECT body, payload FROM artifacts WHERE id = 1`)
	if err != nil {
		t.Fatal(err)
	}
	defer st2.Close()
	if !st2.Next() {
		t.Fatal("expected restored row")
	}
	r2, err := ScanStreamRowRaw(st2)
	if err != nil {
		t.Fatal(err)
	}
	if sha256.Sum256([]byte(r2[0].(string))) != sha256.Sum256([]byte(largeText)) {
		t.Fatal("restored text SHA-256 mismatch")
	}
	if sha256.Sum256(r2[1].([]byte)) != sha256.Sum256(largeBlob) {
		t.Fatal("restored blob SHA-256 mismatch")
	}
}

func TestRedisModeDispatchStandaloneSentinelCluster(t *testing.T) {
	dialCalled := false
	dh := &netx.DialerHandle{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			dialCalled = true
			return nil, errors.New("mock dial")
		},
		TLSConfig: &tls.Config{MinVersion: tls.VersionTLS12},
	}
	_ = dialCalled

	// Standalone
	cStandalone := buildRedisClient(ResolvedConfig{
		Engine: "redis", Host: "127.0.0.1", Port: 6379, TLSMode: "required", Dialer: dh,
		Options: EngineOptions{Redis: &RedisOptions{Mode: "standalone"}},
	}, 2, 2)
	defer cStandalone.Close()
	rc, ok := cStandalone.(*redis.Client)
	if !ok {
		t.Fatalf("expected *redis.Client for standalone, got %T", cStandalone)
	}
	if rc.Options().DB != 2 || rc.Options().Dialer == nil || rc.Options().TLSConfig == nil {
		t.Fatalf("standalone client missing DB/Dialer/TLS: %+v", rc.Options())
	}

	// Sentinel (FailoverClient)
	cSentinel := buildRedisClient(ResolvedConfig{
		Engine: "redis", Host: "10.0.0.1", Port: 26379, TLSMode: "required", Dialer: dh,
		Options: EngineOptions{Redis: &RedisOptions{
			Mode:              "sentinel",
			SentinelMaster:    "prod-master",
			SentinelAddresses: []string{"10.0.0.1:26379", "10.0.0.2:26379"},
		}},
	}, 1, 2)
	defer cSentinel.Close()
	if _, ok := cSentinel.(*redis.Client); !ok {
		t.Fatalf("expected failover *redis.Client for sentinel, got %T", cSentinel)
	}

	// Cluster
	cCluster := buildRedisClient(ResolvedConfig{
		Engine: "redis", Host: "10.0.0.10", Port: 7000, TLSMode: "required", Dialer: dh,
		Options: EngineOptions{Redis: &RedisOptions{
			Mode:             "cluster",
			ClusterAddresses: []string{"10.0.0.10:7000", "10.0.0.11:7001"},
		}},
	}, 0, 2)
	defer cCluster.Close()
	cc, ok := cCluster.(*redis.ClusterClient)
	if !ok {
		t.Fatalf("expected *redis.ClusterClient for cluster, got %T", cCluster)
	}
	if len(cc.Options().Addrs) != 2 || cc.Options().Dialer == nil || cc.Options().TLSConfig == nil {
		t.Fatalf("cluster client missing addrs/Dialer/TLS: %+v", cc.Options())
	}
}

func TestMySQLTimezoneOptionAndGracefulFallback(t *testing.T) {
	// 1. IANA timezone
	mc1, reg1, err := buildMySQLConfig(ResolvedConfig{
		Engine: "mysql", Host: "127.0.0.1", Port: 3306,
		Options: EngineOptions{MySQL: &MySQLOptions{Timezone: "Asia/Shanghai"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	reg1.cleanup()
	if mc1.Loc == nil || mc1.Loc.String() != "Asia/Shanghai" {
		t.Fatalf("expected Asia/Shanghai Loc, got %v", mc1.Loc)
	}
	if !strings.Contains(mc1.FormatDSN(), "loc=Asia%2FShanghai") {
		t.Fatalf("expected FormatDSN to include loc=Asia%%2FShanghai, got %s", mc1.FormatDSN())
	}

	// 2. Fixed offset (+08:00) on TiDB
	mc2, reg2, err := buildMySQLConfig(ResolvedConfig{
		Engine: "tidb", Host: "127.0.0.1", Port: 4000,
		Options: EngineOptions{TiDB: &TiDBOptions{Timezone: "+08:00"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	reg2.cleanup()
	_, offset := time.Now().In(mc2.Loc).Zone()
	if offset != 8*3600 {
		t.Fatalf("expected +08:00 offset (28800), got %d", offset)
	}

	// 3. Invalid timezone gracefully falls back to UTC with warning
	loc, warn := ResolveMySQLLocation("Mars/Olympus_Mons")
	if loc != time.UTC || warn == "" {
		t.Fatalf("expected UTC fallback + warning for invalid timezone, got loc=%v warn=%q", loc, warn)
	}
}

func TestDomesticDialectsDDLAndBuildAlterTablePKAndOptions(t *testing.T) {
	// 1. Domestic dialects unified via BaseSQLFamily
	tidbDrv, _ := Get("tidb")
	obMyDrv, _ := Get("oceanbase_mysql")
	kbDrv, _ := Get("kingbase")
	ogDrv, _ := Get("opengauss")

	// TiDB supports CREATE SEQUENCE + MySQL-style MODIFY COLUMN & DROP INDEX ON
	seqStart := int64(100)
	tidbSeq, err := PreviewDDL(tidbDrv.Dialect(), DDLChangeSpec{
		Action: "create_sequence", IfNotExists: true,
		Sequence: &SequenceDef{Name: "order_seq", StartWith: &seqStart},
	})
	if err != nil || len(tidbSeq.Statements) != 1 || !strings.Contains(tidbSeq.Statements[0], "CREATE SEQUENCE IF NOT EXISTS") {
		t.Fatalf("unexpected TiDB sequence DDL: %+v, err=%v", tidbSeq, err)
	}

	// OceanBase MySQL drop index uses `DROP INDEX idx ON tbl`
	obDropIdx, err := PreviewDDL(obMyDrv.Dialect(), DDLChangeSpec{
		Action: "drop_index", ObjectName: "orders", Index: &IndexDef{Name: "idx_uid"},
	})
	if err != nil || len(obDropIdx.Statements) != 1 || !strings.Contains(obDropIdx.Statements[0], "DROP INDEX `idx_uid` ON `orders`") {
		t.Fatalf("unexpected OceanBase MySQL drop_index: %+v, err=%v", obDropIdx, err)
	}

	// Kingbase & openGauss support materialized views & PostgreSQL ALTER COLUMN TYPE
	for _, drv := range []Driver{kbDrv, ogDrv} {
		mv, err := PreviewDDL(drv.Dialect(), DDLChangeSpec{
			Action: "create_materialized_view", Schema: "public",
			View: &ViewDef{Name: "mv_sales", QuerySQL: "SELECT 1", Materialized: true},
		})
		if err != nil || len(mv.Statements) != 1 || !strings.Contains(mv.Statements[0], "CREATE MATERIALIZED VIEW") {
			t.Fatalf("%s materialized view DDL failed: %+v, err=%v", drv.Engine(), mv, err)
		}
	}

	// 2. buildAlterTableSQL generates real DDL for Charset, Collation, AutoIncrement, and PrimaryKey changes
	ai1 := int64(1)
	ai1000 := int64(1000)
	prevTbl := TableInspect{
		Name:          "orders",
		PrimaryKey:    []string{"id"},
		Charset:       "utf8",
		Collation:     "utf8_general_ci",
		AutoIncrement: &ai1,
		Columns: []ColumnDef{
			{Name: "id", Type: "BIGINT", Nullable: false, PrimaryKey: true},
			{Name: "tenant_id", Type: "BIGINT", Nullable: false},
		},
	}
	curTbl := prevTbl
	curTbl.PrimaryKey = []string{"tenant_id", "id"}
	curTbl.Charset = "utf8mb4"
	curTbl.Collation = "utf8mb4_unicode_ci"
	curTbl.AutoIncrement = &ai1000

	mysqlDrv, _ := Get("mysql")
	alterRes, err := PreviewDDL(mysqlDrv.Dialect(), DDLChangeSpec{
		Action:        "alter_table",
		Database:      "shop",
		PreviousTable: &prevTbl,
		Table:         &curTbl,
	})
	if err != nil {
		t.Fatalf("MySQL alter_table failed: %v", err)
	}
	joined := strings.Join(alterRes.Statements, "\n")
	for _, want := range []string{
		"DROP PRIMARY KEY",
		"ADD PRIMARY KEY (`tenant_id`, `id`)",
		"DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci",
		"AUTO_INCREMENT = 1000",
	} {
		if !strings.Contains(joined, want) {
			t.Fatalf("MySQL alter_table missing %q in:\n%s", want, joined)
		}
	}
	if !alterRes.Destructive {
		t.Fatal("dropping/replacing PK should mark preview as destructive")
	}

	// PostgreSQL / Kingbase PK change uses DROP CONSTRAINT + ADD PRIMARY KEY
	pgAlter, err := PreviewDDL(kbDrv.Dialect(), DDLChangeSpec{
		Action:        "alter_table",
		Schema:        "public",
		PreviousTable: &prevTbl,
		Table:         &curTbl,
	})
	if err != nil {
		t.Fatalf("Kingbase alter_table failed: %v", err)
	}
	pgJoined := strings.Join(pgAlter.Statements, "\n")
	if !strings.Contains(pgJoined, `DROP CONSTRAINT "orders_pkey"`) || !strings.Contains(pgJoined, `ADD PRIMARY KEY ("tenant_id", "id")`) {
		t.Fatalf("unexpected PG/Kingbase PK alter SQL:\n%s", pgJoined)
	}
}

func TestDataBrowseNestedFilterGroupAndEditableHexUpdates(t *testing.T) {
	ctx := context.Background()
	dbPath := filepath.Join(t.TempDir(), "grid.sqlite")
	drv, _ := Get("sqlite")
	conn, err := drv.OpenPinned(ctx, ResolvedConfig{Engine: "sqlite", FilePath: dbPath})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()

	if _, _, err := conn.Exec(ctx, `CREATE TABLE items (id INTEGER PRIMARY KEY, cat TEXT, score INT, status TEXT, payload BLOB)`); err != nil {
		t.Fatal(err)
	}
	for _, row := range [][]any{
		{1, "A", 80, "normal", []byte{0x01, 0x02}},
		{2, "A", 20, "normal", []byte{0x03, 0x04}},
		{3, "B", 30, "vip", []byte{0x05, 0x06}},
		{4, "C", 5, "vip", []byte{0x07, 0x08}},
	} {
		if _, _, err := conn.Exec(ctx, `INSERT INTO items (id, cat, score, status, payload) VALUES (?, ?, ?, ?, ?)`, row...); err != nil {
			t.Fatal(err)
		}
	}

	// Nested FilterGroup JSON: (cat = 'A' AND score > 50) OR (status IN ('vip', 'gold') AND score >= 10)
	// Should match id=1 and id=3!
	filterJSON := `{
		"logic": "OR",
		"conditions": [
			{
				"logic": "AND",
				"conditions": [
					{"column": "cat", "operator": "eq", "value": "A"},
					{"column": "score", "operator": "gt", "value": 50}
				]
			},
			{
				"logic": "AND",
				"conditions": [
					{"column": "status", "operator": "in", "values": ["vip", "gold"]},
					{"column": "score", "operator": "gte", "value": 10}
				]
			}
		]
	}`
	var fg DataFilterGroup
	if err := json.Unmarshal([]byte(filterJSON), &fg); err != nil {
		t.Fatalf("unmarshal DataFilterGroup failed: %v", err)
	}

	res, err := BrowseTable(ctx, conn, DataBrowseSpec{
		Table:       "items",
		FilterGroup: &fg,
		Sorts:       []DataSort{{Column: "id", Direction: "asc"}},
		CountTotal:  true,
	}, nil)
	if err != nil {
		t.Fatalf("BrowseTable with FilterGroup failed: %v", err)
	}
	if len(res.Rows) != 2 || res.Rows[0][0] != int64(1) || res.Rows[1][0] != int64(3) {
		t.Fatalf("expected rows [1, 3], got %+v (sql=%s)", res.Rows, res.ExecutedSQL)
	}
	if res.TotalRows == nil || *res.TotalRows != 2 {
		t.Fatalf("expected totalRows=2, got %v", res.TotalRows)
	}

	// HexUpdates on update + insert
	applyRes, err := ApplyChanges(ctx, conn, DataApplySpec{
		Table:     "items",
		Confirmed: true,
		Changes: []DataChange{
			{
				Op:         "update",
				Key:        map[string]any{"id": 1},
				HexUpdates: map[string]string{"payload": "0x89 50 4E 47 0D 0A 1A 0A"},
			},
			{
				Op:         "insert",
				Values:     map[string]any{"id": 5, "cat": "HEX", "score": 99, "status": "ok"},
				HexUpdates: map[string]string{"payload": "DEADBEEF"},
			},
		},
	})
	if err != nil || applyRes.Updated != 1 || applyRes.Inserted != 1 {
		t.Fatalf("ApplyChanges with HexUpdates failed: %+v, err=%v", applyRes, err)
	}

	// Verify exact binary bytes persisted in SQLite
	st, err := conn.Query(ctx, `SELECT id, payload FROM items WHERE id IN (1, 5) ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	want := map[int64][]byte{
		1: {0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A},
		5: {0xDE, 0xAD, 0xBE, 0xEF},
	}
	for st.Next() {
		row, rErr := ScanStreamRowRaw(st)
		if rErr != nil {
			t.Fatal(rErr)
		}
		id := row[0].(int64)
		got := row[1].([]byte)
		if !bytes.Equal(got, want[id]) {
			t.Fatalf("row %d hex payload mismatch: got %x want %x", id, got, want[id])
		}
	}

	// HexUpdates on delete must be rejected with BAD_PARAMS
	_, err = ApplyChanges(ctx, conn, DataApplySpec{
		Table:     "items",
		Confirmed: true,
		Changes: []DataChange{
			{Op: "delete", Key: map[string]any{"id": 5}, HexUpdates: map[string]string{"payload": "AA"}},
		},
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" {
		t.Fatalf("expected BAD_PARAMS for delete with hexUpdates, got %v", err)
	}

	// Nesting depth > 8 must return BAD_PARAMS citing max 8 levels
	deep := &DataFilterGroup{
		Logic:      "AND",
		Conditions: []DataFilterNode{{Filter: &DataFilter{Column: "cat", Operator: "eq", Value: "A"}}},
	}
	for i := 0; i < 8; i++ {
		deep = &DataFilterGroup{Logic: "AND", Conditions: []DataFilterNode{{Group: deep}}}
	}
	_, err = BrowseTable(ctx, conn, DataBrowseSpec{Table: "items", FilterGroup: deep}, nil)
	if !errors.As(err, &fault) || fault.Code != "BAD_PARAMS" || !strings.Contains(fault.Message, "8 层") {
		t.Fatalf("expected BAD_PARAMS mentioning 8 层, got %v", err)
	}
}

func TestPGExplainProfileFullMetrics(t *testing.T) {
	sample := `[{
		"Plan": {
			"Node Type": "Sort",
			"Total Cost": 45.2,
			"Plan Rows": 100,
			"Actual Total Time": 1.85,
			"Actual Rows": 42,
			"Actual Loops": 1,
			"Shared Hit Blocks": 12,
			"Shared Read Blocks": 3,
			"Shared Dirtied Blocks": 1,
			"Shared Written Blocks": 0,
			"Temp Read Blocks": 2,
			"Temp Written Blocks": 2,
			"Sort Method": "quicksort",
			"Plans": [{
				"Node Type": "Seq Scan",
				"Relation Name": "orders",
				"Filter": "(amount > 100)",
				"Rows Removed by Filter": 58,
				"Actual Rows": 42,
				"Actual Loops": 2,
				"Shared Hit Blocks": 10,
				"Shared Read Blocks": 3
			}]
		},
		"Planning Time": 0.42,
		"Execution Time": 2.15
	}]`

	nodes, planMs, execMs := ParsePGJSONExplainProfile(sample)
	if planMs == nil || *planMs != 0.42 || execMs == nil || *execMs != 2.15 {
		t.Fatalf("unexpected planning/execution times: plan=%v exec=%v", planMs, execMs)
	}
	if len(nodes) != 1 || len(nodes[0].Children) != 1 {
		t.Fatalf("unexpected node tree: %+v", nodes)
	}
	root := nodes[0]
	if root.SharedHitBlocks == nil || *root.SharedHitBlocks != 12 || root.TempWrittenBlocks == nil || *root.TempWrittenBlocks != 2 {
		t.Fatalf("missing buffer/temp blocks on root node: %+v", root)
	}
	child := root.Children[0]
	if !child.FullTableScan || child.Filter != "(amount > 100)" || child.RowsRemovedByFilter == nil || *child.RowsRemovedByFilter != 58 || child.Loops == nil || *child.Loops != 2 {
		t.Fatalf("unexpected child Seq Scan metrics: %+v", child)
	}
}
