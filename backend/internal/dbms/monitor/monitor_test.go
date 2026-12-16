package monitor

import (
	"testing"

	"remoteinstaller.local/core/internal/dbms/driver"
)

func TestCapabilitiesAndParsers(t *testing.T) {
	sq := CapabilitiesForEngine("sqlite")
	if !sq.RealtimeMetrics || !sq.Variables || sq.ProcessList || sq.Locks || sq.KillConnection {
		t.Fatalf("unexpected sqlite monitor capabilities: %+v", sq)
	}
	my := CapabilitiesForEngine("mysql")
	if !my.RealtimeMetrics || !my.ProcessList || !my.KillQuery || !my.KillConnection || !my.Locks {
		t.Fatalf("unexpected mysql monitor capabilities: %+v", my)
	}
	rd := CapabilitiesForEngine("redis")
	if !rd.RealtimeMetrics || !rd.ProcessList || !rd.KillConnection || rd.Locks {
		t.Fatalf("unexpected redis monitor capabilities: %+v", rd)
	}

	raw := "id=10 addr=10.0.0.1:1234 name=worker age=60 idle=0 flags=N db=0 cmd=hget user=default\nid=11 addr=10.0.0.2:1235 name=idle1 age=300 idle=120 flags=N db=1 cmd= user=default\n"
	activeOnly := parseRedisClientList(raw, false)
	if len(activeOnly) != 1 || activeOnly[0].ID != "10" {
		t.Fatalf("expected 1 active client, got %+v", activeOnly)
	}
	all := parseRedisClientList(raw, true)
	if len(all) != 2 || !all[1].Idle {
		t.Fatalf("expected 2 clients with second idle, got %+v", all)
	}

	if got := maskSensitiveVar("requirepass", "mysecret"); got != "***" {
		t.Fatalf("expected masked password variable, got %q", got)
	}
	if got := maskSensitiveVar("maxmemory", "1048576"); got != "1048576" {
		t.Fatalf("unexpected masking on maxmemory: %q", got)
	}
}

func TestSlowQueryFingerprintReplicationLagAndRedisSlowlog(t *testing.T) {
	fp1 := NormalizeSQLFingerprint("mysql", "SELECT * FROM orders WHERE user_id = 123 AND status IN ('paid', 'shipped', 'done') -- comment\n")
	fp2 := NormalizeSQLFingerprint("mysql", "SELECT * FROM orders WHERE user_id = 999 AND status IN ('pending');")
	if fp1 != fp2 {
		t.Fatalf("expected identical SQL fingerprints:\nfp1=%q\nfp2=%q", fp1, fp2)
	}
	if fp1 != "SELECT * FROM orders WHERE user_id = ? AND status IN (?)" {
		t.Fatalf("unexpected normalized fingerprint: %q", fp1)
	}

	// MySQL 8.0.22+ Seconds_Behind_Source and legacy Seconds_Behind_Master
	lag1, extra1 := parseMySQLReplicationRows(
		[]driver.QueryColumn{{Name: "Replica_IO_Running"}, {Name: "Seconds_Behind_Source"}},
		[][]any{{"Yes", int64(3)}},
	)
	if lag1 == nil || *lag1 != 3 || extra1["replicaIORunning"] != "Yes" {
		t.Fatalf("unexpected MySQL 8 replica lag: lag=%v extra=%+v", lag1, extra1)
	}
	lag2, _ := parseMySQLReplicationRows(
		[]driver.QueryColumn{{Name: "Seconds_Behind_Master"}},
		[][]any{{"1.25"}},
	)
	if lag2 == nil || *lag2 != 1.25 {
		t.Fatalf("unexpected legacy MySQL slave lag: %v", lag2)
	}

	// Redis SLOWLOG GET parser
	entries := []any{
		[]any{int64(1), int64(1700000000), int64(15000), []any{"HGETALL", "session:1"}},
		[]any{int64(2), int64(1700000010), int64(25000), []any{"HGETALL", "session:2"}},
		[]any{int64(3), int64(1700000020), int64(500), []any{"GET", "fast:key"}},
	}
	digests := ParseRedisSlowLogEntries(entries, 10, 10)
	if len(digests) != 1 || digests[0].DigestSQL != "HGETALL ?" || digests[0].Count != 2 || digests[0].TotalTimeMs != 40 || digests[0].MaxTimeMs != 25 {
		t.Fatalf("unexpected Redis slowlog digests: %+v", digests)
	}
}
