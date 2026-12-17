package jobs

import (
	"archive/tar"
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	nb3ManifestName      = "meta.json"
	nb3MaxMetaBytes      = 64 * 1024 * 1024 // 64 MiB upper bound for JSON metadata entries
	nb3MaxTupleBytes     = 64 * 1024 * 1024 // 64 MiB upper bound for a single SQL row tuple
	nb3InsertBatchRows   = 500
	nb3InsertBatchBytes  = 1024 * 1024 // 1 MiB target max multi-row INSERT statement size
	nb3MaxArchiveMembers = 200_000
)

// BackupInspectObject summarizes one archived object inside a backup file (such as Navicat .nb3).
type BackupInspectObject struct {
	Name    string `json:"name"`
	Type    string `json:"type"`
	Rows    *int64 `json:"rows,omitempty"`
	HasData bool   `json:"hasData,omitempty"`
}

// BackupInspectResult mirrors DbBackupInspectFileResult in packages/protocol/index.ts.
type BackupInspectResult struct {
	Format               string                `json:"format"`
	FileName             string                `json:"fileName"`
	SizeBytes            int64                 `json:"sizeBytes"`
	DatabaseType         string                `json:"databaseType,omitempty"`
	CompatibleEngines    []string              `json:"compatibleEngines,omitempty"`
	CompatibleWithTarget *bool                 `json:"compatibleWithTarget,omitempty"`
	SourceDatabase       string                `json:"sourceDatabase,omitempty"`
	SourceSchema         string                `json:"sourceSchema,omitempty"`
	CreatedAt            string                `json:"createdAt,omitempty"`
	Comment              string                `json:"comment,omitempty"`
	Encrypted            bool                  `json:"encrypted,omitempty"`
	MetaVersion          string                `json:"metaVersion,omitempty"`
	ObjectCount          int                   `json:"objectCount,omitempty"`
	TotalRows            int64                 `json:"totalRows,omitempty"`
	Objects              []BackupInspectObject `json:"objects,omitempty"`
	Warnings             []string              `json:"warnings,omitempty"`
}

type nb3Family string

const (
	nb3FamilyMySQL    nb3Family = "mysql"
	nb3FamilyPostgres nb3Family = "postgresql"
	nb3FamilySQLite   nb3Family = "sqlite"
)

func (f nb3Family) compatibleEngines() []string {
	switch f {
	case nb3FamilyMySQL:
		return []string{"mysql", "mariadb", "tidb", "oceanbase_mysql"}
	case nb3FamilyPostgres:
		return []string{"postgresql", "kingbase", "opengauss"}
	case nb3FamilySQLite:
		return []string{"sqlite"}
	default:
		return nil
	}
}

func (f nb3Family) matchesEngine(engine string) bool {
	eng := strings.ToLower(strings.TrimSpace(engine))
	for _, candidate := range f.compatibleEngines() {
		if eng == candidate {
			return true
		}
	}
	return false
}

func (f nb3Family) quoteIdent(ident string) string {
	switch f {
	case nb3FamilyMySQL:
		return "`" + strings.ReplaceAll(ident, "`", "``") + "`"
	default:
		return `"` + strings.ReplaceAll(ident, `"`, `""`) + `"`
	}
}

func parseNB3Family(dbType string) (nb3Family, error) {
	switch strings.ToUpper(strings.TrimSpace(dbType)) {
	case "MYSQL", "MARIADB":
		return nb3FamilyMySQL, nil
	case "PGSQL", "POSTGRESQL", "POSTGRES":
		return nb3FamilyPostgres, nil
	case "SQLITE", "SQLITE3":
		return nb3FamilySQLite, nil
	default:
		return "", rpc.Error("DB_BACKUP_INVALID", fmt.Sprintf("不支持的 Navicat 备份数据库类型：%s", strings.TrimSpace(dbType)))
	}
}

type nb3FlexInt64 struct {
	val int64
	set bool
}

func (n *nb3FlexInt64) UnmarshalJSON(data []byte) error {
	trimmed := bytes.TrimSpace(data)
	if len(trimmed) == 0 || bytes.Equal(trimmed, []byte("null")) {
		return nil
	}
	if trimmed[0] == '"' {
		var s string
		if err := json.Unmarshal(trimmed, &s); err != nil {
			return err
		}
		s = strings.TrimSpace(s)
		if s == "" {
			return nil
		}
		v, err := strconv.ParseInt(s, 10, 64)
		if err != nil {
			return nil
		}
		n.val = v
		n.set = true
		return nil
	}
	var v int64
	if err := json.Unmarshal(trimmed, &v); err != nil {
		return nil
	}
	n.val = v
	n.set = true
	return nil
}

type nb3MemberRef struct {
	Filename string `json:"Filename"`
	Checksum string `json:"Checksum"`
}

type nb3ObjectEntry struct {
	UUID     string       `json:"UUID"`
	Type     string       `json:"Type"`
	Name     string       `json:"Name"`
	Rows     nb3FlexInt64 `json:"Rows"`
	Metadata nb3MemberRef `json:"Metadata"`
}

type nb3Manifest struct {
	MetaVersion     string           `json:"MetaVersion"`
	DatabaseType    string           `json:"DatabaseType"`
	ServiceProvider string           `json:"ServiceProvider"`
	Catalog         string           `json:"Catalog"`
	Schema          string           `json:"Schema"`
	StartTime       string           `json:"StartTime"`
	EndTime         string           `json:"EndTime"`
	Encryption      string           `json:"Encryption"`
	Comment         string           `json:"Comment"`
	Objects         []nb3ObjectEntry `json:"Objects"`
}

type nb3ObjectMeta struct {
	MetaVersion   string         `json:"MetaVersion"`
	Name          string         `json:"Name"`
	Type          string         `json:"Type"`
	DDL           string         `json:"DDL"`
	SubDDL        []string       `json:"SubDDL"`
	AutoIncrement string         `json:"AutoIncrement"`
	Fields        []string       `json:"Fields"`
	TriggerDDL    []string       `json:"TriggerDDL"`
	IndexDDL      []string       `json:"IndexDDL"`
	Data          []nb3MemberRef `json:"Data"`
}

type nb3ArchiveMember struct {
	offset int64
	size   int64
}

type nb3LoadedObject struct {
	entry nb3ObjectEntry
	meta  nb3ObjectMeta
}

// NavicatNB3Archive represents a validated Navicat .nb3 archive with on-disk member offsets
// so row data chunks are streamed on demand rather than buffered in memory.
type NavicatNB3Archive struct {
	filePath  string
	fileSize  int64
	manifest  nb3Manifest
	family    nb3Family
	encrypted bool
	members   map[string]nb3ArchiveMember
	objects   []nb3LoadedObject
}

func normalizeTarMemberName(name string) string {
	cleaned := strings.ReplaceAll(strings.TrimSpace(name), "\\", "/")
	cleaned = path.Clean(cleaned)
	cleaned = strings.TrimPrefix(cleaned, "./")
	cleaned = strings.TrimPrefix(cleaned, "/")
	return cleaned
}

func hasLegacyNavicatExt(filePath string) bool {
	ext := strings.ToLower(filepath.Ext(strings.TrimSpace(filePath)))
	return ext == ".psc" || ext == ".psb"
}

func hasNB3Ext(filePath string) bool {
	return strings.EqualFold(filepath.Ext(strings.TrimSpace(filePath)), ".nb3")
}

// indexNB3TarMembers indexes all regular file entries in a tar archive by normalized name
// and records each entry's byte offset in the underlying file.
func indexNB3TarMembers(f *os.File) (map[string]nb3ArchiveMember, error) {
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	tr := tar.NewReader(f)
	members := make(map[string]nb3ArchiveMember)
	for {
		hdr, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			return nil, err
		}
		if hdr.Typeflag != tar.TypeReg && hdr.Typeflag != tar.TypeRegA && hdr.Typeflag != 0 {
			continue
		}
		if len(members) >= nb3MaxArchiveMembers {
			return nil, rpc.Error("DB_BACKUP_INVALID", "Navicat 备份归档成员数量超出安全上限")
		}
		offset, err := f.Seek(0, io.SeekCurrent)
		if err != nil {
			return nil, err
		}
		norm := normalizeTarMemberName(hdr.Name)
		if norm != "" && norm != "." {
			members[norm] = nb3ArchiveMember{offset: offset, size: hdr.Size}
		}
	}
	return members, nil
}

// IsNavicatNB3File checks whether filePath is a Navicat .nb3 tar archive (or explicitly named .nb3).
// For legacy Navicat 11 .psc/.psb files, it returns a clear DB_BACKUP_LEGACY_PSC error.
func IsNavicatNB3File(filePath string) (bool, error) {
	f, root, _, err := ioengine.OpenLocalFileRoot(filePath)
	if err != nil {
		return false, err
	}
	defer func() {
		_ = f.Close()
		_ = root.Close()
	}()

	// Fast check: tar archives have "ustar" at offset 257 (POSIX ustar / GNU tar) or valid tar headers.
	var probe [512]byte
	n, _ := io.ReadFull(f, probe[:])
	if n >= 16 && bytes.Equal(probe[:16], sqlite3MagicHeader) {
		return false, nil
	}
	if n >= 2 && probe[0] == 0x1F && probe[1] == 0x8B {
		// Whole-file gzip is .sql.gz (not .nb3, which is an outer tar containing gzipped members).
		if hasNB3Ext(filePath) {
			return true, nil
		}
		return false, nil
	}

	// Try indexing tar members when .nb3 extension or POSIX tar magic ("ustar") is present.
	looksLikeTar := n >= 263 && (bytes.Equal(probe[257:262], []byte("ustar")))
	if looksLikeTar || hasNB3Ext(filePath) {
		members, tErr := indexNB3TarMembers(f)
		if tErr == nil {
			if _, ok := members[nb3ManifestName]; ok {
				return true, nil
			}
		}
		if hasNB3Ext(filePath) {
			return true, nil
		}
	}

	if hasLegacyNavicatExt(filePath) {
		return false, rpc.Error("DB_BACKUP_LEGACY_PSC", "暂不支持 Navicat 11 旧版私有二进制 .psc/.psb 备份，请先在 Navicat 中提取为 .sql 或另存为 .nb3")
	}
	return false, nil
}

func readNB3MemberBytes(f *os.File, name string, m nb3ArchiveMember, expectedSHA1 string) ([]byte, error) {
	if m.size < 0 || m.size > nb3MaxMetaBytes {
		return nil, rpc.Error("DB_BACKUP_INVALID", fmt.Sprintf("Navicat 备份成员 %s 大小超出限制", name))
	}
	sr := io.NewSectionReader(f, m.offset, m.size)
	raw := make([]byte, m.size)
	if _, err := io.ReadFull(sr, raw); err != nil {
		return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("读取 Navicat 备份成员 %s 失败", name))
	}
	if exp := strings.TrimSpace(expectedSHA1); exp != "" {
		sum := sha1.Sum(raw)
		if !strings.EqualFold(hex.EncodeToString(sum[:]), exp) {
			return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("Navicat 备份成员 %s SHA-1 校验失败，文件可能已损坏", name))
		}
	}
	return raw, nil
}

func gunzipBounded(name string, raw []byte, maxBytes int64) ([]byte, error) {
	if len(raw) < 2 || raw[0] != 0x1F || raw[1] != 0x8B {
		// Gracefully allow uncompressed JSON/text members if encountered.
		if int64(len(raw)) > maxBytes {
			return nil, rpc.Error("DB_BACKUP_INVALID", fmt.Sprintf("Navicat 备份成员 %s 超出解析体积上限", name))
		}
		return raw, nil
	}
	gz, err := gzip.NewReader(bytes.NewReader(raw))
	if err != nil {
		return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("解压 Navicat 备份成员 %s 失败", name))
	}
	defer gz.Close()
	limited := io.LimitReader(gz, maxBytes+1)
	out, err := io.ReadAll(limited)
	if err != nil {
		return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("解压 Navicat 备份成员 %s 失败", name))
	}
	if int64(len(out)) > maxBytes {
		return nil, rpc.Error("DB_BACKUP_INVALID", fmt.Sprintf("Navicat 备份成员 %s 解压后超出安全上限", name))
	}
	return out, nil
}

// OpenNavicatNB3 parses and validates a Navicat .nb3 archive header and per-object metadata.
// When allowEncryptedPreview is true, encrypted archives return an archive with encrypted=true
// instead of failing immediately (useful for db.backup.inspectFile).
func OpenNavicatNB3(filePath string, allowEncryptedPreview bool) (*NavicatNB3Archive, error) {
	f, root, _, err := ioengine.OpenLocalFileRoot(filePath)
	if err != nil {
		return nil, err
	}
	defer func() {
		_ = f.Close()
		_ = root.Close()
	}()

	var fileSize int64
	if fi, sErr := f.Stat(); sErr == nil {
		fileSize = fi.Size()
	}

	members, err := indexNB3TarMembers(f)
	if err != nil {
		return nil, rpc.Error("DB_BACKUP_INVALID", "所选文件不是有效的 Navicat .nb3 归档（tar 结构解析失败）")
	}
	manifestMember, ok := members[nb3ManifestName]
	if !ok {
		return nil, rpc.Error("DB_BACKUP_INVALID", "所选文件缺少 Navicat 备份索引 meta.json")
	}
	manifestBytes, err := readNB3MemberBytes(f, nb3ManifestName, manifestMember, "")
	if err != nil {
		return nil, err
	}
	manifestBytes = bytes.TrimPrefix(manifestBytes, []byte{0xEF, 0xBB, 0xBF})

	var manifest nb3Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		return nil, rpc.Error("DB_BACKUP_INVALID", "无法解析 Navicat 备份索引 meta.json")
	}

	enc := strings.TrimSpace(manifest.Encryption)
	encrypted := enc != "" && !strings.EqualFold(enc, "none")
	if encrypted && !allowEncryptedPreview {
		return nil, rpc.Error("DB_BACKUP_ENCRYPTED", "暂不支持还原已加密的 Navicat .nb3 备份文件，请在 Navicat 中关闭加密后重新备份或提取 SQL")
	}

	fam, famErr := parseNB3Family(manifest.DatabaseType)
	if famErr != nil {
		if !allowEncryptedPreview {
			return nil, famErr
		}
	}

	arc := &NavicatNB3Archive{
		filePath:  filePath,
		fileSize:  fileSize,
		manifest:  manifest,
		family:    fam,
		encrypted: encrypted,
		members:   members,
	}

	if encrypted {
		// Encrypted members cannot be parsed without Navicat's proprietary cipher; return manifest overview only.
		return arc, nil
	}

	arc.objects = make([]nb3LoadedObject, 0, len(manifest.Objects))
	for _, entry := range manifest.Objects {
		metaName := normalizeTarMemberName(entry.Metadata.Filename)
		if metaName == "" {
			return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("Navicat 备份对象 %s 缺少元数据文件引用", entry.Name))
		}
		metaMember, exists := members[metaName]
		if !exists {
			return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("Navicat 备份归档缺少成员文件 %s", metaName))
		}
		compressed, err := readNB3MemberBytes(f, metaName, metaMember, entry.Metadata.Checksum)
		if err != nil {
			return nil, err
		}
		decoded, err := gunzipBounded(metaName, compressed, nb3MaxMetaBytes)
		if err != nil {
			return nil, err
		}
		decoded = bytes.TrimPrefix(decoded, []byte{0xEF, 0xBB, 0xBF})

		var objMeta nb3ObjectMeta
		if err := json.Unmarshal(decoded, &objMeta); err != nil {
			return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("无法解析 Navicat 对象元数据 %s", metaName))
		}
		if strings.TrimSpace(objMeta.Name) == "" {
			objMeta.Name = entry.Name
		}
		if strings.TrimSpace(objMeta.Type) == "" {
			objMeta.Type = entry.Type
		}
		for _, chunk := range objMeta.Data {
			chunkName := normalizeTarMemberName(chunk.Filename)
			if _, ok := members[chunkName]; !ok {
				return nil, rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("Navicat 备份归档缺少数据分块 %s", chunkName))
			}
		}
		arc.objects = append(arc.objects, nb3LoadedObject{entry: entry, meta: objMeta})
	}

	return arc, nil
}

// CheckTargetEngine verifies whether this .nb3 archive can be restored into targetEngine.
func (a *NavicatNB3Archive) CheckTargetEngine(targetEngine string) error {
	if a.encrypted {
		return rpc.Error("DB_BACKUP_ENCRYPTED", "暂不支持还原已加密的 Navicat .nb3 备份文件")
	}
	if !a.family.matchesEngine(targetEngine) {
		return rpc.Error("DB_BACKUP_ENGINE_MISMATCH", fmt.Sprintf(
			"Navicat 备份来源引擎（%s）与目标数据库连接引擎（%s）不兼容，请切换匹配的数据库连接",
			strings.ToUpper(strings.TrimSpace(a.manifest.DatabaseType)), targetEngine,
		))
	}
	return nil
}

// SourceDatabaseAndSchema extracts source database and schema names following Navicat's convention.
func (a *NavicatNB3Archive) SourceDatabaseAndSchema() (string, string) {
	switch a.family {
	case nb3FamilyMySQL:
		db := strings.TrimSpace(a.manifest.Schema)
		if db == "" {
			db = strings.TrimSpace(a.manifest.Catalog)
		}
		return db, db
	default:
		return strings.TrimSpace(a.manifest.Catalog), strings.TrimSpace(a.manifest.Schema)
	}
}

// CreatedAtISO converts Navicat's Unix-epoch StartTime string (or ISO timestamp) into RFC3339.
func (a *NavicatNB3Archive) CreatedAtISO() string {
	raw := strings.TrimSpace(a.manifest.StartTime)
	if raw == "" {
		raw = strings.TrimSpace(a.manifest.EndTime)
	}
	if raw == "" {
		return ""
	}
	if sec, err := strconv.ParseInt(raw, 10, 64); err == nil && sec > 0 {
		return time.Unix(sec, 0).UTC().Format(time.RFC3339)
	}
	return raw
}

// TotalRows returns the sum of manifest row counts across objects in the archive.
func (a *NavicatNB3Archive) TotalRows() int64 {
	var total int64
	for _, entry := range a.manifest.Objects {
		if entry.Rows.set && entry.Rows.val > 0 {
			total += entry.Rows.val
		}
	}
	return total
}

// InspectResult converts archive metadata into a UI-friendly summary.
func (a *NavicatNB3Archive) InspectResult(targetEngine string) BackupInspectResult {
	srcDB, srcSchema := a.SourceDatabaseAndSchema()
	res := BackupInspectResult{
		Format:            "navicat_nb3",
		FileName:          filepath.Base(a.filePath),
		SizeBytes:         a.fileSize,
		DatabaseType:      strings.ToUpper(strings.TrimSpace(a.manifest.DatabaseType)),
		CompatibleEngines: a.family.compatibleEngines(),
		SourceDatabase:    srcDB,
		SourceSchema:      srcSchema,
		CreatedAt:         a.CreatedAtISO(),
		Comment:           strings.TrimSpace(a.manifest.Comment),
		Encrypted:         a.encrypted,
		MetaVersion:       strings.TrimSpace(a.manifest.MetaVersion),
	}
	if targetEngine != "" && !a.encrypted && a.family != "" {
		compat := a.family.matchesEngine(targetEngine)
		res.CompatibleWithTarget = &compat
		if !compat {
			res.Warnings = append(res.Warnings, fmt.Sprintf(
				"备份来源为 %s，与当前所选目标引擎（%s）不兼容，请切换匹配的连接后再执行还原",
				res.DatabaseType, targetEngine,
			))
		}
	}
	if a.encrypted {
		res.Warnings = append(res.Warnings, "检测到此 Navicat .nb3 归档已启用加密，暂不支持直接还原，请在 Navicat 中关闭加密重新备份或提取 SQL")
	}

	// Build object list from loaded objects (or manifest entries when encrypted).
	if a.encrypted {
		res.ObjectCount = len(a.manifest.Objects)
		for _, entry := range a.manifest.Objects {
			obj := BackupInspectObject{
				Name: entry.Name,
				Type: normalizeNB3ObjectType(entry.Type),
			}
			if entry.Rows.set {
				r := entry.Rows.val
				obj.Rows = &r
				res.TotalRows += r
				obj.HasData = r > 0
			}
			res.Objects = append(res.Objects, obj)
		}
		return res
	}

	res.ObjectCount = len(a.objects)
	res.Objects = make([]BackupInspectObject, 0, len(a.objects))
	for _, lo := range a.objects {
		obj := BackupInspectObject{
			Name:    lo.meta.Name,
			Type:    normalizeNB3ObjectType(lo.meta.Type),
			HasData: len(lo.meta.Data) > 0,
		}
		if lo.entry.Rows.set {
			r := lo.entry.Rows.val
			obj.Rows = &r
			res.TotalRows += r
		}
		res.Objects = append(res.Objects, obj)
	}
	return res
}

// InspectBackupFile inspects any local backup file (.nb3, .sql, .sql.gz, SQLite .db)
// for preview before restoring or extracting SQL.
func InspectBackupFile(filePath, targetEngine string) (BackupInspectResult, error) {
	isNB3, err := IsNavicatNB3File(filePath)
	if err != nil {
		return BackupInspectResult{}, err
	}
	if isNB3 {
		arc, err := OpenNavicatNB3(filePath, true)
		if err != nil {
			return BackupInspectResult{}, err
		}
		return arc.InspectResult(targetEngine), nil
	}

	f, root, _, err := ioengine.OpenLocalFileRoot(filePath)
	if err != nil {
		return BackupInspectResult{}, err
	}
	defer func() {
		_ = f.Close()
		_ = root.Close()
	}()
	var size int64
	if fi, sErr := f.Stat(); sErr == nil {
		size = fi.Size()
	}
	var hdr [16]byte
	n, _ := io.ReadFull(f, hdr[:])
	res := BackupInspectResult{
		Format:    "sql",
		FileName:  filepath.Base(filePath),
		SizeBytes: size,
	}
	if n == len(sqlite3MagicHeader) && bytes.Equal(hdr[:], sqlite3MagicHeader) {
		res.Format = "sqlite_file"
		res.DatabaseType = "SQLITE"
		res.CompatibleEngines = []string{"sqlite"}
		if targetEngine != "" {
			compat := strings.EqualFold(targetEngine, "sqlite")
			res.CompatibleWithTarget = &compat
			if !compat {
				res.Warnings = append(res.Warnings, "SQLite 物理备份文件（.db）仅支持还原到 SQLite 连接")
			}
		}
		return res, nil
	}
	if n >= 2 && hdr[0] == 0x1F && hdr[1] == 0x8B {
		res.Format = "sql_gz"
		return res, nil
	}
	return res, nil
}

func normalizeNB3ObjectType(raw string) string {
	switch strings.ToUpper(strings.ReplaceAll(strings.TrimSpace(raw), "_", " ")) {
	case "TABLE":
		return "Table"
	case "VIEW":
		return "View"
	case "MATERIALIZEDVIEW", "MATERIALIZED VIEW":
		return "MaterializedView"
	case "FUNCTION":
		return "Function"
	case "PROCEDURE":
		return "Procedure"
	case "SEQUENCE":
		return "Sequence"
	case "EVENT":
		return "Event"
	case "TRIGGER":
		return "Trigger"
	case "EXTENSION":
		return "Extension"
	case "TYPE":
		return "Type"
	case "DOMAIN":
		return "Domain"
	default:
		return strings.TrimSpace(raw)
	}
}

func nb3CreationRank(objType string) int {
	switch normalizeNB3ObjectType(objType) {
	case "Extension":
		return 0
	case "Type", "Domain":
		return 1
	case "Sequence":
		return 2
	case "Function", "Procedure":
		return 3
	case "Table":
		return 4
	case "View", "MaterializedView":
		return 5
	case "Trigger":
		return 6
	case "Event":
		return 7
	default:
		return 8
	}
}

func nb3IsRoutineLike(objType string) bool {
	switch normalizeNB3ObjectType(objType) {
	case "Function", "Procedure", "Event", "Trigger":
		return true
	default:
		return false
	}
}

func nb3IsForeignKeyDDL(ddl string) bool {
	up := strings.ToUpper(ddl)
	return strings.Contains(up, "FOREIGN KEY") || strings.Contains(up, " REFERENCES ")
}

// NB3StreamOptions configures how a Navicat .nb3 archive is rendered into SQL statements.
type NB3StreamOptions struct {
	TargetSchema    string   // Optional schema override for PostgreSQL
	FilterObjects   []string // Optional list of object names to include (empty = all)
	DropExisting    bool     // Emit DROP ... IF EXISTS before recreating archived objects
	ForExtractFile  bool     // When true, format MySQL routine/trigger/event bodies with DELIMITER ;;
}

// NB3EmittedStatement represents one SQL statement emitted while streaming an .nb3 archive.
type NB3EmittedStatement struct {
	SQL        string
	ObjectName string
	ObjectType string
	Stage      string
	RowsInStmt int64
	RawForFile string // Optional file-formatted variant (e.g., DELIMITER ;; ... ;; DELIMITER ;)
}

// StreamStatements streams restore SQL statements in dependency-safe order without
// loading row chunks into memory at once. Every data chunk is SHA-1 verified on the fly.
func (a *NavicatNB3Archive) StreamStatements(
	ctx context.Context,
	opts NB3StreamOptions,
	emit func(NB3EmittedStatement) error,
) error {
	if a.encrypted {
		return rpc.Error("DB_BACKUP_ENCRYPTED", "暂不支持还原已加密的 Navicat .nb3 备份文件")
	}

	selected := a.selectObjects(opts.FilterObjects)

	// 1. Session preamble
	switch a.family {
	case nb3FamilyMySQL:
		if err := emit(NB3EmittedStatement{SQL: "SET NAMES utf8mb4", Stage: "preamble"}); err != nil {
			return err
		}
		if err := emit(NB3EmittedStatement{SQL: "SET FOREIGN_KEY_CHECKS = 0", Stage: "preamble"}); err != nil {
			return err
		}
	case nb3FamilyPostgres:
		if err := emit(NB3EmittedStatement{SQL: "SET check_function_bodies = false", Stage: "preamble"}); err != nil {
			return err
		}
		schema := strings.TrimSpace(opts.TargetSchema)
		if schema == "" {
			schema = strings.TrimSpace(a.manifest.Schema)
		}
		if schema != "" {
			escapedLit := strings.ReplaceAll(schema, "'", "''")
			quoted := a.family.quoteIdent(schema)
			ensureSchema := fmt.Sprintf(
				"DO $nb3$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '%s') THEN CREATE SCHEMA %s; END IF; END $nb3$",
				escapedLit, quoted,
			)
			if err := emit(NB3EmittedStatement{SQL: ensureSchema, Stage: "preamble"}); err != nil {
				return err
			}
			searchPath := fmt.Sprintf("SET search_path TO %s, public", quoted)
			if strings.EqualFold(schema, "public") {
				searchPath = `SET search_path TO "public"`
			}
			if err := emit(NB3EmittedStatement{SQL: searchPath, Stage: "preamble"}); err != nil {
				return err
			}
		}
	case nb3FamilySQLite:
		if err := emit(NB3EmittedStatement{SQL: "PRAGMA foreign_keys = OFF", Stage: "preamble"}); err != nil {
			return err
		}
	}

	// 2. Optional DROP phase in reverse creation order
	if opts.DropExisting {
		for i := len(selected) - 1; i >= 0; i-- {
			if err := ctx.Err(); err != nil {
				return err
			}
			if dropSQL, ok := a.buildDropStatement(selected[i]); ok {
				if err := emit(NB3EmittedStatement{
					SQL:        dropSQL,
					ObjectName: selected[i].meta.Name,
					ObjectType: normalizeNB3ObjectType(selected[i].meta.Type),
					Stage:      "drop",
				}); err != nil {
					return err
				}
			}
		}
	}

	// Partition objects: pre-view objects (rank <= Table) vs post-table objects (Views, Triggers, Events).
	var preView, postTable []nb3LoadedObject
	for _, obj := range selected {
		if nb3CreationRank(obj.meta.Type) <= nb3CreationRank("Table") {
			preView = append(preView, obj)
		} else {
			postTable = append(postTable, obj)
		}
	}

	emitDDL := func(obj nb3LoadedObject, rawDDL, stage string) error {
		trimmed := strings.TrimSpace(rawDDL)
		if trimmed == "" {
			return nil
		}
		typ := normalizeNB3ObjectType(obj.meta.Type)
		rawForFile := ""
		if opts.ForExtractFile && a.family == nb3FamilyMySQL && nb3IsRoutineLike(typ) {
			rawForFile = formatMySQLDelimitedDDL(trimmed)
		}
		return emit(NB3EmittedStatement{
			SQL:        strings.TrimSuffix(trimmed, ";"),
			ObjectName: obj.meta.Name,
			ObjectType: typ,
			Stage:      stage,
			RawForFile: rawForFile,
		})
	}

	// 3. Pre-data DDL: Extensions -> Types/Domains -> Sequences -> Functions/Procedures -> Tables
	for _, obj := range preView {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := emitDDL(obj, obj.meta.DDL, "structure"); err != nil {
			return err
		}
	}

	// 4. Streaming batched table row data (SHA-1 verified per chunk)
	hasAnyData := false
	for _, obj := range preView {
		if len(obj.meta.Data) > 0 {
			hasAnyData = true
			break
		}
	}
	if hasAnyData {
		f, root, _, err := ioengine.OpenLocalFileRoot(a.filePath)
		if err != nil {
			return err
		}
		defer func() {
			_ = f.Close()
			_ = root.Close()
		}()
		for _, obj := range preView {
			if len(obj.meta.Data) == 0 {
				continue
			}
			if err := a.streamTableChunks(ctx, f, obj, emit); err != nil {
				return err
			}
		}
	}

	// 5. Post-data indexes, non-FK constraints (all PKs / UNIQUE before any FK), and AutoIncrement
	var deferredFKs []struct {
		obj nb3LoadedObject
		ddl string
	}
	var seqSubDDLs []struct {
		obj nb3LoadedObject
		ddl string
	}
	for _, obj := range preView {
		if err := ctx.Err(); err != nil {
			return err
		}
		typ := normalizeNB3ObjectType(obj.meta.Type)
		for _, idxDDL := range obj.meta.IndexDDL {
			if err := emitDDL(obj, idxDDL, "indexes"); err != nil {
				return err
			}
		}
		for _, subDDL := range obj.meta.SubDDL {
			if strings.TrimSpace(subDDL) == "" {
				continue
			}
			if typ == "Sequence" {
				seqSubDDLs = append(seqSubDDLs, struct {
					obj nb3LoadedObject
					ddl string
				}{obj: obj, ddl: subDDL})
				continue
			}
			if nb3IsForeignKeyDDL(subDDL) {
				deferredFKs = append(deferredFKs, struct {
					obj nb3LoadedObject
					ddl string
				}{obj: obj, ddl: subDDL})
				continue
			}
			if err := emitDDL(obj, subDDL, "constraints"); err != nil {
				return err
			}
		}
		if a.family == nb3FamilyMySQL && typ == "Table" {
			if autoInc := strings.TrimSpace(obj.meta.AutoIncrement); autoInc != "" {
				if n, pErr := strconv.ParseInt(autoInc, 10, 64); pErr == nil && n > 0 {
					stmt := fmt.Sprintf("ALTER TABLE %s AUTO_INCREMENT = %d", a.family.quoteIdent(obj.meta.Name), n)
					if err := emit(NB3EmittedStatement{
						SQL:        stmt,
						ObjectName: obj.meta.Name,
						ObjectType: typ,
						Stage:      "constraints",
					}); err != nil {
						return err
					}
				}
			}
		}
	}

	// 6. Foreign keys (after all primary keys and unique indexes exist)
	for _, item := range deferredFKs {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := emitDDL(item.obj, item.ddl, "foreign_keys"); err != nil {
			return err
		}
	}

	// 7. Sequence state restoration (e.g., PostgreSQL setval)
	for _, item := range seqSubDDLs {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := emitDDL(item.obj, item.ddl, "sequences"); err != nil {
			return err
		}
	}

	// 8. Views, Materialized Views, standalone Triggers, Events
	for _, obj := range postTable {
		if err := ctx.Err(); err != nil {
			return err
		}
		if err := emitDDL(obj, obj.meta.DDL, "post_objects"); err != nil {
			return err
		}
		for _, idxDDL := range obj.meta.IndexDDL {
			if err := emitDDL(obj, idxDDL, "post_objects"); err != nil {
				return err
			}
		}
		for _, subDDL := range obj.meta.SubDDL {
			if err := emitDDL(obj, subDDL, "post_objects"); err != nil {
				return err
			}
		}
	}

	// 9. Table triggers (after all rows are loaded so triggers do not fire on restored rows)
	for _, obj := range preView {
		if err := ctx.Err(); err != nil {
			return err
		}
		for _, trgDDL := range obj.meta.TriggerDDL {
			trimmed := strings.TrimSpace(trgDDL)
			if trimmed == "" {
				continue
			}
			rawForFile := ""
			if opts.ForExtractFile && a.family == nb3FamilyMySQL {
				rawForFile = formatMySQLDelimitedDDL(trimmed)
			}
			if err := emit(NB3EmittedStatement{
				SQL:        strings.TrimSuffix(trimmed, ";"),
				ObjectName: obj.meta.Name,
				ObjectType: "Trigger",
				Stage:      "triggers",
				RawForFile: rawForFile,
			}); err != nil {
				return err
			}
		}
	}

	// 10. Cleanup / restore session guards
	switch a.family {
	case nb3FamilyMySQL:
		if err := emit(NB3EmittedStatement{SQL: "SET FOREIGN_KEY_CHECKS = 1", Stage: "cleanup"}); err != nil {
			return err
		}
	case nb3FamilyPostgres:
		if err := emit(NB3EmittedStatement{SQL: "SET check_function_bodies = true", Stage: "cleanup"}); err != nil {
			return err
		}
	case nb3FamilySQLite:
		if err := emit(NB3EmittedStatement{SQL: "PRAGMA foreign_keys = ON", Stage: "cleanup"}); err != nil {
			return err
		}
	}

	return nil
}

func (a *NavicatNB3Archive) selectObjects(filterObjs []string) []nb3LoadedObject {
	var want map[string]bool
	if len(filterObjs) > 0 {
		want = make(map[string]bool, len(filterObjs))
		for _, name := range filterObjs {
			n := strings.ToLower(stripSQLQuotes(strings.TrimSpace(name)))
			if n != "" {
				want[n] = true
			}
		}
	}
	out := make([]nb3LoadedObject, 0, len(a.objects))
	for _, obj := range a.objects {
		if len(want) > 0 && !want[strings.ToLower(strings.TrimSpace(obj.meta.Name))] {
			continue
		}
		out = append(out, obj)
	}
	sort.SliceStable(out, func(i, j int) bool {
		return nb3CreationRank(out[i].meta.Type) < nb3CreationRank(out[j].meta.Type)
	})
	return out
}

func (a *NavicatNB3Archive) buildDropStatement(obj nb3LoadedObject) (string, bool) {
	// Data-only backups have an empty DDL; never drop the existing table.
	if strings.TrimSpace(obj.meta.DDL) == "" {
		return "", false
	}
	name := a.family.quoteIdent(obj.meta.Name)
	typ := normalizeNB3ObjectType(obj.meta.Type)
	switch typ {
	case "Table":
		if a.family == nb3FamilyPostgres {
			return "DROP TABLE IF EXISTS " + name + " CASCADE", true
		}
		return "DROP TABLE IF EXISTS " + name, true
	case "View":
		if a.family == nb3FamilyPostgres {
			return "DROP VIEW IF EXISTS " + name + " CASCADE", true
		}
		return "DROP VIEW IF EXISTS " + name, true
	case "MaterializedView":
		if a.family == nb3FamilyPostgres {
			return "DROP MATERIALIZED VIEW IF EXISTS " + name + " CASCADE", true
		}
		return "", false
	case "Sequence":
		if a.family == nb3FamilyPostgres {
			return "DROP SEQUENCE IF EXISTS " + name + " CASCADE", true
		}
		return "", false
	case "Function":
		if a.family == nb3FamilyMySQL {
			return "DROP FUNCTION IF EXISTS " + name, true
		}
		return "", false
	case "Procedure":
		if a.family == nb3FamilyMySQL {
			return "DROP PROCEDURE IF EXISTS " + name, true
		}
		return "", false
	case "Event":
		if a.family == nb3FamilyMySQL {
			return "DROP EVENT IF EXISTS " + name, true
		}
		return "", false
	default:
		return "", false
	}
}

func stripNB3IdentQuotes(ident string) string {
	s := strings.TrimSpace(ident)
	if len(s) >= 2 {
		if s[0] == '`' && s[len(s)-1] == '`' {
			return strings.ReplaceAll(s[1:len(s)-1], "``", "`")
		}
		if s[0] == '"' && s[len(s)-1] == '"' {
			return strings.ReplaceAll(s[1:len(s)-1], `""`, `"`)
		}
		if s[0] == '[' && s[len(s)-1] == ']' {
			return strings.ReplaceAll(s[1:len(s)-1], "]]", "]")
		}
	}
	return s
}

func (a *NavicatNB3Archive) buildInsertPrefix(obj nb3LoadedObject) string {
	table := a.family.quoteIdent(obj.meta.Name)
	var b strings.Builder
	b.WriteString("INSERT INTO ")
	b.WriteString(table)
	if len(obj.meta.Fields) > 0 {
		b.WriteString(" (")
		for i, col := range obj.meta.Fields {
			if i > 0 {
				b.WriteString(", ")
			}
			b.WriteString(a.family.quoteIdent(stripNB3IdentQuotes(col)))
		}
		b.WriteByte(')')
	}
	if a.family == nb3FamilyPostgres && strings.Contains(strings.ToUpper(obj.meta.DDL), "GENERATED ALWAYS AS IDENTITY") {
		b.WriteString(" OVERRIDING SYSTEM VALUE")
	}
	b.WriteString(" VALUES\n")
	return b.String()
}

func (a *NavicatNB3Archive) streamTableChunks(
	ctx context.Context,
	f *os.File,
	obj nb3LoadedObject,
	emit func(NB3EmittedStatement) error,
) error {
	prefix := a.buildInsertPrefix(obj)
	var batch strings.Builder
	var batchRows int64

	flush := func() error {
		if batchRows == 0 {
			return nil
		}
		stmt := prefix + batch.String()
		rows := batchRows
		batch.Reset()
		batchRows = 0
		return emit(NB3EmittedStatement{
			SQL:        stmt,
			ObjectName: obj.meta.Name,
			ObjectType: "Table",
			Stage:      "data",
			RowsInStmt: rows,
		})
	}

	for _, chunkRef := range obj.meta.Data {
		if err := ctx.Err(); err != nil {
			return err
		}
		chunkName := normalizeTarMemberName(chunkRef.Filename)
		member, ok := a.members[chunkName]
		if !ok {
			return rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("Navicat 备份缺少数据分块 %s", chunkName))
		}

		sr := io.NewSectionReader(f, member.offset, member.size)
		hasher := sha1.New()
		tee := io.TeeReader(sr, hasher)
		br := bufio.NewReaderSize(tee, ioengine.StreamBufSize)

		var dataReader io.Reader = br
		var gz *gzip.Reader
		if magic, pErr := br.Peek(2); pErr == nil && len(magic) == 2 && magic[0] == 0x1F && magic[1] == 0x8B {
			var gErr error
			gz, gErr = gzip.NewReader(br)
			if gErr != nil {
				return rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("解压 Navicat 数据分块 %s 失败", chunkName))
			}
			dataReader = gz
		}

		scanner := newNB3TupleScanner(dataReader, a.family)
		for {
			if err := ctx.Err(); err != nil {
				if gz != nil {
					_ = gz.Close()
				}
				return err
			}
			tuple, tErr := scanner.NextTuple()
			if errors.Is(tErr, io.EOF) {
				break
			}
			if tErr != nil {
				if gz != nil {
					_ = gz.Close()
				}
				return tErr
			}
			if batchRows > 0 && (batchRows >= nb3InsertBatchRows || batch.Len()+len(tuple)+2 > nb3InsertBatchBytes) {
				if err := flush(); err != nil {
					if gz != nil {
						_ = gz.Close()
					}
					return err
				}
			}
			if batchRows > 0 {
				batch.WriteString(",\n")
			}
			batch.WriteString(tuple)
			batchRows++
		}
		if gz != nil {
			_ = gz.Close()
		}
		// Drain any unread trailing bytes from SectionReader so SHA-1 covers exact stored member bytes.
		_, _ = io.Copy(io.Discard, br)
		if exp := strings.TrimSpace(chunkRef.Checksum); exp != "" {
			if !strings.EqualFold(hex.EncodeToString(hasher.Sum(nil)), exp) {
				return rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("Navicat 数据分块 %s SHA-1 校验失败，归档已损坏", chunkName))
			}
		}
	}

	return flush()
}

func formatMySQLDelimitedDDL(ddl string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(ddl), "; \t\r\n")
	if !strings.Contains(trimmed, ";") {
		return trimmed + ";"
	}
	return "DELIMITER ;;\n" + trimmed + ";;\nDELIMITER ;"
}

// nb3TupleScanner streams complete SQL value tuples `(...)` from a Navicat .nb3 data chunk.
// It tracks SQL string quoting (single/double quotes, doubled quotes '', MySQL backslash escapes,
// and PostgreSQL E'...' escape strings) across streaming reads so delimiters inside string literals
// never corrupt tuple boundaries.
type nb3TupleScanner struct {
	r                *bufio.Reader
	family           nb3Family
	buf              []byte
	depth            int
	quote            byte
	backslashEscapes bool
	escaped          bool
	pendingQuote     bool // saw a closing quote candidate; check next byte for doubled quote
	prevByte         byte
	prevPrevByte     byte
	eof              bool
}

func newNB3TupleScanner(r io.Reader, family nb3Family) *nb3TupleScanner {
	return &nb3TupleScanner{
		r:      bufio.NewReaderSize(r, ioengine.StreamBufSize),
		family: family,
	}
}

func nb3IsIdentByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_' || b == '$' || b >= 0x80
}

func (s *nb3TupleScanner) NextTuple() (string, error) {
	s.buf = s.buf[:0]
	for {
		b, err := s.r.ReadByte()
		if errors.Is(err, io.EOF) {
			s.eof = true
			if s.pendingQuote {
				s.pendingQuote = false
				s.quote = 0
				s.backslashEscapes = false
			}
			if s.depth > 0 || s.quote != 0 {
				return "", rpc.Error("DB_BACKUP_CORRUPTED", "Navicat 数据分块存在未闭合的行元组")
			}
			return "", io.EOF
		}
		if err != nil {
			return "", rpc.Error("DB_BACKUP_CORRUPTED", "读取 Navicat 数据分块失败")
		}

		// Handle pending doubled-quote check from previous byte.
		if s.pendingQuote {
			if b == s.quote {
				// Doubled quote ('' or ""): stay inside string with original backslashEscapes mode!
				s.pendingQuote = false
				if err := s.appendByte(b); err != nil {
					return "", err
				}
				s.prevPrevByte, s.prevByte = s.prevByte, b
				continue
			}
			// Previous quote actually closed the string; fall through to process `b` outside quote.
			s.pendingQuote = false
			s.quote = 0
			s.backslashEscapes = false
		}

		if s.quote != 0 {
			if err := s.appendByte(b); err != nil {
				return "", err
			}
			if s.escaped {
				s.escaped = false
			} else if s.backslashEscapes && b == '\\' {
				s.escaped = true
			} else if b == s.quote {
				s.pendingQuote = true
			}
			s.prevPrevByte, s.prevByte = s.prevByte, b
			continue
		}

		if s.depth == 0 {
			switch b {
			case '(':
				s.depth = 1
				s.buf = append(s.buf[:0], '(')
			case ',', 0x1E, ' ', '\t', '\r', '\n':
				// Tuple separators (\x1e\n, commas, whitespace)
			default:
				return "", rpc.Error("DB_BACKUP_CORRUPTED", fmt.Sprintf("Navicat 数据分块出现意外字符 0x%02X", b))
			}
			s.prevPrevByte, s.prevByte = s.prevByte, b
			continue
		}

		if err := s.appendByte(b); err != nil {
			return "", err
		}
		switch b {
		case '\'', '"':
			s.quote = b
			if s.family == nb3FamilyMySQL {
				s.backslashEscapes = true
			} else if s.family == nb3FamilyPostgres && b == '\'' && (s.prevByte == 'E' || s.prevByte == 'e') && !nb3IsIdentByte(s.prevPrevByte) {
				s.backslashEscapes = true
			} else {
				s.backslashEscapes = false
			}
		case '(':
			s.depth++
		case ')':
			s.depth--
			if s.depth == 0 {
				s.prevPrevByte, s.prevByte = s.prevByte, b
				return string(s.buf), nil
			}
		}
		s.prevPrevByte, s.prevByte = s.prevByte, b
	}
}

func (s *nb3TupleScanner) appendByte(b byte) error {
	if len(s.buf) >= nb3MaxTupleBytes {
		return rpc.Error("DB_BACKUP_INVALID", "Navicat 数据分块单行元组体积超出 64 MiB 安全上限")
	}
	s.buf = append(s.buf, b)
	return nil
}

// executeRestoreNavicatNB3 streams and executes a Navicat .nb3 archive directly against conn.
func (m *Manager) executeRestoreNavicatNB3(
	ctx context.Context,
	rj *runningJob,
	job state.DbJob,
	spec JobSpec,
	sourcePath string,
	filterObjs []string,
	dropExisting bool,
) (map[string]any, int, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在校验 Navicat .nb3 备份归档与元数据...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	arc, err := OpenNavicatNB3(sourcePath, false)
	if err != nil {
		return nil, 0, err
	}

	connID := m.writeTargetConnID(spec)
	cfg, err := m.resolve(ctx, connID, spec.DatabaseName, spec.SchemaName, false)
	if err != nil {
		return nil, 0, err
	}
	if cfg.ReadOnly {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行还原任务")
	}
	if err := arc.CheckTargetEngine(cfg.Engine); err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, err
	}

	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, err
	}
	defer conn.Close()
	rj.setConn(conn)
	defer rj.setConn(nil)

	continueOnError := spec.ContinueOnError || (spec.RestoreOptions != nil && spec.RestoreOptions.ContinueOnError)
	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "restoring", "正在流式还原 Navicat .nb3 备份...", 12); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	srcDB, srcSchema := arc.SourceDatabaseAndSchema()
	m.appendLog(job.ID, "info", fmt.Sprintf(
		"开始还原 Navicat .nb3 备份 %s（来源：%s %s/%s，目标引擎：%s，对象数：%d，覆盖已有对象：%v）",
		filepath.Base(sourcePath), arc.manifest.DatabaseType, srcDB, srcSchema, cfg.Engine, len(arc.objects), dropExisting,
	))

	// Guarantee session safety guards are restored on exit even if an error aborts mid-restore.
	defer func() {
		bgCtx, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		switch arc.family {
		case nb3FamilyMySQL:
			_, _, _ = conn.Exec(bgCtx, "SET FOREIGN_KEY_CHECKS = 1")
		case nb3FamilySQLite:
			_, _, _ = conn.Exec(bgCtx, "PRAGMA foreign_keys = ON")
		case nb3FamilyPostgres:
			_, _, _ = conn.Exec(bgCtx, "SET check_function_bodies = true")
		}
	}()

	var (
		executed      int64
		succeeded     int64
		failed        int64
		totalAffected int64
		restoredRows  int64
		lastProgress  = time.Now()
	)

	streamErr := arc.StreamStatements(ctx, NB3StreamOptions{
		TargetSchema:   spec.SchemaName,
		FilterObjects:  filterObjs,
		DropExisting:   dropExisting,
		ForExtractFile: false,
	}, func(stmt NB3EmittedStatement) error {
		executed++
		aff, execErr := execAnyStatement(ctx, conn, stmt.SQL)
		if execErr != nil {
			failed++
			objHint := ""
			if stmt.ObjectName != "" {
				objHint = fmt.Sprintf("（对象 %s）", stmt.ObjectName)
			}
			safeErr := sqlutil.RedactSQL(execErr.Error())
			m.appendLog(job.ID, "error", fmt.Sprintf("还原第 %d 句%s失败：%s", executed, objHint, safeErr))
			if !continueOnError {
				return rpc.Error("DB_QUERY_FAILED", safeErr)
			}
		} else {
			succeeded++
			totalAffected += aff
			restoredRows += stmt.RowsInStmt
		}

		if time.Since(lastProgress) >= 250*time.Millisecond {
			lastProgress = time.Now()
			pct := nb3StagePercent(stmt.Stage)
			msg := fmt.Sprintf("正在还原 Navicat 备份（已执行 %d 句，写入约 %d 行，失败 %d）", executed, restoredRows, failed)
			if stmt.ObjectName != "" {
				msg = fmt.Sprintf("正在还原对象 %s（已执行 %d 句，写入约 %d 行）", stmt.ObjectName, executed, restoredRows)
			}
			if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "restoring", msg, pct); ok {
				ex := executed
				m.emitProgress(updated, &ex, nil, nil, nil)
			}
		}
		return nil
	})

	summary := map[string]any{
		"mode":         "execute",
		"format":       "navicat_nb3",
		"sourceName":   filepath.Base(sourcePath),
		"databaseType": arc.manifest.DatabaseType,
		"objects":      len(arc.objects),
		"executed":     executed,
		"succeeded":    succeeded,
		"failed":       failed,
		"restoredRows": restoredRows,
		"affectedRows": totalAffected,
	}
	if streamErr != nil {
		return summary, int(failed), streamErr
	}

	m.appendLog(job.ID, "info", fmt.Sprintf(
		"Navicat .nb3 还原完成：执行 %d 句，成功 %d，失败 %d，写入约 %d 行",
		executed, succeeded, failed, restoredRows,
	))
	return summary, int(failed), nil
}

// executeExtractNavicatNB3 streams SQL extracted from a Navicat .nb3 archive to spec.OutputToken.
func (m *Manager) executeExtractNavicatNB3(
	ctx context.Context,
	job state.DbJob,
	spec JobSpec,
	sourcePath string,
	filterObjs []string,
	dropExisting bool,
) (map[string]any, error) {
	if strings.TrimSpace(spec.OutputToken) == "" {
		return nil, rpc.Error("BAD_PARAMS", "extract_sql 提取模式需要指定输出 SQL 文件路径（outputToken）")
	}
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在校验 Navicat .nb3 备份并准备提取 SQL...", 5); !ok {
		return nil, errors.New("无法更新任务状态")
	}

	arc, err := OpenNavicatNB3(sourcePath, false)
	if err != nil {
		return nil, err
	}

	destPath := strings.TrimSpace(spec.OutputToken)
	if fi, sErr := os.Stat(destPath); sErr == nil && fi.IsDir() {
		destPath = filepath.Join(destPath, fmt.Sprintf("navicat-extracted-%s.sql", time.Now().UTC().Format("20060102-150405")))
	}
	dir := filepath.Dir(destPath)
	tmp, err := os.CreateTemp(dir, ".rd-nb3-extract-*.sql.tmp")
	if err != nil {
		return nil, rpc.Error("DB_EXPORT_FAILED", "无法创建提取 SQL 临时文件")
	}
	tmpPath := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()
	_ = tmp.Chmod(0600)

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "extracting", "正在从 Navicat .nb3 备份流式提取 SQL...", 15); !ok {
		_ = tmp.Close()
		return nil, errors.New("无法更新任务状态")
	}

	bw := bufio.NewWriterSize(tmp, ioengine.StreamBufSize)
	srcDB, srcSchema := arc.SourceDatabaseAndSchema()
	_, _ = fmt.Fprintf(bw, "-- RelayDock Extracted SQL from Navicat .nb3 (%s)\n-- Source: %s %s/%s\n-- Generated: %s\n\n",
		filepath.Base(sourcePath), arc.manifest.DatabaseType, srcDB, srcSchema, time.Now().UTC().Format(time.RFC3339))

	var (
		extracted    int64
		extractedRow int64
		lastProgress = time.Now()
	)
	streamErr := arc.StreamStatements(ctx, NB3StreamOptions{
		TargetSchema:   spec.SchemaName,
		FilterObjects:  filterObjs,
		DropExisting:   dropExisting,
		ForExtractFile: true,
	}, func(stmt NB3EmittedStatement) error {
		text := stmt.RawForFile
		if text == "" {
			text = strings.TrimSpace(stmt.SQL)
			if !strings.HasSuffix(text, ";") {
				text += ";"
			}
		}
		if _, wErr := bw.WriteString(text + "\n\n"); wErr != nil {
			return wErr
		}
		extracted++
		extractedRow += stmt.RowsInStmt
		if time.Since(lastProgress) >= 250*time.Millisecond {
			lastProgress = time.Now()
			if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "extracting",
				fmt.Sprintf("已从 Navicat 备份提取 %d 句 SQL（约 %d 行）", extracted, extractedRow), nb3StagePercent(stmt.Stage)); ok {
				ex := extracted
				m.emitProgress(updated, &ex, nil, nil, nil)
			}
		}
		return nil
	})
	if streamErr != nil {
		_ = tmp.Close()
		return nil, streamErr
	}
	if err := bw.Flush(); err != nil {
		_ = tmp.Close()
		return nil, rpc.Error("DB_EXPORT_FAILED", "刷新提取 SQL 缓冲区失败")
	}
	if err := tmp.Close(); err != nil {
		return nil, rpc.Error("DB_EXPORT_FAILED", "关闭提取 SQL 文件失败")
	}
	digest, totalBytes, err := hashLocalFile(tmpPath)
	if err != nil {
		return nil, err
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return nil, rpc.Error("DB_EXPORT_FAILED", "保存提取 SQL 文件失败")
	}
	keep = true

	m.appendLog(job.ID, "info", fmt.Sprintf("Navicat .nb3 SQL 提取完成：提取 %d 句（约 %d 行），输出 %s（%d 字节）", extracted, extractedRow, filepath.Base(destPath), totalBytes))
	return map[string]any{
		"mode":       "extract_sql",
		"format":     "navicat_nb3",
		"sourceName": filepath.Base(sourcePath),
		"outputName": filepath.Base(destPath),
		"extracted":  extracted,
		"rows":       extractedRow,
		"bytes":      totalBytes,
		"sha256":     digest,
	}, nil
}

func nb3StagePercent(stage string) float64 {
	switch stage {
	case "preamble":
		return 15
	case "drop":
		return 22
	case "structure":
		return 35
	case "data":
		return 65
	case "indexes", "constraints":
		return 80
	case "foreign_keys", "sequences":
		return 88
	case "post_objects", "triggers":
		return 94
	case "cleanup":
		return 98
	default:
		return 50
	}
}
