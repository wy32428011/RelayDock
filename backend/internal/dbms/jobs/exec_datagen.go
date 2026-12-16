package jobs

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"remoteinstaller.local/core/internal/dbms/datagen"
	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func (m *Manager) executeDataGen(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在分析外键拓扑顺序并初始化造数引擎...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	if spec.DataGenOptions == nil || len(spec.DataGenOptions.Tables) == 0 {
		return nil, 0, rpc.Error("BAD_PARAMS", "数据生成任务需要提供 dataGenOptions.tables 配置")
	}
	opts := *spec.DataGenOptions
	if err := datagen.ValidateTableRules(opts.Tables); err != nil {
		return nil, 0, err
	}

	continueOnError := spec.ContinueOnError || opts.ContinueOnError
	batchSize := opts.BatchSize
	if batchSize <= 0 {
		batchSize = 500
	}
	if batchSize > 5000 {
		batchSize = 5000
	}

	connID := m.dataGenTargetConnID(spec)
	connModel, err := m.store.GetDbConnection(ctx, connID)
	if err != nil {
		return nil, 0, err
	}

	// Double-enforce production guard inside executor as well (defense in depth).
	if !opts.ToSQLFile && strings.EqualFold(connModel.EnvTag, "prod") && !opts.ProdConfirmed {
		return nil, 0, rpc.Error("DB_CONFIRMATION_REQUIRED", "目标连接已标记为生产环境（prod），写入模拟数据必须显式确认 dataGenOptions.prodConfirmed: true")
	}

	cfg, err := m.resolve(ctx, connID, spec.DatabaseName, spec.SchemaName, opts.ToSQLFile)
	if err != nil {
		return nil, 0, err
	}
	if !opts.ToSQLFile && cfg.ReadOnly {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止写入生成数据")
	}
	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, err
	}
	defer conn.Close()
	rj.setConn(conn)
	defer rj.setConn(nil)

	dbName := firstNonEmptyStr(spec.DatabaseName, conn.DatabaseName())
	schemaName := firstNonEmptyStr(spec.SchemaName, conn.SchemaName())
	d := conn.Dialect()
	if d == nil {
		return nil, 0, rpc.Error("DB_ENGINE_UNSUPPORTED", "当前引擎不支持 SQL 数据生成")
	}

	var sqlOut *sqlFileWriter
	if opts.ToSQLFile {
		sqlOut, err = newSQLFileWriter(spec.OutputToken, fmt.Sprintf("RelayDock Data Generator (%s)", conn.Engine()))
		if err != nil {
			return nil, 0, err
		}
		defer sqlOut.Abort()
	}

	// Sort tables by FK topological order (parents before children).
	ordered, topoWarns := datagen.PlanOrder(ctx, conn, dbName, schemaName, opts.Tables)
	for _, w := range topoWarns {
		m.appendLog(job.ID, "warn", w)
	}
	topoOrder := make([]string, len(ordered))
	var totalPlanned int64
	for i, item := range ordered {
		topoOrder[i] = item.Rule.Table
		totalPlanned += int64(item.Rule.RowCount)
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "running", fmt.Sprintf("按外键拓扑顺序生成 %d 张表共 %d 行数据...", len(ordered), totalPlanned), 10); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	trackedParents := datagen.CollectTrackedParentColumns(opts.Tables)
	runner := datagen.NewRunner(opts.Seed, conn, dbName, schemaName)

	var totalGenerated int64
	warnings := 0

	for _, item := range ordered {
		if err := ctx.Err(); err != nil {
			return nil, warnings, err
		}
		rule := item.Rule
		tg, err := runner.NewTableGenerator(ctx, rule, trackedParents)
		if err != nil {
			return nil, warnings, err
		}
		cols := tg.Columns()
		qCols := quoteIdentSlice(d, cols)
		colListSQL := strings.Join(qCols, ", ")
		targetTable := d.QuoteTable(dbName, schemaName, rule.Table)

		batch := make([][]any, 0, batchSize)
		var tableRows int64

		flushBatch := func() error {
			if len(batch) == 0 {
				return nil
			}
			if opts.ToSQLFile {
				for _, row := range batch {
					lits := make([]string, len(cols))
					for i := range cols {
						lits[i] = d.FormatLiteral(row[i])
					}
					stmt := fmt.Sprintf("INSERT INTO %s (%s) VALUES (%s)", targetTable, colListSQL, strings.Join(lits, ", "))
					if err := sqlOut.WriteStatement(stmt); err != nil {
						return err
					}
				}
				tableRows += int64(len(batch))
				totalGenerated += int64(len(batch))
				batch = batch[:0]
				return nil
			}

			wErrCount, err := insertBatchTx(ctx, conn, targetTable, colListSQL, len(cols), batch, continueOnError, func(e error) {
				m.appendLog(job.ID, "warn", fmt.Sprintf("写入表 %s 生成行失败：%s", rule.Table, sqlutil.RedactSQL(e.Error())))
			})
			warnings += wErrCount
			if err != nil {
				return err
			}
			inserted := int64(len(batch) - wErrCount)
			tableRows += inserted
			totalGenerated += inserted
			batch = batch[:0]
			return nil
		}

		for i := 0; i < rule.RowCount; i++ {
			if err := ctx.Err(); err != nil {
				return nil, warnings, err
			}
			row, err := tg.NextRow(ctx)
			if err != nil {
				return nil, warnings, err
			}
			batch = append(batch, row)
			if len(batch) >= batchSize {
				if err := flushBatch(); err != nil {
					return nil, warnings, err
				}
				pct := 10.0 + 85.0*float64(totalGenerated)/float64(max(totalPlanned, 1))
				if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "generating", fmt.Sprintf("表 %s 已生成 %d/%d 行", rule.Table, tableRows, rule.RowCount), pct); ok {
					proc := totalGenerated
					tot := totalPlanned
					m.emitProgress(updated, &proc, &tot, nil, nil)
				}
			}
		}
		if err := flushBatch(); err != nil {
			return nil, warnings, err
		}
		m.appendLog(job.ID, "info", fmt.Sprintf("表 %s（拓扑序 #%d）生成完成：%d 行", rule.Table, item.TopoOrder, tableRows))
	}

	summary := map[string]any{
		"tablesGenerated": len(ordered),
		"topoOrder":       topoOrder,
		"rowsGenerated":   totalGenerated,
		"toSqlFile":       opts.ToSQLFile,
		"warnings":        warnings,
	}
	if opts.ToSQLFile {
		if err := sqlOut.Commit(); err != nil {
			return nil, warnings, err
		}
		summary["outputFile"] = filepath.Base(spec.OutputToken)
		summary["statementsWritten"] = sqlOut.stmts
		summary["bytesWritten"] = sqlOut.bytes
	}
	return summary, warnings, nil
}
