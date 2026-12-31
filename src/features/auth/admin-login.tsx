import { useState, type FormEvent } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import './admin-login.css';

export type AdminSession = {
  authenticated: boolean;
  initialized: boolean;
  cloudMode: boolean;
  /** 讲台配对会话或主讲人账号：只开放讲台放映，不显示侧栏与其他页面。 */
  stageOnly?: boolean;
  /** 常驻人员账号角色：staff=教务组，speaker=主讲人；管理员与讲台配对会话不返回。 */
  role?: 'staff' | 'speaker';
  /** 常驻人员姓名，用于页面提示与讲台面板。 */
  name?: string;
};

export function AdminLogin({ session, onBack, backLabel = '返回身份选择', variant = 'account', onSuccess }: {
  session: AdminSession; onBack?: () => void; backLabel?: string; variant?: 'account' | 'speaker';
  onSuccess?: () => void | Promise<void>;
}) {
  // 本地与云端一致：未设密走首次设密，设密后统一走账号登录（admin 或人员账号）。
  const setup = !session.initialized;
  const accountsEnabled = !setup;
  const speaker = variant === 'speaker' && !setup;
  const [username, setUsername] = useState(accountsEnabled ? 'admin' : '');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError('');
    if (setup && password !== confirm) {
      setError('两次输入的密码不一致。');
      return;
    }
    if (setup && password.length < 8) {
      setError('密码至少需要 8 位。');
      return;
    }
    setBusy(true);
    try {
      const response = await fetch(setup ? '/api/auth/setup' : '/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(setup ? { password } : { username: username.trim(), password }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({})) as { message?: string };
        setError(data.message || '验证失败，请重试。');
        return;
      }
      // 登录/设密成功后由父级刷新会话并进入对应界面，不整页重载回身份选择页。
      if (onSuccess) await onSuccess();
      else window.location.reload();
    } catch {
      setError('网络异常，请重试。');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="admin-login" aria-label={setup ? '设置管理员密码' : '登录'}>
      <form className="admin-login-card" onSubmit={e => void submit(e)}>
        {onBack && (
          <button type="button" className="admin-login-back" onClick={onBack}>{backLabel}</button>
        )}
        <div className="admin-login-mark"><Icon name="spark" /></div>
        <div className="admin-login-title">
          <h1>{setup ? '设置管理员密码' : speaker ? '主讲人登录' : '管理人员登录'}</h1>
          <p className="muted">{speaker ? '使用主讲人账号进入讲台' : 'mylubaobao'}</p>
        </div>
        <div className="admin-login-fields">
          {accountsEnabled && (
            <label className="admin-login-field" htmlFor="admin-username">
              <span>账号</span>
              <input id="admin-username" className="field" type="text" value={username}
                onChange={e => setUsername(e.target.value)} placeholder="admin 或人员账号"
                autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required />
            </label>
          )}
          <label className="admin-login-field" htmlFor="admin-password">
            <span>{setup ? '新密码' : '密码'}{setup && <em>至少 8 位</em>}</span>
            <div className="admin-login-pwd">
              <input id="admin-password" className="field" type={visible ? 'text' : 'password'}
                value={password} onChange={e => setPassword(e.target.value)} placeholder={setup ? '至少 8 位' : '输入密码'}
                autoComplete={setup ? 'new-password' : 'current-password'} required autoFocus />
              <button className="icon-btn" type="button" aria-label={visible ? '隐藏密码' : '显示密码'}
                onClick={() => setVisible(!visible)}><Icon name={visible ? 'eye-off' : 'eye'} /></button>
            </div>
          </label>
          {setup && (
            <label className="admin-login-field" htmlFor="admin-confirm">
              <span>确认新密码</span>
              <input id="admin-confirm" className="field" type={visible ? 'text' : 'password'}
                value={confirm} onChange={e => setConfirm(e.target.value)}
                autoComplete="new-password" required />
            </label>
          )}
        </div>
        {error && <p className="admin-login-error" role="alert">{error}</p>}
        <button className="btn primary admin-login-submit" type="submit" disabled={busy}>
          {busy ? '请稍候…' : setup ? '设置并进入' : speaker ? '进入讲台' : '登录'}
        </button>
      </form>
    </main>
  );
}
