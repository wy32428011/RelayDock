package remote

import (
	"bufio"
	"context"
	"encoding/base64"
	"encoding/binary"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type proxyTestStore struct {
	*testStore
	proxyURL   *url.URL
	configured bool
	proxyErr   error
}

func (p *proxyTestStore) ResolveProxy(context.Context) (*url.URL, bool, error) {
	return p.proxyURL, p.configured, p.proxyErr
}

func assertRemoteFault(t *testing.T, err error, code string) {
	t.Helper()
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != code {
		t.Fatalf("expected fault %s, got %v", code, err)
	}
}

func hostPortOf(t *testing.T, addr net.Addr) (string, int) {
	t.Helper()
	h, pStr, err := net.SplitHostPort(addr.String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(pStr)
	if err != nil {
		t.Fatal(err)
	}
	return h, port
}

func TestDialSSHClientPinnedAndKeyChangeBlocked(t *testing.T) {
	f := startSSH(t, false, false, nil)
	addr, port := hostPortOf(t, f.listener.Addr())
	h := state.Host{
		ID:          "host-tunnel",
		Name:        "测试主机",
		Address:     addr,
		Port:        port,
		Username:    "operator",
		Auth:        "password",
		Fingerprint: f.fingerprint(),
	}
	st := &testStore{h: h, creds: state.Credential{Secret: syntheticSecret}}
	svc := newService(st, nil)
	defer svc.Close()

	ctx := t.Context()
	client, cleanup, err := svc.DialSSHClient(ctx, h)
	if err != nil {
		t.Fatalf("DialSSHClient failed: %v", err)
	}
	if client == nil || cleanup == nil {
		t.Fatal("expected non-nil client and cleanup callback")
	}
	// Verify client is operational and cleanup is idempotent.
	if _, _, err := client.SendRequest("keepalive@openssh.com", true, nil); err != nil {
		t.Fatalf("keepalive over DialSSHClient failed: %v", err)
	}
	cleanup()
	cleanup() // Idempotent second close must not panic.

	// Rotate server host key -> must fail with HOST_KEY_CHANGED before sending credentials.
	loginsBefore := f.logins.Load()
	_ = f.rotate(t)
	_, _, err = svc.DialSSHClient(ctx, h)
	assertRemoteFault(t, err, "HOST_KEY_CHANGED")
	if f.logins.Load() != loginsBefore {
		t.Fatalf("credentials were sent despite host key change (logins %d -> %d)", loginsBefore, f.logins.Load())
	}
}

func TestDiscoverAndDialStandaloneSSHPasswordAndEncryptedKey(t *testing.T) {
	priv, signer := newSigner(t)
	f := startSSH(t, false, false, signer.PublicKey())
	addr, port := hostPortOf(t, f.listener.Addr())

	svc := newService(&testStore{}, nil)
	defer svc.Close()
	ctx := t.Context()

	// 1. DiscoverStandaloneFingerprint gets exact fingerprint with ZERO authentication attempts.
	fp, err := svc.DiscoverStandaloneFingerprint(ctx, addr, port)
	if err != nil {
		t.Fatalf("DiscoverStandaloneFingerprint failed: %v", err)
	}
	if fp != f.fingerprint() {
		t.Fatalf("fingerprint mismatch: got %q want %q", fp, f.fingerprint())
	}
	if f.logins.Load() != 0 {
		t.Fatalf("expected 0 login attempts during fingerprint discovery, got %d", f.logins.Load())
	}

	// 2. DialStandaloneSSH refuses empty fingerprint.
	_, _, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address:  addr,
		Port:     port,
		Username: "operator",
		Auth:     "password",
		Secret:   syntheticSecret,
	})
	assertRemoteFault(t, err, "TRUST_REQUIRED")

	// 3. DialStandaloneSSH succeeds with password + pinned fingerprint.
	client, cleanup, err := svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address:     addr,
		Port:        port,
		Username:    "operator",
		Auth:        "password",
		Secret:      syntheticSecret,
		Fingerprint: fp,
	})
	if err != nil {
		t.Fatalf("DialStandaloneSSH (password) failed: %v", err)
	}
	cleanup()
	_ = client

	// 4. Encrypted private key loaded via os.OpenRoot.
	const passphrase = "synthetic-key-passphrase-77"
	block, err := ssh.MarshalPrivateKeyWithPassphrase(priv, "test-key", []byte(passphrase))
	if err != nil {
		t.Fatal(err)
	}
	keyDir := t.TempDir()
	keyPath := filepath.Join(keyDir, "id_ed25519")
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(block), 0600); err != nil {
		t.Fatal(err)
	}
	symlinkPath := filepath.Join(keyDir, "link_key")
	if err := os.Symlink(keyPath, symlinkPath); err != nil {
		t.Fatal(err)
	}

	// Missing passphrase -> KEY_PASSPHRASE_REQUIRED
	_, _, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "key", KeyPath: keyPath, Fingerprint: fp,
	})
	assertRemoteFault(t, err, "KEY_PASSPHRASE_REQUIRED")

	// Wrong passphrase -> KEY_PASSPHRASE_INVALID
	_, _, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "key", KeyPath: keyPath, Secret: "wrong", Fingerprint: fp,
	})
	assertRemoteFault(t, err, "KEY_PASSPHRASE_INVALID")

	// Symlink private key rejected by os.OpenRoot + Lstat regular check -> KEY_UNAVAILABLE
	_, _, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "key", KeyPath: symlinkPath, Secret: passphrase, Fingerprint: fp,
	})
	assertRemoteFault(t, err, "KEY_UNAVAILABLE")

	// Valid encrypted private key succeeds.
	client, cleanup, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "key", KeyPath: keyPath, Secret: passphrase, Fingerprint: fp,
	})
	if err != nil {
		t.Fatalf("DialStandaloneSSH (encrypted key) failed: %v", err)
	}
	cleanup()
	_ = client

	// 5. Rotated server key blocks standalone SSH before sending credentials.
	loginsBefore := f.logins.Load()
	_ = f.rotate(t)
	_, _, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "password", Secret: syntheticSecret, Fingerprint: fp,
	})
	assertRemoteFault(t, err, "HOST_KEY_CHANGED")
	if f.logins.Load() != loginsBefore {
		t.Fatalf("credentials sent on rotated standalone key (logins %d -> %d)", loginsBefore, f.logins.Load())
	}
}

// --- Loopback HTTP CONNECT & SOCKS5 Test Proxies ---

type fakeHTTPConnectProxy struct {
	ln           net.Listener
	expectedAuth string
	hits         atomic.Int64
	wg           sync.WaitGroup
}

func startFakeHTTPConnectProxy(t *testing.T, user, pass string) *fakeHTTPConnectProxy {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &fakeHTTPConnectProxy{ln: ln}
	if user != "" {
		p.expectedAuth = "Basic " + base64.StdEncoding.EncodeToString([]byte(user+":"+pass))
	}
	p.wg.Go(func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			p.wg.Go(func() { p.handle(c) })
		}
	})
	t.Cleanup(func() {
		_ = ln.Close()
		p.wg.Wait()
	})
	return p
}

func (p *fakeHTTPConnectProxy) handle(client net.Conn) {
	defer client.Close()
	br := bufio.NewReader(client)
	req, err := http.ReadRequest(br)
	if err != nil {
		return
	}
	if req.Method != http.MethodConnect {
		_, _ = io.WriteString(client, "HTTP/1.1 405 Method Not Allowed\r\n\r\n")
		return
	}
	if p.expectedAuth != "" && req.Header.Get("Proxy-Authorization") != p.expectedAuth {
		_, _ = io.WriteString(client, "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
		return
	}
	upstream, err := net.DialTimeout("tcp", req.Host, 3*time.Second)
	if err != nil {
		_, _ = io.WriteString(client, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
		return
	}
	defer upstream.Close()
	p.hits.Add(1)
	if _, err := io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n"); err != nil {
		return
	}
	var relay sync.WaitGroup
	relay.Go(func() {
		_, _ = io.Copy(upstream, br)
		if tc, ok := upstream.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	})
	_, _ = io.Copy(client, upstream)
	relay.Wait()
}

type fakeSOCKS5Proxy struct {
	ln           net.Listener
	user, pass   string
	hits         atomic.Int64
	lastAddrType atomic.Int32
	wg           sync.WaitGroup
}

func startFakeSOCKS5Proxy(t *testing.T, user, pass string) *fakeSOCKS5Proxy {
	t.Helper()
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	p := &fakeSOCKS5Proxy{ln: ln, user: user, pass: pass}
	p.wg.Go(func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			p.wg.Go(func() { p.handle(c) })
		}
	})
	t.Cleanup(func() {
		_ = ln.Close()
		p.wg.Wait()
	})
	return p
}

func (p *fakeSOCKS5Proxy) handle(client net.Conn) {
	defer client.Close()
	var hdr [2]byte
	if _, err := io.ReadFull(client, hdr[:]); err != nil || hdr[0] != 0x05 {
		return
	}
	methods := make([]byte, hdr[1])
	if _, err := io.ReadFull(client, methods); err != nil {
		return
	}
	if p.user != "" {
		hasUserPass := false
		for _, m := range methods {
			if m == 0x02 {
				hasUserPass = true
			}
		}
		if !hasUserPass {
			_, _ = client.Write([]byte{0x05, 0xFF})
			return
		}
		_, _ = client.Write([]byte{0x05, 0x02})
		var authHdr [2]byte
		if _, err := io.ReadFull(client, authHdr[:]); err != nil || authHdr[0] != 0x01 {
			return
		}
		uBuf := make([]byte, authHdr[1])
		if _, err := io.ReadFull(client, uBuf); err != nil {
			return
		}
		var pLen [1]byte
		if _, err := io.ReadFull(client, pLen[:]); err != nil {
			return
		}
		pBuf := make([]byte, pLen[0])
		if _, err := io.ReadFull(client, pBuf); err != nil {
			return
		}
		if string(uBuf) != p.user || string(pBuf) != p.pass {
			_, _ = client.Write([]byte{0x01, 0x01})
			return
		}
		_, _ = client.Write([]byte{0x01, 0x00})
	} else {
		_, _ = client.Write([]byte{0x05, 0x00})
	}

	var reqHdr [4]byte
	if _, err := io.ReadFull(client, reqHdr[:]); err != nil || reqHdr[0] != 0x05 || reqHdr[1] != 0x01 {
		return
	}
	p.lastAddrType.Store(int32(reqHdr[3]))
	var targetHost string
	switch reqHdr[3] {
	case 0x01:
		var ip [4]byte
		if _, err := io.ReadFull(client, ip[:]); err != nil {
			return
		}
		targetHost = net.IP(ip[:]).String()
	case 0x03:
		var ln [1]byte
		if _, err := io.ReadFull(client, ln[:]); err != nil {
			return
		}
		dom := make([]byte, ln[0])
		if _, err := io.ReadFull(client, dom); err != nil {
			return
		}
		targetHost = string(dom)
	case 0x04:
		var ip [16]byte
		if _, err := io.ReadFull(client, ip[:]); err != nil {
			return
		}
		targetHost = net.IP(ip[:]).String()
	default:
		_, _ = client.Write([]byte{0x05, 0x08, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}
	var portBuf [2]byte
	if _, err := io.ReadFull(client, portBuf[:]); err != nil {
		return
	}
	targetPort := int(binary.BigEndian.Uint16(portBuf[:]))
	upstream, err := net.DialTimeout("tcp", net.JoinHostPort(targetHost, strconv.Itoa(targetPort)), 3*time.Second)
	if err != nil {
		_, _ = client.Write([]byte{0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0})
		return
	}
	defer upstream.Close()
	p.hits.Add(1)
	if _, err := client.Write([]byte{0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0}); err != nil {
		return
	}
	var relay sync.WaitGroup
	relay.Go(func() {
		_, _ = io.Copy(upstream, client)
		if tc, ok := upstream.(*net.TCPConn); ok {
			_ = tc.CloseWrite()
		}
	})
	_, _ = io.Copy(client, upstream)
	relay.Wait()
}

func TestDialStandaloneSSHViaResolveProxyHTTPAndSOCKS5(t *testing.T) {
	f := startSSH(t, false, false, nil)
	addr, port := hostPortOf(t, f.listener.Addr())
	fp := f.fingerprint()
	ctx := t.Context()

	// 1. Authenticated HTTP CONNECT proxy resolved from Store.ResolveProxy.
	httpProxy := startFakeHTTPConnectProxy(t, "proxyuser", "SYNTHETIC-PROXY-PASS-1")
	proxyURL, err := url.Parse(fmt.Sprintf("http://proxyuser:SYNTHETIC-PROXY-PASS-1@%s", httpProxy.ln.Addr().String()))
	if err != nil {
		t.Fatal(err)
	}
	store := &proxyTestStore{testStore: &testStore{}, proxyURL: proxyURL, configured: true}
	svc := newService(store, nil)
	defer svc.Close()

	// Discovery through global proxy works before auth.
	gotFP, err := svc.DiscoverStandaloneFingerprintWithProxy(ctx, addr, port, true)
	if err != nil || gotFP != fp || httpProxy.hits.Load() != 1 {
		t.Fatalf("proxy fingerprint discovery failed: fp=%q hits=%d err=%v", gotFP, httpProxy.hits.Load(), err)
	}
	// DialStandaloneSSH through global HTTP CONNECT proxy works.
	client, cleanup, err := svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "password", Secret: syntheticSecret, Fingerprint: fp, UseProxy: true,
	})
	if err != nil {
		t.Fatalf("DialStandaloneSSH via HTTP proxy failed: %v", err)
	}
	cleanup()
	_ = client
	if httpProxy.hits.Load() != 2 {
		t.Fatalf("expected 2 HTTP proxy hits, got %d", httpProxy.hits.Load())
	}

	// Wrong HTTP proxy password fails cleanly without leaking password.
	badHTTPURL, _ := url.Parse(fmt.Sprintf("http://proxyuser:WRONG-PASS@%s", httpProxy.ln.Addr().String()))
	store.proxyURL = badHTTPURL
	_, _, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "password", Secret: syntheticSecret, Fingerprint: fp, UseProxy: true,
	})
	assertRemoteFault(t, err, "PROXY_AUTH_FAILED")
	if strings.Contains(err.Error(), "WRONG-PASS") {
		t.Fatal("proxy password leaked in error message")
	}

	// 2. Authenticated SOCKS5H proxy resolved from Store.ResolveProxy.
	socksProxy := startFakeSOCKS5Proxy(t, "s5user", "SYNTHETIC-S5-PASS-2")
	socksURL, _ := url.Parse(fmt.Sprintf("socks5h://s5user:SYNTHETIC-S5-PASS-2@%s", socksProxy.ln.Addr().String()))
	store.proxyURL = socksURL

	client, cleanup, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "password", Secret: syntheticSecret, Fingerprint: fp, UseProxy: true,
	})
	if err != nil {
		t.Fatalf("DialStandaloneSSH via SOCKS5H proxy failed: %v", err)
	}
	cleanup()
	_ = client
	if socksProxy.hits.Load() != 1 {
		t.Fatalf("expected 1 SOCKS5 proxy hit, got %d", socksProxy.hits.Load())
	}

	// Wrong SOCKS5 password returns PROXY_AUTH_FAILED.
	badSocksURL, _ := url.Parse(fmt.Sprintf("socks5h://s5user:BAD-S5-PASS@%s", socksProxy.ln.Addr().String()))
	store.proxyURL = badSocksURL
	_, _, err = svc.DialStandaloneSSH(ctx, StandaloneSSHConfig{
		Address: addr, Port: port, Username: "operator", Auth: "password", Secret: syntheticSecret, Fingerprint: fp, UseProxy: true,
	})
	assertRemoteFault(t, err, "PROXY_AUTH_FAILED")
	if strings.Contains(err.Error(), "BAD-S5-PASS") {
		t.Fatal("socks5 password leaked in error message")
	}
}
