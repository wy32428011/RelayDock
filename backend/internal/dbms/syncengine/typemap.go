package syncengine

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
)

var reTypeSize = regexp.MustCompile(`\(\s*(\d+)(?:\s*,\s*(\d+))?\s*\)`)

// CanonicalType returns the normalized DbCanonicalType for a column definition.
func CanonicalType(col driver.ColumnDef) string {
	if strings.TrimSpace(col.CanonicalType) != "" && col.CanonicalType != "unknown" {
		return strings.ToLower(strings.TrimSpace(col.CanonicalType))
	}
	return driver.MapCanonicalTypeCommon(col.Type)
}

// ParseTypeDimensions extracts (length/precision, scale) from a SQL column type string or ColumnDef fields.
func ParseTypeDimensions(col driver.ColumnDef) (int, int) {
	if col.Precision != nil && *col.Precision > 0 {
		sc := 0
		if col.Scale != nil {
			sc = *col.Scale
		}
		return *col.Precision, sc
	}
	if col.Length != nil && *col.Length > 0 {
		return *col.Length, 0
	}
	m := reTypeSize.FindStringSubmatch(col.Type)
	if len(m) >= 2 {
		p, _ := strconv.Atoi(m[1])
		s := 0
		if len(m) >= 3 && m[2] != "" {
			s, _ = strconv.Atoi(m[2])
		}
		return p, s
	}
	return 0, 0
}

// MapColumnTypeForTarget maps a column from any source engine to an idiomatic target engine SQL type,
// honoring user-specified typeOverrides (matched by exact source DB type, base type, or canonical type).
func MapColumnTypeForTarget(sourceEngine, targetEngine string, col driver.ColumnDef, overrides map[string]string) string {
	srcEng := strings.ToLower(strings.TrimSpace(sourceEngine))
	tgtEng := strings.ToLower(strings.TrimSpace(targetEngine))
	canon := CanonicalType(col)

	if len(overrides) > 0 {
		rawType := strings.TrimSpace(col.Type)
		baseType := rawType
		if idx := strings.IndexByte(baseType, '('); idx >= 0 {
			baseType = strings.TrimSpace(baseType[:idx])
		}
		for k, v := range overrides {
			v = strings.TrimSpace(v)
			if v == "" {
				continue
			}
			if strings.EqualFold(k, rawType) || strings.EqualFold(k, baseType) || strings.EqualFold(k, canon) || strings.EqualFold(k, col.Name) {
				return v
			}
		}
	}

	// Same dialect family -> preserve original type verbatim when non-empty.
	if sameDialectFamily(srcEng, tgtEng) && strings.TrimSpace(col.Type) != "" {
		return strings.TrimSpace(col.Type)
	}

	dim1, dim2 := ParseTypeDimensions(col)
	rawLower := strings.ToLower(strings.TrimSpace(col.Type))

	switch driver.BaseSQLFamily(tgtEng) {
	case "sqlite":
		switch canon {
		case "int", "uint", "bool":
			return "INTEGER"
		case "float", "decimal":
			return "REAL"
		case "binary":
			return "BLOB"
		default:
			return "TEXT"
		}

	case "mysql", "mariadb":
		switch canon {
		case "bool":
			return "TINYINT(1)"
		case "int":
			if strings.Contains(rawLower, "small") {
				return "SMALLINT"
			}
			if strings.Contains(rawLower, "tiny") {
				return "TINYINT"
			}
			if strings.Contains(rawLower, "big") {
				return "BIGINT"
			}
			return "BIGINT"
		case "uint":
			return "BIGINT UNSIGNED"
		case "decimal":
			if dim1 > 0 {
				if dim2 > 0 {
					return fmt.Sprintf("DECIMAL(%d,%d)", min(dim1, 65), min(dim2, 30))
				}
				return fmt.Sprintf("DECIMAL(%d,0)", min(dim1, 65))
			}
			return "DECIMAL(18,4)"
		case "float":
			return "DOUBLE"
		case "string":
			if dim1 > 0 && dim1 <= 16383 {
				return fmt.Sprintf("VARCHAR(%d)", dim1)
			}
			return "VARCHAR(255)"
		case "text":
			return "LONGTEXT"
		case "binary":
			return "LONGBLOB"
		case "date":
			return "DATE"
		case "time":
			return "TIME"
		case "datetime":
			return "DATETIME"
		case "timestamp":
			return "TIMESTAMP"
		case "json", "document", "array":
			if tgtEng == "mariadb" {
				return "LONGTEXT"
			}
			return "JSON"
		case "uuid":
			return "CHAR(36)"
		default:
			return "TEXT"
		}

	case "postgresql":
		switch canon {
		case "bool":
			return "BOOLEAN"
		case "int":
			if strings.Contains(rawLower, "small") || strings.Contains(rawLower, "tiny") {
				return "SMALLINT"
			}
			if strings.Contains(rawLower, "big") {
				return "BIGINT"
			}
			return "BIGINT"
		case "uint":
			return "NUMERIC(20,0)"
		case "decimal":
			if dim1 > 0 {
				return fmt.Sprintf("NUMERIC(%d,%d)", dim1, dim2)
			}
			return "NUMERIC(18,4)"
		case "float":
			return "DOUBLE PRECISION"
		case "string":
			if dim1 > 0 && dim1 <= 10485760 {
				return fmt.Sprintf("VARCHAR(%d)", dim1)
			}
			return "VARCHAR(255)"
		case "text":
			return "TEXT"
		case "binary":
			return "BYTEA"
		case "date":
			return "DATE"
		case "time":
			return "TIME"
		case "datetime":
			return "TIMESTAMP"
		case "timestamp":
			return "TIMESTAMPTZ"
		case "json", "document", "array":
			return "JSONB"
		case "uuid":
			return "UUID"
		default:
			return "TEXT"
		}

	case "mssql":
		switch canon {
		case "bool":
			return "BIT"
		case "int", "uint":
			return "BIGINT"
		case "decimal":
			if dim1 > 0 {
				return fmt.Sprintf("DECIMAL(%d,%d)", min(dim1, 38), min(dim2, 38))
			}
			return "DECIMAL(18,4)"
		case "float":
			return "FLOAT"
		case "string":
			if dim1 > 0 && dim1 <= 4000 {
				return fmt.Sprintf("NVARCHAR(%d)", dim1)
			}
			return "NVARCHAR(255)"
		case "text", "json", "document", "array":
			return "NVARCHAR(MAX)"
		case "binary":
			return "VARBINARY(MAX)"
		case "date":
			return "DATE"
		case "time":
			return "TIME"
		case "datetime", "timestamp":
			return "DATETIME2"
		case "uuid":
			return "UNIQUEIDENTIFIER"
		default:
			return "NVARCHAR(MAX)"
		}

	case "oracle", "dm":
		switch canon {
		case "bool":
			return "NUMBER(1)"
		case "int", "uint":
			return "NUMBER(19)"
		case "decimal":
			if dim1 > 0 {
				return fmt.Sprintf("NUMBER(%d,%d)", min(dim1, 38), min(dim2, 38))
			}
			return "NUMBER(18,4)"
		case "float":
			return "BINARY_DOUBLE"
		case "string":
			if dim1 > 0 && dim1 <= 4000 {
				return fmt.Sprintf("VARCHAR2(%d CHAR)", dim1)
			}
			return "VARCHAR2(255 CHAR)"
		case "text", "json", "document", "array":
			return "CLOB"
		case "binary":
			return "BLOB"
		case "date", "datetime":
			return "DATE"
		case "time", "timestamp":
			return "TIMESTAMP"
		case "uuid":
			return "VARCHAR2(36)"
		default:
			return "CLOB"
		}

	case "clickhouse":
		switch canon {
		case "bool":
			return "Bool"
		case "uint":
			return "UInt64"
		case "int":
			return "Int64"
		case "decimal":
			if dim1 > 0 {
				return fmt.Sprintf("Decimal(%d,%d)", min(dim1, 38), min(dim2, 38))
			}
			return "Decimal(18,4)"
		case "float":
			return "Float64"
		case "date":
			return "Date"
		case "datetime", "timestamp", "time":
			return "DateTime"
		case "uuid":
			return "UUID"
		default:
			return "String"
		}

	default:
		if strings.TrimSpace(col.Type) != "" {
			return strings.TrimSpace(col.Type)
		}
		return "TEXT"
	}
}

// MapTableForTarget translates a source TableInspect into a target-dialect TableInspect.
func MapTableForTarget(sourceEngine, targetEngine string, src driver.TableInspect, targetDB, targetSchema string, overrides map[string]string) driver.TableInspect {
	sameFamily := sameDialectFamily(sourceEngine, targetEngine)
	out := src
	out.Database = targetDB
	out.Schema = targetSchema
	if !sameFamily {
		out.StorageEngine = ""
		out.Charset = ""
		out.Collation = ""
		out.AutoIncrement = nil
		out.Triggers = nil // triggers are dialect-specific; do not blindly port cross-engine
	}
	cols := make([]driver.ColumnDef, len(src.Columns))
	for i, c := range src.Columns {
		mapped := c
		mapped.Type = MapColumnTypeForTarget(sourceEngine, targetEngine, c, overrides)
		mapped.CanonicalType = CanonicalType(c)
		if !sameFamily {
			mapped.Charset = ""
			mapped.Collation = ""
			mapped.OnUpdate = ""
			mapped.Zerofill = false
			if targetEngine != "mysql" && targetEngine != "mariadb" {
				mapped.Unsigned = false
			}
			if mapped.DefaultValue != nil {
				normDef := normalizeCrossEngineDefault(targetEngine, *mapped.DefaultValue, mapped.DefaultIsExpr)
				mapped.DefaultValue = &normDef
			}
		}
		cols[i] = mapped
	}
	out.Columns = cols
	if len(src.ForeignKeys) > 0 {
		fks := make([]driver.ForeignKeyDef, len(src.ForeignKeys))
		for i, fk := range src.ForeignKeys {
			cp := fk
			cp.RefDatabase = targetDB
			cp.RefSchema = targetSchema
			fks[i] = cp
		}
		out.ForeignKeys = fks
	}
	return out
}

func normalizeCrossEngineDefault(targetEngine, val string, isExpr bool) string {
	trimmed := strings.TrimSpace(val)
	up := strings.ToUpper(trimmed)
	if up == "CURRENT_TIMESTAMP" || up == "CURRENT_TIMESTAMP()" || up == "NOW()" || up == "GETDATE()" || up == "SYSTIMESTAMP" {
		switch strings.ToLower(targetEngine) {
		case "mssql":
			return "GETDATE()"
		case "oracle":
			return "CURRENT_TIMESTAMP"
		default:
			return "CURRENT_TIMESTAMP"
		}
	}
	if isExpr {
		return trimmed
	}
	return val
}

func sameDialectFamily(a, b string) bool {
	na := strings.ToLower(strings.TrimSpace(a))
	nb := strings.ToLower(strings.TrimSpace(b))
	if na == nb {
		return true
	}
	return (na == "mysql" && nb == "mariadb") || (na == "mariadb" && nb == "mysql")
}

// IsTypeNarrowing reports whether changing a column from oldCol to newCol risks data truncation,
// precision loss, or constraint failure (e.g. BIGINT -> INT, VARCHAR(255) -> VARCHAR(32), TEXT -> VARCHAR,
// nullable -> NOT NULL without default, incompatible canonical family change).
func IsTypeNarrowing(oldCol, newCol driver.ColumnDef) bool {
	// Tightening NULL -> NOT NULL without a default can fail or drop rows.
	if oldCol.Nullable && !newCol.Nullable && (newCol.DefaultValue == nil || strings.TrimSpace(*newCol.DefaultValue) == "") {
		return true
	}

	oldCanon := CanonicalType(oldCol)
	newCanon := CanonicalType(newCol)
	oldRank := typeWidthRank(oldCol.Type, oldCanon)
	newRank := typeWidthRank(newCol.Type, newCanon)

	// Family changes (e.g. text/string -> int/date, float/decimal -> int) are potentially destructive.
	if oldCanon != newCanon {
		// Safe widenings: int/uint -> decimal/float/string/text, float -> string/text, string -> text, date -> datetime/timestamp
		if isSafeCanonicalWidening(oldCanon, newCanon) {
			return false
		}
		return true
	}

	if oldRank > 0 && newRank > 0 && newRank < oldRank {
		return true
	}

	oldD1, oldD2 := ParseTypeDimensions(oldCol)
	newD1, newD2 := ParseTypeDimensions(newCol)
	if oldD1 > 0 && newD1 > 0 && newD1 < oldD1 {
		return true
	}
	if oldD2 > 0 && newD2 >= 0 && newD2 < oldD2 {
		return true
	}
	// Dropping from unbounded text/blob to bounded length string/binary
	if (oldCanon == "string" || oldCanon == "binary") && oldD1 == 0 && newD1 > 0 {
		return true
	}
	return false
}

func isSafeCanonicalWidening(oldCanon, newCanon string) bool {
	switch oldCanon {
	case "bool":
		return newCanon == "int" || newCanon == "uint" || newCanon == "string" || newCanon == "text"
	case "int", "uint":
		return newCanon == "decimal" || newCanon == "float" || newCanon == "string" || newCanon == "text"
	case "decimal", "float":
		return newCanon == "string" || newCanon == "text"
	case "string":
		return newCanon == "text"
	case "date":
		return newCanon == "datetime" || newCanon == "timestamp" || newCanon == "string" || newCanon == "text"
	case "time":
		return newCanon == "string" || newCanon == "text"
	case "datetime", "timestamp", "uuid", "json", "enum":
		return newCanon == "string" || newCanon == "text"
	default:
		return false
	}
}

func typeWidthRank(rawType, canon string) int {
	t := strings.ToLower(strings.TrimSpace(rawType))
	if idx := strings.IndexByte(t, '('); idx >= 0 {
		t = strings.TrimSpace(t[:idx])
	}
	switch canon {
	case "int", "uint":
		switch {
		case strings.Contains(t, "tinyint"):
			return 1
		case strings.Contains(t, "smallint") || t == "int2":
			return 2
		case strings.Contains(t, "mediumint"):
			return 3
		case t == "int" || t == "integer" || t == "int4" || t == "serial":
			return 4
		case strings.Contains(t, "bigint") || t == "int8" || t == "bigserial":
			return 5
		}
	case "float":
		if strings.Contains(t, "double") || t == "float8" || t == "binary_double" {
			return 2
		}
		return 1
	case "text":
		switch {
		case strings.Contains(t, "tinytext"):
			return 1
		case t == "text":
			return 2
		case strings.Contains(t, "mediumtext"):
			return 3
		case strings.Contains(t, "longtext") || strings.Contains(t, "clob"):
			return 4
		}
	case "binary":
		switch {
		case strings.Contains(t, "tinyblob"):
			return 1
		case t == "blob" || t == "bytea":
			return 2
		case strings.Contains(t, "mediumblob"):
			return 3
		case strings.Contains(t, "longblob"):
			return 4
		}
	}
	return 0
}
