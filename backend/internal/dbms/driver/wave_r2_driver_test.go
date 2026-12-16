package driver

import (
	"bytes"
	"strings"
	"testing"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
)

func intPtr(v int) *int       { return &v }
func int64Ptr(v int64) *int64 { return &v }
func boolPtr(v bool) *bool    { return &v }

func TestWaveR2PartitionAndTableOptionsDDL(t *testing.T) {
	// 1. MySQL CREATE TABLE with ROW_FORMAT, COMPRESSION, TABLESPACE, RANGE + SUBPARTITION
	mysqlD := mysqlDialect{engine: "mysql"}
	baseCols := []ColumnDef{
		{Name: "id", Type: "BIGINT", Nullable: false, PrimaryKey: true, AutoIncrement: true},
		{Name: "tenant_id", Type: "INT", Nullable: false, PrimaryKey: true},
		{Name: "created_at", Type: "DATETIME", Nullable: false, PrimaryKey: true},
	}
	mysqlTbl := TableInspect{
		Name:                   "events",
		Kind:                   "table",
		StorageEngine:          "InnoDB",
		Charset:                "utf8mb4",
		Collation:              "utf8mb4_unicode_ci",
		RowFormat:              "DYNAMIC",
		Compression:            "ZLIB",
		Tablespace:             "ts_events",
		PartitionStrategy:      "RANGE",
		PartitionExpression:    "YEAR(created_at)",
		SubpartitionStrategy:   "HASH",
		SubpartitionExpression: "tenant_id",
		PrimaryKey:             []string{"id", "tenant_id", "created_at"},
		Columns:                baseCols,
		Partitions: []PartitionDef{
			{
				Name:   "p2025",
				Values: "2026",
				Subpartitions: []PartitionDef{
					{Name: "p2025_s0"},
					{Name: "p2025_s1"},
				},
			},
			{Name: "pmax", Values: "MAXVALUE"},
		},
	}
	prev, err := PreviewDDL(mysqlD, DDLChangeSpec{Action: "create_table", Database: "app", Table: &mysqlTbl})
	if err != nil {
		t.Fatalf("MySQL create_table failed: %v", err)
	}
	for _, want := range []string{
		"ROW_FORMAT=DYNAMIC",
		"COMPRESSION='ZLIB'",
		"TABLESPACE `ts_events`",
		"PARTITION BY RANGE(YEAR(created_at))",
		"SUBPARTITION BY HASH(tenant_id)",
		"PARTITION `p2025` VALUES LESS THAN (2026)",
		"SUBPARTITION `p2025_s0`",
		"PARTITION `pmax` VALUES LESS THAN MAXVALUE",
	} {
		if !strings.Contains(prev.SQL, want) {
			t.Errorf("MySQL CREATE TABLE missing %q in:\n%s", want, prev.SQL)
		}
	}

	// MySQL ALTER TABLE: change ROW_FORMAT, drop p2025, add p2027
	mysqlUpdated := mysqlTbl
	mysqlUpdated.RowFormat = "COMPRESSED"
	mysqlUpdated.Partitions = []PartitionDef{
		{Name: "pmax", Values: "MAXVALUE"},
		{Name: "p2027", Values: "2028"},
	}
	altMy, err := PreviewDDL(mysqlD, DDLChangeSpec{
		Action:        "alter_table",
		Database:      "app",
		PreviousTable: &mysqlTbl,
		Table:         &mysqlUpdated,
	})
	if err != nil {
		t.Fatalf("MySQL alter_table failed: %v", err)
	}
	if !altMy.Destructive {
		t.Fatalf("expected DROP PARTITION to mark destructive=true: %+v", altMy)
	}
	for _, want := range []string{
		"ROW_FORMAT = COMPRESSED",
		"DROP PARTITION `p2025`",
		"ADD PARTITION (PARTITION `p2027` VALUES LESS THAN (2028))",
	} {
		if !strings.Contains(altMy.SQL, want) {
			t.Errorf("MySQL ALTER TABLE missing %q in:\n%s", want, altMy.SQL)
		}
	}

	// 2. PostgreSQL CREATE TABLE UNLOGGED + fillfactor + TABLESPACE + PARTITION BY RANGE + child partitions
	pgD := postgresDialect{}
	pgTbl := TableInspect{
		Name:                "metrics",
		Kind:                "table",
		Unlogged:            true,
		Fillfactor:          intPtr(80),
		Tablespace:          "fast_ssd",
		PartitionStrategy:   "RANGE",
		PartitionExpression: "ts",
		PrimaryKey:          []string{"id", "ts"},
		Columns: []ColumnDef{
			{Name: "id", Type: "bigint", Nullable: false, PrimaryKey: true},
			{Name: "ts", Type: "timestamptz", Nullable: false, PrimaryKey: true},
		},
		Partitions: []PartitionDef{
			{Name: "metrics_2026_01", Values: "FROM ('2026-01-01') TO ('2026-02-01')", Tablespace: "fast_ssd"},
			{Name: "metrics_default", Values: "DEFAULT"},
		},
	}
	pgPrev, err := PreviewDDL(pgD, DDLChangeSpec{Action: "create_table", Schema: "public", Table: &pgTbl})
	if err != nil {
		t.Fatalf("PG create_table failed: %v", err)
	}
	for _, want := range []string{
		`CREATE UNLOGGED TABLE "public"."metrics"`,
		`PARTITION BY RANGE (ts)`,
		`WITH (fillfactor = 80)`,
		`TABLESPACE "fast_ssd"`,
		`CREATE TABLE "public"."metrics_2026_01" PARTITION OF "public"."metrics" FOR VALUES FROM ('2026-01-01') TO ('2026-02-01') TABLESPACE "fast_ssd"`,
		`CREATE TABLE "public"."metrics_default" PARTITION OF "public"."metrics" DEFAULT`,
	} {
		if !strings.Contains(pgPrev.SQL, want) {
			t.Errorf("PG CREATE TABLE missing %q in:\n%s", want, pgPrev.SQL)
		}
	}

	// PG ALTER TABLE: SET LOGGED, SET (fillfactor = 90), DETACH PARTITION, add new child partition
	pgUpdated := pgTbl
	pgUpdated.Unlogged = false
	pgUpdated.Fillfactor = intPtr(90)
	pgUpdated.Partitions = []PartitionDef{
		{Name: "metrics_default", Values: "DEFAULT"},
		{Name: "metrics_2026_02", Values: "FROM ('2026-02-01') TO ('2026-03-01')"},
	}
	pgAlt, err := PreviewDDL(pgD, DDLChangeSpec{
		Action:        "alter_table",
		Schema:        "public",
		PreviousTable: &pgTbl,
		Table:         &pgUpdated,
	})
	if err != nil {
		t.Fatalf("PG alter_table failed: %v", err)
	}
	for _, want := range []string{
		`SET LOGGED`,
		`SET (fillfactor = 90)`,
		`DETACH PARTITION "public"."metrics_2026_01"`,
		`CREATE TABLE "public"."metrics_2026_02" PARTITION OF "public"."metrics"`,
	} {
		if !strings.Contains(pgAlt.SQL, want) {
			t.Errorf("PG ALTER TABLE missing %q in:\n%s", want, pgAlt.SQL)
		}
	}

	// 3. SQLite WITHOUT ROWID, STRICT + rebuild detection
	sqD := sqliteDialect{}
	sqTbl := TableInspect{
		Name:         "kv_store",
		Kind:         "table",
		WithoutRowID: true,
		Strict:       true,
		PrimaryKey:   []string{"k"},
		Columns: []ColumnDef{
			{Name: "k", Type: "TEXT", Nullable: false, PrimaryKey: true},
			{Name: "v", Type: "BLOB", Nullable: true},
		},
	}
	sqPrev, err := PreviewDDL(sqD, DDLChangeSpec{Action: "create_table", Table: &sqTbl})
	if err != nil {
		t.Fatalf("SQLite create_table failed: %v", err)
	}
	if !strings.Contains(sqPrev.SQL, ") WITHOUT ROWID, STRICT;") {
		t.Fatalf("expected WITHOUT ROWID, STRICT suffix, got:\n%s", sqPrev.SQL)
	}
	sqNoStrict := sqTbl
	sqNoStrict.Strict = false
	sqAlt, err := PreviewDDL(sqD, DDLChangeSpec{
		Action:        "alter_table",
		PreviousTable: &sqTbl,
		Table:         &sqNoStrict,
	})
	if err != nil {
		t.Fatalf("SQLite alter_table failed: %v", err)
	}
	if !strings.Contains(sqAlt.SQL, "__rd_tmp_kv_store") || !strings.Contains(sqAlt.SQL, "WITHOUT ROWID") {
		t.Fatalf("expected SQLite temp-table rebuild when toggling STRICT, got:\n%s", sqAlt.SQL)
	}

	// 4. Oracle TABLESPACE + COMPRESS + PARTITION BY
	oraD := oracleDialect{}
	oraTbl := TableInspect{
		Name:                "LEDGER",
		Kind:                "table",
		Tablespace:          "USERS",
		Compression:         "OLTP",
		PartitionStrategy:   "RANGE",
		PartitionExpression: "CREATED_AT",
		Columns:             []ColumnDef{{Name: "ID", Type: "NUMBER(19)", Nullable: false, PrimaryKey: true}},
		PrimaryKey:          []string{"ID"},
		Partitions:          []PartitionDef{{Name: "P_2026", Values: "TO_DATE('2027-01-01','YYYY-MM-DD')", Tablespace: "USERS"}},
	}
	oraPrev, err := PreviewDDL(oraD, DDLChangeSpec{Action: "create_table", Schema: "APP", Table: &oraTbl})
	if err != nil {
		t.Fatalf("Oracle create_table failed: %v", err)
	}
	for _, want := range []string{`TABLESPACE "USERS"`, `COMPRESS FOR OLTP`, `PARTITION BY RANGE (CREATED_AT)`, `PARTITION "P_2026" VALUES LESS THAN`} {
		if !strings.Contains(oraPrev.SQL, want) {
			t.Errorf("Oracle CREATE TABLE missing %q in:\n%s", want, oraPrev.SQL)
		}
	}

	// 5. ClickHouse PARTITION BY
	chD := clickHouseDialect{}
	chTbl := TableInspect{
		Name:                "logs",
		Kind:                "table",
		StorageEngine:       "MergeTree()",
		PartitionExpression: "toYYYYMM(ts)",
		PrimaryKey:          []string{"ts"},
		Columns:             []ColumnDef{{Name: "ts", Type: "DateTime", Nullable: false}},
	}
	chPrev, err := PreviewDDL(chD, DDLChangeSpec{Action: "create_table", Database: "default", Table: &chTbl})
	if err != nil {
		t.Fatalf("ClickHouse create_table failed: %v", err)
	}
	if !strings.Contains(chPrev.SQL, "PARTITION BY toYYYYMM(ts) ORDER BY (`ts`)") {
		t.Fatalf("unexpected ClickHouse CREATE TABLE:\n%s", chPrev.SQL)
	}
}

func TestWaveR2EightNewDDLActions(t *testing.T) {
	pgD := postgresDialect{}
	myD := mysqlDialect{engine: "mysql"}
	mariaD := mysqlDialect{engine: "mariadb"}
	sqD := sqliteDialect{}
	msD := mssqlDialect{}
	oraD := oracleDialect{}
	chD := clickHouseDialect{}

	// 1. refresh_materialized_view
	rPG, err := PreviewDDL(pgD, DDLChangeSpec{Action: "refresh_materialized_view", Schema: "public", ObjectName: "mv_sales", Concurrently: true, WithData: boolPtr(true)})
	if err != nil || !strings.Contains(rPG.SQL, `REFRESH MATERIALIZED VIEW CONCURRENTLY "public"."mv_sales" WITH DATA`) {
		t.Fatalf("unexpected PG refresh_materialized_view: %+v, err=%v", rPG, err)
	}
	rPGNoData, err := PreviewDDL(pgD, DDLChangeSpec{Action: "refresh_materialized_view", Schema: "public", ObjectName: "mv_sales", WithData: boolPtr(false)})
	if err != nil || !strings.Contains(rPGNoData.SQL, `WITH NO DATA`) {
		t.Fatalf("unexpected PG WITH NO DATA: %+v, err=%v", rPGNoData, err)
	}
	rOra, err := PreviewDDL(oraD, DDLChangeSpec{Action: "refresh_materialized_view", Schema: "APP", ObjectName: "MV_SALES"})
	if err != nil || !strings.Contains(rOra.SQL, `DBMS_MVIEW.REFRESH('APP.MV_SALES', 'C')`) {
		t.Fatalf("unexpected Oracle refresh_materialized_view: %+v, err=%v", rOra, err)
	}
	rCH, err := PreviewDDL(chD, DDLChangeSpec{Action: "refresh_materialized_view", Database: "analytics", ObjectName: "mv_hourly"})
	if err != nil || !strings.Contains(rCH.SQL, "SYSTEM REFRESH VIEW `analytics`.`mv_hourly`") {
		t.Fatalf("unexpected ClickHouse refresh_materialized_view: %+v, err=%v", rCH, err)
	}
	if _, err := PreviewDDL(sqD, DDLChangeSpec{Action: "refresh_materialized_view", ObjectName: "mv_x"}); err == nil {
		t.Fatal("expected SQLite refresh_materialized_view to fail with unsupported")
	}

	// 2. toggle_trigger
	ttPG, err := PreviewDDL(pgD, DDLChangeSpec{Action: "toggle_trigger", Schema: "public", ObjectName: "trg_audit", Table: &TableInspect{Name: "orders"}, Enabled: boolPtr(false)})
	if err != nil || !strings.Contains(ttPG.SQL, `ALTER TABLE "public"."orders" DISABLE TRIGGER "trg_audit"`) {
		t.Fatalf("unexpected PG toggle_trigger: %+v, err=%v", ttPG, err)
	}
	ttMS, err := PreviewDDL(msD, DDLChangeSpec{Action: "toggle_trigger", Schema: "dbo", ObjectName: "trg_audit", Table: &TableInspect{Name: "orders"}, Enabled: boolPtr(true)})
	if err != nil || !strings.Contains(ttMS.SQL, `ALTER TABLE [dbo].[orders] ENABLE TRIGGER [trg_audit]`) {
		t.Fatalf("unexpected MSSQL toggle_trigger: %+v, err=%v", ttMS, err)
	}
	ttOra, err := PreviewDDL(oraD, DDLChangeSpec{Action: "toggle_trigger", Schema: "APP", ObjectName: "TRG_AUDIT", Enabled: boolPtr(false)})
	if err != nil || !strings.Contains(ttOra.SQL, `ALTER TRIGGER "APP"."TRG_AUDIT" DISABLE`) {
		t.Fatalf("unexpected Oracle toggle_trigger: %+v, err=%v", ttOra, err)
	}
	if _, err := PreviewDDL(myD, DDLChangeSpec{Action: "toggle_trigger", ObjectName: "trg_audit", Enabled: boolPtr(false)}); err == nil {
		t.Fatal("expected MySQL toggle_trigger to return unsupported")
	}
	if _, err := PreviewDDL(sqD, DDLChangeSpec{Action: "toggle_trigger", ObjectName: "trg_audit", Enabled: boolPtr(false)}); err == nil {
		t.Fatal("expected SQLite toggle_trigger to return unsupported")
	}

	// 3. toggle_event
	teMy, err := PreviewDDL(myD, DDLChangeSpec{Action: "toggle_event", Database: "app", ObjectName: "ev_cleanup", Enabled: boolPtr(false)})
	if err != nil || !strings.Contains(teMy.SQL, "ALTER EVENT `app`.`ev_cleanup` DISABLE") {
		t.Fatalf("unexpected MySQL toggle_event: %+v, err=%v", teMy, err)
	}
	if _, err := PreviewDDL(pgD, DDLChangeSpec{Action: "toggle_event", ObjectName: "ev_cleanup", Enabled: boolPtr(true)}); err == nil {
		t.Fatal("expected PG toggle_event to return unsupported")
	}

	// 4. set_sequence_value
	svPG, err := PreviewDDL(pgD, DDLChangeSpec{Action: "set_sequence_value", Schema: "public", ObjectName: "order_seq", SequenceValue: int64Ptr(1000), SequenceIsCalled: boolPtr(false)})
	if err != nil || !strings.Contains(svPG.SQL, `SELECT setval('"public"."order_seq"', 1000, false)`) {
		t.Fatalf("unexpected PG set_sequence_value: %+v, err=%v", svPG, err)
	}
	svMaria, err := PreviewDDL(mariaD, DDLChangeSpec{Action: "set_sequence_value", Database: "app", ObjectName: "order_seq", SequenceValue: int64Ptr(500)})
	if err != nil || !strings.Contains(svMaria.SQL, "ALTER SEQUENCE `app`.`order_seq` RESTART WITH 500") {
		t.Fatalf("unexpected MariaDB set_sequence_value: %+v, err=%v", svMaria, err)
	}
	svMS, err := PreviewDDL(msD, DDLChangeSpec{Action: "set_sequence_value", Schema: "dbo", ObjectName: "order_seq", SequenceValue: int64Ptr(250)})
	if err != nil || !strings.Contains(svMS.SQL, "ALTER SEQUENCE [dbo].[order_seq] RESTART WITH 250") {
		t.Fatalf("unexpected MSSQL set_sequence_value: %+v, err=%v", svMS, err)
	}

	// 5. create_package / alter_package
	pkgOra, err := PreviewDDL(oraD, DDLChangeSpec{
		Action:      "alter_package",
		Schema:      "APP",
		ObjectName:  "PKG_ORDERS",
		PackageSpec: "PROCEDURE recalc(p_id IN NUMBER);",
		PackageBody: "PROCEDURE recalc(p_id IN NUMBER) IS BEGIN NULL; END;",
	})
	if err != nil || len(pkgOra.Statements) != 2 ||
		!strings.Contains(pkgOra.Statements[0], `CREATE OR REPLACE PACKAGE "APP"."PKG_ORDERS" AS`) ||
		!strings.Contains(pkgOra.Statements[1], `CREATE OR REPLACE PACKAGE BODY "APP"."PKG_ORDERS" AS`) {
		t.Fatalf("unexpected Oracle alter_package: %+v, err=%v", pkgOra, err)
	}

	// 6. create_synonym
	synOra, err := PreviewDDL(oraD, DDLChangeSpec{Action: "create_synonym", ObjectName: "ORDERS_PUB", SynonymTarget: "APP.ORDERS", IsPublic: true, OrReplace: true})
	if err != nil || !strings.Contains(synOra.SQL, `CREATE OR REPLACE PUBLIC SYNONYM "ORDERS_PUB" FOR APP.ORDERS`) {
		t.Fatalf("unexpected Oracle create_synonym: %+v, err=%v", synOra, err)
	}
	synMS, err := PreviewDDL(msD, DDLChangeSpec{Action: "create_synonym", Schema: "dbo", ObjectName: "syn_orders", SynonymTarget: "[sales].[orders]"})
	if err != nil || !strings.Contains(synMS.SQL, `CREATE SYNONYM [dbo].[syn_orders] FOR [sales].[orders]`) {
		t.Fatalf("unexpected MSSQL create_synonym: %+v, err=%v", synMS, err)
	}

	// 7. create_tablespace
	tsOra, err := PreviewDDL(oraD, DDLChangeSpec{Action: "create_tablespace", ObjectName: "TS_APP", Definition: "DATAFILE 'ts_app.dbf' SIZE 200M AUTOEXTEND ON"})
	if err != nil || !strings.Contains(tsOra.SQL, `CREATE TABLESPACE "TS_APP" DATAFILE 'ts_app.dbf' SIZE 200M AUTOEXTEND ON`) {
		t.Fatalf("unexpected Oracle create_tablespace: %+v, err=%v", tsOra, err)
	}
	tsPG, err := PreviewDDL(pgD, DDLChangeSpec{Action: "create_tablespace", ObjectName: "fast_ssd", Definition: "/mnt/nvme/pgdata"})
	if err != nil || !strings.Contains(tsPG.SQL, `CREATE TABLESPACE "fast_ssd" LOCATION '/mnt/nvme/pgdata'`) {
		t.Fatalf("unexpected PG create_tablespace: %+v, err=%v", tsPG, err)
	}
}

func TestWaveR2IntrospectParsers(t *testing.T) {
	// ParseSQLiteTableOptions
	w, s := ParseSQLiteTableOptions(`CREATE TABLE "t" ("strict" TEXT, "without" INT) WITHOUT ROWID, STRICT;`)
	if !w || !s {
		t.Fatalf("expected withoutRowID=true, strict=true; got %v, %v", w, s)
	}
	w2, s2 := ParseSQLiteTableOptions(`CREATE TABLE "t" ("strict" TEXT DEFAULT 'WITHOUT ROWID')`)
	if w2 || s2 {
		t.Fatalf("expected false positives prevented inside column defs; got %v, %v", w2, s2)
	}
	w3, s3 := ParseSQLiteTableOptions(`CREATE TABLE t (id INT PRIMARY KEY) STRICT -- comment`)
	if w3 || !s3 {
		t.Fatalf("expected withoutRowID=false, strict=true; got %v, %v", w3, s3)
	}

	// ParseMySQLCreateOptions & ParsePGRelOptions
	comp, ts := ParseMySQLCreateOptions(`row_format=DYNAMIC compression="LZ4" tablespace=ts_fast`)
	if comp != "LZ4" || ts != "ts_fast" {
		t.Fatalf("unexpected MySQL create options: comp=%q ts=%q", comp, ts)
	}
	ff, pgComp := ParsePGRelOptions("fillfactor=75,compression=lz4")
	if ff == nil || *ff != 75 || pgComp != "lz4" {
		t.Fatalf("unexpected PG reloptions: ff=%v comp=%q", ff, pgComp)
	}

	// ParsePGRoutineArgs
	params := ParsePGRoutineArgs(`IN p_user_id bigint, OUT p_total numeric(12,2), INOUT p_tag character varying DEFAULT 'none'::character varying, integer`)
	if len(params) != 4 {
		t.Fatalf("expected 4 parsed PG params, got %+v", params)
	}
	if params[0].Name != "p_user_id" || params[0].Mode != "IN" || params[0].Type != "bigint" {
		t.Errorf("unexpected param[0]: %+v", params[0])
	}
	if params[1].Name != "p_total" || params[1].Mode != "OUT" || params[1].Type != "numeric(12,2)" {
		t.Errorf("unexpected param[1]: %+v", params[1])
	}
	if params[2].Name != "p_tag" || params[2].Mode != "INOUT" || params[2].DefaultValue != "'none'::character varying" {
		t.Errorf("unexpected param[2]: %+v", params[2])
	}
	if params[3].Name != "$4" || params[3].Type != "integer" {
		t.Errorf("unexpected param[3]: %+v", params[3])
	}
}

func TestWaveR2MongoDiffAndEJSONSnapshotRoundTrip(t *testing.T) {
	// 1. Index diff
	srcIdx := []MongoIndexInfo{
		{Name: "_id_", KeysJSON: `{"_id": 1}`, Unique: true},
		{Name: "idx_email", KeysJSON: `{"email": 1}`, Unique: true},
		{Name: "idx_created", KeysJSON: `{"createdAt": -1}`},
	}
	dstIdx := []MongoIndexInfo{
		{Name: "_id_", KeysJSON: `{"_id":1}`, Unique: true},
		{Name: "idx_email", KeysJSON: `{"email":1}`, Unique: false}, // differs in unique
		{Name: "idx_legacy", KeysJSON: `{"legacy":1}`},
	}
	onlySrc, onlyDst := ComputeMongoIndexDiff(srcIdx, dstIdx)
	if len(onlySrc) != 2 || len(onlyDst) != 2 {
		t.Fatalf("unexpected index diff: onlySrc=%+v onlyDst=%+v", onlySrc, onlyDst)
	}

	// 2. Validation diff
	vdSame := ComputeMongoValidationDiff(
		MongoValidationResult{ValidatorJSON: `{ "a": 1, "b": 2 }`, ValidationLevel: "strict", ValidationAction: "error"},
		MongoValidationResult{ValidatorJSON: `{"b":2,"a":1}`, ValidationLevel: "strict", ValidationAction: "error"},
	)
	if vdSame.Different {
		t.Fatalf("expected equivalent validators to have Different=false: %+v", vdSame)
	}
	vdDiff := ComputeMongoValidationDiff(
		MongoValidationResult{ValidatorJSON: `{"$jsonSchema":{"required":["name"]}}`, ValidationLevel: "strict", ValidationAction: "error"},
		MongoValidationResult{ValidatorJSON: `{}`, ValidationLevel: "off", ValidationAction: "warn"},
	)
	if !vdDiff.Different {
		t.Fatalf("expected different validators to have Different=true")
	}

	// 3. Document diff (insert, update with exact changedFields, delete, identical with different field order)
	oid1 := bson.NewObjectID()
	oid2 := bson.NewObjectID()
	oid3 := bson.NewObjectID()
	oid4 := bson.NewObjectID()
	dec1, _ := bson.ParseDecimal128("128.50")
	dec2, _ := bson.ParseDecimal128("199.99")
	ts := bson.NewDateTimeFromTime(time.Date(2026, 12, 16, 10, 0, 0, 0, time.UTC))

	srcDocs := []bson.D{
		{{Key: "_id", Value: oid1}, {Key: "name", Value: "Alice"}, {Key: "amount", Value: dec1}, {Key: "createdAt", Value: ts}},
		{{Key: "_id", Value: oid2}, {Key: "name", Value: "Bob"}, {Key: "amount", Value: dec1}, {Key: "role", Value: "admin"}},
		{{Key: "_id", Value: oid3}, {Key: "name", Value: "Carol"}},
	}
	dstDocs := []bson.D{
		// Same as oid1 with reordered keys
		{{Key: "createdAt", Value: ts}, {Key: "amount", Value: dec1}, {Key: "name", Value: "Alice"}, {Key: "_id", Value: oid1}},
		// Updated oid2 (amount changed, role removed, extra added)
		{{Key: "_id", Value: oid2}, {Key: "name", Value: "Bob"}, {Key: "amount", Value: dec2}, {Key: "extra", Value: true}},
		// Only in target -> delete
		{{Key: "_id", Value: oid4}, {Key: "name", Value: "Dave"}},
	}

	stats, items := ComputeMongoDocDiff(srcDocs, dstDocs)
	if stats.Identical != 1 || stats.Inserted != 1 || stats.Updated != 1 || stats.Deleted != 1 || stats.ScannedSource != 3 || stats.ScannedTarget != 3 {
		t.Fatalf("unexpected mongo doc diff stats: %+v", stats)
	}
	if len(items) != 3 {
		t.Fatalf("expected 3 diff items, got %+v", items)
	}
	foundUpdate := false
	for _, it := range items {
		if it.ID == oid2.Hex() {
			foundUpdate = true
			if it.Status != "update" || strings.Join(it.ChangedFields, ",") != "amount,extra,role" {
				t.Fatalf("unexpected update diff item: %+v", it)
			}
		}
	}
	if !foundUpdate {
		t.Fatalf("missing update diff item for %s", oid2.Hex())
	}

	// 4. Streaming EJSON snapshot round-trip (both plain and gzip, including >100 KiB doc & special BSON types)
	largePayload := strings.Repeat("RelayDock-EJSON-", 8000) // ~128 KiB (>64 KiB Scanner limit)
	binVal := bson.Binary{Subtype: 0x00, Data: []byte{0x00, 0x01, 0x02, 0xff}}
	origDocs := []bson.D{
		{
			{Key: "_id", Value: oid1},
			{Key: "createdAt", Value: ts},
			{Key: "price", Value: dec1},
			{Key: "count", Value: int64(9007199254740993)},
			{Key: "raw", Value: binVal},
			{Key: "big", Value: largePayload},
		},
	}

	for _, compress := range []bool{false, true} {
		var buf bytes.Buffer
		colls, docs, written, err := WriteMongoEJSONSnapshot(&buf, "shop", compress, true, true,
			func(emitCollection func(string, []MongoIndexInfo, *MongoValidationResult) error, emitDoc func(bson.D) error) error {
				if err := emitCollection("orders", srcIdx, &MongoValidationResult{ValidatorJSON: `{"$jsonSchema":{"bsonType":"object"}}`, ValidationLevel: "moderate", ValidationAction: "warn"}); err != nil {
					return err
				}
				for _, d := range origDocs {
					if err := emitDoc(d); err != nil {
						return err
					}
				}
				return nil
			})
		if err != nil || colls != 1 || docs != 1 || written == 0 {
			t.Fatalf("WriteMongoEJSONSnapshot(compress=%v) failed: colls=%d docs=%d written=%d err=%v", compress, colls, docs, written, err)
		}

		var gotDB, gotColl string
		var gotIdxs []MongoIndexInfo
		var gotVal *MongoValidationResult
		var gotDocs []bson.D
		rColls, rDocs, err := ReadMongoEJSONSnapshot(
			bytes.NewReader(buf.Bytes()),
			func(db string) error { gotDB = db; return nil },
			func(name string, indexes []MongoIndexInfo, validation *MongoValidationResult) error {
				gotColl = name
				gotIdxs = indexes
				gotVal = validation
				return nil
			},
			func(collection string, doc bson.D) error {
				gotDocs = append(gotDocs, doc)
				return nil
			},
		)
		if err != nil || rColls != 1 || rDocs != 1 || gotDB != "shop" || gotColl != "orders" || len(gotIdxs) != 3 || gotVal == nil {
			t.Fatalf("ReadMongoEJSONSnapshot(compress=%v) failed: rColls=%d rDocs=%d db=%q coll=%q err=%v", compress, rColls, rDocs, gotDB, gotColl, err)
		}
		// Verify exact BSON type fidelity via ComputeMongoDocDiff!
		rtStats, rtItems := ComputeMongoDocDiff(origDocs, gotDocs)
		if rtStats.Identical != 1 || len(rtItems) != 0 {
			t.Fatalf("EJSON round-trip (compress=%v) lost BSON fidelity: stats=%+v items=%+v", compress, rtStats, rtItems)
		}
	}

	// Invalid header must be rejected
	if _, _, err := ReadMongoEJSONSnapshot(strings.NewReader(`{"not":"a backup"}`+"\n"), nil, nil, nil); err == nil {
		t.Fatal("expected invalid Mongo EJSON backup header to fail")
	}
}

func TestWaveR2RedisPureHelpersAndRESPCodec(t *testing.T) {
	// 1. RESP2 binary-safe encode & stream decode (embedded \r\n, NUL bytes, UTF-8, inline fallback)
	var wire bytes.Buffer
	wire.Write(EncodeRESPCommand("SET", "bin:key", "line1\r\nline2\x00中文"))
	wire.Write(EncodeRESPCommand("HSET", "user:1", "name", "Alice", "role", "ops"))
	wire.Write(EncodeRESPCommand("PEXPIRE", "user:1", "60000"))
	wire.WriteString("# inline comment ignored\nSET inline:key \"hello world\"\n")

	var decoded [][]string
	bytesRead, err := StreamRESPCommands(&wire, func(cmd []string) error {
		decoded = append(decoded, cmd)
		return nil
	})
	if err != nil || bytesRead == 0 || len(decoded) != 4 {
		t.Fatalf("StreamRESPCommands failed: len=%d bytes=%d err=%v", len(decoded), bytesRead, err)
	}
	if decoded[0][0] != "SET" || decoded[0][1] != "bin:key" || decoded[0][2] != "line1\r\nline2\x00中文" {
		t.Fatalf("binary-safe RESP round-trip mismatch: %q", decoded[0])
	}
	if decoded[3][0] != "SET" || decoded[3][1] != "inline:key" || decoded[3][2] != "hello world" {
		t.Fatalf("inline RESP fallback mismatch: %q", decoded[3])
	}

	// 2. Replay command blocklist
	for _, blocked := range []string{"FLUSHALL", "flushdb", "CONFIG", "SHUTDOWN", "DEBUG", "EVAL", "ACL", "MODULE", "BGSAVE"} {
		if !IsBlockedRedisReplayCommand(blocked) {
			t.Errorf("expected %q to be blocked during RESP import replay", blocked)
		}
	}
	for _, allowed := range []string{"SET", "HSET", "RPUSH", "SADD", "ZADD", "XADD", "PEXPIRE", "JSON.SET", "PFADD", "SETBIT", "GEOADD"} {
		if IsBlockedRedisReplayCommand(allowed) {
			t.Errorf("expected %q to be allowed during RESP import replay", allowed)
		}
	}

	// 3. Key prefix extraction & memory aggregation
	if p := ExtractRedisKeyPrefix("session:u1:token"); p != "session" {
		t.Fatalf("expected prefix 'session', got %q", p)
	}
	if p := ExtractRedisKeyPrefix("cache/images/logo"); p != "cache" {
		t.Fatalf("expected prefix 'cache', got %q", p)
	}
	if p := ExtractRedisKeyPrefix("standalone"); p != "(root)" {
		t.Fatalf("expected prefix '(root)', got %q", p)
	}

	total, byType, byPrefix, topKeys := AggregateRedisMemoryStats([]RedisKeySummary{
		{Key: "session:u1", Type: "hash", TTLSeconds: 300, MemoryBytes: int64Ptr(1200)},
		{Key: "session:u2", Type: "hash", TTLSeconds: 300, MemoryBytes: int64Ptr(800)},
		{Key: "cache:home", Type: "string", TTLSeconds: 60, MemoryBytes: int64Ptr(5000)},
		{Key: "active:today", Type: "bitmap", TTLSeconds: -1, MemoryBytes: int64Ptr(256)},
	}, 2)
	if total != 7256 || byType["hash"].Count != 2 || byType["hash"].Bytes != 2000 {
		t.Fatalf("unexpected memory aggregation: total=%d byType=%+v", total, byType)
	}
	if len(byPrefix) != 3 || byPrefix[0].Prefix != "cache" || byPrefix[0].TotalBytes != 5000 || byPrefix[1].Prefix != "session" {
		t.Fatalf("unexpected prefix stats: %+v", byPrefix)
	}
	if len(topKeys) != 2 || topKeys[0].Key != "cache:home" || topKeys[1].Key != "session:u1" {
		t.Fatalf("unexpected topKeys: %+v", topKeys)
	}

	// 4. Key diff
	diffItems, diffStats := ComputeRedisKeyDiff(
		map[string]RedisKeyFingerprint{
			"k:same": {Type: "string", TTL: -1, Digest: "aaa"},
			"k:diff": {Type: "string", TTL: 60, Digest: "bbb"},
			"k:src":  {Type: "hash", TTL: 120, Digest: "ccc"},
		},
		map[string]RedisKeyFingerprint{
			"k:same": {Type: "string", TTL: -1, Digest: "aaa"},
			"k:diff": {Type: "string", TTL: 30, Digest: "ddd"},
			"k:dst":  {Type: "list", TTL: -1, Digest: "eee"},
		},
	)
	if diffStats.Same != 1 || diffStats.Different != 1 || diffStats.OnlySource != 1 || diffStats.OnlyTarget != 1 || len(diffItems) != 4 {
		t.Fatalf("unexpected redis key diff: stats=%+v items=%+v", diffStats, diffItems)
	}

	// 5. Bitmap big-endian bit offset check (0x80 = bit 0, 0x01 = bit 7)
	rawBits := []byte{0x81, 0x40} // offsets 0, 7, 9
	if cnt := countBitsInBytes(rawBits); cnt != 3 {
		t.Fatalf("expected 3 set bits, got %d", cnt)
	}
	samples := sampleBitsFromBytes(rawBits, 10)
	if len(samples) != 3 || samples[0].Offset != 0 || samples[1].Offset != 7 || samples[2].Offset != 9 {
		t.Fatalf("unexpected bit samples: %+v", samples)
	}

	// 6. MapRedisScanType maps logical advanced types to native Redis SCAN TYPE filters
	scanTypeCases := map[string]string{
		"":          "",
		"none":      "",
		"unknown":   "",
		"bitmap":    "string",
		"hll":       "string",
		"geo":       "zset",
		"json":      "ReJSON-RL",
		"ReJSON-RL": "ReJSON-RL",
		"hash":      "hash",
		"stream":    "stream",
	}
	for in, want := range scanTypeCases {
		if got := MapRedisScanType(in); got != want {
			t.Errorf("MapRedisScanType(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestWaveR2PartitionValueNormalizationAllFormats(t *testing.T) {
	mysqlD := mysqlDialect{engine: "mysql"}
	pgD := postgresDialect{}
	oraD := oracleDialect{}

	// MySQL RANGE & RANGE COLUMNS — all input styles including frontend default "LESS THAN MAXVALUE"
	mysqlRangeCases := []struct {
		strategy string
		input    string
		want     string
	}{
		{"RANGE", "2027", "PARTITION `p` VALUES LESS THAN (2027)"},
		{"RANGE", "(2027)", "PARTITION `p` VALUES LESS THAN (2027)"},
		{"RANGE", "MAXVALUE", "PARTITION `p` VALUES LESS THAN MAXVALUE"},
		{"RANGE", "LESS THAN (2027)", "PARTITION `p` VALUES LESS THAN (2027)"},
		{"RANGE", "LESS THAN 2027", "PARTITION `p` VALUES LESS THAN (2027)"},
		{"RANGE", "LESS THAN MAXVALUE", "PARTITION `p` VALUES LESS THAN MAXVALUE"},
		{"RANGE", "VALUES LESS THAN (2027)", "PARTITION `p` VALUES LESS THAN (2027)"},
		{"RANGE", "VALUES LESS THAN MAXVALUE", "PARTITION `p` VALUES LESS THAN MAXVALUE"},
		{"RANGE COLUMNS", "LESS THAN MAXVALUE", "PARTITION `p` VALUES LESS THAN (MAXVALUE)"},
		{"RANGE COLUMNS", "'2027-01-01'", "PARTITION `p` VALUES LESS THAN ('2027-01-01')"},
		{"RANGE COLUMNS", "LESS THAN ('2027-01-01')", "PARTITION `p` VALUES LESS THAN ('2027-01-01')"},
		// MySQL LIST & LIST COLUMNS — including frontend default "IN (1)"
		{"LIST", "1, 2", "PARTITION `p` VALUES IN (1, 2)"},
		{"LIST", "(1, 2)", "PARTITION `p` VALUES IN (1, 2)"},
		{"LIST", "IN (1)", "PARTITION `p` VALUES IN (1)"},
		{"LIST", "IN (1, 2)", "PARTITION `p` VALUES IN (1, 2)"},
		{"LIST", "VALUES IN (1, 2)", "PARTITION `p` VALUES IN (1, 2)"},
		{"LIST COLUMNS", "IN ('us', 'eu')", "PARTITION `p` VALUES IN ('us', 'eu')"},
	}
	for _, tc := range mysqlRangeCases {
		got := formatMySQLPartitionDef(mysqlD, tc.strategy, PartitionDef{Name: "p", Values: tc.input})
		if got != tc.want {
			t.Errorf("MySQL %s (%q):\n got: %s\nwant: %s", tc.strategy, tc.input, got, tc.want)
		}
		if strings.Contains(got, "LESS THAN (LESS THAN") || strings.Contains(got, "IN (IN") {
			t.Errorf("MySQL double-wrapped SQL detected: %s", got)
		}
	}

	// Oracle RANGE & LIST
	oracleCases := []struct {
		strategy string
		input    string
		want     string
	}{
		{"RANGE", "2027", `PARTITION "P" VALUES LESS THAN (2027)`},
		{"RANGE", "MAXVALUE", `PARTITION "P" VALUES LESS THAN (MAXVALUE)`},
		{"RANGE", "LESS THAN MAXVALUE", `PARTITION "P" VALUES LESS THAN (MAXVALUE)`},
		{"RANGE", "LESS THAN (2027)", `PARTITION "P" VALUES LESS THAN (2027)`},
		{"RANGE", "VALUES LESS THAN (2027)", `PARTITION "P" VALUES LESS THAN (2027)`},
		{"RANGE", "TO_DATE('2027-01-01','YYYY-MM-DD')", `PARTITION "P" VALUES LESS THAN (TO_DATE('2027-01-01','YYYY-MM-DD'))`},
		{"LIST", "1, 2", `PARTITION "P" VALUES (1, 2)`},
		{"LIST", "(1, 2)", `PARTITION "P" VALUES (1, 2)`},
		{"LIST", "IN (1)", `PARTITION "P" VALUES (1)`},
		{"LIST", "VALUES IN (1, 2)", `PARTITION "P" VALUES (1, 2)`},
		{"LIST", "VALUES (1, 2)", `PARTITION "P" VALUES (1, 2)`},
		{"LIST", "DEFAULT", `PARTITION "P" VALUES (DEFAULT)`},
	}
	for _, tc := range oracleCases {
		clause := formatOraclePartitionClause(oraD, tc.strategy, "COL", []PartitionDef{{Name: "P", Values: tc.input}})
		if !strings.Contains(clause, tc.want) {
			t.Errorf("Oracle %s (%q):\n got: %s\nwant substring: %s", tc.strategy, tc.input, clause, tc.want)
		}
		if strings.Contains(clause, "LESS THAN (LESS THAN") || strings.Contains(clause, "VALUES (IN") {
			t.Errorf("Oracle double-wrapped SQL detected: %s", clause)
		}
	}

	// PostgreSQL RANGE, LIST, HASH
	pgCases := []struct {
		strategy string
		input    string
		want     string
	}{
		{"RANGE", "FROM ('2026-01-01') TO ('2027-01-01')", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`},
		{"RANGE", "FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES FROM ('2026-01-01') TO ('2027-01-01')`},
		{"RANGE", "LESS THAN MAXVALUE", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES FROM (MINVALUE) TO (MAXVALUE)`},
		{"RANGE", "LESS THAN (2027)", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES FROM (MINVALUE) TO (2027)`},
		{"RANGE", "DEFAULT", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" DEFAULT`},
		{"LIST", "1, 2", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES IN (1, 2)`},
		{"LIST", "(1, 2)", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES IN (1, 2)`},
		{"LIST", "IN (1)", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES IN (1)`},
		{"LIST", "IN ('a', 'b')", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES IN ('a', 'b')`},
		{"LIST", "FOR VALUES IN ('a')", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES IN ('a')`},
		{"LIST", "VALUES IN (1, 2)", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES IN (1, 2)`},
		{"HASH", "MODULUS 4, REMAINDER 0", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES WITH (MODULUS 4, REMAINDER 0)`},
		{"HASH", "(MODULUS 4, REMAINDER 0)", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES WITH (MODULUS 4, REMAINDER 0)`},
		{"HASH", "WITH (MODULUS 4, REMAINDER 0)", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES WITH (MODULUS 4, REMAINDER 0)`},
		{"HASH", "FOR VALUES WITH (MODULUS 4, REMAINDER 0)", `CREATE TABLE "public"."p" PARTITION OF "public"."parent" FOR VALUES WITH (MODULUS 4, REMAINDER 0)`},
	}
	for _, tc := range pgCases {
		got := formatPGPartitionChildSQL(pgD, "public", `"public"."parent"`, tc.strategy, PartitionDef{Name: "p", Values: tc.input})
		if got != tc.want {
			t.Errorf("PG %s (%q):\n got: %s\nwant: %s", tc.strategy, tc.input, got, tc.want)
		}
		if strings.Contains(got, "IN (IN") || strings.Contains(got, "WITH (WITH") || strings.Contains(got, "FOR VALUES FOR VALUES") {
			t.Errorf("PG double-wrapped SQL detected: %s", got)
		}
	}
}
