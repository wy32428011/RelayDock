// Package automation implements Phase 4 automation batches, sequential multi-step execution
// (profile jobs and saved queries), robfig/cron/v3 in-app scheduling with anti-reentrancy,
// SMTP/Webhook notifications with zero-plaintext secret handling, and explicit remote Linux
// systemd timer / cron deployment preview and apply.
package automation

import (
	"encoding/json"
	"strings"

	"remoteinstaller.local/core/internal/state"
)

// Step mirrors DbAutomationStep in packages/protocol/index.ts.
type Step struct {
	ID             string `json:"id"`
	Name           string `json:"name,omitempty"`
	Kind           string `json:"kind"` // "profile" | "saved_query"
	ProfileID      string `json:"profileId,omitempty"`
	SavedQueryID   string `json:"savedQueryId,omitempty"`
	ConnectionID   string `json:"connectionId,omitempty"`
	DatabaseName   string `json:"databaseName,omitempty"`
	Enabled        *bool  `json:"enabled,omitempty"`
	TimeoutSeconds int    `json:"timeoutSeconds,omitempty"`
}

// NotifyConfig mirrors DbAutomationNotifyConfig in packages/protocol/index.ts.
// Plaintext secrets are NEVER stored here; they are passed top-level via BatchSaveParams.NotifySecret.
type NotifyConfig struct {
	Desktop         bool     `json:"desktop,omitempty"`
	SmtpHost        string   `json:"smtpHost,omitempty"`
	SmtpPort        int      `json:"smtpPort,omitempty"`
	SmtpUser        string   `json:"smtpUser,omitempty"`
	SmtpTo          []string `json:"smtpTo,omitempty"`
	SmtpTls         *bool    `json:"smtpTls,omitempty"`
	WebhookType     string   `json:"webhookType,omitempty"` // "generic" | "wecom" | "dingtalk" | "feishu"
	WebhookURL      string   `json:"webhookUrl,omitempty"`
	OnSuccess       bool     `json:"onSuccess,omitempty"`
	OnFailure       bool     `json:"onFailure,omitempty"`
	HasNotifySecret bool     `json:"hasNotifySecret,omitempty"`
}

// Batch mirrors DbAutomationBatch in packages/protocol/index.ts.
type Batch struct {
	ID              string       `json:"id"`
	Name            string       `json:"name"`
	Description     string       `json:"description,omitempty"`
	Steps           []Step       `json:"steps"`
	OnError         string       `json:"onError"`
	Notify          NotifyConfig `json:"notify"`
	HasNotifySecret bool         `json:"hasNotifySecret"`
	CreatedAt       string       `json:"createdAt"`
	UpdatedAt       string       `json:"updatedAt"`
}

// BatchDraft mirrors DbAutomationBatchDraft.
type BatchDraft struct {
	ID          string        `json:"id,omitempty"`
	Name        string        `json:"name"`
	Description string        `json:"description,omitempty"`
	Steps       []Step        `json:"steps"`
	OnError     string        `json:"onError,omitempty"`
	Notify      *NotifyConfig `json:"notify,omitempty"`
}

// BatchSaveParams mirrors DbAutomationBatchSaveParams.
type BatchSaveParams struct {
	Batch             BatchDraft `json:"batch"`
	NotifySecret      *string    `json:"notifySecret,omitempty"`
	ClearNotifySecret bool       `json:"clearNotifySecret,omitempty"`
}

// Schedule mirrors DbAutomationSchedule in packages/protocol/index.ts.
type Schedule struct {
	ID         string `json:"id"`
	BatchID    string `json:"batchId"`
	Name       string `json:"name"`
	CronExpr   string `json:"cronExpr"`
	Timezone   string `json:"timezone,omitempty"`
	Enabled    bool   `json:"enabled"`
	LastRunAt  string `json:"lastRunAt,omitempty"`
	NextRunAt  string `json:"nextRunAt,omitempty"`
	LastStatus string `json:"lastStatus,omitempty"`
	CreatedAt  string `json:"createdAt"`
	UpdatedAt  string `json:"updatedAt"`
}

// ScheduleDraft mirrors DbAutomationScheduleDraft.
type ScheduleDraft struct {
	ID       string `json:"id,omitempty"`
	BatchID  string `json:"batchId"`
	Name     string `json:"name"`
	CronExpr string `json:"cronExpr"`
	Timezone string `json:"timezone,omitempty"`
	Enabled  *bool  `json:"enabled,omitempty"`
}

// StepResult mirrors DbAutomationStepResult in packages/protocol/index.ts.
type StepResult struct {
	StepID    string `json:"stepId"`
	StepName  string `json:"stepName,omitempty"`
	Kind      string `json:"kind"`
	JobID     string `json:"jobId,omitempty"`
	State     string `json:"state"` // "pending" | "running" | "succeeded" | "failed" | "skipped" | "cancelled"
	Message   string `json:"message,omitempty"`
	ErrorCode string `json:"errorCode,omitempty"`
	StartedAt string `json:"startedAt,omitempty"`
	EndedAt   string `json:"endedAt,omitempty"`
	ElapsedMs int64  `json:"elapsedMs,omitempty"`
}

// Run mirrors DbAutomationRun in packages/protocol/index.ts.
type Run struct {
	ID          string       `json:"id"`
	ScheduleID  string       `json:"scheduleId,omitempty"`
	BatchID     string       `json:"batchId"`
	BatchName   string       `json:"batchName,omitempty"`
	TriggerType string       `json:"triggerType"`
	State       string       `json:"state"`
	StepResults []StepResult `json:"stepResults"`
	StartedAt   string       `json:"startedAt"`
	EndedAt     string       `json:"endedAt,omitempty"`
}

// RunEventData mirrors DbAutomationRunEventData plus optional redacted desktop notification fields.
type RunEventData struct {
	RunID              string       `json:"runId"`
	BatchID            string       `json:"batchId"`
	ScheduleID         string       `json:"scheduleId,omitempty"`
	TriggerType        string       `json:"triggerType"`
	State              string       `json:"state"`
	CurrentStepIndex   int          `json:"currentStepIndex"`
	TotalSteps         int          `json:"totalSteps"`
	Message            string       `json:"message,omitempty"`
	StepResults        []StepResult `json:"stepResults"`
	StartedAt          string       `json:"startedAt"`
	EndedAt            string       `json:"endedAt,omitempty"`
	DesktopNotifyTitle string       `json:"desktopNotifyTitle,omitempty"`
	DesktopNotifyBody  string       `json:"desktopNotifyBody,omitempty"`
}

// RemoteDeployFile mirrors DbAutomationRemoteDeployFile.
type RemoteDeployFile struct {
	Path    string `json:"path"`
	Content string `json:"content"`
	Mode    string `json:"mode"`
}

// RemoteDeployPreviewParams mirrors DbAutomationRemoteDeployPreviewParams.
type RemoteDeployPreviewParams struct {
	BatchID    string `json:"batchId"`
	ScheduleID string `json:"scheduleId,omitempty"`
	HostID     string `json:"hostId"`
	Method     string `json:"method"` // "systemd_timer" | "cron"
	CronExpr   string `json:"cronExpr"`
	RemoteDir  string `json:"remoteDir,omitempty"`
	ScriptName string `json:"scriptName,omitempty"`
}

// RemoteDeployPreviewResult mirrors DbAutomationRemoteDeployPreviewResult.
type RemoteDeployPreviewResult struct {
	HostID   string             `json:"hostId"`
	Method   string             `json:"method"`
	Files    []RemoteDeployFile `json:"files"`
	Commands []string           `json:"commands"`
	Warnings []string           `json:"warnings"`
}

// RemoteDeployApplyParams mirrors DbAutomationRemoteDeployApplyParams.
type RemoteDeployApplyParams struct {
	RemoteDeployPreviewParams
	Confirmed bool `json:"confirmed"`
}

// RemoteDeployApplyResult mirrors DbAutomationRemoteDeployApplyResult.
type RemoteDeployApplyResult struct {
	Deployed     bool     `json:"deployed"`
	FilesWritten []string `json:"filesWritten"`
	Summary      string   `json:"summary"`
}

func batchFromState(b state.DbAutomationBatch) Batch {
	steps := []Step{}
	if strings.TrimSpace(b.StepsJSON) != "" && b.StepsJSON != "[]" {
		_ = json.Unmarshal([]byte(b.StepsJSON), &steps)
	}
	if steps == nil {
		steps = []Step{}
	}
	var notify NotifyConfig
	if strings.TrimSpace(b.NotifyJSON) != "" && b.NotifyJSON != "{}" {
		_ = json.Unmarshal([]byte(b.NotifyJSON), &notify)
	}
	notify.HasNotifySecret = b.HasNotifySecret
	return Batch{
		ID:              b.ID,
		Name:            b.Name,
		Description:     b.Description,
		Steps:           steps,
		OnError:         b.OnError,
		Notify:          notify,
		HasNotifySecret: b.HasNotifySecret,
		CreatedAt:       b.CreatedAt,
		UpdatedAt:       b.UpdatedAt,
	}
}

func scheduleFromState(s state.DbAutomationSchedule) Schedule {
	return Schedule{
		ID:         s.ID,
		BatchID:    s.BatchID,
		Name:       s.Name,
		CronExpr:   s.CronExpr,
		Timezone:   s.Timezone,
		Enabled:    s.Enabled,
		LastRunAt:  s.LastRunAt,
		NextRunAt:  s.NextRunAt,
		LastStatus: s.LastStatus,
		CreatedAt:  s.CreatedAt,
		UpdatedAt:  s.UpdatedAt,
	}
}

func runFromState(r state.DbAutomationRun, batchName string) Run {
	steps := []StepResult{}
	if strings.TrimSpace(r.StepResultsJSON) != "" && r.StepResultsJSON != "[]" {
		_ = json.Unmarshal([]byte(r.StepResultsJSON), &steps)
	}
	if steps == nil {
		steps = []StepResult{}
	}
	return Run{
		ID:          r.ID,
		ScheduleID:  r.ScheduleID,
		BatchID:     r.BatchID,
		BatchName:   batchName,
		TriggerType: r.TriggerType,
		State:       r.State,
		StepResults: steps,
		StartedAt:   r.StartedAt,
		EndedAt:     r.EndedAt,
	}
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if s := strings.TrimSpace(v); s != "" {
			return s
		}
	}
	return ""
}
