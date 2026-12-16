package monitor

import (
	"context"
	"fmt"
	"math"
	"slices"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

func collectMetrics(ctx context.Context, conn driver.PinnedConn, subID, connID string, prev *sampleState) (MetricsEventData, error) {
	now := time.Now().UTC()
	out := MetricsEventData{
		SubscriptionID: subID,
		ConnectionID:   connID,
		Engine:         conn.Engine(),
		CollectedAt:    now.Format(time.RFC3339),
		Extra:          map[string]any{},
	}

	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		return collectMySQLMetrics(ctx, conn, out, now, prev)
	case "postgresql":
		return collectPostgresMetrics(ctx, conn, out, now, prev)
	case "sqlite":
		return collectSQLiteMetrics(ctx, conn, out)
	case "mssql":
		return collectMSSQLMetrics(ctx, conn, out)
	case "oracle":
		return collectOracleMetrics(ctx, conn, out)
	case "clickhouse":
		return collectClickHouseMetrics(ctx, conn, out, now, prev)
	case "mongodb":
		return collectMongoMetrics(ctx, conn, out, now, prev)
	case "redis":
		return collectRedisMetrics(ctx, conn, out, now, prev)
	default:
		return out, rpc.Error("DB_MONITOR_UNSUPPORTED", "当前引擎不支持监控指标采集")
	}
}

func collectClickHouseMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData, now time.Time, prev *sampleState) (MetricsEventData, error) {
	metrics, err := queryKVMap(ctx, conn, "SELECT metric, value FROM system.metrics WHERE metric IN ('Query','HTTPConnection','TCPConnection','MemoryTracking','BackgroundPoolTask')")
	if err != nil {
		return out, err
	}
	httpConns := parseInt64Map(metrics, "HTTPConnection")
	tcpConns := parseInt64Map(metrics, "TCPConnection")
	activeQueries := parseInt64Map(metrics, "Query")
	out.ConnectionsActive = httpConns + tcpConns
	if out.ConnectionsActive == 0 && activeQueries > 0 {
		out.ConnectionsActive = activeQueries
	}
	if mem, ok := parseInt64MapOK(metrics, "MemoryTracking"); ok && mem >= 0 {
		out.MemoryUsedBytes = &mem
	}
	out.Extra["activeQueries"] = activeQueries
	out.Extra["httpConnections"] = httpConns
	out.Extra["tcpConnections"] = tcpConns
	if bg, ok := parseInt64MapOK(metrics, "BackgroundPoolTask"); ok {
		out.Extra["backgroundPoolTasks"] = bg
	}

	if events, evErr := queryKVMap(ctx, conn, "SELECT event, value FROM system.events WHERE event IN ('Query','SelectQuery','InsertQuery')"); evErr == nil {
		queries := parseInt64Map(events, "Query")
		if queries == 0 {
			queries = parseInt64Map(events, "SelectQuery") + parseInt64Map(events, "InsertQuery")
		}
		if prev != nil {
			if prev.initialized {
				dt := now.Sub(prev.lastAt).Seconds()
				if dt > 0.05 && queries >= prev.lastQueries {
					qps := math.Round((float64(queries-prev.lastQueries)/dt)*100) / 100
					out.QPS = &qps
				}
			}
			prev.lastAt = now
			prev.lastQueries = queries
			prev.initialized = true
		}
	}
	return out, nil
}

func collectMySQLMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData, now time.Time, prev *sampleState) (MetricsEventData, error) {
	status, err := queryKVMap(ctx, conn, "SHOW GLOBAL STATUS")
	if err != nil {
		return out, err
	}
	vars, _ := queryKVMap(ctx, conn, "SHOW GLOBAL VARIABLES WHERE Variable_name IN ('max_connections','innodb_buffer_pool_size')")

	out.ConnectionsActive = parseInt64Map(status, "Threads_connected")
	if v, ok := parseInt64MapOK(vars, "max_connections"); ok {
		out.ConnectionsMax = &v
	}
	if v, ok := parseInt64MapOK(status, "Slow_queries"); ok {
		out.SlowQueries = &v
	}
	if v, ok := parseInt64MapOK(status, "Uptime"); ok {
		out.UptimeSec = &v
	}

	// InnoDB buffer pool hit ratio
	readReqs := parseInt64Map(status, "Innodb_buffer_pool_read_requests")
	reads := parseInt64Map(status, "Innodb_buffer_pool_reads")
	if readReqs > 0 {
		ratio := math.Max(0, 1.0-float64(reads)/float64(readReqs))
		ratio = math.Round(ratio*10000) / 10000
		out.CacheHitRatio = &ratio
	}

	// Memory estimate from InnoDB buffer pool pages
	pagesData := parseInt64Map(status, "Innodb_buffer_pool_pages_data")
	pageSize := parseInt64Map(status, "Innodb_page_size")
	if pageSize <= 0 {
		pageSize = 16384
	}
	if pagesData > 0 {
		used := pagesData * pageSize
		out.MemoryUsedBytes = &used
	}
	if maxMem, ok := parseInt64MapOK(vars, "innodb_buffer_pool_size"); ok && maxMem > 0 {
		out.MemoryMaxBytes = &maxMem
	}

	queries := parseInt64Map(status, "Queries")
	if queries == 0 {
		queries = parseInt64Map(status, "Questions")
	}
	commits := parseInt64Map(status, "Com_commit") + parseInt64Map(status, "Com_rollback")
	if prev.initialized {
		dt := now.Sub(prev.lastAt).Seconds()
		if dt > 0.05 {
			if queries >= prev.lastQueries {
				qps := math.Round((float64(queries-prev.lastQueries)/dt)*100) / 100
				out.QPS = &qps
			}
			if commits >= prev.lastCommits {
				tps := math.Round((float64(commits-prev.lastCommits)/dt)*100) / 100
				out.TPS = &tps
			}
		}
	}
	prev.lastAt = now
	prev.lastQueries = queries
	prev.lastCommits = commits
	prev.initialized = true

	if running, ok := parseInt64MapOK(status, "Threads_running"); ok {
		out.Extra["threadsRunning"] = running
	}
	if rx, ok := parseInt64MapOK(status, "Bytes_received"); ok {
		out.Extra["bytesReceived"] = rx
	}
	if tx, ok := parseInt64MapOK(status, "Bytes_sent"); ok {
		out.Extra["bytesSent"] = tx
	}

	// Replication lag (MySQL 8.0.22+ SHOW REPLICA STATUS, fallback to legacy SHOW SLAVE STATUS)
	if lag, repExtra := collectMySQLReplicationLag(ctx, conn); lag != nil {
		out.ReplicationLagSec = lag
		for k, v := range repExtra {
			out.Extra[k] = v
		}
	} else {
		for k, v := range repExtra {
			out.Extra[k] = v
		}
	}
	return out, nil
}

func collectMySQLReplicationLag(ctx context.Context, conn driver.PinnedConn) (*float64, map[string]any) {
	for _, stmt := range []string{"SHOW REPLICA STATUS", "SHOW SLAVE STATUS"} {
		st, err := conn.Query(ctx, stmt)
		if err != nil {
			continue
		}
		cols := st.Columns()
		var rows [][]any
		for st.Next() {
			if r, rErr := st.ScanRow(nil); rErr == nil {
				rows = append(rows, r)
			}
		}
		_ = st.Close()
		if len(rows) > 0 {
			return parseMySQLReplicationRows(cols, rows)
		}
		return nil, nil
	}
	return nil, nil
}

func parseMySQLReplicationRows(cols []driver.QueryColumn, rows [][]any) (*float64, map[string]any) {
	if len(rows) == 0 || len(cols) == 0 {
		return nil, nil
	}
	extra := map[string]any{}
	row := rows[0]
	var lagPtr *float64
	for i, c := range cols {
		if i >= len(row) || row[i] == nil {
			continue
		}
		lc := strings.ToLower(strings.TrimSpace(c.Name))
		switch lc {
		case "seconds_behind_source", "seconds_behind_master":
			if f, ok := parseFloatAny(row[i]); ok && f >= 0 {
				v := math.Round(f*1000) / 1000
				lagPtr = &v
			}
		case "replica_io_running", "slave_io_running":
			extra["replicaIORunning"] = fmtVal(row[i])
		case "replica_sql_running", "slave_sql_running":
			extra["replicaSQLRunning"] = fmtVal(row[i])
		}
	}
	return lagPtr, extra
}

func parseFloatAny(v any) (float64, bool) {
	switch x := v.(type) {
	case nil:
		return 0, false
	case int:
		return float64(x), true
	case int32:
		return float64(x), true
	case int64:
		return float64(x), true
	case float32:
		return float64(x), true
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		return x, true
	default:
		s := strings.TrimSpace(fmtVal(x))
		if s == "" || strings.EqualFold(s, "null") {
			return 0, false
		}
		f, err := strconv.ParseFloat(s, 64)
		if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
			return 0, false
		}
		return f, true
	}
}

func collectPostgresMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData, now time.Time, prev *sampleState) (MetricsEventData, error) {
	rows, err := queryRows(ctx, conn, `SELECT
		COALESCE((SELECT count(*) FROM pg_stat_activity), 0),
		COALESCE((SELECT setting::bigint FROM pg_settings WHERE name = 'max_connections'), 100),
		COALESCE(sum(xact_commit + xact_rollback), 0),
		COALESCE(sum(blks_hit), 0),
		COALESCE(sum(blks_read), 0),
		COALESCE(EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time()))::bigint, 0)
		FROM pg_stat_database`)
	if err != nil {
		return out, err
	}
	if len(rows) > 0 && len(rows[0]) >= 6 {
		out.ConnectionsActive = toInt64Val(rows[0][0])
		maxC := toInt64Val(rows[0][1])
		out.ConnectionsMax = &maxC
		xacts := toInt64Val(rows[0][2])
		hits := toInt64Val(rows[0][3])
		reads := toInt64Val(rows[0][4])
		uptime := toInt64Val(rows[0][5])
		out.UptimeSec = &uptime
		if hits+reads > 0 {
			ratio := math.Round((float64(hits)/float64(hits+reads))*10000) / 10000
			out.CacheHitRatio = &ratio
		}
		if prev.initialized {
			dt := now.Sub(prev.lastAt).Seconds()
			if dt > 0.05 && xacts >= prev.lastCommits {
				tps := math.Round((float64(xacts-prev.lastCommits)/dt)*100) / 100
				out.TPS = &tps
			}
		}
		prev.lastAt = now
		prev.lastCommits = xacts
		prev.initialized = true
	}
	if dbRows, err := queryRows(ctx, conn, `SELECT COALESCE(pg_database_size(current_database()), 0)`); err == nil && len(dbRows) > 0 && len(dbRows[0]) > 0 {
		sz := toInt64Val(dbRows[0][0])
		out.MemoryUsedBytes = &sz
	}
	// Replication lag on standby replicas via pg_last_xact_replay_timestamp()
	if repRows, err := queryRows(ctx, conn, `SELECT CASE WHEN pg_is_in_recovery() THEN EXTRACT(EPOCH FROM (now() - pg_last_xact_replay_timestamp())) ELSE NULL END`); err == nil && len(repRows) > 0 && len(repRows[0]) > 0 {
		if lag, ok := parseFloatAny(repRows[0][0]); ok && lag >= 0 {
			v := math.Round(lag*1000) / 1000
			out.ReplicationLagSec = &v
		}
	}
	return out, nil
}

func collectSQLiteMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData) (MetricsEventData, error) {
	pageCount := querySingleInt64(ctx, conn, "PRAGMA page_count")
	pageSize := querySingleInt64(ctx, conn, "PRAGMA page_size")
	freelist := querySingleInt64(ctx, conn, "PRAGMA freelist_count")
	cacheSize := querySingleInt64(ctx, conn, "PRAGMA cache_size")
	journalMode := querySingleString(ctx, conn, "PRAGMA journal_mode")
	fkEnabled := querySingleInt64(ctx, conn, "PRAGMA foreign_keys")

	out.ConnectionsActive = 1
	maxC := int64(1)
	out.ConnectionsMax = &maxC
	dbBytes := pageCount * pageSize
	out.MemoryUsedBytes = &dbBytes
	out.Extra["pageCount"] = pageCount
	out.Extra["pageSize"] = pageSize
	out.Extra["freelistCount"] = freelist
	out.Extra["cacheSize"] = cacheSize
	out.Extra["journalMode"] = journalMode
	out.Extra["foreignKeys"] = fkEnabled
	if strings.EqualFold(journalMode, "wal") {
		if rows, err := queryRows(ctx, conn, "PRAGMA wal_checkpoint(PASSIVE)"); err == nil && len(rows) > 0 && len(rows[0]) >= 3 {
			out.Extra["walBusy"] = toInt64Val(rows[0][0])
			out.Extra["walLogFrames"] = toInt64Val(rows[0][1])
			out.Extra["walCheckpointedFrames"] = toInt64Val(rows[0][2])
		}
	}
	return out, nil
}

func collectMSSQLMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData) (MetricsEventData, error) {
	rows, err := queryRows(ctx, conn, `SELECT
		(SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1),
		(SELECT DATEDIFF(SECOND, sqlserver_start_time, GETDATE()) FROM sys.dm_os_sys_info)`)
	if err != nil {
		return out, err
	}
	if len(rows) > 0 && len(rows[0]) >= 2 {
		out.ConnectionsActive = toInt64Val(rows[0][0])
		up := toInt64Val(rows[0][1])
		out.UptimeSec = &up
	}
	if mRows, err := queryRows(ctx, conn, `SELECT physical_memory_in_use_kb * 1024 FROM sys.dm_os_process_memory`); err == nil && len(mRows) > 0 && len(mRows[0]) > 0 {
		used := toInt64Val(mRows[0][0])
		out.MemoryUsedBytes = &used
	}
	return out, nil
}

func collectOracleMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData) (MetricsEventData, error) {
	rows, err := queryRows(ctx, conn, `SELECT COUNT(*) FROM V$SESSION WHERE TYPE = 'USER'`)
	if err != nil {
		// Fall back if user lacks V$SESSION privilege
		out.ConnectionsActive = 1
		out.Extra["note"] = "limited_privilege"
		return out, nil
	}
	if len(rows) > 0 && len(rows[0]) > 0 {
		out.ConnectionsActive = toInt64Val(rows[0][0])
	}
	if upRows, err := queryRows(ctx, conn, `SELECT ROUND((SYSDATE - STARTUP_TIME) * 86400) FROM V$INSTANCE`); err == nil && len(upRows) > 0 && len(upRows[0]) > 0 {
		up := toInt64Val(upRows[0][0])
		out.UptimeSec = &up
	}
	return out, nil
}

func collectMongoMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData, now time.Time, prev *sampleState) (MetricsEventData, error) {
	runner, ok := conn.Document().(driver.MongoCommandRunner)
	if !ok || runner == nil {
		return out, rpc.Error("DB_MONITOR_UNSUPPORTED", "当前 MongoDB 驱动未启用管理命令接口")
	}
	doc, err := runner.RunCommand(ctx, "admin", bson.D{{Key: "serverStatus", Value: 1}})
	if err != nil {
		return out, err
	}
	if conns, ok := doc["connections"].(map[string]any); ok {
		out.ConnectionsActive = toInt64Val(conns["current"])
		avail := toInt64Val(conns["available"])
		maxC := out.ConnectionsActive + avail
		if maxC > 0 {
			out.ConnectionsMax = &maxC
		}
	}
	if up := toInt64Val(doc["uptime"]); up > 0 {
		out.UptimeSec = &up
	}
	if mem, ok := doc["mem"].(map[string]any); ok {
		resMB := toInt64Val(mem["resident"])
		if resMB > 0 {
			used := resMB * 1024 * 1024
			out.MemoryUsedBytes = &used
		}
	}
	if op, ok := doc["opcounters"].(map[string]any); ok {
		totalOps := toInt64Val(op["insert"]) + toInt64Val(op["query"]) + toInt64Val(op["update"]) + toInt64Val(op["delete"]) + toInt64Val(op["command"])
		if prev.initialized {
			dt := now.Sub(prev.lastAt).Seconds()
			if dt > 0.05 && totalOps >= prev.lastOps {
				qps := math.Round((float64(totalOps-prev.lastOps)/dt)*100) / 100
				out.QPS = &qps
			}
		}
		prev.lastAt = now
		prev.lastOps = totalOps
		prev.initialized = true
	}
	return out, nil
}

func collectRedisMetrics(ctx context.Context, conn driver.PinnedConn, out MetricsEventData, now time.Time, prev *sampleState) (MetricsEventData, error) {
	if conn.KV() == nil {
		return out, rpc.Error("DB_MONITOR_UNSUPPORTED", "当前连接不是 Redis 驱动")
	}
	info, err := conn.KV().Info(ctx, "")
	if err != nil {
		return out, err
	}
	flat := make(map[string]string)
	for _, sec := range info.Sections {
		for k, v := range sec.Entries {
			flat[k] = v
		}
	}
	out.ConnectionsActive = parseInt64Map(flat, "connected_clients")
	if v, ok := parseInt64MapOK(flat, "maxclients"); ok && v > 0 {
		out.ConnectionsMax = &v
	}
	if v, ok := parseInt64MapOK(flat, "used_memory"); ok {
		out.MemoryUsedBytes = &v
	}
	if v, ok := parseInt64MapOK(flat, "maxmemory"); ok && v > 0 {
		out.MemoryMaxBytes = &v
	}
	if v, ok := parseInt64MapOK(flat, "uptime_in_seconds"); ok {
		out.UptimeSec = &v
	}

	hits := parseInt64Map(flat, "keyspace_hits")
	misses := parseInt64Map(flat, "keyspace_misses")
	if hits+misses > 0 {
		ratio := math.Round((float64(hits)/float64(hits+misses))*10000) / 10000
		out.CacheHitRatio = &ratio
	}

	if inst, ok := parseFloat64MapOK(flat, "instantaneous_ops_per_sec"); ok {
		out.QPS = &inst
	} else if cmds, ok := parseInt64MapOK(flat, "total_commands_processed"); ok {
		if prev.initialized {
			dt := now.Sub(prev.lastAt).Seconds()
			if dt > 0.05 && cmds >= prev.lastOps {
				qps := math.Round((float64(cmds-prev.lastOps)/dt)*100) / 100
				out.QPS = &qps
			}
		}
		prev.lastAt = now
		prev.lastOps = cmds
		prev.initialized = true
	}

	if role, ok := flat["role"]; ok {
		out.Extra["role"] = role
	}
	if ver, ok := flat["redis_version"]; ok {
		out.Extra["version"] = ver
	}
	if blocked, ok := parseInt64MapOK(flat, "blocked_clients"); ok {
		out.Extra["blockedClients"] = blocked
	}
	return out, nil
}

// --- Process list collectors ---

func collectProcesses(ctx context.Context, conn driver.PinnedConn, includeIdle bool) ([]ProcessInfo, error) {
	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		rows, err := queryRows(ctx, conn, "SHOW FULL PROCESSLIST")
		if err != nil {
			return nil, err
		}
		var out []ProcessInfo
		for _, r := range rows {
			if len(r) < 8 {
				continue
			}
			cmd := fmtVal(r[4])
			idle := strings.EqualFold(cmd, "Sleep")
			if idle && !includeIdle {
				continue
			}
			dur := toInt64Val(r[5]) * 1000
			out = append(out, ProcessInfo{
				ID:         fmtVal(r[0]),
				User:       fmtVal(r[1]),
				Host:       fmtVal(r[2]),
				Database:   fmtVal(r[3]),
				Command:    cmd,
				DurationMs: &dur,
				State:      fmtVal(r[6]),
				Query:      sqlutil.RedactSQL(fmtVal(r[7])),
				Idle:       idle,
				Killable:   true,
			})
		}
		return out, nil

	case "postgresql":
		q := `SELECT pid::text, COALESCE(usename,''), COALESCE(client_addr::text,'local'), COALESCE(datname,''),
			COALESCE(state,''), COALESCE(EXTRACT(EPOCH FROM (now() - COALESCE(query_start, state_change))) * 1000, 0)::bigint,
			COALESCE(query,''), COALESCE(wait_event,''), COALESCE(application_name,'')
			FROM pg_stat_activity WHERE pid <> pg_backend_pid()`
		if !includeIdle {
			q += ` AND state <> 'idle'`
		}
		q += ` ORDER BY query_start ASC NULLS LAST LIMIT 500`
		rows, err := queryRows(ctx, conn, q)
		if err != nil {
			return nil, err
		}
		var out []ProcessInfo
		for _, r := range rows {
			if len(r) < 9 {
				continue
			}
			st := fmtVal(r[4])
			dur := toInt64Val(r[5])
			out = append(out, ProcessInfo{
				ID:              fmtVal(r[0]),
				User:            fmtVal(r[1]),
				Host:            fmtVal(r[2]),
				Database:        fmtVal(r[3]),
				State:           st,
				DurationMs:      &dur,
				Query:           sqlutil.RedactSQL(fmtVal(r[6])),
				WaitEvent:       fmtVal(r[7]),
				ApplicationName: fmtVal(r[8]),
				Idle:            strings.EqualFold(st, "idle"),
				Killable:        true,
			})
		}
		return out, nil

	case "mssql":
		q := `SELECT TOP 300 s.session_id, COALESCE(s.login_name,''), COALESCE(s.host_name,''), COALESCE(DB_NAME(s.database_id),''),
			COALESCE(r.command,''), COALESCE(s.status,''), COALESCE(r.total_elapsed_time, 0),
			COALESCE(t.text,''), COALESCE(r.wait_type,''), COALESCE(CAST(r.blocking_session_id AS VARCHAR(20)),''), COALESCE(s.program_name,'')
			FROM sys.dm_exec_sessions s
			LEFT JOIN sys.dm_exec_requests r ON s.session_id = r.session_id
			OUTER APPLY sys.dm_exec_sql_text(r.sql_handle) t
			WHERE s.is_user_process = 1`
		if !includeIdle {
			q += ` AND s.status <> 'sleeping'`
		}
		rows, err := queryRows(ctx, conn, q)
		if err != nil {
			return nil, err
		}
		var out []ProcessInfo
		for _, r := range rows {
			if len(r) < 11 {
				continue
			}
			st := fmtVal(r[5])
			dur := toInt64Val(r[6])
			blk := fmtVal(r[9])
			if blk == "0" {
				blk = ""
			}
			out = append(out, ProcessInfo{
				ID:              fmtVal(r[0]),
				User:            fmtVal(r[1]),
				Host:            fmtVal(r[2]),
				Database:        fmtVal(r[3]),
				Command:         fmtVal(r[4]),
				State:           st,
				DurationMs:      &dur,
				Query:           sqlutil.RedactSQL(fmtVal(r[7])),
				WaitEvent:       fmtVal(r[8]),
				BlockingPID:     blk,
				ApplicationName: fmtVal(r[10]),
				Idle:            strings.EqualFold(st, "sleeping"),
				Killable:        true,
			})
		}
		return out, nil

	case "oracle":
		q := `SELECT s.SID || ',' || s.SERIAL#, NVL(s.USERNAME,''), NVL(s.MACHINE,''), NVL(s.SCHEMANAME,''),
			NVL(s.STATUS,''), NVL(s.LAST_CALL_ET,0)*1000, NVL(q.SQL_TEXT,''), NVL(s.EVENT,''), NVL(s.PROGRAM,'')
			FROM V$SESSION s LEFT JOIN V$SQL q ON s.SQL_ID = q.SQL_ID
			WHERE s.TYPE = 'USER' AND ROWNUM <= 300`
		if !includeIdle {
			q += ` AND s.STATUS = 'ACTIVE'`
		}
		rows, err := queryRows(ctx, conn, q)
		if err != nil {
			return []ProcessInfo{}, nil
		}
		var out []ProcessInfo
		for _, r := range rows {
			if len(r) < 9 {
				continue
			}
			st := fmtVal(r[4])
			dur := toInt64Val(r[5])
			out = append(out, ProcessInfo{
				ID:              fmtVal(r[0]),
				User:            fmtVal(r[1]),
				Host:            fmtVal(r[2]),
				Database:        fmtVal(r[3]),
				State:           st,
				DurationMs:      &dur,
				Query:           sqlutil.RedactSQL(fmtVal(r[6])),
				WaitEvent:       fmtVal(r[7]),
				ApplicationName: fmtVal(r[8]),
				Idle:            !strings.EqualFold(st, "ACTIVE"),
				Killable:        true,
			})
		}
		return out, nil

	case "mongodb":
		runner, ok := conn.Document().(driver.MongoCommandRunner)
		if !ok || runner == nil {
			return []ProcessInfo{}, nil
		}
		doc, err := runner.RunCommand(ctx, "admin", bson.D{{Key: "currentOp", Value: true}})
		if err != nil {
			return nil, err
		}
		var out []ProcessInfo
		if inprog, ok := doc["inprog"].([]any); ok {
			for _, raw := range inprog {
				m, ok := raw.(map[string]any)
				if !ok {
					continue
				}
				active, _ := m["active"].(bool)
				if !active && !includeIdle {
					continue
				}
				dur := toInt64Val(m["microsecs_running"]) / 1000
				out = append(out, ProcessInfo{
					ID:         fmtVal(m["opid"]),
					Host:       fmtVal(m["client"]),
					Database:   fmtVal(m["ns"]),
					Command:    fmtVal(m["op"]),
					State:      fmtVal(m["desc"]),
					DurationMs: &dur,
					Query:      sqlutil.RedactSQL(fmtVal(m["command"])),
					Idle:       !active,
					Killable:   true,
				})
			}
		}
		return out, nil

	case "redis":
		rawExec, ok := conn.KV().(driver.RedisRawExecutor)
		if !ok || rawExec == nil {
			return []ProcessInfo{}, nil
		}
		res, err := rawExec.RawDo(ctx, "CLIENT", "LIST")
		if err != nil {
			return nil, err
		}
		return parseRedisClientList(fmtVal(res), includeIdle), nil

	case "clickhouse":
		rows, err := queryRows(ctx, conn, "SELECT query_id, user, toString(address), elapsed, read_rows, memory_usage, query FROM system.processes ORDER BY elapsed DESC")
		if err != nil {
			return nil, err
		}
		var out []ProcessInfo
		for _, r := range rows {
			if len(r) < 7 {
				continue
			}
			elapsedSec, _ := strconv.ParseFloat(strings.TrimSpace(fmtVal(r[3])), 64)
			dur := int64(elapsedSec * 1000)
			out = append(out, ProcessInfo{
				ID:         fmtVal(r[0]),
				User:       fmtVal(r[1]),
				Host:       fmtVal(r[2]),
				Command:    "Query",
				State:      fmt.Sprintf("read_rows=%s mem=%s", fmtVal(r[4]), fmtVal(r[5])),
				DurationMs: &dur,
				Query:      sqlutil.RedactSQL(fmtVal(r[6])),
				Idle:       false,
				Killable:   true,
			})
		}
		return out, nil

	default:
		return []ProcessInfo{}, nil
	}
}

func parseRedisClientList(raw string, includeIdle bool) []ProcessInfo {
	var out []ProcessInfo
	for _, line := range strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		kv := make(map[string]string)
		for _, tok := range strings.Fields(line) {
			if k, v, ok := strings.Cut(tok, "="); ok {
				kv[k] = v
			}
		}
		idleSec, _ := strconv.ParseInt(kv["idle"], 10, 64)
		ageSec, _ := strconv.ParseInt(kv["age"], 10, 64)
		isIdle := idleSec > 5 && kv["cmd"] == ""
		if isIdle && !includeIdle {
			continue
		}
		dur := ageSec * 1000
		id := kv["id"]
		if id == "" {
			id = kv["addr"]
		}
		out = append(out, ProcessInfo{
			ID:              id,
			User:            kv["user"],
			Host:            kv["addr"],
			Database:        "db" + kv["db"],
			Command:         kv["cmd"],
			State:           kv["flags"],
			DurationMs:      &dur,
			ApplicationName: kv["name"],
			Idle:            isIdle,
			Killable:        true,
		})
	}
	return out
}

// --- Kill process executors ---

func execKillProcess(ctx context.Context, conn driver.PinnedConn, pid, mode string) (string, error) {
	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		if !reNumericPID.MatchString(pid) {
			return "", rpc.Error("BAD_PARAMS", "MySQL/MariaDB 进程 ID 必须为正整数")
		}
		stmt := "KILL QUERY " + pid
		if mode == "connection" {
			stmt = "KILL " + pid
		}
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			return "", err
		}
		return fmt.Sprintf("已执行 %s", stmt), nil

	case "postgresql":
		if !reNumericPID.MatchString(pid) {
			return "", rpc.Error("BAD_PARAMS", "PostgreSQL 后端进程 PID 必须为正整数")
		}
		fn := "pg_cancel_backend"
		if mode == "connection" {
			fn = "pg_terminate_backend"
		}
		q := fmt.Sprintf("SELECT %s(%s::int)", fn, conn.Dialect().Placeholder(1))
		if _, err := queryRows(ctx, conn, q, pid); err != nil {
			return "", err
		}
		return fmt.Sprintf("已对进程 %s 执行 %s", pid, fn), nil

	case "mssql":
		if !reNumericPID.MatchString(pid) {
			return "", rpc.Error("BAD_PARAMS", "SQL Server 会话 SPID 必须为正整数")
		}
		if _, _, err := conn.Exec(ctx, "KILL "+pid); err != nil {
			return "", err
		}
		return fmt.Sprintf("已终止 SQL Server 会话 %s", pid), nil

	case "oracle":
		if !reOracleSIDSer.MatchString(pid) {
			return "", rpc.Error("BAD_PARAMS", "Oracle 会话标识格式必须为 SID,SERIAL#")
		}
		stmt := fmt.Sprintf("ALTER SYSTEM KILL SESSION '%s' IMMEDIATE", pid)
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			return "", err
		}
		return fmt.Sprintf("已终止 Oracle 会话 %s", pid), nil

	case "mongodb":
		if !reNumericPID.MatchString(pid) {
			return "", rpc.Error("BAD_PARAMS", "MongoDB opid 必须为整数")
		}
		runner, ok := conn.Document().(driver.MongoCommandRunner)
		if !ok || runner == nil {
			return "", rpc.Error("DB_MONITOR_UNSUPPORTED", "当前 MongoDB 驱动未启用管理命令")
		}
		opid, _ := strconv.ParseInt(pid, 10, 64)
		if _, err := runner.RunCommand(ctx, "admin", bson.D{{Key: "killOp", Value: 1}, {Key: "op", Value: opid}}); err != nil {
			return "", err
		}
		return fmt.Sprintf("已终止 MongoDB 操作 opid=%d", opid), nil

	case "redis":
		rawExec, ok := conn.KV().(driver.RedisRawExecutor)
		if !ok || rawExec == nil {
			return "", rpc.Error("DB_MONITOR_UNSUPPORTED", "当前 Redis 驱动未启用管理命令")
		}
		if reNumericPID.MatchString(pid) {
			if _, err := rawExec.RawDo(ctx, "CLIENT", "KILL", "ID", pid); err != nil {
				return "", err
			}
			return fmt.Sprintf("已断开 Redis 客户端 ID=%s", pid), nil
		}
		if !reRedisAddr.MatchString(pid) {
			return "", rpc.Error("BAD_PARAMS", "Redis 客户端标识无效")
		}
		if _, err := rawExec.RawDo(ctx, "CLIENT", "KILL", pid); err != nil {
			return "", err
		}
		return fmt.Sprintf("已断开 Redis 客户端 %s", pid), nil

	case "clickhouse":
		if strings.TrimSpace(pid) == "" || strings.ContainsAny(pid, "'\"\\\r\n\x00;") {
			return "", rpc.Error("BAD_PARAMS", "ClickHouse query_id 格式无效")
		}
		stmt := fmt.Sprintf("KILL QUERY WHERE query_id = '%s'", strings.TrimSpace(pid))
		if _, _, err := conn.Exec(ctx, stmt); err != nil {
			return "", err
		}
		return fmt.Sprintf("已终止 ClickHouse 查询 %s", strings.TrimSpace(pid)), nil

	default:
		return "", rpc.Error("DB_MONITOR_UNSUPPORTED", "当前数据库引擎不支持终止服务端进程")
	}
}

// --- Server variables collectors ---

func collectVariables(ctx context.Context, conn driver.PinnedConn, filter string) ([]ServerVariable, error) {
	filterLower := strings.ToLower(strings.TrimSpace(filter))
	matches := func(name, val, cat string) bool {
		if filterLower == "" {
			return true
		}
		return strings.Contains(strings.ToLower(name), filterLower) ||
			strings.Contains(strings.ToLower(val), filterLower) ||
			strings.Contains(strings.ToLower(cat), filterLower)
	}

	var out []ServerVariable
	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		kv, err := queryKVMap(ctx, conn, "SHOW GLOBAL VARIABLES")
		if err != nil {
			return nil, err
		}
		keys := make([]string, 0, len(kv))
		for k := range kv {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			v := maskSensitiveVar(k, kv[k])
			if matches(k, v, "") {
				out = append(out, ServerVariable{Name: k, Value: v})
			}
		}

	case "postgresql":
		rows, err := queryRows(ctx, conn, `SELECT name, setting, COALESCE(category,''), COALESCE(unit,''), COALESCE(short_desc,''), COALESCE(boot_val,''), COALESCE(source,''), context FROM pg_settings ORDER BY name`)
		if err != nil {
			// Fallback to SHOW ALL
			kv, kErr := queryKVMap(ctx, conn, "SHOW ALL")
			if kErr != nil {
				return nil, kErr
			}
			for k, v := range kv {
				v = maskSensitiveVar(k, v)
				if matches(k, v, "") {
					out = append(out, ServerVariable{Name: k, Value: v})
				}
			}
			return out, nil
		}
		for _, r := range rows {
			if len(r) < 8 {
				continue
			}
			name := fmtVal(r[0])
			val := maskSensitiveVar(name, fmtVal(r[1]))
			cat := fmtVal(r[2])
			if !matches(name, val, cat) {
				continue
			}
			ctxVal := strings.ToLower(fmtVal(r[7]))
			dyn := ctxVal == "user" || ctxVal == "superuser" || ctxVal == "sighup"
			out = append(out, ServerVariable{
				Name:         name,
				Value:        val,
				Category:     cat,
				Unit:         fmtVal(r[3]),
				Description:  fmtVal(r[4]),
				DefaultValue: fmtVal(r[5]),
				Source:       fmtVal(r[6]),
				Dynamic:      &dyn,
			})
		}

	case "sqlite":
		pragmas := []struct {
			name string
			cat  string
			desc string
		}{
			{"journal_mode", "WAL / 日志", "事务日志模式（DELETE / WAL / MEMORY 等）"},
			{"synchronous", "持久化", "磁盘同步级别（0=OFF, 1=NORMAL, 2=FULL, 3=EXTRA）"},
			{"foreign_keys", "完整性", "是否强制检查外键约束"},
			{"cache_size", "内存缓存", "页面缓存大小（正数为页数，负数为 KiB）"},
			{"page_size", "存储", "数据库页大小（字节）"},
			{"page_count", "存储", "当前数据库总页数"},
			{"freelist_count", "存储", "可回收空闲页数"},
			{"auto_vacuum", "存储", "自动回收空间模式（0=NONE, 1=FULL, 2=INCREMENTAL）"},
			{"busy_timeout", "并发", "锁等待超时（毫秒）"},
			{"temp_store", "内存缓存", "临时表存储位置（0=DEFAULT, 1=FILE, 2=MEMORY）"},
			{"encoding", "字符集", "数据库文本编码"},
			{"wal_autocheckpoint", "WAL / 日志", "WAL 自动检查点页数阈值"},
		}
		for _, p := range pragmas {
			val := querySingleString(ctx, conn, "PRAGMA "+p.name)
			if matches(p.name, val, p.cat) {
				out = append(out, ServerVariable{
					Name:        p.name,
					Value:       val,
					Category:    p.cat,
					Description: p.desc,
					Source:      "PRAGMA",
				})
			}
		}

	case "mssql":
		rows, err := queryRows(ctx, conn, `SELECT name, CAST(value_in_use AS NVARCHAR(256)), description, is_dynamic FROM sys.configurations ORDER BY name`)
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			if len(r) < 4 {
				continue
			}
			name := fmtVal(r[0])
			val := maskSensitiveVar(name, fmtVal(r[1]))
			if !matches(name, val, "") {
				continue
			}
			dyn := toInt64Val(r[3]) != 0
			out = append(out, ServerVariable{
				Name:        name,
				Value:       val,
				Description: fmtVal(r[2]),
				Dynamic:     &dyn,
			})
		}

	case "oracle":
		rows, err := queryRows(ctx, conn, `SELECT NAME, NVL(VALUE,''), NVL(DESCRIPTION,''), ISDEFAULT FROM V$PARAMETER ORDER BY NAME`)
		if err != nil {
			return []ServerVariable{}, nil
		}
		for _, r := range rows {
			if len(r) < 4 {
				continue
			}
			name := fmtVal(r[0])
			val := maskSensitiveVar(name, fmtVal(r[1]))
			if !matches(name, val, "") {
				continue
			}
			out = append(out, ServerVariable{
				Name:        name,
				Value:       val,
				Description: fmtVal(r[2]),
			})
		}

	case "mongodb":
		runner, ok := conn.Document().(driver.MongoCommandRunner)
		if !ok || runner == nil {
			return []ServerVariable{}, nil
		}
		doc, err := runner.RunCommand(ctx, "admin", bson.D{{Key: "getParameter", Value: "*"}})
		if err != nil {
			return nil, err
		}
		keys := make([]string, 0, len(doc))
		for k := range doc {
			if k == "ok" || k == "$clusterTime" || k == "operationTime" {
				continue
			}
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			val := maskSensitiveVar(k, fmtVal(doc[k]))
			if matches(k, val, "") {
				out = append(out, ServerVariable{Name: k, Value: val})
			}
		}

	case "redis":
		rawExec, ok := conn.KV().(driver.RedisRawExecutor)
		if !ok || rawExec == nil {
			return []ServerVariable{}, nil
		}
		pattern := "*"
		cfgMap, err := rawExec.RawConfigGet(ctx, pattern)
		if err != nil {
			return nil, err
		}
		keys := make([]string, 0, len(cfgMap))
		for k := range cfgMap {
			keys = append(keys, k)
		}
		slices.Sort(keys)
		for _, k := range keys {
			val := maskSensitiveVar(k, cfgMap[k])
			if matches(k, val, "redis") {
				out = append(out, ServerVariable{Name: k, Value: val, Category: "redis", Source: "CONFIG GET"})
			}
		}

	case "clickhouse":
		rows, err := queryRows(ctx, conn, "SELECT name, value, changed, description FROM system.settings ORDER BY name LIMIT 500")
		if err != nil {
			return nil, err
		}
		for _, r := range rows {
			if len(r) < 2 {
				continue
			}
			name := fmtVal(r[0])
			val := maskSensitiveVar(name, fmtVal(r[1]))
			desc := ""
			if len(r) >= 4 {
				desc = fmtVal(r[3])
			}
			if matches(name, val, desc) {
				out = append(out, ServerVariable{
					Name:        name,
					Value:       val,
					Category:    "clickhouse",
					Description: desc,
					Source:      "system.settings",
				})
			}
		}
	}

	return out, nil
}

func maskSensitiveVar(name, val string) string {
	low := strings.ToLower(name)
	if strings.Contains(low, "pass") || strings.Contains(low, "secret") || strings.Contains(low, "token") || strings.Contains(low, "masterauth") {
		if strings.TrimSpace(val) != "" {
			return "***"
		}
	}
	return val
}

// --- Lock collectors ---

func collectLocks(ctx context.Context, conn driver.PinnedConn) ([]LockInfo, error) {
	switch driver.BaseSQLFamily(conn.Engine()) {
	case "mysql", "mariadb":
		// Prefer MySQL 8 performance_schema.data_lock_waits, fall back cleanly to information_schema.innodb_lock_waits.
		rows, err := queryRows(ctx, conn, `SELECT
			COALESCE(r.OBJECT_SCHEMA,''), COALESCE(r.OBJECT_NAME,''), COALESCE(r.LOCK_TYPE,'RECORD'), COALESCE(r.LOCK_MODE,''),
			COALESCE(r.LOCK_STATUS,'WAITING'),
			COALESCE(CAST(t1.PROCESSLIST_ID AS CHAR),''), COALESCE(CAST(t2.PROCESSLIST_ID AS CHAR),''),
			COALESCE(t1.PROCESSLIST_USER,''), COALESCE(t2.PROCESSLIST_USER,''),
			COALESCE(t1.PROCESSLIST_INFO,''), COALESCE(t2.PROCESSLIST_INFO,'')
			FROM performance_schema.data_lock_waits w
			JOIN performance_schema.data_locks r ON w.REQUESTING_ENGINE_LOCK_ID = r.ENGINE_LOCK_ID
			LEFT JOIN performance_schema.threads t1 ON w.REQUESTING_THREAD_ID = t1.THREAD_ID
			LEFT JOIN performance_schema.threads t2 ON w.BLOCKING_THREAD_ID = t2.THREAD_ID
			LIMIT 200`)
		if err != nil {
			return []LockInfo{}, nil
		}
		var out []LockInfo
		for i, r := range rows {
			if len(r) < 11 {
				continue
			}
			out = append(out, LockInfo{
				ID:            fmt.Sprintf("lock-%d", i+1),
				Database:      fmtVal(r[0]),
				ObjectName:    fmtVal(r[1]),
				LockType:      fmtVal(r[2]),
				Mode:          fmtVal(r[3]),
				Status:        fmtVal(r[4]),
				WaitingPID:    fmtVal(r[5]),
				BlockingPID:   fmtVal(r[6]),
				WaitingUser:   fmtVal(r[7]),
				BlockingUser:  fmtVal(r[8]),
				WaitingQuery:  sqlutil.RedactSQL(fmtVal(r[9])),
				BlockingQuery: sqlutil.RedactSQL(fmtVal(r[10])),
			})
		}
		return out, nil

	case "postgresql":
		rows, err := queryRows(ctx, conn, `SELECT
			bl.locktype, bl.mode, CASE WHEN bl.granted THEN 'GRANTED' ELSE 'WAITING' END,
			COALESCE(d.datname,''), COALESCE(bl.relation::regclass::text,''),
			bl.pid::text, COALESCE(kl.pid::text,''),
			COALESCE(ba.usename,''), COALESCE(ka.usename,''),
			COALESCE(ba.query,''), COALESCE(ka.query,'')
			FROM pg_locks bl
			JOIN pg_stat_activity ba ON bl.pid = ba.pid
			LEFT JOIN pg_database d ON bl.database = d.oid
			LEFT JOIN pg_locks kl ON bl.locktype = kl.locktype
				AND bl.database IS NOT DISTINCT FROM kl.database
				AND bl.relation IS NOT DISTINCT FROM kl.relation
				AND bl.pid <> kl.pid AND kl.granted
			LEFT JOIN pg_stat_activity ka ON kl.pid = ka.pid
			WHERE NOT bl.granted
			LIMIT 200`)
		if err != nil {
			return []LockInfo{}, nil
		}
		var out []LockInfo
		for i, r := range rows {
			if len(r) < 11 {
				continue
			}
			out = append(out, LockInfo{
				ID:            fmt.Sprintf("pg-lock-%d", i+1),
				LockType:      fmtVal(r[0]),
				Mode:          fmtVal(r[1]),
				Status:        fmtVal(r[2]),
				Database:      fmtVal(r[3]),
				ObjectName:    fmtVal(r[4]),
				WaitingPID:    fmtVal(r[5]),
				BlockingPID:   fmtVal(r[6]),
				WaitingUser:   fmtVal(r[7]),
				BlockingUser:  fmtVal(r[8]),
				WaitingQuery:  sqlutil.RedactSQL(fmtVal(r[9])),
				BlockingQuery: sqlutil.RedactSQL(fmtVal(r[10])),
			})
		}
		return out, nil

	case "mssql":
		rows, err := queryRows(ctx, conn, `SELECT TOP 200
			resource_type, request_mode, request_status, COALESCE(DB_NAME(resource_database_id),''),
			CAST(resource_associated_entity_id AS VARCHAR(64)), CAST(request_session_id AS VARCHAR(20))
			FROM sys.dm_tran_locks WHERE request_status = 'WAIT'`)
		if err != nil {
			return []LockInfo{}, nil
		}
		var out []LockInfo
		for i, r := range rows {
			if len(r) < 6 {
				continue
			}
			out = append(out, LockInfo{
				ID:         fmt.Sprintf("mssql-lock-%d", i+1),
				LockType:   fmtVal(r[0]),
				Mode:       fmtVal(r[1]),
				Status:     fmtVal(r[2]),
				Database:   fmtVal(r[3]),
				ObjectName: fmtVal(r[4]),
				WaitingPID: fmtVal(r[5]),
			})
		}
		return out, nil

	case "oracle":
		rows, err := queryRows(ctx, conn, `SELECT l.TYPE, TO_CHAR(l.LMODE), CASE WHEN l.BLOCK = 1 THEN 'BLOCKING' ELSE 'WAITING' END,
			TO_CHAR(l.SID) FROM V$LOCK l WHERE l.BLOCK = 1 OR l.REQUEST > 0`)
		if err != nil {
			return []LockInfo{}, nil
		}
		var out []LockInfo
		for i, r := range rows {
			if len(r) < 4 {
				continue
			}
			out = append(out, LockInfo{
				ID:         fmt.Sprintf("ora-lock-%d", i+1),
				LockType:   fmtVal(r[0]),
				Mode:       fmtVal(r[1]),
				Status:     fmtVal(r[2]),
				WaitingPID: fmtVal(r[3]),
			})
		}
		return out, nil

	default:
		return []LockInfo{}, nil
	}
}

// --- Shared lightweight SQL query helpers ---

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

func queryKVMap(ctx context.Context, conn driver.PinnedConn, sqlText string) (map[string]string, error) {
	rows, err := queryRows(ctx, conn, sqlText)
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(rows))
	for _, r := range rows {
		if len(r) >= 2 {
			m[fmtVal(r[0])] = fmtVal(r[1])
		}
	}
	return m, nil
}

func querySingleInt64(ctx context.Context, conn driver.PinnedConn, sqlText string) int64 {
	rows, err := queryRows(ctx, conn, sqlText)
	if err != nil || len(rows) == 0 || len(rows[0]) == 0 {
		return 0
	}
	return toInt64Val(rows[0][0])
}

func querySingleString(ctx context.Context, conn driver.PinnedConn, sqlText string) string {
	rows, err := queryRows(ctx, conn, sqlText)
	if err != nil || len(rows) == 0 || len(rows[0]) == 0 {
		return ""
	}
	return fmtVal(rows[0][0])
}

func fmtVal(v any) string {
	if v == nil {
		return ""
	}
	return fmt.Sprint(v)
}

func toInt64Val(v any) int64 {
	switch x := v.(type) {
	case nil:
		return 0
	case int:
		return int64(x)
	case int32:
		return int64(x)
	case int64:
		return x
	case float64:
		return int64(x)
	case string:
		n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64)
		if err == nil {
			return n
		}
		if f, fErr := strconv.ParseFloat(strings.TrimSpace(x), 64); fErr == nil {
			return int64(f)
		}
		return 0
	default:
		n, _ := strconv.ParseInt(strings.TrimSpace(fmt.Sprint(x)), 10, 64)
		return n
	}
}

func parseInt64Map(m map[string]string, key string) int64 {
	v, _ := parseInt64MapOK(m, key)
	return v
}

func parseInt64MapOK(m map[string]string, key string) (int64, bool) {
	raw, ok := m[key]
	if !ok {
		return 0, false
	}
	n, err := strconv.ParseInt(strings.TrimSpace(raw), 10, 64)
	return n, err == nil
}

func parseFloat64MapOK(m map[string]string, key string) (float64, bool) {
	raw, ok := m[key]
	if !ok {
		return 0, false
	}
	f, err := strconv.ParseFloat(strings.TrimSpace(raw), 64)
	return f, err == nil
}
