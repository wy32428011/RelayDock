package monitor

import (
	"testing"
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
