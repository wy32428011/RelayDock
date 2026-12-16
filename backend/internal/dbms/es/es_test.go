package es

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

func TestValidateESPathAntiSSRF(t *testing.T) {
	valid := []string{"/_cluster/health", "/orders-*/_search?size=10", "/_cat/indices?format=json"}
	for _, p := range valid {
		if _, err := ValidateESPath(p); err != nil {
			t.Fatalf("expected valid path %q, got %v", p, err)
		}
	}
	invalid := []string{
		"",
		"orders/_search",
		"//evil.example.com/secret",
		"/\\evil.example.com/secret",
		"http://evil.example.com/_cluster/health",
		"/foo\r\nHost: evil.com",
		"/../_cluster/health",
		"/orders/_search#frag",
		"/orders /_search",
	}
	for _, p := range invalid {
		if _, err := ValidateESPath(p); err == nil {
			t.Fatalf("expected invalid/SSRF path %q to be rejected", p)
		}
	}
}

func TestElasticsearchConsoleEndToEnd(t *testing.T) {
	expectedAPIKey := "ApiKey " + base64.StdEncoding.EncodeToString([]byte("key-id-1:secret-api-key-99"))
	deleted := false

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := r.Header.Get("Authorization")
		if auth != expectedAPIKey {
			u, p, ok := r.BasicAuth()
			if !ok || u != "elastic" || p != "es-pass-123" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"error":"unauthorized"}`))
				return
			}
		}

		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/":
			_, _ = w.Write([]byte(`{"name":"node-1","cluster_name":"relaydock-es","version":{"number":"8.15.2"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/_cluster/health":
			_, _ = w.Write([]byte(`{"cluster_name":"relaydock-es","status":"green","number_of_nodes":3,"active_primary_shards":6,"active_shards":12,"relocating_shards":0,"initializing_shards":0,"unassigned_shards":0}`))
		case r.Method == http.MethodGet && strings.HasPrefix(r.URL.Path, "/_cat/indices"):
			_, _ = w.Write([]byte(`[
				{"health":"green","status":"open","index":"orders-2026","uuid":"u1","pri":"3","rep":"1","docs.count":"1200","docs.deleted":"5","store.size":"204800"},
				{"health":"yellow","status":"open","index":"logs-2026","uuid":"u2","pri":"1","rep":"1","docs.count":"50","docs.deleted":"0","store.size":"4096"}
			]`))
		case r.Method == http.MethodGet && r.URL.Path == "/orders-2026/_mapping":
			_, _ = w.Write([]byte(`{"orders-2026":{"mappings":{"properties":{"orderNo":{"type":"keyword"},"amount":{"type":"double"}}}}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/orders-2026/_settings":
			_, _ = w.Write([]byte(`{"orders-2026":{"settings":{"index":{"number_of_shards":"3"}}}}`))
		case r.Method == http.MethodPost && r.URL.Path == "/orders-2026/_search":
			body, _ := io.ReadAll(r.Body)
			var req map[string]any
			_ = json.Unmarshal(body, &req)
			_, _ = w.Write([]byte(`{
				"took": 7,
				"timed_out": false,
				"hits": {
					"total": {"value": 2, "relation": "eq"},
					"hits": [
						{"_index":"orders-2026","_id":"1","_score":1.5,"_source":{"orderNo":"ORD-1","status":"paid","amount":99.5}},
						{"_index":"orders-2026","_id":"2","_score":1.1,"_source":{"orderNo":"ORD-2","status":"shipped","amount":200}}
					]
				}
			}`))
		case r.Method == http.MethodPost && r.URL.Path == "/missing-idx/_search":
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":{"type":"index_not_found_exception","reason":"no such index [missing-idx]"}}`))
		case r.Method == http.MethodGet && r.URL.Path == "/_huge":
			// > 512 KiB response to verify truncation guard
			_, _ = w.Write([]byte(`{"blob":"` + strings.Repeat("A", 600*1024) + `"}`))
		case r.Method == http.MethodPost && r.URL.Path == "/orders-2026/_count":
			_, _ = w.Write([]byte(`{"count":2}`))
		case r.Method == http.MethodDelete && r.URL.Path == "/orders-2026":
			deleted = true
			_, _ = w.Write([]byte(`{"acknowledged":true}`))
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"not found"}`))
		}
	}))
	defer srv.Close()

	host, portStr, _ := net.SplitHostPort(strings.TrimPrefix(srv.URL, "http://"))
	port, _ := strconv.Atoi(portStr)

	configs := map[string]driver.ResolvedConfig{
		"es-rw": {
			ConnectionID: "es-rw",
			Engine:       "elasticsearch",
			Host:         host,
			Port:         port,
			Username:     "elastic",
			Password:     "es-pass-123",
			ReadOnly:     false,
		},
		"es-ro-apikey": {
			ConnectionID: "es-ro-apikey",
			Engine:       "elasticsearch",
			Host:         host,
			Port:         port,
			Username:     "key-id-1",
			Password:     "secret-api-key-99",
			ReadOnly:     true,
			Options: driver.EngineOptions{
				Elasticsearch: &driver.ElasticsearchOptions{Scheme: "http", APIKeyMode: true},
			},
		},
	}

	svc := New(func(_ context.Context, connID, _, _ string, forceRO bool) (driver.ResolvedConfig, error) {
		cfg, ok := configs[connID]
		if !ok {
			return driver.ResolvedConfig{}, rpc.Error("DB_NOT_FOUND", "not found")
		}
		if forceRO {
			cfg.ReadOnly = true
		}
		return cfg, nil
	})
	ctx := context.Background()

	// 1. Cluster health with ApiKey auth
	health, err := svc.ClusterHealth(ctx, ClusterHealthParams{ConnectionID: "es-ro-apikey"})
	if err != nil {
		t.Fatalf("ClusterHealth failed: %v", err)
	}
	if health.ClusterName != "relaydock-es" || health.Status != "green" || health.Version != "8.15.2" || health.NumberOfNodes != 3 {
		t.Fatalf("unexpected health: %+v", health)
	}

	// 2. ListIndices
	idxRes, err := svc.ListIndices(ctx, ListIndicesParams{ConnectionID: "es-rw"})
	if err != nil || len(idxRes.Indices) != 2 || idxRes.Indices[0].Name != "logs-2026" || idxRes.Indices[1].DocsCount != 1200 {
		t.Fatalf("ListIndices failed: %+v err=%v", idxRes, err)
	}

	// 3. GetMapping
	mapRes, err := svc.GetMapping(ctx, GetMappingParams{ConnectionID: "es-rw", Index: "orders-2026"})
	if err != nil || !strings.Contains(mapRes.MappingJSON, "orderNo") || !strings.Contains(mapRes.SettingsJSON, "number_of_shards") {
		t.Fatalf("GetMapping failed: %+v err=%v", mapRes, err)
	}

	// 4. Search -> tabular columns + hits
	searchRes, err := svc.Search(ctx, SearchParams{
		ConnectionID: "es-ro-apikey",
		Index:        "orders-2026",
		QueryJSON:    `{"query":{"match_all":{}}}`,
	})
	if err != nil {
		t.Fatalf("Search failed: %v", err)
	}
	if searchRes.Total != 2 || len(searchRes.Hits) != 2 || len(searchRes.Columns) != 3 {
		t.Fatalf("unexpected Search result: %+v", searchRes)
	}
	if searchRes.Columns[0] != "amount" || searchRes.Columns[1] != "orderNo" || searchRes.Columns[2] != "status" {
		t.Fatalf("expected sorted columns, got %+v", searchRes.Columns)
	}

	// 5. Missing index returns DB_ES_REQUEST_FAILED
	if _, err := svc.Search(ctx, SearchParams{ConnectionID: "es-rw", Index: "missing-idx"}); err == nil {
		t.Fatal("expected DB_ES_REQUEST_FAILED")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_ES_REQUEST_FAILED" {
			t.Fatalf("expected DB_ES_REQUEST_FAILED, got %v", err)
		}
	}

	// 6. Request readOnly guard: allows POST /_count, blocks PUT and POST /_doc and DELETE
	cntRes, err := svc.Request(ctx, RequestParams{
		ConnectionID: "es-ro-apikey",
		Method:       "POST",
		Path:         "/orders-2026/_count",
		BodyJSON:     `{"query":{"match_all":{}}}`,
	})
	if err != nil || cntRes.StatusCode != 200 || !strings.Contains(cntRes.BodyJSON, `"count": 2`) {
		t.Fatalf("expected readOnly POST /_count to succeed, got %+v err=%v", cntRes, err)
	}
	for _, tc := range []struct{ method, path string }{
		{"POST", "/orders-2026/_doc"},
		{"PUT", "/orders-2026/_doc/1"},
		{"DELETE", "/orders-2026"},
	} {
		_, err := svc.Request(ctx, RequestParams{
			ConnectionID: "es-ro-apikey",
			Method:       tc.method,
			Path:         tc.path,
			BodyJSON:     `{}`,
			Confirmed:    true,
		})
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_READ_ONLY" {
			t.Fatalf("expected DB_READ_ONLY for %s %s, got %v", tc.method, tc.path, err)
		}
	}

	// 7. DELETE requires confirmed: true even on writable connection
	if _, err := svc.Request(ctx, RequestParams{
		ConnectionID: "es-rw",
		Method:       "DELETE",
		Path:         "/orders-2026",
		Confirmed:    false,
	}); err == nil {
		t.Fatal("expected DB_CONFIRM_REQUIRED for unconfirmed DELETE")
	} else {
		var fault *rpc.Fault
		if !errors.As(err, &fault) || fault.Code != "DB_CONFIRM_REQUIRED" {
			t.Fatalf("expected DB_CONFIRM_REQUIRED, got %v", err)
		}
	}
	if deleted {
		t.Fatal("unconfirmed DELETE must not reach server")
	}

	// Confirmed DELETE succeeds
	delRes, err := svc.Request(ctx, RequestParams{
		ConnectionID: "es-rw",
		Method:       "DELETE",
		Path:         "/orders-2026",
		Confirmed:    true,
	})
	if err != nil || delRes.StatusCode != 200 || !deleted {
		t.Fatalf("confirmed DELETE failed: %+v err=%v deleted=%v", delRes, err, deleted)
	}

	// 8. Large response > 512 KiB is truncated safely
	hugeRes, err := svc.Request(ctx, RequestParams{
		ConnectionID: "es-rw",
		Method:       "GET",
		Path:         "/_huge",
	})
	if err != nil || !hugeRes.Truncated || len(hugeRes.BodyJSON) > maxESRequestBodyBytes {
		t.Fatalf("expected truncated <=512KiB response, got len=%d truncated=%v err=%v", len(hugeRes.BodyJSON), hugeRes.Truncated, err)
	}
}
