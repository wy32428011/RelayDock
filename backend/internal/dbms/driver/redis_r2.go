package driver

import (
	"bufio"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"math"
	"math/bits"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/redis/go-redis/v9"

	"remoteinstaller.local/core/internal/dbms/sqlutil"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	redisMaxScanKeys     = 5000
	redisMaxSnapshotKeys = 50000
	redisMaxRESPArgs     = 100000
	redisMaxRESPArgBytes = 64 * 1024 * 1024
)

// --- Bitmap / Geo / ReJSON Helpers ---

func countBitsInBytes(b []byte) int64 {
	var total int64
	for _, x := range b {
		total += int64(bits.OnesCount8(x))
	}
	return total
}

func sampleBitsFromBytes(b []byte, maxSamples int) []RedisBitSample {
	if maxSamples <= 0 {
		maxSamples = 256
	}
	var samples []RedisBitSample
	for byteIdx, x := range b {
		if x == 0 {
			continue
		}
		for bitPos := 0; bitPos < 8; bitPos++ {
			// Redis SETBIT uses big-endian bit numbering inside each byte (MSB is offset 0).
			if x&(1<<uint(7-bitPos)) != 0 {
				samples = append(samples, RedisBitSample{
					Offset: int64(byteIdx*8 + bitPos),
					Bit:    1,
				})
				if len(samples) >= maxSamples {
					return samples
				}
			}
		}
	}
	return samples
}

func looksLikeRedisGeoZSet(members []RedisZSetMember) bool {
	if len(members) == 0 {
		return false
	}
	for _, m := range members {
		if m.Score < 1e14 || m.Score > 4503599627370495 || m.Score != math.Trunc(m.Score) {
			return false
		}
	}
	return true
}

func fetchRedisGeoMembers(ctx context.Context, cli redis.UniversalClient, key string, memberNames []string) []RedisGeoMember {
	if len(memberNames) == 0 {
		return nil
	}
	positions, err := cli.GeoPos(ctx, key, memberNames...).Result()
	if err != nil {
		return nil
	}
	hashes, _ := cli.GeoHash(ctx, key, memberNames...).Result()
	out := make([]RedisGeoMember, 0, len(memberNames))
	for i, name := range memberNames {
		if i >= len(positions) || positions[i] == nil {
			continue
		}
		gh := ""
		if i < len(hashes) {
			gh = hashes[i]
		}
		out = append(out, RedisGeoMember{
			Member:    name,
			Longitude: positions[i].Longitude,
			Latitude:  positions[i].Latitude,
			Geohash:   gh,
		})
	}
	return out
}

func isRedisJSONUnsupportedErr(err error) bool {
	if err == nil {
		return false
	}
	msg := strings.ToLower(err.Error())
	return strings.Contains(msg, "unknown command") ||
		strings.Contains(msg, "err unknown") ||
		strings.Contains(msg, "unsupported command")
}

// --- Redis Memory Analysis ---

// ExtractRedisKeyPrefix extracts the logical namespace prefix of a Redis key using the first separator (: / _).
func ExtractRedisKeyPrefix(key string) string {
	idx := -1
	for _, sep := range []byte{':', '/', '_'} {
		if p := strings.IndexByte(key, sep); p > 0 && (idx < 0 || p < idx) {
			idx = p
		}
	}
	if idx > 0 {
		return key[:idx]
	}
	return "(root)"
}

// AggregateRedisMemoryStats aggregates per-type, per-prefix, and Top-N memory statistics from scanned keys.
func AggregateRedisMemoryStats(keys []RedisKeySummary, topN int) (totalBytes int64, byType map[string]RedisMemoryTypeStat, byPrefix []RedisMemoryPrefixStat, topKeys []RedisKeySummary) {
	if topN <= 0 {
		topN = 20
	}
	byType = map[string]RedisMemoryTypeStat{}
	prefixMap := map[string]*RedisMemoryPrefixStat{}
	sortedKeys := make([]RedisKeySummary, len(keys))
	copy(sortedKeys, keys)

	for _, k := range keys {
		var mem int64
		if k.MemoryBytes != nil && *k.MemoryBytes > 0 {
			mem = *k.MemoryBytes
		}
		totalBytes += mem
		kt := k.Type
		if kt == "" {
			kt = "unknown"
		}
		ts := byType[kt]
		ts.Count++
		ts.Bytes += mem
		byType[kt] = ts

		pfx := ExtractRedisKeyPrefix(k.Key)
		ps, ok := prefixMap[pfx]
		if !ok {
			ps = &RedisMemoryPrefixStat{Prefix: pfx}
			prefixMap[pfx] = ps
		}
		ps.KeyCount++
		ps.TotalBytes += mem
	}

	byPrefix = make([]RedisMemoryPrefixStat, 0, len(prefixMap))
	for _, ps := range prefixMap {
		byPrefix = append(byPrefix, *ps)
	}
	slices.SortFunc(byPrefix, func(a, b RedisMemoryPrefixStat) int {
		if a.TotalBytes != b.TotalBytes {
			if a.TotalBytes > b.TotalBytes {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Prefix, b.Prefix)
	})
	if len(byPrefix) > 50 {
		byPrefix = byPrefix[:50]
	}

	slices.SortFunc(sortedKeys, func(a, b RedisKeySummary) int {
		var am, bm int64
		if a.MemoryBytes != nil {
			am = *a.MemoryBytes
		}
		if b.MemoryBytes != nil {
			bm = *b.MemoryBytes
		}
		if am != bm {
			if am > bm {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Key, b.Key)
	})
	if len(sortedKeys) > topN {
		topKeys = sortedKeys[:topN]
	} else {
		topKeys = sortedKeys
	}
	if topKeys == nil {
		topKeys = []RedisKeySummary{}
	}
	return totalBytes, byType, byPrefix, topKeys
}

func scanRedisKeysUpTo(ctx context.Context, cli redis.UniversalClient, pattern string, maxKeys int) ([]string, error) {
	if strings.TrimSpace(pattern) == "" {
		pattern = "*"
	}
	if maxKeys <= 0 {
		maxKeys = 500
	}
	seen := make(map[string]bool, min(maxKeys, 512))
	keys := make([]string, 0, min(maxKeys, 512))
	var cursor uint64
	batchSize := int64(min(maxKeys, 500))
	if batchSize < 50 {
		batchSize = 50
	}

	for len(keys) < maxKeys {
		batch, nextCur, err := cli.Scan(ctx, cursor, pattern, batchSize).Result()
		if err != nil {
			return nil, classifyRedisErr(err)
		}
		for _, k := range batch {
			if !seen[k] {
				seen[k] = true
				keys = append(keys, k)
				if len(keys) >= maxKeys {
					break
				}
			}
		}
		if nextCur == 0 {
			break
		}
		cursor = nextCur
	}
	return keys, nil
}

// MemoryAnalyze samples Redis keys via non-blocking SCAN + MEMORY USAGE / TYPE / TTL pipelining.
func (r *redisKV) MemoryAnalyze(ctx context.Context, spec RedisMemoryAnalyzeSpec) (RedisMemoryAnalyzeResult, error) {
	start := time.Now()
	cli, _ := r.resolveClient(spec.DB)

	maxKeys := spec.MaxKeys
	if maxKeys <= 0 {
		maxKeys = 500
	}
	if maxKeys > redisMaxScanKeys {
		maxKeys = redisMaxScanKeys
	}
	topN := spec.TopN
	if topN <= 0 {
		topN = 20
	}
	if topN > 200 {
		topN = 200
	}

	keys, err := scanRedisKeysUpTo(ctx, cli, spec.Pattern, maxKeys)
	if err != nil {
		return RedisMemoryAnalyzeResult{}, err
	}

	summaries := make([]RedisKeySummary, 0, len(keys))
	const chunkSize = 200
	for off := 0; off < len(keys); off += chunkSize {
		end := min(off+chunkSize, len(keys))
		chunk := keys[off:end]
		pipe := cli.Pipeline()
		typeCmds := make([]*redis.StatusCmd, len(chunk))
		ttlCmds := make([]*redis.DurationCmd, len(chunk))
		memCmds := make([]*redis.IntCmd, len(chunk))
		for i, k := range chunk {
			typeCmds[i] = pipe.Type(ctx, k)
			ttlCmds[i] = pipe.TTL(ctx, k)
			memCmds[i] = pipe.MemoryUsage(ctx, k)
		}
		_, _ = pipe.Exec(ctx)

		for i, k := range chunk {
			kt := normalizeRedisType(typeCmds[i].Val())
			if kt == "none" {
				continue
			}
			ttl := normalizeRedisTTL(ttlCmds[i].Val())
			var memBytes int64
			if m, mErr := memCmds[i].Result(); mErr == nil && m >= 0 {
				memBytes = m
			} else {
				// Graceful fallback when MEMORY USAGE is disabled or unsupported on older servers
				memBytes = estimateRedisKeyBytes(ctx, cli, k, kt)
			}
			mb := memBytes
			summaries = append(summaries, RedisKeySummary{
				Key:         k,
				Type:        kt,
				TTLSeconds:  ttl,
				MemoryBytes: &mb,
			})
		}
	}

	totalBytes, byType, byPrefix, topKeys := AggregateRedisMemoryStats(summaries, topN)
	return RedisMemoryAnalyzeResult{
		ScannedKeys: len(summaries),
		TotalBytes:  totalBytes,
		ByType:      byType,
		ByPrefix:    byPrefix,
		TopKeys:     topKeys,
		ElapsedMs:   time.Since(start).Milliseconds(),
	}, nil
}

func estimateRedisKeyBytes(ctx context.Context, cli redis.UniversalClient, key, kt string) int64 {
	base := int64(64 + len(key))
	switch kt {
	case "string", "bitmap", "hll":
		if n, err := cli.StrLen(ctx, key).Result(); err == nil && n > 0 {
			return base + n
		}
	case "hash":
		if n, err := cli.HLen(ctx, key).Result(); err == nil && n > 0 {
			return base + n*64
		}
	case "list":
		if n, err := cli.LLen(ctx, key).Result(); err == nil && n > 0 {
			return base + n*48
		}
	case "set":
		if n, err := cli.SCard(ctx, key).Result(); err == nil && n > 0 {
			return base + n*48
		}
	case "zset", "geo":
		if n, err := cli.ZCard(ctx, key).Result(); err == nil && n > 0 {
			return base + n*64
		}
	case "stream":
		if n, err := cli.XLen(ctx, key).Result(); err == nil && n > 0 {
			return base + n*128
		}
	}
	return base
}

// --- Pure Go RESP2 Snapshot Codec & Replay Guard ---

// EncodeRESPCommand encodes a Redis command and arguments into canonical binary-safe RESP2 array framing.
func EncodeRESPCommand(args ...string) []byte {
	var b bytes.Buffer
	fmt.Fprintf(&b, "*%d\r\n", len(args))
	for _, a := range args {
		fmt.Fprintf(&b, "$%d\r\n", len(a))
		b.WriteString(a)
		b.WriteString("\r\n")
	}
	return b.Bytes()
}

// IsBlockedRedisReplayCommand reports whether a Redis command is forbidden during RESP snapshot import replay.
func IsBlockedRedisReplayCommand(cmd string) bool {
	switch strings.ToUpper(strings.TrimSpace(cmd)) {
	case "FLUSHALL", "FLUSHDB", "CONFIG", "SHUTDOWN", "DEBUG",
		"SLAVEOF", "REPLICAOF", "FAILOVER", "MODULE", "ACL",
		"SCRIPT", "EVAL", "EVALSHA", "EVAL_RO", "EVALSHA_RO", "FCALL", "FCALL_RO", "FUNCTION",
		"SAVE", "BGSAVE", "BGREWRITEAOF", "CLIENT", "CLUSTER", "MIGRATE", "SWAPDB",
		"AUTH", "SELECT", "MONITOR", "SYNC", "PSYNC", "REPLCONF":
		return true
	default:
		return false
	}
}

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

// StreamRESPCommands parses binary-safe RESP2 array frames (and inline fallback commands) from r.
func StreamRESPCommands(r io.Reader, fn func(cmd []string) error) (int64, error) {
	cr := &countingReader{r: r}
	br := bufio.NewReaderSize(cr, 64*1024)

	readCRLFLine := func() (string, error) {
		line, err := br.ReadString('\n')
		if err != nil && (!errors.Is(err, io.EOF) || len(line) == 0) {
			return "", err
		}
		line = strings.TrimSuffix(line, "\n")
		line = strings.TrimSuffix(line, "\r")
		return line, nil
	}

	for {
		b, err := br.Peek(1)
		if errors.Is(err, io.EOF) {
			return cr.n, nil
		}
		if err != nil {
			return cr.n, err
		}

		// Skip blank lines / leading whitespace between frames
		if b[0] == '\r' || b[0] == '\n' {
			_, _ = br.ReadByte()
			continue
		}

		if b[0] == '*' {
			hdr, err := readCRLFLine()
			if err != nil {
				return cr.n, rpc.Error("BAD_PARAMS", "RESP 快照数组头读取失败")
			}
			argc, err := strconv.Atoi(strings.TrimSpace(hdr[1:]))
			if err != nil || argc < 0 || argc > redisMaxRESPArgs {
				return cr.n, rpc.Error("BAD_PARAMS", "RESP 快照数组长度无效")
			}
			if argc == 0 {
				continue
			}
			cmd := make([]string, 0, argc)
			for i := 0; i < argc; i++ {
				lenLine, lErr := readCRLFLine()
				if lErr != nil || !strings.HasPrefix(lenLine, "$") {
					return cr.n, rpc.Error("BAD_PARAMS", "RESP 快照缺少批量字符串长度标记（$）")
				}
				nBytes, pErr := strconv.Atoi(strings.TrimSpace(lenLine[1:]))
				if pErr != nil || nBytes < -1 || nBytes > redisMaxRESPArgBytes {
					return cr.n, rpc.Error("BAD_PARAMS", "RESP 快照参数长度无效或超出上限")
				}
				if nBytes == -1 {
					cmd = append(cmd, "")
					continue
				}
				buf := make([]byte, nBytes)
				if _, rErr := io.ReadFull(br, buf); rErr != nil {
					return cr.n, rpc.Error("BAD_PARAMS", "RESP 快照参数内容不完整")
				}
				// Consume trailing \r\n (or \n)
				if next, pErr := br.ReadByte(); pErr == nil {
					if next == '\r' {
						_, _ = br.ReadByte()
					}
				}
				cmd = append(cmd, string(buf))
			}
			if len(cmd) > 0 {
				if err := fn(cmd); err != nil {
					return cr.n, err
				}
			}
			continue
		}

		// Inline fallback (skip comments starting with '#')
		line, err := readCRLFLine()
		if err != nil {
			return cr.n, err
		}
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		parts := sqlutil.SplitCommandArgs(trimmed)
		if len(parts) > 0 {
			if err := fn(parts); err != nil {
				return cr.n, err
			}
		}
	}
}

func (r *redisKV) writeKeyAsRESP(ctx context.Context, cli redis.UniversalClient, bw *bufio.Writer, key string) (bool, error) {
	ktRaw, err := cli.Type(ctx, key).Result()
	if err != nil {
		return false, classifyRedisErr(err)
	}
	kt := normalizeRedisType(ktRaw)
	if kt == "none" {
		return false, nil
	}

	writeCmd := func(args ...string) error {
		_, wErr := bw.Write(EncodeRESPCommand(args...))
		return wErr
	}

	switch kt {
	case "string", "bitmap", "hll":
		raw, gErr := cli.Get(ctx, key).Bytes()
		if gErr != nil {
			if errors.Is(gErr, redis.Nil) {
				return false, nil
			}
			return false, classifyRedisErr(gErr)
		}
		if err := writeCmd("SET", key, string(raw)); err != nil {
			return false, err
		}
	case "hash":
		m, hErr := cli.HGetAll(ctx, key).Result()
		if hErr != nil {
			return false, classifyRedisErr(hErr)
		}
		if len(m) == 0 {
			return false, nil
		}
		fields := make([]string, 0, len(m))
		for f := range m {
			fields = append(fields, f)
		}
		slices.Sort(fields)
		args := make([]string, 0, 2+len(fields)*2)
		args = append(args, "HSET", key)
		for _, f := range fields {
			args = append(args, f, m[f])
		}
		if err := writeCmd(args...); err != nil {
			return false, err
		}
	case "list":
		items, lErr := cli.LRange(ctx, key, 0, -1).Result()
		if lErr != nil {
			return false, classifyRedisErr(lErr)
		}
		if len(items) == 0 {
			return false, nil
		}
		args := make([]string, 0, 2+len(items))
		args = append(args, "RPUSH", key)
		args = append(args, items...)
		if err := writeCmd(args...); err != nil {
			return false, err
		}
	case "set":
		members, sErr := cli.SMembers(ctx, key).Result()
		if sErr != nil {
			return false, classifyRedisErr(sErr)
		}
		if len(members) == 0 {
			return false, nil
		}
		slices.Sort(members)
		args := make([]string, 0, 2+len(members))
		args = append(args, "SADD", key)
		args = append(args, members...)
		if err := writeCmd(args...); err != nil {
			return false, err
		}
	case "zset", "geo":
		zs, zErr := cli.ZRangeWithScores(ctx, key, 0, -1).Result()
		if zErr != nil {
			return false, classifyRedisErr(zErr)
		}
		if len(zs) == 0 {
			return false, nil
		}
		args := make([]string, 0, 2+len(zs)*2)
		args = append(args, "ZADD", key)
		for _, z := range zs {
			args = append(args, strconv.FormatFloat(z.Score, 'g', -1, 64), fmt.Sprint(z.Member))
		}
		if err := writeCmd(args...); err != nil {
			return false, err
		}
	case "stream":
		msgs, xErr := cli.XRange(ctx, key, "-", "+").Result()
		if xErr != nil {
			return false, classifyRedisErr(xErr)
		}
		if len(msgs) == 0 {
			return false, nil
		}
		for _, msg := range msgs {
			fKeys := make([]string, 0, len(msg.Values))
			for fk := range msg.Values {
				fKeys = append(fKeys, fk)
			}
			slices.Sort(fKeys)
			args := make([]string, 0, 3+len(fKeys)*2)
			args = append(args, "XADD", key, msg.ID)
			for _, fk := range fKeys {
				args = append(args, fk, fmt.Sprint(msg.Values[fk]))
			}
			if err := writeCmd(args...); err != nil {
				return false, err
			}
		}
	case "json":
		rawRes, jErr := cli.Do(ctx, "JSON.GET", key, "$").Result()
		if jErr != nil {
			rawRes, jErr = cli.Do(ctx, "JSON.GET", key).Result()
		}
		if jErr != nil {
			return false, classifyRedisErr(jErr)
		}
		if err := writeCmd("JSON.SET", key, "$", fmt.Sprint(rawRes)); err != nil {
			return false, err
		}
	default:
		return false, nil
	}

	if pttl, pErr := cli.PTTL(ctx, key).Result(); pErr == nil && pttl > 0 {
		ms := pttl.Milliseconds()
		if ms > 0 {
			if err := writeCmd("PEXPIRE", key, strconv.FormatInt(ms, 10)); err != nil {
				return false, err
			}
		}
	}
	return true, nil
}

// Snapshot executes BGSAVE, BGREWRITEAOF, RESP export, or RESP import with strict guardrails.
func (r *redisKV) Snapshot(ctx context.Context, spec RedisSnapshotSpec, readOnly bool) (RedisSnapshotResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(spec.Action))
	cli, _ := r.resolveClient(spec.DB)

	switch act {
	case "bgsave":
		if readOnly {
			return RedisSnapshotResult{}, rpc.Error("DB_READ_ONLY", "当前 Redis 会话处于只读模式，已拦截 BGSAVE 操作")
		}
		if !spec.Confirmed {
			return RedisSnapshotResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "执行 Redis BGSAVE 属于高危运维操作，请显式确认（confirmed: true）")
		}
		reply, err := cli.BgSave(ctx).Result()
		if err != nil {
			return RedisSnapshotResult{}, classifyRedisErr(err)
		}
		return RedisSnapshotResult{
			Action:    "bgsave",
			Summary:   "BGSAVE 已触发：" + reply,
			ElapsedMs: time.Since(start).Milliseconds(),
		}, nil

	case "bgrewriteaof":
		if readOnly {
			return RedisSnapshotResult{}, rpc.Error("DB_READ_ONLY", "当前 Redis 会话处于只读模式，已拦截 BGREWRITEAOF 操作")
		}
		if !spec.Confirmed {
			return RedisSnapshotResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "执行 Redis BGREWRITEAOF 属于高危运维操作，请显式确认（confirmed: true）")
		}
		reply, err := cli.BgRewriteAOF(ctx).Result()
		if err != nil {
			return RedisSnapshotResult{}, classifyRedisErr(err)
		}
		return RedisSnapshotResult{
			Action:    "bgrewriteaof",
			Summary:   "BGREWRITEAOF 已触发：" + reply,
			ElapsedMs: time.Since(start).Milliseconds(),
		}, nil

	case "export_resp":
		if strings.TrimSpace(spec.OutputToken) == "" {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "导出 RESP 快照需要指定本地输出路径")
		}
		dstPath := filepath.Clean(strings.TrimSpace(spec.OutputToken))
		if !filepath.IsAbs(dstPath) {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "RESP 导出路径无效")
		}
		dir, _ := filepath.Split(dstPath)
		root, err := os.OpenRoot(dir)
		if err != nil {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "无法访问 RESP 导出目录")
		}
		defer root.Close()

		keys, err := scanRedisKeysUpTo(ctx, cli, spec.Pattern, redisMaxSnapshotKeys)
		if err != nil {
			return RedisSnapshotResult{}, err
		}
		slices.Sort(keys)

		tmpLeaf := fmt.Sprintf(".rd-redis-snap-%s.tmp", rpc.ID()[:12])
		outFile, err := root.OpenFile(tmpLeaf, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0600)
		if err != nil {
			return RedisSnapshotResult{}, rpc.Error("INTERNAL", "无法创建 RESP 快照临时文件")
		}
		keep := false
		defer func() {
			if !keep {
				_ = root.Remove(tmpLeaf)
			}
		}()

		cw := &countingWriter{w: outFile}
		bw := bufio.NewWriterSize(cw, 64*1024)
		exportedKeys := 0
		for _, k := range keys {
			written, wErr := r.writeKeyAsRESP(ctx, cli, bw, k)
			if wErr != nil {
				_ = outFile.Close()
				return RedisSnapshotResult{}, wErr
			}
			if written {
				exportedKeys++
			}
		}
		if err := bw.Flush(); err != nil {
			_ = outFile.Close()
			return RedisSnapshotResult{}, rpc.Error("INTERNAL", "写入 RESP 快照缓冲失败")
		}
		if err := outFile.Close(); err != nil {
			return RedisSnapshotResult{}, rpc.Error("INTERNAL", "关闭 RESP 快照文件失败")
		}
		if err := os.Rename(filepath.Join(dir, tmpLeaf), dstPath); err != nil {
			return RedisSnapshotResult{}, rpc.Error("INTERNAL", "保存 RESP 快照文件失败")
		}
		keep = true
		kc := exportedKeys
		bp := cw.n
		return RedisSnapshotResult{
			Action:         "export_resp",
			Summary:        fmt.Sprintf("已导出 %d 个键至 RESP 快照文件", exportedKeys),
			KeyCount:       &kc,
			BytesProcessed: &bp,
			ElapsedMs:      time.Since(start).Milliseconds(),
		}, nil

	case "import_resp":
		if readOnly {
			return RedisSnapshotResult{}, rpc.Error("DB_READ_ONLY", "当前 Redis 会话处于只读模式，已拦截 RESP 快照导入")
		}
		if !spec.Confirmed {
			return RedisSnapshotResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "导入 RESP 快照将写入 Redis 数据，请显式确认（confirmed: true）")
		}
		if strings.TrimSpace(spec.FileToken) == "" {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "导入 RESP 快照需要指定本地快照文件")
		}
		srcPath := filepath.Clean(strings.TrimSpace(spec.FileToken))
		if !filepath.IsAbs(srcPath) {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "RESP 快照文件路径无效")
		}
		dir, leaf := filepath.Split(srcPath)
		root, err := os.OpenRoot(dir)
		if err != nil {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "无法打开 RESP 快照所在目录")
		}
		defer root.Close()
		info, err := root.Lstat(leaf)
		if err != nil || !info.Mode().IsRegular() {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "选定的 RESP 快照文件不存在或不是常规文件")
		}
		f, err := root.Open(leaf)
		if err != nil {
			return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "无法读取选定的 RESP 快照文件")
		}
		defer f.Close()

		seenKeys := map[string]bool{}
		skippedKeys := map[string]bool{}
		importedKeys := map[string]bool{}
		replayedCmds := 0

		bytesRead, err := StreamRESPCommands(f, func(cmd []string) error {
			if len(cmd) == 0 {
				return nil
			}
			verb := strings.ToUpper(strings.TrimSpace(cmd[0]))
			if IsBlockedRedisReplayCommand(verb) {
				return rpc.Error("DB_REDIS_COMMAND_BLOCKED", fmt.Sprintf("RESP 快照包含被安全护栏拦截的高危命令：%s", verb))
			}
			key := ""
			if len(cmd) >= 2 && isRedisKeyWriteVerb(verb) {
				key = cmd[1]
				if !seenKeys[key] {
					seenKeys[key] = true
					if !spec.ReplaceExisting {
						if exists, eErr := cli.Exists(ctx, key).Result(); eErr == nil && exists > 0 {
							skippedKeys[key] = true
							return nil
						}
					} else {
						_ = cli.Del(ctx, key).Err()
					}
				}
				if skippedKeys[key] {
					return nil
				}
				importedKeys[key] = true
			} else if len(cmd) >= 2 && (verb == "EXPIRE" || verb == "PEXPIRE" || verb == "EXPIREAT" || verb == "PEXPIREAT") {
				if skippedKeys[cmd[1]] {
					return nil
				}
			}

			args := make([]any, len(cmd))
			for i, s := range cmd {
				args[i] = s
			}
			if err := cli.Do(ctx, args...).Err(); err != nil && !errors.Is(err, redis.Nil) {
				return classifyRedisErr(err)
			}
			replayedCmds++
			return nil
		})
		if err != nil {
			return RedisSnapshotResult{}, err
		}
		kc := len(importedKeys)
		bp := bytesRead
		return RedisSnapshotResult{
			Action:         "import_resp",
			Summary:        fmt.Sprintf("已导入 %d 个键（执行 %d 条命令，跳过 %d 个已存在键）", kc, replayedCmds, len(skippedKeys)),
			KeyCount:       &kc,
			BytesProcessed: &bp,
			ElapsedMs:      time.Since(start).Milliseconds(),
		}, nil

	default:
		return RedisSnapshotResult{}, rpc.Error("BAD_PARAMS", "不支持的 Redis 快照操作："+act)
	}
}

func isRedisKeyWriteVerb(verb string) bool {
	switch verb {
	case "SET", "SETEX", "PSETEX", "SETNX", "HSET", "HMSET", "RPUSH", "LPUSH", "SADD", "ZADD", "XADD", "PFADD", "SETBIT", "GEOADD", "JSON.SET", "RESTORE":
		return true
	default:
		return false
	}
}

// --- Cross-Instance Redis Key Diff & Sync ---

// RedisKeyFingerprint summarizes a Redis key's type, TTL, and content digest for cross-instance comparison.
type RedisKeyFingerprint struct {
	Type   string
	TTL    int64
	Digest string
}

// ComputeRedisKeyDiff computes sorted per-key diff items and summary stats from source and target fingerprints.
func ComputeRedisKeyDiff(src, dst map[string]RedisKeyFingerprint) ([]RedisKeyDiffItem, RedisKeySyncStats) {
	allKeys := make(map[string]bool, len(src)+len(dst))
	for k := range src {
		allKeys[k] = true
	}
	for k := range dst {
		allKeys[k] = true
	}
	ordered := make([]string, 0, len(allKeys))
	for k := range allKeys {
		ordered = append(ordered, k)
	}
	slices.Sort(ordered)

	items := make([]RedisKeyDiffItem, 0, len(ordered))
	var stats RedisKeySyncStats

	for _, k := range ordered {
		sf, inSrc := src[k]
		df, inDst := dst[k]
		switch {
		case inSrc && !inDst:
			stats.OnlySource++
			sttl := sf.TTL
			items = append(items, RedisKeyDiffItem{
				Key:        k,
				Status:     "only_source",
				SourceType: sf.Type,
				SourceTTL:  &sttl,
			})
		case !inSrc && inDst:
			stats.OnlyTarget++
			dttl := df.TTL
			items = append(items, RedisKeyDiffItem{
				Key:        k,
				Status:     "only_target",
				TargetType: df.Type,
				TargetTTL:  &dttl,
			})
		default:
			sttl := sf.TTL
			dttl := df.TTL
			if sf.Type == df.Type && sf.Digest == df.Digest {
				stats.Same++
				items = append(items, RedisKeyDiffItem{
					Key:        k,
					Status:     "same",
					SourceType: sf.Type,
					TargetType: df.Type,
					SourceTTL:  &sttl,
					TargetTTL:  &dttl,
				})
			} else {
				stats.Different++
				items = append(items, RedisKeyDiffItem{
					Key:        k,
					Status:     "different",
					SourceType: sf.Type,
					TargetType: df.Type,
					SourceTTL:  &sttl,
					TargetTTL:  &dttl,
				})
			}
		}
	}
	return items, stats
}

func computeRedisKeyDigest(ctx context.Context, cli redis.UniversalClient, key, kt string) string {
	// Prefer canonical typed value digest over RDB DUMP so different Redis major versions compare accurately.
	h := sha256.New()
	_, _ = io.WriteString(h, kt+"\x00")
	switch kt {
	case "string", "bitmap", "hll":
		if raw, err := cli.Get(ctx, key).Bytes(); err == nil {
			h.Write(raw)
			return hex.EncodeToString(h.Sum(nil))
		}
	case "hash":
		if m, err := cli.HGetAll(ctx, key).Result(); err == nil {
			ks := make([]string, 0, len(m))
			for f := range m {
				ks = append(ks, f)
			}
			slices.Sort(ks)
			for _, f := range ks {
				_, _ = io.WriteString(h, f+"\x00"+m[f]+"\x00")
			}
			return hex.EncodeToString(h.Sum(nil))
		}
	case "list":
		if items, err := cli.LRange(ctx, key, 0, -1).Result(); err == nil {
			for _, it := range items {
				_, _ = io.WriteString(h, it+"\x00")
			}
			return hex.EncodeToString(h.Sum(nil))
		}
	case "set":
		if members, err := cli.SMembers(ctx, key).Result(); err == nil {
			slices.Sort(members)
			for _, m := range members {
				_, _ = io.WriteString(h, m+"\x00")
			}
			return hex.EncodeToString(h.Sum(nil))
		}
	case "zset", "geo":
		if zs, err := cli.ZRangeWithScores(ctx, key, 0, -1).Result(); err == nil {
			for _, z := range zs {
				_, _ = fmt.Fprintf(h, "%v:%.17g\x00", z.Member, z.Score)
			}
			return hex.EncodeToString(h.Sum(nil))
		}
	case "stream":
		if msgs, err := cli.XRange(ctx, key, "-", "+").Result(); err == nil {
			for _, msg := range msgs {
				_, _ = io.WriteString(h, msg.ID+"\x00")
				fks := make([]string, 0, len(msg.Values))
				for fk := range msg.Values {
					fks = append(fks, fk)
				}
				slices.Sort(fks)
				for _, fk := range fks {
					_, _ = fmt.Fprintf(h, "%s=%v\x00", fk, msg.Values[fk])
				}
			}
			return hex.EncodeToString(h.Sum(nil))
		}
	case "json":
		if raw, err := cli.Do(ctx, "JSON.GET", key, "$").Result(); err == nil {
			_, _ = io.WriteString(h, fmt.Sprint(raw))
			return hex.EncodeToString(h.Sum(nil))
		}
	}
	if dump, err := cli.Dump(ctx, key).Result(); err == nil {
		_, _ = io.WriteString(h, dump)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func collectRedisFingerprints(ctx context.Context, cli redis.UniversalClient, keys []string) (map[string]RedisKeyFingerprint, error) {
	out := make(map[string]RedisKeyFingerprint, len(keys))
	for _, k := range keys {
		ktRaw, err := cli.Type(ctx, k).Result()
		if err != nil {
			return nil, classifyRedisErr(err)
		}
		kt := normalizeRedisType(ktRaw)
		if kt == "none" {
			continue
		}
		ttlDur, _ := cli.TTL(ctx, k).Result()
		out[k] = RedisKeyFingerprint{
			Type:   kt,
			TTL:    normalizeRedisTTL(ttlDur),
			Digest: computeRedisKeyDigest(ctx, cli, k, kt),
		}
	}
	return out, nil
}

func (r *redisKV) transferSingleRedisKey(ctx context.Context, srcCli, dstCli redis.UniversalClient, key string, replaceExisting, preserveTTL bool) error {
	var ttlDur time.Duration
	if preserveTTL {
		if pttl, pErr := srcCli.PTTL(ctx, key).Result(); pErr == nil && pttl > 0 {
			ttlDur = pttl
		}
	}

	// Fast path: DUMP + RESTORE when both instances support it cleanly
	if dumpVal, dErr := srcCli.Dump(ctx, key).Result(); dErr == nil && dumpVal != "" {
		var rErr error
		if replaceExisting {
			rErr = dstCli.RestoreReplace(ctx, key, ttlDur, dumpVal).Err()
		} else {
			rErr = dstCli.Restore(ctx, key, ttlDur, dumpVal).Err()
		}
		if rErr == nil {
			return nil
		}
	}

	// Fallback path: pure typed copy (works across Redis versions and when DUMP/RESTORE is restricted)
	var buf bytes.Buffer
	bw := bufio.NewWriter(&buf)
	written, err := r.writeKeyAsRESP(ctx, srcCli, bw, key)
	if err != nil {
		return err
	}
	if !written {
		return nil
	}
	if err := bw.Flush(); err != nil {
		return err
	}
	if replaceExisting {
		_ = dstCli.Del(ctx, key).Err()
	}
	_, err = StreamRESPCommands(&buf, func(cmd []string) error {
		if len(cmd) == 0 {
			return nil
		}
		verb := strings.ToUpper(strings.TrimSpace(cmd[0]))
		if !preserveTTL && (verb == "PEXPIRE" || verb == "EXPIRE") {
			return nil
		}
		args := make([]any, len(cmd))
		for i, s := range cmd {
			args[i] = s
		}
		return dstCli.Do(ctx, args...).Err()
	})
	if err != nil {
		return classifyRedisErr(err)
	}
	return nil
}

// KeySync compares keys between two Redis connections or transfers selected/matching keys.
func (r *redisKV) KeySync(ctx context.Context, target KVExecutor, opts RedisKeySyncOptions, targetReadOnly bool) (RedisKeySyncResult, error) {
	start := time.Now()
	act := strings.ToLower(strings.TrimSpace(opts.Action))
	if act != "diff" && act != "transfer" {
		return RedisKeySyncResult{}, rpc.Error("BAD_PARAMS", "Redis 键同步操作（action）仅支持 diff 或 transfer")
	}
	if act == "transfer" {
		if targetReadOnly {
			return RedisKeySyncResult{}, rpc.Error("DB_READ_ONLY", "目标 Redis 连接处于只读模式，已拦截键同步写入")
		}
		if !opts.Confirmed {
			return RedisKeySyncResult{}, rpc.Error("DB_CONFIRM_REQUIRED", "跨实例同步写入 Redis 键前必须显式确认（confirmed: true）")
		}
	}

	dstKV, ok := target.(*redisKV)
	if !ok || dstKV == nil {
		return RedisKeySyncResult{}, rpc.Error("DB_ENGINE_UNSUPPORTED", "目标连接不是有效的 Redis 连接")
	}

	srcCli, _ := r.resolveClient(opts.SourceDB)
	dstCli, _ := dstKV.resolveClient(opts.TargetDB)

	maxKeys := opts.MaxKeys
	if maxKeys <= 0 {
		maxKeys = 500
	}
	if maxKeys > redisMaxScanKeys {
		maxKeys = redisMaxScanKeys
	}

	var srcKeys, dstKeys []string
	var err error
	if len(opts.Keys) > 0 {
		dedup := map[string]bool{}
		for _, k := range opts.Keys {
			if k != "" && !dedup[k] {
				dedup[k] = true
				srcKeys = append(srcKeys, k)
			}
		}
		dstKeys = srcKeys
	} else {
		srcKeys, err = scanRedisKeysUpTo(ctx, srcCli, opts.Pattern, maxKeys)
		if err != nil {
			return RedisKeySyncResult{}, err
		}
		dstKeys, err = scanRedisKeysUpTo(ctx, dstCli, opts.Pattern, maxKeys)
		if err != nil {
			return RedisKeySyncResult{}, err
		}
	}

	// Build union key list so fingerprints cover keys existing on either side
	unionSet := make(map[string]bool, len(srcKeys)+len(dstKeys))
	for _, k := range srcKeys {
		unionSet[k] = true
	}
	for _, k := range dstKeys {
		unionSet[k] = true
	}
	unionKeys := make([]string, 0, len(unionSet))
	for k := range unionSet {
		unionKeys = append(unionKeys, k)
	}
	slices.Sort(unionKeys)

	srcFP, err := collectRedisFingerprints(ctx, srcCli, unionKeys)
	if err != nil {
		return RedisKeySyncResult{}, err
	}
	dstFP, err := collectRedisFingerprints(ctx, dstCli, unionKeys)
	if err != nil {
		return RedisKeySyncResult{}, err
	}

	items, stats := ComputeRedisKeyDiff(srcFP, dstFP)
	transferred := 0
	skipped := 0

	if act == "transfer" {
		for _, it := range items {
			switch it.Status {
			case "only_source":
				if err := r.transferSingleRedisKey(ctx, srcCli, dstCli, it.Key, opts.ReplaceExisting, opts.PreserveTTL); err != nil {
					return RedisKeySyncResult{}, err
				}
				transferred++
			case "different":
				if !opts.ReplaceExisting {
					skipped++
					continue
				}
				if err := r.transferSingleRedisKey(ctx, srcCli, dstCli, it.Key, true, opts.PreserveTTL); err != nil {
					return RedisKeySyncResult{}, err
				}
				transferred++
			case "same":
				skipped++
			}
		}
	}

	return RedisKeySyncResult{
		Action:      act,
		Items:       items,
		Transferred: &transferred,
		Skipped:     &skipped,
		Stats:       stats,
		ElapsedMs:   time.Since(start).Milliseconds(),
	}, nil
}
