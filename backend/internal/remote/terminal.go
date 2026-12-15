package remote

import (
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"slices"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	terminalChunk        = 16 * 1024
	terminalCloseTimeout = 2 * time.Second
)

type terminal struct {
	id        string
	hostID    string
	createdAt string
	rows      int
	cols      int
	client    *ssh.Client
	session   *ssh.Session
	input     io.Writer
	closing   atomic.Bool
	done      chan struct{}
	actions   chan struct{}
	output    *terminalOutput
}

type terminalSession struct {
	SessionID string `json:"sessionId"`
	HostID    string `json:"hostId"`
	Rows      int    `json:"rows"`
	Cols      int    `json:"cols"`
	CreatedAt string `json:"createdAt"`
}

type terminalOutput struct {
	emit rpc.Emit
	id   string
	mu   sync.Mutex
	seq  int64
}

func (o *terminalOutput) Write(b []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	size := len(b)
	for len(b) > 0 {
		n := min(terminalChunk, len(b))
		o.seq++
		o.emit(rpc.Event{Topic: "terminal.output", SessionID: o.id, Seq: o.seq,
			Data: map[string]string{"bytesB64": base64.StdEncoding.EncodeToString(b[:n])}})
		b = b[n:]
	}
	return size, nil
}

func (o *terminalOutput) closed(reason, cause string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.seq++
	o.emit(rpc.Event{
		Topic:     "terminal.closed",
		SessionID: o.id,
		Seq:       o.seq,
		Data:      map[string]string{"reason": reason, "cause": cause},
	})
}

func validDimensions(rows, cols int) bool {
	return rows > 0 && rows <= 1000 && cols > 0 && cols <= 1000
}

func (s *Service) openTerminal(ctx context.Context, raw json.RawMessage) (any, error) {
	var p struct {
		HostID string `json:"hostId"`
		Rows   int    `json:"rows"`
		Cols   int    `json:"cols"`
	}
	if err := rpc.Decode(raw, &p); err != nil {
		return nil, err
	}
	if !validDimensions(p.Rows, p.Cols) {
		return nil, rpc.Error("BAD_PARAMS", "终端行列数须为 1–1000")
	}
	select {
	case s.slots <- struct{}{}:
	default:
		return nil, rpc.Retry("TERMINAL_LIMIT", "终端会话已达上限，请先关闭不使用的终端")
	}
	var client *ssh.Client
	transferred := false
	defer func() {
		if !transferred {
			if client != nil {
				_ = client.Close()
			}
			<-s.slots
		}
	}()
	var err error
	client, err = s.Dial(ctx, p.HostID)
	if err != nil {
		return nil, err
	}
	setup, cancel := context.WithTimeout(ctx, 12*time.Second)
	defer cancel()
	stop := context.AfterFunc(setup, closeTransport(client))
	defer stop()
	t := &terminal{
		id:      rpc.ID(),
		hostID:  p.HostID,
		rows:    p.Rows,
		cols:    p.Cols,
		client:  client,
		done:    make(chan struct{}),
		actions: make(chan struct{}, 1),
	}
	t.output = &terminalOutput{id: t.id, emit: s.emit}
	t.session, err = client.NewSession()
	if err == nil {
		t.input, err = t.session.StdinPipe()
	}
	if err == nil {
		t.session.Stdout, t.session.Stderr = t.output, t.output
		err = t.session.RequestPty("xterm-256color", p.Rows, p.Cols, ssh.TerminalModes{})
	}
	if err == nil {
		err = t.session.Shell()
	}
	if !stop() || setup.Err() != nil {
		return nil, setup.Err()
	}
	if err != nil {
		return nil, rpc.Error("TERMINAL_UNAVAILABLE", "远程 SSH 服务未开启 PTY 或无法启动登录 Shell")
	}
	t.createdAt = time.Now().UTC().Format(time.RFC3339)
	s.mu.Lock()
	if s.life.Err() != nil {
		s.mu.Unlock()
		return nil, context.Canceled
	}
	s.terminals[t.id] = t
	s.wg.Add(1)
	s.mu.Unlock()
	transferred = true
	go s.waitTerminal(t)
	return map[string]string{"sessionId": t.id}, nil
}

func (s *Service) listTerminals(raw json.RawMessage) (any, error) {
	if err := rpc.Decode(raw, &struct{}{}); err != nil {
		return nil, err
	}
	s.mu.Lock()
	sessions := make([]terminalSession, 0, len(s.terminals))
	for _, t := range s.terminals {
		sessions = append(sessions, terminalSession{
			SessionID: t.id,
			HostID:    t.hostID,
			Rows:      t.rows,
			Cols:      t.cols,
			CreatedAt: t.createdAt,
		})
	}
	s.mu.Unlock()
	slices.SortFunc(sessions, func(a, b terminalSession) int {
		if c := cmp.Compare(a.CreatedAt, b.CreatedAt); c != 0 {
			return c
		}
		return cmp.Compare(a.SessionID, b.SessionID)
	})
	return sessions, nil
}

func (s *Service) waitTerminal(t *terminal) {
	defer s.wg.Done()
	err := t.session.Wait()
	closing := t.closing.Load() || s.life.Err() != nil
	_ = t.client.Close()
	s.mu.Lock()
	delete(s.terminals, t.id)
	<-s.slots
	s.mu.Unlock()
	close(t.done)
	reason, cause := "远程终端连接已中断。", "disconnected"
	var exit *ssh.ExitError
	if closing {
		reason, cause = "终端已关闭。", "closed"
	} else if err == nil || errors.As(err, &exit) {
		reason, cause = "远程 Shell 已退出。", "exited"
	}
	t.output.closed(reason, cause)
}

func (s *Service) terminalAction(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	var id string
	var apply func(*terminal) error
	switch method {
	case "terminal.input":
		var p struct {
			SessionID string `json:"sessionId"`
			BytesB64  string `json:"bytesB64"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if len(p.BytesB64) == 0 || len(p.BytesB64) > base64.StdEncoding.EncodedLen(terminalChunk) {
			return nil, rpc.Error("BAD_PARAMS", "终端输入块应为不超过 16 KiB 的字节")
		}
		block, err := base64.StdEncoding.Strict().DecodeString(p.BytesB64)
		if err != nil || len(block) == 0 || len(block) > terminalChunk || base64.StdEncoding.EncodeToString(block) != p.BytesB64 {
			return nil, rpc.Error("BAD_PARAMS", "终端输入不是有效的 Base64 数据块")
		}
		id = p.SessionID
		apply = func(t *terminal) error {
			n, err := t.input.Write(block)
			if err == nil && n != len(block) {
				return io.ErrShortWrite
			}
			return err
		}
	case "terminal.resize":
		var p struct {
			SessionID string `json:"sessionId"`
			Rows      int    `json:"rows"`
			Cols      int    `json:"cols"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		if !validDimensions(p.Rows, p.Cols) {
			return nil, rpc.Error("BAD_PARAMS", "终端行列数须为 1–1000")
		}
		id = p.SessionID
		apply = func(t *terminal) error {
			if err := t.session.WindowChange(p.Rows, p.Cols); err != nil {
				return err
			}
			s.mu.Lock()
			t.rows, t.cols = p.Rows, p.Cols
			s.mu.Unlock()
			return nil
		}
	case "terminal.close":
		var p struct {
			SessionID string `json:"sessionId"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		id = p.SessionID
	}
	if !validID(id) {
		return nil, rpc.Error("BAD_PARAMS", "缺少有效的终端会话 ID")
	}
	s.mu.Lock()
	t := s.terminals[id]
	s.mu.Unlock()
	if method == "terminal.close" {
		if t != nil {
			t.closing.Store(true)
			_ = t.client.Close()
			timer := time.NewTimer(terminalCloseTimeout)
			defer timer.Stop()
			select {
			case <-t.done:
			case <-ctx.Done():
			case <-timer.C:
			}
		}
		return okResult{OK: true}, nil
	}
	if t == nil {
		return nil, terminalClosed()
	}
	phase, cancel := context.WithTimeout(ctx, 10*time.Second)
	defer cancel()
	select {
	case <-t.done:
		return nil, terminalClosed()
	case <-phase.Done():
		return nil, phase.Err()
	case t.actions <- struct{}{}:
		defer func() { <-t.actions }()
	}
	if err := phase.Err(); err != nil {
		return nil, err
	}
	stop := context.AfterFunc(phase, closeTransport(t.client))
	err := apply(t)
	stop()
	if phase.Err() != nil {
		return nil, phase.Err()
	}
	if err != nil {
		return nil, terminalClosed()
	}
	return okResult{OK: true}, nil
}

func terminalClosed() error {
	return rpc.Error("TERMINAL_CLOSED", "终端会话已结束，请重新连接")
}
