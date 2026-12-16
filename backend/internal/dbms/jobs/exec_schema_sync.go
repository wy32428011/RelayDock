package jobs

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

func (m *Manager) resolveSchemaSyncStatements(spec JobSpec) (statements []string, targetConnID, targetDB, targetSchema string, err error) {
	opts := syncengine.SchemaSyncJobOptions{}
	if spec.SchemaSyncOptions != nil {
		opts = *spec.SchemaSyncOptions
	}
	targetConnID = firstNonEmptyStr(spec.TargetConnectionID, spec.SourceConnectionID)
	targetDB = firstNonEmptyStr(opts.TargetDatabase, spec.DatabaseName)
	targetSchema = firstNonEmptyStr(opts.TargetSchema, spec.SchemaName)

	planID := strings.TrimSpace(opts.PlanID)
	if planID != "" {
		if m.plans == nil {
			if len(opts.Statements) == 0 {
				return nil, "", "", "", rpc.Error("INTERNAL", "结构比对计划缓存未就绪")
			}
		} else if cached, ok := m.plans.Get(planID); ok && cached.SchemaResult != nil {
			if targetConnID == "" {
				targetConnID = cached.TargetConnectionID
			}
			if targetDB == "" {
				targetDB = cached.TargetDatabase
			}
			if targetSchema == "" {
				targetSchema = cached.TargetSchema
			}

			selectedSet := make(map[string]bool, len(opts.ItemIDs))
			for _, id := range opts.ItemIDs {
				selectedSet[strings.TrimSpace(id)] = true
			}

			for _, item := range cached.SchemaResult.Items {
				if len(selectedSet) > 0 {
					if !selectedSet[item.ID] {
						continue
					}
				} else if !item.SelectedByDefault {
					// Never silently execute destructive items unless caller explicitly included their itemIds.
					continue
				}
				for _, st := range item.Statements {
					if t := strings.TrimSpace(st); t != "" {
						statements = append(statements, t)
					}
				}
			}
			return statements, targetConnID, targetDB, targetSchema, nil
		} else if len(opts.Statements) == 0 {
			return nil, "", "", "", rpc.Error("DB_NOT_FOUND", "指定的结构比对计划不存在或已过期，请重新执行结构比对")
		}
	}

	if len(opts.Statements) > 0 {
		for _, s := range opts.Statements {
			if t := strings.TrimSpace(s); t != "" {
				statements = append(statements, t)
			}
		}
		return statements, targetConnID, targetDB, targetSchema, nil
	}

	return nil, "", "", "", rpc.Error("BAD_PARAMS", "结构同步任务需要提供有效的 planId 或 statements")
}

func (m *Manager) executeSchemaSync(ctx context.Context, rj *runningJob, job state.DbJob, spec JobSpec) (map[string]any, int, error) {
	if _, ok := m.transition(job.ID, state.DbJobStatePreflight, "preflight", "正在加载结构同步 DDL 计划...", 5); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	opts := syncengine.SchemaSyncJobOptions{}
	if spec.SchemaSyncOptions != nil {
		opts = *spec.SchemaSyncOptions
	}
	continueOnError := spec.ContinueOnError || opts.ContinueOnError

	stmts, targetConnID, targetDB, targetSchema, err := m.resolveSchemaSyncStatements(spec)
	if err != nil {
		return nil, 0, err
	}
	if len(stmts) == 0 {
		return map[string]any{"executed": 0, "succeeded": 0, "failed": 0, "toSqlFile": opts.ToSQLFile}, 0, nil
	}

	// Export mode: write synchronization SQL script atomically without touching target DB.
	if opts.ToSQLFile {
		w, err := newSQLFileWriter(spec.OutputToken, "RelayDock Schema Synchronization Script")
		if err != nil {
			return nil, 0, err
		}
		defer w.Abort()
		for _, st := range stmts {
			if err := w.WriteStatement(st); err != nil {
				return nil, 0, err
			}
		}
		if err := w.Commit(); err != nil {
			return nil, 0, err
		}
		m.appendLog(job.ID, "info", fmt.Sprintf("已导出 %d 条结构同步 DDL 到 %s", len(stmts), filepath.Base(spec.OutputToken)))
		return map[string]any{
			"toSqlFile":         true,
			"outputFile":        filepath.Base(spec.OutputToken),
			"statementsWritten": w.stmts,
			"bytesWritten":      w.bytes,
		}, 0, nil
	}

	cfg, err := m.resolve(ctx, targetConnID, targetDB, targetSchema, false)
	if err != nil {
		return nil, 0, err
	}
	if cfg.ReadOnly {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return nil, 0, rpc.Error("DB_READ_ONLY", "目标数据库连接处于只读模式，禁止执行结构同步")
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

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "running", fmt.Sprintf("正在按序执行 %d 条结构同步 DDL...", len(stmts)), 15); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	fkDisabled := false
	defer func() {
		if fkDisabled && conn.Engine() == "sqlite" {
			_, _, _ = conn.Exec(context.Background(), "PRAGMA foreign_keys = ON")
		}
		if conn.InTransaction() {
			_ = conn.TxRollback(context.Background(), "")
		}
	}()

	var executed, succeeded, failed int
	for i, st := range stmts {
		if err := ctx.Err(); err != nil {
			return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed}, failed, err
		}
		executed++
		up := strings.ToUpper(strings.TrimSpace(st))

		// Handle explicit transaction & PRAGMA control lines emitted by SQLite temp-table rebuild safely.
		var execErr error
		switch {
		case up == "BEGIN" || up == "BEGIN TRANSACTION":
			if !conn.InTransaction() {
				execErr = conn.TxBegin(ctx, false, "")
			}
		case up == "COMMIT" || up == "COMMIT TRANSACTION":
			if conn.InTransaction() {
				execErr = conn.TxCommit(ctx)
			}
		case up == "ROLLBACK" || up == "ROLLBACK TRANSACTION":
			if conn.InTransaction() {
				execErr = conn.TxRollback(ctx, "")
			}
		default:
			if conn.Engine() == "sqlite" && strings.Contains(up, "FOREIGN_KEYS") && strings.Contains(up, "OFF") {
				fkDisabled = true
			}
			_, _, execErr = conn.Exec(ctx, st)
			if conn.Engine() == "sqlite" && strings.Contains(up, "FOREIGN_KEYS") && strings.Contains(up, "ON") && execErr == nil {
				fkDisabled = false
			}
		}

		if execErr != nil {
			failed++
			msg := fmt.Sprintf("第 %d/%d 条 DDL 执行失败：%s", i+1, len(stmts), sqlutil.RedactSQL(execErr.Error()))
			m.appendLog(job.ID, "error", msg)
			if !continueOnError {
				if conn.InTransaction() {
					_ = conn.TxRollback(context.Background(), "")
				}
				return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed}, failed, rpc.Error("DB_QUERY_FAILED", msg)
			}
		} else {
			succeeded++
		}

		pct := 15.0 + 80.0*float64(i+1)/float64(len(stmts))
		if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "running", fmt.Sprintf("已完成 %d/%d 条结构同步 DDL", i+1, len(stmts)), pct); ok {
			ex := int64(executed)
			tot := int64(len(stmts))
			m.emitProgress(updated, &ex, &tot, nil, nil)
		}
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("结构同步完成：共 %d 条，成功 %d 条，失败 %d 条", executed, succeeded, failed))
	return map[string]any{
		"executed":  executed,
		"succeeded": succeeded,
		"failed":    failed,
		"toSqlFile": false,
	}, failed, nil
}
