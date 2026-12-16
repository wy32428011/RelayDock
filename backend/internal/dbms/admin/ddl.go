package admin

import (
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"go.mongodb.org/mongo-driver/v2/bson"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

const redactedPlaceholder = "***"

var (
	reSafePrivilege = regexp.MustCompile(`^[A-Za-z][A-Za-z0-9 _]*$`)
	reSafeAuthPlug  = regexp.MustCompile(`^[A-Za-z0-9_.-]{1,64}$`)
)

// CompiledAdminPlan holds BOTH redacted preview statements (safe for UI/history/logs)
// AND executable operations (which may contain in-memory password ONLY during Apply).
type CompiledAdminPlan struct {
	PreviewStatements []string
	Warnings          []string
	Destructive       bool

	// Engine-specific execution payloads (only one populated per engine)
	SQLStatements []string
	RedisCommands [][]string
	MongoCommands []mongoAdminCmd
}

type mongoAdminCmd struct {
	Database string
	Command  bson.D
}

// BuildPlan compiles a ChangeSpec into dialect-accurate preview & execution operations.
// When secretPassword is empty (such as during PreviewGrantDDL), preview always uses `***`.
// Even when secretPassword is provided (during ApplyGrantDDL), PreviewStatements NEVER includes it.
func BuildPlan(engine string, spec ChangeSpec, secretPassword string) (CompiledAdminPlan, error) {
	eng := strings.ToLower(strings.TrimSpace(engine))
	if eng == "sqlite" {
		return CompiledAdminPlan{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "SQLite 为单文件嵌入式数据库，不支持用户、角色与权限管理")
	}

	name := strings.TrimSpace(spec.PrincipalName)
	if name == "" {
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "缺少主体名称（principalName）")
	}
	if strings.ContainsAny(name, "\r\n\x00") {
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "主体名称包含非法控制字符")
	}

	if spec.Action == "clone_user" {
		return BuildCloneUserPlan(eng, spec, nil, secretPassword)
	}

	switch driver.BaseSQLFamily(eng) {
	case "mysql", "mariadb":
		return buildMySQLPlan(eng, spec, secretPassword)
	case "postgresql":
		return buildPostgresPlan(spec, secretPassword)
	case "mssql":
		return buildMSSQLPlan(spec, secretPassword)
	case "oracle":
		return buildOraclePlan(spec, secretPassword)
	case "mongodb":
		return buildMongoPlan(spec, secretPassword)
	case "redis":
		return buildRedisACLPlan(spec, secretPassword)
	default:
		return CompiledAdminPlan{}, rpc.Error("DB_ADMIN_UNSUPPORTED", fmt.Sprintf("当前引擎 %s 暂不支持用户与权限管理", engine))
	}
}

func quoteSQLString(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}

func mysqlUserExpr(name, host string) string {
	h := strings.TrimSpace(host)
	if h == "" {
		h = "%"
	}
	return quoteSQLString(name) + "@" + quoteSQLString(h)
}

func sanitizePrivileges(privs []string) ([]string, error) {
	if len(privs) == 0 {
		return nil, rpc.Error("BAD_PARAMS", "权限列表 privileges 不能为空")
	}
	out := make([]string, 0, len(privs))
	for _, p := range privs {
		clean := strings.ToUpper(strings.Join(strings.Fields(strings.TrimSpace(p)), " "))
		if clean == "" || !reSafePrivilege.MatchString(clean) {
			return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("无效的权限标识：%s", p))
		}
		out = append(out, clean)
	}
	return out, nil
}

func formatPrivilegesForScope(d driver.Dialect, privs []string, scope string, columns []string) (string, error) {
	if !strings.EqualFold(strings.TrimSpace(scope), "column") || len(columns) == 0 {
		return strings.Join(privs, ", "), nil
	}
	quotedCols := make([]string, 0, len(columns))
	for _, col := range columns {
		c := strings.TrimSpace(col)
		if c == "" {
			continue
		}
		if strings.ContainsAny(c, "\r\n\x00;") {
			return "", rpc.Error("BAD_PARAMS", fmt.Sprintf("无效的列名：%s", col))
		}
		quotedCols = append(quotedCols, d.QuoteIdent(c))
	}
	if len(quotedCols) == 0 {
		return strings.Join(privs, ", "), nil
	}
	colList := strings.Join(quotedCols, ", ")
	parts := make([]string, len(privs))
	for i, p := range privs {
		parts[i] = fmt.Sprintf("%s (%s)", p, colList)
	}
	return strings.Join(parts, ", "), nil
}

func buildMySQLPlan(engine string, spec ChangeSpec, pw string) (CompiledAdminPlan, error) {
	drv, err := driver.Get(engine)
	if err != nil {
		return CompiledAdminPlan{}, err
	}
	d := drv.Dialect()
	plan := CompiledAdminPlan{Warnings: []string{}}
	userRef := mysqlUserExpr(spec.PrincipalName, spec.Host)

	addPair := func(previewSQL, execSQL string) {
		plan.PreviewStatements = append(plan.PreviewStatements, previewSQL)
		plan.SQLStatements = append(plan.SQLStatements, execSQL)
	}

	switch spec.Action {
	case "create_user":
		ifne := ""
		if spec.IfNotExists {
			ifne = "IF NOT EXISTS "
		}
		authClausePreview := ""
		authClauseExec := ""
		if spec.AuthPlugin != "" {
			if !reSafeAuthPlug.MatchString(spec.AuthPlugin) {
				return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "认证插件名称格式无效")
			}
			authClausePreview = " IDENTIFIED WITH " + spec.AuthPlugin
			authClauseExec = " IDENTIFIED WITH " + spec.AuthPlugin
			if spec.HasPassword || pw != "" {
				authClausePreview += " BY " + quoteSQLString(redactedPlaceholder)
				authClauseExec += " BY " + quoteSQLString(pw)
			}
		} else if spec.HasPassword || pw != "" {
			authClausePreview = " IDENTIFIED BY " + quoteSQLString(redactedPlaceholder)
			authClauseExec = " IDENTIFIED BY " + quoteSQLString(pw)
		}
		lockClause := ""
		if spec.Locked != nil {
			if *spec.Locked {
				lockClause = " ACCOUNT LOCK"
			} else {
				lockClause = " ACCOUNT UNLOCK"
			}
		}
		addPair(
			fmt.Sprintf("CREATE USER %s%s%s%s", ifne, userRef, authClausePreview, lockClause),
			fmt.Sprintf("CREATE USER %s%s%s%s", ifne, userRef, authClauseExec, lockClause),
		)
		if len(spec.Roles) > 0 {
			quotedRoles := make([]string, 0, len(spec.Roles))
			for _, r := range spec.Roles {
				quotedRoles = append(quotedRoles, quoteSQLString(strings.TrimSpace(r)))
			}
			stmt := fmt.Sprintf("GRANT %s TO %s", strings.Join(quotedRoles, ", "), userRef)
			addPair(stmt, stmt)
		}

	case "alter_user":
		var pParts, eParts []string
		if spec.HasPassword || pw != "" {
			if spec.AuthPlugin != "" {
				if !reSafeAuthPlug.MatchString(spec.AuthPlugin) {
					return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "认证插件名称格式无效")
				}
				pParts = append(pParts, fmt.Sprintf("IDENTIFIED WITH %s BY %s", spec.AuthPlugin, quoteSQLString(redactedPlaceholder)))
				eParts = append(eParts, fmt.Sprintf("IDENTIFIED WITH %s BY %s", spec.AuthPlugin, quoteSQLString(pw)))
			} else {
				pParts = append(pParts, "IDENTIFIED BY "+quoteSQLString(redactedPlaceholder))
				eParts = append(eParts, "IDENTIFIED BY "+quoteSQLString(pw))
			}
		}
		if spec.MaxConnections != nil && *spec.MaxConnections >= 0 {
			opt := fmt.Sprintf("WITH MAX_USER_CONNECTIONS %d", *spec.MaxConnections)
			pParts = append(pParts, opt)
			eParts = append(eParts, opt)
		}
		if spec.Locked != nil {
			if *spec.Locked {
				pParts = append(pParts, "ACCOUNT LOCK")
				eParts = append(eParts, "ACCOUNT LOCK")
			} else {
				pParts = append(pParts, "ACCOUNT UNLOCK")
				eParts = append(eParts, "ACCOUNT UNLOCK")
			}
		}
		if len(pParts) == 0 {
			return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "alter_user 至少需要指定一项要修改的属性（密码、锁定状态或连接上限）")
		}
		addPair(
			fmt.Sprintf("ALTER USER %s %s", userRef, strings.Join(pParts, " ")),
			fmt.Sprintf("ALTER USER %s %s", userRef, strings.Join(eParts, " ")),
		)

	case "set_password":
		addPair(
			fmt.Sprintf("ALTER USER %s IDENTIFIED BY %s", userRef, quoteSQLString(redactedPlaceholder)),
			fmt.Sprintf("ALTER USER %s IDENTIFIED BY %s", userRef, quoteSQLString(pw)),
		)
		plan.Warnings = append(plan.Warnings, "修改密码将立即对后续新连接生效")

	case "drop_user":
		plan.Destructive = true
		plan.Warnings = append(plan.Warnings, fmt.Sprintf("将永久删除数据库账号 %s 及其全部授权", userRef))
		ife := ""
		if spec.IfExists {
			ife = "IF EXISTS "
		}
		stmt := fmt.Sprintf("DROP USER %s%s", ife, userRef)
		addPair(stmt, stmt)

	case "create_role":
		ifne := ""
		if spec.IfNotExists {
			ifne = "IF NOT EXISTS "
		}
		roleRef := quoteSQLString(spec.PrincipalName)
		if strings.TrimSpace(spec.Host) != "" {
			roleRef = mysqlUserExpr(spec.PrincipalName, spec.Host)
		}
		stmt := fmt.Sprintf("CREATE ROLE %s%s", ifne, roleRef)
		addPair(stmt, stmt)

	case "drop_role":
		plan.Destructive = true
		plan.Warnings = append(plan.Warnings, fmt.Sprintf("将永久删除角色 %s，已赋予成员的对应角色权限将失效", spec.PrincipalName))
		ife := ""
		if spec.IfExists {
			ife = "IF EXISTS "
		}
		roleRef := quoteSQLString(spec.PrincipalName)
		if strings.TrimSpace(spec.Host) != "" {
			roleRef = mysqlUserExpr(spec.PrincipalName, spec.Host)
		}
		stmt := fmt.Sprintf("DROP ROLE %s%s", ife, roleRef)
		addPair(stmt, stmt)

	case "grant", "revoke":
		if len(spec.Roles) > 0 && len(spec.Privileges) == 0 {
			quotedRoles := make([]string, 0, len(spec.Roles))
			for _, r := range spec.Roles {
				quotedRoles = append(quotedRoles, quoteSQLString(strings.TrimSpace(r)))
			}
			verb := "GRANT"
			prep := "TO"
			if spec.Action == "revoke" {
				verb = "REVOKE"
				prep = "FROM"
				plan.Destructive = true
			}
			stmt := fmt.Sprintf("%s %s %s %s", verb, strings.Join(quotedRoles, ", "), prep, userRef)
			addPair(stmt, stmt)
			break
		}
		privs, err := sanitizePrivileges(spec.Privileges)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		privClause, err := formatPrivilegesForScope(d, privs, spec.Scope, spec.Columns)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		target := mysqlGrantTarget(d, spec)
		if spec.Action == "grant" {
			stmt := fmt.Sprintf("GRANT %s ON %s TO %s", privClause, target, userRef)
			if spec.WithGrantOption {
				stmt += " WITH GRANT OPTION"
				plan.Warnings = append(plan.Warnings, "WITH GRANT OPTION 允许目标账号将权限继续转授给其他用户")
			}
			if target == "*.*" {
				plan.Warnings = append(plan.Warnings, "正在授予全局级别（*.*）权限，请仔细核对最小权限原则")
			}
			addPair(stmt, stmt)
		} else {
			plan.Destructive = true
			stmt := fmt.Sprintf("REVOKE %s ON %s FROM %s", privClause, target, userRef)
			addPair(stmt, stmt)
		}

	default:
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("MySQL/MariaDB 不支持权限变更操作：%s", spec.Action))
	}

	return plan, nil
}

func mysqlGrantTarget(d driver.Dialect, spec ChangeSpec) string {
	switch strings.ToLower(strings.TrimSpace(spec.Scope)) {
	case "", "global":
		return "*.*"
	case "database", "schema":
		if strings.TrimSpace(spec.Database) != "" {
			return d.QuoteIdent(spec.Database) + ".*"
		}
		return "*.*"
	case "table", "column":
		db := "*"
		if strings.TrimSpace(spec.Database) != "" {
			db = d.QuoteIdent(spec.Database)
		}
		tbl := "*"
		if strings.TrimSpace(spec.ObjectName) != "" {
			tbl = d.QuoteIdent(spec.ObjectName)
		}
		return db + "." + tbl
	case "routine":
		prefix := "PROCEDURE "
		if strings.EqualFold(spec.ObjectKind, "function") {
			prefix = "FUNCTION "
		}
		return prefix + d.QuoteTable(spec.Database, "", spec.ObjectName)
	default:
		return "*.*"
	}
}

func buildPostgresPlan(spec ChangeSpec, pw string) (CompiledAdminPlan, error) {
	drv, err := driver.Get("postgresql")
	if err != nil {
		return CompiledAdminPlan{}, err
	}
	d := drv.Dialect()
	plan := CompiledAdminPlan{Warnings: []string{}}
	ident := d.QuoteIdent(spec.PrincipalName)

	addPair := func(previewSQL, execSQL string) {
		plan.PreviewStatements = append(plan.PreviewStatements, previewSQL)
		plan.SQLStatements = append(plan.SQLStatements, execSQL)
	}

	switch spec.Action {
	case "create_user", "create_role":
		var pOpts, eOpts []string
		canLogin := spec.Action == "create_user"
		if spec.CanLogin != nil {
			canLogin = *spec.CanLogin
		}
		if canLogin {
			pOpts = append(pOpts, "LOGIN")
			eOpts = append(eOpts, "LOGIN")
		} else {
			pOpts = append(pOpts, "NOLOGIN")
			eOpts = append(eOpts, "NOLOGIN")
		}
		if spec.Superuser != nil && *spec.Superuser {
			pOpts = append(pOpts, "SUPERUSER")
			eOpts = append(eOpts, "SUPERUSER")
			plan.Warnings = append(plan.Warnings, "授予 SUPERUSER 权限将绕过 PostgreSQL 所有权限检查")
		}
		if spec.CanCreateDB != nil && *spec.CanCreateDB {
			pOpts = append(pOpts, "CREATEDB")
			eOpts = append(eOpts, "CREATEDB")
		}
		if spec.CanCreateRole != nil && *spec.CanCreateRole {
			pOpts = append(pOpts, "CREATEROLE")
			eOpts = append(eOpts, "CREATEROLE")
		}
		if spec.MaxConnections != nil {
			opt := fmt.Sprintf("CONNECTION LIMIT %d", *spec.MaxConnections)
			pOpts = append(pOpts, opt)
			eOpts = append(eOpts, opt)
		}
		if strings.TrimSpace(spec.ValidUntil) != "" {
			opt := "VALID UNTIL " + quoteSQLString(strings.TrimSpace(spec.ValidUntil))
			pOpts = append(pOpts, opt)
			eOpts = append(eOpts, opt)
		}
		if spec.HasPassword || pw != "" {
			pOpts = append(pOpts, "PASSWORD "+quoteSQLString(redactedPlaceholder))
			eOpts = append(eOpts, "PASSWORD "+quoteSQLString(pw))
		}
		addPair(
			fmt.Sprintf("CREATE ROLE %s WITH %s", ident, strings.Join(pOpts, " ")),
			fmt.Sprintf("CREATE ROLE %s WITH %s", ident, strings.Join(eOpts, " ")),
		)
		for _, role := range spec.Roles {
			stmt := fmt.Sprintf("GRANT %s TO %s", d.QuoteIdent(strings.TrimSpace(role)), ident)
			addPair(stmt, stmt)
		}

	case "alter_user":
		var pOpts, eOpts []string
		if spec.CanLogin != nil {
			if *spec.CanLogin {
				pOpts = append(pOpts, "LOGIN")
				eOpts = append(eOpts, "LOGIN")
			} else {
				pOpts = append(pOpts, "NOLOGIN")
				eOpts = append(eOpts, "NOLOGIN")
			}
		}
		if spec.Locked != nil {
			if *spec.Locked {
				pOpts = append(pOpts, "NOLOGIN")
				eOpts = append(eOpts, "NOLOGIN")
			} else {
				pOpts = append(pOpts, "LOGIN")
				eOpts = append(eOpts, "LOGIN")
			}
		}
		if spec.Superuser != nil {
			if *spec.Superuser {
				pOpts = append(pOpts, "SUPERUSER")
				eOpts = append(eOpts, "SUPERUSER")
				plan.Warnings = append(plan.Warnings, "将授予 PostgreSQL SUPERUSER 超级管理员权限")
			} else {
				pOpts = append(pOpts, "NOSUPERUSER")
				eOpts = append(eOpts, "NOSUPERUSER")
			}
		}
		if spec.CanCreateDB != nil {
			if *spec.CanCreateDB {
				pOpts = append(pOpts, "CREATEDB")
				eOpts = append(eOpts, "CREATEDB")
			} else {
				pOpts = append(pOpts, "NOCREATEDB")
				eOpts = append(eOpts, "NOCREATEDB")
			}
		}
		if spec.CanCreateRole != nil {
			if *spec.CanCreateRole {
				pOpts = append(pOpts, "CREATEROLE")
				eOpts = append(eOpts, "CREATEROLE")
			} else {
				pOpts = append(pOpts, "NOCREATEROLE")
				eOpts = append(eOpts, "NOCREATEROLE")
			}
		}
		if spec.MaxConnections != nil {
			opt := fmt.Sprintf("CONNECTION LIMIT %d", *spec.MaxConnections)
			pOpts = append(pOpts, opt)
			eOpts = append(eOpts, opt)
		}
		if strings.TrimSpace(spec.ValidUntil) != "" {
			opt := "VALID UNTIL " + quoteSQLString(strings.TrimSpace(spec.ValidUntil))
			pOpts = append(pOpts, opt)
			eOpts = append(eOpts, opt)
		}
		if spec.HasPassword || pw != "" {
			pOpts = append(pOpts, "PASSWORD "+quoteSQLString(redactedPlaceholder))
			eOpts = append(eOpts, "PASSWORD "+quoteSQLString(pw))
		}
		if len(pOpts) == 0 {
			return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "alter_user 未指定任何可修改的角色属性")
		}
		addPair(
			fmt.Sprintf("ALTER ROLE %s WITH %s", ident, strings.Join(pOpts, " ")),
			fmt.Sprintf("ALTER ROLE %s WITH %s", ident, strings.Join(eOpts, " ")),
		)

	case "set_password":
		addPair(
			fmt.Sprintf("ALTER ROLE %s WITH PASSWORD %s", ident, quoteSQLString(redactedPlaceholder)),
			fmt.Sprintf("ALTER ROLE %s WITH PASSWORD %s", ident, quoteSQLString(pw)),
		)

	case "drop_user", "drop_role":
		plan.Destructive = true
		plan.Warnings = append(plan.Warnings, fmt.Sprintf("将永久删除 PostgreSQL 角色/用户 %s（若仍拥有对象需先转移所有权）", spec.PrincipalName))
		ife := ""
		if spec.IfExists {
			ife = "IF EXISTS "
		}
		stmt := fmt.Sprintf("DROP ROLE %s%s", ife, ident)
		addPair(stmt, stmt)

	case "grant", "revoke":
		verb := "GRANT"
		prep := "TO"
		if spec.Action == "revoke" {
			verb = "REVOKE"
			prep = "FROM"
			plan.Destructive = true
		}
		if len(spec.Roles) > 0 && len(spec.Privileges) == 0 {
			for _, r := range spec.Roles {
				stmt := fmt.Sprintf("%s %s %s %s", verb, d.QuoteIdent(strings.TrimSpace(r)), prep, ident)
				addPair(stmt, stmt)
			}
			break
		}
		privs, err := sanitizePrivileges(spec.Privileges)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		privClause, err := formatPrivilegesForScope(d, privs, spec.Scope, spec.Columns)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		target := pgGrantTarget(d, spec)
		stmt := fmt.Sprintf("%s %s ON %s %s %s", verb, privClause, target, prep, ident)
		if spec.Action == "grant" && spec.WithGrantOption {
			stmt += " WITH GRANT OPTION"
		}
		addPair(stmt, stmt)

	default:
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("PostgreSQL 不支持权限变更操作：%s", spec.Action))
	}
	return plan, nil
}

func pgGrantTarget(d driver.Dialect, spec ChangeSpec) string {
	switch strings.ToLower(strings.TrimSpace(spec.Scope)) {
	case "database":
		return "DATABASE " + d.QuoteIdent(spec.Database)
	case "schema":
		sch := strings.TrimSpace(spec.Schema)
		if sch == "" {
			sch = "public"
		}
		return "SCHEMA " + d.QuoteIdent(sch)
	case "table", "column":
		if strings.EqualFold(spec.ObjectKind, "sequence") && strings.TrimSpace(spec.ObjectName) != "" {
			return "SEQUENCE " + d.QuoteTable("", spec.Schema, spec.ObjectName)
		}
		if strings.TrimSpace(spec.ObjectName) == "" || spec.ObjectName == "*" {
			sch := strings.TrimSpace(spec.Schema)
			if sch == "" {
				sch = "public"
			}
			return "ALL TABLES IN SCHEMA " + d.QuoteIdent(sch)
		}
		return "TABLE " + d.QuoteTable("", spec.Schema, spec.ObjectName)
	case "routine":
		kw := "FUNCTION "
		if strings.EqualFold(spec.ObjectKind, "procedure") {
			kw = "PROCEDURE "
		}
		return kw + d.QuoteTable("", spec.Schema, spec.ObjectName)
	default:
		if strings.TrimSpace(spec.Database) != "" {
			return "DATABASE " + d.QuoteIdent(spec.Database)
		}
		return "SCHEMA \"public\""
	}
}

func buildMSSQLPlan(spec ChangeSpec, pw string) (CompiledAdminPlan, error) {
	drv, err := driver.Get("mssql")
	if err != nil {
		return CompiledAdminPlan{}, err
	}
	d := drv.Dialect()
	plan := CompiledAdminPlan{PreviewStatements: []string{}, Warnings: []string{}}
	ident := d.QuoteIdent(spec.PrincipalName)

	addPair := func(previewSQL, execSQL string) {
		plan.PreviewStatements = append(plan.PreviewStatements, previewSQL)
		plan.SQLStatements = append(plan.SQLStatements, execSQL)
	}

	switch spec.Action {
	case "create_user":
		addPair(
			fmt.Sprintf("CREATE LOGIN %s WITH PASSWORD = %s", ident, quoteSQLString(redactedPlaceholder)),
			fmt.Sprintf("CREATE LOGIN %s WITH PASSWORD = %s", ident, quoteSQLString(pw)),
		)
		stmt := fmt.Sprintf("CREATE USER %s FOR LOGIN %s", ident, ident)
		addPair(stmt, stmt)
	case "alter_user":
		if spec.HasPassword || pw != "" {
			addPair(
				fmt.Sprintf("ALTER LOGIN %s WITH PASSWORD = %s", ident, quoteSQLString(redactedPlaceholder)),
				fmt.Sprintf("ALTER LOGIN %s WITH PASSWORD = %s", ident, quoteSQLString(pw)),
			)
		}
		if spec.Locked != nil {
			state := "ENABLE"
			if *spec.Locked {
				state = "DISABLE"
			}
			stmt := fmt.Sprintf("ALTER LOGIN %s %s", ident, state)
			addPair(stmt, stmt)
		}
		if len(plan.PreviewStatements) == 0 {
			return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "alter_user 至少需要指定一项要修改的属性（密码或锁定状态）")
		}
	case "set_password":
		addPair(
			fmt.Sprintf("ALTER LOGIN %s WITH PASSWORD = %s", ident, quoteSQLString(redactedPlaceholder)),
			fmt.Sprintf("ALTER LOGIN %s WITH PASSWORD = %s", ident, quoteSQLString(pw)),
		)
	case "drop_user":
		plan.Destructive = true
		addPair("DROP USER IF EXISTS "+ident, "DROP USER IF EXISTS "+ident)
		addPair("DROP LOGIN "+ident, "DROP LOGIN "+ident)
	case "create_role":
		stmt := "CREATE ROLE " + ident
		addPair(stmt, stmt)
	case "drop_role":
		plan.Destructive = true
		stmt := "DROP ROLE IF EXISTS " + ident
		addPair(stmt, stmt)
	case "grant", "revoke":
		verb := "GRANT"
		prep := "TO"
		if spec.Action == "revoke" {
			verb = "REVOKE"
			prep = "FROM"
			plan.Destructive = true
		}
		privs, err := sanitizePrivileges(spec.Privileges)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		privClause, err := formatPrivilegesForScope(d, privs, spec.Scope, spec.Columns)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		target := ""
		if strings.TrimSpace(spec.ObjectName) != "" {
			target = " ON " + d.QuoteTable(spec.Database, spec.Schema, spec.ObjectName)
		} else if strings.TrimSpace(spec.Schema) != "" {
			target = " ON SCHEMA::" + d.QuoteIdent(spec.Schema)
		}
		stmt := fmt.Sprintf("%s %s%s %s %s", verb, privClause, target, prep, ident)
		if spec.Action == "grant" && spec.WithGrantOption {
			stmt += " WITH GRANT OPTION"
		}
		addPair(stmt, stmt)
	default:
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("SQL Server 不支持权限变更操作：%s", spec.Action))
	}
	return plan, nil
}

func buildOraclePlan(spec ChangeSpec, pw string) (CompiledAdminPlan, error) {
	drv, err := driver.Get("oracle")
	if err != nil {
		return CompiledAdminPlan{}, err
	}
	d := drv.Dialect()
	plan := CompiledAdminPlan{PreviewStatements: []string{}, Warnings: []string{}}
	ident := d.QuoteIdent(spec.PrincipalName)

	addPair := func(previewSQL, execSQL string) {
		plan.PreviewStatements = append(plan.PreviewStatements, previewSQL)
		plan.SQLStatements = append(plan.SQLStatements, execSQL)
	}

	switch spec.Action {
	case "create_user":
		addPair(
			fmt.Sprintf("CREATE USER %s IDENTIFIED BY %s", ident, quoteSQLString(redactedPlaceholder)),
			fmt.Sprintf("CREATE USER %s IDENTIFIED BY %s", ident, quoteSQLString(pw)),
		)
	case "alter_user":
		if spec.HasPassword || pw != "" {
			addPair(
				fmt.Sprintf("ALTER USER %s IDENTIFIED BY %s", ident, quoteSQLString(redactedPlaceholder)),
				fmt.Sprintf("ALTER USER %s IDENTIFIED BY %s", ident, quoteSQLString(pw)),
			)
		}
		if spec.Locked != nil {
			clause := "ACCOUNT UNLOCK"
			if *spec.Locked {
				clause = "ACCOUNT LOCK"
			}
			stmt := fmt.Sprintf("ALTER USER %s %s", ident, clause)
			addPair(stmt, stmt)
		}
		if len(plan.PreviewStatements) == 0 {
			return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "alter_user 至少需要指定一项要修改的属性（密码或锁定状态）")
		}
	case "set_password":
		addPair(
			fmt.Sprintf("ALTER USER %s IDENTIFIED BY %s", ident, quoteSQLString(redactedPlaceholder)),
			fmt.Sprintf("ALTER USER %s IDENTIFIED BY %s", ident, quoteSQLString(pw)),
		)
	case "drop_user":
		plan.Destructive = true
		stmt := fmt.Sprintf("DROP USER %s CASCADE", ident)
		addPair(stmt, stmt)
	case "create_role":
		stmt := "CREATE ROLE " + ident
		addPair(stmt, stmt)
	case "drop_role":
		plan.Destructive = true
		stmt := "DROP ROLE " + ident
		addPair(stmt, stmt)
	case "grant", "revoke":
		verb := "GRANT"
		prep := "TO"
		if spec.Action == "revoke" {
			verb = "REVOKE"
			prep = "FROM"
			plan.Destructive = true
		}
		privs, err := sanitizePrivileges(spec.Privileges)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		privClause, err := formatPrivilegesForScope(d, privs, spec.Scope, spec.Columns)
		if err != nil {
			return CompiledAdminPlan{}, err
		}
		target := ""
		if strings.TrimSpace(spec.ObjectName) != "" {
			target = " ON " + d.QuoteTable("", spec.Schema, spec.ObjectName)
		}
		stmt := fmt.Sprintf("%s %s%s %s %s", verb, privClause, target, prep, ident)
		if spec.Action == "grant" && spec.WithGrantOption {
			if target == "" {
				stmt += " WITH ADMIN OPTION"
			} else {
				stmt += " WITH GRANT OPTION"
			}
		}
		addPair(stmt, stmt)
	default:
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("Oracle 不支持权限变更操作：%s", spec.Action))
	}
	return plan, nil
}

func buildMongoPlan(spec ChangeSpec, pw string) (CompiledAdminPlan, error) {
	plan := CompiledAdminPlan{PreviewStatements: []string{}, Warnings: []string{}}
	dbName := strings.TrimSpace(spec.Database)
	if dbName == "" {
		dbName = "admin"
	}

	buildRolesDoc := func(roles []string) bson.A {
		arr := bson.A{}
		for _, r := range roles {
			r = strings.TrimSpace(r)
			if r != "" {
				arr = append(arr, bson.D{{Key: "role", Value: r}, {Key: "db", Value: dbName}})
			}
		}
		return arr
	}

	previewJSON := func(op string, payload map[string]any) string {
		b, _ := json.Marshal(payload)
		return fmt.Sprintf("use %s; db.runCommand({ %q: %s })", dbName, op, string(b))
	}

	switch spec.Action {
	case "create_user":
		roles := spec.Roles
		if len(roles) == 0 {
			roles = []string{"read"}
		}
		plan.PreviewStatements = append(plan.PreviewStatements,
			previewJSON("createUser", map[string]any{"user": spec.PrincipalName, "pwd": redactedPlaceholder, "roles": roles}))
		plan.MongoCommands = append(plan.MongoCommands, mongoAdminCmd{
			Database: dbName,
			Command: bson.D{
				{Key: "createUser", Value: spec.PrincipalName},
				{Key: "pwd", Value: pw},
				{Key: "roles", Value: buildRolesDoc(roles)},
			},
		})

	case "set_password", "alter_user":
		cmd := bson.D{{Key: "updateUser", Value: spec.PrincipalName}}
		prevPayload := map[string]any{"user": spec.PrincipalName}
		if spec.Action == "set_password" || spec.HasPassword || pw != "" {
			cmd = append(cmd, bson.E{Key: "pwd", Value: pw})
			prevPayload["pwd"] = redactedPlaceholder
		}
		if len(spec.Roles) > 0 {
			cmd = append(cmd, bson.E{Key: "roles", Value: buildRolesDoc(spec.Roles)})
			prevPayload["roles"] = spec.Roles
		}
		if spec.Action == "alter_user" && len(cmd) <= 1 {
			return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "alter_user 至少需要指定一项要修改的属性（密码或角色）")
		}
		plan.PreviewStatements = append(plan.PreviewStatements, previewJSON("updateUser", prevPayload))
		plan.MongoCommands = append(plan.MongoCommands, mongoAdminCmd{Database: dbName, Command: cmd})

	case "drop_user":
		plan.Destructive = true
		plan.Warnings = append(plan.Warnings, fmt.Sprintf("将从数据库 %s 永久删除 MongoDB 用户 %s", dbName, spec.PrincipalName))
		plan.PreviewStatements = append(plan.PreviewStatements, previewJSON("dropUser", map[string]any{"user": spec.PrincipalName}))
		plan.MongoCommands = append(plan.MongoCommands, mongoAdminCmd{
			Database: dbName,
			Command:  bson.D{{Key: "dropUser", Value: spec.PrincipalName}},
		})

	case "create_role":
		plan.PreviewStatements = append(plan.PreviewStatements,
			previewJSON("createRole", map[string]any{"role": spec.PrincipalName, "roles": spec.Roles}))
		plan.MongoCommands = append(plan.MongoCommands, mongoAdminCmd{
			Database: dbName,
			Command: bson.D{
				{Key: "createRole", Value: spec.PrincipalName},
				{Key: "privileges", Value: bson.A{}},
				{Key: "roles", Value: buildRolesDoc(spec.Roles)},
			},
		})

	case "drop_role":
		plan.Destructive = true
		plan.PreviewStatements = append(plan.PreviewStatements, previewJSON("dropRole", map[string]any{"role": spec.PrincipalName}))
		plan.MongoCommands = append(plan.MongoCommands, mongoAdminCmd{
			Database: dbName,
			Command:  bson.D{{Key: "dropRole", Value: spec.PrincipalName}},
		})

	case "grant":
		roles := spec.Roles
		if len(roles) == 0 {
			roles = spec.Privileges
		}
		plan.PreviewStatements = append(plan.PreviewStatements,
			previewJSON("grantRolesToUser", map[string]any{"user": spec.PrincipalName, "roles": roles}))
		plan.MongoCommands = append(plan.MongoCommands, mongoAdminCmd{
			Database: dbName,
			Command: bson.D{
				{Key: "grantRolesToUser", Value: spec.PrincipalName},
				{Key: "roles", Value: buildRolesDoc(roles)},
			},
		})

	case "revoke":
		plan.Destructive = true
		roles := spec.Roles
		if len(roles) == 0 {
			roles = spec.Privileges
		}
		plan.PreviewStatements = append(plan.PreviewStatements,
			previewJSON("revokeRolesFromUser", map[string]any{"user": spec.PrincipalName, "roles": roles}))
		plan.MongoCommands = append(plan.MongoCommands, mongoAdminCmd{
			Database: dbName,
			Command: bson.D{
				{Key: "revokeRolesFromUser", Value: spec.PrincipalName},
				{Key: "roles", Value: buildRolesDoc(roles)},
			},
		})

	default:
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("MongoDB 不支持权限变更操作：%s", spec.Action))
	}
	return plan, nil
}

func buildRedisACLPlan(spec ChangeSpec, pw string) (CompiledAdminPlan, error) {
	plan := CompiledAdminPlan{Warnings: []string{}}
	user := strings.TrimSpace(spec.PrincipalName)

	switch spec.Action {
	case "redis_acl_set", "create_user", "alter_user", "set_password", "grant", "revoke":
		pArgs := []string{"ACL", "SETUSER", user}
		eArgs := []string{"ACL", "SETUSER", user}

		if spec.Locked != nil {
			if *spec.Locked {
				pArgs = append(pArgs, "off")
				eArgs = append(eArgs, "off")
			} else {
				pArgs = append(pArgs, "on")
				eArgs = append(eArgs, "on")
			}
		} else if spec.Action == "create_user" {
			pArgs = append(pArgs, "on")
			eArgs = append(eArgs, "on")
		}

		if spec.Action == "set_password" || spec.HasPassword || pw != "" {
			pArgs = append(pArgs, "resetpass", ">"+redactedPlaceholder)
			eArgs = append(eArgs, "resetpass", ">"+pw)
		}

		for _, rule := range spec.RedisACLRules {
			r := strings.TrimSpace(rule)
			if r == "" {
				continue
			}
			// Never allow raw >password/#hash inside redisAclRules to leak into preview
			if strings.HasPrefix(r, ">") || strings.HasPrefix(r, "#") {
				pArgs = append(pArgs, ">"+redactedPlaceholder)
				eArgs = append(eArgs, r)
				continue
			}
			pArgs = append(pArgs, r)
			eArgs = append(eArgs, r)
		}
		if spec.Action == "grant" {
			for _, p := range spec.Privileges {
				tok := strings.TrimSpace(p)
				if tok == "" {
					continue
				}
				if !strings.HasPrefix(tok, "+") && !strings.HasPrefix(tok, "~") && !strings.HasPrefix(tok, "&") {
					tok = "+" + strings.ToLower(tok)
				}
				pArgs = append(pArgs, tok)
				eArgs = append(eArgs, tok)
			}
		}
		if spec.Action == "revoke" {
			plan.Destructive = true
			for _, p := range spec.Privileges {
				tok := strings.TrimSpace(p)
				if tok == "" {
					continue
				}
				if !strings.HasPrefix(tok, "-") {
					tok = "-" + strings.TrimPrefix(strings.ToLower(tok), "+")
				}
				pArgs = append(pArgs, tok)
				eArgs = append(eArgs, tok)
			}
		}

		plan.PreviewStatements = append(plan.PreviewStatements, strings.Join(pArgs, " "))
		plan.RedisCommands = append(plan.RedisCommands, eArgs)

	case "redis_acl_del", "drop_user":
		if strings.EqualFold(user, "default") {
			return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "禁止删除 Redis 内置 default ACL 用户")
		}
		plan.Destructive = true
		plan.Warnings = append(plan.Warnings, fmt.Sprintf("将永久删除 Redis ACL 用户 %s", user))
		cmd := []string{"ACL", "DELUSER", user}
		plan.PreviewStatements = append(plan.PreviewStatements, strings.Join(cmd, " "))
		plan.RedisCommands = append(plan.RedisCommands, cmd)

	default:
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", fmt.Sprintf("Redis ACL 不支持操作：%s", spec.Action))
	}
	return plan, nil
}
