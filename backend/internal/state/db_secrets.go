package state

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"time"

	"github.com/zalando/go-keyring"

	"remoteinstaller.local/core/internal/rpc"
)

const (
	sessionRefPrefix  = "session:"
	maxSecretBytes    = 64 * 1024
	stagedGraceWindow = 5 * time.Minute
	secretOpTimeout   = 15 * time.Second
)

type sessionSecretKey struct {
	ownerKind string
	ownerID   string
	slot      string
}

type sessionSecretEntry struct {
	key   sessionSecretKey
	value []byte
}

// SecretPatchMode determines how an existing secret slot is updated during a save transaction.
type SecretPatchMode int

const (
	// SecretKeep preserves any existing secret reference on update (or leaves empty on insert).
	SecretKeep SecretPatchMode = iota
	// SecretReplace binds a newly staged vault ref or session-only ref and retires any prior vault ref.
	SecretReplace
	// SecretClear removes any bound vault ref and clears any session-only secret for the slot.
	SecretClear
)

// SecretPatch describes a desired update for a single secret slot.
type SecretPatch struct {
	Mode SecretPatchMode
	Ref  string
}

// IsSessionSecretRef reports whether ref identifies an in-memory session-only secret.
func IsSessionSecretRef(ref string) bool {
	return strings.HasPrefix(ref, sessionRefPrefix) && len(ref) > len(sessionRefPrefix)
}

func validSecretOwnerPart(value string) bool {
	return len(value) > 0 && len(value) <= 128 && validID(value)
}

func (s *Store) markStaged(ref string) {
	s.sessionMu.Lock()
	if s.staged == nil {
		s.staged = make(map[string]time.Time)
	}
	s.staged[ref] = time.Now()
	s.sessionMu.Unlock()
}

func (s *Store) unmarkStaged(ref string) {
	if ref == "" {
		return
	}
	s.sessionMu.Lock()
	delete(s.staged, ref)
	s.sessionMu.Unlock()
}

func (s *Store) isStagedFresh(ref string) bool {
	s.sessionMu.Lock()
	defer s.sessionMu.Unlock()
	at, ok := s.staged[ref]
	if !ok {
		return false
	}
	if time.Since(at) >= stagedGraceWindow {
		delete(s.staged, ref)
		return false
	}
	return true
}

// DiscardStagedSecret marks an uncommitted staged reference eligible for immediate GC.
func (s *Store) DiscardStagedSecret(ref string) {
	s.unmarkStaged(ref)
}

// StageSecret writes an immutable secret into the OS credential vault,
// journals its reference in vault_gc for crash safety, and returns the opaque ref.
// Callers must bind the ref via BindSecretTx inside a SQL transaction; if the
// transaction fails or the process crashes beforehand, GC cleans up the entry.
func (s *Store) StageSecret(value string) (string, error) {
	if value == "" {
		return "", rpc.Error("BAD_PARAMS", "凭据内容不能为空")
	}
	if len(value) > maxSecretBytes {
		return "", rpc.Error("BAD_PARAMS", "凭据内容超出允许长度")
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretOpTimeout)
	defer cancel()
	if err := acquire(ctx, s.secretGate); err != nil {
		return "", err
	}
	defer func() { <-s.secretGate }()
	ref, err := s.stageSecret(ctx, value, true)
	if err != nil {
		return "", err
	}
	s.markStaged(ref)
	return ref, nil
}

// BindSecretTx binds a staged vault secret reference to (ownerKind, ownerID, slot)
// inside an existing SQLite transaction, atomically removing it from vault_gc and
// queueing any previously bound reference for garbage collection.
func (s *Store) BindSecretTx(tx *sql.Tx, ref, ownerKind, ownerID, slot string) error {
	if tx == nil || !validRef(ref) || !validSecretOwnerPart(ownerKind) || !validSecretOwnerPart(ownerID) || !validSecretOwnerPart(slot) {
		return rpc.Error("BAD_PARAMS", "凭据绑定参数无效")
	}
	ctx := context.Background()
	var oldRef string
	err := tx.QueryRowContext(ctx,
		`SELECT ref FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
		ownerKind, ownerID, slot).Scan(&oldRef)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if oldRef != "" && oldRef != ref {
		if validRef(oldRef) {
			if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, oldRef); err != nil {
				return err
			}
			s.unmarkStaged(oldRef)
		}
		if _, err := tx.ExecContext(ctx,
			`DELETE FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
			ownerKind, ownerID, slot); err != nil {
			return err
		}
	}
	if oldRef != ref {
		if _, err := tx.ExecContext(ctx,
			`INSERT INTO secret_refs(ref, owner_kind, owner_id, slot, created_at) VALUES(?,?,?,?,?)`,
			ref, ownerKind, ownerID, slot, nowUTC()); err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM vault_gc WHERE ref=?`, ref); err != nil {
		return err
	}
	return nil
}

// UnbindSecretTx removes the vault secret binding for (ownerKind, ownerID, slot)
// inside an existing SQLite transaction and queues the removed ref into vault_gc.
func (s *Store) UnbindSecretTx(tx *sql.Tx, ownerKind, ownerID, slot string) (string, error) {
	if tx == nil || !validSecretOwnerPart(ownerKind) || !validSecretOwnerPart(ownerID) || !validSecretOwnerPart(slot) {
		return "", rpc.Error("BAD_PARAMS", "凭据解绑参数无效")
	}
	ctx := context.Background()
	var oldRef string
	err := tx.QueryRowContext(ctx,
		`SELECT ref FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
		ownerKind, ownerID, slot).Scan(&oldRef)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM secret_refs WHERE owner_kind=? AND owner_id=? AND slot=?`,
		ownerKind, ownerID, slot); err != nil {
		return "", err
	}
	if validRef(oldRef) {
		if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, oldRef); err != nil {
			return "", err
		}
		s.unmarkStaged(oldRef)
	}
	return oldRef, nil
}

// UnbindOwnerSecretsTx removes all secret_refs bindings belonging to (ownerKind, ownerID)
// inside tx and queues every removed vault ref into vault_gc.
func (s *Store) UnbindOwnerSecretsTx(tx *sql.Tx, ownerKind, ownerID string) ([]string, error) {
	if tx == nil || !validSecretOwnerPart(ownerKind) || !validSecretOwnerPart(ownerID) {
		return nil, rpc.Error("BAD_PARAMS", "凭据归属参数无效")
	}
	ctx := context.Background()
	rows, err := tx.QueryContext(ctx,
		`SELECT ref FROM secret_refs WHERE owner_kind=? AND owner_id=?`,
		ownerKind, ownerID)
	if err != nil {
		return nil, err
	}
	var refs []string
	for rows.Next() {
		var ref string
		if err := rows.Scan(&ref); err != nil {
			_ = rows.Close()
			return nil, err
		}
		refs = append(refs, ref)
	}
	if err := rows.Close(); err != nil {
		return nil, err
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	if len(refs) == 0 {
		return nil, nil
	}
	if _, err := tx.ExecContext(ctx,
		`DELETE FROM secret_refs WHERE owner_kind=? AND owner_id=?`,
		ownerKind, ownerID); err != nil {
		return nil, err
	}
	for _, ref := range refs {
		if validRef(ref) {
			if _, err := tx.ExecContext(ctx, `INSERT OR IGNORE INTO vault_gc(ref) VALUES(?)`, ref); err != nil {
				return nil, err
			}
			s.unmarkStaged(ref)
		}
	}
	return refs, nil
}

// ReadSecret resolves either an in-memory session secret ref or an OS vault ref.
// It never logs or persists the secret value.
func (s *Store) ReadSecret(ref string) (string, error) {
	if ref == "" {
		return "", nil
	}
	if IsSessionSecretRef(ref) {
		val, ok := s.ReadSessionSecret(ref)
		if !ok {
			return "", rpc.Error("AUTH_REQUIRED", "仅本次会话保存的凭据已失效，请重新录入")
		}
		return val, nil
	}
	if !validRef(ref) {
		return "", rpc.Error("BAD_PARAMS", "凭据引用无效")
	}
	ctx, cancel := context.WithTimeout(context.Background(), secretOpTimeout)
	defer cancel()
	if err := acquire(ctx, s.secretGate); err != nil {
		return "", err
	}
	defer func() { <-s.secretGate }()
	return s.readVaultSecretLocked(ref)
}

func (s *Store) readVaultSecretLocked(ref string) (string, error) {
	if !validRef(ref) {
		return "", rpc.Error("BAD_PARAMS", "凭据引用无效")
	}
	value, err := s.vault.Get(s.service, ref)
	if errors.Is(err, keyring.ErrNotFound) {
		return "", rpc.Error("AUTH_REQUIRED", "系统凭据库中未找到该凭据，请重新录入")
	}
	if err != nil {
		return "", rpc.Retry("CREDENTIAL_STORE_UNAVAILABLE", "系统凭据库不可用，请解锁后重试，或仅在本次会话使用")
	}
	return value, nil
}

// HasSecret reports whether ref currently resolves to a non-empty secret in either
// session memory or the OS credential vault, without exposing the secret value.
func (s *Store) HasSecret(ref string) bool {
	if ref == "" {
		return false
	}
	if IsSessionSecretRef(ref) {
		val, ok := s.ReadSessionSecret(ref)
		return ok && val != ""
	}
	if !validRef(ref) {
		return false
	}
	val, err := s.ReadSecret(ref)
	return err == nil && val != ""
}

func (s *Store) hasSecretLocked(ref string) bool {
	if ref == "" {
		return false
	}
	if IsSessionSecretRef(ref) {
		val, ok := s.ReadSessionSecret(ref)
		return ok && val != ""
	}
	if !validRef(ref) {
		return false
	}
	val, err := s.readVaultSecretLocked(ref)
	return err == nil && val != ""
}

// CollectSecrets triggers garbage collection of unreferenced vault_gc entries.
func (s *Store) CollectSecrets(ctx context.Context) {
	if ctx == nil {
		ctx = context.Background()
	}
	if err := acquire(ctx, s.secretGate); err != nil {
		return
	}
	defer func() { <-s.secretGate }()
	s.collectSecrets(ctx)
}

// StoreSessionSecret keeps a secret strictly in process memory for the lifetime of
// the current core process (never written to SQLite or disk) and returns an opaque
// session reference token. Re-storing the same (ownerKind, ownerID, slot) replaces
// any prior session secret for that slot.
func (s *Store) StoreSessionSecret(ownerKind, ownerID, slot, value string) string {
	key := sessionSecretKey{ownerKind: ownerKind, ownerID: ownerID, slot: slot}
	s.sessionMu.Lock()
	defer s.sessionMu.Unlock()
	if s.sessionByRef == nil {
		s.sessionByRef = make(map[string]sessionSecretEntry)
		s.sessionByKey = make(map[sessionSecretKey]string)
	}
	if oldRef, exists := s.sessionByKey[key]; exists {
		if oldEntry, ok := s.sessionByRef[oldRef]; ok {
			clear(oldEntry.value)
		}
		delete(s.sessionByRef, oldRef)
		delete(s.sessionByKey, key)
	}
	if value == "" {
		return ""
	}
	ref := sessionRefPrefix + rpc.ID()
	buf := make([]byte, len(value))
	copy(buf, value)
	s.sessionByKey[key] = ref
	s.sessionByRef[ref] = sessionSecretEntry{key: key, value: buf}
	return ref
}

// ReadSessionSecret retrieves a session-only secret by its opaque session reference.
func (s *Store) ReadSessionSecret(ref string) (string, bool) {
	if !IsSessionSecretRef(ref) {
		return "", false
	}
	s.sessionMu.RLock()
	defer s.sessionMu.RUnlock()
	entry, ok := s.sessionByRef[ref]
	if !ok {
		return "", false
	}
	return string(entry.value), true
}

// ReadSessionSecretBySlot retrieves the current session reference and secret value
// for (ownerKind, ownerID, slot), if present.
func (s *Store) ReadSessionSecretBySlot(ownerKind, ownerID, slot string) (string, string, bool) {
	key := sessionSecretKey{ownerKind: ownerKind, ownerID: ownerID, slot: slot}
	s.sessionMu.RLock()
	defer s.sessionMu.RUnlock()
	ref, ok := s.sessionByKey[key]
	if !ok {
		return "", "", false
	}
	entry, ok := s.sessionByRef[ref]
	if !ok {
		return "", "", false
	}
	return ref, string(entry.value), true
}

// ClearSessionSecrets removes all in-memory session secrets for (ownerKind, ownerID).
// If ownerID is empty, all session secrets for ownerKind are cleared.
func (s *Store) ClearSessionSecrets(ownerKind, ownerID string) {
	s.sessionMu.Lock()
	defer s.sessionMu.Unlock()
	for ref, entry := range s.sessionByRef {
		if entry.key.ownerKind == ownerKind && (ownerID == "" || entry.key.ownerID == ownerID) {
			clear(entry.value)
			delete(s.sessionByRef, ref)
			delete(s.sessionByKey, entry.key)
		}
	}
}

// ClearSessionSecretSlot removes the in-memory session secret for one specific slot.
func (s *Store) ClearSessionSecretSlot(ownerKind, ownerID, slot string) {
	key := sessionSecretKey{ownerKind: ownerKind, ownerID: ownerID, slot: slot}
	s.sessionMu.Lock()
	defer s.sessionMu.Unlock()
	if ref, exists := s.sessionByKey[key]; exists {
		if entry, ok := s.sessionByRef[ref]; ok {
			clear(entry.value)
		}
		delete(s.sessionByRef, ref)
		delete(s.sessionByKey, key)
	}
}

// ClearAllSessionSecrets wipes every in-memory session credential/secret held by the store
// (both DB/workspace/automation session secrets and SSH host session credentials), explicitly
// zeroing stored secret byte slices before removing map entries, and returns the total count
// of cleared entries. Intended for immediate memory wipe upon application screen lock.
func (s *Store) ClearAllSessionSecrets() int {
	if s == nil {
		return 0
	}
	cleared := 0
	if s.secretGate != nil {
		s.secretGate <- struct{}{}
		defer func() { <-s.secretGate }()
	}
	for id := range s.session {
		s.session[id] = Credential{}
		delete(s.session, id)
		cleared++
	}
	s.sessionMu.Lock()
	for ref, entry := range s.sessionByRef {
		clear(entry.value)
		delete(s.sessionByRef, ref)
		cleared++
	}
	for key := range s.sessionByKey {
		delete(s.sessionByKey, key)
	}
	s.sessionMu.Unlock()
	return cleared
}

// SessionSecretCount returns the number of active in-memory session secrets/credentials
// without exposing any secret values.
func (s *Store) SessionSecretCount() int {
	if s == nil {
		return 0
	}
	count := 0
	if s.secretGate != nil {
		s.secretGate <- struct{}{}
		defer func() { <-s.secretGate }()
	}
	count += len(s.session)
	s.sessionMu.RLock()
	count += len(s.sessionByRef)
	s.sessionMu.RUnlock()
	return count
}

func (s *Store) applySecretPatchTx(tx *sql.Tx, ownerKind, ownerID, slot, existingRef string, patch SecretPatch) (newRef string, clearSession bool, err error) {
	switch patch.Mode {
	case SecretKeep:
		return existingRef, false, nil
	case SecretClear:
		if _, err := s.UnbindSecretTx(tx, ownerKind, ownerID, slot); err != nil {
			return "", false, err
		}
		return "", true, nil
	case SecretReplace:
		if patch.Ref == "" {
			if _, err := s.UnbindSecretTx(tx, ownerKind, ownerID, slot); err != nil {
				return "", false, err
			}
			return "", true, nil
		}
		if IsSessionSecretRef(patch.Ref) {
			if _, ok := s.ReadSessionSecret(patch.Ref); !ok {
				return "", false, rpc.Error("AUTH_REQUIRED", "会话凭据无效或已过期，请重新录入")
			}
			// Retire any previously remembered vault secret for this slot.
			if _, err := s.UnbindSecretTx(tx, ownerKind, ownerID, slot); err != nil {
				return "", false, err
			}
			return patch.Ref, false, nil
		}
		if !validRef(patch.Ref) {
			return "", false, rpc.Error("BAD_PARAMS", "凭据引用无效")
		}
		if err := s.BindSecretTx(tx, patch.Ref, ownerKind, ownerID, slot); err != nil {
			return "", false, err
		}
		return patch.Ref, true, nil
	default:
		return "", false, rpc.Error("BAD_PARAMS", "凭据更新模式无效")
	}
}
