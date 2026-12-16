package syncengine

import (
	"slices"
	"strings"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
)

func TestTopoSortTablesDAGSelfRefAndCycle(t *testing.T) {
	// Multi-level DAG: orgs -> departments -> employees -> audit_logs, plus self-ref on employees
	tables := []string{"audit_logs", "employees", "departments", "orgs"}
	deps := map[string][]string{
		"departments": {"orgs"},
		"employees":   {"departments", "employees"}, // self-reference should be ignored
		"audit_logs":  {"employees"},
	}
	order, warns := TopoSortTables(tables, deps)
	if len(warns) != 0 {
		t.Fatalf("unexpected warnings for acyclic DAG: %v", warns)
	}
	want := []string{"orgs", "departments", "employees", "audit_logs"}
	if !slices.Equal(order, want) {
		t.Fatalf("got order %v, want %v", order, want)
	}

	// Cycle: a -> b -> a, plus independent root c
	cycOrder, cycWarns := TopoSortTables([]string{"a", "b", "c"}, map[string][]string{
		"a": {"b"},
		"b": {"a"},
	})
	if len(cycWarns) == 0 || !strings.Contains(cycWarns[0], "循环依赖") {
		t.Fatalf("expected cycle warning, got %v", cycWarns)
	}
	if len(cycOrder) != 3 || cycOrder[0] != "c" {
		t.Fatalf("expected root 'c' first and all 3 tables preserved, got %v", cycOrder)
	}
}

func TestCrossEngineTypeMappingAndNarrowing(t *testing.T) {
	intPtr := func(v int) *int { return &v }

	col := driver.ColumnDef{
		Name:          "amount",
		Type:          "DECIMAL(18,4)",
		CanonicalType: "decimal",
		Precision:     intPtr(18),
		Scale:         intPtr(4),
	}
	if got := MapColumnTypeForTarget("mysql", "postgresql", col, nil); got != "NUMERIC(18,4)" {
		t.Fatalf("mysql->pg decimal = %q", got)
	}
	if got := MapColumnTypeForTarget("mysql", "sqlite", col, nil); got != "REAL" {
		t.Fatalf("mysql->sqlite decimal = %q", got)
	}
	if got := MapColumnTypeForTarget("mysql", "oracle", col, nil); got != "NUMBER(18,4)" {
		t.Fatalf("mysql->oracle decimal = %q", got)
	}
	if got := MapColumnTypeForTarget("mysql", "postgresql", col, map[string]string{"decimal": "MONEY"}); got != "MONEY" {
		t.Fatalf("type override failed: got %q", got)
	}

	// Narrowing checks
	if !IsTypeNarrowing(
		driver.ColumnDef{Name: "title", Type: "VARCHAR(255)", Nullable: true},
		driver.ColumnDef{Name: "title", Type: "VARCHAR(32)", Nullable: true},
	) {
		t.Fatal("VARCHAR(255)->VARCHAR(32) must be detected as narrowing")
	}
	if !IsTypeNarrowing(
		driver.ColumnDef{Name: "id", Type: "BIGINT", Nullable: false},
		driver.ColumnDef{Name: "id", Type: "INT", Nullable: false},
	) {
		t.Fatal("BIGINT->INT must be detected as narrowing")
	}
	if !IsTypeNarrowing(
		driver.ColumnDef{Name: "note", Type: "TEXT", Nullable: true},
		driver.ColumnDef{Name: "note", Type: "TEXT", Nullable: false},
	) {
		t.Fatal("NULL->NOT NULL without default must be detected as narrowing")
	}
	// Safe widenings
	if IsTypeNarrowing(
		driver.ColumnDef{Name: "title", Type: "VARCHAR(32)", Nullable: true},
		driver.ColumnDef{Name: "title", Type: "VARCHAR(255)", Nullable: true},
	) {
		t.Fatal("VARCHAR(32)->VARCHAR(255) should NOT be destructive")
	}
	if IsTypeNarrowing(
		driver.ColumnDef{Name: "id", Type: "INT", Nullable: false},
		driver.ColumnDef{Name: "id", Type: "BIGINT", Nullable: false},
	) {
		t.Fatal("INT->BIGINT should NOT be destructive")
	}
}

func TestPlanRegistryTTLAndCancel(t *testing.T) {
	reg := NewPlanRegistry()
	reg.ttl = 20 * time.Millisecond

	cancelled := false
	reg.registerActive("p1", func() { cancelled = true })
	if !reg.Cancel("p1") || !cancelled {
		t.Fatal("expected active plan cancellation to succeed")
	}
	reg.clearActive("p1")
	if reg.Cancel("p1") {
		t.Fatal("cleared plan should not report cancelled")
	}

	reg.Put(&CachedPlan{PlanID: "p2", Kind: "schema"})
	if _, ok := reg.Get("p2"); !ok {
		t.Fatal("expected cached plan p2 to exist before TTL")
	}
	time.Sleep(35 * time.Millisecond)
	if _, ok := reg.Get("p2"); ok {
		t.Fatal("expected cached plan p2 to expire after TTL")
	}
}
