package netx

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/remote"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func TestValidateHTTPTunnel(t *testing.T) {
	if _, err := ValidateHTTPTunnel("https://db-gw.example.com/tunnel", false); err != nil {
		t.Fatalf("expected valid https tunnel, got %v", err)
	}
	if _, err := ValidateHTTPTunnel("http://db-gw.example.com/tunnel", false); err == nil {
		t.Fatal("expected plain http to be rejected without allowInsecureHTTP")
	}
	if _, err := ValidateHTTPTunnel("http://db-gw.example.com/tunnel", true); err != nil {
		t.Fatalf("expected plain http to pass when allowInsecureHTTP=true, got %v", err)
	}
	if _, err := ValidateHTTPTunnel("https://user:secret@db-gw.example.com/tunnel", false); err == nil {
		t.Fatal("expected embedded password URL to be rejected")
	}
	if _, err := ValidateHTTPTunnel("https://db-gw.example.com/tunnel?token=abc", false); err == nil {
		t.Fatal("expected query string token URL to be rejected")
	}
}

func TestBuildTLSConfig(t *testing.T) {
	if cfg, err := BuildTLSConfig(TLSOptions{Mode: "disabled"}, "localhost"); err != nil || cfg != nil {
		t.Fatalf("disabled TLS should return nil, nil; got %v, %v", cfg, err)
	}

	// Reject legacy TLS unless explicitly allowed
	if _, err := BuildTLSConfig(TLSOptions{Mode: "required", MinVersion: "1.1"}, "localhost"); err == nil {
		t.Fatal("expected TLS 1.1 without allowLegacyTls to fail")
	}
	cfg, err := BuildTLSConfig(TLSOptions{Mode: "required", MinVersion: "1.1", AllowLegacyTLS: true}, "localhost")
	if err != nil || cfg.MinVersion != tls.VersionTLS11 {
		t.Fatalf("expected TLS 1.1 when allowed, got %v, %v", cfg, err)
	}

	// Default enforces >= TLS 1.2
	cfg, err = BuildTLSConfig(TLSOptions{Mode: "verify-full"}, "db.internal")
	if err != nil || cfg.MinVersion != tls.VersionTLS12 || cfg.InsecureSkipVerify || cfg.ServerName != "db.internal" {
		t.Fatalf("unexpected verify-full config: %+v, err=%v", cfg, err)
	}

	// Load real self-signed CA + client keypair
	tmp := t.TempDir()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "test-ca"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certPath := filepath.Join(tmp, "cert.pem")
	keyPath := filepath.Join(tmp, "key.pem")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0600); err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyPath, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0600); err != nil {
		t.Fatal(err)
	}

	cfg, err = BuildTLSConfig(TLSOptions{
		Mode:     "verify-ca",
		CAPath:   certPath,
		CertPath: certPath,
		KeyPath:  keyPath,
	}, "db.internal")
	if err != nil {
		t.Fatalf("mTLS config failed: %v", err)
	}
	if len(cfg.Certificates) != 1 || cfg.RootCAs == nil || cfg.VerifyPeerCertificate == nil {
		t.Fatalf("expected CA + client cert + VerifyPeerCertificate configured")
	}
}

type mockSSHDialer struct {
	dialCalls int
	err       error
}

func (m *mockSSHDialer) DialSSHClient(ctx context.Context, host state.Host) (*ssh.Client, func(), error) {
	m.dialCalls++
	if m.err != nil {
		return nil, nil, m.err
	}
	c, s := net.Pipe()
	// Create minimal dummy ssh.Client? Better: spin a real loopback ssh server below!
	_ = c.Close()
	_ = s.Close()
	return nil, nil, errors.New("not used")
}

func (m *mockSSHDialer) DiscoverStandaloneFingerprintWithProxy(ctx context.Context, addr string, port int, useProxy bool) (string, error) {
	return "SHA256:test", nil
}

func (m *mockSSHDialer) DialStandaloneSSH(ctx context.Context, cfg remote.StandaloneSSHConfig) (*ssh.Client, func(), error) {
	return m.DialSSHClient(ctx, state.Host{})
}

func TestTunnelManagerRefCountingAndForwarding(t *testing.T) {
	// Start a loopback TCP echo server representing a private DB behind SSH.
	echoLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echoLn.Close()
	go func() {
		for {
			c, err := echoLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				_, _ = io.Copy(conn, conn)
			}(c)
		}
	}()

	// Start a real loopback SSH server supporting direct-tcpip forwarding.
	hostKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	hostSigner, err := ssh.NewSignerFromKey(hostKey)
	if err != nil {
		t.Fatal(err)
	}
	fp := ssh.FingerprintSHA256(hostSigner.PublicKey())

	sshCfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			if c.User() == "ops" && string(pass) == "pass123" {
				return &ssh.Permissions{}, nil
			}
			return nil, errors.New("bad auth")
		},
	}
	sshCfg.AddHostKey(hostSigner)

	sshLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer sshLn.Close()

	go func() {
		for {
			raw, err := sshLn.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				sconn, chans, reqs, err := ssh.NewServerConn(conn, sshCfg)
				if err != nil {
					return
				}
				defer sconn.Close()
				go ssh.DiscardRequests(reqs)
				for ch := range chans {
					if ch.ChannelType() != "direct-tcpip" {
						_ = ch.Reject(ssh.UnknownChannelType, "unsupported")
						continue
					}
					var payload struct {
						DestAddr string
						DestPort uint32
						OrigAddr string
						OrigPort uint32
					}
					if err := ssh.Unmarshal(ch.ExtraData(), &payload); err != nil {
						_ = ch.Reject(ssh.ConnectionFailed, "bad payload")
						continue
					}
					upstream, err := net.Dial("tcp", echoLn.Addr().String())
					if err != nil {
						_ = ch.Reject(ssh.ConnectionFailed, err.Error())
						continue
					}
					stream, chReqs, err := ch.Accept()
					if err != nil {
						_ = upstream.Close()
						continue
					}
					go ssh.DiscardRequests(chReqs)
					go func() {
						defer stream.Close()
						defer upstream.Close()
						go io.Copy(upstream, stream)
						_, _ = io.Copy(stream, upstream)
					}()
				}
			}(raw)
		}
	}()

	st, err := state.Open(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	rem := remote.New(st, nil)
	defer rem.Close()

	mgr := NewTunnelManager(rem)
	defer mgr.Close()

	sshAddr := sshLn.Addr().(*net.TCPAddr)
	observed, err := mgr.DiscoverStandaloneFingerprint(context.Background(), "127.0.0.1", sshAddr.Port, false)
	if err != nil || observed != fp {
		t.Fatalf("fingerprint discovery failed: got %q, want %q, err=%v", observed, fp, err)
	}

	// Wrong fingerprint must block with HOST_KEY_CHANGED
	_, err = mgr.AcquireStandaloneTunnel(context.Background(), remote.StandaloneSSHConfig{
		Address: "127.0.0.1", Port: sshAddr.Port, Username: "ops", Auth: "password", Secret: "pass123",
		Fingerprint: "SHA256:wrong-fingerprint",
	})
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "HOST_KEY_CHANGED" {
		t.Fatalf("expected HOST_KEY_CHANGED, got %v", err)
	}

	// Acquire two leases to the same standalone SSH endpoint -> must share 1 underlying tunnel
	cfg := remote.StandaloneSSHConfig{
		Address: "127.0.0.1", Port: sshAddr.Port, Username: "ops", Auth: "password", Secret: "pass123",
		Fingerprint: fp,
	}
	lease1, err := mgr.AcquireStandaloneTunnel(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	lease2, err := mgr.AcquireStandaloneTunnel(context.Background(), cfg)
	if err != nil {
		t.Fatal(err)
	}
	if mgr.ActiveCount() != 1 {
		t.Fatalf("expected 1 shared tunnel, got %d", mgr.ActiveCount())
	}

	// Forward traffic directly via sshClient.DialContext (zero local listening port)
	conn, err := lease1.DialContext(context.Background(), "tcp", echoLn.Addr().String())
	if err != nil {
		t.Fatalf("tunnel dial failed: %v", err)
	}
	if _, err := conn.Write([]byte("ping-db")); err != nil {
		t.Fatal(err)
	}
	buf := make([]byte, 7)
	if _, err := io.ReadFull(conn, buf); err != nil || string(buf) != "ping-db" {
		t.Fatalf("unexpected tunnel echo: %q, err=%v", string(buf), err)
	}
	_ = conn.Close()

	// Release first lease -> tunnel still active for lease2
	lease1.Release()
	if mgr.ActiveCount() != 1 {
		t.Fatalf("expected tunnel still active after 1st release, got %d", mgr.ActiveCount())
	}
	// Release second lease -> tunnel closes
	lease2.Release()
	if mgr.ActiveCount() != 0 {
		t.Fatalf("expected 0 active tunnels after all leases released, got %d", mgr.ActiveCount())
	}
}
