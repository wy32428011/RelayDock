// Package netx implements unified database transport dialing, TLS/mTLS configuration,
// proxy traversal, HTTP tunnel validation, and reference-counted SSH tunnel sharing.
package netx

import (
	"crypto/tls"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"

	"remoteinstaller.local/core/internal/rpc"
)

const maxCertFileBytes = 1 << 20 // 1 MiB

// TLSOptions holds resolved TLS/mTLS parameters for a database connection.
type TLSOptions struct {
	Mode           string // disabled | preferred | required | verify-ca | verify-full
	ServerName     string
	MinVersion     string // "1.2" | "1.3" | "1.0" | "1.1"
	AllowLegacyTLS bool
	CAPath         string
	CertPath       string
	KeyPath        string
	KeyPassphrase  string
}

// ReadLocalFileBounded reads an authorized regular file up to limit bytes via os.OpenRoot.
func ReadLocalFileBounded(path string, limit int64) ([]byte, error) {
	path = strings.TrimSpace(path)
	if path == "" || !filepath.IsAbs(path) {
		return nil, rpc.Error("BAD_PARAMS", "本地文件路径无效")
	}
	dir, leaf := filepath.Split(filepath.Clean(path))
	if dir == "" || leaf == "" || leaf == "." || leaf == ".." {
		return nil, rpc.Error("BAD_PARAMS", "本地文件路径无效")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, rpc.Error("DB_TLS_FAILED", "无法访问指定的本地证书或密钥目录")
	}
	defer root.Close()
	info, err := root.Lstat(leaf)
	if err != nil || !info.Mode().IsRegular() || info.Size() > limit {
		return nil, rpc.Error("DB_TLS_FAILED", "证书或密钥须为不超过限制大小的常规文件")
	}
	f, err := root.Open(leaf)
	if err != nil {
		return nil, rpc.Error("DB_TLS_FAILED", "无法读取指定的本地证书或密钥文件")
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit {
		clear(data)
		return nil, rpc.Error("DB_TLS_FAILED", "读取证书或密钥文件失败或体积超限")
	}
	return data, nil
}

// BuildTLSConfig constructs a hardened *tls.Config enforcing TLS >= 1.2 by default.
// Returns (nil, nil) when TLS mode is disabled.
func BuildTLSConfig(opts TLSOptions, defaultServerName string) (*tls.Config, error) {
	mode := strings.ToLower(strings.TrimSpace(opts.Mode))
	if mode == "" || mode == "disabled" {
		return nil, nil
	}
	switch mode {
	case "preferred", "required", "verify-ca", "verify-full":
	default:
		return nil, rpc.Error("DB_TLS_FAILED", "不支持的 TLS 安全模式")
	}

	minVer := uint16(tls.VersionTLS12)
	switch strings.TrimSpace(opts.MinVersion) {
	case "", "1.2":
		minVer = tls.VersionTLS12
	case "1.3":
		minVer = tls.VersionTLS13
	case "1.1":
		if !opts.AllowLegacyTLS {
			return nil, rpc.Error("DB_TLS_FAILED", "默认要求 TLS 1.2 及以上版本，如需连接旧版服务器请显式勾选允许旧版 TLS")
		}
		minVer = tls.VersionTLS11
	case "1.0":
		if !opts.AllowLegacyTLS {
			return nil, rpc.Error("DB_TLS_FAILED", "默认要求 TLS 1.2 及以上版本，如需连接旧版服务器请显式勾选允许旧版 TLS")
		}
		minVer = tls.VersionTLS10
	default:
		return nil, rpc.Error("DB_TLS_FAILED", "无效的 TLS 最低版本配置")
	}

	serverName := strings.TrimSpace(opts.ServerName)
	if serverName == "" {
		serverName = strings.TrimSpace(defaultServerName)
	}

	cfg := &tls.Config{
		MinVersion: minVer,
		ServerName: serverName,
	}

	// Optional custom CA root bundle
	var customRoots *x509.CertPool
	if strings.TrimSpace(opts.CAPath) != "" {
		caPEM, err := ReadLocalFileBounded(opts.CAPath, maxCertFileBytes)
		if err != nil {
			return nil, err
		}
		pool := x509.NewCertPool()
		if !pool.AppendCertsFromPEM(caPEM) {
			return nil, rpc.Error("DB_TLS_FAILED", "CA 证书格式无效，请提供有效的 PEM 证书")
		}
		customRoots = pool
		cfg.RootCAs = pool
	}

	// Optional mTLS client certificate & private key
	if strings.TrimSpace(opts.CertPath) != "" || strings.TrimSpace(opts.KeyPath) != "" {
		if strings.TrimSpace(opts.CertPath) == "" || strings.TrimSpace(opts.KeyPath) == "" {
			return nil, rpc.Error("DB_TLS_FAILED", "mTLS 双向认证需同时提供客户端证书与私钥文件")
		}
		certPEM, err := ReadLocalFileBounded(opts.CertPath, maxCertFileBytes)
		if err != nil {
			return nil, err
		}
		keyPEM, err := ReadLocalFileBounded(opts.KeyPath, maxCertFileBytes)
		if err != nil {
			return nil, err
		}
		defer clear(keyPEM)

		decryptedKeyPEM, err := decodeClientKeyPEM(keyPEM, opts.KeyPassphrase)
		if err != nil {
			return nil, err
		}
		defer clear(decryptedKeyPEM)

		cert, err := tls.X509KeyPair(certPEM, decryptedKeyPEM)
		if err != nil {
			return nil, rpc.Error("DB_TLS_FAILED", "客户端证书与私钥不匹配或格式无效")
		}
		cfg.Certificates = []tls.Certificate{cert}
	}

	switch mode {
	case "preferred", "required":
		if customRoots == nil {
			cfg.InsecureSkipVerify = true
		} else {
			cfg.InsecureSkipVerify = true
			cfg.VerifyPeerCertificate = verifyCAOnly(customRoots)
		}
	case "verify-ca":
		roots := customRoots
		if roots == nil {
			sysRoots, err := x509.SystemCertPool()
			if err != nil || sysRoots == nil {
				return nil, rpc.Error("DB_TLS_FAILED", "无法加载系统受信任 CA 证书池")
			}
			roots = sysRoots
		}
		cfg.InsecureSkipVerify = true
		cfg.VerifyPeerCertificate = verifyCAOnly(roots)
	case "verify-full":
		if cfg.ServerName == "" {
			return nil, rpc.Error("DB_TLS_FAILED", "verify-full 模式需要明确的服务端主机名或 ServerName")
		}
		cfg.InsecureSkipVerify = false
	}

	return cfg, nil
}

func verifyCAOnly(roots *x509.CertPool) func(rawCerts [][]byte, verifiedChains [][]*x509.Certificate) error {
	return func(rawCerts [][]byte, _ [][]*x509.Certificate) error {
		if len(rawCerts) == 0 {
			return errors.New("server presented no TLS certificate")
		}
		certs := make([]*x509.Certificate, 0, len(rawCerts))
		for _, raw := range rawCerts {
			c, err := x509.ParseCertificate(raw)
			if err != nil {
				return err
			}
			certs = append(certs, c)
		}
		intermediates := x509.NewCertPool()
		for _, c := range certs[1:] {
			intermediates.AddCert(c)
		}
		_, err := certs[0].Verify(x509.VerifyOptions{
			Roots:         roots,
			Intermediates: intermediates,
			KeyUsages:     []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		})
		return err
	}
}

func decodeClientKeyPEM(keyPEM []byte, passphrase string) ([]byte, error) {
	block, _ := pem.Decode(keyPEM)
	if block == nil {
		return nil, rpc.Error("DB_TLS_FAILED", "客户端私钥不是有效的 PEM 格式")
	}
	// Legacy RFC 1423 PEM encryption (DEK-Info header)
	if block.Headers["DEK-Info"] != "" || strings.Contains(block.Headers["Proc-Type"], "ENCRYPTED") {
		if passphrase == "" {
			return nil, rpc.Error("KEY_PASSPHRASE_REQUIRED", "客户端私钥已加密，请输入私钥口令")
		}
		pass := []byte(passphrase)
		defer clear(pass)
		//nolint:staticcheck // Needed for legacy OpenSSL RSA/EC PEM encrypted keys without CGO.
		der, err := x509.DecryptPEMBlock(block, pass)
		if err != nil {
			return nil, rpc.Error("KEY_PASSPHRASE_INVALID", "无法使用提供的口令解锁客户端私钥")
		}
		defer clear(der)
		return pem.EncodeToMemory(&pem.Block{Type: block.Type, Bytes: der}), nil
	}
	if strings.Contains(block.Type, "ENCRYPTED PRIVATE KEY") {
		return nil, rpc.Error("DB_TLS_FAILED", "暂不支持 PKCS#8 加密私钥，请转换为传统 PEM 或无口令受保护私钥后重试")
	}
	out := make([]byte, len(keyPEM))
	copy(out, keyPEM)
	return out, nil
}
