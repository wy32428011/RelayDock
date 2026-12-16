package netx

import (
	"bufio"
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

func encryptPKCS8PBES2ForTest(t *testing.T, plainDER []byte, passphrase string, cipherOID asn1.ObjectIdentifier, keyLen int, isGCM bool) []byte {
	t.Helper()
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		t.Fatal(err)
	}
	iter := 2048
	key, err := pbkdf2.Key(sha256.New, passphrase, salt, iter, keyLen)
	if err != nil {
		t.Fatal(err)
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		t.Fatal(err)
	}

	var encParamBytes []byte
	var ciphertext []byte
	if isGCM {
		nonce := make([]byte, 12)
		if _, err := rand.Read(nonce); err != nil {
			t.Fatal(err)
		}
		aead, err := cipher.NewGCM(block)
		if err != nil {
			t.Fatal(err)
		}
		ciphertext = aead.Seal(nil, nonce, plainDER, nil)
		encParamBytes, err = asn1.Marshal(aesGCMParams{Nonce: nonce, ICVLen: 12})
		if err != nil {
			t.Fatal(err)
		}
	} else {
		iv := make([]byte, aes.BlockSize)
		if _, err := rand.Read(iv); err != nil {
			t.Fatal(err)
		}
		padLen := aes.BlockSize - (len(plainDER) % aes.BlockSize)
		padded := append(append([]byte(nil), plainDER...), bytes.Repeat([]byte{byte(padLen)}, padLen)...)
		ciphertext = make([]byte, len(padded))
		cipher.NewCBCEncrypter(block, iv).CryptBlocks(ciphertext, padded)
		encParamBytes, err = asn1.Marshal(iv)
		if err != nil {
			t.Fatal(err)
		}
	}

	prfDER, err := asn1.Marshal(pkix.AlgorithmIdentifier{Algorithm: oidHMACSHA256, Parameters: asn1.NullRawValue})
	if err != nil {
		t.Fatal(err)
	}
	_ = prfDER
	kdfParamBytes, err := asn1.Marshal(pbkdf2Params{
		Salt:           asn1.RawValue{Class: asn1.ClassUniversal, Tag: asn1.TagOctetString, Bytes: salt},
		IterationCount: iter,
		KeyLength:      keyLen,
		PRF:            pkix.AlgorithmIdentifier{Algorithm: oidHMACSHA256, Parameters: asn1.NullRawValue},
	})
	if err != nil {
		t.Fatal(err)
	}
	pbes2ParamBytes, err := asn1.Marshal(pbes2Params{
		KeyDerivationFunc: pkix.AlgorithmIdentifier{Algorithm: oidPBKDF2, Parameters: asn1.RawValue{FullBytes: kdfParamBytes}},
		EncryptionScheme:  pkix.AlgorithmIdentifier{Algorithm: cipherOID, Parameters: asn1.RawValue{FullBytes: encParamBytes}},
	})
	if err != nil {
		t.Fatal(err)
	}
	epkiBytes, err := asn1.Marshal(pkcs8EncryptedPrivateKeyInfo{
		EncryptionAlgorithm: pkix.AlgorithmIdentifier{Algorithm: oidPBES2, Parameters: asn1.RawValue{FullBytes: pbes2ParamBytes}},
		EncryptedData:       ciphertext,
	})
	if err != nil {
		t.Fatal(err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "ENCRYPTED PRIVATE KEY", Bytes: epkiBytes})
}

func TestPKCS8EncryptedPrivateKeyDecryption(t *testing.T) {
	tmp := t.TempDir()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(42),
		Subject:               pkix.Name{CommonName: "pkcs8-client"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth},
		BasicConstraintsValid: true,
	}
	certDER, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certPath := filepath.Join(tmp, "client.pem")
	if err := os.WriteFile(certPath, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: certDER}), 0600); err != nil {
		t.Fatal(err)
	}
	pkcs8Plain, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}

	const pass = "Strong#PKCS8!Pass2026"
	cases := []struct {
		name   string
		oid    asn1.ObjectIdentifier
		keyLen int
		gcm    bool
	}{
		{"AES-256-CBC", oidAES256CBC, 32, false},
		{"AES-128-CBC", oidAES128CBC, 16, false},
		{"AES-256-GCM", oidAES256GCM, 32, true},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			encPEM := encryptPKCS8PBES2ForTest(t, pkcs8Plain, pass, tc.oid, tc.keyLen, tc.gcm)
			keyPath := filepath.Join(tmp, tc.name+".key")
			if err := os.WriteFile(keyPath, encPEM, 0600); err != nil {
				t.Fatal(err)
			}

			// 1. Missing passphrase -> KEY_PASSPHRASE_REQUIRED
			_, err := BuildTLSConfig(TLSOptions{Mode: "required", CertPath: certPath, KeyPath: keyPath}, "db.internal")
			var fault *rpc.Fault
			if !errors.As(err, &fault) || fault.Code != "KEY_PASSPHRASE_REQUIRED" {
				t.Fatalf("expected KEY_PASSPHRASE_REQUIRED, got %v", err)
			}

			// 2. Wrong passphrase -> KEY_PASSPHRASE_INVALID
			_, err = BuildTLSConfig(TLSOptions{Mode: "required", CertPath: certPath, KeyPath: keyPath, KeyPassphrase: "wrong-pass"}, "db.internal")
			if !errors.As(err, &fault) || fault.Code != "KEY_PASSPHRASE_INVALID" {
				t.Fatalf("expected KEY_PASSPHRASE_INVALID, got %v", err)
			}

			// 3. Correct passphrase -> loads valid client mTLS certificate
			tlsCfg, err := BuildTLSConfig(TLSOptions{Mode: "required", CertPath: certPath, KeyPath: keyPath, KeyPassphrase: pass}, "db.internal")
			if err != nil {
				t.Fatalf("expected PKCS#8 %s decrypt success, got %v", tc.name, err)
			}
			if len(tlsCfg.Certificates) != 1 {
				t.Fatalf("expected 1 client certificate loaded, got %d", len(tlsCfg.Certificates))
			}
		})
	}
}

type staticProxyResolver struct {
	proxyURL *url.URL
}

func (r staticProxyResolver) ResolveProxy(context.Context) (*url.URL, bool, error) {
	return r.proxyURL, r.proxyURL != nil, nil
}

func startLoopbackHTTPProxy(t *testing.T, wantUser, wantPass string) (string, int, *atomic.Int64) {
	t.Helper()
	var hits atomic.Int64
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	expectedAuth := ""
	if wantUser != "" || wantPass != "" {
		expectedAuth = "Basic " + base64.StdEncoding.EncodeToString([]byte(wantUser+":"+wantPass))
	}

	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func(conn net.Conn) {
				defer conn.Close()
				br := bufio.NewReader(conn)
				req, err := http.ReadRequest(br)
				if err != nil {
					return
				}
				if expectedAuth != "" && req.Header.Get("Proxy-Authorization") != expectedAuth {
					_, _ = io.WriteString(conn, "HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
					return
				}
				if req.Method != http.MethodConnect {
					_, _ = io.WriteString(conn, "HTTP/1.1 405 Method Not Allowed\r\n\r\n")
					return
				}
				hits.Add(1)
				up, err := net.DialTimeout("tcp", req.Host, 3*time.Second)
				if err != nil {
					_, _ = io.WriteString(conn, "HTTP/1.1 502 Bad Gateway\r\n\r\n")
					return
				}
				defer up.Close()
				_, _ = io.WriteString(conn, "HTTP/1.1 200 Connection Established\r\n\r\n")
				go io.Copy(up, br)
				_, _ = io.Copy(conn, up)
			}(c)
		}
	}()

	addr := ln.Addr().(*net.TCPAddr)
	return "127.0.0.1", addr.Port, &hits
}

func TestHTTPTunnelClientBinaryJSONBase64AndSingleConnProxy(t *testing.T) {
	largeVal := strings.Repeat("Z", 400) // > 254 bytes -> tests 0xFE 4-byte length block
	rawBin := []byte{0x89, 0x50, 0x4E, 0x47, 0x00, 0xFF}

	// 1. Navicat binary ntunnel server (expects Bearer token + encodeBase64=1)
	binSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer tunnel-secret-99" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		if err := r.ParseForm(); err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		dec := func(v string) string {
			if r.Form.Get("encodeBase64") == "1" {
				b, err := base64.StdEncoding.DecodeString(v)
				if err == nil {
					return string(b)
				}
			}
			return v
		}
		actn := r.Form.Get("actn")
		w.Header().Set("Content-Type", "application/octet-stream")
		switch actn {
		case "C", "P":
			if dec(r.Form.Get("login")) != "dbadmin" || dec(r.Form.Get("password")) != "dbpass" {
				_, _ = w.Write(EncodeNavicatBinaryConnInfo(1045, "", "", "", "Access denied"))
				return
			}
			_, _ = w.Write(EncodeNavicatBinaryConnInfo(0, "localhost via TCP/IP", "10", "8.0.36-ntunnel", ""))
		case "Q":
			q := dec(r.Form.Get("q[]"))
			if strings.Contains(q, "ERROR_TEST") {
				_, _ = w.Write(EncodeNavicatBinaryResultSet(1064, "syntax error", 0, 0, nil, nil))
				return
			}
			cols := []HTTPTunnelColumn{
				{Name: "id", Table: "docs"},
				{Name: "body", Table: "docs"},
				{Name: "raw", Table: "docs", Flag: 128}, // BINARY_FLAG
				{Name: "opt", Table: "docs"},
			}
			rows := [][]any{
				{"1", largeVal, rawBin, nil},
			}
			_, _ = w.Write(EncodeNavicatBinaryResultSet(0, "", 1, 7, cols, rows))
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer binSrv.Close()

	// Spin up two proxies: global proxy (should NOT be hit) and per-connection proxy (MUST be hit!)
	gHost, gPort, globalHits := startLoopbackHTTPProxy(t, "", "")
	cHost, cPort, connProxyHits := startLoopbackHTTPProxy(t, "pxuser", "pxpass")

	globalURL, _ := url.Parse("http://" + net.JoinHostPort(gHost, string(rune(0))))
	_ = globalURL
	gURL, _ := url.Parse("http://" + gHost + ":" + strings.TrimSpace(net.JoinHostPort("", "0")))
	_ = gURL
	globalProxyURL := &url.URL{Scheme: "http", Host: net.JoinHostPort(gHost, "0")}
	globalProxyURL.Host = net.JoinHostPort(gHost, big.NewInt(int64(gPort)).String())

	factory := NewDialerFactory(staticProxyResolver{proxyURL: globalProxyURL}, NewTunnelManager(nil))

	// Build DialerHandle with mode=http_tunnel + single-connection proxy + Bearer auth + Base64
	dh, err := factory.Build(context.Background(), TransportConfig{
		Mode:           "http_tunnel",
		TargetHost:     "127.0.0.1",
		TargetPort:     3306,
		UseGlobalProxy: true,
		Proxy: &ProxyConfig{
			Enabled:  true,
			Scheme:   "http",
			Host:     cHost,
			Port:     cPort,
			Username: "pxuser",
			Password: "pxpass",
		},
		HTTPTunnel: HTTPTunnelConfig{
			URL:               binSrv.URL + "/ntunnel_mysql.php",
			AuthMode:          "bearer",
			Secret:            "tunnel-secret-99",
			AllowInsecureHTTP: true,
			ScriptType:        "php",
			Encoding:          "utf8mb4",
			UseBase64:         true,
		},
	})
	if err != nil {
		t.Fatalf("http_tunnel DialerFactory.Build failed: %v", err)
	}
	defer dh.Close()
	if dh.HTTPTunnel == nil {
		t.Fatal("expected non-nil DialerHandle.HTTPTunnel")
	}

	tgt := HTTPTunnelTarget{Engine: "mysql", Host: "127.0.0.1", Port: 3306, Username: "dbadmin", Password: "dbpass", Database: "app"}
	connRes, err := dh.HTTPTunnel.Connect(context.Background(), tgt)
	if err != nil {
		t.Fatalf("http_tunnel Connect failed: %v", err)
	}
	if connRes.ServerVersion != "8.0.36-ntunnel" {
		t.Fatalf("unexpected serverVersion: %+v", connRes)
	}
	if connProxyHits.Load() == 0 {
		t.Fatal("expected single-connection HTTP proxy to be traversed")
	}
	if globalHits.Load() != 0 {
		t.Fatalf("expected per-connection proxy to override global proxy, global hits=%d", globalHits.Load())
	}

	qRes, err := dh.HTTPTunnel.Query(context.Background(), tgt, "SELECT id, body, raw, opt FROM docs")
	if err != nil {
		t.Fatalf("http_tunnel Query failed: %v", err)
	}
	if len(qRes.Rows) != 1 || qRes.Rows[0][1] != largeVal || qRes.Rows[0][3] != nil {
		t.Fatalf("unexpected binary ntunnel query result: %+v", qRes)
	}
	if gotBin, ok := qRes.Rows[0][2].([]byte); !ok || !bytes.Equal(gotBin, rawBin) {
		t.Fatalf("binary column mismatch: got %#v, want %#v", qRes.Rows[0][2], rawBin)
	}

	// Wrong Bearer token must return DB_AUTH_FAILED
	badDH, err := factory.Build(context.Background(), TransportConfig{
		Mode: "http_tunnel",
		HTTPTunnel: HTTPTunnelConfig{
			URL:               binSrv.URL + "/ntunnel_mysql.php",
			AuthMode:          "bearer",
			Secret:            "wrong-secret",
			AllowInsecureHTTP: true,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer badDH.Close()
	_, err = badDH.HTTPTunnel.Connect(context.Background(), tgt)
	var fault *rpc.Fault
	if !errors.As(err, &fault) || fault.Code != "DB_AUTH_FAILED" {
		t.Fatalf("expected DB_AUTH_FAILED on 401, got %v", err)
	}

	// 2. Generic JSON tunnel with Basic auth
	jsonSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		u, pw, ok := r.BasicAuth()
		if !ok || u != "gw" || pw != "gwpass" {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"ok":            true,
			"serverVersion": "16.3-json-tunnel",
			"affectedRows":  2,
			"columns":       []map[string]any{{"name": "cnt", "type": "INT"}},
			"rows":          [][]any{{42}},
		})
	}))
	defer jsonSrv.Close()

	jsonDH, err := factory.Build(context.Background(), TransportConfig{
		Mode: "http_tunnel",
		HTTPTunnel: HTTPTunnelConfig{
			URL:               jsonSrv.URL + "/tunnel",
			AuthMode:          "basic",
			Username:          "gw",
			Secret:            "gwpass",
			AllowInsecureHTTP: true,
			ScriptType:        "generic",
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	defer jsonDH.Close()
	jRes, err := jsonDH.HTTPTunnel.Query(context.Background(), tgt, "SELECT 42 AS cnt")
	if err != nil || len(jRes.Rows) != 1 || jRes.Rows[0][0] != int64(42) {
		t.Fatalf("unexpected JSON tunnel result: %+v, err=%v", jRes, err)
	}

	// 3. Single-connection proxy validation rejects embedded credentials and bad scheme/port
	if _, err := ValidateProxyConfig(&ProxyConfig{Enabled: true, Scheme: "ftp", Host: "127.0.0.1", Port: 1080}); err == nil {
		t.Fatal("expected bad proxy scheme to be rejected")
	}
	if _, err := ValidateProxyConfig(&ProxyConfig{Enabled: true, Scheme: "socks5", Host: "user:pass@127.0.0.1", Port: 1080}); err == nil {
		t.Fatal("expected embedded proxy host credentials to be rejected")
	}
}
