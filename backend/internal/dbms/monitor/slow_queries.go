package monitor

import (
	"context"
	"fmt"
	"math"
	"sort"
	"strings"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// NormalizeSQLFingerprint normalizes a SQL statement into a parameterized digest template:
// comments are stripped, whitespace is collapsed, string/numeric literals become `?`,
// and `IN (?, ?, ...)` lists collapse to `IN (?)`.
func NormalizeSQLFingerprint(dialect, sqlText string) string {
	trimmed := strings.TrimSpace(sqlText)
	if trimmed == "" {
		return ""
	}
	toks := sqlutil.SignificantTokens(dialect, trimmed)
	if len(toks) == 0 {
		return ""
	}

	var out []string
	for i := 0; i < len(toks); i++ {
		tok := toks[i]
		// Strip trailing semicolons
		if tok.Kind == sqlutil.TokSymbol && tok.Text == ";" && i == len(toks)-1 {
			continue
		}

		// Collapse IN (lit1, lit2, ...) -> IN (?)
		if tok.Kind == sqlutil.TokWord && strings.EqualFold(tok.Text, "IN") &&
			i+1 < len(toks) && toks[i+1].Kind == sqlutil.TokSymbol && toks[i+1].Text == "(" {
			if endIdx, ok := matchLiteralListEnd(toks, i+1); ok {
				out = append(out, "IN", "(", "?", ")")
				i = endIdx
				continue
			}
		}

		switch tok.Kind {
		case sqlutil.TokString, sqlutil.TokNumber:
			out = append(out, "?")
		case sqlutil.TokSymbol:
			// Collapse signed negative numbers like "- 42" or "-42" after operators
			if (tok.Text == "-" || tok.Text == "+") && i+1 < len(toks) && toks[i+1].Kind == sqlutil.TokNumber {
				if len(out) == 0 || isOperatorOrPunct(out[len(out)-1]) {
					out = append(out, "?")
					i++
					continue
				}
			}
			out = append(out, tok.Text)
		default:
			out = append(out, tok.Text)
		}
	}

	return joinNormalizedTokens(out)
}

func matchLiteralListEnd(toks []sqlutil.Token, openParenIdx int) (int, bool) {
	j := openParenIdx + 1
	sawVal := false
	for j < len(toks) {
		t := toks[j]
		if t.Kind == sqlutil.TokSymbol && t.Text == ")" {
			return j, sawVal
		}
		if t.Kind == sqlutil.TokSymbol && t.Text == "," {
			j++
			continue
		}
		if t.Kind == sqlutil.TokSymbol && (t.Text == "-" || t.Text == "+") && j+1 < len(toks) && toks[j+1].Kind == sqlutil.TokNumber {
			sawVal = true
			j += 2
			continue
		}
		if t.Kind == sqlutil.TokString || t.Kind == sqlutil.TokNumber || (t.Kind == TokPlaceholder(t)) ||
			(t.Kind == sqlutil.TokWord && (strings.EqualFold(t.Text, "NULL") || strings.EqualFold(t.Text, "TRUE") || strings.EqualFold(t.Text, "FALSE"))) {
			sawVal = true
			j++
			continue
		}
		return 0, false
	}
	return 0, false
}

func TokPlaceholder(t sqlutil.Token) sqlutil.TokenKind {
	if t.Kind == sqlutil.TokSymbol && t.Text == "?" {
		return sqlutil.TokSymbol
	}
	return -1
}

func isOperatorOrPunct(s string) bool {
	switch s {
	case "(", ",", "=", "<>", "!=", "<", "<=", ">", ">=", "+", "-", "*", "/", "AND", "OR", "WHERE", "SET", "VALUES":
		return true
	default:
		return false
	}
}

func joinNormalizedTokens(tokens []string) string {
	var b strings.Builder
	for i, tok := range tokens {
		if i > 0 {
			prev := tokens[i-1]
			noSpace := tok == "," || tok == ")" || tok == "." || tok == ";" ||
				prev == "(" || prev == "." ||
				(tok == "(" && !isSpaceBeforeParenKeyword(prev))
			if !noSpace {
				b.WriteByte(' ')
			}
		}
		b.WriteString(tok)
	}
	return strings.TrimSpace(b.String())
}

func isSpaceBeforeParenKeyword(prev string) bool {
	switch strings.ToUpper(prev) {
	case "IN", "NOT", "AND", "OR", "WHERE", "ON", "VALUES", "SET", "AS", "FROM", "JOIN", "EXISTS", "CASE", "WHEN", "THEN", "ELSE", "=":
		return true
	default:
		return false
	}
}

// SlowQueries collects aggregated slow query digests for connectionId across MySQL/MariaDB,
// PostgreSQL, Redis, and SQLite/local query history fallback.
func (s *Service) SlowQueries(ctx context.Context, params SlowQueriesParams) (SlowQueriesResult, error) {
	if strings.TrimSpace(params.ConnectionID) == "" {
		return SlowQueriesResult{}, rpc.Error("BAD_PARAMS", "查询慢日志需要指定数据库连接 ID")
	}
	limit := params.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	minMs := params.MinDurationMs
	if minMs < 0 {
		minMs = 0
	}

	connModel, err := s.store.GetDbConnection(ctx, params.ConnectionID)
	if err != nil {
		return SlowQueriesResult{}, err
	}
	nowStr := time.Now().UTC().Format(time.RFC3339)

	fam := driver.BaseSQLFamily(connModel.Engine)
	switch fam {
	case "mysql", "mariadb":
		if conn, err := s.openPinned(ctx, params.ConnectionID, true); err == nil {
			defer conn.Close()
			if items, src, ok := collectMySQLSlowQueries(ctx, conn, limit, minMs); ok {
				return SlowQueriesResult{Items: items, Source: src, CollectedAt: nowStr}, nil
			}
		}
		items, err := s.aggregateLocalSlowQueries(ctx, connModel.ID, connModel.Engine, limit, minMs)
		if err != nil {
			return SlowQueriesResult{}, err
		}
		return SlowQueriesResult{Items: items, Source: "local_query_history", CollectedAt: nowStr}, nil

	case "postgresql":
		if conn, err := s.openPinned(ctx, params.ConnectionID, true); err == nil {
			defer conn.Close()
			if items, src, ok := collectPostgresSlowQueries(ctx, conn, limit, minMs); ok {
				return SlowQueriesResult{Items: items, Source: src, CollectedAt: nowStr}, nil
			}
		}
		items, err := s.aggregateLocalSlowQueries(ctx, connModel.ID, connModel.Engine, limit, minMs)
		if err != nil {
			return SlowQueriesResult{}, err
		}
		return SlowQueriesResult{Items: items, Source: "local_query_history", CollectedAt: nowStr}, nil

	case "redis":
		if conn, err := s.openPinned(ctx, params.ConnectionID, true); err == nil {
			defer conn.Close()
			if items, ok := collectRedisSlowQueries(ctx, conn, limit, minMs); ok {
				return SlowQueriesResult{Items: items, Source: "redis.slowlog", CollectedAt: nowStr}, nil
			}
		}
		items, err := s.aggregateLocalSlowQueries(ctx, connModel.ID, connModel.Engine, limit, minMs)
		if err != nil {
			return SlowQueriesResult{}, err
		}
		return SlowQueriesResult{Items: items, Source: "local_query_history", CollectedAt: nowStr}, nil

	default:
		items, err := s.aggregateLocalSlowQueries(ctx, connModel.ID, connModel.Engine, limit, minMs)
		if err != nil {
			return SlowQueriesResult{}, err
		}
		return SlowQueriesResult{Items: items, Source: "local_query_history", CollectedAt: nowStr}, nil
	}
}

func collectMySQLSlowQueries(ctx context.Context, conn driver.PinnedConn, limit int, minMs float64) ([]SlowQueryDigest, string, bool) {
	// 1. Primary: performance_schema.events_statements_summary_by_digest
	psQueries := []string{
		fmt.Sprintf(`SELECT DIGEST_TEXT, COALESCE(QUERY_SAMPLE_TEXT, ''), COUNT_STAR,
			ROUND(SUM_TIMER_WAIT / 1000000000, 3),
			ROUND(AVG_TIMER_WAIT / 1000000000, 3),
			ROUND(MAX_TIMER_WAIT / 1000000000, 3),
			CASE WHEN COUNT_STAR > 0 THEN SUM_ROWS_EXAMINED / COUNT_STAR ELSE 0 END,
			CASE WHEN COUNT_STAR > 0 THEN SUM_ROWS_SENT / COUNT_STAR ELSE 0 END,
			COALESCE(SCHEMA_NAME, ''),
			COALESCE(CAST(LAST_SEEN AS CHAR), '')
			FROM performance_schema.events_statements_summary_by_digest
			WHERE DIGEST_TEXT IS NOT NULL AND (AVG_TIMER_WAIT / 1000000000) >= %.3f
			ORDER BY SUM_TIMER_WAIT DESC LIMIT %d`, minMs, limit),
		fmt.Sprintf(`SELECT DIGEST_TEXT, '', COUNT_STAR,
			ROUND(SUM_TIMER_WAIT / 1000000000, 3),
			ROUND(AVG_TIMER_WAIT / 1000000000, 3),
			ROUND(MAX_TIMER_WAIT / 1000000000, 3),
			CASE WHEN COUNT_STAR > 0 THEN SUM_ROWS_EXAMINED / COUNT_STAR ELSE 0 END,
			CASE WHEN COUNT_STAR > 0 THEN SUM_ROWS_SENT / COUNT_STAR ELSE 0 END,
			COALESCE(SCHEMA_NAME, ''),
			COALESCE(CAST(LAST_SEEN AS CHAR), '')
			FROM performance_schema.events_statements_summary_by_digest
			WHERE DIGEST_TEXT IS NOT NULL AND (AVG_TIMER_WAIT / 1000000000) >= %.3f
			ORDER BY SUM_TIMER_WAIT DESC LIMIT %d`, minMs, limit),
	}
	for _, q := range psQueries {
		if rows, err := queryRows(ctx, conn, q); err == nil {
			out := make([]SlowQueryDigest, 0, len(rows))
			for _, r := range rows {
				if len(r) < 10 {
					continue
				}
				digest := strings.TrimSpace(fmtVal(r[0]))
				if digest == "" {
					continue
				}
				sample := sqlutil.RedactSQL(strings.TrimSpace(fmtVal(r[1])))
				cnt := toInt64Val(r[2])
				tot, _ := parseFloatAny(r[3])
				avg, _ := parseFloatAny(r[4])
				mx, _ := parseFloatAny(r[5])
				reAvg, _ := parseFloatAny(r[6])
				rsAvg, _ := parseFloatAny(r[7])
				reRounded := roundMs(reAvg)
				rsRounded := roundMs(rsAvg)
				out = append(out, SlowQueryDigest{
					DigestSQL:       digest,
					SampleSQL:       sample,
					Count:           cnt,
					TotalTimeMs:     roundMs(tot),
					AvgTimeMs:       roundMs(avg),
					MaxTimeMs:       roundMs(mx),
					RowsExaminedAvg: &reRounded,
					RowsSentAvg:     &rsRounded,
					Schema:          strings.TrimSpace(fmtVal(r[8])),
					LastSeenAt:      strings.TrimSpace(fmtVal(r[9])),
				})
			}
			return out, "performance_schema.events_statements_summary_by_digest", true
		}
	}

	// 2. Fallback: mysql.slow_log table
	slowQ := `SELECT CAST(sql_text AS CHAR), TIME_TO_SEC(query_time) * 1000, rows_examined, rows_sent, COALESCE(db, ''), COALESCE(CAST(start_time AS CHAR), '') FROM mysql.slow_log ORDER BY start_time DESC LIMIT 500`
	if rows, err := queryRows(ctx, conn, slowQ); err == nil {
		samples := make([]rawSlowSample, 0, len(rows))
		for _, r := range rows {
			if len(r) < 6 {
				continue
			}
			dur, _ := parseFloatAny(r[1])
			if dur < minMs {
				continue
			}
			reVal, _ := parseFloatAny(r[2])
			rsVal, _ := parseFloatAny(r[3])
			samples = append(samples, rawSlowSample{
				sql:          fmtVal(r[0]),
				durationMs:   dur,
				rowsExamined: &reVal,
				rowsSent:     &rsVal,
				schema:       strings.TrimSpace(fmtVal(r[4])),
				seenAt:       strings.TrimSpace(fmtVal(r[5])),
			})
		}
		return aggregateSlowSamples("mysql", samples, limit), "mysql.slow_log", true
	}

	return nil, "", false
}

func collectPostgresSlowQueries(ctx context.Context, conn driver.PinnedConn, limit int, minMs float64) ([]SlowQueryDigest, string, bool) {
	// 1. Primary: pg_stat_statements (PG 13+ total_exec_time, fallback PG <= 12 total_time)
	pgQueries := []string{
		fmt.Sprintf(`SELECT query, calls, total_exec_time, mean_exec_time, max_exec_time,
			CASE WHEN calls > 0 THEN rows::double precision / calls ELSE 0 END
			FROM pg_stat_statements
			WHERE query IS NOT NULL AND mean_exec_time >= %.3f
			ORDER BY total_exec_time DESC LIMIT %d`, minMs, limit),
		fmt.Sprintf(`SELECT query, calls, total_time, mean_time, max_time,
			CASE WHEN calls > 0 THEN rows::double precision / calls ELSE 0 END
			FROM pg_stat_statements
			WHERE query IS NOT NULL AND mean_time >= %.3f
			ORDER BY total_time DESC LIMIT %d`, minMs, limit),
	}
	for _, q := range pgQueries {
		if rows, err := queryRows(ctx, conn, q); err == nil {
			out := make([]SlowQueryDigest, 0, len(rows))
			for _, r := range rows {
				if len(r) < 6 {
					continue
				}
				rawSQL := strings.TrimSpace(fmtVal(r[0]))
				if rawSQL == "" {
					continue
				}
				cnt := toInt64Val(r[1])
				tot, _ := parseFloatAny(r[2])
				avg, _ := parseFloatAny(r[3])
				mx, _ := parseFloatAny(r[4])
				rowsAvg, _ := parseFloatAny(r[5])
				rsRounded := roundMs(rowsAvg)
				out = append(out, SlowQueryDigest{
					DigestSQL:   NormalizeSQLFingerprint("postgresql", rawSQL),
					SampleSQL:   sqlutil.RedactSQL(rawSQL),
					Count:       cnt,
					TotalTimeMs: roundMs(tot),
					AvgTimeMs:   roundMs(avg),
					MaxTimeMs:   roundMs(mx),
					RowsSentAvg: &rsRounded,
				})
			}
			return out, "pg_stat_statements", true
		}
	}

	// 2. Fallback: pg_stat_activity slow active queries
	actQ := `SELECT query, COALESCE(EXTRACT(EPOCH FROM (now() - query_start)) * 1000, 0), COALESCE(datname, ''), COALESCE(CAST(query_start AS TEXT), '')
		FROM pg_stat_activity
		WHERE state = 'active' AND query IS NOT NULL AND query_start IS NOT NULL AND pid <> pg_backend_pid()
		ORDER BY query_start ASC LIMIT 200`
	if rows, err := queryRows(ctx, conn, actQ); err == nil {
		samples := make([]rawSlowSample, 0, len(rows))
		for _, r := range rows {
			if len(r) < 4 {
				continue
			}
			dur, _ := parseFloatAny(r[1])
			if dur < minMs {
				continue
			}
			samples = append(samples, rawSlowSample{
				sql:        fmtVal(r[0]),
				durationMs: dur,
				schema:     strings.TrimSpace(fmtVal(r[2])),
				seenAt:     strings.TrimSpace(fmtVal(r[3])),
			})
		}
		return aggregateSlowSamples("postgresql", samples, limit), "pg_stat_activity", true
	}

	return nil, "", false
}

func collectRedisSlowQueries(ctx context.Context, conn driver.PinnedConn, limit int, minMs float64) ([]SlowQueryDigest, bool) {
	rawExec, ok := conn.KV().(driver.RedisRawExecutor)
	if !ok || rawExec == nil {
		return nil, false
	}
	res, err := rawExec.RawDo(ctx, "SLOWLOG", "GET", limit)
	if err != nil {
		return nil, false
	}
	entries, ok := res.([]any)
	if !ok {
		return nil, false
	}
	return ParseRedisSlowLogEntries(entries, minMs, limit), true
}

// ParseRedisSlowLogEntries parses raw RESP SLOWLOG GET replies into aggregated SlowQueryDigest items.
func ParseRedisSlowLogEntries(entries []any, minMs float64, limit int) []SlowQueryDigest {
	type agg struct {
		digest   string
		sample   string
		count    int64
		totalMs  float64
		maxMs    float64
		lastSeen string
	}
	byDigest := make(map[string]*agg)
	for _, entry := range entries {
		arr, ok := entry.([]any)
		if !ok || len(arr) < 4 {
			continue
		}
		tsSec := toInt64Val(arr[1])
		durMicro := toInt64Val(arr[2])
		durMs := float64(durMicro) / 1000.0
		if durMs < minMs {
			continue
		}
		cmdSlice, ok := arr[3].([]any)
		if !ok || len(cmdSlice) == 0 {
			continue
		}
		cmdName := strings.ToUpper(strings.TrimSpace(fmtVal(cmdSlice[0])))
		args := make([]string, 0, len(cmdSlice)-1)
		for _, a := range cmdSlice[1:] {
			args = append(args, fmtVal(a))
		}
		digestParts := []string{cmdName}
		for range args {
			digestParts = append(digestParts, "?")
		}
		digest := strings.Join(digestParts, " ")
		sample := sqlutil.RedactRedisCommand(cmdName, args)
		seenAt := ""
		if tsSec > 0 {
			seenAt = time.Unix(tsSec, 0).UTC().Format(time.RFC3339)
		}

		cur := byDigest[digest]
		if cur == nil {
			cur = &agg{digest: digest, sample: sample, lastSeen: seenAt}
			byDigest[digest] = cur
		}
		cur.count++
		cur.totalMs += durMs
		if durMs > cur.maxMs {
			cur.maxMs = durMs
			cur.sample = sample
		}
		if seenAt > cur.lastSeen {
			cur.lastSeen = seenAt
		}
	}

	out := make([]SlowQueryDigest, 0, len(byDigest))
	for _, a := range byDigest {
		avg := 0.0
		if a.count > 0 {
			avg = a.totalMs / float64(a.count)
		}
		out = append(out, SlowQueryDigest{
			DigestSQL:   a.digest,
			SampleSQL:   a.sample,
			Count:       a.count,
			TotalTimeMs: roundMs(a.totalMs),
			AvgTimeMs:   roundMs(avg),
			MaxTimeMs:   roundMs(a.maxMs),
			LastSeenAt:  a.lastSeen,
		})
	}
	sortSlowDigests(out)
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

func (s *Service) aggregateLocalSlowQueries(ctx context.Context, connID, engine string, limit int, minMs float64) ([]SlowQueryDigest, error) {
	history, err := s.store.ListDbQueryHistory(ctx, state.DbQueryHistoryFilter{
		ConnectionID: connID,
		Limit:        state.MaxDbQueryHistory,
	})
	if err != nil {
		return nil, err
	}
	samples := make([]rawSlowSample, 0, len(history))
	for _, h := range history {
		dur := float64(h.ElapsedMs)
		if dur < minMs {
			continue
		}
		if strings.TrimSpace(h.SQLPreview) == "" {
			continue
		}
		samples = append(samples, rawSlowSample{
			sql:        h.SQLPreview,
			durationMs: dur,
			schema:     h.DatabaseName,
			seenAt:     h.ExecutedAt,
		})
	}
	return aggregateSlowSamples(engine, samples, limit), nil
}

type rawSlowSample struct {
	sql          string
	durationMs   float64
	rowsExamined *float64
	rowsSent     *float64
	schema       string
	seenAt       string
}

func aggregateSlowSamples(dialect string, samples []rawSlowSample, limit int) []SlowQueryDigest {
	type bucket struct {
		digest      string
		sample      string
		count       int64
		totalMs     float64
		maxMs       float64
		reSum       float64
		reCount     int64
		rsSum       float64
		rsCount     int64
		schema      string
		lastSeenAt  string
	}
	groups := make(map[string]*bucket)
	for _, sp := range samples {
		digest := NormalizeSQLFingerprint(dialect, sp.sql)
		if digest == "" {
			continue
		}
		b := groups[digest]
		if b == nil {
			b = &bucket{
				digest:     digest,
				sample:     sqlutil.RedactSQL(strings.TrimSpace(sp.sql)),
				schema:     sp.schema,
				lastSeenAt: sp.seenAt,
			}
			groups[digest] = b
		}
		b.count++
		b.totalMs += sp.durationMs
		if sp.durationMs > b.maxMs {
			b.maxMs = sp.durationMs
			b.sample = sqlutil.RedactSQL(strings.TrimSpace(sp.sql))
		}
		if sp.rowsExamined != nil {
			b.reSum += *sp.rowsExamined
			b.reCount++
		}
		if sp.rowsSent != nil {
			b.rsSum += *sp.rowsSent
			b.rsCount++
		}
		if sp.schema != "" && b.schema == "" {
			b.schema = sp.schema
		}
		if sp.seenAt > b.lastSeenAt {
			b.lastSeenAt = sp.seenAt
		}
	}

	out := make([]SlowQueryDigest, 0, len(groups))
	for _, b := range groups {
		avg := 0.0
		if b.count > 0 {
			avg = b.totalMs / float64(b.count)
		}
		item := SlowQueryDigest{
			DigestSQL:   b.digest,
			SampleSQL:   b.sample,
			Count:       b.count,
			TotalTimeMs: roundMs(b.totalMs),
			AvgTimeMs:   roundMs(avg),
			MaxTimeMs:   roundMs(b.maxMs),
			Schema:      b.schema,
			LastSeenAt:  b.lastSeenAt,
		}
		if b.reCount > 0 {
			v := roundMs(b.reSum / float64(b.reCount))
			item.RowsExaminedAvg = &v
		}
		if b.rsCount > 0 {
			v := roundMs(b.rsSum / float64(b.rsCount))
			item.RowsSentAvg = &v
		}
		out = append(out, item)
	}
	sortSlowDigests(out)
	if limit > 0 && len(out) > limit {
		out = out[:limit]
	}
	return out
}

func sortSlowDigests(items []SlowQueryDigest) {
	sort.Slice(items, func(i, j int) bool {
		if items[i].TotalTimeMs != items[j].TotalTimeMs {
			return items[i].TotalTimeMs > items[j].TotalTimeMs
		}
		if items[i].MaxTimeMs != items[j].MaxTimeMs {
			return items[i].MaxTimeMs > items[j].MaxTimeMs
		}
		return items[i].DigestSQL < items[j].DigestSQL
	})
}

func roundMs(v float64) float64 {
	return math.Round(v*1000) / 1000
}
