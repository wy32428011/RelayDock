package workspace

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/crypto/argon2"

	"remoteinstaller.local/core/internal/rpc"
)

func rdwsAAD(magic string, formatVersion int, hasSecrets bool) []byte {
	return []byte(fmt.Sprintf("%s:%d:%t", magic, formatVersion, hasSecrets))
}

// sealRDWS encodes a payload into a .rdws JSON envelope, applying Argon2id + AES-256-GCM
// encryption whenever encrypt is true (mandatory when payload contains secrets).
func sealRDWS(payload *rdwsPayload, passphrase string, encrypt bool) ([]byte, bool, error) {
	hasSecrets := payload.Secrets != nil && payload.Secrets.totalCount() > 0
	if hasSecrets {
		encrypt = true
	}
	if encrypt {
		if len([]rune(passphrase)) < MinPassphraseLen || strings.TrimSpace(passphrase) == "" {
			return nil, false, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "加密工作区或导出包含凭据时必须提供至少 8 位非空白口令")
		}
	}

	plain, err := json.Marshal(payload)
	if err != nil {
		return nil, false, rpc.Error("INTERNAL", "序列化工作区数据失败")
	}
	defer clear(plain)

	env := rdwsEnvelope{
		Magic:         RDWSFormatMagic,
		FormatVersion: RDWSFormatVersion,
		Encrypted:     encrypt,
		HasSecrets:    hasSecrets,
		ExportedAt:    time.Now().UTC().Format(time.RFC3339),
	}

	if !encrypt {
		env.Payload = json.RawMessage(append([]byte(nil), plain...))
		raw, err := json.MarshalIndent(env, "", "  ")
		if err != nil {
			return nil, false, rpc.Error("INTERNAL", "封装工作区文件失败")
		}
		return append(raw, '\n'), false, nil
	}

	salt := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, salt); err != nil {
		return nil, false, rpc.Error("INTERNAL", "生成加密随机盐失败")
	}
	passBytes := []byte(passphrase)
	key := argon2.IDKey(passBytes, salt, Argon2Time, Argon2MemoryKiB, Argon2Threads, Argon2KeyLen)
	clear(passBytes)
	defer clear(key)

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, false, rpc.Error("INTERNAL", "初始化 AES-256 加密器失败")
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, false, rpc.Error("INTERNAL", "初始化 AES-256-GCM 失败")
	}
	nonce := make([]byte, gcm.NonceSize())
	if _, err := io.ReadFull(rand.Reader, nonce); err != nil {
		return nil, false, rpc.Error("INTERNAL", "生成随机 Nonce 失败")
	}
	aad := rdwsAAD(env.Magic, env.FormatVersion, env.HasSecrets)
	ciphertext := gcm.Seal(nil, nonce, plain, aad)

	env.KDF = &rdwsKDFParams{
		Algorithm: "argon2id",
		Salt:      base64.StdEncoding.EncodeToString(salt),
		Time:      Argon2Time,
		MemoryKiB: Argon2MemoryKiB,
		Threads:   Argon2Threads,
		KeyLen:    Argon2KeyLen,
	}
	env.Cipher = "aes-256-gcm"
	env.Nonce = base64.StdEncoding.EncodeToString(nonce)
	env.Ciphertext = base64.StdEncoding.EncodeToString(ciphertext)

	raw, err := json.MarshalIndent(env, "", "  ")
	if err != nil {
		return nil, false, rpc.Error("INTERNAL", "封装加密工作区文件失败")
	}
	return append(raw, '\n'), true, nil
}

// openRDWS parses and (if encrypted) decrypts a .rdws envelope into an rdwsPayload.
// Callers MUST call payload.Secrets.clearAll() when finished.
func openRDWS(raw []byte, passphrase string) (rdwsEnvelope, *rdwsPayload, error) {
	if len(raw) == 0 || len(raw) > MaxWorkspaceFileBytes {
		return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "工作区文件为空或超出 64 MiB 大小限制")
	}
	var env rdwsEnvelope
	if err := json.Unmarshal(raw, &env); err != nil {
		return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "工作区文件不是有效的 .rdws JSON 结构")
	}
	if env.Magic != RDWSFormatMagic {
		return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "工作区文件标识不匹配，不是有效的 RelayDock .rdws 文件")
	}
	if env.FormatVersion != RDWSFormatVersion {
		return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", fmt.Sprintf("不支持的 .rdws 工作区格式版本：%d", env.FormatVersion))
	}

	var plain []byte
	if !env.Encrypted {
		if len(env.Payload) == 0 {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "未加密的 .rdws 工作区缺少 payload 数据")
		}
		plain = append([]byte(nil), env.Payload...)
	} else {
		if strings.TrimSpace(passphrase) == "" {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "该工作区文件已加密，请输入解密口令")
		}
		if env.KDF == nil || !strings.EqualFold(env.KDF.Algorithm, "argon2id") || !strings.EqualFold(env.Cipher, "aes-256-gcm") {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "加密工作区的 KDF 或加密算法标识不受支持")
		}
		if env.KDF.Time < 1 || env.KDF.Time > 10 || env.KDF.MemoryKiB < 1024 || env.KDF.MemoryKiB > 256*1024 ||
			env.KDF.Threads < 1 || env.KDF.Threads > 16 || env.KDF.KeyLen != 32 {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "加密工作区的 Argon2id 参数超出安全范围")
		}
		salt, err := base64.StdEncoding.DecodeString(env.KDF.Salt)
		if err != nil || len(salt) < 16 || len(salt) > 64 {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "加密工作区的随机盐格式无效")
		}
		nonce, err := base64.StdEncoding.DecodeString(env.Nonce)
		if err != nil || len(nonce) != 12 {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "加密工作区的 Nonce 格式无效")
		}
		ct, err := base64.StdEncoding.DecodeString(env.Ciphertext)
		if err != nil || len(ct) < 16 {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "加密工作区的密文格式无效")
		}

		passBytes := []byte(passphrase)
		key := argon2.IDKey(passBytes, salt, env.KDF.Time, env.KDF.MemoryKiB, env.KDF.Threads, env.KDF.KeyLen)
		clear(passBytes)
		defer clear(key)

		block, err := aes.NewCipher(key)
		if err != nil {
			return rdwsEnvelope{}, nil, rpc.Error("INTERNAL", "初始化 AES-256 解密器失败")
		}
		gcm, err := cipher.NewGCM(block)
		if err != nil {
			return rdwsEnvelope{}, nil, rpc.Error("INTERNAL", "初始化 AES-256-GCM 解密器失败")
		}
		aad := rdwsAAD(env.Magic, env.FormatVersion, env.HasSecrets)
		decrypted, err := gcm.Open(nil, nonce, ct, aad)
		if err != nil {
			return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_BAD_PASSPHRASE", "工作区解密口令错误或认证标签校验失败")
		}
		plain = decrypted
	}
	defer clear(plain)

	var payload rdwsPayload
	if err := json.Unmarshal(plain, &payload); err != nil {
		return rdwsEnvelope{}, nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "工作区载荷 JSON 损坏，无法解析")
	}
	if !env.Encrypted && payload.Secrets != nil {
		// Unencrypted bundles must never inject secrets.
		payload.Secrets.clearAll()
		payload.Secrets = nil
	}
	return env, &payload, nil
}

// readLocalFileBounded reads a regular local file safely using os.OpenRoot.
func readLocalFileBounded(filePath string, maxBytes int64) ([]byte, error) {
	clean := filepath.Clean(strings.TrimSpace(filePath))
	if clean == "" || !filepath.IsAbs(clean) {
		return nil, rpc.Error("BAD_PARAMS", "文件路径必须为有效绝对路径")
	}
	dir, leaf := filepath.Split(clean)
	if dir == "" || leaf == "" || leaf == "." || leaf == ".." {
		return nil, rpc.Error("BAD_PARAMS", "文件路径无效")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, rpc.Error("BAD_PARAMS", "无法打开文件所在目录")
	}
	defer root.Close()
	info, err := root.Lstat(leaf)
	if err != nil || !info.Mode().IsRegular() {
		return nil, rpc.Error("BAD_PARAMS", "所选文件不存在、为符号链接或不是常规文件")
	}
	if info.Size() > maxBytes {
		return nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "所选工作区文件超过大小限制")
	}
	f, err := root.Open(leaf)
	if err != nil {
		return nil, rpc.Error("BAD_PARAMS", "无法读取选定文件")
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, rpc.Error("INTERNAL", "读取工作区文件失败")
	}
	if int64(len(data)) > maxBytes {
		return nil, rpc.Error("DB_WORKSPACE_INVALID_FORMAT", "所选工作区文件超过大小限制")
	}
	return data, nil
}

// writeLocalFileAtomic writes data atomically with 0600 permissions inside os.OpenRoot(dir),
// refusing symlink or non-regular targets.
func writeLocalFileAtomic(destPath string, data []byte) (int64, error) {
	clean := filepath.Clean(strings.TrimSpace(destPath))
	if clean == "" || !filepath.IsAbs(clean) {
		return 0, rpc.Error("BAD_PARAMS", "输出文件路径必须为有效绝对路径")
	}
	dir, leaf := filepath.Split(clean)
	if dir == "" || leaf == "" || leaf == "." || leaf == ".." {
		return 0, rpc.Error("BAD_PARAMS", "输出文件路径无效")
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return 0, rpc.Error("BAD_PARAMS", "无法打开目标输出目录")
	}
	defer root.Close()

	if info, err := root.Lstat(leaf); err == nil {
		if info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
			return 0, rpc.Error("BAD_PARAMS", "不允许写入符号链接或非普通文件目标")
		}
	}

	tmpName := ".relaydock-ws-" + rpc.ID()[:12] + ".tmp"
	f, err := root.OpenFile(tmpName, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
	if err != nil {
		return 0, rpc.Error("INTERNAL", "无法在目标目录创建临时工作区文件")
	}
	cleanup := true
	defer func() {
		if cleanup {
			_ = root.Remove(tmpName)
		}
	}()

	n, wErr := f.Write(data)
	cErr := f.Close()
	if wErr != nil || cErr != nil {
		return 0, rpc.Error("INTERNAL", "写入工作区文件失败")
	}
	if err := root.Rename(tmpName, leaf); err != nil {
		return 0, rpc.Error("INTERNAL", "保存工作区文件失败")
	}
	cleanup = false
	return int64(n), nil
}
