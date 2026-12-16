// Package netx implements unified database transport dialing, TLS/mTLS configuration,
// proxy traversal, HTTP tunnel validation, and reference-counted SSH tunnel sharing.
package netx

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/des"
	"crypto/pbkdf2"
	"crypto/sha1"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"errors"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/crypto/scrypt"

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
		if passphrase == "" {
			return nil, rpc.Error("KEY_PASSPHRASE_REQUIRED", "客户端私钥已加密，请输入私钥口令")
		}
		plainDER, err := decryptPKCS8PrivateKey(block.Bytes, passphrase)
		if err != nil {
			return nil, err
		}
		defer clear(plainDER)
		return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: plainDER}), nil
	}
	out := make([]byte, len(keyPEM))
	copy(out, keyPEM)
	return out, nil
}

// Pure-Go RFC 5958 / RFC 8018 PKCS#8 PBES2 EncryptedPrivateKeyInfo decryption.
var (
	oidPBES2       = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 5, 13}
	oidPBKDF2      = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 5, 12}
	oidScrypt      = asn1.ObjectIdentifier{1, 3, 6, 1, 4, 1, 11591, 4, 11}
	oidHMACSHA1    = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 7}
	oidHMACSHA224  = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 8}
	oidHMACSHA256  = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 9}
	oidHMACSHA384  = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 10}
	oidHMACSHA512  = asn1.ObjectIdentifier{1, 2, 840, 113549, 2, 11}
	oidAES128CBC   = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 2}
	oidAES192CBC   = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 22}
	oidAES256CBC   = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 42}
	oidAES128GCM   = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 6}
	oidAES192GCM   = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 26}
	oidAES256GCM   = asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 1, 46}
	oidDESEDE3CBC  = asn1.ObjectIdentifier{1, 2, 840, 113549, 3, 7}
)

type pkcs8EncryptedPrivateKeyInfo struct {
	EncryptionAlgorithm pkix.AlgorithmIdentifier
	EncryptedData       []byte
}

type pbes2Params struct {
	KeyDerivationFunc pkix.AlgorithmIdentifier
	EncryptionScheme  pkix.AlgorithmIdentifier
}

type pbkdf2Params struct {
	Salt           asn1.RawValue
	IterationCount int
	KeyLength      int                      `asn1:"optional"`
	PRF            pkix.AlgorithmIdentifier `asn1:"optional"`
}

type scryptParams struct {
	Salt                     []byte
	CostParameter            int
	BlockSize                int
	ParallelizationParameter int
	KeyLength                int `asn1:"optional"`
}

type aesGCMParams struct {
	Nonce  []byte
	ICVLen int `asn1:"optional,default:12"`
}

func decryptPKCS8PrivateKey(der []byte, passphrase string) ([]byte, error) {
	var epki pkcs8EncryptedPrivateKeyInfo
	if _, err := asn1.Unmarshal(der, &epki); err != nil {
		return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 加密私钥 ASN.1 结构无效")
	}
	if !epki.EncryptionAlgorithm.Algorithm.Equal(oidPBES2) {
		return nil, rpc.Error("DB_TLS_FAILED", "暂仅支持 PBES2 加密的 PKCS#8 私钥，请使用 OpenSSL PKCS#8 PBES2（AES）格式导出")
	}
	var params pbes2Params
	if _, err := asn1.Unmarshal(epki.EncryptionAlgorithm.Parameters.FullBytes, &params); err != nil {
		return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 PBES2 参数无效")
	}

	keyLen, mode, err := resolvePBES2CipherSpec(params.EncryptionScheme.Algorithm)
	if err != nil {
		return nil, err
	}

	derivedKey, err := derivePKCS8Key(params.KeyDerivationFunc, passphrase, keyLen)
	if err != nil {
		return nil, err
	}
	defer clear(derivedKey)

	plaintext, err := decryptPBES2Data(mode, derivedKey, params.EncryptionScheme.Parameters.FullBytes, epki.EncryptedData)
	if err != nil {
		return nil, rpc.Error("KEY_PASSPHRASE_INVALID", "无法使用提供的口令解锁 PKCS#8 加密客户端私钥")
	}
	if _, parseErr := x509.ParsePKCS8PrivateKey(plaintext); parseErr != nil {
		clear(plaintext)
		return nil, rpc.Error("KEY_PASSPHRASE_INVALID", "无法使用提供的口令解锁 PKCS#8 加密客户端私钥")
	}
	return plaintext, nil
}

func resolvePBES2CipherSpec(oid asn1.ObjectIdentifier) (keyLen int, mode string, err error) {
	switch {
	case oid.Equal(oidAES128CBC):
		return 16, "aes-cbc", nil
	case oid.Equal(oidAES192CBC):
		return 24, "aes-cbc", nil
	case oid.Equal(oidAES256CBC):
		return 32, "aes-cbc", nil
	case oid.Equal(oidAES128GCM):
		return 16, "aes-gcm", nil
	case oid.Equal(oidAES192GCM):
		return 24, "aes-gcm", nil
	case oid.Equal(oidAES256GCM):
		return 32, "aes-gcm", nil
	case oid.Equal(oidDESEDE3CBC):
		return 24, "3des-cbc", nil
	default:
		return 0, "", rpc.Error("DB_TLS_FAILED", "不支持的 PKCS#8 对称加密算法")
	}
}

func derivePKCS8Key(kdf pkix.AlgorithmIdentifier, passphrase string, defaultKeyLen int) ([]byte, error) {
	switch {
	case kdf.Algorithm.Equal(oidPBKDF2):
		var p pbkdf2Params
		if _, err := asn1.Unmarshal(kdf.Parameters.FullBytes, &p); err != nil {
			return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 PBKDF2 参数无效")
		}
		if p.Salt.Class != asn1.ClassUniversal || p.Salt.Tag != asn1.TagOctetString || len(p.Salt.Bytes) == 0 {
			return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 PBKDF2 盐值格式无效")
		}
		if p.IterationCount <= 0 || p.IterationCount > 10_000_000 {
			return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 PBKDF2 迭代次数超出允许范围")
		}
		keyLen := defaultKeyLen
		if p.KeyLength > 0 {
			keyLen = p.KeyLength
		}
		hashFn, err := resolvePBKDF2Hash(p.PRF.Algorithm)
		if err != nil {
			return nil, err
		}
		key, err := pbkdf2.Key(hashFn, passphrase, p.Salt.Bytes, p.IterationCount, keyLen)
		if err != nil {
			return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 PBKDF2 密钥派生失败")
		}
		return key, nil

	case kdf.Algorithm.Equal(oidScrypt):
		var p scryptParams
		if _, err := asn1.Unmarshal(kdf.Parameters.FullBytes, &p); err != nil {
			return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 scrypt 参数无效")
		}
		if len(p.Salt) == 0 || p.CostParameter <= 1 || p.CostParameter > (1<<20) || p.BlockSize <= 0 || p.ParallelizationParameter <= 0 {
			return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 scrypt 参数超出安全范围")
		}
		keyLen := defaultKeyLen
		if p.KeyLength > 0 {
			keyLen = p.KeyLength
		}
		pass := []byte(passphrase)
		defer clear(pass)
		key, err := scrypt.Key(pass, p.Salt, p.CostParameter, p.BlockSize, p.ParallelizationParameter, keyLen)
		if err != nil {
			return nil, rpc.Error("DB_TLS_FAILED", "PKCS#8 scrypt 密钥派生失败")
		}
		return key, nil

	default:
		return nil, rpc.Error("DB_TLS_FAILED", "不支持的 PKCS#8 密钥派生函数（仅支持 PBKDF2/scrypt）")
	}
}

func resolvePBKDF2Hash(oid asn1.ObjectIdentifier) (func() hash.Hash, error) {
	if len(oid) == 0 || oid.Equal(oidHMACSHA1) {
		return sha1.New, nil
	}
	switch {
	case oid.Equal(oidHMACSHA224):
		return sha256.New224, nil
	case oid.Equal(oidHMACSHA256):
		return sha256.New, nil
	case oid.Equal(oidHMACSHA384):
		return sha512.New384, nil
	case oid.Equal(oidHMACSHA512):
		return sha512.New, nil
	default:
		return nil, rpc.Error("DB_TLS_FAILED", "不支持的 PKCS#8 PBKDF2 PRF 算法")
	}
}

func decryptPBES2Data(mode string, key, paramBytes, ciphertext []byte) ([]byte, error) {
	switch mode {
	case "aes-cbc":
		var iv []byte
		if _, err := asn1.Unmarshal(paramBytes, &iv); err != nil || len(iv) != aes.BlockSize {
			return nil, errors.New("invalid AES-CBC IV")
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		return decryptCBCPKCS7(block, iv, ciphertext)

	case "3des-cbc":
		var iv []byte
		if _, err := asn1.Unmarshal(paramBytes, &iv); err != nil || len(iv) != des.BlockSize {
			return nil, errors.New("invalid 3DES-CBC IV")
		}
		block, err := des.NewTripleDESCipher(key)
		if err != nil {
			return nil, err
		}
		return decryptCBCPKCS7(block, iv, ciphertext)

	case "aes-gcm":
		var nonce []byte
		var gp aesGCMParams
		if _, err := asn1.Unmarshal(paramBytes, &gp); err == nil && len(gp.Nonce) > 0 {
			nonce = gp.Nonce
		} else if _, err2 := asn1.Unmarshal(paramBytes, &nonce); err2 != nil || len(nonce) == 0 {
			return nil, errors.New("invalid AES-GCM parameters")
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		aead, err := cipher.NewGCMWithNonceSize(block, len(nonce))
		if err != nil {
			return nil, err
		}
		return aead.Open(nil, nonce, ciphertext, nil)

	default:
		return nil, errors.New("unsupported cipher mode")
	}
}

func decryptCBCPKCS7(block cipher.Block, iv, ciphertext []byte) ([]byte, error) {
	bs := block.BlockSize()
	if len(ciphertext) == 0 || len(ciphertext)%bs != 0 {
		return nil, errors.New("invalid ciphertext block alignment")
	}
	plain := make([]byte, len(ciphertext))
	cipher.NewCBCDecrypter(block, iv).CryptBlocks(plain, ciphertext)
	padLen := int(plain[len(plain)-1])
	if padLen <= 0 || padLen > bs || padLen > len(plain) {
		clear(plain)
		return nil, errors.New("invalid PKCS#7 padding")
	}
	for i := len(plain) - padLen; i < len(plain); i++ {
		if int(plain[i]) != padLen {
			clear(plain)
			return nil, errors.New("invalid PKCS#7 padding byte")
		}
	}
	out := make([]byte, len(plain)-padLen)
	copy(out, plain[:len(plain)-padLen])
	clear(plain)
	return out, nil
}
