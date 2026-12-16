package es

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxESRequestBodyBytes = 512 * 1024      // 512 KiB cap for db.es.request response
	maxESSearchRawBytes   = 4 * 1024 * 1024 // 4 MiB bounded HTTP read for _search
	maxESSearchFrameBytes = 768 * 1024      // keep serialized JSON frame safely < 1 MiB
	maxESMappingBytes     = 512 * 1024
	defaultESSearchSize   = 20
	maxESSearchSize       = 200
)

// ConfigResolver resolves a saved connection's runtime config + netx DialerHandle.
type ConfigResolver func(ctx context.Context, connID, databaseOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

// Service implements the 5 db.es.* RPC handlers using pure Go net/http + netx.
type Service struct {
	resolve ConfigResolver
}

// New creates a new Elasticsearch console service.
func New(resolve ConfigResolver) *Service {
	return &Service{resolve: resolve}
}

type esClient struct {
	scheme    string
	hostPort  string
	baseURL   string
	cfg       driver.ResolvedConfig
	transport *http.Transport
	client    *http.Client
}

func (s *Service) openClient(ctx context.Context, connID string) (*esClient, error) {
	if strings.TrimSpace(connID) == "" {
		return nil, rpc.Error("BAD_PARAMS", "缺少 Elasticsearch 连接 ID")
	}
	cfg, err := s.resolve(ctx, strings.TrimSpace(connID), "", "", false)
	if err != nil {
		return nil, err
	}
	if !strings.EqualFold(cfg.Engine, "elasticsearch") {
		if cfg.Dialer != nil && cfg.Dialer.Close != nil {
			cfg.Dialer.Close()
		}
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不是 Elasticsearch 引擎，请选用 Elasticsearch 连接")
	}
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 9200
	}
	scheme := "http"
	if cfg.Options.Elasticsearch != nil && strings.EqualFold(cfg.Options.Elasticsearch.Scheme, "https") {
		scheme = "https"
	} else if cfg.Options.Elasticsearch != nil && strings.EqualFold(cfg.Options.Elasticsearch.Scheme, "http") {
		scheme = "http"
	} else if cfg.TLSMode != "" && !strings.EqualFold(cfg.TLSMode, "disabled") {
		scheme = "https"
	}

	timeout := 30 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	if cfg.Options.Elasticsearch != nil && cfg.Options.Elasticsearch.RequestTimeoutSec > 0 {
		sec := cfg.Options.Elasticsearch.RequestTimeoutSec
		if sec > 300 {
			sec = 300
		}
		timeout = time.Duration(sec) * time.Second
	}

	tr := &http.Transport{
		DisableKeepAlives: true,
	}
	if cfg.Dialer != nil {
		if cfg.Dialer.DialContext != nil {
			tr.DialContext = cfg.Dialer.DialContext
		}
		if cfg.Dialer.TLSConfig != nil {
			tr.TLSClientConfig = cfg.Dialer.TLSConfig.Clone()
		}
	}

	hostPort := net.JoinHostPort(host, strconv.Itoa(port))
	return &esClient{
		scheme:    scheme,
		hostPort:  hostPort,
		baseURL:   fmt.Sprintf("%s://%s", scheme, hostPort),
		cfg:       cfg,
		transport: tr,
		client: &http.Client{
			Transport: tr,
			Timeout:   timeout,
			// Never follow redirects to avoid cross-host SSRF or credential leakage.
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

func (c *esClient) close() {
	if c.transport != nil {
		c.transport.CloseIdleConnections()
	}
	if c.cfg.Dialer != nil && c.cfg.Dialer.Close != nil {
		c.cfg.Dialer.Close()
	}
}

func applyAuth(req *http.Request, cfg driver.ResolvedConfig) {
	apiKeyMode := (cfg.Options.Elasticsearch != nil && cfg.Options.Elasticsearch.APIKeyMode) ||
		strings.EqualFold(cfg.AuthMode, "api_key") || strings.EqualFold(cfg.AuthMode, "token")
	if apiKeyMode {
		if cfg.Password != "" {
			if cfg.Username != "" {
				encoded := base64.StdEncoding.EncodeToString([]byte(cfg.Username + ":" + cfg.Password))
				req.Header.Set("Authorization", "ApiKey "+encoded)
			} else {
				req.Header.Set("Authorization", "ApiKey "+cfg.Password)
			}
		}
		return
	}
	if cfg.Username != "" || cfg.Password != "" {
		req.SetBasicAuth(cfg.Username, cfg.Password)
	}
}

// ValidateESPath strictly validates a relative Elasticsearch HTTP path, blocking SSRF host overrides.
func ValidateESPath(raw string) (string, error) {
	p := strings.TrimSpace(raw)
	if p == "" {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 请求路径不能为空")
	}
	if len(p) > 4096 {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 请求路径超出长度限制")
	}
	if !strings.HasPrefix(p, "/") {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 请求路径必须以 / 开头")
	}
	if strings.HasPrefix(p, "//") || strings.HasPrefix(p, "/\\") {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 请求路径禁止使用协议相对地址或主机覆盖")
	}
	if strings.ContainsAny(p, "\r\n\t\x00\\ ") {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 请求路径包含非法空白或控制字符")
	}
	pathPart := p
	if qIdx := strings.IndexByte(pathPart, '?'); qIdx >= 0 {
		pathPart = pathPart[:qIdx]
	}
	if strings.Contains(pathPart, "://") || strings.Contains(pathPart, "..") || strings.Contains(pathPart, "#") {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 请求路径包含不允许的协议、片段或目录穿越字符")
	}
	parsed, err := url.ParseRequestURI(p)
	if err != nil || parsed == nil || parsed.Scheme != "" || parsed.Host != "" || parsed.User != nil {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 请求路径无效，禁止指定外部主机或凭据")
	}
	return p, nil
}

func validateIndexName(raw string, allowEmpty bool) (string, error) {
	name := strings.TrimSpace(raw)
	if name == "" {
		if allowEmpty {
			return "", nil
		}
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 索引名称不能为空")
	}
	if len(name) > 512 || strings.ContainsAny(name, "/\\?# \t\r\n\x00") || strings.Contains(name, "..") {
		return "", rpc.Error("BAD_PARAMS", "Elasticsearch 索引名称或匹配模式无效")
	}
	return name, nil
}

func (c *esClient) do(ctx context.Context, method, relPath string, body []byte, contentType string, maxBytes int64) (statusCode int, respBody []byte, truncated bool, elapsedMs int64, err error) {
	safePath, err := ValidateESPath(relPath)
	if err != nil {
		return 0, nil, false, 0, err
	}
	fullURL := c.baseURL + safePath
	parsedFull, pErr := url.Parse(fullURL)
	if pErr != nil || parsedFull.Scheme != c.scheme || parsedFull.Host != c.hostPort {
		return 0, nil, false, 0, rpc.Error("BAD_PARAMS", "Elasticsearch 目标主机校验失败，已阻止跨主机请求")
	}

	var bodyReader io.Reader
	if len(body) > 0 {
		bodyReader = bytes.NewReader(body)
	}
	req, err := http.NewRequestWithContext(ctx, method, fullURL, bodyReader)
	if err != nil {
		return 0, nil, false, 0, rpc.Error("DB_ES_REQUEST_FAILED", "构建 Elasticsearch HTTP 请求失败")
	}
	req.Header.Set("Accept", "application/json")
	if len(body) > 0 {
		if contentType == "" {
			contentType = "application/json"
		}
		req.Header.Set("Content-Type", contentType)
	}
	applyAuth(req, c.cfg)

	start := time.Now()
	resp, err := c.client.Do(req)
	elapsedMs = time.Since(start).Milliseconds()
	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
			return 0, nil, false, elapsedMs, rpc.Error("CANCELLED", "Elasticsearch 请求已取消")
		}
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
			return 0, nil, false, elapsedMs, rpc.Error("TIMEOUT", "Elasticsearch 请求超时")
		}
		return 0, nil, false, elapsedMs, rpc.Error("DB_ES_REQUEST_FAILED", "Elasticsearch 节点连接失败，请检查地址、端口、TLS 与 SSH 隧道状态")
	}
	defer resp.Body.Close()

	raw, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if readErr != nil {
		return resp.StatusCode, nil, false, elapsedMs, rpc.Error("DB_ES_REQUEST_FAILED", "读取 Elasticsearch 响应失败")
	}
	if int64(len(raw)) > maxBytes {
		raw = truncateUTF8Bytes(raw, int(maxBytes))
		truncated = true
	}
	return resp.StatusCode, raw, truncated, elapsedMs, nil
}

func truncateUTF8Bytes(b []byte, limit int) []byte {
	if len(b) <= limit {
		return b
	}
	cut := limit
	for cut > 0 && !utf8.Valid(b[:cut]) && limit-cut < 4 {
		cut--
	}
	return b[:cut]
}

func formatESHTTPFailure(statusCode int, body []byte) error {
	if statusCode == http.StatusUnauthorized || statusCode == http.StatusForbidden {
		return rpc.Error("DB_AUTH_FAILED", fmt.Sprintf("Elasticsearch 鉴权失败（HTTP %d）", statusCode))
	}
	reason := ""
	var errPayload struct {
		Error any `json:"error"`
	}
	if json.Unmarshal(body, &errPayload) == nil && errPayload.Error != nil {
		switch v := errPayload.Error.(type) {
		case string:
			reason = v
		case map[string]any:
			if r, ok := v["reason"].(string); ok && r != "" {
				reason = r
			} else if t, ok := v["type"].(string); ok && t != "" {
				reason = t
			}
		}
	}
	if reason == "" {
		s := strings.TrimSpace(string(body))
		if len(s) > 300 {
			s = s[:300] + "..."
		}
		reason = s
	}
	reason = sqlutil.RedactSQL(reason)
	if reason != "" {
		return rpc.Error("DB_ES_REQUEST_FAILED", fmt.Sprintf("Elasticsearch 请求失败（HTTP %d）：%s", statusCode, reason))
	}
	return rpc.Error("DB_ES_REQUEST_FAILED", fmt.Sprintf("Elasticsearch 请求失败（HTTP %d）", statusCode))
}

func normalizeHealthStatus(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "green":
		return "green"
	case "yellow":
		return "yellow"
	case "red":
		return "red"
	default:
		return "unknown"
	}
}

// ClusterHealth implements db.es.clusterHealth.
func (s *Service) ClusterHealth(ctx context.Context, params ClusterHealthParams) (ClusterHealthResult, error) {
	cli, err := s.openClient(ctx, params.ConnectionID)
	if err != nil {
		return ClusterHealthResult{}, err
	}
	defer cli.close()

	status, body, _, _, err := cli.do(ctx, http.MethodGet, "/_cluster/health", nil, "", 512*1024)
	if err != nil {
		return ClusterHealthResult{}, err
	}
	if status < 200 || status >= 300 {
		return ClusterHealthResult{}, formatESHTTPFailure(status, body)
	}

	var parsed struct {
		ClusterName         string `json:"cluster_name"`
		Status              string `json:"status"`
		NumberOfNodes       int    `json:"number_of_nodes"`
		ActivePrimaryShards int    `json:"active_primary_shards"`
		ActiveShards        int    `json:"active_shards"`
		RelocatingShards    int    `json:"relocating_shards"`
		InitializingShards  int    `json:"initializing_shards"`
		UnassignedShards    int    `json:"unassigned_shards"`
	}
	if err := json.Unmarshal(body, &parsed); err != nil {
		return ClusterHealthResult{}, rpc.Error("DB_ES_REQUEST_FAILED", "解析 Elasticsearch 集群健康信息失败")
	}

	res := ClusterHealthResult{
		ClusterName:         parsed.ClusterName,
		Status:              normalizeHealthStatus(parsed.Status),
		NumberOfNodes:       parsed.NumberOfNodes,
		ActivePrimaryShards: parsed.ActivePrimaryShards,
		ActiveShards:        parsed.ActiveShards,
		RelocatingShards:    parsed.RelocatingShards,
		InitializingShards:  parsed.InitializingShards,
		UnassignedShards:    parsed.UnassignedShards,
	}

	// Best-effort root query for cluster version
	if rStatus, rBody, _, _, rErr := cli.do(ctx, http.MethodGet, "/", nil, "", 128*1024); rErr == nil && rStatus >= 200 && rStatus < 300 {
		var rootInfo struct {
			Version struct {
				Number string `json:"number"`
			} `json:"version"`
		}
		if json.Unmarshal(rBody, &rootInfo) == nil && rootInfo.Version.Number != "" {
			res.Version = rootInfo.Version.Number
		}
	}
	return res, nil
}

// ListIndices implements db.es.listIndices.
func (s *Service) ListIndices(ctx context.Context, params ListIndicesParams) (ListIndicesResult, error) {
	cli, err := s.openClient(ctx, params.ConnectionID)
	if err != nil {
		return ListIndicesResult{}, err
	}
	defer cli.close()

	pattern, err := validateIndexName(params.Pattern, true)
	if err != nil {
		return ListIndicesResult{}, err
	}
	reqPath := "/_cat/indices?format=json&bytes=b&h=health,status,index,uuid,pri,rep,docs.count,docs.deleted,store.size"
	if pattern != "" {
		reqPath = fmt.Sprintf("/_cat/indices/%s?format=json&bytes=b&h=health,status,index,uuid,pri,rep,docs.count,docs.deleted,store.size", url.PathEscape(pattern))
	}

	status, body, _, _, err := cli.do(ctx, http.MethodGet, reqPath, nil, "", 2*1024*1024)
	if err != nil {
		return ListIndicesResult{}, err
	}
	if status == http.StatusNotFound && pattern != "" {
		return ListIndicesResult{Indices: []IndexSummary{}}, nil
	}
	if status < 200 || status >= 300 {
		return ListIndicesResult{}, formatESHTTPFailure(status, body)
	}

	var rows []map[string]any
	if err := json.Unmarshal(body, &rows); err != nil {
		return ListIndicesResult{}, rpc.Error("DB_ES_REQUEST_FAILED", "解析 Elasticsearch 索引列表失败")
	}

	indices := make([]IndexSummary, 0, len(rows))
	for _, row := range rows {
		name := esStr(row["index"])
		if name == "" {
			continue
		}
		item := IndexSummary{
			Name:          name,
			Health:        normalizeHealthStatus(esStr(row["health"])),
			Status:        esStr(row["status"]),
			UUID:          esStr(row["uuid"]),
			PrimaryShards: int(esInt64(row["pri"])),
			ReplicaShards: int(esInt64(row["rep"])),
			DocsCount:     esInt64(row["docs.count"]),
		}
		if v, ok := esInt64OK(row["docs.deleted"]); ok {
			item.DocsDeleted = &v
		}
		if rawSize := esStr(row["store.size"]); rawSize != "" {
			if n, err := strconv.ParseInt(strings.TrimSpace(rawSize), 10, 64); err == nil {
				item.StoreSizeBytes = &n
				item.StoreSize = formatHumanBytes(n)
			} else {
				item.StoreSize = rawSize
			}
		}
		indices = append(indices, item)
	}
	slices.SortFunc(indices, func(a, b IndexSummary) int {
		return strings.Compare(a.Name, b.Name)
	})
	return ListIndicesResult{Indices: indices}, nil
}

// GetMapping implements db.es.getMapping.
func (s *Service) GetMapping(ctx context.Context, params GetMappingParams) (GetMappingResult, error) {
	cli, err := s.openClient(ctx, params.ConnectionID)
	if err != nil {
		return GetMappingResult{}, err
	}
	defer cli.close()

	index, err := validateIndexName(params.Index, false)
	if err != nil {
		return GetMappingResult{}, err
	}

	esc := url.PathEscape(index)
	status, body, _, _, err := cli.do(ctx, http.MethodGet, "/"+esc+"/_mapping", nil, "", maxESMappingBytes)
	if err != nil {
		return GetMappingResult{}, err
	}
	if status < 200 || status >= 300 {
		return GetMappingResult{}, formatESHTTPFailure(status, body)
	}

	res := GetMappingResult{
		Index:       index,
		MappingJSON: prettyOrRawJSON(body),
	}
	if sStatus, sBody, _, _, sErr := cli.do(ctx, http.MethodGet, "/"+esc+"/_settings", nil, "", maxESMappingBytes); sErr == nil && sStatus >= 200 && sStatus < 300 {
		res.SettingsJSON = prettyOrRawJSON(sBody)
	}
	return res, nil
}

// Search implements db.es.search (strictly read-only _search with tabular columns + bounded hits < 1 MiB).
func (s *Service) Search(ctx context.Context, params SearchParams) (SearchResult, error) {
	cli, err := s.openClient(ctx, params.ConnectionID)
	if err != nil {
		return SearchResult{}, err
	}
	defer cli.close()

	index, err := validateIndexName(params.Index, false)
	if err != nil {
		return SearchResult{}, err
	}

	queryObj := map[string]any{}
	if qStr := strings.TrimSpace(params.QueryJSON); qStr != "" {
		if err := json.Unmarshal([]byte(qStr), &queryObj); err != nil || queryObj == nil {
			return SearchResult{}, rpc.Error("BAD_PARAMS", "Elasticsearch 查询条件 queryJson 必须为合法 JSON 对象")
		}
	} else {
		queryObj["query"] = map[string]any{"match_all": map[string]any{}}
	}

	if params.From != nil {
		from := *params.From
		if from < 0 {
			from = 0
		}
		queryObj["from"] = from
	}
	if params.Size != nil {
		size := *params.Size
		if size <= 0 {
			size = defaultESSearchSize
		}
		if size > maxESSearchSize {
			size = maxESSearchSize
		}
		queryObj["size"] = size
	} else if _, hasSize := queryObj["size"]; !hasSize {
		queryObj["size"] = defaultESSearchSize
	}

	reqBody, err := json.Marshal(queryObj)
	if err != nil {
		return SearchResult{}, rpc.Error("BAD_PARAMS", "序列化 Elasticsearch 查询参数失败")
	}

	reqPath := fmt.Sprintf("/%s/_search", url.PathEscape(index))
	status, body, _, _, err := cli.do(ctx, http.MethodPost, reqPath, reqBody, "application/json", maxESSearchRawBytes)
	if err != nil {
		return SearchResult{}, err
	}
	if status < 200 || status >= 300 {
		return SearchResult{}, formatESHTTPFailure(status, body)
	}

	var rawResp struct {
		Took     int64 `json:"took"`
		TimedOut bool  `json:"timed_out"`
		Hits     struct {
			Total json.RawMessage `json:"total"`
			Hits  []struct {
				Index     string              `json:"_index"`
				ID        string              `json:"_id"`
				Score     *float64            `json:"_score"`
				Source    map[string]any      `json:"_source"`
				Highlight map[string][]string `json:"highlight,omitempty"`
			} `json:"hits"`
		} `json:"hits"`
	}
	if err := json.Unmarshal(body, &rawResp); err != nil {
		return SearchResult{}, rpc.Error("DB_ES_REQUEST_FAILED", "解析 Elasticsearch 搜索结果失败")
	}

	total := parseESTotal(rawResp.Hits.Total)
	colSet := make(map[string]struct{})
	hits := make([]Hit, 0, len(rawResp.Hits.Hits))
	approxBytes := 256

	for _, h := range rawResp.Hits.Hits {
		src := h.Source
		if src == nil {
			src = map[string]any{}
		}
		srcBytes, _ := json.Marshal(src)
		if len(srcBytes) > 64*1024 {
			srcBytes = truncateUTF8Bytes(srcBytes, 64*1024)
			// Re-build bounded summary source map when single doc is huge
			bounded := make(map[string]any, len(src))
			for k, v := range src {
				vb, _ := json.Marshal(v)
				if len(vb) > 4096 {
					bounded[k] = string(truncateUTF8Bytes(vb, 4096)) + "..."
				} else {
					bounded[k] = v
				}
			}
			src = bounded
			srcBytes, _ = json.Marshal(src)
		}
		entryCost := len(srcBytes)*2 + len(h.Index) + len(h.ID) + 64
		if len(hits) > 0 && approxBytes+entryCost > maxESSearchFrameBytes {
			break
		}
		approxBytes += entryCost

		for k := range src {
			colSet[k] = struct{}{}
		}
		hits = append(hits, Hit{
			Index:      h.Index,
			ID:         h.ID,
			Score:      h.Score,
			Source:     src,
			SourceJSON: string(srcBytes),
			Highlight:  h.Highlight,
		})
	}

	columns := make([]string, 0, len(colSet))
	for k := range colSet {
		columns = append(columns, k)
	}
	slices.Sort(columns)

	return SearchResult{
		Total:    total,
		TookMs:   rawResp.Took,
		TimedOut: rawResp.TimedOut,
		Columns:  columns,
		Hits:     hits,
	}, nil
}

// isReadOnlySafeESRequest returns true when method+path is strictly read-only.
func isReadOnlySafeESRequest(method, relPath string) bool {
	switch method {
	case http.MethodGet, http.MethodHead:
		return true
	case http.MethodPost:
		pathOnly := relPath
		if qIdx := strings.IndexByte(pathOnly, '?'); qIdx >= 0 {
			pathOnly = pathOnly[:qIdx]
		}
		pathOnly = strings.TrimRight(pathOnly, "/")
		for _, suffix := range []string{"/_search", "/_count", "/_msearch", "/_validate/query", "/_explain"} {
			if pathOnly == suffix || strings.HasSuffix(pathOnly, suffix) {
				return true
			}
		}
		return false
	default:
		return false
	}
}

// Request implements db.es.request (controlled REST console with readOnly, DELETE confirmation, and 512 KiB cap).
func (s *Service) Request(ctx context.Context, params RequestParams) (RequestResult, error) {
	method := strings.ToUpper(strings.TrimSpace(params.Method))
	switch method {
	case http.MethodGet, http.MethodPost, http.MethodPut, http.MethodDelete, http.MethodHead:
	default:
		return RequestResult{}, rpc.Error("BAD_PARAMS", "不支持的 Elasticsearch HTTP 方法，仅允许 GET/POST/PUT/DELETE/HEAD")
	}

	safePath, err := ValidateESPath(params.Path)
	if err != nil {
		return RequestResult{}, err
	}

	cli, err := s.openClient(ctx, params.ConnectionID)
	if err != nil {
		return RequestResult{}, err
	}
	defer cli.close()

	if cli.cfg.ReadOnly && !isReadOnlySafeESRequest(method, safePath) {
		return RequestResult{}, rpc.Error("DB_READ_ONLY", "当前 Elasticsearch 连接处于只读模式，仅允许 GET/HEAD 及 _search/_count/_msearch 查询")
	}

	if method == http.MethodDelete && !params.Confirmed {
		return RequestResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "Elasticsearch DELETE 请求具有破坏性，请核对目标路径并确认后再执行")
	}

	var body []byte
	contentType := "application/json"
	if trimmed := strings.TrimSpace(params.BodyJSON); trimmed != "" {
		if method == http.MethodGet || method == http.MethodHead {
			// Allow GET with JSON query body (common in Elasticsearch)
		}
		pathOnly := safePath
		if qIdx := strings.IndexByte(pathOnly, '?'); qIdx >= 0 {
			pathOnly = pathOnly[:qIdx]
		}
		if strings.HasSuffix(pathOnly, "/_bulk") || strings.HasSuffix(pathOnly, "/_msearch") {
			contentType = "application/x-ndjson"
			if !strings.HasSuffix(trimmed, "\n") {
				trimmed += "\n"
			}
			body = []byte(trimmed)
		} else {
			if !json.Valid([]byte(trimmed)) {
				return RequestResult{}, rpc.Error("BAD_PARAMS", "Elasticsearch 请求体 bodyJson 不是合法的 JSON")
			}
			body = []byte(trimmed)
		}
	}

	status, respBody, truncated, elapsedMs, err := cli.do(ctx, method, safePath, body, contentType, maxESRequestBodyBytes)
	if err != nil {
		return RequestResult{}, err
	}
	bodyText := string(respBody)
	if !truncated && len(respBody) > 0 && json.Valid(respBody) {
		pretty := prettyOrRawJSON(respBody)
		if len(pretty) <= maxESRequestBodyBytes {
			bodyText = pretty
		}
	}
	return RequestResult{
		StatusCode: status,
		ElapsedMs:  elapsedMs,
		BodyJSON:   bodyText,
		Truncated:  truncated,
	}, nil
}

func parseESTotal(raw json.RawMessage) int64 {
	trimmed := bytes.TrimSpace(raw)
	if len(trimmed) == 0 {
		return 0
	}
	var asInt int64
	if json.Unmarshal(trimmed, &asInt) == nil {
		return asInt
	}
	var asObj struct {
		Value int64 `json:"value"`
	}
	if json.Unmarshal(trimmed, &asObj) == nil {
		return asObj.Value
	}
	return 0
}

func prettyOrRawJSON(raw []byte) string {
	var buf bytes.Buffer
	if json.Indent(&buf, raw, "", "  ") == nil {
		return buf.String()
	}
	return string(raw)
}

func esStr(v any) string {
	if v == nil {
		return ""
	}
	if s, ok := v.(string); ok {
		return strings.TrimSpace(s)
	}
	return strings.TrimSpace(fmt.Sprint(v))
}

func esInt64(v any) int64 {
	n, _ := esInt64OK(v)
	return n
}

func esInt64OK(v any) (int64, bool) {
	if v == nil {
		return 0, false
	}
	switch x := v.(type) {
	case float64:
		return int64(x), true
	case int64:
		return x, true
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return n, true
		}
	case string:
		s := strings.TrimSpace(x)
		if s == "" {
			return 0, false
		}
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			return n, true
		}
	}
	return 0, false
}

func formatHumanBytes(n int64) string {
	if n < 1024 {
		return fmt.Sprintf("%d B", n)
	}
	const unit = 1024
	div, exp := int64(unit), 0
	for v := n / unit; v >= unit && exp < 4; v /= unit {
		div *= unit
		exp++
	}
	suffixes := []string{"KiB", "MiB", "GiB", "TiB", "PiB"}
	return fmt.Sprintf("%.1f %s", float64(n)/float64(div), suffixes[exp])
}

// BulkDoc represents a single document to index via Elasticsearch _bulk API.
type BulkDoc struct {
	ID     string
	Source map[string]any
}

// BulkItemError captures a per-document failure returned by Elasticsearch _bulk API.
type BulkItemError struct {
	Index  int
	Status int
	Reason string
}

func newESClientFromConfig(cfg driver.ResolvedConfig) (*esClient, error) {
	if !strings.EqualFold(cfg.Engine, "elasticsearch") {
		return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不是 Elasticsearch 引擎")
	}
	host := strings.TrimSpace(cfg.Host)
	if host == "" {
		host = "127.0.0.1"
	}
	port := cfg.Port
	if port <= 0 {
		port = 9200
	}
	scheme := "http"
	if cfg.Options.Elasticsearch != nil && strings.EqualFold(cfg.Options.Elasticsearch.Scheme, "https") {
		scheme = "https"
	} else if cfg.Options.Elasticsearch != nil && strings.EqualFold(cfg.Options.Elasticsearch.Scheme, "http") {
		scheme = "http"
	} else if cfg.TLSMode != "" && !strings.EqualFold(cfg.TLSMode, "disabled") {
		scheme = "https"
	}
	timeout := 30 * time.Second
	if cfg.TimeoutSeconds > 0 {
		timeout = time.Duration(cfg.TimeoutSeconds) * time.Second
	}
	if cfg.Options.Elasticsearch != nil && cfg.Options.Elasticsearch.RequestTimeoutSec > 0 {
		sec := min(cfg.Options.Elasticsearch.RequestTimeoutSec, 300)
		timeout = time.Duration(sec) * time.Second
	}
	tr := &http.Transport{DisableKeepAlives: true}
	if cfg.Dialer != nil {
		if cfg.Dialer.DialContext != nil {
			tr.DialContext = cfg.Dialer.DialContext
		}
		if cfg.Dialer.TLSConfig != nil {
			tr.TLSClientConfig = cfg.Dialer.TLSConfig.Clone()
		}
	}
	hostPort := net.JoinHostPort(host, strconv.Itoa(port))
	return &esClient{
		scheme:    scheme,
		hostPort:  hostPort,
		baseURL:   fmt.Sprintf("%s://%s", scheme, hostPort),
		cfg:       cfg,
		transport: tr,
		client: &http.Client{
			Transport: tr,
			Timeout:   timeout,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return http.ErrUseLastResponse
			},
		},
	}, nil
}

// BulkIndexDocuments sends a batch of documents to Elasticsearch via POST /<index>/_bulk.
// opType should be "index" (default, upsert/replace) or "create" (insert_ignore semantics).
func BulkIndexDocuments(ctx context.Context, cfg driver.ResolvedConfig, indexName string, docs []BulkDoc, opType string) (int64, []BulkItemError, error) {
	if cfg.ReadOnly {
		return 0, nil, rpc.Error("DB_READ_ONLY", "目标 Elasticsearch 连接处于只读模式，禁止导入写入")
	}
	idx, err := validateIndexName(indexName, false)
	if err != nil {
		return 0, nil, err
	}
	if len(docs) == 0 {
		return 0, nil, nil
	}
	action := "index"
	if strings.EqualFold(strings.TrimSpace(opType), "create") {
		action = "create"
	}

	var buf bytes.Buffer
	for _, doc := range docs {
		meta := map[string]any{"_index": idx}
		if strings.TrimSpace(doc.ID) != "" {
			meta["_id"] = strings.TrimSpace(doc.ID)
		}
		headerLine, err := json.Marshal(map[string]any{action: meta})
		if err != nil {
			return 0, nil, err
		}
		bodyLine, err := json.Marshal(doc.Source)
		if err != nil {
			return 0, nil, err
		}
		buf.Write(headerLine)
		buf.WriteByte('\n')
		buf.Write(bodyLine)
		buf.WriteByte('\n')
	}

	cli, err := newESClientFromConfig(cfg)
	if err != nil {
		return 0, nil, err
	}
	defer func() {
		if cli.transport != nil {
			cli.transport.CloseIdleConnections()
		}
	}()

	relPath := "/" + url.PathEscape(idx) + "/_bulk?refresh=true"
	status, respBody, _, _, err := cli.do(ctx, http.MethodPost, relPath, buf.Bytes(), "application/x-ndjson", maxESSearchRawBytes)
	if err != nil {
		return 0, nil, err
	}
	if status < 200 || status >= 300 {
		return 0, nil, formatESHTTPFailure(status, respBody)
	}

	var bulkResp struct {
		Errors bool                        `json:"errors"`
		Items  []map[string]map[string]any `json:"items"`
	}
	if err := json.Unmarshal(respBody, &bulkResp); err != nil {
		return int64(len(docs)), nil, nil
	}
	if len(bulkResp.Items) == 0 {
		return int64(len(docs)), nil, nil
	}
	var indexed int64
	var itemErrs []BulkItemError
	for i, entry := range bulkResp.Items {
		var outcome map[string]any
		for _, v := range entry {
			outcome = v
			break
		}
		st := int(esInt64(outcome["status"]))
		if outcome["error"] != nil || (st >= 400) {
			reason := fmt.Sprintf("HTTP %d", st)
			if em, ok := outcome["error"].(map[string]any); ok {
				if r := esStr(em["reason"]); r != "" {
					reason = r
				} else if t := esStr(em["type"]); t != "" {
					reason = t
				}
			} else if s := esStr(outcome["error"]); s != "" {
				reason = s
			}
			itemErrs = append(itemErrs, BulkItemError{Index: i, Status: st, Reason: sqlutil.RedactSQL(reason)})
		} else {
			indexed++
		}
	}
	return indexed, itemErrs, nil
}

// ExportDocuments paginates all matching documents from an Elasticsearch index and invokes onHit for each hit.
func ExportDocuments(ctx context.Context, cfg driver.ResolvedConfig, indexName, queryJSON string, batchSize int, onHit func(id string, source map[string]any) error) (int64, error) {
	idx, err := validateIndexName(indexName, false)
	if err != nil {
		return 0, err
	}
	if batchSize <= 0 {
		batchSize = 500
	}
	if batchSize > 5000 {
		batchSize = 5000
	}

	var queryObj any = map[string]any{"match_all": map[string]any{}}
	if q := strings.TrimSpace(queryJSON); q != "" {
		if err := json.Unmarshal([]byte(q), &queryObj); err != nil {
			return 0, rpc.Error("BAD_PARAMS", "Elasticsearch 导出查询条件不是合法的 JSON")
		}
	}

	cli, err := newESClientFromConfig(cfg)
	if err != nil {
		return 0, err
	}
	defer func() {
		if cli.transport != nil {
			cli.transport.CloseIdleConnections()
		}
	}()

	relPath := "/" + url.PathEscape(idx) + "/_search"
	var exported int64
	from := 0
	for {
		if err := ctx.Err(); err != nil {
			return exported, err
		}
		reqBody, _ := json.Marshal(map[string]any{
			"from":  from,
			"size":  batchSize,
			"query": queryObj,
		})
		status, respBody, _, _, err := cli.do(ctx, http.MethodPost, relPath, reqBody, "application/json", maxESSearchRawBytes)
		if err != nil {
			return exported, err
		}
		if status < 200 || status >= 300 {
			return exported, formatESHTTPFailure(status, respBody)
		}
		var rawResp struct {
			Hits struct {
				Total json.RawMessage `json:"total"`
				Hits  []struct {
					ID     string         `json:"_id"`
					Source map[string]any `json:"_source"`
				} `json:"hits"`
			} `json:"hits"`
		}
		if err := json.Unmarshal(respBody, &rawResp); err != nil {
			return exported, rpc.Error("DB_ES_REQUEST_FAILED", "解析 Elasticsearch 搜索结果失败")
		}
		if len(rawResp.Hits.Hits) == 0 {
			break
		}
		for _, h := range rawResp.Hits.Hits {
			src := h.Source
			if src == nil {
				src = map[string]any{}
			}
			if err := onHit(h.ID, src); err != nil {
				return exported, err
			}
			exported++
		}
		from += len(rawResp.Hits.Hits)
		total := parseESTotal(rawResp.Hits.Total)
		if len(rawResp.Hits.Hits) < batchSize || (total > 0 && int64(from) >= total) {
			break
		}
	}
	return exported, nil
}
