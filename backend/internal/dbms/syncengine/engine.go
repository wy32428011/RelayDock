package syncengine

import (
	"context"
	"sync"

	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/state"
)

// Engine coordinates asynchronous schema diff plans, data diff plans, cancellation,
// and TTL-cached plan snapshots for downstream sync jobs.
type Engine struct {
	store   *state.Store
	resolve ConnResolver
	emitter *session.SafeEmitter
	plans   *PlanRegistry

	lifeCtx context.Context
	lifeEnd context.CancelFunc
	wg      sync.WaitGroup
}

// New creates a syncengine.Engine bound to the DBMS service lifecycle.
func New(store *state.Store, resolve ConnResolver, emitter *session.SafeEmitter) *Engine {
	if emitter == nil {
		emitter = session.NewSafeEmitter(nil)
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Engine{
		store:   store,
		resolve: resolve,
		emitter: emitter,
		plans:   NewPlanRegistry(),
		lifeCtx: ctx,
		lifeEnd: cancel,
	}
}

// Plans exposes the PlanRegistry for jobs (schema_sync / data_sync) to resolve planId.
func (e *Engine) Plans() *PlanRegistry {
	return e.plans
}

// Cancel aborts an active schema or data diff plan.
func (e *Engine) Cancel(planID string) bool {
	return e.plans.Cancel(planID)
}

// Close cancels all in-flight diff plans and waits for background goroutines to exit cleanly.
func (e *Engine) Close() {
	e.lifeEnd()
	e.plans.CancelAll()
	e.wg.Wait()
}
