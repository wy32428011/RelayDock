package automation

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"sync/atomic"
	"time"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/jobs"
	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// RunNow starts an asynchronous manual execution of the specified automation batch,
// immediately persisting the initial running state and returning (runId, batchId).
func (s *Service) RunNow(ctx context.Context, batchID string, confirmed bool) (string, string, error) {
	_ = confirmed
	batchID = strings.TrimSpace(batchID)
	if batchID == "" {
		return "", "", rpc.Error("BAD_PARAMS", "立即执行批处理需要指定 batchId")
	}

	batchRow, err := s.store.GetDbAutomationBatch(ctx, batchID)
	if err != nil {
		return "", "", err
	}
	batch := batchFromState(batchRow)

	runID, initialResults, startedAt, seq, err := s.initRunRecord(ctx, batch, "", state.DbAutomationTriggerManual)
	if err != nil {
		return "", "", err
	}

	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return "", "", rpc.Error("INTERNAL", "自动化调度服务正在关闭")
	}
	s.wg.Add(1)
	s.mu.Unlock()

	go func() {
		defer s.wg.Done()
		s.runBatchLoop(s.lifeCtx, runID, batchRow.NotifySecretRef, batch, "", state.DbAutomationTriggerManual, startedAt, initialResults, seq)
	}()

	return runID, batch.ID, nil
}

// executeBatchSync runs a batch synchronously (used inside a schedule's tracked goroutine).
func (s *Service) executeBatchSync(ctx context.Context, batchID, scheduleID, triggerType string) (string, string, error) {
	batchRow, err := s.store.GetDbAutomationBatch(ctx, batchID)
	if err != nil {
		return "", state.DbAutomationRunStateFailed, err
	}
	batch := batchFromState(batchRow)

	runID, initialResults, startedAt, seq, err := s.initRunRecord(ctx, batch, scheduleID, triggerType)
	if err != nil {
		return "", state.DbAutomationRunStateFailed, err
	}
	finalState := s.runBatchLoop(ctx, runID, batchRow.NotifySecretRef, batch, scheduleID, triggerType, startedAt, initialResults, seq)
	return runID, finalState, nil
}

func (s *Service) initRunRecord(ctx context.Context, batch Batch, scheduleID, triggerType string) (string, []StepResult, string, *atomic.Int64, error) {
	runID := "auto-run-" + rpc.ID()[:16]
	startedAt := time.Now().UTC().Format(time.RFC3339)

	initialResults := make([]StepResult, len(batch.Steps))
	for i, st := range batch.Steps {
		stateStr := "pending"
		if st.Enabled != nil && !*st.Enabled {
			stateStr = "skipped"
		}
		initialResults[i] = StepResult{
			StepID:   st.ID,
			StepName: st.Name,
			Kind:     st.Kind,
			State:    stateStr,
		}
	}
	rawSteps, _ := json.Marshal(initialResults)

	if _, err := s.store.CreateDbAutomationRun(ctx, state.DbAutomationRun{
		ID:              runID,
		ScheduleID:      scheduleID,
		BatchID:         batch.ID,
		TriggerType:     triggerType,
		State:           state.DbAutomationRunStateRunning,
		StepResultsJSON: string(rawSteps),
		StartedAt:       startedAt,
	}); err != nil {
		return "", nil, "", nil, err
	}

	seq := &atomic.Int64{}
	s.emitRunEvent(runID, batch.ID, scheduleID, triggerType, state.DbAutomationRunStateRunning, 0, len(batch.Steps), "批处理开始执行", initialResults, startedAt, "", "", "", seq.Add(1))
	return runID, initialResults, startedAt, seq, nil
}

func (s *Service) runBatchLoop(
	ctx context.Context,
	runID, notifySecretRef string,
	batch Batch,
	scheduleID, triggerType, startedAt string,
	stepResults []StepResult,
	seq *atomic.Int64,
) string {
	totalSteps := len(batch.Steps)
	anyFailed := false
	abortedByError := false
	interrupted := false

	for i, step := range batch.Steps {
		if step.Enabled != nil && !*step.Enabled {
			stepResults[i].State = "skipped"
			stepResults[i].Message = "步骤已禁用，已跳过"
			continue
		}

		if ctx.Err() != nil {
			interrupted = true
			for j := i; j < len(stepResults); j++ {
				if stepResults[j].State == "pending" {
					stepResults[j].State = "cancelled"
					stepResults[j].Message = "核心关闭或任务已取消"
				}
			}
			break
		}

		stepStart := time.Now()
		stepResults[i].State = "running"
		stepResults[i].StartedAt = stepStart.UTC().Format(time.RFC3339)
		stepResults[i].Message = "正在执行步骤..."
		s.persistStepSnapshot(runID, state.DbAutomationRunStateRunning, stepResults, "")
		s.emitRunEvent(runID, batch.ID, scheduleID, triggerType, state.DbAutomationRunStateRunning, i+1, totalSteps,
			fmt.Sprintf("正在执行第 %d/%d 步：%s", i+1, totalSteps, firstNonEmpty(step.Name, step.ID)),
			stepResults, startedAt, "", "", "", seq.Add(1))

		stepCtx := ctx
		var stepCancel context.CancelFunc
		if step.TimeoutSeconds > 0 {
			stepCtx, stepCancel = context.WithTimeout(ctx, time.Duration(step.TimeoutSeconds)*time.Second)
		}

		jobID, msg, errCode, err := s.executeSingleStep(stepCtx, runID, step)
		if stepCancel != nil {
			stepCancel()
		}

		stepEnd := time.Now()
		stepResults[i].JobID = jobID
		stepResults[i].EndedAt = stepEnd.UTC().Format(time.RFC3339)
		stepResults[i].ElapsedMs = stepEnd.Sub(stepStart).Milliseconds()

		if err != nil {
			if ctx.Err() != nil && errors.Is(err, context.Canceled) {
				interrupted = true
				stepResults[i].State = "cancelled"
				stepResults[i].Message = "步骤因服务关闭已中断"
				for j := i + 1; j < len(stepResults); j++ {
					if stepResults[j].State == "pending" {
						stepResults[j].State = "cancelled"
					}
				}
				break
			}
			anyFailed = true
			stepResults[i].State = "failed"
			if errCode == "" {
				errCode = classifyStepErrCode(err)
			}
			stepResults[i].ErrorCode = errCode
			stepResults[i].Message = sqlutil.RedactSQL(err.Error())
			if len(stepResults[i].Message) > 512 {
				stepResults[i].Message = stepResults[i].Message[:512]
			}

			s.persistStepSnapshot(runID, state.DbAutomationRunStateRunning, stepResults, "")
			s.emitRunEvent(runID, batch.ID, scheduleID, triggerType, state.DbAutomationRunStateRunning, i+1, totalSteps,
				fmt.Sprintf("第 %d/%d 步执行失败：%s", i+1, totalSteps, stepResults[i].Message),
				stepResults, startedAt, "", "", "", seq.Add(1))

			if batch.OnError == state.DbAutomationOnErrorStop {
				abortedByError = true
				for j := i + 1; j < len(stepResults); j++ {
					if stepResults[j].State == "pending" {
						stepResults[j].State = "skipped"
						stepResults[j].Message = "因前置步骤失败按 stop 策略跳过"
					}
				}
				break
			}
			continue
		}

		stepResults[i].State = "succeeded"
		stepResults[i].Message = sqlutil.RedactSQL(msg)
		s.persistStepSnapshot(runID, state.DbAutomationRunStateRunning, stepResults, "")
		s.emitRunEvent(runID, batch.ID, scheduleID, triggerType, state.DbAutomationRunStateRunning, i+1, totalSteps,
			fmt.Sprintf("第 %d/%d 步执行完成", i+1, totalSteps),
			stepResults, startedAt, "", "", "", seq.Add(1))
	}

	endedAt := time.Now().UTC().Format(time.RFC3339)
	finalState := state.DbAutomationRunStateSucceeded
	finalMsg := "批处理执行完成"
	switch {
	case interrupted:
		finalState = state.DbAutomationRunStateInterrupted
		finalMsg = "核心关闭，批处理执行已中断"
	case abortedByError:
		finalState = state.DbAutomationRunStateFailed
		finalMsg = "自动化批处理步骤执行失败，已按策略中止后续步骤"
	case anyFailed:
		finalState = state.DbAutomationRunStateFailed
		finalMsg = "自动化批处理执行结束，部分步骤失败"
	}

	// Strictly commit terminal state to SQLite BEFORE emitting terminal event!
	committed := s.persistStepSnapshot(runID, finalState, stepResults, endedAt)

	var deskTitle, deskBody string
	if batch.Notify.Desktop && shouldDeliverNotification(batch.Notify, finalState) {
		deskTitle, deskBody = buildDesktopNotification(batch.Name, finalState, stepResults)
	}

	if committed {
		s.emitRunEvent(runID, batch.ID, scheduleID, triggerType, finalState, totalSteps, totalSteps,
			finalMsg, stepResults, startedAt, endedAt, deskTitle, deskBody, seq.Add(1))
	}

	// Deliver Webhook / SMTP alerts after terminal state persistence.
	if !interrupted {
		s.sendNotifications(context.Background(), batch, notifySecretRef, runID, triggerType, finalState, stepResults)
	}

	return finalState
}

func (s *Service) executeSingleStep(ctx context.Context, runID string, step Step) (jobID string, message string, errCode string, err error) {
	switch strings.ToLower(strings.TrimSpace(step.Kind)) {
	case "profile":
		return s.executeProfileStep(ctx, runID, step)
	case "saved_query":
		return s.executeSavedQueryStep(ctx, step)
	default:
		return "", "", "BAD_PARAMS", rpc.Error("BAD_PARAMS", "不支持的自动化步骤类型："+step.Kind)
	}
}

func (s *Service) executeProfileStep(ctx context.Context, runID string, step Step) (string, string, string, error) {
	if s.jobs == nil {
		return "", "", "INTERNAL", rpc.Error("INTERNAL", "数据库任务引擎未初始化")
	}
	profID := strings.TrimSpace(step.ProfileID)
	if profID == "" {
		return "", "", "BAD_PARAMS", rpc.Error("BAD_PARAMS", "profile 步骤缺少 profileId")
	}
	prof, err := s.store.GetDbProfile(ctx, profID)
	if err != nil {
		return "", "", classifyStepErrCode(err), err
	}

	var spec jobs.JobSpec
	if strings.TrimSpace(prof.SpecJSON) != "" && prof.SpecJSON != "{}" {
		if uErr := json.Unmarshal([]byte(prof.SpecJSON), &spec); uErr != nil {
			return "", "", "BAD_PARAMS", rpc.Error("BAD_PARAMS", "无法解析配置方案 specJson："+uErr.Error())
		}
	}
	if strings.TrimSpace(spec.Kind) == "" {
		spec.Kind = prof.Kind
	}
	spec.ProfileID = prof.ID
	spec.RequestKey = fmt.Sprintf("auto-%s-%s", runID, step.ID)
	spec.SourceConnectionID = firstNonEmpty(spec.SourceConnectionID, prof.SourceConnID, step.ConnectionID)
	spec.TargetConnectionID = firstNonEmpty(spec.TargetConnectionID, prof.TargetConnID, step.ConnectionID)
	spec.DatabaseName = firstNonEmpty(spec.DatabaseName, step.DatabaseName)
	spec.Confirmed = true

	started, err := s.jobs.Start(ctx, spec)
	if err != nil {
		return "", "", classifyStepErrCode(err), err
	}

	// Wait until persistent job reaches a terminal state.
	ticker := time.NewTicker(40 * time.Millisecond)
	defer ticker.Stop()
	for {
		detail, gErr := s.jobs.Get(context.Background(), started.ID, 0)
		if gErr == nil && !state.IsDbJobActiveState(detail.Job.State) {
			switch detail.Job.State {
			case state.DbJobStateSucceeded, state.DbJobStateWarning:
				return started.ID, firstNonEmpty(detail.Job.Message, "配置方案任务执行完成"), "", nil
			case state.DbJobStateCancelled:
				return started.ID, "", "DB_AUTOMATION_FAILED", rpc.Error("DB_AUTOMATION_FAILED", "关联任务已取消")
			default:
				return started.ID, "", "DB_AUTOMATION_FAILED", rpc.Error("DB_AUTOMATION_FAILED", firstNonEmpty(detail.Job.Message, "配置方案任务执行失败"))
			}
		}

		select {
		case <-ctx.Done():
			_ = s.jobs.Cancel(context.Background(), started.ID)
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				return started.ID, "", "DB_TIMEOUT", rpc.Error("DB_TIMEOUT", "配置方案步骤执行超时")
			}
			return started.ID, "", "DB_AUTOMATION_FAILED", ctx.Err()
		case <-ticker.C:
		}
	}
}

func (s *Service) executeSavedQueryStep(ctx context.Context, step Step) (string, string, string, error) {
	sqID := strings.TrimSpace(step.SavedQueryID)
	if sqID == "" {
		return "", "", "BAD_PARAMS", rpc.Error("BAD_PARAMS", "saved_query 步骤缺少 savedQueryId")
	}
	sq, err := s.store.GetDbSavedQuery(ctx, sqID)
	if err != nil {
		return "", "", classifyStepErrCode(err), err
	}
	connID := firstNonEmpty(step.ConnectionID, sq.ConnectionID)
	if connID == "" {
		return "", "", "BAD_PARAMS", rpc.Error("BAD_PARAMS", "saved_query 步骤未关联数据库连接")
	}
	dbName := firstNonEmpty(step.DatabaseName, sq.DatabaseName)

	cfg, err := s.resolve(ctx, connID, dbName, "", false)
	if err != nil {
		return "", "", classifyStepErrCode(err), err
	}
	if cfg.Engine == "redis" || cfg.Engine == "mongodb" {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return "", "", "DB_ENGINE_UNSUPPORTED", rpc.Error("DB_ENGINE_UNSUPPORTED", "saved_query 自动化步骤仅支持关系型 SQL 引擎")
	}

	stmts := sqlutil.Split(cfg.Engine, sq.SQLText)
	if len(stmts) == 0 {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return "", "", "BAD_PARAMS", rpc.Error("BAD_PARAMS", "已保存查询 SQL 内容为空")
	}
	if cfg.ReadOnly {
		for _, st := range stmts {
			if sqlutil.IsWriteStatement(cfg.Engine, st.Text) {
				if cfg.Dialer != nil {
					cfg.Dialer.Close()
				}
				return "", "", "DB_READ_ONLY", rpc.Error("DB_READ_ONLY", "目标连接处于只读模式，禁止执行包含写入语句的已保存查询")
			}
		}
	}

	drv, err := driver.Get(cfg.Engine)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return "", "", classifyStepErrCode(err), err
	}
	conn, err := drv.OpenPinned(ctx, cfg)
	if err != nil {
		if cfg.Dialer != nil {
			cfg.Dialer.Close()
		}
		return "", "", classifyStepErrCode(err), err
	}
	defer conn.Close()

	var totalRows int64
	var totalAffected int64
	for idx, st := range stmts {
		if err := ctx.Err(); err != nil {
			return "", "", "DB_TIMEOUT", err
		}
		if isRowReturning(cfg.Engine, st.Text) {
			stream, qErr := conn.Query(ctx, st.Text)
			if qErr != nil {
				return "", "", "DB_AUTOMATION_FAILED", rpc.Error("DB_AUTOMATION_FAILED", fmt.Sprintf("第 %d 条查询执行失败：%s", idx+1, sqlutil.RedactSQL(qErr.Error())))
			}
			for stream.Next() {
				totalRows++
				if ctx.Err() != nil {
					_ = stream.Close()
					return "", "", "DB_TIMEOUT", ctx.Err()
				}
			}
			sErr := stream.Err()
			_ = stream.Close()
			if sErr != nil {
				return "", "", "DB_AUTOMATION_FAILED", rpc.Error("DB_AUTOMATION_FAILED", fmt.Sprintf("读取第 %d 条查询结果失败：%s", idx+1, sqlutil.RedactSQL(sErr.Error())))
			}
		} else {
			affected, _, eErr := conn.Exec(ctx, st.Text)
			if eErr != nil {
				return "", "", "DB_AUTOMATION_FAILED", rpc.Error("DB_AUTOMATION_FAILED", fmt.Sprintf("第 %d 条语句执行失败：%s", idx+1, sqlutil.RedactSQL(eErr.Error())))
			}
			totalAffected += affected
		}
	}

	return "", fmt.Sprintf("执行 %d 条语句完成（返回 %d 行，影响 %d 行）", len(stmts), totalRows, totalAffected), "", nil
}

func isRowReturning(engine, sqlText string) bool {
	toks := sqlutil.SignificantTokens(engine, sqlText)
	if len(toks) == 0 {
		return false
	}
	up := strings.ToUpper(toks[0].Text)
	switch up {
	case "SELECT", "WITH", "SHOW", "EXPLAIN", "DESCRIBE", "DESC", "VALUES":
		return !sqlutil.IsWriteStatement(engine, sqlText)
	case "PRAGMA":
		return !sqlutil.IsWriteStatement(engine, sqlText)
	default:
		return false
	}
}

func (s *Service) persistStepSnapshot(runID, runState string, stepResults []StepResult, endedAt string) bool {
	raw, _ := json.Marshal(stepResults)
	persistCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_, err := s.store.UpdateDbAutomationRun(persistCtx, runID, runState, string(raw), endedAt)
	return err == nil
}

func (s *Service) emitRunEvent(
	runID, batchID, scheduleID, triggerType, runState string,
	currentStep, totalSteps int,
	msg string,
	stepResults []StepResult,
	startedAt, endedAt, deskTitle, deskBody string,
	seq int64,
) {
	if seq < 1 {
		seq = 1
	}
	// Clone slice before emitting so background updates cannot race with JSON marshaling in listeners.
	cloned := slices.Clone(stepResults)
	s.emitter.EmitBounded(rpc.Event{
		Topic:  "db.automation.run",
		TaskID: runID,
		Seq:    seq,
		Data: RunEventData{
			RunID:              runID,
			BatchID:            batchID,
			ScheduleID:         scheduleID,
			TriggerType:        triggerType,
			State:              runState,
			CurrentStepIndex:   currentStep,
			TotalSteps:         totalSteps,
			Message:            sqlutil.RedactSQL(msg),
			StepResults:        cloned,
			StartedAt:          startedAt,
			EndedAt:            endedAt,
			DesktopNotifyTitle: deskTitle,
			DesktopNotifyBody:  deskBody,
		},
	})
}

func classifyStepErrCode(err error) string {
	var f *rpc.Fault
	if errors.As(err, &f) && f.Code != "" {
		return f.Code
	}
	if errors.Is(err, context.DeadlineExceeded) {
		return "DB_TIMEOUT"
	}
	return "DB_AUTOMATION_FAILED"
}
