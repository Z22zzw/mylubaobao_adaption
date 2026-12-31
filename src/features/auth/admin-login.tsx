import { useRef, useState, type FormEvent } from 'react';
import { Icon } from '../../components/ui/icon.tsx';
import { EntryShell } from './entry-shell.tsx';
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
  /** 携带的旧 Cookie 已失效：同身份在另一端重新登录把本机挤下线。 */
  superseded?: boolean;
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
  const [done, setDone] = useState(false);
  const [error, setError] = useState('');
  const [errorField, setErrorField] = useState<'username' | 'password' | 'confirm' | 'form' | null>(null);
  const errorId = 'admin-login-error';
  const usernameRef = useRef<HTMLInputElement | null>(null);
  const passwordRef = useRef<HTMLInputElement | null>(null);
  const confirmRef = useRef<HTMLInputElement | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError('');
    setErrorField(null);
    if (accountsEnabled && !username.trim()) {
      setError('请输入账号。');
      setErrorField('username');
      usernameRef.current?.focus();
      return;
    }
    if (!password) {
      setError(setup ? '请设置新密码。' : '请输入密码。');
      setErrorField('password');
      passwordRef.current?.focus();
      return;
    }
    if (setup && password !== confirm) {
      setError('两次输入的密码不一致。');
      setErrorField('confirm');
      confirmRef.current?.focus();
      return;
    }
    if (setup && password.length < 8) {
      setError('密码至少需要 8 位。');
      setErrorField('password');
      passwordRef.current?.focus();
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
        setErrorField('password');
        passwordRef.current?.focus();
        passwordRef.current?.select();
        return;
      }
      // 成功后按钮先短暂显示「已进入」再切页，避免瞬间闪跳。
      setDone(true);
      await new Promise(resolve => window.setTimeout(resolve, 160));
      // 登录/设密成功后由父级刷新会话并进入对应界面，不整页重载回身份选择页。
      if (onSuccess) await onSuccess();
      else window.location.reload();
    } catch {
      setError('网络异常，请重试。');
      setErrorField('form');
    } finally {
      setBusy(false);
    }
  }

  return (
    <EntryShell label={setup ? '设置管理员密码' : speaker ? '主讲人登录' : '管理人员登录'}>
      <form className="entry-view panel-form" noValidate onSubmit={e => void submit(e)}>
        {onBack && (
          <button type="button" className="admin-login-back" onClick={onBack}>{backLabel}</button>
        )}
        <h1>{setup ? '设置管理员密码' : speaker ? '主讲人登录' : '管理人员登录'}</h1>
        <p className="entry-sub">
          {setup ? '首次使用请先设置管理员密码，设置后统一使用账号登录。'
            : speaker ? '使用主讲人账号进入讲台。' : '管理员进入控台；教务人员只进入档案库。'}
        </p>
        <div className="auth-body">
          {accountsEnabled && (
            <label className="field-wrap" htmlFor="admin-username">
              <span className="field-label">账号</span>
              <input ref={usernameRef} id="admin-username" className="field-input" type="text" value={username}
                onChange={e => setUsername(e.target.value)} placeholder="admin 或人员账号"
                autoComplete="username" autoCapitalize="none" autoCorrect="off" spellCheck={false} required
                aria-invalid={errorField === 'username' || undefined}
                aria-describedby={error ? errorId : undefined} />
            </label>
          )}
          <label className="field-wrap" htmlFor="admin-password">
            <span className="field-label">{setup ? '新密码' : '密码'}{setup && <em>至少 8 位</em>}</span>
            <span className="input-wrap">
              <input ref={passwordRef} id="admin-password" className="field-input" type={visible ? 'text' : 'password'}
                value={password} onChange={e => setPassword(e.target.value)} placeholder={setup ? '至少 8 位' : '输入密码'}
                autoComplete={setup ? 'new-password' : 'current-password'} required autoFocus
                aria-invalid={errorField === 'password' || undefined}
                aria-describedby={error ? errorId : undefined} />
              <button className="icon-btn" type="button" aria-label={visible ? '隐藏密码' : '显示密码'}
                aria-pressed={visible} onClick={() => setVisible(!visible)}><Icon name={visible ? 'eye-off' : 'eye'} /></button>
            </span>
          </label>
          {setup && (
            <label className="field-wrap" htmlFor="admin-confirm">
              <span className="field-label">确认新密码</span>
              <input ref={confirmRef} id="admin-confirm" className="field-input" type={visible ? 'text' : 'password'}
                value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="再次输入新密码"
                autoComplete="new-password" required
                aria-invalid={errorField === 'confirm' || undefined}
                aria-describedby={error ? errorId : undefined} />
            </label>
          )}
          {error && <p className="admin-login-error" id={errorId} role="alert"><Icon name="alert" /><span>{error}</span></p>}
        </div>
        <div className="auth-actions">
          <button className={`btn primary admin-login-submit${done ? ' is-done' : ''}`} type="submit" disabled={busy} aria-busy={busy}>
            {busy && !done && <span className="admin-login-spinner" aria-hidden="true" />}
            {done ? '已进入' : busy ? '请稍候…' : setup ? '设置并进入' : speaker ? '进入讲台' : '进入'}
          </button>
        </div>
        <p className="auth-foot">
          {setup ? '密码需为 8–128 位且不能全为空白。'
            : speaker ? '主讲人账号与配对码二选一，进入后只看到讲台画面。'
              : '支持 admin 与人员账号；登录后可在账号菜单切换身份。'}
        </p>
      </form>
    </EntryShell>
  );
}
