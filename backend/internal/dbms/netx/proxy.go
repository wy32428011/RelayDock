package netx

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

// ProxyResolver resolves the global RelayDock proxy URL (implemented by *state.Store).
type ProxyResolver interface {
	ResolveProxy(context.Context) (*url.URL, bool, error)
}

// ProxyConfig holds per-connection proxy settings (Password stays strictly in memory).
type ProxyConfig struct {
	Enabled  bool
	Scheme   string // http | https | socks5 | socks5h
	Host     string
	Port     int
	Username string
	Password string
}

// ValidateProxyConfig validates a per-connection ProxyConfig and builds a dialable *url.URL.
// Returns (nil, nil) when cfg is nil or disabled.
func ValidateProxyConfig(cfg *ProxyConfig) (*url.URL, error) {
	if cfg == nil || !cfg.Enabled {
		return nil, nil
	}
	scheme := strings.ToLower(strings.TrimSpace(cfg.Scheme))
	switch scheme {
	case "http", "https", "socks5", "socks5h":
	default:
		return nil, rpc.Error("BAD_PARAMS", "单连接代理协议无效，仅支持 http、https、socks5 或 socks5h")
	}
	host := strings.TrimSpace(cfg.Host)
	if host == "" || len(host) > 512 || strings.ContainsAny(host, "@ \t\r\n/\\?#") || strings.Contains(host, "://") {
		return nil, rpc.Error("BAD_PARAMS", "单连接代理主机地址无效（禁止包含协议前缀或内嵌凭据）")
	}
	if cfg.Port < 1 || cfg.Port > 65535 {
		return nil, rpc.Error("BAD_PARAMS", "单连接代理端口必须在 1–65535 之间")
	}
	u := &url.URL{
		Scheme: scheme,
		Host:   net.JoinHostPort(host, strconv.Itoa(cfg.Port)),
	}
	if cfg.Username != "" || cfg.Password != "" {
		u.User = url.UserPassword(cfg.Username, cfg.Password)
	}
	return u, nil
}

// DialDirect opens a direct TCP connection or routes through Store.ResolveProxy when requested.
func DialDirect(ctx context.Context, timeout, keepAlive time.Duration, useProxy bool, resolver ProxyResolver, network, addr string) (net.Conn, error) {
	return DialWithProxy(ctx, timeout, keepAlive, nil, useProxy, resolver, network, addr)
}

// DialWithProxy opens a TCP connection, preferring an enabled per-connection proxy over the global proxy.
func DialWithProxy(ctx context.Context, timeout, keepAlive time.Duration, connProxy *ProxyConfig, useGlobalProxy bool, resolver ProxyResolver, network, addr string) (net.Conn, error) {
	if network == "" {
		network = "tcp"
	}
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	if keepAlive <= 0 {
		keepAlive = 30 * time.Second
	}
	if connProxy != nil && connProxy.Enabled {
		proxyURL, err := ValidateProxyConfig(connProxy)
		if err != nil {
			return nil, err
		}
		if proxyURL != nil {
			dialCtx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			return dialViaProxy(dialCtx, proxyURL, addr, keepAlive)
		}
	}
	if useGlobalProxy && resolver != nil {
		proxyURL, configured, err := resolver.ResolveProxy(ctx)
		if err != nil {
			return nil, err
		}
		if configured && proxyURL != nil {
			dialCtx, cancel := context.WithTimeout(ctx, timeout)
			defer cancel()
			return dialViaProxy(dialCtx, proxyURL, addr, keepAlive)
		}
	}
	d := net.Dialer{
		Timeout:   timeout,
		KeepAlive: keepAlive,
	}
	return d.DialContext(ctx, network, addr)
}

func proxyAddr(u *url.URL) string {
	host := u.Hostname()
	port := u.Port()
	if port == "" {
		switch strings.ToLower(u.Scheme) {
		case "https":
			port = "443"
		case "http":
			port = "80"
		case "socks5", "socks5h":
			port = "1080"
		}
	}
	return net.JoinHostPort(host, port)
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufferedConn) Read(p []byte) (int, error) { return b.r.Read(p) }

func dialViaProxy(ctx context.Context, proxyURL *url.URL, targetAddr string, keepAlive time.Duration) (net.Conn, error) {
	switch strings.ToLower(proxyURL.Scheme) {
	case "http", "https":
		return dialHTTPConnect(ctx, proxyURL, targetAddr, keepAlive)
	case "socks5", "socks5h":
		return dialSOCKS5(ctx, proxyURL, targetAddr, keepAlive)
	default:
		return nil, rpc.Error("PROXY_UNSUPPORTED", "不支持的代理协议，仅支持 http、https、socks5 或 socks5h")
	}
}

func dialHTTPConnect(ctx context.Context, proxyURL *url.URL, targetAddr string, keepAlive time.Duration) (net.Conn, error) {
	d := net.Dialer{KeepAlive: keepAlive}
	conn, err := d.DialContext(ctx, "tcp", proxyAddr(proxyURL))
	if err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "无法连接到配置的代理服务器")
	}
	keep := false
	defer func() {
		if !keep {
			_ = conn.Close()
		}
	}()

	if strings.EqualFold(proxyURL.Scheme, "https") {
		tlsConn := tls.Client(conn, &tls.Config{
			ServerName: proxyURL.Hostname(),
			MinVersion: tls.VersionTLS12,
		})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			return nil, rpc.Retry("DB_CONNECT_FAILED", "与 HTTPS 代理服务器 TLS 握手失败")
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
	req.Header.Set("Proxy-Connection", "Keep-Alive")
	if proxyURL.User != nil {
		u := proxyURL.User.Username()
		p, _ := proxyURL.User.Password()
		raw := []byte(u + ":" + p)
		req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString(raw))
		clear(raw)
	}
	if err := req.Write(conn); err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "向代理发送 CONNECT 隧道请求失败")
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "读取代理服务器响应失败")
	}
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusProxyAuthRequired {
		return nil, rpc.Error("PROXY_AUTH_FAILED", "代理服务器认证失败，请检查系统代理凭据")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, rpc.Retry("DB_CONNECT_FAILED", fmt.Sprintf("代理服务器拒绝建立数据库连接隧道（HTTP %d）", resp.StatusCode))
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

func dialSOCKS5(ctx context.Context, proxyURL *url.URL, targetAddr string, keepAlive time.Duration) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(targetAddr)
	if err != nil {
		return nil, rpc.Error("BAD_PARAMS", "数据库目标地址格式无效")
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return nil, rpc.Error("BAD_PARAMS", "数据库目标端口无效")
	}

	d := net.Dialer{KeepAlive: keepAlive}
	conn, err := d.DialContext(ctx, "tcp", proxyAddr(proxyURL))
	if err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "无法连接到 SOCKS5 代理服务器")
	}
	keep := false
	defer func() {
		if !keep {
			_ = conn.Close()
		}
	}()

	if deadline, ok := ctx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	greeting := []byte{0x05, 0x01, 0x00}
	if proxyURL.User != nil {
		greeting = []byte{0x05, 0x02, 0x00, 0x02}
	}
	if _, err := conn.Write(greeting); err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "SOCKS5 代理握手失败")
	}
	var mReply [2]byte
	if _, err := io.ReadFull(conn, mReply[:]); err != nil || mReply[0] != 0x05 {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "SOCKS5 代理响应无效")
	}
	switch mReply[1] {
	case 0x00:
	case 0x02:
		if proxyURL.User == nil {
			return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理要求用户名和密码")
		}
		u := proxyURL.User.Username()
		p, _ := proxyURL.User.Password()
		if len(u) > 255 || len(p) > 255 {
			return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理凭据长度超限")
		}
		buf := make([]byte, 0, 3+len(u)+len(p))
		buf = append(buf, 0x01, byte(len(u)))
		buf = append(buf, u...)
		buf = append(buf, byte(len(p)))
		buf = append(buf, p...)
		_, wErr := conn.Write(buf)
		clear(buf)
		if wErr != nil {
			return nil, rpc.Retry("DB_CONNECT_FAILED", "发送 SOCKS5 代理认证失败")
		}
		var aReply [2]byte
		if _, err := io.ReadFull(conn, aReply[:]); err != nil || aReply[0] != 0x01 || aReply[1] != 0x00 {
			return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理认证失败")
		}
	default:
		return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理拒绝客户端认证方式")
	}

	req := make([]byte, 0, 10+len(host))
	req = append(req, 0x05, 0x01, 0x00)
	if ip, parseErr := netip.ParseAddr(host); parseErr == nil {
		if ip.Is4() {
			a4 := ip.As4()
			req = append(req, 0x01)
			req = append(req, a4[:]...)
		} else {
			a16 := ip.As16()
			req = append(req, 0x04)
			req = append(req, a16[:]...)
		}
	} else if strings.EqualFold(proxyURL.Scheme, "socks5") {
		ips, lookupErr := net.DefaultResolver.LookupNetIP(ctx, "ip", host)
		if lookupErr != nil || len(ips) == 0 {
			return nil, rpc.Retry("DB_CONNECT_FAILED", "本地解析数据库目标主机地址失败")
		}
		ip := ips[0].Unmap()
		if ip.Is4() {
			a4 := ip.As4()
			req = append(req, 0x01)
			req = append(req, a4[:]...)
		} else {
			a16 := ip.As16()
			req = append(req, 0x04)
			req = append(req, a16[:]...)
		}
	} else {
		if len(host) > 255 {
			return nil, rpc.Error("BAD_PARAMS", "数据库目标域名超出 SOCKS5 长度限制")
		}
		req = append(req, 0x03, byte(len(host)))
		req = append(req, host...)
	}
	var pb [2]byte
	binary.BigEndian.PutUint16(pb[:], uint16(portNum))
	req = append(req, pb[:]...)

	if _, err := conn.Write(req); err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "发送 SOCKS5 连接请求失败")
	}
	var hdr [4]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil || hdr[0] != 0x05 || hdr[1] != 0x00 {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "SOCKS5 代理连接数据库失败")
	}
	var addrLen int
	switch hdr[3] {
	case 0x01:
		addrLen = 4
	case 0x04:
		addrLen = 16
	case 0x03:
		var ln [1]byte
		if _, err := io.ReadFull(conn, ln[:]); err != nil {
			return nil, rpc.Retry("DB_CONNECT_FAILED", "读取 SOCKS5 响应失败")
		}
		addrLen = int(ln[0])
	default:
		return nil, rpc.Retry("DB_CONNECT_FAILED", "SOCKS5 响应地址类型无效")
	}
	discard := make([]byte, addrLen+2)
	if _, err := io.ReadFull(conn, discard); err != nil {
		return nil, rpc.Retry("DB_CONNECT_FAILED", "读取 SOCKS5 绑定端口失败")
	}
	if !stop() || ctx.Err() != nil {
		return nil, ctx.Err()
	}
	_ = conn.SetDeadline(time.Time{})
	keep = true
	return conn, nil
}
