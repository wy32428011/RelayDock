package dbms

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"path/filepath"
	"strings"
	"time"

	"github.com/pkg/sftp"

	"remoteinstaller.local/core/internal/dbms/ioengine"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// RemoteSQLiteSyncResult mirrors DbSqliteRemoteSyncResult in packages/protocol/index.ts.
type RemoteSQLiteSyncResult struct {
	LocalPathReady      bool   `json:"localPathReady"`
	RemotePath          string `json:"remotePath"`
	RemoteSHA256        string `json:"remoteSha256"`
	LocalSHA256         string `json:"localSha256"`
	HasWal              bool   `json:"hasWal"`
	Dirty               bool   `json:"dirty"`
	ReadOnlyRecommended bool   `json:"readOnlyRecommended"`
	SyncedAt            string `json:"syncedAt,omitempty"`
}

type remoteSQLiteSyncMeta struct {
	RemotePath           string `json:"remotePath"`
	BaselineRemoteSHA256 string `json:"baselineRemoteSha256"`
	SyncedAt             string `json:"syncedAt"`
	HasWal               bool   `json:"hasWal"`
}

// remoteSFTPFS abstracts the SFTP operations needed for remote SQLite sync (enabling clean unit test mocks).
type remoteSFTPFS interface {
	Stat(p string) (os.FileInfo, error)
	Open(p string) (io.ReadCloser, error)
	Create(p string) (io.WriteCloser, error)
	Rename(oldPath, newPath string) error
	Remove(p string) error
	Close() error
}

type realSFTPFS struct {
	client  *sftp.Client
	release func()
}

func (r *realSFTPFS) Stat(p string) (os.FileInfo, error)      { return r.client.Stat(p) }
func (r *realSFTPFS) Open(p string) (io.ReadCloser, error)    { return r.client.Open(p) }
func (r *realSFTPFS) Create(p string) (io.WriteCloser, error) { return r.client.Create(p) }
func (r *realSFTPFS) Remove(p string) error                   { return r.client.Remove(p) }
func (r *realSFTPFS) Rename(oldPath, newPath string) error {
	if err := r.client.PosixRename(oldPath, newPath); err == nil {
		return nil
	}
	return r.client.Rename(oldPath, newPath)
}
func (r *realSFTPFS) Close() error {
	err := r.client.Close()
	if r.release != nil {
		r.release()
	}
	return err
}

func (s *Service) openRemoteSFTP(ctx context.Context, host state.Host) (remoteSFTPFS, error) {
	if s.sftpOpener != nil {
		return s.sftpOpener(ctx, host)
	}
	if s.rem == nil {
		return nil, rpc.Error("INTERNAL", "远端 SSH/SFTP 服务未初始化")
	}
	sshClient, release, err := s.rem.DialSSHClient(ctx, host)
	if err != nil {
		return nil, err
	}
	sc, err := sftp.NewClient(sshClient)
	if err != nil {
		release()
		return nil, rpc.Error("DB_SSH_TUNNEL_FAILED", "无法在远端主机上初始化 SFTP 子系统")
	}
	return &realSFTPFS{client: sc, release: release}, nil
}

func (s *Service) remoteSQLiteDir(connID string) string {
	return filepath.Join(s.dataDir, "tmp", "db-remote-sqlite", connID)
}

func (s *Service) remoteSQLiteSnapshotPath(connID string) string {
	return filepath.Join(s.remoteSQLiteDir(connID), "snapshot.db")
}

func (s *Service) remoteSQLiteMetaPath(connID string) string {
	return filepath.Join(s.remoteSQLiteDir(connID), "sync_meta.json")
}

func loadRemoteSQLiteMeta(metaPath string) remoteSQLiteSyncMeta {
	var m remoteSQLiteSyncMeta
	if raw, err := os.ReadFile(metaPath); err == nil {
		_ = json.Unmarshal(raw, &m)
	}
	return m
}

func saveRemoteSQLiteMeta(metaPath string, m remoteSQLiteSyncMeta) error {
	raw, err := json.MarshalIndent(m, "", "  ")
	if err != nil {
		return err
	}
	return os.WriteFile(metaPath, raw, 0600)
}

func sha256Reader(r io.Reader) (string, int64, error) {
	h := sha256.New()
	n, err := io.CopyBuffer(h, r, make([]byte, ioengine.StreamBufSize))
	if err != nil {
		return "", n, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

func sha256LocalFile(p string) (string, bool, error) {
	f, err := os.Open(p)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", false, nil
		}
		return "", false, err
	}
	defer f.Close()
	sum, _, err := sha256Reader(f)
	if err != nil {
		return "", false, err
	}
	return sum, true, nil
}

func sha256RemoteFile(fs remoteSFTPFS, remotePath string) (string, error) {
	rf, err := fs.Open(remotePath)
	if err != nil {
		return "", rpc.Error("DB_CONNECT_FAILED", fmt.Sprintf("无法读取远端 SQLite 文件 %s", remotePath))
	}
	defer rf.Close()
	sum, _, err := sha256Reader(rf)
	if err != nil {
		return "", rpc.Error("DB_CONNECT_FAILED", "计算远端 SQLite 文件 SHA-256 校验和失败")
	}
	return sum, nil
}

func detectRemoteWAL(fs remoteSFTPFS, remotePath string) (hasWal bool, hasShm bool) {
	if fi, err := fs.Stat(remotePath + "-wal"); err == nil && fi.Mode().IsRegular() && fi.Size() > 0 {
		hasWal = true
	}
	if fi, err := fs.Stat(remotePath + "-shm"); err == nil && fi.Mode().IsRegular() {
		hasShm = true
	}
	return hasWal, hasShm
}

func pullRemoteSidecar(fs remoteSFTPFS, remotePath, localPath string) {
	rf, err := fs.Open(remotePath)
	if err != nil {
		_ = os.Remove(localPath)
		return
	}
	defer rf.Close()
	tmp := localPath + ".tmp"
	lf, err := os.OpenFile(tmp, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return
	}
	_, copyErr := io.CopyBuffer(lf, rf, make([]byte, ioengine.StreamBufSize))
	closeErr := lf.Close()
	if copyErr != nil || closeErr != nil {
		_ = os.Remove(tmp)
		return
	}
	_ = os.Rename(tmp, localPath)
}

func checkpointLocalSQLiteWAL(snapshotPath string) {
	if _, err := os.Stat(snapshotPath + "-wal"); err != nil {
		return
	}
	db, err := sql.Open("sqlite", snapshotPath)
	if err != nil {
		return
	}
	defer db.Close()
	_, _ = db.Exec(`PRAGMA wal_checkpoint(TRUNCATE)`)
}

// remoteSQLiteSync implements db.sqlite.remoteSync (pull | push | status).
func (s *Service) remoteSQLiteSync(ctx context.Context, connID, action string, forceOverwrite bool) (RemoteSQLiteSyncResult, error) {
	action = strings.ToLower(strings.TrimSpace(action))
	switch action {
	case "pull", "push", "status":
	default:
		return RemoteSQLiteSyncResult{}, rpc.Error("BAD_PARAMS", "不支持的远端 SQLite 同步操作（支持 pull、push、status）")
	}

	conn, err := s.store.GetDbConnection(ctx, connID)
	if err != nil {
		return RemoteSQLiteSyncResult{}, err
	}
	if conn.Engine != "sqlite" || conn.TransportMode != "relaydock_host" || strings.TrimSpace(conn.RemoteFilePath) == "" || strings.TrimSpace(conn.SshHostID) == "" {
		return RemoteSQLiteSyncResult{}, rpc.Error("BAD_PARAMS", "该连接不是经 RelayDock 主机管理的远端 SQLite 连接")
	}
	remotePath := strings.TrimSpace(conn.RemoteFilePath)
	if strings.ContainsAny(remotePath, "\x00\r\n") {
		return RemoteSQLiteSyncResult{}, rpc.Error("BAD_PARAMS", "远端 SQLite 文件路径包含非法字符")
	}

	if action == "push" && conn.ReadOnly {
		return RemoteSQLiteSyncResult{}, rpc.Error("DB_READ_ONLY", "当前远端 SQLite 连接处于只读模式，禁止将本地修改写回远端服务器")
	}

	host, err := s.store.Host(ctx, conn.SshHostID)
	if err != nil {
		return RemoteSQLiteSyncResult{}, err
	}

	fs, err := s.openRemoteSFTP(ctx, host)
	if err != nil {
		return RemoteSQLiteSyncResult{}, err
	}
	defer fs.Close()

	// Verify remote file exists & check WAL sidecars
	rInfo, err := fs.Stat(remotePath)
	if err != nil || !rInfo.Mode().IsRegular() {
		return RemoteSQLiteSyncResult{}, rpc.Error("DB_CONNECT_FAILED", fmt.Sprintf("远端主机上不存在指定的 SQLite 文件：%s", remotePath))
	}
	hasWal, hasShm := detectRemoteWAL(fs, remotePath)
	remoteSHA, err := sha256RemoteFile(fs, remotePath)
	if err != nil {
		return RemoteSQLiteSyncResult{}, err
	}

	localDir := s.remoteSQLiteDir(conn.ID)
	localSnap := s.remoteSQLiteSnapshotPath(conn.ID)
	metaPath := s.remoteSQLiteMetaPath(conn.ID)
	meta := loadRemoteSQLiteMeta(metaPath)

	localSHA, localReady, err := sha256LocalFile(localSnap)
	if err != nil {
		return RemoteSQLiteSyncResult{}, rpc.Error("INTERNAL", "校验本地 SQLite 同步快照失败")
	}

	switch action {
	case "status":
		dirty := localReady && meta.BaselineRemoteSHA256 != "" && localSHA != meta.BaselineRemoteSHA256
		return RemoteSQLiteSyncResult{
			LocalPathReady:      localReady,
			RemotePath:          remotePath,
			RemoteSHA256:        remoteSHA,
			LocalSHA256:         localSHA,
			HasWal:              hasWal,
			Dirty:               dirty,
			ReadOnlyRecommended: hasWal,
			SyncedAt:            meta.SyncedAt,
		}, nil

	case "pull":
		// Evict open MetaPool before swapping the snapshot file.
		s.sessions.Pools.Evict(conn.ID)

		if err := os.MkdirAll(localDir, 0700); err != nil {
			return RemoteSQLiteSyncResult{}, rpc.Error("INTERNAL", "无法创建远端 SQLite 本地同步缓存目录")
		}
		tmpFile, err := os.CreateTemp(localDir, ".snapshot-*.db.tmp")
		if err != nil {
			return RemoteSQLiteSyncResult{}, rpc.Error("INTERNAL", "无法创建本地同步临时文件")
		}
		tmpPath := tmpFile.Name()
		keep := false
		defer func() {
			if !keep {
				_ = os.Remove(tmpPath)
			}
		}()
		_ = tmpFile.Chmod(0600)

		rf, err := fs.Open(remotePath)
		if err != nil {
			_ = tmpFile.Close()
			return RemoteSQLiteSyncResult{}, rpc.Error("DB_CONNECT_FAILED", "拉取远端 SQLite 文件失败")
		}
		h := sha256.New()
		_, copyErr := io.CopyBuffer(io.MultiWriter(tmpFile, h), rf, make([]byte, ioengine.StreamBufSize))
		_ = rf.Close()
		closeErr := tmpFile.Close()
		if copyErr != nil || closeErr != nil {
			return RemoteSQLiteSyncResult{}, rpc.Error("DB_CONNECT_FAILED", "拉取远端 SQLite 快照写入失败")
		}
		pulledSHA := hex.EncodeToString(h.Sum(nil))
		if err := os.Rename(tmpPath, localSnap); err != nil {
			return RemoteSQLiteSyncResult{}, rpc.Error("INTERNAL", "替换本地 SQLite 快照失败")
		}
		keep = true

		// Pull active WAL/SHM sidecars if present to preserve consistent SQLite view; otherwise clear stale ones.
		if hasWal {
			pullRemoteSidecar(fs, remotePath+"-wal", localSnap+"-wal")
			if hasShm {
				pullRemoteSidecar(fs, remotePath+"-shm", localSnap+"-shm")
			}
		} else {
			_ = os.Remove(localSnap + "-wal")
			_ = os.Remove(localSnap + "-shm")
		}

		now := time.Now().UTC().Format(time.RFC3339)
		_ = saveRemoteSQLiteMeta(metaPath, remoteSQLiteSyncMeta{
			RemotePath:           remotePath,
			BaselineRemoteSHA256: pulledSHA,
			SyncedAt:             now,
			HasWal:               hasWal,
		})

		return RemoteSQLiteSyncResult{
			LocalPathReady:      true,
			RemotePath:          remotePath,
			RemoteSHA256:        pulledSHA,
			LocalSHA256:         pulledSHA,
			HasWal:              hasWal,
			Dirty:               false,
			ReadOnlyRecommended: hasWal,
			SyncedAt:            now,
		}, nil

	case "push":
		if !localReady {
			return RemoteSQLiteSyncResult{}, rpc.Error("BAD_PARAMS", "本地尚无同步快照，请先执行 pull 拉取远端 SQLite 文件")
		}
		// Flush any open pool / local WAL before hashing & uploading
		s.sessions.Pools.Evict(conn.ID)
		checkpointLocalSQLiteWAL(localSnap)
		localSHA, _, err = sha256LocalFile(localSnap)
		if err != nil {
			return RemoteSQLiteSyncResult{}, rpc.Error("INTERNAL", "重新计算本地 SQLite 快照 SHA-256 失败")
		}

		// Conflict detection: compare live remote SHA-256 against recorded baseline!
		if meta.BaselineRemoteSHA256 != "" && remoteSHA != meta.BaselineRemoteSHA256 && !forceOverwrite {
			return RemoteSQLiteSyncResult{}, rpc.Error("DB_REMOTE_FILE_CONFLICT", "远端 SQLite 文件摘要已变化，请先拉取最新快照或显式确认强制覆盖")
		}

		// Atomic SFTP write via temp file in same remote directory
		remoteDir := path.Dir(remotePath)
		remoteTmp := path.Join(remoteDir, fmt.Sprintf(".rd-sqlite-%s.tmp", rpc.ID()[:12]))
		lf, err := os.Open(localSnap)
		if err != nil {
			return RemoteSQLiteSyncResult{}, rpc.Error("INTERNAL", "无法读取本地 SQLite 快照")
		}
		defer lf.Close()

		rf, err := fs.Create(remoteTmp)
		if err != nil {
			return RemoteSQLiteSyncResult{}, rpc.Error("DB_CONNECT_FAILED", "无法在远端目录创建临时回写文件，请检查目录写权限")
		}
		_, copyErr := io.CopyBuffer(rf, lf, make([]byte, ioengine.StreamBufSize))
		closeErr := rf.Close()
		if copyErr != nil || closeErr != nil {
			_ = fs.Remove(remoteTmp)
			return RemoteSQLiteSyncResult{}, rpc.Error("DB_CONNECT_FAILED", "上传本地 SQLite 修改至远端失败")
		}
		if err := fs.Rename(remoteTmp, remotePath); err != nil {
			_ = fs.Remove(remoteTmp)
			return RemoteSQLiteSyncResult{}, rpc.Error("DB_CONNECT_FAILED", "原子替换远端 SQLite 文件失败")
		}

		now := time.Now().UTC().Format(time.RFC3339)
		_ = saveRemoteSQLiteMeta(metaPath, remoteSQLiteSyncMeta{
			RemotePath:           remotePath,
			BaselineRemoteSHA256: localSHA,
			SyncedAt:             now,
			HasWal:               false,
		})

		return RemoteSQLiteSyncResult{
			LocalPathReady:      true,
			RemotePath:          remotePath,
			RemoteSHA256:        localSHA,
			LocalSHA256:         localSHA,
			HasWal:              false,
			Dirty:               false,
			ReadOnlyRecommended: false,
			SyncedAt:            now,
		}, nil
	}

	return RemoteSQLiteSyncResult{}, nil
}
