package sqlutil

import (
	"encoding/base64"
	"net/url"
	"regexp"
	"strings"
)

var (
	rePEMBlock = regexp.MustCompile(`(?s)-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----.*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)`)
	reURICred  = regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://)([^/\s@<>"']+)@`)
	// Matches: IDENTIFIED BY 'secret', IDENTIFIED WITH caching_sha2_password BY 'secret'
	reIdentifiedBy = regexp.MustCompile(`(?i)(\bIDENTIFIED\b(?:\s+WITH\s+[^\s]+)?\s+\bBY\b\s+)(?:'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*"|\S+)`)
	// Matches: WITH [ENCRYPTED|UNENCRYPTED] PASSWORD 'secret' / SET PASSWORD ... = 'secret' / PASSWORD 'secret' / PASSWORD = 'secret'
	reSQLPassword = regexp.MustCompile(`(?i)(\b(?:WITH\s+(?:ENCRYPTED\s+|UNENCRYPTED\s+)?|SET\s+)?(?:PASSWORD|PASSWD|PASSPHRASE)\b(?:\s+FOR\s+\S+)?\s*(?:=\s*)?)(?:'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*")`)
	// Matches key=value or key: value for password/token/secret/api_key/passphrase
	reKVSecret = regexp.MustCompile(`(?i)(\b(?:[\w-]*(?:password|passwd|passphrase|token|secret)|api[-_ ]?key)["']?\s*[:=]\s*)(?:"(?:\\[^\r\n]|[^"\\\r\n])*"|'(?:\\[^\r\n]|[^'\\\r\n])*'|[^\s,;&)]+)`)
	// Matches Authorization: Basic/Bearer ...
	reAuthHeader = regexp.MustCompile(`(?i)(\bauthorization["']?\s*[:=]\s*["']?(?:basic|bearer)[ \t]+)[^\s,"';]+`)
	// Matches Redis AUTH [user] pass
	reRedisAuth = regexp.MustCompile(`(?im)^(\s*AUTH\s+)(?:(\S+)\s+)?(\S+)`)
	// Matches Redis CONFIG SET requirepass/masterauth <pass>
	reRedisConfigPass = regexp.MustCompile(`(?im)^(\s*CONFIG\s+SET\s+(?:requirepass|masterauth)\s+)\S+`)
	// Matches Redis ACL SETUSER <user> ... >password / #sha256
	reRedisACLPass = regexp.MustCompile(`(?i)(\bACL\s+SETUSER\b[^\r\n]*?\s)[>#]\S+`)
)

// RedactSQL scrubs passwords, private keys, tokens, URI credentials, and password-changing
// DDL/Redis auth commands so plaintext secrets never enter query history, job logs, or RPC errors.
func RedactSQL(text string) string {
	if text == "" {
		return ""
	}
	out := rePEMBlock.ReplaceAllString(text, "[私钥已脱敏]")
	out = reURICred.ReplaceAllStringFunc(out, func(m string) string {
		parts := reURICred.FindStringSubmatch(m)
		if len(parts) < 3 {
			return m
		}
		userinfo := parts[2]
		if idx := strings.IndexByte(userinfo, ':'); idx >= 0 {
			return parts[1] + userinfo[:idx] + ":[已脱敏]@"
		}
		return parts[1] + "[已脱敏]@"
	})
	out = reIdentifiedBy.ReplaceAllString(out, `${1}'[已脱敏]'`)
	out = reSQLPassword.ReplaceAllString(out, `${1}'[已脱敏]'`)
	out = reAuthHeader.ReplaceAllString(out, `${1}[已脱敏]`)
	out = reKVSecret.ReplaceAllString(out, `${1}[已脱敏]`)
	out = reRedisAuth.ReplaceAllStringFunc(out, func(m string) string {
		sub := reRedisAuth.FindStringSubmatch(m)
		if len(sub) < 4 {
			return m
		}
		if sub[2] != "" {
			return sub[1] + sub[2] + " [已脱敏]"
		}
		return sub[1] + "[已脱敏]"
	})
	out = reRedisConfigPass.ReplaceAllString(out, `${1}[已脱敏]`)
	for reRedisACLPass.MatchString(out) {
		next := reRedisACLPass.ReplaceAllString(out, `${1}>[已脱敏]`)
		if next == out {
			break
		}
		out = next
	}
	return out
}

// RedactWithSecrets applies both explicit literal secret scrubbing (raw, URL-encoded, base64)
// and pattern-based SQL/credential redaction.
func RedactWithSecrets(text string, secrets []string) string {
	if text == "" {
		return ""
	}
	out := text
	for _, s := range secrets {
		if len(s) < 2 {
			continue
		}
		out = strings.ReplaceAll(out, s, "[已脱敏]")
		if enc := url.QueryEscape(s); enc != s && len(enc) >= 2 {
			out = strings.ReplaceAll(out, enc, "[已脱敏]")
		}
		if b64 := base64.StdEncoding.EncodeToString([]byte(s)); len(b64) >= 4 {
			out = strings.ReplaceAll(out, b64, "[已脱敏]")
		}
	}
	return RedactSQL(out)
}

// RedactRedisCommand produces a safe display string for a Redis command + args for query history/logs.
func RedactRedisCommand(cmd string, args []string) string {
	up := strings.ToUpper(strings.TrimSpace(cmd))
	safeArgs := make([]string, len(args))
	copy(safeArgs, args)
	switch up {
	case "AUTH":
		if len(safeArgs) == 1 {
			safeArgs[0] = "[已脱敏]"
		} else if len(safeArgs) >= 2 {
			safeArgs[1] = "[已脱敏]"
		}
	case "CONFIG":
		if len(safeArgs) >= 3 && strings.EqualFold(safeArgs[0], "SET") {
			k := strings.ToLower(safeArgs[1])
			if strings.Contains(k, "pass") || strings.Contains(k, "auth") || strings.Contains(k, "secret") {
				safeArgs[2] = "[已脱敏]"
			}
		}
	case "ACL":
		if len(safeArgs) >= 2 && strings.EqualFold(safeArgs[0], "SETUSER") {
			for i := 2; i < len(safeArgs); i++ {
				if strings.HasPrefix(safeArgs[i], ">") || strings.HasPrefix(safeArgs[i], "#") {
					safeArgs[i] = ">[已脱敏]"
				}
			}
		}
	case "HELLO":
		for i := 0; i < len(safeArgs)-1; i++ {
			if strings.EqualFold(safeArgs[i], "AUTH") && i+2 < len(safeArgs) {
				safeArgs[i+2] = "[已脱敏]"
			}
		}
	}
	parts := append([]string{strings.TrimSpace(cmd)}, safeArgs...)
	return RedactSQL(strings.Join(parts, " "))
}
