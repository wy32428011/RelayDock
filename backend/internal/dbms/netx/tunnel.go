package netx

import (
	"context"
	"errors"
	"fmt"
	"net"
	"sync"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// SSHDialer abstracts *remote.Service for production and isolated tests.
type SSHDialer interface {
	DialSSHClient(ctx context.Context, host state.Host) (*ssh.Client, func(), error)
	DiscoverStandaloneFingerprintWithProxy(ctx context.Context, addr string, port int, useProxy bool) (string, error)
	DialStandaloneSSH(ctx context.Context, cfg remote.StandaloneSSHConfig) (*ssh.Client, func(), error)
}

type sharedTunnel struct {
	key       string
	client    *ssh.Client
	closeFn   func()
	stopAlive context.CancelFunc
	refs      int
	dead      bool
}

// TunnelLease represents one reference-counted hold on a shared *ssh.Client.
// All forwarded DB sockets are opened via client.DialContext with zero local TCP ports exposed.
type TunnelLease struct {
	mgr   *TunnelManager
	entry *sharedTunnel
	once  sync.Once
}

// DialContext opens a direct TCP channel over the pinned SSH tunnel without binding any local port.
func (l *TunnelLease) DialContext(ctx context.Context, network, addr string) (net.Conn, error) {
	if l == nil || l.entry == nil || l.entry.client == nil {
		return nil, rpc.Error("DB_SSH_TUNNEL_FAILED", "SSH 隧道未就绪或已关闭")
	}
	if network == "" {
		network = "tcp"
	}
	conn, err := l.entry.client.DialContext(ctx, network, addr)
	if err != nil {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.Retry("DB_SSH_TUNNEL_FAILED", "通过 SSH 隧道连接数据库失败，请检查远端数据库监听地址与端口")
	}
	return conn, nil
}

// Client returns the underlying pinned *ssh.Client for read-only diagnostics.
func (l *TunnelLease) Client() *ssh.Client {
	if l == nil || l.entry == nil {
		return nil
	}
	return l.entry.client
}

// Release decrements the reference count and closes the SSH client when no consumers remain.
func (l *TunnelLease) Release() {
	if l == nil || l.mgr == nil || l.entry == nil {
		return
	}
	l.once.Do(func() {
		l.mgr.release(l.entry)
	})
}

// TunnelManager pools and reference-counts SSH tunnel connections across DB pools and sessions.
type TunnelManager struct {
	ssh               SSHDialer
	keepAliveInterval time.Duration

	mu      sync.Mutex
	closed  bool
	tunnels map[string]*sharedTunnel
	wg      sync.WaitGroup
}

// NewTunnelManager creates a reference-counted SSH TunnelManager backed by rem.
func NewTunnelManager(sshDialer SSHDialer) *TunnelManager {
	return &TunnelManager{
		ssh:               sshDialer,
		keepAliveInterval: 30 * time.Second,
		tunnels:           make(map[string]*sharedTunnel),
	}
}

// AcquireHostTunnel acquires or reuses a pinned SSH tunnel to an existing RelayDock host.
func (m *TunnelManager) AcquireHostTunnel(ctx context.Context, host state.Host) (*TunnelLease, error) {
	if m.ssh == nil {
		return nil, rpc.Error("DB_SSH_TUNNEL_FAILED", "SSH 隧道服务不可用")
	}
	key := fmt.Sprintf("host:%s:%s:%d:%s", host.ID, host.Address, host.Port, host.Fingerprint)
	return m.acquire(ctx, key, func(dialCtx context.Context) (*ssh.Client, func(), error) {
		return m.ssh.DialSSHClient(dialCtx, host)
	})
}

// AcquireStandaloneTunnel acquires or reuses a pinned standalone SSH tunnel.
func (m *TunnelManager) AcquireStandaloneTunnel(ctx context.Context, cfg remote.StandaloneSSHConfig) (*TunnelLease, error) {
	if m.ssh == nil {
		return nil, rpc.Error("DB_SSH_TUNNEL_FAILED", "SSH 隧道服务不可用")
	}
	key := fmt.Sprintf("standalone:%s:%d:%s:%s:%s", cfg.Address, cfg.Port, cfg.Username, cfg.Auth, cfg.Fingerprint)
	return m.acquire(ctx, key, func(dialCtx context.Context) (*ssh.Client, func(), error) {
		return m.ssh.DialStandaloneSSH(dialCtx, cfg)
	})
}

// DiscoverStandaloneFingerprint probes a standalone SSH endpoint before sending credentials.
func (m *TunnelManager) DiscoverStandaloneFingerprint(ctx context.Context, addr string, port int, useProxy bool) (string, error) {
	if m.ssh == nil {
		return "", rpc.Error("DB_SSH_TUNNEL_FAILED", "SSH 隧道服务不可用")
	}
	return m.ssh.DiscoverStandaloneFingerprintWithProxy(ctx, addr, port, useProxy)
}

func (m *TunnelManager) acquire(ctx context.Context, key string, dial func(context.Context) (*ssh.Client, func(), error)) (*TunnelLease, error) {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return nil, rpc.Error("DB_SSH_TUNNEL_FAILED", "SSH 隧道管理器已关闭")
	}
	if existing, ok := m.tunnels[key]; ok && !existing.dead {
		existing.refs++
		m.mu.Unlock()
		return &TunnelLease{mgr: m, entry: existing}, nil
	}
	m.mu.Unlock()

	client, closeFn, err := dial(ctx)
	if err != nil {
		return nil, classifySSHTunnelErr(err)
	}

	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		closeFn()
		return nil, rpc.Error("DB_SSH_TUNNEL_FAILED", "SSH 隧道管理器已关闭")
	}
	// If another caller established the same tunnel concurrently, reuse it and close our extra client.
	if existing, ok := m.tunnels[key]; ok && !existing.dead {
		existing.refs++
		m.mu.Unlock()
		closeFn()
		return &TunnelLease{mgr: m, entry: existing}, nil
	}

	aliveCtx, stopAlive := context.WithCancel(context.Background())
	entry := &sharedTunnel{
		key:       key,
		client:    client,
		closeFn:   closeFn,
		stopAlive: stopAlive,
		refs:      1,
	}
	m.tunnels[key] = entry
	m.wg.Add(1)
	go m.keepAliveLoop(aliveCtx, entry)
	m.mu.Unlock()

	return &TunnelLease{mgr: m, entry: entry}, nil
}

func (m *TunnelManager) keepAliveLoop(ctx context.Context, entry *sharedTunnel) {
	defer m.wg.Done()
	interval := m.keepAliveInterval
	if interval <= 0 {
		interval = 30 * time.Second
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			_, _, err := entry.client.SendRequest("keepalive@relaydock.local", true, nil)
			if err != nil {
				m.markDead(entry)
				return
			}
		}
	}
}

func (m *TunnelManager) markDead(entry *sharedTunnel) {
	m.mu.Lock()
	entry.dead = true
	if cur, ok := m.tunnels[entry.key]; ok && cur == entry {
		delete(m.tunnels, entry.key)
	}
	m.mu.Unlock()
}

func (m *TunnelManager) release(entry *sharedTunnel) {
	m.mu.Lock()
	entry.refs--
	shouldClose := entry.refs <= 0
	if shouldClose {
		entry.dead = true
		if cur, ok := m.tunnels[entry.key]; ok && cur == entry {
			delete(m.tunnels, entry.key)
		}
	}
	m.mu.Unlock()
	if shouldClose {
		if entry.stopAlive != nil {
			entry.stopAlive()
		}
		if entry.closeFn != nil {
			entry.closeFn()
		}
	}
}

// ActiveCount returns the number of live shared SSH tunnels (for diagnostics and testing).
func (m *TunnelManager) ActiveCount() int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return len(m.tunnels)
}

// Close terminates all active SSH tunnels and waits for keepalive goroutines to exit.
func (m *TunnelManager) Close() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	entries := make([]*sharedTunnel, 0, len(m.tunnels))
	for k, e := range m.tunnels {
		e.dead = true
		entries = append(entries, e)
		delete(m.tunnels, k)
	}
	m.mu.Unlock()

	for _, e := range entries {
		if e.stopAlive != nil {
			e.stopAlive()
		}
		if e.closeFn != nil {
			e.closeFn()
		}
	}
	m.wg.Wait()
}

func classifySSHTunnelErr(err error) error {
	if err == nil {
		return nil
	}
	var fault *rpc.Fault
	if errors.As(err, &fault) {
		switch fault.Code {
		case "HOST_KEY_CHANGED", "TRUST_REQUIRED", "AUTH_REQUIRED", "AUTH_FAILED",
			"KEY_PASSPHRASE_REQUIRED", "KEY_PASSPHRASE_INVALID", "KEY_UNAVAILABLE",
			"HOST_NOT_FOUND", "BAD_PARAMS", "PROXY_AUTH_FAILED", "PROXY_UNSUPPORTED":
			return err
		}
	}
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		return err
	}
	return rpc.Retry("DB_SSH_TUNNEL_FAILED", "建立数据库 SSH 隧道失败，请检查跳板机连通性、凭据与主机指纹")
}
