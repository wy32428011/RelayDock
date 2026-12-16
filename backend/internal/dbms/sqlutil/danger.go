package sqlutil

import (
	"fmt"
	"strings"
)

// DangerFinding describes a single dangerous SQL or Redis statement detected by guardrails.
type DangerFinding struct {
	StatementIndex int
	Reason         string
	Preview        string
}

// leadingVerb finds the effective main SQL verb for a token stream, skipping CTE definitions (WITH ... AS (...)).
func leadingVerb(tokens []Token) (verb string, verbIdx int) {
	if len(tokens) == 0 {
		return "", -1
	}
	first := strings.ToUpper(tokens[0].Text)
	if first != "WITH" {
		return first, 0
	}
	// Walk past WITH [RECURSIVE] cte_name [(cols)] AS [MATERIALIZED|NOT MATERIALIZED] (...), ...
	depth := 0
	i := 1
	if i < len(tokens) && strings.EqualFold(tokens[i].Text, "RECURSIVE") {
		i++
	}
	for i < len(tokens) {
		t := tokens[i]
		if t.Kind == TokSymbol {
			switch t.Text {
			case "(":
				depth++
			case ")":
				if depth > 0 {
					depth--
				}
			}
			i++
			continue
		}
		if depth == 0 && t.Kind == TokWord {
			up := strings.ToUpper(t.Text)
			switch up {
			case "SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "REPLACE", "VALUES":
				return up, i
			}
		}
		i++
	}
	return first, 0
}

// hasTopLevelKeyword checks whether keyword appears at parenthesis depth 0 after startIdx.
func hasTopLevelKeyword(tokens []Token, startIdx int, keyword string) bool {
	depth := 0
	for i := startIdx; i < len(tokens); i++ {
		t := tokens[i]
		if t.Kind == TokSymbol {
			if t.Text == "(" {
				depth++
			} else if t.Text == ")" && depth > 0 {
				depth--
			}
			continue
		}
		if depth == 0 && t.Kind == TokWord && strings.EqualFold(t.Text, keyword) {
			return true
		}
	}
	return false
}

// IsWriteStatement reports whether a single SQL statement mutates data, schema, or server state.
// Used to enforce readOnly=true in the Go core.
func IsWriteStatement(dialect, stmt string) bool {
	if strings.EqualFold(strings.TrimSpace(dialect), "redis") {
		args := SplitCommandArgs(stmt)
		if len(args) == 0 {
			return false
		}
		return IsRedisWriteCommand(args[0], args[1:])
	}

	tokens := SignificantTokens(dialect, stmt)
	if len(tokens) == 0 {
		return false
	}

	verb, idx := leadingVerb(tokens)
	switch verb {
	case "SELECT", "VALUES", "TABLE":
		// SELECT ... INTO creates a table or writes a file in MySQL/PG.
		if hasTopLevelKeyword(tokens, idx+1, "INTO") {
			return true
		}
		return false
	case "SHOW", "DESCRIBE", "DESC", "HELP":
		return false
	case "EXPLAIN":
		// EXPLAIN ANALYZE actually executes the wrapped statement.
		for i := idx + 1; i < len(tokens) && i <= idx+6; i++ {
			if tokens[i].Kind == TokWord && strings.EqualFold(tokens[i].Text, "ANALYZE") {
				// Find the wrapped statement after EXPLAIN (...)
				restIdx := i + 1
				if restIdx < len(tokens) && tokens[restIdx].Text == ")" {
					restIdx++
				}
				if restIdx < len(tokens) {
					subVerb, _ := leadingVerb(tokens[restIdx:])
					if subVerb != "SELECT" && subVerb != "VALUES" && subVerb != "" {
						return true
					}
				}
			}
		}
		return false
	case "PRAGMA":
		// PRAGMA name = value is a write; PRAGMA name / PRAGMA name(arg) is read-only unless writable_schema/etc.
		for i := idx + 1; i < len(tokens); i++ {
			if tokens[i].Kind == TokSymbol && tokens[i].Text == "=" {
				return true
			}
		}
		if idx+1 < len(tokens) {
			name := strings.ToLower(tokens[idx+1].Text)
			switch name {
			case "optimize", "incremental_vacuum", "wal_checkpoint", "shrink_memory", "writable_schema":
				return true
			}
		}
		return false
	case "USE", "BEGIN", "START", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE":
		// Session/transaction control; note readOnly sessions enforce READ ONLY transactions separately.
		return false
	case "SET":
		// Allow safe session-level SET READ ONLY / SET TRANSACTION READ ONLY / SET search_path / SET NAMES / SET TIME ZONE.
		if idx+1 < len(tokens) {
			next := strings.ToUpper(tokens[idx+1].Text)
			if next == "NAMES" || next == "SEARCH_PATH" || next == "TIME" || next == "TIMEZONE" || next == "STATEMENT_TIMEOUT" {
				return false
			}
			if next == "TRANSACTION" && hasTopLevelKeyword(tokens, idx+2, "ONLY") {
				return false
			}
		}
		return true
	default:
		// INSERT, UPDATE, DELETE, REPLACE, MERGE, CREATE, ALTER, DROP, TRUNCATE,
		// RENAME, GRANT, REVOKE, VACUUM, REINDEX, ANALYZE, ATTACH, DETACH, COPY,
		// LOAD, CALL, DO, EXEC, EXECUTE, FLUSH, KILL, LOCK, etc.
		return true
	}
}

// DetectDangerous inspects parsed SQL statements for destructive or high-risk operations:
// DROP, TRUNCATE, UPDATE/DELETE without WHERE, ALTER ... DROP, FLUSHALL/FLUSHDB, GRANT/REVOKE.
func DetectDangerous(dialect string, stmts []Statement) []DangerFinding {
	var findings []DangerFinding
	for i, st := range stmts {
		if strings.EqualFold(strings.TrimSpace(dialect), "redis") {
			args := SplitCommandArgs(st.Text)
			if len(args) > 0 {
				if reason, dangerous, _ := ClassifyRedisDanger(args[0], args[1:]); dangerous {
					findings = append(findings, DangerFinding{
						StatementIndex: i,
						Reason:         reason,
						Preview:        truncatePreview(RedactSQL(st.Text), 240),
					})
				}
			}
			continue
		}

		tokens := SignificantTokens(dialect, st.Text)
		if len(tokens) == 0 {
			continue
		}
		verb, idx := leadingVerb(tokens)
		var reason string
		switch verb {
		case "DROP":
			target := ""
			if idx+1 < len(tokens) {
				target = strings.ToUpper(tokens[idx+1].Text)
			}
			if target != "" {
				reason = fmt.Sprintf("第 %d 条语句包含破坏性 DDL：DROP %s", i+1, target)
			} else {
				reason = fmt.Sprintf("第 %d 条语句包含破坏性 DDL：DROP", i+1)
			}
		case "TRUNCATE":
			reason = fmt.Sprintf("第 %d 条语句将清空整张表数据：TRUNCATE", i+1)
		case "DELETE":
			if !hasTopLevelKeyword(tokens, idx+1, "WHERE") {
				reason = fmt.Sprintf("第 %d 条语句为无 WHERE 条件的 DELETE，将删除全表数据", i+1)
			}
		case "UPDATE":
			if !hasTopLevelKeyword(tokens, idx+1, "WHERE") {
				reason = fmt.Sprintf("第 %d 条语句为无 WHERE 条件的 UPDATE，将修改全表数据", i+1)
			}
		case "ALTER":
			if hasTopLevelKeyword(tokens, idx+1, "DROP") {
				reason = fmt.Sprintf("第 %d 条语句包含破坏性结构变更：ALTER ... DROP", i+1)
			}
		case "FLUSHALL", "FLUSHDB":
			reason = fmt.Sprintf("第 %d 条语句将清空数据库全部数据：%s", i+1, verb)
		case "FLUSH":
			if idx+1 < len(tokens) {
				sub := strings.ToUpper(tokens[idx+1].Text)
				if sub == "TABLES" || sub == "PRIVILEGES" || sub == "ALL" {
					reason = fmt.Sprintf("第 %d 条语句包含高危管理操作：FLUSH %s", i+1, sub)
				}
			}
		case "GRANT", "REVOKE":
			reason = fmt.Sprintf("第 %d 条语句将修改数据库权限：%s", i+1, verb)
		}
		if reason != "" {
			findings = append(findings, DangerFinding{
				StatementIndex: i,
				Reason:         reason,
				Preview:        truncatePreview(RedactSQL(st.Text), 240),
			})
		}
	}
	return findings
}

// ValidateWhereClause ensures a user-provided raw WHERE filter contains only a single
// expression with no statement terminators or top-level DDL/DML commands.
func ValidateWhereClause(dialect, whereSql string) bool {
	trimmed := strings.TrimSpace(whereSql)
	if trimmed == "" {
		return true
	}
	stmts := Split(dialect, trimmed)
	if len(stmts) != 1 {
		return false
	}
	tokens := SignificantTokens(dialect, trimmed)
	if len(tokens) == 0 {
		return false
	}
	depth := 0
	for _, t := range tokens {
		if t.Kind == TokSymbol {
			if t.Text == ";" {
				return false
			}
			if t.Text == "(" {
				depth++
			} else if t.Text == ")" {
				depth--
				if depth < 0 {
					return false
				}
			}
		}
		if depth == 0 && t.Kind == TokWord {
			switch strings.ToUpper(t.Text) {
			case "INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "TRUNCATE", "CREATE", "GRANT", "REVOKE", "EXEC", "EXECUTE", "ATTACH", "DETACH", "PRAGMA", "INTO":
				return false
			}
		}
	}
	return depth == 0
}

// IsRedisWriteCommand reports whether a Redis command mutates data or server state.
func IsRedisWriteCommand(cmd string, args []string) bool {
	up := strings.ToUpper(strings.TrimSpace(cmd))
	switch up {
	case "PING", "ECHO", "TIME", "SELECT", "INFO", "DBSIZE", "SCAN", "HSCAN", "SSCAN", "ZSCAN",
		"GET", "MGET", "STRLEN", "GETRANGE", "SUBSTR", "BITCOUNT", "BITPOS", "GETBIT",
		"EXISTS", "TYPE", "TTL", "PTTL", "EXPIRETIME", "PEXPIRETIME", "DUMP", "RANDOMKEY",
		"HGET", "HMGET", "HGETALL", "HKEYS", "HVALS", "HLEN", "HEXISTS", "HSTRLEN", "HRANDFIELD",
		"LRANGE", "LLEN", "LINDEX", "LPOS",
		"SMEMBERS", "SCARD", "SISMEMBER", "SMISMEMBER", "SRANDMEMBER", "SINTER", "SUNION", "SDIFF",
		"ZRANGE", "ZREVRANGE", "ZRANGEBYSCORE", "ZREVRANGEBYSCORE", "ZRANGEBYLEX", "ZREVRANGEBYLEX",
		"ZCARD", "ZCOUNT", "ZLEXCOUNT", "ZSCORE", "ZMSCORE", "ZRANK", "ZREVRANK", "ZRANDMEMBER",
		"XRANGE", "XREVRANGE", "XLEN", "XREAD", "XINFO", "XPENDING",
		"GEOPOS", "GEODIST", "GEOHASH", "GEOSEARCH", "GEORADIUS_RO", "GEORADIUSBYMEMBER_RO",
		"JSON.GET", "JSON.MGET", "JSON.TYPE", "JSON.STRLEN", "JSON.ARRLEN", "JSON.OBJLEN", "JSON.OBJKEYS", "JSON.RESP",
		"PFCOUNT", "KEYS", "ROLE", "LASTSAVE", "COMMAND", "HELLO", "QUIT", "READONLY":
		return false
	case "OBJECT":
		return false
	case "MEMORY":
		if len(args) > 0 {
			sub := strings.ToUpper(args[0])
			return sub != "USAGE" && sub != "STATS" && sub != "DOCTOR" && sub != "MALLOC-STATS"
		}
		return false
	case "CONFIG":
		if len(args) > 0 && strings.EqualFold(args[0], "GET") {
			return false
		}
		return true
	case "SLOWLOG":
		if len(args) > 0 && (strings.EqualFold(args[0], "GET") || strings.EqualFold(args[0], "LEN")) {
			return false
		}
		return true
	case "CLIENT":
		if len(args) > 0 {
			sub := strings.ToUpper(args[0])
			return sub != "LIST" && sub != "ID" && sub != "INFO" && sub != "GETNAME"
		}
		return false
	case "CLUSTER":
		if len(args) > 0 {
			sub := strings.ToUpper(args[0])
			return sub != "INFO" && sub != "NODES" && sub != "SLOTS" && sub != "SHARDS" && sub != "KEYSLOT"
		}
		return false
	case "ACL":
		if len(args) > 0 {
			sub := strings.ToUpper(args[0])
			return sub != "LIST" && sub != "USERS" && sub != "WHOAMI" && sub != "CAT" && sub != "GETUSER"
		}
		return false
	default:
		return true
	}
}

// ClassifyRedisDanger checks whether a Redis command is dangerous or hard-blocked.
// hardBlocked=true means the command is blocked outright (e.g. unrestricted KEYS * or SHUTDOWN/DEBUG).
func ClassifyRedisDanger(cmd string, args []string) (reason string, dangerous bool, hardBlocked bool) {
	up := strings.ToUpper(strings.TrimSpace(cmd))
	switch up {
	case "FLUSHALL":
		return "高危命令 FLUSHALL 将清空 Redis 全部逻辑库数据，请核对后显式确认", true, false
	case "FLUSHDB":
		return "高危命令 FLUSHDB 将清空当前 Redis 逻辑库全部键，请核对后显式确认", true, false
	case "SWAPDB":
		return "高危命令 SWAPDB 将交换两个 Redis 逻辑库，请核对后显式确认", true, false
	case "SHUTDOWN":
		return "已拦截高危服务端停止命令 SHUTDOWN，请通过运维主机面板管理 Redis 服务", true, true
	case "DEBUG":
		return "已拦截高危调试命令 DEBUG，避免导致 Redis 实例崩溃或阻塞", true, true
	case "SLAVEOF", "REPLICAOF", "FAILOVER":
		return fmt.Sprintf("高危复制拓扑变更命令 %s 已被拦截，请核对风险后显式确认", up), true, false
	case "KEYS":
		return "生产安全护栏已拦截阻塞命令 KEYS，请改用非阻塞游标命令 SCAN", true, true
	case "CONFIG":
		if len(args) > 0 && !strings.EqualFold(args[0], "GET") {
			return fmt.Sprintf("高危配置变更命令 CONFIG %s 需要显式确认", strings.ToUpper(args[0])), true, false
		}
	case "SCRIPT":
		if len(args) > 0 && strings.EqualFold(args[0], "FLUSH") {
			return "高危命令 SCRIPT FLUSH 将清空服务端 Lua 脚本缓存，请显式确认", true, false
		}
	case "ACL":
		if len(args) > 0 {
			sub := strings.ToUpper(args[0])
			if sub == "SETUSER" || sub == "DELUSER" || sub == "SAVE" || sub == "LOAD" {
				return fmt.Sprintf("高危权限命令 ACL %s 需要显式确认", sub), true, false
			}
		}
	case "BGSAVE", "SAVE", "BGREWRITEAOF", "MIGRATE", "RESTORE", "MODULE":
		return fmt.Sprintf("高危运维命令 %s 可能影响线上性能或覆盖数据，请显式确认", up), true, false
	}
	return "", false, false
}

func truncatePreview(s string, maxLen int) string {
	s = strings.TrimSpace(s)
	if len(s) <= maxLen {
		return s
	}
	return strings.TrimSpace(s[:maxLen]) + "..."
}
