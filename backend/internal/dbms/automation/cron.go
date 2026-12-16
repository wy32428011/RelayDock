package automation

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/robfig/cron/v3"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// standardCronParser parses strictly 5-field standard cron expressions (Minute Hour Dom Month Dow).
var standardCronParser = cron.NewParser(cron.Minute | cron.Hour | cron.Dom | cron.Month | cron.Dow)

type locSchedule struct {
	sched cron.Schedule
	loc   *time.Location
}

func (l locSchedule) Next(t time.Time) time.Time {
	return l.sched.Next(t.In(l.loc)).UTC()
}

// ParseCronAndNext validates a 5-field cron expression and optional IANA timezone,
// returning the parsed cron.Schedule, resolved *time.Location, and next execution time in UTC.
// Any invalid expression or unknown timezone returns *rpc.Fault{Code: "DB_CRON_INVALID"}.
func ParseCronAndNext(expr, tz string, from time.Time) (cron.Schedule, *time.Location, time.Time, error) {
	trimmed := strings.TrimSpace(expr)
	fields := strings.Fields(trimmed)
	if len(fields) != 5 {
		return nil, nil, time.Time{}, rpc.Error("DB_CRON_INVALID", "Cron 表达式必须包含标准的 5 个字段（分 时 日 月 周），例如 0 2 * * *")
	}

	loc := time.Local
	tzTrimmed := strings.TrimSpace(tz)
	if tzTrimmed != "" {
		if strings.EqualFold(tzTrimmed, "local") {
			loc = time.Local
		} else {
			loaded, err := time.LoadLocation(tzTrimmed)
			if err != nil {
				return nil, nil, time.Time{}, rpc.Error("DB_CRON_INVALID", fmt.Sprintf("无效的时区标识 %q，请使用标准 IANA 时区（如 Asia/Shanghai、UTC）", tzTrimmed))
			}
			loc = loaded
		}
	}

	sched, err := standardCronParser.Parse(trimmed)
	if err != nil {
		return nil, nil, time.Time{}, rpc.Error("DB_CRON_INVALID", "Cron 调度表达式语法无效，请检查字段范围："+err.Error())
	}

	wrapped := locSchedule{sched: sched, loc: loc}
	next := wrapped.Next(from.UTC())
	if next.IsZero() {
		return nil, nil, time.Time{}, rpc.Error("DB_CRON_INVALID", "Cron 调度表达式无法计算下一次触发时间")
	}
	return wrapped, loc, next, nil
}

// loadEnabledSchedules registers all enabled persisted schedules into the in-app cron scheduler.
func (s *Service) loadEnabledSchedules() {
	ctx, cancel := context.WithTimeout(s.lifeCtx, 10*time.Second)
	defer cancel()

	schedules, err := s.store.ListDbAutomationSchedules(ctx, "")
	if err != nil {
		return
	}
	now := time.Now().UTC()
	for _, sched := range schedules {
		if !sched.Enabled {
			continue
		}
		parsed, _, next, pErr := ParseCronAndNext(sched.CronExpr, sched.Timezone, now)
		if pErr != nil {
			continue
		}
		s.registerCronEntry(sched, parsed)
		nextStr := next.Format(time.RFC3339)
		if sched.NextRunAt != nextStr {
			_, _ = s.store.UpdateDbAutomationScheduleRunMeta(ctx, sched.ID, "", nextStr, "")
		}
	}
}

func (s *Service) registerCronEntry(sched state.DbAutomationSchedule, parsed cron.Schedule) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed || s.cron == nil {
		return
	}
	if oldID, exists := s.entryIDs[sched.ID]; exists {
		s.cron.Remove(oldID)
		delete(s.entryIDs, sched.ID)
	}
	if !sched.Enabled {
		return
	}
	schedID := sched.ID
	batchID := sched.BatchID
	cronExpr := sched.CronExpr
	tz := sched.Timezone
	entryID := s.cron.Schedule(parsed, cron.FuncJob(func() {
		s.onCronFire(schedID, batchID, cronExpr, tz)
	}))
	s.entryIDs[sched.ID] = entryID
}

func (s *Service) unregisterCronEntry(schedID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.cron == nil {
		return
	}
	if oldID, exists := s.entryIDs[schedID]; exists {
		s.cron.Remove(oldID)
		delete(s.entryIDs, schedID)
	}
}

// onCronFire executes a scheduled batch with strict per-schedule anti-reentrancy protection.
func (s *Service) onCronFire(schedID, batchID, cronExpr, tz string) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	if s.runningSchedules[schedID] {
		// Previous run for this schedule is still in progress: skip to prevent overlap.
		s.skippedOverlap.Add(1)
		s.mu.Unlock()
		if _, _, next, err := ParseCronAndNext(cronExpr, tz, time.Now().UTC()); err == nil {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			_, _ = s.store.UpdateDbAutomationScheduleRunMeta(ctx, schedID, "", next.Format(time.RFC3339), "")
		}
		return
	}
	s.runningSchedules[schedID] = true
	s.mu.Unlock()

	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		defer func() {
			s.mu.Lock()
			delete(s.runningSchedules, schedID)
			s.mu.Unlock()
		}()

		startedAt := time.Now().UTC().Format(time.RFC3339)
		runID, finalState, err := s.executeBatchSync(s.lifeCtx, batchID, schedID, state.DbAutomationTriggerSchedule)
		if err != nil {
			finalState = state.DbAutomationRunStateFailed
		}
		_ = runID

		nextStr := ""
		if _, _, next, pErr := ParseCronAndNext(cronExpr, tz, time.Now().UTC()); pErr == nil {
			nextStr = next.Format(time.RFC3339)
		}
		metaCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = s.store.UpdateDbAutomationScheduleRunMeta(metaCtx, schedID, startedAt, nextStr, finalState)
	}()
}

// TriggerScheduleForTest fires a schedule callback synchronously/asynchronously using the exact
// same anti-reentrancy path used by robfig/cron/v3 (exported for deterministic unit tests).
func (s *Service) TriggerScheduleForTest(schedID string) error {
	sched, err := s.store.GetDbAutomationSchedule(context.Background(), schedID)
	if err != nil {
		return err
	}
	if !sched.Enabled {
		return rpc.Error("BAD_PARAMS", "定时计划未启用")
	}
	s.onCronFire(sched.ID, sched.BatchID, sched.CronExpr, sched.Timezone)
	return nil
}

// SkippedOverlapCount returns how many scheduled triggers were skipped due to anti-reentrancy.
func (s *Service) SkippedOverlapCount() int64 {
	return s.skippedOverlap.Load()
}
