import { useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { Clock3, KeyRound, Lock, Shield, ShieldCheck, Unlock } from 'lucide-react';
import type { Bridge, SecurityLockConfigureParams, SecurityLockStatus } from '@relaydock/protocol';
import { faultText } from '../../core';
import { Badge, Modal, Notice, Spinner } from '../../ui';

const IDLE_PRESETS = [
  { label: '关闭 (0)', value: 0 },
  { label: '5 分钟', value: 5 },
  { label: '15 分钟', value: 15 },
  { label: '30 分钟', value: 30 },
  { label: '60 分钟', value: 60 },
] as const;

function computeRemainingSeconds(lockoutUntil?: string): number {
  if (!lockoutUntil) return 0;
  const targetMs = Date.parse(lockoutUntil);
  if (!Number.isFinite(targetMs)) return 0;
  return Math.max(0, Math.ceil((targetMs - Date.now()) / 1000));
}

export interface SecurityLockOverlayProps {
  api: Bridge;
  status: SecurityLockStatus;
  onUnlocked: () => void;
  onStatusChange?: (next: SecurityLockStatus) => void;
}

export function SecurityLockOverlay({
  api,
  status,
  onUnlocked,
  onStatusChange,
}: SecurityLockOverlayProps) {
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [remainingAttempts, setRemainingAttempts] = useState<number>();
  const [lockoutUntil, setLockoutUntil] = useState<string | undefined>(status.lockoutUntil);
  const [countdownSec, setCountdownSec] = useState<number>(() => computeRemainingSeconds(status.lockoutUntil));

  useEffect(() => {
    setLockoutUntil(status.lockoutUntil);
    setCountdownSec(computeRemainingSeconds(status.lockoutUntil));
  }, [status.lockoutUntil]);

  useEffect(() => {
    if (!lockoutUntil) {
      setCountdownSec(0);
      return;
    }
    const update = () => {
      const next = computeRemainingSeconds(lockoutUntil);
      setCountdownSec(next);
      if (next <= 0) {
        setLockoutUntil(undefined);
      }
    };
    update();
    const timer = window.setInterval(update, 1000);
    return () => window.clearInterval(timer);
  }, [lockoutUntil]);

  async function handleUnlock(e: FormEvent) {
    e.preventDefault();
    if (busy || countdownSec > 0 || !password) return;
    const attempt = password;
    setPassword('');
    setBusy(true);
    setError('');
    try {
      const res = await api.call('security.lock.unlock', { password: attempt });
      if (res?.unlocked) {
        setRemainingAttempts(undefined);
        setLockoutUntil(undefined);
        setCountdownSec(0);
        onStatusChange?.({
          ...status,
          locked: false,
          failedAttempts: 0,
          lockoutUntil: undefined,
        });
        onUnlocked();
        return;
      }

      const nextLockout = res?.lockoutUntil;
      const nextRemaining = typeof res?.remainingAttempts === 'number' ? res.remainingAttempts : undefined;
      setRemainingAttempts(nextRemaining);
      if (nextLockout) {
        setLockoutUntil(nextLockout);
        const sec = computeRemainingSeconds(nextLockout);
        setCountdownSec(sec);
        setError(sec > 0 ? `主密码验证失败次数过多，已进入防暴力破解退避锁定，请等待 ${sec} 秒后重试。` : '主密码错误，请重新输入。');
      } else if (nextRemaining !== undefined) {
        setError(`主密码错误，当前还剩 ${nextRemaining} 次尝试机会。`);
      } else {
        setError('主密码错误，请重新输入。');
      }
      onStatusChange?.({
        ...status,
        locked: true,
        failedAttempts: status.failedAttempts + 1,
        ...(nextLockout ? { lockoutUntil: nextLockout } : {}),
      });
    } catch (cause) {
      setError(faultText(cause, [attempt]));
    } finally {
      setBusy(false);
    }
  }

  const isLockedOut = countdownSec > 0;

  return (
    <div
      className="db-lock-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="工作台安全锁屏"
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'grid',
        placeItems: 'center',
        padding: 24,
        background: 'var(--bg)',
        color: 'var(--text)',
      }}
    >
      <form
        className="db-lock-card"
        onSubmit={(e) => void handleUnlock(e)}
        style={{
          width: 'min(440px, 100%)',
          display: 'grid',
          gap: 14,
          padding: 24,
          border: '1px solid var(--line-control)',
          borderRadius: 12,
          background: 'var(--surface)',
          boxShadow: '0 20px 48px rgb(0 0 0 / 34%)',
        }}
      >
        <div
          className="db-lock-card-head"
          style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}
        >
          <span
            className="db-lock-icon"
            aria-hidden="true"
            style={{
              display: 'inline-grid',
              placeItems: 'center',
              width: 44,
              height: 44,
              flexShrink: 0,
              borderRadius: 10,
              background: 'var(--accent-soft)',
              border: '1px solid var(--accent-line)',
              color: 'var(--accent)',
            }}
          >
            <Lock size={24} />
          </span>
          <div>
            <h2 style={{ margin: '0 0 4px', fontSize: '1.02rem' }}>RelayDock 工作台已锁定</h2>
            <p style={{ margin: 0, color: 'var(--muted)', fontSize: '0.79rem', lineHeight: 1.5 }}>
              所有界面数据已隐藏，内存临时会话凭据已擦除。请输入主密码继续操作。
            </p>
          </div>
        </div>

        <label className="db-field" style={{ display: 'grid', gap: 6 }}>
          <span>应用主密码</span>
          <input
            type="password"
            autoComplete="current-password"
            autoFocus
            aria-label="应用主密码"
            placeholder="请输入主密码解锁工作台"
            value={password}
            disabled={busy || isLockedOut}
            onChange={(e) => setPassword(e.currentTarget.value)}
          />
        </label>

        {isLockedOut && (
          <Notice tone="warn">
            <Clock3 size={14} aria-hidden="true" />
            防暴力破解退避锁定中：请等待 <strong>{countdownSec}</strong> 秒后再试。
          </Notice>
        )}

        {error && !isLockedOut && (
          <Notice tone="error">{error}</Notice>
        )}

        {!isLockedOut && remainingAttempts !== undefined && (
          <div className="db-lock-meta" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Badge tone="warn">剩余尝试次数：{remainingAttempts}</Badge>
          </div>
        )}

        <div className="db-lock-actions" style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
          <button
            type="submit"
            className="rd-button primary"
            disabled={busy || isLockedOut || password.length === 0}
          >
            {busy ? <Spinner /> : <Unlock size={14} aria-hidden="true" />}
            解锁工作台
          </button>
        </div>
      </form>
    </div>
  );
}

export interface SecurityLockSettingsModalProps {
  api: Bridge;
  status: SecurityLockStatus;
  onCancel: () => void;
  onConfigured: (next: SecurityLockStatus) => void;
  onLockNow?: () => void;
}

export function SecurityLockSettingsModal({
  api,
  status,
  onCancel,
  onConfigured,
  onLockNow,
}: SecurityLockSettingsModalProps) {
  const [enabled, setEnabled] = useState(status.configured);
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [idleTimeoutMin, setIdleTimeoutMin] = useState<string>(() =>
    String(status.configured ? (status.idleTimeoutMin ?? 0) : (status.idleTimeoutMin > 0 ? status.idleTimeoutMin : 15)),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const parsedIdleMin = Number.parseInt(idleTimeoutMin, 10);
  const idleValid = idleTimeoutMin.trim() !== '' && Number.isInteger(parsedIdleMin) && parsedIdleMin >= 0 && parsedIdleMin <= 1440;

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    setError('');

    if (enabled && !idleValid) {
      setError('闲置自动锁定时间必须为 0 至 1440 之间的整数分钟。');
      return;
    }

    if (status.configured && !currentPassword) {
      setError(enabled ? '修改主密码或安全设置时必须验证当前主密码。' : '关闭主密码保护前必须验证当前主密码。');
      return;
    }

    if (enabled) {
      if (!status.configured && newPassword.length < 6) {
        setError('启用主密码锁屏时，主密码长度不能少于 6 位字符。');
        return;
      }
      if (newPassword.length > 0 && newPassword.length < 6) {
        setError('新主密码长度不能少于 6 位字符。');
        return;
      }
      if ((!status.configured || newPassword.length > 0) && newPassword !== confirmPassword) {
        setError('两次输入的新主密码不一致，请核对后重试。');
        return;
      }
    }

    const secretsToMask = [currentPassword, newPassword, confirmPassword];
    const params: SecurityLockConfigureParams = {
      enabled,
      ...(currentPassword ? { currentPassword } : {}),
      ...(enabled && newPassword ? { newPassword } : {}),
      idleTimeoutMin: enabled ? parsedIdleMin : 0,
    };

    setBusy(true);
    try {
      const next = await api.call('security.lock.configure', params);
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      onConfigured({
        configured: Boolean(next?.configured ?? enabled),
        locked: Boolean(next?.locked),
        idleTimeoutMin: typeof next?.idleTimeoutMin === 'number' ? next.idleTimeoutMin : (enabled ? parsedIdleMin : 0),
        failedAttempts: typeof next?.failedAttempts === 'number' ? next.failedAttempts : 0,
        ...(next?.lockoutUntil ? { lockoutUntil: next.lockoutUntil } : {}),
      });
    } catch (cause) {
      setError(faultText(cause, secretsToMask));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal
      title="应用主密码与自动锁屏设置"
      description="主密码使用 Argon2id 加盐哈希存储于本机，严禁明文落盘；锁屏时自动擦除进程内临时会话凭据。"
      onDismiss={onCancel}
      busy={busy}
      className="db-lock-settings-modal"
    >
      <div className="rd-dialog-body">
        <div className="db-ws-status-strip">
          <Badge tone={status.configured ? 'good' : 'neutral'}>
            {status.configured ? <ShieldCheck size={12} aria-hidden="true" /> : <Shield size={12} aria-hidden="true" />}
            {status.configured ? '主密码保护已启用' : '主密码保护未启用'}
          </Badge>
          <span>
            {status.configured && status.idleTimeoutMin > 0
              ? `当前策略：闲置 ${status.idleTimeoutMin} 分钟自动锁屏`
              : '当前策略：仅支持手动锁屏'}
          </span>
        </div>

        <form id="db-security-lock-form" className="rd-form" onSubmit={(e) => void handleSave(e)}>
          <label className="rd-check">
            <input
              type="checkbox"
              aria-label="启用主密码锁屏保护"
              checked={enabled}
              disabled={busy}
              onChange={(e) => {
                setEnabled(e.currentTarget.checked);
                setError('');
              }}
            />
            <KeyRound size={14} aria-hidden="true" />
            启用应用主密码锁屏保护（启动后需验证主密码）
          </label>

          {status.configured && (
            <label>
              当前主密码（修改设置或关闭保护时必填）
              <input
                type="password"
                autoComplete="current-password"
                aria-label="当前主密码"
                placeholder="请输入当前主密码以验证身份"
                value={currentPassword}
                disabled={busy}
                onChange={(e) => setCurrentPassword(e.currentTarget.value)}
              />
            </label>
          )}

          {enabled && (
            <>
              <div className="rd-fields">
                <label>
                  {status.configured ? '新主密码（留空则保持原密码不变）' : '设置主密码（至少 6 位）'}
                  <input
                    type="password"
                    autoComplete="new-password"
                    aria-label="新主密码"
                    placeholder={status.configured ? '如需更换密码请输入至少 6 位新密码' : '至少 6 位字符'}
                    value={newPassword}
                    disabled={busy}
                    onChange={(e) => {
                      const val = e.currentTarget.value;
                      setNewPassword(val);
                      if (val === '' && status.configured) setConfirmPassword('');
                    }}
                  />
                </label>
                <label>
                  确认新主密码
                  <input
                    type="password"
                    autoComplete="new-password"
                    aria-label="确认新主密码"
                    placeholder="再次输入新主密码"
                    value={confirmPassword}
                    disabled={busy || (status.configured && newPassword.length === 0)}
                    onChange={(e) => setConfirmPassword(e.currentTarget.value)}
                  />
                </label>
              </div>

              <label>
                闲置自动锁定时间（分钟，0 表示关闭，范围 0–1440）
                <input
                  type="number"
                  min={0}
                  max={1440}
                  step={1}
                  aria-label="闲置自动锁定分钟数"
                  value={idleTimeoutMin}
                  disabled={busy}
                  onChange={(e) => setIdleTimeoutMin(e.currentTarget.value)}
                />
              </label>

              <div className="db-lock-presets" role="group" aria-label="闲置时间快捷预设">
                {IDLE_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    className={`db-tb-btn${parsedIdleMin === preset.value ? ' is-active' : ''}`}
                    disabled={busy}
                    onClick={() => setIdleTimeoutMin(String(preset.value))}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </>
          )}

          {!enabled && status.configured && (
            <Notice tone="warn">关闭主密码保护后，工作台启动与闲置期间将不再自动锁屏。</Notice>
          )}
        </form>

        {error && <Notice tone="error">{error}</Notice>}
      </div>

      <footer className="rd-dialog-footer">
        {status.configured && onLockNow && (
          <button
            type="button"
            className="rd-button"
            disabled={busy}
            onClick={onLockNow}
          >
            <Lock size={14} aria-hidden="true" />立即锁屏
          </button>
        )}
        <button type="button" className="rd-button" disabled={busy} onClick={onCancel}>
          取消
        </button>
        <button
          type="submit"
          form="db-security-lock-form"
          className="rd-button primary"
          disabled={busy || (enabled && !idleValid)}
        >
          {busy ? <Spinner /> : <ShieldCheck size={14} aria-hidden="true" />}
          保存安全设置
        </button>
      </footer>
    </Modal>
  );
}
