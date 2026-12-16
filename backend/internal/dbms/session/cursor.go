package session

import (
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"sync"

	"remoteinstaller.local/core/internal/dbms/driver"
	"remoteinstaller.local/core/internal/rpc"
)

const (
	maxStoredCells      = 256
	maxStoredCellsBytes = 64 * 1024 * 1024 // 64 MiB total in-memory LOB cache
	maxActiveCursors    = 64
	defaultFetchRows    = 200
)

// ReadCellResult mirrors DbQueryReadCellResult in packages/protocol/index.ts.
type ReadCellResult struct {
	CellID     string `json:"cellId"`
	Offset     int    `json:"offset"`
	Length     int    `json:"length"`
	TotalBytes int64  `json:"totalBytes"`
	HasMore    bool   `json:"hasMore"`
	Encoding   string `json:"encoding"`
	Data       string `json:"data,omitempty"`
	MimeHint   string `json:"mimeHint,omitempty"`
	Exported   bool   `json:"exported,omitempty"`
}

type storedCell struct {
	id        string
	sessionID string
	data      []byte
	binary    bool
	mimeHint  string
}

// CellStore holds oversized text/binary cell payloads in bounded memory so they can
// be read in offset chunks via db.query.readCell or streamed to an authorized local file.
type CellStore struct {
	mu         sync.Mutex
	cells      map[string]*storedCell
	order      []string
	totalBytes int64
}

// NewCellStore creates a bounded CellStore.
func NewCellStore() *CellStore {
	return &CellStore{
		cells: make(map[string]*storedCell),
	}
}

// Register saves a cell payload and returns its opaque cellId.
func (s *CellStore) Register(sessionID string, data []byte, binary bool, mimeHint string) string {
	cp := make([]byte, len(data))
	copy(cp, data)
	id := "cell-" + rpc.ID()[:16]

	s.mu.Lock()
	defer s.mu.Unlock()
	s.evictIfNeededLocked(int64(len(cp)))
	s.cells[id] = &storedCell{
		id:        id,
		sessionID: sessionID,
		data:      cp,
		binary:    binary,
		mimeHint:  mimeHint,
	}
	s.order = append(s.order, id)
	s.totalBytes += int64(len(cp))
	return id
}

func (s *CellStore) evictIfNeededLocked(incoming int64) {
	for len(s.order) > 0 && (len(s.cells) >= maxStoredCells || s.totalBytes+incoming > maxStoredCellsBytes) {
		oldest := s.order[0]
		s.order = s.order[1:]
		if c, ok := s.cells[oldest]; ok {
			s.totalBytes -= int64(len(c.data))
			delete(s.cells, oldest)
		}
	}
}

// ReadSlice returns an encoded byte slice starting at offset, strictly bounded to <= 512 KiB.
func (s *CellStore) ReadSlice(cellID string, offset, length int, encoding string) (ReadCellResult, error) {
	s.mu.Lock()
	c, ok := s.cells[cellID]
	s.mu.Unlock()
	if !ok {
		return ReadCellResult{}, rpc.Error("DB_CELL_NOT_FOUND", "找不到指定的单元格大对象缓存，请重新执行查询")
	}
	total := len(c.data)
	if offset < 0 {
		offset = 0
	}
	if offset > total {
		offset = total
	}

	enc := encoding
	if enc == "" {
		if c.binary {
			enc = "hex"
		} else {
			enc = "utf8"
		}
	}

	// Cap raw slice size so encoded representation stays strictly below MaxChunkFrameBytes
	maxRaw := 128 * 1024
	switch enc {
	case "hex":
		maxRaw = (MaxChunkFrameBytes - 4096) / 2
	case "base64":
		maxRaw = ((MaxChunkFrameBytes - 4096) / 4) * 3
	case "utf8":
		maxRaw = MaxChunkFrameBytes - 4096
	default:
		return ReadCellResult{}, rpc.Error("BAD_PARAMS", "不支持的大对象编码格式")
	}
	if length <= 0 {
		length = 64 * 1024
	}
	if length > maxRaw {
		length = maxRaw
	}

	end := min(offset+length, total)
	chunk := c.data[offset:end]
	var encoded string
	switch enc {
	case "hex":
		encoded = hex.EncodeToString(chunk)
	case "base64":
		encoded = base64.StdEncoding.EncodeToString(chunk)
	default:
		encoded = string(chunk)
	}
	return ReadCellResult{
		CellID:     cellID,
		Offset:     offset,
		Length:     len(chunk),
		TotalBytes: int64(total),
		HasMore:    end < total,
		Encoding:   enc,
		Data:       encoded,
		MimeHint:   c.mimeHint,
	}, nil
}

// ExportToFile writes the complete cell payload atomically to an authorized local path.
func (s *CellStore) ExportToFile(cellID, destPath string) (ReadCellResult, error) {
	if destPath == "" || !filepath.IsAbs(destPath) {
		return ReadCellResult{}, rpc.Error("BAD_PARAMS", "导出路径无效")
	}
	s.mu.Lock()
	c, ok := s.cells[cellID]
	s.mu.Unlock()
	if !ok {
		return ReadCellResult{}, rpc.Error("DB_CELL_NOT_FOUND", "找不到指定的单元格大对象缓存，请重新执行查询")
	}

	dir := filepath.Dir(destPath)
	tmp, err := os.CreateTemp(dir, ".rd-lob-*.tmp")
	if err != nil {
		return ReadCellResult{}, rpc.Error("INTERNAL", "无法创建大对象导出临时文件")
	}
	tmpPath := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	_ = tmp.Chmod(0600)
	if _, err := tmp.Write(c.data); err != nil {
		_ = tmp.Close()
		return ReadCellResult{}, rpc.Error("INTERNAL", "写入大对象导出文件失败")
	}
	if err := tmp.Close(); err != nil {
		return ReadCellResult{}, rpc.Error("INTERNAL", "关闭大对象导出文件失败")
	}
	if err := os.Rename(tmpPath, destPath); err != nil {
		return ReadCellResult{}, rpc.Error("INTERNAL", "保存大对象导出文件失败")
	}
	cleanup = false

	enc := "utf8"
	if c.binary {
		enc = "hex"
	}
	return ReadCellResult{
		CellID:     cellID,
		Offset:     0,
		Length:     len(c.data),
		TotalBytes: int64(len(c.data)),
		HasMore:    false,
		Encoding:   enc,
		MimeHint:   c.mimeHint,
		Exported:   true,
	}, nil
}

// DropSession evicts all cells belonging to a closed session.
func (s *CellStore) DropSession(sessionID string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := s.order[:0]
	for _, id := range s.order {
		c, ok := s.cells[id]
		if !ok {
			continue
		}
		if c.sessionID == sessionID {
			s.totalBytes -= int64(len(c.data))
			delete(s.cells, id)
			continue
		}
		kept = append(kept, id)
	}
	s.order = kept
}

// Clear drops all cached cells.
func (s *CellStore) Clear() {
	s.mu.Lock()
	clear(s.cells)
	s.order = nil
	s.totalBytes = 0
	s.mu.Unlock()
}

type activeCursor struct {
	id          string
	sessionID   string
	executionID string
	resultIndex int
	stream      driver.RowStream
	onClose     func()
	offset      int
	mu          sync.Mutex
	closed      bool
}

// CursorRegistry manages open streaming query cursors for paginated db.query.fetchMore.
type CursorRegistry struct {
	cells   *CellStore
	mu      sync.Mutex
	cursors map[string]*activeCursor
	order   []string
}

// NewCursorRegistry creates a CursorRegistry linked to cells.
func NewCursorRegistry(cells *CellStore) *CursorRegistry {
	return &CursorRegistry{
		cells:   cells,
		cursors: make(map[string]*activeCursor),
	}
}

// Register tracks an open RowStream and returns its cursorId.
// Optional onClose is invoked once when the cursor finishes or is closed.
func (r *CursorRegistry) Register(sessionID, executionID string, resultIndex int, stream driver.RowStream, initialOffset int, onClose func()) string {
	id := "cur-" + rpc.ID()[:16]
	cur := &activeCursor{
		id:          id,
		sessionID:   sessionID,
		executionID: executionID,
		resultIndex: resultIndex,
		stream:      stream,
		onClose:     onClose,
		offset:      initialOffset,
	}

	var evicted *activeCursor
	r.mu.Lock()
	if len(r.cursors) >= maxActiveCursors && len(r.order) > 0 {
		oldID := r.order[0]
		r.order = r.order[1:]
		evicted = r.cursors[oldID]
		delete(r.cursors, oldID)
	}
	r.cursors[id] = cur
	r.order = append(r.order, id)
	r.mu.Unlock()

	if evicted != nil {
		evicted.close()
	}
	return id
}

// FetchMore pulls the next chunk of rows bounded by both maxRows and maxBytes (<= 512 KiB).
func (r *CursorRegistry) FetchMore(cursorID string, maxRows, maxBytes int) (QueryRowChunk, error) {
	r.mu.Lock()
	cur, ok := r.cursors[cursorID]
	r.mu.Unlock()
	if !ok {
		return QueryRowChunk{}, rpc.Error("DB_CURSOR_NOT_FOUND", "查询结果游标已关闭或已失效，请重新执行查询")
	}

	if maxRows <= 0 {
		maxRows = defaultFetchRows
	}
	if maxRows > 10000 {
		maxRows = 10000
	}
	if maxBytes <= 0 || maxBytes > MaxChunkFrameBytes {
		maxBytes = MaxChunkFrameBytes
	}
	byteBudget := maxBytes - 4096
	if byteBudget < 4096 {
		byteBudget = 4096
	}

	cur.mu.Lock()
	defer cur.mu.Unlock()
	if cur.closed {
		return QueryRowChunk{}, rpc.Error("DB_CURSOR_NOT_FOUND", "查询结果游标已关闭")
	}

	reg := func(data []byte, binary bool, mime string) string {
		return r.cells.Register(cur.sessionID, data, binary, mime)
	}

	startOffset := cur.offset
	rows := make([][]any, 0, min(maxRows, 256))
	usedBytes := 512
	hasMore := false

	for len(rows) < maxRows {
		if !cur.stream.Next() {
			break
		}
		row, err := cur.stream.ScanRow(reg)
		if err != nil {
			cur.closeLocked()
			r.remove(cursorID)
			return QueryRowChunk{}, err
		}
		rowBytes := driver.EstimateRowJSONBytes(row)
		rows = append(rows, row)
		cur.offset++
		usedBytes += rowBytes
		if usedBytes >= byteBudget {
			hasMore = true
			break
		}
	}
	if err := cur.stream.Err(); err != nil {
		cur.closeLocked()
		r.remove(cursorID)
		return QueryRowChunk{}, err
	}
	if !hasMore && len(rows) == maxRows {
		// Peek whether more rows remain? Keep cursor open and let next fetch confirm EOF,
		// so we don't accidentally drop a row or require extra buffering.
		hasMore = true
	}
	if !hasMore {
		cur.closeLocked()
		r.remove(cursorID)
	}

	cid := cursorID
	if !hasMore {
		cid = ""
	}
	return QueryRowChunk{
		ExecutionID: cur.executionID,
		ResultIndex: cur.resultIndex,
		CursorID:    cid,
		Offset:      startOffset,
		Rows:        rows,
		HasMore:     hasMore,
	}, nil
}

// Close closes a specific cursor by ID.
func (r *CursorRegistry) Close(cursorID string) bool {
	r.mu.Lock()
	cur, ok := r.cursors[cursorID]
	if ok {
		delete(r.cursors, cursorID)
	}
	r.mu.Unlock()
	if ok {
		cur.close()
	}
	return ok
}

// CloseSession closes all cursors associated with sessionID.
func (r *CursorRegistry) CloseSession(sessionID string) {
	var toClose []*activeCursor
	r.mu.Lock()
	for id, cur := range r.cursors {
		if cur.sessionID == sessionID {
			toClose = append(toClose, cur)
			delete(r.cursors, id)
		}
	}
	r.mu.Unlock()
	for _, cur := range toClose {
		cur.close()
	}
}

// CloseAll closes all active cursors.
func (r *CursorRegistry) CloseAll() {
	r.mu.Lock()
	all := make([]*activeCursor, 0, len(r.cursors))
	for id, cur := range r.cursors {
		all = append(all, cur)
		delete(r.cursors, id)
	}
	r.order = nil
	r.mu.Unlock()
	for _, cur := range all {
		cur.close()
	}
}

func (r *CursorRegistry) remove(cursorID string) {
	r.mu.Lock()
	delete(r.cursors, cursorID)
	r.mu.Unlock()
}

func (c *activeCursor) close() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.closeLocked()
}

func (c *activeCursor) closeLocked() {
	if c.closed {
		return
	}
	c.closed = true
	if c.stream != nil {
		_ = c.stream.Close()
	}
	if c.onClose != nil {
		c.onClose()
		c.onClose = nil
	}
}
