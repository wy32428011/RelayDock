package netx

import (
	"bufio"
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	// MaxHTTPTunnelResponseBytes caps HTTP tunnel response bodies to protect local memory.
	MaxHTTPTunnelResponseBytes = 64 * 1024 * 1024
	navicatPacketMagic         = uint32(111)
)

// HTTPTunnelConfig configures a Navicat-compatible HTTP tunnel endpoint.
// Secret stays strictly in memory and is never serialized into logs or SQLite.
type HTTPTunnelConfig struct {
	URL               string
	AuthMode          string // none | basic | bearer | shared_secret
	Username          string
	Secret            string
	AllowInsecureHTTP bool
	Headers           map[string]string
	ScriptType        string // php | asp | jsp | generic
	Encoding          string
	UseBase64         bool
}

// HTTPTunnelTarget specifies the target database coordinates passed to the tunnel script.
type HTTPTunnelTarget struct {
	Engine   string
	Host     string
	Port     int
	Username string
	Password string
	Database string
}

// HTTPTunnelColumn describes a column returned by an HTTP tunnel query.
type HTTPTunnelColumn struct {
	Name   string `json:"name"`
	Table  string `json:"table,omitempty"`
	DBType string `json:"type,omitempty"`
	Flag   uint32 `json:"flag,omitempty"`
	Length uint32 `json:"length,omitempty"`
}

// HTTPTunnelResponse is the normalized parsed response from either a Navicat binary ntunnel
// script (php/asp/jsp) or a generic JSON HTTP tunnel gateway.
type HTTPTunnelResponse struct {
	OK              bool               `json:"ok"`
	Errno           uint32             `json:"errno"`
	ErrorMessage    string             `json:"error,omitempty"`
	HostInfo        string             `json:"hostInfo,omitempty"`
	ProtocolVersion string             `json:"protocolVersion,omitempty"`
	ServerVersion   string             `json:"serverVersion,omitempty"`
	AffectedRows    int64              `json:"affectedRows"`
	LastInsertID    string             `json:"lastInsertId,omitempty"`
	Columns         []HTTPTunnelColumn `json:"columns,omitempty"`
	Rows            [][]any            `json:"rows,omitempty"`
}

// HTTPTunnelClient executes Navicat ntunnel-compatible HTTP tunnel requests (actn=C/Q/T/P)
// over an optional per-connection or global proxy and custom TLS configuration.
type HTTPTunnelClient struct {
	cfg       HTTPTunnelConfig
	parsedURL *url.URL
	transport *http.Transport
	client    *http.Client
	dialFn    func(ctx context.Context, network, addr string) (net.Conn, error)
	tlsCfg    *tls.Config
	timeout   time.Duration
}

// NewHTTPTunnelClient validates cfg and creates an HTTPTunnelClient wired to dialFn and tlsCfg.
func NewHTTPTunnelClient(
	cfg HTTPTunnelConfig,
	dialFn func(ctx context.Context, network, addr string) (net.Conn, error),
	tlsCfg *tls.Config,
	timeout time.Duration,
) (*HTTPTunnelClient, error) {
	u, err := ValidateHTTPTunnel(cfg.URL, cfg.AllowInsecureHTTP)
	if err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if dialFn == nil {
		d := net.Dialer{Timeout: timeout, KeepAlive: 30 * time.Second}
		dialFn = d.DialContext
	}
	var transportTLS *tls.Config
	if tlsCfg != nil {
		transportTLS = tlsCfg.Clone()
	} else {
		transportTLS = &tls.Config{MinVersion: tls.VersionTLS12}
	}
	tr := &http.Transport{
		DialContext:           dialFn,
		TLSClientConfig:       transportTLS,
		ForceAttemptHTTP2:     false,
		MaxIdleConns:          8,
		IdleConnTimeout:       60 * time.Second,
		TLSHandshakeTimeout:   min(timeout, 15*time.Second),
		ResponseHeaderTimeout: timeout,
	}
	return &HTTPTunnelClient{
		cfg:       cfg,
		parsedURL: u,
		transport: tr,
		client: &http.Client{
			Transport: tr,
			Timeout:   timeout,
		},
		dialFn:  dialFn,
		tlsCfg:  transportTLS,
		timeout: timeout,
	}, nil
}

// Config returns a redacted copy of the tunnel configuration (without Secret).
func (c *HTTPTunnelClient) Config() HTTPTunnelConfig {
	cp := c.cfg
	cp.Secret = ""
	return cp
}

// Close releases idle HTTP connections held by this tunnel client.
func (c *HTTPTunnelClient) Close() {
	if c != nil && c.transport != nil {
		c.transport.CloseIdleConnections()
	}
}

// Connect sends Navicat ntunnel actn=C to verify connectivity and inspect server version.
func (c *HTTPTunnelClient) Connect(ctx context.Context, target HTTPTunnelTarget) (HTTPTunnelResponse, error) {
	return c.SendAction(ctx, "C", target, nil)
}

// Ping sends Navicat ntunnel actn=P to check tunnel liveness.
func (c *HTTPTunnelClient) Ping(ctx context.Context, target HTTPTunnelTarget) (HTTPTunnelResponse, error) {
	return c.SendAction(ctx, "P", target, nil)
}

// Test sends Navicat ntunnel actn=T to test/list tunnel database availability.
func (c *HTTPTunnelClient) Test(ctx context.Context, target HTTPTunnelTarget) (HTTPTunnelResponse, error) {
	return c.SendAction(ctx, "T", target, nil)
}

// Query sends Navicat ntunnel actn=Q with one or more SQL statements.
func (c *HTTPTunnelClient) Query(ctx context.Context, target HTTPTunnelTarget, queries ...string) (HTTPTunnelResponse, error) {
	return c.SendAction(ctx, "Q", target, queries)
}

// SendAction performs a Navicat ntunnel POST request for actn ("C", "Q", "T", "P").
func (c *HTTPTunnelClient) SendAction(ctx context.Context, actn string, target HTTPTunnelTarget, queries []string) (HTTPTunnelResponse, error) {
	if c == nil || c.client == nil {
		return HTTPTunnelResponse{}, rpc.Error("DB_CONNECT_FAILED", "HTTP 隧道客户端未初始化")
	}
	actn = strings.ToUpper(strings.TrimSpace(actn))
	switch actn {
	case "C", "Q", "T", "P":
	default:
		return HTTPTunnelResponse{}, rpc.Error("BAD_PARAMS", "不支持的 HTTP 隧道动作指令："+actn)
	}

	encodeVal := func(v string) string {
		if !c.cfg.UseBase64 {
			return v
		}
		return base64.StdEncoding.EncodeToString([]byte(v))
	}

	form := url.Values{}
	form.Set("actn", actn)
	if c.cfg.UseBase64 {
		form.Set("encodeBase64", "1")
	}
	if target.Host != "" {
		form.Set("host", encodeVal(target.Host))
	}
	if target.Port > 0 {
		form.Set("port", encodeVal(strconv.Itoa(target.Port)))
	}
	if target.Username != "" {
		form.Set("login", encodeVal(target.Username))
	}
	if target.Password != "" {
		form.Set("password", encodeVal(target.Password))
	}
	if target.Database != "" {
		form.Set("db", encodeVal(target.Database))
	}
	if enc := strings.TrimSpace(c.cfg.Encoding); enc != "" {
		form.Set("charset", enc)
		form.Set("encoding", enc)
	}
	if target.Engine != "" {
		form.Set("engine", target.Engine)
	}
	for _, q := range queries {
		form.Add("q[]", encodeVal(q))
	}

	reqBody := []byte(form.Encode())
	defer clear(reqBody)

	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.parsedURL.String(), bytes.NewReader(reqBody))
	if err != nil {
		return HTTPTunnelResponse{}, rpc.Error("DB_CONNECT_FAILED", "构造 HTTP 隧道请求失败")
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/octet-stream, application/json, */*")
	req.Header.Set("User-Agent", "RelayDock-HTTPTunnel/1.0")
	scriptType := strings.ToLower(strings.TrimSpace(c.cfg.ScriptType))
	if scriptType == "" {
		scriptType = "php"
	}
	req.Header.Set("X-RelayDock-Tunnel-Script", scriptType)

	// Apply custom headers first (excluding hop-by-hop headers)
	for k, v := range c.cfg.Headers {
		ck := http.CanonicalHeaderKey(strings.TrimSpace(k))
		if ck == "" || ck == "Host" || ck == "Content-Length" || ck == "Transfer-Encoding" {
			continue
		}
		req.Header.Set(ck, v)
	}
	// Apply tunnel auth credentials (never embedded in URL)
	c.applyAuthHeaders(req.Header)

	resp, err := c.client.Do(req)
	if err != nil {
		if errors.Is(err, context.Canceled) {
			return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_CANCELLED", "HTTP 隧道请求已取消")
		}
		if errors.Is(err, context.DeadlineExceeded) {
			return HTTPTunnelResponse{}, rpc.Retry("TIMEOUT", "HTTP 隧道请求超时")
		}
		return HTTPTunnelResponse{}, rpc.Retry("DB_CONNECT_FAILED", "连接 HTTP 隧道端点失败："+err.Error())
	}
	defer resp.Body.Close()

	body, rErr := io.ReadAll(io.LimitReader(resp.Body, MaxHTTPTunnelResponseBytes+1))
	if rErr != nil {
		return HTTPTunnelResponse{}, rpc.Retry("DB_CONNECT_FAILED", "读取 HTTP 隧道响应失败")
	}
	if len(body) > MaxHTTPTunnelResponseBytes {
		return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "HTTP 隧道响应体超出 64 MiB 安全上限")
	}

	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden {
		return HTTPTunnelResponse{}, rpc.Error("DB_AUTH_FAILED", fmt.Sprintf("HTTP 隧道鉴权失败（HTTP %d）", resp.StatusCode))
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		snippet := strings.TrimSpace(string(body))
		if len(snippet) > 256 {
			snippet = snippet[:256]
		}
		return HTTPTunnelResponse{}, rpc.Retry("DB_CONNECT_FAILED", fmt.Sprintf("HTTP 隧道返回异常状态码 HTTP %d：%s", resp.StatusCode, snippet))
	}

	return parseHTTPTunnelBody(actn, resp.Header.Get("Content-Type"), body)
}

func (c *HTTPTunnelClient) applyAuthHeaders(h http.Header) {
	mode := strings.ToLower(strings.TrimSpace(c.cfg.AuthMode))
	switch mode {
	case "basic":
		if c.cfg.Username != "" || c.cfg.Secret != "" {
			raw := []byte(c.cfg.Username + ":" + c.cfg.Secret)
			h.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString(raw))
			clear(raw)
		}
	case "bearer":
		if c.cfg.Secret != "" {
			h.Set("Authorization", "Bearer "+c.cfg.Secret)
		}
	case "shared_secret":
		if c.cfg.Secret != "" {
			h.Set("X-Tunnel-Auth", c.cfg.Secret)
		}
	}
}

// DialContext opens a raw TCP-over-HTTP CONNECT tunnel through the configured HTTP tunnel endpoint
// for callers requiring a stream net.Conn.
func (c *HTTPTunnelClient) DialContext(ctx context.Context, _, targetAddr string) (net.Conn, error) {
	if c == nil || c.parsedURL == nil {
		return nil, rpc.Error("DB_CONNECT_FAILED", "HTTP 隧道客户端未初始化")
	}
	addr := proxyAddr(c.parsedURL)
	conn, err := c.dialFn(ctx, "tcp", addr)
	if err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "无法连接到 HTTP 隧道网关")
	}
	keep := false
	defer func() {
		if !keep {
			_ = conn.Close()
		}
	}()

	if strings.EqualFold(c.parsedURL.Scheme, "https") {
		tlsCfg := c.tlsCfg.Clone()
		if tlsCfg.ServerName == "" {
			tlsCfg.ServerName = c.parsedURL.Hostname()
		}
		tlsConn := tls.Client(conn, tlsCfg)
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			return nil, rpc.Retry("DB_TLS_FAILED", "HTTP 隧道网关 TLS 握手失败")
		}
		conn = tlsConn
	}

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	req := &http.Request{
		Method: http.MethodConnect,
		URL:    &url.URL{Opaque: targetAddr},
		Host:   targetAddr,
		Header: make(http.Header),
	}
	for k, v := range c.cfg.Headers {
		ck := http.CanonicalHeaderKey(strings.TrimSpace(k))
		if ck != "" && ck != "Host" && ck != "Content-Length" {
			req.Header.Set(ck, v)
		}
	}
	c.applyAuthHeaders(req.Header)
	if err := req.Write(conn); err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "发送 HTTP 隧道 CONNECT 握手失败")
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "读取 HTTP 隧道 CONNECT 响应失败")
	}
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusProxyAuthRequired {
		return nil, rpc.Error("DB_AUTH_FAILED", "HTTP 隧道 CONNECT 认证失败")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, rpc.Retry("DB_CONNECT_FAILED", fmt.Sprintf("HTTP 隧道拒绝建立流式连接（HTTP %d）", resp.StatusCode))
	}
	if !stop() || ctx.Err() != nil {
		return nil, ctx.Err()
	}
	_ = conn.SetDeadline(time.Time{})
	keep = true
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}

func parseHTTPTunnelBody(actn, contentType string, body []byte) (HTTPTunnelResponse, error) {
	trimmed := bytes.TrimSpace(body)
	if len(trimmed) == 0 {
		if actn == "P" {
			return HTTPTunnelResponse{OK: true}, nil
		}
		return HTTPTunnelResponse{}, rpc.Error("DB_CONNECT_FAILED", "HTTP 隧道返回空响应")
	}

	// JSON response path (generic gateway or JSON-enabled ntunnel)
	if strings.Contains(strings.ToLower(contentType), "json") || trimmed[0] == '{' {
		return parseHTTPTunnelJSON(trimmed)
	}

	// Navicat ntunnel binary wire format (16-byte header starting with big-endian uint32(111))
	if len(body) >= 16 && binary.BigEndian.Uint32(body[0:4]) == navicatPacketMagic {
		return parseNavicatBinaryPacket(actn, body)
	}

	// Plain-text OK/pong fallback for simple health check scripts on actn=P/T
	if actn == "P" || actn == "T" {
		txt := string(trimmed)
		return HTTPTunnelResponse{OK: true, ServerVersion: txt}, nil
	}

	return HTTPTunnelResponse{}, rpc.Error("DB_CONNECT_FAILED", "无法识别的 HTTP 隧道响应格式（需为 Navicat ntunnel 二进制包或 JSON 响应）")
}

func parseHTTPTunnelJSON(data []byte) (HTTPTunnelResponse, error) {
	var wire struct {
		OK              *bool              `json:"ok"`
		Errno           uint32             `json:"errno"`
		Error           string             `json:"error"`
		Message         string             `json:"message"`
		HostInfo        string             `json:"hostInfo"`
		ProtocolVersion string             `json:"protocolVersion"`
		ServerVersion   string             `json:"serverVersion"`
		AffectedRows    int64              `json:"affectedRows"`
		LastInsertID    json.RawMessage    `json:"lastInsertId"`
		Columns         []HTTPTunnelColumn `json:"columns"`
		Rows            [][]any            `json:"rows"`
	}
	dec := json.NewDecoder(bytes.NewReader(data))
	dec.UseNumber()
	if err := dec.Decode(&wire); err != nil {
		return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "解析 HTTP 隧道 JSON 响应失败："+err.Error())
	}
	ok := true
	if wire.OK != nil {
		ok = *wire.OK
	}
	errMsg := strings.TrimSpace(wire.Error)
	if errMsg == "" {
		errMsg = strings.TrimSpace(wire.Message)
	}
	if wire.Errno != 0 {
		ok = false
	}
	lastID := ""
	if len(wire.LastInsertID) > 0 && string(wire.LastInsertID) != "null" {
		var s string
		if json.Unmarshal(wire.LastInsertID, &s) == nil {
			lastID = s
		} else {
			lastID = strings.Trim(string(wire.LastInsertID), `"`)
		}
	}
	// Normalize json.Number values in rows to int64/float64 cleanly.
	rows := make([][]any, len(wire.Rows))
	for i, r := range wire.Rows {
		out := make([]any, len(r))
		for j, cell := range r {
			if num, isNum := cell.(json.Number); isNum {
				if iv, err := num.Int64(); err == nil {
					out[j] = iv
				} else if fv, err := num.Float64(); err == nil {
					out[j] = fv
				} else {
					out[j] = num.String()
				}
			} else {
				out[j] = cell
			}
		}
		rows[i] = out
	}

	res := HTTPTunnelResponse{
		OK:              ok,
		Errno:           wire.Errno,
		ErrorMessage:    errMsg,
		HostInfo:        wire.HostInfo,
		ProtocolVersion: wire.ProtocolVersion,
		ServerVersion:   wire.ServerVersion,
		AffectedRows:    wire.AffectedRows,
		LastInsertID:    lastID,
		Columns:         wire.Columns,
		Rows:            rows,
	}
	if !res.OK {
		if res.ErrorMessage == "" {
			res.ErrorMessage = fmt.Sprintf("HTTP 隧道远端数据库返回错误码 %d", res.Errno)
		}
		return res, rpc.Error("DB_QUERY_FAILED", res.ErrorMessage)
	}
	return res, nil
}

// parseNavicatBinaryPacket decodes Navicat ntunnel_mysql/pgsql/sqlite binary packets:
//   - Header (16 bytes): magic(4=111) + version(2=202) + errno(4) + reserved(6)
//   - If errno != 0: EchoBlock(errorMessage)
//   - If actn == "C" || "P" || "T" and no resultset header: EchoBlock(hostInfo) + EchoBlock(protoVer) + EchoBlock(serverVer)
//   - If actn == "Q" (or resultset payload >= 44 bytes):
//     affectRows(4) + insertID(4) + numFields(4) + numRows(4) + reserved(12)
//     followed by numFields * (EchoBlock(name) + EchoBlock(table) + type(4) + flag(4) + length(4))
//     followed by numRows * numFields * EchoBlock(cell)
func parseNavicatBinaryPacket(actn string, data []byte) (HTTPTunnelResponse, error) {
	if len(data) < 16 {
		return HTTPTunnelResponse{}, rpc.Error("DB_CONNECT_FAILED", "Navicat HTTP 隧道响应头不完整")
	}
	errno := binary.BigEndian.Uint32(data[6:10])
	r := bytes.NewReader(data[16:])

	if errno != 0 {
		msgBytes, isNull, err := readNavicatBlock(r)
		msg := fmt.Sprintf("HTTP 隧道远端数据库错误（errno=%d）", errno)
		if err == nil && !isNull && len(msgBytes) > 0 {
			msg = string(msgBytes)
		}
		return HTTPTunnelResponse{
			OK:           false,
			Errno:        errno,
			ErrorMessage: msg,
		}, rpc.Error("DB_QUERY_FAILED", msg)
	}

	if actn == "C" || actn == "P" || actn == "T" {
		hostInfo, _, _ := readNavicatBlock(r)
		protoVer, _, _ := readNavicatBlock(r)
		serverVer, _, _ := readNavicatBlock(r)
		return HTTPTunnelResponse{
			OK:              true,
			HostInfo:        string(hostInfo),
			ProtocolVersion: string(protoVer),
			ServerVersion:   string(serverVer),
		}, nil
	}

	// Result-set payload: 4+4+4+4+12 = 28 bytes after 16-byte header
	if r.Len() < 28 {
		return HTTPTunnelResponse{OK: true}, nil
	}
	var rsHdr [28]byte
	if _, err := io.ReadFull(r, rsHdr[:]); err != nil {
		return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "读取 HTTP 隧道结果集头失败")
	}
	affected := int64(binary.BigEndian.Uint32(rsHdr[0:4]))
	insertID := binary.BigEndian.Uint32(rsHdr[4:8])
	numFields := int(binary.BigEndian.Uint32(rsHdr[8:12]))
	numRows := int(binary.BigEndian.Uint32(rsHdr[12:16]))

	if numFields < 0 || numFields > 16384 || numRows < 0 || numRows > 10_000_000 {
		return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "HTTP 隧道结果集元数据超出安全范围")
	}

	cols := make([]HTTPTunnelColumn, 0, numFields)
	for i := 0; i < numFields; i++ {
		nameB, _, err := readNavicatBlock(r)
		if err != nil {
			return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "解析 HTTP 隧道列名失败")
		}
		tblB, _, err := readNavicatBlock(r)
		if err != nil {
			return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "解析 HTTP 隧道表名失败")
		}
		var meta [12]byte
		if _, err := io.ReadFull(r, meta[:]); err != nil {
			return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "解析 HTTP 隧道列类型元数据失败")
		}
		colType := binary.BigEndian.Uint32(meta[0:4])
		colFlag := binary.BigEndian.Uint32(meta[4:8])
		colLen := binary.BigEndian.Uint32(meta[8:12])
		cols = append(cols, HTTPTunnelColumn{
			Name:   string(nameB),
			Table:  string(tblB),
			DBType: navicatMySQLFieldTypeName(colType),
			Flag:   colFlag,
			Length: colLen,
		})
	}

	rows := make([][]any, 0, min(numRows, 1024))
	for rowIdx := 0; rowIdx < numRows; rowIdx++ {
		row := make([]any, numFields)
		for colIdx := 0; colIdx < numFields; colIdx++ {
			cellBytes, isNull, err := readNavicatBlock(r)
			if err != nil {
				return HTTPTunnelResponse{}, rpc.Error("DB_QUERY_FAILED", "解析 HTTP 隧道结果行失败")
			}
			if isNull {
				row[colIdx] = nil
			} else if (cols[colIdx].Flag & 128) != 0 { // MySQL BINARY_FLAG
				cp := make([]byte, len(cellBytes))
				copy(cp, cellBytes)
				row[colIdx] = cp
			} else {
				row[colIdx] = string(cellBytes)
			}
		}
		rows = append(rows, row)
	}

	lastIDStr := ""
	if insertID > 0 {
		lastIDStr = strconv.FormatUint(uint64(insertID), 10)
	}
	return HTTPTunnelResponse{
		OK:           true,
		AffectedRows: affected,
		LastInsertID: lastIDStr,
		Columns:      cols,
		Rows:         rows,
	}, nil
}

func readNavicatBlock(r *bytes.Reader) ([]byte, bool, error) {
	tag, err := r.ReadByte()
	if err != nil {
		return nil, false, err
	}
	if tag == 0xFF {
		return nil, true, nil
	}
	var length int
	if tag == 0xFE {
		var lbuf [4]byte
		if _, err := io.ReadFull(r, lbuf[:]); err != nil {
			return nil, false, err
		}
		length = int(binary.BigEndian.Uint32(lbuf[:]))
	} else {
		length = int(tag)
	}
	if length < 0 || length > r.Len() {
		return nil, false, io.ErrUnexpectedEOF
	}
	buf := make([]byte, length)
	if _, err := io.ReadFull(r, buf); err != nil {
		return nil, false, err
	}
	return buf, false, nil
}

func writeNavicatBlock(buf *bytes.Buffer, val []byte, isNull bool) {
	if isNull {
		buf.WriteByte(0xFF)
		return
	}
	if len(val) < 254 {
		buf.WriteByte(byte(len(val)))
	} else {
		buf.WriteByte(0xFE)
		var lbuf [4]byte
		binary.BigEndian.PutUint32(lbuf[:], uint32(len(val)))
		buf.Write(lbuf[:])
	}
	buf.Write(val)
}

// EncodeNavicatBinaryConnInfo encodes a Navicat ntunnel binary connection-info packet (actn=C/P).
func EncodeNavicatBinaryConnInfo(errno uint32, hostInfo, protoVer, serverVer, errMsg string) []byte {
	var buf bytes.Buffer
	var hdr [16]byte
	binary.BigEndian.PutUint32(hdr[0:4], navicatPacketMagic)
	binary.BigEndian.PutUint16(hdr[4:6], 202)
	binary.BigEndian.PutUint32(hdr[6:10], errno)
	buf.Write(hdr[:])
	if errno != 0 {
		writeNavicatBlock(&buf, []byte(errMsg), false)
		return buf.Bytes()
	}
	writeNavicatBlock(&buf, []byte(hostInfo), false)
	writeNavicatBlock(&buf, []byte(protoVer), false)
	writeNavicatBlock(&buf, []byte(serverVer), false)
	return buf.Bytes()
}

// EncodeNavicatBinaryResultSet encodes a Navicat ntunnel binary query result packet (actn=Q).
func EncodeNavicatBinaryResultSet(errno uint32, errMsg string, affected, insertID uint32, cols []HTTPTunnelColumn, rows [][]any) []byte {
	var buf bytes.Buffer
	var hdr [16]byte
	binary.BigEndian.PutUint32(hdr[0:4], navicatPacketMagic)
	binary.BigEndian.PutUint16(hdr[4:6], 202)
	binary.BigEndian.PutUint32(hdr[6:10], errno)
	buf.Write(hdr[:])
	if errno != 0 {
		writeNavicatBlock(&buf, []byte(errMsg), false)
		return buf.Bytes()
	}
	var rsHdr [28]byte
	binary.BigEndian.PutUint32(rsHdr[0:4], affected)
	binary.BigEndian.PutUint32(rsHdr[4:8], insertID)
	binary.BigEndian.PutUint32(rsHdr[8:12], uint32(len(cols)))
	binary.BigEndian.PutUint32(rsHdr[12:16], uint32(len(rows)))
	buf.Write(rsHdr[:])
	for _, c := range cols {
		writeNavicatBlock(&buf, []byte(c.Name), false)
		writeNavicatBlock(&buf, []byte(c.Table), false)
		var meta [12]byte
		binary.BigEndian.PutUint32(meta[0:4], 253) // VARCHAR
		binary.BigEndian.PutUint32(meta[4:8], c.Flag)
		binary.BigEndian.PutUint32(meta[8:12], c.Length)
		buf.Write(meta[:])
	}
	for _, r := range rows {
		for i := range cols {
			if i >= len(r) || r[i] == nil {
				writeNavicatBlock(&buf, nil, true)
			} else if b, ok := r[i].([]byte); ok {
				writeNavicatBlock(&buf, b, false)
			} else {
				writeNavicatBlock(&buf, []byte(fmt.Sprint(r[i])), false)
			}
		}
	}
	return buf.Bytes()
}

func navicatMySQLFieldTypeName(t uint32) string {
	switch t {
	case 1:
		return "TINYINT"
	case 2:
		return "SMALLINT"
	case 3:
		return "INT"
	case 4:
		return "FLOAT"
	case 5:
		return "DOUBLE"
	case 7:
		return "TIMESTAMP"
	case 8:
		return "BIGINT"
	case 10:
		return "DATE"
	case 11:
		return "TIME"
	case 12:
		return "DATETIME"
	case 245:
		return "JSON"
	case 246:
		return "DECIMAL"
	case 252:
		return "BLOB"
	case 253, 254:
		return "VARCHAR"
	default:
		return "TEXT"
	}
}
