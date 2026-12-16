// Package docgen generates live database schema documentation directly from
// read-only database connections in OOXML Word (.docx), Markdown (.md),
// offline self-contained HTML (.html), multi-sheet Excel (.xlsx), and
// print-ready PDF HTML (pdf) formats using pure Go without external tools.
package docgen

import (
	"context"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

const maxPDFHTMLBytes = 1200 * 1024 // keep JSON RPC frame comfortably < 2 MiB

// ConnResolver resolves a saved connection ID into a read-only driver.ResolvedConfig.
type ConnResolver func(ctx context.Context, connID, dbOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error)

// GenerateParams mirrors DbDocGenerateParams in packages/protocol/index.ts.
type GenerateParams struct {
	ConnectionID       string   `json:"connectionId"`
	Database           string   `json:"database,omitempty"`
	Schema             string   `json:"schema,omitempty"`
	Format             string   `json:"format"` // docx | markdown | html | xlsx | pdf
	OutputToken        string   `json:"outputToken,omitempty"`
	Title              string   `json:"title,omitempty"`
	Tables             []string `json:"tables,omitempty"`
	IncludeViews       *bool    `json:"includeViews,omitempty"`
	IncludeRoutines    *bool    `json:"includeRoutines,omitempty"`
	IncludeTriggers    *bool    `json:"includeTriggers,omitempty"`
	IncludeIndexes     *bool    `json:"includeIndexes,omitempty"`
	IncludeForeignKeys *bool    `json:"includeForeignKeys,omitempty"`
	IncludeSampleRows  bool     `json:"includeSampleRows,omitempty"`
	SampleRowLimit     int      `json:"sampleRowLimit,omitempty"`
}

// GenerateResult mirrors DbDocGenerateResult in packages/protocol/index.ts.
type GenerateResult struct {
	Format       string `json:"format"`
	TableCount   int    `json:"tableCount"`
	ViewCount    int    `json:"viewCount"`
	RoutineCount int    `json:"routineCount"`
	BytesWritten *int64 `json:"bytesWritten,omitempty"`
	HTML         string `json:"html,omitempty"`
	ElapsedMs    int64  `json:"elapsedMs"`
}

// DocumentSnapshot holds the collected read-only schema & optional sample snapshot.
type DocumentSnapshot struct {
	Title              string
	ConnectionName     string
	Engine             string
	ServerVersion      string
	Database           string
	Schema             string
	GeneratedAt        string
	IncludeIndexes     bool
	IncludeForeignKeys bool
	IncludeTriggers    bool
	IncludeSampleRows  bool
	Tables             []TableDoc
	Views              []ViewDoc
	Routines           []RoutineDoc
}

// TableDoc represents one inspected table plus optional sample rows.
type TableDoc struct {
	Inspect       driver.TableInspect
	DDL           string
	SampleColumns []string
	SampleRows    [][]string
}

// ViewDoc represents one database view or materialized view.
type ViewDoc struct {
	Name string
	Kind string
	DDL  string
}

// RoutineDoc represents one database function or stored procedure.
type RoutineDoc struct {
	Name string
	Kind string
	DDL  string
}

// Service implements db.doc.generate.
type Service struct {
	resolve ConnResolver
}

// New constructs a docgen.Service backed by the DBMS connection resolver.
func New(resolve ConnResolver) *Service {
	return &Service{resolve: resolve}
}

// Generate inspects the live database connection in read-only mode and exports or renders documentation.
func (s *Service) Generate(ctx context.Context, params GenerateParams) (GenerateResult, error) {
	start := time.Now()

	connID := strings.TrimSpace(params.ConnectionID)
	if connID == "" {
		return GenerateResult{}, rpc.Error("BAD_PARAMS", "生成数据库文档需要指定连接 connectionId")
	}
	format := strings.ToLower(strings.TrimSpace(params.Format))
	switch format {
	case "docx", "markdown", "html", "xlsx", "pdf":
	default:
		return GenerateResult{}, rpc.Error("BAD_PARAMS", "不支持的文档导出格式，仅支持 docx、markdown、html、xlsx 或 pdf")
	}
	if format != "pdf" && strings.TrimSpace(params.OutputToken) == "" {
		return GenerateResult{}, rpc.Error("BAD_PARAMS", "导出数据库文档需要指定输出文件路径 outputToken")
	}

	includeViews := params.IncludeViews == nil || *params.IncludeViews
	includeRoutines := params.IncludeRoutines == nil || *params.IncludeRoutines
	includeTriggers := params.IncludeTriggers == nil || *params.IncludeTriggers
	includeIndexes := params.IncludeIndexes == nil || *params.IncludeIndexes
	includeForeignKeys := params.IncludeForeignKeys == nil || *params.IncludeForeignKeys
	sampleLimit := params.SampleRowLimit
	if params.IncludeSampleRows {
		if sampleLimit <= 0 {
			sampleLimit = 5
		}
		if sampleLimit > 20 {
			sampleLimit = 20
		}
	}

	cfg, err := s.resolve(ctx, connID, strings.TrimSpace(params.Database), strings.TrimSpace(params.Schema), true)
	if err != nil {
		return GenerateResult{}, err
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return GenerateResult{}, err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return GenerateResult{}, err
	}
	defer conn.Close()

	intro := conn.Introspector()
	if intro == nil {
		return GenerateResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前数据库引擎不支持结构文档自动采集")
	}

	dbName := firstNonEmpty(params.Database, conn.DatabaseName(), cfg.DatabaseName)
	schemaName := firstNonEmpty(params.Schema, conn.SchemaName(), cfg.SchemaName)

	title := strings.TrimSpace(params.Title)
	if title == "" {
		base := firstNonEmpty(dbName, cfg.ConnectionName, "数据库")
		title = base + " 数据库设计文档"
	}

	snap := DocumentSnapshot{
		Title:              title,
		ConnectionName:     cfg.ConnectionName,
		Engine:             conn.Engine(),
		ServerVersion:      conn.ServerVersion(),
		Database:           dbName,
		Schema:             schemaName,
		GeneratedAt:        time.Now().UTC().Format("2006-01-02 15:04:05 UTC"),
		IncludeIndexes:     includeIndexes,
		IncludeForeignKeys: includeForeignKeys,
		IncludeTriggers:    includeTriggers,
		IncludeSampleRows:  params.IncludeSampleRows,
	}

	// 1. Resolve table list.
	var tableNames []string
	if len(params.Tables) > 0 {
		for _, t := range params.Tables {
			if trimmed := strings.TrimSpace(t); trimmed != "" {
				tableNames = append(tableNames, trimmed)
			}
		}
	} else {
		objs, _, _, lErr := intro.ListObjects(ctx, dbName, schemaName, "table", "", 2000, 0)
		if lErr != nil {
			return GenerateResult{}, lErr
		}
		for _, o := range objs {
			tableNames = append(tableNames, o.Name)
		}
	}

	// Collect standalone triggers by table name if needed.
	triggersByTable := map[string][]driver.TriggerDef{}
	if includeTriggers && conn.Capabilities().Triggers {
		if trigObjs, _, _, tErr := intro.ListObjects(ctx, dbName, schemaName, "trigger", "", 2000, 0); tErr == nil {
			for _, to := range trigObjs {
				if err := ctx.Err(); err != nil {
					return GenerateResult{}, err
				}
				if ti, iErr := intro.InspectObject(ctx, dbName, schemaName, "trigger", to.Name); iErr == nil && len(ti.Triggers) > 0 {
					for _, tr := range ti.Triggers {
						tblKey := strings.ToLower(strings.TrimSpace(tr.TableName))
						if tblKey == "" && to.Extra != nil {
							if s, ok := to.Extra["table"].(string); ok {
								tblKey = strings.ToLower(strings.TrimSpace(s))
								tr.TableName = s
							}
						}
						triggersByTable[tblKey] = append(triggersByTable[tblKey], tr)
					}
				} else if ddl, dErr := intro.GetDDL(ctx, dbName, schemaName, "trigger", to.Name); dErr == nil && strings.TrimSpace(ddl) != "" {
					tblName := ""
					if to.Extra != nil {
						if s, ok := to.Extra["table"].(string); ok {
							tblName = s
						}
					}
					triggersByTable[strings.ToLower(tblName)] = append(triggersByTable[strings.ToLower(tblName)], driver.TriggerDef{
						Name:      to.Name,
						TableName: tblName,
						Statement: ddl,
					})
				}
			}
		}
	}

	// 2. Inspect each table + optional sample rows.
	for _, tblName := range tableNames {
		if err := ctx.Err(); err != nil {
			return GenerateResult{}, err
		}
		ti, iErr := intro.InspectObject(ctx, dbName, schemaName, "table", tblName)
		if iErr != nil {
			return GenerateResult{}, iErr
		}
		if includeTriggers && len(ti.Triggers) == 0 {
			if extraTrigs := triggersByTable[strings.ToLower(tblName)]; len(extraTrigs) > 0 {
				ti.Triggers = extraTrigs
			}
		}
		if !includeIndexes {
			ti.Indexes = nil
		}
		if !includeForeignKeys {
			ti.ForeignKeys = nil
		}
		if !includeTriggers {
			ti.Triggers = nil
		}
		ddl, _ := intro.GetDDL(ctx, dbName, schemaName, "table", tblName)
		td := TableDoc{Inspect: ti, DDL: strings.TrimSpace(ddl)}

		if params.IncludeSampleRows && conn.Dialect() != nil {
			sCols, sRows := fetchTableSampleRows(ctx, conn, dbName, schemaName, ti, sampleLimit)
			td.SampleColumns = sCols
			td.SampleRows = sRows
		}
		snap.Tables = append(snap.Tables, td)
	}

	// 3. Views & Materialized Views.
	if includeViews && conn.Capabilities().Views {
		if views, _, _, vErr := intro.ListObjects(ctx, dbName, schemaName, "view", "", 1000, 0); vErr == nil {
			for _, v := range views {
				if err := ctx.Err(); err != nil {
					return GenerateResult{}, err
				}
				ddl, _ := intro.GetDDL(ctx, dbName, schemaName, "view", v.Name)
				snap.Views = append(snap.Views, ViewDoc{Name: v.Name, Kind: "VIEW", DDL: strings.TrimSpace(ddl)})
			}
		}
		if conn.Capabilities().MaterializedViews {
			if mvs, _, _, mErr := intro.ListObjects(ctx, dbName, schemaName, "materialized_view", "", 1000, 0); mErr == nil {
				for _, v := range mvs {
					if err := ctx.Err(); err != nil {
						return GenerateResult{}, err
					}
					ddl, _ := intro.GetDDL(ctx, dbName, schemaName, "materialized_view", v.Name)
					snap.Views = append(snap.Views, ViewDoc{Name: v.Name, Kind: "MATERIALIZED VIEW", DDL: strings.TrimSpace(ddl)})
				}
			}
		}
	}

	// 4. Routines (functions & procedures).
	if includeRoutines && conn.Capabilities().Routines {
		for _, kind := range []string{"function", "procedure"} {
			if objs, _, _, rErr := intro.ListObjects(ctx, dbName, schemaName, kind, "", 1000, 0); rErr == nil {
				for _, o := range objs {
					if err := ctx.Err(); err != nil {
						return GenerateResult{}, err
					}
					ddl, _ := intro.GetDDL(ctx, dbName, schemaName, kind, o.Name)
					snap.Routines = append(snap.Routines, RoutineDoc{
						Name: o.Name,
						Kind: strings.ToUpper(kind),
						DDL:  strings.TrimSpace(ddl),
					})
				}
			}
		}
	}

	// 5. Render requested format.
	switch format {
	case "pdf":
		htmlBytes := RenderHTML(snap, true)
		htmlStr := string(htmlBytes)
		if len(htmlStr) > maxPDFHTMLBytes {
			htmlStr = trimUTF8String(htmlStr, maxPDFHTMLBytes-128) + "\n<!-- truncated to stay within IPC frame budget --></body></html>"
		}
		return GenerateResult{
			Format:       "pdf",
			TableCount:   len(snap.Tables),
			ViewCount:    len(snap.Views),
			RoutineCount: len(snap.Routines),
			HTML:         htmlStr,
			ElapsedMs:    time.Since(start).Milliseconds(),
		}, nil

	case "html":
		payload := RenderHTML(snap, false)
		n, wErr := writeFileAtomic(params.OutputToken, payload)
		if wErr != nil {
			return GenerateResult{}, wErr
		}
		return GenerateResult{
			Format:       "html",
			TableCount:   len(snap.Tables),
			ViewCount:    len(snap.Views),
			RoutineCount: len(snap.Routines),
			BytesWritten: &n,
			ElapsedMs:    time.Since(start).Milliseconds(),
		}, nil

	case "markdown":
		payload := RenderMarkdown(snap)
		n, wErr := writeFileAtomic(params.OutputToken, payload)
		if wErr != nil {
			return GenerateResult{}, wErr
		}
		return GenerateResult{
			Format:       "markdown",
			TableCount:   len(snap.Tables),
			ViewCount:    len(snap.Views),
			RoutineCount: len(snap.Routines),
			BytesWritten: &n,
			ElapsedMs:    time.Since(start).Milliseconds(),
		}, nil

	case "docx":
		payload, rErr := RenderDOCX(snap)
		if rErr != nil {
			return GenerateResult{}, rpc.Error("INTERNAL", "生成 Word (.docx) 文档失败："+rErr.Error())
		}
		n, wErr := writeFileAtomic(params.OutputToken, payload)
		if wErr != nil {
			return GenerateResult{}, wErr
		}
		return GenerateResult{
			Format:       "docx",
			TableCount:   len(snap.Tables),
			ViewCount:    len(snap.Views),
			RoutineCount: len(snap.Routines),
			BytesWritten: &n,
			ElapsedMs:    time.Since(start).Milliseconds(),
		}, nil

	case "xlsx":
		payload, rErr := RenderXLSX(snap)
		if rErr != nil {
			return GenerateResult{}, rpc.Error("INTERNAL", "生成 Excel (.xlsx) 文档失败："+rErr.Error())
		}
		n, wErr := writeFileAtomic(params.OutputToken, payload)
		if wErr != nil {
			return GenerateResult{}, wErr
		}
		return GenerateResult{
			Format:       "xlsx",
			TableCount:   len(snap.Tables),
			ViewCount:    len(snap.Views),
			RoutineCount: len(snap.Routines),
			BytesWritten: &n,
			ElapsedMs:    time.Since(start).Milliseconds(),
		}, nil
	}

	return GenerateResult{}, rpc.Error("BAD_PARAMS", "不支持的导出格式")
}

func fetchTableSampleRows(ctx context.Context, conn driver.PinnedConn, db, schema string, ti driver.TableInspect, limit int) ([]string, [][]string) {
	d := conn.Dialect()
	if d == nil || limit <= 0 {
		return nil, nil
	}
	target := d.QuoteTable(db, schema, ti.Name)
	fallbackOrder := ""
	if len(ti.PrimaryKey) > 0 {
		fallbackOrder = d.QuoteIdent(ti.PrimaryKey[0]) + " ASC"
	} else if len(ti.Columns) > 0 {
		fallbackOrder = d.QuoteIdent(ti.Columns[0].Name) + " ASC"
	}
	querySQL, args := driver.BuildPaginatedSelectSQL(d, "*", target, "", "", fallbackOrder, nil, limit, 0)
	stream, err := conn.Query(ctx, querySQL, args...)
	if err != nil {
		return nil, nil
	}
	defer stream.Close()

	qCols := stream.Columns()
	cols := make([]string, len(qCols))
	for i, c := range qCols {
		cols[i] = c.Name
	}
	var rows [][]string
	for len(rows) < limit && stream.Next() {
		raw, rErr := driver.ScanStreamRowRaw(stream)
		if rErr != nil {
			break
		}
		strRow := make([]string, len(cols))
		for i := range cols {
			if i < len(raw) {
				strRow[i] = formatSampleCell(raw[i])
			}
		}
		rows = append(rows, strRow)
	}
	return cols, rows
}

func formatSampleCell(v any) string {
	if v == nil {
		return "NULL"
	}
	var s string
	switch val := v.(type) {
	case string:
		s = val
	case []byte:
		if len(val) > 32 {
			s = fmt.Sprintf("0x%s... (%d bytes)", hex.EncodeToString(val[:32]), len(val))
		} else {
			s = "0x" + hex.EncodeToString(val)
		}
	case driver.LobRef:
		if val.Binary {
			s = fmt.Sprintf("<BLOB %d bytes>", val.TotalBytes)
		} else {
			s = val.Preview
		}
	default:
		s = fmt.Sprint(val)
	}
	runes := []rune(s)
	if len(runes) > 160 {
		return string(runes[:160]) + "..."
	}
	return s
}

func writeFileAtomic(destPath string, data []byte) (int64, error) {
	clean := filepath.Clean(strings.TrimSpace(destPath))
	if clean == "" || !filepath.IsAbs(clean) {
		return 0, rpc.Error("BAD_PARAMS", "导出路径必须为有效绝对路径")
	}
	dir := filepath.Dir(clean)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return 0, rpc.Error("DB_EXPORT_FAILED", "无法创建文档导出目录")
	}
	tmp, err := os.CreateTemp(dir, ".rd-docgen-*.tmp")
	if err != nil {
		return 0, rpc.Error("DB_EXPORT_FAILED", "无法在目标目录创建临时文档文件")
	}
	tmpPath := tmp.Name()
	keep := false
	defer func() {
		if !keep {
			_ = os.Remove(tmpPath)
		}
	}()
	_ = tmp.Chmod(0600)
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return 0, rpc.Error("DB_EXPORT_FAILED", "写入文档文件失败")
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return 0, rpc.Error("DB_EXPORT_FAILED", "同步文档文件到磁盘失败")
	}
	if err := tmp.Close(); err != nil {
		return 0, rpc.Error("DB_EXPORT_FAILED", "关闭文档文件失败")
	}
	if err := os.Rename(tmpPath, clean); err != nil {
		return 0, rpc.Error("DB_EXPORT_FAILED", "保存文档目标文件失败")
	}
	keep = true
	return int64(len(data)), nil
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}

func boolCN(v bool) string {
	if v {
		return "是"
	}
	return "否"
}

func columnDefaultStr(def *string) string {
	if def == nil {
		return ""
	}
	return *def
}

func isColPK(ti driver.TableInspect, c driver.ColumnDef) bool {
	if c.PrimaryKey {
		return true
	}
	return slices.ContainsFunc(ti.PrimaryKey, func(pk string) bool {
		return strings.EqualFold(pk, c.Name)
	})
}

func trimUTF8String(s string, maxBytes int) string {
	if len(s) <= maxBytes {
		return s
	}
	end := maxBytes
	for end > 0 && !utf8.ValidString(s[:end]) && maxBytes-end < 4 {
		end--
	}
	return s[:end]
}
