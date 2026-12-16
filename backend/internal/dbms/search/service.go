package search

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

const (
	defaultMaxHits           = 200
	hardMaxHits              = 5000
	maxConcurrentConnections = 4
	dataScanPageSize         = 200
	maxDataRowsPerTable      = 10000
	maxRedisScanKeys         = 5000
	maxSnippetBytes          = 240
)

type activeSearch struct {
	cancel     context.CancelFunc
	userCancel atomic.Bool
}

// Service manages asynchronous global object and data searches across connections.
type Service struct {
	store   *state.Store
	resolve ConnResolver
	emitter *session.SafeEmitter

	lifeCtx context.Context
	lifeEnd context.CancelFunc

	mu     sync.Mutex
	active map[string]*activeSearch
	wg     sync.WaitGroup
}

// New creates a search.Service.
func New(store *state.Store, resolve ConnResolver, emitter *session.SafeEmitter) *Service {
	if emitter == nil {
		emitter = session.NewSafeEmitter(nil)
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Service{
		store:   store,
		resolve: resolve,
		emitter: emitter,
		lifeCtx: ctx,
		lifeEnd: cancel,
		active:  make(map[string]*activeSearch),
	}
}

func newSearchID() string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return "search-" + hex.EncodeToString(b[:])
}

type matcher struct {
	mode          string
	caseSensitive bool
	query         string
	queryLower    string
	re            *regexp.Regexp
}

func buildMatcher(query, mode string, caseSensitive bool) (*matcher, error) {
	if strings.TrimSpace(query) == "" {
		return nil, rpc.Error("BAD_PARAMS", "搜索关键字 query 不能为空")
	}
	m := strings.ToLower(strings.TrimSpace(mode))
	if m == "" {
		m = "contains"
	}
	switch m {
	case "contains", "exact", "regex":
	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的匹配模式 matchMode："+mode)
	}
	out := &matcher{
		mode:          m,
		caseSensitive: caseSensitive,
		query:         query,
		queryLower:    strings.ToLower(query),
	}
	if m == "regex" {
		if len(query) > 256 {
			return nil, rpc.Error("BAD_PARAMS", "搜索正则表达式长度不能超过 256 字节")
		}
		pat := query
		if !caseSensitive {
			pat = "(?i)" + pat
		}
		re, err := regexp.Compile(pat)
		if err != nil {
			return nil, rpc.Error("BAD_PARAMS", "搜索正则表达式无效："+err.Error())
		}
		out.re = re
	}
	return out, nil
}

func (m *matcher) match(text string) (bool, string) {
	if text == "" {
		return false, ""
	}
	switch m.mode {
	case "exact":
		if m.caseSensitive {
			if text == m.query {
				return true, excerptAround(text, 0, len(text))
			}
			return false, ""
		}
		if strings.EqualFold(text, m.query) {
			return true, excerptAround(text, 0, len(text))
		}
		return false, ""

	case "regex":
		loc := m.re.FindStringIndex(text)
		if loc == nil {
			return false, ""
		}
		return true, excerptAround(text, loc[0], loc[1])

	default: // contains
		if m.caseSensitive {
			idx := strings.Index(text, m.query)
			if idx < 0 {
				return false, ""
			}
			return true, excerptAround(text, idx, idx+len(m.query))
		}
		idx := strings.Index(strings.ToLower(text), m.queryLower)
		if idx < 0 {
			return false, ""
		}
		return true, excerptAround(text, idx, min(idx+len(m.query), len(text)))
	}
}

func excerptAround(text string, matchStart, matchEnd int) string {
	clean := strings.ReplaceAll(strings.ReplaceAll(text, "\r", " "), "\n", " ")
	if len(clean) <= maxSnippetBytes {
		return clean
	}
	half := maxSnippetBytes / 2
	start := matchStart - half
	if start < 0 {
		start = 0
	}
	for start > 0 && start < len(clean) && !utf8.RuneStart(clean[start]) {
		start--
	}
	end := start + maxSnippetBytes
	if end > len(clean) {
		end = len(clean)
	}
	if matchEnd > end && matchEnd <= len(clean) {
		end = min(len(clean), matchEnd+40)
	}
	for end > start && end < len(clean) && !utf8.RuneStart(clean[end]) {
		end--
	}
	prefix := ""
	suffix := ""
	if start > 0 {
		prefix = "..."
	}
	if end < len(clean) {
		suffix = "..."
	}
	return prefix + clean[start:end] + suffix
}

// Start validates search parameters and immediately returns a searchId while streaming
// db.search.hit and db.search.done events in the background.
func (s *Service) Start(_ context.Context, params StartParams) (string, error) {
	if len(params.ConnectionIDs) == 0 {
		return "", rpc.Error("BAD_PARAMS", "全局搜索至少需要选择一个数据库连接")
	}
	scope := strings.ToLower(strings.TrimSpace(params.Scope))
	if scope == "" {
		scope = "both"
	}
	if scope != "objects" && scope != "data" && scope != "both" {
		return "", rpc.Error("BAD_PARAMS", "scope 仅支持 objects、data 或 both")
	}
	m, err := buildMatcher(params.Query, params.MatchMode, params.CaseSensitive)
	if err != nil {
		return "", err
	}
	maxHits := params.MaxHits
	if maxHits <= 0 {
		maxHits = defaultMaxHits
	}
	if maxHits > hardMaxHits {
		maxHits = hardMaxHits
	}

	searchID := newSearchID()
	searchCtx, cancel := context.WithCancel(s.lifeCtx)
	entry := &activeSearch{cancel: cancel}

	s.mu.Lock()
	s.active[searchID] = entry
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wg.Done()
		defer cancel()
		defer func() {
			s.mu.Lock()
			delete(s.active, searchID)
			s.mu.Unlock()
		}()
		s.runSearch(searchCtx, entry, searchID, params, scope, m, maxHits)
	}()

	return searchID, nil
}

// Cancel aborts an in-flight search by searchId.
func (s *Service) Cancel(searchID string) bool {
	s.mu.Lock()
	entry, ok := s.active[strings.TrimSpace(searchID)]
	s.mu.Unlock()
	if ok && entry != nil {
		entry.userCancel.Store(true)
		entry.cancel()
		return true
	}
	return false
}

// Close cancels all active searches and waits for clean exit.
func (s *Service) Close() {
	s.lifeEnd()
	s.mu.Lock()
	for _, entry := range s.active {
		if entry != nil {
			entry.cancel()
		}
	}
	s.mu.Unlock()
	s.wg.Wait()
}

type searchState struct {
	searchID   string
	scope      string
	matcher    *matcher
	maxHits    int64
	dbFilter   map[string]bool
	kindFilter map[string]bool

	ctx    context.Context
	cancel context.CancelFunc
	emit   *session.SafeEmitter

	seq         atomic.Int64
	hits        atomic.Int64
	truncated   atomic.Bool
	scannedConn atomic.Int64
	scannedObj  atomic.Int64

	warnMu   sync.Mutex
	warnings []string
}

func (st *searchState) addWarning(msg string) {
	st.warnMu.Lock()
	if len(st.warnings) < 50 {
		st.warnings = append(st.warnings, msg)
	}
	st.warnMu.Unlock()
}

func (st *searchState) emitHit(h Hit) bool {
	n := st.hits.Add(1)
	if n > st.maxHits {
		st.hits.Add(-1)
		st.truncated.Store(true)
		st.cancel()
		return false
	}
	h.SearchID = st.searchID
	st.emit.EmitBounded(rpc.Event{
		Topic: "db.search.hit",
		Seq:   st.seq.Add(1),
		Data:  h,
	})
	if n >= st.maxHits {
		st.truncated.Store(true)
		st.cancel()
		return false
	}
	return true
}

func (s *Service) runSearch(ctx context.Context, entry *activeSearch, searchID string, params StartParams, scope string, m *matcher, maxHits int) {
	start := time.Now()
	runCtx, runCancel := context.WithCancel(ctx)
	defer runCancel()

	st := &searchState{
		searchID:   searchID,
		scope:      scope,
		matcher:    m,
		maxHits:    int64(maxHits),
		dbFilter:   toLowerSet(params.Databases),
		kindFilter: toLowerSet(params.ObjectKinds),
		ctx:        runCtx,
		cancel:     runCancel,
		emit:       s.emitter,
	}

	// Deduplicate connectionIds
	seenConn := make(map[string]bool, len(params.ConnectionIDs))
	connIDs := make([]string, 0, len(params.ConnectionIDs))
	for _, cid := range params.ConnectionIDs {
		cid = strings.TrimSpace(cid)
		if cid != "" && !seenConn[cid] {
			seenConn[cid] = true
			connIDs = append(connIDs, cid)
		}
	}

	sem := make(chan struct{}, maxConcurrentConnections)
	var wg sync.WaitGroup
	for _, cid := range connIDs {
		if runCtx.Err() != nil {
			break
		}
		wg.Add(1)
		sem <- struct{}{}
		go func(connID string) {
			defer wg.Done()
			defer func() { <-sem }()
			s.searchOneConnection(st, connID)
		}(cid)
	}
	wg.Wait()

	status := "succeeded"
	errCode := ""
	errMsg := ""
	if entry.userCancel.Load() || (ctx.Err() != nil && !st.truncated.Load()) {
		status = "cancelled"
		errCode = "DB_SEARCH_CANCELLED"
		errMsg = "全局搜索已取消"
	}

	s.emitter.EmitBounded(rpc.Event{
		Topic: "db.search.done",
		Seq:   st.seq.Add(1),
		Data: DoneEventData{
			SearchID:           searchID,
			Status:             status,
			TotalHits:          int(st.hits.Load()),
			Truncated:          st.truncated.Load(),
			ScannedConnections: int(st.scannedConn.Load()),
			ScannedObjects:     int(st.scannedObj.Load()),
			ElapsedMs:          time.Since(start).Milliseconds(),
			Warnings:           st.warnings,
			ErrorCode:          errCode,
			ErrorMessage:       errMsg,
		},
	})
}

func (s *Service) searchOneConnection(st *searchState, connID string) {
	if st.ctx.Err() != nil {
		return
	}
	connModel, err := s.store.GetDbConnection(st.ctx, connID)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			st.addWarning(fmt.Sprintf("连接 %s 读取失败：%s", connID, sqlutil.RedactSQL(err.Error())))
		}
		return
	}

	cfg, err := s.resolve(st.ctx, connID, "", "", true)
	if err != nil {
		if !errors.Is(err, context.Canceled) {
			st.addWarning(fmt.Sprintf("连接「%s」解析失败：%s", connModel.Name, sqlutil.RedactSQL(err.Error())))
		}
		return
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		st.addWarning(fmt.Sprintf("连接「%s」引擎不受支持：%s", connModel.Name, cfg.Engine))
		return
	}
	conn, err := drv.OpenPinned(st.ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		if !errors.Is(err, context.Canceled) {
			st.addWarning(fmt.Sprintf("连接「%s」打开失败：%s", connModel.Name, sqlutil.RedactSQL(err.Error())))
		}
		return
	}
	defer conn.Close()
	st.scannedConn.Add(1)

	switch conn.Engine() {
	case "redis":
		s.searchRedis(st, connModel, conn)
	case "mongodb":
		s.searchMongo(st, connModel, conn)
	default:
		s.searchSQL(st, connModel, conn)
	}
}

func (s *Service) searchSQL(st *searchState, connModel state.DbConnection, conn driver.PinnedConn) {
	intro := conn.Introspector()
	d := conn.Dialect()
	if intro == nil || d == nil {
		return
	}

	// Determine target databases
	var databases []string
	if len(st.dbFilter) > 0 {
		for db := range st.dbFilter {
			databases = append(databases, db)
		}
		slices.Sort(databases)
	} else if conn.DatabaseName() != "" {
		databases = []string{conn.DatabaseName()}
	} else {
		if objs, _, _, err := intro.ListObjects(st.ctx, "", "", "database", "", 50, 0); err == nil && len(objs) > 0 {
			for _, o := range objs {
				databases = append(databases, o.Name)
			}
		} else {
			databases = []string{""}
		}
	}

	objectKinds := []string{"table", "view", "trigger", "function", "procedure"}
	if len(st.kindFilter) > 0 {
		filtered := make([]string, 0, len(objectKinds))
		for _, k := range objectKinds {
			if st.kindFilter[k] {
				filtered = append(filtered, k)
			}
		}
		objectKinds = filtered
	}

	type tableTarget struct {
		db     string
		schema string
		name   string
		info   *driver.TableInspect
	}
	var dataTables []tableTarget

	// Phase 1: Objects (names, columns, indexes, triggers, DDL source)
	wantObjects := st.scope == "objects" || st.scope == "both"
	wantData := st.scope == "data" || st.scope == "both"

	for _, dbName := range databases {
		if st.ctx.Err() != nil {
			return
		}
		schemaName := conn.SchemaName()

		// Always list tables if we need objects or data
		if wantObjects || wantData {
			kindsToList := objectKinds
			if !wantObjects {
				kindsToList = []string{"table"}
			}
			for _, kind := range kindsToList {
				if st.ctx.Err() != nil {
					return
				}
				objs, _, _, err := intro.ListObjects(st.ctx, dbName, schemaName, kind, "", 2000, 0)
				if err != nil {
					continue
				}
				for _, o := range objs {
					if st.ctx.Err() != nil {
						return
					}
					st.scannedObj.Add(1)
					objSchema := o.Schema
					if objSchema == "" {
						objSchema = schemaName
					}
					objDB := o.Database
					if objDB == "" {
						objDB = dbName
					}

					if wantObjects {
						if ok, snip := st.matcher.match(o.Name); ok {
							if !st.emitHit(Hit{
								ConnectionID:   connModel.ID,
								ConnectionName: connModel.Name,
								Engine:         conn.Engine(),
								Database:       objDB,
								Schema:         objSchema,
								HitKind:        "object",
								ObjectKind:     kind,
								ObjectName:     o.Name,
								Snippet:        snip,
							}) {
								return
							}
						}
					}

					var inspected *driver.TableInspect
					if kind == "table" || kind == "view" {
						if ti, iErr := intro.InspectObject(st.ctx, objDB, objSchema, kind, o.Name); iErr == nil {
							inspected = &ti
						}
					}

					if wantObjects && inspected != nil {
						for _, col := range inspected.Columns {
							colLine := strings.TrimSpace(col.Name + " " + col.Type + " " + col.Comment)
							if ok, _ := st.matcher.match(col.Name); ok {
								if !st.emitHit(Hit{
									ConnectionID:   connModel.ID,
									ConnectionName: connModel.Name,
									Engine:         conn.Engine(),
									Database:       objDB,
									Schema:         objSchema,
									HitKind:        "column",
									ObjectKind:     kind,
									ObjectName:     o.Name,
									ColumnName:     col.Name,
									Snippet:        excerptAround(colLine, 0, len(colLine)),
								}) {
									return
								}
							} else if col.Comment != "" {
								if okC, snipC := st.matcher.match(col.Comment); okC {
									if !st.emitHit(Hit{
										ConnectionID:   connModel.ID,
										ConnectionName: connModel.Name,
										Engine:         conn.Engine(),
										Database:       objDB,
										Schema:         objSchema,
										HitKind:        "column",
										ObjectKind:     kind,
										ObjectName:     o.Name,
										ColumnName:     col.Name,
										Snippet:        snipC,
									}) {
										return
									}
								}
							}
						}
						for _, idx := range inspected.Indexes {
							if ok, snip := st.matcher.match(idx.Name); ok {
								if !st.emitHit(Hit{
									ConnectionID:   connModel.ID,
									ConnectionName: connModel.Name,
									Engine:         conn.Engine(),
									Database:       objDB,
									Schema:         objSchema,
									HitKind:        "object",
									ObjectKind:     "index",
									ObjectName:     o.Name + "." + idx.Name,
									Snippet:        snip,
								}) {
									return
								}
							}
						}
						for _, trg := range inspected.Triggers {
							if ok, snip := st.matcher.match(trg.Name); ok {
								if !st.emitHit(Hit{
									ConnectionID:   connModel.ID,
									ConnectionName: connModel.Name,
									Engine:         conn.Engine(),
									Database:       objDB,
									Schema:         objSchema,
									HitKind:        "object",
									ObjectKind:     "trigger",
									ObjectName:     trg.Name,
									Snippet:        snip,
								}) {
									return
								}
							} else if okS, snipS := st.matcher.match(trg.Statement); okS {
								if !st.emitHit(Hit{
									ConnectionID:   connModel.ID,
									ConnectionName: connModel.Name,
									Engine:         conn.Engine(),
									Database:       objDB,
									Schema:         objSchema,
									HitKind:        "source",
									ObjectKind:     "trigger",
									ObjectName:     trg.Name,
									Snippet:        snipS,
								}) {
									return
								}
							}
						}
					}

					if wantObjects && (kind == "view" || kind == "trigger" || kind == "function" || kind == "procedure") {
						if ddl, dErr := intro.GetDDL(st.ctx, objDB, objSchema, kind, o.Name); dErr == nil && ddl != "" {
							if ok, snip := st.matcher.match(ddl); ok {
								if !st.emitHit(Hit{
									ConnectionID:   connModel.ID,
									ConnectionName: connModel.Name,
									Engine:         conn.Engine(),
									Database:       objDB,
									Schema:         objSchema,
									HitKind:        "source",
									ObjectKind:     kind,
									ObjectName:     o.Name,
									Snippet:        snip,
								}) {
									return
								}
							}
						}
					}

					if wantData && kind == "table" {
						dataTables = append(dataTables, tableTarget{
							db:     objDB,
							schema: objSchema,
							name:   o.Name,
							info:   inspected,
						})
					}
				}
			}
		}
	}

	// Phase 2: Data scan (streaming paginated per table)
	if !wantData || st.ctx.Err() != nil {
		return
	}

	for _, tbl := range dataTables {
		if st.ctx.Err() != nil {
			return
		}
		info := tbl.info
		if info == nil {
			ti, err := intro.InspectObject(st.ctx, tbl.db, tbl.schema, "table", tbl.name)
			if err != nil {
				continue
			}
			info = &ti
		}
		if len(info.Columns) == 0 {
			continue
		}

		colNames := make([]string, len(info.Columns))
		qCols := make([]string, len(info.Columns))
		for i, c := range info.Columns {
			colNames[i] = c.Name
			qCols[i] = d.QuoteIdent(c.Name)
		}
		pkIndices := make(map[string]int, len(info.PrimaryKey))
		for _, pk := range info.PrimaryKey {
			for i, c := range colNames {
				if strings.EqualFold(c, pk) {
					pkIndices[c] = i
					break
				}
			}
		}

		fallbackOrder := d.QuoteIdent(colNames[0]) + " ASC"
		if len(info.PrimaryKey) > 0 {
			fallbackOrder = d.QuoteIdent(info.PrimaryKey[0]) + " ASC"
		}
		target := d.QuoteTable(tbl.db, tbl.schema, tbl.name)

		for offset := 0; offset < maxDataRowsPerTable; offset += dataScanPageSize {
			if st.ctx.Err() != nil {
				return
			}
			q, args := driver.BuildPaginatedSelectSQL(
				d,
				strings.Join(qCols, ", "),
				target,
				"",
				"",
				fallbackOrder,
				nil,
				dataScanPageSize,
				offset,
			)
			stream, err := conn.Query(st.ctx, q, args...)
			if err != nil {
				break
			}
			rowsRead := 0
			for stream.Next() {
				if st.ctx.Err() != nil {
					_ = stream.Close()
					return
				}
				row, rErr := stream.ScanRow(nil)
				if rErr != nil {
					break
				}
				rowsRead++
				var pkMap map[string]any
				if len(pkIndices) > 0 {
					pkMap = make(map[string]any, len(pkIndices))
					for pkName, idx := range pkIndices {
						if idx < len(row) {
							pkMap[pkName] = row[idx]
						}
					}
				}
				for ci, cell := range row {
					if cell == nil || ci >= len(colNames) {
						continue
					}
					if _, isLob := cell.(driver.LobRef); isLob {
						continue
					}
					text := fmt.Sprint(cell)
					if ok, snip := st.matcher.match(text); ok {
						if !st.emitHit(Hit{
							ConnectionID:   connModel.ID,
							ConnectionName: connModel.Name,
							Engine:         conn.Engine(),
							Database:       tbl.db,
							Schema:         tbl.schema,
							HitKind:        "data",
							ObjectKind:     "table",
							ObjectName:     tbl.name,
							ColumnName:     colNames[ci],
							Snippet:        snip,
							PrimaryKey:     pkMap,
						}) {
							_ = stream.Close()
							return
						}
					}
				}
			}
			_ = stream.Close()
			if rowsRead < dataScanPageSize {
				break
			}
		}
	}
}

func (s *Service) searchRedis(st *searchState, connModel state.DbConnection, conn driver.PinnedConn) {
	kv := conn.KV()
	if kv == nil {
		return
	}
	wantKeyName := st.scope == "objects" || st.scope == "both"
	wantKeyVal := st.scope == "data" || st.scope == "both"

	cursor := "0"
	scanned := 0
	for scanned < maxRedisScanKeys {
		if st.ctx.Err() != nil {
			return
		}
		res, err := kv.ScanKeys(st.ctx, nil, "*", "", cursor, 200, false)
		if err != nil {
			st.addWarning(fmt.Sprintf("Redis「%s」SCAN 失败：%s", connModel.Name, sqlutil.RedactSQL(err.Error())))
			return
		}
		for _, k := range res.Keys {
			if st.ctx.Err() != nil {
				return
			}
			scanned++
			st.scannedObj.Add(1)
			matchedName := false
			if wantKeyName {
				if ok, snip := st.matcher.match(k.Key); ok {
					matchedName = true
					if !st.emitHit(Hit{
						ConnectionID:   connModel.ID,
						ConnectionName: connModel.Name,
						Engine:         "redis",
						Database:       fmt.Sprintf("db%d", res.DB),
						HitKind:        "redis_key",
						ObjectKind:     "redis_key",
						ObjectName:     k.Key,
						Snippet:        snip,
					}) {
						return
					}
				}
			}
			if wantKeyVal && !matchedName {
				if val, vErr := kv.GetKey(st.ctx, &res.DB, k.Key, "0", "", 50, nil, nil); vErr == nil {
					if valText := flattenRedisValue(val); valText != "" {
						if ok, snip := st.matcher.match(valText); ok {
							if !st.emitHit(Hit{
								ConnectionID:   connModel.ID,
								ConnectionName: connModel.Name,
								Engine:         "redis",
								Database:       fmt.Sprintf("db%d", res.DB),
								HitKind:        "redis_key",
								ObjectKind:     "redis_key",
								ObjectName:     k.Key,
								Snippet:        snip,
							}) {
								return
							}
						}
					}
				}
			}
		}
		if !res.HasMore || res.Cursor == "0" || res.Cursor == "" {
			break
		}
		cursor = res.Cursor
	}
}

func flattenRedisValue(val driver.RedisKeyValue) string {
	switch val.Type {
	case "string":
		if val.StringValue != nil && !val.StringBinary {
			return *val.StringValue
		}
	case "hash":
		var parts []string
		for _, e := range val.HashEntries {
			parts = append(parts, e.Field+"="+e.Value)
		}
		return strings.Join(parts, "; ")
	case "list":
		return strings.Join(val.ListItems, ", ")
	case "set":
		return strings.Join(val.SetMembers, ", ")
	case "zset":
		var parts []string
		for _, m := range val.ZSetMembers {
			parts = append(parts, fmt.Sprintf("%s:%g", m.Member, m.Score))
		}
		return strings.Join(parts, ", ")
	}
	return val.JSONValue
}

func (s *Service) searchMongo(st *searchState, connModel state.DbConnection, conn driver.PinnedConn) {
	intro := conn.Introspector()
	docExec := conn.Document()
	if intro == nil || docExec == nil {
		return
	}
	var dbs []string
	if len(st.dbFilter) > 0 {
		for db := range st.dbFilter {
			dbs = append(dbs, db)
		}
		slices.Sort(dbs)
	} else if conn.DatabaseName() != "" {
		dbs = []string{conn.DatabaseName()}
	} else if objs, _, _, err := intro.ListObjects(st.ctx, "", "", "database", "", 50, 0); err == nil {
		for _, o := range objs {
			dbs = append(dbs, o.Name)
		}
	}

	wantObjects := st.scope == "objects" || st.scope == "both"
	wantData := st.scope == "data" || st.scope == "both"

	for _, dbName := range dbs {
		if st.ctx.Err() != nil {
			return
		}
		cols, _, _, err := intro.ListObjects(st.ctx, dbName, "", "collection", "", 500, 0)
		if err != nil {
			continue
		}
		for _, c := range cols {
			if st.ctx.Err() != nil {
				return
			}
			st.scannedObj.Add(1)
			if wantObjects {
				if ok, snip := st.matcher.match(c.Name); ok {
					if !st.emitHit(Hit{
						ConnectionID:   connModel.ID,
						ConnectionName: connModel.Name,
						Engine:         "mongodb",
						Database:       dbName,
						HitKind:        "object",
						ObjectKind:     "collection",
						ObjectName:     c.Name,
						Snippet:        snip,
					}) {
						return
					}
				}
			}
			if wantData {
				res, fErr := docExec.Find(st.ctx, driver.MongoFindSpec{
					Database:   dbName,
					Collection: c.Name,
					Limit:      200,
				})
				if fErr != nil {
					continue
				}
				for _, doc := range res.Documents {
					if st.ctx.Err() != nil {
						return
					}
					raw, mErr := json.Marshal(doc)
					if mErr != nil {
						continue
					}
					if ok, snip := st.matcher.match(string(raw)); ok {
						var pk map[string]any
						if dm, ok := doc.(map[string]any); ok {
							if id, hasID := dm["_id"]; hasID {
								pk = map[string]any{"_id": id}
							}
						}
						if !st.emitHit(Hit{
							ConnectionID:   connModel.ID,
							ConnectionName: connModel.Name,
							Engine:         "mongodb",
							Database:       dbName,
							HitKind:        "data",
							ObjectKind:     "collection",
							ObjectName:     c.Name,
							Snippet:        snip,
							PrimaryKey:     pk,
						}) {
							return
						}
					}
				}
			}
		}
	}
}

func toLowerSet(list []string) map[string]bool {
	if len(list) == 0 {
		return nil
	}
	m := make(map[string]bool, len(list))
	for _, s := range list {
		if k := strings.ToLower(strings.TrimSpace(s)); k != "" {
			m[k] = true
		}
	}
	return m
}
