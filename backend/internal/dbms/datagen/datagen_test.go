package datagen

import (
	"context"
	"fmt"
	"regexp"
	"strings"
	"testing"
	"unicode"
)

func f64(v float64) *float64 { return &v }
func i64(v int64) *int64     { return &v }

func TestAll20GeneratorsUniqueNullRateAndFKSample(t *testing.T) {
	ctx := context.Background()

	// Intentionally pass child table BEFORE parent table to verify Kahn topological sort reorders them.
	rules := []TableRule{
		{
			Table:    "orders",
			RowCount: 15,
			Columns: []ColumnRule{
				{Column: "order_no", Generator: "sequence", Min: f64(100), Step: f64(5), Prefix: "ORD-", Unique: true},
				{Column: "customer_id", Generator: "fk_sample", FkTable: "customers", FkColumn: "id"},
				{Column: "qty", Generator: "int_range", Min: f64(1), Max: f64(20)},
				{Column: "price", Generator: "float_range", Min: f64(10.5), Max: f64(99.5)},
				{Column: "score", Generator: "normal", Mean: f64(75), StdDev: f64(5), Min: f64(50), Max: f64(100)},
				{Column: "created_at", Generator: "date_range", StartDate: "2026-01-01", EndDate: "2026-12-31"},
				{Column: "status", Generator: "enum", Values: []any{"paid", "pending", "cancelled"}, Weights: []float64{0.7, 0.2, 0.1}},
				{Column: "sku", Generator: "regex", Pattern: `SKU-[A-Z]{2}-[0-9]{4}`, Unique: true},
				{Column: "currency", Generator: "const", ConstValue: "CNY"},
				{Column: "label", Generator: "expr", Pattern: "{{col:order_no}}#{{row_index}}"},
				{Column: "note", Generator: "faker_text", NullRate: f64(0.5)},
			},
		},
		{
			Table:    "customers",
			RowCount: 10,
			Columns: []ColumnRule{
				{Column: "id", Generator: "sequence", Min: f64(1), Step: f64(1), Unique: true},
				{Column: "en_name", Generator: "faker_name"},
				{Column: "cn_name", Generator: "faker_cn_name"},
				{Column: "phone", Generator: "faker_phone"},
				{Column: "email", Generator: "faker_email", Unique: true},
				{Column: "address", Generator: "faker_address"},
				{Column: "company", Generator: "faker_company"},
				{Column: "uid", Generator: "faker_uuid", Unique: true},
				{Column: "ip", Generator: "faker_ip"},
				{Column: "homepage", Generator: "faker_url"},
			},
		},
	}

	res, err := Preview(ctx, nil, PreviewParams{
		Tables:     rules,
		SampleRows: 10,
		Seed:       i64(20261216),
	})
	if err != nil {
		t.Fatalf("Preview failed: %v", err)
	}
	if len(res.Tables) != 2 {
		t.Fatalf("expected 2 tables, got %d", len(res.Tables))
	}
	if res.Tables[0].Table != "customers" || res.Tables[0].TopoOrder != 0 {
		t.Fatalf("expected customers first (topoOrder=0), got %+v", res.Tables[0].Table)
	}
	if res.Tables[1].Table != "orders" || res.Tables[1].TopoOrder != 1 {
		t.Fatalf("expected orders second (topoOrder=1), got %+v", res.Tables[1].Table)
	}

	// Collect generated customer IDs
	custIDs := map[int64]bool{}
	seenEmails := map[string]bool{}
	for _, row := range res.Tables[0].Rows {
		id := row[0].(int64)
		custIDs[id] = true

		cnName := row[2].(string)
		hasHan := false
		for _, r := range cnName {
			if unicode.Is(unicode.Han, r) {
				hasHan = true
				break
			}
		}
		if !hasHan {
			t.Fatalf("expected Chinese characters in faker_cn_name, got %q", cnName)
		}

		phone := row[3].(string)
		if len(phone) != 11 || phone[0] != '1' {
			t.Fatalf("expected 11-digit Chinese mobile phone, got %q", phone)
		}

		email := row[4].(string)
		if !strings.Contains(email, "@") || seenEmails[email] {
			t.Fatalf("invalid or duplicate unique email: %q", email)
		}
		seenEmails[email] = true
	}

	skuRe := regexp.MustCompile(`^SKU-[A-Z]{2}-[0-9]{4}$`)
	seenOrderNos := map[string]bool{}
	for idx, row := range res.Tables[1].Rows {
		orderNo := row[0].(string)
		wantNo := fmt.Sprintf("ORD-%d", 100+idx*5)
		if orderNo != wantNo || seenOrderNos[orderNo] {
			t.Fatalf("sequence mismatch: got %q want %q", orderNo, wantNo)
		}
		seenOrderNos[orderNo] = true

		fkVal := row[1].(int64)
		if !custIDs[fkVal] {
			t.Fatalf("fk_sample value %d not in generated parent customer IDs", fkVal)
		}

		sku := row[7].(string)
		if !skuRe.MatchString(sku) {
			t.Fatalf("regex output %q does not match pattern", sku)
		}
		if row[8] != "CNY" {
			t.Fatalf("const mismatch: %v", row[8])
		}
		wantLabel := fmt.Sprintf("%s#%d", orderNo, idx+1)
		if row[9] != wantLabel {
			t.Fatalf("expr mismatch: got %v want %q", row[9], wantLabel)
		}
	}
}

func TestRegexGeneratorAntiReDoSAndInvalidSyntax(t *testing.T) {
	if _, err := compileRegexGen(`[unclosed`); err == nil {
		t.Fatal("expected invalid regex syntax to fail")
	}
	if _, err := compileRegexGen(strings.Repeat("a", 300)); err == nil {
		t.Fatal("expected oversized regex pattern to fail")
	}
	// Pathological huge repetition must still stay strictly bounded & finish quickly
	g, err := compileRegexGen(`(a+)+[0-9]{1,999}`)
	if err != nil {
		t.Fatalf("compile failed: %v", err)
	}
	r := NewRunner(i64(42), nil, "", "")
	s, err := g.generate(r.rng)
	if err != nil {
		t.Fatalf("generate failed: %v", err)
	}
	if len(s) == 0 || len(s) > regexMaxOutputBytes {
		t.Fatalf("expected bounded output length, got %d (%q)", len(s), s)
	}
}
