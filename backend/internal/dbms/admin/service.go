package admin

import (
	"context"
	"fmt"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// Service implements db.admin.{listUsers,listRoles,inspectGrants,previewGrantDDL,applyGrantDDL}.
type Service struct {
	store   *state.Store
	resolve ConnResolver
}

// New creates an admin.Service.
func New(store *state.Store, resolve ConnResolver) *Service {
	return &Service{store: store, resolve: resolve}
}

func (s *Service) openPinned(ctx context.Context, connID string, readOnly bool) (driver.PinnedConn, state.DbConnection, error) {
	connModel, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, state.DbConnection{}, err
	}
	if strings.EqualFold(connModel.Engine, "sqlite") {
		return nil, connModel, rpc.Error("DB_ADMIN_UNSUPPORTED", "SQLite 为嵌入式单文件数据库，不支持用户、角色与权限管理")
	}
	cfg, err := s.resolve(ctx, connID, "", "", readOnly)
	if err != nil {
		return nil, connModel, err
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, connModel, err
	}
	pinned, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, connModel, err
	}
	return pinned, connModel, nil
}

// ListUsers returns all users for the given connection.
func (s *Service) ListUsers(ctx context.Context, connID string) (ListUsersResult, error) {
	if strings.TrimSpace(connID) == "" {
		return ListUsersResult{}, rpc.Error("BAD_PARAMS", "缺少数据库连接 ID")
	}
	conn, connModel, err := s.openPinned(ctx, connID, true)
	if err != nil {
		return ListUsersResult{}, err
	}
	defer conn.Close()

	var users []UserInfo
	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		users, err = listMySQLUsers(ctx, conn)
	case "postgresql":
		users, err = listPostgresUsers(ctx, conn)
	case "mssql":
		users, err = listMSSQLUsers(ctx, conn)
	case "oracle":
		users, err = listOracleUsers(ctx, conn)
	case "mongodb":
		users, err = listMongoUsers(ctx, conn)
	case "redis":
		users, err = listRedisACLUsers(ctx, conn)
	default:
		return ListUsersResult{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前引擎不支持列出数据库用户")
	}
	if err != nil {
		return ListUsersResult{}, err
	}
	if users == nil {
		users = []UserInfo{}
	}
	return ListUsersResult{Users: users, Engine: connModel.Engine}, nil
}

// ListRoles returns all roles for the given connection.
func (s *Service) ListRoles(ctx context.Context, connID string) (ListRolesResult, error) {
	if strings.TrimSpace(connID) == "" {
		return ListRolesResult{}, rpc.Error("BAD_PARAMS", "缺少数据库连接 ID")
	}
	conn, connModel, err := s.openPinned(ctx, connID, true)
	if err != nil {
		return ListRolesResult{}, err
	}
	defer conn.Close()

	var roles []RoleInfo
	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		roles, err = listMySQLRoles(ctx, conn)
	case "postgresql":
		roles, err = listPostgresRoles(ctx, conn)
	case "mssql":
		roles, err = listMSSQLRoles(ctx, conn)
	case "oracle":
		roles, err = listOracleRoles(ctx, conn)
	case "mongodb":
		roles, err = listMongoRoles(ctx, conn)
	case "redis":
		roles = []RoleInfo{}
	default:
		return ListRolesResult{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前引擎不支持列出数据库角色")
	}
	if err != nil {
		return ListRolesResult{}, err
	}
	if roles == nil {
		roles = []RoleInfo{}
	}
	return ListRolesResult{Roles: roles, Engine: connModel.Engine}, nil
}

// InspectGrants returns the principal summary, structured grants, available privilege names, and redacted raw commands.
func (s *Service) InspectGrants(ctx context.Context, params InspectGrantsParams) (InspectGrantsResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" || strings.TrimSpace(params.PrincipalName) == "" {
		return InspectGrantsResult{}, rpc.Error("BAD_PARAMS", "查询权限需要指定连接 ID 与主体名称")
	}
	conn, _, err := s.openPinned(ctx, params.ConnectionID, true)
	if err != nil {
		return InspectGrantsResult{}, err
	}
	defer conn.Close()

	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		return inspectMySQLGrants(ctx, conn, params)
	case "postgresql":
		return inspectPostgresGrants(ctx, conn, params)
	case "mssql":
		return inspectMSSQLGrants(ctx, conn, params)
	case "oracle":
		return inspectOracleGrants(ctx, conn, params)
	case "mongodb":
		return inspectMongoGrants(ctx, conn, params)
	case "redis":
		return inspectRedisACLGrants(ctx, conn, params)
	default:
		return InspectGrantsResult{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前引擎不支持权限详情检查")
	}
}

// PreviewGrantDDL generates redacted DDL/command preview (passwords always rendered as ***).
func (s *Service) PreviewGrantDDL(ctx context.Context, params PreviewGrantDDLParams) (PreviewGrantDDLResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" {
		return PreviewGrantDDLResult{}, rpc.Error("BAD_PARAMS", "缺少数据库连接 ID")
	}
	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return PreviewGrantDDLResult{}, err
	}

	var plan CompiledAdminPlan
	if params.Change.Action == "clone_user" {
		if strings.EqualFold(connModel.Engine, "sqlite") {
			return PreviewGrantDDLResult{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "SQLite 为单文件嵌入式数据库，不支持用户、角色与权限管理")
		}
		var sourceInspect *InspectGrantsResult
		var inspectWarn string
		copyGrants := params.Change.CopyGrants == nil || *params.Change.CopyGrants
		if copyGrants && strings.TrimSpace(params.Change.SourceUser) != "" {
			if inspected, iErr := s.InspectGrants(ctx, InspectGrantsParams{
				ConnectionID:  params.ConnectionID,
				PrincipalName: params.Change.SourceUser,
				Host:          params.Change.SourceHost,
				PrincipalKind: "user",
			}); iErr == nil {
				sourceInspect = &inspected
			} else {
				inspectWarn = fmt.Sprintf("读取源用户 %s 的现有权限失败（%s），当前预览仅包含创建用户语句", params.Change.SourceUser, iErr.Error())
			}
		}
		plan, err = BuildCloneUserPlan(connModel.Engine, params.Change, sourceInspect, "")
		if err != nil {
			return PreviewGrantDDLResult{}, err
		}
		if inspectWarn != "" {
			plan.Warnings = append(plan.Warnings, inspectWarn)
		}
	} else {
		plan, err = BuildPlan(connModel.Engine, params.Change, "")
		if err != nil {
			return PreviewGrantDDLResult{}, err
		}
	}

	stmts := plan.PreviewStatements
	if stmts == nil {
		stmts = []string{}
	}
	warns := plan.Warnings
	if warns == nil {
		warns = []string{}
	}
	return PreviewGrantDDLResult{
		Statements:  stmts,
		Warnings:    warns,
		Destructive: plan.Destructive,
	}, nil
}

// ApplyGrantDDL executes user/role/grant DDL with mandatory confirmation, readOnly check,
// in-memory-only password injection (cleared immediately via clear()), and redacted history logging.
func (s *Service) ApplyGrantDDL(ctx context.Context, params ApplyGrantDDLParams) (ApplyGrantDDLResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" {
		return ApplyGrantDDLResult{}, rpc.Error("BAD_PARAMS", "缺少数据库连接 ID")
	}
	if !params.Confirmed {
		return ApplyGrantDDLResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "执行用户、角色与权限变更前必须显式确认（confirmed: true）")
	}

	// Isolate secret password in a mutable byte slice and wipe immediately upon return.
	pwBytes := []byte(params.Password)
	defer clear(pwBytes)

	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return ApplyGrantDDLResult{}, err
	}
	if strings.EqualFold(connModel.Engine, "sqlite") {
		return ApplyGrantDDLResult{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "SQLite 为单文件嵌入式数据库，不支持用户、角色与权限管理")
	}
	if connModel.ReadOnly {
		return ApplyGrantDDLResult{}, rpc.Error("DB_READ_ONLY", "当前数据库连接处于只读模式，已拦截权限管理变更")
	}

	var plan CompiledAdminPlan
	if params.Change.Action == "clone_user" {
		var sourceInspect *InspectGrantsResult
		copyGrants := params.Change.CopyGrants == nil || *params.Change.CopyGrants
		if copyGrants {
			if strings.TrimSpace(params.Change.SourceUser) == "" {
				return ApplyGrantDDLResult{}, rpc.Error("BAD_PARAMS", "克隆用户需要指定源用户名 sourceUser")
			}
			inspected, iErr := s.InspectGrants(ctx, InspectGrantsParams{
				ConnectionID:  params.ConnectionID,
				PrincipalName: params.Change.SourceUser,
				Host:          params.Change.SourceHost,
				PrincipalKind: "user",
			})
			if iErr != nil {
				return ApplyGrantDDLResult{}, iErr
			}
			sourceInspect = &inspected
		}
		plan, err = BuildCloneUserPlan(connModel.Engine, params.Change, sourceInspect, string(pwBytes))
		if err != nil {
			return ApplyGrantDDLResult{}, err
		}
	} else {
		plan, err = BuildPlan(connModel.Engine, params.Change, string(pwBytes))
		if err != nil {
			return ApplyGrantDDLResult{}, err
		}
	}
	defer func() {
		clear(plan.SQLStatements)
		for i := range plan.RedisCommands {
			clear(plan.RedisCommands[i])
		}
		clear(plan.RedisCommands)
		clear(plan.MongoCommands)
	}()

	conn, _, err := s.openPinned(ctx, params.ConnectionID, false)
	if err != nil {
		return ApplyGrantDDLResult{}, err
	}
	defer conn.Close()

	start := time.Now()
	applied := 0

	switch conn.Engine() {
	case "redis":
		rawExec, ok := conn.KV().(driver.RedisRawExecutor)
		if !ok || rawExec == nil {
			return ApplyGrantDDLResult{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前 Redis 驱动未启用 ACL 命令通道")
		}
		for _, cmd := range plan.RedisCommands {
			args := make([]any, len(cmd))
			for i, a := range cmd {
				args[i] = a
			}
			if _, err := rawExec.RawDo(ctx, args...); err != nil {
				return ApplyGrantDDLResult{}, scrubAdminError(err, string(pwBytes))
			}
			applied++
		}

	case "mongodb":
		runner, ok := conn.Document().(driver.MongoCommandRunner)
		if !ok || runner == nil {
			return ApplyGrantDDLResult{}, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前 MongoDB 驱动未启用管理命令通道")
		}
		for _, mc := range plan.MongoCommands {
			if _, err := runner.RunCommand(ctx, mc.Database, mc.Command); err != nil {
				return ApplyGrantDDLResult{}, scrubAdminError(err, string(pwBytes))
			}
			applied++
		}

	default:
		for _, stmt := range plan.SQLStatements {
			if _, _, err := conn.Exec(ctx, stmt); err != nil {
				return ApplyGrantDDLResult{}, scrubAdminError(err, string(pwBytes))
			}
			applied++
		}
	}

	elapsed := time.Since(start).Milliseconds()
	// Record ONLY redacted preview statements into query history — NEVER the plaintext password.
	redactedPreview := sqlutil.RedactWithSecrets(strings.Join(plan.PreviewStatements, ";\n"), []string{string(pwBytes)})
	_, _ = s.store.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
		ConnectionID:   connModel.ID,
		ConnectionName: connModel.Name,
		Engine:         connModel.Engine,
		DatabaseName:   params.Change.Database,
		SQLPreview:     redactedPreview,
		Status:         "succeeded",
		ElapsedMs:      elapsed,
	})

	summary := fmt.Sprintf("已对主体 %s 完成 %s 操作（共执行 %d 条脱敏指令）", params.Change.PrincipalName, params.Change.Action, applied)
	return ApplyGrantDDLResult{
		Applied:   applied,
		Summary:   summary,
		ElapsedMs: elapsed,
	}, nil
}

func scrubAdminError(err error, secret string) error {
	if err == nil {
		return nil
	}
	msg := sqlutil.RedactWithSecrets(err.Error(), []string{secret})
	return rpc.Error("DB_QUERY_FAILED", msg)
}

// --- Engine inspection implementations ---

func queryRows(ctx context.Context, conn driver.PinnedConn, sqlText string, args ...any) ([][]any, error) {
	st, err := conn.Query(ctx, sqlText, args...)
	if err != nil {
		return nil, err
	}
	defer st.Close()
	var rows [][]any
	for st.Next() {
		r, rErr := st.ScanRow(nil)
		if rErr != nil {
			return nil, rErr
		}
		rows = append(rows, r)
	}
	return rows, st.Err()
}

func fmtCell(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func boolPtr(v bool) *bool { return &v }

func listMySQLUsers(ctx context.Context, conn driver.PinnedConn) ([]UserInfo, error) {
	rows, err := queryRows(ctx, conn, `SELECT user, host, COALESCE(plugin,''), COALESCE(account_locked,'N'), COALESCE(Super_priv,'N'), COALESCE(password_expired,'N') FROM mysql.user ORDER BY user, host`)
	if err != nil {
		return nil, err
	}
	out := make([]UserInfo, 0, len(rows))
	for _, r := range rows {
		if len(r) < 6 {
			continue
		}
		locked := strings.EqualFold(fmtCell(r[3]), "Y")
		out = append(out, UserInfo{
			Name:            fmtCell(r[0]),
			Host:            fmtCell(r[1]),
			Kind:            "user",
			AuthPlugin:      fmtCell(r[2]),
			Locked:          locked,
			CanLogin:        boolPtr(!locked),
			Superuser:       strings.EqualFold(fmtCell(r[4]), "Y"),
			PasswordExpired: strings.EqualFold(fmtCell(r[5]), "Y"),
		})
	}
	return out, nil
}

func listMySQLRoles(ctx context.Context, conn driver.PinnedConn) ([]RoleInfo, error) {
	// MySQL 8 roles appear in mysql.user with account_locked='Y' & empty auth string or in mysql.role_edges.
	rows, err := queryRows(ctx, conn, `SELECT FROM_USER, FROM_HOST, TO_USER, TO_HOST FROM mysql.role_edges ORDER BY FROM_USER`)
	if err != nil {
		return []RoleInfo{}, nil
	}
	byRole := map[string]*RoleInfo{}
	var order []string
	for _, r := range rows {
		if len(r) < 4 {
			continue
		}
		rn := fmtCell(r[0])
		rh := fmtCell(r[1])
		member := fmtCell(r[2]) + "@" + fmtCell(r[3])
		key := rn + "@" + rh
		ri, ok := byRole[key]
		if !ok {
			ri = &RoleInfo{Name: rn, Host: rh, Kind: "role"}
			byRole[key] = ri
			order = append(order, key)
		}
		ri.Members = append(ri.Members, member)
	}
	out := make([]RoleInfo, 0, len(order))
	for _, k := range order {
		out = append(out, *byRole[k])
	}
	return out, nil
}

func inspectMySQLGrants(ctx context.Context, conn driver.PinnedConn, params InspectGrantsParams) (InspectGrantsResult, error) {
	host := strings.TrimSpace(params.Host)
	if host == "" {
		host = "%"
	}
	userRef := mysqlUserExpr(params.PrincipalName, host)
	rows, err := queryRows(ctx, conn, "SHOW GRANTS FOR "+userRef)
	if err != nil {
		return InspectGrantsResult{}, err
	}
	grants := make([]PrivilegeGrant, 0, len(rows))
	var rawCmds []string
	for _, r := range rows {
		if len(r) == 0 {
			continue
		}
		raw := sqlutil.RedactSQL(fmtCell(r[0]))
		rawCmds = append(rawCmds, raw)
		grants = append(grants, parseMySQLGrantLine(raw))
	}
	principal := UserInfo{Name: params.PrincipalName, Host: host, Kind: "user"}
	return InspectGrantsResult{
		Principal:           principal,
		Grants:              grants,
		AvailablePrivileges: []string{"ALL PRIVILEGES", "SELECT", "INSERT", "UPDATE", "DELETE", "CREATE", "DROP", "ALTER", "INDEX", "EXECUTE", "SHOW VIEW", "TRIGGER", "PROCESS", "REPLICATION SLAVE", "REPLICATION CLIENT"},
		RawCommands:         rawCmds,
	}, nil
}

func parseMySQLGrantLine(line string) PrivilegeGrant {
	g := PrivilegeGrant{Scope: "global", RawStatement: line, Privileges: []string{}}
	up := strings.ToUpper(line)
	if strings.Contains(up, "WITH GRANT OPTION") {
		g.WithGrantOption = true
	}
	onIdx := strings.Index(up, " ON ")
	toIdx := strings.Index(up, " TO ")
	if strings.HasPrefix(up, "GRANT ") && onIdx > 6 && toIdx > onIdx {
		privPart := strings.TrimSpace(line[6:onIdx])
		for _, p := range strings.Split(privPart, ",") {
			if t := strings.TrimSpace(p); t != "" {
				g.Privileges = append(g.Privileges, t)
			}
		}
		target := strings.TrimSpace(line[onIdx+4 : toIdx])
		if target == "*.*" {
			g.Scope = "global"
		} else if db, obj, ok := strings.Cut(target, "."); ok {
			g.Database = strings.Trim(db, "`\"")
			objClean := strings.Trim(obj, "`\"")
			if objClean == "*" {
				g.Scope = "database"
			} else {
				g.Scope = "table"
				g.ObjectName = objClean
			}
		}
	}
	return g
}

func listPostgresUsers(ctx context.Context, conn driver.PinnedConn) ([]UserInfo, error) {
	rows, err := queryRows(ctx, conn, `SELECT rolname, rolsuper, rolcanlogin, rolconnlimit, COALESCE(rolvaliduntil::text,'') FROM pg_roles WHERE rolcanlogin = true ORDER BY rolname`)
	if err != nil {
		return nil, err
	}
	out := make([]UserInfo, 0, len(rows))
	for _, r := range rows {
		if len(r) < 5 {
			continue
		}
		canLogin := toBool(r[2])
		out = append(out, UserInfo{
			Name:       fmtCell(r[0]),
			Kind:       "user",
			Superuser:  toBool(r[1]),
			CanLogin:   &canLogin,
			ValidUntil: fmtCell(r[4]),
		})
	}
	return out, nil
}

func listPostgresRoles(ctx context.Context, conn driver.PinnedConn) ([]RoleInfo, error) {
	rows, err := queryRows(ctx, conn, `SELECT rolname, rolsuper, rolinherit, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolcanlogin = false ORDER BY rolname`)
	if err != nil {
		return nil, err
	}
	out := make([]RoleInfo, 0, len(rows))
	for _, r := range rows {
		if len(r) < 5 {
			continue
		}
		inh := toBool(r[2])
		name := fmtCell(r[0])
		out = append(out, RoleInfo{
			Name:          name,
			Kind:          "role",
			Superuser:     toBool(r[1]),
			Inherit:       &inh,
			CanCreateDB:   toBool(r[3]),
			CanCreateRole: toBool(r[4]),
			Builtin:       strings.HasPrefix(name, "pg_"),
		})
	}
	return out, nil
}

func inspectPostgresGrants(ctx context.Context, conn driver.PinnedConn, params InspectGrantsParams) (InspectGrantsResult, error) {
	rows, err := queryRows(ctx, conn, `SELECT table_catalog, table_schema, table_name, privilege_type, is_grantable
		FROM information_schema.role_table_grants WHERE grantee = $1 ORDER BY table_schema, table_name, privilege_type LIMIT 500`, params.PrincipalName)
	if err != nil {
		return InspectGrantsResult{}, err
	}
	type grpKey struct{ db, sch, tbl string }
	grouped := map[grpKey]*PrivilegeGrant{}
	var order []grpKey
	for _, r := range rows {
		if len(r) < 5 {
			continue
		}
		k := grpKey{db: fmtCell(r[0]), sch: fmtCell(r[1]), tbl: fmtCell(r[2])}
		g, ok := grouped[k]
		if !ok {
			g = &PrivilegeGrant{Scope: "table", Database: k.db, Schema: k.sch, ObjectKind: "table", ObjectName: k.tbl}
			grouped[k] = g
			order = append(order, k)
		}
		g.Privileges = append(g.Privileges, fmtCell(r[3]))
		if strings.EqualFold(fmtCell(r[4]), "YES") {
			g.WithGrantOption = true
		}
	}
	grants := make([]PrivilegeGrant, 0, len(order))
	for _, k := range order {
		grants = append(grants, *grouped[k])
	}

	// Column-level ACL grants.
	if colRows, cErr := queryRows(ctx, conn, `SELECT table_catalog, table_schema, table_name, column_name, privilege_type, is_grantable
		FROM information_schema.column_privileges WHERE grantee = $1 ORDER BY table_schema, table_name, privilege_type, column_name LIMIT 500`, params.PrincipalName); cErr == nil {
		type colKey struct{ db, sch, tbl, priv string }
		colGrouped := map[colKey]*PrivilegeGrant{}
		var colOrder []colKey
		for _, r := range colRows {
			if len(r) < 6 {
				continue
			}
			k := colKey{db: fmtCell(r[0]), sch: fmtCell(r[1]), tbl: fmtCell(r[2]), priv: fmtCell(r[4])}
			g, ok := colGrouped[k]
			if !ok {
				g = &PrivilegeGrant{
					Scope:      "column",
					Database:   k.db,
					Schema:     k.sch,
					ObjectKind: "table",
					ObjectName: k.tbl,
					Privileges: []string{k.priv},
				}
				colGrouped[k] = g
				colOrder = append(colOrder, k)
			}
			g.Columns = append(g.Columns, fmtCell(r[3]))
			if strings.EqualFold(fmtCell(r[5]), "YES") {
				g.WithGrantOption = true
			}
		}
		for _, k := range colOrder {
			grants = append(grants, *colGrouped[k])
		}
	}

	// Function / procedure routine grants.
	if fnRows, fErr := queryRows(ctx, conn, `SELECT routine_catalog, routine_schema, routine_name, privilege_type, is_grantable
		FROM information_schema.role_routine_grants WHERE grantee = $1 ORDER BY routine_schema, routine_name, privilege_type LIMIT 300`, params.PrincipalName); fErr == nil {
		type fnKey struct{ db, sch, name string }
		fnGrouped := map[fnKey]*PrivilegeGrant{}
		var fnOrder []fnKey
		for _, r := range fnRows {
			if len(r) < 5 {
				continue
			}
			k := fnKey{db: fmtCell(r[0]), sch: fmtCell(r[1]), name: fmtCell(r[2])}
			g, ok := fnGrouped[k]
			if !ok {
				g = &PrivilegeGrant{Scope: "routine", Database: k.db, Schema: k.sch, ObjectKind: "function", ObjectName: k.name}
				fnGrouped[k] = g
				fnOrder = append(fnOrder, k)
			}
			g.Privileges = append(g.Privileges, fmtCell(r[3]))
			if strings.EqualFold(fmtCell(r[4]), "YES") {
				g.WithGrantOption = true
			}
		}
		for _, k := range fnOrder {
			grants = append(grants, *fnGrouped[k])
		}
	}

	// Sequence usage / ACL grants.
	if seqRows, sErr := queryRows(ctx, conn, `SELECT object_catalog, object_schema, object_name, privilege_type, is_grantable
		FROM information_schema.role_usage_grants WHERE grantee = $1 AND object_type = 'SEQUENCE' ORDER BY object_schema, object_name LIMIT 300`, params.PrincipalName); sErr == nil {
		for _, r := range seqRows {
			if len(r) < 5 {
				continue
			}
			grants = append(grants, PrivilegeGrant{
				Scope:           "table",
				Database:        fmtCell(r[0]),
				Schema:          fmtCell(r[1]),
				ObjectKind:      "sequence",
				ObjectName:      fmtCell(r[2]),
				Privileges:      []string{fmtCell(r[3])},
				WithGrantOption: strings.EqualFold(fmtCell(r[4]), "YES"),
			})
		}
	}

	// Role memberships & attributes from pg_roles / pg_auth_members.
	var memberRoles []string
	if rRows, rErr := queryRows(ctx, conn, `SELECT r.rolname
		FROM pg_auth_members m
		JOIN pg_roles r ON m.roleid = r.oid
		JOIN pg_roles u ON m.member = u.oid
		WHERE u.rolname = $1 ORDER BY r.rolname`, params.PrincipalName); rErr == nil {
		for _, r := range rRows {
			if len(r) > 0 && strings.TrimSpace(fmtCell(r[0])) != "" {
				memberRoles = append(memberRoles, fmtCell(r[0]))
			}
		}
	}

	var principal any
	if params.PrincipalKind == "role" {
		ri := RoleInfo{Name: params.PrincipalName, Kind: "role", MemberOf: memberRoles}
		if aRows, aErr := queryRows(ctx, conn, `SELECT rolsuper, rolinherit, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname = $1`, params.PrincipalName); aErr == nil && len(aRows) > 0 && len(aRows[0]) >= 4 {
			ri.Superuser = toBool(aRows[0][0])
			inh := toBool(aRows[0][1])
			ri.Inherit = &inh
			ri.CanCreateDB = toBool(aRows[0][2])
			ri.CanCreateRole = toBool(aRows[0][3])
		}
		principal = ri
	} else {
		ui := UserInfo{Name: params.PrincipalName, Kind: "user", Roles: memberRoles}
		if aRows, aErr := queryRows(ctx, conn, `SELECT rolsuper, rolcanlogin, COALESCE(rolvaliduntil::text,'') FROM pg_roles WHERE rolname = $1`, params.PrincipalName); aErr == nil && len(aRows) > 0 && len(aRows[0]) >= 3 {
			ui.Superuser = toBool(aRows[0][0])
			canLogin := toBool(aRows[0][1])
			ui.CanLogin = &canLogin
			ui.ValidUntil = fmtCell(aRows[0][2])
		}
		principal = ui
	}

	return InspectGrantsResult{
		Principal:           principal,
		Grants:              grants,
		AvailablePrivileges: []string{"ALL PRIVILEGES", "SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER", "CREATE", "CONNECT", "USAGE", "EXECUTE"},
	}, nil
}

func listMSSQLUsers(ctx context.Context, conn driver.PinnedConn) ([]UserInfo, error) {
	rows, err := queryRows(ctx, conn, `SELECT name, is_disabled FROM sys.server_principals WHERE type IN ('S','U','G') ORDER BY name`)
	if err != nil {
		rows, err = queryRows(ctx, conn, `SELECT name, 0 FROM sys.database_principals WHERE type IN ('S','U') ORDER BY name`)
		if err != nil {
			return nil, err
		}
	}
	out := make([]UserInfo, 0, len(rows))
	for _, r := range rows {
		if len(r) < 2 {
			continue
		}
		locked := toBool(r[1])
		out = append(out, UserInfo{
			Name:     fmtCell(r[0]),
			Kind:     "user",
			Locked:   locked,
			CanLogin: boolPtr(!locked),
		})
	}
	return out, nil
}

func listMSSQLRoles(ctx context.Context, conn driver.PinnedConn) ([]RoleInfo, error) {
	rows, err := queryRows(ctx, conn, `SELECT name, is_fixed_role FROM sys.database_principals WHERE type = 'R' ORDER BY name`)
	if err != nil {
		return nil, err
	}
	out := make([]RoleInfo, 0, len(rows))
	for _, r := range rows {
		if len(r) < 2 {
			continue
		}
		out = append(out, RoleInfo{
			Name:    fmtCell(r[0]),
			Kind:    "role",
			Builtin: toBool(r[1]),
		})
	}
	return out, nil
}

func inspectMSSQLGrants(ctx context.Context, conn driver.PinnedConn, params InspectGrantsParams) (InspectGrantsResult, error) {
	rows, err := queryRows(ctx, conn, `SELECT
		dp.permission_name,
		dp.class_desc,
		COALESCE(SCHEMA_NAME(obj.schema_id), CASE WHEN dp.class_desc = 'SCHEMA' THEN SCHEMA_NAME(dp.major_id) ELSE '' END, ''),
		COALESCE(OBJECT_NAME(dp.major_id), ''),
		COALESCE(COL_NAME(dp.major_id, dp.minor_id), ''),
		dp.state_desc
		FROM sys.database_permissions dp
		JOIN sys.database_principals pr ON dp.grantee_principal_id = pr.principal_id
		LEFT JOIN sys.objects obj ON dp.class_desc = 'OBJECT_OR_COLUMN' AND dp.major_id = obj.object_id
		WHERE pr.name = @p1 AND dp.state_desc IN ('GRANT', 'GRANT_WITH_GRANT_OPTION')
		ORDER BY dp.class_desc, OBJECT_NAME(dp.major_id), dp.permission_name`, params.PrincipalName)

	var grants []PrivilegeGrant
	if err == nil {
		for _, r := range rows {
			if len(r) < 6 {
				continue
			}
			perm := fmtCell(r[0])
			classDesc := strings.ToUpper(fmtCell(r[1]))
			sch := fmtCell(r[2])
			obj := fmtCell(r[3])
			col := fmtCell(r[4])
			stateDesc := strings.ToUpper(fmtCell(r[5]))

			scope := "database"
			var cols []string
			switch {
			case col != "":
				scope = "column"
				cols = []string{col}
			case classDesc == "SCHEMA" && sch != "":
				scope = "schema"
				obj = ""
			case obj != "":
				scope = "table"
			}
			grants = append(grants, PrivilegeGrant{
				Scope:           scope,
				Schema:          sch,
				ObjectName:      obj,
				Columns:         cols,
				Privileges:      []string{perm},
				WithGrantOption: stateDesc == "GRANT_WITH_GRANT_OPTION",
			})
		}
	} else {
		// Fallback to minimal sys.database_permissions query on limited editions.
		if fbRows, fbErr := queryRows(ctx, conn, `SELECT dp.permission_name, COALESCE(OBJECT_NAME(dp.major_id),''), dp.state_desc
			FROM sys.database_permissions dp
			JOIN sys.database_principals pr ON dp.grantee_principal_id = pr.principal_id
			WHERE pr.name = @p1`, params.PrincipalName); fbErr == nil {
			for _, r := range fbRows {
				if len(r) < 3 {
					continue
				}
				obj := fmtCell(r[1])
				scope := "database"
				if obj != "" {
					scope = "table"
				}
				grants = append(grants, PrivilegeGrant{
					Scope:           scope,
					ObjectName:      obj,
					Privileges:      []string{fmtCell(r[0])},
					WithGrantOption: strings.EqualFold(fmtCell(r[2]), "GRANT_WITH_GRANT_OPTION"),
				})
			}
		}
	}

	var roles []string
	if roleRows, rErr := queryRows(ctx, conn, `SELECT r.name
		FROM sys.database_role_members m
		JOIN sys.database_principals r ON m.role_principal_id = r.principal_id
		JOIN sys.database_principals u ON m.member_principal_id = u.principal_id
		WHERE u.name = @p1 ORDER BY r.name`, params.PrincipalName); rErr == nil {
		for _, r := range roleRows {
			if len(r) > 0 && strings.TrimSpace(fmtCell(r[0])) != "" {
				roles = append(roles, fmtCell(r[0]))
			}
		}
	}

	if grants == nil {
		grants = []PrivilegeGrant{}
	}
	return InspectGrantsResult{
		Principal:           UserInfo{Name: params.PrincipalName, Kind: "user", Roles: roles},
		Grants:              grants,
		AvailablePrivileges: []string{"SELECT", "INSERT", "UPDATE", "DELETE", "EXECUTE", "ALTER", "CONTROL", "VIEW DEFINITION", "REFERENCES"},
	}, nil
}

func listOracleUsers(ctx context.Context, conn driver.PinnedConn) ([]UserInfo, error) {
	rows, err := queryRows(ctx, conn, `SELECT USERNAME, ACCOUNT_STATUS FROM DBA_USERS ORDER BY USERNAME`)
	if err != nil {
		rows, err = queryRows(ctx, conn, `SELECT USERNAME, 'OPEN' FROM ALL_USERS ORDER BY USERNAME`)
		if err != nil {
			return nil, err
		}
	}
	out := make([]UserInfo, 0, len(rows))
	for _, r := range rows {
		if len(r) < 2 {
			continue
		}
		locked := strings.Contains(strings.ToUpper(fmtCell(r[1])), "LOCKED")
		out = append(out, UserInfo{
			Name:     fmtCell(r[0]),
			Kind:     "user",
			Locked:   locked,
			CanLogin: boolPtr(!locked),
		})
	}
	return out, nil
}

func listOracleRoles(ctx context.Context, conn driver.PinnedConn) ([]RoleInfo, error) {
	rows, err := queryRows(ctx, conn, `SELECT ROLE FROM DBA_ROLES ORDER BY ROLE`)
	if err != nil {
		return []RoleInfo{}, nil
	}
	out := make([]RoleInfo, 0, len(rows))
	for _, r := range rows {
		if len(r) == 0 {
			continue
		}
		out = append(out, RoleInfo{Name: fmtCell(r[0]), Kind: "role"})
	}
	return out, nil
}

func inspectOracleGrants(ctx context.Context, conn driver.PinnedConn, params InspectGrantsParams) (InspectGrantsResult, error) {
	grantee := strings.ToUpper(strings.TrimSpace(params.PrincipalName))
	var grants []PrivilegeGrant
	var rawCmds []string

	// 1. System privileges (DBA_SYS_PRIVS -> fallback USER_SYS_PRIVS)
	sysRows, err := queryRows(ctx, conn, `SELECT PRIVILEGE, ADMIN_OPTION FROM DBA_SYS_PRIVS WHERE GRANTEE = :1 ORDER BY PRIVILEGE`, grantee)
	if err != nil {
		sysRows, err = queryRows(ctx, conn, `SELECT PRIVILEGE, ADMIN_OPTION FROM USER_SYS_PRIVS WHERE USERNAME = :1 ORDER BY PRIVILEGE`, grantee)
	}
	if err == nil {
		for _, r := range sysRows {
			if len(r) < 2 {
				continue
			}
			priv := fmtCell(r[0])
			adminOpt := strings.EqualFold(fmtCell(r[1]), "YES")
			stmt := fmt.Sprintf("GRANT %s TO %q", priv, grantee)
			if adminOpt {
				stmt += " WITH ADMIN OPTION"
			}
			grants = append(grants, PrivilegeGrant{
				Scope:           "global",
				Privileges:      []string{priv},
				WithGrantOption: adminOpt,
				RawStatement:    stmt,
			})
			rawCmds = append(rawCmds, stmt)
		}
	}

	// 2. Object / table privileges (DBA_TAB_PRIVS -> fallback ALL_TAB_PRIVS)
	tabRows, tErr := queryRows(ctx, conn, `SELECT OWNER, TABLE_NAME, PRIVILEGE, GRANTABLE FROM DBA_TAB_PRIVS WHERE GRANTEE = :1 ORDER BY OWNER, TABLE_NAME, PRIVILEGE`, grantee)
	if tErr != nil {
		tabRows, tErr = queryRows(ctx, conn, `SELECT TABLE_SCHEMA, TABLE_NAME, PRIVILEGE, GRANTABLE FROM ALL_TAB_PRIVS WHERE GRANTEE = :1 ORDER BY TABLE_SCHEMA, TABLE_NAME, PRIVILEGE`, grantee)
	}
	if tErr == nil {
		type tabKey struct{ owner, tbl string }
		grouped := map[tabKey]*PrivilegeGrant{}
		var order []tabKey
		for _, r := range tabRows {
			if len(r) < 4 {
				continue
			}
			k := tabKey{owner: fmtCell(r[0]), tbl: fmtCell(r[1])}
			g, ok := grouped[k]
			if !ok {
				g = &PrivilegeGrant{Scope: "table", Schema: k.owner, ObjectKind: "table", ObjectName: k.tbl}
				grouped[k] = g
				order = append(order, k)
			}
			g.Privileges = append(g.Privileges, fmtCell(r[2]))
			if strings.EqualFold(fmtCell(r[3]), "YES") {
				g.WithGrantOption = true
			}
		}
		for _, k := range order {
			g := grouped[k]
			stmt := fmt.Sprintf("GRANT %s ON %q.%q TO %q", strings.Join(g.Privileges, ", "), g.Schema, g.ObjectName, grantee)
			if g.WithGrantOption {
				stmt += " WITH GRANT OPTION"
			}
			g.RawStatement = stmt
			grants = append(grants, *g)
			rawCmds = append(rawCmds, stmt)
		}
	}

	// 3. Role memberships (DBA_ROLE_PRIVS -> fallback USER_ROLE_PRIVS)
	var roles []string
	roleRows, rErr := queryRows(ctx, conn, `SELECT GRANTED_ROLE, ADMIN_OPTION FROM DBA_ROLE_PRIVS WHERE GRANTEE = :1 ORDER BY GRANTED_ROLE`, grantee)
	if rErr != nil {
		roleRows, rErr = queryRows(ctx, conn, `SELECT GRANTED_ROLE, ADMIN_OPTION FROM USER_ROLE_PRIVS WHERE USERNAME = :1 ORDER BY GRANTED_ROLE`, grantee)
	}
	if rErr == nil {
		for _, r := range roleRows {
			if len(r) < 1 {
				continue
			}
			roleName := fmtCell(r[0])
			if roleName == "" {
				continue
			}
			roles = append(roles, roleName)
			stmt := fmt.Sprintf("GRANT %q TO %q", roleName, grantee)
			if len(r) >= 2 && strings.EqualFold(fmtCell(r[1]), "YES") {
				stmt += " WITH ADMIN OPTION"
			}
			rawCmds = append(rawCmds, stmt)
		}
	}

	if grants == nil {
		grants = []PrivilegeGrant{}
	}
	return InspectGrantsResult{
		Principal:           UserInfo{Name: params.PrincipalName, Kind: "user", Roles: roles},
		Grants:              grants,
		AvailablePrivileges: []string{"CREATE SESSION", "CREATE TABLE", "CREATE VIEW", "CREATE PROCEDURE", "CREATE SEQUENCE", "SELECT", "INSERT", "UPDATE", "DELETE", "EXECUTE", "ALTER", "DBA"},
		RawCommands:         rawCmds,
	}, nil
}

func listMongoUsers(ctx context.Context, conn driver.PinnedConn) ([]UserInfo, error) {
	runner, ok := conn.Document().(driver.MongoCommandRunner)
	if !ok || runner == nil {
		return nil, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前 MongoDB 驱动未启用管理命令")
	}
	doc, err := runner.RunCommand(ctx, "admin", bson.D{{Key: "usersInfo", Value: 1}})
	if err != nil {
		return nil, err
	}
	var out []UserInfo
	if arr, ok := doc["users"].([]any); ok {
		for _, raw := range arr {
			m, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			var roles []string
			if rArr, ok := m["roles"].([]any); ok {
				for _, rr := range rArr {
					if rm, ok := rr.(map[string]any); ok {
						roles = append(roles, fmt.Sprintf("%s@%s", fmtCell(rm["role"]), fmtCell(rm["db"])))
					}
				}
			}
			out = append(out, UserInfo{
				Name:     fmtCell(m["user"]),
				Database: fmtCell(m["db"]),
				Kind:     "user",
				CanLogin: boolPtr(true),
				Roles:    roles,
			})
		}
	}
	return out, nil
}

func listMongoRoles(ctx context.Context, conn driver.PinnedConn) ([]RoleInfo, error) {
	runner, ok := conn.Document().(driver.MongoCommandRunner)
	if !ok || runner == nil {
		return nil, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前 MongoDB 驱动未启用管理命令")
	}
	doc, err := runner.RunCommand(ctx, "admin", bson.D{{Key: "rolesInfo", Value: 1}, {Key: "showBuiltinRoles", Value: true}})
	if err != nil {
		return nil, err
	}
	var out []RoleInfo
	if arr, ok := doc["roles"].([]any); ok {
		for _, raw := range arr {
			m, ok := raw.(map[string]any)
			if !ok {
				continue
			}
			builtin, _ := m["isBuiltin"].(bool)
			out = append(out, RoleInfo{
				Name:     fmtCell(m["role"]),
				Database: fmtCell(m["db"]),
				Kind:     "role",
				Builtin:  builtin,
			})
		}
	}
	return out, nil
}

func inspectMongoGrants(ctx context.Context, conn driver.PinnedConn, params InspectGrantsParams) (InspectGrantsResult, error) {
	users, err := listMongoUsers(ctx, conn)
	if err != nil {
		return InspectGrantsResult{}, err
	}
	principal := UserInfo{Name: params.PrincipalName, Kind: "user"}
	var grants []PrivilegeGrant
	for _, u := range users {
		if u.Name == params.PrincipalName {
			principal = u
			if len(u.Roles) > 0 {
				grants = append(grants, PrivilegeGrant{
					Scope:      "database",
					Database:   u.Database,
					Privileges: u.Roles,
				})
			}
			break
		}
	}
	if grants == nil {
		grants = []PrivilegeGrant{}
	}
	return InspectGrantsResult{
		Principal:           principal,
		Grants:              grants,
		AvailablePrivileges: []string{"read", "readWrite", "dbAdmin", "userAdmin", "dbOwner", "clusterAdmin", "root"},
	}, nil
}

func listRedisACLUsers(ctx context.Context, conn driver.PinnedConn) ([]UserInfo, error) {
	rawExec, ok := conn.KV().(driver.RedisRawExecutor)
	if !ok || rawExec == nil {
		return nil, rpc.Error("DB_ADMIN_UNSUPPORTED", "当前 Redis 驱动未启用 ACL 命令通道")
	}
	res, err := rawExec.RawDo(ctx, "ACL", "LIST")
	if err != nil {
		// Fall back to ACL USERS if ACL LIST is restricted
		uRes, uErr := rawExec.RawDo(ctx, "ACL", "USERS")
		if uErr != nil {
			return nil, err
		}
		var out []UserInfo
		for _, name := range toStringSlice(uRes) {
			out = append(out, UserInfo{Name: name, Kind: "user", CanLogin: boolPtr(true)})
		}
		return out, nil
	}
	lines := toStringSlice(res)
	out := make([]UserInfo, 0, len(lines))
	for _, line := range lines {
		if u, ok := parseRedisACLListLine(line); ok {
			out = append(out, u)
		}
	}
	return out, nil
}

func parseRedisACLListLine(line string) (UserInfo, bool) {
	fields := strings.Fields(strings.TrimSpace(line))
	if len(fields) < 2 || !strings.EqualFold(fields[0], "user") {
		return UserInfo{}, false
	}
	u := UserInfo{
		Name:     fields[1],
		Kind:     "user",
		CanLogin: boolPtr(true),
	}
	var safeRules []string
	for _, tok := range fields[2:] {
		switch {
		case tok == "off":
			u.Locked = true
			u.CanLogin = boolPtr(false)
			safeRules = append(safeRules, tok)
		case tok == "on":
			u.Locked = false
			u.CanLogin = boolPtr(true)
			safeRules = append(safeRules, tok)
		case strings.HasPrefix(tok, "#") || strings.HasPrefix(tok, ">"):
			// Never leak password hashes or plaintext passwords from ACL LIST
			safeRules = append(safeRules, "#***")
		default:
			if tok == "+@all" || tok == "allcommands" {
				u.Superuser = true
			}
			safeRules = append(safeRules, tok)
		}
	}
	u.ACLRules = safeRules
	return u, true
}

func inspectRedisACLGrants(ctx context.Context, conn driver.PinnedConn, params InspectGrantsParams) (InspectGrantsResult, error) {
	users, err := listRedisACLUsers(ctx, conn)
	if err != nil {
		return InspectGrantsResult{}, err
	}
	principal := UserInfo{Name: params.PrincipalName, Kind: "user"}
	var grants []PrivilegeGrant
	var rawCmds []string
	for _, u := range users {
		if u.Name == params.PrincipalName {
			principal = u
			grants = append(grants, PrivilegeGrant{
				Scope:        "redis_acl",
				Privileges:   u.ACLRules,
				RawStatement: "ACL SETUSER " + u.Name + " " + strings.Join(u.ACLRules, " "),
			})
			rawCmds = append(rawCmds, "ACL SETUSER "+u.Name+" "+strings.Join(u.ACLRules, " "))
			break
		}
	}
	if grants == nil {
		grants = []PrivilegeGrant{}
	}
	return InspectGrantsResult{
		Principal:           principal,
		Grants:              grants,
		AvailablePrivileges: []string{"+@all", "+@read", "+@write", "+@admin", "+@dangerous", "-@dangerous", "~*", "&*", "on", "off", "nopass"},
		RawCommands:         rawCmds,
	}, nil
}

func toStringSlice(v any) []string {
	switch x := v.(type) {
	case []string:
		return x
	case []any:
		out := make([]string, 0, len(x))
		for _, item := range x {
			out = append(out, fmtCell(item))
		}
		return out
	case string:
		if strings.TrimSpace(x) == "" {
			return nil
		}
		return strings.Split(strings.ReplaceAll(x, "\r\n", "\n"), "\n")
	default:
		return nil
	}
}

func toBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case int:
		return x != 0
	case int64:
		return x != 0
	case string:
		low := strings.ToLower(strings.TrimSpace(x))
		return low == "true" || low == "t" || low == "1" || low == "y" || low == "yes"
	default:
		return false
	}
}
