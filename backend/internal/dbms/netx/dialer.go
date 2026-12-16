package netx

import (
	"context"
	"crypto/tls"
	"net"
	"net/url"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// TransportConfig captures all network parameters needed to dial a database endpoint.
type TransportConfig struct {
	Mode              string // direct | relaydock_host | standalone_ssh | http_tunnel
	TargetHost        string
	TargetPort        int
	Timeout           time.Duration
	KeepAlive         time.Duration
	UseGlobalProxy    bool
	Proxy             *ProxyConfig
	RelayHost         *state.Host
	StandaloneSSH     *remote.StandaloneSSHConfig
	TLS               TLSOptions
	HTTPTunnelURL     string
	AllowInsecureHTTP bool
	HTTPTunnel        HTTPTunnelConfig
}

// DialerHandle holds the resolved dial function, optional TLS config, optional HTTP tunnel client,
// and tunnel release callback.
type DialerHandle struct {
	DialContext func(ctx context.Context, network, addr string) (net.Conn, error)
	TLSConfig   *tls.Config
	HTTPTunnel  *HTTPTunnelClient
	Close       func()
}

// DialerFactory unites direct, per-connection/global proxy, RelayDock host SSH tunnel,
// standalone SSH tunnel, Navicat-compatible HTTP tunnel, and TLS/mTLS configuration.
type DialerFactory struct {
	proxy   ProxyResolver
	tunnels *TunnelManager
}

// NewDialerFactory constructs a DialerFactory.
func NewDialerFactory(proxy ProxyResolver, tunnels *TunnelManager) *DialerFactory {
	return &DialerFactory{
		proxy:   proxy,
		tunnels: tunnels,
	}
}

// Tunnels exposes the underlying TunnelManager for discovery/diagnostics.
func (f *DialerFactory) Tunnels() *TunnelManager { return f.tunnels }

// ValidateHTTPTunnel enforces https:// by default and forbids embedded URL passwords/userinfo.
func ValidateHTTPTunnel(rawURL string, allowInsecureHTTP bool) (*url.URL, error) {
	rawURL = strings.TrimSpace(rawURL)
	if rawURL == "" {
		return nil, rpc.Error("BAD_PARAMS", "HTTP 隧道地址不能为空")
	}
	if len(rawURL) > 2048 || strings.ContainsAny(rawURL, "\r\n\t\\") {
		return nil, rpc.Error("BAD_PARAMS", "HTTP 隧道地址格式无效")
	}
	u, err := url.Parse(rawURL)
	if err != nil || u == nil || u.Hostname() == "" || u.Opaque != "" {
		return nil, rpc.Error("BAD_PARAMS", "HTTP 隧道地址格式无效")
	}
	if u.User != nil {
		return nil, rpc.Error("BAD_PARAMS", "禁止在 HTTP 隧道 URL 中嵌入用户名或密码，请使用独立认证字段")
	}
	if u.RawQuery != "" || u.ForceQuery || strings.Contains(rawURL, "#") {
		return nil, rpc.Error("BAD_PARAMS", "HTTP 隧道地址不允许携带查询参数或片段")
	}
	if p := u.Port(); p != "" {
		n, err := strconv.Atoi(p)
		if err != nil || n < 1 || n > 65535 {
			return nil, rpc.Error("BAD_PARAMS", "HTTP 隧道端口无效")
		}
	}
	scheme := strings.ToLower(u.Scheme)
	switch scheme {
	case "https":
		return u, nil
	case "http":
		if !allowInsecureHTTP {
			return nil, rpc.Error("BAD_PARAMS", "HTTP 隧道默认要求 https://；如确需明文 http:// 请显式勾选允许不安全 HTTP")
		}
		return u, nil
	default:
		return nil, rpc.Error("BAD_PARAMS", "HTTP 隧道地址必须使用 https://（或显式确认的 http://）")
	}
}

// Build prepares a DialerHandle for the given TransportConfig.
// Callers must invoke handle.Close() when the database pool or pinned session closes.
func (f *DialerFactory) Build(ctx context.Context, cfg TransportConfig) (*DialerHandle, error) {
	mode := strings.TrimSpace(cfg.Mode)
	if mode == "" {
		mode = "direct"
	}

	if cfg.Proxy != nil && cfg.Proxy.Enabled {
		if _, err := ValidateProxyConfig(cfg.Proxy); err != nil {
			return nil, err
		}
	}

	tlsCfg, err := BuildTLSConfig(cfg.TLS, cfg.TargetHost)
	if err != nil {
		return nil, err
	}

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	keepAlive := cfg.KeepAlive
	if keepAlive <= 0 {
		keepAlive = 30 * time.Second
	}

	var connProxyCopy *ProxyConfig
	if cfg.Proxy != nil && cfg.Proxy.Enabled {
		cp := *cfg.Proxy
		connProxyCopy = &cp
	}

	switch mode {
	case "direct":
		return &DialerHandle{
			DialContext: func(dialCtx context.Context, network, addr string) (net.Conn, error) {
				return DialWithProxy(dialCtx, timeout, keepAlive, connProxyCopy, cfg.UseGlobalProxy, f.proxy, network, addr)
			},
			TLSConfig: tlsCfg,
			Close:     func() {},
		}, nil

	case "relaydock_host":
		if cfg.RelayHost == nil {
			return nil, rpc.Error("BAD_PARAMS", "复用主机 SSH 隧道模式缺少关联主机信息")
		}
		lease, err := f.tunnels.AcquireHostTunnel(ctx, *cfg.RelayHost)
		if err != nil {
			return nil, err
		}
		return &DialerHandle{
			DialContext: lease.DialContext,
			TLSConfig:   tlsCfg,
			Close:       lease.Release,
		}, nil

	case "standalone_ssh":
		if cfg.StandaloneSSH == nil {
			return nil, rpc.Error("BAD_PARAMS", "独立 SSH 隧道模式缺少跳板机配置")
		}
		sshCfg := *cfg.StandaloneSSH
		if cfg.UseGlobalProxy {
			sshCfg.UseProxy = true
		}
		if sshCfg.Timeout <= 0 {
			sshCfg.Timeout = timeout
		}
		lease, err := f.tunnels.AcquireStandaloneTunnel(ctx, sshCfg)
		if err != nil {
			return nil, err
		}
		return &DialerHandle{
			DialContext: lease.DialContext,
			TLSConfig:   tlsCfg,
			Close:       lease.Release,
		}, nil

	case "http_tunnel":
		hcfg := cfg.HTTPTunnel
		if strings.TrimSpace(hcfg.URL) == "" {
			hcfg.URL = cfg.HTTPTunnelURL
		}
		if !hcfg.AllowInsecureHTTP && cfg.AllowInsecureHTTP {
			hcfg.AllowInsecureHTTP = true
		}
		dialViaSelectedProxy := func(dialCtx context.Context, network, addr string) (net.Conn, error) {
			return DialWithProxy(dialCtx, timeout, keepAlive, connProxyCopy, cfg.UseGlobalProxy, f.proxy, network, addr)
		}
		client, err := NewHTTPTunnelClient(hcfg, dialViaSelectedProxy, tlsCfg, timeout)
		if err != nil {
			return nil, err
		}
		return &DialerHandle{
			DialContext: client.DialContext,
			TLSConfig:   tlsCfg,
			HTTPTunnel:  client,
			Close:       client.Close,
		}, nil

	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的网络传输模式")
	}
}
