package dbms

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// ConsoleExecParams mirrors DbConsoleExecParams in packages/protocol/index.ts.
type ConsoleExecParams struct {
	SessionID string `json:"sessionId"`
	Input     string `json:"input"`
	Confirmed bool   `json:"confirmed,omitempty"`
}

// ConsoleExecResult mirrors DbConsoleExecResult in packages/protocol/index.ts.
type ConsoleExecResult struct {
	OutputLines     []string             `json:"outputLines"`
	Columns         []driver.QueryColumn `json:"columns,omitempty"`
	Rows            [][]any              `json:"rows,omitempty"`
	AffectedRows    *int64               `json:"affectedRows,omitempty"`
	ElapsedMs       int64                `json:"elapsedMs"`
	CurrentDatabase string               `json:"currentDatabase,omitempty"`
	IsMetaCommand   bool                 `json:"isMetaCommand,omitempty"`
	PromptLabel     string               `json:"promptLabel,omitempty"`
}

const maxConsoleRows = 500

func consolePromptLabel(engine, dbName string) string {
	db := strings.TrimSpace(dbName)
	switch driver.BaseSQLFamily(engine) {
	case "postgresql":
		if db == "" {
			db = "postgres"
		}
		return db + "=#"
	case "mysql", "mariadb":
		if db == "" {
			db = "(none)"
		}
		return fmt.Sprintf("mysql [%s]>", db)
	case "sqlite":
		if db == "" {
			db = "main"
		}
		return fmt.Sprintf("sqlite [%s]>", db)
	case "mssql":
		if db == "" {
			db = "master"
		}
		return fmt.Sprintf("mssql [%s]>", db)
	case "oracle", "dm":
		if db == "" {
			db = "ORCL"
		}
		return fmt.Sprintf("%s>", db)
	case "mongodb":
		if db == "" {
			db = "test"
		}
		return db + ">"
	case "redis":
		if db == "" {
			db = "db0"
		}
		return fmt.Sprintf("redis [%s]>", db)
	default:
		if db == "" {
			db = engine
		}
		return db + ">"
	}
}

func (s *Service) execConsole(ctx context.Context, raw json.RawMessage) (any, error) {
	var p ConsoleExecParams
	if err := rpc.Decode(raw, &p); err != nil {
		return nil, err
	}
	input := strings.TrimSpace(p.Input)
	if input == "" {
		return nil, rpc.Error("BAD_PARAMS", "控制台输入不能为空")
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

	switch strings.ToLower(strings.TrimSpace(sess.Engine)) {
	case "redis":
		return s.execRedisConsole(ctx, sess, input, p.Confirmed)
	case "mongodb":
		return s.execMongoConsole(ctx, sess, input, p.Confirmed)
	default:
		return s.execSQLConsole(ctx, sess, input, p.Confirmed)
	}
}

func (s *Service) execSQLConsole(ctx context.Context, sess *session.PinnedSession, input string, confirmed bool) (ConsoleExecResult, error) {
	start := time.Now()
	curDB := sess.Conn.DatabaseName()
	curSchema := sess.Conn.SchemaName()

	// Check interactive meta-commands: \h, \?, help, clear, \timing, \l, \dt, \d <table>, \c <db>, USE <db>
	if res, handled, err := s.trySQLMetaCommand(ctx, sess, input, start); handled {
		return res, err
	}

	stmts := sqlutil.Split(sess.Engine, input)
	if len(stmts) == 0 {
		return ConsoleExecResult{}, rpc.Error("BAD_PARAMS", "控制台 SQL 输入无效或仅包含注释")
	}

	if sess.Conn.ReadOnly() {
		for _, st := range stmts {
			if sqlutil.IsWriteStatement(sess.Engine, st.Text) {
				return ConsoleExecResult{}, rpc.Error("DB_READ_ONLY", "当前连接或会话处于只读模式，已拦截控制台写入操作")
			}
		}
	}

	if !confirmed {
		if findings := sqlutil.DetectDangerous(sess.Engine, stmts); len(findings) > 0 {
			reasons := make([]string, len(findings))
			for i, f := range findings {
				reasons[i] = f.Reason
			}
			return ConsoleExecResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "检测到高危 SQL 操作，请确认后再执行："+strings.Join(reasons, "；"))
		}
	}

	regCell := func(data []byte, binary bool, mime string) string {
		return s.sessions.Cells.Register(sess.ID, data, binary, mime)
	}

	txBefore := sess.Conn.InTransaction()
	var (
		outputLines  []string
		lastCols     []driver.QueryColumn
		lastRows     [][]any
		totalAff     int64
		hasAffected  bool
	)

	for _, st := range stmts {
		if isRowReturningSQL(sess.Engine, st.Text) {
			stream, err := sess.Conn.Query(ctx, st.Text)
			if err != nil {
				return ConsoleExecResult{}, err
			}
			cols := stream.Columns()
			rows := make([][]any, 0, 64)
			truncated := false
			for stream.Next() {
				if len(rows) >= maxConsoleRows {
					truncated = true
					break
				}
				r, scanErr := stream.ScanRow(regCell)
				if scanErr != nil {
					_ = stream.Close()
					return ConsoleExecResult{}, scanErr
				}
				rows = append(rows, r)
			}
			sErr := stream.Err()
			_ = stream.Close()
			if sErr != nil {
				return ConsoleExecResult{}, sErr
			}
			lastCols = cols
			lastRows = rows
			if truncated {
				outputLines = append(outputLines, fmt.Sprintf("查询成功：返回前 %d 行（结果已按控制台上限截断）", len(rows)))
			} else {
				outputLines = append(outputLines, fmt.Sprintf("查询成功：共返回 %d 行", len(rows)))
			}
		} else {
			aff, lastID, err := sess.Conn.Exec(ctx, st.Text)
			if err != nil {
				return ConsoleExecResult{}, err
			}
			totalAff += aff
			hasAffected = true
			line := fmt.Sprintf("执行成功：影响 %d 行", aff)
			if lastID != "" {
				line += fmt.Sprintf("（LastInsertID=%s）", lastID)
			}
			outputLines = append(outputLines, line)
			if isDDLStatement(st.Text) {
				s.invalidateCompletion(sess.ConnectionID)
			}
		}
	}

	if txBefore != sess.Conn.InTransaction() {
		s.sessions.EmitState(sess, "")
	}

	elapsed := time.Since(start).Milliseconds()
	if s.isConsoleTimingEnabled(sess.ID) {
		outputLines = append(outputLines, fmt.Sprintf("耗时：%d ms", elapsed))
	}

	_, _ = s.store.AppendDbQueryHistory(ctx, state.DbQueryHistoryItem{
		ConnectionID:   sess.ConnectionID,
		ConnectionName: sess.ConnectionName,
		Engine:         sess.Engine,
		DatabaseName:   sess.Conn.DatabaseName(),
		SQLPreview:     sqlutil.RedactSQL(input),
		Status:         "succeeded",
		ElapsedMs:      elapsed,
		AffectedRows:   totalAff,
	})

	newDB := sess.Conn.DatabaseName()
	if newDB == "" {
		newDB = curDB
	}
	_ = curSchema

	res := ConsoleExecResult{
		OutputLines:     nonNilStrings(outputLines),
		Columns:         lastCols,
		Rows:            lastRows,
		ElapsedMs:       elapsed,
		CurrentDatabase: newDB,
		IsMetaCommand:   false,
		PromptLabel:     consolePromptLabel(sess.Engine, newDB),
	}
	if hasAffected {
		aff := totalAff
		res.AffectedRows = &aff
	}
	return res, nil
}

func (s *Service) trySQLMetaCommand(ctx context.Context, sess *session.PinnedSession, input string, start time.Time) (ConsoleExecResult, bool, error) {
	trimmed := strings.TrimSpace(input)
	low := strings.ToLower(trimmed)
	curDB := sess.Conn.DatabaseName()
	curSchema := sess.Conn.SchemaName()

	// help / \h / \?
	if low == "help" || low == `\h` || low == `\?` || strings.HasPrefix(low, `\h `) {
		return ConsoleExecResult{
			OutputLines: []string{
				"RelayDock 交互式数据库控制台内置元命令：",
				`  \l              列出数据库（自动应用白/黑名单与隐藏系统库设置）`,
				`  \dt [pattern]   列出当前库/Schema 的数据表`,
				`  \d <table>      查看指定数据表的列定义、类型、主键与索引`,
				`  \c <db> / USE <db>  切换当前活动数据库`,
				`  \timing [on|off]    开关 SQL 执行耗时显示`,
				`  clear           清空控制台输出缓冲`,
				`  \h / help       显示本帮助信息`,
			},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel(sess.Engine, curDB),
		}, true, nil
	}

	// clear / cls
	if low == "clear" || low == "cls" || low == `\! clear` {
		return ConsoleExecResult{
			OutputLines:     []string{},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel(sess.Engine, curDB),
		}, true, nil
	}

	// \timing [on|off]
	if low == `\timing` || strings.HasPrefix(low, `\timing `) {
		fields := strings.Fields(low)
		enabled := false
		if len(fields) >= 2 {
			switch fields[1] {
			case "on", "1", "true":
				enabled = true
			case "off", "0", "false":
				enabled = false
			default:
				enabled = !s.isConsoleTimingEnabled(sess.ID)
			}
		} else {
			enabled = !s.isConsoleTimingEnabled(sess.ID)
		}
		s.setConsoleTiming(sess.ID, enabled)
		stateText := "已关闭"
		if enabled {
			stateText = "已开启"
		}
		return ConsoleExecResult{
			OutputLines:     []string{"SQL 执行耗时统计（\\timing）" + stateText},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel(sess.Engine, curDB),
		}, true, nil
	}

	// \c <db> | \connect <db> | USE <db>
	if strings.HasPrefix(low, `\c `) || strings.HasPrefix(low, `\connect `) || strings.HasPrefix(low, "use ") {
		rest := strings.TrimSpace(trimmed[strings.IndexByte(trimmed, ' ')+1:])
		rest = strings.TrimRight(rest, "; \t")
		targetDB := trimIdentQuotes(strings.TrimSpace(rest))
		if targetDB == "" {
			return ConsoleExecResult{}, true, rpc.Error("BAD_PARAMS", "请指定要切换的目标数据库名称")
		}
		if err := sess.Conn.UseDatabase(ctx, targetDB, ""); err != nil {
			return ConsoleExecResult{}, true, err
		}
		s.sessions.EmitState(sess, "")
		actualDB := sess.Conn.DatabaseName()
		if actualDB == "" {
			actualDB = targetDB
		}
		return ConsoleExecResult{
			OutputLines:     []string{fmt.Sprintf("已切换当前数据库至 %s", actualDB)},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: actualDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel(sess.Engine, actualDB),
		}, true, nil
	}

	// \l / \l+ (list databases)
	if low == `\l` || low == `\l+` {
		intro := sess.Conn.Introspector()
		if intro == nil {
			return ConsoleExecResult{}, true, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持列出数据库")
		}
		items, _, _, err := intro.ListObjects(ctx, "", "", "database", "", 1000, 0)
		if err != nil {
			return ConsoleExecResult{}, true, err
		}
		if sess.ConnectionID != "" {
			if connModel, cErr := s.store.GetDbConnection(ctx, sess.ConnectionID); cErr == nil {
				items = filterDatabaseObjects(connModel, items)
			}
		}
		cols := []driver.QueryColumn{
			{Name: "name", DBType: "TEXT", CanonicalType: "string", Nullable: false},
			{Name: "engine", DBType: "TEXT", CanonicalType: "string", Nullable: true},
			{Name: "collation", DBType: "TEXT", CanonicalType: "string", Nullable: true},
		}
		rows := make([][]any, 0, len(items))
		for _, it := range items {
			rows = append(rows, []any{it.Name, it.Engine, it.Collation})
		}
		aff := int64(0)
		return ConsoleExecResult{
			OutputLines:     []string{fmt.Sprintf("已列出 %d 个数据库", len(rows))},
			Columns:         cols,
			Rows:            rows,
			AffectedRows:    &aff,
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel(sess.Engine, curDB),
		}, true, nil
	}

	// \dt [pattern] or bare \d
	if low == `\dt` || low == `\dt+` || strings.HasPrefix(low, `\dt `) || strings.HasPrefix(low, `\dt+ `) || low == `\d` || low == `\d+` {
		intro := sess.Conn.Introspector()
		if intro == nil {
			return ConsoleExecResult{}, true, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持列出数据表")
		}
		filter := ""
		if sp := strings.IndexByte(trimmed, ' '); sp > 0 {
			filter = trimIdentQuotes(strings.TrimSpace(trimmed[sp+1:]))
		}
		items, _, _, err := intro.ListObjects(ctx, curDB, curSchema, "table", filter, 1000, 0)
		if err != nil {
			return ConsoleExecResult{}, true, err
		}
		cols := []driver.QueryColumn{
			{Name: "schema", DBType: "TEXT", CanonicalType: "string", Nullable: false},
			{Name: "name", DBType: "TEXT", CanonicalType: "string", Nullable: false},
			{Name: "type", DBType: "TEXT", CanonicalType: "string", Nullable: false},
		}
		rows := make([][]any, 0, len(items))
		for _, it := range items {
			sch := it.Schema
			if sch == "" {
				sch = curSchema
			}
			if sch == "" {
				sch = curDB
			}
			kind := it.Kind
			if kind == "" {
				kind = "table"
			}
			rows = append(rows, []any{sch, it.Name, kind})
		}
		aff := int64(0)
		return ConsoleExecResult{
			OutputLines:     []string{fmt.Sprintf("已列出当前库中的 %d 张数据表", len(rows))},
			Columns:         cols,
			Rows:            rows,
			AffectedRows:    &aff,
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel(sess.Engine, curDB),
		}, true, nil
	}

	// \d <table> / \d+ <table>
	if strings.HasPrefix(low, `\d `) || strings.HasPrefix(low, `\d+ `) {
		intro := sess.Conn.Introspector()
		if intro == nil {
			return ConsoleExecResult{}, true, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持查看表结构")
		}
		rawTarget := strings.TrimSpace(trimmed[strings.IndexByte(trimmed, ' ')+1:])
		rawTarget = strings.TrimRight(rawTarget, "; \t")
		tblSchema := curSchema
		tblName := trimIdentQuotes(rawTarget)
		if dot := strings.IndexByte(rawTarget, '.'); dot > 0 {
			tblSchema = trimIdentQuotes(rawTarget[:dot])
			tblName = trimIdentQuotes(rawTarget[dot+1:])
		}
		if tblName == "" {
			return ConsoleExecResult{}, true, rpc.Error("BAD_PARAMS", "请指定要查看的表名，例如：\\d users")
		}
		info, err := intro.InspectObject(ctx, curDB, tblSchema, "table", tblName)
		if err != nil {
			return ConsoleExecResult{}, true, err
		}
		cols := []driver.QueryColumn{
			{Name: "column", DBType: "TEXT", CanonicalType: "string", Nullable: false},
			{Name: "type", DBType: "TEXT", CanonicalType: "string", Nullable: false},
			{Name: "nullable", DBType: "TEXT", CanonicalType: "string", Nullable: false},
			{Name: "default", DBType: "TEXT", CanonicalType: "string", Nullable: true},
			{Name: "key", DBType: "TEXT", CanonicalType: "string", Nullable: true},
			{Name: "comment", DBType: "TEXT", CanonicalType: "string", Nullable: true},
		}
		pkSet := make(map[string]bool, len(info.PrimaryKey))
		for _, pk := range info.PrimaryKey {
			pkSet[pk] = true
		}
		rows := make([][]any, 0, len(info.Columns))
		for _, c := range info.Columns {
			nullable := "NO"
			if c.Nullable {
				nullable = "YES"
			}
			var defVal any
			if c.DefaultValue != nil {
				defVal = *c.DefaultValue
			}
			keyLabel := ""
			if c.PrimaryKey || pkSet[c.Name] {
				keyLabel = "PRI"
			} else if c.Unique {
				keyLabel = "UNI"
			}
			rows = append(rows, []any{c.Name, c.Type, nullable, defVal, keyLabel, c.Comment})
		}
		lines := []string{fmt.Sprintf("表 %s 结构：共 %d 列，%d 个索引，%d 个外键", info.Name, len(info.Columns), len(info.Indexes), len(info.ForeignKeys))}
		if len(info.PrimaryKey) > 0 {
			lines = append(lines, "主键："+strings.Join(info.PrimaryKey, ", "))
		}
		aff := int64(0)
		return ConsoleExecResult{
			OutputLines:     lines,
			Columns:         cols,
			Rows:            rows,
			AffectedRows:    &aff,
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel(sess.Engine, curDB),
		}, true, nil
	}

	if strings.HasPrefix(trimmed, `\`) {
		return ConsoleExecResult{}, true, rpc.Error("BAD_PARAMS", "不支持的控制台元命令："+strings.Fields(trimmed)[0]+"（输入 \\h 查看支持列表）")
	}
	return ConsoleExecResult{}, false, nil
}

func (s *Service) execRedisConsole(ctx context.Context, sess *session.PinnedSession, input string, confirmed bool) (ConsoleExecResult, error) {
	start := time.Now()
	curDB := sess.Conn.DatabaseName()
	low := strings.ToLower(strings.TrimSpace(input))
	if low == "help" || low == `\h` || low == `\?` {
		return ConsoleExecResult{
			OutputLines:     []string{"Redis 控制台支持直接输入标准 Redis 命令（如 PING、GET key、HGETALL key、SCAN 0、INFO、SELECT 1）"},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel("redis", curDB),
		}, nil
	}
	if low == "clear" || low == "cls" {
		return ConsoleExecResult{
			OutputLines:     []string{},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel("redis", curDB),
		}, nil
	}
	if sess.Conn.KV() == nil {
		return ConsoleExecResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不是 Redis 连接")
	}
	res, err := sess.Conn.KV().ExecCommand(ctx, nil, input, nil, sess.Conn.ReadOnly(), confirmed, sess.EnvTag == "prod")
	if err != nil {
		return ConsoleExecResult{}, err
	}
	if res.RequiresConfirmation {
		return ConsoleExecResult{}, rpc.Error("DB_CONFIRM_REQUIRED", res.DangerousReason)
	}
	newDB := sess.Conn.DatabaseName()
	lines := strings.Split(res.Text, "\n")
	return ConsoleExecResult{
		OutputLines:     lines,
		ElapsedMs:       res.ElapsedMs,
		CurrentDatabase: newDB,
		IsMetaCommand:   false,
		PromptLabel:     consolePromptLabel("redis", newDB),
	}, nil
}

// --- MongoDB mongosh-style Shell Parser & Executor ---

type parsedMongoCmd struct {
	kind       string // "help" | "clear" | "show_dbs" | "show_collections" | "use" | "collection_op"
	dbName     string
	collection string
	method     string // find | countDocuments | count | aggregate | insertOne | insertMany | updateOne | updateMany | deleteOne | deleteMany
	argsRaw    []string
	limit      int64
	skip       int64
	sortJSON   string
}

var (
	reMongoUse   = regexp.MustCompile(`(?i)^use\s+([^\s;]+)\s*;?$`)
	reMongoColOp = regexp.MustCompile(`^db\.([a-zA-Z0-9_$-]+)\.([a-zA-Z0-9_]+)\s*\((.*)$`)
	reMongoChain = regexp.MustCompile(`^\.(limit|skip|sort)\s*\((.*)$`)
)

// ParseMongoShellCommand parses common mongosh commands (show dbs, use <db>, show collections,
// db.<col>.find(...)[.sort(...)][.skip(...)][.limit(...)], countDocuments, aggregate, insertOne, deleteMany, etc.).
func ParseMongoShellCommand(input string) (parsedMongoCmd, error) {
	s := strings.TrimSpace(strings.TrimRight(strings.TrimSpace(input), ";"))
	low := strings.ToLower(s)
	switch {
	case low == "help" || low == `\h` || low == `\?`:
		return parsedMongoCmd{kind: "help"}, nil
	case low == "clear" || low == "cls":
		return parsedMongoCmd{kind: "clear"}, nil
	case low == "show dbs" || low == "show databases":
		return parsedMongoCmd{kind: "show_dbs"}, nil
	case low == "show collections" || low == "show tables":
		return parsedMongoCmd{kind: "show_collections"}, nil
	case low == "db.stats()":
		return parsedMongoCmd{kind: "db_stats"}, nil
	}
	if m := reMongoUse.FindStringSubmatch(s); len(m) == 2 {
		return parsedMongoCmd{kind: "use", dbName: trimIdentQuotes(m[1])}, nil
	}
	if m := reMongoColOp.FindStringSubmatch(s); len(m) == 4 {
		col := m[1]
		method := m[2]
		rest := m[3]
		argsInner, tail, ok := extractBalancedCallBody(rest)
		if !ok {
			return parsedMongoCmd{}, rpc.Error("BAD_PARAMS", "MongoDB 命令括号未闭合："+s)
		}
		cmd := parsedMongoCmd{
			kind:       "collection_op",
			collection: col,
			method:     method,
			argsRaw:    splitTopLevelArgs(argsInner),
		}
		// Parse optional chained .limit(N) / .skip(N) / .sort({...})
		cur := strings.TrimSpace(tail)
		for cur != "" {
			cm := reMongoChain.FindStringSubmatch(cur)
			if len(cm) != 3 {
				return parsedMongoCmd{}, rpc.Error("BAD_PARAMS", "不支持的 MongoDB 链式调用："+cur)
			}
			chMethod := strings.ToLower(cm[1])
			chArg, nextTail, chOK := extractBalancedCallBody(cm[2])
			if !chOK {
				return parsedMongoCmd{}, rpc.Error("BAD_PARAMS", "MongoDB 链式调用括号未闭合")
			}
			switch chMethod {
			case "limit":
				n, err := strconv.ParseInt(strings.TrimSpace(chArg), 10, 64)
				if err != nil || n < 0 {
					return parsedMongoCmd{}, rpc.Error("BAD_PARAMS", "limit 参数必须为非负整数")
				}
				cmd.limit = n
			case "skip":
				n, err := strconv.ParseInt(strings.TrimSpace(chArg), 10, 64)
				if err != nil || n < 0 {
					return parsedMongoCmd{}, rpc.Error("BAD_PARAMS", "skip 参数必须为非负整数")
				}
				cmd.skip = n
			case "sort":
				cmd.sortJSON = normalizeRelaxedJSON(chArg)
			}
			cur = strings.TrimSpace(nextTail)
		}
		return cmd, nil
	}
	return parsedMongoCmd{}, rpc.Error("BAD_PARAMS", "不支持的 MongoDB Shell 语法（支持 show dbs、use <db>、show collections、db.<col>.find/countDocuments/aggregate/insertOne/deleteMany）")
}

func extractBalancedCallBody(afterOpenParen string) (body string, tail string, ok bool) {
	depth := 1
	inStr := byte(0)
	escaped := false
	for i := 0; i < len(afterOpenParen); i++ {
		ch := afterOpenParen[i]
		if inStr != 0 {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == inStr {
				inStr = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inStr = ch
			continue
		}
		if ch == '(' || ch == '{' || ch == '[' {
			depth++
			continue
		}
		if ch == ')' || ch == '}' || ch == ']' {
			depth--
			if depth == 0 && ch == ')' {
				return afterOpenParen[:i], afterOpenParen[i+1:], true
			}
		}
	}
	return "", "", false
}

func splitTopLevelArgs(inner string) []string {
	trimmed := strings.TrimSpace(inner)
	if trimmed == "" {
		return nil
	}
	var args []string
	depth := 0
	inStr := byte(0)
	escaped := false
	start := 0
	for i := 0; i < len(trimmed); i++ {
		ch := trimmed[i]
		if inStr != 0 {
			if escaped {
				escaped = false
				continue
			}
			if ch == '\\' {
				escaped = true
				continue
			}
			if ch == inStr {
				inStr = 0
			}
			continue
		}
		if ch == '"' || ch == '\'' {
			inStr = ch
			continue
		}
		if ch == '(' || ch == '{' || ch == '[' {
			depth++
		} else if ch == ')' || ch == '}' || ch == ']' {
			if depth > 0 {
				depth--
			}
		} else if ch == ',' && depth == 0 {
			args = append(args, strings.TrimSpace(trimmed[start:i]))
			start = i + 1
		}
	}
	args = append(args, strings.TrimSpace(trimmed[start:]))
	return args
}

// normalizeRelaxedJSON converts single-quoted JS strings and unquoted keys in simple mongosh objects
// (e.g. `{status: 'paid', $gt: 10}`) into valid JSON while leaving valid JSON untouched.
func normalizeRelaxedJSON(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" || json.Valid([]byte(s)) {
		return s
	}
	// Replace single-quoted strings with double-quoted strings safely
	var b strings.Builder
	b.Grow(len(s) + 16)
	inDouble := false
	inSingle := false
	escaped := false
	for i := 0; i < len(s); i++ {
		ch := s[i]
		if inDouble {
			b.WriteByte(ch)
			if escaped {
				escaped = false
			} else if ch == '\\' {
				escaped = true
			} else if ch == '"' {
				inDouble = false
			}
			continue
		}
		if inSingle {
			if escaped {
				b.WriteByte(ch)
				escaped = false
			} else if ch == '\\' {
				b.WriteByte(ch)
				escaped = true
			} else if ch == '\'' {
				b.WriteByte('"')
				inSingle = false
			} else if ch == '"' {
				b.WriteString(`\"`)
			} else {
				b.WriteByte(ch)
			}
			continue
		}
		if ch == '"' {
			inDouble = true
			b.WriteByte(ch)
			continue
		}
		if ch == '\'' {
			inSingle = true
			b.WriteByte('"')
			continue
		}
		b.WriteByte(ch)
	}
	step1 := b.String()
	if json.Valid([]byte(step1)) {
		return step1
	}
	// Quote unquoted object keys: { key: ... , $op: ... }
	reUnquotedKey := regexp.MustCompile(`([{\[,]\s*)([a-zA-Z_$][a-zA-Z0-9_$.-]*)(\s*:)`)
	return reUnquotedKey.ReplaceAllString(step1, `$1"$2"$3`)
}

func (s *Service) execMongoConsole(ctx context.Context, sess *session.PinnedSession, input string, confirmed bool) (ConsoleExecResult, error) {
	start := time.Now()
	curDB := sess.Conn.DatabaseName()
	if curDB == "" {
		curDB = "test"
	}

	cmd, err := ParseMongoShellCommand(input)
	if err != nil {
		return ConsoleExecResult{}, err
	}

	switch cmd.kind {
	case "help":
		return ConsoleExecResult{
			OutputLines: []string{
				"MongoDB Shell 控制台支持命令：",
				"  show dbs / show databases",
				"  use <database>",
				"  show collections",
				"  db.<collection>.find([filter], [projection])[.sort(...)][.skip(n)][.limit(n)]",
				"  db.<collection>.countDocuments([filter])",
				"  db.<collection>.aggregate([pipeline...])",
				"  db.<collection>.insertOne({doc})",
				"  db.<collection>.deleteMany({filter})（需显式确认）",
			},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel("mongodb", curDB),
		}, nil

	case "clear":
		return ConsoleExecResult{
			OutputLines:     []string{},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel("mongodb", curDB),
		}, nil

	case "use":
		if err := sess.Conn.UseDatabase(ctx, cmd.dbName, ""); err != nil {
			return ConsoleExecResult{}, err
		}
		s.sessions.EmitState(sess, "")
		newDB := sess.Conn.DatabaseName()
		if newDB == "" {
			newDB = cmd.dbName
		}
		return ConsoleExecResult{
			OutputLines:     []string{"switched to db " + newDB},
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: newDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel("mongodb", newDB),
		}, nil

	case "show_dbs":
		intro := sess.Conn.Introspector()
		if intro == nil {
			return ConsoleExecResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前 MongoDB 会话不支持列出数据库")
		}
		items, _, _, err := intro.ListObjects(ctx, "", "", "database", "", 1000, 0)
		if err != nil {
			return ConsoleExecResult{}, err
		}
		if sess.ConnectionID != "" {
			if connModel, cErr := s.store.GetDbConnection(ctx, sess.ConnectionID); cErr == nil {
				items = filterDatabaseObjects(connModel, items)
			}
		}
		cols := []driver.QueryColumn{
			{Name: "database", DBType: "STRING", CanonicalType: "string", Nullable: false},
			{Name: "sizeBytes", DBType: "INT64", CanonicalType: "int", Nullable: true},
		}
		rows := make([][]any, 0, len(items))
		lines := make([]string, 0, len(items))
		for _, it := range items {
			var sz any
			if it.DataBytes != nil {
				sz = *it.DataBytes
			}
			rows = append(rows, []any{it.Name, sz})
			lines = append(lines, it.Name)
		}
		return ConsoleExecResult{
			OutputLines:     lines,
			Columns:         cols,
			Rows:            rows,
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel("mongodb", curDB),
		}, nil

	case "show_collections":
		intro := sess.Conn.Introspector()
		if intro == nil {
			return ConsoleExecResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前 MongoDB 会话不支持列出集合")
		}
		items, _, _, err := intro.ListObjects(ctx, curDB, "", "collection", "", 1000, 0)
		if err != nil {
			return ConsoleExecResult{}, err
		}
		cols := []driver.QueryColumn{
			{Name: "collection", DBType: "STRING", CanonicalType: "string", Nullable: false},
			{Name: "kind", DBType: "STRING", CanonicalType: "string", Nullable: false},
		}
		rows := make([][]any, 0, len(items))
		lines := make([]string, 0, len(items))
		for _, it := range items {
			rows = append(rows, []any{it.Name, it.Kind})
			lines = append(lines, it.Name)
		}
		return ConsoleExecResult{
			OutputLines:     lines,
			Columns:         cols,
			Rows:            rows,
			ElapsedMs:       time.Since(start).Milliseconds(),
			CurrentDatabase: curDB,
			IsMetaCommand:   true,
			PromptLabel:     consolePromptLabel("mongodb", curDB),
		}, nil

	case "db_stats":
		runner, ok := sess.Conn.Document().(driver.MongoCommandRunner)
		if !ok || runner == nil {
			return ConsoleExecResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前 MongoDB 会话不支持 db.stats() 管理命令")
		}
		statsDoc, err := runner.RunCommand(ctx, curDB, bson.D{{Key: "dbStats", Value: 1}})
		if err != nil {
			return ConsoleExecResult{}, err
		}
		return formatMongoDocsConsoleResult([]any{statsDoc}, time.Since(start).Milliseconds(), curDB), nil

	case "collection_op":
		doc := sess.Conn.Document()
		if doc == nil {
			return ConsoleExecResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "该会话不支持 MongoDB 文档操作")
		}
		switch cmd.method {
		case "find":
			filterJSON := "{}"
			if len(cmd.argsRaw) >= 1 && cmd.argsRaw[0] != "" {
				filterJSON = normalizeRelaxedJSON(cmd.argsRaw[0])
			}
			projJSON := ""
			if len(cmd.argsRaw) >= 2 && cmd.argsRaw[1] != "" {
				projJSON = normalizeRelaxedJSON(cmd.argsRaw[1])
			}
			limit := cmd.limit
			if limit <= 0 {
				limit = 50
			}
			res, err := doc.Find(ctx, driver.MongoFindSpec{
				Database:       curDB,
				Collection:     cmd.collection,
				FilterJSON:     filterJSON,
				ProjectionJSON: projJSON,
				SortJSON:       cmd.sortJSON,
				Skip:           cmd.skip,
				Limit:          limit,
			})
			if err != nil {
				return ConsoleExecResult{}, err
			}
			return formatMongoDocsConsoleResult(res.Documents, res.ElapsedMs, curDB), nil

		case "countDocuments", "count":
			filterJSON := "{}"
			if len(cmd.argsRaw) >= 1 && cmd.argsRaw[0] != "" {
				filterJSON = normalizeRelaxedJSON(cmd.argsRaw[0])
			}
			pipeline := fmt.Sprintf(`[{"$match": %s}, {"$count": "count"}]`, filterJSON)
			res, err := doc.Aggregate(ctx, driver.MongoAggregateSpec{
				Database:     curDB,
				Collection:   cmd.collection,
				PipelineJSON: pipeline,
				MaxDocs:      1,
			}, true)
			if err != nil {
				return ConsoleExecResult{}, err
			}
			var cnt int64
			if len(res.Documents) > 0 {
				if m, ok := res.Documents[0].(map[string]any); ok {
					switch v := m["count"].(type) {
					case int64:
						cnt = v
					case int32:
						cnt = int64(v)
					case int:
						cnt = int64(v)
					case float64:
						cnt = int64(v)
					}
				}
			}
			return ConsoleExecResult{
				OutputLines:     []string{strconv.FormatInt(cnt, 10)},
				Columns:         []driver.QueryColumn{{Name: "count", DBType: "INT64", CanonicalType: "int", Nullable: false}},
				Rows:            [][]any{{cnt}},
				ElapsedMs:       res.ElapsedMs,
				CurrentDatabase: curDB,
				PromptLabel:     consolePromptLabel("mongodb", curDB),
			}, nil

		case "aggregate":
			if len(cmd.argsRaw) < 1 || cmd.argsRaw[0] == "" {
				return ConsoleExecResult{}, rpc.Error("BAD_PARAMS", "aggregate 需要提供管道数组 JSON")
			}
			res, err := doc.Aggregate(ctx, driver.MongoAggregateSpec{
				Database:     curDB,
				Collection:   cmd.collection,
				PipelineJSON: normalizeRelaxedJSON(cmd.argsRaw[0]),
				MaxDocs:      200,
			}, sess.Conn.ReadOnly())
			if err != nil {
				return ConsoleExecResult{}, err
			}
			return formatMongoDocsConsoleResult(res.Documents, res.ElapsedMs, curDB), nil

		case "insertOne":
			if sess.Conn.ReadOnly() {
				return ConsoleExecResult{}, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截写入操作")
			}
			if len(cmd.argsRaw) < 1 || cmd.argsRaw[0] == "" {
				return ConsoleExecResult{}, rpc.Error("BAD_PARAMS", "insertOne 需要提供文档对象")
			}
			res, err := doc.Mutate(ctx, driver.MongoMutateSpec{
				Database:     curDB,
				Collection:   cmd.collection,
				Op:           "insert_one",
				DocumentJSON: normalizeRelaxedJSON(cmd.argsRaw[0]),
				Confirmed:    true,
			}, sess.Conn.ReadOnly())
			if err != nil {
				return ConsoleExecResult{}, err
			}
			aff := int64(len(res.InsertedIDs))
			return ConsoleExecResult{
				OutputLines:     []string{fmt.Sprintf("已插入 %d 条文档（IDs: %s）", aff, strings.Join(res.InsertedIDs, ", "))},
				AffectedRows:    &aff,
				ElapsedMs:       res.ElapsedMs,
				CurrentDatabase: curDB,
				PromptLabel:     consolePromptLabel("mongodb", curDB),
			}, nil

		case "deleteMany":
			if sess.Conn.ReadOnly() {
				return ConsoleExecResult{}, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截删除操作")
			}
			if !confirmed {
				return ConsoleExecResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "db."+cmd.collection+".deleteMany 属于高危批量删除操作，请显式确认后再执行")
			}
			filterJSON := "{}"
			if len(cmd.argsRaw) >= 1 && cmd.argsRaw[0] != "" {
				filterJSON = normalizeRelaxedJSON(cmd.argsRaw[0])
			}
			res, err := doc.Mutate(ctx, driver.MongoMutateSpec{
				Database:   curDB,
				Collection: cmd.collection,
				Op:         "delete_many",
				FilterJSON: filterJSON,
				Confirmed:  true,
			}, sess.Conn.ReadOnly())
			if err != nil {
				return ConsoleExecResult{}, err
			}
			aff := res.DeletedCount
			return ConsoleExecResult{
				OutputLines:     []string{fmt.Sprintf("已删除 %d 条文档", aff)},
				AffectedRows:    &aff,
				ElapsedMs:       res.ElapsedMs,
				CurrentDatabase: curDB,
				PromptLabel:     consolePromptLabel("mongodb", curDB),
			}, nil

		case "deleteOne":
			if sess.Conn.ReadOnly() {
				return ConsoleExecResult{}, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截删除操作")
			}
			filterJSON := "{}"
			if len(cmd.argsRaw) >= 1 && cmd.argsRaw[0] != "" {
				filterJSON = normalizeRelaxedJSON(cmd.argsRaw[0])
			}
			res, err := doc.Mutate(ctx, driver.MongoMutateSpec{
				Database:   curDB,
				Collection: cmd.collection,
				Op:         "delete_one",
				FilterJSON: filterJSON,
				Confirmed:  true,
			}, sess.Conn.ReadOnly())
			if err != nil {
				return ConsoleExecResult{}, err
			}
			aff := res.DeletedCount
			return ConsoleExecResult{
				OutputLines:     []string{fmt.Sprintf("已删除 %d 条文档", aff)},
				AffectedRows:    &aff,
				ElapsedMs:       res.ElapsedMs,
				CurrentDatabase: curDB,
				PromptLabel:     consolePromptLabel("mongodb", curDB),
			}, nil

		case "updateOne", "updateMany":
			if sess.Conn.ReadOnly() {
				return ConsoleExecResult{}, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截更新操作")
			}
			if cmd.method == "updateMany" && !confirmed {
				return ConsoleExecResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "db."+cmd.collection+".updateMany 属于高危批量更新操作，请显式确认后再执行")
			}
			if len(cmd.argsRaw) < 2 {
				return ConsoleExecResult{}, rpc.Error("BAD_PARAMS", cmd.method+" 需要提供 filter 与 update 两个参数")
			}
			op := "update_one"
			if cmd.method == "updateMany" {
				op = "update_many"
			}
			res, err := doc.Mutate(ctx, driver.MongoMutateSpec{
				Database:   curDB,
				Collection: cmd.collection,
				Op:         op,
				FilterJSON: normalizeRelaxedJSON(cmd.argsRaw[0]),
				UpdateJSON: normalizeRelaxedJSON(cmd.argsRaw[1]),
				Confirmed:  true,
			}, sess.Conn.ReadOnly())
			if err != nil {
				return ConsoleExecResult{}, err
			}
			aff := res.ModifiedCount
			return ConsoleExecResult{
				OutputLines:     []string{fmt.Sprintf("匹配 %d 条，已更新 %d 条文档", res.MatchedCount, res.ModifiedCount)},
				AffectedRows:    &aff,
				ElapsedMs:       res.ElapsedMs,
				CurrentDatabase: curDB,
				PromptLabel:     consolePromptLabel("mongodb", curDB),
			}, nil

		default:
			return ConsoleExecResult{}, rpc.Error("BAD_PARAMS", "不支持的 MongoDB 集合方法："+cmd.method)
		}
	}

	return ConsoleExecResult{}, rpc.Error("BAD_PARAMS", "无法解析 MongoDB 控制台命令")
}

func formatMongoDocsConsoleResult(docs []any, elapsedMs int64, curDB string) ConsoleExecResult {
	lines := make([]string, 0, len(docs)+1)
	rows := make([][]any, 0, len(docs))
	for _, d := range docs {
		b, err := json.Marshal(d)
		s := fmt.Sprint(d)
		if err == nil {
			s = string(b)
		}
		lines = append(lines, s)
		rows = append(rows, []any{s})
	}
	if len(lines) == 0 {
		lines = append(lines, "(0 documents)")
	}
	return ConsoleExecResult{
		OutputLines:     lines,
		Columns:         []driver.QueryColumn{{Name: "document", DBType: "JSON", CanonicalType: "json", Nullable: false}},
		Rows:            rows,
		ElapsedMs:       elapsedMs,
		CurrentDatabase: curDB,
		PromptLabel:     consolePromptLabel("mongodb", curDB),
	}
}

func nonNilStrings(s []string) []string {
	if s == nil {
		return []string{}
	}
	return s
}

func (s *Service) isConsoleTimingEnabled(sessID string) bool {
	s.consoleMu.Lock()
	defer s.consoleMu.Unlock()
	return s.consoleTiming[sessID]
}

func (s *Service) setConsoleTiming(sessID string, enabled bool) {
	s.consoleMu.Lock()
	if s.consoleTiming == nil {
		s.consoleTiming = make(map[string]bool)
	}
	if enabled {
		s.consoleTiming[sessID] = true
	} else {
		delete(s.consoleTiming, sessID)
	}
	s.consoleMu.Unlock()
}
