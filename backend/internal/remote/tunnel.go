package remote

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
	"sync"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// StandaloneSSHConfig configures a standalone SSH jump-host connection
// independent of saved RelayDock hosts.
type StandaloneSSHConfig struct {
	Address     string
	Port        int
	Username    string
	Auth        string        // "password" or "key"
	Secret      string        // password or encrypted key passphrase
	KeyPath     string        // authorized local private key path (read via os.OpenRoot)
	Fingerprint string        // required pinned SHA256:... host key fingerprint
	UseProxy    bool          // dial via Store.ResolveProxy when configured
	ProxyURL    *url.URL      // optional explicit proxy override (http/https/socks5/socks5h)
	Timeout     time.Duration // optional dial/handshake timeout override (<= 0 uses settings)
}

type proxyResolver interface {
	ResolveProxy(context.Context) (*url.URL, bool, error)
}

func closeOnce(c io.Closer) func() {
	var once sync.Once
	return func() {
		once.Do(func() {
			_ = c.Close()
		})
	}
}

// DialSSHClient opens a pinned SSH client for an existing RelayDock host,
// reusing DialPinned and strict HOST_KEY_CHANGED fingerprint verification,
// and returns an idempotent close callback for tunnel lifecycle management.
func (s *Service) DialSSHClient(ctx context.Context, host state.Host) (*ssh.Client, func(), error) {
	client, err := s.DialPinned(ctx, host)
	if err != nil {
		return nil, nil, err
	}
	return client, closeOnce(client), nil
}

// DiscoverStandaloneFingerprint probes an arbitrary SSH endpoint and returns
// its SHA-256 host key fingerprint without sending any authentication credentials.
func (s *Service) DiscoverStandaloneFingerprint(ctx context.Context, addr string, port int) (string, error) {
	return s.DiscoverStandaloneFingerprintWithProxy(ctx, addr, port, false)
}

// DiscoverStandaloneFingerprintWithProxy probes an SSH endpoint for its SHA-256
// host key fingerprint before any authentication, optionally traversing the
// global proxy resolved by Store.ResolveProxy.
func (s *Service) DiscoverStandaloneFingerprintWithProxy(ctx context.Context, addr string, port int, useProxy bool) (string, error) {
	ctx, cancel := s.requestContext(ctx)
	defer cancel()
	canonical, ok := canonicalAddress(addr)
	if !ok || port < 1 || port > 65535 {
		return "", rpc.Error("BAD_PARAMS", "请输入有效的 SSH 跳板机地址和端口（1–65535）")
	}
	timeout, err := s.connectionTimeout(ctx)
	if err != nil {
		return "", err
	}
	var dialTCP func(context.Context, string) (net.Conn, error)
	if useProxy {
		dialTCP, err = s.resolveProxyDialer(ctx, nil)
		if err != nil {
			return "", err
		}
	}
	destination := net.JoinHostPort(canonical, strconv.Itoa(port))
	client, fingerprint, err := s.connectTarget(ctx, destination, "probe", timeout, "", nil, dialTCP)
	if client != nil {
		_ = client.Close()
		return "", rpc.Error("SSH_HOST_KEY", "无法核对 SSH 跳板机主机指纹")
	}
	if fingerprint != "" && ctx.Err() == nil {
		return fingerprint, nil
	}
	return "", err
}

// DialStandaloneSSH connects to an independent SSH jump host with strict
// constant-time fingerprint pinning (blocking on mismatch with HOST_KEY_CHANGED),
// os.OpenRoot private key loading with memory zeroing, and optional global proxy support.
func (s *Service) DialStandaloneSSH(ctx context.Context, cfg StandaloneSSHConfig) (*ssh.Client, func(), error) {
	ctx, cancel := s.requestContext(ctx)
	defer cancel()
	canonical, ok := canonicalAddress(cfg.Address)
	if !ok || cfg.Port < 1 || cfg.Port > 65535 {
		return nil, nil, rpc.Error("BAD_PARAMS", "请输入有效的 SSH 跳板机地址和端口（1–65535）")
	}
	username := strings.TrimSpace(cfg.Username)
	if username == "" || !smallText(username, 128) || (cfg.Auth != "password" && cfg.Auth != "key") {
		return nil, nil, rpc.Error("BAD_PARAMS", "请检查 SSH 跳板机用户名和认证方式")
	}
	expected := strings.TrimSpace(cfg.Fingerprint)
	if expected == "" || !smallText(expected, 256) {
		return nil, nil, rpc.Error("TRUST_REQUIRED", "请先探测并核对独立 SSH 跳板机指纹")
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		var err error
		timeout, err = s.connectionTimeout(ctx)
		if err != nil {
			return nil, nil, err
		}
	}
	method, err := authMethod(cfg.Auth, state.Credential{Secret: cfg.Secret, KeyPath: cfg.KeyPath})
	if err != nil {
		return nil, nil, err
	}
	var dialTCP func(context.Context, string) (net.Conn, error)
	if cfg.ProxyURL != nil || cfg.UseProxy {
		dialTCP, err = s.resolveProxyDialer(ctx, cfg.ProxyURL)
		if err != nil {
			return nil, nil, err
		}
	}
	destination := net.JoinHostPort(canonical, strconv.Itoa(cfg.Port))
	client, _, err := s.connectTarget(ctx, destination, username, timeout, expected, method, dialTCP)
	if err != nil {
		return nil, nil, err
	}
	return client, closeOnce(client), nil
}

func (s *Service) resolveProxyDialer(ctx context.Context, explicit *url.URL) (func(context.Context, string) (net.Conn, error), error) {
	proxyURL := explicit
	if proxyURL == nil {
		resolver, ok := s.store.(proxyResolver)
		if !ok {
			return nil, nil
		}
		resolved, configured, err := resolver.ResolveProxy(ctx)
		if err != nil {
			return nil, err
		}
		if !configured || resolved == nil {
			return nil, nil
		}
		proxyURL = resolved
	}
	scheme := strings.ToLower(proxyURL.Scheme)
	switch scheme {
	case "http", "https", "socks5", "socks5h":
		return func(dialCtx context.Context, targetAddr string) (net.Conn, error) {
			return dialThroughProxy(dialCtx, proxyURL, targetAddr)
		}, nil
	default:
		return nil, rpc.Error("PROXY_UNSUPPORTED", "不支持的代理协议，仅支持 http、https、socks5 或 socks5h")
	}
}

func proxyEndpoint(u *url.URL) string {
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

func dialThroughProxy(ctx context.Context, proxyURL *url.URL, targetAddr string) (net.Conn, error) {
	switch strings.ToLower(proxyURL.Scheme) {
	case "http", "https":
		return dialHTTPConnectProxy(ctx, proxyURL, targetAddr)
	case "socks5", "socks5h":
		return dialSOCKS5Proxy(ctx, proxyURL, targetAddr)
	default:
		return nil, rpc.Error("PROXY_UNSUPPORTED", "不支持的代理协议")
	}
}

type bufferedConn struct {
	net.Conn
	r *bufio.Reader
}

func (b *bufferedConn) Read(p []byte) (int, error) {
	return b.r.Read(p)
}

func dialHTTPConnectProxy(ctx context.Context, proxyURL *url.URL, targetAddr string) (net.Conn, error) {
	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", proxyEndpoint(proxyURL))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "无法连接到配置的代理服务器")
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
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, rpc.Retry("PROXY_CONNECTION", "与 HTTPS 代理服务器 TLS 握手失败")
		}
		conn = tlsConn
	}

	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return nil, rpc.Retry("PROXY_CONNECTION", "设置代理连接超时失败")
		}
	}
	stop := context.AfterFunc(ctx, closeTransport(conn))
	defer stop()

	req := &http.Request{
		Method: http.MethodConnect,
		URL:    &url.URL{Opaque: targetAddr},
		Host:   targetAddr,
		Header: make(http.Header),
	}
	req.Header.Set("Proxy-Connection", "Keep-Alive")
	if proxyURL.User != nil {
		user := proxyURL.User.Username()
		pass, _ := proxyURL.User.Password()
		rawAuth := []byte(user + ":" + pass)
		req.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString(rawAuth))
		clear(rawAuth)
	}
	if err := req.Write(conn); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "向代理服务器发送 CONNECT 请求失败")
	}
	br := bufio.NewReader(conn)
	resp, err := http.ReadResponse(br, req)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "读取代理服务器响应失败")
	}
	_ = resp.Body.Close()
	if resp.StatusCode == http.StatusProxyAuthRequired {
		return nil, rpc.Error("PROXY_AUTH_FAILED", "代理服务器认证失败，请检查系统设置中的代理用户名和密码")
	}
	if resp.StatusCode != http.StatusOK {
		return nil, rpc.Retry("PROXY_CONNECTION", fmt.Sprintf("代理服务器拒绝建立隧道（HTTP %d）", resp.StatusCode))
	}
	if !stop() || ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return nil, rpc.Retry("PROXY_CONNECTION", "重置代理连接超时失败")
	}
	keep = true
	if br.Buffered() > 0 {
		return &bufferedConn{Conn: conn, r: br}, nil
	}
	return conn, nil
}

func dialSOCKS5Proxy(ctx context.Context, proxyURL *url.URL, targetAddr string) (net.Conn, error) {
	host, portStr, err := net.SplitHostPort(targetAddr)
	if err != nil {
		return nil, rpc.Error("BAD_PARAMS", "目标地址格式无效")
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil || portNum < 1 || portNum > 65535 {
		return nil, rpc.Error("BAD_PARAMS", "目标端口无效")
	}

	var dialer net.Dialer
	conn, err := dialer.DialContext(ctx, "tcp", proxyEndpoint(proxyURL))
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "无法连接到 SOCKS5 代理服务器")
	}
	keep := false
	defer func() {
		if !keep {
			_ = conn.Close()
		}
	}()

	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return nil, rpc.Retry("PROXY_CONNECTION", "设置 SOCKS5 代理超时失败")
		}
	}
	stop := context.AfterFunc(ctx, closeTransport(conn))
	defer stop()

	// 1. Greeting & method negotiation (RFC 1928)
	var greeting []byte
	if proxyURL.User != nil {
		greeting = []byte{0x05, 0x02, 0x00, 0x02}
	} else {
		greeting = []byte{0x05, 0x01, 0x00}
	}
	if _, err := conn.Write(greeting); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "SOCKS5 代理握手发送失败")
	}
	var methodReply [2]byte
	if _, err := io.ReadFull(conn, methodReply[:]); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "SOCKS5 代理握手响应读取失败")
	}
	if methodReply[0] != 0x05 {
		return nil, rpc.Retry("PROXY_CONNECTION", "代理服务器返回了非 SOCKS5 协议响应")
	}

	// 2. Optional RFC 1929 username/password subnegotiation
	switch methodReply[1] {
	case 0x00:
		// No authentication required.
	case 0x02:
		if proxyURL.User == nil {
			return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理要求认证，请配置代理用户名和密码")
		}
		user := proxyURL.User.Username()
		pass, _ := proxyURL.User.Password()
		if len(user) > 255 || len(pass) > 255 {
			return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理用户名或密码超出长度限制")
		}
		authBuf := make([]byte, 0, 3+len(user)+len(pass))
		authBuf = append(authBuf, 0x01, byte(len(user)))
		authBuf = append(authBuf, user...)
		authBuf = append(authBuf, byte(len(pass)))
		authBuf = append(authBuf, pass...)
		_, writeErr := conn.Write(authBuf)
		clear(authBuf)
		if writeErr != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, rpc.Retry("PROXY_CONNECTION", "发送 SOCKS5 认证信息失败")
		}
		var authReply [2]byte
		if _, err := io.ReadFull(conn, authReply[:]); err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, rpc.Retry("PROXY_CONNECTION", "读取 SOCKS5 认证结果失败")
		}
		if authReply[0] != 0x01 || authReply[1] != 0x00 {
			return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理认证失败，请检查用户名和密码")
		}
	default:
		return nil, rpc.Error("PROXY_AUTH_FAILED", "SOCKS5 代理拒绝了客户端支持的认证方式")
	}

	// 3. CONNECT request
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
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			return nil, rpc.Retry("PROXY_CONNECTION", "本地解析目标主机地址失败")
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
		// socks5h: delegate hostname resolution to the proxy server.
		if len(host) > 255 {
			return nil, rpc.Error("BAD_PARAMS", "目标域名长度超过 SOCKS5 限制")
		}
		req = append(req, 0x03, byte(len(host)))
		req = append(req, host...)
	}
	var portBytes [2]byte
	binary.BigEndian.PutUint16(portBytes[:], uint16(portNum))
	req = append(req, portBytes[:]...)

	if _, err := conn.Write(req); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "发送 SOCKS5 连接请求失败")
	}

	// 4. CONNECT reply
	var hdr [4]byte
	if _, err := io.ReadFull(conn, hdr[:]); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "读取 SOCKS5 连接响应失败")
	}
	if hdr[0] != 0x05 || hdr[1] != 0x00 {
		return nil, rpc.Retry("PROXY_CONNECTION", fmt.Sprintf("SOCKS5 代理连接目标失败（状态码 %d）", hdr[1]))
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
			return nil, rpc.Retry("PROXY_CONNECTION", "读取 SOCKS5 绑定地址失败")
		}
		addrLen = int(ln[0])
	default:
		return nil, rpc.Retry("PROXY_CONNECTION", "SOCKS5 代理返回了无效的地址类型")
	}
	discard := make([]byte, addrLen+2)
	if _, err := io.ReadFull(conn, discard); err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("PROXY_CONNECTION", "读取 SOCKS5 绑定端口失败")
	}
	if !stop() || ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err := conn.SetDeadline(time.Time{}); err != nil {
		return nil, rpc.Retry("PROXY_CONNECTION", "重置 SOCKS5 代理超时失败")
	}
	keep = true
	return conn, nil
}
