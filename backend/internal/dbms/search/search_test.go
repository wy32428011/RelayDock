package search

import (
	"strings"
	"testing"
)

func TestMatcherModesAndExcerptTruncation(t *testing.T) {
	mContains, err := buildMatcher("Order_No", "contains", false)
	if err != nil {
		t.Fatal(err)
	}
	if ok, snip := mContains.match("CREATE TABLE t (order_no TEXT)"); !ok || !strings.Contains(snip, "order_no") {
		t.Fatalf("case-insensitive contains failed: ok=%v snip=%q", ok, snip)
	}

	mExact, err := buildMatcher("Orders", "exact", true)
	if err != nil {
		t.Fatal(err)
	}
	if ok, _ := mExact.match("orders"); ok {
		t.Fatal("case-sensitive exact should not match lowercase")
	}
	if ok, _ := mExact.match("Orders"); !ok {
		t.Fatal("case-sensitive exact should match exact string")
	}

	mRegex, err := buildMatcher(`ORD-\d{4}`, "regex", false)
	if err != nil {
		t.Fatal(err)
	}
	if ok, snip := mRegex.match("prefix ord-2026 suffix"); !ok || !strings.Contains(snip, "ord-2026") {
		t.Fatalf("regex match failed: ok=%v snip=%q", ok, snip)
	}
	if _, err := buildMatcher(`[bad`, "regex", false); err == nil {
		t.Fatal("expected invalid regex to fail")
	}

	longText := strings.Repeat("中文数据", 200) + "TARGET_TOKEN" + strings.Repeat("填充文本", 200)
	snip := excerptAround(longText, strings.Index(longText, "TARGET_TOKEN"), strings.Index(longText, "TARGET_TOKEN")+len("TARGET_TOKEN"))
	if len(snip) > maxSnippetBytes+64 || !strings.Contains(snip, "TARGET_TOKEN") {
		t.Fatalf("expected bounded UTF-8 excerpt around target, len=%d snip=%q", len(snip), snip)
	}
}
