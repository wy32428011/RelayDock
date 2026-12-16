package state

import (
	"context"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	DbProfileKindImport     = "import"
	DbProfileKindExport     = "export"
	DbProfileKindTransfer   = "transfer"
	DbProfileKindSchemaSync = "schema_sync"
	DbProfileKindDataSync   = "data_sync"
	DbProfileKindBackup     = "backup"
	DbProfileKindDataGen    = "data_gen"
	DbProfileKindDumpSQL    = "dump_sql"

	maxDbProfileSpecBytes = 256 * 1024
	maxDbProfileJSONDepth = 64
)

// ValidDbProfileKind reports whether kind is an allowed db_profiles kind.
func ValidDbProfileKind(kind string) bool {
	switch kind {
	case DbProfileKindImport, DbProfileKindExport, DbProfileKindTransfer,
		DbProfileKindSchemaSync, DbProfileKindDataSync, DbProfileKindBackup,
		DbProfileKindDataGen, DbProfileKindDumpSQL:
		return true
	default:
		return false
	}
}

var (
	reProfilePEMPrivateKey = regexp.MustCompile(`(?i)-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY(?:\s+BLOCK)?-----`)
	reProfileURICredential = regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^/\s@<>"']+@`)
	reProfileAuthHeader    = regexp.MustCompile(`(?i)\bauthorization\s*[:=]\s*["']?(?:basic|bearer)\s+\S+`)
	reProfileBearerValue   = regexp.MustCompile(`(?i)^\s*bearer\s+[A-Za-z0-9._~+/=-]{8,}\s*$`)
	reProfileIdentifiedBy  = regexp.MustCompile(`(?i)\bIDENTIFIED\b(?:\s+WITH\s+[^\s]+)?\s+\bBY\b\s+(?:'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*")`)
	reProfileSQLPassword   = regexp.MustCompile(`(?i)\b(?:WITH\s+(?:ENCRYPTED\s+|UNENCRYPTED\s+)?|SET\s+)?(?:PASSWORD|PASSWD|PASSPHRASE)\b(?:\s+FOR\s+\S+)?\s*(?:=\s*)?(?:'(?:''|\\.|[^'\\])*'|"(?:""|\\.|[^"\\])*")`)
	reProfileKVSecret      = regexp.MustCompile(`(?i)(?:^|[;\s,&"'?(])(?:[\w.-]*(?:password|passwd|passphrase)|pwd|api[_-]?key|access[_-]?key|secret[_-]?key|client[_-]?secret|auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|private[_-]?key)["']?\s*[:=]\s*(?:"[^"\r\n]+"|'[^'\r\n]+'|[^\s;,&)"']+)`)
	reProfileRedisConfig   = regexp.MustCompile(`(?im)(?:^|\n)\s*CONFIG\s+SET\s+(?:requirepass|masterauth)\s+\S+`)
	reProfileRedisACL      = regexp.MustCompile(`(?i)\bACL\s+SETUSER\b[^\r\n]*?\s[>#]\S+`)
	reProfileKnownToken    = regexp.MustCompile(`\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|sk-(?:live|test|proj-)?[A-Za-z0-9_-]{20,})\b`)
)

var forbiddenProfileKeyWords = map[string]struct{}{
	"password":      {},
	"passwords":     {},
	"passwd":        {},
	"passphrase":    {},
	"passphrases":   {},
	"pwd":           {},
	"pass":          {},
	"secret":        {},
	"secrets":       {},
	"credential":    {},
	"credentials":   {},
	"cred":          {},
	"creds":         {},
	"authorization": {},
	"token":         {},
	"tokens":        {},
	"requirepass":   {},
	"masterauth":    {},
}

var secretKeyQualifiers = map[string]struct{}{
	"private":    {},
	"secret":     {},
	"api":        {},
	"access":     {},
	"ssh":        {},
	"tls":        {},
	"ssl":        {},
	"client":     {},
	"signing":    {},
	"encrypt":    {},
	"encryption": {},
	"decrypt":    {},
	"decryption": {},
	"master":     {},
	"auth":       {},
	"pem":        {},
	"rsa":        {},
	"ecdsa":      {},
	"ed25519":    {},
	"gpg":        {},
	"pgp":        {},
	"bearer":     {},
	"hmac":       {},
	"jwt":        {},
}

var forbiddenCompactKeySubstrings = []string{
	"password",
	"passwd",
	"passphrase",
	"secret",
	"credential",
	"authorization",
	"privatekey",
	"apikey",
	"accesskey",
	"secretkey",
	"sshkey",
	"tlskey",
	"sslkey",
	"clientkey",
	"keypass",
	"requirepass",
	"masterauth",
	"authtoken",
	"accesstoken",
	"refreshtoken",
	"bearertoken",
	"apitoken",
	"sessiontoken",
	"repositorytoken",
}

func splitIdentifierWords(key string) ([]string, string) {
	runes := []rune(key)
	words := make([]string, 0, 4)
	var compact strings.Builder
	compact.Grow(len(key))

	start := -1
	flush := func(end int) {
		if start >= 0 && end > start {
			words = append(words, strings.ToLower(string(runes[start:end])))
		}
		start = -1
	}

	for i, r := range runes {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			flush(i)
			continue
		}
		compact.WriteRune(unicode.ToLower(r))
		if start < 0 {
			start = i
			continue
		}
		prev := runes[i-1]
		isBoundary := false
		if unicode.IsUpper(r) {
			if unicode.IsLower(prev) || unicode.IsDigit(prev) {
				isBoundary = true
			} else if unicode.IsUpper(prev) && i+1 < len(runes) && unicode.IsLower(runes[i+1]) {
				isBoundary = true
			}
		}
		if isBoundary {
			flush(i)
			start = i
		}
	}
	flush(len(runes))
	return words, compact.String()
}

func isForbiddenProfileSecretKey(key string) bool {
	words, compact := splitIdentifierWords(key)
	if len(words) == 0 {
		return false
	}
	hasKeyWord := false
	hasSecretQualifier := false
	for _, w := range words {
		if _, banned := forbiddenProfileKeyWords[w]; banned {
			return true
		}
		if w == "key" || w == "keys" {
			hasKeyWord = true
		}
		if _, q := secretKeyQualifiers[w]; q {
			hasSecretQualifier = true
		}
	}
	if hasKeyWord && hasSecretQualifier {
		return true
	}
	if words[len(words)-1] == "auth" {
		return true
	}
	for _, sub := range forbiddenCompactKeySubstrings {
		if strings.Contains(compact, sub) {
			return true
		}
	}
	return false
}

func containsProfileSecretLeakPattern(val string) bool {
	if strings.TrimSpace(val) == "" {
		return false
	}
	return reProfilePEMPrivateKey.MatchString(val) ||
		reProfileURICredential.MatchString(val) ||
		reProfileAuthHeader.MatchString(val) ||
		reProfileBearerValue.MatchString(val) ||
		reProfileIdentifiedBy.MatchString(val) ||
		reProfileSQLPassword.MatchString(val) ||
		reProfileKVSecret.MatchString(val) ||
		reProfileRedisConfig.MatchString(val) ||
		reProfileRedisACL.MatchString(val) ||
		reProfileKnownToken.MatchString(val)
}

type jsonContainerState struct {
	isObject       bool
	expectKey      bool
	expectBoolOnly bool
}

func validateJSONContainer(raw string, expectRoot json.Delim, defaultJSON string, maxBytes int, fieldLabel string) (string, error) {
	return validateJSONTokens(raw, expectRoot, defaultJSON, maxBytes, fieldLabel, false, nil, nil, nil)
}

// validateSpecJSONNoSecrets validates that raw is well-formed UTF-8 JSON matching
// expectRoot ('{', '[', or 0 for either), bounded by maxBytes and maxDbProfileJSONDepth,
// and free of plaintext secret keys or credential leak patterns.
func validateSpecJSONNoSecrets(raw string, expectRoot json.Delim, defaultJSON string, maxBytes int, fieldLabel string) (string, error) {
	return validateJSONTokens(raw, expectRoot, defaultJSON, maxBytes, fieldLabel, true, nil, nil, nil)
}

func validateJSONNoSecretsWithChecks(
	raw string,
	expectRoot json.Delim,
	defaultJSON string,
	maxBytes int,
	fieldLabel string,
	extraKeyCheck func(string) bool,
	extraValCheck func(string) bool,
	allowBoolOnlyKey func(string) bool,
) (string, error) {
	return validateJSONTokens(raw, expectRoot, defaultJSON, maxBytes, fieldLabel, true, extraKeyCheck, extraValCheck, allowBoolOnlyKey)
}

func validateJSONTokens(
	raw string,
	expectRoot json.Delim,
	defaultJSON string,
	maxBytes int,
	fieldLabel string,
	checkSecrets bool,
	extraKeyCheck func(string) bool,
	extraValCheck func(string) bool,
	allowBoolOnlyKey func(string) bool,
) (string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultJSON, nil
	}
	if len(trimmed) > maxBytes {
		return "", rpc.Error("BAD_PARAMS", fieldLabel+" 超出大小限制")
	}
	if !utf8.ValidString(trimmed) {
		return "", rpc.Error("BAD_PARAMS", fieldLabel+" 包含非法 UTF-8 字符")
	}
	if !json.Valid([]byte(trimmed)) {
		return "", rpc.Error("BAD_PARAMS", fieldLabel+" 不是合法的 JSON")
	}

	dec := json.NewDecoder(strings.NewReader(trimmed))
	dec.UseNumber()

	first, err := dec.Token()
	if err != nil {
		return "", rpc.Error("BAD_PARAMS", fieldLabel+" 不是合法的 JSON")
	}
	delim, ok := first.(json.Delim)
	if !ok {
		switch expectRoot {
		case '{':
			return "", rpc.Error("BAD_PARAMS", fieldLabel+" 必须为 JSON 对象")
		case '[':
			return "", rpc.Error("BAD_PARAMS", fieldLabel+" 必须为 JSON 数组")
		default:
			return "", rpc.Error("BAD_PARAMS", fieldLabel+" 必须为 JSON 对象或数组")
		}
	}
	if expectRoot != 0 {
		if delim != expectRoot {
			if expectRoot == '{' {
				return "", rpc.Error("BAD_PARAMS", fieldLabel+" 必须为 JSON 对象")
			}
			return "", rpc.Error("BAD_PARAMS", fieldLabel+" 必须为 JSON 数组")
		}
	} else if delim != '{' && delim != '[' {
		return "", rpc.Error("BAD_PARAMS", fieldLabel+" 必须为 JSON 对象或数组")
	}

	stack := []jsonContainerState{{isObject: delim == '{', expectKey: delim == '{'}}
	for len(stack) > 0 {
		tok, err := dec.Token()
		if err != nil {
			return "", rpc.Error("BAD_PARAMS", fieldLabel+" 解析失败")
		}
		top := &stack[len(stack)-1]
		expectBoolOnly := false
		if top.isObject {
			if top.expectKey {
				if d, isDelim := tok.(json.Delim); isDelim && d == '}' {
					stack = stack[:len(stack)-1]
					continue
				}
				key, isStr := tok.(string)
				if !isStr {
					return "", rpc.Error("BAD_PARAMS", fieldLabel+" 键格式无效")
				}
				if checkSecrets {
					if allowBoolOnlyKey != nil && allowBoolOnlyKey(key) {
						top.expectBoolOnly = true
					} else if isForbiddenProfileSecretKey(key) || (extraKeyCheck != nil && extraKeyCheck(key)) {
						return "", rpc.Error("BAD_PARAMS", fieldLabel+" 中禁止包含明文密码、密钥或凭据字段")
					}
				}
				top.expectKey = false
				continue
			}
			// Value for the object key we just validated.
			expectBoolOnly = top.expectBoolOnly
			top.expectBoolOnly = false
			top.expectKey = true
		} else {
			if d, isDelim := tok.(json.Delim); isDelim && d == ']' {
				stack = stack[:len(stack)-1]
				continue
			}
		}

		if expectBoolOnly {
			if _, isBool := tok.(bool); !isBool {
				return "", rpc.Error("BAD_PARAMS", fieldLabel+" 中禁止包含明文密码、密钥或凭据字段")
			}
			continue
		}

		switch v := tok.(type) {
		case json.Delim:
			switch v {
			case '{':
				if len(stack) >= maxDbProfileJSONDepth {
					return "", rpc.Error("BAD_PARAMS", fieldLabel+" 嵌套层级过深")
				}
				stack = append(stack, jsonContainerState{isObject: true, expectKey: true})
			case '[':
				if len(stack) >= maxDbProfileJSONDepth {
					return "", rpc.Error("BAD_PARAMS", fieldLabel+" 嵌套层级过深")
				}
				stack = append(stack, jsonContainerState{isObject: false})
			default:
				return "", rpc.Error("BAD_PARAMS", fieldLabel+" 结构无效")
			}
		case string:
			if checkSecrets && (containsProfileSecretLeakPattern(v) || (extraValCheck != nil && extraValCheck(v))) {
				return "", rpc.Error("BAD_PARAMS", fieldLabel+" 中禁止包含明文密码、私钥或凭据信息")
			}
		}
	}

	if _, err := dec.Token(); !errors.Is(err, io.EOF) {
		return "", rpc.Error("BAD_PARAMS", fieldLabel+" 存在多余的尾部内容")
	}
	return trimmed, nil
}

func validateDbProfileSpecJSON(raw string) (string, error) {
	return validateSpecJSONNoSecrets(raw, '{', "{}", maxDbProfileSpecBytes, "配置方案 specJson")
}

func validSHA256Hex(value string) bool {
	if len(value) != 64 || strings.ToLower(value) != value {
		return false
	}
	_, err := hex.DecodeString(value)
	return err == nil
}

// --- db_profiles ---

// DbProfile stores a reusable database operation profile (import/export/transfer/sync/backup/data_gen/dump_sql).
// Plaintext secrets are strictly forbidden inside SpecJSON.
type DbProfile struct {
	ID           string `json:"id"`
	Kind         string `json:"kind"`
	Name         string `json:"name"`
	Description  string `json:"description"`
	SourceConnID string `json:"sourceConnId,omitempty"`
	TargetConnID string `json:"targetConnId,omitempty"`
	SpecJSON     string `json:"specJson"`
	CreatedAt    string `json:"createdAt"`
	UpdatedAt    string `json:"updatedAt"`
}

const dbProfileColumns = `id, kind, name, description, source_conn_id, target_conn_id, spec_json, created_at, updated_at`

func scanDbProfile(row scanner) (DbProfile, error) {
	var p DbProfile
	var srcConn, dstConn sql.NullString
	err := row.Scan(
		&p.ID, &p.Kind, &p.Name, &p.Description, &srcConn, &dstConn,
		&p.SpecJSON, &p.CreatedAt, &p.UpdatedAt,
	)
	if err != nil {
		return DbProfile{}, err
	}
	if srcConn.Valid {
		p.SourceConnID = srcConn.String
	}
	if dstConn.Valid {
		p.TargetConnID = dstConn.String
	}
	return p, nil
}

// ListDbProfiles lists saved database profiles, optionally filtered by kind.
func (s *Store) ListDbProfiles(ctx context.Context, kind string) ([]DbProfile, error) {
	kind = strings.ToLower(strings.TrimSpace(kind))
	var (
		rows *sql.Rows
		err  error
	)
	if kind != "" {
		if !ValidDbProfileKind(kind) {
			return nil, rpc.Error("BAD_PARAMS", "配置方案类型无效")
		}
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbProfileColumns+` FROM db_profiles WHERE kind=? ORDER BY updated_at DESC, name_key, id`,
			kind)
	} else {
		rows, err = s.DB.QueryContext(ctx,
			`SELECT `+dbProfileColumns+` FROM db_profiles ORDER BY updated_at DESC, name_key, id`)
	}
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbProfile{}
	for rows.Next() {
		p, err := scanDbProfile(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// GetDbProfile returns a single database profile by ID.
func (s *Store) GetDbProfile(ctx context.Context, id string) (DbProfile, error) {
	if !validID(id) {
		return DbProfile{}, rpc.Error("BAD_PARAMS", "配置方案 ID 无效")
	}
	p, err := scanDbProfile(s.DB.QueryRowContext(ctx, `SELECT `+dbProfileColumns+` FROM db_profiles WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbProfile{}, rpc.Error("DB_NOT_FOUND", "配置方案不存在或已删除")
	}
	return p, err
}

// SaveDbProfile creates or updates a database profile while enforcing kind whitelist,
// case-insensitive name uniqueness per kind (DB_PROFILE_CONFLICT), and secret-free SpecJSON.
func (s *Store) SaveDbProfile(ctx context.Context, p DbProfile) (DbProfile, error) {
	if p.ID == "" {
		p.ID = rpc.ID()
	}
	p.Kind = strings.ToLower(strings.TrimSpace(p.Kind))
	p.Name = strings.TrimSpace(p.Name)
	p.Description = strings.TrimSpace(p.Description)
	p.SourceConnID = strings.TrimSpace(p.SourceConnID)
	p.TargetConnID = strings.TrimSpace(p.TargetConnID)

	if !validID(p.ID) {
		return DbProfile{}, rpc.Error("BAD_PARAMS", "配置方案 ID 无效")
	}
	if !ValidDbProfileKind(p.Kind) {
		return DbProfile{}, rpc.Error("BAD_PARAMS", "配置方案类型无效")
	}
	if p.Name == "" || !validText(p.Name, 240, false) {
		return DbProfile{}, rpc.Error("BAD_PARAMS", "配置方案名称无效")
	}
	if !validText(p.Description, 2048, true) {
		return DbProfile{}, rpc.Error("BAD_PARAMS", "配置方案描述无效")
	}
	if p.SourceConnID != "" && !validID(p.SourceConnID) {
		return DbProfile{}, rpc.Error("BAD_PARAMS", "源数据库连接 ID 无效")
	}
	if p.TargetConnID != "" && !validID(p.TargetConnID) {
		return DbProfile{}, rpc.Error("BAD_PARAMS", "目标数据库连接 ID 无效")
	}
	specStr, err := validateDbProfileSpecJSON(p.SpecJSON)
	if err != nil {
		return DbProfile{}, err
	}
	p.SpecJSON = specStr
	nk := nameKey(p.Name)

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbProfile{}, err
	}
	defer tx.Rollback()

	var otherID string
	err = tx.QueryRowContext(ctx,
		`SELECT id FROM db_profiles WHERE kind=? AND name_key=? AND id<>?`,
		p.Kind, nk, p.ID).Scan(&otherID)
	if err == nil {
		return DbProfile{}, rpc.Error("DB_PROFILE_CONFLICT", "同类型下已存在同名的其他配置方案")
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return DbProfile{}, err
	}

	if p.SourceConnID != "" {
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_connections WHERE id=?`, p.SourceConnID).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
			return DbProfile{}, rpc.Error("DB_NOT_FOUND", "指定的源数据库连接不存在")
		} else if err != nil {
			return DbProfile{}, err
		}
	}
	if p.TargetConnID != "" {
		var exists int
		if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_connections WHERE id=?`, p.TargetConnID).Scan(&exists); errors.Is(err, sql.ErrNoRows) {
			return DbProfile{}, rpc.Error("DB_NOT_FOUND", "指定的目标数据库连接不存在")
		} else if err != nil {
			return DbProfile{}, err
		}
	}

	ts := nowUTC()
	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_profiles WHERE id=?`, p.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbProfile{}, err
	}
	if existingCreated != "" {
		p.CreatedAt = existingCreated
	} else {
		p.CreatedAt = ts
	}
	p.UpdatedAt = ts

	result, err := tx.ExecContext(ctx, `INSERT INTO db_profiles
		(id, kind, name, name_key, description, source_conn_id, target_conn_id, spec_json, created_at, updated_at)
		VALUES (?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
			kind=excluded.kind,
			name=excluded.name,
			name_key=excluded.name_key,
			description=excluded.description,
			source_conn_id=excluded.source_conn_id,
			target_conn_id=excluded.target_conn_id,
			spec_json=excluded.spec_json,
			updated_at=excluded.updated_at`,
		p.ID, p.Kind, p.Name, nk, p.Description,
		nullableString(p.SourceConnID), nullableString(p.TargetConnID),
		p.SpecJSON, p.CreatedAt, p.UpdatedAt)
	if err := requireOne(result, err); err != nil {
		return DbProfile{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbProfile{}, err
	}
	return p, nil
}

// DeleteDbProfile deletes a profile by ID and reports whether a row was removed.
func (s *Store) DeleteDbProfile(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "配置方案 ID 无效")
	}
	res, err := s.DB.ExecContext(ctx, `DELETE FROM db_profiles WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}

// --- db_backups ---

// DbBackupRecord stores metadata for a persisted database backup snapshot.
type DbBackupRecord struct {
	ID           string `json:"id"`
	ConnectionID string `json:"connectionId"`
	DatabaseName string `json:"databaseName,omitempty"`
	JobID        string `json:"jobId,omitempty"`
	Format       string `json:"format"`
	StoragePath  string `json:"storagePath"`
	SizeBytes    int64  `json:"sizeBytes"`
	SHA256       string `json:"sha256,omitempty"`
	Comment      string `json:"comment,omitempty"`
	CreatedAt    string `json:"createdAt"`
}

const dbBackupColumns = `id, connection_id, database_name, job_id, format, storage_path, size_bytes, sha256, comment, created_at`

func scanDbBackup(row scanner) (DbBackupRecord, error) {
	var b DbBackupRecord
	err := row.Scan(
		&b.ID, &b.ConnectionID, &b.DatabaseName, &b.JobID, &b.Format,
		&b.StoragePath, &b.SizeBytes, &b.SHA256, &b.Comment, &b.CreatedAt,
	)
	return b, err
}

// ListDbBackups lists backup records optionally filtered by connectionID and/or databaseName.
func (s *Store) ListDbBackups(ctx context.Context, connectionID, databaseName string) ([]DbBackupRecord, error) {
	connectionID = strings.TrimSpace(connectionID)
	databaseName = strings.TrimSpace(databaseName)
	if connectionID != "" && !validID(connectionID) {
		return nil, rpc.Error("BAD_PARAMS", "数据库连接 ID 无效")
	}
	if databaseName != "" && !validText(databaseName, 256, false) {
		return nil, rpc.Error("BAD_PARAMS", "数据库名称无效")
	}

	var q strings.Builder
	q.WriteString(`SELECT ` + dbBackupColumns + ` FROM db_backups WHERE 1=1`)
	args := make([]any, 0, 2)
	if connectionID != "" {
		q.WriteString(` AND connection_id=?`)
		args = append(args, connectionID)
	}
	if databaseName != "" {
		q.WriteString(` AND database_name=?`)
		args = append(args, databaseName)
	}
	q.WriteString(` ORDER BY created_at DESC, rowid DESC, id`)

	rows, err := s.DB.QueryContext(ctx, q.String(), args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DbBackupRecord{}
	for rows.Next() {
		b, err := scanDbBackup(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, b)
	}
	return out, rows.Err()
}

// GetDbBackup returns a single backup record by ID.
func (s *Store) GetDbBackup(ctx context.Context, id string) (DbBackupRecord, error) {
	if !validID(id) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份记录 ID 无效")
	}
	b, err := scanDbBackup(s.DB.QueryRowContext(ctx, `SELECT `+dbBackupColumns+` FROM db_backups WHERE id=?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return DbBackupRecord{}, rpc.Error("DB_NOT_FOUND", "备份记录不存在或已删除")
	}
	return b, err
}

// SaveDbBackup creates or updates a database backup metadata record.
func (s *Store) SaveDbBackup(ctx context.Context, b DbBackupRecord) (DbBackupRecord, error) {
	if b.ID == "" {
		b.ID = rpc.ID()
	}
	b.ConnectionID = strings.TrimSpace(b.ConnectionID)
	b.DatabaseName = strings.TrimSpace(b.DatabaseName)
	b.JobID = strings.TrimSpace(b.JobID)
	b.Format = strings.ToLower(strings.TrimSpace(b.Format))
	b.StoragePath = strings.TrimSpace(b.StoragePath)
	b.SHA256 = strings.ToLower(strings.TrimSpace(b.SHA256))
	b.Comment = strings.TrimSpace(b.Comment)
	b.CreatedAt = strings.TrimSpace(b.CreatedAt)

	if !validID(b.ID) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份记录 ID 无效")
	}
	if !validID(b.ConnectionID) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份记录必须关联有效的数据库连接")
	}
	if !validText(b.DatabaseName, 256, false) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "数据库名称无效")
	}
	if b.JobID != "" && !validID(b.JobID) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "关联任务 ID 无效")
	}
	if !validText(b.Format, 64, false) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份格式标识无效")
	}
	if b.StoragePath == "" || !validText(b.StoragePath, 4096, false) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份存储路径无效")
	}
	if b.SizeBytes < 0 {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份文件大小无效")
	}
	if b.SHA256 != "" && !validSHA256Hex(b.SHA256) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份校验和必须为 64 位十六进制 SHA-256")
	}
	if !validText(b.Comment, 1024, true) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份备注无效")
	}
	if b.CreatedAt != "" && !validText(b.CreatedAt, 64, false) {
		return DbBackupRecord{}, rpc.Error("BAD_PARAMS", "备份创建时间格式无效")
	}

	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return DbBackupRecord{}, err
	}
	defer tx.Rollback()

	var connExists int
	if err := tx.QueryRowContext(ctx, `SELECT 1 FROM db_connections WHERE id=?`, b.ConnectionID).Scan(&connExists); errors.Is(err, sql.ErrNoRows) {
		return DbBackupRecord{}, rpc.Error("DB_NOT_FOUND", "备份关联的数据库连接不存在")
	} else if err != nil {
		return DbBackupRecord{}, err
	}

	var existingCreated string
	err = tx.QueryRowContext(ctx, `SELECT created_at FROM db_backups WHERE id=?`, b.ID).Scan(&existingCreated)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return DbBackupRecord{}, err
	}
	if existingCreated != "" {
		b.CreatedAt = existingCreated
	} else if b.CreatedAt == "" {
		b.CreatedAt = nowUTC()
	}

	result, err := tx.ExecContext(ctx, `INSERT INTO db_backups (`+dbBackupColumns+`)
		VALUES (?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
			connection_id=excluded.connection_id,
			database_name=excluded.database_name,
			job_id=excluded.job_id,
			format=excluded.format,
			storage_path=excluded.storage_path,
			size_bytes=excluded.size_bytes,
			sha256=excluded.sha256,
			comment=excluded.comment`,
		b.ID, b.ConnectionID, b.DatabaseName, b.JobID, b.Format,
		b.StoragePath, b.SizeBytes, b.SHA256, b.Comment, b.CreatedAt)
	if err := requireOne(result, err); err != nil {
		return DbBackupRecord{}, err
	}
	if err := tx.Commit(); err != nil {
		return DbBackupRecord{}, err
	}
	return b, nil
}

// DeleteDbBackup deletes a backup record by ID and reports whether a row was removed.
func (s *Store) DeleteDbBackup(ctx context.Context, id string) (bool, error) {
	if !validID(id) {
		return false, rpc.Error("BAD_PARAMS", "备份记录 ID 无效")
	}
	res, err := s.DB.ExecContext(ctx, `DELETE FROM db_backups WHERE id=?`, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if err != nil {
		return false, err
	}
	return n > 0, nil
}
