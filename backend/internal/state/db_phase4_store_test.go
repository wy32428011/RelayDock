package state

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/zalando/go-keyring"

	"remoteinstaller.local/core/internal/rpc"
)

func intPtr(v int) *int { return &v }

func TestDbModelsCRUDAndOptimisticLocking(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	// Empty list returns non-nil empty slice.
	empty, err := s.ListDbModels(ctx)
	if err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty models slice, got %#v err=%v", empty, err)
	}

	// Verify all 3 supported model types can be saved.
	for _, mt := range []string{DbModelTypeConceptual, DbModelTypeLogical, DbModelTypePhysical} {
		if !ValidDbModelType(mt) {
			t.Fatalf("ValidDbModelType(%q) = false", mt)
		}
	}

	created, err := s.SaveDbModel(ctx, DbModel{
		Name:          "  订单领域模型  ",
		ModelType:     "PHYSICAL", // Normalized to lowercase
		TargetEngine:  "PostgreSQL",
		TargetVersion: "16.4",
		Description:   "核心交易域 ER 模型\n第二行说明",
		SchemaJSON:    `{"tables":[{"name":"orders","columns":[{"name":"id","type":"bigint"},{"name":"password_hash","type":"text"}]}],"relations":[]}`,
		DiagramJSON:   `{"notation":"crows_foot","nodes":[{"table":"orders","x":120,"y":80}]}`,
		VersionRev:    99, // Ignored on insert; new model always starts at versionRev=1.
	}, nil)
	if err != nil {
		t.Fatalf("SaveDbModel insert failed: %v", err)
	}
	if created.ID == "" || created.Name != "订单领域模型" || created.ModelType != DbModelTypePhysical ||
		created.TargetEngine != "postgresql" || created.VersionRev != 1 || created.CreatedAt == "" || created.UpdatedAt == "" {
		t.Fatalf("unexpected created DbModel: %+v", created)
	}

	// Verify camelCase JSON wire shape.
	rawJSON, err := json.Marshal(created)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(rawJSON, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{
		"id", "name", "modelType", "targetEngine", "targetVersion",
		"description", "schemaJson", "diagramJson", "versionRev", "createdAt", "updatedAt",
	} {
		if _, ok := decoded[key]; !ok {
			t.Fatalf("missing camelCase JSON key %q in %s", key, string(rawJSON))
		}
	}

	// Create conceptual & logical models with empty JSON defaulting to "{}".
	conceptual, err := s.SaveDbModel(ctx, DbModel{
		ID:        "model-conceptual-1",
		Name:      "概念模型",
		ModelType: DbModelTypeConceptual,
	}, intPtr(0))
	if err != nil {
		t.Fatal(err)
	}
	if conceptual.SchemaJSON != "{}" || conceptual.DiagramJSON != "{}" || conceptual.VersionRev != 1 {
		t.Fatalf("unexpected default conceptual model: %+v", conceptual)
	}
	if _, err := s.SaveDbModel(ctx, DbModel{
		ID:        "model-logical-1",
		Name:      "逻辑模型",
		ModelType: DbModelTypeLogical,
	}, nil); err != nil {
		t.Fatal(err)
	}

	// Update with matching expectedVersionRev=1 -> increments atomically to 2 and preserves CreatedAt.
	time.Sleep(2 * time.Millisecond)
	created.Name = "订单领域模型 v2"
	created.SchemaJSON = `{"tables":[{"name":"orders"},{"name":"order_items"}],"relations":[{"from":"order_items","to":"orders"}]}`
	rev2, err := s.SaveDbModel(ctx, created, intPtr(1))
	if err != nil {
		t.Fatalf("SaveDbModel expectedVersionRev=1 failed: %v", err)
	}
	if rev2.VersionRev != 2 || rev2.CreatedAt != created.CreatedAt || rev2.UpdatedAt == created.UpdatedAt {
		t.Fatalf("unexpected rev2 model: %+v (prev=%+v)", rev2, created)
	}

	// Stale expectedVersionRev=1 must fail with DB_MODEL_CONFLICT and leave stored row untouched.
	stale := rev2
	stale.Name = "会被拒绝的覆盖"
	_, err = s.SaveDbModel(ctx, stale, intPtr(1))
	assertFault(t, err, "DB_MODEL_CONFLICT")
	fetched, err := s.GetDbModel(ctx, created.ID)
	if err != nil || fetched.VersionRev != 2 || fetched.Name != "订单领域模型 v2" {
		t.Fatalf("stored model mutated after DB_MODEL_CONFLICT: %+v err=%v", fetched, err)
	}

	// Non-nil expectedVersionRev > 0 on a non-existent model ID returns DB_MODEL_CONFLICT.
	_, err = s.SaveDbModel(ctx, DbModel{
		ID:        "model-deleted-before-save",
		Name:      "幽灵更新",
		ModelType: DbModelTypeLogical,
	}, intPtr(3))
	assertFault(t, err, "DB_MODEL_CONFLICT")

	// Update with nil expectedVersionRev bypasses check and still atomically increments versionRev to 3.
	rev2.Name = "订单领域模型 v3"
	rev3, err := s.SaveDbModel(ctx, rev2, nil)
	if err != nil || rev3.VersionRev != 3 {
		t.Fatalf("SaveDbModel with nil expectedVersionRev failed: %+v err=%v", rev3, err)
	}

	// Concurrent optimistic-lock race: two goroutines save against expectedVersionRev=3;
	// exactly one must succeed (versionRev=4) and the other must receive DB_MODEL_CONFLICT.
	var wg sync.WaitGroup
	errs := make([]error, 2)
	results := make([]DbModel, 2)
	for i := range 2 {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			draft := rev3
			draft.Name = fmt.Sprintf("并发更新-%d", idx)
			results[idx], errs[idx] = s.SaveDbModel(ctx, draft, intPtr(3))
		}(i)
	}
	wg.Wait()
	succeededCount := 0
	conflictCount := 0
	for i := range 2 {
		if errs[i] == nil {
			succeededCount++
			if results[i].VersionRev != 4 {
				t.Fatalf("concurrent winner expected versionRev=4, got %d", results[i].VersionRev)
			}
		} else {
			var f *rpc.Fault
			if !errors.As(errs[i], &f) || f.Code != "DB_MODEL_CONFLICT" {
				t.Fatalf("concurrent loser expected DB_MODEL_CONFLICT, got %v", errs[i])
			}
			conflictCount++
		}
	}
	if succeededCount != 1 || conflictCount != 1 {
		t.Fatalf("expected 1 winner and 1 conflict, got winners=%d conflicts=%d", succeededCount, conflictCount)
	}

	// List returns all 3 models.
	listed, err := s.ListDbModels(ctx)
	if err != nil || len(listed) != 3 {
		t.Fatalf("expected 3 models, got %d err=%v", len(listed), err)
	}

	// Validation checks: invalid modelType, invalid schemaJson/diagramJson, non-object JSON.
	for _, bad := range []DbModel{
		{Name: "", ModelType: DbModelTypePhysical},
		{Name: "bad-type", ModelType: "relational"},
		{Name: "bad-type-empty", ModelType: ""},
		{Name: "bad-schema", ModelType: DbModelTypePhysical, SchemaJSON: "{broken"},
		{Name: "array-schema", ModelType: DbModelTypePhysical, SchemaJSON: `["not","an","object"]`},
		{Name: "trailing-schema", ModelType: DbModelTypePhysical, SchemaJSON: `{}{}`},
		{Name: "bad-diagram", ModelType: DbModelTypePhysical, DiagramJSON: "not-json"},
		{Name: "array-diagram", ModelType: DbModelTypePhysical, DiagramJSON: `[]`},
		{Name: "bad-engine", ModelType: DbModelTypePhysical, TargetEngine: "INVALID ENGINE!"},
	} {
		_, err := s.SaveDbModel(ctx, bad, nil)
		assertFault(t, err, "BAD_PARAMS")
	}

	// Delete returns true once, false on repeat, and Get returns DB_NOT_FOUND.
	deleted, err := s.DeleteDbModel(ctx, created.ID)
	if err != nil || !deleted {
		t.Fatalf("expected DeleteDbModel=true, got %v err=%v", deleted, err)
	}
	deletedAgain, err := s.DeleteDbModel(ctx, created.ID)
	if err != nil || deletedAgain {
		t.Fatalf("expected repeat DeleteDbModel=false, got %v err=%v", deletedAgain, err)
	}
	_, err = s.GetDbModel(ctx, created.ID)
	assertFault(t, err, "DB_NOT_FOUND")
}

func TestDbBiCRUDCascadeAndSecretGuard(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	// Empty lists return non-nil empty slices.
	if ws, err := s.ListDbBiWorkspaces(ctx); err != nil || ws == nil || len(ws) != 0 {
		t.Fatalf("expected empty workspaces slice, got %#v err=%v", ws, err)
	}
	if ds, err := s.ListDbBiDatasources(ctx, ""); err != nil || ds == nil || len(ds) != 0 {
		t.Fatalf("expected empty datasources slice, got %#v err=%v", ds, err)
	}
	if dbs, err := s.ListDbBiDashboards(ctx, ""); err != nil || dbs == nil || len(dbs) != 0 {
		t.Fatalf("expected empty dashboards slice, got %#v err=%v", dbs, err)
	}

	conn, err := s.SaveDbConnection(ctx, DbConnection{
		ID:            "conn-bi-1",
		Name:          "BI 分析库",
		Engine:        "postgresql",
		Host:          "192.0.2.60",
		Port:          5432,
		TransportMode: "direct",
	}, DbConnectionSecrets{})
	if err != nil {
		t.Fatal(err)
	}

	ws1, err := s.SaveDbBiWorkspace(ctx, DbBiWorkspace{
		Name:        "  经营分析工作区  ",
		Description: "日报与月报集合",
	})
	if err != nil {
		t.Fatal(err)
	}
	if ws1.ID == "" || ws1.Name != "经营分析工作区" || ws1.CreatedAt == "" {
		t.Fatalf("unexpected workspace ws1: %+v", ws1)
	}
	ws2, err := s.SaveDbBiWorkspace(ctx, DbBiWorkspace{
		Name: "运维监控工作区",
	})
	if err != nil {
		t.Fatal(err)
	}

	// Update workspace preserves CreatedAt.
	time.Sleep(2 * time.Millisecond)
	ws1Updated, err := s.SaveDbBiWorkspace(ctx, DbBiWorkspace{
		ID:          ws1.ID,
		Name:        "经营分析工作区 v2",
		Description: "更新后说明",
	})
	if err != nil || ws1Updated.CreatedAt != ws1.CreatedAt || ws1Updated.Name != "经营分析工作区 v2" {
		t.Fatalf("workspace update failed: %+v err=%v", ws1Updated, err)
	}
	if gotWs, err := s.GetDbBiWorkspace(ctx, ws1.ID); err != nil || gotWs != ws1Updated {
		t.Fatalf("GetDbBiWorkspace mismatch: %+v err=%v", gotWs, err)
	}

	// Datasources: all 3 source types + legitimate fields containing column name "password_hash".
	dsQuery, err := s.SaveDbBiDatasource(ctx, DbBiDatasource{
		WorkspaceID:   ws1.ID,
		Name:          "订单聚合查询",
		SourceType:    "DB_QUERY",
		ConnectionID:  conn.ID,
		QuerySpecJSON: `{"database":"sales","sql":"SELECT region, COUNT(*) AS cnt FROM orders WHERE status = 'paid' AND password_hash IS NOT NULL GROUP BY region","limit":500}`,
		FieldsJSON:    `[{"name":"region","type":"string","role":"dimension"},{"name":"cnt","type":"number","role":"measure"}]`,
	})
	if err != nil {
		t.Fatalf("SaveDbBiDatasource db_query failed: %v", err)
	}
	if dsQuery.SourceType != DbBiSourceTypeQuery || dsQuery.ConnectionID != conn.ID {
		t.Fatalf("unexpected dsQuery: %+v", dsQuery)
	}

	dsTable, err := s.SaveDbBiDatasource(ctx, DbBiDatasource{
		WorkspaceID:  ws1.ID,
		Name:         "用户明细表",
		SourceType:   DbBiSourceTypeTable,
		ConnectionID: conn.ID,
	})
	if err != nil || dsTable.QuerySpecJSON != "{}" || dsTable.FieldsJSON != "[]" {
		t.Fatalf("unexpected dsTable: %+v err=%v", dsTable, err)
	}

	dsFile, err := s.SaveDbBiDatasource(ctx, DbBiDatasource{
		WorkspaceID:   ws2.ID,
		Name:          "本地预算表",
		SourceType:    DbBiSourceTypeLocalFile,
		QuerySpecJSON: `{"filePath":"/data/budget.csv","delimiter":","}`,
		FieldsJSON:    `[{"name":"month","type":"string"},{"name":"budget","type":"number"}]`,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Verify camelCase JSON tags on DbBiDatasource.
	dsWire, err := json.Marshal(dsQuery)
	if err != nil {
		t.Fatal(err)
	}
	var dsMap map[string]any
	if err := json.Unmarshal(dsWire, &dsMap); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "workspaceId", "name", "sourceType", "connectionId", "querySpecJson", "fieldsJson", "createdAt", "updatedAt"} {
		if _, ok := dsMap[key]; !ok {
			t.Fatalf("missing camelCase key %q in DbBiDatasource JSON: %s", key, string(dsWire))
		}
	}

	// Secret guard on BOTH querySpecJson and fieldsJson!
	for i, bad := range []DbBiDatasource{
		{WorkspaceID: ws1.ID, Name: "bad-key", SourceType: DbBiSourceTypeQuery, QuerySpecJSON: `{"password":"synthetic-secret-1"}`},
		{WorkspaceID: ws1.ID, Name: "bad-token", SourceType: DbBiSourceTypeQuery, QuerySpecJSON: `{"nested":{"accessToken":"tok-123"}}`},
		{WorkspaceID: ws1.ID, Name: "bad-dsn", SourceType: DbBiSourceTypeQuery, QuerySpecJSON: `{"sql":"-- postgres://admin:secret@127.0.0.1:5432/prod"}`},
		{WorkspaceID: ws1.ID, Name: "bad-pem", SourceType: DbBiSourceTypeLocalFile, QuerySpecJSON: `{"note":"-----BEGIN RSA PRIVATE KEY-----\nabc"}`},
		{WorkspaceID: ws1.ID, Name: "bad-fields-key", SourceType: DbBiSourceTypeQuery, FieldsJSON: `[{"name":"x","apiKey":"synthetic-key"}]`},
		{WorkspaceID: ws1.ID, Name: "bad-fields-uri", SourceType: DbBiSourceTypeQuery, FieldsJSON: `[{"name":"x","sample":"mysql://root:pass@127.0.0.1:3306/db"}]`},
		{WorkspaceID: ws1.ID, Name: "bad-fields-type", SourceType: DbBiSourceTypeQuery, FieldsJSON: `{"not":"an-array"}`},
		{WorkspaceID: ws1.ID, Name: "bad-spec-type", SourceType: DbBiSourceTypeQuery, QuerySpecJSON: `["not","an","object"]`},
		{WorkspaceID: ws1.ID, Name: "bad-source-type", SourceType: "http_api"},
	} {
		_, err := s.SaveDbBiDatasource(ctx, bad)
		if err == nil {
			t.Fatalf("datasource secret/validation case %d unexpectedly succeeded", i)
		}
		assertFault(t, err, "BAD_PARAMS")
	}

	// Non-existent workspace or connection returns DB_NOT_FOUND.
	_, err = s.SaveDbBiDatasource(ctx, DbBiDatasource{WorkspaceID: "missing-ws", Name: "x", SourceType: DbBiSourceTypeLocalFile})
	assertFault(t, err, "DB_NOT_FOUND")
	_, err = s.SaveDbBiDatasource(ctx, DbBiDatasource{WorkspaceID: ws1.ID, Name: "x", SourceType: DbBiSourceTypeQuery, ConnectionID: "missing-conn"})
	assertFault(t, err, "DB_NOT_FOUND")

	// Deleting DbConnection clears connection_id via ON DELETE SET NULL on datasources.
	if err := s.DeleteDbConnection(ctx, conn.ID); err != nil {
		t.Fatal(err)
	}
	gotDsAfterConnDel, err := s.GetDbBiDatasource(ctx, dsQuery.ID)
	if err != nil || gotDsAfterConnDel.ConnectionID != "" {
		t.Fatalf("expected datasource connectionId cleared after connection delete, got %+v err=%v", gotDsAfterConnDel, err)
	}

	// Dashboards: supports object or array layoutJson, array chartsJson/filtersJson.
	dash1, err := s.SaveDbBiDashboard(ctx, DbBiDashboard{
		WorkspaceID: ws1.ID,
		Name:        "核心 KPI 看板",
		LayoutJSON:  `{"cols":12,"items":[{"chartId":"c1","x":0,"y":0,"w":6,"h":4}]}`,
		ChartsJSON:  `[{"id":"c1","type":"bar","datasourceId":"` + dsQuery.ID + `"}]`,
		FiltersJSON: `[{"field":"region","op":"eq","value":"华东"}]`,
	})
	if err != nil {
		t.Fatal(err)
	}
	dash2, err := s.SaveDbBiDashboard(ctx, DbBiDashboard{
		WorkspaceID: ws2.ID,
		Name:        "容量趋势看板",
		LayoutJSON:  `[{"chartId":"c2","x":0,"y":0,"w":12,"h":6}]`, // Array layout is also valid
	})
	if err != nil || dash2.ChartsJSON != "[]" || dash2.FiltersJSON != "[]" {
		t.Fatalf("unexpected dash2: %+v err=%v", dash2, err)
	}

	// Filter datasources and dashboards by workspaceId.
	if list, err := s.ListDbBiDatasources(ctx, ws1.ID); err != nil || len(list) != 2 {
		t.Fatalf("expected 2 datasources in ws1, got %d err=%v", len(list), err)
	}
	if list, err := s.ListDbBiDashboards(ctx, ws1.ID); err != nil || len(list) != 1 || list[0].ID != dash1.ID {
		t.Fatalf("expected 1 dashboard in ws1, got %+v err=%v", list, err)
	}
	if gotDash, err := s.GetDbBiDashboard(ctx, dash1.ID); err != nil || gotDash != dash1 {
		t.Fatalf("GetDbBiDashboard mismatch: %+v err=%v", gotDash, err)
	}

	// Delete ws1 -> cascades deletion to dsQuery, dsTable, and dash1; ws2's dsFile & dash2 survive!
	deleted, err := s.DeleteDbBiWorkspace(ctx, ws1.ID)
	if err != nil || !deleted {
		t.Fatalf("expected DeleteDbBiWorkspace=true, got %v err=%v", deleted, err)
	}
	_, err = s.GetDbBiWorkspace(ctx, ws1.ID)
	assertFault(t, err, "DB_NOT_FOUND")
	_, err = s.GetDbBiDatasource(ctx, dsQuery.ID)
	assertFault(t, err, "DB_NOT_FOUND")
	_, err = s.GetDbBiDatasource(ctx, dsTable.ID)
	assertFault(t, err, "DB_NOT_FOUND")
	_, err = s.GetDbBiDashboard(ctx, dash1.ID)
	assertFault(t, err, "DB_NOT_FOUND")

	remDs, err := s.ListDbBiDatasources(ctx, "")
	if err != nil || len(remDs) != 1 || remDs[0].ID != dsFile.ID {
		t.Fatalf("expected only ws2 datasource remaining, got %+v err=%v", remDs, err)
	}
	remDash, err := s.ListDbBiDashboards(ctx, "")
	if err != nil || len(remDash) != 1 || remDash[0].ID != dash2.ID {
		t.Fatalf("expected only ws2 dashboard remaining, got %+v err=%v", remDash, err)
	}

	// Explicit delete of remaining datasource and dashboard.
	if ok, err := s.DeleteDbBiDatasource(ctx, dsFile.ID); err != nil || !ok {
		t.Fatalf("DeleteDbBiDatasource failed: %v %v", ok, err)
	}
	if ok, err := s.DeleteDbBiDashboard(ctx, dash2.ID); err != nil || !ok {
		t.Fatalf("DeleteDbBiDashboard failed: %v %v", ok, err)
	}
}

func TestDbAutomationBatchesSecretsGCAndNotifyGuard(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	// Empty list returns non-nil empty slice.
	if empty, err := s.ListDbAutomationBatches(ctx); err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty batches slice, got %#v err=%v", empty, err)
	}

	alertSecret1 := "SYNTHETIC-WEBHOOK-SECRET-11a2"
	ref1, err := s.StageSecret(alertSecret1)
	if err != nil {
		t.Fatal(err)
	}

	cleanNotify := `{"desktop":true,"smtpHost":"smtp.example.com","smtpPort":587,"smtpUser":"alerts@example.com","smtpTo":["dba@example.com"],"smtpTls":true,"webhookType":"dingtalk","webhookUrl":"https://oapi.dingtalk.com/robot/send","onSuccess":false,"onFailure":true}`
	steps := `[{"id":"step-1","kind":"profile","profileId":"prof-1","name":"夜间备份"},{"id":"step-2","kind":"saved_query","savedQueryId":"sq-1","name":"健康校验"}]`

	batch, err := s.SaveDbAutomationBatch(ctx, DbAutomationBatch{
		ID:          "batch-nightly-1",
		Name:        "  夜间运维批处理  ",
		Description: "备份 + 巡检",
		StepsJSON:   steps,
		OnError:     "STOP",
		NotifyJSON:  cleanNotify,
	}, SecretPatch{Mode: SecretReplace, Ref: ref1})
	if err != nil {
		t.Fatalf("SaveDbAutomationBatch failed: %v", err)
	}
	if !batch.HasNotifySecret || batch.NotifySecretRef != ref1 || batch.OnError != DbAutomationOnErrorStop {
		t.Fatalf("unexpected saved batch: %+v", batch)
	}

	// Verify secret_refs entry exists and no plaintext secret is in SQLite or JSON wire output.
	var boundOwner, boundSlot string
	if err := s.DB.QueryRowContext(ctx, `SELECT owner_kind, slot FROM secret_refs WHERE ref=?`, ref1).Scan(&boundOwner, &boundSlot); err != nil {
		t.Fatalf("notify_secret_ref missing from secret_refs: %v", err)
	}
	if boundOwner != SecretOwnerDbAutomationBatch || boundSlot != SecretSlotNotifySecret {
		t.Fatalf("unexpected secret_refs owner/slot: %q / %q", boundOwner, boundSlot)
	}
	assertNoSecrets(t, s, alertSecret1)

	wire, err := json.Marshal(batch)
	if err != nil {
		t.Fatal(err)
	}
	for _, forbidden := range []string{alertSecret1, ref1, "notifySecretRef"} {
		if bytes.Contains(wire, []byte(forbidden)) {
			t.Fatalf("secret or internal ref leaked into DbAutomationBatch JSON: %s in %s", forbidden, string(wire))
		}
	}
	var decoded map[string]any
	if err := json.Unmarshal(wire, &decoded); err != nil {
		t.Fatal(err)
	}
	if decoded["hasNotifySecret"] != true {
		t.Fatalf("expected hasNotifySecret=true in JSON: %s", string(wire))
	}

	// Critical GC safety test: force ref1 into vault_gc, clear grace window, run CollectSecrets ->
	// active notify_secret_ref MUST NOT be deleted because secret_refs protects it!
	s.DiscardStagedSecret(ref1)
	if _, err := s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, ref1); err != nil {
		t.Fatal(err)
	}
	s.CollectSecrets(ctx)
	gotSecret, err := s.ReadSecret(ref1)
	if err != nil || gotSecret != alertSecret1 {
		t.Fatalf("CollectSecrets mistakenly deleted active notify_secret_ref: got=%q err=%v", gotSecret, err)
	}

	// Update with SecretKeep preserves existing notify_secret_ref.
	batch.Description = "更新后的描述"
	batch.NotifySecretRef = "00000000000000000000000000000000" // Caller attempt to forge ref must be ignored!
	kept, err := s.SaveDbAutomationBatch(ctx, batch, SecretPatch{Mode: SecretKeep})
	if err != nil || !kept.HasNotifySecret || kept.NotifySecretRef != ref1 {
		t.Fatalf("SecretKeep failed to preserve notify_secret_ref: %+v err=%v", kept, err)
	}

	// Replace with a new secret -> old ref1 is immediately reclaimed by GC, new ref2 is readable.
	alertSecret2 := "SYNTHETIC-WEBHOOK-SECRET-22b3"
	ref2, err := s.StageSecret(alertSecret2)
	if err != nil {
		t.Fatal(err)
	}
	replaced, err := s.SaveDbAutomationBatch(ctx, kept, SecretPatch{Mode: SecretReplace, Ref: ref2})
	if err != nil || !replaced.HasNotifySecret || replaced.NotifySecretRef != ref2 {
		t.Fatalf("SecretReplace failed: %+v err=%v", replaced, err)
	}
	if _, err := vault.Get(s.service, ref1); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("old replaced notify secret ref1 was not GC'd: %v", err)
	}
	if val, err := s.ReadSecret(ref2); err != nil || val != alertSecret2 {
		t.Fatalf("new notify secret ref2 unreadable: %q %v", val, err)
	}

	// Clear secret with SecretClear -> ref2 reclaimed, HasNotifySecret=false.
	cleared, err := s.SaveDbAutomationBatch(ctx, replaced, SecretPatch{Mode: SecretClear})
	if err != nil || cleared.HasNotifySecret || cleared.NotifySecretRef != "" {
		t.Fatalf("SecretClear failed: %+v err=%v", cleared, err)
	}
	if _, err := vault.Get(s.service, ref2); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("cleared notify secret ref2 survived GC: %v", err)
	}

	// Re-bind ref3, attach a schedule & run, then delete batch ->
	// secret is reclaimed, schedule is cascade-deleted, run history survives with empty scheduleId.
	alertSecret3 := "SYNTHETIC-WEBHOOK-SECRET-33c4"
	ref3, err := s.StageSecret(alertSecret3)
	if err != nil {
		t.Fatal(err)
	}
	rebound, err := s.SaveDbAutomationBatch(ctx, cleared, SecretPatch{Mode: SecretReplace, Ref: ref3})
	if err != nil || !rebound.HasNotifySecret {
		t.Fatalf("re-bind notify secret failed: %+v err=%v", rebound, err)
	}
	sched, err := s.SaveDbAutomationSchedule(ctx, DbAutomationSchedule{
		BatchID:  rebound.ID,
		Name:     "每日凌晨执行",
		CronExpr: "0 2 * * *",
		Timezone: "Asia/Shanghai",
		Enabled:  true,
	})
	if err != nil {
		t.Fatal(err)
	}
	run, err := s.CreateDbAutomationRun(ctx, DbAutomationRun{
		ScheduleID:  sched.ID,
		BatchID:     rebound.ID,
		TriggerType: DbAutomationTriggerSchedule,
		State:       DbAutomationRunStateSucceeded,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Also verify ListDbAutomationBatches and GetDbAutomationBatch return HasNotifySecret=true.
	allBatches, err := s.ListDbAutomationBatches(ctx)
	if err != nil || len(allBatches) != 1 || !allBatches[0].HasNotifySecret {
		t.Fatalf("ListDbAutomationBatches mismatch: %+v err=%v", allBatches, err)
	}
	gotBatch, err := s.GetDbAutomationBatch(ctx, rebound.ID)
	if err != nil || !gotBatch.HasNotifySecret || gotBatch.NotifySecretRef != ref3 {
		t.Fatalf("GetDbAutomationBatch mismatch: %+v err=%v", gotBatch, err)
	}

	deleted, err := s.DeleteDbAutomationBatch(ctx, rebound.ID)
	if err != nil || !deleted {
		t.Fatalf("DeleteDbAutomationBatch failed: %v %v", deleted, err)
	}
	if _, err := vault.Get(s.service, ref3); !errors.Is(err, keyring.ErrNotFound) {
		t.Fatalf("deleted batch notify secret ref3 survived GC: %v", err)
	}
	if countRows(t, s.DB, "secret_refs") != 0 {
		t.Fatalf("expected 0 secret_refs after batch delete, got %d", countRows(t, s.DB, "secret_refs"))
	}
	_, err = s.GetDbAutomationSchedule(ctx, sched.ID)
	assertFault(t, err, "DB_NOT_FOUND")
	gotRun, err := s.GetDbAutomationRun(ctx, run.ID)
	if err != nil || gotRun.ScheduleID != "" {
		t.Fatalf("expected run preserved with cleared scheduleId, got %+v err=%v", gotRun, err)
	}

	// Session-only notify secret works in-memory and is cleared on delete.
	sessVal := "SYNTHETIC-SESSION-NOTIFY-44d5"
	sessRef := s.StoreSessionSecret(SecretOwnerDbAutomationBatch, "batch-sess", SecretSlotNotifySecret, sessVal)
	sessBatch, err := s.SaveDbAutomationBatch(ctx, DbAutomationBatch{
		ID:         "batch-sess",
		Name:       "会话告警批处理",
		NotifyJSON: `{"desktop":true,"webhookType":"generic","webhookUrl":"https://alerts.example.com/notify?channel=ops&env=prod"}`,
	}, SecretPatch{Mode: SecretReplace, Ref: sessRef})
	if err != nil || !sessBatch.HasNotifySecret {
		t.Fatalf("session notify secret save failed: %+v err=%v", sessBatch, err)
	}
	assertNoSecrets(t, s, sessVal)
	if _, err := s.DeleteDbAutomationBatch(ctx, sessBatch.ID); err != nil {
		t.Fatal(err)
	}
	if _, ok := s.ReadSessionSecret(sessRef); ok {
		t.Fatal("session notify secret was not cleared on batch delete")
	}

	// Legitimate webhook base URLs (without embedded tokens) and boolean hasNotifySecret flag must be accepted.
	for i, validNotify := range []string{
		`{}`,
		`{"desktop":true,"onSuccess":true,"onFailure":true,"hasNotifySecret":true}`,
		`{"webhookType":"wecom","webhookUrl":"https://qyapi.weixin.qq.com/cgi-bin/webhook/send"}`,
		`{"webhookType":"dingtalk","webhookUrl":"https://oapi.dingtalk.com/robot/send"}`,
		`{"webhookType":"feishu","webhookUrl":"https://open.feishu.cn/open-apis/bot/v2/hook"}`,
		`{"webhookType":"generic","webhookUrl":"https://alerts.example.com/hooks/db?channel=dba&severity=high"}`,
	} {
		b, err := s.SaveDbAutomationBatch(ctx, DbAutomationBatch{
			Name:       fmt.Sprintf("valid-notify-%d", i),
			NotifyJSON: validNotify,
		}, SecretPatch{})
		if err != nil {
			t.Fatalf("valid notify case %d (%s) rejected: %v", i, validNotify, err)
		}
		_, _ = s.DeleteDbAutomationBatch(ctx, b.ID)
	}

	// notifyJson MUST reject plaintext password/secret keys, non-boolean hasNotifySecret, password URIs, and webhook token patterns.
	forbiddenNotifies := []string{
		`{"hasNotifySecret":"synthetic-secret-in-flag"}`,
		`{"hasNotifySecret":{"nested":"secret"}}`,
		`{"password":"synthetic-smtp-pass"}`,
		`{"smtpPassword":"synthetic-smtp-pass"}`,
		`{"smtpPass":"synthetic-smtp-pass"}`,
		`{"notifySecret":"synthetic-secret"}`,
		`{"webhookSecret":"synthetic-secret"}`,
		`{"webhookToken":"synthetic-token"}`,
		`{"webhookKey":"synthetic-key"}`,
		`{"wecomKey":"synthetic-key"}`,
		`{"botKey":"synthetic-key"}`,
		`{"sign":"synthetic-sign"}`,
		`{"signature":"synthetic-signature"}`,
		`{"signKey":"synthetic-sign-key"}`,
		`{"token":"synthetic-token"}`,
		`{"apiKey":"synthetic-key"}`,
		`{"headers":{"Authorization":"Bearer synthetic-token"}}`,
		`{"\u0070assword":"unicode-escaped-secret"}`,
		`{"smtpHost":"smtp://alerts:syntheticPass@mail.example.com:587"}`,
		`{"webhookUrl":"https://user:pass@alerts.example.com/hook"}`,
		`{"webhookUrl":"https://oapi.dingtalk.com/robot/send?access_token=abcdef1234567890"}`,
		`{"webhookUrl":"https://oapi.dingtalk.com/robot/send?timestamp=1700000000&sign=abc%2Bdef123"}`,
		`{"webhookUrl":"https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=693a91f6-7xxx-4bc4-97a0-0ec2sifa5aaa"}`,
		`{"webhookUrl":"https://open.feishu.cn/open-apis/bot/v2/hook/12345678-abcd-efgh-ijkl-1234567890ab"}`,
		`{"webhookUrl":"https://open.larksuite.com/open-apis/bot/v2/hook/12345678-abcd-efgh-ijkl-1234567890ab"}`,
		`{"webhookUrl":"https://hooks.` + `slack.com/services/` + `T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX"}`,
		`{"webhookUrl":"https://discord.` + `com/api/webhooks/` + `123456789012345678/abcdef1234567890"}`,
		`{"webhookUrl":"https://api.` + `telegram.org/bot` + `123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11/sendMessage"}`,
		`{"webhookUrl":"https://alerts.example.com/hook?token=synthetic-token-123"}`,
		`{"webhookUrl":"https://alerts.example.com/hook?secret=synthetic-secret-123"}`,
		`{"webhookUrl":"https://alerts.example.com/hook?api_key=synthetic-api-key-123"}`,
		`{"webhookUrl":"https://alerts.example.com/hook?%61ccess_token=encoded-secret"}`,
		`{"webhookUrl":"https://alerts.example.com/hook#access_token=frag-secret"}`,
		`{"note":"SEC0123456789abcdef0123456789abcdef0123456789abcdef"}`,
		`{"note":"Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"}`,
	}
	for i, badNotify := range forbiddenNotifies {
		_, err := s.SaveDbAutomationBatch(ctx, DbAutomationBatch{
			Name:       "bad-notify",
			NotifyJSON: badNotify,
		}, SecretPatch{})
		if err == nil {
			t.Fatalf("forbidden notify case %d (%s) was NOT rejected", i, badNotify)
		}
		assertFault(t, err, "BAD_PARAMS")
	}
}

func TestDbAutomationSchedulesCRUDToggleAndRunMeta(t *testing.T) {
	s, _ := testStore(t)
	ctx := t.Context()

	if empty, err := s.ListDbAutomationSchedules(ctx, ""); err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty schedules slice, got %#v err=%v", empty, err)
	}

	b1, err := s.SaveDbAutomationBatch(ctx, DbAutomationBatch{Name: "批处理 A"}, SecretPatch{})
	if err != nil {
		t.Fatal(err)
	}
	b2, err := s.SaveDbAutomationBatch(ctx, DbAutomationBatch{Name: "批处理 B"}, SecretPatch{})
	if err != nil {
		t.Fatal(err)
	}

	// Missing batch returns DB_NOT_FOUND.
	_, err = s.SaveDbAutomationSchedule(ctx, DbAutomationSchedule{
		BatchID:  "batch-missing",
		Name:     "孤儿计划",
		CronExpr: "0 9 * * *",
	})
	assertFault(t, err, "DB_NOT_FOUND")

	s1, err := s.SaveDbAutomationSchedule(ctx, DbAutomationSchedule{
		BatchID:   b1.ID,
		Name:      "  工作日早九点  ",
		CronExpr:  "0 9 * * 1-5",
		Timezone:  "Asia/Shanghai",
		Enabled:   true,
		NextRunAt: "2026-12-17T01:00:00Z",
	})
	if err != nil {
		t.Fatal(err)
	}
	if s1.ID == "" || s1.Name != "工作日早九点" || !s1.Enabled || s1.NextRunAt != "2026-12-17T01:00:00Z" {
		t.Fatalf("unexpected saved schedule s1: %+v", s1)
	}

	// Verify camelCase JSON tags on DbAutomationSchedule.
	wire, err := json.Marshal(s1)
	if err != nil {
		t.Fatal(err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(wire, &decoded); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "batchId", "name", "cronExpr", "timezone", "enabled", "nextRunAt", "createdAt", "updatedAt"} {
		if _, ok := decoded[key]; !ok {
			t.Fatalf("missing camelCase key %q in DbAutomationSchedule JSON: %s", key, string(wire))
		}
	}

	s2, err := s.SaveDbAutomationSchedule(ctx, DbAutomationSchedule{
		BatchID:  b2.ID,
		Name:     "每小时检查",
		CronExpr: "0 * * * *",
		Enabled:  false,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Filter by batchID.
	if list, err := s.ListDbAutomationSchedules(ctx, ""); err != nil || len(list) != 2 {
		t.Fatalf("expected 2 schedules total, got %d err=%v", len(list), err)
	}
	if list, err := s.ListDbAutomationSchedules(ctx, b1.ID); err != nil || len(list) != 1 || list[0].ID != s1.ID {
		t.Fatalf("expected 1 schedule for b1, got %+v err=%v", list, err)
	}

	// Toggle schedule off -> clears nextRunAt, then back on -> sets new nextRunAt.
	toggledOff, err := s.ToggleDbAutomationSchedule(ctx, s1.ID, false, "")
	if err != nil || toggledOff.Enabled || toggledOff.NextRunAt != "" {
		t.Fatalf("ToggleDbAutomationSchedule off failed: %+v err=%v", toggledOff, err)
	}
	toggledOn, err := s.ToggleDbAutomationSchedule(ctx, s1.ID, true, "2026-12-18T01:00:00Z")
	if err != nil || !toggledOn.Enabled || toggledOn.NextRunAt != "2026-12-18T01:00:00Z" {
		t.Fatalf("ToggleDbAutomationSchedule on failed: %+v err=%v", toggledOn, err)
	}
	_, err = s.ToggleDbAutomationSchedule(ctx, "sched-missing", true, "")
	assertFault(t, err, "DB_NOT_FOUND")

	// Update run metadata (all 3 fields, then partial update preserving lastRunAt/lastStatus).
	meta1, err := s.UpdateDbAutomationScheduleRunMeta(ctx, s1.ID, "2026-12-17T01:00:05Z", "2026-12-18T01:00:00Z", "succeeded")
	if err != nil || meta1.LastRunAt != "2026-12-17T01:00:05Z" || meta1.NextRunAt != "2026-12-18T01:00:00Z" || meta1.LastStatus != "succeeded" {
		t.Fatalf("UpdateDbAutomationScheduleRunMeta failed: %+v err=%v", meta1, err)
	}
	meta2, err := s.UpdateDbAutomationScheduleRunMeta(ctx, s1.ID, "", "2026-12-21T01:00:00Z", "")
	if err != nil || meta2.LastRunAt != "2026-12-17T01:00:05Z" || meta2.LastStatus != "succeeded" || meta2.NextRunAt != "2026-12-21T01:00:00Z" {
		t.Fatalf("partial UpdateDbAutomationScheduleRunMeta failed: %+v err=%v", meta2, err)
	}
	_, err = s.UpdateDbAutomationScheduleRunMeta(ctx, "sched-missing", "", "", "")
	assertFault(t, err, "DB_NOT_FOUND")

	// Re-saving schedule without lastRunAt/lastStatus preserves prior run metadata & CreatedAt.
	resaved, err := s.SaveDbAutomationSchedule(ctx, DbAutomationSchedule{
		ID:        s1.ID,
		BatchID:   b1.ID,
		Name:      "工作日早九点（已改名）",
		CronExpr:  "0 9 * * 1-5",
		Timezone:  "Asia/Shanghai",
		Enabled:   true,
		NextRunAt: "2026-12-22T01:00:00Z",
	})
	if err != nil || resaved.CreatedAt != s1.CreatedAt || resaved.LastRunAt != "2026-12-17T01:00:05Z" || resaved.LastStatus != "succeeded" {
		t.Fatalf("resave schedule lost metadata: %+v err=%v", resaved, err)
	}

	// Delete s2 returns true once, false on repeat.
	if ok, err := s.DeleteDbAutomationSchedule(ctx, s2.ID); err != nil || !ok {
		t.Fatalf("DeleteDbAutomationSchedule failed: %v %v", ok, err)
	}
	if ok, err := s.DeleteDbAutomationSchedule(ctx, s2.ID); err != nil || ok {
		t.Fatalf("repeat DeleteDbAutomationSchedule expected false: %v %v", ok, err)
	}
}

func TestDbAutomationRunsRetentionAndRestartInterrupt(t *testing.T) {
	s, vault := testStore(t)
	ctx := t.Context()

	if empty, err := s.ListDbAutomationRuns(ctx, "", "", 0); err != nil || empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty runs slice, got %#v err=%v", empty, err)
	}

	b, err := s.SaveDbAutomationBatch(ctx, DbAutomationBatch{Name: "滚动裁剪批处理"}, SecretPatch{})
	if err != nil {
		t.Fatal(err)
	}
	sched, err := s.SaveDbAutomationSchedule(ctx, DbAutomationSchedule{
		BatchID:  b.ID,
		Name:     "高频测试计划",
		CronExpr: "*/15 * * * *",
		Enabled:  true,
	})
	if err != nil {
		t.Fatal(err)
	}

	// Insert MaxDbAutomationRuns + 15 (215) runs and verify rolling retention keeps exact newest 200.
	base := time.Date(2026, 12, 15, 0, 0, 0, 0, time.UTC)
	total := MaxDbAutomationRuns + 15
	for i := range total {
		trig := DbAutomationTriggerManual
		schedID := ""
		if i%2 == 0 {
			trig = DbAutomationTriggerSchedule
			schedID = sched.ID
		}
		_, err := s.CreateDbAutomationRun(ctx, DbAutomationRun{
			ID:              fmt.Sprintf("run-%03d", i),
			ScheduleID:      schedID,
			BatchID:         b.ID,
			TriggerType:     trig,
			State:           DbAutomationRunStateSucceeded,
			StepResultsJSON: fmt.Sprintf(`[{"stepIndex":0,"status":"succeeded","seq":%d}]`, i),
			StartedAt:       base.Add(time.Duration(i) * time.Second).Format(time.RFC3339Nano),
			EndedAt:         base.Add(time.Duration(i)*time.Second + 500*time.Millisecond).Format(time.RFC3339Nano),
		})
		if err != nil {
			t.Fatalf("CreateDbAutomationRun %d failed: %v", i, err)
		}
	}

	if n := countRows(t, s.DB, "db_automation_runs"); n != MaxDbAutomationRuns {
		t.Fatalf("expected %d retained automation runs, got %d", MaxDbAutomationRuns, n)
	}
	runs, err := s.ListDbAutomationRuns(ctx, "", b.ID, MaxDbAutomationRuns)
	if err != nil || len(runs) != MaxDbAutomationRuns {
		t.Fatalf("expected %d listed runs, got %d err=%v", MaxDbAutomationRuns, len(runs), err)
	}
	if runs[0].ID != fmt.Sprintf("run-%03d", total-1) {
		t.Fatalf("newest run mismatch: got %s want run-%03d", runs[0].ID, total-1)
	}
	if runs[len(runs)-1].ID != "run-015" {
		t.Fatalf("oldest retained run mismatch: got %s want run-015", runs[len(runs)-1].ID)
	}

	// Filter by scheduleId + limit.
	schedRuns, err := s.ListDbAutomationRuns(ctx, sched.ID, "", 10)
	if err != nil || len(schedRuns) != 10 {
		t.Fatalf("expected 10 schedule runs, got %d err=%v", len(schedRuns), err)
	}
	for _, r := range schedRuns {
		if r.ScheduleID != sched.ID {
			t.Fatalf("unexpected scheduleId %q in filtered runs", r.ScheduleID)
		}
	}

	// UpdateDbAutomationRun: update state & stepResultsJson, then update state preserving stepResultsJson.
	activeRun, err := s.CreateDbAutomationRun(ctx, DbAutomationRun{
		ID:          "run-update-target",
		BatchID:     b.ID,
		TriggerType: DbAutomationTriggerManual,
		State:       DbAutomationRunStateRunning,
		StartedAt:   base.Add(10 * time.Minute).Format(time.RFC3339Nano),
	})
	if err != nil || activeRun.StepResultsJSON != "[]" || activeRun.EndedAt != "" {
		t.Fatalf("unexpected created active run: %+v err=%v", activeRun, err)
	}
	mid, err := s.UpdateDbAutomationRun(ctx, activeRun.ID, DbAutomationRunStateRunning, `[{"stepId":"s1","status":"succeeded"}]`, "")
	if err != nil || mid.StepResultsJSON != `[{"stepId":"s1","status":"succeeded"}]` || mid.EndedAt != "" {
		t.Fatalf("mid UpdateDbAutomationRun failed: %+v err=%v", mid, err)
	}
	done, err := s.UpdateDbAutomationRun(ctx, activeRun.ID, DbAutomationRunStateFailed, "", "")
	if err != nil || done.State != DbAutomationRunStateFailed || done.StepResultsJSON != `[{"stepId":"s1","status":"succeeded"}]` || done.EndedAt == "" {
		t.Fatalf("terminal UpdateDbAutomationRun failed: %+v err=%v", done, err)
	}

	// Verify camelCase JSON wire shape on DbAutomationRun.
	runWire, err := json.Marshal(done)
	if err != nil {
		t.Fatal(err)
	}
	var runMap map[string]any
	if err := json.Unmarshal(runWire, &runMap); err != nil {
		t.Fatal(err)
	}
	for _, key := range []string{"id", "batchId", "triggerType", "state", "stepResultsJson", "startedAt", "endedAt"} {
		if _, ok := runMap[key]; !ok {
			t.Fatalf("missing camelCase key %q in DbAutomationRun JSON: %s", key, string(runWire))
		}
	}

	// Startup interrupt recovery: leave running + queued runs before simulated core restart.
	rRunning, err := s.CreateDbAutomationRun(ctx, DbAutomationRun{
		ID:          "run-inflight-running",
		ScheduleID:  sched.ID,
		BatchID:     b.ID,
		TriggerType: DbAutomationTriggerSchedule,
		State:       DbAutomationRunStateRunning,
		StartedAt:   base.Add(20 * time.Minute).Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}
	rQueued, err := s.CreateDbAutomationRun(ctx, DbAutomationRun{
		ID:          "run-inflight-queued",
		BatchID:     b.ID,
		TriggerType: DbAutomationTriggerManual,
		State:       DbAutomationRunStateQueued,
		StartedAt:   base.Add(21 * time.Minute).Format(time.RFC3339Nano),
	})
	if err != nil {
		t.Fatal(err)
	}

	dir := s.Dir
	if err := s.Close(); err != nil {
		t.Fatal(err)
	}
	s = reopen(t, dir, vault)

	gotRunning, err := s.GetDbAutomationRun(ctx, rRunning.ID)
	if err != nil || gotRunning.State != DbAutomationRunStateInterrupted || gotRunning.EndedAt == "" {
		t.Fatalf("expected running automation run interrupted on Open(): %+v err=%v", gotRunning, err)
	}
	gotQueued, err := s.GetDbAutomationRun(ctx, rQueued.ID)
	if err != nil || gotQueued.State != DbAutomationRunStateInterrupted || gotQueued.EndedAt == "" {
		t.Fatalf("expected queued automation run interrupted on Open(): %+v err=%v", gotQueued, err)
	}
	gotDone, err := s.GetDbAutomationRun(ctx, done.ID)
	if err != nil || gotDone.State != DbAutomationRunStateFailed || gotDone.EndedAt != done.EndedAt {
		t.Fatalf("terminal run was altered on Open(): %+v err=%v", gotDone, err)
	}

	// Direct InterruptRunningAutomationRuns call returns 0 when none active, 1 when one is active.
	if n, err := s.InterruptRunningAutomationRuns(ctx); err != nil || n != 0 {
		t.Fatalf("expected 0 interrupted when none active, got %d err=%v", n, err)
	}
	if _, err := s.CreateDbAutomationRun(ctx, DbAutomationRun{
		ID:          "run-direct-interrupt",
		BatchID:     b.ID,
		TriggerType: DbAutomationTriggerManual,
		State:       DbAutomationRunStateRunning,
		StartedAt:   base.Add(25 * time.Minute).Format(time.RFC3339Nano),
	}); err != nil {
		t.Fatal(err)
	}
	if n, err := s.InterruptRunningAutomationRuns(ctx); err != nil || n != 1 {
		t.Fatalf("expected 1 interrupted run, got %d err=%v", n, err)
	}

	// Validation checks.
	_, err = s.ListDbAutomationRuns(ctx, "", "", -1)
	assertFault(t, err, "BAD_PARAMS")
	_, err = s.ListDbAutomationRuns(ctx, "", "", MaxDbAutomationRuns+1)
	assertFault(t, err, "BAD_PARAMS")
	_, err = s.CreateDbAutomationRun(ctx, DbAutomationRun{BatchID: b.ID, TriggerType: "cron"})
	assertFault(t, err, "BAD_PARAMS")
	_, err = s.CreateDbAutomationRun(ctx, DbAutomationRun{BatchID: b.ID, TriggerType: DbAutomationTriggerManual, ScheduleID: "sched-missing"})
	assertFault(t, err, "DB_NOT_FOUND")
	_, err = s.UpdateDbAutomationRun(ctx, "run-missing", DbAutomationRunStateSucceeded, "", "")
	assertFault(t, err, "DB_NOT_FOUND")
}
