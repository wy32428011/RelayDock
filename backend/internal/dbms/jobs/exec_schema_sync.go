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

type schemaSyncStep struct {
	applyTarget string // "target" | "source"
	statement   string
}

type resolvedSchemaSyncPlan struct {
	steps        []schemaSyncStep
	sourceConnID string
	sourceDB     string
	sourceSchema string
	targetConnID string
	targetDB     string
	targetSchema string
	writesTarget bool
	writesSource bool
}

func (m *Manager) resolveSchemaSyncPlan(spec JobSpec) (resolvedSchemaSyncPlan, error) {
	opts := syncengine.SchemaSyncJobOptions{}
	if spec.SchemaSyncOptions != nil {
		opts = *spec.SchemaSyncOptions
	}
	res := resolvedSchemaSyncPlan{
		sourceConnID: strings.TrimSpace(spec.SourceConnectionID),
		sourceDB:     strings.TrimSpace(spec.DatabaseName),
		sourceSchema: strings.TrimSpace(spec.SchemaName),
		targetConnID: firstNonEmptyStr(spec.TargetConnectionID, spec.SourceConnectionID),
		targetDB:     firstNonEmptyStr(opts.TargetDatabase, spec.DatabaseName),
		targetSchema: firstNonEmptyStr(opts.TargetSchema, spec.SchemaName),
	}

	planID := strings.TrimSpace(opts.PlanID)
	if planID != "" {
		if m.plans == nil {
			if len(opts.Statements) == 0 {
				return resolvedSchemaSyncPlan{}, rpc.Error("INTERNAL", "结构比对计划缓存未就绪")
			}
		} else if cached, ok := m.plans.Get(planID); ok && cached.SchemaResult != nil {
			if res.sourceConnID == "" {
				res.sourceConnID = cached.SourceConnectionID
			}
			if res.sourceDB == "" {
				res.sourceDB = cached.SourceDatabase
			}
			if res.sourceSchema == "" {
				res.sourceSchema = cached.SourceSchema
			}
			if spec.TargetConnectionID == "" && cached.TargetConnectionID != "" {
				res.targetConnID = cached.TargetConnectionID
			}
			if res.targetDB == "" {
				res.targetDB = cached.TargetDatabase
			}
			if res.targetSchema == "" {
				res.targetSchema = cached.TargetSchema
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
					// Never silently execute destructive or non-default items unless caller explicitly included itemIds.
					continue
				}

				chosen := item
				applySide := strings.ToLower(strings.TrimSpace(chosen.ApplyTarget))
				if applySide == "" {
					if strings.EqualFold(chosen.Direction, "target_to_source") {
						applySide = "source"
					} else {
						applySide = "target"
					}
				}

				// Honor per-item direction override via itemDirections[item.ID].
				if overrideDir, hasOverride := opts.ItemDirections[item.ID]; hasOverride {
					overrideDir = strings.ToLower(strings.TrimSpace(overrideDir))
					itemDir := strings.ToLower(strings.TrimSpace(item.Direction))
					if itemDir == "" {
						if applySide == "source" {
							itemDir = "target_to_source"
						} else {
							itemDir = "source_to_target"
						}
					}
					if overrideDir != "" && overrideDir != itemDir {
						if cached.ReverseSchemaItems != nil {
							if rev, ok := cached.ReverseSchemaItems[item.ID]; ok && len(rev.Statements) > 0 {
								chosen = rev
								if overrideDir == "target_to_source" {
									applySide = "source"
								} else {
									applySide = "target"
								}
							}
						}
					}
				} else if opts.Direction == "target_to_source" && applySide == "target" && cached.ReverseSchemaItems != nil {
					if rev, ok := cached.ReverseSchemaItems[item.ID]; ok && len(rev.Statements) > 0 {
						chosen = rev
						applySide = "source"
					}
				}

				for _, st := range chosen.Statements {
					if t := strings.TrimSpace(st); t != "" {
						res.steps = append(res.steps, schemaSyncStep{applyTarget: applySide, statement: t})
						if applySide == "source" {
							res.writesSource = true
						} else {
							res.writesTarget = true
						}
					}
				}
			}
			return res, nil
		} else if len(opts.Statements) == 0 {
			return resolvedSchemaSyncPlan{}, rpc.Error("DB_NOT_FOUND", "指定的结构比对计划不存在或已过期，请重新执行结构比对")
		}
	}

	if len(opts.Statements) > 0 {
		applySide := "target"
		if strings.EqualFold(strings.TrimSpace(opts.Direction), "target_to_source") {
			applySide = "source"
		}
		for _, s := range opts.Statements {
			if t := strings.TrimSpace(s); t != "" {
				res.steps = append(res.steps, schemaSyncStep{applyTarget: applySide, statement: t})
				if applySide == "source" {
					res.writesSource = true
				} else {
					res.writesTarget = true
				}
			}
		}
		return res, nil
	}

	return resolvedSchemaSyncPlan{}, rpc.Error("BAD_PARAMS", "结构同步任务需要提供有效的 planId 或 statements")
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

	plan, err := m.resolveSchemaSyncPlan(spec)
	if err != nil {
		return nil, 0, err
	}
	if len(plan.steps) == 0 {
		return map[string]any{"executed": 0, "succeeded": 0, "failed": 0, "toSqlFile": opts.ToSQLFile}, 0, nil
	}

	// Export mode: write synchronization SQL script atomically without touching any DB.
	if opts.ToSQLFile {
		w, err := newSQLFileWriter(spec.OutputToken, "RelayDock Schema Synchronization Script")
		if err != nil {
			return nil, 0, err
		}
		defer w.Abort()
		lastSide := ""
		for _, step := range plan.steps {
			if plan.writesSource && plan.writesTarget && step.applyTarget != lastSide {
				lastSide = step.applyTarget
				_, _ = w.buf.WriteString(fmt.Sprintf("\n-- [applyTarget: %s]\n", step.applyTarget))
			}
			if err := w.WriteStatement(step.statement); err != nil {
				return nil, 0, err
			}
		}
		if err := w.Commit(); err != nil {
			return nil, 0, err
		}
		m.appendLog(job.ID, "info", fmt.Sprintf("已导出 %d 条结构同步 DDL 到 %s", len(plan.steps), filepath.Base(spec.OutputToken)))
		return map[string]any{
			"toSqlFile":         true,
			"outputFile":        filepath.Base(spec.OutputToken),
			"statementsWritten": w.stmts,
			"bytesWritten":      w.bytes,
		}, 0, nil
	}

	openWriteSide := func(connID, dbName, schemaName, sideLabel string) (driver.PinnedConn, error) {
		if strings.TrimSpace(connID) == "" {
			return nil, rpc.Error("BAD_PARAMS", fmt.Sprintf("结构同步写入%s需要指定数据库连接", sideLabel))
		}
		cfg, cErr := m.resolve(ctx, connID, dbName, schemaName, false)
		if cErr != nil {
			return nil, cErr
		}
		if cfg.ReadOnly {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return nil, rpc.Error("DB_READ_ONLY", fmt.Sprintf("%s数据库连接处于只读模式，禁止执行结构同步", sideLabel))
		}
		drv, dErr := driver.Get(cfg.Engine)
		if dErr != nil {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return nil, dErr
		}
		opened, oErr := drv.OpenPinned(ctx, cfg)
		if oErr != nil {
			if cfg.Dialer != nil {
				cfg.Dialer.Close()
			}
			return nil, oErr
		}
		return opened, nil
	}

	var tgtConn, srcConn driver.PinnedConn
	if plan.writesTarget {
		tgtConn, err = openWriteSide(plan.targetConnID, plan.targetDB, plan.targetSchema, "目标")
		if err != nil {
			return nil, 0, err
		}
		defer tgtConn.Close()
		rj.setConn(tgtConn)
		defer rj.setConn(nil)
	}
	if plan.writesSource {
		srcConn, err = openWriteSide(plan.sourceConnID, plan.sourceDB, plan.sourceSchema, "源")
		if err != nil {
			return nil, 0, err
		}
		defer srcConn.Close()
		if tgtConn == nil {
			rj.setConn(srcConn)
			defer rj.setConn(nil)
		}
	}

	if _, ok := m.transition(job.ID, state.DbJobStateRunning, "running", fmt.Sprintf("正在按序执行 %d 条结构同步 DDL...", len(plan.steps)), 15); !ok {
		return nil, 0, errors.New("无法更新任务状态")
	}

	fkDisabled := map[driver.PinnedConn]bool{}
	defer func() {
		for c, disabled := range fkDisabled {
			if disabled && c != nil && c.Engine() == "sqlite" {
				_, _, _ = c.Exec(context.Background(), "PRAGMA foreign_keys = ON")
			}
		}
		if tgtConn != nil && tgtConn.InTransaction() {
			_ = tgtConn.TxRollback(context.Background(), "")
		}
		if srcConn != nil && srcConn.InTransaction() {
			_ = srcConn.TxRollback(context.Background(), "")
		}
	}()

	var executed, succeeded, failed, targetExec, sourceExec int
	for i, step := range plan.steps {
		if err := ctx.Err(); err != nil {
			return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed}, failed, err
		}
		conn := tgtConn
		if step.applyTarget == "source" {
			conn = srcConn
		}
		if conn == nil {
			return map[string]any{"executed": executed, "succeeded": succeeded, "failed": failed}, failed, rpc.Error("INTERNAL", "结构同步目标连接未初始化")
		}
		executed++
		if step.applyTarget == "source" {
			sourceExec++
		} else {
			targetExec++
		}
		up := strings.ToUpper(strings.TrimSpace(step.statement))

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
				fkDisabled[conn] = true
			}
			_, _, execErr = conn.Exec(ctx, step.statement)
			if conn.Engine() == "sqlite" && strings.Contains(up, "FOREIGN_KEYS") && strings.Contains(up, "ON") && execErr == nil {
				fkDisabled[conn] = false
			}
		}

		if execErr != nil {
			failed++
			msg := fmt.Sprintf("第 %d/%d 条 DDL（%s）执行失败：%s", i+1, len(plan.steps), step.applyTarget, sqlutil.RedactSQL(execErr.Error()))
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

		pct := 15.0 + 80.0*float64(i+1)/float64(len(plan.steps))
		if updated, ok := m.transition(job.ID, state.DbJobStateRunning, "running", fmt.Sprintf("已完成 %d/%d 条结构同步 DDL", i+1, len(plan.steps)), pct); ok {
			ex := int64(executed)
			tot := int64(len(plan.steps))
			m.emitProgress(updated, &ex, &tot, nil, nil)
		}
	}

	m.appendLog(job.ID, "info", fmt.Sprintf("结构同步完成：共 %d 条（目标 %d / 源 %d），成功 %d 条，失败 %d 条", executed, targetExec, sourceExec, succeeded, failed))
	return map[string]any{
		"executed":       executed,
		"succeeded":      succeeded,
		"failed":         failed,
		"targetExecuted": targetExec,
		"sourceExecuted": sourceExec,
		"toSqlFile":      false,
	}, failed, nil
}
