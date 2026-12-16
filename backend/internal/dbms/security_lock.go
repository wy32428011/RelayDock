package dbms

import (
	"context"
	"encoding/json"

	"remoteinstaller.local/core/internal/dbms/monitor"
	"remoteinstaller.local/core/internal/rpc"
	"remoteinstaller.local/core/internal/state"
)

// SecurityLockLockResult mirrors SecurityLockLockResult in packages/protocol/index.ts.
type SecurityLockLockResult struct {
	Locked                bool `json:"locked"`
	ClearedSessionSecrets int  `json:"clearedSessionSecrets"`
}

// SecurityLockUnlockResult mirrors SecurityLockUnlockResult in packages/protocol/index.ts.
type SecurityLockUnlockResult struct {
	Unlocked          bool   `json:"unlocked"`
	RemainingAttempts *int   `json:"remainingAttempts,omitempty"`
	LockoutUntil      string `json:"lockoutUntil,omitempty"`
}

// ErrAppLocked returns the canonical APP_LOCKED RPC error when sensitive operations are invoked
// while the application master-password lock is engaged.
func ErrAppLocked() error {
	return rpc.Error("APP_LOCKED", "应用当前处于主密码锁屏状态，请先解锁后再执行敏感操作")
}

// IsAllowedWhileLocked reports whether an RPC method is safe to invoke while the app is locked.
// Only handshake, lock-management RPCs, and read-only settings.get are permitted; all sensitive
// business RPCs (db.*, host.*, terminal.*, files.*, operation.*, image.*, etc.) are blocked.
func IsAllowedWhileLocked(method string) bool {
	switch method {
	case "hello",
		"security.lock.status",
		"security.lock.configure",
		"security.lock.lock",
		"security.lock.unlock",
		"settings.get":
		return true
	default:
		return false
	}
}

// RevokeActiveSessions closes all active database sessions, stops monitor subscriptions,
// and clears ephemeral probe/challenge caches without shutting down the DBMS service.
func (s *Service) RevokeActiveSessions() int {
	if s == nil {
		return 0
	}
	revoked := 0
	if s.monitor != nil {
		s.monitor.Unsubscribe(monitor.UnsubscribeParams{})
	}
	if s.sessions != nil {
		revoked = s.sessions.RevokeAllSessions("应用已锁屏，活动数据库会话已自动关闭并回滚未提交事务")
	}
	s.probeMu.Lock()
	clear(s.probes)
	clear(s.sshChallenges)
	s.probeMu.Unlock()
	s.consoleMu.Lock()
	clear(s.consoleTiming)
	s.consoleMu.Unlock()
	return revoked
}

// HandleSecurityLock dispatches the 4 security.lock.* Core RPC methods:
//   - security.lock.status
//   - security.lock.configure
//   - security.lock.lock
//   - security.lock.unlock
func (s *Service) HandleSecurityLock(ctx context.Context, method string, raw json.RawMessage) (any, error) {
	switch method {
	case "security.lock.status":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		return s.store.GetSecurityLockStatus(ctx)

	case "security.lock.configure":
		var p state.SecurityLockConfigureInput
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		return s.store.ConfigureSecurityLock(ctx, p)

	case "security.lock.lock":
		var empty struct{}
		if err := rpc.Decode(raw, &empty); err != nil {
			return nil, err
		}
		locked, cleared, err := s.store.LockApp(ctx)
		if err != nil {
			return nil, err
		}
		if locked {
			s.RevokeActiveSessions()
		}
		return SecurityLockLockResult{
			Locked:                locked,
			ClearedSessionSecrets: cleared,
		}, nil

	case "security.lock.unlock":
		var p struct {
			Password string `json:"password"`
		}
		if err := rpc.Decode(raw, &p); err != nil {
			return nil, err
		}
		unlocked, remaining, lockoutUntil, err := s.store.UnlockApp(ctx, p.Password)
		if err != nil {
			return nil, err
		}
		res := SecurityLockUnlockResult{
			Unlocked:     unlocked,
			LockoutUntil: lockoutUntil,
		}
		if !unlocked && lockoutUntil == "" && remaining > 0 {
			r := remaining
			res.RemainingAttempts = &r
		}
		return res, nil

	default:
		return nil, rpc.Error("UNKNOWN_METHOD", "不受支持的安全锁屏操作")
	}
}
