package driver

import (
	"context"
	"database/sql"
	"fmt"
	"regexp"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/rpc"
)

type sqlQueryable interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, query string, args ...any) *sql.Row
	ExecContext(ctx context.Context, query string, args ...any) (sql.Result, error)
}

var reSafeSavepoint = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]{0,63}$`)

func isSafeSavepointName(name string) bool {
	return reSafeSavepoint.MatchString(name)
}

func scanRowsAsMaps(rows *sql.Rows) ([]map[string]any, error) {
	cols, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	var out []map[string]any
	vals := make([]any, len(cols))
	ptrs := make([]any, len(cols))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	for rows.Next() {
		for i := range vals {
			vals[i] = nil
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		m := make(map[string]any, len(cols))
		for i, c := range cols {
			switch v := vals[i].(type) {
			case []byte:
				m[c] = string(v)
			default:
				m[c] = v
			}
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

func sqlMentionsIdentifier(sqlText, ident string) bool {
	if strings.TrimSpace(sqlText) == "" || strings.TrimSpace(ident) == "" {
		return false
	}
	pat := `(?i)(?:^|[^a-zA-Z0-9_])["` + "`" + `\[]?` + regexp.QuoteMeta(ident) + `["` + "`" + `\]]?(?:[^a-zA-Z0-9_]|$)`
	re, err := regexp.Compile(pat)
	if err != nil {
		return strings.Contains(strings.ToLower(sqlText), strings.ToLower(ident))
	}
	return re.MatchString(sqlText)
}

// --- SQLite MaintainObject & Dependencies ---

func (i *sqliteIntrospector) MaintainObject(ctx context.Context, database, _, objectKind, objectName, action string) (MaintainObjectResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(action))
	if database == "" {
		database = "main"
	}
	target := ""
	if strings.TrimSpace(objectName) != "" {
		target = i.dialect.QuoteTable(database, "", objectName)
	}

	var stmt string
	var returnsRows bool
	switch act {
	case "analyze":
		if target != "" && (objectKind == "table" || objectKind == "index") {
			stmt = "ANALYZE " + target
		} else {
			stmt = "ANALYZE"
		}
	case "vacuum":
		stmt = "VACUUM"
	case "reindex":
		if target != "" && (objectKind == "table" || objectKind == "index") {
			stmt = "REINDEX " + target
		} else {
			stmt = "REINDEX"
		}
	case "optimize":
		stmt = "PRAGMA optimize"
	case "check":
		stmt = "PRAGMA integrity_check"
		returnsRows = true
	case "repair":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 不支持 REPAIR 操作，请使用 VACUUM / REINDEX 或通过 SQL 导出重建数据库")
	case "refresh_mview", "refresh_mview_concurrent":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 不支持物化视图刷新操作")
	case "enable_trigger", "disable_trigger":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 原生不支持单独启用或禁用触发器，请通过删除或重建触发器实现")
	case "enable_event", "disable_event":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "SQLite 不支持数据库定时事件（EVENT）")
	default:
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "不支持的对象维护操作类型："+act)
	}

	var resultRows []map[string]any
	if returnsRows {
		rows, err := i.q.QueryContext(ctx, stmt)
		if err != nil {
			return MaintainObjectResult{}, classifySQLiteErr(err)
		}
		defer rows.Close()
		resultRows, err = scanRowsAsMaps(rows)
		if err != nil {
			return MaintainObjectResult{}, classifySQLiteErr(err)
		}
	} else {
		if _, err := i.q.ExecContext(ctx, stmt); err != nil {
			return MaintainObjectResult{}, classifySQLiteErr(err)
		}
	}

	return MaintainObjectResult{
		OK:        true,
		Action:    act,
		Summary:   fmt.Sprintf("%s 执行完成", stmt),
		ElapsedMs: time.Since(start).Milliseconds(),
		Rows:      resultRows,
	}, nil
}

func (i *sqliteIntrospector) Dependencies(ctx context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	if database == "" {
		database = "main"
	}
	res := DependenciesResult{
		Object: ObjectRef{
			ConnectionID: connectionID,
			Database:     database,
			Schema:       schema,
			Kind:         objectKind,
			Name:         objectName,
		},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}
	if strings.TrimSpace(objectName) == "" {
		return res, rpc.Error("BAD_PARAMS", "查询对象依赖关系需要指定对象名称")
	}

	master := i.dialect.QuoteIdent(database) + ".sqlite_master"

	// 1. Outgoing references
	if objectKind == "table" {
		fkSQL := fmt.Sprintf("PRAGMA %s.foreign_key_list(%s)", i.dialect.QuoteIdent(database), i.dialect.QuoteIdent(objectName))
		if rows, err := i.q.QueryContext(ctx, fkSQL); err == nil {
			defer rows.Close()
			seen := map[string]bool{}
			for rows.Next() {
				var id, seq int
				var refTable, fromCol, toCol, onUpd, onDel, match string
				if err := rows.Scan(&id, &seq, &refTable, &fromCol, &toCol, &onUpd, &onDel, &match); err == nil {
					key := refTable + ":" + fromCol + "->" + toCol
					if !seen[key] {
						seen[key] = true
						res.References = append(res.References, DependencyEdge{
							Kind:     "table",
							Database: database,
							Name:     refTable,
							Relation: "foreign_key",
							Detail:   fmt.Sprintf("%s -> %s.%s", fromCol, refTable, toCol),
						})
					}
				}
			}
		}
	}

	// Collect all sqlite_master entries for bidirectional view/trigger/table checks
	type masterEntry struct {
		typ     string
		name    string
		tblName string
		sqlText string
	}
	var entries []masterEntry
	if rows, err := i.q.QueryContext(ctx, fmt.Sprintf(`SELECT type, name, tbl_name, COALESCE(sql, '') FROM %s WHERE name NOT LIKE 'sqlite_%%'`, master)); err == nil {
		defer rows.Close()
		for rows.Next() {
			var e masterEntry
			if err := rows.Scan(&e.typ, &e.name, &e.tblName, &e.sqlText); err == nil {
				entries = append(entries, e)
			}
		}
	}

	// If target is a view or trigger, detect which tables/views it references
	if objectKind == "view" || objectKind == "trigger" {
		for _, e := range entries {
			if e.typ == objectKind && strings.EqualFold(e.name, objectName) {
				if e.typ == "trigger" && e.tblName != "" {
					res.References = append(res.References, DependencyEdge{
						Kind:     "table",
						Database: database,
						Name:     e.tblName,
						Relation: "trigger",
						Detail:   fmt.Sprintf("ON %s", e.tblName),
					})
				}
				for _, cand := range entries {
					if (cand.typ == "table" || cand.typ == "view") && !strings.EqualFold(cand.name, objectName) {
						if e.typ == "trigger" && strings.EqualFold(cand.name, e.tblName) {
							continue
						}
						if sqlMentionsIdentifier(e.sqlText, cand.name) {
							rel := "view"
							if objectKind == "trigger" {
								rel = "trigger"
							}
							res.References = append(res.References, DependencyEdge{
								Kind:     cand.typ,
								Database: database,
								Name:     cand.name,
								Relation: rel,
								Detail:   fmt.Sprintf("referenced in %s %s", objectKind, objectName),
							})
						}
					}
				}
			}
		}
	}

	// 2. Incoming references (referencedBy)
	for _, e := range entries {
		if strings.EqualFold(e.name, objectName) && e.typ == objectKind {
			continue
		}
		switch e.typ {
		case "table":
			if objectKind != "table" {
				continue
			}
			fkSQL := fmt.Sprintf("PRAGMA %s.foreign_key_list(%s)", i.dialect.QuoteIdent(database), i.dialect.QuoteIdent(e.name))
			if rows, err := i.q.QueryContext(ctx, fkSQL); err == nil {
				seen := map[string]bool{}
				for rows.Next() {
					var id, seq int
					var refTable, fromCol, toCol, onUpd, onDel, match string
					if err := rows.Scan(&id, &seq, &refTable, &fromCol, &toCol, &onUpd, &onDel, &match); err == nil {
						if strings.EqualFold(refTable, objectName) {
							key := e.name + ":" + fromCol
							if !seen[key] {
								seen[key] = true
								res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
									Kind:     "table",
									Database: database,
									Name:     e.name,
									Relation: "foreign_key",
									Detail:   fmt.Sprintf("%s.%s -> %s.%s", e.name, fromCol, objectName, toCol),
								})
							}
						}
					}
				}
				_ = rows.Close()
			}
		case "view":
			if sqlMentionsIdentifier(e.sqlText, objectName) {
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
					Kind:     "view",
					Database: database,
					Name:     e.name,
					Relation: "view",
					Detail:   fmt.Sprintf("SELECT FROM %s", objectName),
				})
			}
		case "trigger":
			if strings.EqualFold(e.tblName, objectName) || sqlMentionsIdentifier(e.sqlText, objectName) {
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
					Kind:     "trigger",
					Database: database,
					Name:     e.name,
					Relation: "trigger",
					Detail:   fmt.Sprintf("ON %s", e.tblName),
				})
			}
		}
	}

	return res, nil
}

// --- MySQL / MariaDB MaintainObject & Dependencies ---

func (i *mysqlIntrospector) MaintainObject(ctx context.Context, database, _, objectKind, objectName, action string) (MaintainObjectResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(action))
	dbName := i.resolveDB(database)
	if strings.TrimSpace(objectName) == "" {
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "MySQL/MariaDB 对象维护操作需要指定对象名称")
	}
	target := i.dialect.QuoteTable(dbName, "", objectName)

	switch act {
	case "enable_event", "disable_event":
		verb := "ENABLE"
		if act == "disable_event" {
			verb = "DISABLE"
		}
		stmt := fmt.Sprintf("ALTER EVENT %s %s", target, verb)
		if _, err := i.q.ExecContext(ctx, stmt); err != nil {
			return MaintainObjectResult{}, classifyMySQLErr(err)
		}
		return MaintainObjectResult{
			OK:        true,
			Action:    act,
			Summary:   fmt.Sprintf("%s 执行完成", stmt),
			ElapsedMs: time.Since(start).Milliseconds(),
		}, nil
	case "enable_trigger", "disable_trigger":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "MySQL/MariaDB 原生不支持单独启用或禁用触发器，请通过删除或重建触发器实现")
	case "refresh_mview", "refresh_mview_concurrent":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "MySQL/MariaDB 原生不支持物化视图刷新操作")
	}

	var stmt string
	switch act {
	case "analyze":
		stmt = "ANALYZE TABLE " + target
	case "optimize":
		stmt = "OPTIMIZE TABLE " + target
	case "check":
		stmt = "CHECK TABLE " + target
	case "repair":
		stmt = "REPAIR TABLE " + target
	case "vacuum":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "MySQL/MariaDB 请使用 OPTIMIZE TABLE 回收碎片空间（不支持 VACUUM）")
	case "reindex":
		stmt = "OPTIMIZE TABLE " + target
	default:
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "不支持的对象维护操作类型："+act)
	}

	rows, err := i.q.QueryContext(ctx, stmt)
	if err != nil {
		return MaintainObjectResult{}, classifyMySQLErr(err)
	}
	defer rows.Close()
	resultRows, err := scanRowsAsMaps(rows)
	if err != nil {
		return MaintainObjectResult{}, classifyMySQLErr(err)
	}
	return MaintainObjectResult{
		OK:        true,
		Action:    act,
		Summary:   fmt.Sprintf("%s 完成", stmt),
		ElapsedMs: time.Since(start).Milliseconds(),
		Rows:      resultRows,
	}, nil
}

func (i *mysqlIntrospector) Dependencies(ctx context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	dbName := i.resolveDB(database)
	res := DependenciesResult{
		Object: ObjectRef{
			ConnectionID: connectionID,
			Database:     dbName,
			Schema:       schema,
			Kind:         objectKind,
			Name:         objectName,
		},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}
	if strings.TrimSpace(objectName) == "" || dbName == "" {
		return res, rpc.Error("BAD_PARAMS", "查询对象依赖关系需要指定数据库和对象名称")
	}

	// Outgoing foreign keys
	if objectKind == "table" {
		if rows, err := i.q.QueryContext(ctx, `SELECT DISTINCT CONSTRAINT_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME
			FROM information_schema.KEY_COLUMN_USAGE
			WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`, dbName, objectName); err == nil {
			defer rows.Close()
			for rows.Next() {
				var fkName, refDB, refTbl string
				if err := rows.Scan(&fkName, &refDB, &refTbl); err == nil {
					res.References = append(res.References, DependencyEdge{
						Kind:     "table",
						Database: refDB,
						Name:     refTbl,
						Relation: "foreign_key",
						Detail:   fkName,
					})
				}
			}
		}
	}

	// Incoming foreign keys
	if objectKind == "table" {
		if rows, err := i.q.QueryContext(ctx, `SELECT DISTINCT CONSTRAINT_NAME, TABLE_SCHEMA, TABLE_NAME
			FROM information_schema.KEY_COLUMN_USAGE
			WHERE REFERENCED_TABLE_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?`, dbName, objectName); err == nil {
			defer rows.Close()
			for rows.Next() {
				var fkName, tblDB, tblName string
				if err := rows.Scan(&fkName, &tblDB, &tblName); err == nil {
					res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
						Kind:     "table",
						Database: tblDB,
						Name:     tblName,
						Relation: "foreign_key",
						Detail:   fkName,
					})
				}
			}
		}
	}

	// Triggers attached to or referencing object
	if rows, err := i.q.QueryContext(ctx, `SELECT TRIGGER_NAME, EVENT_OBJECT_TABLE, COALESCE(ACTION_STATEMENT, '')
		FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = ?`, dbName); err == nil {
		defer rows.Close()
		for rows.Next() {
			var tName, objTbl, body string
			if err := rows.Scan(&tName, &objTbl, &body); err == nil {
				if objectKind == "trigger" && strings.EqualFold(tName, objectName) {
					res.References = append(res.References, DependencyEdge{
						Kind:     "table",
						Database: dbName,
						Name:     objTbl,
						Relation: "trigger",
						Detail:   "ON " + objTbl,
					})
				} else if strings.EqualFold(objTbl, objectName) || sqlMentionsIdentifier(body, objectName) {
					res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
						Kind:     "trigger",
						Database: dbName,
						Name:     tName,
						Relation: "trigger",
						Detail:   "ON " + objTbl,
					})
				}
			}
		}
	}

	// Views referencing object
	if rows, err := i.q.QueryContext(ctx, `SELECT TABLE_NAME, COALESCE(VIEW_DEFINITION, '')
		FROM information_schema.VIEWS WHERE TABLE_SCHEMA = ?`, dbName); err == nil {
		defer rows.Close()
		for rows.Next() {
			var vName, def string
			if err := rows.Scan(&vName, &def); err == nil {
				if !strings.EqualFold(vName, objectName) && sqlMentionsIdentifier(def, objectName) {
					res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
						Kind:     "view",
						Database: dbName,
						Name:     vName,
						Relation: "view",
						Detail:   "SELECT FROM " + objectName,
					})
				}
			}
		}
	}

	// Routines referencing object
	if rows, err := i.q.QueryContext(ctx, `SELECT ROUTINE_NAME, LOWER(ROUTINE_TYPE), COALESCE(ROUTINE_DEFINITION, '')
		FROM information_schema.ROUTINES WHERE ROUTINE_SCHEMA = ?`, dbName); err == nil {
		defer rows.Close()
		for rows.Next() {
			var rName, rType, def string
			if err := rows.Scan(&rName, &rType, &def); err == nil {
				if !strings.EqualFold(rName, objectName) && sqlMentionsIdentifier(def, objectName) {
					res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
						Kind:     rType,
						Database: dbName,
						Name:     rName,
						Relation: "routine",
						Detail:   rType + " body",
					})
				}
			}
		}
	}

	return res, nil
}

// --- PostgreSQL MaintainObject & Dependencies ---

func (i *pgIntrospector) MaintainObject(ctx context.Context, _, schema, objectKind, objectName, action string) (MaintainObjectResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(action))
	sc := i.resolveSchema(schema)
	target := ""
	if strings.TrimSpace(objectName) != "" {
		target = i.dialect.QuoteTable("", sc, objectName)
	}

	var stmt string
	switch act {
	case "analyze":
		if target != "" {
			stmt = "ANALYZE " + target
		} else {
			stmt = "ANALYZE"
		}
	case "vacuum":
		if target != "" {
			stmt = "VACUUM (ANALYZE) " + target
		} else {
			stmt = "VACUUM (ANALYZE)"
		}
	case "optimize":
		if target != "" {
			stmt = "VACUUM (ANALYZE) " + target
		} else {
			stmt = "VACUUM (ANALYZE)"
		}
	case "reindex":
		if target != "" {
			if objectKind == "index" {
				stmt = "REINDEX INDEX " + target
			} else {
				stmt = "REINDEX TABLE " + target
			}
		} else {
			stmt = "REINDEX SCHEMA " + i.dialect.QuoteIdent(sc)
		}
	case "refresh_mview":
		if target == "" {
			return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "刷新物化视图需要指定视图名称")
		}
		stmt = "REFRESH MATERIALIZED VIEW " + target
	case "refresh_mview_concurrent":
		if target == "" {
			return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "并发刷新物化视图需要指定视图名称")
		}
		stmt = "REFRESH MATERIALIZED VIEW CONCURRENTLY " + target
	case "enable_trigger", "disable_trigger":
		trigName := strings.TrimSpace(objectName)
		if trigName == "" {
			return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "启停触发器需要指定触发器名称")
		}
		var tblName string
		if tbl, trg, ok := strings.Cut(trigName, "."); ok && tbl != "" && trg != "" {
			tblName = tbl
			trigName = trg
		} else {
			if qErr := i.q.QueryRow(ctx, `SELECT c.relname FROM pg_trigger t
				JOIN pg_class c ON c.oid = t.tgrelid
				JOIN pg_namespace n ON n.oid = c.relnamespace
				WHERE NOT t.tgisinternal AND n.nspname = $1 AND t.tgname = $2 LIMIT 1`, sc, trigName).Scan(&tblName); qErr != nil {
				return MaintainObjectResult{}, rpc.Error("DB_NOT_FOUND", fmt.Sprintf("未在 PostgreSQL Schema %s 中找到触发器 %s", sc, trigName))
			}
		}
		verb := "ENABLE"
		if act == "disable_trigger" {
			verb = "DISABLE"
		}
		stmt = fmt.Sprintf("ALTER TABLE %s %s TRIGGER %s", i.dialect.QuoteTable("", sc, tblName), verb, i.dialect.QuoteIdent(trigName))
	case "enable_event", "disable_event":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "PostgreSQL 不支持数据库定时事件（EVENT）")
	case "check", "repair":
		return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "PostgreSQL 原生不支持 CHECK/REPAIR TABLE，请使用 VACUUM / ANALYZE / REINDEX")
	default:
		return MaintainObjectResult{}, rpc.Error("BAD_PARAMS", "不支持的对象维护操作类型："+act)
	}

	if _, err := i.q.Exec(ctx, stmt); err != nil {
		return MaintainObjectResult{}, classifyPGErr(err)
	}
	return MaintainObjectResult{
		OK:        true,
		Action:    act,
		Summary:   fmt.Sprintf("%s 执行完成", stmt),
		ElapsedMs: time.Since(start).Milliseconds(),
	}, nil
}

func (i *pgIntrospector) Dependencies(ctx context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	sc := i.resolveSchema(schema)
	res := DependenciesResult{
		Object: ObjectRef{
			ConnectionID: connectionID,
			Database:     database,
			Schema:       sc,
			Kind:         objectKind,
			Name:         objectName,
		},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}
	if strings.TrimSpace(objectName) == "" {
		return res, rpc.Error("BAD_PARAMS", "查询对象依赖关系需要指定对象名称")
	}

	// Outgoing foreign keys
	if rows, err := i.q.Query(ctx, `SELECT c.conname, fn.nspname, fc.relname
		FROM pg_constraint c
		JOIN pg_class cl ON cl.oid = c.conrelid
		JOIN pg_namespace n ON n.oid = cl.relnamespace
		JOIN pg_class fc ON fc.oid = c.confrelid
		JOIN pg_namespace fn ON fn.oid = fc.relnamespace
		WHERE c.contype = 'f' AND n.nspname = $1 AND cl.relname = $2`, sc, objectName); err == nil {
		defer rows.Close()
		for rows.Next() {
			var fkName, refSc, refTbl string
			if err := rows.Scan(&fkName, &refSc, &refTbl); err == nil {
				res.References = append(res.References, DependencyEdge{
					Kind:     "table",
					Database: database,
					Schema:   refSc,
					Name:     refTbl,
					Relation: "foreign_key",
					Detail:   fkName,
				})
			}
		}
	}

	// Incoming foreign keys
	if rows, err := i.q.Query(ctx, `SELECT c.conname, sn.nspname, sc_tbl.relname
		FROM pg_constraint c
		JOIN pg_class sc_tbl ON sc_tbl.oid = c.conrelid
		JOIN pg_namespace sn ON sn.oid = sc_tbl.relnamespace
		JOIN pg_class fc ON fc.oid = c.confrelid
		JOIN pg_namespace fn ON fn.oid = fc.relnamespace
		WHERE c.contype = 'f' AND fn.nspname = $1 AND fc.relname = $2`, sc, objectName); err == nil {
		defer rows.Close()
		for rows.Next() {
			var fkName, srcSc, srcTbl string
			if err := rows.Scan(&fkName, &srcSc, &srcTbl); err == nil {
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
					Kind:     "table",
					Database: database,
					Schema:   srcSc,
					Name:     srcTbl,
					Relation: "foreign_key",
					Detail:   fkName,
				})
			}
		}
	}

	// Views / materialized views depending on this object
	if rows, err := i.q.Query(ctx, `SELECT DISTINCT vn.nspname, vc.relname, vc.relkind::text
		FROM pg_depend d
		JOIN pg_rewrite rw ON rw.oid = d.objid
		JOIN pg_class vc ON vc.oid = rw.ev_class
		JOIN pg_namespace vn ON vn.oid = vc.relnamespace
		JOIN pg_class rc ON rc.oid = d.refobjid
		JOIN pg_namespace rn ON rn.oid = rc.relnamespace
		WHERE rn.nspname = $1 AND rc.relname = $2 AND vc.oid <> rc.oid`, sc, objectName); err == nil {
		defer rows.Close()
		for rows.Next() {
			var vSc, vName, rKind string
			if err := rows.Scan(&vSc, &vName, &rKind); err == nil {
				k := "view"
				if rKind == "m" {
					k = "materialized_view"
				}
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
					Kind:     k,
					Database: database,
					Schema:   vSc,
					Name:     vName,
					Relation: "view",
					Detail:   "pg_depend",
				})
			}
		}
	}

	// Objects this view depends on
	if objectKind == "view" || objectKind == "materialized_view" {
		if rows, err := i.q.Query(ctx, `SELECT DISTINCT rn.nspname, rc.relname, rc.relkind::text
			FROM pg_depend d
			JOIN pg_rewrite rw ON rw.oid = d.objid
			JOIN pg_class vc ON vc.oid = rw.ev_class
			JOIN pg_namespace vn ON vn.oid = vc.relnamespace
			JOIN pg_class rc ON rc.oid = d.refobjid
			JOIN pg_namespace rn ON rn.oid = rc.relnamespace
			WHERE vn.nspname = $1 AND vc.relname = $2 AND vc.oid <> rc.oid AND rc.relkind IN ('r','v','m')`, sc, objectName); err == nil {
			defer rows.Close()
			for rows.Next() {
				var rSc, rName, rKind string
				if err := rows.Scan(&rSc, &rName, &rKind); err == nil {
					k := "table"
					if rKind == "v" {
						k = "view"
					} else if rKind == "m" {
						k = "materialized_view"
					}
					res.References = append(res.References, DependencyEdge{
						Kind:     k,
						Database: database,
						Schema:   rSc,
						Name:     rName,
						Relation: "view",
						Detail:   "pg_depend",
					})
				}
			}
		}
	}

	// Triggers attached to this table
	if rows, err := i.q.Query(ctx, `SELECT t.tgname, p.proname
		FROM pg_trigger t
		JOIN pg_class c ON c.oid = t.tgrelid
		JOIN pg_namespace n ON n.oid = c.relnamespace
		JOIN pg_proc p ON p.oid = t.tgfoid
		WHERE NOT t.tgisinternal AND n.nspname = $1 AND c.relname = $2`, sc, objectName); err == nil {
		defer rows.Close()
		for rows.Next() {
			var tgName, fnName string
			if err := rows.Scan(&tgName, &fnName); err == nil {
				res.ReferencedBy = append(res.ReferencedBy, DependencyEdge{
					Kind:     "trigger",
					Database: database,
					Schema:   sc,
					Name:     tgName,
					Relation: "trigger",
					Detail:   "EXECUTE FUNCTION " + fnName,
				})
			}
		}
	}

	return res, nil
}

// --- Redis stubs for MaintainObject & Dependencies ---

func (i *redisIntrospector) MaintainObject(_ context.Context, _, _, _, _, _ string) (MaintainObjectResult, error) {
	return MaintainObjectResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "Redis 不支持关系型对象维护操作，请使用 Redis 命令控制台")
}

func (i *redisIntrospector) Dependencies(_ context.Context, connectionID, database, schema, objectKind, objectName string) (DependenciesResult, error) {
	return DependenciesResult{
		Object: ObjectRef{
			ConnectionID: connectionID,
			Database:     database,
			Schema:       schema,
			Kind:         objectKind,
			Name:         objectName,
		},
		References:   []DependencyEdge{},
		ReferencedBy: []DependencyEdge{},
	}, nil
}
