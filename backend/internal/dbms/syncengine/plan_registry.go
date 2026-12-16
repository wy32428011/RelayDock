package syncengine

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"sync"
	"time"
)

const (
	defaultPlanTTL           = 30 * time.Minute
	maxCachedPlans           = 64
	MaxCachedDiffRowsPerPlan = 50000
)

// CachedTableDiffRows stores full paginated row diffs for a single table in a data diff plan.
type CachedTableDiffRows struct {
	Table          string
	TargetTable    string
	MatchKeys      []string
	Columns        []string
	ColumnMappings map[string]string
	Direction      string
	Rows           []DataDiffRowSample
	Truncated      bool
}

// CachedPlan holds a completed schema or data diff plan for downstream sync jobs.
type CachedPlan struct {
	PlanID             string
	Kind               string // "schema" | "data"
	Direction          string // "source_to_target" | "target_to_source" | "bidirectional"
	SourceConnectionID string
	SourceDatabase     string
	SourceSchema       string
	TargetConnectionID string
	TargetDatabase     string
	TargetSchema       string
	SchemaResult       *SchemaDiffPlanResult
	ReverseSchemaItems map[string]SchemaDiffItem
	DataResult         *DataDiffPlanResult
	DataRows           map[string]*CachedTableDiffRows
	ExpiresAt          time.Time
}

// PlanRegistry manages in-flight diff plan cancellation and TTL-cached plan snapshots.
type PlanRegistry struct {
	mu     sync.Mutex
	active map[string]context.CancelFunc
	cached map[string]*CachedPlan
	ttl    time.Duration
}

// NewPlanRegistry creates a PlanRegistry with default 30-minute TTL.
func NewPlanRegistry() *PlanRegistry {
	return &PlanRegistry{
		active: make(map[string]context.CancelFunc),
		cached: make(map[string]*CachedPlan),
		ttl:    defaultPlanTTL,
	}
}

func newPlanID(prefix string) string {
	var b [8]byte
	_, _ = rand.Read(b[:])
	return prefix + "-" + hex.EncodeToString(b[:])
}

// NewPlanID generates a unique random plan identifier with the given prefix.
func NewPlanID(prefix string) string {
	return newPlanID(prefix)
}

func (r *PlanRegistry) registerActive(planID string, cancel context.CancelFunc) {
	r.mu.Lock()
	r.active[planID] = cancel
	r.mu.Unlock()
}

func (r *PlanRegistry) clearActive(planID string) {
	r.mu.Lock()
	delete(r.active, planID)
	r.mu.Unlock()
}

// Cancel aborts an in-flight diff plan if currently active.
func (r *PlanRegistry) Cancel(planID string) bool {
	r.mu.Lock()
	cancel, ok := r.active[planID]
	r.mu.Unlock()
	if ok && cancel != nil {
		cancel()
		return true
	}
	return false
}

// CancelAll aborts all in-flight diff plans (used during Service.Close).
func (r *PlanRegistry) CancelAll() {
	r.mu.Lock()
	cancels := make([]context.CancelFunc, 0, len(r.active))
	for _, fn := range r.active {
		cancels = append(cancels, fn)
	}
	r.mu.Unlock()
	for _, fn := range cancels {
		if fn != nil {
			fn()
		}
	}
}

// Put stores a completed plan with automatic TTL expiration and capacity eviction.
func (r *PlanRegistry) Put(plan *CachedPlan) {
	if plan == nil || plan.PlanID == "" {
		return
	}
	now := time.Now()
	plan.ExpiresAt = now.Add(r.ttl)

	r.mu.Lock()
	defer r.mu.Unlock()
	r.pruneLocked(now)
	if len(r.cached) >= maxCachedPlans {
		var oldestID string
		var oldestExp time.Time
		for id, p := range r.cached {
			if oldestID == "" || p.ExpiresAt.Before(oldestExp) {
				oldestID = id
				oldestExp = p.ExpiresAt
			}
		}
		if oldestID != "" {
			delete(r.cached, oldestID)
		}
	}
	r.cached[plan.PlanID] = plan
}

// Get retrieves a non-expired cached plan by planId.
func (r *PlanRegistry) Get(planID string) (*CachedPlan, bool) {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pruneLocked(now)
	p, ok := r.cached[planID]
	if !ok {
		return nil, false
	}
	return p, true
}

func (r *PlanRegistry) pruneLocked(now time.Time) {
	for id, p := range r.cached {
		if now.After(p.ExpiresAt) {
			delete(r.cached, id)
		}
	}
}
