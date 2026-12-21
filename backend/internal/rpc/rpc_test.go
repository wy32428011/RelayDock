package rpc

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"strings"
	"testing"
)

func TestSharedProtocolFixture(t *testing.T) {
	raw, err := os.ReadFile("../../../testdata/protocol.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	var count int
	scanner := bufio.NewScanner(bytes.NewReader(raw))
	for scanner.Scan() {
		var envelope struct {
			V     int    `json:"v"`
			Type  string `json:"type"`
			Topic string `json:"topic"`
			Seq   *int64 `json:"seq"`
		}
		if err := json.Unmarshal(scanner.Bytes(), &envelope); err != nil || envelope.V != Version {
			t.Fatal(string(scanner.Bytes()), err)
		}
		switch envelope.Type {
		case "request":
			var r request
			if err := json.Unmarshal(scanner.Bytes(), &r); err != nil || r.ID == "" || r.Method == "" {
				t.Fatal(r, err)
			}
		case "response":
			var r response
			if err := json.Unmarshal(scanner.Bytes(), &r); err != nil || r.ID == "" {
				t.Fatal(r, err)
			}
			if r.OK {
				if r.Error != nil || r.Result == nil {
					t.Fatalf("invalid ok response %+v", r)
				}
				switch r.ID {
				case "term-open-1", "term-list-1",
					"db-conn-probe-1", "db-conn-probe-ssh", "db-conn-discover-1",
					"db-sess-open-1", "db-query-exec-1", "db-redis-scan-1", "db-job-start-1",
					"db-meta-maintain-1", "db-meta-deps-1", "db-import-inspect-1", "db-profile-save-1",
					"db-mongo-find-1", "db-mongo-agg-1", "db-redis-sub-1", "db-sqlite-sync-1",
					"db-diff-schema-1", "db-datagen-preview-1", "db-monitor-sub-1",
					"db-admin-users-1", "db-search-start-1",
					"db-model-reverse-1", "db-model-ddl-1", "db-bi-query-1",
					"db-auto-run-1", "db-auto-remote-preview-1",
					"db-ws-export-1", "db-ws-import-prev-1", "db-ws-ncx-prev-1", "db-ws-sync-run-1",
					"db-es-health-1", "db-es-search-1", "db-driver-catalog-1",
					"db-query-lint-1", "db-query-profile-1", "db-console-exec-1", "db-monitor-slow-1", "db-conn-presets-1",
					"db-routine-exec-1",
					"db-mongo-create-1", "db-mongo-diff-1", "db-mongo-transfer-1", "db-mongo-backup-1", "db-mongo-restore-1",
					"db-redis-mem-1", "db-redis-snap-1", "db-redis-keysync-1",
					"db-diff-rows-1", "db-backup-prune-1", "db-doc-gen-1",
					"db-model-validate-1", "db-model-convert-1",
					"db-monitor-setvar-1", "db-monitor-alert-list-1", "db-monitor-alert-save-1", "db-monitor-alert-del-1",
					"db-ws-export-ncx-1",
					"sec-lock-status-1", "sec-lock-config-1", "sec-lock-lock-1", "sec-lock-unlock-1",
					"files-download-file-1", "files-download-dir-1",
					"db-backup-inspect-1",
					"img-hub-search-1", "img-hub-tags-1":
				default:
					t.Fatalf("unexpected ok response id %q", r.ID)
				}
			} else {
				if r.Result != nil || r.Error == nil {
					t.Fatalf("invalid error response %+v", r)
				}
				switch r.Error.Code {
				case "BAD_PARAMS", "TERMINAL_LIMIT", "HOST_IN_USE_BY_DB", "DB_READ_ONLY",
					"DB_PROFILE_CONFLICT", "DB_REMOTE_FILE_CONFLICT",
					"DB_DIFF_CANCELLED", "DB_MONITOR_UNSUPPORTED", "DB_ADMIN_UNSUPPORTED", "DB_SEARCH_CANCELLED",
					"DB_MODEL_CONFLICT", "DB_BI_QUERY_FORBIDDEN", "DB_CRON_INVALID", "DB_AUTOMATION_FAILED",
					"DB_WORKSPACE_INVALID_FORMAT", "DB_WORKSPACE_BAD_PASSPHRASE", "DB_SYNC_REMOTE_FAILED", "DB_ES_REQUEST_FAILED",
					"DB_BACKUP_INVALID", "DB_BACKUP_ENCRYPTED", "DB_BACKUP_ENGINE_MISMATCH", "DB_BACKUP_CORRUPTED", "DB_BACKUP_LEGACY_PSC",
					"FILE_EXISTS", "FILE_LINK", "DOWNLOAD_LIMIT", "DOWNLOAD_PARTIAL",
					"IMAGE_HUB_UNAVAILABLE":
				default:
					t.Fatalf("unexpected error response code %q", r.Error.Code)
				}
			}
		case "event":
			if envelope.Topic == "" {
				t.Fatal("missing topic")
			}
			if envelope.Seq != nil && *envelope.Seq < 1 {
				t.Fatalf("invalid event seq %d for topic %q", *envelope.Seq, envelope.Topic)
			}
		default:
			t.Fatal("unknown type")
		}
		count++
	}
	if scanner.Err() != nil || count != 201 {
		t.Fatal(count, scanner.Err())
	}
}

func TestHandshakeAndUnknownParams(t *testing.T) {
	in, out := io.Pipe()
	input, output := io.Pipe()
	defer in.Close()
	defer out.Close()
	defer input.Close()
	defer output.Close()
	result := make(chan error, 1)
	s := New(out)
	go func() {
		result <- s.Serve(context.Background(), input, func(_ context.Context, _ string, p json.RawMessage) (any, error) {
			return map[string]int{"selected": 1}, nil
		})
	}()
	reader := bufio.NewReader(in)
	call := func(line string) response {
		t.Helper()
		if _, err := io.WriteString(output, line+"\n"); err != nil {
			t.Fatal(err)
		}
		line, err := reader.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		var r response
		if err = json.Unmarshal([]byte(line), &r); err != nil {
			t.Fatal(err)
		}
		return r
	}
	if r := call(`{"v":1,"type":"request","id":"a","method":"host.list","params":{}}`); r.Error == nil || r.Error.Code != "HANDSHAKE_REQUIRED" {
		t.Fatal(r)
	}
	if r := call(`{"v":2,"type":"request","id":"b","method":"hello","params":{"supported":[2]}}`); r.Error == nil || r.Error.Code != "VERSION_MISMATCH" {
		t.Fatal(r)
	}
	if r := call(`{"v":1,"type":"request","id":"c","method":"hello","params":{"supported":[1],"unwanted":true}}`); r.Error == nil || r.Error.Code != "BAD_PARAMS" {
		t.Fatal(r)
	}
	if r := call(`{"v":1,"type":"request","id":"d","method":"hello","params":{"supported":[1]}}`); !r.OK || r.ID != "d" {
		t.Fatal(r)
	}
	if r := call(`{"v":1,"type":"request","id":"e","method":"host.list","params":{}}`); !r.OK || r.ID != "e" {
		t.Fatal(r)
	}
	_ = output.Close()
	if err := <-result; err != nil {
		t.Fatal(err)
	}
}

func TestDecodeRejectsNonObject(t *testing.T) {
	for _, v := range []string{"   ", `[]`, `null`, `true`, `{} {}`, `{"bad":2}`} {
		var d struct{}
		if err := Decode([]byte(v), &d); err == nil {
			t.Errorf("accepted %q", v)
		}
	}
	if err := Decode([]byte(`{}`), new(struct{})); err != nil {
		t.Fatal(err)
	}
}

func TestFrameLimit(t *testing.T) {
	var output bytes.Buffer
	if err := New(&output).Serve(context.Background(), strings.NewReader(strings.Repeat("x", MaxFrame+1)), func(context.Context, string, json.RawMessage) (any, error) {
		t.Error("handler called")
		return nil, nil
	}); err == nil {
		t.Fatal("unbounded frame accepted")
	}
}
