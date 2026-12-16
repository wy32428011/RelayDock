package driver

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"

	"remoteinstaller.local/core/internal/rpc"
)

// --- Strict Single-Flight Mock PinnedConn & RowStream for driver tests ---

type mockSliceStream struct {
	cols    []QueryColumn
	rows    [][]any
	idx     int
	err     error
	onClose func()
	once    sync.Once
}

func (s *mockSliceStream) Columns() []QueryColumn { return s.cols }
func (s *mockSliceStream) Next() bool {
	if s.idx >= len(s.rows) {
		return false
	}
	s.idx++
	return true
}
func (s *mockSliceStream) ScanRow(CellRegistrar) ([]any, error) {
	return s.rows[s.idx-1], nil
}
func (s *mockSliceStream) Err() error { return s.err }
func (s *mockSliceStream) Close() error {
	s.once.Do(func() {
		if s.onClose != nil {
			s.onClose()
		}
	})
	return nil
}

type mockBrowseIntrospector struct {
	inspectFn func(ctx context.Context, database, schema, kind, name string) (TableInspect, error)
}

func (m *mockBrowseIntrospector) ListObjects(context.Context, string, string, string, string, int, int) ([]ObjectSummary, int, bool, error) {
	return nil, 0, false, nil
}
func (m *mockBrowseIntrospector) InspectObject(ctx context.Context, database, schema, kind, name string) (TableInspect, error) {
	if m.inspectFn != nil {
		return m.inspectFn(ctx, database, schema, kind, name)
	}
	return TableInspect{}, rpc.Error("DB_NOT_FOUND", "not found")
}
func (m *mockBrowseIntrospector) GetDDL(context.Context, string, string, string, string) (string, error) {
	return "", nil
}
func (m *mockBrowseIntrospector) DropObject(context.Context, string, string, string, string, bool, bool) (string, error) {
	return "", nil
}
func (m *mockBrowseIntrospector) RenameObject(context.Context, string, string, string, string, string) (string, error) {
	return "", nil
}
func (m *mockBrowseIntrospector) TruncateTable(context.Context, string, string, string, bool, bool) (string, error) {
	return "", nil
}
func (m *mockBrowseIntrospector) BuildCompletionIndex(context.Context, string, string, string) (CompletionIndex, error) {
	return CompletionIndex{}, nil
}
func (m *mockBrowseIntrospector) MaintainObject(context.Context, string, string, string, string, string) (MaintainObjectResult, error) {
	return MaintainObjectResult{}, nil
}
func (m *mockBrowseIntrospector) Dependencies(context.Context, string, string, string, string, string) (DependenciesResult, error) {
	return DependenciesResult{}, nil
}

type strictSingleFlightPinnedConn struct {
	dialect       Dialect
	intro         MetaIntrospector
	dbName        string
	schemaName    string
	inTx          bool
	readOnly      bool
	activeStreams atomic.Int32
	useDBCalls    []string
	useDBErr      error
	queries       []string
	queryFn       func(sqlText string, args []any) (RowStream, error)
}

func (c *strictSingleFlightPinnedConn) Engine() string             { return c.dialect.Engine() }
func (c *strictSingleFlightPinnedConn) Capabilities() Capabilities { return Capabilities{Transactions: true} }
func (c *strictSingleFlightPinnedConn) ServerVersion() string      { return "mock" }
func (c *strictSingleFlightPinnedConn) DatabaseName() string       { return c.dbName }
func (c *strictSingleFlightPinnedConn) SchemaName() string         { return c.schemaName }
func (c *strictSingleFlightPinnedConn) ReadOnly() bool             { return c.readOnly }
func (c *strictSingleFlightPinnedConn) Dialect() Dialect           { return c.dialect }
func (c *strictSingleFlightPinnedConn) Ping(context.Context) error { return nil }
func (c *strictSingleFlightPinnedConn) UseDatabase(_ context.Context, database, schema string) error {
	c.useDBCalls = append(c.useDBCalls, database)
	if c.useDBErr != nil {
		return c.useDBErr
	}
	if database != "" {
		c.dbName = database
	}
	if schema != "" {
		c.schemaName = schema
	}
	return nil
}
func (c *strictSingleFlightPinnedConn) TxBegin(context.Context, bool, string) error   { c.inTx = true; return nil }
func (c *strictSingleFlightPinnedConn) TxCommit(context.Context) error                { c.inTx = false; return nil }
func (c *strictSingleFlightPinnedConn) TxRollback(context.Context, string) error      { c.inTx = false; return nil }
func (c *strictSingleFlightPinnedConn) TxSavepoint(context.Context, string, string) error { return nil }
func (c *strictSingleFlightPinnedConn) InTransaction() bool                           { return c.inTx }
func (c *strictSingleFlightPinnedConn) Savepoints() []string                          { return nil }
func (c *strictSingleFlightPinnedConn) Query(_ context.Context, sqlText string, args ...any) (RowStream, error) {
	if c.activeStreams.Load() > 0 {
		return nil, rpc.Error("DB_QUERY_FAILED", "wire collision: previous RowStream was not closed before Query")
	}
	c.queries = append(c.queries, sqlText)
	st, err := c.queryFn(sqlText, args)
	if err != nil {
		return nil, err
	}
	c.activeStreams.Add(1)
	if ms, ok := st.(*mockSliceStream); ok {
		prev := ms.onClose
		ms.onClose = func() {
			c.activeStreams.Add(-1)
			if prev != nil {
				prev()
			}
		}
	}
	return st, nil
}
func (c *strictSingleFlightPinnedConn) Exec(context.Context, string, ...any) (int64, string, error) {
	return 0, "", nil
}
func (c *strictSingleFlightPinnedConn) CancelActive(context.Context) error { return nil }
func (c *strictSingleFlightPinnedConn) Explain(context.Context, string, bool, string) (ExplainResult, error) {
	return ExplainResult{}, nil
}
func (c *strictSingleFlightPinnedConn) Introspector() MetaIntrospector { return c.intro }
func (c *strictSingleFlightPinnedConn) KV() KVExecutor                 { return nil }
func (c *strictSingleFlightPinnedConn) Document() DocumentExecutor     { return nil }
func (c *strictSingleFlightPinnedConn) Close() error                   { return nil }

func TestBrowseTableClosesStreamBeforeCountTotal(t *testing.T) {
	conn := &strictSingleFlightPinnedConn{
		dialect: mysqlDialect{engine: "mysql"},
		dbName:  "shop",
		intro: &mockBrowseIntrospector{
			inspectFn: func(_ context.Context, db, _, kind, name string) (TableInspect, error) {
				return TableInspect{
					Database:   db,
					Name:       name,
					Kind:       "table",
					PrimaryKey: []string{"id"},
					Columns: []ColumnDef{
						{Name: "id", Type: "bigint", CanonicalType: "int", PrimaryKey: true},
						{Name: "title", Type: "varchar(64)", CanonicalType: "string"},
					},
				}, nil
			},
		},
	}
	conn.queryFn = func(sqlText string, args []any) (RowStream, error) {
		if strings.HasPrefix(sqlText, "SELECT COUNT(*)") {
			return &mockSliceStream{
				cols: []QueryColumn{{Name: "COUNT(*)"}},
				rows: [][]any{{int64(5)}},
			}, nil
		}
		// Must use literal LIMIT 3 OFFSET 0 with 0 args!
		if len(args) != 0 || !strings.Contains(sqlText, "LIMIT 3 OFFSET 0") {
			return nil, fmt.Errorf("expected literal LIMIT 3 OFFSET 0 with 0 args, got sql=%q args=%v", sqlText, args)
		}
		// Yield 3 rows while limit=2 so BrowseTable breaks early (hasMore=true) with an unread row!
		return &mockSliceStream{
			cols: []QueryColumn{{Name: "id"}, {Name: "title"}},
			rows: [][]any{{int64(1), "a"}, {int64(2), "b"}, {int64(3), "c"}},
		}, nil
	}

	res, err := BrowseTable(context.Background(), conn, DataBrowseSpec{
		Database:   "shop",
		Table:      "orders",
		Limit:      2,
		Offset:     0,
		CountTotal: true,
	}, nil)
	if err != nil {
		t.Fatalf("BrowseTable failed (stream likely left open before COUNT): %v", err)
	}
	if len(res.Rows) != 2 || !res.HasMore {
		t.Fatalf("expected 2 rows with hasMore=true, got len=%d hasMore=%v", len(res.Rows), res.HasMore)
	}
	if res.TotalRows == nil || *res.TotalRows != 5 {
		t.Fatalf("expected totalRows=5, got %v", res.TotalRows)
	}
	if conn.activeStreams.Load() != 0 {
		t.Fatalf("expected 0 active streams after BrowseTable, got %d", conn.activeStreams.Load())
	}
}

func TestBrowseTableResilientInspectFallbackAndMultiDBAndOracleRownum(t *testing.T) {
	// 1. Resilient InspectObject fallback on non-DB_NOT_FOUND error when filterless.
	t.Run("resilient_fallback_on_permission_error", func(t *testing.T) {
		conn := &strictSingleFlightPinnedConn{
			dialect: mysqlDialect{engine: "mysql"},
			dbName:  "restricted_db",
			intro: &mockBrowseIntrospector{
				inspectFn: func(context.Context, string, string, string, string) (TableInspect, error) {
					return TableInspect{}, rpc.Error("DB_QUERY_FAILED", "SELECT command denied to user for table information_schema.TABLES")
				},
			},
			queryFn: func(sqlText string, args []any) (RowStream, error) {
				if !strings.HasPrefix(sqlText, "SELECT * FROM `restricted_db`.`secrets`") {
					return nil, fmt.Errorf("expected SELECT * fallback, got %q", sqlText)
				}
				return &mockSliceStream{
					cols: []QueryColumn{{Name: "k"}, {Name: "v"}},
					rows: [][]any{{"a", "1"}},
				}, nil
			},
		}
		res, err := BrowseTable(context.Background(), conn, DataBrowseSpec{
			Database: "restricted_db",
			Table:    "secrets",
			Limit:    10,
		}, nil)
		if err != nil {
			t.Fatalf("expected fallback SELECT * to succeed, got %v", err)
		}
		if res.Editable || len(res.Rows) != 1 {
			t.Fatalf("expected read-only fallback with 1 row, got editable=%v rows=%d", res.Editable, len(res.Rows))
		}
	})

	// 2. DB_NOT_FOUND must NOT fall back to SELECT *.
	t.Run("no_fallback_on_not_found", func(t *testing.T) {
		conn := &strictSingleFlightPinnedConn{
			dialect: mysqlDialect{engine: "mysql"},
			dbName:  "app",
			intro: &mockBrowseIntrospector{
				inspectFn: func(context.Context, string, string, string, string) (TableInspect, error) {
					return TableInspect{}, rpc.Error("DB_NOT_FOUND", "table does not exist")
				},
			},
			queryFn: func(string, []any) (RowStream, error) {
				t.Fatal("Query should not be invoked when InspectObject returns DB_NOT_FOUND")
				return nil, nil
			},
		}
		_, err := BrowseTable(context.Background(), conn, DataBrowseSpec{Database: "app", Table: "missing"}, nil)
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_NOT_FOUND" {
			t.Fatalf("expected DB_NOT_FOUND, got %v", err)
		}
	})

	// 3. Fallback chain: table -> view -> materialized_view.
	t.Run("materialized_view_inspect_fallback", func(t *testing.T) {
		var kinds []string
		conn := &strictSingleFlightPinnedConn{
			dialect: postgresDialect{},
			dbName:  "analytics",
			schemaName: "public",
			intro: &mockBrowseIntrospector{
				inspectFn: func(_ context.Context, db, sc, kind, name string) (TableInspect, error) {
					kinds = append(kinds, kind)
					if kind == "materialized_view" {
						return TableInspect{
							Database: db, Schema: sc, Name: name, Kind: "materialized_view",
							Columns: []ColumnDef{{Name: "day", Type: "date"}},
						}, nil
					}
					return TableInspect{}, rpc.Error("DB_NOT_FOUND", "not "+kind)
				},
			},
			queryFn: func(string, []any) (RowStream, error) {
				return &mockSliceStream{cols: []QueryColumn{{Name: "day"}}, rows: [][]any{{"2026-01-01"}}}, nil
			},
		}
		res, err := BrowseTable(context.Background(), conn, DataBrowseSpec{Database: "analytics", Schema: "public", Table: "mv_sales"}, nil)
		if err != nil {
			t.Fatalf("expected materialized_view browse to succeed, got %v", err)
		}
		if !reflect.DeepEqual(kinds, []string{"table", "view", "materialized_view"}) {
			t.Fatalf("unexpected InspectObject fallback sequence: %v", kinds)
		}
		if res.Editable {
			t.Fatal("materialized_view must not be editable")
		}
	})

	// 4. Multi-DB auto-switch for PG (switches DB when not in tx) and MySQL (best-effort when empty).
	t.Run("multidb_auto_switch_pg_and_mysql", func(t *testing.T) {
		pgConn := &strictSingleFlightPinnedConn{
			dialect:    postgresDialect{},
			dbName:     "postgres",
			schemaName: "public",
			intro: &mockBrowseIntrospector{
				inspectFn: func(_ context.Context, db, sc, _, name string) (TableInspect, error) {
					return TableInspect{Database: db, Schema: sc, Name: name, Kind: "table", Columns: []ColumnDef{{Name: "id"}}}, nil
				},
			},
			queryFn: func(string, []any) (RowStream, error) {
				return &mockSliceStream{cols: []QueryColumn{{Name: "id"}}, rows: [][]any{{int64(1)}}}, nil
			},
		}
		if _, err := BrowseTable(context.Background(), pgConn, DataBrowseSpec{Database: "billing", Schema: "public", Table: "invoices"}, nil); err != nil {
			t.Fatalf("PG cross-DB browse failed: %v", err)
		}
		if len(pgConn.useDBCalls) != 1 || pgConn.useDBCalls[0] != "billing" || pgConn.dbName != "billing" {
			t.Fatalf("expected PG UseDatabase('billing'), got calls=%v cur=%q", pgConn.useDBCalls, pgConn.dbName)
		}

		// MySQL best-effort when conn.DatabaseName() == "" does not fail BrowseTable even if UseDatabase errors.
		myConn := &strictSingleFlightPinnedConn{
			dialect:  mysqlDialect{engine: "mysql"},
			dbName:   "",
			useDBErr: rpc.Error("DB_QUERY_FAILED", "access denied for USE"),
			intro: &mockBrowseIntrospector{
				inspectFn: func(_ context.Context, db, _, _, name string) (TableInspect, error) {
					return TableInspect{Database: db, Name: name, Kind: "table", Columns: []ColumnDef{{Name: "id"}}}, nil
				},
			},
			queryFn: func(string, []any) (RowStream, error) {
				return &mockSliceStream{cols: []QueryColumn{{Name: "id"}}, rows: [][]any{{int64(1)}}}, nil
			},
		}
		if _, err := BrowseTable(context.Background(), myConn, DataBrowseSpec{Database: "orders", Table: "items"}, nil); err != nil {
			t.Fatalf("MySQL best-effort UseDatabase should not fail BrowseTable: %v", err)
		}
		if len(myConn.useDBCalls) != 1 || myConn.useDBCalls[0] != "orders" {
			t.Fatalf("expected best-effort UseDatabase('orders'), got %v", myConn.useDBCalls)
		}
	})

	// 5. Oracle ORA-00933 automatic retry with BuildOracleRownumSQL and synthetic rd_rn stripping.
	t.Run("oracle_ora00933_rownum_retry", func(t *testing.T) {
		conn := &strictSingleFlightPinnedConn{
			dialect:    oracleDialect{},
			schemaName: "HR",
			intro: &mockBrowseIntrospector{
				inspectFn: func(_ context.Context, _, sc, _, name string) (TableInspect, error) {
					return TableInspect{
						Schema: sc, Name: name, Kind: "table", PrimaryKey: []string{"ID"},
						Columns: []ColumnDef{{Name: "ID", Type: "NUMBER"}, {Name: "NAME", Type: "VARCHAR2(50)"}},
					}, nil
				},
			},
		}
		conn.queryFn = func(sqlText string, args []any) (RowStream, error) {
			if strings.Contains(sqlText, "FETCH FIRST") {
				return nil, rpc.Error("DB_QUERY_FAILED", "ORA-00933: SQL command not properly ended")
			}
			if !strings.Contains(sqlText, "ROWNUM <=") {
				return nil, fmt.Errorf("expected BuildOracleRownumSQL retry, got %q", sqlText)
			}
			return &mockSliceStream{
				cols: []QueryColumn{{Name: "ID"}, {Name: "NAME"}, {Name: "RD_RN"}},
				rows: [][]any{{int64(10), "Alice", int64(1)}},
			}, nil
		}
		res, err := BrowseTable(context.Background(), conn, DataBrowseSpec{Schema: "HR", Table: "EMP", Limit: 20}, nil)
		if err != nil {
			t.Fatalf("expected Oracle ORA-00933 retry to succeed, got %v", err)
		}
		if len(conn.queries) != 2 || len(res.Columns) != 2 || len(res.Rows) != 1 || len(res.Rows[0]) != 2 {
			t.Fatalf("unexpected Oracle retry result: queries=%d cols=%+v rows=%+v", len(conn.queries), res.Columns, res.Rows)
		}
	})
}

// --- Mock pgQueryer for PostgreSQL InspectObject SQL hardening verification ---

type mockPGRow struct {
	scanFn func(dest ...any) error
}

func (r mockPGRow) Scan(dest ...any) error { return r.scanFn(dest...) }

type mockPGRows struct {
	rows    [][]any
	idx     int
	err     error
	closed  bool
	onClose func()
}

func (r *mockPGRows) Close() {
	if !r.closed {
		r.closed = true
		if r.onClose != nil {
			r.onClose()
		}
	}
}
func (r *mockPGRows) Err() error                               { return r.err }
func (r *mockPGRows) CommandTag() pgconn.CommandTag            { return pgconn.CommandTag{} }
func (r *mockPGRows) FieldDescriptions() []pgconn.FieldDescription { return nil }
func (r *mockPGRows) Next() bool {
	if r.closed || r.idx >= len(r.rows) {
		return false
	}
	r.idx++
	return true
}
func (r *mockPGRows) Scan(dest ...any) error {
	row := r.rows[r.idx-1]
	for i := range dest {
		dv := reflect.ValueOf(dest[i])
		if dv.Kind() != reflect.Ptr {
			return fmt.Errorf("dest[%d] not pointer", i)
		}
		if row[i] == nil {
			dv.Elem().Set(reflect.Zero(dv.Elem().Type()))
		} else {
			dv.Elem().Set(reflect.ValueOf(row[i]))
		}
	}
	return nil
}
func (r *mockPGRows) Values() ([]any, error) { return r.rows[r.idx-1], nil }
func (r *mockPGRows) RawValues() [][]byte    { return nil }
func (r *mockPGRows) Conn() *pgx.Conn        { return nil }
func (r *mockPGRows) TypeMap() *pgtype.Map   { return nil }

type mockPGQueryer struct {
	relKind      string
	sizeQueryErr error
	openRows     int
	queries      []string
	rowQueries   []string
	overlapErr   error
}

func (m *mockPGQueryer) Query(_ context.Context, sqlText string, _ ...any) (pgx.Rows, error) {
	if m.openRows > 0 {
		m.overlapErr = fmt.Errorf("previous pgx.Rows was still open when executing: %s", sqlText)
		return nil, m.overlapErr
	}
	m.queries = append(m.queries, sqlText)
	m.openRows++
	onClose := func() { m.openRows-- }

	switch {
	case strings.Contains(sqlText, "WHERE ix.indisprimary"):
		return &mockPGRows{
			rows:    [][]any{{"tenant_id"}, {"id"}},
			onClose: onClose,
		}, nil
	case strings.Contains(sqlText, "FROM pg_attribute a"):
		var nilStr *string
		return &mockPGRows{
			rows: [][]any{
				{"tenant_id", "bigint", false, nilStr, "tenant", 1},
				{"id", "bigint", false, nilStr, "pk", 2},
			},
			onClose: onClose,
		}, nil
	default:
		return &mockPGRows{onClose: onClose}, nil
	}
}

func (m *mockPGQueryer) QueryRow(_ context.Context, sqlText string, _ ...any) pgx.Row {
	if m.openRows > 0 {
		m.overlapErr = fmt.Errorf("previous pgx.Rows was still open when executing QueryRow: %s", sqlText)
		return mockPGRow{scanFn: func(...any) error { return m.overlapErr }}
	}
	m.rowQueries = append(m.rowQueries, sqlText)
	if strings.Contains(sqlText, "pg_relation_size") {
		if m.sizeQueryErr != nil {
			return mockPGRow{scanFn: func(...any) error { return m.sizeQueryErr }}
		}
		return mockPGRow{scanFn: func(dest ...any) error {
			*(dest[0].(*int64)) = 4096
			*(dest[1].(*int64)) = 2048
			return nil
		}}
	}
	if strings.Contains(sqlText, "pg_get_viewdef") {
		return mockPGRow{scanFn: func(dest ...any) error {
			*(dest[0].(*string)) = "SELECT 1"
			return nil
		}}
	}
	return mockPGRow{scanFn: func(dest ...any) error {
		*(dest[0].(*uint32)) = 16384
		*(dest[1].(*string)) = m.relKind
		*(dest[2].(*string)) = "p"
		*(dest[3].(*string)) = ""
		*(dest[4].(*string)) = ""
		*(dest[5].(*int64)) = 100
		*(dest[6].(*string)) = "comment"
		return nil
	}}
}

func (m *mockPGQueryer) Exec(context.Context, string, ...any) (pgconn.CommandTag, error) {
	return pgconn.CommandTag{}, nil
}

func TestPostgresInspectObjectSQLHardening(t *testing.T) {
	// Case 1: Normal table ('r'), even if best-effort pg_relation_size fails (e.g. restricted role / fork)
	mq := &mockPGQueryer{
		relKind:      "r",
		sizeQueryErr: errors.New("permission denied for function pg_relation_size"),
	}
	intro := &pgIntrospector{q: mq, dialect: postgresDialect{}, defaultSchema: "public"}
	insp, err := intro.InspectObject(context.Background(), "appdb", "public", "table", "orders")
	if err != nil {
		t.Fatalf("InspectObject(table) should succeed even if pg_relation_size fails: %v", err)
	}
	if mq.overlapErr != nil {
		t.Fatalf("rows overlap detected (colRows not closed before idxRows): %v", mq.overlapErr)
	}
	if !reflect.DeepEqual(insp.PrimaryKey, []string{"tenant_id", "id"}) {
		t.Fatalf("expected ordered composite PK [tenant_id id], got %v", insp.PrimaryKey)
	}
	if len(mq.rowQueries) < 2 {
		t.Fatalf("expected mandatory pg_class query + best-effort size query, got %v", mq.rowQueries)
	}
	if strings.Contains(mq.rowQueries[0], "pg_relation_size") || strings.Contains(mq.rowQueries[0], "pg_indexes_size") {
		t.Fatalf("mandatory pg_class query must NOT call pg_relation_size/pg_indexes_size: %s", mq.rowQueries[0])
	}
	foundLATERAL := false
	for _, q := range mq.queries {
		if strings.Contains(q, "array_position") {
			t.Fatalf("PK query must NOT use array_position on int2vector: %s", q)
		}
		if strings.Contains(q, "JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS k(attnum, ord) ON k.attnum = a.attnum") &&
			strings.Contains(q, "ORDER BY k.ord") {
			foundLATERAL = true
		}
	}
	if !foundLATERAL {
		t.Fatalf("expected PK query to use JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY ... ORDER BY k.ord, got: %v", mq.queries)
	}

	// Case 2: Views ('v') and foreign tables ('f') must NEVER invoke pg_relation_size / pg_indexes_size.
	for _, rk := range []string{"v", "f"} {
		vmq := &mockPGQueryer{relKind: rk}
		vIntro := &pgIntrospector{q: vmq, dialect: postgresDialect{}, defaultSchema: "public"}
		if _, err := vIntro.InspectObject(context.Background(), "appdb", "public", "table", "v_orders"); err != nil {
			t.Fatalf("InspectObject(relKind=%s) failed: %v", rk, err)
		}
		for _, rq := range vmq.rowQueries {
			if strings.Contains(rq, "pg_relation_size") || strings.Contains(rq, "pg_indexes_size") {
				t.Fatalf("relKind=%s must never query pg_relation_size/pg_indexes_size, got: %s", rk, rq)
			}
		}
	}
}

func TestBuildPaginatedSelectSQLLiteralLimits(t *testing.T) {
	dialects := []Dialect{
		mysqlDialect{engine: "mysql"},
		mysqlDialect{engine: "mariadb"},
		aliasDialect{engine: "tidb", Dialect: mysqlDialect{engine: "mysql"}},
		aliasDialect{engine: "oceanbase_mysql", Dialect: mysqlDialect{engine: "mysql"}},
		postgresDialect{},
		aliasDialect{engine: "kingbase", Dialect: postgresDialect{}},
		aliasDialect{engine: "opengauss", Dialect: postgresDialect{}},
		sqliteDialect{},
		clickHouseDialect{},
	}

	for _, d := range dialects {
		// Filterless browse: 0 args total, literal LIMIT 201 OFFSET 0
		sql0, args0 := BuildPaginatedSelectSQL(d, "*", d.QuoteTable("app", "", "users"), "", "", "", nil, 201, 0)
		if len(args0) != 0 {
			t.Fatalf("engine=%s: expected 0 args for filterless query, got %v (%s)", d.Engine(), args0, sql0)
		}
		if !strings.HasSuffix(sql0, " LIMIT 201 OFFSET 0") {
			t.Fatalf("engine=%s: expected literal LIMIT 201 OFFSET 0, got %s", d.Engine(), sql0)
		}

		// Filtered browse: preserves only filter args (0 extra args for LIMIT/OFFSET)
		sql1, args1 := BuildPaginatedSelectSQL(d, "*", d.QuoteTable("app", "", "users"), " WHERE status = "+d.Placeholder(1), "", "", []any{"active"}, 51, 100)
		if len(args1) != 1 || args1[0] != "active" {
			t.Fatalf("engine=%s: expected only baseArgs [active], got %v", d.Engine(), args1)
		}
		if !strings.HasSuffix(sql1, " LIMIT 51 OFFSET 100") {
			t.Fatalf("engine=%s: expected literal LIMIT 51 OFFSET 100, got %s", d.Engine(), sql1)
		}

		// Negative limit/offset clamped to 0
		sqlNeg, argsNeg := BuildPaginatedSelectSQL(d, "*", d.QuoteTable("app", "", "users"), "", "", "", nil, -5, -10)
		if len(argsNeg) != 0 || !strings.HasSuffix(sqlNeg, " LIMIT 0 OFFSET 0") {
			t.Fatalf("engine=%s: expected clamped LIMIT 0 OFFSET 0, got %s args=%v", d.Engine(), sqlNeg, argsNeg)
		}
	}
}

type mockSQLiteQueryer struct {
	db     *sql.DB
	rowSQL string
	dbVal  string
}

func (m *mockSQLiteQueryer) QueryContext(context.Context, string, ...any) (*sql.Rows, error) {
	return nil, errors.New("unused")
}
func (m *mockSQLiteQueryer) QueryRowContext(_ context.Context, query string, _ ...any) *sql.Row {
	m.rowSQL = query
	return m.db.QueryRow("SELECT ?", m.dbVal)
}
func (m *mockSQLiteQueryer) ExecContext(context.Context, string, ...any) (sql.Result, error) {
	return nil, errors.New("unused")
}

func TestMSSQLCrossDBPrefixAndMySQLResolveDBCtx(t *testing.T) {
	ms := &mssqlIntrospector{dialect: mssqlDialect{}, defaultDB: "master", defaultSchema: "dbo"}
	if got := ms.sysPrefix(""); got != "sys." {
		t.Fatalf("expected sys., got %q", got)
	}
	if got := ms.sysPrefix("MASTER"); got != "sys." {
		t.Fatalf("expected sys. for same DB case-insensitive, got %q", got)
	}
	if got := ms.sysPrefix("SalesDB"); got != "[SalesDB].sys." {
		t.Fatalf("expected [SalesDB].sys., got %q", got)
	}

	memDB, err := sql.Open("sqlite", ":memory:")
	if err != nil {
		t.Fatal(err)
	}
	defer memDB.Close()
	mq := &mockSQLiteQueryer{db: memDB, dbVal: "active_mysql_db"}
	my := &mysqlIntrospector{q: mq, dialect: mysqlDialect{engine: "mysql"}, defaultDB: ""}
	if got := my.resolveDBCtx(context.Background(), "explicit_db"); got != "explicit_db" {
		t.Fatalf("expected explicit_db, got %q", got)
	}
	if mq.rowSQL != "" {
		t.Fatalf("should not query DATABASE() when explicit database provided, got %q", mq.rowSQL)
	}
	if got := my.resolveDBCtx(context.Background(), ""); got != "active_mysql_db" {
		t.Fatalf("expected fallback DATABASE() result active_mysql_db, got %q", got)
	}
	if !strings.Contains(mq.rowSQL, "COALESCE(DATABASE(), '')") {
		t.Fatalf("expected COALESCE(DATABASE(), '') query, got %q", mq.rowSQL)
	}
}
