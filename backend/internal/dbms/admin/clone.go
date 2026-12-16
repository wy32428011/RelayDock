package admin

import (
	"fmt"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

// BuildCloneUserPlan compiles a clone_user ChangeSpec (optionally enriched with sourceInspect
// retrieved via InspectGrants) into CREATE USER/ROLE/LOGIN + cloned GRANT DDL statements.
// PreviewStatements NEVER contain secretPassword (always rendered as `***`).
func BuildCloneUserPlan(engine string, spec ChangeSpec, sourceInspect *InspectGrantsResult, secretPassword string) (CompiledAdminPlan, error) {
	eng := strings.ToLower(strings.TrimSpace(engine))
	if eng == "sqlite" {
		return CompiledAdminPlan{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "SQLite 为单文件嵌入式数据库，不支持克隆用户")
	}

	targetName := strings.TrimSpace(spec.PrincipalName)
	sourceUser := strings.TrimSpace(spec.SourceUser)
	if targetName == "" {
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "克隆用户需要指定目标用户名 principalName")
	}
	if sourceUser == "" {
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "克隆用户需要指定源用户名 sourceUser")
	}
	if strings.ContainsAny(targetName, "\r\n\x00") || strings.ContainsAny(sourceUser, "\r\n\x00") {
		return CompiledAdminPlan{}, rpc.Error("BAD_PARAMS", "用户名包含非法控制字符")
	}

	copyGrants := spec.CopyGrants == nil || *spec.CopyGrants

	// Step 1: Build base CREATE USER spec inheriting source principal properties when available.
	createSpec := ChangeSpec{
		Action:        "create_user",
		PrincipalName: targetName,
		Host:          spec.Host,
		PrincipalKind: "user",
		AuthPlugin:    spec.AuthPlugin,
		HasPassword:   spec.HasPassword || secretPassword != "",
		Locked:        spec.Locked,
		Superuser:     spec.Superuser,
		CanLogin:      spec.CanLogin,
		CanCreateDB:   spec.CanCreateDB,
		CanCreateRole: spec.CanCreateRole,
		MaxConnections: spec.MaxConnections,
		ValidUntil:    spec.ValidUntil,
		Database:      spec.Database,
		Roles:         append([]string(nil), spec.Roles...),
		RedisACLRules: append([]string(nil), spec.RedisACLRules...),
		IfNotExists:   spec.IfNotExists,
	}

	var sourceRoles []string
	var sourceGrants []PrivilegeGrant
	if sourceInspect != nil {
		if u, ok := sourceInspect.Principal.(UserInfo); ok {
			if createSpec.AuthPlugin == "" && u.AuthPlugin != "" {
				createSpec.AuthPlugin = u.AuthPlugin
			}
			if createSpec.Host == "" && u.Host != "" {
				createSpec.Host = u.Host
			}
			if createSpec.Database == "" && u.Database != "" {
				createSpec.Database = u.Database
			}
			if createSpec.Locked == nil && u.Locked {
				locked := true
				createSpec.Locked = &locked
			}
			if createSpec.Superuser == nil && u.Superuser {
				sup := true
				createSpec.Superuser = &sup
			}
			if createSpec.CanLogin == nil && u.CanLogin != nil {
				v := *u.CanLogin
				createSpec.CanLogin = &v
			}
			if createSpec.MaxConnections == nil && u.MaxConnections != nil {
				v := *u.MaxConnections
				createSpec.MaxConnections = &v
			}
			if createSpec.ValidUntil == "" && u.ValidUntil != "" {
				createSpec.ValidUntil = u.ValidUntil
			}
			if copyGrants {
				sourceRoles = append(sourceRoles, u.Roles...)
				if len(createSpec.RedisACLRules) == 0 && len(u.ACLRules) > 0 {
					for _, r := range u.ACLRules {
						// Never copy redacted/raw password hashes from source ACL rules.
						if strings.HasPrefix(r, "#") || strings.HasPrefix(r, ">") {
							continue
						}
						createSpec.RedisACLRules = append(createSpec.RedisACLRules, r)
					}
				}
			}
		}
		if copyGrants {
			sourceGrants = sourceInspect.Grants
		}
	}

	// Merge inherited roles cleanly (deduplicated).
	if len(sourceRoles) > 0 {
		roleSeen := make(map[string]bool, len(createSpec.Roles))
		for _, r := range createSpec.Roles {
			roleSeen[strings.ToLower(strings.TrimSpace(r))] = true
		}
		for _, r := range sourceRoles {
			clean := strings.TrimSpace(r)
			if clean == "" || roleSeen[strings.ToLower(clean)] {
				continue
			}
			roleSeen[strings.ToLower(clean)] = true
			createSpec.Roles = append(createSpec.Roles, clean)
		}
	}

	fam := driver.BaseSQLFamily(eng)
	// For Oracle / MSSQL, roles are granted via dedicated GRANT / ALTER ROLE statements below.
	var deferredRoles []string
	if fam == "oracle" || fam == "mssql" {
		deferredRoles = append([]string(nil), createSpec.Roles...)
		createSpec.Roles = nil
	}

	plan, err := BuildPlan(eng, createSpec, secretPassword)
	if err != nil {
		return CompiledAdminPlan{}, err
	}

	if !copyGrants {
		return plan, nil
	}

	// Step 2: Append cloned GRANT statements for each inspected grant on source user.
	switch fam {
	case "mysql", "mariadb":
		for _, g := range sourceGrants {
			if isImplicitMySQLUsageGrant(g) {
				continue
			}
			grantSpec := ChangeSpec{
				Action:          "grant",
				PrincipalName:   targetName,
				Host:            createSpec.Host,
				Scope:           g.Scope,
				Database:        g.Database,
				Schema:          g.Schema,
				ObjectKind:      g.ObjectKind,
				ObjectName:      g.ObjectName,
				Columns:         g.Columns,
				Privileges:      g.Privileges,
				WithGrantOption: g.WithGrantOption,
			}
			if len(grantSpec.Privileges) == 0 {
				continue
			}
			subPlan, gErr := buildMySQLPlan(eng, grantSpec, "")
			if gErr != nil {
				plan.Warnings = append(plan.Warnings, fmt.Sprintf("跳过无法自动克隆的 MySQL 授权（%s）：%s", g.RawStatement, gErr.Error()))
				continue
			}
			appendAdminPlan(&plan, subPlan)
		}

	case "postgresql":
		for _, g := range sourceGrants {
			if len(g.Privileges) == 0 {
				continue
			}
			grantSpec := ChangeSpec{
				Action:          "grant",
				PrincipalName:   targetName,
				Scope:           g.Scope,
				Database:        g.Database,
				Schema:          g.Schema,
				ObjectKind:      g.ObjectKind,
				ObjectName:      g.ObjectName,
				Columns:         g.Columns,
				Privileges:      g.Privileges,
				WithGrantOption: g.WithGrantOption,
			}
			subPlan, gErr := buildPostgresPlan(grantSpec, "")
			if gErr != nil {
				plan.Warnings = append(plan.Warnings, fmt.Sprintf("跳过无法自动克隆的 PostgreSQL 授权（%s.%s）：%s", g.Schema, g.ObjectName, gErr.Error()))
				continue
			}
			appendAdminPlan(&plan, subPlan)
		}

	case "oracle":
		drv, dErr := driver.Get("oracle")
		if dErr != nil {
			return CompiledAdminPlan{}, dErr
		}
		d := drv.Dialect()
		targetIdent := d.QuoteIdent(targetName)
		for _, role := range deferredRoles {
			r := strings.TrimSpace(role)
			if r == "" {
				continue
			}
			stmt := fmt.Sprintf("GRANT %s TO %s", d.QuoteIdent(r), targetIdent)
			plan.PreviewStatements = append(plan.PreviewStatements, stmt)
			plan.SQLStatements = append(plan.SQLStatements, stmt)
		}
		for _, g := range sourceGrants {
			if len(g.Privileges) == 0 {
				continue
			}
			grantSpec := ChangeSpec{
				Action:          "grant",
				PrincipalName:   targetName,
				Scope:           g.Scope,
				Database:        g.Database,
				Schema:          g.Schema,
				ObjectKind:      g.ObjectKind,
				ObjectName:      g.ObjectName,
				Columns:         g.Columns,
				Privileges:      g.Privileges,
				WithGrantOption: g.WithGrantOption,
			}
			subPlan, gErr := buildOraclePlan(grantSpec, "")
			if gErr != nil {
				plan.Warnings = append(plan.Warnings, fmt.Sprintf("跳过无法自动克隆的 Oracle 授权：%s", gErr.Error()))
				continue
			}
			appendAdminPlan(&plan, subPlan)
		}

	case "mssql":
		drv, dErr := driver.Get("mssql")
		if dErr != nil {
			return CompiledAdminPlan{}, dErr
		}
		d := drv.Dialect()
		targetIdent := d.QuoteIdent(targetName)
		for _, role := range deferredRoles {
			r := strings.TrimSpace(role)
			if r == "" {
				continue
			}
			stmt := fmt.Sprintf("ALTER ROLE %s ADD MEMBER %s", d.QuoteIdent(r), targetIdent)
			plan.PreviewStatements = append(plan.PreviewStatements, stmt)
			plan.SQLStatements = append(plan.SQLStatements, stmt)
		}
		for _, g := range sourceGrants {
			if len(g.Privileges) == 0 {
				continue
			}
			grantSpec := ChangeSpec{
				Action:          "grant",
				PrincipalName:   targetName,
				Scope:           g.Scope,
				Database:        g.Database,
				Schema:          g.Schema,
				ObjectKind:      g.ObjectKind,
				ObjectName:      g.ObjectName,
				Columns:         g.Columns,
				Privileges:      g.Privileges,
				WithGrantOption: g.WithGrantOption,
			}
			subPlan, gErr := buildMSSQLPlan(grantSpec, "")
			if gErr != nil {
				plan.Warnings = append(plan.Warnings, fmt.Sprintf("跳过无法自动克隆的 SQL Server 授权：%s", gErr.Error()))
				continue
			}
			appendAdminPlan(&plan, subPlan)
		}
	}

	return plan, nil
}

func isImplicitMySQLUsageGrant(g PrivilegeGrant) bool {
	return g.Scope == "global" && len(g.Privileges) == 1 && strings.EqualFold(strings.TrimSpace(g.Privileges[0]), "USAGE") && !g.WithGrantOption
}

func appendAdminPlan(dst *CompiledAdminPlan, src CompiledAdminPlan) {
	dst.PreviewStatements = append(dst.PreviewStatements, src.PreviewStatements...)
	dst.SQLStatements = append(dst.SQLStatements, src.SQLStatements...)
	dst.RedisCommands = append(dst.RedisCommands, src.RedisCommands...)
	dst.MongoCommands = append(dst.MongoCommands, src.MongoCommands...)
	dst.Warnings = append(dst.Warnings, src.Warnings...)
	if src.Destructive {
		dst.Destructive = true
	}
}
