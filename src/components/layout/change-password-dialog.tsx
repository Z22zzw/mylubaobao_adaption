import { useState, type FormEvent } from 'react';
import { Button, Field } from '../ui/controls.tsx';
import { Dialog } from '../ui/dialog.tsx';

/**
 * 管理员修改自己的登录密码：复用 /api/auth/password，成功后服务端下发新会话 Cookie。
 * 入口在左下角身份菜单，不再有独立设置页。
 */
export function ChangePasswordDialog({ open, onDismiss }: { open: boolean; onDismiss: () => void }) {
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  function reset() {
    setCurrentPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setError('');
    setNotice('');
  }

  function close() {
    if (busy) return;
    reset();
    onDismiss();
  }

  async function changePassword(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setNotice('');
    setError('');
    if (newPassword !== confirmPassword) {
      setError('两次输入的新密码不一致。');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch('/api/auth/password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ currentPassword, newPassword }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { message?: string };
        setError(data.message || '修改密码失败，请重试。');
        return;
      }
      setCurrentPassword('');
      setNewPassword('');
      setConfirmPassword('');
      setNotice('密码已更新。');
    } catch {
      setError('网络异常，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog label="修改密码" open={open} onDismiss={close} busy={busy}>
      <form className="identity-password-form" onSubmit={e => void changePassword(e)}>
        <p className="small muted">当前账号：admin</p>
        <label htmlFor="identity-current-pwd">
          <span>原密码</span>
          <Field id="identity-current-pwd" data-dialog-initial-focus type="password" required
            autoComplete="current-password" value={currentPassword} disabled={busy}
            onChange={e => setCurrentPassword(e.target.value)} />
        </label>
        <label htmlFor="identity-new-pwd">
          <span>新密码<em>至少 8 位</em></span>
          <Field id="identity-new-pwd" type="password" required minLength={8} maxLength={128}
            autoComplete="new-password" value={newPassword} disabled={busy}
            onChange={e => setNewPassword(e.target.value)} />
        </label>
        <label htmlFor="identity-confirm-pwd">
          <span>确认新密码</span>
          <Field id="identity-confirm-pwd" type="password" required minLength={8} maxLength={128}
            autoComplete="new-password" value={confirmPassword} disabled={busy}
            onChange={e => setConfirmPassword(e.target.value)} />
        </label>
        {error && <p className="identity-form-error" role="alert">{error}</p>}
        {notice && <p className="small muted" role="status">{notice}</p>}
        <div className="identity-form-actions">
          <Button onClick={close} disabled={busy}>关闭</Button>
          <Button type="submit" variant="primary" disabled={busy}>{busy ? '正在保存…' : '保存密码'}</Button>
        </div>
      </form>
    </Dialog>
  );
}
