package dbms

import (
	"context"
	"encoding/json"
	"path"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/jobs"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// --- db.meta.* helpers & handlers ---

type metaTarget struct {
	intro    driver.MetaIntrospector
	dialect  driver.Dialect
	readOnly bool
	engine   string
	connID   string
	database string
	schema   string
	release  func()
}

func (s *Service) resolveMetaTargetWithContext(ctx context.Context, connID, sessionID, database, schema string, inheritSessionDB bool) (metaTarget, error) {
	var sess *session.PinnedSession
	var sessReadOnly bool
	if sessionID != "" {
		var err error
		sess, err = s.sessions.Get(sessionID)
		if err != nil {
			return metaTarget{}, err
		}
		sessReadOnly = sess.Conn.ReadOnly()
		if connID == "" {
			connID = sess.ConnectionID
		}
		if inheritSessionDB {
			if strings.TrimSpace(database) == "" {
				database = sess.Conn.DatabaseName()
			}
			if strings.TrimSpace(schema) == "" {
				schema = sess.Conn.SchemaName()
			}
		}
	}

	if connID != "" && s.store != nil {
		conn, err := s.store.GetDbConnection(ctx, connID)
		if err == nil {
			effectiveDB := strings.TrimSpace(database)
			if effectiveDB == "" {
				effectiveDB = strings.TrimSpace(conn.DatabaseName)
			}
			// For Oracle/DM8, DatabaseName is the TNS service name/SID rather than a switchable catalog.
			poolDB := effectiveDB
			if fam := driver.BaseSQLFamily(conn.Engine); fam == "oracle" || fam == "dm" {
				poolDB = strings.TrimSpace(conn.DatabaseName)
			}
			readOnly := conn.ReadOnly || sessReadOnly
			if pool, ok := s.sessions.Pools.PeekForDB(conn.ID, poolDB, conn.UpdatedAt); ok {
				if pool.Introspector() == nil {
					return metaTarget{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该引擎不支持元数据内省")
				}
				return metaTarget{
					intro:    pool.Introspector(),
					dialect:  pool.Dialect(),
					readOnly: readOnly,
					engine:   conn.Engine,
					connID:   conn.ID,
					database: database,
					schema:   schema,
					release:  func() {},
				}, nil
			}
			cfg, cfgErr := s.resolveConfigFromModel(ctx, conn, nil, poolDB, schema, false)
			if cfgErr != nil {
				return metaTarget{}, cfgErr
			}
			pool, pErr := s.sessions.Pools.Get(ctx, cfg, conn.UpdatedAt)
			if pErr != nil {
				if cfg.Dialer != nil && cfg.Dialer.Close != nil {
					cfg.Dialer.Close()
				}
				return metaTarget{}, pErr
			}
			if pool.Introspector() == nil {
				return metaTarget{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该引擎不支持元数据内省")
			}
			return metaTarget{
				intro:    pool.Introspector(),
				dialect:  pool.Dialect(),
				readOnly: readOnly,
				engine:   conn.Engine,
				connID:   conn.ID,
				database: database,
				schema:   schema,
				release:  func() {},
			}, nil
		}
		if sess == nil {
			return metaTarget{}, err
		}
	}

	// Only fall back to sess.Conn.Introspector() when connID is empty or missing from s.store (e.g., synthetic tests).
	if sess != nil {
		if sess.Conn.Introspector() == nil {
			return metaTarget{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该引擎不支持元数据内省")
		}
		release, lockErr := s.acquireSessionOp(ctx, sess, true)
		if lockErr != nil {
			return metaTarget{}, lockErr
		}
		return metaTarget{
			intro:    sess.Conn.Introspector(),
			dialect:  sess.Conn.Dialect(),
			readOnly: sess.Conn.ReadOnly(),
			engine:   sess.Engine,
			connID:   sess.ConnectionID,
			database: database,
			schema:   schema,
			release:  release,
		}, nil
	}

	return metaTarget{}, rpc.Error("DB_NOT_FOUND", "找不到指定的数据库连接")
}

func (s *Service) resolveMetaTarget(ctx context.Context, connID, sessionID, database, schema string) (driver.MetaIntrospector, driver.Dialect, bool, string, error) {
	t, err := s.resolveMetaTargetWithContext(ctx, connID, sessionID, database, schema, true)
	if err != nil {
		return nil, nil, false, "", err
	}
	if t.release != nil {
		t.release()
	}
	return t.intro, t.dialect, t.readOnly, t.engine, nil
}

func isSystemDatabase(engine, dbName string) bool {
	n := strings.ToLower(strings.TrimSpace(dbName))
	if n == "" {
		return false
	}
	switch driver.BaseSQLFamily(engine) {
	case "mysql", "mariadb":
		switch n {
		case "information_schema", "mysql", "performance_schema", "sys", "metrics_schema", "oceanbase":
			return true
		}
	case "postgresql":
		switch n {
		case "pg_catalog", "information_schema", "template0", "template1", "pg_toast",
			"sys_catalog", "dbe_perf", "snapshot", "blockchain", "cstore", "db4ai", "pkg_service", "sqladvisor":
			return true
		}
	case "mssql":
		switch n {
		case "master", "model", "msdb", "tempdb", "resource":
			return true
		}
	case "oracle", "dm":
		switch n {
		case "sys", "system", "sysaux", "outln", "xdb", "ctxsys", "mdsys", "ordsys",
			"anonymous", "dbsnmp", "wmsys", "appqossys", "audsys", "gsmadmin_internal",
			"ojvmsys", "sysbackup", "sysdg", "syskm", "sysrac", "sys$umf":
			return true
		}
	case "clickhouse":
		switch n {
		case "system", "information_schema":
			return true
		}
	case "mongodb":
		switch n {
		case "admin", "local", "config":
			return true
		}
	case "sqlite":
		if n == "temp" {
			return true
		}
	}
	return false
}

func matchesDBPatternList(name string, patterns []string) bool {
	ln := strings.ToLower(strings.TrimSpace(name))
	for _, pat := range patterns {
		lp := strings.ToLower(strings.TrimSpace(pat))
		if lp == "" {
			continue
		}
		if lp == ln {
			return true
		}
		if strings.ContainsAny(lp, "*?[") {
			if ok, err := path.Match(lp, ln); err == nil && ok {
				return true
			}
		}
	}
	return false
}

func hasDatabaseFilters(conn state.DbConnection) bool {
	meta := driver.ParseConnectionMetaOptions(conn.OptionsJSON)
	return meta.HideSystemDatabases || len(meta.DatabaseWhitelist) > 0 || len(meta.DatabaseBlacklist) > 0
}

func filterDatabaseObjects(conn state.DbConnection, items []driver.ObjectSummary) []driver.ObjectSummary {
	meta := driver.ParseConnectionMetaOptions(conn.OptionsJSON)
	if !meta.HideSystemDatabases && len(meta.DatabaseWhitelist) == 0 && len(meta.DatabaseBlacklist) == 0 {
		return items
	}
	out := make([]driver.ObjectSummary, 0, len(items))
	for _, it := range items {
		if len(meta.DatabaseWhitelist) > 0 && !matchesDBPatternList(it.Name, meta.DatabaseWhitelist) {
			continue
		}
		if len(meta.DatabaseBlacklist) > 0 && matchesDBPatternList(it.Name, meta.DatabaseBlacklist) {
			continue
		}
		if meta.HideSystemDatabases && isSystemDatabase(conn.Engine, it.Name) {
			continue
		}
		out = append(out, it)
	}
	return out
}

func (s *Service) handleMeta(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.meta.listObjects":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			Kind         string `json:"kind"`
			Filter       string `json:"filter"`
			Limit        int    `json:"limit"`
			Offset       int    `json:"offset"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		isDatabaseList := strings.EqualFold(strings.TrimSpace(p.Kind), "database")
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, !isDatabaseList)
		if err != nil {
			return nil, err
		}
		defer target.release()

		// When listing databases and connection defines whitelist/blacklist/hideSystemDatabases,
		// fetch full list before filtering and re-paginate accurately.
		if isDatabaseList {
			connID := target.connID
			if connID != "" {
				if connModel, cErr := s.store.GetDbConnection(ctx, connID); cErr == nil && hasDatabaseFilters(connModel) {
					allItems, _, _, lErr := target.intro.ListObjects(ctx, target.database, target.schema, p.Kind, p.Filter, 10000, 0)
					if lErr != nil {
						return nil, lErr
					}
					filtered := filterDatabaseObjects(connModel, allItems)
					total := len(filtered)
					off := max(p.Offset, 0)
					if off > total {
						off = total
					}
					end := total
					if p.Limit > 0 && off+p.Limit < end {
						end = off + p.Limit
					}
					page := filtered[off:end]
					if page == nil {
						page = []driver.ObjectSummary{}
					}
					return map[string]any{"items": page, "total": total, "hasMore": end < total}, nil
				}
			}
		}

		items, total, hasMore, err := target.intro.ListObjects(ctx, target.database, target.schema, p.Kind, p.Filter, p.Limit, p.Offset)
		if err != nil {
			return nil, err
		}
		if items == nil {
			items = []driver.ObjectSummary{}
		}
		return map[string]any{"items": items, "total": total, "hasMore": hasMore}, nil

	case "db.meta.inspectObject":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			Kind         string `json:"kind"`
			Name         string `json:"name"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		return target.intro.InspectObject(ctx, target.database, target.schema, p.Kind, p.Name)

	case "db.meta.getDDL":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			Kind         string `json:"kind"`
			Name         string `json:"name"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		ddl, err := target.intro.GetDDL(ctx, target.database, target.schema, p.Kind, p.Name)
		if err != nil {
			return nil, err
		}
		return map[string]string{"ddl": ddl, "dialect": target.engine}, nil

	case "db.meta.previewDDL":
		var p struct {
			ConnectionID string               `json:"connectionId"`
			SessionID    string               `json:"sessionId"`
			Spec         driver.DDLChangeSpec `json:"spec"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		conn, err := s.store.GetDbConnection(ctx, p.ConnectionID)
		if err != nil {
			return nil, err
		}
		drv, err := driver.Get(conn.Engine)
		if err != nil {
			return nil, err
		}
		return driver.PreviewDDL(drv.Dialect(), p.Spec)

	case "db.meta.applyDDL":
		var p struct {
			ConnectionID string               `json:"connectionId"`
			SessionID    string               `json:"sessionId"`
			Spec         driver.DDLChangeSpec `json:"spec"`
			Confirmed    bool                 `json:"confirmed"`
			ExpectedSQL  string               `json:"expectedSql"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if !p.Confirmed {
			return nil, rpc.Error("DB_CONFIRM_REQUIRED", "执行 DDL 结构变更前必须显式确认")
		}
		connModel, err := s.store.GetDbConnection(ctx, p.ConnectionID)
		if err != nil {
			return nil, err
		}
		if connModel.ReadOnly {
			return nil, rpc.Error("DB_READ_ONLY", "当前连接处于只读模式，已拦截 DDL 变更")
		}
		drv, err := driver.Get(connModel.Engine)
		if err != nil {
			return nil, err
		}
		preview, err := driver.PreviewDDL(drv.Dialect(), p.Spec)
		if err != nil {
			return nil, err
		}
		if strings.TrimSpace(p.ExpectedSQL) != "" && strings.TrimSpace(p.ExpectedSQL) != strings.TrimSpace(preview.SQL) {
			return nil, rpc.Error("DIGEST_MISMATCH", "DDL 预览内容已变化，请重新预览并确认")
		}

		start := time.Now()
		var sess *session.PinnedSession
		var pinnedConn driver.PinnedConn
		var cleanup func()
		if p.SessionID != "" {
			var err error
			sess, err = s.sessions.Get(p.SessionID)
			if err != nil {
				return nil, err
			}
			if sess.Conn.ReadOnly() {
				return nil, rpc.Error("DB_READ_ONLY", "当前会话处于只读模式，已拦截 DDL 变更")
			}
			release, lockErr := s.acquireSessionOp(ctx, sess, true)
			if lockErr != nil {
				return nil, lockErr
			}
			cleanup = release
			pinnedConn = sess.Conn
		} else {
			dbOverride := p.Spec.Database
			schemaOverride := p.Spec.Schema
			if p.Spec.Action == "create_database" {
				dbOverride = ""
				schemaOverride = ""
			} else if p.Spec.Action == "create_schema" {
				schemaOverride = ""
			}
			cfg, err := s.resolveConfigFromModel(ctx, connModel, nil, dbOverride, schemaOverride, false)
			if err != nil {
				return nil, err
			}
			pinned, err := drv.OpenPinned(ctx, cfg)
			if err != nil {
				if cfg.Dialer != nil && cfg.Dialer.Close != nil {
					cfg.Dialer.Close()
				}
				return nil, err
			}
			cleanup = func() { _ = pinned.Close() }
			pinnedConn = pinned
		}
		if cleanup != nil {
			defer cleanup()
		}

		executed, execErr := executeDDLStatementsSafely(ctx, pinnedConn, preview.Statements)
		if sess != nil {
			s.sessions.EmitState(sess, "")
		}
		if execErr != nil {
			return nil, execErr
		}

		s.invalidateCompletion(p.ConnectionID)
		elapsed := time.Since(start).Milliseconds()
		_, _ = s.store.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
			ConnectionID:   connModel.ID,
			ConnectionName: connModel.Name,
			Engine:         connModel.Engine,
			DatabaseName:   p.Spec.Database,
			SQLPreview:     sqlutil.RedactSQL(preview.SQL),
			Status:         "succeeded",
			ElapsedMs:      elapsed,
		})
		return map[string]any{
			"ok":                 true,
			"statementsExecuted": executed,
			"elapsedMs":          elapsed,
			"warnings":           preview.Warnings,
		}, nil

	case "db.meta.dropObject":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			Kind         string `json:"kind"`
			Name         string `json:"name"`
			Cascade      bool   `json:"cascade"`
			IfExists     bool   `json:"ifExists"`
			Confirmed    bool   `json:"confirmed"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if !p.Confirmed {
			return nil, rpc.Error("DB_CONFIRM_REQUIRED", "删除数据库对象属于高危操作，请显式确认")
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		if target.readOnly {
			return nil, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截删除操作")
		}
		start := time.Now()
		ddl, err := target.intro.DropObject(ctx, target.database, target.schema, p.Kind, p.Name, p.Cascade, p.IfExists)
		if err != nil {
			return nil, err
		}
		s.invalidateCompletion(target.connID)
		return map[string]any{"ok": true, "ddl": ddl, "elapsedMs": time.Since(start).Milliseconds()}, nil

	case "db.meta.renameObject":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			Kind         string `json:"kind"`
			Name         string `json:"name"`
			NewName      string `json:"newName"`
			Confirmed    bool   `json:"confirmed"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if !p.Confirmed {
			return nil, rpc.Error("DB_CONFIRM_REQUIRED", "重命名数据库对象需要显式确认")
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		if target.readOnly {
			return nil, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截重命名操作")
		}
		start := time.Now()
		ddl, err := target.intro.RenameObject(ctx, target.database, target.schema, p.Kind, p.Name, p.NewName)
		if err != nil {
			return nil, err
		}
		s.invalidateCompletion(target.connID)
		return map[string]any{"ok": true, "ddl": ddl, "elapsedMs": time.Since(start).Milliseconds()}, nil

	case "db.meta.truncateTable":
		var p struct {
			ConnectionID    string `json:"connectionId"`
			SessionID       string `json:"sessionId"`
			Database        string `json:"database"`
			Schema          string `json:"schema"`
			Name            string `json:"name"`
			Cascade         bool   `json:"cascade"`
			RestartIdentity bool   `json:"restartIdentity"`
			Confirmed       bool   `json:"confirmed"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if !p.Confirmed {
			return nil, rpc.Error("DB_CONFIRM_REQUIRED", "清空数据表（TRUNCATE）将永久删除全表数据，请显式确认")
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		if target.readOnly {
			return nil, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截清空表操作")
		}
		start := time.Now()
		ddl, err := target.intro.TruncateTable(ctx, target.database, target.schema, p.Name, p.Cascade, p.RestartIdentity)
		if err != nil {
			return nil, err
		}
		return map[string]any{"ok": true, "ddl": ddl, "elapsedMs": time.Since(start).Milliseconds()}, nil

	case "db.meta.completionIndex":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			ForceRefresh bool   `json:"forceRefresh"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		effConnID, effDB, effSchema := p.ConnectionID, p.Database, p.Schema
		if p.SessionID != "" {
			sess, sErr := s.sessions.Get(p.SessionID)
			if sErr != nil {
				return nil, sErr
			}
			if effConnID == "" {
				effConnID = sess.ConnectionID
			}
			if strings.TrimSpace(effDB) == "" {
				effDB = sess.Conn.DatabaseName()
			}
			if strings.TrimSpace(effSchema) == "" {
				effSchema = sess.Conn.SchemaName()
			}
		}
		cacheKey := completionCacheKey{connID: effConnID, db: effDB, schema: effSchema}
		if !p.ForceRefresh {
			if cached, ok := s.getCompletionCache(cacheKey); ok {
				return cached, nil
			}
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		idx, err := target.intro.BuildCompletionIndex(ctx, target.connID, target.database, target.schema)
		if err != nil {
			return nil, err
		}
		cacheKey = completionCacheKey{connID: target.connID, db: target.database, schema: target.schema}
		s.putCompletionCache(cacheKey, idx)
		return idx, nil

	case "db.meta.maintainObject":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			ObjectKind   string `json:"objectKind"`
			ObjectName   string `json:"objectName"`
			Action       string `json:"action"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		act := strings.ToLower(strings.TrimSpace(p.Action))
		if target.readOnly && act != "check" {
			return nil, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截数据库维护操作")
		}
		return target.intro.MaintainObject(ctx, target.database, target.schema, p.ObjectKind, p.ObjectName, act)

	case "db.meta.dependencies":
		var p struct {
			ConnectionID string `json:"connectionId"`
			SessionID    string `json:"sessionId"`
			Database     string `json:"database"`
			Schema       string `json:"schema"`
			ObjectKind   string `json:"objectKind"`
			ObjectName   string `json:"objectName"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		target, err := s.resolveMetaTargetWithContext(ctx, p.ConnectionID, p.SessionID, p.Database, p.Schema, true)
		if err != nil {
			return nil, err
		}
		defer target.release()
		return target.intro.Dependencies(ctx, target.connID, target.database, target.schema, p.ObjectKind, p.ObjectName)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库元数据操作")
	}
}

// --- db.data.* handlers ---

func (s *Service) handleData(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.data.browse":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.DataBrowseSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		dbBefore, schemaBefore := sess.Conn.DatabaseName(), sess.Conn.SchemaName()
		reg := func(data []byte, binary bool, mime string) string {
			return s.sessions.Cells.Register(sess.ID, data, binary, mime)
		}
		res, err := driver.BrowseTable(ctx, sess.Conn, p.DataBrowseSpec, reg)
		if sess.Conn.DatabaseName() != dbBefore || sess.Conn.SchemaName() != schemaBefore {
			s.sessions.EmitState(sess, "")
		}
		return res, err

	case "db.data.lookupFk":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.LookupFKSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		dbBefore, schemaBefore := sess.Conn.DatabaseName(), sess.Conn.SchemaName()
		reg := func(data []byte, binary bool, mime string) string {
			return s.sessions.Cells.Register(sess.ID, data, binary, mime)
		}
		res, err := driver.LookupFK(ctx, sess.Conn, p.LookupFKSpec, reg)
		if sess.Conn.DatabaseName() != dbBefore || sess.Conn.SchemaName() != schemaBefore {
			s.sessions.EmitState(sess, "")
		}
		return res, err

	case "db.data.applyChanges":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.DataApplySpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		release, err := s.acquireSessionOp(ctx, sess, true)
		if err != nil {
			return nil, err
		}
		defer release()
		res, err := driver.ApplyChanges(ctx, sess.Conn, p.DataApplySpec)
		if err != nil {
			return nil, err
		}
		if !p.PreviewOnly && len(res.PreviewSQL) > 0 {
			_, _ = s.store.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
				ConnectionID:   sess.ConnectionID,
				ConnectionName: sess.ConnectionName,
				Engine:         sess.Engine,
				DatabaseName:   sess.Conn.DatabaseName(),
				SQLPreview:     sqlutil.RedactSQL(strings.Join(res.PreviewSQL, ";\n")),
				Status:         "succeeded",
				ElapsedMs:      res.ElapsedMs,
				AffectedRows:   int64(res.Inserted + res.Updated + res.Deleted),
			})
		}
		return res, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的表数据操作")
	}
}

// --- db.redis.* handlers ---

func (s *Service) handleRedis(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.redis.scanKeys":
		var p struct {
			SessionID   string `json:"sessionId"`
			DB          *int   `json:"db"`
			Pattern     string `json:"pattern"`
			KeyType     string `json:"keyType"`
			Cursor      string `json:"cursor"`
			Count       int    `json:"count"`
			IncludeMeta bool   `json:"includeMeta"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		return sess.Conn.KV().ScanKeys(ctx, p.DB, p.Pattern, p.KeyType, p.Cursor, p.Count, p.IncludeMeta)

	case "db.redis.getKey":
		var p struct {
			SessionID string `json:"sessionId"`
			DB        *int   `json:"db"`
			Key       string `json:"key"`
			Cursor    string `json:"cursor"`
			Match     string `json:"match"`
			Count     int    `json:"count"`
			Start     *int64 `json:"start"`
			Stop      *int64 `json:"stop"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		return sess.Conn.KV().GetKey(ctx, p.DB, p.Key, p.Cursor, p.Match, p.Count, p.Start, p.Stop)

	case "db.redis.mutateKey":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.RedisMutateSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		keyVal, err := sess.Conn.KV().MutateKey(ctx, p.RedisMutateSpec, sess.Conn.ReadOnly())
		if err != nil {
			return nil, err
		}
		out := map[string]any{"ok": true}
		if keyVal != nil {
			out["key"] = keyVal
		}
		return out, nil

	case "db.redis.execCommand":
		var p struct {
			SessionID          string   `json:"sessionId"`
			DB                 *int     `json:"db"`
			Command            string   `json:"command"`
			Args               []string `json:"args"`
			ConfirmedDangerous bool     `json:"confirmedDangerous"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		res, err := sess.Conn.KV().ExecCommand(ctx, p.DB, p.Command, p.Args, sess.Conn.ReadOnly(), p.ConfirmedDangerous, sess.EnvTag == "prod")
		if err != nil {
			return nil, err
		}
		if !res.RequiresConfirmation {
			status := "succeeded"
			errSummary := ""
			if !res.OK {
				status = "failed"
				errSummary = sqlutil.RedactSQL(res.Text)
			}
			_, _ = s.store.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
				ConnectionID:   sess.ConnectionID,
				ConnectionName: sess.ConnectionName,
				Engine:         "redis",
				DatabaseName:   sess.Conn.DatabaseName(),
				SQLPreview:     sqlutil.RedactRedisCommand(p.Command, p.Args),
				Status:         status,
				ElapsedMs:      res.ElapsedMs,
				ErrorSummary:   errSummary,
			})
		}
		return res, nil

	case "db.redis.info":
		var p struct {
			SessionID string `json:"sessionId"`
			Section   string `json:"section"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		return sess.Conn.KV().Info(ctx, p.Section)

	case "db.redis.pubsub.subscribe":
		var p struct {
			SessionID string   `json:"sessionId"`
			Channels  []string `json:"channels"`
			Patterns  []string `json:"patterns"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		return sess.Conn.KV().Subscribe(ctx, p.Channels, p.Patterns, func(msg driver.RedisPubSubMessage) {
			s.emitter.EmitControl(rpc.Event{
				Topic:     "db.redis.pubsub.message",
				SessionID: sess.ID,
				Seq:       sess.NextSeq(),
				Data:      msg,
			})
		})

	case "db.redis.pubsub.unsubscribe":
		var p struct {
			SessionID      string `json:"sessionId"`
			SubscriptionID string `json:"subscriptionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		unsub, err := sess.Conn.KV().Unsubscribe(ctx, p.SubscriptionID)
		if err != nil {
			return nil, err
		}
		return map[string]bool{"unsubscribed": unsub}, nil

	case "db.redis.pubsub.publish":
		var p struct {
			SessionID string `json:"sessionId"`
			Channel   string `json:"channel"`
			Message   string `json:"message"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		receivers, err := sess.Conn.KV().Publish(ctx, p.Channel, p.Message, sess.Conn.ReadOnly())
		if err != nil {
			return nil, err
		}
		return map[string]int64{"receivers": receivers}, nil

	case "db.redis.memoryAnalyze":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.RedisMemoryAnalyzeSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		return sess.Conn.KV().MemoryAnalyze(ctx, p.RedisMemoryAnalyzeSpec)

	case "db.redis.snapshot":
		var p struct {
			SessionID string `json:"sessionId"`
			driver.RedisSnapshotSpec
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		sess, err := s.sessions.Get(p.SessionID)
		if err != nil {
			return nil, err
		}
		if sess.Conn.KV() == nil {
			return nil, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
		}
		return sess.Conn.KV().Snapshot(ctx, p.RedisSnapshotSpec, sess.Conn.ReadOnly())

	case "db.redis.keySync":
		var p struct {
			SourceConnectionID string `json:"sourceConnectionId"`
			TargetConnectionID string `json:"targetConnectionId"`
			driver.RedisKeySyncOptions
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		srcKV, _, err := s.resolveRedisExecutorByConn(ctx, p.SourceConnectionID)
		if err != nil {
			return nil, err
		}
		dstKV, dstConn, err := s.resolveRedisExecutorByConn(ctx, p.TargetConnectionID)
		if err != nil {
			return nil, err
		}
		return srcKV.KeySync(ctx, dstKV, p.RedisKeySyncOptions, dstConn.ReadOnly)

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的 Redis 操作")
	}
}

func (s *Service) resolveRedisExecutorByConn(ctx context.Context, connID string) (driver.KVExecutor, state.DbConnection, error) {
	conn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, state.DbConnection{}, err
	}
	if !strings.EqualFold(conn.Engine, "redis") {
		return nil, conn, rpc.Error("DB_ENGINE_UNSUPPORTED", "所选连接不是 Redis 连接")
	}
	if pool, ok := s.sessions.Pools.PeekForDB(conn.ID, conn.DatabaseName, conn.UpdatedAt); ok {
		if pool.KV() == nil {
			return nil, conn, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 Redis 操作")
		}
		return pool.KV(), conn, nil
	}
	cfg, err := s.resolveConfigFromModel(ctx, conn, nil, "", "", false)
	if err != nil {
		return nil, conn, err
	}
	pool, err := s.sessions.Pools.Get(ctx, cfg, conn.UpdatedAt)
	if err != nil {
		if cfg.Dialer != nil && cfg.Dialer.Close != nil {
			cfg.Dialer.Close()
		}
		return nil, conn, err
	}
	if pool.KV() == nil {
		return nil, conn, rpc.Error("DB_ENGINE_UNSUPPORTED", "该连接不支持 Redis 操作")
	}
	return pool.KV(), conn, nil
}

// --- db.job.* handlers ---

func (s *Service) handleJob(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "db.job.validate":
		var spec jobs.JobSpec
		if err := rpc.Decode(raw, &spec); err != nil {
			return nil, err
		}
		return s.jobs.Validate(ctx, spec)

	case "db.job.start":
		var spec jobs.JobSpec
		if err := rpc.Decode(raw, &spec); err != nil {
			return nil, err
		}
		job, err := s.jobs.Start(ctx, spec)
		if err != nil {
			return nil, err
		}
		return map[string]any{"jobId": job.ID, "job": job}, nil

	case "db.job.list":
		var p struct {
			Limit              int    `json:"limit"`
			Offset             int    `json:"offset"`
			Kind               string `json:"kind"`
			State              string `json:"state"`
			SourceConnectionID string `json:"sourceConnectionId"`
			TargetConnectionID string `json:"targetConnectionId"`
			ActiveOnly         bool   `json:"activeOnly"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.jobs.List(ctx, state.DbJobListFilter{
			Kind:         p.Kind,
			State:        p.State,
			SourceConnID: p.SourceConnectionID,
			TargetConnID: p.TargetConnectionID,
			ActiveOnly:   p.ActiveOnly,
			Limit:        p.Limit,
			Offset:       p.Offset,
		})

	case "db.job.get":
		var p struct {
			JobID    string `json:"jobId"`
			AfterSeq int64  `json:"afterSeq"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.jobs.Get(ctx, p.JobID, p.AfterSeq)

	case "db.job.cancel":
		var p struct {
			JobID string `json:"jobId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if err := s.jobs.Cancel(ctx, p.JobID); err != nil {
			return nil, err
		}
		return okResult{OK: true}, nil

	case "db.job.clearLogs":
		var p struct {
			JobID string `json:"jobId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if err := s.jobs.ClearLogs(ctx, p.JobID); err != nil {
			return nil, err
		}
		return okResult{OK: true}, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的数据库后台任务操作")
	}
}

func executeDDLStatementsSafely(ctx context.Context, conn driver.PinnedConn, stmts []string) (int, error) {
	if len(stmts) == 0 {
		return 0, nil
	}
	engine := conn.Engine()
	hasExplicitTx := false
	hasNonTx := false
	for _, s := range stmts {
		toks := sqlutil.SignificantTokens(engine, s)
		if len(toks) == 0 {
			continue
		}
		up0 := strings.ToUpper(toks[0].Text)
		if up0 == "BEGIN" || (up0 == "START" && len(toks) > 1 && strings.EqualFold(toks[1].Text, "TRANSACTION")) {
			hasExplicitTx = true
		}
		if up0 == "PRAGMA" || up0 == "VACUUM" || up0 == "REINDEX" ||
			((up0 == "CREATE" || up0 == "DROP" || up0 == "ALTER") && len(toks) > 1 && strings.EqualFold(toks[1].Text, "DATABASE")) {
			hasNonTx = true
		}
		for _, tk := range toks {
			if strings.EqualFold(tk.Text, "CONCURRENTLY") {
				hasNonTx = true
				break
			}
		}
	}

	autoWrapTx := !hasExplicitTx && !hasNonTx && len(stmts) > 1 && conn.Capabilities().Transactions && !conn.InTransaction() && (engine == "sqlite" || engine == "postgresql")
	startedTxByApply := false
	fkDisabled := false
	fkRestoreSQL := ""

	recoverState := func() {
		bgCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if startedTxByApply {
			if conn.InTransaction() {
				if err := conn.TxRollback(bgCtx, ""); err != nil {
					_, _, _ = conn.Exec(bgCtx, "ROLLBACK")
				}
			} else {
				_, _, _ = conn.Exec(bgCtx, "ROLLBACK")
			}
			startedTxByApply = false
		}
		if fkDisabled && fkRestoreSQL != "" {
			_, _, _ = conn.Exec(bgCtx, fkRestoreSQL)
			fkDisabled = false
		}
	}

	if autoWrapTx {
		if err := conn.TxBegin(ctx, false, ""); err != nil {
			return 0, err
		}
		startedTxByApply = true
	}

	executed := 0
	for _, stmt := range stmts {
		kind := classifyDDLLifecycleStmt(engine, stmt)
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			recoverState()
			return executed, err
		}
		executed++
		switch kind {
		case ddlStmtBegin:
			startedTxByApply = true
		case ddlStmtCommit, ddlStmtRollback:
			startedTxByApply = false
		case ddlStmtSQLiteFKOff:
			fkDisabled = true
			fkRestoreSQL = "PRAGMA foreign_keys = ON"
		case ddlStmtSQLiteFKOn:
			fkDisabled = false
		case ddlStmtMySQLFKOff:
			fkDisabled = true
			fkRestoreSQL = "SET FOREIGN_KEY_CHECKS = 1"
		case ddlStmtMySQLFKOn:
			fkDisabled = false
		}
	}

	if autoWrapTx && startedTxByApply {
		if err := conn.TxCommit(ctx); err != nil {
			recoverState()
			return executed, err
		}
		startedTxByApply = false
	}
	// Safety net: ensure foreign keys are restored even if a custom DDL omitted the final restore statement
	if fkDisabled && fkRestoreSQL != "" {
		bgCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		_, _, _ = conn.Exec(bgCtx, fkRestoreSQL)
		cancel()
	}
	return executed, nil
}

type ddlLifecycleKind int

const (
	ddlStmtOther ddlLifecycleKind = iota
	ddlStmtBegin
	ddlStmtCommit
	ddlStmtRollback
	ddlStmtSQLiteFKOff
	ddlStmtSQLiteFKOn
	ddlStmtMySQLFKOff
	ddlStmtMySQLFKOn
)

func classifyDDLLifecycleStmt(engine, stmt string) ddlLifecycleKind {
	toks := sqlutil.SignificantTokens(engine, stmt)
	if len(toks) == 0 {
		return ddlStmtOther
	}
	up0 := strings.ToUpper(toks[0].Text)
	switch up0 {
	case "BEGIN":
		return ddlStmtBegin
	case "START":
		if len(toks) > 1 && strings.EqualFold(toks[1].Text, "TRANSACTION") {
			return ddlStmtBegin
		}
	case "COMMIT", "END":
		return ddlStmtCommit
	case "ROLLBACK":
		if len(toks) == 1 || !strings.EqualFold(toks[1].Text, "TO") {
			return ddlStmtRollback
		}
	case "PRAGMA":
		if len(toks) >= 4 && strings.EqualFold(toks[1].Text, "foreign_keys") && toks[2].Text == "=" {
			val := strings.ToUpper(toks[3].Text)
			if val == "OFF" || val == "0" || val == "FALSE" {
				return ddlStmtSQLiteFKOff
			}
			if val == "ON" || val == "1" || val == "TRUE" {
				return ddlStmtSQLiteFKOn
			}
		}
	case "SET":
		if len(toks) >= 4 && strings.EqualFold(toks[1].Text, "FOREIGN_KEY_CHECKS") && toks[2].Text == "=" {
			val := strings.ToUpper(toks[3].Text)
			if val == "0" || val == "OFF" || val == "FALSE" {
				return ddlStmtMySQLFKOff
			}
			if val == "1" || val == "ON" || val == "TRUE" {
				return ddlStmtMySQLFKOn
			}
		}
	}
	return ddlStmtOther
}
