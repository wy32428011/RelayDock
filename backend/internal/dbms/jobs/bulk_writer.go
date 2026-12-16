package jobs

import (
	"bufio"
	"context"
	"encoding/csv"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

// maxMultiRowChunkSize computes the safe maximum rows per multi-row VALUES statement
// honoring each SQL engine's hard parameter ceiling.
func maxMultiRowChunkSize(engine string, colCount int) int {
	if colCount <= 0 {
		return 1
	}
	family := driver.BaseSQLFamily(engine)
	var maxParams int
	switch family {
	case "mysql":
		maxParams = 60000
	case "postgresql":
		maxParams = 60000
	case "sqlite":
		maxParams = 900
	case "mssql":
		maxParams = 2000
	case "clickhouse":
		maxParams = 30000
	default:
		// Oracle and unknown dialects execute single-row inserts.
		return 1
	}
	n := maxParams / colCount
	if n < 1 {
		return 1
	}
	if n > 500 {
		return 500
	}
	return n
}

// buildMultiRowInsertSQL constructs a parameterized multi-row INSERT / REPLACE / INSERT IGNORE / UPSERT statement
// for chunkLen rows with colNames, using dialect-correct placeholders and quoting.
func buildMultiRowInsertSQL(d driver.Dialect, targetSQL string, colNames, pkCols, nonPKCols []string, writeMode string, chunkLen int) (string, bool) {
	if chunkLen <= 0 || len(colNames) == 0 {
		return "", false
	}
	family := driver.BaseSQLFamily(d.Engine())
	if family == "oracle" && chunkLen > 1 {
		return "", false
	}

	prefix := "INSERT INTO"
	suffix := ""
	switch writeMode {
	case "append", "copy":
		prefix = "INSERT INTO"
	case "replace":
		switch family {
		case "mysql":
			prefix = "REPLACE INTO"
		case "sqlite":
			prefix = "INSERT OR REPLACE INTO"
		case "postgresql":
			if len(pkCols) == 0 {
				return "", false
			}
			qPK := quoteIdentSlice(d, pkCols)
			if len(nonPKCols) == 0 {
				suffix = fmt.Sprintf(" ON CONFLICT (%s) DO NOTHING", strings.Join(qPK, ", "))
			} else {
				upd := make([]string, len(nonPKCols))
				for i, c := range nonPKCols {
					q := d.QuoteIdent(c)
					upd[i] = fmt.Sprintf("%s = EXCLUDED.%s", q, q)
				}
				suffix = fmt.Sprintf(" ON CONFLICT (%s) DO UPDATE SET %s", strings.Join(qPK, ", "), strings.Join(upd, ", "))
			}
		default:
			return "", false
		}
	case "insert_ignore":
		switch family {
		case "mysql":
			prefix = "INSERT IGNORE INTO"
		case "sqlite":
			prefix = "INSERT OR IGNORE INTO"
		case "postgresql":
			suffix = " ON CONFLICT DO NOTHING"
		default:
			return "", false
		}
	case "upsert":
		switch family {
		case "sqlite", "postgresql":
			if len(pkCols) == 0 {
				return "", false
			}
			qPK := quoteIdentSlice(d, pkCols)
			if len(nonPKCols) == 0 {
				suffix = fmt.Sprintf(" ON CONFLICT (%s) DO NOTHING", strings.Join(qPK, ", "))
			} else {
				upd := make([]string, len(nonPKCols))
				for i, c := range nonPKCols {
					q := d.QuoteIdent(c)
					upd[i] = fmt.Sprintf("%s = excluded.%s", q, q)
				}
				suffix = fmt.Sprintf(" ON CONFLICT (%s) DO UPDATE SET %s", strings.Join(qPK, ", "), strings.Join(upd, ", "))
			}
		case "mysql":
			if len(pkCols) == 0 {
				return "", false
			}
			if len(nonPKCols) == 0 {
				q := d.QuoteIdent(pkCols[0])
				suffix = fmt.Sprintf(" ON DUPLICATE KEY UPDATE %s = %s", q, q)
			} else {
				upd := make([]string, len(nonPKCols))
				for i, c := range nonPKCols {
					q := d.QuoteIdent(c)
					upd[i] = fmt.Sprintf("%s = VALUES(%s)", q, q)
				}
				suffix = fmt.Sprintf(" ON DUPLICATE KEY UPDATE %s", strings.Join(upd, ", "))
			}
		default:
			return "", false
		}
	default:
		return "", false
	}

	qCols := strings.Join(quoteIdentSlice(d, colNames), ", ")
	var b strings.Builder
	b.Grow(len(targetSQL) + len(qCols) + chunkLen*len(colNames)*5 + 64)
	b.WriteString(prefix)
	b.WriteByte(' ')
	b.WriteString(targetSQL)
	b.WriteString(" (")
	b.WriteString(qCols)
	b.WriteString(") VALUES ")
	paramIdx := 1
	for r := 0; r < chunkLen; r++ {
		if r > 0 {
			b.WriteString(", ")
		}
		b.WriteByte('(')
		for c := 0; c < len(colNames); c++ {
			if c > 0 {
				b.WriteString(", ")
			}
			b.WriteString(d.Placeholder(paramIdx))
			paramIdx++
		}
		b.WriteByte(')')
	}
	b.WriteString(suffix)
	return b.String(), true
}

// execBulkBatchFastPath executes a high-speed batch write via native pgx.CopyFrom / mssql.CopyIn
// (when supported and mode is append/copy) or chunked multi-row VALUES statements.
// Returns (insertedCount, usedPath, err). If the fast path is not applicable or fails in a way
// that should fall back to row-by-row processing, err is returned so caller can decide whether to fallback.
func execBulkBatchFastPath(
	ctx context.Context,
	conn driver.PinnedConn,
	d driver.Dialect,
	database, schema, table, targetSQL string,
	colNames, pkCols, nonPKCols []string,
	writeMode string,
	rows [][]any,
	preferNativeBulk bool,
) (int64, string, error) {
	if len(rows) == 0 || len(colNames) == 0 {
		return 0, "", nil
	}

	// Tier 1: Native wire-protocol bulk copy (PostgreSQL/Kingbase/openGauss pgx.CopyFrom, MSSQL mssql.CopyIn).
	if preferNativeBulk && (writeMode == "append" || writeMode == "copy") {
		if bi, ok := driver.AsBulkInserter(conn); ok {
			cleanRows := make([][]any, len(rows))
			for i, r := range rows {
				cr := make([]any, len(colNames))
				for c := range colNames {
					if c < len(r) {
						cr[c] = unwrapForExec(r[c])
					}
				}
				cleanRows[i] = cr
			}
			copied, err := bi.BulkInsert(ctx, database, schema, table, colNames, cleanRows)
			if err == nil {
				return copied, "native_bulk", nil
			}
			// Fall through to multi-row VALUES if native COPY rejects type coercion or dialect quirk.
			if ctx.Err() != nil {
				return 0, "native_bulk", ctx.Err()
			}
		}
	}

	// Tier 2: Parameterized multi-row VALUES batch INSERT/REPLACE/INSERT IGNORE/UPSERT.
	chunkCap := maxMultiRowChunkSize(d.Engine(), len(colNames))
	if chunkCap <= 1 && writeMode != "replace" && writeMode != "insert_ignore" {
		return 0, "", errFastPathNotApplicable
	}
	if _, supported := buildMultiRowInsertSQL(d, targetSQL, colNames, pkCols, nonPKCols, writeMode, 1); !supported {
		return 0, "", errFastPathNotApplicable
	}

	startedTx := false
	if conn.Capabilities().Transactions && !conn.InTransaction() {
		if txErr := conn.TxBegin(ctx, false, ""); txErr == nil {
			startedTx = true
		}
	}

	var totalInserted int64
	for off := 0; off < len(rows); off += chunkCap {
		if err := ctx.Err(); err != nil {
			if startedTx {
				_ = conn.TxRollback(context.Background(), "")
			}
			return totalInserted, "multi_row_values", err
		}
		end := min(off+chunkCap, len(rows))
		chunk := rows[off:end]
		stmtSQL, ok := buildMultiRowInsertSQL(d, targetSQL, colNames, pkCols, nonPKCols, writeMode, len(chunk))
		if !ok {
			if startedTx {
				_ = conn.TxRollback(context.Background(), "")
			}
			return totalInserted, "multi_row_values", errFastPathNotApplicable
		}
		args := make([]any, 0, len(chunk)*len(colNames))
		for _, r := range chunk {
			for c := range colNames {
				if c < len(r) {
					args = append(args, unwrapForExec(r[c]))
				} else {
					args = append(args, nil)
				}
			}
		}
		aff, _, err := conn.Exec(ctx, stmtSQL, args...)
		if err != nil {
			if startedTx {
				_ = conn.TxRollback(context.Background(), "")
			}
			return totalInserted, "multi_row_values", err
		}
		if writeMode == "insert_ignore" && aff >= 0 {
			totalInserted += aff
		} else {
			totalInserted += int64(len(chunk))
		}
	}

	if startedTx {
		if err := conn.TxCommit(ctx); err != nil {
			_ = conn.TxRollback(context.Background(), "")
			return totalInserted, "multi_row_values", err
		}
	}
	return totalInserted, "multi_row_values", nil
}

var errFastPathNotApplicable = fmt.Errorf("bulk fast path not applicable")

// importErrorWriter lazily writes failed import rows (row number, optional sheet, redacted error, raw cells)
// to an atomic temporary CSV file and renames it to destPath on Commit.
type importErrorWriter struct {
	destPath    string
	tmpPath     string
	file        *os.File
	bw          *bufio.Writer
	cw          *csv.Writer
	multiSheet  bool
	headerCols  []string
	initialized bool
	rowsWritten int64
	committed   bool
}

func newImportErrorWriter(destPath string, multiSheet bool) *importErrorWriter {
	destPath = strings.TrimSpace(destPath)
	if destPath == "" {
		return nil
	}
	return &importErrorWriter{
		destPath:   destPath,
		multiSheet: multiSheet,
	}
}

func (w *importErrorWriter) ensureOpen(srcCols []string) error {
	if w == nil || w.initialized {
		return nil
	}
	dir := filepath.Dir(w.destPath)
	if err := os.MkdirAll(dir, 0700); err != nil {
		return rpc.Error("DB_EXPORT_FAILED", "无法创建导入错误行输出目录")
	}
	tmp, err := os.CreateTemp(dir, ".rd-import-errors-*.csv.tmp")
	if err != nil {
		return rpc.Error("DB_EXPORT_FAILED", "无法创建导入错误行临时文件")
	}
	_ = tmp.Chmod(0600)
	bw := bufio.NewWriterSize(tmp, 64*1024)
	cw := csv.NewWriter(bw)

	header := make([]string, 0, len(srcCols)+3)
	if w.multiSheet {
		header = append(header, "sheet")
	}
	header = append(header, "row_number", "error")
	header = append(header, srcCols...)
	if err := cw.Write(header); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmp.Name())
		return err
	}
	w.tmpPath = tmp.Name()
	w.file = tmp
	w.bw = bw
	w.cw = cw
	w.headerCols = append([]string(nil), srcCols...)
	w.initialized = true
	return nil
}

func (w *importErrorWriter) WriteErrorRow(sheet string, rowNum int64, errMsg string, srcCols []string, rawRow []any) {
	if w == nil {
		return
	}
	if err := w.ensureOpen(srcCols); err != nil {
		return
	}
	rec := make([]string, 0, len(rawRow)+3)
	if w.multiSheet {
		rec = append(rec, sheet)
	}
	rec = append(rec, strconv.FormatInt(rowNum, 10), sqlutil.RedactSQL(errMsg))
	for _, v := range rawRow {
		if v == nil {
			rec = append(rec, "")
		} else {
			rec = append(rec, fmt.Sprint(v))
		}
	}
	if err := w.cw.Write(rec); err == nil {
		w.rowsWritten++
	}
}

func (w *importErrorWriter) Commit() (bool, error) {
	if w == nil || !w.initialized {
		return false, nil
	}
	w.cw.Flush()
	if err := w.cw.Error(); err != nil {
		w.Abort()
		return false, err
	}
	if err := w.bw.Flush(); err != nil {
		w.Abort()
		return false, err
	}
	if err := w.file.Close(); err != nil {
		_ = os.Remove(w.tmpPath)
		return false, err
	}
	if err := os.Rename(w.tmpPath, w.destPath); err != nil {
		_ = os.Remove(w.tmpPath)
		return false, err
	}
	w.committed = true
	return true, nil
}

func (w *importErrorWriter) Abort() {
	if w == nil || w.committed || !w.initialized {
		return
	}
	if w.file != nil {
		_ = w.file.Close()
	}
	if w.tmpPath != "" {
		_ = os.Remove(w.tmpPath)
	}
}
