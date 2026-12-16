package monitor

import (
	"context"
	"fmt"
	"regexp"
	"strconv"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

var (
	reSafeVarName    = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9_.-]{0,127}$`)
	reSafeSQLiteVal  = regexp.MustCompile(`^-?[A-Za-z0-9_]{1,64}$`)
	reNumericLiteral = regexp.MustCompile(`^-?\d+(\.\d+)?$`)
)

var allowedSQLitePragmas = map[string]bool{
	"cache_size":         true,
	"busy_timeout":       true,
	"synchronous":        true,
	"foreign_keys":       true,
	"temp_store":         true,
	"wal_autocheckpoint": true,
	"journal_mode":       true,
	"auto_vacuum":        true,
	"mmap_size":          true,
	"locking_mode":       true,
	"secure_delete":      true,
}

// SetVariable implements db.monitor.setVariable: validates readOnly, confirmed, and variable name
// whitelist, collects previousValue, executes dialect-appropriate dynamic variable tuning SQL,
// and returns executedSql (with sensitive values redacted).
func (s *Service) SetVariable(ctx context.Context, params SetVariableParams) (SetVariableResult, error) {
	connID := strings.TrimSpace(params.ConnectionID)
	varName := strings.TrimSpace(params.Name)
	varVal := strings.TrimSpace(params.Value)

	if connID == "" || varName == "" {
		return SetVariableResult{}, rpc.Error("BAD_PARAMS", "动态调参需要指定 connectionId 与变量名称 name")
	}
	if !reSafeVarName.MatchString(varName) {
		return SetVariableResult{}, rpc.Error("BAD_PARAMS", "变量名称包含非法字符，仅允许字母、数字、下划线、点或连字符")
	}
	if len(varVal) > 1024 || strings.ContainsAny(varVal, "\r\n\x00") {
		return SetVariableResult{}, rpc.Error("BAD_PARAMS", "变量新值超出长度上限或包含非法控制字符")
	}

	scope := strings.ToLower(strings.TrimSpace(params.Scope))
	switch scope {
	case "", "global", "session", "system":
	default:
		return SetVariableResult{}, rpc.Error("BAD_PARAMS", "变量作用域 scope 仅支持 global / session / system")
	}

	connModel, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return SetVariableResult{}, err
	}
	if connModel.ReadOnly {
		return SetVariableResult{}, rpc.Error("DB_READ_ONLY", "当前数据库连接处于只读模式，已拦截动态修改服务器参数")
	}
	if !params.Confirmed {
		return SetVariableResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "动态修改数据库服务器变量属于高危运维操作，请显式确认（confirmed: true）")
	}

	// Pre-validate SQLite pragma whitelist / SQL construction before dialing.
	fam := driver.BaseSQLFamily(connModel.Engine)
	if fam == "sqlite" {
		if !allowedSQLitePragmas[strings.ToLower(varName)] {
			return SetVariableResult{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("SQLite 安全调参白名单不支持 PRAGMA %s", varName))
		}
		if !reSafeSQLiteVal.MatchString(varVal) {
			return SetVariableResult{}, rpc.Error("BAD_PARAMS", "SQLite PRAGMA 参数值仅允许数字或标准枚举标识")
		}
	}

	conn, err := s.openPinned(ctx, connID, false)
	if err != nil {
		return SetVariableResult{}, err
	}
	defer conn.Close()

	var (
		prevValue   string
		executedSQL string
		warnings    []string
	)

	switch fam {
	case "mysql", "mariadb":
		prevQuery := "SHOW GLOBAL VARIABLES LIKE " + quoteSQLSingle(varName)
		if scope == "session" {
			prevQuery = "SHOW SESSION VARIABLES LIKE " + quoteSQLSingle(varName)
		}
		if kv, qErr := queryKVMap(ctx, conn, prevQuery); qErr == nil {
			for k, v := range kv {
				if strings.EqualFold(k, varName) {
					prevValue = v
					break
				}
			}
		}
		stmt, w, bErr := BuildSetVariableSQL(connModel.Engine, varName, varVal, scope, params.Persist)
		if bErr != nil {
			return SetVariableResult{}, bErr
		}
		warnings = append(warnings, w...)
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			return SetVariableResult{}, err
		}
		executedSQL = stmt

	case "postgresql":
		if rows, qErr := queryRows(ctx, conn, `SELECT setting FROM pg_settings WHERE name = $1`, varName); qErr == nil && len(rows) > 0 && len(rows[0]) > 0 {
			prevValue = fmtVal(rows[0][0])
		} else {
			prevValue = querySingleString(ctx, conn, "SHOW "+varName)
		}
		stmt, w, bErr := BuildSetVariableSQL(connModel.Engine, varName, varVal, scope, params.Persist)
		if bErr != nil {
			return SetVariableResult{}, bErr
		}
		warnings = append(warnings, w...)
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			return SetVariableResult{}, err
		}
		executedSQL = stmt
		if strings.HasPrefix(strings.ToUpper(stmt), "ALTER SYSTEM ") {
			if _, _, rErr := conn.Exec(ctx, "SELECT pg_reload_conf()"); rErr != nil {
				warnings = append(warnings, "已写入 postgresql.auto.conf，但执行 pg_reload_conf() 失败，请手动重载或重启实例")
			}
		}

	case "redis":
		rawExec, ok := conn.KV().(driver.RedisRawExecutor)
		if !ok || rawExec == nil {
			return SetVariableResult{}, rpc.Error("DB_MONITOR_UNSUPPORTED", "当前 Redis 驱动未启用 CONFIG 命令通道")
		}
		if cfgMap, qErr := rawExec.RawConfigGet(ctx, varName); qErr == nil {
			prevValue = cfgMap[varName]
		}
		if _, err := rawExec.RawDo(ctx, "CONFIG", "SET", varName, varVal); err != nil {
			return SetVariableResult{}, err
		}
		executedSQL = fmt.Sprintf("CONFIG SET %s %s", varName, quoteSQLSingle(maskSensitiveVar(varName, varVal)))
		if params.Persist {
			if _, rErr := rawExec.RawDo(ctx, "CONFIG", "REWRITE"); rErr != nil {
				warnings = append(warnings, "CONFIG SET 已生效，但 CONFIG REWRITE 写回配置文件失败："+rErr.Error())
			} else {
				executedSQL += "; CONFIG REWRITE"
			}
		}

	case "sqlite":
		lowName := strings.ToLower(varName)
		prevValue = querySingleString(ctx, conn, "PRAGMA "+lowName)
		stmt, w, bErr := BuildSetVariableSQL(connModel.Engine, lowName, varVal, scope, params.Persist)
		if bErr != nil {
			return SetVariableResult{}, bErr
		}
		warnings = append(warnings, w...)
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			return SetVariableResult{}, err
		}
		executedSQL = stmt
		if actual := querySingleString(ctx, conn, "PRAGMA "+lowName); actual != "" {
			varVal = actual
		}

	case "oracle", "clickhouse":
		stmt, w, bErr := BuildSetVariableSQL(connModel.Engine, varName, varVal, scope, params.Persist)
		if bErr != nil {
			return SetVariableResult{}, bErr
		}
		warnings = append(warnings, w...)
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			return SetVariableResult{}, err
		}
		executedSQL = stmt

	default:
		return SetVariableResult{}, rpc.Error("DB_MONITOR_UNSUPPORTED", fmt.Sprintf("当前数据库引擎 %s 暂不支持在线动态调参", connModel.Engine))
	}

	if warnings == nil {
		warnings = []string{}
	}
	maskedNew := maskSensitiveVar(varName, varVal)
	maskedPrev := maskSensitiveVar(varName, prevValue)
	if maskedNew == "***" && varVal != "" && varVal != "***" {
		executedSQL = strings.ReplaceAll(executedSQL, varVal, "***")
	}

	return SetVariableResult{
		OK:            true,
		Name:          varName,
		PreviousValue: maskedPrev,
		NewValue:      maskedNew,
		ExecutedSQL:   executedSQL,
		Warnings:      warnings,
	}, nil
}

// BuildSetVariableSQL generates dialect-appropriate safe dynamic parameter tuning SQL.
func BuildSetVariableSQL(engine, name, value, scope string, persist bool) (string, []string, error) {
	if !reSafeVarName.MatchString(name) {
		return "", nil, rpc.Error("BAD_PARAMS", "变量名称包含非法字符")
	}
	if len(value) > 1024 || strings.ContainsAny(value, "\r\n\x00") {
		return "", nil, rpc.Error("BAD_PARAMS", "变量值格式无效")
	}

	eng := strings.ToLower(strings.TrimSpace(engine))
	fam := driver.BaseSQLFamily(eng)
	sc := strings.ToLower(strings.TrimSpace(scope))
	var warnings []string

	switch fam {
	case "mysql", "mariadb":
		formatted := formatSQLVarLiteral(value)
		if persist {
			if eng == "mariadb" || eng == "tidb" {
				warnings = append(warnings, fmt.Sprintf("%s 可能不支持 SET PERSIST 持久化语法，请确认服务端版本", strings.ToUpper(eng)))
			}
			return fmt.Sprintf("SET PERSIST %s = %s", name, formatted), warnings, nil
		}
		if sc == "session" {
			return fmt.Sprintf("SET SESSION %s = %s", name, formatted), warnings, nil
		}
		return fmt.Sprintf("SET GLOBAL %s = %s", name, formatted), warnings, nil

	case "postgresql":
		formatted := formatPGVarLiteral(value)
		if persist || sc == "system" || sc == "global" {
			return fmt.Sprintf("ALTER SYSTEM SET %s = %s", name, formatted), warnings, nil
		}
		return fmt.Sprintf("SET %s = %s", name, formatted), warnings, nil

	case "sqlite":
		lowName := strings.ToLower(name)
		if !allowedSQLitePragmas[lowName] {
			return "", nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("SQLite 安全调参白名单不支持 PRAGMA %s", name))
		}
		if !reSafeSQLiteVal.MatchString(value) {
			return "", nil, rpc.Error("BAD_PARAMS", "SQLite PRAGMA 参数值无效")
		}
		if persist && lowName != "journal_mode" && lowName != "auto_vacuum" {
			warnings = append(warnings, "该 SQLite PRAGMA 仅在当前连接会话生效，不会持久化写入数据库文件头")
		}
		return fmt.Sprintf("PRAGMA %s = %s", lowName, value), warnings, nil

	case "redis":
		cmd := fmt.Sprintf("CONFIG SET %s %s", name, quoteSQLSingle(value))
		if persist {
			cmd += "; CONFIG REWRITE"
		}
		return cmd, warnings, nil

	case "oracle":
		formatted := formatSQLVarLiteral(value)
		if sc == "session" {
			return fmt.Sprintf("ALTER SESSION SET %s = %s", name, formatted), warnings, nil
		}
		scopeClause := "MEMORY"
		if persist {
			scopeClause = "BOTH"
		}
		return fmt.Sprintf("ALTER SYSTEM SET %s = %s SCOPE=%s", name, formatted, scopeClause), warnings, nil

	case "clickhouse":
		formatted := formatSQLVarLiteral(value)
		return fmt.Sprintf("SET %s = %s", name, formatted), warnings, nil

	default:
		return "", nil, rpc.Error("DB_MONITOR_UNSUPPORTED", fmt.Sprintf("当前数据库引擎 %s 暂不支持在线动态调参", engine))
	}
}

func quoteSQLSingle(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func formatSQLVarLiteral(val string) string {
	trimmed := strings.TrimSpace(val)
	if trimmed == "" {
		return "''"
	}
	if reNumericLiteral.MatchString(trimmed) {
		if _, err := strconv.ParseFloat(trimmed, 64); err == nil {
			return trimmed
		}
	}
	up := strings.ToUpper(trimmed)
	switch up {
	case "ON", "OFF", "TRUE", "FALSE", "DEFAULT":
		return up
	}
	return quoteSQLSingle(trimmed)
}

func formatPGVarLiteral(val string) string {
	trimmed := strings.TrimSpace(val)
	if strings.EqualFold(trimmed, "DEFAULT") {
		return "DEFAULT"
	}
	return quoteSQLSingle(trimmed)
}
