package datagen

import (
	"context"
	"fmt"
	"math"
	"math/rand/v2"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/brianvoe/gofakeit/v7"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxParentSampleCache = 50000
	maxUniqueAttempts    = 64
	defaultPreviewRows   = 20
	maxPreviewRows       = 200
)

var validGenerators = map[string]bool{
	"sequence":      true,
	"int_range":     true,
	"float_range":   true,
	"normal":        true,
	"date_range":    true,
	"faker_name":    true,
	"faker_cn_name": true,
	"faker_phone":   true,
	"faker_email":   true,
	"faker_address": true,
	"faker_company": true,
	"faker_uuid":    true,
	"faker_ip":      true,
	"faker_url":     true,
	"faker_text":    true,
	"regex":         true,
	"enum":          true,
	"fk_sample":     true,
	"const":         true,
	"expr":          true,
}

// ValidateTableRules validates table & column generator definitions up front.
func ValidateTableRules(tables []TableRule) error {
	if len(tables) == 0 {
		return rpc.Error("BAD_PARAMS", "数据生成至少需要配置一张表规则")
	}
	for _, tr := range tables {
		if strings.TrimSpace(tr.Table) == "" {
			return rpc.Error("BAD_PARAMS", "数据生成规则中存在空表名")
		}
		if tr.RowCount < 0 || tr.RowCount > 5_000_000 {
			return rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 的生成行数 rowCount 超出允许范围（0..5000000）", tr.Table))
		}
		if len(tr.Columns) == 0 {
			return rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 至少需要配置一列生成规则", tr.Table))
		}
		for _, cr := range tr.Columns {
			if strings.TrimSpace(cr.Column) == "" {
				return rpc.Error("BAD_PARAMS", fmt.Sprintf("表 %s 存在空列名规则", tr.Table))
			}
			if !validGenerators[cr.Generator] {
				return rpc.Error("BAD_PARAMS", fmt.Sprintf("不支持的数据生成器类型：%s", cr.Generator))
			}
			if cr.NullRate != nil && (*cr.NullRate < 0 || *cr.NullRate > 1) {
				return rpc.Error("BAD_PARAMS", fmt.Sprintf("列 %s.%s 的 nullRate 必须在 0..1 之间", tr.Table, cr.Column))
			}
			if cr.Generator == "regex" {
				if _, err := compileRegexGen(cr.Pattern); err != nil {
					return err
				}
			}
			if cr.Generator == "enum" && len(cr.Values) == 0 {
				return rpc.Error("BAD_PARAMS", fmt.Sprintf("列 %s.%s 使用 enum 生成器时 values 不能为空", tr.Table, cr.Column))
			}
			if cr.Generator == "fk_sample" && (strings.TrimSpace(cr.FkTable) == "" || strings.TrimSpace(cr.FkColumn) == "") {
				return rpc.Error("BAD_PARAMS", fmt.Sprintf("列 %s.%s 使用 fk_sample 生成器时必须指定 fkTable 与 fkColumn", tr.Table, cr.Column))
			}
		}
	}
	return nil
}

// OrderedTablePlan holds a topologically ordered table rule and its index.
type OrderedTablePlan struct {
	Rule      TableRule
	TopoOrder int
}

// PlanOrder sorts table rules via Kahn FK topological sort using BOTH explicit fk_sample rules
// AND inspected foreign keys from the target database (when conn is non-nil).
func PlanOrder(ctx context.Context, conn driver.PinnedConn, db, schema string, tables []TableRule) ([]OrderedTablePlan, []string) {
	byLower := make(map[string]TableRule, len(tables))
	names := make([]string, 0, len(tables))
	deps := make(map[string][]string)

	for _, tr := range tables {
		name := strings.TrimSpace(tr.Table)
		key := strings.ToLower(name)
		byLower[key] = tr
		names = append(names, name)
		for _, cr := range tr.Columns {
			if cr.Generator == "fk_sample" && strings.TrimSpace(cr.FkTable) != "" {
				deps[name] = append(deps[name], strings.TrimSpace(cr.FkTable))
			}
		}
		if conn != nil && conn.Introspector() != nil {
			if ti, err := conn.Introspector().InspectObject(ctx, db, schema, "table", name); err == nil {
				for _, fk := range ti.ForeignKeys {
					if strings.TrimSpace(fk.RefTable) != "" {
						deps[name] = append(deps[name], strings.TrimSpace(fk.RefTable))
					}
				}
			}
		}
	}

	sorted, warnings := syncengine.TopoSortTables(names, deps)
	out := make([]OrderedTablePlan, 0, len(sorted))
	for i, name := range sorted {
		if tr, ok := byLower[strings.ToLower(name)]; ok {
			out = append(out, OrderedTablePlan{Rule: tr, TopoOrder: i})
		}
	}
	return out, warnings
}

// Runner generates rows deterministically across topologically ordered tables,
// maintaining per-column unique sets and parent key pools for fk_sample integrity.
type Runner struct {
	rng     *rand.Rand
	faker   *gofakeit.Faker
	conn    driver.PinnedConn // optional read connection for sampling existing parent rows
	db      string
	schema  string
	fkPools map[string][]any // key: lower(table) + "." + lower(col)
}

// NewRunner initializes a deterministic data generator runner.
func NewRunner(seed *int64, conn driver.PinnedConn, db, schema string) *Runner {
	var s uint64
	if seed != nil {
		s = uint64(*seed)
	} else {
		s = uint64(time.Now().UnixNano())
	}
	rng := rand.New(rand.NewPCG(s, s^0x9e3779b97f4a7c15))
	faker := gofakeit.New(s)
	return &Runner{
		rng:     rng,
		faker:   faker,
		conn:    conn,
		db:      db,
		schema:  schema,
		fkPools: make(map[string][]any),
	}
}

func fkPoolKey(table, column string) string {
	return strings.ToLower(strings.TrimSpace(table)) + "." + strings.ToLower(strings.TrimSpace(column))
}

// RecordValue captures generated values for columns referenced by downstream child fk_sample rules.
func (r *Runner) RecordValue(table, column string, val any) {
	if val == nil {
		return
	}
	k := fkPoolKey(table, column)
	pool := r.fkPools[k]
	if len(pool) < maxParentSampleCache {
		r.fkPools[k] = append(pool, val)
	} else {
		// Reservoir sampling so memory stays strictly bounded on huge generations.
		idx := r.rng.IntN(len(pool) + 1)
		if idx < len(pool) {
			pool[idx] = val
		}
	}
}

// LoadParentKeys ensures fkPools[fkTable.fkColumn] is populated (merging existing DB rows if empty or present).
func (r *Runner) LoadParentKeys(ctx context.Context, fkTable, fkColumn string) []any {
	k := fkPoolKey(fkTable, fkColumn)
	if existing := r.fkPools[k]; len(existing) > 0 {
		return existing
	}
	if r.conn == nil || r.conn.Dialect() == nil {
		return nil
	}
	d := r.conn.Dialect()
	q, args := driver.BuildPaginatedSelectSQL(
		d,
		d.QuoteIdent(fkColumn),
		d.QuoteTable(r.db, r.schema, fkTable),
		fmt.Sprintf(" WHERE %s IS NOT NULL", d.QuoteIdent(fkColumn)),
		"",
		d.QuoteIdent(fkColumn)+" ASC",
		nil,
		min(maxParentSampleCache, 10000),
		0,
	)
	st, err := r.conn.Query(ctx, q, args...)
	if err != nil {
		return nil
	}
	defer st.Close()
	var vals []any
	for st.Next() {
		if ctx.Err() != nil {
			break
		}
		row, rErr := st.ScanRow(nil)
		if rErr != nil || len(row) == 0 || row[0] == nil {
			continue
		}
		vals = append(vals, row[0])
	}
	if len(vals) > 0 {
		r.fkPools[k] = vals
	}
	return vals
}

// TableGenerator produces rows incrementally for a single TableRule.
type TableGenerator struct {
	runner      *Runner
	rule        TableRule
	cols        []string
	compiledRe  map[int]*compiledRegexGen
	uniqueSeen  map[int]map[string]struct{}
	dateBounds  map[int]dateRangeBound
	fkNeedTrack map[int]bool
	rowIdx      int64
}

type dateRangeBound struct {
	start  time.Time
	end    time.Time
	layout string
}

// NewTableGenerator prepares a stateful streaming row generator for one table.
func (r *Runner) NewTableGenerator(ctx context.Context, rule TableRule, trackedParentCols map[string]bool) (*TableGenerator, error) {
	cols := make([]string, len(rule.Columns))
	tg := &TableGenerator{
		runner:      r,
		rule:        rule,
		cols:        cols,
		compiledRe:  make(map[int]*compiledRegexGen),
		uniqueSeen:  make(map[int]map[string]struct{}),
		dateBounds:  make(map[int]dateRangeBound),
		fkNeedTrack: make(map[int]bool),
	}
	for i, cr := range rule.Columns {
		cols[i] = cr.Column
		if cr.Unique {
			tg.uniqueSeen[i] = make(map[string]struct{})
		}
		if trackedParentCols[fkPoolKey(rule.Table, cr.Column)] {
			tg.fkNeedTrack[i] = true
		}
		switch cr.Generator {
		case "regex":
			compiled, err := compileRegexGen(cr.Pattern)
			if err != nil {
				return nil, err
			}
			tg.compiledRe[i] = compiled
		case "date_range":
			tg.dateBounds[i] = parseDateBounds(cr.StartDate, cr.EndDate)
		case "fk_sample":
			r.LoadParentKeys(ctx, cr.FkTable, cr.FkColumn)
		}
	}
	return tg, nil
}

// Columns returns the ordered column names produced by this table generator.
func (tg *TableGenerator) Columns() []string {
	return tg.cols
}

// NextRow generates the next synthetic row (honoring nullRate, unique, expr col references, and FK pool capture).
func (tg *TableGenerator) NextRow(ctx context.Context) ([]any, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	rowNum := tg.rowIdx
	tg.rowIdx++

	row := make([]any, len(tg.rule.Columns))
	rowByCol := make(map[string]any, len(tg.rule.Columns))

	for i, cr := range tg.rule.Columns {
		val, err := tg.generateColumnValue(ctx, i, cr, rowNum, rowByCol)
		if err != nil {
			return nil, err
		}
		row[i] = val
		rowByCol[cr.Column] = val
		rowByCol[strings.ToLower(cr.Column)] = val
		if tg.fkNeedTrack[i] {
			tg.runner.RecordValue(tg.rule.Table, cr.Column, val)
		}
	}
	return row, nil
}

func (tg *TableGenerator) generateColumnValue(ctx context.Context, colIdx int, cr ColumnRule, rowNum int64, rowByCol map[string]any) (any, error) {
	if cr.NullRate != nil && *cr.NullRate > 0 {
		if tg.runner.rng.Float64() < *cr.NullRate {
			return nil, nil
		}
	}

	seen := tg.uniqueSeen[colIdx]
	maxTries := 1
	if seen != nil {
		maxTries = maxUniqueAttempts
	}

	var lastVal any
	for attempt := 0; attempt < maxTries; attempt++ {
		val, err := tg.rawValue(ctx, colIdx, cr, rowNum+int64(attempt), rowByCol)
		if err != nil {
			return nil, err
		}
		lastVal = val
		if seen == nil || val == nil {
			return val, nil
		}
		key := fmt.Sprintf("%T:%v", val, val)
		if _, dup := seen[key]; !dup {
			seen[key] = struct{}{}
			return val, nil
		}
	}

	// Deterministic uniqueness fallback so generation does not stall on dense spaces
	if seen != nil && lastVal != nil {
		switch v := lastVal.(type) {
		case string:
			cand := fmt.Sprintf("%s_%d", v, rowNum+1)
			seen[fmt.Sprintf("%T:%v", cand, cand)] = struct{}{}
			return cand, nil
		case int64:
			cand := v + rowNum + 1000003
			seen[fmt.Sprintf("%T:%v", cand, cand)] = struct{}{}
			return cand, nil
		}
	}
	return lastVal, nil
}

func (tg *TableGenerator) rawValue(ctx context.Context, colIdx int, cr ColumnRule, rowNum int64, rowByCol map[string]any) (any, error) {
	rng := tg.runner.rng
	faker := tg.runner.faker

	switch cr.Generator {
	case "sequence":
		startVal := int64(1)
		if cr.Min != nil {
			startVal = int64(*cr.Min)
		}
		step := int64(1)
		if cr.Step != nil && int64(*cr.Step) != 0 {
			step = int64(*cr.Step)
		}
		v := startVal + rowNum*step
		if cr.Prefix != "" {
			return fmt.Sprintf("%s%d", cr.Prefix, v), nil
		}
		return v, nil

	case "int_range":
		lo := int64(0)
		hi := int64(10000)
		if cr.Min != nil {
			lo = int64(*cr.Min)
		}
		if cr.Max != nil {
			hi = int64(*cr.Max)
		}
		if hi < lo {
			lo, hi = hi, lo
		}
		if hi == lo {
			return lo, nil
		}
		span := uint64(hi-lo) + 1
		return lo + int64(rng.Uint64N(span)), nil

	case "float_range":
		lo := 0.0
		hi := 1000.0
		if cr.Min != nil {
			lo = *cr.Min
		}
		if cr.Max != nil {
			hi = *cr.Max
		}
		if hi < lo {
			lo, hi = hi, lo
		}
		v := lo + rng.Float64()*(hi-lo)
		return math.Round(v*10000) / 10000, nil

	case "normal":
		mean := 0.0
		stdDev := 1.0
		if cr.Mean != nil {
			mean = *cr.Mean
		}
		if cr.StdDev != nil && *cr.StdDev > 0 {
			stdDev = *cr.StdDev
		}
		v := mean + stdDev*rng.NormFloat64()
		if cr.Min != nil && v < *cr.Min {
			v = *cr.Min
		}
		if cr.Max != nil && v > *cr.Max {
			v = *cr.Max
		}
		return math.Round(v*10000) / 10000, nil

	case "date_range":
		b := tg.dateBounds[colIdx]
		diff := b.end.Unix() - b.start.Unix()
		if diff <= 0 {
			return b.start.Format(b.layout), nil
		}
		sec := b.start.Unix() + rng.Int64N(diff+1)
		return time.Unix(sec, 0).UTC().Format(b.layout), nil

	case "faker_name":
		return faker.Name(), nil

	case "faker_cn_name":
		return randomCNName(rng), nil

	case "faker_phone":
		if strings.HasPrefix(strings.TrimSpace(cr.Prefix), "+") && !strings.HasPrefix(strings.TrimSpace(cr.Prefix), "+86") {
			return strings.TrimSpace(cr.Prefix) + "-" + faker.Phone(), nil
		}
		return cr.Prefix + randomCNPhone(rng), nil

	case "faker_email":
		return strings.ToLower(faker.Email()), nil

	case "faker_address":
		if strings.EqualFold(strings.TrimSpace(cr.Prefix), "en") {
			addr := faker.Address()
			return addr.Address, nil
		}
		return randomCNAddress(rng), nil

	case "faker_company":
		if strings.EqualFold(strings.TrimSpace(cr.Prefix), "en") {
			return faker.Company(), nil
		}
		return randomCNCompany(rng), nil

	case "faker_uuid":
		return faker.UUID(), nil

	case "faker_ip":
		return faker.IPv4Address(), nil

	case "faker_url":
		return faker.URL(), nil

	case "faker_text":
		wordCount := 6
		if cr.Max != nil && int(*cr.Max) > 0 && int(*cr.Max) <= 30 {
			wordCount = int(*cr.Max)
		}
		return faker.Sentence(wordCount), nil

	case "regex":
		reGen := tg.compiledRe[colIdx]
		if reGen == nil {
			var err error
			reGen, err = compileRegexGen(cr.Pattern)
			if err != nil {
				return nil, err
			}
		}
		return reGen.generate(rng)

	case "enum":
		return pickWeightedEnum(cr.Values, cr.Weights, rng), nil

	case "fk_sample":
		pool := tg.runner.LoadParentKeys(ctx, cr.FkTable, cr.FkColumn)
		if len(pool) == 0 {
			return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("外键采样失败：父表 %s.%s 无可用键值（请先生成父表或确保父表已有数据）", cr.FkTable, cr.FkColumn))
		}
		return pool[rng.IntN(len(pool))], nil

	case "const":
		return cr.ConstValue, nil

	case "expr":
		return evalSafeExpr(cr.Pattern, rowNum+1, rowByCol, rng, faker), nil

	default:
		return nil, rpc.Error("BAD_PARAMS", "不支持的数据生成器："+cr.Generator)
	}
}

func parseDateBounds(startStr, endStr string) dateRangeBound {
	layouts := []string{
		time.RFC3339,
		"2006-01-02 15:04:05",
		"2006-01-02",
	}
	parseOne := func(raw string) (time.Time, string, bool) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return time.Time{}, "", false
		}
		for _, l := range layouts {
			if t, err := time.Parse(l, raw); err == nil {
				return t.UTC(), l, true
			}
		}
		return time.Time{}, "", false
	}

	now := time.Now().UTC().Truncate(time.Second)
	st, l1, ok1 := parseOne(startStr)
	en, l2, ok2 := parseOne(endStr)
	layout := "2006-01-02 15:04:05"
	if ok1 {
		layout = l1
	} else if ok2 {
		layout = l2
	}
	if !ok1 {
		st = now.AddDate(-1, 0, 0)
	}
	if !ok2 {
		en = now
	}
	if en.Before(st) {
		st, en = en, st
	}
	return dateRangeBound{start: st, end: en, layout: layout}
}

func pickWeightedEnum(values []any, weights []float64, rng *rand.Rand) any {
	if len(values) == 0 {
		return nil
	}
	if len(weights) == len(values) {
		total := 0.0
		for _, w := range weights {
			if w > 0 {
				total += w
			}
		}
		if total > 0 {
			r := rng.Float64() * total
			acc := 0.0
			for i, w := range weights {
				if w <= 0 {
					continue
				}
				acc += w
				if r <= acc {
					return values[i]
				}
			}
		}
	}
	return values[rng.IntN(len(values))]
}

var reExprToken = regexp.MustCompile(`\{\{\s*([a-zA-Z0-9_.:-]+)\s*\}\}|\$\{\s*([a-zA-Z0-9_.:-]+)\s*\}`)

func evalSafeExpr(template string, row1 int64, rowByCol map[string]any, rng *rand.Rand, faker *gofakeit.Faker) any {
	tpl := strings.TrimSpace(template)
	if tpl == "" {
		return fmt.Sprintf("val_%d", row1)
	}
	return reExprToken.ReplaceAllStringFunc(tpl, func(match string) string {
		sub := reExprToken.FindStringSubmatch(match)
		token := sub[1]
		if token == "" {
			token = sub[2]
		}
		lower := strings.ToLower(token)
		switch {
		case lower == "row" || lower == "seq" || lower == "index" || lower == "row_index" || lower == "row_num":
			return strconv.FormatInt(row1, 10)
		case lower == "uuid":
			return faker.UUID()
		case lower == "now":
			return time.Now().UTC().Format("2006-01-02 15:04:05")
		case lower == "date":
			return time.Now().UTC().Format("2006-01-02")
		case strings.HasPrefix(lower, "col:"):
			colName := token[4:]
			if v, ok := rowByCol[colName]; ok && v != nil {
				return fmt.Sprint(v)
			}
			if v, ok := rowByCol[strings.ToLower(colName)]; ok && v != nil {
				return fmt.Sprint(v)
			}
			return ""
		case strings.HasPrefix(lower, "rand_int:"):
			parts := strings.Split(token[9:], ":")
			if len(parts) == 2 {
				lo, e1 := strconv.ParseInt(parts[0], 10, 64)
				hi, e2 := strconv.ParseInt(parts[1], 10, 64)
				if e1 == nil && e2 == nil {
					if hi < lo {
						lo, hi = hi, lo
					}
					return strconv.FormatInt(lo+int64(rng.Uint64N(uint64(hi-lo)+1)), 10)
				}
			}
			return strconv.Itoa(rng.IntN(1000))
		default:
			if v, ok := rowByCol[token]; ok && v != nil {
				return fmt.Sprint(v)
			}
			if v, ok := rowByCol[lower]; ok && v != nil {
				return fmt.Sprint(v)
			}
			return match
		}
	})
}

// CollectTrackedParentColumns identifies all (table, column) pairs referenced by fk_sample rules.
func CollectTrackedParentColumns(tables []TableRule) map[string]bool {
	tracked := make(map[string]bool)
	for _, tr := range tables {
		for _, cr := range tr.Columns {
			if cr.Generator == "fk_sample" && strings.TrimSpace(cr.FkTable) != "" && strings.TrimSpace(cr.FkColumn) != "" {
				tracked[fkPoolKey(cr.FkTable, cr.FkColumn)] = true
			}
		}
	}
	return tracked
}

// Preview generates read-only sample rows in FK topological order without writing to the database.
func Preview(ctx context.Context, resolve ConnResolver, params PreviewParams) (PreviewResult, error) {
	if err := ValidateTableRules(params.Tables); err != nil {
		return PreviewResult{}, err
	}
	sampleRows := params.SampleRows
	if sampleRows <= 0 {
		sampleRows = defaultPreviewRows
	}
	if sampleRows > maxPreviewRows {
		sampleRows = maxPreviewRows
	}

	var conn driver.PinnedConn
	dbName := params.Database
	schemaName := params.Schema
	if strings.TrimSpace(params.ConnectionID) != "" && resolve != nil {
		// Strictly forceReadOnly = true — Preview NEVER writes to the database.
		cfg, err := resolve(ctx, params.ConnectionID, params.Database, params.Schema, true)
		if err != nil {
			return PreviewResult{}, err
		}
		if cfg.Engine == "redis" || cfg.Engine == "mongodb" {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return PreviewResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "数据生成仅支持关系型 SQL 数据库引擎")
		}
		drv, err := driver.Get(cfg.Engine)
		if err != nil {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return PreviewResult{}, err
		}
		opened, err := drv.OpenPinned(ctx, cfg)
		if err != nil {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return PreviewResult{}, err
		}
		defer opened.Close()
		conn = opened
		if dbName == "" {
			dbName = opened.DatabaseName()
		}
		if schemaName == "" {
			schemaName = opened.SchemaName()
		}
	}

	ordered, _ := PlanOrder(ctx, conn, dbName, schemaName, params.Tables)
	trackedParents := CollectTrackedParentColumns(params.Tables)
	runner := NewRunner(params.Seed, conn, dbName, schemaName)

	out := PreviewResult{Tables: make([]PreviewTable, 0, len(ordered))}
	for _, item := range ordered {
		n := sampleRows
		if item.Rule.RowCount > 0 && item.Rule.RowCount < n {
			n = item.Rule.RowCount
		}
		tg, err := runner.NewTableGenerator(ctx, item.Rule, trackedParents)
		if err != nil {
			return PreviewResult{}, err
		}
		rows := make([][]any, 0, n)
		for i := 0; i < n; i++ {
			row, err := tg.NextRow(ctx)
			if err != nil {
				return PreviewResult{}, err
			}
			rows = append(rows, row)
		}
		out.Tables = append(out.Tables, PreviewTable{
			Table:     item.Rule.Table,
			Columns:   tg.Columns(),
			Rows:      rows,
			TopoOrder: item.TopoOrder,
		})
	}
	return out, nil
}
