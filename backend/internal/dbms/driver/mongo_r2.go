package driver

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"go.mongodb.org/mongo-driver/v2/bson"
	"go.mongodb.org/mongo-driver/v2/mongo"
	"go.mongodb.org/mongo-driver/v2/mongo/options"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	mongoEJSONBackupVersion = 1
	mongoEJSONBackupFormat  = "relaydock-ejson-v1"
	mongoTransferBatchSize  = 500
	mongoMaxSnapshotLineLen = 32 * 1024 * 1024 // 32 MiB defensive ceiling (> 16 MiB BSON limit)
)

// CreateCollection creates a standard, capped, time-series collection, or a view with optional schema validator.
func (m *mongoDocExec) CreateCollection(ctx context.Context, spec MongoCreateCollectionSpec, readOnly bool) (MongoCreateCollectionResult, error) {
	start := time.Now()
	if readOnly {
		return MongoCreateCollectionResult{}, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截创建集合/视图操作")
	}
	dbName := m.resolveDB(spec.Database)
	name := strings.TrimSpace(spec.Name)
	if dbName == "" || name == "" {
		return MongoCreateCollectionResult{}, rpc.Error("BAD_PARAMS", "创建集合需要指定数据库与集合名称")
	}
	kind := strings.ToLower(strings.TrimSpace(spec.Kind))
	if kind == "" {
		kind = "standard"
	}

	db := m.client.Database(dbName)

	if kind == "view" {
		viewOn := strings.TrimSpace(spec.ViewOn)
		if viewOn == "" {
			return MongoCreateCollectionResult{}, rpc.Error("BAD_PARAMS", "创建 MongoDB 视图需要指定源集合（viewOn）")
		}
		var pipeline []bson.D
		if strings.TrimSpace(spec.PipelineJSON) != "" {
			var err error
			pipeline, err = ParseMongoPipeline(spec.PipelineJSON, true)
			if err != nil {
				return MongoCreateCollectionResult{}, err
			}
		} else {
			pipeline = []bson.D{}
		}
		if err := db.CreateView(ctx, name, viewOn, pipeline); err != nil {
			return MongoCreateCollectionResult{}, classifyMongoErr(err)
		}
		return MongoCreateCollectionResult{
			OK:        true,
			Name:      name,
			Kind:      "view",
			ElapsedMs: time.Since(start).Milliseconds(),
		}, nil
	}

	opts := options.CreateCollection()
	switch kind {
	case "standard":
		// Standard collection
	case "capped":
		if spec.CappedSizeBytes == nil || *spec.CappedSizeBytes <= 0 {
			return MongoCreateCollectionResult{}, rpc.Error("BAD_PARAMS", "固定大小集合（capped）需要提供大于 0 的 cappedSizeBytes")
		}
		opts.SetCapped(true).SetSizeInBytes(*spec.CappedSizeBytes)
		if spec.CappedMaxDocs != nil && *spec.CappedMaxDocs > 0 {
			opts.SetMaxDocuments(*spec.CappedMaxDocs)
		}
	case "timeseries":
		tf := strings.TrimSpace(spec.TimeField)
		if tf == "" {
			return MongoCreateCollectionResult{}, rpc.Error("BAD_PARAMS", "时序集合（timeseries）需要提供时间字段（timeField）")
		}
		tsOpts := options.TimeSeries().SetTimeField(tf)
		if mf := strings.TrimSpace(spec.MetaField); mf != "" {
			tsOpts.SetMetaField(mf)
		}
		if g := strings.ToLower(strings.TrimSpace(spec.Granularity)); g != "" {
			switch g {
			case "seconds", "minutes", "hours":
				tsOpts.SetGranularity(g)
			default:
				return MongoCreateCollectionResult{}, rpc.Error("BAD_PARAMS", "时序集合粒度（granularity）仅支持 seconds / minutes / hours")
			}
		}
		opts.SetTimeSeriesOptions(tsOpts)
		if spec.ExpireAfterSeconds != nil && *spec.ExpireAfterSeconds > 0 {
			opts.SetExpireAfterSeconds(*spec.ExpireAfterSeconds)
		}
	default:
		return MongoCreateCollectionResult{}, rpc.Error("BAD_PARAMS", "不支持的 MongoDB 集合类型："+kind)
	}

	if strings.TrimSpace(spec.ValidatorJSON) != "" {
		validatorDoc, err := ParseMongoDoc(spec.ValidatorJSON, false)
		if err != nil {
			return MongoCreateCollectionResult{}, err
		}
		opts.SetValidator(validatorDoc)
		if lvl := strings.TrimSpace(spec.ValidationLevel); lvl != "" {
			opts.SetValidationLevel(lvl)
		}
		if act := strings.TrimSpace(spec.ValidationAction); act != "" {
			opts.SetValidationAction(act)
		}
	}

	if err := db.CreateCollection(ctx, name, opts); err != nil {
		return MongoCreateCollectionResult{}, classifyMongoErr(err)
	}
	return MongoCreateCollectionResult{
		OK:        true,
		Name:      name,
		Kind:      kind,
		ElapsedMs: time.Since(start).Milliseconds(),
	}, nil
}

// --- Pure MongoDB Diff Helpers (exported for unit tests) ---

func normalizeCanonicalJSONString(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return "{}"
	}
	var v any
	if err := json.Unmarshal([]byte(trimmed), &v); err != nil {
		return trimmed
	}
	b, err := json.Marshal(v)
	if err != nil {
		return trimmed
	}
	return string(b)
}

func mongoIndexSignature(idx MongoIndexInfo) string {
	ttl := ""
	if idx.TTLSeconds != nil {
		ttl = fmt.Sprintf("%d", *idx.TTLSeconds)
	}
	return fmt.Sprintf("%s|%s|u=%v|s=%v|ttl=%s|pf=%s",
		idx.Name,
		normalizeCanonicalJSONString(idx.KeysJSON),
		idx.Unique,
		idx.Sparse,
		ttl,
		normalizeCanonicalJSONString(idx.PartialFilterJSON),
	)
}

// ComputeMongoIndexDiff compares source and target MongoDB index definitions and returns differences.
func ComputeMongoIndexDiff(src, dst []MongoIndexInfo) (onlyInSrc, onlyInDst []MongoIndexInfo) {
	onlyInSrc = []MongoIndexInfo{}
	onlyInDst = []MongoIndexInfo{}
	srcSet := make(map[string]MongoIndexInfo, len(src))
	dstSet := make(map[string]MongoIndexInfo, len(dst))
	for _, s := range src {
		srcSet[mongoIndexSignature(s)] = s
	}
	for _, d := range dst {
		dstSet[mongoIndexSignature(d)] = d
	}
	for _, s := range src {
		if _, ok := dstSet[mongoIndexSignature(s)]; !ok {
			onlyInSrc = append(onlyInSrc, s)
		}
	}
	for _, d := range dst {
		if _, ok := srcSet[mongoIndexSignature(d)]; !ok {
			onlyInDst = append(onlyInDst, d)
		}
	}
	return onlyInSrc, onlyInDst
}

// ComputeMongoValidationDiff compares two MongoValidationResult objects with canonical JSON normalization.
func ComputeMongoValidationDiff(src, dst MongoValidationResult) MongoValidationDiff {
	sCopy := src
	dCopy := dst
	sNorm := normalizeCanonicalJSONString(src.ValidatorJSON)
	dNorm := normalizeCanonicalJSONString(dst.ValidatorJSON)
	different := sNorm != dNorm ||
		!strings.EqualFold(strings.TrimSpace(src.ValidationLevel), strings.TrimSpace(dst.ValidationLevel)) ||
		!strings.EqualFold(strings.TrimSpace(src.ValidationAction), strings.TrimSpace(dst.ValidationAction))
	return MongoValidationDiff{
		Different: different,
		Source:    &sCopy,
		Target:    &dCopy,
	}
}

func extractMongoDocID(doc bson.D) (key string, display string, ok bool) {
	for _, elem := range doc {
		if elem.Key == "_id" {
			canon, err := bson.MarshalExtJSON(bson.D{{Key: "_id", Value: elem.Value}}, true, false)
			if err != nil {
				k := fmt.Sprint(elem.Value)
				return k, k, true
			}
			return string(canon), formatMongoInsertedID(elem.Value), true
		}
	}
	return "", "", false
}

func bsonDocFieldMap(doc bson.D) map[string]string {
	out := make(map[string]string, len(doc))
	for _, elem := range doc {
		raw, err := bson.MarshalExtJSON(bson.D{{Key: "v", Value: elem.Value}}, true, false)
		if err != nil {
			out[elem.Key] = fmt.Sprint(elem.Value)
		} else {
			out[elem.Key] = string(raw)
		}
	}
	return out
}

func marshalMongoDocRelaxed(doc bson.D) string {
	raw, err := bson.MarshalExtJSON(doc, false, false)
	if err != nil {
		return "{}"
	}
	return string(raw)
}

// ComputeMongoDocDiff compares source and target BSON document slices by _id and produces exact field-level diffs.
func ComputeMongoDocDiff(srcDocs, dstDocs []bson.D) (MongoDocDiffStats, []MongoDocDiffItem) {
	stats := MongoDocDiffStats{
		ScannedSource: len(srcDocs),
		ScannedTarget: len(dstDocs),
	}
	type indexedDoc struct {
		displayID string
		doc       bson.D
	}
	srcByKey := make(map[string]indexedDoc, len(srcDocs))
	dstByKey := make(map[string]indexedDoc, len(dstDocs))

	for idx, d := range srcDocs {
		k, disp, ok := extractMongoDocID(d)
		if !ok {
			k = fmt.Sprintf("__src_%d", idx)
			disp = k
		}
		srcByKey[k] = indexedDoc{displayID: disp, doc: d}
	}
	for idx, d := range dstDocs {
		k, disp, ok := extractMongoDocID(d)
		if !ok {
			k = fmt.Sprintf("__dst_%d", idx)
			disp = k
		}
		dstByKey[k] = indexedDoc{displayID: disp, doc: d}
	}

	items := []MongoDocDiffItem{}

	for k, sd := range srcByKey {
		td, exists := dstByKey[k]
		if !exists {
			stats.Inserted++
			items = append(items, MongoDocDiffItem{
				ID:         sd.displayID,
				Status:     "insert",
				SourceJSON: marshalMongoDocRelaxed(sd.doc),
			})
			continue
		}
		sFields := bsonDocFieldMap(sd.doc)
		tFields := bsonDocFieldMap(td.doc)
		var changed []string
		for fk, sv := range sFields {
			if tv, ok := tFields[fk]; !ok || sv != tv {
				changed = append(changed, fk)
			}
		}
		for fk := range tFields {
			if _, ok := sFields[fk]; !ok {
				changed = append(changed, fk)
			}
		}
		if len(changed) == 0 {
			stats.Identical++
			continue
		}
		slices.Sort(changed)
		stats.Updated++
		items = append(items, MongoDocDiffItem{
			ID:            sd.displayID,
			Status:        "update",
			SourceJSON:    marshalMongoDocRelaxed(sd.doc),
			TargetJSON:    marshalMongoDocRelaxed(td.doc),
			ChangedFields: changed,
		})
	}

	for k, td := range dstByKey {
		if _, exists := srcByKey[k]; !exists {
			stats.Deleted++
			items = append(items, MongoDocDiffItem{
				ID:         td.displayID,
				Status:     "delete",
				TargetJSON: marshalMongoDocRelaxed(td.doc),
			})
		}
	}

	slices.SortFunc(items, func(a, b MongoDocDiffItem) int {
		if c := strings.Compare(a.ID, b.ID); c != 0 {
			return c
		}
		return strings.Compare(a.Status, b.Status)
	})
	return stats, items
}

func (m *mongoDocExec) readBSONDocs(ctx context.Context, dbName, collName string, filter bson.D, limit int64) ([]bson.D, error) {
	coll := m.client.Database(dbName).Collection(collName)
	findOpts := options.Find()
	if limit > 0 {
		findOpts.SetLimit(limit)
	}
	cur, err := coll.Find(ctx, filter, findOpts)
	if err != nil {
		return nil, classifyMongoErr(err)
	}
	defer cur.Close(ctx)
	var docs []bson.D
	for cur.Next(ctx) {
		var d bson.D
		if err := cur.Decode(&d); err != nil {
			return nil, classifyMongoErr(err)
		}
		docs = append(docs, d)
	}
	if err := cur.Err(); err != nil {
		return nil, classifyMongoErr(err)
	}
	return docs, nil
}

// DiffCollection compares indexes, validation rules, and sampled documents across two MongoDB collections.
func (m *mongoDocExec) DiffCollection(ctx context.Context, target DocumentExecutor, opts MongoDiffOptions) (MongoDiffResult, error) {
	start := time.Now()
	dst, ok := target.(*mongoDocExec)
	if !ok || dst == nil {
		return MongoDiffResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "目标连接不是有效的 MongoDB 连接")
	}
	srcDB := m.resolveDB(opts.SourceDatabase)
	dstDB := dst.resolveDB(opts.TargetDatabase)
	srcColl := strings.TrimSpace(opts.SourceCollection)
	dstColl := strings.TrimSpace(opts.TargetCollection)
	if srcDB == "" || srcColl == "" || dstDB == "" || dstColl == "" {
		return MongoDiffResult{}, rpc.Error("BAD_PARAMS", "集合比对需要指定源与目标数据库及集合名称")
	}

	compareIdx := opts.CompareIndexes == nil || *opts.CompareIndexes
	compareVal := opts.CompareValidation == nil || *opts.CompareValidation
	compareDocs := opts.CompareDocuments == nil || *opts.CompareDocuments
	maxDocs := opts.MaxDocs
	if maxDocs <= 0 {
		maxDocs = 200
	}
	if maxDocs > 1000 {
		maxDocs = 1000
	}

	res := MongoDiffResult{
		IndexOnlyInSource: []MongoIndexInfo{},
		IndexOnlyInTarget: []MongoIndexInfo{},
		DocItems:          []MongoDocDiffItem{},
	}

	if compareIdx {
		srcIdxs, err := m.Indexes(ctx, MongoIndexesSpec{Database: srcDB, Collection: srcColl, Action: "list"}, true)
		if err != nil {
			return MongoDiffResult{}, err
		}
		dstIdxs, err := dst.Indexes(ctx, MongoIndexesSpec{Database: dstDB, Collection: dstColl, Action: "list"}, true)
		if err != nil {
			return MongoDiffResult{}, err
		}
		res.IndexOnlyInSource, res.IndexOnlyInTarget = ComputeMongoIndexDiff(srcIdxs, dstIdxs)
	}

	if compareVal {
		srcVal, err := m.Validation(ctx, MongoValidationSpec{Database: srcDB, Collection: srcColl, Action: "get"}, true)
		if err != nil {
			return MongoDiffResult{}, err
		}
		dstVal, err := dst.Validation(ctx, MongoValidationSpec{Database: dstDB, Collection: dstColl, Action: "get"}, true)
		if err != nil {
			return MongoDiffResult{}, err
		}
		vDiff := ComputeMongoValidationDiff(srcVal, dstVal)
		res.ValidationDiff = &vDiff
	}

	if compareDocs {
		srcDocs, err := m.readBSONDocs(ctx, srcDB, srcColl, bson.D{}, int64(maxDocs))
		if err != nil {
			return MongoDiffResult{}, err
		}
		dstDocs, err := dst.readBSONDocs(ctx, dstDB, dstColl, bson.D{}, int64(maxDocs))
		if err != nil {
			return MongoDiffResult{}, err
		}
		res.DocStats, res.DocItems = ComputeMongoDocDiff(srcDocs, dstDocs)
	}

	res.ElapsedMs = time.Since(start).Milliseconds()
	return res, nil
}

// TransferCollection copies documents (insert or upsert by _id), indexes, and validation between MongoDB collections.
func (m *mongoDocExec) TransferCollection(ctx context.Context, target DocumentExecutor, opts MongoTransferOptions, targetReadOnly bool) (MongoTransferResult, error) {
	start := time.Now()
	if targetReadOnly {
		return MongoTransferResult{}, rpc.Error("DB_READ_ONLY", "目标 MongoDB 连接处于只读模式，已拦截集合迁移")
	}
	if opts.DropTarget && !opts.Confirmed {
		return MongoTransferResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "清空并重建目标集合（dropTarget）前必须显式确认（confirmed: true）")
	}
	dst, ok := target.(*mongoDocExec)
	if !ok || dst == nil {
		return MongoTransferResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "目标连接不是有效的 MongoDB 连接")
	}

	srcDB := m.resolveDB(opts.SourceDatabase)
	dstDB := dst.resolveDB(opts.TargetDatabase)
	srcCollName := strings.TrimSpace(opts.SourceCollection)
	dstCollName := strings.TrimSpace(opts.TargetCollection)
	if srcDB == "" || srcCollName == "" || dstDB == "" || dstCollName == "" {
		return MongoTransferResult{}, rpc.Error("BAD_PARAMS", "集合迁移需要指定源与目标数据库及集合名称")
	}

	mode := strings.ToLower(strings.TrimSpace(opts.Mode))
	if mode == "" {
		mode = "upsert"
	}
	if mode != "insert" && mode != "upsert" {
		return MongoTransferResult{}, rpc.Error("BAD_PARAMS", "迁移模式（mode）仅支持 insert 或 upsert")
	}

	filter, err := ParseMongoDoc(opts.FilterJSON, true)
	if err != nil {
		return MongoTransferResult{}, err
	}

	srcColl := m.client.Database(srcDB).Collection(srcCollName)
	dstDatabase := dst.client.Database(dstDB)
	dstColl := dstDatabase.Collection(dstCollName)

	if opts.DropTarget {
		if err := dstColl.Drop(ctx); err != nil {
			return MongoTransferResult{}, classifyMongoErr(err)
		}
	}

	cur, err := srcColl.Find(ctx, filter)
	if err != nil {
		return MongoTransferResult{}, classifyMongoErr(err)
	}
	defer cur.Close(ctx)

	var copiedDocs int64
	flushInsert := func(batch []any) error {
		if len(batch) == 0 {
			return nil
		}
		if _, err := dstColl.InsertMany(ctx, batch); err != nil {
			return classifyMongoErr(err)
		}
		copiedDocs += int64(len(batch))
		return nil
	}
	flushUpsert := func(models []mongo.WriteModel) error {
		if len(models) == 0 {
			return nil
		}
		if _, err := dstColl.BulkWrite(ctx, models); err != nil {
			return classifyMongoErr(err)
		}
		copiedDocs += int64(len(models))
		return nil
	}

	var insBatch []any
	var upsertModels []mongo.WriteModel
	for cur.Next(ctx) {
		var doc bson.D
		if err := cur.Decode(&doc); err != nil {
			return MongoTransferResult{}, classifyMongoErr(err)
		}
		if mode == "insert" {
			insBatch = append(insBatch, doc)
			if len(insBatch) >= mongoTransferBatchSize {
				if err := flushInsert(insBatch); err != nil {
					return MongoTransferResult{}, err
				}
				insBatch = insBatch[:0]
			}
		} else {
			var idVal any
			hasID := false
			for _, e := range doc {
				if e.Key == "_id" {
					idVal = e.Value
					hasID = true
					break
				}
			}
			if hasID {
				upsertModels = append(upsertModels, mongo.NewReplaceOneModel().
					SetFilter(bson.D{{Key: "_id", Value: idVal}}).
					SetReplacement(doc).
					SetUpsert(true))
			} else {
				upsertModels = append(upsertModels, mongo.NewInsertOneModel().SetDocument(doc))
			}
			if len(upsertModels) >= mongoTransferBatchSize {
				if err := flushUpsert(upsertModels); err != nil {
					return MongoTransferResult{}, err
				}
				upsertModels = upsertModels[:0]
			}
		}
	}
	if err := cur.Err(); err != nil {
		return MongoTransferResult{}, classifyMongoErr(err)
	}
	if err := flushInsert(insBatch); err != nil {
		return MongoTransferResult{}, err
	}
	if err := flushUpsert(upsertModels); err != nil {
		return MongoTransferResult{}, err
	}

	copiedIndexes := 0
	if opts.CopyIndexes {
		idxs, err := m.Indexes(ctx, MongoIndexesSpec{Database: srcDB, Collection: srcCollName, Action: "list"}, true)
		if err != nil {
			return MongoTransferResult{}, err
		}
		copiedIndexes, err = dst.applyMongoIndexes(ctx, dstDB, dstCollName, idxs)
		if err != nil {
			return MongoTransferResult{}, err
		}
	}

	validationCopied := false
	if opts.CopyValidation {
		valRes, err := m.Validation(ctx, MongoValidationSpec{Database: srcDB, Collection: srcCollName, Action: "get"}, true)
		if err != nil {
			return MongoTransferResult{}, err
		}
		if normalizeCanonicalJSONString(valRes.ValidatorJSON) != "{}" || (valRes.ValidationLevel != "" && valRes.ValidationLevel != "off") {
			// Ensure collection exists before collMod
			_ = dstDatabase.CreateCollection(ctx, dstCollName)
			if _, err := dst.Validation(ctx, MongoValidationSpec{
				Database:         dstDB,
				Collection:       dstCollName,
				Action:           "set",
				ValidatorJSON:    valRes.ValidatorJSON,
				ValidationLevel:  valRes.ValidationLevel,
				ValidationAction: valRes.ValidationAction,
			}, false); err != nil {
				return MongoTransferResult{}, err
			}
			validationCopied = true
		}
	}

	return MongoTransferResult{
		CopiedDocs:       copiedDocs,
		CopiedIndexes:    copiedIndexes,
		ValidationCopied: validationCopied,
		ElapsedMs:        time.Since(start).Milliseconds(),
	}, nil
}

func (m *mongoDocExec) applyMongoIndexes(ctx context.Context, dbName, collName string, idxs []MongoIndexInfo) (int, error) {
	coll := m.client.Database(dbName).Collection(collName)
	created := 0
	for _, idx := range idxs {
		if idx.Name == "_id_" {
			continue
		}
		keysDoc, err := ParseMongoDoc(idx.KeysJSON, false)
		if err != nil {
			return created, err
		}
		idxOpts := options.Index()
		if strings.TrimSpace(idx.Name) != "" {
			idxOpts.SetName(strings.TrimSpace(idx.Name))
		}
		if idx.Unique {
			idxOpts.SetUnique(true)
		}
		if idx.Sparse {
			idxOpts.SetSparse(true)
		}
		if idx.TTLSeconds != nil {
			idxOpts.SetExpireAfterSeconds(*idx.TTLSeconds)
		}
		if strings.TrimSpace(idx.PartialFilterJSON) != "" {
			if pf, pErr := ParseMongoDoc(idx.PartialFilterJSON, false); pErr == nil {
				idxOpts.SetPartialFilterExpression(pf)
			}
		}
		if _, err := coll.Indexes().CreateOne(ctx, mongo.IndexModel{Keys: keysDoc, Options: idxOpts}); err != nil {
			return created, classifyMongoErr(err)
		}
		created++
	}
	return created, nil
}

// --- Pure Go Streaming Extended JSON (EJSON) Backup & Restore (zero mongodump dependency) ---

type mongoBackupHeaderLine struct {
	Version           int    `json:"__rdMongoBackup"`
	Format            string `json:"format"`
	Database          string `json:"database"`
	CreatedAt         string `json:"createdAt"`
	IncludeIndexes    bool   `json:"includeIndexes"`
	IncludeValidation bool   `json:"includeValidation"`
}

type mongoBackupCollectionLine struct {
	Collection string                 `json:"__rdCollection"`
	Indexes    []MongoIndexInfo       `json:"indexes,omitempty"`
	Validation *MongoValidationResult `json:"validation,omitempty"`
}

type countingWriter struct {
	w io.Writer
	n int64
}

func (c *countingWriter) Write(p []byte) (int, error) {
	n, err := c.w.Write(p)
	c.n += int64(n)
	return n, err
}

// WriteMongoEJSONSnapshot streams a pure-Go Extended JSON snapshot (.ejson or .ejson.gz) to dst.
// Every document is encoded in Canonical Extended JSON so BSON types (ObjectID, DateTime, Decimal128, Binary, Int64)
// round-trip losslessly without invoking external binaries such as mongodump.
func WriteMongoEJSONSnapshot(
	dst io.Writer,
	database string,
	compress bool,
	includeIndexes bool,
	includeValidation bool,
	produce func(
		emitCollection func(name string, indexes []MongoIndexInfo, validation *MongoValidationResult) error,
		emitDoc func(doc bson.D) error,
	) error,
) (collections int, documents int64, bytesWritten int64, err error) {
	cw := &countingWriter{w: dst}
	var out io.Writer = cw
	var gz *gzip.Writer
	if compress {
		gz = gzip.NewWriter(cw)
		out = gz
	}
	bw := bufio.NewWriterSize(out, 64*1024)

	hdrBytes, err := json.Marshal(mongoBackupHeaderLine{
		Version:           mongoEJSONBackupVersion,
		Format:            mongoEJSONBackupFormat,
		Database:          database,
		CreatedAt:         time.Now().UTC().Format(time.RFC3339),
		IncludeIndexes:    includeIndexes,
		IncludeValidation: includeValidation,
	})
	if err != nil {
		return 0, 0, 0, err
	}
	if _, err := bw.Write(hdrBytes); err != nil {
		return 0, 0, 0, err
	}
	if err := bw.WriteByte('\n'); err != nil {
		return 0, 0, 0, err
	}

	emitCollection := func(name string, indexes []MongoIndexInfo, validation *MongoValidationResult) error {
		lineBytes, mErr := json.Marshal(mongoBackupCollectionLine{
			Collection: name,
			Indexes:    indexes,
			Validation: validation,
		})
		if mErr != nil {
			return mErr
		}
		if _, wErr := bw.Write(lineBytes); wErr != nil {
			return wErr
		}
		if wErr := bw.WriteByte('\n'); wErr != nil {
			return wErr
		}
		collections++
		return nil
	}

	emitDoc := func(doc bson.D) error {
		extJSON, mErr := bson.MarshalExtJSON(doc, true, false)
		if mErr != nil {
			return mErr
		}
		if _, wErr := bw.WriteString(`{"__rdDoc":`); wErr != nil {
			return wErr
		}
		if _, wErr := bw.Write(extJSON); wErr != nil {
			return wErr
		}
		if _, wErr := bw.WriteString("}\n"); wErr != nil {
			return wErr
		}
		documents++
		return nil
	}

	if err := produce(emitCollection, emitDoc); err != nil {
		return collections, documents, cw.n, err
	}
	if err := bw.Flush(); err != nil {
		return collections, documents, cw.n, err
	}
	if gz != nil {
		if err := gz.Close(); err != nil {
			return collections, documents, cw.n, err
		}
	}
	return collections, documents, cw.n, nil
}

// ReadMongoEJSONSnapshot streams a plain or gzip-compressed RelayDock EJSON snapshot line by line.
func ReadMongoEJSONSnapshot(
	src io.Reader,
	onHeader func(database string) error,
	onCollection func(name string, indexes []MongoIndexInfo, validation *MongoValidationResult) error,
	onDoc func(collection string, doc bson.D) error,
) (collections int, documents int64, err error) {
	br := bufio.NewReaderSize(src, 64*1024)
	magic, peekErr := br.Peek(2)
	if peekErr != nil && !errors.Is(peekErr, io.EOF) {
		return 0, 0, rpc.Error("BAD_PARAMS", "无法读取 MongoDB 备份文件头部")
	}
	var lineReader *bufio.Reader
	if len(magic) >= 2 && magic[0] == 0x1f && magic[1] == 0x8b {
		gz, gErr := gzip.NewReader(br)
		if gErr != nil {
			return 0, 0, rpc.Error("BAD_PARAMS", "MongoDB gzip 备份文件损坏或格式无效")
		}
		defer gz.Close()
		lineReader = bufio.NewReaderSize(gz, 64*1024)
	} else {
		lineReader = br
	}

	readLine := func() ([]byte, bool, error) {
		var buf []byte
		for {
			part, rErr := lineReader.ReadSlice('\n')
			buf = append(buf, part...)
			if len(buf) > mongoMaxSnapshotLineLen {
				return nil, false, rpc.Error("BAD_PARAMS", "MongoDB 备份文件单行超出安全上限（32 MiB）")
			}
			if errors.Is(rErr, bufio.ErrBufferFull) {
				continue
			}
			if errors.Is(rErr, io.EOF) {
				if len(bytes.TrimSpace(buf)) == 0 {
					return nil, false, nil
				}
				return bytes.TrimSpace(buf), true, nil
			}
			if rErr != nil {
				return nil, false, rErr
			}
			return bytes.TrimSpace(buf), true, nil
		}
	}

	// Line 1 MUST be a valid RelayDock EJSON backup header
	hdrLine, hasHdr, err := readLine()
	if err != nil {
		return 0, 0, err
	}
	if !hasHdr {
		return 0, 0, rpc.Error("BAD_PARAMS", "MongoDB 备份文件为空")
	}
	var hdr mongoBackupHeaderLine
	if err := json.Unmarshal(hdrLine, &hdr); err != nil || hdr.Version != mongoEJSONBackupVersion || hdr.Format != mongoEJSONBackupFormat {
		return 0, 0, rpc.Error("BAD_PARAMS", "无效的 MongoDB EJSON 备份文件头（仅支持 RelayDock relaydock-ejson-v1 格式）")
	}
	if onHeader != nil {
		if err := onHeader(hdr.Database); err != nil {
			return 0, 0, err
		}
	}

	currentColl := ""
	for {
		line, ok, rErr := readLine()
		if rErr != nil {
			return collections, documents, rErr
		}
		if !ok {
			break
		}
		if len(line) == 0 {
			continue
		}

		var probe struct {
			Collection *string                `json:"__rdCollection"`
			Indexes    []MongoIndexInfo       `json:"indexes"`
			Validation *MongoValidationResult `json:"validation"`
			Doc        json.RawMessage        `json:"__rdDoc"`
		}
		if err := json.Unmarshal(line, &probe); err != nil {
			return collections, documents, rpc.Error("BAD_PARAMS", "MongoDB 备份文件 JSON 行解析失败")
		}
		if probe.Collection != nil {
			currentColl = strings.TrimSpace(*probe.Collection)
			if currentColl == "" {
				return collections, documents, rpc.Error("BAD_PARAMS", "MongoDB 备份文件包含空的集合名称")
			}
			collections++
			if onCollection != nil {
				if err := onCollection(currentColl, probe.Indexes, probe.Validation); err != nil {
					return collections, documents, err
				}
			}
			continue
		}
		if len(probe.Doc) > 0 {
			if currentColl == "" {
				return collections, documents, rpc.Error("BAD_PARAMS", "MongoDB 备份文件在集合声明之前出现文档记录")
			}
			var doc bson.D
			if err := bson.UnmarshalExtJSON(probe.Doc, true, &doc); err != nil {
				return collections, documents, rpc.Error("BAD_PARAMS", "MongoDB 备份文件中的 EJSON 文档解析失败")
			}
			documents++
			if onDoc != nil {
				if err := onDoc(currentColl, doc); err != nil {
					return collections, documents, err
				}
			}
		}
	}
	return collections, documents, nil
}

// BackupDatabase writes a pure-Go Extended JSON snapshot to spec.OutputToken (resolved path via FileGrants).
func (m *mongoDocExec) BackupDatabase(ctx context.Context, spec MongoBackupSpec) (MongoBackupResult, error) {
	start := time.Now()
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.OutputToken) == "" {
		return MongoBackupResult{}, rpc.Error("BAD_PARAMS", "MongoDB 备份需要指定数据库名称与本地输出路径")
	}
	dstPath := filepath.Clean(strings.TrimSpace(spec.OutputToken))
	if !filepath.IsAbs(dstPath) {
		return MongoBackupResult{}, rpc.Error("BAD_PARAMS", "备份输出路径无效")
	}

	includeIdx := spec.IncludeIndexes == nil || *spec.IncludeIndexes
	includeVal := spec.IncludeValidation == nil || *spec.IncludeValidation
	compress := spec.Compress || strings.HasSuffix(strings.ToLower(dstPath), ".gz")

	db := m.client.Database(dbName)
	colls := make([]string, 0, len(spec.Collections))
	for _, c := range spec.Collections {
		if t := strings.TrimSpace(c); t != "" {
			colls = append(colls, t)
		}
	}
	if len(colls) == 0 {
		specs, err := db.ListCollectionSpecifications(ctx, bson.D{})
		if err != nil {
			return MongoBackupResult{}, classifyMongoErr(err)
		}
		for _, sp := range specs {
			if sp.Type == "view" || strings.HasPrefix(sp.Name, "system.") {
				continue
			}
			colls = append(colls, sp.Name)
		}
		slices.Sort(colls)
	}

	dir, _ := filepath.Split(dstPath)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return MongoBackupResult{}, rpc.Error("BAD_PARAMS", "无法访问备份输出目录")
	}
	defer root.Close()

	tmpLeaf := fmt.Sprintf(".rd-mongo-bak-%s.tmp", rpc.ID()[:12])
	outFile, err := root.OpenFile(tmpLeaf, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
	if err != nil {
		return MongoBackupResult{}, rpc.Error("INTERNAL", "无法创建 MongoDB 备份临时文件")
	}
	keep := false
	defer func() {
		if !keep {
			_ = root.Remove(tmpLeaf)
		}
	}()

	collCount, docCount, bytesWritten, snapErr := WriteMongoEJSONSnapshot(
		outFile, dbName, compress, includeIdx, includeVal,
		func(emitCollection func(string, []MongoIndexInfo, *MongoValidationResult) error, emitDoc func(bson.D) error) error {
			for _, collName := range colls {
				var idxs []MongoIndexInfo
				if includeIdx {
					if list, iErr := m.Indexes(ctx, MongoIndexesSpec{Database: dbName, Collection: collName, Action: "list"}, true); iErr == nil {
						idxs = list
					}
				}
				var valPtr *MongoValidationResult
				if includeVal {
					if vr, vErr := m.Validation(ctx, MongoValidationSpec{Database: dbName, Collection: collName, Action: "get"}, true); vErr == nil {
						valPtr = &vr
					}
				}
				if err := emitCollection(collName, idxs, valPtr); err != nil {
					return err
				}
				cur, err := db.Collection(collName).Find(ctx, bson.D{})
				if err != nil {
					return classifyMongoErr(err)
				}
				for cur.Next(ctx) {
					var doc bson.D
					if err := cur.Decode(&doc); err != nil {
						_ = cur.Close(ctx)
						return classifyMongoErr(err)
					}
					if err := emitDoc(doc); err != nil {
						_ = cur.Close(ctx)
						return err
					}
				}
				cErr := cur.Err()
				_ = cur.Close(ctx)
				if cErr != nil {
					return classifyMongoErr(cErr)
				}
			}
			return nil
		},
	)
	closeErr := outFile.Close()
	if snapErr != nil {
		return MongoBackupResult{}, snapErr
	}
	if closeErr != nil {
		return MongoBackupResult{}, rpc.Error("INTERNAL", "关闭 MongoDB 备份文件失败")
	}
	if err := os.Rename(filepath.Join(dir, tmpLeaf), dstPath); err != nil {
		return MongoBackupResult{}, rpc.Error("INTERNAL", "保存 MongoDB 备份文件失败")
	}
	keep = true

	return MongoBackupResult{
		Collections:  collCount,
		Documents:    docCount,
		BytesWritten: bytesWritten,
		ElapsedMs:    time.Since(start).Milliseconds(),
	}, nil
}

// RestoreDatabase restores collections, documents, indexes, and validation from a RelayDock EJSON snapshot.
func (m *mongoDocExec) RestoreDatabase(ctx context.Context, spec MongoRestoreSpec, readOnly bool) (MongoRestoreResult, error) {
	start := time.Now()
	if readOnly {
		return MongoRestoreResult{}, rpc.Error("DB_READ_ONLY", "当前 MongoDB 会话处于只读模式，已拦截备份恢复操作")
	}
	if spec.DropExisting && !spec.Confirmed {
		return MongoRestoreResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "恢复备份并覆盖删除已有集合（dropExisting）前必须显式确认（confirmed: true）")
	}
	dbName := m.resolveDB(spec.Database)
	if dbName == "" || strings.TrimSpace(spec.FileToken) == "" {
		return MongoRestoreResult{}, rpc.Error("BAD_PARAMS", "MongoDB 恢复需要指定目标数据库名称与本地备份文件")
	}

	srcPath := filepath.Clean(strings.TrimSpace(spec.FileToken))
	if !filepath.IsAbs(srcPath) {
		return MongoRestoreResult{}, rpc.Error("BAD_PARAMS", "恢复文件路径无效")
	}
	dir, leaf := filepath.Split(srcPath)
	root, err := os.OpenRoot(dir)
	if err != nil {
		return MongoRestoreResult{}, rpc.Error("BAD_PARAMS", "无法打开本地备份文件所在目录")
	}
	defer root.Close()
	info, err := root.Lstat(leaf)
	if err != nil || !info.Mode().IsRegular() {
		return MongoRestoreResult{}, rpc.Error("BAD_PARAMS", "选定的备份文件不存在或不是常规文件")
	}
	f, err := root.Open(leaf)
	if err != nil {
		return MongoRestoreResult{}, rpc.Error("BAD_PARAMS", "无法读取选定的备份文件")
	}
	defer f.Close()

	restoreIdx := spec.RestoreIndexes == nil || *spec.RestoreIndexes
	restoreVal := spec.RestoreValidation == nil || *spec.RestoreValidation
	db := m.client.Database(dbName)

	type pendingMeta struct {
		name       string
		indexes    []MongoIndexInfo
		validation *MongoValidationResult
	}
	var metas []pendingMeta
	var curColl string
	var batch []any

	flushBatch := func() error {
		if len(batch) == 0 || curColl == "" {
			return nil
		}
		if _, err := db.Collection(curColl).InsertMany(ctx, batch); err != nil {
			return classifyMongoErr(err)
		}
		batch = batch[:0]
		return nil
	}

	collCount, docCount, readErr := ReadMongoEJSONSnapshot(
		f,
		nil,
		func(name string, indexes []MongoIndexInfo, validation *MongoValidationResult) error {
			if err := flushBatch(); err != nil {
				return err
			}
			curColl = name
			if spec.DropExisting {
				if err := db.Collection(name).Drop(ctx); err != nil {
					return classifyMongoErr(err)
				}
			}
			metas = append(metas, pendingMeta{name: name, indexes: indexes, validation: validation})
			return nil
		},
		func(collection string, doc bson.D) error {
			if collection != curColl {
				if err := flushBatch(); err != nil {
					return err
				}
				curColl = collection
			}
			batch = append(batch, doc)
			if len(batch) >= mongoTransferBatchSize {
				return flushBatch()
			}
			return nil
		},
	)
	if readErr != nil {
		return MongoRestoreResult{}, readErr
	}
	if err := flushBatch(); err != nil {
		return MongoRestoreResult{}, err
	}

	totalIndexes := 0
	for _, meta := range metas {
		if restoreVal && meta.validation != nil {
			v := meta.validation
			if normalizeCanonicalJSONString(v.ValidatorJSON) != "{}" || (v.ValidationLevel != "" && v.ValidationLevel != "off") {
				_ = db.CreateCollection(ctx, meta.name)
				if _, err := m.Validation(ctx, MongoValidationSpec{
					Database:         dbName,
					Collection:       meta.name,
					Action:           "set",
					ValidatorJSON:    v.ValidatorJSON,
					ValidationLevel:  v.ValidationLevel,
					ValidationAction: v.ValidationAction,
				}, false); err != nil {
					return MongoRestoreResult{}, err
				}
			}
		}
		if restoreIdx && len(meta.indexes) > 0 {
			n, err := m.applyMongoIndexes(ctx, dbName, meta.name, meta.indexes)
			if err != nil {
				return MongoRestoreResult{}, err
			}
			totalIndexes += n
		}
	}

	return MongoRestoreResult{
		Collections: collCount,
		Documents:   docCount,
		Indexes:     totalIndexes,
		ElapsedMs:   time.Since(start).Milliseconds(),
	}, nil
}
