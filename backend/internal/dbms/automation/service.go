package automation

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/robfig/cron/v3"

	"remoteinstaller.local/core/internal/dbms/jobs"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/dbms/syncengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// Service implements all 11 Phase 4 db.automation.* RPC methods,
// manages the in-app robfig/cron/v3 scheduler, executes batches asynchronously,
// and coordinates remote Linux systemd timer / cron deployment.
type Service struct {
	store      *state.Store
	resolve    syncengine.ConnResolver
	jobs       *jobs.Manager
	emitter    *session.SafeEmitter
	deployer   RemoteDeployer
	httpClient *http.Client

	lifeCtx context.Context
	lifeEnd context.CancelFunc

	mu               sync.Mutex
	closed           bool
	cron             *cron.Cron
	entryIDs         map[string]cron.EntryID
	runningSchedules map[string]bool
	wg               sync.WaitGroup
	skippedOverlap   atomic.Int64
}

// New initializes the automation Service, loads all enabled schedules into robfig/cron/v3,
// and starts the in-app scheduler (never modifying any host OS scheduler silently).
func New(store *state.Store, resolve syncengine.ConnResolver, jobMgr *jobs.Manager, emitter *session.SafeEmitter, sshDialer sshDialerAdapter) *Service {
	if emitter == nil {
		emitter = session.NewSafeEmitter(nil)
	}
	ctx, cancel := context.WithCancel(context.Background())
	c := cron.New(cron.WithLocation(time.UTC))

	s := &Service{
		store:            store,
		resolve:          resolve,
		jobs:             jobMgr,
		emitter:          emitter,
		httpClient:       &http.Client{Timeout: 10 * time.Second},
		lifeCtx:          ctx,
		lifeEnd:          cancel,
		cron:             c,
		entryIDs:         make(map[string]cron.EntryID),
		runningSchedules: make(map[string]bool),
	}
	if sshDialer != nil {
		s.deployer = &defaultRemoteDeployer{dialer: sshDialer}
	}

	s.loadEnabledSchedules()
	s.cron.Start()
	return s
}

// SetRemoteDeployer installs a custom RemoteDeployer (primarily for unit tests).
func (s *Service) SetRemoteDeployer(d RemoteDeployer) {
	s.mu.Lock()
	s.deployer = d
	s.mu.Unlock()
}

func (s *Service) getDeployer() RemoteDeployer {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.deployer
}

// SetHTTPClient installs a custom *http.Client for Webhook alerts (primarily for unit tests).
func (s *Service) SetHTTPClient(c *http.Client) {
	s.mu.Lock()
	s.httpClient = c
	s.mu.Unlock()
}

func (s *Service) getHTTPClient() *http.Client {
	s.mu.Lock()
	c := s.httpClient
	s.mu.Unlock()
	if c == nil {
		return &http.Client{Timeout: 10 * time.Second}
	}
	return c
}

// Close gracefully stops the robfig/cron/v3 scheduler, cancels in-flight batch executions,
// and waits for clean persistence and goroutine exit.
func (s *Service) Close() {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.closed = true
	c := s.cron
	s.mu.Unlock()

	if c != nil {
		stopCtx := c.Stop()
		<-stopCtx.Done()
	}
	s.lifeEnd()
	s.wg.Wait()
}

// --- Batches ---

// ListBatches lists all automation batches with live hasNotifySecret flags.
func (s *Service) ListBatches(ctx context.Context) ([]Batch, error) {
	rows, err := s.store.ListDbAutomationBatches(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Batch, 0, len(rows))
	for _, r := range rows {
		out = append(out, batchFromState(r))
	}
	return out, nil
}

// SaveBatch creates or updates an automation batch, safely routing notifySecret into
// go-keyring (or in-memory session storage if no OS keyring is available) — NEVER writing plaintext to SQLite.
func (s *Service) SaveBatch(ctx context.Context, params BatchSaveParams) (Batch, error) {
	draft := params.Batch
	batchID := strings.TrimSpace(draft.ID)
	if batchID == "" {
		batchID = rpc.ID()
	}

	steps := draft.Steps
	if steps == nil {
		steps = []Step{}
	}
	for i := range steps {
		if strings.TrimSpace(steps[i].ID) == "" {
			steps[i].ID = "step-" + rpc.ID()[:10]
		}
		k := strings.ToLower(strings.TrimSpace(steps[i].Kind))
		if k != "profile" && k != "saved_query" {
			return Batch{}, rpc.Error("BAD_PARAMS", "批处理步骤类型无效，仅支持 profile 或 saved_query")
		}
		steps[i].Kind = k
	}

	stepsBytes, err := json.Marshal(steps)
	if err != nil {
		return Batch{}, rpc.Error("BAD_PARAMS", "无法序列化批处理步骤 steps")
	}

	notify := NotifyConfig{}
	if draft.Notify != nil {
		notify = *draft.Notify
	}
	// Never persist hasNotifySecret or secret material inside notifyJson; live flag comes from vault.
	notify.HasNotifySecret = false
	notifyBytes, err := json.Marshal(notify)
	if err != nil {
		return Batch{}, rpc.Error("BAD_PARAMS", "无法序列化批处理通知配置 notify")
	}

	var (
		patch     state.SecretPatch
		stagedRef string
	)
	switch {
	case params.ClearNotifySecret:
		patch = state.SecretPatch{Mode: state.SecretClear}
	case params.NotifySecret != nil && *params.NotifySecret != "":
		ref, sErr := s.store.StageSecret(*params.NotifySecret)
		if sErr == nil {
			stagedRef = ref
			patch = state.SecretPatch{Mode: state.SecretReplace, Ref: ref}
		} else {
			// Headless / unavailable OS keyring fallback: keep strictly in process memory, never on disk.
			sessRef := s.store.StoreSessionSecret(
				state.SecretOwnerDbAutomationBatch,
				batchID,
				state.SecretSlotNotifySecret,
				*params.NotifySecret,
			)
			patch = state.SecretPatch{Mode: state.SecretReplace, Ref: sessRef}
		}
	default:
		patch = state.SecretPatch{Mode: state.SecretKeep}
	}

	saved, err := s.store.SaveDbAutomationBatch(ctx, state.DbAutomationBatch{
		ID:          batchID,
		Name:        draft.Name,
		Description: draft.Description,
		StepsJSON:   string(stepsBytes),
		OnError:     draft.OnError,
		NotifyJSON:  string(notifyBytes),
	}, patch)
	if err != nil {
		if stagedRef != "" {
			s.store.DiscardStagedSecret(stagedRef)
		}
		return Batch{}, err
	}
	return batchFromState(saved), nil
}

// DeleteBatch deletes an automation batch (cascading its schedules and secrets) and unregisters its cron entries.
func (s *Service) DeleteBatch(ctx context.Context, id string) (bool, error) {
	if scheds, err := s.store.ListDbAutomationSchedules(ctx, id); err == nil {
		for _, sc := range scheds {
			s.unregisterCronEntry(sc.ID)
		}
	}
	return s.store.DeleteDbAutomationBatch(ctx, id)
}

// --- Schedules ---

// ListSchedules lists automation schedules optionally filtered by batchId.
func (s *Service) ListSchedules(ctx context.Context, batchID string) ([]Schedule, error) {
	rows, err := s.store.ListDbAutomationSchedules(ctx, batchID)
	if err != nil {
		return nil, err
	}
	out := make([]Schedule, 0, len(rows))
	for _, r := range rows {
		out = append(out, scheduleFromState(r))
	}
	return out, nil
}

// SaveSchedule validates cronExpr & timezone (DB_CRON_INVALID), computes nextRunAt,
// persists the schedule, and syncs it with the in-app robfig/cron/v3 scheduler.
func (s *Service) SaveSchedule(ctx context.Context, draft ScheduleDraft) (Schedule, error) {
	parsed, _, next, err := ParseCronAndNext(draft.CronExpr, draft.Timezone, time.Now().UTC())
	if err != nil {
		return Schedule{}, err
	}
	enabled := true
	if draft.Enabled != nil {
		enabled = *draft.Enabled
	}
	nextRunAt := ""
	if enabled {
		nextRunAt = next.Format(time.RFC3339)
	}

	saved, err := s.store.SaveDbAutomationSchedule(ctx, state.DbAutomationSchedule{
		ID:        draft.ID,
		BatchID:   draft.BatchID,
		Name:      draft.Name,
		CronExpr:  strings.Join(strings.Fields(draft.CronExpr), " "),
		Timezone:  strings.TrimSpace(draft.Timezone),
		Enabled:   enabled,
		NextRunAt: nextRunAt,
	})
	if err != nil {
		return Schedule{}, err
	}

	if saved.Enabled {
		s.registerCronEntry(saved, parsed)
	} else {
		s.unregisterCronEntry(saved.ID)
	}
	return scheduleFromState(saved), nil
}

// DeleteSchedule deletes a schedule and removes it from robfig/cron/v3.
func (s *Service) DeleteSchedule(ctx context.Context, id string) (bool, error) {
	s.unregisterCronEntry(id)
	return s.store.DeleteDbAutomationSchedule(ctx, id)
}

// ToggleSchedule enables or disables a schedule, recomputing nextRunAt and updating robfig/cron/v3.
func (s *Service) ToggleSchedule(ctx context.Context, id string, enabled bool) (Schedule, error) {
	cur, err := s.store.GetDbAutomationSchedule(ctx, id)
	if err != nil {
		return Schedule{}, err
	}

	var nextRunAt string
	var parsed cron.Schedule
	if enabled {
		p, _, next, pErr := ParseCronAndNext(cur.CronExpr, cur.Timezone, time.Now().UTC())
		if pErr != nil {
			return Schedule{}, pErr
		}
		parsed = p
		nextRunAt = next.Format(time.RFC3339)
	}

	updated, err := s.store.ToggleDbAutomationSchedule(ctx, id, enabled, nextRunAt)
	if err != nil {
		return Schedule{}, err
	}
	if updated.Enabled && parsed != nil {
		s.registerCronEntry(updated, parsed)
	} else {
		s.unregisterCronEntry(updated.ID)
	}
	return scheduleFromState(updated), nil
}

// ListRuns returns recent automation runs optionally filtered by scheduleId / batchId.
func (s *Service) ListRuns(ctx context.Context, scheduleID, batchID string, limit int) ([]Run, error) {
	rows, err := s.store.ListDbAutomationRuns(ctx, scheduleID, batchID, limit)
	if err != nil {
		return nil, err
	}

	batchNames := make(map[string]string)
	if batches, bErr := s.store.ListDbAutomationBatches(ctx); bErr == nil {
		for _, b := range batches {
			batchNames[b.ID] = b.Name
		}
	}

	out := make([]Run, 0, len(rows))
	for _, r := range rows {
		out = append(out, runFromState(r, batchNames[r.BatchID]))
	}
	return out, nil
}
