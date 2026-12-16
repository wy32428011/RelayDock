package workspace

import (
	"bytes"
	"crypto/sha1"
	"encoding/hex"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/blowfish"
)

const navicat11KeySeed = "3DC5CA39"

func newNavicat11Blowfish() (*blowfish.Cipher, [8]byte, error) {
	keyHash := sha1.Sum([]byte(navicat11KeySeed))
	bf, err := blowfish.NewCipher(keyHash[:])
	if err != nil {
		return nil, [8]byte{}, err
	}
	iv := [8]byte{0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF}
	var currentVector [8]byte
	bf.Encrypt(currentVector[:], iv[:])
	return bf, currentVector, nil
}

// EncryptNavicat11Password encrypts plaintext using the Navicat 11 Blowfish-ECB + 8-byte XOR
// feedback chain specification (SHA1("3DC5CA39") 20-byte key, IV = 0xFF*8 encrypted first)
// and returns uppercase hex.
func EncryptNavicat11Password(plain string) (string, error) {
	if plain == "" {
		return "", nil
	}
	bf, currentVector, err := newNavicat11Blowfish()
	if err != nil {
		return "", err
	}

	in := []byte(plain)
	defer clear(in)

	rounds := len(in) / blowfish.BlockSize
	leftLen := len(in) % blowfish.BlockSize
	out := make([]byte, 0, len(in))

	for i := 0; i < rounds; i++ {
		var blk [blowfish.BlockSize]byte
		base := i * blowfish.BlockSize
		for j := 0; j < blowfish.BlockSize; j++ {
			blk[j] = in[base+j] ^ currentVector[j]
		}
		bf.Encrypt(blk[:], blk[:])
		for j := 0; j < blowfish.BlockSize; j++ {
			currentVector[j] ^= blk[j]
		}
		out = append(out, blk[:]...)
	}

	if leftLen > 0 {
		bf.Encrypt(currentVector[:], currentVector[:])
		base := rounds * blowfish.BlockSize
		for j := 0; j < leftLen; j++ {
			out = append(out, in[base+j]^currentVector[j])
		}
	}

	return strings.ToUpper(hex.EncodeToString(out)), nil
}

// decryptNavicat11PasswordBytes decrypts a Navicat 11 Blowfish hex string into a caller-owned
// byte slice. Callers MUST call clear(buf) as soon as the password has been staged into the vault.
func decryptNavicat11PasswordBytes(encHex string) ([]byte, bool) {
	trimmed := strings.TrimSpace(encHex)
	if trimmed == "" || len(trimmed)%2 != 0 || len(trimmed) > 8192 {
		return nil, false
	}
	ct, err := hex.DecodeString(trimmed)
	if err != nil || len(ct) == 0 {
		return nil, false
	}

	bf, currentVector, err := newNavicat11Blowfish()
	if err != nil {
		return nil, false
	}

	rounds := len(ct) / blowfish.BlockSize
	leftLen := len(ct) % blowfish.BlockSize
	plain := make([]byte, 0, len(ct))

	for i := 0; i < rounds; i++ {
		base := i * blowfish.BlockSize
		ctBlk := ct[base : base+blowfish.BlockSize]
		var dec [blowfish.BlockSize]byte
		bf.Decrypt(dec[:], ctBlk)
		for j := 0; j < blowfish.BlockSize; j++ {
			dec[j] ^= currentVector[j]
			currentVector[j] ^= ctBlk[j]
		}
		plain = append(plain, dec[:]...)
	}

	if leftLen > 0 {
		bf.Encrypt(currentVector[:], currentVector[:])
		base := rounds * blowfish.BlockSize
		for j := 0; j < leftLen; j++ {
			plain = append(plain, ct[base+j]^currentVector[j])
		}
	}

	if !utf8.Valid(plain) || bytes.IndexByte(plain, 0) >= 0 {
		clear(plain)
		return nil, false
	}
	return plain, true
}

// canDecryptNavicat11Password checks whether encHex decodes cleanly under Navicat 11 Blowfish
// without ever exposing or returning plaintext.
func canDecryptNavicat11Password(encHex string) bool {
	buf, ok := decryptNavicat11PasswordBytes(encHex)
	if ok {
		clear(buf)
	}
	return ok
}

func detectNcxCryptoVersion(rawVer string) string {
	v := strings.TrimSpace(rawVer)
	if v == "" {
		return ""
	}
	if v == "11" || strings.HasPrefix(v, "1.1") || strings.HasPrefix(v, "11.") {
		return "11"
	}
	return "12"
}

// decryptNcxPasswordBytes selects Navicat 11 Blowfish or Navicat 12+ AES-128-CBC based on the
// parsed .ncx version attribute, with safe cross-version fallback.
func decryptNcxPasswordBytes(encHex, versionHint string) ([]byte, bool) {
	trimmed := strings.TrimSpace(encHex)
	if trimmed == "" || len(trimmed)%2 != 0 || len(trimmed) > 8192 {
		return nil, false
	}
	switch detectNcxCryptoVersion(versionHint) {
	case "11":
		if plain, ok := decryptNavicat11PasswordBytes(trimmed); ok {
			return plain, true
		}
		return decryptNavicat12PasswordBytes(trimmed)
	case "12":
		if plain, ok := decryptNavicat12PasswordBytes(trimmed); ok {
			return plain, true
		}
		return decryptNavicat11PasswordBytes(trimmed)
	default:
		// Auto-detect: try AES-128-CBC first when ciphertext is a multiple of 16 bytes (strict PKCS#7),
		// otherwise try Navicat 11 Blowfish directly.
		if plain, ok := decryptNavicat12PasswordBytes(trimmed); ok {
			return plain, true
		}
		return decryptNavicat11PasswordBytes(trimmed)
	}
}

func canDecryptNcxPassword(encHex, versionHint string) bool {
	buf, ok := decryptNcxPasswordBytes(encHex, versionHint)
	if ok {
		clear(buf)
	}
	return ok
}
