package remote

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

type terminalEventTracker struct {
	mu      sync.Mutex
	outputs map[string][]byte
	seqs    map[string]int64
	closed  map[string]map[string]string
	seqErr  error
	notify  chan struct{}
}

func newTerminalEventTracker() *terminalEventTracker {
	return &terminalEventTracker{
		outputs: make(map[string][]byte),
		seqs:    make(map[string]int64),
		closed:  make(map[string]map[string]string),
		notify:  make(chan struct{}, 1),
	}
}

func (tr *terminalEventTracker) emit(ev rpc.Event) {
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if tr.seqErr == nil && ev.Seq != tr.seqs[ev.SessionID]+1 {
		tr.seqErr = errors.New("out-of-order terminal event sequence")
	}
	tr.seqs[ev.SessionID] = ev.Seq
	switch ev.Topic {
	case "terminal.output":
		data := ev.Data.(map[string]string)
		chunk, err := base64.StdEncoding.DecodeString(data["bytesB64"])
		if err != nil && tr.seqErr == nil {
			tr.seqErr = err
		}
		tr.outputs[ev.SessionID] = append(tr.outputs[ev.SessionID], chunk...)
	case "terminal.closed":
		data := ev.Data.(map[string]string)
		copied := make(map[string]string, len(data))
		for k, v := range data {
			copied[k] = v
		}
		tr.closed[ev.SessionID] = copied
	}
	select {
	case tr.notify <- struct{}{}:
	default:
	}
}

func (tr *terminalEventTracker) waitOutput(t *testing.T, sessionID string, want []byte) {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		tr.mu.Lock()
		err := tr.seqErr
		got := slices.Clone(tr.outputs[sessionID])
		tr.mu.Unlock()
		if err != nil {
			t.Fatalf("event sequence/decode error: %v", err)
		}
		if bytes.Equal(got, want) {
			return
		}
		if len(got) > len(want) {
			t.Fatalf("session %s output = %q, want %q", sessionID, got, want)
		}
		select {
		case <-tr.notify:
		case <-deadline:
			t.Fatalf("session %s timed out waiting for output %q; got %q", sessionID, want, got)
		}
	}
}

func (tr *terminalEventTracker) waitClosed(t *testing.T, sessionID string) map[string]string {
	t.Helper()
	deadline := time.After(3 * time.Second)
	for {
		tr.mu.Lock()
		err := tr.seqErr
		data, ok := tr.closed[sessionID]
		tr.mu.Unlock()
		if err != nil {
			t.Fatalf("event sequence/decode error: %v", err)
		}
		if ok {
			return data
		}
		select {
		case <-tr.notify:
		case <-deadline:
			t.Fatalf("session %s timed out waiting for terminal.closed", sessionID)
		}
	}
}

func openTerminalSession(t *testing.T, s *Service, hostID string, rows, cols int) string {
	t.Helper()
	res := mustCall(t, s, "terminal.open", map[string]any{
		"hostId": hostID,
		"rows":   rows,
		"cols":   cols,
	}).(map[string]string)
	if res["sessionId"] == "" {
		t.Fatal("empty sessionId")
	}
	return res["sessionId"]
}

func listTerminalSessions(t *testing.T, s *Service) []terminalSession {
	t.Helper()
	return mustCall(t, s, "terminal.list", map[string]any{}).([]terminalSession)
}

func sendTerminalInput(t *testing.T, s *Service, sessionID string, data []byte) {
	t.Helper()
	mustCall(t, s, "terminal.input", map[string]string{
		"sessionId": sessionID,
		"bytesB64":  base64.StdEncoding.EncodeToString(data),
	})
}

func drainFixtureSizes(t *testing.T, f *sshFixture) {
	t.Helper()
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for {
			select {
			case <-f.sizes:
			case <-stop:
				return
			}
		}
	}()
	t.Cleanup(func() {
		close(stop)
		<-done
	})
}

func TestMultiHostConcurrentTerminals(t *testing.T) {
	fAlpha := startSSH(t, false, false, nil)
	fBeta := startSSH(t, false, false, nil)
	fGamma := startSSH(t, false, false, nil)
	store := newMultiHostStore()
	store.add("host-alpha", fAlpha)
	store.add("host-beta", fBeta)
	store.add("host-gamma", fGamma)

	tracker := newTerminalEventTracker()
	s := newService(store, tracker.emit)
	t.Cleanup(s.Close)

	// Empty list encodes as JSON [] rather than null, and rejects unknown params.
	empty := listTerminalSessions(t, s)
	if empty == nil || len(empty) != 0 {
		t.Fatalf("expected non-nil empty slice, got %#v", empty)
	}
	encoded, err := json.Marshal(empty)
	if err != nil || string(encoded) != "[]" {
		t.Fatalf("empty terminal.list JSON = %q, err = %v", string(encoded), err)
	}
	_, err = call(s, "terminal.list", map[string]any{"extra": true})
	wantCode(t, err, "BAD_PARAMS")

	// Open terminals concurrently on 3 distinct hosts.
	type spec struct {
		hostID string
		rows   int
		cols   int
		fix    *sshFixture
	}
	specs := []spec{
		{hostID: "host-alpha", rows: 24, cols: 80, fix: fAlpha},
		{hostID: "host-beta", rows: 30, cols: 120, fix: fBeta},
		{hostID: "host-gamma", rows: 40, cols: 140, fix: fGamma},
	}
	sessionIDs := make([]string, len(specs))
	openErrs := make([]error, len(specs))
	var openWG sync.WaitGroup
	for i, sp := range specs {
		openWG.Add(1)
		go func(idx int, sp spec) {
			defer openWG.Done()
			res, err := call(s, "terminal.open", map[string]any{
				"hostId": sp.hostID,
				"rows":   sp.rows,
				"cols":   sp.cols,
			})
			if err != nil {
				openErrs[idx] = err
				return
			}
			sessionIDs[idx] = res.(map[string]string)["sessionId"]
		}(i, sp)
	}
	openWG.Wait()
	for i, err := range openErrs {
		if err != nil || sessionIDs[i] == "" {
			t.Fatalf("concurrent open %s failed: id=%q err=%v", specs[i].hostID, sessionIDs[i], err)
		}
	}

	for _, sp := range specs {
		waitSize(t, sp.fix, [2]uint32{uint32(sp.rows), uint32(sp.cols)})
	}

	// Verify terminal.list metadata and stable sorting (createdAt asc, sessionId asc).
	listed := listTerminalSessions(t, s)
	if len(listed) != 3 {
		t.Fatalf("terminal.list len = %d, want 3: %+v", len(listed), listed)
	}
	for i := 1; i < len(listed); i++ {
		if c := cmp.Compare(listed[i-1].CreatedAt, listed[i].CreatedAt); c > 0 || (c == 0 && listed[i-1].SessionID >= listed[i].SessionID) {
			t.Fatalf("terminal.list not stably sorted: %+v", listed)
		}
	}
	byID := make(map[string]terminalSession, len(listed))
	for _, sess := range listed {
		if !strings.HasSuffix(sess.CreatedAt, "Z") {
			t.Fatalf("createdAt not UTC RFC3339: %q", sess.CreatedAt)
		}
		if _, err := time.Parse(time.RFC3339, sess.CreatedAt); err != nil {
			t.Fatalf("invalid createdAt %q: %v", sess.CreatedAt, err)
		}
		byID[sess.SessionID] = sess
	}
	for i, sp := range specs {
		sess, ok := byID[sessionIDs[i]]
		if !ok {
			t.Fatalf("missing session %s for %s", sessionIDs[i], sp.hostID)
		}
		if sess.HostID != sp.hostID || sess.Rows != sp.rows || sess.Cols != sp.cols {
			t.Fatalf("session metadata mismatch for %s: got %+v", sp.hostID, sess)
		}
	}

	// Send independent input to each host and confirm isolated output without cross-talk.
	payloads := [][]byte{
		[]byte("alpha-msg-甲\n"),
		[]byte("beta-msg-乙\n"),
		[]byte("gamma-msg-丙\n"),
	}
	for i := range specs {
		sendTerminalInput(t, s, sessionIDs[i], payloads[i])
	}
	for i := range specs {
		want := append([]byte(fixturePrompt), payloads[i]...)
		tracker.waitOutput(t, sessionIDs[i], want)
	}

	// Resize host-beta and confirm terminal.list updates only host-beta.
	mustCall(t, s, "terminal.resize", map[string]any{
		"sessionId": sessionIDs[1],
		"rows":      50,
		"cols":      160,
	})
	waitSize(t, fBeta, [2]uint32{50, 160})
	afterResize := listTerminalSessions(t, s)
	for _, sess := range afterResize {
		switch sess.SessionID {
		case sessionIDs[0]:
			if sess.Rows != 24 || sess.Cols != 80 {
				t.Fatalf("host-alpha size changed unexpectedly: %+v", sess)
			}
		case sessionIDs[1]:
			if sess.Rows != 50 || sess.Cols != 160 {
				t.Fatalf("host-beta size not updated: %+v", sess)
			}
		case sessionIDs[2]:
			if sess.Rows != 40 || sess.Cols != 140 {
				t.Fatalf("host-gamma size changed unexpectedly: %+v", sess)
			}
		default:
			t.Fatalf("unexpected session %+v", sess)
		}
	}

	// Close host-alpha; host-beta and host-gamma must continue working independently.
	mustCall(t, s, "terminal.close", map[string]string{"sessionId": sessionIDs[0]})
	closedAlpha := tracker.waitClosed(t, sessionIDs[0])
	if closedAlpha["cause"] != "closed" || closedAlpha["reason"] != "终端已关闭。" {
		t.Fatalf("unexpected host-alpha closed event: %+v", closedAlpha)
	}
	remaining := listTerminalSessions(t, s)
	if len(remaining) != 2 {
		t.Fatalf("remaining sessions = %+v, want 2", remaining)
	}
	for _, sess := range remaining {
		if sess.SessionID == sessionIDs[0] {
			t.Fatal("closed session still present in terminal.list")
		}
	}
	_, err = call(s, "terminal.input", map[string]string{
		"sessionId": sessionIDs[0],
		"bytesB64":  base64.StdEncoding.EncodeToString([]byte("after-close")),
	})
	wantCode(t, err, "TERMINAL_CLOSED")

	extraBeta := []byte("beta-still-alive\n")
	extraGamma := []byte("gamma-still-alive\n")
	sendTerminalInput(t, s, sessionIDs[1], extraBeta)
	sendTerminalInput(t, s, sessionIDs[2], extraGamma)
	tracker.waitOutput(t, sessionIDs[1], append(append([]byte(fixturePrompt), payloads[1]...), extraBeta...))
	tracker.waitOutput(t, sessionIDs[2], append(append([]byte(fixturePrompt), payloads[2]...), extraGamma...))
}

func TestSameHostMultipleConcurrentTerminals(t *testing.T) {
	f := startSSH(t, false, false, nil)
	drainFixtureSizes(t, f)
	store := newMultiHostStore()
	store.add("host-shared", f)

	tracker := newTerminalEventTracker()
	s := newService(store, tracker.emit)
	t.Cleanup(s.Close)

	s1 := openTerminalSession(t, s, "host-shared", 24, 80)
	s2 := openTerminalSession(t, s, "host-shared", 28, 90)
	s3 := openTerminalSession(t, s, "host-shared", 32, 100)
	if s1 == s2 || s2 == s3 || s1 == s3 {
		t.Fatalf("duplicate session IDs: %s, %s, %s", s1, s2, s3)
	}

	listed := listTerminalSessions(t, s)
	if len(listed) != 3 {
		t.Fatalf("expected 3 concurrent sessions on same host, got %d", len(listed))
	}
	for _, sess := range listed {
		if sess.HostID != "host-shared" {
			t.Fatalf("unexpected hostId %q", sess.HostID)
		}
	}

	sendTerminalInput(t, s, s1, []byte("one\n"))
	sendTerminalInput(t, s, s2, []byte("two\n"))
	sendTerminalInput(t, s, s3, []byte("three\n"))
	tracker.waitOutput(t, s1, append([]byte(fixturePrompt), []byte("one\n")...))
	tracker.waitOutput(t, s2, append([]byte(fixturePrompt), []byte("two\n")...))
	tracker.waitOutput(t, s3, append([]byte(fixturePrompt), []byte("three\n")...))

	// Closing one session on the same host does not disrupt sibling sessions.
	mustCall(t, s, "terminal.close", map[string]string{"sessionId": s1})
	tracker.waitClosed(t, s1)
	if got := len(listTerminalSessions(t, s)); got != 2 {
		t.Fatalf("remaining sessions = %d, want 2", got)
	}
	sendTerminalInput(t, s, s2, []byte("two-again\n"))
	sendTerminalInput(t, s, s3, []byte("three-again\n"))
	tracker.waitOutput(t, s2, append([]byte(fixturePrompt), []byte("two\ntwo-again\n")...))
	tracker.waitOutput(t, s3, append([]byte(fixturePrompt), []byte("three\nthree-again\n")...))
}

func TestTerminalLimitAndCloseReopenNoRace(t *testing.T) {
	fA := startSSH(t, false, false, nil)
	fB := startSSH(t, false, false, nil)
	drainFixtureSizes(t, fA)
	drainFixtureSizes(t, fB)
	store := newMultiHostStore()
	store.add("host-a", fA)
	store.add("host-b", fB)

	t.Run("bounded_limit_close_reopen_loop", func(t *testing.T) {
		const limit = 3
		s := newServiceWithTerminalLimit(store, nil, limit)
		t.Cleanup(s.Close)

		active := []string{
			openTerminalSession(t, s, "host-a", 24, 80),
			openTerminalSession(t, s, "host-b", 24, 80),
			openTerminalSession(t, s, "host-a", 24, 80),
		}
		_, err := call(s, "terminal.open", map[string]any{"hostId": "host-b", "rows": 24, "cols": 80})
		wantCode(t, err, "TERMINAL_LIMIT")
		var fault *rpc.Fault
		if !errors.As(err, &fault) || !fault.Retryable {
			t.Fatalf("expected retryable TERMINAL_LIMIT fault, got %v", err)
		}

		// Tight close-then-reopen loop at full capacity must never race into TERMINAL_LIMIT.
		for i := 0; i < 20; i++ {
			victim := active[i%limit]
			mustCall(t, s, "terminal.close", map[string]string{"sessionId": victim})
			// Closing again is idempotent.
			mustCall(t, s, "terminal.close", map[string]string{"sessionId": victim})
			hostID := "host-a"
			if i%2 == 1 {
				hostID = "host-b"
			}
			active[i%limit] = openTerminalSession(t, s, hostID, 24, 80)
			if got := len(listTerminalSessions(t, s)); got != limit {
				t.Fatalf("iteration %d: terminal.list len = %d, want %d", i, got, limit)
			}
		}
	})

	t.Run("default_limit_is_24", func(t *testing.T) {
		s := newService(store, nil)
		t.Cleanup(s.Close)
		if cap(s.slots) != maxTerminals || maxTerminals != 24 {
			t.Fatalf("default terminal slot capacity = %d (maxTerminals=%d), want 24", cap(s.slots), maxTerminals)
		}
		opened := make([]string, maxTerminals)
		errs := make([]error, maxTerminals)
		var wg sync.WaitGroup
		for i := 0; i < maxTerminals; i++ {
			wg.Add(1)
			go func(idx int) {
				defer wg.Done()
				hostID := "host-a"
				if idx%2 == 1 {
					hostID = "host-b"
				}
				res, err := call(s, "terminal.open", map[string]any{
					"hostId": hostID,
					"rows":   24,
					"cols":   80,
				})
				if err != nil {
					errs[idx] = err
					return
				}
				opened[idx] = res.(map[string]string)["sessionId"]
			}(i)
		}
		wg.Wait()
		for i, err := range errs {
			if err != nil || opened[i] == "" {
				t.Fatalf("open %d failed: id=%q err=%v", i, opened[i], err)
			}
		}
		if got := len(listTerminalSessions(t, s)); got != maxTerminals {
			t.Fatalf("terminal.list len = %d, want %d", got, maxTerminals)
		}
		_, err := call(s, "terminal.open", map[string]any{"hostId": "host-a", "rows": 24, "cols": 80})
		wantCode(t, err, "TERMINAL_LIMIT")

		mustCall(t, s, "terminal.close", map[string]string{"sessionId": opened[0]})
		replacement := openTerminalSession(t, s, "host-b", 24, 80)
		if replacement == "" || len(listTerminalSessions(t, s)) != maxTerminals {
			t.Fatalf("reopen after close at 24 limit failed: replacement=%q", replacement)
		}
	})
}

func TestTerminalOpenTrustAndHostKeyChecks(t *testing.T) {
	fUntrusted := startSSH(t, false, false, nil)
	fRotated := startSSH(t, false, false, nil)
	store := newMultiHostStore()
	store.add("host-untrusted", fUntrusted)
	store.add("host-rotated", fRotated)

	// Clear fingerprint on host-untrusted and rotate server host key on host-rotated.
	store.mu.Lock()
	untrusted := store.hosts["host-untrusted"]
	untrusted.Fingerprint = ""
	store.hosts["host-untrusted"] = untrusted
	store.mu.Unlock()
	fRotated.rotate(t)

	s := newService(store, nil)
	t.Cleanup(s.Close)

	_, err := call(s, "terminal.open", map[string]any{"hostId": "host-untrusted", "rows": 24, "cols": 80})
	wantCode(t, err, "TRUST_REQUIRED")
	if fUntrusted.logins.Load() != 0 {
		t.Fatal("sent credentials to untrusted host")
	}

	_, err = call(s, "terminal.open", map[string]any{"hostId": "host-rotated", "rows": 24, "cols": 80})
	wantCode(t, err, "HOST_KEY_CHANGED")
	if fRotated.logins.Load() != 0 {
		t.Fatal("sent credentials to host with rotated key")
	}

	if got := len(listTerminalSessions(t, s)); got != 0 {
		t.Fatalf("expected 0 terminals after rejected opens, got %d", got)
	}
	if got := len(s.slots); got != 0 {
		t.Fatalf("expected 0 occupied terminal slots, got %d", got)
	}
}

type scriptedSSH struct {
	listener net.Listener
	signer   ssh.Signer
	wg       sync.WaitGroup
}

func startScriptedShellSSH(t *testing.T, onShell func(conn net.Conn, ch ssh.Channel)) *scriptedSSH {
	t.Helper()
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	_, signer := newSigner(t)
	srv := &scriptedSSH{listener: listener, signer: signer}
	var mu sync.Mutex
	conns := map[net.Conn]struct{}{}
	srv.wg.Add(1)
	go func() {
		defer srv.wg.Done()
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			mu.Lock()
			conns[conn] = struct{}{}
			mu.Unlock()
			srv.wg.Add(1)
			go func(c net.Conn) {
				defer srv.wg.Done()
				defer func() {
					_ = c.Close()
					mu.Lock()
					delete(conns, c)
					mu.Unlock()
				}()
				cfg := &ssh.ServerConfig{
					PasswordCallback: func(meta ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
						if meta.User() == "operator" && string(password) == syntheticSecret {
							return nil, nil
						}
						return nil, errors.New("denied")
					},
				}
				cfg.AddHostKey(signer)
				_, channels, requests, err := ssh.NewServerConn(c, cfg)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(requests)
				for chReq := range channels {
					if chReq.ChannelType() != "session" {
						_ = chReq.Reject(ssh.UnknownChannelType, "sessions only")
						continue
					}
					ch, reqs, err := chReq.Accept()
					if err != nil {
						continue
					}
					srv.wg.Add(1)
					go func() {
						defer srv.wg.Done()
						defer ch.Close()
						for req := range reqs {
							switch req.Type {
							case "pty-req":
								_ = req.Reply(true, nil)
							case "shell":
								_ = req.Reply(true, nil)
								onShell(c, ch)
								return
							default:
								_ = req.Reply(false, nil)
							}
						}
					}()
				}
			}(conn)
		}
	}()
	t.Cleanup(func() {
		_ = listener.Close()
		mu.Lock()
		for c := range conns {
			_ = c.Close()
		}
		mu.Unlock()
		srv.wg.Wait()
	})
	return srv
}

func (srv *scriptedSSH) store(hostID string) *multiHostStore {
	st := newMultiHostStore()
	st.hosts[hostID] = state.Host{
		ID:              hostID,
		Name:            hostID,
		Address:         "127.0.0.1",
		Port:            srv.listener.Addr().(*net.TCPAddr).Port,
		Username:        "operator",
		Auth:            "password",
		Fingerprint:     ssh.FingerprintSHA256(srv.signer.PublicKey()),
		OS:              "ubuntu",
		CredentialReady: true,
	}
	st.creds[hostID] = state.Credential{Secret: syntheticSecret}
	return st
}

func TestTerminalClosedEventCauses(t *testing.T) {
	t.Run("closed", func(t *testing.T) {
		f := startSSH(t, false, false, nil)
		drainFixtureSizes(t, f)
		tracker := newTerminalEventTracker()
		s := newService(f.savedStore(), tracker.emit)
		t.Cleanup(s.Close)

		id := openTerminalSession(t, s, "local-host", 24, 80)
		mustCall(t, s, "terminal.close", map[string]string{"sessionId": id})
		got := tracker.waitClosed(t, id)
		if got["cause"] != "closed" || got["reason"] != "终端已关闭。" {
			t.Fatalf("closed event = %+v, want cause=closed", got)
		}
	})

	t.Run("exited_zero", func(t *testing.T) {
		release := make(chan struct{})
		srv := startScriptedShellSSH(t, func(_ net.Conn, ch ssh.Channel) {
			<-release
			_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{0}))
		})
		tracker := newTerminalEventTracker()
		s := newService(srv.store("host-exit-0"), tracker.emit)
		t.Cleanup(s.Close)

		id := openTerminalSession(t, s, "host-exit-0", 24, 80)
		close(release)
		got := tracker.waitClosed(t, id)
		if got["cause"] != "exited" || got["reason"] != "远程 Shell 已退出。" {
			t.Fatalf("closed event = %+v, want cause=exited", got)
		}
		if len(listTerminalSessions(t, s)) != 0 || len(s.slots) != 0 {
			t.Fatalf("session or slot not released after remote exit")
		}
	})

	t.Run("exited_nonzero", func(t *testing.T) {
		release := make(chan struct{})
		srv := startScriptedShellSSH(t, func(_ net.Conn, ch ssh.Channel) {
			<-release
			_, _ = ch.SendRequest("exit-status", false, ssh.Marshal(struct{ Status uint32 }{42}))
		})
		tracker := newTerminalEventTracker()
		s := newService(srv.store("host-exit-42"), tracker.emit)
		t.Cleanup(s.Close)

		id := openTerminalSession(t, s, "host-exit-42", 24, 80)
		close(release)
		got := tracker.waitClosed(t, id)
		if got["cause"] != "exited" || got["reason"] != "远程 Shell 已退出。" {
			t.Fatalf("closed event = %+v, want cause=exited", got)
		}
		if len(listTerminalSessions(t, s)) != 0 || len(s.slots) != 0 {
			t.Fatalf("session or slot not released after non-zero remote exit")
		}
	})

	t.Run("disconnected", func(t *testing.T) {
		drop := make(chan struct{})
		srv := startScriptedShellSSH(t, func(conn net.Conn, _ ssh.Channel) {
			<-drop
			_ = conn.Close()
		})
		tracker := newTerminalEventTracker()
		s := newService(srv.store("host-drop"), tracker.emit)
		t.Cleanup(s.Close)

		id := openTerminalSession(t, s, "host-drop", 24, 80)
		close(drop)
		got := tracker.waitClosed(t, id)
		if got["cause"] != "disconnected" || got["reason"] != "远程终端连接已中断。" {
			t.Fatalf("closed event = %+v, want cause=disconnected", got)
		}
		if len(listTerminalSessions(t, s)) != 0 || len(s.slots) != 0 {
			t.Fatalf("session or slot not released after disconnect")
		}
	})
}

func TestServiceCloseDrainsMultiHostTerminals(t *testing.T) {
	fA := startSSH(t, false, false, nil)
	fB := startSSH(t, false, false, nil)
	fC := startSSH(t, false, false, nil)
	drainFixtureSizes(t, fA)
	drainFixtureSizes(t, fB)
	drainFixtureSizes(t, fC)

	store := newMultiHostStore()
	store.add("host-a", fA)
	store.add("host-b", fB)
	store.add("host-c", fC)

	tracker := newTerminalEventTracker()
	s := newService(store, tracker.emit)

	ids := []string{
		openTerminalSession(t, s, "host-a", 24, 80),
		openTerminalSession(t, s, "host-a", 25, 90),
		openTerminalSession(t, s, "host-b", 30, 120),
		openTerminalSession(t, s, "host-c", 40, 140),
	}
	if got := len(listTerminalSessions(t, s)); got != 4 {
		t.Fatalf("active terminals = %d, want 4", got)
	}

	// Service.Close() must drain all waitTerminal goroutines before returning.
	s.Close()

	s.mu.Lock()
	remTerms := len(s.terminals)
	remConns := len(s.conns)
	s.mu.Unlock()
	if remTerms != 0 || remConns != 0 || len(s.slots) != 0 {
		t.Fatalf("post-Close residue: terminals=%d conns=%d slots=%d", remTerms, remConns, len(s.slots))
	}

	// Because Close() waited for wg.Wait(), all terminal.closed events must already be emitted.
	tracker.mu.Lock()
	for _, id := range ids {
		data, ok := tracker.closed[id]
		if !ok {
			tracker.mu.Unlock()
			t.Fatalf("session %s missing terminal.closed after Service.Close() returned", id)
		}
		if data["cause"] != "closed" || data["reason"] != "终端已关闭。" {
			tracker.mu.Unlock()
			t.Fatalf("session %s unexpected closed data %+v", id, data)
		}
	}
	tracker.mu.Unlock()

	// Closing a second time must be idempotent and non-blocking.
	s.Close()

	// New requests after Close() must be rejected as canceled.
	_, err := call(s, "terminal.open", map[string]any{"hostId": "host-a", "rows": 24, "cols": 80})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("terminal.open after Close() = %v, want context.Canceled", err)
	}
}
