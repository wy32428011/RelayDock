package automation_test

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	_ "modernc.org/sqlite"

	"remoteinstaller.local/core/internal/dbms/automation"
	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/dbms/jobs"
	"remoteinstaller.local/core/internal/dbms/session"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type autoEventCollector struct {
	mu     sync.Mutex
	events []rpc.Event
	ch     chan rpc.Event
}

func newAutoCollector() *autoEventCollector {
	return &autoEventCollector{ch: make(chan rpc.Event, 256)}
}

func (c *autoEventCollector) Emit(ev rpc.Event) {
	c.mu.Lock()
	c.events = append(c.events, ev)
	c.mu.Unlock()
	select {
	case c.ch <- ev:
	default:
	}
}

func (c *autoEventCollector) waitRunTerminal(t *testing.T, runID string, timeout time.Duration) automation.RunEventData {
	t.Helper()
	deadline := time.After(timeout)
	check := func(ev rpc.Event) (automation.RunEventData, bool) {
		if ev.Topic != "db.automation.run" || ev.TaskID != runID {
			return automation.RunEventData{}, false
		}
		raw, _ := json.Marshal(ev.Data)
		var d automation.RunEventData
		_ = json.Unmarshal(raw, &d)
		if d.State == "succeeded" || d.State == "failed" || d.State == "cancelled" || d.State == "interrupted" {
			return d, true
		}
		return automation.RunEventData{}, false
	}

	c.mu.Lock()
	for _, ev := range c.events {
		if d, ok := check(ev); ok {
			c.mu.Unlock()
			return d
		}
	}
	c.mu.Unlock()

	for {
		select {
		case ev := <-c.ch:
			if d, ok := check(ev); ok {
				return d
			}
		case <-deadline:
			t.Fatalf("timed out waiting for terminal db.automation.run event for %s", runID)
		}
	}
}

func (c *autoEventCollector) snapshot() []rpc.Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := make([]rpc.Event, len(c.events))
	copy(out, c.events)
	return out
}

type mockRemoteDeployer struct {
	mu       sync.Mutex
	files    map[string][]byte
	modes    map[string]os.FileMode
	commands []string
}

func newMockDeployer() *mockRemoteDeployer {
	return &mockRemoteDeployer{
		files: make(map[string][]byte),
		modes: make(map[string]os.FileMode),
	}
}

func (m *mockRemoteDeployer) WriteRemoteFile(_ context.Context, _ state.Host, remotePath string, content []byte, perm os.FileMode) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	cp := make([]byte, len(content))
	copy(cp, content)
	m.files[remotePath] = cp
	m.modes[remotePath] = perm
	return nil
}

func (m *mockRemoteDeployer) RunRemoteCommand(_ context.Context, _ state.Host, script string) (string, string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.commands = append(m.commands, script)
	return "ok", "", nil
}

func setupAutomationEnv(t *testing.T) (*automation.Service, *state.Store, *autoEventCollector, string) {
	t.Helper()
	dataDir := t.TempDir()
	workDir := t.TempDir()
	st, err := state.Open(dataDir)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = st.Close() })

	col := newAutoCollector()
	emitter := session.NewSafeEmitter(col.Emit)
	resolver := func(ctx context.Context, connID, dbOverride, schemaOverride string, forceReadOnly bool) (driver.ResolvedConfig, error) {
		c, err := st.GetDbConnection(ctx, connID)
		if err != nil {
			return driver.ResolvedConfig{}, err
		}
		return driver.ResolvedConfig{
			ConnectionID:   c.ID,
			ConnectionName: c.Name,
			Engine:         c.Engine,
			EnvTag:         c.EnvTag,
			ReadOnly:       c.ReadOnly || forceReadOnly,
			FilePath:       c.FilePath,
			DatabaseName:   dbOverride,
			SchemaName:     schemaOverride,
			DataDir:        dataDir,
		}, nil
	}
	jobMgr := jobs.NewManager(st, resolver, emitter)
	jobMgr.SetDataDir(dataDir)
	t.Cleanup(func() { jobMgr.Close() })

	svc := automation.New(st, resolver, jobMgr, emitter, nil)
	t.Cleanup(func() { svc.Close() })
	return svc, st, col, workDir
}

func TestAutomationMultiStepOnErrorWebhookSecretIsolation(t *testing.T) {
	ctx := context.Background()
	svc, st, col, workDir := setupAutomationEnv(t)

	// Prepare real SQLite DB
	dbPath := filepath.Join(workDir, "auto_test.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT);`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	conn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "Auto SQLite",
		Engine:        "sqlite",
		EnvTag:        "dev",
		FilePath:      dbPath,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	// Saved queries: valid insert, broken SQL, second valid insert
	sqGood1, err := st.SaveDbSavedQuery(ctx, state.DbSavedQuery{
		ConnectionID: conn.ID,
		Title:        "插入审计记录1",
		Engine:       "sqlite",
		SQLText:      `INSERT INTO audit_log (note) VALUES ('step1');`,
	})
	if err != nil {
		t.Fatal(err)
	}
	sqBad, err := st.SaveDbSavedQuery(ctx, state.DbSavedQuery{
		ConnectionID: conn.ID,
		Title:        "故障SQL",
		Engine:       "sqlite",
		SQLText:      `SELECT * FROM nonexistent_table_xyz;`,
	})
	if err != nil {
		t.Fatal(err)
	}
	sqGood2, err := st.SaveDbSavedQuery(ctx, state.DbSavedQuery{
		ConnectionID: conn.ID,
		Title:        "插入审计记录2",
		Engine:       "sqlite",
		SQLText:      `INSERT INTO audit_log (note) VALUES ('step3');`,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Saved profile (backup job automatically persisted into managed <dataDir>/db-backups/)
	prof, err := st.SaveDbProfile(ctx, state.DbProfile{
		Kind:         state.DbProfileKindBackup,
		Name:         "SQLite 逻辑备份方案",
		SourceConnID: conn.ID,
		SpecJSON: mustJSONStr(t, map[string]any{
			"kind": "backup",
			"backupOptions": map[string]any{
				"format":      "sql",
				"includeData": true,
				"comment":     "自动化批处理备份",
			},
		}),
	})
	if err != nil {
		t.Fatal(err)
	}

	// Local httptest Webhook server capturing auth header + payload
	const webhookSecret = "SYNTHETIC-WEBHOOK-SECRET-TOKEN-9981"
	var (
		hookMu   sync.Mutex
		hookAuth string
		hookBody string
		hookCh   = make(chan struct{}, 4)
	)
	hookSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		hookMu.Lock()
		hookAuth = r.Header.Get("Authorization")
		hookBody = string(b)
		hookMu.Unlock()
		w.WriteHeader(http.StatusOK)
		select {
		case hookCh <- struct{}{}:
		default:
		}
	}))
	defer hookSrv.Close()
	svc.SetHTTPClient(hookSrv.Client())

	// 1. Multi-step success batch (saved_query + profile) + Webhook + Desktop Notify
	secVal := webhookSecret
	batchOK, err := svc.SaveBatch(ctx, automation.BatchSaveParams{
		Batch: automation.BatchDraft{
			Name:    "每日运维批处理",
			OnError: "stop",
			Steps: []automation.Step{
				{ID: "s1", Name: "写入审计记录", Kind: "saved_query", SavedQueryID: sqGood1.ID},
				{ID: "s2", Name: "逻辑转储备份", Kind: "profile", ProfileID: prof.ID},
			},
			Notify: &automation.NotifyConfig{
				Desktop:     true,
				WebhookType: "generic",
				WebhookURL:  hookSrv.URL + "/hook",
				OnSuccess:   true,
				OnFailure:   true,
			},
		},
		NotifySecret: &secVal,
	})
	if err != nil {
		t.Fatalf("SaveBatch failed: %v", err)
	}
	if !batchOK.HasNotifySecret {
		t.Fatalf("expected HasNotifySecret=true")
	}

	runID, _, err := svc.RunNow(ctx, batchOK.ID, true)
	if err != nil {
		t.Fatalf("RunNow failed: %v", err)
	}
	term := col.waitRunTerminal(t, runID, 15*time.Second)
	if term.State != "succeeded" || len(term.StepResults) != 2 {
		t.Fatalf("expected succeeded with 2 steps, got %+v", term)
	}
	if term.StepResults[1].JobID == "" {
		t.Fatalf("expected profile step to carry persistent jobId")
	}
	if term.DesktopNotifyTitle == "" || term.DesktopNotifyBody == "" {
		t.Fatalf("expected redacted desktopNotifyTitle/Body in terminal event")
	}
	backups, bErr := st.ListDbBackups(ctx, conn.ID, "")
	if bErr != nil || len(backups) < 1 {
		t.Fatalf("expected profile backup record to be persisted, got %+v err=%v", backups, bErr)
	}

	// Wait for webhook delivery
	select {
	case <-hookCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for webhook callback")
	}
	hookMu.Lock()
	gotAuth := hookAuth
	gotBody := hookBody
	hookMu.Unlock()
	if gotAuth != "Bearer "+webhookSecret {
		t.Fatalf("expected webhook Authorization Bearer secret, got %q", gotAuth)
	}
	if strings.Contains(gotBody, webhookSecret) {
		t.Fatalf("webhook JSON body must not echo secret")
	}

	// Verify secret NEVER landed in SQLite or emitted RPC events
	var rawNotifyJSON string
	if err := st.DB.QueryRow(`SELECT notify_json FROM db_automation_batches WHERE id=?`, batchOK.ID).Scan(&rawNotifyJSON); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(rawNotifyJSON, webhookSecret) {
		t.Fatalf("secret leaked into notify_json!")
	}
	var lastSeq int64
	for _, ev := range col.snapshot() {
		if ev.Topic == "db.automation.run" && ev.TaskID == runID {
			if ev.Seq < 1 || ev.Seq <= lastSeq {
				t.Fatalf("expected strictly monotonic seq >= 1, prev=%d cur=%d", lastSeq, ev.Seq)
			}
			lastSeq = ev.Seq
			rawEv, _ := json.Marshal(ev)
			if len(rawEv) > session.MaxChunkFrameBytes {
				t.Fatalf("event frame exceeded 512 KiB: %d", len(rawEv))
			}
			if strings.Contains(string(rawEv), webhookSecret) {
				t.Fatalf("secret leaked into db.automation.run event!")
			}
		}
	}

	// 2. onError: "stop" skips trailing steps after failure
	batchStop, err := svc.SaveBatch(ctx, automation.BatchSaveParams{
		Batch: automation.BatchDraft{
			Name:    "失败即停批处理",
			OnError: "stop",
			Steps: []automation.Step{
				{ID: "st1", Kind: "saved_query", SavedQueryID: sqGood1.ID},
				{ID: "st2", Kind: "saved_query", SavedQueryID: sqBad.ID},
				{ID: "st3", Kind: "saved_query", SavedQueryID: sqGood2.ID},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	stopRunID, _, err := svc.RunNow(ctx, batchStop.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	stopTerm := col.waitRunTerminal(t, stopRunID, 10*time.Second)
	if stopTerm.State != "failed" ||
		stopTerm.StepResults[0].State != "succeeded" ||
		stopTerm.StepResults[1].State != "failed" ||
		stopTerm.StepResults[2].State != "skipped" {
		t.Fatalf("unexpected onError=stop results: %+v", stopTerm)
	}

	// 3. onError: "continue" executes trailing step even after middle step fails
	batchCont, err := svc.SaveBatch(ctx, automation.BatchSaveParams{
		Batch: automation.BatchDraft{
			Name:    "失败继续批处理",
			OnError: "continue",
			Steps: []automation.Step{
				{ID: "ct1", Kind: "saved_query", SavedQueryID: sqBad.ID},
				{ID: "ct2", Kind: "saved_query", SavedQueryID: sqGood2.ID},
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	contRunID, _, err := svc.RunNow(ctx, batchCont.ID, true)
	if err != nil {
		t.Fatal(err)
	}
	contTerm := col.waitRunTerminal(t, contRunID, 10*time.Second)
	if contTerm.State != "failed" ||
		contTerm.StepResults[0].State != "failed" ||
		contTerm.StepResults[1].State != "succeeded" {
		t.Fatalf("unexpected onError=continue results: %+v", contTerm)
	}
}

func TestAutomationCronValidationToggleAntiReentrancyAndRemoteDeploy(t *testing.T) {
	ctx := context.Background()
	svc, st, _, workDir := setupAutomationEnv(t)

	// Prepare SQLite DB & batch
	dbPath := filepath.Join(workDir, "sched.db")
	db, _ := sql.Open("sqlite", dbPath)
	_, _ = db.Exec(`CREATE TABLE t (id INTEGER PRIMARY KEY);`)
	_ = db.Close()

	conn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "Sched SQLite",
		Engine:        "sqlite",
		EnvTag:        "dev",
		FilePath:      dbPath,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	sq, err := st.SaveDbSavedQuery(ctx, state.DbSavedQuery{
		ConnectionID: conn.ID,
		Title:        "重计算查询",
		Engine:       "sqlite",
		// Recursive CTE takes ~50ms so overlapping trigger hits anti-reentrancy cleanly
		SQLText: `WITH RECURSIVE cnt(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM cnt WHERE x < 120000) SELECT COUNT(*) FROM cnt;`,
	})
	if err != nil {
		t.Fatal(err)
	}
	batch, err := svc.SaveBatch(ctx, automation.BatchSaveParams{
		Batch: automation.BatchDraft{
			Name:    "夜间巡检",
			OnError: "stop",
			Steps:   []automation.Step{{ID: "s1", Name: "巡检查询", Kind: "saved_query", SavedQueryID: sq.ID}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}

	// 1. Invalid cron expressions / timezones must return DB_CRON_INVALID
	for _, bad := range []struct{ expr, tz string }{
		{"invalid", "UTC"},
		{"* * *", "UTC"},
		{"0 0 2 * * *", "UTC"},
		{"60 2 * * *", "UTC"},
		{"0 2 * * *", "Mars/Olympus_Mons"},
	} {
		_, err := svc.SaveSchedule(ctx, automation.ScheduleDraft{
			BatchID:  batch.ID,
			Name:     "非法计划",
			CronExpr: bad.expr,
			Timezone: bad.tz,
		})
		var f *rpc.Fault
		if !errors.As(err, &f) || f.Code != "DB_CRON_INVALID" {
			t.Fatalf("expected DB_CRON_INVALID for (%q, %q), got %v", bad.expr, bad.tz, err)
		}
	}

	// 2. Valid cron schedule + toggle + anti-reentrancy overlap guard
	sched, err := svc.SaveSchedule(ctx, automation.ScheduleDraft{
		BatchID:  batch.ID,
		Name:     "凌晨两点巡检",
		CronExpr: "0 2 * * *",
		Timezone: "Asia/Shanghai",
	})
	if err != nil {
		t.Fatalf("SaveSchedule failed: %v", err)
	}
	if !sched.Enabled || sched.NextRunAt == "" {
		t.Fatalf("expected enabled schedule with nextRunAt, got %+v", sched)
	}

	// Trigger twice rapidly to exercise anti-reentrancy lock
	if err := svc.TriggerScheduleForTest(sched.ID); err != nil {
		t.Fatal(err)
	}
	if err := svc.TriggerScheduleForTest(sched.ID); err != nil {
		t.Fatal(err)
	}
	if svc.SkippedOverlapCount() < 1 {
		t.Fatalf("expected anti-reentrancy guard to skip overlapping run")
	}

	// Wait for the active scheduled run to record runs
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		runs, rErr := svc.ListRuns(ctx, sched.ID, "", 10)
		if rErr == nil && len(runs) >= 1 && runs[0].State == "succeeded" {
			break
		}
		time.Sleep(50 * time.Millisecond)
	}

	// Toggle off & back on
	toggledOff, err := svc.ToggleSchedule(ctx, sched.ID, false)
	if err != nil || toggledOff.Enabled || toggledOff.NextRunAt != "" {
		t.Fatalf("ToggleSchedule(false) mismatch: %+v err=%v", toggledOff, err)
	}
	toggledOn, err := svc.ToggleSchedule(ctx, sched.ID, true)
	if err != nil || !toggledOn.Enabled || toggledOn.NextRunAt == "" {
		t.Fatalf("ToggleSchedule(true) mismatch: %+v err=%v", toggledOn, err)
	}

	// 3. Remote Linux deployment preview (zero password in script/argv) & mock SSH apply
	host, err := st.SaveHost(ctx, state.Host{
		Name:        "prod-linux-1",
		Address:     "10.0.0.10",
		Port:        22,
		Username:    "root",
		Auth:        "password",
		OS:          "linux",
		Arch:        "amd64",
		Fingerprint: "SHA256:mockfingerprint1234567890",
	}, state.Credential{Secret: "SYNTHETIC-SSH-HOST-PASSWORD"}, false)
	if err != nil {
		t.Fatal(err)
	}

	// Bad cron in preview must return DB_CRON_INVALID
	_, err = svc.RemoteDeployPreview(ctx, automation.RemoteDeployPreviewParams{
		BatchID:  batch.ID,
		HostID:   host.ID,
		Method:   "systemd_timer",
		CronExpr: "99 99 * * *",
	})
	var f *rpc.Fault
	if !errors.As(err, &f) || f.Code != "DB_CRON_INVALID" {
		t.Fatalf("expected DB_CRON_INVALID on remoteDeployPreview, got %v", err)
	}

	prev, err := svc.RemoteDeployPreview(ctx, automation.RemoteDeployPreviewParams{
		BatchID:    batch.ID,
		ScheduleID: sched.ID,
		HostID:     host.ID,
		Method:     "systemd_timer",
		CronExpr:   "0 2 * * *",
		RemoteDir:  "/opt/relaydock-jobs",
		ScriptName: "nightly_check",
	})
	if err != nil {
		t.Fatalf("RemoteDeployPreview(systemd_timer) failed: %v", err)
	}
	if len(prev.Files) != 3 {
		t.Fatalf("expected 3 systemd files (.sh, .service, .timer), got %d", len(prev.Files))
	}
	for _, rf := range prev.Files {
		if strings.Contains(rf.Content, "SYNTHETIC-SSH-HOST-PASSWORD") || strings.Contains(rf.Content, "-p ") {
			t.Fatalf("remote script %s must NEVER contain plaintext passwords or -p argv", rf.Path)
		}
	}
	if !strings.Contains(prev.Files[2].Content, "OnCalendar=*-*-* 02:00:00") {
		t.Fatalf("unexpected systemd timer OnCalendar:\n%s", prev.Files[2].Content)
	}

	// Apply without confirmed: true must return DB_CONFIRMATION_REQUIRED
	_, err = svc.RemoteDeployApply(ctx, automation.RemoteDeployApplyParams{
		RemoteDeployPreviewParams: automation.RemoteDeployPreviewParams{
			BatchID:    batch.ID,
			HostID:     host.ID,
			Method:     "systemd_timer",
			CronExpr:   "0 2 * * *",
			ScriptName: "nightly_check",
		},
		Confirmed: false,
	})
	if !errors.As(err, &f) || f.Code != "DB_CONFIRMATION_REQUIRED" {
		t.Fatalf("expected DB_CONFIRMATION_REQUIRED, got %v", err)
	}

	// Apply with mock RemoteDeployer (systemd_timer + cron)
	mockDep := newMockDeployer()
	svc.SetRemoteDeployer(mockDep)

	applySysd, err := svc.RemoteDeployApply(ctx, automation.RemoteDeployApplyParams{
		RemoteDeployPreviewParams: automation.RemoteDeployPreviewParams{
			BatchID:    batch.ID,
			HostID:     host.ID,
			Method:     "systemd_timer",
			CronExpr:   "0 2 * * *",
			RemoteDir:  "/opt/relaydock-jobs",
			ScriptName: "nightly_check",
		},
		Confirmed: true,
	})
	if err != nil || !applySysd.Deployed || len(applySysd.FilesWritten) != 3 {
		t.Fatalf("RemoteDeployApply(systemd_timer) failed: %+v err=%v", applySysd, err)
	}
	if mockDep.modes["/opt/relaydock-jobs/nightly_check.sh"] != 0700 {
		t.Fatalf("expected 0700 mode on remote script, got %o", mockDep.modes["/opt/relaydock-jobs/nightly_check.sh"])
	}

	applyCron, err := svc.RemoteDeployApply(ctx, automation.RemoteDeployApplyParams{
		RemoteDeployPreviewParams: automation.RemoteDeployPreviewParams{
			BatchID:    batch.ID,
			HostID:     host.ID,
			Method:     "cron",
			CronExpr:   "30 3 * * 1-5",
			RemoteDir:  "/opt/relaydock-jobs",
			ScriptName: "weekday_check",
		},
		Confirmed: true,
	})
	if err != nil || !applyCron.Deployed || len(applyCron.FilesWritten) != 2 {
		t.Fatalf("RemoteDeployApply(cron) failed: %+v err=%v", applyCron, err)
	}
}

func TestRemoteDeployScriptNameShellSuffixNormalization(t *testing.T) {
	ctx := context.Background()
	svc, st, _, workDir := setupAutomationEnv(t)

	dbPath := filepath.Join(workDir, "suffix_norm.db")
	db, err := sql.Open("sqlite", dbPath)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.Exec(`CREATE TABLE t (id INTEGER PRIMARY KEY);`); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()

	conn, err := st.SaveDbConnection(ctx, state.DbConnection{
		Name:          "Suffix Norm SQLite",
		Engine:        "sqlite",
		EnvTag:        "dev",
		FilePath:      dbPath,
		AuthMode:      "none",
		TransportMode: "direct",
		TlsMode:       "disabled",
	}, state.DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}
	sq, err := st.SaveDbSavedQuery(ctx, state.DbSavedQuery{
		ConnectionID: conn.ID,
		Title:        "简单查询",
		Engine:       "sqlite",
		SQLText:      `SELECT 1;`,
	})
	if err != nil {
		t.Fatal(err)
	}
	batch, err := svc.SaveBatch(ctx, automation.BatchSaveParams{
		Batch: automation.BatchDraft{
			Name:    "db-batch.sh",
			OnError: "stop",
			Steps:   []automation.Step{{ID: "s1", Name: "查询", Kind: "saved_query", SavedQueryID: sq.ID}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	host, err := st.SaveHost(ctx, state.Host{
		Name:        "linux-norm-1",
		Address:     "10.0.0.11",
		Port:        22,
		Username:    "root",
		Auth:        "password",
		OS:          "linux",
		Arch:        "amd64",
		Fingerprint: "SHA256:mockfingerprintnorm123456",
	}, state.Credential{Secret: "SYNTHETIC-SSH-HOST-PASSWORD"}, false)
	if err != nil {
		t.Fatal(err)
	}

	const (
		remoteDir   = "/opt/relaydock-automation"
		wantScript  = "/opt/relaydock-automation/db-batch.sh"
		wantEnv     = "/opt/relaydock-automation/.db-batch.env"
		wantLog     = "/opt/relaydock-automation/db-batch.log"
		wantService = "/etc/systemd/system/relaydock-db-batch.service"
		wantTimer   = "/etc/systemd/system/relaydock-db-batch.timer"
	)

	inputs := []string{
		"db-batch",
		"db-batch.sh",
		"db-batch.sh.sh",
		"db-batch.SH",
		"db-batch.Sh.SH",
		"", // falls back to batch.Name ("db-batch.sh")
	}

	for _, rawName := range inputs {
		prev, err := svc.RemoteDeployPreview(ctx, automation.RemoteDeployPreviewParams{
			BatchID:    batch.ID,
			HostID:     host.ID,
			Method:     "systemd_timer",
			CronExpr:   "0 2 * * *",
			RemoteDir:  remoteDir,
			ScriptName: rawName,
		})
		if err != nil {
			t.Fatalf("RemoteDeployPreview(scriptName=%q) failed: %v", rawName, err)
		}
		if len(prev.Files) != 3 {
			t.Fatalf("scriptName=%q: expected 3 files, got %d", rawName, len(prev.Files))
		}
		if prev.Files[0].Path != wantScript {
			t.Fatalf("scriptName=%q: script path = %q, want %q", rawName, prev.Files[0].Path, wantScript)
		}
		if prev.Files[1].Path != wantService {
			t.Fatalf("scriptName=%q: service path = %q, want %q", rawName, prev.Files[1].Path, wantService)
		}
		if prev.Files[2].Path != wantTimer {
			t.Fatalf("scriptName=%q: timer path = %q, want %q", rawName, prev.Files[2].Path, wantTimer)
		}
		if !strings.Contains(prev.Files[0].Content, "CRED_FILE='"+wantEnv+"'") ||
			!strings.Contains(prev.Files[0].Content, "LOG_FILE='"+wantLog+"'") {
			t.Fatalf("scriptName=%q: unexpected script content:\n%s", rawName, prev.Files[0].Content)
		}
		if !strings.Contains(prev.Files[1].Content, "EnvironmentFile=-"+wantEnv) ||
			!strings.Contains(prev.Files[1].Content, "ExecStart=/usr/bin/env bash "+wantScript) {
			t.Fatalf("scriptName=%q: unexpected service content:\n%s", rawName, prev.Files[1].Content)
		}
		if !strings.Contains(prev.Files[2].Content, "Unit=relaydock-db-batch.service") {
			t.Fatalf("scriptName=%q: unexpected timer content:\n%s", rawName, prev.Files[2].Content)
		}
		joinedCmds := strings.Join(prev.Commands, "\n")
		if !strings.Contains(joinedCmds, "install -m 0600 /dev/null '"+wantEnv+"'") ||
			!strings.Contains(joinedCmds, "systemctl enable --now relaydock-db-batch.timer") {
			t.Fatalf("scriptName=%q: unexpected commands:\n%s", rawName, joinedCmds)
		}
		for _, rf := range prev.Files {
			if strings.Contains(rf.Path, ".sh.sh") || strings.Contains(rf.Content, ".sh.sh") || strings.Contains(rf.Content, ".sh.env") {
				t.Fatalf("scriptName=%q: duplicate .sh suffix leaked in %s:\n%s", rawName, rf.Path, rf.Content)
			}
		}
	}

	// Verify cron mode also normalizes repeated .sh suffixes
	cronPrev, err := svc.RemoteDeployPreview(ctx, automation.RemoteDeployPreviewParams{
		BatchID:    batch.ID,
		HostID:     host.ID,
		Method:     "cron",
		CronExpr:   "15 4 * * *",
		RemoteDir:  remoteDir,
		ScriptName: "db-batch.sh.sh",
	})
	if err != nil {
		t.Fatalf("RemoteDeployPreview(cron, db-batch.sh.sh) failed: %v", err)
	}
	if len(cronPrev.Files) != 2 ||
		cronPrev.Files[0].Path != wantScript ||
		cronPrev.Files[1].Path != "/opt/relaydock-automation/relaydock-db-batch.cron" {
		t.Fatalf("unexpected cron preview files: %+v", cronPrev.Files)
	}
	if !strings.Contains(cronPrev.Files[1].Content, "# BEGIN RELAYDOCK:db-batch\n") ||
		!strings.Contains(cronPrev.Files[1].Content, wantScript) {
		t.Fatalf("unexpected cron file content:\n%s", cronPrev.Files[1].Content)
	}

	// Verify RemoteDeployApply writes canonical paths for db-batch.sh.sh
	mockDep := newMockDeployer()
	svc.SetRemoteDeployer(mockDep)
	applyRes, err := svc.RemoteDeployApply(ctx, automation.RemoteDeployApplyParams{
		RemoteDeployPreviewParams: automation.RemoteDeployPreviewParams{
			BatchID:    batch.ID,
			HostID:     host.ID,
			Method:     "systemd_timer",
			CronExpr:   "0 2 * * *",
			RemoteDir:  remoteDir,
			ScriptName: "db-batch.sh.sh",
		},
		Confirmed: true,
	})
	if err != nil || !applyRes.Deployed {
		t.Fatalf("RemoteDeployApply(db-batch.sh.sh) failed: %+v err=%v", applyRes, err)
	}
	for _, wantPath := range []string{wantScript, wantService, wantTimer} {
		if _, ok := mockDep.files[wantPath]; !ok {
			t.Fatalf("expected mock deployer to write %q, got files=%v", wantPath, applyRes.FilesWritten)
		}
	}

	// Pure suffix inputs must be rejected with BAD_PARAMS after stripping
	for _, badName := range []string{".sh", ".SH", ".sh.sh"} {
		_, err := svc.RemoteDeployPreview(ctx, automation.RemoteDeployPreviewParams{
			BatchID:    batch.ID,
			HostID:     host.ID,
			Method:     "systemd_timer",
			CronExpr:   "0 2 * * *",
			RemoteDir:  remoteDir,
			ScriptName: badName,
		})
		var f *rpc.Fault
		if !errors.As(err, &f) || f.Code != "BAD_PARAMS" {
			t.Fatalf("expected BAD_PARAMS for scriptName=%q, got %v", badName, err)
		}
	}
}

func mustJSONStr(t *testing.T, v any) string {
	t.Helper()
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}
